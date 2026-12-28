import crypto from 'crypto';
import type { ExtractedPage } from './pdfExtractor.js';
import type { ChunkRole, ContentType, DocumentChunk, NormalizedBoundingBox, VisualAsset } from './types.js';

export interface ChunkingOptions {
  chunkSizeTokens: number;
  chunkOverlapTokens: number;
}

export function isTocLikeText(text: string): boolean {
  if (!text) return false;
  const solidDotLeaders = (text.match(/\.{4,}\s*\d*/g) || []).length;
  const spacedDotLeaders = (text.match(/(?:\.\s+){4,}\.?\s*\d*/g) || []).length;
  const totalDotLeaders = solidDotLeaders + spacedDotLeaders;
  if (totalDotLeaders >= 2) return true;

  if (/^\s*[ivxlcdm]+\s*(?:\||contents)\b/i.test(text) && (totalDotLeaders >= 1 || /\bcontents\b/i.test(text))) {
    return true;
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length >= 4) {
    const tocLikeLines = lines.filter((l) =>
      /^(?:\d+(?:\.\d+)+|[IVXLCDM]+)\s+[A-Za-z].{3,70}\s+\d{1,4}$/.test(l)
    ).length;
    if (tocLikeLines >= 3) return true;
  }

  const numberedEntries = (
    text.match(/\b\d+\.\d+(?:\.\d+)?\s+[A-Z][a-zA-Z\s-]{3,40}\s*(?:\.\s*){2,}\d+/g) || []
  ).length;
  if (numberedEntries >= 2) return true;

  return false;
}

