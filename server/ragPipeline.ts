import crypto from 'crypto';
import { Type } from '@google/genai';
import { bm25Index } from './bm25.js';
import { classifyChunkRole, isCommercialOrTransactionalText, isTocLikeText } from './chunker.js';
import { config } from './config.js';
import { generateQueryEmbedding, getGeminiClient } from './embeddings.js';
import { PINECONE_INFERENCE_EMBED_MODEL, pineconeStore } from './pinecone.js';
import { selectActiveVectorStore } from './vectorStore.js';
import { storage } from './storage.js';
import { isSpreadsheetFilenameOrMime } from './spreadsheetExtractor.js';
import { runGoogleWebResearch } from './webSearch.js';
import type {
  BM25Candidate,
  ChunkRole,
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
  StageStatus,
  VectorCandidate,
  VisualAsset,
} from './types.js';

export interface ConversationTurn {
  role: 'user' | 'assistant';
  text: string;
}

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
    enableWebSearch:
      typeof overrides?.enableWebSearch === 'boolean'
        ? overrides.enableWebSearch
        : config.enableWebSearch,
    bm25K1: clampFloat(overrides?.bm25K1, 0.2, 3.0, config.bm25K1),
    bm25B: clampFloat(overrides?.bm25B, 0.0, 1.0, config.bm25B),
  };
}

