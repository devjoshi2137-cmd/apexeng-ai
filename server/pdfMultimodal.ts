import crypto from 'crypto';
import path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import { createCanvas, loadImage, type Canvas } from '@napi-rs/canvas';
import { config } from './config.js';
import type { DetectedRawBox, ExtractedPage } from './pdfExtractor.js';
import { storage } from './storage.js';
import type {
  NormalizedBoundingBox,
  PageClassificationInfo,
  VisualSourceKind,
} from './types.js';

export interface RenderedPageInfo {
  pageNumber: number;
  pageWidth: number;
  pageHeight: number;
  renderWidth: number;
  renderHeight: number;
  pageImageFileName: string;
  pageThumbFileName: string;
}

export interface ExtractedVisualRegion {
  id: string;
  pageNumber: number;
  sourceKind: VisualSourceKind;
  bbox: NormalizedBoundingBox;
  imageWidth: number;
  imageHeight: number;
  sha256: string;
  fileName: string;
  thumbFileName: string;
  figureNumber?: string;
  figureTitle?: string;
  associatedText: string;
  needsOcr: boolean;
  needsVision: boolean;
  /** Temporary in-memory buffer only when freshly created; read from disk on demand to keep RAM flat */
  imageBuffer?: Buffer;
}

export interface MultimodalExtractionOutput {
  renderedPages: RenderedPageInfo[];
  visualRegions: ExtractedVisualRegion[];
}

function encodeCanvas(canvas: Canvas, format: 'jpeg' | 'png' = config.imageOutputFormat): Buffer {
  if (format === 'jpeg') {
    return canvas.toBuffer('image/jpeg', config.jpegQuality);
  }
  return canvas.toBuffer('image/png');
}

function resizeCanvasIfNeeded(source: Canvas, maxDimension: number): Canvas {
  const maxSide = Math.max(source.width, source.height);
  if (maxSide <= maxDimension) return source;
  const ratio = maxDimension / maxSide;
  const w = Math.max(1, Math.round(source.width * ratio));
  const h = Math.max(1, Math.round(source.height * ratio));
  const resized = createCanvas(w, h);
  const rctx = resized.getContext('2d');
  rctx.fillStyle = '#ffffff';
  rctx.fillRect(0, 0, w, h);
  rctx.drawImage(source, 0, 0, w, h);
  return resized;
}

function createScaledThumbnail(sourceCanvas: Canvas, maxWidth = 340): Buffer {
  const ratio = Math.min(1, maxWidth / Math.max(1, sourceCanvas.width));
  const w = Math.max(1, Math.round(sourceCanvas.width * ratio));
  const h = Math.max(1, Math.round(sourceCanvas.height * ratio));
  const thumbCanvas = createCanvas(w, h);
  const tctx = thumbCanvas.getContext('2d');
  tctx.fillStyle = '#ffffff';
  tctx.fillRect(0, 0, w, h);
  tctx.drawImage(sourceCanvas, 0, 0, w, h);
  const buf = encodeCanvas(thumbCanvas, 'png');
  thumbCanvas.width = 0;
  thumbCanvas.height = 0;
  return buf;
}

function pdfRectToNormalized(
  box: DetectedRawBox,
  pageWidth: number,
  pageHeight: number,
  padPts = 8
): NormalizedBoundingBox {
  const minX = Math.max(0, box.minX - padPts);
  const minY = Math.max(0, box.minY - padPts);
  const maxX = Math.min(pageWidth, box.maxX + padPts);
  const maxY = Math.min(pageHeight, box.maxY + padPts);

  const normX = minX / pageWidth;
  const normY = (pageHeight - maxY) / pageHeight;
  const normW = (maxX - minX) / pageWidth;
  const normH = (maxY - minY) / pageHeight;

  return {
    x: Math.max(0, Math.min(1, Number(normX.toFixed(4)))),
    y: Math.max(0, Math.min(1, Number(normY.toFixed(4)))),
    width: Math.max(0.01, Math.min(1 - Math.max(0, normX), Number(normW.toFixed(4)))),
    height: Math.max(0.01, Math.min(1 - Math.max(0, normY), Number(normH.toFixed(4)))),
    pageWidth,
    pageHeight,
  };
}

