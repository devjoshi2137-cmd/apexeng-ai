import crypto from 'crypto';
import { Type } from '@google/genai';
import { bm25Index } from './bm25.js';
import { config } from './config.js';
import { generateQueryEmbedding, getGeminiClient } from './embeddings.js';
import { qdrantStore } from './qdrant.js';
import { storage } from './storage.js';
import type {
  BM25Candidate,
  Citation,
  ContentType,
  DocumentChunk,
  ExtractedEquation,
  FusedCandidate,
  KeyParameter,
  NormalizedBoundingBox,
  QueryIntent,
  RAGResponse,
  RetrievalConfig,
  RetrievalDiagnostics,
  VectorCandidate,
  VisualAsset,
} from './types.js';

export function resolveRetrievalConfig(overrides?: Partial<RetrievalConfig>): RetrievalConfig {
  const clampInt = (val: unknown, min: number, max: number, fallback: number) => {
    const n = typeof val === 'number' ? val : Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  const clampFloat = (val: unknown, min: number, max: number, fallback: number) => {
    const n = typeof val === 'number' ? val : Number(val);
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
    enableReranker:
      typeof overrides?.enableReranker === 'boolean' ? overrides.enableReranker : config.enableReranker,
    bm25K1: clampFloat(overrides?.bm25K1, 0.2, 3.0, config.bm25K1),
    bm25B: clampFloat(overrides?.bm25B, 0.0, 1.0, config.bm25B),
  };
}

function analyzeQueryIntent(query: string): {
  intent: QueryIntent;
  referencedPages: number[];
  referencedFigures: string[];
  needsVisualEvidence: boolean;
} {
  const pageMatches = Array.from(query.matchAll(/\b(?:page|pg\.?|p\.)\s*(\d+)\b/gi))
    .map((m) => parseInt(m[1], 10))
    .filter((n) => Number.isFinite(n) && n > 0);

  const figMatches = Array.from(
    query.matchAll(/\b(?:figure|fig\.?|table|diagram|chart|graph|plate)\s*(\d+(?:\.\d+)*|[A-Z]\.\d+)\b/gi)
  ).map((m) => m[1]);

  const lower = query.toLowerCase();
  const asksGraph = /\b(graph|chart|plot|curve|axis|axes|trend|slope)\b/i.test(lower);
  const asksTable = /\b(table|tabular|row|column|schedule|matrix)\b/i.test(lower);
  const asksVisual =
    /\b(diagram|figure|fig\.?|image|illustration|drawing|schematic|circuit|flowchart|block diagram|architecture|visual|shown|arrows?|flow path|components? in)\b/i.test(
      lower
    ) || figMatches.length > 0;
  const asksCompareTextAndVisual =
    /\b(compare|both|text and diagram|text explanation|working principle|complete system)\b/i.test(lower);

  let intent: QueryIntent = 'text';
  if (asksCompareTextAndVisual) intent = 'multimodal';
  else if (asksGraph) intent = 'graph';
  else if (asksTable) intent = 'table';
  else if (asksVisual || pageMatches.length > 0) intent = 'visual';

  const needsVisualEvidence =
    intent === 'visual' ||
    intent === 'graph' ||
    intent === 'table' ||
    intent === 'multimodal' ||
    pageMatches.length > 0 ||
    figMatches.length > 0;

  return {
    intent,
    referencedPages: Array.from(new Set(pageMatches)),
    referencedFigures: Array.from(new Set(figMatches)),
    needsVisualEvidence,
  };
}

const GENERIC_QUERY_WORDS = new Set([
  'detailed',
  'detail',
  'details',
  'theory',
  'explain',
  'explanation',
  'overview',
  'summary',
  'summarize',
  'describe',
  'complete',
  'full',
  'concept',
  'concepts',
  'note',
  'notes',
  'question',
  'answer',
  'please',
  'tell',
  'what',
  'which',
  'where',
  'when',
  'how',
  'why',
  'does',
  'from',
  'about',
  'with',
  'into',
  'using',
  'between',
  'given',
  'pdf',
  'document',
  'topic',
]);

function isTocChunkText(text: string): boolean {
  if (!text) return false;
  // Detect both solid dot leaders (".... 274") and spaced dot leaders (". . . . . 274")
  const solidDotLeaders = (text.match(/\.{4,}\s*\d*/g) || []).length;
  const spacedDotLeaders = (text.match(/(?:\.\s+){4,}\.?\s*\d*/g) || []).length;
  const totalDotLeaders = solidDotLeaders + spacedDotLeaders;
  if (totalDotLeaders >= 2) return true;

  // Detect Roman/page header "Contents" plus spaced/solid TOC rows
  if (/^\s*[ivxlcdm]+\s*(?:\||contents)\b/i.test(text) && (totalDotLeaders >= 1 || /\bcontents\b/i.test(text))) {
    return true;
  }

  // Detect dense chapter/section listing lines ending in page numbers (typical extracted TOC without dots)
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length >= 4) {
    const tocLikeLines = lines.filter((l) =>
      /^(?:\d+(?:\.\d+)+|[IVXLCDM]+)\s+[A-Za-z].{3,70}\s+\d{1,4}$/.test(l)
    ).length;
    if (tocLikeLines >= 3) return true;
  }

  // Single-line dense TOC concatenation (many "1.2.3 Title . . 45" segments)
  const numberedEntries = (text.match(/\b\d+\.\d+(?:\.\d+)?\s+[A-Z][a-zA-Z\s-]{3,40}\s*(?:\.\s*){2,}\d+/g) || []).length;
  if (numberedEntries >= 2) return true;

  return false;
}

function extractQueryTopicSignals(query: string): {
  sectionRefs: string[];
  topicTerms: string[];
  topicPhrase: string;
} {
  const sectionRefs = Array.from(new Set(query.match(/\b\d+(?:\.\d+)+\b/g) || []));
  const cleaned = query
    .replace(/\b\d+(?:\.\d+)+\b/g, ' ')
    .replace(/['’]s\b/gi, '')
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .filter((w) => w.length >= 3 && !GENERIC_QUERY_WORDS.has(w));
  const topicTerms = Array.from(new Set(cleaned));
  const topicPhrase = cleaned.slice(0, 4).join(' ');
  return { sectionRefs, topicTerms, topicPhrase };
}

function stripPdfRunningHeaders(text: string): string {
  return text
    .replace(/(?:^|\n)\s*\d{1,4}\s*\|\s*CHAPTER\s+\d+[^\n]*/gi, '\n')
    .replace(/(?:^|\n)\s*\d{1,4}\s+CHAPTER\s+\d+\.\s+[A-Z0-9\s,&-]{4,60}(?=\n|$)/g, '\n')
    .replace(/(?:^|\n)\s*CHAPTER\s+\d+\.\s+[A-Z0-9\s,&-]{4,60}\s+\d{1,4}(?=\n|$)/g, '\n');
}

function mergeOverlappingChunkTexts(baseText: string, nextText: string): string {
  const a = stripPdfRunningHeaders(baseText).trim();
  const b = stripPdfRunningHeaders(nextText).trim();
  if (!a) return b;
  if (!b) return a;

  const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();
  const aNorm = normalize(a);
  const bNorm = normalize(b);

  // Anchor near the end of `aNorm` (skipping the last 25 chars in case a word/page-break split occurred at the boundary)
  if (aNorm.length >= 120) {
    for (const tailSkip of [25, 60, 100]) {
      if (aNorm.length < tailSkip + 70) continue;
      const anchor = aNorm.slice(aNorm.length - tailSkip - 70, aNorm.length - tailSkip);
      const hitInB = bNorm.indexOf(anchor);
      if (hitInB !== -1) {
        const aPrefix = aNorm.slice(0, aNorm.length - tailSkip).trimEnd();
        const bSuffix = bNorm.slice(hitInB + 70).trimStart();
        if (!bSuffix) return aPrefix;
        const needsSpace = /[a-z0-9,.;:!?)”"']$/i.test(aPrefix) && /^[a-z0-9(“"'[]/i.test(bSuffix) && !aNorm.endsWith(anchor);
        // Check if tail of aPrefix and start of bSuffix joined inside a word (e.g. "para" + "dox") or need space
        const aTailRaw = aNorm.slice(aNorm.length - tailSkip);
        if (bSuffix.toLowerCase().startsWith(aTailRaw.toLowerCase())) {
          return `${aPrefix}${bSuffix}`;
        }
        return needsSpace ? `${aPrefix} ${bSuffix}` : `${aPrefix}\n\n${bSuffix}`;
      }
    }
  }

  // Fallback exact suffix(a) === prefix(b) check
  const maxOverlap = Math.min(aNorm.length, bNorm.length, 1400);
  for (let len = maxOverlap; len >= 40; len -= 15) {
    const prefix = bNorm.slice(0, len);
    if (aNorm.endsWith(prefix)) {
      const remainder = bNorm.slice(len).trim();
      return remainder ? `${aNorm}\n\n${remainder}` : aNorm;
    }
  }

  return `${a}\n\n${b}`;
}

function parseGeminiJsonSafely<T>(rawText: string): T {
  const trimmed = (rawText || '').trim();
  const stripped = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(stripped) as T;
  } catch {
    const firstBrace = stripped.indexOf('{');
    const lastBrace = stripped.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(stripped.slice(firstBrace, lastBrace + 1)) as T;
    }
    throw new Error('Model response did not contain valid JSON.');
  }
}

