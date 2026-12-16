import { bm25Index } from './bm25.js';
import { buildVisualAndOcrChunks, chunkExtractedPages } from './chunker.js';
import { config } from './config.js';
import { generateDocumentEmbeddings } from './embeddings.js';
import { ocrEngine } from './ocr.js';
import {
  detectVisualPagesFromPdf,
  extractPdfText,
  type ExtractedPage,
} from './pdfExtractor.js';
import {
  extractMultimodalPageAssets,
  type ExtractedVisualRegion,
} from './pdfMultimodal.js';
import { qdrantStore } from './qdrant.js';
import { storage, type DocumentCheckpoint } from './storage.js';
import type {
  CanonicalDocumentStatus,
  DocumentChunk,
  DocumentStageStatuses,
  DocumentStatus,
  EngineeringDoc,
  IndexingMode,
  IndexingProgressMetrics,
  MultimodalStatus,
  PipelinePerformanceConfig,
  ProcessingMode,
  ProcessingStageName,
  StageErrorInfo,
  VisualAsset,
} from './types.js';
import { analyzeVisualAssetWithGemini } from './vision.js';

export type { IndexingMode };

export function resolvePipelineConfig(
  overrides?: Partial<PipelinePerformanceConfig>
): PipelinePerformanceConfig {
  const clampInt = (val: unknown, min: number, max: number, fallback: number) => {
    const n = typeof val === 'number' ? val : Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  };

  const modeRaw = overrides?.processingMode;
  const processingMode: ProcessingMode =
    modeRaw === 'fast' || modeRaw === 'balanced' || modeRaw === 'complete'
      ? modeRaw
      : config.defaultProcessingMode;

  const modeVisionCap =
    processingMode === 'fast' ? 20 : processingMode === 'balanced' ? 40 : config.maxVisionAssetsPerDoc;

  return {
    processingMode,
    enableTextExtraction:
      typeof overrides?.enableTextExtraction === 'boolean'
        ? overrides.enableTextExtraction
        : config.enableTextExtraction,
    enableVisualDetection:
      typeof overrides?.enableVisualDetection === 'boolean'
        ? overrides.enableVisualDetection
        : config.enableVisualDetection,
    enableOcr:
      typeof overrides?.enableOcr === 'boolean' ? overrides.enableOcr : config.enableOcr,
    enableVisionAnalysis:
      typeof overrides?.enableVisionAnalysis === 'boolean'
        ? overrides.enableVisionAnalysis
        : config.enableVisionAnalysis,
    previewRenderDpi: clampInt(overrides?.previewRenderDpi, 72, 220, config.previewRenderDpi),
    highResRenderDpi: clampInt(overrides?.highResRenderDpi, 120, 300, config.highResRenderDpi),
    maxImageDimension: clampInt(overrides?.maxImageDimension, 640, 2400, config.maxImageDimension),
    visionConcurrency: clampInt(overrides?.visionConcurrency, 1, 4, config.visionConcurrency),
    maxVisionAssetsPerDoc: clampInt(overrides?.maxVisionAssetsPerDoc, 0, 500, modeVisionCap),
    chunkSizeTokens: clampInt(overrides?.chunkSizeTokens, 200, 2000, config.chunkSizeTokens),
    chunkOverlapTokens: clampInt(overrides?.chunkOverlapTokens, 0, 500, config.chunkOverlapTokens),
    embeddingBatchSize: clampInt(overrides?.embeddingBatchSize, 1, 64, config.embeddingBatchSize),
    embeddingConcurrency: clampInt(
      overrides?.embeddingConcurrency,
      1,
      4,
      config.embeddingConcurrency
    ),
    retryAttempts: clampInt(overrides?.retryAttempts, 0, 6, config.embeddingMaxRetries),
    maxConcurrentJobs: clampInt(overrides?.maxConcurrentJobs, 1, 4, config.maxConcurrentJobs),
  };
}

const STAGE_LABELS: Record<ProcessingStageName, string> = {
  uploaded: 'PDF uploaded',
  extracting_text: 'Extracting PDF text',
  chunking_content: 'Chunking text',
  indexing_bm25: 'Building BM25 index',
  generating_embeddings: 'Generating embeddings',
  indexing_qdrant: 'Inserting Qdrant vectors',
  text_indexed: 'Text indexed (searchable)',
  detecting_visual_content: 'Detecting visual pages',
  extracting_images: 'Extracting diagrams & images',
  running_ocr: 'Running selective OCR',
  analyzing_diagrams: 'Analyzing diagrams with Gemini',
  indexing_visual_chunks: 'Indexing visual & OCR chunks',
  final_verification: 'Final verification',
  completed: 'Multimodal complete',
  cancelled: 'Paused / Cancelled',
  failed: 'Failed',
};

function extractErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as Record<string, unknown>;
  if (typeof e.code === 'string' || typeof e.code === 'number') return String(e.code);
  if (typeof e.status === 'number') return `HTTP_${e.status}`;
  const msg = e.message ? String(e.message) : '';
  const httpMatch = msg.match(/\b(400|401|403|404|429|500|502|503)\b/);
  return httpMatch ? `HTTP_${httpMatch[1]}` : undefined;
}

function buildStageError(
  stage: ProcessingStageName,
  err: unknown,
  extra?: { pageNumber?: number; itemId?: string; retryable?: boolean }
): StageErrorInfo {
  const message = err instanceof Error ? err.message : String(err);
  return {
    stage,
    message,
    code: extractErrorCode(err),
    pageNumber: extra?.pageNumber,
    itemId: extra?.itemId,
    retryable: extra?.retryable ?? true,
    timestamp: new Date().toISOString(),
  };
}

