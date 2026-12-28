export type DocumentStatus =
  | 'queued'
  | 'extracting'
  | 'chunking'
  | 'indexing_bm25'
  | 'embedding'
  | 'indexing_qdrant'
  | 'text_indexed'
  | 'detecting_visuals'
  | 'rendering_visuals'
  | 'ocr_processing'
  | 'vision_analyzing'
  | 'verifying'
  | 'indexed'
  | 'cancelled'
  | 'ocr_required'
  | 'failed';

export type ProcessingMode = 'fast' | 'balanced' | 'complete';

export type CanonicalDocumentStatus =
  | 'TEXT_INDEXED'
  | 'EMBEDDINGS_PENDING'
  | 'EMBEDDINGS_COMPLETE'
  | 'VISION_PENDING'
  | 'MULTIMODAL_COMPLETE'
  | 'FAILED';

export type IndexingMode =
  | 'resume'
  | 'retry_failed_pages'
  | 'retry_embeddings'
  | 'retry_qdrant'
  | 'retry_vectors'
  | 'retry_vision'
  | 'full';

export type StageCompletionState = 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';

export interface DocumentStageStatuses {
  pdfUploaded: StageCompletionState;
  textExtracted: StageCompletionState;
  bm25Indexed: StageCompletionState;
  embeddingsGenerated: StageCompletionState;
  qdrantIndexed: StageCompletionState;
  visualsExtracted: StageCompletionState;
  ocrCompleted: StageCompletionState;
  visionAnalyzed: StageCompletionState;
  multimodalCompleted: StageCompletionState;
}

export type MultimodalStatus =
  | 'pending'
  | 'queued'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'skipped';

export type ProcessingStageName =
  | 'uploaded'
  | 'extracting_text'
  | 'chunking_content'
  | 'indexing_bm25'
  | 'generating_embeddings'
  | 'indexing_qdrant'
  | 'text_indexed'
  | 'detecting_visual_content'
  | 'extracting_images'
  | 'running_ocr'
  | 'analyzing_diagrams'
  | 'indexing_visual_chunks'
  | 'final_verification'
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface StageErrorInfo {
  stage: ProcessingStageName;
  message: string;
  code?: string;
  pageNumber?: number;
  itemId?: string;
  retryable: boolean;
  timestamp: string;
}

export interface PipelinePerformanceConfig {
  processingMode: ProcessingMode;
  enableTextExtraction: boolean;
  enableVisualDetection: boolean;
  enableOcr: boolean;
  enableVisionAnalysis: boolean;
  previewRenderDpi: number;
  highResRenderDpi: number;
  maxImageDimension: number;
  visionConcurrency: number;
  maxVisionAssetsPerDoc: number;
  chunkSizeTokens: number;
  chunkOverlapTokens: number;
  embeddingBatchSize: number;
  embeddingConcurrency: number;
  retryAttempts: number;
  maxConcurrentJobs: number;
}

export interface IndexingProgressMetrics {
  jobId: string;
  processingMode: ProcessingMode;
  stage: ProcessingStageName;
  stageLabel: string;
  textIndexed: boolean;
  bm25Indexed: boolean;
  multimodalComplete: boolean;
  totalPages: number;
  processedPages: number;
  pagesRemaining: number;
  visualPagesDetected: number;
  pagesRendered: number;
  imagesDetected: number;
  imagesAnalyzed: number;
  failedItemsCount: number;
  ocrPagesCompleted: number;
  ocrSkippedCount: number;
  chunksGenerated: number;
  bm25IndexedChunks: number;
  embeddingsGenerated: number;
  vectorsStored: number;
  startedAt: string;
  updatedAt: string;
  elapsedMs: number;
  estimatedRemainingMs: number | null;
  timingsMs: Record<string, number>;
  resumedFromCheckpoint: boolean;
  lastError?: StageErrorInfo;
}

export type ContentType =
  | 'text'
  | 'image'
  | 'diagram'
  | 'graph'
  | 'table'
  | 'ocr_text'
  | 'figure_caption';

