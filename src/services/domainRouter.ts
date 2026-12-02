export type ActiveApplicationType = 'curriculum_server' | 'curriculum_flow' | 'instance_homepage';
export type BuildLockedApplicationType = 'curriculum_server' | 'curriculum_flow' | null;

export const CANONICAL_ORIGINS = {
  SERVER: 'https://curriculumserver.com.ng',
  FLOW: 'https://curriculumflow.com.ng'
} as const;

export const PRODUCTION_DOMAINS = {
  SERVER: ['curriculumserver.com.ng', 'www.curriculumserver.com.ng', 'control.curriculumserver.com.ng'],
  FLOW: ['curriculumflow.com.ng', 'www.curriculumflow.com.ng', 'app.curriculumflow.com.ng']
};

declare global {
  // Injected at build time by vite.server.config.ts / vite.flow.config.ts
  // eslint-disable-next-line no-var
  var __CURRICULUM_APP_IDENTITY__: BuildLockedApplicationType | undefined;
}

export interface DetectApplicationOptions {
  hostname?: string;
  search?: string;
  hash?: string;
  savedApp?: string | null;
  buildIdentity?: BuildLockedApplicationType;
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
  if (!clean.endsWith('.curriculumflow.com.ng')) {
    return false;
  }
  const subdomain = clean.slice(0, -'.curriculumflow.com.ng'.length);
  return Boolean(subdomain && subdomain !== 'www' && subdomain !== 'app');
}

/**
 * Resolves the active application.
 *
 * Precedence:
 * 1. Standalone production build identity (`getBuildLockedApplication()`):
 *    - A standalone Curriculum Server build NEVER falls back to Curriculum Flow.
 *    - A standalone Curriculum Flow build NEVER falls back to Curriculum Server,
 *      while still allowing tenant subdomains (`*.curriculumflow.com.ng`) and
 *      custom school domains to resolve to `instance_homepage`.
 * 2. Canonical production domains (`curriculumserver.com.ng`, `curriculumflow.com.ng`).
 * 3. Tenant subdomains (`*.curriculumflow.com.ng`).
 * 4. Local development / monorepo preview query, hash and localStorage switching.
 */
