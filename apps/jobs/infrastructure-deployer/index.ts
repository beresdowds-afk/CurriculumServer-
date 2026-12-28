/**
 * Standalone Cloud Run Job Entrypoint — Specialist #2: Infrastructure Deployer
 * Delegates strictly to `server/csiime/gcpInfrastructureExecutionService.ts`.
 */

import {
  SPECIALIST_JOB_CONTRACTS,
  validateSpecialistJobExecutionEnvelope,
  type SpecialistJobExecutionEnvelope
} from '../../../server/csiime/specialistJobContracts';

export function runInfrastructureDeployerJobContract(envelope: SpecialistJobExecutionEnvelope) {
  if (envelope.jobKind !== 'infrastructure-deployer') {
    throw new Error(`Infrastructure Deployer entrypoint rejected mismatched jobKind '${envelope.jobKind}'.`);
  }
  const validated = validateSpecialistJobExecutionEnvelope(envelope);
  return {
    status: envelope.liveMutationEnabled ? 'ready_for_approved_execution' : 'validated_dry_run',
    jobKind: 'infrastructure-deployer' as const,
    executionId: envelope.executionId,
    engineModule: validated.contract.engineModule,
    serviceAccount: validated.contract.serviceAccount
  };
}

if (process.argv[1]?.endsWith('infrastructure-deployer/index.ts') || process.argv[1]?.endsWith('infrastructure-deployer.cjs')) {
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'specialist_job_standby',
      contract: SPECIALIST_JOB_CONTRACTS['infrastructure-deployer']
    })
  );
}
