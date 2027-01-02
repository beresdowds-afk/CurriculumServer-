/**
 * Curriculum Server — Machine-Enforced Production Readiness Gate Evaluator.
 *
 * Implements the authoritative 40-gate production acceptance matrix across four domains:
 *  1. Repository Gates (`REPO-01` .. `REPO-10`)
 *  2. Infrastructure Gates (`INFRA-01` .. `INFRA-13`)
 *  3. Operational Gates (`OPS-01` .. `OPS-09`)
 *  4. Governance Gates (`GOV-01` .. `GOV-08`)
 *
 * Evidence Integrity & Fail-Closed Invariants (Remediation Workstreams A & D):
 *  - Caller-supplied strings (`{ evidenceRef, verifiedBy, verifiedAt }`) NEVER establish
 *    `PASS_LIVE_VERIFIED`. Every live gate requires cryptographically authenticated,
 *    trusted-source-retrieved, target-bound, fresh, non-revoked, non-replayed, and
 *    ledger-correlated evidence verified via `verifyAuthenticatedReadinessEvidence()`.
 *  - Static file/configuration repository checks are explicitly classified as
 *    `STRUCTURALLY_VALIDATED` (or `DECLARED`), NEVER masquerading as `EXECUTED`,
 *    `EXECUTION_VERIFIED`, or `LIVE_VERIFIED`.
 *  - Repository execution verification (`EXECUTION_VERIFIED`) requires commit-bound,
 *    repository-bound, cryptographically authenticated Cloud Build / test execution
 *    evidence verified via `verifyRepositoryExecutionEvidence()`.
 *  - Overall verdict MUST remain `NOT_READY` whenever any mandatory production gate is
 *    not `PASS_LIVE_VERIFIED`, whenever repository execution evidence is not
 *    `EXECUTION_VERIFIED`, or whenever any check has failed.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CANONICAL_MIGRATION_REGISTRY,
  CANONICAL_MIGRATION_REGISTRY_VERSION
} from '../../packages/shared-types/src/canonicalMigrationRegistry';
import { ALLOWED_GOVERNED_SUBSTITUTION_KEYS } from '../csiime/cloudBuildSubmissionAdapter';
import { evaluateScmeCommissioningGate } from '../scme/scmeCommissioningGate';
import {
  CANONICAL_GCP_PROJECT_ID,
  CANONICAL_GCP_PROJECT_NUMBER,
  CANONICAL_REPOSITORY_SLUG,
  InMemoryEvidenceReplayGuard,
  verifyAuthenticatedReadinessEvidence,
  verifyRepositoryExecutionEvidence,
  type AuthenticatedReadinessEvidence,
  type EvidenceClassification,
  type EvidenceLedgerCorrelator,
  type EvidenceReplayGuard,
  type EvidenceRevocationChecker,
  type EvidenceStageTrace,
  type ExpectedGateBinding,
  type RepositoryExecutionEvidence,
  type RepositoryExecutionVerificationResult,
  type TrustedEvidenceIssuerRegistry,
  type TrustedEvidenceSource
} from './readinessEvidenceContract';

export type ReadinessGateStatus =
  | 'PASS_REPOSITORY_VERIFIED'
  | 'PASS_LIVE_VERIFIED'
  | 'FAIL'
  | 'BLOCKED_LIVE_AUTHORIZATION'
  | 'BLOCKED_PREREQUISITE'
  | 'BLOCKED_TOOLING'
  | 'BLOCKED_ARCHITECTURE_DECISION'
  | 'PENDING'
  | 'NOT_APPLICABLE';

export type ReadinessGateDomain = 'REPOSITORY' | 'INFRASTRUCTURE' | 'OPERATIONAL' | 'GOVERNANCE';

export type OverallProductionVerdict = 'READY_FOR_PRODUCTION' | 'NOT_READY';

export interface ReadinessGateCheck {
  readonly id: string;
  readonly domain: ReadinessGateDomain;
  readonly title: string;
  readonly status: ReadinessGateStatus;
  readonly evidenceClassification: EvidenceClassification;
  readonly blocking: boolean;
  readonly owner: string;
  readonly evidence: readonly string[];
  readonly remediation: string | null;
  readonly verificationStages?: readonly EvidenceStageTrace[];
  readonly failureCategory?: string | null;
}

export interface ReadinessDomainSummary {
  readonly total: number;
  readonly passedRepo: number;
  readonly passedLive: number;
  readonly failed: number;
  readonly blocked: number;
  readonly pending: number;
  readonly ready: boolean;
}

export interface RepositoryExecutionSummary {
  readonly evaluatedCommitSha: string | null;
  readonly repository: string;
  readonly repositoryImplementationStatus: 'STRUCTURALLY_VALIDATED' | 'FAILED';
  readonly repositoryExecutionStatus: 'EXECUTION_VERIFIED' | 'UNVERIFIED' | 'FAILED' | 'BLOCKED';
  readonly requiredSuites: readonly string[];
  readonly verifiedSuites: readonly string[];
  readonly unverifiedOrFailedSuites: readonly string[];
  readonly suiteResults: readonly RepositoryExecutionVerificationResult[];
  readonly promotionGuardNote: string;
}

export interface ProductionReadinessGateResult {
  readonly schemaVersion: '2026.12.23-evidence-integrity-v2';
  readonly evaluatedAt: string;
  readonly workspaceRoot: string;
  readonly bypassPermitted: false;
  readonly gcpTarget: {
    readonly projectId: string;
    readonly projectNumber: string;
    readonly primaryRegion: string;
  };
  readonly repositoryReady: boolean;
  readonly repositoryExecutionVerified: boolean;
  readonly liveInfrastructureReady: boolean;
  readonly operationalReady: boolean;
  readonly governanceLiveReady: boolean;
  readonly productionReady: boolean;
  readonly overallProductionVerdict: OverallProductionVerdict;
  readonly repositoryVerdict: 'REPOSITORY_IMPLEMENTATION_COMPLETE' | 'REPOSITORY_DEFECTS_FOUND';
  readonly summary: {
    readonly totalGates: number;
    readonly passedRepositoryVerified: number;
    readonly passedLiveVerified: number;
    readonly failed: number;
    readonly blockedLiveAuthorization: number;
    readonly blockedPrerequisite: number;
    readonly blockedTooling: number;
    readonly blockedArchitectureDecision: number;
    readonly pending: number;
  };
  readonly summaryByStatus: Readonly<Record<ReadinessGateStatus, number>>;
  readonly summaryByDomain: Record<Lowercase<ReadinessGateDomain>, ReadinessDomainSummary>;
  readonly readinessTracks: {
    readonly track1InitialInfrastructureAcceptance: {
      readonly repositoryReady: boolean;
      readonly blockedByStandaloneProvisioning: false;
      readonly liveStatus: ReadinessGateStatus;
      readonly targetAcceptanceResource: string;
      readonly developerConnectLink: string;
    };
    readonly track2StandaloneCustomerProvisioning: {
      readonly repositoryReady: boolean;
      readonly liveStatus: ReadinessGateStatus;
      readonly missingComponents: readonly string[];
    };
  };
  readonly executionVerification: RepositoryExecutionSummary;
  readonly checks: readonly ReadinessGateCheck[];
}

/**
 * Legacy unauthenticated input type kept only so TypeScript callers receive an explicit
 * compile-time/runtime rejection instead of silently bypassing verification.
 * Passing this shape ALWAYS fails closed and NEVER promotes any gate.
 */
export interface DeprecatedUnauthenticatedEvidenceRef {
  readonly evidenceRef: string;
  readonly verifiedBy: string;
  readonly verifiedAt: string;
}

export type GateEvidenceSubmission =
  | AuthenticatedReadinessEvidence
  | { readonly evidenceId: string }
  | DeprecatedUnauthenticatedEvidenceRef
  | unknown;

export interface LiveGateVerificationContext {
  /** Map of gateId -> submitted AuthenticatedReadinessEvidence or { evidenceId } */
  readonly liveEvidence?: Readonly<Record<string, GateEvidenceSubmission>>;
  readonly issuerRegistry?: TrustedEvidenceIssuerRegistry;
  readonly trustedSource?: TrustedEvidenceSource;
  readonly ledgerCorrelator?: EvidenceLedgerCorrelator;
  readonly revocationChecker?: EvidenceRevocationChecker;
  readonly replayGuard?: EvidenceReplayGuard;
  readonly expectedExecutionId?: string;
  readonly now?: Date;
}

export interface RepositoryExecutionVerificationContext {
  readonly evaluatedCommitSha?: string | null;
  readonly repository?: string;
  readonly requiredSuites?: readonly string[];
  /** Map of suiteName -> signed RepositoryExecutionEvidence */
  readonly executionEvidenceBySuite?: Readonly<Record<string, RepositoryExecutionEvidence | unknown>>;
  readonly issuerRegistry?: TrustedEvidenceIssuerRegistry;
  readonly maxEvidenceAgeMs?: number;
  readonly now?: Date;
}

