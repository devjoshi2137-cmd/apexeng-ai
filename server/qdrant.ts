import { QdrantClient } from '@qdrant/js-client-rest';
import { config } from './config.js';
import { chunkIdToUuid } from './chunker.js';
import type { ChunkRole, ContentType, DocumentChunk, NormalizedBoundingBox, VectorCandidate } from './types.js';

export interface QdrantStatus {
  connected: boolean;
  url: string;
  collection: string;
  collectionExists: boolean;
  pointsCount: number;
  vectorDimensions?: number;
  distance?: string;
  error?: string;
}

export function normalizeQdrantUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '').trim();
  if (!trimmed) return 'http://localhost:6333';
  if (!/^https?:\/\//i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return trimmed;
}

class QdrantVectorStore {
  private client: QdrantClient | null = null;
  private clientConfigKey: string = '';
  private verifiedDimension: number | null = null;
  private verifiedCollection: string = '';
  private cachedStatus: { status: QdrantStatus; sig: string; expiresAt: number } | null = null;

  private getClient(): QdrantClient {
    const normalizedUrl = normalizeQdrantUrl(config.qdrantUrl);
    const key = `${normalizedUrl}|${config.qdrantApiKey || ''}`;
    if (!this.client || this.clientConfigKey !== key) {
      this.client = new QdrantClient({
        url: normalizedUrl,
        apiKey: config.qdrantApiKey,
        checkCompatibility: false,
      });
      this.clientConfigKey = key;
      this.verifiedDimension = null;
      this.verifiedCollection = '';
    }
    return this.client;
  }

