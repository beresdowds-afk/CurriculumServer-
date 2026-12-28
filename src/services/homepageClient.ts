import {
  HomepageConfiguration,
  HomepageTemplateDefinition,
  HomepageVersionRecord,
  LandingFooterAppKey,
  LandingFooterConfig,
  FooterEditableFields,
  ProvisionedInstanceSummary,
  HomepagePendingApproval,
  SchoolHomepageAccessPolicy,
  CentralWebsiteKey,
  CentralWebsiteConfiguration,
  CentralWebsiteSummary,
  CentralWebsiteAdminPayload,
  CentralWebsiteApprovalRecord,
  WebsiteMediaAssetKind,
  WebsiteMediaAssetRecord
} from '../types/homepageEngine';
import {
  createDefaultLandingFooter,
  createDefaultPresetConfiguration
} from '../data/homepageTemplatesData';
import { createDefaultCentralWebsiteConfig } from '../data/centralWebsiteDefaults';
import { INITIAL_PROVISIONED_TENANTS, INITIAL_CLONED_TENANTS } from '../mockCurriculumServerData';
import { unifiedApiClient } from './unifiedApiClient';
import { evaluateSchoolHomepageAccess, isSuperAdminRole } from '../utils/homepageAccessPolicy';

const PLATFORM_FOOTER_STORAGE_PREFIX = 'cs_landing_footer_';
const INSTANCE_HOMEPAGE_OVERRIDE_PREFIX = 'cs_instance_homepage_override_';
const INSTANCE_DRAFT_PREFIX = 'cs_instance_homepage_draft_';
const INSTANCE_PENDING_APPROVALS_PREFIX = 'cs_instance_pending_approvals_';
const INSTANCE_PROP_PRINCIPAL_PREFIX = 'cs_instance_prop_principal_';
const PLATFORM_FOOTER_EVENT = 'cs_landing_footer_updated';
const INSTANCE_FOOTER_EVENT = 'cs_instance_homepage_updated';
const INSTANCE_APPROVALS_EVENT = 'cs_instance_approvals_updated';

export interface HomepageClientActorContext {
  role?: string;
  email?: string;
  userId?: string;
  assignedAdminRoles?: string[];
  isProprietorDoublingAsPrincipal?: boolean;
}

export interface InstanceMutationResult {
  config: HomepageConfiguration;
  syncedToServer: boolean;
  pendingApproval: boolean;
  approval?: HomepagePendingApproval;
  message?: string;
}

function readStorage<T>(key: string): T | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeStorage<T>(key: string, value: T): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota issues cleanly
  }
}

function removeStorage(key: string): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage errors cleanly
  }
}

function emitBrowserEvent(name: string, detail: unknown): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  } catch {
    // Safe fallback for restricted environments
  }
}

