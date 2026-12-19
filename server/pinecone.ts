import { Pinecone, type RecordMetadata } from '@pinecone-database/pinecone';
import { config } from './config.js';
import { storage } from './storage.js';
import type {
  ChunkRole,
  ContentType,
  DocumentChunk,
  NormalizedBoundingBox,
  VectorCandidate,
} from './types.js';

export interface PineconeStatus {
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
}

const MAX_METADATA_TEXT_BYTES = 28_000;
const DEFAULT_UPSERT_BATCH_SIZE = 48;
const MIN_UPSERT_BATCH_SIZE = 16;
export const PINECONE_INFERENCE_EMBED_MODEL = 'llama-text-embed-v2';

function normalizePineconeHost(rawHost: string | undefined): string {
  const cleaned = (rawHost || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\/+$/, '')
    .trim();
  if (!cleaned) return '';
  if (!/^https?:\/\//i.test(cleaned)) {
    return `https://${cleaned}`;
  }
  return cleaned;
}

function truncateUtf8ToBytes(text: string, maxBytes: number): { value: string; truncated: boolean } {
  const raw = text || '';
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) {
    return { value: raw, truncated: false };
  }
  let lo = 0;
  let hi = raw.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(raw.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return { value: raw.slice(0, lo), truncated: true };
}

function isRetryablePineconeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const status =
    err && typeof err === 'object' && 'status' in err ? Number((err as { status?: unknown }).status) : NaN;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  return /429|rate[_\s-]?limit|too many requests|quota|503|502|504|500|timeout|timed out|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|temporarily unavailable/i.test(
    msg
  );
}

function isPayloadLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /413|payload|request body|too large|size limit|exceeds maximum/i.test(msg);
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withPineconeRetry<T>(
  operationName: string,
  fn: () => Promise<T>,
  maxRetries = 4
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt += 1;
      if (!isRetryablePineconeError(err) || attempt > maxRetries) {
        throw err;
      }
      const baseMs = Math.min(8000, 350 * 2 ** (attempt - 1));
      const jitterMs = Math.floor(Math.random() * 250);
      const waitMs = baseMs + jitterMs;
      console.warn(
        `[Pinecone] Transient error in ${operationName} (attempt ${attempt}/${maxRetries}); retrying in ${waitMs}ms:`,
        err instanceof Error ? err.message : String(err)
      );
      await sleep(waitMs);
    }
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
    ),
  ]);
}

function sanitizePineconeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Ensure no pcsk_ key accidentally appears in error output
  return raw.replace(/pcsk_[A-Za-z0-9_-]{8,}/g, 'pcsk_***REDACTED***');
}

export interface PineconeSchemaInfo {
  apiMode: 'vectors' | 'documents';
  denseFieldName?: string;
  integratedEmbedField?: string;
  declaredStringFields: string[];
  dimension?: number;
  metric?: string;
}

export function extractPineconeSchemaInfo(schema: unknown): PineconeSchemaInfo {
  if (!schema || typeof schema !== 'object' || !('fields' in schema)) {
    return { apiMode: 'vectors', denseFieldName: '_values', declaredStringFields: [] };
  }
  const fields = (schema as { fields?: Record<string, unknown> }).fields;
  if (!fields || typeof fields !== 'object') {
    return { apiMode: 'vectors', denseFieldName: '_values', declaredStringFields: [] };
  }

  // Legacy/classic vectors-API index uses reserved `_values`
  if (fields._values && typeof fields._values === 'object') {
    const rec = fields._values as Record<string, unknown>;
    return {
      apiMode: 'vectors',
      denseFieldName: '_values',
      declaredStringFields: [],
      dimension: typeof rec.dimension === 'number' ? rec.dimension : undefined,
      metric: typeof rec.metric === 'string' && rec.metric ? rec.metric.toLowerCase() : undefined,
    };
  }

  // Schema-based document index (Pinecone 2026-10+ Documents API)
  let denseFieldName: string | undefined;
  let integratedEmbedField: string | undefined;
  let dimension: number | undefined;
  let metric: string | undefined;
  const declaredStringFields: string[] = [];

  for (const [name, rawField] of Object.entries(fields)) {
    if (!rawField || typeof rawField !== 'object') continue;
    const rec = rawField as Record<string, unknown>;
    const fType = typeof rec.type === 'string' ? rec.type : '';

    if (fType === 'dense_vector' && !denseFieldName) {
      denseFieldName = name;
      dimension = typeof rec.dimension === 'number' ? rec.dimension : dimension;
      metric = typeof rec.metric === 'string' && rec.metric ? rec.metric.toLowerCase() : metric;
    } else if (fType === 'semantic_text') {
      declaredStringFields.push(name);
      if (!integratedEmbedField) integratedEmbedField = name;
      dimension = dimension ?? (typeof rec.dimension === 'number' ? rec.dimension : undefined);
      metric = metric ?? (typeof rec.metric === 'string' && rec.metric ? rec.metric.toLowerCase() : undefined);
    } else if (fType === 'string') {
      if (rec.fullTextSearch || rec.embed || rec.sparseEmbed || rec.storeText !== false) {
        declaredStringFields.push(name);
      }
      if (rec.embed && !integratedEmbedField) {
        integratedEmbedField = name;
      }
    }
  }

  return {
    apiMode: 'documents',
    denseFieldName,
    integratedEmbedField,
    declaredStringFields,
    dimension,
    metric,
  };
}

