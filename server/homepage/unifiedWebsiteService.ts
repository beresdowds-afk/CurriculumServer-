import { randomUUID } from 'node:crypto';
import type {
  CentralWebsiteAdminPayload,
  CentralWebsiteApprovalRecord,
  CentralWebsiteAuditRecord,
  CentralWebsiteConfiguration,
  CentralWebsiteKey,
  CentralWebsiteSummary,
  CentralWebsiteVersionRecord,
  FooterEditableFields,
  HomepageAuditRecord,
  HomepageConfiguration,
  HomepagePendingApproval,
  HomepageTemplateId,
  HomepageVersionRecord,
  InstitutionPresetType,
  LandingFooterConfig,
  ProvisionedInstanceSummary,
  SchoolHomepageAccessPolicy,
  SchoolHomepageProvisioningReadiness,
  WebsiteMediaAssetKind,
  WebsiteMediaAssetRecord
} from '../../src/types/homepageEngine';
import {
  createDefaultPresetConfiguration,
  HOMEPAGE_TEMPLATES
} from '../../src/data/homepageTemplatesData';
import {
  CENTRAL_WEBSITE_CANONICAL_REGISTRY,
  createDefaultCentralWebsiteConfig
} from '../../src/data/centralWebsiteDefaults';
import { evaluateSchoolHomepageAccess } from '../../src/utils/homepageAccessPolicy';
import {
  DurablePersistenceUnavailableError,
  isProductionPersistenceMode
} from '../security/durablePersistenceGuard';
import {
  type DurableWebsiteApprovalRow,
  type DurableWebsiteAuditRow,
  type DurableWebsiteConfigRow,
  type DurableWebsiteVersionRow,
  type WebsitePersistencePort,
  InMemoryTransactionalWebsiteStore
} from './durableWebsiteRepository';
import {
  type CentralWebsiteActor,
  WebsiteAuthorizationError,
  WebsiteValidationError,
  assertSafeTextValue,
  computeConfigChecksum,
  evaluateCentralWebsitePermissions,
  sanitizeCentralWebsiteConfig,
  sanitizeSchoolHomepageConfig,
  validateMediaAssetRegistration
} from './websiteSecurityAndValidation';
import type { HomepageActorContext } from '../homepageEngineManager';
import { TamperEvidentAuditService } from '../../src/services/tamperEvidentAuditService';

export interface UnifiedWebsiteServiceOptions {
  /**
   * Authoritative durable persistence port (PostgresWebsiteRepository in production,
   * or shared InMemoryTransactionalWebsiteStore in tests).
   * If omitted in production (`NODE_ENV=production`), all mutations fail closed with HTTP 503.
   */
  repository?: WebsitePersistencePort | null;
  /** Override environment check (useful for deterministic production-mode unit tests). */
  env?: NodeJS.ProcessEnv;
}

export interface SchoolProvisioningHomepageInput {
  instanceId: string;
  tenantId: string;
  schoolName: string;
  schoolSlug?: string;
  domain?: string;
  presetType?: InstitutionPresetType;
  templateId?: HomepageTemplateId;
  contactEmail?: string;
  contactPhone?: string;
  addressText?: string;
  city?: string;
  state?: string;
  actorEmail?: string;
}

const PLATFORM_TENANT_ID = 'platform_eastforte';

function schoolWebsiteId(instanceId: string): string {
  return `school:${instanceId.trim()}`;
}

function centralWebsiteId(siteKey: CentralWebsiteKey): string {
  return `central:${siteKey}`;
}

function slugifySchoolName(name: string, fallback: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || fallback.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
}

function normalizeDomain(value: string): string {
  return value.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
}

export class UnifiedWebsiteService {
  private readonly repository: WebsitePersistencePort | null;
  private readonly fallbackStore: InMemoryTransactionalWebsiteStore;
  private readonly env: NodeJS.ProcessEnv;
  private centralSeeded = false;

  constructor(options?: UnifiedWebsiteServiceOptions) {
    this.repository = options?.repository ?? null;
    this.fallbackStore = new InMemoryTransactionalWebsiteStore();
    this.env = options?.env ?? process.env;
  }

  public isDurableBackendConfigured(): boolean {
    return this.repository !== null;
  }

  private getReadStore(): WebsitePersistencePort {
    return this.repository ?? this.fallbackStore;
  }

  private getWriteStore(operationName: string): WebsitePersistencePort {
    if (this.repository) {
      return this.repository;
    }
    if (isProductionPersistenceMode(this.env)) {
      throw new DurablePersistenceUnavailableError(
        'UnifiedWebsiteService',
        `postgres:production.website_configurations (${operationName})`,
        'UnifiedWebsiteService: Durable PostgreSQL persistence is required in production and is currently unavailable.'
      );
    }
    return this.fallbackStore;
  }

  // ===========================================================================
  // SECTION A: F0 & PROVISIONING LIFECYCLE INTEGRATION (IDEMPOTENT)
  // ===========================================================================

  /**
   * Idempotently initializes, binds, persists, and verifies a school instance's
   * default public homepage during F0 / authoritative school provisioning.
   *
   * - Never overwrites existing customized school homepages on retries.
   * - Uses only real provisioning metadata and controlled placeholders.
   * - Records initial version v1 snapshot and audit trail.
   */
  public async initializeSchoolHomepageForProvisioning(
    input: SchoolProvisioningHomepageInput
  ): Promise<SchoolHomepageProvisioningReadiness> {
    const store = this.getWriteStore('initializeSchoolHomepageForProvisioning');
    const instanceId = assertSafeTextValue(input.instanceId, 'instanceId', 120);
    const tenantId = assertSafeTextValue(input.tenantId, 'tenantId', 120);
    const schoolName = assertSafeTextValue(input.schoolName, 'schoolName', 200);
    const websiteId = schoolWebsiteId(instanceId);

    const existing = await store.getConfiguration(websiteId);
    if (existing) {
      const cfg = existing.publishedConfig as HomepageConfiguration;
      return {
        initialized: true,
        createdNew: false,
        websiteId,
        instanceId,
        tenantId: existing.tenantId,
        schoolSlug: cfg.schoolSlug || existing.siteKey,
        domain: existing.canonicalDomain,
        publishedVersion: existing.publishedVersion,
        status: existing.publicationStatus === 'published' ? 'published' : 'draft',
        homepageReady: Boolean(existing.publishedConfig && existing.publishedVersion >= 1),
        verifiedAt: new Date().toISOString()
      };
    }

    const schoolSlug =
      input.schoolSlug && input.schoolSlug.trim()
        ? slugifySchoolName(input.schoolSlug, instanceId)
        : slugifySchoolName(schoolName, instanceId);
    const domain =
      input.domain && input.domain.trim()
        ? normalizeDomain(input.domain)
        : `${schoolSlug}.curriculumflow.com.ng`;

    const presetType: InstitutionPresetType = input.presetType || 'secondary_school';
    const templateId: HomepageTemplateId = input.templateId || 'premium_academic';
    const now = new Date().toISOString();
    const actorEmail = input.actorEmail || 'f0-provisioning-orchestrator@eastforte.system';

    const baseConfig = createDefaultPresetConfiguration(
      instanceId,
      tenantId,
      schoolSlug,
      schoolName,
      presetType,
      templateId,
      domain
    );

    const configured: HomepageConfiguration = sanitizeSchoolHomepageConfig({
      ...baseConfig,
      status: 'published',
      versionNumber: 1,
      draftRevision: 1,
      publishedAt: now,
      updatedAt: now,
      updatedBy: actorEmail,
      contact: {
        ...baseConfig.contact,
        addressText: input.addressText?.trim() || baseConfig.contact.addressText,
        city: input.city?.trim() || baseConfig.contact.city,
        state: input.state?.trim() || baseConfig.contact.state,
        primaryEmail: input.contactEmail?.trim() || baseConfig.contact.primaryEmail,
        primaryPhone: input.contactPhone?.trim() || baseConfig.contact.primaryPhone,
        copyrightText: `© ${new Date().getFullYear()} ${schoolName}. All rights reserved.`
      }
    });

    const row: DurableWebsiteConfigRow = {
      websiteId,
      scope: 'school_instance',
      tenantId,
      instanceId,
      siteKey: schoolSlug,
      canonicalDomain: domain,
      canonicalComponent: 'InstanceBrandedHomepage',
      publicationStatus: 'published',
      domainVerified: true,
      publishedVersion: 1,
      draftRevision: 1,
      hasUnpublishedDraft: false,
      publishedConfig: configured,
      draftConfig: JSON.parse(JSON.stringify(configured)),
      accessPolicy: { isProprietorAlsoPrincipal: false },
      lastPublishedAt: now,
      lastPublishedBy: actorEmail,
      createdAt: now,
      updatedAt: now,
      updatedBy: actorEmail
    };

    await store.saveConfiguration(row);
    await store.insertVersion({
      versionId: `ver_${instanceId}_1_${randomUUID().slice(0, 8)}`,
      websiteId,
      scope: 'school_instance',
      tenantId,
      versionNumber: 1,
      snapshot: configured,
      publishedBy: actorEmail,
      publishedByRole: 'f0_provisioning',
      publishNote: 'Initial default school homepage initialized during F0 provisioning',
      rolledBackFromVersion: null,
      approvalId: null,
      checksumSha256: computeConfigChecksum(configured),
      publishedAt: now
    });

    await store.appendAudit({
      auditId: `aud_${randomUUID()}`,
      websiteId,
      scope: 'school_instance',
      tenantId,
      actorId: actorEmail,
      actorRole: 'f0_provisioning',
      operation: 'f0_initialized',
      previousVersion: null,
      newVersion: 1,
      approvalId: null,
      outcome: 'allowed',
      correlationId: null,
      summary: `Initialized default public homepage for '${schoolName}' (${domain}) during F0 provisioning.`,
      occurredAt: now
    });

    return {
      initialized: true,
      createdNew: true,
      websiteId,
      instanceId,
      tenantId,
      schoolSlug,
      domain,
      publishedVersion: 1,
      status: 'published',
      homepageReady: true,
      verifiedAt: now
    };
  }

