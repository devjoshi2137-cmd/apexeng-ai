import React, { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Database,
  FileText,
  Image as ImageIcon,
  Layers,
  MinusCircle,
  ScanText,
  Search,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { NormalizedBoundingBox, RetrievalDiagnostics, StageStatus } from '../types';

interface DiagnosticsPanelProps {
  diagnostics: RetrievalDiagnostics;
  onJumpToCitation?: (docId: string, pageNumber: number, bbox?: NormalizedBoundingBox) => void;
}

function StatusBadge({ status }: { status: StageStatus }) {
  if (status === 'success') {
    return (
      <span className="inline-flex items-center space-x-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
        <CheckCircle2 className="w-3 h-3" />
        <span>OK</span>
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span className="inline-flex items-center space-x-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-red-500/15 text-red-400 border border-red-500/30">
        <XCircle className="w-3 h-3" />
        <span>FAILED</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center space-x-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-700/40 text-slate-400 border border-slate-700">
      <MinusCircle className="w-3 h-3" />
      <span>SKIPPED</span>
    </span>
  );
}

export const DiagnosticsPanel: React.FC<DiagnosticsPanelProps> = ({
  diagnostics,
  onJumpToCitation,
}) => {
  const [expanded, setExpanded] = useState(false);
  const { stages, selectedChunks, totalLatencyMs, configUsed, counts, pipelineSummary } = diagnostics;

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-950/90 overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full px-3.5 py-2.5 flex items-center justify-between text-left hover:bg-slate-900/70 transition-colors"
      >
        <div className="flex items-center space-x-2 min-w-0">
          <Activity className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-300 truncate">
            Multimodal Hybrid RAG Diagnostics
          </span>
          <span className="text-[10px] font-mono text-slate-400 bg-slate-900 px-2 py-0.5 rounded border border-slate-800 shrink-0">
            {totalLatencyMs} ms
          </span>
        </div>

        <div className="flex items-center space-x-2 shrink-0">
          <div className="hidden md:flex items-center space-x-1.5 text-[10px] text-slate-400">
            <span>Text: {counts?.retrievedTextChunks ?? 0}</span>
            <span>•</span>
            <span>Visuals: {counts?.retrievedVisualItems ?? 0}</span>
            <span>•</span>
            <span>OCR: {counts?.retrievedOcrMatches ?? 0}</span>
            <span>•</span>
            <span>Pages: {counts?.retrievedPages ?? 0}</span>
            <span>•</span>
            <span>Final: {selectedChunks.length}</span>
          </div>
          {expanded ? (
            <ChevronUp className="w-4 h-4 text-slate-400" />
          ) : (
            <ChevronDown className="w-4 h-4 text-slate-400" />
          )}
        </div>
      </button>

      {expanded && (
        <div className="p-3.5 border-t border-slate-800 space-y-4">
          {pipelineSummary && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-900/90 border border-slate-800 text-[10px]">
              <div className="flex flex-wrap items-center gap-3 text-slate-300">
                <span>
                  PDF Extraction:{' '}
                  <strong className={pipelineSummary.extractionStatus === 'success' ? 'text-emerald-400' : 'text-amber-300'}>
                    {pipelineSummary.extractionStatus.toUpperCase()}
                  </strong>
                </span>
                <span>
                  Chunking:{' '}
                  <strong className={pipelineSummary.chunkingStatus === 'success' ? 'text-emerald-400' : 'text-amber-300'}>
                    {pipelineSummary.chunkingStatus.toUpperCase()}
                  </strong>
                </span>
                <span>
                  Stored Embeddings:{' '}
                  <strong className={pipelineSummary.embeddingStatus === 'success' ? 'text-emerald-400' : 'text-amber-300'}>
                    {pipelineSummary.embeddingStatus === 'success' ? 'READY' : 'PENDING / SKIPPED'}
                  </strong>
                </span>
              </div>
              <span
                className={`px-2 py-0.5 rounded font-semibold uppercase ${
                  pipelineSummary.retrievalMode === 'hybrid'
                    ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                    : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                }`}
              >
                {pipelineSummary.retrievalMode === 'hybrid'
                  ? `Hybrid BM25 + ${stages.vectorRetrieval.provider === 'pinecone' ? 'Pinecone' : stages.vectorRetrieval.provider === 'qdrant' ? 'Qdrant' : 'Vector'}`
                  : 'BM25 Fallback Mode'}
              </span>
            </div>
          )}

          {/* Summary Counters */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-center">
            <div className="p-2 rounded-lg bg-slate-900 border border-slate-800">
              <div className="text-[10px] text-slate-400">Text Chunks</div>
              <div className="text-xs font-bold text-white">{counts?.retrievedTextChunks ?? 0}</div>
            </div>
            <div className="p-2 rounded-lg bg-slate-900 border border-slate-800">
              <div className="text-[10px] text-slate-400">Diagrams / Images</div>
              <div className="text-xs font-bold text-cyan-300">{counts?.retrievedVisualItems ?? 0}</div>
            </div>
            <div className="p-2 rounded-lg bg-slate-900 border border-slate-800">
              <div className="text-[10px] text-slate-400">OCR Matches</div>
              <div className="text-xs font-bold text-amber-300">{counts?.retrievedOcrMatches ?? 0}</div>
            </div>
            <div className="p-2 rounded-lg bg-slate-900 border border-slate-800">
              <div className="text-[10px] text-slate-400">Pages Retrieved</div>
              <div className="text-xs font-bold text-blue-300">{counts?.retrievedPages ?? 0}</div>
            </div>
            <div className="p-2 rounded-lg bg-slate-900 border border-slate-800">
              <div className="text-[10px] text-slate-400">Final Evidence</div>
              <div className="text-xs font-bold text-emerald-400">{selectedChunks.length}</div>
            </div>
          </div>

          {/* Pipeline Stages Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {stages.queryUnderstanding && (
              <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-slate-200 flex items-center space-x-1.5">
                    <Brain className="w-3.5 h-3.5 text-cyan-400" />
                    <span>1. Query Understanding</span>
                  </span>
                  <StatusBadge status={stages.queryUnderstanding.status} />
                </div>
                <div className="text-[10px] text-slate-400 space-y-0.5">
                  <div>
                    Subject: {stages.queryUnderstanding.technicalSubject || stages.queryUnderstanding.intent}
                  </div>
                  <div>
                    Type: {stages.queryUnderstanding.queryType || stages.queryUnderstanding.intent} • Refs:{' '}
                    {stages.queryUnderstanding.referencedPages.length} pg,{' '}
                    {stages.queryUnderstanding.referencedFigures.length} fig
                  </div>
                  {stages.queryUnderstanding.expandedQuery && (
                    <div className="text-slate-500 truncate" title={stages.queryUnderstanding.expandedQuery}>
                      Expanded: {stages.queryUnderstanding.expandedQuery}
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-slate-200 flex items-center space-x-1.5">
                  <Cpu className="w-3.5 h-3.5 text-cyan-400" />
                  <span>2. Query Embedding</span>
                </span>
                <StatusBadge status={stages.queryEmbedding.status} />
              </div>
              <div className="text-[10px] text-slate-400 space-y-0.5">
                <div>
                  {stages.queryEmbedding.model} ({stages.queryEmbedding.dimensions}d)
                </div>
                <div>Latency: {stages.queryEmbedding.latencyMs} ms</div>
                {stages.queryEmbedding.error && (
                  <div className="text-red-400 break-words">{stages.queryEmbedding.error}</div>
                )}
              </div>
            </div>

            <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-slate-200 flex items-center space-x-1.5">
                  <Search className="w-3.5 h-3.5 text-cyan-400" />
                  <span>3. BM25 Lexical</span>
                </span>
                <StatusBadge status={stages.bm25Retrieval.status} />
              </div>
              <div className="text-[10px] text-slate-400 space-y-0.5">
                <div>
                  Candidates: {stages.bm25Retrieval.candidateCount} /{' '}
                  {stages.bm25Retrieval.corpusChunksSearched}
                </div>
                <div>
                  Top: {stages.bm25Retrieval.topScore.toFixed(3)} (k1={configUsed.bm25K1}, b=
                  {configUsed.bm25B})
                </div>
              </div>
            </div>

            <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-slate-200 flex items-center space-x-1.5">
                  <Database className="w-3.5 h-3.5 text-cyan-400" />
                  <span>
                    4.{' '}
                    {stages.vectorRetrieval.provider === 'pinecone'
                      ? 'Pinecone Vector'
                      : stages.vectorRetrieval.provider === 'qdrant'
                        ? 'Qdrant Vector'
                        : 'Vector Search'}
                  </span>
                </span>
                <StatusBadge status={stages.vectorRetrieval.status} />
              </div>
              <div className="text-[10px] text-slate-400 space-y-0.5">
                <div>
                  {stages.vectorRetrieval.provider === 'pinecone' ? 'Index' : 'Target'}:{' '}
                  {stages.vectorRetrieval.collection}
                </div>
                <div>
                  Hits: {stages.vectorRetrieval.candidateCount} • Top:{' '}
                  {stages.vectorRetrieval.topScore.toFixed(3)}
                </div>
                {stages.vectorRetrieval.error && (
                  <div className="text-red-400 break-words">{stages.vectorRetrieval.error}</div>
                )}
              </div>
            </div>

            {stages.visualRetrieval && (
              <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-slate-200 flex items-center space-x-1.5">
                    <ImageIcon className="w-3.5 h-3.5 text-blue-400" />
                    <span>5. Visual Retrieval</span>
                  </span>
                  <StatusBadge status={stages.visualRetrieval.status} />
                </div>
                <div className="text-[10px] text-slate-400 space-y-0.5">
                  <div>Matched assets: {stages.visualRetrieval.matchedAssets}</div>
                  <div>Images sent to Vision: {stages.visualRetrieval.pageImagesAttached}</div>
                </div>
              </div>
            )}

            {stages.ocrRetrieval && (
              <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-slate-200 flex items-center space-x-1.5">
                    <ScanText className="w-3.5 h-3.5 text-amber-400" />
                    <span>6. OCR Retrieval</span>
                  </span>
                  <StatusBadge status={stages.ocrRetrieval.status} />
                </div>
                <div className="text-[10px] text-slate-400 space-y-0.5">
                  <div>OCR chunks matched: {stages.ocrRetrieval.ocrChunksMatched}</div>
                </div>
              </div>
            )}

            <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-slate-200 flex items-center space-x-1.5">
                  <Layers className="w-3.5 h-3.5 text-blue-400" />
                  <span>7. RRF Fusion</span>
                </span>
                <StatusBadge status={stages.rrfFusion.status} />
              </div>
              <div className="text-[10px] text-slate-400 space-y-0.5">
                <div>
                  Fused: {stages.rrfFusion.uniqueCandidates} ({stages.rrfFusion.duplicatesRemoved}{' '}
                  deduped)
                </div>
                <div>
                  k={configUsed.rrfK} • BM25={configUsed.bm25Weight}, Vec={configUsed.vectorWeight}
                </div>
              </div>
            </div>

            <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-slate-200 flex items-center space-x-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-blue-400" />
                  <span>8. Semantic Rerank</span>
                </span>
                <StatusBadge status={stages.reranking.status} />
              </div>
              <div className="text-[10px] text-slate-400 space-y-0.5">
                <div>
                  {stages.reranking.inputCandidates} → {stages.reranking.outputCandidates} (
                  {stages.reranking.latencyMs} ms)
                </div>
                {stages.reranking.error && (
                  <div className="text-amber-400 break-words flex items-start space-x-1">
                    <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                    <span>{stages.reranking.error}</span>
                  </div>
                )}
              </div>
            </div>

            <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-slate-200 flex items-center space-x-1.5">
                  <FileText className="w-3.5 h-3.5 text-emerald-400" />
                  <span>9. Multimodal Answer</span>
                </span>
                <StatusBadge status={stages.generation.status} />
              </div>
              <div className="text-[10px] text-slate-400 space-y-0.5">
                <div>Model: {stages.generation.model}</div>
                <div>
                  {stages.generation.latencyMs} ms • {stages.generation.imagesSentToVision ?? 0} img(s)
                  {stages.generation.fallbackUsed ? ' (Fallback)' : ''}
                </div>
                {stages.generation.error && (
                  <div className="text-amber-400 break-words">{stages.generation.error}</div>
                )}
              </div>
            </div>

            {stages.citationVerification && (
              <div className="p-2.5 rounded-lg bg-slate-900/80 border border-slate-800 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-slate-200 flex items-center space-x-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-cyan-400" />
                    <span>10. Citation Verification</span>
                  </span>
                  <StatusBadge status={stages.citationVerification.status} />
                </div>
                <div className="text-[10px] text-slate-400 space-y-0.5">
                  <div>Verified: {stages.citationVerification.verifiedCount}</div>
                  <div>Rejected ungrounded: {stages.citationVerification.rejectedCount}</div>
                </div>
              </div>
            )}
          </div>

          {/* Final Selected Evidence Chunks */}
          {selectedChunks.length > 0 && (
            <div className="space-y-2">
              <h5 className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Final Evidence Chunks ({selectedChunks.length})
              </h5>
              <div className="space-y-1.5 max-h-60 overflow-y-auto pr-1">
                {selectedChunks.map((chunk, idx) => (
                  <div
                    key={chunk.chunkId}
                    className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800/90 text-[11px] space-y-1"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center space-x-2 min-w-0">
                        <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 font-mono text-[10px]">
                          #{idx + 1}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 text-[10px] uppercase">
                          {chunk.contentType}
                        </span>
                        <span className="font-medium text-white truncate">{chunk.docName}</span>
                        <button
                          type="button"
                          onClick={() =>
                            onJumpToCitation?.(chunk.docId, chunk.pageNumber, chunk.bbox)
                          }
                          className="text-[10px] text-cyan-400 hover:text-cyan-300 hover:underline shrink-0"
                        >
                          Page {chunk.pageNumber}
                          {chunk.figureNumber ? ` (${chunk.figureNumber})` : ''}
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono">
                        <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                          BM25: {chunk.bm25Score.toFixed(2)}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                          Vec: {chunk.vectorScore.toFixed(3)}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-slate-800 text-blue-300">
                          RRF: {chunk.rrfScore.toFixed(4)}
                        </span>
                        {chunk.rerankScore !== undefined && (
                          <span className="px-1.5 py-0.5 rounded bg-cyan-950 text-cyan-300 border border-cyan-500/30">
                            Rerank: {chunk.rerankScore.toFixed(2)}
                          </span>
                        )}
                      </div>
                    </div>
                    <p className="text-slate-400 text-[11px] leading-snug">{chunk.excerpt}</p>
                    {chunk.matchedTerms.length > 0 && (
                      <div className="text-[10px] text-slate-500">
                        Matched terms:{' '}
                        <span className="text-cyan-400/90">{chunk.matchedTerms.join(', ')}</span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
