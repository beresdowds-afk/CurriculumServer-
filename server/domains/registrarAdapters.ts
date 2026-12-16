import { resolveTxt } from 'node:dns/promises';

export type RegistrarProviderId = 'cloudflare' | 'namecheap' | 'google_cloud_domains' | 'external_dns';

export interface DomainAvailabilityResult {
  domainName: string;
  provider: RegistrarProviderId;
  available: boolean;
  premium?: boolean;
  priceMinor?: number;
  currency?: string;
  checkedAt: string;
}

export interface DnsRecordProvisionResult {
  provider: RegistrarProviderId;
  providerRecordId: string;
  hostName: string;
  recordType: 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX';
  recordValue: string;
  ttlSeconds: number;
}

export interface DomainRegistrarAdapter {
  readonly provider: RegistrarProviderId;
  readonly apiVersion: string;
  checkAvailability(domainName: string): Promise<DomainAvailabilityResult>;
  upsertDnsRecord(input: {
    domainName: string;
    hostName: string;
    recordType: 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX';
    recordValue: string;
    ttlSeconds: number;
  }): Promise<DnsRecordProvisionResult>;
}

export type DnsTxtResolver = (hostName: string) => Promise<string[]>;

export class RegistrarAdapterError extends Error {
  constructor(
    public readonly code: 'REGISTRAR_NOT_CONFIGURED' | 'REGISTRAR_API_ERROR' | 'DOMAIN_INVALID',
    message: string,
    public readonly httpStatus = 503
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

export class CloudflareRegistrarAdapter implements DomainRegistrarAdapter {
  readonly provider = 'cloudflare' as const;
  readonly apiVersion = 'v4';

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
    const body = await response.json().catch(() => ({})) as {
      success?: boolean;
      result?: { available?: boolean; premium?: boolean };
    };
    if (!response.ok || body.success === false) {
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

  async upsertDnsRecord(input: {
    domainName: string;
    hostName: string;
    recordType: 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX';
    recordValue: string;
    ttlSeconds: number;
  }): Promise<DnsRecordProvisionResult> {
    const { apiToken } = this.assertConfigured();
    const zoneId = this.config.zoneId?.trim();
    if (!zoneId) {
      throw new RegistrarAdapterError('REGISTRAR_NOT_CONFIGURED', 'CLOUDFLARE_ZONE_ID is required to provision DNS records.', 503);
    }
    const response = await this.fetchImpl(
      `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records`,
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
          ttl: input.ttlSeconds
        }),
        signal: AbortSignal.timeout(10_000)
      }
    );
    const body = await response.json().catch(() => ({})) as { result?: { id?: string | number } };
    if (!response.ok || !body.result?.id) {
      throw new RegistrarAdapterError('REGISTRAR_API_ERROR', 'Cloudflare DNS record provisioning failed.', 502);
    }
    return {
      provider: this.provider,
      providerRecordId: String(body.result.id),
      hostName: input.hostName,
      recordType: input.recordType,
      recordValue: input.recordValue,
      ttlSeconds: input.ttlSeconds
    };
  }
}

export class NamecheapRegistrarAdapter implements DomainRegistrarAdapter {
  readonly provider = 'namecheap' as const;
  readonly apiVersion = 'xml-v1';

  constructor(
    private readonly config: {
      apiUser?: string;
      apiKey?: string;
      clientIp?: string;
    } = {
      apiUser: process.env.NAMECHEAP_API_USER,
      apiKey: process.env.NAMECHEAP_API_KEY,
      clientIp: process.env.NAMECHEAP_CLIENT_IP
    },
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private assertConfigured(): { apiUser: string; apiKey: string; clientIp: string } {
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
      clientIp: this.config.clientIp.trim()
    };
  }