export interface NormalizedBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
  pageWidth: number;
  pageHeight: number;
}

export interface VisualAsset {
  id: string;
  docId: string;
  docName: string;
  pageNumber: number;
  contentType: 'image' | 'diagram' | 'graph' | 'table';
  sourceKind: 'embedded_image' | 'vector_region' | 'full_page';
  figureNumber?: string;
  figureTitle?: string;
  diagramType: string;
  mainComponents: string[];
  labelsAndAnnotations: string[];
  connectionsAndRelationships: string[];
  directionOfFlow?: string;
  inputOutput?: string;
  numericalValues: string[];
  engineeringProcesses?: string;
  technicalExplanation: string;
  visualDescription: string;
  ocrText: string;
  ocrConfidence: number;
  ocrLowConfidence: boolean;
  bbox: NormalizedBoundingBox;
  imageWidth: number;
  imageHeight: number;
  imageUrl?: string;
  thumbUrl?: string;
  visionAnalyzed: boolean;
  visionUncertainty?: string;
  visionError?: string;
}

export interface EngineeringDoc {
  id: string;
  jobId?: string;
  name: string;
  category: string;
  uploadDate: string;
  createdAt: string;
  size: string;
  sizeBytes: number;
  pageCount: number;
  summary: string;
  sha256: string;
  mimeType: string;
  fileKind?: 'pdf' | 'image' | 'spreadsheet' | 'youtube';
  sourceUrl?: string;
  youtubeVideoId?: string;
  youtubeThumbnailUrl?: string;
  durationSeconds?: number;
  documentCategoryType?: string;
  sheetNames?: string[];
  sheetCount?: number;
  processingMode: ProcessingMode;
  status: DocumentStatus;
  pipelineStatus?: CanonicalDocumentStatus;
  statusMessage: string;
  progress: number;
  textIndexed: boolean;
  bm25Indexed: boolean;
  multimodalStatus: MultimodalStatus;
  chunkCount: number;
  textChunkCount: number;
  visualChunkCount: number;
  ocrChunkCount: number;
  visualAssetCount: number;
  visionAnalyzedCount: number;
  pageImagesGenerated: number;
  embeddedChunkCount: number;
  embeddingModel?: string;
  embeddingDimensions?: number;
  vectorProvider?: 'pinecone' | 'qdrant' | 'none';
  vectorIndexName?: string;
  isScannedPdf: boolean;
  ocrRequired: boolean;
  ocrProcessed: boolean;
  error?: string;
  lastErrorDetails?: StageErrorInfo;
  stageStatuses?: DocumentStageStatuses;
  stageErrors?: Partial<Record<keyof DocumentStageStatuses, StageErrorInfo>>;
  metrics?: IndexingProgressMetrics;
}

export type ChunkRole = 'body' | 'front_matter' | 'toc' | 'index';

export interface Citation {
  docId?: string;
  documentName: string;
  pageNumber: number;
  sectionOrPage: string;
  sectionTitle?: string;
  figureNumber?: string;
  contentType: ContentType;
  excerpt: string;
  visualDescription?: string;
  ocrText?: string;
  chunkId?: string;
  imageId?: string;
  imageUrl?: string;
  thumbUrl?: string;
  pageThumbUrl?: string;
  bbox?: NormalizedBoundingBox;
  relevanceScore?: number;
}

export interface KeyParameter {
  parameter: string;
  value: string;
  sourcePage?: string;
}

export interface RetrievalConfig {
  bm25TopK: number;
  vectorTopK: number;
  rrfK: number;
  bm25Weight: number;
  vectorWeight: number;
  rerankTopN: number;
  enableReranker: boolean;
  enableWebSearch?: boolean;
  bm25K1: number;
  bm25B: number;
}

export type StageStatus = 'success' | 'failed' | 'skipped';

export interface StageDiagnostic {
  status: StageStatus;
  latencyMs: number;
  error?: string;
  details: Record<string, unknown>;
}

export type QueryIntent = 'text' | 'visual' | 'multimodal' | 'table' | 'graph';

