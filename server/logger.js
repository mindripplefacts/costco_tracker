import crypto from 'node:crypto';

export function logEvent(severity, event, meta = {}) {
  const entry = {
    severity,
    event,
    timestamp: new Date().toISOString(),
    ...meta,
  };
  const line = JSON.stringify(entry);
  if (severity === 'ERROR' || severity === 'WARNING') {
    console.error(line);
  } else {
    console.log(line);
  }
}

export function requestIdMiddleware(req, res, next) {
  const incoming = req.headers['x-request-id'];
  const id =
    typeof incoming === 'string' && /^[A-Za-z0-9._-]{8,64}$/.test(incoming)
      ? incoming
      : crypto.randomUUID();
  req.requestId = id;
  res.setHeader('X-Request-Id', id);
  next();
}
