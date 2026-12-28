import path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import type {
  NormalizedBoundingBox,
  PageClassification,
  PageClassificationInfo,
} from './types.js';

export interface TextLineBlock {
  text: string;
  bbox: NormalizedBoundingBox;
  isHeading?: boolean;
  captionMatch?: { kind: 'figure' | 'table'; number: string; title: string };
}

export interface DetectedRawBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  sourceKind: 'embedded_image' | 'vector_region';
}

export interface ExtractedPage {
  pageNumber: number;
  pageWidth: number;
  pageHeight: number;
  text: string;
  charCount: number;
  lines: TextLineBlock[];
  captions: Array<{ kind: 'figure' | 'table'; number: string; title: string; bbox: NormalizedBoundingBox }>;
  detectedBoxes?: DetectedRawBox[];
  classification?: PageClassificationInfo;
}

export interface PdfExtractionResult {
  pageCount: number;
  pages: ExtractedPage[];
  classifications: PageClassificationInfo[];
  totalChars: number;
  ocrRequired: boolean;
  metadata: {
    title?: string;
    author?: string;
    subject?: string;
    creator?: string;
  };
}

interface TextItemLike {
  str: string;
  transform: number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
}

const CAPTION_REGEX =
  /^(Figure|Fig\.?|Table|Diagram|Chart|Graph|Plate)\s+(\d+(?:\.\d+)*|[A-Z]\.\d+)(?:\s*[:.\-–—]\s*(.+))?$/i;

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, Number(n.toFixed(4))));
}

function reconstructPageTextAndBlocks(
  items: TextItemLike[],
  pageWidth: number,
  pageHeight: number
): {
  text: string;
  lines: TextLineBlock[];
  captions: ExtractedPage['captions'];
} {
  const positioned = items
    .filter((item) => typeof item.str === 'string' && item.str.trim().length > 0 && Array.isArray(item.transform))
    .map((item) => {
      const x = item.transform[4] ?? 0;
      const y = item.transform[5] ?? 0;
      const fontSize = Math.abs(item.transform[0] || item.transform[3] || item.height || 10);
      const width = item.width ?? item.str.length * fontSize * 0.5;
      return { str: item.str, x, y, width, fontSize };
    });

  if (positioned.length === 0) {
    return { text: '', lines: [], captions: [] };
  }

  positioned.sort((a, b) => {
    const yDiff = b.y - a.y;
    if (Math.abs(yDiff) > Math.max(2.5, Math.min(a.fontSize, b.fontSize) * 0.35)) {
      return yDiff;
    }
    return a.x - b.x;
  });

  const groupedLines: Array<{ y: number; fontSize: number; items: typeof positioned }> = [];
  for (const item of positioned) {
    const lastLine = groupedLines[groupedLines.length - 1];
    const yTol = Math.max(2.5, item.fontSize * 0.35);
    if (lastLine && Math.abs(lastLine.y - item.y) <= yTol) {
      lastLine.items.push(item);
    } else {
      groupedLines.push({ y: item.y, fontSize: item.fontSize, items: [item] });
    }
  }

  const outputLines: string[] = [];
  const lineBlocks: TextLineBlock[] = [];
  const captions: ExtractedPage['captions'] = [];
  let prevLineY: number | null = null;
  let prevFontSize = 10;

  for (const line of groupedLines) {
    line.items.sort((a, b) => a.x - b.x);

    if (prevLineY !== null) {
      const verticalGap = prevLineY - line.y;
      if (verticalGap > Math.max(line.fontSize, prevFontSize) * 1.75) {
        outputLines.push('');
      }
    }

    let lineText = '';
    let prevEnd = -Infinity;
    let minX = Infinity;
    let maxX = -Infinity;

    for (const item of line.items) {
      const text = item.str.replace(/\s+/g, ' ').trim();
      if (!text) continue;

      minX = Math.min(minX, item.x);
      maxX = Math.max(maxX, item.x + item.width);

      if (lineText.length === 0) {
        lineText = text;
      } else {
        const gap = item.x - prevEnd;
        const spaceApprox = Math.max(2, item.fontSize * 0.25);
        if (gap > item.fontSize * 1.8) {
          lineText += ' | ' + text;
        } else if (gap > spaceApprox * 0.5) {
          lineText += ' ' + text;
        } else {
          lineText += text;
        }
      }
      prevEnd = item.x + item.width;
    }

    const trimmed = lineText.trim();
    if (trimmed) {
      outputLines.push(trimmed);

      const safeW = pageWidth || 612;
      const safeH = pageHeight || 792;
      const topPdfY = line.y + line.fontSize * 1.05;
      const boxH = Math.max(line.fontSize * 1.35, 10);

      const bbox: NormalizedBoundingBox = {
        x: clamp01(minX / safeW),
        y: clamp01((safeH - topPdfY) / safeH),
        width: clamp01(Math.max(12, maxX - minX) / safeW),
        height: clamp01(boxH / safeH),
        pageWidth: safeW,
        pageHeight: safeH,
      };

      const capMatch = trimmed.match(CAPTION_REGEX);
      let captionInfo: TextLineBlock['captionMatch'];
      if (capMatch) {
        const kind = /^table/i.test(capMatch[1]) ? 'table' : 'figure';
        captionInfo = {
          kind,
          number: capMatch[2],
          title: (capMatch[3] || trimmed).trim(),
        };
        captions.push({ ...captionInfo, bbox });
      }

      const isHeading =
        trimmed.length <= 100 &&
        (line.fontSize >= 12.5 || /^(section|chapter|\d+(\.\d+)*\s+[A-Z])/i.test(trimmed));

      lineBlocks.push({
        text: trimmed,
        bbox,
        isHeading,
        captionMatch: captionInfo,
      });
    }

    prevLineY = line.y;
    prevFontSize = line.fontSize;
  }

  return {
    text: outputLines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    lines: lineBlocks,
    captions,
  };
}

