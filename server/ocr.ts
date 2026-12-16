import { createWorker, type Worker } from 'tesseract.js';
import { config } from './config.js';

export interface OcrResult {
  text: string;
  confidence: number;
  lowConfidence: boolean;
  error?: string;
}

class OcrEngine {
  private workerPromise: Promise<Worker> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  private async getWorker(): Promise<Worker> {
    if (!this.workerPromise) {
      this.workerPromise = createWorker('eng');
    }
    return this.workerPromise;
  }

  /**
   * Serializes OCR jobs over a single reusable Tesseract worker to keep memory bounded.
   */
  async recognizeImage(imageBuffer: Buffer): Promise<OcrResult> {
    if (!config.enableOcr) {
      return { text: '', confidence: 0, lowConfidence: true };
    }

    const run = async (): Promise<OcrResult> => {
      try {
        const worker = await this.getWorker();
        const result = await worker.recognize(imageBuffer);
        const rawText = (result.data.text || '').replace(/\r/g, '').trim();
        const confidence = Math.round(result.data.confidence || 0);
        const meaningfulChars = rawText.replace(/\s+/g, '').length;
        const lowConfidence = meaningfulChars > 0 && confidence < config.ocrMinConfidence;

        return {
          text: meaningfulChars >= 3 ? rawText : '',
          confidence,
          lowConfidence,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('[OCR] Recognition error:', msg);
        return {
          text: '',
          confidence: 0,
          lowConfidence: true,
          error: msg,
        };
      }
    };

    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async terminate() {
    if (this.workerPromise) {
      const w = await this.workerPromise;
      await w.terminate();
      this.workerPromise = null;
    }
  }
}

export const ocrEngine = new OcrEngine();
