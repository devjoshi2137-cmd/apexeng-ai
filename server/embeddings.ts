import { GoogleGenAI } from '@google/genai';
import { config, reloadConfig } from './config.js';
import { getBackendEnvStatus } from './env.js';

let clientInstance: GoogleGenAI | null = null;
let clientApiKey: string = '';

export type GeminiConnectionState =
  | 'KEY_MISSING'
  | 'KEY_INVALID'
  | 'API_UNAVAILABLE'
  | 'MODEL_UNAVAILABLE'
  | 'CONNECTED';

export interface GeminiStatusReport {
  state: GeminiConnectionState;
  configured: boolean;
  keyPresent: boolean;
  keyNonEmpty: boolean;
  authOk: boolean;
  configSources: {
    projectRoot: string;
    cwd: string;
    envLoadedCorrectly: boolean;
    envFilesChecked: string[];
    keySource: 'process_env' | '.env.local' | '.env' | 'missing';
    recommendedEnvFile: string;
  };
  generationModel: string;
  visionModel: string;
  rerankModel: string;
  embeddingModel: string;
  embeddingDimensions: number;
  embeddingModelStatus: {
    model: string;
    available: boolean;
    dimensions?: number;
    error?: string;
  };
  visionModelStatus: {
    model: string;
    available: boolean;
    error?: string;
  };
  checkedAt: string;
  error?: string;
}

let cachedGeminiStatus: { report: GeminiStatusReport; expiresAt: number; keyUsed: string } | null =
  null;

export function getGeminiClient(): GoogleGenAI {
  const apiKey = config.geminiApiKey;
  if (!apiKey) {
    clientInstance = null;
    clientApiKey = '';
    throw new Error(
      `GEMINI_API_KEY is not configured on the server. Add GEMINI_API_KEY="..." to ${config.recommendedEnvFile} (or .env) and restart the server to enable embeddings, Vision analysis, and Gemini answer generation.`
    );
  }
  if (!clientInstance || clientApiKey !== apiKey) {
    clientInstance = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: config.geminiTimeoutMs,
        headers: {
          'User-Agent': 'apexeng-ai-hybrid-rag',
        },
      },
    });
    clientApiKey = apiKey;
  }
  return clientInstance;
}

let lastEmbeddingVerifiedAt = 0;

