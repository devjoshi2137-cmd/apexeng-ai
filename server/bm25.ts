import fs from 'fs';
import path from 'path';
import { config } from './config.js';
import { storage } from './storage.js';
import type { BM25Candidate, BM25MatchTerm, DocumentChunk } from './types.js';

// Common English function words excluded from BM25 scoring.
// Engineering units & short technical abbreviations (mm, kg, mpa, kpa, bar, psi, hz, kv, ac, dc, id, od, ph) are intentionally preserved.
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'by', 'can', 'could',
  'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'he', 'her', 'here',
  'hers', 'him', 'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'may',
  'might', 'must', 'my', 'no', 'not', 'of', 'on', 'or', 'our', 'ours', 'shall',
  'she', 'should', 'so', 'some', 'such', 'than', 'that', 'the', 'their', 'theirs',
  'them', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to', 'too',
  'under', 'until', 'up', 'very', 'was', 'we', 'were', 'what', 'when', 'where',
  'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'would', 'you', 'your',
]);

/**
 * Engineering-aware tokenizer:
 * - Normalizes Unicode NFKC and lowercases text
 * - Preserves decimals (12.5), material grades (ss-316l, 6061-t6, a36), standards (iso-9001)
 * - Emits sub-tokens for hyphenated codes and attached numeric units (e.g. 350mpa -> 350mpa, 350, mpa)
 */
export function tokenizeEngineeringText(text: string): string[] {
  if (!text) return [];
  const normalized = text.normalize('NFKC').toLowerCase();
  const rawTokens = normalized.match(/[a-z0-9]+(?:[._/-][a-z0-9]+)*/g);
  if (!rawTokens) return [];

  const tokens: string[] = [];
  for (const raw of rawTokens) {
    // Strip leading/trailing punctuation artifacts
    const cleaned = raw.replace(/^[._/-]+|[._/-]+$/g, '');
    if (!cleaned || STOP_WORDS.has(cleaned)) continue;

    tokens.push(cleaned);

    // Split hyphen/underscore/slash compound identifiers (e.g., 6061-t6, astm-a36, ss/316l)
    if (/[_/-]/.test(cleaned)) {
      const parts = cleaned.split(/[_/-]+/).filter(Boolean);
      if (parts.length > 1) {
        for (const p of parts) {
          if (p && !STOP_WORDS.has(p)) {
            tokens.push(p);
          }
        }
      }
    }

    // Separate attached numeric values and units (e.g., 350mpa -> 350, mpa; 12.5mm -> 12.5, mm)
    const numUnitMatch = cleaned.match(/^(\d+(?:\.\d+)?)([a-z]{1,8})$/);
    if (numUnitMatch) {
      tokens.push(numUnitMatch[1]);
      if (!STOP_WORDS.has(numUnitMatch[2])) {
        tokens.push(numUnitMatch[2]);
      }
    }
  }

  return tokens;
}

interface PersistedBM25State {
  version: number;
  totalDocs: number;
  avgdl: number;
  docLengths: Record<string, number>;
  docChunkMeta: Record<string, { docId: string }>;
  df: Record<string, number>;
  postings: Record<string, Array<[string, number]>>; // term -> [[chunkId, tf], ...]
}

const INDEX_VERSION = 1;

class BM25IndexManager {
  private totalDocs = 0;
  private avgdl = 0;
  private docLengths = new Map<string, number>();
  private docChunkMeta = new Map<string, { docId: string }>();
  private df = new Map<string, number>();
  private postings = new Map<string, Map<string, number>>();
  private initialized = false;

  private getIndexFilePath(): string {
    return path.join(storage.getMetadataDir(), 'bm25-index.json');
  }