export const DEFAULT_REQUIRED_EXECUTION_SUITES = [
  'cloud-build-verify',
  'unit-and-governance-tests',
  'typecheck-and-lint',
  'shell-script-governance',
  'cicd-authority'
] as const;

const REQUIRED_DELIVERABLES = [
  'docs/production-readiness/CURRICULUM_SERVER_PRODUCTION_READINESS_MASTER_REPORT.md',
  'docs/production-readiness/GCP_API_REQUIREMENTS_AND_ENABLEMENT_INVENTORY.md',
  'docs/production-readiness/GCP_INFRASTRUCTURE_DEPLOYMENT_PLAN.md',
  'docs/production-readiness/PRODUCTION_DEPLOYMENT_SEQUENCE.md',
  'docs/production-readiness/PRODUCTION_ACCEPTANCE_MATRIX.md',
  'docs/production-readiness/LIVE_GCP_OPERATOR_HANDOVER.md',
  'docs/production-readiness/PRODUCTION_ROLLBACK_AND_RECOVERY_RUNBOOK.md',
  'docs/production-readiness/PRODUCTION_SECURITY_AND_IAM_MATRIX.md',
  'docs/production-readiness/POSTGRESQL_17_MIGRATION_ACCEPTANCE.md',
  'docs/production-readiness/SCME_PRODUCTION_COMMISSIONING_CHECKLIST.md',
  'docs/production-readiness/UNRESOLVED_ARCHITECTURE_DECISIONS.md',
  'docs/production-readiness/72_HOUR_PRODUCTION_SOAK_TEST_PLAN.md'
] as const;

interface LiveGateDefinition {
  readonly id: string;
  readonly domain: Exclude<ReadinessGateDomain, 'REPOSITORY'>;
  readonly title: string;
  readonly defaultBlockedStatus: Extract<
    ReadinessGateStatus,
    | 'BLOCKED_LIVE_AUTHORIZATION'
    | 'BLOCKED_PREREQUISITE'
    | 'BLOCKED_TOOLING'
    | 'BLOCKED_ARCHITECTURE_DECISION'
  >;
  readonly owner: string;
  readonly defaultEvidence: readonly string[];
  readonly defaultRemediation: string;
  readonly binding: Omit<ExpectedGateBinding, 'gateId' | 'expectedExecutionId'>;
}

