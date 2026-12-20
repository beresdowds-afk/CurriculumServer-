/**
 * Domain Registrar & DNS Provider Adapter Layer
 *
 * Architectural & Security Rules:
 *  - Separates domain registrar authority from DNS zone hosting authority.
 *  - Never defaults to Cloudflare; callers explicitly select a provider or `external_dns`.
 *  - GO54 (WhoGoHost) uses the verified official WHMCS DomainsReseller API specification
 *    (https://api-docs.go54.com) with UTC-hour HMAC-SHA256 authentication.
 *  - Go45 has NO independently verified official public registrar API; `Go45RegistrarAdapter`
 *    explicitly fails closed with `PROVIDER_API_UNVERIFIED` / `UNSUPPORTED_CAPABILITY` (501)
 *    rather than fabricating endpoints or simulating success.
 *  - Credentials are supplied exclusively via Secret Manager / SCME / env injection and
 *    are NEVER hardcoded or written to logs.
 *  - Nameserver updates are strictly blocked unless explicit separate authorization is passed.
 */

import { createHmac, randomUUID } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';

export type RegistrarProviderId =
  | 'go54'
  | 'go45'
  | 'cloudflare'
  | 'namecheap'
  | 'google_cloud_domains'
  | 'external_dns';

export type DnsRecordType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX';

export interface RegistrarCapabilities {
  readonly officialApiVerified: boolean;
  readonly domainAvailability: boolean;
  readonly domainRegistration: boolean;
  readonly dnsZoneRead: boolean;
  readonly dnsZoneWrite: boolean;
  readonly nameserverInspection: boolean;
  readonly nameserverUpdate: boolean;
  readonly sandboxAvailable: boolean;
  readonly documentationUrl: string | null;
  readonly notes: string;
}

export interface DomainAvailabilityResult {
  domainName: string;
  provider: RegistrarProviderId;
  available: boolean;
  premium?: boolean;
  priceMinor?: number;
  currency?: string;
  checkedAt: string;
}

export interface ProviderDnsRecord {
  providerRecordId: string;
  hostName: string;
  recordType: DnsRecordType;
  recordValue: string;
  ttlSeconds: number;
  priority?: number;
}

export interface DnsRecordProvisionResult {
  provider: RegistrarProviderId;
  providerRecordId: string;
  operationId?: string;
  idempotencyKey?: string;
  action?: 'created' | 'updated' | 'unchanged';
  hostName: string;
  recordType: DnsRecordType;
  recordValue: string;
  ttlSeconds: number;
}

export interface DnsRecordDeleteResult {
  provider: RegistrarProviderId;
  deleted: boolean;
  providerRecordId?: string;
  operationId: string;
  hostName: string;
  recordType: DnsRecordType;
  recordValue: string;
}

export interface NameserverInspectionResult {
  provider: RegistrarProviderId;
  domainName: string;
  nameservers: readonly string[];
  checkedAt: string;
}

export interface NameserverChangeAuthorization {
  readonly authorizedBy: string;
  readonly approvalId: string;
  readonly reason: string;
  readonly explicitOptIn: true;
}

export interface DomainRegistrarAdapter {
  readonly provider: RegistrarProviderId;
  readonly apiVersion: string;
  readonly capabilities: RegistrarCapabilities;
  checkAvailability(domainName: string): Promise<DomainAvailabilityResult>;
  listDnsRecords?(domainName: string): Promise<ProviderDnsRecord[]>;
  upsertDnsRecord(input: {
    domainName: string;
    hostName: string;
    recordType: DnsRecordType;
    recordValue: string;
    ttlSeconds: number;
    idempotencyKey?: string;
  }): Promise<DnsRecordProvisionResult>;
  deleteDnsRecord?(input: {
    domainName: string;
    hostName: string;
    recordType: DnsRecordType;
    recordValue: string;
    providerRecordId?: string;
    idempotencyKey?: string;
  }): Promise<DnsRecordDeleteResult>;
  getNameservers?(domainName: string): Promise<NameserverInspectionResult>;
  updateNameservers?(input: {
    domainName: string;
    nameservers: readonly string[];
    authorization: NameserverChangeAuthorization;
    idempotencyKey?: string;
  }): Promise<{ provider: RegistrarProviderId; domainName: string; nameservers: readonly string[]; operationId: string }>;
}

export type DnsTxtResolver = (hostName: string) => Promise<string[]>;

export type RegistrarErrorCode =
  | 'REGISTRAR_NOT_CONFIGURED'
  | 'REGISTRAR_AUTH_FAILED'
  | 'REGISTRAR_RATE_LIMITED'
  | 'REGISTRAR_OUTAGE'
  | 'REGISTRAR_API_ERROR'
  | 'DOMAIN_INVALID'
  | 'UNSUPPORTED_CAPABILITY'
  | 'PROVIDER_API_UNVERIFIED'
  | 'NAMESERVER_CHANGE_UNAUTHORIZED'
  | 'DNS_RECORD_CONFLICT';

export class RegistrarAdapterError extends Error {
  constructor(
    public readonly code: RegistrarErrorCode,
    message: string,
    public readonly httpStatus = 503,
    public readonly retryable = false,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'RegistrarAdapterError';
  }
}

export const defaultDnsTxtResolver: DnsTxtResolver = async (hostName: string): Promise<string[]> => {
  try {
    const records = await resolveTxt(hostName);
    return records.map(parts => parts.join(''));
  } catch {
    return [];
  }
};

