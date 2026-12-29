import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logEvent, requestIdMiddleware } from './server/logger.js';
import { securityHeadersAndCors } from './server/middleware/security.js';
import { healthRouter } from './server/routes/health.js';
import { meRouter } from './server/routes/me.js';
import { receiptsRouter } from './server/routes/receipts.js';
import { itemsRouter } from './server/routes/items.js';
import { jobsRouter } from './server/routes/jobs.js';
import { unsubscribeRouter } from './server/routes/unsubscribe.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, 'dist');
const indexHtml = path.join(distDir, 'index.html');

if (!fs.existsSync(indexHtml)) {
  logEvent('ERROR', 'missing_dist_index', { path: indexHtml });
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(requestIdMiddleware);
app.use(securityHeadersAndCors);

// Small global JSON limit; large 6mb parser mounted exclusively on POST /api/v1/receipts/parse
const smallJsonParser = express.json({ limit: '64kb' });
app.use((req, res, next) => {
  if (req.path === '/api/v1/receipts/parse') return next();
  return smallJsonParser(req, res, next);
});

app.use('/api/v1/health', healthRouter);
app.use('/api/v1/me', meRouter);
app.use('/api/v1/receipts', receiptsRouter);
app.use('/api/v1/tracked-items', itemsRouter);
app.use('/api/v1/jobs', jobsRouter);
app.use('/api/v1/unsubscribe', express.urlencoded({ extended: false, limit: '8kb' }), unsubscribeRouter);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found', code: 'NOT_FOUND' });
});

// JSON error handlers (no HTML stack traces)
app.use((err, req, res, _next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({
      error: 'Request payload is too large. Crop the photo tighter and try again.',
      code: 'PAYLOAD_TOO_LARGE',
    });
  }
  if (err && (err instanceof SyntaxError || err.status === 400)) {
    return res.status(400).json({ error: 'Malformed JSON request body.', code: 'BAD_JSON' });
  }
  logEvent('ERROR', 'unhandled_server_error', {
    requestId: req.requestId,
    errorCode: err?.code || 'unknown',
  });
  return res.status(500).json({ error: 'Unexpected server error.', code: 'INTERNAL_ERROR' });
});

// Immutable caching for Vite hashed assets; no-cache for SPA HTML shell
app.use(
  '/assets',
  express.static(path.join(distDir, 'assets'), {
    immutable: true,
    maxAge: '1y',
  })
);
app.use(
  express.static(distDir, {
    index: false,
    maxAge: '1h',
  })
);
app.get(/^(?!\/api\/).*/, (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(indexHtml);
});

const port = Number(process.env.PORT || 8080);
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
const server = app.listen(port, host, () => {
  logEvent('INFO', 'server_started', {
    host,
    port,
    cloudRun: Boolean(process.env.K_SERVICE),
  });
});

function shutdown(signal) {
  logEvent('INFO', 'server_shutting_down', { signal });
  server.close(() => {
    logEvent('INFO', 'server_stopped', {});
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 8000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
