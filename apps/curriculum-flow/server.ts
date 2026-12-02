import express from 'express';
import fs from 'fs';
import path from 'path';

export interface StandaloneFlowServerOptions {
  staticDir?: string;
  commitSha?: string;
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

  app.disable('x-powered-by');
  app.use(express.json());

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

  // Health check endpoint for Cloud Run probes and CI verification
  app.get('/healthz', (_req, res) => {
    const bundleReady = fs.existsSync(indexHtmlPath);
    res.status(bundleReady ? 200 : 503).json({
      status: bundleReady ? 'healthy' : 'unhealthy',
      service: CURRICULUM_FLOW_IDENTITY.service,
      runtime: CURRICULUM_FLOW_IDENTITY.runtime,
      appIdentity: CURRICULUM_FLOW_IDENTITY.appIdentity,
      canonicalDomains: CURRICULUM_FLOW_IDENTITY.canonicalDomains,
      commitSha,
      bundleReady,
      timestamp: new Date().toISOString()
    });
  });

  // Explicit application identity endpoint for deployment acceptance checks
  app.get('/api/v1/identity', (_req, res) => {
    res.status(200).json({
      ...CURRICULUM_FLOW_IDENTITY,
      commitSha,
      timestamp: new Date().toISOString()
    });
  });

  // PWA sync endpoints so frontend never receives SPA HTML for sync roundtrips
  app.get('/api/v1/sync/status', (_req, res) => {
    res.status(200).json({
      success: true,
      serverVersion: '2.4.0-prod',
      service: CURRICULUM_FLOW_IDENTITY.service,
      timestamp: Date.now(),
      syncStatus: 'ACTIVE',
      activeConnections: 1
    });
  });

  app.post('/api/v1/sync/push', (req, res) => {
    const mutations = req.body?.mutations;
    if (!Array.isArray(mutations)) {
      res.status(400).json({ success: false, error: 'Invalid mutations payload format. Expected array.' });
      return;
    }
    res.status(200).json({
      success: true,
      processedCount: mutations.length,
      timestamp: Date.now()
    });
  });

  app.get('/api/v1/sync/poll', (req, res) => {
    const since = Number(req.query.since) || 0;
    res.status(200).json({
      success: true,
      since,
      timestamp: Date.now(),
      deltas: []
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