function classifyHttpError(provider: string, status: number, operation: string): RegistrarAdapterError {
  if (status === 401 || status === 403) {
    return new RegistrarAdapterError(
      'REGISTRAR_AUTH_FAILED',
      `${provider} ${operation} rejected credentials (HTTP ${status}). Verify Secret Manager credentials.`,
      502,
      false
    );
  }
  if (status === 429) {
    return new RegistrarAdapterError(
      'REGISTRAR_RATE_LIMITED',
      `${provider} ${operation} rate limit exceeded (HTTP 429). Retry with backoff.`,
      429,
      true
    );
  }
  if (status >= 500) {
    return new RegistrarAdapterError(
      'REGISTRAR_OUTAGE',
      `${provider} ${operation} returned upstream server error (HTTP ${status}).`,
      503,
      true
    );
  }
  return new RegistrarAdapterError(
    'REGISTRAR_API_ERROR',
    `${provider} ${operation} failed with HTTP ${status}.`,
    502,
    false
  );
}

function normalizeHostRelativeToApex(hostName: string, domainName: string): string {
  const h = hostName.trim().toLowerCase().replace(/\.$/, '');
  const d = domainName.trim().toLowerCase().replace(/\.$/, '');
  if (h === d || h === '@') return '@';
  if (h.endsWith(`.${d}`)) {
    return h.slice(0, -(`.${d}`.length));
  }
  return h;
}

function normalizeAbsoluteHost(hostName: string, domainName: string): string {
  const h = hostName.trim().toLowerCase().replace(/\.$/, '');
  const d = domainName.trim().toLowerCase().replace(/\.$/, '');
  if (!h || h === '@') return d;
  if (h === d || h.endsWith(`.${d}`)) return h;
  return `${h}.${d}`;
}

// -----------------------------------------------------------------------------
// 1. GO54 (WhoGoHost) Verified Official WHMCS DomainsReseller Adapter
//    Official Docs: https://api-docs.go54.com
//    Auth: Header `username: <email>`, Header `token: base64(hmac_sha256(key="<email>:<yy-mm-dd HH>", data="<apiKey>"))`
// -----------------------------------------------------------------------------

export function computeGo54AuthToken(username: string, apiKey: string, now = new Date()): string {
  const yy = String(now.getUTCFullYear()).slice(-2);
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const hh = String(now.getUTCHours()).padStart(2, '0');
  const hmacKey = `${username.trim()}:${yy}-${mm}-${dd} ${hh}`;
  const hexDigest = createHmac('sha256', hmacKey).update(apiKey.trim(), 'utf8').digest('hex');
  return Buffer.from(hexDigest, 'utf8').toString('base64');
}

export interface Go54AdapterConfig {
  username?: string;
  apiKey?: string;
  apiBaseUrl?: string;
  now?: () => Date;
}

export class Go54RegistrarAdapter implements DomainRegistrarAdapter {
  readonly provider = 'go54' as const;
  readonly apiVersion = 'whmcs-domains-reseller-v1';
  readonly capabilities: RegistrarCapabilities = {
    officialApiVerified: true,
    domainAvailability: true,
    domainRegistration: true,
    dnsZoneRead: true,
    dnsZoneWrite: true,
    nameserverInspection: true,
    nameserverUpdate: true,
    sandboxAvailable: true,
    documentationUrl: 'https://api-docs.go54.com',
    notes:
      'GO54 (WhoGoHost) official WHMCS DomainsReseller API. DNS zone endpoints require the DNS Management addon to be active on the domain and the domain to use GO54 DNS hosting.'
  };

  private readonly idempotentResultCache = new Map<string, DnsRecordProvisionResult>();

