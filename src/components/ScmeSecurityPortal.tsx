import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  FileText,
  KeyRound,
  Layers,
  Lock,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  X
} from 'lucide-react';
import {
  scmeClient,
  type ScmeAccessEventItem,
  type ScmeAccessPolicyItem,
  type ScmeApprovalItem,
  type ScmeAuditEventItem,
  type ScmeCredentialItem,
  type ScmeDashboardSummaryData,
  type ScmeDependencyItem,
  type ScmeExpiryMonitoringData,
  type ScmeIntegrationItem,
  type ScmeOperationItem,
  type ScmeReadinessData,
  type ScmeRotationPolicyItem,
  type ScmeSecurityAlertItem,
  type ScmeVersionItem
} from '../services/scmeClient';

type ScmePortalSection =
  | 'overview'
  | 'inventory'
  | 'register'
  | 'rotations'
  | 'approvals'
  | 'policies'
  | 'integrations'
  | 'audit';

type AuditSubTab = 'ledger' | 'access_events' | 'alerts';

function statusTextStyle(status: string): string {
  switch (status.toLowerCase()) {
    case 'active':
    case 'ready':
    case 'healthy':
    case 'verified':
    case 'completed':
    case 'allowed':
    case 'success':
      return 'text-emerald-400';
    case 'validated':
    case 'previous':
    case 'staging':
      return 'text-sky-400';
    case 'rotating':
    case 'degraded':
    case 'expiring_soon':
    case 'rotation_due':
    case 'suspended':
    case 'medium':
      return 'text-amber-400';
    case 'revoked':
    case 'expired':
    case 'not_ready':
    case 'denied':
    case 'blocked':
    case 'failed':
    case 'rolled_back':
    case 'critical':
    case 'high':
      return 'text-rose-400';
    default:
      return 'text-slate-400';
  }
}