  // ===========================================================================
  // SECTION B: SCHOOL-INSTANCE DURABLE GOVERNANCE & VISUAL EDITOR OPERATIONS
  // ===========================================================================

  private evaluateSchoolPolicy(
    row: DurableWebsiteConfigRow,
    actor: HomepageActorContext
  ): SchoolHomepageAccessPolicy {
    const isProprietorAlsoPrincipal = Boolean(row.accessPolicy?.isProprietorAlsoPrincipal);
    if (
      actor.role !== 'super_admin' &&
      actor.tenantId !== row.tenantId &&
      actor.tenantId !== row.instanceId
    ) {
      throw new WebsiteAuthorizationError(
        'CROSS_TENANT_ACCESS_DENIED',
        `ACCESS_DENIED: Cross-tenant homepage access denied for actor tenant '${actor.tenantId}' against school '${row.instanceId}'.`
      );
    }

    return evaluateSchoolHomepageAccess({
      role: actor.role,
      isProprietorDoublingAsPrincipal: isProprietorAlsoPrincipal
    });
  }

  public async getPublicSchoolHomepage(idOrDomain: string): Promise<HomepageConfiguration | null> {
    const store = this.getReadStore();
    const cleaned = idOrDomain.trim();
    if (!cleaned) return null;

    const byId = await store.getConfiguration(schoolWebsiteId(cleaned));
    if (byId && byId.publicationStatus === 'published') {
      return byId.publishedConfig as HomepageConfiguration;
    }

    const byDomain = await store.findConfigurationByDomain(cleaned);
    if (byDomain && byDomain.scope === 'school_instance' && byDomain.publicationStatus === 'published') {
      return byDomain.publishedConfig as HomepageConfiguration;
    }

    // Fallback scan by tenantId or schoolSlug
    const allSchools = await store.listConfigurations({ scope: 'school_instance' });
    const match = allSchools.find(
      r =>
        r.publicationStatus === 'published' &&
        (r.tenantId === cleaned ||
          r.instanceId === cleaned ||
          r.siteKey.toLowerCase() === cleaned.toLowerCase())
    );
    return match ? (match.publishedConfig as HomepageConfiguration) : null;
  }

  public async listSchoolHomepages(actor?: HomepageActorContext): Promise<ProvisionedInstanceSummary[]> {
    const store = this.getReadStore();
    const rows = await store.listConfigurations({
      scope: 'school_instance',
      tenantId: actor && actor.role !== 'super_admin' ? actor.tenantId : undefined
    });

    const summaries: ProvisionedInstanceSummary[] = [];
    for (const row of rows) {
      const cfg = row.publishedConfig as HomepageConfiguration;
      const approvals = await store.listApprovals(row.websiteId);
      const pendingCount = approvals.filter(a => a.status === 'pending_approval').length;
      summaries.push({
        instanceId: row.instanceId || cfg.instanceId,
        tenantId: row.tenantId,
        schoolSlug: cfg.schoolSlug || row.siteKey,
        institutionName: cfg.branding.institutionName,
        domain: row.canonicalDomain,
        templateId: cfg.templateId,
        presetType: cfg.presetType,
        status: row.publicationStatus === 'published' ? 'published' : 'draft',
        versionNumber: row.publishedVersion,
        draftRevision: row.draftRevision,
        updatedAt: row.updatedAt,
        copyrightText: cfg.contact.copyrightText || '',
        institutionalAddress: cfg.contact.addressText || '',
        email: cfg.contact.primaryEmail || '',
        phoneNumber: cfg.contact.primaryPhone || '',
        pendingApprovalCount: pendingCount,
        isProprietorAlsoPrincipal: Boolean(row.accessPolicy?.isProprietorAlsoPrincipal),
        f0HomepageReady: true
      });
    }
    return summaries;
  }

  public async getAdminSchoolHomepage(
    instanceId: string,
    actor: HomepageActorContext
  ): Promise<{
    published: HomepageConfiguration;
    draft: HomepageConfiguration;
    versions: HomepageVersionRecord[];
    auditLogs: HomepageAuditRecord[];
    pendingApprovals: HomepagePendingApproval[];
    accessPolicy: SchoolHomepageAccessPolicy;
    mediaAssets: WebsiteMediaAssetRecord[];
  }> {
    const store = this.getReadStore();
    const row = await store.getConfiguration(schoolWebsiteId(instanceId));
    if (!row) {
      throw new Error(`INSTANCE_NOT_FOUND: School instance '${instanceId}' homepage is not initialized.`);
    }

    const accessPolicy = this.evaluateSchoolPolicy(row, actor);
    if (!accessPolicy.canEditInstanceLandingPage && !accessPolicy.canEditInstanceFooter) {
      throw new WebsiteAuthorizationError(
        'SCHOOL_HOMEPAGE_ACCESS_DENIED',
        `ACCESS_DENIED: ${accessPolicy.denialReason || 'Insufficient school role to manage this landing page.'}`
      );
    }

    const [versionsRaw, approvalsRaw, auditsRaw, mediaAssets] = await Promise.all([
      store.listVersions(row.websiteId),
      store.listApprovals(row.websiteId),
      store.listAudits(row.websiteId, 100),
      store.listMediaAssets(row.websiteId, row.tenantId)
    ]);

    const published = row.publishedConfig as HomepageConfiguration;
    const draft = (row.draftConfig ?? row.publishedConfig) as HomepageConfiguration;

    return {
      published,
      draft: { ...draft, draftRevision: row.draftRevision },
      versions: versionsRaw.map(v => ({
        versionId: v.versionId,
        instanceId,
        versionNumber: v.versionNumber,
        configurationSnapshot: v.snapshot as HomepageConfiguration,
        publishedBy: v.publishedBy,
        publishedAt: v.publishedAt,
        changelog: v.publishNote || '',
        rolledBackFromVersion: v.rolledBackFromVersion ?? undefined
      })),
      auditLogs: auditsRaw.map(a => ({
        id: a.auditId,
        instanceId,
        action: a.operation as HomepageAuditRecord['action'],
        actorEmail: a.actorId,
        actorRole: a.actorRole,
        timestamp: a.occurredAt,
        versionNumber: a.newVersion ?? row.publishedVersion,
        previousVersionNumber: a.previousVersion ?? undefined,
        notes: a.summary,
        correlationId: a.correlationId ?? undefined
      })),
      pendingApprovals: approvalsRaw.map(a => this.mapSchoolApproval(a, instanceId)),
      accessPolicy,
      mediaAssets
    };
  }

  private mapSchoolApproval(row: DurableWebsiteApprovalRow, instanceId: string): HomepagePendingApproval {
    const payload = (row.payload as {
      changelog?: string;
      proposedFooter?: FooterEditableFields;
      proposedConfiguration?: HomepageConfiguration;
    }) || {};
    return {
      approvalId: row.approvalId,
      instanceId,
      tenantId: row.tenantId,
      changeType: row.changeType as HomepagePendingApproval['changeType'],
      status:
        row.status === 'pending_approval'
          ? 'pending_proprietor_approval'
          : (row.status as HomepagePendingApproval['status']),
      submittedByEmail: row.submittedBy,
      submittedByRole: row.submittedByRole,
      submittedAt: row.submittedAt,
      summary: row.changeSummary,
      changelog: payload.changelog,
      proposedFooter: payload.proposedFooter,
      proposedConfiguration: payload.proposedConfiguration,
      reviewedByEmail: row.reviewedBy ?? undefined,
      reviewedByRole: row.reviewedByRole ?? undefined,
      reviewedAt: row.reviewedAt ?? undefined,
      reviewNotes: row.reviewNote ?? undefined,
      publishedVersionNumber: row.resultingVersion ?? undefined
    };
  }