  constructor(
    private readonly config: Go54AdapterConfig = {
      username: process.env.GO54_API_USERNAME,
      apiKey: process.env.GO54_API_KEY,
      apiBaseUrl:
        process.env.GO54_API_BASE_URL ||
        'https://www.whogohost.com/host/modules/addons/DomainsReseller/api/index.php'
    },
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private assertConfigured(): { username: string; apiKey: string; baseUrl: string } {
    const username = this.config.username?.trim();
    const apiKey = this.config.apiKey?.trim();
    const baseUrl = (
      this.config.apiBaseUrl ||
      'https://www.whogohost.com/host/modules/addons/DomainsReseller/api/index.php'
    )
      .trim()
      .replace(/\/+$/, '');
    if (!username || !apiKey) {
      throw new RegistrarAdapterError(
        'REGISTRAR_NOT_CONFIGURED',
        'GO54 (WhoGoHost) registrar credentials (GO54_API_USERNAME and GO54_API_KEY) are not configured in Secret Manager / environment.',
        503,
        false
      );
    }
    return { username, apiKey, baseUrl };
  }

  private buildHeaders(username: string, apiKey: string, idempotencyKey?: string): Record<string, string> {
    const now = this.config.now ? this.config.now() : new Date();
    const headers: Record<string, string> = {
      username,
      token: computeGo54AuthToken(username, apiKey, now),
      Accept: 'application/json'
    };
    if (idempotencyKey) {
      headers['X-Idempotency-Key'] = idempotencyKey;
    }
    return headers;
  }

  private async requestJson<T>(
    method: 'GET' | 'POST',
    endpointPath: string,
    operation: string,
    options?: {
      formBody?: URLSearchParams;
      idempotencyKey?: string;
    }
  ): Promise<T> {
    const { username, apiKey, baseUrl } = this.assertConfigured();
    const headers = this.buildHeaders(username, apiKey, options?.idempotencyKey);
    if (options?.formBody) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${baseUrl}${endpointPath}`, {
        method,
        headers,
        body: options?.formBody ? options.formBody.toString() : undefined,
        signal: AbortSignal.timeout(12_000)
      });
    } catch (err) {
      throw new RegistrarAdapterError(
        'REGISTRAR_OUTAGE',
        `GO54 ${operation} network error: ${err instanceof Error ? err.message : 'unreachable'}`,
        503,
        true
      );
    }

    if (!response.ok) {
      throw classifyHttpError('GO54', response.status, operation);
    }

    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      throw new RegistrarAdapterError('REGISTRAR_API_ERROR', `GO54 ${operation} returned non-JSON response.`, 502, false);
    }
    if (body.error && typeof body.error === 'string') {
      const lower = body.error.toLowerCase();
      if (lower.includes('auth') || lower.includes('token') || lower.includes('invalid username')) {
        throw new RegistrarAdapterError('REGISTRAR_AUTH_FAILED', `GO54 authentication failed: ${body.error}`, 502, false);
      }
      if (lower.includes('rate limit') || lower.includes('too many')) {
        throw new RegistrarAdapterError('REGISTRAR_RATE_LIMITED', `GO54 rate limit reached: ${body.error}`, 429, true);
      }
      throw new RegistrarAdapterError('REGISTRAR_API_ERROR', `GO54 ${operation} error: ${body.error}`, 502, false);
    }
    return body as T;
  }

  async checkAvailability(domainName: string): Promise<DomainAvailabilityResult> {
    const clean = domainName.trim().toLowerCase().replace(/\.$/, '');
    const parts = clean.split('.');
    if (parts.length < 2) {
      throw new RegistrarAdapterError('DOMAIN_INVALID', `Invalid domain '${domainName}'.`, 400, false);
    }
    const sld = parts[0];
    const tld = `.${parts.slice(1).join('.')}`;
    const form = new URLSearchParams();
    form.set('searchTerm', sld);
    form.set('punnyCodeSearchTerm', sld);
    form.set('tldsToInclude[0]', tld);
    form.set('isIdnDomain', clean.includes('xn--') ? 'true' : 'false');
    form.set('premiumEnabled', 'true');

    const body = await this.requestJson<Record<string, unknown>>('POST', '/domains/lookup', 'checkAvailability', {
      formBody: form
    });

    // WHMCS DomainsReseller lookup returns array or map of results
    const resultsList = Array.isArray(body.results)
      ? (body.results as Record<string, unknown>[])
      : Array.isArray(body)
        ? (body as unknown as Record<string, unknown>[])
        : body[clean] && typeof body[clean] === 'object'
          ? [body[clean] as Record<string, unknown>]
          : [];

    const match = resultsList.find(item => {
      const candidate = String(item.domainName || item.domain || '').toLowerCase();
      return candidate === clean;
    }) ?? resultsList[0];

    const available =
      match?.status === 'available' ||
      match?.isAvailable === true ||
      body.available === true;
    const premium = Boolean(match?.isPremium || match?.premium || body.premium);

    return {
      domainName: clean,
      provider: this.provider,
      available,
      premium,
      currency: typeof match?.currency === 'string' ? match.currency : 'NGN',
      checkedAt: new Date().toISOString()
    };
  }

  async listDnsRecords(domainName: string): Promise<ProviderDnsRecord[]> {
    const clean = domainName.trim().toLowerCase().replace(/\.$/, '');
    const body = await this.requestJson<Record<string, unknown>>(
      'GET',
      `/domains/${encodeURIComponent(clean)}/dns`,
      'listDnsRecords'
    );

    const rawRecords = Array.isArray(body.dnsrecords)
      ? (body.dnsrecords as Record<string, unknown>[])
      : Array.isArray(body.records)
        ? (body.records as Record<string, unknown>[])
        : [];

    const mapped: ProviderDnsRecord[] = [];
    for (let i = 0; i < rawRecords.length; i += 1) {
      const rec = rawRecords[i];
      const recType = String(rec.type || '').toUpperCase() as DnsRecordType;
      if (!['A', 'AAAA', 'CNAME', 'TXT', 'MX'].includes(recType)) continue;
      const hostRaw = String(rec.hostname || rec.host || '@');
      const valueRaw = String(rec.address || rec.value || '').trim();
      if (!valueRaw) continue;
      mapped.push({
        providerRecordId: String(rec.recid || rec.id || `go54-${recType}-${i}`),
        hostName: normalizeAbsoluteHost(hostRaw, clean),
        recordType: recType,
        recordValue: valueRaw,
        ttlSeconds: Number(rec.ttl) > 0 ? Number(rec.ttl) : 300,
        priority: rec.priority !== undefined ? Number(rec.priority) : undefined
      });
    }
    return mapped;
  }

  private async saveDnsRecords(
    domainName: string,
    records: readonly ProviderDnsRecord[],
    idempotencyKey?: string
  ): Promise<void> {
    const clean = domainName.trim().toLowerCase().replace(/\.$/, '');
    const form = new URLSearchParams();
    form.set('domain', clean);
    records.forEach((rec, idx) => {
      form.set(`dnsrecords[${idx}][hostname]`, normalizeHostRelativeToApex(rec.hostName, clean));
      form.set(`dnsrecords[${idx}][type]`, rec.recordType);
      form.set(`dnsrecords[${idx}][address]`, rec.recordValue);
      form.set(`dnsrecords[${idx}][priority]`, String(rec.priority ?? 'N/A'));
      if (rec.ttlSeconds) {
        form.set(`dnsrecords[${idx}][ttl]`, String(rec.ttlSeconds));
      }
    });

    await this.requestJson<Record<string, unknown>>(
      'POST',
      `/domains/${encodeURIComponent(clean)}/dns`,
      'saveDnsRecords',
      { formBody: form, idempotencyKey }
    );
  }

  async upsertDnsRecord(input: {
    domainName: string;
    hostName: string;
    recordType: DnsRecordType;
    recordValue: string;
    ttlSeconds: number;
    idempotencyKey?: string;
  }): Promise<DnsRecordProvisionResult> {
    if (input.idempotencyKey && this.idempotentResultCache.has(input.idempotencyKey)) {
      return this.idempotentResultCache.get(input.idempotencyKey)!;
    }

    const cleanDomain = input.domainName.trim().toLowerCase().replace(/\.$/, '');
    const absHost = normalizeAbsoluteHost(input.hostName, cleanDomain);
    const existing = await this.listDnsRecords(cleanDomain);

    // Preserve ALL unrelated records verbatim; check if exact record already exists
    const exactMatch = existing.find(
      r =>
        normalizeAbsoluteHost(r.hostName, cleanDomain) === absHost &&
        r.recordType === input.recordType &&
        r.recordValue.trim().toLowerCase() === input.recordValue.trim().toLowerCase()
    );

    if (exactMatch) {
      const result: DnsRecordProvisionResult = {
        provider: this.provider,
        providerRecordId: exactMatch.providerRecordId,
        operationId: `go54-noop-${randomUUID()}`,
        idempotencyKey: input.idempotencyKey,
        action: 'unchanged',
        hostName: absHost,
        recordType: input.recordType,
        recordValue: input.recordValue,
        ttlSeconds: exactMatch.ttlSeconds
      };
      if (input.idempotencyKey) this.idempotentResultCache.set(input.idempotencyKey, result);
      return result;
    }

    const providerRecordId = `go54-${input.recordType.toLowerCase()}-${randomUUID().slice(0, 12)}`;
    const nextRecords: ProviderDnsRecord[] = [
      ...existing,
      {
        providerRecordId,
        hostName: absHost,
        recordType: input.recordType,
        recordValue: input.recordValue,
        ttlSeconds: input.ttlSeconds
      }
    ];

    await this.saveDnsRecords(cleanDomain, nextRecords, input.idempotencyKey);

    const result: DnsRecordProvisionResult = {
      provider: this.provider,
      providerRecordId,
      operationId: `go54-op-${randomUUID()}`,
      idempotencyKey: input.idempotencyKey,
      action: 'created',
      hostName: absHost,
      recordType: input.recordType,
      recordValue: input.recordValue,
      ttlSeconds: input.ttlSeconds
    };
    if (input.idempotencyKey) this.idempotentResultCache.set(input.idempotencyKey, result);
    return result;
  }

  async deleteDnsRecord(input: {
    domainName: string;
    hostName: string;
    recordType: DnsRecordType;
    recordValue: string;
    providerRecordId?: string;
    idempotencyKey?: string;
  }): Promise<DnsRecordDeleteResult> {
    const cleanDomain = input.domainName.trim().toLowerCase().replace(/\.$/, '');
    const absHost = normalizeAbsoluteHost(input.hostName, cleanDomain);
    const existing = await this.listDnsRecords(cleanDomain);

    const remaining = existing.filter(
      r =>
        !(
          normalizeAbsoluteHost(r.hostName, cleanDomain) === absHost &&
          r.recordType === input.recordType &&
          r.recordValue.trim().toLowerCase() === input.recordValue.trim().toLowerCase()
        )
    );

    const deleted = remaining.length < existing.length;
    if (deleted) {
      await this.saveDnsRecords(cleanDomain, remaining, input.idempotencyKey);
    }

    return {
      provider: this.provider,
      deleted,
      providerRecordId: input.providerRecordId,
      operationId: `go54-del-${randomUUID()}`,
      hostName: absHost,
      recordType: input.recordType,
      recordValue: input.recordValue
    };
  }

  async getNameservers(domainName: string): Promise<NameserverInspectionResult> {
    const clean = domainName.trim().toLowerCase().replace(/\.$/, '');
    const body = await this.requestJson<Record<string, unknown>>(
      'GET',
      `/domains/${encodeURIComponent(clean)}/nameservers`,
      'getNameservers'
    );
    const ns: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const val = body[`ns${i}`];
      if (typeof val === 'string' && val.trim()) ns.push(val.trim().toLowerCase());
    }
    if (Array.isArray(body.nameservers)) {
      for (const item of body.nameservers) {
        if (typeof item === 'string' && item.trim() && !ns.includes(item.trim().toLowerCase())) {
          ns.push(item.trim().toLowerCase());
        }
      }
    }
    return {
      provider: this.provider,
      domainName: clean,
      nameservers: ns,
      checkedAt: new Date().toISOString()
    };
  }

  async updateNameservers(input: {
    domainName: string;
    nameservers: readonly string[];
    authorization: NameserverChangeAuthorization;
    idempotencyKey?: string;
  }): Promise<{ provider: RegistrarProviderId; domainName: string; nameservers: readonly string[]; operationId: string }> {
    if (
      !input.authorization?.explicitOptIn ||
      !input.authorization.approvalId?.trim() ||
      !input.authorization.authorizedBy?.trim()
    ) {
      throw new RegistrarAdapterError(
        'NAMESERVER_CHANGE_UNAUTHORIZED',
        'Nameserver updates are prohibited without explicit separate approvalId and authorizedBy confirmation.',
        403,
        false
      );
    }
    if (input.nameservers.length < 2 || input.nameservers.length > 5) {
      throw new RegistrarAdapterError('DOMAIN_INVALID', 'Between 2 and 5 nameservers are required.', 400, false);
    }
    const clean = input.domainName.trim().toLowerCase().replace(/\.$/, '');
    const form = new URLSearchParams();
    form.set('domain', clean);
    input.nameservers.forEach((ns, idx) => {
      form.set(`ns${idx + 1}`, ns.trim().toLowerCase());
    });

    await this.requestJson<Record<string, unknown>>(
      'POST',
      `/domains/${encodeURIComponent(clean)}/nameservers`,
      'updateNameservers',
      { formBody: form, idempotencyKey: input.idempotencyKey }
    );

    return {
      provider: this.provider,
      domainName: clean,
      nameservers: input.nameservers.map(ns => ns.trim().toLowerCase()),
      operationId: `go54-ns-${randomUUID()}`
    };
  }
}

// -----------------------------------------------------------------------------
// 2. Go45 Adapter — Explicitly Unverified / Fail-Closed (NEVER fabricates APIs)
// -----------------------------------------------------------------------------

export class Go45RegistrarAdapter implements DomainRegistrarAdapter {
  readonly provider = 'go45' as const;
  readonly apiVersion = 'unverified';
  readonly capabilities: RegistrarCapabilities = {
    officialApiVerified: false,
    domainAvailability: false,
    domainRegistration: false,
    dnsZoneRead: false,
    dnsZoneWrite: false,
    nameserverInspection: false,
    nameserverUpdate: false,
    sandboxAvailable: false,
    documentationUrl: null,
    notes:
      'No independent official Go45 domain registrar API specification has been verified. Use GO54 (WhoGoHost) if GO54 was intended, or select external_dns with manual/delegated DNS.'
  };

  private failClosed(operation: string): never {
    throw new RegistrarAdapterError(
      'PROVIDER_API_UNVERIFIED',
      `Go45 registrar operation '${operation}' is unavailable: no verified official Go45 registrar API specification exists. If you meant GO54 (WhoGoHost), select registrarProvider='go54'; otherwise use 'external_dns' with manual DNS setup.`,
      501,
      false,
      {
        provider: 'go45',
        officialApiVerified: false,
        recommendedAlternatives: ['go54', 'external_dns']
      }
    );
  }

  async checkAvailability(_domainName: string): Promise<DomainAvailabilityResult> {
    this.failClosed('checkAvailability');
  }

  async listDnsRecords(_domainName: string): Promise<ProviderDnsRecord[]> {
    this.failClosed('listDnsRecords');
  }

  async upsertDnsRecord(_input: {
    domainName: string;
    hostName: string;
    recordType: DnsRecordType;
    recordValue: string;
    ttlSeconds: number;
    idempotencyKey?: string;
  }): Promise<DnsRecordProvisionResult> {
    this.failClosed('upsertDnsRecord');
  }

  async deleteDnsRecord(_input: {
    domainName: string;
    hostName: string;
    recordType: DnsRecordType;
    recordValue: string;
    providerRecordId?: string;
    idempotencyKey?: string;
  }): Promise<DnsRecordDeleteResult> {
    this.failClosed('deleteDnsRecord');
  }

  async getNameservers(_domainName: string): Promise<NameserverInspectionResult> {
    this.failClosed('getNameservers');
  }

  async updateNameservers(_input: {
    domainName: string;
    nameservers: readonly string[];
    authorization: NameserverChangeAuthorization;
    idempotencyKey?: string;
  }): Promise<never> {
    this.failClosed('updateNameservers');
  }
}

// -----------------------------------------------------------------------------
// 3. Cloudflare, Namecheap, Google Cloud Domains (Explicit Opt-In Only)
// -----------------------------------------------------------------------------

export class CloudflareRegistrarAdapter implements DomainRegistrarAdapter {
  readonly provider = 'cloudflare' as const;
  readonly apiVersion = 'v4';
  readonly capabilities: RegistrarCapabilities = {
    officialApiVerified: true,
    domainAvailability: true,
    domainRegistration: false,
    dnsZoneRead: true,
    dnsZoneWrite: true,
    nameserverInspection: true,
    nameserverUpdate: false,
    sandboxAvailable: false,
    documentationUrl: 'https://developers.cloudflare.com/api/',
    notes: 'Optional external DNS/registrar adapter. Never used as default unless explicitly selected.'
  };

  constructor(
    private readonly config: {
      apiToken?: string;
      accountId?: string;
      zoneId?: string;
    } = {
      apiToken: process.env.CLOUDFLARE_API_TOKEN,
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      zoneId: process.env.CLOUDFLARE_ZONE_ID
    },
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private assertConfigured(): { apiToken: string; accountId: string } {
    if (!this.config.apiToken?.trim() || !this.config.accountId?.trim()) {
      throw new RegistrarAdapterError(
        'REGISTRAR_NOT_CONFIGURED',
        'Cloudflare registrar credentials (CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID) are not configured.',
        503
      );
    }
    return {
      apiToken: this.config.apiToken.trim(),
      accountId: this.config.accountId.trim()
    };
  }

  async checkAvailability(domainName: string): Promise<DomainAvailabilityResult> {
    const { apiToken, accountId } = this.assertConfigured();
    const response = await this.fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/registrar/domains/${encodeURIComponent(domainName)}`,
      {
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(10_000)
      }
    );
    if (!response.ok) {
      throw classifyHttpError('Cloudflare', response.status, 'checkAvailability');
    }
    const body = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      result?: { available?: boolean; premium?: boolean };
    };
    if (body.success === false) {
      throw new RegistrarAdapterError('REGISTRAR_API_ERROR', 'Cloudflare domain availability lookup failed.', 502);
    }
    return {
      domainName,
      provider: this.provider,
      available: Boolean(body.result?.available),
      premium: Boolean(body.result?.premium),
      checkedAt: new Date().toISOString()
    };
  }

  async listDnsRecords(): Promise<ProviderDnsRecord[]> {
    const { apiToken } = this.assertConfigured();
    if (!this.config.zoneId?.trim()) {
      throw new RegistrarAdapterError('REGISTRAR_NOT_CONFIGURED', 'CLOUDFLARE_ZONE_ID is required for DNS operations.', 503);
    }
    const response = await this.fetchImpl(
      `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(this.config.zoneId.trim())}/dns_records`,
      {
        headers: { Authorization: `Bearer ${apiToken}` },
        signal: AbortSignal.timeout(10_000)
      }
    );
    if (!response.ok) {
      throw classifyHttpError('Cloudflare', response.status, 'listDnsRecords');
    }
    const body = (await response.json().catch(() => ({}))) as {
      success?: boolean;
      result?: Array<{ id?: string; name?: string; type?: string; content?: string; ttl?: number }>;
    };
    if (body.success === false || !Array.isArray(body.result)) {
      throw new RegistrarAdapterError('REGISTRAR_API_ERROR', 'Cloudflare DNS list failed.', 502);
    }
    return body.result
      .filter(r => ['A', 'AAAA', 'CNAME', 'TXT', 'MX'].includes(String(r.type || '').toUpperCase()))
      .map(r => ({
        providerRecordId: String(r.id || ''),
        hostName: String(r.name || '').toLowerCase(),
        recordType: String(r.type || '').toUpperCase() as DnsRecordType,
        recordValue: String(r.content || ''),
        ttlSeconds: Number(r.ttl) || 300
      }));
  }

  async upsertDnsRecord(input: {
    domainName: string;
    hostName: string;
    recordType: DnsRecordType;
    recordValue: string;
    ttlSeconds: number;
    idempotencyKey?: string;
  }): Promise<DnsRecordProvisionResult> {
    const { apiToken } = this.assertConfigured();
    if (!this.config.zoneId?.trim()) {
      throw new RegistrarAdapterError('REGISTRAR_NOT_CONFIGURED', 'CLOUDFLARE_ZONE_ID is required for DNS operations.', 503);
    }
    const response = await this.fetchImpl(
      `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(this.config.zoneId.trim())}/dns_records`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          type: input.recordType,
          name: input.hostName,
          content: input.recordValue,
          ttl: input.ttlSeconds,
          proxied: false
        }),
        signal: AbortSignal.timeout(10_000)
      }
    );
    if (!response.ok) {
      throw classifyHttpError('Cloudflare', response.status, 'upsertDnsRecord');
    }
    const body = (await response.json().catch(() => ({}))) as { success?: boolean; result?: { id?: string } };
    if (body.success === false || !body.result?.id) {
      throw new RegistrarAdapterError('REGISTRAR_API_ERROR', 'Cloudflare DNS record provisioning failed.', 502);
    }
    return {
      provider: this.provider,
      providerRecordId: body.result.id,
      operationId: `cf-${body.result.id}`,
      idempotencyKey: input.idempotencyKey,
      action: 'created',
      hostName: input.hostName,
      recordType: input.recordType,
      recordValue: input.recordValue,
      ttlSeconds: input.ttlSeconds
    };
  }

  async deleteDnsRecord(input: {
    domainName: string;
    hostName: string;
    recordType: DnsRecordType;
    recordValue: string;
    providerRecordId?: string;
  }): Promise<DnsRecordDeleteResult> {
    const { apiToken } = this.assertConfigured();
    if (!this.config.zoneId?.trim()) {
      throw new RegistrarAdapterError('REGISTRAR_NOT_CONFIGURED', 'CLOUDFLARE_ZONE_ID is required for DNS operations.', 503);
    }
    if (!input.providerRecordId) {
      throw new RegistrarAdapterError('REGISTRAR_API_ERROR', 'providerRecordId is required to delete Cloudflare DNS record.', 400);
    }
    const response = await this.fetchImpl(
      `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(this.config.zoneId.trim())}/dns_records/${encodeURIComponent(input.providerRecordId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${apiToken}` },
        signal: AbortSignal.timeout(10_000)
      }
    );
    if (!response.ok) {
      throw classifyHttpError('Cloudflare', response.status, 'deleteDnsRecord');
    }
    return {
      provider: this.provider,
      deleted: true,
      providerRecordId: input.providerRecordId,
      operationId: `cf-del-${randomUUID()}`,
      hostName: input.hostName,
      recordType: input.recordType,
      recordValue: input.recordValue
    };
  }
}

