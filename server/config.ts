import './env.js';
import path from 'path';
import {
  cleanApiKey,
  getBackendEnvStatus,
  loadBackendEnv,
  onEnvReloaded,
  PROJECT_ROOT,
} from './env.js';

function parseIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseFloatEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseBoolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return raw.toLowerCase() === 'true' || raw === '1';
}

function buildConfigSnapshot() {
  const envStatus = getBackendEnvStatus();
  const isHostedConstrained = Boolean(
    process.env.RENDER ||
      process.env.RENDER_SERVICE_ID ||
      (process.env.NODE_ENV || '').toLowerCase() === 'production'
  );
  return {
    port: parseIntEnv('PORT', 10000),
    nodeEnv: process.env.NODE_ENV || 'development',
    isHostedConstrained,
    dataDir: path.resolve(process.env.DATA_DIR || path.join(PROJECT_ROOT, 'data')),
    projectRoot: envStatus.projectRoot,
    cwd: envStatus.cwd,
    envFilesLoaded: envStatus.envFilesLoaded,
    recommendedEnvFile: envStatus.recommendedEnvFile,

    // Gemini Configuration
    geminiApiKey: cleanApiKey(process.env.GEMINI_API_KEY),
    geminiModel: (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim(),
    geminiVisionModel: (
      process.env.GEMINI_VISION_MODEL ||
      process.env.GEMINI_MODEL ||
      'gemini-3.5-flash-lite'
    ).trim(),
    geminiFallbackModels: (
      process.env.GEMINI_FALLBACK_MODELS ||
      'gemini-3.5-flash-lite,gemini-flash-latest,gemini-flash-lite-latest,gemini-3.1-flash-lite,gemini-3.5-flash'
    )
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean),
    geminiRerankModel: (
      process.env.GEMINI_RERANK_MODEL ||
      process.env.GEMINI_MODEL ||
      'gemini-3.5-flash-lite'
    ).trim(),
    geminiEmbeddingModel: (process.env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-001').trim(),
    geminiEmbeddingDim: parseIntEnv('GEMINI_EMBEDDING_DIM', 768),

    // Active Vector Database Provider Selection ('auto' | 'pinecone' | 'qdrant')
    vectorDbProvider: ((process.env.VECTOR_DB_PROVIDER || 'auto').trim().toLowerCase() as
      | 'auto'
      | 'pinecone'
      | 'qdrant'),

    // Pinecone Vector Database Configuration (Server-side only)
    pineconeApiKey: (() => {
      const cleaned = cleanApiKey(process.env.PINECONE_API_KEY);
      return cleaned && !/^https?:\/\//i.test(cleaned) ? cleaned : '';
    })(),
    pineconeKeyLooksLikeUrl: /^https?:\/\//i.test(
      (process.env.PINECONE_API_KEY || '').trim().replace(/^["']|["']$/g, '').trim()
    ),
    pineconeRawKeyUrlHint: /^https?:\/\//i.test(
      (process.env.PINECONE_API_KEY || '').trim().replace(/^["']|["']$/g, '').trim()
    )
      ? (process.env.PINECONE_API_KEY || '').trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '').trim()
      : '',
    pineconeIndexName: (process.env.PINECONE_INDEX_NAME || 'apexeng-gemini').trim().replace(/^["']|["']$/g, '').trim(),
    pineconeHost: (process.env.PINECONE_HOST || '').trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '').trim(),
    pineconeNamespace: (process.env.PINECONE_NAMESPACE || '').trim().replace(/^["']|["']$/g, '').trim(),
    pineconeTimeoutMs: parseIntEnv('PINECONE_TIMEOUT_MS', 10000),
    geminiTimeoutMs: parseIntEnv('GEMINI_TIMEOUT_MS', 20000),

    // Qdrant Vector Database Configuration (Preserved; never deleted)
    qdrantUrl: (process.env.QDRANT_URL || 'http://localhost:6333').trim(),
    qdrantApiKey: (process.env.QDRANT_API_KEY || '').trim() || undefined,
    qdrantCollection: (process.env.QDRANT_COLLECTION || 'apexeng_engineering_chunks').trim(),

    // Chunking Defaults (800-1000 tokens, 150-200 overlap)
    chunkSizeTokens: parseIntEnv('CHUNK_SIZE_TOKENS', 850),
    chunkOverlapTokens: parseIntEnv('CHUNK_OVERLAP_TOKENS', 175),

    // Processing Mode & Adaptive Rendering / OCR / Vision Controls
    defaultProcessingMode: ((process.env.DEFAULT_PROCESSING_MODE || 'fast').toLowerCase() as
      | 'fast'
      | 'balanced'
      | 'complete'),
    enableTextExtraction: parseBoolEnv('ENABLE_TEXT_EXTRACTION', true),
    enableVisualDetection: parseBoolEnv('ENABLE_VISUAL_DETECTION', true),
    initialInspectDpi: parseIntEnv('PDF_INSPECT_DPI', 85),
    previewRenderDpi: parseIntEnv('PDF_PREVIEW_DPI', 135),
    highResRenderDpi: parseIntEnv('PDF_HIGH_RES_DPI', 180),
    maxImageDimension: parseIntEnv('MAX_IMAGE_DIMENSION', 1600),
    imageOutputFormat: ((process.env.IMAGE_OUTPUT_FORMAT || 'jpeg').toLowerCase() === 'png'
      ? 'png'
      : 'jpeg') as 'jpeg' | 'png',
    jpegQuality: parseIntEnv('JPEG_QUALITY', 88),

    enableOcr: parseBoolEnv('ENABLE_OCR', true),
    ocrMinConfidence: parseIntEnv('OCR_MIN_CONFIDENCE', 60),
    enableVisionAnalysis: parseBoolEnv('ENABLE_VISION_ANALYSIS', true),
    visionConcurrency: Math.max(
      1,
      Math.min(4, parseIntEnv('VISION_CONCURRENCY', isHostedConstrained ? 1 : 2))
    ),
    visionTimeoutMs: parseIntEnv('VISION_TIMEOUT_MS', 45000),
    maxVisionAssetsPerDoc: parseIntEnv(
      'MAX_VISION_ASSETS_PER_DOC',
      isHostedConstrained ? 30 : 60
    ),
    maxConcurrentJobs: Math.max(
      1,
      Math.min(4, parseIntEnv('MAX_CONCURRENT_JOBS', isHostedConstrained ? 1 : 2))
    ),

    // BM25 Parameters
    bm25K1: parseFloatEnv('BM25_K1', 1.5),
    bm25B: parseFloatEnv('BM25_B', 0.75),

    // Hybrid Retrieval & Reranking Defaults
    bm25TopK: parseIntEnv('RETRIEVAL_BM25_TOP_K', 18),
    vectorTopK: parseIntEnv('RETRIEVAL_VECTOR_TOP_K', 18),
    rrfK: parseIntEnv('RRF_K', 60),
    bm25Weight: parseFloatEnv('BM25_WEIGHT', 1.0),
    vectorWeight: parseFloatEnv('VECTOR_WEIGHT', 1.2),
    rerankTopN: parseIntEnv('RERANK_TOP_N', 6),
    enableReranker: parseBoolEnv('ENABLE_RERANKER', true),
    enableWebSearch: parseBoolEnv('ENABLE_WEB_SEARCH', true),
    webSearchTimeoutMs: parseIntEnv('WEB_SEARCH_TIMEOUT_MS', 14000),

    // Upload & Embedding Batch Controls (Token-budgeted + adaptive TPM pacing)
    maxFileSizeBytes: parseIntEnv('MAX_FILE_SIZE_MB', 250) * 1024 * 1024,
    embeddingBatchSize: parseIntEnv('EMBEDDING_BATCH_SIZE', 24),
    embeddingConcurrency: Math.max(1, Math.min(4, parseIntEnv('EMBEDDING_CONCURRENCY', 2))),
    embeddingDelayMs: parseIntEnv('EMBEDDING_DELAY_MS', 0),
    embeddingMaxRetries: parseIntEnv('EMBEDDING_MAX_RETRIES', 4),
  };
}

export const config = buildConfigSnapshot();

export function reloadConfig(): typeof config {
  loadBackendEnv();
  return config;
}

onEnvReloaded(() => {
  Object.assign(config, buildConfigSnapshot());
});