export async function checkGeminiStatus(forceProbe = false): Promise<GeminiStatusReport> {
  if (forceProbe) {
    reloadConfig();
  }
  const envStatus = getBackendEnvStatus();

  const baseReport = {
    configured: Boolean(config.geminiApiKey),
    keyPresent: envStatus.geminiKeyPresent,
    keyNonEmpty: envStatus.geminiKeyNonEmpty,
    configSources: {
      projectRoot: envStatus.projectRoot,
      cwd: envStatus.cwd,
      envLoadedCorrectly: envStatus.envLoadedCorrectly,
      envFilesChecked: envStatus.envFilesLoaded,
      keySource: envStatus.geminiKeySource,
      recommendedEnvFile: envStatus.recommendedEnvFile,
    },
    generationModel: config.geminiModel,
    visionModel: config.geminiVisionModel,
    rerankModel: config.geminiRerankModel,
    embeddingModel: config.geminiEmbeddingModel,
    embeddingDimensions: config.geminiEmbeddingDim,
    checkedAt: new Date().toISOString(),
  };

  if (!config.geminiApiKey) {
    const missingMsg = `GEMINI_API_KEY is not set in process.env, .env, or .env.local (checked ${envStatus.projectRoot}). Configure it in ${envStatus.recommendedEnvFile} and restart the server.`;
    return {
      ...baseReport,
      authOk: false,
      state: 'KEY_MISSING',
      embeddingModelStatus: {
        model: config.geminiEmbeddingModel,
        available: false,
        error: missingMsg,
      },
      visionModelStatus: {
        model: config.geminiVisionModel,
        available: false,
        error: missingMsg,
      },
      error: missingMsg,
    };
  }

  if (
    !forceProbe &&
    cachedGeminiStatus &&
    cachedGeminiStatus.keyUsed === config.geminiApiKey &&
    Date.now() < cachedGeminiStatus.expiresAt
  ) {
    return cachedGeminiStatus.report;
  }

  const ai = getGeminiClient();
  let embeddingAvailable = false;
  let embeddingDimensions: number | undefined;
  let embeddingError: string | undefined;
  let visionAvailable = false;
  let visionError: string | undefined;

  // 1. Validate embedding model cleanly without burning 1,000/day Free Tier quota on every page reload
  const prevReport =
    cachedGeminiStatus && cachedGeminiStatus.keyUsed === config.geminiApiKey
      ? cachedGeminiStatus.report
      : undefined;
  if (
    prevReport?.embeddingModelStatus.available &&
    Date.now() - lastEmbeddingVerifiedAt < 900_000
  ) {
    embeddingAvailable = true;
    embeddingDimensions = prevReport.embeddingModelStatus.dimensions ?? config.geminiEmbeddingDim;
  } else {
    try {
      const probe = await ai.models.embedContent({
        model: config.geminiEmbeddingModel,
        contents: ['apexeng health probe'],
        config: {
          taskType: 'RETRIEVAL_QUERY',
          outputDimensionality: config.geminiEmbeddingDim,
        },
      });
      const vec = probe.embeddings?.[0]?.values;
      if (Array.isArray(vec) && vec.length === config.geminiEmbeddingDim) {
        embeddingAvailable = true;
        embeddingDimensions = vec.length;
        lastEmbeddingVerifiedAt = Date.now();
      } else {
        embeddingError = `Embedding model "${config.geminiEmbeddingModel}" returned unexpected dimension (${vec?.length ?? 0} vs ${config.geminiEmbeddingDim}).`;
      }
    } catch (err) {
      embeddingError = err instanceof Error ? err.message : String(err);
    }
  }

  // 2. Validate selected Vision / Generation model with a real API generateContent request
  try {
    await ai.models.generateContent({
      model: config.geminiVisionModel,
      contents: 'Respond with OK.',
      config: { maxOutputTokens: 4, temperature: 0 },
    });
    visionAvailable = true;
  } catch (genErr) {
    const genMsg = genErr instanceof Error ? genErr.message : String(genErr);
    let fallbackWorked = false;
    for (const fallbackModel of config.geminiFallbackModels) {
      if (fallbackModel === config.geminiVisionModel) continue;
      try {
        await ai.models.generateContent({
          model: fallbackModel,
          contents: 'Respond with OK.',
          config: { maxOutputTokens: 4, temperature: 0 },
        });
        visionAvailable = true;
        fallbackWorked = true;
        break;
      } catch {
        // try next fallback
      }
    }
    if (!fallbackWorked) {
      visionError = genMsg;
    }
  }

  const combinedErr = [embeddingError, visionError].filter(Boolean).join(' | ');
  const isAuthErr = /api[_\s]?key|api_key_invalid|invalid.*key|unauthorized|permission_denied|401|403/i.test(
    combinedErr
  );
  const isTransientBusyErr =
    /429|RESOURCE_EXHAUSTED|503|UNAVAILABLE|high demand|504|DEADLINE_EXCEEDED|timed out|quota|rate/i.test(
      combinedErr
    );
  const isModelErr =
    /not found|404|not_found|unexpected dimension/i.test(combinedErr) ||
    (!isTransientBusyErr && /unsupported|model.*not.*found/i.test(combinedErr));
  if (!embeddingAvailable && isTransientBusyErr && prevReport?.embeddingModelStatus.available) {
    embeddingAvailable = true;
    embeddingDimensions = prevReport.embeddingModelStatus.dimensions ?? config.geminiEmbeddingDim;
  }
  if (!visionAvailable && isTransientBusyErr && prevReport?.visionModelStatus.available) {
    visionAvailable = true;
  }

  // If auth wasn't rejected explicitly and at least one probe succeeded, auth is OK
  let authOk = (embeddingAvailable || visionAvailable) && !isAuthErr;
  if (!authOk && !isAuthErr) {
    // Disambiguate API unreachable vs invalid key via lightweight models.list check
    try {
      await ai.models.list({ config: { pageSize: 1 } });
      authOk = true;
    } catch (listErr) {
      const lm = listErr instanceof Error ? listErr.message : String(listErr);
      if (/api[_\s]?key|api_key_invalid|invalid.*key|unauthorized|permission_denied|401|403/i.test(lm)) {
        authOk = false;
      }
    }
  }

  const state: GeminiConnectionState =
    (embeddingAvailable && visionAvailable) || (authOk && isTransientBusyErr && !isModelErr)
      ? 'CONNECTED'
      : isAuthErr || (!authOk && !isModelErr && combinedErr.includes('key'))
        ? 'KEY_INVALID'
        : isModelErr || authOk
          ? 'MODEL_UNAVAILABLE'
          : 'API_UNAVAILABLE';

  const report: GeminiStatusReport = {
    ...baseReport,
    authOk,
    state,
    embeddingModelStatus: {
      model: config.geminiEmbeddingModel,
      available: embeddingAvailable,
      dimensions: embeddingDimensions,
      error: embeddingError,
    },
    visionModelStatus: {
      model: config.geminiVisionModel,
      available: visionAvailable,
      error: visionError,
    },
    error: combinedErr || undefined,
  };

  cachedGeminiStatus = {
    report,
    keyUsed: config.geminiApiKey,
    expiresAt: Date.now() + (state === 'CONNECTED' ? 300_000 : 20_000),
  };
  return report;
}