function analyzeQueryIntent(
  query: string,
  conversationHistory?: ConversationTurn[]
): {
  intent: QueryIntent;
  referencedPages: number[];
  referencedFigures: string[];
  needsVisualEvidence: boolean;
  technicalSubject: string;
  expandedQuery: string;
  queryType: string;
  usedConversationContext: boolean;
  wantsToc: boolean;
  wantsFrontMatter: boolean;
  wantsIndex: boolean;
  wantsEquations: boolean;
} {
  const pageMatches = Array.from(query.matchAll(/\b(?:page|pg\.?|p\.|sheet|tab)\s*(\d+)\b/gi))
    .map((m) => parseInt(m[1], 10))
    .filter((n) => Number.isFinite(n) && n > 0);

  const figMatches = Array.from(
    query.matchAll(/\b(?:figure|fig\.?|table|diagram|chart|graph|plate)\s*(\d+(?:\.\d+)*|[A-Z]\.\d+)\b/gi)
  ).map((m) => m[1]);

  const lower = query.toLowerCase();
  const asksGraph = /\b(graph|chart|plot|curve|axis|axes|trend|slope)\b/i.test(lower);
  const asksTable = /\b(table|tabular|row|column|schedule|matrix|excel|spreadsheet|sheet|workbook|line items?|e-?way\s*bill|ewb|invoice|purchase\s*order|p\.?\s*o\.?|receipt|memo|bill\s+of\s+exchange|gstin|hsn)\b/i.test(
    lower
  );
  const asksVisual =
    /\b(diagram|figure|fig\.?|image|illustration|drawing|schematic|circuit|flowchart|block diagram|architecture|visual|shown|arrows?|flow path|components? in|wiring|pinout|pins?|terminal|node|loop|bypass|valve|pump|resistor|capacitor|inductor|diode|transistor|mosfet|op-amp|relay|breaker|bus|topology|p&id|trace|connects|connected)\b/i.test(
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

  const wantsToc = /\b(table of contents|contents list|chapter list|chapters|outline|syllabus)\b/i.test(lower);
  const wantsFrontMatter = /\b(copyright|publisher|author|isbn|edition|preface|permission|license)\b/i.test(lower);
  const wantsIndex = /\b(subject index|author index|index page)\b/i.test(lower);
  const wantsEquations = /\b(equation|equations|formula|formulas|law|derive|derivation|calculate|relation)\b/i.test(
    lower
  );

  let queryType = 'general';
  if (wantsEquations) queryType = 'equations';
  else if (/\b(difference|compare|versus|vs\.?|contrast)\b/i.test(lower)) queryType = 'comparison';
  else if (/\b(assumption|assumptions|derive|derivation|proof|why)\b/i.test(lower)) queryType = 'derivation';
  else if (/\b(what is|define|definition|explain|meaning|overview|concept)\b/i.test(lower)) queryType = 'definition';
  else if (needsVisualEvidence) queryType = 'visual';

  // Detect follow-up pronoun questions and pull technical terms from the previous turn
  let usedConversationContext = false;
  let followUpContext = '';
  const looksLikeFollowUp =
    /\b(it|its|that|this|these|those|above|previous|same|they|their|such)\b/i.test(lower) ||
    query.trim().split(/\s+/).length <= 3;
  if (conversationHistory && conversationHistory.length > 0 && looksLikeFollowUp) {
    const recentUsers = conversationHistory
      .filter((t) => t.role === 'user' && t.text.trim())
      .slice(-2)
      .map((t) => t.text.trim());
    if (recentUsers.length > 0 && !recentUsers.some((u) => u.toLowerCase() === lower.trim())) {
      followUpContext = recentUsers.join(' ');
      usedConversationContext = true;
    }
  }

  // Build technical subject & domain-grounded retrieval expansion (without altering original prompt for generation)
  const expansions: string[] = [];
  let technicalSubject = query.trim();

  if (/\bheat\s+transfer\b/i.test(lower)) {
    technicalSubject = 'Heat Transfer';
    if (query.trim().split(/\s+/).length <= 4) {
      expansions.push('definition thermal energy temperature difference conduction convection radiation modes rate');
    }
  }
  if (/\bfourier\b/i.test(lower)) {
    technicalSubject = "Fourier's Law of Heat Conduction";
    expansions.push('fourier law thermal conductivity heat flux temperature gradient scalar form q = -k dT/dx');
  }
  if (/\bconduction\b/i.test(lower) && /\bconvection\b/i.test(lower) && /\bradiation\b/i.test(lower)) {
    technicalSubject = 'Modes of Heat Transfer (Conduction, Convection & Radiation)';
    expansions.push('modes of heat transfer solid fluid medium electromagnetic newton law stefan-boltzmann');
  }
  if (/\bheat\s+(?:conduction\s+)?equation\b/i.test(lower)) {
    technicalSubject = 'Heat Conduction Equation & Assumptions';
    expansions.push('heat conduction equation assumptions isotropic constant thermal conductivity differential Fourier first law');
  }
  if (/\b(?:steady|unsteady|transient)\b/i.test(lower)) {
    technicalSubject = 'Steady-State vs. Transient (Unsteady) Heat Transfer';
    expansions.push('steady state unsteady transient time-dependent variation thermal storage temperature distribution');
  }
  if (/\b(?:thermal\s+resistance|electrical\s+analogy)\b/i.test(lower)) {
    technicalSubject = 'Thermal Resistance & Electrical Analogy';
    expansions.push('thermal resistance electrical analogy Ohm law current potential network series parallel L/(kA) 1/(hA)');
  }
  if (wantsEquations && /\bheat\s+transfer\b/i.test(lower)) {
    expansions.push('Fourier law Newton cooling Stefan-Boltzmann heat flux thermal conductivity heat transfer coefficient');
  }
  if (/\b(?:e-?way\s*bill|ewb|invoice|purchase\s*order|receipt|memo|bill\s+of\s+exchange|excel|spreadsheet)\b/i.test(lower)) {
    if (/\be-?way\s*bill|ewb\b/i.test(lower)) {
      technicalSubject = 'E-Way Bill & GST Transport Record';
      expansions.push('ewb no valid upto gstin transporter vehicle distance hsn taxable value cgst sgst igst');
    } else if (/\bbill\s+of\s+exchange\b/i.test(lower)) {
      technicalSubject = 'Bill of Exchange / Negotiable Draft';
      expansions.push('drawer drawee acceptor payee tenor usance maturity due date amount principal stamp');
    } else if (/\bpurchase\s*order|\bpo\b/i.test(lower)) {
      technicalSubject = 'Purchase Order (PO)';
      expansions.push('po number vendor supplier buyer ship to quantity unit rate total delivery terms');
    } else if (/\binvoice\b/i.test(lower)) {
      technicalSubject = 'Tax / Commercial Invoice';
      expansions.push('invoice no date buyer seller gstin hsn sac qty rate subtotal cgst sgst igst grand total');
    } else if (/\breceipt\b/i.test(lower)) {
      technicalSubject = 'Payment Receipt';
      expansions.push('receipt no date received from payment mode utr transaction id amount paid balance');
    } else if (/\bmemo\b/i.test(lower)) {
      technicalSubject = 'Credit / Debit / Office Memo';
      expansions.push('memo no credit debit original invoice reference reason adjustment amount');
    }
  }

  const expandedParts = [query.trim()];
  if (followUpContext) expandedParts.push(followUpContext);
  if (expansions.length > 0) expandedParts.push(expansions.join(' '));
  const expandedQuery = expandedParts.join(' ').trim();

  return {
    intent,
    referencedPages: Array.from(new Set(pageMatches)),
    referencedFigures: Array.from(new Set(figMatches)),
    needsVisualEvidence,
    technicalSubject,
    expandedQuery,
    queryType,
    usedConversationContext,
    wantsToc,
    wantsFrontMatter,
    wantsIndex,
    wantsEquations,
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
  'questions',
  'answer',
  'answers',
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
  'against',
  'across',
  'according',
  'following',
  'given',
  'pdf',
  'pdfs',
  'document',
  'documents',
  'topic',
  'topics',
  'compare',
  'comparison',
  'contrast',
  'versus',
  'reconcile',
  'reconciliation',
  'discrepancy',
  'discrepancies',
  'difference',
  'differences',
  'calculate',
  'calculation',
  'calculations',
  'compute',
  'determine',
  'verify',
  'verification',
  'check',
  'extract',
  'show',
  'list',
  'find',
  'analyze',
  'analysis',
  'relationship',
  'relationships',
  'breakdown',
  'remaining',
  'payable',
  'something',
  'everything',
  'related',
  'including',
  'components',
  'parameters',
  'specifications',
  'information',
  'values',
  'totals',
]);

function matchesTermWithStem(haystackLower: string, term: string): boolean {
  if (!term) return true;
  if (haystackLower.includes(term)) return true;
  if (term.length >= 5) {
    const stem = term.replace(/(?:ies|es|ed|ing|s)$/i, '');
    if (stem.length >= 4 && haystackLower.includes(stem)) return true;
  }
  return false;
}

function extractComplexSubQueries(query: string): string[] {
  const parts = query
    .split(/[,;?]|\b(?:and also|and check|and explain|and compare|and verify|versus|vs\.?|compared to)\b|\s+\band\b\s+(?=[A-Za-z0-9])/i)
    .map((s) => s.trim())
    .filter((s) => {
      if (s.length < 8) return false;
      const meaningful = s
        .toLowerCase()
        .split(/[^a-z0-9-]+/)
        .filter((w) => w.length >= 3 && !GENERIC_QUERY_WORDS.has(w));
      return meaningful.length >= 2;
    });
  return Array.from(new Set(parts)).slice(0, 4);
}

function isComplexMultiPartQuery(query: string, docCount: number): boolean {
  const trimmed = query.trim();
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  const subQueries = extractComplexSubQueries(trimmed);
  const hasAnalyticalIntent =
    /\b(compare|reconcile|discrepancy|difference|calculate|compute|derive|verify|cross[- ]?check|relationship|between|across|balance|remaining)\b/i.test(
      trimmed
    );
  return docCount > 1 || subQueries.length >= 2 || wordCount >= 11 || (hasAnalyticalIntent && wordCount >= 6);
}

const isTocChunkText = isTocLikeText;

function classifyCandidateRole(
  chunk: DocumentChunk,
  options: { wantsToc: boolean; wantsFrontMatter: boolean; wantsIndex: boolean; shortDocIds?: Set<string> }
): { role: ChunkRole; excluded: boolean } {
  const bypassStaleFrontMatter =
    chunk.chunkRole === 'front_matter' &&
    (options.shortDocIds?.has(chunk.docId) || isCommercialOrTransactionalText(chunk.text));
  const role = classifyChunkRole(chunk.text, chunk.pageNumber, bypassStaleFrontMatter ? undefined : chunk.chunkRole);
  const excluded =
    (role === 'toc' && !options.wantsToc) ||
    (role === 'front_matter' && !options.wantsFrontMatter) ||
    (role === 'index' && !options.wantsIndex);
  return { role, excluded };
}

function computeCalibratedConfidence(params: {
  query: string;
  selectedCandidates: FusedCandidate[];
  citationsCount: number;
  usedVectorSearch: boolean;
  usedReranker: boolean;
  geminiGenerationSucceeded: boolean;
  informationFound: boolean;
  hasBodyEvidence: boolean;
}): {
  score: number;
  breakdown: {
    lexicalMatch: number;
    vectorScore: number;
    rerankQuality: number;
    evidenceCoverage: number;
    fallbackPenalty: number;
  };
} {
  if (!params.informationFound || params.selectedCandidates.length === 0) {
    return {
      score: 0.12,
      breakdown: {
        lexicalMatch: 0,
        vectorScore: 0,
        rerankQuality: 0,
        evidenceCoverage: 0,
        fallbackPenalty: 0.2,
      },
    };
  }

  const framingAndPrepositionWords = new Set([
    'against', 'between', 'within', 'without', 'through', 'across', 'under', 'above', 'below', 'before', 'after', 'during',
    'check', 'verify', 'audit', 'compare', 'derive', 'calculate', 'compute', 'extract', 'explain', 'summarize', 'review',
    'margin', 'safe', 'safety', 'limit', 'limits', 'maximum', 'minimum', 'allowable', 'permissible', 'compliant', 'compliance',
    'formula', 'formulas', 'equation', 'equations', 'diagram', 'diagrams', 'schematic', 'table', 'tables', 'values', 'value',
    'rating', 'ratings', 'standard', 'standards', 'status', 'overall', 'packet', 'spec', 'specs',
  ]);
  const rawSigTerms = extractQueryTopicSignals(params.query).topicTerms;
  const filteredSigTerms = rawSigTerms.filter((t) => !framingAndPrepositionWords.has(t));
  const sigTerms = filteredSigTerms.length > 0 ? filteredSigTerms : rawSigTerms;
  const combinedBodyText = params.selectedCandidates
    .slice(0, 10)
    .map((c) => `${c.chunk.docName} ${c.chunk.sectionTitle || ''} ${c.chunk.text}`.toLowerCase())
    .join(' ');

  let termHits = 0;
  for (const t of sigTerms) {
    if (matchesTermWithStem(combinedBodyText, t)) termHits++;
  }
  const termCoverageRatio = sigTerms.length > 0 ? termHits / sigTerms.length : 0.78;
  const lexicalMatch = Number((termCoverageRatio * 0.34).toFixed(3));

  const topVector = Math.max(0, ...params.selectedCandidates.map((c) => c.vectorScore || 0));
  const vectorScore = params.usedVectorSearch ? Number((Math.min(1, topVector) * 0.24).toFixed(3)) : 0;

  const rerankScores = params.selectedCandidates
    .slice(0, 5)
    .map((c) => c.rerankScore ?? 0)
    .filter((s) => s > 0);
  const avgRerank =
    rerankScores.length > 0 ? rerankScores.reduce((a, b) => a + b, 0) / rerankScores.length : 0;
  const rerankQuality = params.usedReranker ? Number((avgRerank * 0.28).toFixed(3)) : 0;

  const distinctPages = new Set(params.selectedCandidates.map((c) => `${c.chunk.docId}:${c.chunk.pageNumber}`)).size;
  const citationFactor = Math.min(1, Math.max(params.citationsCount, 1) / 3);
  const pageAgreementFactor = Math.min(1, distinctPages / 3);
  const evidenceCoverage = Number(((0.6 * citationFactor + 0.4 * pageAgreementFactor) * 0.18).toFixed(3));

  // Grounded verification bonus when citations + synthesis confirm facts directly from selected body evidence
  const verificationStrength =
    params.geminiGenerationSucceeded && params.informationFound && params.citationsCount >= 1 && termCoverageRatio >= 0.5
      ? Number((Math.min(0.22, 0.10 + Math.min(4, params.citationsCount) * 0.03)).toFixed(3))
      : 0;

  let fallbackPenalty = 0;
  if (!params.usedVectorSearch) fallbackPenalty += 0.06;
  if (!params.geminiGenerationSucceeded) fallbackPenalty += 0.08;
  if (!params.hasBodyEvidence) fallbackPenalty += 0.45;
  fallbackPenalty = Number(fallbackPenalty.toFixed(3));

  const genericMeta = new Set([
    'section',
    'chapter',
    'table',
    'figure',
    'value',
    'values',
    'point',
    'points',
    'number',
    'according',
    'invoice',
    'invoices',
    'diagram',
    'diagrams',
    'excel',
    'sheet',
    'sheets',
    'total',
    'totals',
    'amount',
    'amounts',
  ]);
  const rareAnchorTerms = sigTerms.filter((t) => t.length >= 6 && !genericMeta.has(t));
  let rareMissedCount = 0;
  for (const rt of rareAnchorTerms) {
    if (!matchesTermWithStem(combinedBodyText, rt)) rareMissedCount++;
  }
  const hasMissingKeySubject =
    rareAnchorTerms.length >= 2 && rareMissedCount / rareAnchorTerms.length >= 0.65;

  // If reranker used fast deterministic scoring or only BM25 ran, award strength when body coverage is strong
  const bm25RankStrength =
    !params.usedReranker && termCoverageRatio >= 0.5 && !hasMissingKeySubject
      ? Math.min(0.28, (params.selectedCandidates[0]?.bm25Score ?? 0) > 1.0 ? 0.26 : 0.18)
      : 0;

  let raw =
    lexicalMatch +
    vectorScore +
    rerankQuality +
    evidenceCoverage +
    verificationStrength +
    bm25RankStrength -
    fallbackPenalty;
  if (!params.hasBodyEvidence || termCoverageRatio < 0.4 || hasMissingKeySubject) {
    raw = Math.min(raw, hasMissingKeySubject || termCoverageRatio < 0.3 ? 0.24 : 0.34);
  }
  const score = Number(Math.max(0.05, Math.min(0.97, raw)).toFixed(2));
  return {
    score,
    breakdown: {
      lexicalMatch,
      vectorScore,
      rerankQuality,
      evidenceCoverage,
      fallbackPenalty,
    },
  };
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
      try {
        return JSON.parse(stripped.slice(firstBrace, lastBrace + 1)) as T;
      } catch {
        // Attempt clean closure of truncated JSON (e.g., if maxOutputTokens cut off inside a trailing field)
      }
    }
    if (firstBrace !== -1) {
      const candidate = stripped.slice(firstBrace).replace(/\\+$/, '');
      const stack: string[] = [];
      let inStr = false;
      let escaped = false;
      for (let i = 0; i < candidate.length; i++) {
        const ch = candidate[i];
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
        } else if (ch === '{') {
          stack.push('}');
        } else if (ch === '[') {
          stack.push(']');
        } else if ((ch === '}' || ch === ']') && stack.length > 0 && stack[stack.length - 1] === ch) {
          stack.pop();
        }
      }
      let repaired = candidate;
      if (inStr) repaired += '"';
      repaired = repaired.replace(/,\s*$/, '');
      repaired += stack.reverse().join('');
      try {
        return JSON.parse(repaired) as T;
      } catch {
        // fall through
      }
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

let cachedWorkingGenModel: string | null = null;
const deadOrQuotaZeroModels = new Set<string>();
const throttledModelUntil = new Map<string, number>();

function isDiscontinuedOrUnusableModel(model: string): boolean {
  return (
    deadOrQuotaZeroModels.has(model) ||
    /^gemini-(?:2\.0|2\.5)-/i.test(model) ||
    /^gemini-3-flash$/i.test(model) ||
    /^gemini-omni-/i.test(model)
  );
}

async function generateContentWithModelFallback(
  preferredModel: string,
  contents: unknown,
  generationConfig: Record<string, unknown>,
  timeoutOverrideMs?: number
): Promise<{ text: string; modelUsed: string }> {
  const ai = getGeminiClient();
  const activeDefaults = [
    'gemini-3.5-flash-lite',
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash',
  ];
  const rawList = [
    ...(cachedWorkingGenModel && !isDiscontinuedOrUnusableModel(cachedWorkingGenModel)
      ? [cachedWorkingGenModel]
      : []),
    ...(isDiscontinuedOrUnusableModel(preferredModel) ? [] : [preferredModel]),
    ...config.geminiFallbackModels,
    ...activeDefaults,
  ];
  const now = Date.now();
  const uniqueHealthy = Array.from(new Set(rawList.filter((m) => m && !isDiscontinuedOrUnusableModel(m))));
  // Sort temporarily cooled-down models behind immediately ready models instead of skipping all models
  const nonThrottled = uniqueHealthy.filter((m) => (throttledModelUntil.get(m) || 0) <= now);
  const throttled = uniqueHealthy.filter((m) => (throttledModelUntil.get(m) || 0) > now);
  let orderedCandidates = [...nonThrottled, ...throttled].slice(0, 5);

  let lastErr: unknown;
  let errorsByModel: string[] = [];
  const totalBudgetMs = Math.max(25000, Math.min(48000, (timeoutOverrideMs ?? config.geminiTimeoutMs) * 2.2));
  const loopStartedAt = Date.now();

  for (let pass = 0; pass < 2; pass++) {
    errorsByModel = [];
    for (const model of orderedCandidates) {
      if (Date.now() - loopStartedAt >= totalBudgetMs) break;
      const effectiveConfig: Record<string, unknown> = { ...generationConfig };
      try {
        const remainingBudget = Math.max(6000, totalBudgetMs - (Date.now() - loopStartedAt));
        const timeoutMs = Math.min(timeoutOverrideMs ?? config.geminiTimeoutMs, 15000, remainingBudget);
        const response = await Promise.race([
          ai.models.generateContent({
            model,
            contents: contents as never,
            config: effectiveConfig,
          }),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error(`Gemini generateContent timed out after ${timeoutMs}ms`)),
              timeoutMs
            )
          ),
        ]);
        const rawOutText = (response.text || '').trim();
        if (!rawOutText) {
          throw new Error(`Gemini model "${model}" returned an empty response body.`);
        }
        throttledModelUntil.delete(model);
        cachedWorkingGenModel = model;
        return { text: rawOutText, modelUsed: model };
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (/404|not found|no longer available/i.test(msg) || (/429|RESOURCE_EXHAUSTED|quota/i.test(msg) && /omni|limit:\s*0/i.test(msg))) {
          deadOrQuotaZeroModels.add(model);
        } else if (/503|504|DEADLINE_EXCEEDED|UNAVAILABLE|timed out/i.test(msg)) {
          throttledModelUntil.set(model, Date.now() + 45000);
        }
        errorsByModel.push(`${model}: ${msg.slice(0, 140)}`);

        // Some models reject `systemInstruction`, `responseMimeType`, `thinkingConfig`, or strict schemas (`400 INVALID_ARGUMENT`);
        // retry immediately on the same model without those unsupported parameters.
        if (
          (/developer instruction is not enabled/i.test(msg) && effectiveConfig?.systemInstruction) ||
          (/json mode is not enabled|response_mime_type|response_schema/i.test(msg) &&
            (effectiveConfig?.responseMimeType || effectiveConfig?.responseSchema)) ||
          (/400|INVALID_ARGUMENT|thinking/i.test(msg) &&
            (effectiveConfig?.thinkingConfig || effectiveConfig?.responseSchema || effectiveConfig?.systemInstruction))
        ) {
          try {
            const strippedConfig = { ...effectiveConfig };
            let foldedContents = contents;
            delete strippedConfig.thinkingConfig;
            if (strippedConfig.systemInstruction && /developer instruction|400|INVALID_ARGUMENT/i.test(msg)) {
              const sysText = String(strippedConfig.systemInstruction);
              delete strippedConfig.systemInstruction;
              foldedContents = Array.isArray(contents)
                ? [{ role: 'user', parts: [{ text: `INSTRUCTIONS:\n${sysText}\n\n` }, ...((contents[0]?.parts as Array<Record<string, unknown>>) || [])] }]
                : `INSTRUCTIONS:\n${sysText}\n\n${String(contents)}`;
            }
            if (/json mode|response_mime_type|response_schema|400|INVALID_ARGUMENT/i.test(msg)) {
              delete strippedConfig.responseMimeType;
              delete strippedConfig.responseSchema;
              if (typeof foldedContents === 'string') {
                foldedContents = `${foldedContents}\n\nRespond ONLY with valid JSON (no markdown fences or commentary).`;
              }
            }
            const timeoutMs = timeoutOverrideMs ?? config.geminiTimeoutMs;
            const retryResp = await Promise.race([
              ai.models.generateContent({
                model,
                contents: foldedContents as never,
                config: strippedConfig,
              }),
              new Promise<never>((_, reject) =>
                setTimeout(
                  () => reject(new Error(`Gemini adapted call timed out after ${timeoutMs}ms`)),
                  timeoutMs
                )
              ),
            ]);
            cachedWorkingGenModel = model;
            return { text: retryResp.text || '', modelUsed: model };
          } catch (innerErr) {
            const innerMsg = innerErr instanceof Error ? innerErr.message : String(innerErr);
            errorsByModel.push(`${model}(adapted): ${innerMsg.slice(0, 150)}`);
          }
        }

        const canFallback =
          /400|INVALID_ARGUMENT|404|not found|unsupported|does not exist|invalid model|429|RESOURCE_EXHAUSTED|503|504|DEADLINE_EXCEEDED|timed out|quota|developer instruction|json mode is not enabled|thinking/i.test(
            msg
          );
        if (!canFallback) {
          throw err;
        }
        console.warn(`[Gemini] Model "${model}" unavailable/throttled, trying next fallback:`, msg);
      }
    }

    // If candidates failed with 404 or all throttled cleanly within budget, discover stable non-omni Flash models via models.list()
    if (pass === 0 && Date.now() - loopStartedAt < totalBudgetMs - 8000 && /404|not found/i.test(errorsByModel.join(' '))) {
      try {
        const pager = await ai.models.list({ config: { pageSize: 50 } });
        const discovered: string[] = [];
        for await (const m of pager) {
          const shortName = String(m.name || '').replace(/^models\//, '');
          const actions = Array.isArray(m.supportedActions) ? m.supportedActions : [];
          if (
            shortName &&
            /gemini/i.test(shortName) &&
            /flash/i.test(shortName) &&
            !/omni|image|tts|robotics|audio|live|computer|custom|native|lite-preview|exp/i.test(shortName) &&
            !isDiscontinuedOrUnusableModel(shortName) &&
            (actions.length === 0 || actions.includes('generateContent')) &&
            !orderedCandidates.includes(shortName)
          ) {
            discovered.push(shortName);
          }
        }
        if (discovered.length > 0) {
          const rankScore = (m: string) =>
            m === 'gemini-3.5-flash-lite'
              ? 100
              : m === 'gemini-flash-latest'
                ? 95
                : m === 'gemini-flash-lite-latest'
                  ? 90
                  : m === 'gemini-3.5-flash'
                    ? 85
                    : m.includes('3.1-flash')
                      ? 80
                      : 50;
          discovered.sort((a, b) => rankScore(b) - rankScore(a) || b.localeCompare(a));
          orderedCandidates = [...discovered.slice(0, 4), ...orderedCandidates].slice(0, 5);
          continue;
        }
      } catch (listErr) {
        console.warn('[Gemini] Dynamic model discovery failed:', listErr);
      }
    }

    const combinedErrText = errorsByModel.join(' | ');
    if (pass === 0 && Date.now() - loopStartedAt < totalBudgetMs - 6000 && /429|RESOURCE_EXHAUSTED|503|504/i.test(combinedErrText)) {
      const retryMatch = combinedErrText.match(/retry in\s*([\d.]+)s/i);
      const waitMs = retryMatch
        ? Math.min(3000, Math.max(800, Math.ceil(parseFloat(retryMatch[1]) * 1000)))
        : 1500;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }
    break;
  }

  const detailedMsg = errorsByModel.length > 0 ? errorsByModel.join(' || ') : lastErr instanceof Error ? lastErr.message : String(lastErr);
  console.warn('[Gemini Fallback Exhausted]', detailedMsg);
  throw new Error('Gemini models are temporarily busy or rate-limited.');
}

