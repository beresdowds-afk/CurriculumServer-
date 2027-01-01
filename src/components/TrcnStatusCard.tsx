import React from 'react';
import type { TeacherTrcnVerificationRecord } from '../../packages/shared-types/src/teachersSuite';

export interface TrcnStatusPresentation {
  readonly stateKey:
    | 'not_submitted'
    | 'temporarily_unavailable_pending'
    | 'pending_review'
    | 'verified_interim_manual'
    | 'verified_official_public_api'
    | 'verified_official_partner_api'
    | 'expired'
    | 'rejected';
  readonly badgeLabel: string;
  readonly routeLabel: string;
  readonly summary: string;
  readonly containerClass: string;
  readonly badgeClass: string;
  readonly allowResubmit: boolean;
}

export function describeTrcnVerificationStatus(
  record: TeacherTrcnVerificationRecord | null
): TrcnStatusPresentation {
  if (!record) {
    return {
      stateKey: 'not_submitted',
      badgeLabel: 'Not Submitted',
      routeLabel: 'No submission recorded',
      summary:
        'Submit your TRCN registration number for authoritative verification. NIN is never collected or stored.',
      containerClass: 'bg-slate-50 border-slate-200 text-slate-900',
      badgeClass: 'bg-slate-200 text-slate-800',
      allowResubmit: true
    };
  }

  if (record.status === 'pending_review' && record.temporarilyUnavailable) {
    return {
      stateKey: 'temporarily_unavailable_pending',
      badgeLabel: 'Temporarily Unavailable — Verification Pending',
      routeLabel: 'Route A — Manual Official-Register Review Fallback',
      summary:
        'The official TRCN verification service was temporarily unavailable. Your submission is safely queued for compliance review and has not been rejected.',
      containerClass: 'bg-amber-50 border-amber-300 text-amber-950',
      badgeClass: 'bg-amber-200 text-amber-950',
      allowResubmit: false
    };
  }

  if (record.status === 'pending_review') {
    return {
      stateKey: 'pending_review',
      badgeLabel: 'Submitted — Pending Review',
      routeLabel: 'Route A — Interim Manual Official-Register Review Queue',
      summary:
        'Your TRCN credential has been submitted and is awaiting authorized compliance review. It is not yet verified.',
      containerClass: 'bg-amber-50 border-amber-200 text-amber-950',
      badgeClass: 'bg-amber-100 text-amber-900',
      allowResubmit: false
    };
  }

  if (record.status === 'verified') {
    if (record.verificationRoute === 'official_trcn_partner_api') {
      return {
        stateKey: 'verified_official_partner_api',
        badgeLabel: 'Official TRCN Partner API Verified',
        routeLabel: 'Route B — Official TRCN Inter-Agency Partner API (Signed Attestation)',
        summary:
          'Verified directly against the official TRCN Inter-Agency Partner API with signed regulator attestation.',
        containerClass: 'bg-emerald-50 border-emerald-200 text-emerald-950',
        badgeClass: 'bg-emerald-100 text-emerald-900',
        allowResubmit: false
      };
    }
    if (record.verificationRoute === 'official_trcn_public_api') {
      return {
        stateKey: 'verified_official_public_api',
        badgeLabel: 'Official TRCN Public API Verified',
        routeLabel: 'Route B — Official TRCN Public Teacher Licence Verification API',
        summary:
          'Verified against the official TRCN Public Teacher Licence Verification API (unsigned public register lookup).',
        containerClass: 'bg-emerald-50 border-emerald-200 text-emerald-950',
        badgeClass: 'bg-emerald-100 text-emerald-900',
        allowResubmit: false
      };
    }
    return {
      stateKey: 'verified_interim_manual',
      badgeLabel: 'Interim Manual Verification Completed',
      routeLabel: 'Route A — Interim Manual Official-Register Check (Not Automated API Verified)',
      summary:
        'Completed via authorized manual check against the official TRCN register. Scheduled for automated regulator API reverification.',
      containerClass: 'bg-sky-50 border-sky-200 text-sky-950',
      badgeClass: 'bg-sky-100 text-sky-900',
      allowResubmit: false
    };
  }

  if (record.status === 'expired') {
    return {
      stateKey: 'expired',
      badgeLabel: 'TRCN Licence Expired',
      routeLabel:
        record.verificationRoute === 'official_trcn_partner_api'
          ? 'Route B — Official TRCN Inter-Agency Partner API'
          : record.verificationRoute === 'official_trcn_public_api'
            ? 'Route B — Official TRCN Public Licence API'
            : 'Route A — Official TRCN Register Check',
      summary:
        'Your TRCN teaching licence is reported as expired. Renew your licence with TRCN and resubmit for verification.',
      containerClass: 'bg-orange-50 border-orange-200 text-orange-950',
      badgeClass: 'bg-orange-100 text-orange-900',
      allowResubmit: true
    };
  }

  return {
    stateKey: 'rejected',
    badgeLabel: 'TRCN Verification Rejected',
    routeLabel:
      record.verificationRoute === 'official_trcn_partner_api'
        ? 'Route B — Official TRCN Inter-Agency Partner API'
        : record.verificationRoute === 'official_trcn_public_api'
          ? 'Route B — Official TRCN Public Licence API'
          : 'Route A — Interim Manual Official-Register Review',
    summary:
      'Your TRCN registration could not be confirmed. Verify your registration number and resubmit if necessary.',
    containerClass: 'bg-rose-50 border-rose-200 text-rose-950',
    badgeClass: 'bg-rose-100 text-rose-900',
    allowResubmit: true
  };
}

