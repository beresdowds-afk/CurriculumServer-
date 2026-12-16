import fs from 'fs';
import path from 'path';
import { lazySingleton } from './lazySingleton';
import { 
  HomepageConfiguration, 
  HomepageVersionRecord, 
  HomepageAuditRecord, 
  HomepageTemplateDefinition,
  HomepagePendingApproval,
  SchoolHomepageAccessPolicy,
  InstitutionPresetType,
  HomepageTemplateId,
  LandingFooterAppKey,
  LandingFooterConfig,
  FooterEditableFields,
  ProvisionedInstanceSummary
} from '../src/types/homepageEngine';
import {
  HOMEPAGE_TEMPLATES,
  createDefaultPresetConfiguration,
  createDefaultLandingFooter
} from '../src/data/homepageTemplatesData';
import { evaluateSchoolHomepageAccess } from '../src/utils/homepageAccessPolicy';
import {
  assertDurablePersistenceAllowed,
  isProductionPersistenceMode
} from './security/durablePersistenceGuard';
import { serverSchoolManager, type ServerSchoolManager } from './serverSchoolManager';
import { customerOnboardingManager, type CustomerOnboardingManager } from './customerOnboardingManager';
import { schoolGovernanceManager, type SchoolGovernanceManager } from './schoolGovernanceManager';
import { TamperEvidentAuditService } from '../src/services/tamperEvidentAuditService';

const DEFAULT_DATA_DIR = path.join(process.cwd(), 'data');

export interface HomepageEngineManagerOptions {
  baseDir?: string;
  schoolManager?: ServerSchoolManager;
  customerOnboarding?: CustomerOnboardingManager;
  schoolGovernance?: SchoolGovernanceManager;
}

export interface HomepageActorContext {
  role: string;
  tenantId: string;
  email?: string;
}

