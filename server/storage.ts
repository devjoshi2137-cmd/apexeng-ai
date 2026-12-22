import fs from 'fs';
import os from 'os';
import path from 'path';
import { config } from './config.js';
import type {
  DocumentChunk,
  DocumentStageStatuses,
  EngineeringDoc,
  IndexingProgressMetrics,
  PageClassificationInfo,
  PipelinePerformanceConfig,
  StageErrorInfo,
  VisualAsset,
} from './types.js';

let ACTIVE_DATA_DIR = config.dataDir;
let UPLOADS_DIR = path.join(ACTIVE_DATA_DIR, 'uploads');
let TEMP_UPLOADS_DIR = path.join(ACTIVE_DATA_DIR, 'tmp-uploads');
let ASSETS_DIR = path.join(ACTIVE_DATA_DIR, 'assets');
let METADATA_DIR = path.join(ACTIVE_DATA_DIR, 'metadata');
let CHECKPOINTS_DIR = path.join(ACTIVE_DATA_DIR, 'checkpoints');
let DOCS_FILE = path.join(METADATA_DIR, 'documents.json');
let CHUNKS_FILE = path.join(METADATA_DIR, 'chunks.json');
let VISUAL_ASSETS_FILE = path.join(METADATA_DIR, 'visual_assets.json');

function setStorageRoot(rootDir: string) {
  ACTIVE_DATA_DIR = rootDir;
  UPLOADS_DIR = path.join(rootDir, 'uploads');
  TEMP_UPLOADS_DIR = path.join(rootDir, 'tmp-uploads');
  ASSETS_DIR = path.join(rootDir, 'assets');
  METADATA_DIR = path.join(rootDir, 'metadata');
  CHECKPOINTS_DIR = path.join(rootDir, 'checkpoints');
  DOCS_FILE = path.join(METADATA_DIR, 'documents.json');
  CHUNKS_FILE = path.join(METADATA_DIR, 'chunks.json');
  VISUAL_ASSETS_FILE = path.join(METADATA_DIR, 'visual_assets.json');
}

function createSubdirs() {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  fs.mkdirSync(TEMP_UPLOADS_DIR, { recursive: true });
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  fs.mkdirSync(METADATA_DIR, { recursive: true });
  fs.mkdirSync(CHECKPOINTS_DIR, { recursive: true });
}

function ensureDirectories() {
  try {
    createSubdirs();
  } catch (err) {
    const fallbackRoot = path.join(os.tmpdir(), 'apexeng-data');
    if (ACTIVE_DATA_DIR !== fallbackRoot) {
      console.warn(
        `[Storage] Primary DATA_DIR "${ACTIVE_DATA_DIR}" is not writable (${err instanceof Error ? err.message : String(err)}); falling back to "${fallbackRoot}".`
      );
      setStorageRoot(fallbackRoot);
      createSubdirs();
    } else {
      throw err;
    }
  }
}

function atomicWriteJson(filePath: string, data: unknown) {
  ensureDirectories();
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(data), 'utf-8');
  fs.renameSync(tempPath, filePath);
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf-8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch (err) {
    console.error(`[Storage] Failed to read ${filePath}:`, err);
    return fallback;
  }
}

export interface DocumentCheckpoint {
  docId: string;
  jobId: string;
  updatedAt: string;
  pipelineConfig?: Partial<PipelinePerformanceConfig>;
  // Phase A: Text-First Checkpoints
  extractionDone: boolean;
  pageCount: number;
  pdfMetadata?: EngineeringDoc['pdfMetadata'];
  isScannedPdf: boolean;
  textChunkingDone: boolean;
  textBm25Done: boolean;
  textEmbeddingsDone: boolean;
  textQdrantDone: boolean;
  // Phase B: Visual & Multimodal Checkpoints
  classificationDone: boolean;
  classifications: PageClassificationInfo[];
  renderedPages: number[];
  extractedRegionsDone: boolean;
  ocrDone: Record<string, { text: string; confidence: number; lowConfidence: boolean }>;
  ocrStageDone?: boolean;
  visionDone: Record<string, VisualAsset>;
  visionFailed: Record<string, StageErrorInfo>;
  visionStageDone?: boolean;
  multimodalChunkingDone: boolean;
  multimodalBm25Done: boolean;
  multimodalComplete?: boolean;
  // Shared Chunk/Embedding/Vector Checkpoints (Qdrant & Pinecone tracked independently)
  embeddedChunkIds: string[];
  embeddingsByChunkId: Record<string, number[]>;
  qdrantUpsertedChunkIds: string[];
  pineconeUpsertedChunkIds?: string[];
  textPineconeDone?: boolean;
  vectorTargetSignature?: string;
  activeVectorProvider?: 'pinecone' | 'qdrant';
  timingsMs: Record<string, number>;
  stageErrors?: Partial<Record<keyof DocumentStageStatuses, StageErrorInfo>>;
  lastError?: StageErrorInfo;
  metrics?: IndexingProgressMetrics;
}