export function extractPineconeDenseFieldInfo(schema: unknown): {
  dimension?: number;
  metric?: string;
} {
  const info = extractPineconeSchemaInfo(schema);
  return { dimension: info.dimension, metric: info.metric };
}

class PineconeVectorStore {
  private client: Pinecone | null = null;
  private clientKey: string = '';
  private verifiedSignature: string = '';
  private resolvedHostCache: {
    indexName: string;
    host: string;
    dimension?: number;
    metric?: string;
    schemaInfo: PineconeSchemaInfo;
  } | null = null;
  private cachedStatus: { status: PineconeStatus; sig: string; expiresAt: number } | null = null;

  private getCredentialsError(): string | undefined {
    if (config.pineconeKeyLooksLikeUrl) {
      return `PINECONE_API_KEY contains a URL ("${config.pineconeRawKeyUrlHint}") instead of a Pinecone API key (pcsk_...). Move that URL to PINECONE_HOST and set PINECONE_API_KEY to your pcsk_... secret.`;
    }
    if (!config.pineconeApiKey) {
      return 'PINECONE_API_KEY is not configured on the server.';
    }
    if (!config.pineconeIndexName && !config.pineconeHost) {
      return 'PINECONE_INDEX_NAME (or PINECONE_HOST) is not configured.';
    }
    return undefined;
  }

  private getClient(): Pinecone {
    const credErr = this.getCredentialsError();
    if (credErr) {
      throw new Error(credErr);
    }
    const apiKey = config.pineconeApiKey;
    if (!this.client || this.clientKey !== apiKey) {
      this.client = new Pinecone({ apiKey });
      this.clientKey = apiKey;
      this.verifiedSignature = '';
      this.resolvedHostCache = null;
    }
    return this.client;
  }

  private getEffectiveHost(): string {
    const configured = normalizePineconeHost(config.pineconeHost);
    if (configured) return configured;
    if (this.resolvedHostCache && this.resolvedHostCache.indexName === config.pineconeIndexName) {
      return normalizePineconeHost(this.resolvedHostCache.host);
    }
    return '';
  }

  private async resolveTargetHost(pc: Pinecone): Promise<{
    host: string;
    dimension?: number;
    metric?: string;
    ready?: boolean;
    schemaInfo: PineconeSchemaInfo;
  }> {
    const explicitHost = normalizePineconeHost(config.pineconeHost);
    let describedDimension: number | undefined;
    let describedMetric: string | undefined;
    let describedReady: boolean | undefined;
    let describedHost = '';
    let schemaInfo: PineconeSchemaInfo = this.resolvedHostCache?.indexName === config.pineconeIndexName
      ? this.resolvedHostCache.schemaInfo
      : { apiMode: 'vectors', denseFieldName: '_values', declaredStringFields: [] };

    if (config.pineconeIndexName) {
      try {
        const model = await withPineconeRetry('indexes.describe', () =>
          withTimeout(pc.indexes.describe(config.pineconeIndexName), 6000, 'Pinecone describeIndex')
        );
        describedHost = normalizePineconeHost(model.host);
        describedReady = model.status?.ready;
        schemaInfo = extractPineconeSchemaInfo(model.schema);
        describedDimension = schemaInfo.dimension;
        describedMetric = schemaInfo.metric;
        if (describedHost) {
          this.resolvedHostCache = {
            indexName: config.pineconeIndexName,
            host: describedHost,
            dimension: describedDimension,
            metric: describedMetric,
            schemaInfo,
          };
        }
      } catch (descErr) {
        // If explicit host is provided, allow direct data-plane connection even if key lacks control-plane describe or name differs
        if (!explicitHost) {
          throw descErr;
        }
      }
    }

    const effectiveHost = explicitHost || describedHost;
    if (!effectiveHost) {
      throw new Error(
        `Could not resolve host for Pinecone index "${config.pineconeIndexName}". Set PINECONE_HOST or verify the index exists.`
      );
    }

    return {
      host: effectiveHost,
      dimension: describedDimension,
      metric: describedMetric,
      ready: describedReady,
      schemaInfo,
    };
  }

