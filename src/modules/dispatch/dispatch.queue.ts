import { logger } from "../../lib/logger.js";

export type DispatchJobType = "DISPATCH_ORDER" | "REDISPATCH_ORDER";

export interface DispatchJob {
  id: string;
  type: DispatchJobType;
  orderId: string;
  attempt: number;
  enqueuedAt: number;
  notBeforeMs: number;
}

type JobProcessor = (job: DispatchJob) => Promise<void>;

/**
 * Asynchronous dispatch queue processed outside HTTP request handlers.
 * Supports:
 * - Deduplication per orderId so concurrent triggers don't flood the queue
 * - Bounded worker concurrency (default 8 workers)
 * - Delayed retries with exponential backoff
 */
export class DispatchQueue {
  private readonly queue: DispatchJob[] = [];
  private readonly inFlightOrders = new Set<string>();
  private readonly queuedOrders = new Set<string>();
  private activeWorkers = 0;
  private readonly concurrency: number;
  private processor: JobProcessor | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private jobCounter = 1;
  private processedCount = 0;
  private failedCount = 0;
  private totalDispatchLatencyMs = 0;
  private stopped = false;

  constructor(concurrency = 8) {
    this.concurrency = concurrency;
  }

  setProcessor(processor: JobProcessor): void {
    this.processor = processor;
  }

  start(): void {
    this.stopped = false;
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        this.drain();
      }, 250);
      this.pollTimer.unref();
    }
    this.drain();
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  enqueue(orderId: string, type: DispatchJobType = "DISPATCH_ORDER", delayMs = 0): DispatchJob | null {
    // Avoid duplicate queued work for the same order unless it's already processing
    if (this.queuedOrders.has(orderId) && delayMs === 0) {
      return null;
    }

    const job: DispatchJob = {
      id: `job_${this.jobCounter++}`,
      type,
      orderId,
      attempt: 1,
      enqueuedAt: Date.now(),
      notBeforeMs: Date.now() + delayMs,
    };

    this.queuedOrders.add(orderId);
    this.queue.push(job);

    // Always execute asynchronously on next tick, never inside the caller HTTP stack
    setImmediate(() => this.drain());
    return job;
  }

  private drain(): void {
    if (this.stopped || !this.processor) return;

    while (this.activeWorkers < this.concurrency) {
      const now = Date.now();
      const idx = this.queue.findIndex(
        (j) => j.notBeforeMs <= now && !this.inFlightOrders.has(j.orderId)
      );
      if (idx === -1) break;

      const [job] = this.queue.splice(idx, 1);
      this.queuedOrders.delete(job.orderId);
      this.inFlightOrders.add(job.orderId);
      this.activeWorkers += 1;

      void this.runJob(job);
    }
  }

  private async runJob(job: DispatchJob): Promise<void> {
    try {
      await this.processor!(job);
      this.processedCount += 1;
      this.totalDispatchLatencyMs += Date.now() - job.enqueuedAt;
    } catch (err) {
      this.failedCount += 1;
      logger.error("Dispatch job failed", {
        job_id: job.id,
        order_id: job.orderId,
        attempt: job.attempt,
        error: err instanceof Error ? err.message : String(err),
      });
      // Retry up to 3 times with backoff for transient DB/network issues
      if (job.attempt < 3 && !this.stopped) {
        const backoffMs = Math.min(5000, 500 * Math.pow(2, job.attempt));
        this.queue.push({
          ...job,
          attempt: job.attempt + 1,
          notBeforeMs: Date.now() + backoffMs,
        });
        this.queuedOrders.add(job.orderId);
      }
    } finally {
      this.inFlightOrders.delete(job.orderId);
      this.activeWorkers -= 1;
      if (!this.stopped) {
        setImmediate(() => this.drain());
      }
    }
  }

  getStats() {
    return {
      queued_jobs: this.queue.length,
      active_workers: this.activeWorkers,
      concurrency: this.concurrency,
      processed_count: this.processedCount,
      failed_count: this.failedCount,
      avg_latency_ms:
        this.processedCount > 0 ? Math.round(this.totalDispatchLatencyMs / this.processedCount) : 0,
    };
  }
}

export const dispatchQueue = new DispatchQueue(8);