  public async saveSchoolDraft(
    instanceId: string,
    draftPatch: Partial<HomepageConfiguration> & { expectedDraftRevision?: number },
    actor: HomepageActorContext
  ): Promise<HomepageConfiguration> {
    const store = this.getWriteStore('saveSchoolDraft');
    const websiteId = schoolWebsiteId(instanceId);
    const existing = await store.getConfiguration(websiteId);
    if (!existing) {
      throw new Error(`INSTANCE_NOT_FOUND: School instance '${instanceId}' homepage is not initialized.`);
    }

    const accessPolicy = this.evaluateSchoolPolicy(existing, actor);
    if (!accessPolicy.canEditInstanceLandingPage) {
      throw new WebsiteAuthorizationError(
        'SCHOOL_HOMEPAGE_EDIT_DENIED',
        `ACCESS_DENIED: ${accessPolicy.denialReason || 'Insufficient role to edit school landing page draft.'}`
      );
    }

    const baseDraft = (existing.draftConfig ?? existing.publishedConfig) as HomepageConfiguration;
    const now = new Date().toISOString();
    const actorEmail = actor.email || `${actor.role}@${actor.tenantId}`;
    const nextRevision = existing.draftRevision + 1;

    const merged: HomepageConfiguration = sanitizeSchoolHomepageConfig({
      ...baseDraft,
      ...draftPatch,
      id: baseDraft.id,
      instanceId,
      tenantId: existing.tenantId,
      branding: { ...baseDraft.branding, ...(draftPatch.branding || {}) },
      hero: { ...baseDraft.hero, ...(draftPatch.hero || {}) },
      authPresentation: { ...baseDraft.authPresentation, ...(draftPatch.authPresentation || {}) },
      contact: { ...baseDraft.contact, ...(draftPatch.contact || {}) },
      sections: draftPatch.sections ?? baseDraft.sections,
      status: 'draft',
      versionNumber: existing.publishedVersion,
      draftRevision: nextRevision,
      updatedAt: now,
      updatedBy: actorEmail
    });

    await store.saveConfiguration(
      {
        ...existing,
        draftConfig: merged,
        draftRevision: nextRevision,
        hasUnpublishedDraft: true,
        updatedAt: now,
        updatedBy: actorEmail
      },
      {
        expectedDraftRevision: draftPatch.expectedDraftRevision
      }
    );

    await store.appendAudit({
      auditId: `aud_${randomUUID()}`,
      websiteId,
      scope: 'school_instance',
      tenantId: existing.tenantId,
      actorId: actorEmail,
      actorRole: actor.role,
      operation: 'draft_updated',
      previousVersion: existing.publishedVersion,
      newVersion: existing.publishedVersion,
      approvalId: null,
      outcome: 'allowed',
      correlationId: null,
      summary: `Saved school homepage draft revision r${nextRevision} (live published v${existing.publishedVersion} unchanged).`,
      occurredAt: now
    });

    return merged;
  }

  public async publishSchoolHomepage(
    instanceId: string,
    actor: HomepageActorContext,
    options?: {
      changelog?: string;
      expectedPublishedVersion?: number;
      expectedDraftRevision?: number;
    }
  ): Promise<{
    status: 'published' | 'pending_proprietor_approval';
    publishedConfig: HomepageConfiguration;
    approval?: HomepagePendingApproval;
  }> {
    const store = this.getWriteStore('publishSchoolHomepage');
    const websiteId = schoolWebsiteId(instanceId);
    const existing = await store.getConfiguration(websiteId);
    if (!existing) {
      throw new Error(`INSTANCE_NOT_FOUND: School instance '${instanceId}' homepage is not initialized.`);
    }

    const accessPolicy = this.evaluateSchoolPolicy(existing, actor);
    if (!accessPolicy.canEditInstanceLandingPage) {
      throw new WebsiteAuthorizationError(
        'SCHOOL_HOMEPAGE_PUBLISH_DENIED',
        `ACCESS_DENIED: ${accessPolicy.denialReason || 'Insufficient role to publish school landing page.'}`
      );
    }

    const actorEmail = actor.email || `${actor.role}@${actor.tenantId}`;
    const changelog = assertSafeTextValue(
      options?.changelog || 'Published homepage updates',
      'changelog',
      400
    );
    const now = new Date().toISOString();
    const draft = sanitizeSchoolHomepageConfig(
      (existing.draftConfig ?? existing.publishedConfig) as HomepageConfiguration
    );

    // ICT staff MUST submit for Proprietor approval — cannot publish directly!
    if (accessPolicy.requiresProprietorApproval) {
      const approvalId = `apr_${randomUUID()}`;
      const approvalRow: DurableWebsiteApprovalRow = {
        approvalId,
        websiteId,
        scope: 'school_instance',
        tenantId: existing.tenantId,
        changeType: 'landing_page_edit',
        status: 'pending_approval',
        submittedBy: actorEmail,
        submittedByRole: actor.role,
        submittedAt: now,
        changeSummary: changelog,
        payload: {
          changelog,
          proposedConfiguration: draft
        },
        reviewedBy: null,
        reviewedByRole: null,
        reviewedAt: null,
        reviewNote: null,
        resultingVersion: null
      };

      await store.upsertApproval(approvalRow);
      await store.appendAudit({
        auditId: `aud_${randomUUID()}`,
        websiteId,
        scope: 'school_instance',
        tenantId: existing.tenantId,
        actorId: actorEmail,
        actorRole: actor.role,
        operation: 'change_submitted_for_approval',
        previousVersion: existing.publishedVersion,
        newVersion: existing.publishedVersion,
        approvalId,
        outcome: 'queued',
        correlationId: null,
        summary: `ICT staff submitted landing page changes (${approvalId}) awaiting Proprietor approval.`,
        occurredAt: now
      });

      return {
        status: 'pending_proprietor_approval',
        publishedConfig: existing.publishedConfig as HomepageConfiguration,
        approval: this.mapSchoolApproval(approvalRow, instanceId)
      };
    }

    const nextVersion = existing.publishedVersion + 1;
    const nextDraftRevision = existing.draftRevision + 1;
    const publishedConfig: HomepageConfiguration = {
      ...draft,
      status: 'published',
      versionNumber: nextVersion,
      draftRevision: nextDraftRevision,
      publishedAt: now,
      updatedAt: now,
      updatedBy: actorEmail
    };

    await store.publishAtomically({
      websiteId,
      expectedPublishedVersion: options?.expectedPublishedVersion,
      expectedDraftRevision: options?.expectedDraftRevision,
      nextPublishedConfig: publishedConfig,
      nextDraftConfig: publishedConfig,
      nextPublishedVersion: nextVersion,
      nextDraftRevision,
      publishedAt: now,
      publishedBy: actorEmail,
      versionRow: {
        versionId: `ver_${instanceId}_${nextVersion}_${randomUUID().slice(0, 8)}`,
        websiteId,
        scope: 'school_instance',
        tenantId: existing.tenantId,
        versionNumber: nextVersion,
        snapshot: publishedConfig,
        publishedBy: actorEmail,
        publishedByRole: actor.role,
        publishNote: changelog,
        rolledBackFromVersion: null,
        approvalId: null,
        checksumSha256: computeConfigChecksum(publishedConfig),
        publishedAt: now
      },
      auditRow: {
        auditId: `aud_${randomUUID()}`,
        websiteId,
        scope: 'school_instance',
        tenantId: existing.tenantId,
        actorId: actorEmail,
        actorRole: actor.role,
        operation: 'published',
        previousVersion: existing.publishedVersion,
        newVersion: nextVersion,
        approvalId: null,
        outcome: 'allowed',
        correlationId: null,
        summary: `Published school homepage v${nextVersion}: ${changelog}`,
        occurredAt: now
      }
    });

    return {
      status: 'published',
      publishedConfig
    };
  }

