import React, { useCallback, useEffect, useState, useMemo } from 'react';
import {
  SubscriptionPlanOffer,
  CurriculumFlowBundle,
  OptionalFeatureDefinition,
  TldPricingPlan,
  PromoDiscountOffer,
  PricingChangeAuditLog,
  TenantSchoolApp,
  UserProfile,
  CurriculumFlowBundleKey
} from '../types';
import { INITIAL_PROVISIONED_TENANTS } from '../mockCurriculumServerData';
import { CURRICULUM_FLOW_BUNDLES } from '../data/bundleArchitectureData';
import { AuthoritativePriceBookConsole } from './AuthoritativePriceBookConsole';
import {
  commercialBillingClient,
  subscribePriceBookUpdates,
  type AdminPriceBookBundle
} from '../services/commercialBillingClient';
import type {
  CommercialPromoOffer,
  PriceBookItem
} from '../../packages/shared-types/src/commercialBillingArchitecture';
import {
  Tag,
  BadgePercent,
  Plus,
  Edit3,
  Trash2,
  Search,
  X,
  Save,
  Download,
  TrendingUp,
  DollarSign,
  Layers,
  Sparkles,
  Globe,
  ShieldCheck,
  Building2,
  AlertTriangle,
  Zap,
  BarChart3,
  CheckCircle2,
  Sliders
} from 'lucide-react';

export type PricingManagementTab = 
  | 'price_book'
  | 'plans' 
  | 'bundles' 
  | 'addons' 
  | 'domains' 
  | 'promos' 
  | 'audit_simulator'
  | 'psp_sandbox';

interface PricingOffersManagementPortalProps {
  currentUser?: UserProfile;
  tenants?: TenantSchoolApp[];
  subscriptionPlans?: SubscriptionPlanOffer[];
  optionalFeatures?: OptionalFeatureDefinition[];
  featureDefinitions?: OptionalFeatureDefinition[];
  flowBundles?: CurriculumFlowBundle[];
  tldPlans?: TldPricingPlan[];
  tldPricing?: TldPricingPlan[];
  promoOffers?: PromoDiscountOffer[];
  auditLogs?: PricingChangeAuditLog[];
  onUpdateSubscriptionPlans?: (plans: SubscriptionPlanOffer[]) => void;
  onUpdatePlans?: (plans: SubscriptionPlanOffer[]) => void;
  onUpdateOptionalFeatures?: (features: OptionalFeatureDefinition[]) => void;
  onUpdateFlowBundles?: (bundles: CurriculumFlowBundle[]) => void;
  onUpdateTldPlans?: (plans: TldPricingPlan[]) => void;
  onUpdatePromoOffers?: (offers: PromoDiscountOffer[]) => void;
  onUpdatePromos?: (offers: PromoDiscountOffer[]) => void;
  onAddAuditLog?: (log: Omit<PricingChangeAuditLog, 'id' | 'timestamp'>) => void;
  onNavigateToTab?: (tab: string) => void;
}