export interface EmbeddingResult {
  vectors: number[][];
  model: string;
  dimensions: number;
  batchCount: number;
}

export function isRateLimitError(err: unknown): boolean {
  if (isDailyQuotaError(err)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /429|RESOURCE_EXHAUSTED|rate[_\s-]?limit|quota|embedding limit/i.test(msg);
}

function isRetryableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /429|RESOURCE_EXHAUSTED|rate|quota|503|502|500|timeout|ECONNRESET|ETIMEDOUT|temporarily unavailable/i.test(msg);
}

function compactTextForEmbedding(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  // Cap unusually dense oversized single chunk to ~16,000 chars (~4k tokens) to stay well within embedding limits
  return cleaned.length > 16_000 ? cleaned.slice(0, 16_000) : cleaned || ' ';
}

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateVector(vec: unknown, expectedDim: number, contextLabel: string): number[] {
  if (!Array.isArray(vec) || vec.length === 0) {
    throw new Error(`Invalid embedding response (${contextLabel}): vector is empty or missing.`);
  }
  if (expectedDim > 0 && vec.length !== expectedDim) {
    throw new Error(
      `Embedding dimension mismatch (${contextLabel}): expected ${expectedDim}, got ${vec.length}. Check GEMINI_EMBEDDING_DIM and Qdrant collection dimensions.`
    );
  }
  for (let i = 0; i < vec.length; i++) {
    if (typeof vec[i] !== 'number' || !Number.isFinite(vec[i])) {
      throw new Error(`Invalid embedding vector value at index ${i} (${contextLabel}).`);
    }
  }
  return vec as number[];
}

export function parseRetryDelayMs(err: unknown): number | null {
  const msg = err instanceof Error ? err.message : String(err);
  const mRetryIn = msg.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
  if (mRetryIn) {
    return Math.min(65_000, Math.ceil(parseFloat(mRetryIn[1]) * 1000) + 1200);
  }
  const mJson = msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (mJson) {
    return Math.min(65_000, Math.ceil(parseFloat(mJson[1]) * 1000) + 1200);
  }
  return null;
}

export function isDailyQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /requests per day|EmbedContentRequestsPerDay|PerDayPerUser|daily.*(?:limit|quota)|1,000\/day/i.test(
      msg
    )
  ) {
    return true;
  }
  if (/retry in\s+\d+h/i.test(msg)) return true;
  const mJson = msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (mJson && parseFloat(mJson[1]) > 300) return true;
  return false;
}