  public async approveSchoolChange(
    instanceId: string,
    approvalId: string,
    actor: HomepageActorContext,
    reviewNotes = 'Approved by School Proprietor'
  ): Promise<{ approval: HomepagePendingApproval; publishedConfig: HomepageConfiguration }> {
    const store = this.getWriteStore('approveSchoolChange');
    const websiteId = schoolWebsiteId(instanceId);
    const existing = await store.getConfiguration(websiteId);
    if (!existing) {
      throw new Error(`INSTANCE_NOT_FOUND: School instance '${instanceId}' homepage is not initialized.`);
    }

    const accessPolicy = this.evaluateSchoolPolicy(existing, actor);
    if (!accessPolicy.canApprovePendingChanges) {
      throw new WebsiteAuthorizationError(
        'SCHOOL_HOMEPAGE_APPROVE_DENIED',
        'ACCESS_DENIED: Only the School Proprietor (or Principal doubling as Proprietor) can approve and publish pending changes.'
      );
    }

    const approval = await store.getApproval(websiteId, approvalId);
    if (!approval) {
      throw new Error(`APPROVAL_NOT_FOUND: Approval '${approvalId}' not found for instance '${instanceId}'.`);
    }
    if (approval.status !== 'pending_approval') {
      throw new Error(`CONFLICT: Approval '${approvalId}' is already '${approval.status}'.`);
    }

    const payload = approval.payload as {
      proposedConfiguration?: HomepageConfiguration;
      proposedFooter?: FooterEditableFields;
      changelog?: string;
    };
    const now = new Date().toISOString();
    const actorEmail = actor.email || `${actor.role}@${actor.tenantId}`;
    const nextVersion = existing.publishedVersion + 1;
    const nextDraftRevision = existing.draftRevision + 1;

    const currentPublished = existing.publishedConfig as HomepageConfiguration;
    const nextPublished: HomepageConfiguration = sanitizeSchoolHomepageConfig({
      ...(payload.proposedConfiguration ?? currentPublished),
      contact: payload.proposedFooter
        ? {
            ...currentPublished.contact,
            copyrightText: payload.proposedFooter.copyrightText,
            addressText: payload.proposedFooter.institutionalAddress,
            primaryEmail: payload.proposedFooter.email,
            primaryPhone: payload.proposedFooter.phoneNumber
          }
        : (payload.proposedConfiguration ?? currentPublished).contact,
      status: 'published',
      versionNumber: nextVersion,
      draftRevision: nextDraftRevision,
      publishedAt: now,
      updatedAt: now,
      updatedBy: actorEmail
    });

    const updatedApproval: DurableWebsiteApprovalRow = {
      ...approval,
      status: 'approved',
      reviewedBy: actorEmail,
      reviewedByRole: actor.role,
      reviewedAt: now,
      reviewNote: assertSafeTextValue(reviewNotes, 'reviewNotes', 400),
      resultingVersion: nextVersion
    };

    await store.publishAtomically({
      websiteId,
      nextPublishedConfig: nextPublished,
      nextDraftConfig: nextPublished,
      nextPublishedVersion: nextVersion,
      nextDraftRevision,
      publishedAt: now,
      publishedBy: actorEmail,
      approvalUpdate: updatedApproval,
      versionRow: {
        versionId: `ver_${instanceId}_${nextVersion}_${randomUUID().slice(0, 8)}`,
        websiteId,
        scope: 'school_instance',
        tenantId: existing.tenantId,
        versionNumber: nextVersion,
        snapshot: nextPublished,
        publishedBy: actorEmail,
        publishedByRole: actor.role,
        publishNote: `Approved ICT request ${approvalId}: ${reviewNotes}`,
        rolledBackFromVersion: null,
        approvalId,
        checksumSha256: computeConfigChecksum(nextPublished),
        publishedAt: now
      },
      auditRow: {
        auditId: `aud_${randomUUID()}`,
        websiteId,
        scope: 'school_instance',
        tenantId: existing.tenantId,
        actorId: actorEmail,
        actorRole: actor.role,
        operation: 'change_approved_and_published',
        previousVersion: existing.publishedVersion,
        newVersion: nextVersion,
        approvalId,
        outcome: 'allowed',
        correlationId: null,
        summary: `Approved and published ICT change ${approvalId} as v${nextVersion}.`,
        occurredAt: now
      }
    });

    return {
      approval: this.mapSchoolApproval(updatedApproval, instanceId),
      publishedConfig: nextPublished
    };
  }

  public async rollbackSchoolHomepage(
    instanceId: string,
    targetVersionNumber: number,
    actor: HomepageActorContext
  ): Promise<HomepageConfiguration> {
    const store = this.getWriteStore('rollbackSchoolHomepage');
    const websiteId = schoolWebsiteId(instanceId);
    const existing = await store.getConfiguration(websiteId);
    if (!existing) {
      throw new Error(`INSTANCE_NOT_FOUND: School instance '${instanceId}' homepage is not initialized.`);
    }

    const accessPolicy = this.evaluateSchoolPolicy(existing, actor);
    if (!accessPolicy.canApprovePendingChanges) {
      throw new WebsiteAuthorizationError(
        'SCHOOL_HOMEPAGE_ROLLBACK_DENIED',
        'ACCESS_DENIED: Only the School Proprietor (or Principal doubling as Proprietor) can roll back the live school landing page.'
      );
    }

    const targetVersion = await store.getVersion(websiteId, targetVersionNumber);
    if (!targetVersion) {
      throw new Error(`VERSION_NOT_FOUND: Version v${targetVersionNumber} does not exist for instance '${instanceId}'.`);
    }

    const now = new Date().toISOString();
    const actorEmail = actor.email || `${actor.role}@${actor.tenantId}`;
    const nextVersion = existing.publishedVersion + 1;
    const nextDraftRevision = existing.draftRevision + 1;

    const restored: HomepageConfiguration = {
      ...(targetVersion.snapshot as HomepageConfiguration),
      status: 'published',
      versionNumber: nextVersion,
      draftRevision: nextDraftRevision,
      publishedAt: now,
      updatedAt: now,
      updatedBy: actorEmail
    };

    await store.publishAtomically({
      websiteId,
      nextPublishedConfig: restored,
      nextDraftConfig: restored,
      nextPublishedVersion: nextVersion,
      nextDraftRevision,
      publishedAt: now,
      publishedBy: actorEmail,
      versionRow: {
        versionId: `ver_${instanceId}_${nextVersion}_rb_${randomUUID().slice(0, 8)}`,
        websiteId,
        scope: 'school_instance',
        tenantId: existing.tenantId,
        versionNumber: nextVersion,
        snapshot: restored,
        publishedBy: actorEmail,
        publishedByRole: actor.role,
        publishNote: `Rollback to version v${targetVersionNumber}`,
        rolledBackFromVersion: targetVersionNumber,
        approvalId: null,
        checksumSha256: computeConfigChecksum(restored),
        publishedAt: now
      },
      auditRow: {
        auditId: `aud_${randomUUID()}`,
        websiteId,
        scope: 'school_instance',
        tenantId: existing.tenantId,
        actorId: actorEmail,
        actorRole: actor.role,
        operation: 'rolled_back',
        previousVersion: existing.publishedVersion,
        newVersion: nextVersion,
        approvalId: null,
        outcome: 'allowed',
        correlationId: null,
        summary: `Rolled back school homepage from v${existing.publishedVersion} to snapshot v${targetVersionNumber} (published as new v${nextVersion}).`,
        occurredAt: now
      }
    });

    return restored;
  }

  public async registerSchoolMediaAsset(
    instanceId: string,
    input: {
      assetKind: WebsiteMediaAssetKind;
      fileName: string;
      mimeType: string;
      byteSize: number;
      storageObjectKey: string;
      publicUrl: string;
      checksumSha256?: string;
    },
    actor: HomepageActorContext
  ): Promise<WebsiteMediaAssetRecord> {
    const store = this.getWriteStore('registerSchoolMediaAsset');
    const websiteId = schoolWebsiteId(instanceId);
    const existing = await store.getConfiguration(websiteId);
    if (!existing) {
      throw new Error(`INSTANCE_NOT_FOUND: School instance '${instanceId}' homepage is not initialized.`);
    }

    const accessPolicy = this.evaluateSchoolPolicy(existing, actor);
    if (!accessPolicy.canEditInstanceLandingPage) {
      throw new WebsiteAuthorizationError(
        'SCHOOL_MEDIA_ACCESS_DENIED',
        'ACCESS_DENIED: Insufficient role to upload or register media assets for this school homepage.'
      );
    }

    const validated = validateMediaAssetRegistration({
      ...input,
      websiteId,
      scope: 'school_instance',
      tenantId: existing.tenantId
    });

    const now = new Date().toISOString();
    const actorEmail = actor.email || `${actor.role}@${actor.tenantId}`;
    const record: WebsiteMediaAssetRecord = {
      assetId: `med_${randomUUID()}`,
      websiteId,
      scope: 'school_instance',
      tenantId: existing.tenantId,
      assetKind: input.assetKind,
      ...validated,
      uploadedBy: actorEmail,
      createdAt: now
    };

    await store.insertMediaAsset(record);
    return record;
  }