function cropCanvasRegion(
  pageCanvas: Canvas,
  bbox: NormalizedBoundingBox,
  maxDimension: number,
  minDimension = 0
): { buffer: Buffer; thumbBuffer: Buffer; width: number; height: number } {
  const sx = Math.max(0, Math.floor(bbox.x * pageCanvas.width));
  const sy = Math.max(0, Math.floor(bbox.y * pageCanvas.height));
  const sw = Math.max(16, Math.min(pageCanvas.width - sx, Math.ceil(bbox.width * pageCanvas.width)));
  const sh = Math.max(16, Math.min(pageCanvas.height - sy, Math.ceil(bbox.height * pageCanvas.height)));

  const maxSide = Math.max(sw, sh);
  let targetW = sw;
  let targetH = sh;
  if (minDimension > 0 && maxSide < minDimension) {
    const upScale = Math.min(2.5, minDimension / maxSide);
    targetW = Math.max(1, Math.round(sw * upScale));
    targetH = Math.max(1, Math.round(sh * upScale));
  }

  const cropCanvas = createCanvas(targetW, targetH);
  const cctx = cropCanvas.getContext('2d');
  cctx.imageSmoothingEnabled = true;
  cctx.fillStyle = '#ffffff';
  cctx.fillRect(0, 0, targetW, targetH);
  cctx.drawImage(pageCanvas, sx, sy, sw, sh, 0, 0, targetW, targetH);

  const finalCanvas = resizeCanvasIfNeeded(cropCanvas, maxDimension);
  // Save crop as PNG for crisp OCR/Vision & exact asset endpoint compatibility
  const buffer = finalCanvas.toBuffer('image/png');
  const thumbBuffer = createScaledThumbnail(finalCanvas, 340);
  const width = finalCanvas.width;
  const height = finalCanvas.height;

  if (finalCanvas !== cropCanvas) {
    finalCanvas.width = 0;
    finalCanvas.height = 0;
  }
  cropCanvas.width = 0;
  cropCanvas.height = 0;

  return { buffer, thumbBuffer, width, height };
}

const QUADRANT_TILES: Array<{
  idSuffix: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}> = [
  { idSuffix: 'q1-tl', label: 'Quadrant 1 (Top-Left)', x: 0, y: 0, width: 0.64, height: 0.64 },
  { idSuffix: 'q2-tr', label: 'Quadrant 2 (Top-Right)', x: 0.36, y: 0, width: 0.64, height: 0.64 },
  { idSuffix: 'q3-bl', label: 'Quadrant 3 (Bottom-Left)', x: 0, y: 0.36, width: 0.64, height: 0.64 },
  { idSuffix: 'q4-br', label: 'Quadrant 4 (Bottom-Right)', x: 0.36, y: 0.36, width: 0.64, height: 0.64 },
];

function sliceCanvasIntoOverlappingQuadrants(params: {
  sourceCanvas: Canvas;
  docId: string;
  docName: string;
  pageNumber: number;
  pageWidth: number;
  pageHeight: number;
  associatedText: string;
  maxTileDim?: number;
  minTileDim?: number;
  seenHashes?: Set<string>;
}): ExtractedVisualRegion[] {
  const {
    sourceCanvas,
    docId,
    docName,
    pageNumber,
    pageWidth,
    pageHeight,
    associatedText,
    maxTileDim = 1800,
    minTileDim = 1400,
    seenHashes,
  } = params;

  const tiles: ExtractedVisualRegion[] = [];
  for (const q of QUADRANT_TILES) {
    const bbox: NormalizedBoundingBox = {
      x: q.x,
      y: q.y,
      width: q.width,
      height: q.height,
      pageWidth,
      pageHeight,
    };
    const cropped = cropCanvasRegion(sourceCanvas, bbox, maxTileDim, minTileDim);
    const sha256 = crypto.createHash('sha256').update(cropped.buffer).digest('hex');
    if (seenHashes?.has(sha256)) continue;
    seenHashes?.add(sha256);

    const fileName = `page-${pageNumber}-${q.idSuffix}.png`;
    const thumbFileName = `page-${pageNumber}-${q.idSuffix}-thumb.png`;
    storage.saveAssetBuffer(docId, fileName, cropped.buffer);
    storage.saveAssetBuffer(docId, thumbFileName, cropped.thumbBuffer);

    tiles.push({
      id: `${docId}-p${pageNumber}-${q.idSuffix}`,
      pageNumber,
      sourceKind: 'embedded_image',
      bbox,
      imageWidth: cropped.width,
      imageHeight: cropped.height,
      sha256,
      fileName,
      thumbFileName,
      figureNumber: q.label,
      figureTitle: `${docName} — ${q.label}`,
      associatedText: `${associatedText} [Zoomed ${q.label}]`,
      needsOcr: true,
      needsVision: true,
    });
  }
  return tiles;
}