  private async ensureSchemaInfo(): Promise<PineconeSchemaInfo> {
    if (this.resolvedHostCache && this.resolvedHostCache.indexName === config.pineconeIndexName) {
      return this.resolvedHostCache.schemaInfo;
    }
    const target = await this.resolveTargetHost(this.getClient());
    return target.schemaInfo;
  }

  private getTargetIndex(hostOverride?: string) {
    const pc = this.getClient();
    const host = normalizePineconeHost(hostOverride) || this.getEffectiveHost();
    return pc.index({
      name: config.pineconeIndexName || undefined,
      host: host || undefined,
      namespace: config.pineconeNamespace || undefined,
    });
  }

  async ensureCollection(expectedDim: number): Promise<void> {
    const signature = `${config.pineconeIndexName}|${config.pineconeHost}|${config.pineconeNamespace}|${expectedDim}`;
    if (this.verifiedSignature === signature) return;

    const pc = this.getClient();
    const target = await this.resolveTargetHost(pc);

    if (target.ready === false) {
      throw new Error(`Pinecone index "${config.pineconeIndexName}" is not ready yet.`);
    }

    const idx = this.getTargetIndex(target.host);
    const stats = await withPineconeRetry('describeIndexStats', () =>
      withTimeout(idx.describeIndexStats(), 6000, 'Pinecone describeIndexStats')
    );

    const actualDim = stats.dimension ?? target.dimension;
    if (typeof actualDim === 'number' && actualDim !== expectedDim) {
      throw new Error(
        `Incompatible Pinecone dimension: index "${config.pineconeIndexName}" has ${actualDim} dimensions, whereas ${config.geminiEmbeddingModel} produces ${expectedDim} dimensions. Embeddings will NOT be truncated or padded. Point PINECONE_INDEX_NAME & PINECONE_HOST to a ${expectedDim}-dimension cosine index (e.g. "apexeng-gemini").`
      );
    }

    if (target.metric && target.metric !== 'cosine') {
      throw new Error(
        `Pinecone index "${config.pineconeIndexName}" uses metric "${target.metric}", expected "cosine" for Gemini normalized embeddings.`
      );
    }

    this.verifiedSignature = signature;
  }

  async getStatus(forceProbe = false): Promise<PineconeStatus> {
    const checkedAt = new Date().toISOString();
    const expectedDimensions = config.geminiEmbeddingDim;
    const statusSig = `${config.pineconeApiKey ? '1' : '0'}|${config.pineconeKeyLooksLikeUrl ? 'url' : ''}|${config.pineconeIndexName}|${config.pineconeHost}|${config.pineconeNamespace}|${expectedDimensions}`;

    if (
      !forceProbe &&
      this.cachedStatus &&
      this.cachedStatus.sig === statusSig &&
      Date.now() < this.cachedStatus.expiresAt
    ) {
      return this.cachedStatus.status;
    }

    const base: PineconeStatus = {
      provider: 'pinecone',
      configured: Boolean(config.pineconeApiKey) && Boolean(config.pineconeIndexName || config.pineconeHost),
      connected: false,
      indexName: config.pineconeIndexName || 'apexeng-gemini',
      host: normalizePineconeHost(config.pineconeHost),
      namespace: config.pineconeNamespace || '',
      indexExists: false,
      ready: false,
      pointsCount: 0,
      metric: 'cosine',
      dimensionMatches: false,
      expectedDimensions,
      checkedAt,
    };

    const credErr = this.getCredentialsError();
    if (credErr) {
      const report = { ...base, error: credErr };
      this.cachedStatus = { status: report, sig: statusSig, expiresAt: Date.now() + 5_000 };
      return report;
    }

    const start = Date.now();
    try {
      const pc = this.getClient();
      const target = await this.resolveTargetHost(pc);
      const idx = this.getTargetIndex(target.host);
      const stats = await withTimeout(
        idx.describeIndexStats(),
        Math.min(config.pineconeTimeoutMs, 6000),
        'Pinecone describeIndexStats'
      );
      const latencyMs = Date.now() - start;

      const actualDim = stats.dimension ?? target.dimension;
      const dimensionMatches = actualDim === undefined ? true : actualDim === expectedDimensions;
      const metric = target.metric || 'cosine';
      const metricMatches = metric === 'cosine';

      const ns = config.pineconeNamespace || '';
      const pointsCount = ns
        ? stats.namespaces?.[ns]?.recordCount ?? 0
        : stats.namespaces?.['__default__']?.recordCount ??
          stats.namespaces?.['']?.recordCount ??
          stats.totalRecordCount ??
          0;

      const errors: string[] = [];
      if (target.ready === false) {
        errors.push(`Index "${base.indexName}" is initializing and not ready yet.`);
      }
      if (!dimensionMatches) {
        errors.push(
          `Incompatible dimension: Pinecone index "${base.indexName}" is ${actualDim}d, while ${config.geminiEmbeddingModel} is ${expectedDimensions}d. Use a ${expectedDimensions}d cosine index (e.g., "apexeng-gemini").`
        );
      }
      if (!metricMatches) {
        errors.push(`Metric mismatch: Pinecone index uses "${metric}", expected "cosine".`);
      }

      const healthy = target.ready !== false && dimensionMatches && metricMatches;
      const report: PineconeStatus = {
        ...base,
        connected: healthy,
        host: target.host,
        indexExists: true,
        ready: target.ready !== false,
        pointsCount,
        vectorDimensions: actualDim,
        metric,
        dimensionMatches,
        latencyMs,
        error: errors.length > 0 ? errors.join(' ') : undefined,
      };
      this.cachedStatus = {
        status: report,
        sig: statusSig,
        expiresAt: Date.now() + (healthy ? 15_000 : 5_000),
      };
      return report;
    } catch (err) {
      const report: PineconeStatus = {
        ...base,
        latencyMs: Date.now() - start,
        error: sanitizePineconeErrorMessage(err),
      };
      this.cachedStatus = { status: report, sig: statusSig, expiresAt: Date.now() + 5_000 };
      return report;
    }
  }

