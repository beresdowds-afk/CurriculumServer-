import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  KeyRound,
  Laptop,
  LogOut,
  MapPin,
  QrCode,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import type {
  AsamAttendanceException,
  AsamDailyAttendanceRecord,
  AsamExeatRequest,
  AsamLocationReadinessResult,
  AsamNotificationItem,
  AsamPhoneOtpChallengeReceipt,
  AsamPhoneOtpVerificationResult,
  AsamPolicyConfiguration,
  AsamQrCommissioningTransaction,
  AsamRegisteredDevice,
  AsamTeacherOnboardingStatus,
  AsamTwinDevicePairing,
  AsamWorkstationSession,
} from '../../packages/shared-types/src/asamAttendance';
import {
  asamClient,
  generateBrowserEcdsaP256KeyPair,
  signCanonicalBrowserEcdsaP256,
  type AsamClientHeaders,
  type BrowserDeviceKeyPair,
} from '../services/asamAttendanceClient';

interface TeacherAsamAttendancePanelProps {
  tenantId?: string;
  schoolInstanceId?: string;
  schoolName: string;
  teacherId?: string;
  teacherName: string;
}

function formatUtcTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toISOString().slice(11, 16) + ' UTC';
}

function humanize(val: string): string {
  return val
    .toLowerCase()
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export const TeacherAsamAttendancePanel: React.FC<TeacherAsamAttendancePanelProps> = ({
  tenantId = 'tenant-greenfield',
  schoolInstanceId = 'school-greenfield',
  schoolName,
  teacherId = 'teacher-daniel-adeyemi',
  teacherName,
}) => {
  const actor: AsamClientHeaders = useMemo(
    () => ({
      tenantId,
      schoolInstanceId,
      actorId: teacherId,
      actorName: teacherName,
      actorRole: 'teacher',
      productOrigin: 'curriculum_flow_school_instance',
    }),
    [tenantId, schoolInstanceId, teacherId, teacherName],
  );

  const today = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [policy, setPolicy] = useState<AsamPolicyConfiguration | null>(null);
  const [pairing, setPairing] = useState<AsamTwinDevicePairing | undefined>(undefined);
  const [devices, setDevices] = useState<AsamRegisteredDevice[]>([]);
  const [todayRecord, setTodayRecord] = useState<AsamDailyAttendanceRecord | undefined>(undefined);
  const [activeSession, setActiveSession] = useState<AsamWorkstationSession | undefined>(undefined);
  const [exeats, setExeats] = useState<AsamExeatRequest[]>([]);
  const [exceptions, setExceptions] = useState<AsamAttendanceException[]>([]);
  const [notifications, setNotifications] = useState<AsamNotificationItem[]>([]);
  const [onboardingStatus, setOnboardingStatus] = useState<AsamTeacherOnboardingStatus | null>(null);

  // Onboarding wizard panel
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [phoneInput, setPhoneInput] = useState('');
  const [otpChallenge, setOtpChallenge] = useState<AsamPhoneOtpChallengeReceipt | null>(null);
  const [otpCodeInput, setOtpCodeInput] = useState('');
  const [otpVerification, setOtpVerification] = useState<AsamPhoneOtpVerificationResult | null>(null);
  const [mobileDisplayName, setMobileDisplayName] = useState(`${teacherName} Mobile`);
  const [mobileKeyPair, setMobileKeyPair] = useState<BrowserDeviceKeyPair | null>(null);
  const [replaceExistingMobile, setReplaceExistingMobile] = useState(true);

  // Geolocation consent & readiness state
  const [consentChecked, setConsentChecked] = useState(false);
  const [readinessResult, setReadinessResult] = useState<AsamLocationReadinessResult | null>(null);
  const [checkingLocation, setCheckingLocation] = useState(false);

  // QR commissioning approval state
  const [qrPayloadInput, setQrPayloadInput] = useState('');
  const [qrPreview, setQrPreview] = useState<{
    transaction: AsamQrCommissioningTransaction;
    qrToken: string;
    canonicalApprovalMessage: string;
  } | null>(null);

  // Exeat form
  const [showExeatForm, setShowExeatForm] = useState(false);
  const [exeatDestination, setExeatDestination] = useState('');
  const [exeatReason, setExeatReason] = useState('');
  const [exeatDeparture, setExeatDeparture] = useState('12:00');
  const [exeatReturn, setExeatReturn] = useState('14:00');

  // Dispute state
  const [disputingId, setDisputingId] = useState<string | null>(null);
  const [disputeReason, setDisputeReason] = useState('');

  // Device replacement request
  const [showReplaceRequest, setShowReplaceRequest] = useState(false);
  const [replaceDeviceType, setReplaceDeviceType] = useState<'personal_mobile_phone' | 'school_workstation_tablet'>('personal_mobile_phone');
  const [replaceReason, setReplaceReason] = useState('');

  const loadProfile = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [data, statusRes] = await Promise.all([
        asamClient.getTeacherProfile(actor, teacherId, today),
        asamClient.getOnboardingStatus(actor, teacherId).catch(() => null),
      ]);
      setPolicy(data.policy);
      setPairing(data.pairing);
      setDevices(data.devices);
      setTodayRecord(data.todayRecord);
      setActiveSession(data.activeWorkstationSession);
      setExeats(data.exeats);
      setExceptions(data.exceptions);
      setNotifications(data.notifications);
      if (statusRes) {
        setOnboardingStatus(statusRes.status);
        if (statusRes.status.locationConsent?.consentGranted) {
          setConsentChecked(true);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load staff attendance status');
    } finally {
      setLoading(false);
    }
  }, [actor, teacherId, today]);

  useEffect(() => {
    void loadProfile();
  }, [loadProfile]);

  const tablet = devices.find((d) => d.deviceId === pairing?.schoolWorkstationDeviceId);
  const phone =
    devices.find((d) => d.deviceId === pairing?.personalMobileDeviceId) ||
    onboardingStatus?.activeMobileDevice;

  // Step 1: Request & verify OTP
  const handleRequestOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!phoneInput.trim()) return;
    try {
      setError(null);
      setNotice(null);
      const res = await asamClient.requestPhoneOtp(actor, { phoneNumber: phoneInput.trim() });
      setOtpChallenge(res.challenge);
      setOtpVerification(null);
      setNotice(
        res.challenge.devPreviewCode
          ? `OTP issued to ${res.challenge.phoneMasked} (local preview code: ${res.challenge.devPreviewCode}).`
          : `OTP sent to ${res.challenge.phoneMasked}. Enter the 6-digit code before expiry.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to request phone OTP');
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!otpChallenge || !otpCodeInput.trim()) return;
    try {
      setError(null);
      const res = await asamClient.verifyPhoneOtp(actor, {
        challengeId: otpChallenge.challengeId,
        code: otpCodeInput.trim(),
      });
      setOtpVerification(res.verification);
      setNotice(
        `Phone verified for ${res.verification.teacherFullName} (${res.verification.csuid}) — active employment at ${res.verification.schoolName}.`,
      );
      await loadProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'OTP verification failed');
    }
  };

  // Step 2: Generate on-device ECDSA P-256 key pair & register mobile device automatically
  const handleRegisterMobileDevice = async () => {
    if (!otpVerification) return;
    try {
      setError(null);
      const generated = await generateBrowserEcdsaP256KeyPair();
      const canonicalPop = [
        'register',
        otpVerification.onboardingToken,
        otpVerification.registrationChallenge,
        otpVerification.csuid,
        otpVerification.tenantId,
        otpVerification.schoolInstanceId,
      ].join('|');
      const signature = await signCanonicalBrowserEcdsaP256(canonicalPop, generated.privateKey);
      const res = await asamClient.registerMobileDeviceIdentity(actor, {
        onboardingToken: otpVerification.onboardingToken,
        platform: 'web_pwa',
        displayName: mobileDisplayName.trim() || `${teacherName} Mobile`,
        publicKeyPem: generated.publicKeyPem,
        proofOfPossessionSignature: signature,
        osVersion: typeof navigator !== 'undefined' ? navigator.platform : 'web',
        appVersion: 'pwa-2.0.0',
        attestationStatus: 'key_pair_verified',
        replaceExisting: replaceExistingMobile,
        replacementReason: 'Teacher mobile onboarding cryptographic key rotation',
      });
      setMobileKeyPair(generated);
      setOtpVerification(null);
      setNotice(`Mobile device "${res.device.displayName}" registered automatically with ECDSA P-256 device identity (${res.device.deviceId}).`);
      await loadProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to register mobile device identity');
    }
  };

  // Step 3: Explicit geolocation consent + browser location readiness check
  const handleCheckLocationReadiness = async () => {
    if (!consentChecked) {
      setError('Please confirm the NDPA 2023 campus-boundary geolocation consent notice first.');
      return;
    }
    setCheckingLocation(true);
    setError(null);
    try {
      let coords: { lat: number; lng: number } | undefined;
      let accuracyMeters: number | undefined;
      let foregroundPermission: 'granted' | 'denied' | 'unavailable' = 'unavailable';

      if (typeof navigator !== 'undefined' && navigator.geolocation) {
        try {
          const position = await new Promise<GeolocationPosition>((resolve, reject) => {
            navigator.geolocation.getCurrentPosition(resolve, reject, {
              enableHighAccuracy: true,
              timeout: 8000,
              maximumAge: 0,
            });
          });
          coords = { lat: position.coords.latitude, lng: position.coords.longitude };
          accuracyMeters = Math.round(position.coords.accuracy);
          foregroundPermission = 'granted';
        } catch (geoErr) {
          const code = (geoErr as GeolocationPositionError)?.code;
          foregroundPermission = code === 1 ? 'denied' : 'unavailable';
        }
      }

      await asamClient.recordLocationConsent(actor, {
        teacherId,
        consentGranted: true,
        purposeDisclosed: true,
        privacyNoticeVersion: policy?.privacyNoticeVersion || 'v1.0-ndpa-2023',
        foregroundPermissionStatus: foregroundPermission,
        backgroundPermissionStatus: 'not_supported_pwa',
        notificationPermissionStatus: 'not_requested',
        locationServicesEnabled: foregroundPermission === 'granted',
      });

      const res = await asamClient.evaluateLocationReadiness(actor, {
        teacherId,
        coordinates: coords,
        accuracyMeters,
        clientMode: 'pwa_foreground',
      });
      setReadinessResult(res.readiness);
      setNotice(res.readiness.summary);
      await loadProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Location readiness check failed');
    } finally {
      setCheckingLocation(false);
    }
  };

  // Step 4: Preview & cryptographically approve/reject QR commissioning from mobile device
  const handlePreviewQr = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setError(null);
      const parsed = JSON.parse(qrPayloadInput.trim()) as { transactionId?: string; token?: string };
      if (!parsed.transactionId || !parsed.token) {
        throw new Error('QR payload must include transactionId and token.');
      }
      const res = await asamClient.previewQrCommissioning(actor, parsed.transactionId, parsed.token);
      setQrPreview({
        transaction: res.transaction,
        qrToken: parsed.token,
        canonicalApprovalMessage: res.canonicalApprovalMessage,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to parse or verify QR commissioning code');
    }
  };

  const handleApproveQr = async () => {
    if (!qrPreview) return;
    if (!mobileKeyPair || !phone) {
      setError('Register this mobile device with an active ECDSA P-256 key pair in Step 2 before signing tablet commissioning.');
      return;
    }
    try {
      setError(null);
      const canonicalApproval = [
        'approve',
        qrPreview.transaction.transactionId,
        qrPreview.qrToken,
        qrPreview.transaction.csuid,
        qrPreview.transaction.tenantId,
        qrPreview.transaction.schoolInstanceId,
        phone.deviceId,
      ].join('|');
      const sig = await signCanonicalBrowserEcdsaP256(canonicalApproval, mobileKeyPair.privateKey);
      await asamClient.approveQrCommissioning(actor, qrPreview.transaction.transactionId, {
        qrToken: qrPreview.qrToken,
        mobileDeviceId: phone.deviceId,
        mobileApprovalSignature: sig,
      });
      setNotice(
        `Tablet "${qrPreview.transaction.workstationDisplayName}" cryptographically approved. The school workstation tablet can now generate its own key pair to complete pairing.`,
      );
      setQrPreview(null);
      setQrPayloadInput('');
      await loadProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'QR approval failed');
    }
  };

  const handleRejectQr = async () => {
    if (!qrPreview) return;
    try {
      setError(null);
      await asamClient.rejectQrCommissioning(
        actor,
        qrPreview.transaction.transactionId,
        qrPreview.qrToken,
        'Rejected by teacher during QR confirmation',
      );
      setNotice('Workstation commissioning request rejected and logged.');
      setQrPreview(null);
      setQrPayloadInput('');
      await loadProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reject QR commissioning');
    }
  };

  const handleCloseWorkstation = async () => {
    if (!activeSession || activeSession.status !== 'active') return;
    try {
      setError(null);
      await asamClient.closeWorkstation(actor, activeSession.sessionId, 'Formal end-of-day workstation sign-out by teacher');
      setNotice('Workstation session formally closed and daily attendance reconciled.');
      await loadProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to close workstation session');
    }
  };

  const handleSubmitExeat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!exeatDestination.trim() || !exeatReason.trim()) return;
    try {
      setError(null);
      await asamClient.requestExeat(actor, {
        teacherId,
        destination: exeatDestination.trim(),
        reason: exeatReason.trim(),
        requestedDepartureAt: `${today}T${exeatDeparture}:00.000Z`,
        expectedReturnAt: `${today}T${exeatReturn}:00.000Z`,
      });
      setNotice('Exeat request submitted to school administration for approval.');
      setShowExeatForm(false);
      setExeatDestination('');
      setExeatReason('');
      await loadProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit exeat request');
    }
  };

  const handleSubmitDispute = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!disputingId || !disputeReason.trim()) return;
    try {
      setError(null);
      await asamClient.disputeException(actor, disputingId, disputeReason.trim());
      setNotice('Your explanation has been recorded and sent to school administration for review.');
      setDisputingId(null);
      setDisputeReason('');
      await loadProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit dispute');
    }
  };

  const handleRequestReplacement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!replaceReason.trim()) return;
    try {
      setError(null);
      await asamClient.requestDeviceReplacement(actor, replaceDeviceType, replaceReason.trim());
      setNotice('Device replacement request sent to school administration.');
      setShowReplaceRequest(false);
      setReplaceReason('');
      await loadProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to request device replacement');
    }
  };

  return (
    <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
      <div className="px-6 py-5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-xs font-medium text-emerald-700 uppercase tracking-wider">
            <ShieldCheck className="w-4 h-4" />
            <span>{schoolName} · Twin-Device Staff Attendance Assurance</span>
          </div>
          <h3 className="text-lg font-semibold text-slate-900 mt-1">
            My Staff Attendance & Workstation Session
          </h3>
          <p className="text-xs text-slate-600 mt-0.5">
            Attendance is recorded automatically when your paired phone enters campus and you activate your assigned school workstation tablet—no separate manual attendance check-in required.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setShowOnboarding((v) => !v)}
            className="px-3.5 py-2 text-xs font-semibold border border-emerald-700 text-emerald-800 bg-emerald-50 rounded-lg hover:bg-emerald-100 inline-flex items-center gap-1.5 cursor-pointer"
          >
            <QrCode className="w-3.5 h-3.5" />
            {showOnboarding ? 'Hide Device Onboarding' : 'Device Onboarding & QR Pairing'}
          </button>
          <button
            type="button"
            onClick={() => setShowExeatForm((v) => !v)}
            className="px-3.5 py-2 text-xs font-semibold border border-slate-300 text-slate-800 rounded-lg hover:bg-slate-50 cursor-pointer"
          >
            Request Exeat
          </button>
          {activeSession && activeSession.status === 'active' && (
            <button
              type="button"
              onClick={() => void handleCloseWorkstation()}
              className="px-3.5 py-2 text-xs font-semibold bg-slate-900 text-white rounded-lg hover:bg-slate-800 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              Close Workstation (End of Day)
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadProfile()}
            aria-label="Refresh attendance"
            className="p-2 border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="mx-6 mt-4 px-4 py-2.5 border border-rose-200 bg-rose-50 text-rose-800 text-xs rounded-lg">
          {error}
        </div>
      )}
      {notice && (
        <div className="mx-6 mt-4 px-4 py-2.5 border border-emerald-200 bg-emerald-50 text-emerald-900 text-xs rounded-lg">
          {notice}
        </div>
      )}

      <div className="p-6 space-y-6">
        {/* Guided 4-Step Teacher Device Onboarding & QR Tablet Pairing */}
        {showOnboarding && (
          <div className="border border-slate-200 bg-slate-50/70 rounded-xl p-5 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-200 pb-3">
              <div>
                <h4 className="text-sm font-semibold text-slate-900">
                  Automatic Device Recognition, Geolocation Consent & QR Tablet Pairing
                </h4>
                <p className="text-xs text-slate-600 mt-0.5">
                  CSUID: <strong className="text-slate-900">{onboardingStatus?.csuid || 'Pending OTP'}</strong> ·
                  Employment: <strong className="text-slate-900">{humanize(onboardingStatus?.employmentStatus || 'missing')}</strong> ·
                  Web PWA supports foreground location readiness; automated background campus geofencing runs on the native Android companion app.
                </p>
              </div>
              <div className="text-xs font-medium text-slate-700">
                {onboardingStatus?.attendanceMonitoringReady
                  ? 'All onboarding prerequisites met'
                  : `${onboardingStatus?.missingPrerequisites.length ?? 0} step(s) remaining`}
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Step 1: Phone OTP */}
              <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                <div className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                  <Smartphone className="w-3.5 h-3.5 text-emerald-700" />
                  Step 1 · Verify Teacher Phone Number (OTP)
                </div>
                <form onSubmit={handleRequestOtp} className="flex gap-2">
                  <input
                    type="tel"
                    value={phoneInput}
                    onChange={(e) => setPhoneInput(e.target.value)}
                    placeholder="08031000014 or +2348031000014"
                    className="flex-1 px-3 py-1.5 text-xs border border-slate-300 rounded-lg"
                  />
                  <button
                    type="submit"
                    className="px-3 py-1.5 text-xs font-semibold bg-slate-900 text-white rounded-lg cursor-pointer"
                  >
                    Send OTP
                  </button>
                </form>
                {otpChallenge && (
                  <form onSubmit={handleVerifyOtp} className="flex gap-2">
                    <input
                      type="text"
                      value={otpCodeInput}
                      onChange={(e) => setOtpCodeInput(e.target.value)}
                      placeholder="Enter 6-digit OTP"
                      maxLength={6}
                      className="flex-1 px-3 py-1.5 text-xs border border-slate-300 rounded-lg tabular-nums"
                    />
                    <button
                      type="submit"
                      className="px-3 py-1.5 text-xs font-semibold bg-emerald-700 text-white rounded-lg cursor-pointer"
                    >
                      Verify OTP
                    </button>
                  </form>
                )}
                {onboardingStatus?.phoneVerified && (
                  <div className="text-xs text-emerald-700">
                    Verified phone ({onboardingStatus.phoneMasked}) linked to CSUID {onboardingStatus.csuid}.
                  </div>
                )}
              </div>

              {/* Step 2: Cryptographic Mobile Registration */}
              <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                <div className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5 text-emerald-700" />
                  Step 2 · Automatic Mobile Cryptographic Identity (ECDSA P-256)
                </div>
                <p className="text-xs text-slate-600">
                  Generates a non-extractable ECDSA P-256 key pair on this device—private keys never leave your device and no IMEI or SIM serial is collected.
                </p>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={mobileDisplayName}
                    onChange={(e) => setMobileDisplayName(e.target.value)}
                    placeholder="Device label (e.g., Galaxy A55)"
                    className="flex-1 px-3 py-1.5 text-xs border border-slate-300 rounded-lg"
                  />
                  <button
                    type="button"
                    disabled={!otpVerification}
                    onClick={() => void handleRegisterMobileDevice()}
                    className="px-3 py-1.5 text-xs font-semibold bg-slate-900 text-white rounded-lg disabled:opacity-40 cursor-pointer"
                  >
                    Generate Key & Register Phone
                  </button>
                </div>
                <label className="flex items-center gap-2 text-xs text-slate-600">
                  <input
                    type="checkbox"
                    checked={replaceExistingMobile}
                    onChange={(e) => setReplaceExistingMobile(e.target.checked)}
                  />
                  Replace previously registered personal mobile device if one is already active
                </label>
                {phone && (
                  <div className="text-xs text-slate-600">
                    Active mobile: <strong className="text-slate-900">{phone.displayName}</strong> ·{' '}
                    {phone.keyAlgorithm || 'HMAC_SHA256'} · {humanize(phone.attestationStatus || 'unverified')}
                  </div>
                )}
              </div>

              {/* Step 3: Explicit Geolocation Consent & Readiness */}
              <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                <div className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                  <MapPin className="w-3.5 h-3.5 text-emerald-700" />
                  Step 3 · Explicit Geolocation Consent & Campus-Boundary Check
                </div>
                <label className="flex items-start gap-2 text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={consentChecked}
                    onChange={(e) => setConsentChecked(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    I understand location is checked strictly for school campus entry/exit attendance verification under NDPA 2023 (no continuous tracking trails).
                  </span>
                </label>
                <button
                  type="button"
                  disabled={checkingLocation || !consentChecked}
                  onClick={() => void handleCheckLocationReadiness()}
                  className="px-3 py-1.5 text-xs font-semibold bg-slate-900 text-white rounded-lg disabled:opacity-40 cursor-pointer"
                >
                  {checkingLocation ? 'Checking GPS & Campus Boundary...' : 'Grant Consent & Verify Location Readiness'}
                </button>
                {readinessResult && (
                  <div className="text-xs border border-slate-200 rounded p-2.5 space-y-1 bg-slate-50">
                    <div>
                      Permissions: <strong>{readinessResult.permissionsGranted ? 'Granted' : 'Missing'}</strong> ·
                      Campus Presence: <strong>{readinessResult.insideSchoolBoundary ? 'Inside School Boundary' : 'Outside School Boundary'}</strong>
                    </div>
                    <div className="text-slate-600">{readinessResult.summary}</div>
                    {readinessResult.remediationSteps.length > 0 && (
                      <ul className="list-disc pl-4 text-amber-800 space-y-0.5">
                        {readinessResult.remediationSteps.map((step, i) => (
                          <li key={i}>{step}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>

              {/* Step 4: Scan & Approve School Workstation Tablet QR */}
              <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                <div className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                  <QrCode className="w-3.5 h-3.5 text-emerald-700" />
                  Step 4 · Authorise School Workstation Tablet via QR
                </div>
                <form onSubmit={handlePreviewQr} className="space-y-2">
                  <textarea
                    rows={2}
                    value={qrPayloadInput}
                    onChange={(e) => setQrPayloadInput(e.target.value)}
                    placeholder="Scan or paste the single-use QR commissioning payload displayed on your school tablet..."
                    className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-lg font-mono"
                  />
                  <button
                    type="submit"
                    className="px-3 py-1.5 text-xs font-semibold border border-slate-300 text-slate-800 rounded-lg hover:bg-slate-50 cursor-pointer"
                  >
                    Inspect Tablet Commissioning Request
                  </button>
                </form>
                {qrPreview && (
                  <div className="border border-emerald-200 bg-emerald-50/70 rounded-lg p-3 space-y-2 text-xs">
                    <div className="font-semibold text-slate-900">Confirm Workstation Commissioning</div>
                    <div>School: <strong>{qrPreview.transaction.schoolName}</strong></div>
                    <div>Teacher: <strong>{qrPreview.transaction.teacherFullName} ({qrPreview.transaction.csuid})</strong></div>
                    <div>Tablet: <strong>{qrPreview.transaction.workstationDisplayName}</strong></div>
                    <div className="flex gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => void handleApproveQr()}
                        className="px-3 py-1.5 font-semibold bg-emerald-700 text-white rounded cursor-pointer"
                      >
                        Sign & Approve Tablet
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRejectQr()}
                        className="px-3 py-1.5 font-semibold border border-rose-300 text-rose-700 bg-white rounded cursor-pointer"
                      >
                        Reject
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Today's Verification Summary */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="border border-slate-200 rounded-lg p-4">
            <div className="text-xs text-slate-500">Today’s Verification State</div>
            <div className="text-sm font-semibold text-slate-900 mt-1 flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              <span>{todayRecord ? humanize(todayRecord.verificationState) : 'Awaiting Campus Arrival'}</span>
            </div>
            <div className="text-xs text-slate-500 mt-1">
              Classification: <strong className="text-slate-800">{todayRecord ? humanize(todayRecord.classification) : 'Pending'}</strong>
            </div>
          </div>

          <div className="border border-slate-200 rounded-lg p-4">
            <div className="text-xs text-slate-500 flex items-center gap-1.5">
              <Smartphone className="w-3.5 h-3.5" />
              Paired Personal Mobile
            </div>
            <div className="text-sm font-semibold text-slate-900 mt-1 truncate">
              {phone ? phone.displayName : 'Not paired'}
            </div>
            <div className="text-xs text-slate-500 mt-1 tabular-nums">
              Campus Entry: {formatUtcTime(todayRecord?.phoneArrivalAt)}
            </div>
          </div>

          <div className="border border-slate-200 rounded-lg p-4">
            <div className="text-xs text-slate-500 flex items-center gap-1.5">
              <Laptop className="w-3.5 h-3.5" />
              Assigned Workstation Tablet
            </div>
            <div className="text-sm font-semibold text-slate-900 mt-1 truncate">
              {tablet ? tablet.displayName : 'Not paired'}
            </div>
            <div className="text-xs text-slate-500 mt-1 tabular-nums">
              {activeSession?.status === 'locked_geofence_breach'
                ? 'Locked — Admin Review Required'
                : todayRecord?.workstationClosedAt
                  ? `Closed at ${formatUtcTime(todayRecord.workstationClosedAt)}`
                  : todayRecord?.workstationActivatedAt
                    ? `Active since ${formatUtcTime(todayRecord.workstationActivatedAt)}`
                    : 'Not activated today'}
            </div>
          </div>

          <div className="border border-slate-200 rounded-lg p-4">
            <div className="text-xs text-slate-500">Verification Mode & Privacy</div>
            <div className="text-sm font-semibold text-slate-900 mt-1">
              {policy ? humanize(policy.verificationMode) : 'Standard'} Mode
            </div>
            <div className="text-xs text-slate-500 mt-1">
              Event-based boundary only · No continuous GPS trail
            </div>
          </div>
        </div>

        {/* Exeat Request Form */}
        {showExeatForm && (
          <form onSubmit={handleSubmitExeat} className="border border-slate-300 bg-slate-50 rounded-lg p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold text-slate-900">Submit Off-Site Exeat Request</h4>
              <button type="button" onClick={() => setShowExeatForm(false)} className="text-xs text-slate-600 underline cursor-pointer">
                Cancel
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <input
                type="text"
                required
                value={exeatDestination}
                onChange={(e) => setExeatDestination(e.target.value)}
                placeholder="Destination (e.g., Lagos Education District Office)"
                className="px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              />
              <input
                type="text"
                required
                value={exeatReason}
                onChange={(e) => setExeatReason(e.target.value)}
                placeholder="Reason for official / personal off-site movement"
                className="px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              />
              <label className="text-xs text-slate-600">
                Requested Departure (UTC)
                <input
                  type="time"
                  value={exeatDeparture}
                  onChange={(e) => setExeatDeparture(e.target.value)}
                  className="mt-1 w-full px-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-white tabular-nums"
                />
              </label>
              <label className="text-xs text-slate-600">
                Expected Return (UTC)
                <input
                  type="time"
                  value={exeatReturn}
                  onChange={(e) => setExeatReturn(e.target.value)}
                  className="mt-1 w-full px-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-white tabular-nums"
                />
              </label>
            </div>
            <button
              type="submit"
              className="px-4 py-2 text-xs font-semibold bg-slate-900 text-white rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              Submit Exeat Request
            </button>
          </form>
        )}

        {/* Timeline & Exeat Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="border border-slate-200 rounded-lg p-4 space-y-3">
            <h4 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Clock className="w-4 h-4 text-slate-500" />
              Today’s Attendance & Movement Timeline
            </h4>
            <div className="space-y-2.5">
              {(todayRecord?.movementTimeline || []).map((item, idx) => (
                <div key={`${item.referenceId}-${idx}`} className="flex items-start gap-3 text-xs">
                  <span className="tabular-nums font-medium text-slate-500 w-20 shrink-0">
                    {formatUtcTime(item.timestamp)}
                  </span>
                  <div className="flex-1">
                    <div className="font-medium text-slate-900">{item.eventType}</div>
                    <div className="text-slate-600">{item.summary}</div>
                  </div>
                </div>
              ))}
              {(!todayRecord || todayRecord.movementTimeline.length === 0) && (
                <p className="text-xs text-slate-500">No boundary or workstation events recorded yet today.</p>
              )}
            </div>
          </div>

          <div className="border border-slate-200 rounded-lg p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                <MapPin className="w-4 h-4 text-slate-500" />
                My Exeats & Exceptions
              </h4>
              <button
                type="button"
                onClick={() => setShowReplaceRequest((v) => !v)}
                className="text-xs font-medium text-slate-700 underline cursor-pointer"
              >
                Request Device Replacement
              </button>
            </div>

            {showReplaceRequest && (
              <form onSubmit={handleRequestReplacement} className="border border-slate-200 bg-slate-50 rounded-lg p-3 space-y-2">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <select
                    value={replaceDeviceType}
                    onChange={(e) => setReplaceDeviceType(e.target.value as 'personal_mobile_phone' | 'school_workstation_tablet')}
                    className="px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white"
                  >
                    <option value="personal_mobile_phone">Personal Mobile Phone</option>
                    <option value="school_workstation_tablet">School Workstation Tablet</option>
                  </select>
                  <input
                    type="text"
                    required
                    value={replaceReason}
                    onChange={(e) => setReplaceReason(e.target.value)}
                    placeholder="Reason (e.g., lost phone or faulty tablet)"
                    className="px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white"
                  />
                </div>
                <button type="submit" className="px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded cursor-pointer">
                  Notify Administrator
                </button>
              </form>
            )}

            <div className="space-y-2">
              {exeats.slice(0, 3).map((ex) => (
                <div key={ex.exeatId} className="border border-slate-200 rounded p-2.5 text-xs flex items-center justify-between gap-2">
                  <div>
                    <div className="font-medium text-slate-900">{ex.destination}</div>
                    <div className="text-slate-500">
                      {formatUtcTime(ex.requestedDepartureAt)} – {formatUtcTime(ex.expectedReturnAt)}
                    </div>
                  </div>
                  <span className="font-semibold text-slate-700">{humanize(ex.status)}</span>
                </div>
              ))}

              {exceptions.slice(0, 3).map((exc) => (
                <div key={exc.exceptionId} className="border border-amber-200 bg-amber-50/50 rounded p-2.5 text-xs space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-slate-900 flex items-center gap-1.5">
                      <AlertCircle className="w-3.5 h-3.5 text-amber-600" />
                      {exc.summary}
                    </span>
                    <span className="text-slate-600">{humanize(exc.status)}</span>
                  </div>
                  {exc.status === 'open' && disputingId !== exc.exceptionId && (
                    <button
                      type="button"
                      onClick={() => setDisputingId(exc.exceptionId)}
                      className="text-xs font-medium text-slate-900 underline cursor-pointer"
                    >
                      Submit Explanation / Dispute
                    </button>
                  )}
                  {disputingId === exc.exceptionId && (
                    <form onSubmit={handleSubmitDispute} className="flex gap-2 pt-1">
                      <input
                        type="text"
                        required
                        value={disputeReason}
                        onChange={(e) => setDisputeReason(e.target.value)}
                        placeholder="Explain what happened..."
                        className="flex-1 px-2.5 py-1 text-xs border border-slate-300 rounded bg-white"
                      />
                      <button type="submit" className="px-2.5 py-1 text-xs font-medium bg-slate-900 text-white rounded cursor-pointer">
                        Send
                      </button>
                    </form>
                  )}
                </div>
              ))}

              {notifications.slice(0, 2).map((n) => (
                <div key={n.notificationId} className="text-xs text-slate-600 border-t border-slate-100 pt-2">
                  <strong className="text-slate-800">{n.title}:</strong> {n.message}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
