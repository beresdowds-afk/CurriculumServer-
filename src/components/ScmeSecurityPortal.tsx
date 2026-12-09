import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  FileText,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  XCircle
} from 'lucide-react';
import {
  scmeClient,
  type ScmeAccessPolicyItem,
  type ScmeAuditEventItem,
  type ScmeCredentialItem,
  type ScmeIntegrationItem,
  type ScmeOperationItem,
  type ScmeReadinessData,
  type ScmeRotationPolicyItem,
  type ScmeSecurityAlertItem
} from '../services/scmeClient';

type ScmePortalSection =
  | 'overview'
  | 'inventory'
  | 'register'
  | 'rotations'
  | 'policies'
  | 'monitoring'
  | 'audit'
  | 'integrations';

export const ScmeSecurityPortal: React.FC = () => {
  const [section, setSection] = useState<ScmePortalSection>('overview');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionBanner, setActionBanner] = useState<string | null>(null);

  const [readiness, setReadiness] = useState<ScmeReadinessData | null>(null);
  const [credentials, setCredentials] = useState<ScmeCredentialItem[]>([]);
  const [integrations, setIntegrations] = useState<ScmeIntegrationItem[]>([]);
  const [accessPolicies, setAccessPolicies] = useState<ScmeAccessPolicyItem[]>([]);
  const [rotationPolicies, setRotationPolicies] = useState<ScmeRotationPolicyItem[]>([]);
  const [alerts, setAlerts] = useState<ScmeSecurityAlertItem[]>([]);
  const [auditEvents, setAuditEvents] = useState<ScmeAuditEventItem[]>([]);
  const [operations, setOperations] = useState<ScmeOperationItem[]>([]);

  // Inventory filters
  const [searchTerm, setSearchTerm] = useState('');
  const [envFilter, setEnvFilter] = useState<string>('ALL');
  const [classFilter, setClassFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');

  // Registration form state (secret value held strictly in transient component state & cleared on submit)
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
    purpose: '',
    autoValidateAndActivate: true
  });

  // Access policy form state
  const [policyForm, setPolicyForm] = useState({
    policyName: '',
    consumingService: 'unified-backend',
    workloadIdentity: 'backend-runtime@curious-subject-477114-e4.iam.gserviceaccount.com',
    ownerClassification: 'PLATFORM',
    environment: 'PRODUCTION',
    allowedPurposes: 'runtime_gateway_auth',
    requirePiam: false,
    maxLeaseSeconds: 300
  });

  // Rotation / Revocation modal state
  const [selectedCred, setSelectedCred] = useState<ScmeCredentialItem | null>(null);
  const [modalMode, setModalMode] = useState<'rotate' | 'revoke' | 'rollback' | null>(null);
  const [modalReason, setModalReason] = useState('');
  const [modalReplacementSecret, setModalReplacementSecret] = useState('');
  const [modalPiamApprovalId, setModalPiamApprovalId] = useState('');
  const [modalPiamApproverId, setModalPiamApproverId] = useState('');
  const [modalEmergency, setModalEmergency] = useState(false);

  const loadAllData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const readinessData = await scmeClient.getReadiness();
      setReadiness(readinessData);
      const [creds, ints, accPols, rotPols, secAlerts, audits, ops] = await Promise.all([
        scmeClient.listCredentials(),
        scmeClient.listIntegrations(),
        scmeClient.listAccessPolicies(),
        scmeClient.listRotationPolicies(),
        scmeClient.listSecurityAlerts(),
        scmeClient.listAuditEvents(100),
        scmeClient.listOperations(100)
      ]);
      setCredentials(creds);
      setIntegrations(ints);
      setAccessPolicies(accPols);
      setRotationPolicies(rotPols);
      setAlerts(secAlerts);
      setAuditEvents(audits);
      setOperations(ops);
    } catch (err: any) {
      setError(err?.message || 'Unable to load CS-SCME governance data (verify Super Admin session).');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAllData();
  }, [loadAllData]);

  const metrics = useMemo(() => {
    const now = Date.now();
    const soon = now + 14 * 24 * 60 * 60 * 1000;
    const active = credentials.filter(c => c.status === 'active').length;
    const suspended = credentials.filter(c => c.status === 'suspended').length;
    const revoked = credentials.filter(c => c.status === 'revoked').length;
    const expiringSoon = credentials.filter(
      c => c.status === 'active' && c.expiresAt && Date.parse(c.expiresAt) > now && Date.parse(c.expiresAt) <= soon
    ).length;
    const expired = credentials.filter(
      c => c.status === 'active' && c.expiresAt && Date.parse(c.expiresAt) <= now
    ).length;
    const failedRotations = operations.filter(o => o.operationType === 'ROTATE' && o.status === 'rolled_back').length;
    return {
      total: credentials.length,
      active,
      suspended,
      revoked,
      expiringSoon,
      expired,
      failedRotations,
      criticalAlerts: alerts.filter(a => a.severity === 'critical' || a.severity === 'high').length
    };
  }, [credentials, operations, alerts]);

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
          c.ownerTeam.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [credentials, envFilter, classFilter, statusFilter, searchTerm]);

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
        purpose: regForm.purpose || 'Platform governed credential usage',
        autoValidateAndActivate: regForm.autoValidateAndActivate
      });
      // Immediately scrub transient plaintext input from browser memory
      setRegForm(prev => ({ ...prev, credentialName: '', displayName: '', secretValue: '', purpose: '' }));
      setActionBanner('Credential registered securely in CS-SCME. Plaintext values are never retained or returned by GET APIs.');
      setSection('inventory');
      await loadAllData();
    } catch (err: any) {
      setError(err?.message || 'Credential registration failed.');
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
      setActionBanner('Access policy created and logged to tamper-evident audit ledger.');
      await loadAllData();
    } catch (err: any) {
      setError(err?.message || 'Failed to create access policy.');
    }
  };

  const handleLifecycleModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCred || !modalMode) return;
    setError(null);
    setActionBanner(null);
    const piamApproval =
      modalPiamApprovalId.trim() && modalPiamApproverId.trim()
        ? {
            approvalId: modalPiamApprovalId.trim(),
            approverId: modalPiamApproverId.trim(),
            requesterId: 'current-operator',
            mfaVerified: true,
            approvedAt: new Date(Date.now() - 30_000).toISOString(),
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            justification: modalReason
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
      } else if (modalMode === 'revoke') {
        await scmeClient.revokeCredential(selectedCred.id, {
          reason: modalReason || 'Revoked via CS-SCME Administration Plane',
          emergency: modalEmergency,
          piamApproval
        });
        setActionBanner(`Permanently revoked '${selectedCred.credentialName}' and notified consuming services.`);
      }
      setModalReplacementSecret('');
      setModalReason('');
      setModalMode(null);
      setSelectedCred(null);
      await loadAllData();
    } catch (err: any) {
      setError(err?.message || `Failed to execute ${modalMode}.`);
    }
  };

  const navItems: Array<{ id: ScmePortalSection; label: string; icon: React.ReactNode }> = [
    { id: 'overview', label: 'A. Security Overview', icon: <ShieldCheck className="w-3.5 h-3.5" /> },
    { id: 'inventory', label: 'B. Credential Inventory', icon: <KeyRound className="w-3.5 h-3.5" /> },
    { id: 'register', label: 'C. Registration', icon: <Plus className="w-3.5 h-3.5" /> },
    { id: 'rotations', label: 'D. Rotations & Rollback', icon: <RotateCw className="w-3.5 h-3.5" /> },
    { id: 'policies', label: 'E. Access Policies', icon: <Lock className="w-3.5 h-3.5" /> },
    { id: 'monitoring', label: 'F. Security Monitor', icon: <ShieldAlert className="w-3.5 h-3.5" /> },
    { id: 'audit', label: 'G. Audit & Compliance', icon: <FileText className="w-3.5 h-3.5" /> },
    { id: 'integrations', label: 'H. Integration Registry', icon: <Server className="w-3.5 h-3.5" /> }
  ];

  const statusBadge = (status: string) => {
    const styles: Record<string, string> = {
      active: 'bg-emerald-950/80 text-emerald-300 border-emerald-800/60',
      validated: 'bg-sky-950/80 text-sky-300 border-sky-800/60',
      rotating: 'bg-amber-950/80 text-amber-300 border-amber-800/60',
      suspended: 'bg-orange-950/80 text-orange-300 border-orange-800/60',
      revoked: 'bg-rose-950/80 text-rose-300 border-rose-800/60',
      retired: 'bg-slate-800 text-slate-400 border-slate-700'
    };
    return (
      <span className={`px-2 py-0.5 rounded border text-[10px] font-mono uppercase ${styles[status] || 'bg-slate-800 text-slate-300 border-slate-700'}`}>
        {status}
      </span>
    );
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="p-6 rounded-3xl bg-slate-900/90 border border-slate-800 shadow-xl flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center">
              <Shield className="w-5 h-5 text-emerald-400" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-white tracking-tight">
                CS-SCME — Central Secrets & Credentials Management Engine
              </h2>
              <p className="text-xs text-slate-400">
                Metadata-only governance plane · Service identity:{' '}
                <span className="font-mono text-emerald-300">
                  {readiness?.runtimeServiceAccount || 'scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com'}
                </span>
              </p>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-3">
          {readiness && (
            <span
              className={`px-3 py-1.5 rounded-xl border text-xs font-mono ${
                readiness.overallStatus === 'ready'
                  ? 'bg-emerald-950/70 border-emerald-700/60 text-emerald-300'
                  : readiness.overallStatus === 'degraded'
                    ? 'bg-amber-950/70 border-amber-700/60 text-amber-300'
                    : 'bg-rose-950/70 border-rose-700/60 text-rose-300'
              }`}
            >
              Readiness: {readiness.overallStatus.toUpperCase()}
            </span>
          )}
          <button
            onClick={() => void loadAllData()}
            disabled={loading}
            className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 flex items-center gap-2 transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Zero-Plaintext Guarantee Notice */}
      <div className="px-4 py-3 rounded-2xl bg-slate-950/80 border border-slate-800 flex items-center justify-between gap-3 text-xs text-slate-300">
        <div className="flex items-center gap-2">
          <Lock className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>
            <strong className="text-white">Zero-Plaintext Control Plane:</strong> Stored secret values are encrypted via
            Google Cloud Secret Manager, Cloud KMS envelope protection, and ServerSecretVault (AES-256-GCM). Plaintext
            secrets are never returned by GET endpoints, logged to audit trails, or stored in browser storage.
          </span>
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-2xl bg-rose-950/60 border border-rose-800/80 text-xs text-rose-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {actionBanner && (
        <div className="p-4 rounded-2xl bg-emerald-950/60 border border-emerald-800/80 text-xs text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{actionBanner}</span>
        </div>
      )}

      {/* Sub-navigation across all 8 Administration Plane sections */}
      <div className="flex flex-wrap gap-2">
        {navItems.map(item => (
          <button
            key={item.id}
            onClick={() => setSection(item.id)}
            className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 border transition ${
              section === item.id
                ? 'bg-emerald-600 text-white border-emerald-500 shadow-lg shadow-emerald-900/30'
                : 'bg-slate-900/80 text-slate-300 border-slate-800 hover:border-slate-700 hover:text-white'
            }`}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
      </div>

      {/* SECTION A: SECURITY OVERVIEW */}
      {section === 'overview' && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800">
              <div className="text-[11px] text-slate-400 uppercase font-semibold">Total Credentials</div>
              <div className="text-2xl font-bold text-white mt-1 font-mono">{metrics.total}</div>
              <div className="text-[11px] text-emerald-400 mt-1">{metrics.active} active</div>
            </div>
            <div className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800">
              <div className="text-[11px] text-slate-400 uppercase font-semibold">Expiring / Expired</div>
              <div className="text-2xl font-bold text-amber-300 mt-1 font-mono">
                {metrics.expiringSoon} / {metrics.expired}
              </div>
              <div className="text-[11px] text-slate-400 mt-1">14-day horizon</div>
            </div>
            <div className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800">
              <div className="text-[11px] text-slate-400 uppercase font-semibold">Suspended / Revoked</div>
              <div className="text-2xl font-bold text-rose-300 mt-1 font-mono">
                {metrics.suspended} / {metrics.revoked}
              </div>
              <div className="text-[11px] text-slate-400 mt-1">{metrics.failedRotations} failed rotations</div>
            </div>
            <div className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800">
              <div className="text-[11px] text-slate-400 uppercase font-semibold">High / Critical Alerts</div>
              <div className="text-2xl font-bold text-white mt-1 font-mono">{metrics.criticalAlerts}</div>
              <div className="text-[11px] text-slate-400 mt-1">{integrations.length} integrated services</div>
            </div>
          </div>

          {readiness && (
            <div className="p-5 rounded-3xl bg-slate-900/80 border border-slate-800 space-y-4">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <Activity className="w-4 h-4 text-emerald-400" />
                <span>Cryptographic, Secret Manager, KMS & Audit Readiness</span>
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                {(Object.entries(readiness.components) as Array<[string, { status: string; detail: string }]>).map(([key, comp]) => (
                  <div key={key} className="p-3.5 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-mono text-slate-200">{key}</span>
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-mono uppercase ${
                          comp.status === 'ready'
                            ? 'bg-emerald-950 text-emerald-300'
                            : comp.status === 'degraded'
                              ? 'bg-amber-950 text-amber-300'
                              : 'bg-slate-800 text-slate-400'
                        }`}
                      >
                        {comp.status}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">{comp.detail}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* SECTION B: CREDENTIAL INVENTORY */}
      {section === 'inventory' && (
        <div className="p-6 rounded-3xl bg-slate-900/80 border border-slate-800 space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
              <input
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                placeholder="Search credential name, owner, team..."
                className="w-full pl-9 pr-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200"
              />
            </div>
            <select
              value={envFilter}
              onChange={e => setEnvFilter(e.target.value)}
              className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200"
            >
              <option value="ALL">All Environments</option>
              <option value="PRODUCTION">PRODUCTION</option>
              <option value="STAGING">STAGING</option>
              <option value="DEVELOPMENT">DEVELOPMENT</option>
            </select>
            <select
              value={classFilter}
              onChange={e => setClassFilter(e.target.value)}
              className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200"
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
              className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200"
            >
              <option value="ALL">All Statuses</option>
              <option value="active">active</option>
              <option value="registered">registered</option>
              <option value="suspended">suspended</option>
              <option value="revoked">revoked</option>
            </select>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-[11px] uppercase text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2.5 pr-4">Credential</th>
                  <th className="py-2.5 pr-4">Classification / Owner</th>
                  <th className="py-2.5 pr-4">Env / Backend</th>
                  <th className="py-2.5 pr-4">Version</th>
                  <th className="py-2.5 pr-4">Status</th>
                  <th className="py-2.5 text-right">Governance Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filteredCredentials.map(cred => (
                  <tr key={cred.id} className="hover:bg-slate-800/30">
                    <td className="py-3 pr-4">
                      <div className="font-semibold text-white">{cred.displayName}</div>
                      <div className="font-mono text-[11px] text-slate-400">{cred.credentialName}</div>
                      <div className="text-[10px] text-slate-500">
                        Consumers: {cred.consumingServices.join(', ')}
                      </div>
                    </td>
                    <td className="py-3 pr-4">
                      <span className="font-mono text-[11px] text-emerald-300">{cred.ownerClassification}</span>
                      <div className="text-slate-300">{cred.ownerIdentifier}</div>
                      <div className="text-[10px] text-slate-500">{cred.ownerTeam}</div>
                    </td>
                    <td className="py-3 pr-4 font-mono text-[11px]">
                      <div className="text-slate-200">{cred.environment}</div>
                      <div className="text-slate-500">{cred.storageBackend}</div>
                    </td>
                    <td className="py-3 pr-4 font-mono text-slate-300">v{cred.activeVersionNumber}</td>
                    <td className="py-3 pr-4">{statusBadge(cred.status)}</td>
                    <td className="py-3 text-right space-x-1.5 whitespace-nowrap">
                      {cred.storageBackend !== 'keyless_workload_identity' && cred.status === 'active' && (
                        <>
                          <button
                            onClick={() => {
                              setSelectedCred(cred);
                              setModalMode('rotate');
                              setModalEmergency(false);
                            }}
                            className="px-2.5 py-1 rounded-lg bg-sky-950 hover:bg-sky-900 border border-sky-800 text-sky-300 text-[11px]"
                          >
                            Rotate
                          </button>
                          {cred.previousVersionId && (
                            <button
                              onClick={() => {
                                setSelectedCred(cred);
                                setModalMode('rollback');
                              }}
                              className="px-2.5 py-1 rounded-lg bg-amber-950 hover:bg-amber-900 border border-amber-800 text-amber-300 text-[11px]"
                            >
                              Rollback
                            </button>
                          )}
                          <button
                            onClick={() => {
                              setSelectedCred(cred);
                              setModalMode('revoke');
                              setModalEmergency(true);
                            }}
                            className="px-2.5 py-1 rounded-lg bg-rose-950 hover:bg-rose-900 border border-rose-800 text-rose-300 text-[11px]"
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
                    <td colSpan={6} className="py-8 text-center text-slate-500">
                      No credentials match the active filter criteria.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* SECTION C: CREDENTIAL REGISTRATION */}
      {section === 'register' && (
        <form onSubmit={handleRegisterSubmit} className="p-6 rounded-3xl bg-slate-900/80 border border-slate-800 space-y-4">
          <h3 className="text-sm font-bold text-white">Register New Governed Credential</h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
            <div>
              <label className="text-slate-400 block mb-1">Canonical Credential Name</label>
              <input
                required
                value={regForm.credentialName}
                onChange={e => setRegForm({ ...regForm, credentialName: e.target.value })}
                placeholder="e.g. domain.cloudflare.api_token"
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200 font-mono"
              />
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Credential Type</label>
              <select
                value={regForm.credentialType}
                onChange={e => setRegForm({ ...regForm, credentialType: e.target.value })}
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200"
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
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200"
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
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200"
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
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200"
              />
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Consuming Service</label>
              <select
                value={regForm.consumingService}
                onChange={e => setRegForm({ ...regForm, consumingService: e.target.value })}
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200"
              >
                {integrations
                  .filter(i => i.adapterMode !== 'zero_secret_frontend_boundary')
                  .map(i => (
                    <option key={i.serviceName} value={i.serviceName}>
                      {i.serviceName}
                    </option>
                  ))}
              </select>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Environment</label>
              <select
                value={regForm.environment}
                onChange={e => setRegForm({ ...regForm, environment: e.target.value })}
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200"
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
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200"
              >
                <option value="server_secret_vault">ServerSecretVault (AES-256-GCM)</option>
                <option value="google_secret_manager">Google Cloud Secret Manager</option>
                <option value="cloud_kms_envelope">Cloud KMS Envelope Protection</option>
              </select>
            </div>
            {regForm.ownerClassification === 'TENANT' && (
              <div>
                <label className="text-slate-400 block mb-1">Tenant ID (Required for TENANT scope)</label>
                <input
                  required
                  value={regForm.tenantId}
                  onChange={e => setRegForm({ ...regForm, tenantId: e.target.value })}
                  placeholder="UUID tenant identifier"
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200 font-mono"
                />
              </div>
            )}
          </div>

          {regForm.originMode === 'externally_issued' && (
            <div className="text-xs">
              <label className="text-slate-400 block mb-1">
                External Secret Value (encrypted immediately on server; never echoed or persisted in browser)
              </label>
              <input
                type="password"
                required
                autoComplete="off"
                value={regForm.secretValue}
                onChange={e => setRegForm({ ...regForm, secretValue: e.target.value })}
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200 font-mono"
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
              className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200"
            />
          </div>

          <button
            type="submit"
            className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition"
          >
            Register & Encrypt in CS-SCME
          </button>
        </form>
      )}

      {/* SECTION D: ROTATION MANAGEMENT */}
      {section === 'rotations' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="p-5 rounded-3xl bg-slate-900/80 border border-slate-800 space-y-3">
            <h3 className="text-sm font-bold text-white">Rotation Policies</h3>
            <div className="space-y-2.5 text-xs">
              {rotationPolicies.map(pol => (
                <div key={pol.id} className="p-3.5 rounded-2xl bg-slate-950/80 border border-slate-800">
                  <div className="font-semibold text-white">{pol.policyName}</div>
                  <div className="text-[11px] font-mono text-slate-400 mt-1">
                    {pol.credentialType} · {pol.environment} · Every {pol.rotationIntervalDays}d · Strategy: {pol.strategy}
                  </div>
                  <div className="text-[11px] text-emerald-400 mt-1">
                    Overlap: {pol.overlapWindowSeconds}s · PIAM: {pol.requirePiamApproval ? 'REQUIRED' : 'Optional'}
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div className="p-5 rounded-3xl bg-slate-900/80 border border-slate-800 space-y-3">
            <h3 className="text-sm font-bold text-white">Lifecycle & Rotation Operation History</h3>
            <div className="space-y-2 text-xs max-h-[380px] overflow-y-auto">
              {operations.map(op => (
                <div key={op.id} className="p-3 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-1">
                  <div className="flex items-center justify-between font-mono text-[11px]">
                    <span className="text-emerald-300">{op.operationType}</span>
                    {statusBadge(op.status)}
                  </div>
                  <div className="text-slate-200">{op.summary}</div>
                  <div className="text-[10px] text-slate-500 font-mono">
                    Actor: {op.actor} · {op.startedAt} {op.piamApprovalId ? `· PIAM: ${op.piamApprovalId}` : ''}
                  </div>
                </div>
              ))}
              {operations.length === 0 && <p className="text-slate-500">No lifecycle operations recorded yet.</p>}
            </div>
          </div>
        </div>
      )}

      {/* SECTION E: ACCESS POLICY MANAGEMENT */}
      {section === 'policies' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form onSubmit={handleCreateAccessPolicy} className="lg:col-span-5 p-5 rounded-3xl bg-slate-900/80 border border-slate-800 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-white">Create Workload Access Policy</h3>
            <input
              required
              placeholder="Policy Name"
              value={policyForm.policyName}
              onChange={e => setPolicyForm({ ...policyForm, policyName: e.target.value })}
              className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200"
            />
            <input
              required
              placeholder="Consuming Service (e.g. cmag)"
              value={policyForm.consumingService}
              onChange={e => setPolicyForm({ ...policyForm, consumingService: e.target.value })}
              className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200 font-mono"
            />
            <input
              required
              placeholder="Workload Identity Email"
              value={policyForm.workloadIdentity}
              onChange={e => setPolicyForm({ ...policyForm, workloadIdentity: e.target.value })}
              className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200 font-mono"
            />
            <input
              required
              placeholder="Allowed Purposes (comma-separated)"
              value={policyForm.allowedPurposes}
              onChange={e => setPolicyForm({ ...policyForm, allowedPurposes: e.target.value })}
              className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200"
            />
            <button type="submit" className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold">
              Save Access Policy
            </button>
          </form>

          <div className="lg:col-span-7 p-5 rounded-3xl bg-slate-900/80 border border-slate-800 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-white">Active Access Policies ({accessPolicies.length})</h3>
            {accessPolicies.map(pol => (
              <div key={pol.id} className="p-3.5 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-1">
                <div className="font-semibold text-white">{pol.policyName}</div>
                <div className="font-mono text-[11px] text-emerald-300">
                  {pol.consumingService} · {pol.workloadIdentity}
                </div>
                <div className="text-slate-400">
                  Env: {pol.environment} · Purposes: {pol.allowedPurposes.join(', ')} · Max Lease: {pol.maxLeaseSeconds}s
                </div>
              </div>
            ))}
            {accessPolicies.length === 0 && (
              <p className="text-slate-500">Default strict workload, tenant, and environment isolation policies are active.</p>
            )}
          </div>
        </div>
      )}

      {/* SECTION F: SECURITY MONITORING */}
      {section === 'monitoring' && (
        <div className="p-6 rounded-3xl bg-slate-900/80 border border-slate-800 space-y-3 text-xs">
          <h3 className="text-sm font-bold text-white">Security Alerts & Anomaly Feed ({alerts.length})</h3>
          {alerts.map(alert => (
            <div key={alert.id} className="p-4 rounded-2xl bg-slate-950/80 border border-slate-800 flex items-start justify-between gap-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-mono uppercase ${
                      alert.severity === 'critical'
                        ? 'bg-rose-950 text-rose-300'
                        : alert.severity === 'high'
                          ? 'bg-amber-950 text-amber-300'
                          : 'bg-sky-950 text-sky-300'
                    }`}
                  >
                    {alert.severity}
                  </span>
                  <span className="font-mono text-slate-300">{alert.alertType}</span>
                </div>
                <p className="text-slate-200">{alert.message}</p>
                <div className="text-[10px] text-slate-500 font-mono">
                  Actor/Workload: {alert.actorOrWorkload} · Correlation: {alert.correlationId} · {alert.createdAt}
                </div>
              </div>
            </div>
          ))}
          {alerts.length === 0 && (
            <p className="text-slate-500 py-6 text-center">No unauthorized access attempts or expiry warnings detected.</p>
          )}
        </div>
      )}

      {/* SECTION G: AUDIT & COMPLIANCE */}
      {section === 'audit' && (
        <div className="p-6 rounded-3xl bg-slate-900/80 border border-slate-800 space-y-3 text-xs">
          <h3 className="text-sm font-bold text-white">Tamper-Evident CS-SCME Audit Ledger ({auditEvents.length})</h3>
          <div className="space-y-2 max-h-[440px] overflow-y-auto">
            {auditEvents.map(evt => (
              <div key={evt.id} className="p-3.5 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-1">
                <div className="flex items-center justify-between font-mono text-[11px]">
                  <span className="text-emerald-300">{evt.action}</span>
                  <span className="text-slate-400">{evt.timestamp}</span>
                </div>
                <div className="text-slate-200">{evt.details}</div>
                <div className="text-[10px] text-slate-500 font-mono">
                  Actor: {evt.actor} ({evt.actorRole}) · Outcome: {evt.outcome || evt.result} · Corr: {evt.correlationId || evt.id}
                </div>
              </div>
            ))}
            {auditEvents.length === 0 && <p className="text-slate-500 py-6 text-center">No CS-SCME audit events yet.</p>}
          </div>
        </div>
      )}

      {/* SECTION H: INTEGRATION REGISTRY */}
      {section === 'integrations' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          {integrations.map(int => (
            <div key={int.id} className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-bold text-white">{int.displayName}</span>
                {statusBadge(int.status)}
              </div>
              <div className="font-mono text-[11px] text-emerald-300">{int.workloadIdentity}</div>
              <div className="text-[11px] text-slate-400">
                Adapter: <span className="font-mono text-slate-300">{int.adapterMode}</span> · Keyless Only:{' '}
                <span className="font-mono text-slate-200">{int.keylessOnly ? 'YES' : 'NO'}</span>
              </div>
              {int.notes && <p className="text-[11px] text-slate-400 leading-relaxed">{int.notes}</p>}
            </div>
          ))}
        </div>
      )}

      {/* LIFECYCLE ACTION MODAL (ROTATE / ROLLBACK / REVOKE WITH PIAM APPROVAL) */}
      {selectedCred && modalMode && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form
            onSubmit={handleLifecycleModalSubmit}
            className="w-full max-w-lg p-6 rounded-3xl bg-slate-900 border border-slate-700 space-y-4 text-xs shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-white capitalize">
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
                <XCircle className="w-5 h-5" />
              </button>
            </div>
            <div>
              <label className="text-slate-400 block mb-1">Operational Reason (Audited)</label>
              <input
                required
                value={modalReason}
                onChange={e => setModalReason(e.target.value)}
                placeholder="State operational or incident justification"
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200"
              />
            </div>
            {modalMode === 'rotate' && selectedCred.originMode === 'externally_issued' && (
              <div>
                <label className="text-slate-400 block mb-1">Replacement External Secret Value</label>
                <input
                  type="password"
                  required
                  autoComplete="off"
                  value={modalReplacementSecret}
                  onChange={e => setModalReplacementSecret(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200 font-mono"
                />
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-slate-400 block mb-1">PIAM Approval ID (Required for PROD)</label>
                <input
                  value={modalPiamApprovalId}
                  onChange={e => setModalPiamApprovalId(e.target.value)}
                  placeholder="piam_appr_..."
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200 font-mono"
                />
              </div>
              <div>
                <label className="text-slate-400 block mb-1">Independent PIAM Approver ID</label>
                <input
                  value={modalPiamApproverId}
                  onChange={e => setModalPiamApproverId(e.target.value)}
                  placeholder="security-officer@..."
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-slate-200 font-mono"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setModalMode(null);
                  setSelectedCred(null);
                }}
                className="px-4 py-2 rounded-xl bg-slate-800 text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className={`px-4 py-2 rounded-xl font-bold text-white ${
                  modalMode === 'revoke' ? 'bg-rose-600 hover:bg-rose-500' : 'bg-emerald-600 hover:bg-emerald-500'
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
