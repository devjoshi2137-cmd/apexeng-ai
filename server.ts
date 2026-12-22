import './server/env.js';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { bm25Index } from './server/bm25.js';
import { config, reloadConfig } from './server/config.js';
import { checkGeminiStatus } from './server/embeddings.js';
import {
  cleanApiKey,
  getBackendEnvStatus,
  saveGeminiApiKeyToEnvLocal,
  savePineconeConfigToEnvLocal,
  saveQdrantConfigToEnvLocal,
} from './server/env.js';
import { GoogleGenAI } from '@google/genai';
import { Pinecone } from '@pinecone-database/pinecone';
import { QdrantClient } from '@qdrant/js-client-rest';
import {
  processAndIndexDocument,
  resolvePipelineConfig,
  type IndexingMode,
} from './server/indexer.js';
import { jobManager } from './server/jobManager.js';
import { extractPineconeDenseFieldInfo, pineconeStore } from './server/pinecone.js';
import { normalizeQdrantUrl, qdrantStore } from './server/qdrant.js';
import { resolveRetrievalConfig, runHybridRAGQuery } from './server/ragPipeline.js';
import { storage } from './server/storage.js';
import {
  ALLOWED_SPREADSHEET_EXTS,
  extractSpreadsheetDocument,
  isSpreadsheetFilenameOrMime,
} from './server/spreadsheetExtractor.js';
import {
  extractYouTubeDocument,
  parseYouTubeUrl,
} from './server/youtubeExtractor.js';
import {
  deleteVectorsFromConfiguredStores,
  getVectorBackendStatuses,
} from './server/vectorStore.js';
import type { EngineeringDoc, PipelinePerformanceConfig, RetrievalDiagnostics } from './server/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Initialize persistent storage and BM25 index safely on startup
let storageReady = false;
try {
  storage.init();
  bm25Index.init();
  storageReady = true;
} catch (initErr) {
  console.error('[Startup] Non-fatal storage/BM25 initialization warning:', initErr);
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// Lightweight Render health endpoints: MUST NOT depend on Gemini, Pinecone, or Qdrant availability
app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    status: 'ok',
    service: 'apexeng-ai',
    port: config.port,
    environment: config.nodeEnv,
    uptimeSec: Math.round(process.uptime()),
    memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    storageReady,
  });
});

app.get('/readyz', (_req, res) => {
  res.status(200).json({
    ok: true,
    ready: storageReady,
    documentsCount: storage.getDocuments().length,
    bm25Chunks: bm25Index.getStats().totalChunks,
  });
});

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);

const SPREADSHEET_MIME_MAP: Record<string, string> = {
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12',
  '.xlsb': 'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
  '.xls': 'application/vnd.ms-excel',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
};

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      try {
        cb(null, storage.getTempUploadsDir());
      } catch (err) {
        cb(err instanceof Error ? err : new Error(String(err)), '');
      }
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '.pdf').toLowerCase();
      const safeExt =
        ext === '.pdf' || ALLOWED_IMAGE_EXTS.has(ext) || ALLOWED_SPREADSHEET_EXTS.has(ext) ? ext : '.bin';
      cb(null, `upload-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${safeExt}`);
    },
  }),
  limits: {
    fileSize: config.maxFileSizeBytes,
    files: 10,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const isPdfMime = file.mimetype === 'application/pdf' || file.mimetype === 'application/x-pdf';
    const isImageMime =
      typeof file.mimetype === 'string' &&
      /^image\/(png|jpeg|jpg|webp|bmp|gif)$/i.test(file.mimetype);
    const isSpreadsheet = isSpreadsheetFilenameOrMime(file.originalname, file.mimetype);
    if (
      ext !== '.pdf' &&
      !isPdfMime &&
      !ALLOWED_IMAGE_EXTS.has(ext) &&
      !isImageMime &&
      !ALLOWED_SPREADSHEET_EXTS.has(ext) &&
      !isSpreadsheet
    ) {
      cb(
        new Error(
          `Unsupported file "${file.originalname}". Supported formats: PDF (.pdf), Excel/CSV (.xlsx, .xls, .csv, .ods), and Images (.png, .jpg, .webp).`
        )
      );
      return;
    }
    cb(null, true);
  },
});

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

type DetectedFileFormat =
  | { kind: 'pdf'; ext: '.pdf'; mimeType: 'application/pdf' }
  | { kind: 'image'; ext: '.png' | '.jpg' | '.webp' | '.bmp' | '.gif'; mimeType: string }
  | { kind: 'spreadsheet'; ext: string; mimeType: string };