function computeEtaMs(elapsedMs: number, progressPct: number): number | null {
  if (elapsedMs < 1500 || progressPct < 8 || progressPct >= 100) return null;
  const totalEstimated = (elapsedMs / progressPct) * 100;
  return Math.max(0, Math.round(totalEstimated - elapsedMs));
}

function makePlaceholderAsset(region: ExtractedVisualRegion, docId: string, docName: string, ocr?: { text: string; confidence: number; lowConfidence: boolean }, visionError?: string): VisualAsset {
  return {
    id: region.id,
    docId,
    docName,
    pageNumber: region.pageNumber,
    contentType: 'diagram',
    sourceKind: region.sourceKind,
    figureNumber: region.figureNumber,
    figureTitle: region.figureTitle,
    diagramType:
      region.sourceKind === 'full_page' ? 'Engineering Document Page' : 'Engineering Visual / Diagram',
    mainComponents: [],
    labelsAndAnnotations: [],
    connectionsAndRelationships: [],
    numericalValues: [],
    technicalExplanation: '',
    visualDescription: ocr?.text
      ? `Visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ''}. OCR text: ${ocr.text}`
      : `Extracted visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ''}.`,
    associatedText: region.associatedText,
    ocrText: ocr?.text || '',
    ocrConfidence: ocr?.confidence || 0,
    ocrLowConfidence: ocr?.lowConfidence || false,
    bbox: region.bbox,
    imageWidth: region.imageWidth,
    imageHeight: region.imageHeight,
    sha256: region.sha256,
    fileName: region.fileName,
    thumbFileName: region.thumbFileName,
    visionAnalyzed: false,
    visionError,
  };
}

function computeStageStatuses(
  cp: DocumentCheckpoint,
  pCfg: PipelinePerformanceConfig,
  currentStage: ProcessingStageName,
  qdrantConnected = true
): DocumentStageStatuses {
  const errs = cp.stageErrors || {};
  const failedVisionCount = Object.keys(cp.visionFailed || {}).length;
  const vectorsDisabled = !config.geminiApiKey || !qdrantConnected;
  return {
    pdfUploaded: 'completed',
    textExtracted: cp.extractionDone
      ? 'completed'
      : errs.textExtracted
        ? 'failed'
        : currentStage === 'extracting_text'
          ? 'in_progress'
          : 'pending',
    bm25Indexed: cp.textBm25Done
      ? 'completed'
      : errs.bm25Indexed
        ? 'failed'
        : currentStage === 'indexing_bm25'
          ? 'in_progress'
          : 'pending',
    embeddingsGenerated: cp.textEmbeddingsDone
      ? 'completed'
      : errs.embeddingsGenerated
        ? 'failed'
        : vectorsDisabled
          ? 'skipped'
          : currentStage === 'generating_embeddings'
            ? 'in_progress'
            : 'pending',
    qdrantIndexed: cp.textQdrantDone
      ? 'completed'
      : errs.qdrantIndexed
        ? 'failed'
        : vectorsDisabled
          ? 'skipped'
          : currentStage === 'indexing_qdrant'
            ? 'in_progress'
            : 'pending',
    visualsExtracted: !pCfg.enableVisualDetection
      ? 'skipped'
      : cp.extractedRegionsDone
        ? 'completed'
        : errs.visualsExtracted
          ? 'failed'
          : currentStage === 'detecting_visual_content' || currentStage === 'extracting_images'
            ? 'in_progress'
            : 'pending',
    ocrCompleted:
      !pCfg.enableVisualDetection || !pCfg.enableOcr
        ? 'skipped'
        : cp.ocrStageDone
          ? 'completed'
          : errs.ocrCompleted
            ? 'failed'
            : currentStage === 'running_ocr'
              ? 'in_progress'
              : 'pending',
    visionAnalyzed:
      !pCfg.enableVisualDetection || !pCfg.enableVisionAnalysis || !config.geminiApiKey
        ? 'skipped'
        : failedVisionCount > 0 && currentStage !== 'analyzing_diagrams'
          ? 'failed'
          : errs.visionAnalyzed
            ? 'failed'
            : cp.visionStageDone
              ? 'completed'
              : currentStage === 'analyzing_diagrams'
                ? 'in_progress'
                : 'pending',
    multimodalCompleted:
      !pCfg.enableVisualDetection || !config.geminiApiKey
        ? 'skipped'
      : cp.multimodalComplete
        ? 'completed'
        : errs.multimodalCompleted
          ? 'failed'
          : currentStage === 'indexing_visual_chunks' || currentStage === 'final_verification'
            ? 'in_progress'
            : 'pending',
  };
}

