import React, { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Database,
  FileText,
  KeyRound,
  Layers,
  PlayCircle,
  RefreshCw,
  Server,
  X,
  XCircle,
} from 'lucide-react';
import type { HealthStatus, IndexingMode } from '../types';

interface ConfigDiagnosticsModalProps {
  health: HealthStatus | null;
  serverOffline: boolean;
  isProbing: boolean;
  onProbe: () => void;
  onSaveGeminiKey: (apiKey: string) => Promise<{ ok: boolean; error?: string }>;
  onSavePineconeConfig?: (params: {
    apiKey?: string;
    indexName: string;
    host?: string;
    namespace?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onSaveQdrantConfig?: (params: {
    url: string;
    apiKey?: string;
    collection?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onSyncPendingVectors?: () => Promise<{ ok: boolean; queuedCount?: number; error?: string }>;
  onRetryDoc: (docId: string, mode: IndexingMode) => void;
  onClose: () => void;
}

function StatusPill({
  ok,
  warn,
  label,
}: {
  ok?: boolean;
  warn?: boolean;
  label: string;
}) {
  if (ok) {
    return (
      <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
        <CheckCircle2 className="w-3 h-3" />
        <span>{label}</span>
      </span>
    );
  }
  if (warn) {
    return (
      <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
        <AlertTriangle className="w-3 h-3" />
        <span>{label}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-red-500/15 text-red-300 border border-red-500/30">
      <XCircle className="w-3 h-3" />
      <span>{label}</span>
    </span>
  );
}

export const ConfigDiagnosticsModal: React.FC<ConfigDiagnosticsModalProps> = ({
  health,
  serverOffline,
  isProbing,
  onProbe,
  onSaveGeminiKey,
  onSavePineconeConfig,
  onSaveQdrantConfig,
  onSyncPendingVectors,
  onRetryDoc,
  onClose,
}) => {
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [isSavingKey, setIsSavingKey] = useState(false);
  const [saveKeyFeedback, setSaveKeyFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [pineconeIndexInput, setPineconeIndexInput] = useState(
    health?.pinecone?.indexName || 'apexeng-gemini'
  );
  const [pineconeHostInput, setPineconeHostInput] = useState(
    health?.pinecone?.host || ''
  );
  const [pineconeKeyInput, setPineconeKeyInput] = useState('');
  const [isSavingPinecone, setIsSavingPinecone] = useState(false);
  const [savePineconeFeedback, setSavePineconeFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [isSyncingVectors, setIsSyncingVectors] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [qdrantUrlInput, setQdrantUrlInput] = useState('');
  const [qdrantKeyInput, setQdrantKeyInput] = useState('');
  const [isSavingQdrant, setIsSavingQdrant] = useState(false);
  const [saveQdrantFeedback, setSaveQdrantFeedback] = useState<{ ok: boolean; message: string } | null>(null);

  const handleSavePineconeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSavePineconeConfig || !pineconeIndexInput.trim() || isSavingPinecone) return;
    setIsSavingPinecone(true);
    setSavePineconeFeedback(null);
    const res = await onSavePineconeConfig({
      apiKey: pineconeKeyInput.trim() || undefined,
      indexName: pineconeIndexInput.trim(),
      host: pineconeHostInput.trim() || undefined,
    });
    setIsSavingPinecone(false);
    if (res.ok) {
      setPineconeKeyInput('');
      setSavePineconeFeedback({
        ok: true,
        message: 'Pinecone verified & connected (768d cosine)! Click Resume on pending PDFs to upsert vectors.',
      });
    } else {
      setSavePineconeFeedback({
        ok: false,
        message: res.error || 'Failed to connect to Pinecone.',
      });
    }
  };

  const handleSaveQdrantSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSaveQdrantConfig || !qdrantUrlInput.trim() || isSavingQdrant) return;
    setIsSavingQdrant(true);
    setSaveQdrantFeedback(null);
    const res = await onSaveQdrantConfig({
      url: qdrantUrlInput.trim(),
      apiKey: qdrantKeyInput.trim() || undefined,
    });
    setIsSavingQdrant(false);
    if (res.ok) {
      setQdrantKeyInput('');
      setSaveQdrantFeedback({
        ok: true,
        message: 'Qdrant verified & connected! Click Resume below on pending PDFs to insert vectors.',
      });
    } else {
      setSaveQdrantFeedback({
        ok: false,
        message: res.error || 'Failed to connect to Qdrant.',
      });
    }
  };

  const handleSaveKeySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKeyInput.trim() || isSavingKey) return;
    setIsSavingKey(true);
    setSaveKeyFeedback(null);
    const res = await onSaveGeminiKey(apiKeyInput.trim());
    setIsSavingKey(false);
    if (res.ok) {
      setApiKeyInput('');
      setSaveKeyFeedback({
        ok: true,
        message: 'GEMINI_API_KEY validated & saved to .env.local. You can click Resume below.',
      });
    } else {
      setSaveKeyFeedback({
        ok: false,
        message: res.error || 'Failed to validate GEMINI_API_KEY.',
      });
    }
  };
  const g = health?.gemini;
  const pc = health?.pinecone;
  const q = health?.qdrant;
  const vs = health?.vectorStore;
  const b = health?.bm25;
  const d = health?.documents;
  const pendingJobs = health?.pendingJobs || [];

  const geminiKeyOk = Boolean(g?.configured) && g?.state !== 'KEY_INVALID';
  const embedOk = Boolean(g?.embeddingModelStatus ? g.embeddingModelStatus.available : g?.state === 'CONNECTED');
  const visionOk = Boolean(g?.visionModelStatus ? g.visionModelStatus.available : g?.state === 'CONNECTED');

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-4xl max-h-[90vh] flex flex-col bg-slate-950 border border-slate-800 rounded-2xl shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 bg-slate-900/80 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center space-x-2.5">
            <div className="p-2 rounded-xl bg-cyan-500/15 text-cyan-400 border border-cyan-500/25">
              <Activity className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white">
                System Configuration &amp; Pipeline Diagnostics
              </h2>
              <p className="text-[11px] text-slate-400">
                Live health verification for Express backend, Gemini API &amp; models, Pinecone &amp; Qdrant vector DBs, BM25 index, and pending tasks.
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <button
              type="button"
              disabled={isProbing}
              onClick={onProbe}
              className="px-3 py-1.5 rounded-lg bg-cyan-600/20 hover:bg-cyan-600/30 border border-cyan-500/30 text-cyan-300 text-xs font-medium flex items-center space-x-1.5 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isProbing ? 'animate-spin' : ''}`} />
              <span>{isProbing ? 'Testing...' : 'Re-test Connections'}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white"
              title="Close diagnostics"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Diagnostics Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4 text-xs">
          {/* 1-2 Row: Backend & Gemini Key */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {/* 1. Backend Server Connection */}
            <div className="rounded-xl border border-slate-800 bg-slate-900/55 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white flex items-center space-x-2">
                  <Server className="w-4 h-4 text-cyan-400" />
                  <span>1. Backend Server Connection</span>
                </span>
                <StatusPill
                  ok={!serverOffline && Boolean(health?.success)}
                  label={!serverOffline && health ? `Online :${health.port}` : 'Unreachable'}
                />
              </div>
              {serverOffline || !health ? (
                <p className="text-red-300 text-[11px]">
                  Cannot reach `/api/health`. Ensure the Express server (`npm run dev` or `node server.js`) is running.
                </p>
              ) : (
                <div className="text-[11px] text-slate-400 space-y-1">
                  <div>
                    Environment: <span className="text-slate-200 font-mono">{health.environment}</span> • Port:{' '}
                    <span className="text-slate-200 font-mono">{health.port}</span>
                  </div>
                  <div className="truncate" title={health.storage.dataDir}>
                    Storage:{' '}
                    <span className={health.storage.writable ? 'text-emerald-300' : 'text-red-300'}>
                      {health.storage.writable ? 'Writable' : 'Not Writable'}
                    </span>{' '}
                    (<span className="font-mono text-slate-300">{health.storage.dataDir}</span>)
                  </div>
                </div>
              )}
            </div>

            {/* 2. Gemini API Key Availability */}
            <div className="rounded-xl border border-slate-800 bg-slate-900/55 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white flex items-center space-x-2">
                  <KeyRound className="w-4 h-4 text-cyan-400" />
                  <span>2. Gemini API Key Availability</span>
                </span>
                <StatusPill
                  ok={geminiKeyOk}
                  warn={!g?.configured}
                  label={
                    !g
                      ? 'Unknown'
                      : !g.configured
                        ? 'KEY_MISSING'
                        : g.state === 'KEY_INVALID'
                          ? 'KEY_INVALID'
                          : 'KEY_PRESENT'
                  }
                />
              </div>
              <div className="text-[11px] text-slate-400 space-y-1">
                <div>
                  Env loaded:{' '}
                  <span className={g?.configSources?.envLoadedCorrectly ? 'text-emerald-300 font-medium' : 'text-slate-300'}>
                    {g?.configSources?.envLoadedCorrectly ? 'OK' : '—'}
                  </span>{' '}
                  • Source: <span className="text-slate-200 font-mono">{g?.configSources?.keySource || 'missing'}</span> • Files:{' '}
                  <span className="text-slate-200 font-mono">
                    {g?.configSources?.envFilesChecked?.length
                      ? g.configSources.envFilesChecked.join(', ')
                      : 'none'}
                  </span>
                </div>
                {g?.configSources?.projectRoot && (
                  <div className="truncate text-[10px] text-slate-500" title={g.configSources.projectRoot}>
                    Root: <span className="font-mono">{g.configSources.projectRoot}</span>
                  </div>
                )}
                {(!g?.configured || g?.state === 'KEY_INVALID') && (
                  <p className="text-amber-300 leading-relaxed">
                    Configure <code className="text-amber-200">GEMINI_API_KEY=&quot;...&quot;</code> below or in{' '}
                    <code className="text-amber-200 break-all">
                      {g?.configSources?.recommendedEnvFile || '.env.local'}
                    </code>{' '}
                    and click Resume.
                  </p>
                )}

                <form onSubmit={(e) => void handleSaveKeySubmit(e)} className="pt-1.5 space-y-1.5">
                  <div className="flex items-center space-x-1.5">
                    <input
                      type="password"
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      placeholder={
                        g?.configured
                          ? 'Update server GEMINI_API_KEY (.env.local)...'
                          : 'Paste GEMINI_API_KEY (saved server-side)...'
                      }
                      autoComplete="off"
                      className="flex-1 min-w-0 bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-[11px] text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                    />
                    <button
                      type="submit"
                      disabled={isSavingKey || !apiKeyInput.trim()}
                      className="px-2.5 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-[11px] font-semibold shrink-0"
                    >
                      {isSavingKey ? 'Validating...' : 'Save & Test'}
                    </button>
                  </div>
                  {saveKeyFeedback && (
                    <div
                      className={`text-[10px] leading-snug ${
                        saveKeyFeedback.ok ? 'text-emerald-300' : 'text-red-300'
                      }`}
                    >
                      {saveKeyFeedback.message}
                    </div>
                  )}
                </form>
              </div>
            </div>
          </div>

          {/* 3-5 Row: Gemini Validation, Embedding Model, Vision Model */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
            {/* 3. Gemini API Validation */}
            <div className="rounded-xl border border-slate-800 bg-slate-900/55 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white flex items-center space-x-1.5">
                  <Cpu className="w-4 h-4 text-blue-400" />
                  <span>3. Gemini Validation</span>
                </span>
                <StatusPill
                  ok={g?.state === 'CONNECTED'}
                  warn={g?.state === 'KEY_MISSING' || g?.state === 'MODEL_UNAVAILABLE'}
                  label={g?.state || 'API_UNAVAILABLE'}
                />
              </div>
              <p className="text-[11px] text-slate-400 break-words">
                {g?.error
                  ? g.error
                  : g?.state === 'CONNECTED'
                    ? `Verified live API request (auth OK) at ${new Date(g.checkedAt).toLocaleTimeString()}.`
                    : 'Not validated yet.'}
              </p>
            </div>

            {/* 4. Embedding Model Availability */}
            <div className="rounded-xl border border-slate-800 bg-slate-900/55 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white">4. Embedding Model</span>
                <StatusPill
                  ok={embedOk}
                  warn={!g?.configured}
                  label={embedOk ? 'Available' : 'Unavailable'}
                />
              </div>
              <div className="text-[11px] text-slate-300 font-mono">
                {g?.embeddingModelStatus?.model || g?.embeddingModel || '—'} ({g?.embeddingDimensions || '—'}d)
              </div>
              {g?.embeddingModelStatus?.error && (
                <p className="text-[11px] text-red-300/90 break-words">{g.embeddingModelStatus.error}</p>
              )}
            </div>

            {/* 5. Vision Model Availability */}
            <div className="rounded-xl border border-slate-800 bg-slate-900/55 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white">5. Vision / Gen Model</span>
                <StatusPill
                  ok={visionOk}
                  warn={!g?.configured}
                  label={visionOk ? 'Available' : 'Unavailable'}
                />
              </div>
              <div className="text-[11px] text-slate-300 font-mono">
                {g?.visionModelStatus?.model || g?.visionModel || '—'}
              </div>
              {g?.visionModelStatus?.error && (
                <p className="text-[11px] text-red-300/90 break-words">{g.visionModelStatus.error}</p>
              )}
            </div>
          </div>

          {/* 6-8 Row: Pinecone Connection, Qdrant Fallback, BM25 Index */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
            {/* 6. Pinecone Connection */}
            <div className="rounded-xl border border-slate-800 bg-slate-900/55 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white flex items-center space-x-1.5">
                  <Database className="w-4 h-4 text-cyan-400" />
                  <span>6. Pinecone Vector DB</span>
                </span>
                <StatusPill
                  ok={Boolean(pc?.connected)}
                  warn={Boolean(!pc?.connected && !pc?.configured)}
                  label={
                    pc?.connected
                      ? `${pc.pointsCount} Vecs`
                      : pc?.configured
                        ? 'Offline'
                        : 'Not Configured'
                  }
                />
              </div>
              <div className="text-[11px] text-slate-400 space-y-0.5">
                <div>
                  Index: <span className="text-slate-200 font-mono">{pc?.indexName || 'apexeng-gemini'}</span> • Dims:{' '}
                  <span className="text-slate-200 font-mono">
                    {pc?.vectorDimensions ?? g?.embeddingDimensions ?? 768}d
                  </span>{' '}
                  ({pc?.metric || 'cosine'})
                </div>
                {pc?.host && (
                  <div className="font-mono text-[10px] text-slate-400 truncate" title={pc.host}>
                    {pc.host}
                  </div>
                )}
              </div>
              {pc?.error && <p className="text-[11px] text-red-300/90 break-words">{pc.error}</p>}
              {!pc?.connected && (
                <p className="text-[10px] text-amber-300/90 leading-snug">
                  Set <code className="text-amber-200">PINECONE_API_KEY</code> (<code className="text-amber-200">pcsk_...</code>),{' '}
                  <code className="text-amber-200">PINECONE_INDEX_NAME</code> &amp;{' '}
                  <code className="text-amber-200">PINECONE_HOST</code> in Render Env Vars (or test below).
                </p>
              )}
              {onSavePineconeConfig && (
                <form onSubmit={(e) => void handleSavePineconeSubmit(e)} className="pt-1 space-y-1.5">
                  <div className="flex items-center space-x-1">
                    <input
                      type="text"
                      value={pineconeIndexInput}
                      onChange={(e) => setPineconeIndexInput(e.target.value)}
                      placeholder="Index name (apexeng-gemini)"
                      className="w-28 bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-[10px] text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                    />
                    <input
                      type="text"
                      value={pineconeHostInput}
                      onChange={(e) => setPineconeHostInput(e.target.value)}
                      placeholder="https://apexeng-...pinecone.io"
                      className="flex-1 min-w-0 bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-[10px] text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                    />
                  </div>
                  <div className="flex items-center space-x-1">
                    <input
                      type="password"
                      value={pineconeKeyInput}
                      onChange={(e) => setPineconeKeyInput(e.target.value)}
                      placeholder={pc?.configured ? 'Update pcsk_... key (optional)' : 'Pinecone API Key (pcsk_...)'}
                      autoComplete="off"
                      className="flex-1 min-w-0 bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-[10px] text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                    />
                    <button
                      type="submit"
                      disabled={isSavingPinecone || !pineconeIndexInput.trim()}
                      className="px-2 py-1 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-[10px] font-semibold shrink-0"
                    >
                      {isSavingPinecone ? '...' : 'Connect'}
                    </button>
                  </div>
                  {savePineconeFeedback && (
                    <div
                      className={`text-[10px] leading-snug ${
                        savePineconeFeedback.ok ? 'text-emerald-300' : 'text-red-300'
                      }`}
                    >
                      {savePineconeFeedback.message}
                    </div>
                  )}
                </form>
              )}
            </div>

            {/* 7. Qdrant Connection (Preserved Fallback Store) */}
            <div className="rounded-xl border border-slate-800 bg-slate-900/55 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white flex items-center space-x-1.5">
                  <Database className="w-4 h-4 text-emerald-400" />
                  <span>7. Qdrant (Fallback)</span>
                </span>
                <StatusPill
                  ok={Boolean(q?.connected)}
                  warn={Boolean(!q?.connected && vs?.activeProvider === 'pinecone')}
                  label={
                    q?.connected
                      ? q.collectionExists
                        ? `${q.pointsCount} Pts`
                        : 'Connected'
                      : 'Offline'
                  }
                />
              </div>
              <div className="text-[11px] text-slate-400 font-mono break-all">{q?.url || '—'}</div>
              <div className="text-[11px] text-slate-400 space-y-0.5">
                <div className="font-mono text-slate-300 truncate">{q?.collection || '—'}</div>
                <div>
                  Dims: <span className="text-slate-200">{q?.vectorDimensions ?? g?.embeddingDimensions ?? '—'}</span> • Distance:{' '}
                  <span className="text-slate-200">{q?.distance || 'Cosine'}</span>
                </div>
              </div>
              {q?.error && <p className="text-[11px] text-red-300/90 break-words">{q.error}</p>}
              {onSaveQdrantConfig && (
                <form onSubmit={(e) => void handleSaveQdrantSubmit(e)} className="pt-1 space-y-1.5">
                  <input
                    type="text"
                    value={qdrantUrlInput}
                    onChange={(e) => setQdrantUrlInput(e.target.value)}
                    placeholder="https://cluster.cloud.qdrant.io:6333"
                    className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-[10px] text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                  />
                  <div className="flex items-center space-x-1">
                    <input
                      type="password"
                      value={qdrantKeyInput}
                      onChange={(e) => setQdrantKeyInput(e.target.value)}
                      placeholder="Qdrant API Key (optional)"
                      autoComplete="off"
                      className="flex-1 min-w-0 bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-[10px] text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                    />
                    <button
                      type="submit"
                      disabled={isSavingQdrant || !qdrantUrlInput.trim()}
                      className="px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-[10px] font-semibold shrink-0"
                    >
                      {isSavingQdrant ? '...' : 'Connect'}
                    </button>
                  </div>
                  {saveQdrantFeedback && (
                    <div
                      className={`text-[10px] leading-snug ${
                        saveQdrantFeedback.ok ? 'text-emerald-300' : 'text-red-300'
                      }`}
                    >
                      {saveQdrantFeedback.message}
                    </div>
                  )}
                </form>
              )}
            </div>

            {/* 8. BM25 Index Status */}
            <div className="rounded-xl border border-slate-800 bg-slate-900/55 p-4 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white flex items-center space-x-1.5">
                  <Layers className="w-4 h-4 text-cyan-400" />
                  <span>8. BM25 Lexical Index</span>
                </span>
                <StatusPill
                  ok={Boolean(b && b.totalChunks > 0)}
                  warn={Boolean(b && b.totalChunks === 0)}
                  label={b ? `${b.totalChunks} Chunks` : '—'}
                />
              </div>
              <div className="text-[11px] text-slate-400 space-y-0.5">
                <div>
                  Unique Terms: <span className="text-slate-200">{b?.uniqueTerms ?? 0}</span> • Avg Tokens:{' '}
                  <span className="text-slate-200">{b?.avgChunkTokens ?? 0}</span>
                </div>
                <div>
                  Params: k1=<span className="text-slate-200">{b?.defaultK1 ?? 1.5}</span>, b=
                  <span className="text-slate-200">{b?.defaultB ?? 0.75}</span>
                </div>
              </div>
            </div>
          </div>

          {/* 9. PDF Text Extraction & Document Breakdown */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/55 p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-white flex items-center space-x-2">
                <FileText className="w-4 h-4 text-cyan-400" />
                <span>9. PDF Text Extraction &amp; Indexing Summary</span>
              </span>
              <span className="text-[11px] text-slate-400">
                {d ? `${d.bm25Indexed}/${d.total} BM25 Searchable • ${d.textIndexed}/${d.total} Vector Indexed` : '—'}
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 text-center">
              <div className="rounded-lg bg-slate-950 border border-slate-800 p-2">
                <div className="text-[10px] text-slate-500">Total PDFs</div>
                <div className="text-sm font-bold text-white">{d?.total ?? 0}</div>
              </div>
              <div className="rounded-lg bg-slate-950 border border-slate-800 p-2">
                <div className="text-[10px] text-slate-500">BM25 Searchable</div>
                <div className="text-sm font-bold text-cyan-300">{d?.bm25Indexed ?? 0}</div>
              </div>
              <div className="rounded-lg bg-slate-950 border border-slate-800 p-2">
                <div className="text-[10px] text-slate-500">Embeds Pending</div>
                <div className="text-sm font-bold text-amber-300">{d?.embeddingsPending ?? 0}</div>
              </div>
              <div className="rounded-lg bg-slate-950 border border-slate-800 p-2">
                <div className="text-[10px] text-slate-500">
                  {vs?.activeProvider === 'pinecone'
                    ? 'Pinecone Vectors'
                    : vs?.activeProvider === 'qdrant'
                      ? 'Qdrant Vectors'
                      : 'Stored Vectors'}
                </div>
                <div className="text-sm font-bold text-emerald-400">{d?.totalVectors ?? 0}</div>
              </div>
              <div className="rounded-lg bg-slate-950 border border-slate-800 p-2">
                <div className="text-[10px] text-slate-500">Multimodal Ready</div>
                <div className="text-sm font-bold text-blue-300">{d?.multimodalComplete ?? 0}</div>
              </div>
              <div className="rounded-lg bg-slate-950 border border-slate-800 p-2">
                <div className="text-[10px] text-slate-500">Failed Docs</div>
                <div className="text-sm font-bold text-red-400">{d?.failed ?? 0}</div>
              </div>
            </div>
          </div>

          {/* 10. Pending Indexing Tasks */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/55 p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-white">10. Pending Indexing &amp; Recovery Tasks</span>
              <div className="flex items-center space-x-2">
                {onSyncPendingVectors && vs?.connected && d && d.total > 0 && (
                  <button
                    type="button"
                    disabled={isSyncingVectors}
                    onClick={async () => {
                      setIsSyncingVectors(true);
                      setSyncFeedback(null);
                      const res = await onSyncPendingVectors();
                      setIsSyncingVectors(false);
                      setSyncFeedback({
                        ok: res.ok,
                        message: res.ok
                          ? res.queuedCount
                            ? `Queued ${res.queuedCount} document(s) for 768d vector indexing.`
                            : 'All uploaded documents are already synced with the active 768d vector index.'
                          : res.error || 'Failed to sync documents.',
                      });
                    }}
                    className="px-2.5 py-1 rounded-lg bg-cyan-600/20 hover:bg-cyan-600/30 border border-cyan-500/30 text-cyan-300 text-[10px] font-medium disabled:opacity-50"
                  >
                    {isSyncingVectors ? 'Syncing...' : 'Sync Docs to Vector DB'}
                  </button>
                )}
                <span className="text-[11px] text-slate-400">
                  {pendingJobs.length === 0 ? 'All uploaded documents completed' : `${pendingJobs.length} pending`}
                </span>
              </div>
            </div>
            {syncFeedback && (
              <div className={`text-[10px] ${syncFeedback.ok ? 'text-emerald-300' : 'text-red-300'}`}>
                {syncFeedback.message}
              </div>
            )}
            {pendingJobs.length === 0 ? (
              <p className="text-[11px] text-emerald-400/90">
                No pending indexing tasks remain.
              </p>
            ) : (
              <div className="space-y-2">
                {pendingJobs.map((job) => (
                  <div
                    key={job.docId}
                    className="rounded-lg bg-slate-950 border border-slate-800 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="font-medium text-white truncate">{job.docName}</div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                        <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                          Status: {job.status}
                        </span>
                        {job.pendingStages.map((s) => (
                          <span
                            key={s}
                            className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/25"
                          >
                            Pending: {s}
                          </span>
                        ))}
                      </div>
                      {job.error && (
                        <p className="text-[11px] text-red-300/90 break-words">{job.error}</p>
                      )}
                    </div>
                    <div className="flex items-center space-x-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          onRetryDoc(job.docId, 'resume');
                          onClose();
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-cyan-600/20 hover:bg-cyan-600/30 border border-cyan-500/30 text-cyan-300 text-[11px] font-medium flex items-center space-x-1"
                      >
                        <PlayCircle className="w-3.5 h-3.5" />
                        <span>Resume</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
