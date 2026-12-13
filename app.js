const THEME_KEY = "papervault_theme";
const PAGE_SIZE = 48;
const CATEGORY_RULES = {
  pdo: { label: "Pepakura (.pdo)", color: "#a78bfa", exts: ["pdo"] },
  pdf: { label: "Documentos (.pdf)", color: "#fb7185", exts: ["pdf"] },
  img: { label: "Imagens / Texturas", color: "#34d399", exts: ["png", "jpg", "jpeg", "webp", "bmp", "gif", "svg", "tga", "tif", "tiff"] },
  zip: { label: "Compactados", color: "#fbbf24", exts: ["zip", "rar", "7z", "tar", "gz"] },
  vec3d: { label: "3D / Vetores", color: "#38bdf8", exts: ["obj", "stl", "fbx", "dae", "blend", "dxf", "ai", "cdr", "eps", "studio3"] },
  other: { label: "Outros", color: "#94a3b8", exts: [] }
};
const STATUS_ORDER = { "Novo": 0, "Montando": 1, "Imprimindo": 2, "Na fila": 3, "Concluído": 4, "Arquivado": 5 };

let serverOnline = false;
let currentRootName = "";
let projects = [];
let ignoredIds = [];
let ignoredDupHashes = [];
let dashboardSummary = null;
let projectFilesMap = new Map();
let editingProjectId = null;

let draftCoverUrl = "";
let draftCoverBlob = null;
let draftCoverRemoved = false;

let importQueue = [];
let importCustomCoverBlob = null;
let importCustomCoverPreview = "";

let catalogVisibleLimit = PAGE_SIZE;
let duplicateGroups = [];

// =========================================================
// GLOBAL LOADBAR
// =========================================================
let loaderNudgeTimer = null;
let loaderHideTimer = null;
let currentLoaderPct = 0;

function setGlobalLoader(text, pct, autoNudgeMax = null) {
  clearTimeout(loaderHideTimer);
  clearInterval(loaderNudgeTimer);

  const wrap = document.getElementById("globalLoader");
  const textEl = document.getElementById("globalLoaderText");
  const pctEl = document.getElementById("globalLoaderPct");
  const fillEl = document.getElementById("globalLoaderFill");

  currentLoaderPct = Math.max(0, Math.min(100, Math.round(pct)));
  wrap.classList.add("show");
  textEl.textContent = text;
  pctEl.textContent = `${currentLoaderPct}%`;
  fillEl.style.width = `${currentLoaderPct}%`;

  if (autoNudgeMax !== null && autoNudgeMax > currentLoaderPct) {
    loaderNudgeTimer = setInterval(() => {
      if (currentLoaderPct < autoNudgeMax) {
        const step = Math.max(1, Math.ceil((autoNudgeMax - currentLoaderPct) * 0.14));
        currentLoaderPct = Math.min(autoNudgeMax, currentLoaderPct + step);
        pctEl.textContent = `${currentLoaderPct}%`;
        fillEl.style.width = `${currentLoaderPct}%`;
      } else {
        clearInterval(loaderNudgeTimer);
      }
    }, 320);
  }
}

function hideGlobalLoader(completeFirst = true, doneText = "Concluído!") {
  clearInterval(loaderNudgeTimer);
  clearTimeout(loaderHideTimer);
  const wrap = document.getElementById("globalLoader");
  const textEl = document.getElementById("globalLoaderText");
  const pctEl = document.getElementById("globalLoaderPct");
  const fillEl = document.getElementById("globalLoaderFill");

  if (completeFirst) {
    textEl.textContent = doneText;
    pctEl.textContent = "100%";
    fillEl.style.width = "100%";
    loaderHideTimer = setTimeout(() => {
      wrap.classList.remove("show");
      fillEl.style.width = "0%";
    }, 350);
  } else {
    wrap.classList.remove("show");
    fillEl.style.width = "0%";
  }
}

// Theme
function applyTheme(t) { document.documentElement.setAttribute("data-theme", t); localStorage.setItem(THEME_KEY, t); }
applyTheme(localStorage.getItem(THEME_KEY) || "dark");
document.getElementById("themeToggle").addEventListener("click", () => {
  applyTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark");
});

// Navigation
document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.view));
});

function switchView(viewName) {
  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => btn.classList.toggle("active", btn.dataset.view === viewName));
  document.getElementById("viewDashboard").classList.toggle("active", viewName === "dashboard");
  document.getElementById("viewCatalog").classList.toggle("active", viewName === "catalog");
  document.getElementById("viewCollections").classList.toggle("active", viewName === "collections");
  document.getElementById("viewImporter").classList.toggle("active", viewName === "importer");

  const titles = {
    dashboard: "Dashboard da Coleção",
    catalog: "Catálogo de Papercrafts",
    collections: "Gerenciar Coleções",
    importer: "Importador para o HD"
  };
  document.getElementById("pageTitle").textContent = titles[viewName] || "PaperVault";

  if (viewName === "catalog") {
    catalogVisibleLimit = PAGE_SIZE;
    renderCatalog();
  } else if (viewName === "collections") {
    renderCollectionsView();
  }
}

