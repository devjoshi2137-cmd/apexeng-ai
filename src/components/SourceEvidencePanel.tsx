import React, { useState } from 'react';
import {
  BarChart3,
  BookOpen,
  ExternalLink,
  Eye,
  FileText,
  Image as ImageIcon,
  Layers,
  Maximize2,
  Play,
  ScanText,
  Table2,
  Video,
  X,
} from 'lucide-react';
import type { Citation, ContentType, NormalizedBoundingBox } from '../types';

interface SourceEvidencePanelProps {
  citations: Citation[];
  messageId: string;
  onInspectSource: (params: {
    docId: string;
    pageNumber: number;
    bbox?: NormalizedBoundingBox;
    label?: string;
    messageId: string;
  }) => void;
}

function getTypeMeta(type: ContentType) {
  switch (type) {
    case 'diagram':
      return {
        label: 'Engineering Diagram',
        icon: Layers,
        badgeClass: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30',
      };
    case 'image':
      return {
        label: 'Extracted Image',
        icon: ImageIcon,
        badgeClass: 'bg-blue-500/15 text-blue-300 border-blue-500/30',
      };
    case 'graph':
      return {
        label: 'Graph / Chart',
        icon: BarChart3,
        badgeClass: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30',
      };
    case 'table':
      return {
        label: 'Technical Table',
        icon: Table2,
        badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
      };
    case 'ocr_text':
      return {
        label: 'OCR Text',
        icon: ScanText,
        badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
      };
    default:
      return {
        label: 'PDF Text',
        icon: FileText,
        badgeClass: 'bg-slate-700/40 text-slate-300 border-slate-700',
      };
  }
}

