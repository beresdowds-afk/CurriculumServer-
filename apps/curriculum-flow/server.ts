import express from 'express';
import fs from 'fs';
import path from 'path';
import { createFrontendBackendProxyHandler } from '../../server/security/frontendBackendProxy';

export interface StandaloneFlowServerOptions {
  staticDir?: string;
  commitSha?: string;
  upstreamBackendUrl?: string;
  proxyTimeoutMs?: number;
  allowInsecureLocalhostProxy?: boolean;
  fetchImpl?: typeof fetch;
}

export const CURRICULUM_FLOW_IDENTITY = {
  service: 'curriculum-flow',
  runtime: 'curriculum-flow-frontend',
  appIdentity: 'curriculum_flow',
  canonicalDomains: ['curriculumflow.com.ng', 'www.curriculumflow.com.ng'] as const
};

export function resolveCurriculumFlowStaticDir(overrideDir?: string): string {
  if (overrideDir) {
    return path.resolve(overrideDir);
  }
  return path.resolve(process.cwd(), 'dist/flow-app');
}

export function createCurriculumFlowApp(options: StandaloneFlowServerOptions = {}) {
  const app = express();
  const staticDir = resolveCurriculumFlowStaticDir(options.staticDir);
  const indexHtmlPath = path.join(staticDir, 'index.html');
  const commitSha = options.commitSha || process.env.BUILD_COMMIT_SHA || 'dev';
  const rawUpstreamUrl = options.upstreamBackendUrl ?? process.env.UNIFIED_BACKEND_URL ?? process.env.API_UPSTREAM_URL;
  const backendProxy = createFrontendBackendProxyHandler({
    upstreamUrl: rawUpstreamUrl,
    sourceService: 'curriculum-flow',
    sourceAppIdentity: 'curriculum_flow',
    timeoutMs: options.proxyTimeoutMs,
    allowInsecureLocalhost: options.allowInsecureLocalhostProxy,
    fetchImpl: options.fetchImpl
  });

  app.disable('x-powered-by');
  app.use(express.json({ limit: '5mb' }));

  // Attach immutable application identity and baseline security headers on every response
  app.use((_req, res, next) => {
    res.setHeader('X-Curriculum-App', CURRICULUM_FLOW_IDENTITY.appIdentity);
    res.setHeader('X-Curriculum-Service', CURRICULUM_FLOW_IDENTITY.service);
    res.setHeader('X-Curriculum-Commit', commitSha);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    next();
  });

  app.use(
    express.static(staticDir, {
      index: 'index.html',
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      }
    })
  );

  // Liveness probe endpoints (process/bundle alive; never fail on transient external dependency outages)
  app.get('/healthz', (_req, res) => {
    const bundleReady = fs.existsSync(indexHtmlPath);
    res.status(bundleReady ? 200 : 503).json({
      status: bundleReady ? 'healthy' : 'unhealthy',
      probe: 'liveness',
      service: CURRICULUM_FLOW_IDENTITY.service,
      runtime: CURRICULUM_FLOW_IDENTITY.runtime,
      appIdentity: CURRICULUM_FLOW_IDENTITY.appIdentity,
      canonicalDomains: CURRICULUM_FLOW_IDENTITY.canonicalDomains,
      backendProxyConfigured: backendProxy.configured,
      commitSha,
      bundleReady,
      timestamp: new Date().toISOString()
    });
  });

  app.get('/livez', (_req, res) => {
    res.status(200).json({
      status: 'alive',
      probe: 'liveness',
      service: CURRICULUM_FLOW_IDENTITY.service,
      appIdentity: CURRICULUM_FLOW_IDENTITY.appIdentity,
      commitSha,
      timestamp: new Date().toISOString()
    });
  });

  // Readiness probe endpoint (requires bundle AND valid UNIFIED_BACKEND_URL in production)
  app.get('/readyz', (_req, res) => {
    const bundleReady = fs.existsSync(indexHtmlPath);
    const requireBackendProxy = process.env.NODE_ENV === 'production';
    const ready = bundleReady && (!requireBackendProxy || backendProxy.configured);
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      probe: 'readiness',
      service: CURRICULUM_FLOW_IDENTITY.service,
      appIdentity: CURRICULUM_FLOW_IDENTITY.appIdentity,
      bundleReady,
      backendProxyConfigured: backendProxy.configured,
      backendUpstreamOrigin: backendProxy.upstreamOrigin,
      commitSha,
      timestamp: new Date().toISOString()
    });
  });

  // Explicit application identity endpoint for deployment acceptance checks (always local)
  app.get('/api/v1/identity', (_req, res) => {
    res.status(200).json({
      ...CURRICULUM_FLOW_IDENTITY,
      backendProxyConfigured: backendProxy.configured,
      commitSha,
      timestamp: new Date().toISOString()
    });
  });

  // When UNIFIED_BACKEND_URL is configured, route ALL /api/* requests cleanly to unified-backend
  if (backendProxy.configured) {
    app.use('/api', (req, res) => {
      void backendProxy.handler(req, res);
    });
  } else {
    // Fail-closed behavior when UNIFIED_BACKEND_URL is not configured (never fake persistent sync writes)
    app.get('/api/v1/sync/status', (_req, res) => {
      res.status(200).json({
        success: true,
        serverVersion: '3.0.0-frontend-unproxied',
        service: CURRICULUM_FLOW_IDENTITY.service,
        timestamp: Date.now(),
        syncStatus: 'BACKEND_PROXY_UNCONFIGURED',
        persistentBackendConnected: false
      });
    });

    app.post('/api/v1/sync/push', (_req, res) => {
      res.status(503).json({
        success: false,
        code: 'BACKEND_UPSTREAM_UNCONFIGURED',
        service: CURRICULUM_FLOW_IDENTITY.service,
        error: 'UNIFIED_BACKEND_URL is not configured on curriculum-flow; refusing to accept unpersisted sync writes.'
      });
    });

    app.get('/api/v1/sync/poll', (_req, res) => {
      res.status(503).json({
        success: false,
        code: 'BACKEND_UPSTREAM_UNCONFIGURED',
        service: CURRICULUM_FLOW_IDENTITY.service,
        error: 'UNIFIED_BACKEND_URL is not configured on curriculum-flow; refusing to return empty fabricated sync deltas.'
      });
    });

    // Never fall through to index.html for unmatched API routes
    app.use('/api', (req, res) => {
      res.status(404).json({
        success: false,
        code: 'API_ROUTE_NOT_FOUND',
        service: CURRICULUM_FLOW_IDENTITY.service,
        error: `API route not found: ${req.method} ${req.originalUrl}`
      });
    });
  }

  // Conservative retirement handler for the retired legacy combined-app service worker (/sw.js).
  // Runs only if no app-specific /sw.js exists in staticDir (express.static takes precedence).
  // Returns valid JavaScript (never text/html SPA fallback) so browsers that previously registered
  // the monolithic /sw.js cleanly evict ONLY the retired legacy caches and unregister it.
  app.get('/sw.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.status(200).send(
      [
        "const LEGACY_COMBINED_CACHES = ['curriculumflow-cache-v1', 'curriculum-platform-cache-v2'];",
        "self.addEventListener('install', () => { self.skipWaiting(); });",
        "self.addEventListener('activate', (event) => {",
        '  event.waitUntil(',
        '    Promise.all([',
        '      caches.keys().then((keys) => Promise.all(keys.filter((k) => LEGACY_COMBINED_CACHES.includes(k)).map((k) => caches.delete(k)))),',
        '      self.registration.unregister()',
        '    ])',
        '  );',
        '});'
      ].join('\n')
    );
  });

  // SPA fallback for client-side routing (serves ONLY dist/flow-app/index.html)
  app.get('*', (_req, res) => {
    if (!fs.existsSync(indexHtmlPath)) {
      res.status(503).type('text/plain').send('Curriculum Flow bundle unavailable.');
      return;
    }
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(indexHtmlPath);
  });

  return app;
}

const isDirectCjsEntry =
  typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module;

if (
  process.env.CURRICULUM_APP_AUTOSTART !== 'false' &&
  (isDirectCjsEntry || process.env.CURRICULUM_APP_AUTOSTART === 'true')
) {
  const staticDir = resolveCurriculumFlowStaticDir();
  const indexHtmlPath = path.join(staticDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    console.error(`FATAL: Missing Curriculum Flow production bundle at ${indexHtmlPath}`);
    process.exit(1);
  }
  const app = createCurriculumFlowApp({ staticDir });
  const PORT = Number(process.env.PORT) || 8080;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Curriculum Flow Frontend running on port ${PORT}, serving from ${staticDir} (commit=${process.env.BUILD_COMMIT_SHA || 'dev'})`
    );
  });
}