// =========================================================
// HELPERS DE ESCALA, COLEÇÃO & TEXTO
// =========================================================
function normalizeModelName(str) {
  return String(str ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\(\s*1\s*[-:]\s*[\d.,]+\s*\)/g, "")
    .replace(/\(\s*\d+\s*\)\s*$/g, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatScaleValue(raw) {
  const clean = String(raw ?? "").trim().replace(/^1\s*:/i, "").trim();
  return clean ? `1:${clean}` : "";
}

function parseScaleInput(stored) {
  return String(stored ?? "").trim().replace(/^1\s*:/i, "").trim();
}

function formatFolderScaleTag(formattedScale) {
  return formattedScale ? formattedScale.replace(/:/g, "-") : "1-?";
}

function appendScaleToFolderName(baseName, scaleTag) {
  const cleanBase = sanitizeFolderSeg(baseName) || "Modelo";
  if (cleanBase.toLowerCase().endsWith(`(${scaleTag.toLowerCase()})`)) return cleanBase;
  return `${cleanBase} (${scaleTag})`;
}

function resolveUniqueFolder(catSeg, desiredName, extraReserved = new Set()) {
  const existingLower = new Set(projects.map((p) => p.id.toLowerCase()));
  for (const r of extraReserved) existingLower.add(r.toLowerCase());

  let candidate = `${catSeg}/${desiredName}`;
  if (!existingLower.has(candidate.toLowerCase())) {
    extraReserved.add(candidate);
    return candidate;
  }

  let n = 2;
  while (existingLower.has(`${catSeg}/${desiredName} (${n})`.toLowerCase())) {
    n++;
  }
  candidate = `${catSeg}/${desiredName} (${n})`;
  extraReserved.add(candidate);
  return candidate;
}

function getSelectOrNewValue(selId, inputId, fallback = "") {
  const sel = document.getElementById(selId);
  if (sel.value === "__new__") {
    return document.getElementById(inputId).value.trim() || fallback;
  }
  return sel.value.trim() || fallback;
}

function toggleNewInput(selId, inputId) {
  const sel = document.getElementById(selId);
  const inp = document.getElementById(inputId);
  inp.style.display = sel.value === "__new__" ? "block" : "none";
}

function getCategoryType(ext) {
  for (const [key, rule] of Object.entries(CATEGORY_RULES)) {
    if (key !== "other" && rule.exts.includes(ext)) return key;
  }
  return "other";
}
function cleanTitle(name) { return name.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim(); }
function encodeRelPath(rel) { return rel.split("/").map(encodeURIComponent).join("/"); }
function sanitizeFolderSeg(str) { return (str || "").replace(/[\\/:*?"<>|]/g, "_").trim(); }

// =========================================================
// WEBP COVER HELPERS
// =========================================================
function imageSourceToWebpBlob(srcOrFile, maxWidth = 360, quality = 0.72) {
  return new Promise((resolve) => {
    const isFile = srcOrFile instanceof File || srcOrFile instanceof Blob;
    const url = isFile ? URL.createObjectURL(srcOrFile) : srcOrFile;
    const img = new Image();
    img.onload = () => {
      try {
        const scale = img.width > maxWidth ? maxWidth / img.width : 1;
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => {
          if (isFile) URL.revokeObjectURL(url);
          resolve(blob || null);
        }, "image/webp", quality);
      } catch {
        if (isFile) URL.revokeObjectURL(url);
        resolve(null);
      }
    };
    img.onerror = () => {
      if (isFile) URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result || "");
    reader.onerror = () => resolve("");
    reader.readAsDataURL(blob);
  });
}

async function uploadCoverWebp(folderId, blob) {
  if (!blob || !folderId || folderId === "__root__") return "";
  const res = await fetch(`/api/save-cover?folder=${encodeURIComponent(folderId)}`, {
    method: "POST",
    body: blob
  });
  const data = await res.json();
  if (!res.ok || !data.ok) return "";
  return `/files/${encodeRelPath(data.relPath)}?v=${Date.now()}`;
}

async function deleteCoverWebp(folderId) {
  if (!folderId || folderId === "__root__" || !serverOnline) return;
  try {
    await fetch("/api/delete-files", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ relPaths: [`${folderId}/_capa.webp`] })
    });
  } catch {}
}

// =========================================================
// SERVER SYNC & ACTIONS
// =========================================================
async function syncFromServer(showNotify = false) {
  const rescanBtn = document.getElementById("rescanBtn");
  rescanBtn.disabled = true;
  setGlobalLoader("Conectando ao servidor local...", 10, 22);

  try {
    const pingRes = await fetch("/api/ping", { cache: "no-store" });
    if (!pingRes.ok) throw new Error("Servidor offline");
    const pingData = await pingRes.json();

    serverOnline = true;
    currentRootName = pingData.rootName || "HD Local";
    document.getElementById("offlineBanner").classList.remove("show");

    setGlobalLoader(`Lendo arquivos e catalogo.json de "${currentRootName}"...`, 25, 62);

    const [catRes, scanRes] = await Promise.all([
      fetch("/api/catalog", { cache: "no-store" }),
      fetch("/api/scan", { cache: "no-store" })
    ]);
    const catJson = await catRes.json();
    const scanJson = await scanRes.json();

    const rawFiles = Array.isArray(scanJson.files) ? scanJson.files : (scanJson.files ? [scanJson.files] : []);
    const diskProjects = Array.isArray(catJson.projects) ? catJson.projects : [];
    ignoredIds = Array.isArray(catJson.ignoredIds) ? catJson.ignoredIds : [];
    ignoredDupHashes = Array.isArray(catJson.ignoredDupHashes) ? catJson.ignoredDupHashes : [];

    setGlobalLoader(`Organizando ${rawFiles.length} arquivo(s)...`, 66);
    await reconcileCatalogWithDisk(rawFiles, diskProjects, showNotify);
    hideGlobalLoader(true);
  } catch {
    serverOnline = false;
    hideGlobalLoader(false);
    document.getElementById("offlineBanner").classList.add("show");
    document.getElementById("statusDot").className = "dot offline";
    document.getElementById("statusText").textContent = "Servidor desligado";
    document.getElementById("statusFolder").textContent = "Inicie pelo Abrir-PaperVault.bat";
    refreshAllUI();
  } finally {
    rescanBtn.disabled = false;
  }
}

async function reconcileCatalogWithDisk(rawFiles, diskProjects, showNotify) {
  const validFiles = [];
  const coverFilesByDir = new Map();

  for (const f of rawFiles) {
    const parts = f.relPath.split("/").filter(Boolean);
    const dirPath = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
    const lower = f.name.toLowerCase();

    if (lower === "_capa.webp" && dirPath) {
      coverFilesByDir.set(dirPath, f.relPath);
      continue;
    }

    const ext = lower.includes(".") ? lower.split(".").pop() : "sem_ext";
    validFiles.push({
      name: f.name, relPath: f.relPath, dirPath,
      size: Number(f.size) || 0, lastModified: Number(f.lastModified) || 0,
      ext, cat: getCategoryType(ext), url: "/files/" + encodeRelPath(f.relPath)
    });
  }

  const filesByDir = new Map();
  const ancestorDirsWithFiles = new Set();
  for (const f of validFiles) {
    if (!filesByDir.has(f.dirPath)) filesByDir.set(f.dirPath, []);
    filesByDir.get(f.dirPath).push(f);

    if (f.dirPath) {
      const segs = f.dirPath.split("/");
      for (let i = 1; i <= segs.length; i++) {
        ancestorDirsWithFiles.add(segs.slice(0, i).join("/"));
      }
    }
  }

  const diskMap = new Map();
  for (const p of diskProjects) diskMap.set(p.id, p);
  const ignoredSet = new Set(ignoredIds);

  const CORE_CATS = new Set(["pdo", "pdf", "zip", "vec3d"]);
  const allDirs = Array.from(filesByDir.keys()).filter((d) => d !== "").sort((a, b) => a.split("/").length - b.split("/").length);
  const projectDirs = new Set();

  const hasAncestor = (d, set) => {
    const s = d.split("/");
    for (let i = 1; i < s.length; i++) if (set.has(s.slice(0, i).join("/"))) return true;
    return false;
  };
  const hasDescendant = (d, set) => {
    const p = d + "/";
    for (const item of set) if (item.startsWith(p)) return true;
    return false;
  };

  for (const existingId of Array.from(diskMap.keys()).sort((a, b) => a.split("/").length - b.split("/").length)) {
    if (existingId === "__root__" || ignoredSet.has(existingId)) continue;
    if (ancestorDirsWithFiles.has(existingId) && !hasAncestor(existingId, projectDirs)) {
      projectDirs.add(existingId);
    }
  }

  for (const dir of allDirs) {
    if (!hasAncestor(dir, projectDirs) && filesByDir.get(dir).some((f) => CORE_CATS.has(f.cat))) projectDirs.add(dir);
  }
  for (const dir of allDirs) {
    if (!projectDirs.has(dir) && !hasAncestor(dir, projectDirs) && !hasDescendant(dir, projectDirs)) projectDirs.add(dir);
  }

  const grouped = new Map();
  for (const d of projectDirs) grouped.set(d, []);
  const looseFiles = [];

  for (const f of validFiles) {
    if (f.dirPath === "") { looseFiles.push(f); continue; }
    let target = f.dirPath;
    if (!projectDirs.has(target)) {
      const segs = f.dirPath.split("/");
      for (let i = segs.length - 1; i >= 1; i--) {
        const cand = segs.slice(0, i).join("/");
        if (projectDirs.has(cand)) { target = cand; break; }
      }
    }
    if (!grouped.has(target)) grouped.set(target, []);
    grouped.get(target).push(f);
  }
  if (looseFiles.length > 0) grouped.set("__root__", looseFiles);

  projectFilesMap.clear();
  const nowIso = new Date().toISOString();
  const finalProjects = [];
  const seen = new Set();
  let newCount = 0, missingCount = 0;

  for (const [id, pFiles] of grouped.entries()) {
    if (ignoredSet.has(id)) continue;
    seen.add(id);
    projectFilesMap.set(id, pFiles);

    let size = 0, pdo = 0, pdf = 0, img = 0, zip = 0, other = 0;
    for (const f of pFiles) {
      size += f.size;
      if (f.cat === "pdo") pdo++;
      else if (f.cat === "pdf") pdf++;
      else if (f.cat === "img") img++;
      else if (f.cat === "zip") zip++;
      else other++;
    }

    const existing = diskMap.get(id);
    const parts = id.split("/");
    const defTitle = id === "__root__" ? "Arquivos Soltos na Raiz" : cleanTitle(parts[parts.length - 1]);
    const defCat = id !== "__root__" && parts.length >= 2 ? cleanTitle(parts[0]) : "Geral";

    if (existing) {
      let coverVal = existing.cover || "";
      if (!coverVal && coverFilesByDir.has(id)) {
        coverVal = "/files/" + encodeRelPath(coverFilesByDir.get(id));
      }
      finalProjects.push({
        ...existing,
        cover: coverVal,
        collection: existing.collection || "",
        folderPath: id === "__root__" ? "(Raiz)" : id,
        missingOnDisk: false,
        stats: { files: pFiles.length, size, pdo, pdf, img, zip, other }
      });
    } else {
      newCount++;
      const diskCover = coverFilesByDir.has(id) ? ("/files/" + encodeRelPath(coverFilesByDir.get(id))) : "";
      finalProjects.push({
        id, title: defTitle,
        folderPath: id === "__root__" ? "(Raiz)" : id,
        category: defCat, collection: "", status: "Novo", difficulty: "", scale: "",
        pages: "", pagesDone: "", paperType: "",
        tags: [], notes: "", cover: diskCover, missingOnDisk: false,
        stats: { files: pFiles.length, size, pdo, pdf, img, zip, other },
        createdAt: nowIso, updatedAt: nowIso
      });
    }
  }

  for (const [id, oldProj] of diskMap.entries()) {
    if (!seen.has(id) && !ignoredSet.has(id)) {
      missingCount++;
      finalProjects.push({ ...oldProj, collection: oldProj.collection || "", missingOnDisk: true });
    }
  }

  const toMigrateOrGen = finalProjects.filter((p) => {
    if (p.missingOnDisk || p.id === "__root__") return false;
    if (p.cover && p.cover.startsWith("data:image/")) return true;
    if (!p.cover && pickBestCoverImage(projectFilesMap.get(p.id) || [])) return true;
    return false;
  });

  let coversUpdated = false;
  for (let i = 0; i < toMigrateOrGen.length; i++) {
    const p = toMigrateOrGen[i];
    const pct = 68 + Math.round(((i + 1) / toMigrateOrGen.length) * 24);
    setGlobalLoader(`Otimizando capas WebP (${i + 1}/${toMigrateOrGen.length}): ${p.title}`, pct);

    let src = "";
    if (p.cover && p.cover.startsWith("data:image/")) {
      src = p.cover;
    } else {
      const bestImg = pickBestCoverImage(projectFilesMap.get(p.id) || []);
      if (bestImg) src = bestImg.url;
    }
    if (!src) continue;

    const blob = await imageSourceToWebpBlob(src, 360, 0.72);
    if (blob) {
      const savedUrl = await uploadCoverWebp(p.id, blob);
      if (savedUrl) {
        p.cover = savedUrl;
        coversUpdated = true;
      }
    }
  }

  projects = finalProjects;
  dashboardSummary = buildDashboardSummary(currentRootName, validFiles, nowIso);

  if (newCount > 0 || missingCount > 0 || coversUpdated || diskProjects.length === 0) {
    setGlobalLoader("Salvando catalogo.json...", 95);
    await saveCatalogToDisk(false);
  }

  refreshAllUI();
  if (showNotify) showToast(`Sincronizado! ${newCount} novo(s), ${projects.length} no catálogo.`);
}

async function saveCatalogToDisk(notify = true) {
  if (!serverOnline) { showToast("Servidor local offline."); return false; }
  const payload = {
    version: 1,
    app: "PaperVault",
    rootName: currentRootName,
    updatedAt: new Date().toISOString(),
    ignoredIds,
    ignoredDupHashes,
    projects
  };
  const res = await fetch("/api/catalog", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error("Erro ao gravar catalogo.json");
  if (notify) showToast("Salvo no catalogo.json!");
  return true;
}

async function openFolderInExplorer(folderRel) {
  if (!serverOnline) return showToast("Disponível apenas com o servidor local.");
  const res = await fetch("/api/open-folder", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder: folderRel })
  });
  if (!res.ok) showToast("Não foi possível abrir a pasta no Explorer.");
}

async function clearAllMissingProjects() {
  const missingList = projects.filter((p) => p.missingOnDisk);
  if (!missingList.length) return;
  if (!confirm(`Excluir todos os ${missingList.length} modelo(s) ausente(s) do catálogo?\n\n(Isso limpa apenas os registros do catalogo.json que não existem mais na mídia.)`)) {
    return;
  }
  setGlobalLoader("Atualizando catalogo.json...", 55, 90);
  try {
    projects = projects.filter((p) => !p.missingOnDisk);
    if (document.getElementById("catFilterStatus").value === "__missing__") {
      document.getElementById("catFilterStatus").value = "all";
    }
    await saveCatalogToDisk(false);
    refreshAllUI();
    hideGlobalLoader(true);
    showToast(`${missingList.length} item(ns) ausente(s) excluído(s) do catálogo!`);
  } catch (err) {
    hideGlobalLoader(false);
    showToast("Erro: " + err.message);
  }
}

document.getElementById("dashClearMissingBtn").addEventListener("click", clearAllMissingProjects);
document.getElementById("catClearMissingBtn").addEventListener("click", clearAllMissingProjects);

document.getElementById("rescanBtn").addEventListener("click", () => syncFromServer(true));
document.getElementById("openRootExplorerBtn").addEventListener("click", () => openFolderInExplorer(""));

document.getElementById("shutdownBtn").addEventListener("click", async () => {
  if (!serverOnline) return;
  const shutBtn = document.getElementById("shutdownBtn");
  shutBtn.disabled = true;
  shutBtn.textContent = "Fazendo backup...";
  setGlobalLoader("Fazendo backup do catalogo.json e encerrando servidor, aguarde...", 45, 92);

  try {
    await fetch("/api/shutdown", { method: "POST" });
  } catch {}

  serverOnline = false;
  hideGlobalLoader(true, "Backup salvo e servidor encerrado!");
  document.getElementById("statusDot").className = "dot offline";
  document.getElementById("statusText").textContent = "Servidor encerrado";
  document.getElementById("statusFolder").textContent = "Backup salvo. Pode fechar esta aba.";
  document.getElementById("offlineBanner").classList.add("show");
  shutBtn.textContent = "Servidor Encerrado";
  showToast("Backup salvo em catalogo.backup.json e servidor desligado!");
});

document.getElementById("restoreIgnoredBtn").addEventListener("click", async () => {
  if (!ignoredIds.length) return;
  ignoredIds = [];
  await saveCatalogToDisk(false);
  await syncFromServer(true);
});

function pickBestCoverImage(files) {
  const imgs = files.filter((f) => f.cat === "img" && f.ext !== "svg" && f.ext !== "tga");
  if (!imgs.length) return null;
  const priority = ["cover", "capa", "preview", "thumb", "front", "foto", "render", "01", "1"];
  imgs.sort((a, b) => {
    const an = a.name.toLowerCase(), bn = b.name.toLowerCase();
    const ai = priority.findIndex((k) => an.includes(k));
    const bi = priority.findIndex((k) => bn.includes(k));
    if (ai !== -1 && bi === -1) return -1;
    if (bi !== -1 && ai === -1) return 1;
    if (ai !== -1 && bi !== -1 && ai !== bi) return ai - bi;
    return a.name.localeCompare(b.name);
  });
  return imgs[0];
}

function buildDashboardSummary(rootName, validFiles, scannedAt) {
  const categories = {};
  for (const k of Object.keys(CATEGORY_RULES)) categories[k] = { count: 0, size: 0 };
  const extMap = new Map(), folderSet = new Set();
  let totalSize = 0;
  for (const f of validFiles) {
    totalSize += f.size;
    categories[f.cat].count += 1; categories[f.cat].size += f.size;
    extMap.set(f.ext, (extMap.get(f.ext) || 0) + 1);
    if (f.dirPath) folderSet.add(f.dirPath);
  }
  const topExtensions = Array.from(extMap.entries()).sort((a, b) => b[1] - a[1]).slice(0, 7).map(([ext, count]) => ({ ext, count }));
  return { rootName, scannedAt, totalFiles: validFiles.length, totalSize, totalFolders: folderSet.size, categories, topExtensions };
}