export const PricingOffersManagementPortal: React.FC<PricingOffersManagementPortalProps> = ({
  currentUser = {
    id: 'usr_superadmin',
    name: 'Curriculum Server Root Administrator',
    title: 'Platform Infrastructure Super Admin',
    role: 'super_admin',
    avatar: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=256&q=80',
    email: 'admin@curriculumserver.ng'
  },
  tenants = INITIAL_PROVISIONED_TENANTS
}) => {
  const activeTenants = tenants && tenants.length > 0 ? tenants : INITIAL_PROVISIONED_TENANTS;

  // Single authoritative commercial source of truth from backend Price Book API
  const [priceBookBundle, setPriceBookBundle] = useState<AdminPriceBookBundle | null>(null);
  const [isLoadingBundle, setIsLoadingBundle] = useState<boolean>(true);
  const [bundleError, setBundleError] = useState<string | null>(null);
  const [isMutating, setIsMutating] = useState<boolean>(false);

  const refreshPriceBookBundle = useCallback(async () => {
    setIsLoadingBundle(true);
    setBundleError(null);
    try {
      const data = await commercialBillingClient.getAdminPriceBook();
      setPriceBookBundle(data);
    } catch (err: unknown) {
      setBundleError(
        (err instanceof Error ? err.message : String(err)) ||
          'Unable to load the Authoritative Price Book. Platform Administrator authentication is required.'
      );
    } finally {
      setIsLoadingBundle(false);
    }
  }, []);

  useEffect(() => {
    void refreshPriceBookBundle();
    const unsubscribe = subscribePriceBookUpdates(() => {
      void commercialBillingClient
        .getAdminPriceBook()
        .then(data => setPriceBookBundle(data))
        .catch(() => {});
    });
    return unsubscribe;
  }, [refreshPriceBookBundle]);

  const workingBook =
    priceBookBundle?.workingDraftPriceBook ||
    priceBookBundle?.activePriceBook ||
    priceBookBundle?.publishedPriceBook ||
    null;

  // Derived views — all backed 1:1 by Authoritative Price Book items
  const subscriptionPlans: SubscriptionPlanOffer[] = useMemo(() => {
    if (!workingBook) return [];
    return workingBook.items
      .filter(item => item.itemCategory === 'subscription_plan')
      .map(item => {
        const meta = (item.metadata || {}) as Record<string, unknown>;
        const tierKey = String(meta.tierKey || 'custom') as SubscriptionPlanOffer['tierKey'];
        const monthly =
          typeof item.monthlyPriceNgn === 'number'
            ? item.monthlyPriceNgn
            : item.billingFrequency === 'monthly'
              ? item.amountNgn || 0
              : Math.round((item.annualPriceNgn || item.amountNgn || 0) / 12);
        const yearly =
          typeof item.annualPriceNgn === 'number'
            ? item.annualPriceNgn
            : item.billingFrequency === 'annual'
              ? item.amountNgn || 0
              : monthly * 12;
        const ltoMonthly =
          typeof item.leaseToOwnMonthlyNgn === 'number'
            ? item.leaseToOwnMonthlyNgn
            : typeof item.leaseToOwnPriceNgn === 'number' && item.leaseToOwnPriceNgn > 0
              ? Math.round(item.leaseToOwnPriceNgn / (item.leaseDurationMonths || 24))
              : undefined;
        return {
          id: item.serviceId,
          name: item.displayName,
          tierKey,
          tagline: String(meta.tagline || item.description || ''),
          description: item.description || '',
          monthlyPriceNGN: monthly,
          yearlyPriceNGN: yearly,
          leaseToOwnMonthlyNGN: ltoMonthly,
          leaseToOwnAmortizationMonths: Number(item.leaseDurationMonths || meta.leaseToOwnDurationMonths || 24),
          setupFeeNGN: Number(meta.setupFeeNGN || 0),
          currency: 'NGN',
          studentCapacity: Number(meta.studentCapacity || 500),
          facultyLimit: Number(meta.facultyLimit || 50),
          storageLimitMb: Number(meta.storageLimitMb || 10000),
          trialDays: Number(meta.trialDays || 14),
          gracePeriodDays: Number(meta.gracePeriodDays || 14),
          isPopular: Boolean(meta.isPopular),
          isFeatured: Boolean(meta.isFeatured),
          badgeText: typeof meta.badgeText === 'string' ? meta.badgeText : undefined,
          isActive: item.isActive,
          status:
            workingBook.status === 'published'
              ? 'published'
              : workingBook.status === 'archived' || workingBook.status === 'superseded'
                ? 'archived'
                : 'draft',
          includedBundles: Array.isArray(meta.includedSuites)
            ? (meta.includedSuites as CurriculumFlowBundleKey[])
            : ['administration', 'teaching', 'assessment'],
          includedFeatures: Array.isArray(meta.features) ? meta.features.map(String) : [],
          colorScheme: String(meta.colorScheme || 'from-blue-700 to-indigo-900'),
          iconName: String(meta.iconName || 'School'),
          createdAt: workingBook.effectiveFrom,
          updatedAt: workingBook.effectiveFrom
        };
      });
  }, [workingBook]);

  const flowBundles: CurriculumFlowBundle[] = useMemo(() => {
    if (!workingBook) return [];
    const suiteItems = workingBook.items.filter(
      item => item.itemCategory === 'application_suite' && item.isActive
    );
    return suiteItems.map(item => {
      const meta = (item.metadata || {}) as Record<string, unknown>;
      const suiteKey = String(
        meta.suiteKey ||
          item.serviceId.replace(/^SUITE_/, '').toLowerCase()
      ) as CurriculumFlowBundleKey;
      const staticRef = CURRICULUM_FLOW_BUNDLES.find(b => b.key === suiteKey);
      const threeTerm = item.threeTermPriceNgn ?? item.amountNgn ?? 0;
      const yearly = Math.round(threeTerm * (1 - (workingBook.annualDiscountPercent || 0) / 100));
      const monthly = Math.round((threeTerm / 12) * (1 + (workingBook.monthlyInstalmentSurchargePercent || 0) / 100));
      return {
        ...(staticRef || {
          key: suiteKey,
          name: item.displayName,
          shortName: item.displayName,
          tagline: item.serviceId,
          description: item.description,
          color: 'text-indigo-700',
          bgColor: 'bg-indigo-50',
          borderColor: 'border-indigo-200',
          badgeColor: 'bg-indigo-100 text-indigo-800',
          iconName: 'Building2',
          features: []
        }),
        name: item.displayName,
        description: item.description || staticRef?.description || '',
        monthlyPriceNGN: monthly,
        yearlyPriceNGN: yearly
      };
    });
  }, [workingBook]);

  const optionalFeatures: OptionalFeatureDefinition[] = useMemo(() => {
    if (!workingBook) return [];
    return workingBook.items
      .filter(item => item.itemCategory === 'optional_feature' && item.isActive)
      .map(item => {
        const meta = (item.metadata || {}) as Record<string, unknown>;
        const yearly = item.threeTermPriceNgn ?? item.amountNgn ?? 0;
        const monthly =
          typeof item.monthlyPriceNgn === 'number'
            ? item.monthlyPriceNgn
            : Math.round(yearly / 12);
        return {
          id: item.id,
          key: item.serviceId as OptionalFeatureDefinition['key'],
          name: item.displayName,
          shortDesc: item.description || item.displayName,
          category: (meta.category || 'infrastructure') as OptionalFeatureDefinition['category'],
          monthlyPrice: monthly,
          yearlyPrice: yearly,
          isCoreDefault: Boolean(meta.isCoreDefault),
          requiredTier: (meta.requiredTier || 'Pro') as OptionalFeatureDefinition['requiredTier'],
          iconName: String(meta.iconName || 'Sparkles'),
          isActive: item.isActive,
          isCustom: true
        };
      });
  }, [workingBook]);

  const tldPlans: TldPricingPlan[] = useMemo(() => {
    if (!workingBook) return [];
    const allowedTldCategories = new Set<TldPricingPlan['category']>([
      'Nigerian Education',
      'Sovereign ccTLD',
      'Global Commercial',
      'Specialty Academy',
      'Custom Extension'
    ]);
    return workingBook.items
      .filter(item => item.itemCategory === 'domain_service' && item.isActive)
      .map(item => {
        const meta = (item.metadata || {}) as Record<string, unknown>;
        const tld = String(meta.tld || item.displayName.match(/\.[a-z.]+/i)?.[0] || item.serviceId);
        const renewPrice = Number(meta.renewPriceNGN || item.amountNgn);
        const wholesale = item.estimatedProviderCostNgn || 0;
        const marginPercent =
          item.amountNgn > 0 ? Math.max(0, Math.round(((item.amountNgn - wholesale) / item.amountNgn) * 100)) : 0;
        const rawCategory = String(meta.category || 'Custom Extension') as TldPricingPlan['category'];
        const category: TldPricingPlan['category'] = allowedTldCategories.has(rawCategory)
          ? rawCategory
          : tld.includes('.edu.ng') || tld.includes('.sch.ng')
            ? 'Nigerian Education'
            : 'Custom Extension';
        return {
          id: item.serviceId,
          tld,
          category,
          priceNGN: item.amountNgn,
          renewPriceNGN: renewPrice,
          wholesaleCostNGN: wholesale,
          marginPercent,
          popular: Boolean(meta.popular),
          requiresVerification: Boolean(meta.requiresVerification || tld.includes('.edu.ng') || tld.includes('.sch.ng')),
          accreditationBody: String(meta.accreditationBody || 'NiRA / Accredited Registry'),
          description: item.description || '',
          isActive: item.isActive,
          isCustom: true
        };
      });
  }, [workingBook]);

  const promoOffers: PromoDiscountOffer[] = useMemo(() => {
    if (!workingBook) return [];
    return workingBook.promoOffers.map(promo => ({
      id: promo.id,
      code: promo.code,
      title: promo.title,
      description: promo.description || promo.title,
      discountType: promo.discountType,
      discountValue: promo.discountValue,
      applicableCategory: 'subscription_plans',
      minOrderValueNGN: promo.minOrderNgn,
      startDate: promo.effectiveFrom,
      expiryDate: promo.effectiveTo ?? '',
      usageLimit: promo.usageLimit || 100,
      usedCount: promo.usedCount || 0,
      isActive: promo.isActive,
      createdAt: promo.effectiveFrom
    }));
  }, [workingBook]);

  const auditLogs: PricingChangeAuditLog[] = useMemo(() => {
    const rawLogs = priceBookBundle?.auditLogs || [];
    return rawLogs.map(log => ({
      id: log.id,
      timestamp: log.createdAt,
      adminName: log.actorEmail,
      adminEmail: log.actorEmail,
      targetType:
        log.targetCategory === 'promo_offer'
          ? 'promo_offer'
          : log.targetCategory === 'price_book_item'
            ? 'subscription_plan'
            : 'bundle',
      targetId: log.targetId,
      targetName: log.targetName,
      action:
        log.action === 'price_created' || log.action === 'version_created'
          ? 'offer_created'
          : log.action === 'price_archived' || log.action === 'promo_deleted'
            ? 'offer_deleted'
            : 'price_updated',
      newValueSummary: `${log.action.toUpperCase()} — ${log.changeReason}`,
      notes: log.priceBookVersionId ? `Price Book Version: ${log.priceBookVersionId}` : undefined
    }));
  }, [priceBookBundle]);

  const activeSubscriptionPlans = subscriptionPlans;

  const [activeTab, setActiveTab] = useState<PricingManagementTab>('price_book');
  const [searchQuery, setSearchQuery] = useState('');
  const [filterCategory, setFilterCategory] = useState<string>('all');
  const [currencyView, setCurrencyView] = useState<'NGN' | 'USD'>('NGN');
  const USD_EXCHANGE_RATE = 1550; // Display benchmark only; NGN is authoritative in Price Book

  // Toast notification
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 4000);
  };

  // PSP Sandbox State
  const [sandboxPsp, setSandboxPsp] = useState<'Paystack' | 'Flutterwave' | 'OPay' | 'Direct Bank Wire'>('Paystack');
  const [sandboxTenant, setSandboxTenant] = useState("King's College Lagos");
  const [sandboxAmount, setSandboxAmount] = useState('1200000');
  const [sandboxTestTransactions, setSandboxTestTransactions] = useState<Array<{
    id: string;
    invoiceNumber: string;
    tenantName: string;
    amount: number;
    psp: string;
    reference: string;
    status: string;
    responseCode: string;
    timestamp: string;
  }>>([
    {
      id: 'tx_test_01',
      invoiceNumber: 'INV-CS-2026-TEST-91',
      tenantName: "King's College Lagos",
      amount: 1200000,
      psp: 'Paystack',
      reference: 'PSTK_TEST_894172',
      status: 'success',
      responseCode: '200_OK',
      timestamp: 'Just now'
    }
  ]);
  const [isProcessingSandbox, setIsProcessingSandbox] = useState(false);

  // Modals state
  const [editingPlan, setEditingPlan] = useState<SubscriptionPlanOffer | null>(null);
  const [isCreatingPlan, setIsCreatingPlan] = useState(false);

  const [editingAddon, setEditingAddon] = useState<OptionalFeatureDefinition | null>(null);
  const [isCreatingAddon, setIsCreatingAddon] = useState(false);

  const [editingBundle, setEditingBundle] = useState<CurriculumFlowBundle | null>(null);

  const [editingTld, setEditingTld] = useState<TldPricingPlan | null>(null);
  const [isCreatingTld, setIsCreatingTld] = useState(false);

  const [editingPromo, setEditingPromo] = useState<PromoDiscountOffer | null>(null);
  const [isCreatingPromo, setIsCreatingPromo] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<{
    type: 'plan' | 'addon' | 'tld' | 'promo';
    id: string;
    name: string;
  } | null>(null);

  // Revenue simulation calculations
  const revenueSimulation = useMemo(() => {
    let projectedMRR_NGN = 0;
    let projectedARR_NGN = 0;

    (activeTenants || []).forEach(tenant => {
      // Find matching plan
      const plan = (activeSubscriptionPlans || []).find(p => p.name.toLowerCase() === (tenant.subscriptionTier || '').toLowerCase());
      if (plan) {
        if (tenant.businessModel === 'monthly') {
          projectedMRR_NGN += plan.monthlyPriceNGN;
          projectedARR_NGN += plan.monthlyPriceNGN * 12;
        } else if (tenant.businessModel === 'yearly') {
          projectedMRR_NGN += Math.round(plan.yearlyPriceNGN / 12);
          projectedARR_NGN += plan.yearlyPriceNGN;
        } else if (tenant.businessModel === 'lease_to_own') {
          projectedMRR_NGN += plan.leaseToOwnMonthlyNGN || 350000;
          projectedARR_NGN += (plan.leaseToOwnMonthlyNGN || 350000) * 12;
        }
      } else {
        projectedMRR_NGN += tenant.subscriptionPricePerMonth || 200000;
        projectedARR_NGN += tenant.subscriptionPricePerYear || 2400000;
      }
    });

    return {
      activeTenantsCount: (activeTenants || []).length,
      projectedMRR_NGN,
      projectedARR_NGN,
      avgRevenuePerSchool: (activeTenants || []).length > 0 ? Math.round(projectedARR_NGN / activeTenants.length) : 0
    };
  }, [activeTenants, activeSubscriptionPlans]);

  // Format currency helpers
  const formatPrice = (amountNgn: number) => {
    if (currencyView === 'USD') {
      const usd = Math.round(amountNgn / USD_EXCHANGE_RATE);
      return `$${usd.toLocaleString()}`;
    }
    return `₦${amountNgn.toLocaleString()}`;
  };

  // -------------------------------------------------------------
  // AUTHORITATIVE BACKEND CRUD HANDLERS (ALL WRITE TO PRICE BOOK)
  // -------------------------------------------------------------
  const handleSavePlan = async (plan: SubscriptionPlanOffer) => {
    setIsMutating(true);
    setBundleError(null);
    try {
      const existingItem = workingBook?.items.find(i => i.serviceId === plan.id);
      const serviceId = existingItem?.serviceId || (plan.id.startsWith('PLAN_') ? plan.id : `PLAN_${plan.id.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`);
      const leaseMonths = plan.leaseToOwnAmortizationMonths || 24;
      const item: PriceBookItem = {
        ...(existingItem || {}),
        id: existingItem?.id || `item_${serviceId.toLowerCase()}`,
        serviceId,
        itemCategory: 'subscription_plan',
        displayName: plan.name,
        description: plan.description || plan.tagline,
        currency: 'NGN',
        billingModel: existingItem?.billingModel || 'subscription',
        billingUnit: 'per school / year',
        billingFrequency: plan.tierKey === 'enterprise' ? 'custom_contract' : 'annual',
        amountNgn: plan.yearlyPriceNGN,
        monthlyPriceNgn: plan.monthlyPriceNGN,
        annualPriceNgn: plan.yearlyPriceNGN,
        threeTermPriceNgn: existingItem?.threeTermPriceNgn ?? Math.round(plan.monthlyPriceNGN * 3),
        leaseToOwnPriceNgn: plan.leaseToOwnMonthlyNGN
          ? plan.leaseToOwnMonthlyNGN * leaseMonths
          : undefined,
        leaseToOwnMonthlyNgn: plan.leaseToOwnMonthlyNGN,
        leaseDurationMonths: leaseMonths,
        estimatedProviderCostNgn: existingItem?.estimatedProviderCostNgn ?? Math.round(plan.monthlyPriceNGN * 0.25),
        includedAllowance: plan.studentCapacity || existingItem?.includedAllowance || 0,
        overagePolicy: existingItem?.overagePolicy || 'soft_grace_upgrade',
        dependencies: existingItem?.dependencies || [],
        productionReadiness: existingItem?.productionReadiness || 'production_ready',
        priceSource: 'Admin Offers Portal — Authoritative Price Book',
        taxClassification: 'taxable_standard',
        annualDiscountEligible: plan.tierKey !== 'enterprise',
        isActive: plan.isActive,
        approvalStatus: 'DRAFT — PENDING FINANCE SIGN-OFF',
        effectiveFrom: existingItem?.effectiveFrom || new Date().toISOString(),
        version: existingItem?.version ?? 1,
        changeReason: `Updated subscription plan "${plan.name}" (${serviceId}) via Pricing Offers Management Portal`,
        createdBy: currentUser.email || 'admin@curriculumserver.ng',
        metadata: {
          ...(existingItem?.metadata || {}),
          planId: ((existingItem?.metadata as Record<string, unknown> | undefined)?.planId as string | undefined) || plan.id,
          tierKey: plan.tierKey,
          tagline: plan.tagline,
          badgeText: plan.badgeText,
          isPopular: plan.isPopular,
          isFeatured: plan.isFeatured,
          isCustomQuote: plan.tierKey === 'enterprise' && plan.monthlyPriceNGN <= 0 && plan.yearlyPriceNGN <= 0,
          studentCapacity: plan.studentCapacity,
          facultyLimit: plan.facultyLimit,
          storageLimitMb: plan.storageLimitMb,
          trialDays: plan.trialDays,
          gracePeriodDays: plan.gracePeriodDays,
          leaseToOwnDurationMonths: leaseMonths,
          includedSuites: plan.includedBundles,
          features: plan.includedFeatures,
          setupFeeNGN: plan.setupFeeNGN,
          colorScheme: plan.colorScheme,
          iconName: plan.iconName
        }
      };
      await commercialBillingClient.upsertPriceBookItem(
        item,
        `Updated subscription plan "${plan.name}" (${serviceId}) via Pricing Offers Management Portal`
      );
      await refreshPriceBookBundle();
      setEditingPlan(null);
      setIsCreatingPlan(false);
      showToast(`Saved "${plan.name}" to the Authoritative Price Book draft (approve & publish to update homepage).`);
    } catch (err: unknown) {
      setBundleError((err instanceof Error ? err.message : String(err)) || 'Failed to save subscription plan to Authoritative Price Book.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleDeletePlan = async (id: string, name: string) => {
    setIsMutating(true);
    setBundleError(null);
    try {
      await commercialBillingClient.archivePriceBookItem(
        id,
        `Archived subscription plan "${name}" via Pricing Offers Management Portal`
      );
      await refreshPriceBookBundle();
      setDeleteTarget(null);
      showToast(`Archived plan "${name}" in Authoritative Price Book draft.`);
    } catch (err: unknown) {
      setBundleError((err instanceof Error ? err.message : String(err)) || 'Failed to archive subscription plan.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleTogglePlanActive = async (id: string) => {
    const existingItem = workingBook?.items.find(i => i.serviceId === id);
    if (!existingItem) return;
    setIsMutating(true);
    setBundleError(null);
    try {
      const nextActive = !existingItem.isActive;
      await commercialBillingClient.upsertPriceBookItem(
        { ...existingItem, isActive: nextActive },
        `Toggled plan "${existingItem.displayName}" visibility to ${nextActive ? 'ACTIVE' : 'PAUSED'}`
      );
      await refreshPriceBookBundle();
      showToast(`${existingItem.displayName} marked ${nextActive ? 'active' : 'paused'} in working draft.`);
    } catch (err: unknown) {
      setBundleError((err instanceof Error ? err.message : String(err)) || 'Failed to toggle plan status.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleSaveAddon = async (addon: OptionalFeatureDefinition) => {
    setIsMutating(true);
    setBundleError(null);
    try {
      const serviceId = String(addon.key).toUpperCase().startsWith('OPT_')
        ? String(addon.key)
        : `OPT_${String(addon.key).toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`;
      const existingItem = workingBook?.items.find(
        i => i.serviceId === String(addon.key) || i.serviceId === serviceId
      );
      const item: PriceBookItem = {
        ...(existingItem || {}),
        id: existingItem?.id || `item_${serviceId.toLowerCase()}`,
        serviceId: existingItem?.serviceId || serviceId,
        itemCategory: 'optional_feature',
        displayName: addon.name,
        description: addon.shortDesc,
        currency: 'NGN',
        billingModel: existingItem?.billingModel || 'subscription',
        billingUnit: 'per school / academic year',
        billingFrequency: 'three_terms',
        amountNgn: addon.yearlyPrice,
        monthlyPriceNgn: addon.monthlyPrice,
        threeTermPriceNgn: addon.yearlyPrice,
        estimatedProviderCostNgn: existingItem?.estimatedProviderCostNgn ?? Math.round(addon.yearlyPrice * 0.25),
        includedAllowance: existingItem?.includedAllowance ?? 0,
        overagePolicy: existingItem?.overagePolicy || 'not_applicable',
        dependencies: existingItem?.dependencies || [],
        productionReadiness: existingItem?.productionReadiness || 'production_ready',
        priceSource: 'Admin Offers Portal — Authoritative Price Book',
        taxClassification: 'taxable_standard',
        annualDiscountEligible: true,
        isActive: addon.isActive ?? true,
        approvalStatus: 'DRAFT — PENDING FINANCE SIGN-OFF',
        effectiveFrom: existingItem?.effectiveFrom || new Date().toISOString(),
        version: existingItem?.version ?? 1,
        changeReason: `Saved optional feature add-on "${addon.name}" to Authoritative Price Book`,
        createdBy: currentUser.email || 'admin@curriculumserver.ng',
        metadata: {
          ...(existingItem?.metadata || {}),
          category: addon.category,
          requiredTier: addon.requiredTier,
          isCoreDefault: addon.isCoreDefault,
          iconName: addon.iconName
        }
      };
      await commercialBillingClient.upsertPriceBookItem(
        item,
        `Saved optional feature add-on "${addon.name}" to Authoritative Price Book`
      );
      await refreshPriceBookBundle();
      setEditingAddon(null);
      setIsCreatingAddon(false);
      showToast(`Saved add-on "${addon.name}" to Authoritative Price Book draft.`);
    } catch (err: unknown) {
      setBundleError((err instanceof Error ? err.message : String(err)) || 'Failed to save add-on module.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleDeleteAddon = async (key: string, name: string) => {
    setIsMutating(true);
    setBundleError(null);
    try {
      await commercialBillingClient.archivePriceBookItem(
        key,
        `Archived add-on module "${name}" via Pricing Offers Management Portal`
      );
      await refreshPriceBookBundle();
      setDeleteTarget(null);
      showToast(`Archived add-on "${name}" in Authoritative Price Book draft.`);
    } catch (err: unknown) {
      setBundleError((err instanceof Error ? err.message : String(err)) || 'Failed to archive add-on module.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleSaveBundle = async (bundle: CurriculumFlowBundle) => {
    setIsMutating(true);
    setBundleError(null);
    try {
      const existingItem = workingBook?.items.find(
        i =>
          i.itemCategory === 'application_suite' &&
          ((i.metadata as Record<string, unknown> | undefined)?.suiteKey === bundle.key ||
            i.serviceId.toLowerCase().includes(bundle.key.toLowerCase()))
      );
      const serviceId = existingItem?.serviceId || `SUITE_${bundle.key.toUpperCase()}`;
      const annualDiscount = workingBook?.annualDiscountPercent || 10;
      const derivedThreeTerm = Math.round(bundle.yearlyPriceNGN / Math.max(0.5, 1 - annualDiscount / 100));
      const item: PriceBookItem = {
        ...(existingItem || {}),
        id: existingItem?.id || `item_${serviceId.toLowerCase()}`,
        serviceId,
        itemCategory: 'application_suite',
        displayName: bundle.name,
        description: bundle.description,
        currency: 'NGN',
        billingModel: existingItem?.billingModel || 'subscription',
        billingUnit: 'per school / academic year',
        billingFrequency: 'three_terms',
        amountNgn: derivedThreeTerm,
        monthlyPriceNgn: bundle.monthlyPriceNGN,
        threeTermPriceNgn: derivedThreeTerm,
        firstSuiteMinNgn: derivedThreeTerm,
        estimatedProviderCostNgn: existingItem?.estimatedProviderCostNgn ?? Math.round(derivedThreeTerm * 0.25),
        includedAllowance: existingItem?.includedAllowance ?? 0,
        overagePolicy: existingItem?.overagePolicy || 'not_applicable',
        dependencies: existingItem?.dependencies || [],
        productionReadiness: existingItem?.productionReadiness || 'production_ready',
        priceSource: 'Admin Offers Portal — Authoritative Price Book',
        taxClassification: 'taxable_standard',
        annualDiscountEligible: true,
        isActive: true,
        approvalStatus: 'DRAFT — PENDING FINANCE SIGN-OFF',
        effectiveFrom: existingItem?.effectiveFrom || new Date().toISOString(),
        version: existingItem?.version ?? 1,
        changeReason: `Updated application suite "${bundle.name}" pricing via Pricing Offers Management Portal`,
        createdBy: currentUser.email || 'admin@curriculumserver.ng',
        metadata: {
          ...(existingItem?.metadata || {}),
          suiteKey: bundle.key
        }
      };
      await commercialBillingClient.upsertPriceBookItem(
        item,
        `Updated application suite "${bundle.name}" pricing via Pricing Offers Management Portal`
      );
      await refreshPriceBookBundle();
      setEditingBundle(null);
      showToast(`Saved application suite "${bundle.name}" to Authoritative Price Book draft.`);
    } catch (err: unknown) {
      setBundleError((err instanceof Error ? err.message : String(err)) || 'Failed to save application suite pricing.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleSaveTld = async (tld: TldPricingPlan) => {
    setIsMutating(true);
    setBundleError(null);
    try {
      const normalizedCode = `DOM_${tld.tld.replace(/^\./, '').replace(/[^a-z0-9]/gi, '_').toUpperCase()}`;
      const existingItem = workingBook?.items.find(
        i => i.serviceId === tld.id || i.serviceId === normalizedCode
      );
      const item: PriceBookItem = {
        ...(existingItem || {}),
        id: existingItem?.id || `item_${normalizedCode.toLowerCase()}`,
        serviceId: existingItem?.serviceId || normalizedCode,
        itemCategory: 'domain_service',
        displayName: `${tld.tld} Domain Registration & Renewal`,
        description: tld.description || `${tld.tld} institutional domain extension`,
        currency: 'NGN',
        billingModel: existingItem?.billingModel || 'annual_renewal',
        billingUnit: 'per domain / year',
        billingFrequency: 'annual',
        amountNgn: tld.priceNGN,
        estimatedProviderCostNgn: tld.wholesaleCostNGN || Math.round(tld.priceNGN * 0.6),
        includedAllowance: existingItem?.includedAllowance ?? 0,
        overagePolicy: existingItem?.overagePolicy || 'not_applicable',
        dependencies: existingItem?.dependencies || [],
        productionReadiness: existingItem?.productionReadiness || 'production_ready',
        priceSource: 'Admin Offers Portal — Authoritative Price Book',
        taxClassification: 'taxable_standard',
        annualDiscountEligible: false,
        isActive: true,
        approvalStatus: 'DRAFT — PENDING FINANCE SIGN-OFF',
        effectiveFrom: existingItem?.effectiveFrom || new Date().toISOString(),
        version: existingItem?.version ?? 1,
        changeReason: `Saved domain tariff for "${tld.tld}" in Authoritative Price Book`,
        createdBy: currentUser.email || 'admin@curriculumserver.ng',
        metadata: {
          ...(existingItem?.metadata || {}),
          tld: tld.tld,
          category: tld.category,
          renewPriceNGN: tld.renewPriceNGN,
          popular: tld.popular,
          requiresVerification: tld.requiresVerification,
          accreditationBody: tld.accreditationBody
        }
      };
      await commercialBillingClient.upsertPriceBookItem(
        item,
        `Saved domain tariff for "${tld.tld}" in Authoritative Price Book`
      );
      await refreshPriceBookBundle();
      setEditingTld(null);
      setIsCreatingTld(false);
      showToast(`Saved domain extension "${tld.tld}" to Authoritative Price Book draft.`);
    } catch (err: unknown) {
      setBundleError((err instanceof Error ? err.message : String(err)) || 'Failed to save domain TLD tariff.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleDeleteTld = async (tldIdOrName: string) => {
    setIsMutating(true);
    setBundleError(null);
    try {
      const match = workingBook?.items.find(
        i =>
          i.itemCategory === 'domain_service' &&
          (i.serviceId === tldIdOrName || (i.metadata as Record<string, unknown> | undefined)?.tld === tldIdOrName || i.displayName.includes(tldIdOrName))
      );
      if (match) {
        await commercialBillingClient.archivePriceBookItem(
          match.serviceId,
          `Archived domain extension "${tldIdOrName}" via Pricing Offers Management Portal`
        );
        await refreshPriceBookBundle();
      }
      setDeleteTarget(null);
      showToast(`Archived domain extension "${tldIdOrName}" in Authoritative Price Book draft.`);
    } catch (err: unknown) {
      setBundleError((err instanceof Error ? err.message : String(err)) || 'Failed to archive domain extension.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleSavePromo = async (promo: PromoDiscountOffer) => {
    setIsMutating(true);
    setBundleError(null);
    try {
      const payload: CommercialPromoOffer = {
        id: promo.id,
        code: promo.code.trim().toUpperCase(),
        title: promo.title,
        description: promo.description || promo.title,
        discountType: promo.discountType,
        discountValue: promo.discountValue,
        applicableCategories: ['subscription_plan', 'application_suite', 'optional_feature'],
        allowOnContinuousServices: false,
        minOrderNgn: promo.minOrderValueNGN || 0,
        usageLimit: promo.usageLimit,
        usedCount: promo.usedCount || 0,
        effectiveFrom: (promo.startDate || new Date().toISOString()).slice(0, 10),
        effectiveTo: (promo.expiryDate || '2027-12-31').slice(0, 10),
        isActive: promo.isActive
      };
      await commercialBillingClient.upsertPromoOffer(
        payload,
        `Saved promotional campaign "${payload.code}" via Pricing Offers Management Portal`
      );
      await refreshPriceBookBundle();
      setEditingPromo(null);
      setIsCreatingPromo(false);
      showToast(`Saved promotional offer "${payload.code}" to Authoritative Price Book draft.`);
    } catch (err: unknown) {
      setBundleError((err instanceof Error ? err.message : String(err)) || 'Failed to save promotional campaign.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleDeletePromo = async (id: string, code: string) => {
    setIsMutating(true);
    setBundleError(null);
    try {
      await commercialBillingClient.deletePromoOffer(
        id,
        `Removed promotional campaign "${code}" via Pricing Offers Management Portal`
      );
      await refreshPriceBookBundle();
      setDeleteTarget(null);
      showToast(`Removed promo campaign "${code}" from Authoritative Price Book draft.`);
    } catch (err: unknown) {
      setBundleError((err instanceof Error ? err.message : String(err)) || 'Failed to remove promotional campaign.');
    } finally {
      setIsMutating(false);
    }
  };

  // -------------------------------------------------------------
  // CATALOG EXPORT
  // -------------------------------------------------------------
  const handleExportCatalogJson = () => {
    const catalogData = {
      exportedAt: new Date().toISOString(),
      exportedBy: currentUser.name,
      sourceOfTruth: 'AuthoritativePriceBook',
      workingVersionCode: workingBook?.versionCode || null,
      publishedVersionCode: priceBookBundle?.publishedPriceBook?.versionCode || null,
      subscriptionPlans,
      flowBundles,
      optionalFeatures,
      tldPlans,
      promoOffers
    };
    const blob = new Blob([JSON.stringify(catalogData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `curriculum_server_authoritative_pricing_${workingBook?.versionCode || 'export'}.json`;
    a.click();
    showToast('Authoritative pricing catalog exported successfully');
  };

  return (
    <div id="pricing-management-portal" className="min-h-screen bg-slate-950 text-slate-100 pb-24">
      
      {/* Toast Alert */}
      {toastMessage && (
        <div className="fixed bottom-6 right-6 z-50 flex items-center gap-3 px-5 py-3.5 rounded-2xl bg-emerald-600 text-white shadow-2xl border border-emerald-400/40 animate-in fade-in slide-in-from-bottom-4 duration-200">
          <CheckCircle2 className="w-5 h-5 shrink-0" />
          <span className="text-sm font-semibold">{toastMessage}</span>
          <button onClick={() => setToastMessage(null)} className="p-1 hover:bg-emerald-700/60 rounded-lg">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Header Banner */}
      <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 border-b border-indigo-900/40 px-4 sm:px-6 lg:px-8 py-8">
        <div className="max-w-7xl mx-auto flex flex-col md:flex-row md:items-center justify-between gap-6">
          
          <div className="space-y-2">
            <div className="flex items-center gap-2.5">
              <span className="px-3 py-1 rounded-full bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 text-xs font-mono font-bold uppercase tracking-wider flex items-center gap-1.5">
                <BadgePercent className="w-3.5 h-3.5 text-indigo-400" />
                SUPER ADMIN PRICING GOVERNANCE
              </span>
              <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[11px] font-mono">
                Live Shard Sync
              </span>
            </div>
            
            <h1 className="text-2xl sm:text-3xl font-black text-white font-display tracking-tight flex items-center gap-3">
              <span>Product Offers & Pricing Management</span>
            </h1>
            
            <p className="text-slate-300 text-xs sm:text-sm max-w-3xl leading-relaxed">
              Manage the central NGN commercial price book across One-Time Software Purchase, Lease-to-Own, 3-schedule Subscriptions, 5 independently selectable application suites, optional modules, continuously billable services, and Nigerian VAT/WHT rules.
            </p>
          </div>

          {/* Quick Action CTAs & Currency Toggle */}
          <div className="flex flex-wrap items-center gap-3">
            
            {/* Currency switcher */}
            <div className="flex items-center bg-slate-900/90 border border-slate-800 rounded-xl p-1 shadow-inner">
              <button
                onClick={() => setCurrencyView('NGN')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${currencyView === 'NGN' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-white'}`}
              >
                ₦ NGN
              </button>
              <button
                onClick={() => setCurrencyView('USD')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${currencyView === 'USD' ? 'bg-indigo-600 text-white shadow' : 'text-slate-400 hover:text-white'}`}
              >
                $ USD
              </button>
            </div>

            {/* Export catalog */}
            <button
              onClick={handleExportCatalogJson}
              className="px-3.5 py-2 rounded-xl bg-slate-800/80 hover:bg-slate-800 text-slate-200 border border-slate-700 hover:border-slate-600 text-xs font-semibold flex items-center gap-2 transition-all shadow-sm cursor-pointer"
              title="Export complete pricing and offers catalog to JSON"
            >
              <Download className="w-3.5 h-3.5 text-indigo-400" />
              <span>Export Catalog</span>
            </button>

            {/* Create Offer CTA based on active tab */}
            {activeTab === 'plans' && (
              <button
                onClick={() => {
                  setEditingPlan({
                    id: `plan_custom_${Date.now().toString(36)}`,
                    name: 'New Custom Tier',
                    tierKey: 'custom',
                    tagline: 'Customized institutional package',
                    description: 'Full institutional suite configured with bespoke student capacity and add-ons.',
                    monthlyPriceNGN: 200000,
                    yearlyPriceNGN: 2000000,
                    setupFeeNGN: 50000,
                    currency: 'NGN',
                    studentCapacity: 1500,
                    facultyLimit: 80,
                    storageLimitMb: 25000,
                    trialDays: 14,
                    gracePeriodDays: 14,
                    isPopular: false,
                    isFeatured: false,
                    isActive: true,
                    status: 'published',
                    includedBundles: ['administration', 'teaching', 'assessment'],
                    includedFeatures: ['ai_curriculum_advisor', 'parent_ward_security_hub'],
                    colorScheme: 'from-blue-700 to-indigo-900',
                    iconName: 'School',
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString()
                  });
                  setIsCreatingPlan(true);
                }}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-indigo-600/30 transition-all transform hover:-translate-y-0.5 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>Create Subscription Plan</span>
              </button>
            )}

            {activeTab === 'addons' && (
              <button
                onClick={() => {
                  setEditingAddon({
                    id: `addon_${Date.now().toString(36)}`,
                    key: `custom_addon_${Date.now().toString(36)}`,
                    name: 'New Add-On Module',
                    shortDesc: 'Custom modular feature designed for institutional operations.',
                    category: 'ai',
                    monthlyPrice: 30000,
                    yearlyPrice: 300000,
                    isCoreDefault: false,
                    requiredTier: 'Pro',
                    iconName: 'Sparkles',
                    isActive: true,
                    isCustom: true
                  });
                  setIsCreatingAddon(true);
                }}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-indigo-600/30 transition-all transform hover:-translate-y-0.5 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>Create Feature Add-On</span>
              </button>
            )}

            {activeTab === 'domains' && (
              <button
                onClick={() => {
                  setEditingTld({
                    id: `tld_${Date.now().toString(36)}`,
                    tld: '.ng',
                    category: 'Sovereign ccTLD',
                    priceNGN: 15000,
                    renewPriceNGN: 15000,
                    wholesaleCostNGN: 10000,
                    marginPercent: 33,
                    popular: false,
                    requiresVerification: false,
                    accreditationBody: 'NiRA Accredited Registry',
                    description: 'Custom top level domain extension.',
                    isActive: true,
                    isCustom: true
                  });
                  setIsCreatingTld(true);
                }}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-indigo-600/30 transition-all transform hover:-translate-y-0.5 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>Add TLD Extension</span>
              </button>
            )}

            {activeTab === 'promos' && (
              <button
                onClick={() => {
                  setEditingPromo({
                    id: `promo_${Date.now().toString(36)}`,
                    code: 'DISCOUNT2026',
                    title: 'New Promotional Campaign',
                    description: 'Special seasonal discount on subscriptions.',
                    discountType: 'percentage',
                    discountValue: 15,
                    applicableCategory: 'subscription_plans',
                    startDate: new Date().toISOString(),
                    expiryDate: new Date(Date.now() + 60 * 24 * 3600 * 1000).toISOString(),
                    usageLimit: 100,
                    usedCount: 0,
                    isActive: true,
                    createdAt: new Date().toISOString()
                  });
                  setIsCreatingPromo(true);
                }}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-indigo-600/30 transition-all transform hover:-translate-y-0.5 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>Create Promo Code</span>
              </button>
            )}
          </div>
        </div>

        {/* Real-Time Revenue Metrics Banner */}
        <div className="max-w-7xl mx-auto mt-8 grid grid-cols-2 sm:grid-cols-4 gap-4">
          <div className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800 shadow-sm flex flex-col justify-between">
            <div className="text-xs text-slate-400 font-medium flex items-center justify-between">
              <span>Projected ARR</span>
              <TrendingUp className="w-4 h-4 text-emerald-400" />
            </div>
            <div className="text-xl sm:text-2xl font-black text-white font-mono mt-2">
              {formatPrice(revenueSimulation.projectedARR_NGN)}
            </div>
            <div className="text-[11px] text-emerald-400 font-mono mt-1">Across {revenueSimulation.activeTenantsCount} active schools</div>
          </div>

          <div className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800 shadow-sm flex flex-col justify-between">
            <div className="text-xs text-slate-400 font-medium flex items-center justify-between">
              <span>Projected MRR</span>
              <DollarSign className="w-4 h-4 text-indigo-400" />
            </div>
            <div className="text-xl sm:text-2xl font-black text-white font-mono mt-2">
              {formatPrice(revenueSimulation.projectedMRR_NGN)}
            </div>
            <div className="text-[11px] text-indigo-300 font-mono mt-1">Monthly Recurring Base</div>
          </div>

          <div className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800 shadow-sm flex flex-col justify-between">
            <div className="text-xs text-slate-400 font-medium flex items-center justify-between">
              <span>Published Plans</span>
              <Layers className="w-4 h-4 text-purple-400" />
            </div>
            <div className="text-xl sm:text-2xl font-black text-white font-mono mt-2">
              {subscriptionPlans.filter(p => p.isActive).length} Tiers
            </div>
            <div className="text-[11px] text-slate-400 font-mono mt-1">{optionalFeatures.length} Add-on Modules</div>
          </div>

          <div className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800 shadow-sm flex flex-col justify-between">
            <div className="text-xs text-slate-400 font-medium flex items-center justify-between">
              <span>Active Coupons</span>
              <Tag className="w-4 h-4 text-amber-400" />
            </div>
            <div className="text-xl sm:text-2xl font-black text-white font-mono mt-2">
              {promoOffers.filter(p => p.isActive).length} Active
            </div>
            <div className="text-[11px] text-amber-400/90 font-mono mt-1">{promoOffers.reduce((acc, p) => acc + p.usedCount, 0)} Redemptions</div>
          </div>
        </div>
      </div>

      {/* Main Content Area */}
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 mt-8 space-y-6">
        
        {/* Synchronized Authoritative Source-of-Truth Status Bar */}
        <div className="p-4 rounded-2xl bg-slate-900/90 border border-indigo-500/30 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <span className="px-2.5 py-1 rounded-lg bg-indigo-500/20 border border-indigo-500/40 text-indigo-200 font-mono font-bold">
              SINGLE SOURCE OF TRUTH: AUTHORITATIVE PRICE BOOK
            </span>
            <span className="text-slate-300">
              Working Version:{' '}
              <strong className="font-mono text-white">
                {workingBook?.versionCode || (isLoadingBundle ? 'Loading...' : 'Unavailable')}
              </strong>{' '}
              {workingBook && (
                <span className="text-amber-300 font-mono uppercase">({workingBook.status.replace('_', ' ')})</span>
              )}
            </span>
            <span className="text-slate-600">·</span>
            <span className="text-slate-300">
              Live Public Homepage:{' '}
              <strong className={priceBookBundle?.publishedPriceBook ? 'font-mono text-emerald-400' : 'text-amber-300'}>
                {priceBookBundle?.publishedPriceBook
                  ? priceBookBundle.publishedPriceBook.versionCode
                  : 'Not Published (Quotation Only)'}
              </strong>
            </span>
          </div>
          <div className="flex items-center gap-2">
            {activeTab !== 'price_book' && (
              <button
                type="button"
                onClick={() => setActiveTab('price_book')}
                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold cursor-pointer"
              >
                Open Approval &amp; Publish Controls
              </button>
            )}
            <button
              type="button"
              disabled={isLoadingBundle || isMutating}
              onClick={() => void refreshPriceBookBundle()}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700 disabled:opacity-50 cursor-pointer"
            >
              Sync Backend
            </button>
          </div>
        </div>

        {bundleError && (
          <div className="p-4 rounded-2xl bg-rose-950/60 border border-rose-500/40 text-xs text-rose-200 flex items-center justify-between gap-4">
            <span>{bundleError}</span>
            <button
              type="button"
              onClick={() => setBundleError(null)}
              className="text-rose-300 hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Navigation Tabs Bar */}
        <div className="flex items-center justify-between border-b border-slate-800 pb-4 overflow-x-auto gap-4">
          <div className="flex items-center gap-2">
            {[
              { id: 'price_book', label: 'Authoritative Price Book & Lifecycle', count: workingBook?.items.filter(i => i.isActive).length ?? 0, icon: Sliders },
              { id: 'plans', label: 'Public Subscription Plans', count: subscriptionPlans.length, icon: Layers },
              { id: 'bundles', label: '5 Application Suites', count: flowBundles.length, icon: Building2 },
              { id: 'addons', label: 'Add-On Feature Modules', count: optionalFeatures.length, icon: Zap },
              { id: 'domains', label: 'Domain & TLD Rates', count: tldPlans.length, icon: Globe },
              { id: 'promos', label: 'Promotions & Coupons', count: promoOffers.length, icon: Tag },
              { id: 'audit_simulator', label: 'Audit Ledger & Simulator', count: auditLogs.length, icon: BarChart3 },
              { id: 'psp_sandbox', label: 'PSP Payment & Invoicing Sandbox', count: sandboxTestTransactions.length, icon: ShieldCheck }
            ].map(tab => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => {
                    setActiveTab(tab.id as PricingManagementTab);
                    setSearchQuery('');
                  }}
                  className={`px-4 py-2.5 rounded-xl text-xs font-bold flex items-center gap-2 whitespace-nowrap transition-all cursor-pointer ${
                    isActive
                      ? 'bg-indigo-600 text-white shadow-lg shadow-indigo-600/30'
                      : 'bg-slate-900/60 text-slate-400 hover:text-slate-200 hover:bg-slate-800 border border-slate-800/80'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  <span>{tab.label}</span>
                  <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${isActive ? 'bg-indigo-900/80 text-white' : 'bg-slate-800 text-slate-400'}`}>
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Search Filter input */}
          <div className="relative min-w-[220px]">
            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search offer, key, code..."
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-4 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
            />
          </div>
        </div>

        {/* TAB 0: AUTHORITATIVE CENTRAL COMMERCIAL PRICE BOOK (SYNCHRONIZED SHARED STATE) */}
        {activeTab === 'price_book' && (
          <AuthoritativePriceBookConsole
            adminEmail={currentUser.email}
            externalBundle={priceBookBundle}
            onBundleRefresh={refreshPriceBookBundle}
          />
        )}

        {/* TAB 1: SUBSCRIPTION PLANS & TIERS */}
        {activeTab === 'plans' && (
          <div className="space-y-6 animate-in fade-in duration-150">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold text-white">SaaS Subscription Packages</h3>
                <p className="text-xs text-slate-400">Institutional base pricing, quotas, storage caps, and lease-to-own terms.</p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {subscriptionPlans
                .filter(plan => plan.name.toLowerCase().includes(searchQuery.toLowerCase()) || plan.tagline.toLowerCase().includes(searchQuery.toLowerCase()))
                .map(plan => (
                  <div 
                    key={plan.id}
                    className={`relative p-6 rounded-3xl bg-[#0f172a] border flex flex-col justify-between space-y-6 transition-all ${
                      plan.isPopular 
                        ? 'border-indigo-500/80 shadow-2xl shadow-indigo-950/60' 
                        : 'border-slate-800/90 hover:border-slate-700'
                    }`}
                  >
                    {plan.badgeText && (
                      <div className="absolute -top-3 left-6 px-3 py-1 rounded-full bg-gradient-to-r from-indigo-500 to-purple-500 text-white text-[10px] font-black uppercase tracking-wider shadow-md">
                        {plan.badgeText}
                      </div>
                    )}

                    <div className="space-y-4">
                      <div className="flex items-center justify-between pt-1">
                        <div>
                          <div className="text-[11px] font-bold uppercase tracking-wider text-indigo-400 font-mono">
                            {plan.tierKey.toUpperCase()}
                          </div>
                          <h4 className="text-xl font-bold text-white mt-0.5">{plan.name}</h4>
                        </div>

                        {/* Status badge */}
                        <button
                          onClick={() => handleTogglePlanActive(plan.id)}
                          className={`px-2.5 py-1 rounded-full text-[10px] font-bold font-mono transition-colors ${
                            plan.isActive 
                              ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30' 
                              : 'bg-rose-500/20 text-rose-300 border border-rose-500/30'
                          }`}
                          title="Click to toggle catalog visibility"
                        >
                          {plan.isActive ? 'Active' : 'Paused'}
                        </button>
                      </div>

                      <p className="text-xs text-slate-300 line-clamp-2">{plan.tagline}</p>

                      {/* Pricing block */}
                      <div className="p-4 rounded-2xl bg-slate-900/90 border border-slate-800 space-y-2">
                        <div className="flex items-baseline justify-between">
                          <span className="text-xs text-slate-400 font-medium">Monthly:</span>
                          <span className="text-lg font-black text-white font-mono">{formatPrice(plan.monthlyPriceNGN)}<span className="text-xs font-normal text-slate-400 font-sans">/mo</span></span>
                        </div>
                        <div className="flex items-baseline justify-between pt-1 border-t border-slate-800/80">
                          <span className="text-xs text-slate-400 font-medium">Yearly (Upfront):</span>
                          <span className="text-lg font-black text-emerald-400 font-mono">{formatPrice(plan.yearlyPriceNGN)}<span className="text-xs font-normal text-slate-400 font-sans">/yr</span></span>
                        </div>
                        {plan.leaseToOwnMonthlyNGN && (
                          <div className="flex items-baseline justify-between pt-1 border-t border-slate-800/80 text-[11px]">
                            <span className="text-purple-300 font-medium">Lease-to-Own:</span>
                            <span className="font-bold text-purple-200 font-mono">{formatPrice(plan.leaseToOwnMonthlyNGN)}/mo (24 Mo)</span>
                          </div>
                        )}
                      </div>

                      {/* Capacity specifications */}
                      <div className="grid grid-cols-3 gap-2 text-center text-xs">
                        <div className="p-2 rounded-xl bg-slate-900/60 border border-slate-800">
                          <div className="text-[10px] text-slate-400">Students</div>
                          <div className="font-bold text-white font-mono mt-0.5">{plan.studentCapacity.toLocaleString()}</div>
                        </div>
                        <div className="p-2 rounded-xl bg-slate-900/60 border border-slate-800">
                          <div className="text-[10px] text-slate-400">Staff Limit</div>
                          <div className="font-bold text-white font-mono mt-0.5">{plan.facultyLimit}</div>
                        </div>
                        <div className="p-2 rounded-xl bg-slate-900/60 border border-slate-800">
                          <div className="text-[10px] text-slate-400">Storage</div>
                          <div className="font-bold text-white font-mono mt-0.5">{(plan.storageLimitMb / 1000).toFixed(0)} GB</div>
                        </div>
                      </div>

                      {/* Bundles included */}
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-bold text-slate-400 uppercase tracking-wider font-mono">
                          Included Bundles ({plan.includedBundles.length}):
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {plan.includedBundles.map(bKey => (
                            <span key={bKey} className="px-2 py-0.5 rounded-lg bg-indigo-950/60 text-indigo-300 border border-indigo-800/60 text-[10px] font-medium">
                              {bKey.replace('_', ' ')}
                            </span>
                          ))}
                        </div>
                      </div>
                    </div>

                    {/* Action buttons */}
                    <div className="flex items-center gap-2 pt-4 border-t border-slate-800/80">
                      <button
                        onClick={() => {
                          setEditingPlan(plan);
                          setIsCreatingPlan(false);
                        }}
                        className="flex-1 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <Edit3 className="w-3.5 h-3.5 text-indigo-400" />
                        <span>Edit Pricing</span>
                      </button>

                      <button
                        onClick={() => setDeleteTarget({ type: 'plan', id: plan.id, name: plan.name })}
                        className="p-2.5 rounded-xl bg-slate-900 hover:bg-rose-950/60 text-slate-400 hover:text-rose-400 border border-slate-800 hover:border-rose-800 transition-colors cursor-pointer"
                        title="Delete plan"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
            </div>
          </div>
        )}

        {/* TAB 2: MODULAR 4+1 BUNDLES */}
        {activeTab === 'bundles' && (
          <div className="space-y-6 animate-in fade-in duration-150">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold text-white">4+1 Modular CurriculumFlow Bundles</h3>
                <p className="text-xs text-slate-400">Configure standalone suite pricing for modular multi-tenant school licensing.</p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {flowBundles
                .filter(b => b.name.toLowerCase().includes(searchQuery.toLowerCase()) || b.description.toLowerCase().includes(searchQuery.toLowerCase()))
                .map(bundle => (
                  <div 
                    key={bundle.key}
                    className="p-6 rounded-3xl bg-[#0f172a] border border-slate-800 flex flex-col justify-between space-y-6 hover:border-slate-700 transition-all"
                  >
                    <div className="space-y-4">
                      <div className="flex items-start justify-between gap-4">
                        <div className="flex items-center gap-3">
                          <div className="w-10 h-10 rounded-xl bg-indigo-600/20 border border-indigo-500/30 flex items-center justify-center text-indigo-400 font-bold">
                            <Building2 className="w-5 h-5" />
                          </div>
                          <div>
                            <h4 className="text-lg font-bold text-white">{bundle.name}</h4>
                            <div className="text-xs text-indigo-400 font-mono font-medium">{bundle.tagline}</div>
                          </div>
                        </div>

                        <span className="px-2.5 py-0.5 rounded-full bg-slate-800 text-slate-300 text-[11px] font-mono border border-slate-700">
                          {bundle.features.length} Features
                        </span>
                      </div>

                      <p className="text-xs text-slate-300 leading-relaxed">{bundle.description}</p>

                      {/* Pricing grid */}
                      <div className="p-4 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-between">
                        <div>
                          <div className="text-[10px] text-slate-400 uppercase font-mono">Monthly Rate</div>
                          <div className="text-lg font-black text-white font-mono mt-0.5">{formatPrice(bundle.monthlyPriceNGN)}<span className="text-xs font-normal text-slate-400">/mo</span></div>
                        </div>
                        <div className="text-right">
                          <div className="text-[10px] text-slate-400 uppercase font-mono">Annual Upfront</div>
                          <div className="text-lg font-black text-emerald-400 font-mono mt-0.5">{formatPrice(bundle.yearlyPriceNGN)}<span className="text-xs font-normal text-slate-400">/yr</span></div>
                        </div>
                      </div>

                      {/* Feature pills */}
                      <div className="space-y-2">
                        <div className="text-[11px] font-bold text-slate-400 uppercase font-mono">Suite Capabilities:</div>
                        <div className="grid grid-cols-2 gap-2">
                          {bundle.features.map(feat => (
                            <div key={feat.id} className="flex items-center gap-2 p-2 rounded-xl bg-slate-900/60 border border-slate-800/80 text-xs text-slate-200">
                              <CheckCircle2 className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                              <span className="truncate">{feat.name}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>

                    <button
                      onClick={() => setEditingBundle(bundle)}
                      className="w-full py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                    >
                      <Edit3 className="w-3.5 h-3.5 text-indigo-400" />
                      <span>Edit Bundle Pricing & Terms</span>
                    </button>
                  </div>
                ))}
            </div>
          </div>
        )}

        {/* TAB 3: ADD-ON FEATURE MODULES */}
        {activeTab === 'addons' && (
          <div className="space-y-6 animate-in fade-in duration-150">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h3 className="text-lg font-bold text-white">Modular Feature Add-Ons</h3>
                <p className="text-xs text-slate-400">Granular à la carte feature pricing, AI engine tokens, and biometric hardware integrations.</p>
              </div>

              {/* Category Filter */}
              <div className="flex items-center gap-1.5 overflow-x-auto">
                {['all', 'ai', 'security', 'fintech', 'infrastructure', 'communication'].map(cat => (
                  <button
                    key={cat}
                    onClick={() => setFilterCategory(cat)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold uppercase font-mono transition-colors ${
                      filterCategory === cat 
                        ? 'bg-indigo-600 text-white shadow' 
                        : 'bg-slate-900 text-slate-400 hover:text-white border border-slate-800'
                    }`}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {optionalFeatures
                .filter(addon => {
                  const matchSearch = addon.name.toLowerCase().includes(searchQuery.toLowerCase()) || addon.shortDesc.toLowerCase().includes(searchQuery.toLowerCase());
                  const matchCat = filterCategory === 'all' || addon.category === filterCategory;
                  return matchSearch && matchCat;
                })
                .map(addon => (
                  <div 
                    key={String(addon.key)}
                    className="p-5 rounded-3xl bg-[#0f172a] border border-slate-800 hover:border-slate-700 flex flex-col justify-between space-y-4 transition-all"
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-2.5">
                          <div className="w-8 h-8 rounded-lg bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400">
                            <Sparkles className="w-4 h-4" />
                          </div>
                          <div>
                            <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-indigo-400 bg-indigo-950/60 px-2 py-0.5 rounded border border-indigo-800/40">
                              {addon.category}
                            </span>
                            <h4 className="text-sm font-bold text-white mt-1 leading-snug">{addon.name}</h4>
                          </div>
                        </div>
                      </div>

                      <p className="text-xs text-slate-300 leading-relaxed line-clamp-3">{addon.shortDesc}</p>

                      {/* Pricing summary */}
                      <div className="p-3 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-between">
                        <div>
                          <div className="text-[10px] text-slate-400 font-mono">Monthly</div>
                          <div className="text-sm font-black text-white font-mono">{formatPrice(addon.monthlyPrice)}</div>
                        </div>
                        <div className="text-right">
                          <div className="text-[10px] text-slate-400 font-mono">Yearly</div>
                          <div className="text-sm font-black text-emerald-400 font-mono">{formatPrice(addon.yearlyPrice)}</div>
                        </div>
                      </div>

                      <div className="flex items-center justify-between text-[11px] text-slate-400 font-mono pt-1">
                        <span>Required Tier: <strong className="text-slate-200">{addon.requiredTier || 'Starter'}</strong></span>
                        {addon.isCoreDefault && <span className="text-amber-400 font-bold">Core Default</span>}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 pt-3 border-t border-slate-800/80">
                      <button
                        onClick={() => {
                          setEditingAddon(addon);
                          setIsCreatingAddon(false);
                        }}
                        className="flex-1 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <Edit3 className="w-3.5 h-3.5 text-indigo-400" />
                        <span>Edit Rate</span>
                      </button>

                      <button
                        onClick={() => setDeleteTarget({ type: 'addon', id: String(addon.key), name: addon.name })}
                        className="p-2 rounded-xl bg-slate-900 hover:bg-rose-950/60 text-slate-400 hover:text-rose-400 border border-slate-800 hover:border-rose-800 transition-colors cursor-pointer"
                        title="Delete Add-On"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
            </div>
          </div>
        )}

        {/* TAB 4: DOMAIN & TLD REGISTRY RATES */}
        {activeTab === 'domains' && (
          <div className="space-y-6 animate-in fade-in duration-150">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold text-white">NiRA & Sovereign TLD Registry Pricing</h3>
                <p className="text-xs text-slate-400">Manage registration tariffs, renewal fees, and wholesale registry margins for school domains.</p>
              </div>
            </div>

            <div className="overflow-hidden rounded-3xl border border-slate-800 bg-[#0f172a] shadow-xl">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-900 text-slate-400 font-mono uppercase text-[10px] border-b border-slate-800">
                    <tr>
                      <th className="py-3.5 px-4">Extension (TLD)</th>
                      <th className="py-3.5 px-4">Category</th>
                      <th className="py-3.5 px-4">Registration Fee (Annual)</th>
                      <th className="py-3.5 px-4">Renewal Fee</th>
                      <th className="py-3.5 px-4">Registry Body</th>
                      <th className="py-3.5 px-4">Verification</th>
                      <th className="py-3.5 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {tldPlans
                      .filter(t => t.tld.toLowerCase().includes(searchQuery.toLowerCase()) || t.category.toLowerCase().includes(searchQuery.toLowerCase()))
                      .map(tld => (
                        <tr key={tld.tld} className="hover:bg-slate-900/50 transition-colors">
                          <td className="py-3.5 px-4 font-mono font-bold text-white text-sm flex items-center gap-2">
                            <Globe className="w-4 h-4 text-indigo-400" />
                            <span>{tld.tld}</span>
                            {tld.popular && (
                              <span className="px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 text-[10px] font-sans font-bold">
                                Popular
                              </span>
                            )}
                          </td>
                          <td className="py-3.5 px-4 text-slate-300">{tld.category}</td>
                          <td className="py-3.5 px-4 font-mono font-black text-emerald-400 text-sm">
                            {formatPrice(tld.priceNGN)}
                          </td>
                          <td className="py-3.5 px-4 font-mono text-slate-300">
                            {formatPrice(tld.renewPriceNGN)}
                          </td>
                          <td className="py-3.5 px-4 text-slate-400 text-[11px]">{tld.accreditationBody || 'NiRA Registry'}</td>
                          <td className="py-3.5 px-4">
                            {tld.requiresVerification ? (
                              <span className="px-2 py-0.5 rounded-md bg-amber-500/20 text-amber-300 text-[10px] font-mono font-bold">
                                MoE Required
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-md bg-emerald-500/20 text-emerald-300 text-[10px] font-mono font-bold">
                                Instant
                              </span>
                            )}
                          </td>
                          <td className="py-3.5 px-4 text-right">
                            <div className="flex items-center justify-end gap-2">
                              <button
                                onClick={() => {
                                  setEditingTld(tld);
                                  setIsCreatingTld(false);
                                }}
                                className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-indigo-300 hover:text-white transition-colors cursor-pointer"
                                title="Edit TLD tariff"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => setDeleteTarget({ type: 'tld', id: tld.tld, name: tld.tld })}
                                className="p-2 rounded-xl bg-slate-900 hover:bg-rose-950/60 text-slate-400 hover:text-rose-400 border border-slate-800 hover:border-rose-800 transition-colors cursor-pointer"
                                title="Delete extension"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* TAB 5: PROMOTIONAL CAMPAIGNS & COUPONS */}
        {activeTab === 'promos' && (
          <div className="space-y-6 animate-in fade-in duration-150">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold text-white">Promotions, Coupons & Seasonal Grants</h3>
                <p className="text-xs text-slate-400">Launch discount voucher codes, state EdTech subsidies, and track redemption limits.</p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              {promoOffers
                .filter(p => p.code.toLowerCase().includes(searchQuery.toLowerCase()) || p.title.toLowerCase().includes(searchQuery.toLowerCase()))
                .map(promo => (
                  <div 
                    key={promo.id}
                    className="p-6 rounded-3xl bg-[#0f172a] border border-slate-800 hover:border-slate-700 flex flex-col justify-between space-y-4 shadow-sm"
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="px-3 py-1 rounded-xl bg-indigo-600/20 text-indigo-300 border border-indigo-500/40 text-xs font-mono font-black tracking-widest">
                          {promo.code}
                        </div>
                        <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold ${
                          promo.isActive ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
                        }`}>
                          {promo.isActive ? 'Active' : 'Expired'}
                        </span>
                      </div>

                      <h4 className="text-base font-bold text-white">{promo.title}</h4>
                      <p className="text-xs text-slate-300 leading-relaxed line-clamp-2">{promo.description}</p>

                      {/* Discount value pill */}
                      <div className="p-3 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-between">
                        <span className="text-xs text-slate-400">Discount:</span>
                        <span className="text-base font-black text-amber-400 font-mono">
                          {promo.discountType === 'percentage' ? `${promo.discountValue}% OFF` : `₦${promo.discountValue.toLocaleString()} REBATE`}
                        </span>
                      </div>

                      {/* Progress bar */}
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[11px] text-slate-400 font-mono">
                          <span>Usage: {promo.usedCount} / {promo.usageLimit}</span>
                          <span>{Math.round((promo.usedCount / promo.usageLimit) * 100)}%</span>
                        </div>
                        <div className="h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
                          <div 
                            className="h-full bg-indigo-500 rounded-full"
                            style={{ width: `${Math.min(100, (promo.usedCount / promo.usageLimit) * 100)}%` }}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 pt-3 border-t border-slate-800/80">
                      <button
                        onClick={() => {
                          setEditingPromo(promo);
                          setIsCreatingPromo(false);
                        }}
                        className="flex-1 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <Edit3 className="w-3.5 h-3.5 text-indigo-400" />
                        <span>Edit Promo</span>
                      </button>

                      <button
                        onClick={() => handleDeletePromo(promo.id, promo.code)}
                        className="p-2 rounded-xl bg-slate-900 hover:bg-rose-950/60 text-slate-400 hover:text-rose-400 border border-slate-800 hover:border-rose-800 transition-colors cursor-pointer"
                        title="Delete promo code"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
            </div>
          </div>
        )}

        {/* TAB 6: AUDIT LEDGER & SIMULATOR */}
        {activeTab === 'audit_simulator' && (
          <div className="space-y-6 animate-in fade-in duration-150">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold text-white">Immutable Price Adjustment Ledger</h3>
                <p className="text-xs text-slate-400">Cryptographically verifiable log of all price changes, tariff updates, and offer modifications.</p>
              </div>
            </div>

            <div className="space-y-3">
              {auditLogs.map(log => (
                <div key={log.id} className="p-4 rounded-2xl bg-[#0f172a] border border-slate-800/80 flex flex-col md:flex-row md:items-center justify-between gap-4">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 font-mono text-[10px] font-bold uppercase">
                        {log.action.replace('_', ' ')}
                      </span>
                      <span className="text-sm font-bold text-white">{log.targetName}</span>
                    </div>
                    <p className="text-xs text-emerald-400 font-mono">{log.newValueSummary}</p>
                    {log.notes && <p className="text-[11px] text-slate-400">{log.notes}</p>}
                  </div>

                  <div className="text-right text-xs text-slate-400 shrink-0">
                    <div className="font-medium text-slate-200">{log.adminName}</div>
                    <div className="text-[10px] font-mono text-slate-500">{new Date(log.timestamp).toLocaleString()}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TAB 7: PSP PAYMENT & INVOICING SANDBOX */}
        {activeTab === 'psp_sandbox' && (
          <div className="space-y-6 animate-in fade-in duration-150">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold text-white">PSP Payment, Invoicing & Record-Keeping Simulator</h3>
                <p className="text-xs text-slate-400">Test live payment processing, automated webhook confirmation, digital invoicing, and ledger recording across Paystack, Flutterwave, OPay, and Direct Bank Wire.</p>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              {/* Test Charge Generator */}
              <div className="lg:col-span-5 bg-[#0f172a] border border-slate-800 rounded-3xl p-6 space-y-4">
                <h4 className="text-sm font-bold text-white flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-emerald-400" />
                  <span>Simulate PSP Payment & Invoicing</span>
                </h4>

                <div className="space-y-3 text-xs">
                  <div>
                    <label className="block text-slate-400 font-medium mb-1">Select Payment Service Provider (PSP)</label>
                    <select
                      value={sandboxPsp}
                      onChange={e => setSandboxPsp(e.target.value as typeof sandboxPsp)}
                      className="w-full bg-slate-900 border border-slate-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-indigo-500 cursor-pointer"
                    >
                      <option value="Paystack">Paystack Automated Gateway (Split Code & Webhooks)</option>
                      <option value="Flutterwave">Flutterwave Enterprise Gateway (Tokenized & Charge)</option>
                      <option value="OPay">OPay Dynamic Virtual NUBAN & Push Checkout</option>
                      <option value="Direct Bank Wire">Direct Bank Wire (NiRA / Manual Reconciliation)</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-slate-400 font-medium mb-1">Select School Tenant</label>
                    <select
                      value={sandboxTenant}
                      onChange={e => setSandboxTenant(e.target.value)}
                      className="w-full bg-slate-900 border border-slate-800 rounded-xl px-3.5 py-2.5 text-white focus:outline-none focus:border-indigo-500 cursor-pointer"
                    >
                      <option value="King's College Lagos">King's College Lagos</option>
                      <option value="Corona Secondary School Agbara">Corona Secondary School Agbara</option>
                      <option value="Loyola Jesuit College Abuja">Loyola Jesuit College Abuja</option>
                      <option value="Federal Government College Kano">Federal Government College Kano</option>
                      <option value="Atlantic Hall School Poka">Atlantic Hall School Poka</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-slate-400 font-medium mb-1">Billing Amount (₦ NGN)</label>
                    <input
                      type="number"
                      value={sandboxAmount}
                      onChange={e => setSandboxAmount(e.target.value)}
                      className="w-full bg-slate-900 border border-slate-800 rounded-xl px-3.5 py-2.5 text-white font-mono focus:outline-none focus:border-indigo-500"
                    />
                  </div>

                  <button
                    onClick={() => {
                      setIsProcessingSandbox(true);
                      setTimeout(() => {
                        const newTx = {
                          id: `tx_test_${Date.now()}`,
                          invoiceNumber: `INV-CS-2026-${Math.floor(1000 + Math.random() * 9000)}`,
                          tenantName: sandboxTenant,
                          amount: Number(sandboxAmount),
                          psp: sandboxPsp,
                          reference: `${sandboxPsp.toUpperCase().slice(0,3)}_LIVE_${Math.floor(100000 + Math.random() * 900000)}`,
                          status: 'success',
                          responseCode: sandboxPsp === 'Paystack' ? '200_OK' : sandboxPsp === 'OPay' ? '00_APPROVED' : 'SUCCESS',
                          timestamp: 'Just now'
                        };
                        setSandboxTestTransactions([newTx, ...sandboxTestTransactions]);
                        setIsProcessingSandbox(false);
                        showToast(`Successfully processed ₦${Number(sandboxAmount).toLocaleString()} via ${sandboxPsp}! Invoice & record keeping confirmed.`);
                      }, 800);
                    }}
                    disabled={isProcessingSandbox}
                    className="w-full py-3 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold rounded-xl shadow-lg transition-all cursor-pointer flex items-center justify-center gap-2"
                  >
                    {isProcessingSandbox ? <span>Processing Gateway & Invoicing...</span> : <span>Execute Live PSP Charge & Record Invoice</span>}
                  </button>
                </div>
              </div>

              {/* Transaction & Invoicing Record Keeping Ledger */}
              <div className="lg:col-span-7 bg-[#0f172a] border border-slate-800 rounded-3xl p-6 space-y-4">
                <div className="flex items-center justify-between">
                  <h4 className="text-sm font-bold text-white flex items-center gap-2">
                    <BarChart3 className="w-4 h-4 text-indigo-400" />
                    <span>Real-Time PSP Transaction & Invoicing Ledger</span>
                  </h4>
                  <span className="px-2 py-0.5 rounded-full bg-emerald-950 text-emerald-300 border border-emerald-800 font-mono text-[10px] font-bold">
                    {sandboxTestTransactions.length} Settled
                  </span>
                </div>

                <div className="space-y-3 max-h-[420px] overflow-y-auto pr-1">
                  {sandboxTestTransactions.map((tx) => (
                    <div key={tx.id} className="p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-mono text-xs font-bold text-indigo-400">{tx.invoiceNumber}</span>
                        <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[10px] font-bold">
                          {tx.responseCode}
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-bold text-white">{tx.tenantName}</span>
                        <span className="font-mono text-emerald-400 font-bold">₦{Number(tx.amount).toLocaleString()}</span>
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-slate-400 pt-2 border-t border-slate-800/80 font-mono">
                        <span>Gateway: {tx.psp}</span>
                        <span>Ref: {tx.reference}</span>
                        <span>{tx.timestamp}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

      </div>

      {/* ------------------------------------------------------------- */}
      {/* MODAL 1: EDIT / CREATE SUBSCRIPTION PLAN                      */}
      {/* ------------------------------------------------------------- */}
      {editingPlan && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="w-full max-w-2xl bg-[#0f172a] border border-slate-800 rounded-3xl p-6 sm:p-8 space-y-6 shadow-2xl max-h-[90vh] overflow-y-auto">
            
            <div className="flex items-center justify-between border-b border-slate-800 pb-4">
              <div>
                <span className="text-xs font-mono font-bold text-indigo-400 uppercase">
                  {isCreatingPlan ? 'Create New Plan Offer' : 'Edit Plan Offer Parameters'}
                </span>
                <h3 className="text-xl font-bold text-white">{editingPlan.name}</h3>
              </div>
              <button 
                onClick={() => setEditingPlan(null)}
                className="p-2 rounded-xl bg-slate-900 text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Plan Name</label>
                <input
                  type="text"
                  value={editingPlan.name}
                  onChange={e => setEditingPlan({ ...editingPlan, name: e.target.value })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Tier Key</label>
                <select
                  value={editingPlan.tierKey}
                  onChange={e => setEditingPlan({ ...editingPlan, tierKey: e.target.value as typeof editingPlan.tierKey })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white"
                >
                  <option value="starter">Starter</option>
                  <option value="pro">Pro</option>
                  <option value="enterprise">Enterprise</option>
                  <option value="lease_to_own">Lease-to-Own</option>
                  <option value="custom">Custom</option>
                </select>
              </div>

              <div className="sm:col-span-2 space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Tagline / Subtitle</label>
                <input
                  type="text"
                  value={editingPlan.tagline}
                  onChange={e => setEditingPlan({ ...editingPlan, tagline: e.target.value })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Monthly Price (₦ NGN)</label>
                <input
                  type="number"
                  value={editingPlan.monthlyPriceNGN}
                  onChange={e => setEditingPlan({ ...editingPlan, monthlyPriceNGN: Number(e.target.value) })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Yearly Price (₦ NGN)</label>
                <input
                  type="number"
                  value={editingPlan.yearlyPriceNGN}
                  onChange={e => setEditingPlan({ ...editingPlan, yearlyPriceNGN: Number(e.target.value) })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Student Capacity</label>
                <input
                  type="number"
                  value={editingPlan.studentCapacity}
                  onChange={e => setEditingPlan({ ...editingPlan, studentCapacity: Number(e.target.value) })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Storage Limit (MB)</label>
                <input
                  type="number"
                  value={editingPlan.storageLimitMb}
                  onChange={e => setEditingPlan({ ...editingPlan, storageLimitMb: Number(e.target.value) })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Trial Days</label>
                <input
                  type="number"
                  value={editingPlan.trialDays}
                  onChange={e => setEditingPlan({ ...editingPlan, trialDays: Number(e.target.value) })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Badge Label</label>
                <input
                  type="text"
                  placeholder="e.g. Most Popular"
                  value={editingPlan.badgeText || ''}
                  onChange={e => setEditingPlan({ ...editingPlan, badgeText: e.target.value })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-slate-800 pt-4">
              <button
                onClick={() => setEditingPlan(null)}
                className="px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={() => handleSavePlan(editingPlan)}
                className="px-6 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-indigo-600/30 cursor-pointer"
              >
                <Save className="w-4 h-4" />
                <span>Save Plan Offer</span>
              </button>
            </div>

          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* MODAL 2: EDIT / CREATE ADD-ON FEATURE MODULE                  */}
      {/* ------------------------------------------------------------- */}
      {editingAddon && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="w-full max-w-lg bg-[#0f172a] border border-slate-800 rounded-3xl p-6 sm:p-8 space-y-6 shadow-2xl">
            
            <div className="flex items-center justify-between border-b border-slate-800 pb-4">
              <div>
                <span className="text-xs font-mono font-bold text-indigo-400 uppercase">
                  {isCreatingAddon ? 'Create Feature Add-On' : 'Edit Add-On Rate'}
                </span>
                <h3 className="text-xl font-bold text-white">{editingAddon.name}</h3>
              </div>
              <button 
                onClick={() => setEditingAddon(null)}
                className="p-2 rounded-xl bg-slate-900 text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Feature Name</label>
                <input
                  type="text"
                  value={editingAddon.name}
                  onChange={e => setEditingAddon({ ...editingAddon, name: e.target.value })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white"
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-300">Monthly Price (₦ NGN)</label>
                  <input
                    type="number"
                    value={editingAddon.monthlyPrice}
                    onChange={e => setEditingAddon({ ...editingAddon, monthlyPrice: Number(e.target.value) })}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-300">Yearly Price (₦ NGN)</label>
                  <input
                    type="number"
                    value={editingAddon.yearlyPrice}
                    onChange={e => setEditingAddon({ ...editingAddon, yearlyPrice: Number(e.target.value) })}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Short Description</label>
                <textarea
                  rows={3}
                  value={editingAddon.shortDesc}
                  onChange={e => setEditingAddon({ ...editingAddon, shortDesc: e.target.value })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-slate-800 pt-4">
              <button
                onClick={() => setEditingAddon(null)}
                className="px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={() => handleSaveAddon(editingAddon)}
                className="px-6 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-indigo-600/30 cursor-pointer"
              >
                <Save className="w-4 h-4" />
                <span>Save Add-On</span>
              </button>
            </div>

          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* MODAL 3: EDIT BUNDLE SUITE                                    */}
      {/* ------------------------------------------------------------- */}
      {editingBundle && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="w-full max-w-lg bg-[#0f172a] border border-slate-800 rounded-3xl p-6 sm:p-8 space-y-6 shadow-2xl">
            
            <div className="flex items-center justify-between border-b border-slate-800 pb-4">
              <div>
                <span className="text-xs font-mono font-bold text-indigo-400 uppercase">
                  Edit Modular Bundle Pricing
                </span>
                <h3 className="text-xl font-bold text-white">{editingBundle.name}</h3>
              </div>
              <button 
                onClick={() => setEditingBundle(null)}
                className="p-2 rounded-xl bg-slate-900 text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-300">Monthly Price (₦ NGN)</label>
                  <input
                    type="number"
                    value={editingBundle.monthlyPriceNGN}
                    onChange={e => setEditingBundle({ ...editingBundle, monthlyPriceNGN: Number(e.target.value) })}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-300">Yearly Price (₦ NGN)</label>
                  <input
                    type="number"
                    value={editingBundle.yearlyPriceNGN}
                    onChange={e => setEditingBundle({ ...editingBundle, yearlyPriceNGN: Number(e.target.value) })}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Description</label>
                <textarea
                  rows={3}
                  value={editingBundle.description}
                  onChange={e => setEditingBundle({ ...editingBundle, description: e.target.value })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-slate-800 pt-4">
              <button
                onClick={() => setEditingBundle(null)}
                className="px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={() => handleSaveBundle(editingBundle)}
                className="px-6 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-indigo-600/30 cursor-pointer"
              >
                <Save className="w-4 h-4" />
                <span>Save Bundle Rate</span>
              </button>
            </div>

          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* MODAL 4: EDIT / CREATE TLD EXTENSION                          */}
      {/* ------------------------------------------------------------- */}
      {editingTld && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="w-full max-w-lg bg-[#0f172a] border border-slate-800 rounded-3xl p-6 sm:p-8 space-y-6 shadow-2xl">
            
            <div className="flex items-center justify-between border-b border-slate-800 pb-4">
              <div>
                <span className="text-xs font-mono font-bold text-indigo-400 uppercase">
                  {isCreatingTld ? 'Add Domain Extension' : 'Edit Domain Tariff'}
                </span>
                <h3 className="text-xl font-bold text-white">{editingTld.tld}</h3>
              </div>
              <button 
                onClick={() => setEditingTld(null)}
                className="p-2 rounded-xl bg-slate-900 text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-300">Registration Fee (₦/yr)</label>
                  <input
                    type="number"
                    value={editingTld.priceNGN}
                    onChange={e => setEditingTld({ ...editingTld, priceNGN: Number(e.target.value) })}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-300">Renewal Fee (₦/yr)</label>
                  <input
                    type="number"
                    value={editingTld.renewPriceNGN}
                    onChange={e => setEditingTld({ ...editingTld, renewPriceNGN: Number(e.target.value) })}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Registry Accreditation Body</label>
                <input
                  type="text"
                  value={editingTld.accreditationBody || ''}
                  onChange={e => setEditingTld({ ...editingTld, accreditationBody: e.target.value })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-slate-800 pt-4">
              <button
                onClick={() => setEditingTld(null)}
                className="px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={() => handleSaveTld(editingTld)}
                className="px-6 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-indigo-600/30 cursor-pointer"
              >
                <Save className="w-4 h-4" />
                <span>Save TLD Rate</span>
              </button>
            </div>

          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* MODAL 5: EDIT / CREATE PROMO DISCOUNT CODE                    */}
      {/* ------------------------------------------------------------- */}
      {editingPromo && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="w-full max-w-lg bg-[#0f172a] border border-slate-800 rounded-3xl p-6 sm:p-8 space-y-6 shadow-2xl">
            
            <div className="flex items-center justify-between border-b border-slate-800 pb-4">
              <div>
                <span className="text-xs font-mono font-bold text-indigo-400 uppercase">
                  {isCreatingPromo ? 'Create Promotional Campaign' : 'Edit Coupon Terms'}
                </span>
                <h3 className="text-xl font-bold text-white">{editingPromo.code}</h3>
              </div>
              <button 
                onClick={() => setEditingPromo(null)}
                className="p-2 rounded-xl bg-slate-900 text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-300">Coupon Code</label>
                  <input
                    type="text"
                    value={editingPromo.code}
                    onChange={e => setEditingPromo({ ...editingPromo, code: e.target.value.toUpperCase() })}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono font-bold"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-slate-300">Discount Value</label>
                  <input
                    type="number"
                    value={editingPromo.discountValue}
                    onChange={e => setEditingPromo({ ...editingPromo, discountValue: Number(e.target.value) })}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Campaign Title</label>
                <input
                  type="text"
                  value={editingPromo.title}
                  onChange={e => setEditingPromo({ ...editingPromo, title: e.target.value })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-300">Usage Limit</label>
                <input
                  type="number"
                  value={editingPromo.usageLimit}
                  onChange={e => setEditingPromo({ ...editingPromo, usageLimit: Number(e.target.value) })}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-slate-800 pt-4">
              <button
                onClick={() => setEditingPromo(null)}
                className="px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={() => handleSavePromo(editingPromo)}
                className="px-6 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-indigo-600/30 cursor-pointer"
              >
                <Save className="w-4 h-4" />
                <span>Save Promo Code</span>
              </button>
            </div>

          </div>
        </div>
      )}

      {/* ------------------------------------------------------------- */}
      {/* DELETE CONFIRMATION DIALOG                                    */}
      {/* ------------------------------------------------------------- */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="w-full max-w-md bg-[#0f172a] border border-slate-800 rounded-3xl p-6 space-y-6 shadow-2xl text-center">
            <div className="w-12 h-12 rounded-full bg-rose-500/10 border border-rose-500/30 flex items-center justify-center text-rose-400 mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>

            <div className="space-y-2">
              <h3 className="text-lg font-bold text-white">Delete Offer Confirmation</h3>
              <p className="text-xs text-slate-300">
                Are you sure you want to delete <strong className="text-white font-mono">"{deleteTarget.name}"</strong>? This will remove it from the public pricing catalog.
              </p>
            </div>

            <div className="flex items-center justify-center gap-3 pt-2">
              <button
                onClick={() => setDeleteTarget(null)}
                className="px-5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  if (deleteTarget.type === 'plan') handleDeletePlan(deleteTarget.id, deleteTarget.name);
                  else if (deleteTarget.type === 'addon') handleDeleteAddon(deleteTarget.id, deleteTarget.name);
                  else if (deleteTarget.type === 'tld') handleDeleteTld(deleteTarget.id);
                  else if (deleteTarget.type === 'promo') handleDeletePromo(deleteTarget.id, deleteTarget.name);
                }}
                className="px-6 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold flex items-center gap-2 shadow-lg shadow-rose-600/30 cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
                <span>Confirm Delete</span>
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};
