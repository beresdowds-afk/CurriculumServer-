import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 8080;

const staticDir = path.resolve(__dirname, '../../dist/server-app');

app.use(express.json());
app.use(express.static(staticDir));

// Health check endpoint for Cloud Run
app.get('/healthz', (req, res) => {
  res.status(200).json({ status: 'healthy', service: 'curriculum-server-frontend', timestamp: new Date().toISOString() });
});

// PWA sync endpoints so frontend never receives SPA HTML for sync roundtrips
app.get('/api/v1/sync/status', (_req, res) => {
  res.status(200).json({
    success: true,
    serverVersion: '2.4.0-prod',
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
    error: `API route not found: ${req.method} ${req.originalUrl}`
  });
});

// SPA fallback for client-side routing
app.get('*', (req, res) => {
  res.sendFile(path.join(staticDir, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Curriculum Server Frontend running on port ${PORT}, serving from ${staticDir}`);
});