  init() {
    if (this.initialized) return;
    storage.init();
    const indexPath = this.getIndexFilePath();

    if (fs.existsSync(indexPath)) {
      try {
        const raw = fs.readFileSync(indexPath, 'utf-8');
        const state = JSON.parse(raw) as PersistedBM25State;
        if (state && state.version === INDEX_VERSION) {
          this.totalDocs = state.totalDocs || 0;
          this.avgdl = state.avgdl || 0;
          this.docLengths = new Map(Object.entries(state.docLengths || {}));
          this.docChunkMeta = new Map(Object.entries(state.docChunkMeta || {}));
          this.df = new Map(Object.entries(state.df || {}));
          this.postings = new Map();
          for (const [term, entries] of Object.entries(state.postings || {})) {
            this.postings.set(term, new Map(entries));
          }

          // Verify consistency with chunks on disk
          const diskChunks = storage.getChunks();
          if (diskChunks.length === this.totalDocs) {
            this.initialized = true;
            console.log(`[BM25] Loaded persisted index (${this.totalDocs} chunks, ${this.df.size} unique terms)`);
            return;
          }
        }
      } catch (err) {
        console.warn('[BM25] Corrupted index file, rebuilding from chunks:', err);
      }
    }

    this.rebuildFromStorage();
    this.initialized = true;
  }

  rebuildFromStorage() {
    const allChunks = storage.getChunks();
    this.totalDocs = 0;
    this.avgdl = 0;
    this.docLengths.clear();
    this.docChunkMeta.clear();
    this.df.clear();
    this.postings.clear();

    this.addChunksInternal(allChunks);
    this.persist();
    console.log(`[BM25] Rebuilt index from storage (${this.totalDocs} chunks, ${this.df.size} unique terms)`);
  }

  private addChunksInternal(chunks: DocumentChunk[]) {
    for (const chunk of chunks) {
      if (this.docLengths.has(chunk.id)) continue;
      const tokens = tokenizeEngineeringText(chunk.text);
      const docLen = tokens.length;
      this.docLengths.set(chunk.id, docLen);
      this.docChunkMeta.set(chunk.id, { docId: chunk.docId });
      this.totalDocs += 1;

      const tfMap = new Map<string, number>();
      for (const token of tokens) {
        tfMap.set(token, (tfMap.get(token) || 0) + 1);
      }

      for (const [term, tf] of tfMap.entries()) {
        this.df.set(term, (this.df.get(term) || 0) + 1);
        let termPostings = this.postings.get(term);
        if (!termPostings) {
          termPostings = new Map<string, number>();
          this.postings.set(term, termPostings);
        }
        termPostings.set(chunk.id, tf);
      }
    }

    this.recomputeAvgdl();
  }

  private recomputeAvgdl() {
    if (this.totalDocs === 0) {
      this.avgdl = 0;
      return;
    }
    let sum = 0;
    for (const len of this.docLengths.values()) {
      sum += len;
    }
    this.avgdl = sum / this.totalDocs;
  }

  private persist() {
    const indexPath = this.getIndexFilePath();
    const postingsObj: Record<string, Array<[string, number]>> = {};
    for (const [term, map] of this.postings.entries()) {
      postingsObj[term] = Array.from(map.entries());
    }
    const state: PersistedBM25State = {
      version: INDEX_VERSION,
      totalDocs: this.totalDocs,
      avgdl: this.avgdl,
      docLengths: Object.fromEntries(this.docLengths.entries()),
      docChunkMeta: Object.fromEntries(this.docChunkMeta.entries()),
      df: Object.fromEntries(this.df.entries()),
      postings: postingsObj,
    };

    const tmp = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf-8');
    fs.renameSync(tmp, indexPath);
  }

  indexDocumentChunks(docId: string, chunks: DocumentChunk[]) {
    this.init();
    this.removeDocumentInternal(docId);
    this.addChunksInternal(chunks);
    this.persist();
  }

  private removeDocumentInternal(docId: string) {
    const chunkIdsToRemove: string[] = [];
    for (const [chunkId, meta] of this.docChunkMeta.entries()) {
      if (meta.docId === docId) {
        chunkIdsToRemove.push(chunkId);
      }
    }
    if (chunkIdsToRemove.length === 0) return;

    const removeSet = new Set(chunkIdsToRemove);
    for (const chunkId of chunkIdsToRemove) {
      this.docLengths.delete(chunkId);
      this.docChunkMeta.delete(chunkId);
      this.totalDocs = Math.max(0, this.totalDocs - 1);
    }

    for (const [term, termPostings] of this.postings.entries()) {
      let deletedCount = 0;
      for (const cid of removeSet) {
        if (termPostings.delete(cid)) {
          deletedCount += 1;
        }
      }
      if (deletedCount > 0) {
        if (termPostings.size === 0) {
          this.postings.delete(term);
          this.df.delete(term);
        } else {
          this.df.set(term, termPostings.size);
        }
      }
    }

    this.recomputeAvgdl();
  }