// =========================================================
// RENDERING
// =========================================================
function refreshAllUI() {
  const hasData = projects.length > 0 || (dashboardSummary && dashboardSummary.totalFiles > 0);
  document.getElementById("dashboardEmpty").style.display = hasData ? "none" : "block";
  document.getElementById("dashboardContent").style.display = hasData ? "block" : "none";
  document.getElementById("catalogEmptyNote").style.display = projects.length ? "none" : "block";
  document.getElementById("catalogWorkspace").style.display = projects.length ? "block" : "none";
  document.getElementById("navCatalogCount").textContent = projects.length;

  const uniqueColsCount = new Set(projects.map((p) => (p.collection || "").trim()).filter(Boolean)).size;
  document.getElementById("navCollectionsCount").textContent = uniqueColsCount;

  const missingCount = projects.filter((p) => p.missingOnDisk).length;
  document.getElementById("dashClearMissingBtn").style.display = missingCount > 0 ? "inline-flex" : "none";
  document.getElementById("dashMissingCountSpan").textContent = missingCount;
  document.getElementById("catClearMissingBtn").style.display = missingCount > 0 ? "inline-flex" : "none";
  document.getElementById("catMissingCountSpan").textContent = missingCount;

  const restBtn = document.getElementById("restoreIgnoredBtn");
  restBtn.style.display = ignoredIds.length > 0 ? "inline-flex" : "none";
  document.getElementById("ignoredCountSpan").textContent = ignoredIds.length;

  if (serverOnline) {
    document.getElementById("statusDot").className = "dot online";
    document.getElementById("statusText").textContent = "Conectado à mídia";
    document.getElementById("statusFolder").textContent = `${currentRootName} (Capas WebP)`;
  }
  if (dashboardSummary?.scannedAt) {
    const dt = new Date(dashboardSummary.scannedAt);
    document.getElementById("scanTimestamp").textContent =
      `Pasta: ${currentRootName} • Atualizado às ${dt.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`;
  }
  if (hasData) renderDashboard();
  populateCatalogFilters();
  renderCatalog();
  renderCollectionsView();
}

function renderDashboard() {
  const d = dashboardSummary;
  if (!d) return;
  const novo = projects.filter((p) => p.status === "Novo" && !p.missingOnDisk).length;
  const done = projects.filter((p) => p.status === "Concluído").length;

  document.getElementById("kpiCatalogTotal").textContent = projects.length;
  document.getElementById("kpiCatalogSub").textContent = `${novo} novo(s) • ${done} concluído(s)`;
  document.getElementById("kpiTotalFiles").textContent = d.totalFiles;
  document.getElementById("kpiFilesSub").textContent = `${d.totalFolders} pastas na mídia`;
  const pdo = d.categories.pdo.count, pdf = d.categories.pdf.count;
  document.getElementById("kpiTemplates").textContent = pdo + pdf;
  document.getElementById("kpiTemplatesSub").textContent = `${pdo} .pdo / ${pdf} .pdf`;
  document.getElementById("kpiTotalSize").textContent = formatBytes(d.totalSize);
  document.getElementById("kpiSizeSub").textContent = `Média de ${formatBytes(projects.length ? d.totalSize / projects.length : 0)} por modelo`;

  renderDonut(d.categories, d.totalFiles);
  renderDiagnostics(d);
  renderExtensions(d.topExtensions, d.totalFiles);
  renderDashboardFoldersTable();
}

function renderDonut(categories, total) {
  const svg = document.getElementById("donutSvg");
  const legend = document.getElementById("categoryLegend");
  document.getElementById("donutTotal").textContent = total;
  const cx = 84, cy = 84, r = 63, circ = 2 * Math.PI * r;
  let offset = 0, paths = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--border)" stroke-width="20" />`, legendHtml = "";

  for (const [key, rule] of Object.entries(CATEGORY_RULES)) {
    const cat = categories[key] || { count: 0, size: 0 };
    const pct = total > 0 ? (cat.count / total) * 100 : 0;
    if (cat.count > 0) {
      const dash = (cat.count / total) * circ;
      paths += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${rule.color}" stroke-width="20"
        stroke-dasharray="${dash} ${circ - dash}" stroke-dashoffset="${-offset}" transform="rotate(-90 ${cx} ${cy})" />`;
      offset += dash;
    }
    legendHtml += `<div class="legend-row"><div class="legend-left"><span class="legend-swatch" style="background: ${rule.color};"></span><span>${rule.label}</span></div><div class="legend-right"><span>${formatBytes(cat.size)}</span><strong>${cat.count} (${pct.toFixed(0)}%)</strong></div></div>`;
  }
  svg.innerHTML = paths;
  legend.innerHTML = legendHtml;
}

function renderDiagnostics(d) {
  const noCover = projects.filter((p) => !p.cover && !p.missingOnDisk).length;
  const noTemplate = projects.filter((p) => !p.missingOnDisk && !(p.stats?.pdo) && !(p.stats?.pdf)).length;
  const missing = projects.filter((p) => p.missingOnDisk).length;
  const items = [
    { title: "Pacotes compactados (.zip / .rar / .7z)", desc: "Você pode extrair .zips direto no modal do modelo.", value: d.categories.zip.count, tone: d.categories.zip.count ? "amber" : "green" },
    { title: "Modelos sem capa", desc: "Adicione uma capa pelo modal do card.", value: noCover, tone: noCover ? "amber" : "green" },
    { title: "Pastas sem molde (.pdo ou .pdf)", desc: "Pastas apenas com imagens ou compactados.", value: noTemplate, tone: noTemplate ? "purple" : "green" },
    { title: "Ausentes na mídia", desc: "No catalogo.json, mas não achados na pasta.", value: missing, tone: missing ? "rose" : "green" }
  ];
  document.getElementById("diagnosticsList").innerHTML = items.map((item) => `
    <div class="diag-item">
      <div><div class="diag-title">${item.title}</div><div class="diag-desc">${item.desc}</div></div>
      <span class="diag-badge" style="background: var(--${item.tone}-soft); color: var(--${item.tone});">${item.value}</span>
    </div>`).join("");
}

function renderExtensions(exts, total) {
  const el = document.getElementById("extensionsList");
  if (!exts.length) { el.innerHTML = `<p style="color: var(--text-muted); font-size: 0.85rem;">Sem dados.</p>`; return; }
  const max = exts[0].count || 1;
  el.innerHTML = exts.map((item) => {
    const w = Math.max(4, Math.round((item.count / max) * 100));
    const pct = total > 0 ? ((item.count / total) * 100).toFixed(1) : 0;
    return `<div><div class="ext-row-top"><strong>.${escapeHtml(item.ext)}</strong><span style="color: var(--text-muted);">${item.count} (${pct}%)</span></div><div class="ext-bar-bg"><div class="ext-bar-fill" style="width: ${w}%;"></div></div></div>`;
  }).join("");
}

function renderDashboardFoldersTable() {
  const tbody = document.getElementById("foldersTableBody");
  const q = document.getElementById("folderSearch").value.trim().toLowerCase();
  const sortBy = document.getElementById("folderSort").value;
  let rows = projects.filter((p) => p.title.toLowerCase().includes(q) || p.folderPath.toLowerCase().includes(q));
  rows.sort((a, b) => sortBy === "size" ? (b.stats?.size || 0) - (a.stats?.size || 0) : sortBy === "name" ? a.title.localeCompare(b.title, "pt-BR") : (b.stats?.files || 0) - (a.stats?.files || 0));
  const limited = rows.slice(0, 10);
  if (!limited.length) { tbody.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--text-muted); padding: 20px;">Nenhum projeto.</td></tr>`; return; }

  tbody.innerHTML = limited.map((p) => {
    const s = p.stats || {};
    const pills = [];
    if (s.pdo) pills.push(`<span class="type-pill pill-pdo">${s.pdo} PDO</span>`);
    if (s.pdf) pills.push(`<span class="type-pill pill-pdf">${s.pdf} PDF</span>`);
    if (s.img) pills.push(`<span class="type-pill pill-img">${s.img} IMG</span>`);
    if (s.zip) pills.push(`<span class="type-pill pill-zip">${s.zip} ZIP</span>`);
    if (s.other) pills.push(`<span class="type-pill pill-other">${s.other} Outros</span>`);
    return `<tr style="cursor: pointer;" data-open-project="${escapeHtml(p.id)}">
      <td><strong>${escapeHtml(p.title)}</strong><div style="font-size: 0.75rem; color: var(--text-muted);">${escapeHtml(p.folderPath)}</div></td>
      <td>${s.files || 0}</td><td>${formatBytes(s.size || 0)}</td>
      <td><div class="pill-group">${pills.join("")}</div></td>
    </tr>`;
  }).join("");
}

document.getElementById("folderSearch").addEventListener("input", renderDashboardFoldersTable);
document.getElementById("folderSort").addEventListener("change", renderDashboardFoldersTable);
document.getElementById("foldersTableBody").addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-open-project]");
  if (tr) openProjectModal(tr.dataset.openProject);
});

// =========================================================
// VIEW: COLEÇÕES (MENU LATERAL)
// =========================================================
function renderCollectionsView() {
  const stats = new Map();
  for (const p of projects) {
    const col = (p.collection || "").trim();
    if (!col) continue;
    if (!stats.has(col)) stats.set(col, { total: 0, done: 0 });
    const entry = stats.get(col);
    entry.total += 1;
    if (p.status === "Concluído") entry.done += 1;
  }

  const query = document.getElementById("colSearch").value.trim().toLowerCase();
  const allCols = Array.from(stats.entries()).sort((a, b) => a[0].localeCompare(b[0], "pt-BR"));
  const filteredCols = query ? allCols.filter(([name]) => name.toLowerCase().includes(query)) : allCols;

  const container = document.getElementById("collectionsListContainer");
  const summary = document.getElementById("collectionsSummaryText");

  if (!allCols.length) {
    summary.textContent = "Nenhuma coleção cadastrada no momento.";
    container.innerHTML = `<div style="text-align: center; padding: 36px; color: var(--text-muted);">Nenhum modelo possui coleção definida ainda. Você pode criar coleções no Importador ou editando um modelo no Catálogo.</div>`;
    return;
  }

  summary.textContent = `${allCols.length} coleção(ões) cadastrada(s) no catalogo.json`;

  if (!filteredCols.length) {
    container.innerHTML = `<div style="text-align: center; padding: 28px; color: var(--text-muted);">Nenhuma coleção encontrada para "${escapeHtml(query)}".</div>`;
    return;
  }

  container.innerHTML = filteredCols.map(([colName, info], idx) => `
    <div class="file-row" style="flex-wrap: wrap; gap: 10px;">
      <div style="display: flex; align-items: center; gap: 10px; flex: 1; min-width: 240px;">
        <input class="input" type="text" value="${escapeHtml(colName)}" data-col-input="${idx}" style="flex: 1; min-width: 150px;" />
        <span class="nav-badge" style="white-space: nowrap;">${info.total} modelo(s)${info.done ? ` • ${info.done} concluído(s)` : ""}</span>
      </div>
      <div style="display: flex; gap: 6px; flex-shrink: 0; flex-wrap: wrap;">
        <button class="btn btn-sm" type="button" data-col-view="${escapeHtml(colName)}">Ver no Catálogo</button>
        <button class="btn btn-primary btn-sm" type="button" data-col-save="${escapeHtml(colName)}" data-col-idx="${idx}">Renomear</button>
        <button class="btn btn-danger btn-sm" type="button" data-col-remove="${escapeHtml(colName)}">Remover</button>
      </div>
    </div>`).join("");
}