export interface HomepageMutationResult {
  status: 'published' | 'pending_proprietor_approval';
  publishedConfig: HomepageConfiguration;
  approval?: HomepagePendingApproval;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function formatContactAddress(contact?: { addressText?: string; city?: string; state?: string }): string {
  if (!contact) return '';
  return [contact.addressText, contact.city, contact.state]
    .map(part => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join(', ');
}

export class HomepageEngineManager {
  private static instance: HomepageEngineManager;
  private readonly dataDir: string;
  private readonly homepageFile: string;
  private readonly versionsFile: string;
  private readonly auditFile: string;
  private readonly platformFootersFile: string;
  private readonly pendingApprovalsFile: string;
  private readonly schoolManagerDep?: ServerSchoolManager;
  private readonly customerOnboardingDep?: CustomerOnboardingManager;
  private readonly schoolGovernanceDep?: SchoolGovernanceManager;

  private configurations: Map<string, HomepageConfiguration> = new Map();
  private drafts: Map<string, HomepageConfiguration> = new Map();
  private versions: HomepageVersionRecord[] = [];
  private auditLogs: HomepageAuditRecord[] = [];
  private platformFooters: Map<LandingFooterAppKey, LandingFooterConfig> = new Map();
  private pendingApprovals: HomepagePendingApproval[] = [];

  public constructor(options?: HomepageEngineManagerOptions) {
    this.dataDir = options?.baseDir ? path.resolve(options.baseDir) : DEFAULT_DATA_DIR;
    this.homepageFile = path.join(this.dataDir, 'homepage_configurations.json');
    this.versionsFile = path.join(this.dataDir, 'homepage_versions.json');
    this.auditFile = path.join(this.dataDir, 'homepage_audit_logs.json');
    this.platformFootersFile = path.join(this.dataDir, 'platform_footers.json');
    this.pendingApprovalsFile = path.join(this.dataDir, 'homepage_pending_approvals.json');
    this.schoolManagerDep = options?.schoolManager;
    this.customerOnboardingDep = options?.customerOnboarding;
    this.schoolGovernanceDep = options?.schoolGovernance;

    if (isProductionPersistenceMode()) {
      this.platformFooters.set('curriculum_server', createDefaultLandingFooter('curriculum_server'));
      this.platformFooters.set('curriculum_flow', createDefaultLandingFooter('curriculum_flow'));
    } else {
      this.ensureDataDir();
      this.loadPersistence();
    }
  }

  private getSchoolManager(): ServerSchoolManager {
    return this.schoolManagerDep ?? serverSchoolManager;
  }

  private getCustomerOnboarding(): CustomerOnboardingManager {
    return this.customerOnboardingDep ?? customerOnboardingManager;
  }

  private getSchoolGovernance(): SchoolGovernanceManager {
    return this.schoolGovernanceDep ?? schoolGovernanceManager;
  }

  public static getInstance(): HomepageEngineManager {
    if (!HomepageEngineManager.instance) {
      HomepageEngineManager.instance = new HomepageEngineManager();
    }
    return HomepageEngineManager.instance;
  }

  private ensureDataDir(): void {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
  }

  private loadPersistence(): void {
    try {
      if (fs.existsSync(this.homepageFile)) {
        const raw: HomepageConfiguration[] = JSON.parse(fs.readFileSync(this.homepageFile, 'utf8'));
        raw.forEach(cfg => {
          this.configurations.set(cfg.instanceId, cfg);
          // Draft defaults to published initially
          this.drafts.set(cfg.instanceId, JSON.parse(JSON.stringify(cfg)));
        });
      } else {
        this.seedInitialConfigurations();
      }

      if (fs.existsSync(this.versionsFile)) {
        this.versions = JSON.parse(fs.readFileSync(this.versionsFile, 'utf8'));
      }

      if (fs.existsSync(this.auditFile)) {
        this.auditLogs = JSON.parse(fs.readFileSync(this.auditFile, 'utf8'));
      }

      if (fs.existsSync(this.pendingApprovalsFile)) {
        this.pendingApprovals = JSON.parse(fs.readFileSync(this.pendingApprovalsFile, 'utf8'));
      }

      this.platformFooters.set('curriculum_server', createDefaultLandingFooter('curriculum_server'));
      this.platformFooters.set('curriculum_flow', createDefaultLandingFooter('curriculum_flow'));
      if (fs.existsSync(this.platformFootersFile)) {
        const rawFooters: LandingFooterConfig[] = JSON.parse(fs.readFileSync(this.platformFootersFile, 'utf8'));
        rawFooters.forEach(footer => {
          if (footer && (footer.appKey === 'curriculum_server' || footer.appKey === 'curriculum_flow')) {
            this.platformFooters.set(footer.appKey, footer);
          }
        });
      } else {
        this.savePlatformFooters();
      }
    } catch (err) {
      console.error('Error loading homepage persistence, falling back to seed:', err);
      this.seedInitialConfigurations();
      this.platformFooters.set('curriculum_server', createDefaultLandingFooter('curriculum_server'));
      this.platformFooters.set('curriculum_flow', createDefaultLandingFooter('curriculum_flow'));
    }
  }

  private seedInitialConfigurations(): void {
    // Seed initial provisioned tenants
    const initialInstances = [
      {
        instanceId: 'tenant-apex-01',
        tenantId: 'tenant-apex-01',
        schoolSlug: 'apex',
        name: 'Apex Comprehensive College, Ikeja',
        preset: 'secondary_school' as InstitutionPresetType,
        template: 'premium_academic' as HomepageTemplateId,
        domain: 'apexcollege.sch.ng'
      },
      {
        instanceId: 'tenant-greenfield-01',
        tenantId: 'tenant-greenfield-01',
        schoolSlug: 'greenfield',
        name: 'Greenfield International Academy, Abuja',
        preset: 'secondary_school' as InstitutionPresetType,
        template: 'vibrant_community' as HomepageTemplateId,
        domain: 'greenfield.sch.ng'
      },
      {
        instanceId: 'inst_cust_002',
        tenantId: 'cust_abeokuta_grammar',
        schoolSlug: 'ags',
        name: 'Abeokuta Grammar School (Est. 1908)',
        preset: 'secondary_school' as InstitutionPresetType,
        template: 'editorial_magazine' as HomepageTemplateId,
        domain: 'abeokutagrammar.sch.ng'
      },
      {
        instanceId: 'inst_cbt_003',
        tenantId: 'cust_waec_neco_cbt',
        schoolSlug: 'cbt-center',
        name: 'Federal Joint CBT Examination Center',
        preset: 'examination_org' as InstitutionPresetType,
        template: 'tech_driven' as HomepageTemplateId,
        domain: 'cbt.curriculumflow.com.ng'
      }
    ];

    initialInstances.forEach(item => {
      const cfg = createDefaultPresetConfiguration(
        item.instanceId,
        item.tenantId,
        item.schoolSlug,
        item.name,
        item.preset,
        item.template,
        item.domain
      );
      this.configurations.set(item.instanceId, cfg);
      this.drafts.set(item.instanceId, JSON.parse(JSON.stringify(cfg)));

      // Snapshot initial version
      this.versions.push({
        versionId: `ver_${item.instanceId}_1`,
        instanceId: item.instanceId,
        versionNumber: 1,
        configurationSnapshot: JSON.parse(JSON.stringify(cfg)),
        publishedBy: 'system_bootstrap',
        publishedAt: new Date().toISOString(),
        changelog: 'Initial baseline publication'
      });
    });

    this.saveConfigurations();
    this.saveVersions();
  }

  private saveConfigurations(): void {
    assertDurablePersistenceAllowed('HomepageEngineManager', this.homepageFile);
    try {
      this.ensureDataDir();
      const arr = Array.from(this.configurations.values());
      fs.writeFileSync(this.homepageFile, JSON.stringify(arr, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to save homepage configurations:', err);
    }
  }

  private saveVersions(): void {
    assertDurablePersistenceAllowed('HomepageEngineManager', this.versionsFile);
    try {
      this.ensureDataDir();
      fs.writeFileSync(this.versionsFile, JSON.stringify(this.versions, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to save homepage versions:', err);
    }
  }

  private saveAuditLogs(): void {
    assertDurablePersistenceAllowed('HomepageEngineManager', this.auditFile);
    try {
      this.ensureDataDir();
      fs.writeFileSync(this.auditFile, JSON.stringify(this.auditLogs, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to save homepage audit logs:', err);
    }
  }

  private savePlatformFooters(): void {
    assertDurablePersistenceAllowed('HomepageEngineManager', this.platformFootersFile);
    try {
      this.ensureDataDir();
      const arr = Array.from(this.platformFooters.values());
      fs.writeFileSync(this.platformFootersFile, JSON.stringify(arr, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to save platform footers:', err);
    }
  }

  private savePendingApprovals(): void {
    assertDurablePersistenceAllowed('HomepageEngineManager', this.pendingApprovalsFile);
    try {
      this.ensureDataDir();
      fs.writeFileSync(this.pendingApprovalsFile, JSON.stringify(this.pendingApprovals, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to save homepage pending approvals:', err);
    }
  }

  private validateFooterFields(patch: Partial<FooterEditableFields>): FooterEditableFields {
    const copyrightText = typeof patch.copyrightText === 'string' ? patch.copyrightText.trim() : '';
    const institutionalAddress = typeof patch.institutionalAddress === 'string' ? patch.institutionalAddress.trim() : '';
    const email = typeof patch.email === 'string' ? patch.email.trim() : '';
    const phoneNumber = typeof patch.phoneNumber === 'string' ? patch.phoneNumber.trim() : '';

    if (!copyrightText) {
      throw new Error('VALIDATION_ERROR: Copyright text is required');
    }
    if (!institutionalAddress) {
      throw new Error('VALIDATION_ERROR: Institutional address is required');
    }
    if (!email || !EMAIL_PATTERN.test(email)) {
      throw new Error('VALIDATION_ERROR: A valid institutional email address is required');
    }
    if (!phoneNumber || phoneNumber.length < 5) {
      throw new Error('VALIDATION_ERROR: A valid institutional phone number is required');
    }

    return {
      copyrightText: copyrightText.slice(0, 320),
      institutionalAddress: institutionalAddress.slice(0, 360),
      email: email.slice(0, 180),
      phoneNumber: phoneNumber.slice(0, 64)
    };
  }

  private assertTenantScope(
    instanceId: string,
    actorContext?: HomepageActorContext
  ): void {
    if (!actorContext) return;
    if (actorContext.role === 'super_admin') return;
    if (actorContext.tenantId !== instanceId) {
      const existing = this.configurations.get(instanceId) || this.bootstrapInstanceIfRegistered(instanceId);
      if (!existing || existing.tenantId !== actorContext.tenantId) {
        throw new Error(`ACCESS_DENIED: Tenant '${actorContext.tenantId}' cannot access configuration of '${instanceId}'`);
      }
    }
  }

  public resolveInstanceAccessPolicy(
    instanceId: string,
    actorContext?: HomepageActorContext
  ): SchoolHomepageAccessPolicy {
    if (!actorContext) {
      return evaluateSchoolHomepageAccess({ role: 'proprietor' });
    }
    this.assertTenantScope(instanceId, actorContext);

    const tenant = this.getSchoolManager().getTenants().find(
      t => t.id === instanceId || t.schoolSlug === instanceId
    );
    const govPropEmail = this.getSchoolGovernance().getProprietorEmail(instanceId) || tenant?.proprietorEmail;
    const isGovDual = this.getSchoolGovernance().isProprietorDoublingAsPrincipal(instanceId, actorContext.email);
    const isTenantEmailDual = Boolean(
      tenant?.proprietorEmail &&
      tenant?.principalEmail &&
      tenant.proprietorEmail.trim().toLowerCase() === tenant.principalEmail.trim().toLowerCase()
    );

    return evaluateSchoolHomepageAccess({
      role: actorContext.role,
      email: actorContext.email,
      proprietorEmail: govPropEmail,
      isProprietorDoublingAsPrincipal: isGovDual || isTenantEmailDual
    });
  }

  private bootstrapInstanceIfRegistered(instanceIdOrSlug: string): HomepageConfiguration | null {
    let cfg = this.configurations.get(instanceIdOrSlug);
    if (!cfg) {
      for (const c of this.configurations.values()) {
        if (c.tenantId === instanceIdOrSlug || c.schoolSlug === instanceIdOrSlug || c.domain === instanceIdOrSlug) {
          cfg = c;
          break;
        }
      }
    }

    if (!cfg) {
      const tenant = this.getSchoolManager().getTenants().find(
        t => t.id === instanceIdOrSlug || t.schoolSlug === instanceIdOrSlug
      );
      if (tenant) {
        cfg = createDefaultPresetConfiguration(
          tenant.id,
          tenant.id,
          tenant.schoolSlug || tenant.id,
          tenant.schoolName || tenant.id,
          'secondary_school',
          'premium_academic',
          tenant.customDomain || tenant.subdomain
        );
        if (tenant.principalEmail) {
          cfg.contact.primaryEmail = tenant.principalEmail;
        }
        if (tenant.principalPhone) {
          cfg.contact.primaryPhone = tenant.principalPhone;
        }
        if (tenant.address) {
          cfg.contact.addressText = tenant.address;
          cfg.contact.city = '';
          cfg.contact.state = tenant.locationState || '';
        }
        this.configurations.set(tenant.id, cfg);
        this.drafts.set(tenant.id, JSON.parse(JSON.stringify(cfg)));
        this.versions.push({
          versionId: `ver_${tenant.id}_1_${Date.now()}`,
          instanceId: tenant.id,
          versionNumber: 1,
          configurationSnapshot: JSON.parse(JSON.stringify(cfg)),
          publishedBy: 'system_auto_bootstrap',
          publishedAt: new Date().toISOString(),
          changelog: 'Auto-bootstrapped from provisioned tenant registry'
        });
        if (!isProductionPersistenceMode()) {
          this.saveConfigurations();
          this.saveVersions();
        }
      } else {
        const onboardingInstances = this.getCustomerOnboarding().getInstances();
        const onboarding = onboardingInstances.find(
          inst => inst.instanceId === instanceIdOrSlug || inst.tenantId === instanceIdOrSlug || inst.subdomain === instanceIdOrSlug
        );
        if (onboarding) {
          const derivedSlug = (onboarding.subdomain || onboarding.instanceId).split('.')[0] || onboarding.instanceId;
          cfg = createDefaultPresetConfiguration(
            onboarding.instanceId,
            onboarding.tenantId || onboarding.instanceId,
            derivedSlug,
            onboarding.organization?.organizationName || derivedSlug,
            'secondary_school',
            'premium_academic',
            onboarding.customDomain || onboarding.subdomain
          );
          if (onboarding.organization?.contactEmail) {
            cfg.contact.primaryEmail = onboarding.organization.contactEmail;
          }
          if (onboarding.organization?.contactPhone) {
            cfg.contact.primaryPhone = onboarding.organization.contactPhone;
          }
          if (onboarding.organization?.address) {
            cfg.contact.addressText = onboarding.organization.address;
            cfg.contact.city = onboarding.organization.lga || '';
            cfg.contact.state = onboarding.organization.state || '';
          }
          this.configurations.set(onboarding.instanceId, cfg);
          this.drafts.set(onboarding.instanceId, JSON.parse(JSON.stringify(cfg)));
          this.versions.push({
            versionId: `ver_${onboarding.instanceId}_1_${Date.now()}`,
            instanceId: onboarding.instanceId,
            versionNumber: 1,
            configurationSnapshot: JSON.parse(JSON.stringify(cfg)),
            publishedBy: 'system_auto_bootstrap',
            publishedAt: new Date().toISOString(),
            changelog: 'Auto-bootstrapped from universal onboarding instance'
          });
          this.saveConfigurations();
          this.saveVersions();
        }
      }
    }

    return cfg || null;
  }

  // ---------------------------------------------------------------------------
  // PLATFORM LANDING FOOTER MANAGEMENT (Curriculum Server & Curriculum Flow)
  // ---------------------------------------------------------------------------
  public getPlatformFooter(appKey: LandingFooterAppKey): LandingFooterConfig {
    if (appKey !== 'curriculum_server' && appKey !== 'curriculum_flow') {
      throw new Error(`INVALID_APP_KEY: Unknown landing page key '${appKey}'`);
    }
    const existing = this.platformFooters.get(appKey) || createDefaultLandingFooter(appKey);
    return { ...existing };
  }

  public updatePlatformFooter(
    appKey: LandingFooterAppKey,
    patch: Partial<FooterEditableFields>,
    actorEmail: string,
    actorContext?: HomepageActorContext
  ): LandingFooterConfig {
    if (appKey !== 'curriculum_server' && appKey !== 'curriculum_flow') {
      throw new Error(`INVALID_APP_KEY: Unknown landing page key '${appKey}'`);
    }

    // Platform footers for BOTH Curriculum Server & Curriculum Flow are strictly restricted to Super Admin only.
    if (!actorContext || actorContext.role !== 'super_admin') {
      throw new Error(
        `ACCESS_DENIED: Only Platform Super Admin can modify the ${appKey === 'curriculum_server' ? 'Curriculum Server' : 'Curriculum Flow'} landing page footer`
      );
    }

    assertDurablePersistenceAllowed('HomepageEngineManager', this.platformFootersFile);
    const validated = this.validateFooterFields(patch);
    const updated: LandingFooterConfig = {
      appKey,
      ...validated,
      updatedAt: new Date().toISOString(),
      updatedBy: actorEmail
    };

    this.platformFooters.set(appKey, updated);
    this.savePlatformFooters();

    TamperEvidentAuditService.logPlatformAction({
      actor: actorEmail,
      actorRole: actorContext.role,
      tenantId: actorContext.tenantId || 'platform_control_plane',
      action: 'landing_footer_updated',
      target: appKey,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      details: `Super Admin updated footer for ${appKey}. Email: ${updated.email}, Phone: ${updated.phoneNumber}`
    });

    this.logAudit({
      id: `aud_ftr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      instanceId: `platform:${appKey}`,
      action: 'published',
      actorEmail,
      actorRole: actorContext.role,
      timestamp: updated.updatedAt,
      versionNumber: 1,
      notes: `Super Admin updated ${appKey} platform landing footer`
    });

    return { ...updated };
  }

  // ---------------------------------------------------------------------------
  // PROVISIONED INSTANCE FLEET LISTING FOR LANDING PAGE GENERATOR
  // ---------------------------------------------------------------------------
  public listProvisionedInstances(): ProvisionedInstanceSummary[] {
    for (const tenant of this.getSchoolManager().getTenants()) {
      this.bootstrapInstanceIfRegistered(tenant.id);
    }
    for (const inst of this.getCustomerOnboarding().getInstances()) {
      if (
        inst.provisioningStatus === 'active' ||
        inst.provisioningStatus === 'provisioned' ||
        inst.provisioningStatus === 'verified' ||
        inst.provisioningStatus === 'activation_ready'
      ) {
        this.bootstrapInstanceIfRegistered(inst.instanceId);
      }
    }

    const summaries: ProvisionedInstanceSummary[] = [];
    for (const cfg of this.configurations.values()) {
      const pendingApprovalCount = this.pendingApprovals.filter(
        a => a.instanceId === cfg.instanceId && a.status === 'pending_proprietor_approval'
      ).length;
      const isProprietorAlsoPrincipal = this.getSchoolGovernance().isProprietorDoublingAsPrincipal(cfg.instanceId);
      summaries.push({
        instanceId: cfg.instanceId,
        tenantId: cfg.tenantId,
        schoolSlug: cfg.schoolSlug,
        institutionName: cfg.branding.institutionName,
        domain: cfg.domain,
        templateId: cfg.templateId,
        presetType: cfg.presetType,
        status: cfg.status,
        versionNumber: cfg.versionNumber,
        updatedAt: cfg.updatedAt,
        copyrightText: cfg.contact.copyrightText || `© ${new Date().getFullYear()} ${cfg.branding.institutionName}. All rights reserved.`,
        institutionalAddress: formatContactAddress(cfg.contact),
        email: cfg.contact.primaryEmail,
        phoneNumber: cfg.contact.primaryPhone,
        pendingApprovalCount,
        isProprietorAlsoPrincipal
      });
    }
    return summaries;
  }

  // ---------------------------------------------------------------------------
  // PUBLIC RESOLUTION (Strictly returns published, tenant-isolated configuration)
  // ---------------------------------------------------------------------------
  public resolveInstanceByDomain(hostname: string): string | null {
    const cleanHost = hostname.toLowerCase().trim().replace(/:\d+$/, ''); // strip port
    
    // Check custom domains & subdomains
    for (const [instanceId, cfg] of this.configurations.entries()) {
      if (cfg.domain && cfg.domain.toLowerCase() === cleanHost) {
        return instanceId;
      }
      if (cfg.schoolSlug && `${cfg.schoolSlug.toLowerCase()}.curriculumflow.com.ng` === cleanHost) {
        return instanceId;
      }
      if (cfg.schoolSlug && `${cfg.schoolSlug.toLowerCase()}.curriculumserver.com.ng` === cleanHost) {
        return instanceId;
      }
    }

    // Check registered school manager tenants
    const tenants = this.getSchoolManager().getTenants();
    const match = tenants.find(t => 
      t.customDomain?.toLowerCase() === cleanHost ||
      t.subdomain?.toLowerCase() === cleanHost ||
      t.schoolSlug?.toLowerCase() === cleanHost ||
      `${t.schoolSlug?.toLowerCase()}.curriculumflow.com.ng` === cleanHost
    );

    return match ? match.id : null;
  }

  public getPublicHomepage(instanceIdOrDomain: string): HomepageConfiguration | null {
    let instanceId = instanceIdOrDomain;
    
    // Check if passed string is a domain
    if (instanceIdOrDomain.includes('.')) {
      const resolved = this.resolveInstanceByDomain(instanceIdOrDomain);
      if (resolved) instanceId = resolved;
    }

    const cfg = this.bootstrapInstanceIfRegistered(instanceId);
    if (!cfg) return null;

    // Filter sections based on instance's enabled features!
    const filteredSections = this.filterSectionsByFeatureEntitlement(cfg.instanceId, cfg.sections);

    // Deep copy and sanitize (do NOT return draft content to public)
    const sanitized: HomepageConfiguration = {
      ...cfg,
      sections: filteredSections,
      status: 'published'
    };

    return sanitized;
  }

  private filterSectionsByFeatureEntitlement<T extends { enabled?: boolean; requiredFeatureKey?: string }>(instanceId: string, sections: T[]): T[] {
    // Check tenant features
    const tenant = this.getSchoolManager().getTenants().find(t => t.id === instanceId) as {
      enabledOptionalFeatures?: string[];
      enabledFeatures?: string[];
    } | undefined;
    const enabledFeatures: string[] = tenant?.enabledOptionalFeatures || tenant?.enabledFeatures || [
      'ai_curriculum_advisor',
      'biometric_rfid_gate',
      'spanner_audit_trail',
      'parent_ward_security_hub'
    ];

    return sections.filter(sec => {
      if (!sec.enabled) return false;
      if (!sec.requiredFeatureKey) return true;
      return enabledFeatures.includes(sec.requiredFeatureKey);
    });
  }

  // ---------------------------------------------------------------------------
  // ADMINISTRATIVE WORKFLOW (Drafts, Previews, Publishing, Proprietor Approvals & Rollback)
  // ---------------------------------------------------------------------------
  public getAdminHomepage(instanceId: string, actorContext?: HomepageActorContext): {
    published: HomepageConfiguration | null;
    draft: HomepageConfiguration | null;
    versions: HomepageVersionRecord[];
    pendingApprovals: HomepagePendingApproval[];
    accessPolicy: SchoolHomepageAccessPolicy;
  } {
    const accessPolicy = this.resolveInstanceAccessPolicy(instanceId, actorContext);
    if (actorContext && actorContext.role !== 'super_admin' && !accessPolicy.canEditInstanceLandingPage) {
      throw new Error(`ACCESS_DENIED: ${accessPolicy.denialReason || 'Not authorized to manage this school homepage'}`);
    }

    const published = this.bootstrapInstanceIfRegistered(instanceId);
    let draft = this.drafts.get(instanceId) || null;

    if (!draft && published) {
      const clonedDraft = JSON.parse(JSON.stringify(published)) as HomepageConfiguration;
      draft = clonedDraft;
      this.drafts.set(instanceId, clonedDraft);
    }

    const instanceVersions = this.versions.filter(v => v.instanceId === instanceId);
    const pendingApprovals = this.pendingApprovals.filter(a => a.instanceId === instanceId);

    return {
      published,
      draft,
      versions: instanceVersions,
      pendingApprovals,
      accessPolicy
    };
  }

  public saveDraft(
    instanceId: string, 
    draftData: Partial<HomepageConfiguration>, 
    actorEmail: string,
    actorContext?: HomepageActorContext
  ): HomepageConfiguration {
    const accessPolicy = this.resolveInstanceAccessPolicy(instanceId, actorContext);
    if (!accessPolicy.canEditInstanceLandingPage) {
      throw new Error(`ACCESS_DENIED: ${accessPolicy.denialReason || 'Only School Proprietor and ICT staff can edit this landing page'}`);
    }

    assertDurablePersistenceAllowed('HomepageEngineManager', this.auditFile);

    let existingDraft = this.drafts.get(instanceId);
    if (!existingDraft) {
      const published = this.bootstrapInstanceIfRegistered(instanceId);
      if (published) {
        existingDraft = JSON.parse(JSON.stringify(published));
      } else {
        throw new Error(`INSTANCE_NOT_FOUND: No instance with ID '${instanceId}' exists`);
      }
    }

    const updatedDraft: HomepageConfiguration = {
      ...existingDraft!,
      ...draftData,
      instanceId: existingDraft!.instanceId,
      tenantId: existingDraft!.tenantId,
      status: 'draft',
      updatedAt: new Date().toISOString(),
      updatedBy: actorEmail
    };

    this.drafts.set(instanceId, updatedDraft);

    this.logAudit({
      id: `aud_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      instanceId,
      action: 'draft_updated',
      actorEmail,
      actorRole: actorContext?.role || 'proprietor',
      timestamp: new Date().toISOString(),
      versionNumber: existingDraft!.versionNumber,
      notes: accessPolicy.requiresProprietorApproval
        ? 'Draft updated by ICT staff (awaiting submission for Proprietor approval)'
        : 'Draft updated in visual editor'
    });

    return updatedDraft;
  }

  public updateInstanceFooter(
    instanceId: string,
    patch: Partial<FooterEditableFields>,
    actorEmail: string,
    actorContext?: HomepageActorContext
  ): HomepageMutationResult {
    const accessPolicy = this.resolveInstanceAccessPolicy(instanceId, actorContext);
    if (!accessPolicy.canEditInstanceFooter) {
      throw new Error(
        `ACCESS_DENIED: ${accessPolicy.denialReason || 'Access to Edit Footer is restricted to the School Proprietor and ICT staff (except when the Proprietor doubles as the Principal)'}`
      );
    }

    assertDurablePersistenceAllowed('HomepageEngineManager', this.homepageFile);

    const currentPublished = this.bootstrapInstanceIfRegistered(instanceId);
    if (!currentPublished) {
      throw new Error(`INSTANCE_NOT_FOUND: No instance with ID '${instanceId}' exists`);
    }

    const validated = this.validateFooterFields(patch);
    const now = new Date().toISOString();

    // ICT staff footer edits MUST be queued for Proprietor approval before going public
    if (accessPolicy.requiresProprietorApproval) {
      const approval: HomepagePendingApproval = {
        approvalId: `apr_ftr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        instanceId: currentPublished.instanceId,
        tenantId: currentPublished.tenantId,
        changeType: 'footer_edit',
        status: 'pending_proprietor_approval',
        submittedByEmail: actorEmail,
        submittedByRole: actorContext?.role || 'ict_system_admin',
        submittedAt: now,
        summary: `Footer edit submitted by ICT (${actorEmail}): ${validated.email} · ${validated.phoneNumber}`,
        proposedFooter: validated
      };

      this.pendingApprovals.unshift(approval);
      this.savePendingApprovals();

      TamperEvidentAuditService.logPlatformAction({
        actor: actorEmail,
        actorRole: actorContext?.role || 'ict_system_admin',
        tenantId: currentPublished.tenantId,
        action: 'instance_footer_change_submitted',
        target: instanceId,
        result: 'SUCCESS',
        outcome: 'SUCCESS',
        details: `ICT staff ${actorEmail} submitted footer edit ${approval.approvalId} for Proprietor approval on ${currentPublished.branding.institutionName} (${instanceId}). Live public footer unchanged.`
      });

      this.logAudit({
        id: `aud_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        instanceId,
        action: 'change_submitted_for_approval',
        actorEmail,
        actorRole: actorContext?.role || 'ict_system_admin',
        timestamp: now,
        versionNumber: currentPublished.versionNumber,
        notes: `Footer edit (${approval.approvalId}) queued for Proprietor approval`
      });

      return {
        status: 'pending_proprietor_approval',
        publishedConfig: currentPublished,
        approval
      };
    }

    // Proprietor (or Principal doubling as Proprietor) publishes directly
    const updatedPublished = this.applyFooterDirectly(
      currentPublished,
      validated,
      actorEmail,
      actorContext?.role || 'proprietor',
      'Direct institutional footer update by Proprietor authority'
    );

    return {
      status: 'published',
      publishedConfig: updatedPublished
    };
  }

  private applyFooterDirectly(
    currentPublished: HomepageConfiguration,
    validated: FooterEditableFields,
    actorEmail: string,
    actorRole: string,
    changelog: string
  ): HomepageConfiguration {
    const instanceId = currentPublished.instanceId;
    const existingDraft = this.drafts.get(instanceId) || JSON.parse(JSON.stringify(currentPublished));

    const updatedContact = {
      ...currentPublished.contact,
      addressText: validated.institutionalAddress,
      city: '',
      state: '',
      primaryEmail: validated.email,
      primaryPhone: validated.phoneNumber,
      copyrightText: validated.copyrightText
    };

    const nextVersionNumber = (currentPublished.versionNumber || 0) + 1;
    const now = new Date().toISOString();

    const updatedPublished: HomepageConfiguration = {
      ...currentPublished,
      contact: updatedContact,
      status: 'published',
      versionNumber: nextVersionNumber,
      publishedAt: now,
      updatedAt: now,
      updatedBy: actorEmail
    };

    const updatedDraft: HomepageConfiguration = {
      ...existingDraft,
      contact: {
        ...existingDraft.contact,
        ...updatedContact
      },
      versionNumber: nextVersionNumber,
      updatedAt: now,
      updatedBy: actorEmail
    };

    this.configurations.set(instanceId, updatedPublished);
    this.drafts.set(instanceId, updatedDraft);

    this.versions.push({
      versionId: `ver_${instanceId}_${nextVersionNumber}_${Date.now()}`,
      instanceId,
      versionNumber: nextVersionNumber,
      configurationSnapshot: JSON.parse(JSON.stringify(updatedPublished)),
      publishedBy: actorEmail,
      publishedAt: now,
      changelog
    });

    this.saveConfigurations();
    this.saveVersions();

    TamperEvidentAuditService.logPlatformAction({
      actor: actorEmail,
      actorRole,
      tenantId: updatedPublished.tenantId,
      action: 'instance_footer_updated',
      target: instanceId,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      details: `Published footer for ${updatedPublished.branding.institutionName} (${instanceId}) v${nextVersionNumber}`
    });

    this.logAudit({
      id: `aud_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      instanceId,
      action: 'published',
      actorEmail,
      actorRole,
      timestamp: now,
      versionNumber: nextVersionNumber,
      notes: changelog
    });

    return updatedPublished;
  }

  public publishHomepage(
    instanceId: string, 
    actorEmail: string, 
    changelogNote: string = 'Published changes from Visual Editor',
    actorContext?: HomepageActorContext
  ): HomepageMutationResult {
    const accessPolicy = this.resolveInstanceAccessPolicy(instanceId, actorContext);
    if (!accessPolicy.canEditInstanceLandingPage) {
      throw new Error(`ACCESS_DENIED: ${accessPolicy.denialReason || 'Only School Proprietor and ICT staff can edit this landing page'}`);
    }

    assertDurablePersistenceAllowed('HomepageEngineManager', this.homepageFile);

    const draft = this.drafts.get(instanceId);
    if (!draft) {
      throw new Error(`NO_DRAFT_FOUND: No draft configuration found for instance '${instanceId}'`);
    }

    const currentPublished = this.configurations.get(instanceId) || this.bootstrapInstanceIfRegistered(instanceId);
    if (!currentPublished) {
      throw new Error(`INSTANCE_NOT_FOUND: No instance with ID '${instanceId}' exists`);
    }

    const now = new Date().toISOString();

    // ICT staff general landing page edits MUST be queued for Proprietor approval before going public
    if (accessPolicy.requiresProprietorApproval) {
      const approval: HomepagePendingApproval = {
        approvalId: `apr_lp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        instanceId: currentPublished.instanceId,
        tenantId: currentPublished.tenantId,
        changeType: 'landing_page_edit',
        status: 'pending_proprietor_approval',
        submittedByEmail: actorEmail,
        submittedByRole: actorContext?.role || 'ict_system_admin',
        submittedAt: now,
        summary: `Landing page edit submitted by ICT (${actorEmail}): ${changelogNote}`,
        changelog: changelogNote,
        proposedConfiguration: JSON.parse(JSON.stringify(draft))
      };

      this.pendingApprovals.unshift(approval);
      this.savePendingApprovals();

      TamperEvidentAuditService.logPlatformAction({
        actor: actorEmail,
        actorRole: actorContext?.role || 'ict_system_admin',
        tenantId: currentPublished.tenantId,
        action: 'homepage_change_submitted_for_approval',
        target: instanceId,
        result: 'SUCCESS',
        outcome: 'SUCCESS',
        details: `ICT staff ${actorEmail} submitted landing page changes ${approval.approvalId} for Proprietor approval on ${instanceId}. Live public homepage unchanged.`
      });

      this.logAudit({
        id: `aud_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        instanceId,
        action: 'change_submitted_for_approval',
        actorEmail,
        actorRole: actorContext?.role || 'ict_system_admin',
        timestamp: now,
        versionNumber: currentPublished.versionNumber,
        notes: `Landing page edit (${approval.approvalId}) queued for Proprietor approval: ${changelogNote}`
      });

      return {
        status: 'pending_proprietor_approval',
        publishedConfig: currentPublished,
        approval
      };
    }

    const publishedConfig = this.promoteConfigurationDirectly(
      draft,
      currentPublished,
      actorEmail,
      actorContext?.role || 'proprietor',
      changelogNote
    );

    return {
      status: 'published',
      publishedConfig
    };
  }

  private promoteConfigurationDirectly(
    proposed: HomepageConfiguration,
    currentPublished: HomepageConfiguration | undefined,
    actorEmail: string,
    actorRole: string,
    changelogNote: string
  ): HomepageConfiguration {
    const instanceId = proposed.instanceId;
    const nextVersionNumber = (currentPublished?.versionNumber || 0) + 1;
    const now = new Date().toISOString();

    const publishedConfig: HomepageConfiguration = {
      ...JSON.parse(JSON.stringify(proposed)),
      status: 'published',
      versionNumber: nextVersionNumber,
      publishedAt: now,
      updatedAt: now,
      updatedBy: actorEmail
    };

    this.configurations.set(instanceId, publishedConfig);
    this.drafts.set(instanceId, JSON.parse(JSON.stringify(publishedConfig)));

    const versionRecord: HomepageVersionRecord = {
      versionId: `ver_${instanceId}_${nextVersionNumber}_${Date.now()}`,
      instanceId,
      versionNumber: nextVersionNumber,
      configurationSnapshot: JSON.parse(JSON.stringify(publishedConfig)),
      publishedBy: actorEmail,
      publishedAt: now,
      changelog: changelogNote
    };
    this.versions.push(versionRecord);

    this.saveConfigurations();
    this.saveVersions();

    TamperEvidentAuditService.logPlatformAction({
      actor: actorEmail,
      actorRole,
      tenantId: publishedConfig.tenantId,
      action: 'homepage_published',
      target: instanceId,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      details: `Published homepage version v${nextVersionNumber} for instance ${instanceId}. Changelog: ${changelogNote}. Template: ${publishedConfig.templateId}, Title: ${publishedConfig.branding.institutionName}`
    });

    this.logAudit({
      id: `aud_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      instanceId,
      action: 'published',
      actorEmail,
      actorRole,
      timestamp: now,
      versionNumber: nextVersionNumber,
      notes: changelogNote
    });

    return publishedConfig;
  }

  public listPendingApprovals(
    instanceId: string,
    actorContext?: HomepageActorContext
  ): HomepagePendingApproval[] {
    const accessPolicy = this.resolveInstanceAccessPolicy(instanceId, actorContext);
    if (actorContext && actorContext.role !== 'super_admin' && !accessPolicy.canEditInstanceLandingPage) {
      throw new Error(`ACCESS_DENIED: ${accessPolicy.denialReason || 'Not authorized to view approval queue for this school instance'}`);
    }
    return this.pendingApprovals
      .filter(a => a.instanceId === instanceId)
      .map(a => JSON.parse(JSON.stringify(a)));
  }

  public approvePendingChange(
    instanceId: string,
    approvalId: string,
    actorEmail: string,
    reviewNotes: string = 'Approved by School Proprietor',
    actorContext?: HomepageActorContext
  ): { approval: HomepagePendingApproval; publishedConfig: HomepageConfiguration } {
    const accessPolicy = this.resolveInstanceAccessPolicy(instanceId, actorContext);
    if (!accessPolicy.canApprovePendingChanges) {
      throw new Error(
        'ACCESS_DENIED: Only the School Proprietor (or a Principal doubling as the Proprietor) can approve and publish ICT footer or landing page edits'
      );
    }

    assertDurablePersistenceAllowed('HomepageEngineManager', this.pendingApprovalsFile);

    const approval = this.pendingApprovals.find(
      a => a.instanceId === instanceId && a.approvalId === approvalId
    );
    if (!approval) {
      throw new Error(`APPROVAL_NOT_FOUND: No pending approval '${approvalId}' exists for instance '${instanceId}'`);
    }
    if (approval.status !== 'pending_proprietor_approval') {
      throw new Error(`CONFLICT: Approval '${approvalId}' has already been ${approval.status}`);
    }

    const currentPublished = this.bootstrapInstanceIfRegistered(instanceId);
    if (!currentPublished) {
      throw new Error(`INSTANCE_NOT_FOUND: No instance with ID '${instanceId}' exists`);
    }

    const now = new Date().toISOString();
    let publishedConfig: HomepageConfiguration;

    if (approval.changeType === 'footer_edit' && approval.proposedFooter) {
      publishedConfig = this.applyFooterDirectly(
        currentPublished,
        approval.proposedFooter,
        actorEmail,
        actorContext?.role || 'proprietor',
        `Approved ICT footer edit (${approval.approvalId}) submitted by ${approval.submittedByEmail}. ${reviewNotes}`
      );
    } else if (approval.changeType === 'landing_page_edit' && approval.proposedConfiguration) {
      publishedConfig = this.promoteConfigurationDirectly(
        approval.proposedConfiguration,
        currentPublished,
        actorEmail,
        actorContext?.role || 'proprietor',
        `Approved ICT landing page edit (${approval.approvalId}) submitted by ${approval.submittedByEmail}. ${approval.changelog || reviewNotes}`
      );
    } else {
      throw new Error(`VALIDATION_ERROR: Pending approval '${approvalId}' is missing its proposed payload`);
    }

    approval.status = 'approved';
    approval.reviewedByEmail = actorEmail;
    approval.reviewedByRole = actorContext?.role || 'proprietor';
    approval.reviewedAt = now;
    approval.reviewNotes = reviewNotes;
    approval.publishedVersionNumber = publishedConfig.versionNumber;
    this.savePendingApprovals();

    TamperEvidentAuditService.logPlatformAction({
      actor: actorEmail,
      actorRole: actorContext?.role || 'proprietor',
      tenantId: publishedConfig.tenantId,
      action: 'homepage_change_approved_and_published',
      target: instanceId,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      details: `Proprietor ${actorEmail} approved ICT ${approval.changeType} (${approval.approvalId}, submitted by ${approval.submittedByEmail}) -> published v${publishedConfig.versionNumber}`
    });

    this.logAudit({
      id: `aud_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      instanceId,
      action: 'change_approved_and_published',
      actorEmail,
      actorRole: actorContext?.role || 'proprietor',
      timestamp: now,
      versionNumber: publishedConfig.versionNumber,
      notes: `Approved ICT ${approval.changeType} (${approval.approvalId}) from ${approval.submittedByEmail}`
    });

    return {
      approval: JSON.parse(JSON.stringify(approval)),
      publishedConfig
    };
  }

  public rejectPendingChange(
    instanceId: string,
    approvalId: string,
    actorEmail: string,
    reviewNotes: string = 'Rejected by School Proprietor',
    actorContext?: HomepageActorContext
  ): { approval: HomepagePendingApproval } {
    const accessPolicy = this.resolveInstanceAccessPolicy(instanceId, actorContext);
    if (!accessPolicy.canApprovePendingChanges) {
      throw new Error(
        'ACCESS_DENIED: Only the School Proprietor (or a Principal doubling as the Proprietor) can reject pending ICT footer or landing page edits'
      );
    }

    assertDurablePersistenceAllowed('HomepageEngineManager', this.pendingApprovalsFile);

    const approval = this.pendingApprovals.find(
      a => a.instanceId === instanceId && a.approvalId === approvalId
    );
    if (!approval) {
      throw new Error(`APPROVAL_NOT_FOUND: No pending approval '${approvalId}' exists for instance '${instanceId}'`);
    }
    if (approval.status !== 'pending_proprietor_approval') {
      throw new Error(`CONFLICT: Approval '${approvalId}' has already been ${approval.status}`);
    }

    const now = new Date().toISOString();
    approval.status = 'rejected';
    approval.reviewedByEmail = actorEmail;
    approval.reviewedByRole = actorContext?.role || 'proprietor';
    approval.reviewedAt = now;
    approval.reviewNotes = reviewNotes;
    this.savePendingApprovals();

    const currentPublished = this.configurations.get(instanceId);

    TamperEvidentAuditService.logPlatformAction({
      actor: actorEmail,
      actorRole: actorContext?.role || 'proprietor',
      tenantId: approval.tenantId,
      action: 'homepage_change_rejected',
      target: instanceId,
      result: 'SUCCESS',
      outcome: 'SUCCESS',
      details: `Proprietor ${actorEmail} rejected ICT ${approval.changeType} (${approval.approvalId}, submitted by ${approval.submittedByEmail}). Reason: ${reviewNotes}`
    });

    this.logAudit({
      id: `aud_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      instanceId,
      action: 'change_rejected',
      actorEmail,
      actorRole: actorContext?.role || 'proprietor',
      timestamp: now,
      versionNumber: currentPublished?.versionNumber || 1,
      notes: `Rejected ICT ${approval.changeType} (${approval.approvalId}): ${reviewNotes}`
    });

    return { approval: JSON.parse(JSON.stringify(approval)) };
  }

  public setProprietorDoublesAsPrincipal(
    instanceId: string,
    doublesAsPrincipal: boolean,
    actorEmail: string,
    actorContext?: HomepageActorContext
  ): { isProprietorAlsoPrincipal: boolean } {
    if (actorContext) {
      this.assertTenantScope(instanceId, actorContext);
      if (actorContext.role !== 'proprietor' && actorContext.role !== 'super_admin') {
        throw new Error(
          'ACCESS_DENIED: Only the School Proprietor or Platform Super Admin can configure whether the Proprietor doubles as the Principal'
        );
      }
    }
    const result = this.getSchoolGovernance().setProprietorDoublesAsPrincipal(
      instanceId,
      actorContext?.role || 'proprietor',
      actorEmail,
      doublesAsPrincipal
    );
    if (!result.success) {
      throw new Error(`ACCESS_DENIED: ${result.error || 'Unable to update dual-role setting'}`);
    }
    return { isProprietorAlsoPrincipal: Boolean(result.hierarchy?.isProprietorAlsoPrincipal) };
  }

  public rollbackVersion(
    instanceId: string, 
    targetVersionNumber: number, 
    actorEmail: string,
    actorContext?: HomepageActorContext
  ): HomepageConfiguration {
    const accessPolicy = this.resolveInstanceAccessPolicy(instanceId, actorContext);
    if (!accessPolicy.canApprovePendingChanges) {
      throw new Error(
        'ACCESS_DENIED: Only the School Proprietor (or a Principal doubling as the Proprietor) can roll back the live public landing page'
      );
    }

    assertDurablePersistenceAllowed('HomepageEngineManager', this.homepageFile);

    const versionRecord = this.versions.find(
      v => v.instanceId === instanceId && v.versionNumber === targetVersionNumber
    );

    if (!versionRecord) {
      throw new Error(`VERSION_NOT_FOUND: Version ${targetVersionNumber} does not exist for instance '${instanceId}'`);
    }

    const restoredSnapshot = JSON.parse(JSON.stringify(versionRecord.configurationSnapshot));
    const nextVersionNumber = (this.configurations.get(instanceId)?.versionNumber || 0) + 1;

    const restoredConfig: HomepageConfiguration = {
      ...restoredSnapshot,
      status: 'published',
      versionNumber: nextVersionNumber,
      publishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      updatedBy: actorEmail
    };

    this.configurations.set(instanceId, restoredConfig);
    this.drafts.set(instanceId, JSON.parse(JSON.stringify(restoredConfig)));

    this.versions.push({
      versionId: `ver_${instanceId}_${nextVersionNumber}_rb_${Date.now()}`,
      instanceId,
      versionNumber: nextVersionNumber,
      configurationSnapshot: JSON.parse(JSON.stringify(restoredConfig)),
      publishedBy: actorEmail,
      publishedAt: new Date().toISOString(),
      changelog: `Rollback to version v${targetVersionNumber}`
    });

    this.saveConfigurations();
    this.saveVersions();

    this.logAudit({
      id: `aud_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      instanceId,
      action: 'rolled_back',
      actorEmail,
      actorRole: actorContext?.role || 'proprietor',
      timestamp: new Date().toISOString(),
      versionNumber: nextVersionNumber,
      notes: `Restored state of version v${targetVersionNumber}`
    });

    return restoredConfig;
  }

  public getTemplates(): HomepageTemplateDefinition[] {
    return HOMEPAGE_TEMPLATES;
  }

  public getAuditLogs(instanceId?: string): HomepageAuditRecord[] {
    if (!instanceId) return [...this.auditLogs];
    return this.auditLogs.filter(a => a.instanceId === instanceId);
  }

  private logAudit(record: HomepageAuditRecord): void {
    assertDurablePersistenceAllowed('HomepageEngineManager', this.auditFile);
    this.auditLogs.unshift(record);
    if (this.auditLogs.length > 500) {
      this.auditLogs = this.auditLogs.slice(0, 500);
    }
    this.saveAuditLogs();
  }
}

export const homepageEngineManager = lazySingleton(() => HomepageEngineManager.getInstance());