export function isCommercialOrTransactionalText(text: string): boolean {
  return /\b(?:e-?way\s*bill|ewb\s*no|tax\s*invoice|proforma\s*invoice|invoice\s*(?:no|number|date|#)|order\s*number|purchase\s*order|p\.?\s*o\.?\s*(?:no|number)|payment\s*receipt|receipt\s*(?:no|number|#)|credit\s*memo|debit\s*memo|memorandum|bill\s+of\s+exchange|gstin|hsn|sac|drawer|drawee|payee|cgst|sgst|igst|sub\s*total|subtotal|grand\s*total|total\s*due|amount\s*due|bill\s+to|ship\s+to|remit\s+to|bsb|iban|swift)\b/i.test(
    text || ''
  );
}

export function isFrontMatterOrMetadataText(text: string, pageNumber?: number): boolean {
  if (!text) return false;
  if (isCommercialOrTransactionalText(text)) return false;
  const lower = text.toLowerCase();

  // Strong copyright / publishing / cataloging / permission markers
  let metadataSignals = 0;
  if (/copyright\s*©|©\s*\d{4}\s+by\b|\ball rights reserved\b/i.test(text)) metadataSignals += 3;
  if (/\bu\.?s\.?\s+copyright law\b|\bberne international copyright\b|\breproduction or translation\b/i.test(lower))
    metadataSignals += 3;
  if (/\bcataloging-in-publication\b|\blibrary of congress\b|\blcc\s+[a-z]{1,4}\d+|\blcsh:\b|\bisbn[-:\s0-9x]{6,}/i.test(lower))
    metadataSignals += 3;
  if (/\bpublished by\b|\bprinted in\b|\btypeset in\b|\beditorial\b|\bpress\s*\|\s*[a-z]+/i.test(lower))
    metadataSignals += 2;
  if (/\bfor updates and information\b|\breport any errata\b|\bno warranties or representations\b|\baccept any liabilities\b/i.test(lower))
    metadataSignals += 2;
  if (/\bs\s*i\s*x\s*t\s*h\s+e\s*d\s*i\s*t\s*i\s*o\s*n\b|\b(?:first|second|third|fourth|fifth|sixth|seventh)\s+edition\b/i.test(lower))
    metadataSignals += 2;
  if (/\bnon-profit instructional use\b|\bcommercial purposes\b|\bdownload and print\b/i.test(lower))
    metadataSignals += 2;

  if (metadataSignals >= 3) return true;

  // Preface / Book organization / Roman-numeral front matter pages (early pages without real numbered body chapters)
  const startsWithBodyChapter =
    /(?:^|\n)\s*(?:\d+\.\s+[A-Z][a-zA-Z\s]{3,}|Chapter\s+\d+\b|\d+\.\d+\s+[A-Z])/m.test(text);
  const isPrefaceOrBookMap =
    /\b(?:preface|foreword|acknowledgments?|organization of the book|about the authors?|to the instructor|to the student)\b/i.test(
      lower
    ) ||
    /\bthe book consists of\b|\bchapters,\s*divided into\b|\b(?:fourth|fifth|sixth)\s+(?:\(\d{4}\)\s+and\s+\w+\s+)?editions?\b|\bhomework problems in this chapter\b|\bchapters?\s+\d+(?:,\s*\d+)?,?\s+and\s+\d+\b|\bchapter\s+\d+\s+(?:explores|introduces|covers|discusses|presents)\b/i.test(
      lower
    );

  if (isPrefaceOrBookMap && !startsWithBodyChapter && (!pageNumber || pageNumber <= 16)) {
    return true;
  }

  // Never misclassify commercial/financial documents (invoices, e-way bills, POs, receipts, memos, bills of exchange) as textbook front matter
  if (isCommercialOrTransactionalText(text)) {
    return false;
  }

  // Title-only cover page on early pages
  if (
    pageNumber &&
    pageNumber <= 14 &&
    !startsWithBodyChapter &&
    (text.length < 700 && /\bby\b|\bedition\b|\buniversity\b|\binstitute of technology\b/i.test(lower))
  ) {
    return true;
  }

  return false;
}

export function isBackMatterIndexText(text: string, pageNumber?: number): boolean {
  if (!text) return false;
  if (/^\s*(?:subject|author|citation)\s+index\b/im.test(text)) return true;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length >= 6 && (!pageNumber || pageNumber > 30)) {
    const indexLines = lines.filter((l) =>
      /^[A-Za-z][A-Za-z0-9\s,'’()-]{2,45}(?:,\s*\d{1,4}(?:–\d{1,4})?)+\s*$/.test(l)
    ).length;
    if (indexLines >= Math.max(5, Math.floor(lines.length * 0.55))) return true;
  }
  return false;
}

export function classifyChunkRole(
  text: string,
  pageNumber?: number,
  explicitRole?: ChunkRole
): ChunkRole {
  if (explicitRole) return explicitRole;
  if (isTocLikeText(text)) return 'toc';
  if (isFrontMatterOrMetadataText(text, pageNumber)) return 'front_matter';
  if (isBackMatterIndexText(text, pageNumber)) return 'index';
  return 'body';
}

function cleanPageRunningHeadersFooters(text: string): string {
  const lines = text.split(/\r?\n/);
  const cleaned: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      cleaned.push('');
      continue;
    }

    // Strip standalone Arabic/Roman page-number lines at page top/bottom
    if ((i <= 2 || i >= lines.length - 3) && /^(?:\d{1,4}|[ivxlcdm]{1,6})$/i.test(trimmed)) {
      continue;
    }

    // Strip typical running textbook headers like "4 | Introduction | §1.1", "§1.1 | Heat transfer | 5", "xii | Contents"
    if (
      /^\d{1,4}\s*\|\s*[A-Za-z][^|]{2,45}\|\s*§?\d+(?:\.\d+)*$/i.test(trimmed) ||
      /^§?\d+(?:\.\d+)*\s*\|\s*[A-Za-z][^|]{2,45}\|\s*\d{1,4}$/i.test(trimmed) ||
      /^[ivxlcdm]{1,6}\s*\|\s*Contents$/i.test(trimmed) ||
      /^\d{1,4}\s*\|\s*CHAPTER\s+\d+\./i.test(trimmed) ||
      /^\d{1,4}\s+CHAPTER\s+\d+\.\s+[A-Z0-9\s,&-]{4,60}$/.test(trimmed)
    ) {
      continue;
    }

    cleaned.push(lines[i]);
  }

  return cleaned.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function detectSectionHeadingLine(line: string): string | undefined {
  const t = line.trim();
  if (!t || t.length < 4 || t.length > 105) return undefined;
  if (/[.]{4,}|\|\s*\d+$/.test(t)) return undefined;
  if (
    /^(?:Part\s+[IVX]+\b|Chapter\s+\d+\b|\d+\.\s+[A-Z][a-zA-Z0-9\s,:'’()-]{2,}|§?\d+\.\d+(?:\.\d+)?\s+[A-Z][a-zA-Z0-9\s,:'’()-]{2,})/.test(
      t
    ) ||
    /^(?:Section\s+\d+(?:\.\d+)*\b|Part\s+[A-Z]\b|(?:Tax|Commercial)\s+Invoice\b|Purchase\s+Order\b|E-?Way\s+Bill\b|Bill\s+of\s+Exchange\b|Payment\s+Receipt\b|(?:Credit|Debit|Office)\s+Memo\b)/i.test(
      t
    )
  ) {
    return t.replace(/^§\s*/, '').trim();
  }
  return undefined;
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
  chunkRole: ChunkRole;
  sectionTitle?: string;
  isHeadingStart?: boolean;
  hasEquationOrDef?: boolean;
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
          chunkRole: segment.chunkRole,
          sectionTitle: segment.sectionTitle,
          isHeadingStart: out.length === 0 ? segment.isHeadingStart : false,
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
        out.push(
          ...splitBySentences(
            buf,
            segment.pageNumber,
            maxTokens,
            segment.contentType,
            segment.chunkRole,
            segment.sectionTitle,
            segment.bbox
          )
        );
      } else {
        out.push({
          text: buf,
          pageNumber: segment.pageNumber,
          tokens: bufTokens,
          contentType: segment.contentType,
          chunkRole: segment.chunkRole,
          sectionTitle: segment.sectionTitle,
          isHeadingStart: out.length === 0 ? segment.isHeadingStart : false,
          bbox: segment.bbox,
        });
      }
    }
    return out;
  }

  return splitBySentences(
    segment.text,
    segment.pageNumber,
    maxTokens,
    segment.contentType,
    segment.chunkRole,
    segment.sectionTitle,
    segment.bbox
  );
}