  removeDocument(docId: string) {
    this.init();
    this.removeDocumentInternal(docId);
    this.persist();
  }

  getStats() {
    this.init();
    return {
      totalChunks: this.totalDocs,
      uniqueTerms: this.df.size,
      avgChunkTokens: Number(this.avgdl.toFixed(2)),
      defaultK1: config.bm25K1,
      defaultB: config.bm25B,
    };
  }

  /**
   * Executes Okapi BM25 search with Lucene non-negative IDF:
   * idf(t) = ln(1 + (N - df(t) + 0.5) / (df(t) + 0.5))
   * score(Q, d) = sum_{t in Q} idf(t) * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * dl / avgdl))
   */
  search(
    query: string,
    options: {
      docIds?: string[];
      topK?: number;
      k1?: number;
      b?: number;
    } = {}
  ): {
    candidates: BM25Candidate[];
    queryTokens: string[];
    corpusChunksSearched: number;
  } {
    this.init();

    const k1 = options.k1 ?? config.bm25K1;
    const b = options.b ?? config.bm25B;
    const topK = options.topK ?? config.bm25TopK;
    const allowedDocIds = options.docIds && options.docIds.length > 0 ? new Set(options.docIds) : null;

    const queryTokens = tokenizeEngineeringText(query);
    if (queryTokens.length === 0 || this.totalDocs === 0 || this.avgdl === 0) {
      return { candidates: [], queryTokens, corpusChunksSearched: 0 };
    }

    // Deduplicate query terms while preserving query term multiplicity weight if repeated
    const queryTermCounts = new Map<string, number>();
    for (const qt of queryTokens) {
      queryTermCounts.set(qt, (queryTermCounts.get(qt) || 0) + 1);
    }

    const chunkScores = new Map<string, { score: number; matchedTerms: BM25MatchTerm[] }>();
    const N = this.totalDocs;

    for (const [term, qtf] of queryTermCounts.entries()) {
      const termPostings = this.postings.get(term);
      if (!termPostings || termPostings.size === 0) continue;

      const df = this.df.get(term) || termPostings.size;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));

      for (const [chunkId, tf] of termPostings.entries()) {
        const meta = this.docChunkMeta.get(chunkId);
        if (!meta) continue;
        if (allowedDocIds && !allowedDocIds.has(meta.docId)) continue;

        const dl = this.docLengths.get(chunkId) || this.avgdl;
        const numerator = tf * (k1 + 1);
        const denominator = tf + k1 * (1 - b + b * (dl / this.avgdl));
        const contribution = idf * (numerator / denominator) * (1 + Math.log1p(qtf - 1));

        let entry = chunkScores.get(chunkId);
        if (!entry) {
          entry = { score: 0, matchedTerms: [] };
          chunkScores.set(chunkId, entry);
        }
        entry.score += contribution;
        entry.matchedTerms.push({
          term,
          tf,
          idf: Number(idf.toFixed(4)),
          contribution: Number(contribution.toFixed(4)),
        });
      }
    }

    let corpusChunksSearched = 0;
    if (allowedDocIds) {
      for (const meta of this.docChunkMeta.values()) {
        if (allowedDocIds.has(meta.docId)) corpusChunksSearched += 1;
      }
    } else {
      corpusChunksSearched = this.totalDocs;
    }

    const ranked = Array.from(chunkScores.entries())
      .filter(([, data]) => data.score > 0)
      .sort((a, bSort) => bSort[1].score - a[1].score)
      .slice(0, topK);

    const candidates: BM25Candidate[] = [];
    for (let i = 0; i < ranked.length; i++) {
      const [chunkId, data] = ranked[i];
      const chunk = storage.getChunkById(chunkId);
      if (!chunk) continue;
      candidates.push({
        chunk,
        score: Number(data.score.toFixed(6)),
        rank: i + 1,
        matchedTerms: data.matchedTerms.sort((x, y) => y.contribution - x.contribution),
      });
    }

    return {
      candidates,
      queryTokens: Array.from(queryTermCounts.keys()),
      corpusChunksSearched,
    };
  }
}

export const bm25Index = new BM25IndexManager();
