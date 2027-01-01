/**
 * Standalone Production Worker Contract Summary for NERDC Bounded Curriculum Acquisition Tasks.
 * Authoritative execution runs through unified-backend's OIDC-authenticated endpoint
 * `POST /api/v1/internal/nerdc/acquisition/worker`, delegating directly to
 * `CurriculumAcquisitionOrchestrator` and durable PostgreSQL tables (Migrations 091 & 115).
 * Does NOT auto-publish acquired material to school instances (editorial review mandatory).
 */

import { NERDC_PRODUCTION_SCHEDULE_CONTRACT } from '../../../server/curriculum/acquisition/nerdcProductionExecution';

export interface NerdcWorkerStartupSummary {
  workerName: 'nerdc-acquisition-worker';
  schedule: string;
  timeZone: string;
  queue: string;
  annualTriggerPath: string;
  workerEndpointPath: string;
  editorialReviewMandatory: true;
  autoPublishToSchoolInstances: false;
  dryRunMode: boolean;
}

export function describeNerdcAcquisitionWorkerContract(
  env: NodeJS.ProcessEnv = process.env,
): NerdcWorkerStartupSummary {
  return {
    workerName: 'nerdc-acquisition-worker',
    schedule: NERDC_PRODUCTION_SCHEDULE_CONTRACT.schedule,
    timeZone: NERDC_PRODUCTION_SCHEDULE_CONTRACT.timeZone,
    queue: NERDC_PRODUCTION_SCHEDULE_CONTRACT.cloudTasksQueue,
    annualTriggerPath: NERDC_PRODUCTION_SCHEDULE_CONTRACT.annualTriggerPath,
    workerEndpointPath: NERDC_PRODUCTION_SCHEDULE_CONTRACT.workerEndpointPath,
    editorialReviewMandatory: true,
    autoPublishToSchoolInstances: false,
    dryRunMode: env.NERDC_WORKER_LIVE_ENABLED !== 'true',
  };
}

if (
  process.argv[1]?.endsWith('nerdc-acquisition-worker/index.ts') ||
  process.argv[1]?.endsWith('nerdc-acquisition-worker.cjs')
) {
  const summary = describeNerdcAcquisitionWorkerContract(process.env);
  if (summary.dryRunMode) {
    console.log(JSON.stringify({ level: 'info', event: 'nerdc_worker_dry_run_standby', ...summary }));
    process.exit(0);
  }
}
