import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  FileCheck2,
  History,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  Users
} from 'lucide-react';
import type {
  OwnershipAuditLogRecord,
  OwnershipEntityType,
  OwnershipTransferRequestRecord,
  PrivilegedAppointmentRecord,
  SchoolOwnershipRecord,
  SchoolOwnershipVersionRecord,
  SignedCentralOwnershipAssertion
} from '../../packages/shared-types/src/centralOwnership';
import { centralOwnershipApiClient } from '../services/centralOwnershipApiClient';
import {
  institutionalVerificationApiClient,
  type InstitutionalVerificationOverview
} from '../services/institutionalVerificationApiClient';
import type { IndividualKycStatus } from '../../packages/shared-types/src/institutionalVerification';

type ConsoleTab =
  | 'registry'
  | 'institutional_verification'
  | 'individual_kyc_webhooks'
  | 'verify_assert'
  | 'appointments'
  | 'transfers'
  | 'audit';

const OWNERSHIP_TYPES: Array<{ value: OwnershipEntityType; label: string }> = [
  { value: 'individual', label: 'Individual Proprietor' },
  { value: 'corporate', label: 'Corporate Entity' },
  { value: 'institutional', label: 'Institutional / Mission' },
  { value: 'partnership', label: 'Partnership' },
  { value: 'trust_foundation', label: 'Trust / Foundation' },
  { value: 'government_public', label: 'Government / Public Board' }
];

