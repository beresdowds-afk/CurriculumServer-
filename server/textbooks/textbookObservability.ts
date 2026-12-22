import type { DatabasePool } from '../db/postgres';
import { withControlPlaneTransaction, type VerifiedTenantPrincipal } from '../db/tenantContext';
import { redactSensitiveErrorText } from './geminiTextbookAdapter';

export type TextbookEventCategory =
  | 'generation'
  | 'worker'
  | 'ai_gateway'
  | 'qa'
  | 'editorial'
  | 'publishing'
  | 'storage'
  | 'distribution';

export type TextbookEventStatus =
  | 'started'
  | 'succeeded'
  | 'failed'
  | 'retried'
  | 'dead_lettered'
  | 'cancelled'
  | 'blocked';

export interface StructuredTextbookLogEvent {
  eventCategory: TextbookEventCategory;
  eventName: string;
  status: TextbookEventStatus;
  correlationId?: string | null;
  jobId?: string | null;
  textbookId?: string | null;
  chapterId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  durationMs?: number | null;
  promptTokens?: number | null;
  outputTokens?: number | null;
  estimatedCostUsd?: number | null;
  metadata?: Record<string, unknown>;
  recordedAt: string;
}

export interface TextbookOperationalMetricsSnapshot {
  generationRequests: number;
  generationSucceeded: number;
  generationFailed: number;
  generationCancelled: number;
  generationDeadLettered: number;
  averageGenerationDurationMs: number;
  chapterGenerationCount: number;
  averageChapterDurationMs: number;
  aiRequests: number;
  averageAiLatencyMs: number;
  promptTokensTotal: number;
  outputTokensTotal: number;
  estimatedCostUsdTotal: number;
  retryCount: number;
  workerFailures: number;
  stuckJobsReclaimed: number;
  qaEvaluations: number;
  qaRejectedCount: number;
  qaRejectionRatePercent: number;
  editorialApprovals: number;
  editorialRejections: number;
  averageEditorialReviewDurationMs: number;
  publicationsSucceeded: number;
  publicationsBlocked: number;
  storageWrites: number;
  storageReads: number;
  storageFailures: number;
  recentEvents: StructuredTextbookLogEvent[];
}

const SENSITIVE_KEY_REGEX = /(?:api[_-]?key|secret|password|passwd|token|authorization|private[_-]?key|database[_-]?url|dsn|credential)/i;

