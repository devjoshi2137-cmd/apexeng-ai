import crypto from 'crypto';
import { EventEmitter } from 'events';
import { config } from './config.js';
import {
  processAndIndexDocument,
  resolvePipelineConfig,
  type IndexingMode,
} from './indexer.js';
import { storage } from './storage.js';
import type { EngineeringDoc, PipelinePerformanceConfig } from './types.js';

export interface ProcessingJob {
  jobId: string;
  docId: string;
  docName: string;
  mode: IndexingMode;
  state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  cancelRequested: boolean;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  pipelineConfig: PipelinePerformanceConfig;
}

class IndexingJobManager {
  private jobs = new Map<string, ProcessingJob>();
  private queue: string[] = [];
  private activeCount = 0;
  private emitter = new EventEmitter();
  private continuationTimers = new Map<string, NodeJS.Timeout>();

  constructor() {
    this.emitter.setMaxListeners(50);
  }

  private clearContinuationTimer(docId: string) {
    const existing = this.continuationTimers.get(docId);
    if (existing) {
      clearTimeout(existing);
      this.continuationTimers.delete(docId);
    }
  }

  scheduleContinuation(docId: string, delayMs: number, pipelineConfig?: Partial<PipelinePerformanceConfig>) {
    this.clearContinuationTimer(docId);
    const waitMs = Math.max(5_000, Math.min(90_000, Math.round(delayMs)));
    const timer = setTimeout(() => {
      this.continuationTimers.delete(docId);
      const doc = storage.getDocumentById(docId);
      if (!doc) return;
      const alreadyActive = Array.from(this.jobs.values()).some(
        (j) => j.docId === docId && (j.state === 'queued' || j.state === 'running')
      );
      if (alreadyActive) return;
      try {
        this.enqueue({ docId, mode: 'resume', pipelineConfig });
      } catch (err) {
        console.warn(`[JobManager] Failed scheduling vector continuation for ${docId}:`, err);
      }
    }, waitMs);
    timer.unref?.();
    this.continuationTimers.set(docId, timer);
  }