  async ensureCollection(vectorDim: number): Promise<void> {
    if (this.verifiedDimension === vectorDim && this.verifiedCollection === config.qdrantCollection) return;

    const client = this.getClient();
    const collectionsResp = await client.getCollections();
    const exists = collectionsResp.collections.some((c) => c.name === config.qdrantCollection);

    if (!exists) {
      await client.createCollection(config.qdrantCollection, {
        vectors: {
          size: vectorDim,
          distance: 'Cosine',
        },
      });

      try {
        await client.createPayloadIndex(config.qdrantCollection, {
          field_name: 'docId',
          field_schema: 'keyword',
          wait: true,
        });
        await client.createPayloadIndex(config.qdrantCollection, {
          field_name: 'pageNumber',
          field_schema: 'integer',
          wait: true,
        });
        await client.createPayloadIndex(config.qdrantCollection, {
          field_name: 'contentType',
          field_schema: 'keyword',
          wait: true,
        });
      } catch (indexErr) {
        console.warn('[Qdrant] Optional payload index creation warning:', indexErr);
      }

      this.verifiedDimension = vectorDim;
      this.verifiedCollection = config.qdrantCollection;
      console.log(
        `[Qdrant] Created collection "${config.qdrantCollection}" (size=${vectorDim}, distance=Cosine)`
      );
      return;
    }

    const info = await client.getCollection(config.qdrantCollection);
    const vectorsConfig = info.config?.params?.vectors;
    let existingSize: number | undefined;
    if (vectorsConfig && typeof vectorsConfig === 'object' && 'size' in vectorsConfig) {
      existingSize = Number(vectorsConfig.size);
    }

    if (existingSize && existingSize !== vectorDim) {
      throw new Error(
        `Qdrant collection "${config.qdrantCollection}" has vector size ${existingSize}, which does not match configured embedding dimension ${vectorDim}. Update GEMINI_EMBEDDING_DIM or QDRANT_COLLECTION.`
      );
    }

    this.verifiedDimension = vectorDim;
    this.verifiedCollection = config.qdrantCollection;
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
    const client = this.getClient();

    const docId = chunks[0].docId;
    if (options?.replaceExisting) {
      await this.deleteByDocId(docId);
    }

    const skipSet = options?.skipChunkIds;
    const toUpsert: Array<{ chunk: DocumentChunk; vector: number[] }> = [];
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
          chunkRole: chunk.chunkRole || 'body',
          sectionTitle: chunk.sectionTitle || null,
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
          embeddingDimensions: embeddingMeta.dimensions,
        },
      }));

      await client.upsert(config.qdrantCollection, {
        wait: true,
        points,
      });

      storedTotal += slice.length;
      options?.onBatchStored?.(
        slice.map((s) => s.chunk.id),
        storedTotal
      );
    }

    return storedTotal;
  }

  async searchSimilar(
    queryVector: number[],
    options: { docIds?: string[]; limit?: number; contentTypes?: ContentType[] } = {}
  ): Promise<VectorCandidate[]> {
    const limit = options.limit ?? config.vectorTopK;
    await this.ensureCollection(queryVector.length);
    const client = this.getClient();

    const mustFilters: Array<Record<string, unknown>> = [];
    if (options.docIds && options.docIds.length > 0) {
      mustFilters.push({ key: 'docId', match: { any: options.docIds } });
    }
    if (options.contentTypes && options.contentTypes.length > 0) {
      mustFilters.push({ key: 'contentType', match: { any: options.contentTypes } });
    }

    const filter = mustFilters.length > 0 ? { must: mustFilters } : undefined;

    const response = await client.query(config.qdrantCollection, {
      query: queryVector,
      limit,
      with_payload: true,
      filter,
    });

    const points = response.points || [];
    return points.map((hit, idx) => {
      const payload = (hit.payload || {}) as Record<string, unknown>;
      return {
        chunkId: String(payload.chunkId || hit.id),
        docId: String(payload.docId || ''),
        docName: String(payload.docName || ''),
        pageNumber: Number(payload.pageNumber || 1),
        pageEnd: Number(payload.pageEnd || payload.pageNumber || 1),
        contentType: (payload.contentType as ContentType) || 'text',
        chunkRole: (payload.chunkRole as ChunkRole) || undefined,
        sectionTitle: payload.sectionTitle ? String(payload.sectionTitle) : undefined,
        text: String(payload.text || ''),
        score: Number((hit.score ?? 0).toFixed(6)),
        rank: idx + 1,
        imageId: payload.imageId ? String(payload.imageId) : undefined,
        figureNumber: payload.figureNumber ? String(payload.figureNumber) : undefined,
        bbox: (payload.bbox as NormalizedBoundingBox) || undefined,
        assetUrl: payload.assetUrl ? String(payload.assetUrl) : undefined,
        thumbUrl: payload.thumbUrl ? String(payload.thumbUrl) : undefined,
      };
    });
  }

  async deleteByDocId(docId: string): Promise<void> {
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
              key: 'docId',
              match: { value: docId },
            },
          ],
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to delete vectors for document "${docId}" from Qdrant: ${msg}`);
    }
  }

  async countByDocId(docId: string): Promise<number> {
    const client = this.getClient();
    const collections = await client.getCollections();
    const exists = collections.collections.some((c) => c.name === config.qdrantCollection);
    if (!exists) return 0;

    const countResp = await client.count(config.qdrantCollection, {
      exact: true,
      filter: {
        must: [
          {
            key: 'docId',
            match: { value: docId },
          },
        ],
      },
    });
    return countResp.count;
  }

  async getStatus(forceProbe = false): Promise<QdrantStatus> {
    const normalizedUrl = normalizeQdrantUrl(config.qdrantUrl);
    const sig = `${normalizedUrl}|${config.qdrantCollection}|${config.qdrantApiKey ? '1' : '0'}`;
    if (
      !forceProbe &&
      this.cachedStatus &&
      this.cachedStatus.sig === sig &&
      Date.now() < this.cachedStatus.expiresAt
    ) {
      return this.cachedStatus.status;
    }

    const client = this.getClient();
    const timeoutMs = 4500;
    try {
      const collections = await Promise.race([
        client.getCollections(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Qdrant connection timed out after ${timeoutMs}ms`)), timeoutMs)
        ),
      ]);
      const exists = collections.collections.some((c) => c.name === config.qdrantCollection);
      if (!exists) {
        const res: QdrantStatus = {
          connected: true,
          url: normalizedUrl,
          collection: config.qdrantCollection,
          collectionExists: false,
          pointsCount: 0,
        };
        this.cachedStatus = { status: res, sig, expiresAt: Date.now() + 15_000 };
        return res;
      }

      const info = await client.getCollection(config.qdrantCollection);
      const vectorsConfig = info.config?.params?.vectors;
      let vectorDimensions: number | undefined;
      let distance: string | undefined;
      if (vectorsConfig && typeof vectorsConfig === 'object' && 'size' in vectorsConfig) {
        vectorDimensions = Number(vectorsConfig.size);
        distance = String((vectorsConfig as { distance?: unknown }).distance || 'Cosine');
      }

      const res: QdrantStatus = {
        connected: true,
        url: normalizedUrl,
        collection: config.qdrantCollection,
        collectionExists: true,
        pointsCount: info.points_count ?? 0,
        vectorDimensions,
        distance,
      };
      this.cachedStatus = { status: res, sig, expiresAt: Date.now() + 15_000 };
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const res: QdrantStatus = {
        connected: false,
        url: normalizedUrl,
        collection: config.qdrantCollection,
        collectionExists: false,
        pointsCount: 0,
        error: msg,
      };
      this.cachedStatus = { status: res, sig, expiresAt: Date.now() + 10_000 };
      return res;
    }
  }
}

export const qdrantStore = new QdrantVectorStore();