type Matrix = [number, number, number, number, number, number];

function multiplyMatrices(m1: Matrix, m2: Matrix): Matrix {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyTransform(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function boxesOverlapOrClose(a: DetectedRawBox, b: DetectedRawBox, pad: number): boolean {
  return !(
    a.maxX + pad < b.minX ||
    b.maxX + pad < a.minX ||
    a.maxY + pad < b.minY ||
    b.maxY + pad < a.minY
  );
}

function mergeDetectedBoxes(a: DetectedRawBox, b: DetectedRawBox): DetectedRawBox {
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
    sourceKind: a.sourceKind === 'embedded_image' ? a.sourceKind : b.sourceKind,
  };
}

function clusterVectorPrimitives(
  primitives: DetectedRawBox[],
  pageWidth: number,
  pageHeight: number
): DetectedRawBox[] {
  if (primitives.length === 0) return [];

  const meaningful = primitives.filter((b) => {
    const w = b.maxX - b.minX;
    const h = b.maxY - b.minY;
    if (w > pageWidth * 0.92 && h > pageHeight * 0.92) return false;
    if (w < 1 && h < 1) return false;
    return true;
  });

  if (meaningful.length === 0) return [];

  const clusters: Array<{ box: DetectedRawBox; count: number }> = [];
  const mergePad = 24;

  for (const prim of meaningful) {
    let mergedIdx = -1;
    for (let i = 0; i < clusters.length; i++) {
      if (boxesOverlapOrClose(clusters[i].box, prim, mergePad)) {
        clusters[i].box = mergeDetectedBoxes(clusters[i].box, prim);
        clusters[i].count += 1;
        mergedIdx = i;
        break;
      }
    }
    if (mergedIdx === -1) {
      clusters.push({ box: { ...prim }, count: 1 });
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        if (boxesOverlapOrClose(clusters[i].box, clusters[j].box, mergePad)) {
          clusters[i].box = mergeDetectedBoxes(clusters[i].box, clusters[j].box);
          clusters[i].count += clusters[j].count;
          clusters.splice(j, 1);
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }

  return clusters
    .filter((c) => {
      const w = c.box.maxX - c.box.minX;
      const h = c.box.maxY - c.box.minY;
      return w >= 70 && h >= 55 && c.count >= 2;
    })
    .map((c) => c.box);
}

/**
 * Classifies a PDF page using text analysis + fast PDF operator inspection (no pixel rendering).
 */
function classifyPage(params: {
  pageNumber: number;
  text: string;
  charCount: number;
  lines: TextLineBlock[];
  captions: ExtractedPage['captions'];
  embeddedBoxes: DetectedRawBox[];
  vectorClusters: DetectedRawBox[];
  enableVisualDetection: boolean;
}): PageClassificationInfo {
  const {
    pageNumber,
    text,
    charCount,
    lines,
    captions,
    embeddedBoxes,
    vectorClusters,
    enableVisualDetection,
  } = params;

  const hasFigureCaption = captions.some((c) => c.kind === 'figure');
  const hasTableCaption = captions.some((c) => c.kind === 'table');
  const pipeLines = lines.filter((l) => l.text.includes(' | ')).length;
  const isTabular = hasTableCaption || pipeLines >= 3;
  const isGraphCue = /\b(graph|chart|plot|curve|fig\.?\s*\d+.*(?:vs|curve|profile|response))\b/i.test(text);
  const isDiagramCue =
    hasFigureCaption ||
    /\b(schematic|circuit|flowchart|block diagram|system architecture|piping|cross-section)\b/i.test(text);

  const isSparseText = charCount < 60;
  const imgCount = embeddedBoxes.length;
  const vecCount = vectorClusters.length;

  let classification: PageClassification = 'text_only';
  let needsRender = false;
  let needsOcr = false;
  let needsVision = false;
  let reason = 'Reliable extractable text with no visual regions';

  if (isSparseText) {
    classification = 'scanned_page';
    needsRender = true;
    needsOcr = true;
    needsVision = enableVisualDetection;
    reason = `Low extractable text (${charCount} chars); requires rendering + OCR`;
  } else if (!enableVisualDetection) {
    classification = isTabular ? 'table' : 'text_only';
    needsRender = false;
    needsOcr = false;
    needsVision = false;
    reason = 'Visual detection disabled; preserving text/table indexing';
  } else if (imgCount > 0 && vecCount > 0) {
    classification = 'mixed_visual';
    needsRender = true;
    needsOcr = true;
    needsVision = true;
    reason = `Mixed embedded images (${imgCount}) and vector regions (${vecCount})`;
  } else if (imgCount > 0) {
    classification = isGraphCue ? 'graph_or_chart' : 'text_plus_image';
    needsRender = true;
    needsOcr = true;
    needsVision = true;
    reason = `Contains ${imgCount} embedded raster image(s)`;
  } else if (vecCount > 0) {
    if (isGraphCue) {
      classification = 'graph_or_chart';
      reason = `Vector chart/graph detected (${vecCount} region(s))`;
    } else if (isTabular && !isDiagramCue && vecCount <= 2) {
      // Pure text-extracted table with grid rules does not need expensive Vision unless figure caption exists
      classification = 'table';
      needsRender = false;
      needsOcr = false;
      needsVision = false;
      reason = 'Structured text table with grid rules (text layer sufficient)';
      return {
        pageNumber,
        classification,
        needsRender,
        needsOcr,
        needsVision,
        embeddedImageCount: imgCount,
        vectorClusterCount: vecCount,
        hasFigureCaption,
        hasTableCaption,
        textCharCount: charCount,
        reason,
      };
    } else {
      classification = 'engineering_diagram';
      reason = `Vector engineering diagram detected (${vecCount} region(s))`;
    }
    needsRender = true;
    needsOcr = false; // Vector diagrams usually have PDF text labels already, OCR selective on crop if sparse
    needsVision = true;
  } else if (isTabular) {
    classification = 'table';
    needsRender = false;
    needsOcr = false;
    needsVision = false;
    reason = 'Text-extractable technical table';
  } else if (hasFigureCaption) {
    classification = 'engineering_diagram';
    needsRender = true;
    needsOcr = false;
    needsVision = true;
    reason = 'Figure caption detected on page';
  }

  return {
    pageNumber,
    classification,
    needsRender,
    needsOcr,
    needsVision,
    embeddedImageCount: imgCount,
    vectorClusterCount: vecCount,
    hasFigureCaption,
    hasTableCaption,
    textCharCount: charCount,
    reason,
  };
}

/** Clone PDF bytes into a fresh unpooled Uint8Array so pdfjs worker transfer never detaches caller buffers. */
export function clonePdfBytes(pdfBuffer: Buffer): Uint8Array {
  const copy = new Uint8Array(pdfBuffer.byteLength);
  copy.set(pdfBuffer);
  return copy;
}

export async function extractPdfText(
  pdfBuffer: Buffer,
  options?: {
    enableVisualDetection?: boolean;
    skipOperatorScan?: boolean;
    onProgress?: (processedPages: number, totalPages: number) => void;
    shouldCancel?: () => boolean;
  }
): Promise<PdfExtractionResult> {
  const header = pdfBuffer.subarray(0, 8).toString('latin1');
  if (!header.includes('%PDF-')) {
    throw new Error('Invalid PDF file: missing %PDF- header.');
  }

  const enableVisualDetection =
    options?.skipOperatorScan ? false : (options?.enableVisualDetection ?? true);

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const require = createRequire(import.meta.url);
  const pdfjsPkgDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const fontsUrl = pathToFileURL(path.join(pdfjsPkgDir, 'standard_fonts')).href;
  const standardFontDataUrl = fontsUrl.endsWith('/') ? fontsUrl : `${fontsUrl}/`;

  const loadingTask = pdfjs.getDocument({
    data: clonePdfBytes(pdfBuffer),
    useSystemFonts: true,
    disableFontFace: true,
    isOffscreenCanvasSupported: false,
    disableAutoFetch: true,
    standardFontDataUrl,
    verbosity: 0,
  });

  const pdfDoc = await loadingTask.promise;
  const OPS = pdfjs.OPS;

  try {
    const pageCount = pdfDoc.numPages;
    if (!pageCount || pageCount <= 0) {
      throw new Error('PDF contains zero pages.');
    }

    let metadata: PdfExtractionResult['metadata'] = {};
    try {
      const meta = await pdfDoc.getMetadata();
      const info = (meta?.info || {}) as Record<string, unknown>;
      metadata = {
        title: typeof info.Title === 'string' && info.Title.trim() ? info.Title.trim() : undefined,
        author: typeof info.Author === 'string' && info.Author.trim() ? info.Author.trim() : undefined,
        subject: typeof info.Subject === 'string' && info.Subject.trim() ? info.Subject.trim() : undefined,
        creator: typeof info.Creator === 'string' && info.Creator.trim() ? info.Creator.trim() : undefined,
      };
    } catch {
      // Optional metadata
    }

    const pages: ExtractedPage[] = new Array(pageCount);
    const classifications: PageClassificationInfo[] = new Array(pageCount);
    let totalChars = 0;
    let completedPages = 0;

    const extractSinglePage = async (pageNum: number) => {
      try {
        const page = await pdfDoc.getPage(pageNum);
        const viewport = page.getViewport({ scale: 1 });
        const textContent = await page.getTextContent(
          enableVisualDetection ? undefined : ({ includeMarkedContent: false } as never)
        );
        const { text, lines, captions } = reconstructPageTextAndBlocks(
          textContent.items as TextItemLike[],
          viewport.width,
          viewport.height
        );
        const nonWhitespaceChars = text.replace(/\s+/g, '').length;
        totalChars += nonWhitespaceChars;

        const embeddedBoxes: DetectedRawBox[] = [];
        const vectorPrimitives: DetectedRawBox[] = [];

        if (enableVisualDetection) {
          const opList = await page.getOperatorList();
          const ctmStack: Matrix[] = [];
          let ctm: Matrix = [1, 0, 0, 1, 0, 0];

          for (let i = 0; i < opList.fnArray.length; i++) {
            const fn = opList.fnArray[i];
            const args = opList.argsArray[i];

            if (fn === OPS.save) {
              ctmStack.push([...ctm] as Matrix);
            } else if (fn === OPS.restore) {
              ctm = ctmStack.pop() || [1, 0, 0, 1, 0, 0];
            } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
              ctm = multiplyMatrices(ctm, args as Matrix);
            } else if (
              fn === OPS.paintImageXObject ||
              fn === OPS.paintInlineImageXObject ||
              fn === OPS.paintImageMaskXObject ||
              fn === OPS.paintImageXObjectRepeat
            ) {
              const corners = [
                applyTransform(ctm, 0, 0),
                applyTransform(ctm, 1, 0),
                applyTransform(ctm, 0, 1),
                applyTransform(ctm, 1, 1),
              ];
              const xs = corners.map((c) => c[0]);
              const ys = corners.map((c) => c[1]);
              const box: DetectedRawBox = {
                minX: Math.min(...xs),
                minY: Math.min(...ys),
                maxX: Math.max(...xs),
                maxY: Math.max(...ys),
                sourceKind: 'embedded_image',
              };
              if (box.maxX - box.minX >= 36 && box.maxY - box.minY >= 36) {
                embeddedBoxes.push(box);
              }
            } else if (fn === OPS.constructPath && Array.isArray(args)) {
              const minMax = args[2] as ArrayLike<number> | null | undefined;
              if (minMax && typeof minMax.length === 'number' && minMax.length >= 4) {
                const p0 = applyTransform(ctm, minMax[0], minMax[1]);
                const p1 = applyTransform(ctm, minMax[2], minMax[1]);
                const p2 = applyTransform(ctm, minMax[0], minMax[3]);
                const p3 = applyTransform(ctm, minMax[2], minMax[3]);
                const xs = [p0[0], p1[0], p2[0], p3[0]];
                const ys = [p0[1], p1[1], p2[1], p3[1]];
                vectorPrimitives.push({
                  minX: Math.min(...xs),
                  minY: Math.min(...ys),
                  maxX: Math.max(...xs),
                  maxY: Math.max(...ys),
                  sourceKind: 'vector_region',
                });
              }
            }
          }
        }

        const vectorClusters = enableVisualDetection
          ? clusterVectorPrimitives(vectorPrimitives, viewport.width, viewport.height)
          : [];
        const combinedDetected: DetectedRawBox[] = [...embeddedBoxes];
        for (const vc of vectorClusters) {
          if (!combinedDetected.some((eb) => boxesOverlapOrClose(eb, vc, 4))) {
            combinedDetected.push(vc);
          }
        }

        const classification = classifyPage({
          pageNumber: pageNum,
          text,
          charCount: nonWhitespaceChars,
          lines,
          captions,
          embeddedBoxes,
          vectorClusters,
          enableVisualDetection,
        });

        classifications[pageNum - 1] = classification;
        pages[pageNum - 1] = {
          pageNumber: pageNum,
          pageWidth: viewport.width,
          pageHeight: viewport.height,
          text,
          charCount: nonWhitespaceChars,
          lines,
          captions,
          detectedBoxes: combinedDetected,
          classification,
        };

        page.cleanup();
      } catch (pageErr) {
        console.warn(`[PDF] Non-fatal extraction skip on page ${pageNum}:`, pageErr);
        const fallbackClassification: PageClassificationInfo = {
          pageNumber: pageNum,
          classification: 'text_only',
          needsRender: false,
          needsOcr: false,
          needsVision: false,
          embeddedImageCount: 0,
          vectorClusterCount: 0,
          hasFigureCaption: false,
          hasTableCaption: false,
          textCharCount: 0,
          reason: 'Page text stream unavailable',
        };
        classifications[pageNum - 1] = fallbackClassification;
        pages[pageNum - 1] = {
          pageNumber: pageNum,
          pageWidth: 612,
          pageHeight: 792,
          text: '',
          charCount: 0,
          lines: [],
          captions: [],
          detectedBoxes: [],
          classification: fallbackClassification,
        };
      }
      completedPages += 1;
    };

    const BATCH = options?.skipOperatorScan ? 16 : 3;
    const progressStep = Math.min(16, Math.max(4, Math.ceil(pageCount / 40)));
    let lastReportedCompleted = 0;
    for (let start = 1; start <= pageCount; start += BATCH) {
      if (options?.shouldCancel?.()) {
        throw new Error('JOB_CANCELLED');
      }
      const batchNums: number[] = [];
      for (let p = start; p < start + BATCH && p <= pageCount; p++) {
        batchNums.push(p);
      }
      await Promise.all(batchNums.map((p) => extractSinglePage(p)));

      if (
        options?.onProgress &&
        (completedPages - lastReportedCompleted >= progressStep || completedPages === pageCount)
      ) {
        lastReportedCompleted = completedPages;
        options.onProgress(completedPages, pageCount);
      }
      // Always yield to the Node.js event loop between batches so /health and API queries never stall
      await new Promise((r) => setImmediate(r));
    }

    const avgCharsPerPage = totalChars / pageCount;
    const ocrRequired = totalChars < 40 || avgCharsPerPage < 15;

    return {
      pageCount,
      pages,
      classifications,
      totalChars,
      ocrRequired,
      metadata,
    };
  } finally {
    await pdfDoc.cleanup();
    await loadingTask.destroy();
  }
}

/**
 * Phase B Visual Page Detector:
 * Runs operator-list inspection across already-extracted pages to detect embedded images
 * and vector diagrams without re-extracting text.
 */
export async function detectVisualPagesFromPdf(
  pdfBuffer: Buffer,
  pages: ExtractedPage[],
  options?: {
    onProgress?: (processedPages: number, totalPages: number) => void;
    shouldCancel?: () => boolean;
  }
): Promise<{ pages: ExtractedPage[]; classifications: PageClassificationInfo[] }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const require = createRequire(import.meta.url);
  const pdfjsPkgDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const fontsUrl = pathToFileURL(path.join(pdfjsPkgDir, 'standard_fonts')).href;
  const standardFontDataUrl = fontsUrl.endsWith('/') ? fontsUrl : `${fontsUrl}/`;

  const loadingTask = pdfjs.getDocument({
    data: clonePdfBytes(pdfBuffer),
    useSystemFonts: true,
    disableFontFace: true,
    isOffscreenCanvasSupported: false,
    disableAutoFetch: true,
    standardFontDataUrl,
    verbosity: 0,
  });

  const pdfDoc = await loadingTask.promise;
  const OPS = pdfjs.OPS;
  const classifications: PageClassificationInfo[] = [];

  try {
    const total = Math.min(pdfDoc.numPages, pages.length);
    for (let idx = 0; idx < total; idx++) {
      if (options?.shouldCancel?.()) {
        throw new Error('JOB_CANCELLED');
      }

      const pageMeta = pages[idx];
      const pageNum = pageMeta.pageNumber;
      const page = await pdfDoc.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1 });
      const opList = await page.getOperatorList();

      const ctmStack: Matrix[] = [];
      let ctm: Matrix = [1, 0, 0, 1, 0, 0];
      const embeddedBoxes: DetectedRawBox[] = [];
      const vectorPrimitives: DetectedRawBox[] = [];

      for (let i = 0; i < opList.fnArray.length; i++) {
        const fn = opList.fnArray[i];
        const args = opList.argsArray[i];

        if (fn === OPS.save) {
          ctmStack.push([...ctm] as Matrix);
        } else if (fn === OPS.restore) {
          ctm = ctmStack.pop() || [1, 0, 0, 1, 0, 0];
        } else if (fn === OPS.transform && Array.isArray(args) && args.length >= 6) {
          ctm = multiplyMatrices(ctm, args as Matrix);
        } else if (
          fn === OPS.paintImageXObject ||
          fn === OPS.paintInlineImageXObject ||
          fn === OPS.paintImageMaskXObject ||
          fn === OPS.paintImageXObjectRepeat
        ) {
          const corners = [
            applyTransform(ctm, 0, 0),
            applyTransform(ctm, 1, 0),
            applyTransform(ctm, 0, 1),
            applyTransform(ctm, 1, 1),
          ];
          const xs = corners.map((c) => c[0]);
          const ys = corners.map((c) => c[1]);
          const box: DetectedRawBox = {
            minX: Math.min(...xs),
            minY: Math.min(...ys),
            maxX: Math.max(...xs),
            maxY: Math.max(...ys),
            sourceKind: 'embedded_image',
          };
          if (box.maxX - box.minX >= 36 && box.maxY - box.minY >= 36) {
            embeddedBoxes.push(box);
          }
        } else if (fn === OPS.constructPath && Array.isArray(args)) {
          const minMax = args[2] as ArrayLike<number> | null | undefined;
          if (minMax && typeof minMax.length === 'number' && minMax.length >= 4) {
            const p0 = applyTransform(ctm, minMax[0], minMax[1]);
            const p1 = applyTransform(ctm, minMax[2], minMax[1]);
            const p2 = applyTransform(ctm, minMax[0], minMax[3]);
            const p3 = applyTransform(ctm, minMax[2], minMax[3]);
            const xs = [p0[0], p1[0], p2[0], p3[0]];
            const ys = [p0[1], p1[1], p2[1], p3[1]];
            vectorPrimitives.push({
              minX: Math.min(...xs),
              minY: Math.min(...ys),
              maxX: Math.max(...xs),
              maxY: Math.max(...ys),
              sourceKind: 'vector_region',
            });
          }
        }
      }

      const vectorClusters = clusterVectorPrimitives(vectorPrimitives, viewport.width, viewport.height);
      const combinedDetected: DetectedRawBox[] = [...embeddedBoxes];
      for (const vc of vectorClusters) {
        if (!combinedDetected.some((eb) => boxesOverlapOrClose(eb, vc, 4))) {
          combinedDetected.push(vc);
        }
      }

      const classification = classifyPage({
        pageNumber: pageNum,
        text: pageMeta.text,
        charCount: pageMeta.charCount,
        lines: pageMeta.lines,
        captions: pageMeta.captions,
        embeddedBoxes,
        vectorClusters,
        enableVisualDetection: true,
      });

      pageMeta.detectedBoxes = combinedDetected;
      pageMeta.classification = classification;
      classifications.push(classification);

      page.cleanup();

      if (options?.onProgress && (pageNum % 15 === 0 || pageNum === total)) {
        options.onProgress(pageNum, total);
      }
      if (pageNum % 5 === 0) {
        await new Promise((r) => setImmediate(r));
      }
    }

    return { pages, classifications };
  } finally {
    await pdfDoc.cleanup();
    await loadingTask.destroy();
  }
}
