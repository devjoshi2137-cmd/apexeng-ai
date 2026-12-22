import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Layers,
  Loader2,
  Maximize2,
  Play,
  Search,
  Table2,
  Video,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  EngineeringDoc,
  NormalizedBoundingBox,
  SpreadsheetWorkbookPreview,
  VisualAsset,
  YoutubeVideoPreview,
} from '../types';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfViewerProps {
  doc: EngineeringDoc;
  targetPage?: number;
  highlightBox?: (NormalizedBoundingBox & { pageNumber?: number; label?: string }) | null;
  onBackToAnswer?: () => void;
  onClose: () => void;
}

export const PdfViewer: React.FC<PdfViewerProps> = ({
  doc,
  targetPage,
  highlightBox,
  onBackToAnswer,
  onClose,
}) => {
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState<number>(doc.pageCount || 1);
  const [currentPage, setCurrentPage] = useState<number>(targetPage || 1);
  const [pageInput, setPageInput] = useState<string>(String(targetPage || 1));
  const [zoom, setZoom] = useState<number>(1.0);
  const [hasAutoFitted, setHasAutoFitted] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [rendering, setRendering] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [canvasCssSize, setCanvasCssSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [currentPageText, setCurrentPageText] = useState<string>('');
  const [copiedPageText, setCopiedPageText] = useState<boolean>(false);

  const [docAssets, setDocAssets] = useState<VisualAsset[]>([]);
  const [showAssetsStrip, setShowAssetsStrip] = useState<boolean>(false);
  const [activeHighlight, setActiveHighlight] = useState<
    (NormalizedBoundingBox & { pageNumber?: number; label?: string }) | null
  >(highlightBox || null);

  const isImageDoc = Boolean(
    doc.mimeType?.startsWith('image/') || /\.(png|jpe?g|webp|bmp|gif)$/i.test(doc.name)
  );
  const isSpreadsheetDoc = Boolean(
    doc.fileKind === 'spreadsheet' || /\.(xlsx|xls|xlsm|xlsb|csv|tsv|ods)$/i.test(doc.name)
  );
  const isYoutubeDoc = Boolean(doc.fileKind === 'youtube' || doc.youtubeVideoId);
  const [imageNaturalSize, setImageNaturalSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [spreadsheetPreview, setSpreadsheetPreview] = useState<SpreadsheetWorkbookPreview | null>(null);
  const [youtubePreview, setYoutubePreview] = useState<YoutubeVideoPreview | null>(null);
  const [sheetSearch, setSheetSearch] = useState<string>('');

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const viewportContainerRef = useRef<HTMLDivElement | null>(null);
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);
  const textLayerTaskRef = useRef<pdfjsLib.TextLayer | null>(null);

  useEffect(() => {
    setActiveHighlight(highlightBox || null);
  }, [highlightBox]);

  useEffect(() => {
    if (targetPage && targetPage >= 1 && targetPage <= numPages) {
      setCurrentPage(targetPage);
      setPageInput(String(targetPage));
    }
  }, [targetPage, numPages]);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/documents/${encodeURIComponent(doc.id)}/assets`)
      .then((r) => r.json())
      .then((data) => {
        if (!cancelled && data.success && Array.isArray(data.assets)) {
          setDocAssets(data.assets);
          if (isImageDoc && data.assets.length > 0) {
            const firstAsset: VisualAsset = data.assets[0];
            const copyParts = [
              firstAsset.diagramType ? `Diagram Type: ${firstAsset.diagramType}` : '',
              firstAsset.visualDescription || '',
              firstAsset.technicalExplanation || '',
              firstAsset.mainComponents?.length
                ? `Components: ${firstAsset.mainComponents.join(', ')}`
                : '',
              firstAsset.ocrText ? `OCR Labels:\n${firstAsset.ocrText}` : '',
            ].filter(Boolean);
            setCurrentPageText(copyParts.join('\n\n'));
          }
        }
      })
      .catch(() => {
        if (!cancelled) setDocAssets([]);
      });
    return () => {
      cancelled = true;
    };
  }, [doc.id, doc.visualAssetCount, doc.status, isImageDoc]);

  useEffect(() => {
    let cancelled = false;
    let loadedProxy: pdfjsLib.PDFDocumentProxy | null = null;

    setLoading(true);
    setError(null);
    setPdfDoc(null);
    setHasAutoFitted(false);
    setImageNaturalSize({ width: 0, height: 0 });

    const fileUrl = `/api/documents/${encodeURIComponent(doc.id)}/file`;

    if (isYoutubeDoc) {
      fetch(`/api/documents/${encodeURIComponent(doc.id)}/youtube`)
        .then((r) => r.json())
        .then((data) => {
          if (cancelled) return;
          if (!data.success || !data.preview) {
            throw new Error(data.error || 'Failed to load YouTube video transcript preview');
          }
          const preview = data.preview as YoutubeVideoPreview;
          setYoutubePreview(preview);
          const count = Math.max(1, preview.segments.length || 1);
          setNumPages(count);
          const startSeg = targetPage && targetPage >= 1 && targetPage <= count ? targetPage : 1;
          setCurrentPage(startSeg);
          setPageInput(String(startSeg));
          setHasAutoFitted(true);
          setLoading(false);
        })
        .catch((err) => {
          if (cancelled) return;
          setError(err instanceof Error ? err.message : 'Failed to load YouTube preview.');
          setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }

    if (isSpreadsheetDoc) {
      fetch(`/api/documents/${encodeURIComponent(doc.id)}/spreadsheet`)
        .then((r) => r.json())
        .then((data) => {
          if (cancelled) return;
          if (!data.success || !data.preview) {
            throw new Error(data.error || 'Failed to parse spreadsheet preview');
          }
          const preview = data.preview as SpreadsheetWorkbookPreview;
          setSpreadsheetPreview(preview);
          const count = Math.max(1, preview.sheetCount || preview.sheets.length || 1);
          setNumPages(count);
          const startSheet = targetPage && targetPage >= 1 && targetPage <= count ? targetPage : 1;
          setCurrentPage(startSheet);
          setPageInput(String(startSheet));
          setHasAutoFitted(true);
          setLoading(false);
        })
        .catch((err) => {
          if (cancelled) return;
          setError(err instanceof Error ? err.message : 'Failed to load Excel / CSV spreadsheet.');
          setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }

    if (isImageDoc) {
      setNumPages(1);
      setCurrentPage(1);
      setPageInput('1');
      const img = new Image();
      img.onload = () => {
        if (cancelled) return;
        const w = Math.max(1, img.naturalWidth || 800);
        const h = Math.max(1, img.naturalHeight || 600);
        setImageNaturalSize({ width: w, height: h });
        setCanvasCssSize({ width: w, height: h });
        const containerW = viewportContainerRef.current
          ? Math.max(280, viewportContainerRef.current.clientWidth - 48)
          : 480;
        const autoScale = Math.max(0.25, Math.min(1.5, Number((containerW / w).toFixed(2))));
        setZoom(autoScale);
        setHasAutoFitted(true);
        setLoading(false);
      };
      img.onerror = () => {
        if (cancelled) return;
        setError('Failed to load schematic diagram image.');
        setLoading(false);
      };
      img.src = fileUrl;
      return () => {
        cancelled = true;
      };
    }

    const loadingTask = pdfjsLib.getDocument({ url: fileUrl });

    loadingTask.promise
      .then(async (proxy) => {
        if (cancelled) {
          void proxy.cleanup();
          return;
        }
        loadedProxy = proxy;
        setPdfDoc(proxy);
        setNumPages(proxy.numPages);
        const startPage =
          targetPage && targetPage >= 1 && targetPage <= proxy.numPages ? targetPage : 1;
        setCurrentPage(startPage);
        setPageInput(String(startPage));

        try {
          const firstPage = await proxy.getPage(startPage);
          const baseVp = firstPage.getViewport({ scale: 1 });
          const containerW = viewportContainerRef.current
            ? Math.max(280, viewportContainerRef.current.clientWidth - 36)
            : 480;
          const autoScale = Math.max(
            0.5,
            Math.min(1.35, Number((containerW / baseVp.width).toFixed(2)))
          );
          if (!cancelled) {
            setZoom(autoScale);
            setHasAutoFitted(true);
          }
          firstPage.cleanup();
        } catch {
          if (!cancelled) setHasAutoFitted(true);
        }
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to load PDF document');
        setLoading(false);
      });

    return () => {
      cancelled = true;
      void loadingTask.destroy();
      if (loadedProxy) {
        void loadedProxy.cleanup();
      }
    };
  }, [doc.id]);

  useEffect(() => {
    if (!pdfDoc || !canvasRef.current || !hasAutoFitted) return;
    let cancelled = false;

    const renderPage = async () => {
      setRendering(true);
      setCopiedPageText(false);
      try {
        if (renderTaskRef.current) {
          renderTaskRef.current.cancel();
        }
        if (textLayerTaskRef.current) {
          textLayerTaskRef.current.cancel();
          textLayerTaskRef.current = null;
        }

        const page = await pdfDoc.getPage(currentPage);
        if (cancelled) return;

        const dpr = window.devicePixelRatio || 1;
        const viewport = page.getViewport({ scale: zoom });
        const canvas = canvasRef.current;
        if (!canvas) return;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const cssW = Math.floor(viewport.width);
        const cssH = Math.floor(viewport.height);

        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;
        setCanvasCssSize({ width: cssW, height: cssH });

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const task = page.render({
          canvasContext: ctx,
          viewport,
          canvas,
        });
        renderTaskRef.current = task;
        await task.promise;
        if (cancelled) return;

        // Render transparent selectable text layer over canvas so users can highlight & Ctrl+C directly
        try {
          const textContent = await page.getTextContent();
          if (cancelled) return;

          const extractedLines: string[] = [];
          let lineBuf = '';
          for (const item of textContent.items) {
            if ('str' in item) {
              if (item.str) {
                lineBuf += (lineBuf && !lineBuf.endsWith(' ') && !item.str.startsWith(' ') ? ' ' : '') + item.str;
              }
              if (item.hasEOL) {
                extractedLines.push(lineBuf.trimEnd());
                lineBuf = '';
              }
            }
          }
          if (lineBuf.trim()) extractedLines.push(lineBuf.trimEnd());
          setCurrentPageText(extractedLines.join('\n').trim());

          const textLayerEl = textLayerRef.current;
          if (textLayerEl) {
            textLayerEl.innerHTML = '';
            textLayerEl.style.setProperty('--total-scale-factor', String(zoom));
            const tl = new pdfjsLib.TextLayer({
              textContentSource: textContent,
              container: textLayerEl,
              viewport,
            });
            textLayerTaskRef.current = tl;
            await tl.render();
          }
        } catch {
          // Keep canvas readable even if text layer fails on scanned pages
        }

        page.cleanup();
      } catch (err: unknown) {
        const name = (err as { name?: string })?.name;
        if (name !== 'RenderingCancelledException' && !cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to render PDF page');
        }
      } finally {
        if (!cancelled) setRendering(false);
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        renderTaskRef.current.cancel();
      }
      if (textLayerTaskRef.current) {
        textLayerTaskRef.current.cancel();
      }
    };
  }, [pdfDoc, currentPage, zoom, hasAutoFitted]);

  const goToPage = (pageNum: number) => {
    const clamped = Math.max(1, Math.min(numPages, pageNum));
    setCurrentPage(clamped);
    setPageInput(String(clamped));
    if (viewportContainerRef.current) {
      viewportContainerRef.current.scrollTop = 0;
    }
  };

  const handleCopyPageText = async () => {
    const selectedText = window.getSelection()?.toString().trim();
    const toCopy = selectedText || currentPageText;
    if (!toCopy) return;
    try {
      await navigator.clipboard.writeText(toCopy);
      setCopiedPageText(true);
      setTimeout(() => setCopiedPageText(false), 1800);
    } catch {
      // Fallback textarea copy if clipboard permission restricted
      const ta = document.createElement('textarea');
      ta.value = toCopy;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      setCopiedPageText(true);
      setTimeout(() => setCopiedPageText(false), 1800);
    }
  };

  const handleFitWidth = async () => {
    if (!viewportContainerRef.current) return;
    if (isSpreadsheetDoc) return;

    if (isImageDoc) {
      if (imageNaturalSize.width <= 0) return;
      const containerWidth = Math.max(280, viewportContainerRef.current.clientWidth - 48);
      const fitScale = Number((containerWidth / imageNaturalSize.width).toFixed(2));
      setZoom(Math.max(0.25, Math.min(2.5, fitScale)));
      return;
    }
    if (!pdfDoc) return;
    const page = await pdfDoc.getPage(currentPage);
    const baseViewport = page.getViewport({ scale: 1 });
    const containerWidth = Math.max(320, viewportContainerRef.current.clientWidth - 48);
    const fitScale = Number((containerWidth / baseViewport.width).toFixed(2));
    setZoom(Math.max(0.5, Math.min(2.5, fitScale)));
    page.cleanup();
  };

  const activeSheet =
    isSpreadsheetDoc && spreadsheetPreview
      ? spreadsheetPreview.sheets[Math.max(0, Math.min(spreadsheetPreview.sheets.length - 1, currentPage - 1))] ||
        spreadsheetPreview.sheets[0] ||
        null
      : null;

  useEffect(() => {
    if (!isSpreadsheetDoc || !activeSheet) return;
    const lines: string[] = [
      `Document: ${doc.name} — Sheet ${activeSheet.sheetIndex}: ${activeSheet.sheetName} (${activeSheet.detectedDocType})`,
    ];
    if (activeSheet.extractedFields.length > 0) {
      lines.push(...activeSheet.extractedFields.map((f) => `${f.label}: ${f.value}`));
    }
    if (activeSheet.headers.length > 0) {
      lines.push(activeSheet.headers.join('\t'));
      lines.push(...activeSheet.rows.map((r) => r.join('\t')));
    }
    setCurrentPageText(lines.join('\n'));
  }, [isSpreadsheetDoc, activeSheet, doc.name]);

  const activeYoutubeSegment =
    isYoutubeDoc && youtubePreview
      ? youtubePreview.segments[Math.max(0, Math.min(youtubePreview.segments.length - 1, currentPage - 1))] ||
        youtubePreview.segments[0] ||
        null
      : null;

  useEffect(() => {
    if (!isYoutubeDoc || !youtubePreview) return;
    const parts = [
      `${youtubePreview.title} (${youtubePreview.channelName})`,
      youtubePreview.canonicalUrl,
      activeYoutubeSegment ? `[${activeYoutubeSegment.timestampLabel}] ${activeYoutubeSegment.title}\n${activeYoutubeSegment.text}` : '',
    ].filter(Boolean);
    setCurrentPageText(parts.join('\n\n'));
  }, [isYoutubeDoc, youtubePreview, activeYoutubeSegment]);

  const currentPageAssets = docAssets.filter((a) => a.pageNumber === currentPage);
  const showHighlightOnCurrentPage =
    activeHighlight &&
    (!activeHighlight.pageNumber || activeHighlight.pageNumber === currentPage) &&
    canvasCssSize.width > 0;

  return (
    <div className="flex flex-col h-full min-h-0 bg-slate-900/95 border-l border-slate-800/90">
      {/* Viewer Top Bar */}
      <div className="px-4 py-2.5 border-b border-slate-800 bg-slate-950/90 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center space-x-2.5 min-w-0">
          <div className="p-1.5 rounded-lg bg-cyan-500/15 border border-cyan-500/25 text-cyan-400 shrink-0">
            <FileText className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <h3 className="text-xs font-semibold text-white truncate">{doc.name}</h3>
            <p className="text-[10px] text-slate-400 truncate">
              {doc.size} • {numPages} page{numPages === 1 ? '' : 's'}
              {docAssets.length > 0 ? ` • ${docAssets.length} extracted visuals` : ''}
            </p>
          </div>
        </div>

        <div className="flex items-center space-x-1.5 shrink-0">
          {onBackToAnswer && (
            <button
              type="button"
              onClick={onBackToAnswer}
              className="px-2.5 py-1.5 bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 rounded-lg text-[11px] font-medium flex items-center space-x-1 transition-colors"
              title="Scroll back to the cited AI answer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Back to Answer</span>
            </button>
          )}
          <a
            href={
              isYoutubeDoc && youtubePreview
                ? youtubePreview.canonicalUrl
                : `/api/documents/${encodeURIComponent(doc.id)}/file?download=1`
            }
            target={isYoutubeDoc ? '_blank' : undefined}
            rel={isYoutubeDoc ? 'noreferrer' : undefined}
            className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-[11px] font-medium flex items-center space-x-1.5 transition-colors border border-slate-700/70"
            title={
              isYoutubeDoc
                ? 'Open video on YouTube'
                : isSpreadsheetDoc
                  ? 'Download original Excel / CSV file'
                  : isImageDoc
                    ? 'Download original image'
                    : 'Download original PDF'
            }
          >
            <Download className="w-3.5 h-3.5 text-amber-400" />
            <span className="hidden sm:inline">
              {isYoutubeDoc ? 'YouTube' : isSpreadsheetDoc ? 'Excel/CSV' : isImageDoc ? 'Image' : 'PDF'}
            </span>
          </a>
          <a
            href={`/api/documents/${encodeURIComponent(doc.id)}/file`}
            target="_blank"
            rel="noreferrer"
            className="p-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition-colors border border-slate-700/70"
            title="Open PDF in new browser tab"
          >
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors"
            title="Close PDF preview"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Viewer Controls Toolbar */}
      <div className="px-3 py-2 border-b border-slate-800/80 bg-slate-900 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center space-x-1.5">
          <button
            type="button"
            onClick={() => goToPage(currentPage - 1)}
            disabled={currentPage <= 1 || loading}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 transition-colors"
            title="Previous page"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const parsed = parseInt(pageInput, 10);
              if (Number.isFinite(parsed)) goToPage(parsed);
            }}
            className="flex items-center space-x-1.5 text-xs text-slate-300"
          >
            <span>{isYoutubeDoc ? 'Segment' : isSpreadsheetDoc ? 'Sheet' : 'Page'}</span>
            <input
              type="text"
              value={pageInput}
              onChange={(e) => setPageInput(e.target.value)}
              onBlur={() => {
                const parsed = parseInt(pageInput, 10);
                if (Number.isFinite(parsed)) goToPage(parsed);
                else setPageInput(String(currentPage));
              }}
              className="w-11 text-center bg-slate-950 border border-slate-700 rounded-md py-0.5 text-xs text-white focus:outline-none focus:border-amber-500"
            />
            <span className="text-slate-400">of {numPages}</span>
          </form>

          <button
            type="button"
            onClick={() => goToPage(currentPage + 1)}
            disabled={currentPage >= numPages || loading}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 transition-colors"
            title="Next page"
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </button>

          {docAssets.length > 0 && (
            <button
              type="button"
              onClick={() => setShowAssetsStrip((v) => !v)}
              className={`ml-1 px-2 py-1 rounded-lg text-[11px] flex items-center space-x-1 border transition-colors ${
                showAssetsStrip
                  ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                  : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
              }`}
              title="Toggle extracted diagrams & figures strip"
            >
              <Layers className="w-3 h-3" />
              <span>Figures ({currentPageAssets.length})</span>
            </button>
          )}
        </div>

        <div className="flex items-center space-x-1.5">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
            disabled={zoom <= 0.5 || loading}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 transition-colors"
            title="Zoom out"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="text-[11px] font-mono text-slate-300 w-12 text-center">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.15).toFixed(2))))}
            disabled={zoom >= 2.5 || loading}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 transition-colors"
            title="Zoom in"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleFitWidth}
            disabled={loading}
            className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-300 flex items-center space-x-1 transition-colors"
            title="Fit to viewer width"
          >
            <Maximize2 className="w-3 h-3 text-amber-400" />
            <span>Fit</span>
          </button>
          <button
            type="button"
            onClick={() => void handleCopyPageText()}
            disabled={loading || !currentPageText}
            className={`px-2 py-1 rounded-lg text-[11px] flex items-center space-x-1 border transition-colors ${
              copiedPageText
                ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200 disabled:opacity-40'
            }`}
            title="Copy selected text or entire current page text"
          >
            {copiedPageText ? (
              <>
                <Check className="w-3 h-3 text-emerald-400" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="w-3 h-3 text-amber-400" />
                <span className="hidden sm:inline">Copy Text</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Collapsible Extracted Figures Strip for Current Page */}
      {showAssetsStrip && (
        <div className="px-3 py-2 border-b border-slate-800 bg-slate-950/80 shrink-0">
          {currentPageAssets.length === 0 ? (
            <div className="text-[11px] text-slate-500">
              No extracted sub-figures on Page {currentPage}.
            </div>
          ) : (
            <div className="flex items-center space-x-2 overflow-x-auto pb-1">
              {currentPageAssets.map((asset) => (
                <button
                  key={asset.id}
                  type="button"
                  onClick={() =>
                    setActiveHighlight({
                      ...asset.bbox,
                      pageNumber: asset.pageNumber,
                      label: asset.figureNumber || asset.diagramType,
                    })
                  }
                  className="shrink-0 flex items-center space-x-2 p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 hover:border-cyan-500/40 text-left max-w-[220px]"
                >
                  {asset.thumbUrl && (
                    <img
                      src={asset.thumbUrl}
                      alt={asset.diagramType}
                      className="w-10 h-10 object-contain rounded bg-white shrink-0"
                    />
                  )}
                  <div className="min-w-0">
                    <div className="text-[10px] font-semibold text-cyan-300 truncate">
                      {asset.figureNumber || asset.contentType.toUpperCase()}
                    </div>
                    <div className="text-[10px] text-slate-400 truncate">{asset.diagramType}</div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Internal Scrollable PDF Canvas Viewport */}
      <div
        ref={viewportContainerRef}
        className="flex-1 min-h-0 overflow-auto bg-slate-950/90 p-4"
      >
        {loading && (
          <div className="h-full flex flex-col items-center justify-center text-slate-400 space-y-2 py-12">
            <Loader2 className="w-6 h-6 text-cyan-400 animate-spin" />
            <span className="text-xs">Loading PDF document...</span>
          </div>
        )}

        {error && (
          <div className="max-w-md mx-auto bg-red-950/40 border border-red-500/30 rounded-xl p-4 text-center space-y-2 my-8">
            <AlertCircle className="w-6 h-6 text-red-400 mx-auto" />
            <p className="text-xs text-red-200 font-medium">Unable to render PDF inside viewer</p>
            <p className="text-[11px] text-red-300/80">{error}</p>
            <a
              href={`/api/documents/${encodeURIComponent(doc.id)}/file`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 bg-cyan-600 hover:bg-cyan-500 text-white rounded-lg text-xs font-medium mt-2"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Open PDF Directly</span>
            </a>
          </div>
        )}

        {!loading && !error && (
          isYoutubeDoc && youtubePreview ? (
            <div className="space-y-3 select-text">
              <div className="rounded-xl overflow-hidden border border-slate-800 bg-black aspect-video w-full shadow-xl">
                <iframe
                  src={`${youtubePreview.embedUrl}?start=${activeYoutubeSegment?.startSeconds || 0}&rel=0`}
                  title={youtubePreview.title}
                  className="w-full h-full"
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  allowFullScreen
                />
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-900/90 p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center space-x-2 min-w-0">
                    <Video className="w-4 h-4 text-red-400 shrink-0" />
                    <span className="text-xs font-semibold text-white truncate">
                      {youtubePreview.channelName}
                    </span>
                    {youtubePreview.transcriptLanguage && (
                      <span className="px-2 py-0.5 rounded-full bg-red-500/15 border border-red-500/35 text-[10px] font-semibold text-red-300">
                        Captions: {youtubePreview.transcriptLanguage}
                      </span>
                    )}
                  </div>
                  <a
                    href={`${youtubePreview.canonicalUrl}&t=${activeYoutubeSegment?.startSeconds || 0}s`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[11px] text-amber-300 hover:underline flex items-center space-x-1"
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>Watch @ {activeYoutubeSegment?.timestampLabel || '00:00'}</span>
                  </a>
                </div>

                {youtubePreview.segments.length > 1 && (
                  <div className="flex flex-wrap gap-1.5 pt-1 border-t border-slate-800/80">
                    {youtubePreview.segments.map((seg) => (
                      <button
                        key={seg.index}
                        type="button"
                        onClick={() => goToPage(seg.index)}
                        className={`px-2 py-1 rounded-lg text-[11px] font-mono border flex items-center space-x-1 transition-colors ${
                          seg.index === activeYoutubeSegment?.index
                            ? 'bg-amber-500/20 border-amber-500/60 text-amber-300'
                            : 'bg-slate-950 border-slate-800 text-slate-300 hover:bg-slate-800'
                        }`}
                      >
                        <Play className="w-2.5 h-2.5" />
                        <span>{seg.timestampLabel}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {activeYoutubeSegment && (
                <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-3 space-y-2">
                  <div className="text-xs font-semibold text-amber-300">
                    {activeYoutubeSegment.title}
                  </div>
                  <div className="text-xs text-slate-200 leading-relaxed whitespace-pre-wrap max-h-[45vh] overflow-y-auto">
                    {activeYoutubeSegment.text}
                  </div>
                </div>
              )}
            </div>
          ) : isSpreadsheetDoc && activeSheet ? (
            <div className="space-y-3 select-text">
              {/* Multi-Sheet Selector Pills */}
              {spreadsheetPreview && spreadsheetPreview.sheets.length > 1 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {spreadsheetPreview.sheets.map((s) => (
                    <button
                      key={s.sheetIndex}
                      type="button"
                      onClick={() => goToPage(s.sheetIndex)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition-colors ${
                        s.sheetIndex === activeSheet.sheetIndex
                          ? 'bg-amber-500/20 border-amber-500/60 text-amber-300'
                          : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
                      }`}
                    >
                      {s.sheetIndex}. {s.sheetName}
                    </button>
                  ))}
                </div>
              )}

              {/* Detected Commercial Document Type & Extracted Fields */}
              <div className="rounded-xl border border-slate-800 bg-slate-900/90 p-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center space-x-2">
                    <Table2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span className="text-xs font-semibold text-white">
                      {activeSheet.sheetName}
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/35 text-[10px] font-semibold text-emerald-300">
                      {activeSheet.detectedDocType}
                    </span>
                  </div>
                  <span className="text-[11px] text-slate-400">
                    {activeSheet.rowCount} rows × {activeSheet.colCount} columns
                  </span>
                </div>

                {activeSheet.extractedFields.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1 border-t border-slate-800/80">
                    {activeSheet.extractedFields.map((f, fi) => (
                      <div
                        key={fi}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-950/80 border border-slate-800/80 flex items-baseline justify-between gap-2"
                      >
                        <span className="text-[10px] uppercase tracking-wide text-slate-400 shrink-0">
                          {f.label}
                        </span>
                        <span className="text-xs font-medium text-amber-200 text-right truncate" title={f.value}>
                          {f.value}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={sheetSearch}
                    onChange={(e) => setSheetSearch(e.target.value)}
                    placeholder="Filter rows in this sheet (e.g. invoice, GSTIN, item, HSN)..."
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-amber-500/60"
                  />
                </div>
              </div>

              {/* Scrollable Sheet Grid */}
              <div className="rounded-xl border border-slate-800 bg-slate-900 overflow-auto max-h-[65vh] shadow-xl">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="sticky top-0 bg-slate-950 border-b border-slate-700 text-amber-300 z-10">
                    <tr>
                      <th className="px-2.5 py-2 font-mono text-[10px] text-slate-500 border-r border-slate-800 w-10">
                        #
                      </th>
                      {activeSheet.headers.map((h, hi) => (
                        <th key={hi} className="px-3 py-2 font-semibold whitespace-nowrap border-r border-slate-800/70">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80 text-slate-200">
                    {activeSheet.rows
                      .filter((r) =>
                        !sheetSearch.trim()
                          ? true
                          : r.some((cell) => cell.toLowerCase().includes(sheetSearch.trim().toLowerCase()))
                      )
                      .map((row, ri) => (
                        <tr key={ri} className="hover:bg-slate-800/50 transition-colors">
                          <td className="px-2.5 py-1.5 font-mono text-[10px] text-slate-500 border-r border-slate-800">
                            {ri + 1}
                          </td>
                          {activeSheet.headers.map((_, ci) => (
                            <td key={ci} className="px-3 py-1.5 border-r border-slate-800/60 whitespace-nowrap">
                              {row[ci] ?? ''}
                            </td>
                          ))}
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
              {activeSheet.truncated && (
                <p className="text-[11px] text-slate-400 text-center">
                  Showing first 500 rows in preview (all rows are indexed for AI extraction & search).
                </p>
              )}
            </div>
          ) : (
          <div className="relative w-fit mx-auto shadow-2xl shadow-black/60 rounded-lg overflow-hidden border border-slate-800 bg-white select-text">
            {isImageDoc ? (
              <img
                src={`/api/documents/${encodeURIComponent(doc.id)}/file`}
                alt={doc.name}
                style={{
                  width: imageNaturalSize.width > 0 ? `${Math.round(imageNaturalSize.width * zoom)}px` : 'auto',
                  height: 'auto',
                  maxWidth: 'none',
                }}
                className="block"
              />
            ) : (
              <>
                <canvas ref={canvasRef} className="block" />
                <div ref={textLayerRef} className="textLayer" />
              </>
            )}

            {/* Bounding-Box Source Highlight Overlay */}
            {showHighlightOnCurrentPage && activeHighlight && (
              <div
                style={{
                  left: `${activeHighlight.x * 100}%`,
                  top: `${activeHighlight.y * 100}%`,
                  width: `${activeHighlight.width * 100}%`,
                  height: `${activeHighlight.height * 100}%`,
                }}
                className="absolute pointer-events-none border-2 border-cyan-500 bg-cyan-400/20 rounded-sm shadow-[0_0_0_2px_rgba(6,182,212,0.25)] transition-all"
              >
                {activeHighlight.label && (
                  <span className="absolute -top-5 left-0 px-1.5 py-0.5 rounded bg-cyan-600 text-white text-[9px] font-semibold whitespace-nowrap shadow">
                    {activeHighlight.label}
                  </span>
                )}
              </div>
            )}

            {rendering && (
              <div className="absolute top-2 right-2 bg-slate-900/80 text-cyan-300 text-[10px] px-2 py-1 rounded-md flex items-center space-x-1">
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>Rendering</span>
              </div>
            )}
          </div>
          )
        )}
      </div>
    </div>
  );
};
