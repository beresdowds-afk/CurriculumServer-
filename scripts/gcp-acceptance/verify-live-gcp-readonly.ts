#!/usr/bin/env tsx
/**
 * Curriculum Server — Read-Only Live GCP Inspection & API Enablement Verifier.
 *
 * SAFETY INVARIANTS:
 *   - Strictly READ-ONLY (zero create, update, deploy, enable, or delete commands).
 *   - Never runs live gcloud commands unless `GCP_LIVE_READONLY_AUTHORIZED=true` is explicitly
 *     set by an authorized GCP operator with authenticated gcloud credentials.
 *   - Without authorization, emits a structured `BLOCKED_LIVE_AUTHORIZATION` JSON report
 *     containing the exact read-only inspection commands for operator handover.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PROJECT_ID = 'curious-subject-477114-e4';
const PROJECT_NUMBER = '797788066041';
const REGION = 'europe-west1';

interface ApiInventoryFile {
  readonly apis: readonly {
    readonly serviceName: string;
    readonly classification: string;
    readonly enablementRequired: boolean;
  }[];
}

export function buildReadOnlyInspectionPlan(workspaceRoot = process.cwd()) {
  const invPath = path.join(workspaceRoot, 'docs/production-readiness/gcp-api-inventory.json');
  const inventory = JSON.parse(fs.readFileSync(invPath, 'utf8')) as ApiInventoryFile;
  return {
    projectId: PROJECT_ID,
    projectNumber: PROJECT_NUMBER,
    region: REGION,
    readOnly: true as const,
    requiredApis: inventory.apis.map((a) => ({
      serviceName: a.serviceName,
      classification: a.classification,
      enablementRequired: a.enablementRequired
    })),
    commands: [
      `gcloud projects describe ${PROJECT_ID} --format=json`,
      `gcloud billing projects describe ${PROJECT_ID} --format=json`,
      `gcloud services list --enabled --project=${PROJECT_ID} --format="value(config.name)"`,
      `gcloud builds triggers list --project=${PROJECT_ID} --region=${REGION} --format=json`,
      `gcloud artifacts repositories list --project=${PROJECT_ID} --location=${REGION} --format=json`,
      `gcloud run services list --project=${PROJECT_ID} --region=${REGION} --format=json`,
      `gcloud iam service-accounts list --project=${PROJECT_ID} --format=json`,
      `gcloud secrets list --project=${PROJECT_ID} --format=json`,
      `gcloud kms keyrings list --project=${PROJECT_ID} --location=${REGION} --format=json`
    ]
  };
}

export function runReadOnlyGcpVerification(
  env: NodeJS.ProcessEnv = process.env,
  workspaceRoot = process.cwd()
) {
  const plan = buildReadOnlyInspectionPlan(workspaceRoot);
  const authorized = env.GCP_LIVE_READONLY_AUTHORIZED === 'true';

  if (!authorized) {
    return {
      executed: false,
      status: 'BLOCKED_LIVE_AUTHORIZATION' as const,
      readOnly: true as const,
      projectId: PROJECT_ID,
      projectNumber: PROJECT_NUMBER,
      region: REGION,
      reason:
        'Live read-only GCP inspection disabled by default. Set GCP_LIVE_READONLY_AUTHORIZED=true in an authorized GCP operator shell to run read-only discovery.',
      apiResults: plan.requiredApis.map((api) => ({
        serviceName: api.serviceName,
        classification: api.classification,
        liveEnablementStatus: 'LIVE_STATUS_UNKNOWN' as const
      })),
      operatorReadOnlyCommands: plan.commands
    };
  }

  const probe = spawnSync(
    'gcloud',
    ['services', 'list', '--enabled', `--project=${PROJECT_ID}`, '--format=value(config.name)'],
    { encoding: 'utf8', shell: false }
  );

  if (probe.error || probe.status !== 0) {
    return {
      executed: false,
      status: 'BLOCKED_LIVE_AUTHORIZATION' as const,
      readOnly: true as const,
      projectId: PROJECT_ID,
      projectNumber: PROJECT_NUMBER,
      region: REGION,
      reason: `Unable to execute read-only gcloud inspection: ${(probe.error?.message || probe.stderr || 'gcloud unavailable').trim()}`,
      apiResults: plan.requiredApis.map((api) => ({
        serviceName: api.serviceName,
        classification: api.classification,
        liveEnablementStatus: 'LIVE_STATUS_UNKNOWN' as const
      })),
      operatorReadOnlyCommands: plan.commands
    };
  }

  const enabledSet = new Set(
    (probe.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  );

  const apiResults = plan.requiredApis.map((api) => ({
    serviceName: api.serviceName,
    classification: api.classification,
    liveEnablementStatus: enabledSet.has(api.serviceName)
      ? ('LIVE_ENABLED_VERIFIED' as const)
      : ('LIVE_DISABLED_VERIFIED' as const)
  }));

  const missingMandatory = apiResults.filter(
    (a) => a.classification === 'mandatory' && a.liveEnablementStatus !== 'LIVE_ENABLED_VERIFIED'
  );

  return {
    executed: true,
    status: missingMandatory.length === 0 ? ('PASS_LIVE_VERIFIED' as const) : ('FAIL' as const),
    readOnly: true as const,
    projectId: PROJECT_ID,
    projectNumber: PROJECT_NUMBER,
    region: REGION,
    checkedAt: new Date().toISOString(),
    missingMandatoryApis: missingMandatory.map((a) => a.serviceName),
    apiResults
  };
}

if (process.argv[1] && process.argv[1].endsWith('verify-live-gcp-readonly.ts')) {
  const report = runReadOnlyGcpVerification();
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (report.status === 'FAIL') {
    process.exitCode = 1;
  }
}