document.getElementById("colSearch").addEventListener("input", renderCollectionsView);

document.getElementById("collectionsListContainer").addEventListener("click", async (e) => {
  const viewBtn = e.target.closest("button[data-col-view]");
  if (viewBtn) {
    const colName = viewBtn.dataset.colView;
    document.getElementById("catFilterCollection").value = colName;
    switchView("catalog");
    return;
  }

  const saveBtn = e.target.closest("button[data-col-save]");
  if (saveBtn) {
    const oldName = saveBtn.dataset.colSave;
    const idx = saveBtn.dataset.colIdx;
    const inputEl = document.querySelector(`input[data-col-input="${idx}"]`);
    const newName = inputEl ? inputEl.value.trim() : "";

    if (!newName) return showToast("Digite um nome válido para a coleção.");
    if (newName === oldName) return showToast("O nome da coleção não foi alterado.");

    const existsTarget = projects.some((p) => (p.collection || "").trim() === newName);
    if (existsTarget) {
      if (!confirm(`A coleção "${newName}" já existe.\n\nDeseja unificar todos os modelos de "${oldName}" dentro de "${newName}"?`)) return;
    }

    const nowIso = new Date().toISOString();
    let changed = 0;
    for (const p of projects) {
      if ((p.collection || "").trim() === oldName) {
        p.collection = newName;
        p.updatedAt = nowIso;
        changed++;
      }
    }

    const filterSel = document.getElementById("catFilterCollection");
    if (filterSel.value === oldName) filterSel.value = newName;

    setGlobalLoader("Atualizando coleções no catalogo.json...", 55, 90);
    await saveCatalogToDisk(false);
    refreshAllUI();
    if (filterSel.value !== "all" && filterSel.value !== "__none__") {
      filterSel.value = newName;
      renderCatalog();
    }
    hideGlobalLoader(true);
    showToast(`Coleção "${oldName}" alterada para "${newName}" em ${changed} modelo(s)!`);
    return;
  }

  const removeBtn = e.target.closest("button[data-col-remove]");
  if (removeBtn) {
    const colName = removeBtn.dataset.colRemove;
    if (!confirm(`Desvincular a coleção "${colName}" de todos os modelos?\n\n(Nenhum modelo nem arquivo no HD será apagado — eles apenas ficarão sem coleção.)`)) return;

    const nowIso = new Date().toISOString();
    let cleared = 0;
    for (const p of projects) {
      if ((p.collection || "").trim() === colName) {
        p.collection = "";
        p.updatedAt = nowIso;
        cleared++;
      }
    }

    const filterSel = document.getElementById("catFilterCollection");
    if (filterSel.value === colName) filterSel.value = "all";

    setGlobalLoader("Removendo coleção no catalogo.json...", 55, 90);
    await saveCatalogToDisk(false);
    refreshAllUI();
    hideGlobalLoader(true);
    showToast(`Coleção "${colName}" removida de ${cleared} modelo(s).`);
  }
});

// =========================================================
// DUPLICATES MODAL
// =========================================================
const duplicatesModal = document.getElementById("duplicatesModal");
let dupScanTimer = null;

function updateDupRestoreButton() {
  const btn = document.getElementById("dupRestoreIgnoredBtn");
  btn.style.display = ignoredDupHashes.length > 0 ? "inline-flex" : "none";
  document.getElementById("dupIgnoredCountSpan").textContent = ignoredDupHashes.length;
}

async function openDuplicatesModal() {
  if (!serverOnline) return showToast("Abra pelo Abrir-PaperVault.bat para buscar duplicados.");

  duplicatesModal.classList.add("open");
  updateDupRestoreButton();
  document.getElementById("dupSummaryText").textContent = "Analisando arquivos e calculando assinaturas SHA-256...";
  document.getElementById("dupListContainer").innerHTML = `
    <div style="padding: 28px 16px; display: flex; flex-direction: column; gap: 10px;">
      <div style="display: flex; justify-content: space-between; font-size: 0.85rem; font-weight: 600;">
        <span>Lendo mídia e comparando hashes SHA-256...</span>
        <span id="dupScanPct" style="color: var(--text-muted);">12%</span>
      </div>
      <div class="ext-bar-bg">
        <div class="ext-bar-fill" id="dupScanFill" style="width: 12%; transition: width 0.3s ease;"></div>
      </div>
      <div style="font-size: 0.76rem; color: var(--text-muted);">Em pendrives, esta etapa pode levar alguns segundos dependendo da quantidade de arquivos.</div>
    </div>`;

  let dupPct = 12;
  clearInterval(dupScanTimer);
  dupScanTimer = setInterval(() => {
    const fill = document.getElementById("dupScanFill");
    const pctEl = document.getElementById("dupScanPct");
    if (!fill || !pctEl) return clearInterval(dupScanTimer);
    if (dupPct < 92) {
      dupPct += Math.max(1, Math.ceil((92 - dupPct) * 0.1));
      fill.style.width = `${dupPct}%`;
      pctEl.textContent = `${dupPct}%`;
    }
  }, 400);

  document.getElementById("dupMarkExtrasBtn").disabled = true;
  document.getElementById("dupUncheckAllBtn").disabled = true;
  document.getElementById("dupDeleteSelectedBtn").disabled = true;
  document.getElementById("dupSelectedInfo").textContent = "0 arquivo(s) selecionado(s)";

  try {
    const res = await fetch("/api/duplicates", { cache: "no-store" });
    const data = await res.json();
    clearInterval(dupScanTimer);
    if (!res.ok || !data.ok) throw new Error(data.error || "Falha ao buscar duplicados");

    const ignoredHashSet = new Set(ignoredDupHashes);
    const rawGroups = Array.isArray(data.groups) ? data.groups : (data.groups ? [data.groups] : []);

    duplicateGroups = rawGroups
      .filter((g) => g.hash && !ignoredHashSet.has(g.hash))
      .map((g) => {
        const files = Array.isArray(g.files) ? g.files : (g.files ? [g.files] : []);
        files.sort((a, b) => {
          const score = (f) => (f.folder === "(Raiz)" ? 2 : f.folder.toLowerCase().startsWith("geral/") || f.folder.toLowerCase() === "geral" ? 1 : 0);
          return score(a) - score(b) || a.relPath.localeCompare(b.relPath, "pt-BR");
        });
        return { hash: g.hash, size: Number(g.size) || 0, files };
      })
      .sort((a, b) => (b.size * (b.files.length - 1)) - (a.size * (a.files.length - 1)));

    renderDuplicatesList();
  } catch (err) {
    clearInterval(dupScanTimer);
    document.getElementById("dupListContainer").innerHTML = `<div style="color: var(--rose); padding: 24px;">Erro: ${escapeHtml(err.message)}</div>`;
  }
}

function renderDuplicatesList() {
  const container = document.getElementById("dupListContainer");
  const markBtn = document.getElementById("dupMarkExtrasBtn");
  const uncheckBtn = document.getElementById("dupUncheckAllBtn");
  updateDupRestoreButton();

  if (!duplicateGroups.length) {
    document.getElementById("dupSummaryText").textContent = "Nenhum arquivo duplicado pendente!";
    container.innerHTML = `<div style="text-align: center; padding: 36px; color: var(--green);"><strong>Tudo limpo!</strong> Nenhum arquivo idêntico repetido para revisar${ignoredDupHashes.length ? ` (${ignoredDupHashes.length} grupo(s) ignorado(s))` : ""}.</div>`;
    markBtn.disabled = true;
    uncheckBtn.disabled = true;
    updateDupSelectionState();
    return;
  }

  let wastedBytes = 0;
  for (const g of duplicateGroups) wastedBytes += g.size * Math.max(0, g.files.length - 1);

  document.getElementById("dupSummaryText").textContent =
    `${duplicateGroups.length} grupo(s) de arquivos idênticos • ${formatBytes(wastedBytes)} em cópias extras`;

  markBtn.disabled = false;
  uncheckBtn.disabled = false;

  container.innerHTML = duplicateGroups.map((g, gIdx) => {
    const rowsHtml = g.files.map((f, fIdx) => `
      <label class="file-row" style="cursor: pointer;">
        <div style="display: flex; align-items: center; gap: 10px; min-width: 0;">
          <input type="checkbox" class="dup-check" data-group="${gIdx}" data-path="${escapeHtml(f.relPath)}" data-size="${f.size}" />
          <div style="min-width: 0;">
            <div class="file-name">${escapeHtml(f.name)}</div>
            <div style="font-size: 0.72rem; color: var(--text-muted); word-break: break-all;">Pasta: ${escapeHtml(f.folder)}</div>
          </div>
        </div>
        <span style="font-size: 0.75rem; color: var(--text-muted); white-space: nowrap;">${fIdx === 0 ? "Original sugerido" : "Cópia"}</span>
      </label>`).join("");

    return `
      <div style="padding: 14px; border-radius: 12px; background: var(--bg); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px;">
        <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 0.82rem;">
          <strong>${escapeHtml(g.files[0]?.name || "Arquivo")} (${g.files.length} cópias)</strong>
          <div style="display: flex; align-items: center; gap: 10px;">
            <span style="color: var(--amber); font-weight: 600;">${formatBytes(g.size)} cada</span>
            <button class="btn btn-sm" type="button" data-dup-ignore="${escapeHtml(g.hash)}">Ignorar</button>
          </div>
        </div>
        <div style="display: flex; flex-direction: column; gap: 6px;">${rowsHtml}</div>
      </div>`;
  }).join("");

  updateDupSelectionState();
}

function updateDupSelectionState() {
  const checked = Array.from(document.querySelectorAll(".dup-check:checked"));
  let totalBytes = 0;
  for (const cb of checked) totalBytes += Number(cb.dataset.size) || 0;
  document.getElementById("dupSelectedInfo").textContent = `${checked.length} arquivo(s) selecionado(s) (${formatBytes(totalBytes)})`;
  document.getElementById("dupDeleteSelectedBtn").disabled = checked.length === 0;
}

document.getElementById("dupListContainer").addEventListener("change", (e) => {
  if (e.target.classList.contains("dup-check")) updateDupSelectionState();
});

document.getElementById("dupListContainer").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-dup-ignore]");
  if (!btn) return;
  const hash = btn.dataset.dupIgnore;
  if (!hash) return;
  if (!ignoredDupHashes.includes(hash)) ignoredDupHashes.push(hash);
  duplicateGroups = duplicateGroups.filter((g) => g.hash !== hash);
  setGlobalLoader("Salvando preferência no catalogo.json...", 60, 90);
  await saveCatalogToDisk(false);
  hideGlobalLoader(true);
  renderDuplicatesList();
  showToast("Grupo ignorado e salvo no catalogo.json!");
});

document.getElementById("dupRestoreIgnoredBtn").addEventListener("click", async () => {
  if (!ignoredDupHashes.length) return;
  ignoredDupHashes = [];
  await saveCatalogToDisk(false);
  showToast("Grupos de duplicados ignorados foram restaurados.");
  await openDuplicatesModal();
});

document.getElementById("dupMarkExtrasBtn").addEventListener("click", () => {
  const seenGroup = new Set();
  document.querySelectorAll(".dup-check").forEach((cb) => {
    const g = cb.dataset.group;
    if (!seenGroup.has(g)) {
      seenGroup.add(g);
      cb.checked = false;
    } else {
      cb.checked = true;
    }
  });
  updateDupSelectionState();
});