export interface RetrievalDiagnostics {
  queryId: string;
  timestamp: string;
  totalLatencyMs: number;
  configUsed: RetrievalConfig;
  counts: {
    retrievedTextChunks: number;
    retrievedVisualItems: number;
    retrievedPages: number;
    retrievedOcrMatches: number;
    finalEvidenceItems: number;
  };
  stages: {
    queryUnderstanding: StageDiagnostic & {
      intent: QueryIntent;
      referencedPages: number[];
      referencedFigures: string[];
      needsVisualEvidence: boolean;
      technicalSubject?: string;
      expandedQuery?: string;
      queryType?: string;
      usedConversationContext?: boolean;
    };
    queryEmbedding: StageDiagnostic & {
      model: string;
      dimensions: number;
      embeddingMode: string;
    };
    bm25Retrieval: StageDiagnostic & {
      candidateCount: number;
      corpusChunksSearched: number;
      topScore: number;
    };
    vectorRetrieval: StageDiagnostic & {
      provider?: 'pinecone' | 'qdrant' | 'none';
      collection: string;
      candidateCount: number;
      topScore: number;
    };
    visualRetrieval: StageDiagnostic & {
      matchedAssets: number;
      pageImagesAttached: number;
    };
    ocrRetrieval: StageDiagnostic & {
      ocrChunksMatched: number;
    };
    rrfFusion: StageDiagnostic & {
      totalBeforeDedup: number;
      uniqueCandidates: number;
      duplicatesRemoved: number;
    };
    reranking: StageDiagnostic & {
      method: string;
      model?: string;
      inputCandidates: number;
      outputCandidates: number;
    };
    generation: StageDiagnostic & {
      model: string;
      imagesSentToVision: number;
      fallbackUsed?: boolean;
    };
    citationVerification?: StageDiagnostic & {
      verifiedCount: number;
      rejectedCount: number;
    };
  };
  pipelineSummary?: {
    extractionStatus: StageStatus;
    chunkingStatus: StageStatus;
    embeddingStatus: StageStatus;
    retrievalMode: 'hybrid' | 'bm25_fallback' | 'vector_only';
    fallbackReason?: string;
  };
  selectedChunks: Array<{
    chunkId: string;
    docId: string;
    docName: string;
    pageNumber: number;
    pageEnd: number;
    contentType: ContentType;
    chunkRole?: ChunkRole;
    sectionTitle?: string;
    figureNumber?: string;
    imageId?: string;
    assetUrl?: string;
    thumbUrl?: string;
    bbox?: NormalizedBoundingBox;
    excerpt: string;
    bm25Score: number;
    bm25Rank?: number;
    vectorScore: number;
    vectorRank?: number;
    rrfScore: number;
    rerankScore?: number;
    rerankRationale?: string;
    matchedTerms: string[];
  }>;
}

export interface ExtractedEquation {
  name?: string;
  formula: string;
  meaning?: string;
  sourcePage?: string;
}

export interface WebSearchSource {
  title: string;
  url: string;
  domain?: string;
}

export interface WebInsights {
  enabled: boolean;
  searchQueries: string[];
  topicSummary: string;
  keyTakeaways: string[];
  practicalApplications: string[];
  sources: WebSearchSource[];
  latencyMs?: number;
  error?: string;
}

export interface RAGResponse {
  answer: string;
  equations?: ExtractedEquation[];
  citations: Citation[];
  keyParameters: KeyParameter[];
  confidenceScore: number;
  confidenceBreakdown?: {
    lexicalMatch: number;
    vectorScore: number;
    rerankQuality: number;
    evidenceCoverage: number;
    fallbackPenalty: number;
  };
  informationFound: boolean;
  queryMode?: string;
  retrievalMode?: 'hybrid' | 'bm25_fallback' | 'vector_only';
  fallbackNotice?: string;
  lowConfidenceWarning?: string;
  visualLimitations?: string;
  webInsights?: WebInsights;
  suggestedFollowUps: string[];
}

export interface ChatMessage {
  id: string;
  type: 'user' | 'assistant' | 'error';
  prompt?: string;
  result?: RAGResponse;
  diagnostics?: RetrievalDiagnostics;
  errorMessage?: string;
  timestamp: string;
}

