$ErrorActionPreference = "Stop"
$rootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootNorm = [System.IO.Path]::GetFullPath($rootDir).TrimEnd('\', '/')
$rootName = Split-Path -Leaf $rootNorm

$listener = New-Object System.Net.HttpListener
$port = 8765
$started = $false

for ($p = 8765; $p -le 8775; $p++) {
    try {
        $testListener = New-Object System.Net.HttpListener
        $testListener.Prefixes.Add("http://127.0.0.1:$p/")
        $testListener.Start()
        $listener = $testListener
        $port = $p
        $started = $true
        break
    } catch {
        try { $testListener.Close() } catch {}
    }
}

if (-not $started) {
    Write-Host "Nao foi possivel iniciar o servidor local nas portas 8765-8775."
    Read-Host "Pressione Enter para sair"
    exit 1
}

$baseUrl = "http://127.0.0.1:$port/"
Write-Host "PaperVault rodando em $baseUrl"
Write-Host "Pasta raiz: $rootNorm"
Write-Host "Mantenha esta janela aberta enquanto usar o catalogo."

Start-Process $baseUrl

function Get-MimeType($path) {
    $ext = [System.IO.Path]::GetExtension($path).ToLowerInvariant()
    switch ($ext) {
        ".html" { "text/html; charset=utf-8" }
        ".json" { "application/json; charset=utf-8" }
        ".css"  { "text/css; charset=utf-8" }
        ".js"   { "application/javascript; charset=utf-8" }
        ".pdf"  { "application/pdf" }
        ".png"  { "image/png" }
        ".jpg"  { "image/jpeg" }
        ".jpeg" { "image/jpeg" }
        ".webp" { "image/webp" }
        ".gif"  { "image/gif" }
        ".svg"  { "image/svg+xml" }
        ".bmp"  { "image/bmp" }
        default { "application/octet-stream" }
    }
}

function Send-Json($response, $statusCode, $jsonText) {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($jsonText)
    $response.StatusCode = $statusCode
    $response.ContentType = "application/json; charset=utf-8"
    $response.ContentLength64 = $bytes.Length
    $response.OutputStream.Write($bytes, 0, $bytes.Length)
    $response.Close()
}

function Send-StaticFile($response, $filePath) {
    if ($filePath -and (Test-Path -LiteralPath $filePath -PathType Leaf)) {
        $bytes = [System.IO.File]::ReadAllBytes($filePath)
        $response.StatusCode = 200
        $response.ContentType = Get-MimeType $filePath
        $response.ContentLength64 = $bytes.Length
        $response.OutputStream.Write($bytes, 0, $bytes.Length)
    } else {
        $response.StatusCode = 404
    }
    $response.Close()
}

function Read-BodyText($request) {
    $reader = New-Object System.IO.StreamReader($request.InputStream, [System.Text.Encoding]::UTF8)
    $body = $reader.ReadToEnd()
    $reader.Close()
    return $body
}

function Parse-Utf8Query($rawUrl) {
    $map = @{}
    $parts = ($rawUrl + "") -split '\?', 2
    if ($parts.Length -lt 2) { return $map }
    foreach ($pair in ($parts[1] -split '&')) {
        if ([string]::IsNullOrWhiteSpace($pair)) { continue }
        $kv = $pair -split '=', 2
        $k = [System.Uri]::UnescapeDataString(($kv[0] -replace '\+', ' '))
        $v = if ($kv.Length -gt 1) { [System.Uri]::UnescapeDataString(($kv[1] -replace '\+', ' ')) } else { "" }
        $map[$k] = $v
    }
    return $map
}

function Resolve-SafePath($relPath) {
    $clean = ($relPath -replace '/', '\').Trim('\')
    if ([string]::IsNullOrWhiteSpace($clean)) { return $null }
    $combined = [System.IO.Path]::GetFullPath((Join-Path $rootNorm $clean))
    if ($combined.StartsWith($rootNorm + "\", [System.StringComparison]::OrdinalIgnoreCase)) {
        return $combined
    }
    return $null
}

$ignoreRootFiles = @(
    "index.html", "styles.css", "app.js",
    "server.ps1", "abrir-papervault.bat",
    "catalogo.json", "catalogo.backup.json",
    "thumbs.db", ".ds_store", "desktop.ini"
)

$script:running = $true

try {
    while ($script:running -and $listener.IsListening) {
        $context = $listener.GetContext()
        $req = $context.Request
        $res = $context.Response
        $rawPath = ($req.RawUrl -split '\?', 2)[0]

        try {
            if ($req.HttpMethod -eq "GET" -and ($rawPath -eq "/" -or $rawPath -eq "/index.html")) {
                Send-StaticFile $res (Join-Path $rootNorm "index.html")
            }
            elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/styles.css") {
                Send-StaticFile $res (Join-Path $rootNorm "styles.css")
            }
            elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/app.js") {
                Send-StaticFile $res (Join-Path $rootNorm "app.js")
            }
            elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/api/ping") {
                $payload = @{ ok = $true; rootName = $rootName } | ConvertTo-Json -Compress
                Send-Json $res 200 $payload
            }
            elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/shutdown") {
                $script:running = $false
                Send-Json $res 200 '{"ok":true}'
            }
            elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/api/catalog") {
                $catFile = Join-Path $rootNorm "catalogo.json"
                if (Test-Path -LiteralPath $catFile) {
                    $json = [System.IO.File]::ReadAllText($catFile, [System.Text.Encoding]::UTF8)
                    Send-Json $res 200 $json
                } else {
                    Send-Json $res 200 '{"version":1,"ignoredIds":[],"projects":[]}'
                }
            }
            elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/catalog") {
                $body = Read-BodyText $req
                $catFile = Join-Path $rootNorm "catalogo.json"
                $backupFile = Join-Path $rootNorm "catalogo.backup.json"

                if (Test-Path -LiteralPath $catFile) {
                    Copy-Item -LiteralPath $catFile -Destination $backupFile -Force
                }

                $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
                [System.IO.File]::WriteAllText($catFile, $body, $utf8NoBom)
                Send-Json $res 200 '{"ok":true}'
            }
            elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/api/scan") {
                $items = New-Object System.Collections.Generic.List[object]
                $allFiles = Get-ChildItem -LiteralPath $rootNorm -Recurse -File -Force -ErrorAction SilentlyContinue
                foreach ($f in $allFiles) {
                    $rel = $f.FullName.Substring($rootNorm.Length + 1) -replace '\\', '/'
                    $lowerName = $f.Name.ToLowerInvariant()
                    if ($rel -notmatch '/' -and $ignoreRootFiles -contains $lowerName) { continue }
                    if ($lowerName -eq "thumbs.db" -or $lowerName -eq ".ds_store" -or $lowerName -eq "desktop.ini") { continue }

                    $items.Add(@{
                        relPath = $rel
                        name = $f.Name
                        size = [long]$f.Length
                        lastModified = ([DateTimeOffset]$f.LastWriteTimeUtc).ToUnixTimeMilliseconds()
                    })
                }
                $obj = @{
                    ok = $true
                    rootName = $rootName
                    files = $items.ToArray()
                }
                $json = $obj | ConvertTo-Json -Depth 4 -Compress
                Send-Json $res 200 $json
            }
            elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/api/duplicates") {
                $bySize = @{}
                $allFiles = Get-ChildItem -LiteralPath $rootNorm -Recurse -File -Force -ErrorAction SilentlyContinue
                foreach ($f in $allFiles) {
                    if ($f.Length -le 0) { continue }
                    $rel = $f.FullName.Substring($rootNorm.Length + 1) -replace '\\', '/'
                    $lowerName = $f.Name.ToLowerInvariant()
                    if ($rel -notmatch '/' -and $ignoreRootFiles -contains $lowerName) { continue }
                    if ($lowerName -eq "thumbs.db" -or $lowerName -eq ".ds_store" -or $lowerName -eq "desktop.ini") { continue }

                    $key = [string]$f.Length
                    if (-not $bySize.ContainsKey($key)) {
                        $bySize[$key] = New-Object System.Collections.Generic.List[object]
                    }
                    $bySize[$key].Add($f)
                }

                $byHash = @{}
                foreach ($szKey in $bySize.Keys) {
                    $list = $bySize[$szKey]
                    if ($list.Count -lt 2) { continue }
                    foreach ($f in $list) {
                        try {
                            $h = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash
                            if (-not $byHash.ContainsKey($h)) {
                                $byHash[$h] = New-Object System.Collections.Generic.List[object]
                            }
                            $rel = $f.FullName.Substring($rootNorm.Length + 1) -replace '\\', '/'
                            $dirPart = if ($rel -match '/') { ($rel -replace '/[^/]+$', '') } else { "(Raiz)" }
                            $byHash[$h].Add(@{
                                relPath = $rel
                                name = $f.Name
                                folder = $dirPart
                                size = [long]$f.Length
                                lastModified = ([DateTimeOffset]$f.LastWriteTimeUtc).ToUnixTimeMilliseconds()
                            })
                        } catch {}
                    }
                }

                $groups = New-Object System.Collections.Generic.List[object]
                [long]$wastedBytes = 0
                foreach ($hKey in $byHash.Keys) {
                    $gFiles = $byHash[$hKey]
                    if ($gFiles.Count -lt 2) { continue }
                    $itemSize = [long]$gFiles[0].size
                    $wastedBytes += ($itemSize * ($gFiles.Count - 1))
                    $groups.Add(@{
                        hash = $hKey
                        size = $itemSize
                        files = $gFiles.ToArray()
                    })
                }

                $resp = @{
                    ok = $true
                    wastedBytes = $wastedBytes
                    groups = $groups.ToArray()
                } | ConvertTo-Json -Depth 5 -Compress
                Send-Json $res 200 $resp
            }
            elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/delete-files") {
                $data = (Read-BodyText $req) | ConvertFrom-Json
                $relList = @($data.relPaths)
                $deletedCount = 0

                foreach ($relItem in $relList) {
                    $relStr = ($relItem + "").Trim()
                    if ([string]::IsNullOrWhiteSpace($relStr)) { continue }
                    $lowerName = ([System.IO.Path]::GetFileName($relStr)).ToLowerInvariant()
                    if ($relStr -notmatch '[/\\]' -and $ignoreRootFiles -contains $lowerName) { continue }

                    $targetFile = Resolve-SafePath $relStr
                    if ($targetFile -and (Test-Path -LiteralPath $targetFile -PathType Leaf)) {
                        Remove-Item -LiteralPath $targetFile -Force
                        $deletedCount++

                        $dirCheck = Split-Path -Parent $targetFile
                        while ($dirCheck -and $dirCheck.Length -gt $rootNorm.Length -and $dirCheck.StartsWith($rootNorm + "\", [System.StringComparison]::OrdinalIgnoreCase)) {
                            if (Test-Path -LiteralPath $dirCheck -PathType Container) {
                                $rem = Get-ChildItem -LiteralPath $dirCheck -Force -ErrorAction SilentlyContinue
                                if (-not $rem) {
                                    Remove-Item -LiteralPath $dirCheck -Force -ErrorAction SilentlyContinue
                                    $dirCheck = Split-Path -Parent $dirCheck
                                    continue
                                }
                            }
                            break
                        }
                    }
                }

                $resp = @{ ok = $true; deleted = $deletedCount } | ConvertTo-Json -Compress
                Send-Json $res 200 $resp
            }
            elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/open-folder") {
                $data = (Read-BodyText $req) | ConvertFrom-Json
                $folderRel = ($data.folder + "").Trim()
                $targetDir = if ($folderRel -eq "(Raiz)" -or $folderRel -eq "__root__" -or [string]::IsNullOrWhiteSpace($folderRel)) {
                    $rootNorm
                } else {
                    Resolve-SafePath $folderRel
                }

                if ($targetDir -and (Test-Path -LiteralPath $targetDir -PathType Container)) {
                    Start-Process "explorer.exe" -ArgumentList "`"$targetDir`""
                    Send-Json $res 200 '{"ok":true}'
                } else {
                    Send-Json $res 404 '{"ok":false,"error":"Pasta nao encontrada no HD."}'
                }
            }
            elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/extract-zip") {
                $data = (Read-BodyText $req) | ConvertFrom-Json
                $targetFile = Resolve-SafePath ($data.relPath + "")
                if (-not $targetFile -or -not (Test-Path -LiteralPath $targetFile -PathType Leaf)) {
                    Send-Json $res 404 '{"ok":false,"error":"Arquivo .zip nao encontrado."}'
                    continue
                }
                if ([System.IO.Path]::GetExtension($targetFile).ToLowerInvariant() -ne ".zip") {
                    Send-Json $res 400 '{"ok":false,"error":"Apenas arquivos .zip sao suportados para extracao."}'
                    continue
                }

                $destDir = Split-Path -Parent $targetFile
                Expand-Archive -LiteralPath $targetFile -DestinationPath $destDir -Force
                if ($data.removeZip -eq $true) {
                    Remove-Item -LiteralPath $targetFile -Force -ErrorAction SilentlyContinue
                }
                Send-Json $res 200 '{"ok":true}'
            }
            elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/delete-folder") {
                $data = (Read-BodyText $req) | ConvertFrom-Json
                $targetDir = Resolve-SafePath ($data.folder + "")
                if (-not $targetDir -or -not (Test-Path -LiteralPath $targetDir -PathType Container)) {
                    Send-Json $res 404 '{"ok":false,"error":"Pasta nao encontrada."}'
                    continue
                }
                Remove-Item -LiteralPath $targetDir -Recurse -Force
                Send-Json $res 200 '{"ok":true}'
            }
            elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/move-folder") {
                $data = (Read-BodyText $req) | ConvertFrom-Json
                $srcDir = Resolve-SafePath ($data.fromFolder + "")
                $dstDir = Resolve-SafePath ($data.toFolder + "")

                if (-not $srcDir -or -not (Test-Path -LiteralPath $srcDir -PathType Container)) {
                    Send-Json $res 404 '{"ok":false,"error":"Pasta de origem nao encontrada."}'
                    continue
                }
                if (-not $dstDir) {
                    Send-Json $res 400 '{"ok":false,"error":"Destino invalido."}'
                    continue
                }
                if (Test-Path -LiteralPath $dstDir) {
                    Send-Json $res 409 '{"ok":false,"error":"Ja existe uma pasta com esse nome na categoria de destino."}'
                    continue
                }

                $dstParent = Split-Path -Parent $dstDir
                if (-not (Test-Path -LiteralPath $dstParent)) {
                    New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
                }

                $srcParent = Split-Path -Parent $srcDir
                Move-Item -LiteralPath $srcDir -Destination $dstDir

                if ($srcParent -ne $rootNorm -and (Test-Path -LiteralPath $srcParent)) {
                    $rem = Get-ChildItem -LiteralPath $srcParent -Force -ErrorAction SilentlyContinue
                    if (-not $rem) {
                        Remove-Item -LiteralPath $srcParent -Force -ErrorAction SilentlyContinue
                    }
                }
                Send-Json $res 200 '{"ok":true}'
            }
            elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/upload") {
                $q = Parse-Utf8Query $req.RawUrl
                $folderParam = $q["folder"] + ""
                $subpathParam = $q["subpath"] + ""
                $fileParam = $q["filename"] + ""
                $extractZip = ($q["extractZip"] -eq "1")
                $removeZip = ($q["removeZip"] -eq "1")

                $safeFolderSegs = ($folderParam -split '[/\\]') | Where-Object { $_ -and $_ -ne "." -and $_ -ne ".." } | ForEach-Object {
                    ($_ -replace '[:*?"<>|]', '_').Trim()
                }
                $safeSubSegs = @()
                if (-not [string]::IsNullOrWhiteSpace($subpathParam)) {
                    $safeSubSegs = ($subpathParam -split '[/\\]') | Where-Object { $_ -and $_ -ne "." -and $_ -ne ".." } | ForEach-Object {
                        ($_ -replace '[:*?"<>|]', '_').Trim()
                    }
                }
                $safeFile = ($fileParam -split '[/\\]')[-1] -replace '[:*?"<>|]', '_'

                if (-not $safeFolderSegs -or [string]::IsNullOrWhiteSpace($safeFile)) {
                    Send-Json $res 400 '{"ok":false,"error":"Pasta ou nome de arquivo invalido."}'
                    continue
                }

                $allSegs = @($safeFolderSegs) + @($safeSubSegs)
                $relFolder = ($allSegs -join '\')
                $targetDir = [System.IO.Path]::GetFullPath((Join-Path $rootNorm $relFolder))
                if (-not $targetDir.StartsWith($rootNorm + "\", [System.StringComparison]::OrdinalIgnoreCase)) {
                    Send-Json $res 403 '{"ok":false,"error":"Caminho nao permitido."}'
                    continue
                }

                if (-not (Test-Path -LiteralPath $targetDir)) {
                    New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
                }

                $destFile = Join-Path $targetDir $safeFile
                $fs = [System.IO.File]::Create($destFile)
                try {
                    $req.InputStream.CopyTo($fs)
                } finally {
                    $fs.Close()
                }

                $extracted = $false
                if ($extractZip -and [System.IO.Path]::GetExtension($destFile).ToLowerInvariant() -eq ".zip") {
                    Expand-Archive -LiteralPath $destFile -DestinationPath $targetDir -Force
                    $extracted = $true
                    if ($removeZip) {
                        Remove-Item -LiteralPath $destFile -Force -ErrorAction SilentlyContinue
                    }
                }

                $respObj = @{
                    ok = $true
                    folder = ($safeFolderSegs -join '/')
                    extracted = $extracted
                } | ConvertTo-Json -Compress
                Send-Json $res 200 $respObj
            }
            elseif ($req.HttpMethod -eq "GET" -and $rawPath.StartsWith("/files/")) {
                $relRaw = [System.Uri]::UnescapeDataString($rawPath.Substring(7))
                $targetFile = Resolve-SafePath $relRaw
                Send-StaticFile $res $targetFile
            }
            else {
                $res.StatusCode = 404
                $res.Close()
            }
        } catch {
            try {
                $errJson = @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
                Send-Json $res 500 $errJson
            } catch {}
        }
    }
} finally {
    $listener.Stop()
    $listener.Close()
}