  // ===========================================================================
  // SECTION C: CENTRAL WEBSITE MANAGEMENT (CURRICULUM SERVER & CURRICULUM FLOW)
  // ===========================================================================

  public async ensureCentralWebsitesSeeded(): Promise<void> {
    const readStore = this.getReadStore();
    const siteKeys: CentralWebsiteKey[] = ['curriculum_server', 'curriculum_flow'];
    for (const siteKey of siteKeys) {
      const websiteId = centralWebsiteId(siteKey);
      const existing = await readStore.getConfiguration(websiteId);
      if (existing) continue;

      // In production without a durable repository, keep read-only fallback defaults in memory
      // without falsely claiming durable write persistence.
      const targetStore = this.repository ?? this.fallbackStore;
      const seeded = createDefaultCentralWebsiteConfig(siteKey);
      const meta = CENTRAL_WEBSITE_CANONICAL_REGISTRY[siteKey];
      const now = seeded.publishedAt;

      await targetStore.saveConfiguration({
        websiteId,
        scope: siteKey,
        tenantId: PLATFORM_TENANT_ID,
        instanceId: null,
        siteKey,
        canonicalDomain: meta.canonicalDomain,
        canonicalComponent: meta.canonicalComponent,
        publicationStatus: 'published',
        domainVerified: true,
        publishedVersion: 1,
        draftRevision: 1,
        hasUnpublishedDraft: false,
        publishedConfig: seeded,
        draftConfig: JSON.parse(JSON.stringify(seeded)),
        accessPolicy: {},
        lastPublishedAt: now,
        lastPublishedBy: 'EastForte System Seed',
        createdAt: now,
        updatedAt: now,
        updatedBy: 'EastForte System Seed'
      });

      await targetStore.insertVersion({
        versionId: `ver_${siteKey}_1`,
        websiteId,
        scope: siteKey,
        tenantId: PLATFORM_TENANT_ID,
        versionNumber: 1,
        snapshot: seeded,
        publishedBy: 'EastForte System Seed',
        publishedByRole: 'system_seed',
        publishNote: `Initial canonical ${meta.displayName} baseline (${meta.canonicalDomain})`,
        rolledBackFromVersion: null,
        approvalId: null,
        checksumSha256: computeConfigChecksum(seeded),
        publishedAt: now
      });
    }
    this.centralSeeded = true;
  }

  public async getPublicCentralWebsite(siteKey: CentralWebsiteKey): Promise<CentralWebsiteConfiguration> {
    if (!this.centralSeeded) {
      await this.ensureCentralWebsitesSeeded();
    }
    const row = await this.getReadStore().getConfiguration(centralWebsiteId(siteKey));
    if (!row || row.publicationStatus !== 'published') {
      return createDefaultCentralWebsiteConfig(siteKey);
    }
    // Public callers ONLY ever receive publishedConfig — never draftConfig!
    return JSON.parse(JSON.stringify(row.publishedConfig)) as CentralWebsiteConfiguration;
  }

  public async resolvePublicWebsiteByDomain(domainInput: string): Promise<{
    scope: 'curriculum_server' | 'curriculum_flow' | 'school_instance' | null;
    siteKey: string | null;
    websiteId: string | null;
    canonicalDomain: string | null;
    canonicalComponent: string | null;
    publishedConfig: CentralWebsiteConfiguration | HomepageConfiguration | null;
  }> {
    if (!this.centralSeeded) {
      await this.ensureCentralWebsitesSeeded();
    }
    const normalized = normalizeDomain(domainInput);
    if (!normalized) {
      return {
        scope: null,
        siteKey: null,
        websiteId: null,
        canonicalDomain: null,
        canonicalComponent: null,
        publishedConfig: null
      };
    }

    // Check Curriculum Server & Curriculum Flow canonical + alias domains first
    for (const siteKey of ['curriculum_server', 'curriculum_flow'] as const) {
      const reg = CENTRAL_WEBSITE_CANONICAL_REGISTRY[siteKey];
      if (
        reg.canonicalDomain === normalized ||
        reg.aliasDomains.includes(normalized)
      ) {
        const pub = await this.getPublicCentralWebsite(siteKey);
        return {
          scope: siteKey,
          siteKey,
          websiteId: reg.websiteId,
          canonicalDomain: reg.canonicalDomain,
          canonicalComponent: reg.canonicalComponent,
          publishedConfig: pub
        };
      }
    }

    // Check school instance domains
    const schoolRow = await this.getReadStore().findConfigurationByDomain(normalized);
    if (schoolRow && schoolRow.scope === 'school_instance' && schoolRow.publicationStatus === 'published') {
      return {
        scope: 'school_instance',
        siteKey: schoolRow.instanceId || schoolRow.siteKey,
        websiteId: schoolRow.websiteId,
        canonicalDomain: schoolRow.canonicalDomain,
        canonicalComponent: schoolRow.canonicalComponent,
        publishedConfig: schoolRow.publishedConfig as HomepageConfiguration
      };
    }

    return {
      scope: null,
      siteKey: null,
      websiteId: null,
      canonicalDomain: null,
      canonicalComponent: null,
      publishedConfig: null
    };
  }

  private assertCentralSiteKey(siteKey: string): CentralWebsiteKey {
    if (siteKey !== 'curriculum_server' && siteKey !== 'curriculum_flow') {
      throw new WebsiteValidationError(
        'INVALID_CENTRAL_WEBSITE',
        `Unknown central website '${siteKey}'. Central Website Management only manages 'curriculum_server' and 'curriculum_flow'.`
      );
    }
    return siteKey;
  }

  public async listCentralWebsites(actor: CentralWebsiteActor): Promise<CentralWebsiteSummary[]> {
    if (!this.centralSeeded) {
      await this.ensureCentralWebsitesSeeded();
    }

    const serverPerms = evaluateCentralWebsitePermissions(actor, 'curriculum_server');
    const flowPerms = evaluateCentralWebsitePermissions(actor, 'curriculum_flow');
    if (!serverPerms.canView && !flowPerms.canView) {
      throw new WebsiteAuthorizationError(
        'CENTRAL_WEBSITE_VIEW_DENIED',
        `ACCESS_DENIED: ${serverPerms.denialReason || 'Control Plane Website Management view permission required.'}`
      );
    }

    const summaries: CentralWebsiteSummary[] = [];
    for (const siteKey of ['curriculum_server', 'curriculum_flow'] as const) {
      const perms = siteKey === 'curriculum_server' ? serverPerms : flowPerms;
      const row = await this.getReadStore().getConfiguration(centralWebsiteId(siteKey));
      const reg = CENTRAL_WEBSITE_CANONICAL_REGISTRY[siteKey];
      const approvals = row ? await this.getReadStore().listApprovals(row.websiteId) : [];
      const pendingApprovals = approvals.filter(a => a.status === 'pending_approval').length;

      summaries.push({
        websiteId: reg.websiteId,
        siteKey,
        displayName: reg.displayName,
        canonicalDomain: reg.canonicalDomain,
        aliasDomains: reg.aliasDomains,
        canonicalComponent: reg.canonicalComponent,
        publicationStatus: row?.publicationStatus ?? 'published',
        publishedVersion: row?.publishedVersion ?? 1,
        draftRevision: row?.draftRevision ?? 1,
        hasUnpublishedDraft: Boolean(row?.hasUnpublishedDraft),
        lastModifiedAt: row?.updatedAt ?? new Date().toISOString(),
        lastModifiedBy: row?.updatedBy ?? 'EastForte System Seed',
        lastPublishedAt: row?.lastPublishedAt ?? new Date().toISOString(),
        lastPublishedBy: row?.lastPublishedBy ?? 'EastForte System Seed',
        pendingApprovalCount: pendingApprovals,
        domainVerified: row?.domainVerified ?? true,
        readinessStatus:
          !isProductionPersistenceMode(this.env) || this.isDurableBackendConfigured() ? 'ready' : 'degraded',
        permissions: perms
      });
    }

    return summaries;
  }