document.getElementById("dupUncheckAllBtn").addEventListener("click", () => {
  document.querySelectorAll(".dup-check").forEach((cb) => { cb.checked = false; });
  updateDupSelectionState();
});

document.getElementById("dupDeleteSelectedBtn").addEventListener("click", async () => {
  const checked = Array.from(document.querySelectorAll(".dup-check:checked"));
  if (!checked.length) return;

  const countByGroup = new Map();
  for (const cb of checked) {
    const g = cb.dataset.group;
    countByGroup.set(g, (countByGroup.get(g) || 0) + 1);
  }
  let fullWipeGroups = 0;
  for (const [gIdx, cnt] of countByGroup.entries()) {
    if (duplicateGroups[Number(gIdx)]?.files.length === cnt) fullWipeGroups++;
  }

  if (fullWipeGroups > 0) {
    if (!confirm(`ATENÇÃO: Em ${fullWipeGroups} grupo(s) você marcou TODAS as cópias (não sobrará nenhuma).\n\nDeseja continuar mesmo assim?`)) return;
  } else {
    if (!confirm(`Excluir permanentemente ${checked.length} arquivo(s) duplicado(s)?`)) return;
  }

  const relPaths = checked.map((cb) => cb.dataset.path);
  const delBtn = document.getElementById("dupDeleteSelectedBtn");
  delBtn.disabled = true;
  delBtn.textContent = "Excluindo...";
  setGlobalLoader(`Excluindo ${relPaths.length} arquivo(s) da mídia...`, 35, 85);

  try {
    const res = await fetch("/api/delete-files", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ relPaths })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "Erro ao excluir arquivos");

    const touchedFolders = new Set(relPaths.map((r) => (r.includes("/") ? r.replace(/\/[^/]+$/, "") : "__root__")));
    await syncFromServer(false);
    const beforeLen = projects.length;
    projects = projects.filter((p) => !(p.missingOnDisk && touchedFolders.has(p.id)));
    if (projects.length !== beforeLen) {
      await saveCatalogToDisk(false);
      refreshAllUI();
    }

    showToast(`${data.deleted || relPaths.length} arquivo(s) duplicado(s) excluído(s)!`);
    await openDuplicatesModal();
  } catch (err) {
    hideGlobalLoader(false);
    showToast("Erro: " + err.message);
  } finally {
    delBtn.textContent = "Excluir Selecionados do HD";
    updateDupSelectionState();
  }
});

function closeDuplicatesModal() {
  clearInterval(dupScanTimer);
  duplicatesModal.classList.remove("open");
}
document.getElementById("findDuplicatesBtn").addEventListener("click", openDuplicatesModal);
document.getElementById("closeDupModalBtn").addEventListener("click", closeDuplicatesModal);
document.getElementById("cancelDupModalBtn").addEventListener("click", closeDuplicatesModal);
duplicatesModal.addEventListener("click", (e) => { if (e.target === duplicatesModal) closeDuplicatesModal(); });

// =========================================================
// CATALOG
// =========================================================
function fillCollectionSelect(selEl, cols, selectedVal) {
  selEl.innerHTML = `<option value="">Sem coleção</option>` +
    cols.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("") +
    `<option value="__new__">+ Nova coleção...</option>`;
  if (selectedVal === "__new__" || cols.includes(selectedVal)) {
    selEl.value = selectedVal;
  } else {
    selEl.value = "";
  }
}