  enqueue(params: {
    docId: string;
    mode?: IndexingMode;
    pipelineConfig?: Partial<PipelinePerformanceConfig>;
  }): ProcessingJob {
    this.clearContinuationTimer(params.docId);
    const doc = storage.getDocumentById(params.docId);
    if (!doc) {
      throw new Error(`Document "${params.docId}" not found.`);
    }

    const jobId = `job-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const pCfg = resolvePipelineConfig(params.pipelineConfig);
    const job: ProcessingJob = {
      jobId,
      docId: doc.id,
      docName: doc.name,
      mode: params.mode || 'resume',
      state: 'queued',
      cancelRequested: false,
      createdAt: new Date().toISOString(),
      pipelineConfig: pCfg,
    };

    this.jobs.set(jobId, job);
    // Prioritize fresh user uploads / manual actions ahead of background vector-continuation ('resume') waves
    if (job.mode !== 'resume') {
      const firstResumeIdx = this.queue.findIndex((queuedId) => this.jobs.get(queuedId)?.mode === 'resume');
      if (firstResumeIdx >= 0) {
        this.queue.splice(firstResumeIdx, 0, jobId);
      } else {
        this.queue.push(jobId);
      }
    } else {
      this.queue.push(jobId);
    }

    storage.updateDocument(doc.id, {
      jobId,
      status: 'queued',
      statusMessage: 'Queued in background indexing pipeline...',
      error: undefined,
    });

    this.emitUpdate(jobId, storage.getDocumentById(doc.id));
    void this.pumpQueue();
    return job;
  }

  private async pumpQueue() {
    try {
      const maxConcurrent = config.maxConcurrentJobs;
      while (this.activeCount < maxConcurrent && this.queue.length > 0) {
        const nextJobId = this.queue.shift();
        if (!nextJobId) break;
        const job = this.jobs.get(nextJobId);
        if (!job || job.cancelRequested) {
          if (job) {
            job.state = 'cancelled';
            job.finishedAt = new Date().toISOString();
            storage.updateDocument(job.docId, {
              status: 'cancelled',
              statusMessage: 'Cancelled before processing started.',
            });
            this.emitUpdate(job.jobId, storage.getDocumentById(job.docId));
          }
          continue;
        }

        this.activeCount += 1;
        void this.runJob(job)
          .catch((err) => {
            console.error(`[JobManager] Unhandled error in job ${job.jobId}:`, err);
          })
          .finally(() => {
            this.activeCount = Math.max(0, this.activeCount - 1);
            void this.pumpQueue();
          });
      }
    } catch (err) {
      console.error('[JobManager] Queue pump error:', err);
    }
  }

  private async runJob(job: ProcessingJob) {
    job.state = 'running';
    job.startedAt = new Date().toISOString();

    try {
      const doc = storage.getDocumentById(job.docId);
      if (!doc) {
        job.state = 'failed';
        job.finishedAt = new Date().toISOString();
        return;
      }

      let pdfBuffer: Buffer | null = storage.readPdfBuffer(doc.storedFileName);
      if (!pdfBuffer) {
        job.state = 'failed';
        job.finishedAt = new Date().toISOString();
        storage.updateDocument(doc.id, {
          status: 'failed',
          error: 'Stored PDF binary missing on disk.',
          statusMessage: 'Indexing failed: stored PDF binary missing on disk.',
        });
        this.emitUpdate(job.jobId, storage.getDocumentById(doc.id));
        return;
      }

      const resultDoc = await processAndIndexDocument(job.docId, pdfBuffer, {
        jobId: job.jobId,
        mode: job.mode,
        pipelineConfig: job.pipelineConfig,
        shouldCancel: () => job.cancelRequested,
        onScheduleContinuation: (delayMs) => {
          if (!job.cancelRequested) {
            this.scheduleContinuation(job.docId, delayMs, job.pipelineConfig);
          }
        },
        onProgressEvent: (updatedDoc) => {
          this.emitUpdate(job.jobId, updatedDoc);
        },
      });
      pdfBuffer = null;

      job.finishedAt = new Date().toISOString();
      if (
        resultDoc.status === 'indexed' ||
        resultDoc.status === 'text_indexed' ||
        resultDoc.status === 'ocr_required'
      ) {
        job.state = 'completed';
      } else if (resultDoc.status === 'cancelled') {
        job.state = 'cancelled';
      } else {
        job.state = 'failed';
      }
      this.emitUpdate(job.jobId, resultDoc);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[JobManager] Unexpected failure running job ${job.jobId}:`, err);
      job.state = 'failed';
      job.finishedAt = new Date().toISOString();
      storage.updateDocument(job.docId, {
        status: 'failed',
        error: msg,
        statusMessage: `Indexing job failed safely: ${msg}`,
      });
      this.emitUpdate(job.jobId, storage.getDocumentById(job.docId));
    }
  }

  cancelJob(jobId: string): ProcessingJob | undefined {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    job.cancelRequested = true;
    if (job.state === 'queued') {
      job.state = 'cancelled';
      job.finishedAt = new Date().toISOString();
      storage.updateDocument(job.docId, {
        status: 'cancelled',
        statusMessage: 'Cancelled from queue.',
      });
      this.emitUpdate(jobId, storage.getDocumentById(job.docId));
    }
    return job;
  }

  cancelByDocId(docId: string): ProcessingJob | undefined {
    this.clearContinuationTimer(docId);
    for (const job of Array.from(this.jobs.values()).reverse()) {
      if (job.docId === docId && (job.state === 'queued' || job.state === 'running')) {
        return this.cancelJob(job.jobId);
      }
    }
    return undefined;
  }

  getJob(jobId: string): ProcessingJob | undefined {
    return this.jobs.get(jobId);
  }

  listJobs(): ProcessingJob[] {
    return Array.from(this.jobs.values()).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    );
  }

  subscribe(jobId: string, listener: (payload: { job?: ProcessingJob; document?: EngineeringDoc }) => void) {
    const channel = `job:${jobId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  private emitUpdate(jobId: string, doc?: EngineeringDoc) {
    const job = this.jobs.get(jobId);
    this.emitter.emit(`job:${jobId}`, { job, document: doc });
  }
}

export const jobManager = new IndexingJobManager();