const IN_PROGRESS_STATUSES = new Set([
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
]);

class PersistentStorage {
  private documents: EngineeringDoc[] = [];
  private chunks: DocumentChunk[] = [];
  private visualAssets: VisualAsset[] = [];
  private initialized = false;

  init() {
    if (this.initialized) return;
    ensureDirectories();

    const loadedDocs = readJsonSafe<EngineeringDoc[]>(DOCS_FILE, []);
    const loadedChunks = readJsonSafe<DocumentChunk[]>(CHUNKS_FILE, []);
    const loadedAssets = readJsonSafe<VisualAsset[]>(VISUAL_ASSETS_FILE, []);

    let modified = false;
    this.documents = loadedDocs.map((doc) => {
      const normalizedDoc: EngineeringDoc = {
        ...doc,
        processingMode: doc.processingMode ?? config.defaultProcessingMode,
        textIndexed: doc.textIndexed ?? doc.status === 'indexed',
        bm25Indexed: doc.bm25Indexed ?? (doc.chunkCount > 0),
        multimodalStatus:
          doc.multimodalStatus ??
          (doc.status === 'indexed'
            ? 'completed'
            : doc.status === 'failed'
            ? 'failed'
            : 'pending'),
        textChunkCount: doc.textChunkCount ?? doc.chunkCount ?? 0,
        visualChunkCount: doc.visualChunkCount ?? 0,
        ocrChunkCount: doc.ocrChunkCount ?? 0,
        visualAssetCount: doc.visualAssetCount ?? 0,
        visionAnalyzedCount: doc.visionAnalyzedCount ?? 0,
        pageImagesGenerated: doc.pageImagesGenerated ?? 0,
        isScannedPdf: doc.isScannedPdf ?? Boolean(doc.ocrRequired),
        ocrProcessed: doc.ocrProcessed ?? false,
      };

      if (!config.geminiApiKey && normalizedDoc.bm25Indexed && !normalizedDoc.textIndexed) {
        const wasKeyMissingErr =
          normalizedDoc.lastErrorDetails?.stage === 'generating_embeddings' ||
          /GEMINI_API_KEY/i.test(normalizedDoc.error || normalizedDoc.statusMessage || '');
        if (wasKeyMissingErr || normalizedDoc.status === 'text_indexed' || normalizedDoc.status === 'failed') {
          modified = true;
          const nextErrors = normalizedDoc.stageErrors ? { ...normalizedDoc.stageErrors } : undefined;
          if (nextErrors) delete nextErrors.embeddingsGenerated;
          return {
            ...normalizedDoc,
            status: 'text_indexed',
            pipelineStatus: 'TEXT_INDEXED',
            progress: 100,
            multimodalStatus: 'skipped',
            statusMessage: `BM25 Indexed & Searchable (${normalizedDoc.chunkCount} chunks across ${normalizedDoc.pageCount || '—'} page(s)).`,
            error: undefined,
            lastErrorDetails: undefined,
            stageErrors: nextErrors && Object.keys(nextErrors).length > 0 ? nextErrors : undefined,
            stageStatuses: normalizedDoc.stageStatuses
              ? {
                  ...normalizedDoc.stageStatuses,
                  pdfUploaded: 'completed',
                  textExtracted: 'completed',
                  bm25Indexed: 'completed',
                  embeddingsGenerated: 'skipped',
                  qdrantIndexed: 'skipped',
                }
              : undefined,
          };
        }
      }

      if (IN_PROGRESS_STATUSES.has(normalizedDoc.status)) {
        modified = true;
        return {
          ...normalizedDoc,
          status: normalizedDoc.textIndexed ? 'text_indexed' : 'failed',
          multimodalStatus: normalizedDoc.textIndexed ? 'failed' : normalizedDoc.multimodalStatus,
          statusMessage: normalizedDoc.textIndexed
            ? 'Text is indexed and searchable. Background visual indexing was interrupted; click Resume to finish diagrams.'
            : 'Indexing interrupted by server restart. Click Resume to continue from saved checkpoints.',
          error: 'Interrupted during server restart (checkpoint preserved)',
        };
      }
      return normalizedDoc;
    });

    this.chunks = loadedChunks.map((c) => ({
      ...c,
      contentType: c.contentType ?? 'text',
    }));
    this.visualAssets = loadedAssets;

    if (modified) {
      atomicWriteJson(DOCS_FILE, this.documents);
    }

    this.initialized = true;
    console.log(
      `[Storage] Initialized at ${ACTIVE_DATA_DIR} (${this.documents.length} docs, ${this.chunks.length} chunks, ${this.visualAssets.length} visual assets)`
    );
  }

