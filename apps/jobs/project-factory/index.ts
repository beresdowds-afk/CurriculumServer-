/**
 * Standalone Cloud Run Job Entrypoint — Specialist #1: Project Factory
 * Delegates strictly to `server/csiime/projectProvisioningWorkflow.ts` after verifying
 * specialist identity, separation of duties, and server-verified approval gates.
 */

import {
  SPECIALIST_JOB_CONTRACTS,
  validateSpecialistJobExecutionEnvelope,
  type SpecialistJobExecutionEnvelope
} from '../../../server/csiime/specialistJobContracts';

export function runProjectFactoryJobContract(envelope: SpecialistJobExecutionEnvelope) {
  if (envelope.jobKind !== 'project-factory') {
    throw new Error(`Project Factory entrypoint rejected mismatched jobKind '${envelope.jobKind}'.`);
  }
  const validated = validateSpecialistJobExecutionEnvelope(envelope);
  return {
    status: envelope.liveMutationEnabled ? 'ready_for_approved_execution' : 'validated_dry_run',
    jobKind: 'project-factory' as const,
    executionId: envelope.executionId,
    engineModule: validated.contract.engineModule,
    serviceAccount: validated.contract.serviceAccount
  };
}

if (process.argv[1]?.endsWith('project-factory/index.ts') || process.argv[1]?.endsWith('project-factory.cjs')) {
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'specialist_job_standby',
      contract: SPECIALIST_JOB_CONTRACTS['project-factory']
    })
  );
}