  public async getCentralWebsiteAdmin(
    rawSiteKey: string,
    actor: CentralWebsiteActor
  ): Promise<CentralWebsiteAdminPayload> {
    const siteKey = this.assertCentralSiteKey(rawSiteKey);
    const permissions = evaluateCentralWebsitePermissions(actor, siteKey);
    if (!permissions.canView) {
      throw new WebsiteAuthorizationError(
        'CENTRAL_WEBSITE_VIEW_DENIED',
        `ACCESS_DENIED: ${permissions.denialReason || 'Control Plane Website Management view permission required.'}`
      );
    }

    if (!this.centralSeeded) {
      await this.ensureCentralWebsitesSeeded();
    }

    const store = this.getReadStore();
    const websiteId = centralWebsiteId(siteKey);
    const row = await store.getConfiguration(websiteId);
    if (!row) {
      throw new Error(`WEBSITE_NOT_FOUND: Central website '${siteKey}' is not registered.`);
    }

    const [versionsRaw, approvalsRaw, auditsRaw, mediaAssets] = await Promise.all([
      store.listVersions(websiteId),
      store.listApprovals(websiteId),
      permissions.canReadAudit ? store.listAudits(websiteId, 100) : Promise.resolve([]),
      store.listMediaAssets(websiteId, PLATFORM_TENANT_ID)
    ]);

    const reg = CENTRAL_WEBSITE_CANONICAL_REGISTRY[siteKey];
    const published = row.publishedConfig as CentralWebsiteConfiguration;
    const draft = {
      ...((row.draftConfig ?? row.publishedConfig) as CentralWebsiteConfiguration),
      draftRevision: row.draftRevision
    };

    const summary: CentralWebsiteSummary = {
      websiteId,
      siteKey,
      displayName: reg.displayName,
      canonicalDomain: reg.canonicalDomain,
      aliasDomains: reg.aliasDomains,
      canonicalComponent: reg.canonicalComponent,
      publicationStatus: row.publicationStatus,
      publishedVersion: row.publishedVersion,
      draftRevision: row.draftRevision,
      hasUnpublishedDraft: row.hasUnpublishedDraft,
      lastModifiedAt: row.updatedAt,
      lastModifiedBy: row.updatedBy,
      lastPublishedAt: row.lastPublishedAt || row.createdAt,
      lastPublishedBy: row.lastPublishedBy || row.updatedBy,
      pendingApprovalCount: approvalsRaw.filter(a => a.status === 'pending_approval').length,
      domainVerified: row.domainVerified,
      readinessStatus:
        !isProductionPersistenceMode(this.env) || this.isDurableBackendConfigured() ? 'ready' : 'degraded',
      permissions
    };

    return {
      summary,
      published,
      draft,
      versions: versionsRaw.map(v => this.mapCentralVersion(v, siteKey)),
      approvals: approvalsRaw.map(a => this.mapCentralApproval(a, siteKey)),
      auditLogs: auditsRaw.map(a => this.mapCentralAudit(a, siteKey)),
      mediaAssets,
      permissions
    };
  }

  private mapCentralVersion(
    v: DurableWebsiteVersionRow,
    siteKey: CentralWebsiteKey
  ): CentralWebsiteVersionRecord {
    return {
      versionId: v.versionId,
      websiteId: v.websiteId,
      siteKey,
      versionNumber: v.versionNumber,
      snapshot: v.snapshot as CentralWebsiteConfiguration,
      publishedBy: v.publishedBy,
      publishedByRole: v.publishedByRole,
      publishNote: v.publishNote || '',
      rolledBackFromVersion: v.rolledBackFromVersion ?? undefined,
      approvalId: v.approvalId ?? undefined,
      publishedAt: v.publishedAt
    };
  }

  private mapCentralApproval(
    a: DurableWebsiteApprovalRow,
    siteKey: CentralWebsiteKey
  ): CentralWebsiteApprovalRecord {
    return {
      approvalId: a.approvalId,
      websiteId: a.websiteId,
      siteKey,
      status: a.status === 'superseded' ? 'rejected' : a.status,
      submittedBy: a.submittedBy,
      submittedByRole: a.submittedByRole,
      submittedAt: a.submittedAt,
      summary: a.changeSummary,
      proposedConfig: a.payload as CentralWebsiteConfiguration,
      reviewedBy: a.reviewedBy ?? undefined,
      reviewedByRole: a.reviewedByRole ?? undefined,
      reviewedAt: a.reviewedAt ?? undefined,
      reviewNote: a.reviewNote ?? undefined,
      resultingVersion: a.resultingVersion ?? undefined
    };
  }

  private mapCentralAudit(
    a: DurableWebsiteAuditRow,
    siteKey: CentralWebsiteKey
  ): CentralWebsiteAuditRecord {
    return {
      auditId: a.auditId,
      websiteId: a.websiteId,
      siteKey,
      actorId: a.actorId,
      actorRole: a.actorRole,
      operation: a.operation,
      previousVersion: a.previousVersion ?? undefined,
      newVersion: a.newVersion ?? undefined,
      approvalId: a.approvalId ?? undefined,
      outcome: a.outcome,
      correlationId: a.correlationId ?? undefined,
      summary: a.summary,
      occurredAt: a.occurredAt
    };
  }

  public async saveCentralWebsiteDraft(
    rawSiteKey: string,
    draftPatch: Partial<CentralWebsiteConfiguration> & { expectedDraftRevision?: number },
    actor: CentralWebsiteActor
  ): Promise<CentralWebsiteConfiguration> {
    const siteKey = this.assertCentralSiteKey(rawSiteKey);
    const permissions = evaluateCentralWebsitePermissions(actor, siteKey);
    if (!permissions.canSaveDraft) {
      throw new WebsiteAuthorizationError(
        'CENTRAL_WEBSITE_DRAFT_DENIED',
        `ACCESS_DENIED: Actor '${actor.email}' lacks website_management.${siteKey}.edit and website_management.draft.save permissions.`
      );
    }

    const store = this.getWriteStore('saveCentralWebsiteDraft');
    if (!this.centralSeeded) {
      await this.ensureCentralWebsitesSeeded();
    }

    const websiteId = centralWebsiteId(siteKey);
    const existing = await store.getConfiguration(websiteId);
    if (!existing) {
      throw new Error(`WEBSITE_NOT_FOUND: Central website '${siteKey}' is not registered.`);
    }

    const baseDraft = (existing.draftConfig ?? existing.publishedConfig) as CentralWebsiteConfiguration;
    const reg = CENTRAL_WEBSITE_CANONICAL_REGISTRY[siteKey];
    const now = new Date().toISOString();
    const nextDraftRevision = existing.draftRevision + 1;

    const merged = sanitizeCentralWebsiteConfig({
      ...baseDraft,
      ...draftPatch,
      websiteId,
      scope: siteKey,
      siteKey,
      canonicalDomain: reg.canonicalDomain,
      aliasDomains: reg.aliasDomains,
      canonicalComponent: reg.canonicalComponent,
      header: { ...baseDraft.header, ...(draftPatch.header || {}) },
      hero: { ...baseDraft.hero, ...(draftPatch.hero || {}) },
      footer: {
        ...baseDraft.footer,
        ...(draftPatch.footer || {}),
        appKey: siteKey,
        updatedAt: now,
        updatedBy: actor.email
      },
      sections: draftPatch.sections ?? baseDraft.sections,
      legalLinks: draftPatch.legalLinks ?? baseDraft.legalLinks,
      version: existing.publishedVersion,
      draftRevision: nextDraftRevision,
      updatedAt: now,
      updatedBy: actor.email
    });

    await store.saveConfiguration(
      {
        ...existing,
        draftConfig: merged,
        draftRevision: nextDraftRevision,
        hasUnpublishedDraft: true,
        updatedAt: now,
        updatedBy: actor.email
      },
      { expectedDraftRevision: draftPatch.expectedDraftRevision }
    );

    await store.appendAudit({
      auditId: `aud_${randomUUID()}`,
      websiteId,
      scope: siteKey,
      tenantId: PLATFORM_TENANT_ID,
      actorId: actor.email,
      actorRole: actor.role,
      operation: 'central_draft_saved',
      previousVersion: existing.publishedVersion,
      newVersion: existing.publishedVersion,
      approvalId: null,
      outcome: 'allowed',
      correlationId: null,
      summary: `Saved draft revision r${nextDraftRevision} for ${reg.displayName} (${reg.canonicalDomain}). Live published v${existing.publishedVersion} unchanged.`,
      occurredAt: now
    });

    return merged;
  }