  private buildChunkMetadata(
    chunk: DocumentChunk,
    embeddingMeta: { model: string; dimensions: number }
  ): RecordMetadata {
    const { value: boundedText, truncated } = truncateUtf8ToBytes(chunk.text, MAX_METADATA_TEXT_BYTES);
    const meta: RecordMetadata = {
      chunkId: chunk.id,
      docId: chunk.docId,
      docName: chunk.docName,
      pageNumber: chunk.pageNumber,
      pageEnd: chunk.pageEnd,
      chunkIndex: chunk.chunkIndex,
      contentType: chunk.contentType,
      chunkRole: chunk.chunkRole || 'body',
      text: boundedText,
      tokenCount: chunk.tokenCount,
      embeddingModel: embeddingMeta.model,
      embeddingDimensions: embeddingMeta.dimensions,
    };

    if (truncated) meta.textTruncated = true;
    if (chunk.sectionTitle) meta.sectionTitle = chunk.sectionTitle;
    if (chunk.imageId) meta.imageId = chunk.imageId;
    if (chunk.figureNumber) meta.figureNumber = chunk.figureNumber;
    if (chunk.figureTitle) meta.figureTitle = chunk.figureTitle;
    if (chunk.bbox) meta.bboxJson = JSON.stringify(chunk.bbox);
    if (chunk.assetUrl) meta.assetUrl = chunk.assetUrl;
    if (chunk.thumbUrl) meta.thumbUrl = chunk.thumbUrl;
    if (typeof chunk.ocrConfidence === 'number') meta.ocrConfidence = chunk.ocrConfidence;

    return meta;
  }

