import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Database,
  Download,
  Eye,
  FileText,
  Loader2,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Search,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { DocumentStageStatuses, EngineeringDoc, IndexingMode, StageCompletionState } from '../types';

interface VaultViewProps {
  documents: EngineeringDoc[];
  selectedDocIds: string[];
  onToggleSelect: (id: string) => void;
  onPreview: (doc: EngineeringDoc) => void;
  onDelete: (id: string) => void;
  onReindex: (id: string, mode?: IndexingMode) => void;
  onCancel: (id: string) => void;
  onSwitchToUpload: () => void;
}

const STAGE_ITEMS: Array<{ key: keyof DocumentStageStatuses; label: string }> = [
  { key: 'pdfUploaded', label: 'Uploaded' },
  { key: 'textExtracted', label: 'Text' },
  { key: 'bm25Indexed', label: 'BM25' },
  { key: 'embeddingsGenerated', label: 'Embeddings' },
  { key: 'qdrantIndexed', label: 'Vectors' },
  { key: 'visualsExtracted', label: 'Visuals' },
  { key: 'ocrCompleted', label: 'OCR' },
  { key: 'visionAnalyzed', label: 'Vision' },
  { key: 'multimodalCompleted', label: 'Multimodal' },
];

function getStageBadgeCls(state: StageCompletionState | undefined): string {
  switch (state) {
    case 'completed':
      return 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25';
    case 'in_progress':
      return 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35';
    case 'failed':
      return 'bg-red-500/15 text-red-300 border-red-500/30';
    case 'skipped':
      return 'bg-slate-800/70 text-slate-400 border-slate-700/70';
    default:
      return 'bg-slate-900 text-slate-500 border-slate-800';
  }
}

