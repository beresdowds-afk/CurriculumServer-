import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, KeyRound, Lock, QrCode, RefreshCw, ShieldCheck, UserCheck } from 'lucide-react';
import { reusableFeaturesClient } from '../services/reusableFeaturesClient';
import { ReusableFeatureGateBanner, useInstanceFeatureRecord } from './ReusableFeatureGateBanner';

export interface ParentWardSecurityWorkspaceProps {
  instanceId: string;
  schoolId: string;
  userRole: string;
}

export const ParentWardSecurityWorkspace: React.FC<ParentWardSecurityWorkspaceProps> = ({
  instanceId,
  schoolId,
  userRole
}) => {
  const { record: featureRecord, loading: featureLoading, error: featureError } =
    useInstanceFeatureRecord(instanceId, 'parent_ward_security_hub');

  interface WardSummaryDto {
    studentId: string;
    schoolId?: string;
    guardianId: string;
    fullName: string;
    admissionNumber?: string;
    medicalSummary?: { redacted?: boolean; reason?: string; [k: string]: unknown };
    financeSummary?: { redacted?: boolean; reason?: string; invoices?: unknown[]; [k: string]: unknown };
    [k: string]: unknown;
  }
  interface IssuedPassDto {
    passId?: string;
    qrToken?: string;
    [k: string]: unknown;
  }

  const [wards, setWards] = useState<WardSummaryDto[]>([]);
  const [selectedWardId, setSelectedWardId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Pass issuance
  const [pin, setPin] = useState('4829');
  const [issuedPass, setIssuedPass] = useState<IssuedPassDto | null>(null);

  // Gate officer verification
  const [gateLocationId, setGateLocationId] = useState('');
  const [redeemToken, setRedeemToken] = useState('');
  const [redeemPin, setRedeemPin] = useState('');

  // Emergency release
  const [emergencyStudentId, setEmergencyStudentId] = useState('');
  const [emergencyRequester, setEmergencyRequester] = useState('');
  const [emergencyPhone, setEmergencyPhone] = useState('');
  const [emergencyAdminId, setEmergencyAdminId] = useState('');
  const [emergencyReason, setEmergencyReason] = useState('');

  // Admin 9-permission policy override
  const [adminGuardianId, setAdminGuardianId] = useState('');
  const [adminStudentId, setAdminStudentId] = useState('');
  const [canViewMedical, setCanViewMedical] = useState(false);
  const [canViewFinance, setCanViewFinance] = useState(true);
  const [canAuthorizePickup, setCanAuthorizePickup] = useState(true);

  const loadWards = useCallback(async () => {
    if (!instanceId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await reusableFeaturesClient.parentWard.getMyWards(instanceId);
      const loadedWards = (res.wards || []) as WardSummaryDto[];
      setWards(loadedWards);
      if (!selectedWardId && loadedWards.length > 0) {
        setSelectedWardId(String(loadedWards[0].studentId));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load verified ward security summary.');
    } finally {
      setLoading(false);
    }
  }, [instanceId, selectedWardId]);

  useEffect(() => {
    void loadWards();
  }, [loadWards]);

  const activeWard = wards.find(w => w.studentId === selectedWardId) || wards[0];

  const handleIssuePass = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeWard) return;
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.parentWard.issuePickupPass(instanceId, {
        schoolId: activeWard.schoolId || schoolId,
        guardianId: activeWard.guardianId,
        studentId: activeWard.studentId,
        pin,
        ttlMinutes: 120,
        maxUses: 1,
        idempotencyKey: `pass-${activeWard.studentId}-${Date.now()}`
      });
      const pass = (res.pass ?? null) as IssuedPassDto | null;
      setIssuedPass(pass);
      setRedeemToken(String(pass?.qrToken || ''));
      setNotice('Short-lived cryptographic QR + scrypt-PIN pickup pass issued.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to issue pickup pass.');
    }
  };

  const handleRevokePass = async () => {
    if (!issuedPass?.passId) return;
    setError(null);
    try {
      await reusableFeaturesClient.parentWard.revokePickupPass(instanceId, String(issuedPass.passId));
      setIssuedPass(null);
      setNotice('Pickup pass revoked immediately.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke pass.');
    }
  };

  const handleGateRedeem = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.parentWard.redeemPickupPass(instanceId, {
        schoolId,
        gateLocationId,
        qrToken: redeemToken,
        pin: redeemPin
      });
      setNotice(`Gate pickup AUTHORIZED (${res.useCount}/${res.maxUses} uses). Gate Event ID: ${res.gateEventId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gate pass verification rejected.');
    }
  };

  const handleEmergencyRelease = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const res = await reusableFeaturesClient.parentWard.executeEmergencyRelease(instanceId, {
        schoolId,
        studentId: emergencyStudentId,
        requestedByName: emergencyRequester,
        requestedByPhone: emergencyPhone,
        relationshipClaim: 'Emergency Authorized Contact',
        authorizingAdminUserId: emergencyAdminId,
        justification: emergencyReason
      });
      const release = (res.release ?? {}) as { releaseId?: unknown };
      setNotice(`Audited emergency release recorded (immutable ID: ${String(release.releaseId ?? '')}).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Emergency release rejected.');
    }
  };

  const handleSavePermissions = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await reusableFeaturesClient.parentWard.upsertPermissions(instanceId, {
        guardianId: adminGuardianId,
        studentId: adminStudentId,
        matrix: {
          canViewAcademics: true,
          canViewAttendance: true,
          canViewBehavior: true,
          canViewMedicalSummary: canViewMedical,
          canViewFinance,
          canReceiveCommunications: true,
          canManageConsent: false,
          canAuthorizePickup,
          canTriggerEmergencyContact: true
        }
      });
      setNotice('9-permission guardian ward access matrix updated.');
      await loadWards();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Permission matrix update failed.');
    }
  };

  const isStaffOrSecurity = ['principal', 'security_officer', 'admin_assistant', 'super_admin', 'tenant_admin'].includes(userRole);

  return (
    <div className="space-y-6">
      <ReusableFeatureGateBanner
        featureId="parent_ward_security_hub"
        record={featureRecord}
        loading={featureLoading}
        error={featureError}
      />

      {error && (
        <div role="alert" className="rounded-xl border border-rose-800/70 bg-rose-950/50 p-3 text-xs text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-xl border border-emerald-800/70 bg-emerald-950/50 p-3 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {/* Verified Ward Scoped Portal */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            Verified Guardian-Ward Anti-IDOR View
          </h3>
          <div className="flex items-center gap-2">
            <select
              value={selectedWardId}
              onChange={e => setSelectedWardId(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-white"
            >
              {wards.length === 0 ? <option value="">No verified wards bound</option> : null}
              {wards.map(w => (
                <option key={w.studentId} value={w.studentId}>
                  {w.fullName} ({w.admissionNumber || w.studentId.slice(0, 8)})
                </option>
              ))}
            </select>
            <button type="button" onClick={() => void loadWards()} className="rounded-lg border border-slate-700 p-1.5 text-slate-300 hover:bg-slate-800">
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {activeWard ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="rounded-xl border border-slate-800 bg-slate-950 p-3.5 space-y-1">
              <div className="font-semibold text-white">Medical Summary</div>
              {activeWard.medicalSummary?.redacted ? (
                <div className="text-amber-300 inline-flex items-center gap-1"><Lock className="w-3 h-3" /> Redacted ({activeWard.medicalSummary.reason})</div>
              ) : (
                <pre className="text-[11px] text-slate-300 whitespace-pre-wrap">{JSON.stringify(activeWard.medicalSummary, null, 2)}</pre>
              )}
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-950 p-3.5 space-y-1">
              <div className="font-semibold text-white">Finance &amp; Invoices</div>
              {activeWard.financeSummary?.redacted ? (
                <div className="text-amber-300 inline-flex items-center gap-1"><Lock className="w-3 h-3" /> Redacted ({activeWard.financeSummary.reason})</div>
              ) : (
                <div className="text-slate-300 tabular-nums">{(activeWard.financeSummary?.invoices || []).length} invoice(s) visible</div>
              )}
            </div>
            <form onSubmit={handleIssuePass} className="rounded-xl border border-slate-800 bg-slate-950 p-3.5 space-y-2">
              <div className="font-semibold text-white flex items-center gap-1.5">
                <QrCode className="w-3.5 h-3.5 text-indigo-400" />
                Issue Single-Use Pickup Pass
              </div>
              <div className="flex gap-2">
                <input
                  required
                  pattern="\d{4,12}"
                  value={pin}
                  onChange={e => setPin(e.target.value)}
                  placeholder="4-digit PIN"
                  className="w-28 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-white tabular-nums"
                />
                <button type="submit" className="flex-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 px-3 py-1.5 font-semibold text-white">
                  Generate Pass
                </button>
              </div>
              {issuedPass && (
                <div className="rounded border border-emerald-800/60 bg-emerald-950/30 p-2 font-mono text-[11px] space-y-1">
                  <div>Token: {issuedPass.qrToken}</div>
                  <button type="button" onClick={() => void handleRevokePass()} className="text-rose-300 underline">
                    Revoke Pass Now
                  </button>
                </div>
              )}
            </form>
          </div>
        ) : (
          <p className="text-slate-400">
            Only authenticated IAM users with a verified guardian binding and active ward permission row can view ward records.
          </p>
        )}
      </div>

      {isStaffOrSecurity && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 text-xs">
          {/* Gate Redemption */}
          <form onSubmit={handleGateRedeem} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <UserCheck className="w-4 h-4 text-emerald-400" />
              Gate Pass Atomic Verification
            </h3>
            <input required value={gateLocationId} onChange={e => setGateLocationId(e.target.value)} placeholder="Gate Location UUID" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
            <input required value={redeemToken} onChange={e => setRedeemToken(e.target.value)} placeholder="QR Pass Token (PWP_...)" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white font-mono" />
            <input required value={redeemPin} onChange={e => setRedeemPin(e.target.value)} placeholder="Guardian PIN" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white tabular-nums" />
            <button type="submit" className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 px-4 py-2 font-semibold text-white">
              Verify &amp; Redeem Pass
            </button>
          </form>

          {/* Dual-Verified Emergency Release */}
          <form onSubmit={handleEmergencyRelease} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-400" />
              Audited Emergency Release
            </h3>
            <input required value={emergencyStudentId} onChange={e => setEmergencyStudentId(e.target.value)} placeholder="Student UUID" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
            <div className="grid grid-cols-2 gap-2">
              <input required value={emergencyRequester} onChange={e => setEmergencyRequester(e.target.value)} placeholder="Requester Name" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
              <input required value={emergencyPhone} onChange={e => setEmergencyPhone(e.target.value)} placeholder="Phone" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
            </div>
            <input required value={emergencyAdminId} onChange={e => setEmergencyAdminId(e.target.value)} placeholder="Authorizing Admin User UUID (dual check)" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
            <input required minLength={8} value={emergencyReason} onChange={e => setEmergencyReason(e.target.value)} placeholder="Emergency justification (>= 8 chars)" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
            <button type="submit" className="w-full rounded-xl bg-amber-700 hover:bg-amber-600 px-4 py-2 font-semibold text-white">
              Execute Dual-Verified Release
            </button>
          </form>

          {/* Admin 9-Permission Control Matrix */}
          <form onSubmit={handleSavePermissions} className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-3">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-sky-400" />
              9-Permission Guardian Matrix
            </h3>
            <input required value={adminGuardianId} onChange={e => setAdminGuardianId(e.target.value)} placeholder="Guardian UUID" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
            <input required value={adminStudentId} onChange={e => setAdminStudentId(e.target.value)} placeholder="Student UUID" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white" />
            <label className="flex items-center gap-2 text-slate-300">
              <input type="checkbox" checked={canViewMedical} onChange={e => setCanViewMedical(e.target.checked)} />
              can_view_medical_summary
            </label>
            <label className="flex items-center gap-2 text-slate-300">
              <input type="checkbox" checked={canViewFinance} onChange={e => setCanViewFinance(e.target.checked)} />
              can_view_finance
            </label>
            <label className="flex items-center gap-2 text-slate-300">
              <input type="checkbox" checked={canAuthorizePickup} onChange={e => setCanAuthorizePickup(e.target.checked)} />
              can_authorize_pickup
            </label>
            <button type="submit" className="w-full rounded-xl bg-sky-600 hover:bg-sky-500 px-4 py-2 font-semibold text-white">
              Update Permission Matrix
            </button>
          </form>
        </div>
      )}
    </div>
  );
};