export function getTrcnSubmissionNotice(record: TeacherTrcnVerificationRecord): string {
  if (record.status === 'pending_review' && record.temporarilyUnavailable) {
    return 'TRCN verification service is temporarily unavailable. Your submission is queued for manual review.';
  }
  if (record.status === 'pending_review') {
    return 'TRCN credential submitted — pending review.';
  }
  if (record.status === 'verified') {
    if (record.verificationRoute === 'interim_manual_register') {
      return 'TRCN interim manual verification completed.';
    }
    return 'Official TRCN credential verification completed.';
  }
  if (record.status === 'expired') {
    return 'TRCN credential checked — teaching licence is expired.';
  }
  return 'TRCN credential could not be verified (rejected).';
}

function formatDateLabel(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  return new Date(ts).toISOString().slice(0, 10);
}

export interface TrcnStatusCardProps {
  record: TeacherTrcnVerificationRecord | null;
  formState: {
    trcnRegistrationNumber: string;
    qualification: string;
    issuingState: string;
  };
  submitting?: boolean;
  refreshing?: boolean;
  onChangeForm: (next: {
    trcnRegistrationNumber: string;
    qualification: string;
    issuingState: string;
  }) => void;
  onSubmit: () => void;
  onRefreshStatus?: () => void;
}

export const TrcnStatusCard: React.FC<TrcnStatusCardProps> = ({
  record,
  formState,
  submitting = false,
  refreshing = false,
  onChangeForm,
  onSubmit,
  onRefreshStatus
}) => {
  const presentation = describeTrcnVerificationStatus(record);
  const verifiedDate = formatDateLabel(record?.verifiedAt);
  const licenceExpiry = formatDateLabel(record?.licenceExpiresAt);

  return (
    <div className="space-y-3" data-trcn-state={presentation.stateKey}>
      {record && (
        <div className={`p-3.5 rounded-lg border text-xs space-y-1.5 ${presentation.containerClass}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className={`inline-block px-2 py-0.5 rounded font-semibold ${presentation.badgeClass}`}>
              {presentation.badgeLabel}
            </span>
            {onRefreshStatus && (
              <button
                type="button"
                disabled={refreshing}
                onClick={onRefreshStatus}
                className="px-2.5 py-1 rounded border border-current/25 text-[11px] font-medium hover:bg-white/60 disabled:opacity-50"
              >
                {refreshing ? 'Refreshing...' : 'Refresh Status'}
              </button>
            )}
          </div>
          <div className="font-semibold">
            TRCN Registration: {record.trcnRegistrationNumber}
          </div>
          <div>
            Qualification: {record.qualification} &middot; State: {record.issuingState || 'Nigeria'}
          </div>
          <div>
            Verification Route: <span className="font-medium">{presentation.routeLabel}</span>
          </div>
          {verifiedDate && (
            <div>
              Verified Date: <span className="font-medium">{verifiedDate}</span>
            </div>
          )}
          {licenceExpiry && (
            <div>
              Licence Expiry: <span className="font-medium">{licenceExpiry}</span>
            </div>
          )}
          <p className="opacity-90 leading-relaxed">{presentation.summary}</p>
          {record.notes && <p className="opacity-75 text-[11px]">{record.notes}</p>}
        </div>
      )}

      {presentation.allowResubmit && (
        <form
          onSubmit={e => {
            e.preventDefault();
            onSubmit();
          }}
          className="space-y-3"
        >
          <input
            type="text"
            required
            placeholder="TRCN Registration Number (e.g. TRCN-LA-2026-441)"
            value={formState.trcnRegistrationNumber}
            onChange={e =>
              onChangeForm({ ...formState, trcnRegistrationNumber: e.target.value })
            }
            className="w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
          />
          <input
            type="text"
            required
            placeholder="Qualification (e.g. B.Ed / NCE)"
            value={formState.qualification}
            onChange={e => onChangeForm({ ...formState, qualification: e.target.value })}
            className="w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
          />
          <input
            type="text"
            placeholder="Issuing State (e.g. Lagos)"
            value={formState.issuingState}
            onChange={e => onChangeForm({ ...formState, issuingState: e.target.value })}
            className="w-full min-h-[40px] px-3 rounded-lg border border-slate-300 text-sm"
          />
          <button
            type="submit"
            disabled={submitting}
            className="w-full min-h-[40px] rounded-lg bg-slate-900 text-white text-sm font-medium hover:bg-slate-800 disabled:opacity-50"
          >
            {submitting
              ? 'Submitting TRCN...'
              : record
                ? 'Resubmit TRCN for Verification'
                : 'Submit TRCN for Verification'}
          </button>
        </form>
      )}
    </div>
  );
};