export function fuseWithRRF(
  bm25Candidates: BM25Candidate[],
  vectorCandidates: VectorCandidate[],
  params: {
    rrfK: number;
    bm25Weight: number;
    vectorWeight: number;
    referencedPages?: number[];
    referencedFigures?: string[];
    needsVisualEvidence?: boolean;
    boostedChunkScores?: Map<string, number>;
  }
): {
  fused: FusedCandidate[];
  totalBeforeDedup: number;
  duplicatesRemoved: number;
} {
  const map = new Map<string, FusedCandidate>();
  const refPages = new Set(params.referencedPages || []);
  const refFigs = new Set((params.referencedFigures || []).map((f) => f.toLowerCase()));

  const computeVisualBoost = (chunk: DocumentChunk): number => {
    let boost = 0;
    if (params.boostedChunkScores?.has(chunk.id)) {
      boost += params.boostedChunkScores.get(chunk.id)!;
    }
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
    if (
      params.needsVisualEvidence &&
      (chunk.contentType === 'diagram' ||
        chunk.contentType === 'image' ||
        chunk.contentType === 'graph' ||
        chunk.contentType === 'table')
    ) {
      boost += 0.008;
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
      rrfScore: rrfContrib + visualBoost,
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
      const chunk: DocumentChunk = diskChunk || {
        id: vItem.chunkId,
        docId: vItem.docId,
        docName: vItem.docName,
        pageNumber: vItem.pageNumber,
        pageEnd: vItem.pageEnd,
        chunkIndex: 0,
        contentType: vItem.contentType || 'text',
        text: vItem.text,
        tokenCount: Math.ceil(vItem.text.length / 4),
        charCount: vItem.text.length,
        imageId: vItem.imageId,
        figureNumber: vItem.figureNumber,
        bbox: vItem.bbox,
        assetUrl: vItem.assetUrl,
        thumbUrl: vItem.thumbUrl,
      };
      const visualBoost = computeVisualBoost(chunk);
      map.set(vItem.chunkId, {
        chunk,
        matchedTerms: [],
        bm25Score: 0,
        vectorRank: vItem.rank,
        vectorScore: vItem.score,
        visualBoost,
        rrfScore: rrfContrib + visualBoost,
      });
    }
  }

  const totalBeforeDedup = bm25Candidates.length + vectorCandidates.length;
  const fused = Array.from(map.values())
    .map((item) => ({ ...item, rrfScore: Number(item.rrfScore.toFixed(6)) }))
    .sort((a, b) => b.rrfScore - a.rrfScore);

  return {
    fused,
    totalBeforeDedup,
    duplicatesRemoved: totalBeforeDedup - fused.length,
  };
}

async function generateContentWithModelFallback(
  preferredModel: string,
  contents: unknown,
  generationConfig: Record<string, unknown>
): Promise<{ text: string; modelUsed: string }> {
  const ai = getGeminiClient();
  const candidates = [preferredModel, ...config.geminiFallbackModels.filter((m) => m !== preferredModel)];
  let lastErr: unknown;

  for (let pass = 0; pass < 2; pass++) {
    for (const model of candidates) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: contents as never,
          config: generationConfig,
        });
        return { text: response.text || '', modelUsed: model };
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        const canFallback =
          /404|not found|unsupported|does not exist|invalid model|429|RESOURCE_EXHAUSTED|503|quota/i.test(
            msg
          );
        if (!canFallback) {
          throw err;
        }
        console.warn(`[Gemini] Model "${model}" unavailable/throttled, trying next fallback:`, msg);
      }
    }

    const lastMsg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    if (pass === 0 && /429|RESOURCE_EXHAUSTED|503/i.test(lastMsg)) {
      const retryMatch = lastMsg.match(/retry in\s*([\d.]+)s/i);
      const waitMs = retryMatch
        ? Math.min(6000, Math.max(1500, Math.ceil(parseFloat(retryMatch[1]) * 1000)))
        : 2500;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }
    break;
  }

  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(`Gemini generation failed across configured models: ${msg}`);
}

async function rerankCandidatesWithGemini(
  query: string,
  candidates: FusedCandidate[],
  topN: number
): Promise<{
  reranked: FusedCandidate[];
  modelUsed: string;
}> {
  const pool = candidates.slice(0, Math.min(10, Math.max(topN * 2, 6)));
  if (pool.length <= 1) {
    return { reranked: pool, modelUsed: config.geminiRerankModel };
  }

  const passagePayload = pool
    .map(
      (c, i) =>
        `[CANDIDATE ${i}] chunkId="${c.chunk.id}" doc="${c.chunk.docName}" page=${c.chunk.pageNumber} type="${c.chunk.contentType}"${
          c.chunk.figureNumber ? ` figure="${c.chunk.figureNumber}"` : ''
        }\n${c.chunk.text.slice(0, 700)}`
    )
    .join('\n\n---\n\n');

  const prompt = `You are a precision technical reranker for a multimodal engineering document intelligence system.
Score each candidate passage (text, diagram description, table, graph, or OCR text) from 0.00 to 1.00 based on how directly it answers or provides deep explanatory evidence for the user's query. Penalize Table of Contents listings or bare cross-references vs actual detailed explanations.

USER QUERY:
${query}

CANDIDATE PASSAGES:
${passagePayload}

Return a JSON object containing scores for ALL ${pool.length} candidates.`;

  // Prefer lightweight fallback model first for fast scoring if rerankModel matches main generation model
  const preferredRerankModel =
    config.geminiRerankModel === config.geminiModel && config.geminiFallbackModels[0]
      ? config.geminiFallbackModels[0]
      : config.geminiRerankModel;

  const { text, modelUsed } = await generateContentWithModelFallback(preferredRerankModel, prompt, {
    temperature: 0,
    responseMimeType: 'application/json',
    responseSchema: {
      type: Type.OBJECT,
      properties: {
        rankings: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              chunkId: { type: Type.STRING },
              relevanceScore: { type: Type.NUMBER },
              rationale: { type: Type.STRING },
            },
            required: ['chunkId', 'relevanceScore', 'rationale'],
          },
        },
      },
      required: ['rankings'],
    },
  });

  const parsed = parseGeminiJsonSafely<{
    rankings?: Array<{ chunkId: string; relevanceScore: number; rationale: string }>;
  }>(text);

  if (!parsed.rankings || !Array.isArray(parsed.rankings)) {
    throw new Error('Reranker returned malformed JSON without rankings array.');
  }

  const scoreMap = new Map<string, { score: number; rationale: string }>();
  for (const r of parsed.rankings) {
    const score = Math.max(0, Math.min(1, Number(r.relevanceScore) || 0));
    scoreMap.set(r.chunkId, { score, rationale: String(r.rationale || '') });
  }

  const scoredPool = pool.map((c) => {
    const hit = scoreMap.get(c.chunk.id);
    return {
      ...c,
      rerankScore: hit ? Number(hit.score.toFixed(4)) : 0,
      rerankRationale: hit?.rationale || 'Not scored by reranker',
    };
  });

  scoredPool.sort((a, b) => {
    const diff = (b.rerankScore ?? 0) - (a.rerankScore ?? 0);
    if (Math.abs(diff) > 1e-6) return diff;
    return b.rrfScore - a.rrfScore;
  });

  return {
    reranked: scoredPool.slice(0, topN),
    modelUsed,
  };
}

