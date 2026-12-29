import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { SchoolPaymentProvider } from '../../packages/shared-types/src/apiContracts';
import type {
  PaymentProviderEnvironment,
  SchoolPaymentFeatureInstallationState,
  SchoolPaymentCredentialAuditEntry,
  SchoolPaymentCredentialLifecycleState,
  SchoolPaymentProviderCapabilityDeclaration,
  SchoolPaymentProviderConfigSummary
} from '../../packages/shared-types/src/schoolPaymentCredentials';
import {
  schoolPaymentCredentialsClient,
  type SchoolPaymentStorageGovernanceInfo
} from '../services/schoolPaymentCredentialsClient';

function extractErrorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'error' in err && typeof err.error === 'string') {
    return err.error;
  }
  if (err instanceof Error && err.message) return err.message;
  return 'The payment-provider credential request failed.';
}

function lifecycleLabel(state: SchoolPaymentCredentialLifecycleState): string {
  switch (state) {
    case 'active':
      return 'Active';
    case 'verified':
      return 'Verified · Ready to activate';
    case 'installed':
      return 'Installed · Verification required';
    case 'verification_pending':
      return 'Verification pending';
    case 'rotation_pending':
      return 'Rotation staged · Verify new version';
    case 'suspended':
      return 'Suspended (local)';
    case 'revoked':
      return 'Revoked (local)';
    case 'disconnected':
      return 'Disconnected';
    case 'failed':
      return 'Verification failed';
    case 'pending_installation':
    default:
      return 'Pending installation';
  }
}

function lifecycleToneClass(state: SchoolPaymentCredentialLifecycleState): string {
  switch (state) {
    case 'active':
      return 'text-emerald-300';
    case 'verified':
      return 'text-sky-300';
    case 'installed':
    case 'rotation_pending':
    case 'suspended':
      return 'text-amber-300';
    case 'revoked':
    case 'disconnected':
    case 'failed':
      return 'text-red-300';
    default:
      return 'text-slate-300';
  }
}

function capabilityCell(supported: boolean | undefined): React.ReactNode {
  if (supported) {
    return <span className="text-emerald-300 font-medium">Supported</span>;
  }
  return <span className="text-slate-500">Not supported</span>;
}

export interface SchoolPaymentProvidersPanelProps {
  schoolId: string;
  featureState?: SchoolPaymentFeatureInstallationState;
  featureEnabled?: boolean;
}

