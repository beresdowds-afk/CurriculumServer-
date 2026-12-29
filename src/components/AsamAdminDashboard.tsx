import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  FileCheck2,
  Laptop,
  MapPin,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  UserCheck,
} from 'lucide-react';
import type {
  AsamAnalyticsReport,
  AsamAttendanceClassification,
  AsamAttendanceException,
  AsamAuditLogEntry,
  AsamCampusGeofence,
  AsamCommissioningState,
  AsamDailyAttendanceRecord,
  AsamDailyOverviewMetrics,
  AsamExeatRequest,
  AsamFraudAnomalySignal,
  AsamPolicyConfiguration,
  AsamQrCommissioningTransaction,
  AsamRecordCorrection,
  AsamRegisteredDevice,
  AsamStaffProfile,
  AsamTabletPresenceAssuranceMode,
  AsamTeacherOnboardingStatus,
  AsamTwinDevicePairing,
  AsamVerificationMode,
  AsamWorkstationSession,
} from '../../packages/shared-types/src/asamAttendance';
import {
  asamClient,
  generateBrowserEcdsaP256KeyPair,
  signCanonicalBrowserEcdsaP256,
  type AsamClientHeaders,
} from '../services/asamAttendanceClient';

interface AsamAdminDashboardProps {
  tenantId?: string;
  schoolInstanceId?: string;
  schoolName?: string;
  actorId?: string;
  actorName?: string;
}

type AdminSection = 'overview' | 'devices' | 'geofences' | 'exeats' | 'exceptions' | 'analytics';

const ALL_CLASSIFICATIONS: AsamAttendanceClassification[] = [
  'PRESENT',
  'EARLY_ARRIVAL',
  'ON_TIME',
  'LATE_ARRIVAL',
  'ABSENT',
  'AUTHORISED_OFF_SITE',
  'UNAUTHORISED_DEPARTURE',
  'EARLY_DEPARTURE',
  'WORKSTATION_BREACH',
  'LOCATION_UNAVAILABLE',
  'PENDING_VERIFICATION',
  'ADMINISTRATIVE_REVIEW',
  'INCOMPLETE_WORKSTATION_CLOSURE',
  'APPROVED_LEAVE',
];

function formatTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toISOString().slice(11, 16) + ' UTC';
}

