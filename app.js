const THEME_KEY = "papervault_theme";
const PAGE_SIZE = 48;

const CATEGORY_RULES = {
  pdo: { i18nKey: "catPdo", color: "#a78bfa", exts: ["pdo"] },
  pdf: { i18nKey: "catPdf", color: "#fb7185", exts: ["pdf"] },
  img: { i18nKey: "catImg", color: "#34d399", exts: ["png", "jpg", "jpeg", "webp", "bmp", "gif", "svg", "tga", "tif", "tiff"] },
  zip: { i18nKey: "catZip", color: "#fbbf24", exts: ["zip", "rar", "7z", "tar", "gz"] },
  vec3d: { i18nKey: "catVec3d", color: "#38bdf8", exts: ["obj", "stl", "fbx", "dae", "blend", "dxf", "ai", "cdr", "eps", "studio3"] },
  other: { i18nKey: "catOther", color: "#94a3b8", exts: [] }
};
const STATUS_ORDER = { "Novo": 0, "Montando": 1, "Imprimindo": 2, "Na fila": 3, "Concluído": 4, "Arquivado": 5 };

let serverOnline = false;
let fullScanDone = false;
let currentRootName = "";
let activeView = "dashboard";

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

const dirtyViews = { dashboard: false, catalog: false, collections: false, download: false };
const coverMemCache = new Map();
const coverPendingPromises = new Map();
let coverDb = null;

function isEn() { return currentLang === "en"; }

// =========================================================
// IDIOMA (PT / EN)
// =========================================================
function translateFixedSelects() {
  ["catFilterStatus", "impStatus", "editStatus"].forEach((id) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    Array.from(sel.options).forEach((opt) => {
      if (["Novo", "Na fila", "Imprimindo", "Montando", "Concluído", "Arquivado"].includes(opt.value)) {
        opt.textContent = trStatus(opt.value);
      }
    });
  });

  ["catFilterDifficulty", "impDifficulty", "editDifficulty"].forEach((id) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    Array.from(sel.options).forEach((opt) => {
      if (["Fácil", "Médio", "Difícil", "Expert"].includes(opt.value)) {
        opt.textContent = trDiff(opt.value);
      }
    });
  });
}

function updatePageTitleForView() {
  const map = {
    dashboard: "titleDashboard",
    catalog: "titleCatalog",
    collections: "titleCollections",
    download: "titleDownload",
    importer: "titleImporter"
  };
  document.getElementById("pageTitle").textContent = t(map[activeView] || "titleDashboard");
}

function applyLanguage(lang) {
  currentLang = lang === "en" ? "en" : "pt";
  localStorage.setItem(LANG_KEY, currentLang);
  applyStaticI18n();
  translateFixedSelects();
  updatePageTitleForView();
  updateImportPathPreview();

  if (projects.length > 0 || dashboardSummary) {
    refreshAllUI();
  } else {
    updateGlobalStatusOnly();
  }

  if (duplicatesModal.classList.contains("open") && duplicateGroups) {
    renderDuplicatesList();
  }
  if (projectModal.classList.contains("open") && editingProjectId) {
    const p = projects.find((x) => x.id === editingProjectId);
    if (p) {
      document.getElementById("modalPath").textContent = `${isEn() ? "Folder" : "Pasta"}: ${p.folderPath}`;
      renderModalFiles(p);
    }
  }
}

document.getElementById("langToggle").addEventListener("click", () => {
  applyLanguage(currentLang === "pt" ? "en" : "pt");
});

