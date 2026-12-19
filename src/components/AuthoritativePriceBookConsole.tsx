import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Edit3,
  FileSpreadsheet,
  GitBranch,
  History,
  Lock,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
  XCircle
} from 'lucide-react';
import type {
  AuthoritativePriceBook,
  FinancialReportingSummary,
  PriceBookItem,
  PriceBookVersionStatus,
  PriceChangeAuditEntry
} from '../../packages/shared-types/src/commercialBillingArchitecture';
import {
  commercialBillingClient,
  subscribePriceBookUpdates,
  type AdminPriceBookBundle
} from '../services/commercialBillingClient';

type PriceBookSectionId =
  | 'subscription_plans'
  | 'software_acquisition'
  | 'lease_to_own'
  | 'application_suites'
  | 'optional_features'
  | 'payment_schedules'
  | 'metered_consumption'
  | 'communication_services'
  | 'domains_renewals'
  | 'vehicle_tracking'
  | 'infrastructure_hosting'
  | 'professional_services'
  | 'tax_policy'
  | 'student_capacity'
  | 'discounts_promos'
  | 'audit_history'
  | 'financial_reporting'
  | 'billing_operations';

const SECTIONS: Array<{ id: PriceBookSectionId; label: string }> = [
  { id: 'subscription_plans', label: '0. Public Subscription Plans' },
  { id: 'software_acquisition', label: '1. Software Acquisition' },
  { id: 'lease_to_own', label: '2. Lease-to-Own' },
  { id: 'application_suites', label: '3. Application Suites (5)' },
  { id: 'optional_features', label: '4. Optional Features' },
  { id: 'payment_schedules', label: '5–7. Schedules & Multi-Suite' },
  { id: 'metered_consumption', label: '8. Metered & AI Usage' },
  { id: 'communication_services', label: '9. Communication' },
  { id: 'domains_renewals', label: '10. Domains & Renewals' },
  { id: 'vehicle_tracking', label: '11. Vehicle Tracking' },
  { id: 'infrastructure_hosting', label: '12. Infrastructure & Hosting' },
  { id: 'professional_services', label: '13. Professional Services' },
  { id: 'tax_policy', label: '14. Tax (VAT & WHT)' },
  { id: 'student_capacity', label: '14b. Student Capacity' },
  { id: 'discounts_promos', label: '15. Discounts & Promos' },
  { id: 'audit_history', label: '16. Versions, Approval & Audit' },
  { id: 'financial_reporting', label: '19-Line Financial Report' },
  { id: 'billing_operations', label: 'Billing Ops & Readiness' }
];

const formatNgn = (amount?: number | null) =>
  typeof amount === 'number' ? `₦${Math.round(amount).toLocaleString('en-NG')}` : '—';

const STATUS_BADGE_STYLES: Record<PriceBookVersionStatus, string> = {
  draft: 'bg-amber-100 text-amber-900 border-amber-300',
  pending_approval: 'bg-sky-100 text-sky-900 border-sky-300',
  approved: 'bg-indigo-100 text-indigo-900 border-indigo-300',
  published: 'bg-emerald-100 text-emerald-900 border-emerald-300',
  rejected: 'bg-rose-100 text-rose-900 border-rose-300',
  superseded: 'bg-slate-200 text-slate-700 border-slate-300',
  archived: 'bg-slate-200 text-slate-600 border-slate-300'
};

const STATUS_LABELS: Record<PriceBookVersionStatus, string> = {
  draft: 'DRAFT — NOT PUBLIC',
  pending_approval: 'PENDING FINANCE APPROVAL',
  approved: 'APPROVED — READY TO PUBLISH',
  published: 'LIVE PUBLISHED (PUBLIC CATALOG)',
  rejected: 'REJECTED — REVISION REQUIRED',
  superseded: 'SUPERSEDED (IMMUTABLE)',
  archived: 'ARCHIVED (IMMUTABLE)'
};

interface Props {
  adminEmail?: string;
  externalBundle?: AdminPriceBookBundle | null;
  onBundleRefresh?: () => Promise<void>;
}