  async upsertDocumentChunks(
    chunks: DocumentChunk[],
    vectors: number[][],
    embeddingMeta: { model: string; dimensions: number },
    options?: {
      skipChunkIds?: Set<string>;
      replaceExisting?: boolean;
      onBatchStored?: (storedChunkIds: string[], totalStoredSoFar: number) => void;
    }
  ): Promise<number> {
    if (chunks.length !== vectors.length) {
      throw new Error(`Chunk count (${chunks.length}) does not match vector count (${vectors.length}).`);
    }
    if (chunks.length === 0) return 0;

    await this.ensureCollection(embeddingMeta.dimensions);
    let schemaInfo = await this.ensureSchemaInfo();
    const idx = this.getTargetIndex();

    const docId = chunks[0].docId;
    if (options?.replaceExisting) {
      await this.deleteByDocId(docId);
    }

    const skipSet = options?.skipChunkIds;
    const toUpsert: Array<{ chunk: DocumentChunk; vector: number[] }> = [];
    for (let i = 0; i < chunks.length; i++) {
      if (skipSet && skipSet.has(chunks[i].id)) continue;
      if (!Array.isArray(vectors[i]) || vectors[i].length !== embeddingMeta.dimensions) {
        throw new Error(
          `Vector for chunk "${chunks[i].id}" has dimension ${vectors[i]?.length ?? 0}, expected ${embeddingMeta.dimensions}.`
        );
      }
      toUpsert.push({ chunk: chunks[i], vector: vectors[i] });
    }

    let storedTotal = chunks.length - toUpsert.length;
    let cursor = 0;
    let batchSize = DEFAULT_UPSERT_BATCH_SIZE;

    while (cursor < toUpsert.length) {
      const slice = toUpsert.slice(cursor, cursor + batchSize);
      if (schemaInfo.apiMode === 'documents') {
        if (schemaInfo.denseFieldName) {
          const denseField = schemaInfo.denseFieldName;
          const documents = slice.map(({ chunk, vector }) => {
            const md = this.buildChunkMetadata(chunk, embeddingMeta);
            const docRec: Record<string, unknown> = {
              _id: chunk.id,
              [denseField]: vector,
              ...md,
            };
            for (const sf of schemaInfo.declaredStringFields) {
              if (docRec[sf] === undefined) {
                docRec[sf] = md.text;
              }
            }
            return docRec as { _id: string; [key: string]: any };
          });

          try {
            await withPineconeRetry(`documents.upsert(${documents.length})`, () =>
              withTimeout(
                idx.documents.upsert({ documents }),
                20_000,
                'Pinecone documents.upsert'
              )
            );
          } catch (err) {
            if (isPayloadLimitError(err) && slice.length > MIN_UPSERT_BATCH_SIZE) {
              batchSize = Math.max(MIN_UPSERT_BATCH_SIZE, Math.floor(slice.length / 2));
              continue;
            }
            throw new Error(`Pinecone document upsert failed: ${sanitizePineconeErrorMessage(err)}`);
          }
        } else if (schemaInfo.integratedEmbedField) {
          const documents = slice.map(({ chunk }) => {
            const md = this.buildChunkMetadata(chunk, embeddingMeta);
            const docRec: Record<string, unknown> = {
              _id: chunk.id,
              ...md,
            };
            for (const sf of schemaInfo.declaredStringFields) {
              if (docRec[sf] === undefined) {
                docRec[sf] = md.text;
              }
            }
            return docRec as { _id: string; [key: string]: any };
          });

          try {
            await withPineconeRetry(`documents.upsert(${documents.length})`, () =>
              withTimeout(
                idx.documents.upsert({ documents }),
                20_000,
                'Pinecone documents.upsert'
              )
            );
          } catch (err) {
            if (isPayloadLimitError(err) && slice.length > MIN_UPSERT_BATCH_SIZE) {
              batchSize = Math.max(MIN_UPSERT_BATCH_SIZE, Math.floor(slice.length / 2));
              continue;
            }
            throw new Error(`Pinecone document upsert failed: ${sanitizePineconeErrorMessage(err)}`);
          }
        } else {
          throw new Error(
            `Pinecone index "${config.pineconeIndexName}" uses a document schema with no recognized dense_vector or embed field.`
          );
        }
      } else {
        const records = slice.map(({ chunk, vector }) => ({
          id: chunk.id,
          values: vector,
          metadata: this.buildChunkMetadata(chunk, embeddingMeta),
        }));

        try {
          await withPineconeRetry(`upsert(${records.length})`, () =>
            withTimeout(
              idx.upsert({
                records,
                namespace: config.pineconeNamespace || undefined,
              }),
              20_000,
              'Pinecone upsert'
            )
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Fallback auto-switch if host bypassed describe and returned document-schema error
          if (/document schema|documents API/i.test(msg)) {
            schemaInfo = await this.resolveTargetHost(this.getClient()).then((t) => t.schemaInfo);
            if (schemaInfo.apiMode === 'documents') {
              continue;
            }
          }
          if (isPayloadLimitError(err) && slice.length > MIN_UPSERT_BATCH_SIZE) {
            batchSize = Math.max(MIN_UPSERT_BATCH_SIZE, Math.floor(slice.length / 2));
            continue;
          }
          throw new Error(`Pinecone vector upsert failed: ${sanitizePineconeErrorMessage(err)}`);
        }
      }

      cursor += slice.length;
      storedTotal += slice.length;
      options?.onBatchStored?.(
        slice.map((s) => s.chunk.id),
        storedTotal
      );
    }

    this.cachedStatus = null;
    return storedTotal;
  }

  /**
   * Generates real 768-dimension dense embeddings via Pinecone Inference (`llama-text-embed-v2`)
   * without truncation/padding hacks. Used cleanly per-document when Gemini embedding quota is unavailable.
   */
  async embedPassagesWithInference(
    texts: string[],
    options?: {
      chunkIds?: string[];
      shouldCancel?: () => boolean;
      onBatchCompleted?: (entries: Array<{ chunkId: string; vector: number[] }>) => Promise<void> | void;
    }
  ): Promise<{ vectors: number[][]; model: string; dimensions: number }> {
    const pc = this.getClient();
    const expectedDim = config.geminiEmbeddingDim;
    const chunkIds = options?.chunkIds || texts.map((_, i) => String(i));
    const vectors: number[][] = new Array(texts.length);

    // Pack batches safely (up to 48 inputs and ~120k chars per call; Pinecone max is 96 inputs)
    const batches: number[][] = [];
    let currentBatch: number[] = [];
    let currentChars = 0;
    const MAX_BATCH_INPUTS = 48;
    const MAX_BATCH_CHARS = 120_000;
    const preparedTexts = texts.map((t) => {
      const cleaned = (t || '').replace(/\s+/g, ' ').trim();
      return cleaned.length > 6000 ? cleaned.slice(0, 6000) : cleaned || ' ';
    });

    for (let i = 0; i < preparedTexts.length; i++) {
      const len = preparedTexts[i].length;
      if (
        currentBatch.length > 0 &&
        (currentBatch.length >= MAX_BATCH_INPUTS || currentChars + len > MAX_BATCH_CHARS)
      ) {
        batches.push(currentBatch);
        currentBatch = [];
        currentChars = 0;
      }
      currentBatch.push(i);
      currentChars += len;
    }
    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    let cursor = 0;
    const CONCURRENCY = Math.min(2, Math.max(1, batches.length));

    const worker = async () => {
      while (cursor < batches.length) {
        if (options?.shouldCancel?.()) {
          throw new Error('JOB_CANCELLED');
        }
        const batchIdx = cursor++;
        const idxs = batches[batchIdx];
        const batchTexts = idxs.map((idx) => preparedTexts[idx]);

        const resp = await withPineconeRetry(`inference.embed(${batchTexts.length})`, () =>
          withTimeout(
            pc.inference.embed({
              model: PINECONE_INFERENCE_EMBED_MODEL,
              inputs: batchTexts,
              parameters: {
                inputType: 'passage',
                truncate: 'END',
                dimension: expectedDim as unknown as string,
              },
            }),
            20_000,
            'Pinecone inference.embed'
          )
        );

        if (!Array.isArray(resp.data) || resp.data.length !== batchTexts.length) {
          throw new Error(
            `Pinecone Inference returned ${resp.data?.length ?? 0} vectors for ${batchTexts.length} inputs.`
          );
        }

        const entries: Array<{ chunkId: string; vector: number[] }> = [];
        for (let i = 0; i < resp.data.length; i++) {
          const emb = resp.data[i];
          const vec = emb && emb.vectorType === 'dense' && Array.isArray(emb.values) ? emb.values : [];
          if (vec.length !== expectedDim) {
            throw new Error(
              `Pinecone Inference (${PINECONE_INFERENCE_EMBED_MODEL}) returned ${vec.length}d instead of expected ${expectedDim}d.`
            );
          }
          const globalIdx = idxs[i];
          vectors[globalIdx] = vec;
          entries.push({ chunkId: chunkIds[globalIdx], vector: vec });
        }

        if (options?.onBatchCompleted) {
          await options.onBatchCompleted(entries);
        }
      }
    };

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
    return { vectors, model: PINECONE_INFERENCE_EMBED_MODEL, dimensions: expectedDim };
  }

  async embedQueryWithInference(query: string): Promise<{
    vector: number[];
    model: string;
    dimensions: number;
  }> {
    const cleaned = query.trim();
    if (!cleaned) {
      throw new Error('Cannot embed an empty query.');
    }
    const pc = this.getClient();
    const expectedDim = config.geminiEmbeddingDim;
    const resp = await withPineconeRetry('inference.embed(query)', () =>
      withTimeout(
        pc.inference.embed({
          model: PINECONE_INFERENCE_EMBED_MODEL,
          inputs: [cleaned],
          parameters: {
            inputType: 'query',
            truncate: 'END',
            dimension: expectedDim as unknown as string,
          },
        }),
        6_000,
        'Pinecone inference.embed(query)'
      )
    );
    const first = resp.data?.[0];
    const vec = first && first.vectorType === 'dense' && Array.isArray(first.values) ? first.values : [];
    if (vec.length !== expectedDim) {
      throw new Error(
        `Pinecone Inference query embedding dimension ${vec.length} does not match expected ${expectedDim}d.`
      );
    }
    return { vector: vec, model: PINECONE_INFERENCE_EMBED_MODEL, dimensions: expectedDim };
  }

  async searchSimilar(
    queryVector: number[],
    options: { docIds?: string[]; limit?: number; contentTypes?: ContentType[]; queryText?: string } = {}
  ): Promise<VectorCandidate[]> {
    if (!Array.isArray(queryVector) || queryVector.length !== config.geminiEmbeddingDim) {
      throw new Error(
        `Incompatible query vector dimension (${queryVector?.length ?? 0}); expected ${config.geminiEmbeddingDim}. Embeddings will not be truncated or padded.`
      );
    }
    const limit = Math.max(1, Math.min(100, options.limit ?? config.vectorTopK));
    await this.ensureCollection(queryVector.length);
    const schemaInfo = await this.ensureSchemaInfo();
    const idx = this.getTargetIndex();

    const filter: Record<string, unknown> = {};
    if (options.docIds && options.docIds.length > 0) {
      filter.docId = options.docIds.length === 1 ? { $eq: options.docIds[0] } : { $in: options.docIds };
    }
    if (options.contentTypes && options.contentTypes.length > 0) {
      filter.contentType =
        options.contentTypes.length === 1
          ? { $eq: options.contentTypes[0] }
          : { $in: options.contentTypes };
    }

    const localChunkLookup = new Map<string, DocumentChunk>();
    if (options.docIds && options.docIds.length > 0) {
      for (const c of storage.getChunks(options.docIds)) {
        localChunkLookup.set(c.id, c);
      }
    }

    const mapHit = (
      id: string,
      scoreVal: number | null | undefined,
      md: Record<string, unknown>,
      idxPos: number
    ): VectorCandidate => {
      const chunkId = String(md.chunkId || id);
      const localChunk = localChunkLookup.get(chunkId);

      let parsedBbox: NormalizedBoundingBox | undefined = localChunk?.bbox;
      if (!parsedBbox && typeof md.bboxJson === 'string' && md.bboxJson.trim()) {
        try {
          parsedBbox = JSON.parse(md.bboxJson) as NormalizedBoundingBox;
        } catch {
          // ignore malformed bboxJson
        }
      }

      const mdText = md.text ? String(md.text) : '';
      const resolvedText =
        md.textTruncated && localChunk?.text ? localChunk.text : mdText || localChunk?.text || '';

      return {
        chunkId,
        docId: String(md.docId || localChunk?.docId || ''),
        docName: String(md.docName || localChunk?.docName || ''),
        pageNumber: Number(md.pageNumber || localChunk?.pageNumber || 1),
        pageEnd: Number(md.pageEnd || md.pageNumber || localChunk?.pageEnd || 1),
        contentType: (md.contentType as ContentType) || localChunk?.contentType || 'text',
        chunkRole: (md.chunkRole as ChunkRole) || localChunk?.chunkRole,
        sectionTitle: md.sectionTitle ? String(md.sectionTitle) : localChunk?.sectionTitle,
        text: resolvedText,
        score: Number((scoreVal ?? 0).toFixed(6)),
        rank: idxPos + 1,
        imageId: md.imageId ? String(md.imageId) : localChunk?.imageId,
        figureNumber: md.figureNumber ? String(md.figureNumber) : localChunk?.figureNumber,
        bbox: parsedBbox,
        assetUrl: md.assetUrl ? String(md.assetUrl) : localChunk?.assetUrl,
        thumbUrl: md.thumbUrl ? String(md.thumbUrl) : localChunk?.thumbUrl,
      };
    };

    if (schemaInfo.apiMode === 'documents') {
      const scoreClause = schemaInfo.denseFieldName
        ? [{ type: 'dense_vector', field: schemaInfo.denseFieldName, values: queryVector }]
        : schemaInfo.integratedEmbedField && options.queryText
          ? [{ type: 'embed', field: schemaInfo.integratedEmbedField, query: options.queryText }]
          : [];

      if (scoreClause.length === 0) {
        throw new Error(
          `Pinecone document index "${config.pineconeIndexName}" has no dense_vector or embed query clause configured.`
        );
      }

      const response = await withPineconeRetry('documents.search', () =>
        withTimeout(
          idx.documents.search({
            scoreBy: scoreClause,
            topK: limit,
            includeFields: ['*'],
            filter: Object.keys(filter).length > 0 ? filter : undefined,
          }),
          10_000,
          'Pinecone documents.search'
        )
      );

      return (response.matches || []).map((hit, idxPos) =>
        mapHit(hit._id, hit._score, hit as Record<string, unknown>, idxPos)
      );
    }

    const response = await withPineconeRetry('query', () =>
      withTimeout(
        idx.query({
          vector: queryVector,
          topK: limit,
          includeMetadata: true,
          filter: Object.keys(filter).length > 0 ? filter : undefined,
          namespace: config.pineconeNamespace || undefined,
        }),
        10_000,
        'Pinecone query'
      )
    );

    return (response.matches || []).map((hit, idxPos) =>
      mapHit(hit.id, hit.score, (hit.metadata || {}) as Record<string, unknown>, idxPos)
    );
  }

  async deleteByDocId(docId: string): Promise<void> {
    const credErr = this.getCredentialsError();
    if (credErr) return;

    try {
      const target = await this.resolveTargetHost(this.getClient());
      const idx = this.getTargetIndex(target.host);

      if (target.schemaInfo.apiMode === 'documents') {
        try {
          await withPineconeRetry('documents.delete(filter)', () =>
            withTimeout(
              idx.documents.delete({
                filter: { docId: { $eq: docId } },
              }),
              10_000,
              'Pinecone documents.delete'
            )
          );
        } catch (filterErr) {
          let paginationToken: string | undefined;
          const idsToDelete: string[] = [];
          do {
            const page = await idx.documents.list({
              prefix: `${docId}-`,
              limit: 100,
              paginationToken,
            });
            for (const doc of page.documents || []) {
              if (doc._id) idsToDelete.push(doc._id);
            }
            paginationToken = page.pagination?.next;
          } while (paginationToken);

          if (idsToDelete.length > 0) {
            for (let i = 0; i < idsToDelete.length; i += 1000) {
              await idx.documents.delete({
                ids: idsToDelete.slice(i, i + 1000),
              });
            }
          } else {
            throw filterErr;
          }
        }
      } else {
        try {
          await withPineconeRetry('deleteMany(filter)', () =>
            withTimeout(
              idx.deleteMany({
                filter: { docId: { $eq: docId } },
                namespace: config.pineconeNamespace || undefined,
              }),
              10_000,
              'Pinecone deleteMany'
            )
          );
        } catch (filterErr) {
          let paginationToken: string | undefined;
          const idsToDelete: string[] = [];
          do {
            const page = await idx.listPaginated({
              prefix: `${docId}-`,
              limit: 100,
              paginationToken,
              namespace: config.pineconeNamespace || undefined,
            });
            for (const v of page.vectors || []) {
              if (v.id) idsToDelete.push(v.id);
            }
            paginationToken = page.pagination?.next;
          } while (paginationToken);

          if (idsToDelete.length > 0) {
            for (let i = 0; i < idsToDelete.length; i += 1000) {
              await idx.deleteMany({
                ids: idsToDelete.slice(i, i + 1000),
                namespace: config.pineconeNamespace || undefined,
              });
            }
          } else {
            throw filterErr;
          }
        }
      }
    } catch (err) {
      throw new Error(
        `Failed to delete vectors for document "${docId}" from Pinecone: ${sanitizePineconeErrorMessage(err)}`
      );
    }
    this.cachedStatus = null;
  }

  async countByDocId(docId: string): Promise<number> {
    const target = await this.resolveTargetHost(this.getClient());
    const idx = this.getTargetIndex(target.host);
    let total = 0;
    let paginationToken: string | undefined;

    if (target.schemaInfo.apiMode === 'documents') {
      do {
        const page = await withPineconeRetry('documents.list(count)', () =>
          withTimeout(
            idx.documents.list({
              prefix: `${docId}-`,
              limit: 100,
              paginationToken,
            }),
            8000,
            'Pinecone documents.list'
          )
        );
        total += (page.documents || []).length;
        paginationToken = page.pagination?.next;
      } while (paginationToken);
      return total;
    }

    do {
      const page = await withPineconeRetry('listPaginated(count)', () =>
        withTimeout(
          idx.listPaginated({
            prefix: `${docId}-`,
            limit: 100,
            paginationToken,
            namespace: config.pineconeNamespace || undefined,
          }),
          8000,
          'Pinecone listPaginated'
        )
      );
      total += (page.vectors || []).length;
      paginationToken = page.pagination?.next;
    } while (paginationToken);
    return total;
  }

  clearCache(): void {
    this.verifiedSignature = '';
    this.resolvedHostCache = null;
    this.cachedStatus = null;
  }
}

export const pineconeStore = new PineconeVectorStore();
