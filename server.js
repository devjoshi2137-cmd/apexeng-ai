// server/env.ts
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
var PLACEHOLDER_KEY_RE = /^MY_GEMINI_API_KEY$|^YOUR_GEMINI_API_KEY$|^YOUR_ACTUAL_GEMINI_API_KEY$|^YOUR_REAL_GEMINI_API_KEY$/i;
function cleanApiKey(raw) {
  const trimmed = (raw || "").trim().replace(/^["']|["']$/g, "").trim();
  if (!trimmed || PLACEHOLDER_KEY_RE.test(trimmed)) {
    return "";
  }
  return trimmed;
}
function resolveProjectRoot() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let cursor = here;
  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(cursor, "package.json"))) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return process.cwd();
}
var PROJECT_ROOT = resolveProjectRoot();
var INITIAL_SHELL_KEYS = new Set(
  Object.keys(process.env).filter((k) => {
    const val = process.env[k];
    if (typeof val !== "string" || !val.trim()) return false;
    if (k === "GEMINI_API_KEY" && !cleanApiKey(val)) return false;
    return true;
  })
);
function parseEnvFileSafe(filePath) {
  const buf = fs.readFileSync(filePath);
  let raw;
  if (buf.length >= 2 && buf[0] === 255 && buf[1] === 254) {
    raw = buf.slice(2).toString("utf16le");
  } else if (buf.length >= 2 && buf[0] === 254 && buf[1] === 255) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    raw = swapped.toString("utf16le");
  } else {
    raw = buf.toString("utf-8");
    if (raw.charCodeAt(0) === 65279) {
      raw = raw.slice(1);
    }
  }
  return dotenv.parse(raw);
}
var latestEnvStatus = null;
var envReloadListeners = /* @__PURE__ */ new Set();
function onEnvReloaded(listener) {
  envReloadListeners.add(listener);
}
function loadBackendEnv() {
  const cwd = process.cwd();
  const rootDirs = [PROJECT_ROOT];
  if (path.resolve(cwd) !== path.resolve(PROJECT_ROOT)) {
    rootDirs.push(cwd);
  }
  const candidateSpecs = [];
  for (const dir of rootDirs) {
    candidateSpecs.push({ dir, file: ".env", isOverride: false });
    candidateSpecs.push({ dir, file: ".env.local", isOverride: true });
  }
  const checked = [];
  const loadedNames = [];
  let keySource = INITIAL_SHELL_KEYS.has("GEMINI_API_KEY") ? "process_env" : "missing";
  let sawGeminiKeyDecl = INITIAL_SHELL_KEYS.has("GEMINI_API_KEY");
  if (!INITIAL_SHELL_KEYS.has("GEMINI_API_KEY") && process.env.GEMINI_API_KEY !== void 0) {
    if (!cleanApiKey(process.env.GEMINI_API_KEY)) {
      delete process.env.GEMINI_API_KEY;
    }
  }
  for (const spec of candidateSpecs) {
    const fullPath = path.join(spec.dir, spec.file);
    const label = path.resolve(spec.dir) === path.resolve(PROJECT_ROOT) ? spec.file : `${spec.dir}/${spec.file}`;
    if (!fs.existsSync(fullPath)) {
      checked.push({
        path: fullPath,
        label,
        exists: false,
        loaded: false,
        keyCount: 0,
        hasGeminiKey: false,
        hasNonEmptyGeminiKey: false
      });
      continue;
    }
    try {
      const parsed = parseEnvFileSafe(fullPath);
      const keys = Object.keys(parsed);
      const rawGemini = parsed.GEMINI_API_KEY;
      const cleanedGemini = cleanApiKey(rawGemini);
      if (rawGemini !== void 0) {
        sawGeminiKeyDecl = true;
      }
      for (const [k, v] of Object.entries(parsed)) {
        if (INITIAL_SHELL_KEYS.has(k) && !spec.isOverride) continue;
        if (k === "GEMINI_API_KEY") {
          if (cleanedGemini) {
            process.env.GEMINI_API_KEY = cleanedGemini;
            keySource = spec.file;
          } else if (spec.isOverride && !INITIAL_SHELL_KEYS.has(k)) {
            delete process.env.GEMINI_API_KEY;
          }
        } else if (spec.isOverride || process.env[k] === void 0 || process.env[k] === "") {
          process.env[k] = v;
        }
      }
      loadedNames.push(label);
      checked.push({
        path: fullPath,
        label,
        exists: true,
        loaded: true,
        keyCount: keys.length,
        hasGeminiKey: rawGemini !== void 0,
        hasNonEmptyGeminiKey: Boolean(cleanedGemini)
      });
    } catch (err) {
      console.error(`[Env] Failed reading ${fullPath}:`, err);
      checked.push({
        path: fullPath,
        label,
        exists: true,
        loaded: false,
        keyCount: 0,
        hasGeminiKey: false,
        hasNonEmptyGeminiKey: false
      });
    }
  }
  const finalCleanedKey = cleanApiKey(process.env.GEMINI_API_KEY);
  if (finalCleanedKey && keySource === "missing") {
    keySource = "process_env";
  }
  latestEnvStatus = {
    projectRoot: PROJECT_ROOT,
    cwd,
    envLoadedCorrectly: true,
    envFilesChecked: checked,
    envFilesLoaded: loadedNames,
    geminiKeyPresent: Boolean(finalCleanedKey) || sawGeminiKeyDecl,
    geminiKeyNonEmpty: Boolean(finalCleanedKey),
    geminiKeySource: finalCleanedKey ? keySource : "missing",
    recommendedEnvFile: path.join(PROJECT_ROOT, ".env.local"),
    loadedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  for (const listener of envReloadListeners) {
    try {
      listener();
    } catch {
    }
  }
  return latestEnvStatus;
}
function getBackendEnvStatus() {
  return latestEnvStatus || loadBackendEnv();
}
function saveGeminiApiKeyToEnvLocal(rawKey) {
  const cleaned = cleanApiKey(rawKey);
  if (!cleaned) {
    throw new Error("Please provide a valid non-empty GEMINI_API_KEY.");
  }
  const envLocalPath = path.join(PROJECT_ROOT, ".env.local");
  let existingLines = [];
  if (fs.existsSync(envLocalPath)) {
    const buf = fs.readFileSync(envLocalPath);
    let content;
    if (buf.length >= 2 && buf[0] === 255 && buf[1] === 254) {
      content = buf.slice(2).toString("utf16le");
    } else {
      content = buf.toString("utf-8");
      if (content.charCodeAt(0) === 65279) content = content.slice(1);
    }
    existingLines = content.split(/\r?\n/).filter((line) => !/^\s*GEMINI_API_KEY\s*=/.test(line));
    while (existingLines.length > 0 && existingLines[existingLines.length - 1] === "") {
      existingLines.pop();
    }
  }
  existingLines.push(`GEMINI_API_KEY="${cleaned}"`);
  fs.writeFileSync(envLocalPath, existingLines.join("\n") + "\n", "utf-8");
  return loadBackendEnv();
}
loadBackendEnv();

// server.ts
import crypto5 from "crypto";
import express from "express";
import fs4 from "fs";
import multer from "multer";
import path7 from "path";
import { fileURLToPath as fileURLToPath2 } from "url";
import { createServer as createViteServer } from "vite";

// server/bm25.ts
import fs3 from "fs";
import path4 from "path";

// server/config.ts
import path2 from "path";
function parseIntEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function parseFloatEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function parseBoolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === void 0) return fallback;
  return raw.toLowerCase() === "true" || raw === "1";
}
function buildConfigSnapshot() {
  const envStatus = getBackendEnvStatus();
  return {
    port: parseIntEnv("PORT", 3098),
    nodeEnv: process.env.NODE_ENV || "development",
    dataDir: path2.resolve(process.env.DATA_DIR || path2.join(PROJECT_ROOT, "data")),
    projectRoot: envStatus.projectRoot,
    cwd: envStatus.cwd,
    envFilesLoaded: envStatus.envFilesLoaded,
    recommendedEnvFile: envStatus.recommendedEnvFile,
    // Gemini Configuration
    geminiApiKey: cleanApiKey(process.env.GEMINI_API_KEY),
    geminiModel: (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim(),
    geminiVisionModel: (process.env.GEMINI_VISION_MODEL || process.env.GEMINI_MODEL || "gemini-2.5-flash").trim(),
    geminiFallbackModels: (process.env.GEMINI_FALLBACK_MODELS || "gemini-2.5-flash-lite,gemini-2.0-flash").split(",").map((m) => m.trim()).filter(Boolean),
    geminiRerankModel: (process.env.GEMINI_RERANK_MODEL || process.env.GEMINI_MODEL || "gemini-2.5-flash").trim(),
    geminiEmbeddingModel: (process.env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-001").trim(),
    geminiEmbeddingDim: parseIntEnv("GEMINI_EMBEDDING_DIM", 768),
    // Qdrant Vector Database Configuration
    qdrantUrl: (process.env.QDRANT_URL || "http://localhost:6333").trim(),
    qdrantApiKey: (process.env.QDRANT_API_KEY || "").trim() || void 0,
    qdrantCollection: (process.env.QDRANT_COLLECTION || "apexeng_engineering_chunks").trim(),
    // Chunking Defaults (800-1000 tokens, 150-200 overlap)
    chunkSizeTokens: parseIntEnv("CHUNK_SIZE_TOKENS", 850),
    chunkOverlapTokens: parseIntEnv("CHUNK_OVERLAP_TOKENS", 175),
    // Processing Mode & Adaptive Rendering / OCR / Vision Controls
    defaultProcessingMode: (process.env.DEFAULT_PROCESSING_MODE || "fast").toLowerCase(),
    enableTextExtraction: parseBoolEnv("ENABLE_TEXT_EXTRACTION", true),
    enableVisualDetection: parseBoolEnv("ENABLE_VISUAL_DETECTION", true),
    initialInspectDpi: parseIntEnv("PDF_INSPECT_DPI", 85),
    previewRenderDpi: parseIntEnv("PDF_PREVIEW_DPI", 135),
    highResRenderDpi: parseIntEnv("PDF_HIGH_RES_DPI", 180),
    maxImageDimension: parseIntEnv("MAX_IMAGE_DIMENSION", 1600),
    imageOutputFormat: (process.env.IMAGE_OUTPUT_FORMAT || "jpeg").toLowerCase() === "png" ? "png" : "jpeg",
    jpegQuality: parseIntEnv("JPEG_QUALITY", 88),
    enableOcr: parseBoolEnv("ENABLE_OCR", true),
    ocrMinConfidence: parseIntEnv("OCR_MIN_CONFIDENCE", 60),
    enableVisionAnalysis: parseBoolEnv("ENABLE_VISION_ANALYSIS", true),
    visionConcurrency: Math.max(1, Math.min(4, parseIntEnv("VISION_CONCURRENCY", 2))),
    visionTimeoutMs: parseIntEnv("VISION_TIMEOUT_MS", 45e3),
    maxVisionAssetsPerDoc: parseIntEnv("MAX_VISION_ASSETS_PER_DOC", 60),
    maxConcurrentJobs: Math.max(1, Math.min(4, parseIntEnv("MAX_CONCURRENT_JOBS", 2))),
    // BM25 Parameters
    bm25K1: parseFloatEnv("BM25_K1", 1.5),
    bm25B: parseFloatEnv("BM25_B", 0.75),
    // Hybrid Retrieval & Reranking Defaults
    bm25TopK: parseIntEnv("RETRIEVAL_BM25_TOP_K", 18),
    vectorTopK: parseIntEnv("RETRIEVAL_VECTOR_TOP_K", 18),
    rrfK: parseIntEnv("RRF_K", 60),
    bm25Weight: parseFloatEnv("BM25_WEIGHT", 1),
    vectorWeight: parseFloatEnv("VECTOR_WEIGHT", 1.2),
    rerankTopN: parseIntEnv("RERANK_TOP_N", 6),
    enableReranker: parseBoolEnv("ENABLE_RERANKER", true),
    // Upload & Embedding Batch Controls (32-64 chunks per batch)
    maxFileSizeBytes: parseIntEnv("MAX_FILE_SIZE_MB", 100) * 1024 * 1024,
    embeddingBatchSize: parseIntEnv("EMBEDDING_BATCH_SIZE", 36),
    embeddingConcurrency: Math.max(1, Math.min(4, parseIntEnv("EMBEDDING_CONCURRENCY", 2))),
    embeddingDelayMs: parseIntEnv("EMBEDDING_DELAY_MS", 60),
    embeddingMaxRetries: parseIntEnv("EMBEDDING_MAX_RETRIES", 3)
  };
}
var config = buildConfigSnapshot();
function reloadConfig() {
  loadBackendEnv();
  return config;
}
onEnvReloaded(() => {
  Object.assign(config, buildConfigSnapshot());
});

// server/storage.ts
import fs2 from "fs";
import path3 from "path";
var UPLOADS_DIR = path3.join(config.dataDir, "uploads");
var ASSETS_DIR = path3.join(config.dataDir, "assets");
var METADATA_DIR = path3.join(config.dataDir, "metadata");
var CHECKPOINTS_DIR = path3.join(config.dataDir, "checkpoints");
var DOCS_FILE = path3.join(METADATA_DIR, "documents.json");
var CHUNKS_FILE = path3.join(METADATA_DIR, "chunks.json");
var VISUAL_ASSETS_FILE = path3.join(METADATA_DIR, "visual_assets.json");
function ensureDirectories() {
  fs2.mkdirSync(UPLOADS_DIR, { recursive: true });
  fs2.mkdirSync(ASSETS_DIR, { recursive: true });
  fs2.mkdirSync(METADATA_DIR, { recursive: true });
  fs2.mkdirSync(CHECKPOINTS_DIR, { recursive: true });
}
function atomicWriteJson(filePath, data) {
  ensureDirectories();
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs2.writeFileSync(tempPath, JSON.stringify(data), "utf-8");
  fs2.renameSync(tempPath, filePath);
}
function readJsonSafe(filePath, fallback) {
  try {
    if (!fs2.existsSync(filePath)) return fallback;
    const raw = fs2.readFileSync(filePath, "utf-8");
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[Storage] Failed to read ${filePath}:`, err);
    return fallback;
  }
}
var IN_PROGRESS_STATUSES = /* @__PURE__ */ new Set([
  "queued",
  "extracting",
  "chunking",
  "indexing_bm25",
  "embedding",
  "indexing_qdrant",
  "detecting_visuals",
  "rendering_visuals",
  "ocr_processing",
  "vision_analyzing",
  "verifying"
]);
var PersistentStorage = class {
  constructor() {
    this.documents = [];
    this.chunks = [];
    this.visualAssets = [];
    this.initialized = false;
  }
  init() {
    if (this.initialized) return;
    ensureDirectories();
    const loadedDocs = readJsonSafe(DOCS_FILE, []);
    const loadedChunks = readJsonSafe(CHUNKS_FILE, []);
    const loadedAssets = readJsonSafe(VISUAL_ASSETS_FILE, []);
    let modified = false;
    this.documents = loadedDocs.map((doc) => {
      const normalizedDoc = {
        ...doc,
        processingMode: doc.processingMode ?? config.defaultProcessingMode,
        textIndexed: doc.textIndexed ?? doc.status === "indexed",
        bm25Indexed: doc.bm25Indexed ?? doc.chunkCount > 0,
        multimodalStatus: doc.multimodalStatus ?? (doc.status === "indexed" ? "completed" : doc.status === "failed" ? "failed" : "pending"),
        textChunkCount: doc.textChunkCount ?? doc.chunkCount ?? 0,
        visualChunkCount: doc.visualChunkCount ?? 0,
        ocrChunkCount: doc.ocrChunkCount ?? 0,
        visualAssetCount: doc.visualAssetCount ?? 0,
        visionAnalyzedCount: doc.visionAnalyzedCount ?? 0,
        pageImagesGenerated: doc.pageImagesGenerated ?? 0,
        isScannedPdf: doc.isScannedPdf ?? Boolean(doc.ocrRequired),
        ocrProcessed: doc.ocrProcessed ?? false
      };
      if (!config.geminiApiKey && normalizedDoc.bm25Indexed && !normalizedDoc.textIndexed) {
        const wasKeyMissingErr = normalizedDoc.lastErrorDetails?.stage === "generating_embeddings" || /GEMINI_API_KEY/i.test(normalizedDoc.error || normalizedDoc.statusMessage || "");
        if (wasKeyMissingErr || normalizedDoc.status === "text_indexed" || normalizedDoc.status === "failed") {
          modified = true;
          const nextErrors = normalizedDoc.stageErrors ? { ...normalizedDoc.stageErrors } : void 0;
          if (nextErrors) delete nextErrors.embeddingsGenerated;
          return {
            ...normalizedDoc,
            status: "text_indexed",
            pipelineStatus: "TEXT_INDEXED",
            progress: 100,
            multimodalStatus: "skipped",
            statusMessage: `BM25 Indexed & Searchable (${normalizedDoc.chunkCount} chunks across ${normalizedDoc.pageCount || "\u2014"} page(s)).`,
            error: void 0,
            lastErrorDetails: void 0,
            stageErrors: nextErrors && Object.keys(nextErrors).length > 0 ? nextErrors : void 0,
            stageStatuses: normalizedDoc.stageStatuses ? {
              ...normalizedDoc.stageStatuses,
              pdfUploaded: "completed",
              textExtracted: "completed",
              bm25Indexed: "completed",
              embeddingsGenerated: "skipped",
              qdrantIndexed: "skipped"
            } : void 0
          };
        }
      }
      if (IN_PROGRESS_STATUSES.has(normalizedDoc.status)) {
        modified = true;
        return {
          ...normalizedDoc,
          status: normalizedDoc.textIndexed ? "text_indexed" : "failed",
          multimodalStatus: normalizedDoc.textIndexed ? "failed" : normalizedDoc.multimodalStatus,
          statusMessage: normalizedDoc.textIndexed ? "Text is indexed and searchable. Background visual indexing was interrupted; click Resume to finish diagrams." : "Indexing interrupted by server restart. Click Resume to continue from saved checkpoints.",
          error: "Interrupted during server restart (checkpoint preserved)"
        };
      }
      return normalizedDoc;
    });
    this.chunks = loadedChunks.map((c) => ({
      ...c,
      contentType: c.contentType ?? "text"
    }));
    this.visualAssets = loadedAssets;
    if (modified) {
      atomicWriteJson(DOCS_FILE, this.documents);
    }
    this.initialized = true;
    console.log(
      `[Storage] Initialized at ${config.dataDir} (${this.documents.length} docs, ${this.chunks.length} chunks, ${this.visualAssets.length} visual assets)`
    );
  }
  getUploadsDir() {
    ensureDirectories();
    return UPLOADS_DIR;
  }
  getMetadataDir() {
    ensureDirectories();
    return METADATA_DIR;
  }
  getDocAssetsDir(docId) {
    ensureDirectories();
    const dir = path3.join(ASSETS_DIR, path3.basename(docId));
    fs2.mkdirSync(dir, { recursive: true });
    return dir;
  }
  getAssetFilePath(docId, fileName) {
    return path3.join(ASSETS_DIR, path3.basename(docId), path3.basename(fileName));
  }
  assetExists(docId, fileName) {
    return fs2.existsSync(this.getAssetFilePath(docId, fileName));
  }
  saveAssetBuffer(docId, fileName, buffer) {
    const dir = this.getDocAssetsDir(docId);
    const targetPath = path3.join(dir, path3.basename(fileName));
    fs2.writeFileSync(targetPath, buffer);
    return targetPath;
  }
  readAssetBuffer(docId, fileName) {
    const targetPath = this.getAssetFilePath(docId, fileName);
    if (!fs2.existsSync(targetPath)) return null;
    return fs2.readFileSync(targetPath);
  }
  deleteDocAssetsDir(docId) {
    const dir = path3.join(ASSETS_DIR, path3.basename(docId));
    if (fs2.existsSync(dir)) {
      fs2.rmSync(dir, { recursive: true, force: true });
    }
  }
  getCheckpointDir(docId) {
    ensureDirectories();
    return path3.join(CHECKPOINTS_DIR, path3.basename(docId));
  }
  loadCheckpoint(docId) {
    const file = path3.join(this.getCheckpointDir(docId), "checkpoint.json");
    const cp = readJsonSafe(file, null);
    if (!cp) return null;
    const rawCp = cp;
    return {
      docId: cp.docId || docId,
      jobId: cp.jobId || "",
      updatedAt: cp.updatedAt || (/* @__PURE__ */ new Date()).toISOString(),
      pipelineConfig: cp.pipelineConfig,
      extractionDone: Boolean(cp.extractionDone),
      pageCount: cp.pageCount || 0,
      pdfMetadata: cp.pdfMetadata,
      isScannedPdf: Boolean(cp.isScannedPdf),
      textChunkingDone: Boolean(cp.textChunkingDone ?? rawCp.chunkingDone),
      textBm25Done: Boolean(cp.textBm25Done ?? rawCp.bm25Done),
      textEmbeddingsDone: Boolean(cp.textEmbeddingsDone),
      textQdrantDone: Boolean(cp.textQdrantDone),
      classificationDone: Boolean(cp.classificationDone),
      classifications: cp.classifications || [],
      renderedPages: cp.renderedPages || [],
      extractedRegionsDone: Boolean(cp.extractedRegionsDone),
      ocrDone: cp.ocrDone || {},
      visionDone: cp.visionDone || {},
      visionFailed: cp.visionFailed || {},
      multimodalChunkingDone: Boolean(cp.multimodalChunkingDone),
      multimodalBm25Done: Boolean(cp.multimodalBm25Done),
      embeddedChunkIds: cp.embeddedChunkIds || [],
      embeddingsByChunkId: cp.embeddingsByChunkId || {},
      qdrantUpsertedChunkIds: cp.qdrantUpsertedChunkIds || [],
      timingsMs: cp.timingsMs || {},
      lastError: cp.lastError,
      metrics: cp.metrics
    };
  }
  saveCheckpoint(docId, cp) {
    const dir = this.getCheckpointDir(docId);
    fs2.mkdirSync(dir, { recursive: true });
    atomicWriteJson(path3.join(dir, "checkpoint.json"), {
      ...cp,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
  }
  saveExtractedPagesCache(docId, pages) {
    const dir = this.getCheckpointDir(docId);
    fs2.mkdirSync(dir, { recursive: true });
    atomicWriteJson(path3.join(dir, "extracted-pages.json"), pages);
  }
  loadExtractedPagesCache(docId) {
    const file = path3.join(this.getCheckpointDir(docId), "extracted-pages.json");
    return readJsonSafe(file, null);
  }
  saveDetectedRegionsCache(docId, regions) {
    const dir = this.getCheckpointDir(docId);
    fs2.mkdirSync(dir, { recursive: true });
    atomicWriteJson(path3.join(dir, "detected-regions.json"), regions);
  }
  loadDetectedRegionsCache(docId) {
    const file = path3.join(this.getCheckpointDir(docId), "detected-regions.json");
    return readJsonSafe(file, null);
  }
  deleteCheckpointDir(docId) {
    const dir = path3.join(CHECKPOINTS_DIR, path3.basename(docId));
    if (fs2.existsSync(dir)) {
      fs2.rmSync(dir, { recursive: true, force: true });
    }
  }
  getPdfFilePath(storedFileName) {
    return path3.join(UPLOADS_DIR, path3.basename(storedFileName));
  }
  savePdfBuffer(storedFileName, buffer) {
    ensureDirectories();
    const targetPath = this.getPdfFilePath(storedFileName);
    fs2.writeFileSync(targetPath, buffer);
    return targetPath;
  }
  readPdfBuffer(storedFileName) {
    const targetPath = this.getPdfFilePath(storedFileName);
    if (!fs2.existsSync(targetPath)) return null;
    return fs2.readFileSync(targetPath);
  }
  deletePdfFile(storedFileName) {
    const targetPath = this.getPdfFilePath(storedFileName);
    if (fs2.existsSync(targetPath)) {
      fs2.unlinkSync(targetPath);
    }
  }
  getDocuments() {
    this.init();
    return [...this.documents];
  }
  getDocumentById(id) {
    this.init();
    return this.documents.find((d) => d.id === id);
  }
  findDocumentBySha256(sha256) {
    this.init();
    return this.documents.find((d) => d.sha256 === sha256);
  }
  upsertDocument(doc) {
    this.init();
    const idx = this.documents.findIndex((d) => d.id === doc.id);
    if (idx >= 0) {
      this.documents[idx] = doc;
    } else {
      this.documents.unshift(doc);
    }
    atomicWriteJson(DOCS_FILE, this.documents);
  }
  updateDocument(id, patch) {
    this.init();
    const idx = this.documents.findIndex((d) => d.id === id);
    if (idx < 0) return void 0;
    this.documents[idx] = { ...this.documents[idx], ...patch };
    atomicWriteJson(DOCS_FILE, this.documents);
    return this.documents[idx];
  }
  deleteDocument(id) {
    this.init();
    const existing = this.documents.find((d) => d.id === id);
    if (!existing) return void 0;
    this.documents = this.documents.filter((d) => d.id !== id);
    this.chunks = this.chunks.filter((c) => c.docId !== id);
    this.visualAssets = this.visualAssets.filter((a) => a.docId !== id);
    atomicWriteJson(DOCS_FILE, this.documents);
    atomicWriteJson(CHUNKS_FILE, this.chunks);
    atomicWriteJson(VISUAL_ASSETS_FILE, this.visualAssets);
    this.deletePdfFile(existing.storedFileName);
    this.deleteDocAssetsDir(id);
    this.deleteCheckpointDir(id);
    return existing;
  }
  getChunks(docIds) {
    this.init();
    if (!docIds || docIds.length === 0) {
      return this.chunks;
    }
    const allowed = new Set(docIds);
    return this.chunks.filter((c) => allowed.has(c.docId));
  }
  getChunkById(chunkId) {
    this.init();
    return this.chunks.find((c) => c.id === chunkId);
  }
  replaceDocumentChunks(docId, newChunks) {
    this.init();
    this.chunks = [...this.chunks.filter((c) => c.docId !== docId), ...newChunks];
    atomicWriteJson(CHUNKS_FILE, this.chunks);
  }
  getVisualAssets(docIds) {
    this.init();
    if (!docIds || docIds.length === 0) {
      return [...this.visualAssets];
    }
    const allowed = new Set(docIds);
    return this.visualAssets.filter((a) => allowed.has(a.docId));
  }
  getVisualAssetById(assetId) {
    this.init();
    return this.visualAssets.find((a) => a.id === assetId);
  }
  replaceDocumentVisualAssets(docId, assets) {
    this.init();
    this.visualAssets = [...this.visualAssets.filter((a) => a.docId !== docId), ...assets];
    atomicWriteJson(VISUAL_ASSETS_FILE, this.visualAssets);
  }
};
var storage = new PersistentStorage();

// server/bm25.ts
var STOP_WORDS = /* @__PURE__ */ new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "been",
  "being",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "he",
  "her",
  "here",
  "hers",
  "him",
  "his",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "may",
  "might",
  "must",
  "my",
  "no",
  "not",
  "of",
  "on",
  "or",
  "our",
  "ours",
  "shall",
  "she",
  "should",
  "so",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "theirs",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "to",
  "too",
  "under",
  "until",
  "up",
  "very",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "whom",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your"
]);
function tokenizeEngineeringText(text) {
  if (!text) return [];
  const normalized = text.normalize("NFKC").toLowerCase();
  const rawTokens = normalized.match(/[a-z0-9]+(?:[._/-][a-z0-9]+)*/g);
  if (!rawTokens) return [];
  const tokens = [];
  for (const raw of rawTokens) {
    const cleaned = raw.replace(/^[._/-]+|[._/-]+$/g, "");
    if (!cleaned || STOP_WORDS.has(cleaned)) continue;
    tokens.push(cleaned);
    if (/[_/-]/.test(cleaned)) {
      const parts = cleaned.split(/[_/-]+/).filter(Boolean);
      if (parts.length > 1) {
        for (const p of parts) {
          if (p && !STOP_WORDS.has(p)) {
            tokens.push(p);
          }
        }
      }
    }
    const numUnitMatch = cleaned.match(/^(\d+(?:\.\d+)?)([a-z]{1,8})$/);
    if (numUnitMatch) {
      tokens.push(numUnitMatch[1]);
      if (!STOP_WORDS.has(numUnitMatch[2])) {
        tokens.push(numUnitMatch[2]);
      }
    }
  }
  return tokens;
}
var INDEX_VERSION = 1;
var BM25IndexManager = class {
  constructor() {
    this.totalDocs = 0;
    this.avgdl = 0;
    this.docLengths = /* @__PURE__ */ new Map();
    this.docChunkMeta = /* @__PURE__ */ new Map();
    this.df = /* @__PURE__ */ new Map();
    this.postings = /* @__PURE__ */ new Map();
    this.initialized = false;
  }
  getIndexFilePath() {
    return path4.join(storage.getMetadataDir(), "bm25-index.json");
  }
  init() {
    if (this.initialized) return;
    storage.init();
    const indexPath = this.getIndexFilePath();
    if (fs3.existsSync(indexPath)) {
      try {
        const raw = fs3.readFileSync(indexPath, "utf-8");
        const state = JSON.parse(raw);
        if (state && state.version === INDEX_VERSION) {
          this.totalDocs = state.totalDocs || 0;
          this.avgdl = state.avgdl || 0;
          this.docLengths = new Map(Object.entries(state.docLengths || {}));
          this.docChunkMeta = new Map(Object.entries(state.docChunkMeta || {}));
          this.df = new Map(Object.entries(state.df || {}));
          this.postings = /* @__PURE__ */ new Map();
          for (const [term, entries] of Object.entries(state.postings || {})) {
            this.postings.set(term, new Map(entries));
          }
          const diskChunks = storage.getChunks();
          if (diskChunks.length === this.totalDocs) {
            this.initialized = true;
            console.log(`[BM25] Loaded persisted index (${this.totalDocs} chunks, ${this.df.size} unique terms)`);
            return;
          }
        }
      } catch (err) {
        console.warn("[BM25] Corrupted index file, rebuilding from chunks:", err);
      }
    }
    this.rebuildFromStorage();
    this.initialized = true;
  }
  rebuildFromStorage() {
    const allChunks = storage.getChunks();
    this.totalDocs = 0;
    this.avgdl = 0;
    this.docLengths.clear();
    this.docChunkMeta.clear();
    this.df.clear();
    this.postings.clear();
    this.addChunksInternal(allChunks);
    this.persist();
    console.log(`[BM25] Rebuilt index from storage (${this.totalDocs} chunks, ${this.df.size} unique terms)`);
  }
  addChunksInternal(chunks) {
    for (const chunk of chunks) {
      if (this.docLengths.has(chunk.id)) continue;
      const tokens = tokenizeEngineeringText(chunk.text);
      const docLen = tokens.length;
      this.docLengths.set(chunk.id, docLen);
      this.docChunkMeta.set(chunk.id, { docId: chunk.docId });
      this.totalDocs += 1;
      const tfMap = /* @__PURE__ */ new Map();
      for (const token of tokens) {
        tfMap.set(token, (tfMap.get(token) || 0) + 1);
      }
      for (const [term, tf] of tfMap.entries()) {
        this.df.set(term, (this.df.get(term) || 0) + 1);
        let termPostings = this.postings.get(term);
        if (!termPostings) {
          termPostings = /* @__PURE__ */ new Map();
          this.postings.set(term, termPostings);
        }
        termPostings.set(chunk.id, tf);
      }
    }
    this.recomputeAvgdl();
  }
  recomputeAvgdl() {
    if (this.totalDocs === 0) {
      this.avgdl = 0;
      return;
    }
    let sum = 0;
    for (const len of this.docLengths.values()) {
      sum += len;
    }
    this.avgdl = sum / this.totalDocs;
  }
  persist() {
    const indexPath = this.getIndexFilePath();
    const postingsObj = {};
    for (const [term, map] of this.postings.entries()) {
      postingsObj[term] = Array.from(map.entries());
    }
    const state = {
      version: INDEX_VERSION,
      totalDocs: this.totalDocs,
      avgdl: this.avgdl,
      docLengths: Object.fromEntries(this.docLengths.entries()),
      docChunkMeta: Object.fromEntries(this.docChunkMeta.entries()),
      df: Object.fromEntries(this.df.entries()),
      postings: postingsObj
    };
    const tmp = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
    fs3.writeFileSync(tmp, JSON.stringify(state), "utf-8");
    fs3.renameSync(tmp, indexPath);
  }
  indexDocumentChunks(docId, chunks) {
    this.init();
    this.removeDocumentInternal(docId);
    this.addChunksInternal(chunks);
    this.persist();
  }
  removeDocumentInternal(docId) {
    const chunkIdsToRemove = [];
    for (const [chunkId, meta] of this.docChunkMeta.entries()) {
      if (meta.docId === docId) {
        chunkIdsToRemove.push(chunkId);
      }
    }
    if (chunkIdsToRemove.length === 0) return;
    const removeSet = new Set(chunkIdsToRemove);
    for (const chunkId of chunkIdsToRemove) {
      this.docLengths.delete(chunkId);
      this.docChunkMeta.delete(chunkId);
      this.totalDocs = Math.max(0, this.totalDocs - 1);
    }
    for (const [term, termPostings] of this.postings.entries()) {
      let deletedCount = 0;
      for (const cid of removeSet) {
        if (termPostings.delete(cid)) {
          deletedCount += 1;
        }
      }
      if (deletedCount > 0) {
        if (termPostings.size === 0) {
          this.postings.delete(term);
          this.df.delete(term);
        } else {
          this.df.set(term, termPostings.size);
        }
      }
    }
    this.recomputeAvgdl();
  }
  removeDocument(docId) {
    this.init();
    this.removeDocumentInternal(docId);
    this.persist();
  }
  getStats() {
    this.init();
    return {
      totalChunks: this.totalDocs,
      uniqueTerms: this.df.size,
      avgChunkTokens: Number(this.avgdl.toFixed(2)),
      defaultK1: config.bm25K1,
      defaultB: config.bm25B
    };
  }
  /**
   * Executes Okapi BM25 search with Lucene non-negative IDF:
   * idf(t) = ln(1 + (N - df(t) + 0.5) / (df(t) + 0.5))
   * score(Q, d) = sum_{t in Q} idf(t) * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * dl / avgdl))
   */
  search(query, options = {}) {
    this.init();
    const k1 = options.k1 ?? config.bm25K1;
    const b = options.b ?? config.bm25B;
    const topK = options.topK ?? config.bm25TopK;
    const allowedDocIds = options.docIds && options.docIds.length > 0 ? new Set(options.docIds) : null;
    const queryTokens = tokenizeEngineeringText(query);
    if (queryTokens.length === 0 || this.totalDocs === 0 || this.avgdl === 0) {
      return { candidates: [], queryTokens, corpusChunksSearched: 0 };
    }
    const queryTermCounts = /* @__PURE__ */ new Map();
    for (const qt of queryTokens) {
      queryTermCounts.set(qt, (queryTermCounts.get(qt) || 0) + 1);
    }
    const chunkScores = /* @__PURE__ */ new Map();
    const N = this.totalDocs;
    for (const [term, qtf] of queryTermCounts.entries()) {
      const termPostings = this.postings.get(term);
      if (!termPostings || termPostings.size === 0) continue;
      const df = this.df.get(term) || termPostings.size;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      for (const [chunkId, tf] of termPostings.entries()) {
        const meta = this.docChunkMeta.get(chunkId);
        if (!meta) continue;
        if (allowedDocIds && !allowedDocIds.has(meta.docId)) continue;
        const dl = this.docLengths.get(chunkId) || this.avgdl;
        const numerator = tf * (k1 + 1);
        const denominator = tf + k1 * (1 - b + b * (dl / this.avgdl));
        const contribution = idf * (numerator / denominator) * (1 + Math.log1p(qtf - 1));
        let entry = chunkScores.get(chunkId);
        if (!entry) {
          entry = { score: 0, matchedTerms: [] };
          chunkScores.set(chunkId, entry);
        }
        entry.score += contribution;
        entry.matchedTerms.push({
          term,
          tf,
          idf: Number(idf.toFixed(4)),
          contribution: Number(contribution.toFixed(4))
        });
      }
    }
    let corpusChunksSearched = 0;
    if (allowedDocIds) {
      for (const meta of this.docChunkMeta.values()) {
        if (allowedDocIds.has(meta.docId)) corpusChunksSearched += 1;
      }
    } else {
      corpusChunksSearched = this.totalDocs;
    }
    const ranked = Array.from(chunkScores.entries()).filter(([, data]) => data.score > 0).sort((a, bSort) => bSort[1].score - a[1].score).slice(0, topK);
    const candidates = [];
    for (let i = 0; i < ranked.length; i++) {
      const [chunkId, data] = ranked[i];
      const chunk = storage.getChunkById(chunkId);
      if (!chunk) continue;
      candidates.push({
        chunk,
        score: Number(data.score.toFixed(6)),
        rank: i + 1,
        matchedTerms: data.matchedTerms.sort((x, y) => y.contribution - x.contribution)
      });
    }
    return {
      candidates,
      queryTokens: Array.from(queryTermCounts.keys()),
      corpusChunksSearched
    };
  }
};
var bm25Index = new BM25IndexManager();

// server/embeddings.ts
import { GoogleGenAI } from "@google/genai";
var clientInstance = null;
var clientApiKey = "";
var cachedGeminiStatus = null;
function getGeminiClient() {
  const apiKey = config.geminiApiKey;
  if (!apiKey) {
    clientInstance = null;
    clientApiKey = "";
    throw new Error(
      `GEMINI_API_KEY is not configured on the server. Add GEMINI_API_KEY="..." to ${config.recommendedEnvFile} (or .env) and restart the server to enable embeddings, Vision analysis, and Gemini answer generation.`
    );
  }
  if (!clientInstance || clientApiKey !== apiKey) {
    clientInstance = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "apexeng-ai-hybrid-rag"
        }
      }
    });
    clientApiKey = apiKey;
  }
  return clientInstance;
}
async function checkGeminiStatus(forceProbe = false) {
  if (forceProbe) {
    reloadConfig();
  }
  const envStatus = getBackendEnvStatus();
  const baseReport = {
    configured: Boolean(config.geminiApiKey),
    keyPresent: envStatus.geminiKeyPresent,
    keyNonEmpty: envStatus.geminiKeyNonEmpty,
    configSources: {
      projectRoot: envStatus.projectRoot,
      cwd: envStatus.cwd,
      envLoadedCorrectly: envStatus.envLoadedCorrectly,
      envFilesChecked: envStatus.envFilesLoaded,
      keySource: envStatus.geminiKeySource,
      recommendedEnvFile: envStatus.recommendedEnvFile
    },
    generationModel: config.geminiModel,
    visionModel: config.geminiVisionModel,
    rerankModel: config.geminiRerankModel,
    embeddingModel: config.geminiEmbeddingModel,
    embeddingDimensions: config.geminiEmbeddingDim,
    checkedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  if (!config.geminiApiKey) {
    const missingMsg = `GEMINI_API_KEY is not set in process.env, .env, or .env.local (checked ${envStatus.projectRoot}). Configure it in ${envStatus.recommendedEnvFile} and restart the server.`;
    return {
      ...baseReport,
      authOk: false,
      state: "KEY_MISSING",
      embeddingModelStatus: {
        model: config.geminiEmbeddingModel,
        available: false,
        error: missingMsg
      },
      visionModelStatus: {
        model: config.geminiVisionModel,
        available: false,
        error: missingMsg
      },
      error: missingMsg
    };
  }
  if (!forceProbe && cachedGeminiStatus && cachedGeminiStatus.keyUsed === config.geminiApiKey && Date.now() < cachedGeminiStatus.expiresAt) {
    return cachedGeminiStatus.report;
  }
  const ai = getGeminiClient();
  let embeddingAvailable = false;
  let embeddingDimensions;
  let embeddingError;
  let visionAvailable = false;
  let visionError;
  try {
    const probe = await ai.models.embedContent({
      model: config.geminiEmbeddingModel,
      contents: ["apexeng health probe"],
      config: {
        taskType: "RETRIEVAL_QUERY",
        outputDimensionality: config.geminiEmbeddingDim
      }
    });
    const vec = probe.embeddings?.[0]?.values;
    if (Array.isArray(vec) && vec.length === config.geminiEmbeddingDim) {
      embeddingAvailable = true;
      embeddingDimensions = vec.length;
    } else {
      embeddingError = `Embedding model "${config.geminiEmbeddingModel}" returned unexpected dimension (${vec?.length ?? 0} vs ${config.geminiEmbeddingDim}).`;
    }
  } catch (err) {
    embeddingError = err instanceof Error ? err.message : String(err);
  }
  try {
    await ai.models.generateContent({
      model: config.geminiVisionModel,
      contents: "Respond with OK.",
      config: { maxOutputTokens: 4, temperature: 0 }
    });
    visionAvailable = true;
  } catch (genErr) {
    try {
      await ai.models.get({ model: config.geminiVisionModel });
      visionAvailable = true;
    } catch {
      visionError = genErr instanceof Error ? genErr.message : String(genErr);
    }
  }
  const combinedErr = [embeddingError, visionError].filter(Boolean).join(" | ");
  const isAuthErr = /api[_\s]?key|api_key_invalid|invalid.*key|unauthorized|permission_denied|401|403/i.test(
    combinedErr
  );
  const isModelErr = /not found|404|unsupported|model.*not.*found|not_found|unexpected dimension/i.test(
    combinedErr
  );
  let authOk = (embeddingAvailable || visionAvailable) && !isAuthErr;
  if (!authOk && !isAuthErr) {
    try {
      await ai.models.list({ config: { pageSize: 1 } });
      authOk = true;
    } catch (listErr) {
      const lm = listErr instanceof Error ? listErr.message : String(listErr);
      if (/api[_\s]?key|api_key_invalid|invalid.*key|unauthorized|permission_denied|401|403/i.test(lm)) {
        authOk = false;
      }
    }
  }
  const state = embeddingAvailable && visionAvailable ? "CONNECTED" : isAuthErr || !authOk && !isModelErr && combinedErr.includes("key") ? "KEY_INVALID" : isModelErr || authOk ? "MODEL_UNAVAILABLE" : "API_UNAVAILABLE";
  const report = {
    ...baseReport,
    authOk,
    state,
    embeddingModelStatus: {
      model: config.geminiEmbeddingModel,
      available: embeddingAvailable,
      dimensions: embeddingDimensions,
      error: embeddingError
    },
    visionModelStatus: {
      model: config.geminiVisionModel,
      available: visionAvailable,
      error: visionError
    },
    error: combinedErr || void 0
  };
  cachedGeminiStatus = {
    report,
    keyUsed: config.geminiApiKey,
    expiresAt: Date.now() + (state === "CONNECTED" ? 45e3 : 12e3)
  };
  return report;
}
function isRetryableError(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return /429|rate|quota|503|502|500|timeout|ECONNRESET|ETIMEDOUT|temporarily unavailable/i.test(msg);
}
async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function validateVector(vec, expectedDim, contextLabel) {
  if (!Array.isArray(vec) || vec.length === 0) {
    throw new Error(`Invalid embedding response (${contextLabel}): vector is empty or missing.`);
  }
  if (expectedDim > 0 && vec.length !== expectedDim) {
    throw new Error(
      `Embedding dimension mismatch (${contextLabel}): expected ${expectedDim}, got ${vec.length}. Check GEMINI_EMBEDDING_DIM and Qdrant collection dimensions.`
    );
  }
  for (let i = 0; i < vec.length; i++) {
    if (typeof vec[i] !== "number" || !Number.isFinite(vec[i])) {
      throw new Error(`Invalid embedding vector value at index ${i} (${contextLabel}).`);
    }
  }
  return vec;
}
async function embedBatchWithRetry(texts, taskType, title, maxRetries = config.embeddingMaxRetries) {
  const ai = getGeminiClient();
  const model = config.geminiEmbeddingModel;
  const outputDimensionality = config.geminiEmbeddingDim;
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await ai.models.embedContent({
        model,
        contents: texts,
        config: {
          taskType,
          outputDimensionality,
          ...taskType === "RETRIEVAL_DOCUMENT" && title ? { title } : {}
        }
      });
      const embeddings = response.embeddings;
      if (!Array.isArray(embeddings) || embeddings.length !== texts.length) {
        throw new Error(
          `Embedding API returned ${embeddings?.length ?? 0} vectors for ${texts.length} input texts using model "${model}".`
        );
      }
      return embeddings.map(
        (emb, idx) => validateVector(emb?.values, outputDimensionality, `${model} item ${idx}`)
      );
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && isRetryableError(err)) {
        const backoff = Math.min(1e4, 600 * Math.pow(2, attempt) + Math.floor(Math.random() * 250));
        console.warn(`[Embeddings] Retryable error on attempt ${attempt + 1}, waiting ${backoff}ms:`, err);
        await sleep(backoff);
        continue;
      }
      break;
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(`Gemini embedding generation failed (${model}): ${msg}`);
}
async function generateDocumentEmbeddings(chunkTexts, docTitle, onProgress, options) {
  if (chunkTexts.length === 0) {
    throw new Error("Cannot generate embeddings for empty chunk list.");
  }
  const chunkIds = options?.chunkIds || chunkTexts.map((_, i) => String(i));
  const existing = options?.existingEmbeddings || {};
  const batchSize = Math.max(1, Math.min(100, options?.batchSize ?? config.embeddingBatchSize));
  const concurrency = Math.max(1, Math.min(4, options?.concurrency ?? config.embeddingConcurrency));
  const maxRetries = options?.maxRetries ?? config.embeddingMaxRetries;
  const vectors = new Array(chunkTexts.length);
  const missingIndices = [];
  for (let i = 0; i < chunkTexts.length; i++) {
    const cid = chunkIds[i];
    if (existing[cid] && existing[cid].length === config.geminiEmbeddingDim) {
      vectors[i] = existing[cid];
    } else {
      missingIndices.push(i);
    }
  }
  let completed = chunkTexts.length - missingIndices.length;
  if (onProgress && completed > 0) {
    onProgress(completed, chunkTexts.length);
  }
  if (missingIndices.length > 0) {
    const batches = [];
    for (let i = 0; i < missingIndices.length; i += batchSize) {
      batches.push(missingIndices.slice(i, i + batchSize));
    }
    let cursor = 0;
    let batchCount = 0;
    const worker = async () => {
      while (cursor < batches.length) {
        if (options?.shouldCancel?.()) {
          throw new Error("JOB_CANCELLED");
        }
        const batchIdx = cursor++;
        const idxs = batches[batchIdx];
        const batchTexts = idxs.map((idx) => chunkTexts[idx].trim() || " ");
        const batchVectors = await embedBatchWithRetry(
          batchTexts,
          "RETRIEVAL_DOCUMENT",
          docTitle,
          maxRetries
        );
        const checkpointEntries = [];
        for (let j = 0; j < idxs.length; j++) {
          const globalIdx = idxs[j];
          vectors[globalIdx] = batchVectors[j];
          checkpointEntries.push({ chunkId: chunkIds[globalIdx], vector: batchVectors[j] });
        }
        batchCount += 1;
        completed += idxs.length;
        options?.onBatchCompleted?.(checkpointEntries);
        onProgress?.(completed, chunkTexts.length);
        if (config.embeddingDelayMs > 0 && cursor < batches.length) {
          await sleep(config.embeddingDelayMs);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, () => worker()));
    return {
      vectors,
      model: config.geminiEmbeddingModel,
      dimensions: vectors[0].length,
      batchCount
    };
  }
  return {
    vectors,
    model: config.geminiEmbeddingModel,
    dimensions: vectors[0].length,
    batchCount: 0
  };
}
async function generateQueryEmbedding(query) {
  const cleaned = query.trim();
  if (!cleaned) {
    throw new Error("Cannot embed an empty query.");
  }
  const vectors = await embedBatchWithRetry([cleaned], "RETRIEVAL_QUERY");
  return {
    vector: vectors[0],
    model: config.geminiEmbeddingModel,
    dimensions: vectors[0].length
  };
}

// server.ts
import { GoogleGenAI as GoogleGenAI2 } from "@google/genai";

// server/chunker.ts
import crypto from "crypto";
function estimateTokenCount(text) {
  if (!text) return 0;
  const units = text.match(/[A-Za-z]+|\d+(?:\.\d+)?|[^\sA-Za-z0-9]/g);
  if (!units) return 0;
  let tokens = 0;
  for (const unit of units) {
    tokens += unit.length <= 4 ? 1 : Math.ceil(unit.length / 4);
  }
  return tokens;
}
function chunkIdToUuid(chunkId) {
  const hash = crypto.createHash("sha256").update(chunkId).digest("hex");
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    "4" + hash.slice(13, 16),
    "a" + hash.slice(17, 20),
    hash.slice(20, 32)
  ].join("-");
}
function splitLongSegment(segment, maxTokens) {
  if (segment.tokens <= maxTokens) return [segment];
  const lines = segment.text.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length > 1) {
    const out = [];
    let buf = "";
    for (const line of lines) {
      const candidate = buf ? `${buf}
${line}` : line;
      if (estimateTokenCount(candidate) > maxTokens && buf) {
        out.push({
          text: buf,
          pageNumber: segment.pageNumber,
          tokens: estimateTokenCount(buf),
          contentType: segment.contentType,
          bbox: segment.bbox
        });
        buf = line;
      } else {
        buf = candidate;
      }
    }
    if (buf.trim()) {
      const bufTokens = estimateTokenCount(buf);
      if (bufTokens > maxTokens) {
        out.push(...splitBySentences(buf, segment.pageNumber, maxTokens, segment.contentType, segment.bbox));
      } else {
        out.push({
          text: buf,
          pageNumber: segment.pageNumber,
          tokens: bufTokens,
          contentType: segment.contentType,
          bbox: segment.bbox
        });
      }
    }
    return out;
  }
  return splitBySentences(segment.text, segment.pageNumber, maxTokens, segment.contentType, segment.bbox);
}
function splitBySentences(text, pageNumber, maxTokens, contentType, bbox) {
  const sentences = text.split(/(?<=[.?!;])\s+(?=[A-Z0-9(\[])/);
  const out = [];
  let buf = "";
  for (const sentence of sentences) {
    const candidate = buf ? `${buf} ${sentence}` : sentence;
    if (estimateTokenCount(candidate) > maxTokens && buf) {
      out.push({ text: buf, pageNumber, tokens: estimateTokenCount(buf), contentType, bbox });
      buf = sentence;
    } else {
      buf = candidate;
    }
  }
  if (buf.trim()) {
    if (estimateTokenCount(buf) > maxTokens) {
      const words = buf.split(/\s+/);
      let wordBuf = "";
      for (const word of words) {
        const cand = wordBuf ? `${wordBuf} ${word}` : word;
        if (estimateTokenCount(cand) > maxTokens && wordBuf) {
          out.push({ text: wordBuf, pageNumber, tokens: estimateTokenCount(wordBuf), contentType, bbox });
          wordBuf = word;
        } else {
          wordBuf = cand;
        }
      }
      if (wordBuf.trim()) {
        out.push({ text: wordBuf, pageNumber, tokens: estimateTokenCount(wordBuf), contentType, bbox });
      }
    } else {
      out.push({ text: buf, pageNumber, tokens: estimateTokenCount(buf), contentType, bbox });
    }
  }
  return out;
}
function findParagraphBbox(para, page) {
  if (!page.lines || page.lines.length === 0) return void 0;
  const paraLines = para.split("\n").map((l) => l.trim()).filter(Boolean);
  if (paraLines.length === 0) return void 0;
  const firstProbe = paraLines[0].slice(0, 32);
  const lastProbe = paraLines[paraLines.length - 1].slice(0, 32);
  const startIdx = page.lines.findIndex((l) => l.text.includes(firstProbe));
  if (startIdx < 0) return void 0;
  let endIdx = startIdx;
  for (let i = startIdx; i < page.lines.length; i++) {
    if (page.lines[i].text.includes(lastProbe)) {
      endIdx = i;
      break;
    }
  }
  const matched = page.lines.slice(startIdx, Math.max(startIdx + 1, endIdx + 1));
  const minX = Math.min(...matched.map((m) => m.bbox.x));
  const minY = Math.min(...matched.map((m) => m.bbox.y));
  const maxX = Math.max(...matched.map((m) => m.bbox.x + m.bbox.width));
  const maxY = Math.max(...matched.map((m) => m.bbox.y + m.bbox.height));
  return {
    x: Number(minX.toFixed(4)),
    y: Number(minY.toFixed(4)),
    width: Number(Math.max(0.02, maxX - minX).toFixed(4)),
    height: Number(Math.max(0.015, maxY - minY).toFixed(4)),
    pageWidth: page.pageWidth,
    pageHeight: page.pageHeight
  };
}
function mergePageBboxes(segments, primaryPage) {
  const samePageBoxes = segments.filter((s) => s.pageNumber === primaryPage && s.bbox).map((s) => s.bbox);
  if (samePageBoxes.length === 0) return void 0;
  const minX = Math.min(...samePageBoxes.map((b) => b.x));
  const minY = Math.min(...samePageBoxes.map((b) => b.y));
  const maxX = Math.max(...samePageBoxes.map((b) => b.x + b.width));
  const maxY = Math.max(...samePageBoxes.map((b) => b.y + b.height));
  return {
    x: Number(minX.toFixed(4)),
    y: Number(minY.toFixed(4)),
    width: Number(Math.max(0.02, maxX - minX).toFixed(4)),
    height: Number(Math.max(0.015, maxY - minY).toFixed(4)),
    pageWidth: samePageBoxes[0].pageWidth,
    pageHeight: samePageBoxes[0].pageHeight
  };
}
function chunkExtractedPages(docId, docName, pages, options) {
  const targetTokens = Math.max(200, Math.min(2e3, options.chunkSizeTokens));
  const overlapTokens = Math.max(0, Math.min(Math.floor(targetTokens * 0.4), options.chunkOverlapTokens));
  const segments = [];
  for (const page of pages) {
    if (!page.text || !page.text.trim()) continue;
    const rawParagraphs = page.text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    for (const para of rawParagraphs) {
      const pipeLines = para.split("\n").filter((l) => l.includes(" | ")).length;
      const contentType = pipeLines >= 2 ? "table" : /^(Figure|Fig\.?|Diagram)\s+\d+/i.test(para) ? "figure_caption" : "text";
      const bbox = findParagraphBbox(para, page);
      const seg = {
        text: para,
        pageNumber: page.pageNumber,
        tokens: estimateTokenCount(para),
        contentType,
        bbox
      };
      segments.push(...splitLongSegment(seg, targetTokens));
    }
  }
  if (segments.length === 0) return [];
  const chunks = [];
  let currentSegments = [];
  let currentTokens = 0;
  let chunkIndex = 0;
  const flushChunk = () => {
    if (currentSegments.length === 0) return;
    const text = currentSegments.map((s) => s.text).join("\n\n").trim();
    if (!text) return;
    const pageNumber = currentSegments[0].pageNumber;
    const pageEnd = currentSegments[currentSegments.length - 1].pageNumber;
    const id = `${docId}-chunk-${chunkIndex}`;
    const hasTable = currentSegments.some((s) => s.contentType === "table");
    const contentType = hasTable ? "table" : currentSegments.every((s) => s.contentType === "figure_caption") ? "figure_caption" : "text";
    chunks.push({
      id,
      docId,
      docName,
      pageNumber,
      pageEnd,
      chunkIndex,
      contentType,
      text,
      tokenCount: estimateTokenCount(text),
      charCount: text.length,
      bbox: mergePageBboxes(currentSegments, pageNumber),
      thumbUrl: `/api/assets/${encodeURIComponent(docId)}/page-${pageNumber}-thumb.png`
    });
    chunkIndex += 1;
  };
  for (const seg of segments) {
    if (currentSegments.length > 0 && currentTokens + seg.tokens > targetTokens) {
      flushChunk();
      const overlapSegs = [];
      let overlapSum = 0;
      for (let i = currentSegments.length - 1; i >= 0; i--) {
        const candidate = currentSegments[i];
        if (overlapSum + candidate.tokens > overlapTokens && overlapSegs.length > 0) {
          break;
        }
        overlapSegs.unshift(candidate);
        overlapSum += candidate.tokens;
        if (overlapSum >= overlapTokens) break;
      }
      currentSegments = overlapSegs;
      currentTokens = overlapSum;
    }
    currentSegments.push(seg);
    currentTokens += seg.tokens;
  }
  flushChunk();
  return chunks;
}
function buildVisualAndOcrChunks(docId, docName, assets, startingChunkIndex) {
  const out = [];
  let idx = startingChunkIndex;
  for (const asset of assets) {
    const assetUrl = `/api/assets/${encodeURIComponent(docId)}/${encodeURIComponent(asset.fileName)}`;
    const thumbUrl = `/api/assets/${encodeURIComponent(docId)}/${encodeURIComponent(asset.thumbFileName)}`;
    const visualLines = [
      `[${asset.contentType.toUpperCase()} ON PAGE ${asset.pageNumber}]`,
      asset.figureNumber ? `Figure/Table: ${asset.figureNumber}` : "",
      asset.figureTitle ? `Title: ${asset.figureTitle}` : "",
      `Type: ${asset.diagramType}`,
      asset.visualDescription ? `Visual Description: ${asset.visualDescription}` : "",
      asset.technicalExplanation ? `Technical Explanation: ${asset.technicalExplanation}` : "",
      asset.mainComponents.length > 0 ? `Components: ${asset.mainComponents.join(", ")}` : "",
      asset.labelsAndAnnotations.length > 0 ? `Labels & Annotations: ${asset.labelsAndAnnotations.join(", ")}` : "",
      asset.connectionsAndRelationships.length > 0 ? `Relationships: ${asset.connectionsAndRelationships.join("; ")}` : "",
      asset.directionOfFlow ? `Flow Direction: ${asset.directionOfFlow}` : "",
      asset.inputOutput ? `Inputs/Outputs: ${asset.inputOutput}` : "",
      asset.numericalValues.length > 0 ? `Numerical Values: ${asset.numericalValues.join(", ")}` : "",
      asset.engineeringProcesses ? `Engineering Process: ${asset.engineeringProcesses}` : "",
      asset.ocrText ? `OCR Extracted Labels: ${asset.ocrText}` : "",
      asset.visionUncertainty ? `Visual Uncertainty: ${asset.visionUncertainty}` : ""
    ].filter(Boolean).join("\n");
    if (visualLines.trim()) {
      out.push({
        id: `${docId}-vis-${idx}`,
        docId,
        docName,
        pageNumber: asset.pageNumber,
        pageEnd: asset.pageNumber,
        chunkIndex: idx++,
        contentType: asset.contentType,
        text: visualLines,
        tokenCount: estimateTokenCount(visualLines),
        charCount: visualLines.length,
        imageId: asset.id,
        figureNumber: asset.figureNumber,
        figureTitle: asset.figureTitle,
        visualDescription: asset.visualDescription || asset.technicalExplanation,
        ocrText: asset.ocrText || void 0,
        ocrConfidence: asset.ocrConfidence,
        bbox: asset.bbox,
        assetUrl,
        thumbUrl
      });
    }
    if (asset.ocrText && asset.ocrText.replace(/\s+/g, "").length >= 20) {
      const ocrHeader = `[OCR TEXT FROM ${asset.sourceKind === "full_page" ? "SCANNED PAGE" : "DIAGRAM"} PAGE ${asset.pageNumber}${asset.figureNumber ? ` (${asset.figureNumber})` : ""} | Confidence: ${asset.ocrConfidence}%]
${asset.ocrText}`;
      out.push({
        id: `${docId}-ocr-${idx}`,
        docId,
        docName,
        pageNumber: asset.pageNumber,
        pageEnd: asset.pageNumber,
        chunkIndex: idx++,
        contentType: "ocr_text",
        text: ocrHeader,
        tokenCount: estimateTokenCount(ocrHeader),
        charCount: ocrHeader.length,
        imageId: asset.id,
        figureNumber: asset.figureNumber,
        figureTitle: asset.figureTitle,
        visualDescription: asset.visualDescription || void 0,
        ocrText: asset.ocrText,
        ocrConfidence: asset.ocrConfidence,
        bbox: asset.bbox,
        assetUrl,
        thumbUrl
      });
    }
  }
  return out;
}

// server/ocr.ts
import { createWorker } from "tesseract.js";
var OcrEngine = class {
  constructor() {
    this.workerPromise = null;
    this.queue = Promise.resolve();
  }
  async getWorker() {
    if (!this.workerPromise) {
      this.workerPromise = createWorker("eng");
    }
    return this.workerPromise;
  }
  /**
   * Serializes OCR jobs over a single reusable Tesseract worker to keep memory bounded.
   */
  async recognizeImage(imageBuffer) {
    if (!config.enableOcr) {
      return { text: "", confidence: 0, lowConfidence: true };
    }
    const run = async () => {
      try {
        const worker = await this.getWorker();
        const result = await worker.recognize(imageBuffer);
        const rawText = (result.data.text || "").replace(/\r/g, "").trim();
        const confidence = Math.round(result.data.confidence || 0);
        const meaningfulChars = rawText.replace(/\s+/g, "").length;
        const lowConfidence = meaningfulChars > 0 && confidence < config.ocrMinConfidence;
        return {
          text: meaningfulChars >= 3 ? rawText : "",
          confidence,
          lowConfidence
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[OCR] Recognition error:", msg);
        return {
          text: "",
          confidence: 0,
          lowConfidence: true,
          error: msg
        };
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {
    });
    return next;
  }
  async terminate() {
    if (this.workerPromise) {
      const w = await this.workerPromise;
      await w.terminate();
      this.workerPromise = null;
    }
  }
};
var ocrEngine = new OcrEngine();

// server/pdfExtractor.ts
import path5 from "path";
import { createRequire } from "module";
import { pathToFileURL } from "url";
var CAPTION_REGEX = /^(Figure|Fig\.?|Table|Diagram|Chart|Graph|Plate)\s+(\d+(?:\.\d+)*|[A-Z]\.\d+)(?:\s*[:.\-–—]\s*(.+))?$/i;
function clamp01(n) {
  return Math.max(0, Math.min(1, Number(n.toFixed(4))));
}
function reconstructPageTextAndBlocks(items, pageWidth, pageHeight) {
  const positioned = items.filter((item) => typeof item.str === "string" && item.str.trim().length > 0 && Array.isArray(item.transform)).map((item) => {
    const x = item.transform[4] ?? 0;
    const y = item.transform[5] ?? 0;
    const fontSize = Math.abs(item.transform[0] || item.transform[3] || item.height || 10);
    const width = item.width ?? item.str.length * fontSize * 0.5;
    return { str: item.str, x, y, width, fontSize };
  });
  if (positioned.length === 0) {
    return { text: "", lines: [], captions: [] };
  }
  positioned.sort((a, b) => {
    const yDiff = b.y - a.y;
    if (Math.abs(yDiff) > Math.max(2.5, Math.min(a.fontSize, b.fontSize) * 0.35)) {
      return yDiff;
    }
    return a.x - b.x;
  });
  const groupedLines = [];
  for (const item of positioned) {
    const lastLine = groupedLines[groupedLines.length - 1];
    const yTol = Math.max(2.5, item.fontSize * 0.35);
    if (lastLine && Math.abs(lastLine.y - item.y) <= yTol) {
      lastLine.items.push(item);
    } else {
      groupedLines.push({ y: item.y, fontSize: item.fontSize, items: [item] });
    }
  }
  const outputLines = [];
  const lineBlocks = [];
  const captions = [];
  let prevLineY = null;
  let prevFontSize = 10;
  for (const line of groupedLines) {
    line.items.sort((a, b) => a.x - b.x);
    if (prevLineY !== null) {
      const verticalGap = prevLineY - line.y;
      if (verticalGap > Math.max(line.fontSize, prevFontSize) * 1.75) {
        outputLines.push("");
      }
    }
    let lineText = "";
    let prevEnd = -Infinity;
    let minX = Infinity;
    let maxX = -Infinity;
    for (const item of line.items) {
      const text = item.str.replace(/\s+/g, " ").trim();
      if (!text) continue;
      minX = Math.min(minX, item.x);
      maxX = Math.max(maxX, item.x + item.width);
      if (lineText.length === 0) {
        lineText = text;
      } else {
        const gap = item.x - prevEnd;
        const spaceApprox = Math.max(2, item.fontSize * 0.25);
        if (gap > item.fontSize * 1.8) {
          lineText += " | " + text;
        } else if (gap > spaceApprox * 0.5) {
          lineText += " " + text;
        } else {
          lineText += text;
        }
      }
      prevEnd = item.x + item.width;
    }
    const trimmed = lineText.trim();
    if (trimmed) {
      outputLines.push(trimmed);
      const safeW = pageWidth || 612;
      const safeH = pageHeight || 792;
      const topPdfY = line.y + line.fontSize * 1.05;
      const boxH = Math.max(line.fontSize * 1.35, 10);
      const bbox = {
        x: clamp01(minX / safeW),
        y: clamp01((safeH - topPdfY) / safeH),
        width: clamp01(Math.max(12, maxX - minX) / safeW),
        height: clamp01(boxH / safeH),
        pageWidth: safeW,
        pageHeight: safeH
      };
      const capMatch = trimmed.match(CAPTION_REGEX);
      let captionInfo;
      if (capMatch) {
        const kind = /^table/i.test(capMatch[1]) ? "table" : "figure";
        captionInfo = {
          kind,
          number: capMatch[2],
          title: (capMatch[3] || trimmed).trim()
        };
        captions.push({ ...captionInfo, bbox });
      }
      const isHeading = trimmed.length <= 100 && (line.fontSize >= 12.5 || /^(section|chapter|\d+(\.\d+)*\s+[A-Z])/i.test(trimmed));
      lineBlocks.push({
        text: trimmed,
        bbox,
        isHeading,
        captionMatch: captionInfo
      });
    }
    prevLineY = line.y;
    prevFontSize = line.fontSize;
  }
  return {
    text: outputLines.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    lines: lineBlocks,
    captions
  };
}
function multiplyMatrices(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
  ];
}
function applyTransform(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}
function boxesOverlapOrClose(a, b, pad) {
  return !(a.maxX + pad < b.minX || b.maxX + pad < a.minX || a.maxY + pad < b.minY || b.maxY + pad < a.minY);
}
function mergeDetectedBoxes(a, b) {
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
    sourceKind: a.sourceKind === "embedded_image" ? a.sourceKind : b.sourceKind
  };
}
function clusterVectorPrimitives(primitives, pageWidth, pageHeight) {
  if (primitives.length === 0) return [];
  const meaningful = primitives.filter((b) => {
    const w = b.maxX - b.minX;
    const h = b.maxY - b.minY;
    if (w > pageWidth * 0.92 && h > pageHeight * 0.92) return false;
    if (w < 1 && h < 1) return false;
    return true;
  });
  if (meaningful.length === 0) return [];
  const clusters = [];
  const mergePad = 24;
  for (const prim of meaningful) {
    let mergedIdx = -1;
    for (let i = 0; i < clusters.length; i++) {
      if (boxesOverlapOrClose(clusters[i].box, prim, mergePad)) {
        clusters[i].box = mergeDetectedBoxes(clusters[i].box, prim);
        clusters[i].count += 1;
        mergedIdx = i;
        break;
      }
    }
    if (mergedIdx === -1) {
      clusters.push({ box: { ...prim }, count: 1 });
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        if (boxesOverlapOrClose(clusters[i].box, clusters[j].box, mergePad)) {
          clusters[i].box = mergeDetectedBoxes(clusters[i].box, clusters[j].box);
          clusters[i].count += clusters[j].count;
          clusters.splice(j, 1);
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }
  return clusters.filter((c) => {
    const w = c.box.maxX - c.box.minX;
    const h = c.box.maxY - c.box.minY;
    return w >= 70 && h >= 55 && c.count >= 2;
  }).map((c) => c.box);
}
function classifyPage(params) {
  const {
    pageNumber,
    text,
    charCount,
    lines,
    captions,
    embeddedBoxes,
    vectorClusters,
    enableVisualDetection
  } = params;
  const hasFigureCaption = captions.some((c) => c.kind === "figure");
  const hasTableCaption = captions.some((c) => c.kind === "table");
  const pipeLines = lines.filter((l) => l.text.includes(" | ")).length;
  const isTabular = hasTableCaption || pipeLines >= 3;
  const isGraphCue = /\b(graph|chart|plot|curve|fig\.?\s*\d+.*(?:vs|curve|profile|response))\b/i.test(text);
  const isDiagramCue = hasFigureCaption || /\b(schematic|circuit|flowchart|block diagram|system architecture|piping|cross-section)\b/i.test(text);
  const isSparseText = charCount < 60;
  const imgCount = embeddedBoxes.length;
  const vecCount = vectorClusters.length;
  let classification = "text_only";
  let needsRender = false;
  let needsOcr = false;
  let needsVision = false;
  let reason = "Reliable extractable text with no visual regions";
  if (isSparseText) {
    classification = "scanned_page";
    needsRender = true;
    needsOcr = true;
    needsVision = enableVisualDetection;
    reason = `Low extractable text (${charCount} chars); requires rendering + OCR`;
  } else if (!enableVisualDetection) {
    classification = isTabular ? "table" : "text_only";
    needsRender = false;
    needsOcr = false;
    needsVision = false;
    reason = "Visual detection disabled; preserving text/table indexing";
  } else if (imgCount > 0 && vecCount > 0) {
    classification = "mixed_visual";
    needsRender = true;
    needsOcr = true;
    needsVision = true;
    reason = `Mixed embedded images (${imgCount}) and vector regions (${vecCount})`;
  } else if (imgCount > 0) {
    classification = isGraphCue ? "graph_or_chart" : "text_plus_image";
    needsRender = true;
    needsOcr = true;
    needsVision = true;
    reason = `Contains ${imgCount} embedded raster image(s)`;
  } else if (vecCount > 0) {
    if (isGraphCue) {
      classification = "graph_or_chart";
      reason = `Vector chart/graph detected (${vecCount} region(s))`;
    } else if (isTabular && !isDiagramCue && vecCount <= 2) {
      classification = "table";
      needsRender = false;
      needsOcr = false;
      needsVision = false;
      reason = "Structured text table with grid rules (text layer sufficient)";
      return {
        pageNumber,
        classification,
        needsRender,
        needsOcr,
        needsVision,
        embeddedImageCount: imgCount,
        vectorClusterCount: vecCount,
        hasFigureCaption,
        hasTableCaption,
        textCharCount: charCount,
        reason
      };
    } else {
      classification = "engineering_diagram";
      reason = `Vector engineering diagram detected (${vecCount} region(s))`;
    }
    needsRender = true;
    needsOcr = false;
    needsVision = true;
  } else if (isTabular) {
    classification = "table";
    needsRender = false;
    needsOcr = false;
    needsVision = false;
    reason = "Text-extractable technical table";
  } else if (hasFigureCaption) {
    classification = "engineering_diagram";
    needsRender = true;
    needsOcr = false;
    needsVision = true;
    reason = "Figure caption detected on page";
  }
  return {
    pageNumber,
    classification,
    needsRender,
    needsOcr,
    needsVision,
    embeddedImageCount: imgCount,
    vectorClusterCount: vecCount,
    hasFigureCaption,
    hasTableCaption,
    textCharCount: charCount,
    reason
  };
}
async function extractPdfText(pdfBuffer, options) {
  const header = pdfBuffer.subarray(0, 8).toString("latin1");
  if (!header.includes("%PDF-")) {
    throw new Error("Invalid PDF file: missing %PDF- header.");
  }
  const enableVisualDetection = options?.skipOperatorScan ? false : options?.enableVisualDetection ?? true;
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const require2 = createRequire(import.meta.url);
  const pdfjsPkgDir = path5.dirname(require2.resolve("pdfjs-dist/package.json"));
  const fontsUrl = pathToFileURL(path5.join(pdfjsPkgDir, "standard_fonts")).href;
  const standardFontDataUrl = fontsUrl.endsWith("/") ? fontsUrl : `${fontsUrl}/`;
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBuffer),
    useSystemFonts: true,
    standardFontDataUrl,
    verbosity: 0
  });
  const pdfDoc = await loadingTask.promise;
  const OPS = pdfjs.OPS;
  try {
    const pageCount = pdfDoc.numPages;
    if (!pageCount || pageCount <= 0) {
      throw new Error("PDF contains zero pages.");
    }
    let metadata = {};
    try {
      const meta = await pdfDoc.getMetadata();
      const info = meta?.info || {};
      metadata = {
        title: typeof info.Title === "string" && info.Title.trim() ? info.Title.trim() : void 0,
        author: typeof info.Author === "string" && info.Author.trim() ? info.Author.trim() : void 0,
        subject: typeof info.Subject === "string" && info.Subject.trim() ? info.Subject.trim() : void 0,
        creator: typeof info.Creator === "string" && info.Creator.trim() ? info.Creator.trim() : void 0
      };
    } catch {
    }
    const pages = new Array(pageCount);
    const classifications = new Array(pageCount);
    let totalChars = 0;
    let completedPages = 0;
    const extractSinglePage = async (pageNum) => {
      const page = await pdfDoc.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const { text, lines, captions } = reconstructPageTextAndBlocks(
        textContent.items,
        viewport.width,
        viewport.height
      );
      const nonWhitespaceChars = text.replace(/\s+/g, "").length;
      totalChars += nonWhitespaceChars;
      const embeddedBoxes = [];
      const vectorPrimitives = [];
      if (enableVisualDetection) {
        const opList = await page.getOperatorList();
        const ctmStack = [];
        let ctm = [1, 0, 0, 1, 0, 0];
        for (let i = 0; i < opList.fnArray.length; i++) {
          const fn = opList.fnArray[i];
          const args = opList.argsArray[i];
          if (fn === OPS.save) {
            ctmStack.push([...ctm]);
          } else if (fn === OPS.restore) {
            ctm = ctmStack.pop() || [1, 0, 0, 1, 0, 0];
          } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
            ctm = multiplyMatrices(ctm, args);
          } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject || fn === OPS.paintImageXObjectRepeat) {
            const corners = [
              applyTransform(ctm, 0, 0),
              applyTransform(ctm, 1, 0),
              applyTransform(ctm, 0, 1),
              applyTransform(ctm, 1, 1)
            ];
            const xs = corners.map((c) => c[0]);
            const ys = corners.map((c) => c[1]);
            const box = {
              minX: Math.min(...xs),
              minY: Math.min(...ys),
              maxX: Math.max(...xs),
              maxY: Math.max(...ys),
              sourceKind: "embedded_image"
            };
            if (box.maxX - box.minX >= 36 && box.maxY - box.minY >= 36) {
              embeddedBoxes.push(box);
            }
          } else if (fn === OPS.constructPath && Array.isArray(args)) {
            const minMax = args[2];
            if (minMax && typeof minMax.length === "number" && minMax.length >= 4) {
              const p0 = applyTransform(ctm, minMax[0], minMax[1]);
              const p1 = applyTransform(ctm, minMax[2], minMax[1]);
              const p2 = applyTransform(ctm, minMax[0], minMax[3]);
              const p3 = applyTransform(ctm, minMax[2], minMax[3]);
              const xs = [p0[0], p1[0], p2[0], p3[0]];
              const ys = [p0[1], p1[1], p2[1], p3[1]];
              vectorPrimitives.push({
                minX: Math.min(...xs),
                minY: Math.min(...ys),
                maxX: Math.max(...xs),
                maxY: Math.max(...ys),
                sourceKind: "vector_region"
              });
            }
          }
        }
      }
      const vectorClusters = clusterVectorPrimitives(vectorPrimitives, viewport.width, viewport.height);
      const combinedDetected = [...embeddedBoxes];
      for (const vc of vectorClusters) {
        if (!combinedDetected.some((eb) => boxesOverlapOrClose(eb, vc, 4))) {
          combinedDetected.push(vc);
        }
      }
      const classification = classifyPage({
        pageNumber: pageNum,
        text,
        charCount: nonWhitespaceChars,
        lines,
        captions,
        embeddedBoxes,
        vectorClusters,
        enableVisualDetection
      });
      classifications[pageNum - 1] = classification;
      pages[pageNum - 1] = {
        pageNumber: pageNum,
        pageWidth: viewport.width,
        pageHeight: viewport.height,
        text,
        charCount: nonWhitespaceChars,
        lines,
        captions,
        detectedBoxes: combinedDetected,
        classification
      };
      page.cleanup();
      completedPages += 1;
    };
    const BATCH = options?.skipOperatorScan ? 12 : 4;
    const progressStep = Math.max(24, Math.ceil(pageCount / 10));
    let lastReportedCompleted = 0;
    for (let start = 1; start <= pageCount; start += BATCH) {
      if (options?.shouldCancel?.()) {
        throw new Error("JOB_CANCELLED");
      }
      const batchNums = [];
      for (let p = start; p < start + BATCH && p <= pageCount; p++) {
        batchNums.push(p);
      }
      await Promise.all(batchNums.map((p) => extractSinglePage(p)));
      if (options?.onProgress && (completedPages - lastReportedCompleted >= progressStep || completedPages === pageCount)) {
        lastReportedCompleted = completedPages;
        options.onProgress(completedPages, pageCount);
        await new Promise((r) => setImmediate(r));
      }
    }
    const avgCharsPerPage = totalChars / pageCount;
    const ocrRequired = totalChars < 40 || avgCharsPerPage < 15;
    return {
      pageCount,
      pages,
      classifications,
      totalChars,
      ocrRequired,
      metadata
    };
  } finally {
    await pdfDoc.cleanup();
    await loadingTask.destroy();
  }
}
async function detectVisualPagesFromPdf(pdfBuffer, pages, options) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const require2 = createRequire(import.meta.url);
  const pdfjsPkgDir = path5.dirname(require2.resolve("pdfjs-dist/package.json"));
  const fontsUrl = pathToFileURL(path5.join(pdfjsPkgDir, "standard_fonts")).href;
  const standardFontDataUrl = fontsUrl.endsWith("/") ? fontsUrl : `${fontsUrl}/`;
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBuffer),
    useSystemFonts: true,
    standardFontDataUrl,
    verbosity: 0
  });
  const pdfDoc = await loadingTask.promise;
  const OPS = pdfjs.OPS;
  const classifications = [];
  try {
    const total = Math.min(pdfDoc.numPages, pages.length);
    for (let idx = 0; idx < total; idx++) {
      if (options?.shouldCancel?.()) {
        throw new Error("JOB_CANCELLED");
      }
      const pageMeta = pages[idx];
      const pageNum = pageMeta.pageNumber;
      const page = await pdfDoc.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1 });
      const opList = await page.getOperatorList();
      const ctmStack = [];
      let ctm = [1, 0, 0, 1, 0, 0];
      const embeddedBoxes = [];
      const vectorPrimitives = [];
      for (let i = 0; i < opList.fnArray.length; i++) {
        const fn = opList.fnArray[i];
        const args = opList.argsArray[i];
        if (fn === OPS.save) {
          ctmStack.push([...ctm]);
        } else if (fn === OPS.restore) {
          ctm = ctmStack.pop() || [1, 0, 0, 1, 0, 0];
        } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
          ctm = multiplyMatrices(ctm, args);
        } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject || fn === OPS.paintImageXObjectRepeat) {
          const corners = [
            applyTransform(ctm, 0, 0),
            applyTransform(ctm, 1, 0),
            applyTransform(ctm, 0, 1),
            applyTransform(ctm, 1, 1)
          ];
          const xs = corners.map((c) => c[0]);
          const ys = corners.map((c) => c[1]);
          const box = {
            minX: Math.min(...xs),
            minY: Math.min(...ys),
            maxX: Math.max(...xs),
            maxY: Math.max(...ys),
            sourceKind: "embedded_image"
          };
          if (box.maxX - box.minX >= 36 && box.maxY - box.minY >= 36) {
            embeddedBoxes.push(box);
          }
        } else if (fn === OPS.constructPath && Array.isArray(args)) {
          const minMax = args[2];
          if (minMax && typeof minMax.length === "number" && minMax.length >= 4) {
            const p0 = applyTransform(ctm, minMax[0], minMax[1]);
            const p1 = applyTransform(ctm, minMax[2], minMax[1]);
            const p2 = applyTransform(ctm, minMax[0], minMax[3]);
            const p3 = applyTransform(ctm, minMax[2], minMax[3]);
            const xs = [p0[0], p1[0], p2[0], p3[0]];
            const ys = [p0[1], p1[1], p2[1], p3[1]];
            vectorPrimitives.push({
              minX: Math.min(...xs),
              minY: Math.min(...ys),
              maxX: Math.max(...xs),
              maxY: Math.max(...ys),
              sourceKind: "vector_region"
            });
          }
        }
      }
      const vectorClusters = clusterVectorPrimitives(vectorPrimitives, viewport.width, viewport.height);
      const combinedDetected = [...embeddedBoxes];
      for (const vc of vectorClusters) {
        if (!combinedDetected.some((eb) => boxesOverlapOrClose(eb, vc, 4))) {
          combinedDetected.push(vc);
        }
      }
      const classification = classifyPage({
        pageNumber: pageNum,
        text: pageMeta.text,
        charCount: pageMeta.charCount,
        lines: pageMeta.lines,
        captions: pageMeta.captions,
        embeddedBoxes,
        vectorClusters,
        enableVisualDetection: true
      });
      pageMeta.detectedBoxes = combinedDetected;
      pageMeta.classification = classification;
      classifications.push(classification);
      page.cleanup();
      if (options?.onProgress && (pageNum % 15 === 0 || pageNum === total)) {
        options.onProgress(pageNum, total);
        await new Promise((r) => setImmediate(r));
      }
    }
    return { pages, classifications };
  } finally {
    await pdfDoc.cleanup();
    await loadingTask.destroy();
  }
}

// server/pdfMultimodal.ts
import crypto2 from "crypto";
import path6 from "path";
import { createRequire as createRequire2 } from "module";
import { pathToFileURL as pathToFileURL2 } from "url";
import { createCanvas } from "@napi-rs/canvas";
function encodeCanvas(canvas, format = config.imageOutputFormat) {
  if (format === "jpeg") {
    return canvas.toBuffer("image/jpeg", config.jpegQuality);
  }
  return canvas.toBuffer("image/png");
}
function resizeCanvasIfNeeded(source, maxDimension) {
  const maxSide = Math.max(source.width, source.height);
  if (maxSide <= maxDimension) return source;
  const ratio = maxDimension / maxSide;
  const w = Math.max(1, Math.round(source.width * ratio));
  const h = Math.max(1, Math.round(source.height * ratio));
  const resized = createCanvas(w, h);
  const rctx = resized.getContext("2d");
  rctx.fillStyle = "#ffffff";
  rctx.fillRect(0, 0, w, h);
  rctx.drawImage(source, 0, 0, w, h);
  return resized;
}
function createScaledThumbnail(sourceCanvas, maxWidth = 340) {
  const ratio = Math.min(1, maxWidth / Math.max(1, sourceCanvas.width));
  const w = Math.max(1, Math.round(sourceCanvas.width * ratio));
  const h = Math.max(1, Math.round(sourceCanvas.height * ratio));
  const thumbCanvas = createCanvas(w, h);
  const tctx = thumbCanvas.getContext("2d");
  tctx.fillStyle = "#ffffff";
  tctx.fillRect(0, 0, w, h);
  tctx.drawImage(sourceCanvas, 0, 0, w, h);
  const buf = encodeCanvas(thumbCanvas, "png");
  thumbCanvas.width = 0;
  thumbCanvas.height = 0;
  return buf;
}
function pdfRectToNormalized(box, pageWidth, pageHeight, padPts = 8) {
  const minX = Math.max(0, box.minX - padPts);
  const minY = Math.max(0, box.minY - padPts);
  const maxX = Math.min(pageWidth, box.maxX + padPts);
  const maxY = Math.min(pageHeight, box.maxY + padPts);
  const normX = minX / pageWidth;
  const normY = (pageHeight - maxY) / pageHeight;
  const normW = (maxX - minX) / pageWidth;
  const normH = (maxY - minY) / pageHeight;
  return {
    x: Math.max(0, Math.min(1, Number(normX.toFixed(4)))),
    y: Math.max(0, Math.min(1, Number(normY.toFixed(4)))),
    width: Math.max(0.01, Math.min(1 - Math.max(0, normX), Number(normW.toFixed(4)))),
    height: Math.max(0.01, Math.min(1 - Math.max(0, normY), Number(normH.toFixed(4)))),
    pageWidth,
    pageHeight
  };
}
function cropCanvasRegion(pageCanvas, bbox, maxDimension) {
  const sx = Math.max(0, Math.floor(bbox.x * pageCanvas.width));
  const sy = Math.max(0, Math.floor(bbox.y * pageCanvas.height));
  const sw = Math.max(16, Math.min(pageCanvas.width - sx, Math.ceil(bbox.width * pageCanvas.width)));
  const sh = Math.max(16, Math.min(pageCanvas.height - sy, Math.ceil(bbox.height * pageCanvas.height)));
  const cropCanvas = createCanvas(sw, sh);
  const cctx = cropCanvas.getContext("2d");
  cctx.fillStyle = "#ffffff";
  cctx.fillRect(0, 0, sw, sh);
  cctx.drawImage(pageCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
  const finalCanvas = resizeCanvasIfNeeded(cropCanvas, maxDimension);
  const buffer = finalCanvas.toBuffer("image/png");
  const thumbBuffer = createScaledThumbnail(finalCanvas, 340);
  const width = finalCanvas.width;
  const height = finalCanvas.height;
  if (finalCanvas !== cropCanvas) {
    finalCanvas.width = 0;
    finalCanvas.height = 0;
  }
  cropCanvas.width = 0;
  cropCanvas.height = 0;
  return { buffer, thumbBuffer, width, height };
}
function findNearestCaption(bbox, pageInfo) {
  if (!pageInfo.captions || pageInfo.captions.length === 0) return {};
  const regionCenterX = bbox.x + bbox.width / 2;
  const regionBottom = bbox.y + bbox.height;
  const regionTop = bbox.y;
  let best = null;
  let bestDist = Infinity;
  for (const cap of pageInfo.captions) {
    const capCenterX = cap.bbox.x + cap.bbox.width / 2;
    const verticalDist = Math.min(
      Math.abs(cap.bbox.y - regionBottom),
      Math.abs(regionTop - (cap.bbox.y + cap.bbox.height))
    );
    const horizontalPenalty = Math.abs(capCenterX - regionCenterX) * 0.4;
    const score = verticalDist + horizontalPenalty;
    if (score < 0.25 && score < bestDist) {
      bestDist = score;
      best = cap;
    }
  }
  if (!best) return {};
  return {
    figureNumber: `${best.kind === "table" ? "Table" : "Figure"} ${best.number}`,
    figureTitle: best.title
  };
}
function countTextInsideBox(page, bbox) {
  let chars = 0;
  for (const line of page.lines) {
    const cx = line.bbox.x + line.bbox.width / 2;
    const cy = line.bbox.y + line.bbox.height / 2;
    if (cx >= bbox.x - 0.02 && cx <= bbox.x + bbox.width + 0.02 && cy >= bbox.y - 0.02 && cy <= bbox.y + bbox.height + 0.02) {
      chars += line.text.replace(/\s+/g, "").length;
    }
  }
  return chars;
}
async function extractMultimodalPageAssets(pdfBuffer, docId, extractedPages, options) {
  const classifications = options?.classifications || extractedPages.map((p) => p.classification).filter((c) => Boolean(c));
  const targetPages = classifications.length > 0 ? classifications.filter((c) => c.needsRender) : extractedPages.map((p) => ({
    pageNumber: p.pageNumber,
    classification: p.charCount < 40 ? "scanned_page" : "engineering_diagram",
    needsRender: true,
    needsOcr: p.charCount < 40,
    needsVision: true,
    embeddedImageCount: 0,
    vectorClusterCount: p.detectedBoxes?.length ?? 0,
    hasFigureCaption: p.captions.length > 0,
    hasTableCaption: false,
    textCharCount: p.charCount,
    reason: "Fallback visual check"
  }));
  const renderedPages = [];
  const visualRegions = [];
  const seenHashes = /* @__PURE__ */ new Set();
  if (targetPages.length === 0) {
    return { renderedPages, visualRegions };
  }
  const previewDpi = options?.previewRenderDpi ?? config.previewRenderDpi;
  const highResDpi = options?.highResRenderDpi ?? config.highResRenderDpi;
  const maxDim = options?.maxImageDimension ?? config.maxImageDimension;
  const alreadyRenderedSet = new Set(options?.alreadyRenderedPages || []);
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const require2 = createRequire2(import.meta.url);
  const pdfjsPkgDir = path6.dirname(require2.resolve("pdfjs-dist/package.json"));
  const fontsUrl = pathToFileURL2(path6.join(pdfjsPkgDir, "standard_fonts")).href;
  const standardFontDataUrl = fontsUrl.endsWith("/") ? fontsUrl : `${fontsUrl}/`;
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBuffer),
    useSystemFonts: true,
    standardFontDataUrl,
    verbosity: 0
  });
  const pdfDoc = await loadingTask.promise;
  try {
    for (let idx = 0; idx < targetPages.length; idx++) {
      if (options?.shouldCancel?.()) {
        throw new Error("JOB_CANCELLED");
      }
      const cls = targetPages[idx];
      const pageNum = cls.pageNumber;
      const pageMeta = extractedPages.find((p) => p.pageNumber === pageNum);
      if (!pageMeta) continue;
      const pageImageFileName = `page-${pageNum}.png`;
      const pageThumbFileName = `page-${pageNum}-thumb.png`;
      if (alreadyRenderedSet.has(pageNum) && storage.assetExists(docId, pageImageFileName) && storage.assetExists(docId, pageThumbFileName)) {
        if (options?.onPageRendered) {
          options.onPageRendered(pageNum, idx + 1, targetPages.length);
        }
        continue;
      }
      const useHighRes = cls.classification === "scanned_page" || cls.classification === "mixed_visual" || cls.vectorClusterCount >= 2;
      const dpi = useHighRes ? highResDpi : previewDpi;
      const scale = Math.max(1, Math.min(3.5, dpi / 72));
      const page = await pdfDoc.getPage(pageNum);
      const baseVp = page.getViewport({ scale: 1 });
      const renderVp = page.getViewport({ scale });
      const rawCanvas = createCanvas(Math.ceil(renderVp.width), Math.ceil(renderVp.height));
      const pageCtx = rawCanvas.getContext("2d");
      pageCtx.fillStyle = "#ffffff";
      pageCtx.fillRect(0, 0, rawCanvas.width, rawCanvas.height);
      await page.render({
        canvasContext: pageCtx,
        viewport: renderVp,
        canvas: rawCanvas
      }).promise;
      const pageCanvas = resizeCanvasIfNeeded(rawCanvas, maxDim);
      const pageImageBuffer = pageCanvas.toBuffer("image/png");
      const pageThumbBuffer = createScaledThumbnail(pageCanvas, 340);
      storage.saveAssetBuffer(docId, pageImageFileName, pageImageBuffer);
      storage.saveAssetBuffer(docId, pageThumbFileName, pageThumbBuffer);
      renderedPages.push({
        pageNumber: pageNum,
        pageWidth: baseVp.width,
        pageHeight: baseVp.height,
        renderWidth: pageCanvas.width,
        renderHeight: pageCanvas.height,
        pageImageFileName,
        pageThumbFileName
      });
      const boxes = pageMeta.detectedBoxes || [];
      if (boxes.length === 0) {
        const pageHash = crypto2.createHash("sha256").update(pageImageBuffer).digest("hex");
        if (!seenHashes.has(pageHash)) {
          seenHashes.add(pageHash);
          const assetId = `${docId}-p${pageNum}-full`;
          const fullBbox = {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
            pageWidth: baseVp.width,
            pageHeight: baseVp.height
          };
          const cap = pageMeta.captions[0];
          visualRegions.push({
            id: assetId,
            pageNumber: pageNum,
            sourceKind: "full_page",
            bbox: fullBbox,
            imageWidth: pageCanvas.width,
            imageHeight: pageCanvas.height,
            sha256: pageHash,
            fileName: pageImageFileName,
            thumbFileName: pageThumbFileName,
            figureNumber: cap ? `${cap.kind === "table" ? "Table" : "Figure"} ${cap.number}` : void 0,
            figureTitle: cap?.title,
            associatedText: pageMeta.text.slice(0, 1200),
            needsOcr: cls.needsOcr,
            needsVision: cls.needsVision
          });
        }
      } else {
        let regionIdx = 0;
        for (const box of boxes) {
          const bbox = pdfRectToNormalized(box, baseVp.width, baseVp.height, 8);
          const cropped = cropCanvasRegion(pageCanvas, bbox, maxDim);
          const sha256 = crypto2.createHash("sha256").update(cropped.buffer).digest("hex");
          if (seenHashes.has(sha256)) continue;
          seenHashes.add(sha256);
          regionIdx += 1;
          const assetId = `${docId}-p${pageNum}-v${regionIdx}`;
          const fileName = `${assetId}.png`;
          const thumbFileName = `${assetId}-thumb.png`;
          storage.saveAssetBuffer(docId, fileName, cropped.buffer);
          storage.saveAssetBuffer(docId, thumbFileName, cropped.thumbBuffer);
          const caption = findNearestCaption(bbox, pageMeta);
          const insideChars = countTextInsideBox(pageMeta, bbox);
          const needsOcr = box.sourceKind === "embedded_image" || insideChars < 20;
          visualRegions.push({
            id: assetId,
            pageNumber: pageNum,
            sourceKind: box.sourceKind,
            bbox,
            imageWidth: cropped.width,
            imageHeight: cropped.height,
            sha256,
            fileName,
            thumbFileName,
            figureNumber: caption.figureNumber,
            figureTitle: caption.figureTitle,
            associatedText: pageMeta.text.slice(0, 1200),
            needsOcr,
            needsVision: cls.needsVision
          });
        }
      }
      if (pageCanvas !== rawCanvas) {
        pageCanvas.width = 0;
        pageCanvas.height = 0;
      }
      rawCanvas.width = 0;
      rawCanvas.height = 0;
      page.cleanup();
      if (options?.onPageRendered) {
        options.onPageRendered(pageNum, idx + 1, targetPages.length);
      }
      await new Promise((r) => setImmediate(r));
    }
  } finally {
    await pdfDoc.cleanup();
    await loadingTask.destroy();
  }
  return { renderedPages, visualRegions };
}
async function renderSinglePageThumbnailOnDemand(pdfBuffer, docId, pageNumber) {
  const thumbFileName = `page-${pageNumber}-thumb.png`;
  const cached = storage.readAssetBuffer(docId, thumbFileName);
  if (cached) return cached;
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const require2 = createRequire2(import.meta.url);
  const pdfjsPkgDir = path6.dirname(require2.resolve("pdfjs-dist/package.json"));
  const fontsUrl = pathToFileURL2(path6.join(pdfjsPkgDir, "standard_fonts")).href;
  const standardFontDataUrl = fontsUrl.endsWith("/") ? fontsUrl : `${fontsUrl}/`;
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBuffer),
    useSystemFonts: true,
    standardFontDataUrl,
    verbosity: 0
  });
  const pdfDoc = await loadingTask.promise;
  try {
    if (pageNumber < 1 || pageNumber > pdfDoc.numPages) return null;
    const page = await pdfDoc.getPage(pageNumber);
    const scale = Math.max(0.8, config.initialInspectDpi / 72);
    const vp = page.getViewport({ scale });
    const canvas = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({
      canvasContext: ctx,
      viewport: vp,
      canvas
    }).promise;
    const thumbBuf = createScaledThumbnail(canvas, 340);
    storage.saveAssetBuffer(docId, thumbFileName, thumbBuf);
    canvas.width = 0;
    canvas.height = 0;
    page.cleanup();
    return thumbBuf;
  } finally {
    await pdfDoc.cleanup();
    await loadingTask.destroy();
  }
}

// server/qdrant.ts
import { QdrantClient } from "@qdrant/js-client-rest";
var QdrantVectorStore = class {
  constructor() {
    this.client = null;
    this.verifiedDimension = null;
  }
  getClient() {
    if (!this.client) {
      this.client = new QdrantClient({
        url: config.qdrantUrl,
        apiKey: config.qdrantApiKey,
        checkCompatibility: false
      });
    }
    return this.client;
  }
  async ensureCollection(vectorDim) {
    if (this.verifiedDimension === vectorDim) return;
    const client = this.getClient();
    const collectionsResp = await client.getCollections();
    const exists = collectionsResp.collections.some((c) => c.name === config.qdrantCollection);
    if (!exists) {
      await client.createCollection(config.qdrantCollection, {
        vectors: {
          size: vectorDim,
          distance: "Cosine"
        }
      });
      try {
        await client.createPayloadIndex(config.qdrantCollection, {
          field_name: "docId",
          field_schema: "keyword",
          wait: true
        });
        await client.createPayloadIndex(config.qdrantCollection, {
          field_name: "pageNumber",
          field_schema: "integer",
          wait: true
        });
        await client.createPayloadIndex(config.qdrantCollection, {
          field_name: "contentType",
          field_schema: "keyword",
          wait: true
        });
      } catch (indexErr) {
        console.warn("[Qdrant] Optional payload index creation warning:", indexErr);
      }
      this.verifiedDimension = vectorDim;
      console.log(
        `[Qdrant] Created collection "${config.qdrantCollection}" (size=${vectorDim}, distance=Cosine)`
      );
      return;
    }
    const info = await client.getCollection(config.qdrantCollection);
    const vectorsConfig = info.config?.params?.vectors;
    let existingSize;
    if (vectorsConfig && typeof vectorsConfig === "object" && "size" in vectorsConfig) {
      existingSize = Number(vectorsConfig.size);
    }
    if (existingSize && existingSize !== vectorDim) {
      throw new Error(
        `Qdrant collection "${config.qdrantCollection}" has vector size ${existingSize}, which does not match configured embedding dimension ${vectorDim}. Update GEMINI_EMBEDDING_DIM or QDRANT_COLLECTION.`
      );
    }
    this.verifiedDimension = vectorDim;
  }
  async upsertDocumentChunks(chunks, vectors, embeddingMeta, options) {
    if (chunks.length !== vectors.length) {
      throw new Error(`Chunk count (${chunks.length}) does not match vector count (${vectors.length}).`);
    }
    if (chunks.length === 0) return 0;
    await this.ensureCollection(embeddingMeta.dimensions);
    const client = this.getClient();
    const docId = chunks[0].docId;
    if (options?.replaceExisting) {
      await this.deleteByDocId(docId);
    }
    const skipSet = options?.skipChunkIds;
    const toUpsert = [];
    for (let i = 0; i < chunks.length; i++) {
      if (skipSet && skipSet.has(chunks[i].id)) continue;
      toUpsert.push({ chunk: chunks[i], vector: vectors[i] });
    }
    let storedTotal = chunks.length - toUpsert.length;
    const batchSize = 64;
    for (let i = 0; i < toUpsert.length; i += batchSize) {
      const slice = toUpsert.slice(i, i + batchSize);
      const points = slice.map(({ chunk, vector }) => ({
        id: chunkIdToUuid(chunk.id),
        vector,
        payload: {
          chunkId: chunk.id,
          docId: chunk.docId,
          docName: chunk.docName,
          pageNumber: chunk.pageNumber,
          pageEnd: chunk.pageEnd,
          chunkIndex: chunk.chunkIndex,
          contentType: chunk.contentType,
          text: chunk.text,
          tokenCount: chunk.tokenCount,
          imageId: chunk.imageId || null,
          figureNumber: chunk.figureNumber || null,
          figureTitle: chunk.figureTitle || null,
          bbox: chunk.bbox || null,
          assetUrl: chunk.assetUrl || null,
          thumbUrl: chunk.thumbUrl || null,
          ocrConfidence: chunk.ocrConfidence ?? null,
          embeddingModel: embeddingMeta.model,
          embeddingDimensions: embeddingMeta.dimensions
        }
      }));
      await client.upsert(config.qdrantCollection, {
        wait: true,
        points
      });
      storedTotal += slice.length;
      options?.onBatchStored?.(
        slice.map((s) => s.chunk.id),
        storedTotal
      );
    }
    return storedTotal;
  }
  async searchSimilar(queryVector, options = {}) {
    const limit = options.limit ?? config.vectorTopK;
    await this.ensureCollection(queryVector.length);
    const client = this.getClient();
    const mustFilters = [];
    if (options.docIds && options.docIds.length > 0) {
      mustFilters.push({ key: "docId", match: { any: options.docIds } });
    }
    if (options.contentTypes && options.contentTypes.length > 0) {
      mustFilters.push({ key: "contentType", match: { any: options.contentTypes } });
    }
    const filter = mustFilters.length > 0 ? { must: mustFilters } : void 0;
    const response = await client.query(config.qdrantCollection, {
      query: queryVector,
      limit,
      with_payload: true,
      filter
    });
    const points = response.points || [];
    return points.map((hit, idx) => {
      const payload = hit.payload || {};
      return {
        chunkId: String(payload.chunkId || hit.id),
        docId: String(payload.docId || ""),
        docName: String(payload.docName || ""),
        pageNumber: Number(payload.pageNumber || 1),
        pageEnd: Number(payload.pageEnd || payload.pageNumber || 1),
        contentType: payload.contentType || "text",
        text: String(payload.text || ""),
        score: Number((hit.score ?? 0).toFixed(6)),
        rank: idx + 1,
        imageId: payload.imageId ? String(payload.imageId) : void 0,
        figureNumber: payload.figureNumber ? String(payload.figureNumber) : void 0,
        bbox: payload.bbox || void 0,
        assetUrl: payload.assetUrl ? String(payload.assetUrl) : void 0,
        thumbUrl: payload.thumbUrl ? String(payload.thumbUrl) : void 0
      };
    });
  }
  async deleteByDocId(docId) {
    const client = this.getClient();
    try {
      const collections = await client.getCollections();
      const exists = collections.collections.some((c) => c.name === config.qdrantCollection);
      if (!exists) return;
      await client.delete(config.qdrantCollection, {
        wait: true,
        filter: {
          must: [
            {
              key: "docId",
              match: { value: docId }
            }
          ]
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to delete vectors for document "${docId}" from Qdrant: ${msg}`);
    }
  }
  async countByDocId(docId) {
    const client = this.getClient();
    const collections = await client.getCollections();
    const exists = collections.collections.some((c) => c.name === config.qdrantCollection);
    if (!exists) return 0;
    const countResp = await client.count(config.qdrantCollection, {
      exact: true,
      filter: {
        must: [
          {
            key: "docId",
            match: { value: docId }
          }
        ]
      }
    });
    return countResp.count;
  }
  async getStatus() {
    const client = this.getClient();
    try {
      const collections = await client.getCollections();
      const exists = collections.collections.some((c) => c.name === config.qdrantCollection);
      if (!exists) {
        return {
          connected: true,
          url: config.qdrantUrl,
          collection: config.qdrantCollection,
          collectionExists: false,
          pointsCount: 0
        };
      }
      const info = await client.getCollection(config.qdrantCollection);
      const vectorsConfig = info.config?.params?.vectors;
      let vectorDimensions;
      let distance;
      if (vectorsConfig && typeof vectorsConfig === "object" && "size" in vectorsConfig) {
        vectorDimensions = Number(vectorsConfig.size);
        distance = String(vectorsConfig.distance || "Cosine");
      }
      return {
        connected: true,
        url: config.qdrantUrl,
        collection: config.qdrantCollection,
        collectionExists: true,
        pointsCount: info.points_count ?? 0,
        vectorDimensions,
        distance
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        connected: false,
        url: config.qdrantUrl,
        collection: config.qdrantCollection,
        collectionExists: false,
        pointsCount: 0,
        error: msg
      };
    }
  }
};
var qdrantStore = new QdrantVectorStore();

