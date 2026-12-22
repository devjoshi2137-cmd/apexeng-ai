import * as XLSX from 'xlsx';
import type { ExtractedPage } from './pdfExtractor.js';
import type { ContentType, DocumentChunk, SpreadsheetSheetPreview, SpreadsheetWorkbookPreview } from './types.js';
import { estimateTokenCount } from './chunker.js';

export const ALLOWED_SPREADSHEET_EXTS = new Set([
  '.xlsx',
  '.xls',
  '.xlsm',
  '.xlsb',
  '.csv',
  '.tsv',
  '.ods',
]);

export type CommercialDocumentType =
  | 'eway_bill'
  | 'invoice'
  | 'purchase_order'
  | 'receipt'
  | 'memo'
  | 'bill_of_exchange'
  | 'spreadsheet_ledger'
  | 'engineering'
  | 'general';

export interface CommercialDocumentProfile {
  docType: CommercialDocumentType;
  docTypeLabel: string;
  isCommercial: boolean;
  confidence: number;
  extractedFields: Array<{ label: string; value: string }>;
}

export function isSpreadsheetFilenameOrMime(fileName?: string, mimeType?: string): boolean {
  const lower = (fileName || '').toLowerCase();
  const extMatch = Array.from(ALLOWED_SPREADSHEET_EXTS).some((ext) => lower.endsWith(ext));
  if (extMatch) return true;
  if (!mimeType) return false;
  const m = mimeType.toLowerCase();
  return (
    m.includes('spreadsheetml') ||
    m.includes('ms-excel') ||
    m.includes('opendocument.spreadsheet') ||
    m === 'text/csv' ||
    m === 'text/tab-separated-values' ||
    m === 'application/csv'
  );
}