function detectUploadedFileFormat(filePath: string, originalName?: string): DetectedFileFormat | null {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size < 2) return null;
    const buf = Buffer.allocUnsafe(Math.min(256, stat.size));
    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead < 2) return null;

    const head16 = buf.subarray(0, Math.min(16, bytesRead));
    if (bytesRead >= 4 && head16.toString('latin1').includes('%PDF-')) {
      return { kind: 'pdf', ext: '.pdf', mimeType: 'application/pdf' };
    }
    if (bytesRead >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { kind: 'image', ext: '.png', mimeType: 'image/png' };
    }
    if (bytesRead >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return { kind: 'image', ext: '.jpg', mimeType: 'image/jpeg' };
    }
    if (
      bytesRead >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return { kind: 'image', ext: '.webp', mimeType: 'image/webp' };
    }
    if (bytesRead >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
      return { kind: 'image', ext: '.bmp', mimeType: 'image/bmp' };
    }
    if (bytesRead >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('ascii'))) {
      return { kind: 'image', ext: '.gif', mimeType: 'image/gif' };
    }

    const ext = path.extname(originalName || filePath || '').toLowerCase();
    const isZipMagic = bytesRead >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05);
    const isOle2Magic =
      bytesRead >= 8 &&
      buf[0] === 0xd0 &&
      buf[1] === 0xcf &&
      buf[2] === 0x11 &&
      buf[3] === 0xe0 &&
      buf[4] === 0xa1 &&
      buf[5] === 0xb1 &&
      buf[6] === 0x1a &&
      buf[7] === 0xe1;

    if (ALLOWED_SPREADSHEET_EXTS.has(ext)) {
      if ((ext === '.xlsx' || ext === '.xlsm' || ext === '.xlsb' || ext === '.ods') && isZipMagic) {
        return { kind: 'spreadsheet', ext, mimeType: SPREADSHEET_MIME_MAP[ext] || 'application/octet-stream' };
      }
      if (ext === '.xls') {
        const textHead = buf.subarray(0, bytesRead).toString('utf8').trimStart().toLowerCase();
        const isXmlOrHtmlOrText =
          isOle2Magic ||
          isZipMagic ||
          textHead.startsWith('<') ||
          !buf.subarray(0, bytesRead).includes(0x00);
        if (isXmlOrHtmlOrText) {
          return { kind: 'spreadsheet', ext: '.xls', mimeType: SPREADSHEET_MIME_MAP['.xls'] };
        }
      }
      if (ext === '.csv' || ext === '.tsv') {
        const hasUtf16Bom =
          bytesRead >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));
        const hasNullByte = buf.subarray(0, bytesRead).includes(0x00);
        if (!hasNullByte || hasUtf16Bom) {
          return {
            kind: 'spreadsheet',
            ext,
            mimeType: SPREADSHEET_MIME_MAP[ext] || 'text/csv',
          };
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

let lastQueryDiagnostics: RetrievalDiagnostics | null = null;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// Save & validate GEMINI_API_KEY securely server-side into .env.local (never echoes key back)
app.post('/api/config/gemini-key', async (req, res) => {
  try {
    const cleaned = cleanApiKey(typeof req.body?.apiKey === 'string' ? req.body.apiKey : '');
    if (!cleaned) {
      return res.status(400).json({
        success: false,
        status: 'KEY_MISSING',
        error: 'A valid non-empty Gemini API key is required.',
      });
    }

    // Validate the candidate key with a real API check BEFORE writing .env.local
    const testClient = new GoogleGenAI({ apiKey: cleaned });
    try {
      await testClient.models.embedContent({
        model: config.geminiEmbeddingModel,
        contents: ['apexeng key check'],
        config: {
          taskType: 'RETRIEVAL_QUERY',
          outputDimensionality: config.geminiEmbeddingDim,
        },
      });
    } catch (probeErr) {
      const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
      const isAuthErr = /api[_\s]?key|api_key_invalid|invalid.*key|unauthorized|permission_denied|401|403/i.test(
        msg
      );
      if (isAuthErr) {
        return res.status(400).json({
          success: false,
          status: 'KEY_INVALID',
          error: `Gemini API rejected this key: ${msg}`,
        });
      }
      // If embedding model specifically failed with non-auth error (e.g., 404 model), verify auth via generateContent/list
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
            status: 'KEY_INVALID',
            error: `Gemini API rejected this key: ${lm}`,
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
      savedTo: getBackendEnvStatus().recommendedEnvFile,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to save Gemini API key';
    return res.status(500).json({ success: false, error: msg });
  }
});

// Save & validate QDRANT_URL / QDRANT_API_KEY securely server-side into .env.local (never echoes secret key)
app.post('/api/config/qdrant', async (req, res) => {
  try {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url : '';
    const rawApiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey : '';
    const rawCollection = typeof req.body?.collection === 'string' ? req.body.collection : '';
    const normalizedUrl = normalizeQdrantUrl(rawUrl);
    if (!rawUrl.trim() || !/^https?:\/\//i.test(normalizedUrl)) {
      return res.status(400).json({
        success: false,
        error: 'A valid Qdrant URL (e.g., https://cluster-id.aws.cloud.qdrant.io:6333 or http://localhost:6333) is required.',
      });
    }

    const testClient = new QdrantClient({
      url: normalizedUrl,
      apiKey: rawApiKey.trim() || undefined,
      checkCompatibility: false,
    });
    try {
      await Promise.race([
        testClient.getCollections(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Qdrant connection probe timed out after 5000ms')), 5000)
        ),
      ]);
    } catch (probeErr) {
      const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
      return res.status(400).json({
        success: false,
        error: `Could not connect to Qdrant at ${normalizedUrl}: ${msg}`,
      });
    }

    saveQdrantConfigToEnvLocal({
      url: normalizedUrl,
      apiKey: rawApiKey,
      collection: rawCollection,
    });
    reloadConfig();
    const qdrant = await qdrantStore.getStatus();
    if (qdrant.connected) {
      try {
        await qdrantStore.ensureCollection(config.geminiEmbeddingDim);
      } catch (dimErr) {
        const msg = dimErr instanceof Error ? dimErr.message : String(dimErr);
        return res.status(400).json({
          success: false,
          error: `Connected to Qdrant, but collection dimension validation failed: ${msg}`,
          qdrant,
        });
      }
    }
    const refreshedStatus = await qdrantStore.getStatus();
    return res.json({
      success: refreshedStatus.connected,
      qdrant: refreshedStatus,
      savedTo: getBackendEnvStatus().recommendedEnvFile,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to configure Qdrant';
    return res.status(500).json({ success: false, error: msg });
  }
});

// Save & validate PINECONE_API_KEY / PINECONE_INDEX_NAME / PINECONE_HOST securely server-side into .env.local (never echoes secret key)
app.post('/api/config/pinecone', async (req, res) => {
  try {
    const rawApiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
    const rawIndexName =
      typeof req.body?.indexName === 'string' && req.body.indexName.trim()
        ? req.body.indexName.trim()
        : config.pineconeIndexName || 'apexeng-gemini';
    const rawHost =
      typeof req.body?.host === 'string' ? req.body.host.trim().replace(/\/+$/, '') : config.pineconeHost || '';
    const rawNamespace = typeof req.body?.namespace === 'string' ? req.body.namespace.trim() : '';

    if (rawApiKey && /^https?:\/\//i.test(rawApiKey)) {
      return res.status(400).json({
        success: false,
        error:
          'You pasted a Pinecone Index Host URL (https://...) into API Key. Put that URL in Index Host and paste your pcsk_... key from Pinecone Console -> API Keys.',
      });
    }

    const effectiveApiKey = rawApiKey || config.pineconeApiKey;
    if (!effectiveApiKey) {
      return res.status(400).json({
        success: false,
        error: 'A valid Pinecone API key (pcsk_...) is required.',
      });
    }
    if (rawHost && !/^https?:\/\//i.test(rawHost)) {
      return res.status(400).json({
        success: false,
        error: 'Pinecone Host must be a valid https:// index host URL.',
      });
    }

    const testClient = new Pinecone({ apiKey: effectiveApiKey });
    let resolvedHost = rawHost;
    let actualDimension: number | undefined;
    let actualMetric: string | undefined;

    try {
      const model = await Promise.race([
        testClient.indexes.describe(rawIndexName),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Pinecone describeIndex timed out after 6000ms')), 6000)
        ),
      ]);
      if (!resolvedHost && model.host) {
        resolvedHost = /^https?:\/\//i.test(model.host) ? model.host : `https://${model.host}`;
      }
      const denseInfo = extractPineconeDenseFieldInfo(model.schema);
      actualDimension = denseInfo.dimension;
      actualMetric = denseInfo.metric;
    } catch (descErr) {
      if (!resolvedHost) {
        const msg = descErr instanceof Error ? descErr.message : String(descErr);
        return res.status(400).json({
          success: false,
          error: `Could not verify Pinecone index "${rawIndexName}": ${msg}`,
        });
      }
    }

    try {
      const idx = testClient.index({
        name: rawIndexName,
        host: resolvedHost || undefined,
        namespace: rawNamespace || undefined,
      });
      const stats = await Promise.race([
        idx.describeIndexStats(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Pinecone describeIndexStats timed out after 6000ms')), 6000)
        ),
      ]);
      if (typeof stats.dimension === 'number') {
        actualDimension = stats.dimension;
      }
    } catch (statsErr) {
      const msg = statsErr instanceof Error ? statsErr.message : String(statsErr);
      return res.status(400).json({
        success: false,
        error: `Could not connect to Pinecone host ${resolvedHost || rawIndexName}: ${msg}`,
      });
    }

    if (typeof actualDimension === 'number' && actualDimension !== config.geminiEmbeddingDim) {
      const msg =
        actualDimension === 1024
          ? `Incompatible Pinecone index "${rawIndexName}": index dimension is 1024, whereas ApexEng uses ${config.geminiEmbeddingModel} (${config.geminiEmbeddingDim} dimensions). Embeddings will NOT be truncated or padded — use a 768-dimension cosine index such as "apexeng-gemini".`
          : `Pinecone index "${rawIndexName}" has ${actualDimension} dimensions, but ApexEng uses ${config.geminiEmbeddingModel} (${config.geminiEmbeddingDim} dimensions).`;
      return res.status(400).json({
        success: false,
        error: msg,
      });
    }
    if (actualMetric && actualMetric !== 'cosine') {
      return res.status(400).json({
        success: false,
        error: `Pinecone index "${rawIndexName}" uses metric "${actualMetric}", expected "cosine".`,
      });
    }

    savePineconeConfigToEnvLocal({
      apiKey: rawApiKey || undefined,
      indexName: rawIndexName,
      host: resolvedHost || undefined,
      namespace: rawNamespace || undefined,
    });
    reloadConfig();
    pineconeStore.clearCache();

    const vectorStore = await getVectorBackendStatuses();
    return res.json({
      success: vectorStore.pinecone.connected,
      pinecone: vectorStore.pinecone,
      vectorStore,
      savedTo: getBackendEnvStatus().recommendedEnvFile,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to configure Pinecone';
    return res.status(500).json({ success: false, error: msg });
  }
});

// Detailed configuration status endpoint
app.get('/api/config/status', async (req, res) => {
  const forceProbe = req.query.probe === '1' || req.query.probe === 'true';
  const [gemini, vectorStore] = await Promise.all([
    checkGeminiStatus(forceProbe),
    getVectorBackendStatuses(forceProbe),
  ]);

  res.json({
    success: true,
    port: config.port,
    environment: config.nodeEnv,
    env: getBackendEnvStatus(),
    gemini,
    pinecone: vectorStore.pinecone,
    qdrant: vectorStore.qdrant,
    vectorStore,
    configInstructions:
      gemini.state === 'KEY_MISSING' || gemini.state === 'KEY_INVALID'
        ? `Add GEMINI_API_KEY="YOUR_KEY" to ${gemini.configSources.recommendedEnvFile} (or .env) and click Resume.`
        : undefined,
    pipelineDefaults: resolvePipelineConfig(),
    retrievalDefaults: resolveRetrievalConfig(),
    storage: {
      dataDir: config.dataDir,
      writable: fs.existsSync(config.dataDir),
    },
  });
});

// Dedicated Safe Gemini Configuration & Live API Diagnostics Endpoint
app.get('/api/diagnostics/gemini', async (_req, res) => {
  reloadConfig();
  const envStatus = getBackendEnvStatus();
  const gemini = await checkGeminiStatus(true);

  const keyState: 'KEY_DETECTED' | 'KEY_MISSING' = envStatus.geminiKeyNonEmpty
    ? 'KEY_DETECTED'
    : 'KEY_MISSING';

  const status:
    | 'KEY_MISSING'
    | 'KEY_DETECTED'
    | 'KEY_INVALID'
    | 'API_UNAVAILABLE'
    | 'CONNECTED' =
    gemini.state === 'CONNECTED'
      ? 'CONNECTED'
      : gemini.state === 'KEY_MISSING'
        ? 'KEY_MISSING'
        : gemini.state === 'KEY_INVALID'
          ? 'KEY_INVALID'
          : gemini.authOk
            ? 'API_UNAVAILABLE'
            : 'API_UNAVAILABLE';

  res.json({
    success: true,
    timestamp: new Date().toISOString(),
    status,
    detailedState: gemini.state,
    keyState,
    supportedStates: ['KEY_MISSING', 'KEY_DETECTED', 'KEY_INVALID', 'API_UNAVAILABLE', 'CONNECTED'],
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
      hasNonEmptyGeminiKey: f.hasNonEmptyGeminiKey,
    })),
    recommendedEnvFile: envStatus.recommendedEnvFile,
    models: {
      embedding: {
        model: gemini.embeddingModelStatus.model,
        dimensions: config.geminiEmbeddingDim,
        supportedBySdk: true,
        available: gemini.embeddingModelStatus.available,
        verifiedDimensions: gemini.embeddingModelStatus.dimensions,
        error: gemini.embeddingModelStatus.error,
      },
      vision: {
        model: gemini.visionModelStatus.model,
        supportedBySdk: true,
        available: gemini.visionModelStatus.available,
        error: gemini.visionModelStatus.error,
      },
      generation: {
        model: gemini.generationModel,
        supportedBySdk: true,
      },
    },
    error: gemini.error,
    actionRequired:
      keyState === 'KEY_MISSING'
        ? `Add GEMINI_API_KEY="YOUR_REAL_KEY" to ${envStatus.recommendedEnvFile} (or .env) and restart the server (or call this endpoint again).`
        : status !== 'CONNECTED'
          ? `Check error details: ${gemini.error || gemini.state}`
          : undefined,
  });
});

// Dedicated Safe Gemini, Environment, Pinecone, Qdrant & Pipeline Diagnostics Endpoint
app.get('/api/diagnostics', async (_req, res) => {
  reloadConfig();
  const envStatus = getBackendEnvStatus();
  const [gemini, vectorStore] = await Promise.all([
    checkGeminiStatus(true),
    getVectorBackendStatuses(),
  ]);
  const bm25Stats = bm25Index.getStats();
  const docs = storage.getDocuments();

  res.json({
    success: true,
    timestamp: new Date().toISOString(),
    port: config.port,
    environment: config.nodeEnv,
    geminiKeyExists: envStatus.geminiKeyPresent,
    geminiKeyNonEmpty: envStatus.geminiKeyNonEmpty,
    geminiState: gemini.state,
    geminiAuthSucceeded: gemini.authOk,
    embeddingModelAvailable: gemini.embeddingModelStatus.available,
    visionModelAvailable: gemini.visionModelStatus.available,
    vectorDbConnected: vectorStore.connected,
    activeVectorProvider: vectorStore.activeProvider,
    pineconeConnected: vectorStore.pinecone.connected,
    qdrantConnected: vectorStore.qdrant.connected,
    envLoadedCorrectly: envStatus.envLoadedCorrectly,
    env: envStatus,
    gemini,
    pinecone: vectorStore.pinecone,
    qdrant: vectorStore.qdrant,
    vectorStore,
    bm25: bm25Stats,
    documents: {
      total: docs.length,
      textIndexed: docs.filter((d) => d.bm25Indexed).length,
      embeddingsPending: docs.filter((d) => d.bm25Indexed && !d.textIndexed).length,
      embeddingsComplete: docs.filter((d) => d.textIndexed).length,
      multimodalComplete: docs.filter((d) => d.multimodalStatus === 'completed').length,
      failed: docs.filter((d) => d.status === 'failed').length,
    },
    storage: {
      dataDir: config.dataDir,
      writable: fs.existsSync(config.dataDir),
    },
  });
});

// Comprehensive Health & System Diagnostics
app.get('/api/health', async (req, res) => {
  const forceProbe = req.query.probe === '1' || req.query.probe === 'true';
  if (forceProbe) {
    reloadConfig();
    pineconeStore.clearCache();
  }
  const [gemini, vectorStore] = await Promise.all([
    checkGeminiStatus(forceProbe),
    getVectorBackendStatuses(forceProbe),
  ]);
  const qdrantStatus = vectorStore.qdrant;
  const pineconeStatus = vectorStore.pinecone;
  const bm25Stats = bm25Index.getStats();
  const docs = storage.getDocuments();
  const chunks = storage.getChunks();
  const visualAssets = storage.getVisualAssets();

  const isHealthy = vectorStore.connected && gemini.state === 'CONNECTED';
  const activeVecLabel = vectorStore.activeProvider === 'pinecone' ? 'Pinecone' : 'Qdrant';

  const pendingJobs = docs
    .filter(
      (d) =>
        (d.status !== 'indexed' && d.status !== 'text_indexed') ||
        Boolean(d.stageErrors && Object.keys(d.stageErrors).length > 0)
    )
    .map((d) => {
      const pendingStages: string[] = [];
      if (!d.bm25Indexed) pendingStages.push('Text & BM25');
      if (vectorStore.connected && config.geminiApiKey && !d.textIndexed) {
        pendingStages.push(`Embeddings & ${activeVecLabel}`);
      }
      if (
        vectorStore.connected &&
        config.geminiApiKey &&
        d.multimodalStatus !== 'completed' &&
        d.multimodalStatus !== 'skipped'
      ) {
        pendingStages.push('Multimodal Visuals');
      }
      if (d.stageErrors?.embeddingsGenerated && !pendingStages.includes(`Embeddings & ${activeVecLabel}`)) {
        pendingStages.push('Embeddings Retry');
      }
      return {
        docId: d.id,
        docName: d.name,
        status: d.status,
        pendingStages,
        error: d.error,
      };
    })
    .filter((j) => j.pendingStages.length > 0);

  res.json({
    success: true,
    status: isHealthy ? 'healthy' : 'degraded',
    port: config.port,
    environment: config.nodeEnv,
    timestamp: new Date().toISOString(),
    gemini,
    pinecone: pineconeStatus,
    qdrant: qdrantStatus,
    vectorStore,
    bm25: bm25Stats,
    documents: {
      total: docs.length,
      indexed: docs.filter((d) => d.status === 'indexed').length,
      textIndexed: docs.filter((d) => d.textIndexed).length,
      bm25Indexed: docs.filter((d) => d.bm25Indexed).length,
      embeddingsPending: docs.filter(
        (d) =>
          d.bm25Indexed &&
          !d.textIndexed &&
          (Boolean(d.stageErrors?.embeddingsGenerated) ||
            (Boolean(config.geminiApiKey) && vectorStore.connected))
      ).length,
      multimodalComplete: docs.filter((d) => d.multimodalStatus === 'completed').length,
      processing: docs.filter((d) =>
        [
          'queued',
          'extracting',
          'chunking',
          'indexing_bm25',
          'embedding',
          'indexing_qdrant',
          'detecting_visuals',
          'rendering_visuals',
          'ocr_processing',
          'vision_analyzing',
          'verifying',
        ].includes(d.status)
      ).length,
      ocrRequired: docs.filter((d) => d.status === 'ocr_required').length,
      failed: docs.filter((d) => d.status === 'failed').length,
      totalChunks: chunks.length,
      totalVisualAssets: visualAssets.length,
      totalVectors: vectorStore.pointsCount,
    },
    pendingJobs,
    storage: {
      dataDir: config.dataDir,
      writable: fs.existsSync(config.dataDir),
    },
  });
});

// List documents
app.get('/api/documents', (_req, res) => {
  const docs = storage.getDocuments();
  res.json({ success: true, documents: docs });
});

// Get single document metadata, chunk breakdown & visual assets
app.get('/api/documents/:id', (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: 'Document not found' });
  }
  const chunks = storage.getChunks([doc.id]);
  const visualAssets = storage.getVisualAssets([doc.id]);
  res.json({
    success: true,
    document: doc,
    chunksSummary: {
      count: chunks.length,
      totalTokens: chunks.reduce((acc, c) => acc + c.tokenCount, 0),
      pagesCovered: Array.from(new Set(chunks.map((c) => c.pageNumber))).sort((a, b) => a - b),
    },
    visualAssets,
  });
});