export class NamecheapRegistrarAdapter implements DomainRegistrarAdapter {
  readonly provider = 'namecheap' as const;
  readonly apiVersion = 'xml-v1';
  readonly capabilities: RegistrarCapabilities = {
    officialApiVerified: true,
    domainAvailability: true,
    domainRegistration: false,
    dnsZoneRead: false,
    dnsZoneWrite: true,
    nameserverInspection: false,
    nameserverUpdate: false,
    sandboxAvailable: true,
    documentationUrl: 'https://www.namecheap.com/support/api/intro/',
    notes: 'Optional Namecheap XML API adapter.'
  };

  constructor(
    private readonly config: {
      apiUser?: string;
      apiKey?: string;
      clientIp?: string;
      endpoint?: string;
    } = {
      apiUser: process.env.NAMECHEAP_API_USER,
      apiKey: process.env.NAMECHEAP_API_KEY,
      clientIp: process.env.NAMECHEAP_CLIENT_IP,
      endpoint: process.env.NAMECHEAP_API_ENDPOINT || 'https://api.namecheap.com/xml.response'
    },
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private assertConfigured(): { apiUser: string; apiKey: string; clientIp: string; endpoint: string } {
    if (!this.config.apiUser?.trim() || !this.config.apiKey?.trim() || !this.config.clientIp?.trim()) {
      throw new RegistrarAdapterError(
        'REGISTRAR_NOT_CONFIGURED',
        'Namecheap registrar credentials (NAMECHEAP_API_USER, NAMECHEAP_API_KEY, NAMECHEAP_CLIENT_IP) are not configured.',
        503
      );
    }
    return {
      apiUser: this.config.apiUser.trim(),
      apiKey: this.config.apiKey.trim(),
      clientIp: this.config.clientIp.trim(),
      endpoint: this.config.endpoint || 'https://api.namecheap.com/xml.response'
    };
  }

  async checkAvailability(domainName: string): Promise<DomainAvailabilityResult> {
    const { apiUser, apiKey, clientIp, endpoint } = this.assertConfigured();
    const url = new URL(endpoint);
    url.searchParams.set('ApiUser', apiUser);
    url.searchParams.set('ApiKey', apiKey);
    url.searchParams.set('UserName', apiUser);
    url.searchParams.set('ClientIp', clientIp);
    url.searchParams.set('Command', 'namecheap.domains.check');
    url.searchParams.set('DomainList', domainName);

    const response = await this.fetchImpl(url.toString(), { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      throw classifyHttpError('Namecheap', response.status, 'checkAvailability');
    }
    const xml = await response.text();
    if (!xml.includes('Status="OK"')) {
      throw new RegistrarAdapterError('REGISTRAR_API_ERROR', 'Namecheap availability check failed.', 502);
    }
    const available = /Available="true"/i.test(xml);
    const premium = /IsPremiumName="true"/i.test(xml);
    return {
      domainName,
      provider: this.provider,
      available,
      premium,
      checkedAt: new Date().toISOString()
    };
  }

  async upsertDnsRecord(input: {
    domainName: string;
    hostName: string;
    recordType: DnsRecordType;
    recordValue: string;
    ttlSeconds: number;
  }): Promise<DnsRecordProvisionResult> {
    const { apiUser, apiKey, clientIp, endpoint } = this.assertConfigured();
    const parts = input.domainName.split('.');
    if (parts.length < 2) {
      throw new RegistrarAdapterError('DOMAIN_INVALID', 'Invalid domain name for Namecheap DNS.', 400);
    }
    const sld = parts.slice(0, -1).join('.');
    const tld = parts[parts.length - 1];
    const url = new URL(endpoint);
    url.searchParams.set('ApiUser', apiUser);
    url.searchParams.set('ApiKey', apiKey);
    url.searchParams.set('UserName', apiUser);
    url.searchParams.set('ClientIp', clientIp);
    url.searchParams.set('Command', 'namecheap.domains.dns.setHosts');
    url.searchParams.set('SLD', sld);
    url.searchParams.set('TLD', tld);
    url.searchParams.set('HostName1', input.hostName);
    url.searchParams.set('RecordType1', input.recordType);
    url.searchParams.set('Address1', input.recordValue);
    url.searchParams.set('TTL1', String(input.ttlSeconds));

    const response = await this.fetchImpl(url.toString(), { method: 'POST', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      throw classifyHttpError('Namecheap', response.status, 'upsertDnsRecord');
    }
    const xml = await response.text();
    if (!xml.includes('Status="OK"')) {
      throw new RegistrarAdapterError('REGISTRAR_API_ERROR', 'Namecheap DNS record update failed.', 502);
    }
    return {
      provider: this.provider,
      providerRecordId: `nc:${sld}.${tld}:${input.recordType}:${input.hostName}`,
      operationId: `nc-op-${randomUUID()}`,
      action: 'created',
      hostName: input.hostName,
      recordType: input.recordType,
      recordValue: input.recordValue,
      ttlSeconds: input.ttlSeconds
    };
  }
}

export class GoogleCloudDomainsAdapter implements DomainRegistrarAdapter {
  readonly provider = 'google_cloud_domains' as const;
  readonly apiVersion = 'v1';
  readonly capabilities: RegistrarCapabilities = {
    officialApiVerified: true,
    domainAvailability: true,
    domainRegistration: true,
    dnsZoneRead: true,
    dnsZoneWrite: true,
    nameserverInspection: true,
    nameserverUpdate: false,
    sandboxAvailable: false,
    documentationUrl: 'https://cloud.google.com/domains/docs/reference/rest',
    notes: 'Google Cloud Domains & Cloud DNS adapter (requires explicit GCP_PROJECT_ID and Cloud DNS managed zone).'
  };

  constructor(
    private readonly config: {
      projectId?: string;
      accessToken?: string;
      managedZone?: string;
    } = {
      projectId: process.env.GCP_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT,
      accessToken: process.env.GCP_DOMAINS_ACCESS_TOKEN,
      managedZone: process.env.GCP_CLOUD_DNS_ZONE
    },
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private assertConfigured(): { projectId: string; accessToken: string } {
    if (!this.config.projectId?.trim() || !this.config.accessToken?.trim()) {
      throw new RegistrarAdapterError(
        'REGISTRAR_NOT_CONFIGURED',
        'Google Cloud Domains credentials (GCP_PROJECT_ID and GCP_DOMAINS_ACCESS_TOKEN) are not configured.',
        503
      );
    }
    return {
      projectId: this.config.projectId.trim(),
      accessToken: this.config.accessToken.trim()
    };
  }

  async checkAvailability(domainName: string): Promise<DomainAvailabilityResult> {
    const { projectId, accessToken } = this.assertConfigured();
    const response = await this.fetchImpl(
      `https://domains.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/global/registrations:retrieveRegisterParameters?domainName=${encodeURIComponent(domainName)}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10_000)
      }
    );
    if (!response.ok) {
      throw classifyHttpError('Google Cloud Domains', response.status, 'checkAvailability');
    }
    const body = (await response.json().catch(() => ({}))) as {
      registerParameters?: { availability?: string };
    };
    return {
      domainName,
      provider: this.provider,
      available: body.registerParameters?.availability === 'AVAILABLE',
      checkedAt: new Date().toISOString()
    };
  }

  async listDnsRecords(): Promise<ProviderDnsRecord[]> {
    const { projectId, accessToken } = this.assertConfigured();
    if (!this.config.managedZone?.trim()) {
      throw new RegistrarAdapterError('REGISTRAR_NOT_CONFIGURED', 'GCP_CLOUD_DNS_ZONE is required for Cloud DNS.', 503);
    }
    const response = await this.fetchImpl(
      `https://dns.googleapis.com/dns/v1/projects/${encodeURIComponent(projectId)}/managedZones/${encodeURIComponent(this.config.managedZone.trim())}/rrsets`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10_000)
      }
    );
    if (!response.ok) {
      throw classifyHttpError('Google Cloud DNS', response.status, 'listDnsRecords');
    }
    const body = (await response.json().catch(() => ({}))) as {
      rrsets?: Array<{ name?: string; type?: string; ttl?: number; rrdatas?: string[] }>;
    };
    const records: ProviderDnsRecord[] = [];
    for (const rrset of body.rrsets ?? []) {
      const recType = String(rrset.type || '').toUpperCase() as DnsRecordType;
      if (!['A', 'AAAA', 'CNAME', 'TXT', 'MX'].includes(recType)) continue;
      for (const val of rrset.rrdatas ?? []) {
        records.push({
          providerRecordId: `gcpdns:${rrset.name}:${recType}`,
          hostName: String(rrset.name || '').replace(/\.$/, '').toLowerCase(),
          recordType: recType,
          recordValue: val.replace(/^"|"$/g, ''),
          ttlSeconds: Number(rrset.ttl) || 300
        });
      }
    }
    return records;
  }

  async upsertDnsRecord(input: {
    domainName: string;
    hostName: string;
    recordType: DnsRecordType;
    recordValue: string;
    ttlSeconds: number;
    idempotencyKey?: string;
  }): Promise<DnsRecordProvisionResult> {
    const { projectId, accessToken } = this.assertConfigured();
    if (!this.config.managedZone?.trim()) {
      throw new RegistrarAdapterError('REGISTRAR_NOT_CONFIGURED', 'GCP_CLOUD_DNS_ZONE is required for Cloud DNS.', 503);
    }
    const fqdn = input.hostName.endsWith('.') ? input.hostName : `${input.hostName}.`;
    const response = await this.fetchImpl(
      `https://dns.googleapis.com/dns/v1/projects/${encodeURIComponent(projectId)}/managedZones/${encodeURIComponent(this.config.managedZone.trim())}/changes`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          additions: [
            {
              name: fqdn,
              type: input.recordType,
              ttl: input.ttlSeconds,
              rrdatas: [input.recordType === 'TXT' ? `"${input.recordValue}"` : input.recordValue]
            }
          ]
        }),
        signal: AbortSignal.timeout(10_000)
      }
    );
    if (!response.ok) {
      throw classifyHttpError('Google Cloud DNS', response.status, 'upsertDnsRecord');
    }
    const body = (await response.json().catch(() => ({}))) as { id?: string };
    return {
      provider: this.provider,
      providerRecordId: body.id || `gcpdns:${fqdn}:${input.recordType}`,
      operationId: `gcpdns-${body.id || randomUUID()}`,
      idempotencyKey: input.idempotencyKey,
      action: 'created',
      hostName: input.hostName,
      recordType: input.recordType,
      recordValue: input.recordValue,
      ttlSeconds: input.ttlSeconds
    };
  }
}