const COMMERCIAL_DOC_KEYWORDS: Array<{
  type: CommercialDocumentType;
  label: string;
  patterns: RegExp[];
}> = [
  {
    type: 'eway_bill',
    label: 'E-Way Bill',
    patterns: [
      /\be-?way\s*bill\b/i,
      /\bewb\s*(?:no|number|id|date)\b/i,
      /\btransporter\s*(?:id|name)\b/i,
      /\bvehicle\s*(?:no|number)\b/i,
      /\bvalid\s*(?:upto|until|from)\b/i,
      /\bplace\s+of\s+(?:dispatch|delivery)\b/i,
    ],
  },
  {
    type: 'bill_of_exchange',
    label: 'Bill of Exchange',
    patterns: [
      /\bbill\s+of\s+exchange\b/i,
      /\bdrawer\b/i,
      /\bdrawee\b/i,
      /\bacceptor\b/i,
      /\b(?:days|months)\s+(?:after|from)\s+(?:sight|date)\b/i,
      /\bat\s+sight\b/i,
      /\bfor\s+value\s+received\b/i,
      /\bpay\s+to\s+the\s+order\s+of\b/i,
    ],
  },
  {
    type: 'purchase_order',
    label: 'Purchase Order',
    patterns: [
      /\bpurchase\s*order\b/i,
      /\bp\.?\s*o\.?\s*(?:no|number|#|date)\b/i,
      /\brequisition\s*(?:no|number|#)\b/i,
      /\bdelivery\s*(?:schedule|date|address)\b/i,
      /\bvendor\s*(?:name|code|id|gstin)\b/i,
    ],
  },
  {
    type: 'invoice',
    label: 'Tax / Commercial Invoice',
    patterns: [
      /\b(?:tax|commercial|proforma|gst)\s*invoice\b/i,
      /\binvoice\s*(?:no|number|#|id|date)\b/i,
      /\bbill\s+to\b/i,
      /\bship\s+to\b/i,
      /\bgstin\b/i,
      /\bcgst\b|\bsgst\b|\bigst\b/i,
      /\bhsn\s*(?:\/sac|\s*code)?\b/i,
    ],
  },
  {
    type: 'memo',
    label: 'Memo (Credit / Debit / Office)',
    patterns: [
      /\b(?:credit|debit|office|internal)\s*(?:memo|memorandum|note)\b/i,
      /\bmemo\s*(?:no|number|#|date|ref)\b/i,
      /\boriginal\s+invoice\b/i,
      /\badjustment\s+(?:amount|reason)\b/i,
    ],
  },
  {
    type: 'receipt',
    label: 'Payment Receipt',
    patterns: [
      /\b(?:payment|cash|official|delivery)\s*receipt\b/i,
      /\breceipt\s*(?:no|number|#|date)\b/i,
      /\breceived\s+(?:with\s+thanks|from)\b/i,
      /\bpayment\s*(?:mode|method|reference)\b/i,
      /\b(?:utr|transaction\s*id|cheque\s*no)\b/i,
    ],
  },
];

const LABELED_FIELD_EXTRACTORS: Array<{ label: string; regex: RegExp }> = [
  { label: 'E-Way Bill No.', regex: /\b(?:e-?way\s*bill|ewb)\s*(?:no\.?|number|#)?\s*[:\-|]\s*([A-Z0-9\-\/]{6,24})/i },
  { label: 'Invoice No.', regex: /\b(?:invoice|inv)\s*(?:no\.?|number|#)\s*[:\-|]\s*([A-Z0-9\-\/]{3,32})/i },
  { label: 'PO No.', regex: /\b(?:purchase\s*order|p\.?\s*o\.?)\s*(?:no\.?|number|#)\s*[:\-|]\s*([A-Z0-9\-\/]{3,32})/i },
  { label: 'Receipt No.', regex: /\breceipt\s*(?:no\.?|number|#)\s*[:\-|]\s*([A-Z0-9\-\/]{3,32})/i },
  { label: 'Memo No.', regex: /\b(?:credit|debit)?\s*memo\s*(?:no\.?|number|#)\s*[:\-|]\s*([A-Z0-9\-\/]{3,32})/i },
  { label: 'Bill of Exchange No.', regex: /\b(?:bill\s*of\s*exchange|bill|draft)\s*(?:no\.?|number|#)\s*[:\-|]\s*([A-Z0-9\-\/]{3,32})/i },
  { label: 'Document Date', regex: /\b(?:invoice|po|receipt|memo|e-?way\s*bill|generated|issue|bill)?\s*date\s*[:\-|]\s*([0-9]{1,4}[\-\/\.][0-9A-Za-z]{1,3}[\-\/\.][0-9]{2,4})/i },
  { label: 'Valid Upto', regex: /\bvalid\s*(?:upto|until|till)\s*[:\-|]\s*([^\n|;]{4,35})/i },
  { label: 'Due / Maturity Date', regex: /\b(?:due|maturity)\s*date\s*[:\-|]\s*([^\n|;]{4,32})/i },
  { label: 'Tenor / Usance', regex: /\b(?:tenor|usance|terms)\s*[:\-|]\s*([^\n|;]{3,40})/i },
  { label: 'GSTIN', regex: /\bgstin(?:\s*\/\s*uin)?\s*[:\-|]\s*([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z])/i },
  { label: 'Vehicle No.', regex: /\bvehicle\s*(?:no\.?|number)\s*[:\-|]\s*([A-Z]{2}[0-9A-Z\-\s]{4,14})/i },
  { label: 'Drawer', regex: /\bdrawer\s*[:\-|]\s*([^\n|;]{2,60})/i },
  { label: 'Drawee', regex: /\bdrawee\s*[:\-|]\s*([^\n|;]{2,60})/i },
  { label: 'Payee', regex: /\bpayee\s*[:\-|]\s*([^\n|;]{2,60})/i },
  { label: 'Vendor / Supplier', regex: /\b(?:supplier|vendor|seller)(?:\s*name)?\s*[:\-|]\s*([^\n|;]{2,65})/i },
  { label: 'Buyer / Recipient', regex: /\b(?:buyer|recipient|customer|bill\s*to)\s*[:\-|]\s*([^\n|;]{2,65})/i },
  { label: 'Grand Total', regex: /\b(?:grand\s*total|total\s*(?:invoice\s*)?(?:amount|value)|net\s*(?:payable|amount)|amount\s*received)\s*[:\-|]\s*([₹$€£]?\s*[\d,]+(?:\.\d{1,2})?(?:\s*(?:INR|USD|EUR|GBP))?)/i },
];

export function detectCommercialDocumentProfile(
  text: string,
  docName?: string
): CommercialDocumentProfile {
  const combined = `${docName || ''}\n${text || ''}`;
  let bestType: CommercialDocumentType = 'general';
  let bestLabel = 'Structured Document';
  let bestScore = 0;

  for (const entry of COMMERCIAL_DOC_KEYWORDS) {
    let score = 0;
    for (const pat of entry.patterns) {
      if (pat.test(combined)) score += 1;
    }
    if (docName && entry.patterns[0].test(docName)) {
      score += 2;
    }
    if (score > bestScore) {
      bestScore = score;
      bestType = entry.type;
      bestLabel = entry.label;
    }
  }

  // Require at least 1 strong commercial signal (or 2+ general invoice keywords)
  const isSpreadsheet = isSpreadsheetFilenameOrMime(docName);
  if (bestScore === 0 && isSpreadsheet) {
    bestType = 'spreadsheet_ledger';
    bestLabel = 'Excel / CSV Spreadsheet';
  }

  const extractedFields: Array<{ label: string; value: string }> = [];
  const seenLabels = new Set<string>();
  for (const ext of LABELED_FIELD_EXTRACTORS) {
    const m = combined.match(ext.regex);
    if (m && m[1]) {
      const val = m[1].replace(/\s+/g, ' ').trim();
      if (val && val !== '-' && !seenLabels.has(ext.label)) {
        seenLabels.add(ext.label);
        extractedFields.push({ label: ext.label, value: val });
      }
    }
  }

  const isCommercial = bestScore >= 1 || isSpreadsheet;
  const confidence = Math.min(0.98, Number((0.45 + bestScore * 0.14).toFixed(2)));
  return {
    docType: bestType,
    docTypeLabel: bestLabel,
    isCommercial,
    confidence,
    extractedFields: extractedFields.slice(0, 12),
  };
}

function cleanCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return v.toISOString().split('T')[0];
  }
  return String(v).replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
}

function escapeMdCell(s: string): string {
  return s.replace(/\|/g, '\\|').trim();
}

const TABLE_HEADER_HINT_REGEX =
  /\b(?:s\.?\s*no|sr\.?\s*no|item|description|product|particulars|hsn|sac|sku|qty|quantity|uom|unit|rate|price|discount|taxable|cgst|sgst|igst|gst|tax|amount|total|invoice|ewb|e-?way|po\b|receipt|memo|bill|drawer|drawee|date|vendor|buyer|gstin|vehicle|status|balance|debit|credit)\b/i;

function detectTableHeaderRowIndex(rows: string[][]): number {
  let bestIdx = -1;
  let bestScore = -1;
  const scanLimit = Math.min(rows.length, 30);

  for (let i = 0; i < scanLimit; i++) {
    const row = rows[i];
    const nonEmpty = row.filter((c) => c.length > 0);
    if (nonEmpty.length < 3) continue;

    // Skip key-value metadata rows where labels end with ':' (e.g. "Drawer: | Acme | Drawee: | XYZ")
    const colonLabelCount = nonEmpty.filter((c) => /:\s*$/.test(c)).length;
    if (colonLabelCount >= 1) continue;

    // A header row mostly has short text labels rather than long numbers/currency
    const textCells = nonEmpty.filter((c) => /[A-Za-z]/.test(c) && !/^[₹$€£]?\s*[\d,]+(?:\.\d+)?$/.test(c));
    const hintHits = nonEmpty.filter((c) => TABLE_HEADER_HINT_REGEX.test(c)).length;

    const nextRowNonEmpty = i + 1 < rows.length ? rows[i + 1].filter((c) => c.length > 0).length : 0;
    const score = hintHits * 3 + textCells.length + (nextRowNonEmpty >= 2 ? 1 : 0);

    if (hintHits >= 2 && score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestIdx !== -1) return bestIdx;

  // Fallback: first row with >= 3 non-colon text headers and matching body rows below
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const nonEmpty = rows[i].filter((c) => c.length > 0);
    if (nonEmpty.some((c) => /:\s*$/.test(c))) continue;
    if (nonEmpty.length >= 3) {
      const alphaCount = nonEmpty.filter((c) => /[A-Za-z]/.test(c)).length;
      if (alphaCount >= Math.ceil(nonEmpty.length * 0.6)) {
        return i;
      }
    }
  }
  return rows.length;
}

function extractKeyValuePairsFromRows(rows: string[][]): Array<{ label: string; value: string }> {
  const pairs: Array<{ label: string; value: string }> = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const nonEmptyIdx: number[] = [];
    for (let c = 0; c < row.length; c++) {
      if (row[c]) nonEmptyIdx.push(c);
    }
    if (nonEmptyIdx.length === 0) continue;

    // Single cell containing "Label: Value" (require ':' so hyphenated codes like "INV-2026-8841" stay intact)
    for (const c of nonEmptyIdx) {
      const cell = row[c];
      const colonMatch = cell.match(/^([A-Za-z][A-Za-z0-9\s./()#&-]{2,42}?)\s*:\s*(.{1,100})$/);
      if (colonMatch) {
        const label = colonMatch[1].trim();
        const value = colonMatch[2].trim();
        if (label && value && !seen.has(label.toLowerCase())) {
          seen.add(label.toLowerCase());
          pairs.push({ label, value });
        }
        continue;
      }

      // Adjacent pair: [Label] -> [Value]
      if (
        c + 1 < row.length &&
        row[c + 1] &&
        cell.length <= 42 &&
        /[A-Za-z]/.test(cell) &&
        !/^[\d₹$€£,.\s%-]+$/.test(cell) &&
        (cell.endsWith(':') ||
          TABLE_HEADER_HINT_REGEX.test(cell) ||
          /\b(?:no|number|date|name|address|gstin|amount|total|mode|terms|status|from|to|subject)\b/i.test(cell))
      ) {
        const cleanLabel = cell.replace(/[:\-]\s*$/, '').trim();
        const cleanVal = row[c + 1].trim();
        if (cleanLabel && cleanVal && !seen.has(cleanLabel.toLowerCase())) {
          seen.add(cleanLabel.toLowerCase());
          pairs.push({ label: cleanLabel, value: cleanVal });
        }
      }
    }
  }
  return pairs;
}

export interface SpreadsheetExtractionResult {
  sheetNames: string[];
  sheetCount: number;
  primaryDocType: CommercialDocumentType;
  primaryDocTypeLabel: string;
  extractedPages: ExtractedPage[];
  chunks: DocumentChunk[];
  preview: SpreadsheetWorkbookPreview;
}

export function extractSpreadsheetDocument(
  docId: string,
  docName: string,
  fileBuffer: Buffer,
  options?: { chunkSizeTokens?: number }
): SpreadsheetExtractionResult {
  const targetChunkTokens = Math.max(400, Math.min(1100, options?.chunkSizeTokens || 780));
  const workbook = XLSX.read(fileBuffer, {
    type: 'buffer',
    cellDates: true,
    cellNF: true,
    cellText: true,
    dense: false,
  });

  const sheetNames = workbook.SheetNames && workbook.SheetNames.length > 0 ? workbook.SheetNames : ['Sheet1'];
  const extractedPages: ExtractedPage[] = [];
  const allChunks: DocumentChunk[] = [];
  const previewSheets: SpreadsheetSheetPreview[] = [];

  let chunkIndex = 0;
  let overallDocType: CommercialDocumentType = 'spreadsheet_ledger';
  let overallDocTypeLabel = 'Excel / CSV Spreadsheet';

  sheetNames.forEach((sheetName, idx) => {
    const pageNumber = idx + 1;
    const ws = workbook.Sheets[sheetName];
    const rawMatrix = ws
      ? (XLSX.utils.sheet_to_json<unknown[]>(ws, {
          header: 1,
          raw: false,
          defval: '',
          blankrows: false,
        }) as unknown[][])
      : [];

    // Normalize & drop completely empty columns at the right edge
    const cleanedRows = rawMatrix
      .map((r) => (Array.isArray(r) ? r.map(cleanCell) : []))
      .filter((r) => r.some((cell) => cell.length > 0));

    let maxCols = 0;
    for (const r of cleanedRows) {
      let lastNonEmpty = r.length - 1;
      while (lastNonEmpty >= 0 && !r[lastNonEmpty]) lastNonEmpty--;
      if (lastNonEmpty + 1 > maxCols) maxCols = lastNonEmpty + 1;
    }
    const normalizedRows = cleanedRows.map((r) => {
      const slice = r.slice(0, maxCols);
      while (slice.length < maxCols) slice.push('');
      return slice;
    });

    if (normalizedRows.length === 0 || maxCols === 0) {
      const emptyText = `Sheet: ${sheetName} (empty worksheet)`;
      extractedPages.push({
        pageNumber,
        pageWidth: 1000,
        pageHeight: 800,
        text: emptyText,
        charCount: emptyText.length,
        lines: [],
        captions: [],
      });
      previewSheets.push({
        sheetIndex: pageNumber,
        sheetName,
        rowCount: 0,
        colCount: 0,
        detectedDocType: 'Empty Sheet',
        extractedFields: [],
        headers: [],
        rows: [],
      });
      return;
    }

    const headerRowIdx = detectTableHeaderRowIndex(normalizedRows);
    const hasExplicitTable = headerRowIdx < normalizedRows.length;
    const topMetaRows = normalizedRows.slice(0, headerRowIdx);
    const tableHeadersRaw = hasExplicitTable ? normalizedRows[headerRowIdx] || [] : [];
    const tableHeaders = tableHeadersRaw.map((h, ci) => h || `Column ${ci + 1}`);
    const bodyRows = hasExplicitTable ? normalizedRows.slice(headerRowIdx + 1) : [];

    // Split bottom summary/totals rows (rows near bottom that look like "Subtotal / CGST / SGST / Grand Total" in sparse cols)
    const trailingSummaryPairs = extractKeyValuePairsFromRows(
      bodyRows.filter((r) => r.filter(Boolean).length <= 3)
    );
    const topMetaPairs = extractKeyValuePairsFromRows(topMetaRows);

    // Combined flat sheet text for commercial profile detection
    const flatSheetText = [
      `Sheet Name: ${sheetName}`,
      ...normalizedRows.slice(0, 120).map((r) => r.filter(Boolean).join(' | ')),
    ].join('\n');
    const profile = detectCommercialDocumentProfile(flatSheetText, `${docName} ${sheetName}`);
    if (idx === 0 || (profile.isCommercial && profile.docType !== 'spreadsheet_ledger')) {
      if (overallDocType === 'spreadsheet_ledger' || profile.docType !== 'spreadsheet_ledger') {
        overallDocType = profile.docType;
        overallDocTypeLabel = profile.docTypeLabel;
      }
    }

    // Merge extracted fields cleanly (profile fields + topMeta + trailing totals)
    const mergedFields: Array<{ label: string; value: string }> = [];
    const seenFieldKeys = new Set<string>();
    for (const f of [...profile.extractedFields, ...topMetaPairs, ...trailingSummaryPairs]) {
      const key = `${f.label.toLowerCase()}=${f.value.toLowerCase()}`;
      const labelKey = f.label.toLowerCase();
      if (!seenFieldKeys.has(labelKey) && !seenFieldKeys.has(key) && f.value.length <= 140) {
        seenFieldKeys.add(labelKey);
        seenFieldKeys.add(key);
        mergedFields.push(f);
      }
    }

    // Build Markdown summary section for Page / Chunk
    const mdHeaderLine = hasExplicitTable ? `| ${tableHeaders.map(escapeMdCell).join(' | ')} |` : '';
    const mdSepLine = hasExplicitTable ? `| ${tableHeaders.map(() => '---').join(' | ')} |` : '';
    const rowToMd = (r: string[]) => `| ${r.map((c) => escapeMdCell(c)).join(' | ')} |`;

    const summaryLines: string[] = [
      `Document Type: ${profile.docTypeLabel}`,
      `Sheet ${pageNumber}: ${sheetName} (${normalizedRows.length} rows x ${maxCols} columns)`,
    ];
    if (mergedFields.length > 0) {
      summaryLines.push('Key Document Fields:');
      for (const f of mergedFields.slice(0, 24)) {
        summaryLines.push(`- ${f.label}: ${f.value}`);
      }
    }
    if (topMetaRows.length > 0) {
      summaryLines.push('Header Block:');
      for (const r of topMetaRows) {
        const line = r.filter(Boolean).join(' | ');
        if (line) summaryLines.push(line);
      }
    }

    const fullPageMdRows = hasExplicitTable ? bodyRows.slice(0, 250).map(rowToMd) : [];
    const pageCleanText = hasExplicitTable
      ? [...summaryLines, '', mdHeaderLine, mdSepLine, ...fullPageMdRows].join('\n')
      : summaryLines.join('\n');

    extractedPages.push({
      pageNumber,
      pageWidth: 1200,
      pageHeight: Math.max(800, normalizedRows.length * 24),
      text: pageCleanText,
      charCount: pageCleanText.length,
      lines: [],
      captions: [],
    });

    const sectionHeading = `Sheet ${pageNumber}: ${sheetName} (${profile.docTypeLabel})`;

    // Chunk 1 (or single chunk if small sheet): Header metadata + first batch of rows
    const headerSummaryText = summaryLines.join('\n');
    const buildChunk = (
      textBody: string,
      rowRangeLabel: string,
      contentType: ContentType = 'table'
    ): DocumentChunk => {
      const normalizedBody = textBody.trim();
      return {
        id: `${docId}-sheet${pageNumber}-chk-${chunkIndex++}`,
        docId,
        docName,
        pageNumber,
        pageEnd: pageNumber,
        chunkIndex: allChunks.length,
        sectionTitle: rowRangeLabel ? `${sectionHeading} • ${rowRangeLabel}` : sectionHeading,
        contentType,
        chunkRole: 'body',
        text: normalizedBody,
        tokenCount: estimateTokenCount(normalizedBody),
        charCount: normalizedBody.length,
        figureNumber: `Sheet ${pageNumber}: ${sheetName}`,
      };
    };

    if (bodyRows.length === 0) {
      allChunks.push(buildChunk(pageCleanText, 'Overview'));
    } else {
      let currentRowLines: string[] = [];
      let batchStartRow = 1;
      const baseOverheadTokens = estimateTokenCount(`${headerSummaryText}\n${mdHeaderLine}\n${mdSepLine}`);

      for (let rIdx = 0; rIdx < bodyRows.length; rIdx++) {
        const mdRow = rowToMd(bodyRows[rIdx]);
        const includeMetaHeader = allChunks.filter((c) => c.pageNumber === pageNumber).length === 0;
        const prefixBlock = includeMetaHeader
          ? `${headerSummaryText}\n\nTable (${tableHeaders.join(', ')}):\n${mdHeaderLine}\n${mdSepLine}`
          : `${sectionHeading}\nColumns: ${tableHeaders.join(' | ')}\n${mdHeaderLine}\n${mdSepLine}`;

        const candidateText = `${prefixBlock}\n${[...currentRowLines, mdRow].join('\n')}`;
        const candidateTokens = estimateTokenCount(candidateText);

        if (
          currentRowLines.length > 0 &&
          (candidateTokens > targetChunkTokens || currentRowLines.length >= 28) &&
          baseOverheadTokens < targetChunkTokens
        ) {
          const chunkText = `${prefixBlock}\n${currentRowLines.join('\n')}`;
          allChunks.push(
            buildChunk(chunkText, `Rows ${batchStartRow}-${batchStartRow + currentRowLines.length - 1}`)
          );
          currentRowLines = [mdRow];
          batchStartRow = rIdx + 1;
        } else {
          currentRowLines.push(mdRow);
        }
      }

      if (currentRowLines.length > 0) {
        const includeMetaHeader = allChunks.filter((c) => c.pageNumber === pageNumber).length === 0;
        const prefixBlock = includeMetaHeader
          ? `${headerSummaryText}\n\nTable (${tableHeaders.join(', ')}):\n${mdHeaderLine}\n${mdSepLine}`
          : `${sectionHeading}\nColumns: ${tableHeaders.join(' | ')}\n${mdHeaderLine}\n${mdSepLine}`;
        const chunkText = `${prefixBlock}\n${currentRowLines.join('\n')}`;
        allChunks.push(
          buildChunk(chunkText, `Rows ${batchStartRow}-${batchStartRow + currentRowLines.length - 1}`)
        );
      }
    }

    const previewRowLimit = 500;
    previewSheets.push({
      sheetIndex: pageNumber,
      sheetName,
      rowCount: normalizedRows.length,
      colCount: maxCols,
      detectedDocType: profile.docTypeLabel,
      extractedFields: mergedFields.slice(0, 18),
      headers: hasExplicitTable ? tableHeaders : ['Field / Column A', 'Value / Column B', ...Array.from({ length: Math.max(0, maxCols - 2) }, (_, k) => `Column ${k + 3}`)],
      rows: (hasExplicitTable ? bodyRows : normalizedRows).slice(0, previewRowLimit),
      truncated: (hasExplicitTable ? bodyRows : normalizedRows).length > previewRowLimit,
    });
  });

  // Deduplicate exact identical chunks while keeping chunkIndex monotonic
  const dedupedChunks: DocumentChunk[] = [];
  const seenText = new Set<string>();
  for (const ch of allChunks) {
    const sig = ch.text.slice(0, 400);
    if (!seenText.has(sig)) {
      seenText.add(sig);
      dedupedChunks.push({ ...ch, chunkIndex: dedupedChunks.length });
    }
  }

  return {
    sheetNames,
    sheetCount: sheetNames.length,
    primaryDocType: overallDocType,
    primaryDocTypeLabel: overallDocTypeLabel,
    extractedPages,
    chunks: dedupedChunks,
    preview: {
      docId,
      docName,
      sheetCount: sheetNames.length,
      sheets: previewSheets,
    },
  };
}
