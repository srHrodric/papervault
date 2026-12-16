$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$rootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootNorm = [System.IO.Path]::GetFullPath($rootDir).TrimEnd('\', '/')
$rootName = Split-Path -Leaf $rootNorm
if ([string]::IsNullOrWhiteSpace($rootName)) { $rootName = $rootNorm }
$rootPrefixLen = $rootNorm.Length + 1

try {
    $tempBase = [System.IO.Path]::GetTempPath()
    Get-ChildItem -LiteralPath $tempBase -Filter "papervault_dl_*.zip" -File -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -lt (Get-Date).AddHours(-2) } |
        Remove-Item -Force -ErrorAction SilentlyContinue
} catch {}

$startupCatFile = Join-Path $rootNorm "catalogo.json"
$startupBackupFile = Join-Path $rootNorm "catalogo.backup.json"
if (Test-Path -LiteralPath $startupCatFile) {
    try {
        Copy-Item -LiteralPath $startupCatFile -Destination $startupBackupFile -Force
        Write-Host "Backup inicial criado em catalogo.backup.json"
    } catch {}
}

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
Write-Host "PaperVault Multi-Thread rodando em $baseUrl"
Write-Host "Pasta raiz: $rootNorm"
Write-Host "Mantenha esta janela aberta enquanto usar o catalogo."

Start-Process $baseUrl

$shared = [hashtable]::Synchronized(@{
    RootNorm = $rootNorm
    RootName = $rootName
    RootPrefixLen = $rootPrefixLen
    Running = $true
    CatalogLock = New-Object System.Object
    Listener = $listener
    Downloads = [hashtable]::Synchronized(@{})
    IgnoreRootFiles = @(
        "index.html", "styles.css", "i18n.js", "app.js",
        "server.ps1", "abrir-papervault.bat",
        "catalogo.json", "catalogo.backup.json",
        "thumbs.db", ".ds_store", "desktop.ini"
    )
})

$pool = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspacePool(1, 6)
$pool.Open()

