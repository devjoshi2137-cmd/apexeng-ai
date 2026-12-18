import React, { useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileUp,
  Loader2,
  Sparkles,
  Upload,
  XCircle,
} from 'lucide-react';
import type { EngineeringDoc, PipelinePerformanceConfig, ProcessingMode } from '../types';

interface UploadViewProps {
  pipelineConfig: PipelinePerformanceConfig;
  onDocumentsAdded: (docs: EngineeringDoc[]) => void;
  onOpenAgent: () => void;
  onPreviewDoc: (doc: EngineeringDoc) => void;
}

export const UploadView: React.FC<UploadViewProps> = ({
  pipelineConfig,
  onDocumentsAdded,
  onOpenAgent,
  onPreviewDoc,
}) => {
  const [category, setCategory] = useState('Engineering Specifications');
  const [summary, setSummary] = useState('');
  const [processingMode, setProcessingMode] = useState<ProcessingMode>(
    pipelineConfig.processingMode || 'fast'
  );
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [uploadedResults, setUploadedResults] = useState<EngineeringDoc[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleFilesChosen = (files: FileList | null) => {
    if (!files) return;
    const pdfs = Array.from(files).filter((f) => f.name.toLowerCase().endsWith('.pdf'));
    if (pdfs.length !== files.length) {
      setErrorMsg('Only PDF (.pdf) documents are supported. Non-PDF files were ignored.');
    } else {
      setErrorMsg(null);
    }
    setSelectedFiles((prev) => {
      const existingNames = new Set(prev.map((p) => `${p.name}:${p.size}`));
      return [...prev, ...pdfs.filter((p) => !existingNames.has(`${p.name}:${p.size}`))];
    });
  };

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedFiles.length === 0 || isUploading) return;

    setIsUploading(true);
    setErrorMsg(null);

    try {
      const formData = new FormData();
      selectedFiles.forEach((file) => formData.append('files', file));
      formData.append('category', category);
      if (summary.trim()) formData.append('summary', summary.trim());
      formData.append('processingMode', processingMode);
      formData.append(
        'pipelineConfig',
        JSON.stringify({ ...pipelineConfig, processingMode })
      );

      const res = await fetch('/api/documents/upload', {
        method: 'POST',
        body: formData,
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || `Upload failed with status ${res.status}`);
      }

      const docs: EngineeringDoc[] = data.documents || (data.document ? [data.document] : []);
      setUploadedResults(docs);
      onDocumentsAdded(docs);
      setSelectedFiles([]);
      setSummary('');

      if (data.duplicates?.length > 0) {
        setErrorMsg(
          `Skipped duplicate(s): ${data.duplicates.map((d: { fileName: string }) => d.fileName).join(', ')}`
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setIsUploading(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-5 md:p-8">
      <div className="max-w-3xl mx-auto space-y-6">
        <div>
          <h2 className="text-lg font-bold text-white tracking-tight">
            Upload & Index Engineering PDFs
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Non-blocking background queue: uses text-first extraction, skips rendering text-only pages, selectively runs OCR & Gemini Vision on diagrams/scanned pages, and saves resumable checkpoints.
          </p>
        </div>

        <form onSubmit={handleUpload} className="space-y-4">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              handleFilesChosen(e.dataTransfer.files);
            }}
            onClick={() => inputRef.current?.click()}
            className={`rounded-2xl border-2 border-dashed p-10 text-center cursor-pointer transition-all ${
              isDragging
                ? 'border-cyan-400 bg-cyan-500/10'
                : 'border-slate-700 bg-slate-900/60 hover:border-cyan-500/60 hover:bg-slate-900'
            }`}
          >
            <input
              ref={inputRef}
              type="file"
              accept=".pdf,application/pdf"
              multiple
              className="hidden"
              onChange={(e) => {
                handleFilesChosen(e.target.files);
                e.target.value = '';
              }}
            />
            <div className="w-12 h-12 rounded-2xl bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center mx-auto mb-3 text-cyan-400">
              <FileUp className="w-6 h-6" />
            </div>
            <p className="text-sm font-semibold text-white">
              Drag & drop engineering PDFs here, or click to browse
            </p>
            <p className="text-xs text-slate-400 mt-1">
              Supports 800+ page engineering textbooks • Text-first fast path • Adaptive DPI visual extraction
            </p>
          </div>

          {selectedFiles.length > 0 && (
            <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-3 space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-300 font-medium">
                <span>Selected Files ({selectedFiles.length})</span>
                <button
                  type="button"
                  onClick={() => setSelectedFiles([])}
                  className="text-[11px] text-slate-400 hover:text-white"
                >
                  Clear list
                </button>
              </div>
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {selectedFiles.map((f, i) => (
                  <div
                    key={`${f.name}-${i}`}
                    className="flex items-center justify-between text-xs bg-slate-950 px-3 py-2 rounded-lg border border-slate-800"
                  >
                    <span className="text-white truncate pr-2">{f.name}</span>
                    <span className="text-slate-400 shrink-0">
                      {(f.size / (1024 * 1024)).toFixed(2)} MB
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <label className="block text-xs font-medium text-slate-300">
              Indexing Mode (All modes index text first so search is ready fast)
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {(
                [
                  {
                    id: 'fast',
                    title: 'Fast Indexing',
                    desc: 'Text + BM25 + Pinecone vectors in seconds (auto-OCR & Vision only if PDF is scanned).',
                  },
                  {
                    id: 'balanced',
                    title: 'Balanced Multimodal',
                    desc: 'Text indexed first, then embedded images, top 40 diagrams & selective OCR.',
                  },
                  {
                    id: 'complete',
                    title: 'Complete Multimodal',
                    desc: 'Text indexed first, then full visual detection, graphs, tables, OCR & Vision.',
                  },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setProcessingMode(m.id)}
                  className={`p-3 rounded-xl border text-left transition-all ${
                    processingMode === m.id
                      ? 'bg-cyan-950/40 border-cyan-500/60 text-white shadow-md shadow-cyan-950/30'
                      : 'bg-slate-900/70 border-slate-800 text-slate-300 hover:border-slate-700'
                  }`}
                >
                  <div className="text-xs font-semibold text-cyan-300">{m.title}</div>
                  <div className="text-[11px] text-slate-400 mt-1 leading-snug">{m.desc}</div>
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Document Category
              </label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="w-full bg-slate-900 border border-slate-800 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-cyan-500"
              >
                <option value="Engineering Specifications">Engineering Specifications</option>
                <option value="Material & Metallurgy Standards">Material & Metallurgy Standards</option>
                <option value="Structural & CAD Calculations">Structural & CAD Calculations</option>
                <option value="Safety & Compliance Manuals">Safety & Compliance Manuals</option>
                <option value="Equipment Datasheets">Equipment Datasheets</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Engineering Summary (Optional)
              </label>
              <input
                type="text"
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
                placeholder="e.g., ASME Sec VIII Pressure Vessel Spec"
                className="w-full bg-slate-900 border border-slate-800 rounded-xl px-3 py-2.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
              />
            </div>
          </div>

          {errorMsg && (
            <div className="rounded-xl border border-red-500/30 bg-red-950/40 p-3 flex items-start space-x-2 text-xs text-red-200">
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="flex items-center justify-end space-x-3">
            <button
              type="submit"
              disabled={selectedFiles.length === 0 || isUploading}
              className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 disabled:opacity-50 text-white text-xs font-semibold flex items-center space-x-2 shadow-lg shadow-cyan-600/25 transition-all"
            >
              {isUploading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Enqueuing Background Job...</span>
                </>
              ) : (
                <>
                  <Upload className="w-4 h-4" />
                  <span>Upload & Queue ({selectedFiles.length})</span>
                </>
              )}
            </button>
          </div>
        </form>

        {uploadedResults.length > 0 && (
          <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-cyan-400">
                Background Indexing Jobs Started
              </h3>
              <button
                type="button"
                onClick={onOpenAgent}
                className="text-xs text-cyan-300 hover:text-cyan-200 flex items-center space-x-1 font-medium"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Go to RAG Agent</span>
              </button>
            </div>
            <div className="space-y-2">
              {uploadedResults.map((doc) => (
                <div
                  key={doc.id}
                  className="p-3 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-white truncate">{doc.name}</div>
                    <div className="text-[11px] text-slate-400 truncate">{doc.statusMessage}</div>
                  </div>
                  <div className="flex items-center space-x-2 shrink-0">
                    {doc.status === 'indexed' && <CheckCircle2 className="w-4 h-4 text-emerald-400" />}
                    {doc.status === 'failed' && <XCircle className="w-4 h-4 text-red-400" />}
                    {doc.status === 'ocr_required' && <AlertTriangle className="w-4 h-4 text-amber-400" />}
                    <button
                      type="button"
                      onClick={() => onPreviewDoc(doc)}
                      className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-cyan-300"
                    >
                      Open PDF
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