// List extracted visual assets
app.get('/api/documents/:id/assets', (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: 'Document not found' });
  }
  const assets = storage.getVisualAssets([doc.id]);
  res.json({
    success: true,
    docId: doc.id,
    assets: assets.map((a) => ({
      ...a,
      imageUrl: `/api/assets/${encodeURIComponent(doc.id)}/${encodeURIComponent(a.fileName)}`,
      thumbUrl: `/api/assets/${encodeURIComponent(doc.id)}/${encodeURIComponent(a.thumbFileName)}`,
    })),
  });
});

// Return structured preview tables & extracted commercial fields for Excel / CSV documents
app.get('/api/documents/:id/spreadsheet', (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: 'Document not found' });
  }
  if (doc.fileKind !== 'spreadsheet' && !isSpreadsheetFilenameOrMime(doc.storedFileName || doc.name, doc.mimeType)) {
    return res.status(400).json({ success: false, error: 'Document is not a spreadsheet' });
  }
  let preview = storage.loadSpreadsheetPreviewCache(doc.id);
  if (!preview) {
    const buf = storage.readPdfBuffer(doc.storedFileName);
    if (!buf) {
      return res.status(404).json({ success: false, error: 'Stored spreadsheet file is missing on disk' });
    }
    const parsed = extractSpreadsheetDocument(doc.id, doc.name, buf);
    preview = parsed.preview;
    storage.saveSpreadsheetPreviewCache(doc.id, preview);
  }
  return res.json({ success: true, preview });
});

