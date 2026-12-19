import { config } from './config.js';
import { pineconeStore, type PineconeStatus } from './pinecone.js';
import { qdrantStore, type QdrantStatus } from './qdrant.js';
import type { ContentType, DocumentChunk, VectorCandidate } from './types.js';

export type ActiveVectorProvider = 'pinecone' | 'qdrant' | 'none';

export interface UnifiedVectorStatus {
  activeProvider: ActiveVectorProvider;
  configuredProvider: 'auto' | 'pinecone' | 'qdrant';
  connected: boolean;
  label: string;
  indexOrCollection: string;
  pointsCount: number;
  vectorDimensions?: number;
  distance?: string;
  error?: string;
  pinecone: PineconeStatus;
  qdrant: QdrantStatus;
}

export interface VectorStoreAdapter {
  provider: 'pinecone' | 'qdrant';
  upsertDocumentChunks: (
    chunks: DocumentChunk[],
    vectors: number[][],
    embeddingMeta: { model: string; dimensions: number },
    options?: {
      skipChunkIds?: Set<string>;
      replaceExisting?: boolean;
      onBatchStored?: (storedChunkIds: string[], totalStoredSoFar: number) => void;
    }
  ) => Promise<number>;
  searchSimilar: (
    queryVector: number[],
    options?: { docIds?: string[]; limit?: number; contentTypes?: ContentType[]; queryText?: string }
  ) => Promise<VectorCandidate[]>;
  deleteByDocId: (docId: string) => Promise<void>;
  countByDocId: (docId: string) => Promise<number>;
}

export async function getVectorBackendStatuses(forceProbe = false): Promise<UnifiedVectorStatus> {
  const pref = config.vectorDbProvider;
  // On hot RAG queries (!forceProbe), avoid waiting on offline localhost Qdrant when Pinecone is configured & active
  let pinecone: PineconeStatus;
  let qdrant: QdrantStatus;
  if (pref === 'auto' && !forceProbe && config.pineconeApiKey) {
    pinecone = await pineconeStore.getStatus(false);
    qdrant = pinecone.connected
      ? {
          connected: false,
          url: config.qdrantUrl,
          collection: config.qdrantCollection,
          collectionExists: false,
          pointsCount: 0,
        }
      : await qdrantStore.getStatus(false);
  } else {
    [pinecone, qdrant] = await Promise.all([
      pineconeStore.getStatus(forceProbe),
      qdrantStore.getStatus(forceProbe),
    ]);
  }
  let activeProvider: ActiveVectorProvider = 'none';

  if (pref === 'pinecone') {
    activeProvider = pinecone.connected ? 'pinecone' : 'none';
  } else if (pref === 'qdrant') {
    activeProvider = qdrant.connected ? 'qdrant' : 'none';
  } else {
    // 'auto': prefer connected Pinecone when configured, otherwise fall back to connected Qdrant
    if (pinecone.connected) {
      activeProvider = 'pinecone';
    } else if (qdrant.connected) {
      activeProvider = 'qdrant';
    }
  }

  if (activeProvider === 'pinecone') {
    return {
      activeProvider,
      configuredProvider: pref,
      connected: true,
      label: `Pinecone (${pinecone.indexName})`,
      indexOrCollection: pinecone.indexName,
      pointsCount: pinecone.pointsCount,
      vectorDimensions: pinecone.vectorDimensions ?? config.geminiEmbeddingDim,
      distance: pinecone.metric || 'cosine',
      pinecone,
      qdrant,
    };
  }

  if (activeProvider === 'qdrant') {
    return {
      activeProvider,
      configuredProvider: pref,
      connected: true,
      label: `Qdrant (${qdrant.collection})`,
      indexOrCollection: qdrant.collection,
      pointsCount: qdrant.pointsCount,
      vectorDimensions: qdrant.vectorDimensions ?? config.geminiEmbeddingDim,
      distance: qdrant.distance || 'Cosine',
      pinecone,
      qdrant,
    };
  }

  const combinedError =
    pref === 'pinecone'
      ? pinecone.error || 'Pinecone offline'
      : pref === 'qdrant'
        ? qdrant.error || 'Qdrant offline'
        : pinecone.configured || config.pineconeKeyLooksLikeUrl
          ? `Pinecone: ${pinecone.error || 'offline'} | Qdrant: ${qdrant.error || 'offline'}`
          : qdrant.error || pinecone.error || 'No vector database connected';

  return {
    activeProvider: 'none',
    configuredProvider: pref,
    connected: false,
    label:
      pinecone.configured || config.pineconeKeyLooksLikeUrl
        ? `Pinecone (${pinecone.indexName})`
        : `Qdrant (${qdrant.collection})`,
    indexOrCollection:
      pinecone.configured || config.pineconeKeyLooksLikeUrl
        ? pinecone.indexName
        : qdrant.collection,
    pointsCount: 0,
    error: combinedError,
    pinecone,
    qdrant,
  };
}

export async function selectActiveVectorStore(forceProbe = false): Promise<{
  provider: ActiveVectorProvider;
  store: VectorStoreAdapter | null;
  status: UnifiedVectorStatus;
}> {
  const status = await getVectorBackendStatuses(forceProbe);
  if (status.activeProvider === 'pinecone') {
    return {
      provider: 'pinecone',
      store: {
        provider: 'pinecone',
        upsertDocumentChunks: (c, v, m, o) => pineconeStore.upsertDocumentChunks(c, v, m, o),
        searchSimilar: (q, o) => pineconeStore.searchSimilar(q, o),
        deleteByDocId: (id) => pineconeStore.deleteByDocId(id),
        countByDocId: (id) => pineconeStore.countByDocId(id),
      },
      status,
    };
  }

  if (status.activeProvider === 'qdrant') {
    return {
      provider: 'qdrant',
      store: {
        provider: 'qdrant',
        upsertDocumentChunks: (c, v, m, o) => qdrantStore.upsertDocumentChunks(c, v, m, o),
        searchSimilar: (q, o) => qdrantStore.searchSimilar(q, o),
        deleteByDocId: (id) => qdrantStore.deleteByDocId(id),
        countByDocId: (id) => qdrantStore.countByDocId(id),
      },
      status,
    };
  }

  return {
    provider: 'none',
    store: null,
    status,
  };
}

export async function deleteVectorsFromConfiguredStores(docId: string): Promise<string[]> {
  const warnings: string[] = [];
  const tasks: Array<Promise<void>> = [];

  if (config.pineconeApiKey && (config.pineconeIndexName || config.pineconeHost)) {
    tasks.push(
      pineconeStore.deleteByDocId(docId).catch((err) => {
        warnings.push(`Pinecone cleanup: ${err instanceof Error ? err.message : String(err)}`);
      })
    );
  }
  if (config.qdrantUrl) {
    tasks.push(
      qdrantStore.deleteByDocId(docId).catch((err) => {
        // Ignore offline Qdrant during delete if Qdrant isn't running
        const msg = err instanceof Error ? err.message : String(err);
        if (!/ECONNREFUSED|fetch failed|timed out/i.test(msg)) {
          warnings.push(`Qdrant cleanup: ${msg}`);
        }
      })
    );
  }

  await Promise.all(tasks);
  return warnings;
}
