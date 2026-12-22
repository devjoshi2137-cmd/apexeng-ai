import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronRight,
  Cpu,
  ExternalLink,
  Eye,
  FileText,
  Globe,
  Layers,
  Link2,
  Loader2,
  Menu,
  Moon,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Upload,
  Video,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { ConfigDiagnosticsModal } from './components/ConfigDiagnosticsModal';
import { EquationFormulaView, MathBlock, renderInlineWithMath } from './components/MathRenderer';
import { PdfViewer } from './components/PdfViewer';
import {
  DEFAULT_PIPELINE_CONFIG,
  DEFAULT_RETRIEVAL_CONFIG,
  RetrievalSettingsModal,
} from './components/RetrievalSettingsModal';
import { SourceEvidencePanel } from './components/SourceEvidencePanel';
import { UploadView } from './components/UploadView';
import { VaultView } from './components/VaultView';
import type {
  ChatMessage,
  EngineeringDoc,
  HealthStatus,
  IndexingMode,
  NormalizedBoundingBox,
  PipelinePerformanceConfig,
  RetrievalConfig,
} from './types';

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

function parseMarkdownTableCells(line: string): string[] {
  const cleaned = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return cleaned.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, '|').trim());
}

function isMarkdownTableSeparator(line: string): boolean {
  const cells = parseMarkdownTableCells(line);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function renderFormattedText(text: string): React.ReactNode {
  // Handle multi-line $$...$$ and \[...\] display equations cleanly before line-by-line markdown parsing
  const blockSegments = text.split(/(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\])/g);

  return blockSegments.flatMap<React.ReactNode>((seg, segIdx) => {
    if (
      (seg.startsWith('$$') && seg.endsWith('$$') && seg.length > 4) ||
      (seg.startsWith('\\[') && seg.endsWith('\\]') && seg.length > 4)
    ) {
      return [<MathBlock key={`mb-${segIdx}`} latex={seg} />];
    }

    const lines = seg.split('\n');
    const nodes: React.ReactNode[] = [];
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const key = `${segIdx}-${idx}`;
      const trimmed = line.trim();
      if (!trimmed) {
        nodes.push(<div key={key} className="h-2" />);
        continue;
      }

      // Render Markdown Tables (| Col1 | Col2 |) cleanly
      if (
        trimmed.startsWith('|') &&
        trimmed.endsWith('|') &&
        idx + 1 < lines.length &&
        isMarkdownTableSeparator(lines[idx + 1])
      ) {
        const headers = parseMarkdownTableCells(trimmed);
        const bodyRows: string[][] = [];
        let cursor = idx + 2;
        while (cursor < lines.length) {
          const rowLine = lines[cursor].trim();
          if (!rowLine.startsWith('|') || !rowLine.includes('|')) break;
          bodyRows.push(parseMarkdownTableCells(rowLine));
          cursor++;
        }
        idx = cursor - 1;
        nodes.push(
          <div key={key} className="my-2.5 overflow-x-auto rounded-xl border border-slate-700/70 bg-slate-950/60">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="bg-slate-900/90 border-b border-slate-700/80 text-amber-300">
                <tr>
                  {headers.map((h, hi) => (
                    <th key={hi} className="px-3 py-2 font-semibold whitespace-nowrap">
                      {renderInlineWithMath(h)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 text-slate-200">
                {bodyRows.map((row, ri) => (
                  <tr key={ri} className="hover:bg-slate-900/50 transition-colors">
                    {headers.map((_, ci) => (
                      <td key={ci} className="px-3 py-2 align-top">
                        {renderInlineWithMath(row[ci] ?? '')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
        continue;
      }

      if (trimmed.startsWith('#### ')) {
        nodes.push(
          <h5 key={key} className="text-xs font-semibold uppercase tracking-wider text-cyan-300 mt-2 mb-0.5">
            {renderInlineWithMath(trimmed.slice(5))}
          </h5>
        );
        continue;
      }
      if (trimmed.startsWith('### ')) {
        nodes.push(
          <h4 key={key} className="text-sm font-semibold text-cyan-300 mt-2.5 mb-1">
            {renderInlineWithMath(trimmed.slice(4))}
          </h4>
        );
        continue;
      }
      if (trimmed.startsWith('## ')) {
        nodes.push(
          <h3 key={key} className="text-base font-bold text-white mt-2.5 mb-1">
            {renderInlineWithMath(trimmed.slice(3))}
          </h3>
        );
        continue;
      }
      if (trimmed.startsWith('- ') || trimmed.startsWith('* ') || trimmed.startsWith('• ')) {
        nodes.push(
          <div key={key} className="flex items-start space-x-2 pl-1">
            <span className="text-cyan-400 mt-2 w-1.5 h-1.5 rounded-full bg-cyan-400 shrink-0" />
            <span className="flex-1">{renderInlineWithMath(trimmed.slice(2))}</span>
          </div>
        );
        continue;
      }
      const numMatch = trimmed.match(/^(\d+)\.\s+(.+)$/);
      if (numMatch) {
        nodes.push(
          <div key={key} className="flex items-start space-x-2 pl-1">
            <span className="text-cyan-400 font-mono text-xs font-semibold mt-0.5 shrink-0">
              {numMatch[1]}.
            </span>
            <span className="flex-1">{renderInlineWithMath(numMatch[2])}</span>
          </div>
        );
        continue;
      }

      nodes.push(<p key={key}>{renderInlineWithMath(line)}</p>);
    }
    return nodes;
  });
}

const SUGGESTED_ENGINEERING_QUERIES = [
  'Summarize the key technical specifications, material grades, and operating limits.',
  'Explain the engineering diagrams and component flow paths shown in the PDF.',
  'Extract all tolerance values, safety factors, and numerical ratings from tables or charts.',
  'Compare the text explanation with any diagrams or figures in the uploaded documents.',
];

export default function App() {
  const [activeTab, setActiveTab] = useState<'agent' | 'vault' | 'upload'>('agent');
  const [documents, setDocuments] = useState<EngineeringDoc[]>([]);
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>([]);
  const [sidebarSearch, setSidebarSearch] = useState<string>('');
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState<boolean>(false);

  const [queryMode, setQueryMode] = useState<string>('Comprehensive Answer');
  const [promptInput, setPromptInput] = useState<string>('');
  const [isQuerying, setIsQuerying] = useState<boolean>(false);
  const [isSidebarUploading, setIsSidebarUploading] = useState<boolean>(false);
  const [youtubeUrlInput, setYoutubeUrlInput] = useState<string>('');
  const [isImportingYoutube, setIsImportingYoutube] = useState<boolean>(false);
  const [youtubeImportError, setYoutubeImportError] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [serverOffline, setServerOffline] = useState<boolean>(false);

  const [previewDoc, setPreviewDoc] = useState<EngineeringDoc | null>(null);
  const [previewTargetPage, setPreviewTargetPage] = useState<number | undefined>(undefined);
  const [previewHighlightBox, setPreviewHighlightBox] = useState<
    (NormalizedBoundingBox & { pageNumber?: number; label?: string }) | null
  >(null);
  const [lastInspectedMessageId, setLastInspectedMessageId] = useState<string | null>(null);

  const [retrievalConfig, setRetrievalConfig] = useState<RetrievalConfig>(DEFAULT_RETRIEVAL_CONFIG);
  const [pipelineConfig, setPipelineConfig] =
    useState<PipelinePerformanceConfig>(DEFAULT_PIPELINE_CONFIG);
  const [showSettingsModal, setShowSettingsModal] = useState<boolean>(false);
  const [showDiagnosticsModal, setShowDiagnosticsModal] = useState<boolean>(false);
  const [isProbingHealth, setIsProbingHealth] = useState<boolean>(false);
  const [health, setHealth] = useState<HealthStatus | null>(null);

  const [chatHistory, setChatHistory] = useState<ChatMessage[]>([]);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = window.localStorage.getItem('apexeng_theme');
      return saved === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      window.localStorage.setItem('apexeng_theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const messageRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const fetchDocuments = async () => {
    try {
      const res = await fetch('/api/documents');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.success && Array.isArray(data.documents)) {
        setDocuments(data.documents);
        setServerOffline(false);
        setPreviewDoc((prev) =>
          prev ? data.documents.find((d: EngineeringDoc) => d.id === prev.id) || null : null
        );
      }
    } catch {
      setServerOffline(true);
    }
  };

  const fetchHealth = async (forceProbe = false) => {
    if (forceProbe) setIsProbingHealth(true);
    try {
      const res = await fetch(forceProbe ? '/api/health?probe=1' : '/api/health');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.success) {
        setHealth(data);
        setServerOffline(false);
      }
    } catch {
      setHealth(null);
      setServerOffline(true);
    } finally {
      if (forceProbe) setIsProbingHealth(false);
    }
  };

  useEffect(() => {
    void fetchDocuments();
    void fetchHealth(true);
  }, []);

  const hasProcessingDocs = useMemo(
    () =>
      documents.some(
        (d) => PROCESSING_STATUSES.has(d.status) || d.multimodalStatus === 'processing'
      ),
    [documents]
  );

  useEffect(() => {
    if (!hasProcessingDocs) return;
    let tick = 0;
    const timer = setInterval(() => {
      tick += 1;
      void fetchDocuments();
      if (tick % 4 === 0) {
        void fetchHealth();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [hasProcessingDocs]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [chatHistory, isQuerying]);

  const indexedDocsCount = useMemo(
    () =>
      documents.filter(
        (d) => d.status === 'indexed' || d.status === 'text_indexed' || d.textIndexed || d.bm25Indexed
      ).length,
    [documents]
  );

  const filteredSidebarDocs = useMemo(() => {
    if (!sidebarSearch.trim()) return documents;
    const q = sidebarSearch.toLowerCase();
    return documents.filter(
      (d) => d.name.toLowerCase().includes(q) || d.category.toLowerCase().includes(q)
    );
  }, [documents, sidebarSearch]);

  const openDocumentSource = (params: {
    docId: string;
    pageNumber: number;
    bbox?: NormalizedBoundingBox;
    label?: string;
    messageId?: string;
  }) => {
    const found = documents.find((d) => d.id === params.docId);
    if (!found) return;
    setPreviewDoc(found);
    setPreviewTargetPage(params.pageNumber || 1);
    setPreviewHighlightBox(
      params.bbox
        ? { ...params.bbox, pageNumber: params.pageNumber, label: params.label }
        : null
    );
    if (params.messageId) {
      setLastInspectedMessageId(params.messageId);
    }
  };

  const handleBackToAnswer = () => {
    if (!lastInspectedMessageId) return;
    const el = messageRefs.current[lastInspectedMessageId];
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const handleSidebarFileUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setIsSidebarUploading(true);
    setBannerError(null);

    try {
      const formData = new FormData();
      Array.from(files).forEach((file) => formData.append('files', file));
      formData.append('category', 'Engineering Specifications');
      formData.append('pipelineConfig', JSON.stringify(pipelineConfig));

      const res = await fetch('/api/documents/upload', {
        method: 'POST',
        body: formData,
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || `Upload failed (${res.status})`);
      }

      const added: EngineeringDoc[] = data.documents || (data.document ? [data.document] : []);
      if (added.length > 0) {
        setDocuments((prev) => [...added, ...prev]);
        setSelectedDocIds((prev) => Array.from(new Set([...prev, ...added.map((d) => d.id)])));
        setPreviewDoc(added[0]);
        setPreviewTargetPage(1);
        setPreviewHighlightBox(null);
        setActiveTab('agent');
      }

      if (data.errors?.length > 0) {
        setBannerError(
          data.errors
            .map((e: { fileName: string; error: string }) => `${e.fileName}: ${e.error}`)
            .join('; ')
        );
      }
      void fetchHealth();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'PDF upload failed');
    } finally {
      setIsSidebarUploading(false);
    }
  };

  const handleImportYoutubeLink = async () => {
    const trimmed = youtubeUrlInput.trim();
    if (!trimmed || isImportingYoutube) return;
    setIsImportingYoutube(true);
    setYoutubeImportError(null);
    setBannerError(null);

    try {
      const res = await fetch('/api/documents/import-youtube', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        if (res.status === 409 && data.duplicates?.[0]?.existingDocId) {
          const existingId = data.duplicates[0].existingDocId as string;
          setSelectedDocIds((prev) => Array.from(new Set([...prev, existingId])));
        }
        throw new Error(data.error || `Failed to import link (${res.status})`);
      }

      const added: EngineeringDoc[] = data.documents || (data.document ? [data.document] : []);
      if (added.length > 0) {
        setDocuments((prev) => [...added, ...prev]);
        setSelectedDocIds((prev) => Array.from(new Set([...prev, ...added.map((d) => d.id)])));
        setPreviewDoc(added[0]);
        setPreviewTargetPage(1);
        setPreviewHighlightBox(null);
        setActiveTab('agent');
      }
      setYoutubeUrlInput('');
      void fetchHealth();
    } catch (err) {
      setYoutubeImportError(err instanceof Error ? err.message : 'Failed to import YouTube link');
    } finally {
      setIsImportingYoutube(false);
    }
  };

  const handleDeleteDoc = async (id: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setBannerError(null);
    try {
      const res = await fetch(`/api/documents/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to delete document');
      }
      setDocuments((prev) => prev.filter((d) => d.id !== id));
      setSelectedDocIds((prev) => prev.filter((docId) => docId !== id));
      if (previewDoc?.id === id) setPreviewDoc(null);
      if (data.vectorCleanupWarning) {
        setBannerError(`Document removed, with Qdrant cleanup note: ${data.vectorCleanupWarning}`);
      }
      void fetchHealth();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Delete error');
    }
  };

  const handleReindexDoc = async (
    id: string,
    mode: IndexingMode = 'resume'
  ) => {
    setBannerError(null);
    try {
      const res = await fetch(`/api/documents/${encodeURIComponent(id)}/reindex`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, pipelineConfig }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to trigger reindex');
      await fetchDocuments();
      void fetchHealth(true);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Reindex error');
    }
  };

  const handleCancelDoc = async (id: string) => {
    setBannerError(null);
    try {
      const res = await fetch(`/api/documents/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to cancel indexing');
      await fetchDocuments();
      void fetchHealth(true);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Cancel error');
    }
  };

  const handleRunQuery = async (customPrompt?: string) => {
    const textToSend = (customPrompt ?? promptInput).trim();
    if (!textToSend || isQuerying) return;

    setActiveTab('agent');
    setIsQuerying(true);
    setBannerError(null);

    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      type: 'user',
      prompt: textToSend,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };

    const conversationHistory = chatHistory
      .filter((m) => m.type === 'user' || m.type === 'assistant')
      .slice(-6)
      .map((m) => ({
        role: m.type as 'user' | 'assistant',
        text: (m.type === 'user' ? m.prompt || '' : m.result?.answer || '').slice(0, 400),
      }))
      .filter((m) => m.text.trim().length > 0);

    setChatHistory((prev) => [...prev, userMsg]);
    if (!customPrompt) setPromptInput('');

    try {
      const res = await fetch('/api/rag/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: textToSend,
          selectedDocIds,
          queryMode,
          retrievalConfig,
          conversationHistory,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || `Query failed with HTTP ${res.status}`);
      }

      setChatHistory((prev) => [
        ...prev,
        {
          id: `assistant-${Date.now()}`,
          type: 'assistant',
          result: data.result,
          diagnostics: data.diagnostics,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        },
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to execute Multimodal Hybrid RAG query';
      setChatHistory((prev) => [
        ...prev,
        {
          id: `err-${Date.now()}`,
          type: 'error',
          errorMessage: msg,
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        },
      ]);
    } finally {
      setIsQuerying(false);
    }
  };

  const handleSaveGeminiKey = async (apiKey: string): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch('/api/config/gemini-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        return { ok: false, error: data.error || `Validation failed (${res.status})` };
      }
      await fetchHealth(true);
      await fetchDocuments();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Request failed' };
    }
  };

  const handleSavePineconeConfig = async (params: {
    apiKey?: string;
    indexName: string;
    host?: string;
    namespace?: string;
  }): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch('/api/config/pinecone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        return { ok: false, error: data.error || `Pinecone connection failed (${res.status})` };
      }
      await fetchHealth(true);
      await fetchDocuments();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Request failed' };
    }
  };

  const handleSyncPendingVectors = async (): Promise<{
    ok: boolean;
    queuedCount?: number;
    error?: string;
  }> => {
    try {
      const res = await fetch('/api/vectors/sync-pending', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.success) {
        return { ok: false, error: data.error || `Sync failed (${res.status})` };
      }
      await fetchDocuments();
      await fetchHealth();
      return { ok: true, queuedCount: data.queuedCount };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Request failed' };
    }
  };

  const handleSaveQdrantConfig = async (params: {
    url: string;
    apiKey?: string;
    collection?: string;
  }): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch('/api/config/qdrant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        return { ok: false, error: data.error || `Qdrant connection failed (${res.status})` };
      }
      await fetchHealth(true);
      await fetchDocuments();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Request failed' };
    }
  };

  const toggleDocSelection = (id: string) => {
    setSelectedDocIds((prev) =>
      prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
    );
  };

  const isSystemHealthy =
    !serverOffline &&
    health?.gemini?.state === 'CONNECTED' &&
    Boolean(health?.vectorStore?.connected || health?.pinecone?.connected || health?.qdrant?.connected);

  const systemStatusLabel = serverOffline || !health
    ? 'Offline'
    : isSystemHealthy
      ? 'Ready'
      : 'Check Setup';

  const renderSidebarContent = () => (
    <>
      <div className="flex items-center justify-between shrink-0">
        <div className="flex items-center space-x-2">
          <Layers className="w-4 h-4 text-amber-400" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            Document Scope
          </h2>
        </div>
        <div className="flex items-center space-x-2 text-[11px]">
          <button
            type="button"
            onClick={() =>
              setSelectedDocIds(
                documents
                  .filter(
                    (d) =>
                      d.status === 'indexed' ||
                      d.status === 'text_indexed' ||
                      d.textIndexed ||
                      d.bm25Indexed
                  )
                  .map((d) => d.id)
              )
            }
            className="text-amber-400 hover:text-amber-300 hover:underline"
          >
            Select All
          </button>
          {selectedDocIds.length > 0 && (
            <button
              type="button"
              onClick={() => setSelectedDocIds([])}
              className="text-slate-400 hover:text-slate-200"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      <button
        type="button"
        disabled={isSidebarUploading}
        onClick={() => fileInputRef.current?.click()}
        className="w-full py-2.5 px-3 rounded-xl btn-amber-copper disabled:opacity-60 text-xs font-semibold flex items-center justify-center space-x-2 cursor-pointer shrink-0"
      >
        {isSidebarUploading ? (
          <>
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>Uploading PDF(s)...</span>
          </>
        ) : (
          <>
            <Upload className="w-3.5 h-3.5" />
            <span>Upload PDF / Excel / Diagram</span>
          </>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept=".pdf,application/pdf,.xlsx,.xls,.xlsm,.xlsb,.csv,.tsv,.ods,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv,text/tab-separated-values,application/vnd.oasis.opendocument.spreadsheet,.png,.jpg,.jpeg,.webp,.bmp,.gif,image/png,image/jpeg,image/webp,image/bmp,image/gif"
          multiple
          className="hidden"
          onChange={(e) => {
            void handleSidebarFileUpload(e.target.files);
            e.target.value = '';
          }}
        />
      </button>

      {/* Import YouTube Video Link Box directly below the Upload button */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleImportYoutubeLink();
        }}
        className="rounded-xl border border-slate-800/90 bg-slate-900/65 p-2.5 space-y-2 shrink-0"
      >
        <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-slate-400">
          <span className="flex items-center space-x-1.5">
            <Video className="w-3.5 h-3.5 text-red-400" />
            <span>Import YouTube Link</span>
          </span>
        </div>
        <input
          type="url"
          value={youtubeUrlInput}
          onChange={(e) => {
            setYoutubeUrlInput(e.target.value);
            if (youtubeImportError) setYoutubeImportError(null);
          }}
          placeholder="Paste YouTube video link (https://youtu.be/...)"
          disabled={isImportingYoutube}
          className="w-full glass-input rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:border-amber-500/70 transition-colors"
        />
        {youtubeImportError && (
          <p className="text-[11px] text-red-300 leading-snug">{youtubeImportError}</p>
        )}
        <button
          type="submit"
          disabled={isImportingYoutube || !youtubeUrlInput.trim()}
          className="w-full py-2 px-3 rounded-lg bg-slate-800/90 hover:bg-slate-700/90 disabled:opacity-50 border border-slate-700/80 hover:border-amber-500/50 text-xs font-semibold text-amber-300 flex items-center justify-center space-x-1.5 cursor-pointer transition-colors"
        >
          {isImportingYoutube ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>Uploading link...</span>
            </>
          ) : (
            <>
              <Link2 className="w-3.5 h-3.5" />
              <span>upload link here</span>
            </>
          )}
        </button>
      </form>

      <div className="relative shrink-0">
        <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
        <input
          type="text"
          value={sidebarSearch}
          onChange={(e) => setSidebarSearch(e.target.value)}
          placeholder="Search uploaded PDFs..."
          className="w-full glass-input rounded-xl pl-8 pr-3 py-2 text-xs focus:outline-none focus:border-amber-500/70 transition-colors"
        />
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto space-y-2 pr-1">
        {filteredSidebarDocs.length === 0 ? (
          <div className="text-center py-8 px-3 text-xs text-slate-500 border border-dashed border-slate-800 rounded-xl">
            {documents.length === 0
              ? 'No PDFs uploaded yet. Upload an engineering PDF to ask technical questions.'
              : 'No documents match your filter.'}
          </div>
        ) : (
          filteredSidebarDocs.map((doc) => {
            const isSelected = selectedDocIds.includes(doc.id);
            const isPreviewing = previewDoc?.id === doc.id;
            const isProcessing = PROCESSING_STATUSES.has(doc.status);

            return (
              <div
                key={doc.id}
                onClick={() => toggleDocSelection(doc.id)}
                className={`p-3 rounded-xl border transition-all cursor-pointer group ${
                  isSelected
                    ? 'bg-amber-500/12 border-amber-500/50 shadow-md shadow-amber-950/30'
                    : 'glass-subcard'
                } ${isPreviewing ? 'ring-1 ring-amber-400/70' : ''}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start space-x-2.5 min-w-0 flex-1">
                    <div
                      className={`p-2 rounded-lg shrink-0 mt-0.5 ${
                        isSelected
                          ? 'btn-amber-copper'
                          : 'bg-slate-800/80 text-slate-400 group-hover:text-amber-300'
                      }`}
                    >
                      <FileText className="w-3.5 h-3.5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <h3 className="text-xs font-medium text-white truncate" title={doc.name}>
                        {doc.name}
                      </h3>
                      <div className="text-[10px] text-slate-400 mt-0.5">
                        {doc.size} •{' '}
                        {doc.fileKind === 'youtube' || Boolean(doc.youtubeVideoId)
                          ? doc.durationSeconds
                            ? `${Math.floor(doc.durationSeconds / 60)}:${String(doc.durationSeconds % 60).padStart(2, '0')} • ${doc.pageCount || 1} segs`
                            : `${doc.pageCount || 1} segs`
                          : doc.pageCount
                            ? doc.fileKind === 'spreadsheet' || /\.(xlsx|xls|xlsm|xlsb|csv|tsv|ods)$/i.test(doc.name)
                              ? `${doc.pageCount} sheet${doc.pageCount === 1 ? '' : 's'}`
                              : `${doc.pageCount} pgs`
                            : 'parsing...'}
                        {doc.visualAssetCount > 0 ? ` • ${doc.visualAssetCount} figs` : ''}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center space-x-0.5 shrink-0">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setPreviewDoc(doc);
                        setPreviewTargetPage(1);
                        setPreviewHighlightBox(null);
                        setMobileSidebarOpen(false);
                      }}
                      className="p-1.5 text-amber-400 hover:bg-amber-500/15 rounded-lg transition-colors"
                      title="Open integrated PDF reader"
                    >
                      <Eye className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => handleDeleteDoc(doc.id, e)}
                      className="p-1.5 text-slate-500 hover:text-red-400 hover:bg-red-500/10 rounded-lg transition-colors"
                      title="Delete PDF and vectors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <div className="mt-2 flex items-center justify-between text-[10px]">
                  {doc.status === 'indexed' && (
                    <div className="flex items-center justify-between w-full gap-2">
                      <span className="inline-flex items-center space-x-1 text-emerald-400 font-medium truncate">
                        <CheckCircle2 className="w-3 h-3 shrink-0" />
                        <span className="truncate">
                          Ready ({doc.chunkCount} sections)
                        </span>
                      </span>
                    </div>
                  )}
                  {doc.status === 'text_indexed' && (
                    <div className="flex items-center justify-between w-full gap-2">
                      <span className="inline-flex items-center space-x-1 text-cyan-300 font-medium truncate">
                        {doc.multimodalStatus === 'processing' ? (
                          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                        ) : doc.textIndexed || !doc.stageErrors?.embeddingsGenerated ? (
                          <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                        ) : (
                          <AlertTriangle className="w-3 h-3 text-amber-400 shrink-0" />
                        )}
                        <span className="truncate">
                          {doc.textIndexed
                            ? doc.textChunkCount > 0 &&
                              doc.embeddedChunkCount > 0 &&
                              doc.embeddedChunkCount < doc.textChunkCount
                              ? `Indexing (${Math.round((doc.embeddedChunkCount / doc.textChunkCount) * 100)}%)`
                              : `Ready (${doc.chunkCount} sections)`
                            : doc.stageErrors?.embeddingsGenerated &&
                                !/rate limit|daily.*(?:limit|quota)|cooldown/i.test(
                                  doc.stageErrors.embeddingsGenerated.message || ''
                                )
                              ? 'Partial Index'
                              : `Ready (${doc.chunkCount} sections)`}
                        </span>
                      </span>
                      {(doc.multimodalStatus === 'failed' ||
                        Boolean(doc.stageErrors?.embeddingsGenerated) ||
                        (Boolean(health?.gemini.configured) && !doc.textIndexed)) && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleReindexDoc(doc.id, 'resume');
                          }}
                          className="text-cyan-400 hover:underline shrink-0"
                        >
                          Resume
                        </button>
                      )}
                    </div>
                  )}
                  {isProcessing && (
                    <div className="flex items-center justify-between w-full gap-2">
                      <span className="inline-flex items-center space-x-1 text-cyan-300 font-medium truncate">
                        <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                        <span className="truncate">
                          {doc.metrics?.stageLabel || doc.status.replace(/_/g, ' ')} ({doc.progress}%)
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleCancelDoc(doc.id);
                        }}
                        className="text-amber-300 hover:underline shrink-0"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                  {doc.status === 'cancelled' && (
                    <div className="flex items-center justify-between w-full">
                      <span className="text-slate-400 font-medium">Paused ({doc.progress}%)</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleReindexDoc(doc.id, 'resume');
                        }}
                        className="text-cyan-400 hover:underline shrink-0"
                      >
                        Resume
                      </button>
                    </div>
                  )}
                  {doc.status === 'ocr_required' && (
                    <span className="inline-flex items-center space-x-1 text-amber-400 font-medium">
                      <AlertTriangle className="w-3 h-3" />
                      <span>OCR Required</span>
                    </span>
                  )}
                  {doc.status === 'failed' && (
                    <div className="flex items-center justify-between w-full">
                      <span
                        className="inline-flex items-center space-x-1 text-red-400 font-medium truncate"
                        title={doc.error || doc.statusMessage}
                      >
                        <XCircle className="w-3 h-3 shrink-0" />
                        <span className="truncate">Indexing Failed</span>
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleReindexDoc(doc.id, 'resume');
                        }}
                        className="text-cyan-400 hover:underline shrink-0 ml-1"
                      >
                        Resume
                      </button>
                    </div>
                  )}
                </div>

                {isProcessing && (
                  <div className="mt-1.5 w-full h-1 rounded-full bg-slate-800 overflow-hidden">
                    <div
                      className="h-full bg-gradient-to-r from-cyan-500 to-blue-500 transition-all duration-300"
                      style={{ width: `${doc.progress}%` }}
                    />
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </>
  );

  return (
    <div className="h-dvh w-screen overflow-hidden flex flex-col app-ambient-bg font-sans selection:bg-amber-500/30 selection:text-amber-100">
      {/* Fixed Top Header */}
      <header className="glass-header px-4 sm:px-6 py-2.5 flex items-center justify-between gap-3 shrink-0 z-30">
        <div className="flex items-center space-x-2.5 min-w-0">
          <button
            type="button"
            onClick={() => setMobileSidebarOpen((v) => !v)}
            className="lg:hidden p-2 rounded-lg bg-slate-900 border border-slate-800 text-slate-300 hover:text-white"
            title="Toggle documents sidebar"
          >
            <Menu className="w-4 h-4" />
          </button>

          <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl btn-amber-copper flex items-center justify-center shrink-0">
            <Cpu className="w-4 h-4 sm:w-5 sm:h-5 text-white keep-white-ink" />
          </div>
          <div className="min-w-0">
            <h1 className="font-bold text-sm sm:text-base tracking-tight text-white whitespace-nowrap">
              ApexEng AI
            </h1>
            <p className="hidden sm:block text-[11px] text-slate-400 truncate">
              Engineering Document Intelligence
            </p>
          </div>
        </div>

        {/* Navigation Tabs */}
        <nav className="flex items-center space-x-1 glass-subcard p-1 rounded-xl shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('agent')}
            className={`px-2.5 sm:px-3.5 py-1.5 rounded-lg text-[11px] sm:text-xs font-medium transition-all flex items-center space-x-1.5 ${
              activeTab === 'agent'
                ? 'btn-amber-copper'
                : 'text-slate-400 hover:text-white hover:bg-white/[0.05]'
            }`}
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>Assistant</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('vault')}
            className={`px-2.5 sm:px-3.5 py-1.5 rounded-lg text-[11px] sm:text-xs font-medium transition-all flex items-center space-x-1.5 ${
              activeTab === 'vault'
                ? 'btn-amber-copper'
                : 'text-slate-400 hover:text-white hover:bg-white/[0.05]'
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span>Library ({documents.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('upload')}
            className={`px-2.5 sm:px-3.5 py-1.5 rounded-lg text-[11px] sm:text-xs font-medium transition-all flex items-center space-x-1.5 ${
              activeTab === 'upload'
                ? 'btn-amber-copper'
                : 'text-slate-400 hover:text-white hover:bg-white/[0.05]'
            }`}
          >
            <Upload className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Upload PDF</span>
          </button>
        </nav>

        {/* Theme Switcher & Minimal Status Pill */}
        <div className="flex items-center space-x-2 shrink-0">
          <button
            type="button"
            onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
            className="flex items-center justify-center p-2 rounded-xl glass-subcard text-amber-400 hover:text-amber-300 transition-colors"
            title={theme === 'dark' ? 'Switch to Light Blueprint Theme' : 'Switch to Midnight Navy Theme'}
            aria-label={theme === 'dark' ? 'Switch to Light Theme' : 'Switch to Dark Theme'}
          >
            {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>

          <button
            type="button"
            onClick={() => {
              setShowDiagnosticsModal(true);
              void fetchHealth(true);
            }}
            className="hidden sm:flex items-center space-x-2 text-xs px-3 py-1.5 rounded-xl glass-subcard text-slate-300 hover:text-white font-medium transition-colors"
            title="View connection status and configuration"
          >
            <span
              className={`w-2 h-2 rounded-full ${
                serverOffline || !health
                  ? 'bg-red-400'
                  : isSystemHealthy
                    ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]'
                    : 'bg-amber-400'
              }`}
            />
            <span className="hidden md:inline text-[11px]">{systemStatusLabel}</span>
          </button>
        </div>
      </header>

      {/* Server / API Configuration / Upload Error Banner */}
      {(serverOffline || bannerError) && (
        <div className="bg-red-950/75 border-b border-red-500/35 px-4 py-2 flex items-center justify-between text-xs text-red-200 shrink-0">
          <div className="flex items-center space-x-2 min-w-0">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span className="truncate">
              {serverOffline
                ? 'Server unavailable: cannot reach backend API. Verify the Express server is running.'
                : bannerError}
            </span>
          </div>
          {bannerError && !serverOffline && (
            <button
              type="button"
              onClick={() => setBannerError(null)}
              className="text-red-300 hover:text-white ml-2 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Main Viewport Container */}
      <div className="flex-1 min-h-0 flex overflow-hidden relative">
        <aside className="hidden lg:flex w-80 glass-sidebar p-4 flex-col space-y-3.5 shrink-0 min-h-0 overflow-hidden">
          {renderSidebarContent()}
        </aside>

        {mobileSidebarOpen && (
          <div className="fixed inset-0 z-40 lg:hidden flex">
            <div
              className="fixed inset-0 bg-black/60 backdrop-blur-xs"
              onClick={() => setMobileSidebarOpen(false)}
            />
            <aside className="relative z-50 w-80 max-w-[85vw] h-full bg-slate-950 border-r border-slate-800 p-4 flex flex-col space-y-3.5 min-h-0 overflow-hidden">
              <div className="flex items-center justify-between pb-1 border-b border-slate-800">
                <span className="text-xs font-bold text-white">Engineering Vault</span>
                <button
                  type="button"
                  onClick={() => setMobileSidebarOpen(false)}
                  className="p-1 text-slate-400 hover:text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              {renderSidebarContent()}
            </aside>
          </div>
        )}

        <main className="flex-1 min-w-0 min-h-0 flex overflow-hidden bg-transparent">
          {activeTab === 'vault' ? (
            <div className="flex-1 min-w-0 min-h-0 flex overflow-hidden">
              <VaultView
                documents={documents}
                selectedDocIds={selectedDocIds}
                onToggleSelect={toggleDocSelection}
                onPreview={(doc) => {
                  setPreviewDoc(doc);
                  setPreviewTargetPage(1);
                  setPreviewHighlightBox(null);
                }}
                onDelete={(id) => void handleDeleteDoc(id)}
                onReindex={(id, mode) => void handleReindexDoc(id, mode)}
                onCancel={(id) => void handleCancelDoc(id)}
                onSwitchToUpload={() => setActiveTab('upload')}
              />
              {previewDoc && (
                <div className="fixed inset-0 z-40 lg:static lg:z-auto lg:w-[46%] lg:min-w-[380px] lg:max-w-[740px] min-h-0 flex flex-col overflow-hidden">
                  <PdfViewer
                    doc={previewDoc}
                    targetPage={previewTargetPage}
                    highlightBox={previewHighlightBox}
                    onClose={() => setPreviewDoc(null)}
                  />
                </div>
              )}
            </div>
          ) : activeTab === 'upload' ? (
            <UploadView
              pipelineConfig={pipelineConfig}
              onDocumentsAdded={(docs) => {
                setDocuments((prev) => [...docs, ...prev]);
                setSelectedDocIds((prev) =>
                  Array.from(new Set([...prev, ...docs.map((d) => d.id)]))
                );
                void fetchHealth();
              }}
              onOpenAgent={() => setActiveTab('agent')}
              onPreviewDoc={(doc) => {
                setPreviewDoc(doc);
                setPreviewTargetPage(1);
                setPreviewHighlightBox(null);
                setActiveTab('agent');
              }}
            />
          ) : (
            <div className="flex-1 min-w-0 min-h-0 flex overflow-hidden">
              <section className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
                {/* Independently Scrollable Chat Feed */}
                <div className="flex-1 min-h-0 overflow-y-auto p-4 md:p-6 space-y-5">
                  {chatHistory.length === 0 && (
                    <div className="max-w-3xl mx-auto my-4 rounded-2xl glass-card p-6 md:p-8 space-y-6">
                      <div className="flex items-start space-x-4">
                        <div className="w-12 h-12 rounded-2xl btn-amber-copper flex items-center justify-center shrink-0">
                          <ShieldCheck className="w-6 h-6 text-white keep-white-ink" />
                        </div>
                        <div className="space-y-1.5">
                          <h2 className="text-xl font-bold text-white tracking-tight">
                            ApexEng AI Engineering Assistant
                          </h2>
                          <p className="text-xs sm:text-sm text-slate-300/90 leading-relaxed">
                            Ask technical questions across your uploaded textbooks, standards, datasheets, and schematics. Get structured explanations, clearly formatted mathematical derivations, diagram analysis, and direct source citations.
                          </p>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                        <div className="p-3.5 rounded-xl glass-subcard">
                          <div className="font-semibold text-amber-400 mb-1">Clear Equations &amp; Theory</div>
                          <div className="text-[11px] text-slate-400 leading-relaxed">
                            Separates key engineering formulas and variables cleanly from conceptual explanations.
                          </div>
                        </div>
                        <div className="p-3.5 rounded-xl glass-subcard">
                          <div className="font-semibold text-orange-400 mb-1">Diagrams &amp; Tables</div>
                          <div className="text-[11px] text-slate-400 leading-relaxed">
                            Understands figures, schematics, plots, and engineering data tables directly from pages.
                          </div>
                        </div>
                        <div className="p-3.5 rounded-xl glass-subcard">
                          <div className="font-semibold text-emerald-400 mb-1">Page-Exact Citations</div>
                          <div className="text-[11px] text-slate-400 leading-relaxed">
                            Click any citation card to jump straight to the matching page in the built-in PDF viewer.
                          </div>
                        </div>
                      </div>

                      <div className="space-y-2.5">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                          Try Asking
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          {SUGGESTED_ENGINEERING_QUERIES.map((q, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => void handleRunQuery(q)}
                              className="text-left p-3.5 rounded-xl glass-subcard text-xs text-slate-200 flex items-center justify-between gap-2 group"
                            >
                              <span>{q}</span>
                              <ChevronRight className="w-4 h-4 text-amber-400 shrink-0 group-hover:translate-x-0.5 transition-transform" />
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}

                  {chatHistory.map((msg) => (
                    <div
                      key={msg.id}
                      ref={(el) => {
                        messageRefs.current[msg.id] = el;
                      }}
                      className={`flex flex-col ${msg.type === 'user' ? 'items-end' : 'items-start'}`}
                    >
                      {msg.type === 'user' ? (
                        <div className="btn-amber-copper px-4 py-3 rounded-2xl rounded-tr-sm max-w-2xl text-sm font-medium keep-white-ink">
                          {msg.prompt}
                        </div>
                      ) : msg.type === 'error' ? (
                        <div className="bg-red-950/45 border border-red-500/35 rounded-2xl rounded-tl-sm p-4 max-w-3xl w-full flex items-start space-x-3 text-xs text-red-200">
                          <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                          <div className="space-y-1">
                            <div className="font-semibold text-red-300">Unable to Complete Request</div>
                            <p className="text-red-200/90 leading-relaxed">{msg.errorMessage}</p>
                          </div>
                        </div>
                      ) : (
                        <div className="glass-card rounded-2xl rounded-tl-sm p-5 md:p-6 max-w-4xl w-full space-y-4">
                          {msg.result && (
                            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-white/[0.07]">
                              <div className="flex flex-wrap items-center gap-2">
                                <span
                                  className={`inline-flex items-center space-x-1.5 text-[11px] font-medium px-2.5 py-0.5 rounded-full border ${
                                    msg.result.retrievalMode === 'bm25_fallback'
                                      ? 'bg-orange-500/12 text-orange-300 border-orange-500/30'
                                      : 'bg-amber-500/12 text-amber-300 border-amber-500/30'
                                  }`}
                                >
                                  <span
                                    className={`w-1.5 h-1.5 rounded-full ${
                                      msg.result.retrievalMode === 'bm25_fallback'
                                        ? 'bg-orange-400'
                                        : 'bg-amber-400'
                                    }`}
                                  />
                                  <span>
                                    {msg.result.retrievalMode === 'bm25_fallback'
                                      ? 'Keyword Match'
                                      : 'Document Grounded Answer'}
                                  </span>
                                </span>
                                {!msg.result.informationFound && (
                                  <span className="text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-red-500/15 text-red-300 border border-red-500/30">
                                    Limited Evidence
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center space-x-1.5 text-[11px]">
                                <span className="text-slate-400">Confidence</span>
                                <span
                                  className={`font-mono font-semibold px-2 py-0.5 rounded-md bg-slate-950/60 border border-white/[0.06] ${
                                    msg.result.confidenceScore >= 0.7
                                      ? 'text-emerald-400'
                                      : msg.result.confidenceScore >= 0.42
                                      ? 'text-amber-300'
                                      : 'text-red-400'
                                  }`}
                                >
                                  {Math.round(msg.result.confidenceScore * 100)}%
                                </span>
                              </div>
                            </div>
                          )}

                          {(msg.result?.fallbackNotice || msg.result?.lowConfidenceWarning) && (
                            <div className="rounded-xl border border-amber-500/30 bg-amber-950/25 px-3 py-2 flex items-start space-x-2 text-[11px] text-amber-200/90">
                              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                              <div className="space-y-0.5">
                                {msg.result.fallbackNotice && <div>{msg.result.fallbackNotice}</div>}
                                {msg.result.lowConfidenceWarning && (
                                  <div className="text-red-300">{msg.result.lowConfidenceWarning}</div>
                                )}
                              </div>
                            </div>
                          )}

                          <div className="text-slate-200 text-sm leading-relaxed space-y-1">
                            {msg.result?.answer ? renderFormattedText(msg.result.answer) : null}
                          </div>

                          {/* Dedicated Key Equations & Formulas Block */}
                          {msg.result?.equations && msg.result.equations.length > 0 && (
                            <div className="equation-shell rounded-xl p-4 space-y-3">
                              <div className="flex items-center justify-between">
                                <div className="flex items-center space-x-2">
                                  <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                                  <h4 className="text-xs font-semibold tracking-wide text-amber-300">
                                    Key Equations &amp; Formulas
                                  </h4>
                                </div>
                                <span className="text-[11px] text-slate-400">
                                  {msg.result.equations.length} formula{msg.result.equations.length === 1 ? '' : 's'}
                                </span>
                              </div>
                              <div className="grid grid-cols-1 gap-2.5">
                                {msg.result.equations.map((eq, idx) => (
                                  <div
                                    key={idx}
                                    className="rounded-xl glass-subcard p-3.5 space-y-1.5"
                                  >
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="text-xs font-semibold text-amber-300">
                                        {eq.name || `Equation ${idx + 1}`}
                                      </span>
                                      {eq.sourcePage && (
                                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/12 text-amber-300 border border-amber-500/25 font-medium">
                                          {eq.sourcePage}
                                        </span>
                                      )}
                                    </div>
                                    <EquationFormulaView formula={eq.formula} />
                                    {eq.meaning && (
                                      <div className="text-[11px] text-slate-300/90 leading-relaxed">
                                        {renderInlineWithMath(eq.meaning)}
                                      </div>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {msg.result?.visualLimitations && (
                            <div className="rounded-xl glass-subcard p-3 flex items-start space-x-2 text-xs text-slate-300">
                              <Eye className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                              <div>
                                <span className="font-semibold text-amber-300">Visual Analysis Note: </span>
                                {renderInlineWithMath(msg.result.visualLimitations)}
                              </div>
                            </div>
                          )}

                          {msg.result?.keyParameters && msg.result.keyParameters.length > 0 && (
                            <div className="glass-subcard rounded-xl p-3.5">
                              <div className="flex items-center space-x-2 mb-2.5">
                                <Zap className="w-3.5 h-3.5 text-amber-400" />
                                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-amber-400">
                                  Extracted Key Parameters
                                </h4>
                              </div>
                              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                                {msg.result.keyParameters.map((param, idx) => (
                                  <div
                                    key={idx}
                                    className="bg-slate-900 p-2.5 rounded-lg border border-slate-800/90 flex flex-col"
                                  >
                                    <span className="text-[10px] text-slate-400">
                                      {renderInlineWithMath(param.parameter)}
                                    </span>
                                    <span className="text-xs font-bold text-white mt-0.5">
                                      {renderInlineWithMath(param.value)}
                                    </span>
                                    {param.sourcePage && (
                                      <span className="text-[10px] text-amber-400/90 mt-0.5">
                                        {param.sourcePage}
                                      </span>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {/* Dedicated Source Evidence Panel */}
                          {msg.result?.citations && msg.result.citations.length > 0 && (
                            <SourceEvidencePanel
                              citations={msg.result.citations}
                              messageId={msg.id}
                              onInspectSource={openDocumentSource}
                            />
                          )}

                          {/* Supplemental Google Web Context Card (Strictly Separate from Uploaded Document Citations) */}
                          {msg.result?.webInsights &&
                            (msg.result.webInsights.topicSummary ||
                              msg.result.webInsights.keyTakeaways.length > 0) && (
                              <div className="rounded-xl glass-subcard border border-emerald-500/25 p-4 space-y-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex items-center space-x-2">
                                    <Globe className="w-4 h-4 text-emerald-400 shrink-0" />
                                    <h4 className="text-xs font-semibold tracking-wide text-emerald-300">
                                      Related Engineering Context (Google Search)
                                    </h4>
                                  </div>
                                  <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-300 border border-emerald-500/25">
                                    External Reference
                                  </span>
                                </div>

                                {msg.result.webInsights.topicSummary && (
                                  <p className="text-xs text-slate-200 leading-relaxed">
                                    {renderInlineWithMath(msg.result.webInsights.topicSummary)}
                                  </p>
                                )}

                                {msg.result.webInsights.keyTakeaways.length > 0 && (
                                  <div className="space-y-1.5">
                                    <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                                      Supplemental Specs &amp; Technical Notes
                                    </div>
                                    <ul className="space-y-1 list-disc list-inside text-xs text-slate-300 leading-relaxed">
                                      {msg.result.webInsights.keyTakeaways.map((item, idx) => (
                                        <li key={idx}>{renderInlineWithMath(item)}</li>
                                      ))}
                                    </ul>
                                  </div>
                                )}

                                {msg.result.webInsights.practicalApplications.length > 0 && (
                                  <div className="space-y-1.5">
                                    <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                                      Practical Applications &amp; Design Notes
                                    </div>
                                    <ul className="space-y-1 list-disc list-inside text-xs text-slate-300 leading-relaxed">
                                      {msg.result.webInsights.practicalApplications.map((app, idx) => (
                                        <li key={idx}>{renderInlineWithMath(app)}</li>
                                      ))}
                                    </ul>
                                  </div>
                                )}

                                {msg.result.webInsights.sources.length > 0 && (
                                  <div className="pt-2 border-t border-white/[0.06] flex flex-wrap items-center gap-1.5">
                                    <span className="text-[10px] text-slate-400 mr-1">Web Sources:</span>
                                    {msg.result.webInsights.sources.map((src, idx) => (
                                      <a
                                        key={idx}
                                        href={src.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center space-x-1 text-[11px] px-2.5 py-1 rounded-lg bg-slate-900/80 hover:bg-slate-800 border border-white/[0.08] text-emerald-300 hover:text-emerald-200 transition-colors"
                                        title={src.title}
                                      >
                                        <span className="truncate max-w-[180px]">
                                          {src.domain || src.title}
                                        </span>
                                        <ExternalLink className="w-3 h-3 shrink-0" />
                                      </a>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}

                          {msg.result?.suggestedFollowUps &&
                            msg.result.suggestedFollowUps.length > 0 && (
                              <div className="pt-1 flex flex-wrap gap-2">
                                {msg.result.suggestedFollowUps.map((suggestion, idx) => (
                                  <button
                                    key={idx}
                                    type="button"
                                    onClick={() => void handleRunQuery(suggestion)}
                                    className="text-xs glass-subcard text-amber-300 px-3 py-1.5 rounded-lg transition-all flex items-center space-x-1"
                                  >
                                    <span>{suggestion}</span>
                                    <ChevronRight className="w-3 h-3 text-amber-400" />
                                  </button>
                                ))}
                              </div>
                            )}
                        </div>
                      )}
                      <span className="text-[10px] text-slate-500 mt-1 px-1">{msg.timestamp}</span>
                    </div>
                  ))}

                  {isQuerying && (
                    <div className="flex items-center space-x-3 glass-card p-4 rounded-xl max-w-md">
                      <RefreshCw className="w-4 h-4 text-amber-400 animate-spin shrink-0" />
                      <div className="flex flex-col space-y-0.5">
                        <span className="text-xs font-medium text-white">
                          Searching documents & deriving answer...
                        </span>
                        <span className="text-[11px] text-slate-400">
                          Reviewing relevant sections, equations, and page references
                        </span>
                      </div>
                    </div>
                  )}

                  <div ref={chatEndRef} />
                </div>

                {/* Fixed Bottom Query Composer */}
                <div className="glass-composer p-3.5 md:p-4 space-y-2.5 shrink-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center space-x-2">
                      <span className="text-[11px] text-slate-400 font-medium">Focus:</span>
                      <select
                        value={queryMode}
                        onChange={(e) => setQueryMode(e.target.value)}
                        className="glass-input rounded-lg text-xs px-2.5 py-1.5 focus:outline-none focus:border-amber-500 transition-colors"
                      >
                        <option value="Comprehensive Answer">Comprehensive Answer</option>
                        <option value="Diagram & Visual Analysis">Diagram & Visual Analysis</option>
                        <option value="Table & Value Extraction">Table & Value Extraction</option>
                        <option value="Safety & Compliance Check">Safety & Compliance Check</option>
                        <option value="Formula & Calculation Check">Formula & Calculation Check</option>
                      </select>

                      <button
                        type="button"
                        onClick={() => setShowSettingsModal(true)}
                        className="px-2.5 py-1.5 rounded-lg glass-subcard text-[11px] text-slate-300 flex items-center space-x-1.5 transition-colors"
                        title="Adjust search and response preferences"
                      >
                        <SlidersHorizontal className="w-3 h-3 text-amber-400" />
                        <span>Preferences</span>
                      </button>
                    </div>

                    <div className="text-[11px] text-slate-400">
                      {selectedDocIds.length === 0
                        ? `Searching ${indexedDocsCount} document${indexedDocsCount === 1 ? '' : 's'}`
                        : `Searching ${selectedDocIds.length} selected document${selectedDocIds.length === 1 ? '' : 's'}`}
                    </div>
                  </div>

                  <div className="flex items-center space-x-2">
                    <input
                      type="text"
                      value={promptInput}
                      onChange={(e) => setPromptInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void handleRunQuery();
                        }
                      }}
                      placeholder="Ask an engineering question, request equations, or explore figures..."
                      className="flex-1 glass-input rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:border-amber-500/80 focus:ring-2 focus:ring-amber-500/20 shadow-inner transition-all"
                    />
                    <button
                      type="button"
                      onClick={() => void handleRunQuery()}
                      disabled={isQuerying || !promptInput.trim()}
                      className="btn-amber-copper disabled:opacity-50 px-4 sm:px-5 py-2.5 rounded-xl font-semibold text-xs sm:text-sm flex items-center space-x-2 shrink-0"
                    >
                      <span className="hidden sm:inline">Ask AI</span>
                      <Send className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </section>

              {previewDoc && (
                <div className="fixed inset-0 z-40 lg:static lg:z-auto lg:w-[46%] lg:min-w-[380px] lg:max-w-[740px] min-h-0 flex flex-col overflow-hidden">
                  <PdfViewer
                    doc={previewDoc}
                    targetPage={previewTargetPage}
                    highlightBox={previewHighlightBox}
                    onBackToAnswer={lastInspectedMessageId ? handleBackToAnswer : undefined}
                    onClose={() => setPreviewDoc(null)}
                  />
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      {showSettingsModal && (
        <RetrievalSettingsModal
          config={retrievalConfig}
          pipelineConfig={pipelineConfig}
          onChange={setRetrievalConfig}
          onPipelineChange={setPipelineConfig}
          onClose={() => setShowSettingsModal(false)}
        />
      )}

      {showDiagnosticsModal && (
        <ConfigDiagnosticsModal
          health={health}
          serverOffline={serverOffline}
          isProbing={isProbingHealth}
          onProbe={() => void fetchHealth(true)}
          onSaveGeminiKey={handleSaveGeminiKey}
          onSavePineconeConfig={handleSavePineconeConfig}
          onSaveQdrantConfig={handleSaveQdrantConfig}
          onSyncPendingVectors={handleSyncPendingVectors}
          onRetryDoc={(docId, mode) => void handleReindexDoc(docId, mode)}
          onClose={() => setShowDiagnosticsModal(false)}
        />
      )}
    </div>
  );
}