function summarizeEmbeddingError(model: string, err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/429|RESOURCE_EXHAUSTED|quota|embedding limit/i.test(msg)) {
    if (isDailyQuotaError(err)) {
      const mRetry = msg.match(/retry in\s+([0-9hms.]+)/i);
      const mDelay = msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
      const resetNote = mRetry
        ? `resets in ~${mRetry[1]}`
        : mDelay
          ? `resets in ~${Math.max(1, Math.round(parseFloat(mDelay[1]) / 60))} min`
          : 'resets after daily window';
      return `Gemini Free Tier daily embedding quota (1,000/day) reached for ${model} (${resetNote}). Full BM25 search remains active; click Resume after reset.`;
    }
    const delay = parseRetryDelayMs(err);
    const delaySec = delay ? Math.round(delay / 1000) : 20;
    return `Gemini Free Tier embedding rate limit reached (${model}, 30k tokens/min). Partial progress checkpointed; retry in ~${delaySec}s.`;
  }
  return `Gemini embedding generation failed (${model}): ${msg}`;
}

async function embedBatchWithRetry(
  texts: string[],
  taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY',
  title?: string,
  maxRetries = config.embeddingMaxRetries,
  failFastOnQuotaCooldown = false
): Promise<number[][]> {
  const ai = getGeminiClient();
  const model = config.geminiEmbeddingModel;
  const outputDimensionality = config.geminiEmbeddingDim;

  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await Promise.race([
        ai.models.embedContent({
          model,
          contents: texts,
          config: {
            taskType,
            outputDimensionality,
            ...(taskType === 'RETRIEVAL_DOCUMENT' && title ? { title } : {}),
          },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`Gemini embedding request timed out after ${config.geminiTimeoutMs}ms`)),
            config.geminiTimeoutMs
          )
        ),
      ]);

      const embeddings = response.embeddings;
      if (!Array.isArray(embeddings) || embeddings.length !== texts.length) {
        throw new Error(
          `Embedding API returned ${embeddings?.length ?? 0} vectors for ${texts.length} input texts using model "${model}".`
        );
      }

      return embeddings.map((emb, idx) =>
        validateVector(emb?.values, outputDimensionality, `${model} item ${idx}`)
      );
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && isRetryableError(err)) {
        if (isDailyQuotaError(err)) {
          break;
        }
        const parsedDelay = parseRetryDelayMs(err);
        // When streaming bulk chunks with background continuation, don't stall the upload worker sleeping 20-80s on 429 cooldowns
        if (
          failFastOnQuotaCooldown &&
          isRateLimitError(err) &&
          ((parsedDelay !== null && parsedDelay > 4000) || attempt >= 1)
        ) {
          break;
        }
        const backoff =
          parsedDelay ?? Math.min(20_000, 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 400));
        console.warn(`[Embeddings] Rate-limit/retryable error on attempt ${attempt + 1}, waiting ${backoff}ms`);
        await sleep(backoff);
        continue;
      }
      break;
    }
  }

  throw new Error(summarizeEmbeddingError(model, lastErr));
}

/**
 * Generates embeddings with bounded concurrency and checkpoint callbacks per completed batch
 * so failed or interrupted jobs resume from the exact remaining chunks.
 */
