import crypto from 'crypto';
import type { ExtractedPage } from './pdfExtractor.js';
import type { ContentType, DocumentChunk, NormalizedBoundingBox, VisualAsset } from './types.js';

export interface ChunkingOptions {
  chunkSizeTokens: number;
  chunkOverlapTokens: number;
}

export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  const units = text.match(/[A-Za-z]+|\d+(?:\.\d+)?|[^\sA-Za-z0-9]/g);
  if (!units) return 0;
  let tokens = 0;
  for (const unit of units) {
    tokens += unit.length <= 4 ? 1 : Math.ceil(unit.length / 4);
  }
  return tokens;
}

export function chunkIdToUuid(chunkId: string): string {
  const hash = crypto.createHash('sha256').update(chunkId).digest('hex');
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '4' + hash.slice(13, 16),
    'a' + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join('-');
}

interface TextSegment {
  text: string;
  pageNumber: number;
  tokens: number;
  contentType: ContentType;
  bbox?: NormalizedBoundingBox;
}

function splitLongSegment(segment: TextSegment, maxTokens: number): TextSegment[] {
  if (segment.tokens <= maxTokens) return [segment];

  const lines = segment.text.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length > 1) {
    const out: TextSegment[] = [];
    let buf = '';
    for (const line of lines) {
      const candidate = buf ? `${buf}\n${line}` : line;
      if (estimateTokenCount(candidate) > maxTokens && buf) {
        out.push({
          text: buf,
          pageNumber: segment.pageNumber,
          tokens: estimateTokenCount(buf),
          contentType: segment.contentType,
          bbox: segment.bbox,
        });
        buf = line;
      } else {
        buf = candidate;
      }
    }
    if (buf.trim()) {
      const bufTokens = estimateTokenCount(buf);
      if (bufTokens > maxTokens) {
        out.push(...splitBySentences(buf, segment.pageNumber, maxTokens, segment.contentType, segment.bbox));
      } else {
        out.push({
          text: buf,
          pageNumber: segment.pageNumber,
          tokens: bufTokens,
          contentType: segment.contentType,
          bbox: segment.bbox,
        });
      }
    }
    return out;
  }

  return splitBySentences(segment.text, segment.pageNumber, maxTokens, segment.contentType, segment.bbox);
}