export function createDefaultRegistrarAdapters(): Partial<Record<RegistrarProviderId, DomainRegistrarAdapter>> {
  return {
    go54: new Go54RegistrarAdapter(),
    go45: new Go45RegistrarAdapter(),
    cloudflare: new CloudflareRegistrarAdapter(),
    namecheap: new NamecheapRegistrarAdapter(),
    google_cloud_domains: new GoogleCloudDomainsAdapter()
  };
}

export function getRegistrarCapabilityMatrix(): Record<RegistrarProviderId, RegistrarCapabilities> {
  const defaults = createDefaultRegistrarAdapters();
  return {
    go54: defaults.go54!.capabilities,
    go45: defaults.go45!.capabilities,
    cloudflare: defaults.cloudflare!.capabilities,
    namecheap: defaults.namecheap!.capabilities,
    google_cloud_domains: defaults.google_cloud_domains!.capabilities,
    external_dns: {
      officialApiVerified: true,
      domainAvailability: false,
      domainRegistration: false,
      dnsZoneRead: false,
      dnsZoneWrite: false,
      nameserverInspection: false,
      nameserverUpdate: false,
      sandboxAvailable: false,
      documentationUrl: null,
      notes: 'Customer-managed external DNS. Platform generates exact TXT/CNAME/A/AAAA instructions and verifies independently from public DNS + TLS.'
    }
  };
}