export async function generateDocumentEmbeddings(
  chunkTexts: string[],
  docTitle: string,
  onProgress?: (completed: number, total: number) => void,
  options?: {
    chunkIds?: string[];
    existingEmbeddings?: Record<string, number[]>;
    batchSize?: number;
    concurrency?: number;
    maxRetries?: number;
    maxCharsPerBatch?: number;
    failFastOnQuotaCooldown?: boolean;
    shouldCancel?: () => boolean;
    onBatchCompleted?: (batchEntries: Array<{ chunkId: string; vector: number[] }>) => Promise<void> | void;
  }
): Promise<EmbeddingResult> {
  if (chunkTexts.length === 0) {
    throw new Error('Cannot generate embeddings for empty chunk list.');
  }

  const chunkIds = options?.chunkIds || chunkTexts.map((_, i) => String(i));
  const existing = options?.existingEmbeddings || {};
  const batchSize = Math.max(1, Math.min(80, options?.batchSize ?? config.embeddingBatchSize));
  const maxCharsPerBatch = Math.max(6000, options?.maxCharsPerBatch ?? 20_000);
  const concurrency = Math.max(1, Math.min(4, options?.concurrency ?? config.embeddingConcurrency));
  const maxRetries = options?.maxRetries ?? config.embeddingMaxRetries;

  const vectors: number[][] = new Array(chunkTexts.length);
  const missingIndices: number[] = [];

  for (let i = 0; i < chunkTexts.length; i++) {
    const cid = chunkIds[i];
    if (existing[cid] && existing[cid].length === config.geminiEmbeddingDim) {
      vectors[i] = existing[cid];
    } else {
      missingIndices.push(i);
    }
  }

  let completed = chunkTexts.length - missingIndices.length;
  if (onProgress && completed > 0) {
    onProgress(completed, chunkTexts.length);
  }

  if (missingIndices.length > 0) {
    // Pack batches by BOTH chunk count AND character/token budget so Free-Tier 30k TPM isn't breached per batch
    const batches: number[][] = [];
    let currentBatch: number[] = [];
    let currentChars = 0;
    for (const idx of missingIndices) {
      const compactedLen = compactTextForEmbedding(chunkTexts[idx]).length;
      if (
        currentBatch.length > 0 &&
        (currentBatch.length >= batchSize || currentChars + compactedLen > maxCharsPerBatch)
      ) {
        batches.push(currentBatch);
        currentBatch = [];
        currentChars = 0;
      }
      currentBatch.push(idx);
      currentChars += compactedLen;
    }
    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    let cursor = 0;
    let batchCount = 0;
    let adaptiveThrottled = false;
    let throttleMutex: Promise<void> = Promise.resolve();

    const runWithThrottleControl = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (!adaptiveThrottled) {
        return fn();
      }
      // Serialize requests under adaptive TPM pacing once a 429 occurs
      let release!: () => void;
      const prev = throttleMutex;
      throttleMutex = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        await sleep(1800);
        return await fn();
      } finally {
        release();
      }
    };

    const worker = async () => {
      while (cursor < batches.length) {
        if (options?.shouldCancel?.()) {
          throw new Error('JOB_CANCELLED');
        }
        const batchIdx = cursor++;
        const idxs = batches[batchIdx];
        const batchTexts = idxs.map((idx) => compactTextForEmbedding(chunkTexts[idx]));

        let batchVectors: number[][];
        try {
          batchVectors = await runWithThrottleControl(() =>
            embedBatchWithRetry(
              batchTexts,
              'RETRIEVAL_DOCUMENT',
              docTitle,
              maxRetries,
              Boolean(options?.failFastOnQuotaCooldown)
            )
          );
        } catch (err) {
          if (isRateLimitError(err)) {
            adaptiveThrottled = true;
          }
          throw err;
        }

        const checkpointEntries: Array<{ chunkId: string; vector: number[] }> = [];
        for (let j = 0; j < idxs.length; j++) {
          const globalIdx = idxs[j];
          vectors[globalIdx] = batchVectors[j];
          checkpointEntries.push({ chunkId: chunkIds[globalIdx], vector: batchVectors[j] });
        }

        batchCount += 1;
        completed += idxs.length;
        if (options?.onBatchCompleted) {
          await options.onBatchCompleted(checkpointEntries);
        }
        onProgress?.(completed, chunkTexts.length);

        if (config.embeddingDelayMs > 0 && cursor < batches.length) {
          await sleep(config.embeddingDelayMs);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, () => worker()));

    return {
      vectors,
      model: config.geminiEmbeddingModel,
      dimensions: vectors[0].length,
      batchCount,
    };
  }

  return {
    vectors,
    model: config.geminiEmbeddingModel,
    dimensions: vectors[0].length,
    batchCount: 0,
  };
}

export async function generateQueryEmbedding(query: string): Promise<{
  vector: number[];
  model: string;
  dimensions: number;
}> {
  const cleaned = query.trim();
  if (!cleaned) {
    throw new Error('Cannot embed an empty query.');
  }

  // Interactive queries must fail fast (<4.5s) on Free Tier 429 cooldowns so BM25 + synthesis run immediately
  const vectors = await Promise.race([
    embedBatchWithRetry([cleaned], 'RETRIEVAL_QUERY', undefined, 0, true),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Query embedding timed out after 4500ms; using BM25 fallback.')), 4500)
    ),
  ]);
  return {
    vector: vectors[0],
    model: config.geminiEmbeddingModel,
    dimensions: vectors[0].length,
  };
}