export function detectActiveApplication(options?: DetectApplicationOptions): ActiveApplicationType {
  const buildIdentity =
    options && 'buildIdentity' in options
      ? options.buildIdentity ?? null
      : getBuildLockedApplication();

  const hasWindow = typeof window !== 'undefined';
  const hostname = (options?.hostname ?? (hasWindow ? window.location.hostname : '')).toLowerCase();
  const search = options?.search ?? (hasWindow ? window.location.search : '');
  const hash = (options?.hash ?? (hasWindow ? window.location.hash : '')).toLowerCase();
  const searchParams = new URLSearchParams(search);

  // 1. Standalone production build identity is immutable.
  if (buildIdentity === 'curriculum_server') {
    return 'curriculum_server';
  }

  if (buildIdentity === 'curriculum_flow') {
    // Canonical Curriculum Flow hosts always resolve to Curriculum Flow.
    if (PRODUCTION_DOMAINS.FLOW.includes(hostname)) {
      return 'curriculum_flow';
    }

    // Provisioned school tenant subdomains (*.curriculumflow.com.ng) resolve to instance_homepage.
    if (isTenantSubdomainHostname(hostname)) {
      return 'instance_homepage';
    }

    // Explicit instance preview query params (on non-canonical hosts or tenant previews)
    const appParam = searchParams.get('app');
    const instanceParam = searchParams.get('instance');
    const domainParam = searchParams.get('domain');
    if (appParam === 'instance' || instanceParam || domainParam) {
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

  // Unified monorepo dev / preview fallback when no build identity is locked:
  if (!hasWindow && !options) {
    return 'curriculum_flow';
  }

  // 2. Canonical production domains are authoritative.
  if (PRODUCTION_DOMAINS.SERVER.includes(hostname)) {
    return 'curriculum_server';
  }

  if (PRODUCTION_DOMAINS.FLOW.includes(hostname)) {
    return 'curriculum_flow';
  }

  // 3. Preserve the existing tenant-subdomain convention.
  if (isTenantSubdomainHostname(hostname)) {
    return 'instance_homepage';
  }
  if (hostname.endsWith('.curriculumflow.com.ng')) {
    return 'curriculum_flow';
  }

  // 4. Preserve explicitly selected application routes on local dev and preview hosts.
  const appParam = searchParams.get('app');
  const instanceParam = searchParams.get('instance');
  const domainParam = searchParams.get('domain');

  if (appParam === 'instance' || instanceParam || domainParam) {
    return 'instance_homepage';
  }

  if (appParam === 'server' || appParam === 'curriculum_server') {
    return 'curriculum_server';
  }

  if (appParam === 'flow' || appParam === 'curriculum_flow') {
    return 'curriculum_flow';
  }

  // 5. Preserve existing hash-based application selection for non-canonical dev/preview hosts.
  if (
    hash.includes('instance_home') ||
    hash.includes('school_home') ||
    hash.includes('instance-homepage')
  ) {
    return 'instance_homepage';
  }

  const serverRoutes = [
    'showcase',
    'landing',
    'control-plane',
    'docker',
    'saas-master',
    'pricing',
    'domain-manager',
    'api-webhooks',
    'customer-portal',
    'curriculum-changes',
    'export-governance',
    'nerdc-worker',
    'pilot',
    'platform_overview',
    'universal-onboarding'
  ];

  const flowRoutes = [
    'flow',
    'command_center',
    'curriculum_explorer',
    'question_bank',
    'secure_examination',
    'taught_assessment',
    'remedial_hub',
    'academic_records',
    'student_dashboard',
    'teacher_dashboard',
    'parent_dashboard',
    'school-erp'
  ];

  for (const route of serverRoutes) {
    if (hash.includes(route)) return 'curriculum_server';
  }

  for (const route of flowRoutes) {
    if (hash.includes(route)) return 'curriculum_flow';
  }

  // 6. Unknown custom domains remain instance homepages.
  if (!isDevelopmentOrPreviewHost(hostname)) {
    return 'instance_homepage';
  }

  // 7. Local developer preference.
  const savedApp =
    options && 'savedApp' in options
      ? options.savedApp
      : hasWindow
        ? localStorage.getItem('cs_active_app')
        : null;

  if (
    savedApp === 'curriculum_server' ||
    savedApp === 'curriculum_flow' ||
    savedApp === 'instance_homepage'
  ) {
    return savedApp as ActiveApplicationType;
  }

  return 'curriculum_flow';
}

export function getResolvedInstanceParam(): string {
  if (typeof window === 'undefined') return 'tenant-apex-01';
  const searchParams = new URLSearchParams(window.location.search);
  const instanceParam = searchParams.get('instance') || searchParams.get('domain');
  if (instanceParam) return instanceParam;

  const hostname = window.location.hostname.toLowerCase();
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

  const savedInstance = localStorage.getItem('cs_active_instance');
  if (savedInstance) return savedInstance;

  return 'tenant-apex-01';
}

export function setActiveApplication(
  app: ActiveApplicationType,
  instanceId?: string
): void {
  if (typeof window === 'undefined') return;

  const buildIdentity = getBuildLockedApplication();
  const hostname = window.location.hostname.toLowerCase();

  const isCanonicalProductionHost = [
    ...PRODUCTION_DOMAINS.SERVER,
    ...PRODUCTION_DOMAINS.FLOW
  ].includes(hostname);

  // Cross-application navigation from canonical production domains or standalone
  // production builds must navigate to the other application's canonical origin.
  if (
    isCanonicalProductionHost ||
    (buildIdentity === 'curriculum_server' && app !== 'curriculum_server') ||
    (buildIdentity === 'curriculum_flow' && app === 'curriculum_server')
  ) {
    if (app === 'curriculum_server') {
      window.location.assign(CANONICAL_ORIGINS.SERVER);
      return;
    }
    if (app === 'curriculum_flow') {
      window.location.assign(CANONICAL_ORIGINS.FLOW);
      return;
    }
    if (app === 'instance_homepage' && buildIdentity === 'curriculum_server') {
      const targetUrl = instanceId
        ? `${CANONICAL_ORIGINS.FLOW}/?app=instance&instance=${encodeURIComponent(instanceId)}`
        : CANONICAL_ORIGINS.FLOW;
      window.location.assign(targetUrl);
      return;
    }
  }

  localStorage.setItem('cs_active_app', app);

  if (instanceId) {
    localStorage.setItem('cs_active_instance', instanceId);
  }

  // Preserve the existing local development / preview and in-app instance preview behaviour.
  const url = new URL(window.location.href);
  url.hash = '';

  if (app === 'curriculum_server') {
    url.searchParams.set('app', 'server');
    url.searchParams.delete('instance');
    url.searchParams.delete('domain');
  } else if (app === 'curriculum_flow') {
    url.searchParams.set('app', 'flow');
    url.searchParams.delete('instance');
    url.searchParams.delete('domain');
  } else if (app === 'instance_homepage') {
    url.searchParams.set('app', 'instance');

    if (instanceId) {
      url.searchParams.set('instance', instanceId);
    }
  }

  window.history.pushState({}, '', url.toString());

  window.dispatchEvent(
    new CustomEvent('cs_application_switch', {
      detail: { app, instanceId }
    })
  );
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