// server/vision.ts
import { Type } from "@google/genai";
function normalizeContentType(raw) {
  const val = (raw || "").toLowerCase();
  if (val === "graph" || val === "chart") return "graph";
  if (val === "table") return "table";
  if (val === "image" || val === "photo") return "image";
  return "diagram";
}
function isRetryableVisionError(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return /429|rate|quota|503|502|500|timeout|aborted|ECONNRESET|ETIMEDOUT/i.test(msg);
}
async function sleep2(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function analyzeVisualAssetWithGemini(params) {
  const { docId, docName, region, ocrText, ocrConfidence, ocrLowConfidence } = params;
  const visionEnabled = params.enableVision ?? config.enableVisionAnalysis;
  const maxRetries = params.retryAttempts ?? config.embeddingMaxRetries;
  const baseAsset = {
    id: region.id,
    docId,
    docName,
    pageNumber: region.pageNumber,
    contentType: "diagram",
    sourceKind: region.sourceKind,
    figureNumber: region.figureNumber,
    figureTitle: region.figureTitle,
    diagramType: region.sourceKind === "full_page" ? "Engineering Document Page" : "Engineering Visual / Diagram",
    mainComponents: [],
    labelsAndAnnotations: [],
    connectionsAndRelationships: [],
    numericalValues: [],
    technicalExplanation: "",
    visualDescription: "",
    associatedText: region.associatedText,
    ocrText,
    ocrConfidence,
    ocrLowConfidence,
    bbox: region.bbox,
    imageWidth: region.imageWidth,
    imageHeight: region.imageHeight,
    sha256: region.sha256,
    fileName: region.fileName,
    thumbFileName: region.thumbFileName,
    visionAnalyzed: false
  };
  const existingSameHash = storage.getVisualAssets().find((a) => a.sha256 === region.sha256 && a.visionAnalyzed);
  if (existingSameHash) {
    return {
      ...baseAsset,
      contentType: existingSameHash.contentType,
      figureNumber: region.figureNumber || existingSameHash.figureNumber,
      figureTitle: region.figureTitle || existingSameHash.figureTitle,
      diagramType: existingSameHash.diagramType,
      mainComponents: existingSameHash.mainComponents,
      labelsAndAnnotations: existingSameHash.labelsAndAnnotations,
      connectionsAndRelationships: existingSameHash.connectionsAndRelationships,
      directionOfFlow: existingSameHash.directionOfFlow,
      inputOutput: existingSameHash.inputOutput,
      numericalValues: existingSameHash.numericalValues,
      engineeringProcesses: existingSameHash.engineeringProcesses,
      technicalExplanation: existingSameHash.technicalExplanation,
      visualDescription: existingSameHash.visualDescription,
      visionAnalyzed: true,
      visionUncertainty: existingSameHash.visionUncertainty
    };
  }
  if (!visionEnabled || !region.needsVision) {
    return {
      ...baseAsset,
      visualDescription: ocrText ? `Visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ""}. OCR text: ${ocrText}` : `Visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ""}.`,
      visionError: !visionEnabled ? "Gemini Vision analysis disabled by pipeline configuration." : void 0
    };
  }
  if (!config.geminiApiKey) {
    return {
      ...baseAsset,
      visualDescription: ocrText ? `Visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ""}. OCR text: ${ocrText}` : `Extracted visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ""}.`,
      visionError: "GEMINI_API_KEY is not configured; Vision analysis could not run."
    };
  }
  const imageBuffer = region.imageBuffer || storage.readAssetBuffer(docId, region.fileName);
  if (!imageBuffer) {
    return {
      ...baseAsset,
      visionError: `Image asset "${region.fileName}" missing on disk.`
    };
  }
  const ai = getGeminiClient();
  const prompt = `Analyze this engineering image/diagram extracted from "${docName}" on PDF Page ${region.pageNumber}.

Detected caption context: ${region.figureNumber || "None detected"} ${region.figureTitle || ""}
OCR text detected inside image (confidence ${ocrConfidence}%): ${ocrText || "None"}
Surrounding page text snippet: ${region.associatedText.slice(0, 700) || "None"}

STRICT INSTRUCTIONS:
1. Describe ONLY what is actually visible in the image and supported by the extracted text.
2. NEVER invent unreadable labels, component names, figure numbers, or numerical values.
3. If any text, axis ticks, or labels in the image are blurry, small, or ambiguous, explicitly note that in "uncertaintyNotes".
4. Identify diagram type (e.g., Shell and Tube Heat Exchanger, Electrical Circuit Diagram, Engineering Flowchart, Block Diagram, Stress-Strain Graph, Engineering Table, Technical Drawing).
5. Extract visible components, connections/relationships, flow directions, inputs/outputs, and readable numerical values.`;
  const candidates = [
    config.geminiVisionModel,
    ...config.geminiFallbackModels.filter((m) => m !== config.geminiVisionModel)
  ];
  let lastErr;
  for (const model of candidates) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), config.visionTimeoutMs);
      try {
        const response = await ai.models.generateContent({
          model,
          contents: [
            {
              role: "user",
              parts: [
                {
                  inlineData: {
                    mimeType: "image/png",
                    data: imageBuffer.toString("base64")
                  }
                },
                { text: prompt }
              ]
            }
          ],
          config: {
            abortSignal: controller.signal,
            temperature: 0.1,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                figureNumber: { type: Type.STRING },
                figureTitle: { type: Type.STRING },
                diagramType: { type: Type.STRING },
                contentType: { type: Type.STRING },
                mainComponents: { type: Type.ARRAY, items: { type: Type.STRING } },
                labelsAndAnnotations: { type: Type.ARRAY, items: { type: Type.STRING } },
                connectionsAndRelationships: { type: Type.ARRAY, items: { type: Type.STRING } },
                directionOfFlow: { type: Type.STRING },
                inputOutput: { type: Type.STRING },
                numericalValues: { type: Type.ARRAY, items: { type: Type.STRING } },
                engineeringProcesses: { type: Type.STRING },
                technicalExplanation: { type: Type.STRING },
                visualDescription: { type: Type.STRING },
                uncertaintyNotes: { type: Type.STRING }
              },
              required: [
                "diagramType",
                "contentType",
                "mainComponents",
                "labelsAndAnnotations",
                "connectionsAndRelationships",
                "numericalValues",
                "technicalExplanation",
                "visualDescription"
              ]
            }
          }
        });
        clearTimeout(timeoutHandle);
        const parsed = JSON.parse(response.text || "{}");
        return {
          ...baseAsset,
          contentType: normalizeContentType(parsed.contentType),
          figureNumber: parsed.figureNumber?.trim() || region.figureNumber,
          figureTitle: parsed.figureTitle?.trim() || region.figureTitle,
          diagramType: parsed.diagramType || baseAsset.diagramType,
          mainComponents: Array.isArray(parsed.mainComponents) ? parsed.mainComponents : [],
          labelsAndAnnotations: Array.isArray(parsed.labelsAndAnnotations) ? parsed.labelsAndAnnotations : [],
          connectionsAndRelationships: Array.isArray(parsed.connectionsAndRelationships) ? parsed.connectionsAndRelationships : [],
          directionOfFlow: parsed.directionOfFlow || void 0,
          inputOutput: parsed.inputOutput || void 0,
          numericalValues: Array.isArray(parsed.numericalValues) ? parsed.numericalValues : [],
          engineeringProcesses: parsed.engineeringProcesses || void 0,
          technicalExplanation: parsed.technicalExplanation || "",
          visualDescription: parsed.visualDescription || parsed.technicalExplanation || "",
          visionAnalyzed: true,
          visionUncertainty: parsed.uncertaintyNotes || void 0
        };
      } catch (err) {
        clearTimeout(timeoutHandle);
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        const isModelNotFound = /404|not found|unsupported|does not exist|invalid model/i.test(msg);
        if (isModelNotFound) break;
        if (attempt < maxRetries && isRetryableVisionError(err)) {
          const backoff = Math.min(8e3, 500 * Math.pow(2, attempt) + Math.floor(Math.random() * 250));
          await sleep2(backoff);
          continue;
        }
        break;
      }
    }
  }
  const errMsg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  return {
    ...baseAsset,
    visualDescription: ocrText ? `Visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ""}. OCR text: ${ocrText}` : `Extracted visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ""}.`,
    visionAnalyzed: false,
    visionError: errMsg
  };
}