function findNearestCaption(
  bbox: NormalizedBoundingBox,
  pageInfo: ExtractedPage
): { figureNumber?: string; figureTitle?: string } {
  if (!pageInfo.captions || pageInfo.captions.length === 0) return {};

  const regionCenterX = bbox.x + bbox.width / 2;
  const regionBottom = bbox.y + bbox.height;
  const regionTop = bbox.y;

  let best: (typeof pageInfo.captions)[0] | null = null;
  let bestDist = Infinity;

  for (const cap of pageInfo.captions) {
    const capCenterX = cap.bbox.x + cap.bbox.width / 2;
    const verticalDist = Math.min(
      Math.abs(cap.bbox.y - regionBottom),
      Math.abs(regionTop - (cap.bbox.y + cap.bbox.height))
    );
    const horizontalPenalty = Math.abs(capCenterX - regionCenterX) * 0.4;
    const score = verticalDist + horizontalPenalty;
    if (score < 0.25 && score < bestDist) {
      bestDist = score;
      best = cap;
    }
  }

  if (!best) return {};
  return {
    figureNumber: `${best.kind === 'table' ? 'Table' : 'Figure'} ${best.number}`,
    figureTitle: best.title,
  };
}

function countTextInsideBox(page: ExtractedPage, bbox: NormalizedBoundingBox): number {
  let chars = 0;
  for (const line of page.lines) {
    const cx = line.bbox.x + line.bbox.width / 2;
    const cy = line.bbox.y + line.bbox.height / 2;
    if (
      cx >= bbox.x - 0.02 &&
      cx <= bbox.x + bbox.width + 0.02 &&
      cy >= bbox.y - 0.02 &&
      cy <= bbox.y + bbox.height + 0.02
    ) {
      chars += line.text.replace(/\s+/g, '').length;
    }
  }
  return chars;
}

/**
 * Adaptive selective renderer:
 * - Renders ONLY pages classified as needing visual extraction or OCR (skips text_only & text tables!)
 * - Uses adaptive DPI (previewRenderDpi for standard figures, highResRenderDpi for scanned/dense pages)
 * - Uses disk caching so resumed jobs never re-render already cached pages
 * - Releases canvas memory immediately after every page so RAM stays flat on 800+ page PDFs
 */
