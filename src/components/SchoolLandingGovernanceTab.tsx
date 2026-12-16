import React, { useCallback, useEffect, useState } from 'react';
import {
  Pencil,
  Sparkles,
  ShieldCheck,
  Clock,
  CheckCircle2,
  XCircle,
  Lock,
  MapPin,
  Mail,
  Phone,
  Copyright,
  UserCheck,
  ExternalLink
} from 'lucide-react';
import type { UserProfile } from '../types';
import type { HomepageConfiguration, HomepagePendingApproval } from '../types/homepageEngine';
import {
  homepageClient,
  formatFooterAddress,
  getLocalProprietorDoublesAsPrincipal
} from '../services/homepageClient';
import { evaluateSchoolHomepageAccess } from '../utils/homepageAccessPolicy';
import { EditFooterModal } from './EditFooterModal';
import { HomepageVisualEditor } from './HomepageVisualEditor';

export interface SchoolLandingGovernanceTabProps {
  instanceId: string;
  schoolName: string;
  currentUser: UserProfile;
  onEnterWorkspace?: () => void;
  onPreviewInstance?: (instanceId: string) => void;
}

export const SchoolLandingGovernanceTab: React.FC<SchoolLandingGovernanceTabProps> = ({
  instanceId,
  schoolName,
  currentUser,
  onEnterWorkspace = () => {},
  onPreviewInstance
}) => {
  const effectiveInstanceId = instanceId || 'tenant-apex-01';
  const [publishedConfig, setPublishedConfig] = useState<HomepageConfiguration | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<HomepagePendingApproval[]>([]);
  const [proprietorDoublesAsPrincipal, setProprietorDoublesAsPrincipal] = useState<boolean>(() =>
    getLocalProprietorDoublesAsPrincipal(effectiveInstanceId)
  );
  const [isFooterModalOpen, setIsFooterModalOpen] = useState(false);
  const [isVisualEditorOpen, setIsVisualEditorOpen] = useState(false);
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ text: string; tone: 'success' | 'warning' | 'error' } | null>(null);

  const actorContext = {
    role: currentUser.role,
    email: currentUser.email,
    userId: currentUser.id,
    assignedAdminRoles: currentUser.assignedAdminRoles,
    isProprietorDoublingAsPrincipal: proprietorDoublesAsPrincipal
  };

  const access = evaluateSchoolHomepageAccess({
    role: currentUser.role,
    email: currentUser.email,
    assignedAdminRoles: currentUser.assignedAdminRoles,
    isProprietorDoublingAsPrincipal: proprietorDoublesAsPrincipal
  });

  const loadData = useCallback(async () => {
    try {
      const [pub, pendingRes] = await Promise.all([
        homepageClient.getPublicHomepage(effectiveInstanceId),
        homepageClient.getPendingApprovals(effectiveInstanceId)
      ]);
      if (pub) setPublishedConfig(pub);
      setPendingApprovals(pendingRes.approvals || []);
    } catch (err: unknown) {
      setBanner({ text: err instanceof Error ? err.message : 'Unable to load school landing configuration.', tone: 'error' });
    }
  }, [effectiveInstanceId]);

  useEffect(() => {
    setProprietorDoublesAsPrincipal(getLocalProprietorDoublesAsPrincipal(effectiveInstanceId));
    void loadData();
  }, [effectiveInstanceId, currentUser.role, currentUser.email, loadData]);

  const handleToggleDualRole = async () => {
    const nextVal = !proprietorDoublesAsPrincipal;
    try {
      await homepageClient.setProprietorDoublesAsPrincipal(effectiveInstanceId, nextVal, actorContext);
      setProprietorDoublesAsPrincipal(nextVal);
      setBanner({
        text: nextVal
          ? 'Updated: School Proprietor doubles as Principal. Principal account now holds Proprietor authority for footer edits and approvals.'
          : 'Updated: Proprietor and Principal roles are separate. Standalone Principals cannot edit the school footer.',
        tone: 'success'
      });
    } catch (err: unknown) {
      setBanner({ text: (err instanceof Error ? err.message : String(err)) || 'Unable to update dual-role setting.', tone: 'error' });
    }
  };

  const handleApprove = async (approvalId: string) => {
    setBusyId(approvalId);
    setBanner(null);
    try {
      const res = await homepageClient.approvePendingChange(
        effectiveInstanceId,
        approvalId,
        reviewNotes[approvalId] || 'Approved by School Proprietor',
        actorContext
      );
      setPublishedConfig(res.published);
      setBanner({
        text: `Approved and published live (Version v${res.published.versionNumber}).`,
        tone: 'success'
      });
      await loadData();
    } catch (err: unknown) {
      setBanner({ text: (err instanceof Error ? err.message : String(err)) || 'Approval failed.', tone: 'error' });
    } finally {
      setBusyId(null);
    }
  };

  const handleReject = async (approvalId: string) => {
    setBusyId(approvalId);
    setBanner(null);
    try {
      await homepageClient.rejectPendingChange(
        effectiveInstanceId,
        approvalId,
        reviewNotes[approvalId] || 'Rejected by School Proprietor',
        actorContext
      );
      setBanner({
        text: 'Change request rejected. Live public landing page and footer remain unchanged.',
        tone: 'warning'
      });
      await loadData();
    } catch (err: unknown) {
      setBanner({ text: (err instanceof Error ? err.message : String(err)) || 'Rejection failed.', tone: 'error' });
    } finally {
      setBusyId(null);
    }
  };

  const pendingOnly = pendingApprovals.filter(a => a.status === 'pending_proprietor_approval');

  return (
    <div className="space-y-6">
      <div className="p-6 rounded-2xl bg-slate-900 border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-emerald-400">
            <ShieldCheck className="w-4 h-4" />
            <span>School Landing Page &amp; Footer Governance</span>
          </div>
          <h2 className="text-xl font-extrabold text-white">{schoolName}</h2>
          <p className="text-xs text-slate-400 max-w-2xl leading-relaxed">
            Footer and landing page editing for this school instance is strictly restricted to the School Proprietor and ICT staff (except when the Proprietor doubles as Principal). All footer and landing page edits made by ICT staff require Proprietor approval before going public.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {onPreviewInstance && (
            <button
              type="button"
              onClick={() => onPreviewInstance(effectiveInstanceId)}
              data-preview-instance-id={effectiveInstanceId}
              className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Preview School Homepage</span>
            </button>
          )}
          {access.canEditInstanceFooter && (
            <button
              type="button"
              onClick={() => setIsFooterModalOpen(true)}
              className="px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Pencil className="w-3.5 h-3.5" />
              <span>Edit Footer</span>
            </button>
          )}
          {access.canEditInstanceLandingPage && (
            <button
              type="button"
              onClick={() => setIsVisualEditorOpen(true)}
              className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Open Landing Page Editor</span>
            </button>
          )}
        </div>
      </div>

      {banner && (
        <div
          className={`p-3.5 rounded-xl border text-xs flex items-center justify-between gap-3 ${
            banner.tone === 'success'
              ? 'bg-emerald-950/60 border-emerald-700/60 text-emerald-200'
              : banner.tone === 'warning'
                ? 'bg-amber-950/60 border-amber-700/60 text-amber-200'
                : 'bg-rose-950/60 border-rose-700/60 text-rose-200'
          }`}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="font-semibold hover:text-white cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Role & Governance Status Card */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="p-5 rounded-2xl bg-slate-900/90 border border-slate-800 space-y-3">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <UserCheck className="w-4 h-4 text-indigo-400" />
            <span>Your Role &amp; Authority</span>
          </h3>
          <div className="space-y-1.5 text-xs text-slate-300">
            <p>
              Signed in as: <strong className="text-white">{currentUser.name}</strong> ({currentUser.role.replace(/_/g, ' ')})
            </p>
            {access.canApprovePendingChanges ? (
              <p className="text-emerald-300">
                Proprietor Authority Active: You can directly publish footer and landing page updates and approve or reject ICT submissions.
              </p>
            ) : access.requiresProprietorApproval ? (
              <p className="text-amber-300">
                ICT Staff Submission Mode: You can propose footer and landing page edits, which enter the Proprietor Approval Queue before becoming public.
              </p>
            ) : (
              <p className="text-rose-300 flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 shrink-0" />
                <span>{access.denialReason}</span>
              </p>
            )}
          </div>

          {access.canApprovePendingChanges && (
            <div className="pt-3 border-t border-slate-800 flex items-center justify-between gap-3">
              <div>
                <p className="text-xs font-semibold text-white">Proprietor Doubles as Principal</p>
                <p className="text-[11px] text-slate-400">
                  Enable only when the School Proprietor also serves as the school Principal.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleToggleDualRole()}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                  proprietorDoublesAsPrincipal
                    ? 'bg-emerald-600/20 border-emerald-500/50 text-emerald-300'
                    : 'bg-slate-800 border-slate-700 text-slate-300'
                }`}
              >
                {proprietorDoublesAsPrincipal ? 'Enabled (Dual Role)' : 'Disabled (Separate)'}
              </button>
            </div>
          )}
        </div>

        {/* Current Live Public Footer Card */}
        <div className="p-5 rounded-2xl bg-slate-900/90 border border-slate-800 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-white">Live Public Footer</h3>
            <span className="text-[11px] font-mono text-slate-400">
              v{publishedConfig?.versionNumber || 1}
            </span>
          </div>
          {publishedConfig ? (
            <div className="space-y-2 text-xs text-slate-300">
              <p className="flex items-start gap-2">
                <Copyright className="w-3.5 h-3.5 mt-0.5 text-slate-500 shrink-0" />
                <span>{publishedConfig.contact.copyrightText || `© ${new Date().getFullYear()} ${schoolName}. All rights reserved.`}</span>
              </p>
              <p className="flex items-start gap-2">
                <MapPin className="w-3.5 h-3.5 mt-0.5 text-slate-500 shrink-0" />
                <span>{formatFooterAddress(publishedConfig.contact)}</span>
              </p>
              <p className="flex items-center gap-2">
                <Mail className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                <span>{publishedConfig.contact.primaryEmail}</span>
              </p>
              <p className="flex items-center gap-2">
                <Phone className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                <span>{publishedConfig.contact.primaryPhone}</span>
              </p>
            </div>
          ) : (
            <p className="text-xs text-slate-400">Loading published footer...</p>
          )}
        </div>
      </div>

      {/* Proprietor Approval Queue */}
      <div className="p-5 rounded-2xl bg-slate-900/90 border border-slate-800 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-amber-400" />
            <h3 className="text-sm font-bold text-white">ICT Edits — Proprietor Approval Queue</h3>
          </div>
          <span className="text-xs font-mono text-amber-300">
            {pendingOnly.length} Pending Review
          </span>
        </div>

        {pendingApprovals.length === 0 ? (
          <p className="text-xs text-slate-400">
            No ICT footer or landing page edit requests have been submitted yet.
          </p>
        ) : (
          <div className="space-y-3">
            {pendingApprovals.map(item => (
              <div
                key={item.approvalId}
                className="p-4 rounded-xl bg-[#070A0F] border border-slate-800 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <span className="text-xs font-bold text-white">
                      {item.changeType === 'footer_edit' ? 'Footer Update Request' : 'Landing Page Update Request'}
                    </span>
                    <p className="text-[11px] text-slate-400">
                      By {item.submittedByEmail} ({item.submittedByRole}) ·{' '}
                      {new Date(item.submittedAt).toLocaleString()}
                    </p>
                  </div>
                  <span
                    className={`px-2.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                      item.status === 'pending_proprietor_approval'
                        ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                        : item.status === 'approved'
                          ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                          : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                    }`}
                  >
                    {item.status === 'pending_proprietor_approval' ? 'Pending Proprietor Approval' : item.status}
                  </span>
                </div>

                <p className="text-xs text-slate-300">{item.summary}</p>

                {item.proposedFooter && (
                  <div className="p-3 rounded-lg bg-slate-900/80 border border-slate-800 text-[11px] text-slate-300 grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    <div><span className="text-slate-500">Copyright:</span> {item.proposedFooter.copyrightText}</div>
                    <div><span className="text-slate-500">Address:</span> {item.proposedFooter.institutionalAddress}</div>
                    <div><span className="text-slate-500">Email:</span> {item.proposedFooter.email}</div>
                    <div><span className="text-slate-500">Phone:</span> {item.proposedFooter.phoneNumber}</div>
                  </div>
                )}

                {item.status === 'pending_proprietor_approval' && access.canApprovePendingChanges && (
                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-2 border-t border-slate-800">
                    <input
                      type="text"
                      value={reviewNotes[item.approvalId] || ''}
                      onChange={e => setReviewNotes(prev => ({ ...prev, [item.approvalId]: e.target.value }))}
                      placeholder="Optional Proprietor approval / rejection note..."
                      className="flex-1 bg-slate-900 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-white placeholder-slate-500"
                    />
                    <button
                      type="button"
                      disabled={busyId === item.approvalId}
                      onClick={() => void handleApprove(item.approvalId)}
                      className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Approve &amp; Publish Live</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyId === item.approvalId}
                      onClick={() => void handleReject(item.approvalId)}
                      className="px-3.5 py-1.5 rounded-lg bg-rose-950 hover:bg-rose-900 border border-rose-700 text-rose-200 text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <XCircle className="w-3.5 h-3.5" />
                      <span>Reject</span>
                    </button>
                  </div>
                )}

                {item.reviewNotes && item.status !== 'pending_proprietor_approval' && (
                  <p className="text-[11px] text-slate-400">
                    Proprietor note: {item.reviewNotes}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Edit Footer Modal */}
      {publishedConfig && access.canEditInstanceFooter && (
        <EditFooterModal
          isOpen={isFooterModalOpen}
          title={`Edit Footer — ${schoolName}`}
          subtitle={
            access.requiresProprietorApproval
              ? 'ICT footer edits will be submitted for School Proprietor approval before going public.'
              : 'Directly publish footer changes for this school instance.'
          }
          accentTone="amber"
          requiresApproval={access.requiresProprietorApproval}
          initialValues={{
            copyrightText: publishedConfig.contact.copyrightText || `© ${new Date().getFullYear()} ${schoolName}. All rights reserved.`,
            institutionalAddress: formatFooterAddress(publishedConfig.contact),
            email: publishedConfig.contact.primaryEmail,
            phoneNumber: publishedConfig.contact.primaryPhone
          }}
          onSave={async (vals) => {
            const res = await homepageClient.updateInstanceFooter(effectiveInstanceId, vals, actorContext);
            setIsFooterModalOpen(false);
            if (res.pendingApproval) {
              setBanner({
                text:
                  res.message ||
                  'Footer edit submitted for Proprietor approval — live public footer remains unchanged until approved.',
                tone: 'warning'
              });
            } else {
              setPublishedConfig(res.config);
              setBanner({ text: 'School footer updated and published live.', tone: 'success' });
            }
            await loadData();
          }}
          onCancel={() => setIsFooterModalOpen(false)}
        />
      )}

      {/* Visual Landing Page Editor */}
      {isVisualEditorOpen && access.canEditInstanceLandingPage && (
        <HomepageVisualEditor
          instanceId={effectiveInstanceId}
          actorRole={currentUser.role}
          actorEmail={currentUser.email}
          assignedAdminRoles={currentUser.assignedAdminRoles}
          isProprietorDoublingAsPrincipal={proprietorDoublesAsPrincipal}
          tenantMeta={{
            schoolName,
            copyrightText: publishedConfig?.contact.copyrightText,
            institutionalAddress: publishedConfig ? formatFooterAddress(publishedConfig.contact) : undefined,
            email: publishedConfig?.contact.primaryEmail,
            phoneNumber: publishedConfig?.contact.primaryPhone
          }}
          onClose={() => {
            setIsVisualEditorOpen(false);
            void loadData();
          }}
          onEnterWorkspace={onEnterWorkspace}
        />
      )}
    </div>
  );
};