export async function runHybridRAGQuery(params: {
  prompt: string;
  selectedDocIds?: string[];
  queryMode?: string;
  retrievalConfig?: Partial<RetrievalConfig>;
}): Promise<{
  result: RAGResponse;
  diagnostics: RetrievalDiagnostics;
  documentsUsed: Array<{ id: string; name: string }>;
}> {
  const totalStart = Date.now();
  const queryId = `qry-${crypto.randomUUID().slice(0, 8)}`;
  const cfg = resolveRetrievalConfig(params.retrievalConfig);

  const allSearchableDocs = storage
    .getDocuments()
    .filter((d) => d.status === 'indexed' || d.status === 'text_indexed' || d.textIndexed || d.bm25Indexed);
  const targetDocs =
    params.selectedDocIds && params.selectedDocIds.length > 0
      ? allSearchableDocs.filter((d) => params.selectedDocIds!.includes(d.id))
      : allSearchableDocs;

  const activeDocIds = targetDocs.map((d) => d.id);
  const docsWithPendingVisuals = targetDocs.filter(
    (d) =>
      d.multimodalStatus === 'processing' ||
      d.multimodalStatus === 'queued' ||
      d.multimodalStatus === 'pending'
  );

  // Stage 1: Query Understanding
  const quStart = Date.now();
  const qu = analyzeQueryIntent(params.prompt);
  const quLatency = Date.now() - quStart;

  const diagnostics: RetrievalDiagnostics = {
    queryId,
    timestamp: new Date().toISOString(),
    totalLatencyMs: 0,
    configUsed: cfg,
    counts: {
      retrievedTextChunks: 0,
      retrievedVisualItems: 0,
      retrievedPages: 0,
      retrievedOcrMatches: 0,
      finalEvidenceItems: 0,
    },
    stages: {
      queryUnderstanding: {
        status: 'success',
        latencyMs: quLatency,
        intent: qu.intent,
        referencedPages: qu.referencedPages,
        referencedFigures: qu.referencedFigures,
        needsVisualEvidence: qu.needsVisualEvidence,
        details: {},
      },
      queryEmbedding: {
        status: 'skipped',
        latencyMs: 0,
        model: config.geminiEmbeddingModel,
        dimensions: config.geminiEmbeddingDim,
        embeddingMode: 'gemini-text-over-grounded-visual-descriptions',
        details: {},
      },
      bm25Retrieval: {
        status: 'skipped',
        latencyMs: 0,
        candidateCount: 0,
        corpusChunksSearched: 0,
        topScore: 0,
        details: { k1: cfg.bm25K1, b: cfg.bm25B },
      },
      vectorRetrieval: {
        status: 'skipped',
        latencyMs: 0,
        collection: config.qdrantCollection,
        candidateCount: 0,
        topScore: 0,
        details: { qdrantUrl: config.qdrantUrl },
      },
      visualRetrieval: {
        status: 'skipped',
        latencyMs: 0,
        matchedAssets: 0,
        pageImagesAttached: 0,
        details: {},
      },
      ocrRetrieval: {
        status: 'skipped',
        latencyMs: 0,
        ocrChunksMatched: 0,
        details: {},
      },
      rrfFusion: {
        status: 'skipped',
        latencyMs: 0,
        totalBeforeDedup: 0,
        uniqueCandidates: 0,
        duplicatesRemoved: 0,
        details: { rrfK: cfg.rrfK, bm25Weight: cfg.bm25Weight, vectorWeight: cfg.vectorWeight },
      },
      reranking: {
        status: 'skipped',
        latencyMs: 0,
        method: cfg.enableReranker ? 'gemini-semantic-reranker' : 'disabled',
        inputCandidates: 0,
        outputCandidates: 0,
        details: {},
      },
      generation: {
        status: 'skipped',
        latencyMs: 0,
        model: config.geminiModel,
        imagesSentToVision: 0,
        details: {},
      },
    },
    selectedChunks: [],
  };

  if (targetDocs.length === 0) {
    diagnostics.totalLatencyMs = Date.now() - totalStart;
    return {
      result: {
        answer:
          'No indexed engineering PDFs are currently selected or available. Upload an engineering PDF and wait for multimodal indexing to complete before running a query.',
        citations: [],
        keyParameters: [],
        confidenceScore: 0,
        informationFound: false,
        suggestedFollowUps: [
          'Upload an engineering PDF with text or diagrams',
          'Check document indexing status in the Vault',
        ],
      },
      diagnostics,
      documentsUsed: [],
    };
  }

  // Stage 2: Query Embedding
  let queryVector: number[] | null = null;
  const embedStart = Date.now();
  if (!config.geminiApiKey) {
    diagnostics.stages.queryEmbedding = {
      status: 'skipped',
      latencyMs: 0,
      model: config.geminiEmbeddingModel,
      dimensions: config.geminiEmbeddingDim,
      embeddingMode: 'gemini-text-over-grounded-visual-descriptions',
      error: 'GEMINI_API_KEY is not configured — query embedding skipped (running BM25 lexical search).',
      details: {},
    };
  } else {
    try {
      const emb = await generateQueryEmbedding(params.prompt);
      queryVector = emb.vector;
      diagnostics.stages.queryEmbedding = {
        status: 'success',
        latencyMs: Date.now() - embedStart,
        model: emb.model,
        dimensions: emb.dimensions,
        embeddingMode: 'gemini-text-over-grounded-visual-descriptions',
        details: { taskType: 'RETRIEVAL_QUERY' },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      diagnostics.stages.queryEmbedding = {
        status: 'failed',
        latencyMs: Date.now() - embedStart,
        model: config.geminiEmbeddingModel,
        dimensions: config.geminiEmbeddingDim,
        embeddingMode: 'gemini-text-over-grounded-visual-descriptions',
        error: msg,
        details: {},
      };
    }
  }

  // Stage 3: BM25 Retrieval
  let bm25Candidates: BM25Candidate[] = [];
  const bm25Start = Date.now();
  try {
    const bm25Res = bm25Index.search(params.prompt, {
      docIds: activeDocIds,
      topK: cfg.bm25TopK,
      k1: cfg.bm25K1,
      b: cfg.bm25B,
    });
    bm25Candidates = bm25Res.candidates;
    diagnostics.stages.bm25Retrieval = {
      status: 'success',
      latencyMs: Date.now() - bm25Start,
      candidateCount: bm25Candidates.length,
      corpusChunksSearched: bm25Res.corpusChunksSearched,
      topScore: bm25Candidates[0]?.score ?? 0,
      details: {
        k1: cfg.bm25K1,
        b: cfg.bm25B,
        queryTokens: bm25Res.queryTokens,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    diagnostics.stages.bm25Retrieval = {
      status: 'failed',
      latencyMs: Date.now() - bm25Start,
      candidateCount: 0,
      corpusChunksSearched: 0,
      topScore: 0,
      error: msg,
      details: {},
    };
  }

  // Stage 4: Qdrant Vector Retrieval
  let vectorCandidates: VectorCandidate[] = [];
  const vecStart = Date.now();
  const anyDocsHaveVectors = targetDocs.some((d) => d.textIndexed || d.embeddedChunkCount > 0);
  if (!anyDocsHaveVectors) {
    diagnostics.stages.vectorRetrieval = {
      status: 'skipped',
      latencyMs: 0,
      collection: config.qdrantCollection,
      candidateCount: 0,
      topScore: 0,
      error: 'No Qdrant vectors stored yet for selected document(s) (Embeddings Pending — using BM25 retrieval).',
      details: { qdrantUrl: config.qdrantUrl },
    };
  } else if (!queryVector) {
    diagnostics.stages.vectorRetrieval = {
      status: !config.geminiApiKey ? 'skipped' : 'failed',
      latencyMs: 0,
      collection: config.qdrantCollection,
      candidateCount: 0,
      topScore: 0,
      error: !config.geminiApiKey
        ? 'GEMINI_API_KEY missing: vector search skipped (no query embedding).'
        : 'Skipped vector search because query embedding generation failed.',
      details: { qdrantUrl: config.qdrantUrl },
    };
  } else {
    try {
      vectorCandidates = await qdrantStore.searchSimilar(queryVector, {
        docIds: activeDocIds,
        limit: cfg.vectorTopK,
      });
      if (vectorCandidates.length === 0) {
        diagnostics.stages.vectorRetrieval = {
          status: 'skipped',
          latencyMs: Date.now() - vecStart,
          collection: config.qdrantCollection,
          candidateCount: 0,
          topScore: 0,
          error: 'No matching vector points returned in Qdrant for the selected documents.',
          details: { qdrantUrl: config.qdrantUrl, distance: 'Cosine' },
        };
      } else {
        diagnostics.stages.vectorRetrieval = {
          status: 'success',
          latencyMs: Date.now() - vecStart,
          collection: config.qdrantCollection,
          candidateCount: vectorCandidates.length,
          topScore: vectorCandidates[0]?.score ?? 0,
          details: { qdrantUrl: config.qdrantUrl, distance: 'Cosine' },
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      diagnostics.stages.vectorRetrieval = {
        status: 'failed',
        latencyMs: Date.now() - vecStart,
        collection: config.qdrantCollection,
        candidateCount: 0,
        topScore: 0,
        error: msg,
        details: { qdrantUrl: config.qdrantUrl },
      };
    }
  }

  if (
    diagnostics.stages.bm25Retrieval.status === 'failed' &&
    diagnostics.stages.vectorRetrieval.status === 'failed'
  ) {
    throw new Error(
      `Both BM25 and Vector retrieval failed. Vector error: ${diagnostics.stages.vectorRetrieval.error}`
    );
  }

  // Stage 5: Visual Asset, Explicit Page/Figure & Section-Heading Boost
  const visStart = Date.now();
  const activeChunks = storage.getChunks(activeDocIds);
  const directVisualChunks: BM25Candidate[] = [];
  const wantsToc = /\b(table of contents|contents|chapters|outline|syllabus|index)\b/i.test(params.prompt);
  const topicSignals = extractQueryTopicSignals(params.prompt);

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
          score: 1.0 / (i + 1),
          rank: bm25Candidates.length + i + 1,
          matchedTerms: [],
        });
      }
    });
  }

  // Exact Section-Heading & Multi-Term Topic Boost (ensures "1.2 Brief History" or "Newton's law of viscosity" finds real body sections first)
  const boostedChunkScores = new Map<string, number>();
  if (
    topicSignals.sectionRefs.length > 0 ||
    topicSignals.topicPhrase.length >= 6 ||
    topicSignals.topicTerms.length >= 2
  ) {
    const headingHits: Array<{ chunk: DocumentChunk; matchStrength: number }> = [];
    const significantTerms = topicSignals.topicTerms.filter((t) => !['law', 'equation', 'formula'].includes(t));
    for (const c of activeChunks) {
      if (!wantsToc && isTocChunkText(c.text)) continue;
      const lower = c.text.toLowerCase();
      let strength = 0;
      let hasSectionMatch = false;
      for (const sec of topicSignals.sectionRefs) {
        const secEsc = sec.replace(/\./g, '\\.');
        if (new RegExp(`(?:^|\\s)${secEsc}\\s+[A-Za-z]`).test(c.text)) {
          strength += 7;
          hasSectionMatch = true;
        }
      }
      if (topicSignals.topicPhrase.length >= 6 && lower.includes(topicSignals.topicPhrase)) {
        strength += 5;
      }
      let matchedSigCount = 0;
      for (const term of significantTerms) {
        if (lower.includes(term)) {
          matchedSigCount++;
          strength += 2;
        }
      }
      const hasAllSigTerms = significantTerms.length >= 2 && matchedSigCount === significantTerms.length;
      if (hasAllSigTerms) {
        strength += 4;
      }
      if (
        (topicSignals.sectionRefs.length > 0 && hasSectionMatch) ||
        (topicSignals.topicPhrase.length >= 6 && lower.includes(topicSignals.topicPhrase) && c.text.length >= 250) ||
        (hasAllSigTerms && c.text.length >= 250)
      ) {
        headingHits.push({ chunk: c, matchStrength: strength });
      }
    }
    headingHits.sort((a, b) => b.matchStrength - a.matchStrength || a.chunk.chunkIndex - b.chunk.chunkIndex);
    headingHits.slice(0, 6).forEach((hit, i) => {
      boostedChunkScores.set(hit.chunk.id, Math.max(0.02, 0.08 - i * 0.01));
      const existingIdx = bm25Candidates.findIndex((b) => b.chunk.id === hit.chunk.id);
      if (existingIdx === -1 && !directVisualChunks.some((d) => d.chunk.id === hit.chunk.id)) {
        directVisualChunks.push({
          chunk: hit.chunk,
          score: hit.matchStrength * 5,
          rank: i + 1,
          matchedTerms: [],
        });
      }
    });
  }

  const allBm25WithRefs = [...bm25Candidates, ...directVisualChunks];

  // Stage 6: Reciprocal Rank Fusion
  const rrfStart = Date.now();
  const rrfOutcome = fuseWithRRF(allBm25WithRefs, vectorCandidates, {
    rrfK: cfg.rrfK,
    bm25Weight: cfg.bm25Weight,
    vectorWeight: cfg.vectorWeight,
    referencedPages: qu.referencedPages,
    referencedFigures: qu.referencedFigures,
    needsVisualEvidence: qu.needsVisualEvidence,
    boostedChunkScores,
  });

  diagnostics.stages.rrfFusion = {
    status: 'success',
    latencyMs: Date.now() - rrfStart,
    totalBeforeDedup: rrfOutcome.totalBeforeDedup,
    uniqueCandidates: rrfOutcome.fused.length,
    duplicatesRemoved: rrfOutcome.duplicatesRemoved,
    details: { rrfK: cfg.rrfK, bm25Weight: cfg.bm25Weight, vectorWeight: cfg.vectorWeight },
  };

  // Track OCR & Visual candidate counts
  const ocrMatchesCount = rrfOutcome.fused.filter(
    (c) => c.chunk.contentType === 'ocr_text' || Boolean(c.chunk.ocrText)
  ).length;
  diagnostics.stages.ocrRetrieval = {
    status: 'success',
    latencyMs: 0,
    ocrChunksMatched: ocrMatchesCount,
    details: {},
  };

  const visualAssetsMatched = new Set(
    rrfOutcome.fused.filter((c) => c.chunk.imageId).map((c) => c.chunk.imageId!)
  );
  diagnostics.stages.visualRetrieval = {
    status: 'success',
    latencyMs: Date.now() - visStart,
    matchedAssets: visualAssetsMatched.size,
    pageImagesAttached: 0,
    details: { directPageOrFigureMatches: directVisualChunks.length },
  };

  const textChunksCount = rrfOutcome.fused.filter(
    (c) => c.chunk.contentType === 'text' || c.chunk.contentType === 'figure_caption'
  ).length;
  const uniquePagesRetrieved = new Set(rrfOutcome.fused.map((c) => `${c.chunk.docId}:${c.chunk.pageNumber}`));

  diagnostics.counts = {
    retrievedTextChunks: textChunksCount,
    retrievedVisualItems: visualAssetsMatched.size,
    retrievedPages: uniquePagesRetrieved.size,
    retrievedOcrMatches: ocrMatchesCount,
    finalEvidenceItems: 0,
  };

  if (rrfOutcome.fused.length === 0) {
    diagnostics.totalLatencyMs = Date.now() - totalStart;
    return {
      result: {
        answer:
          'The requested information was not found in the selected engineering documents. No matching text, visual diagram descriptions, or OCR passages were retrieved.',
        citations: [],
        keyParameters: [],
        confidenceScore: 0.05,
        informationFound: false,
        suggestedFollowUps: [
          'Verify the target documents are selected in the left sidebar',
          'Try referencing specific technical terms, figure numbers, or page numbers',
        ],
      },
      diagnostics,
      documentsUsed: targetDocs.map((d) => ({ id: d.id, name: d.name })),
    };
  }

  // Exclude Table-of-Contents dot-leader/index chunks completely whenever real explanatory sections exist
  if (!wantsToc && rrfOutcome.fused.length > 1) {
    const nonToc = rrfOutcome.fused.filter((c) => !isTocChunkText(c.chunk.text));
    if (nonToc.length > 0) {
      rrfOutcome.fused = nonToc;
    }
  }

  // Deduplicate heavily overlapping/near-identical text chunks from the same document before reranking
  if (rrfOutcome.fused.length > 1) {
    const deduped: FusedCandidate[] = [];
    for (const cand of rrfOutcome.fused) {
      const candWords = cand.chunk.text
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
      const candSample = candWords.slice(0, 180);
      const isNearDup = deduped.some((kept) => {
        if (kept.chunk.docId !== cand.chunk.docId) return false;
        const keptWords = kept.chunk.text.toLowerCase().replace(/\s+/g, ' ').trim();
        if (candSample.length >= 60 && keptWords.includes(candSample)) return true;
        const keptSample = keptWords.slice(0, 180);
        if (keptSample.length >= 60 && candWords.includes(keptSample)) return true;
        return false;
      });
      if (!isNearDup) {
        deduped.push(cand);
      }
    }
    if (deduped.length > 0) {
      rrfOutcome.fused = deduped;
    }
  }

  // Stage 7: Dedicated Reranking
  let selectedCandidates: FusedCandidate[] = [];
  const rerankStart = Date.now();
  if (!cfg.enableReranker || !config.geminiApiKey) {
    selectedCandidates = rrfOutcome.fused.slice(0, cfg.rerankTopN);
    diagnostics.stages.reranking = {
      status: 'skipped',
      latencyMs: 0,
      method: !cfg.enableReranker ? 'disabled-using-rrf-order' : 'rrf-order-gemini-key-missing',
      inputCandidates: rrfOutcome.fused.length,
      outputCandidates: selectedCandidates.length,
      error: !config.geminiApiKey
        ? 'GEMINI_API_KEY missing: semantic reranking skipped (using RRF/BM25 rank order).'
        : undefined,
      details: {
        reason: !cfg.enableReranker
          ? 'Reranker disabled in retrieval settings'
          : 'GEMINI_API_KEY not configured on server',
      },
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
        status: 'success',
        latencyMs: Date.now() - rerankStart,
        method: 'gemini-semantic-reranker',
        model: rerankRes.modelUsed,
        inputCandidates: Math.min(20, rrfOutcome.fused.length),
        outputCandidates: selectedCandidates.length,
        details: {
          topRerankScore: selectedCandidates[0]?.rerankScore ?? 0,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      selectedCandidates = rrfOutcome.fused.slice(0, cfg.rerankTopN);
      diagnostics.stages.reranking = {
        status: 'failed',
        latencyMs: Date.now() - rerankStart,
        method: 'gemini-semantic-reranker',
        model: config.geminiRerankModel,
        inputCandidates: Math.min(20, rrfOutcome.fused.length),
        outputCandidates: selectedCandidates.length,
        error: `Reranker failed (${msg}); fell back to top RRF candidates.`,
        details: {},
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
    excerpt: c.chunk.text.slice(0, 260) + (c.chunk.text.length > 260 ? '...' : ''),
    bm25Score: c.bm25Score,
    bm25Rank: c.bm25Rank,
    vectorScore: c.vectorScore,
    vectorRank: c.vectorRank,
    rrfScore: c.rrfScore,
    rerankScore: c.rerankScore,
    rerankRationale: c.rerankRationale,
    matchedTerms: c.matchedTerms.map((m) => m.term),
  }));

  // Gather up to 4 unique original PNG images from selected visual candidates (or referenced pages) for Multimodal Vision Generation
  const attachedImages: Array<{
    label: string;
    docId: string;
    docName: string;
    pageNumber: number;
    imageId?: string;
    fileName: string;
    buffer: Buffer;
  }> = [];
  const seenImageKeys = new Set<string>();

  for (const c of selectedCandidates) {
    if (attachedImages.length >= 4) break;
    if (c.chunk.imageId) {
      const asset = storage.getVisualAssetById(c.chunk.imageId);
      if (asset && !seenImageKeys.has(asset.id)) {
        const buf = storage.readAssetBuffer(asset.docId, asset.fileName);
        if (buf) {
          seenImageKeys.add(asset.id);
          attachedImages.push({
            label: `${asset.docName} Page ${asset.pageNumber}${asset.figureNumber ? ` (${asset.figureNumber})` : ''}`,
            docId: asset.docId,
            docName: asset.docName,
            pageNumber: asset.pageNumber,
            imageId: asset.id,
            fileName: asset.fileName,
            buffer: buf,
          });
        }
      }
    }
  }

  // If user asked a visual question and no cropped diagram was attached, attach the page PNG for top candidates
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
          buffer: buf,
        });
      }
    }
  }

  diagnostics.stages.visualRetrieval.pageImagesAttached = attachedImages.length;

  // Build lookup of chunks by (docId -> sorted chunks) so we can expand multi-chunk / multi-page topic continuations cleanly
  const docChunksSorted = new Map<string, DocumentChunk[]>();
  for (const c of activeChunks) {
    const arr = docChunksSorted.get(c.docId) || [];
    arr.push(c);
    docChunksSorted.set(c.docId, arr);
  }
  for (const arr of docChunksSorted.values()) {
    arr.sort((a, b) => a.chunkIndex - b.chunkIndex);
  }

  // Expand each top selected chunk with up to 2 contiguous same-section chunks so multi-paragraph topics spanning page breaks (e.g. Page 65 -> Page 66) are retrieved in full
  const getExpandedSectionText = (chunk: DocumentChunk, maxNextChunks = 2): { text: string; pageEnd: number } => {
    if (chunk.contentType !== 'text') {
      return { text: chunk.text, pageEnd: chunk.pageEnd };
    }
    const list = docChunksSorted.get(chunk.docId);
    if (!list) return { text: chunk.text, pageEnd: chunk.pageEnd };

    const pos = list.findIndex((x) => x.id === chunk.id);
    if (pos === -1) return { text: chunk.text, pageEnd: chunk.pageEnd };

    let combined = stripPdfRunningHeaders(chunk.text).trim();
    let reachedPageEnd = Math.max(chunk.pageNumber, chunk.pageEnd);

    // If the user explicitly queried a section number (e.g. "1.2"), start cleanly at that heading (dropping prior section's tail)
    // and trim any later unrelated section like "1.3 Kinds of Fluids"
    const queriedSection = topicSignals.sectionRefs[0];
    if (queriedSection) {
      const startSecRegex = new RegExp(`(?:^|\\n|\\s)(${queriedSection.replace(/\./g, '\\.')}\\s+[A-Z][A-Za-z])`);
      const startMatch = combined.match(startSecRegex);
      if (startMatch && typeof startMatch.index === 'number' && startMatch.index > 20) {
        combined = combined.slice(startMatch.index).trim();
      }
    }
    const nextSectionBoundaryRegex = queriedSection
      ? new RegExp(
          `(?:\\n|\\r\\n)\\s*(?!${queriedSection.replace(/\./g, '\\.')}\\b)\\d+\\.\\d+(?:\\.\\d+)?\\s+[A-Z][A-Za-z]`
        )
      : null;

    for (let step = 1; step <= maxNextChunks; step++) {
      const nextChunk = list[pos + step];
      if (!nextChunk || nextChunk.contentType !== 'text') break;
      if (nextChunk.pageNumber - reachedPageEnd > 2) break;
      if (!wantsToc && isTocChunkText(nextChunk.text)) break;

      let sliceText = nextChunk.text;
      let hitNextSection = false;
      if (nextSectionBoundaryRegex) {
        const boundaryMatch = sliceText.match(nextSectionBoundaryRegex);
        if (boundaryMatch && typeof boundaryMatch.index === 'number') {
          sliceText = sliceText.slice(0, boundaryMatch.index).trim();
          hitNextSection = true;
        }
      }

      if (sliceText.length >= 40) {
        combined = mergeOverlappingChunkTexts(combined, sliceText);
        reachedPageEnd = Math.max(reachedPageEnd, nextChunk.pageEnd, nextChunk.pageNumber);
      }
      if (hitNextSection) break;
    }

    return { text: combined, pageEnd: reachedPageEnd };
  };

  // Stage 8: Multimodal Answer Generation
  const corpusContext = selectedCandidates
    .map((c, idx) => {
      const expanded = idx < 3 ? getExpandedSectionText(c.chunk, 2) : { text: c.chunk.text, pageEnd: c.chunk.pageEnd };
      const pageLabel =
        expanded.pageEnd > c.chunk.pageNumber
          ? `Pages ${c.chunk.pageNumber}-${expanded.pageEnd}`
          : `Page ${c.chunk.pageNumber}`;
      return `=== EVIDENCE [${idx + 1}] ===
DOC_ID: ${c.chunk.docId}
DOCUMENT: ${c.chunk.docName}
PAGE_NUMBER: ${c.chunk.pageNumber}
PAGE_LABEL: ${pageLabel}
CONTENT_TYPE: ${c.chunk.contentType}
${c.chunk.figureNumber ? `FIGURE_OR_TABLE: ${c.chunk.figureNumber}\n` : ''}${
        c.chunk.imageId ? `IMAGE_ID: ${c.chunk.imageId}\n` : ''
      }CHUNK_ID: ${c.chunk.id}
CONTENT:
${expanded.text}`;
    })
    .join('\n\n');

  const systemInstruction = `You are ApexEng AI, a senior multimodal engineering document intelligence assistant.
Query Mode: ${params.queryMode || 'Comprehensive Answer'}

RESPONSE CLARITY, DEPTH & SEPARATION OF THEORY VS EQUATIONS:
- The user wants TRUE, THOROUGH, DETAILED THEORY retrieved directly from the uploaded PDFs — NOT just brief topic locations, teasers, or Table-of-Contents titles!
- Structure "answer" strictly around **Detailed Theory & Conceptual Explanation** in clean Markdown:
  ## Theory & Direct Answer
  (Provide a comprehensive, well-written, detailed explanation that fully teaches the topic from the retrieved EVIDENCE passages — including historical developments, key contributors/milestones, definitions, physical mechanisms, classifications, assumptions, boundary conditions, and practical significance whenever present in the PDF. Write multiple clear paragraphs for rich topics so nothing important from the evidence is omitted, citing exact pages cleanly like (Page 65) — do NOT wrap citations in literal asterisks like *(Page 65)*.)

  ### Detailed Concepts & Key Principles
  - Thorough, distinct bullet points expanding all important concepts, sub-topics, material/fluid behaviors, engineering rationale, or steps present in the PDF evidence without repeating identical sentences.
- Put ALL formulas/equations in the dedicated structured "equations" array (NOT buried inside theory paragraphs! If the topic is historical/conceptual with no equations in the evidence, return "equations": []):
  - "name": concise equation name or number (e.g., "Fourier's Law of Heat Conduction" or "Equation (1.12)")
  - "formula": clean, readable standalone formula notation (clean up broken PDF glyph spacing into readable math like "q = -k * (dT/dx)" without altering any variables or constants)
  - "meaning": plain-English explanation of what the equation calculates and what each symbol/unit represents
  - "sourcePage": exact "Page N"
- Extract important numerical specs, constants, limits, historical milestones, and key terms into "keyParameters".
- Provide 2-3 useful, domain-specific "suggestedFollowUps".

STRICT GROUNDING & MULTIMODAL RULES:
1. Answer EXCLUSIVELY using the provided text EVIDENCE passages AND any attached diagram/page images. Never fabricate values, standards, dates, names, figure numbers, or citations.
2. When explaining diagrams, flowcharts, circuits, graphs, or tables, describe component relationships, flow directions, inputs/outputs, and readable values clearly, and explicitly distinguish observed PDF evidence from engineering interpretation.
3. If a diagram, label, or axis value is blurry or unreadable, state that limitation explicitly in "visualLimitations" and in the answer—never guess unreadable numbers.
4. If the evidence does NOT contain the requested information, state clearly that it was not found in the uploaded documents, set "informationFound": false, and keep "confidenceScore" <= 0.25.
5. Every citation MUST use a real DOC_ID, DOCUMENT, PAGE_NUMBER, and CHUNK_ID from the provided EVIDENCE.`;

  const promptParts: Array<Record<string, unknown>> = [];
  for (const img of attachedImages) {
    promptParts.push({
      inlineData: {
        mimeType: 'image/png',
        data: img.buffer.toString('base64'),
      },
    });
    promptParts.push({
      text: `[ATTACHED VISUAL IMAGE: ${img.label}]`,
    });
  }
  promptParts.push({
    text: `EVIDENCE PASSAGES:\n${corpusContext}\n\nUSER QUERY:\n${params.prompt}`,
  });

  const genStart = Date.now();
  const preferredGenModel = attachedImages.length > 0 ? config.geminiVisionModel : config.geminiModel;

  const buildGroundedCitationsFromSelected = (): Citation[] =>
    selectedCandidates.map((c) => {
      const asset: VisualAsset | undefined = c.chunk.imageId
        ? storage.getVisualAssetById(c.chunk.imageId)
        : undefined;
      return {
        docId: c.chunk.docId,
        documentName: c.chunk.docName,
        pageNumber: c.chunk.pageNumber,
        sectionOrPage:
          c.chunk.pageEnd > c.chunk.pageNumber
            ? `Pages ${c.chunk.pageNumber}-${c.chunk.pageEnd}`
            : `Page ${c.chunk.pageNumber}`,
        figureNumber: asset?.figureNumber || c.chunk.figureNumber,
        contentType: c.chunk.contentType,
        excerpt: c.chunk.text.slice(0, 320).trim(),
        visualDescription: asset?.visualDescription || c.chunk.visualDescription,
        ocrText: asset?.ocrText || c.chunk.ocrText,
        chunkId: c.chunk.id,
        imageId: asset?.id || c.chunk.imageId,
        imageUrl: asset
          ? `/api/assets/${encodeURIComponent(c.chunk.docId)}/${encodeURIComponent(asset.fileName)}`
          : c.chunk.assetUrl,
        thumbUrl: asset
          ? `/api/assets/${encodeURIComponent(c.chunk.docId)}/${encodeURIComponent(asset.thumbFileName)}`
          : c.chunk.thumbUrl,
        pageThumbUrl: `/api/assets/${encodeURIComponent(c.chunk.docId)}/page-${c.chunk.pageNumber}-thumb.png`,
        bbox: asset?.bbox || c.chunk.bbox,
        relevanceScore: Number(
          (
            (c.rerankScore && c.rerankScore > 0
              ? c.rerankScore
              : c.vectorScore > 0
                ? c.vectorScore
                : c.bm25Score > 0
                  ? c.bm25Score
                  : c.rrfScore) || 0
          ).toFixed(4)
        ),
      };
    });

  const cleanPdfTextForDisplay = (raw: string): string =>
    stripPdfRunningHeaders(raw)
      .replace(/[\u20d0-\u20ff\u2500-\u257f\uf000-\uf8ff]+/g, ' ')
      .replace(/([a-z])-\s+([a-z])/g, '$1$2')
      .replace(/-\s+/g, '')
      .replace(/\.{4,}/g, ' ')
      .replace(/\|/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const buildExtractiveSummaryResponse = (statusNote?: string) => {
    const stopWords = new Set(['what', 'which', 'where', 'when', 'does', 'that', 'this', 'with', 'from', 'have', 'about', 'into', 'explain', 'define', 'describe', 'detailed', 'theory']);
    const queryWords = params.prompt
      .toLowerCase()
      .split(/[^a-z0-9.+-]+/)
      .filter((w) => w.length >= 3 && !stopWords.has(w));

    const isDefinitionQuery = /\b(what is|define|definition|meaning|explain|law|principle|history|theory|overview)\b/i.test(params.prompt);
    const keyParameters: KeyParameter[] = [];
    const equations: ExtractedEquation[] = [];
    const seenParams = new Set<string>();
    const seenEquations = new Set<string>();
    const seenFingerprints = new Set<string>();
    const sections: string[] = [];
    const primaryTheoryParagraphs: string[] = [];
    let primaryPageStart = selectedCandidates[0]?.chunk.pageNumber ?? 1;
    let primaryPageEnd = selectedCandidates[0]?.chunk.pageEnd ?? primaryPageStart;

    for (let idx = 0; idx < Math.min(4, selectedCandidates.length); idx++) {
      const c = selectedCandidates[idx];
      if (!wantsToc && isTocChunkText(c.chunk.text) && selectedCandidates.some((x) => !isTocChunkText(x.chunk.text))) {
        continue;
      }

      // Expand the primary topic chunks so full multi-paragraph sections across page breaks are included
      const expanded = idx === 0 ? getExpandedSectionText(c.chunk, 2) : { text: c.chunk.text, pageEnd: c.chunk.pageEnd };
      const cleanedText = cleanPdfTextForDisplay(expanded.text);

      // Extract distinct formulas/equations cleanly so Theory stays clean & separate
      const rawSentences = cleanedText
        .split(/(?<=[.!?])\s+(?=[A-Z(0-9])/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 20 && (s.match(/[A-Za-z]{2,}/g) || []).length >= 3);

      for (const s of rawSentences) {
        const eqMatch = s.match(/([A-Za-z∆∂∇α-ωΑ-Ω0-9_(),\s/^*+-]{1,75}=(?:[^.]|\.\d){2,90}(?:\(\d+\.\d+\))?)/);
        const eqNumMatch = s.match(/\bEquation\s+\(?(\d+\.\d+)\)?|\((\d+\.\d+)\)/i);
        const eqNum = eqNumMatch?.[1] || eqNumMatch?.[2];
        if (eqMatch && equations.length < 4) {
          const formulaRaw = (eqMatch[1] || '')
            .replace(/^.*?\b(?:obtain|get|that|is|becomes|gives|writes)\s+/i, '')
            .replace(/^\s*(?:where|then|and|or|hence|thus|from|equation\s*\(?\d+\.\d+\)?[:,]?\s*)/i, '')
            .trim();
          const eqKey = eqNum || formulaRaw.slice(0, 32);
          if (formulaRaw.length >= 5 && formulaRaw.length <= 160 && !seenEquations.has(eqKey)) {
            seenEquations.add(eqKey);
            const remainder = s.replace(formulaRaw, '').replace(/\s+/g, ' ').trim();
            equations.push({
              name: eqNum ? `Equation (${eqNum})` : `Formula Reference`,
              formula: formulaRaw,
              meaning: remainder.length >= 8 ? remainder.slice(0, 180) : undefined,
              sourcePage: `Page ${c.chunk.pageNumber}`,
            });
          }
        }
      }

      // Deduplicate repeated/overlapping sentences across chunks
      const nonFormulaSentences: string[] = [];
      for (const s of rawSentences) {
        const fp = s.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 64);
        if (!fp || seenFingerprints.has(fp)) continue;
        const hasFormulaOp = /=/.test(s);
        const nonAlphaRatio = (s.replace(/[A-Za-z0-9\s.,;:()\-'"/?]/g, '').length) / Math.max(1, s.length);
        if (hasFormulaOp && nonAlphaRatio > 0.08) continue;
        seenFingerprints.add(fp);
        nonFormulaSentences.push(s);
      }

      if (idx === 0) {
        primaryPageStart = c.chunk.pageNumber;
        primaryPageEnd = Math.max(c.chunk.pageNumber, expanded.pageEnd);
        // Preserve full, natural reading flow for the primary retrieved section (up to ~1800 chars)
        let acc = '';
        for (const s of nonFormulaSentences) {
          if (acc.length + s.length > 1800) break;
          acc = acc ? `${acc} ${s}` : s;
          if (acc.length >= 550) {
            primaryTheoryParagraphs.push(acc);
            acc = '';
          }
        }
        if (acc) primaryTheoryParagraphs.push(acc);
      } else if (nonFormulaSentences.length > 0) {
        const rankedAdditional = nonFormulaSentences
          .map((s, sIdx) => {
            const low = s.toLowerCase();
            let hits = 0;
            for (const w of queryWords) {
              if (low.includes(w)) hits += 2;
            }
            if (isDefinitionQuery && /\b(is defined|refers to|stating|states that|bears his name|relates|describes|proportional to|progress|developed|contributed|principle)\b/i.test(low)) {
              hits += 2;
            }
            return { s, hits, sIdx };
          })
          .sort((a, b) => b.hits - a.hits || a.sIdx - b.sIdx)
          .slice(0, 4)
          .sort((a, b) => a.sIdx - b.sIdx)
          .map((x) => x.s)
          .join(' ');

        const figTag = c.chunk.figureNumber ? ` · ${c.chunk.figureNumber}` : '';
        const clipped =
          rankedAdditional.length > 700 ? `${rankedAdditional.slice(0, 700).trim()}...` : rankedAdditional;
        if (clipped.length >= 40) {
          sections.push(
            `- **Page ${c.chunk.pageNumber}${figTag} (${c.chunk.docName})**: ${clipped}`
          );
        }
      }

      // Extract equation references or named technical parameters present in the chunk
      const eqMatch = cleanedText.match(/\bEquation\s+\(?(\d+\.\d+)\)?|\((\d+\.\d+)\)/i);
      const eqNum = eqMatch?.[1] || eqMatch?.[2];
      if (eqNum && !seenParams.has(`Eq.${eqNum}`) && keyParameters.length < 4) {
        seenParams.add(`Eq.${eqNum}`);
        keyParameters.push({
          parameter: 'Referenced Equation',
          value: `Equation (${eqNum})`,
          sourcePage: `Page ${c.chunk.pageNumber}`,
        });
      }
      if (idx === 0 && c.matchedTerms.length > 0 && !seenParams.has('matched')) {
        seenParams.add('matched');
        keyParameters.push({
          parameter: 'Key Query Matches',
          value: c.matchedTerms
            .slice(0, 5)
            .map((m) => m.term)
            .join(', '),
          sourcePage: `Page ${c.chunk.pageNumber}`,
        });
      }
    }

    const topPage = primaryPageStart;
    const topPageSpan = primaryPageEnd > primaryPageStart ? `Pages ${primaryPageStart}-${primaryPageEnd}` : `Page ${primaryPageStart}`;
    const topDoc = selectedCandidates[0]?.chunk.docName ?? 'selected PDF';
    const followUps: string[] = [
      `Summarize key equations and assumptions related to ${topPageSpan} of ${topDoc}`,
      `Explain the next section following ${topPageSpan} in ${topDoc}`,
    ];

    const primaryBody =
      primaryTheoryParagraphs.length > 0
        ? `${primaryTheoryParagraphs.join('\n\n')} (${topPageSpan})`
        : `Found **${selectedCandidates.length}** relevant section(s) in **${topDoc}** (${topPageSpan}).`;

    const detailsBlock =
      sections.length > 0
        ? `\n\n### Supporting Details from Additional Pages (${topDoc})\n${sections.join('\n')}`
        : '';

    return {
      answer: `## Theory & Direct Answer\n${primaryBody}${detailsBlock}${
        statusNote ? `\n\n_${statusNote}_` : ''
      }`,
      equations,
      keyParameters,
      followUps,
    };
  };

  if (!config.geminiApiKey) {
    diagnostics.stages.generation = {
      status: 'skipped',
      latencyMs: 0,
      model: 'bm25-extractive-synthesis',
      imagesSentToVision: 0,
      details: { mode: 'local-bm25-extractive' },
    };
    diagnostics.totalLatencyMs = Date.now() - totalStart;
    const groundedCitations = buildGroundedCitationsFromSelected();
    const synth = buildExtractiveSummaryResponse();

    return {
      result: {
        answer: synth.answer,
        equations: synth.equations,
        informationFound: selectedCandidates.length > 0,
        citations: groundedCitations,
        keyParameters: synth.keyParameters,
        confidenceScore: Math.min(0.82, Number((0.45 + selectedCandidates.length * 0.05).toFixed(2))),
        suggestedFollowUps: synth.followUps,
      },
      diagnostics,
      documentsUsed: targetDocs.map((d) => ({ id: d.id, name: d.name })),
    };
  }

  try {
    const genRes = await generateContentWithModelFallback(
      preferredGenModel,
      [{ role: 'user', parts: promptParts }],
      {
        systemInstruction,
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            answer: { type: Type.STRING },
            informationFound: { type: Type.BOOLEAN },
            visualLimitations: { type: Type.STRING },
            equations: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name: { type: Type.STRING },
                  formula: { type: Type.STRING },
                  meaning: { type: Type.STRING },
                  sourcePage: { type: Type.STRING },
                },
                required: ['formula'],
              },
            },
            citations: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  docId: { type: Type.STRING },
                  documentName: { type: Type.STRING },
                  pageNumber: { type: Type.INTEGER },
                  sectionOrPage: { type: Type.STRING },
                  figureNumber: { type: Type.STRING },
                  contentType: { type: Type.STRING },
                  excerpt: { type: Type.STRING },
                  chunkId: { type: Type.STRING },
                },
                required: ['documentName', 'pageNumber', 'sectionOrPage', 'excerpt'],
              },
            },
            keyParameters: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  parameter: { type: Type.STRING },
                  value: { type: Type.STRING },
                  sourcePage: { type: Type.STRING },
                },
                required: ['parameter', 'value'],
              },
            },
            confidenceScore: { type: Type.NUMBER },
            suggestedFollowUps: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          required: [
            'answer',
            'informationFound',
            'citations',
            'keyParameters',
            'confidenceScore',
            'suggestedFollowUps',
          ],
        },
      }
    );

    diagnostics.stages.generation = {
      status: 'success',
      latencyMs: Date.now() - genStart,
      model: genRes.modelUsed,
      imagesSentToVision: attachedImages.length,
      details: {
        evidenceChunksProvided: selectedCandidates.length,
        queryMode: params.queryMode || 'Comprehensive Answer',
      },
    };

    const rawParsed = parseGeminiJsonSafely<Partial<RAGResponse>>(genRes.text);
    const chunkById = new Map(selectedCandidates.map((c) => [c.chunk.id, c]));
    const docByName = new Map(targetDocs.map((d) => [d.name, d]));

    const validCitations: Citation[] = [];
    for (const cite of rawParsed.citations || []) {
      const matchedCandidate = cite.chunkId ? chunkById.get(cite.chunkId) : undefined;
      const matchedDoc =
        (cite.docId && targetDocs.find((d) => d.id === cite.docId)) ||
        (matchedCandidate && targetDocs.find((d) => d.id === matchedCandidate.chunk.docId)) ||
        docByName.get(cite.documentName);

      if (!matchedDoc && !matchedCandidate) continue;

      const docId = matchedDoc?.id || matchedCandidate!.chunk.docId;
      const pageNumber =
        matchedCandidate?.chunk.pageNumber ??
        (typeof cite.pageNumber === 'number' && cite.pageNumber > 0 ? cite.pageNumber : 1);

      const asset: VisualAsset | undefined = matchedCandidate?.chunk.imageId
        ? storage.getVisualAssetById(matchedCandidate.chunk.imageId)
        : undefined;

      const contentType: ContentType =
        matchedCandidate?.chunk.contentType ||
        (cite.contentType as ContentType) ||
        'text';

      const bbox: NormalizedBoundingBox | undefined =
        asset?.bbox || matchedCandidate?.chunk.bbox;

      validCitations.push({
        docId,
        documentName: matchedDoc?.name || matchedCandidate?.chunk.docName || cite.documentName,
        pageNumber,
        sectionOrPage: cite.sectionOrPage || `Page ${pageNumber}`,
        figureNumber: asset?.figureNumber || matchedCandidate?.chunk.figureNumber || cite.figureNumber,
        contentType,
        excerpt: cite.excerpt || matchedCandidate?.chunk.text.slice(0, 220) || '',
        visualDescription: asset?.visualDescription || matchedCandidate?.chunk.visualDescription,
        ocrText: asset?.ocrText || matchedCandidate?.chunk.ocrText,
        chunkId: matchedCandidate?.chunk.id || cite.chunkId,
        imageId: asset?.id || matchedCandidate?.chunk.imageId,
        imageUrl: asset
          ? `/api/assets/${encodeURIComponent(docId)}/${encodeURIComponent(asset.fileName)}`
          : matchedCandidate?.chunk.assetUrl,
        thumbUrl: asset
          ? `/api/assets/${encodeURIComponent(docId)}/${encodeURIComponent(asset.thumbFileName)}`
          : matchedCandidate?.chunk.thumbUrl,
        pageThumbUrl: `/api/assets/${encodeURIComponent(docId)}/page-${pageNumber}-thumb.png`,
        bbox,
        relevanceScore:
          matchedCandidate?.rerankScore ??
          matchedCandidate?.vectorScore ??
          matchedCandidate?.rrfScore,
      });
    }

    const rawConf = typeof rawParsed.confidenceScore === 'number' ? rawParsed.confidenceScore : 0.5;
    const clampedConf = Math.max(0, Math.min(1, rawConf));

    diagnostics.totalLatencyMs = Date.now() - totalStart;

    const pendingVisualNote =
      qu.needsVisualEvidence && docsWithPendingVisuals.length > 0
        ? `Visual/diagram indexing is still underway in the background for: ${docsWithPendingVisuals
            .map((d) => d.name)
            .join(', ')}. This answer uses currently available text and completed visual chunks.`
        : undefined;

    const combinedLimitations =
      [pendingVisualNote, rawParsed.visualLimitations].filter(Boolean).join(' ') || undefined;

    return {
      result: {
        answer: rawParsed.answer || 'No answer generated.',
        equations: Array.isArray(rawParsed.equations)
          ? rawParsed.equations.filter((eq) => eq && typeof eq.formula === 'string' && eq.formula.trim())
          : [],
        informationFound: Boolean(rawParsed.informationFound),
        visualLimitations: combinedLimitations,
        citations: validCitations,
        keyParameters: Array.isArray(rawParsed.keyParameters) ? rawParsed.keyParameters : [],
        confidenceScore: Number(clampedConf.toFixed(2)),
        suggestedFollowUps: Array.isArray(rawParsed.suggestedFollowUps)
          ? rawParsed.suggestedFollowUps.slice(0, 4)
          : [],
      },
      diagnostics,
      documentsUsed: targetDocs.map((d) => ({ id: d.id, name: d.name })),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    diagnostics.stages.generation = {
      status: 'failed',
      latencyMs: Date.now() - genStart,
      model: preferredGenModel,
      imagesSentToVision: attachedImages.length,
      error: msg,
      details: {},
    };
    diagnostics.totalLatencyMs = Date.now() - totalStart;
    if (selectedCandidates.length > 0) {
      const groundedCitations = buildGroundedCitationsFromSelected();
      const synth = buildExtractiveSummaryResponse();
      return {
        result: {
          answer: synth.answer,
          equations: synth.equations,
          informationFound: true,
          citations: groundedCitations,
          keyParameters: synth.keyParameters,
          confidenceScore: Math.min(0.8, Number((0.45 + selectedCandidates.length * 0.05).toFixed(2))),
          suggestedFollowUps: synth.followUps,
        },
        diagnostics,
        documentsUsed: targetDocs.map((d) => ({ id: d.id, name: d.name })),
      };
    }
    throw new Error(`Answer generation failed: ${msg}`);
  }
}