export type GeminiConnectionState =
  | 'KEY_MISSING'
  | 'KEY_INVALID'
  | 'API_UNAVAILABLE'
  | 'MODEL_UNAVAILABLE'
  | 'CONNECTED';

export interface HealthStatus {
  success: boolean;
  status: 'healthy' | 'degraded';
  port: number;
  environment: string;
  gemini: {
    state: GeminiConnectionState;
    configured: boolean;
    keyPresent?: boolean;
    keyNonEmpty?: boolean;
    authOk?: boolean;
    configSources?: {
      projectRoot?: string;
      cwd?: string;
      envLoadedCorrectly?: boolean;
      envFilesChecked: string[];
      keySource: 'process_env' | '.env.local' | '.env' | 'missing';
      recommendedEnvFile: string;
    };
    generationModel: string;
    visionModel: string;
    rerankModel: string;
    embeddingModel: string;
    embeddingDimensions: number;
    embeddingModelStatus?: {
      model: string;
      available: boolean;
      dimensions?: number;
      error?: string;
    };
    visionModelStatus?: {
      model: string;
      available: boolean;
      error?: string;
    };
    checkedAt: string;
    error?: string;
  };
  pinecone?: {
    provider: 'pinecone';
    configured: boolean;
    connected: boolean;
    indexName: string;
    host: string;
    namespace: string;
    indexExists: boolean;
    ready: boolean;
    pointsCount: number;
    vectorDimensions?: number;
    metric?: string;
    dimensionMatches: boolean;
    expectedDimensions: number;
    latencyMs?: number;
    error?: string;
    checkedAt: string;
  };
  qdrant: {
    connected: boolean;
    url: string;
    collection: string;
    collectionExists: boolean;
    pointsCount: number;
    vectorDimensions?: number;
    distance?: string;
    error?: string;
  };
  vectorStore?: {
    activeProvider: 'pinecone' | 'qdrant' | 'none';
    configuredProvider: 'auto' | 'pinecone' | 'qdrant';
    connected: boolean;
    label: string;
    indexOrCollection: string;
    pointsCount: number;
    vectorDimensions?: number;
    distance?: string;
    error?: string;
  };
  bm25: {
    totalChunks: number;
    uniqueTerms: number;
    avgChunkTokens: number;
    defaultK1: number;
    defaultB: number;
  };
  documents: {
    total: number;
    indexed: number;
    textIndexed: number;
    bm25Indexed: number;
    embeddingsPending?: number;
    multimodalComplete: number;
    processing: number;
    ocrRequired: number;
    failed: number;
    totalChunks: number;
    totalVisualAssets: number;
    totalVectors: number;
  };
  pendingJobs?: Array<{
    docId: string;
    docName: string;
    status: DocumentStatus;
    pendingStages: string[];
    error?: string;
  }>;
  storage: {
    dataDir: string;
    writable: boolean;
  };
}

export interface SpreadsheetSheetPreview {
  sheetIndex: number;
  sheetName: string;
  rowCount: number;
  colCount: number;
  detectedDocType: string;
  extractedFields: Array<{ label: string; value: string }>;
  headers: string[];
  rows: string[][];
  truncated?: boolean;
}

export interface SpreadsheetWorkbookPreview {
  docId: string;
  docName: string;
  sheetCount: number;
  sheets: SpreadsheetSheetPreview[];
}

export interface YoutubeSegmentPreview {
  index: number;
  startSeconds: number;
  endSeconds: number;
  timestampLabel: string;
  title: string;
  text: string;
}

export interface YoutubeVideoPreview {
  docId: string;
  videoId: string;
  canonicalUrl: string;
  embedUrl: string;
  thumbnailUrl: string;
  title: string;
  channelName: string;
  channelUrl?: string;
  durationSeconds?: number;
  publishDate?: string;
  viewCount?: string;
  description: string;
  aiOverview?: string;
  transcriptLanguage?: string;
  segments: YoutubeSegmentPreview[];
}