$workerScript = {
    param($context, $shared)

    $req = $context.Request
    $res = $context.Response
    $rootNorm = $shared.RootNorm
    $rootName = $shared.RootName
    $rootPrefixLen = $shared.RootPrefixLen
    $ignoreRootFiles = $shared.IgnoreRootFiles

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
            ".zip"  { "application/zip" }
            default { "application/octet-stream" }
        }
    }

    function Escape-JsonStr($s) {
        if ([string]::IsNullOrEmpty($s)) { return "" }
        return $s.Replace('\', '\\').Replace('"', '\"').Replace("`r", '\r').Replace("`n", '\n').Replace("`t", '\t')
    }

    function Send-Json($response, $statusCode, $jsonText) {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($jsonText)
        $response.StatusCode = $statusCode
        $response.ContentType = "application/json; charset=utf-8"
        $response.ContentLength64 = $bytes.Length
        $response.OutputStream.Write($bytes, 0, $bytes.Length)
    }

    function Send-StaticFile($response, $filePath, $cacheSeconds = 0) {
        if ($filePath -and (Test-Path -LiteralPath $filePath -PathType Leaf)) {
            $bytes = [System.IO.File]::ReadAllBytes($filePath)
            $response.StatusCode = 200
            $response.ContentType = Get-MimeType $filePath
            if ($cacheSeconds -gt 0) {
                $response.Headers["Cache-Control"] = "public, max-age=$cacheSeconds, immutable"
            }
            $response.ContentLength64 = $bytes.Length
            $response.OutputStream.Write($bytes, 0, $bytes.Length)
        } else {
            $response.StatusCode = 404
        }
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

    function Collect-FilesFast($dirInfo, $list, [bool]$skipCovers = $false) {
        try {
            foreach ($f in $dirInfo.EnumerateFiles()) {
                $lowerName = $f.Name.ToLowerInvariant()
                if ($lowerName -eq "thumbs.db" -or $lowerName -eq ".ds_store" -or $lowerName -eq "desktop.ini") { continue }
                if ($skipCovers -and $lowerName -eq "_capa.webp") { continue }
                $rel = $f.FullName.Substring($rootPrefixLen) -replace '\\', '/'
                if ($rel -notmatch '/' -and $ignoreRootFiles -contains $lowerName) { continue }
                $list.Add($f)
            }
        } catch {}
        try {
            foreach ($sub in $dirInfo.EnumerateDirectories()) {
                $subLower = $sub.Name.ToLowerInvariant()
                if ($subLower -eq '$recycle.bin' -or $subLower -eq 'system volume information') { continue }
                Collect-FilesFast $sub $list $skipCovers
            }
        } catch {}
    }

    $rawPath = ($req.RawUrl -split '\?', 2)[0]

    try {
        if ($req.HttpMethod -eq "GET" -and ($rawPath -eq "/" -or $rawPath -eq "/index.html")) {
            Send-StaticFile $res (Join-Path $rootNorm "index.html")
        }
        elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/styles.css") {
            Send-StaticFile $res (Join-Path $rootNorm "styles.css")
        }
        elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/i18n.js") {
            Send-StaticFile $res (Join-Path $rootNorm "i18n.js")
        }
        elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/app.js") {
            Send-StaticFile $res (Join-Path $rootNorm "app.js")
        }
        elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/api/ping") {
            $payload = '{"ok":true,"rootName":"' + (Escape-JsonStr $rootName) + '"}'
            Send-Json $res 200 $payload
        }
        elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/shutdown") {
            [System.Threading.Monitor]::Enter($shared.CatalogLock)
            try {
                $catFile = Join-Path $rootNorm "catalogo.json"
                $backupFile = Join-Path $rootNorm "catalogo.backup.json"
                if (Test-Path -LiteralPath $catFile) {
                    Copy-Item -LiteralPath $catFile -Destination $backupFile -Force
                }
            } finally {
                [System.Threading.Monitor]::Exit($shared.CatalogLock)
            }
            $shared.Running = $false
            Send-Json $res 200 '{"ok":true,"backedUp":true}'
            try { $res.Close() } catch {}
            Start-Sleep -Milliseconds 120
            try { $shared.Listener.Stop() } catch {}
            return
        }
        elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/api/catalog") {
            $json = '{"version":1,"ignoredIds":[],"ignoredDupHashes":[],"projects":[]}'
            [System.Threading.Monitor]::Enter($shared.CatalogLock)
            try {
                $catFile = Join-Path $rootNorm "catalogo.json"
                if (Test-Path -LiteralPath $catFile) {
                    $json = [System.IO.File]::ReadAllText($catFile, [System.Text.Encoding]::UTF8)
                }
            } finally {
                [System.Threading.Monitor]::Exit($shared.CatalogLock)
            }
            Send-Json $res 200 $json
        }
        elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/catalog") {
            $body = Read-BodyText $req
            [System.Threading.Monitor]::Enter($shared.CatalogLock)
            try {
                $catFile = Join-Path $rootNorm "catalogo.json"
                $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
                [System.IO.File]::WriteAllText($catFile, $body, $utf8NoBom)
            } finally {
                [System.Threading.Monitor]::Exit($shared.CatalogLock)
            }
            Send-Json $res 200 '{"ok":true}'
        }
        elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/api/scan") {
            $q = Parse-Utf8Query $req.RawUrl
            $folderParam = ($q["folder"] + "").Trim()
            $fileList = New-Object System.Collections.Generic.List[System.IO.FileInfo]

            if (-not [string]::IsNullOrWhiteSpace($folderParam)) {
                $subDir = Resolve-SafePath $folderParam
                if ($subDir -and (Test-Path -LiteralPath $subDir -PathType Container)) {
                    $dirInfo = New-Object System.IO.DirectoryInfo($subDir)
                    Collect-FilesFast $dirInfo $fileList $false
                }
            } else {
                $rootInfo = New-Object System.IO.DirectoryInfo($rootNorm)
                Collect-FilesFast $rootInfo $fileList $false
            }

            $sb = New-Object System.Text.StringBuilder 32768
            [void]$sb.Append('{"ok":true,"rootName":"')
            [void]$sb.Append((Escape-JsonStr $rootName))
            [void]$sb.Append('","folder":"')
            [void]$sb.Append((Escape-JsonStr $folderParam))
            [void]$sb.Append('","files":[')

            $first = $true
            foreach ($f in $fileList) {
                if (-not $first) { [void]$sb.Append(',') }
                $first = $false
                $rel = $f.FullName.Substring($rootPrefixLen) -replace '\\', '/'
                $ms = ([DateTimeOffset]$f.LastWriteTimeUtc).ToUnixTimeMilliseconds()
                [void]$sb.Append('{"relPath":"')
                [void]$sb.Append((Escape-JsonStr $rel))
                [void]$sb.Append('","name":"')
                [void]$sb.Append((Escape-JsonStr $f.Name))
                [void]$sb.Append('","size":')
                [void]$sb.Append($f.Length)
                [void]$sb.Append(',"lastModified":')
                [void]$sb.Append($ms)
                [void]$sb.Append('}')
            }
            [void]$sb.Append(']}')
            Send-Json $res 200 $sb.ToString()
        }
        elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/prepare-collection-zip") {
            $data = (Read-BodyText $req) | ConvertFrom-Json
            $colName = ($data.collection + "").Trim()
            if ([string]::IsNullOrWhiteSpace($colName)) {
                Send-Json $res 400 '{"ok":false,"error":"Colecao nao informada."}'
                return
            }

            $catJsonText = '{"projects":[]}'
            [System.Threading.Monitor]::Enter($shared.CatalogLock)
            try {
                $catFile = Join-Path $rootNorm "catalogo.json"
                if (Test-Path -LiteralPath $catFile) {
                    $catJsonText = [System.IO.File]::ReadAllText($catFile, [System.Text.Encoding]::UTF8)
                }
            } finally {
                [System.Threading.Monitor]::Exit($shared.CatalogLock)
            }

            $catObj = $catJsonText | ConvertFrom-Json
            $matching = @($catObj.projects | Where-Object {
                ($_.collection + "").Trim() -eq $colName -and (-not $_.missingOnDisk) -and ($_.id -ne "__root__")
            })

            if ($matching.Count -eq 0) {
                Send-Json $res 404 '{"ok":false,"error":"Nenhum modelo disponivel no disco para esta colecao."}'
                return
            }

            $token = [Guid]::NewGuid().ToString("N")
            $tempZip = Join-Path ([System.IO.Path]::GetTempPath()) ("papervault_dl_" + $token + ".zip")
            $safeZipTitle = ($colName -replace '[\\/:*?"<>|]', '_').Trim()
            if ([string]::IsNullOrWhiteSpace($safeZipTitle)) { $safeZipTitle = "Colecao" }

            $usedEntries = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
            $addedFiles = 0

            $zipFs = [System.IO.File]::Create($tempZip)
            try {
                $zip = New-Object System.IO.Compression.ZipArchive($zipFs, [System.IO.Compression.ZipArchiveMode]::Create, $false, [System.Text.Encoding]::UTF8)
                try {
                    foreach ($proj in $matching) {
                        $projDir = Resolve-SafePath ($proj.id + "")
                        if (-not $projDir -or -not (Test-Path -LiteralPath $projDir -PathType Container)) { continue }

                        $catSeg = (($proj.category + "").Trim() -replace '[\\/:*?"<>|]', '_')
                        if ([string]::IsNullOrWhiteSpace($catSeg)) { $catSeg = "Geral" }

                        $leafSeg = (($proj.id + "") -split '/')[-1] -replace '[\\/:*?"<>|]', '_'
                        if ([string]::IsNullOrWhiteSpace($leafSeg)) { $leafSeg = "Modelo" }

                        $pFiles = New-Object System.Collections.Generic.List[System.IO.FileInfo]
                        $pDirInfo = New-Object System.IO.DirectoryInfo($projDir)
                        Collect-FilesFast $pDirInfo $pFiles $true

                        $projPrefixLen = $projDir.TrimEnd('\', '/').Length + 1
                        foreach ($pf in $pFiles) {
                            $innerRel = $pf.FullName.Substring($projPrefixLen) -replace '\\', '/'
                            $entryPath = "$catSeg/$leafSeg/$innerRel"
                            if ($usedEntries.Add($entryPath)) {
                                [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                                    $zip,
                                    $pf.FullName,
                                    $entryPath,
                                    [System.IO.Compression.CompressionLevel]::Fastest
                                ) | Out-Null
                                $addedFiles++
                            }
                        }
                    }
                } finally {
                    $zip.Dispose()
                }
            } finally {
                $zipFs.Close()
            }

            if ($addedFiles -eq 0) {
                Remove-Item -LiteralPath $tempZip -Force -ErrorAction SilentlyContinue
                Send-Json $res 404 '{"ok":false,"error":"Nenhum arquivo encontrado para compactar."}'
                return
            }

            $zipLen = (Get-Item -LiteralPath $tempZip).Length
            $shared.Downloads[$token] = @{
                Path = $tempZip
                FileName = "$safeZipTitle.zip"
            }

            $resp = '{"ok":true,"token":"' + $token + '","filename":"' + (Escape-JsonStr "$safeZipTitle.zip") + '","files":' + $addedFiles + ',"size":' + $zipLen + '}'
            Send-Json $res 200 $resp
        }
        elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/api/download-zip") {
            $q = Parse-Utf8Query $req.RawUrl
            $token = ($q["token"] + "").Trim()
            $entry = $shared.Downloads[$token]
            if (-not $entry) { $res.StatusCode = 404; return }
            $shared.Downloads.Remove($token)
            $zipPath = $entry.Path
            if (-not (Test-Path -LiteralPath $zipPath -PathType Leaf)) { $res.StatusCode = 404; return }

            $fs = [System.IO.File]::Open($zipPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
            try {
                $res.StatusCode = 200
                $res.ContentType = "application/zip"
                $res.ContentLength64 = $fs.Length
                $encName = [System.Uri]::EscapeDataString($entry.FileName)
                $res.Headers["Content-Disposition"] = "attachment; filename*=UTF-8''$encName"
                $fs.CopyTo($res.OutputStream)
            } finally {
                $fs.Close()
                Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
            }
        }
        elseif ($req.HttpMethod -eq "GET" -and $rawPath -eq "/api/duplicates") {
            $fileList = New-Object System.Collections.Generic.List[System.IO.FileInfo]
            $rootInfo = New-Object System.IO.DirectoryInfo($rootNorm)
            Collect-FilesFast $rootInfo $fileList $true

            $bySize = @{}
            foreach ($f in $fileList) {
                if ($f.Length -le 0) { continue }
                $key = [string]$f.Length
                if (-not $bySize.ContainsKey($key)) {
                    $bySize[$key] = New-Object System.Collections.Generic.List[System.IO.FileInfo]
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
                            $byHash[$h] = New-Object System.Collections.Generic.List[System.IO.FileInfo]
                        }
                        $byHash[$h].Add($f)
                    } catch {}
                }
            }

            $sb = New-Object System.Text.StringBuilder 8192
            [long]$wastedBytes = 0
            $groupsSb = New-Object System.Text.StringBuilder 8192
            $firstGroup = $true

            foreach ($hKey in $byHash.Keys) {
                $gFiles = $byHash[$hKey]
                if ($gFiles.Count -lt 2) { continue }
                $itemSize = [long]$gFiles[0].Length
                $wastedBytes += ($itemSize * ($gFiles.Count - 1))

                if (-not $firstGroup) { [void]$groupsSb.Append(',') }
                $firstGroup = $false
                [void]$groupsSb.Append('{"hash":"')
                [void]$groupsSb.Append((Escape-JsonStr $hKey))
                [void]$groupsSb.Append('","size":')
                [void]$groupsSb.Append($itemSize)
                [void]$groupsSb.Append(',"files":[')

                $firstFile = $true
                foreach ($gf in $gFiles) {
                    if (-not $firstFile) { [void]$groupsSb.Append(',') }
                    $firstFile = $false
                    $rel = $gf.FullName.Substring($rootPrefixLen) -replace '\\', '/'
                    $dirPart = if ($rel -match '/') { ($rel -replace '/[^/]+$', '') } else { "(Raiz)" }
                    [void]$groupsSb.Append('{"relPath":"')
                    [void]$groupsSb.Append((Escape-JsonStr $rel))
                    [void]$groupsSb.Append('","name":"')
                    [void]$groupsSb.Append((Escape-JsonStr $gf.Name))
                    [void]$groupsSb.Append('","folder":"')
                    [void]$groupsSb.Append((Escape-JsonStr $dirPart))
                    [void]$groupsSb.Append('","size":')
                    [void]$groupsSb.Append($gf.Length)
                    [void]$groupsSb.Append('}')
                }
                [void]$groupsSb.Append(']}')
            }

            [void]$sb.Append('{"ok":true,"wastedBytes":')
            [void]$sb.Append($wastedBytes)
            [void]$sb.Append(',"groups":[')
            [void]$sb.Append($groupsSb.ToString())
            [void]$sb.Append(']}')
            Send-Json $res 200 $sb.ToString()
        }
        elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/save-cover") {
            $q = Parse-Utf8Query $req.RawUrl
            $folderParam = $q["folder"] + ""
            $safeFolderSegs = ($folderParam -split '[/\\]') | Where-Object { $_ -and $_ -ne "." -and $_ -ne ".." } | ForEach-Object {
                ($_ -replace '[:*?"<>|]', '_').Trim()
            }
            if (-not $safeFolderSegs) { Send-Json $res 400 '{"ok":false,"error":"Pasta invalida."}'; return }
            $relFolder = ($safeFolderSegs -join '\')
            $targetDir = [System.IO.Path]::GetFullPath((Join-Path $rootNorm $relFolder))
            if (-not $targetDir.StartsWith($rootNorm + "\", [System.StringComparison]::OrdinalIgnoreCase)) {
                Send-Json $res 403 '{"ok":false,"error":"Caminho nao permitido."}'; return
            }
            if (-not (Test-Path -LiteralPath $targetDir)) { New-Item -ItemType Directory -Path $targetDir -Force | Out-Null }
            $coverFile = Join-Path $targetDir "_capa.webp"
            $fs = [System.IO.File]::Create($coverFile)
            try { $req.InputStream.CopyTo($fs) } finally { $fs.Close() }
            $ms = ([DateTimeOffset]([System.IO.File]::GetLastWriteTimeUtc($coverFile))).ToUnixTimeMilliseconds()
            $relUrlPath = ($safeFolderSegs -join '/') + "/_capa.webp"
            Send-Json $res 200 ('{"ok":true,"relPath":"' + (Escape-JsonStr $relUrlPath) + '","lastModified":' + $ms + '}')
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

            Send-Json $res 200 ('{"ok":true,"deleted":' + $deletedCount + '}')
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
                Send-Json $res 404 '{"ok":false,"error":"Pasta nao encontrada."}'
            }
        }
        elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/extract-zip") {
            $data = (Read-BodyText $req) | ConvertFrom-Json
            $targetFile = Resolve-SafePath ($data.relPath + "")
            if (-not $targetFile -or -not (Test-Path -LiteralPath $targetFile -PathType Leaf)) {
                Send-Json $res 404 '{"ok":false,"error":"Arquivo .zip nao encontrado."}'; return
            }
            if ([System.IO.Path]::GetExtension($targetFile).ToLowerInvariant() -ne ".zip") {
                Send-Json $res 400 '{"ok":false,"error":"Apenas arquivos .zip sao suportados."}'; return
            }

            $destDir = Split-Path -Parent $targetFile
            Expand-Archive -LiteralPath $targetFile -DestinationPath $destDir -Force
            if ($data.removeZip -eq $true) { Remove-Item -LiteralPath $targetFile -Force -ErrorAction SilentlyContinue }
            Send-Json $res 200 '{"ok":true}'
        }
        elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/delete-folder") {
            $data = (Read-BodyText $req) | ConvertFrom-Json
            $targetDir = Resolve-SafePath ($data.folder + "")
            if (-not $targetDir -or -not (Test-Path -LiteralPath $targetDir -PathType Container)) {
                Send-Json $res 404 '{"ok":false,"error":"Pasta nao encontrada."}'; return
            }
            Remove-Item -LiteralPath $targetDir -Recurse -Force
            Send-Json $res 200 '{"ok":true}'
        }
        elseif ($req.HttpMethod -eq "POST" -and $rawPath -eq "/api/move-folder") {
            $data = (Read-BodyText $req) | ConvertFrom-Json
            $srcDir = Resolve-SafePath ($data.fromFolder + "")
            $dstDir = Resolve-SafePath ($data.toFolder + "")

            if (-not $srcDir -or -not (Test-Path -LiteralPath $srcDir -PathType Container)) {
                Send-Json $res 404 '{"ok":false,"error":"Pasta de origem nao encontrada."}'; return
            }
            if (-not $dstDir) { Send-Json $res 400 '{"ok":false,"error":"Destino invalido."}'; return }
            if (Test-Path -LiteralPath $dstDir) {
                Send-Json $res 409 '{"ok":false,"error":"Ja existe uma pasta com esse nome na categoria de destino."}'; return
            }

            $dstParent = Split-Path -Parent $dstDir
            if (-not (Test-Path -LiteralPath $dstParent)) { New-Item -ItemType Directory -Path $dstParent -Force | Out-Null }

            $srcParent = Split-Path -Parent $srcDir
            Move-Item -LiteralPath $srcDir -Destination $dstDir

            if ($srcParent -ne $rootNorm -and (Test-Path -LiteralPath $srcParent)) {
                $rem = Get-ChildItem -LiteralPath $srcParent -Force -ErrorAction SilentlyContinue
                if (-not $rem) { Remove-Item -LiteralPath $srcParent -Force -ErrorAction SilentlyContinue }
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
                Send-Json $res 400 '{"ok":false,"error":"Pasta ou nome de arquivo invalido."}'; return
            }

            $allSegs = @($safeFolderSegs) + @($safeSubSegs)
            $relFolder = ($allSegs -join '\')
            $targetDir = [System.IO.Path]::GetFullPath((Join-Path $rootNorm $relFolder))
            if (-not $targetDir.StartsWith($rootNorm + "\", [System.StringComparison]::OrdinalIgnoreCase)) {
                Send-Json $res 403 '{"ok":false,"error":"Caminho nao permitido."}'; return
            }

            if (-not (Test-Path -LiteralPath $targetDir)) { New-Item -ItemType Directory -Path $targetDir -Force | Out-Null }

            $destFile = Join-Path $targetDir $safeFile
            $fs = [System.IO.File]::Create($destFile)
            try { $req.InputStream.CopyTo($fs) } finally { $fs.Close() }

            $extracted = $false
            if ($extractZip -and [System.IO.Path]::GetExtension($destFile).ToLowerInvariant() -eq ".zip") {
                Expand-Archive -LiteralPath $destFile -DestinationPath $targetDir -Force
                $extracted = $true
                if ($removeZip) { Remove-Item -LiteralPath $destFile -Force -ErrorAction SilentlyContinue }
            }

            $respJson = '{"ok":true,"folder":"' + (Escape-JsonStr ($safeFolderSegs -join '/')) + '","extracted":' + ($extracted.ToString().ToLower()) + '}'
            Send-Json $res 200 $respJson
        }
        elseif ($req.HttpMethod -eq "GET" -and $rawPath.StartsWith("/files/")) {
            $relRaw = [System.Uri]::UnescapeDataString($rawPath.Substring(7))
            $targetFile = Resolve-SafePath $relRaw
            $cacheSec = if ($relRaw.ToLowerInvariant().EndsWith("/_capa.webp")) { 2592000 } else { 0 }
            Send-StaticFile $res $targetFile $cacheSec
        }
        else {
            $res.StatusCode = 404
        }
    } catch {
        try { Send-Json $res 500 ('{"ok":false,"error":"' + (Escape-JsonStr $_.Exception.Message) + '"}') } catch {}
    } finally {
        try { $res.Close() } catch {}
    }
}

$jobs = New-Object System.Collections.Generic.List[object]

try {
    while ($shared.Running -and $listener.IsListening) {
        for ($i = $jobs.Count - 1; $i -ge 0; $i--) {
            if ($jobs[$i].Handle.IsCompleted) {
                try { $jobs[$i].PS.EndInvoke($jobs[$i].Handle) } catch {}
                $jobs[$i].PS.Dispose()
                $jobs.RemoveAt($i)
            }
        }

        try { $context = $listener.GetContext() } catch { break }

        $ps = [powershell]::Create()
        $ps.RunspacePool = $pool
        [void]$ps.AddScript($workerScript).AddArgument($context).AddArgument($shared)
        $handle = $ps.BeginInvoke()
        $jobs.Add([pscustomobject]@{ PS = $ps; Handle = $handle })
    }
} finally {
    foreach ($j in $jobs) {
        try { $j.PS.EndInvoke($j.Handle) } catch {}
        try { $j.PS.Dispose() } catch {}
    }
    try { $pool.Close(); $pool.Dispose() } catch {}
    try { $listener.Stop(); $listener.Close() } catch {}
}