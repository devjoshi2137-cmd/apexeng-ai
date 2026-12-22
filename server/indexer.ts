import { bm25Index } from './bm25.js';
import { buildVisualAndOcrChunks, chunkExtractedPages } from './chunker.js';
import { config } from './config.js';
import {
  generateDocumentEmbeddings,
  isDailyQuotaError,
  isRateLimitError,
  parseRetryDelayMs,
} from './embeddings.js';
import { ocrEngine } from './ocr.js';
import {
  detectVisualPagesFromPdf,
  extractPdfText,
  type ExtractedPage,
} from './pdfExtractor.js';
import {
  extractMultimodalPageAssets,
  extractStandaloneImageAsset,
  type ExtractedVisualRegion,
} from './pdfMultimodal.js';
import { PINECONE_INFERENCE_EMBED_MODEL, pineconeStore } from './pinecone.js';
import { selectActiveVectorStore, type ActiveVectorProvider, type VectorStoreAdapter } from './vectorStore.js';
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
import {
  detectCommercialDocumentProfile,
  extractSpreadsheetDocument,
  isSpreadsheetFilenameOrMime,
} from './spreadsheetExtractor.js';
import { extractYouTubeDocument } from './youtubeExtractor.js';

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
    maxVisionAssetsPerDoc:
      processingMode === 'fast'
        ? clampInt(overrides?.maxVisionAssetsPerDoc, 0, 20, 20)
        : clampInt(overrides?.maxVisionAssetsPerDoc, 0, 500, modeVisionCap),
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
  indexing_qdrant: 'Inserting vectors',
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
  vectorAvailable = true,
  activeProvider: ActiveVectorProvider = 'qdrant'
): DocumentStageStatuses {
  const errs = cp.stageErrors || {};
  const failedVisionCount = Object.keys(cp.visionFailed || {}).length;
  const vectorsDisabled = !config.geminiApiKey || !vectorAvailable;
  const textVectorsDone =
    activeProvider === 'pinecone'
      ? Boolean(cp.textPineconeDone)
      : activeProvider === 'qdrant'
        ? Boolean(cp.textQdrantDone)
        : Boolean(cp.textPineconeDone || cp.textQdrantDone);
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
    qdrantIndexed: textVectorsDone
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
  vectorConnected = true,
  activeProvider: ActiveVectorProvider = 'qdrant'
): CanonicalDocumentStatus {
  const textVectorsDone =
    activeProvider === 'pinecone'
      ? Boolean(cp.textPineconeDone)
      : activeProvider === 'qdrant'
        ? Boolean(cp.textQdrantDone)
        : Boolean(cp.textPineconeDone || cp.textQdrantDone);
  if (status === 'failed' && !cp.textBm25Done && !textVectorsDone) {
    return 'FAILED';
  }
  if (cp.multimodalComplete || (status === 'indexed' && (!pCfg.enableVisualDetection || cp.visionStageDone))) {
    return 'MULTIMODAL_COMPLETE';
  }
  if (cp.textEmbeddingsDone && textVectorsDone) {
    return pCfg.enableVisualDetection ? 'VISION_PENDING' : 'EMBEDDINGS_COMPLETE';
  }
  if (cp.textEmbeddingsDone && !textVectorsDone) {
    return 'EMBEDDINGS_COMPLETE';
  }
  if (cp.textBm25Done && (!config.geminiApiKey || !vectorConnected)) {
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
    onScheduleContinuation?: (delayMs: number) => void;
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
    pineconeUpsertedChunkIds: [],
    textPineconeDone: false,
    timingsMs: {},
    stageErrors: {},
  };

  cp.jobId = jobId;
  cp.pipelineConfig = pCfg;
  cp.stageErrors = cp.stageErrors || {};
  cp.pineconeUpsertedChunkIds = cp.pineconeUpsertedChunkIds || [];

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
    cp.textPineconeDone = false;
    if (cp.stageErrors) {
      delete cp.stageErrors.embeddingsGenerated;
      delete cp.stageErrors.qdrantIndexed;
    }
  } else if (mode === 'retry_qdrant' || mode === 'retry_vectors') {
    cp.textQdrantDone = false;
    cp.textPineconeDone = false;
    if (cp.stageErrors) {
      delete cp.stageErrors.qdrantIndexed;
    }
  }

  let currentStage: ProcessingStageName = 'uploaded';
  let vectorAvailable = true;
  let activeVectorProvider: ActiveVectorProvider =
    cp.activeVectorProvider || (cp.textPineconeDone ? 'pinecone' : 'qdrant');
  const getUpsertedChunkIds = (): string[] =>
    activeVectorProvider === 'pinecone'
      ? (cp.pineconeUpsertedChunkIds = cp.pineconeUpsertedChunkIds || [])
      : cp.qdrantUpsertedChunkIds;
  const isTextVectorDone = (): boolean =>
    activeVectorProvider === 'pinecone' ? Boolean(cp.textPineconeDone) : Boolean(cp.textQdrantDone);

  const metrics: IndexingProgressMetrics = {
    jobId,
    processingMode: pCfg.processingMode,
    stage: 'uploaded',
    stageLabel: STAGE_LABELS.uploaded,
    textIndexed: isTextVectorDone(),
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
    vectorsStored: getUpsertedChunkIds().length,
    startedAt: new Date(startMs).toISOString(),
    updatedAt: new Date().toISOString(),
    elapsedMs: 0,
    estimatedRemainingMs: null,
    timingsMs: { ...cp.timingsMs },
    resumedFromCheckpoint: resumed,
  };

  const isImageDoc = Boolean(
    existing.mimeType?.startsWith('image/') ||
      /\.(png|jpe?g|webp|bmp|gif)$/i.test(existing.storedFileName || existing.name)
  );
  const isSpreadsheetDoc = Boolean(
    existing.fileKind === 'spreadsheet' ||
      isSpreadsheetFilenameOrMime(existing.storedFileName || existing.name, existing.mimeType)
  );
  const isYoutubeDoc = Boolean(
    existing.fileKind === 'youtube' ||
      existing.mimeType === 'application/vnd.apexeng.youtube+json' ||
      Boolean(existing.youtubeVideoId)
  );

  const shouldRunVisualPhase = () =>
    !isSpreadsheetDoc &&
    !isYoutubeDoc &&
    (isImageDoc ||
      (pCfg.enableVisualDetection &&
        (pCfg.processingMode !== 'fast' ||
          cp.isScannedPdf ||
          (cp.pageCount > 0 && cp.pageCount <= 15) ||
          mode === 'retry_vision' ||
          mode === 'retry_failed_pages')));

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
    const effectiveCfg = { ...pCfg, enableVisualDetection: shouldRunVisualPhase() };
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
      pipelineStatus: computePipelineStatus(
        status,
        cp,
        effectiveCfg,
        vectorAvailable,
        activeVectorProvider
      ),
      progress: Math.max(0, Math.min(100, Math.round(progress))),
      statusMessage,
      textIndexed: metrics.textIndexed,
      bm25Indexed: metrics.bm25Indexed,
      vectorProvider: activeVectorProvider,
      stageStatuses: computeStageStatuses(cp, effectiveCfg, stage, vectorAvailable, activeVectorProvider),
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
    // STANDALONE SCHEMATIC / ENGINEERING IMAGE PIPELINE (Same Upload Button)
    // =========================================================================
    if (isImageDoc) {
      checkCancel();
      syncProgress(
        'rendering_visuals',
        'extracting_images',
        18,
        `Preparing schematic diagram "${existing.name}" for OCR & Vision analysis...`,
        { pageCount: 1, multimodalStatus: 'processing', error: undefined, lastErrorDetails: undefined }
      );

      const { region, regions } = await extractStandaloneImageAsset(
        pdfBuffer,
        docId,
        existing.name,
        pCfg.maxImageDimension
      );
      cp.pageCount = 1;
      cp.extractionDone = true;
      cp.classificationDone = true;
      cp.extractedRegionsDone = true;
      cp.renderedPages = [1];
      cp.textChunkingDone = true;
      metrics.totalPages = 1;
      metrics.processedPages = 1;
      metrics.pagesRemaining = 0;
      metrics.visualPagesDetected = 1;
      metrics.pagesRendered = 1;
      metrics.imagesDetected = regions.length;
      storage.saveDetectedRegionsCache(docId, regions);
      storage.saveCheckpoint(docId, cp);

      checkCancel();
      if (pCfg.enableOcr) {
        for (let ri = 0; ri < regions.length; ri++) {
          checkCancel();
          const reg = regions[ri];
          if (!cp.ocrDone[reg.id]) {
            syncProgress(
              'ocr_processing',
              'running_ocr',
              32 + ((ri + 1) / regions.length) * 18,
              `Running OCR on schematic zone ${ri + 1} / ${regions.length}...`
            );
            const imgBuf = reg.imageBuffer || storage.readAssetBuffer(docId, reg.fileName);
            if (imgBuf) {
              const ocr = await ocrEngine.recognizeImage(imgBuf);
              cp.ocrDone[reg.id] = {
                text: ocr.text,
                confidence: ocr.confidence,
                lowConfidence: ocr.lowConfidence,
              };
              storage.saveCheckpoint(docId, cp);
            }
          }
        }
        metrics.ocrPagesCompleted = Object.keys(cp.ocrDone).length;
      }
      cp.ocrStageDone = true;
      const primaryOcrResult = cp.ocrDone[region.id] || { text: '', confidence: 0, lowConfidence: false };

      checkCancel();
      const pendingImageRegions = regions.filter((r) => !cp.visionDone[r.id]?.visionAnalyzed);
      if (pendingImageRegions.length > 0) {
        let cursor = 0;
        let doneThisRun = 0;
        const imgConcurrency = Math.min(2, pCfg.visionConcurrency, pendingImageRegions.length);
        const runTileWorker = async () => {
          while (cursor < pendingImageRegions.length) {
            checkCancel();
            const rIdx = cursor++;
            const reg = pendingImageRegions[rIdx];
            const regOcr = cp.ocrDone[reg.id] || { text: '', confidence: 0, lowConfidence: false };
            const asset = await analyzeVisualAssetWithGemini({
              docId,
              docName: existing.name,
              region: reg,
              ocrText: regOcr.text,
              ocrConfidence: regOcr.confidence,
              ocrLowConfidence: regOcr.lowConfidence,
              enableVision: pCfg.enableVisionAnalysis,
              retryAttempts: pCfg.retryAttempts,
            });
            if (asset.visionAnalyzed) {
              cp.visionDone[reg.id] = asset;
              delete cp.visionFailed[reg.id];
            } else if (asset.visionError) {
              cp.visionFailed[reg.id] = buildStageError('analyzing_diagrams', asset.visionError, {
                pageNumber: 1,
                itemId: reg.id,
              });
            }
            doneThisRun += 1;
            metrics.imagesAnalyzed = Object.keys(cp.visionDone).length;
            metrics.failedItemsCount = Object.keys(cp.visionFailed).length;
            syncProgress(
              'vision_analyzing',
              'analyzing_diagrams',
              52 + (doneThisRun / pendingImageRegions.length) * 24,
              `Analyzing schematic zones: ${doneThisRun} / ${pendingImageRegions.length} (${regions.length} high-res regions)...`,
              { visualAssetCount: regions.length, visionAnalyzedCount: metrics.imagesAnalyzed, ocrProcessed: Boolean(primaryOcrResult.text) }
            );
            storage.saveCheckpoint(docId, cp);
          }
        };
        await Promise.all(Array.from({ length: imgConcurrency }, () => runTileWorker()));
      }

      const analyzedAssets: VisualAsset[] = regions.map((r) => {
        if (cp.visionDone[r.id]) return cp.visionDone[r.id];
        const rOcr = cp.ocrDone[r.id];
        const rErr = cp.visionFailed[r.id]?.message;
        return makePlaceholderAsset(r, docId, existing.name, rOcr, rErr);
      });
      const analyzedAsset = analyzedAssets[0];

      storage.replaceDocumentVisualAssets(docId, analyzedAssets);
      let schematicChunks = buildVisualAndOcrChunks(docId, existing.name, analyzedAssets, 0);
      if (schematicChunks.length === 0) {
        const fallbackText = `Engineering schematic diagram: ${existing.name}. ${primaryOcrResult.text || analyzedAsset.visualDescription || ''}`.trim();
        schematicChunks = [
          {
            id: `${docId}-vis-0`,
            docId,
            docName: existing.name,
            pageNumber: 1,
            pageEnd: 1,
            chunkIndex: 0,
            contentType: 'diagram',
            text: fallbackText,
            tokenCount: Math.max(10, Math.ceil(fallbackText.length / 4)),
            charCount: fallbackText.length,
            imageId: analyzedAsset.id,
            figureTitle: existing.name,
            visualDescription: analyzedAsset.visualDescription || fallbackText,
            ocrText: primaryOcrResult.text || undefined,
            ocrConfidence: primaryOcrResult.confidence,
            bbox: region.bbox,
            assetUrl: `/api/assets/${encodeURIComponent(docId)}/${encodeURIComponent(region.fileName)}`,
            thumbUrl: `/api/assets/${encodeURIComponent(docId)}/${encodeURIComponent(region.thumbFileName)}`,
          },
        ];
      }

      storage.replaceDocumentChunks(docId, schematicChunks);
      bm25Index.indexDocumentChunks(docId, schematicChunks);
      cp.textBm25Done = true;
      metrics.bm25Indexed = true;
      metrics.bm25IndexedChunks = schematicChunks.length;
      metrics.chunksGenerated = schematicChunks.length;

      const vectorSelection = await selectActiveVectorStore();
      const activeStore: VectorStoreAdapter | null = vectorSelection.store;
      activeVectorProvider = vectorSelection.provider;
      let embedModelUsed = config.geminiEmbeddingModel;
      let embedDimUsed = config.geminiEmbeddingDim;
      let storedCount = 0;

      if (activeStore) {
        syncProgress(
          'indexing_qdrant',
          'indexing_visual_chunks',
          82,
          `Indexing schematic vectors into ${vectorSelection.status.label}...`
        );
        try {
          if (activeVectorProvider === 'pinecone' && !config.geminiApiKey) {
            const infRes = await pineconeStore.embedPassagesWithInference(
              schematicChunks.map((c) => c.text),
              { chunkIds: schematicChunks.map((c) => c.id), shouldCancel: options?.shouldCancel }
            );
            embedModelUsed = infRes.model;
            embedDimUsed = infRes.dimensions;
            await activeStore.upsertDocumentChunks(schematicChunks, infRes.vectors, {
              model: embedModelUsed,
              dimensions: embedDimUsed,
            });
          } else {
            const embRes = await generateDocumentEmbeddings(
              schematicChunks.map((c) => c.text),
              existing.name,
              undefined,
              {
                chunkIds: schematicChunks.map((c) => c.id),
                batchSize: pCfg.embeddingBatchSize,
                concurrency: 1,
                maxRetries: pCfg.retryAttempts,
                failFastOnQuotaCooldown: true,
                shouldCancel: options?.shouldCancel,
              }
            );
            embedModelUsed = embRes.model;
            embedDimUsed = embRes.dimensions;
            await activeStore.upsertDocumentChunks(schematicChunks, embRes.vectors, {
              model: embedModelUsed,
              dimensions: embedDimUsed,
            });
          }
          storedCount = schematicChunks.length;
          cp.embeddedChunkIds = schematicChunks.map((c) => c.id);
          if (activeVectorProvider === 'pinecone') {
            cp.pineconeUpsertedChunkIds = schematicChunks.map((c) => c.id);
            cp.textPineconeDone = true;
          } else {
            cp.qdrantUpsertedChunkIds = schematicChunks.map((c) => c.id);
            cp.textQdrantDone = true;
          }
          cp.textEmbeddingsDone = true;
        } catch (embErr) {
          if (activeVectorProvider === 'pinecone' && isRateLimitError(embErr)) {
            const infRes = await pineconeStore.embedPassagesWithInference(
              schematicChunks.map((c) => c.text),
              { chunkIds: schematicChunks.map((c) => c.id), shouldCancel: options?.shouldCancel }
            );
            embedModelUsed = infRes.model;
            embedDimUsed = infRes.dimensions;
            await activeStore.upsertDocumentChunks(schematicChunks, infRes.vectors, {
              model: embedModelUsed,
              dimensions: embedDimUsed,
            });
            storedCount = schematicChunks.length;
            cp.embeddedChunkIds = schematicChunks.map((c) => c.id);
            cp.pineconeUpsertedChunkIds = schematicChunks.map((c) => c.id);
            cp.textPineconeDone = true;
            cp.textEmbeddingsDone = true;
          } else {
            vectorAvailable = false;
            cp.stageErrors = {
              ...(cp.stageErrors || {}),
              embeddingsGenerated: buildStageError('generating_embeddings', embErr),
            };
          }
        }
      }

      cp.visionStageDone = Boolean(analyzedAsset.visionAnalyzed);
      cp.multimodalComplete = Boolean(analyzedAsset.visionAnalyzed);
      cp.multimodalChunkingDone = true;
      cp.multimodalBm25Done = true;
      storage.saveCheckpoint(docId, cp);

      const anyVisionOk = analyzedAssets.some((a) => a.visionAnalyzed);
      const totalComponents = analyzedAssets.reduce((sum, a) => sum + a.mainComponents.length, 0);
      const anyOcrText = analyzedAssets.some((a) => Boolean(a.ocrText?.trim())) || Boolean(primaryOcrResult.text);

      metrics.textIndexed = storedCount > 0;
      metrics.embeddingsGenerated = storedCount;
      metrics.vectorsStored = storedCount;
      metrics.multimodalComplete = anyVisionOk;

      const finalDoc = syncProgress(
        'indexed',
        'completed',
        100,
        anyVisionOk
          ? `Schematic Diagram Indexed (${regions.length} high-res zones, ${totalComponents} components, ${schematicChunks.length} searchable segments).`
          : `Schematic Diagram Ready (${regions.length} high-res zones, ${schematicChunks.length} OCR/diagram segment(s)).`,
        {
          pageCount: 1,
          textIndexed: storedCount > 0 || schematicChunks.length > 0,
          bm25Indexed: true,
          multimodalStatus: anyVisionOk ? 'completed' : 'skipped',
          chunkCount: schematicChunks.length,
          textChunkCount: 0,
          visualChunkCount: schematicChunks.filter((c) => c.contentType !== 'ocr_text').length,
          ocrChunkCount: schematicChunks.filter((c) => c.contentType === 'ocr_text').length,
          visualAssetCount: analyzedAssets.length,
          visionAnalyzedCount: metrics.imagesAnalyzed,
          pageImagesGenerated: 1,
          embeddedChunkCount: storedCount,
          embeddingModel: embedModelUsed,
          embeddingDimensions: embedDimUsed,
          vectorProvider: storedCount > 0 ? activeVectorProvider : 'none',
          ocrProcessed: anyOcrText,
          ocrRequired: false,
        }
      );
      return finalDoc!;
    }

    // =========================================================================
    // PHASE A (TEXT-FIRST / SPREADSHEET PATH): EXTRACT -> CHUNKS -> BM25 -> EMBEDDINGS -> VECTOR DB
    // =========================================================================

    let extractedPages: ExtractedPage[] | null = null;
    let textChunks: DocumentChunk[] = storage
      .getChunks([docId])
      .filter((c) => c.contentType === 'text' || c.contentType === 'table' || c.contentType === 'figure_caption');

    if (isSpreadsheetDoc) {
      checkCancel();
      if (!cp.extractionDone || !cp.textChunkingDone || textChunks.length === 0) {
        const t0 = Date.now();
        syncProgress(
          'extracting',
          'extracting_text',
          8,
          `Parsing Excel / CSV sheets and detecting structured document fields in "${existing.name}"...`,
          { error: undefined, lastErrorDetails: undefined, ocrRequired: false, multimodalStatus: 'skipped' }
        );
        const ss = extractSpreadsheetDocument(docId, existing.name, pdfBuffer, {
          chunkSizeTokens: pCfg.chunkSizeTokens,
        });
        extractedPages = ss.extractedPages;
        textChunks = ss.chunks;
        cp.extractionDone = true;
        cp.pageCount = ss.sheetCount;
        cp.isScannedPdf = false;
        cp.textChunkingDone = true;
        cp.classificationDone = true;
        cp.visionStageDone = true;
        cp.multimodalComplete = true;
        cp.timingsMs.textExtraction = Date.now() - t0;
        cp.timingsMs.textChunking = Date.now() - t0;

        storage.saveSpreadsheetPreviewCache(docId, ss.preview);
        storage.saveExtractedPagesCache(docId, ss.extractedPages);
        storage.replaceDocumentChunks(docId, textChunks);
        storage.saveCheckpoint(docId, cp);
        syncProgress(
          'chunking',
          'chunking_content',
          22,
          `Extracted ${ss.sheetCount} sheet(s) (${ss.primaryDocTypeLabel}, ${textChunks.length} searchable table segments).`,
          {
            fileKind: 'spreadsheet',
            documentCategoryType: ss.primaryDocType,
            sheetNames: ss.sheetNames,
            sheetCount: ss.sheetCount,
            pageCount: ss.sheetCount,
            chunkCount: textChunks.length,
            textChunkCount: textChunks.length,
          }
        );
      }
      metrics.totalPages = cp.pageCount;
      metrics.processedPages = cp.pageCount;
      metrics.pagesRemaining = 0;
    } else if (isYoutubeDoc) {
      checkCancel();
      if (!cp.extractionDone || !cp.textChunkingDone || textChunks.length === 0) {
        const t0 = Date.now();
        let targetUrl = existing.sourceUrl || '';
        if (!targetUrl && pdfBuffer.length > 0) {
          try {
            const parsedJson = JSON.parse(pdfBuffer.toString('utf8')) as { url?: string };
            if (parsedJson.url) targetUrl = parsedJson.url;
          } catch {
            // ignore
          }
        }
        syncProgress(
          'extracting',
          'extracting_text',
          10,
          `Extracting YouTube metadata, timestamped captions & AI video analysis...`,
          { error: undefined, lastErrorDetails: undefined, ocrRequired: false, multimodalStatus: 'processing' }
        );
        const yt = await extractYouTubeDocument(docId, targetUrl, {
          chunkSizeTokens: pCfg.chunkSizeTokens,
        });
        extractedPages = yt.extractedPages;
        textChunks = yt.chunks;
        cp.extractionDone = true;
        cp.pageCount = yt.extractedPages.length;
        cp.isScannedPdf = false;
        cp.textChunkingDone = true;
        cp.classificationDone = true;
        cp.visionStageDone = true;
        cp.multimodalComplete = true;
        cp.timingsMs.textExtraction = Date.now() - t0;
        cp.timingsMs.textChunking = Date.now() - t0;

        storage.saveYoutubePreviewCache(docId, yt.preview);
        storage.saveExtractedPagesCache(docId, yt.extractedPages);
        storage.replaceDocumentChunks(docId, textChunks);
        storage.saveCheckpoint(docId, cp);
        syncProgress(
          'chunking',
          'chunking_content',
          24,
          `Extracted YouTube video "${yt.title}" (${yt.preview.segments.length} timestamped segments).`,
          {
            name: yt.title,
            fileKind: 'youtube',
            sourceUrl: yt.parsed.canonicalUrl,
            youtubeVideoId: yt.parsed.videoId,
            youtubeThumbnailUrl: yt.parsed.thumbnailUrl,
            durationSeconds: yt.durationSeconds,
            documentCategoryType: 'youtube_video',
            summary: `YouTube Video (${yt.author}): ${yt.title}`,
            pageCount: yt.extractedPages.length,
            chunkCount: textChunks.length,
            textChunkCount: textChunks.length,
            multimodalStatus: yt.preview.aiOverview ? 'completed' : 'skipped',
          }
        );
      }
      metrics.totalPages = cp.pageCount;
      metrics.processedPages = cp.pageCount;
      metrics.pagesRemaining = 0;
    } else {
      // A1. Fast Text-Only PDF Extraction (skips operator-list scan and skips reloading on resume when text chunking is already complete!)
      const needExtractedPages = !cp.textChunkingDone || shouldRunVisualPhase();
      extractedPages =
        needExtractedPages && cp.extractionDone
          ? storage.loadExtractedPagesCache<ExtractedPage[]>(docId)
          : null;

      if (needExtractedPages && (!extractedPages || !cp.extractionDone)) {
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

        // Detect commercial document types (e-way bill, invoice, PO, receipt, memo, bill of exchange) in PDFs
        const sampleText = extractedPages
          .slice(0, 3)
          .map((p) => p.text)
          .join('\n');
        const profile = detectCommercialDocumentProfile(sampleText, existing.name);
        if (profile.isCommercial && profile.docType !== 'general') {
          storage.updateDocument(docId, {
            fileKind: 'pdf',
            documentCategoryType: profile.docType,
          });
        }

        // Avoid writing a 15-25 MB line-bbox JSON cache during Fast Indexing on huge digital books (saves event-loop time);
        // smaller PDFs and visual/scanned runs persist it immediately.
        if (shouldRunVisualPhase() || extraction.pageCount <= 120) {
          storage.saveExtractedPagesCache(docId, extractedPages);
        }
        storage.saveCheckpoint(docId, cp);
      }

      metrics.totalPages = cp.pageCount;
      metrics.processedPages = cp.pageCount;
      metrics.pagesRemaining = 0;

      // A2. Text Chunking (overlapping 800-1000 tokens)
      checkCancel();
      if (!cp.textChunkingDone || (textChunks.length === 0 && !cp.isScannedPdf)) {
        const tChunk = Date.now();
        syncProgress(
          'chunking',
          'chunking_content',
          22,
          `Chunking ${cp.pageCount} pages into overlapping technical segments...`,
          { pageCount: cp.pageCount, pdfMetadata: cp.pdfMetadata, isScannedPdf: cp.isScannedPdf }
        );

        textChunks = pCfg.enableTextExtraction && extractedPages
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

      // Release raw extracted page structures immediately in Fast mode to keep RAM low on huge PDFs
      if (!shouldRunVisualPhase()) {
        extractedPages = null;
      }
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

    // Check live vector DB availability (Pinecone or Qdrant) BEFORE calling Gemini Embeddings:
    // If Gemini key is missing OR no vector store is reachable, complete cleanly as BM25 Ready without burning embedding quota!
    const vectorSelection = await selectActiveVectorStore(false);
    vectorAvailable = Boolean(vectorSelection.store);
    activeVectorProvider = vectorSelection.provider;
    if (vectorSelection.provider !== 'none') {
      cp.activeVectorProvider = vectorSelection.provider;
    }
    const activeTargetSignature =
      vectorSelection.provider === 'pinecone'
        ? `pinecone:${config.pineconeIndexName}:${config.pineconeNamespace}:${config.geminiEmbeddingDim}`
        : vectorSelection.provider === 'qdrant'
          ? `qdrant:${config.qdrantCollection}:${config.geminiEmbeddingDim}`
          : 'none';

    if (
      activeTargetSignature !== 'none' &&
      cp.vectorTargetSignature &&
      cp.vectorTargetSignature !== activeTargetSignature
    ) {
      console.log(
        `[Indexer] Vector target changed for "${existing.name}" (${cp.vectorTargetSignature} -> ${activeTargetSignature}); resetting stale vector upsert state for clean 768d re-index.`
      );
      if (vectorSelection.provider === 'pinecone') {
        cp.textPineconeDone = false;
        cp.pineconeUpsertedChunkIds = [];
      } else if (vectorSelection.provider === 'qdrant') {
        cp.textQdrantDone = false;
        cp.qdrantUpsertedChunkIds = [];
      }
      // Drop any cached vectors whose dimension doesn't match configured 768d
      for (const [cid, vec] of Object.entries(cp.embeddingsByChunkId)) {
        if (!Array.isArray(vec) || vec.length !== config.geminiEmbeddingDim) {
          delete cp.embeddingsByChunkId[cid];
        }
      }
      cp.embeddedChunkIds = cp.embeddedChunkIds.filter(
        (cid) => Array.isArray(cp.embeddingsByChunkId[cid]) && cp.embeddingsByChunkId[cid].length === config.geminiEmbeddingDim
      );
      if (cp.embeddedChunkIds.length < textChunks.length) {
        cp.textEmbeddingsDone = false;
      }
      cp.vectorTargetSignature = activeTargetSignature;
      storage.saveCheckpoint(docId, cp);
    } else if (activeTargetSignature !== 'none' && !cp.vectorTargetSignature) {
      cp.vectorTargetSignature = activeTargetSignature;
    }

    const vectorProviderLabel =
      vectorSelection.provider === 'pinecone'
        ? 'Pinecone'
        : vectorSelection.provider === 'qdrant'
          ? 'Qdrant'
          : 'Vector DB';
    const activeVectorStore: VectorStoreAdapter | null = vectorSelection.store;

    if (
      textChunks.length > 0 &&
      (!vectorAvailable || !activeVectorStore || (!config.geminiApiKey && vectorSelection.provider !== 'pinecone'))
    ) {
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
        !vectorAvailable
          ? `BM25 Indexed & Searchable (${textChunks.length} chunks across ${cp.pageCount} page(s) in ${totalSec}s). Vector storage skipped cleanly (${vectorSelection.status.error || 'Pinecone/Qdrant offline'}).`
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
          vectorProvider: 'none',
          error: undefined,
          lastErrorDetails: undefined,
        }
      );
      return readyDoc!;
    }

    // Embed 100% of the ENTIRE PDF's extracted chunks (no 180-chunk cap!):
    // Prioritize technical `body` sections first so Chapters stream into Pinecone immediately, followed by `front_matter`, `toc`, and `index`.
    const denseTextTargetChunks = textChunks.slice().sort((a, b) => {
      const rank = (role?: string) =>
        role === 'body' || !role ? 0 : role === 'front_matter' ? 1 : role === 'toc' ? 2 : 3;
      return rank(a.chunkRole) - rank(b.chunkRole) || a.chunkIndex - b.chunkIndex;
    });

    // Check if target text chunks already have valid exact-dimension cached embeddings
    const cachedTextCount = denseTextTargetChunks.filter(
      (c) =>
        Array.isArray(cp.embeddingsByChunkId[c.id]) &&
        cp.embeddingsByChunkId[c.id].length === config.geminiEmbeddingDim
    ).length;
    if (
      denseTextTargetChunks.length > 0 &&
      cachedTextCount === denseTextTargetChunks.length &&
      !cp.textEmbeddingsDone
    ) {
      cp.textEmbeddingsDone = true;
    }

    // A4 & A5. Progressive Streaming Embeddings -> Immediate Vector DB Upsert (Pinecone or Qdrant)
    if (denseTextTargetChunks.length > 0 && activeVectorStore && (!cp.textEmbeddingsDone || !isTextVectorDone())) {
      checkCancel();
      let embedModelUsed = existing.embeddingModel || config.geminiEmbeddingModel;
      let embedDimUsed = existing.embeddingDimensions || config.geminiEmbeddingDim;
      const upsertedList = getUpsertedChunkIds();
      const storedSet = new Set(upsertedList);
      const targetChunkById = new Map(denseTextTargetChunks.map((c) => [c.id, c]));

      if (mode === 'full') {
        storedSet.clear();
        upsertedList.length = 0;
        try {
          await activeVectorStore.deleteByDocId(docId);
        } catch (delErr) {
          console.warn(`[Indexer] Non-fatal pre-reindex vector clear warning for ${docId}:`, delErr);
        }
      }

      const chunksRemainingForVector = denseTextTargetChunks.filter((c) => !storedSet.has(c.id));

      if (chunksRemainingForVector.length > 0) {
        const tEmbedAndVec = Date.now();
        let upsertChain: Promise<void> = Promise.resolve();
        let upsertError: unknown = null;

        const flushBatchToVectorStore = (batchEntries: Array<{ chunkId: string; vector: number[] }>) => {
          upsertChain = upsertChain.then(async () => {
            if (upsertError || options?.shouldCancel?.()) return;
            const batchChunks: DocumentChunk[] = [];
            const batchVectors: number[][] = [];
            for (const entry of batchEntries) {
              cp.embeddingsByChunkId[entry.chunkId] = entry.vector;
              if (!cp.embeddedChunkIds.includes(entry.chunkId)) {
                cp.embeddedChunkIds.push(entry.chunkId);
              }
              const chunk = targetChunkById.get(entry.chunkId);
              if (chunk && !storedSet.has(entry.chunkId)) {
                batchChunks.push(chunk);
                batchVectors.push(entry.vector);
              }
            }

            if (batchChunks.length === 0) return;

            try {
              await activeVectorStore.upsertDocumentChunks(
                batchChunks,
                batchVectors,
                { model: embedModelUsed, dimensions: embedDimUsed },
                { replaceExisting: false }
              );
              for (const c of batchChunks) {
                storedSet.add(c.id);
                upsertedList.push(c.id);
                // Free floats immediately once safely persisted in Pinecone/Qdrant to keep checkpoint.json tiny (<50KB)
                delete cp.embeddingsByChunkId[c.id];
              }
              metrics.textIndexed = true;
              metrics.embeddingsGenerated = upsertedList.length;
              metrics.vectorsStored = upsertedList.length;
              const pct = 30 + (upsertedList.length / Math.max(1, denseTextTargetChunks.length)) * 25;
              syncProgress(
                'embedding',
                'indexing_qdrant',
                pct,
                `Streaming to ${vectorProviderLabel}: ${upsertedList.length} / ${denseTextTargetChunks.length} chunks (searchable now)...`,
                {
                  textIndexed: true,
                  bm25Indexed: true,
                  embeddedChunkCount: upsertedList.length,
                  vectorProvider: activeVectorProvider,
                  vectorIndexName: vectorSelection.status.indexOrCollection,
                }
              );
              storage.saveCheckpoint(docId, cp);
            } catch (err) {
              // Preserve cached vectors in cp.embeddingsByChunkId so retry_vectors won't re-embed
              storage.saveCheckpoint(docId, cp);
              upsertError = err;
            }
          });
          return upsertChain;
        };

        try {
          syncProgress(
            'embedding',
            'generating_embeddings',
            30,
            `Streaming embeddings to ${vectorProviderLabel} (${upsertedList.length}/${denseTextTargetChunks.length} done)...`,
            {
              bm25Indexed: true,
              textIndexed: upsertedList.length > 0,
              chunkCount: textChunks.length,
              textChunkCount: denseTextTargetChunks.length,
            }
          );

          const streamViaPineconeInference = async () => {
            embedModelUsed = PINECONE_INFERENCE_EMBED_MODEL;
            embedDimUsed = config.geminiEmbeddingDim;
            syncProgress(
              'embedding',
              'generating_embeddings',
              32,
              `Streaming 768d embeddings via Pinecone Inference (${PINECONE_INFERENCE_EMBED_MODEL})...`,
              {
                bm25Indexed: true,
                textIndexed: upsertedList.length > 0,
                chunkCount: textChunks.length,
                textChunkCount: denseTextTargetChunks.length,
                embeddingModel: embedModelUsed,
              }
            );
            const infRes = await pineconeStore.embedPassagesWithInference(
              chunksRemainingForVector.map((c) => c.text),
              {
                chunkIds: chunksRemainingForVector.map((c) => c.id),
                shouldCancel: options?.shouldCancel,
                onBatchCompleted: (batchEntries) => flushBatchToVectorStore(batchEntries),
              }
            );
            embedModelUsed = infRes.model;
            embedDimUsed = infRes.dimensions;
          };

          const usePineconeInferenceDirectly =
            activeVectorProvider === 'pinecone' &&
            (!config.geminiApiKey ||
              (upsertedList.length === 0 &&
                chunksRemainingForVector.length > 45 &&
                process.env.FORCE_GEMINI_LARGE_EMBEDDINGS !== 'true'));

          if (usePineconeInferenceDirectly) {
            await streamViaPineconeInference();
          } else {
            const embedRes = await generateDocumentEmbeddings(
              chunksRemainingForVector.map((c) => c.text),
              existing.name,
              undefined,
              {
                chunkIds: chunksRemainingForVector.map((c) => c.id),
                existingEmbeddings: cp.embeddingsByChunkId,
                batchSize: pCfg.embeddingBatchSize,
                concurrency: pCfg.embeddingConcurrency,
                maxRetries: pCfg.retryAttempts,
                failFastOnQuotaCooldown: true,
                shouldCancel: options?.shouldCancel,
                onBatchCompleted: (batchEntries) => flushBatchToVectorStore(batchEntries),
              }
            );

            embedModelUsed = embedRes.model;
            embedDimUsed = embedRes.dimensions;
          }
          await upsertChain;
          if (upsertError) {
            throw upsertError;
          }

          cp.textEmbeddingsDone = true;
          if (activeVectorProvider === 'pinecone') {
            cp.textPineconeDone = true;
          } else {
            cp.textQdrantDone = true;
          }
          if (cp.stageErrors) {
            delete cp.stageErrors.embeddingsGenerated;
            delete cp.stageErrors.qdrantIndexed;
          }
          cp.timingsMs.textEmbeddings = (cp.timingsMs.textEmbeddings || 0) + (Date.now() - tEmbedAndVec);
          storage.saveCheckpoint(docId, cp);
        } catch (streamErr) {
          await upsertChain.catch(() => {});
          if (streamErr instanceof Error && streamErr.message === 'JOB_CANCELLED') {
            throw streamErr;
          }

          let finalErr = upsertError || streamErr;
          let isVecErr = Boolean(upsertError);

          // If Gemini hit 429/rate-limit BEFORE storing any Gemini vectors for this document (0 mixed models!),
          // automatically embed & store real 768d vectors via Pinecone Inference (llama-text-embed-v2) so Hybrid Search works immediately!
          if (!isVecErr && isRateLimitError(finalErr) && upsertedList.length === 0 && activeVectorProvider === 'pinecone') {
            try {
              upsertChain = Promise.resolve();
              upsertError = null;
              embedModelUsed = PINECONE_INFERENCE_EMBED_MODEL;
              embedDimUsed = config.geminiEmbeddingDim;
              syncProgress(
                'embedding',
                'generating_embeddings',
                32,
                `Gemini quota busy — switching cleanly to Pinecone Inference (${PINECONE_INFERENCE_EMBED_MODEL}, 768d)...`,
                {
                  bm25Indexed: true,
                  chunkCount: textChunks.length,
                  textChunkCount: denseTextTargetChunks.length,
                  embeddingModel: embedModelUsed,
                }
              );
              const infRes = await pineconeStore.embedPassagesWithInference(
                chunksRemainingForVector.map((c) => c.text),
                {
                  chunkIds: chunksRemainingForVector.map((c) => c.id),
                  shouldCancel: options?.shouldCancel,
                  onBatchCompleted: (batchEntries) => flushBatchToVectorStore(batchEntries),
                }
              );
              embedModelUsed = infRes.model;
              embedDimUsed = infRes.dimensions;
              await upsertChain;
              if (upsertError) {
                throw upsertError;
              }
              cp.textEmbeddingsDone = true;
              cp.textPineconeDone = true;
              if (cp.stageErrors) {
                delete cp.stageErrors.embeddingsGenerated;
                delete cp.stageErrors.qdrantIndexed;
              }
              cp.lastError = undefined;
              cp.timingsMs.textEmbeddings = (cp.timingsMs.textEmbeddings || 0) + (Date.now() - tEmbedAndVec);
              storage.saveCheckpoint(docId, cp);
              finalErr = null;
            } catch (infErr) {
              await upsertChain.catch(() => {});
              if (infErr instanceof Error && infErr.message === 'JOB_CANCELLED') {
                throw infErr;
              }
              finalErr = upsertError || infErr;
              isVecErr = Boolean(upsertError);
            }
          }

          if (!finalErr) {
            // Succeeded via Pinecone Inference fallback — proceed cleanly below!
          } else {

          // If Free-Tier 429 rate limit hit during bulk embedding, keep BM25 + any streamed vectors Search Ready
          // immediately; only auto-schedule background continuation for short TPM cooldowns (not 1,000/day exhaustion).
          if (!isVecErr && isRateLimitError(finalErr) && cp.textBm25Done) {
            if (cp.stageErrors) {
              delete cp.stageErrors.embeddingsGenerated;
              delete cp.stageErrors.qdrantIndexed;
            }
            cp.lastError = undefined;
            const hasVectors = upsertedList.length > 0;
            const dailyQuotaHit = isDailyQuotaError(finalErr);
            metrics.textIndexed = hasVectors;
            metrics.vectorsStored = upsertedList.length;
            storage.saveCheckpoint(docId, cp);

            const cooldownMs = parseRetryDelayMs(finalErr) ?? 22_000;
            const cooldownSec = Math.max(5, Math.round(cooldownMs / 1000));
            if (!dailyQuotaHit) {
              options?.onScheduleContinuation?.(cooldownMs);
            }
            const pctNow = hasVectors
              ? Math.max(35, Math.min(95, Math.round(30 + (upsertedList.length / Math.max(1, denseTextTargetChunks.length)) * 65)))
              : 100;
            const pausedReadyDoc = syncProgress(
              'text_indexed',
              'completed',
              pctNow,
              dailyQuotaHit
                ? hasVectors
                  ? `Search Ready (${upsertedList.length}/${denseTextTargetChunks.length} vectors live in ${vectorProviderLabel} + full BM25). Gemini Free Tier daily limit reached; click Resume after quota reset.`
                  : `BM25 Search Ready (${textChunks.length} chunks). Gemini Free Tier daily embedding limit (1,000/day) reached; click Resume after daily reset.`
                : hasVectors
                  ? `Search Ready (${upsertedList.length}/${denseTextTargetChunks.length} vectors live in ${vectorProviderLabel} + full BM25). Remaining chunks queued after ${cooldownSec}s cooldown.`
                  : `BM25 Search Ready (${textChunks.length} chunks). ${vectorProviderLabel} embeddings queued automatically after ${cooldownSec}s Gemini cooldown.`,
              {
                textIndexed: hasVectors,
                bm25Indexed: true,
                multimodalStatus: shouldRunVisualPhase() ? 'pending' : 'skipped',
                chunkCount: textChunks.length,
                textChunkCount: denseTextTargetChunks.length,
                embeddedChunkCount: upsertedList.length,
                embeddingModel: embedModelUsed,
                embeddingDimensions: embedDimUsed,
                vectorProvider: hasVectors ? activeVectorProvider : 'none',
                vectorIndexName: vectorSelection.status.indexOrCollection,
                error: undefined,
                lastErrorDetails: undefined,
              }
            );
            return pausedReadyDoc!;
          }

          const errInfo = buildStageError(
            isVecErr ? 'indexing_qdrant' : 'generating_embeddings',
            finalErr
          );
          if (isVecErr) {
            cp.stageErrors = { ...(cp.stageErrors || {}), qdrantIndexed: errInfo };
          } else {
            cp.stageErrors = { ...(cp.stageErrors || {}), embeddingsGenerated: errInfo };
          }
          cp.lastError = errInfo;
          metrics.lastError = errInfo;
          storage.saveCheckpoint(docId, cp);

          if (cp.textBm25Done) {
            const hasPartialVectors = upsertedList.length > 0;
            const pendingDoc = syncProgress(
              'text_indexed',
              isVecErr ? 'indexing_qdrant' : 'generating_embeddings',
              30,
              hasPartialVectors
                ? `Search Ready (${upsertedList.length}/${denseTextTargetChunks.length} ${vectorProviderLabel} vectors + BM25). ${errInfo.message}`
                : `Text Indexed – Embeddings Pending (${textChunks.length} chunks searchable via BM25). ${errInfo.message}`,
              {
                textIndexed: hasPartialVectors,
                bm25Indexed: true,
                multimodalStatus: 'pending',
                chunkCount: textChunks.length,
                textChunkCount: denseTextTargetChunks.length,
                embeddedChunkCount: upsertedList.length,
                embeddingModel: embedModelUsed,
                embeddingDimensions: embedDimUsed,
                vectorProvider: hasPartialVectors ? activeVectorProvider : 'none',
                error: errInfo.message,
                lastErrorDetails: errInfo,
              }
            );
            return pendingDoc!;
          }
          throw finalErr;
          }
        }
      } else {
        cp.textEmbeddingsDone = true;
        if (activeVectorProvider === 'pinecone') {
          cp.textPineconeDone = true;
        } else {
          cp.textQdrantDone = true;
        }
        storage.saveCheckpoint(docId, cp);
      }

      metrics.textIndexed = true;
      metrics.embeddingsGenerated = upsertedList.length;
      metrics.vectorsStored = upsertedList.length;

      const runVisualsNow = shouldRunVisualPhase();
      syncProgress(
        runVisualsNow ? 'text_indexed' : 'indexed',
        runVisualsNow ? 'text_indexed' : 'completed',
        runVisualsNow ? 56 : 100,
        runVisualsNow
          ? `Text Indexed & Searchable (${upsertedList.length} vectors in ${vectorProviderLabel} + ${textChunks.length} BM25 chunks). Running Phase 2 visual analysis...`
          : `Fast Indexed & Searchable (${upsertedList.length} ${vectorProviderLabel} vectors + ${textChunks.length} BM25 chunks).`,
        {
          textIndexed: true,
          bm25Indexed: true,
          multimodalStatus: runVisualsNow ? 'processing' : 'skipped',
          embeddingModel: embedModelUsed,
          embeddingDimensions: embedDimUsed,
          embeddedChunkCount: upsertedList.length,
          textChunkCount: denseTextTargetChunks.length,
          vectorProvider: activeVectorProvider,
          vectorIndexName: vectorSelection.status.indexOrCollection,
          error: undefined,
          lastErrorDetails: undefined,
        }
      );
    } else if (isTextVectorDone()) {
      metrics.textIndexed = true;
      metrics.bm25Indexed = true;
      if (cp.stageErrors) {
        delete cp.stageErrors.embeddingsGenerated;
        delete cp.stageErrors.qdrantIndexed;
      }
    }

    // In Fast Indexing mode on digital PDFs (or when visual detection is disabled), complete immediately after Phase A!
    if (!shouldRunVisualPhase() || !extractedPages) {
      metrics.multimodalComplete = false;
      const doneDoc = syncProgress(
        'indexed',
        'completed',
        100,
        `Fast Indexed & Searchable (${textChunks.length} text chunks across ${cp.pageCount} page(s)).`,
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

      // Embed & upsert only chunks not yet in the active vector store (especially visual/OCR chunks + any scanned PDF chunks)
      const upsertedList = getUpsertedChunkIds();
      const upsertedSet = new Set(upsertedList);
      const chunksNeedingVector = activeVectorStore
        ? allChunks.filter(
            (c) =>
              !upsertedSet.has(c.id) &&
              !(textChunks.length > 40 && (c.chunkRole === 'toc' || c.chunkRole === 'index'))
          )
        : [];

      let embeddingModelUsed = existing.embeddingModel || config.geminiEmbeddingModel;
      let embeddingDimUsed = existing.embeddingDimensions || config.geminiEmbeddingDim;

      if (activeVectorStore && chunksNeedingVector.length > 0) {
        syncProgress(
          metrics.textIndexed ? 'text_indexed' : 'embedding',
          'indexing_visual_chunks',
          91,
          `Embedding & storing ${chunksNeedingVector.length} visual/OCR chunk(s) into ${vectorProviderLabel}...`,
          {
            chunkCount: allChunks.length,
            textChunkCount: textChunks.length,
            visualChunkCount,
            ocrChunkCount,
          }
        );

        let visVectors: number[][];
        if (embeddingModelUsed === PINECONE_INFERENCE_EMBED_MODEL && activeVectorProvider === 'pinecone') {
          const visInfRes = await pineconeStore.embedPassagesWithInference(
            chunksNeedingVector.map((c) => c.text),
            {
              chunkIds: chunksNeedingVector.map((c) => c.id),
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
          visVectors = visInfRes.vectors;
          embeddingModelUsed = visInfRes.model;
          embeddingDimUsed = visInfRes.dimensions;
        } else {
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
          visVectors = visEmbedRes.vectors;
          embeddingModelUsed = visEmbedRes.model;
          embeddingDimUsed = visEmbedRes.dimensions;
        }

        await activeVectorStore.upsertDocumentChunks(
          chunksNeedingVector,
          visVectors,
          { model: embeddingModelUsed, dimensions: embeddingDimUsed },
          {
            onBatchStored: (storedIds) => {
              for (const id of storedIds) {
                if (!upsertedSet.has(id)) {
                  upsertedSet.add(id);
                  upsertedList.push(id);
                }
              }
              metrics.vectorsStored = upsertedList.length;
              storage.saveCheckpoint(docId, cp);
            },
          }
        );
      }

      // Final Verification
      syncProgress('verifying', 'final_verification', 98, `Verifying ${vectorProviderLabel} vector counts...`);
      let verifiedVectors = upsertedList.length;
      if (activeVectorStore) {
        try {
          const storeCount = await activeVectorStore.countByDocId(docId);
          verifiedVectors = Math.max(storeCount, upsertedList.length);
        } catch {
          verifiedVectors = upsertedList.length;
        }
      }
      metrics.vectorsStored = verifiedVectors;
      metrics.textIndexed = Boolean(activeVectorStore);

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
          embeddedChunkCount: upsertedList.length,
          embeddingModel: embeddingModelUsed,
          embeddingDimensions: embeddingDimUsed,
          vectorProvider: activeVectorProvider,
          vectorIndexName: vectorSelection.status.indexOrCollection,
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