const LIVE_GATE_DEFINITIONS: readonly LiveGateDefinition[] = [
  {
    id: 'INFRA-01',
    domain: 'INFRASTRUCTURE',
    title: 'Live GCP API enablement & functional verification (17 required APIs)',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'GCP Operations',
    defaultEvidence: [
      'Required API inventory: docs/production-readiness/GCP_API_ENABLEMENT_INVENTORY.json',
      'Live gcloud services list --enabled requires authenticated GCP Operator session'
    ],
    defaultRemediation:
      'Execute live API enablement verification against curious-subject-477114-e4 and supply cryptographically authenticated evidence correlated to the execution ledger.',
    binding: {
      expectedResourceTypes: ['gcp_service_usage', 'gcp_project'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'INFRA-02',
    domain: 'INFRASTRUCTURE',
    title: 'Live least-privilege IAM policy audit (project, runtime SAs, KMS, Secret Manager)',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Security & IAM',
    defaultEvidence: [
      'Declarative IAM matrix verified in repository (docs/security/IAM_LEAST_PRIVILEGE_MATRIX.md)',
      'Live IAM bindings require authenticated Cloud IAM inspection'
    ],
    defaultRemediation:
      'Run live IAM policy inspection and supply cryptographically authenticated evidence proving zero broad roles and zero unapproved principals.',
    binding: {
      expectedResourceTypes: ['gcp_iam_policy', 'gcp_project'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER', 'PIAM']
    }
  },
  {
    id: 'INFRA-03',
    domain: 'INFRASTRUCTURE',
    title: 'Live service identities & zero static JSON service account keys',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Security & IAM',
    defaultEvidence: [
      'Service account registry verified in repository (server/csiime/gcpServiceAccountRegistry.ts)',
      'Live key inventory requires authenticated IAM service-accounts keys list'
    ],
    defaultRemediation:
      'Verify live service accounts exist with 0 user-managed static JSON keys and provide authenticated evidence.',
    binding: {
      expectedResourceTypes: ['gcp_service_account', 'gcp_iam_policy'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'INFRA-04',
    domain: 'INFRASTRUCTURE',
    title: 'Live Artifact Registry (curriculum-registry) & immutable digest verification',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'DevSecOps',
    defaultEvidence: [
      'Canonical registry path europe-west1-docker.pkg.dev/curious-subject-477114-e4/curriculum-registry verified in repository',
      'Live image push/digest verification requires Cloud Build execution in GCP'
    ],
    defaultRemediation:
      'Build, push, and verify signed SHA-256 digests in europe-west1/curriculum-registry via Cloud Build.',
    binding: {
      expectedResourceTypes: ['artifact_registry_repository', 'container_image'],
      expectedResourceIdentity: /curriculum-registry/,
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'INFRA-05',
    domain: 'INFRASTRUCTURE',
    title: 'Live Cloud Run core services deployment & verification (unified-backend, cs-frontend, cf-frontend)',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Cloud Infrastructure',
    defaultEvidence: [
      'Cloud Run manifests and deploy-production.cloudbuild.yaml verified in repository',
      'Live Cloud Run revisions not deployed during AI Studio verification'
    ],
    defaultRemediation:
      'Execute approved Cloud Build deployment pipeline and attach authenticated post-deploy verification evidence.',
    binding: {
      expectedResourceTypes: ['cloud_run_service'],
      expectedResourceIdentity: /(unified-backend|cs-frontend|cf-frontend)/,
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'INFRA-06',
    domain: 'INFRASTRUCTURE',
    title: 'Provisioning Agent & 3 Provisioning Cloud Run Jobs (project-factory, infrastructure-deployer, domain-manager)',
    defaultBlockedStatus: 'BLOCKED_PREREQUISITE',
    owner: 'Provisioning Engineering',
    defaultEvidence: [
      'Explicitly tracked in PROVISIONING_AGENT_REGISTRATION_STATUS (BLOCKED_PREREQUISITES_NOT_SATISFIED)',
      'Dockerfiles and Cloud Run Job manifests intentionally not fabricated until approved implementation'
    ],
    defaultRemediation:
      'Implement approved provisioning-agent Dockerfile and 3 Cloud Run Job packages, deploy via Cloud Build, and attach authenticated live verification.',
    binding: {
      expectedResourceTypes: ['cloud_run_service', 'cloud_run_job'],
      expectedResourceIdentity: /curriculum-(provisioning-agent|project-factory|infrastructure-deployer|domain-manager)/,
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'INFRA-07',
    domain: 'INFRASTRUCTURE',
    title: 'Cloud Workflows provisioning orchestration deployment & live execution',
    defaultBlockedStatus: 'BLOCKED_PREREQUISITE',
    owner: 'Provisioning Engineering',
    defaultEvidence: [
      'Depends on INFRA-06 provisioning agent and Cloud Run Jobs',
      'Workflows API tracked in GCP_API_ENABLEMENT_INVENTORY.json'
    ],
    defaultRemediation:
      'Deploy Cloud Workflows orchestration after INFRA-06 and verify non-production orchestration execution.',
    binding: {
      expectedResourceTypes: ['cloud_workflow'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'INFRA-08',
    domain: 'INFRASTRUCTURE',
    title: 'Live Secret Manager secret version resolution & runtime consumption',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Security & SCME',
    defaultEvidence: [
      'curriculum-control-plane-secret is installed in Secret Manager; runtime consumption by Cloud Run SAs remains unverified from this sandbox',
      'Zero plaintext secret exposure enforced by redactSensitiveOutput and secret-scanning tests'
    ],
    defaultRemediation:
      'Verify live Secret Manager version access for runtime service accounts (never exposing secret values) and attach authenticated evidence.',
    binding: {
      expectedResourceTypes: ['secret_manager_secret', 'secret_manager_access'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER', 'SCME_VERIFIER']
    }
  },
  {
    id: 'INFRA-09',
    domain: 'INFRASTRUCTURE',
    title: 'Live Cloud KMS signing & SCME master-key encryption/decryption permissions',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Security & SCME',
    defaultEvidence: [
      'KMS envelope encryption architecture verified in repository',
      'Live Cloud KMS key ring, cryptoKeyVersion, and IAM bindings require authenticated GCP inspection'
    ],
    defaultRemediation:
      'Verify live Cloud KMS key ring and least-privilege IAM bindings via read-only GCP API inspection.',
    binding: {
      expectedResourceTypes: ['cloud_kms_key'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER', 'SCME_VERIFIER']
    }
  },
  {
    id: 'INFRA-10',
    domain: 'INFRASTRUCTURE',
    title: 'Live VPC networking, private egress, Serverless VPC Access & Private Service Access',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'GCP Networking',
    defaultEvidence: [
      'VPC connector / Private Service Access requirements documented in PRIVATE_NETWORK_VERIFICATION_RUNBOOK.md',
      'Live VPC peering and Cloud Run VPC egress require authenticated GCP inspection'
    ],
    defaultRemediation:
      'Inspect live VPC peering, Cloud SQL private IP connectivity, and Serverless VPC Access connector.',
    binding: {
      expectedResourceTypes: ['vpc_network', 'vpc_access_connector'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'INFRA-11',
    domain: 'INFRASTRUCTURE',
    title: 'Live custom domains, HTTPS Load Balancer & Google-managed TLS certificates',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'GCP Networking',
    defaultEvidence: [
      'Domain mappings & managed TLS verification documented in PRODUCTION_DEPLOYMENT_SEQUENCE.md',
      'Live DNS & TLS certificate status require authenticated GCP / DNS inspection'
    ],
    defaultRemediation:
      'Verify active Google-managed TLS certificates and HTTPS routing for cs-frontend and cf-frontend.',
    binding: {
      expectedResourceTypes: ['tls_certificate', 'load_balancer', 'custom_domain'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'INFRA-12',
    domain: 'INFRASTRUCTURE',
    title: 'Live PostgreSQL 17 migration replay (001–090), RLS policy check & SCME DB architecture',
    defaultBlockedStatus: 'BLOCKED_TOOLING',
    owner: 'Database & Architecture',
    defaultEvidence: [
      'Static migration verification passed for 90 canonical migrations (001–090)',
      'PostgreSQL 17 server binary and live Cloud SQL connectivity are not available in this sandbox'
    ],
    defaultRemediation:
      'Execute clean PostgreSQL 17 replay of migrations 001–090 in Cloud Build with live RLS verification and attach authenticated execution evidence.',
    binding: {
      expectedResourceTypes: ['cloud_sql_database', 'postgresql_migration_replay'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'INFRA-13',
    domain: 'INFRASTRUCTURE',
    title: 'Live private internal-ingress connectivity probe (unified-backend & curriculum-scme)',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'GCP Networking & SRE',
    defaultEvidence: [
      'Hardened private-network probe script verified in scripts/gcp-acceptance/verify-private-backend-connectivity.ts',
      'Live Cloud Run ingress inspection and authenticated VPC OIDC probe require private GCP network context'
    ],
    defaultRemediation:
      'Run scripts/gcp-acceptance/verify-private-backend-connectivity.ts inside the private VPC / Cloud Build private worker pool with read-only Cloud Run API ingress inspection and signed OIDC token.',
    binding: {
      expectedResourceTypes: ['cloud_run_private_connectivity', 'cloud_run_service'],
      expectedResourceIdentity: /(unified-backend|curriculum-scme)/,
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER', 'PRIVATE_CONNECTIVITY_VERIFIER']
    }
  },
  {
    id: 'OPS-01',
    domain: 'OPERATIONAL',
    title: 'Live Cloud Monitoring dashboards & SLO burn-rate alerts deployed',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'SRE',
    defaultEvidence: [
      'SLO & alert specification authored in docs/production-readiness/MONITORING_ALERTING_AND_SLO_SPECIFICATION.md',
      'Live Cloud Monitoring alert policies not provisioned from sandbox'
    ],
    defaultRemediation: 'Deploy Cloud Monitoring alert policies and notification channels via approved Cloud Build pipeline.',
    binding: {
      expectedResourceTypes: ['cloud_monitoring_alert_policy', 'slo_dashboard'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'OPS-02',
    domain: 'OPERATIONAL',
    title: 'Live log-based security & audit metrics configured in Cloud Logging',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'SRE & Security',
    defaultEvidence: [
      'Log-based security metrics specified in MONITORING_ALERTING_AND_SLO_SPECIFICATION.md',
      'Live Cloud Logging sinks and metrics require GCP operator execution'
    ],
    defaultRemediation: 'Configure live Cloud Logging metrics and immutable audit log retention sink.',
    binding: {
      expectedResourceTypes: ['cloud_logging_metric', 'cloud_logging_sink'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'OPS-03',
    domain: 'OPERATIONAL',
    title: 'Live Cloud SQL automated backups, PITR & retention policy verified',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Database Operations',
    defaultEvidence: [
      'Backup & PITR targets defined in docs/production-readiness/BACKUP_RESTORE_AND_DR_RUNBOOK.md',
      'Live Cloud SQL backup configuration requires authenticated GCP inspection'
    ],
    defaultRemediation: 'Verify Cloud SQL automated daily backups and PITR transaction logs are enabled.',
    binding: {
      expectedResourceTypes: ['cloud_sql_backup_config', 'cloud_sql_instance'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'OPS-04',
    domain: 'OPERATIONAL',
    title: 'Executed non-production PITR restore drill meeting RPO/RTO targets',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Database Operations & SRE',
    defaultEvidence: [
      'Restore drill procedure documented in BACKUP_RESTORE_AND_DR_RUNBOOK.md',
      'Live restore drill has not been executed from sandbox'
    ],
    defaultRemediation: 'Execute non-production Cloud SQL clone/PITR restore drill and attach authenticated timing evidence.',
    binding: {
      expectedResourceTypes: ['cloud_sql_restore_drill'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'OPS-05',
    domain: 'OPERATIONAL',
    title: 'Executed Cloud Run traffic rollback & GCS acceptance rollback drill',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Release Engineering',
    defaultEvidence: [
      'Rollback automation & absence verification implemented in code and tested locally',
      'Live Cloud Run revision traffic rollback drill requires GCP deployment environment'
    ],
    defaultRemediation: 'Run non-production Cloud Run revision rollback drill and attach authenticated evidence.',
    binding: {
      expectedResourceTypes: ['cloud_run_rollback_drill', 'gcs_rollback_drill'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'OPS-06',
    domain: 'OPERATIONAL',
    title: 'Incident response playbook tabletop & paging channel verification',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Incident Management',
    defaultEvidence: [
      'Incident response playbook authored in docs/production-readiness/INCIDENT_RESPONSE_AND_ROLLBACK_PLAYBOOK.md',
      'Live paging channel test requires operational notification channels'
    ],
    defaultRemediation: 'Execute live paging alert test and document tabletop sign-off.',
    binding: {
      expectedResourceTypes: ['incident_response_drill', 'notification_channel'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER', 'PIAM']
    }
  },
  {
    id: 'OPS-07',
    domain: 'OPERATIONAL',
    title: 'On-call escalation roster & break-glass access procedure ratified',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Engineering Leadership',
    defaultEvidence: [
      'Escalation tiers documented in INCIDENT_RESPONSE_AND_ROLLBACK_PLAYBOOK.md',
      'Live organizational on-call roster & break-glass audit review pending'
    ],
    defaultRemediation: 'Ratify on-call schedule and break-glass IAM logging with security governance.',
    binding: {
      expectedResourceTypes: ['oncall_roster_ratification', 'break_glass_audit'],
      allowedIssuers: ['PIAM', 'CS_IIME']
    }
  },
  {
    id: 'OPS-08',
    domain: 'OPERATIONAL',
    title: 'Explicit human production deployment approval record in PIAM',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Release Governance',
    defaultEvidence: [
      'Production deployment sequence defined in PRODUCTION_DEPLOYMENT_SEQUENCE.md',
      'Explicit human deployment approval is not granted automatically'
    ],
    defaultRemediation: 'Obtain independently verifiable PIAM production deployment approval record before live rollout.',
    binding: {
      expectedResourceTypes: ['piam_deployment_approval'],
      allowedIssuers: ['PIAM'],
      requiredAuthorizationAuthorities: ['PIAM']
    }
  },
  {
    id: 'OPS-09',
    domain: 'OPERATIONAL',
    title: '72-hour production soak test completed within SLO error budget',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'SRE & Release Governance',
    defaultEvidence: [
      '72-hour soak test plan authored in docs/production-readiness/72_HOUR_PRODUCTION_SOAK_TEST_PLAN.md',
      'Live soak window has not commenced'
    ],
    defaultRemediation: 'Complete 72-hour monitored soak test after production deployment and attach authenticated SLO metrics.',
    binding: {
      expectedResourceTypes: ['production_soak_report'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'GOV-01',
    domain: 'GOVERNANCE',
    title: 'Standalone curriculum-scme database architecture ADR ratified',
    defaultBlockedStatus: 'BLOCKED_ARCHITECTURE_DECISION',
    owner: 'Architecture Governance',
    defaultEvidence: [
      'SCME commissioning checklist and gate require explicit DB architecture ADR ratification',
      'ADR ratification is an explicit governance decision'
    ],
    defaultRemediation: 'Ratify the standalone curriculum-scme database topology ADR and attach signed PIAM/governance evidence.',
    binding: {
      expectedResourceTypes: ['architecture_decision_record'],
      expectedResourceIdentity: /scme/i,
      allowedIssuers: ['PIAM', 'CS_IIME']
    }
  },
  {
    id: 'GOV-02',
    domain: 'GOVERNANCE',
    title: 'Live PIAM <-> CS-IIME mutual authentication & authorization handshake verified',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Security Architecture',
    defaultEvidence: [
      'Fail-closed PIAM client and OIDC verifier verified in repository unit tests',
      'Live PIAM endpoint connectivity and token exchange require live deployment'
    ],
    defaultRemediation: 'Verify live PIAM token issuance and CS-IIME authorization enforcement against live service endpoints.',
    binding: {
      expectedResourceTypes: ['piam_handshake', 'oidc_auth_verification'],
      allowedIssuers: ['PIAM', 'CS_IIME', 'CLOUD_BUILD']
    }
  },
  {
    id: 'GOV-03',
    domain: 'GOVERNANCE',
    title: 'Live CS-IIME lease enforcement, idempotency & concurrency lock verified',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Platform Security',
    defaultEvidence: [
      'PostgreSQL durable lease and lock logic verified in repository tests',
      'Live Cloud SQL lease contention test requires live database execution'
    ],
    defaultRemediation: 'Execute live CS-IIME lease acquisition/contention test against durable PostgreSQL backend.',
    binding: {
      expectedResourceTypes: ['csiime_lease_verification'],
      allowedIssuers: ['CS_IIME', 'CLOUD_BUILD']
    }
  },
  {
    id: 'GOV-04',
    domain: 'GOVERNANCE',
    title: 'Live Cloud Build execution of shell-script-governance.sh passing 24/24 baseline',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'DevSecOps',
    defaultEvidence: [
      'Local shell-script-governance.sh verified structurally against reviewed-script-baseline.json',
      'Live Cloud Build execution log for exact release commit required for GOV-04'
    ],
    defaultRemediation: 'Run Cloud Build verification trigger on release commit and attach signed Cloud Build log evidence.',
    binding: {
      expectedResourceTypes: ['cloud_build_execution', 'shell_script_governance'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME']
    }
  },
  {
    id: 'GOV-05',
    domain: 'GOVERNANCE',
    title: 'Live PIAM human approval & separation-of-duties verification for privileged operations',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Security Governance',
    defaultEvidence: [
      'Separation-of-duties enforcement verified in unit tests',
      'Live human approval audit trail requires PIAM production execution'
    ],
    defaultRemediation: 'Record and verify live two-person human approval workflow in PIAM.',
    binding: {
      expectedResourceTypes: ['piam_sod_verification', 'piam_approval_record'],
      allowedIssuers: ['PIAM', 'CS_IIME']
    }
  },
  {
    id: 'GOV-06',
    domain: 'GOVERNANCE',
    title: 'Live Cloud Build trigger protection & Developer Connect repository binding verified',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'DevSecOps',
    defaultEvidence: [
      'Canonical Developer Connect trigger specs (curriculumserver-github / curriculumserver-repo) verified in repository',
      'Live GCP Cloud Build trigger inspection requires authenticated GCP session'
    ],
    defaultRemediation: 'Inspect live Cloud Build triggers in europe-west1 and verify exact branch/config/SA bindings.',
    binding: {
      expectedResourceTypes: ['cloud_build_trigger', 'developer_connect_repo'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'GOV-07',
    domain: 'GOVERNANCE',
    title: 'Live durable PostgreSQL execution ledger & immutable audit retention verified',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Security & Database Operations',
    defaultEvidence: [
      'Durable PostgreSQL execution ledger adapter verified in repository',
      'Live durable Cloud SQL ledger persistence & retention verification pending'
    ],
    defaultRemediation: 'Verify CS-IIME execution records persist to durable Cloud SQL ledger with append-only audit trail.',
    binding: {
      expectedResourceTypes: ['execution_ledger_verification', 'cloud_sql_database'],
      allowedIssuers: ['CS_IIME', 'CLOUD_BUILD', 'GCP_LIVE_VERIFIER']
    }
  },
  {
    id: 'GOV-08',
    domain: 'GOVERNANCE',
    title: 'Live independent post-execution verification & absence-verified rollback proven',
    defaultBlockedStatus: 'BLOCKED_LIVE_AUTHORIZATION',
    owner: 'Platform Security & DevSecOps',
    defaultEvidence: [
      '6-point GCS verification and absence-verified rollback proven in unit/integration tests',
      'Live GCP disposable acceptance execution requires authenticated Cloud Build run'
    ],
    defaultRemediation: 'Execute approved non-production Cloud Build disposable acceptance & rollback run and attach authenticated evidence.',
    binding: {
      expectedResourceTypes: ['cloud_build_acceptance_run', 'gcs_acceptance_verification'],
      allowedIssuers: ['CLOUD_BUILD', 'CS_IIME', 'GCP_LIVE_VERIFIER']
    }
  }
];

function readFileIfExists(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf8');
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function summarizeDomain(
  checks: readonly ReadinessGateCheck[],
  domain: ReadinessGateDomain
): ReadinessDomainSummary {
  const scoped = checks.filter((c) => c.domain === domain);
  const passedRepo = scoped.filter((c) => c.status === 'PASS_REPOSITORY_VERIFIED').length;
  const passedLive = scoped.filter((c) => c.status === 'PASS_LIVE_VERIFIED').length;
  const failed = scoped.filter((c) => c.status === 'FAIL').length;
  const blocked = scoped.filter((c) => c.status.startsWith('BLOCKED_')).length;
  const pending = scoped.filter((c) => c.status === 'PENDING').length;

  const ready =
    domain === 'REPOSITORY'
      ? failed === 0 && blocked === 0 && pending === 0 && passedRepo === scoped.length
      : failed === 0 && blocked === 0 && pending === 0 && passedLive === scoped.length;

  return {
    total: scoped.length,
    passedRepo,
    passedLive,
    failed,
    blocked,
    pending,
    ready
  };
}

function evaluateLiveGate(
  def: LiveGateDefinition,
  liveContext: LiveGateVerificationContext | undefined,
  sharedReplayGuard: EvidenceReplayGuard
): ReadinessGateCheck {
  const submitted = liveContext?.liveEvidence?.[def.id];

  // If no evidence was submitted for this live gate, preserve honest default BLOCKED_* state
  if (submitted === undefined || submitted === null) {
    return {
      id: def.id,
      domain: def.domain,
      title: def.title,
      status: def.defaultBlockedStatus,
      evidenceClassification: 'BLOCKED',
      blocking: true,
      owner: def.owner,
      evidence: [...def.defaultEvidence],
      remediation: def.defaultRemediation,
      failureCategory: null
    };
  }

  const evidenceId =
    typeof submitted === 'object' &&
    submitted !== null &&
    'evidenceId' in submitted &&
    typeof (submitted as { evidenceId?: unknown }).evidenceId === 'string'
      ? (submitted as { evidenceId: string }).evidenceId
      : undefined;

  const decision = verifyAuthenticatedReadinessEvidence({
    submittedEvidence:
      typeof submitted === 'object' &&
      submitted !== null &&
      Object.keys(submitted as Record<string, unknown>).length === 1 &&
      'evidenceId' in (submitted as Record<string, unknown>)
        ? undefined
        : submitted,
    evidenceId,
    binding: {
      gateId: def.id,
      gcpProjectId: CANONICAL_GCP_PROJECT_ID,
      gcpProjectNumber: CANONICAL_GCP_PROJECT_NUMBER,
      expectedExecutionId: liveContext?.expectedExecutionId,
      ...def.binding
    },
    issuerRegistry: liveContext?.issuerRegistry,
    trustedSource: liveContext?.trustedSource,
    ledgerCorrelator: liveContext?.ledgerCorrelator,
    revocationChecker: liveContext?.revocationChecker,
    replayGuard: liveContext?.replayGuard ?? sharedReplayGuard,
    now: liveContext?.now
  });

  if (decision.accepted) {
    return {
      id: def.id,
      domain: def.domain,
      title: def.title,
      status: 'PASS_LIVE_VERIFIED',
      evidenceClassification: 'LIVE_VERIFIED',
      blocking: true,
      owner: def.owner,
      evidence: [
        `Authenticated evidenceId: ${decision.verifiedEvidenceId}`,
        `Correlated executionId: ${decision.verifiedExecutionId}`,
        `Authoritative ledger record: ${decision.verifiedLedgerRecordId}`,
        `Target binding verified: ${CANONICAL_GCP_PROJECT_ID} (${CANONICAL_GCP_PROJECT_NUMBER})`
      ],
      remediation: null,
      verificationStages: decision.stages,
      failureCategory: 'NONE'
    };
  }

  // Permission-denied or unavailable source fails closed as BLOCKED/UNVERIFIED (never PASS_LIVE_VERIFIED)
  if (decision.failureCategory === 'PERMISSION_DENIED') {
    return {
      id: def.id,
      domain: def.domain,
      title: def.title,
      status: 'BLOCKED_LIVE_AUTHORIZATION',
      evidenceClassification: 'BLOCKED',
      blocking: true,
      owner: def.owner,
      evidence: [
        ...def.defaultEvidence,
        `Evidence verification blocked (PERMISSION_DENIED): ${decision.failureReason}`
      ],
      remediation: def.defaultRemediation,
      verificationStages: decision.stages,
      failureCategory: decision.failureCategory
    };
  }

  if (decision.failureCategory === 'PROVIDER_UNAVAILABLE') {
    return {
      id: def.id,
      domain: def.domain,
      title: def.title,
      status: def.defaultBlockedStatus,
      evidenceClassification: decision.classification,
      blocking: true,
      owner: def.owner,
      evidence: [
        ...def.defaultEvidence,
        `Trusted evidence provider unavailable: ${decision.failureReason}`
      ],
      remediation: def.defaultRemediation,
      verificationStages: decision.stages,
      failureCategory: decision.failureCategory
    };
  }

  // Invalid/forged/tampered/untrusted/expired/revoked/replayed/legacy-string evidence -> FAIL
  return {
    id: def.id,
    domain: def.domain,
    title: def.title,
    status: 'FAIL',
    evidenceClassification: 'FAILED',
    blocking: true,
    owner: def.owner,
    evidence: [
      ...def.defaultEvidence,
      `Submitted evidence REJECTED (${decision.failureCategory}): ${decision.failureReason}`
    ],
    remediation: def.defaultRemediation,
    verificationStages: decision.stages,
    failureCategory: decision.failureCategory
  };
}

export interface PublicPromptArtifactAuditResult {
  readonly passed: boolean;
  readonly offendingFiles: readonly string[];
}

const INTERNAL_PROMPT_FILENAME_PATTERN =
  /^(Paste_.*|.*(?:implementation[-_ ]?prompt|remediation[-_ ]?directive|internal[-_ ]?prompt).*)$/i;

const INTERNAL_PROMPT_CONTENT_SIGNATURES = [
  /AI STUDIO IMPLEMENTATION PROMPT/i,
  /OUTSTANDING REMEDIATION IMPLEMENTATION DIRECTIVE/i,
  /INTERNAL ENGINEERING PROMPT/i,
  /IMPLEMENTATION DIRECTIVE:\s*CURRICULUM SERVER/i
];

/**
 * Recursively audits `public/` to block internal AI Studio prompt files or operational
 * engineering directives from being bundled or exposed as public web assets (Workstream F).
 */
export function auditPublicInternalPromptArtifacts(
  workspaceRoot: string
): PublicPromptArtifactAuditResult {
  const publicDir = path.join(workspaceRoot, 'public');
  if (!fs.existsSync(publicDir)) {
    return { passed: true, offendingFiles: [] };
  }

  const offending: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      const relPath = path.relative(workspaceRoot, fullPath).replace(/\\/g, '/');
      if (INTERNAL_PROMPT_FILENAME_PATTERN.test(entry.name)) {
        offending.push(relPath);
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      const isTextOrExtensionless = ext === '' || ext === '.txt' || ext === '.md';
      if (relPath.startsWith('public/assets/aistudio/') && isTextOrExtensionless) {
        try {
          const head = fs.readFileSync(fullPath, 'utf8').slice(0, 4096);
          if (INTERNAL_PROMPT_CONTENT_SIGNATURES.some((re) => re.test(head))) {
            offending.push(relPath);
          }
        } catch {
          // ignore unreadable binary files
        }
      }
    }
  };
  walk(publicDir);

  return {
    passed: offending.length === 0,
    offendingFiles: offending.sort()
  };
}

export function evaluateProductionReadinessGate(options?: {
  readonly workspaceRoot?: string;
  /** Live gate verification inputs (requires cryptographically authenticated evidence) */
  readonly liveEvidence?: Readonly<Record<string, GateEvidenceSubmission>>;
  readonly liveVerification?: LiveGateVerificationContext;
  /** Repository execution verification inputs (commit-bound Cloud Build / test runs) */
  readonly executionVerification?: RepositoryExecutionVerificationContext;
}): ProductionReadinessGateResult {
  const workspaceRoot = path.resolve(options?.workspaceRoot ?? process.cwd());
  const checks: ReadinessGateCheck[] = [];
  const mergedLiveContext: LiveGateVerificationContext | undefined =
    options?.liveVerification || options?.liveEvidence
      ? {
          ...options?.liveVerification,
          liveEvidence: options?.liveVerification?.liveEvidence ?? options?.liveEvidence
        }
      : undefined;

  const sharedReplayGuard = mergedLiveContext?.replayGuard ?? new InMemoryEvidenceReplayGuard();

  // Detect any caller attempting to forge live-verified status on REPO-* gates
  const forgedRepoPromotionIds = Object.keys(mergedLiveContext?.liveEvidence ?? {}).filter((id) =>
    id.startsWith('REPO-')
  );

  // ===========================================================================
  // WORKSTREAM D — EVALUATE COMMIT-BOUND EXECUTION EVIDENCE
  // ===========================================================================
  const requiredSuites =
    options?.executionVerification?.requiredSuites ?? DEFAULT_REQUIRED_EXECUTION_SUITES;
  const evaluatedCommitSha = options?.executionVerification?.evaluatedCommitSha ?? null;
  const expectedRepository =
    options?.executionVerification?.repository ?? CANONICAL_REPOSITORY_SLUG;

  const suiteResults: RepositoryExecutionVerificationResult[] = requiredSuites.map((suiteName) =>
    verifyRepositoryExecutionEvidence({
      record: options?.executionVerification?.executionEvidenceBySuite?.[suiteName],
      expectedCommitSha: evaluatedCommitSha,
      expectedRepository,
      expectedSuiteName: suiteName,
      issuerRegistry: options?.executionVerification?.issuerRegistry,
      maxAgeMs: options?.executionVerification?.maxEvidenceAgeMs,
      now: options?.executionVerification?.now
    })
  );

  const verifiedSuites = suiteResults.filter((s) => s.verified).map((s) => s.suiteName);
  const unverifiedOrFailedSuites = suiteResults
    .filter((s) => !s.verified)
    .map((s) => s.suiteName);

  const hasAnyExecutionFailure = suiteResults.some((s) => s.classification === 'FAILED');
  const hasAnyExecutionBlocked = suiteResults.some((s) => s.classification === 'BLOCKED');
  const repositoryExecutionStatus: RepositoryExecutionSummary['repositoryExecutionStatus'] =
    verifiedSuites.length === requiredSuites.length && requiredSuites.length > 0
      ? 'EXECUTION_VERIFIED'
      : hasAnyExecutionFailure
        ? 'FAILED'
        : hasAnyExecutionBlocked
          ? 'BLOCKED'
          : 'UNVERIFIED';

  // ===========================================================================
  // 1. REPOSITORY GATES (REPO-01 .. REPO-10)
  // ===========================================================================

  // REPO-01: Source integrity, zero GitHub Actions workflows & zero internal prompt artifacts under public/
  const workflowsDir = path.join(workspaceRoot, '.github/workflows');
  const workflowFiles = fs.existsSync(workflowsDir)
    ? fs.readdirSync(workflowsDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    : [];
  const publicPromptAudit = auditPublicInternalPromptArtifacts(workspaceRoot);
  const repo01Pass =
    workflowFiles.length === 0 &&
    publicPromptAudit.passed &&
    fs.existsSync(path.join(workspaceRoot, 'package.json')) &&
    fs.existsSync(path.join(workspaceRoot, 'server.ts'));
  checks.push({
    id: 'REPO-01',
    domain: 'REPOSITORY',
    title: 'Source repository integrity, zero GitHub Actions workflows & public prompt asset hygiene',
    status: repo01Pass && !forgedRepoPromotionIds.includes('REPO-01') ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    evidenceClassification:
      repo01Pass && !forgedRepoPromotionIds.includes('REPO-01') ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    blocking: true,
    owner: 'DevSecOps',
    evidence: [
      `.github/workflows YAML count: ${workflowFiles.length}`,
      `Public internal prompt artifacts under public/: ${publicPromptAudit.offendingFiles.length}`,
      'package.json and server.ts structurally present on disk (STRUCTURALLY_VALIDATED; not live execution)',
      ...(publicPromptAudit.offendingFiles.length > 0
        ? [`BLOCKED public internal prompt artifacts detected: ${publicPromptAudit.offendingFiles.slice(0, 10).join(', ')}`]
        : []),
      ...(forgedRepoPromotionIds.includes('REPO-01')
        ? ['REJECTED attempt to promote structural repository gate REPO-01 to LIVE_VERIFIED via liveEvidence']
        : [])
    ],
    remediation: repo01Pass
      ? forgedRepoPromotionIds.includes('REPO-01')
        ? 'Structural repository gates cannot be promoted to LIVE_VERIFIED.'
        : null
      : [
          workflowFiles.length > 0 ? 'Remove any .github/workflows YAML files.' : null,
          !publicPromptAudit.passed
            ? `Remove internal AI Studio prompt artifacts from public/ (${publicPromptAudit.offendingFiles.length} found).`
            : null
        ]
          .filter(Boolean)
          .join(' ') || 'Ensure core repository entrypoints exist.'
  });

  // REPO-02: Build, typecheck, lint & verification scripts defined (structurally) + execution status
  const pkgRaw = readFileIfExists(path.join(workspaceRoot, 'package.json'));
  const pkg = pkgRaw ? (JSON.parse(pkgRaw) as { scripts?: Record<string, string> }) : null;
  const requiredScripts = [
    'build',
    'lint',
    'lint:eslint',
    'verify:cicd-authority',
    'test:migrations:static',
    'verify:production-gate'
  ];
  const missingScripts = requiredScripts.filter((s) => !pkg?.scripts?.[s]);
  const repo02StructuralPass = missingScripts.length === 0;
  const repo02Forged = forgedRepoPromotionIds.includes('REPO-02');
  const repo02Classification: EvidenceClassification =
    !repo02StructuralPass || repo02Forged
      ? 'FAILED'
      : repositoryExecutionStatus === 'EXECUTION_VERIFIED'
        ? 'EXECUTION_VERIFIED'
        : 'STRUCTURALLY_VALIDATED';
  checks.push({
    id: 'REPO-02',
    domain: 'REPOSITORY',
    title: 'Build, typecheck, lint & governance verification scripts complete in package.json',
    status: repo02StructuralPass && !repo02Forged ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    evidenceClassification: repo02Classification,
    blocking: true,
    owner: 'Platform Engineering',
    evidence: repo02StructuralPass
      ? [
          `Declared scripts structurally present: ${requiredScripts.join(', ')}`,
          `Commit-bound execution verification status: ${repositoryExecutionStatus} (verified suites: ${verifiedSuites.length}/${requiredSuites.length})`,
          ...(repo02Forged
            ? ['REJECTED attempt to promote REPO-02 structural script check to LIVE_VERIFIED']
            : [])
        ]
      : [`Missing package.json scripts: ${missingScripts.join(', ')}`],
    remediation: !repo02StructuralPass
      ? `Add missing verification scripts to package.json: ${missingScripts.join(', ')}`
      : repositoryExecutionStatus !== 'EXECUTION_VERIFIED'
        ? 'Supply commit-bound, cryptographically authenticated Cloud Build test execution evidence to advance from STRUCTURALLY_VALIDATED to EXECUTION_VERIFIED.'
        : null
  });

  // REPO-03: Canonical migration registry & disk manifest integrity (derived dynamically from registry)
  const migrationsDir = path.join(workspaceRoot, 'src/db/migrations');
  const missingMigrations = CANONICAL_MIGRATION_REGISTRY.filter(
    (entry) => !fs.existsSync(path.join(migrationsDir, entry.filename))
  );
  const diskSqlFiles = fs.existsSync(migrationsDir)
    ? fs.readdirSync(migrationsDir).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort()
    : [];
  const registeredFilenames = new Set(CANONICAL_MIGRATION_REGISTRY.map((e) => e.filename));
  const unregisteredDiskMigrations = diskSqlFiles.filter((f) => !registeredFilenames.has(f));

  const seenVersions = new Set<number>();
  const duplicateVersions: number[] = [];
  const orderingGaps: string[] = [];
  const invalidMetadata: string[] = [];
  for (let idx = 0; idx < CANONICAL_MIGRATION_REGISTRY.length; idx += 1) {
    const entry = CANONICAL_MIGRATION_REGISTRY[idx];
    if (seenVersions.has(entry.version)) {
      duplicateVersions.push(entry.version);
    }
    seenVersions.add(entry.version);
    const expectedVersion = idx + 1;
    if (entry.version !== expectedVersion) {
      orderingGaps.push(`index ${idx}: expected ${expectedVersion}, got ${entry.version}`);
    }
    const expectedPrefix = `${String(entry.version).padStart(3, '0')}_`;
    if (!entry.filename.startsWith(expectedPrefix) || !entry.filename.endsWith('.sql')) {
      invalidMetadata.push(`version ${entry.version}: invalid filename '${entry.filename}'`);
    }
    if (!entry.purpose || !entry.ownerDomain || !entry.scope || !entry.databaseTarget) {
      invalidMetadata.push(`version ${entry.version}: incomplete registry metadata`);
    }
  }
  const highestRegisteredVersion = CANONICAL_MIGRATION_REGISTRY.length;
  const expectedVersionSuffix = `-m${highestRegisteredVersion}`;
  const registryVersionMatchesHighest = CANONICAL_MIGRATION_REGISTRY_VERSION.endsWith(expectedVersionSuffix);

  // Verify Migration 110 & forward-only Migration 119 reconciliation invariants statically
  const staticGovernanceViolations: string[] = [];
  const m119Entry = CANONICAL_MIGRATION_REGISTRY.find((e) => e.version === 119);
  if (!m119Entry) {
    staticGovernanceViolations.push('Missing forward-only corrective Migration 119 in CANONICAL_MIGRATION_REGISTRY');
  } else {
    const m119Sql = readFileIfExists(path.join(migrationsDir, m119Entry.filename)) ?? '';
    if (!/record_lifecycle_state/i.test(m119Sql) || !/suspended_by_actor_id/i.test(m119Sql)) {
      staticGovernanceViolations.push('Migration 119 missing record_lifecycle_state or suspended_by_actor_id reconciliation');
    }
    if (!/is_verified_control_plane_context\s*\(\s*\)/i.test(m119Sql) || !/REVOKE\s+ALL\s+ON\s+TABLE\s+production\.custom_domain_job_checkpoints\s+FROM\s+PUBLIC/i.test(m119Sql)) {
      staticGovernanceViolations.push('Migration 119 missing verified RLS / REVOKE ALL FROM PUBLIC remediation for custom_domain_job_checkpoints');
    }
  }

  const repo03Pass =
    highestRegisteredVersion > 0 &&
    registryVersionMatchesHighest &&
    diskSqlFiles.length === highestRegisteredVersion &&
    missingMigrations.length === 0 &&
    unregisteredDiskMigrations.length === 0 &&
    duplicateVersions.length === 0 &&
    orderingGaps.length === 0 &&
    invalidMetadata.length === 0 &&
    staticGovernanceViolations.length === 0 &&
    !forgedRepoPromotionIds.includes('REPO-03');
  const highestPadded = String(highestRegisteredVersion).padStart(3, '0');
  checks.push({
    id: 'REPO-03',
    domain: 'REPOSITORY',
    title: `Canonical PostgreSQL migration registry (001–${highestPadded}) structural integrity`,
    status: repo03Pass ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    evidenceClassification: repo03Pass ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    blocking: true,
    owner: 'Database Engineering',
    evidence: [
      `Registry version: ${CANONICAL_MIGRATION_REGISTRY_VERSION} (expected suffix: ${expectedVersionSuffix})`,
      `Canonical migrations present on disk: ${highestRegisteredVersion - missingMigrations.length}/${highestRegisteredVersion} (disk SQL files: ${diskSqlFiles.length}; unregistered disk files: ${unregisteredDiskMigrations.length}; duplicates: ${duplicateVersions.length}; ordering gaps: ${orderingGaps.length}; STRUCTURALLY_VALIDATED; live PostgreSQL 17 replay tracked separately in INFRA-12)`,
      ...(invalidMetadata.length > 0 ? [`Invalid metadata: ${invalidMetadata.join('; ')}`] : []),
      ...(staticGovernanceViolations.length > 0 ? [`Static governance violations: ${staticGovernanceViolations.join('; ')}`] : [])
    ],
    remediation: repo03Pass
      ? null
      : [
          missingMigrations.length > 0
            ? `Restore missing migration files (${missingMigrations.map((m) => m.filename).join(', ')})`
            : null,
          unregisteredDiskMigrations.length > 0
            ? `Register unregistered disk files (${unregisteredDiskMigrations.join(', ')})`
            : null,
          !registryVersionMatchesHighest
            ? `Update CANONICAL_MIGRATION_REGISTRY_VERSION to end with '${expectedVersionSuffix}'`
            : null,
          duplicateVersions.length > 0 ? `Remove duplicate versions (${duplicateVersions.join(', ')})` : null,
          orderingGaps.length > 0 ? `Fix ordering gaps (${orderingGaps.join('; ')})` : null,
          invalidMetadata.length > 0 ? `Fix invalid metadata (${invalidMetadata.join('; ')})` : null,
          staticGovernanceViolations.length > 0
            ? `Resolve static governance violations (${staticGovernanceViolations.join('; ')})`
            : null
        ]
          .filter(Boolean)
          .join('; ')
  });

  // REPO-04: Shell script governance 24/24 SHA-256 baseline integrity
  const baselinePath = path.join(workspaceRoot, 'scripts/governance/reviewed-script-baseline.json');
  const baselineRaw = readFileIfExists(baselinePath);
  let repo04Pass = false;
  const repo04Evidence: string[] = [];
  if (baselineRaw) {
    const baseline = JSON.parse(baselineRaw) as {
      scripts?: Array<{ path: string; sha256: string; status?: string }>;
    };
    const entries = baseline.scripts ?? [];
    const mismatches: string[] = [];
    for (const entry of entries) {
      const abs = path.join(workspaceRoot, entry.path);
      if (!fs.existsSync(abs)) {
        mismatches.push(`${entry.path} (MISSING)`);
      } else if (sha256File(abs) !== entry.sha256) {
        mismatches.push(`${entry.path} (SHA256_MISMATCH)`);
      }
    }
    repo04Pass = entries.length >= 24 && mismatches.length === 0 && !forgedRepoPromotionIds.includes('REPO-04');
    repo04Evidence.push(
      `Baseline scripts structurally hashed on disk: ${entries.length - mismatches.length}/${entries.length} (live Cloud Build run tracked in GOV-04)`
    );
    if (mismatches.length > 0) {
      repo04Evidence.push(`Mismatches: ${mismatches.join(', ')}`);
    }
  } else {
    repo04Evidence.push('scripts/governance/reviewed-script-baseline.json missing');
  }
  checks.push({
    id: 'REPO-04',
    domain: 'REPOSITORY',
    title: 'Shell script governance baseline SHA-256 integrity (zero unreviewed drift)',
    status: repo04Pass ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    evidenceClassification: repo04Pass ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    blocking: true,
    owner: 'Security & DevSecOps',
    evidence: repo04Evidence,
    remediation: repo04Pass
      ? null
      : 'Review modified shell scripts and reconcile scripts/governance/reviewed-script-baseline.json.'
  });

  // REPO-05: Cloud Build pipelines & trigger governance contracts
  const requiredCloudBuildFiles = [
    'deploy/cloud-build/validation.cloudbuild.yaml',
    'deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml',
    'deploy/cloud-build/deploy-curriculum-server.cloudbuild.yaml',
    'deploy/cloud-build/deploy-curriculum-flow.cloudbuild.yaml',
    'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml',
    'deploy/cloud-build/csiime-governed-execution.cloudbuild.yaml',
    'deploy/cloud-build/deployment-triggers.yaml',
    'deploy/cloud-build/validation-triggers.yaml',
    'deploy/cloud-build/privileged-execution-triggers.yaml',
    'deploy/cloud-build/shell-script-governance-triggers.yaml'
  ];
  const missingCbFiles = requiredCloudBuildFiles.filter(
    (f) => !fs.existsSync(path.join(workspaceRoot, f))
  );
  const deployUbYaml =
    readFileIfExists(path.join(workspaceRoot, 'deploy/cloud-build/deploy-unified-backend.cloudbuild.yaml')) ?? '';
  const hasRealProdDeploySteps =
    deployUbYaml.includes('docker.pkg.dev') &&
    deployUbYaml.includes('curriculum-registry') &&
    deployUbYaml.includes('unified-backend');
  const repo05Pass =
    missingCbFiles.length === 0 &&
    hasRealProdDeploySteps &&
    !forgedRepoPromotionIds.includes('REPO-05');
  checks.push({
    id: 'REPO-05',
    domain: 'REPOSITORY',
    title: 'Cloud Build production deployment pipelines & trigger contracts complete (zero placeholders)',
    status: repo05Pass ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    evidenceClassification: repo05Pass ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    blocking: true,
    owner: 'DevSecOps',
    evidence: [
      `Cloud Build pipeline & trigger files structurally present: ${requiredCloudBuildFiles.length - missingCbFiles.length}/${requiredCloudBuildFiles.length}`,
      `Production Cloud Build real deploy steps present: ${hasRealProdDeploySteps} (not yet executed in live Cloud Build)`
    ],
    remediation: repo05Pass
      ? null
      : `Restore missing Cloud Build definitions (${missingCbFiles.join(', ')}) and ensure non-placeholder deployment steps.`
  });

  // REPO-06: Cloud Build 21-key substitution binding & tamper protection
  const repo06Pass =
    ALLOWED_GOVERNED_SUBSTITUTION_KEYS.size === 21 && !forgedRepoPromotionIds.includes('REPO-06');
  checks.push({
    id: 'REPO-06',
    domain: 'REPOSITORY',
    title: 'Cloud Build 21-key substitution binding & pre-execution tamper protection',
    status: repo06Pass ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    evidenceClassification: repo06Pass ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    blocking: true,
    owner: 'Security Engineering',
    evidence: [
      `ALLOWED_GOVERNED_SUBSTITUTION_KEYS structurally bound: ${ALLOWED_GOVERNED_SUBSTITUTION_KEYS.size}/21 keys enforced in cloudBuildSubmissionAdapter.ts`
    ],
    remediation: repo06Pass
      ? null
      : 'Restore mandatory 21-key substitution validation in server/csiime/cloudBuildSubmissionAdapter.ts.'
  });

  // REPO-07: Cloud Run manifests & internal-ingress boundary preserved
  const ubManifest =
    readFileIfExists(path.join(workspaceRoot, 'deploy/cloud-run/unified-backend-service.yaml')) ?? '';
  const scmeManifest =
    readFileIfExists(path.join(workspaceRoot, 'deploy/cloud-run/curriculum-scme-service.yaml')) ?? '';
  const csManifest =
    readFileIfExists(path.join(workspaceRoot, 'deploy/cloud-run/curriculum-server-service.yaml')) ?? '';
  const cfManifest =
    readFileIfExists(path.join(workspaceRoot, 'deploy/cloud-run/curriculum-flow-service.yaml')) ?? '';
  const internalBoundaryPreserved =
    /run\.googleapis\.com\/ingress:\s*internal\b/.test(ubManifest) &&
    !/run\.googleapis\.com\/ingress:\s*all\b/.test(ubManifest) &&
    /run\.googleapis\.com\/ingress:\s*internal\b/.test(scmeManifest) &&
    !/run\.googleapis\.com\/ingress:\s*all\b/.test(scmeManifest) &&
    csManifest.length > 0 &&
    cfManifest.length > 0;
  const repo07Pass = internalBoundaryPreserved && !forgedRepoPromotionIds.includes('REPO-07');
  checks.push({
    id: 'REPO-07',
    domain: 'REPOSITORY',
    title: 'Cloud Run manifests & private internal-ingress boundary preserved',
    status: repo07Pass ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    evidenceClassification: repo07Pass ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    blocking: true,
    owner: 'Cloud Infrastructure',
    evidence: [
      'unified-backend-service.yaml and curriculum-scme-service.yaml declare run.googleapis.com/ingress: internal (STRUCTURALLY_VALIDATED; live GCP ingress verified separately in INFRA-13)',
      'curriculum-server-service.yaml and curriculum-flow-service.yaml present'
    ],
    remediation: repo07Pass
      ? null
      : 'Ensure unified-backend and curriculum-scme declare internal-only ingress and all 4 Cloud Run manifests exist.'
  });

  // REPO-08: SCME commissioning gate fails closed by default
  const scmeDefault = evaluateScmeCommissioningGate({ repoRoot: workspaceRoot, env: {} });
  const scmeDeployYaml =
    readFileIfExists(path.join(workspaceRoot, 'deploy/cloud-build/deploy-curriculum-scme.cloudbuild.yaml')) ??
    '';
  const scmeSafelyBlocked =
    scmeDefault.passed === false &&
    scmeDefault.status === 'NOT_COMMISSIONED_BLOCKED' &&
    scmeDeployYaml.includes("_SCME_COMMISSIONING_APPROVED: 'false'") &&
    scmeDeployYaml.includes("_EXECUTE_DEPLOY: 'false'");
  const repo08Pass = scmeSafelyBlocked && !forgedRepoPromotionIds.includes('REPO-08');
  checks.push({
    id: 'REPO-08',
    domain: 'REPOSITORY',
    title: 'SCME commissioning gate & Cloud Build deploy pipeline fail closed by default',
    status: repo08Pass ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    evidenceClassification: repo08Pass ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    blocking: true,
    owner: 'Security Architecture',
    evidence: [
      `evaluateScmeCommissioningGate default status: ${scmeDefault.status} (${scmeDefault.passedChecks}/${scmeDefault.totalChecks} static checks passed)`,
      `15-to-9 checklist mapping verified: ${scmeDefault.controlToGroupMapping.length} controls mapped to ${scmeDefault.groupedCriteriaSummary.length} documentation criteria`,
      "_SCME_COMMISSIONING_APPROVED='false' and _EXECUTE_DEPLOY='false' preserved"
    ],
    remediation: repo08Pass
      ? null
      : 'Ensure SCME commissioning gate fails closed by default and deploy-curriculum-scme.cloudbuild.yaml retains safe false defaults.'
  });

  // REPO-09: Machine-readable GCP API & production dependency inventories present and honest
  const apiInvRaw = readFileIfExists(
    path.join(workspaceRoot, 'docs/production-readiness/gcp-api-inventory.json')
  );
  const depInvRaw = readFileIfExists(
    path.join(workspaceRoot, 'docs/production-readiness/infrastructure-dependency-inventory.json')
  );
  let repo09Pass = false;
  const repo09Evidence: string[] = [];
  if (apiInvRaw && depInvRaw) {
    const apiInv = JSON.parse(apiInvRaw) as { apis?: unknown[]; liveVerificationNotice?: string };
    const depInv = JSON.parse(depInvRaw) as { resources?: unknown[] };
    const apiCount = Array.isArray(apiInv.apis) ? apiInv.apis.length : 0;
    const depCount = Array.isArray(depInv.resources) ? depInv.resources.length : 0;
    repo09Pass =
      apiCount >= 15 &&
      depCount >= 10 &&
      typeof apiInv.liveVerificationNotice === 'string' &&
      apiInv.liveVerificationNotice.length > 0 &&
      !forgedRepoPromotionIds.includes('REPO-09');
    repo09Evidence.push(
      `GCP APIs inventoried: ${apiCount} (honest liveVerificationNotice present)`,
      `Infrastructure resources inventoried: ${depCount}`
    );
  } else {
    repo09Evidence.push('Missing gcp-api-inventory.json or infrastructure-dependency-inventory.json');
  }
  checks.push({
    id: 'REPO-09',
    domain: 'REPOSITORY',
    title: 'Machine-readable GCP API & production dependency inventories complete and honest',
    status: repo09Pass ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    evidenceClassification: repo09Pass ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    blocking: true,
    owner: 'Platform Engineering',
    evidence: repo09Evidence,
    remediation: repo09Pass
      ? null
      : 'Maintain complete machine-readable API and dependency inventories without claiming unverified live enablement.'
  });

  // REPO-10: All 12 authoritative production-readiness deliverables complete
  const missingDeliverables = REQUIRED_DELIVERABLES.filter(
    (rel) => !fs.existsSync(path.join(workspaceRoot, rel))
  );
  const repo10Pass = missingDeliverables.length === 0 && !forgedRepoPromotionIds.includes('REPO-10');
  checks.push({
    id: 'REPO-10',
    domain: 'REPOSITORY',
    title: 'All 12 authoritative production-readiness runbooks, matrices & plans present',
    status: repo10Pass ? 'PASS_REPOSITORY_VERIFIED' : 'FAIL',
    evidenceClassification: repo10Pass ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
    blocking: true,
    owner: 'Release Engineering',
    evidence: [
      `Deliverables structurally present on disk: ${REQUIRED_DELIVERABLES.length - missingDeliverables.length}/${REQUIRED_DELIVERABLES.length}`
    ],
    remediation: repo10Pass
      ? null
      : `Create missing production-readiness deliverables: ${missingDeliverables.join(', ')}`
  });

  // ===========================================================================
  // 2. INFRASTRUCTURE, OPERATIONAL & GOVERNANCE LIVE GATES (30 GATES)
  // ===========================================================================
  for (const def of LIVE_GATE_DEFINITIONS) {
    checks.push(evaluateLiveGate(def, mergedLiveContext, sharedReplayGuard));
  }

  // ===========================================================================
  // SUMMARIZE & COMPUTE VERDICTS (FAIL-CLOSED)
  // ===========================================================================
  const summaryByDomain: Record<Lowercase<ReadinessGateDomain>, ReadinessDomainSummary> = {
    repository: summarizeDomain(checks, 'REPOSITORY'),
    infrastructure: summarizeDomain(checks, 'INFRASTRUCTURE'),
    operational: summarizeDomain(checks, 'OPERATIONAL'),
    governance: summarizeDomain(checks, 'GOVERNANCE')
  };

  const passedRepositoryVerified = checks.filter(
    (c) => c.status === 'PASS_REPOSITORY_VERIFIED'
  ).length;
  const passedLiveVerified = checks.filter((c) => c.status === 'PASS_LIVE_VERIFIED').length;
  const failed = checks.filter((c) => c.status === 'FAIL').length;
  const blockedLiveAuthorization = checks.filter(
    (c) => c.status === 'BLOCKED_LIVE_AUTHORIZATION'
  ).length;
  const blockedPrerequisite = checks.filter((c) => c.status === 'BLOCKED_PREREQUISITE').length;
  const blockedTooling = checks.filter((c) => c.status === 'BLOCKED_TOOLING').length;
  const blockedArchitectureDecision = checks.filter(
    (c) => c.status === 'BLOCKED_ARCHITECTURE_DECISION'
  ).length;
  const pending = checks.filter((c) => c.status === 'PENDING').length;

  const repositoryReady = summaryByDomain.repository.ready;
  const repositoryExecutionVerified = repositoryExecutionStatus === 'EXECUTION_VERIFIED';

  // Production readiness requires:
  //  - All 10 repository gates structurally validated
  //  - All required execution suites verified against the exact evaluated commit SHA
  //  - All 30 live infrastructure/operational/governance gates cryptographically PASS_LIVE_VERIFIED
  //  - Zero failed, blocked, or pending checks
  const productionReady =
    repositoryReady &&
    repositoryExecutionVerified &&
    summaryByDomain.infrastructure.ready &&
    summaryByDomain.operational.ready &&
    summaryByDomain.governance.ready &&
    failed === 0 &&
    pending === 0;

  const summaryByStatus: Record<ReadinessGateStatus, number> = {
    PASS_REPOSITORY_VERIFIED: passedRepositoryVerified,
    PASS_LIVE_VERIFIED: passedLiveVerified,
    FAIL: failed,
    BLOCKED_LIVE_AUTHORIZATION: blockedLiveAuthorization,
    BLOCKED_PREREQUISITE: blockedPrerequisite,
    BLOCKED_TOOLING: blockedTooling,
    BLOCKED_ARCHITECTURE_DECISION: blockedArchitectureDecision,
    PENDING: pending,
    NOT_APPLICABLE: checks.filter((c) => c.status === 'NOT_APPLICABLE').length
  };

  return {
    schemaVersion: '2026.12.23-evidence-integrity-v2',
    evaluatedAt: (mergedLiveContext?.now ?? options?.executionVerification?.now ?? new Date()).toISOString(),
    workspaceRoot,
    bypassPermitted: false,
    gcpTarget: {
      projectId: CANONICAL_GCP_PROJECT_ID,
      projectNumber: CANONICAL_GCP_PROJECT_NUMBER,
      primaryRegion: 'europe-west1'
    },
    repositoryReady,
    repositoryExecutionVerified,
    liveInfrastructureReady: summaryByDomain.infrastructure.ready,
    operationalReady: summaryByDomain.operational.ready,
    governanceLiveReady: summaryByDomain.governance.ready,
    productionReady,
    overallProductionVerdict: productionReady ? 'READY_FOR_PRODUCTION' : 'NOT_READY',
    repositoryVerdict: repositoryReady
      ? 'REPOSITORY_IMPLEMENTATION_COMPLETE'
      : 'REPOSITORY_DEFECTS_FOUND',
    summary: {
      totalGates: checks.length,
      passedRepositoryVerified,
      passedLiveVerified,
      failed,
      blockedLiveAuthorization,
      blockedPrerequisite,
      blockedTooling,
      blockedArchitectureDecision,
      pending
    },
    summaryByStatus,
    summaryByDomain,
    readinessTracks: {
      track1InitialInfrastructureAcceptance: {
        repositoryReady,
        blockedByStandaloneProvisioning: false,
        liveStatus:
          checks.find((c) => c.id === 'GOV-08')?.status ?? 'BLOCKED_LIVE_AUTHORIZATION',
        targetAcceptanceResource: 'gs://curriculum-stage4-acceptance-verify-797788066041',
        developerConnectLink:
          'projects/curious-subject-477114-e4/locations/europe-west1/connections/curriculumserver-github/gitRepositoryLinks/curriculumserver-repo'
      },
      track2StandaloneCustomerProvisioning: {
        repositoryReady: false,
        liveStatus:
          checks.find((c) => c.id === 'INFRA-06')?.status ?? 'BLOCKED_PREREQUISITE',
        missingComponents: [
          'curriculum-provisioning-agent',
          'curriculum-project-factory',
          'curriculum-infrastructure-deployer',
          'curriculum-domain-manager',
          'cloud-workflows-orchestrator'
        ]
      }
    },
    executionVerification: {
      evaluatedCommitSha,
      repository: expectedRepository,
      repositoryImplementationStatus: repositoryReady ? 'STRUCTURALLY_VALIDATED' : 'FAILED',
      repositoryExecutionStatus,
      requiredSuites: [...requiredSuites],
      verifiedSuites,
      unverifiedOrFailedSuites,
      suiteResults,
      promotionGuardNote:
        'DECLARED and STRUCTURALLY_VALIDATED repository checks NEVER auto-promote to EXECUTED, EXECUTION_VERIFIED, or LIVE_VERIFIED without commit-bound, cryptographically authenticated execution evidence.'
    },
    checks
  };
}
