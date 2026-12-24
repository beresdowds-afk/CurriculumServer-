import {
  NerdcAnnualWorkerConfig,
  NerdcAnnualSyncReport,
  NerdcWorkerLog,
  NerdcCurriculumDiff,
  NerdcSyncStage
} from '../types';
import { NERDC_SUBJECTS_DATABASE, NERDC_STATS } from '../data/nerdcDatabase';

async function computeWebCryptoSha256Hex(input: string): Promise<string> {
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    const encoded = new TextEncoder().encode(input);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Fallback strictly for non-WebCrypto test runtimes
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `unverified-fallback-${(h >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Frontend client controller for the NERDC Annual & Continuous Acquisition pipeline.
 *
 * REMEDIATED:
 * - Zero fabricated curriculum diffs or synthetic Gazette references
 * - Zero fake seeded sync history (starts empty until real backend acquisition runs)
 * - `autoApplyToTenants` is strictly `false` (schools explicitly govern curriculum adoption)
 * - Delegates actual official NERDC retrieval to `/api/v1/platform/shared/curriculum/acquisition/jobs`
 */
export class NerdcAnnualUpdateWorkerService {
  private static instance: NerdcAnnualUpdateWorkerService;
  private isSyncing = false;

  private config: NerdcAnnualWorkerConfig = {
    isEnabled: true,
    cronSchedule: '0 2 15 8 *', // Annual full refresh window (August 15, 02:00 UTC)
    annualRunMonth: 8,
    annualRunDay: 15,
    autoApplyToTenants: false, // Controlled school-instance adoption only; never auto-overwrite
    notifyEmails: [],
    notifyPrincipals: true,
    notifyAcademicCoordinators: true,
    lastRunTimestamp: '',
    nextRunTimestamp: new Date(
      Date.UTC(new Date().getUTCFullYear() + 1, 7, 15, 2, 0, 0)
    ).toISOString(),
    currentRevisionTag: 'LEGACY-TS-BASELINE-UNVERIFIED',
    portalSourceUrl: 'https://www.nerdc.org.ng/CurriculumView.aspx',
    backupBeforeUpdate: true
  };

  private syncHistory: NerdcAnnualSyncReport[] = [];
  private logs: NerdcWorkerLog[] = [];

  private constructor() {}

  public static getInstance(): NerdcAnnualUpdateWorkerService {
    if (!NerdcAnnualUpdateWorkerService.instance) {
      NerdcAnnualUpdateWorkerService.instance = new NerdcAnnualUpdateWorkerService();
    }
    return NerdcAnnualUpdateWorkerService.instance;
  }

  /**
   * Triggers a real server-side NERDC curriculum acquisition job via the authoritative
   * backend API. Fails closed if the server acquisition endpoint is unavailable or
   * rejects the request — never fabricates diffs or synthetic success reports.
   */
  public async triggerManualSync(triggeredBy: string = 'PLATFORM_ADMIN'): Promise<NerdcAnnualSyncReport> {
    if (this.isSyncing) {
      throw new Error('A NERDC curriculum acquisition job is already running.');
    }

    this.isSyncing = true;
    const startMs = Date.now();
    const startTime = new Date();
    const syncId = `acq-req-${startTime.toISOString().slice(0, 10)}-${Date.now().toString().slice(-4)}`;

    this.addLog(
      'INFO',
      'portal_handshake',
      `Acquisition request [${syncId}] initiated by ${triggeredBy} against official NERDC sources (${this.config.portalSourceUrl}).`
    );

    try {
      if (typeof globalThis.fetch !== 'function') {
        throw new Error(
          'NERDC_ACQUISITION_BACKEND_REQUIRED: Browser/client runtime cannot fetch official NERDC sources directly; call backend /api/v1/platform/shared/curriculum/acquisition/jobs.'
        );
      }

      const response = await globalThis.fetch('/api/v1/platform/shared/curriculum/acquisition/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          jobType: 'ANNUAL_FULL_ACQUISITION',
          triggerMode: 'MANUAL_ADMIN',
          idempotencyKey: syncId
        })
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '');
        throw new Error(
          `NERDC_ACQUISITION_API_ERROR (HTTP ${response.status}): ${bodyText || 'Backend acquisition rejected request.'}`
        );
      }

      const payload = (await response.json()) as {
        job?: {
          jobId: string;
          status: string;
          downloadedCount?: number;
          extractedCount?: number;
          changesDetectedCount?: number;
          partialFailures?: Array<{ sourceId: string; message: string }>;
        };
      };

      const job = payload.job;
      if (!job) {
        throw new Error('NERDC_ACQUISITION_INVALID_RESPONSE: Server returned no job record.');
      }

      const elapsed = Date.now() - startMs;
      const digest = await computeWebCryptoSha256Hex(JSON.stringify(job));
      const reportStatus: NerdcAnnualSyncReport['status'] =
        job.status === 'COMPLETED'
          ? 'success'
          : job.status === 'PARTIAL_SUCCESS'
            ? 'partial_success'
            : 'failed';

      const report: NerdcAnnualSyncReport = {
        executionId: job.jobId,
        timestamp: startTime.toISOString(),
        durationMs: elapsed,
        status: reportStatus,
        subjectsProcessed: job.extractedCount ?? 0,
        themesProcessed: 0,
        topicsProcessed: 0,
        checksum: `sha256-${digest}`,
        diffs: [],
        logs: this.logs.slice(-10)
      };

      this.syncHistory.unshift(report);
      this.config.lastRunTimestamp = startTime.toISOString();
      this.addLog(
        reportStatus === 'success' ? 'SUCCESS' : 'WARN',
        'checksum_verification',
        `Backend NERDC acquisition job [${job.jobId}] finished with status=${job.status} (downloaded=${job.downloadedCount ?? 0}, extracted=${job.extractedCount ?? 0}, changes=${job.changesDetectedCount ?? 0}).`
      );
      return report;
    } catch (err: unknown) {
      const elapsed = Date.now() - startMs;
      const message = err instanceof Error ? err.message : String(err);
      const failedReport: NerdcAnnualSyncReport = {
        executionId: syncId,
        timestamp: startTime.toISOString(),
        durationMs: elapsed,
        status: 'failed',
        subjectsProcessed: 0,
        themesProcessed: 0,
        topicsProcessed: 0,
        checksum: 'unresolved',
        diffs: [],
        logs: this.logs.slice(-10)
      };
      this.syncHistory.unshift(failedReport);
      this.addLog('ERROR', 'portal_handshake', `Acquisition [${syncId}] failed closed: ${message}`);
      throw err;
    } finally {
      this.isSyncing = false;
    }
  }

  public getConfig(): NerdcAnnualWorkerConfig {
    return { ...this.config };
  }

  public updateConfig(newConfig: Partial<NerdcAnnualWorkerConfig>): NerdcAnnualWorkerConfig {
    // Enforce controlled school adoption — never allow silent autoApplyToTenants
    this.config = {
      ...this.config,
      ...newConfig,
      autoApplyToTenants: false
    };
    this.addLog('INFO', 'portal_handshake', 'NERDC Acquisition Worker configuration updated by administrator.');
    return this.getConfig();
  }

  public getSyncHistory(): NerdcAnnualSyncReport[] {
    return [...this.syncHistory];
  }

  public getAllCurriculumChanges(): NerdcCurriculumDiff[] {
    const latestReport = this.syncHistory[0];
    return latestReport?.diffs ? [...latestReport.diffs] : [];
  }

  public getLogs(): NerdcWorkerLog[] {
    return [...this.logs];
  }

  public getStatus() {
    return {
      isSyncing: this.isSyncing,
      config: this.config,
      totalSubjectsInDatabase: NERDC_SUBJECTS_DATABASE.length,
      primarySubjectsCount: NERDC_SUBJECTS_DATABASE.filter(s => s.level === 'primary').length,
      jssSubjectsCount: NERDC_STATS.totalJuniorSubjects,
      sssSubjectsCount: NERDC_STATS.totalSeniorSubjects,
      totalCurricularTopics: NERDC_STATS.totalTopics,
      lastSyncReport: this.syncHistory[0] || null,
      recentLogs: this.logs.slice(-10),
      curriculumChangesCount: this.getAllCurriculumChanges().filter(d => d.changeType !== 'verified').length
    };
  }

  private addLog(
    level: 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR' | 'DIFF',
    stage: NerdcSyncStage,
    message: string
  ): void {
    const log: NerdcWorkerLog = {
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      level,
      stage,
      message
    };
    this.logs.push(log);
    if (this.logs.length > 500) {
      this.logs.shift();
    }
  }
}