export function sanitizeTelemetryMetadata(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
    if (SENSITIVE_KEY_REGEX.test(key)) {
      out[key] = '[REDACTED]';
      continue;
    }
    if (typeof val === 'string') {
      out[key] = redactSensitiveErrorText(val);
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      out[key] = sanitizeTelemetryMetadata(val);
    } else if (Array.isArray(val)) {
      out[key] = val.slice(0, 50).map(item =>
        typeof item === 'string'
          ? redactSensitiveErrorText(item)
          : item && typeof item === 'object'
            ? sanitizeTelemetryMetadata(item)
            : item
      );
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Structured observability tracker for the Central Textbook Generator.
 * Captures generation, worker, AI Gateway, QA, editorial, publishing, and storage telemetry
 * with strict secret redaction and optional durable PostgreSQL persistence.
 */
export class TextbookObservabilityTracker {
  private readonly maxRecentEvents = 100;
  private readonly recentEvents: StructuredTextbookLogEvent[] = [];
  private readonly counters = {
    generationRequests: 0,
    generationSucceeded: 0,
    generationFailed: 0,
    generationCancelled: 0,
    generationDeadLettered: 0,
    generationDurationTotalMs: 0,
    generationDurationCount: 0,
    chapterGenerationCount: 0,
    chapterDurationTotalMs: 0,
    aiRequests: 0,
    aiLatencyTotalMs: 0,
    promptTokensTotal: 0,
    outputTokensTotal: 0,
    estimatedCostUsdTotal: 0,
    retryCount: 0,
    workerFailures: 0,
    stuckJobsReclaimed: 0,
    qaEvaluations: 0,
    qaRejectedCount: 0,
    editorialApprovals: 0,
    editorialRejections: 0,
    editorialDurationTotalMs: 0,
    editorialDurationCount: 0,
    publicationsSucceeded: 0,
    publicationsBlocked: 0,
    storageWrites: 0,
    storageReads: 0,
    storageFailures: 0
  };

  constructor(
    private readonly options?: {
      pool?: DatabasePool;
      logSink?: (line: string) => void;
      emitConsoleLogs?: boolean;
    }
  ) {}

  record(
    event: Omit<StructuredTextbookLogEvent, 'recordedAt'>,
    actor?: VerifiedTenantPrincipal
  ): StructuredTextbookLogEvent {
    const sanitizedEvent: StructuredTextbookLogEvent = {
      ...event,
      metadata: sanitizeTelemetryMetadata(event.metadata),
      recordedAt: new Date().toISOString()
    };

    this.applyCounters(sanitizedEvent);
    this.recentEvents.unshift(sanitizedEvent);
    if (this.recentEvents.length > this.maxRecentEvents) {
      this.recentEvents.length = this.maxRecentEvents;
    }

    const serialized = JSON.stringify({
      component: 'central_textbook_generator',
      ...sanitizedEvent
    });
    if (this.options?.logSink) {
      this.options.logSink(serialized);
    } else if (this.options?.emitConsoleLogs) {
      console.info(serialized);
    }

    if (this.options?.pool && actor && actor.role === 'super_admin') {
      void this.persistEventSafely(actor, sanitizedEvent);
    }

    return sanitizedEvent;
  }

  private applyCounters(ev: StructuredTextbookLogEvent): void {
    const duration = typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs) ? Math.max(0, ev.durationMs) : null;

    if (ev.eventCategory === 'generation') {
      if (ev.eventName === 'generation_requested' && ev.status === 'started') {
        this.counters.generationRequests += 1;
      } else if (ev.eventName === 'chapter_generated' && ev.status === 'succeeded') {
        this.counters.chapterGenerationCount += 1;
        if (duration !== null) this.counters.chapterDurationTotalMs += duration;
      } else if (ev.eventName === 'generation_completed' && ev.status === 'succeeded') {
        this.counters.generationSucceeded += 1;
        if (duration !== null) {
          this.counters.generationDurationTotalMs += duration;
          this.counters.generationDurationCount += 1;
        }
      } else if (ev.status === 'failed') {
        this.counters.generationFailed += 1;
      } else if (ev.status === 'cancelled') {
        this.counters.generationCancelled += 1;
      } else if (ev.status === 'dead_lettered') {
        this.counters.generationDeadLettered += 1;
      } else if (ev.status === 'retried') {
        this.counters.retryCount += 1;
      }
    } else if (ev.eventCategory === 'ai_gateway') {
      this.counters.aiRequests += 1;
      if (duration !== null) this.counters.aiLatencyTotalMs += duration;
      if (typeof ev.promptTokens === 'number' && ev.promptTokens > 0) {
        this.counters.promptTokensTotal += ev.promptTokens;
      }
      if (typeof ev.outputTokens === 'number' && ev.outputTokens > 0) {
        this.counters.outputTokensTotal += ev.outputTokens;
      }
      if (typeof ev.estimatedCostUsd === 'number' && ev.estimatedCostUsd > 0) {
        this.counters.estimatedCostUsdTotal = Number(
          (this.counters.estimatedCostUsdTotal + ev.estimatedCostUsd).toFixed(6)
        );
      }
      if (ev.status === 'retried') this.counters.retryCount += 1;
    } else if (ev.eventCategory === 'worker') {
      if (ev.status === 'failed') this.counters.workerFailures += 1;
      if (ev.status === 'retried') this.counters.retryCount += 1;
      if (ev.status === 'dead_lettered') this.counters.generationDeadLettered += 1;
      if (ev.eventName === 'stuck_jobs_reclaimed') {
        const count = Number(ev.metadata?.reclaimedCount ?? 1);
        this.counters.stuckJobsReclaimed += Number.isFinite(count) ? count : 1;
      }
    } else if (ev.eventCategory === 'qa') {
      this.counters.qaEvaluations += 1;
      if (ev.status === 'failed' || ev.status === 'blocked') {
        this.counters.qaRejectedCount += 1;
      }
    } else if (ev.eventCategory === 'editorial') {
      if (ev.eventName === 'textbook_approved' && ev.status === 'succeeded') {
        this.counters.editorialApprovals += 1;
        if (duration !== null) {
          this.counters.editorialDurationTotalMs += duration;
          this.counters.editorialDurationCount += 1;
        }
      } else if (ev.eventName === 'textbook_rejected') {
        this.counters.editorialRejections += 1;
      }
    } else if (ev.eventCategory === 'publishing') {
      if (ev.status === 'succeeded') this.counters.publicationsSucceeded += 1;
      if (ev.status === 'blocked' || ev.status === 'failed') this.counters.publicationsBlocked += 1;
    } else if (ev.eventCategory === 'storage') {
      if (ev.status === 'failed') {
        this.counters.storageFailures += 1;
      } else if (ev.eventName === 'storage_write') {
        this.counters.storageWrites += 1;
      } else if (ev.eventName === 'storage_read') {
        this.counters.storageReads += 1;
      }
    }
  }

  private async persistEventSafely(
    actor: VerifiedTenantPrincipal,
    ev: StructuredTextbookLogEvent
  ): Promise<void> {
    if (!this.options?.pool) return;
    try {
      await withControlPlaneTransaction(this.options.pool, actor, async client => {
        await client.query(
          `INSERT INTO central_textbooks.textbook_operational_events
             (event_category, event_name, status, correlation_id, job_id, textbook_id, chapter_id,
              provider_id, model_id, duration_ms, prompt_tokens, output_tokens, estimated_cost_usd, metadata)
           VALUES ($1, $2, $3, $4, $5::uuid, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)`,
          [
            ev.eventCategory,
            ev.eventName,
            ev.status,
            ev.correlationId || null,
            ev.jobId && /^[0-9a-f-]{36}$/i.test(ev.jobId) ? ev.jobId : null,
            ev.textbookId || null,
            ev.chapterId || null,
            ev.providerId || null,
            ev.modelId || null,
            ev.durationMs ?? null,
            ev.promptTokens ?? null,
            ev.outputTokens ?? null,
            ev.estimatedCostUsd ?? null,
            JSON.stringify(ev.metadata || {})
          ]
        );
      });
    } catch {
      // Telemetry DB write must never break primary workflow
    }
  }

  getSnapshot(): TextbookOperationalMetricsSnapshot {
    const c = this.counters;
    return {
      generationRequests: c.generationRequests,
      generationSucceeded: c.generationSucceeded,
      generationFailed: c.generationFailed,
      generationCancelled: c.generationCancelled,
      generationDeadLettered: c.generationDeadLettered,
      averageGenerationDurationMs:
        c.generationDurationCount > 0
          ? Math.round(c.generationDurationTotalMs / c.generationDurationCount)
          : 0,
      chapterGenerationCount: c.chapterGenerationCount,
      averageChapterDurationMs:
        c.chapterGenerationCount > 0
          ? Math.round(c.chapterDurationTotalMs / c.chapterGenerationCount)
          : 0,
      aiRequests: c.aiRequests,
      averageAiLatencyMs:
        c.aiRequests > 0 ? Math.round(c.aiLatencyTotalMs / c.aiRequests) : 0,
      promptTokensTotal: c.promptTokensTotal,
      outputTokensTotal: c.outputTokensTotal,
      estimatedCostUsdTotal: c.estimatedCostUsdTotal,
      retryCount: c.retryCount,
      workerFailures: c.workerFailures,
      stuckJobsReclaimed: c.stuckJobsReclaimed,
      qaEvaluations: c.qaEvaluations,
      qaRejectedCount: c.qaRejectedCount,
      qaRejectionRatePercent:
        c.qaEvaluations > 0
          ? Number(((c.qaRejectedCount / c.qaEvaluations) * 100).toFixed(2))
          : 0,
      editorialApprovals: c.editorialApprovals,
      editorialRejections: c.editorialRejections,
      averageEditorialReviewDurationMs:
        c.editorialDurationCount > 0
          ? Math.round(c.editorialDurationTotalMs / c.editorialDurationCount)
          : 0,
      publicationsSucceeded: c.publicationsSucceeded,
      publicationsBlocked: c.publicationsBlocked,
      storageWrites: c.storageWrites,
      storageReads: c.storageReads,
      storageFailures: c.storageFailures,
      recentEvents: [...this.recentEvents]
    };
  }
}