export const AuthoritativePriceBookConsole: React.FC<Props> = ({
  adminEmail,
  externalBundle,
  onBundleRefresh
}) => {
  const [section, setSection] = useState<PriceBookSectionId>('subscription_plans');
  const [internalBundle, setInternalBundle] = useState<AdminPriceBookBundle | null>(null);
  const [selectedVersionId, setSelectedVersionId] = useState<string>('');
  const [financialReport, setFinancialReport] = useState<FinancialReportingSummary | null>(null);
  const [loading, setLoading] = useState<boolean>(!externalBundle);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [editingItem, setEditingItem] = useState<PriceBookItem | null>(null);
  const [changeReason, setChangeReason] = useState<string>('');
  const [saving, setSaving] = useState<boolean>(false);

  const [rejectReasonInput, setRejectReasonInput] = useState<string>('');
  const [showRejectBox, setShowRejectBox] = useState<boolean>(false);

  const [annualDiscount, setAnnualDiscount] = useState<number>(10);
  const [monthlySurcharge, setMonthlySurcharge] = useState<number>(5);
  const [gracePercent, setGracePercent] = useState<number>(5);
  const [noticeDays, setNoticeDays] = useState<number>(14);
  const [billingOverview, setBillingOverview] = useState<{
    readiness?: {
      environmentMode?: string;
      ready?: boolean;
      summary?: string;
      checks?: Array<{ name?: string; status?: string; detail?: string }>;
    };
    metrics?: {
      acquisitionsCount?: number;
      ownershipTransferredCount?: number;
      subscriptionsCount?: number;
      openObligationsCount?: number;
      totalSettledMinor?: number;
      settledTransactionsCount?: number;
      netLedgerMinor?: number;
      totalRefundedMinor?: number;
    };
    totals?: {
      acquisitionsCount?: number;
      ownershipTransferredCount?: number;
      subscriptionsCount?: number;
      openObligationsCount?: number;
      totalSettledMinor?: number;
      settledTransactionsCount?: number;
      netLedgerMinor?: number;
      totalRefundedMinor?: number;
    };
  } | null>(null);
  const [runningBillingAction, setRunningBillingAction] = useState<boolean>(false);

  const bundle = externalBundle ?? internalBundle;

  const syncPolicyInputs = useCallback((book: AuthoritativePriceBook | null | undefined) => {
    if (!book) return;
    setAnnualDiscount(book.annualDiscountPercent);
    setMonthlySurcharge(book.monthlyInstalmentSurchargePercent);
    setGracePercent(book.studentOveragePolicy.softGraceBufferPercent);
    setNoticeDays(book.studentOveragePolicy.minNoticeDays);
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [pbData, reportData, overviewData] = await Promise.all([
        externalBundle && onBundleRefresh
          ? onBundleRefresh().then(() => commercialBillingClient.getAdminPriceBook())
          : commercialBillingClient.getAdminPriceBook(),
        commercialBillingClient.getFinancialReporting().catch(() => null),
        commercialBillingClient.getAdminBillingOverview().catch(() => null)
      ]);
      setInternalBundle(pbData);
      setFinancialReport(reportData);
      setBillingOverview(overviewData);
      syncPolicyInputs(pbData.workingDraftPriceBook || pbData.activePriceBook);
    } catch (err: unknown) {
      setError(
        (err instanceof Error ? err.message : String(err)) ||
          'Platform Administrator authentication is required to inspect or modify the Authoritative Price Book.'
      );
    } finally {
      setLoading(false);
    }
  }, [externalBundle, onBundleRefresh, syncPolicyInputs]);

  useEffect(() => {
    void loadData();
    const unsubscribe = subscribePriceBookUpdates(() => {
      void commercialBillingClient
        .getAdminPriceBook()
        .then(pb => {
          setInternalBundle(pb);
          syncPolicyInputs(pb.workingDraftPriceBook || pb.activePriceBook);
        })
        .catch(() => {});
    });
    return unsubscribe;
  }, [loadData, syncPolicyInputs]);

  useEffect(() => {
    if (externalBundle) {
      syncPolicyInputs(externalBundle.workingDraftPriceBook || externalBundle.activePriceBook);
    }
  }, [externalBundle, syncPolicyInputs]);

  const allVersions: AuthoritativePriceBook[] = useMemo(() => {
    if (!bundle) return [];
    if (bundle.allPriceBooks && bundle.allPriceBooks.length > 0) return bundle.allPriceBooks;
    const list: AuthoritativePriceBook[] = [];
    if (bundle.workingDraftPriceBook) list.push(bundle.workingDraftPriceBook);
    if (bundle.publishedPriceBook && bundle.publishedPriceBook.id !== bundle.workingDraftPriceBook?.id) {
      list.push(bundle.publishedPriceBook);
    }
    if (list.length === 0 && bundle.activePriceBook) list.push(bundle.activePriceBook);
    return list;
  }, [bundle]);

  const priceBook: AuthoritativePriceBook | null = useMemo(() => {
    if (!bundle) return null;
    if (selectedVersionId) {
      const found = allVersions.find(v => v.id === selectedVersionId);
      if (found) return found;
    }
    return bundle.workingDraftPriceBook || bundle.publishedPriceBook || bundle.activePriceBook || null;
  }, [allVersions, bundle, selectedVersionId]);

  const isSelectedVersionEditable = Boolean(
    priceBook && (priceBook.status === 'draft' || priceBook.status === 'rejected' || priceBook.status === 'approved')
  );

  const auditLogs: PriceChangeAuditEntry[] = bundle?.auditLogs ?? [];

  const filteredItems = useMemo(() => {
    if (!priceBook) return [];
    const items = priceBook.items.filter(i => i.isActive);
    switch (section) {
      case 'subscription_plans':
        return items.filter(i => i.itemCategory === 'subscription_plan');
      case 'software_acquisition':
        return items.filter(i => i.itemCategory === 'software_acquisition');
      case 'lease_to_own':
        return items.filter(i => i.itemCategory === 'lease_to_own');
      case 'application_suites':
        return items.filter(i => i.itemCategory === 'application_suite');
      case 'optional_features':
        return items.filter(i => i.itemCategory === 'optional_feature');
      case 'metered_consumption':
        return items.filter(i => i.itemCategory === 'metered_consumption');
      case 'communication_services':
        return items.filter(i => i.itemCategory === 'communication_service');
      case 'domains_renewals':
        return items.filter(i => i.itemCategory === 'domain_service');
      case 'vehicle_tracking':
        return items.filter(i => i.itemCategory === 'vehicle_tracking');
      case 'infrastructure_hosting':
        return items.filter(i => i.itemCategory === 'infrastructure_hosting');
      case 'professional_services':
        return items.filter(i => i.itemCategory === 'professional_service');
      default:
        return [];
    }
  }, [priceBook, section]);

  const handleSaveItem = async () => {
    if (!editingItem) return;
    if (!changeReason.trim()) {
      setError('A documented change reason is mandatory for every price book mutation.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await commercialBillingClient.upsertPriceBookItem(editingItem, changeReason.trim());
      setEditingItem(null);
      setChangeReason('');
      setNotice(`Saved "${editingItem.displayName}" (${editingItem.serviceId}) to the authoritative backend price book.`);
      await loadData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to save price book item.');
    } finally {
      setSaving(false);
    }
  };

  const handleApproveItem = async (serviceId: string) => {
    setSaving(true);
    setError(null);
    try {
      await commercialBillingClient.approvePriceBookItem(
        serviceId,
        `Finance/Admin dual approval by ${adminEmail || 'platform_admin'}`
      );
      setNotice(`Dual approval recorded for ${serviceId}.`);
      await loadData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Dual approval requires a distinct approver from the maker.');
    } finally {
      setSaving(false);
    }
  };

  const handleArchiveItem = async (item: PriceBookItem) => {
    setSaving(true);
    setError(null);
    try {
      await commercialBillingClient.archivePriceBookItem(
        item.serviceId,
        `Archived ${item.displayName} from working draft by ${adminEmail || 'platform_admin'}`
      );
      setNotice(`Archived "${item.displayName}" (${item.serviceId}) in working draft.`);
      await loadData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to archive price book item.');
    } finally {
      setSaving(false);
    }
  };

  const handleCreateNewDraft = async () => {
    setSaving(true);
    setError(null);
    try {
      const created = await commercialBillingClient.createDraftVersion({
        reason: `New draft price book created by ${adminEmail || 'platform_admin'}`,
        baseVersionId: bundle?.publishedPriceBook?.id || priceBook?.id
      });
      setSelectedVersionId(created.id);
      setNotice(`Created new working draft ${created.versionCode}. Live published pricing remains unaffected until approved and published.`);
      await loadData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to create draft price book version.');
    } finally {
      setSaving(false);
    }
  };

  const handleSubmitForApproval = async () => {
    if (!priceBook) return;
    setSaving(true);
    setError(null);
    try {
      const submitted = await commercialBillingClient.submitPriceBookVersion(
        priceBook.id,
        `Submitted ${priceBook.versionCode} for Finance review by ${adminEmail || 'platform_admin'}`
      );
      setNotice(`Submitted ${submitted.versionCode} for Finance approval. Editing is locked while pending approval.`);
      await loadData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to submit draft price book for approval.');
    } finally {
      setSaving(false);
    }
  };

  const handleApproveVersion = async () => {
    if (!priceBook) return;
    setSaving(true);
    setError(null);
    try {
      const approved = await commercialBillingClient.approvePriceBookVersion(
        priceBook.id,
        `Finance/Admin version approval by ${adminEmail || 'platform_admin'}`
      );
      setNotice(`Approved ${approved.versionCode}. Ready to publish to the public Curriculum Server homepage.`);
      await loadData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Version approval failed (maker-checker requires a distinct approver).');
    } finally {
      setSaving(false);
    }
  };

  const handleRejectVersion = async () => {
    if (!priceBook) return;
    if (rejectReasonInput.trim().length < 3) {
      setError('Enter a clear rejection reason before rejecting a pending price book version.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const rejected = await commercialBillingClient.rejectPriceBookVersion(
        priceBook.id,
        rejectReasonInput.trim()
      );
      setShowRejectBox(false);
      setRejectReasonInput('');
      setNotice(`Rejected ${rejected.versionCode}. Active published pricing remains completely unchanged.`);
      await loadData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to reject price book version.');
    } finally {
      setSaving(false);
    }
  };

  const handlePublishVersion = async () => {
    if (!priceBook) return;
    setSaving(true);
    setError(null);
    try {
      const published = await commercialBillingClient.publishPriceBookVersion(
        priceBook.id,
        `Published ${priceBook.versionCode} to Curriculum Server public homepage and checkout`,
        bundle?.stateVersion
      );
      setSelectedVersionId(published.published.id);
      setNotice(
        `Published ${published.published.versionCode} live! The Curriculum Server public homepage and registration checkout now serve this version atomically.`
      );
      await loadData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to publish price book version.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSchedulePolicy = async () => {
    setSaving(true);
    setError(null);
    try {
      await commercialBillingClient.updateSchedulePolicy(
        {
          annualDiscountPercent: annualDiscount,
          monthlyInstalmentSurchargePercent: monthlySurcharge
        },
        'Updated annual discount and 4-per-term monthly instalment surcharge'
      );
      setNotice('Saved payment schedule discount/surcharge policy to backend.');
      await loadData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to save schedule policy.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveOveragePolicy = async () => {
    setSaving(true);
    setError(null);
    try {
      await commercialBillingClient.updateStudentOveragePolicy(
        {
          softGraceBufferPercent: gracePercent,
          minNoticeDays: Math.max(14, noticeDays),
          blockMidTermEnrolment: false
        },
        'Updated student capacity soft-grace buffer and notice lead time'
      );
      setNotice('Saved student capacity soft-grace policy (mid-term enrolment remains unblocked).');
      await loadData();
    } catch (err: unknown) {
      setError((err instanceof Error ? err.message : String(err)) || 'Failed to save student overage policy.');
    } finally {
      setSaving(false);
    }
  };

  const handleExportReviewReport = async (format: 'json' | 'csv') => {
    if (!priceBook) return;
    const rows = priceBook.items.map(item => ({
      serviceId: item.serviceId,
      category: item.itemCategory,
      displayName: item.displayName,
      billingUnit: item.billingUnit,
      billingFrequency: item.billingFrequency,
      amountNgn: item.amountNgn,
      threeTermPriceNgn: item.threeTermPriceNgn ?? '',
      oneTimeAcquisitionNgn: item.oneTimeAcquisitionNgn ?? '',
      leaseToOwnPriceNgn: item.leaseToOwnPriceNgn ?? '',
      estimatedProviderCostNgn: item.estimatedProviderCostNgn,
      taxClassification: item.taxClassification,
      approvalStatus: item.approvalStatus
    }));

    let blob: Blob;
    let filename: string;
    if (format === 'csv') {
      const headers = Object.keys(rows[0] || {});
      const csv = [
        `# DRAFT — PENDING FINANCE SIGN-OFF | Version: ${priceBook.versionCode} | Currency: NGN`,
        headers.join(','),
        ...rows.map(r => headers.map(h => JSON.stringify((r as unknown as Record<string, unknown>)[h] ?? '')).join(','))
      ].join('\n');
      blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      filename = `curriculum-server-draft-price-book-${priceBook.versionCode}.csv`;
    } else {
      const report = {
        watermark: 'DRAFT — PENDING FINANCE SIGN-OFF',
        versionId: priceBook.id,
        versionCode: priceBook.versionCode,
        exportedAt: new Date().toISOString(),
        annualDiscountPercent: priceBook.annualDiscountPercent,
        monthlyInstalmentSurchargePercent: priceBook.monthlyInstalmentSurchargePercent,
        multiSuiteDiscounts: priceBook.multiSuiteDiscounts,
        taxRules: priceBook.taxRules,
        items: rows
      };
      blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json;charset=utf-8' });
      filename = `curriculum-server-draft-price-book-${priceBook.versionCode}.json`;
    }

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
    setNotice(`Exported Finance sign-off review report (${format.toUpperCase()}).`);
  };

  if (loading && !priceBook) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-8 text-sm text-slate-600 flex items-center gap-3">
        <RefreshCw className="w-4 h-4 animate-spin text-slate-500" />
        Loading authoritative NGN commercial price book...
      </div>
    );
  }

  return (
    <div className="space-y-5 text-slate-900">
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded border ${
                  priceBook ? STATUS_BADGE_STYLES[priceBook.status] : STATUS_BADGE_STYLES.draft
                }`}
              >
                {priceBook?.status === 'published' ? (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                ) : (
                  <ShieldAlert className="w-3.5 h-3.5" />
                )}
                {priceBook ? STATUS_LABELS[priceBook.status] : 'NO PRICE BOOK LOADED'}
              </span>
              <span className="text-slate-600 font-mono">
                Viewing: {priceBook?.versionCode || '—'}
              </span>
              <span className="text-slate-400">·</span>
              <span className="text-slate-600">
                Public Homepage Live Version:{' '}
                <strong className={bundle?.publishedPriceBook ? 'text-emerald-700 font-mono' : 'text-amber-700'}>
                  {bundle?.publishedPriceBook ? bundle.publishedPriceBook.versionCode : 'UNPUBLISHED (Quotation Mode)'}
                </strong>
              </span>
              <span className="text-slate-400">·</span>
              <span className="text-slate-600">
                Persistence:{' '}
                <strong className={bundle?.storageMode === 'postgresql' ? 'text-emerald-700 font-mono' : 'text-slate-800 font-mono'}>
                  {bundle?.storageMode === 'postgresql'
                    ? `PostgreSQL Durable${typeof bundle.stateVersion === 'number' && bundle.stateVersion > 0 ? ` (v${bundle.stateVersion})` : ''}`
                    : bundle?.storageMode === 'file_local_dev'
                      ? 'Local Dev Storage'
                      : 'In-Memory'}
                </strong>
              </span>
              <span className="text-slate-400">·</span>
              <span className="text-slate-600">
                Live PSP:{' '}
                <strong className={bundle?.paymentExecutionStatus.livePaymentsEnabled ? 'text-emerald-700' : 'text-slate-900'}>
                  {bundle?.paymentExecutionStatus.livePaymentsEnabled ? 'ENABLED' : 'DISABLED (Fail-Closed)'}
                </strong>
              </span>
            </div>
            <h3 className="text-lg font-bold text-slate-900">
              Authoritative Commercial Price Book &amp; Lifecycle Governance
            </h3>
            <p className="text-xs text-slate-600 max-w-3xl">
              Single source of truth for Curriculum Server public pricing, subscription plans, application suites, add-ons, domains,
              promos, and Nigerian VAT/WHT rules. Draft changes never appear publicly until Finance-approved and published.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {allVersions.length > 0 && (
              <select
                aria-label="Select Price Book Version"
                value={priceBook?.id || ''}
                onChange={e => setSelectedVersionId(e.target.value)}
                className="px-3 py-2 text-xs font-mono font-semibold rounded-lg border border-slate-300 bg-slate-50 text-slate-800"
              >
                {allVersions.map(v => (
                  <option key={v.id} value={v.id}>
                    {v.versionCode} ({v.status.replace('_', ' ')})
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={() => void handleExportReviewReport('csv')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              Export CSV
            </button>
            <button
              type="button"
              onClick={() => void handleExportReviewReport('json')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
            >
              <Download className="w-3.5 h-3.5" />
              Export JSON
            </button>
            <button
              type="button"
              onClick={() => void loadData()}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Reload
            </button>
          </div>
        </div>

        {/* Governed Lifecycle Action Bar */}
        <div className="pt-3 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-slate-600 flex flex-wrap items-center gap-3">
            <span>
              Workflow: <strong>Draft</strong> → <strong>Pending Approval</strong> → <strong>Approved</strong> → <strong>Published</strong>
            </span>
            {priceBook?.rejectionReason && (
              <span className="text-rose-700 font-medium">
                Rejection Note: &ldquo;{priceBook.rejectionReason}&rdquo;
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleCreateNewDraft()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 disabled:opacity-50"
            >
              <GitBranch className="w-3.5 h-3.5" />
              New Draft Version
            </button>

            {priceBook && (priceBook.status === 'draft' || priceBook.status === 'rejected') && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSubmitForApproval()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-sky-700 text-white hover:bg-sky-800 disabled:opacity-50"
              >
                <Send className="w-3.5 h-3.5" />
                Submit for Finance Approval
              </button>
            )}

            {priceBook && priceBook.status === 'pending_approval' && (
              <>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleApproveVersion()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-indigo-700 text-white hover:bg-indigo-800 disabled:opacity-50"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  Approve Version (Maker-Checker)
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setShowRejectBox(v => !v)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100 disabled:opacity-50"
                >
                  <XCircle className="w-3.5 h-3.5" />
                  Reject
                </button>
              </>
            )}

            {priceBook && priceBook.status === 'approved' && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handlePublishVersion()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold rounded-lg bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-50"
              >
                <Rocket className="w-3.5 h-3.5" />
                Publish Live to Public Homepage
              </button>
            )}
          </div>
        </div>

        {showRejectBox && priceBook?.status === 'pending_approval' && (
          <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <input
              type="text"
              placeholder="Mandatory rejection reason for Finance audit log..."
              value={rejectReasonInput}
              onChange={e => setRejectReasonInput(e.target.value)}
              className="flex-1 px-3 py-1.5 text-xs border border-rose-300 rounded-lg bg-white text-slate-900"
            />
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleRejectVersion()}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-rose-700 text-white hover:bg-rose-800 disabled:opacity-50"
            >
              Confirm Rejection
            </button>
          </div>
        )}
      </div>

      {error && (
        <div className="px-4 py-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-center justify-between">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="text-rose-600 hover:text-rose-900">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      {notice && (
        <div className="px-4 py-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 flex items-center justify-between">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="text-emerald-700 hover:text-emerald-950">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <aside className="lg:col-span-3 bg-white border border-slate-200 rounded-xl p-2 h-fit">
          <div className="px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Price Book Sections
          </div>
          <nav className="space-y-0.5">
            {SECTIONS.map(sec => (
              <button
                key={sec.id}
                type="button"
                onClick={() => setSection(sec.id)}
                className={`w-full text-left px-3 py-2 rounded-lg text-xs font-medium transition-colors ${
                  section === sec.id
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-700 hover:bg-slate-100'
                }`}
              >
                {sec.label}
              </button>
            ))}
          </nav>
        </aside>

        <div className="lg:col-span-9 bg-white border border-slate-200 rounded-xl overflow-hidden">
          {filteredItems.length > 0 && (
            <div>
              <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                <div>
                  <h4 className="text-sm font-bold text-slate-900">
                    {SECTIONS.find(s => s.id === section)?.label}
                  </h4>
                  <p className="text-xs text-slate-500">
                    NGN tax-exclusive catalogue rates. Changes apply prospectively and never rewrite signed contracts.
                  </p>
                </div>
                <span className="text-xs text-slate-500 tabular-nums">
                  {filteredItems.length} item{filteredItems.length === 1 ? '' : 's'}
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase tracking-wider text-[10px]">
                    <tr>
                      <th className="px-4 py-3">Service / Code</th>
                      <th className="px-4 py-3 text-right">Primary Price (NGN)</th>
                      <th className="px-4 py-3 text-right">Add&apos;l / Outright / LTO</th>
                      <th className="px-4 py-3 text-right">Provider Cost</th>
                      <th className="px-4 py-3">Tax &amp; Approval</th>
                      <th className="px-4 py-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredItems.map(item => (
                      <tr key={item.serviceId} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3 align-top">
                          <div className="font-semibold text-slate-900">{item.displayName}</div>
                          <div className="font-mono text-[11px] text-slate-500">{item.serviceId}</div>
                          {item.description && (
                            <div className="text-[11px] text-slate-500 mt-0.5 max-w-md">{item.description}</div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right align-top tabular-nums font-semibold text-slate-900">
                          {formatNgn(item.threeTermPriceNgn ?? item.amountNgn)}
                          <div className="text-[10px] font-normal text-slate-500">
                            {item.billingUnit} · {item.billingFrequency.replace(/_/g, ' ')}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right align-top tabular-nums text-slate-700">
                          {item.additionalSuiteNgn != null && (
                            <div>Add&apos;l Suite: {formatNgn(item.additionalSuiteNgn)}</div>
                          )}
                          {item.oneTimeAcquisitionNgn != null && (
                            <div>Outright: {formatNgn(item.oneTimeAcquisitionNgn)}</div>
                          )}
                          {item.leaseToOwnPriceNgn != null && (
                            <div>LTO: {formatNgn(item.leaseToOwnPriceNgn)}</div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right align-top tabular-nums text-slate-600">
                          {formatNgn(item.estimatedProviderCostNgn)}
                        </td>
                        <td className="px-4 py-3 align-top">
                          <div className="text-[11px] text-slate-700">{item.taxClassification}</div>
                          <div className="mt-1">
                            {item.approvalStatus === 'APPROVED' || item.approvalStatus === 'PUBLISHED' ? (
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                                <CheckCircle2 className="w-3.5 h-3.5" /> {item.approvalStatus}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700">
                                <Lock className="w-3.5 h-3.5" /> Draft (Finance Sign-Off)
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right align-top whitespace-nowrap space-x-2">
                          <button
                            type="button"
                            disabled={!isSelectedVersionEditable}
                            title={
                              isSelectedVersionEditable
                                ? 'Edit this price book item in working draft'
                                : 'Immutable or pending version — create/select a Draft version to edit'
                            }
                            onClick={() => {
                              setEditingItem({ ...item });
                              setChangeReason('');
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-300 text-slate-700 hover:bg-slate-100 disabled:opacity-40"
                          >
                            <Edit3 className="w-3 h-3" /> Edit
                          </button>
                          {isSelectedVersionEditable && (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => void handleArchiveItem(item)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-rose-200 text-rose-700 hover:bg-rose-50 disabled:opacity-40"
                              title="Archive item in working draft"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                          {isSelectedVersionEditable &&
                            item.approvalStatus !== 'APPROVED' &&
                            item.approvalStatus !== 'PUBLISHED' && (
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => void handleApproveItem(item.serviceId)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-50"
                              >
                                <ShieldCheck className="w-3 h-3" /> Approve
                              </button>
                            )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {section === 'payment_schedules' && priceBook && (
            <div className="p-6 space-y-6">
              <div>
                <h4 className="text-sm font-bold text-slate-900">
                  Subscription Payment Schedules (Annual / 3 Academic Terms / 12 Monthly Instalments)
                </h4>
                <p className="text-xs text-slate-600 mt-1">
                  All schedules settle one academic-year subscription agreement. Annual discounts apply strictly to eligible
                  recurring software subscriptions and never to metered usage, domains, vehicle tracking, or professional services.
                </p>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="border border-slate-200 rounded-lg p-4">
                  <div className="text-xs font-semibold text-slate-500">Schedule 1 — Annual Upfront</div>
                  <div className="mt-2 flex items-center gap-2">
                    <input
                      type="number"
                      min={0}
                      max={40}
                      value={annualDiscount}
                      onChange={e => setAnnualDiscount(Number(e.target.value))}
                      className="w-20 px-2.5 py-1.5 border border-slate-300 rounded text-sm font-semibold tabular-nums"
                    />
                    <span className="text-xs text-slate-700">% discount (pays {100 - annualDiscount}% of 3-term price)</span>
                  </div>
                </div>
                <div className="border border-slate-200 rounded-lg p-4">
                  <div className="text-xs font-semibold text-slate-500">Schedule 2 — 3 Academic Terms</div>
                  <div className="mt-2 text-lg font-bold text-slate-900 tabular-nums">100% Reference Price</div>
                  <div className="text-xs text-slate-500 mt-0.5">First Term · Second Term · Third Term</div>
                </div>
                <div className="border border-slate-200 rounded-lg p-4">
                  <div className="text-xs font-semibold text-slate-500">Schedule 3 — 4 Monthly Instalments / Term (12/yr)</div>
                  <div className="mt-2 flex items-center gap-2">
                    <input
                      type="number"
                      min={0}
                      max={25}
                      value={monthlySurcharge}
                      onChange={e => setMonthlySurcharge(Number(e.target.value))}
                      className="w-20 px-2.5 py-1.5 border border-slate-300 rounded text-sm font-semibold tabular-nums"
                    />
                    <span className="text-xs text-slate-700">% admin surcharge (pays {100 + monthlySurcharge}%)</span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveSchedulePolicy()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" /> Save Payment Schedule Policy
              </button>
              <div className="border-t border-slate-200 pt-5">
                <h5 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-3">
                  Multi-Suite Discounts (2–5 Canonical Application Suites)
                </h5>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  {priceBook.multiSuiteDiscounts.map(rule => (
                    <div key={rule.id} className="border border-slate-200 rounded-lg p-3">
                      <div className="text-xs text-slate-500">
                        {rule.minSuiteCount === rule.maxSuiteCount
                          ? `${rule.minSuiteCount} Suites`
                          : `${rule.minSuiteCount}–${rule.maxSuiteCount} Suites`}
                      </div>
                      <div className="text-base font-bold text-slate-900 tabular-nums mt-0.5">
                        {rule.discountType === 'percentage' ? `${rule.discountValue}% off` : formatNgn(rule.discountValue)}
                      </div>
                      <div className="text-[11px] text-slate-500">{rule.discountMode}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {section === 'tax_policy' && priceBook && (
            <div className="p-6 space-y-5">
              <div>
                <h4 className="text-sm font-bold text-slate-900">Nigerian Tax Policy (Effective-Dated VAT &amp; WHT Credit Rules)</h4>
                <p className="text-xs text-slate-600 mt-1">
                  All catalogue prices are tax-exclusive. VAT appears as a separate invoice line. WHT deducted by institutional B2B
                  customers is recorded as a WHT credit receivable and never reduces gross invoice revenue as a discount.
                </p>
              </div>
              <table className="w-full text-left text-xs border border-slate-200 rounded-lg overflow-hidden">
                <thead className="bg-slate-50 text-slate-500 uppercase text-[10px]">
                  <tr>
                    <th className="px-4 py-2.5">Rule Code &amp; Reference</th>
                    <th className="px-4 py-2.5">Tax Type</th>
                    <th className="px-4 py-2.5 text-right">Rate</th>
                    <th className="px-4 py-2.5">Effective Window</th>
                    <th className="px-4 py-2.5">Treatment</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {priceBook.taxRules.map(rule => (
                    <tr key={rule.id}>
                      <td className="px-4 py-3">
                        <div className="font-semibold text-slate-900">{rule.ruleCode}</div>
                        <div className="text-[11px] text-slate-500">{rule.legalInstrumentRef}</div>
                      </td>
                      <td className="px-4 py-3 font-mono uppercase">{rule.taxType}</td>
                      <td className="px-4 py-3 text-right font-bold tabular-nums">{rule.ratePercent}%</td>
                      <td className="px-4 py-3 tabular-nums text-slate-600">
                        {rule.effectiveFrom} → {rule.effectiveTo || 'Open'}
                      </td>
                      <td className="px-4 py-3 text-slate-600">{rule.treatment}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {section === 'student_capacity' && priceBook && (
            <div className="p-6 space-y-5">
              <div>
                <h4 className="text-sm font-bold text-slate-900">Student Capacity Tiers &amp; Soft Over-Limit Policy</h4>
                <p className="text-xs text-slate-600 mt-1">
                  Enrolment is never blocked mid-term. When active students exceed the contracted band beyond the soft grace buffer,
                  proprietors receive advance notice and a next-term tier upgrade invoice is scheduled automatically.
                </p>
              </div>
              <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                {priceBook.studentCapacityTiers.map(tier => (
                  <div key={tier.tierCode} className="border border-slate-200 rounded-lg p-3">
                    <div className="text-xs font-semibold text-slate-900">{tier.tierName}</div>
                    <div className="text-sm font-bold tabular-nums text-slate-800 mt-1">
                      {tier.maxStudents ? `Up to ${tier.maxStudents.toLocaleString()}` : 'Custom Contract'}
                    </div>
                    <div className="text-[11px] text-slate-500 tabular-nums">
                      3-Term Adj: {formatNgn(tier.threeTermSurchargeNgn)}
                    </div>
                  </div>
                ))}
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2">
                <div className="border border-slate-200 rounded-lg p-4">
                  <label className="block text-xs font-semibold text-slate-600 mb-1.5">Soft Grace Buffer (%)</label>
                  <input
                    type="number"
                    min={0}
                    max={25}
                    value={gracePercent}
                    onChange={e => setGracePercent(Number(e.target.value))}
                    className="w-24 px-2.5 py-1.5 border border-slate-300 rounded text-sm font-semibold tabular-nums"
                  />
                </div>
                <div className="border border-slate-200 rounded-lg p-4">
                  <label className="block text-xs font-semibold text-slate-600 mb-1.5">Notice Lead Time (Days, min 14)</label>
                  <input
                    type="number"
                    min={14}
                    max={90}
                    value={noticeDays}
                    onChange={e => setNoticeDays(Number(e.target.value))}
                    className="w-24 px-2.5 py-1.5 border border-slate-300 rounded text-sm font-semibold tabular-nums"
                  />
                </div>
                <div className="border border-slate-200 rounded-lg p-4 flex flex-col justify-between">
                  <div className="text-xs font-semibold text-slate-600">Mid-Term Enrolment Block</div>
                  <div className="text-xs font-bold text-emerald-700">PROHIBITED (Never Blocks Students)</div>
                </div>
              </div>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveOveragePolicy()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" /> Save Student Capacity Policy
              </button>
            </div>
          )}

          {section === 'discounts_promos' && priceBook && (
            <div className="p-6 space-y-4">
              <h4 className="text-sm font-bold text-slate-900">Promotional Campaigns &amp; Institutional Discounts</h4>
              {priceBook.promoOffers.length === 0 ? (
                <p className="text-xs text-slate-500">No promotional rules configured yet.</p>
              ) : (
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
                  {priceBook.promoOffers.map(promo => (
                    <div key={promo.id} className="p-4 flex items-center justify-between text-xs">
                      <div>
                        <div className="font-semibold text-slate-900">
                          {promo.title} <span className="font-mono text-slate-500">({promo.code})</span>
                        </div>
                        <div className="text-slate-500">
                          {promo.discountType === 'percentage'
                            ? `${promo.discountValue}% off`
                            : formatNgn(promo.discountValue)}{' '}
                          · Eligible: {promo.applicableCategories.join(', ')} · Valid {promo.effectiveFrom}
                        </div>
                      </div>
                      <span className="font-semibold text-emerald-700">{promo.isActive ? 'Active' : 'Paused'}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {section === 'audit_history' && (
            <div className="p-6 space-y-6">
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <History className="w-4 h-4 text-slate-600" />
                    Price Book Version History ({bundle?.versions?.length ?? allVersions.length})
                  </h4>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleCreateNewDraft()}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                  >
                    <Plus className="w-3.5 h-3.5" /> Fork New Draft
                  </button>
                </div>
                <div className="overflow-x-auto border border-slate-200 rounded-lg">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase text-[10px]">
                      <tr>
                        <th className="px-3 py-2.5">Version</th>
                        <th className="px-3 py-2.5">Status</th>
                        <th className="px-3 py-2.5">Created / Approved / Published By</th>
                        <th className="px-3 py-2.5 text-right">Items</th>
                        <th className="px-3 py-2.5 text-right">Inspect</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(bundle?.versions || []).map(v => (
                        <tr key={v.id} className={v.id === priceBook?.id ? 'bg-indigo-50/40' : ''}>
                          <td className="px-3 py-2.5 font-mono font-semibold text-slate-900">{v.versionCode}</td>
                          <td className="px-3 py-2.5">
                            <span className={`px-2 py-0.5 rounded border text-[10px] font-bold ${STATUS_BADGE_STYLES[v.status]}`}>
                              {v.status.toUpperCase()}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 text-[11px] text-slate-600">
                            <div>Maker: {v.createdBy}</div>
                            {v.approvedBy && <div>Approver: {v.approvedBy}</div>}
                            {v.publishedBy && <div>Published: {v.publishedBy}</div>}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums">{v.itemCount}</td>
                          <td className="px-3 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={() => setSelectedVersionId(v.id)}
                              className="px-2.5 py-1 text-[11px] font-semibold rounded border border-slate-300 hover:bg-slate-100"
                            >
                              View
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="space-y-3">
                <h4 className="text-sm font-bold text-slate-900">Immutable Price Book Approval &amp; Audit History</h4>
                {auditLogs.length === 0 ? (
                  <p className="text-xs text-slate-500">No price book mutations recorded yet.</p>
                ) : (
                  <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
                    {auditLogs.map(log => (
                      <div key={log.id} className="p-3.5 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div>
                          <div className="font-semibold text-slate-900">
                            {log.action} · <span className="font-mono text-slate-600">{log.targetId}</span>
                          </div>
                          <div className="text-slate-600">{log.changeReason}</div>
                        </div>
                        <div className="text-right text-[11px] text-slate-500 tabular-nums">
                          <div>By {log.actorEmail}</div>
                          <div>{new Date(log.createdAt).toLocaleString()}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {section === 'financial_reporting' && (
            <div className="p-6 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="text-sm font-bold text-slate-900">19-Line Commercial Financial Reporting</h4>
                  <p className="text-xs text-slate-500">
                    {financialReport?.basisNotice ||
                      'Strict separation between acquisition/subscription revenue, continuously billable services, VAT payable, and WHT credits receivable.'}
                  </p>
                </div>
              </div>
              {financialReport ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                  {[
                    ['1. One-Time Software Sales', financialReport.actuals.oneTimeSoftwareSalesNgn],
                    ['2. Lease-to-Own Collected', financialReport.actuals.leaseToOwnCollectedNgn],
                    ['3. Lease-to-Own Receivables', financialReport.actuals.leaseToOwnReceivablesNgn],
                    ['4. Subscription Revenue (Invoiced)', financialReport.actuals.subscriptionRevenueNgn],
                    ['5. Annual Subscription Discounts', financialReport.actuals.annualSubscriptionDiscountsNgn],
                    ['6. Three-Term Collections', financialReport.actuals.threeTermCollectionsNgn],
                    ['7. Monthly Instalment Collections (4/Term)', financialReport.actuals.monthlyInstalmentCollectionsNgn],
                    ['8. Optional Feature Subscriptions', financialReport.actuals.optionalFeatureSubscriptionsNgn],
                    ['9. Metered Consumption Revenue', financialReport.actuals.meteredConsumptionRevenueNgn],
                    ['10. Communication Services Revenue', financialReport.actuals.communicationRevenueNgn],
                    ['11. Domain Registration & Renewal Revenue', financialReport.actuals.domainRegistrationAndRenewalRevenueNgn],
                    ['12. Vehicle Tracking Revenue', financialReport.actuals.vehicleTrackingRevenueNgn],
                    ['13. Infrastructure & Hosting Revenue', financialReport.actuals.infrastructureAndHostingRevenueNgn],
                    ['14. Professional Services Revenue', financialReport.actuals.professionalServicesRevenueNgn],
                    ['15. Provider Expenditure (Actual)', financialReport.actuals.providerExpenditureActualNgn],
                    ['16. Output VAT Payable', financialReport.actuals.vatPayableNgn],
                    ['17. WHT Credits Receivable (Unverified)', financialReport.actuals.whtCreditsReceivableNgn],
                    ['18. WHT Credits Verified', financialReport.actuals.whtCreditsVerifiedNgn],
                    ['19. Net Commercial Gross Margin', financialReport.actuals.grossMarginActualNgn]
                  ].map(([label, value]) => (
                    <div
                      key={String(label)}
                      className="flex items-center justify-between px-4 py-2.5 border border-slate-200 rounded-lg bg-slate-50/50"
                    >
                      <span className="text-slate-700 font-medium">{label}</span>
                      <span className="font-bold text-slate-900 tabular-nums">{formatNgn(Number(value))}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-500">
                  Sign in as a Platform Administrator to inspect live 19-line financial aggregates.
                </p>
              )}
            </div>
          )}

          {section === 'billing_operations' && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h4 className="text-sm font-bold text-slate-900">
                    Billing Engine Operations, Reconciliation &amp; Payment Readiness Gate
                  </h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Server-authoritative software acquisitions, lease-to-own schedules, recurring subscriptions, verified settlements, and fail-closed live payment readiness checks.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={runningBillingAction}
                    onClick={async () => {
                      setRunningBillingAction(true);
                      setNotice(null);
                      try {
                        const run = await commercialBillingClient.runAdminRecurringBillingCycle();
                        setNotice(
                          `Recurring billing run completed: ${run.subscriptionsEvaluated} evaluated, ${run.invoicesGenerated} new invoices generated, ${run.suspensionsApplied} grace expirations processed.`
                        );
                        await loadData();
                      } catch (err: unknown) {
                        setError((err instanceof Error ? err.message : String(err)) || 'Recurring billing run requires Platform Administrator authorization.');
                      } finally {
                        setRunningBillingAction(false);
                      }
                    }}
                    className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-50"
                  >
                    Run Recurring Billing Cycle
                  </button>
                  <button
                    type="button"
                    disabled={runningBillingAction}
                    onClick={async () => {
                      setRunningBillingAction(true);
                      setNotice(null);
                      try {
                        const res = (await commercialBillingClient.evaluateAdminLeaseDelinquencies()) as {
                          overdueInstallments?: unknown[];
                          contractsInGrace?: unknown[];
                          contractsDefaulted?: unknown[];
                        };
                        setNotice(
                          `Lease-to-own delinquency check completed: ${res.overdueInstallments?.length || 0} overdue instalments, ${res.contractsInGrace?.length || 0} in grace, ${res.contractsDefaulted?.length || 0} defaulted.`
                        );
                        await loadData();
                      } catch (err: unknown) {
                        setError((err instanceof Error ? err.message : String(err)) || 'Lease delinquency evaluation requires Platform Administrator authorization.');
                      } finally {
                        setRunningBillingAction(false);
                      }
                    }}
                    className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    Evaluate LTO Delinquencies
                  </button>
                </div>
              </div>

              {billingOverview ? (
                <>
                  <div className="p-4 rounded-xl border border-slate-200 bg-slate-50 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold uppercase tracking-wider text-slate-700">
                        Live Payment Activation Gate ({billingOverview.readiness?.environmentMode || 'development'})
                      </span>
                      <span
                        className={`text-xs font-bold px-2.5 py-0.5 rounded ${
                          billingOverview.readiness?.ready
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {billingOverview.readiness?.ready ? 'PRODUCTION READY' : 'FAIL-CLOSED (LIVE DISABLED)'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600">{billingOverview.readiness?.summary}</p>
                    {billingOverview.readiness?.checks && (
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
                        {Object.entries(billingOverview.readiness.checks).map(([key, passed]) => (
                          <div
                            key={key}
                            className={`px-2.5 py-1.5 rounded border ${
                              passed
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                : 'bg-white border-slate-200 text-slate-600'
                            }`}
                          >
                            <span className="font-mono text-[11px]">{passed ? 'PASS' : 'PENDING'}</span> · {key}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                    <div className="p-3.5 rounded-lg border border-slate-200 bg-white">
                      <span className="text-slate-500 block">Software Acquisitions</span>
                      <span className="text-lg font-bold text-slate-900 tabular-nums">
                        {billingOverview.totals?.acquisitionsCount ?? 0}
                      </span>
                      <span className="block text-[11px] text-emerald-700">
                        {billingOverview.totals?.ownershipTransferredCount ?? 0} ownership transferred
                      </span>
                    </div>
                    <div className="p-3.5 rounded-lg border border-slate-200 bg-white">
                      <span className="text-slate-500 block">Recurring Subscriptions</span>
                      <span className="text-lg font-bold text-slate-900 tabular-nums">
                        {billingOverview.totals?.subscriptionsCount ?? 0}
                      </span>
                      <span className="block text-[11px] text-slate-500">
                        {billingOverview.totals?.openObligationsCount ?? 0} open obligations
                      </span>
                    </div>
                    <div className="p-3.5 rounded-lg border border-slate-200 bg-white">
                      <span className="text-slate-500 block">Verified Settlements</span>
                      <span className="text-lg font-bold text-slate-900 tabular-nums">
                        {formatNgn((billingOverview.totals?.totalSettledMinor ?? 0) / 100)}
                      </span>
                      <span className="block text-[11px] text-slate-500">
                        {billingOverview.totals?.settledTransactionsCount ?? 0} transactions
                      </span>
                    </div>
                    <div className="p-3.5 rounded-lg border border-slate-200 bg-white">
                      <span className="text-slate-500 block">Net Financial Ledger</span>
                      <span className="text-lg font-bold text-slate-900 tabular-nums">
                        {formatNgn((billingOverview.totals?.netLedgerMinor ?? 0) / 100)}
                      </span>
                      <span className="block text-[11px] text-amber-700">
                        Refunds: {formatNgn((billingOverview.totals?.totalRefundedMinor ?? 0) / 100)}
                      </span>
                    </div>
                  </div>
                </>
              ) : (
                <p className="text-xs text-slate-500">
                  Sign in as a Platform Administrator to inspect live billing engine operations, readiness gates, and reconciliation records.
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {editingItem && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-xl w-full max-w-lg p-6 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h4 className="text-sm font-bold text-slate-900">Edit Price Book Item</h4>
                <p className="text-xs font-mono text-slate-500">{editingItem.serviceId}</p>
              </div>
              <button type="button" onClick={() => setEditingItem(null)} className="text-slate-500 hover:text-slate-800">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="col-span-2">
                <label className="block font-semibold text-slate-700 mb-1">Display Name</label>
                <input
                  type="text"
                  value={editingItem.displayName}
                  onChange={e => setEditingItem({ ...editingItem, displayName: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Primary Amount (NGN)</label>
                <input
                  type="number"
                  value={editingItem.amountNgn}
                  onChange={e => setEditingItem({ ...editingItem, amountNgn: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg tabular-nums"
                />
              </div>
              {editingItem.monthlyPriceNgn !== undefined && (
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Monthly Price (NGN)</label>
                  <input
                    type="number"
                    value={editingItem.monthlyPriceNgn}
                    onChange={e => setEditingItem({ ...editingItem, monthlyPriceNgn: Number(e.target.value) })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg tabular-nums"
                  />
                </div>
              )}
              {editingItem.annualPriceNgn !== undefined && (
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Annual Price (NGN)</label>
                  <input
                    type="number"
                    value={editingItem.annualPriceNgn}
                    onChange={e => setEditingItem({ ...editingItem, annualPriceNgn: Number(e.target.value) })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg tabular-nums"
                  />
                </div>
              )}
              {editingItem.threeTermPriceNgn !== undefined && (
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">3-Term Reference (NGN)</label>
                  <input
                    type="number"
                    value={editingItem.threeTermPriceNgn}
                    onChange={e =>
                      setEditingItem({
                        ...editingItem,
                        threeTermPriceNgn: Number(e.target.value),
                        firstSuiteMinNgn: Number(e.target.value)
                      })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg tabular-nums"
                  />
                </div>
              )}
              {editingItem.oneTimeAcquisitionNgn !== undefined && (
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">One-Time Purchase (NGN)</label>
                  <input
                    type="number"
                    value={editingItem.oneTimeAcquisitionNgn}
                    onChange={e => setEditingItem({ ...editingItem, oneTimeAcquisitionNgn: Number(e.target.value) })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg tabular-nums"
                  />
                </div>
              )}
              {editingItem.leaseToOwnPriceNgn !== undefined && (
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Lease-to-Own Total (NGN)</label>
                  <input
                    type="number"
                    value={editingItem.leaseToOwnPriceNgn}
                    onChange={e => setEditingItem({ ...editingItem, leaseToOwnPriceNgn: Number(e.target.value) })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg tabular-nums"
                  />
                </div>
              )}
              {editingItem.leaseToOwnMonthlyNgn !== undefined && (
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Lease-to-Own Monthly (NGN)</label>
                  <input
                    type="number"
                    value={editingItem.leaseToOwnMonthlyNgn}
                    onChange={e => setEditingItem({ ...editingItem, leaseToOwnMonthlyNgn: Number(e.target.value) })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg tabular-nums"
                  />
                </div>
              )}
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Estimated Provider Cost (NGN)</label>
                <input
                  type="number"
                  value={editingItem.estimatedProviderCostNgn}
                  onChange={e => setEditingItem({ ...editingItem, estimatedProviderCostNgn: Number(e.target.value) })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg tabular-nums"
                />
              </div>
              <div className="col-span-2">
                <label className="block font-semibold text-slate-700 mb-1">Audit Change Reason (Required)</label>
                <input
                  type="text"
                  placeholder="e.g., Finance Q3 tariff review — effective prospectively"
                  value={changeReason}
                  onChange={e => setChangeReason(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingItem(null)}
                className="px-3.5 py-2 text-xs font-semibold rounded-lg border border-slate-300 text-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveItem()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" /> Save to Price Book
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