export async function extractMultimodalPageAssets(
  pdfBuffer: Buffer,
  docId: string,
  extractedPages: ExtractedPage[],
  options?: {
    classifications?: PageClassificationInfo[];
    alreadyRenderedPages?: number[];
    previewRenderDpi?: number;
    highResRenderDpi?: number;
    maxImageDimension?: number;
    onPageRendered?: (pageNumber: number, renderedCount: number, totalTargetPages: number) => void;
    shouldCancel?: () => boolean;
  }
): Promise<MultimodalExtractionOutput> {
  const classifications =
    options?.classifications ||
    extractedPages
      .map((p) => p.classification)
      .filter((c): c is PageClassificationInfo => Boolean(c));

  const targetPages =
    classifications.length > 0
      ? classifications.filter((c) => c.needsRender)
      : extractedPages.map((p) => ({
          pageNumber: p.pageNumber,
          classification: (p.charCount < 40 ? 'scanned_page' : 'engineering_diagram') as
            | 'scanned_page'
            | 'engineering_diagram',
          needsRender: true,
          needsOcr: p.charCount < 40,
          needsVision: true,
          embeddedImageCount: 0,
          vectorClusterCount: p.detectedBoxes?.length ?? 0,
          hasFigureCaption: p.captions.length > 0,
          hasTableCaption: false,
          textCharCount: p.charCount,
          reason: 'Fallback visual check',
        }));

  const renderedPages: RenderedPageInfo[] = [];
  const visualRegions: ExtractedVisualRegion[] = [];
  const seenHashes = new Set<string>();

  if (targetPages.length === 0) {
    return { renderedPages, visualRegions };
  }

  const previewDpi = options?.previewRenderDpi ?? config.previewRenderDpi;
  const highResDpi = options?.highResRenderDpi ?? config.highResRenderDpi;
  const maxDim = options?.maxImageDimension ?? config.maxImageDimension;
  const alreadyRenderedSet = new Set(options?.alreadyRenderedPages || []);

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const require = createRequire(import.meta.url);
  const pdfjsPkgDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const fontsUrl = pathToFileURL(path.join(pdfjsPkgDir, 'standard_fonts')).href;
  const standardFontDataUrl = fontsUrl.endsWith('/') ? fontsUrl : `${fontsUrl}/`;

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBuffer),
    useSystemFonts: true,
    standardFontDataUrl,
    verbosity: 0,
  });

  const pdfDoc = await loadingTask.promise;

  try {
    for (let idx = 0; idx < targetPages.length; idx++) {
      if (options?.shouldCancel?.()) {
        throw new Error('JOB_CANCELLED');
      }

      const cls = targetPages[idx];
      const pageNum = cls.pageNumber;
      const pageMeta = extractedPages.find((p) => p.pageNumber === pageNum);
      if (!pageMeta) continue;

      const pageImageFileName = `page-${pageNum}.png`;
      const pageThumbFileName = `page-${pageNum}-thumb.png`;

      // Skip re-rendering if cached on disk from an earlier interrupted run
      if (
        alreadyRenderedSet.has(pageNum) &&
        storage.assetExists(docId, pageImageFileName) &&
        storage.assetExists(docId, pageThumbFileName)
      ) {
        if (options?.onPageRendered) {
          options.onPageRendered(pageNum, idx + 1, targetPages.length);
        }
        continue;
      }

      const useHighRes =
        cls.classification === 'scanned_page' ||
        cls.classification === 'mixed_visual' ||
        cls.classification === 'engineering_diagram' ||
        cls.vectorClusterCount >= 2;
      const dpi = useHighRes ? Math.max(highResDpi, cls.vectorClusterCount >= 10 ? 220 : highResDpi) : previewDpi;
      const scale = Math.max(1.0, Math.min(3.5, dpi / 72));

      const page = await pdfDoc.getPage(pageNum);
      const baseVp = page.getViewport({ scale: 1 });
      const renderVp = page.getViewport({ scale });

      const rawCanvas = createCanvas(Math.ceil(renderVp.width), Math.ceil(renderVp.height));
      const pageCtx = rawCanvas.getContext('2d');
      pageCtx.fillStyle = '#ffffff';
      pageCtx.fillRect(0, 0, rawCanvas.width, rawCanvas.height);

      await page.render({
        canvasContext: pageCtx as unknown as CanvasRenderingContext2D,
        viewport: renderVp,
        canvas: rawCanvas as unknown as HTMLCanvasElement,
      }).promise;

      const effectiveMaxDim =
        cls.vectorClusterCount >= 10 || cls.classification === 'engineering_diagram'
          ? Math.max(maxDim, 2400)
          : maxDim;
      const pageCanvas = resizeCanvasIfNeeded(rawCanvas, effectiveMaxDim);
      const pageImageBuffer = pageCanvas.toBuffer('image/png');
      const pageThumbBuffer = createScaledThumbnail(pageCanvas, 340);

      storage.saveAssetBuffer(docId, pageImageFileName, pageImageBuffer);
      storage.saveAssetBuffer(docId, pageThumbFileName, pageThumbBuffer);

      renderedPages.push({
        pageNumber: pageNum,
        pageWidth: baseVp.width,
        pageHeight: baseVp.height,
        renderWidth: pageCanvas.width,
        renderHeight: pageCanvas.height,
        pageImageFileName,
        pageThumbFileName,
      });

      const boxes = pageMeta.detectedBoxes || [];

      if (boxes.length === 0) {
        // Scanned page or caption-only figure page -> register full page region
        const pageHash = crypto.createHash('sha256').update(pageImageBuffer).digest('hex');
        if (!seenHashes.has(pageHash)) {
          seenHashes.add(pageHash);
          const assetId = `${docId}-p${pageNum}-full`;
          const fullBbox: NormalizedBoundingBox = {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
            pageWidth: baseVp.width,
            pageHeight: baseVp.height,
          };
          const cap = pageMeta.captions[0];
          visualRegions.push({
            id: assetId,
            pageNumber: pageNum,
            sourceKind: 'full_page',
            bbox: fullBbox,
            imageWidth: pageCanvas.width,
            imageHeight: pageCanvas.height,
            sha256: pageHash,
            fileName: pageImageFileName,
            thumbFileName: pageThumbFileName,
            figureNumber: cap ? `${cap.kind === 'table' ? 'Table' : 'Figure'} ${cap.number}` : undefined,
            figureTitle: cap?.title,
            associatedText: pageMeta.text.slice(0, 1200),
            needsOcr: cls.needsOcr,
            needsVision: cls.needsVision,
          });
        }
        // For dense schematic/vector sheets on compact PDFs, also extract zoomed 2x2 overlapping quadrant tiles
        if (
          extractedPages.length <= 20 &&
          (cls.vectorClusterCount >= 10 || cls.classification === 'engineering_diagram') &&
          Math.max(pageCanvas.width, pageCanvas.height) >= 1200
        ) {
          const denseTiles = sliceCanvasIntoOverlappingQuadrants({
            sourceCanvas: pageCanvas,
            docId,
            docName: pageMeta.captions[0]?.title || `PDF Page ${pageNum}`,
            pageNumber: pageNum,
            pageWidth: baseVp.width,
            pageHeight: baseVp.height,
            associatedText: pageMeta.text.slice(0, 1000),
            maxTileDim: 1800,
            seenHashes,
          });
          visualRegions.push(...denseTiles);
        }
      } else {
        let regionIdx = 0;
        for (const box of boxes) {
          const bbox = pdfRectToNormalized(box, baseVp.width, baseVp.height, 8);
          const cropped = cropCanvasRegion(pageCanvas, bbox, maxDim);
          const sha256 = crypto.createHash('sha256').update(cropped.buffer).digest('hex');

          if (seenHashes.has(sha256)) continue;
          seenHashes.add(sha256);

          regionIdx += 1;
          const assetId = `${docId}-p${pageNum}-v${regionIdx}`;
          const fileName = `${assetId}.png`;
          const thumbFileName = `${assetId}-thumb.png`;

          storage.saveAssetBuffer(docId, fileName, cropped.buffer);
          storage.saveAssetBuffer(docId, thumbFileName, cropped.thumbBuffer);

          const caption = findNearestCaption(bbox, pageMeta);
          const insideChars = countTextInsideBox(pageMeta, bbox);
          // Selective OCR: run OCR only if embedded raster image OR sparse PDF text inside region
          const needsOcr = box.sourceKind === 'embedded_image' || insideChars < 20;

          visualRegions.push({
            id: assetId,
            pageNumber: pageNum,
            sourceKind: box.sourceKind,
            bbox,
            imageWidth: cropped.width,
            imageHeight: cropped.height,
            sha256,
            fileName,
            thumbFileName,
            figureNumber: caption.figureNumber,
            figureTitle: caption.figureTitle,
            associatedText: pageMeta.text.slice(0, 1200),
            needsOcr,
            needsVision: cls.needsVision,
          });
        }
      }

      // Immediately release canvas memory
      if (pageCanvas !== rawCanvas) {
        pageCanvas.width = 0;
        pageCanvas.height = 0;
      }
      rawCanvas.width = 0;
      rawCanvas.height = 0;
      page.cleanup();

      if (options?.onPageRendered) {
        options.onPageRendered(pageNum, idx + 1, targetPages.length);
      }

      await new Promise((r) => setImmediate(r));
    }
  } finally {
    await pdfDoc.cleanup();
    await loadingTask.destroy();
  }

  return { renderedPages, visualRegions };
}