function populateCatalogFilters() {
  const cats = Array.from(new Set(["Geral", ...projects.map((p) => p.category || "Geral")])).sort((a, b) => a.localeCompare(b, "pt-BR"));
  const catSel = document.getElementById("catFilterCategory");
  const prevCat = catSel.value;
  catSel.innerHTML = `<option value="all">Todas Categorias</option>` + cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
  if (cats.includes(prevCat)) catSel.value = prevCat;
  document.getElementById("categoryDatalist").innerHTML = cats.map((c) => `<option value="${escapeHtml(c)}"></option>`).join("");

  const impCatSel = document.getElementById("impCategorySelect");
  const prevImpCat = impCatSel.value;
  impCatSel.innerHTML = cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("") +
    `<option value="__new__">+ Nova categoria...</option>`;
  if (prevImpCat === "__new__" || cats.includes(prevImpCat)) {
    impCatSel.value = prevImpCat;
  } else {
    impCatSel.value = cats.includes("Geral") ? "Geral" : (cats[0] || "Geral");
  }
  toggleNewInput("impCategorySelect", "impNewCategory");
  updateImportPathPreview();

  const cols = Array.from(new Set(projects.map((p) => (p.collection || "").trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b, "pt-BR"));
  const colFilterSel = document.getElementById("catFilterCollection");
  const prevColFilter = colFilterSel.value;
  colFilterSel.innerHTML = `<option value="all">Todas Coleções</option><option value="__none__">Sem coleção</option>` +
    cols.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
  if (prevColFilter === "__none__" || cols.includes(prevColFilter)) colFilterSel.value = prevColFilter;

  const impColSel = document.getElementById("impCollectionSelect");
  fillCollectionSelect(impColSel, cols, impColSel.value);
  toggleNewInput("impCollectionSelect", "impNewCollection");

  const editColSel = document.getElementById("editCollectionSelect");
  fillCollectionSelect(editColSel, cols, editColSel.value);

  const scales = Array.from(new Set(projects.map((p) => p.scale).filter(Boolean))).sort((a, b) => {
    const na = parseFloat(parseScaleInput(a)) || 0;
    const nb = parseFloat(parseScaleInput(b)) || 0;
    return na - nb || a.localeCompare(b);
  });
  const scaleSel = document.getElementById("catFilterScale");
  const prevScale = scaleSel.value;
  scaleSel.innerHTML = `<option value="all">Todas Escalas</option>` + scales.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("");
  if (scales.includes(prevScale)) scaleSel.value = prevScale;
}

function renderCatalog() {
  const grid = document.getElementById("catalogGrid");
  const q = document.getElementById("catSearch").value.trim().toLowerCase();
  const fCat = document.getElementById("catFilterCategory").value;
  const fCol = document.getElementById("catFilterCollection").value;
  const fScale = document.getElementById("catFilterScale").value;
  const fStatus = document.getElementById("catFilterStatus").value;
  const fDiff = document.getElementById("catFilterDifficulty").value;
  const fType = document.getElementById("catFilterType").value;
  const sortBy = document.getElementById("catSort").value;

  let filtered = projects.filter((p) => {
    if (q) {
      const hay = [p.title, p.folderPath, p.category, p.collection, p.scale, p.paperType, p.notes, ...(p.tags || [])].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (fCat !== "all" && (p.category || "Geral") !== fCat) return false;
    if (fCol === "__none__") { if ((p.collection || "").trim() !== "") return false; }
    else if (fCol !== "all" && (p.collection || "") !== fCol) return false;
    if (fScale !== "all" && (p.scale || "") !== fScale) return false;
    if (fStatus === "__missing__") { if (!p.missingOnDisk) return false; }
    else if (fStatus !== "all" && p.status !== fStatus) return false;
    if (fDiff !== "all" && p.difficulty !== fDiff) return false;
    if (fType === "pdo" && !(p.stats?.pdo > 0)) return false;
    if (fType === "pdf" && !(p.stats?.pdf > 0)) return false;
    if (fType === "zip" && !(p.stats?.zip > 0)) return false;
    if (fType === "nocover" && p.cover) return false;
    return true;
  });

  filtered.sort((a, b) => {
    if (sortBy === "name") return a.title.localeCompare(b.title, "pt-BR");
    if (sortBy === "size") return (b.stats?.size || 0) - (a.stats?.size || 0);
    if (sortBy === "status") return (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9);
    return (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
  });

  const sliced = filtered.slice(0, catalogVisibleLimit);
  document.getElementById("catalogCountLabel").textContent = `Exibindo ${sliced.length} de ${filtered.length} modelos (${projects.length} total)`;

  const loadMoreBtn = document.getElementById("loadMoreBtn");
  loadMoreBtn.style.display = filtered.length > catalogVisibleLimit ? "inline-flex" : "none";

  if (!sliced.length) {
    grid.innerHTML = `<div class="card" style="grid-column: 1 / -1; text-align: center; padding: 36px; color: var(--text-muted);">Nenhum papercraft encontrado.</div>`;
    return;
  }

  grid.innerHTML = sliced.map((p) => {
    const s = p.stats || {};
    const statusLabel = p.missingOnDisk ? "Ausente" : (p.status || "Novo");
    const statusClass = `status-${statusLabel.replace(/\s+/g, "")}`;
    const coverHtml = p.cover
      ? `<img src="${p.cover}" alt="${escapeHtml(p.title)}" loading="lazy" />`
      : `<div class="craft-cover-placeholder"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg><span>Sem capa</span></div>`;
    const badges = [];
    if (s.pdo) badges.push(`<span class="type-pill pill-pdo">PDO</span>`);
    if (s.pdf) badges.push(`<span class="type-pill pill-pdf">PDF</span>`);
    if (s.zip) badges.push(`<span class="type-pill pill-zip">ZIP</span>`);
    const tagsHtml = (p.tags || []).slice(0, 3).map((t) => `<span class="tag-chip">#${escapeHtml(t)}</span>`).join("");
    const colHtml = p.collection
      ? `<div style="font-size: 0.72rem; font-weight: 600; color: var(--purple); background: var(--purple-soft); padding: 2px 8px; border-radius: 6px; align-self: flex-start;">${escapeHtml(p.collection)}</div>`
      : "";

    const totalP = Number(p.pages) || 0;
    const doneP = Number(p.pagesDone) || 0;
    let progressHtml = "";
    if (totalP > 0 && (doneP > 0 || p.status === "Montando" || p.status === "Imprimindo")) {
      const pct = Math.min(100, Math.round((doneP / totalP) * 100));
      progressHtml = `<div class="craft-progress"><div class="craft-progress-label"><span>Progresso</span><span>${doneP}/${totalP} pág (${pct}%)</span></div><div class="craft-progress-bar"><div class="craft-progress-fill" style="width:${pct}%"></div></div></div>`;
    }

    return `<article class="craft-card ${p.missingOnDisk ? "missing" : ""}" data-project-id="${escapeHtml(p.id)}">
      <div class="craft-cover">
        ${coverHtml}
        <div class="cover-badges-top">
          <span class="status-badge ${statusClass}">${escapeHtml(statusLabel)}</span>
          ${p.difficulty ? `<span class="status-badge">${escapeHtml(p.difficulty)}</span>` : ""}
        </div>
      </div>
      <div class="craft-body">
        <div class="craft-category">${escapeHtml(p.category || "Geral")}${p.scale ? ` • ${escapeHtml(p.scale)}` : ""}</div>
        <div class="craft-title">${escapeHtml(p.title)}</div>
        ${colHtml}
        ${tagsHtml ? `<div class="craft-tags">${tagsHtml}</div>` : ""}
        ${progressHtml}
        <div class="craft-footer">
          <div class="pill-group">${badges.join("") || `<span>${s.files || 0} arq.</span>`}</div>
          <span>${formatBytes(s.size || 0)}</span>
        </div>
      </div>
    </article>`;
  }).join("");
}

document.getElementById("loadMoreBtn").addEventListener("click", () => { catalogVisibleLimit += PAGE_SIZE; renderCatalog(); });
["catSearch", "catFilterCategory", "catFilterCollection", "catFilterScale", "catFilterStatus", "catFilterDifficulty", "catFilterType", "catSort"].forEach((id) => {
  document.getElementById(id).addEventListener(id === "catSearch" ? "input" : "change", () => { catalogVisibleLimit = PAGE_SIZE; renderCatalog(); });
});
document.getElementById("resetFiltersBtn").addEventListener("click", () => {
  document.getElementById("catSearch").value = "";
  document.getElementById("catFilterCategory").value = "all";
  document.getElementById("catFilterCollection").value = "all";
  document.getElementById("catFilterScale").value = "all";
  document.getElementById("catFilterStatus").value = "all";
  document.getElementById("catFilterDifficulty").value = "all";
  document.getElementById("catFilterType").value = "all";
  document.getElementById("catSort").value = "recent";
  catalogVisibleLimit = PAGE_SIZE;
  renderCatalog();
});
document.getElementById("catalogGrid").addEventListener("click", (e) => {
  const card = e.target.closest(".craft-card[data-project-id]");
  if (card) openProjectModal(card.dataset.projectId);
});

// =========================================================
// IMPORTER (ÚNICO, LOTE POR ARQUIVO E LOTE POR SUBPASTA)
// =========================================================
const impDropzone = document.getElementById("impDropzone");
const impFilesInput = document.getElementById("impFilesInput");
const impFolderInput = document.getElementById("impFolderInput");
const impBatchModeSelect = document.getElementById("impBatchMode");

document.getElementById("impPickFilesBtn").addEventListener("click", () => { impFilesInput.value = ""; impFilesInput.click(); });
document.getElementById("impPickFolderBtn").addEventListener("click", () => { impFolderInput.value = ""; impFolderInput.click(); });

impFilesInput.addEventListener("change", (e) => {
  const list = Array.from(e.target.files || []).map((file) => ({ file, relParts: [] }));
  addItemsToImportQueue(list);
});

impFolderInput.addEventListener("change", (e) => {
  const files = Array.from(e.target.files || []);
  if (files.length && files[0].webkitRelativePath && impBatchModeSelect.value === "single" && !document.getElementById("impTitle").value.trim()) {
    document.getElementById("impTitle").value = cleanTitle(files[0].webkitRelativePath.split("/")[0]);
  }
  const list = files.map((file) => {
    const parts = (file.webkitRelativePath || "").split("/");
    const relParts = parts.length > 2 ? parts.slice(1, -1) : [];
    return { file, relParts };
  });
  addItemsToImportQueue(list);
});

["dragenter", "dragover"].forEach((ev) => impDropzone.addEventListener(ev, (e) => { e.preventDefault(); impDropzone.classList.add("dragover"); }));
["dragleave", "drop"].forEach((ev) => impDropzone.addEventListener(ev, (e) => { e.preventDefault(); impDropzone.classList.remove("dragover"); }));
impDropzone.addEventListener("drop", async (e) => {
  const items = e.dataTransfer?.items;
  if (!items) return;

  const entries = [];
  for (const item of items) {
    const entry = item.webkitGetAsEntry?.();
    if (entry) entries.push(entry);
  }
  if (!entries.length) return;

  const skipSingleRoot = (entries.length === 1 && entries[0].isDirectory);
  const collected = [];
  for (const entry of entries) {
    await collectDroppedEntries(entry, [], collected, skipSingleRoot && entry.isDirectory);
  }

  if (skipSingleRoot && impBatchModeSelect.value === "single" && !document.getElementById("impTitle").value.trim()) {
    document.getElementById("impTitle").value = cleanTitle(entries[0].name);
  }
  addItemsToImportQueue(collected);
});

async function collectDroppedEntries(entry, prefixParts, out, skipThisRootDir) {
  if (entry.isFile) {
    await new Promise((res) => entry.file((f) => { out.push({ file: f, relParts: prefixParts }); res(); }, () => res()));
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    const nextParts = skipThisRootDir ? [] : [...prefixParts, entry.name];
    let batch;
    do {
      batch = await new Promise((res) => reader.readEntries(res, () => res([])));
      for (const ch of batch) await collectDroppedEntries(ch, nextParts, out, false);
    } while (batch.length > 0);
  }
}

function addItemsToImportQueue(items) {
  const cleanItems = items.filter((it) => {
    const ln = it.file.name.toLowerCase();
    return ln !== "thumbs.db" && ln !== ".ds_store" && ln !== "desktop.ini";
  });
  if (!cleanItems.length) return;

  importQueue.push(...cleanItems);
  if (impBatchModeSelect.value === "single" && !document.getElementById("impTitle").value.trim()) {
    document.getElementById("impTitle").value = cleanTitle(cleanItems[0].file.name.replace(/\.[^/.]+$/, ""));
  }
  renderImportQueue();
  updateImportPathPreview();
}

function renderImportQueue() {
  document.getElementById("impFileCount").textContent = importQueue.length;
  const el = document.getElementById("impFileList");
  const mode = impBatchModeSelect.value;
  if (!importQueue.length) { el.innerHTML = `<div style="color: var(--text-muted); font-size: 0.82rem;">Nenhum arquivo selecionado ainda.</div>`; return; }

  el.innerHTML = importQueue.map((item, idx) => {
    const showRel = (mode !== "fileBatch" && item.relParts.length > 0);
    const disp = showRel ? `${item.relParts.join("/")}/${item.file.name}` : item.file.name;
    return `<div class="file-row"><div><div class="file-name">${escapeHtml(disp)}</div><div style="font-size: 0.72rem; color: var(--text-muted);">${formatBytes(item.file.size)}</div></div><button class="btn btn-sm" type="button" onclick="removeQueueFile(${idx})">Remover</button></div>`;
  }).join("");
}

window.removeQueueFile = function(idx) { importQueue.splice(idx, 1); renderImportQueue(); updateImportPathPreview(); };
document.getElementById("impClearFilesBtn").addEventListener("click", () => { importQueue = []; renderImportQueue(); updateImportPathPreview(); });

document.getElementById("impCustomCoverInput").addEventListener("change", async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  const blob = await imageSourceToWebpBlob(f, 360, 0.75);
  if (blob) {
    if (importCustomCoverPreview) URL.revokeObjectURL(importCustomCoverPreview);
    importCustomCoverBlob = blob;
    importCustomCoverPreview = URL.createObjectURL(blob);
    document.getElementById("impCoverBox").innerHTML = `<img src="${importCustomCoverPreview}" alt="Capa" />`;
  }
  e.target.value = "";
});
document.getElementById("impClearCoverBtn").addEventListener("click", () => {
  if (importCustomCoverPreview) URL.revokeObjectURL(importCustomCoverPreview);
  importCustomCoverBlob = null;
  importCustomCoverPreview = "";
  document.getElementById("impCoverBox").innerHTML = `<span style="color: var(--text-muted); font-size: 0.72rem; text-align: center; padding: 6px;">Auto das imagens</span>`;
});

function buildFileBatchGroups(queue, catSeg, scaleTag) {
  const groups = new Map();
  const reserved = new Set();
  for (const item of queue) {
    const baseName = item.file.name.replace(/\.[^/.]+$/, "");
    const key = `${catSeg}/${(sanitizeFolderSeg(baseName) || "Modelo").toLowerCase()}`;
    if (!groups.has(key)) {
      const folderName = appendScaleToFolderName(baseName, scaleTag);
      const targetFolder = resolveUniqueFolder(catSeg, folderName, reserved);
      groups.set(key, { targetFolder, title: cleanTitle(baseName) || folderName, items: [] });
    }
    groups.get(key).items.push({ file: item.file, subpath: "" });
  }
  return Array.from(groups.values());
}

function buildFolderBatchGroups(queue, catSeg, scaleTag) {
  const groups = new Map();
  const reserved = new Set();
  for (const item of queue) {
    const hasSubfolder = item.relParts.length >= 1;
    const rawModelName = hasSubfolder ? item.relParts[0] : item.file.name.replace(/\.[^/.]+$/, "");
    const key = (hasSubfolder ? "dir:" : "file:") + (sanitizeFolderSeg(rawModelName) || "Modelo").toLowerCase();

    if (!groups.has(key)) {
      const folderName = appendScaleToFolderName(rawModelName, scaleTag);
      const targetFolder = resolveUniqueFolder(catSeg, folderName, reserved);
      groups.set(key, { targetFolder, title: cleanTitle(rawModelName) || folderName, items: [] });
    }
    const subpath = hasSubfolder ? item.relParts.slice(1).join("/") : "";
    groups.get(key).items.push({ file: item.file, subpath });
  }
  return Array.from(groups.values());
}

function getSingleTargetImportFolder(scaleTag) {
  const cat = sanitizeFolderSeg(getSelectOrNewValue("impCategorySelect", "impNewCategory", "Geral")) || "Geral";
  const rawTitle = document.getElementById("impTitle").value.trim() || "Novo-Papercraft";
  const folderName = appendScaleToFolderName(rawTitle, scaleTag);
  return resolveUniqueFolder(cat, folderName);
}

function updateImportPathPreview() {
  const preview = document.getElementById("impDestPreview");
  const titleInput = document.getElementById("impTitle");
  const mode = impBatchModeSelect.value;
  const cat = sanitizeFolderSeg(getSelectOrNewValue("impCategorySelect", "impNewCategory", "Geral")) || "Geral";
  const formattedScale = formatScaleValue(document.getElementById("impScale").value);
  const scaleTag = formatFolderScaleTag(formattedScale);

  if (mode === "fileBatch" || mode === "folderBatch") {
    titleInput.disabled = true;
    titleInput.placeholder = mode === "folderBatch"
      ? "Automático: nome de cada subpasta"
      : "Automático: nome de cada arquivo";

    if (importQueue.length > 0) {
      const groups = mode === "folderBatch"
        ? buildFolderBatchGroups(importQueue, cat, scaleTag)
        : buildFileBatchGroups(importQueue, cat, scaleTag);
      const examples = groups.slice(0, 2).map((g) => `${g.targetFolder}/`).join("  •  ");
      preview.textContent = `${groups.length} modelo(s) em ${cat}/  →  ${examples}${groups.length > 2 ? " ..." : ""}`;
    } else {
      preview.textContent = mode === "folderBatch"
        ? `${cat}/<Nome de cada subpasta> (${scaleTag})/`
        : `${cat}/<Nome de cada arquivo> (${scaleTag})/`;
    }
  } else {
    titleInput.disabled = false;
    titleInput.placeholder = "Ex: Capacete Homem de Ferro Mark 85";
    preview.textContent = `${getSingleTargetImportFolder(scaleTag)}/`;
  }
}

impBatchModeSelect.addEventListener("change", () => {
  renderImportQueue();
  updateImportPathPreview();
});
document.getElementById("impTitle").addEventListener("input", updateImportPathPreview);
document.getElementById("impScale").addEventListener("input", updateImportPathPreview);
document.getElementById("impCategorySelect").addEventListener("change", () => {
  toggleNewInput("impCategorySelect", "impNewCategory");
  if (document.getElementById("impCategorySelect").value === "__new__") {
    document.getElementById("impNewCategory").focus();
  }
  updateImportPathPreview();
});
document.getElementById("impNewCategory").addEventListener("input", updateImportPathPreview);

document.getElementById("impCollectionSelect").addEventListener("change", () => {
  toggleNewInput("impCollectionSelect", "impNewCollection");
  if (document.getElementById("impCollectionSelect").value === "__new__") {
    document.getElementById("impNewCollection").focus();
  }
});

document.getElementById("impSubmitBtn").addEventListener("click", async () => {
  if (!serverOnline) return showToast("Abra pelo Abrir-PaperVault.bat para importar para a mídia.");
  if (!importQueue.length) return showToast("Selecione pelo menos um arquivo ou pasta.");

  const mode = impBatchModeSelect.value;
  const singleTitle = document.getElementById("impTitle").value.trim();
  if (mode === "single" && !singleTitle) {
    document.getElementById("impTitle").focus();
    return showToast("Informe o título do modelo.");
  }

  const scaleInput = document.getElementById("impScale");
  const formattedScale = formatScaleValue(scaleInput.value);
  if (!formattedScale || Number(parseScaleInput(formattedScale)) <= 0) {
    scaleInput.focus();
    return showToast("Informe a escala do modelo (ex: 100, 87, 24).");
  }

  const chosenCategory = getSelectOrNewValue("impCategorySelect", "impNewCategory", "Geral");
  const chosenCollection = getSelectOrNewValue("impCollectionSelect", "impNewCollection", "");
  const catSeg = sanitizeFolderSeg(chosenCategory) || "Geral";
  const scaleTag = formatFolderScaleTag(formattedScale);
  const extractZip = document.getElementById("impExtractZip").checked ? "1" : "0";
  const removeZip = document.getElementById("impRemoveZip").checked ? "1" : "0";

  const sharedMeta = {
    category: chosenCategory,
    collection: chosenCollection,
    status: document.getElementById("impStatus").value,
    difficulty: document.getElementById("impDifficulty").value,
    scale: formattedScale,
    pages: document.getElementById("impPages").value.trim(),
    pagesDone: "",
    paperType: document.getElementById("impPaperType").value.trim(),
    tags: document.getElementById("impTags").value.split(",").map((t) => t.trim()).filter(Boolean),
    notes: document.getElementById("impNotes").value.trim(),
    missingOnDisk: false
  };

  let batches;
  if (mode === "folderBatch") {
    batches = buildFolderBatchGroups(importQueue, catSeg, scaleTag);
  } else if (mode === "fileBatch") {
    batches = buildFileBatchGroups(importQueue, catSeg, scaleTag);
  } else {
    batches = [{
      targetFolder: getSingleTargetImportFolder(scaleTag),
      title: singleTitle,
      items: importQueue.map((it) => ({ file: it.file, subpath: it.relParts.join("/") }))
    }];
  }

  const existingByNorm = new Map();
  for (const p of projects) {
    const key = normalizeModelName(p.title);
    if (!key) continue;
    if (!existingByNorm.has(key)) existingByNorm.set(key, []);
    existingByNorm.get(key).push(p);
  }

  const nameConflicts = [];
  for (const batch of batches) {
    const key = normalizeModelName(batch.title);
    if (!key) continue;
    const matches = existingByNorm.get(key);
    if (matches && matches.length) {
      nameConflicts.push({ importTitle: batch.title, matches });
    }
  }

  if (nameConflicts.length > 0) {
    const previewLines = nameConflicts.slice(0, 6).map((c) => {
      const mInfo = c.matches.slice(0, 2).map((m) =>
        `${m.category || "Geral"}${m.scale ? ` • ${m.scale}` : ""}`
      ).join(", ");
      const extra = c.matches.length > 2 ? ` (+${c.matches.length - 2})` : "";
      return `• ${c.importTitle} (já existe em: ${mInfo}${extra})`;
    });
    if (nameConflicts.length > 6) {
      previewLines.push(`... e mais ${nameConflicts.length - 6} modelo(s).`);
    }
    const confirmMsg = `Atenção: já existe(m) modelo(s) com o mesmo nome no catálogo:\n\n${previewLines.join("\n")}\n\nDeseja importar mesmo assim?`;
    if (!confirm(confirmMsg)) return;
  }

  const totalFiles = importQueue.length;
  let uploadedSoFar = 0;

  const btn = document.getElementById("impSubmitBtn");
  const progWrap = document.getElementById("impProgressWrap");
  const progText = document.getElementById("impProgressText");
  const progFill = document.getElementById("impProgressFill");

  btn.disabled = true;
  progWrap.classList.add("show");

  try {
    const nowIso = new Date().toISOString();

    for (const batch of batches) {
      for (const item of batch.items) {
        const pct = Math.round((uploadedSoFar / totalFiles) * 85);
        const msg = `Enviando ${uploadedSoFar + 1} de ${totalFiles}: ${item.file.name}`;
        progText.textContent = msg;
        progFill.style.width = `${pct}%`;
        setGlobalLoader(msg, pct);

        const url = `/api/upload?folder=${encodeURIComponent(batch.targetFolder)}&subpath=${encodeURIComponent(item.subpath || "")}&filename=${encodeURIComponent(item.file.name)}&extractZip=${extractZip}&removeZip=${removeZip}`;
        const res = await fetch(url, { method: "POST", body: item.file });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "Falha no envio");
        uploadedSoFar++;
      }

      let customCoverUrl = "";
      if (importCustomCoverBlob) {
        customCoverUrl = await uploadCoverWebp(batch.targetFolder, importCustomCoverBlob);
      }

      const newEntry = {
        id: batch.targetFolder,
        title: batch.title,
        folderPath: batch.targetFolder,
        ...sharedMeta,
        cover: customCoverUrl,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      const idx = projects.findIndex((p) => p.id === batch.targetFolder);
      if (idx !== -1) projects[idx] = { ...projects[idx], ...newEntry };
      else projects.push(newEntry);
    }

    progFill.style.width = "100%";
    progText.textContent = "Atualizando catalogo.json...";
    setGlobalLoader("Atualizando catalogo.json na mídia...", 92);

    await saveCatalogToDisk(false);
    document.getElementById("impNewCategory").value = "";
    document.getElementById("impCategorySelect").value = chosenCategory;
    document.getElementById("impNewCollection").value = "";
    await syncFromServer(false);
    document.getElementById("impCollectionSelect").value = chosenCollection;
    toggleNewInput("impCollectionSelect", "impNewCollection");

    importQueue = [];
    if (importCustomCoverPreview) URL.revokeObjectURL(importCustomCoverPreview);
    importCustomCoverBlob = null;
    importCustomCoverPreview = "";
    renderImportQueue();
    document.getElementById("impCoverBox").innerHTML = `<span style="color: var(--text-muted); font-size: 0.72rem; text-align: center; padding: 6px;">Auto das imagens</span>`;
    document.getElementById("impTitle").value = "";
    document.getElementById("impScale").value = "";
    document.getElementById("impPages").value = "";
    document.getElementById("impPaperType").value = "";
    document.getElementById("impTags").value = "";
    document.getElementById("impNotes").value = "";
    updateImportPathPreview();

    showToast(
      batches.length > 1
        ? `${batches.length} modelos importados em "${chosenCategory}" (${formattedScale})!`
        : `"${batches[0].title}" (${formattedScale}) importado e catalogado!`
    );
    switchView("catalog");
  } catch (err) {
    hideGlobalLoader(false);
    showToast("Erro ao importar: " + err.message);
  } finally {
    btn.disabled = false;
    progWrap.classList.remove("show");
    progFill.style.width = "0%";
  }
});

// =========================================================
// PROJECT MODAL
// =========================================================
const projectModal = document.getElementById("projectModal");
const removePanel = document.getElementById("removePanel");
const askRemoveBtn = document.getElementById("askRemoveBtn");

function revokeDraftPreview() {
  if (draftCoverUrl && draftCoverUrl.startsWith("blob:")) {
    URL.revokeObjectURL(draftCoverUrl);
  }
}

function openProjectModal(projectId) {
  const proj = projects.find((p) => p.id === projectId);
  if (!proj) return;

  revokeDraftPreview();
  editingProjectId = projectId;
  draftCoverUrl = proj.cover || "";
  draftCoverBlob = null;
  draftCoverRemoved = false;

  removePanel.classList.remove("show");
  askRemoveBtn.style.display = "inline-flex";

  const canModifyFiles = serverOnline && !proj.missingOnDisk && proj.id !== "__root__";
  document.getElementById("modalAddFilesLabel").style.display = canModifyFiles ? "inline-flex" : "none";

  document.getElementById("modalHeading").textContent = proj.title;
  document.getElementById("modalPath").textContent = `Pasta: ${proj.folderPath}`;
  document.getElementById("editTitle").value = proj.title || "";
  document.getElementById("editCategory").value = proj.category || "Geral";
  document.getElementById("editCollectionSelect").value = proj.collection || "";
  document.getElementById("editNewCollection").value = "";
  toggleNewInput("editCollectionSelect", "editNewCollection");

  document.getElementById("editStatus").value = proj.status || "Novo";
  document.getElementById("editDifficulty").value = proj.difficulty || "";
  document.getElementById("editScale").value = parseScaleInput(proj.scale);
  document.getElementById("editPaperType").value = proj.paperType || "";
  document.getElementById("editPagesDone").value = proj.pagesDone || "";
  document.getElementById("editPages").value = proj.pages || "";
  document.getElementById("editTags").value = (proj.tags || []).join(", ");
  document.getElementById("editNotes").value = proj.notes || "";

  document.getElementById("editMoveFolder").checked = false;
  updateMoveFolderVisibility();

  renderModalCover(draftCoverUrl);
  renderModalFiles(proj);
  projectModal.classList.add("open");
}

document.getElementById("editCollectionSelect").addEventListener("change", () => {
  toggleNewInput("editCollectionSelect", "editNewCollection");
  if (document.getElementById("editCollectionSelect").value === "__new__") {
    document.getElementById("editNewCollection").focus();
  }
});

function updateMoveFolderVisibility() {
  const proj = projects.find((p) => p.id === editingProjectId);
  const wrap = document.getElementById("moveFolderOptWrap");
  if (!proj || !serverOnline || proj.missingOnDisk || proj.id === "__root__") {
    wrap.style.display = "none";
    return;
  }
  const newCat = document.getElementById("editCategory").value.trim() || "Geral";
  wrap.style.display = newCat !== (proj.category || "Geral") ? "block" : "none";
}
document.getElementById("editCategory").addEventListener("input", updateMoveFolderVisibility);

document.getElementById("modalOpenExplorerBtn").addEventListener("click", () => {
  const proj = projects.find((p) => p.id === editingProjectId);
  if (proj) openFolderInExplorer(proj.id);
});

function renderModalCover(src) {
  document.getElementById("modalCoverBox").innerHTML = src
    ? `<img src="${src}" alt="Capa" />`
    : `<span style="color: var(--text-muted); font-size: 0.82rem;">Sem capa</span>`;
}

function renderModalFiles(proj) {
  const files = projectFilesMap.get(proj.id) || [];
  document.getElementById("modalFilesHint").textContent = `${files.length} arquivo(s) na mídia`;
  const listEl = document.getElementById("modalFileList");
  if (!files.length) { listEl.innerHTML = `<div style="color: var(--text-muted); font-size: 0.82rem;">Nenhum arquivo encontrado.</div>`; return; }

  listEl.innerHTML = files.map((f, idx) => {
    const canPreview = serverOnline && (f.cat === "img" || f.ext === "pdf");
    const canCover = serverOnline && f.cat === "img" && f.ext !== "svg";
    const canExtract = serverOnline && f.ext === "zip";
    return `
      <div class="file-row">
        <div><div class="file-name">${escapeHtml(f.name)}</div><div style="font-size: 0.72rem; color: var(--text-muted);">${escapeHtml(f.relPath)} • ${formatBytes(f.size)}</div></div>
        <div class="file-actions">
          ${canPreview ? `<button class="btn btn-sm" type="button" data-f-act="open" data-f-idx="${idx}">${f.ext === "pdf" ? "Abrir PDF" : "Ver"}</button>` : ""}
          ${canCover ? `<button class="btn btn-sm" type="button" data-f-act="cover" data-f-idx="${idx}">Capa</button>` : ""}
          ${canExtract ? `<button class="btn btn-amber btn-sm" type="button" data-f-act="extract" data-f-idx="${idx}">Extrair .zip</button>` : ""}
          <button class="btn btn-sm" type="button" data-f-act="copy" data-f-idx="${idx}">Copiar</button>
          ${serverOnline ? `<button class="btn btn-danger btn-sm" type="button" data-f-act="delete" data-f-idx="${idx}">Excluir</button>` : ""}
        </div>
      </div>`;
  }).join("");
}

document.getElementById("modalAddFilesInput").addEventListener("change", async (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = "";
  if (!files.length || !editingProjectId) return;

  const proj = projects.find((p) => p.id === editingProjectId);
  if (!proj || !serverOnline || proj.missingOnDisk || proj.id === "__root__") {
    return showToast("Não é possível adicionar arquivos diretamente neste item.");
  }

  const hasZip = files.some((f) => f.name.toLowerCase().endsWith(".zip"));
  const extractZip = hasZip && confirm("Há arquivo(s) .zip selecionado(s). Deseja extrair automaticamente dentro da pasta?") ? "1" : "0";

  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const pct = Math.round((i / files.length) * 85);
      setGlobalLoader(`Adicionando arquivo ${i + 1} de ${files.length}: ${f.name}`, pct);

      const url = `/api/upload?folder=${encodeURIComponent(proj.id)}&filename=${encodeURIComponent(f.name)}&extractZip=${extractZip}&removeZip=0`;
      const res = await fetch(url, { method: "POST", body: f });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Falha ao enviar arquivo");
    }

    await syncFromServer(false);
    const refreshedProj = projects.find((p) => p.id === editingProjectId);
    if (refreshedProj) {
      renderModalFiles(refreshedProj);
      if (refreshedProj.cover && !draftCoverUrl && !draftCoverBlob) {
        draftCoverUrl = refreshedProj.cover;
        renderModalCover(draftCoverUrl);
      }
    }
    showToast(`${files.length} arquivo(s) adicionado(s) ao modelo!`);
  } catch (err) {
    hideGlobalLoader(false);
    showToast("Erro ao adicionar arquivos: " + err.message);
  }
});