function splitBySentences(
  text: string,
  pageNumber: number,
  maxTokens: number,
  contentType: ContentType,
  bbox?: NormalizedBoundingBox
): TextSegment[] {
  const sentences = text.split(/(?<=[.?!;])\s+(?=[A-Z0-9(\[])/);
  const out: TextSegment[] = [];
  let buf = '';

  for (const sentence of sentences) {
    const candidate = buf ? `${buf} ${sentence}` : sentence;
    if (estimateTokenCount(candidate) > maxTokens && buf) {
      out.push({ text: buf, pageNumber, tokens: estimateTokenCount(buf), contentType, bbox });
      buf = sentence;
    } else {
      buf = candidate;
    }
  }

  if (buf.trim()) {
    if (estimateTokenCount(buf) > maxTokens) {
      const words = buf.split(/\s+/);
      let wordBuf = '';
      for (const word of words) {
        const cand = wordBuf ? `${wordBuf} ${word}` : word;
        if (estimateTokenCount(cand) > maxTokens && wordBuf) {
          out.push({ text: wordBuf, pageNumber, tokens: estimateTokenCount(wordBuf), contentType, bbox });
          wordBuf = word;
        } else {
          wordBuf = cand;
        }
      }
      if (wordBuf.trim()) {
        out.push({ text: wordBuf, pageNumber, tokens: estimateTokenCount(wordBuf), contentType, bbox });
      }
    } else {
      out.push({ text: buf, pageNumber, tokens: estimateTokenCount(buf), contentType, bbox });
    }
  }

  return out;
}

function findParagraphBbox(para: string, page: ExtractedPage): NormalizedBoundingBox | undefined {
  if (!page.lines || page.lines.length === 0) return undefined;
  const paraLines = para
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (paraLines.length === 0) return undefined;

  const firstProbe = paraLines[0].slice(0, 32);
  const lastProbe = paraLines[paraLines.length - 1].slice(0, 32);
  const startIdx = page.lines.findIndex((l) => l.text.includes(firstProbe));
  if (startIdx < 0) return undefined;

  let endIdx = startIdx;
  for (let i = startIdx; i < page.lines.length; i++) {
    if (page.lines[i].text.includes(lastProbe)) {
      endIdx = i;
      break;
    }
  }

  const matched = page.lines.slice(startIdx, Math.max(startIdx + 1, endIdx + 1));
  const minX = Math.min(...matched.map((m) => m.bbox.x));
  const minY = Math.min(...matched.map((m) => m.bbox.y));
  const maxX = Math.max(...matched.map((m) => m.bbox.x + m.bbox.width));
  const maxY = Math.max(...matched.map((m) => m.bbox.y + m.bbox.height));

  return {
    x: Number(minX.toFixed(4)),
    y: Number(minY.toFixed(4)),
    width: Number(Math.max(0.02, maxX - minX).toFixed(4)),
    height: Number(Math.max(0.015, maxY - minY).toFixed(4)),
    pageWidth: page.pageWidth,
    pageHeight: page.pageHeight,
  };
}

function mergePageBboxes(segments: TextSegment[], primaryPage: number): NormalizedBoundingBox | undefined {
  const samePageBoxes = segments
    .filter((s) => s.pageNumber === primaryPage && s.bbox)
    .map((s) => s.bbox!);
  if (samePageBoxes.length === 0) return undefined;

  const minX = Math.min(...samePageBoxes.map((b) => b.x));
  const minY = Math.min(...samePageBoxes.map((b) => b.y));
  const maxX = Math.max(...samePageBoxes.map((b) => b.x + b.width));
  const maxY = Math.max(...samePageBoxes.map((b) => b.y + b.height));

  return {
    x: Number(minX.toFixed(4)),
    y: Number(minY.toFixed(4)),
    width: Number(Math.max(0.02, maxX - minX).toFixed(4)),
    height: Number(Math.max(0.015, maxY - minY).toFixed(4)),
    pageWidth: samePageBoxes[0].pageWidth,
    pageHeight: samePageBoxes[0].pageHeight,
  };
}

export function chunkExtractedPages(
  docId: string,
  docName: string,
  pages: ExtractedPage[],
  options: ChunkingOptions
): DocumentChunk[] {
  const targetTokens = Math.max(200, Math.min(2000, options.chunkSizeTokens));
  const overlapTokens = Math.max(0, Math.min(Math.floor(targetTokens * 0.4), options.chunkOverlapTokens));

  const segments: TextSegment[] = [];
  for (const page of pages) {
    if (!page.text || !page.text.trim()) continue;
    const rawParagraphs = page.text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    for (const para of rawParagraphs) {
      const pipeLines = para.split('\n').filter((l) => l.includes(' | ')).length;
      const contentType: ContentType =
        pipeLines >= 2 ? 'table' : /^(Figure|Fig\.?|Diagram)\s+\d+/i.test(para) ? 'figure_caption' : 'text';
      const bbox = findParagraphBbox(para, page);
      const seg: TextSegment = {
        text: para,
        pageNumber: page.pageNumber,
        tokens: estimateTokenCount(para),
        contentType,
        bbox,
      };
      segments.push(...splitLongSegment(seg, targetTokens));
    }
  }

  if (segments.length === 0) return [];

  const chunks: DocumentChunk[] = [];
  let currentSegments: TextSegment[] = [];
  let currentTokens = 0;
  let chunkIndex = 0;

  const flushChunk = () => {
    if (currentSegments.length === 0) return;
    const text = currentSegments.map((s) => s.text).join('\n\n').trim();
    if (!text) return;

    const pageNumber = currentSegments[0].pageNumber;
    const pageEnd = currentSegments[currentSegments.length - 1].pageNumber;
    const id = `${docId}-chunk-${chunkIndex}`;

    // Preserve specialized contentType if majority of chunk is table or figure caption
    const hasTable = currentSegments.some((s) => s.contentType === 'table');
    const contentType: ContentType = hasTable
      ? 'table'
      : currentSegments.every((s) => s.contentType === 'figure_caption')
      ? 'figure_caption'
      : 'text';

    chunks.push({
      id,
      docId,
      docName,
      pageNumber,
      pageEnd,
      chunkIndex,
      contentType,
      text,
      tokenCount: estimateTokenCount(text),
      charCount: text.length,
      bbox: mergePageBboxes(currentSegments, pageNumber),
      thumbUrl: `/api/assets/${encodeURIComponent(docId)}/page-${pageNumber}-thumb.png`,
    });
    chunkIndex += 1;
  };

  for (const seg of segments) {
    if (currentSegments.length > 0 && currentTokens + seg.tokens > targetTokens) {
      flushChunk();

      const overlapSegs: TextSegment[] = [];
      let overlapSum = 0;
      for (let i = currentSegments.length - 1; i >= 0; i--) {
        const candidate = currentSegments[i];
        if (overlapSum + candidate.tokens > overlapTokens && overlapSegs.length > 0) {
          break;
        }
        overlapSegs.unshift(candidate);
        overlapSum += candidate.tokens;
        if (overlapSum >= overlapTokens) break;
      }

      currentSegments = overlapSegs;
      currentTokens = overlapSum;
    }

    currentSegments.push(seg);
    currentTokens += seg.tokens;
  }

  flushChunk();
  return chunks;
}

/**
 * Generates searchable multimodal chunks (visual descriptions + OCR text) for all extracted VisualAssets.
 */
export function buildVisualAndOcrChunks(
  docId: string,
  docName: string,
  assets: VisualAsset[],
  startingChunkIndex: number
): DocumentChunk[] {
  const out: DocumentChunk[] = [];
  let idx = startingChunkIndex;

  for (const asset of assets) {
    const assetUrl = `/api/assets/${encodeURIComponent(docId)}/${encodeURIComponent(asset.fileName)}`;
    const thumbUrl = `/api/assets/${encodeURIComponent(docId)}/${encodeURIComponent(asset.thumbFileName)}`;

    const visualLines = [
      `[${asset.contentType.toUpperCase()} ON PAGE ${asset.pageNumber}]`,
      asset.figureNumber ? `Figure/Table: ${asset.figureNumber}` : '',
      asset.figureTitle ? `Title: ${asset.figureTitle}` : '',
      `Type: ${asset.diagramType}`,
      asset.visualDescription ? `Visual Description: ${asset.visualDescription}` : '',
      asset.technicalExplanation ? `Technical Explanation: ${asset.technicalExplanation}` : '',
      asset.mainComponents.length > 0 ? `Components: ${asset.mainComponents.join(', ')}` : '',
      asset.labelsAndAnnotations.length > 0
        ? `Labels & Annotations: ${asset.labelsAndAnnotations.join(', ')}`
        : '',
      asset.connectionsAndRelationships.length > 0
        ? `Relationships: ${asset.connectionsAndRelationships.join('; ')}`
        : '',
      asset.directionOfFlow ? `Flow Direction: ${asset.directionOfFlow}` : '',
      asset.inputOutput ? `Inputs/Outputs: ${asset.inputOutput}` : '',
      asset.numericalValues.length > 0 ? `Numerical Values: ${asset.numericalValues.join(', ')}` : '',
      asset.engineeringProcesses ? `Engineering Process: ${asset.engineeringProcesses}` : '',
      asset.ocrText ? `OCR Extracted Labels: ${asset.ocrText}` : '',
      asset.visionUncertainty ? `Visual Uncertainty: ${asset.visionUncertainty}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    if (visualLines.trim()) {
      out.push({
        id: `${docId}-vis-${idx}`,
        docId,
        docName,
        pageNumber: asset.pageNumber,
        pageEnd: asset.pageNumber,
        chunkIndex: idx++,
        contentType: asset.contentType,
        text: visualLines,
        tokenCount: estimateTokenCount(visualLines),
        charCount: visualLines.length,
        imageId: asset.id,
        figureNumber: asset.figureNumber,
        figureTitle: asset.figureTitle,
        visualDescription: asset.visualDescription || asset.technicalExplanation,
        ocrText: asset.ocrText || undefined,
        ocrConfidence: asset.ocrConfidence,
        bbox: asset.bbox,
        assetUrl,
        thumbUrl,
      });
    }

    // Create dedicated OCR chunk when OCR extracted substantial text (especially for scanned pages/diagrams)
    if (asset.ocrText && asset.ocrText.replace(/\s+/g, '').length >= 20) {
      const ocrHeader = `[OCR TEXT FROM ${asset.sourceKind === 'full_page' ? 'SCANNED PAGE' : 'DIAGRAM'} PAGE ${asset.pageNumber}${
        asset.figureNumber ? ` (${asset.figureNumber})` : ''
      } | Confidence: ${asset.ocrConfidence}%]\n${asset.ocrText}`;

      out.push({
        id: `${docId}-ocr-${idx}`,
        docId,
        docName,
        pageNumber: asset.pageNumber,
        pageEnd: asset.pageNumber,
        chunkIndex: idx++,
        contentType: 'ocr_text',
        text: ocrHeader,
        tokenCount: estimateTokenCount(ocrHeader),
        charCount: ocrHeader.length,
        imageId: asset.id,
        figureNumber: asset.figureNumber,
        figureTitle: asset.figureTitle,
        visualDescription: asset.visualDescription || undefined,
        ocrText: asset.ocrText,
        ocrConfidence: asset.ocrConfidence,
        bbox: asset.bbox,
        assetUrl,
        thumbUrl,
      });
    }
  }

  return out;
}