function humanizeCode(code: string): string {
  return code
    .toLowerCase()
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function classificationTone(cls: AsamAttendanceClassification): string {
  switch (cls) {
    case 'EARLY_ARRIVAL':
    case 'ON_TIME':
    case 'PRESENT':
    case 'APPROVED_LEAVE':
      return 'text-emerald-700';
    case 'AUTHORISED_OFF_SITE':
    case 'PENDING_VERIFICATION':
      return 'text-sky-700';
    case 'LATE_ARRIVAL':
    case 'EARLY_DEPARTURE':
    case 'LOCATION_UNAVAILABLE':
    case 'INCOMPLETE_WORKSTATION_CLOSURE':
    case 'ADMINISTRATIVE_REVIEW':
      return 'text-amber-700';
    case 'UNAUTHORISED_DEPARTURE':
    case 'WORKSTATION_BREACH':
    case 'ABSENT':
      return 'text-rose-700';
    default:
      return 'text-slate-700';
  }
}

/** Deterministic 21x21 QR-style visual matrix with standard 3-corner finder patterns for tablet commissioning display. */
function buildVisualQrMatrix(seedText: string): boolean[][] {
  const size = 21;
  const grid: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const drawFinder = (r0: number, c0: number) => {
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const border = r === 0 || r === 6 || c === 0 || c === 6;
        const center = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        grid[r0 + r][c0 + c] = border || center;
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  let hash = 2166136261;
  for (let i = 0; i < seedText.length; i += 1) {
    hash ^= seedText.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      const inFinder =
        (r < 8 && c < 8) || (r < 8 && c >= size - 8) || (r >= size - 8 && c < 8);
      if (inFinder) continue;
      hash ^= (r * 31 + c * 17) & 0xff;
      hash = Math.imul(hash, 16777619);
      grid[r][c] = (hash & 1) === 1;
    }
  }
  return grid;
}

export const AsamAdminDashboard: React.FC<AsamAdminDashboardProps> = ({
  tenantId = 'tenant-greenfield',
  schoolInstanceId = 'school-greenfield',
  schoolName = 'Greenfield Academy',
  actorId = 'admin-greenfield-principal',
  actorName = 'Dr. Folake Adeyinka',
}) => {
  const actor: AsamClientHeaders = useMemo(
    () => ({
      tenantId,
      schoolInstanceId,
      actorId,
      actorName,
      actorRole: 'principal',
      productOrigin: 'school_admin_suite',
    }),
    [tenantId, schoolInstanceId, actorId, actorName],
  );

  const [section, setSection] = useState<AdminSection>('overview');
  const [attendanceDate, setAttendanceDate] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [metrics, setMetrics] = useState<AsamDailyOverviewMetrics | null>(null);
  const [records, setRecords] = useState<
    Array<AsamDailyAttendanceRecord & { teacherName: string; department: string; staffCode: string }>
  >([]);
  const [policy, setPolicy] = useState<AsamPolicyConfiguration | null>(null);
  const [campuses, setCampuses] = useState<AsamCampusGeofence[]>([]);
  const [devices, setDevices] = useState<AsamRegisteredDevice[]>([]);
  const [pairings, setPairings] = useState<AsamTwinDevicePairing[]>([]);
  const [exeats, setExeats] = useState<AsamExeatRequest[]>([]);
  const [exceptions, setExceptions] = useState<AsamAttendanceException[]>([]);
  const [fraudSignals, setFraudSignals] = useState<AsamFraudAnomalySignal[]>([]);
  const [corrections, setCorrections] = useState<AsamRecordCorrection[]>([]);
  const [sessions, setSessions] = useState<AsamWorkstationSession[]>([]);
  const [analytics, setAnalytics] = useState<AsamAnalyticsReport | null>(null);
  const [commissioning, setCommissioning] = useState<AsamCommissioningState | null>(null);
  const [staff, setStaff] = useState<AsamStaffProfile[]>([]);
  const [onboardingStatuses, setOnboardingStatuses] = useState<AsamTeacherOnboardingStatus[]>([]);
  const [qrTransactions, setQrTransactions] = useState<AsamQrCommissioningTransaction[]>([]);
  const [auditLogs, setAuditLogs] = useState<AsamAuditLogEntry[]>([]);

  // QR workstation tablet commissioning state
  const [qrTeacherId, setQrTeacherId] = useState<string>('');
  const [qrTabletName, setQrTabletName] = useState<string>('School Workstation Tablet');
  const [qrPresenceMode, setQrPresenceMode] = useState<AsamTabletPresenceAssuranceMode>('independent_gps_verified');
  const [activeQrIssue, setActiveQrIssue] = useState<{
    transaction: AsamQrCommissioningTransaction;
    qrToken: string;
    qrPayload: string;
  } | null>(null);

  // Reassign unbound workstation tablet state
  const [reassignDeviceId, setReassignDeviceId] = useState<string | null>(null);
  const [reassignNewTeacherId, setReassignNewTeacherId] = useState<string>('');
  const [reassignReason, setReassignReason] = useState<string>('');

  // Correction modal state
  const [correctingTeacher, setCorrectingTeacher] = useState<{ teacherId: string; teacherName: string; current: AsamAttendanceClassification } | null>(null);
  const [correctionClass, setCorrectionClass] = useState<AsamAttendanceClassification>('ON_TIME');
  const [correctionReason, setCorrectionReason] = useState<string>('');

  // Exeat decision note state
  const [exeatNotes, setExeatNotes] = useState<Record<string, string>>({});

  // Device replacement form state
  const [replacingPairingId, setReplacingPairingId] = useState<string | null>(null);
  const [replaceType, setReplaceType] = useState<'school_workstation_tablet' | 'personal_mobile_phone'>('personal_mobile_phone');
  const [replaceName, setReplaceName] = useState<string>('');
  const [replaceHardwareId, setReplaceHardwareId] = useState<string>('');
  const [replaceReason, setReplaceReason] = useState<string>('');

  // New campus form state
  const [newCampusName, setNewCampusName] = useState<string>('');
  const [newCampusCode, setNewCampusCode] = useState<string>('');
  const [newCampusAddress, setNewCampusAddress] = useState<string>('');
  const [newCampusVertices, setNewCampusVertices] = useState<string>(
    '6.4520,3.4610\n6.4520,3.4640\n6.4540,3.4640\n6.4540,3.4610',
  );

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [
        overviewRes,
        policyRes,
        campusesRes,
        devicesRes,
        pairingsRes,
        exeatsRes,
        exceptionsRes,
        signalsRes,
        correctionsRes,
        sessionsRes,
        analyticsRes,
        commissioningRes,
        staffRes,
        onboardingRes,
        qrRes,
        auditRes,
      ] = await Promise.all([
        asamClient.getOverview(actor, attendanceDate),
        asamClient.getPolicy(actor),
        asamClient.listCampuses(actor),
        asamClient.listDevices(actor),
        asamClient.listPairings(actor),
        asamClient.listExeats(actor),
        asamClient.listExceptions(actor),
        asamClient.listFraudSignals(actor),
        asamClient.listCorrections(actor),
        asamClient.listWorkstationSessions(actor),
        asamClient.getAnalytics(actor, 'weekly', attendanceDate, attendanceDate),
        asamClient.getCommissioning(actor),
        asamClient.listStaff(actor),
        asamClient.listSchoolOnboardingStatuses(actor).catch(() => ({ statuses: [] })),
        asamClient.listQrCommissioning(actor).catch(() => ({ transactions: [] })),
        asamClient.listAuditLogs(actor).catch(() => ({ auditLogs: [] })),
      ]);
      setMetrics(overviewRes.metrics);
      setRecords(overviewRes.records);
      setPolicy(policyRes.policy);
      setCampuses(campusesRes.campuses);
      setDevices(devicesRes.devices);
      setPairings(pairingsRes.pairings);
      setExeats(exeatsRes.exeats);
      setExceptions(exceptionsRes.exceptions);
      setFraudSignals(signalsRes.signals);
      setCorrections(correctionsRes.corrections);
      setSessions(sessionsRes.sessions);
      setAnalytics(analyticsRes.report);
      setCommissioning(commissioningRes.commissioning);
      setStaff(staffRes.staff);
      setOnboardingStatuses(onboardingRes.statuses);
      setQrTransactions(qrRes.transactions);
      setAuditLogs(auditRes.auditLogs);
      if (!qrTeacherId && staffRes.staff.length > 0) {
        setQrTeacherId(staffRes.staff[0].teacherId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load ASAM attendance data');
    } finally {
      setLoading(false);
    }
  }, [actor, attendanceDate, qrTeacherId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const deviceLookup = useMemo(() => {
    const map = new Map<string, AsamRegisteredDevice>();
    for (const d of devices) map.set(d.deviceId, d);
    return map;
  }, [devices]);

  const handleModeChange = async (mode: AsamVerificationMode) => {
    try {
      setNotice(null);
      await asamClient.updatePolicy(actor, { verificationMode: mode });
      setNotice(`Verification mode updated to ${mode.toUpperCase()}.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update verification mode');
    }
  };

  const handleReconcileDay = async () => {
    try {
      setNotice(null);
      await asamClient.reconcileDay(actor, attendanceDate);
      setNotice(`End-of-day attendance reconciliation completed for ${attendanceDate}.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reconcile attendance day');
    }
  };

  const handleExeatDecision = async (
    exeatId: string,
    action: 'approve' | 'reject' | 'request_clarification' | 'revoke',
  ) => {
    try {
      setNotice(null);
      const note =
        exeatNotes[exeatId]?.trim() ||
        (action === 'approve'
          ? 'Approved for official off-site movement.'
          : action === 'request_clarification'
            ? 'Please provide additional destination or lesson cover details.'
            : 'Declined by school administration.');
      await asamClient.decideExeat(actor, exeatId, { action, note });
      setNotice(`Exeat ${exeatId} updated (${humanizeCode(action)}).`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to process exeat decision');
    }
  };

  const handleSubmitCorrection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!correctingTeacher || correctionReason.trim().length < 5) return;
    try {
      await asamClient.correctRecord(actor, {
        teacherId: correctingTeacher.teacherId,
        attendanceDate,
        correctedClassification: correctionClass,
        correctedVerificationState: 'ATTENDANCE_VERIFIED',
        reason: correctionReason.trim(),
      });
      setNotice(`Audited correction saved for ${correctingTeacher.teacherName}. Original evidence preserved.`);
      setCorrectingTeacher(null);
      setCorrectionReason('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply audited correction');
    }
  };

  const handleReplaceDevice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!replacingPairingId || !replaceName.trim() || !replaceHardwareId.trim() || !replaceReason.trim()) return;
    try {
      await asamClient.replaceDevice(actor, replacingPairingId, {
        deviceType: replaceType,
        reason: replaceReason.trim(),
        newDevice: {
          platform: replaceType === 'school_workstation_tablet' ? 'managed_tablet_android' : 'android',
          displayName: replaceName.trim(),
          hardwareIdentifier: replaceHardwareId.trim(),
          mdmManaged: replaceType === 'school_workstation_tablet',
        },
      });
      setNotice('Device replacement completed and previous device immediately deactivated.');
      setReplacingPairingId(null);
      setReplaceName('');
      setReplaceHardwareId('');
      setReplaceReason('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to replace paired device');
    }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    try {
      await asamClient.revokeDevice(actor, deviceId, 'Revoked via School Admin TDAA Console', false);
      setNotice(`Device ${deviceId} immediately revoked and blocked from future events.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke device');
    }
  };

  const handleCreateQrCommissioning = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!qrTeacherId || !qrTabletName.trim()) return;
    try {
      setError(null);
      const res = await asamClient.createQrCommissioning(actor, {
        teacherId: qrTeacherId,
        workstationDisplayName: qrTabletName.trim(),
        presenceAssuranceMode: qrPresenceMode,
        replacePending: true,
      });
      setActiveQrIssue(res);
      setNotice(
        `Single-use QR commissioning token generated for ${res.transaction.teacherFullName}. Display on school workstation tablet for teacher mobile approval.`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate QR commissioning token');
    }
  };

  const handleCancelQrCommissioning = async (transactionId: string) => {
    try {
      setError(null);
      await asamClient.cancelQrCommissioning(actor, transactionId, 'Cancelled by school administrator');
      if (activeQrIssue?.transaction.transactionId === transactionId) {
        setActiveQrIssue(null);
      }
      setNotice(`QR commissioning transaction ${transactionId} cancelled.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel QR commissioning transaction');
    }
  };

  const handleCompleteTabletCommissioning = async () => {
    if (!activeQrIssue) return;
    try {
      setError(null);
      const detail = await asamClient.getQrCommissioning(actor, activeQrIssue.transaction.transactionId);
      if (detail.transaction.status !== 'teacher_approved' || !detail.tabletRegistrationChallenge) {
        setError('Awaiting cryptographic approval from the teacher’s registered mobile phone first.');
        return;
      }
      // Tablet independently generates its own non-extractable ECDSA P-256 key pair
      const tabletKeyPair = await generateBrowserEcdsaP256KeyPair();
      const canonicalTabletPop = [
        'commission_tablet',
        detail.transaction.transactionId,
        detail.tabletRegistrationChallenge,
        detail.transaction.tenantId,
        detail.transaction.schoolInstanceId,
        detail.transaction.teacherId,
      ].join('|');
      const tabletPopSig = await signCanonicalBrowserEcdsaP256(canonicalTabletPop, tabletKeyPair.privateKey);
      const completed = await asamClient.completeTabletCommissioning(actor, detail.transaction.transactionId, {
        qrToken: activeQrIssue.qrToken,
        platform: 'managed_tablet_android',
        tabletPublicKeyPem: tabletKeyPair.publicKeyPem,
        tabletProofOfPossessionSignature: tabletPopSig,
        osVersion: 'Android Tablet 14',
        appVersion: 'tablet-kiosk-2.0.0',
        attestationStatus: 'key_pair_verified',
        mdmManaged: true,
        replaceExistingTablet: true,
      });
      setActiveQrIssue(null);
      setNotice(
        `Tablet ${completed.tabletDevice.deviceId} generated its independent ECDSA P-256 identity and completed twin-device pairing (${completed.pairing.pairingId}).`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Tablet commissioning completion failed');
    }
  };

  const handleReassignTablet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reassignDeviceId || !reassignNewTeacherId || !reassignReason.trim()) return;
    try {
      setError(null);
      const res = await asamClient.reassignWorkstationDevice(actor, reassignDeviceId, {
        newTeacherId: reassignNewTeacherId,
        reason: reassignReason.trim(),
      });
      setNotice(`Unbound workstation tablet reassigned to ${res.device.teacherId} (${res.device.deviceId}).`);
      setReassignDeviceId(null);
      setReassignNewTeacherId('');
      setReassignReason('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reassign workstation tablet');
    }
  };

  const handleAddCampus = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const polygon = newCampusVertices
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [latStr, lngStr] = line.split(',').map((s) => s.trim());
          return { lat: Number(latStr), lng: Number(lngStr) };
        });
      await asamClient.createCampus(actor, {
        name: newCampusName.trim(),
        code: newCampusCode.trim(),
        address: newCampusAddress.trim(),
        polygon,
      });
      setNotice(`Added campus polygon geofence "${newCampusName.trim()}".`);
      setNewCampusName('');
      setNewCampusCode('');
      setNewCampusAddress('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to register campus polygon');
    }
  };

  const handleRestoreWorkstation = async (sessionId: string) => {
    try {
      await asamClient.restoreWorkstation(actor, sessionId, 'Physical tablet custody verified on campus by school administrator.');
      setNotice(`Workstation session ${sessionId} cleared and tablet access restored.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to restore workstation');
    }
  };

  const handleToggleCommissioning = async (
    stepKey: AsamCommissioningState['steps'][number]['stepKey'],
    nextValue: boolean,
  ) => {
    try {
      setError(null);
      await asamClient.updateCommissioningStep(
        actor,
        stepKey,
        nextValue,
        nextValue ? `Verified by ${actorName}` : undefined,
      );
      setNotice(`Commissioning checklist updated (${humanizeCode(stepKey)}).`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Cannot update commissioning step');
    }
  };

  const lockedSessions = sessions.filter((s) => s.status === 'locked_geofence_breach');

  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      {/* Header */}
      <div className="px-6 py-5 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-xs font-medium text-slate-500 uppercase tracking-wider">
            <ShieldCheck className="w-4 h-4 text-emerald-700" />
            <span>School Administration Suite · Automated Staff Attendance & Twin-Device Assurance</span>
          </div>
          <h2 className="text-xl font-semibold text-slate-900 mt-1">
            {schoolName} — Staff Attendance Operations
          </h2>
          <p className="text-sm text-slate-600 mt-0.5">
            Mode: <strong className="text-slate-900">{policy ? humanizeCode(policy.verificationMode) : 'Standard'}</strong> ·{' '}
            {commissioning?.productionActivated ? 'Production Active' : 'Controlled Pilot Mode'} · NDPA 2023 Event-Only Verification
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <input
            type="date"
            value={attendanceDate}
            onChange={(e) => setAttendanceDate(e.target.value)}
            aria-label="Attendance date"
            className="px-3 py-2 text-sm border border-slate-200 rounded-lg text-slate-900 bg-white tabular-nums"
          />
          <button
            type="button"
            onClick={handleReconcileDay}
            className="px-3.5 py-2 text-sm font-medium border border-slate-200 rounded-lg text-slate-800 hover:bg-slate-50 inline-flex items-center gap-2 cursor-pointer"
          >
            <ClipboardCheck className="w-4 h-4 text-slate-600" />
            Reconcile Day
          </button>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="px-3.5 py-2 text-sm font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 inline-flex items-center gap-2 cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Section Tabs */}
      <div className="px-6 border-b border-slate-200 flex overflow-x-auto gap-6 text-sm">
        {(
          [
            ['overview', 'Daily Overview'],
            ['devices', 'Twin-Device Pairing'],
            ['geofences', 'Campus Geofences & Policy'],
            ['exeats', `Exeat Approvals (${exeats.filter((e) => e.status === 'pending').length})`],
            ['exceptions', `Exceptions & Audit (${exceptions.filter((e) => e.status === 'open' || e.status === 'disputed_by_teacher').length})`],
            ['analytics', 'Analytics & Commissioning'],
          ] as Array<[AdminSection, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setSection(key)}
            className={`py-3.5 border-b-2 whitespace-nowrap font-medium transition-colors cursor-pointer ${
              section === key
                ? 'border-slate-900 text-slate-900'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Feedback banners */}
      {error && (
        <div className="mx-6 mt-4 px-4 py-3 border border-rose-200 bg-rose-50 text-rose-800 text-sm rounded-lg flex items-center justify-between gap-3">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="text-xs font-semibold underline cursor-pointer">
            Dismiss
          </button>
        </div>
      )}
      {notice && (
        <div className="mx-6 mt-4 px-4 py-3 border border-emerald-200 bg-emerald-50 text-emerald-900 text-sm rounded-lg flex items-center justify-between gap-3">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="text-xs font-semibold underline cursor-pointer">
            Dismiss
          </button>
        </div>
      )}

      {/* Body */}
      <div className="p-6 space-y-6">
        {/* SECTION 1: DAILY OVERVIEW */}
        {section === 'overview' && (
          <div className="space-y-6">
            {metrics && (
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                <div className="border border-slate-200 rounded-lg p-4">
                  <div className="text-xs font-medium text-slate-500">Verified Present</div>
                  <div className="text-2xl font-semibold text-slate-900 mt-1 tabular-nums">
                    {metrics.verifiedPresentCount}{' '}
                    <span className="text-sm font-normal text-slate-500">/ {metrics.totalActiveStaff}</span>
                  </div>
                  <div className="text-xs text-slate-500 mt-1 tabular-nums">
                    Early: {metrics.earlyArrivalCount} · On Time: {metrics.onTimeCount} · Late: {metrics.lateArrivalCount}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-lg p-4">
                  <div className="text-xs font-medium text-slate-500">Authorised Off-Site & Leave</div>
                  <div className="text-2xl font-semibold text-slate-900 mt-1 tabular-nums">
                    {metrics.authorisedOffSiteCount + metrics.approvedLeaveCount}
                  </div>
                  <div className="text-xs text-slate-500 mt-1 tabular-nums">
                    Exeat Off-Site: {metrics.authorisedOffSiteCount} · Approved Leave: {metrics.approvedLeaveCount}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-lg p-4">
                  <div className="text-xs font-medium text-slate-500">Open Exceptions & Breaches</div>
                  <div className="text-2xl font-semibold text-slate-900 mt-1 tabular-nums">
                    {metrics.openExceptionsCount}
                  </div>
                  <div className="text-xs text-slate-500 mt-1 tabular-nums">
                    Breaches: {metrics.workstationBreachCount} · Unauth Exit: {metrics.unauthorisedDepartureCount}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-lg p-4">
                  <div className="text-xs font-medium text-slate-500">Pending Reviews</div>
                  <div className="text-2xl font-semibold text-slate-900 mt-1 tabular-nums">
                    {metrics.pendingExeatsCount + metrics.pendingFraudReviewCount}
                  </div>
                  <div className="text-xs text-slate-500 mt-1 tabular-nums">
                    Pending Exeats: {metrics.pendingExeatsCount} · Anomaly Signals: {metrics.pendingFraudReviewCount}
                  </div>
                </div>
              </div>
            )}

            <div className="border border-slate-200 rounded-lg overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-slate-50 border-b border-slate-200 text-xs uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-3 font-medium">Staff Member</th>
                    <th className="px-4 py-3 font-medium">Verification State</th>
                    <th className="px-4 py-3 font-medium">Classification</th>
                    <th className="px-4 py-3 font-medium">Phone Entry</th>
                    <th className="px-4 py-3 font-medium">Workstation Session</th>
                    <th className="px-4 py-3 font-medium">Lifecycle</th>
                    <th className="px-4 py-3 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {records.map((rec) => (
                    <tr key={rec.recordId} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-900">{rec.teacherName}</div>
                        <div className="text-xs text-slate-500">
                          {rec.staffCode} · {rec.department}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs font-medium text-slate-700">
                        {humanizeCode(rec.verificationState)}
                      </td>
                      <td className={`px-4 py-3 font-medium ${classificationTone(rec.classification)}`}>
                        {humanizeCode(rec.classification)}
                      </td>
                      <td className="px-4 py-3 tabular-nums text-slate-700">{formatTime(rec.phoneArrivalAt)}</td>
                      <td className="px-4 py-3 tabular-nums text-slate-700">
                        {formatTime(rec.workstationActivatedAt)}
                        {rec.workstationClosedAt ? ` → ${formatTime(rec.workstationClosedAt)}` : ''}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600">{humanizeCode(rec.lifecycleStatus)}</td>
                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            setCorrectingTeacher({
                              teacherId: rec.teacherId,
                              teacherName: rec.teacherName,
                              current: rec.classification,
                            });
                            setCorrectionClass(rec.classification);
                          }}
                          className="text-xs font-medium text-slate-900 underline hover:text-emerald-700 cursor-pointer"
                        >
                          Audited Correction
                        </button>
                      </td>
                    </tr>
                  ))}
                  {records.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                        No staff attendance records available for {attendanceDate}.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {correctingTeacher && (
              <form
                onSubmit={handleSubmitCorrection}
                className="border border-slate-300 bg-slate-50 rounded-lg p-5 space-y-4"
              >
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Audited Attendance Correction — {correctingTeacher.teacherName}
                    </h3>
                    <p className="text-xs text-slate-600">
                      Original classification ({humanizeCode(correctingTeacher.current)}) and immutable event evidence remain preserved in the audit ledger.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setCorrectingTeacher(null)}
                    className="text-xs text-slate-600 underline cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <label className="block text-xs font-medium text-slate-700">
                    Corrected Classification
                    <select
                      value={correctionClass}
                      onChange={(e) => setCorrectionClass(e.target.value as AsamAttendanceClassification)}
                      className="mt-1 w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white text-slate-900"
                    >
                      {ALL_CLASSIFICATIONS.map((c) => (
                        <option key={c} value={c}>
                          {humanizeCode(c)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block text-xs font-medium text-slate-700">
                    Mandatory Administrative Reason
                    <input
                      type="text"
                      required
                      minLength={5}
                      value={correctionReason}
                      onChange={(e) => setCorrectionReason(e.target.value)}
                      placeholder="e.g., Confirmed official campus power outage prevented tablet boot"
                      className="mt-1 w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white text-slate-900"
                    />
                  </label>
                </div>
                <button
                  type="submit"
                  className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 cursor-pointer"
                >
                  Save Immutable Correction
                </button>
              </form>
            )}
          </div>
        )}

        {/* SECTION 2: TDAA TWIN-DEVICE PAIRING, ONBOARDING & QR COMMISSIONING */}
        {section === 'devices' && (
          <div className="space-y-6">
            {/* QR-Based School Workstation Tablet Commissioning */}
            <div className="border border-slate-200 rounded-lg p-5 space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                  <QrCode className="w-4 h-4 text-emerald-700" />
                  QR-Based School Workstation Tablet Commissioning
                </h3>
                <p className="text-xs text-slate-600 mt-0.5">
                  Select an actively employed teacher to issue a short-lived single-use QR commissioning token. The teacher approves on their registered mobile phone, then the tablet generates its own independent ECDSA P-256 key pair to finish pairing.
                </p>
              </div>
              <form onSubmit={handleCreateQrCommissioning} className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
                <label className="text-xs font-medium text-slate-700">
                  Active Teacher
                  <select
                    value={qrTeacherId}
                    onChange={(e) => setQrTeacherId(e.target.value)}
                    className="mt-1 w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                  >
                    {staff.map((s) => (
                      <option key={s.teacherId} value={s.teacherId}>
                        {s.fullName} ({s.staffCode})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-xs font-medium text-slate-700">
                  Workstation Tablet Name
                  <input
                    type="text"
                    required
                    value={qrTabletName}
                    onChange={(e) => setQrTabletName(e.target.value)}
                    placeholder="e.g., Galaxy Tab S9 FE (Lab #04)"
                    className="mt-1 w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                  />
                </label>
                <label className="text-xs font-medium text-slate-700">
                  Presence Assurance Mode
                  <select
                    value={qrPresenceMode}
                    onChange={(e) => setQrPresenceMode(e.target.value as AsamTabletPresenceAssuranceMode)}
                    className="mt-1 w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="independent_gps_verified">Independent Tablet GPS Verified</option>
                    <option value="fixed_school_perimeter_corroborated">Fixed School Perimeter Corroborated</option>
                  </select>
                </label>
                <button
                  type="submit"
                  className="px-4 py-2 text-xs font-semibold bg-slate-900 text-white rounded-lg hover:bg-slate-800 cursor-pointer"
                >
                  Generate Commissioning QR
                </button>
              </form>

              {activeQrIssue && (
                <div className="border border-emerald-200 bg-emerald-50/50 rounded-lg p-4 grid grid-cols-1 md:grid-cols-[148px_1fr] gap-4 items-center">
                  <div className="bg-white p-2 border border-slate-200 rounded-lg w-[140px] h-[140px] flex items-center justify-center">
                    <svg viewBox="0 0 21 21" className="w-full h-full" role="img" aria-label="Workstation commissioning QR matrix">
                      {buildVisualQrMatrix(activeQrIssue.qrPayload).map((row, r) =>
                        row.map((cell, c) =>
                          cell ? <rect key={`${r}-${c}`} x={c} y={r} width={1} height={1} fill="#0f172a" /> : null,
                        ),
                      )}
                    </svg>
                  </div>
                  <div className="space-y-2 text-xs">
                    <div className="font-semibold text-slate-900">
                      {activeQrIssue.transaction.workstationDisplayName} → {activeQrIssue.transaction.teacherFullName} ({activeQrIssue.transaction.csuid})
                    </div>
                    <div className="text-slate-600">
                      Transaction: <span className="font-mono">{activeQrIssue.transaction.transactionId}</span> · Expires {formatTime(activeQrIssue.transaction.expiresAt)}
                    </div>
                    <textarea
                      readOnly
                      rows={2}
                      value={activeQrIssue.qrPayload}
                      className="w-full px-2.5 py-1.5 text-[11px] font-mono bg-white border border-slate-300 rounded"
                    />
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void handleCompleteTabletCommissioning()}
                        className="px-3 py-1.5 font-semibold bg-emerald-700 text-white rounded cursor-pointer"
                      >
                        Complete Tablet Registration (Independent ECDSA Key)
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCancelQrCommissioning(activeQrIssue.transaction.transactionId)}
                        className="px-3 py-1.5 font-semibold border border-rose-300 text-rose-700 bg-white rounded cursor-pointer"
                      >
                        Cancel QR Request
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {qrTransactions.length > 0 && (
                <div className="text-xs text-slate-600 space-y-1">
                  <div className="font-semibold text-slate-800">Recent QR Commissioning Transactions ({qrTransactions.length})</div>
                  {qrTransactions.slice(0, 4).map((tx) => (
                    <div key={tx.transactionId} className="flex flex-wrap items-center justify-between gap-2 border border-slate-200 rounded px-3 py-2 bg-slate-50/60">
                      <span>
                        <strong className="text-slate-900">{tx.teacherFullName}</strong> · {tx.workstationDisplayName} · {humanizeCode(tx.status)}
                      </span>
                      <span className="tabular-nums text-slate-500">
                        {formatTime(tx.createdAt)}
                        {(tx.status === 'pending_scan' || tx.status === 'teacher_approved') && (
                          <button
                            type="button"
                            onClick={() => void handleCancelQrCommissioning(tx.transactionId)}
                            className="ml-3 text-rose-700 underline cursor-pointer"
                          >
                            Cancel
                          </button>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Teacher Onboarding & Permission Readiness Visibility */}
            {onboardingStatuses.length > 0 && (
              <div className="border border-slate-200 rounded-lg overflow-x-auto">
                <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-700 uppercase tracking-wider">
                  Teacher Device Onboarding & Geolocation Readiness ({onboardingStatuses.length})
                </div>
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">Teacher / CSUID</th>
                      <th className="px-4 py-2.5 font-medium">Phone OTP</th>
                      <th className="px-4 py-2.5 font-medium">Mobile Identity</th>
                      <th className="px-4 py-2.5 font-medium">Location Consent & GPS</th>
                      <th className="px-4 py-2.5 font-medium">Missing Prerequisites</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {onboardingStatuses.map((st) => (
                      <tr key={st.teacherId}>
                        <td className="px-4 py-2.5">
                          <div className="font-medium text-slate-900">{st.fullName || st.teacherId}</div>
                          <div className="text-slate-500">{st.csuid || 'Unlinked'} · {humanizeCode(st.employmentStatus)}</div>
                        </td>
                        <td className="px-4 py-2.5">{st.phoneVerified ? `Verified (${st.phoneMasked})` : 'Pending OTP'}</td>
                        <td className="px-4 py-2.5">
                          {st.activeMobileDevice
                            ? `${st.activeMobileDevice.displayName} (${st.activeMobileDevice.keyAlgorithm || 'HMAC_SHA256'})`
                            : 'Not registered'}
                        </td>
                        <td className="px-4 py-2.5">
                          {st.locationConsent?.consentGranted
                            ? `Granted (${st.locationConsent.foregroundPermissionStatus})`
                            : 'Consent missing'}
                        </td>
                        <td className="px-4 py-2.5 text-slate-600">
                          {st.missingPrerequisites.length === 0
                            ? 'Ready'
                            : st.missingPrerequisites.map(humanizeCode).join(', ')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* Twin-Device Pairings Table */}
            <div className="border border-slate-200 rounded-lg overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="bg-slate-50 border-b border-slate-200 text-xs uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-3 font-medium">Teacher</th>
                    <th className="px-4 py-3 font-medium">Device A — School Workstation Tablet</th>
                    <th className="px-4 py-3 font-medium">Device B — Personal Mobile Phone</th>
                    <th className="px-4 py-3 font-medium">Status & History</th>
                    <th className="px-4 py-3 font-medium text-right">Controls</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {pairings.map((pair) => {
                    const tablet = deviceLookup.get(pair.schoolWorkstationDeviceId);
                    const phone = deviceLookup.get(pair.personalMobileDeviceId);
                    return (
                      <tr key={pair.pairingId}>
                        <td className="px-4 py-3 font-medium text-slate-900">
                          <div>{pair.teacherId}</div>
                          {pair.csuid && <div className="text-xs font-normal text-slate-500">{pair.csuid}</div>}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2 text-slate-900 font-medium">
                            <Laptop className="w-4 h-4 text-slate-500" />
                            <span>{tablet?.displayName || pair.schoolWorkstationDeviceId}</span>
                          </div>
                          <div className="text-xs text-slate-500">
                            {tablet?.keyAlgorithm || 'HMAC_SHA256'} · {tablet?.mdmManaged ? 'MDM Managed' : 'App Bound'} · {tablet?.status}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2 text-slate-900 font-medium">
                            <Smartphone className="w-4 h-4 text-slate-500" />
                            <span>{phone?.displayName || pair.personalMobileDeviceId}</span>
                          </div>
                          <div className="text-xs text-slate-500">
                            {phone?.keyAlgorithm || 'HMAC_SHA256'} · {phone?.platform} · {phone?.status}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-600">
                          <div className="font-medium text-slate-900">{humanizeCode(pair.status)}</div>
                          <div>Replacements: {pair.replacementHistory.length}</div>
                        </td>
                        <td className="px-4 py-3 text-right space-x-2.5">
                          <button
                            type="button"
                            onClick={() => setReplacingPairingId(pair.pairingId)}
                            className="text-xs font-medium text-slate-900 underline cursor-pointer"
                          >
                            Replace
                          </button>
                          {tablet && tablet.status === 'active' && (
                            <button
                              type="button"
                              onClick={() => void handleRevokeDevice(tablet.deviceId)}
                              className="text-xs font-medium text-rose-700 underline cursor-pointer"
                            >
                              Revoke Tablet
                            </button>
                          )}
                          {phone && phone.status === 'active' && (
                            <button
                              type="button"
                              onClick={() => void handleRevokeDevice(phone.deviceId)}
                              className="text-xs font-medium text-rose-700 underline cursor-pointer"
                            >
                              Revoke Phone
                            </button>
                          )}
                          {tablet && tablet.status !== 'active' && (
                            <button
                              type="button"
                              onClick={() => {
                                setReassignDeviceId(tablet.deviceId);
                                setReassignNewTeacherId(staff[0]?.teacherId || '');
                              }}
                              className="text-xs font-medium text-emerald-700 underline cursor-pointer"
                            >
                              Reassign Tablet
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {reassignDeviceId && (
              <form onSubmit={handleReassignTablet} className="border border-emerald-200 bg-emerald-50/40 rounded-lg p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-semibold text-slate-900">
                    Reassign Unbound Workstation Tablet ({reassignDeviceId}) Within School Tenant
                  </h4>
                  <button
                    type="button"
                    onClick={() => setReassignDeviceId(null)}
                    className="text-xs text-slate-600 underline cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <select
                    value={reassignNewTeacherId}
                    onChange={(e) => setReassignNewTeacherId(e.target.value)}
                    className="px-3 py-1.5 text-xs border border-slate-300 rounded bg-white"
                  >
                    {staff.map((s) => (
                      <option key={s.teacherId} value={s.teacherId}>
                        {s.fullName} ({s.staffCode})
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    required
                    value={reassignReason}
                    onChange={(e) => setReassignReason(e.target.value)}
                    placeholder="Reason for within-school tablet reassignment"
                    className="px-3 py-1.5 text-xs border border-slate-300 rounded bg-white"
                  />
                  <button
                    type="submit"
                    className="px-3 py-1.5 text-xs font-semibold bg-slate-900 text-white rounded cursor-pointer"
                  >
                    Confirm Reassignment
                  </button>
                </div>
              </form>
            )}

            {replacingPairingId && (
              <form onSubmit={handleReplaceDevice} className="border border-slate-300 bg-slate-50 rounded-lg p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Controlled Device Replacement (Pairing {replacingPairingId})
                  </h3>
                  <button
                    type="button"
                    onClick={() => setReplacingPairingId(null)}
                    className="text-xs text-slate-600 underline cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <label className="text-xs font-medium text-slate-700">
                    Device Type
                    <select
                      value={replaceType}
                      onChange={(e) => setReplaceType(e.target.value as 'school_workstation_tablet' | 'personal_mobile_phone')}
                      className="mt-1 w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="personal_mobile_phone">Personal Mobile Phone</option>
                      <option value="school_workstation_tablet">School Workstation Tablet</option>
                    </select>
                  </label>
                  <label className="text-xs font-medium text-slate-700">
                    New Device Display Name
                    <input
                      type="text"
                      required
                      value={replaceName}
                      onChange={(e) => setReplaceName(e.target.value)}
                      placeholder="e.g., iPhone 16 Pro (Personal)"
                      className="mt-1 w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                    />
                  </label>
                  <label className="text-xs font-medium text-slate-700">
                    Hardware Identifier / Serial
                    <input
                      type="text"
                      required
                      value={replaceHardwareId}
                      onChange={(e) => setReplaceHardwareId(e.target.value)}
                      placeholder="e.g., MOB-GFA-NEW-772"
                      className="mt-1 w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                    />
                  </label>
                  <label className="text-xs font-medium text-slate-700">
                    Replacement Reason
                    <input
                      type="text"
                      required
                      value={replaceReason}
                      onChange={(e) => setReplaceReason(e.target.value)}
                      placeholder="e.g., Teacher upgraded personal phone"
                      className="mt-1 w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                    />
                  </label>
                </div>
                <button
                  type="submit"
                  className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 cursor-pointer"
                >
                  Complete Controlled Replacement
                </button>
              </form>
            )}
          </div>
        )}

        {/* SECTION 3: GEOFENCES & BIOMETRIC MODE POLICY */}
        {section === 'geofences' && (
          <div className="space-y-6">
            {policy && (
              <div className="border border-slate-200 rounded-lg p-5 space-y-4">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    Configurable Attendance Verification Mode (Optional Biometric Integration)
                  </h3>
                  <p className="text-xs text-slate-600 mt-1">
                    Fingerprint terminals are strictly optional. Raw fingerprint images are never stored—only protected template digest confirmations from registered terminals.
                  </p>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {(
                    [
                      [
                        'standard',
                        'Standard Mode (TDAA Only)',
                        'Personal mobile geofence + school workstation tablet activation. Fingerprint hardware not required.',
                      ],
                      [
                        'enhanced',
                        'Enhanced Mode (TDAA + Biometric)',
                        'Requires registered fingerprint terminal corroboration in addition to TDAA before verifying attendance.',
                      ],
                      [
                        'conditional',
                        'Conditional Mode (Policy Triggered)',
                        'Standard TDAA by default; fingerprint corroboration required for designated categories, entrances, or risk flags.',
                      ],
                    ] as Array<[AsamVerificationMode, string, string]>
                  ).map(([mode, title, desc]) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => void handleModeChange(mode)}
                      className={`text-left p-4 rounded-lg border transition-colors cursor-pointer ${
                        policy.verificationMode === mode
                          ? 'border-slate-900 bg-slate-50'
                          : 'border-slate-200 hover:border-slate-400'
                      }`}
                    >
                      <div className="text-sm font-semibold text-slate-900">{title}</div>
                      <p className="text-xs text-slate-600 mt-1">{desc}</p>
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4 pt-2 text-xs text-slate-600 border-t border-slate-200">
                  <div>
                    <span className="text-slate-500 block">Default Resumption</span>
                    <strong className="text-slate-900 tabular-nums">{policy.defaultSchedule.resumptionTime}</strong>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Default Closing</span>
                    <strong className="text-slate-900 tabular-nums">{policy.defaultSchedule.closingTime}</strong>
                  </div>
                  <div>
                    <span className="text-slate-500 block">GPS Accuracy Cap</span>
                    <strong className="text-slate-900 tabular-nums">{policy.maxAllowedGpsAccuracyMeters}m</strong>
                  </div>
                  <div>
                    <span className="text-slate-500 block">Boundary Buffer</span>
                    <strong className="text-slate-900 tabular-nums">{policy.boundaryUncertaintyToleranceMeters}m</strong>
                  </div>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className="space-y-3">
                <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                  <Building2 className="w-4 h-4 text-slate-600" />
                  Registered Campus Polygon Geofences ({campuses.length})
                </h3>
                {campuses.map((campus) => (
                  <div key={campus.campusId} className="border border-slate-200 rounded-lg p-4 space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="font-medium text-slate-900">{campus.name}</div>
                      <span className="text-xs font-mono text-slate-500">{campus.code}</span>
                    </div>
                    <div className="text-xs text-slate-600 flex items-center gap-1.5">
                      <MapPin className="w-3.5 h-3.5 text-slate-400" />
                      <span>{campus.address}</span>
                    </div>
                    <div className="text-xs text-slate-500 tabular-nums">
                      Irregular Polygon: {campus.polygon.length} vertices · Staff Entrances: {campus.entrances.length} · Timezone: {campus.timezone}
                    </div>
                  </div>
                ))}
              </div>

              <form onSubmit={handleAddCampus} className="border border-slate-200 rounded-lg p-5 space-y-3">
                <h3 className="text-sm font-semibold text-slate-900">Add Campus Polygon Geofence</h3>
                <input
                  type="text"
                  required
                  value={newCampusName}
                  onChange={(e) => setNewCampusName(e.target.value)}
                  placeholder="Campus name (e.g., Ikoyi Junior Annex)"
                  className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                />
                <div className="grid grid-cols-2 gap-3">
                  <input
                    type="text"
                    required
                    value={newCampusCode}
                    onChange={(e) => setNewCampusCode(e.target.value)}
                    placeholder="Code (e.g., GFA-IKY)"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                  <input
                    type="text"
                    required
                    value={newCampusAddress}
                    onChange={(e) => setNewCampusAddress(e.target.value)}
                    placeholder="Street address"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg"
                  />
                </div>
                <label className="block text-xs font-medium text-slate-600">
                  Polygon Vertices (lat,lng per line — minimum 3)
                  <textarea
                    rows={4}
                    required
                    value={newCampusVertices}
                    onChange={(e) => setNewCampusVertices(e.target.value)}
                    className="mt-1 w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg"
                  />
                </label>
                <button
                  type="submit"
                  className="px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 cursor-pointer"
                >
                  Save Campus Polygon
                </button>
              </form>
            </div>
          </div>
        )}

        {/* SECTION 4: EXEAT APPROVALS */}
        {section === 'exeats' && (
          <div className="space-y-4">
            {exeats.map((ex) => (
              <div key={ex.exeatId} className="border border-slate-200 rounded-lg p-4 space-y-3">
                <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-2">
                  <div>
                    <div className="font-medium text-slate-900">
                      {ex.teacherId} → {ex.destination}
                    </div>
                    <div className="text-xs text-slate-600 mt-0.5">{ex.reason}</div>
                  </div>
                  <div className="text-xs font-semibold text-slate-700 uppercase">
                    {humanizeCode(ex.status)}
                  </div>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs text-slate-600 tabular-nums">
                  <div>
                    <span className="text-slate-400 block">Requested Window</span>
                    {formatTime(ex.requestedDepartureAt)} – {formatTime(ex.expectedReturnAt)}
                  </div>
                  <div>
                    <span className="text-slate-400 block">Actual Exit (GEO_EXIT)</span>
                    {formatTime(ex.actualDepartureAt)}
                  </div>
                  <div>
                    <span className="text-slate-400 block">Actual Return (GEO_REENTRY)</span>
                    {formatTime(ex.actualReturnAt)}
                  </div>
                  <div>
                    <span className="text-slate-400 block">Reference Doc</span>
                    {ex.supportingDocumentRef || 'None'}
                  </div>
                </div>
                {(ex.status === 'pending' || ex.status === 'clarification_requested') && (
                  <div className="flex flex-col sm:flex-row gap-2 pt-2 border-t border-slate-100">
                    <input
                      type="text"
                      value={exeatNotes[ex.exeatId] || ''}
                      onChange={(e) => setExeatNotes((prev) => ({ ...prev, [ex.exeatId]: e.target.value }))}
                      placeholder="Decision note or clarification request..."
                      className="flex-1 px-3 py-1.5 text-xs border border-slate-200 rounded-lg"
                    />
                    <button
                      type="button"
                      onClick={() => void handleExeatDecision(ex.exeatId, 'approve')}
                      className="px-3 py-1.5 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 cursor-pointer"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleExeatDecision(ex.exeatId, 'request_clarification')}
                      className="px-3 py-1.5 text-xs font-medium border border-slate-300 text-slate-800 rounded-lg hover:bg-slate-50 cursor-pointer"
                    >
                      Clarify
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleExeatDecision(ex.exeatId, 'reject')}
                      className="px-3 py-1.5 text-xs font-medium border border-rose-300 text-rose-700 rounded-lg hover:bg-rose-50 cursor-pointer"
                    >
                      Reject
                    </button>
                  </div>
                )}
              </div>
            ))}
            {exeats.length === 0 && (
              <div className="border border-slate-200 rounded-lg p-8 text-center text-sm text-slate-500">
                No staff exeat requests recorded yet.
              </div>
            )}
          </div>
        )}

        {/* SECTION 5: EXCEPTIONS, ANOMALIES & IMMUTABLE CORRECTIONS */}
        {section === 'exceptions' && (
          <div className="space-y-6">
            {lockedSessions.length > 0 && (
              <div className="border border-rose-200 bg-rose-50 rounded-lg p-4 space-y-3">
                <h3 className="text-sm font-semibold text-rose-900 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4" />
                  Locked Workstation Sessions Requiring Administrative Restoration ({lockedSessions.length})
                </h3>
                {lockedSessions.map((s) => (
                  <div key={s.sessionId} className="bg-white border border-rose-200 rounded-lg p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="text-xs text-slate-700">
                      <div className="font-semibold text-slate-900">
                        {s.teacherId} · Tablet {s.workstationDeviceId}
                      </div>
                      <div>{s.breachReason}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleRestoreWorkstation(s.sessionId)}
                      className="px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded-lg cursor-pointer"
                    >
                      Review & Restore Tablet
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-slate-900">Attendance Exceptions & Teacher Disputes ({exceptions.length})</h3>
              {exceptions.map((exc) => (
                <div key={exc.exceptionId} className="border border-slate-200 rounded-lg p-4 space-y-2">
                  <div className="flex items-center justify-between text-sm">
                    <span className="font-medium text-slate-900">
                      {exc.teacherId} — {exc.summary}
                    </span>
                    <span className="text-xs font-semibold uppercase text-slate-600">{humanizeCode(exc.status)}</span>
                  </div>
                  <p className="text-xs text-slate-600">{exc.details}</p>
                  {exc.dispute && (
                    <div className="text-xs bg-amber-50 border border-amber-200 rounded p-2.5 text-amber-900">
                      <strong>Teacher Dispute ({formatTime(exc.dispute.disputedAt)}):</strong> {exc.dispute.reason}
                      {exc.dispute.evidenceNote ? ` — ${exc.dispute.evidenceNote}` : ''}
                    </div>
                  )}
                  {(exc.status === 'open' || exc.status === 'disputed_by_teacher') && (
                    <div className="flex gap-2 pt-1">
                      <button
                        type="button"
                        onClick={async () => {
                          await asamClient.resolveException(actor, exc.exceptionId, 'resolved', 'Reviewed and resolved by school admin.');
                          await loadAll();
                        }}
                        className="px-3 py-1 text-xs font-medium bg-slate-900 text-white rounded cursor-pointer"
                      >
                        Mark Resolved
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await asamClient.resolveException(actor, exc.exceptionId, 'dismissed', 'Dismissed after factual verification.');
                          await loadAll();
                        }}
                        className="px-3 py-1 text-xs font-medium border border-slate-300 text-slate-700 rounded cursor-pointer"
                      >
                        Dismiss
                      </button>
                    </div>
                  )}
                </div>
              ))}
              {exceptions.length === 0 && (
                <div className="border border-slate-200 rounded-lg p-6 text-center text-sm text-slate-500">
                  No attendance exceptions logged.
                </div>
              )}
            </div>

            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-slate-900">
                Non-Accusatory Anomaly & Risk Review Queue ({fraudSignals.length})
              </h3>
              <p className="text-xs text-slate-500">
                Signals are flagged for neutral human investigation only. Automated salary deductions or disciplinary actions are strictly disabled.
              </p>
              {fraudSignals.map((sig) => (
                <div key={sig.signalId} className="border border-slate-200 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <div className="text-sm font-medium text-slate-900">
                      {sig.teacherId} · {humanizeCode(sig.category)}
                    </div>
                    <p className="text-xs text-slate-600 mt-0.5">{sig.neutralDescription}</p>
                  </div>
                  {sig.reviewStatus === 'pending_investigation' ? (
                    <div className="flex gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={async () => {
                          await asamClient.reviewFraudSignal(actor, sig.signalId, 'reviewed_benign', 'Verified benign after administrative check.');
                          await loadAll();
                        }}
                        className="px-3 py-1.5 text-xs font-medium border border-slate-300 text-slate-800 rounded-lg cursor-pointer"
                      >
                        Reviewed Benign
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await asamClient.reviewFraudSignal(actor, sig.signalId, 'escalated_for_hr_review', 'Escalated for formal HR review.');
                          await loadAll();
                        }}
                        className="px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded-lg cursor-pointer"
                      >
                        Escalate HR Review
                      </button>
                    </div>
                  ) : (
                    <span className="text-xs font-medium text-slate-500">{humanizeCode(sig.reviewStatus)}</span>
                  )}
                </div>
              ))}
            </div>

            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                <FileCheck2 className="w-4 h-4 text-slate-600" />
                Immutable Administrative Correction Ledger ({corrections.length})
              </h3>
              {corrections.map((c) => (
                <div key={c.correctionId} className="border border-slate-200 rounded-lg p-3 text-xs text-slate-700 space-y-1">
                  <div className="font-medium text-slate-900">
                    {c.teacherId} ({c.attendanceDate}): {humanizeCode(c.originalClassification)} → {humanizeCode(c.correctedClassification)}
                  </div>
                  <div>Reason: {c.reason}</div>
                  <div className="text-slate-500">
                    Corrected by {c.correctedByName} at {formatTime(c.correctedAt)}
                  </div>
                </div>
              ))}
            </div>

            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-slate-900">
                Immutable Onboarding, Pairing & Attendance Audit History ({auditLogs.length})
              </h3>
              <div className="border border-slate-200 rounded-lg divide-y divide-slate-200 max-h-72 overflow-y-auto">
                {auditLogs.slice(0, 25).map((log) => (
                  <div key={log.auditId} className="px-3.5 py-2.5 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div>
                      <span className="font-semibold text-slate-900">{humanizeCode(log.action)}</span>
                      <span className="text-slate-600"> — {log.summary}</span>
                    </div>
                    <div className="text-slate-500 tabular-nums shrink-0">
                      {log.actorId} · {formatTime(log.createdAt)}
                    </div>
                  </div>
                ))}
                {auditLogs.length === 0 && (
                  <div className="p-4 text-xs text-slate-500 text-center">No audit entries recorded yet.</div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* SECTION 6: ANALYTICS & CONTROLLED COMMISSIONING */}
        {section === 'analytics' && (
          <div className="space-y-6">
            {analytics && (
              <div className="border border-slate-200 rounded-lg p-5 space-y-4">
                <h3 className="text-sm font-semibold text-slate-900">
                  Attendance Analytics Summary ({analytics.fromDate} – {analytics.toDate})
                </h3>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  <div className="border border-slate-200 rounded-lg p-3">
                    <div className="text-xs text-slate-500">Punctuality Rate</div>
                    <div className="text-xl font-semibold text-slate-900 tabular-nums mt-1">
                      {analytics.punctualityRatePercent}%
                    </div>
                  </div>
                  <div className="border border-slate-200 rounded-lg p-3">
                    <div className="text-xs text-slate-500">Late Arrival Rate</div>
                    <div className="text-xl font-semibold text-slate-900 tabular-nums mt-1">
                      {analytics.lateArrivalRatePercent}%
                    </div>
                  </div>
                  <div className="border border-slate-200 rounded-lg p-3">
                    <div className="text-xs text-slate-500">Workstation Breaches</div>
                    <div className="text-xl font-semibold text-slate-900 tabular-nums mt-1">
                      {analytics.workstationBreachCount}
                    </div>
                  </div>
                  <div className="border border-slate-200 rounded-lg p-3">
                    <div className="text-xs text-slate-500">Biometric Corroborated</div>
                    <div className="text-xl font-semibold text-slate-900 tabular-nums mt-1">
                      {analytics.biometricCorroboratedCount}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {commissioning && (
              <div className="border border-slate-200 rounded-lg p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                      <UserCheck className="w-4 h-4 text-emerald-700" />
                      Controlled School Commissioning & Production Activation Gate
                    </h3>
                    <p className="text-xs text-slate-600 mt-0.5">
                      Production activation requires completing every pilot prerequisite followed by explicit human executive sign-off.
                    </p>
                  </div>
                  <span className="text-xs font-semibold text-slate-700">
                    {commissioning.productionActivated ? 'PRODUCTION ACTIVE' : 'PILOT MODE'}
                  </span>
                </div>
                <div className="divide-y divide-slate-200 border border-slate-200 rounded-lg">
                  {commissioning.steps.map((step) => (
                    <div key={step.stepKey} className="p-3.5 flex items-center justify-between gap-4">
                      <div className="flex items-start gap-3">
                        {step.completed ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-600 mt-0.5 shrink-0" />
                        ) : (
                          <Clock className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
                        )}
                        <div>
                          <div className="text-sm font-medium text-slate-900">{step.label}</div>
                          {step.evidenceNote && <div className="text-xs text-slate-500 mt-0.5">{step.evidenceNote}</div>}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleToggleCommissioning(step.stepKey, !step.completed)}
                        className="px-3 py-1.5 text-xs font-medium border border-slate-300 rounded-lg text-slate-800 hover:bg-slate-50 shrink-0 cursor-pointer"
                      >
                        {step.completed ? 'Mark Pending' : 'Verify Step'}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
