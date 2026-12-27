import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Laptop,
  LogOut,
  MapPin,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import type {
  AsamAttendanceException,
  AsamDailyAttendanceRecord,
  AsamExeatRequest,
  AsamNotificationItem,
  AsamPolicyConfiguration,
  AsamRegisteredDevice,
  AsamTwinDevicePairing,
  AsamWorkstationSession,
} from '../../packages/shared-types/src/asamAttendance';
import { asamClient, type AsamClientHeaders } from '../services/asamAttendanceClient';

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
      const data = await asamClient.getTeacherProfile(actor, teacherId, today);
      setPolicy(data.policy);
      setPairing(data.pairing);
      setDevices(data.devices);
      setTodayRecord(data.todayRecord);
      setActiveSession(data.activeWorkstationSession);
      setExeats(data.exeats);
      setExceptions(data.exceptions);
      setNotifications(data.notifications);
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
  const phone = devices.find((d) => d.deviceId === pairing?.personalMobileDeviceId);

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

        <div className="flex items-center gap-2.5 shrink-0">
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