// server/indexer.ts
function resolvePipelineConfig(overrides) {
  const clampInt = (val, min, max, fallback) => {
    const n = typeof val === "number" ? val : Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  const modeRaw = overrides?.processingMode;
  const processingMode = modeRaw === "fast" || modeRaw === "balanced" || modeRaw === "complete" ? modeRaw : config.defaultProcessingMode;
  const modeVisionCap = processingMode === "fast" ? 20 : processingMode === "balanced" ? 40 : config.maxVisionAssetsPerDoc;
  return {
    processingMode,
    enableTextExtraction: typeof overrides?.enableTextExtraction === "boolean" ? overrides.enableTextExtraction : config.enableTextExtraction,
    enableVisualDetection: typeof overrides?.enableVisualDetection === "boolean" ? overrides.enableVisualDetection : config.enableVisualDetection,
    enableOcr: typeof overrides?.enableOcr === "boolean" ? overrides.enableOcr : config.enableOcr,
    enableVisionAnalysis: typeof overrides?.enableVisionAnalysis === "boolean" ? overrides.enableVisionAnalysis : config.enableVisionAnalysis,
    previewRenderDpi: clampInt(overrides?.previewRenderDpi, 72, 220, config.previewRenderDpi),
    highResRenderDpi: clampInt(overrides?.highResRenderDpi, 120, 300, config.highResRenderDpi),
    maxImageDimension: clampInt(overrides?.maxImageDimension, 640, 2400, config.maxImageDimension),
    visionConcurrency: clampInt(overrides?.visionConcurrency, 1, 4, config.visionConcurrency),
    maxVisionAssetsPerDoc: clampInt(overrides?.maxVisionAssetsPerDoc, 0, 500, modeVisionCap),
    chunkSizeTokens: clampInt(overrides?.chunkSizeTokens, 200, 2e3, config.chunkSizeTokens),
    chunkOverlapTokens: clampInt(overrides?.chunkOverlapTokens, 0, 500, config.chunkOverlapTokens),
    embeddingBatchSize: clampInt(overrides?.embeddingBatchSize, 1, 64, config.embeddingBatchSize),
    embeddingConcurrency: clampInt(
      overrides?.embeddingConcurrency,
      1,
      4,
      config.embeddingConcurrency
    ),
    retryAttempts: clampInt(overrides?.retryAttempts, 0, 6, config.embeddingMaxRetries),
    maxConcurrentJobs: clampInt(overrides?.maxConcurrentJobs, 1, 4, config.maxConcurrentJobs)
  };
}
var STAGE_LABELS = {
  uploaded: "PDF uploaded",
  extracting_text: "Extracting PDF text",
  chunking_content: "Chunking text",
  indexing_bm25: "Building BM25 index",
  generating_embeddings: "Generating embeddings",
  indexing_qdrant: "Inserting Qdrant vectors",
  text_indexed: "Text indexed (searchable)",
  detecting_visual_content: "Detecting visual pages",
  extracting_images: "Extracting diagrams & images",
  running_ocr: "Running selective OCR",
  analyzing_diagrams: "Analyzing diagrams with Gemini",
  indexing_visual_chunks: "Indexing visual & OCR chunks",
  final_verification: "Final verification",
  completed: "Multimodal complete",
  cancelled: "Paused / Cancelled",
  failed: "Failed"
};
function extractErrorCode(err) {
  if (!err || typeof err !== "object") return void 0;
  const e = err;
  if (typeof e.code === "string" || typeof e.code === "number") return String(e.code);
  if (typeof e.status === "number") return `HTTP_${e.status}`;
  const msg = e.message ? String(e.message) : "";
  const httpMatch = msg.match(/\b(400|401|403|404|429|500|502|503)\b/);
  return httpMatch ? `HTTP_${httpMatch[1]}` : void 0;
}
function buildStageError(stage, err, extra) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    stage,
    message,
    code: extractErrorCode(err),
    pageNumber: extra?.pageNumber,
    itemId: extra?.itemId,
    retryable: extra?.retryable ?? true,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  };
}
function computeEtaMs(elapsedMs, progressPct) {
  if (elapsedMs < 1500 || progressPct < 8 || progressPct >= 100) return null;
  const totalEstimated = elapsedMs / progressPct * 100;
  return Math.max(0, Math.round(totalEstimated - elapsedMs));
}
function makePlaceholderAsset(region, docId, docName, ocr, visionError) {
  return {
    id: region.id,
    docId,
    docName,
    pageNumber: region.pageNumber,
    contentType: "diagram",
    sourceKind: region.sourceKind,
    figureNumber: region.figureNumber,
    figureTitle: region.figureTitle,
    diagramType: region.sourceKind === "full_page" ? "Engineering Document Page" : "Engineering Visual / Diagram",
    mainComponents: [],
    labelsAndAnnotations: [],
    connectionsAndRelationships: [],
    numericalValues: [],
    technicalExplanation: "",
    visualDescription: ocr?.text ? `Visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ""}. OCR text: ${ocr.text}` : `Extracted visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ""}.`,
    associatedText: region.associatedText,
    ocrText: ocr?.text || "",
    ocrConfidence: ocr?.confidence || 0,
    ocrLowConfidence: ocr?.lowConfidence || false,
    bbox: region.bbox,
    imageWidth: region.imageWidth,
    imageHeight: region.imageHeight,
    sha256: region.sha256,
    fileName: region.fileName,
    thumbFileName: region.thumbFileName,
    visionAnalyzed: false,
    visionError
  };
}
function computeStageStatuses(cp, pCfg, currentStage) {
  const errs = cp.stageErrors || {};
  const failedVisionCount = Object.keys(cp.visionFailed || {}).length;
  return {
    pdfUploaded: "completed",
    textExtracted: cp.extractionDone ? "completed" : errs.textExtracted ? "failed" : currentStage === "extracting_text" ? "in_progress" : "pending",
    bm25Indexed: cp.textBm25Done ? "completed" : errs.bm25Indexed ? "failed" : currentStage === "indexing_bm25" ? "in_progress" : "pending",
    embeddingsGenerated: cp.textEmbeddingsDone ? "completed" : errs.embeddingsGenerated ? "failed" : !config.geminiApiKey ? "skipped" : currentStage === "generating_embeddings" ? "in_progress" : "pending",
    qdrantIndexed: cp.textQdrantDone ? "completed" : errs.qdrantIndexed ? "failed" : !config.geminiApiKey ? "skipped" : currentStage === "indexing_qdrant" ? "in_progress" : "pending",
    visualsExtracted: !pCfg.enableVisualDetection ? "skipped" : cp.extractedRegionsDone ? "completed" : errs.visualsExtracted ? "failed" : currentStage === "detecting_visual_content" || currentStage === "extracting_images" ? "in_progress" : "pending",
    ocrCompleted: !pCfg.enableVisualDetection || !pCfg.enableOcr ? "skipped" : cp.ocrStageDone ? "completed" : errs.ocrCompleted ? "failed" : currentStage === "running_ocr" ? "in_progress" : "pending",
    visionAnalyzed: !pCfg.enableVisualDetection || !pCfg.enableVisionAnalysis || !config.geminiApiKey ? "skipped" : failedVisionCount > 0 && currentStage !== "analyzing_diagrams" ? "failed" : errs.visionAnalyzed ? "failed" : cp.visionStageDone ? "completed" : currentStage === "analyzing_diagrams" ? "in_progress" : "pending",
    multimodalCompleted: !pCfg.enableVisualDetection || !config.geminiApiKey ? "skipped" : cp.multimodalComplete ? "completed" : errs.multimodalCompleted ? "failed" : currentStage === "indexing_visual_chunks" || currentStage === "final_verification" ? "in_progress" : "pending"
  };
}
function computePipelineStatus(status, cp, pCfg) {
  if (status === "failed" && !cp.textBm25Done && !cp.textQdrantDone) {
    return "FAILED";
  }
  if (cp.multimodalComplete || status === "indexed" && (!pCfg.enableVisualDetection || cp.visionStageDone)) {
    return "MULTIMODAL_COMPLETE";
  }
  if (cp.textEmbeddingsDone && cp.textQdrantDone) {
    return pCfg.enableVisualDetection ? "VISION_PENDING" : "EMBEDDINGS_COMPLETE";
  }
  if (cp.textEmbeddingsDone && !cp.textQdrantDone) {
    return "EMBEDDINGS_COMPLETE";
  }
  if (cp.textBm25Done && !config.geminiApiKey) {
    return "TEXT_INDEXED";
  }
  if (cp.textBm25Done) {
    return "EMBEDDINGS_PENDING";
  }
  if (cp.extractionDone) {
    return "TEXT_INDEXED";
  }
  return "FAILED";
}
async function processAndIndexDocument(docId, pdfBuffer, options) {
  const existing = storage.getDocumentById(docId);
  if (!existing) {
    throw new Error(`Document "${docId}" not found.`);
  }
  const jobId = options?.jobId || existing.jobId || `job-${Date.now()}`;
  const mode = options?.mode || "resume";
  const pCfg = resolvePipelineConfig({
    processingMode: existing.processingMode,
    ...options?.pipelineConfig
  });
  const startMs = Date.now();
  if (mode === "full") {
    storage.deleteCheckpointDir(docId);
  }
  let cp = storage.loadCheckpoint(docId) || {
    docId,
    jobId,
    updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    pipelineConfig: pCfg,
    extractionDone: false,
    pageCount: existing.pageCount || 0,
    isScannedPdf: false,
    textChunkingDone: false,
    textBm25Done: false,
    textEmbeddingsDone: false,
    textQdrantDone: false,
    classificationDone: false,
    classifications: [],
    renderedPages: [],
    extractedRegionsDone: false,
    ocrDone: {},
    visionDone: {},
    visionFailed: {},
    multimodalChunkingDone: false,
    multimodalBm25Done: false,
    embeddedChunkIds: [],
    embeddingsByChunkId: {},
    qdrantUpsertedChunkIds: [],
    timingsMs: {},
    stageErrors: {}
  };
  cp.jobId = jobId;
  cp.pipelineConfig = pCfg;
  cp.stageErrors = cp.stageErrors || {};
  for (const [vid, asset] of Object.entries(cp.visionDone)) {
    if (!asset.visionAnalyzed) {
      cp.visionFailed[vid] = buildStageError("analyzing_diagrams", asset.visionError || "Previous Vision analysis incomplete", {
        pageNumber: asset.pageNumber,
        itemId: vid
      });
      delete cp.visionDone[vid];
    }
  }
  const resumed = mode !== "full" && (cp.extractionDone || cp.textBm25Done || cp.renderedPages.length > 0 || Object.keys(cp.ocrDone).length > 0 || Object.keys(cp.visionDone).length > 0 || cp.embeddedChunkIds.length > 0);
  if (mode === "retry_failed_pages" || mode === "retry_vision") {
    cp.visionFailed = {};
    cp.visionStageDone = false;
    cp.multimodalChunkingDone = false;
    cp.multimodalBm25Done = false;
    cp.multimodalComplete = false;
    if (cp.stageErrors) {
      delete cp.stageErrors.visionAnalyzed;
      delete cp.stageErrors.multimodalCompleted;
    }
  } else if (mode === "retry_embeddings") {
    cp.textEmbeddingsDone = false;
    cp.textQdrantDone = false;
    if (cp.stageErrors) {
      delete cp.stageErrors.embeddingsGenerated;
      delete cp.stageErrors.qdrantIndexed;
    }
  } else if (mode === "retry_qdrant") {
    cp.textQdrantDone = false;
    if (cp.stageErrors) {
      delete cp.stageErrors.qdrantIndexed;
    }
  }
  let currentStage = "uploaded";
  const metrics = {
    jobId,
    processingMode: pCfg.processingMode,
    stage: "uploaded",
    stageLabel: STAGE_LABELS.uploaded,
    textIndexed: cp.textQdrantDone,
    bm25Indexed: cp.textBm25Done,
    multimodalComplete: false,
    totalPages: cp.pageCount || existing.pageCount || 0,
    processedPages: cp.extractionDone ? cp.pageCount : 0,
    pagesRemaining: cp.extractionDone ? 0 : existing.pageCount || 0,
    visualPagesDetected: cp.classifications.filter((c) => c.needsRender).length,
    pagesRendered: cp.renderedPages.length,
    imagesDetected: 0,
    imagesAnalyzed: Object.keys(cp.visionDone).length,
    failedItemsCount: Object.keys(cp.visionFailed).length,
    ocrPagesCompleted: Object.keys(cp.ocrDone).length,
    ocrSkippedCount: 0,
    chunksGenerated: storage.getChunks([docId]).length,
    bm25IndexedChunks: cp.textBm25Done ? storage.getChunks([docId]).length : 0,
    embeddingsGenerated: cp.embeddedChunkIds.length,
    vectorsStored: cp.qdrantUpsertedChunkIds.length,
    startedAt: new Date(startMs).toISOString(),
    updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    elapsedMs: 0,
    estimatedRemainingMs: null,
    timingsMs: { ...cp.timingsMs },
    resumedFromCheckpoint: resumed
  };
  const syncProgress = (status, stage, progress, statusMessage, extra) => {
    currentStage = stage;
    const now = Date.now();
    const elapsedMs = now - startMs;
    metrics.stage = stage;
    metrics.stageLabel = STAGE_LABELS[stage];
    metrics.elapsedMs = elapsedMs;
    metrics.updatedAt = new Date(now).toISOString();
    metrics.estimatedRemainingMs = computeEtaMs(elapsedMs, progress);
    metrics.timingsMs = { ...cp.timingsMs };
    const updated = storage.updateDocument(docId, {
      jobId,
      processingMode: pCfg.processingMode,
      status,
      pipelineStatus: computePipelineStatus(status, cp, pCfg),
      progress: Math.max(0, Math.min(100, Math.round(progress))),
      statusMessage,
      textIndexed: metrics.textIndexed,
      bm25Indexed: metrics.bm25Indexed,
      stageStatuses: computeStageStatuses(cp, pCfg, stage),
      stageErrors: cp.stageErrors && Object.keys(cp.stageErrors).length > 0 ? { ...cp.stageErrors } : void 0,
      metrics: { ...metrics },
      ...extra
    });
    if (updated && options?.onProgressEvent) {
      options.onProgressEvent(updated);
    }
    return updated;
  };
  const checkCancel = () => {
    if (options?.shouldCancel?.()) {
      throw new Error("JOB_CANCELLED");
    }
  };
  try {
    let extractedPages = cp.extractionDone ? storage.loadExtractedPagesCache(docId) : null;
    if (!extractedPages || !cp.extractionDone) {
      const t0 = Date.now();
      syncProgress(
        "extracting",
        "extracting_text",
        3,
        "Phase 1/2 (Text-First): Extracting text and page metadata...",
        { error: void 0, lastErrorDetails: void 0, ocrRequired: false, multimodalStatus: "pending" }
      );
      const extraction = await extractPdfText(pdfBuffer, {
        skipOperatorScan: true,
        shouldCancel: options?.shouldCancel,
        onProgress: (processed, total) => {
          metrics.totalPages = total;
          metrics.processedPages = processed;
          metrics.pagesRemaining = Math.max(0, total - processed);
          const pct = 3 + processed / Math.max(1, total) * 17;
          syncProgress(
            "extracting",
            "extracting_text",
            pct,
            `Extracting text: page ${processed} / ${total}...`,
            { pageCount: total }
          );
        }
      });
      extractedPages = extraction.pages;
      cp.extractionDone = true;
      cp.pageCount = extraction.pageCount;
      cp.pdfMetadata = extraction.metadata;
      cp.isScannedPdf = extraction.ocrRequired;
      cp.timingsMs.textExtraction = Date.now() - t0;
      storage.saveExtractedPagesCache(docId, extractedPages);
      storage.saveCheckpoint(docId, cp);
    }
    metrics.totalPages = cp.pageCount;
    metrics.processedPages = cp.pageCount;
    metrics.pagesRemaining = 0;
    checkCancel();
    let textChunks = storage.getChunks([docId]).filter((c) => c.contentType === "text" || c.contentType === "table" || c.contentType === "figure_caption");
    if (!cp.textChunkingDone || textChunks.length === 0 && !cp.isScannedPdf) {
      const tChunk = Date.now();
      syncProgress(
        "chunking",
        "chunking_content",
        22,
        `Chunking ${cp.pageCount} pages into overlapping technical segments...`,
        { pageCount: cp.pageCount, pdfMetadata: cp.pdfMetadata, isScannedPdf: cp.isScannedPdf }
      );
      textChunks = pCfg.enableTextExtraction ? chunkExtractedPages(docId, existing.name, extractedPages, {
        chunkSizeTokens: pCfg.chunkSizeTokens,
        chunkOverlapTokens: pCfg.chunkOverlapTokens
      }) : [];
      cp.textChunkingDone = true;
      cp.timingsMs.textChunking = Date.now() - tChunk;
      const existingNonText = storage.getChunks([docId]).filter((c) => c.contentType !== "text" && c.contentType !== "table" && c.contentType !== "figure_caption");
      storage.replaceDocumentChunks(docId, [...textChunks, ...existingNonText]);
      storage.saveCheckpoint(docId, cp);
    }
    metrics.chunksGenerated = storage.getChunks([docId]).length;
    checkCancel();
    if (textChunks.length > 0 && !cp.textBm25Done) {
      const tBm25 = Date.now();
      syncProgress(
        "indexing_bm25",
        "indexing_bm25",
        26,
        `Indexing ${textChunks.length} text chunks into BM25...`,
        { chunkCount: textChunks.length, textChunkCount: textChunks.length }
      );
      bm25Index.indexDocumentChunks(docId, storage.getChunks([docId]));
      cp.textBm25Done = true;
      cp.timingsMs.textBm25 = Date.now() - tBm25;
      storage.saveCheckpoint(docId, cp);
    }
    if (cp.textBm25Done) {
      metrics.bm25Indexed = true;
      metrics.bm25IndexedChunks = storage.getChunks([docId]).length;
      if (cp.stageErrors) {
        delete cp.stageErrors.textExtracted;
        delete cp.stageErrors.bm25Indexed;
      }
      syncProgress(
        "text_indexed",
        "indexing_bm25",
        28,
        `BM25 indexed ${textChunks.length} chunks (text search ready). Checking embeddings & vector store...`,
        {
          bm25Indexed: true,
          chunkCount: textChunks.length,
          textChunkCount: textChunks.length,
          pageCount: cp.pageCount,
          pdfMetadata: cp.pdfMetadata,
          isScannedPdf: cp.isScannedPdf
        }
      );
    }
    if (textChunks.length > 0 && !config.geminiApiKey) {
      if (cp.stageErrors) {
        delete cp.stageErrors.embeddingsGenerated;
        delete cp.stageErrors.qdrantIndexed;
      }
      cp.lastError = void 0;
      storage.saveCheckpoint(docId, cp);
      const totalSec = ((Date.now() - startMs) / 1e3).toFixed(1);
      const readyDoc = syncProgress(
        "text_indexed",
        "completed",
        100,
        `BM25 Indexed & Searchable (${textChunks.length} chunks across ${cp.pageCount} page(s) in ${totalSec}s).`,
        {
          textIndexed: false,
          bm25Indexed: true,
          multimodalStatus: "skipped",
          chunkCount: textChunks.length,
          textChunkCount: textChunks.length,
          pageCount: cp.pageCount,
          pdfMetadata: cp.pdfMetadata,
          isScannedPdf: cp.isScannedPdf,
          error: void 0,
          lastErrorDetails: void 0
        }
      );
      return readyDoc;
    }
    if (textChunks.length > 0 && (!cp.textEmbeddingsDone || !cp.textQdrantDone)) {
      checkCancel();
      let activeVectors = null;
      let embedModelUsed = existing.embeddingModel || config.geminiEmbeddingModel;
      let embedDimUsed = existing.embeddingDimensions || config.geminiEmbeddingDim;
      try {
        if (!cp.textEmbeddingsDone) {
          const tEmbed = Date.now();
          syncProgress(
            "embedding",
            "generating_embeddings",
            30,
            `Generating text embeddings (${cp.embeddedChunkIds.length}/${textChunks.length} cached)...`,
            { bm25Indexed: true, chunkCount: textChunks.length, textChunkCount: textChunks.length }
          );
          const textEmbedResult = await generateDocumentEmbeddings(
            textChunks.map((c) => c.text),
            existing.name,
            (completed, total) => {
              metrics.embeddingsGenerated = completed;
              const pct = 30 + completed / Math.max(1, total) * 18;
              syncProgress(
                "embedding",
                "generating_embeddings",
                pct,
                `Text embeddings: ${completed} / ${total} chunks...`,
                { embeddedChunkCount: completed }
              );
            },
            {
              chunkIds: textChunks.map((c) => c.id),
              existingEmbeddings: cp.embeddingsByChunkId,
              batchSize: pCfg.embeddingBatchSize,
              concurrency: pCfg.embeddingConcurrency,
              maxRetries: pCfg.retryAttempts,
              shouldCancel: options?.shouldCancel,
              onBatchCompleted: (batchEntries) => {
                for (const entry of batchEntries) {
                  cp.embeddingsByChunkId[entry.chunkId] = entry.vector;
                  if (!cp.embeddedChunkIds.includes(entry.chunkId)) {
                    cp.embeddedChunkIds.push(entry.chunkId);
                  }
                }
                storage.saveCheckpoint(docId, cp);
              }
            }
          );
          activeVectors = textEmbedResult.vectors;
          embedModelUsed = textEmbedResult.model;
          embedDimUsed = textEmbedResult.dimensions;
          cp.textEmbeddingsDone = true;
          if (cp.stageErrors) delete cp.stageErrors.embeddingsGenerated;
          cp.timingsMs.textEmbeddings = (cp.timingsMs.textEmbeddings || 0) + (Date.now() - tEmbed);
          storage.saveCheckpoint(docId, cp);
        }
      } catch (embedErr) {
        if (embedErr instanceof Error && embedErr.message === "JOB_CANCELLED") {
          throw embedErr;
        }
        const errInfo = buildStageError("generating_embeddings", embedErr);
        cp.stageErrors = { ...cp.stageErrors || {}, embeddingsGenerated: errInfo };
        cp.lastError = errInfo;
        metrics.lastError = errInfo;
        storage.saveCheckpoint(docId, cp);
        if (cp.textBm25Done) {
          const pendingDoc = syncProgress(
            "text_indexed",
            "generating_embeddings",
            30,
            `Text Indexed \u2013 Embeddings Pending (${textChunks.length} chunks searchable via BM25). ${errInfo.message}`,
            {
              textIndexed: false,
              bm25Indexed: true,
              multimodalStatus: "pending",
              chunkCount: textChunks.length,
              textChunkCount: textChunks.length,
              embeddedChunkCount: cp.embeddedChunkIds.length,
              error: errInfo.message,
              lastErrorDetails: errInfo
            }
          );
          return pendingDoc;
        }
        throw embedErr;
      }
      try {
        if (!cp.textQdrantDone) {
          checkCancel();
          const tQdrant = Date.now();
          const storedSet = new Set(cp.qdrantUpsertedChunkIds);
          const chunksMissingQdrant = mode === "full" ? textChunks : textChunks.filter((c) => !storedSet.has(c.id));
          let vectorsForMissing;
          if (activeVectors && mode === "full") {
            vectorsForMissing = activeVectors;
          } else if (activeVectors && chunksMissingQdrant.length === textChunks.length) {
            vectorsForMissing = activeVectors;
          } else {
            const uncachedIdx = [];
            chunksMissingQdrant.forEach((c, idx) => {
              if (!Array.isArray(cp.embeddingsByChunkId[c.id]) || cp.embeddingsByChunkId[c.id].length === 0) {
                uncachedIdx.push(idx);
              }
            });
            if (uncachedIdx.length > 0) {
              const subsetChunks = uncachedIdx.map((i) => chunksMissingQdrant[i]);
              const regen = await generateDocumentEmbeddings(
                subsetChunks.map((c) => c.text),
                existing.name,
                void 0,
                {
                  chunkIds: subsetChunks.map((c) => c.id),
                  existingEmbeddings: cp.embeddingsByChunkId,
                  batchSize: pCfg.embeddingBatchSize,
                  concurrency: pCfg.embeddingConcurrency,
                  maxRetries: pCfg.retryAttempts,
                  shouldCancel: options?.shouldCancel
                }
              );
              embedModelUsed = regen.model;
              embedDimUsed = regen.dimensions;
              subsetChunks.forEach((c, j) => {
                cp.embeddingsByChunkId[c.id] = regen.vectors[j];
              });
              storage.saveCheckpoint(docId, cp);
            }
            vectorsForMissing = chunksMissingQdrant.map((c) => cp.embeddingsByChunkId[c.id]);
          }
          syncProgress(
            "indexing_qdrant",
            "indexing_qdrant",
            49,
            `Inserting ${chunksMissingQdrant.length} text vector(s) into Qdrant...`
          );
          await qdrantStore.upsertDocumentChunks(
            chunksMissingQdrant,
            vectorsForMissing,
            { model: embedModelUsed, dimensions: embedDimUsed },
            {
              replaceExisting: mode === "full",
              onBatchStored: (storedIds) => {
                for (const id of storedIds) {
                  if (!storedSet.has(id)) {
                    storedSet.add(id);
                    cp.qdrantUpsertedChunkIds.push(id);
                  }
                }
                metrics.vectorsStored = cp.qdrantUpsertedChunkIds.length;
                const pct = 49 + cp.qdrantUpsertedChunkIds.length / Math.max(1, textChunks.length) * 6;
                syncProgress(
                  "indexing_qdrant",
                  "indexing_qdrant",
                  pct,
                  `Qdrant text upsert: ${cp.qdrantUpsertedChunkIds.length} / ${textChunks.length} vectors...`
                );
                storage.saveCheckpoint(docId, cp);
              }
            }
          );
          cp.textQdrantDone = true;
          if (cp.stageErrors) delete cp.stageErrors.qdrantIndexed;
          cp.timingsMs.textQdrant = (cp.timingsMs.textQdrant || 0) + (Date.now() - tQdrant);
          for (const c of textChunks) {
            delete cp.embeddingsByChunkId[c.id];
          }
          storage.saveCheckpoint(docId, cp);
        }
      } catch (qdrantErr) {
        if (qdrantErr instanceof Error && qdrantErr.message === "JOB_CANCELLED") {
          throw qdrantErr;
        }
        const errInfo = buildStageError("indexing_qdrant", qdrantErr);
        cp.stageErrors = { ...cp.stageErrors || {}, qdrantIndexed: errInfo };
        cp.lastError = errInfo;
        metrics.lastError = errInfo;
        storage.saveCheckpoint(docId, cp);
        if (cp.textBm25Done) {
          const pendingDoc = syncProgress(
            "text_indexed",
            "indexing_qdrant",
            49,
            `Text Indexed \u2013 Qdrant Pending (${textChunks.length} chunks searchable via BM25; embeddings cached). ${errInfo.message}`,
            {
              textIndexed: false,
              bm25Indexed: true,
              multimodalStatus: "pending",
              chunkCount: textChunks.length,
              textChunkCount: textChunks.length,
              embeddedChunkCount: cp.embeddedChunkIds.length,
              embeddingModel: embedModelUsed,
              embeddingDimensions: embedDimUsed,
              error: errInfo.message,
              lastErrorDetails: errInfo
            }
          );
          return pendingDoc;
        }
        throw qdrantErr;
      }
      metrics.textIndexed = true;
      metrics.embeddingsGenerated = textChunks.length;
      metrics.vectorsStored = cp.qdrantUpsertedChunkIds.length;
      syncProgress(
        pCfg.enableVisualDetection ? "text_indexed" : "indexed",
        "text_indexed",
        pCfg.enableVisualDetection ? 56 : 100,
        pCfg.enableVisualDetection ? `Text Indexed & Searchable (${textChunks.length} chunks in BM25 + Qdrant). Running Phase 2 visual analysis...` : `Text Indexed (${textChunks.length} chunks). Visual detection disabled.`,
        {
          textIndexed: true,
          bm25Indexed: true,
          multimodalStatus: pCfg.enableVisualDetection ? "processing" : "skipped",
          embeddingModel: embedModelUsed,
          embeddingDimensions: embedDimUsed,
          embeddedChunkCount: textChunks.length,
          error: void 0,
          lastErrorDetails: void 0
        }
      );
    } else if (cp.textQdrantDone) {
      metrics.textIndexed = true;
      metrics.bm25Indexed = true;
      if (cp.stageErrors) {
        delete cp.stageErrors.embeddingsGenerated;
        delete cp.stageErrors.qdrantIndexed;
      }
    }
    if (!pCfg.enableVisualDetection) {
      metrics.multimodalComplete = false;
      const doneDoc = syncProgress(
        "indexed",
        "completed",
        100,
        `Indexed ${textChunks.length} text chunks across ${cp.pageCount} page(s).`,
        { multimodalStatus: "skipped", textIndexed: true, bm25Indexed: true }
      );
      return doneDoc;
    }
    try {
      checkCancel();
      if (!cp.classificationDone || cp.classifications.length === 0) {
        const tDetect = Date.now();
        syncProgress(
          metrics.textIndexed ? "text_indexed" : "detecting_visuals",
          "detecting_visual_content",
          57,
          "Phase 2/2: Detecting diagrams, embedded images, tables, and scanned pages...",
          { multimodalStatus: "processing" }
        );
        const detected = await detectVisualPagesFromPdf(pdfBuffer, extractedPages, {
          shouldCancel: options?.shouldCancel,
          onProgress: (processed, total) => {
            const pct = 57 + processed / Math.max(1, total) * 6;
            syncProgress(
              metrics.textIndexed ? "text_indexed" : "detecting_visuals",
              "detecting_visual_content",
              pct,
              `Scanning PDF layout for diagrams: page ${processed} / ${total}...`
            );
          }
        });
        extractedPages = detected.pages;
        cp.classifications = detected.classifications;
        cp.classificationDone = true;
        cp.timingsMs.visualDetection = Date.now() - tDetect;
        storage.saveExtractedPagesCache(docId, extractedPages);
        storage.saveCheckpoint(docId, cp);
      }
      const visualTargetPages = cp.classifications.filter((c) => c.needsRender);
      const textOnlyCount = Math.max(0, cp.pageCount - visualTargetPages.length);
      metrics.visualPagesDetected = visualTargetPages.length;
      checkCancel();
      let regions = cp.extractedRegionsDone ? storage.loadDetectedRegionsCache(docId) : null;
      if (!regions || !cp.extractedRegionsDone) {
        const tRender = Date.now();
        if (visualTargetPages.length === 0) {
          regions = [];
          cp.extractedRegionsDone = true;
          cp.timingsMs.visualRendering = Date.now() - tRender;
          storage.saveDetectedRegionsCache(docId, regions);
          storage.saveCheckpoint(docId, cp);
        } else {
          syncProgress(
            metrics.textIndexed ? "text_indexed" : "rendering_visuals",
            "extracting_images",
            64,
            `Rendering ${visualTargetPages.length} visual page(s) (skipping ${textOnlyCount} text-only pages)...`
          );
          const mm = await extractMultimodalPageAssets(pdfBuffer, docId, extractedPages, {
            classifications: cp.classifications,
            alreadyRenderedPages: cp.renderedPages,
            previewRenderDpi: pCfg.previewRenderDpi,
            highResRenderDpi: pCfg.highResRenderDpi,
            maxImageDimension: pCfg.maxImageDimension,
            shouldCancel: options?.shouldCancel,
            onPageRendered: (pageNum, count, total) => {
              if (!cp.renderedPages.includes(pageNum)) {
                cp.renderedPages.push(pageNum);
              }
              metrics.pagesRendered = cp.renderedPages.length;
              const pct = 64 + count / Math.max(1, total) * 10;
              syncProgress(
                metrics.textIndexed ? "text_indexed" : "rendering_visuals",
                "extracting_images",
                pct,
                `Extracted visual page ${count} / ${total} (PDF page ${pageNum})...`,
                { pageImagesGenerated: cp.renderedPages.length }
              );
              if (count % 5 === 0) {
                storage.saveCheckpoint(docId, cp);
              }
            }
          });
          regions = mm.visualRegions;
          cp.extractedRegionsDone = true;
          cp.timingsMs.visualRendering = Date.now() - tRender;
          storage.saveDetectedRegionsCache(docId, regions);
          storage.saveCheckpoint(docId, cp);
        }
      }
      const visionCap = pCfg.maxVisionAssetsPerDoc > 0 ? pCfg.maxVisionAssetsPerDoc : regions.length;
      const prioritizedRegions = [...regions].sort((a, b) => {
        const aScore = (a.figureNumber ? 2 : 0) + (a.sourceKind === "embedded_image" ? 1 : 0);
        const bScore = (b.figureNumber ? 2 : 0) + (b.sourceKind === "embedded_image" ? 1 : 0);
        return bScore - aScore;
      });
      const activeRegions = prioritizedRegions.slice(0, visionCap);
      metrics.imagesDetected = activeRegions.length;
      checkCancel();
      const tOcr = Date.now();
      const ocrTargets = pCfg.enableOcr ? activeRegions.filter((r) => r.needsOcr) : [];
      metrics.ocrSkippedCount = activeRegions.length - ocrTargets.length;
      if (ocrTargets.length > 0) {
        for (let i = 0; i < ocrTargets.length; i++) {
          checkCancel();
          const region = ocrTargets[i];
          if (!cp.ocrDone[region.id]) {
            const buf = storage.readAssetBuffer(docId, region.fileName);
            if (buf) {
              const ocr = await ocrEngine.recognizeImage(buf);
              cp.ocrDone[region.id] = {
                text: ocr.text,
                confidence: ocr.confidence,
                lowConfidence: ocr.lowConfidence
              };
            } else {
              cp.ocrDone[region.id] = { text: "", confidence: 0, lowConfidence: true };
            }
            storage.saveCheckpoint(docId, cp);
          }
          metrics.ocrPagesCompleted = Object.keys(cp.ocrDone).length;
          const pct = 74 + (i + 1) / ocrTargets.length * 6;
          syncProgress(
            metrics.textIndexed ? "text_indexed" : "ocr_processing",
            "running_ocr",
            pct,
            `Selective OCR: ${i + 1} / ${ocrTargets.length} completed...`,
            { visualAssetCount: activeRegions.length, ocrProcessed: true }
          );
        }
      }
      cp.ocrStageDone = true;
      cp.timingsMs.ocr = (cp.timingsMs.ocr || 0) + (Date.now() - tOcr);
      storage.saveCheckpoint(docId, cp);
      checkCancel();
      const tVision = Date.now();
      const pendingVisionRegions = activeRegions.filter(
        (r) => !cp.visionDone[r.id]?.visionAnalyzed
      );
      if (pendingVisionRegions.length > 0) {
        let cursor = 0;
        let processedThisRun = 0;
        const concurrency = Math.min(pCfg.visionConcurrency, pendingVisionRegions.length);
        const visionWorker = async () => {
          while (cursor < pendingVisionRegions.length) {
            checkCancel();
            const idx = cursor++;
            const region = pendingVisionRegions[idx];
            const ocr = cp.ocrDone[region.id] || { text: "", confidence: 0, lowConfidence: false };
            const asset = await analyzeVisualAssetWithGemini({
              docId,
              docName: existing.name,
              region,
              ocrText: ocr.text,
              ocrConfidence: ocr.confidence,
              ocrLowConfidence: ocr.lowConfidence,
              enableVision: pCfg.enableVisionAnalysis,
              retryAttempts: pCfg.retryAttempts
            });
            if (asset.visionAnalyzed) {
              cp.visionDone[region.id] = asset;
              delete cp.visionFailed[region.id];
            } else if (asset.visionError) {
              cp.visionFailed[region.id] = buildStageError(
                "analyzing_diagrams",
                asset.visionError,
                { pageNumber: region.pageNumber, itemId: region.id }
              );
              cp.lastError = cp.visionFailed[region.id];
            }
            processedThisRun += 1;
            metrics.imagesAnalyzed = Object.keys(cp.visionDone).length;
            metrics.failedItemsCount = Object.keys(cp.visionFailed).length;
            metrics.lastError = cp.lastError;
            const pct = 80 + processedThisRun / pendingVisionRegions.length * 10;
            syncProgress(
              metrics.textIndexed ? "text_indexed" : "vision_analyzing",
              "analyzing_diagrams",
              pct,
              `Gemini Vision: ${processedThisRun} / ${pendingVisionRegions.length} (${metrics.imagesAnalyzed} analyzed, ${metrics.failedItemsCount} failed)...`,
              {
                visionAnalyzedCount: metrics.imagesAnalyzed,
                visualAssetCount: activeRegions.length,
                lastErrorDetails: cp.lastError
              }
            );
            storage.saveCheckpoint(docId, cp);
          }
        };
        await Promise.all(Array.from({ length: concurrency }, () => visionWorker()));
      }
      cp.timingsMs.vision = (cp.timingsMs.vision || 0) + (Date.now() - tVision);
      const visualAssets = activeRegions.map((r) => {
        if (cp.visionDone[r.id]) return cp.visionDone[r.id];
        const ocr = cp.ocrDone[r.id];
        const failErr = cp.visionFailed[r.id]?.message;
        return makePlaceholderAsset(r, docId, existing.name, ocr, failErr);
      });
      storage.replaceDocumentVisualAssets(docId, visualAssets);
      checkCancel();
      const visualAndOcrChunks = buildVisualAndOcrChunks(
        docId,
        existing.name,
        visualAssets,
        textChunks.length
      );
      const visualChunkCount = visualAndOcrChunks.filter((c) => c.contentType !== "ocr_text").length;
      const ocrChunkCount = visualAndOcrChunks.filter((c) => c.contentType === "ocr_text").length;
      const allChunks = [...textChunks, ...visualAndOcrChunks];
      if (allChunks.length === 0) {
        const ocrReqDoc = syncProgress(
          "ocr_required",
          "completed",
          100,
          "No extractable text, OCR text, or visual content could be indexed from this PDF.",
          {
            ocrRequired: true,
            multimodalStatus: "failed",
            chunkCount: 0,
            textChunkCount: 0,
            visualChunkCount: 0,
            ocrChunkCount: 0,
            embeddedChunkCount: 0
          }
        );
        return ocrReqDoc;
      }
      storage.replaceDocumentChunks(docId, allChunks);
      bm25Index.indexDocumentChunks(docId, allChunks);
      metrics.bm25Indexed = true;
      metrics.bm25IndexedChunks = allChunks.length;
      metrics.chunksGenerated = allChunks.length;
      const chunksNeedingVector = allChunks.filter(
        (c) => !cp.qdrantUpsertedChunkIds.includes(c.id)
      );
      let embeddingModelUsed = existing.embeddingModel || config.geminiEmbeddingModel;
      let embeddingDimUsed = existing.embeddingDimensions || config.geminiEmbeddingDim;
      if (chunksNeedingVector.length > 0) {
        syncProgress(
          metrics.textIndexed ? "text_indexed" : "embedding",
          "indexing_visual_chunks",
          91,
          `Embedding & storing ${chunksNeedingVector.length} visual/OCR chunk(s) into Qdrant...`,
          {
            chunkCount: allChunks.length,
            textChunkCount: textChunks.length,
            visualChunkCount,
            ocrChunkCount
          }
        );
        const visEmbedRes = await generateDocumentEmbeddings(
          chunksNeedingVector.map((c) => c.text),
          existing.name,
          (completed, total) => {
            metrics.embeddingsGenerated = textChunks.length + completed;
            const pct = 91 + completed / Math.max(1, total) * 4;
            syncProgress(
              metrics.textIndexed ? "text_indexed" : "embedding",
              "indexing_visual_chunks",
              pct,
              `Embedding visual/OCR chunks: ${completed} / ${total}...`
            );
          },
          {
            chunkIds: chunksNeedingVector.map((c) => c.id),
            existingEmbeddings: cp.embeddingsByChunkId,
            batchSize: pCfg.embeddingBatchSize,
            concurrency: pCfg.embeddingConcurrency,
            maxRetries: pCfg.retryAttempts,
            shouldCancel: options?.shouldCancel,
            onBatchCompleted: (batchEntries) => {
              for (const entry of batchEntries) {
                cp.embeddingsByChunkId[entry.chunkId] = entry.vector;
                if (!cp.embeddedChunkIds.includes(entry.chunkId)) {
                  cp.embeddedChunkIds.push(entry.chunkId);
                }
              }
              storage.saveCheckpoint(docId, cp);
            }
          }
        );
        embeddingModelUsed = visEmbedRes.model;
        embeddingDimUsed = visEmbedRes.dimensions;
        await qdrantStore.upsertDocumentChunks(
          chunksNeedingVector,
          visEmbedRes.vectors,
          { model: visEmbedRes.model, dimensions: visEmbedRes.dimensions },
          {
            onBatchStored: (storedIds) => {
              for (const id of storedIds) {
                if (!cp.qdrantUpsertedChunkIds.includes(id)) {
                  cp.qdrantUpsertedChunkIds.push(id);
                }
                delete cp.embeddingsByChunkId[id];
              }
              metrics.vectorsStored = cp.qdrantUpsertedChunkIds.length;
              storage.saveCheckpoint(docId, cp);
            }
          }
        );
      }
      syncProgress("verifying", "final_verification", 98, "Verifying Qdrant vector counts...");
      const verifiedVectors = await qdrantStore.countByDocId(docId);
      metrics.vectorsStored = verifiedVectors;
      metrics.textIndexed = true;
      const failedVisionCount = Object.keys(cp.visionFailed).length;
      const allVisionOk = !pCfg.enableVisionAnalysis || activeRegions.length === 0 || failedVisionCount === 0;
      cp.visionStageDone = allVisionOk;
      cp.multimodalComplete = allVisionOk;
      if (allVisionOk && cp.stageErrors) {
        delete cp.stageErrors.visionAnalyzed;
        delete cp.stageErrors.multimodalCompleted;
      } else if (!allVisionOk) {
        cp.stageErrors = { ...cp.stageErrors || {}, visionAnalyzed: cp.lastError };
      }
      metrics.multimodalComplete = allVisionOk;
      metrics.failedItemsCount = failedVisionCount;
      cp.embeddingsByChunkId = {};
      storage.saveCheckpoint(docId, cp);
      const totalSec = ((Date.now() - startMs) / 1e3).toFixed(1);
      const finalStatus = allVisionOk ? "indexed" : "text_indexed";
      const finalMmStatus = allVisionOk ? "completed" : "failed";
      const completedDoc = syncProgress(
        finalStatus,
        allVisionOk ? "completed" : "text_indexed",
        allVisionOk ? 100 : 95,
        allVisionOk ? `Multimodal Complete: ${allChunks.length} chunks (${textChunks.length} text, ${visualChunkCount} visual, ${ocrChunkCount} OCR) across ${cp.pageCount} page(s) in ${totalSec}s.` : `Text Indexed (${textChunks.length} chunks searchable), but ${failedVisionCount} visual item(s) failed Vision analysis. Click Retry Failed to complete diagrams.`,
        {
          textIndexed: true,
          bm25Indexed: true,
          multimodalStatus: finalMmStatus,
          chunkCount: allChunks.length,
          textChunkCount: textChunks.length,
          visualChunkCount,
          ocrChunkCount,
          visualAssetCount: visualAssets.length,
          visionAnalyzedCount: metrics.imagesAnalyzed,
          pageImagesGenerated: cp.renderedPages.length,
          embeddedChunkCount: cp.qdrantUpsertedChunkIds.length,
          embeddingModel: embeddingModelUsed,
          embeddingDimensions: embeddingDimUsed,
          ocrRequired: false,
          error: allVisionOk ? void 0 : cp.lastError?.message,
          lastErrorDetails: allVisionOk ? void 0 : cp.lastError
        }
      );
      return completedDoc;
    } catch (phaseBErr) {
      if (phaseBErr instanceof Error && phaseBErr.message === "JOB_CANCELLED") {
        throw phaseBErr;
      }
      const errInfo = buildStageError(currentStage, phaseBErr);
      cp.lastError = errInfo;
      metrics.lastError = errInfo;
      storage.saveCheckpoint(docId, cp);
      if (metrics.textIndexed || metrics.bm25Indexed) {
        const partialDoc = syncProgress(
          "text_indexed",
          "text_indexed",
          storage.getDocumentById(docId)?.progress ?? 75,
          metrics.textIndexed ? `Text Indexed & Searchable (${textChunks.length} text chunks). Visual stage "${errInfo.stage}" failed: ${errInfo.message}` : `Text Indexed \u2013 Embeddings Pending (${textChunks.length} chunks searchable via BM25). Stage "${errInfo.stage}" failed: ${errInfo.message}`,
          {
            textIndexed: metrics.textIndexed,
            bm25Indexed: metrics.bm25Indexed,
            multimodalStatus: "failed",
            error: errInfo.message,
            lastErrorDetails: errInfo
          }
        );
        return partialDoc;
      }
      throw phaseBErr;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    storage.saveCheckpoint(docId, cp);
    const latestProgress = storage.getDocumentById(docId)?.progress ?? existing.progress ?? 0;
    if (msg === "JOB_CANCELLED") {
      const cancelledDoc = syncProgress(
        metrics.textIndexed || metrics.bm25Indexed ? "text_indexed" : "cancelled",
        "cancelled",
        latestProgress,
        metrics.textIndexed ? "Text Indexed & Searchable. Background visual indexing paused \u2014 click Resume to continue diagrams." : metrics.bm25Indexed ? "Text Indexed \u2013 Embeddings Pending (BM25 searchable). Checkpoints saved \u2014 click Resume to continue." : "Indexing paused/cancelled. Checkpoints saved \u2014 click Resume to continue.",
        {
          multimodalStatus: metrics.textIndexed || metrics.bm25Indexed ? "pending" : existing.multimodalStatus,
          error: "Cancelled by user (checkpoints preserved)"
        }
      );
      return cancelledDoc;
    }
    const errInfo = buildStageError(currentStage, err);
    cp.lastError = errInfo;
    metrics.lastError = errInfo;
    storage.saveCheckpoint(docId, cp);
    console.error(`[Indexer] Failed at stage "${errInfo.stage}" for ${docId} (${existing.name}):`, err);
    if (metrics.bm25Indexed || metrics.textIndexed) {
      const preservedDoc = syncProgress(
        "text_indexed",
        errInfo.stage,
        latestProgress,
        metrics.textIndexed ? `Text Indexed & Searchable. Stage "${STAGE_LABELS[errInfo.stage] || errInfo.stage}" failed: ${errInfo.message}` : `Text Indexed \u2013 Embeddings Pending (searchable via BM25). ${errInfo.message}`,
        {
          textIndexed: metrics.textIndexed,
          bm25Indexed: metrics.bm25Indexed,
          multimodalStatus: "failed",
          error: errInfo.message,
          lastErrorDetails: errInfo
        }
      );
      return preservedDoc;
    }
    const failedDoc = syncProgress(
      "failed",
      "failed",
      latestProgress,
      `Failed at ${STAGE_LABELS[errInfo.stage] || errInfo.stage}: ${errInfo.message}`,
      {
        multimodalStatus: "failed",
        error: errInfo.message,
        lastErrorDetails: errInfo
      }
    );
    return failedDoc;
  }
}

// server/jobManager.ts
import crypto3 from "crypto";
import { EventEmitter } from "events";
var IndexingJobManager = class {
  constructor() {
    this.jobs = /* @__PURE__ */ new Map();
    this.queue = [];
    this.activeCount = 0;
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(50);
  }
  enqueue(params) {
    const doc = storage.getDocumentById(params.docId);
    if (!doc) {
      throw new Error(`Document "${params.docId}" not found.`);
    }
    const jobId = `job-${Date.now()}-${crypto3.randomBytes(3).toString("hex")}`;
    const pCfg = resolvePipelineConfig(params.pipelineConfig);
    const job = {
      jobId,
      docId: doc.id,
      docName: doc.name,
      mode: params.mode || "resume",
      state: "queued",
      cancelRequested: false,
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      pipelineConfig: pCfg
    };
    this.jobs.set(jobId, job);
    this.queue.push(jobId);
    storage.updateDocument(doc.id, {
      jobId,
      status: "queued",
      statusMessage: "Queued in background indexing pipeline...",
      error: void 0
    });
    this.emitUpdate(jobId, storage.getDocumentById(doc.id));
    void this.pumpQueue();
    return job;
  }
  async pumpQueue() {
    const maxConcurrent = config.maxConcurrentJobs;
    while (this.activeCount < maxConcurrent && this.queue.length > 0) {
      const nextJobId = this.queue.shift();
      if (!nextJobId) break;
      const job = this.jobs.get(nextJobId);
      if (!job || job.cancelRequested) {
        if (job) {
          job.state = "cancelled";
          job.finishedAt = (/* @__PURE__ */ new Date()).toISOString();
          storage.updateDocument(job.docId, {
            status: "cancelled",
            statusMessage: "Cancelled before processing started."
          });
          this.emitUpdate(job.jobId, storage.getDocumentById(job.docId));
        }
        continue;
      }
      this.activeCount += 1;
      void this.runJob(job).finally(() => {
        this.activeCount -= 1;
        void this.pumpQueue();
      });
    }
  }
  async runJob(job) {
    job.state = "running";
    job.startedAt = (/* @__PURE__ */ new Date()).toISOString();
    const doc = storage.getDocumentById(job.docId);
    if (!doc) {
      job.state = "failed";
      job.finishedAt = (/* @__PURE__ */ new Date()).toISOString();
      return;
    }
    const pdfBuffer = storage.readPdfBuffer(doc.storedFileName);
    if (!pdfBuffer) {
      job.state = "failed";
      job.finishedAt = (/* @__PURE__ */ new Date()).toISOString();
      storage.updateDocument(doc.id, {
        status: "failed",
        error: "Stored PDF binary missing on disk.",
        statusMessage: "Indexing failed: stored PDF binary missing on disk."
      });
      this.emitUpdate(job.jobId, storage.getDocumentById(doc.id));
      return;
    }
    const resultDoc = await processAndIndexDocument(job.docId, pdfBuffer, {
      jobId: job.jobId,
      mode: job.mode,
      pipelineConfig: job.pipelineConfig,
      shouldCancel: () => job.cancelRequested,
      onProgressEvent: (updatedDoc) => {
        this.emitUpdate(job.jobId, updatedDoc);
      }
    });
    job.finishedAt = (/* @__PURE__ */ new Date()).toISOString();
    if (resultDoc.status === "indexed" || resultDoc.status === "text_indexed" || resultDoc.status === "ocr_required") {
      job.state = "completed";
    } else if (resultDoc.status === "cancelled") {
      job.state = "cancelled";
    } else {
      job.state = "failed";
    }
    this.emitUpdate(job.jobId, resultDoc);
  }
  cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return void 0;
    job.cancelRequested = true;
    if (job.state === "queued") {
      job.state = "cancelled";
      job.finishedAt = (/* @__PURE__ */ new Date()).toISOString();
      storage.updateDocument(job.docId, {
        status: "cancelled",
        statusMessage: "Cancelled from queue."
      });
      this.emitUpdate(jobId, storage.getDocumentById(job.docId));
    }
    return job;
  }
  cancelByDocId(docId) {
    for (const job of Array.from(this.jobs.values()).reverse()) {
      if (job.docId === docId && (job.state === "queued" || job.state === "running")) {
        return this.cancelJob(job.jobId);
      }
    }
    return void 0;
  }
  getJob(jobId) {
    return this.jobs.get(jobId);
  }
  listJobs() {
    return Array.from(this.jobs.values()).sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt)
    );
  }
  subscribe(jobId, listener) {
    const channel = `job:${jobId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }
  emitUpdate(jobId, doc) {
    const job = this.jobs.get(jobId);
    this.emitter.emit(`job:${jobId}`, { job, document: doc });
  }
};
var jobManager = new IndexingJobManager();

// server/ragPipeline.ts
import crypto4 from "crypto";
import { Type as Type2 } from "@google/genai";
function resolveRetrievalConfig(overrides) {
  const clampInt = (val, min, max, fallback) => {
    const n = typeof val === "number" ? val : Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  const clampFloat = (val, min, max, fallback) => {
    const n = typeof val === "number" ? val : Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  };
  return {
    bm25TopK: clampInt(overrides?.bm25TopK, 3, 50, config.bm25TopK),
    vectorTopK: clampInt(overrides?.vectorTopK, 3, 50, config.vectorTopK),
    rrfK: clampInt(overrides?.rrfK, 1, 200, config.rrfK),
    bm25Weight: clampFloat(overrides?.bm25Weight, 0, 5, config.bm25Weight),
    vectorWeight: clampFloat(overrides?.vectorWeight, 0, 5, config.vectorWeight),
    rerankTopN: clampInt(overrides?.rerankTopN, 1, 15, config.rerankTopN),
    enableReranker: typeof overrides?.enableReranker === "boolean" ? overrides.enableReranker : config.enableReranker,
    bm25K1: clampFloat(overrides?.bm25K1, 0.2, 3, config.bm25K1),
    bm25B: clampFloat(overrides?.bm25B, 0, 1, config.bm25B)
  };
}
function analyzeQueryIntent(query) {
  const pageMatches = Array.from(query.matchAll(/\b(?:page|pg\.?|p\.)\s*(\d+)\b/gi)).map((m) => parseInt(m[1], 10)).filter((n) => Number.isFinite(n) && n > 0);
  const figMatches = Array.from(
    query.matchAll(/\b(?:figure|fig\.?|table|diagram|chart|graph|plate)\s*(\d+(?:\.\d+)*|[A-Z]\.\d+)\b/gi)
  ).map((m) => m[1]);
  const lower = query.toLowerCase();
  const asksGraph = /\b(graph|chart|plot|curve|axis|axes|trend|slope)\b/i.test(lower);
  const asksTable = /\b(table|tabular|row|column|schedule|matrix)\b/i.test(lower);
  const asksVisual = /\b(diagram|figure|fig\.?|image|illustration|drawing|schematic|circuit|flowchart|block diagram|architecture|visual|shown|arrows?|flow path|components? in)\b/i.test(
    lower
  ) || figMatches.length > 0;
  const asksCompareTextAndVisual = /\b(compare|both|text and diagram|text explanation|working principle|complete system)\b/i.test(lower);
  let intent = "text";
  if (asksCompareTextAndVisual) intent = "multimodal";
  else if (asksGraph) intent = "graph";
  else if (asksTable) intent = "table";
  else if (asksVisual || pageMatches.length > 0) intent = "visual";
  const needsVisualEvidence = intent === "visual" || intent === "graph" || intent === "table" || intent === "multimodal" || pageMatches.length > 0 || figMatches.length > 0;
  return {
    intent,
    referencedPages: Array.from(new Set(pageMatches)),
    referencedFigures: Array.from(new Set(figMatches)),
    needsVisualEvidence
  };
}
function fuseWithRRF(bm25Candidates, vectorCandidates, params) {
  const map = /* @__PURE__ */ new Map();
  const refPages = new Set(params.referencedPages || []);
  const refFigs = new Set((params.referencedFigures || []).map((f) => f.toLowerCase()));
  const computeVisualBoost = (chunk) => {
    let boost = 0;
    if (refPages.has(chunk.pageNumber)) {
      boost += 0.025;
    }
    if (chunk.figureNumber) {
      const figNorm = chunk.figureNumber.toLowerCase();
      for (const rf of refFigs) {
        if (figNorm.includes(rf)) {
          boost += 0.04;
          break;
        }
      }
    }
    if (params.needsVisualEvidence && (chunk.contentType === "diagram" || chunk.contentType === "image" || chunk.contentType === "graph" || chunk.contentType === "table")) {
      boost += 8e-3;
    }
    return boost;
  };
  for (const item of bm25Candidates) {
    const rrfContrib = params.bm25Weight * (1 / (params.rrfK + item.rank));
    const visualBoost = computeVisualBoost(item.chunk);
    map.set(item.chunk.id, {
      chunk: item.chunk,
      bm25Rank: item.rank,
      bm25Score: item.score,
      matchedTerms: item.matchedTerms,
      vectorScore: 0,
      visualBoost,
      rrfScore: rrfContrib + visualBoost
    });
  }
  for (const vItem of vectorCandidates) {
    const rrfContrib = params.vectorWeight * (1 / (params.rrfK + vItem.rank));
    const existing = map.get(vItem.chunkId);
    if (existing) {
      existing.vectorRank = vItem.rank;
      existing.vectorScore = vItem.score;
      existing.rrfScore += rrfContrib;
    } else {
      const diskChunk = storage.getChunkById(vItem.chunkId);
      const chunk = diskChunk || {
        id: vItem.chunkId,
        docId: vItem.docId,
        docName: vItem.docName,
        pageNumber: vItem.pageNumber,
        pageEnd: vItem.pageEnd,
        chunkIndex: 0,
        contentType: vItem.contentType || "text",
        text: vItem.text,
        tokenCount: Math.ceil(vItem.text.length / 4),
        charCount: vItem.text.length,
        imageId: vItem.imageId,
        figureNumber: vItem.figureNumber,
        bbox: vItem.bbox,
        assetUrl: vItem.assetUrl,
        thumbUrl: vItem.thumbUrl
      };
      const visualBoost = computeVisualBoost(chunk);
      map.set(vItem.chunkId, {
        chunk,
        matchedTerms: [],
        bm25Score: 0,
        vectorRank: vItem.rank,
        vectorScore: vItem.score,
        visualBoost,
        rrfScore: rrfContrib + visualBoost
      });
    }
  }
  const totalBeforeDedup = bm25Candidates.length + vectorCandidates.length;
  const fused = Array.from(map.values()).map((item) => ({ ...item, rrfScore: Number(item.rrfScore.toFixed(6)) })).sort((a, b) => b.rrfScore - a.rrfScore);
  return {
    fused,
    totalBeforeDedup,
    duplicatesRemoved: totalBeforeDedup - fused.length
  };
}
async function generateContentWithModelFallback(preferredModel, contents, generationConfig) {
  const ai = getGeminiClient();
  const candidates = [preferredModel, ...config.geminiFallbackModels.filter((m) => m !== preferredModel)];
  let lastErr;
  for (const model of candidates) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents,
        config: generationConfig
      });
      return { text: response.text || "", modelUsed: model };
    } catch (err) {
      lastErr = err;
      const msg2 = err instanceof Error ? err.message : String(err);
      const isModelNotFound = /404|not found|unsupported|does not exist|invalid model/i.test(msg2);
      if (!isModelNotFound) {
        throw err;
      }
      console.warn(`[Gemini] Model "${model}" unavailable, trying next fallback:`, msg2);
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(`Gemini generation failed across configured models: ${msg}`);
}
async function rerankCandidatesWithGemini(query, candidates, topN) {
  const pool = candidates.slice(0, Math.min(20, Math.max(topN * 2, 12)));
  if (pool.length === 0) {
    return { reranked: [], modelUsed: config.geminiRerankModel };
  }
  const passagePayload = pool.map(
    (c, i) => `[CANDIDATE ${i}] chunkId="${c.chunk.id}" doc="${c.chunk.docName}" page=${c.chunk.pageNumber} type="${c.chunk.contentType}"${c.chunk.figureNumber ? ` figure="${c.chunk.figureNumber}"` : ""}
${c.chunk.text.slice(0, 1400)}`
  ).join("\n\n---\n\n");
  const prompt = `You are a precision technical reranker for a multimodal engineering document intelligence system.
Score each candidate passage (text, diagram description, table, graph, or OCR text) from 0.00 to 1.00 based on how directly it answers or provides evidence for the user's query.

USER QUERY:
${query}

CANDIDATE PASSAGES:
${passagePayload}

Return a JSON object containing scores for ALL ${pool.length} candidates.`;
  const { text, modelUsed } = await generateContentWithModelFallback(config.geminiRerankModel, prompt, {
    temperature: 0,
    responseMimeType: "application/json",
    responseSchema: {
      type: Type2.OBJECT,
      properties: {
        rankings: {
          type: Type2.ARRAY,
          items: {
            type: Type2.OBJECT,
            properties: {
              chunkId: { type: Type2.STRING },
              relevanceScore: { type: Type2.NUMBER },
              rationale: { type: Type2.STRING }
            },
            required: ["chunkId", "relevanceScore", "rationale"]
          }
        }
      },
      required: ["rankings"]
    }
  });
  const parsed = JSON.parse(text);
  if (!parsed.rankings || !Array.isArray(parsed.rankings)) {
    throw new Error("Reranker returned malformed JSON without rankings array.");
  }
  const scoreMap = /* @__PURE__ */ new Map();
  for (const r of parsed.rankings) {
    const score = Math.max(0, Math.min(1, Number(r.relevanceScore) || 0));
    scoreMap.set(r.chunkId, { score, rationale: String(r.rationale || "") });
  }
  const scoredPool = pool.map((c) => {
    const hit = scoreMap.get(c.chunk.id);
    return {
      ...c,
      rerankScore: hit ? Number(hit.score.toFixed(4)) : 0,
      rerankRationale: hit?.rationale || "Not scored by reranker"
    };
  });
  scoredPool.sort((a, b) => {
    const diff = (b.rerankScore ?? 0) - (a.rerankScore ?? 0);
    if (Math.abs(diff) > 1e-6) return diff;
    return b.rrfScore - a.rrfScore;
  });
  return {
    reranked: scoredPool.slice(0, topN),
    modelUsed
  };
}
async function runHybridRAGQuery(params) {
  const totalStart = Date.now();
  const queryId = `qry-${crypto4.randomUUID().slice(0, 8)}`;
  const cfg = resolveRetrievalConfig(params.retrievalConfig);
  const allSearchableDocs = storage.getDocuments().filter((d) => d.status === "indexed" || d.status === "text_indexed" || d.textIndexed || d.bm25Indexed);
  const targetDocs = params.selectedDocIds && params.selectedDocIds.length > 0 ? allSearchableDocs.filter((d) => params.selectedDocIds.includes(d.id)) : allSearchableDocs;
  const activeDocIds = targetDocs.map((d) => d.id);
  const docsWithPendingVisuals = targetDocs.filter(
    (d) => d.multimodalStatus === "processing" || d.multimodalStatus === "queued" || d.multimodalStatus === "pending"
  );
  const quStart = Date.now();
  const qu = analyzeQueryIntent(params.prompt);
  const quLatency = Date.now() - quStart;
  const diagnostics = {
    queryId,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    totalLatencyMs: 0,
    configUsed: cfg,
    counts: {
      retrievedTextChunks: 0,
      retrievedVisualItems: 0,
      retrievedPages: 0,
      retrievedOcrMatches: 0,
      finalEvidenceItems: 0
    },
    stages: {
      queryUnderstanding: {
        status: "success",
        latencyMs: quLatency,
        intent: qu.intent,
        referencedPages: qu.referencedPages,
        referencedFigures: qu.referencedFigures,
        needsVisualEvidence: qu.needsVisualEvidence,
        details: {}
      },
      queryEmbedding: {
        status: "skipped",
        latencyMs: 0,
        model: config.geminiEmbeddingModel,
        dimensions: config.geminiEmbeddingDim,
        embeddingMode: "gemini-text-over-grounded-visual-descriptions",
        details: {}
      },
      bm25Retrieval: {
        status: "skipped",
        latencyMs: 0,
        candidateCount: 0,
        corpusChunksSearched: 0,
        topScore: 0,
        details: { k1: cfg.bm25K1, b: cfg.bm25B }
      },
      vectorRetrieval: {
        status: "skipped",
        latencyMs: 0,
        collection: config.qdrantCollection,
        candidateCount: 0,
        topScore: 0,
        details: { qdrantUrl: config.qdrantUrl }
      },
      visualRetrieval: {
        status: "skipped",
        latencyMs: 0,
        matchedAssets: 0,
        pageImagesAttached: 0,
        details: {}
      },
      ocrRetrieval: {
        status: "skipped",
        latencyMs: 0,
        ocrChunksMatched: 0,
        details: {}
      },
      rrfFusion: {
        status: "skipped",
        latencyMs: 0,
        totalBeforeDedup: 0,
        uniqueCandidates: 0,
        duplicatesRemoved: 0,
        details: { rrfK: cfg.rrfK, bm25Weight: cfg.bm25Weight, vectorWeight: cfg.vectorWeight }
      },
      reranking: {
        status: "skipped",
        latencyMs: 0,
        method: cfg.enableReranker ? "gemini-semantic-reranker" : "disabled",
        inputCandidates: 0,
        outputCandidates: 0,
        details: {}
      },
      generation: {
        status: "skipped",
        latencyMs: 0,
        model: config.geminiModel,
        imagesSentToVision: 0,
        details: {}
      }
    },
    selectedChunks: []
  };
  if (targetDocs.length === 0) {
    diagnostics.totalLatencyMs = Date.now() - totalStart;
    return {
      result: {
        answer: "No indexed engineering PDFs are currently selected or available. Upload an engineering PDF and wait for multimodal indexing to complete before running a query.",
        citations: [],
        keyParameters: [],
        confidenceScore: 0,
        informationFound: false,
        suggestedFollowUps: [
          "Upload an engineering PDF with text or diagrams",
          "Check document indexing status in the Vault"
        ]
      },
      diagnostics,
      documentsUsed: []
    };
  }
  let queryVector = null;
  const embedStart = Date.now();
  if (!config.geminiApiKey) {
    diagnostics.stages.queryEmbedding = {
      status: "skipped",
      latencyMs: 0,
      model: config.geminiEmbeddingModel,
      dimensions: config.geminiEmbeddingDim,
      embeddingMode: "gemini-text-over-grounded-visual-descriptions",
      error: "GEMINI_API_KEY is not configured \u2014 query embedding skipped (running BM25 lexical search).",
      details: {}
    };
  } else {
    try {
      const emb = await generateQueryEmbedding(params.prompt);
      queryVector = emb.vector;
      diagnostics.stages.queryEmbedding = {
        status: "success",
        latencyMs: Date.now() - embedStart,
        model: emb.model,
        dimensions: emb.dimensions,
        embeddingMode: "gemini-text-over-grounded-visual-descriptions",
        details: { taskType: "RETRIEVAL_QUERY" }
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      diagnostics.stages.queryEmbedding = {
        status: "failed",
        latencyMs: Date.now() - embedStart,
        model: config.geminiEmbeddingModel,
        dimensions: config.geminiEmbeddingDim,
        embeddingMode: "gemini-text-over-grounded-visual-descriptions",
        error: msg,
        details: {}
      };
    }
  }
  let bm25Candidates = [];
  const bm25Start = Date.now();
  try {
    const bm25Res = bm25Index.search(params.prompt, {
      docIds: activeDocIds,
      topK: cfg.bm25TopK,
      k1: cfg.bm25K1,
      b: cfg.bm25B
    });
    bm25Candidates = bm25Res.candidates;
    diagnostics.stages.bm25Retrieval = {
      status: "success",
      latencyMs: Date.now() - bm25Start,
      candidateCount: bm25Candidates.length,
      corpusChunksSearched: bm25Res.corpusChunksSearched,
      topScore: bm25Candidates[0]?.score ?? 0,
      details: {
        k1: cfg.bm25K1,
        b: cfg.bm25B,
        queryTokens: bm25Res.queryTokens
      }
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    diagnostics.stages.bm25Retrieval = {
      status: "failed",
      latencyMs: Date.now() - bm25Start,
      candidateCount: 0,
      corpusChunksSearched: 0,
      topScore: 0,
      error: msg,
      details: {}
    };
  }
  let vectorCandidates = [];
  const vecStart = Date.now();
  const anyDocsHaveVectors = targetDocs.some((d) => d.textIndexed || d.embeddedChunkCount > 0);
  if (!anyDocsHaveVectors) {
    diagnostics.stages.vectorRetrieval = {
      status: "skipped",
      latencyMs: 0,
      collection: config.qdrantCollection,
      candidateCount: 0,
      topScore: 0,
      error: "No Qdrant vectors stored yet for selected document(s) (Embeddings Pending \u2014 using BM25 retrieval).",
      details: { qdrantUrl: config.qdrantUrl }
    };
  } else if (!queryVector) {
    diagnostics.stages.vectorRetrieval = {
      status: !config.geminiApiKey ? "skipped" : "failed",
      latencyMs: 0,
      collection: config.qdrantCollection,
      candidateCount: 0,
      topScore: 0,
      error: !config.geminiApiKey ? "GEMINI_API_KEY missing: vector search skipped (no query embedding)." : "Skipped vector search because query embedding generation failed.",
      details: { qdrantUrl: config.qdrantUrl }
    };
  } else {
    try {
      vectorCandidates = await qdrantStore.searchSimilar(queryVector, {
        docIds: activeDocIds,
        limit: cfg.vectorTopK
      });
      if (vectorCandidates.length === 0) {
        diagnostics.stages.vectorRetrieval = {
          status: "skipped",
          latencyMs: Date.now() - vecStart,
          collection: config.qdrantCollection,
          candidateCount: 0,
          topScore: 0,
          error: "No matching vector points returned in Qdrant for the selected documents.",
          details: { qdrantUrl: config.qdrantUrl, distance: "Cosine" }
        };
      } else {
        diagnostics.stages.vectorRetrieval = {
          status: "success",
          latencyMs: Date.now() - vecStart,
          collection: config.qdrantCollection,
          candidateCount: vectorCandidates.length,
          topScore: vectorCandidates[0]?.score ?? 0,
          details: { qdrantUrl: config.qdrantUrl, distance: "Cosine" }
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      diagnostics.stages.vectorRetrieval = {
        status: "failed",
        latencyMs: Date.now() - vecStart,
        collection: config.qdrantCollection,
        candidateCount: 0,
        topScore: 0,
        error: msg,
        details: { qdrantUrl: config.qdrantUrl }
      };
    }
  }
  if (diagnostics.stages.bm25Retrieval.status === "failed" && diagnostics.stages.vectorRetrieval.status === "failed") {
    throw new Error(
      `Both BM25 and Vector retrieval failed. Vector error: ${diagnostics.stages.vectorRetrieval.error}`
    );
  }
  const visStart = Date.now();
  const activeChunks = storage.getChunks(activeDocIds);
  const directVisualChunks = [];
  if (qu.referencedPages.length > 0 || qu.referencedFigures.length > 0) {
    const refPagesSet = new Set(qu.referencedPages);
    const refFigsLower = qu.referencedFigures.map((f) => f.toLowerCase());
    const matched = activeChunks.filter((c) => {
      if (refPagesSet.has(c.pageNumber)) return true;
      if (c.figureNumber) {
        const fn = c.figureNumber.toLowerCase();
        return refFigsLower.some((rf) => fn.includes(rf));
      }
      return false;
    });
    matched.slice(0, 8).forEach((chunk, i) => {
      if (!bm25Candidates.some((b) => b.chunk.id === chunk.id)) {
        directVisualChunks.push({
          chunk,
          score: 1 / (i + 1),
          rank: bm25Candidates.length + i + 1,
          matchedTerms: []
        });
      }
    });
  }
  const allBm25WithRefs = [...bm25Candidates, ...directVisualChunks];
  const rrfStart = Date.now();
  const rrfOutcome = fuseWithRRF(allBm25WithRefs, vectorCandidates, {
    rrfK: cfg.rrfK,
    bm25Weight: cfg.bm25Weight,
    vectorWeight: cfg.vectorWeight,
    referencedPages: qu.referencedPages,
    referencedFigures: qu.referencedFigures,
    needsVisualEvidence: qu.needsVisualEvidence
  });
  diagnostics.stages.rrfFusion = {
    status: "success",
    latencyMs: Date.now() - rrfStart,
    totalBeforeDedup: rrfOutcome.totalBeforeDedup,
    uniqueCandidates: rrfOutcome.fused.length,
    duplicatesRemoved: rrfOutcome.duplicatesRemoved,
    details: { rrfK: cfg.rrfK, bm25Weight: cfg.bm25Weight, vectorWeight: cfg.vectorWeight }
  };
  const ocrMatchesCount = rrfOutcome.fused.filter(
    (c) => c.chunk.contentType === "ocr_text" || Boolean(c.chunk.ocrText)
  ).length;
  diagnostics.stages.ocrRetrieval = {
    status: "success",
    latencyMs: 0,
    ocrChunksMatched: ocrMatchesCount,
    details: {}
  };
  const visualAssetsMatched = new Set(
    rrfOutcome.fused.filter((c) => c.chunk.imageId).map((c) => c.chunk.imageId)
  );
  diagnostics.stages.visualRetrieval = {
    status: "success",
    latencyMs: Date.now() - visStart,
    matchedAssets: visualAssetsMatched.size,
    pageImagesAttached: 0,
    details: { directPageOrFigureMatches: directVisualChunks.length }
  };
  const textChunksCount = rrfOutcome.fused.filter(
    (c) => c.chunk.contentType === "text" || c.chunk.contentType === "figure_caption"
  ).length;
  const uniquePagesRetrieved = new Set(rrfOutcome.fused.map((c) => `${c.chunk.docId}:${c.chunk.pageNumber}`));
  diagnostics.counts = {
    retrievedTextChunks: textChunksCount,
    retrievedVisualItems: visualAssetsMatched.size,
    retrievedPages: uniquePagesRetrieved.size,
    retrievedOcrMatches: ocrMatchesCount,
    finalEvidenceItems: 0
  };
  if (rrfOutcome.fused.length === 0) {
    diagnostics.totalLatencyMs = Date.now() - totalStart;
    return {
      result: {
        answer: "The requested information was not found in the selected engineering documents. No matching text, visual diagram descriptions, or OCR passages were retrieved.",
        citations: [],
        keyParameters: [],
        confidenceScore: 0.05,
        informationFound: false,
        suggestedFollowUps: [
          "Verify the target documents are selected in the left sidebar",
          "Try referencing specific technical terms, figure numbers, or page numbers"
        ]
      },
      diagnostics,
      documentsUsed: targetDocs.map((d) => ({ id: d.id, name: d.name }))
    };
  }
  let selectedCandidates = [];
  const rerankStart = Date.now();
  if (!cfg.enableReranker || !config.geminiApiKey) {
    selectedCandidates = rrfOutcome.fused.slice(0, cfg.rerankTopN);
    diagnostics.stages.reranking = {
      status: "skipped",
      latencyMs: 0,
      method: !cfg.enableReranker ? "disabled-using-rrf-order" : "rrf-order-gemini-key-missing",
      inputCandidates: rrfOutcome.fused.length,
      outputCandidates: selectedCandidates.length,
      error: !config.geminiApiKey ? "GEMINI_API_KEY missing: semantic reranking skipped (using RRF/BM25 rank order)." : void 0,
      details: {
        reason: !cfg.enableReranker ? "Reranker disabled in retrieval settings" : "GEMINI_API_KEY not configured on server"
      }
    };
  } else {
    try {
      const rerankRes = await rerankCandidatesWithGemini(
        params.prompt,
        rrfOutcome.fused,
        cfg.rerankTopN
      );
      selectedCandidates = rerankRes.reranked;
      diagnostics.stages.reranking = {
        status: "success",
        latencyMs: Date.now() - rerankStart,
        method: "gemini-semantic-reranker",
        model: rerankRes.modelUsed,
        inputCandidates: Math.min(20, rrfOutcome.fused.length),
        outputCandidates: selectedCandidates.length,
        details: {
          topRerankScore: selectedCandidates[0]?.rerankScore ?? 0
        }
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      selectedCandidates = rrfOutcome.fused.slice(0, cfg.rerankTopN);
      diagnostics.stages.reranking = {
        status: "failed",
        latencyMs: Date.now() - rerankStart,
        method: "gemini-semantic-reranker",
        model: config.geminiRerankModel,
        inputCandidates: Math.min(20, rrfOutcome.fused.length),
        outputCandidates: selectedCandidates.length,
        error: `Reranker failed (${msg}); fell back to top RRF candidates.`,
        details: {}
      };
    }
  }
  diagnostics.counts.finalEvidenceItems = selectedCandidates.length;
  diagnostics.selectedChunks = selectedCandidates.map((c) => ({
    chunkId: c.chunk.id,
    docId: c.chunk.docId,
    docName: c.chunk.docName,
    pageNumber: c.chunk.pageNumber,
    pageEnd: c.chunk.pageEnd,
    contentType: c.chunk.contentType,
    figureNumber: c.chunk.figureNumber,
    imageId: c.chunk.imageId,
    assetUrl: c.chunk.assetUrl,
    thumbUrl: c.chunk.thumbUrl,
    bbox: c.chunk.bbox,
    excerpt: c.chunk.text.slice(0, 260) + (c.chunk.text.length > 260 ? "..." : ""),
    bm25Score: c.bm25Score,
    bm25Rank: c.bm25Rank,
    vectorScore: c.vectorScore,
    vectorRank: c.vectorRank,
    rrfScore: c.rrfScore,
    rerankScore: c.rerankScore,
    rerankRationale: c.rerankRationale,
    matchedTerms: c.matchedTerms.map((m) => m.term)
  }));
  const attachedImages = [];
  const seenImageKeys = /* @__PURE__ */ new Set();
  for (const c of selectedCandidates) {
    if (attachedImages.length >= 4) break;
    if (c.chunk.imageId) {
      const asset = storage.getVisualAssetById(c.chunk.imageId);
      if (asset && !seenImageKeys.has(asset.id)) {
        const buf = storage.readAssetBuffer(asset.docId, asset.fileName);
        if (buf) {
          seenImageKeys.add(asset.id);
          attachedImages.push({
            label: `${asset.docName} Page ${asset.pageNumber}${asset.figureNumber ? ` (${asset.figureNumber})` : ""}`,
            docId: asset.docId,
            docName: asset.docName,
            pageNumber: asset.pageNumber,
            imageId: asset.id,
            fileName: asset.fileName,
            buffer: buf
          });
        }
      }
    }
  }
  if (attachedImages.length === 0 && qu.needsVisualEvidence) {
    for (const c of selectedCandidates) {
      if (attachedImages.length >= 2) break;
      const pageKey = `${c.chunk.docId}:page-${c.chunk.pageNumber}`;
      if (seenImageKeys.has(pageKey)) continue;
      const pageFileName = `page-${c.chunk.pageNumber}.png`;
      const buf = storage.readAssetBuffer(c.chunk.docId, pageFileName);
      if (buf) {
        seenImageKeys.add(pageKey);
        attachedImages.push({
          label: `${c.chunk.docName} Page ${c.chunk.pageNumber} (Full Page)`,
          docId: c.chunk.docId,
          docName: c.chunk.docName,
          pageNumber: c.chunk.pageNumber,
          fileName: pageFileName,
          buffer: buf
        });
      }
    }
  }
  diagnostics.stages.visualRetrieval.pageImagesAttached = attachedImages.length;
  const corpusContext = selectedCandidates.map((c, idx) => {
    const pageLabel = c.chunk.pageEnd > c.chunk.pageNumber ? `Pages ${c.chunk.pageNumber}-${c.chunk.pageEnd}` : `Page ${c.chunk.pageNumber}`;
    return `=== EVIDENCE [${idx + 1}] ===
DOC_ID: ${c.chunk.docId}
DOCUMENT: ${c.chunk.docName}
PAGE_NUMBER: ${c.chunk.pageNumber}
PAGE_LABEL: ${pageLabel}
CONTENT_TYPE: ${c.chunk.contentType}
${c.chunk.figureNumber ? `FIGURE_OR_TABLE: ${c.chunk.figureNumber}
` : ""}${c.chunk.imageId ? `IMAGE_ID: ${c.chunk.imageId}
` : ""}CHUNK_ID: ${c.chunk.id}
CONTENT:
${c.chunk.text}`;
  }).join("\n\n");
  const systemInstruction = `You are ApexEng AI, a senior multimodal engineering document intelligence assistant.
Query Mode: ${params.queryMode || "Comprehensive Answer"}

STRICT GROUNDING & MULTIMODAL RULES:
1. Answer EXCLUSIVELY using the provided text EVIDENCE passages AND any attached diagram/page images. Never fabricate values, standards, figure numbers, or citations.
2. When explaining diagrams, flowcharts, circuits, graphs, or tables, describe component relationships, flow directions, inputs/outputs, and readable values clearly, and explicitly distinguish observed PDF evidence from engineering interpretation.
3. If a diagram, label, or axis value is blurry or unreadable, state that limitation explicitly in "visualLimitations" and in the answer\u2014never guess unreadable numbers.
4. If the evidence does NOT contain the requested information, state clearly that it was not found in the uploaded documents, set "informationFound": false, and keep "confidenceScore" <= 0.25.
5. Every citation MUST use a real DOC_ID, DOCUMENT, PAGE_NUMBER, and CHUNK_ID from the provided EVIDENCE.`;
  const promptParts = [];
  for (const img of attachedImages) {
    promptParts.push({
      inlineData: {
        mimeType: "image/png",
        data: img.buffer.toString("base64")
      }
    });
    promptParts.push({
      text: `[ATTACHED VISUAL IMAGE: ${img.label}]`
    });
  }
  promptParts.push({
    text: `EVIDENCE PASSAGES:
${corpusContext}

USER QUERY:
${params.prompt}`
  });
  const genStart = Date.now();
  const preferredGenModel = attachedImages.length > 0 ? config.geminiVisionModel : config.geminiModel;
  const buildGroundedCitationsFromSelected = () => selectedCandidates.map((c) => {
    const asset = c.chunk.imageId ? storage.getVisualAssetById(c.chunk.imageId) : void 0;
    return {
      docId: c.chunk.docId,
      documentName: c.chunk.docName,
      pageNumber: c.chunk.pageNumber,
      sectionOrPage: c.chunk.pageEnd > c.chunk.pageNumber ? `Pages ${c.chunk.pageNumber}-${c.chunk.pageEnd}` : `Page ${c.chunk.pageNumber}`,
      figureNumber: asset?.figureNumber || c.chunk.figureNumber,
      contentType: c.chunk.contentType,
      excerpt: c.chunk.text.slice(0, 320).trim(),
      visualDescription: asset?.visualDescription || c.chunk.visualDescription,
      ocrText: asset?.ocrText || c.chunk.ocrText,
      chunkId: c.chunk.id,
      imageId: asset?.id || c.chunk.imageId,
      imageUrl: asset ? `/api/assets/${encodeURIComponent(c.chunk.docId)}/${encodeURIComponent(asset.fileName)}` : c.chunk.assetUrl,
      thumbUrl: asset ? `/api/assets/${encodeURIComponent(c.chunk.docId)}/${encodeURIComponent(asset.thumbFileName)}` : c.chunk.thumbUrl,
      pageThumbUrl: `/api/assets/${encodeURIComponent(c.chunk.docId)}/page-${c.chunk.pageNumber}-thumb.png`,
      bbox: asset?.bbox || c.chunk.bbox,
      relevanceScore: Number(
        ((c.rerankScore && c.rerankScore > 0 ? c.rerankScore : c.vectorScore > 0 ? c.vectorScore : c.bm25Score > 0 ? c.bm25Score : c.rrfScore) || 0).toFixed(4)
      )
    };
  });
  const buildExtractiveSummaryResponse = (statusNote) => {
    const queryWords = params.prompt.toLowerCase().split(/[^a-z0-9.+-]+/).filter((w) => w.length >= 3);
    const keyParameters = [];
    const seenParams = /* @__PURE__ */ new Set();
    const sections = [];
    selectedCandidates.slice(0, 4).forEach((c, idx) => {
      const cleanedText = c.chunk.text.replace(/\|/g, " ").replace(/\s+/g, " ").trim();
      const rawSentences = cleanedText.split(/(?<=[.!?])\s+(?=[A-Z(0-9])/).map((s) => s.trim()).filter((s) => s.length >= 25);
      const scoredSentences = rawSentences.map((s, sIdx) => {
        const low = s.toLowerCase();
        let hits = 0;
        for (const w of queryWords) {
          if (low.includes(w)) hits += 1;
        }
        return { s, hits, sIdx };
      });
      scoredSentences.sort((a, b) => b.hits - a.hits || a.sIdx - b.sIdx);
      const bestExcerpt = scoredSentences.length > 0 ? scoredSentences.slice(0, 2).sort((a, b) => a.sIdx - b.sIdx).map((x) => x.s).join(" ") : cleanedText.slice(0, 380);
      const clipped = bestExcerpt.length > 420 ? `${bestExcerpt.slice(0, 420).trim()}...` : bestExcerpt;
      const figTag = c.chunk.figureNumber ? ` (${c.chunk.figureNumber})` : "";
      sections.push(
        `\u2022 **${c.chunk.docName} \u2014 Page ${c.chunk.pageNumber}${figTag}**: ${clipped}`
      );
      const eqMatch = cleanedText.match(/\bEquation\s+\(?(\d+\.\d+)\)?|\((\d+\.\d+)\)/i);
      const eqNum = eqMatch?.[1] || eqMatch?.[2];
      if (eqNum && !seenParams.has(`Eq.${eqNum}`) && keyParameters.length < 4) {
        seenParams.add(`Eq.${eqNum}`);
        keyParameters.push({
          parameter: `Referenced Equation`,
          value: `Equation (${eqNum})`,
          sourcePage: `Page ${c.chunk.pageNumber}`
        });
      }
      if (idx === 0 && c.matchedTerms.length > 0 && !seenParams.has("matched")) {
        seenParams.add("matched");
        keyParameters.push({
          parameter: "Matched Technical Terms",
          value: c.matchedTerms.slice(0, 5).map((m) => m.term).join(", "),
          sourcePage: `Page ${c.chunk.pageNumber}`
        });
      }
    });
    const topPage = selectedCandidates[0]?.chunk.pageNumber ?? 1;
    const topDoc = selectedCandidates[0]?.chunk.docName ?? "selected PDF";
    const followUps = [
      `Summarize equations and assumptions on Page ${topPage} of ${topDoc}`,
      `Show derivations or boundary conditions related to ${queryWords.slice(0, 3).join(" ") || params.prompt}`
    ];
    return {
      answer: `Based on the indexed engineering passages from **${topDoc}** and **${selectedCandidates.length}** verified source section(s):

${sections.join("\n\n")}${statusNote ? `

_${statusNote}_` : ""}`,
      keyParameters,
      followUps
    };
  };
  if (!config.geminiApiKey) {
    diagnostics.stages.generation = {
      status: "skipped",
      latencyMs: 0,
      model: "bm25-extractive-synthesis",
      imagesSentToVision: 0,
      details: { mode: "local-bm25-extractive" }
    };
    diagnostics.totalLatencyMs = Date.now() - totalStart;
    const groundedCitations = buildGroundedCitationsFromSelected();
    const synth = buildExtractiveSummaryResponse();
    return {
      result: {
        answer: synth.answer,
        informationFound: selectedCandidates.length > 0,
        citations: groundedCitations,
        keyParameters: synth.keyParameters,
        confidenceScore: Math.min(0.82, Number((0.45 + selectedCandidates.length * 0.05).toFixed(2))),
        suggestedFollowUps: synth.followUps
      },
      diagnostics,
      documentsUsed: targetDocs.map((d) => ({ id: d.id, name: d.name }))
    };
  }
  try {
    const genRes = await generateContentWithModelFallback(
      preferredGenModel,
      [{ role: "user", parts: promptParts }],
      {
        systemInstruction,
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type2.OBJECT,
          properties: {
            answer: { type: Type2.STRING },
            informationFound: { type: Type2.BOOLEAN },
            visualLimitations: { type: Type2.STRING },
            citations: {
              type: Type2.ARRAY,
              items: {
                type: Type2.OBJECT,
                properties: {
                  docId: { type: Type2.STRING },
                  documentName: { type: Type2.STRING },
                  pageNumber: { type: Type2.INTEGER },
                  sectionOrPage: { type: Type2.STRING },
                  figureNumber: { type: Type2.STRING },
                  contentType: { type: Type2.STRING },
                  excerpt: { type: Type2.STRING },
                  chunkId: { type: Type2.STRING }
                },
                required: ["documentName", "pageNumber", "sectionOrPage", "excerpt"]
              }
            },
            keyParameters: {
              type: Type2.ARRAY,
              items: {
                type: Type2.OBJECT,
                properties: {
                  parameter: { type: Type2.STRING },
                  value: { type: Type2.STRING },
                  sourcePage: { type: Type2.STRING }
                },
                required: ["parameter", "value"]
              }
            },
            confidenceScore: { type: Type2.NUMBER },
            suggestedFollowUps: {
              type: Type2.ARRAY,
              items: { type: Type2.STRING }
            }
          },
          required: [
            "answer",
            "informationFound",
            "citations",
            "keyParameters",
            "confidenceScore",
            "suggestedFollowUps"
          ]
        }
      }
    );
    diagnostics.stages.generation = {
      status: "success",
      latencyMs: Date.now() - genStart,
      model: genRes.modelUsed,
      imagesSentToVision: attachedImages.length,
      details: {
        evidenceChunksProvided: selectedCandidates.length,
        queryMode: params.queryMode || "Comprehensive Answer"
      }
    };
    const rawParsed = JSON.parse(genRes.text);
    const chunkById = new Map(selectedCandidates.map((c) => [c.chunk.id, c]));
    const docByName = new Map(targetDocs.map((d) => [d.name, d]));
    const validCitations = [];
    for (const cite of rawParsed.citations || []) {
      const matchedCandidate = cite.chunkId ? chunkById.get(cite.chunkId) : void 0;
      const matchedDoc = cite.docId && targetDocs.find((d) => d.id === cite.docId) || matchedCandidate && targetDocs.find((d) => d.id === matchedCandidate.chunk.docId) || docByName.get(cite.documentName);
      if (!matchedDoc && !matchedCandidate) continue;
      const docId = matchedDoc?.id || matchedCandidate.chunk.docId;
      const pageNumber = matchedCandidate?.chunk.pageNumber ?? (typeof cite.pageNumber === "number" && cite.pageNumber > 0 ? cite.pageNumber : 1);
      const asset = matchedCandidate?.chunk.imageId ? storage.getVisualAssetById(matchedCandidate.chunk.imageId) : void 0;
      const contentType = matchedCandidate?.chunk.contentType || cite.contentType || "text";
      const bbox = asset?.bbox || matchedCandidate?.chunk.bbox;
      validCitations.push({
        docId,
        documentName: matchedDoc?.name || matchedCandidate?.chunk.docName || cite.documentName,
        pageNumber,
        sectionOrPage: cite.sectionOrPage || `Page ${pageNumber}`,
        figureNumber: asset?.figureNumber || matchedCandidate?.chunk.figureNumber || cite.figureNumber,
        contentType,
        excerpt: cite.excerpt || matchedCandidate?.chunk.text.slice(0, 220) || "",
        visualDescription: asset?.visualDescription || matchedCandidate?.chunk.visualDescription,
        ocrText: asset?.ocrText || matchedCandidate?.chunk.ocrText,
        chunkId: matchedCandidate?.chunk.id || cite.chunkId,
        imageId: asset?.id || matchedCandidate?.chunk.imageId,
        imageUrl: asset ? `/api/assets/${encodeURIComponent(docId)}/${encodeURIComponent(asset.fileName)}` : matchedCandidate?.chunk.assetUrl,
        thumbUrl: asset ? `/api/assets/${encodeURIComponent(docId)}/${encodeURIComponent(asset.thumbFileName)}` : matchedCandidate?.chunk.thumbUrl,
        pageThumbUrl: `/api/assets/${encodeURIComponent(docId)}/page-${pageNumber}-thumb.png`,
        bbox,
        relevanceScore: matchedCandidate?.rerankScore ?? matchedCandidate?.vectorScore ?? matchedCandidate?.rrfScore
      });
    }
    const rawConf = typeof rawParsed.confidenceScore === "number" ? rawParsed.confidenceScore : 0.5;
    const clampedConf = Math.max(0, Math.min(1, rawConf));
    diagnostics.totalLatencyMs = Date.now() - totalStart;
    const pendingVisualNote = qu.needsVisualEvidence && docsWithPendingVisuals.length > 0 ? `Visual/diagram indexing is still underway in the background for: ${docsWithPendingVisuals.map((d) => d.name).join(", ")}. This answer uses currently available text and completed visual chunks.` : void 0;
    const combinedLimitations = [pendingVisualNote, rawParsed.visualLimitations].filter(Boolean).join(" ") || void 0;
    return {
      result: {
        answer: rawParsed.answer || "No answer generated.",
        informationFound: Boolean(rawParsed.informationFound),
        visualLimitations: combinedLimitations,
        citations: validCitations,
        keyParameters: Array.isArray(rawParsed.keyParameters) ? rawParsed.keyParameters : [],
        confidenceScore: Number(clampedConf.toFixed(2)),
        suggestedFollowUps: Array.isArray(rawParsed.suggestedFollowUps) ? rawParsed.suggestedFollowUps.slice(0, 4) : []
      },
      diagnostics,
      documentsUsed: targetDocs.map((d) => ({ id: d.id, name: d.name }))
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    diagnostics.stages.generation = {
      status: "failed",
      latencyMs: Date.now() - genStart,
      model: preferredGenModel,
      imagesSentToVision: attachedImages.length,
      error: msg,
      details: {}
    };
    diagnostics.totalLatencyMs = Date.now() - totalStart;
    if (selectedCandidates.length > 0) {
      const groundedCitations = buildGroundedCitationsFromSelected();
      const extractiveSummary = selectedCandidates.slice(0, 4).map(
        (c, i) => `[${i + 1}] **${c.chunk.docName} \u2014 Page ${c.chunk.pageNumber}** (${vectorCandidates.length > 0 ? "Hybrid" : "BM25"} score ${(c.vectorScore || c.bm25Score).toFixed(2)}):
${c.chunk.text.slice(0, 420).trim()}${c.chunk.text.length > 420 ? "..." : ""}`
      ).join("\n\n");
      return {
        result: {
          answer: `**Retrieved Source Evidence (Gemini Answer Synthesis Unavailable: ${msg})**

Retrieval succeeded (${vectorCandidates.length > 0 ? "BM25 + Qdrant Vector + RRF" : "BM25 lexical search"}), returning **${selectedCandidates.length}** verified source passage(s):

${extractiveSummary}`,
          informationFound: true,
          visualLimitations: `Gemini generation failed (${msg}). Displaying retrieved PDF passages with exact page citations.`,
          citations: groundedCitations,
          keyParameters: [],
          confidenceScore: Math.min(0.65, Number((0.35 + selectedCandidates.length * 0.05).toFixed(2))),
          suggestedFollowUps: []
        },
        diagnostics,
        documentsUsed: targetDocs.map((d) => ({ id: d.id, name: d.name }))
      };
    }
    throw new Error(`Answer generation failed: ${msg}`);
  }
}

// server.ts
var __filename = fileURLToPath2(import.meta.url);
var __dirname = path7.dirname(__filename);
storage.init();
bm25Index.init();
var app = express();
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ limit: "10mb", extended: true }));
var upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.maxFileSizeBytes,
    files: 10
  },
  fileFilter: (_req, file, cb) => {
    const ext = path7.extname(file.originalname || "").toLowerCase();
    const isPdfMime = file.mimetype === "application/pdf" || file.mimetype === "application/x-pdf";
    if (ext !== ".pdf" && !isPdfMime) {
      cb(new Error(`Unsupported file "${file.originalname}". Only PDF files (.pdf) are supported.`));
      return;
    }
    cb(null, true);
  }
});
var lastQueryDiagnostics = null;
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
app.post("/api/config/gemini-key", async (req, res) => {
  try {
    const cleaned = cleanApiKey(typeof req.body?.apiKey === "string" ? req.body.apiKey : "");
    if (!cleaned) {
      return res.status(400).json({
        success: false,
        status: "KEY_MISSING",
        error: "A valid non-empty Gemini API key is required."
      });
    }
    const testClient = new GoogleGenAI2({ apiKey: cleaned });
    try {
      await testClient.models.embedContent({
        model: config.geminiEmbeddingModel,
        contents: ["apexeng key check"],
        config: {
          taskType: "RETRIEVAL_QUERY",
          outputDimensionality: config.geminiEmbeddingDim
        }
      });
    } catch (probeErr) {
      const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
      const isAuthErr = /api[_\s]?key|api_key_invalid|invalid.*key|unauthorized|permission_denied|401|403/i.test(
        msg
      );
      if (isAuthErr) {
        return res.status(400).json({
          success: false,
          status: "KEY_INVALID",
          error: `Gemini API rejected this key: ${msg}`
        });
      }
      try {
        await testClient.models.list({ config: { pageSize: 1 } });
      } catch (listErr) {
        const lm = listErr instanceof Error ? listErr.message : String(listErr);
        const listAuthErr = /api[_\s]?key|api_key_invalid|invalid.*key|unauthorized|permission_denied|401|403/i.test(
          lm
        );
        if (listAuthErr) {
          return res.status(400).json({
            success: false,
            status: "KEY_INVALID",
            error: `Gemini API rejected this key: ${lm}`
          });
        }
      }
    }
    saveGeminiApiKeyToEnvLocal(cleaned);
    reloadConfig();
    const gemini = await checkGeminiStatus(true);
    return res.json({
      success: true,
      status: gemini.state,
      gemini,
      savedTo: getBackendEnvStatus().recommendedEnvFile
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to save Gemini API key";
    return res.status(500).json({ success: false, error: msg });
  }
});
app.get("/api/config/status", async (req, res) => {
  const forceProbe = req.query.probe === "1" || req.query.probe === "true";
  const [gemini, qdrant] = await Promise.all([
    checkGeminiStatus(forceProbe),
    qdrantStore.getStatus()
  ]);
  res.json({
    success: true,
    port: config.port,
    environment: config.nodeEnv,
    env: getBackendEnvStatus(),
    gemini,
    qdrant,
    configInstructions: gemini.state === "KEY_MISSING" || gemini.state === "KEY_INVALID" ? `Add GEMINI_API_KEY="YOUR_KEY" to ${gemini.configSources.recommendedEnvFile} (or .env) and click Resume.` : void 0,
    pipelineDefaults: resolvePipelineConfig(),
    retrievalDefaults: resolveRetrievalConfig(),
    storage: {
      dataDir: config.dataDir,
      writable: fs4.existsSync(config.dataDir)
    }
  });
});
app.get("/api/diagnostics/gemini", async (_req, res) => {
  reloadConfig();
  const envStatus = getBackendEnvStatus();
  const gemini = await checkGeminiStatus(true);
  const keyState = envStatus.geminiKeyNonEmpty ? "KEY_DETECTED" : "KEY_MISSING";
  const status = gemini.state === "CONNECTED" ? "CONNECTED" : gemini.state === "KEY_MISSING" ? "KEY_MISSING" : gemini.state === "KEY_INVALID" ? "KEY_INVALID" : gemini.authOk ? "API_UNAVAILABLE" : "API_UNAVAILABLE";
  res.json({
    success: true,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    status,
    detailedState: gemini.state,
    keyState,
    supportedStates: ["KEY_MISSING", "KEY_DETECTED", "KEY_INVALID", "API_UNAVAILABLE", "CONNECTED"],
    geminiKeyExists: envStatus.geminiKeyPresent,
    geminiKeyNonEmpty: envStatus.geminiKeyNonEmpty,
    geminiKeySource: envStatus.geminiKeySource,
    authSucceeded: gemini.authOk,
    dotenvLoaded: envStatus.envLoadedCorrectly,
    importOrderInitializedFirst: true,
    projectRoot: envStatus.projectRoot,
    backendWorkingDirectory: envStatus.cwd,
    envFilesChecked: envStatus.envFilesChecked.map((f) => ({
      label: f.label,
      path: f.path,
      exists: f.exists,
      loaded: f.loaded,
      hasGeminiKey: f.hasGeminiKey,
      hasNonEmptyGeminiKey: f.hasNonEmptyGeminiKey
    })),
    recommendedEnvFile: envStatus.recommendedEnvFile,
    models: {
      embedding: {
        model: gemini.embeddingModelStatus.model,
        dimensions: config.geminiEmbeddingDim,
        supportedBySdk: true,
        available: gemini.embeddingModelStatus.available,
        verifiedDimensions: gemini.embeddingModelStatus.dimensions,
        error: gemini.embeddingModelStatus.error
      },
      vision: {
        model: gemini.visionModelStatus.model,
        supportedBySdk: true,
        available: gemini.visionModelStatus.available,
        error: gemini.visionModelStatus.error
      },
      generation: {
        model: gemini.generationModel,
        supportedBySdk: true
      }
    },
    error: gemini.error,
    actionRequired: keyState === "KEY_MISSING" ? `Add GEMINI_API_KEY="YOUR_REAL_KEY" to ${envStatus.recommendedEnvFile} (or .env) and restart the server (or call this endpoint again).` : status !== "CONNECTED" ? `Check error details: ${gemini.error || gemini.state}` : void 0
  });
});
app.get("/api/diagnostics", async (_req, res) => {
  reloadConfig();
  const envStatus = getBackendEnvStatus();
  const [gemini, qdrantStatus] = await Promise.all([
    checkGeminiStatus(true),
    qdrantStore.getStatus()
  ]);
  const bm25Stats = bm25Index.getStats();
  const docs = storage.getDocuments();
  res.json({
    success: true,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    port: config.port,
    environment: config.nodeEnv,
    geminiKeyExists: envStatus.geminiKeyPresent,
    geminiKeyNonEmpty: envStatus.geminiKeyNonEmpty,
    geminiState: gemini.state,
    geminiAuthSucceeded: gemini.authOk,
    embeddingModelAvailable: gemini.embeddingModelStatus.available,
    visionModelAvailable: gemini.visionModelStatus.available,
    qdrantConnected: qdrantStatus.connected,
    envLoadedCorrectly: envStatus.envLoadedCorrectly,
    env: envStatus,
    gemini,
    qdrant: qdrantStatus,
    bm25: bm25Stats,
    documents: {
      total: docs.length,
      textIndexed: docs.filter((d) => d.bm25Indexed).length,
      embeddingsPending: docs.filter((d) => d.bm25Indexed && !d.textIndexed).length,
      embeddingsComplete: docs.filter((d) => d.textIndexed).length,
      multimodalComplete: docs.filter((d) => d.multimodalStatus === "completed").length,
      failed: docs.filter((d) => d.status === "failed").length
    },
    storage: {
      dataDir: config.dataDir,
      writable: fs4.existsSync(config.dataDir)
    }
  });
});
app.get("/api/health", async (req, res) => {
  const forceProbe = req.query.probe === "1" || req.query.probe === "true";
  const [gemini, qdrantStatus] = await Promise.all([
    checkGeminiStatus(forceProbe),
    qdrantStore.getStatus()
  ]);
  const bm25Stats = bm25Index.getStats();
  const docs = storage.getDocuments();
  const chunks = storage.getChunks();
  const visualAssets = storage.getVisualAssets();
  const isHealthy = qdrantStatus.connected && gemini.state === "CONNECTED";
  const pendingJobs = docs.filter((d) => d.status !== "indexed" && d.status !== "text_indexed").map((d) => {
    const pendingStages = [];
    if (!d.bm25Indexed) pendingStages.push("Text & BM25");
    if (config.geminiApiKey && !d.textIndexed) pendingStages.push("Embeddings & Qdrant");
    if (config.geminiApiKey && d.multimodalStatus !== "completed" && d.multimodalStatus !== "skipped") {
      pendingStages.push("Multimodal Visuals");
    }
    return {
      docId: d.id,
      docName: d.name,
      status: d.status,
      pendingStages,
      error: d.error
    };
  }).filter((j) => j.pendingStages.length > 0);
  res.json({
    success: true,
    status: isHealthy ? "healthy" : "degraded",
    port: config.port,
    environment: config.nodeEnv,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    gemini,
    qdrant: qdrantStatus,
    bm25: bm25Stats,
    documents: {
      total: docs.length,
      indexed: docs.filter((d) => d.status === "indexed").length,
      textIndexed: docs.filter((d) => d.textIndexed).length,
      bm25Indexed: docs.filter((d) => d.bm25Indexed).length,
      embeddingsPending: docs.filter(
        (d) => d.bm25Indexed && !d.textIndexed && (Boolean(d.stageErrors?.embeddingsGenerated) || Boolean(config.geminiApiKey))
      ).length,
      multimodalComplete: docs.filter((d) => d.multimodalStatus === "completed").length,
      processing: docs.filter(
        (d) => [
          "queued",
          "extracting",
          "chunking",
          "indexing_bm25",
          "embedding",
          "indexing_qdrant",
          "detecting_visuals",
          "rendering_visuals",
          "ocr_processing",
          "vision_analyzing",
          "verifying"
        ].includes(d.status)
      ).length,
      ocrRequired: docs.filter((d) => d.status === "ocr_required").length,
      failed: docs.filter((d) => d.status === "failed").length,
      totalChunks: chunks.length,
      totalVisualAssets: visualAssets.length,
      totalVectors: qdrantStatus.pointsCount
    },
    pendingJobs,
    storage: {
      dataDir: config.dataDir,
      writable: fs4.existsSync(config.dataDir)
    }
  });
});
app.get("/api/documents", (_req, res) => {
  const docs = storage.getDocuments();
  res.json({ success: true, documents: docs });
});
app.get("/api/documents/:id", (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: "Document not found" });
  }
  const chunks = storage.getChunks([doc.id]);
  const visualAssets = storage.getVisualAssets([doc.id]);
  res.json({
    success: true,
    document: doc,
    chunksSummary: {
      count: chunks.length,
      totalTokens: chunks.reduce((acc, c) => acc + c.tokenCount, 0),
      pagesCovered: Array.from(new Set(chunks.map((c) => c.pageNumber))).sort((a, b) => a - b)
    },
    visualAssets
  });
});
app.get("/api/documents/:id/assets", (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: "Document not found" });
  }
  const assets = storage.getVisualAssets([doc.id]);
  res.json({
    success: true,
    docId: doc.id,
    assets: assets.map((a) => ({
      ...a,
      imageUrl: `/api/assets/${encodeURIComponent(doc.id)}/${encodeURIComponent(a.fileName)}`,
      thumbUrl: `/api/assets/${encodeURIComponent(doc.id)}/${encodeURIComponent(a.thumbFileName)}`
    }))
  });
});
app.get("/api/assets/:docId/:fileName", async (req, res) => {
  const docId = path7.basename(req.params.docId);
  const fileName = path7.basename(req.params.fileName);
  if (!fileName.toLowerCase().endsWith(".png")) {
    return res.status(400).json({ success: false, error: "Invalid asset extension" });
  }
  const assetPath = storage.getAssetFilePath(docId, fileName);
  if (fs4.existsSync(assetPath)) {
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.sendFile(assetPath);
  }
  const thumbMatch = fileName.match(/^page-(\d+)-thumb\.png$/);
  if (thumbMatch) {
    const doc = storage.getDocumentById(docId);
    if (doc) {
      const pdfBuffer = storage.readPdfBuffer(doc.storedFileName);
      if (pdfBuffer) {
        try {
          const pageNum = parseInt(thumbMatch[1], 10);
          const buf = await renderSinglePageThumbnailOnDemand(pdfBuffer, docId, pageNum);
          if (buf) {
            res.setHeader("Content-Type", "image/png");
            res.setHeader("Cache-Control", "public, max-age=3600");
            return res.send(buf);
          }
        } catch (err) {
          console.warn(`[Assets] On-demand thumbnail error (${docId} pg ${thumbMatch[1]}):`, err);
        }
      }
    }
  }
  return res.status(404).json({ success: false, error: "Visual asset not found" });
});
app.get("/api/documents/:id/status", (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: "Document not found" });
  }
  res.json({
    success: true,
    id: doc.id,
    jobId: doc.jobId,
    name: doc.name,
    status: doc.status,
    progress: doc.progress,
    statusMessage: doc.statusMessage,
    pageCount: doc.pageCount,
    chunkCount: doc.chunkCount,
    textChunkCount: doc.textChunkCount,
    visualChunkCount: doc.visualChunkCount,
    ocrChunkCount: doc.ocrChunkCount,
    visualAssetCount: doc.visualAssetCount,
    visionAnalyzedCount: doc.visionAnalyzedCount,
    embeddedChunkCount: doc.embeddedChunkCount,
    ocrRequired: doc.ocrRequired,
    error: doc.error,
    metrics: doc.metrics,
    embeddingModel: doc.embeddingModel,
    embeddingDimensions: doc.embeddingDimensions
  });
});
app.get("/api/jobs", (_req, res) => {
  res.json({ success: true, jobs: jobManager.listJobs() });
});
app.get("/api/jobs/:jobId", (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: "Job not found" });
  }
  const doc = storage.getDocumentById(job.docId);
  res.json({ success: true, job, document: doc });
});
app.get("/api/jobs/:jobId/events", (req, res) => {
  const jobId = req.params.jobId;
  const job = jobManager.getJob(jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: "Job not found" });
  }
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  const initialDoc = storage.getDocumentById(job.docId);
  res.write(`data: ${JSON.stringify({ job, document: initialDoc })}

`);
  const unsubscribe = jobManager.subscribe(jobId, (payload) => {
    res.write(`data: ${JSON.stringify(payload)}

`);
    if (payload.job && (payload.job.state === "completed" || payload.job.state === "failed" || payload.job.state === "cancelled")) {
      unsubscribe();
      res.end();
    }
  });
  req.on("close", () => {
    unsubscribe();
  });
});
app.post("/api/jobs/:jobId/cancel", (req, res) => {
  const cancelled = jobManager.cancelJob(req.params.jobId);
  if (!cancelled) {
    return res.status(404).json({ success: false, error: "Job not found" });
  }
  res.json({ success: true, job: cancelled });
});
app.get("/api/documents/:id/file", (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: "Document not found" });
  }
  const filePath = storage.getPdfFilePath(doc.storedFileName);
  if (!fs4.existsSync(filePath)) {
    return res.status(404).json({ success: false, error: "Stored PDF file is missing on disk" });
  }
  const isDownload = req.query.download === "1" || req.query.download === "true";
  const safeFileName = doc.name.replace(/["\r\n]/g, "_");
  res.setHeader("Content-Type", doc.mimeType || "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `${isDownload ? "attachment" : "inline"}; filename="${safeFileName}"`
  );
  res.sendFile(filePath);
});
var handleUploadMiddleware = upload.fields([
  { name: "file", maxCount: 1 },
  { name: "files", maxCount: 10 }
]);
app.post("/api/documents/upload", (req, res) => {
  handleUploadMiddleware(req, res, async (uploadErr) => {
    if (uploadErr) {
      return res.status(400).json({
        success: false,
        error: uploadErr.message || "File upload validation failed"
      });
    }
    try {
      const filesMap = req.files || {};
      const uploadedFiles = [...filesMap.file || [], ...filesMap.files || []];
      if (uploadedFiles.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'At least one PDF file is required (multipart field "file" or "files").'
        });
      }
      const category = typeof req.body?.category === "string" && req.body.category.trim() ? req.body.category.trim() : "Engineering Specifications";
      const customSummary = typeof req.body?.summary === "string" ? req.body.summary.trim() : "";
      const waitForIndex = req.body?.sync === "true" || req.query.sync === "true";
      let pipelineConfig;
      if (typeof req.body?.pipelineConfig === "string" && req.body.pipelineConfig.trim()) {
        try {
          pipelineConfig = JSON.parse(req.body.pipelineConfig);
        } catch {
        }
      }
      const modeRaw = req.body?.processingMode || pipelineConfig?.processingMode;
      const processingMode = modeRaw === "fast" || modeRaw === "balanced" || modeRaw === "complete" ? modeRaw : config.defaultProcessingMode;
      pipelineConfig = { ...pipelineConfig, processingMode };
      const createdDocs = [];
      const jobIds = [];
      const duplicates = [];
      const errors = [];
      for (const file of uploadedFiles) {
        if (file.buffer.length < 8 || !file.buffer.subarray(0, 8).toString("latin1").includes("%PDF-")) {
          errors.push({
            fileName: file.originalname,
            error: "Invalid PDF file signature (%PDF- header missing)."
          });
          continue;
        }
        const sha256 = crypto5.createHash("sha256").update(file.buffer).digest("hex");
        const dup = storage.findDocumentBySha256(sha256);
        if (dup) {
          duplicates.push({
            fileName: file.originalname,
            existingDocId: dup.id,
            existingName: dup.name
          });
          continue;
        }
        const docId = `doc-${Date.now()}-${crypto5.randomBytes(3).toString("hex")}`;
        const storedFileName = `${docId}.pdf`;
        storage.savePdfBuffer(storedFileName, file.buffer);
        const newDoc = {
          id: docId,
          name: file.originalname,
          category,
          uploadDate: (/* @__PURE__ */ new Date()).toISOString().split("T")[0],
          createdAt: (/* @__PURE__ */ new Date()).toISOString(),
          size: formatBytes(file.size),
          sizeBytes: file.size,
          pageCount: 0,
          summary: customSummary || `Engineering PDF: ${file.originalname}`,
          sha256,
          mimeType: "application/pdf",
          storedFileName,
          processingMode,
          status: "queued",
          statusMessage: `PDF uploaded (${processingMode} mode). Queued for text-first extraction...`,
          progress: 2,
          textIndexed: false,
          bm25Indexed: false,
          multimodalStatus: "pending",
          chunkCount: 0,
          textChunkCount: 0,
          visualChunkCount: 0,
          ocrChunkCount: 0,
          visualAssetCount: 0,
          visionAnalyzedCount: 0,
          pageImagesGenerated: 0,
          embeddedChunkCount: 0,
          isScannedPdf: false,
          ocrRequired: false,
          ocrProcessed: false
        };
        storage.upsertDocument(newDoc);
        if (waitForIndex) {
          const indexedDoc = await processAndIndexDocument(docId, file.buffer, {
            pipelineConfig
          });
          createdDocs.push(indexedDoc);
        } else {
          const job = jobManager.enqueue({ docId, mode: "resume", pipelineConfig });
          jobIds.push(job.jobId);
          createdDocs.push(storage.getDocumentById(docId));
        }
      }
      if (createdDocs.length === 0 && duplicates.length > 0 && errors.length === 0) {
        return res.status(409).json({
          success: false,
          error: `Duplicate PDF detected: "${duplicates[0].fileName}" matches already uploaded document "${duplicates[0].existingName}".`,
          duplicates
        });
      }
      if (createdDocs.length === 0 && errors.length > 0) {
        return res.status(400).json({
          success: false,
          error: errors.map((e) => `${e.fileName}: ${e.error}`).join("; "),
          errors
        });
      }
      return res.status(201).json({
        success: true,
        jobId: jobIds[0],
        jobIds,
        document: createdDocs[0],
        documents: createdDocs,
        duplicates,
        errors
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Failed to upload document";
      return res.status(500).json({ success: false, error: msg });
    }
  });
});
app.post("/api/documents/:id/reindex", async (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: "Document not found" });
  }
  const pdfBuffer = storage.readPdfBuffer(doc.storedFileName);
  if (!pdfBuffer) {
    return res.status(404).json({ success: false, error: "Original PDF file missing on disk" });
  }
  const requestedMode = req.body?.mode;
  const allowedModes = [
    "resume",
    "retry_failed_pages",
    "retry_embeddings",
    "retry_qdrant",
    "retry_vision",
    "full"
  ];
  const mode = allowedModes.includes(requestedMode) ? requestedMode : "resume";
  const pipelineConfig = {
    ...req.body?.pipelineConfig || {},
    ...req.body?.chunkSizeTokens ? { chunkSizeTokens: Number(req.body.chunkSizeTokens) } : {},
    ...req.body?.chunkOverlapTokens ? { chunkOverlapTokens: Number(req.body.chunkOverlapTokens) } : {}
  };
  reloadConfig();
  const geminiStatus = mode !== "retry_qdrant" ? await checkGeminiStatus(true) : void 0;
  if (req.body?.sync === true) {
    const updated = await processAndIndexDocument(doc.id, pdfBuffer, {
      mode,
      pipelineConfig
    });
    return res.json({
      success: updated.status === "indexed" || updated.status === "text_indexed",
      document: updated,
      geminiStatus
    });
  }
  const job = jobManager.enqueue({ docId: doc.id, mode, pipelineConfig });
  return res.json({
    success: true,
    jobId: job.jobId,
    message: `Indexing job started (${mode})`,
    document: storage.getDocumentById(doc.id),
    geminiStatus
  });
});
app.post("/api/documents/:id/cancel", (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: "Document not found" });
  }
  const job = jobManager.cancelByDocId(doc.id);
  if (!job) {
    return res.status(400).json({ success: false, error: "No active job found for this document" });
  }
  res.json({ success: true, job, document: storage.getDocumentById(doc.id) });
});
app.delete("/api/documents/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const existing = storage.getDocumentById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: "Document not found" });
    }
    jobManager.cancelByDocId(id);
    let vectorCleanupWarning;
    try {
      await qdrantStore.deleteByDocId(id);
    } catch (err) {
      vectorCleanupWarning = err instanceof Error ? err.message : String(err);
      console.warn(`[Delete] Vector cleanup warning for ${id}:`, vectorCleanupWarning);
    }
    bm25Index.removeDocument(id);
    storage.deleteDocument(id);
    res.json({
      success: true,
      message: `Document "${existing.name}" and its associated chunks & visual assets were deleted.`,
      vectorCleanupWarning
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Failed to delete document";
    res.status(500).json({ success: false, error: msg });
  }
});
app.post("/api/rag/bm25-search", (req, res) => {
  const { query, selectedDocIds, topK, k1, b } = req.body || {};
  if (!query || typeof query !== "string" || !query.trim()) {
    return res.status(400).json({ success: false, error: "Query string is required." });
  }
  const result = bm25Index.search(query.trim(), {
    docIds: Array.isArray(selectedDocIds) ? selectedDocIds : void 0,
    topK: typeof topK === "number" ? topK : 10,
    k1: typeof k1 === "number" ? k1 : void 0,
    b: typeof b === "number" ? b : void 0
  });
  res.json({
    success: true,
    ...result
  });
});
app.post("/api/rag/query", async (req, res) => {
  try {
    const { prompt, selectedDocIds, queryMode, retrievalConfig } = req.body || {};
    if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
      return res.status(400).json({ success: false, error: "A non-empty query prompt is required." });
    }
    if (selectedDocIds !== void 0 && !Array.isArray(selectedDocIds)) {
      return res.status(400).json({ success: false, error: "selectedDocIds must be an array of document IDs." });
    }
    const ragOutcome = await runHybridRAGQuery({
      prompt: prompt.trim(),
      selectedDocIds,
      queryMode,
      retrievalConfig
    });
    lastQueryDiagnostics = ragOutcome.diagnostics;
    res.json({
      success: true,
      result: ragOutcome.result,
      diagnostics: ragOutcome.diagnostics,
      documentsUsed: ragOutcome.documentsUsed
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Failed to process Hybrid RAG query";
    console.error("[RAG Query Error]:", error);
    res.status(500).json({ success: false, error: msg });
  }
});
app.get("/api/rag/diagnostics", async (_req, res) => {
  const qdrant = await qdrantStore.getStatus();
  res.json({
    success: true,
    defaults: resolveRetrievalConfig(),
    pipelineDefaults: resolvePipelineConfig(),
    bm25: bm25Index.getStats(),
    qdrant,
    lastQuery: lastQueryDiagnostics
  });
});
async function startServer() {
  try {
    if (config.nodeEnv !== "production") {
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa"
      });
      app.use(vite.middlewares);
    } else {
      const distDir = path7.resolve(__dirname, "dist");
      const indexHtml = path7.join(distDir, "index.html");
      if (!fs4.existsSync(indexHtml)) {
        throw new Error(
          `Production dist/index.html not found at ${indexHtml}. Run "npm run build" first.`
        );
      }
      app.use(express.static(distDir));
      app.get("*", (_req, res) => {
        res.sendFile(indexHtml);
      });
    }
    const server = app.listen(config.port, "0.0.0.0", () => {
      console.log(
        `ApexEng AI server listening on http://0.0.0.0:${config.port} (local: http://localhost:${config.port})`
      );
      console.log(
        `[Config] Env: ${config.nodeEnv} | Env files loaded: ${config.envFilesLoaded.length > 0 ? config.envFilesLoaded.join(", ") : "none"} | Gemini Key: ${config.geminiApiKey ? "configured" : "MISSING"} | Model: ${config.geminiModel} | Embedding: ${config.geminiEmbeddingModel} (${config.geminiEmbeddingDim}d) | Qdrant: ${config.qdrantUrl}/${config.qdrantCollection}`
      );
      void Promise.all([checkGeminiStatus(true), qdrantStore.getStatus()]).then(([g, q]) => {
        console.log(
          `[Startup Probe] Gemini=${g.state} (embed=${g.embeddingModelStatus.available ? "OK" : "UNAVAILABLE"}, vision=${g.visionModelStatus.available ? "OK" : "UNAVAILABLE"}) | Qdrant=${q.connected ? `OK (${q.pointsCount} pts)` : `UNAVAILABLE (${q.error || "offline"})`}`
        );
        if (g.state === "KEY_MISSING") {
          console.log(
            `[Config Hint] Add GEMINI_API_KEY="YOUR_KEY" to ${config.recommendedEnvFile} and restart (or click Resume) to enable Gemini embeddings, Vision, and answers.`
          );
        }
      }).catch((probeErr) => {
        console.warn("[Startup Probe Error]:", probeErr);
      });
    });
    server.on("error", (err) => {
      console.error(`[Startup Error] Failed to bind port ${config.port}:`, err.message);
      process.exit(1);
    });
  } catch (err) {
    console.error("[Startup Fatal Error]:", err);
    process.exit(1);
  }
}
startServer();