const PROCESSING_STATUSES = new Set([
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

function formatConciseError(msg: string): string {
  if (/429|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
    const m = msg.match(/retry in\s+(\d+(?:\.\d+)?s)/i);
    return `Gemini Free Tier rate limit reached (30,000 tokens/min)${m ? ` — retry in ${m[1]}` : ''}. Partial progress saved; BM25 search works immediately.`;
  }
  return msg.length > 260 ? `${msg.slice(0, 260)}...` : msg;
}

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

export const VaultView: React.FC<VaultViewProps> = ({
  documents,
  selectedDocIds,
  onToggleSelect,
  onPreview,
  onDelete,
  onReindex,
  onCancel,
  onSwitchToUpload,
}) => {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');

  const filtered = documents.filter((doc) => {
    const matchesSearch =
      !search.trim() ||
      doc.name.toLowerCase().includes(search.toLowerCase()) ||
      doc.category.toLowerCase().includes(search.toLowerCase()) ||
      doc.summary.toLowerCase().includes(search.toLowerCase());
    const matchesStatus = statusFilter === 'all' || doc.status === statusFilter;
    return matchesSearch && matchesStatus;
  });

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-5 md:p-7 space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-white tracking-tight">
            Multimodal Engineering Document Vault
          </h2>
          <p className="text-xs text-slate-400">
            Persistent PDFs, text-first extraction checkpoints, extracted diagrams, OCR text, BM25 & Vector DB (Pinecone / Qdrant).
          </p>
        </div>
        <button
          type="button"
          onClick={onSwitchToUpload}
          className="px-4 py-2 rounded-xl bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white text-xs font-semibold shadow-lg shadow-cyan-600/20 transition-all self-start sm:self-auto"
        >
          + Upload Engineering PDFs
        </button>
      </div>

      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by filename, category, or description..."
            className="w-full bg-slate-900 border border-slate-800 rounded-xl pl-9 pr-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="bg-slate-900 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-cyan-500"
        >
          <option value="all">All Statuses ({documents.length})</option>
          <option value="indexed">Indexed</option>
          <option value="cancelled">Cancelled / Paused</option>
          <option value="ocr_required">OCR Required</option>
          <option value="failed">Failed</option>
        </select>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-800 bg-slate-900/40 p-12 text-center space-y-2">
          <Database className="w-8 h-8 text-slate-600 mx-auto" />
          <p className="text-sm font-medium text-slate-300">No matching documents found</p>
          <p className="text-xs text-slate-500">
            Upload engineering PDFs or clear your active search filters.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3.5">
          {filtered.map((doc) => {
            const isSelected = selectedDocIds.includes(doc.id);
            const isProcessing = PROCESSING_STATUSES.has(doc.status);
            const m = doc.metrics;

            return (
              <div
                key={doc.id}
                className={`rounded-2xl border p-4 transition-all space-y-3 ${
                  isSelected
                    ? 'bg-cyan-950/20 border-cyan-500/40 shadow-lg shadow-cyan-950/30'
                    : 'bg-slate-900/70 border-slate-800 hover:border-slate-700'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start space-x-3 min-w-0">
                    <div
                      onClick={() => onToggleSelect(doc.id)}
                      className={`p-2.5 rounded-xl cursor-pointer shrink-0 transition-colors ${
                        isSelected
                          ? 'bg-cyan-500 text-slate-950'
                          : 'bg-slate-800 text-slate-400 hover:text-white'
                      }`}
                      title={isSelected ? 'Targeted for queries' : 'Click to target in RAG queries'}
                    >
                      <FileText className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold text-white truncate">{doc.name}</h3>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-400 mt-0.5">
                        <span>{doc.category}</span>
                        <span>•</span>
                        <span>{doc.size}</span>
                        <span>•</span>
                        <span>{doc.pageCount || '—'} pages</span>
                        <span>•</span>
                        <span>{doc.uploadDate}</span>
                      </div>
                    </div>
                  </div>

                  <div className="shrink-0 flex flex-col items-end gap-1">
                    {doc.status === 'indexed' && (
                      <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                        <CheckCircle2 className="w-3 h-3" />
                        <span>Multimodal Complete</span>
                      </span>
                    )}
                    {doc.status === 'text_indexed' && (
                      <span
                        className={`inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                          doc.stageErrors?.embeddingsGenerated
                            ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                            : 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                        }`}
                      >
                        {doc.stageErrors?.embeddingsGenerated ? (
                          <AlertTriangle className="w-3 h-3" />
                        ) : (
                          <CheckCircle2 className="w-3 h-3" />
                        )}
                        <span>
                          {doc.textIndexed
                            ? 'Text Indexed'
                            : doc.stageErrors?.embeddingsGenerated
                              ? 'Embeddings Failed'
                              : 'BM25 Ready'}
                        </span>
                      </span>
                    )}
                    {isProcessing && (
                      <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                        <Loader2 className="w-3 h-3 animate-spin" />
                        <span>{doc.progress}%</span>
                      </span>
                    )}
                    {doc.status === 'cancelled' && (
                      <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-700/40 text-slate-300 border border-slate-600">
                        <PauseCircle className="w-3 h-3" />
                        <span>Paused ({doc.progress}%)</span>
                      </span>
                    )}
                    {doc.status === 'ocr_required' && (
                      <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                        <AlertTriangle className="w-3 h-3" />
                        <span>OCR Required</span>
                      </span>
                    )}
                    {doc.status === 'failed' && (
                      <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-red-500/15 text-red-400 border border-red-500/30">
                        <XCircle className="w-3 h-3" />
                        <span>Failed</span>
                      </span>
                    )}
                    <span className="text-[10px] text-slate-400 uppercase tracking-wider">
                      {doc.pipelineStatus ? `${doc.pipelineStatus} • ` : ''}
                      {doc.processingMode || 'balanced'} mode
                    </span>
                  </div>
                </div>

                {/* Real-time Stage & Progress Telemetry */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-cyan-300 font-medium">
                      {m?.stageLabel || doc.status.replace(/_/g, ' ')}
                    </span>
                    {m && (
                      <span className="text-slate-400 flex items-center space-x-1 font-mono text-[10px]">
                        <Clock className="w-3 h-3" />
                        <span>{formatDuration(m.elapsedMs)}</span>
                        {m.estimatedRemainingMs !== null && isProcessing && (
                          <span>• ETA ~{formatDuration(m.estimatedRemainingMs)}</span>
                        )}
                      </span>
                    )}
                  </div>

                  {isProcessing && (
                    <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                      <div
                        className="h-full bg-gradient-to-r from-cyan-500 to-blue-500 transition-all duration-300"
                        style={{ width: `${doc.progress}%` }}
                      />
                    </div>
                  )}

                  {/* Separate Text Indexed vs Multimodal Complete Badges */}
                  <div className="flex flex-wrap gap-1.5 text-[10px]">
                    <span
                      className={`px-2 py-0.5 rounded border font-medium ${
                        doc.textIndexed
                          ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/25'
                          : doc.bm25Indexed
                          ? 'bg-cyan-500/10 text-cyan-300 border-cyan-500/25'
                          : 'bg-slate-900 text-slate-500 border-slate-800'
                      }`}
                    >
                      {doc.textIndexed
                        ? `Text Indexed (BM25 + ${doc.vectorProvider === 'pinecone' ? 'Pinecone' : doc.vectorProvider === 'qdrant' ? 'Qdrant' : 'Vectors'})`
                        : doc.bm25Indexed
                        ? 'BM25 Indexed · Search Ready'
                        : 'Text Pending'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded border font-medium ${
                        doc.multimodalStatus === 'completed'
                          ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/25'
                          : doc.multimodalStatus === 'processing'
                          ? 'bg-blue-500/10 text-blue-300 border-blue-500/25'
                          : doc.multimodalStatus === 'failed'
                          ? 'bg-red-500/10 text-red-400 border-red-500/25'
                          : 'bg-slate-900 text-slate-400 border-slate-800'
                      }`}
                    >
                      Multimodal: {doc.multimodalStatus || 'pending'}
                    </span>
                  </div>

                  {/* Independent 9-Stage Status Trail */}
                  {doc.stageStatuses && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {STAGE_ITEMS.map(({ key, label }) => {
                        const st = doc.stageStatuses![key];
                        const stErr = doc.stageErrors?.[key]?.message;
                        return (
                          <span
                            key={key}
                            title={stErr ? `${label}: ${st} — ${stErr}` : `${label}: ${st}`}
                            className={`px-1.5 py-0.5 rounded border text-[9px] font-medium ${getStageBadgeCls(st)}`}
                          >
                            {label}: {st === 'completed' ? 'OK' : st}
                          </span>
                        );
                      })}
                    </div>
                  )}

                  <p className="text-xs text-slate-300/90 leading-relaxed">
                    {formatConciseError(doc.statusMessage)}
                  </p>

                  {doc.lastErrorDetails && (
                    <div className="rounded-lg bg-red-950/40 border border-red-500/30 p-2 text-[11px] text-red-200 space-y-0.5">
                      <div className="font-semibold text-red-300">
                        Stage Error: {doc.lastErrorDetails.stage}
                        {doc.lastErrorDetails.code ? ` (${doc.lastErrorDetails.code})` : ''}
                        {doc.lastErrorDetails.pageNumber
                          ? ` • Page ${doc.lastErrorDetails.pageNumber}`
                          : ''}
                      </div>
                      <div className="text-red-200/90 break-words">
                        {formatConciseError(doc.lastErrorDetails.message)}
                      </div>
                    </div>
                  )}
                </div>

                {/* Detailed Metrics Grid */}
                <div className="grid grid-cols-4 sm:grid-cols-8 gap-2 text-[11px] bg-slate-950/70 rounded-xl p-2.5 border border-slate-800/80">
                  <div>
                    <div className="text-slate-500 text-[10px]">Pages</div>
                    <div className="font-semibold text-white">
                      {m ? `${m.processedPages}/${m.totalPages}` : doc.pageCount || '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500 text-[10px]">Chunks</div>
                    <div className="font-semibold text-white">{doc.chunkCount}</div>
                  </div>
                  <div>
                    <div className="text-slate-500 text-[10px]">BM25</div>
                    <div className="font-semibold text-cyan-300">
                      {m ? m.bm25IndexedChunks : doc.bm25Indexed ? doc.chunkCount : 0}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500 text-[10px]">Embeds</div>
                    <div className="font-semibold text-blue-300">
                      {m ? m.embeddingsGenerated : doc.embeddedChunkCount}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500 text-[10px]">Vectors</div>
                    <div className="font-semibold text-emerald-400">
                      {m ? m.vectorsStored : doc.embeddedChunkCount}/{doc.chunkCount}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500 text-[10px]">Images</div>
                    <div className="font-semibold text-slate-200">
                      {m ? m.imagesDetected : doc.visualAssetCount ?? 0}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500 text-[10px]">Diagrams</div>
                    <div className="font-semibold text-cyan-300">
                      {m ? m.imagesAnalyzed : doc.visionAnalyzedCount ?? 0}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500 text-[10px]">OCR / Fail</div>
                    <div className="font-semibold text-amber-300">
                      {m ? `${m.ocrPagesCompleted}/${m.failedItemsCount}` : doc.ocrChunkCount ?? 0}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <label className="inline-flex items-center space-x-2 text-xs text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => onToggleSelect(doc.id)}
                      className="rounded border-slate-700 bg-slate-950 text-cyan-500 focus:ring-cyan-500"
                    />
                    <span>Target in RAG search</span>
                  </label>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onPreview(doc)}
                      className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 text-xs font-medium flex items-center space-x-1 transition-colors"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>Preview</span>
                    </button>
                    <a
                      href={`/api/documents/${encodeURIComponent(doc.id)}/file?download=1`}
                      className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium flex items-center space-x-1 transition-colors"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>PDF</span>
                    </a>
                    {isProcessing ? (
                      <button
                        type="button"
                        onClick={() => onCancel(doc.id)}
                        className="px-2.5 py-1.5 rounded-lg bg-amber-600/20 hover:bg-amber-600/30 text-amber-300 border border-amber-500/30 text-xs font-medium flex items-center space-x-1 transition-colors"
                      >
                        <PauseCircle className="w-3.5 h-3.5" />
                        <span>Cancel</span>
                      </button>
                    ) : (
                      <>
                        {(doc.status === 'failed' ||
                          doc.status === 'cancelled' ||
                          (doc.status === 'text_indexed' && doc.multimodalStatus !== 'completed')) && (
                          <button
                            type="button"
                            onClick={() => onReindex(doc.id, 'resume')}
                            className="px-2.5 py-1.5 rounded-lg bg-cyan-600/20 hover:bg-cyan-600/30 text-cyan-300 border border-cyan-500/30 text-xs font-medium flex items-center space-x-1 transition-colors"
                            title="Resume incomplete stages from saved checkpoints"
                          >
                            <PlayCircle className="w-3.5 h-3.5" />
                            <span>Resume</span>
                          </button>
                        )}
                        {doc.stageErrors?.embeddingsGenerated && (
                          <button
                            type="button"
                            onClick={() => onReindex(doc.id, 'retry_embeddings')}
                            className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 text-xs font-medium flex items-center space-x-1 transition-colors"
                            title="Retry embedding generation using existing extracted text"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            <span>Retry Embeddings</span>
                          </button>
                        )}
                        {doc.stageErrors?.qdrantIndexed && (
                          <button
                            type="button"
                            onClick={() => onReindex(doc.id, 'retry_vectors')}
                            className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 text-xs font-medium flex items-center space-x-1 transition-colors"
                            title="Retry vector upsert using cached embeddings"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            <span>Retry Vectors</span>
                          </button>
                        )}
                        {(m && m.failedItemsCount > 0) || doc.stageErrors?.visionAnalyzed ? (
                          <button
                            type="button"
                            onClick={() => onReindex(doc.id, 'retry_vision')}
                            className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-300 text-xs font-medium flex items-center space-x-1 transition-colors"
                            title="Retry only failed visual / diagram items"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            <span>Retry Vision</span>
                          </button>
                        ) : null}
                        {doc.status === 'indexed' && (
                          <button
                            type="button"
                            onClick={() => onReindex(doc.id, 'full')}
                            className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium flex items-center space-x-1 transition-colors"
                            title="Full clean reindex"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            <span>Reindex</span>
                          </button>
                        )}
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => onDelete(doc.id)}
                      className="p-1.5 rounded-lg bg-slate-800/80 hover:bg-red-500/20 text-slate-400 hover:text-red-400 transition-colors"
                      title="Delete document, visual assets, and vectors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
