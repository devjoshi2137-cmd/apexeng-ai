import { Type } from '@google/genai';
import { config } from './config.js';
import { getGeminiClient } from './embeddings.js';
import type { ExtractedVisualRegion } from './pdfMultimodal.js';
import { storage } from './storage.js';
import type { VisualAsset } from './types.js';

interface VisionStructuredOutput {
  figureNumber?: string;
  figureTitle?: string;
  diagramType: string;
  contentType: 'image' | 'diagram' | 'graph' | 'table';
  mainComponents: string[];
  labelsAndAnnotations: string[];
  connectionsAndRelationships: string[];
  directionOfFlow?: string;
  inputOutput?: string;
  numericalValues: string[];
  engineeringProcesses?: string;
  technicalExplanation: string;
  visualDescription: string;
  uncertaintyNotes?: string;
}

function normalizeContentType(raw: string | undefined): 'image' | 'diagram' | 'graph' | 'table' {
  const val = (raw || '').toLowerCase();
  if (val === 'graph' || val === 'chart') return 'graph';
  if (val === 'table') return 'table';
  if (val === 'image' || val === 'photo') return 'image';
  return 'diagram';
}

function isRetryableVisionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /429|rate|quota|503|502|500|timeout|aborted|ECONNRESET|ETIMEDOUT/i.test(msg);
}

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function analyzeVisualAssetWithGemini(params: {
  docId: string;
  docName: string;
  region: ExtractedVisualRegion;
  ocrText: string;
  ocrConfidence: number;
  ocrLowConfidence: boolean;
  enableVision?: boolean;
  retryAttempts?: number;
}): Promise<VisualAsset> {
  const { docId, docName, region, ocrText, ocrConfidence, ocrLowConfidence } = params;
  const visionEnabled = params.enableVision ?? config.enableVisionAnalysis;
  const maxRetries = params.retryAttempts ?? config.embeddingMaxRetries;

  const baseAsset: VisualAsset = {
    id: region.id,
    docId,
    docName,
    pageNumber: region.pageNumber,
    contentType: 'diagram',
    sourceKind: region.sourceKind,
    figureNumber: region.figureNumber,
    figureTitle: region.figureTitle,
    diagramType:
      region.sourceKind === 'full_page' ? 'Engineering Document Page' : 'Engineering Visual / Diagram',
    mainComponents: [],
    labelsAndAnnotations: [],
    connectionsAndRelationships: [],
    numericalValues: [],
    technicalExplanation: '',
    visualDescription: '',
    associatedText: region.associatedText,
    ocrText,
    ocrConfidence,
    ocrLowConfidence,
    bbox: region.bbox,
    imageWidth: region.imageWidth,
    imageHeight: region.imageHeight,
    sha256: region.sha256,
    fileName: region.fileName,
    thumbFileName: region.thumbFileName,
    visionAnalyzed: false,
  };

  // Reuse cached Vision analysis across identical image SHA-256 hashes (vault-wide dedup)
  const existingSameHash = storage
    .getVisualAssets()
    .find((a) => a.sha256 === region.sha256 && a.visionAnalyzed);
  if (existingSameHash) {
    return {
      ...baseAsset,
      contentType: existingSameHash.contentType,
      figureNumber: region.figureNumber || existingSameHash.figureNumber,
      figureTitle: region.figureTitle || existingSameHash.figureTitle,
      diagramType: existingSameHash.diagramType,
      mainComponents: existingSameHash.mainComponents,
      labelsAndAnnotations: existingSameHash.labelsAndAnnotations,
      connectionsAndRelationships: existingSameHash.connectionsAndRelationships,
      directionOfFlow: existingSameHash.directionOfFlow,
      inputOutput: existingSameHash.inputOutput,
      numericalValues: existingSameHash.numericalValues,
      engineeringProcesses: existingSameHash.engineeringProcesses,
      technicalExplanation: existingSameHash.technicalExplanation,
      visualDescription: existingSameHash.visualDescription,
      visionAnalyzed: true,
      visionUncertainty: existingSameHash.visionUncertainty,
    };
  }

  if (!visionEnabled || !region.needsVision) {
    return {
      ...baseAsset,
      visualDescription: ocrText
        ? `Visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ''}. OCR text: ${ocrText}`
        : `Visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ''}.`,
      visionError: !visionEnabled ? 'Gemini Vision analysis disabled by pipeline configuration.' : undefined,
    };
  }

  if (!config.geminiApiKey) {
    return {
      ...baseAsset,
      visualDescription: ocrText
        ? `Visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ''}. OCR text: ${ocrText}`
        : `Extracted visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ''}.`,
      visionError: 'GEMINI_API_KEY is not configured; Vision analysis could not run.',
    };
  }

  const imageBuffer = region.imageBuffer || storage.readAssetBuffer(docId, region.fileName);
  if (!imageBuffer) {
    return {
      ...baseAsset,
      visionError: `Image asset "${region.fileName}" missing on disk.`,
    };
  }

  const ai = getGeminiClient();
  const prompt = `Analyze this engineering image/diagram extracted from "${docName}" on PDF Page ${region.pageNumber}.

Detected caption context: ${region.figureNumber || 'None detected'} ${region.figureTitle || ''}
OCR text detected inside image (confidence ${ocrConfidence}%): ${ocrText || 'None'}
Surrounding page text snippet: ${region.associatedText.slice(0, 700) || 'None'}

STRICT INSTRUCTIONS:
1. Describe ONLY what is actually visible in the image and supported by the extracted text.
2. NEVER invent unreadable labels, component names, figure numbers, or numerical values.
3. If any text, axis ticks, or labels in the image are blurry, small, or ambiguous, explicitly note that in "uncertaintyNotes".
4. Identify diagram type (e.g., Electrical Circuit Schematic, Traffic Signal / Interlock Schematic, P&ID Process Flow Diagram, Piping & Instrumentation Diagram, PLC / Control Logic Schematic, Hydraulic/Pneumatic Schematic, Substation One-Line Diagram, Engineering Flowchart, Block Diagram, Technical Drawing).
5. For dense or crossing-line schematics ("traffic-like" wiring/pipes): distinguish connected T-junctions/junction dots from non-connected crossovers/bridges, extract ALL readable component designators (R1, R4, R5, R14, R15, C2, U1, U2, U3, IC1, IC2A, IC3, Q1, K1, TR-1, V-101, P-1, HX-1, relays, switches, sensors), IC pin numbers & net labels (VCC, 5V, 3.3V, GND, CMP, GATE_CMD, RX-I, TX-O, DTR, IN, OUT, COM, NO, NC), op-amp/comparator inverting (-) vs non-inverting (+) connections, wire/bus tags, flow directions, and ratings.
6. Strictly describe ONLY what is visibly inside THIS exact crop/tile: state exact background and trace colors visible in the pixels (e.g. white background — NEVER hallucinate a dark background) and NEVER cite headers or parts from adjacent panels outside this tile.
7. Verify UART/serial crossover labels and pin numbers literally from the wire labels in this crop (e.g. check whether IC1 TXD connects through a series resistor to RX-I or TX-O rather than assuming same-name pins).`;

  const isPrecisionSchematic =
    Boolean(region.figureNumber && /quadrant|full sheet|schematic/i.test(region.figureNumber)) ||
    /schematic|circuit|diagram|pcb|pid/i.test(docName);

  const candidates = Array.from(
    new Set([
      ...(isPrecisionSchematic
        ? [
            config.geminiFallbackModels.find((m) => /^gemini-3\.5-flash$/i.test(m)) || 'gemini-3.5-flash',
            'gemini-flash-latest',
          ]
        : []),
      config.geminiVisionModel,
      ...config.geminiFallbackModels.filter((m) => m !== config.geminiVisionModel),
      'gemini-3.5-flash-lite',
      'gemini-flash-latest',
    ])
  ).filter((m) => !/^gemini-(?:2\.0|2\.5|3-flash$|omni-)/i.test(m));

  let lastErr: unknown;
  for (const model of candidates) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), config.visionTimeoutMs);
      try {
        const response = await ai.models.generateContent({
          model,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/png',
                    data: imageBuffer.toString('base64'),
                  },
                },
                { text: prompt },
              ],
            },
          ],
          config: {
            abortSignal: controller.signal,
            temperature: 0.1,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                figureNumber: { type: Type.STRING },
                figureTitle: { type: Type.STRING },
                diagramType: { type: Type.STRING },
                contentType: { type: Type.STRING },
                mainComponents: { type: Type.ARRAY, items: { type: Type.STRING } },
                labelsAndAnnotations: { type: Type.ARRAY, items: { type: Type.STRING } },
                connectionsAndRelationships: { type: Type.ARRAY, items: { type: Type.STRING } },
                directionOfFlow: { type: Type.STRING },
                inputOutput: { type: Type.STRING },
                numericalValues: { type: Type.ARRAY, items: { type: Type.STRING } },
                engineeringProcesses: { type: Type.STRING },
                technicalExplanation: { type: Type.STRING },
                visualDescription: { type: Type.STRING },
                uncertaintyNotes: { type: Type.STRING },
              },
              required: [
                'diagramType',
                'contentType',
                'mainComponents',
                'labelsAndAnnotations',
                'connectionsAndRelationships',
                'numericalValues',
                'technicalExplanation',
                'visualDescription',
              ],
            },
          },
        });
        clearTimeout(timeoutHandle);

        const parsed = JSON.parse(response.text || '{}') as Partial<VisionStructuredOutput>;
        return {
          ...baseAsset,
          contentType: normalizeContentType(parsed.contentType),
          figureNumber: parsed.figureNumber?.trim() || region.figureNumber,
          figureTitle: parsed.figureTitle?.trim() || region.figureTitle,
          diagramType: parsed.diagramType || baseAsset.diagramType,
          mainComponents: Array.isArray(parsed.mainComponents) ? parsed.mainComponents : [],
          labelsAndAnnotations: Array.isArray(parsed.labelsAndAnnotations)
            ? parsed.labelsAndAnnotations
            : [],
          connectionsAndRelationships: Array.isArray(parsed.connectionsAndRelationships)
            ? parsed.connectionsAndRelationships
            : [],
          directionOfFlow: parsed.directionOfFlow || undefined,
          inputOutput: parsed.inputOutput || undefined,
          numericalValues: Array.isArray(parsed.numericalValues) ? parsed.numericalValues : [],
          engineeringProcesses: parsed.engineeringProcesses || undefined,
          technicalExplanation: parsed.technicalExplanation || '',
          visualDescription: parsed.visualDescription || parsed.technicalExplanation || '',
          visionAnalyzed: true,
          visionUncertainty: parsed.uncertaintyNotes || undefined,
        };
      } catch (err) {
        clearTimeout(timeoutHandle);
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        const isModelNotFound = /404|not found|unsupported|does not exist|invalid model/i.test(msg);
        if (isModelNotFound) break; // Try next fallback model
        if (attempt < maxRetries && isRetryableVisionError(err)) {
          const backoff = Math.min(8000, 500 * Math.pow(2, attempt) + Math.floor(Math.random() * 250));
          await sleep(backoff);
          continue;
        }
        break;
      }
    }
  }

  const errMsg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  return {
    ...baseAsset,
    visualDescription: ocrText
      ? `Visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ''}. OCR text: ${ocrText}`
      : `Extracted visual region on Page ${region.pageNumber}${region.figureNumber ? ` (${region.figureNumber})` : ''}.`,
    visionAnalyzed: false,
    visionError: errMsg,
  };
}