/**
 * On-demand single-page thumbnail generator for text-only pages that skipped pre-rendering during indexing.
 */
export async function renderSinglePageThumbnailOnDemand(
  pdfBuffer: Buffer,
  docId: string,
  pageNumber: number
): Promise<Buffer | null> {
  const thumbFileName = `page-${pageNumber}-thumb.png`;
  const cached = storage.readAssetBuffer(docId, thumbFileName);
  if (cached) return cached;

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const require = createRequire(import.meta.url);
  const pdfjsPkgDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const fontsUrl = pathToFileURL(path.join(pdfjsPkgDir, 'standard_fonts')).href;
  const standardFontDataUrl = fontsUrl.endsWith('/') ? fontsUrl : `${fontsUrl}/`;

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBuffer),
    useSystemFonts: true,
    standardFontDataUrl,
    verbosity: 0,
  });

  const pdfDoc = await loadingTask.promise;
  try {
    if (pageNumber < 1 || pageNumber > pdfDoc.numPages) return null;
    const page = await pdfDoc.getPage(pageNumber);
    const scale = Math.max(0.8, config.initialInspectDpi / 72);
    const vp = page.getViewport({ scale });
    const canvas = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({
      canvasContext: ctx as unknown as CanvasRenderingContext2D,
      viewport: vp,
      canvas: canvas as unknown as HTMLCanvasElement,
    }).promise;

    const thumbBuf = createScaledThumbnail(canvas, 340);
    storage.saveAssetBuffer(docId, thumbFileName, thumbBuf);
    canvas.width = 0;
    canvas.height = 0;
    page.cleanup();
    return thumbBuf;
  } finally {
    await pdfDoc.cleanup();
    await loadingTask.destroy();
  }
}