// =========================================================
// INDEXEDDB COVER CACHE (PC LOCAL)
// =========================================================
function openCoverCacheDB() {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(COVER_DB_NAME, COVER_DB_VER);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains("covers")) {
          db.createObjectStore("covers", { keyPath: "url" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function idbGetCover(url) {
  if (!coverDb) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const tx = coverDb.transaction("covers", "readonly");
      const req = tx.objectStore("covers").get(url);
      req.onsuccess = () => resolve(req.result?.blob || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function idbPutCover(url, blob) {
  if (!coverDb || !blob) return;
  try {
    const tx = coverDb.transaction("covers", "readwrite");
    tx.objectStore("covers").put({ url, blob });
  } catch {}
}

function cacheCoverBlobInMem(url, blob) {
  if (!url || !blob) return "";
  const objUrl = URL.createObjectURL(blob);
  coverMemCache.set(url, objUrl);
  idbPutCover(url, blob);
  return objUrl;
}

async function resolveCachedCover(url) {
  if (!url) return "";
  if (url.startsWith("data:") || url.startsWith("blob:")) return url;
  if (coverMemCache.has(url)) return coverMemCache.get(url);
  if (coverPendingPromises.has(url)) return coverPendingPromises.get(url);

  const p = (async () => {
    try {
      const cachedBlob = await idbGetCover(url);
      if (cachedBlob) {
        const objUrl = URL.createObjectURL(cachedBlob);
        coverMemCache.set(url, objUrl);
        return objUrl;
      }
      if (!serverOnline) return url;
      const res = await fetch(url);
      if (!res.ok) return "";
      const blob = await res.blob();
      return cacheCoverBlobInMem(url, blob);
    } catch {
      return url;
    } finally {
      coverPendingPromises.delete(url);
    }
  })();

  coverPendingPromises.set(url, p);
  return p;
}

function hydrateCardCovers() {
  const imgs = document.querySelectorAll("#catalogGrid img[data-cover-url]");
  imgs.forEach((img) => {
    const url = img.getAttribute("data-cover-url");
    if (!url) return;
    resolveCachedCover(url).then((resolved) => {
      if (resolved && img.isConnected) {
        img.src = resolved;
        img.removeAttribute("data-cover-url");
      }
    });
  });
}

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

function hideGlobalLoader(completeFirst = true, doneText = null) {
  clearInterval(loaderNudgeTimer);
  clearTimeout(loaderHideTimer);
  const wrap = document.getElementById("globalLoader");
  const textEl = document.getElementById("globalLoaderText");
  const pctEl = document.getElementById("globalLoaderPct");
  const fillEl = document.getElementById("globalLoaderFill");

  if (completeFirst) {
    textEl.textContent = doneText || t("doneText");
    pctEl.textContent = "100%";
    fillEl.style.width = "100%";
    loaderHideTimer = setTimeout(() => {
      wrap.classList.remove("show");
      fillEl.style.width = "0%";
    }, 320);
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
  activeView = viewName;
  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => btn.classList.toggle("active", btn.dataset.view === viewName));
  document.getElementById("viewDashboard").classList.toggle("active", viewName === "dashboard");
  document.getElementById("viewCatalog").classList.toggle("active", viewName === "catalog");
  document.getElementById("viewCollections").classList.toggle("active", viewName === "collections");
  document.getElementById("viewDownload").classList.toggle("active", viewName === "download");
  document.getElementById("viewImporter").classList.toggle("active", viewName === "importer");

  updatePageTitleForView();

  if (viewName === "dashboard" && dirtyViews.dashboard) {
    renderDashboard();
    dirtyViews.dashboard = false;
  } else if (viewName === "catalog") {
    catalogVisibleLimit = PAGE_SIZE;
    renderCatalog();
    dirtyViews.catalog = false;
  } else if (viewName === "collections") {
    renderCollectionsView();
    dirtyViews.collections = false;
  } else if (viewName === "download") {
    renderDownloadView();
    dirtyViews.download = false;
  }
}

// =========================================================
// HELPERS
// =========================================================
function debounce(fn, delay = 150) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}

function buildSearchText(p) {
  return [p.title, p.folderPath, p.category, p.collection, p.scale, p.paperType, p.notes, ...(p.tags || [])]
    .join(" ")
    .toLowerCase();
}

function withSearchIndex(p) {
  p._searchText = buildSearchText(p);
  return p;
}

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
  while (existingLower.has(`${catSeg}/${desiredName} (${n})`.toLowerCase())) n++;
  candidate = `${catSeg}/${desiredName} (${n})`;
  extraReserved.add(candidate);
  return candidate;
}

function getSelectOrNewValue(selId, inputId, fallback = "") {
  const sel = document.getElementById(selId);
  if (sel.value === "__new__") return document.getElementById(inputId).value.trim() || fallback;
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
  const res = await fetch(`/api/save-cover?folder=${encodeURIComponent(folderId)}`, { method: "POST", body: blob });
  const data = await res.json();
  if (!res.ok || !data.ok) return "";
  const versionedUrl = `/files/${encodeRelPath(data.relPath)}?v=${data.lastModified || Date.now()}`;
  cacheCoverBlobInMem(versionedUrl, blob);
  return versionedUrl;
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
// TWO-STAGE INSTANT BOOT + FULL & SURGICAL SCANS
// =========================================================
async function bootFast() {
  applyStaticI18n();
  translateFixedSelects();
  updatePageTitleForView();
  coverDb = await openCoverCacheDB();

  try {
    const [pingRes, catRes] = await Promise.all([
      fetch("/api/ping", { cache: "no-store" }),
      fetch("/api/catalog", { cache: "no-store" })
    ]);
    if (!pingRes.ok) throw new Error("offline");

    const pingData = await pingRes.json();
    const catJson = await catRes.json();

    serverOnline = true;
    currentRootName = pingData.rootName || "HD Local";
    document.getElementById("offlineBanner").classList.remove("show");

    const diskProjects = Array.isArray(catJson.projects) ? catJson.projects : [];
    ignoredIds = Array.isArray(catJson.ignoredIds) ? catJson.ignoredIds : [];
    ignoredDupHashes = Array.isArray(catJson.ignoredDupHashes) ? catJson.ignoredDupHashes : [];

    if (diskProjects.length > 0) {
      projects = diskProjects.map((p) => withSearchIndex({ ...p, collection: p.collection || "" }));
      dashboardSummary = buildQuickSummaryFromProjects(currentRootName, projects, catJson.updatedAt || new Date().toISOString());
      refreshAllUI();
      setGlobalLoader(isEn() ? `Checking updates in "${currentRootName}"...` : `Verificando novidades em "${currentRootName}"...`, 30, 70);
    } else {
      setGlobalLoader(isEn() ? `Reading files from "${currentRootName}"...` : `Lendo arquivos de "${currentRootName}"...`, 25, 65);
    }

    const scanRes = await fetch("/api/scan", { cache: "no-store" });
    const scanJson = await scanRes.json();
    const rawFiles = Array.isArray(scanJson.files) ? scanJson.files : (scanJson.files ? [scanJson.files] : []);

    await reconcileCatalogWithDisk(rawFiles, diskProjects, false);
    fullScanDone = true;
    hideGlobalLoader(true);
  } catch {
    serverOnline = false;
    hideGlobalLoader(false);
    document.getElementById("offlineBanner").classList.add("show");
    document.getElementById("statusDot").className = "dot offline";
    document.getElementById("statusText").textContent = t("statusOffline");
    document.getElementById("statusFolder").textContent = t("statusOfflineHint");
    refreshAllUI();
  }
}

async function syncFromServer(showNotify = false) {
  const rescanBtn = document.getElementById("rescanBtn");
  rescanBtn.disabled = true;
  setGlobalLoader(isEn() ? `Rescanning "${currentRootName || "drive"}"...` : `Reescaneando "${currentRootName || "mídia"}"...`, 15, 65);

  try {
    const [pingRes, catRes, scanRes] = await Promise.all([
      fetch("/api/ping", { cache: "no-store" }),
      fetch("/api/catalog", { cache: "no-store" }),
      fetch("/api/scan", { cache: "no-store" })
    ]);
    if (!pingRes.ok) throw new Error("offline");

    const pingData = await pingRes.json();
    const catJson = await catRes.json();
    const scanJson = await scanRes.json();

    serverOnline = true;
    currentRootName = pingData.rootName || "HD Local";
    document.getElementById("offlineBanner").classList.remove("show");

    const rawFiles = Array.isArray(scanJson.files) ? scanJson.files : (scanJson.files ? [scanJson.files] : []);
    const diskProjects = Array.isArray(catJson.projects) ? catJson.projects : [];
    ignoredIds = Array.isArray(catJson.ignoredIds) ? catJson.ignoredIds : [];
    ignoredDupHashes = Array.isArray(catJson.ignoredDupHashes) ? catJson.ignoredDupHashes : [];

    setGlobalLoader(isEn() ? `Organizing ${rawFiles.length} file(s)...` : `Organizando ${rawFiles.length} arquivo(s)...`, 68);
    await reconcileCatalogWithDisk(rawFiles, diskProjects, showNotify);
    fullScanDone = true;
    hideGlobalLoader(true);
  } catch {
    serverOnline = false;
    hideGlobalLoader(false);
    document.getElementById("offlineBanner").classList.add("show");
    document.getElementById("statusDot").className = "dot offline";
    document.getElementById("statusText").textContent = t("statusOffline");
    document.getElementById("statusFolder").textContent = t("statusOfflineHint");
    refreshAllUI();
  } finally {
    rescanBtn.disabled = false;
  }
}

async function syncSpecificFolders(folderIds) {
  if (!serverOnline || !folderIds.length) return;
  let updatedAny = false;

  for (const folderId of folderIds) {
    if (!folderId || folderId === "__root__") continue;

    const scanRes = await fetch(`/api/scan?folder=${encodeURIComponent(folderId)}`, { cache: "no-store" });
    const scanJson = await scanRes.json();
    const rawFiles = Array.isArray(scanJson.files) ? scanJson.files : (scanJson.files ? [scanJson.files] : []);

    let coverMeta = null;
    const pFiles = [];

    for (const f of rawFiles) {
      const parts = f.relPath.split("/").filter(Boolean);
      const dirPath = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
      const lower = f.name.toLowerCase();

      if (lower === "_capa.webp" && dirPath === folderId) {
        coverMeta = { relPath: f.relPath, lastModified: Number(f.lastModified) || 0 };
        continue;
      }

      const ext = lower.includes(".") ? lower.split(".").pop() : "sem_ext";
      pFiles.push({
        name: f.name, relPath: f.relPath, dirPath,
        size: Number(f.size) || 0, lastModified: Number(f.lastModified) || 0,
        ext, cat: getCategoryType(ext), url: "/files/" + encodeRelPath(f.relPath)
      });
    }

    const idx = projects.findIndex((p) => p.id === folderId);
    if (pFiles.length === 0) {
      projectFilesMap.delete(folderId);
      if (idx !== -1) {
        projects[idx].missingOnDisk = true;
        projects[idx].stats = { files: 0, size: 0, pdo: 0, pdf: 0, img: 0, zip: 0, other: 0 };
        withSearchIndex(projects[idx]);
        updatedAny = true;
      }
      continue;
    }

    projectFilesMap.set(folderId, pFiles);
    let size = 0, pdo = 0, pdf = 0, img = 0, zip = 0, other = 0;
    for (const f of pFiles) {
      size += f.size;
      if (f.cat === "pdo") pdo++;
      else if (f.cat === "pdf") pdf++;
      else if (f.cat === "img") img++;
      else if (f.cat === "zip") zip++;
      else other++;
    }

    if (idx !== -1) {
      const p = projects[idx];
      p.missingOnDisk = false;
      p.stats = { files: pFiles.length, size, pdo, pdf, img, zip, other };

      if (coverMeta) {
        p.cover = `/files/${encodeRelPath(coverMeta.relPath)}?v=${coverMeta.lastModified}`;
      } else if (!p.cover) {
        const bestImg = pickBestCoverImage(pFiles);
        if (bestImg) {
          const blob = await imageSourceToWebpBlob(bestImg.url, 360, 0.72);
          if (blob) {
            const savedUrl = await uploadCoverWebp(folderId, blob);
            if (savedUrl) p.cover = savedUrl;
          }
        }
      }
      withSearchIndex(p);
      updatedAny = true;
    }
  }

  if (updatedAny) {
    dashboardSummary = fullScanDone
      ? buildSummaryFromFileMap(currentRootName, new Date().toISOString())
      : buildQuickSummaryFromProjects(currentRootName, projects, new Date().toISOString());
    await saveCatalogToDisk(false);
    refreshAllUI();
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
      coverFilesByDir.set(dirPath, { relPath: f.relPath, lastModified: Number(f.lastModified) || 0 });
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
      for (let i = 1; i <= segs.length; i++) ancestorDirsWithFiles.add(segs.slice(0, i).join("/"));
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
    if (ancestorDirsWithFiles.has(existingId) && !hasAncestor(existingId, projectDirs)) projectDirs.add(existingId);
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
  let newCount = 0, missingCount = 0, statsChanged = false;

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
    const defTitle = id === "__root__" ? (isEn() ? "Root Loose Files" : "Arquivos Soltos na Raiz") : cleanTitle(parts[parts.length - 1]);
    const defCat = id !== "__root__" && parts.length >= 2 ? cleanTitle(parts[0]) : "Geral";
    const coverInfo = coverFilesByDir.get(id);

    if (existing) {
      let coverVal = existing.cover || "";
      if (coverInfo) {
        const expectedUrl = `/files/${encodeRelPath(coverInfo.relPath)}?v=${coverInfo.lastModified}`;
        if (!coverVal || (!coverVal.startsWith("data:") && coverVal !== expectedUrl)) {
          coverVal = expectedUrl;
          statsChanged = true;
        }
      }
      const oldS = existing.stats || {};
      if (oldS.files !== pFiles.length || oldS.size !== size || existing.missingOnDisk) statsChanged = true;

      finalProjects.push(withSearchIndex({
        ...existing,
        cover: coverVal,
        collection: existing.collection || "",
        folderPath: id === "__root__" ? "(Raiz)" : id,
        missingOnDisk: false,
        stats: { files: pFiles.length, size, pdo, pdf, img, zip, other }
      }));
    } else {
      newCount++;
      const diskCover = coverInfo ? `/files/${encodeRelPath(coverInfo.relPath)}?v=${coverInfo.lastModified}` : "";
      finalProjects.push(withSearchIndex({
        id, title: defTitle,
        folderPath: id === "__root__" ? "(Raiz)" : id,
        category: defCat, collection: "", status: "Novo", difficulty: "", scale: "",
        pages: "", pagesDone: "", paperType: "",
        tags: [], notes: "", cover: diskCover, missingOnDisk: false,
        stats: { files: pFiles.length, size, pdo, pdf, img, zip, other },
        createdAt: nowIso, updatedAt: nowIso
      }));
    }
  }

  for (const [id, oldProj] of diskMap.entries()) {
    if (!seen.has(id) && !ignoredSet.has(id)) {
      if (!oldProj.missingOnDisk) missingCount++;
      finalProjects.push(withSearchIndex({ ...oldProj, collection: oldProj.collection || "", missingOnDisk: true }));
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
    setGlobalLoader(isEn() ? `Optimizing WebP covers (${i + 1}/${toMigrateOrGen.length}): ${p.title}` : `Otimizando capas WebP (${i + 1}/${toMigrateOrGen.length}): ${p.title}`, pct);

    let src = "";
    if (p.cover && p.cover.startsWith("data:image/")) src = p.cover;
    else {
      const bestImg = pickBestCoverImage(projectFilesMap.get(p.id) || []);
      if (bestImg) src = bestImg.url;
    }
    if (!src) continue;

    const blob = await imageSourceToWebpBlob(src, 360, 0.72);
    if (blob) {
      const savedUrl = await uploadCoverWebp(p.id, blob);
      if (savedUrl) { p.cover = savedUrl; coversUpdated = true; }
    }
  }

  const needsInitialUi = projects.length === 0;
  projects = finalProjects;
  dashboardSummary = buildDashboardSummary(currentRootName, validFiles, nowIso);

  if (newCount > 0 || missingCount > 0 || coversUpdated || diskProjects.length === 0) {
    setGlobalLoader(isEn() ? "Saving catalogo.json..." : "Salvando catalogo.json...", 95);
    await saveCatalogToDisk(false);
  }

  if (needsInitialUi || newCount > 0 || missingCount > 0 || coversUpdated || statsChanged || showNotify) {
    refreshAllUI();
  } else {
    updateGlobalStatusOnly();
  }

  if (showNotify) {
    showToast(isEn() ? `Synced! ${newCount} new, ${projects.length} in catalog.` : `Sincronizado! ${newCount} novo(s), ${projects.length} no catálogo.`);
  }
}

async function saveCatalogToDisk(notify = true) {
  if (!serverOnline) { showToast(isEn() ? "Local server offline." : "Servidor local offline."); return false; }
  const cleanProjects = projects.map(({ _searchText, ...rest }) => rest);
  const payload = {
    version: 1,
    app: "PaperVault",
    rootName: currentRootName,
    updatedAt: new Date().toISOString(),
    ignoredIds,
    ignoredDupHashes,
    projects: cleanProjects
  };
  const res = await fetch("/api/catalog", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error(isEn() ? "Error writing catalogo.json" : "Erro ao gravar catalogo.json");
  if (notify) showToast(isEn() ? "Saved to catalogo.json!" : "Salvo no catalogo.json!");
  return true;
}

let explorerLock = false;
async function openFolderInExplorer(folderRel) {
  if (!serverOnline) return showToast(isEn() ? "Available only with local server." : "Disponível apenas com o servidor local.");
  if (explorerLock) return;
  explorerLock = true;
  setTimeout(() => { explorerLock = false; }, 800);
  showToast(isEn() ? "Opening folder in Windows Explorer..." : "Abrindo pasta no Windows Explorer...");

  const res = await fetch("/api/open-folder", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder: folderRel })
  });
  if (!res.ok) showToast(isEn() ? "Could not open folder in Explorer." : "Não foi possível abrir a pasta no Explorer.");
}

async function clearAllMissingProjects() {
  const missingList = projects.filter((p) => p.missingOnDisk);
  if (!missingList.length) return;
  const msg = isEn()
    ? `Delete all ${missingList.length} missing model(s) from catalog?\n\n(This only cleans records from catalogo.json that no longer exist on disk.)`
    : `Excluir todos os ${missingList.length} modelo(s) ausente(s) do catálogo?\n\n(Isso limpa apenas os registros do catalogo.json que não existem mais na mídia.)`;
  if (!confirm(msg)) return;

  setGlobalLoader(isEn() ? "Updating catalogo.json..." : "Atualizando catalogo.json...", 55, 90);
  try {
    projects = projects.filter((p) => !p.missingOnDisk);
    if (document.getElementById("catFilterStatus").value === "__missing__") {
      document.getElementById("catFilterStatus").value = "all";
    }
    await saveCatalogToDisk(false);
    refreshAllUI();
    hideGlobalLoader(true);
    showToast(isEn() ? `${missingList.length} missing item(s) removed from catalog!` : `${missingList.length} item(ns) ausente(s) excluído(s) do catálogo!`);
  } catch (err) {
    hideGlobalLoader(false);
    showToast((isEn() ? "Error: " : "Erro: ") + err.message);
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
  shutBtn.textContent = t("btnShuttingDown");
  setGlobalLoader(isEn() ? "Backing up catalogo.json and stopping server, please wait..." : "Fazendo backup do catalogo.json e encerrando servidor, aguarde...", 45, 92);

  try { await fetch("/api/shutdown", { method: "POST" }); } catch {}

  serverOnline = false;
  hideGlobalLoader(true, isEn() ? "Backup saved and server stopped!" : "Backup salvo e servidor encerrado!");
  document.getElementById("statusDot").className = "dot offline";
  document.getElementById("statusText").textContent = t("statusClosedText");
  document.getElementById("statusFolder").textContent = t("statusClosedHint");
  document.getElementById("offlineBanner").classList.add("show");
  shutBtn.textContent = t("btnShutdownDone");
  showToast(isEn() ? "Backup saved to catalogo.backup.json and server stopped!" : "Backup salvo em catalogo.backup.json e servidor desligado!");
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

function buildQuickSummaryFromProjects(rootName, projList, scannedAt) {
  const categories = {};
  for (const k of Object.keys(CATEGORY_RULES)) categories[k] = { count: 0, size: 0 };
  let totalFiles = 0, totalSize = 0, activeFolders = 0;

  for (const p of projList) {
    if (p.missingOnDisk) continue;
    activeFolders++;
    const s = p.stats || {};
    totalFiles += s.files || 0;
    totalSize += s.size || 0;
    categories.pdo.count += s.pdo || 0;
    categories.pdf.count += s.pdf || 0;
    categories.img.count += s.img || 0;
    categories.zip.count += s.zip || 0;
    categories.other.count += s.other || 0;
  }
  return { rootName, scannedAt, totalFiles, totalSize, totalFolders: activeFolders, categories, topExtensions: [] };
}

function buildSummaryFromFileMap(rootName, scannedAt) {
  const allValid = [];
  for (const files of projectFilesMap.values()) for (const f of files) allValid.push(f);
  return buildDashboardSummary(rootName, allValid, scannedAt);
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
function updateGlobalStatusOnly() {
  if (serverOnline) {
    document.getElementById("statusDot").className = "dot online";
    document.getElementById("statusText").textContent = t("statusConnected");
    document.getElementById("statusFolder").textContent = `${currentRootName} (Multi-Thread + Cache)`;
  }
  if (dashboardSummary?.scannedAt) {
    const dt = new Date(dashboardSummary.scannedAt);
    const locale = isEn() ? "en-US" : "pt-BR";
    document.getElementById("scanTimestamp").textContent = t("scanUpdatedAt", {
      root: currentRootName,
      time: dt.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
    });
  }
}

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
  const dashMissBtn = document.getElementById("dashClearMissingBtn");
  const catMissBtn = document.getElementById("catClearMissingBtn");
  dashMissBtn.style.display = missingCount > 0 ? "inline-flex" : "none";
  dashMissBtn.textContent = t("btnDeleteMissing", { n: missingCount });
  catMissBtn.style.display = missingCount > 0 ? "inline-flex" : "none";
  catMissBtn.textContent = t("btnDeleteMissing", { n: missingCount });

  const restBtn = document.getElementById("restoreIgnoredBtn");
  restBtn.style.display = ignoredIds.length > 0 ? "inline-flex" : "none";
  restBtn.textContent = t("btnRestoreIgnored", { n: ignoredIds.length });

  updateGlobalStatusOnly();
  populateCatalogFilters();

  dirtyViews.dashboard = true;
  dirtyViews.catalog = true;
  dirtyViews.collections = true;
  dirtyViews.download = true;

  if (activeView === "dashboard") {
    if (hasData) renderDashboard();
    dirtyViews.dashboard = false;
  } else if (activeView === "catalog") {
    renderCatalog();
    dirtyViews.catalog = false;
  } else if (activeView === "collections") {
    renderCollectionsView();
    dirtyViews.collections = false;
  } else if (activeView === "download") {
    renderDownloadView();
    dirtyViews.download = false;
  }
}

function renderDashboard() {
  const d = dashboardSummary;
  if (!d) return;
  const novo = projects.filter((p) => p.status === "Novo" && !p.missingOnDisk).length;
  const done = projects.filter((p) => p.status === "Concluído").length;

  document.getElementById("kpiCatalogTotal").textContent = projects.length;
  document.getElementById("kpiCatalogSub").textContent = t("kpiCatalogSub", { novo, done });
  document.getElementById("kpiTotalFiles").textContent = d.totalFiles;
  document.getElementById("kpiFilesSub").textContent = t("kpiFilesSub", { folders: d.totalFolders });
  const pdo = d.categories.pdo.count, pdf = d.categories.pdf.count;
  document.getElementById("kpiTemplates").textContent = pdo + pdf;
  document.getElementById("kpiTemplatesSub").textContent = `${pdo} .pdo / ${pdf} .pdf`;
  document.getElementById("kpiTotalSize").textContent = formatBytes(d.totalSize);
  document.getElementById("kpiSizeSub").textContent = t("kpiSizeSub", { avg: formatBytes(projects.length ? d.totalSize / projects.length : 0) });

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
    legendHtml += `<div class="legend-row"><div class="legend-left"><span class="legend-swatch" style="background: ${rule.color};"></span><span>${escapeHtml(t(rule.i18nKey))}</span></div><div class="legend-right"><span>${cat.size ? formatBytes(cat.size) : ""}</span><strong>${cat.count} (${pct.toFixed(0)}%)</strong></div></div>`;
  }
  svg.innerHTML = paths;
  legend.innerHTML = legendHtml;
}

function renderDiagnostics(d) {
  const noCover = projects.filter((p) => !p.cover && !p.missingOnDisk).length;
  const noTemplate = projects.filter((p) => !p.missingOnDisk && !(p.stats?.pdo) && !(p.stats?.pdf)).length;
  const missing = projects.filter((p) => p.missingOnDisk).length;
  const items = [
    { title: t("diagZipTitle"), desc: t("diagZipDesc"), value: d.categories.zip.count, tone: d.categories.zip.count ? "amber" : "green" },
    { title: t("diagNoCoverTitle"), desc: t("diagNoCoverDesc"), value: noCover, tone: noCover ? "amber" : "green" },
    { title: t("diagNoTplTitle"), desc: t("diagTplDesc"), value: noTemplate, tone: noTemplate ? "purple" : "green" },
    { title: t("diagMissingTitle"), desc: t("diagMissingDesc"), value: missing, tone: missing ? "rose" : "green" }
  ];
  document.getElementById("diagnosticsList").innerHTML = items.map((item) => `
    <div class="diag-item">
      <div><div class="diag-title">${escapeHtml(item.title)}</div><div class="diag-desc">${escapeHtml(item.desc)}</div></div>
      <span class="diag-badge" style="background: var(--${item.tone}-soft); color: var(--${item.tone});">${item.value}</span>
    </div>`).join("");
}

function renderExtensions(exts, total) {
  const el = document.getElementById("extensionsList");
  if (!exts.length) { el.innerHTML = `<p style="color: var(--text-muted); font-size: 0.85rem;">${escapeHtml(fullScanDone ? t("noData") : t("calculating"))}</p>`; return; }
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
  rows.sort((a, b) => sortBy === "size" ? (b.stats?.size || 0) - (a.stats?.size || 0) : sortBy === "name" ? a.title.localeCompare(b.title) : (b.stats?.files || 0) - (a.stats?.files || 0));
  const limited = rows.slice(0, 10);
  if (!limited.length) { tbody.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--text-muted); padding: 20px;">${escapeHtml(t("noProjectRow"))}</td></tr>`; return; }

  tbody.innerHTML = limited.map((p) => {
    const s = p.stats || {};
    const pills = [];
    if (s.pdo) pills.push(`<span class="type-pill pill-pdo">${s.pdo} PDO</span>`);
    if (s.pdf) pills.push(`<span class="type-pill pill-pdf">${s.pdf} PDF</span>`);
    if (s.img) pills.push(`<span class="type-pill pill-img">${s.img} IMG</span>`);
    if (s.zip) pills.push(`<span class="type-pill pill-zip">${s.zip} ZIP</span>`);
    if (s.other) pills.push(`<span class="type-pill pill-other">${s.other} ${isEn() ? "Other" : "Outros"}</span>`);
    return `<tr style="cursor: pointer;" data-open-project="${escapeHtml(p.id)}">
      <td><strong>${escapeHtml(p.title)}</strong><div style="font-size: 0.75rem; color: var(--text-muted);">${escapeHtml(p.folderPath)}</div></td>
      <td>${s.files || 0}</td><td>${formatBytes(s.size || 0)}</td>
      <td><div class="pill-group">${pills.join("")}</div></td>
    </tr>`;
  }).join("");
}

document.getElementById("folderSearch").addEventListener("input", debounce(renderDashboardFoldersTable, 150));
document.getElementById("folderSort").addEventListener("change", renderDashboardFoldersTable);
document.getElementById("foldersTableBody").addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-open-project]");
  if (tr) openProjectModal(tr.dataset.openProject);
});

// =========================================================
// VIEW: COLEÇÕES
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
  const allCols = Array.from(stats.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const filteredCols = query ? allCols.filter(([name]) => name.toLowerCase().includes(query)) : allCols;

  const container = document.getElementById("collectionsListContainer");
  const summary = document.getElementById("collectionsSummaryText");

  if (!allCols.length) {
    summary.textContent = t("colNoneTitle");
    container.innerHTML = `<div style="text-align: center; padding: 36px; color: var(--text-muted);">${escapeHtml(t("colNoneBody"))}</div>`;
    return;
  }

  summary.textContent = t("colCountSummary", { n: allCols.length });

  if (!filteredCols.length) {
    container.innerHTML = `<div style="text-align: center; padding: 28px; color: var(--text-muted);">${escapeHtml(t("colNotFound", { q: query }))}</div>`;
    return;
  }

  container.innerHTML = filteredCols.map(([colName, info], idx) => `
    <div class="file-row" style="flex-wrap: wrap; gap: 10px;">
      <div style="display: flex; align-items: center; gap: 10px; flex: 1; min-width: 240px;">
        <input class="input" type="text" value="${escapeHtml(colName)}" data-col-input="${idx}" style="flex: 1; min-width: 150px;" />
        <span class="nav-badge" style="white-space: nowrap;">${escapeHtml(t("colBadgeModels", { n: info.total }))}${info.done ? escapeHtml(t("colBadgeDone", { n: info.done })) : ""}</span>
      </div>
      <div style="display: flex; gap: 6px; flex-shrink: 0; flex-wrap: wrap;">
        <button class="btn btn-sm" type="button" data-col-view="${escapeHtml(colName)}">${escapeHtml(t("btnViewInCatalog"))}</button>
        <button class="btn btn-primary btn-sm" type="button" data-col-save="${escapeHtml(colName)}" data-col-idx="${idx}">${escapeHtml(t("btnRename"))}</button>
        <button class="btn btn-danger btn-sm" type="button" data-col-remove="${escapeHtml(colName)}">${escapeHtml(t("btnRemove"))}</button>
      </div>
    </div>`).join("");
}

document.getElementById("colSearch").addEventListener("input", debounce(renderCollectionsView, 150));

document.getElementById("collectionsListContainer").addEventListener("click", async (e) => {
  const viewBtn = e.target.closest("button[data-col-view]");
  if (viewBtn) {
    document.getElementById("catFilterCollection").value = viewBtn.dataset.colView;
    switchView("catalog");
    return;
  }

  const saveBtn = e.target.closest("button[data-col-save]");
  if (saveBtn) {
    const oldName = saveBtn.dataset.colSave;
    const idx = saveBtn.dataset.colIdx;
    const inputEl = document.querySelector(`input[data-col-input="${idx}"]`);
    const newName = inputEl ? inputEl.value.trim() : "";

    if (!newName) return showToast(isEn() ? "Enter a valid collection name." : "Digite um nome válido para a coleção.");
    if (newName === oldName) return showToast(isEn() ? "Collection name unchanged." : "O nome da coleção não foi alterado.");

    const existsTarget = projects.some((p) => (p.collection || "").trim() === newName);
    if (existsTarget) {
      const msg = isEn()
        ? `Collection "${newName}" already exists.\n\nMerge all models from "${oldName}" into "${newName}"?`
        : `A coleção "${newName}" já existe.\n\nDeseja unificar todos os modelos de "${oldName}" dentro de "${newName}"?`;
      if (!confirm(msg)) return;
    }

    const nowIso = new Date().toISOString();
    let changed = 0;
    for (const p of projects) {
      if ((p.collection || "").trim() === oldName) {
        p.collection = newName;
        p.updatedAt = nowIso;
        withSearchIndex(p);
        changed++;
      }
    }

    const filterSel = document.getElementById("catFilterCollection");
    if (filterSel.value === oldName) filterSel.value = newName;

    setGlobalLoader(isEn() ? "Updating collections in catalogo.json..." : "Atualizando coleções no catalogo.json...", 55, 90);
    await saveCatalogToDisk(false);
    refreshAllUI();
    if (filterSel.value !== "all" && filterSel.value !== "__none__") filterSel.value = newName;
    hideGlobalLoader(true);
    showToast(isEn() ? `Collection "${oldName}" renamed to "${newName}" on ${changed} model(s)!` : `Coleção "${oldName}" alterada para "${newName}" em ${changed} modelo(s)!`);
    return;
  }

  const removeBtn = e.target.closest("button[data-col-remove]");
  if (removeBtn) {
    const colName = removeBtn.dataset.colRemove;
    const msg = isEn()
      ? `Unlink collection "${colName}" from all models?\n\n(No models or files on drive will be deleted.)`
      : `Desvincular a coleção "${colName}" de todos os modelos?\n\n(Nenhum modelo nem arquivo no HD será apagado — eles apenas ficarão sem coleção.)`;
    if (!confirm(msg)) return;

    const nowIso = new Date().toISOString();
    let cleared = 0;
    for (const p of projects) {
      if ((p.collection || "").trim() === colName) {
        p.collection = "";
        p.updatedAt = nowIso;
        withSearchIndex(p);
        cleared++;
      }
    }

    const filterSel = document.getElementById("catFilterCollection");
    if (filterSel.value === colName) filterSel.value = "all";

    setGlobalLoader(isEn() ? "Removing collection in catalogo.json..." : "Removendo coleção no catalogo.json...", 55, 90);
    await saveCatalogToDisk(false);
    refreshAllUI();
    hideGlobalLoader(true);
    showToast(isEn() ? `Collection "${colName}" removed from ${cleared} model(s).` : `Coleção "${colName}" removida de ${cleared} modelo(s).`);
  }
});

// =========================================================
// VIEW: DESCARREGAR COLEÇÃO EM .ZIP
// =========================================================
function renderDownloadView() {
  const sel = document.getElementById("dlCollectionSelect");
  const btn = document.getElementById("dlDownloadBtn");
  const card = document.getElementById("dlStatsCard");

  const selectedCol = sel.value;
  if (!selectedCol) {
    btn.disabled = true;
    card.style.display = "none";
    return;
  }

  const allInCol = projects.filter((p) => (p.collection || "").trim() === selectedCol);
  const availableInCol = allInCol.filter((p) => !p.missingOnDisk && p.id !== "__root__");
  const doneCount = allInCol.filter((p) => p.status === "Concluído").length;

  const catCounts = new Map();
  let totalBytes = 0;
  for (const p of availableInCol) {
    const cat = (p.category || "Geral").trim() || "Geral";
    catCounts.set(cat, (catCounts.get(cat) || 0) + 1);
    totalBytes += Number(p.stats?.size) || 0;
  }

  const totalGb = (totalBytes / (1024 * 1024 * 1024)).toFixed(2);
  const donePct = allInCol.length > 0 ? Math.round((doneCount / allInCol.length) * 100) : 0;

  document.getElementById("dlSelectedTitle").textContent = `${t("labelCollection")}: ${selectedCol}`;
  document.getElementById("dlTotalModels").textContent = allInCol.length;
  document.getElementById("dlDoneModels").textContent = doneCount;
  document.getElementById("dlDoneSub").textContent = t("dlDoneSub", { pct: donePct });
  document.getElementById("dlTotalCategories").textContent = catCounts.size;
  document.getElementById("dlTotalSizeGb").textContent = `${totalGb} GB`;
  document.getElementById("dlTotalSizeSub").textContent = t("dlSizeSub", { size: formatBytes(totalBytes) });

  const catBreakdownEl = document.getElementById("dlCategoryBreakdown");
  const sortedCats = Array.from(catCounts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  catBreakdownEl.innerHTML = sortedCats.length
    ? sortedCats.map(([cat, cnt]) => `<span class="type-pill pill-other" style="font-size: 0.78rem; padding: 5px 10px;">${escapeHtml(cat)} (${cnt})</span>`).join("")
    : `<span style="color: var(--text-muted); font-size: 0.82rem;">${escapeHtml(t("dlNoneAvailable"))}</span>`;

  btn.disabled = !serverOnline || availableInCol.length === 0;
  card.style.display = "block";
}

document.getElementById("dlCollectionSelect").addEventListener("change", renderDownloadView);

document.getElementById("dlDownloadBtn").addEventListener("click", async () => {
  if (!serverOnline) return showToast(isEn() ? "Launch via Abrir-PaperVault.bat to download." : "Abra pelo Abrir-PaperVault.bat para baixar a coleção.");
  const colName = document.getElementById("dlCollectionSelect").value;
  if (!colName) return;

  const btn = document.getElementById("dlDownloadBtn");
  const sel = document.getElementById("dlCollectionSelect");
  btn.disabled = true;
  sel.disabled = true;
  setGlobalLoader(isEn() ? `Packaging "${colName}" into .zip (sorted by Category)...` : `Compactando coleção "${colName}" em .zip (separada por Categoria)...`, 20, 88);

  try {
    const res = await fetch("/api/prepare-collection-zip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ collection: colName })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "Zip error");

    hideGlobalLoader(true, (isEn() ? "Download ready: " : "Download pronto: ") + data.filename);
    showToast(isEn() ? `Downloading "${data.filename}" (${data.files} files, ${formatBytes(data.size)})...` : `Baixando "${data.filename}" (${data.files} arquivo(s), ${formatBytes(data.size)})...`);

    const a = document.createElement("a");
    a.href = `/api/download-zip?token=${encodeURIComponent(data.token)}`;
    a.download = data.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } catch (err) {
    hideGlobalLoader(false);
    showToast((isEn() ? "Error creating .zip: " : "Erro ao gerar .zip: ") + err.message);
  } finally {
    sel.disabled = false;
    renderDownloadView();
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
  btn.textContent = t("btnRestoreIgnored", { n: ignoredDupHashes.length });
}

async function openDuplicatesModal() {
  if (!serverOnline) return showToast(isEn() ? "Launch via Abrir-PaperVault.bat to find duplicates." : "Abra pelo Abrir-PaperVault.bat para buscar duplicados.");

  duplicatesModal.classList.add("open");
  updateDupRestoreButton();
  document.getElementById("dupSummaryText").textContent = isEn() ? "Analyzing files and computing SHA-256 hashes..." : "Analisando arquivos e calculando assinaturas SHA-256...";
  document.getElementById("dupListContainer").innerHTML = `
    <div style="padding: 28px 16px; display: flex; flex-direction: column; gap: 10px;">
      <div style="display: flex; justify-content: space-between; font-size: 0.85rem; font-weight: 600;">
        <span>${isEn() ? "Reading drive and comparing SHA-256 hashes..." : "Lendo mídia e comparando hashes SHA-256..."}</span>
        <span id="dupScanPct" style="color: var(--text-muted);">12%</span>
      </div>
      <div class="ext-bar-bg">
        <div class="ext-bar-fill" id="dupScanFill" style="width: 12%; transition: width 0.3s ease;"></div>
      </div>
      <div style="font-size: 0.76rem; color: var(--text-muted);">${isEn() ? "Hashing only files with matching byte sizes." : "Calculando apenas para arquivos com tamanho igual."}</div>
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
  document.getElementById("dupSelectedInfo").textContent = t("dupSelectedInfo", { n: 0, size: "0 B" });

  try {
    const res = await fetch("/api/duplicates", { cache: "no-store" });
    const data = await res.json();
    clearInterval(dupScanTimer);
    if (!res.ok || !data.ok) throw new Error(data.error || "Scan error");

    const ignoredHashSet = new Set(ignoredDupHashes);
    const rawGroups = Array.isArray(data.groups) ? data.groups : (data.groups ? [data.groups] : []);

    duplicateGroups = rawGroups
      .filter((g) => g.hash && !ignoredHashSet.has(g.hash))
      .map((g) => {
        const files = Array.isArray(g.files) ? g.files : (g.files ? [g.files] : []);
        files.sort((a, b) => {
          const score = (f) => (f.folder === "(Raiz)" ? 2 : f.folder.toLowerCase().startsWith("geral/") || f.folder.toLowerCase() === "geral" ? 1 : 0);
          return score(a) - score(b) || a.relPath.localeCompare(b.relPath);
        });
        return { hash: g.hash, size: Number(g.size) || 0, files };
      })
      .sort((a, b) => (b.size * (b.files.length - 1)) - (a.size * (a.files.length - 1)));

    renderDuplicatesList();
  } catch (err) {
    clearInterval(dupScanTimer);
    document.getElementById("dupListContainer").innerHTML = `<div style="color: var(--rose); padding: 24px;">${isEn() ? "Error" : "Erro"}: ${escapeHtml(err.message)}</div>`;
  }
}

function renderDuplicatesList() {
  const container = document.getElementById("dupListContainer");
  const markBtn = document.getElementById("dupMarkExtrasBtn");
  const uncheckBtn = document.getElementById("dupUncheckAllBtn");
  updateDupRestoreButton();

  if (!duplicateGroups.length) {
    document.getElementById("dupSummaryText").textContent = t("dupNoneTitle");
    const igSuffix = ignoredDupHashes.length ? t("dupIgnoredSuffix", { n: ignoredDupHashes.length }) : "";
    container.innerHTML = `<div style="text-align: center; padding: 36px; color: var(--green);">${t("dupAllCleanHtml", { ignored: escapeHtml(igSuffix) })}</div>`;
    markBtn.disabled = true;
    uncheckBtn.disabled = true;
    updateDupSelectionState();
    return;
  }

  let wastedBytes = 0;
  for (const g of duplicateGroups) wastedBytes += g.size * Math.max(0, g.files.length - 1);

  document.getElementById("dupSummaryText").textContent = t("dupSummaryWasted", {
    groups: duplicateGroups.length,
    size: formatBytes(wastedBytes)
  });

  markBtn.disabled = false;
  uncheckBtn.disabled = false;

  container.innerHTML = duplicateGroups.map((g, gIdx) => {
    const rowsHtml = g.files.map((f, fIdx) => `
      <div class="file-row">
        <label style="display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; cursor: pointer;">
          <input type="checkbox" class="dup-check" data-group="${gIdx}" data-path="${escapeHtml(f.relPath)}" data-size="${f.size}" />
          <div style="min-width: 0;">
            <div class="file-name">${escapeHtml(f.name)}</div>
            <div style="font-size: 0.72rem; color: var(--text-muted); word-break: break-all;">${escapeHtml(t("dupFolderPrefix", { folder: f.folder }))}</div>
          </div>
        </label>
        <div class="file-actions" style="align-items: center;">
          <span style="font-size: 0.74rem; color: var(--text-muted); white-space: nowrap;">${escapeHtml(fIdx === 0 ? t("dupOriginalSuggested") : t("dupCopy"))}</span>
          <button class="btn btn-sm" type="button" data-dup-open="${escapeHtml(f.relPath)}" data-dup-folder="${escapeHtml(f.folder)}">${escapeHtml(t("btnOpen"))}</button>
        </div>
      </div>`).join("");

    return `
      <div style="padding: 14px; border-radius: 12px; background: var(--bg); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px;">
        <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 0.82rem;">
          <strong>${escapeHtml(g.files[0]?.name || "File")} ${escapeHtml(t("dupCopiesCount", { n: g.files.length }))}</strong>
          <div style="display: flex; align-items: center; gap: 10px;">
            <span style="color: var(--amber); font-weight: 600;">${escapeHtml(t("dupEachSize", { size: formatBytes(g.size) }))}</span>
            <button class="btn btn-sm" type="button" data-dup-ignore="${escapeHtml(g.hash)}">${escapeHtml(t("btnIgnore"))}</button>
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
  document.getElementById("dupSelectedInfo").textContent = t("dupSelectedInfo", { n: checked.length, size: formatBytes(totalBytes) });
  document.getElementById("dupDeleteSelectedBtn").disabled = checked.length === 0;
}

document.getElementById("dupListContainer").addEventListener("change", (e) => {
  if (e.target.classList.contains("dup-check")) updateDupSelectionState();
});

document.getElementById("dupListContainer").addEventListener("click", async (e) => {
  const openBtn = e.target.closest("button[data-dup-open]");
  if (openBtn) {
    const relPath = openBtn.dataset.dupOpen;
    const folder = openBtn.dataset.dupFolder || "";
    const ext = relPath.includes(".") ? relPath.split(".").pop().toLowerCase() : "";
    const fileUrl = "/files/" + encodeRelPath(relPath);

    if (["png", "jpg", "jpeg", "webp", "bmp", "gif", "svg"].includes(ext)) {
      document.getElementById("lightboxImg").src = fileUrl;
      document.getElementById("lightbox").classList.add("open");
    } else if (["pdf", "txt", "log", "json", "xml", "html"].includes(ext)) {
      window.open(fileUrl, "_blank");
    } else {
      openFolderInExplorer(folder === "(Raiz)" ? "" : folder);
    }
    return;
  }

  const btn = e.target.closest("button[data-dup-ignore]");
  if (!btn) return;
  const hash = btn.dataset.dupIgnore;
  if (!hash) return;
  if (!ignoredDupHashes.includes(hash)) ignoredDupHashes.push(hash);
  duplicateGroups = duplicateGroups.filter((g) => g.hash !== hash);
  setGlobalLoader(isEn() ? "Saving preference to catalogo.json..." : "Salvando preferência no catalogo.json...", 60, 90);
  await saveCatalogToDisk(false);
  hideGlobalLoader(true);
  renderDuplicatesList();
  showToast(isEn() ? "Group ignored and saved to catalogo.json!" : "Grupo ignorado e salvo no catalogo.json!");
});

document.getElementById("dupRestoreIgnoredBtn").addEventListener("click", async () => {
  if (!ignoredDupHashes.length) return;
  ignoredDupHashes = [];
  await saveCatalogToDisk(false);
  showToast(isEn() ? "Ignored duplicate groups restored." : "Grupos de duplicados ignorados foram restaurados.");
  await openDuplicatesModal();
});

document.getElementById("dupMarkExtrasBtn").addEventListener("click", () => {
  const seenGroup = new Set();
  document.querySelectorAll(".dup-check").forEach((cb) => {
    const g = cb.dataset.group;
    if (!seenGroup.has(g)) { seenGroup.add(g); cb.checked = false; }
    else cb.checked = true;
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
    const msg = isEn()
      ? `WARNING: In ${fullWipeGroups} group(s) you selected ALL copies (none will remain).\n\nContinue anyway?`
      : `ATENÇÃO: Em ${fullWipeGroups} grupo(s) você marcou TODAS as cópias (não sobrará nenhuma).\n\nDeseja continuar mesmo assim?`;
    if (!confirm(msg)) return;
  } else {
    const msg = isEn()
      ? `Permanently delete ${checked.length} duplicate file(s)?`
      : `Excluir permanentemente ${checked.length} arquivo(s) duplicado(s)?`;
    if (!confirm(msg)) return;
  }

  const relPaths = checked.map((cb) => cb.dataset.path);
  const delBtn = document.getElementById("dupDeleteSelectedBtn");
  delBtn.disabled = true;
  delBtn.textContent = isEn() ? "Deleting..." : "Excluindo...";
  setGlobalLoader(isEn() ? `Deleting ${relPaths.length} file(s)...` : `Excluindo ${relPaths.length} arquivo(s) da mídia...`, 35, 85);

  try {
    const res = await fetch("/api/delete-files", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ relPaths })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "Delete error");

    const touchedFolders = Array.from(new Set(relPaths.map((r) => (r.includes("/") ? r.replace(/\/[^/]+$/, "") : "__root__"))));
    await syncSpecificFolders(touchedFolders);
    const beforeLen = projects.length;
    projects = projects.filter((p) => !(p.missingOnDisk && touchedFolders.includes(p.id)));
    if (projects.length !== beforeLen) {
      await saveCatalogToDisk(false);
      refreshAllUI();
    }

    hideGlobalLoader(true);
    showToast(isEn() ? `${data.deleted || relPaths.length} duplicate file(s) deleted!` : `${data.deleted || relPaths.length} arquivo(s) duplicado(s) excluído(s)!`);
    await openDuplicatesModal();
  } catch (err) {
    hideGlobalLoader(false);
    showToast((isEn() ? "Error: " : "Erro: ") + err.message);
  } finally {
    delBtn.textContent = t("btnDeleteSelected");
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
  selEl.innerHTML = `<option value="">${escapeHtml(t("noCollection"))}</option>` +
    cols.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("") +
    `<option value="__new__">${escapeHtml(t("optNewCollection"))}</option>`;
  if (selectedVal === "__new__" || cols.includes(selectedVal)) selEl.value = selectedVal;
  else selEl.value = "";
}

function populateCatalogFilters() {
  const cats = Array.from(new Set(["Geral", ...projects.map((p) => p.category || "Geral")])).sort((a, b) => a.localeCompare(b));
  const catSel = document.getElementById("catFilterCategory");
  const prevCat = catSel.value;
  catSel.innerHTML = `<option value="all">${escapeHtml(t("allCategories"))}</option>` + cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
  if (cats.includes(prevCat)) catSel.value = prevCat;
  document.getElementById("categoryDatalist").innerHTML = cats.map((c) => `<option value="${escapeHtml(c)}"></option>`).join("");

  const impCatSel = document.getElementById("impCategorySelect");
  const prevImpCat = impCatSel.value;
  impCatSel.innerHTML = cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("") +
    `<option value="__new__">${escapeHtml(t("optNewCategory"))}</option>`;
  if (prevImpCat === "__new__" || cats.includes(prevImpCat)) impCatSel.value = prevImpCat;
  else impCatSel.value = cats.includes("Geral") ? "Geral" : (cats[0] || "Geral");
  toggleNewInput("impCategorySelect", "impNewCategory");
  updateImportPathPreview();

  const cols = Array.from(new Set(projects.map((p) => (p.collection || "").trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b));
  const colFilterSel = document.getElementById("catFilterCollection");
  const prevColFilter = colFilterSel.value;
  colFilterSel.innerHTML = `<option value="all">${escapeHtml(t("allCollections"))}</option><option value="__none__">${escapeHtml(t("noCollection"))}</option>` +
    cols.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
  if (prevColFilter === "__none__" || cols.includes(prevColFilter)) colFilterSel.value = prevColFilter;

  const dlColSel = document.getElementById("dlCollectionSelect");
  const prevDlCol = dlColSel.value;
  dlColSel.innerHTML = `<option value="">${escapeHtml(t("dlSelectPh"))}</option>` +
    cols.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
  if (cols.includes(prevDlCol)) dlColSel.value = prevDlCol;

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
  scaleSel.innerHTML = `<option value="all">${escapeHtml(t("allScales"))}</option>` + scales.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("");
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
    if (q && !(p._searchText || buildSearchText(p)).includes(q)) return false;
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
    if (sortBy === "name") return a.title.localeCompare(b.title);
    if (sortBy === "size") return (b.stats?.size || 0) - (a.stats?.size || 0);
    if (sortBy === "status") return (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9);
    return (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
  });

  const sliced = filtered.slice(0, catalogVisibleLimit);
  document.getElementById("catalogCountLabel").textContent = t("catalogShowing", {
    shown: sliced.length,
    filtered: filtered.length,
    total: projects.length
  });

  const loadMoreBtn = document.getElementById("loadMoreBtn");
  loadMoreBtn.style.display = filtered.length > catalogVisibleLimit ? "inline-flex" : "none";

  if (!sliced.length) {
    grid.innerHTML = `<div class="card" style="grid-column: 1 / -1; text-align: center; padding: 36px; color: var(--text-muted);">${escapeHtml(t("catalogNoneFound"))}</div>`;
    return;
  }

  grid.innerHTML = sliced.map((p) => {
    const s = p.stats || {};
    const statusKey = p.missingOnDisk ? "Ausente" : (p.status || "Novo");
    const statusClass = `status-${statusKey.replace(/\s+/g, "")}`;

    let coverHtml;
    if (p.cover) {
      const memSrc = coverMemCache.get(p.cover);
      if (memSrc) coverHtml = `<img src="${memSrc}" alt="${escapeHtml(p.title)}" loading="lazy" />`;
      else if (p.cover.startsWith("data:") || p.cover.startsWith("blob:")) coverHtml = `<img src="${p.cover}" alt="${escapeHtml(p.title)}" loading="lazy" />`;
      else coverHtml = `<img data-cover-url="${escapeHtml(p.cover)}" alt="${escapeHtml(p.title)}" loading="lazy" />`;
    } else {
      coverHtml = `<div class="craft-cover-placeholder"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg><span>${escapeHtml(t("noCoverLabel"))}</span></div>`;
    }

    const badges = [];
    if (s.pdo) badges.push(`<span class="type-pill pill-pdo">PDO</span>`);
    if (s.pdf) badges.push(`<span class="type-pill pill-pdf">PDF</span>`);
    if (s.zip) badges.push(`<span class="type-pill pill-zip">ZIP</span>`);
    const tagsHtml = (p.tags || []).slice(0, 3).map((tg) => `<span class="tag-chip">#${escapeHtml(tg)}</span>`).join("");
    const colHtml = p.collection
      ? `<div style="font-size: 0.72rem; font-weight: 600; color: var(--purple); background: var(--purple-soft); padding: 2px 8px; border-radius: 6px; align-self: flex-start;">${escapeHtml(p.collection)}</div>`
      : "";

    const totalP = Number(p.pages) || 0;
    const doneP = Number(p.pagesDone) || 0;
    let progressHtml = "";
    if (totalP > 0 && (doneP > 0 || p.status === "Montando" || p.status === "Imprimindo")) {
      const pct = Math.min(100, Math.round((doneP / totalP) * 100));
      progressHtml = `<div class="craft-progress"><div class="craft-progress-label"><span>${escapeHtml(t("progressLabel"))}</span><span>${doneP}/${totalP} ${escapeHtml(t("pagesShort"))} (${pct}%)</span></div><div class="craft-progress-bar"><div class="craft-progress-fill" style="width:${pct}%"></div></div></div>`;
    }

    return `<article class="craft-card ${p.missingOnDisk ? "missing" : ""}" data-project-id="${escapeHtml(p.id)}">
      <div class="craft-cover">
        ${coverHtml}
        <div class="cover-badges-top">
          <span class="status-badge ${statusClass}">${escapeHtml(trStatus(statusKey))}</span>
          ${p.difficulty ? `<span class="status-badge">${escapeHtml(trDiff(p.difficulty))}</span>` : ""}
        </div>
      </div>
      <div class="craft-body">
        <div class="craft-category">${escapeHtml(p.category || "Geral")}${p.scale ? ` • ${escapeHtml(p.scale)}` : ""}</div>
        <div class="craft-title">${escapeHtml(p.title)}</div>
        ${colHtml}
        ${tagsHtml ? `<div class="craft-tags">${tagsHtml}</div>` : ""}
        ${progressHtml}
        <div class="craft-footer">
          <div class="pill-group">${badges.join("") || `<span>${s.files || 0} ${escapeHtml(t("filesShort"))}</span>`}</div>
          <span>${formatBytes(s.size || 0)}</span>
        </div>
      </div>
    </article>`;
  }).join("");

  hydrateCardCovers();
}

document.getElementById("loadMoreBtn").addEventListener("click", () => { catalogVisibleLimit += PAGE_SIZE; renderCatalog(); });
document.getElementById("catSearch").addEventListener("input", debounce(() => { catalogVisibleLimit = PAGE_SIZE; renderCatalog(); }, 150));
["catFilterCategory", "catFilterCollection", "catFilterScale", "catFilterStatus", "catFilterDifficulty", "catFilterType", "catSort"].forEach((id) => {
  document.getElementById(id).addEventListener("change", () => { catalogVisibleLimit = PAGE_SIZE; renderCatalog(); });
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
// IMPORTER
// =========================================================
const impDropzone = document.getElementById("impDropzone");
const impFilesInput = document.getElementById("impFilesInput");
const impFolderInput = document.getElementById("impFolderInput");
const impBatchModeSelect = document.getElementById("impBatchMode");

document.getElementById("impPickFilesBtn").addEventListener("click", () => { impFilesInput.value = ""; impFilesInput.click(); });
document.getElementById("impPickFolderBtn").addEventListener("click", () => { impFolderInput.value = ""; impFolderInput.click(); });

impFilesInput.addEventListener("change", (e) => {
  addItemsToImportQueue(Array.from(e.target.files || []).map((file) => ({ file, relParts: [] })));
});

impFolderInput.addEventListener("change", (e) => {
  const files = Array.from(e.target.files || []);
  if (files.length && files[0].webkitRelativePath && impBatchModeSelect.value === "single" && !document.getElementById("impTitle").value.trim()) {
    document.getElementById("impTitle").value = cleanTitle(files[0].webkitRelativePath.split("/")[0]);
  }
  const list = files.map((file) => {
    const parts = (file.webkitRelativePath || "").split("/");
    return { file, relParts: parts.length > 2 ? parts.slice(1, -1) : [] };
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
  for (const entry of entries) await collectDroppedEntries(entry, [], collected, skipSingleRoot && entry.isDirectory);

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
  if (!importQueue.length) { el.innerHTML = `<div style="color: var(--text-muted); font-size: 0.82rem;">${escapeHtml(t("impNoFilesYet"))}</div>`; return; }

  el.innerHTML = importQueue.map((item, idx) => {
    const showRel = (mode !== "fileBatch" && item.relParts.length > 0);
    const disp = showRel ? `${item.relParts.join("/")}/${item.file.name}` : item.file.name;
    return `<div class="file-row"><div><div class="file-name">${escapeHtml(disp)}</div><div style="font-size: 0.72rem; color: var(--text-muted);">${formatBytes(item.file.size)}</div></div><button class="btn btn-sm" type="button" onclick="removeQueueFile(${idx})">${escapeHtml(t("btnRemove"))}</button></div>`;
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
    document.getElementById("impCoverBox").innerHTML = `<img src="${importCustomCoverPreview}" alt="Cover" />`;
  }
  e.target.value = "";
});
document.getElementById("impClearCoverBtn").addEventListener("click", () => {
  if (importCustomCoverPreview) URL.revokeObjectURL(importCustomCoverPreview);
  importCustomCoverBlob = null;
  importCustomCoverPreview = "";
  document.getElementById("impCoverBox").innerHTML = `<span style="color: var(--text-muted); font-size: 0.72rem; text-align: center; padding: 6px;">${escapeHtml(t("impAutoImages"))}</span>`;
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
    groups.get(key).items.push({ file: item.file, subpath: hasSubfolder ? item.relParts.slice(1).join("/") : "" });
  }
  return Array.from(groups.values());
}

function getSingleTargetImportFolder(scaleTag) {
  const cat = sanitizeFolderSeg(getSelectOrNewValue("impCategorySelect", "impNewCategory", "Geral")) || "Geral";
  const rawTitle = document.getElementById("impTitle").value.trim() || "Novo-Papercraft";
  return resolveUniqueFolder(cat, appendScaleToFolderName(rawTitle, scaleTag));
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
    titleInput.placeholder = mode === "folderBatch" ? t("impTitlePhFolders") : t("impTitlePhFiles");
    if (importQueue.length > 0) {
      const groups = mode === "folderBatch" ? buildFolderBatchGroups(importQueue, cat, scaleTag) : buildFileBatchGroups(importQueue, cat, scaleTag);
      const examples = groups.slice(0, 2).map((g) => `${g.targetFolder}/`).join("  •  ");
      preview.textContent = `${groups.length} ${isEn() ? "model(s) in" : "modelo(s) em"} ${cat}/  →  ${examples}${groups.length > 2 ? " ..." : ""}`;
    } else {
      const phName = mode === "folderBatch" ? (isEn() ? "<Subfolder name>" : "<Nome de cada subpasta>") : (isEn() ? "<File name>" : "<Nome de cada arquivo>");
      preview.textContent = `${cat}/${phName} (${scaleTag})/`;
    }
  } else {
    titleInput.disabled = false;
    titleInput.placeholder = t("impTitlePh");
    preview.textContent = `${getSingleTargetImportFolder(scaleTag)}/`;
  }
}

impBatchModeSelect.addEventListener("change", () => { renderImportQueue(); updateImportPathPreview(); });
document.getElementById("impTitle").addEventListener("input", updateImportPathPreview);
document.getElementById("impScale").addEventListener("input", updateImportPathPreview);
document.getElementById("impCategorySelect").addEventListener("change", () => {
  toggleNewInput("impCategorySelect", "impNewCategory");
  if (document.getElementById("impCategorySelect").value === "__new__") document.getElementById("impNewCategory").focus();
  updateImportPathPreview();
});
document.getElementById("impNewCategory").addEventListener("input", updateImportPathPreview);
document.getElementById("impCollectionSelect").addEventListener("change", () => {
  toggleNewInput("impCollectionSelect", "impNewCollection");
  if (document.getElementById("impCollectionSelect").value === "__new__") document.getElementById("impNewCollection").focus();
});

document.getElementById("impSubmitBtn").addEventListener("click", async () => {
  if (!serverOnline) return showToast(isEn() ? "Launch via Abrir-PaperVault.bat to import." : "Abra pelo Abrir-PaperVault.bat para importar para a mídia.");
  if (!importQueue.length) return showToast(isEn() ? "Select at least one file or folder." : "Selecione pelo menos um arquivo ou pasta.");

  const mode = impBatchModeSelect.value;
  const singleTitle = document.getElementById("impTitle").value.trim();
  if (mode === "single" && !singleTitle) {
    document.getElementById("impTitle").focus();
    return showToast(isEn() ? "Enter the model title." : "Informe o título do modelo.");
  }

  const scaleInput = document.getElementById("impScale");
  const formattedScale = formatScaleValue(scaleInput.value);
  if (!formattedScale || Number(parseScaleInput(formattedScale)) <= 0) {
    scaleInput.focus();
    return showToast(isEn() ? "Enter the model scale (e.g. 100, 87, 24)." : "Informe a escala do modelo (ex: 100, 87, 24).");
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
  if (mode === "folderBatch") batches = buildFolderBatchGroups(importQueue, catSeg, scaleTag);
  else if (mode === "fileBatch") batches = buildFileBatchGroups(importQueue, catSeg, scaleTag);
  else batches = [{ targetFolder: getSingleTargetImportFolder(scaleTag), title: singleTitle, items: importQueue.map((it) => ({ file: it.file, subpath: it.relParts.join("/") })) }];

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
    if (matches && matches.length) nameConflicts.push({ importTitle: batch.title, matches });
  }

  if (nameConflicts.length > 0) {
    const previewLines = nameConflicts.slice(0, 6).map((c) => {
      const mInfo = c.matches.slice(0, 2).map((m) => `${m.category || "Geral"}${m.scale ? ` • ${m.scale}` : ""}`).join(", ");
      const extra = c.matches.length > 2 ? ` (+${c.matches.length - 2})` : "";
      return isEn()
        ? `• ${c.importTitle} (already in: ${mInfo}${extra})`
        : `• ${c.importTitle} (já existe em: ${mInfo}${extra})`;
    });
    if (nameConflicts.length > 6) {
      previewLines.push(isEn() ? `... and ${nameConflicts.length - 6} more.` : `... e mais ${nameConflicts.length - 6} modelo(s).`);
    }
    const confirmMsg = isEn()
      ? `Warning: model(s) with the same name already exist in catalog:\n\n${previewLines.join("\n")}\n\nImport anyway?`
      : `Atenção: já existe(m) modelo(s) com o mesmo nome no catálogo:\n\n${previewLines.join("\n")}\n\nDeseja importar mesmo assim?`;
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
    const touchedFolders = [];

    for (const batch of batches) {
      for (const item of batch.items) {
        const pct = Math.round((uploadedSoFar / totalFiles) * 85);
        const msg = isEn() ? `Uploading ${uploadedSoFar + 1} of ${totalFiles}: ${item.file.name}` : `Enviando ${uploadedSoFar + 1} de ${totalFiles}: ${item.file.name}`;
        progText.textContent = msg;
        progFill.style.width = `${pct}%`;
        setGlobalLoader(msg, pct);

        const url = `/api/upload?folder=${encodeURIComponent(batch.targetFolder)}&subpath=${encodeURIComponent(item.subpath || "")}&filename=${encodeURIComponent(item.file.name)}&extractZip=${extractZip}&removeZip=${removeZip}`;
        const res = await fetch(url, { method: "POST", body: item.file });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "Upload error");
        uploadedSoFar++;
      }

      let customCoverUrl = "";
      if (importCustomCoverBlob) customCoverUrl = await uploadCoverWebp(batch.targetFolder, importCustomCoverBlob);

      const newEntry = withSearchIndex({
        id: batch.targetFolder,
        title: batch.title,
        folderPath: batch.targetFolder,
        ...sharedMeta,
        cover: customCoverUrl,
        stats: { files: batch.items.length, size: 0, pdo: 0, pdf: 0, img: 0, zip: 0, other: 0 },
        createdAt: nowIso,
        updatedAt: nowIso
      });

      const idx = projects.findIndex((p) => p.id === batch.targetFolder);
      if (idx !== -1) projects[idx] = { ...projects[idx], ...newEntry };
      else projects.push(newEntry);

      touchedFolders.push(batch.targetFolder);
    }

    progFill.style.width = "100%";
    const idxMsg = isEn() ? "Indexing imported folder(s)..." : "Indexando pasta(s) importada(s)...";
    progText.textContent = idxMsg;
    setGlobalLoader(idxMsg, 90);

    document.getElementById("impNewCategory").value = "";
    document.getElementById("impNewCollection").value = "";
    await syncSpecificFolders(touchedFolders);
    document.getElementById("impCategorySelect").value = chosenCategory;
    document.getElementById("impCollectionSelect").value = chosenCollection;
    toggleNewInput("impCollectionSelect", "impNewCollection");
    hideGlobalLoader(true);

    importQueue = [];
    if (importCustomCoverPreview) URL.revokeObjectURL(importCustomCoverPreview);
    importCustomCoverBlob = null;
    importCustomCoverPreview = "";
    renderImportQueue();
    document.getElementById("impCoverBox").innerHTML = `<span style="color: var(--text-muted); font-size: 0.72rem; text-align: center; padding: 6px;">${escapeHtml(t("impAutoImages"))}</span>`;
    document.getElementById("impTitle").value = "";
    document.getElementById("impScale").value = "";
    document.getElementById("impPages").value = "";
    document.getElementById("impPaperType").value = "";
    document.getElementById("impTags").value = "";
    document.getElementById("impNotes").value = "";
    updateImportPathPreview();

    showToast(
      isEn()
        ? (batches.length > 1 ? `${batches.length} models imported into "${chosenCategory}" (${formattedScale})!` : `"${batches[0].title}" (${formattedScale}) imported!`)
        : (batches.length > 1 ? `${batches.length} modelos importados em "${chosenCategory}" (${formattedScale})!` : `"${batches[0].title}" (${formattedScale}) importado e catalogado!`)
    );
    switchView("catalog");
  } catch (err) {
    hideGlobalLoader(false);
    showToast((isEn() ? "Import error: " : "Erro ao importar: ") + err.message);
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
  if (draftCoverUrl && draftCoverUrl.startsWith("blob:")) URL.revokeObjectURL(draftCoverUrl);
}

async function openProjectModal(projectId) {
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
  document.getElementById("modalPath").textContent = `${isEn() ? "Folder" : "Pasta"}: ${proj.folderPath}`;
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

  renderModalCover("...");
  if (draftCoverUrl) {
    resolveCachedCover(draftCoverUrl).then((resolved) => {
      if (editingProjectId === projectId) renderModalCover(resolved || draftCoverUrl);
    });
  } else {
    renderModalCover("");
  }

  projectModal.classList.add("open");

  if (serverOnline && !projectFilesMap.has(proj.id) && !proj.missingOnDisk && proj.id !== "__root__") {
    document.getElementById("modalFilesHint").textContent = t("loadingText");
    document.getElementById("modalFileList").innerHTML = `<div style="color: var(--text-muted); font-size: 0.82rem;">${escapeHtml(t("loadingText"))}</div>`;
    await syncSpecificFolders([proj.id]);
    if (editingProjectId === projectId) {
      const updatedProj = projects.find((p) => p.id === projectId);
      if (updatedProj) renderModalFiles(updatedProj);
    }
  } else {
    renderModalFiles(proj);
  }
}

document.getElementById("editCollectionSelect").addEventListener("change", () => {
  toggleNewInput("editCollectionSelect", "editNewCollection");
  if (document.getElementById("editCollectionSelect").value === "__new__") document.getElementById("editNewCollection").focus();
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
  const box = document.getElementById("modalCoverBox");
  if (src === "...") { box.innerHTML = `<span style="color: var(--text-muted); font-size: 0.82rem;">${escapeHtml(t("loadingText"))}</span>`; return; }
  box.innerHTML = src ? `<img src="${src}" alt="Cover" />` : `<span style="color: var(--text-muted); font-size: 0.82rem;">${escapeHtml(t("noCoverLabel"))}</span>`;
}

function renderModalFiles(proj) {
  const files = projectFilesMap.get(proj.id) || [];
  document.getElementById("modalFilesHint").textContent = `${files.length} ${t("filesShort")}`;
  const listEl = document.getElementById("modalFileList");
  if (!files.length) { listEl.innerHTML = `<div style="color: var(--text-muted); font-size: 0.82rem;">${escapeHtml(t("noData"))}</div>`; return; }

  listEl.innerHTML = files.map((f, idx) => {
    const canPreview = serverOnline && (f.cat === "img" || f.ext === "pdf");
    const canCover = serverOnline && f.cat === "img" && f.ext !== "svg";
    const canExtract = serverOnline && f.ext === "zip";
    return `
      <div class="file-row">
        <div><div class="file-name">${escapeHtml(f.name)}</div><div style="font-size: 0.72rem; color: var(--text-muted);">${escapeHtml(f.relPath)} • ${formatBytes(f.size)}</div></div>
        <div class="file-actions">
          ${canPreview ? `<button class="btn btn-sm" type="button" data-f-act="open" data-f-idx="${idx}">${escapeHtml(f.ext === "pdf" ? t("btnOpenPdf") : t("btnView"))}</button>` : ""}
          ${canCover ? `<button class="btn btn-sm" type="button" data-f-act="cover" data-f-idx="${idx}">${escapeHtml(t("btnCover"))}</button>` : ""}
          ${canExtract ? `<button class="btn btn-amber btn-sm" type="button" data-f-act="extract" data-f-idx="${idx}">${escapeHtml(t("btnExtractZip"))}</button>` : ""}
          <button class="btn btn-sm" type="button" data-f-act="copy" data-f-idx="${idx}">${escapeHtml(t("btnCopy"))}</button>
          ${serverOnline ? `<button class="btn btn-danger btn-sm" type="button" data-f-act="delete" data-f-idx="${idx}">${escapeHtml(t("btnDelete"))}</button>` : ""}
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
    return showToast(isEn() ? "Cannot add files directly to this item." : "Não é possível adicionar arquivos diretamente neste item.");
  }

  const hasZip = files.some((f) => f.name.toLowerCase().endsWith(".zip"));
  const extractZip = hasZip && confirm(isEn() ? ".zip file(s) selected. Extract automatically inside folder?" : "Há arquivo(s) .zip selecionado(s). Deseja extrair automaticamente dentro da pasta?") ? "1" : "0";

  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const pct = Math.round((i / files.length) * 85);
      setGlobalLoader(isEn() ? `Adding file ${i + 1} of ${files.length}: ${f.name}` : `Adicionando arquivo ${i + 1} de ${files.length}: ${f.name}`, pct);

      const url = `/api/upload?folder=${encodeURIComponent(proj.id)}&filename=${encodeURIComponent(f.name)}&extractZip=${extractZip}&removeZip=0`;
      const res = await fetch(url, { method: "POST", body: f });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Upload failed");
    }

    setGlobalLoader(isEn() ? "Updating folder files..." : "Atualizando arquivos da pasta...", 90);
    await syncSpecificFolders([proj.id]);
    hideGlobalLoader(true);

    const refreshedProj = projects.find((p) => p.id === editingProjectId);
    if (refreshedProj) {
      renderModalFiles(refreshedProj);
      if (refreshedProj.cover && !draftCoverUrl && !draftCoverBlob) {
        draftCoverUrl = refreshedProj.cover;
        resolveCachedCover(draftCoverUrl).then((resolved) => renderModalCover(resolved || draftCoverUrl));
      }
    }
    showToast(isEn() ? `${files.length} file(s) added!` : `${files.length} arquivo(s) adicionado(s) ao modelo!`);
  } catch (err) {
    hideGlobalLoader(false);
    showToast((isEn() ? "Error adding files: " : "Erro ao adicionar arquivos: ") + err.message);
  }
});

document.getElementById("modalFileList").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-f-act]");
  if (!btn || !editingProjectId) return;
  const f = (projectFilesMap.get(editingProjectId) || [])[Number(btn.dataset.fIdx)];
  if (!f) return;

  const act = btn.dataset.fAct;
  if (act === "copy") {
    navigator.clipboard?.writeText(f.relPath).then(() => showToast(isEn() ? "Path copied!" : "Caminho copiado!"));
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
      showToast(isEn() ? "Cover selected! Click Save Changes." : "Capa selecionada! Clique em Salvar Alterações.");
    }
  } else if (act === "extract") {
    if (!confirm(isEn() ? `Extract "${f.name}" into this folder?` : `Extrair "${f.name}" nesta pasta?`)) return;
    const delAfter = confirm(isEn() ? `Delete "${f.name}" after extraction?` : `Deseja apagar o arquivo "${f.name}" depois da extração?`);
    btn.disabled = true;
    btn.textContent = isEn() ? "Extracting..." : "Extraindo...";
    setGlobalLoader(isEn() ? `Extracting "${f.name}"...` : `Extraindo "${f.name}"...`, 35, 85);
    try {
      const res = await fetch("/api/extract-zip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ relPath: f.relPath, removeZip: delAfter })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Extract error");

      await syncSpecificFolders([editingProjectId]);
      hideGlobalLoader(true);

      const refreshedProj = projects.find((p) => p.id === editingProjectId);
      if (refreshedProj) {
        renderModalFiles(refreshedProj);
        if (refreshedProj.cover && !draftCoverUrl && !draftCoverBlob) {
          draftCoverUrl = refreshedProj.cover;
          resolveCachedCover(draftCoverUrl).then((resolved) => renderModalCover(resolved || draftCoverUrl));
        }
      }
      showToast(isEn() ? ".zip extracted successfully!" : "Arquivo .zip extraído com sucesso!");
    } catch (err) {
      hideGlobalLoader(false);
      showToast((isEn() ? "Error: " : "Erro: ") + err.message);
      btn.disabled = false;
      btn.textContent = t("btnExtractZip");
    }
  } else if (act === "delete") {
    if (!confirm(isEn() ? `Permanently delete "${f.name}" from this folder?` : `Excluir permanentemente o arquivo "${f.name}" desta pasta?`)) return;
    btn.disabled = true;
    btn.textContent = isEn() ? "Deleting..." : "Excluindo...";
    setGlobalLoader(isEn() ? `Deleting "${f.name}"...` : `Excluindo "${f.name}"...`, 35, 85);
    try {
      const res = await fetch("/api/delete-files", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ relPaths: [f.relPath] })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Delete error");

      const currentEditingId = editingProjectId;
      await syncSpecificFolders([currentEditingId]);
      hideGlobalLoader(true);

      const refreshedProj = projects.find((p) => p.id === currentEditingId);
      if (refreshedProj && !refreshedProj.missingOnDisk) {
        renderModalFiles(refreshedProj);
        showToast(isEn() ? `File "${f.name}" deleted.` : `Arquivo "${f.name}" excluído.`);
      } else {
        closeProjectModal();
        showToast(isEn() ? `File "${f.name}" deleted (folder is now empty).` : `Arquivo "${f.name}" excluído (pasta ficou sem arquivos).`);
      }
    } catch (err) {
      hideGlobalLoader(false);
      showToast((isEn() ? "Error: " : "Erro: ") + err.message);
      btn.disabled = false;
      btn.textContent = t("btnDelete");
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
        setGlobalLoader(isEn() ? "Moving folder on drive..." : "Movendo pasta na mídia...", 30, 65);
        const moveRes = await fetch("/api/move-folder", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fromFolder: proj.id, toFolder: targetId })
        });
        const moveData = await moveRes.json();
        if (!moveRes.ok || !moveData.ok) {
          hideGlobalLoader(false);
          showToast((isEn() ? "Error moving folder: " : "Erro ao mover pasta: ") + (moveData.error || "failed"));
          return;
        }
        updatedId = targetId;
        updatedPath = targetId;
        projectFilesMap.delete(proj.id);
        if (finalCover.startsWith("/files/")) {
          finalCover = `/files/${encodeRelPath(updatedId + "/_capa.webp")}?v=${Date.now()}`;
        }
      }
    }

    if (draftCoverBlob) {
      setGlobalLoader(isEn() ? "Saving WebP cover..." : "Salvando capa WebP...", 65);
      if (updatedId === "__root__") finalCover = await blobToDataUrl(draftCoverBlob);
      else {
        const savedUrl = await uploadCoverWebp(updatedId, draftCoverBlob);
        if (savedUrl) finalCover = savedUrl;
      }
    } else if (draftCoverRemoved) {
      await deleteCoverWebp(updatedId);
      finalCover = "";
    }

    setGlobalLoader(isEn() ? "Saving catalogo.json..." : "Salvando catalogo.json...", 85, 95);
    projects[idx] = withSearchIndex({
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
    });

    await saveCatalogToDisk(true);
    if (wantMove) await syncSpecificFolders([updatedId]);
    else refreshAllUI();
    hideGlobalLoader(true);
    closeProjectModal();
  } catch (err) {
    hideGlobalLoader(false);
    showToast((isEn() ? "Error saving: " : "Erro ao salvar: ") + err.message);
  } finally {
    saveBtn.disabled = false;
  }
});

// Remove / Ignore / Delete on Disk
askRemoveBtn.addEventListener("click", () => { askRemoveBtn.style.display = "none"; removePanel.classList.add("show"); });
document.getElementById("cancelRemoveBtn").addEventListener("click", () => { removePanel.classList.remove("show"); askRemoveBtn.style.display = "inline-flex"; });

document.getElementById("ignoreProjectBtn").addEventListener("click", async () => {
  if (!editingProjectId) return;
  if (!ignoredIds.includes(editingProjectId)) ignoredIds.push(editingProjectId);
  projects = projects.filter((p) => p.id !== editingProjectId);
  setGlobalLoader(isEn() ? "Saving catalogo.json..." : "Salvando catalogo.json...", 60, 90);
  await saveCatalogToDisk(false);
  hideGlobalLoader(true);
  closeProjectModal();
  refreshAllUI();
  showToast(isEn() ? "Folder hidden from catalog (files kept)." : "Pasta ocultada do catálogo (arquivos mantidos).");
});

document.getElementById("deleteDiskFolderBtn").addEventListener("click", async () => {
  const proj = projects.find((p) => p.id === editingProjectId);
  if (!proj) return;
  if (proj.id === "__root__") return showToast(isEn() ? "Loose root files cannot be batch deleted." : "Arquivos soltos na raiz não podem ser apagados em bloco.");
  const msg = isEn()
    ? `WARNING: This will PERMANENTLY DELETE folder "${proj.folderPath}" and all its files.\n\nContinue?`
    : `ATENÇÃO: Isso vai APAGAR PERMANENTEMENTE a pasta "${proj.folderPath}" e todos os arquivos dela.\n\nDeseja continuar?`;
  if (!confirm(msg)) return;

  setGlobalLoader(isEn() ? `Deleting "${proj.folderPath}"...` : `Apagando "${proj.folderPath}"...`, 35, 80);
  try {
    if (!proj.missingOnDisk && serverOnline) {
      const res = await fetch("/api/delete-folder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folder: proj.id })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) { hideGlobalLoader(false); return showToast((isEn() ? "Error deleting folder: " : "Erro ao apagar pasta: ") + (data.error || "")); }
    }

    projectFilesMap.delete(editingProjectId);
    projects = projects.filter((p) => p.id !== editingProjectId);
    dashboardSummary = fullScanDone
      ? buildSummaryFromFileMap(currentRootName, new Date().toISOString())
      : buildQuickSummaryFromProjects(currentRootName, projects, new Date().toISOString());

    await saveCatalogToDisk(false);
    refreshAllUI();
    hideGlobalLoader(true);
    closeProjectModal();
    showToast(isEn() ? "Folder deleted and removed from catalog." : "Pasta apagada e removida do catálogo.");
  } catch (err) {
    hideGlobalLoader(false);
    showToast((isEn() ? "Error: " : "Erro: ") + err.message);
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
bootFast();