export const ScmeSecurityPortal: React.FC = () => {
  const [section, setSection] = useState<ScmePortalSection>('overview');
  const [auditSubTab, setAuditSubTab] = useState<AuditSubTab>('ledger');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionBanner, setActionBanner] = useState<string | null>(null);

  const [readiness, setReadiness] = useState<ScmeReadinessData | null>(null);
  const [dashboard, setDashboard] = useState<ScmeDashboardSummaryData | null>(null);
  const [expiryMonitoring, setExpiryMonitoring] = useState<ScmeExpiryMonitoringData | null>(null);
  const [credentials, setCredentials] = useState<ScmeCredentialItem[]>([]);
  const [integrations, setIntegrations] = useState<ScmeIntegrationItem[]>([]);
  const [accessPolicies, setAccessPolicies] = useState<ScmeAccessPolicyItem[]>([]);
  const [rotationPolicies, setRotationPolicies] = useState<ScmeRotationPolicyItem[]>([]);
  const [approvals, setApprovals] = useState<ScmeApprovalItem[]>([]);
  const [alerts, setAlerts] = useState<ScmeSecurityAlertItem[]>([]);
  const [auditEvents, setAuditEvents] = useState<ScmeAuditEventItem[]>([]);
  const [accessEvents, setAccessEvents] = useState<ScmeAccessEventItem[]>([]);
  const [operations, setOperations] = useState<ScmeOperationItem[]>([]);

  // Credential Detail & Version History drawer state
  const [detailLoading, setDetailLoading] = useState(false);
  const [credentialDetail, setCredentialDetail] = useState<{
    credential: ScmeCredentialItem;
    versions: ScmeVersionItem[];
    recentOperations: ScmeOperationItem[];
    dependencies: ScmeDependencyItem[];
  } | null>(null);
  const [depForm, setDepForm] = useState({
    consumingService: '',
    dependencyType: 'runtime_service',
    criticality: 'high',
    notes: ''
  });

  // Inventory filters
  const [searchTerm, setSearchTerm] = useState('');
  const [envFilter, setEnvFilter] = useState<string>('ALL');
  const [classFilter, setClassFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');

  // Registration form (transient secret input scrubbed immediately on submit)
  const [regForm, setRegForm] = useState({
    credentialName: '',
    displayName: '',
    credentialType: 'api_key',
    ownerClassification: 'PLATFORM',
    ownerIdentifier: 'unified-backend',
    ownerTeam: 'Platform Security Engineering',
    tenantId: '',
    consumingService: 'unified-backend',
    environment: 'STAGING',
    storageBackend: 'server_secret_vault',
    originMode: 'internally_generated',
    secretValue: '',
    rotationPolicyId: '',
    expiresAt: '',
    purpose: '',
    autoValidateAndActivate: true
  });

  // Access policy form (NO hardcoded GCP project or service account)
  const [policyForm, setPolicyForm] = useState({
    policyName: '',
    consumingService: '',
    workloadIdentity: '',
    ownerClassification: 'PLATFORM',
    environment: 'STAGING',
    allowedPurposes: 'runtime_gateway_auth',
    requirePiam: false,
    maxLeaseSeconds: 300
  });

  // Rotation policy form
  const [rotPolicyForm, setRotPolicyForm] = useState({
    policyName: '',
    credentialType: 'api_key',
    environment: 'STAGING',
    rotationIntervalDays: 90,
    overlapWindowSeconds: 1800,
    strategy: 'overlapping',
    requirePiamApproval: true,
    requireProviderValidation: true,
    autoRetireOldVersion: true
  });

  // Approval issuance form
  const [approvalForm, setApprovalForm] = useState({
    requesterId: '',
    operationType: 'secret_rotation_privileged' as
      | 'secret_rotation_privileged'
      | 'scme_secret_revocation_emergency'
      | 'scme_policy_mutation',
    targetCredentialId: '',
    justification: '',
    ttlSeconds: 900,
    emergencyOverride: false
  });

  // Integration registration form
  const [integrationForm, setIntegrationForm] = useState({
    serviceName: '',
    displayName: '',
    workloadIdentity: '',
    adapterMode: 'scme_authorized_gateway',
    keylessOnly: false,
    notes: ''
  });

  // Lifecycle action modal (Rotate / Rollback / Suspend / Revoke)
  const [selectedCred, setSelectedCred] = useState<ScmeCredentialItem | null>(null);
  const [modalMode, setModalMode] = useState<'rotate' | 'revoke' | 'rollback' | 'suspend' | null>(null);
  const [modalReason, setModalReason] = useState('');
  const [modalReplacementSecret, setModalReplacementSecret] = useState('');
  const [modalApprovalId, setModalApprovalId] = useState('');
  const [modalEmergency, setModalEmergency] = useState(false);
  const [modalDestroyVersions, setModalDestroyVersions] = useState(false);

  const loadAllData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const readinessData = await scmeClient.getReadiness();
      setReadiness(readinessData);

      const results = await Promise.allSettled([
        scmeClient.getDashboard(),
        scmeClient.getExpiryMonitoring(),
        scmeClient.listCredentials(),
        scmeClient.listIntegrations(),
        scmeClient.listAccessPolicies(),
        scmeClient.listRotationPolicies(),
        scmeClient.listApprovals(),
        scmeClient.listSecurityAlerts(),
        scmeClient.listAuditEvents(100),
        scmeClient.listAccessEvents(100),
        scmeClient.listOperations(100)
      ]);

      if (results[0].status === 'fulfilled') setDashboard(results[0].value);
      if (results[1].status === 'fulfilled') setExpiryMonitoring(results[1].value);
      if (results[2].status === 'fulfilled') setCredentials(results[2].value);
      if (results[3].status === 'fulfilled') setIntegrations(results[3].value);
      if (results[4].status === 'fulfilled') setAccessPolicies(results[4].value);
      if (results[5].status === 'fulfilled') setRotationPolicies(results[5].value);
      if (results[6].status === 'fulfilled') setApprovals(results[6].value);
      if (results[7].status === 'fulfilled') setAlerts(results[7].value);
      if (results[8].status === 'fulfilled') setAuditEvents(results[8].value);
      if (results[9].status === 'fulfilled') setAccessEvents(results[9].value);
      if (results[10].status === 'fulfilled') setOperations(results[10].value);

      const firstRejection = results.find(r => r.status === 'rejected') as PromiseRejectedResult | undefined;
      if (firstRejection && results[2].status === 'rejected') {
        setError(firstRejection.reason?.message || 'Unable to load CS-SCME governance data (verify Platform Admin permissions).');
      }
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Unable to reach CS-SCME control plane.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAllData();
  }, [loadAllData]);

  const openCredentialDetail = useCallback(async (credentialId: string) => {
    setDetailLoading(true);
    setError(null);
    try {
      const detail = await scmeClient.getCredentialDetail(credentialId);
      setCredentialDetail(detail);
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to load credential detail and version history.');
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const filteredCredentials = useMemo(() => {
    return credentials.filter(c => {
      if (envFilter !== 'ALL' && c.environment !== envFilter) return false;
      if (classFilter !== 'ALL' && c.ownerClassification !== classFilter) return false;
      if (statusFilter !== 'ALL' && c.status !== statusFilter) return false;
      if (searchTerm.trim()) {
        const q = searchTerm.toLowerCase();
        return (
          c.credentialName.toLowerCase().includes(q) ||
          c.displayName.toLowerCase().includes(q) ||
          c.ownerIdentifier.toLowerCase().includes(q) ||
          c.ownerTeam.toLowerCase().includes(q) ||
          (c.tenantId || '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [credentials, envFilter, classFilter, statusFilter, searchTerm]);

  const activeApprovals = useMemo(
    () => approvals.filter(a => a.status === 'verified'),
    [approvals]
  );

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setActionBanner(null);
    try {
      await scmeClient.registerCredential({
        credentialName: regForm.credentialName,
        displayName: regForm.displayName || regForm.credentialName,
        credentialType: regForm.credentialType,
        ownerClassification: regForm.ownerClassification,
        ownerIdentifier: regForm.ownerIdentifier,
        ownerTeam: regForm.ownerTeam,
        tenantId: regForm.ownerClassification === 'TENANT' ? regForm.tenantId : null,
        consumingServices: [regForm.consumingService],
        environment: regForm.environment,
        storageBackend: regForm.storageBackend,
        originMode: regForm.originMode,
        secretValue: regForm.originMode === 'externally_issued' ? regForm.secretValue : undefined,
        rotationPolicyId: regForm.rotationPolicyId || null,
        expiresAt: regForm.expiresAt ? new Date(regForm.expiresAt).toISOString() : null,
        purpose: regForm.purpose || 'Platform governed credential usage',
        autoValidateAndActivate: regForm.autoValidateAndActivate
      });
      setRegForm(prev => ({
        ...prev,
        credentialName: '',
        displayName: '',
        secretValue: '',
        expiresAt: '',
        purpose: ''
      }));
      setActionBanner('Credential registered and encrypted in CS-SCME. Raw secret material is never persisted or returned on read APIs.');
      setSection('inventory');
      await loadAllData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Credential registration failed.');
    }
  };

  const handleCreateAccessPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setActionBanner(null);
    try {
      await scmeClient.createAccessPolicy({
        policyName: policyForm.policyName,
        consumingService: policyForm.consumingService,
        workloadIdentity: policyForm.workloadIdentity,
        credentialId: null,
        credentialType: null,
        ownerClassification: policyForm.ownerClassification,
        tenantId: null,
        environment: policyForm.environment,
        allowedPurposes: policyForm.allowedPurposes
          .split(',')
          .map(s => s.trim())
          .filter(Boolean),
        requirePiam: policyForm.requirePiam,
        maxLeaseSeconds: Number(policyForm.maxLeaseSeconds) || 300,
        active: true
      });
      setPolicyForm(prev => ({ ...prev, policyName: '' }));
      setActionBanner('Workload access policy saved and recorded in the tamper-evident audit ledger.');
      await loadAllData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to create access policy.');
    }
  };

  const handleCreateRotationPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setActionBanner(null);
    try {
      await scmeClient.createRotationPolicy({
        ...rotPolicyForm,
        rotationIntervalDays: Number(rotPolicyForm.rotationIntervalDays) || 90,
        overlapWindowSeconds: Number(rotPolicyForm.overlapWindowSeconds) || 1800
      });
      setRotPolicyForm(prev => ({ ...prev, policyName: '' }));
      setActionBanner('Rotation policy saved.');
      await loadAllData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to create rotation policy.');
    }
  };

  const handleIssueApproval = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setActionBanner(null);
    try {
      const issued = await scmeClient.issueApproval({
        requesterId: approvalForm.requesterId,
        operationType: approvalForm.operationType,
        targetCredentialId: approvalForm.targetCredentialId || undefined,
        justification: approvalForm.justification,
        ttlSeconds: Number(approvalForm.ttlSeconds) || 900,
        mfaVerified: true,
        emergencyOverride: approvalForm.emergencyOverride
      });
      setApprovalForm(prev => ({ ...prev, requesterId: '', justification: '' }));
      setActionBanner(`Dual-control approval '${issued.approvalId}' issued (expires ${new Date(issued.expiresAt).toLocaleTimeString()}).`);
      await loadAllData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to issue dual-control approval.');
    }
  };

  const handleRegisterIntegration = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setActionBanner(null);
    try {
      await scmeClient.registerIntegration({
        serviceName: integrationForm.serviceName,
        displayName: integrationForm.displayName || integrationForm.serviceName,
        workloadIdentity: integrationForm.workloadIdentity,
        allowedEnvironments: ['DEVELOPMENT', 'STAGING', 'PRODUCTION'],
        allowedClassifications: ['PLATFORM', 'APPLICATION', 'TENANT', 'INTEGRATION'],
        credentialTypes: ['api_key', 'webhook_signing_secret', 'internal_signing_key'],
        keylessOnly: integrationForm.keylessOnly,
        status: 'active',
        adapterMode: integrationForm.adapterMode,
        notes: integrationForm.notes || undefined
      });
      setIntegrationForm({
        serviceName: '',
        displayName: '',
        workloadIdentity: '',
        adapterMode: 'scme_authorized_gateway',
        keylessOnly: false,
        notes: ''
      });
      setActionBanner('Service integration registered in CS-SCME.');
      await loadAllData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to register service integration.');
    }
  };

  const handleRegisterDependency = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!credentialDetail) return;
    setError(null);
    try {
      await scmeClient.registerDependency(credentialDetail.credential.id, depForm);
      setDepForm({ consumingService: '', dependencyType: 'runtime_service', criticality: 'high', notes: '' });
      await openCredentialDetail(credentialDetail.credential.id);
      await loadAllData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to add credential dependency.');
    }
  };

  const handleQuickLifecycle = async (action: 'validate' | 'activate' | 'resume', cred: ScmeCredentialItem) => {
    setError(null);
    setActionBanner(null);
    try {
      if (action === 'validate') {
        const res = await scmeClient.validateCredential(cred.id);
        setActionBanner(`Validated '${cred.credentialName}': ${res.summary}`);
      } else if (action === 'activate') {
        await scmeClient.activateCredential(cred.id);
        setActionBanner(`Activated credential '${cred.credentialName}'.`);
      } else if (action === 'resume') {
        await scmeClient.resumeCredential(cred.id, 'Resumed after operational verification');
        setActionBanner(`Resumed suspended credential '${cred.credentialName}' and re-enabled active version.`);
      }
      await loadAllData();
      if (credentialDetail?.credential.id === cred.id) {
        await openCredentialDetail(cred.id);
      }
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || `Failed to ${action} credential.`);
    }
  };

  const handleLifecycleModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCred || !modalMode) return;
    setError(null);
    setActionBanner(null);

    const matchedApproval = approvals.find(a => a.approvalId === modalApprovalId.trim());
    const piamApproval = matchedApproval
      ? {
          approvalId: matchedApproval.approvalId,
          approverId: matchedApproval.approverId,
          requesterId: matchedApproval.requesterId,
          operationType: matchedApproval.operationType,
          targetCredentialId: matchedApproval.targetCredentialId,
          mfaVerified: matchedApproval.mfaVerified,
          approvedAt: matchedApproval.approvedAt,
          expiresAt: matchedApproval.expiresAt,
          justification: matchedApproval.justification || modalReason
        }
      : undefined;

    try {
      if (modalMode === 'rotate') {
        await scmeClient.rotateCredential(selectedCred.id, {
          trigger: modalEmergency ? 'emergency' : 'manual',
          replacementSecretValue: modalReplacementSecret.trim() || undefined,
          reason: modalReason || 'Controlled rotation via CS-SCME Administration Plane',
          piamApproval
        });
        setActionBanner(`Rotated credential '${selectedCred.credentialName}' safely.`);
      } else if (modalMode === 'rollback') {
        await scmeClient.rollbackCredential(selectedCred.id, {
          reason: modalReason || 'Rollback to prior working version',
          piamApproval
        });
        setActionBanner(`Rolled back '${selectedCred.credentialName}' to previous working version.`);
      } else if (modalMode === 'suspend') {
        await scmeClient.suspendCredential(
          selectedCred.id,
          modalReason || 'Suspended via CS-SCME Administration Plane',
          piamApproval
        );
        setActionBanner(`Suspended '${selectedCred.credentialName}' and disabled runtime access.`);
      } else if (modalMode === 'revoke') {
        await scmeClient.revokeCredential(selectedCred.id, {
          reason: modalReason || 'Revoked via CS-SCME Administration Plane',
          emergency: modalEmergency,
          destroyVersions: modalDestroyVersions,
          piamApproval
        });
        setActionBanner(`Permanently revoked '${selectedCred.credentialName}' and notified consuming services.`);
      }
      const targetId = selectedCred.id;
      setModalReplacementSecret('');
      setModalReason('');
      setModalApprovalId('');
      setModalDestroyVersions(false);
      setModalMode(null);
      setSelectedCred(null);
      await loadAllData();
      if (credentialDetail?.credential.id === targetId) {
        await openCredentialDetail(targetId);
      }
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || `Failed to execute ${modalMode}.`);
    }
  };

  const navItems: Array<{ id: ScmePortalSection; label: string; icon: React.ReactNode }> = [
    { id: 'overview', label: 'Overview & Readiness', icon: <ShieldCheck className="w-3.5 h-3.5" /> },
    { id: 'inventory', label: 'Credential Registry', icon: <KeyRound className="w-3.5 h-3.5" /> },
    { id: 'register', label: 'Register Credential', icon: <Plus className="w-3.5 h-3.5" /> },
    { id: 'rotations', label: 'Rotation & Expiry', icon: <RotateCw className="w-3.5 h-3.5" /> },
    { id: 'approvals', label: 'Approval Queue', icon: <ClipboardCheck className="w-3.5 h-3.5" /> },
    { id: 'policies', label: 'Access Policies', icon: <Lock className="w-3.5 h-3.5" /> },
    { id: 'integrations', label: 'Integrations', icon: <Server className="w-3.5 h-3.5" /> },
    { id: 'audit', label: 'Audit & Access Events', icon: <FileText className="w-3.5 h-3.5" /> }
  ];

  const availableConsumers = useMemo(() => {
    const names = integrations
      .filter(i => i.adapterMode !== 'zero_secret_frontend_boundary')
      .map(i => i.serviceName);
    return names.length > 0
      ? names
      : ['unified-backend', 'cmag', 'domain-manager', 'payment-provider-provisioning', 'database-provisioning'];
  }, [integrations]);

  return (
    <div className="space-y-5">
      {/* Header Bar */}
      <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-lg bg-slate-950 border border-slate-800 flex items-center justify-center shrink-0 mt-0.5">
            <Shield className="w-4 h-4 text-emerald-400" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-white tracking-tight">
              CS-SCME — Central Secrets &amp; Credentials Management Engine
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Zero-plaintext metadata governance · Project:{' '}
              <span className="font-mono text-slate-200">{readiness?.gcpProjectId || 'unconfigured'}</span>
              {' · '}Identity:{' '}
              <span className="font-mono text-slate-200">
                {readiness?.runtimeServiceAccount || 'not configured'}
              </span>
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3 text-xs">
          {readiness && (
            <div className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 font-mono">
              <span className="text-slate-400 mr-1.5">Readiness</span>
              <span className={`font-semibold uppercase ${statusTextStyle(readiness.overallStatus)}`}>
                {readiness.overallStatus.replace('_', ' ')}
              </span>
            </div>
          )}
          <button
            type="button"
            onClick={() => void loadAllData()}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-800 text-xs font-medium text-slate-200 flex items-center gap-1.5 transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Zero-Plaintext Boundary Strip */}
      <div className="px-4 py-2.5 rounded-lg bg-slate-950 border border-slate-800/80 flex items-center gap-2.5 text-xs text-slate-400">
        <Lock className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
        <span>
          <strong className="text-slate-200 font-medium">Metadata-Only Control Plane:</strong> Secret material is stored
          exclusively in Google Cloud Secret Manager, Cloud KMS envelopes, or AES-256-GCM vault envelopes. No plaintext
          values are returned by read APIs, persisted to audit trails, or stored in browser storage.
        </span>
      </div>

      {error && (
        <div className="p-3.5 rounded-lg bg-rose-950/50 border border-rose-900 text-xs text-rose-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
          <button type="button" onClick={() => setError(null)} className="text-rose-300 hover:text-white">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {actionBanner && (
        <div className="p-3.5 rounded-lg bg-emerald-950/50 border border-emerald-900 text-xs text-emerald-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{actionBanner}</span>
          </div>
          <button type="button" onClick={() => setActionBanner(null)} className="text-emerald-300 hover:text-white">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="flex flex-wrap gap-1 border-b border-slate-800 pb-2">
        {navItems.map(item => (
          <button
            key={item.id}
            type="button"
            onClick={() => setSection(item.id)}
            className={`px-3 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 transition ${
              section === item.id
                ? 'bg-slate-800 text-white border border-slate-700'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900 border border-transparent'
            }`}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
      </div>

      {/* 1. OVERVIEW & READINESS */}
      {section === 'overview' && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
              <div className="text-[11px] text-slate-400 font-medium">Managed Credentials</div>
              <div className="text-2xl font-semibold text-white mt-1 tabular-nums font-mono">
                {dashboard?.totalCredentials ?? credentials.length}
              </div>
              <div className="text-[11px] text-emerald-400 mt-1 tabular-nums">
                {dashboard?.byStatus?.active ?? credentials.filter(c => c.status === 'active').length} active
              </div>
            </div>
            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
              <div className="text-[11px] text-slate-400 font-medium">Expiring / Expired</div>
              <div className="text-2xl font-semibold text-amber-400 mt-1 tabular-nums font-mono">
                {expiryMonitoring?.expiringSoonCount ?? 0} / {expiryMonitoring?.expiredCount ?? 0}
              </div>
              <div className="text-[11px] text-slate-400 mt-1 tabular-nums">
                {expiryMonitoring?.rotationDueCount ?? 0} rotation due
              </div>
            </div>
            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
              <div className="text-[11px] text-slate-400 font-medium">Suspended / Revoked</div>
              <div className="text-2xl font-semibold text-rose-400 mt-1 tabular-nums font-mono">
                {dashboard?.byStatus?.suspended ?? 0} / {dashboard?.byStatus?.revoked ?? 0}
              </div>
              <div className="text-[11px] text-slate-400 mt-1">Revoked permanent</div>
            </div>
            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
              <div className="text-[11px] text-slate-400 font-medium">Active Approvals</div>
              <div className="text-2xl font-semibold text-white mt-1 tabular-nums font-mono">
                {dashboard?.pendingApprovalsCount ?? activeApprovals.length}
              </div>
              <div className="text-[11px] text-slate-400 mt-1">Dual-control queue</div>
            </div>
            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
              <div className="text-[11px] text-slate-400 font-medium">Dependencies</div>
              <div className="text-2xl font-semibold text-white mt-1 tabular-nums font-mono">
                {dashboard?.totalDependenciesCount ?? 0}
              </div>
              <div className="text-[11px] text-slate-400 mt-1 tabular-nums">
                {integrations.length} integrations
              </div>
            </div>
            <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
              <div className="text-[11px] text-slate-400 font-medium">Security Alerts</div>
              <div className="text-2xl font-semibold text-white mt-1 tabular-nums font-mono">
                {alerts.length}
              </div>
              <div className="text-[11px] text-slate-400 mt-1 tabular-nums">
                {accessPolicies.length} access policies
              </div>
            </div>
          </div>

          {readiness && (
            <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Activity className="w-4 h-4 text-emerald-400" />
                  <span>Infrastructure, Secret Manager, Cloud KMS &amp; Audit Readiness</span>
                </h3>
                <span className="text-[11px] font-mono text-slate-500">
                  Evaluated {new Date(readiness.evaluatedAt).toLocaleTimeString()}
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                {(Object.entries(readiness.components) as Array<[string, { status: string; detail: string }]>).map(
                  ([key, comp]) => (
                    <div key={key} className="p-3.5 rounded-lg bg-slate-950 border border-slate-800 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-mono text-slate-200">{key}</span>
                        <span className={`text-[11px] font-mono uppercase font-semibold ${statusTextStyle(comp.status)}`}>
                          {comp.status.replace('_', ' ')}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-400 leading-relaxed">{comp.detail}</p>
                    </div>
                  )
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 2. CREDENTIAL REGISTRY + DETAIL DRAWER */}
      {section === 'inventory' && (
        <div className="space-y-4">
          <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative flex-1 min-w-[220px]">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-2.5" />
                <input
                  value={searchTerm}
                  onChange={e => setSearchTerm(e.target.value)}
                  placeholder="Search credential name, owner, team, or tenant ID..."
                  className="w-full pl-9 pr-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-slate-600"
                />
              </div>
              <select
                value={envFilter}
                onChange={e => setEnvFilter(e.target.value)}
                className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
              >
                <option value="ALL">All Environments</option>
                <option value="PRODUCTION">PRODUCTION</option>
                <option value="STAGING">STAGING</option>
                <option value="DEVELOPMENT">DEVELOPMENT</option>
              </select>
              <select
                value={classFilter}
                onChange={e => setClassFilter(e.target.value)}
                className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
              >
                <option value="ALL">All Classifications</option>
                <option value="PLATFORM">PLATFORM</option>
                <option value="APPLICATION">APPLICATION</option>
                <option value="TENANT">TENANT</option>
                <option value="INFRASTRUCTURE">INFRASTRUCTURE</option>
                <option value="INTEGRATION">INTEGRATION</option>
              </select>
              <select
                value={statusFilter}
                onChange={e => setStatusFilter(e.target.value)}
                className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200"
              >
                <option value="ALL">All Statuses</option>
                <option value="active">active</option>
                <option value="registered">registered</option>
                <option value="validated">validated</option>
                <option value="suspended">suspended</option>
                <option value="revoked">revoked</option>
              </select>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-[11px] uppercase text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 pr-4 font-medium">Credential</th>
                    <th className="py-2.5 pr-4 font-medium">Classification · Owner</th>
                    <th className="py-2.5 pr-4 font-medium">Environment · Backend</th>
                    <th className="py-2.5 pr-4 font-medium">Version</th>
                    <th className="py-2.5 pr-4 font-medium">Status</th>
                    <th className="py-2.5 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {filteredCredentials.map(cred => (
                    <tr
                      key={cred.id}
                      className={`hover:bg-slate-800/30 transition ${
                        credentialDetail?.credential.id === cred.id ? 'bg-slate-800/40' : ''
                      }`}
                    >
                      <td className="py-3 pr-4">
                        <button
                          type="button"
                          onClick={() => void openCredentialDetail(cred.id)}
                          className="text-left group"
                        >
                          <div className="font-medium text-white group-hover:text-emerald-300 transition">
                            {cred.displayName}
                          </div>
                          <div className="font-mono text-[11px] text-slate-400">{cred.credentialName}</div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {cred.consumingServices.join(' · ')}
                          </div>
                        </button>
                      </td>
                      <td className="py-3 pr-4">
                        <div className="font-mono text-[11px] text-slate-300">
                          {cred.ownerClassification} · {cred.ownerIdentifier}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {cred.ownerTeam}
                          {cred.tenantId ? ` · tenant ${cred.tenantId.slice(0, 8)}` : ''}
                        </div>
                      </td>
                      <td className="py-3 pr-4 font-mono text-[11px]">
                        <div className="text-slate-200">{cred.environment}</div>
                        <div className="text-slate-500">{cred.storageBackend}</div>
                      </td>
                      <td className="py-3 pr-4 font-mono tabular-nums text-slate-200">
                        v{cred.activeVersionNumber}
                      </td>
                      <td className="py-3 pr-4">
                        <span className={`font-mono text-[11px] uppercase font-semibold ${statusTextStyle(cred.status)}`}>
                          {cred.status}
                        </span>
                      </td>
                      <td className="py-3 text-right space-x-2 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => void openCredentialDetail(cred.id)}
                          className="px-2.5 py-1 rounded-md bg-slate-950 hover:bg-slate-800 border border-slate-700 text-slate-200 text-[11px]"
                        >
                          Inspect
                        </button>
                        {cred.status === 'registered' && (
                          <button
                            type="button"
                            onClick={() => void handleQuickLifecycle('validate', cred)}
                            className="px-2.5 py-1 rounded-md bg-slate-950 hover:bg-slate-800 border border-sky-800 text-sky-300 text-[11px]"
                          >
                            Validate
                          </button>
                        )}
                        {cred.status === 'validated' && (
                          <button
                            type="button"
                            onClick={() => void handleQuickLifecycle('activate', cred)}
                            className="px-2.5 py-1 rounded-md bg-slate-950 hover:bg-slate-800 border border-emerald-800 text-emerald-300 text-[11px]"
                          >
                            Activate
                          </button>
                        )}
                        {cred.status === 'suspended' && (
                          <button
                            type="button"
                            onClick={() => void handleQuickLifecycle('resume', cred)}
                            className="px-2.5 py-1 rounded-md bg-slate-950 hover:bg-slate-800 border border-emerald-800 text-emerald-300 text-[11px]"
                          >
                            Resume
                          </button>
                        )}
                        {cred.storageBackend !== 'keyless_workload_identity' && cred.status === 'active' && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedCred(cred);
                                setModalMode('rotate');
                                setModalEmergency(false);
                              }}
                              className="px-2.5 py-1 rounded-md bg-slate-950 hover:bg-slate-800 border border-sky-800 text-sky-300 text-[11px]"
                            >
                              Rotate
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedCred(cred);
                                setModalMode('suspend');
                              }}
                              className="px-2.5 py-1 rounded-md bg-slate-950 hover:bg-slate-800 border border-amber-800 text-amber-300 text-[11px]"
                            >
                              Suspend
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedCred(cred);
                                setModalMode('revoke');
                                setModalEmergency(true);
                              }}
                              className="px-2.5 py-1 rounded-md bg-slate-950 hover:bg-slate-800 border border-rose-800 text-rose-300 text-[11px]"
                            >
                              Revoke
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                  {filteredCredentials.length === 0 && (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-slate-500">
                        No credentials match the active filter criteria.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* CREDENTIAL DETAIL, VERSION HISTORY & DEPENDENCIES PANEL */}
          {(detailLoading || credentialDetail) && (
            <div className="p-5 rounded-xl bg-slate-900 border border-slate-700 space-y-5">
              {detailLoading ? (
                <div className="py-6 text-center text-xs text-slate-400">Loading credential version history...</div>
              ) : (
                credentialDetail && (
                  <>
                    <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-4">
                      <div>
                        <div className="flex items-center gap-2.5">
                          <Layers className="w-4 h-4 text-emerald-400" />
                          <h3 className="text-sm font-semibold text-white">
                            {credentialDetail.credential.displayName}
                          </h3>
                          <span
                            className={`text-[11px] font-mono uppercase font-semibold ${statusTextStyle(
                              credentialDetail.credential.status
                            )}`}
                          >
                            {credentialDetail.credential.status}
                          </span>
                        </div>
                        <p className="text-xs font-mono text-slate-400 mt-1">
                          {credentialDetail.credential.credentialName} · ID: {credentialDetail.credential.id}
                        </p>
                        <p className="text-[11px] font-mono text-slate-500 mt-0.5 break-all">
                          External Reference: {credentialDetail.credential.secretResourceRef}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        {credentialDetail.credential.previousVersionId &&
                          credentialDetail.credential.status === 'active' && (
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedCred(credentialDetail.credential);
                                setModalMode('rollback');
                              }}
                              className="px-3 py-1.5 rounded-lg bg-slate-950 border border-amber-800 text-amber-300 text-xs hover:bg-slate-800"
                            >
                              Rollback to Prior Version
                            </button>
                          )}
                        <button
                          type="button"
                          onClick={() => setCredentialDetail(null)}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>
                    </div>

                    {/* Metadata Grid */}
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                      <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                        <div className="text-[11px] text-slate-500">Type · Origin</div>
                        <div className="font-mono text-slate-200 mt-0.5">
                          {credentialDetail.credential.credentialType}
                        </div>
                        <div className="text-[11px] text-slate-400">{credentialDetail.credential.originMode}</div>
                      </div>
                      <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                        <div className="text-[11px] text-slate-500">Ownership · Scope</div>
                        <div className="font-mono text-slate-200 mt-0.5">
                          {credentialDetail.credential.ownerClassification} · {credentialDetail.credential.environment}
                        </div>
                        <div className="text-[11px] text-slate-400">{credentialDetail.credential.ownerTeam}</div>
                      </div>
                      <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                        <div className="text-[11px] text-slate-500">Last Validated / Rotated</div>
                        <div className="font-mono text-[11px] text-slate-200 mt-0.5">
                          Val: {credentialDetail.credential.lastValidatedAt ? new Date(credentialDetail.credential.lastValidatedAt).toLocaleString() : 'Never'}
                        </div>
                        <div className="font-mono text-[11px] text-slate-400">
                          Rot: {credentialDetail.credential.lastRotatedAt ? new Date(credentialDetail.credential.lastRotatedAt).toLocaleString() : 'Never'}
                        </div>
                      </div>
                      <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                        <div className="text-[11px] text-slate-500">Expiry / Last Accessed</div>
                        <div className="font-mono text-[11px] text-slate-200 mt-0.5">
                          Exp: {credentialDetail.credential.expiresAt ? new Date(credentialDetail.credential.expiresAt).toLocaleDateString() : 'None'}
                        </div>
                        <div className="font-mono text-[11px] text-slate-400">
                          Acc: {credentialDetail.credential.lastAccessedAt ? new Date(credentialDetail.credential.lastAccessedAt).toLocaleString() : 'Never'}
                        </div>
                      </div>
                    </div>

                    {/* Version History Table */}
                    <div className="space-y-2">
                      <h4 className="text-xs font-semibold text-white uppercase tracking-wide">
                        Version History ({credentialDetail.versions.length}) — Checksums &amp; References Only
                      </h4>
                      <div className="overflow-x-auto rounded-lg border border-slate-800">
                        <table className="w-full text-left text-xs">
                          <thead className="bg-slate-950 text-[11px] text-slate-400 border-b border-slate-800">
                            <tr>
                              <th className="py-2 px-3">Ver</th>
                              <th className="py-2 px-3">State</th>
                              <th className="py-2 px-3">Backend Version Reference</th>
                              <th className="py-2 px-3">SHA-256 Fingerprint</th>
                              <th className="py-2 px-3">Created / Activated</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800">
                            {credentialDetail.versions.map(v => (
                              <tr key={v.id} className="bg-slate-900/50">
                                <td className="py-2 px-3 font-mono tabular-nums text-white">v{v.versionNumber}</td>
                                <td className="py-2 px-3">
                                  <span className={`font-mono text-[11px] uppercase font-semibold ${statusTextStyle(v.status)}`}>
                                    {v.status}
                                  </span>
                                </td>
                                <td className="py-2 px-3 font-mono text-[11px] text-slate-300 break-all">
                                  {v.backendVersionRef}
                                </td>
                                <td className="py-2 px-3 font-mono text-[11px] text-slate-400">
                                  {v.checksumSha256.slice(0, 16)}...
                                </td>
                                <td className="py-2 px-3 font-mono text-[11px] text-slate-400">
                                  {new Date(v.createdAt).toLocaleString()}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>

                    {/* Dependencies & Usage Tracking */}
                    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                      <div className="lg:col-span-7 space-y-2">
                        <h4 className="text-xs font-semibold text-white uppercase tracking-wide">
                          Tracked Dependencies &amp; Usage ({credentialDetail.dependencies.length})
                        </h4>
                        <div className="space-y-2">
                          {credentialDetail.dependencies.map(dep => (
                            <div
                              key={dep.id}
                              className="p-3 rounded-lg bg-slate-950 border border-slate-800 flex items-center justify-between gap-3 text-xs"
                            >
                              <div>
                                <div className="font-mono text-slate-200">
                                  {dep.consumingService} · <span className="text-slate-400">{dep.dependencyType}</span>
                                </div>
                                <div className="text-[11px] text-slate-500">
                                  Criticality: <span className={statusTextStyle(dep.criticality)}>{dep.criticality}</span>
                                  {' · '}Accesses: <span className="font-mono tabular-nums text-slate-300">{dep.accessCount}</span>
                                  {dep.lastAccessedAt ? ` · Last: ${new Date(dep.lastAccessedAt).toLocaleString()}` : ''}
                                </div>
                              </div>
                            </div>
                          ))}
                          {credentialDetail.dependencies.length === 0 && (
                            <p className="text-xs text-slate-500">No service dependencies recorded yet.</p>
                          )}
                        </div>
                      </div>
                      <form
                        onSubmit={handleRegisterDependency}
                        className="lg:col-span-5 p-3.5 rounded-lg bg-slate-950 border border-slate-800 space-y-2.5 text-xs"
                      >
                        <div className="font-semibold text-slate-200">Register Dependent Service</div>
                        <input
                          required
                          placeholder="Consuming service ID (e.g. billing-worker)"
                          value={depForm.consumingService}
                          onChange={e => setDepForm({ ...depForm, consumingService: e.target.value })}
                          className="w-full px-2.5 py-1.5 rounded bg-slate-900 border border-slate-800 text-slate-200 font-mono"
                        />
                        <div className="grid grid-cols-2 gap-2">
                          <select
                            value={depForm.dependencyType}
                            onChange={e => setDepForm({ ...depForm, dependencyType: e.target.value })}
                            className="px-2.5 py-1.5 rounded bg-slate-900 border border-slate-800 text-slate-200"
                          >
                            <option value="runtime_service">runtime_service</option>
                            <option value="scheduled_job">scheduled_job</option>
                            <option value="webhook_receiver">webhook_receiver</option>
                            <option value="integration_adapter">integration_adapter</option>
                            <option value="database_connector">database_connector</option>
                          </select>
                          <select
                            value={depForm.criticality}
                            onChange={e => setDepForm({ ...depForm, criticality: e.target.value })}
                            className="px-2.5 py-1.5 rounded bg-slate-900 border border-slate-800 text-slate-200"
                          >
                            <option value="low">low</option>
                            <option value="medium">medium</option>
                            <option value="high">high</option>
                            <option value="critical">critical</option>
                          </select>
                        </div>
                        <button
                          type="submit"
                          className="w-full py-1.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white font-medium"
                        >
                          Add Dependency
                        </button>
                      </form>
                    </div>
                  </>
                )
              )}
            </div>
          )}
        </div>
      )}

      {/* 3. CREDENTIAL REGISTRATION */}
      {section === 'register' && (
        <form onSubmit={handleRegisterSubmit} className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-white">Register Governed Credential</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Externally supplied secrets are encrypted immediately on the server and scrubbed from browser memory.
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
            <div>
              <label className="text-slate-400 block mb-1">Canonical Credential Name</label>
              <input
                required
                value={regForm.credentialName}
                onChange={e => setRegForm({ ...regForm, credentialName: e.target.value })}
                placeholder="e.g. domain.cloudflare.api_token"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
              />
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Credential Type</label>
              <select
                value={regForm.credentialType}
                onChange={e => setRegForm({ ...regForm, credentialType: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              >
                <option value="api_key">api_key</option>
                <option value="internal_signing_key">internal_signing_key</option>
                <option value="database_password">database_password</option>
                <option value="webhook_signing_secret">webhook_signing_secret</option>
                <option value="encryption_key">encryption_key</option>
                <option value="payment_gateway_credential">payment_gateway_credential</option>
                <option value="smtp_gateway_credential">smtp_gateway_credential</option>
                <option value="domain_registrar_credential">domain_registrar_credential</option>
                <option value="oauth_client_secret">oauth_client_secret</option>
                <option value="secret_token">secret_token</option>
              </select>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Origin Mode</label>
              <select
                value={regForm.originMode}
                onChange={e => setRegForm({ ...regForm, originMode: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              >
                <option value="internally_generated">Internally Generated (CSPRNG)</option>
                <option value="externally_issued">Externally Issued Intake</option>
              </select>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Owner Classification</label>
              <select
                value={regForm.ownerClassification}
                onChange={e => setRegForm({ ...regForm, ownerClassification: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              >
                <option value="PLATFORM">PLATFORM</option>
                <option value="APPLICATION">APPLICATION</option>
                <option value="TENANT">TENANT</option>
                <option value="INFRASTRUCTURE">INFRASTRUCTURE</option>
                <option value="INTEGRATION">INTEGRATION</option>
              </select>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Owner Identifier</label>
              <input
                required
                value={regForm.ownerIdentifier}
                onChange={e => setRegForm({ ...regForm, ownerIdentifier: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              />
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Consuming Service</label>
              <select
                value={regForm.consumingService}
                onChange={e => setRegForm({ ...regForm, consumingService: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              >
                {availableConsumers.map(svc => (
                  <option key={svc} value={svc}>
                    {svc}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Environment</label>
              <select
                value={regForm.environment}
                onChange={e => setRegForm({ ...regForm, environment: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              >
                <option value="DEVELOPMENT">DEVELOPMENT</option>
                <option value="STAGING">STAGING</option>
                <option value="PRODUCTION">PRODUCTION</option>
              </select>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Storage Backend</label>
              <select
                value={regForm.storageBackend}
                onChange={e => setRegForm({ ...regForm, storageBackend: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              >
                <option value="server_secret_vault">ServerSecretVault (AES-256-GCM)</option>
                <option value="google_secret_manager">Google Cloud Secret Manager</option>
                <option value="cloud_kms_envelope">Cloud KMS Envelope Protection</option>
              </select>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Expiry Date (Optional)</label>
              <input
                type="date"
                value={regForm.expiresAt}
                onChange={e => setRegForm({ ...regForm, expiresAt: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
              />
            </div>
            {regForm.ownerClassification === 'TENANT' && (
              <div>
                <label className="text-slate-400 block mb-1">Tenant ID (Required for TENANT scope)</label>
                <input
                  required
                  value={regForm.tenantId}
                  onChange={e => setRegForm({ ...regForm, tenantId: e.target.value })}
                  placeholder="UUID tenant identifier"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
                />
              </div>
            )}
          </div>

          {regForm.originMode === 'externally_issued' && (
            <div className="text-xs">
              <label className="text-slate-400 block mb-1">
                External Secret Value (encrypted server-side; never echoed or persisted in browser)
              </label>
              <input
                type="password"
                required
                autoComplete="new-password"
                value={regForm.secretValue}
                onChange={e => setRegForm({ ...regForm, secretValue: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
              />
            </div>
          )}

          <div className="text-xs">
            <label className="text-slate-400 block mb-1">Operational Purpose</label>
            <input
              required
              value={regForm.purpose}
              onChange={e => setRegForm({ ...regForm, purpose: e.target.value })}
              placeholder="Describe exact authorized service usage"
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
            />
          </div>

          <button
            type="submit"
            className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition"
          >
            Register &amp; Encrypt in CS-SCME
          </button>
        </form>
      )}

      {/* 4. ROTATION & EXPIRY MONITORING */}
      {section === 'rotations' && (
        <div className="space-y-5">
          {/* Expiry & Rotation Health Queue */}
          <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                <Clock className="w-4 h-4 text-amber-400" />
                <span>Credential Expiry &amp; Rotation Health Queue</span>
              </h3>
              <span className="text-xs font-mono text-slate-400 tabular-nums">
                {expiryMonitoring?.expiredCount ?? 0} expired · {expiryMonitoring?.expiringSoonCount ?? 0} expiring soon ·{' '}
                {expiryMonitoring?.rotationDueCount ?? 0} rotation due
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-[11px] uppercase text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2 pr-4">Credential</th>
                    <th className="py-2 pr-4">Environment</th>
                    <th className="py-2 pr-4">Health State</th>
                    <th className="py-2 pr-4">Expiry</th>
                    <th className="py-2 pr-4">Dependencies</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {(expiryMonitoring?.items || []).map(item => (
                    <tr key={item.credentialId}>
                      <td className="py-2.5 pr-4">
                        <div className="font-medium text-white">{item.displayName}</div>
                        <div className="font-mono text-[11px] text-slate-400">{item.credentialName}</div>
                      </td>
                      <td className="py-2.5 pr-4 font-mono text-[11px] text-slate-300">{item.environment}</td>
                      <td className="py-2.5 pr-4">
                        <span className={`font-mono text-[11px] uppercase font-semibold ${statusTextStyle(item.healthState)}`}>
                          {item.healthState.replace('_', ' ')}
                        </span>
                      </td>
                      <td className="py-2.5 pr-4 font-mono text-[11px] tabular-nums text-slate-300">
                        {item.expiresAt
                          ? `${new Date(item.expiresAt).toLocaleDateString()} (${item.daysUntilExpiry}d)`
                          : 'No expiry set'}
                      </td>
                      <td className="py-2.5 pr-4 font-mono tabular-nums text-slate-300">{item.dependencyCount}</td>
                    </tr>
                  ))}
                  {(!expiryMonitoring || expiryMonitoring.items.length === 0) && (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-slate-500">
                        No managed credentials registered for expiry monitoring.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <form
              onSubmit={handleCreateRotationPolicy}
              className="lg:col-span-5 p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3 text-xs"
            >
              <h3 className="text-sm font-semibold text-white">Create Rotation Policy</h3>
              <input
                required
                placeholder="Policy name"
                value={rotPolicyForm.policyName}
                onChange={e => setRotPolicyForm({ ...rotPolicyForm, policyName: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              />
              <div className="grid grid-cols-2 gap-2.5">
                <select
                  value={rotPolicyForm.credentialType}
                  onChange={e => setRotPolicyForm({ ...rotPolicyForm, credentialType: e.target.value })}
                  className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
                >
                  <option value="api_key">api_key</option>
                  <option value="database_password">database_password</option>
                  <option value="payment_gateway_credential">payment_gateway_credential</option>
                  <option value="smtp_gateway_credential">smtp_gateway_credential</option>
                  <option value="internal_signing_key">internal_signing_key</option>
                  <option value="webhook_signing_secret">webhook_signing_secret</option>
                </select>
                <select
                  value={rotPolicyForm.environment}
                  onChange={e => setRotPolicyForm({ ...rotPolicyForm, environment: e.target.value })}
                  className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
                >
                  <option value="DEVELOPMENT">DEVELOPMENT</option>
                  <option value="STAGING">STAGING</option>
                  <option value="PRODUCTION">PRODUCTION</option>
                </select>
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <input
                  type="number"
                  min={1}
                  max={730}
                  value={rotPolicyForm.rotationIntervalDays}
                  onChange={e => setRotPolicyForm({ ...rotPolicyForm, rotationIntervalDays: Number(e.target.value) })}
                  placeholder="Interval (days)"
                  className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
                />
                <select
                  value={rotPolicyForm.strategy}
                  onChange={e => setRotPolicyForm({ ...rotPolicyForm, strategy: e.target.value })}
                  className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
                >
                  <option value="overlapping">overlapping</option>
                  <option value="non_overlapping">non_overlapping</option>
                </select>
              </div>
              <button
                type="submit"
                className="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold"
              >
                Save Rotation Policy
              </button>
            </form>

            <div className="lg:col-span-7 p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3 text-xs">
              <h3 className="text-sm font-semibold text-white">
                Rotation Policies ({rotationPolicies.length}) &amp; Operations ({operations.length})
              </h3>
              <div className="space-y-2 max-h-[300px] overflow-y-auto">
                {rotationPolicies.map(pol => (
                  <div key={pol.id} className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                    <div className="font-medium text-white">{pol.policyName}</div>
                    <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                      {pol.credentialType} · {pol.environment} · Every {pol.rotationIntervalDays}d · {pol.strategy} · PIAM:{' '}
                      {pol.requirePiamApproval ? 'REQUIRED' : 'Optional'}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 5. APPROVAL QUEUE (DUAL CONTROL & SEPARATION OF DUTIES) */}
      {section === 'approvals' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <form
            onSubmit={handleIssueApproval}
            className="lg:col-span-5 p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3 text-xs"
          >
            <div>
              <h3 className="text-sm font-semibold text-white">Issue Dual-Control Approval</h3>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Approver identity is bound server-side. Separation of duties blocks self-approval.
              </p>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Requester Administrator Email</label>
              <input
                required
                placeholder="operator@domain.tld"
                value={approvalForm.requesterId}
                onChange={e => setApprovalForm({ ...approvalForm, requesterId: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
              />
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Authorized Operation</label>
              <select
                value={approvalForm.operationType}
                onChange={e => setApprovalForm({ ...approvalForm, operationType: e.target.value as typeof approvalForm.operationType })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
              >
                <option value="secret_rotation_privileged">secret_rotation_privileged</option>
                <option value="scme_secret_revocation_emergency">scme_secret_revocation_emergency</option>
                <option value="scme_policy_mutation">scme_policy_mutation</option>
              </select>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Target Credential (Optional Scope Binding)</label>
              <select
                value={approvalForm.targetCredentialId}
                onChange={e => setApprovalForm({ ...approvalForm, targetCredentialId: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
              >
                <option value="">Any credential matching operation</option>
                {credentials.map(c => (
                  <option key={c.id} value={c.id}>
                    {c.credentialName} ({c.environment})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Justification / Ticket Reference</label>
              <input
                required
                placeholder="Change ticket or incident justification"
                value={approvalForm.justification}
                onChange={e => setApprovalForm({ ...approvalForm, justification: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              />
            </div>
            <div>
              <label className="text-slate-400 block mb-1">TTL (Seconds, 60–3600)</label>
              <input
                type="number"
                min={60}
                max={3600}
                value={approvalForm.ttlSeconds}
                onChange={e => setApprovalForm({ ...approvalForm, ttlSeconds: Number(e.target.value) })}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
              />
            </div>
            <button
              type="submit"
              className="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold"
            >
              Issue Single-Use Approval
            </button>
          </form>

          <div className="lg:col-span-7 p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3 text-xs">
            <h3 className="text-sm font-semibold text-white">Issued Approvals ({approvals.length})</h3>
            <div className="space-y-2.5 max-h-[420px] overflow-y-auto">
              {approvals.map(appr => (
                <div key={appr.approvalId} className="p-3.5 rounded-lg bg-slate-950 border border-slate-800 space-y-1">
                  <div className="flex items-center justify-between font-mono text-[11px]">
                    <span className="text-slate-200">{appr.approvalId}</span>
                    <span className={`uppercase font-semibold ${statusTextStyle(appr.status || 'verified')}`}>
                      {appr.status || 'verified'}
                    </span>
                  </div>
                  <div className="text-slate-300">
                    {appr.operationType} · Requester: <span className="font-mono">{appr.requesterId}</span> · Approver:{' '}
                    <span className="font-mono">{appr.approverId}</span>
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {appr.justification || 'No justification'} · Expires {new Date(appr.expiresAt).toLocaleString()}
                  </div>
                </div>
              ))}
              {approvals.length === 0 && (
                <p className="py-8 text-center text-slate-500">No privileged approvals issued yet.</p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 6. ACCESS POLICY MANAGEMENT */}
      {section === 'policies' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <form
            onSubmit={handleCreateAccessPolicy}
            className="lg:col-span-5 p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3 text-xs"
          >
            <h3 className="text-sm font-semibold text-white">Create Workload Access Policy</h3>
            <input
              required
              placeholder="Policy Name"
              value={policyForm.policyName}
              onChange={e => setPolicyForm({ ...policyForm, policyName: e.target.value })}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
            />
            <input
              required
              placeholder="Consuming Service (e.g. cmag)"
              value={policyForm.consumingService}
              onChange={e => setPolicyForm({ ...policyForm, consumingService: e.target.value })}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
            />
            <input
              required
              placeholder="Workload Identity (configured service account email)"
              value={policyForm.workloadIdentity}
              onChange={e => setPolicyForm({ ...policyForm, workloadIdentity: e.target.value })}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
            />
            <div className="grid grid-cols-2 gap-2.5">
              <select
                value={policyForm.environment}
                onChange={e => setPolicyForm({ ...policyForm, environment: e.target.value })}
                className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              >
                <option value="DEVELOPMENT">DEVELOPMENT</option>
                <option value="STAGING">STAGING</option>
                <option value="PRODUCTION">PRODUCTION</option>
              </select>
              <input
                type="number"
                min={30}
                max={3600}
                value={policyForm.maxLeaseSeconds}
                onChange={e => setPolicyForm({ ...policyForm, maxLeaseSeconds: Number(e.target.value) })}
                placeholder="Max Lease (s)"
                className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
              />
            </div>
            <input
              required
              placeholder="Allowed Purposes (comma-separated)"
              value={policyForm.allowedPurposes}
              onChange={e => setPolicyForm({ ...policyForm, allowedPurposes: e.target.value })}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
            />
            <button
              type="submit"
              className="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold"
            >
              Save Access Policy
            </button>
          </form>

          <div className="lg:col-span-7 p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3 text-xs">
            <h3 className="text-sm font-semibold text-white">Active Access Policies ({accessPolicies.length})</h3>
            {accessPolicies.map(pol => (
              <div key={pol.id} className="p-3.5 rounded-lg bg-slate-950 border border-slate-800 space-y-1">
                <div className="font-medium text-white">{pol.policyName}</div>
                <div className="font-mono text-[11px] text-emerald-400">
                  {pol.consumingService} · {pol.workloadIdentity}
                </div>
                <div className="text-slate-400">
                  Env: {pol.environment} · Purposes: {pol.allowedPurposes.join(', ')} · Max Lease: {pol.maxLeaseSeconds}s
                </div>
              </div>
            ))}
            {accessPolicies.length === 0 && (
              <p className="text-slate-500 py-6 text-center">
                Default strict workload, tenant, and environment isolation policies are active.
              </p>
            )}
          </div>
        </div>
      )}

      {/* 7. INTEGRATION REGISTRY */}
      {section === 'integrations' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <form
            onSubmit={handleRegisterIntegration}
            className="lg:col-span-4 p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3 text-xs"
          >
            <h3 className="text-sm font-semibold text-white">Register Service Integration</h3>
            <input
              required
              placeholder="Service ID (e.g. fleet-tracker)"
              value={integrationForm.serviceName}
              onChange={e => setIntegrationForm({ ...integrationForm, serviceName: e.target.value })}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
            />
            <input
              required
              placeholder="Display Name"
              value={integrationForm.displayName}
              onChange={e => setIntegrationForm({ ...integrationForm, displayName: e.target.value })}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
            />
            <input
              required
              placeholder="Verified Workload Identity Email"
              value={integrationForm.workloadIdentity}
              onChange={e => setIntegrationForm({ ...integrationForm, workloadIdentity: e.target.value })}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
            />
            <input
              placeholder="Notes (optional)"
              value={integrationForm.notes}
              onChange={e => setIntegrationForm({ ...integrationForm, notes: e.target.value })}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
            />
            <label className="flex items-center gap-2 text-slate-300">
              <input
                type="checkbox"
                checked={integrationForm.keylessOnly}
                onChange={e => setIntegrationForm({ ...integrationForm, keylessOnly: e.target.checked })}
              />
              <span>Keyless workload identity only (blocks static keys)</span>
            </label>
            <button
              type="submit"
              className="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold"
            >
              Register Integration
            </button>
          </form>

          <div className="lg:col-span-8 grid grid-cols-1 md:grid-cols-2 gap-3 text-xs content-start">
            {integrations.map(int => (
              <div key={int.id} className="p-4 rounded-xl bg-slate-900 border border-slate-800 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-white">{int.displayName}</span>
                  <span className={`font-mono text-[11px] uppercase font-semibold ${statusTextStyle(int.status)}`}>
                    {int.status}
                  </span>
                </div>
                <div className="font-mono text-[11px] text-emerald-400 break-all">{int.workloadIdentity}</div>
                <div className="text-[11px] text-slate-400">
                  {int.adapterMode} · Keyless: {int.keylessOnly ? 'YES' : 'NO'}
                </div>
                {int.notes && <p className="text-[11px] text-slate-500 leading-relaxed">{int.notes}</p>}
              </div>
            ))}
            {integrations.length === 0 && (
              <div className="md:col-span-2 p-8 rounded-xl bg-slate-900 border border-slate-800 text-center text-slate-500">
                No runtime workload identities registered yet. Configure environment identities or register an
                integration on the left.
              </div>
            )}
          </div>
        </div>
      )}

      {/* 8. AUDIT, ACCESS EVENTS & SECURITY ALERTS */}
      {section === 'audit' && (
        <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setAuditSubTab('ledger')}
                className={`px-3 py-1.5 rounded-lg font-medium ${
                  auditSubTab === 'ledger' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Tamper-Evident Audit Ledger ({auditEvents.length})
              </button>
              <button
                type="button"
                onClick={() => setAuditSubTab('access_events')}
                className={`px-3 py-1.5 rounded-lg font-medium ${
                  auditSubTab === 'access_events' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Credential Access Events ({accessEvents.length})
              </button>
              <button
                type="button"
                onClick={() => setAuditSubTab('alerts')}
                className={`px-3 py-1.5 rounded-lg font-medium flex items-center gap-1.5 ${
                  auditSubTab === 'alerts' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
                <span>Security Alerts ({alerts.length})</span>
              </button>
            </div>
          </div>

          {auditSubTab === 'ledger' && (
            <div className="space-y-2 max-h-[460px] overflow-y-auto">
              {auditEvents.map(evt => (
                <div key={evt.id} className="p-3.5 rounded-lg bg-slate-950 border border-slate-800 space-y-1">
                  <div className="flex items-center justify-between font-mono text-[11px]">
                    <span className="text-emerald-400">{evt.action}</span>
                    <span className="text-slate-500">{new Date(evt.timestamp).toLocaleString()}</span>
                  </div>
                  <div className="text-slate-200">{evt.details}</div>
                  <div className="text-[11px] text-slate-500 font-mono">
                    Actor: {evt.actor} ({evt.actorRole}) · Outcome:{' '}
                    <span className={statusTextStyle(evt.outcome || evt.result)}>{evt.outcome || evt.result}</span>
                    {' · '}Corr: {evt.correlationId || evt.id}
                  </div>
                </div>
              ))}
              {auditEvents.length === 0 && (
                <p className="py-8 text-center text-slate-500">No CS-SCME audit events recorded yet.</p>
              )}
            </div>
          )}

          {auditSubTab === 'access_events' && (
            <div className="space-y-2 max-h-[460px] overflow-y-auto">
              {accessEvents.map(ev => (
                <div key={ev.id} className="p-3.5 rounded-lg bg-slate-950 border border-slate-800 space-y-1">
                  <div className="flex items-center justify-between font-mono text-[11px]">
                    <span className={`font-semibold ${statusTextStyle(ev.outcome)}`}>
                      {ev.outcome} · {ev.operation}
                    </span>
                    <span className="text-slate-500">{new Date(ev.createdAt).toLocaleString()}</span>
                  </div>
                  <div className="text-slate-200">
                    Credential: <span className="font-mono">{ev.credentialName || ev.credentialId || 'n/a'}</span> ·
                    Service: <span className="font-mono">{ev.consumingService || 'n/a'}</span>
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono">
                    Workload: {ev.workloadIdentity || ev.actorIdentity} · Env: {ev.environment}
                    {ev.denialReason ? ` · Reason: ${ev.denialReason}` : ''}
                  </div>
                </div>
              ))}
              {accessEvents.length === 0 && (
                <p className="py-8 text-center text-slate-500">No runtime credential access events recorded yet.</p>
              )}
            </div>
          )}

          {auditSubTab === 'alerts' && (
            <div className="space-y-2 max-h-[460px] overflow-y-auto">
              {alerts.map(alert => (
                <div key={alert.id} className="p-3.5 rounded-lg bg-slate-950 border border-slate-800 space-y-1">
                  <div className="flex items-center justify-between font-mono text-[11px]">
                    <span className={`uppercase font-semibold ${statusTextStyle(alert.severity)}`}>
                      {alert.severity} · {alert.alertType}
                    </span>
                    <span className="text-slate-500">{new Date(alert.createdAt).toLocaleString()}</span>
                  </div>
                  <div className="text-slate-200">{alert.message}</div>
                  <div className="text-[11px] text-slate-500 font-mono">
                    Actor/Workload: {alert.actorOrWorkload} · Corr: {alert.correlationId}
                  </div>
                </div>
              ))}
              {alerts.length === 0 && (
                <p className="py-8 text-center text-slate-500">No unauthorized access attempts or expiry warnings.</p>
              )}
            </div>
          )}
        </div>
      )}

      {/* LIFECYCLE ACTION MODAL (ROTATE / ROLLBACK / SUSPEND / REVOKE) */}
      {selectedCred && modalMode && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form
            onSubmit={handleLifecycleModalSubmit}
            className="w-full max-w-lg p-5 rounded-xl bg-slate-900 border border-slate-700 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-semibold text-white capitalize">
                {modalMode} Credential — {selectedCred.credentialName}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setModalMode(null);
                  setSelectedCred(null);
                }}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Operational Reason (Audited)</label>
              <input
                required
                value={modalReason}
                onChange={e => setModalReason(e.target.value)}
                placeholder="Change window or incident reference"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200"
              />
            </div>

            {modalMode === 'rotate' && (
              <div>
                <label className="text-slate-400 block mb-1">
                  Replacement Secret Value (leave blank for CSPRNG internal types)
                </label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={modalReplacementSecret}
                  onChange={e => setModalReplacementSecret(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
                />
              </div>
            )}

            <div>
              <label className="text-slate-400 block mb-1">
                Dual-Control Approval (Required for PRODUCTION &amp; Emergency Actions)
              </label>
              <select
                value={modalApprovalId}
                onChange={e => setModalApprovalId(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 font-mono"
              >
                <option value="">None (non-production only)</option>
                {activeApprovals.map(a => (
                  <option key={a.approvalId} value={a.approvalId}>
                    {a.approvalId} ({a.operationType} · by {a.approverId})
                  </option>
                ))}
              </select>
            </div>

            {(modalMode === 'rotate' || modalMode === 'revoke') && (
              <label className="flex items-center gap-2 text-slate-300">
                <input
                  type="checkbox"
                  checked={modalEmergency}
                  onChange={e => setModalEmergency(e.target.checked)}
                />
                <span>Emergency security response (immediate cutover &amp; consumer alert)</span>
              </label>
            )}

            {modalMode === 'revoke' && (
              <label className="flex items-center gap-2 text-rose-300">
                <input
                  type="checkbox"
                  checked={modalDestroyVersions}
                  onChange={e => setModalDestroyVersions(e.target.checked)}
                />
                <span>Irreversibly destroy underlying secret versions</span>
              </label>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setModalMode(null);
                  setSelectedCred(null);
                }}
                className="px-3.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-300 hover:text-white"
              >
                Cancel
              </button>
              <button
                type="submit"
                className={`px-4 py-2 rounded-lg font-semibold text-white ${
                  modalMode === 'revoke'
                    ? 'bg-rose-600 hover:bg-rose-500'
                    : 'bg-emerald-600 hover:bg-emerald-500'
                }`}
              >
                Confirm {modalMode}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

export default ScmeSecurityPortal;