/**
 * Decodes an uploaded standalone schematic diagram / engineering image (.png/.jpg/.webp/.bmp),
 * normalizes it to crisp high-res PNG + thumbnail on disk, and returns an ExtractedVisualRegion for OCR & Gemini Vision.
 */
export async function extractStandaloneImageAsset(
  imageBuffer: Buffer,
  docId: string,
  docName: string,
  maxDimension = config.maxImageDimension
): Promise<{
  region: ExtractedVisualRegion;
  regions: ExtractedVisualRegion[];
  width: number;
  height: number;
}> {
  const img = await loadImage(imageBuffer);
  const srcW = Math.max(1, img.width || 100);
  const srcH = Math.max(1, img.height || 100);

  const rawCanvas = createCanvas(srcW, srcH);
  const rawCtx = rawCanvas.getContext('2d');
  rawCtx.fillStyle = '#ffffff';
  rawCtx.fillRect(0, 0, srcW, srcH);
  rawCtx.drawImage(img, 0, 0, srcW, srcH);

  // Preserve up to 2400px for crisp full-sheet schematics
  const overviewCanvas = resizeCanvasIfNeeded(rawCanvas, Math.max(2200, maxDimension));
  const pngBuffer = overviewCanvas.toBuffer('image/png');
  const thumbBuffer = createScaledThumbnail(overviewCanvas, 340);

  const regionFile = 'page-1-region-1.png';
  const pageFile = 'page-1.png';
  const thumbFile = 'page-1-thumb.png';

  storage.saveAssetBuffer(docId, regionFile, pngBuffer);
  storage.saveAssetBuffer(docId, pageFile, pngBuffer);
  storage.saveAssetBuffer(docId, thumbFile, thumbBuffer);

  const sha256 = crypto.createHash('sha256').update(pngBuffer).digest('hex');
  const outW = overviewCanvas.width;
  const outH = overviewCanvas.height;

  const overviewRegion: ExtractedVisualRegion = {
    id: `${docId}-p1-schematic`,
    pageNumber: 1,
    sourceKind: 'embedded_image',
    bbox: {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      pageWidth: outW,
      pageHeight: outH,
    },
    imageWidth: outW,
    imageHeight: outH,
    sha256,
    fileName: regionFile,
    thumbFileName: thumbFile,
    figureNumber: 'Full Sheet Overview',
    figureTitle: docName,
    associatedText: `Full-sheet engineering schematic diagram uploaded as "${docName}".`,
    needsOcr: true,
    needsVision: true,
    imageBuffer: pngBuffer,
  };

  const regions: ExtractedVisualRegion[] = [overviewRegion];

  // For dense / large / multi-block schematic sheets, generate 4 overlapping zoomed quadrant tiles (upscaled >=1400px when needed)
  if (Math.max(srcW, srcH) >= 900 || srcW * srcH >= 550_000) {
    const tileSourceCanvas = resizeCanvasIfNeeded(rawCanvas, 3200);
    const tileHashes = new Set<string>([sha256]);
    const quadrantTiles = sliceCanvasIntoOverlappingQuadrants({
      sourceCanvas: tileSourceCanvas,
      docId,
      docName,
      pageNumber: 1,
      pageWidth: outW,
      pageHeight: outH,
      associatedText: `Engineering schematic "${docName}"`,
      maxTileDim: 1800,
      minTileDim: 1400,
      seenHashes: tileHashes,
    });
    regions.push(...quadrantTiles);
    if (tileSourceCanvas !== rawCanvas && tileSourceCanvas !== overviewCanvas) {
      tileSourceCanvas.width = 0;
      tileSourceCanvas.height = 0;
    }
  }

  if (overviewCanvas !== rawCanvas) {
    overviewCanvas.width = 0;
    overviewCanvas.height = 0;
  }
  rawCanvas.width = 0;
  rawCanvas.height = 0;

  return {
    width: outW,
    height: outH,
    region: overviewRegion,
    regions,
  };
}