export function formatFooterAddress(contact?: { addressText?: string; city?: string; state?: string }): string {
  if (!contact) return '';
  return [contact.addressText, contact.city, contact.state]
    .map(part => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join(', ');
}

function readLocalPendingApprovals(instanceId: string): HomepagePendingApproval[] {
  return readStorage<HomepagePendingApproval[]>(`${INSTANCE_PENDING_APPROVALS_PREFIX}${instanceId}`) || [];
}

function writeLocalPendingApprovals(instanceId: string, list: HomepagePendingApproval[]): void {
  writeStorage(`${INSTANCE_PENDING_APPROVALS_PREFIX}${instanceId}`, list);
  emitBrowserEvent(INSTANCE_APPROVALS_EVENT, { instanceId, approvals: list });
}

export function getLocalProprietorDoublesAsPrincipal(instanceId: string): boolean {
  return Boolean(readStorage<boolean>(`${INSTANCE_PROP_PRINCIPAL_PREFIX}${instanceId}`));
}

function setLocalProprietorDoublesAsPrincipal(instanceId: string, flag: boolean): void {
  writeStorage(`${INSTANCE_PROP_PRINCIPAL_PREFIX}${instanceId}`, flag);
}

function buildFallbackInstances(): ProvisionedInstanceSummary[] {
  const seen = new Set<string>();
  const combined = [...INITIAL_PROVISIONED_TENANTS, ...INITIAL_CLONED_TENANTS];
  const list: ProvisionedInstanceSummary[] = [];

  for (const tenant of combined) {
    if (!tenant.id || seen.has(tenant.id)) continue;
    seen.add(tenant.id);
    const override = readStorage<HomepageConfiguration>(`${INSTANCE_HOMEPAGE_OVERRIDE_PREFIX}${tenant.id}`);
    const base = override || createDefaultPresetConfiguration(
      tenant.id,
      tenant.id,
      tenant.schoolSlug,
      tenant.schoolName,
      'secondary_school',
      'premium_academic',
      tenant.customDomain || tenant.subdomain
    );
    if (!override && tenant.principalEmail) base.contact.primaryEmail = tenant.principalEmail;
    if (!override && tenant.principalPhone) base.contact.primaryPhone = tenant.principalPhone;

    const pendingCount = readLocalPendingApprovals(tenant.id).filter(
      a => a.status === 'pending_proprietor_approval'
    ).length;

    list.push({
      instanceId: base.instanceId,
      tenantId: base.tenantId,
      schoolSlug: base.schoolSlug,
      institutionName: base.branding.institutionName,
      domain: base.domain,
      templateId: base.templateId,
      presetType: base.presetType,
      status: base.status,
      versionNumber: base.versionNumber,
      updatedAt: base.updatedAt,
      copyrightText: base.contact.copyrightText || `© ${new Date().getFullYear()} ${base.branding.institutionName}. All rights reserved.`,
      institutionalAddress: formatFooterAddress(base.contact),
      email: base.contact.primaryEmail,
      phoneNumber: base.contact.primaryPhone,
      pendingApprovalCount: pendingCount,
      isProprietorAlsoPrincipal: getLocalProprietorDoublesAsPrincipal(tenant.id)
    });
  }

  return list;
}

export class HomepageClient {
  private static instance: HomepageClient;

  private constructor() {}

  public static getInstance(): HomepageClient {
    if (!HomepageClient.instance) {
      HomepageClient.instance = new HomepageClient();
    }
    return HomepageClient.instance;
  }

  private getAuthHeaders(): Record<string, string> {
    const token = unifiedApiClient.getActiveToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return headers;
  }

  private hasActiveAuthToken(): boolean {
    return Boolean(unifiedApiClient.getActiveToken());
  }

  private resolveClientActor(
    instanceId?: string,
    actorContext?: HomepageClientActorContext
  ): {
    role: string;
    email: string;
    userId: string;
    assignedAdminRoles: string[];
    isProprietorDoublingAsPrincipal: boolean;
  } {
    const schoolSession = unifiedApiClient.getSchoolFlowSession();
    const controlSession = unifiedApiClient.getControlPlaneSession();

    const role = actorContext?.role || schoolSession?.role || controlSession?.role || '';
    const email = actorContext?.email || schoolSession?.email || controlSession?.email || '';
    const userId = actorContext?.userId || email || 'local_user';
    const assignedAdminRoles = actorContext?.assignedAdminRoles || [];
    const localDualFlag = instanceId ? getLocalProprietorDoublesAsPrincipal(instanceId) : false;
    const isProprietorDoublingAsPrincipal =
      typeof actorContext?.isProprietorDoublingAsPrincipal === 'boolean'
        ? actorContext.isProprietorDoublingAsPrincipal || localDualFlag
        : localDualFlag;

    return {
      role,
      email,
      userId,
      assignedAdminRoles,
      isProprietorDoublingAsPrincipal
    };
  }

  // ---------------------------------------------------------------------------
  // PLATFORM LANDING FOOTER (Curriculum Server & Curriculum Flow — SUPER ADMIN ONLY)
  // ---------------------------------------------------------------------------
  public getCachedPlatformFooter(appKey: LandingFooterAppKey): LandingFooterConfig {
    const cached = readStorage<LandingFooterConfig>(`${PLATFORM_FOOTER_STORAGE_PREFIX}${appKey}`);
    return cached || createDefaultLandingFooter(appKey);
  }

  public async getPlatformFooter(appKey: LandingFooterAppKey): Promise<LandingFooterConfig> {
    const cached = readStorage<LandingFooterConfig>(`${PLATFORM_FOOTER_STORAGE_PREFIX}${appKey}`);
    try {
      const res = await fetch(`/api/v1/landing-footer/${encodeURIComponent(appKey)}`);
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.data) {
          const serverCfg = json.data as LandingFooterConfig;
          if (!cached || Date.parse(serverCfg.updatedAt) >= Date.parse(cached.updatedAt)) {
            writeStorage(`${PLATFORM_FOOTER_STORAGE_PREFIX}${appKey}`, serverCfg);
            return serverCfg;
          }
        }
      }
    } catch {
      // Fallback to cached/default when offline or during SSR
    }
    return cached || createDefaultLandingFooter(appKey);
  }

  public async updatePlatformFooter(
    appKey: LandingFooterAppKey,
    patch: FooterEditableFields,
    actorContext?: HomepageClientActorContext
  ): Promise<{ config: LandingFooterConfig; syncedToServer: boolean }> {
    const actor = this.resolveClientActor(undefined, actorContext);
    if (!isSuperAdminRole(actor.role)) {
      throw new Error('Access denied: Only Curriculum Server Super Admin can edit platform landing page footers.');
    }

    const nextLocal: LandingFooterConfig = {
      appKey,
      copyrightText: patch.copyrightText.trim(),
      institutionalAddress: patch.institutionalAddress.trim(),
      email: patch.email.trim(),
      phoneNumber: patch.phoneNumber.trim(),
      updatedAt: new Date().toISOString(),
      updatedBy: actor.email || 'super_admin'
    };

    if (this.hasActiveAuthToken()) {
      const res = await fetch(`/api/v1/server/landing-footer/${encodeURIComponent(appKey)}`, {
        method: 'PUT',
        headers: this.getAuthHeaders(),
        body: JSON.stringify(patch)
      });
      const json = await res.json().catch(() => ({}));
      if (res.status === 401 || res.status === 403) {
        throw new Error(json.error || 'Access denied: Only Curriculum Server Super Admin can update platform landing page footers.');
      }
      if (res.ok && json.success && json.data) {
        writeStorage(`${PLATFORM_FOOTER_STORAGE_PREFIX}${appKey}`, json.data);
        emitBrowserEvent(PLATFORM_FOOTER_EVENT, json.data);
        return { config: json.data as LandingFooterConfig, syncedToServer: true };
      }
    }

    writeStorage(`${PLATFORM_FOOTER_STORAGE_PREFIX}${appKey}`, nextLocal);
    emitBrowserEvent(PLATFORM_FOOTER_EVENT, nextLocal);
    return { config: nextLocal, syncedToServer: false };
  }

  public async resetPlatformFooter(
    appKey: LandingFooterAppKey,
    actorContext?: HomepageClientActorContext
  ): Promise<LandingFooterConfig> {
    const actor = this.resolveClientActor(undefined, actorContext);
    if (!isSuperAdminRole(actor.role)) {
      throw new Error('Access denied: Only Curriculum Server Super Admin can reset platform landing page footers.');
    }

    const defaults = createDefaultLandingFooter(appKey);
    if (this.hasActiveAuthToken()) {
      const res = await this.updatePlatformFooter(
        appKey,
        {
          copyrightText: defaults.copyrightText,
          institutionalAddress: defaults.institutionalAddress,
          email: defaults.email,
          phoneNumber: defaults.phoneNumber
        },
        actorContext
      );
      return res.config;
    }
    removeStorage(`${PLATFORM_FOOTER_STORAGE_PREFIX}${appKey}`);
    emitBrowserEvent(PLATFORM_FOOTER_EVENT, defaults);
    return defaults;
  }

  public subscribePlatformFooter(
    appKey: LandingFooterAppKey,
    listener: (config: LandingFooterConfig) => void
  ): () => void {
    if (typeof window === 'undefined') return () => {};
    const onCustom = (e: Event) => {
      const detail = (e as CustomEvent<LandingFooterConfig>).detail;
      if (detail && detail.appKey === appKey) {
        listener(detail);
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === `${PLATFORM_FOOTER_STORAGE_PREFIX}${appKey}` && e.newValue) {
        try {
          listener(JSON.parse(e.newValue) as LandingFooterConfig);
        } catch {
          // Ignore malformed external storage
        }
      }
    };
    window.addEventListener(PLATFORM_FOOTER_EVENT, onCustom);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(PLATFORM_FOOTER_EVENT, onCustom);
      window.removeEventListener('storage', onStorage);
    };
  }

  // ---------------------------------------------------------------------------
  // PUBLIC & GENERATOR INSTANCE ENDPOINTS
  // ---------------------------------------------------------------------------
  public async getTemplates(): Promise<HomepageTemplateDefinition[]> {
    const res = await fetch('/api/v1/homepage/templates');
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to load templates');
    return json.data;
  }

  public async resolveDomain(domain: string): Promise<string | null> {
    const res = await fetch(`/api/v1/homepage/resolve?domain=${encodeURIComponent(domain)}`);
    const json = await res.json();
    return json.data?.resolvedInstanceId || null;
  }

  public async getProvisionedInstances(): Promise<ProvisionedInstanceSummary[]> {
    const fallback = buildFallbackInstances();
    try {
      const res = await fetch('/api/v1/homepage/instances');
      if (res.ok) {
        const json = await res.json();
        if (json.success && Array.isArray(json.data) && json.data.length > 0) {
          const map = new Map<string, ProvisionedInstanceSummary>();
          for (const item of json.data as ProvisionedInstanceSummary[]) {
            const override = readStorage<HomepageConfiguration>(`${INSTANCE_HOMEPAGE_OVERRIDE_PREFIX}${item.instanceId}`);
            if (override && Date.parse(override.updatedAt) > Date.parse(item.updatedAt)) {
              map.set(item.instanceId, {
                ...item,
                templateId: override.templateId,
                versionNumber: override.versionNumber,
                updatedAt: override.updatedAt,
                copyrightText: override.contact.copyrightText || item.copyrightText,
                institutionalAddress: formatFooterAddress(override.contact) || item.institutionalAddress,
                email: override.contact.primaryEmail || item.email,
                phoneNumber: override.contact.primaryPhone || item.phoneNumber
              });
            } else {
              map.set(item.instanceId, item);
            }
          }
          for (const item of fallback) {
            if (!map.has(item.instanceId)) {
              map.set(item.instanceId, item);
            }
          }
          return Array.from(map.values());
        }
      }
    } catch {
      // Fallback to tenant registry list when backend is unavailable
    }
    return fallback;
  }

  public async getPublicHomepage(instanceIdOrDomain: string): Promise<HomepageConfiguration | null> {
    const localOverride = readStorage<HomepageConfiguration>(`${INSTANCE_HOMEPAGE_OVERRIDE_PREFIX}${instanceIdOrDomain}`);
    try {
      const res = await fetch(`/api/v1/homepage/instance/${encodeURIComponent(instanceIdOrDomain)}`);
      if (res.status === 404) {
        return localOverride;
      }
      const json = await res.json();
      if (json.success && json.data) {
        const remote = json.data as HomepageConfiguration;
        if (localOverride && Date.parse(localOverride.updatedAt) > Date.parse(remote.updatedAt)) {
          return localOverride;
        }
        return remote;
      }
    } catch {
      if (localOverride) return localOverride;
    }

    if (localOverride) return localOverride;
    const matchTenant = [...INITIAL_PROVISIONED_TENANTS, ...INITIAL_CLONED_TENANTS].find(
      t => t.id === instanceIdOrDomain || t.schoolSlug === instanceIdOrDomain || t.customDomain === instanceIdOrDomain || t.subdomain === instanceIdOrDomain
    );
    if (matchTenant) {
      return createDefaultPresetConfiguration(
        matchTenant.id,
        matchTenant.id,
        matchTenant.schoolSlug,
        matchTenant.schoolName,
        'secondary_school',
        'premium_academic',
        matchTenant.customDomain || matchTenant.subdomain
      );
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // ADMIN HOMEPAGE, FOOTER EDITING & PROPRIETOR APPROVAL WORKFLOW
  // ---------------------------------------------------------------------------
  public async getAdminHomepage(
    instanceId: string,
    actorContext?: HomepageClientActorContext
  ): Promise<{
    published: HomepageConfiguration | null;
    draft: HomepageConfiguration | null;
    versions: HomepageVersionRecord[];
    pendingApprovals?: HomepagePendingApproval[];
    accessPolicy?: SchoolHomepageAccessPolicy;
  }> {
    if (this.hasActiveAuthToken()) {
      const res = await unifiedApiClient.get<{
        published: HomepageConfiguration | null;
        draft: HomepageConfiguration | null;
        versions: HomepageVersionRecord[];
        pendingApprovals?: HomepagePendingApproval[];
        accessPolicy?: SchoolHomepageAccessPolicy;
      }>(`/api/v1/server/homepage/${encodeURIComponent(instanceId)}`, 'school_flow');

      if (res.success && res.data) return res.data;

      const cpRes = await unifiedApiClient.get<{
        published: HomepageConfiguration | null;
        draft: HomepageConfiguration | null;
        versions: HomepageVersionRecord[];
        pendingApprovals?: HomepagePendingApproval[];
        accessPolicy?: SchoolHomepageAccessPolicy;
      }>(`/api/v1/server/homepage/${encodeURIComponent(instanceId)}`, 'control_plane');
      if (cpRes.success && cpRes.data) return cpRes.data;
    }

    const publicConfig = await this.getPublicHomepage(instanceId);
    const localDraft = readStorage<HomepageConfiguration>(`${INSTANCE_DRAFT_PREFIX}${instanceId}`);
    const actor = this.resolveClientActor(instanceId, actorContext);
    const accessPolicy = evaluateSchoolHomepageAccess({
      role: actor.role,
      email: actor.email,
      assignedAdminRoles: actor.assignedAdminRoles,
      isProprietorDoublingAsPrincipal: actor.isProprietorDoublingAsPrincipal
    });

    if (publicConfig) {
      const draftCopy: HomepageConfiguration = localDraft
        ? JSON.parse(JSON.stringify(localDraft))
        : JSON.parse(JSON.stringify(publicConfig));
      return {
        published: publicConfig,
        draft: draftCopy,
        versions: [
          {
            versionId: `ver_${publicConfig.instanceId}_${publicConfig.versionNumber}`,
            instanceId: publicConfig.instanceId,
            versionNumber: publicConfig.versionNumber,
            configurationSnapshot: JSON.parse(JSON.stringify(publicConfig)),
            publishedBy: publicConfig.updatedBy || 'system_bootstrap',
            publishedAt: publicConfig.publishedAt || publicConfig.updatedAt,
            changelog: 'Active baseline configuration'
          }
        ],
        pendingApprovals: readLocalPendingApprovals(instanceId),
        accessPolicy
      };
    }

    throw new Error('Failed to fetch homepage configuration');
  }

  public async saveDraft(
    instanceId: string,
    draftData: Partial<HomepageConfiguration>,
    actorContext?: HomepageClientActorContext
  ): Promise<HomepageConfiguration> {
    if (this.hasActiveAuthToken()) {
      const res = await fetch(`/api/v1/server/homepage/${encodeURIComponent(instanceId)}/draft`, {
        method: 'PUT',
        headers: this.getAuthHeaders(),
        body: JSON.stringify(draftData)
      });
      const json = await res.json().catch(() => ({}));
      if (res.status === 401 || res.status === 403) {
        throw new Error(json.error || 'Not authorized to save homepage draft');
      }
      if (res.ok && json.success && json.data) {
        writeStorage(`${INSTANCE_DRAFT_PREFIX}${instanceId}`, json.data);
        return json.data;
      }
    }

    const actor = this.resolveClientActor(instanceId, actorContext);
    const policy = evaluateSchoolHomepageAccess({
      role: actor.role,
      email: actor.email,
      assignedAdminRoles: actor.assignedAdminRoles,
      isProprietorDoublingAsPrincipal: actor.isProprietorDoublingAsPrincipal
    });
    if (!policy.canEditInstanceLandingPage) {
      throw new Error(policy.denialReason || 'Access denied: Only School Proprietor or ICT staff can edit this landing page.');
    }

    const existing = await this.getPublicHomepage(instanceId);
    if (!existing) {
      throw new Error(`No instance found for '${instanceId}'`);
    }
    const localDraft: HomepageConfiguration = {
      ...existing,
      ...draftData,
      instanceId: existing.instanceId,
      tenantId: existing.tenantId,
      status: 'draft',
      updatedAt: new Date().toISOString(),
      updatedBy: actor.email || actor.userId
    };
    // Keep drafts strictly separate from live public cache so unapproved edits never leak publicly
    writeStorage(`${INSTANCE_DRAFT_PREFIX}${instanceId}`, localDraft);
    return localDraft;
  }

  public async updateInstanceFooter(
    instanceId: string,
    patch: FooterEditableFields,
    actorContext?: HomepageClientActorContext
  ): Promise<InstanceMutationResult> {
    const cleanPatch: FooterEditableFields = {
      copyrightText: patch.copyrightText.trim(),
      institutionalAddress: patch.institutionalAddress.trim(),
      email: patch.email.trim(),
      phoneNumber: patch.phoneNumber.trim()
    };

    if (this.hasActiveAuthToken()) {
      const res = await fetch(`/api/v1/server/homepage/${encodeURIComponent(instanceId)}/footer`, {
        method: 'PATCH',
        headers: this.getAuthHeaders(),
        body: JSON.stringify(cleanPatch)
      });
      const json = await res.json().catch(() => ({}));
      if (res.status === 401 || res.status === 403) {
        throw new Error(json.error || 'Not authorized to update institutional footer');
      }
      if (res.status === 202 || json.pendingApproval) {
        return {
          config: json.data as HomepageConfiguration,
          syncedToServer: true,
          pendingApproval: true,
          approval: json.approval as HomepagePendingApproval | undefined,
          message: json.message || 'Footer edit submitted for Proprietor approval before publication.'
        };
      }
      if (res.ok && json.success && json.data) {
        writeStorage(`${INSTANCE_HOMEPAGE_OVERRIDE_PREFIX}${instanceId}`, json.data);
        emitBrowserEvent(INSTANCE_FOOTER_EVENT, json.data);
        return {
          config: json.data as HomepageConfiguration,
          syncedToServer: true,
          pendingApproval: false
        };
      }
    }

    const actor = this.resolveClientActor(instanceId, actorContext);
    const policy = evaluateSchoolHomepageAccess({
      role: actor.role,
      email: actor.email,
      assignedAdminRoles: actor.assignedAdminRoles,
      isProprietorDoublingAsPrincipal: actor.isProprietorDoublingAsPrincipal
    });
    if (!policy.canEditInstanceFooter) {
      throw new Error(policy.denialReason || 'Access denied: Only School Proprietor and ICT staff can edit school footers.');
    }

    const existing = (await this.getPublicHomepage(instanceId)) ||
      createDefaultPresetConfiguration(instanceId, instanceId, instanceId, instanceId, 'secondary_school', 'premium_academic');

    const proposedConfig: HomepageConfiguration = {
      ...existing,
      contact: {
        ...existing.contact,
        addressText: cleanPatch.institutionalAddress,
        city: '',
        state: '',
        primaryEmail: cleanPatch.email,
        primaryPhone: cleanPatch.phoneNumber,
        copyrightText: cleanPatch.copyrightText
      },
      updatedAt: new Date().toISOString(),
      updatedBy: actor.email || actor.userId
    };

    if (policy.requiresProprietorApproval) {
      const approval: HomepagePendingApproval = {
        approvalId: `hp_appr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        instanceId,
        tenantId: existing.tenantId,
        changeType: 'footer_edit',
        status: 'pending_proprietor_approval',
        submittedByRole: actor.role || 'ict_system_admin',
        submittedByEmail: actor.email || actor.userId,
        submittedAt: new Date().toISOString(),
        summary: 'ICT staff footer update awaiting School Proprietor approval',
        proposedFooter: cleanPatch,
        proposedConfiguration: proposedConfig
      };
      const nextQueue = [approval, ...readLocalPendingApprovals(instanceId)];
      writeLocalPendingApprovals(instanceId, nextQueue);
      return {
        config: existing,
        syncedToServer: false,
        pendingApproval: true,
        approval,
        message: 'Footer edit submitted for Proprietor approval. Live public footer remains unchanged until approved.'
      };
    }

    const publishedLocal: HomepageConfiguration = {
      ...proposedConfig,
      status: 'published',
      versionNumber: (existing.versionNumber || 1) + 1,
      publishedAt: new Date().toISOString()
    };
    writeStorage(`${INSTANCE_HOMEPAGE_OVERRIDE_PREFIX}${instanceId}`, publishedLocal);
    emitBrowserEvent(INSTANCE_FOOTER_EVENT, publishedLocal);
    return {
      config: publishedLocal,
      syncedToServer: false,
      pendingApproval: false
    };
  }

  public async publishHomepage(
    instanceId: string,
    changelog: string,
    draftSnapshot?: HomepageConfiguration,
    actorContext?: HomepageClientActorContext
  ): Promise<InstanceMutationResult> {
    if (this.hasActiveAuthToken()) {
      if (draftSnapshot) {
        await this.saveDraft(instanceId, draftSnapshot, actorContext);
      }
      const res = await fetch(`/api/v1/server/homepage/${encodeURIComponent(instanceId)}/publish`, {
        method: 'POST',
        headers: this.getAuthHeaders(),
        body: JSON.stringify({ changelog })
      });
      const json = await res.json().catch(() => ({}));
      if (res.status === 401 || res.status === 403) {
        throw new Error(json.error || 'Not authorized to publish school landing page');
      }
      if (res.status === 202 || json.pendingApproval) {
        return {
          config: json.data as HomepageConfiguration,
          syncedToServer: true,
          pendingApproval: true,
          approval: json.approval as HomepagePendingApproval | undefined,
          message: json.message || 'Landing page edit submitted for Proprietor approval before publication.'
        };
      }
      if (res.ok && json.success && json.data) {
        writeStorage(`${INSTANCE_HOMEPAGE_OVERRIDE_PREFIX}${instanceId}`, json.data);
        emitBrowserEvent(INSTANCE_FOOTER_EVENT, json.data);
        return {
          config: json.data as HomepageConfiguration,
          syncedToServer: true,
          pendingApproval: false
        };
      }
    }

    const actor = this.resolveClientActor(instanceId, actorContext);
    const policy = evaluateSchoolHomepageAccess({
      role: actor.role,
      email: actor.email,
      assignedAdminRoles: actor.assignedAdminRoles,
      isProprietorDoublingAsPrincipal: actor.isProprietorDoublingAsPrincipal
    });
    if (!policy.canEditInstanceLandingPage) {
      throw new Error(policy.denialReason || 'Access denied: Only School Proprietor and ICT staff can edit this landing page.');
    }

    const existing = await this.getPublicHomepage(instanceId);
    const base = draftSnapshot || readStorage<HomepageConfiguration>(`${INSTANCE_DRAFT_PREFIX}${instanceId}`) || existing;
    if (!base) {
      throw new Error('Failed to publish homepage');
    }

    if (policy.requiresProprietorApproval) {
      const approval: HomepagePendingApproval = {
        approvalId: `hp_appr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        instanceId,
        tenantId: base.tenantId,
        changeType: 'landing_page_edit',
        status: 'pending_proprietor_approval',
        submittedByRole: actor.role || 'ict_system_admin',
        submittedByEmail: actor.email || actor.userId,
        submittedAt: new Date().toISOString(),
        summary: changelog || 'ICT staff landing page edit awaiting School Proprietor approval',
        proposedConfiguration: JSON.parse(JSON.stringify(base))
      };
      const nextQueue = [approval, ...readLocalPendingApprovals(instanceId)];
      writeLocalPendingApprovals(instanceId, nextQueue);
      return {
        config: existing || base,
        syncedToServer: false,
        pendingApproval: true,
        approval,
        message: 'Landing page changes submitted for Proprietor approval. Live public page remains unchanged until approved.'
      };
    }

    const publishedLocal: HomepageConfiguration = {
      ...base,
      status: 'published',
      versionNumber: ((existing?.versionNumber || base.versionNumber || 1)) + 1,
      publishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      updatedBy: actor.email || actor.userId
    };
    writeStorage(`${INSTANCE_HOMEPAGE_OVERRIDE_PREFIX}${instanceId}`, publishedLocal);
    removeStorage(`${INSTANCE_DRAFT_PREFIX}${instanceId}`);
    emitBrowserEvent(INSTANCE_FOOTER_EVENT, publishedLocal);
    return {
      config: publishedLocal,
      syncedToServer: false,
      pendingApproval: false
    };
  }

  public async getPendingApprovals(
    instanceId: string
  ): Promise<{ approvals: HomepagePendingApproval[]; accessPolicy?: SchoolHomepageAccessPolicy }> {
    if (this.hasActiveAuthToken()) {
      const res = await fetch(`/api/v1/server/homepage/${encodeURIComponent(instanceId)}/pending-approvals`, {
        headers: this.getAuthHeaders()
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success && json.data) {
        const approvals = Array.isArray(json.data)
          ? (json.data as HomepagePendingApproval[])
          : ((json.data.approvals || []) as HomepagePendingApproval[]);
        return {
          approvals,
          accessPolicy: (!Array.isArray(json.data) ? json.data.accessPolicy : undefined) as SchoolHomepageAccessPolicy | undefined
        };
      }
    }
    return { approvals: readLocalPendingApprovals(instanceId) };
  }

  public async approvePendingChange(
    instanceId: string,
    approvalId: string,
    reviewNotes?: string,
    actorContext?: HomepageClientActorContext
  ): Promise<{ approval: HomepagePendingApproval; published: HomepageConfiguration }> {
    if (this.hasActiveAuthToken()) {
      const res = await fetch(
        `/api/v1/server/homepage/${encodeURIComponent(instanceId)}/approvals/${encodeURIComponent(approvalId)}/approve`,
        {
          method: 'POST',
          headers: this.getAuthHeaders(),
          body: JSON.stringify({ reviewNotes })
        }
      );
      const json = await res.json().catch(() => ({}));
      if (res.status === 401 || res.status === 403) {
        throw new Error(json.error || 'Only the School Proprietor (or Principal doubling as Proprietor) can approve pending changes.');
      }
      const published = (json.data?.published || json.data) as HomepageConfiguration | undefined;
      const approval = (json.approval || json.data?.approval) as HomepagePendingApproval | undefined;
      if (res.ok && json.success && published && approval) {
        writeStorage(`${INSTANCE_HOMEPAGE_OVERRIDE_PREFIX}${instanceId}`, published);
        emitBrowserEvent(INSTANCE_FOOTER_EVENT, published);
        return { approval, published };
      }
      throw new Error(json.error || 'Failed to approve pending change');
    }

    const actor = this.resolveClientActor(instanceId, actorContext);
    const policy = evaluateSchoolHomepageAccess({
      role: actor.role,
      email: actor.email,
      assignedAdminRoles: actor.assignedAdminRoles,
      isProprietorDoublingAsPrincipal: actor.isProprietorDoublingAsPrincipal
    });
    if (!policy.canApprovePendingChanges) {
      throw new Error('Only the School Proprietor (or Principal doubling as Proprietor) can approve and publish ICT edits.');
    }

    const queue = readLocalPendingApprovals(instanceId);
    const idx = queue.findIndex(item => item.approvalId === approvalId);
    if (idx === -1) throw new Error('Pending approval request not found');
    const target = queue[idx];
    if (target.status !== 'pending_proprietor_approval') {
      throw new Error(`Approval request has already been ${target.status}`);
    }

    const existing = await this.getPublicHomepage(instanceId);
    const baseConfig = target.proposedConfiguration || existing;
    if (!baseConfig) {
      throw new Error('No configuration snapshot available to publish');
    }
    const published: HomepageConfiguration = {
      ...baseConfig,
      ...(target.proposedFooter
        ? {
            contact: {
              ...baseConfig.contact,
              addressText: target.proposedFooter.institutionalAddress,
              city: '',
              state: '',
              primaryEmail: target.proposedFooter.email,
              primaryPhone: target.proposedFooter.phoneNumber,
              copyrightText: target.proposedFooter.copyrightText
            }
          }
        : {}),
      status: 'published',
      versionNumber: (existing?.versionNumber || baseConfig.versionNumber || 1) + 1,
      publishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      updatedBy: actor.email || actor.userId
    };

    const updatedApproval: HomepagePendingApproval = {
      ...target,
      status: 'approved',
      reviewedByEmail: actor.email || actor.userId,
      reviewedByRole: actor.role,
      reviewedAt: new Date().toISOString(),
      reviewNotes
    };

    queue[idx] = updatedApproval;
    writeLocalPendingApprovals(instanceId, queue);
    writeStorage(`${INSTANCE_HOMEPAGE_OVERRIDE_PREFIX}${instanceId}`, published);
    removeStorage(`${INSTANCE_DRAFT_PREFIX}${instanceId}`);
    emitBrowserEvent(INSTANCE_FOOTER_EVENT, published);

    return { approval: updatedApproval, published };
  }

  public async rejectPendingChange(
    instanceId: string,
    approvalId: string,
    reviewNotes?: string,
    actorContext?: HomepageClientActorContext
  ): Promise<HomepagePendingApproval> {
    if (this.hasActiveAuthToken()) {
      const res = await fetch(
        `/api/v1/server/homepage/${encodeURIComponent(instanceId)}/approvals/${encodeURIComponent(approvalId)}/reject`,
        {
          method: 'POST',
          headers: this.getAuthHeaders(),
          body: JSON.stringify({ reviewNotes })
        }
      );
      const json = await res.json().catch(() => ({}));
      if (res.status === 401 || res.status === 403) {
        throw new Error(json.error || 'Only the School Proprietor (or Principal doubling as Proprietor) can reject pending changes.');
      }
      const rejectedApproval = (json.approval || json.data) as HomepagePendingApproval | undefined;
      if (res.ok && json.success && rejectedApproval) {
        return rejectedApproval;
      }
      throw new Error(json.error || 'Failed to reject pending change');
    }

    const actor = this.resolveClientActor(instanceId, actorContext);
    const policy = evaluateSchoolHomepageAccess({
      role: actor.role,
      email: actor.email,
      assignedAdminRoles: actor.assignedAdminRoles,
      isProprietorDoublingAsPrincipal: actor.isProprietorDoublingAsPrincipal
    });
    if (!policy.canApprovePendingChanges) {
      throw new Error('Only the School Proprietor (or Principal doubling as Proprietor) can reject ICT edits.');
    }

    const queue = readLocalPendingApprovals(instanceId);
    const idx = queue.findIndex(item => item.approvalId === approvalId);
    if (idx === -1) throw new Error('Pending approval request not found');
    const target = queue[idx];
    if (target.status !== 'pending_proprietor_approval') {
      throw new Error(`Approval request has already been ${target.status}`);
    }

    const updatedApproval: HomepagePendingApproval = {
      ...target,
      status: 'rejected',
      reviewedByEmail: actor.email || actor.userId,
      reviewedByRole: actor.role,
      reviewedAt: new Date().toISOString(),
      reviewNotes
    };

    queue[idx] = updatedApproval;
    writeLocalPendingApprovals(instanceId, queue);
    return updatedApproval;
  }

  public async setProprietorDoublesAsPrincipal(
    instanceId: string,
    isProprietorAlsoPrincipal: boolean,
    actorContext?: HomepageClientActorContext
  ): Promise<{ isProprietorAlsoPrincipal: boolean }> {
    if (this.hasActiveAuthToken()) {
      const res = await fetch(
        `/api/v1/server/homepage/${encodeURIComponent(instanceId)}/proprietor-principal-role`,
        {
          method: 'PUT',
          headers: this.getAuthHeaders(),
          body: JSON.stringify({ isProprietorAlsoPrincipal })
        }
      );
      const json = await res.json().catch(() => ({}));
      if (res.status === 401 || res.status === 403) {
        throw new Error(json.error || 'Only the School Proprietor or Super Admin can update this setting.');
      }
      if (res.ok && json.success) {
        setLocalProprietorDoublesAsPrincipal(instanceId, isProprietorAlsoPrincipal);
        return { isProprietorAlsoPrincipal };
      }
    }

    const actor = this.resolveClientActor(instanceId, actorContext);
    const policy = evaluateSchoolHomepageAccess({
      role: actor.role,
      email: actor.email,
      assignedAdminRoles: actor.assignedAdminRoles,
      isProprietorDoublingAsPrincipal: actor.isProprietorDoublingAsPrincipal
    });
    if (!policy.canApprovePendingChanges && !isSuperAdminRole(actor.role)) {
      throw new Error('Only the School Proprietor or Super Admin can update the Proprietor-as-Principal designation.');
    }
    setLocalProprietorDoublesAsPrincipal(instanceId, isProprietorAlsoPrincipal);
    return { isProprietorAlsoPrincipal };
  }

  public async rollbackVersion(
    instanceId: string,
    targetVersionNumber: number,
    actorContext?: HomepageClientActorContext
  ): Promise<HomepageConfiguration> {
    const actor = this.resolveClientActor(instanceId, actorContext);
    const policy = evaluateSchoolHomepageAccess({
      role: actor.role,
      email: actor.email,
      assignedAdminRoles: actor.assignedAdminRoles,
      isProprietorDoublingAsPrincipal: actor.isProprietorDoublingAsPrincipal
    });
    if (!policy.canApprovePendingChanges) {
      throw new Error('Only the School Proprietor (or Principal doubling as Proprietor) can rollback published landing pages.');
    }

    const res = await unifiedApiClient.post<HomepageConfiguration>(
      `/api/v1/server/homepage/${encodeURIComponent(instanceId)}/rollback`,
      { targetVersionNumber },
      'school_flow'
    );
    if (res.data) return res.data;
    const cpRes = await unifiedApiClient.post<HomepageConfiguration>(
      `/api/v1/server/homepage/${encodeURIComponent(instanceId)}/rollback`,
      { targetVersionNumber },
      'control_plane'
    );
    if (!cpRes.data) throw new Error(res.error || cpRes.error || 'Failed to rollback homepage');
    return cpRes.data;
  }

  // =========================================================================
  // CENTRAL WEBSITE MANAGEMENT (CURRICULUM SERVER & CURRICULUM FLOW)
  // =========================================================================

  public async getPublicCentralWebsite(siteKey: CentralWebsiteKey): Promise<CentralWebsiteConfiguration> {
    try {
      const res = await fetch(`/api/v1/websites/public/${encodeURIComponent(siteKey)}`);
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success && json.data) {
        const cfg = json.data as CentralWebsiteConfiguration;
        if (cfg.footer) {
          writeStorage(`${PLATFORM_FOOTER_STORAGE_PREFIX}${siteKey}`, cfg.footer);
        }
        return cfg;
      }
    } catch {
      // Fallback cleanly to canonical default configuration when offline
    }
    return createDefaultCentralWebsiteConfig(siteKey);
  }

  public subscribeCentralWebsite(
    siteKey: CentralWebsiteKey,
    listener: (config: CentralWebsiteConfiguration) => void
  ): () => void {
    if (typeof window === 'undefined') return () => {};
    const eventName = `cs_central_website_updated_${siteKey}`;
    const handler = (ev: Event) => {
      const custom = ev as CustomEvent<CentralWebsiteConfiguration>;
      if (custom.detail) listener(custom.detail);
    };
    window.addEventListener(eventName, handler);
    return () => window.removeEventListener(eventName, handler);
  }

  public async listCentralWebsites(): Promise<CentralWebsiteSummary[]> {
    const res = await unifiedApiClient.get<CentralWebsiteSummary[]>('/api/v1/server/websites', 'control_plane');
    if (res.success && Array.isArray(res.data)) {
      return res.data;
    }
    throw new Error(res.error || 'Unable to load central websites. Confirm Control Plane authentication and permissions.');
  }

  public async getCentralWebsiteAdmin(siteKey: CentralWebsiteKey): Promise<CentralWebsiteAdminPayload> {
    const res = await unifiedApiClient.get<CentralWebsiteAdminPayload>(
      `/api/v1/server/websites/${encodeURIComponent(siteKey)}`,
      'control_plane'
    );
    if (res.success && res.data) {
      return res.data;
    }
    throw new Error(res.error || `Unable to load central website '${siteKey}'.`);
  }

  public async saveCentralWebsiteDraft(
    siteKey: CentralWebsiteKey,
    draftPatch: Partial<CentralWebsiteConfiguration> & { expectedDraftRevision?: number }
  ): Promise<CentralWebsiteConfiguration> {
    const res = await fetch(`/api/v1/server/websites/${encodeURIComponent(siteKey)}/draft`, {
      method: 'PUT',
      headers: this.getAuthHeaders(),
      body: JSON.stringify(draftPatch)
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && json.success && json.data) {
      return json.data as CentralWebsiteConfiguration;
    }
    throw new Error(json.error || `Failed to save draft for '${siteKey}'.`);
  }

  public async publishCentralWebsite(
    siteKey: CentralWebsiteKey,
    options?: {
      publishNote?: string;
      expectedPublishedVersion?: number;
      expectedDraftRevision?: number;
      requirePublisherSeparation?: boolean;
    }
  ): Promise<CentralWebsiteConfiguration> {
    const res = await unifiedApiClient.post<CentralWebsiteConfiguration>(
      `/api/v1/server/websites/${encodeURIComponent(siteKey)}/publish`,
      options || {},
      'control_plane'
    );
    if (res.success && res.data) {
      if (res.data.footer) {
        writeStorage(`${PLATFORM_FOOTER_STORAGE_PREFIX}${siteKey}`, res.data.footer);
        emitBrowserEvent(PLATFORM_FOOTER_EVENT, res.data.footer);
      }
      emitBrowserEvent(`cs_central_website_updated_${siteKey}`, res.data);
      return res.data;
    }
    throw new Error(res.error || `Failed to publish '${siteKey}'.`);
  }

  public async submitCentralWebsiteForApproval(
    siteKey: CentralWebsiteKey,
    summary: string
  ): Promise<CentralWebsiteApprovalRecord> {
    const res = await unifiedApiClient.post<CentralWebsiteApprovalRecord>(
      `/api/v1/server/websites/${encodeURIComponent(siteKey)}/approvals/submit`,
      { summary },
      'control_plane'
    );
    if (res.success && res.data) {
      return res.data;
    }
    throw new Error(res.error || `Failed to submit '${siteKey}' draft for review.`);
  }

  public async rollbackCentralWebsite(
    siteKey: CentralWebsiteKey,
    targetVersionNumber: number,
    note?: string
  ): Promise<CentralWebsiteConfiguration> {
    const res = await unifiedApiClient.post<CentralWebsiteConfiguration>(
      `/api/v1/server/websites/${encodeURIComponent(siteKey)}/rollback`,
      { targetVersionNumber, note },
      'control_plane'
    );
    if (res.success && res.data) {
      if (res.data.footer) {
        writeStorage(`${PLATFORM_FOOTER_STORAGE_PREFIX}${siteKey}`, res.data.footer);
        emitBrowserEvent(PLATFORM_FOOTER_EVENT, res.data.footer);
      }
      emitBrowserEvent(`cs_central_website_updated_${siteKey}`, res.data);
      return res.data;
    }
    throw new Error(res.error || `Failed to roll back '${siteKey}' to version v${targetVersionNumber}.`);
  }

  public async registerCentralWebsiteMedia(
    siteKey: CentralWebsiteKey,
    input: {
      assetKind: WebsiteMediaAssetKind;
      fileName: string;
      mimeType: string;
      byteSize: number;
      storageObjectKey: string;
      publicUrl: string;
    }
  ): Promise<WebsiteMediaAssetRecord> {
    const res = await unifiedApiClient.post<WebsiteMediaAssetRecord>(
      `/api/v1/server/websites/${encodeURIComponent(siteKey)}/media`,
      input,
      'control_plane'
    );
    if (res.success && res.data) {
      return res.data;
    }
    throw new Error(res.error || `Failed to register media asset for '${siteKey}'.`);
  }
}

export const homepageClient = HomepageClient.getInstance();

