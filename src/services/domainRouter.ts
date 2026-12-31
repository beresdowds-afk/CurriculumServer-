export type ActiveApplicationType = 'curriculum_server' | 'curriculum_flow' | 'instance_homepage';
export type BuildLockedApplicationType = 'curriculum_server' | 'curriculum_flow' | null;
export type SchoolInstanceOriginApp = 'curriculum_server' | 'curriculum_flow';

const ALLOWED_INSTANCE_ORIGINS: ReadonlySet<SchoolInstanceOriginApp> = new Set([
  'curriculum_server',
  'curriculum_flow'
]);

const INSTANCE_RETURN_ORIGIN_STORAGE_KEY = 'cs_instance_return_origin';

export const CANONICAL_ORIGINS = {
  SERVER: 'https://curriculumserver.com.ng',
  FLOW: 'https://curriculumflow.com.ng'
} as const;

export const CANONICAL_LANDING_URLS = {
  SERVER: 'https://curriculumserver.com.ng/',
  FLOW: 'https://curriculumflow.com.ng/'
} as const;

export const CANONICAL_TEACHERS_SUITE_AUTH_URL =
  'https://curriculumflow.com.ng/#/teachers-suite-auth' as const;

export function getCanonicalApplicationUrl(app: 'curriculum_server' | 'curriculum_flow'): string {
  return app === 'curriculum_server' ? CANONICAL_LANDING_URLS.SERVER : CANONICAL_LANDING_URLS.FLOW;
}

/**
 * Strictly validates a return-origin parameter against the two approved platform applications.
 * Rejects arbitrary external URLs, hosts, or unapproved values.
 */
export function parseValidatedOriginApp(value: string | null | undefined): SchoolInstanceOriginApp | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (ALLOWED_INSTANCE_ORIGINS.has(normalized as SchoolInstanceOriginApp)) {
    return normalized as SchoolInstanceOriginApp;
  }
  return null;
}

/**
 * Reads and validates the originating application context for a school-instance view
 * from `?from=...` (or sessionStorage fallback for in-session instance transitions).
 */