export const SourceEvidencePanel: React.FC<SourceEvidencePanelProps> = ({
  citations,
  messageId,
  onInspectSource,
}) => {
  const [lightboxImage, setLightboxImage] = useState<{
    url: string;
    title: string;
    subtitle: string;
  } | null>(null);

  if (!citations || citations.length === 0) return null;

  return (
    <div className="border-t border-slate-800/80 pt-3.5 space-y-2.5">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-amber-400 flex items-center space-x-1.5">
          <BookOpen className="w-3.5 h-3.5" />
          <span>Source Evidence ({citations.length}) — Click to inspect exact source</span>
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
        {citations.map((cite, idx) => {
          const isYoutubeCite =
            Boolean(cite.sectionOrPage?.startsWith('Segment ')) ||
            Boolean(cite.pageThumbUrl?.includes('ytimg.com')) ||
            Boolean(cite.sectionTitle?.startsWith('Transcript [')) ||
            Boolean(cite.sectionTitle?.startsWith('Overview & Summary ('));
          const isSpreadsheetCite = /\.(xlsx|xls|xlsm|xlsb|csv|tsv|ods)$/i.test(cite.documentName);
          const meta = getTypeMeta(cite.contentType || 'text');
          const Icon = meta.icon;
          const previewThumb = cite.thumbUrl || cite.pageThumbUrl;
          const fullImage = cite.imageUrl || cite.thumbUrl || cite.pageThumbUrl;
          const isVisual =
            cite.contentType === 'diagram' ||
            cite.contentType === 'image' ||
            cite.contentType === 'graph' ||
            cite.contentType === 'table';

          return (
            <div
              key={`${cite.chunkId || idx}-${idx}`}
              style={{ animationDelay: `${Math.min(idx * 45, 225)}ms` }}
              className="rounded-xl glass-subcard apex-interactive-card apex-evidence-card p-3 flex flex-col justify-between gap-2.5 group"
            >
              <div className="flex items-start gap-3">
                {/* Thumbnail / PDF Page Preview or Spreadsheet Sheet Icon */}
                {previewThumb ? (
                  <div
                    onClick={() => {
                      if (fullImage) {
                        setLightboxImage({
                          url: fullImage,
                          title: `${cite.documentName} — Page ${cite.pageNumber}${
                            cite.figureNumber ? ` (${cite.figureNumber})` : ''
                          }`,
                          subtitle: cite.visualDescription || cite.excerpt,
                        });
                      }
                    }}
                    className="w-20 h-24 rounded-lg border border-slate-800 bg-white overflow-hidden shrink-0 cursor-zoom-in relative"
                    title="Click to enlarge extracted visual / page preview"
                  >
                    <img
                      src={previewThumb}
                      alt={`${cite.documentName} page ${cite.pageNumber}`}
                      className="w-full h-full object-contain"
                      loading="lazy"
                    />
                    <span className="absolute bottom-1 right-1 p-0.5 rounded bg-slate-950/80 text-white opacity-80 group-hover:opacity-100">
                      <Maximize2 className="w-2.5 h-2.5" />
                    </span>
                  </div>
                ) : cite.contentType === 'table' || /\.(xlsx|xls|xlsm|xlsb|csv|tsv|ods)$/i.test(cite.documentName) ? (
                  <div className="w-14 h-16 rounded-lg border border-emerald-500/30 bg-emerald-500/10 flex flex-col items-center justify-center shrink-0 text-emerald-300">
                    <Table2 className="w-5 h-5" />
                    <span className="text-[9px] font-semibold mt-1">Sheet {cite.pageNumber}</span>
                  </div>
                ) : null}

                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span
                    className={`inline-flex items-center space-x-1 text-[10px] font-semibold px-2 py-0.5 rounded-md border ${
                      isYoutubeCite
                        ? 'bg-red-500/15 text-red-300 border-red-500/30'
                        : getTypeMeta(cite.contentType || 'text').badgeClass
                    }`}
                  >
                    {isYoutubeCite ? <Video className="w-3 h-3" /> : (() => { const I = getTypeMeta(cite.contentType || 'text').icon; return <I className="w-3 h-3" />; })()}
                    <span>{isYoutubeCite ? 'YouTube Video' : getTypeMeta(cite.contentType || 'text').label}</span>
                  </span>
                  </div>

                  <div>
                    <div className="text-xs font-semibold text-white truncate" title={cite.documentName}>
                      {cite.documentName}
                    </div>
                    <div className="text-[11px] text-amber-400 font-medium">
                      {isSpreadsheetCite
                        ? `Sheet ${cite.pageNumber}`
                        : isYoutubeCite
                          ? `Segment ${cite.pageNumber}`
                          : `Page ${cite.pageNumber}`}
                      {cite.sectionTitle ? ` • ${cite.sectionTitle}` : ''}
                      {cite.figureNumber && !cite.sectionTitle?.includes(cite.figureNumber) ? ` • ${cite.figureNumber}` : ''}
                    </div>
                  </div>

                  {isVisual && cite.visualDescription ? (
                    <p className="text-[11px] text-slate-300 leading-snug line-clamp-3">
                      {cite.visualDescription}
                    </p>
                  ) : (
                    <p className="text-[11px] text-slate-400 leading-snug line-clamp-3">
                      “{cite.excerpt}”
                    </p>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-between pt-1.5 border-t border-slate-800/70 gap-2">
                <span className="text-[10px] text-slate-500 truncate">
                  {cite.bbox ? 'Exact region highlight ready' : `Page ${cite.pageNumber} source`}
                </span>
                <div className="flex items-center space-x-1.5 shrink-0">
                  {fullImage && isVisual && (
                    <button
                      type="button"
                      onClick={() =>
                        setLightboxImage({
                          url: fullImage,
                          title: `${cite.documentName} — Page ${cite.pageNumber}${
                            cite.figureNumber ? ` (${cite.figureNumber})` : ''
                          }`,
                          subtitle: cite.visualDescription || cite.excerpt,
                        })
                      }
                      className="px-2 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-[11px] text-slate-200 border border-slate-800 flex items-center space-x-1 transition-colors"
                    >
                      <ImageIcon className="w-3 h-3 text-blue-400" />
                      <span>Diagram</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!cite.docId}
                    onClick={() => {
                      if (!cite.docId) return;
                      onInspectSource({
                        docId: cite.docId,
                        pageNumber: cite.pageNumber || 1,
                        bbox: cite.bbox,
                        label: cite.figureNumber || `Page ${cite.pageNumber}`,
                        messageId,
                      });
                    }}
                    className="px-2.5 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 text-[11px] font-medium flex items-center space-x-1 transition-colors disabled:opacity-40"
                  >
                    {isYoutubeCite ? <Play className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                    <span>
                      {isSpreadsheetCite
                        ? `View Sheet ${cite.pageNumber}`
                        : isYoutubeCite
                          ? `Watch @ ${cite.figureNumber || `Seg ${cite.pageNumber}`}`
                          : `View PDF Pg ${cite.pageNumber}`}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Diagram / Source Lightbox Modal */}
      {lightboxImage && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setLightboxImage(null)}
        >
          <div
            className="max-w-4xl w-full max-h-[90vh] bg-slate-900 border border-slate-700 rounded-2xl overflow-hidden flex flex-col shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-slate-800 bg-slate-950 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h4 className="text-xs font-semibold text-white truncate">{lightboxImage.title}</h4>
                {lightboxImage.subtitle && (
                  <p className="text-[11px] text-slate-400 truncate mt-0.5">
                    {lightboxImage.subtitle}
                  </p>
                )}
              </div>
              <div className="flex items-center space-x-2 shrink-0">
                <a
                  href={lightboxImage.url}
                  target="_blank"
                  rel="noreferrer"
                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                  title="Open full image in new tab"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
                <button
                  type="button"
                  onClick={() => setLightboxImage(null)}
                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 min-h-0 overflow-auto p-4 bg-slate-950 flex items-center justify-center">
              <img
                src={lightboxImage.url}
                alt={lightboxImage.title}
                className="max-w-full max-h-[75vh] object-contain rounded-lg bg-white shadow-lg"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
