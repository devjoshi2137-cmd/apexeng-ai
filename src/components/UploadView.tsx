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
    const isSupportedFile = (f: File) => {
      const lower = f.name.toLowerCase();
      return (
        lower.endsWith('.pdf') ||
        /\.(xlsx|xls|xlsm|xlsb|csv|tsv|ods)$/i.test(lower) ||
        /\.(png|jpe?g|webp|bmp|gif)$/i.test(lower) ||
        f.type === 'application/pdf' ||
        /spreadsheetml|ms-excel|opendocument\.spreadsheet|csv|tab-separated/i.test(f.type) ||
        /^image\/(png|jpeg|jpg|webp|bmp|gif)$/i.test(f.type)
      );
    };
    const validFiles = Array.from(files).filter(isSupportedFile);
    if (validFiles.length !== files.length) {
      setErrorMsg(
        'Supported formats: PDF (.pdf), Excel/CSV (.xlsx, .xls, .csv, .ods), and schematic/scanned images (.png, .jpg, .webp, .bmp).'
      );
    } else {
      setErrorMsg(null);
    }
    setSelectedFiles((prev) => {
      const existingNames = new Set(prev.map((p) => `${p.name}:${p.size}`));
      return [...prev, ...validFiles.filter((p) => !existingNames.has(`${p.name}:${p.size}`))];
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
          <h2 className="text-xl font-bold text-white tracking-tight">
            Upload Engineering Documents
          </h2>
          <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">
            Upload engineering textbooks, PDFs with embedded drawings, or standalone schematic diagram images with formulas, tables, and circuits for cited question answering.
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
            className={`rounded-2xl border-2 border-dashed p-10 text-center cursor-pointer transition-all apex-dropzone-scan ${
              isDragging
                ? 'border-amber-400 bg-amber-500/10 is-dragging'
                : 'glass-card hover:border-amber-500/50'
            }`}
          >
            <input
              ref={inputRef}
              type="file"
              accept=".pdf,application/pdf,.xlsx,.xls,.xlsm,.xlsb,.csv,.tsv,.ods,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv,text/tab-separated-values,application/vnd.oasis.opendocument.spreadsheet,.png,.jpg,.jpeg,.webp,.bmp,.gif,image/png,image/jpeg,image/webp,image/bmp,image/gif"
              multiple
              className="hidden"
              onChange={(e) => {
                handleFilesChosen(e.target.files);
                e.target.value = '';
              }}
            />
            <div className="w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center mx-auto mb-3 text-amber-400">
              <FileUp className="w-6 h-6" />
            </div>
            <p className="text-sm font-semibold text-white">
              Drag & drop PDFs, Excel spreadsheets (.xlsx/.xls/.csv), or schematic images here
            </p>
            <p className="text-xs text-slate-400 mt-1">
              Supports technical PDFs, schematic images, and commercial sheets (E-Way Bills, Invoices, POs, Receipts, Memos, Bills of Exchange)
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
              Processing Depth
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {(
                [
                  {
                    id: 'fast',
                    title: 'Standard (Recommended)',
                    desc: 'Fastest indexing for text, equations, and tables. Automatically runs OCR if pages are scanned.',
                  },
                  {
                    id: 'balanced',
                    title: 'Visual & Diagram',
                    desc: 'Indexes full text along with key engineering figures, schematics, and charts.',
                  },
                  {
                    id: 'complete',
                    title: 'Deep Multimodal',
                    desc: 'Thorough analysis of all graphs, tables, technical drawings, and scanned pages.',
                  },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setProcessingMode(m.id)}
                  className={`p-3 rounded-xl border text-left transition-all ${
                    processingMode === m.id
                      ? 'bg-amber-500/12 border-amber-500/55 text-white shadow-md shadow-amber-950/20'
                      : 'glass-subcard text-slate-300'
                  }`}
                >
                  <div className="text-xs font-semibold text-amber-300">{m.title}</div>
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
                <option value="Commercial & Spreadsheet Documents">Commercial & Spreadsheet Documents</option>
                <option value="Invoices, E-Way Bills & Purchase Orders">Invoices, E-Way Bills & Purchase Orders</option>
                <option value="Receipts, Memos & Bills of Exchange">Receipts, Memos & Bills of Exchange</option>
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
              className="px-5 py-2.5 rounded-xl btn-amber-copper disabled:opacity-50 text-xs font-semibold flex items-center space-x-2"
            >
              {isUploading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Uploading Document(s)...</span>
                </>
              ) : (
                <>
                  <Upload className="w-4 h-4" />
                  <span>Upload File{selectedFiles.length === 1 ? '' : 's'} ({selectedFiles.length})</span>
                </>
              )}
            </button>
          </div>
        </form>

        {uploadedResults.length > 0 && (
          <div className="rounded-2xl glass-card p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-amber-400">
                Documents Added
              </h3>
              <button
                type="button"
                onClick={onOpenAgent}
                className="text-xs text-amber-300 hover:text-amber-200 flex items-center space-x-1 font-medium"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Start Asking Questions</span>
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