export function getValidatedInstanceReturnOrigin(search?: string): SchoolInstanceOriginApp | null {
  const effectiveSearch =
    typeof search === 'string'
      ? search
      : typeof window !== 'undefined'
        ? window.location.search
        : '';
  const searchParams = new URLSearchParams(effectiveSearch);
  const fromParam = parseValidatedOriginApp(searchParams.get('from'));
  if (fromParam) {
    return fromParam;
  }

  if (typeof window !== 'undefined' && typeof window.sessionStorage !== 'undefined') {
    try {
      return parseValidatedOriginApp(window.sessionStorage.getItem(INSTANCE_RETURN_ORIGIN_STORAGE_KEY));
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Builds the canonical Curriculum Flow school-instance handoff URL with properly encoded
 * instance ID and optional validated return-origin context.
 */
export function buildSchoolInstanceUrl(
  instanceId: string,
  originApp?: SchoolInstanceOriginApp | null
): string {
  const cleanId = instanceId.trim();
  if (!cleanId) {
    return CANONICAL_LANDING_URLS.FLOW;
  }
  const params = new URLSearchParams();
  params.set('app', 'instance');
  params.set('instance', cleanId);
  const validOrigin = parseValidatedOriginApp(originApp);
  if (validOrigin) {
    params.set('from', validOrigin);
  }
  return `${CANONICAL_ORIGINS.FLOW}/?${params.toString()}`;
}

export const PRODUCTION_DOMAINS = {
  SERVER: ['curriculumserver.com.ng', 'www.curriculumserver.com.ng', 'control.curriculumserver.com.ng'],
  FLOW: [
    'curriculumflow.com',
    'www.curriculumflow.com',
    'curriculumflow.com.ng',
    'www.curriculumflow.com.ng',
    'app.curriculumflow.com.ng'
  ]
};

declare global {
  // Injected at build time by vite.server.config.ts / vite.flow.config.ts
  var __CURRICULUM_APP_IDENTITY__: BuildLockedApplicationType | undefined;
}

export interface DetectApplicationOptions {
  hostname?: string;
  search?: string;
  hash?: string;
  savedApp?: string | null;
  buildIdentity?: BuildLockedApplicationType;
}

export interface SetActiveApplicationOptions {
  originApp?: SchoolInstanceOriginApp;
  hash?: string;
}

/**
 * Returns the immutable build-time application identity for standalone
 * production builds (`curriculum_server` or `curriculum_flow`), or `null`
 * when running in the unified monorepo development/preview build.
 */
export function getBuildLockedApplication(): BuildLockedApplicationType {
  // 1. Vite compile-time define (__CURRICULUM_APP_IDENTITY__)
  if (typeof __CURRICULUM_APP_IDENTITY__ !== 'undefined') {
    if (__CURRICULUM_APP_IDENTITY__ === 'curriculum_server' || __CURRICULUM_APP_IDENTITY__ === 'curriculum_flow') {
      return __CURRICULUM_APP_IDENTITY__;
    }
  }

  // 2. Vite env define (import.meta.env.VITE_APP_IDENTITY)
  const envIdentity = (import.meta as unknown as { env?: Record<string, string | undefined> })?.env?.VITE_APP_IDENTITY;
  if (envIdentity === 'curriculum_server' || envIdentity === 'curriculum_flow') {
    return envIdentity;
  }

  // 3. Document meta / dataset fallback for standalone entry HTML
  if (typeof document !== 'undefined') {
    const docAttr = document.documentElement?.getAttribute('data-app-identity');
    if (docAttr === 'curriculum_server' || docAttr === 'curriculum_flow') {
      return docAttr;
    }
    const metaContent = document.querySelector('meta[name="curriculum-app-identity"]')?.getAttribute('content');
    if (metaContent === 'curriculum_server' || metaContent === 'curriculum_flow') {
      return metaContent;
    }
  }

  return null;
}

/**
 * Explicitly locks the runtime identity on the document/global scope.
 * Called by apps/curriculum-server/src/main.tsx and apps/curriculum-flow/src/main.tsx.
 */
export function lockProductionApplicationIdentity(app: 'curriculum_server' | 'curriculum_flow'): void {
  globalThis.__CURRICULUM_APP_IDENTITY__ = app;
  if (typeof document !== 'undefined') {
    document.documentElement?.setAttribute('data-app-identity', app);
    document.body?.setAttribute('data-app-identity', app);
  }
}

export function isDevelopmentOrPreviewHost(hostname: string): boolean {
  const clean = hostname.toLowerCase();
  return (
    clean === '' ||
    clean === 'localhost' ||
    clean === '127.0.0.1' ||
    clean.endsWith('.run.app') ||
    clean.includes('webcontainer')
  );
}

/**
 * Returns true if the hostname represents a provisioned school tenant subdomain
 * under `curriculumflow.com.ng` (e.g. `greenfield.curriculumflow.com.ng`),
 * excluding the canonical Curriculum Flow apex/www/app hosts.
 */
export function isTenantSubdomainHostname(hostname: string): boolean {
  const clean = hostname.toLowerCase();
  const suffixes = ['.curriculumflow.com.ng', '.curriculumflow.com'];
  for (const suffix of suffixes) {
    if (clean.endsWith(suffix)) {
      const subdomain = clean.slice(0, -suffix.length);
      return Boolean(subdomain && subdomain !== 'www' && subdomain !== 'app');
    }
  }
  return false;
}

function hasExplicitInstanceQueryParams(searchParams: URLSearchParams): boolean {
  const appParam = searchParams.get('app');
  const instanceParam = searchParams.get('instance');
  const domainParam = searchParams.get('domain');
  return Boolean(appParam === 'instance' || (instanceParam && instanceParam.trim()) || (domainParam && domainParam.trim()));
}

/**
 * Resolves the active application.
 *
 * Precedence:
 * 1. Standalone production build identity (`getBuildLockedApplication()`):
 *    - A standalone Curriculum Server build NEVER falls back to Curriculum Flow.
 *    - A standalone Curriculum Flow build NEVER falls back to Curriculum Server,
 *      while supporting explicit shared school-instance query parameters
 *      (`?app=instance&instance=...`), tenant subdomains (`*.curriculumflow.com.ng`),
 *      and custom school domains to resolve to `instance_homepage`.
 * 2. Canonical production domains (`curriculumserver.com.ng`, `curriculumflow.com.ng`).
 * 3. Tenant subdomains (`*.curriculumflow.com.ng`).
 * 4. Explicit tenant instance query parameters.
 */
export function detectActiveApplication(options?: DetectApplicationOptions): ActiveApplicationType {
  const buildIdentity =
    options && 'buildIdentity' in options
      ? options.buildIdentity ?? null
      : getBuildLockedApplication();

  const hasWindow = typeof window !== 'undefined';
  const hostname = (options?.hostname ?? (hasWindow ? window.location.hostname : '')).toLowerCase();
  const search = options?.search ?? (hasWindow ? window.location.search : '');
  const searchParams = new URLSearchParams(search);

  // 1. Standalone production build identity is immutable.
  if (buildIdentity === 'curriculum_server') {
    return 'curriculum_server';
  }

  if (buildIdentity === 'curriculum_flow') {
    // Explicit shared school-instance query params work on canonical Flow hosts as well as preview/run.app hosts
    // (e.g. https://curriculumflow.com.ng/?app=instance&instance=INSTANCE_ID&from=curriculum_server)
    if (hasExplicitInstanceQueryParams(searchParams)) {
      return 'instance_homepage';
    }

    // Canonical Curriculum Flow hosts resolve to Curriculum Flow when no instance view is requested.
    if (PRODUCTION_DOMAINS.FLOW.includes(hostname)) {
      return 'curriculum_flow';
    }

    // Provisioned school tenant subdomains (*.curriculumflow.com.ng) resolve to instance_homepage.
    if (isTenantSubdomainHostname(hostname)) {
      return 'instance_homepage';
    }

    // Custom school domains mapped to Curriculum Flow (not canonical Flow, not canonical Server, not dev/run.app)
    if (
      hostname &&
      !PRODUCTION_DOMAINS.SERVER.includes(hostname) &&
      !isDevelopmentOrPreviewHost(hostname)
    ) {
      return 'instance_homepage';
    }

    // Standalone Curriculum Flow build must never fall back to Curriculum Server.
    return 'curriculum_flow';
  }

  // Non-locked hostname resolution (unit tests / domain inspection):
  // Legacy combined-shell hash and localStorage app-switching have been retired.
  if (!hasWindow && !options) {
    return 'curriculum_flow';
  }

  // 2. Canonical Curriculum Server domains are authoritative.
  if (PRODUCTION_DOMAINS.SERVER.includes(hostname)) {
    return 'curriculum_server';
  }

  // Canonical Curriculum Flow domains support explicit shared school-instance query handoffs.
  if (PRODUCTION_DOMAINS.FLOW.includes(hostname)) {
    if (hasExplicitInstanceQueryParams(searchParams)) {
      return 'instance_homepage';
    }
    return 'curriculum_flow';
  }

  // 3. Preserve the existing tenant-subdomain convention.
  if (isTenantSubdomainHostname(hostname)) {
    return 'instance_homepage';
  }
  if (hostname.endsWith('.curriculumflow.com.ng')) {
    return 'curriculum_flow';
  }

  // 4. Explicit tenant instance preview query parameters.
  if (hasExplicitInstanceQueryParams(searchParams)) {
    return 'instance_homepage';
  }

  // 5. Unknown custom school domains resolve to instance homepages.
  if (hostname && !isDevelopmentOrPreviewHost(hostname)) {
    return 'instance_homepage';
  }

  return 'curriculum_flow';
}

export function getResolvedInstanceParam(search?: string, hostnameOverride?: string): string {
  const effectiveSearch =
    typeof search === 'string'
      ? search
      : typeof window !== 'undefined'
        ? window.location.search
        : '';
  const searchParams = new URLSearchParams(effectiveSearch);
  const instanceParam = (searchParams.get('instance') || searchParams.get('domain') || '').trim();
  if (instanceParam) return instanceParam;

  const hostname = (
    hostnameOverride ?? (typeof window !== 'undefined' ? window.location.hostname : '')
  ).toLowerCase();

  if (isTenantSubdomainHostname(hostname)) {
    return hostname;
  }
  if (
    hostname &&
    !PRODUCTION_DOMAINS.SERVER.includes(hostname) &&
    !PRODUCTION_DOMAINS.FLOW.includes(hostname) &&
    !isDevelopmentOrPreviewHost(hostname)
  ) {
    return hostname;
  }

  if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
    const savedInstance = window.localStorage.getItem('cs_active_instance');
    if (savedInstance) return savedInstance;
  }

  return '';
}

function persistValidatedReturnOrigin(originApp: SchoolInstanceOriginApp | null): void {
  if (typeof window === 'undefined' || typeof window.sessionStorage === 'undefined') return;
  try {
    if (originApp) {
      window.sessionStorage.setItem(INSTANCE_RETURN_ORIGIN_STORAGE_KEY, originApp);
    } else {
      window.sessionStorage.removeItem(INSTANCE_RETURN_ORIGIN_STORAGE_KEY);
    }
  } catch {
    // Ignore restricted storage environments cleanly
  }
}

function normalizeNavigationHash(hash?: string): string {
  const trimmed = (hash ?? '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
}

function getDevPreviewPeerRoute(app: 'curriculum_server' | 'curriculum_flow'): string | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null;
  const hostname = window.location.hostname.toLowerCase();
  if (PRODUCTION_DOMAINS.SERVER.includes(hostname) || PRODUCTION_DOMAINS.FLOW.includes(hostname)) {
    return null;
  }
  const meta = document.querySelector('meta[name="curriculum-preview-routes"]');
  if (!meta) return null;
  const attr = app === 'curriculum_server' ? 'data-server' : 'data-flow';
  const target = (meta.getAttribute(attr) || '').trim();
  if (!target.startsWith('/')) return null;
  return target;
}

export function setActiveApplication(
  app: ActiveApplicationType,
  instanceId?: string,
  options?: SetActiveApplicationOptions
): void {
  if (typeof window === 'undefined') return;

  const buildIdentity = getBuildLockedApplication();
  const hostname = window.location.hostname.toLowerCase();
  const isServerOriginHost = PRODUCTION_DOMAINS.SERVER.includes(hostname);
  const isFlowOriginHost = PRODUCTION_DOMAINS.FLOW.includes(hostname);
  const normalizedHash = normalizeNavigationHash(options?.hash);

  const isCanonicalProductionHost = isServerOriginHost || isFlowOriginHost;

  // Cross-application navigation from canonical production domains or standalone
  // builds navigates to the target application's canonical origin (or same-origin
  // dual-app dev preview route when explicitly served by the local preview host).
  if (
    isCanonicalProductionHost ||
    (buildIdentity === 'curriculum_server' && app !== 'curriculum_server') ||
    (buildIdentity === 'curriculum_flow' && app === 'curriculum_server')
  ) {
    if (app === 'curriculum_server') {
      persistValidatedReturnOrigin(null);
      const previewRoute = getDevPreviewPeerRoute('curriculum_server');
      const targetBase = previewRoute ?? CANONICAL_LANDING_URLS.SERVER;
      window.location.assign(`${targetBase}${normalizedHash}`);
      return;
    }
    if (app === 'curriculum_flow') {
      persistValidatedReturnOrigin(null);
      const previewRoute = getDevPreviewPeerRoute('curriculum_flow');
      const targetBase = previewRoute ?? CANONICAL_LANDING_URLS.FLOW;
      window.location.assign(`${targetBase}${normalizedHash}`);
      return;
    }
    if (app === 'instance_homepage' && (buildIdentity === 'curriculum_server' || isServerOriginHost)) {
      const originApp = parseValidatedOriginApp(options?.originApp) ?? 'curriculum_server';
      const previewFlowRoute = getDevPreviewPeerRoute('curriculum_flow');
      if (previewFlowRoute) {
        const params = new URLSearchParams();
        params.set('app', 'instance');
        if (instanceId?.trim()) params.set('instance', instanceId.trim());
        params.set('from', originApp);
        window.location.assign(`${previewFlowRoute}?${params.toString()}`);
        return;
      }
      const targetUrl = instanceId
        ? buildSchoolInstanceUrl(instanceId, originApp)
        : CANONICAL_LANDING_URLS.FLOW;
      window.location.assign(targetUrl);
      return;
    }
  }

  if (instanceId && typeof window.localStorage !== 'undefined') {
    window.localStorage.setItem('cs_active_instance', instanceId);
  }

  // Preserve in-app Curriculum Flow <-> shared school-instance view transitions.
  const url = new URL(window.location.href);
  url.hash = '';

  const resolvedOriginApp: SchoolInstanceOriginApp | null =
    app === 'instance_homepage'
      ? parseValidatedOriginApp(options?.originApp) ??
        getValidatedInstanceReturnOrigin(url.search) ??
        (buildIdentity === 'curriculum_flow' ? 'curriculum_flow' : null)
      : null;

  if (app === 'curriculum_flow') {
    url.searchParams.delete('app');
    url.searchParams.delete('instance');
    url.searchParams.delete('domain');
    url.searchParams.delete('from');
    persistValidatedReturnOrigin(null);
  } else if (app === 'instance_homepage') {
    url.searchParams.set('app', 'instance');

    if (instanceId) {
      url.searchParams.set('instance', instanceId);
    }
    if (resolvedOriginApp) {
      url.searchParams.set('from', resolvedOriginApp);
      persistValidatedReturnOrigin(resolvedOriginApp);
    }
  } else if (app === 'curriculum_server') {
    persistValidatedReturnOrigin(null);
    window.location.assign(CANONICAL_LANDING_URLS.SERVER);
    return;
  }

  window.history.pushState({}, '', url.toString());

  window.dispatchEvent(
    new CustomEvent('cs_application_switch', {
      detail: { app, instanceId, originApp: resolvedOriginApp }
    })
  );
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