export const SchoolPaymentProvidersPanel: React.FC<SchoolPaymentProvidersPanelProps> = ({
  schoolId,
  featureState: propFeatureState,
  featureEnabled: propFeatureEnabled
}) => {
  const [configs, setConfigs] = useState<SchoolPaymentProviderConfigSummary[]>([]);
  const [providers, setProviders] = useState<SchoolPaymentProviderCapabilityDeclaration[]>([]);
  const [allProviders, setAllProviders] = useState<SchoolPaymentProviderCapabilityDeclaration[]>([]);
  const [serverFeatureState, setServerFeatureState] = useState<SchoolPaymentFeatureInstallationState | null>(null);
  const [storageGovernance, setStorageGovernance] = useState<SchoolPaymentStorageGovernanceInfo | null>(null);
  const [environmentFilter, setEnvironmentFilter] = useState<'all' | PaymentProviderEnvironment>('all');
  const [includeDisconnected, setIncludeDisconnected] = useState(false);

  const [selectedProvider, setSelectedProvider] = useState<SchoolPaymentProvider>('paystack');
  const [selectedEnvironment, setSelectedEnvironment] = useState<PaymentProviderEnvironment>('sandbox');
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [webhookSecret, setWebhookSecret] = useState('');
  const [providerAccountReference, setProviderAccountReference] = useState('');

  const [rotateTarget, setRotateTarget] = useState<SchoolPaymentProviderConfigSummary | null>(null);
  const [rotateFields, setRotateFields] = useState<Record<string, string>>({});
  const [rotateWebhookSecret, setRotateWebhookSecret] = useState('');
  const [rotateReason, setRotateReason] = useState('');

  const [lifecycleTarget, setLifecycleTarget] = useState<{
    config: SchoolPaymentProviderConfigSummary;
    action: 'suspend' | 'revoke' | 'disconnect';
  } | null>(null);
  const [lifecycleReason, setLifecycleReason] = useState('');
  const [markCompromised, setMarkCompromised] = useState(false);

  const [auditEntries, setAuditEntries] = useState<SchoolPaymentCredentialAuditEntry[] | null>(null);
  const [showCapabilityMatrix, setShowCapabilityMatrix] = useState(false);

  const [loading, setLoading] = useState(true);
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const effectiveFeatureState: SchoolPaymentFeatureInstallationState = useMemo(() => {
    if (propFeatureEnabled === false) return propFeatureState ?? 'not_installed';
    if (propFeatureState && propFeatureState !== 'active' && propFeatureState !== 'installed') {
      return propFeatureState;
    }
    if (serverFeatureState) return serverFeatureState;
    return propFeatureState ?? 'active';
  }, [propFeatureEnabled, propFeatureState, serverFeatureState]);

  const featureIsActive =
    effectiveFeatureState === 'active' || effectiveFeatureState === 'installed';

  const load = useCallback(async () => {
    const response = await schoolPaymentCredentialsClient.listSchoolConfigs(schoolId, {
      environment: environmentFilter === 'all' ? undefined : environmentFilter,
      includeDisconnected
    });
    setConfigs(response.data);
    setProviders(response.providers);
    setAllProviders(response.allProviders ?? response.providers);
    if (response.featureState) setServerFeatureState(response.featureState);
    if (response.storageGovernance) setStorageGovernance(response.storageGovernance);
  }, [schoolId, environmentFilter, includeDisconnected]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    schoolPaymentCredentialsClient
      .listSchoolConfigs(schoolId, {
        environment: environmentFilter === 'all' ? undefined : environmentFilter,
        includeDisconnected
      })
      .then(response => {
        if (!active) return;
        setConfigs(response.data);
        setProviders(response.providers);
        setAllProviders(response.allProviders ?? response.providers);
        if (response.featureState) setServerFeatureState(response.featureState);
        if (response.storageGovernance) setStorageGovernance(response.storageGovernance);
        setAvailable(true);
      })
      .catch(err => {
        if (active) setError(extractErrorMessage(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [schoolId, environmentFilter, includeDisconnected]);

  const implementedProviders = useMemo(
    () => providers.filter(p => p.adapterImplemented !== false),
    [providers]
  );

  const activeProviderSpec = useMemo(
    () =>
      implementedProviders.find(p => p.provider === selectedProvider) ??
      implementedProviders[0] ??
      null,
    [implementedProviders, selectedProvider]
  );

  const handleInstall = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!activeProviderSpec || !featureIsActive) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await schoolPaymentCredentialsClient.install(schoolId, {
        provider: activeProviderSpec.provider as SchoolPaymentProvider,
        environment: selectedEnvironment,
        credentials: { ...fieldValues },
        ...(webhookSecret.trim() ? { webhookSecret: webhookSecret.trim() } : {}),
        ...(providerAccountReference.trim()
          ? { providerAccountReference: providerAccountReference.trim() }
          : {})
      });
      // Immediately clear plaintext secret inputs from browser state
      setFieldValues({});
      setWebhookSecret('');
      setProviderAccountReference('');
      setNotice(result.actionNotice);
      await load();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleVerify = async (config: SchoolPaymentProviderConfigSummary, versionNumber?: number) => {
    if (!featureIsActive) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const report = await schoolPaymentCredentialsClient.verifyConnection(
        schoolId,
        config.credentialId,
        versionNumber
      );
      if (report.verified) {
        setNotice(report.message);
      } else {
        setError(report.message);
      }
      await load();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleActivate = async (config: SchoolPaymentProviderConfigSummary, versionNumber?: number) => {
    if (!featureIsActive) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await schoolPaymentCredentialsClient.activate(
        schoolId,
        config.credentialId,
        versionNumber
      );
      setNotice(result.actionNotice);
      await load();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRotateSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!rotateTarget || !featureIsActive) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await schoolPaymentCredentialsClient.rotate(schoolId, rotateTarget.credentialId, {
        credentials: { ...rotateFields },
        ...(rotateWebhookSecret.trim() ? { webhookSecret: rotateWebhookSecret.trim() } : {}),
        ...(rotateReason.trim() ? { reason: rotateReason.trim() } : {})
      });
      setRotateTarget(null);
      setRotateFields({});
      setRotateWebhookSecret('');
      setRotateReason('');
      setNotice(result.actionNotice);
      await load();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async (config: SchoolPaymentProviderConfigSummary, targetVersionNumber: number) => {
    if (!featureIsActive) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await schoolPaymentCredentialsClient.rollback(schoolId, config.credentialId, {
        targetVersionNumber,
        reason: `Administrator rollback to verified version v${targetVersionNumber}`
      });
      setNotice(result.actionNotice);
      await load();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLifecycleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!lifecycleTarget) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const payload = {
        reason: lifecycleReason.trim(),
        ...(lifecycleTarget.action === 'revoke' ? { markCompromised } : {})
      };
      let result;
      if (lifecycleTarget.action === 'suspend') {
        result = await schoolPaymentCredentialsClient.suspend(
          schoolId,
          lifecycleTarget.config.credentialId,
          payload
        );
      } else if (lifecycleTarget.action === 'revoke') {
        result = await schoolPaymentCredentialsClient.revoke(
          schoolId,
          lifecycleTarget.config.credentialId,
          payload
        );
      } else {
        result = await schoolPaymentCredentialsClient.disconnect(
          schoolId,
          lifecycleTarget.config.credentialId,
          payload
        );
      }
      setLifecycleTarget(null);
      setLifecycleReason('');
      setMarkCompromised(false);
      setNotice(result.actionNotice);
      await load();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleAudit = async () => {
    if (auditEntries !== null) {
      setAuditEntries(null);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const entries = await schoolPaymentCredentialsClient.listAuditEvents(schoolId);
      setAuditEntries(entries);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const inputStyle =
    'mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100';

  const catalogForMatrix = allProviders.length > 0 ? allProviders : providers;

  return (
    <section
      aria-label="School payment provider credentials"
      className="space-y-5 border-t border-slate-700 pt-6"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-100">
            School Payment-Provider Credentials (SCME)
          </h2>
          <p className="mt-1 text-sm text-slate-400">
            Install, verify, activate, rotate, suspend, revoke, or disconnect your school&apos;s own
            payment-provider API keys. Credentials are encrypted inside SCME and never returned in
            plaintext. Separate from Curriculum Server platform subscription billing.
          </p>
        </div>
        {available && (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <label className="flex items-center gap-2 text-slate-300">
              <span>Environment</span>
              <select
                aria-label="Filter payment credentials by environment"
                className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-sm text-slate-100"
                value={environmentFilter}
                onChange={e =>
                  setEnvironmentFilter(e.target.value as 'all' | PaymentProviderEnvironment)
                }
              >
                <option value="all">All environments</option>
                <option value="sandbox">Sandbox / Test</option>
                <option value="live">Live / Production</option>
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-slate-400">
              <input
                type="checkbox"
                checked={includeDisconnected}
                onChange={e => setIncludeDisconnected(e.target.checked)}
              />
              <span>Show disconnected</span>
            </label>
            <button
              type="button"
              onClick={() => setShowCapabilityMatrix(curr => !curr)}
              className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-200 hover:border-slate-500"
            >
              {showCapabilityMatrix ? 'Hide provider matrix' : 'Provider capabilities'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void toggleAudit()}
              className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-slate-200 hover:border-slate-500 disabled:opacity-50"
            >
              {auditEntries !== null ? 'Hide audit log' : 'View audit log'}
            </button>
          </div>
        )}
      </header>

      <div className="grid gap-3 rounded-xl border border-slate-800 bg-slate-950/70 p-4 text-xs text-slate-300 sm:grid-cols-3">
        <div>
          <div className="font-semibold text-slate-100">PSP API Credentials (This Panel)</div>
          <p className="mt-1 text-slate-400">
            Governed by SCME ({storageGovernance?.secretManagerBrokeredByScme
              ? `Google Secret Manager brokered · ${storageGovernance.gcpProjectId ?? 'project-scoped'}`
              : storageGovernance?.storageBackend ?? 'SCME encrypted storage'}).
            Write-only secrets; runtime jobs retrieve via short-lived SCME assertions.
          </p>
        </div>
        <div className="border-t border-slate-800 pt-2 sm:border-l sm:border-t-0 sm:pl-3 sm:pt-0">
          <div className="font-semibold text-slate-100">Settlement Bank Accounts &amp; Payouts</div>
          <p className="mt-1 text-slate-400">
            Managed separately under Fee Policies &amp; Settlement Accounts. Settlement bank account
            and payout activation require Proprietor financial approval.
          </p>
        </div>
        <div className="border-t border-slate-800 pt-2 sm:border-l sm:border-t-0 sm:pl-3 sm:pt-0">
          <div className="font-semibold text-slate-100">Feature Ownership (F11 · School Finance)</div>
          <p className="mt-1 text-slate-400 tabular-nums">
            Capability: <span className="font-mono text-slate-200">school_payment_provider_management</span> ·
            State:{' '}
            <strong className={featureIsActive ? 'text-emerald-300' : 'text-amber-300'}>
              {effectiveFeatureState}
            </strong>
          </p>
        </div>
      </div>

      {!featureIsActive && (
        <div
          role="alert"
          className="rounded-xl border border-amber-700 bg-amber-950/50 p-4 text-sm text-amber-200"
        >
          <p className="font-semibold">
            School Payment Provider Management is currently {effectiveFeatureState.replace('_', ' ')} for
            this school instance.
          </p>
          <p className="mt-1 text-xs text-amber-300/90">
            Credential installation, verification, rotation, and runtime payment execution are disabled
            until the feature capability is provisioned and active under School Finance (F11).
            Existing credentials may still be suspended, revoked, or disconnected locally if required.
          </p>
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-lg border border-red-700 bg-red-950/60 p-3 text-sm text-red-200">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-lg border border-emerald-700 bg-emerald-950/50 p-3 text-sm text-emerald-200">
          {notice}
        </div>
      )}

      {loading && <p className="text-sm text-slate-400">Loading configured payment providers…</p>}

      {available && showCapabilityMatrix && catalogForMatrix.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-slate-700 bg-slate-950 p-4">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-100">
              Payment Service Provider Capability Matrix (Honest Implementation Status)
            </h3>
            <span className="text-xs text-slate-400">
              Unimplemented providers cannot be installed or activated until adapter integration ships.
            </span>
          </div>
          <table className="w-full border-collapse text-left text-xs tabular-nums">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2 pr-3 font-medium">Provider</th>
                <th className="py-2 px-2 font-medium">Adapter</th>
                <th className="py-2 px-2 font-medium">Sandbox Check</th>
                <th className="py-2 px-2 font-medium">Live Initiation</th>
                <th className="py-2 px-2 font-medium">Webhooks</th>
                <th className="py-2 px-2 font-medium">Refunds</th>
                <th className="py-2 pl-2 font-medium">Reconciliation</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {catalogForMatrix.map(item => (
                <tr key={item.provider}>
                  <td className="py-2 pr-3 font-medium text-slate-200">
                    {item.displayName}
                    {item.readinessNotice && (
                      <div className="mt-0.5 font-normal text-slate-500">{item.readinessNotice}</div>
                    )}
                  </td>
                  <td className="py-2 px-2">
                    {item.adapterImplemented !== false ? (
                      <span className="text-emerald-300 font-medium">Implemented</span>
                    ) : (
                      <span className="text-amber-300 font-medium">Not implemented</span>
                    )}
                  </td>
                  <td className="py-2 px-2">{capabilityCell(item.supportsSandboxValidation)}</td>
                  <td className="py-2 px-2">{capabilityCell(item.supportsLivePaymentInitiation)}</td>
                  <td className="py-2 px-2">{capabilityCell(item.supportsWebhookSignatureVerification)}</td>
                  <td className="py-2 px-2">{capabilityCell(item.supportsRefunds)}</td>
                  <td className="py-2 pl-2">{capabilityCell(item.supportsReconciliation)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {available && (
        <>
          <div className="space-y-3">
            {configs.length === 0 ? (
              <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-sm text-slate-400">
                No payment-provider credentials installed for this school in the selected view.
              </div>
            ) : (
              configs.map(config => {
                const latestVersion = config.versions?.[0];
                const canVerify =
                  featureIsActive &&
                  config.lifecycleState !== 'revoked' &&
                  config.lifecycleState !== 'disconnected';
                const canActivateLatest =
                  canVerify &&
                  latestVersion?.verificationStatus === 'verified' &&
                  (config.lifecycleState !== 'active' ||
                    config.activeVersionNumber !== config.latestVersionNumber);
                const canRotate =
                  featureIsActive &&
                  config.lifecycleState !== 'revoked' &&
                  config.lifecycleState !== 'disconnected';
                const canSuspend =
                  config.lifecycleState === 'active' ||
                  config.lifecycleState === 'verified' ||
                  config.lifecycleState === 'rotation_pending';
                const canRevokeOrDisconnect =
                  config.lifecycleState !== 'revoked' &&
                  config.lifecycleState !== 'disconnected';
                const rollbackCandidates = (config.versions ?? []).filter(
                  v =>
                    v.versionNumber !== config.activeVersionNumber &&
                    v.verificationStatus === 'verified' &&
                    !v.compromised &&
                    v.status !== 'revoked' &&
                    v.status !== 'compromised'
                );

                return (
                  <article
                    key={config.credentialId}
                    className="space-y-3 rounded-xl border border-slate-700 bg-slate-950/70 p-4"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-slate-800 pb-3">
                      <div className="space-y-0.5">
                        <h3 className="text-base font-semibold text-slate-100">
                          {config.capabilities.displayName}{' '}
                          <span className="font-normal text-slate-400">
                            · {config.environment === 'live' ? 'Live / Production' : 'Sandbox / Test'}
                          </span>
                        </h3>
                        <p className="text-xs text-slate-400 tabular-nums">
                          Active version: {config.activeVersionNumber ? `v${config.activeVersionNumber}` : 'None'} ·
                          Latest version: v{config.latestVersionNumber} · Storage: {config.storageBackend} ·
                          Webhook secret: {config.webhookSecretConfigured ? `Configured (v${config.webhookSecretVersionNumber})` : 'Not configured'}
                          {config.providerAccountReference ? ` · Ref: ${config.providerAccountReference}` : ''}
                        </p>
                        {(config.secretManagerResourceRef || config.scmePolicyRef) && (
                          <p className="text-xs text-slate-500 font-mono">
                            {config.scmePolicyRef ? `Policy: ${config.scmePolicyRef}` : ''}
                            {config.scmePolicyRef && config.secretManagerResourceRef ? ' · ' : ''}
                            {config.secretManagerResourceRef ? `Brokered secret: ${config.secretManagerResourceRef}` : ''}
                          </p>
                        )}
                      </div>
                      <span className={`text-sm font-medium ${lifecycleToneClass(config.lifecycleState)}`}>
                        {lifecycleLabel(config.lifecycleState)}
                      </span>
                    </div>

                    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                      {config.maskedFields.map(field => (
                        <div
                          key={field.key}
                          className="rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-2 text-xs"
                        >
                          <div className="text-slate-400">{field.label}</div>
                          <div className="mt-0.5 font-mono text-slate-200 tabular-nums">
                            {field.maskedValue}
                          </div>
                        </div>
                      ))}
                    </div>

                    <p className="text-xs text-slate-400">
                      Verification status: <strong className="text-slate-200">{config.lastVerificationStatus}</strong>
                      {config.lastVerificationMessage ? ` — ${config.lastVerificationMessage}` : ''}
                      {config.lastVerifiedAt ? ` (${config.lastVerifiedAt})` : ''}
                    </p>

                    {!config.capabilities.supportsAutomatedConnectionVerification && (
                      <p className="text-xs text-amber-300">
                        {config.capabilities.verificationMethodDescription}
                      </p>
                    )}

                    <div className="flex flex-wrap gap-2 pt-1">
                      {canVerify && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleVerify(config, config.latestVersionNumber)}
                          className="rounded-lg bg-sky-700 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                        >
                          Verify connection (v{config.latestVersionNumber})
                        </button>
                      )}
                      {canActivateLatest && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleActivate(config, config.latestVersionNumber)}
                          className="rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                        >
                          Activate v{config.latestVersionNumber}
                        </button>
                      )}
                      {canRotate && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setRotateTarget(config);
                            setRotateFields({});
                            setRotateWebhookSecret('');
                            setRotateReason('');
                          }}
                          className="rounded-lg border border-slate-600 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 disabled:opacity-50"
                        >
                          Rotate credentials
                        </button>
                      )}
                      {canSuspend && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setLifecycleTarget({ config, action: 'suspend' });
                            setLifecycleReason('');
                            setMarkCompromised(false);
                          }}
                          className="rounded-lg border border-amber-700 bg-amber-950/60 px-3 py-1.5 text-xs font-medium text-amber-200 disabled:opacity-50"
                        >
                          Suspend locally
                        </button>
                      )}
                      {canRevokeOrDisconnect && (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setLifecycleTarget({ config, action: 'revoke' });
                              setLifecycleReason('');
                              setMarkCompromised(false);
                            }}
                            className="rounded-lg border border-red-800 bg-red-950/60 px-3 py-1.5 text-xs font-medium text-red-200 disabled:opacity-50"
                          >
                            Revoke locally
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setLifecycleTarget({ config, action: 'disconnect' });
                              setLifecycleReason('');
                              setMarkCompromised(false);
                            }}
                            className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-300 disabled:opacity-50"
                          >
                            Disconnect
                          </button>
                        </>
                      )}
                    </div>

                    {rollbackCandidates.length > 0 && canRotate && (
                      <div className="border-t border-slate-800 pt-2 text-xs text-slate-400">
                        <span>Verified previous versions available for rollback: </span>
                        {rollbackCandidates.map(ver => (
                          <button
                            key={ver.versionId}
                            type="button"
                            disabled={busy}
                            onClick={() => void handleRollback(config, ver.versionNumber)}
                            className="ml-2 underline text-sky-300 hover:text-sky-200 disabled:opacity-50"
                          >
                            Roll back to v{ver.versionNumber}
                          </button>
                        ))}
                      </div>
                    )}
                  </article>
                );
              })
            )}
          </div>

          {rotateTarget && featureIsActive && (
            <form
              onSubmit={handleRotateSubmit}
              className="space-y-3 rounded-xl border border-sky-700 bg-slate-950 p-4"
            >
              <h3 className="text-base font-semibold text-slate-100">
                Rotate {rotateTarget.capabilities.displayName} ({rotateTarget.environment}) credentials
              </h3>
              <p className="text-xs text-slate-400">
                Stages version v{rotateTarget.latestVersionNumber + 1} inside SCME while preserving version
                history. The active version continues serving until the new version is verified and activated.
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                {rotateTarget.capabilities.fields.map(field => (
                  <label key={field.key} className="block text-sm text-slate-200">
                    {field.label}
                    {field.required ? ' *' : ''}
                    <input
                      type={field.isSecret ? 'password' : 'text'}
                      autoComplete="off"
                      required={field.required}
                      placeholder={field.placeholder}
                      className={inputStyle}
                      value={rotateFields[field.key] || ''}
                      onChange={e =>
                        setRotateFields(curr => ({ ...curr, [field.key]: e.target.value }))
                      }
                    />
                  </label>
                ))}
                {rotateTarget.capabilities.webhookSecretField && (
                  <label className="block text-sm text-slate-200">
                    {rotateTarget.capabilities.webhookSecretField.label}
                    <input
                      type="password"
                      autoComplete="off"
                      placeholder={rotateTarget.capabilities.webhookSecretField.placeholder}
                      className={inputStyle}
                      value={rotateWebhookSecret}
                      onChange={e => setRotateWebhookSecret(e.target.value)}
                    />
                  </label>
                )}
              </div>
              <label className="block text-sm text-slate-200">
                Rotation reason
                <input
                  type="text"
                  maxLength={250}
                  placeholder="Scheduled quarterly key rotation"
                  className={inputStyle}
                  value={rotateReason}
                  onChange={e => setRotateReason(e.target.value)}
                />
              </label>
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-lg bg-sky-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
                >
                  Stage rotated credentials
                </button>
                <button
                  type="button"
                  onClick={() => setRotateTarget(null)}
                  className="rounded-lg bg-slate-800 px-4 py-2 text-sm text-slate-200"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          {lifecycleTarget && (
            <form
              onSubmit={handleLifecycleSubmit}
              className="space-y-3 rounded-xl border border-amber-700 bg-slate-950 p-4"
            >
              <h3 className="text-base font-semibold text-slate-100">
                Confirm local {lifecycleTarget.action} · {lifecycleTarget.config.capabilities.displayName} (
                {lifecycleTarget.config.environment})
              </h3>
              <p className="text-xs text-amber-200">
                {lifecycleTarget.config.capabilities.localControlNotice}
              </p>
              <label className="block text-sm text-slate-200">
                Reason *
                <input
                  required
                  minLength={3}
                  maxLength={300}
                  className={inputStyle}
                  value={lifecycleReason}
                  onChange={e => setLifecycleReason(e.target.value)}
                />
              </label>
              {lifecycleTarget.action === 'revoke' && (
                <label className="flex items-center gap-2 text-sm text-red-200">
                  <input
                    type="checkbox"
                    checked={markCompromised}
                    onChange={e => setMarkCompromised(e.target.checked)}
                  />
                  <span>Mark credential as compromised (permanently blocks rollback reactivation)</span>
                </label>
              )}
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-lg bg-red-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
                >
                  Confirm {lifecycleTarget.action}
                </button>
                <button
                  type="button"
                  onClick={() => setLifecycleTarget(null)}
                  className="rounded-lg bg-slate-800 px-4 py-2 text-sm text-slate-200"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          {auditEntries !== null && (
            <div className="space-y-2 rounded-xl border border-slate-700 bg-slate-950 p-4">
              <h3 className="text-sm font-semibold text-slate-200">
                Recent SCME credential audit events (non-secret)
              </h3>
              {auditEntries.length === 0 ? (
                <p className="text-xs text-slate-400">No audit events recorded yet.</p>
              ) : (
                <ul className="space-y-1.5 text-xs text-slate-300 tabular-nums">
                  {auditEntries.map(entry => (
                    <li
                      key={entry.auditId}
                      className="border-b border-slate-800 pb-1.5 last:border-none"
                    >
                      <span className="text-slate-400">{entry.recordedAt}</span> ·{' '}
                      <strong className="text-slate-100">{entry.action}</strong> ({entry.outcome}) ·{' '}
                      {entry.provider ?? 'n/a'} / {entry.environment ?? 'n/a'} · actor:{' '}
                      {entry.actorIdentity}
                      {entry.versionNumber ? ` · v${entry.versionNumber}` : ''}
                      {entry.reason ? ` — ${entry.reason}` : ''}
                      {entry.denialReason ? ` [Denied: ${entry.denialReason}]` : ''}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {activeProviderSpec && featureIsActive && (
            <form
              onSubmit={handleInstall}
              className="space-y-4 rounded-xl border border-slate-700 bg-slate-950/60 p-4"
            >
              <div>
                <h3 className="text-base font-semibold text-slate-100">
                  Install payment-provider credentials
                </h3>
                <p className="mt-1 text-xs text-slate-400">
                  Sandbox/test and live/production credentials are isolated independently in SCME.
                  Secret inputs are cleared immediately after encrypted submission.
                </p>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-sm text-slate-200">
                  Payment provider *
                  <select
                    aria-label="Payment provider"
                    className={inputStyle}
                    value={activeProviderSpec.provider}
                    onChange={e => {
                      setSelectedProvider(e.target.value as SchoolPaymentProvider);
                      setFieldValues({});
                      setWebhookSecret('');
                    }}
                  >
                    {catalogForMatrix.map(p => (
                      <option
                        key={p.provider}
                        value={p.provider}
                        disabled={p.adapterImplemented === false}
                      >
                        {p.displayName}
                        {p.adapterImplemented === false ? ' — Adapter not implemented' : ''}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block text-sm text-slate-200">
                  Environment *
                  <select
                    aria-label="Credential environment"
                    className={inputStyle}
                    value={selectedEnvironment}
                    onChange={e =>
                      setSelectedEnvironment(e.target.value as PaymentProviderEnvironment)
                    }
                  >
                    <option value="sandbox">Sandbox / Test</option>
                    <option value="live">Live / Production</option>
                  </select>
                </label>
              </div>

              <p className="text-xs text-slate-400">
                {activeProviderSpec.verificationMethodDescription}
              </p>

              <div className="grid gap-3 sm:grid-cols-2">
                {activeProviderSpec.fields.map(field => (
                  <label key={field.key} className="block text-sm text-slate-200">
                    {field.label}
                    {field.required ? ' *' : ''}
                    <input
                      type={field.isSecret ? 'password' : 'text'}
                      autoComplete="off"
                      required={field.required}
                      placeholder={field.placeholder}
                      className={inputStyle}
                      value={fieldValues[field.key] || ''}
                      onChange={e =>
                        setFieldValues(curr => ({ ...curr, [field.key]: e.target.value }))
                      }
                    />
                    <span className="mt-0.5 block text-xs text-slate-500">{field.helpText}</span>
                  </label>
                ))}

                {activeProviderSpec.webhookSecretField && (
                  <label className="block text-sm text-slate-200">
                    {activeProviderSpec.webhookSecretField.label}
                    <input
                      type="password"
                      autoComplete="off"
                      placeholder={activeProviderSpec.webhookSecretField.placeholder}
                      className={inputStyle}
                      value={webhookSecret}
                      onChange={e => setWebhookSecret(e.target.value)}
                    />
                    <span className="mt-0.5 block text-xs text-slate-500">
                      {activeProviderSpec.webhookSecretField.helpText}
                    </span>
                  </label>
                )}

                <label className="block text-sm text-slate-200">
                  Provider account reference (optional)
                  <input
                    type="text"
                    maxLength={120}
                    placeholder="Merchant / subaccount reference"
                    className={inputStyle}
                    value={providerAccountReference}
                    onChange={e => setProviderAccountReference(e.target.value)}
                  />
                </label>
              </div>

              <button
                type="submit"
                disabled={busy}
                className="rounded-lg bg-sky-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
              >
                Encrypt &amp; install in SCME
              </button>
            </form>
          )}
        </>
      )}
    </section>
  );
};