// Return structured preview (embed URL, metadata, AI overview, timestamped transcript) for YouTube video links
app.get('/api/documents/:id/youtube', async (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: 'Document not found' });
  }
  if (doc.fileKind !== 'youtube' && !doc.youtubeVideoId) {
    return res.status(400).json({ success: false, error: 'Document is not a YouTube video' });
  }
  let preview = storage.loadYoutubePreviewCache(doc.id);
  if (!preview && doc.sourceUrl) {
    try {
      const yt = await extractYouTubeDocument(doc.id, doc.sourceUrl);
      preview = yt.preview;
      storage.saveYoutubePreviewCache(doc.id, preview);
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: err instanceof Error ? err.message : 'Failed to load YouTube preview',
      });
    }
  }
  return res.json({ success: true, preview });
});

// Securely serve extracted PNG images & lazily render page thumbnails on demand for text-only pages
app.get('/api/assets/:docId/:fileName', async (req, res) => {
  const docId = path.basename(req.params.docId);
  const fileName = path.basename(req.params.fileName);

  if (!fileName.toLowerCase().endsWith('.png')) {
    return res.status(400).json({ success: false, error: 'Invalid asset extension' });
  }

  const assetPath = storage.getAssetFilePath(docId, fileName);
  if (fs.existsSync(assetPath)) {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.sendFile(assetPath);
  }

  // On-demand lazy thumbnail rendering for text-only PDFs or standalone schematic images
  const thumbMatch = fileName.match(/^page-(\d+)-thumb\.png$/);
  if (thumbMatch) {
    const doc = storage.getDocumentById(docId);
    if (doc) {
      const fileBuffer = storage.readPdfBuffer(doc.storedFileName);
      if (fileBuffer) {
        try {
          if (doc.mimeType?.startsWith('image/')) {
            const { extractStandaloneImageAsset } = await import('./server/pdfMultimodal.js');
            await extractStandaloneImageAsset(fileBuffer, docId, doc.name);
            const buf = storage.readAssetBuffer(docId, fileName);
            if (buf) {
              res.setHeader('Content-Type', 'image/png');
              res.setHeader('Cache-Control', 'public, max-age=3600');
              return res.send(buf);
            }
          } else {
            const pageNum = parseInt(thumbMatch[1], 10);
            const { renderSinglePageThumbnailOnDemand } = await import('./server/pdfMultimodal.js');
            const buf = await renderSinglePageThumbnailOnDemand(fileBuffer, docId, pageNum);
            if (buf) {
              res.setHeader('Content-Type', 'image/png');
              res.setHeader('Cache-Control', 'public, max-age=3600');
              return res.send(buf);
            }
          }
        } catch (err) {
          console.warn(`[Assets] On-demand thumbnail error (${docId} pg ${thumbMatch[1]}):`, err);
        }
      }
    }
  }

  return res.status(404).json({ success: false, error: 'Visual asset not found' });
});