  async checkAvailability(domainName: string): Promise<DomainAvailabilityResult> {
    const { apiUser, apiKey, clientIp } = this.assertConfigured();
    const url = new URL('https://api.namecheap.com/xml.response');
    url.searchParams.set('ApiUser', apiUser);
    url.searchParams.set('ApiKey', apiKey);
    url.searchParams.set('UserName', apiUser);
    url.searchParams.set('ClientIp', clientIp);
    url.searchParams.set('Command', 'namecheap.domains.check');
    url.searchParams.set('DomainList', domainName);

    const response = await this.fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    const text = await response.text();
    if (!response.ok || !text.includes('Status="OK"')) {
      throw new RegistrarAdapterError('REGISTRAR_API_ERROR', 'Namecheap domain availability lookup failed.', 502);
    }
    const available = /Available="true"/i.test(text);
    const premium = /IsPremiumName="true"/i.test(text);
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
    recordType: 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX';
    recordValue: string;
    ttlSeconds: number;
  }): Promise<DnsRecordProvisionResult> {
    const { apiUser, apiKey, clientIp } = this.assertConfigured();
    const parts = input.domainName.split('.');
    if (parts.length < 2) {
      throw new RegistrarAdapterError('DOMAIN_INVALID', 'Invalid domain name for Namecheap DNS.', 400);
    }
    const sld = parts.slice(0, -1).join('.');
    const tld = parts[parts.length - 1];
    const url = new URL('https://api.namecheap.com/xml.response');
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

    const response = await this.fetchImpl(url, { method: 'POST', signal: AbortSignal.timeout(10_000) });
    const text = await response.text();
    if (!response.ok || !text.includes('Status="OK"')) {
      throw new RegistrarAdapterError('REGISTRAR_API_ERROR', 'Namecheap DNS update failed.', 502);
    }
    return {
      provider: this.provider,
      providerRecordId: `nc-${sld}-${tld}-${input.recordType}`,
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

  constructor(
    private readonly config: {
      projectId?: string;
      accessToken?: string;
    } = {
      projectId: process.env.GCP_DOMAINS_PROJECT_ID || process.env.GCP_PROJECT_ID,
      accessToken: process.env.GCP_DOMAINS_ACCESS_TOKEN
    },
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  private assertConfigured(): { projectId: string; accessToken: string } {
    if (!this.config.projectId?.trim() || !this.config.accessToken?.trim()) {
      throw new RegistrarAdapterError(
        'REGISTRAR_NOT_CONFIGURED',
        'Google Cloud Domains credentials (GCP_DOMAINS_PROJECT_ID and GCP_DOMAINS_ACCESS_TOKEN) are not configured.',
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
    const url = `https://domains.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/global/registrations:retrieveRegisterParameters?domainName=${encodeURIComponent(domainName)}`;
    const response = await this.fetchImpl(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000)
    });
    const body = await response.json().catch(() => ({})) as {
      registerParameters?: {
        availability?: string;
        yearlyPrice?: { currencyCode?: string; units?: string | number };
      };
    };
    if (!response.ok || !body.registerParameters) {
      throw new RegistrarAdapterError('REGISTRAR_API_ERROR', 'Google Cloud Domains availability lookup failed.', 502);
    }
    return {
      domainName,
      provider: this.provider,
      available: body.registerParameters.availability === 'AVAILABLE',
      currency: body.registerParameters.yearlyPrice?.currencyCode,
      priceMinor: body.registerParameters.yearlyPrice?.units
        ? Number(body.registerParameters.yearlyPrice.units) * 100
        : undefined,
      checkedAt: new Date().toISOString()
    };
  }

  async upsertDnsRecord(_input: {
    domainName: string;
    hostName: string;
    recordType: 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX';
    recordValue: string;
    ttlSeconds: number;
  }): Promise<DnsRecordProvisionResult> {
    this.assertConfigured();
    throw new RegistrarAdapterError(
      'REGISTRAR_NOT_CONFIGURED',
      'Automated Cloud DNS zone mutation requires a bound Cloud DNS managed zone configuration.',
      503
    );
  }
}

export function createDefaultRegistrarAdapters(): Record<
  Exclude<RegistrarProviderId, 'external_dns'>,
  DomainRegistrarAdapter
> {
  return {
    cloudflare: new CloudflareRegistrarAdapter(),
    namecheap: new NamecheapRegistrarAdapter(),
    google_cloud_domains: new GoogleCloudDomainsAdapter()
  };
}