document.getElementById("modalFileList").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-f-act]");
  if (!btn || !editingProjectId) return;
  const f = (projectFilesMap.get(editingProjectId) || [])[Number(btn.dataset.fIdx)];
  if (!f) return;

  const act = btn.dataset.fAct;
  if (act === "copy") {
    navigator.clipboard?.writeText(f.relPath).then(() => showToast("Caminho copiado!"));
  } else if (act === "open") {
    if (f.ext === "pdf") window.open(f.url, "_blank");
    else { document.getElementById("lightboxImg").src = f.url; document.getElementById("lightbox").classList.add("open"); }
  } else if (act === "cover") {
    const blob = await imageSourceToWebpBlob(f.url, 360, 0.75);
    if (blob) {
      revokeDraftPreview();
      draftCoverBlob = blob;
      draftCoverRemoved = false;
      draftCoverUrl = URL.createObjectURL(blob);
      renderModalCover(draftCoverUrl);
      showToast("Capa selecionada! Clique em Salvar Alterações.");
    }
  } else if (act === "extract") {
    const okExtract = confirm(`Extrair "${f.name}" nesta pasta?`);
    if (!okExtract) return;
    const delAfter = confirm(`Deseja apagar o arquivo "${f.name}" depois da extração?`);
    btn.disabled = true;
    btn.textContent = "Extraindo...";
    setGlobalLoader(`Extraindo "${f.name}"...`, 35, 85);
    try {
      const res = await fetch("/api/extract-zip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ relPath: f.relPath, removeZip: delAfter })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Erro ao extrair");
      await syncFromServer(false);
      const refreshedProj = projects.find((p) => p.id === editingProjectId);
      if (refreshedProj) {
        renderModalFiles(refreshedProj);
        if (refreshedProj.cover && !draftCoverUrl && !draftCoverBlob) {
          draftCoverUrl = refreshedProj.cover;
          renderModalCover(draftCoverUrl);
        }
      }
      showToast("Arquivo .zip extraído com sucesso!");
    } catch (err) {
      hideGlobalLoader(false);
      showToast("Erro: " + err.message);
      btn.disabled = false;
      btn.textContent = "Extrair .zip";
    }
  } else if (act === "delete") {
    if (!confirm(`Excluir permanentemente o arquivo "${f.name}" desta pasta?`)) return;
    btn.disabled = true;
    btn.textContent = "Excluindo...";
    setGlobalLoader(`Excluindo "${f.name}"...`, 35, 85);
    try {
      const res = await fetch("/api/delete-files", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ relPaths: [f.relPath] })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Erro ao excluir arquivo");

      const currentEditingId = editingProjectId;
      await syncFromServer(false);
      const refreshedProj = projects.find((p) => p.id === currentEditingId);
      if (refreshedProj && !refreshedProj.missingOnDisk) {
        renderModalFiles(refreshedProj);
        showToast(`Arquivo "${f.name}" excluído.`);
      } else {
        closeProjectModal();
        showToast(`Arquivo "${f.name}" excluído (pasta ficou sem arquivos).`);
      }
    } catch (err) {
      hideGlobalLoader(false);
      showToast("Erro: " + err.message);
      btn.disabled = false;
      btn.textContent = "Excluir";
    }
  }
});