// Get indexing & processing status with full metrics
app.get('/api/documents/:id/status', (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: 'Document not found' });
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
    embeddingDimensions: doc.embeddingDimensions,
  });
});

// Job queue endpoints (status, SSE live stream, cancel)
app.get('/api/jobs', (_req, res) => {
  res.json({ success: true, jobs: jobManager.listJobs() });
});

app.get('/api/jobs/:jobId', (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: 'Job not found' });
  }
  const doc = storage.getDocumentById(job.docId);
  res.json({ success: true, job, document: doc });
});

app.get('/api/jobs/:jobId/events', (req, res) => {
  const jobId = req.params.jobId;
  const job = jobManager.getJob(jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: 'Job not found' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const initialDoc = storage.getDocumentById(job.docId);
  res.write(`data: ${JSON.stringify({ job, document: initialDoc })}\n\n`);

  const unsubscribe = jobManager.subscribe(jobId, (payload) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
    if (
      payload.job &&
      (payload.job.state === 'completed' ||
        payload.job.state === 'failed' ||
        payload.job.state === 'cancelled')
    ) {
      unsubscribe();
      res.end();
    }
  });

  req.on('close', () => {
    unsubscribe();
  });
});

app.post('/api/jobs/:jobId/cancel', (req, res) => {
  const cancelled = jobManager.cancelJob(req.params.jobId);
  if (!cancelled) {
    return res.status(404).json({ success: false, error: 'Job not found' });
  }
  res.json({ success: true, job: cancelled });
});

// Serve or download raw PDF file from persistent disk storage
app.get('/api/documents/:id/file', (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: 'Document not found' });
  }
  const filePath = storage.getPdfFilePath(doc.storedFileName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ success: false, error: 'Stored PDF file is missing on disk' });
  }

  const isDownload = req.query.download === '1' || req.query.download === 'true';
  const safeFileName = doc.name.replace(/["\r\n]/g, '_');

  res.setHeader('Content-Type', doc.mimeType || 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `${isDownload ? 'attachment' : 'inline'}; filename="${safeFileName}"`
  );
  res.sendFile(filePath);
});

// Upload one or multiple PDFs (non-blocking background job queue by default; ?sync=true for test callers)
const handleUploadMiddleware = upload.fields([
  { name: 'file', maxCount: 1 },
  { name: 'files', maxCount: 10 },
]);