function splitBySentences(
  text: string,
  pageNumber: number,
  maxTokens: number,
  contentType: ContentType,
  chunkRole: ChunkRole,
  sectionTitle?: string,
  bbox?: NormalizedBoundingBox
): TextSegment[] {
  const sentences = text.split(/(?<=[.?!;])\s+(?=[A-Z0-9(\[])/);
  const out: TextSegment[] = [];
  let buf = '';

  for (const sentence of sentences) {
    const candidate = buf ? `${buf} ${sentence}` : sentence;
    if (estimateTokenCount(candidate) > maxTokens && buf) {
      out.push({
        text: buf,
        pageNumber,
        tokens: estimateTokenCount(buf),
        contentType,
        chunkRole,
        sectionTitle,
        bbox,
      });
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
          out.push({
            text: wordBuf,
            pageNumber,
            tokens: estimateTokenCount(wordBuf),
            contentType,
            chunkRole,
            sectionTitle,
            bbox,
          });
          wordBuf = word;
        } else {
          wordBuf = cand;
        }
      }
      if (wordBuf.trim()) {
        out.push({
          text: wordBuf,
          pageNumber,
          tokens: estimateTokenCount(wordBuf),
          contentType,
          chunkRole,
          sectionTitle,
          bbox,
        });
      }
    } else {
      out.push({
        text: buf,
        pageNumber,
        tokens: estimateTokenCount(buf),
        contentType,
        chunkRole,
        sectionTitle,
        bbox,
      });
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
  let rollingSectionTitle: string | undefined;
  let seenFirstBodyChapter = false;
  let enteredBackMatterIndex = false;

  for (const page of pages) {
    if (!page.text || !page.text.trim()) continue;

    // Extract running section hint from header line before stripping if present (e.g. "§1.1 | Heat transfer | 5")
    const headerSecMatch = page.text.match(/^\s*§(\d+\.\d+(?:\.\d+)?)\s*\|\s*([^|\n]{3,50})\s*\|/m);
    if (headerSecMatch) {
      seenFirstBodyChapter = true;
      rollingSectionTitle = `${headerSecMatch[1]} ${headerSecMatch[2].trim()}`;
    }

    const cleanedPageText = cleanPageRunningHeadersFooters(page.text);
    if (!cleanedPageText) continue;

    let pageRole = classifyChunkRole(cleanedPageText, page.pageNumber);
    if (pageRole === 'index' && page.pageNumber > Math.max(30, pages.length * 0.7)) {
      enteredBackMatterIndex = true;
    } else if (enteredBackMatterIndex && page.pageNumber > Math.max(30, pages.length * 0.7)) {
      pageRole = 'index';
    }
    // Keep pre-Chapter-1 early pages (Roman-numeral preface continuations, cover pages) in front_matter ONLY for multi-chapter books (> 25 pages) and non-commercial docs
    const startsMainBodyHere =
      /(?:^|\n)\s*(?:Part\s+[IVX]+\b|Chapter\s+1\b|1\.\s+[A-Z][a-zA-Z\s]{3,}|1\.1\s+[A-Z][a-zA-Z\s]{3,})/m.test(
        cleanedPageText
      );
    if (startsMainBodyHere && pageRole !== 'toc' && pageRole !== 'index') {
      seenFirstBodyChapter = true;
      pageRole = 'body';
    } else if (
      pages.length > 25 &&
      !seenFirstBodyChapter &&
      page.pageNumber <= 14 &&
      pageRole === 'body' &&
      !isCommercialOrTransactionalText(cleanedPageText)
    ) {
      pageRole = 'front_matter';
    }

    if (pageRole === 'toc') rollingSectionTitle = 'Table of Contents';
    else if (pageRole === 'front_matter') rollingSectionTitle = 'Front Matter & Copyright';
    else if (pageRole === 'index') rollingSectionTitle = 'Subject Index';

    const rawParagraphs = cleanedPageText
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);

    for (const para of rawParagraphs) {
      const firstLine = para.split('\n')[0]?.trim() || '';
      const heading = pageRole === 'body' ? detectSectionHeadingLine(firstLine) : undefined;
      if (heading) {
        rollingSectionTitle = heading;
      }

      const pipeLines = para.split('\n').filter((l) => l.includes(' | ')).length;
      const contentType: ContentType =
        pipeLines >= 2 ? 'table' : /^(Figure|Fig\.?|Diagram)\s+\d+/i.test(para) ? 'figure_caption' : 'text';
      const hasEquationOrDef =
        /(?:\(\d+(?:\.\d+)*\)\s*$|=\s*[-∆∂∇∑]|eqn\.|Equation\s*\(\d+|^\s*where\s+[A-Za-z])/im.test(para);

      const bbox = findParagraphBbox(para, page);
      const seg: TextSegment = {
        text: para,
        pageNumber: page.pageNumber,
        tokens: estimateTokenCount(para),
        contentType,
        chunkRole: pageRole,
        sectionTitle: rollingSectionTitle,
        isHeadingStart: Boolean(heading),
        hasEquationOrDef,
        bbox,
      };
      segments.push(...splitLongSegment(seg, contentType === 'table' ? Math.round(targetTokens * 1.25) : targetTokens));
    }
  }

  if (segments.length === 0) return [];

  const chunks: DocumentChunk[] = [];
  const seenChunkFingerprints = new Set<string>();
  let currentSegments: TextSegment[] = [];
  let currentTokens = 0;
  let chunkIndex = 0;

  const flushChunk = () => {
    if (currentSegments.length === 0) return;
    const text = currentSegments.map((s) => s.text).join('\n\n').trim();
    if (!text) return;

    const fingerprint = text.toLowerCase().replace(/\s+/g, ' ').trim();
    if (seenChunkFingerprints.has(fingerprint)) return;
    seenChunkFingerprints.add(fingerprint);

    const pageNumber = currentSegments[0].pageNumber;
    const pageEnd = currentSegments[currentSegments.length - 1].pageNumber;
    const id = `${docId}-chunk-${chunkIndex}`;

    const hasTable = currentSegments.some((s) => s.contentType === 'table');
    const contentType: ContentType = hasTable
      ? 'table'
      : currentSegments.every((s) => s.contentType === 'figure_caption')
      ? 'figure_caption'
      : 'text';

    // Determine primary section title & chunkRole for this chunk
    const roleCounts = new Map<ChunkRole, number>();
    for (const s of currentSegments) {
      roleCounts.set(s.chunkRole, (roleCounts.get(s.chunkRole) || 0) + s.tokens);
    }
    let chunkRole: ChunkRole = currentSegments[0].chunkRole;
    let bestRoleToks = -1;
    for (const [r, toks] of roleCounts.entries()) {
      if (toks > bestRoleToks) {
        bestRoleToks = toks;
        chunkRole = r;
      }
    }
    const sectionHeadingSeg =
      currentSegments.find((s) => s.isHeadingStart && s.sectionTitle) ||
      currentSegments.find((s) => s.sectionTitle);

    chunks.push({
      id,
      docId,
      docName,
      pageNumber,
      pageEnd,
      chunkIndex,
      contentType,
      chunkRole,
      sectionTitle: sectionHeadingSeg?.sectionTitle,
      text,
      tokenCount: estimateTokenCount(text),
      charCount: text.length,
      bbox: mergePageBboxes(currentSegments, pageNumber),
      thumbUrl: `/api/assets/${encodeURIComponent(docId)}/page-${pageNumber}-thumb.png`,
    });
    chunkIndex += 1;
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const prev = currentSegments[currentSegments.length - 1];

    // 1. NEVER merge across document-role transitions (e.g. TOC/Front-Matter -> Chapter 1 body!)
    const roleChanged = Boolean(prev && prev.chunkRole !== seg.chunkRole);

    // 2. Break cleanly before any new Chapter/Section/Commercial heading, or across page boundaries when switching document types
    const sectionBoundary = Boolean(
      prev &&
        seg.isHeadingStart &&
        seg.chunkRole === 'body' &&
        (currentTokens >= 45 || prev.pageNumber !== seg.pageNumber)
    );
    const mixedPageDomainSwitch = Boolean(
      prev &&
        prev.pageNumber !== seg.pageNumber &&
        (isCommercialOrTransactionalText(prev.text) !== isCommercialOrTransactionalText(seg.text) ||
          (prev.contentType === 'table' && seg.contentType !== 'table' && currentTokens >= 60))
    );

    // 3. Keep equation + explanation or table blocks atomic up to 1.2x targetTokens
    const keepTogether = Boolean(
      prev &&
        !roleChanged &&
        !mixedPageDomainSwitch &&
        (seg.contentType === 'table' || seg.hasEquationOrDef) &&
        currentTokens + seg.tokens <= Math.round(targetTokens * 1.2)
    );

    const exceedsLimit = currentSegments.length > 0 && currentTokens + seg.tokens > targetTokens && !keepTogether;

    if (roleChanged || sectionBoundary || mixedPageDomainSwitch || exceedsLimit) {
      flushChunk();

      if (roleChanged || sectionBoundary || mixedPageDomainSwitch) {
        // Start clean without bleeding prior section/front-matter/page-domain overlap into the new section
        currentSegments = [];
        currentTokens = 0;
      } else {
        const overlapSegs: TextSegment[] = [];
        let overlapSum = 0;
        for (let k = currentSegments.length - 1; k >= 0; k--) {
          const candidate = currentSegments[k];
          if (candidate.chunkRole !== seg.chunkRole) break;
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
