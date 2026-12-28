/**
 * Standalone Cloud Run Job Entrypoint — Specialist #3: Domain Manager
 * Delegates strictly to `server/csiime/gcpDomainAdapters.ts`.
 */

import {
  SPECIALIST_JOB_CONTRACTS,
  validateSpecialistJobExecutionEnvelope,
  type SpecialistJobExecutionEnvelope
} from '../../../server/csiime/specialistJobContracts';

export function runDomainManagerJobContract(envelope: SpecialistJobExecutionEnvelope) {
  if (envelope.jobKind !== 'domain-manager') {
    throw new Error(`Domain Manager entrypoint rejected mismatched jobKind '${envelope.jobKind}'.`);
  }
  const validated = validateSpecialistJobExecutionEnvelope(envelope);
  return {
    status: envelope.liveMutationEnabled ? 'ready_for_approved_execution' : 'validated_dry_run',
    jobKind: 'domain-manager' as const,
    executionId: envelope.executionId,
    engineModule: validated.contract.engineModule,
    serviceAccount: validated.contract.serviceAccount
  };
}

if (process.argv[1]?.endsWith('domain-manager/index.ts') || process.argv[1]?.endsWith('domain-manager.cjs')) {
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'specialist_job_standby',
      contract: SPECIALIST_JOB_CONTRACTS['domain-manager']
    })
  );
}