app.post('/api/documents/upload', (req, res) => {
  handleUploadMiddleware(req, res, async (uploadErr) => {
    if (uploadErr) {
      return res.status(400).json({
        success: false,
        error: uploadErr.message || 'File upload validation failed',
      });
    }

    try {
      const filesMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
      const uploadedFiles = [...(filesMap.file || []), ...(filesMap.files || [])];

      if (uploadedFiles.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'At least one PDF or schematic image file is required (multipart field "file" or "files").',
        });
      }

      const category =
        typeof req.body?.category === 'string' && req.body.category.trim()
          ? req.body.category.trim()
          : 'Engineering Specifications';
      const customSummary = typeof req.body?.summary === 'string' ? req.body.summary.trim() : '';
      const waitForIndex = req.body?.sync === 'true' || req.query.sync === 'true';

      let pipelineConfig: Partial<PipelinePerformanceConfig> | undefined;
      if (typeof req.body?.pipelineConfig === 'string' && req.body.pipelineConfig.trim()) {
        try {
          pipelineConfig = JSON.parse(req.body.pipelineConfig) as Partial<PipelinePerformanceConfig>;
        } catch {
          // Ignore malformed optional config JSON
        }
      }

      const modeRaw = req.body?.processingMode || pipelineConfig?.processingMode;
      const processingMode =
        modeRaw === 'fast' || modeRaw === 'balanced' || modeRaw === 'complete'
          ? modeRaw
          : config.defaultProcessingMode;
      pipelineConfig = { ...pipelineConfig, processingMode };

      const createdDocs: EngineeringDoc[] = [];
      const jobIds: string[] = [];
      const duplicates: Array<{ fileName: string; existingDocId: string; existingName: string }> = [];
      const errors: Array<{ fileName: string; error: string }> = [];

      for (const file of uploadedFiles) {
        const tempPath = file.path;
        try {
          const detected = tempPath ? detectUploadedFileFormat(tempPath, file.originalname) : null;
          if (!tempPath || !detected) {
            errors.push({
              fileName: file.originalname,
              error:
                'Unsupported or invalid file signature. Upload a valid PDF, Excel/CSV (.xlsx, .xls, .csv, .ods), or image (.png, .jpg, .webp, .bmp).',
            });
            continue;
          }

          const sha256 = await computeFileSha256(tempPath);
          const dup = storage.findDocumentBySha256(sha256);
          if (dup) {
            duplicates.push({
              fileName: file.originalname,
              existingDocId: dup.id,
              existingName: dup.name,
            });
            continue;
          }

          const docId = `doc-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
          const storedFileName = `${docId}${detected.ext}`;
          storage.savePdfFromFile(storedFileName, tempPath);

          const isImage = detected.kind === 'image';
          const isSpreadsheet = detected.kind === 'spreadsheet';
          const newDoc: EngineeringDoc = {
            id: docId,
            name: file.originalname,
            category:
              isImage && category === 'Engineering Specifications'
                ? 'Schematic Diagrams & Drawings'
                : isSpreadsheet && category === 'Engineering Specifications'
                  ? 'Commercial & Spreadsheet Documents'
                  : category,
            uploadDate: new Date().toISOString().split('T')[0],
            createdAt: new Date().toISOString(),
            size: formatBytes(file.size),
            sizeBytes: file.size,
            pageCount: isImage ? 1 : 0,
            summary:
              customSummary ||
              (isImage
                ? `Engineering Schematic Diagram: ${file.originalname}`
                : isSpreadsheet
                  ? `Excel / CSV Document: ${file.originalname}`
                  : `Engineering PDF: ${file.originalname}`),
            sha256,
            mimeType: detected.mimeType,
            storedFileName,
            fileKind: detected.kind,
            processingMode,
            status: 'queued',
            statusMessage: isImage
              ? 'Schematic diagram uploaded. Queued for OCR, Gemini Vision & vector indexing...'
              : isSpreadsheet
                ? 'Spreadsheet uploaded. Queued for sheet extraction, commercial field parsing & indexing...'
                : `PDF uploaded (${processingMode} mode). Queued for text-first extraction...`,
            progress: 2,
            textIndexed: false,
            bm25Indexed: false,
            multimodalStatus: 'pending',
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
            ocrProcessed: false,
          };

          storage.upsertDocument(newDoc);

          if (waitForIndex) {
            const pdfBuffer = storage.readPdfBuffer(storedFileName);
            if (!pdfBuffer) {
              throw new Error('Stored PDF could not be read for synchronous indexing.');
            }
            const indexedDoc = await processAndIndexDocument(docId, pdfBuffer, {
              pipelineConfig,
            });
            createdDocs.push(indexedDoc);
          } else {
            const job = jobManager.enqueue({ docId, mode: 'resume', pipelineConfig });
            jobIds.push(job.jobId);
            createdDocs.push(storage.getDocumentById(docId)!);
          }
        } finally {
          if (tempPath && fs.existsSync(tempPath)) {
            try {
              fs.unlinkSync(tempPath);
            } catch {
              // ignore temp cleanup errors
            }
          }
        }
      }

      if (createdDocs.length === 0 && duplicates.length > 0 && errors.length === 0) {
        return res.status(409).json({
          success: false,
          error: `Duplicate document detected: "${duplicates[0].fileName}" matches already uploaded document "${duplicates[0].existingName}".`,
          duplicates,
        });
      }

      if (createdDocs.length === 0 && errors.length > 0) {
        return res.status(400).json({
          success: false,
          error: errors.map((e) => `${e.fileName}: ${e.error}`).join('; '),
          errors,
        });
      }

      return res.status(201).json({
        success: true,
        jobId: jobIds[0],
        jobIds,
        document: createdDocs[0],
        documents: createdDocs,
        duplicates,
        errors,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Failed to upload document';
      return res.status(500).json({ success: false, error: msg });
    }
  });
});

// Import a YouTube video URL for transcript, metadata, multimodal analysis & Hybrid RAG indexing
app.post('/api/documents/import-youtube', async (req, res) => {
  try {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const parsed = parseYouTubeUrl(rawUrl);
    if (!parsed) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid YouTube link (e.g., https://youtu.be/... or https://www.youtube.com/watch?v=...).',
      });
    }

    const sha256 = crypto.createHash('sha256').update(`youtube:${parsed.videoId}`).digest('hex');
    const dup = storage.findDocumentBySha256(sha256);
    if (dup) {
      return res.status(409).json({
        success: false,
        error: `This YouTube video is already imported as "${dup.name}".`,
        duplicates: [{ fileName: dup.name, existingDocId: dup.id, existingName: dup.name }],
      });
    }

    // Quick oEmbed title lookup (bounded 2.5s) so the sidebar card displays the real video title immediately
    let initialTitle = `YouTube Video (${parsed.videoId})`;
    let initialAuthor = 'YouTube';
    try {
      const oeCtrl = new AbortController();
      const oeTimer = setTimeout(() => oeCtrl.abort(), 2500);
      try {
        const oeRes = await fetch(
          `https://www.youtube.com/oembed?url=${encodeURIComponent(parsed.canonicalUrl)}&format=json`,
          { signal: oeCtrl.signal }
        );
        if (oeRes.ok) {
          const oe = (await oeRes.json()) as { title?: string; author_name?: string };
          if (oe.title) initialTitle = oe.title;
          if (oe.author_name) initialAuthor = oe.author_name;
        }
      } finally {
        clearTimeout(oeTimer);
      }
    } catch {
      // Fallback to generic title until indexer finishes full extraction
    }

    const docId = `doc-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const storedFileName = `${docId}.yt.json`;
    const descriptorPayload = Buffer.from(
      JSON.stringify({ url: parsed.canonicalUrl, videoId: parsed.videoId, importedAt: new Date().toISOString() }),
      'utf8'
    );
    storage.savePdfBuffer(storedFileName, descriptorPayload);

    const newDoc: EngineeringDoc = {
      id: docId,
      name: initialTitle,
      category: 'YouTube Videos & Lectures',
      uploadDate: new Date().toISOString().split('T')[0],
      createdAt: new Date().toISOString(),
      size: 'YouTube',
      sizeBytes: descriptorPayload.length,
      pageCount: 1,
      summary: `YouTube Video (${initialAuthor}): ${initialTitle}`,
      sha256,
      mimeType: 'application/vnd.apexeng.youtube+json',
      storedFileName,
      fileKind: 'youtube',
      sourceUrl: parsed.canonicalUrl,
      youtubeVideoId: parsed.videoId,
      youtubeThumbnailUrl: parsed.thumbnailUrl,
      documentCategoryType: 'youtube_video',
      processingMode: 'fast',
      status: 'queued',
      statusMessage: 'YouTube link imported. Extracting captions, video insights & indexing...',
      progress: 4,
      textIndexed: false,
      bm25Indexed: false,
      multimodalStatus: 'pending',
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
      ocrProcessed: false,
    };

    storage.upsertDocument(newDoc);
    const waitForIndex = req.body?.sync === true || req.body?.sync === 'true' || req.query.sync === 'true';

    if (waitForIndex) {
      const indexedDoc = await processAndIndexDocument(docId, descriptorPayload);
      return res.status(201).json({
        success: true,
        document: indexedDoc,
        documents: [indexedDoc],
      });
    }

    const job = jobManager.enqueue({ docId, mode: 'resume' });
    return res.status(201).json({
      success: true,
      jobId: job.jobId,
      jobIds: [job.jobId],
      document: storage.getDocumentById(docId),
      documents: [storage.getDocumentById(docId)],
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to import YouTube link';
    return res.status(500).json({ success: false, error: msg });
  }
});

// Reindex / Resume / Retry Failed Pages
app.post('/api/documents/:id/reindex', async (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: 'Document not found' });
  }

  if (!storage.pdfFileExists(doc.storedFileName)) {
    return res.status(404).json({ success: false, error: 'Original PDF file missing on disk' });
  }

  const requestedMode = req.body?.mode;
  const allowedModes: IndexingMode[] = [
    'resume',
    'retry_failed_pages',
    'retry_embeddings',
    'retry_qdrant',
    'retry_vectors',
    'retry_vision',
    'full',
  ];
  const mode: IndexingMode = allowedModes.includes(requestedMode) ? requestedMode : 'resume';

  const pipelineConfig: Partial<PipelinePerformanceConfig> = {
    ...(req.body?.pipelineConfig || {}),
    ...(req.body?.chunkSizeTokens ? { chunkSizeTokens: Number(req.body.chunkSizeTokens) } : {}),
    ...(req.body?.chunkOverlapTokens
      ? { chunkOverlapTokens: Number(req.body.chunkOverlapTokens) }
      : {}),
  };

  // Reload .env / .env.local and validate Gemini credentials before resuming incomplete stages
  reloadConfig();
  const geminiStatus =
    mode !== 'retry_qdrant' && mode !== 'retry_vectors' ? await checkGeminiStatus(false) : undefined;

  if (req.body?.sync === true) {
    const pdfBuffer = storage.readPdfBuffer(doc.storedFileName);
    if (!pdfBuffer) {
      return res.status(404).json({ success: false, error: 'Original PDF file missing on disk' });
    }
    const updated = await processAndIndexDocument(doc.id, pdfBuffer, {
      mode,
      pipelineConfig,
    });
    return res.json({
      success: updated.status === 'indexed' || updated.status === 'text_indexed',
      document: updated,
      geminiStatus,
    });
  }

  const job = jobManager.enqueue({ docId: doc.id, mode, pipelineConfig });
  return res.json({
    success: true,
    jobId: job.jobId,
    message: `Indexing job started (${mode})`,
    document: storage.getDocumentById(doc.id),
    geminiStatus,
  });
});

// Queue re-embedding / vector re-indexing for all existing documents not yet in the active 768d vector target
app.post('/api/vectors/sync-pending', async (_req, res) => {
  try {
    reloadConfig();
    const vectorStatus = await getVectorBackendStatuses(true);
    if (!vectorStatus.connected) {
      return res.status(400).json({
        success: false,
        error: `Active vector database is unavailable (${vectorStatus.error || 'offline'}). Configure a 768d Pinecone index or Qdrant first.`,
        vectorStore: vectorStatus,
      });
    }
    if (!config.geminiApiKey) {
      return res.status(400).json({
        success: false,
        error: 'GEMINI_API_KEY is missing on server; cannot generate 768-dimension embeddings.',
      });
    }

    const docs = storage.getDocuments();
    const activeTarget = vectorStatus.indexOrCollection;
    const queued: Array<{ docId: string; docName: string; jobId: string }> = [];

    for (const doc of docs) {
      if (!storage.pdfFileExists(doc.storedFileName)) continue;
      const needsSync =
        !doc.textIndexed ||
        doc.vectorProvider !== vectorStatus.activeProvider ||
        (doc.vectorIndexName && doc.vectorIndexName !== activeTarget);

      if (needsSync) {
        const job = jobManager.enqueue({ docId: doc.id, mode: 'retry_vectors' });
        queued.push({ docId: doc.id, docName: doc.name, jobId: job.jobId });
      }
    }

    return res.json({
      success: true,
      activeProvider: vectorStatus.activeProvider,
      targetIndex: activeTarget,
      queuedCount: queued.length,
      queued,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to queue vector sync';
    return res.status(500).json({ success: false, error: msg });
  }
});

// Cancel active document indexing job
app.post('/api/documents/:id/cancel', (req, res) => {
  const doc = storage.getDocumentById(req.params.id);
  if (!doc) {
    return res.status(404).json({ success: false, error: 'Document not found' });
  }
  const job = jobManager.cancelByDocId(doc.id);
  if (!job) {
    return res.status(400).json({ success: false, error: 'No active job found for this document' });
  }
  res.json({ success: true, job, document: storage.getDocumentById(doc.id) });
});

// Delete document and clean up chunks, BM25 index, PDF file, extracted visual assets, checkpoints, and Qdrant vectors
app.delete('/api/documents/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const existing = storage.getDocumentById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Document not found' });
    }

    jobManager.cancelByDocId(id);

    const warnings = await deleteVectorsFromConfiguredStores(id);
    const vectorCleanupWarning = warnings.length > 0 ? warnings.join(' | ') : undefined;
    if (vectorCleanupWarning) {
      console.warn(`[Delete] Vector cleanup warning for ${id}:`, vectorCleanupWarning);
    }

    bm25Index.removeDocument(id);
    storage.deleteDocument(id);

    res.json({
      success: true,
      message: `Document "${existing.name}" and its associated chunks & visual assets were deleted.`,
      vectorCleanupWarning,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to delete document';
    res.status(500).json({ success: false, error: msg });
  }
});

// BM25-only lexical search endpoint (works even when GEMINI_API_KEY is missing)
app.post('/api/rag/bm25-search', (req, res) => {
  const { query, selectedDocIds, topK, k1, b } = req.body || {};
  if (!query || typeof query !== 'string' || !query.trim()) {
    return res.status(400).json({ success: false, error: 'Query string is required.' });
  }
  const result = bm25Index.search(query.trim(), {
    docIds: Array.isArray(selectedDocIds) ? selectedDocIds : undefined,
    topK: typeof topK === 'number' ? topK : 10,
    k1: typeof k1 === 'number' ? k1 : undefined,
    b: typeof b === 'number' ? b : undefined,
  });
  res.json({
    success: true,
    ...result,
  });
});

// Multimodal Hybrid RAG Query Endpoint
app.post('/api/rag/query', async (req, res) => {
  try {
    const { prompt, selectedDocIds, queryMode, retrievalConfig, conversationHistory } = req.body || {};
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ success: false, error: 'A non-empty query prompt is required.' });
    }

    if (selectedDocIds !== undefined && !Array.isArray(selectedDocIds)) {
      return res
        .status(400)
        .json({ success: false, error: 'selectedDocIds must be an array of document IDs.' });
    }

    const normalizedHistory = Array.isArray(conversationHistory)
      ? conversationHistory
          .filter(
            (h) =>
              h &&
              (h.role === 'user' || h.role === 'assistant') &&
              typeof h.text === 'string' &&
              h.text.trim()
          )
          .slice(-6)
      : undefined;

    const ragOutcome = await runHybridRAGQuery({
      prompt: prompt.trim(),
      selectedDocIds,
      queryMode,
      retrievalConfig,
      conversationHistory: normalizedHistory,
    });

    lastQueryDiagnostics = ragOutcome.diagnostics;

    res.json({
      success: true,
      result: ragOutcome.result,
      diagnostics: ragOutcome.diagnostics,
      documentsUsed: ragOutcome.documentsUsed,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Failed to process Hybrid RAG query';
    console.error('[RAG Query Error]:', error);
    res.status(500).json({ success: false, error: msg });
  }
});

// Diagnostics & Configuration Inspection
app.get('/api/rag/diagnostics', async (_req, res) => {
  const vectorStore = await getVectorBackendStatuses();
  res.json({
    success: true,
    defaults: resolveRetrievalConfig(),
    pipelineDefaults: resolvePipelineConfig(),
    bm25: bm25Index.getStats(),
    pinecone: vectorStore.pinecone,
    qdrant: vectorStore.qdrant,
    vectorStore,
    lastQuery: lastQueryDiagnostics,
  });
});

async function startServer() {
  try {
    if (config.nodeEnv !== 'production') {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distDir = path.resolve(__dirname, 'dist');
      const indexHtml = path.join(distDir, 'index.html');
      if (!fs.existsSync(indexHtml)) {
        throw new Error(
          `Production dist/index.html not found at ${indexHtml}. Run "bun run build" first.`
        );
      }
      app.use(express.static(distDir, { maxAge: '1h', index: false }));
      app.get('*', (_req, res) => {
        res.sendFile(indexHtml);
      });
    }

    // Express fallback JSON error handler so synchronous/middleware exceptions never drop sockets -> 502
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction
      ) => {
        const msg = err instanceof Error ? err.message : 'Internal server error';
        console.error('[Express Error Handler]:', err);
        if (!res.headersSent) {
          res.status(500).json({ success: false, error: msg });
        }
      }
    );

    const server = app.listen(config.port, '0.0.0.0', () => {
      console.log(
        `ApexEng AI server listening on http://0.0.0.0:${config.port} (local: http://localhost:${config.port})`
      );
      console.log(
        `[Config] Env: ${config.nodeEnv} | Env files loaded: ${
          config.envFilesLoaded.length > 0 ? config.envFilesLoaded.join(', ') : 'none'
        } | Gemini Key: ${config.geminiApiKey ? 'configured' : 'MISSING'} | Model: ${
          config.geminiModel
        } | Embedding: ${config.geminiEmbeddingModel} (${config.geminiEmbeddingDim}d) | Vector Provider: ${
          config.vectorDbProvider
        } | Pinecone: ${config.pineconeIndexName} (${config.pineconeApiKey ? 'key set' : 'no key'}) | Qdrant: ${
          config.qdrantUrl
        }/${config.qdrantCollection}`
      );
      // Run non-blocking startup diagnostics for Gemini API, Pinecone & Qdrant connections
      void Promise.all([checkGeminiStatus(true), getVectorBackendStatuses(true)])
        .then(([g, v]) => {
          console.log(
            `[Startup Probe] Gemini=${g.state} (embed=${g.embeddingModelStatus.available ? 'OK' : 'UNAVAILABLE'}, vision=${g.visionModelStatus.available ? 'OK' : 'UNAVAILABLE'}) | ActiveVector=${v.activeProvider} (${v.connected ? `OK, ${v.pointsCount} vecs` : 'OFFLINE'}) | Pinecone=${v.pinecone.connected ? `OK (${v.pinecone.pointsCount} vecs, ${v.pinecone.vectorDimensions ?? '?'}d)` : `OFFLINE (${v.pinecone.error || 'unconfigured'})`} | Qdrant=${v.qdrant.connected ? `OK (${v.qdrant.pointsCount} pts)` : `OFFLINE (${v.qdrant.error || 'offline'})`}`
          );
          if (g.state === 'KEY_MISSING') {
            console.log(
              `[Config Hint] Add GEMINI_API_KEY="YOUR_KEY" to ${config.recommendedEnvFile} and restart (or click Resume) to enable Gemini embeddings, Vision, and answers.`
            );
          }
        })
        .catch((probeErr) => {
          console.warn('[Startup Probe Error]:', probeErr);
        });
    });

    // Align Node HTTP keep-alive timeouts above Render's 60s reverse-proxy idle timeout to eliminate spurious 502 Bad Gateway responses
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
    server.requestTimeout = 120_000;

    server.on('error', (err: NodeJS.ErrnoException) => {
      console.error(`[Startup Error] Failed to bind port ${config.port}:`, err.message);
      process.exit(1);
    });

    const gracefulShutdown = async (signal: string) => {
      console.log(`[Shutdown] Received ${signal}, closing HTTP server gracefully...`);
      server.close(async () => {
        try {
          const { ocrEngine } = await import('./server/ocr.js');
          await ocrEngine.terminate();
        } catch {
          // ignore OCR shutdown error
        }
        process.exit(0);
      });
      setTimeout(() => {
        console.warn('[Shutdown] Forced exit after timeout.');
        process.exit(0);
      }, 10_000).unref();
    };

    process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
  } catch (err) {
    console.error('[Startup Fatal Error]:', err);
    process.exit(1);
  }
}

process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled Promise Rejection prevented crash:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err);
});

startServer();