function computePipelineStatus(
  status: DocumentStatus,
  cp: DocumentCheckpoint,
  pCfg: PipelinePerformanceConfig,
  qdrantConnected = true
): CanonicalDocumentStatus {
  if (status === 'failed' && !cp.textBm25Done && !cp.textQdrantDone) {
    return 'FAILED';
  }
  if (cp.multimodalComplete || (status === 'indexed' && (!pCfg.enableVisualDetection || cp.visionStageDone))) {
    return 'MULTIMODAL_COMPLETE';
  }
  if (cp.textEmbeddingsDone && cp.textQdrantDone) {
    return pCfg.enableVisualDetection ? 'VISION_PENDING' : 'EMBEDDINGS_COMPLETE';
  }
  if (cp.textEmbeddingsDone && !cp.textQdrantDone) {
    return 'EMBEDDINGS_COMPLETE';
  }
  if (cp.textBm25Done && (!config.geminiApiKey || !qdrantConnected)) {
    return 'TEXT_INDEXED';
  }
  if (cp.textBm25Done) {
    return 'EMBEDDINGS_PENDING';
  }
  if (cp.extractionDone) {
    return 'TEXT_INDEXED';
  }
  return 'FAILED';
}

export async function processAndIndexDocument(
  docId: string,
  pdfBuffer: Buffer,
  options?: {
    jobId?: string;
    mode?: IndexingMode;
    pipelineConfig?: Partial<PipelinePerformanceConfig>;
    shouldCancel?: () => boolean;
    onProgressEvent?: (doc: EngineeringDoc) => void;
  }
): Promise<EngineeringDoc> {
  const existing = storage.getDocumentById(docId);
  if (!existing) {
    throw new Error(`Document "${docId}" not found.`);
  }

  const jobId = options?.jobId || existing.jobId || `job-${Date.now()}`;
  const mode: IndexingMode = options?.mode || 'resume';
  const pCfg = resolvePipelineConfig({
    processingMode: existing.processingMode,
    ...options?.pipelineConfig,
  });
  const startMs = Date.now();

  if (mode === 'full') {
    storage.deleteCheckpointDir(docId);
  }

  let cp: DocumentCheckpoint = storage.loadCheckpoint(docId) || {
    docId,
    jobId,
    updatedAt: new Date().toISOString(),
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
    stageErrors: {},
  };

  cp.jobId = jobId;
  cp.pipelineConfig = pCfg;
  cp.stageErrors = cp.stageErrors || {};

  // Migrate any legacy failed vision entries that were mistakenly saved in cp.visionDone with visionAnalyzed=false
  for (const [vid, asset] of Object.entries(cp.visionDone)) {
    if (!asset.visionAnalyzed) {
      cp.visionFailed[vid] = buildStageError('analyzing_diagrams', asset.visionError || 'Previous Vision analysis incomplete', {
        pageNumber: asset.pageNumber,
        itemId: vid,
      });
      delete cp.visionDone[vid];
    }
  }

  const resumed =
    mode !== 'full' &&
    (cp.extractionDone ||
      cp.textBm25Done ||
      cp.renderedPages.length > 0 ||
      Object.keys(cp.ocrDone).length > 0 ||
      Object.keys(cp.visionDone).length > 0 ||
      cp.embeddedChunkIds.length > 0);

  if (mode === 'retry_failed_pages' || mode === 'retry_vision') {
    cp.visionFailed = {};
    cp.visionStageDone = false;
    cp.multimodalChunkingDone = false;
    cp.multimodalBm25Done = false;
    cp.multimodalComplete = false;
    if (cp.stageErrors) {
      delete cp.stageErrors.visionAnalyzed;
      delete cp.stageErrors.multimodalCompleted;
    }
  } else if (mode === 'retry_embeddings') {
    cp.textEmbeddingsDone = false;
    cp.textQdrantDone = false;
    if (cp.stageErrors) {
      delete cp.stageErrors.embeddingsGenerated;
      delete cp.stageErrors.qdrantIndexed;
    }
  } else if (mode === 'retry_qdrant') {
    cp.textQdrantDone = false;
    if (cp.stageErrors) {
      delete cp.stageErrors.qdrantIndexed;
    }
  }

  let currentStage: ProcessingStageName = 'uploaded';
  let qdrantAvailable = true;

  const metrics: IndexingProgressMetrics = {
    jobId,
    processingMode: pCfg.processingMode,
    stage: 'uploaded',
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
    updatedAt: new Date().toISOString(),
    elapsedMs: 0,
    estimatedRemainingMs: null,
    timingsMs: { ...cp.timingsMs },
    resumedFromCheckpoint: resumed,
  };

  const syncProgress = (
    status: DocumentStatus,
    stage: ProcessingStageName,
    progress: number,
    statusMessage: string,
    extra?: Partial<EngineeringDoc>
  ) => {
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
      pipelineStatus: computePipelineStatus(status, cp, pCfg, qdrantAvailable),
      progress: Math.max(0, Math.min(100, Math.round(progress))),
      statusMessage,
      textIndexed: metrics.textIndexed,
      bm25Indexed: metrics.bm25Indexed,
      stageStatuses: computeStageStatuses(cp, pCfg, stage, qdrantAvailable),
      stageErrors: cp.stageErrors && Object.keys(cp.stageErrors).length > 0 ? { ...cp.stageErrors } : undefined,
      metrics: { ...metrics },
      ...extra,
    });
    if (updated && options?.onProgressEvent) {
      options.onProgressEvent(updated);
    }
    return updated;
  };

  const checkCancel = () => {
    if (options?.shouldCancel?.()) {
      throw new Error('JOB_CANCELLED');
    }
  };

  try {
    // =========================================================================
    // PHASE A (TEXT-FIRST FAST PATH): EXTRACT TEXT -> CHUNKS -> BM25 -> EMBEDDINGS -> QDRANT
    // =========================================================================

    // A1. Fast Text-Only Extraction (skips operator-list scan for maximum speed!)
    let extractedPages: ExtractedPage[] | null = cp.extractionDone
      ? storage.loadExtractedPagesCache<ExtractedPage[]>(docId)
      : null;

    if (!extractedPages || !cp.extractionDone) {
      const t0 = Date.now();
      syncProgress(
        'extracting',
        'extracting_text',
        3,
        'Phase 1/2 (Text-First): Extracting text and page metadata...',
        { error: undefined, lastErrorDetails: undefined, ocrRequired: false, multimodalStatus: 'pending' }
      );

      const extraction = await extractPdfText(pdfBuffer, {
        skipOperatorScan: true,
        shouldCancel: options?.shouldCancel,
        onProgress: (processed, total) => {
          metrics.totalPages = total;
          metrics.processedPages = processed;
          metrics.pagesRemaining = Math.max(0, total - processed);
          const pct = 3 + (processed / Math.max(1, total)) * 17;
          syncProgress(
            'extracting',
            'extracting_text',
            pct,
            `Extracting text: page ${processed} / ${total}...`,
            { pageCount: total }
          );
        },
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

    // A2. Text Chunking (overlapping 800-1000 tokens)
    checkCancel();
    let textChunks: DocumentChunk[] = storage
      .getChunks([docId])
      .filter((c) => c.contentType === 'text' || c.contentType === 'table' || c.contentType === 'figure_caption');

    if (!cp.textChunkingDone || (textChunks.length === 0 && !cp.isScannedPdf)) {
      const tChunk = Date.now();
      syncProgress(
        'chunking',
        'chunking_content',
        22,
        `Chunking ${cp.pageCount} pages into overlapping technical segments...`,
        { pageCount: cp.pageCount, pdfMetadata: cp.pdfMetadata, isScannedPdf: cp.isScannedPdf }
      );

      textChunks = pCfg.enableTextExtraction
        ? chunkExtractedPages(docId, existing.name, extractedPages, {
            chunkSizeTokens: pCfg.chunkSizeTokens,
            chunkOverlapTokens: pCfg.chunkOverlapTokens,
          })
        : [];

      cp.textChunkingDone = true;
      cp.timingsMs.textChunking = Date.now() - tChunk;

      // Preserve any already-created visual/ocr chunks if resuming
      const existingNonText = storage
        .getChunks([docId])
        .filter((c) => c.contentType !== 'text' && c.contentType !== 'table' && c.contentType !== 'figure_caption');
      storage.replaceDocumentChunks(docId, [...textChunks, ...existingNonText]);
      storage.saveCheckpoint(docId, cp);
    }

    metrics.chunksGenerated = storage.getChunks([docId]).length;

    // A3. Immediate BM25 Text Indexing (works even without GEMINI_API_KEY!)
    checkCancel();
    if (textChunks.length > 0 && !cp.textBm25Done) {
      const tBm25 = Date.now();
      syncProgress(
        'indexing_bm25',
        'indexing_bm25',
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
        'indexing_bm25',
        'indexing_bm25',
        28,
        `BM25 indexed ${textChunks.length} chunks (text search ready). Checking embeddings & vector store...`,
        {
          bm25Indexed: true,
          chunkCount: textChunks.length,
          textChunkCount: textChunks.length,
          pageCount: cp.pageCount,
          pdfMetadata: cp.pdfMetadata,
          isScannedPdf: cp.isScannedPdf,
        }
      );
    }

    // Check live Qdrant availability BEFORE calling Gemini Embeddings:
    // If Gemini key is missing OR Qdrant is offline (e.g., Render without Qdrant Cloud), complete cleanly as BM25 Ready without burning embedding quota!
    const qStatus = textChunks.length > 0 ? await qdrantStore.getStatus() : { connected: false };
    qdrantAvailable = qStatus.connected;

    if (textChunks.length > 0 && (!config.geminiApiKey || !qdrantAvailable)) {
      if (cp.stageErrors) {
        delete cp.stageErrors.embeddingsGenerated;
        delete cp.stageErrors.qdrantIndexed;
      }
      cp.lastError = undefined;
      storage.saveCheckpoint(docId, cp);

      const totalSec = ((Date.now() - startMs) / 1000).toFixed(1);
      const readyDoc = syncProgress(
        'text_indexed',
        'completed',
        100,
        !qdrantAvailable
          ? `BM25 Indexed & Searchable (${textChunks.length} chunks across ${cp.pageCount} page(s) in ${totalSec}s). Vector storage skipped cleanly while Qdrant is offline.`
          : `BM25 Indexed & Searchable (${textChunks.length} chunks across ${cp.pageCount} page(s) in ${totalSec}s).`,
        {
          textIndexed: false,
          bm25Indexed: true,
          multimodalStatus: 'skipped',
          chunkCount: textChunks.length,
          textChunkCount: textChunks.length,
          pageCount: cp.pageCount,
          pdfMetadata: cp.pdfMetadata,
          isScannedPdf: cp.isScannedPdf,
          error: undefined,
          lastErrorDetails: undefined,
        }
      );
      return readyDoc!;
    }

    // If user requested retry_vision while text embeddings already failed/pending, still only retry Phase B if Phase A done or keep Phase A intact
    // A4 & A5. Text Embeddings + Qdrant Vector Insertion (skip if scanned PDF with 0 text chunks — Phase B OCR will supply chunks)
    if (textChunks.length > 0 && (!cp.textEmbeddingsDone || !cp.textQdrantDone)) {
      checkCancel();
      let activeVectors: number[][] | null = null;
      let embedModelUsed = existing.embeddingModel || config.geminiEmbeddingModel;
      let embedDimUsed = existing.embeddingDimensions || config.geminiEmbeddingDim;

      try {
        if (!cp.textEmbeddingsDone) {
          const tEmbed = Date.now();
          syncProgress(
            'embedding',
            'generating_embeddings',
            30,
            `Generating text embeddings (${cp.embeddedChunkIds.length}/${textChunks.length} cached)...`,
            { bm25Indexed: true, chunkCount: textChunks.length, textChunkCount: textChunks.length }
          );

          const textEmbedResult = await generateDocumentEmbeddings(
            textChunks.map((c) => c.text),
            existing.name,
            (completed, total) => {
              metrics.embeddingsGenerated = completed;
              const pct = 30 + (completed / Math.max(1, total)) * 18;
              syncProgress(
                'embedding',
                'generating_embeddings',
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
              },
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
        if (embedErr instanceof Error && embedErr.message === 'JOB_CANCELLED') {
          throw embedErr;
        }
        const errInfo = buildStageError('generating_embeddings', embedErr);
        cp.stageErrors = { ...(cp.stageErrors || {}), embeddingsGenerated: errInfo };
        cp.lastError = errInfo;
        metrics.lastError = errInfo;
        storage.saveCheckpoint(docId, cp);

        if (cp.textBm25Done) {
          const pendingDoc = syncProgress(
            'text_indexed',
            'generating_embeddings',
            30,
            `Text Indexed – Embeddings Pending (${textChunks.length} chunks searchable via BM25). ${errInfo.message}`,
            {
              textIndexed: false,
              bm25Indexed: true,
              multimodalStatus: 'pending',
              chunkCount: textChunks.length,
              textChunkCount: textChunks.length,
              embeddedChunkCount: cp.embeddedChunkIds.length,
              error: errInfo.message,
              lastErrorDetails: errInfo,
            }
          );
          return pendingDoc!;
        }
        throw embedErr;
      }

      // Batch Upsert Text Vectors into Qdrant (uses cached cp.embeddingsByChunkId on retry_qdrant!)
      try {
        if (!cp.textQdrantDone) {
          checkCancel();
          const tQdrant = Date.now();
          const storedSet = new Set(cp.qdrantUpsertedChunkIds);
          const chunksMissingQdrant =
            mode === 'full' ? textChunks : textChunks.filter((c) => !storedSet.has(c.id));

          let vectorsForMissing: number[][];
          if (activeVectors && mode === 'full') {
            vectorsForMissing = activeVectors;
          } else if (activeVectors && chunksMissingQdrant.length === textChunks.length) {
            vectorsForMissing = activeVectors;
          } else {
            // Check if all missing chunks already have cached embeddings; generate only any missing ones
            const uncachedIdx: number[] = [];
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
                undefined,
                {
                  chunkIds: subsetChunks.map((c) => c.id),
                  existingEmbeddings: cp.embeddingsByChunkId,
                  batchSize: pCfg.embeddingBatchSize,
                  concurrency: pCfg.embeddingConcurrency,
                  maxRetries: pCfg.retryAttempts,
                  shouldCancel: options?.shouldCancel,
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
            'indexing_qdrant',
            'indexing_qdrant',
            49,
            `Inserting ${chunksMissingQdrant.length} text vector(s) into Qdrant...`
          );

          await qdrantStore.upsertDocumentChunks(
            chunksMissingQdrant,
            vectorsForMissing,
            { model: embedModelUsed, dimensions: embedDimUsed },
            {
              replaceExisting: mode === 'full',
              onBatchStored: (storedIds) => {
                for (const id of storedIds) {
                  if (!storedSet.has(id)) {
                    storedSet.add(id);
                    cp.qdrantUpsertedChunkIds.push(id);
                  }
                }
                metrics.vectorsStored = cp.qdrantUpsertedChunkIds.length;
                const pct = 49 + (cp.qdrantUpsertedChunkIds.length / Math.max(1, textChunks.length)) * 6;
                syncProgress(
                  'indexing_qdrant',
                  'indexing_qdrant',
                  pct,
                  `Qdrant text upsert: ${cp.qdrantUpsertedChunkIds.length} / ${textChunks.length} vectors...`
                );
                storage.saveCheckpoint(docId, cp);
              },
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
        if (qdrantErr instanceof Error && qdrantErr.message === 'JOB_CANCELLED') {
          throw qdrantErr;
        }
        const errInfo = buildStageError('indexing_qdrant', qdrantErr);
        cp.stageErrors = { ...(cp.stageErrors || {}), qdrantIndexed: errInfo };
        cp.lastError = errInfo;
        metrics.lastError = errInfo;
        storage.saveCheckpoint(docId, cp);

        if (cp.textBm25Done) {
          const pendingDoc = syncProgress(
            'text_indexed',
            'indexing_qdrant',
            49,
            `Text Indexed – Qdrant Pending (${textChunks.length} chunks searchable via BM25; embeddings cached). ${errInfo.message}`,
            {
              textIndexed: false,
              bm25Indexed: true,
              multimodalStatus: 'pending',
              chunkCount: textChunks.length,
              textChunkCount: textChunks.length,
              embeddedChunkCount: cp.embeddedChunkIds.length,
              embeddingModel: embedModelUsed,
              embeddingDimensions: embedDimUsed,
              error: errInfo.message,
              lastErrorDetails: errInfo,
            }
          );
          return pendingDoc!;
        }
        throw qdrantErr;
      }

      metrics.textIndexed = true;
      metrics.embeddingsGenerated = textChunks.length;
      metrics.vectorsStored = cp.qdrantUpsertedChunkIds.length;

      syncProgress(
        pCfg.enableVisualDetection ? 'text_indexed' : 'indexed',
        'text_indexed',
        pCfg.enableVisualDetection ? 56 : 100,
        pCfg.enableVisualDetection
          ? `Text Indexed & Searchable (${textChunks.length} chunks in BM25 + Qdrant). Running Phase 2 visual analysis...`
          : `Text Indexed (${textChunks.length} chunks). Visual detection disabled.`,
        {
          textIndexed: true,
          bm25Indexed: true,
          multimodalStatus: pCfg.enableVisualDetection ? 'processing' : 'skipped',
          embeddingModel: embedModelUsed,
          embeddingDimensions: embedDimUsed,
          embeddedChunkCount: textChunks.length,
          error: undefined,
          lastErrorDetails: undefined,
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

    // If visual detection is disabled, we are done!
    if (!pCfg.enableVisualDetection) {
      metrics.multimodalComplete = false;
      const doneDoc = syncProgress(
        'indexed',
        'completed',
        100,
        `Indexed ${textChunks.length} text chunks across ${cp.pageCount} page(s).`,
        { multimodalStatus: 'skipped', textIndexed: true, bm25Indexed: true }
      );
      return doneDoc!;
    }

    // =========================================================================
    // PHASE B: VISUAL DETECTION, SELECTIVE RENDERING, OCR, VISION & VISUAL VECTORS
    // =========================================================================
    try {
      // B1. Operator-list visual page classification
      checkCancel();
      if (!cp.classificationDone || cp.classifications.length === 0) {
        const tDetect = Date.now();
        syncProgress(
          metrics.textIndexed ? 'text_indexed' : 'detecting_visuals',
          'detecting_visual_content',
          57,
          'Phase 2/2: Detecting diagrams, embedded images, tables, and scanned pages...',
          { multimodalStatus: 'processing' }
        );

        const detected = await detectVisualPagesFromPdf(pdfBuffer, extractedPages, {
          shouldCancel: options?.shouldCancel,
          onProgress: (processed, total) => {
            const pct = 57 + (processed / Math.max(1, total)) * 6;
            syncProgress(
              metrics.textIndexed ? 'text_indexed' : 'detecting_visuals',
              'detecting_visual_content',
              pct,
              `Scanning PDF layout for diagrams: page ${processed} / ${total}...`
            );
          },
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

      // B2. Selective Adaptive Rendering & Region Extraction
      checkCancel();
      let regions: ExtractedVisualRegion[] | null = cp.extractedRegionsDone
        ? storage.loadDetectedRegionsCache<ExtractedVisualRegion[]>(docId)
        : null;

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
            metrics.textIndexed ? 'text_indexed' : 'rendering_visuals',
            'extracting_images',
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
              const pct = 64 + (count / Math.max(1, total)) * 10;
              syncProgress(
                metrics.textIndexed ? 'text_indexed' : 'rendering_visuals',
                'extracting_images',
                pct,
                `Extracted visual page ${count} / ${total} (PDF page ${pageNum})...`,
                { pageImagesGenerated: cp.renderedPages.length }
              );
              if (count % 5 === 0) {
                storage.saveCheckpoint(docId, cp);
              }
            },
          });

          regions = mm.visualRegions;
          cp.extractedRegionsDone = true;
          cp.timingsMs.visualRendering = Date.now() - tRender;
          storage.saveDetectedRegionsCache(docId, regions);
          storage.saveCheckpoint(docId, cp);
        }
      }

      const visionCap =
        pCfg.maxVisionAssetsPerDoc > 0 ? pCfg.maxVisionAssetsPerDoc : regions.length;
      const prioritizedRegions = [...regions].sort((a, b) => {
        const aScore = (a.figureNumber ? 2 : 0) + (a.sourceKind === 'embedded_image' ? 1 : 0);
        const bScore = (b.figureNumber ? 2 : 0) + (b.sourceKind === 'embedded_image' ? 1 : 0);
        return bScore - aScore;
      });
      const activeRegions = prioritizedRegions.slice(0, visionCap);
      metrics.imagesDetected = activeRegions.length;

      // B3. Selective OCR (cached per region)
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
                lowConfidence: ocr.lowConfidence,
              };
            } else {
              cp.ocrDone[region.id] = { text: '', confidence: 0, lowConfidence: true };
            }
            storage.saveCheckpoint(docId, cp);
          }
          metrics.ocrPagesCompleted = Object.keys(cp.ocrDone).length;
          const pct = 74 + ((i + 1) / ocrTargets.length) * 6;
          syncProgress(
            metrics.textIndexed ? 'text_indexed' : 'ocr_processing',
            'running_ocr',
            pct,
            `Selective OCR: ${i + 1} / ${ocrTargets.length} completed...`,
            { visualAssetCount: activeRegions.length, ocrProcessed: true }
          );
        }
      }
      cp.ocrStageDone = true;
      cp.timingsMs.ocr = (cp.timingsMs.ocr || 0) + (Date.now() - tOcr);
      storage.saveCheckpoint(docId, cp);

      // B4. Concurrent Gemini Vision Analysis (only skips items with visionAnalyzed === true!)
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
            const ocr = cp.ocrDone[region.id] || { text: '', confidence: 0, lowConfidence: false };

            const asset = await analyzeVisualAssetWithGemini({
              docId,
              docName: existing.name,
              region,
              ocrText: ocr.text,
              ocrConfidence: ocr.confidence,
              ocrLowConfidence: ocr.lowConfidence,
              enableVision: pCfg.enableVisionAnalysis,
              retryAttempts: pCfg.retryAttempts,
            });

            if (asset.visionAnalyzed) {
              cp.visionDone[region.id] = asset;
              delete cp.visionFailed[region.id];
            } else if (asset.visionError) {
              cp.visionFailed[region.id] = buildStageError(
                'analyzing_diagrams',
                asset.visionError,
                { pageNumber: region.pageNumber, itemId: region.id }
              );
              cp.lastError = cp.visionFailed[region.id];
            }

            processedThisRun += 1;
            metrics.imagesAnalyzed = Object.keys(cp.visionDone).length;
            metrics.failedItemsCount = Object.keys(cp.visionFailed).length;
            metrics.lastError = cp.lastError;

            const pct = 80 + (processedThisRun / pendingVisionRegions.length) * 10;
            syncProgress(
              metrics.textIndexed ? 'text_indexed' : 'vision_analyzing',
              'analyzing_diagrams',
              pct,
              `Gemini Vision: ${processedThisRun} / ${pendingVisionRegions.length} (${metrics.imagesAnalyzed} analyzed, ${metrics.failedItemsCount} failed)...`,
              {
                visionAnalyzedCount: metrics.imagesAnalyzed,
                visualAssetCount: activeRegions.length,
                lastErrorDetails: cp.lastError,
              }
            );
            storage.saveCheckpoint(docId, cp);
          }
        };

        await Promise.all(Array.from({ length: concurrency }, () => visionWorker()));
      }
      cp.timingsMs.vision = (cp.timingsMs.vision || 0) + (Date.now() - tVision);

      const visualAssets: VisualAsset[] = activeRegions.map((r) => {
        if (cp.visionDone[r.id]) return cp.visionDone[r.id];
        const ocr = cp.ocrDone[r.id];
        const failErr = cp.visionFailed[r.id]?.message;
        return makePlaceholderAsset(r, docId, existing.name, ocr, failErr);
      });
      storage.replaceDocumentVisualAssets(docId, visualAssets);

      // B5. Build Visual + OCR chunks -> update BM25 -> embed & upsert ONLY visual/OCR chunks!
      checkCancel();
      const visualAndOcrChunks = buildVisualAndOcrChunks(
        docId,
        existing.name,
        visualAssets,
        textChunks.length
      );
      const visualChunkCount = visualAndOcrChunks.filter((c) => c.contentType !== 'ocr_text').length;
      const ocrChunkCount = visualAndOcrChunks.filter((c) => c.contentType === 'ocr_text').length;
      const allChunks = [...textChunks, ...visualAndOcrChunks];

      if (allChunks.length === 0) {
        const ocrReqDoc = syncProgress(
          'ocr_required',
          'completed',
          100,
          'No extractable text, OCR text, or visual content could be indexed from this PDF.',
          {
            ocrRequired: true,
            multimodalStatus: 'failed',
            chunkCount: 0,
            textChunkCount: 0,
            visualChunkCount: 0,
            ocrChunkCount: 0,
            embeddedChunkCount: 0,
          }
        );
        return ocrReqDoc!;
      }

      storage.replaceDocumentChunks(docId, allChunks);
      bm25Index.indexDocumentChunks(docId, allChunks);
      metrics.bm25Indexed = true;
      metrics.bm25IndexedChunks = allChunks.length;
      metrics.chunksGenerated = allChunks.length;

      // Embed only chunks not yet in Qdrant/embeddings (especially visual/OCR chunks + any scanned PDF chunks)
      const chunksNeedingVector = allChunks.filter(
        (c) => !cp.qdrantUpsertedChunkIds.includes(c.id)
      );

      let embeddingModelUsed = existing.embeddingModel || config.geminiEmbeddingModel;
      let embeddingDimUsed = existing.embeddingDimensions || config.geminiEmbeddingDim;

      if (chunksNeedingVector.length > 0) {
        syncProgress(
          metrics.textIndexed ? 'text_indexed' : 'embedding',
          'indexing_visual_chunks',
          91,
          `Embedding & storing ${chunksNeedingVector.length} visual/OCR chunk(s) into Qdrant...`,
          {
            chunkCount: allChunks.length,
            textChunkCount: textChunks.length,
            visualChunkCount,
            ocrChunkCount,
          }
        );

        const visEmbedRes = await generateDocumentEmbeddings(
          chunksNeedingVector.map((c) => c.text),
          existing.name,
          (completed, total) => {
            metrics.embeddingsGenerated = textChunks.length + completed;
            const pct = 91 + (completed / Math.max(1, total)) * 4;
            syncProgress(
              metrics.textIndexed ? 'text_indexed' : 'embedding',
              'indexing_visual_chunks',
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
            },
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
            },
          }
        );
      }

      // Final Verification
      syncProgress('verifying', 'final_verification', 98, 'Verifying Qdrant vector counts...');
      const verifiedVectors = await qdrantStore.countByDocId(docId);
      metrics.vectorsStored = verifiedVectors;
      metrics.textIndexed = true;

      const failedVisionCount = Object.keys(cp.visionFailed).length;
      const allVisionOk =
        !pCfg.enableVisionAnalysis || activeRegions.length === 0 || failedVisionCount === 0;
      cp.visionStageDone = allVisionOk;
      cp.multimodalComplete = allVisionOk;
      if (allVisionOk && cp.stageErrors) {
        delete cp.stageErrors.visionAnalyzed;
        delete cp.stageErrors.multimodalCompleted;
      } else if (!allVisionOk) {
        cp.stageErrors = { ...(cp.stageErrors || {}), visionAnalyzed: cp.lastError };
      }
      metrics.multimodalComplete = allVisionOk;
      metrics.failedItemsCount = failedVisionCount;

      cp.embeddingsByChunkId = {};
      storage.saveCheckpoint(docId, cp);

      const totalSec = ((Date.now() - startMs) / 1000).toFixed(1);
      const finalStatus: DocumentStatus = allVisionOk ? 'indexed' : 'text_indexed';
      const finalMmStatus: MultimodalStatus = allVisionOk ? 'completed' : 'failed';

      const completedDoc = syncProgress(
        finalStatus,
        allVisionOk ? 'completed' : 'text_indexed',
        allVisionOk ? 100 : 95,
        allVisionOk
          ? `Multimodal Complete: ${allChunks.length} chunks (${textChunks.length} text, ${visualChunkCount} visual, ${ocrChunkCount} OCR) across ${cp.pageCount} page(s) in ${totalSec}s.`
          : `Text Indexed (${textChunks.length} chunks searchable), but ${failedVisionCount} visual item(s) failed Vision analysis. Click Retry Failed to complete diagrams.`,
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
          error: allVisionOk ? undefined : cp.lastError?.message,
          lastErrorDetails: allVisionOk ? undefined : cp.lastError,
        }
      );

      return completedDoc!;
    } catch (phaseBErr) {
      if (phaseBErr instanceof Error && phaseBErr.message === 'JOB_CANCELLED') {
        throw phaseBErr;
      }
      const errInfo = buildStageError(currentStage, phaseBErr);
      cp.lastError = errInfo;
      metrics.lastError = errInfo;
      storage.saveCheckpoint(docId, cp);

      // If Phase A text/BM25 indexing already succeeded, preserve Text Indexed searchability!
      if (metrics.textIndexed || metrics.bm25Indexed) {
        const partialDoc = syncProgress(
          'text_indexed',
          'text_indexed',
          storage.getDocumentById(docId)?.progress ?? 75,
          metrics.textIndexed
            ? `Text Indexed & Searchable (${textChunks.length} text chunks). Visual stage "${errInfo.stage}" failed: ${errInfo.message}`
            : `Text Indexed – Embeddings Pending (${textChunks.length} chunks searchable via BM25). Stage "${errInfo.stage}" failed: ${errInfo.message}`,
          {
            textIndexed: metrics.textIndexed,
            bm25Indexed: metrics.bm25Indexed,
            multimodalStatus: 'failed',
            error: errInfo.message,
            lastErrorDetails: errInfo,
          }
        );
        return partialDoc!;
      }

      throw phaseBErr;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    storage.saveCheckpoint(docId, cp);
    const latestProgress = storage.getDocumentById(docId)?.progress ?? existing.progress ?? 0;

    if (msg === 'JOB_CANCELLED') {
      const cancelledDoc = syncProgress(
        metrics.textIndexed || metrics.bm25Indexed ? 'text_indexed' : 'cancelled',
        'cancelled',
        latestProgress,
        metrics.textIndexed
          ? 'Text Indexed & Searchable. Background visual indexing paused — click Resume to continue diagrams.'
          : metrics.bm25Indexed
            ? 'Text Indexed – Embeddings Pending (BM25 searchable). Checkpoints saved — click Resume to continue.'
            : 'Indexing paused/cancelled. Checkpoints saved — click Resume to continue.',
        {
          multimodalStatus: metrics.textIndexed || metrics.bm25Indexed ? 'pending' : existing.multimodalStatus,
          error: 'Cancelled by user (checkpoints preserved)',
        }
      );
      return cancelledDoc!;
    }

    const errInfo = buildStageError(currentStage, err);
    cp.lastError = errInfo;
    metrics.lastError = errInfo;
    storage.saveCheckpoint(docId, cp);

    console.error(`[Indexer] Failed at stage "${errInfo.stage}" for ${docId} (${existing.name}):`, err);
    if (metrics.bm25Indexed || metrics.textIndexed) {
      const preservedDoc = syncProgress(
        'text_indexed',
        errInfo.stage,
        latestProgress,
        metrics.textIndexed
          ? `Text Indexed & Searchable. Stage "${STAGE_LABELS[errInfo.stage] || errInfo.stage}" failed: ${errInfo.message}`
          : `Text Indexed – Embeddings Pending (searchable via BM25). ${errInfo.message}`,
        {
          textIndexed: metrics.textIndexed,
          bm25Indexed: metrics.bm25Indexed,
          multimodalStatus: 'failed',
          error: errInfo.message,
          lastErrorDetails: errInfo,
        }
      );
      return preservedDoc!;
    }

    const failedDoc = syncProgress(
      'failed',
      'failed',
      latestProgress,
      `Failed at ${STAGE_LABELS[errInfo.stage] || errInfo.stage}: ${errInfo.message}`,
      {
        multimodalStatus: 'failed',
        error: errInfo.message,
        lastErrorDetails: errInfo,
      }
    );
    return failedDoc!;
  }
}