/**
 * On-demand single-page PNG renderer for Fast-Indexed docs when a user queries a specific Figure/Diagram/Graph/Schematic.
 */
export async function renderSinglePageForVisionOnDemand(
  pdfBuffer: Buffer,
  docId: string,
  pageNumber: number
): Promise<Buffer | null> {
  const pageFileName = `page-${pageNumber}.png`;
  const cached = storage.readAssetBuffer(docId, pageFileName);
  if (cached) return cached;

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const require = createRequire(import.meta.url);
  const pdfjsPkgDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const fontsUrl = pathToFileURL(path.join(pdfjsPkgDir, 'standard_fonts')).href;
  const standardFontDataUrl = fontsUrl.endsWith('/') ? fontsUrl : `${fontsUrl}/`;

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBuffer.buffer, pdfBuffer.byteOffset, pdfBuffer.byteLength),
    useSystemFonts: true,
    disableFontFace: true,
    standardFontDataUrl,
    verbosity: 0,
  });

  const pdfDoc = await loadingTask.promise;
  try {
    if (pageNumber < 1 || pageNumber > pdfDoc.numPages) return null;
    const page = await pdfDoc.getPage(pageNumber);
    const scale = Math.max(1.5, Math.min(2.6, config.highResRenderDpi / 72));
    const vp = page.getViewport({ scale });
    const canvas = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({
      canvasContext: ctx as unknown as CanvasRenderingContext2D,
      viewport: vp,
      canvas: canvas as unknown as HTMLCanvasElement,
    }).promise;

    const fullBuf = createScaledThumbnail(canvas, 2200);
    const thumbBuf = createScaledThumbnail(canvas, 340);
    storage.saveAssetBuffer(docId, pageFileName, fullBuf);
    storage.saveAssetBuffer(docId, `page-${pageNumber}-thumb.png`, thumbBuf);
    canvas.width = 0;
    canvas.height = 0;
    page.cleanup();
    return fullBuf;
  } finally {
    await pdfDoc.cleanup();
    await loadingTask.destroy();
  }
}