  public async publishCentralWebsite(
    rawSiteKey: string,
    actor: CentralWebsiteActor,
    options?: {
      publishNote?: string;
      expectedPublishedVersion?: number;
      expectedDraftRevision?: number;
      requirePublisherSeparation?: boolean;
    }
  ): Promise<CentralWebsiteConfiguration> {
    const siteKey = this.assertCentralSiteKey(rawSiteKey);
    const permissions = evaluateCentralWebsitePermissions(actor, siteKey);
    if (!permissions.canPublish) {
      throw new WebsiteAuthorizationError(
        'CENTRAL_WEBSITE_PUBLISH_DENIED',
        `ACCESS_DENIED: Actor '${actor.email}' lacks required 'website_management.publish' permission.`
      );
    }

    const store = this.getWriteStore('publishCentralWebsite');
    if (!this.centralSeeded) {
      await this.ensureCentralWebsitesSeeded();
    }

    const websiteId = centralWebsiteId(siteKey);
    const existing = await store.getConfiguration(websiteId);
    if (!existing) {
      throw new Error(`WEBSITE_NOT_FOUND: Central website '${siteKey}' is not registered.`);
    }

    const draft = sanitizeCentralWebsiteConfig(
      (existing.draftConfig ?? existing.publishedConfig) as CentralWebsiteConfiguration
    );

    if (
      options?.requirePublisherSeparation &&
      draft.updatedBy &&
      draft.updatedBy.toLowerCase() === actor.email.toLowerCase()
    ) {
      throw new WebsiteAuthorizationError(
        'PUBLISHER_SEPARATION_REQUIRED',
        'ACCESS_DENIED: Dual-control publishing is enabled; the draft author cannot self-publish without another authorized publisher.'
      );
    }

    const reg = CENTRAL_WEBSITE_CANONICAL_REGISTRY[siteKey];
    const now = new Date().toISOString();
    const nextVersion = existing.publishedVersion + 1;
    const nextDraftRevision = existing.draftRevision + 1;
    const publishNote = assertSafeTextValue(
      options?.publishNote || `Published ${reg.displayName} v${nextVersion}`,
      'publishNote',
      400
    );

    const publishedConfig: CentralWebsiteConfiguration = {
      ...draft,
      websiteId,
      scope: siteKey,
      siteKey,
      canonicalDomain: reg.canonicalDomain,
      aliasDomains: reg.aliasDomains,
      canonicalComponent: reg.canonicalComponent,
      version: nextVersion,
      draftRevision: nextDraftRevision,
      publishedAt: now,
      updatedAt: now,
      updatedBy: actor.email,
      footer: {
        ...draft.footer,
        appKey: siteKey,
        updatedAt: now,
        updatedBy: actor.email
      }
    };

    await store.publishAtomically({
      websiteId,
      expectedPublishedVersion: options?.expectedPublishedVersion,
      expectedDraftRevision: options?.expectedDraftRevision,
      nextPublishedConfig: publishedConfig,
      nextDraftConfig: publishedConfig,
      nextPublishedVersion: nextVersion,
      nextDraftRevision,
      publishedAt: now,
      publishedBy: actor.email,
      versionRow: {
        versionId: `ver_${siteKey}_${nextVersion}_${randomUUID().slice(0, 8)}`,
        websiteId,
        scope: siteKey,
        tenantId: PLATFORM_TENANT_ID,
        versionNumber: nextVersion,
        snapshot: publishedConfig,
        publishedBy: actor.email,
        publishedByRole: actor.role,
        publishNote,
        rolledBackFromVersion: null,
        approvalId: null,
        checksumSha256: computeConfigChecksum(publishedConfig),
        publishedAt: now
      },
      auditRow: {
        auditId: `aud_${randomUUID()}`,
        websiteId,
        scope: siteKey,
        tenantId: PLATFORM_TENANT_ID,
        actorId: actor.email,
        actorRole: actor.role,
        operation: 'central_published',
        previousVersion: existing.publishedVersion,
        newVersion: nextVersion,
        approvalId: null,
        outcome: 'allowed',
        correlationId: null,
        summary: `Published ${reg.displayName} (${reg.canonicalDomain}) v${nextVersion}: ${publishNote}`,
        occurredAt: now
      }
    });

    TamperEvidentAuditService.logPlatformAction({
      actor: actor.email,
      actorRole: actor.role,
      tenantId: PLATFORM_TENANT_ID,
      action: 'central_website_published',
      target: websiteId,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      details: `Published ${reg.displayName} v${nextVersion} (${reg.canonicalDomain}).`
    });

    return publishedConfig;
  }

  public async submitCentralWebsiteForApproval(
    rawSiteKey: string,
    actor: CentralWebsiteActor,
    summary = 'Submitted central website draft for publication review'
  ): Promise<CentralWebsiteApprovalRecord> {
    const siteKey = this.assertCentralSiteKey(rawSiteKey);
    const permissions = evaluateCentralWebsitePermissions(actor, siteKey);
    if (!permissions.canSaveDraft) {
      throw new WebsiteAuthorizationError(
        'CENTRAL_WEBSITE_APPROVAL_SUBMIT_DENIED',
        `ACCESS_DENIED: Actor '${actor.email}' lacks edit permission to submit changes for '${siteKey}'.`
      );
    }

    const store = this.getWriteStore('submitCentralWebsiteForApproval');
    if (!this.centralSeeded) {
      await this.ensureCentralWebsitesSeeded();
    }
    const websiteId = centralWebsiteId(siteKey);
    const existing = await store.getConfiguration(websiteId);
    if (!existing) {
      throw new Error(`WEBSITE_NOT_FOUND: Central website '${siteKey}' is not registered.`);
    }

    const now = new Date().toISOString();
    const approvalId = `capr_${randomUUID()}`;
    const draft = (existing.draftConfig ?? existing.publishedConfig) as CentralWebsiteConfiguration;
    const row: DurableWebsiteApprovalRow = {
      approvalId,
      websiteId,
      scope: siteKey,
      tenantId: PLATFORM_TENANT_ID,
      changeType: 'central_website_publish',
      status: 'pending_approval',
      submittedBy: actor.email,
      submittedByRole: actor.role,
      submittedAt: now,
      changeSummary: assertSafeTextValue(summary, 'summary', 400),
      payload: draft,
      reviewedBy: null,
      reviewedByRole: null,
      reviewedAt: null,
      reviewNote: null,
      resultingVersion: null
    };

    await store.upsertApproval(row);
    await store.appendAudit({
      auditId: `aud_${randomUUID()}`,
      websiteId,
      scope: siteKey,
      tenantId: PLATFORM_TENANT_ID,
      actorId: actor.email,
      actorRole: actor.role,
      operation: 'central_submitted_for_approval',
      previousVersion: existing.publishedVersion,
      newVersion: existing.publishedVersion,
      approvalId,
      outcome: 'queued',
      correlationId: null,
      summary: `Submitted central website draft (${approvalId}) for publisher review.`,
      occurredAt: now
    });

    return this.mapCentralApproval(row, siteKey);
  }

  public async approveCentralWebsiteApproval(
    rawSiteKey: string,
    approvalId: string,
    actor: CentralWebsiteActor,
    reviewNote = 'Approved and published by authorized Control Plane publisher'
  ): Promise<{ approval: CentralWebsiteApprovalRecord; published: CentralWebsiteConfiguration }> {
    const siteKey = this.assertCentralSiteKey(rawSiteKey);
    const permissions = evaluateCentralWebsitePermissions(actor, siteKey);
    if (!permissions.canPublish) {
      throw new WebsiteAuthorizationError(
        'CENTRAL_WEBSITE_APPROVE_DENIED',
        `ACCESS_DENIED: Actor '${actor.email}' lacks 'website_management.publish' permission.`
      );
    }

    const store = this.getWriteStore('approveCentralWebsiteApproval');
    const websiteId = centralWebsiteId(siteKey);
    const existing = await store.getConfiguration(websiteId);
    if (!existing) {
      throw new Error(`WEBSITE_NOT_FOUND: Central website '${siteKey}' is not registered.`);
    }
    const approval = await store.getApproval(websiteId, approvalId);
    if (!approval) {
      throw new Error(`APPROVAL_NOT_FOUND: Approval '${approvalId}' does not exist for '${siteKey}'.`);
    }
    if (approval.status !== 'pending_approval') {
      throw new Error(`CONFLICT: Approval '${approvalId}' has already been ${approval.status}.`);
    }

    const now = new Date().toISOString();
    const nextVersion = existing.publishedVersion + 1;
    const nextDraftRevision = existing.draftRevision + 1;
    const reg = CENTRAL_WEBSITE_CANONICAL_REGISTRY[siteKey];
    const proposed = sanitizeCentralWebsiteConfig(approval.payload as CentralWebsiteConfiguration);
    const published: CentralWebsiteConfiguration = {
      ...proposed,
      websiteId,
      scope: siteKey,
      siteKey,
      canonicalDomain: reg.canonicalDomain,
      aliasDomains: reg.aliasDomains,
      canonicalComponent: reg.canonicalComponent,
      version: nextVersion,
      draftRevision: nextDraftRevision,
      publishedAt: now,
      updatedAt: now,
      updatedBy: actor.email
    };

    const updatedApproval: DurableWebsiteApprovalRow = {
      ...approval,
      status: 'approved',
      reviewedBy: actor.email,
      reviewedByRole: actor.role,
      reviewedAt: now,
      reviewNote: assertSafeTextValue(reviewNote, 'reviewNote', 400),
      resultingVersion: nextVersion
    };

    await store.publishAtomically({
      websiteId,
      nextPublishedConfig: published,
      nextDraftConfig: published,
      nextPublishedVersion: nextVersion,
      nextDraftRevision,
      publishedAt: now,
      publishedBy: actor.email,
      approvalUpdate: updatedApproval,
      versionRow: {
        versionId: `ver_${siteKey}_${nextVersion}_${randomUUID().slice(0, 8)}`,
        websiteId,
        scope: siteKey,
        tenantId: PLATFORM_TENANT_ID,
        versionNumber: nextVersion,
        snapshot: published,
        publishedBy: actor.email,
        publishedByRole: actor.role,
        publishNote: `Approved submission ${approvalId}: ${reviewNote}`,
        rolledBackFromVersion: null,
        approvalId,
        checksumSha256: computeConfigChecksum(published),
        publishedAt: now
      },
      auditRow: {
        auditId: `aud_${randomUUID()}`,
        websiteId,
        scope: siteKey,
        tenantId: PLATFORM_TENANT_ID,
        actorId: actor.email,
        actorRole: actor.role,
        operation: 'central_approved_and_published',
        previousVersion: existing.publishedVersion,
        newVersion: nextVersion,
        approvalId,
        outcome: 'allowed',
        correlationId: null,
        summary: `Approved ${approvalId} and published ${reg.displayName} v${nextVersion}.`,
        occurredAt: now
      }
    });

    return {
      approval: this.mapCentralApproval(updatedApproval, siteKey),
      published
    };
  }