  getActiveDataDir(): string {
    ensureDirectories();
    return ACTIVE_DATA_DIR;
  }

  getTempUploadsDir(): string {
    ensureDirectories();
    return TEMP_UPLOADS_DIR;
  }

  getUploadsDir(): string {
    ensureDirectories();
    return UPLOADS_DIR;
  }

  getMetadataDir(): string {
    ensureDirectories();
    return METADATA_DIR;
  }

  getDocAssetsDir(docId: string): string {
    ensureDirectories();
    const dir = path.join(ASSETS_DIR, path.basename(docId));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getAssetFilePath(docId: string, fileName: string): string {
    return path.join(ASSETS_DIR, path.basename(docId), path.basename(fileName));
  }

  assetExists(docId: string, fileName: string): boolean {
    return fs.existsSync(this.getAssetFilePath(docId, fileName));
  }

  saveAssetBuffer(docId: string, fileName: string, buffer: Buffer): string {
    const dir = this.getDocAssetsDir(docId);
    const targetPath = path.join(dir, path.basename(fileName));
    fs.writeFileSync(targetPath, buffer);
    return targetPath;
  }

  readAssetBuffer(docId: string, fileName: string): Buffer | null {
    const targetPath = this.getAssetFilePath(docId, fileName);
    if (!fs.existsSync(targetPath)) return null;
    return fs.readFileSync(targetPath);
  }

  deleteDocAssetsDir(docId: string) {
    const dir = path.join(ASSETS_DIR, path.basename(docId));
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private getCheckpointDir(docId: string): string {
    ensureDirectories();
    return path.join(CHECKPOINTS_DIR, path.basename(docId));
  }

  loadCheckpoint(docId: string): DocumentCheckpoint | null {
    const file = path.join(this.getCheckpointDir(docId), 'checkpoint.json');
    const cp = readJsonSafe<Partial<DocumentCheckpoint> | null>(file, null);
    if (!cp) return null;
    const rawCp = cp as Record<string, unknown>;
    return {
      docId: cp.docId || docId,
      jobId: cp.jobId || '',
      updatedAt: cp.updatedAt || new Date().toISOString(),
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
      ocrStageDone: Boolean(cp.ocrStageDone),
      visionDone: cp.visionDone || {},
      visionFailed: (cp.visionFailed as Record<string, StageErrorInfo>) || {},
      visionStageDone: Boolean(cp.visionStageDone),
      multimodalChunkingDone: Boolean(cp.multimodalChunkingDone),
      multimodalBm25Done: Boolean(cp.multimodalBm25Done),
      multimodalComplete: Boolean(cp.multimodalComplete),
      embeddedChunkIds: cp.embeddedChunkIds || [],
      embeddingsByChunkId: cp.embeddingsByChunkId || {},
      qdrantUpsertedChunkIds: cp.qdrantUpsertedChunkIds || [],
      pineconeUpsertedChunkIds: cp.pineconeUpsertedChunkIds || [],
      textPineconeDone: Boolean(cp.textPineconeDone),
      vectorTargetSignature: cp.vectorTargetSignature,
      activeVectorProvider: cp.activeVectorProvider,
      timingsMs: cp.timingsMs || {},
      stageErrors: cp.stageErrors || {},
      lastError: cp.lastError,
      metrics: cp.metrics,
    } as DocumentCheckpoint;
  }

  saveCheckpoint(docId: string, cp: DocumentCheckpoint) {
    const dir = this.getCheckpointDir(docId);
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteJson(path.join(dir, 'checkpoint.json'), {
      ...cp,
      updatedAt: new Date().toISOString(),
    });
  }

  saveExtractedPagesCache(docId: string, pages: unknown) {
    const dir = this.getCheckpointDir(docId);
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteJson(path.join(dir, 'extracted-pages.json'), pages);
  }

  loadExtractedPagesCache<T>(docId: string): T | null {
    const file = path.join(this.getCheckpointDir(docId), 'extracted-pages.json');
    return readJsonSafe<T | null>(file, null);
  }

  saveSpreadsheetPreviewCache(docId: string, preview: unknown) {
    const dir = this.getCheckpointDir(docId);
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteJson(path.join(dir, 'spreadsheet-preview.json'), preview);
  }

  loadSpreadsheetPreviewCache<T>(docId: string): T | null {
    const file = path.join(this.getCheckpointDir(docId), 'spreadsheet-preview.json');
    return readJsonSafe<T | null>(file, null);
  }

  saveYoutubePreviewCache(docId: string, preview: unknown) {
    const dir = this.getCheckpointDir(docId);
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteJson(path.join(dir, 'youtube-preview.json'), preview);
  }

  loadYoutubePreviewCache<T>(docId: string): T | null {
    const file = path.join(this.getCheckpointDir(docId), 'youtube-preview.json');
    return readJsonSafe<T | null>(file, null);
  }

  saveDetectedRegionsCache(docId: string, regions: unknown) {
    const dir = this.getCheckpointDir(docId);
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteJson(path.join(dir, 'detected-regions.json'), regions);
  }

  loadDetectedRegionsCache<T>(docId: string): T | null {
    const file = path.join(this.getCheckpointDir(docId), 'detected-regions.json');
    return readJsonSafe<T | null>(file, null);
  }

  deleteCheckpointDir(docId: string) {
    const dir = path.join(CHECKPOINTS_DIR, path.basename(docId));
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  getPdfFilePath(storedFileName: string): string {
    return path.join(UPLOADS_DIR, path.basename(storedFileName));
  }

  savePdfBuffer(storedFileName: string, buffer: Buffer): string {
    ensureDirectories();
    const targetPath = this.getPdfFilePath(storedFileName);
    fs.writeFileSync(targetPath, buffer);
    return targetPath;
  }

  savePdfFromFile(storedFileName: string, sourcePath: string): string {
    ensureDirectories();
    const targetPath = this.getPdfFilePath(storedFileName);
    try {
      fs.renameSync(sourcePath, targetPath);
    } catch {
      fs.copyFileSync(sourcePath, targetPath);
      fs.unlinkSync(sourcePath);
    }
    return targetPath;
  }

  pdfFileExists(storedFileName: string): boolean {
    return fs.existsSync(this.getPdfFilePath(storedFileName));
  }

  readPdfBuffer(storedFileName: string): Buffer | null {
    const targetPath = this.getPdfFilePath(storedFileName);
    if (!fs.existsSync(targetPath)) return null;
    return fs.readFileSync(targetPath);
  }

  deletePdfFile(storedFileName: string) {
    const targetPath = this.getPdfFilePath(storedFileName);
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
  }

  getDocuments(): EngineeringDoc[] {
    this.init();
    return [...this.documents];
  }

  getDocumentById(id: string): EngineeringDoc | undefined {
    this.init();
    return this.documents.find((d) => d.id === id);
  }

  findDocumentBySha256(sha256: string): EngineeringDoc | undefined {
    this.init();
    return this.documents.find((d) => d.sha256 === sha256);
  }

  upsertDocument(doc: EngineeringDoc) {
    this.init();
    const idx = this.documents.findIndex((d) => d.id === doc.id);
    if (idx >= 0) {
      this.documents[idx] = doc;
    } else {
      this.documents.unshift(doc);
    }
    atomicWriteJson(DOCS_FILE, this.documents);
  }

  updateDocument(id: string, patch: Partial<EngineeringDoc>): EngineeringDoc | undefined {
    this.init();
    const idx = this.documents.findIndex((d) => d.id === id);
    if (idx < 0) return undefined;
    this.documents[idx] = { ...this.documents[idx], ...patch };
    atomicWriteJson(DOCS_FILE, this.documents);
    return this.documents[idx];
  }

  deleteDocument(id: string): EngineeringDoc | undefined {
    this.init();
    const existing = this.documents.find((d) => d.id === id);
    if (!existing) return undefined;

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

  getChunks(docIds?: string[]): DocumentChunk[] {
    this.init();
    if (!docIds || docIds.length === 0) {
      return this.chunks;
    }
    const allowed = new Set(docIds);
    return this.chunks.filter((c) => allowed.has(c.docId));
  }

  getChunkById(chunkId: string): DocumentChunk | undefined {
    this.init();
    return this.chunks.find((c) => c.id === chunkId);
  }

  replaceDocumentChunks(docId: string, newChunks: DocumentChunk[]) {
    this.init();
    this.chunks = [...this.chunks.filter((c) => c.docId !== docId), ...newChunks];
    atomicWriteJson(CHUNKS_FILE, this.chunks);
  }

  getVisualAssets(docIds?: string[]): VisualAsset[] {
    this.init();
    if (!docIds || docIds.length === 0) {
      return [...this.visualAssets];
    }
    const allowed = new Set(docIds);
    return this.visualAssets.filter((a) => allowed.has(a.docId));
  }

  getVisualAssetById(assetId: string): VisualAsset | undefined {
    this.init();
    return this.visualAssets.find((a) => a.id === assetId);
  }

  replaceDocumentVisualAssets(docId: string, assets: VisualAsset[]) {
    this.init();
    this.visualAssets = [...this.visualAssets.filter((a) => a.docId !== docId), ...assets];
    atomicWriteJson(VISUAL_ASSETS_FILE, this.visualAssets);
  }
}

export const storage = new PersistentStorage();
