/**
 * Level 3 — Live GCP Acceptance Test Harness (NOT EXECUTED — BLOCKED BY BILLING).
 *
 * Target Environment:
 *   Repository:     beresdowds-afk/CurriculumServer-
 *   GCP Project:    curious-subject-477114-e4
 *   Project Number: 797788066041
 *   Region:         europe-west1
 *
 * SAFETY GUARD:
 *   This harness NEVER initiates live GCP API calls unless BOTH:
 *     1. `GCP_LIVE_ACCEPTANCE_AUTHORIZED=true` is explicitly set by an authorized operator, AND
 *     2. `GCP_BILLING_RESTORED_VERIFIED=true` is explicitly set after billing restoration.
 *   Otherwise it emits a structured JSON report showing every Level 3 gate as `NOT EXECUTED`
 *   and exits cleanly without making a single network call.
 */

export interface LiveGcpAcceptanceGate {
  readonly gateId: string;
  readonly blockerId: string;
  readonly title: string;
  readonly status: 'NOT_EXECUTED' | 'PASSED' | 'FAILED';
  readonly liveCommands: readonly string[];
  readonly independentVerificationCriteria: readonly string[];
  readonly requiresHumanPiam: boolean;
}

export const LEVEL3_LIVE_GCP_ACCEPTANCE_GATES: readonly LiveGcpAcceptanceGate[] = [
  {
    gateId: 'L3-GATE-01',
    blockerId: 'CS-PROD-02',
    title: 'Project Identity, Billing Association & Required API Enablement',
    status: 'NOT_EXECUTED',
    requiresHumanPiam: true,
    liveCommands: [
      'gcloud projects describe curious-subject-477114-e4 --format=json',
      'gcloud billing projects describe curious-subject-477114-e4 --format=json',
      'gcloud services list --enabled --project=curious-subject-477114-e4'
    ],
    independentVerificationCriteria: [
      'projectNumber === 797788066041 and lifecycleState === ACTIVE',
      'billingEnabled === true against approved billing account',
      'sqladmin, run, iam, serviceusage, vpcaccess, artifactregistry, secretmanager, storage APIs all ENABLED'
    ]
  },
  {
    gateId: 'L3-GATE-02',
    blockerId: 'CS-PROD-02',
    title: 'CS-IIME Path B Resource Provisioning & Read-Back Drift Verification',
    status: 'NOT_EXECUTED',
    requiresHumanPiam: true,
    liveCommands: [
      'gcloud sql instances describe curriculum-postgres-primary --project=curious-subject-477114-e4 --format=json',
      'gcloud run services list --region=europe-west1 --project=curious-subject-477114-e4 --format=json',
      'gcloud compute networks vpc-access connectors list --region=europe-west1 --project=curious-subject-477114-e4'
    ],
    independentVerificationCriteria: [
      'All 14 CS-IIME capability targets verified via independent GET read-back',
      'Zero unverified HTTP 200 assumptions; durable PostgreSQL execution ledger records VERIFIED state and audit chain'
    ]
  },
  {
    gateId: 'L3-GATE-03',
    blockerId: 'CS-PROD-05',
    title: 'PostgreSQL 17 Clean Migration Acceptance (001–090) & Restricted Runtime Role RLS',
    status: 'NOT_EXECUTED',
    requiresHumanPiam: false,
    liveCommands: [
      'npm run db:migrate',
      'npm run db:migrate:status',
      'npm run test:postgres:acceptance'
    ],
    independentVerificationCriteria: [
      'All 90 migrations (001–090) applied cleanly with zero checksum mismatches',
      'Restricted runtime role cannot bypass FORCE RLS on tenant or application-instance tables',
      'Forged unsigned app.authorization_context GUCs rejected'
    ]
  },
  {
    gateId: 'L3-GATE-04',
    blockerId: 'CS-PROD-08',
    title: 'Multi-Replica Cloud Run CS-TAME Distributed Coordination Acceptance',
    status: 'NOT_EXECUTED',
    requiresHumanPiam: false,
    liveCommands: [
      'Deploy >= 3 Cloud Run replicas of unified-backend in europe-west1 connected to durable coordinator (Memorystore Redis or Cloud SQL)',
      'Execute concurrent cross-replica lease contention, worker kill/restart recovery, and noisy-neighbour burst script against live replicas'
    ],
    independentVerificationCriteria: [
      'Zero duplicate exclusive worker executions across independent Cloud Run replicas',
      'Stale leases reaped automatically after replica crash within TTL window',
      'Well-behaved tenant P95 latency & admission preserved during noisy-neighbour burst'
    ]
  },
  {
    gateId: 'L3-GATE-05',
    blockerId: 'CS-PROD-09',
    title: 'Global Cloud SQL Connection Budget Live Confirmation & Saturation Drill',
    status: 'NOT_EXECUTED',
    requiresHumanPiam: false,
    liveCommands: [
      'psql "$DATABASE_URL" -c "SHOW max_connections; SHOW superuser_reserved_connections;"',
      'gcloud run services describe unified-backend --region=europe-west1 --format="value(spec.template.metadata.annotations)"'
    ],
    independentVerificationCriteria: [
      'Confirmed aggregate max-instances * PG_POOL_MAX across all 7 services <= max_connections - superuser - failover reserve',
      'Zero direct PostgreSQL connections from curriculum-server or curriculum-flow frontends',
      'pg_stat_activity shows zero leaked idle_in_transaction connections after load drill'
    ]
  },
  {
    gateId: 'L3-GATE-06',
    blockerId: 'CS-PROD-10',
    title: 'Isolated Cloud SQL Backup, PITR & Post-Recovery Integrity Verification Drill',
    status: 'NOT_EXECUTED',
    requiresHumanPiam: true,
    liveCommands: [
      'gcloud sql backups list --instance=curriculum-postgres-primary --project=curious-subject-477114-e4',
      'Clone/PITR into isolated non-production target curriculum-postgres-dr-verify (NEVER overwrite primary)',
      'Verify migration parity, RLS policies, tenant row consistency, and tamper-evident audit hash chain on isolated clone'
    ],
    independentVerificationCriteria: [
      'Automated backups & PITR transaction logs confirmed enabled on live instance',
      'Measured RPO & RTO recorded against proposed targets (5m RPO / 60m RTO)',
      'Isolated clone passes DB integrity, tenant isolation, and cryptographic audit-chain checks; temporary clone decommissioned'
    ]
  },
  {
    gateId: 'L3-GATE-07',
    blockerId: 'CS-PROD-03/IAM',
    title: 'Least-Privilege IAM & WIF Live Audit + External PIAM & IdP Handshake',
    status: 'NOT_EXECUTED',
    requiresHumanPiam: false,
    liveCommands: [
      'gcloud projects get-iam-policy curious-subject-477114-e4 --format=json',
      'gcloud iam service-accounts list --project=curious-subject-477114-e4',
      'Verify GET /api/v1/agent/ready reports mfaVerifier=oidc_jwt_configured and piam=http_configured'
    ],
    independentVerificationCriteria: [
      'Canonical runtime identities (cs-frontend-runtime, cf-frontend-runtime, backend-runtime, curriculum-ci-deployer) match IAM_PERMISSION_MATRIX.md; legacy vertex-express is detached from curriculum-server',
      'Zero project-wide roles/owner or roles/editor grants on runtime or CI service accounts',
      'Zero static JSON service-account keys or user refresh tokens in GitHub Secrets'
    ]
  }
];