  public async rollbackCentralWebsite(
    rawSiteKey: string,
    targetVersionNumber: number,
    actor: CentralWebsiteActor,
    note?: string
  ): Promise<CentralWebsiteConfiguration> {
    const siteKey = this.assertCentralSiteKey(rawSiteKey);
    const permissions = evaluateCentralWebsitePermissions(actor, siteKey);
    if (!permissions.canRollback) {
      throw new WebsiteAuthorizationError(
        'CENTRAL_WEBSITE_ROLLBACK_DENIED',
        `ACCESS_DENIED: Actor '${actor.email}' lacks required 'website_management.rollback' permission.`
      );
    }

    const store = this.getWriteStore('rollbackCentralWebsite');
    if (!this.centralSeeded) {
      await this.ensureCentralWebsitesSeeded();
    }

    const websiteId = centralWebsiteId(siteKey);
    const existing = await store.getConfiguration(websiteId);
    if (!existing) {
      throw new Error(`WEBSITE_NOT_FOUND: Central website '${siteKey}' is not registered.`);
    }

    const targetVersion = await store.getVersion(websiteId, targetVersionNumber);
    if (!targetVersion) {
      throw new Error(`VERSION_NOT_FOUND: Version v${targetVersionNumber} does not exist for '${siteKey}'.`);
    }

    const now = new Date().toISOString();
    const nextVersion = existing.publishedVersion + 1;
    const nextDraftRevision = existing.draftRevision + 1;
    const reg = CENTRAL_WEBSITE_CANONICAL_REGISTRY[siteKey];

    const restored: CentralWebsiteConfiguration = {
      ...(targetVersion.snapshot as CentralWebsiteConfiguration),
      websiteId,
      scope: siteKey,
      siteKey,
      canonicalDomain: reg.canonicalDomain,
      aliasDomains: reg.aliasDomains,
      canonicalComponent: reg.canonicalComponent,
      version: nextVersion,
      draftRevision: nextDraftRevision,
      publishedAt: now,
      updatedAt: now,
      updatedBy: actor.email
    };

    const rollbackNote = assertSafeTextValue(
      note || `Rollback ${reg.displayName} to version v${targetVersionNumber}`,
      'note',
      400
    );

    await store.publishAtomically({
      websiteId,
      nextPublishedConfig: restored,
      nextDraftConfig: restored,
      nextPublishedVersion: nextVersion,
      nextDraftRevision,
      publishedAt: now,
      publishedBy: actor.email,
      versionRow: {
        versionId: `ver_${siteKey}_${nextVersion}_rb_${randomUUID().slice(0, 8)}`,
        websiteId,
        scope: siteKey,
        tenantId: PLATFORM_TENANT_ID,
        versionNumber: nextVersion,
        snapshot: restored,
        publishedBy: actor.email,
        publishedByRole: actor.role,
        publishNote: rollbackNote,
        rolledBackFromVersion: targetVersionNumber,
        approvalId: null,
        checksumSha256: computeConfigChecksum(restored),
        publishedAt: now
      },
      auditRow: {
        auditId: `aud_${randomUUID()}`,
        websiteId,
        scope: siteKey,
        tenantId: PLATFORM_TENANT_ID,
        actorId: actor.email,
        actorRole: actor.role,
        operation: 'central_rolled_back',
        previousVersion: existing.publishedVersion,
        newVersion: nextVersion,
        approvalId: null,
        outcome: 'allowed',
        correlationId: null,
        summary: `Rolled back ${reg.displayName} from v${existing.publishedVersion} to snapshot v${targetVersionNumber} (published as new v${nextVersion}).`,
        occurredAt: now
      }
    });

    return restored;
  }

  public async registerCentralWebsiteMediaAsset(
    rawSiteKey: string,
    input: {
      assetKind: WebsiteMediaAssetKind;
      fileName: string;
      mimeType: string;
      byteSize: number;
      storageObjectKey: string;
      publicUrl: string;
      checksumSha256?: string;
    },
    actor: CentralWebsiteActor
  ): Promise<WebsiteMediaAssetRecord> {
    const siteKey = this.assertCentralSiteKey(rawSiteKey);
    const permissions = evaluateCentralWebsitePermissions(actor, siteKey);
    if (!permissions.canManageMedia) {
      throw new WebsiteAuthorizationError(
        'CENTRAL_WEBSITE_MEDIA_DENIED',
        `ACCESS_DENIED: Actor '${actor.email}' lacks 'website_management.media.manage' permission for '${siteKey}'.`
      );
    }

    const store = this.getWriteStore('registerCentralWebsiteMediaAsset');
    if (!this.centralSeeded) {
      await this.ensureCentralWebsitesSeeded();
    }

    const websiteId = centralWebsiteId(siteKey);
    const validated = validateMediaAssetRegistration({
      ...input,
      websiteId,
      scope: siteKey,
      tenantId: PLATFORM_TENANT_ID
    });

    const now = new Date().toISOString();
    const record: WebsiteMediaAssetRecord = {
      assetId: `cmed_${randomUUID()}`,
      websiteId,
      scope: siteKey,
      tenantId: PLATFORM_TENANT_ID,
      assetKind: input.assetKind,
      ...validated,
      uploadedBy: actor.email,
      createdAt: now
    };

    await store.insertMediaAsset(record);
    await store.appendAudit({
      auditId: `aud_${randomUUID()}`,
      websiteId,
      scope: siteKey,
      tenantId: PLATFORM_TENANT_ID,
      actorId: actor.email,
      actorRole: actor.role,
      operation: 'central_media_registered',
      previousVersion: null,
      newVersion: null,
      approvalId: null,
      outcome: 'allowed',
      correlationId: null,
      summary: `Registered ${input.assetKind} media asset '${validated.fileName}' (${validated.mimeType}).`,
      occurredAt: now
    });

    return record;
  }

  public async getCentralWebsiteAuditLogs(
    rawSiteKey: string,
    actor: CentralWebsiteActor
  ): Promise<CentralWebsiteAuditRecord[]> {
    const siteKey = this.assertCentralSiteKey(rawSiteKey);
    const permissions = evaluateCentralWebsitePermissions(actor, siteKey);
    if (!permissions.canReadAudit) {
      throw new WebsiteAuthorizationError(
        'CENTRAL_WEBSITE_AUDIT_DENIED',
        `ACCESS_DENIED: Actor '${actor.email}' lacks 'website_management.audit.read' permission.`
      );
    }

    const rows = await this.getReadStore().listAudits(centralWebsiteId(siteKey), 200);
    return rows.map(r => this.mapCentralAudit(r, siteKey));
  }

  public getTemplates() {
    return HOMEPAGE_TEMPLATES;
  }

  public async getPlatformFooter(siteKey: CentralWebsiteKey): Promise<LandingFooterConfig> {
    const pub = await this.getPublicCentralWebsite(siteKey);
    return pub.footer;
  }
}