export const CentralSchoolOwnershipConsole: React.FC = () => {
  const [activeTab, setActiveTab] = useState<ConsoleTab>('registry');
  const [records, setRecords] = useState<SchoolOwnershipRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [detail, setDetail] = useState<{
    record: SchoolOwnershipRecord;
    versions: SchoolOwnershipVersionRecord[];
    transfers: OwnershipTransferRequestRecord[];
    appointments: PrivilegedAppointmentRecord[];
    auditLogs: OwnershipAuditLogRecord[];
  } | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [issuedAssertion, setIssuedAssertion] = useState<SignedCentralOwnershipAssertion | null>(null);

  // Registration form
  const [regTenantId, setRegTenantId] = useState('');
  const [regAppInstanceId, setRegAppInstanceId] = useState('');
  const [regSchoolName, setRegSchoolName] = useState('');
  const [regEntityId, setRegEntityId] = useState('');
  const [regEntityName, setRegEntityName] = useState('');
  const [regOwnershipType, setRegOwnershipType] = useState<OwnershipEntityType>('corporate');
  const [regRepName, setRegRepName] = useState('');
  const [regRepEmail, setRegRepEmail] = useState('');
  const [regRepTitle, setRegRepTitle] = useState('Authorised Proprietor Representative');

  // Verification / revocation notes
  const [verificationNotes, setVerificationNotes] = useState('');
  const [revokeReason, setRevokeReason] = useState('');

  // Appointment form
  const [aptRole, setAptRole] = useState<'principal' | 'ict_system_administrator'>('principal');
  const [aptName, setAptName] = useState('');
  const [aptEmail, setAptEmail] = useState('');
  const [aptAuthority, setAptAuthority] = useState('');

  // Transfer form
  const [xfrEntityId, setXfrEntityId] = useState('');
  const [xfrEntityName, setXfrEntityName] = useState('');
  const [xfrType, setXfrType] = useState<OwnershipEntityType>('corporate');
  const [xfrOwnerName, setXfrOwnerName] = useState('');
  const [xfrOwnerEmail, setXfrOwnerEmail] = useState('');

  // Institutional Legal Verification, Educational Authorization & Deferred Individual KYC state
  const [verificationOverview, setVerificationOverview] = useState<InstitutionalVerificationOverview | null>(null);
  const [kycStatusFilter, setKycStatusFilter] = useState<'all' | IndividualKycStatus>('all');
  const [extRepId, setExtRepId] = useState('');
  const [extMonths, setExtMonths] = useState(3);
  const [extReason, setExtReason] = useState('');

  const loadRegistry = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const list = await centralOwnershipApiClient.listRecords();
      setRecords(list);
      if (list.length > 0) {
        setSelectedId(prev => prev || list[0].id);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to load Central School Ownership Registry.');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDetail = async (id: string) => {
    if (!id) return;
    setLoading(true);
    setErrorMessage(null);
    try {
      const data = await centralOwnershipApiClient.getRecordDetail(id);
      setDetail(data);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to load ownership record details.');
    } finally {
      setLoading(false);
    }
  };

  const loadVerificationOverview = async () => {
    try {
      const ov = await institutionalVerificationApiClient.getOverview();
      setVerificationOverview(ov);
    } catch {
      // Keep console operational even when institutional verification overview has no records yet
    }
  };

  useEffect(() => {
    void loadRegistry();
    void loadVerificationOverview();
  }, [loadRegistry]);

  useEffect(() => {
    if (selectedId) {
      void loadDetail(selectedId);
    }
  }, [selectedId]);

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const created = await centralOwnershipApiClient.registerRecord({
        tenantId: regTenantId.trim(),
        applicationInstanceId: regAppInstanceId.trim(),
        schoolRegisteredName: regSchoolName.trim(),
        legalEntityId: regEntityId.trim(),
        legalEntityName: regEntityName.trim(),
        ownershipType: regOwnershipType,
        initialRepresentatives: [
          {
            representativeSubject: regRepEmail.trim().toLowerCase(),
            representativeEmail: regRepEmail.trim().toLowerCase(),
            representativeFullName: regRepName.trim(),
            representativeRoleTitle: regRepTitle.trim(),
            canAppointPrincipal: true,
            canApproveTransfers: true,
            isPrimaryProprietor: true
          }
        ]
      });
      setStatusMessage(`Registered immutable school ownership record ${created.registrationTransactionId} (pending Central IAM verification).`);
      setSelectedId(created.id);
      await loadRegistry();
      await loadDetail(created.id);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Registration failed.');
    }
  };

  const handleVerifyAuthorise = async () => {
    if (!selectedId) return;
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await centralOwnershipApiClient.verifyAndAuthorise(selectedId, {
        verificationNotes: verificationNotes.trim() || 'Central IAM verified legal entity and authorised representatives.'
      });
      setStatusMessage('Ownership verified and authorised. School is now eligible for proprietor local activation.');
      await loadRegistry();
      await loadDetail(selectedId);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Verification failed.');
    }
  };

  const handleIssueAssertion = async () => {
    if (!selectedId) return;
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const signed = await centralOwnershipApiClient.issueAssertion(selectedId, {
        intendedOperation: 'activate_proprietor_membership',
        ttlSeconds: 300
      });
      setIssuedAssertion(signed);
      setStatusMessage(`Issued short-lived signed ownership assertion ${signed.payload.assertionId} (5-minute TTL, non-session token).`);
      await loadDetail(selectedId);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Assertion issuance failed.');
    }
  };

  const handleSuspendRevoke = async (action: 'suspend' | 'revoke') => {
    if (!selectedId) return;
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await centralOwnershipApiClient.suspendOrRevoke(selectedId, {
        action,
        reason: revokeReason.trim() || `Central IAM administrative ${action}.`
      });
      setStatusMessage(
        `Ownership ${action} propagated: ${res.revokedAssertionsCount} assertions invalidated and ${res.revokedLocalProprietorRolesCount} local proprietor role(s) revoked.`
      );
      await loadRegistry();
      await loadDetail(selectedId);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : `Failed to ${action} ownership.`);
    }
  };

  const handleRecordAppointment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedId) return;
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await centralOwnershipApiClient.recordAppointment(selectedId, {
        role: aptRole,
        appointeeSubject: aptEmail.trim().toLowerCase(),
        appointeeEmail: aptEmail.trim().toLowerCase(),
        appointeeFullName: aptName.trim(),
        appointingAuthoritySubject: aptAuthority.trim(),
        appointingAuthorityType: aptRole === 'principal' ? 'authorised_representative' : 'central_iam',
        authorityScope:
          aptRole === 'principal'
            ? ['school.academic.govern', 'school.administration.lead']
            : ['school.ict.operate', 'school.auth.configure_local']
      });
      setStatusMessage(`Recorded verified ${aptRole} appointment in Central IAM authority chain.`);
      await loadDetail(selectedId);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Appointment recording failed.');
    }
  };

  const handleInitiateTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedId) return;
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await centralOwnershipApiClient.initiateTransfer(selectedId, {
        toLegalEntityId: xfrEntityId.trim(),
        toLegalEntityName: xfrEntityName.trim(),
        toOwnershipType: xfrType,
        toOwnerSubject: xfrOwnerEmail.trim().toLowerCase(),
        toOwnerEmail: xfrOwnerEmail.trim().toLowerCase(),
        toOwnerFullName: xfrOwnerName.trim()
      });
      setStatusMessage('Formal Central IAM ownership transfer initiated. Complete verification and approvals before execution.');
      await loadDetail(selectedId);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Transfer initiation failed.');
    }
  };

  const handleGrantKycExtension = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!extRepId) return;
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const updated = await institutionalVerificationApiClient.extendRepresentativeKyc(extRepId, {
        extensionMonths: extMonths,
        reason: extReason.trim()
      });
      setStatusMessage(
        `Approved ${extMonths}-month individual KYC compliance extension for ${updated.fullName} (extended until ${updated.extensionUntil?.slice(0, 10) || 'updated'}).`
      );
      setExtReason('');
      await loadVerificationOverview();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to approve KYC extension.');
    }
  };

  const handleRunComplianceSweep = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await institutionalVerificationApiClient.processComplianceDeadlines();
      setStatusMessage('Processed deferred individual KYC deadlines and reminder schedules (zero schools shut down).');
      await loadVerificationOverview();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to process compliance deadlines.');
    }
  };

  const verifiedCount = records.filter(r => r.verificationStatus === 'verified' && r.authorisationStatus === 'authorised').length;
  const activeOperationalCount = records.filter(r => r.activationState === 'active_operational').length;
  const pendingCount = records.filter(r => r.activationState === 'provisioned_pending_ownership' || r.activationState === 'ownership_verified_pending_proprietor').length;
  const restrictedCount = records.filter(r => r.verificationStatus === 'suspended' || r.verificationStatus === 'revoked' || r.verificationStatus === 'disputed').length;

  return (
    <div className="space-y-6 text-slate-100">
      <header className="rounded-2xl border border-slate-800 bg-slate-900 p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-amber-400">
              <ShieldCheck className="h-4 w-4" />
              Curriculum Server Central IAM Authority
            </div>
            <h1 className="mt-1 text-xl font-bold text-white">
              Authoritative School Ownership &amp; Ownership-Authorisation Registry
            </h1>
            <p className="mt-1 max-w-3xl text-xs text-slate-400">
              Single source of truth for school legal ownership, authorised representatives, principal &amp; ICT appointment authority chains, signed short-lived ownership assertions, formal ownership transfers, and revocation reconciliation. School-instance IAM authenticates local users independently and cannot declare, transfer, or override central ownership.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              void loadRegistry();
              if (selectedId) void loadDetail(selectedId);
            }}
            className="inline-flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Reconcile Registry
          </button>
        </div>

        <div className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
            <div className="text-[11px] font-medium text-slate-400">Registered School Instances</div>
            <div className="mt-1 text-2xl font-bold text-white">{records.length}</div>
          </div>
          <div className="rounded-xl border border-emerald-900/50 bg-emerald-950/20 p-4">
            <div className="text-[11px] font-medium text-emerald-300">Verified &amp; Authorised</div>
            <div className="mt-1 text-2xl font-bold text-emerald-300">{verifiedCount}</div>
          </div>
          <div className="rounded-xl border border-sky-900/50 bg-sky-950/20 p-4">
            <div className="text-[11px] font-medium text-sky-300">Active Operational / Pending</div>
            <div className="mt-1 text-2xl font-bold text-sky-300">
              {activeOperationalCount} <span className="text-sm font-normal text-slate-400">/ {pendingCount} pending</span>
            </div>
          </div>
          <div className="rounded-xl border border-rose-900/50 bg-rose-950/20 p-4">
            <div className="text-[11px] font-medium text-rose-300">Suspended / Revoked / Disputed</div>
            <div className="mt-1 text-2xl font-bold text-rose-300">{restrictedCount}</div>
          </div>
        </div>
      </header>

      {errorMessage && (
        <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-3 text-xs text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{errorMessage}</span>
        </div>
      )}
      {statusMessage && (
        <div className="flex items-start gap-2 rounded-xl border border-emerald-500/40 bg-emerald-950/40 px-4 py-3 text-xs text-emerald-200">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
          <span>{statusMessage}</span>
        </div>
      )}

      <nav className="flex flex-wrap gap-2 border-b border-slate-800 pb-3">
        {[
          { id: 'registry' as ConsoleTab, label: 'Ownership Registry', icon: Building2 },
          { id: 'institutional_verification' as ConsoleTab, label: 'Institutional Legal & Edu Verification', icon: ShieldCheck },
          { id: 'individual_kyc_webhooks' as ConsoleTab, label: 'Deferred Individual KYC & Webhooks', icon: Users },
          { id: 'verify_assert' as ConsoleTab, label: 'Verification, Assertions & Revocation', icon: KeyRound },
          { id: 'appointments' as ConsoleTab, label: 'Principal & ICT Authority Chain', icon: UserCheck },
          { id: 'transfers' as ConsoleTab, label: 'Formal Ownership Transfers', icon: FileCheck2 },
          { id: 'audit' as ConsoleTab, label: 'Immutable Version & Audit Trail', icon: History }
        ].map(tab => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition ${
                active
                  ? 'bg-purple-600 text-white'
                  : 'border border-slate-800 bg-slate-900 text-slate-300 hover:bg-slate-800'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {tab.label}
            </button>
          );
        })}
      </nav>

      {activeTab === 'registry' && (
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
          <div className="xl:col-span-2 rounded-2xl border border-slate-800 bg-slate-900 p-5">
            <h2 className="text-sm font-bold text-white">Deployed School Ownership Records</h2>
            <p className="mt-1 text-xs text-slate-400">
              Every deployed Curriculum Flow school instance requires an independently verified Central IAM ownership record before full operational activation.
            </p>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                  <tr>
                    <th className="py-2 pr-3">School / Legal Owner</th>
                    <th className="py-2 pr-3">Entity Type</th>
                    <th className="py-2 pr-3">Verification / Auth</th>
                    <th className="py-2 pr-3">Activation State</th>
                    <th className="py-2">Ver.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {records.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-slate-400">
                        No school ownership records retrieved yet. Register a deployed school instance on the right or sign in with a verified Super Admin session.
                      </td>
                    </tr>
                  ) : (
                    records.map(rec => (
                      <tr
                        key={rec.id}
                        onClick={() => setSelectedId(rec.id)}
                        className={`cursor-pointer transition hover:bg-slate-800/50 ${
                          selectedId === rec.id ? 'bg-purple-950/30' : ''
                        }`}
                      >
                        <td className="py-3 pr-3">
                          <div className="font-semibold text-white">{rec.schoolRegisteredName}</div>
                          <div className="text-[11px] text-slate-400">
                            Legal Owner: {rec.legalEntityName} ({rec.representatives.length} rep)
                          </div>
                        </td>
                        <td className="py-3 pr-3 capitalize text-slate-300">{rec.ownershipType.replace('_', ' ')}</td>
                        <td className="py-3 pr-3">
                          <span className="font-mono text-[11px] text-slate-200">
                            {rec.verificationStatus} / {rec.authorisationStatus}
                          </span>
                        </td>
                        <td className="py-3 pr-3 font-mono text-[11px] text-amber-300">{rec.activationState}</td>
                        <td className="py-3 font-mono text-slate-300">v{rec.currentVersion}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <form onSubmit={handleRegister} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
            <h2 className="text-sm font-bold text-white">Register School Ownership Record</h2>
            <p className="text-[11px] text-slate-400">
              Distinguishes the legal owning entity from authorised individual representatives. Starts in restricted <span className="font-mono text-amber-300">provisioned_pending_ownership</span> state.
            </p>
            <input
              value={regTenantId}
              onChange={e => setRegTenantId(e.target.value)}
              placeholder="Tenant UUID"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              required
            />
            <input
              value={regAppInstanceId}
              onChange={e => setRegAppInstanceId(e.target.value)}
              placeholder="Curriculum Flow Application Instance UUID"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              required
            />
            <input
              value={regSchoolName}
              onChange={e => setRegSchoolName(e.target.value)}
              placeholder="School Registered Name"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              required
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                value={regEntityId}
                onChange={e => setRegEntityId(e.target.value)}
                placeholder="Legal Entity ID (e.g. RC-12345)"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                required
              />
              <select
                value={regOwnershipType}
                onChange={e => setRegOwnershipType(e.target.value as OwnershipEntityType)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              >
                {OWNERSHIP_TYPES.map(t => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </select>
            </div>
            <input
              value={regEntityName}
              onChange={e => setRegEntityName(e.target.value)}
              placeholder="Registered Legal Entity / Proprietor Name"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              required
            />
            <div className="border-t border-slate-800 pt-2">
              <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-slate-300">
                <Users className="h-3.5 w-3.5 text-purple-400" />
                Initial Authorised Representative
              </div>
              <div className="space-y-2">
                <input
                  value={regRepName}
                  onChange={e => setRegRepName(e.target.value)}
                  placeholder="Representative Full Name"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  required
                />
                <input
                  type="email"
                  value={regRepEmail}
                  onChange={e => setRegRepEmail(e.target.value)}
                  placeholder="Representative Verified Email"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  required
                />
                <input
                  value={regRepTitle}
                  onChange={e => setRegRepTitle(e.target.value)}
                  placeholder="Representative Role Title"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  required
                />
              </div>
            </div>
            <button
              type="submit"
              className="w-full rounded-xl bg-purple-600 px-4 py-2 text-xs font-bold text-white hover:bg-purple-500"
            >
              Register Ownership Record
            </button>
          </form>
        </div>
      )}

      {activeTab === 'verify_assert' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-4">
            <h2 className="text-sm font-bold text-white">Verify &amp; Issue Short-Lived Ownership Assertion</h2>
            <p className="text-xs text-slate-400">
              Assertions are cryptographically signed, audience-restricted, tenant-bound, anti-replay protected, and explicitly rejected as school login or session tokens.
            </p>
            <textarea
              rows={3}
              value={verificationNotes}
              onChange={e => setVerificationNotes(e.target.value)}
              placeholder="Central IAM verification findings and evidence review notes..."
              className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 text-xs text-white"
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={!selectedId}
                onClick={handleVerifyAuthorise}
                className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                Verify &amp; Authorise Ownership
              </button>
              <button
                type="button"
                disabled={!selectedId}
                onClick={handleIssueAssertion}
                className="rounded-xl bg-sky-600 px-4 py-2 text-xs font-bold text-white hover:bg-sky-500 disabled:opacity-40"
              >
                Issue 5-Min Signed Assertion
              </button>
            </div>
            {issuedAssertion && (
              <div className="rounded-xl border border-sky-500/40 bg-sky-950/30 p-4 text-xs">
                <div className="flex items-center gap-2 font-semibold text-sky-300">
                  <Lock className="h-3.5 w-3.5" />
                  Signed Assertion Issued (Not a School Session Token)
                </div>
                <div className="mt-2 font-mono text-[11px] text-slate-300 break-all">
                  ID: {issuedAssertion.payload.assertionId} · Audience: {issuedAssertion.payload.audience} · Version: v{issuedAssertion.payload.ownershipRecordVersion}
                </div>
              </div>
            )}
          </div>

          <div className="rounded-2xl border border-rose-900/50 bg-slate-900 p-5 space-y-4">
            <div className="flex items-center gap-2 text-sm font-bold text-rose-300">
              <ShieldAlert className="h-4 w-4" />
              Central Revocation &amp; Suspension Propagation
            </div>
            <p className="text-xs text-slate-400">
              Immediately invalidates outstanding ownership assertions, revokes local proprietor privileges on the target school instance, and reconciles the read-only local ownership mirror.
            </p>
            <textarea
              rows={3}
              value={revokeReason}
              onChange={e => setRevokeReason(e.target.value)}
              placeholder="Mandatory reason for suspension or revocation..."
              className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 text-xs text-white"
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={!selectedId}
                onClick={() => void handleSuspendRevoke('suspend')}
                className="rounded-xl bg-amber-600 px-4 py-2 text-xs font-bold text-white hover:bg-amber-500 disabled:opacity-40"
              >
                Suspend Ownership
              </button>
              <button
                type="button"
                disabled={!selectedId}
                onClick={() => void handleSuspendRevoke('revoke')}
                className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-500 disabled:opacity-40"
              >
                Revoke Ownership &amp; Propagate
              </button>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'appointments' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <form onSubmit={handleRecordAppointment} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
            <h2 className="text-sm font-bold text-white">Principal &amp; Privileged ICT Appointment Authority</h2>
            <p className="text-xs text-slate-400">
              Principal appointments are verified against the authoritative ownership record or governing representative. Privileged ICT designations never confer platform, database, or infrastructure control.
            </p>
            <select
              value={aptRole}
              onChange={e => setAptRole(e.target.value as 'principal' | 'ict_system_administrator')}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            >
              <option value="principal">Principal (Verified against Ownership Authority)</option>
              <option value="ict_system_administrator">Privileged ICT Staff (School-Scoped Only)</option>
            </select>
            <input
              value={aptName}
              onChange={e => setAptName(e.target.value)}
              placeholder="Appointee Full Name"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              required
            />
            <input
              type="email"
              value={aptEmail}
              onChange={e => setAptEmail(e.target.value)}
              placeholder="Appointee Email"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              required
            />
            <input
              value={aptAuthority}
              onChange={e => setAptAuthority(e.target.value)}
              placeholder="Appointing Authority Subject / Email"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              required
            />
            <button
              type="submit"
              disabled={!selectedId}
              className="rounded-xl bg-purple-600 px-4 py-2 text-xs font-bold text-white hover:bg-purple-500 disabled:opacity-40"
            >
              Record Verified Appointment
            </button>
          </form>

          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
            <h2 className="text-sm font-bold text-white">Recorded Appointments ({detail?.appointments.length || 0})</h2>
            <div className="mt-3 space-y-2">
              {(detail?.appointments || []).map(apt => (
                <div key={apt.id} className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-white">{apt.appointeeFullName} ({apt.role})</span>
                    <span className="font-mono text-[11px] text-emerald-300">{apt.status}</span>
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400">
                    Appointing Authority: {apt.appointingAuthoritySubject} ({apt.appointingAuthorityType}) · Scope: {apt.authorityScope.join(', ')}
                  </div>
                </div>
              ))}
              {(!detail || detail.appointments.length === 0) && (
                <div className="text-xs text-slate-400">No privileged appointments recorded for the selected school.</div>
              )}
            </div>
          </div>
        </div>
      )}

      {activeTab === 'transfers' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <form onSubmit={handleInitiateTransfer} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
            <h2 className="text-sm font-bold text-white">Initiate Formal Central Ownership Transfer</h2>
            <p className="text-xs text-slate-400">
              Transfers require new-owner identity verification, legal transfer evidence, and multi-party approvals. Disputed transfers lock the ownership record into restricted review.
            </p>
            <input
              value={xfrEntityId}
              onChange={e => setXfrEntityId(e.target.value)}
              placeholder="Proposed New Legal Entity ID"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              required
            />
            <input
              value={xfrEntityName}
              onChange={e => setXfrEntityName(e.target.value)}
              placeholder="Proposed New Legal Entity Name"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              required
            />
            <select
              value={xfrType}
              onChange={e => setXfrType(e.target.value as OwnershipEntityType)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
            >
              {OWNERSHIP_TYPES.map(t => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
            </select>
            <input
              value={xfrOwnerName}
              onChange={e => setXfrOwnerName(e.target.value)}
              placeholder="Proposed New Owner Full Name"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              required
            />
            <input
              type="email"
              value={xfrOwnerEmail}
              onChange={e => setXfrOwnerEmail(e.target.value)}
              placeholder="Proposed New Owner Email"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
              required
            />
            <button
              type="submit"
              disabled={!selectedId}
              className="rounded-xl bg-purple-600 px-4 py-2 text-xs font-bold text-white hover:bg-purple-500 disabled:opacity-40"
            >
              Initiate Ownership Transfer
            </button>
          </form>

          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
            <h2 className="text-sm font-bold text-white">Transfer Workflow History ({detail?.transfers.length || 0})</h2>
            <div className="mt-3 space-y-2">
              {(detail?.transfers || []).map(tr => (
                <div key={tr.id} className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-white">
                      {tr.fromLegalEntityName} → {tr.toLegalEntityName}
                    </span>
                    <span className="font-mono text-[11px] text-amber-300">{tr.status}</span>
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400">
                    Tx: {tr.transferTransactionId} · New Owner Verified: {String(tr.newOwnerIdentityVerified)} · Evidence Verified: {String(tr.transferEvidenceVerified)} · Approvals: {tr.recordedApprovals.length}/{tr.requiredApprovers.length}
                  </div>
                </div>
              ))}
              {(!detail || detail.transfers.length === 0) && (
                <div className="text-xs text-slate-400">No ownership transfer requests for the selected school.</div>
              )}
            </div>
          </div>
        </div>
      )}

      {activeTab === 'audit' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
            <h2 className="text-sm font-bold text-white">Immutable Ownership Version Chain</h2>
            <div className="mt-3 space-y-2">
              {(detail?.versions || []).map(ver => (
                <div key={ver.id} className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-white">v{ver.versionNumber} · {ver.changeType}</span>
                    <span className="font-mono text-[11px] text-slate-400">{ver.transactionId}</span>
                  </div>
                  <div className="mt-1 text-[11px] text-slate-300">{ver.changeReason}</div>
                  <div className="mt-1 text-[11px] text-slate-500">
                    Entity: {ver.legalEntityName} · Status: {ver.verificationStatus}/{ver.authorisationStatus} · Actor: {ver.actorSubject}
                  </div>
                </div>
              ))}
              {(!detail || detail.versions.length === 0) && (
                <div className="text-xs text-slate-400">Select a school ownership record to view its immutable version chain.</div>
              )}
            </div>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
            <h2 className="text-sm font-bold text-white">Append-Only Ownership Governance Audit Log</h2>
            <div className="mt-3 space-y-2">
              {(detail?.auditLogs || []).map(log => (
                <div key={log.id} className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[11px] font-semibold text-purple-300">{log.action}</span>
                    <span className="text-[11px] text-slate-500">{log.occurredAt}</span>
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400">
                    Actor: {log.actorSubject} ({log.actorRole}){log.transactionId ? ` · Tx: ${log.transactionId}` : ''}
                  </div>
                </div>
              ))}
              {(!detail || detail.auditLogs.length === 0) && (
                <div className="text-xs text-slate-400">No ownership audit entries loaded yet.</div>
              )}
            </div>
          </div>
        </div>
      )}
      {activeTab === 'institutional_verification' && (
        <div className="space-y-6">
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold text-white">
                  Institutional Legal Verification (CAC / Non-CAC) &amp; Separate Educational Authorization
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Institutional legal identity (CAC via Prembly or controlled manual review for government/foreign entities) and Ministry of Education operating approval are tracked independently from deferred individual representative KYC.
                </p>
              </div>
              <div className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs">
                <div className="text-slate-400">External Provider (Prembly via CS-SCME)</div>
                <div className="mt-0.5 font-mono text-slate-200">
                  {verificationOverview?.providerHealth.configured
                    ? verificationOverview.providerHealth.liveVerified
                      ? 'Configured · Live Verified'
                      : 'Configured in SCME · Live Check Pending'
                    : 'Not Configured in CS-SCME (Manual Review Mode)'}
                </div>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
                <h3 className="text-xs font-bold uppercase tracking-wider text-purple-300">
                  Registered Legal Entities ({verificationOverview?.legalEntities.length || 0})
                </h3>
                <div className="mt-3 space-y-2">
                  {(verificationOverview?.legalEntities || []).map(entity => (
                    <div key={entity.legalEntityId} className="rounded-lg border border-slate-800 bg-slate-900 p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-white">{entity.legalName}</span>
                        <span className="font-mono text-[11px] text-amber-300">{entity.verificationStatus}</span>
                      </div>
                      <div className="mt-1 text-[11px] text-slate-400">
                        {entity.jurisdictionCode} · {entity.entityClassification} · {entity.registryAuthority}
                        {entity.registrationNumber ? ` · ${entity.registrationNumber}` : ' · Non-CAC entity'}
                      </div>
                    </div>
                  ))}
                  {(!verificationOverview || verificationOverview.legalEntities.length === 0) && (
                    <p className="text-xs text-slate-400">No institutional legal entities recorded yet.</p>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
                <h3 className="text-xs font-bold uppercase tracking-wider text-sky-300">
                  Legal Entity ↔ School Links ({verificationOverview?.schoolLinks.length || 0})
                </h3>
                <div className="mt-3 space-y-2">
                  {(verificationOverview?.schoolLinks || []).map(link => (
                    <div key={link.linkId} className="rounded-lg border border-slate-800 bg-slate-900 p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-white">{link.schoolRegisteredName}</span>
                        <span className="font-mono text-[11px] text-emerald-300">
                          {link.relationshipVerified ? 'link_verified' : 'link_pending_review'}
                        </span>
                      </div>
                      <div className="mt-1 text-[11px] text-slate-400">
                        Type: {link.relationshipType} {link.campusOrBranchLabel ? `· ${link.campusOrBranchLabel}` : ''}
                      </div>
                    </div>
                  ))}
                  {(!verificationOverview || verificationOverview.schoolLinks.length === 0) && (
                    <p className="text-xs text-slate-400">No school-to-legal-entity links recorded yet.</p>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'individual_kyc_webhooks' && (
        <div className="space-y-6">
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold text-white">
                  Deferred Individual Representative KYC (6-Month Grace Period)
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Individual KYC is tracked independently per representative and NEVER blocks school onboarding or shuts down active schools. Overdue status restricts high-risk administrative actions only.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={kycStatusFilter}
                  onChange={e => setKycStatusFilter(e.target.value as 'all' | IndividualKycStatus)}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                  aria-label="Filter individual KYC status"
                >
                  <option value="all">All KYC Statuses</option>
                  <option value="not_started">not_started</option>
                  <option value="pending">pending</option>
                  <option value="in_progress">in_progress</option>
                  <option value="verified">verified</option>
                  <option value="manual_review">manual_review</option>
                  <option value="failed">failed</option>
                  <option value="overdue">overdue</option>
                  <option value="waived_by_authorized_policy">waived_by_authorized_policy</option>
                </select>
                <button
                  type="button"
                  onClick={handleRunComplianceSweep}
                  className="rounded-lg border border-indigo-600/60 bg-indigo-950/60 px-3 py-1.5 text-xs font-semibold text-indigo-200 hover:bg-indigo-900/60"
                >
                  Run Deadline &amp; Reminder Sweep
                </button>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-6 lg:grid-cols-3">
              <div className="lg:col-span-2 space-y-2">
                {(verificationOverview?.representatives || [])
                  .filter(r => kycStatusFilter === 'all' || r.identityVerificationStatus === kycStatusFilter)
                  .map(rep => (
                    <div key={rep.representativeId} className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-white">
                          {rep.fullName} ({rep.representativeRole})
                        </span>
                        <span className="font-mono text-[11px] text-amber-300">
                          KYC: {rep.identityVerificationStatus} · Authority: {rep.authorityVerificationStatus}
                        </span>
                      </div>
                      <div className="mt-1 text-[11px] text-slate-400">
                        {rep.email} · Due: {rep.identityVerificationDueAt ? rep.identityVerificationDueAt.slice(0, 10) : 'Starts on onboarding approval'}
                        {rep.extensionUntil ? ` · Extended to: ${rep.extensionUntil.slice(0, 10)}` : ''}
                        {' · '}Restriction: {rep.complianceRestrictionStatus}
                      </div>
                    </div>
                  ))}
                {(!verificationOverview || verificationOverview.representatives.length === 0) && (
                  <p className="text-xs text-slate-400">No representative KYC compliance records loaded yet.</p>
                )}
              </div>

              <form onSubmit={handleGrantKycExtension} className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-amber-300">
                  Approve Audited KYC Extension
                </h3>
                <select
                  value={extRepId}
                  onChange={e => setExtRepId(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white"
                  required
                >
                  <option value="">Select representative…</option>
                  {(verificationOverview?.representatives || []).map(rep => (
                    <option key={rep.representativeId} value={rep.representativeId}>
                      {rep.fullName} ({rep.identityVerificationStatus})
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min={1}
                  max={verificationOverview?.policy.maxExtensionMonths || 6}
                  value={extMonths}
                  onChange={e => setExtMonths(Number(e.target.value || 1))}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white"
                />
                <textarea
                  value={extReason}
                  onChange={e => setExtReason(e.target.value)}
                  placeholder="Documented compliance reason for extension (min 8 chars)"
                  rows={3}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white"
                  required
                />
                <button
                  type="submit"
                  className="w-full rounded-lg bg-amber-600 px-3 py-2 text-xs font-bold text-white hover:bg-amber-500"
                >
                  Grant Audited Extension
                </button>
              </form>
            </div>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5">
            <h2 className="text-sm font-bold text-white">
              Prembly Webhook Reconciliation Ledger ({verificationOverview?.webhookEvents.length || 0})
            </h2>
            <div className="mt-3 space-y-2">
              {(verificationOverview?.webhookEvents || []).map(ev => (
                <div key={ev.webhookEventId} className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-slate-200">{ev.providerEventId} ({ev.eventType})</span>
                    <span className="font-mono text-[11px] text-emerald-300">{ev.processingStatus}</span>
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400">
                    Sig Verified: {String(ev.signatureVerified)} · Ref: {ev.providerReference || '—'} · Received: {ev.receivedAt}
                  </div>
                </div>
              ))}
              {(!verificationOverview || verificationOverview.webhookEvents.length === 0) && (
                <p className="text-xs text-slate-400">No Prembly webhook events recorded yet.</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