async function rerankCandidatesWithGemini(
  query: string,
  candidates: FusedCandidate[],
  topN: number
): Promise<{
  reranked: FusedCandidate[];
  modelUsed: string;
}> {
  const pool = candidates.slice(0, Math.min(12, Math.max(topN + 2, 7)));
  if (pool.length <= 1) {
    return { reranked: pool, modelUsed: config.geminiRerankModel };
  }

  const passagePayload = pool
    .map(
      (c, i) =>
        `[${i}] id="${c.chunk.id}" doc="${c.chunk.docName}" pg=${c.chunk.pageNumber}${
          c.chunk.figureNumber ? ` fig="${c.chunk.figureNumber}"` : ''
        }\n${c.chunk.text.slice(0, 500).replace(/\s+/g, ' ')}`
    )
    .join('\n\n');

  const prompt = `Score each passage 0.00-1.00 for relevance to: "${query}"
Penalize TOC/index listings; favor direct explanations, figures, and equations.

${passagePayload}

Return JSON {"rankings":[{"chunkId":"...","relevanceScore":0.9}]}.`;

  const preferredRerankModel =
    config.geminiRerankModel === config.geminiModel && config.geminiFallbackModels[0]
      ? config.geminiFallbackModels[0]
      : config.geminiRerankModel;

  const { text, modelUsed } = await generateContentWithModelFallback(
    preferredRerankModel,
    prompt,
    {
      temperature: 0,
      maxOutputTokens: 320,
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
              },
              required: ['chunkId', 'relevanceScore'],
            },
          },
        },
        required: ['rankings'],
      },
    },
    7_000
  );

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
  conversationHistory?: ConversationTurn[];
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

  // Stage 1: Query Understanding & Expansion + Focus Mode Alignment
  const quStart = Date.now();
  const qu = analyzeQueryIntent(params.prompt, params.conversationHistory);
  const rawFocusMode = (params.queryMode || 'Comprehensive Answer').trim();
  type FocusModeKey =
    | 'comprehensive'
    | 'diagram_visual'
    | 'table_value'
    | 'safety_compliance'
    | 'formula_calculation';
  const focusModeKey: FocusModeKey = /diagram|visual/i.test(rawFocusMode)
    ? 'diagram_visual'
    : /table|value/i.test(rawFocusMode)
      ? 'table_value'
      : /safety|compliance/i.test(rawFocusMode)
        ? 'safety_compliance'
        : /formula|calculation/i.test(rawFocusMode)
          ? 'formula_calculation'
          : 'comprehensive';
  const normalizedFocusLabel =
    focusModeKey === 'diagram_visual'
      ? 'Diagram & Visual Analysis'
      : focusModeKey === 'table_value'
        ? 'Table & Value Extraction'
        : focusModeKey === 'safety_compliance'
          ? 'Safety & Compliance Check'
          : focusModeKey === 'formula_calculation'
            ? 'Formula & Calculation Check'
            : 'Comprehensive Answer';

  const hasImageTargetDoc = targetDocs.some(
    (d) =>
      d.mimeType?.startsWith('image/') ||
      /\.(png|jpe?g|webp|bmp|gif)$/i.test(d.storedFileName || d.name)
  );
  const hasSpreadsheetTargetDoc = targetDocs.some(
    (d) => d.fileKind === 'spreadsheet' || isSpreadsheetFilenameOrMime(d.storedFileName || d.name, d.mimeType)
  );
  const hasYoutubeTargetDoc = targetDocs.some(
    (d) => d.fileKind === 'youtube' || d.mimeType === 'application/vnd.apexeng.youtube+json' || Boolean(d.youtubeVideoId)
  );
  const hasCommercialDocType = targetDocs.some((d) =>
    ['eway_bill', 'invoice', 'purchase_order', 'receipt', 'memo', 'bill_of_exchange', 'spreadsheet_ledger'].includes(
      d.documentCategoryType || ''
    )
  );
  let isCommercialDomain =
    hasSpreadsheetTargetDoc ||
    hasCommercialDocType ||
    /\b(e-?way\s*bill|ewb|invoice|purchase\s*order|receipt|credit\s*memo|debit\s*memo|bill\s+of\s+exchange|gstin|hsn|drawer|drawee|payee|excel|spreadsheet)\b/i.test(
      params.prompt
    );
  if (hasImageTargetDoc || focusModeKey === 'diagram_visual') {
    qu.needsVisualEvidence = true;
    if (qu.intent === 'text') qu.intent = 'multimodal';
  }
  if (focusModeKey === 'formula_calculation') {
    qu.wantsEquations = true;
  }
  if ((hasSpreadsheetTargetDoc || hasYoutubeTargetDoc) && !hasImageTargetDoc && focusModeKey !== 'diagram_visual') {
    qu.needsVisualEvidence = false;
  }
  const isComplexQuery =
    isComplexMultiPartQuery(params.prompt, targetDocs.length) ||
    (hasSpreadsheetTargetDoc && targetDocs.some((d) => (d.sheetCount || d.pageCount || 1) > 1));
  const effectiveTopN = isComplexQuery
    ? Math.max(cfg.rerankTopN, Math.min(12, Math.max(8, targetDocs.length * 3 + 4)))
    : cfg.rerankTopN;
  const quLatency = Date.now() - quStart;

  const extractionStatus: StageStatus =
    targetDocs.length === 0 ? 'skipped' : targetDocs.every((d) => d.pageCount > 0) ? 'success' : 'failed';
  const chunkingStatus: StageStatus =
    targetDocs.length === 0 ? 'skipped' : targetDocs.some((d) => d.chunkCount > 0) ? 'success' : 'failed';
  const embeddingStatus: StageStatus =
    targetDocs.length === 0
      ? 'skipped'
      : targetDocs.some((d) => d.embeddedChunkCount > 0)
        ? 'success'
        : 'skipped';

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
    pipelineSummary: {
      extractionStatus,
      chunkingStatus,
      embeddingStatus,
      retrievalMode: 'bm25_fallback',
    },
    stages: {
      queryUnderstanding: {
        status: 'success',
        latencyMs: quLatency,
        intent: qu.intent,
        referencedPages: qu.referencedPages,
        referencedFigures: qu.referencedFigures,
        needsVisualEvidence: qu.needsVisualEvidence,
        technicalSubject: qu.technicalSubject,
        expandedQuery: qu.expandedQuery,
        queryType: qu.queryType,
        usedConversationContext: qu.usedConversationContext,
        details: {
          wantsEquations: qu.wantsEquations,
          wantsToc: qu.wantsToc,
          wantsFrontMatter: qu.wantsFrontMatter,
        },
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
        provider: config.pineconeApiKey ? 'pinecone' : 'qdrant',
        collection: config.pineconeApiKey ? config.pineconeIndexName : config.qdrantCollection,
        candidateCount: 0,
        topScore: 0,
        details: {
          provider: config.pineconeApiKey ? 'pinecone' : 'qdrant',
        },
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
        fallbackUsed: false,
        details: {},
      },
      citationVerification: {
        status: 'skipped',
        latencyMs: 0,
        verifiedCount: 0,
        rejectedCount: 0,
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

  // Run Stage 2 (model-matched Query Embedding in parallel!), Stage 3 (BM25), and Vector Store Selection in PARALLEL!
  const vectorDocs = targetDocs.filter((d) => d.textIndexed || d.embeddedChunkCount > 0);
  const anyDocsHaveVectors = vectorDocs.length > 0;
  const llamaDocs = vectorDocs.filter((d) => d.embeddingModel === PINECONE_INFERENCE_EMBED_MODEL);
  const geminiDocs = vectorDocs.filter((d) => d.embeddingModel !== PINECONE_INFERENCE_EMBED_MODEL);

  let geminiQueryVector: number[] | null = null;
  let llamaQueryVector: number[] | null = null;
  let geminiEmbedErr: string | undefined;
  let llamaEmbedErr: string | undefined;
  let bm25Candidates: BM25Candidate[] = [];
  const parallelPrepStart = Date.now();

  const embedGeminiTask =
    geminiDocs.length > 0 && config.geminiApiKey
      ? generateQueryEmbedding(qu.expandedQuery)
          .then((emb) => {
            geminiQueryVector = emb.vector;
          })
          .catch((err) => {
            geminiEmbedErr = err instanceof Error ? err.message : String(err);
          })
      : Promise.resolve();

  const embedLlamaTask =
    llamaDocs.length > 0 && config.pineconeApiKey
      ? pineconeStore
          .embedQueryWithInference(qu.expandedQuery)
          .then((emb) => {
            llamaQueryVector = emb.vector;
          })
          .catch((err) => {
            llamaEmbedErr = err instanceof Error ? err.message : String(err);
          })
      : Promise.resolve();

  const bm25Task = Promise.resolve().then(() => {
    const bm25Start = Date.now();
    try {
      const topKTarget = Math.min(60, Math.max(cfg.bm25TopK * 2, 36));
      const bm25Res = bm25Index.search(qu.expandedQuery, {
        docIds: activeDocIds,
        topK: topKTarget,
        k1: cfg.bm25K1,
        b: cfg.bm25B,
      });

      const focusHintQuery =
        focusModeKey === 'diagram_visual'
          ? `${params.prompt} diagram figure schematic illustration chart`
          : focusModeKey === 'table_value'
            ? `${params.prompt} table values specification rating tolerance`
            : focusModeKey === 'safety_compliance'
              ? `${params.prompt} safety limit allowable factor standard code warning`
              : focusModeKey === 'formula_calculation'
                ? `${params.prompt} equation formula derive calculate unit`
                : null;
      const subQueries = extractComplexSubQueries(params.prompt);
      const effectiveSubQueries = focusHintQuery ? [...subQueries, focusHintQuery] : subQueries;
      if (effectiveSubQueries.length >= 2 || Boolean(focusHintQuery) || targetDocs.length > 1) {
        const mergedMap = new Map<string, BM25Candidate>();
        const subHitsCount = new Map<string, number>();

        for (const c of bm25Res.candidates) {
          mergedMap.set(c.chunk.id, c);
          subHitsCount.set(c.chunk.id, 1);
        }

        for (const sub of effectiveSubQueries) {
          const subRes = bm25Index.search(sub, {
            docIds: activeDocIds,
            topK: Math.min(20, Math.max(10, Math.ceil(topKTarget / 2))),
            k1: cfg.bm25K1,
            b: cfg.bm25B,
          });
          for (const sc of subRes.candidates) {
            const count = (subHitsCount.get(sc.chunk.id) || 0) + 1;
            subHitsCount.set(sc.chunk.id, count);
            const prev = mergedMap.get(sc.chunk.id);
            const bonusScore = sc.score + (count > 1 ? 1.1 : 0);
            if (!prev || bonusScore > prev.score) {
              mergedMap.set(sc.chunk.id, { ...sc, score: Number(bonusScore.toFixed(4)) });
            }
          }
        }

        bm25Candidates = Array.from(mergedMap.values())
          .sort((a, b) => b.score - a.score)
          .slice(0, topKTarget)
          .map((c, idx) => ({ ...c, rank: idx + 1 }));
      } else {
        bm25Candidates = bm25Res.candidates;
      }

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
          subQueriesExecuted: subQueries.length,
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
  });

  const vectorSelectTask = selectActiveVectorStore();
  const [, , , vectorSelection] = await Promise.all([
    embedGeminiTask,
    embedLlamaTask,
    bm25Task,
    vectorSelectTask,
  ]);

  const queryEmbedLatency = Date.now() - parallelPrepStart;
  const activeQueryModels = [
    ...(llamaQueryVector ? [PINECONE_INFERENCE_EMBED_MODEL] : []),
    ...(geminiQueryVector ? [config.geminiEmbeddingModel] : []),
  ];
  if (!anyDocsHaveVectors) {
    diagnostics.stages.queryEmbedding = {
      status: 'skipped',
      latencyMs: 0,
      model: config.geminiEmbeddingModel,
      dimensions: config.geminiEmbeddingDim,
      embeddingMode: 'gemini-text-over-grounded-visual-descriptions',
      error: 'Skipped query embedding because selected document(s) have no vector records yet (BM25 ready).',
      details: {},
    };
  } else if (activeQueryModels.length > 0) {
    diagnostics.stages.queryEmbedding = {
      status: 'success',
      latencyMs: queryEmbedLatency,
      model: activeQueryModels.join(' + '),
      dimensions: config.geminiEmbeddingDim,
      embeddingMode:
        activeQueryModels.includes(PINECONE_INFERENCE_EMBED_MODEL) && !geminiQueryVector
          ? 'pinecone-inference-768d'
          : 'gemini-text-over-grounded-visual-descriptions',
      details: { taskType: 'RETRIEVAL_QUERY' },
    };
  } else {
    diagnostics.stages.queryEmbedding = {
      status: !config.geminiApiKey && llamaDocs.length === 0 ? 'skipped' : 'failed',
      latencyMs: queryEmbedLatency,
      model: llamaDocs.length > 0 ? PINECONE_INFERENCE_EMBED_MODEL : config.geminiEmbeddingModel,
      dimensions: config.geminiEmbeddingDim,
      embeddingMode: 'gemini-text-over-grounded-visual-descriptions',
      error:
        llamaEmbedErr ||
        geminiEmbedErr ||
        'GEMINI_API_KEY is not configured — query embedding skipped (running BM25 lexical search).',
      details: {},
    };
  }

  // Stage 4: Vector Retrieval (Pinecone or Qdrant via unified router, model-aligned per document)
  let vectorCandidates: VectorCandidate[] = [];
  const vecStart = Date.now();
  const targetLabel =
    vectorSelection.provider === 'pinecone'
      ? `Pinecone index "${vectorSelection.status.indexOrCollection}"`
      : vectorSelection.provider === 'qdrant'
        ? `Qdrant collection "${vectorSelection.status.indexOrCollection}"`
        : 'vector database';

  if (!vectorSelection.store) {
    diagnostics.stages.vectorRetrieval = {
      status: anyDocsHaveVectors ? 'failed' : 'skipped',
      latencyMs: Date.now() - vecStart,
      provider: 'none',
      collection: vectorSelection.status.indexOrCollection,
      candidateCount: 0,
      topScore: 0,
      error: vectorSelection.status.error || 'Vector database offline (using BM25 lexical retrieval).',
      details: {
        provider: 'none',
        configuredProvider: vectorSelection.status.configuredProvider,
        pineconeConnected: vectorSelection.status.pinecone.connected,
        qdrantConnected: vectorSelection.status.qdrant.connected,
      },
    };
  } else if (!anyDocsHaveVectors) {
    diagnostics.stages.vectorRetrieval = {
      status: 'skipped',
      latencyMs: Date.now() - vecStart,
      provider: vectorSelection.provider,
      collection: vectorSelection.status.indexOrCollection,
      candidateCount: 0,
      topScore: 0,
      error: `No vectors stored yet in ${targetLabel} for selected document(s) (using BM25 retrieval).`,
      details: {
        provider: vectorSelection.provider,
        distance: vectorSelection.status.distance || 'cosine',
      },
    };
  } else if (!geminiQueryVector && !llamaQueryVector) {
    diagnostics.stages.vectorRetrieval = {
      status: !config.geminiApiKey && llamaDocs.length === 0 ? 'skipped' : 'failed',
      latencyMs: Date.now() - vecStart,
      provider: vectorSelection.provider,
      collection: vectorSelection.status.indexOrCollection,
      candidateCount: 0,
      topScore: 0,
      error: !config.geminiApiKey && llamaDocs.length === 0
        ? 'GEMINI_API_KEY missing: vector search skipped (no query embedding).'
        : 'Skipped vector search because query embedding generation failed.',
      details: {
        provider: vectorSelection.provider,
      },
    };
  } else {
    try {
      const searchTasks: Array<Promise<VectorCandidate[]>> = [];
      if (llamaQueryVector && llamaDocs.length > 0 && vectorSelection.provider === 'pinecone') {
        searchTasks.push(
          vectorSelection.store.searchSimilar(llamaQueryVector, {
            docIds: llamaDocs.map((d) => d.id),
            limit: cfg.vectorTopK,
            queryText: qu.expandedQuery,
          })
        );
      }
      if (geminiQueryVector && geminiDocs.length > 0) {
        searchTasks.push(
          vectorSelection.store.searchSimilar(geminiQueryVector, {
            docIds: geminiDocs.map((d) => d.id),
            limit: cfg.vectorTopK,
            queryText: qu.expandedQuery,
          })
        );
      }
      const perModelHits = await Promise.all(searchTasks);
      const mergedMap = new Map<string, VectorCandidate>();
      for (const list of perModelHits) {
        for (const hit of list) {
          const prev = mergedMap.get(hit.chunkId);
          if (!prev || hit.score > prev.score) {
            mergedMap.set(hit.chunkId, hit);
          }
        }
      }
      vectorCandidates = Array.from(mergedMap.values())
        .sort((a, b) => b.score - a.score)
        .slice(0, cfg.vectorTopK)
        .map((c, idx) => ({ ...c, rank: idx + 1 }));
      if (vectorCandidates.length === 0) {
        diagnostics.stages.vectorRetrieval = {
          status: 'skipped',
          latencyMs: Date.now() - vecStart,
          provider: vectorSelection.provider,
          collection: vectorSelection.status.indexOrCollection,
          candidateCount: 0,
          topScore: 0,
          error: `No matching vector records returned in ${targetLabel} for the selected documents.`,
          details: {
            provider: vectorSelection.provider,
            distance: vectorSelection.status.distance || 'cosine',
            dimensions: vectorSelection.status.vectorDimensions ?? config.geminiEmbeddingDim,
          },
        };
      } else {
        diagnostics.stages.vectorRetrieval = {
          status: 'success',
          latencyMs: Date.now() - vecStart,
          provider: vectorSelection.provider,
          collection: vectorSelection.status.indexOrCollection,
          candidateCount: vectorCandidates.length,
          topScore: vectorCandidates[0]?.score ?? 0,
          details: {
            provider: vectorSelection.provider,
            distance: vectorSelection.status.distance || 'cosine',
            dimensions: vectorSelection.status.vectorDimensions ?? config.geminiEmbeddingDim,
          },
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      diagnostics.stages.vectorRetrieval = {
        status: 'failed',
        latencyMs: Date.now() - vecStart,
        provider: vectorSelection.provider,
        collection: vectorSelection.status.indexOrCollection,
        candidateCount: 0,
        topScore: 0,
        error: msg,
        details: {
          provider: vectorSelection.provider,
        },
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

  // Stage 5: Visual Asset, Explicit Page/Figure & Body Section-Heading Boost
  const visStart = Date.now();
  const activeChunks = storage.getChunks(activeDocIds);
  const directVisualChunks: BM25Candidate[] = [];
  const wantsToc = qu.wantsToc;
  const topicSignals = extractQueryTopicSignals(qu.expandedQuery);
  const originalTopicSignals = extractQueryTopicSignals(params.prompt);

  if (qu.referencedPages.length > 0 || qu.referencedFigures.length > 0) {
    const refPagesSet = new Set(qu.referencedPages);
    const refFigsLower = qu.referencedFigures.map((f) => f.toLowerCase());
    const matched = activeChunks.filter((c) => {
      if (refPagesSet.has(c.pageNumber)) return true;
      if (c.figureNumber) {
        const fn = c.figureNumber.toLowerCase();
        if (refFigsLower.some((rf) => fn.includes(rf))) return true;
      }
      if (refFigsLower.length > 0 && c.text.length < 4500) {
        const lowText = c.text.toLowerCase();
        if (refFigsLower.some((rf) => lowText.includes(rf))) return true;
      }
      return false;
    });
    matched.slice(0, 8).forEach((chunk, i) => {
      if (!bm25Candidates.some((b) => b.chunk.id === chunk.id)) {
        directVisualChunks.push({
          chunk,
          score: 2.0 / (i + 1),
          rank: bm25Candidates.length + i + 1,
          matchedTerms: [],
        });
      }
    });
  }

  // Section-Heading, Equation & Multi-Term Topic Boost on BODY chunks ONLY (excludes Title/Copyright/Preface/TOC/Index!)
  const isHomeworkOrReferencesChunk = (text: string): boolean => {
    if (!text) return false;
    const citationRefs = (text.match(/\[\d+\.\d+\]/g) || []).length;
    if (citationRefs >= 4) return true;
    const problemNumbers = (
      text.match(/(?:^|\n)\s*\d+\.\d+\s+(?:Solve|Calculate|Find|Determine|Consider|Show\s+that|Verify|Estimate|Compute|Repeat|Rework|A\s+\w+)/gm) ||
      []
    ).length;
    if (problemNumbers >= 2) return true;
    if (/^\s*(?:Problems|References)\s*$/im.test(text) && (citationRefs >= 2 || problemNumbers >= 1)) return true;
    return false;
  };
  const boostedChunkScores = new Map<string, number>();
  const shortDocIds = new Set(
    targetDocs.filter((d) => (d.pageCount || 0) > 0 && d.pageCount <= 25).map((d) => d.id)
  );
  const roleOptions = {
    wantsToc: qu.wantsToc,
    wantsFrontMatter: qu.wantsFrontMatter,
    wantsIndex: qu.wantsIndex,
    shortDocIds,
  };
  const wantsProblemsOrRefs = /\b(problem|homework|exercise|reference|bibliography|citation)\b/i.test(params.prompt);
  if (
    originalTopicSignals.sectionRefs.length > 0 ||
    originalTopicSignals.topicPhrase.length >= 4 ||
    topicSignals.topicTerms.length >= 1
  ) {
    const headingHits: Array<{ chunk: DocumentChunk; matchStrength: number }> = [];
    const primaryTerms = originalTopicSignals.topicTerms.filter(
      (t) => !['law', 'equation', 'equations', 'formula', 'difference', 'between', 'behind', 'find', 'relevant'].includes(t)
    );
    const probeTerms = primaryTerms.length > 0 ? primaryTerms : originalTopicSignals.topicTerms;

    const sectionRefMatchers = originalTopicSignals.sectionRefs.map((sec) => ({
      sec,
      regex: new RegExp(`(?:^|\\s)${sec.replace(/\./g, '\\.')}\\s+[A-Za-z]`),
    }));
    const topicPhraseRegex =
      originalTopicSignals.topicPhrase.length >= 5
        ? new RegExp(
            `(?:^|\\n)\\s*(?:\\d+(?:\\.\\d+)*\\s+)?${originalTopicSignals.topicPhrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
            'i'
          )
        : null;
    const queryWantsModes =
      (params.prompt.toLowerCase().includes('conduction') &&
        params.prompt.toLowerCase().includes('convection')) ||
      /\bmodes?\s+of\s+heat\s+transfer\b/i.test(params.prompt);

    for (const c of activeChunks) {
      const { role, excluded } = classifyCandidateRole(c, roleOptions);
      if (excluded || role !== 'body') continue;
      if (!wantsProblemsOrRefs && isHomeworkOrReferencesChunk(c.text)) continue;

      const lower = c.text.toLowerCase();
      const secLower = (c.sectionTitle || '').toLowerCase();
      let strength = 0;
      let hasSectionMatch = false;

      for (const sm of sectionRefMatchers) {
        if (sm.regex.test(c.text) || secLower.includes(sm.sec)) {
          strength += 8;
          hasSectionMatch = true;
        }
      }

      if (originalTopicSignals.topicPhrase.length >= 5) {
        if (secLower.includes(originalTopicSignals.topicPhrase)) {
          strength += 10;
          hasSectionMatch = true;
        }
        if (topicPhraseRegex && topicPhraseRegex.test(c.text)) {
          strength += 8;
          hasSectionMatch = true;
        } else if (lower.includes(originalTopicSignals.topicPhrase)) {
          strength += 3;
        }
      }

      if (
        queryWantsModes &&
        lower.includes('conduction') &&
        lower.includes('convection') &&
        lower.includes('radiation') &&
        /modes of heat transfer|conduction.*convection.*radiation/i.test(c.text)
      ) {
        strength += secLower.includes('modes of heat transfer') ? 14 : 6;
        hasSectionMatch = true;
      }

      let matchedPrimary = 0;
      for (const term of probeTerms) {
        if (lower.includes(term)) {
          matchedPrimary++;
          strength += secLower.includes(term) ? 3 : 2;
        }
      }
      const hasAllPrimary = probeTerms.length >= 1 && matchedPrimary === probeTerms.length;
      if (hasAllPrimary) strength += 3;

      if (qu.wantsEquations && /(?:eqn\.|\(\d+\.\d+\)|=\s*[-∆∂∇∑]|q\s*=|Q\s*=)/i.test(c.text)) {
        strength += focusModeKey === 'formula_calculation' ? 7 : 4;
      }
      if (
        focusModeKey === 'diagram_visual' &&
        (c.contentType === 'diagram' ||
          c.contentType === 'image' ||
          c.contentType === 'graph' ||
          c.contentType === 'figure_caption' ||
          c.contentType === 'ocr_text' ||
          Boolean(c.imageId) ||
          /\b(?:fig(?:ure)?\.?\s*\d+|diagram|schematic|flowchart|cross-?section)\b/i.test(c.text))
      ) {
        strength += Boolean(c.imageId) || c.contentType === 'diagram' || c.contentType === 'image' ? 9 : 5;
        hasSectionMatch = true;
      }
      if (
        focusModeKey === 'table_value' &&
        (c.contentType === 'table' ||
          c.text.split('\n').filter((l) => l.includes('|') || /\t/.test(l)).length >= 2 ||
          /\b(?:table\s+\d+|specification|tolerance|rating|parameter|unit|grade|dimensions?)\b/i.test(c.text))
      ) {
        strength += c.contentType === 'table' ? 9 : 5;
        hasSectionMatch = true;
      }
      if (
        focusModeKey === 'safety_compliance' &&
        /\b(?:safety|factor\s+of\s+safety|fos|limit|maximum|minimum|allowable|permissible|tolerance|threshold|warning|caution|hazard|risk|compliance|standard|code|worst[- ]case|IS\s*\d+|ISO\s*\d+|IEC\s*\d+|IEEE\s*\d+|ASTM\s*[A-Z]?\d+|ASME|OSHA|BIS|NBC)\b|_[mM]ax\b|<=|>=/i.test(
          c.text
        )
      ) {
        strength += 7;
        hasSectionMatch = true;
      }

      if (
        (hasSectionMatch && c.text.length >= 90) ||
        (hasAllPrimary && probeTerms.length >= 2 && c.text.length >= 250)
      ) {
        headingHits.push({ chunk: c, matchStrength: strength });
      }
    }

    headingHits.sort((a, b) => b.matchStrength - a.matchStrength || a.chunk.pageNumber - b.chunk.pageNumber);
    headingHits.slice(0, 8).forEach((hit, i) => {
      boostedChunkScores.set(hit.chunk.id, Math.max(0.015, 0.065 - i * 0.007));
      const existingIdx = bm25Candidates.findIndex((b) => b.chunk.id === hit.chunk.id);
      if (existingIdx === -1 && !directVisualChunks.some((d) => d.chunk.id === hit.chunk.id)) {
        directVisualChunks.push({
          chunk: hit.chunk,
          score: hit.matchStrength * 2.5,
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

  // Exclude Front Matter (Copyright/Title/Publisher/Preface), Table-of-Contents, Back-Matter Index, and Homework/Bibliography chunks whenever real explanatory BODY evidence exists
  const totalFusedCount = rrfOutcome.fused.length;
  const bodyOnlyCandidates = rrfOutcome.fused.filter((c) => !classifyCandidateRole(c.chunk, roleOptions).excluded);
  const hasBodyEvidence = bodyOnlyCandidates.length > 0;
  let excludedMetadataCount = 0;
  if (hasBodyEvidence) {
    excludedMetadataCount = totalFusedCount - bodyOnlyCandidates.length;
    const explanatoryBody = !wantsProblemsOrRefs
      ? bodyOnlyCandidates.filter((c) => !isHomeworkOrReferencesChunk(c.chunk.text))
      : bodyOnlyCandidates;
    rrfOutcome.fused = explanatoryBody.length > 0 ? explanatoryBody : bodyOnlyCandidates;
  }
  diagnostics.stages.rrfFusion.details = {
    ...diagnostics.stages.rrfFusion.details,
    excludedFrontMatterOrTocCount: excludedMetadataCount,
  };

  // Update pipeline retrieval mode accurately based on actual BM25 & Vector outcomes
  const usedVectorSearch = diagnostics.stages.vectorRetrieval.status === 'success' && vectorCandidates.length > 0;
  const usedBm25Search = diagnostics.stages.bm25Retrieval.status === 'success' && bm25Candidates.length > 0;
  const retrievalMode: 'hybrid' | 'bm25_fallback' | 'vector_only' =
    usedVectorSearch && usedBm25Search
      ? 'hybrid'
      : usedVectorSearch
        ? 'vector_only'
        : 'bm25_fallback';
  const fallbackNotice =
    retrievalMode === 'bm25_fallback'
      ? `Vector search unavailable (${diagnostics.stages.vectorRetrieval.error || 'Pinecone & Qdrant offline'}) — running in BM25 lexical + section-aware fallback mode.`
      : undefined;
  if (diagnostics.pipelineSummary) {
    diagnostics.pipelineSummary.retrievalMode = retrievalMode;
    diagnostics.pipelineSummary.fallbackReason = fallbackNotice;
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
      const candTail = candWords.slice(-180);
      const isNearDup = deduped.some((kept) => {
        if (kept.chunk.docId !== cand.chunk.docId) return false;
        const keptWords = kept.chunk.text.toLowerCase().replace(/\s+/g, ' ').trim();
        if (candWords === keptWords) return true;
        // Require BOTH start and end snippets to be contained so sliding-window overlaps aren't dropped
        if (
          candSample.length >= 60 &&
          candTail.length >= 60 &&
          keptWords.includes(candSample) &&
          keptWords.includes(candTail)
        ) {
          return true;
        }
        const keptSample = keptWords.slice(0, 180);
        const keptTail = keptWords.slice(-180);
        if (
          keptSample.length >= 60 &&
          keptTail.length >= 60 &&
          candWords.includes(keptSample) &&
          candWords.includes(keptTail)
        ) {
          return true;
        }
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

  // Stage 7: Sub-5ms Fast Hybrid Rerank (uses LLM reranker ONLY when ambiguity is high; never stalls 15-48s on clear hits!)
  let selectedCandidates: FusedCandidate[] = [];
  const rerankStart = Date.now();
  const topCandidateText = `${rrfOutcome.fused[0]?.chunk.sectionTitle || ''} ${rrfOutcome.fused[0]?.chunk.text || ''}`.toLowerCase();
  const topMatchedTerms = originalTopicSignals.topicTerms.filter((t) => matchesTermWithStem(topCandidateText, t)).length;
  const topTermRatio = originalTopicSignals.topicTerms.length > 0 ? topMatchedTerms / originalTopicSignals.topicTerms.length : 1;
  const hasHighSignalFastHit =
    rrfOutcome.fused.length <= effectiveTopN ||
    qu.referencedFigures.length > 0 ||
    qu.referencedPages.length > 0 ||
    originalTopicSignals.sectionRefs.length > 0 ||
    (!isComplexQuery && topTermRatio >= 0.65 && (rrfOutcome.fused[0]?.bm25Score > 0 || rrfOutcome.fused[0]?.vectorScore > 0));

  if (!cfg.enableReranker || !config.geminiApiKey) {
    selectedCandidates = rrfOutcome.fused.slice(0, effectiveTopN);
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
  } else if (hasHighSignalFastHit) {
    const scoredFast = rrfOutcome.fused.slice(0, effectiveTopN).map((c, idx) => {
      const low = `${c.chunk.docName} ${c.chunk.sectionTitle || ''} ${c.chunk.text}`.toLowerCase();
      const termCov =
        originalTopicSignals.topicTerms.length > 0
          ? originalTopicSignals.topicTerms.filter((t) => matchesTermWithStem(low, t)).length /
            originalTopicSignals.topicTerms.length
          : 0.72;
      const fastScore = Number(
        Math.min(0.96, Math.max(0.5, 0.58 + termCov * 0.3 - idx * 0.025 + (c.vectorScore > 0 ? 0.05 : 0))).toFixed(4)
      );
      return {
        ...c,
        rerankScore: fastScore,
        rerankRationale: 'Fast hybrid lexical + RRF consensus match',
      };
    });
    selectedCandidates = scoredFast;
    diagnostics.stages.reranking = {
      status: 'success',
      latencyMs: Date.now() - rerankStart,
      method: 'hybrid-rrf-lexical-fast',
      inputCandidates: rrfOutcome.fused.length,
      outputCandidates: selectedCandidates.length,
      details: {
        topRerankScore: selectedCandidates[0]?.rerankScore ?? 0,
        fastPath: true,
      },
    };
  } else {
    try {
      const rerankRes = await rerankCandidatesWithGemini(
        params.prompt,
        rrfOutcome.fused,
        effectiveTopN
      );
      selectedCandidates = rerankRes.reranked;
      diagnostics.stages.reranking = {
        status: 'success',
        latencyMs: Date.now() - rerankStart,
        method: 'gemini-semantic-reranker',
        model: rerankRes.modelUsed,
        inputCandidates: Math.min(12, rrfOutcome.fused.length),
        outputCandidates: selectedCandidates.length,
        details: {
          topRerankScore: selectedCandidates[0]?.rerankScore ?? 0,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      selectedCandidates = rrfOutcome.fused.slice(0, effectiveTopN);
      diagnostics.stages.reranking = {
        status: 'failed',
        latencyMs: Date.now() - rerankStart,
        method: 'gemini-semantic-reranker',
        model: config.geminiRerankModel,
        inputCandidates: Math.min(12, rrfOutcome.fused.length),
        outputCandidates: selectedCandidates.length,
        error: `Reranker failed (${msg}); fell back to top RRF candidates.`,
        details: {},
      };
    }
  }

  // Ensure cross-document, multi-sheet Excel, focus-mode, and mixed-PDF (page + content-type) diversity
  const hasMixedContentTypes =
    rrfOutcome.fused.length > 1 &&
    new Set(rrfOutcome.fused.map((c) => c.chunk.contentType)).size > 1;
  const needsFocusModeDiversity = focusModeKey !== 'comprehensive';
  if (
    rrfOutcome.fused.length > 0 &&
    (targetDocs.length > 1 ||
      hasSpreadsheetTargetDoc ||
      isComplexQuery ||
      qu.needsVisualEvidence ||
      hasMixedContentTypes ||
      needsFocusModeDiversity)
  ) {
    const maxDiversified = Math.max(
      effectiveTopN,
      isComplexQuery || targetDocs.length > 1 || hasMixedContentTypes || needsFocusModeDiversity ? 12 : effectiveTopN
    );
    const selectedIds = new Set(selectedCandidates.map((c) => c.chunk.id));
    const additions: FusedCandidate[] = [];

    // 0. Guarantee Focus-Mode signature chunks (diagrams/tables/safety/equations) are never crowded out
    if (needsFocusModeDiversity) {
      const isFocusMatch = (c: FusedCandidate): boolean => {
        if (focusModeKey === 'diagram_visual') {
          return (
            c.chunk.contentType === 'diagram' ||
            c.chunk.contentType === 'image' ||
            c.chunk.contentType === 'graph' ||
            c.chunk.contentType === 'figure_caption' ||
            c.chunk.contentType === 'ocr_text' ||
            Boolean(c.chunk.imageId) ||
            /\b(?:fig(?:ure)?\.?\s*\d+|diagram|schematic|flowchart)\b/i.test(c.chunk.text)
          );
        }
        if (focusModeKey === 'table_value') {
          return c.chunk.contentType === 'table' || /\|/.test(c.chunk.text);
        }
        if (focusModeKey === 'safety_compliance') {
          return /\b(?:safety|factor\s+of\s+safety|limit|allowable|permissible|warning|caution|hazard|compliance|standard|code|IS\s*\d+|ISO\s*\d+|IEC\s*\d+|IEEE\s*\d+|ASTM\s*[A-Z]?\d+|ASME|OSHA)\b/i.test(
            c.chunk.text
          );
        }
        if (focusModeKey === 'formula_calculation') {
          return /(?:eqn\.|equation|formula|\(\d+\.\d+\)|=|\\frac|\bwhere\s+[a-z])/i.test(c.chunk.text);
        }
        return false;
      };
      let focusAdded = 0;
      for (const c of rrfOutcome.fused) {
        if (focusAdded >= 4 || additions.length + selectedCandidates.length >= maxDiversified) break;
        if (isFocusMatch(c) && !selectedIds.has(c.chunk.id)) {
          selectedIds.add(c.chunk.id);
          additions.push(c);
          focusAdded++;
        }
      }
    }

    // 1. Guarantee at least one top hit per selected document
    for (const d of targetDocs) {
      if (!selectedCandidates.some((c) => c.chunk.docId === d.id)) {
        const hit = rrfOutcome.fused.find((c) => c.chunk.docId === d.id);
        if (hit && !selectedIds.has(hit.chunk.id)) {
          selectedIds.add(hit.chunk.id);
          additions.push(hit);
        }
      }
    }

    // 2. Guarantee distinct content types (diagrams, images, tables, OCR, text) are represented on mixed PDFs
    if (hasMixedContentTypes || qu.needsVisualEvidence) {
      const coveredTypes = new Set(selectedCandidates.map((c) => c.chunk.contentType));
      for (const c of rrfOutcome.fused) {
        if (additions.length + selectedCandidates.length >= maxDiversified) break;
        if (!coveredTypes.has(c.chunk.contentType) && !selectedIds.has(c.chunk.id)) {
          coveredTypes.add(c.chunk.contentType);
          selectedIds.add(c.chunk.id);
          additions.push(c);
        }
      }
    }

    // 3. Guarantee distinct sheets (spreadsheets) and distinct pages across mixed PDFs on complex queries
    if (hasSpreadsheetTargetDoc || isComplexQuery || hasMixedContentTypes) {
      const seenDocPages = new Set(
        selectedCandidates.map((c) => `${c.chunk.docId}:${c.chunk.pageNumber}`)
      );
      for (const c of rrfOutcome.fused) {
        if (additions.length + selectedCandidates.length >= maxDiversified) break;
        const isSpread = targetDocs.some((d) => d.id === c.chunk.docId && d.fileKind === 'spreadsheet');
        if (!isSpread && !isComplexQuery && !hasMixedContentTypes) continue;
        const key = `${c.chunk.docId}:${c.chunk.pageNumber}`;
        if (!seenDocPages.has(key) && !selectedIds.has(c.chunk.id)) {
          seenDocPages.add(key);
          selectedIds.add(c.chunk.id);
          additions.push(c);
        }
      }
    }

    if (additions.length > 0) {
      selectedCandidates = [...selectedCandidates, ...additions].slice(0, maxDiversified);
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
    chunkRole: classifyChunkRole(c.chunk.text, c.chunk.pageNumber, c.chunk.chunkRole),
    sectionTitle: c.chunk.sectionTitle,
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

  // If fewer than 3 images are attached and visual/diagram/mixed evidence exists,
  // lazily attach matching page PNGs (or on-demand renders) so Gemini Vision sees both diagrams and commercial/technical pages together.
  const hasVisualChunkInSelection = selectedCandidates.some(
    (c) =>
      c.chunk.contentType === 'diagram' ||
      c.chunk.contentType === 'image' ||
      c.chunk.contentType === 'ocr_text' ||
      Boolean(c.chunk.imageId)
  );
  if (attachedImages.length < 3 && (qu.needsVisualEvidence || hasImageTargetDoc || hasVisualChunkInSelection)) {
    let onDemandRendersUsed = 0;
    for (const c of selectedCandidates) {
      if (attachedImages.length >= 4) break;
      const docMeta = targetDocs.find((d) => d.id === c.chunk.docId);
      if (
        docMeta &&
        (docMeta.fileKind === 'spreadsheet' ||
          docMeta.fileKind === 'youtube' ||
          Boolean(docMeta.youtubeVideoId) ||
          isSpreadsheetFilenameOrMime(docMeta.storedFileName || docMeta.name, docMeta.mimeType))
      ) {
        continue;
      }
      const pageKey = `${c.chunk.docId}:page-${c.chunk.pageNumber}`;
      if (seenImageKeys.has(pageKey)) continue;
      const pageFileName = `page-${c.chunk.pageNumber}.png`;
      let buf = storage.readAssetBuffer(c.chunk.docId, pageFileName);
      if (!buf) {
        const fileBuf = docMeta ? storage.readPdfBuffer(docMeta.storedFileName) : null;
        if (fileBuf && docMeta) {
          try {
            if (docMeta.mimeType?.startsWith('image/')) {
              const { extractStandaloneImageAsset } = await import('./pdfMultimodal.js');
              await extractStandaloneImageAsset(fileBuf, c.chunk.docId, docMeta.name);
              buf = storage.readAssetBuffer(c.chunk.docId, pageFileName);
            } else if (
              attachedImages.length === 0 ||
              (isComplexQuery &&
                onDemandRendersUsed < 2 &&
                (c.chunk.contentType === 'diagram' || c.chunk.contentType === 'image' || c.chunk.contentType === 'ocr_text'))
            ) {
              const { renderSinglePageForVisionOnDemand } = await import('./pdfMultimodal.js');
              buf = await renderSinglePageForVisionOnDemand(fileBuf, c.chunk.docId, c.chunk.pageNumber);
              if (buf) onDemandRendersUsed++;
            }
          } catch (lazyErr) {
            console.warn(
              `[RAG] Non-fatal on-demand page render failed (${c.chunk.docId} pg ${c.chunk.pageNumber}):`,
              lazyErr
            );
          }
        }
      }
      if (buf) {
        seenImageKeys.add(pageKey);
        attachedImages.push({
          label: `${c.chunk.docName} Page ${c.chunk.pageNumber} (${
            targetDocs.find((d) => d.id === c.chunk.docId)?.mimeType?.startsWith('image/')
              ? 'Schematic Diagram'
              : 'Full Page'
          })`,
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

  // If only non-body (copyright/TOC) chunks matched despite query NOT asking for metadata, report insufficient evidence cleanly
  if (!hasBodyEvidence && !qu.wantsFrontMatter && !qu.wantsToc && !qu.wantsIndex) {
    const msg =
      'The uploaded documents do not contain sufficient evidence to answer this question. Matching segments were only found in front-matter/metadata or table-of-contents pages rather than technical textbook sections.';
    diagnostics.totalLatencyMs = Date.now() - totalStart;
    return {
      result: {
        answer: `## Insufficient Technical Evidence\n${msg}`,
        equations: [],
        citations: [],
        keyParameters: [],
        confidenceScore: 0.15,
        informationFound: false,
        retrievalMode,
        fallbackNotice,
        lowConfidenceWarning: msg,
        suggestedFollowUps: [
          'Rephrase with specific engineering terms or section numbers (e.g., "1.1 Heat transfer" or "Fourier\'s law")',
          'Verify the complete technical PDF chapters are indexed',
        ],
      },
      diagnostics,
      documentsUsed: targetDocs.map((d) => ({ id: d.id, name: d.name })),
    };
  }

  if (!isCommercialDomain && selectedCandidates.some((c) => isCommercialOrTransactionalText(c.chunk.text))) {
    isCommercialDomain = true;
  }
  const hasTechnicalOrVisualEvidence =
    !isCommercialDomain ||
    attachedImages.length > 0 ||
    hasImageTargetDoc ||
    qu.needsVisualEvidence ||
    qu.wantsEquations ||
    selectedCandidates.some(
      (c) =>
        c.chunk.contentType === 'diagram' ||
        c.chunk.contentType === 'image' ||
        c.chunk.contentType === 'ocr_text' ||
        (!isCommercialOrTransactionalText(c.chunk.text) &&
          /(?:theorem|law|equation|conduction|convection|radiation|voltage|resistor|regulator|comparator|circuit|watt|kelvin|thermal|formula|derive|katex)/i.test(
            c.chunk.text
          ))
    );
  const isMixedCombinedEvidence = isCommercialDomain && hasTechnicalOrVisualEvidence;

  // Stage 8: Compact Grounded Multimodal Answer Generation
  const corpusContext = selectedCandidates
    .map((c, idx) => {
      const rawExpanded =
        idx < 3
          ? getExpandedSectionText(c.chunk, isComplexQuery ? 2 : 1)
          : { text: c.chunk.text, pageEnd: c.chunk.pageEnd };
      const maxChars = idx < 3 ? 2800 : 1800;
      const bodyText =
        rawExpanded.text.length > maxChars
          ? `${rawExpanded.text.slice(0, maxChars).trim()}...`
          : rawExpanded.text;
      const pageLabel =
        rawExpanded.pageEnd > c.chunk.pageNumber
          ? `Pages ${c.chunk.pageNumber}-${rawExpanded.pageEnd}`
          : `Page ${c.chunk.pageNumber}`;
      return `=== EVIDENCE [${idx + 1}] ===
DOC_ID: ${c.chunk.docId}
DOCUMENT: ${c.chunk.docName}
PAGE_NUMBER: ${c.chunk.pageNumber}
PAGE_LABEL: ${pageLabel}
${c.chunk.sectionTitle ? `SECTION_HEADING: ${c.chunk.sectionTitle}\n` : ''}CONTENT_TYPE: ${c.chunk.contentType}
${c.chunk.figureNumber ? `FIGURE_OR_TABLE: ${c.chunk.figureNumber}\n` : ''}${
        c.chunk.imageId ? `IMAGE_ID: ${c.chunk.imageId}\n` : ''
      }CHUNK_ID: ${c.chunk.id}
CONTENT:
${bodyText}`;
    })
    .join('\n\n');

  const conversationSnippet =
    qu.usedConversationContext && params.conversationHistory && params.conversationHistory.length > 0
      ? `\nRECENT CONVERSATION CONTEXT (for resolving follow-up references):\n${params.conversationHistory
          .slice(-4)
          .map((t) => `${t.role.toUpperCase()}: ${t.text.slice(0, 300)}`)
          .join('\n')}\n`
      : '';

  const commercialInstructionBlock = isCommercialDomain
    ? `\nCOMMERCIAL, EXCEL & STRUCTURED DOCUMENT EXTRACTION RULES:
- Handle Excel sheets, CSVs, E-Way Bills, Tax/Commercial Invoices, Purchase Orders (POs), Payment Receipts, Credit/Debit/Office Memos, and Bills of Exchange accurately.
- When tabular rows, BOMs, or commercial line items exist in EVIDENCE, ALWAYS present a clean Markdown table (\`| Col1 | Col2 | ... |\`) with exact quantities, part/HSN/SAC codes, unit rates, taxes (CGST/SGST/IGST/VAT), discounts, and totals.
- For **Bills of Exchange**: explicitly extract Drawer, Drawee, Acceptor, Payee, Bill/Draft No., Date of Drawing, Tenor/Usance, Maturity/Due Date, Principal Amount (figures & words), Currency, and Payable At.
- For **E-Way Bills**: explicitly extract EWB No., Generated/Valid Upto timestamps, Supply Type, Document No./Date, Supplier & Recipient GSTIN, Dispatch & Delivery places, Mode, Transporter ID, Vehicle No., Distance (km), HSN, Taxable Value, Tax breakup, and Total Value.
- For **Invoices / Purchase Orders / Receipts / Memos**: explicitly list Invoice/PO/Receipt/Memo No., Date, Vendor/Seller & Buyer/Recipient details, Payment Mode/Terms/UTR, Adjustment Reason (Memos), Subtotal, Taxes, Grand Total, and Balance Due.
- NEVER wrap currency values like ₹1,250.00 or $1,250.00 inside $...$ LaTeX delimiters — write currency plainly as "$1,250.00" or "₹1,250.00" or "USD 1,250.00".`
    : '';

  const engineeringInstructionBlock = hasTechnicalOrVisualEvidence
    ? `\nENGINEERING THEORY, SCHEMATICS & EQUATIONS RULES:
- Expand definitions, physical mechanisms, operating principles, design ratings, boundary conditions, and engineering implications found in EVIDENCE cleanly under **### Detailed Concepts & Key Principles**.
- For schematic diagrams, circuits, P&IDs, and flow diagrams: explicitly detail the visible components/designators, exact IC pin numbers, op-amp/comparator (-) vs (+) inputs, pin/port/pipe connections, junctions, switches/valves, signal or flow paths, and electrical or process ratings directly observed in the schematic evidence. Distinguish connected T-junctions/dots from non-connected crossovers, verify literal net labels at wire endpoints, and trace every intermediate node or component in sequence.
- Put ALL relevant mathematical/engineering/financial calculation formulas in the dedicated structured "equations" array (separate from theory prose! For schematics with voltage dividers, linear regulator feedback networks like LM1117, comparator thresholds, power dissipation, thermal resistance, or quantitative commercial reconciliations, include the governing equations with clean LaTeX math and substituted values; only return "equations": [] for purely qualitative non-quantitative queries):
  - "name": concise equation name or number (e.g., "LM1117 Output Voltage Equation" or "Fourier's Law of Heat Conduction")
  - "formula": valid LaTeX math (no outer $...$ wrappers) formatted for KaTeX rendering — use \\frac{}{} for fractions, proper Greek symbols (\\Delta, \\sigma, \\alpha, \\rho, \\partial, \\nabla), and subscripts/superscripts
  - "meaning": plain-English explanation of what the equation calculates AND every variable with its standard engineering units using clean inline $...$ KaTeX notation
  - "sourcePage": exact "Page N"
- Use clean inline LaTeX delimiters ($...$) whenever writing mathematical symbols or derivatives inside prose (e.g., $\\partial T / \\partial t$, $\\Delta T$, $V_{\\text{out}}$), NEVER raw TeX box positioning macros (\\rlap, \\llap, \\raise, \\lower, \\kern).`
    : '';

  const mixedSynthesisBlock =
    isMixedCombinedEvidence || isComplexQuery || targetDocs.length > 1
      ? `\nCROSS-PAGE & COMBINED-DOCUMENT SYNTHESIS RULES:
- When a combined PDF or multi-file set mixes related invoices, Purchase Orders, E-Way Bills, Bills of Exchange, Excel/BOM tables, schematic diagrams, and technical specs across pages, EXPLICITLY connect the entities across pages (e.g., matching PO/Invoice part numbers & quantities to schematic designators U1/IC3/R14/R15, E-Way Bill dispatch/doc references, Bill of Exchange payment/maturity terms, and technical/thermal ratings).
- Address EVERY sub-question explicitly in clear labeled sections, double-check all numerical sums, tax calculations, circuit formulas, and cross-page consistency/discrepancies step by step, and include a clear comparison Markdown table when reconciling across pages or documents.`
      : '';

  const focusModeInstructionBlock =
    focusModeKey === 'diagram_visual'
      ? `\nACTIVE FOCUS MODE — DIAGRAM & VISUAL ANALYSIS:
- Prioritize visual evidence, attached diagram/page images, figure captions, component callouts, axes/legends, and schematic wiring/flow topology.
- Structure "## Theory & Direct Answer" around visual walkthrough & topology, trace signal/structural/fluid paths step by step, cite every figure number and Page N clearly, and list visible diagram ratings/callouts in "keyParameters".`
      : focusModeKey === 'table_value'
        ? `\nACTIVE FOCUS MODE — TABLE & VALUE EXTRACTION:
- Prioritize quantitative values, specifications, schedules, properties, tolerances, and tabular rows from EVIDENCE.
- ALWAYS present extracted specifications and tabular data as crisp Markdown tables (\`| Parameter / Item | Value | Unit / Spec | Source |\`), and populate every key numerical specification & unit cleanly in "keyParameters".`
        : focusModeKey === 'safety_compliance'
          ? `\nACTIVE FOCUS MODE — SAFETY & COMPLIANCE CHECK:
- Conduct a strict engineering safety, design-limit, and standards compliance audit from EVIDENCE.
- Explicitly report: (1) Governing codes/standards cited (IS, ISO, IEC, IEEE, ASTM, ASME, etc.), (2) Maximum/minimum allowable limits & safety factors, (3) Comparison of operating/design values vs limits with clear status (**WITHIN LIMIT / COMPLIANT**, **EXCEEDS LIMIT / NON-COMPLIANT**, or **NOT SPECIFIED IN EVIDENCE**), and (4) Caution/hazard requirements.`
          : focusModeKey === 'formula_calculation'
            ? `\nACTIVE FOCUS MODE — FORMULA & CALCULATION CHECK:
- Focus strictly on governing mathematical/engineering equations, derivations, dimensional units, constants, and numerical verification.
- Populate the structured "equations" array with clean LaTeX formulas, list every variable with exact SI/engineering units, verify units/dimensional consistency, and show clear step-by-step substituted numerical calculations.`
            : '';

  const systemInstruction = `You are ApexEng AI, a senior engineering, multimodal schematic, commercial, and spreadsheet document intelligence assistant.
Query Mode: ${normalizedFocusLabel}
Detected Subject: ${qu.technicalSubject}

RESPONSE CLARITY & STRUCTURE RULES:
- Answer the user's question thoroughly and directly using ONLY retrieved EVIDENCE passages and attached page/diagram images.
- Use standard typographic quotes (" " or ' '), NEVER emit raw LaTeX text quote macros like \\textquotedblright, \\textquotedblleft, \\textendash, or \\textemdash.
- NEVER copy or repeat textbook title pages, copyright notices, or permission clauses unless explicitly asked for publication metadata.
- Structure "answer" cleanly in Markdown:
  ## ${isCommercialDomain && !hasTechnicalOrVisualEvidence ? 'Document Summary & Key Extracted Details' : 'Theory & Direct Answer'}
  (Comprehensive direct answer to "${params.prompt}" connecting all relevant EVIDENCE pages and citing exact pages cleanly like (Page 1) or (Page 2) — never wrap citations in literal asterisks.)

  ### Detailed Concepts & Breakdown
  (Clear bullet points and Markdown tables presenting extracted commercial fields, schematic pin/component traces, and engineering principles without repeating identical sentences.)
  - Clearly label any brief bridging clarification beyond verbatim evidence as "(General context)".
${focusModeInstructionBlock}
${commercialInstructionBlock}
${engineeringInstructionBlock}
${mixedSynthesisBlock}
- Extract key document identifiers, component ratings, constants, parties, dates, and totals into "keyParameters".
- Provide 2-3 useful, domain-specific "suggestedFollowUps".
- Leave "visualLimitations" empty ("") unless a requested diagram, scan, or table is genuinely blurry, cropped, missing, or illegible. Never put positive figure descriptions into "visualLimitations".

STRICT GROUNDING RULES:
1. Answer EXCLUSIVELY from retrieved EVIDENCE passages and attached images. Never fabricate facts, numbers, GSTINs, totals, equations, units, or citations.
2. If the evidence does NOT contain sufficient information to answer the question, state verbatim: "The uploaded documents do not contain sufficient evidence to answer this question.", set "informationFound": false, and keep "confidenceScore" <= 0.25.
3. Every citation MUST use a real DOC_ID, DOCUMENT, PAGE_NUMBER, SECTION_TITLE, and CHUNK_ID from the provided EVIDENCE (keep citation "excerpt" concise, <= 120 characters). Include a citation entry for EACH relevant page, schematic block, table, or commercial section used.`;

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
    text: `${conversationSnippet}EVIDENCE PASSAGES:\n${corpusContext}\n\nUSER QUERY:\n${params.prompt}`,
  });

  const genStart = Date.now();
  const preferredGenModel =
    (attachedImages.length > 0 && hasImageTargetDoc) || isComplexQuery
      ? config.geminiFallbackModels.find((m) => /^gemini-3\.5-flash$/i.test(m)) ||
        config.geminiFallbackModels.find((m) => /^gemini-flash-latest$/i.test(m)) ||
        config.geminiModel
      : attachedImages.length > 0
        ? config.geminiVisionModel
        : config.geminiModel;

  const buildGroundedCitationsFromSelected = (): Citation[] =>
    selectedCandidates.map((c) => {
      const asset: VisualAsset | undefined = c.chunk.imageId
        ? storage.getVisualAssetById(c.chunk.imageId)
        : undefined;
      const docMeta = targetDocs.find((d) => d.id === c.chunk.docId);
      const isSpreadsheetCite = Boolean(
        docMeta?.fileKind === 'spreadsheet' ||
          isSpreadsheetFilenameOrMime(docMeta?.storedFileName || c.chunk.docName, docMeta?.mimeType)
      );
      const isYoutubeCite = Boolean(docMeta?.fileKind === 'youtube' || Boolean(docMeta?.youtubeVideoId));
      return {
        docId: c.chunk.docId,
        documentName: c.chunk.docName,
        pageNumber: c.chunk.pageNumber,
        sectionOrPage: isSpreadsheetCite
          ? `Sheet ${c.chunk.pageNumber}`
          : isYoutubeCite
            ? `Segment ${c.chunk.pageNumber}${c.chunk.figureNumber ? ` (${c.chunk.figureNumber})` : ''}`
            : c.chunk.pageEnd > c.chunk.pageNumber
              ? `Pages ${c.chunk.pageNumber}-${c.chunk.pageEnd}`
              : `Page ${c.chunk.pageNumber}`,
        sectionTitle: c.chunk.sectionTitle,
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
        pageThumbUrl: isSpreadsheetCite
          ? undefined
          : isYoutubeCite
            ? docMeta?.youtubeThumbnailUrl || c.chunk.thumbUrl
            : `/api/assets/${encodeURIComponent(c.chunk.docId)}/page-${c.chunk.pageNumber}-thumb.png`,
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
      .replace(/\.{4,}/g, ' ')
      .replace(/\r\n/g, '\n')
      .replace(/[^\S\n]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

  const formatChunkMarkdownTablesAndText = (raw: string): { tableBlock: string; proseText: string } => {
    const cleanedLines = cleanPdfTextForDisplay(raw)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const tableRows: string[] = [];
    const proseLines: string[] = [];
    for (const line of cleanedLines) {
      if (line.includes(' | ')) {
        const cols = line.split(/\s*\|\s*/).map((c) => c.trim()).filter(Boolean);
        if (cols.length >= 2) {
          // If row looks like "Key: Val | Key2: Val2", emit clean bullet lines; if >= 3 tabular columns, format as Markdown table row
          if (cols.length >= 3 && !cols.every((c) => /^[A-Za-z0-9\s./()-]+:\s+\S/.test(c))) {
            tableRows.push(`| ${cols.join(' | ')} |`);
          } else {
            proseLines.push(`- ${cols.join(' — ')}`);
          }
          continue;
        }
      }
      proseLines.push(line);
    }
    let tableBlock = '';
    if (tableRows.length >= 2) {
      const colCount = Math.max(2, (tableRows[0].match(/\|/g) || []).length - 1);
      const separator = `| ${Array(colCount).fill('---').join(' | ')} |`;
      tableBlock = [tableRows[0], separator, ...tableRows.slice(1)].join('\n');
    } else if (tableRows.length === 1) {
      proseLines.push(tableRows[0].replace(/^\|\s*|\s*\|$/g, ''));
    }
    return { tableBlock, proseText: proseLines.join('\n') };
  };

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

    for (let idx = 0; idx < Math.min(8, selectedCandidates.length); idx++) {
      const c = selectedCandidates[idx];
      if (classifyCandidateRole(c.chunk, roleOptions).excluded && hasBodyEvidence) {
        continue;
      }

      // Expand the primary topic chunks so full multi-paragraph sections across page breaks are included
      const expanded = idx === 0 ? getExpandedSectionText(c.chunk, 2) : { text: c.chunk.text, pageEnd: c.chunk.pageEnd };
      const { tableBlock, proseText } = formatChunkMarkdownTablesAndText(expanded.text);
      const cleanedText = proseText.replace(/\n+/g, ' ').trim();

      if (tableBlock && (focusModeKey === 'table_value' || isCommercialDomain || c.chunk.contentType === 'table')) {
        sections.push(`\n**Extracted Table — Page ${c.chunk.pageNumber} (${c.chunk.docName})**\n\n${tableBlock}`);
      }

      // Extract distinct formulas/equations cleanly so Theory stays clean & separate
      const rawSentences = cleanedText
        .split(/(?<=[.!?])\s+(?=[A-Z(0-9])/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 20 && (s.match(/[A-Za-z]{2,}/g) || []).length >= 3);

      for (const s of rawSentences) {
        const eqMatch = s.match(/([A-Za-z∆∂∇α-ωΑ-Ω0-9_(),/^*+−-]{1,36}\s*=\s*(?:[^.;!?]|\.\d){1,70})/);
        const eqNumMatch = s.match(/\bEquation\s+\(?(\d+\.\d+)\)?|\((\d+\.\d+)\)/i);
        const eqNum = eqNumMatch?.[1] || eqNumMatch?.[2];
        if (eqMatch && equations.length < 4) {
          let formulaRaw = (eqMatch[1] || '')
            .replace(/^(?:as|that|is|becomes|gives|writes|gives us|where|since|then|and|or)\s+/i, '')
            .replace(/\s+(?:where|which|that|when|with|and|or|for)\b.*$/i, '')
            .replace(/\(\d+\.\d+\)\s*$/, '')
            .trim();
          const lhs = formulaRaw.split('=')[0]?.trim() || '';
          const lhsWords = lhs.split(/\s+/).filter((w) => /^[a-z]{3,}$/i.test(w));
          const eqKey = eqNum || formulaRaw.slice(0, 32);
          if (
            formulaRaw.length >= 4 &&
            formulaRaw.length <= 120 &&
            lhs.length >= 1 &&
            lhs.length <= 28 &&
            lhsWords.length <= 1 &&
            !seenEquations.has(eqKey)
          ) {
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

  const usedReranker = diagnostics.stages.reranking.status === 'success';

  if (!config.geminiApiKey) {
    diagnostics.stages.generation = {
      status: 'skipped',
      latencyMs: 0,
      model: 'bm25-extractive-synthesis',
      imagesSentToVision: 0,
      fallbackUsed: true,
      details: { mode: 'local-bm25-extractive' },
    };
    const groundedCitations = buildGroundedCitationsFromSelected();
    diagnostics.stages.citationVerification = {
      status: groundedCitations.length > 0 ? 'success' : 'skipped',
      latencyMs: 0,
      verifiedCount: groundedCitations.length,
      rejectedCount: 0,
      details: { mode: 'direct-chunk-grounding' },
    };
    diagnostics.totalLatencyMs = Date.now() - totalStart;
    const cal = computeCalibratedConfidence({
      query: params.prompt,
      selectedCandidates,
      citationsCount: groundedCitations.length,
      usedVectorSearch,
      usedReranker: false,
      geminiGenerationSucceeded: false,
      informationFound: selectedCandidates.length > 0 && hasBodyEvidence,
      hasBodyEvidence,
    });
    const synth =
      cal.score < 0.28
        ? {
            answer:
              '## Insufficient Technical Evidence\nThe uploaded documents do not contain sufficient evidence to answer this question. Specific technical terms in your query were not substantiated in the indexed textbook chapters.',
            equations: [],
            keyParameters: [],
            followUps: [
              'Check whether the target material, standard, or topic is covered in the selected PDF(s)',
              'Rephrase your question using terminology from the textbook sections',
            ],
          }
        : buildExtractiveSummaryResponse(
            'GEMINI_API_KEY not configured on server — displaying grounded textbook evidence directly.'
          );
    const combinedFallback = [fallbackNotice, 'Gemini synthesis skipped (API key missing).'].filter(Boolean).join(' ');
    const lowConfidenceWarning =
      cal.score < 0.42
        ? 'Low retrieval confidence: verify citations or refine your engineering query.'
        : undefined;

    return {
      result: {
        answer: synth.answer,
        equations: synth.equations,
        informationFound: selectedCandidates.length > 0 && cal.score >= 0.28,
        queryMode: normalizedFocusLabel,
        citations: cal.score >= 0.28 ? groundedCitations : [],
        keyParameters: synth.keyParameters,
        confidenceScore: cal.score,
        confidenceBreakdown: cal.breakdown,
        retrievalMode,
        fallbackNotice: combinedFallback,
        lowConfidenceWarning,
        suggestedFollowUps: synth.followUps,
      },
      diagnostics,
      documentsUsed: targetDocs.map((d) => ({ id: d.id, name: d.name })),
    };
  }

  const webResearchPromise =
    cfg.enableWebSearch && config.geminiApiKey
      ? runGoogleWebResearch({
          prompt: params.prompt,
          technicalSubject: qu.technicalSubject,
          topChunks: selectedCandidates.map((c) => c.chunk),
        }).catch(() => undefined)
      : Promise.resolve(undefined);

  try {
    const [genRes, webInsights] = await Promise.all([
      generateContentWithModelFallback(
        preferredGenModel,
        [{ role: 'user', parts: promptParts }],
        {
          systemInstruction,
          temperature: 0.1,
          maxOutputTokens: isComplexQuery ? 6144 : 4096,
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
                    sectionTitle: { type: Type.STRING },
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
      ),
      webResearchPromise,
    ]);

    diagnostics.stages.generation = {
      status: 'success',
      latencyMs: Date.now() - genStart,
      model: genRes.modelUsed,
      imagesSentToVision: attachedImages.length,
      fallbackUsed: false,
      details: {
        evidenceChunksProvided: selectedCandidates.length,
        queryMode: params.queryMode || 'Comprehensive Answer',
      },
    };

    const rawParsed = parseGeminiJsonSafely<Partial<RAGResponse>>(genRes.text);
    const repairLatexField = (val: string | undefined): string => {
      if (!val) return '';
      return val
        .replace(/\\textquotedblleft\b/g, '“')
        .replace(/\\textquotedblright\b/g, '”')
        .replace(/\\textquoteleft\b/g, '‘')
        .replace(/\\textquoteright\b/g, '’')
        .replace(/\\textendash\b/g, '–')
        .replace(/\\textemdash\b/g, '—')
        .replace(/\t(ext(?:bf|it|rm|tt)?|imes|heta|au|o|an|riangle)\b/g, '\\t$1')
        .replace(/\t(ext\{)/g, '\\t$1')
        .replace(/\f(rac|orall)\b/g, '\\f$1')
        .replace(/\x08(eta|ar|egin|inom|oldsymbol|f)\b/g, '\\b$1')
        .replace(/\r(ho|ightarrow|lap|aise)\b/g, '\\r$1')
        .replace(/\\?r?lap\{\\?r?aise[^\n$]*?\{\\?n?ot\}[^\n$]*?\{>\}\}/g, ' \\ll ')
        .replace(/\\?r?lap\{\\?r?aise[^\n$]*?\{\\?n?ot\}[^\n$]*?\{<\}\}/g, ' \\gg ')
        .replace(/(^|[\s_(,{=+\-*/])ext\{([A-Za-z0-9_.,\-\s]+)\}/g, '$1\\mathrm{$2}')
        .replace(/([A-Za-z])_?ext(inf|infty)\b/g, '$1_{\\infty}')
        .replace(/([A-Za-z])_?ext(min|max|in|out|amb|gas|fluid|body)\b/g, '$1_{\\mathrm{$2}}')
        .replace(/(^|[\s_(,{=])ext([A-Z][A-Za-z0-9]*)\b/g, '$1\\mathrm{$2}');
    };
    if (rawParsed.answer) rawParsed.answer = repairLatexField(rawParsed.answer);
    if (Array.isArray(rawParsed.equations)) {
      rawParsed.equations = rawParsed.equations.map((eq) => ({
        ...eq,
        formula: repairLatexField(eq.formula),
        meaning: eq.meaning ? repairLatexField(eq.meaning) : eq.meaning,
      }));
    }
    if (Array.isArray(rawParsed.keyParameters)) {
      rawParsed.keyParameters = rawParsed.keyParameters.map((kp) => ({
        ...kp,
        parameter: repairLatexField(kp.parameter),
        value: repairLatexField(kp.value),
      }));
    }
    const chunkById = new Map(selectedCandidates.map((c) => [c.chunk.id, c]));
    const docByName = new Map(targetDocs.map((d) => [d.name, d]));

    const validCitations: Citation[] = [];
    let rejectedCitationsCount = 0;
    for (const cite of rawParsed.citations || []) {
      const matchedCandidate = cite.chunkId ? chunkById.get(cite.chunkId) : undefined;
      const matchedDoc =
        (cite.docId && targetDocs.find((d) => d.id === cite.docId)) ||
        (matchedCandidate && targetDocs.find((d) => d.id === matchedCandidate.chunk.docId)) ||
        docByName.get(cite.documentName);

      if (!matchedDoc && !matchedCandidate) {
        rejectedCitationsCount++;
        continue;
      }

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

      const isSpreadsheetCite = Boolean(
        matchedDoc?.fileKind === 'spreadsheet' ||
          isSpreadsheetFilenameOrMime(matchedDoc?.storedFileName || matchedDoc?.name || cite.documentName, matchedDoc?.mimeType)
      );
      const isYoutubeCite = Boolean(matchedDoc?.fileKind === 'youtube' || Boolean(matchedDoc?.youtubeVideoId));

      validCitations.push({
        docId,
        documentName: matchedDoc?.name || matchedCandidate?.chunk.docName || cite.documentName,
        pageNumber,
        sectionOrPage:
          cite.sectionOrPage ||
          (isSpreadsheetCite
            ? `Sheet ${pageNumber}`
            : isYoutubeCite
              ? `Segment ${pageNumber}`
              : `Page ${pageNumber}`),
        sectionTitle: matchedCandidate?.chunk.sectionTitle || cite.sectionTitle,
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
        pageThumbUrl: isSpreadsheetCite
          ? undefined
          : isYoutubeCite
            ? matchedDoc?.youtubeThumbnailUrl || matchedCandidate?.chunk.thumbUrl
            : `/api/assets/${encodeURIComponent(docId)}/page-${pageNumber}-thumb.png`,
        bbox,
        relevanceScore:
          matchedCandidate?.rerankScore ??
          matchedCandidate?.vectorScore ??
          matchedCandidate?.rrfScore,
      });
    }

    // Ensure all distinct visual zones/quadrants contributing to schematic answers appear cleanly without duplicate zone cards
    const seenCiteKeys = new Set<string>();
    const dedupedCitations: Citation[] = [];
    const pushUniqueCitation = (c: Citation) => {
      const key = `${c.docId}:${c.pageNumber}:${c.imageId || c.figureNumber || c.chunkId || ''}`;
      if (seenCiteKeys.has(key)) return;
      seenCiteKeys.add(key);
      dedupedCitations.push(c);
    };
    validCitations.forEach(pushUniqueCitation);

    if (Boolean(rawParsed.informationFound) && selectedCandidates.length > 0) {
      if (dedupedCitations.length === 0 || (hasImageTargetDoc && dedupedCitations.length < 2)) {
        for (const fallbackCite of buildGroundedCitationsFromSelected()) {
          if (dedupedCitations.length >= 4) break;
          pushUniqueCitation(fallbackCite);
        }
      }
    }
    validCitations.length = 0;
    validCitations.push(...dedupedCitations);

    diagnostics.stages.citationVerification = {
      status: validCitations.length > 0 ? 'success' : 'skipped',
      latencyMs: 0,
      verifiedCount: validCitations.length,
      rejectedCount: rejectedCitationsCount,
      details: { totalProvidedByModel: (rawParsed.citations || []).length },
    };

    const cal = computeCalibratedConfidence({
      query: params.prompt,
      selectedCandidates,
      citationsCount: validCitations.length,
      usedVectorSearch,
      usedReranker,
      geminiGenerationSucceeded: true,
      informationFound: Boolean(rawParsed.informationFound),
      hasBodyEvidence,
    });
    const modelConf = typeof rawParsed.confidenceScore === 'number' ? rawParsed.confidenceScore : cal.score;
    const blendedConf = Boolean(rawParsed.informationFound)
      ? Number(Math.max(0.1, Math.min(0.98, 0.7 * cal.score + 0.3 * Math.max(0, Math.min(1, modelConf)))).toFixed(2))
      : Math.min(0.25, cal.score);

    const lowConfidenceWarning =
      !rawParsed.informationFound || blendedConf < 0.42
        ? 'Insufficient or low-confidence textbook evidence for parts of this query. Review cited pages carefully.'
        : undefined;

    diagnostics.totalLatencyMs = Date.now() - totalStart;

    const pendingVisualNote =
      qu.needsVisualEvidence && docsWithPendingVisuals.length > 0
        ? `Visual/diagram indexing is still underway in the background for: ${docsWithPendingVisuals
            .map((d) => d.name)
            .join(', ')}. This answer uses currently available text and completed visual chunks.`
        : undefined;

    const rawLimText = (rawParsed.visualLimitations || '').trim();
    const isGenuineLimitation =
      rawLimText.length > 0 &&
      /(?:unable|cannot|illegible|blurry|cropped|missing|not attached|low resolution|unreadable|partially visible|not visible|insufficient visual|obscured)/i.test(
        rawLimText
      );
    const combinedLimitations =
      [pendingVisualNote, isGenuineLimitation ? rawLimText : undefined].filter(Boolean).join(' ') || undefined;

    return {
      result: {
        answer: rawParsed.answer || 'No answer generated.',
        equations: Array.isArray(rawParsed.equations)
          ? rawParsed.equations.filter((eq) => eq && typeof eq.formula === 'string' && eq.formula.trim())
          : [],
        informationFound: Boolean(rawParsed.informationFound),
        queryMode: normalizedFocusLabel,
        visualLimitations: combinedLimitations,
        citations: validCitations,
        keyParameters: Array.isArray(rawParsed.keyParameters) ? rawParsed.keyParameters : [],
        confidenceScore: blendedConf,
        confidenceBreakdown: cal.breakdown,
        retrievalMode,
        fallbackNotice,
        lowConfidenceWarning,
        webInsights,
        suggestedFollowUps: Array.isArray(rawParsed.suggestedFollowUps)
          ? rawParsed.suggestedFollowUps.slice(0, 4)
          : [],
      },
      diagnostics,
      documentsUsed: targetDocs.map((d) => ({ id: d.id, name: d.name })),
    };
  } catch (err) {
    const webInsights = await webResearchPromise;
    const msg = err instanceof Error ? err.message : String(err);
    diagnostics.stages.generation = {
      status: 'failed',
      latencyMs: Date.now() - genStart,
      model: preferredGenModel,
      imagesSentToVision: attachedImages.length,
      fallbackUsed: true,
      error: msg,
      details: {},
    };
    diagnostics.totalLatencyMs = Date.now() - totalStart;
    if (selectedCandidates.length > 0) {
      const groundedCitations = buildGroundedCitationsFromSelected();
      diagnostics.stages.citationVerification = {
        status: groundedCitations.length > 0 ? 'success' : 'skipped',
        latencyMs: 0,
        verifiedCount: groundedCitations.length,
        rejectedCount: 0,
        details: { mode: 'extractive-fallback-grounding' },
      };
      const synth = buildExtractiveSummaryResponse(
        'AI synthesis service is temporarily busy — displaying cleanly formatted, document-grounded evidence directly.'
      );
      const cal = computeCalibratedConfidence({
        query: params.prompt,
        selectedCandidates,
        citationsCount: groundedCitations.length,
        usedVectorSearch,
        usedReranker,
        geminiGenerationSucceeded: false,
        informationFound: hasBodyEvidence,
        hasBodyEvidence,
      });
      const combinedFallback = [
        fallbackNotice,
        'AI narrative synthesis temporarily busy under high demand — displaying grounded document evidence & structured tables.',
      ]
        .filter(Boolean)
        .join(' ');
      return {
        result: {
          answer: synth.answer,
          equations: synth.equations,
          informationFound: hasBodyEvidence && cal.score >= 0.25,
          queryMode: normalizedFocusLabel,
          citations: groundedCitations,
          keyParameters: synth.keyParameters,
          confidenceScore: cal.score,
          confidenceBreakdown: cal.breakdown,
          retrievalMode,
          fallbackNotice: combinedFallback,
          lowConfidenceWarning:
            cal.score < 0.42 ? 'Low confidence fallback output — verify directly in cited PDF pages.' : undefined,
          webInsights,
          suggestedFollowUps: synth.followUps,
        },
        diagnostics,
        documentsUsed: targetDocs.map((d) => ({ id: d.id, name: d.name })),
      };
    }
    throw new Error(`Answer generation failed: ${msg}`);
  }
}