document.getElementById("customCoverInput").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const blob = await imageSourceToWebpBlob(file, 360, 0.75);
  if (blob) {
    revokeDraftPreview();
    draftCoverBlob = blob;
    draftCoverRemoved = false;
    draftCoverUrl = URL.createObjectURL(blob);
    renderModalCover(draftCoverUrl);
  }
  e.target.value = "";
});

document.getElementById("removeCoverBtn").addEventListener("click", () => {
  revokeDraftPreview();
  draftCoverBlob = null;
  draftCoverRemoved = true;
  draftCoverUrl = "";
  renderModalCover("");
});

document.getElementById("saveProjectBtn").addEventListener("click", async () => {
  const idx = projects.findIndex((p) => p.id === editingProjectId);
  if (idx === -1) return;

  const proj = projects[idx];
  const newCategory = document.getElementById("editCategory").value.trim() || "Geral";
  const newCollection = getSelectOrNewValue("editCollectionSelect", "editNewCollection", "");
  const wantMove = document.getElementById("editMoveFolder").checked && newCategory !== (proj.category || "Geral");

  let updatedId = proj.id;
  let updatedPath = proj.folderPath;
  let finalCover = proj.cover || "";

  const saveBtn = document.getElementById("saveProjectBtn");
  saveBtn.disabled = true;

  try {
    if (wantMove && serverOnline && !proj.missingOnDisk && proj.id !== "__root__") {
      const folderLeaf = proj.id.split("/").pop();
      const catSeg = sanitizeFolderSeg(newCategory) || "Geral";
      const targetId = `${catSeg}/${folderLeaf}`;

      if (targetId !== proj.id) {
        setGlobalLoader("Movendo pasta na mídia...", 30, 65);
        const moveRes = await fetch("/api/move-folder", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fromFolder: proj.id, toFolder: targetId })
        });
        const moveData = await moveRes.json();
        if (!moveRes.ok || !moveData.ok) {
          hideGlobalLoader(false);
          showToast("Erro ao mover pasta: " + (moveData.error || "falha"));
          return;
        }
        updatedId = targetId;
        updatedPath = targetId;
        if (finalCover.startsWith("/files/")) {
          finalCover = `/files/${encodeRelPath(updatedId + "/_capa.webp")}?v=${Date.now()}`;
        }
      }
    }

    if (draftCoverBlob) {
      setGlobalLoader("Salvando capa WebP...", 65);
      if (updatedId === "__root__") {
        finalCover = await blobToDataUrl(draftCoverBlob);
      } else {
        const savedUrl = await uploadCoverWebp(updatedId, draftCoverBlob);
        if (savedUrl) finalCover = savedUrl;
      }
    } else if (draftCoverRemoved) {
      await deleteCoverWebp(updatedId);
      finalCover = "";
    }

    setGlobalLoader("Salvando catalogo.json...", 85, 95);
    projects[idx] = {
      ...proj,
      id: updatedId,
      folderPath: updatedPath,
      title: document.getElementById("editTitle").value.trim() || proj.title,
      category: newCategory,
      collection: newCollection,
      status: document.getElementById("editStatus").value,
      difficulty: document.getElementById("editDifficulty").value,
      scale: formatScaleValue(document.getElementById("editScale").value),
      paperType: document.getElementById("editPaperType").value.trim(),
      pagesDone: document.getElementById("editPagesDone").value.trim(),
      pages: document.getElementById("editPages").value.trim(),
      tags: document.getElementById("editTags").value.split(",").map((t) => t.trim()).filter(Boolean),
      notes: document.getElementById("editNotes").value.trim(),
      cover: finalCover,
      updatedAt: new Date().toISOString()
    };

    await saveCatalogToDisk(true);
    if (wantMove) await syncFromServer(false);
    else {
      refreshAllUI();
      hideGlobalLoader(true);
    }
    closeProjectModal();
  } catch (err) {
    hideGlobalLoader(false);
    showToast("Erro ao salvar: " + err.message);
  } finally {
    saveBtn.disabled = false;
  }
});

// Remove / Ignore / Delete on Disk
askRemoveBtn.addEventListener("click", () => {
  askRemoveBtn.style.display = "none";
  removePanel.classList.add("show");
});
document.getElementById("cancelRemoveBtn").addEventListener("click", () => {
  removePanel.classList.remove("show");
  askRemoveBtn.style.display = "inline-flex";
});

document.getElementById("ignoreProjectBtn").addEventListener("click", async () => {
  if (!editingProjectId) return;
  if (!ignoredIds.includes(editingProjectId)) ignoredIds.push(editingProjectId);
  projects = projects.filter((p) => p.id !== editingProjectId);
  setGlobalLoader("Salvando catalogo.json...", 60, 90);
  await saveCatalogToDisk(false);
  hideGlobalLoader(true);
  closeProjectModal();
  refreshAllUI();
  showToast("Pasta ocultada do catálogo (arquivos mantidos).");
});

document.getElementById("deleteDiskFolderBtn").addEventListener("click", async () => {
  const proj = projects.find((p) => p.id === editingProjectId);
  if (!proj) return;
  if (proj.id === "__root__") return showToast("Arquivos soltos na raiz não podem ser apagados em bloco.");
  if (!confirm(`ATENÇÃO: Isso vai APAGAR PERMANENTEMENTE a pasta "${proj.folderPath}" e todos os arquivos dela.\n\nDeseja continuar?`)) return;

  setGlobalLoader(`Apagando "${proj.folderPath}"...`, 35, 80);
  try {
    if (!proj.missingOnDisk && serverOnline) {
      const res = await fetch("/api/delete-folder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folder: proj.id })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        hideGlobalLoader(false);
        return showToast("Erro ao apagar pasta: " + (data.error || ""));
      }
    }

    projects = projects.filter((p) => p.id !== editingProjectId);
    await saveCatalogToDisk(false);
    await syncFromServer(false);
    closeProjectModal();
    showToast("Pasta apagada e removida do catálogo.");
  } catch (err) {
    hideGlobalLoader(false);
    showToast("Erro: " + err.message);
  }
});

function closeProjectModal() {
  revokeDraftPreview();
  draftCoverBlob = null;
  draftCoverUrl = "";
  projectModal.classList.remove("open");
  editingProjectId = null;
}
document.getElementById("closeModalBtn").addEventListener("click", closeProjectModal);
document.getElementById("cancelModalBtn").addEventListener("click", closeProjectModal);
projectModal.addEventListener("click", (e) => { if (e.target === projectModal) closeProjectModal(); });
document.getElementById("lightbox").addEventListener("click", () => {
  document.getElementById("lightbox").classList.remove("open");
  document.getElementById("lightboxImg").src = "";
});

// Helpers
function formatBytes(bytes) {
  if (!bytes || bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
function escapeHtml(str) {
  return String(str ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}
let toastTimer;
function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3500);
}

updateImportPathPreview();
syncFromServer(false);