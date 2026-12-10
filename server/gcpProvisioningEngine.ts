import {
  ProvisioningJobState,
  GCPResourceType,
  ProvisioningResourceRecord,
  ProvisioningJob
} from '../src/types/gcpProvisioning';
import type {
  CsIimeDiscoveredResource,
  CsIimeExecutionPlan,
  CsIimeExecutionRunRecord,
  CsIimeProviderId,
  CsIimeReconciliationReport,
  CsIimeResourceType
} from '../packages/shared-types/src/csiime';
import type { VerifiedTenantPrincipal } from './db/tenantContext';
import type { CsIimeExecutionEngine, ExecutePlanInput } from './csiime/executionEngine';
import type { CreateExecutionPlanInput } from './csiime/executionPlanner';
import type { DesiredResourceSpec } from './csiime/discoveryService';

export type {
  ProvisioningJobState,
  GCPResourceType,
  ProvisioningResourceRecord,
  ProvisioningJob
};

/**
 * Extended GCP Provisioning Orchestration Engine integrated with CS-IIME.
 *
 * Fail-closed guarantee:
 *  - When no CS-IIME execution engine is bound, all static legacy methods
 *    (`getJobs`, `getResources`, `executeProvisioningOrchestration`, `decommissionResource`)
 *    continue to fail closed with their authoritative unavailability errors.
 *  - When bound to a configured `CsIimeExecutionEngine`, real discovery, reconciliation,
 *    planning, authorized execution, verification, rollback, and PIAM-gated
 *    decommissioning are executed through CS-IIME without duplicating engines.
 */
export class GCPProvisioningOrchestrationEngine {
  private static boundEngine: CsIimeExecutionEngine | null = null;

  static configureExecutionEngine(engine: CsIimeExecutionEngine | null): void {
    this.boundEngine = engine;
  }

  static getExecutionEngine(): CsIimeExecutionEngine | null {
    return this.boundEngine;
  }

  private static requireBoundEngine(errorMessage: string): CsIimeExecutionEngine {
    if (!this.boundEngine) {
      throw new Error(errorMessage);
    }
    return this.boundEngine;
  }

  static getJobs(): ProvisioningJob[] {
    throw new Error('PROVISIONING_PERSISTENCE_UNAVAILABLE: Job inventory is not backed by a durable store.');
  }

  static getResources(): ProvisioningResourceRecord[] {
    throw new Error('PROVISIONING_PERSISTENCE_UNAVAILABLE: Resource inventory is not backed by a durable store.');
  }

  static async executeProvisioningOrchestration(
    _instanceId: string,
    _profileVersion: number,
    _adapters: GCPResourceType[],
    _customerId: string
  ): Promise<ProvisioningJob> {
    throw new Error('PROVISIONING_EXECUTION_UNAVAILABLE: No authenticated server-side Cloud Run Job or Workflows adapter is configured.');
  }

  static decommissionResource(_resourceId: string): never {
    throw new Error('DECOMMISSION_UNAVAILABLE: Durable resource inventory and independent PIAM authorization are not configured.');
  }

  // ---------------------------------------------------------------------------
  // CS-IIME Integrated Execution & Inventory Operations (Async, Authorized)
  // ---------------------------------------------------------------------------

  static async listExecutionRuns(
    filter?: { tenantId?: string | null; parentProvisioningRunId?: string | null },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionRunRecord[]> {
    const engine = this.requireBoundEngine(
      'PROVISIONING_PERSISTENCE_UNAVAILABLE: CS-IIME execution ledger is not configured.'
    );
    return engine.ledger.listExecutionRuns(filter, principal);
  }

  static async listVerifiedInventory(
    filter?: { projectId?: string; tenantId?: string | null; provider?: CsIimeProviderId; resourceType?: CsIimeResourceType },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeDiscoveredResource[]> {
    const engine = this.requireBoundEngine(
      'PROVISIONING_PERSISTENCE_UNAVAILABLE: CS-IIME resource inventory is not configured.'
    );
    return engine.ledger.listDiscoveredResources(filter, principal);
  }

  static async discoverResources(
    input: {
      projectId: string;
      region: string;
      tenantId?: string | null;
      targets: readonly {
        provider: CsIimeProviderId;
        resourceType: CsIimeResourceType;
        resourceIdentifier?: string;
      }[];
      requestedBy: string;
    },
    principal?: VerifiedTenantPrincipal
  ) {
    const engine = this.requireBoundEngine(
      'PROVISIONING_EXECUTION_UNAVAILABLE: CS-IIME discovery engine is not configured.'
    );
    return engine.discovery.discoverResources(input, principal);
  }

  static async reconcileResources(
    input: {
      projectId: string;
      tenantId: string | null;
      desiredResources: readonly DesiredResourceSpec[];
      requestedBy: string;
    },
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeReconciliationReport> {
    const engine = this.requireBoundEngine(
      'PROVISIONING_EXECUTION_UNAVAILABLE: CS-IIME reconciliation engine is not configured.'
    );
    return engine.discovery.reconcile(input, principal);
  }

  static async createExecutionPlan(
    input: CreateExecutionPlanInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionPlan> {
    const engine = this.requireBoundEngine(
      'PROVISIONING_EXECUTION_UNAVAILABLE: CS-IIME planner is not configured.'
    );
    return engine.planner.createPlan(input, principal);
  }

  static async executeAuthorizedPlan(
    input: ExecutePlanInput,
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionRunRecord> {
    const engine = this.requireBoundEngine(
      'PROVISIONING_EXECUTION_UNAVAILABLE: CS-IIME execution engine is not configured.'
    );
    return engine.executePlan(input, principal);
  }

  static async verifyExecution(
    executionId: string,
    requestedBy: string,
    region = 'europe-west1',
    principal?: VerifiedTenantPrincipal
  ) {
    const engine = this.requireBoundEngine(
      'PROVISIONING_EXECUTION_UNAVAILABLE: CS-IIME verification engine is not configured.'
    );
    return engine.verifyExecution(executionId, requestedBy, region, principal);
  }

  static async reconcileExecution(
    executionId: string,
    requestedBy: string,
    region = 'europe-west1',
    principal?: VerifiedTenantPrincipal
  ): Promise<CsIimeExecutionRunRecord> {
    const engine = this.requireBoundEngine(
      'PROVISIONING_EXECUTION_UNAVAILABLE: CS-IIME reconciliation engine is not configured.'
    );
    return engine.reconcileExecution(executionId, requestedBy, region, principal);
  }

  static async rollbackExecution(
    executionId: string,
    requestedBy: string,
    reason: string,
    region = 'europe-west1',
    principal?: VerifiedTenantPrincipal
  ) {
    const engine = this.requireBoundEngine(
      'DECOMMISSION_UNAVAILABLE: CS-IIME rollback engine is not configured.'
    );
    return engine.rollbackExecution(executionId, requestedBy, reason, region, principal);
  }
}