export function evaluateLiveAcceptanceReadiness(env: NodeJS.ProcessEnv = process.env) {
  const authorized = env.GCP_LIVE_ACCEPTANCE_AUTHORIZED === 'true';
  const billingVerified = env.GCP_BILLING_RESTORED_VERIFIED === 'true';

  if (!authorized || !billingVerified) {
    return {
      executed: false,
      overallStatus: 'NOT_EXECUTED_BLOCKED_BY_BILLING_OR_AUTHORIZATION' as const,
      projectId: 'curious-subject-477114-e4',
      projectNumber: '797788066041',
      region: 'europe-west1',
      reason:
        'Live GCP acceptance harness is strictly disabled until billing is restored (GCP_BILLING_RESTORED_VERIFIED=true) and operator authorization is granted (GCP_LIVE_ACCEPTANCE_AUTHORIZED=true).',
      gates: LEVEL3_LIVE_GCP_ACCEPTANCE_GATES
    };
  }

  return {
    executed: false,
    overallStatus: 'READY_FOR_CONTROLLED_OPERATOR_EXECUTION' as const,
    projectId: 'curious-subject-477114-e4',
    projectNumber: '797788066041',
    region: 'europe-west1',
    reason:
      'Authorization flags detected. Execute gates L3-GATE-01 through L3-GATE-07 sequentially under change control per docs/infrastructure/GCP_LIVE_ACCEPTANCE_PLAN.md.',
    gates: LEVEL3_LIVE_GCP_ACCEPTANCE_GATES
  };
}

if (process.argv[1] && process.argv[1].endsWith('live-gcp-acceptance-harness.ts')) {
  const summary = evaluateLiveAcceptanceReadiness(process.env);
  console.log(JSON.stringify(summary, null, 2));
}
