import { Router } from 'express';
import { db } from '../firebase.js';
import { logEvent } from '../logger.js';
import { escapeHtml, verifyUnsubscribeToken } from '../services/notifier.js';

export const unsubscribeRouter = Router();

function extractToken(req) {
  if (typeof req.body?.t === 'string') return req.body.t;
  if (typeof req.query?.t === 'string') return req.query.t;
  return '';
}

// GET shows a safe confirmation page with a POST form (token in hidden body field, no-referrer)
unsubscribeRouter.get('/', (req, res) => {
  res.setHeader('Referrer-Policy', 'no-referrer');
  const secret = process.env.UNSUBSCRIBE_SECRET;
  if (!secret || secret.length < 16) {
    return res.status(503).type('text/plain').send('Unsubscribe service is not configured.');
  }
  const token = extractToken(req);
  const verified = verifyUnsubscribeToken(token, secret);
  if (!verified) {
    return res
      .status(400)
      .type('text/html')
      .send('<!doctype html><html><body style="font-family:sans-serif;max-width:480px;margin:40px auto;padding:0 16px;"><h1>Invalid or expired link</h1><p>Sign in to the app under Account &amp; privacy to update your email alert preferences.</p></body></html>');
  }
  const safeToken = escapeHtml(token);
  return res.status(200).type('text/html').send(`<!doctype html>
<html>
  <head><meta name="viewport" content="width=device-width,initial-scale=1" /><meta name="referrer" content="no-referrer" /><title>Unsubscribe</title></head>
  <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:480px;margin:48px auto;padding:0 20px;color:#0f172a;">
    <h1 style="font-size:20px;">Turn off price-drop emails?</h1>
    <p style="font-size:14px;color:#475569;">Click below to stop receiving Costco price-drop email alerts. You can re-enable them anytime in the app.</p>
    <form method="POST" action="/api/v1/unsubscribe">
      <input type="hidden" name="t" value="${safeToken}" />
      <button type="submit" style="min-height:44px;padding:10px 20px;border:none;border-radius:10px;background:#0f172a;color:#fff;font-size:15px;font-weight:600;cursor:pointer;">Unsubscribe</button>
    </form>
  </body>
</html>`);
});

// POST supports both RFC 8058 One-Click unsubscribe clients and the confirmation form above.
// Updates ONLY existing user documents so deleted accounts are never resurrected as zombie stubs.
unsubscribeRouter.post('/', async (req, res) => {
  res.setHeader('Referrer-Policy', 'no-referrer');
  const secret = process.env.UNSUBSCRIBE_SECRET;
  if (!secret || secret.length < 16) {
    return res.status(503).json({ error: 'Unsubscribe service is not configured.', code: 'NOT_CONFIGURED' });
  }
  const token = extractToken(req);
  const verified = verifyUnsubscribeToken(token, secret);
  if (!verified) {
    return res.status(400).json({ error: 'Invalid or expired unsubscribe token.', code: 'INVALID_TOKEN' });
  }
  try {
    const userRef = db.collection('users').doc(verified.uid);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists) return;
      tx.update(userRef, { emailAlertsEnabled: false, updatedAt: new Date().toISOString() });
    });
    logEvent('INFO', 'email_unsubscribed', {});
    const acceptsHtml = String(req.headers.accept || '').includes('text/html');
    if (acceptsHtml) {
      return res
        .status(200)
        .type('text/html')
        .send('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1" /><meta name="referrer" content="no-referrer" /><title>Unsubscribed</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',sans-serif;max-width:480px;margin:48px auto;padding:0 20px;color:#0f172a;"><h1 style="font-size:20px;">You are unsubscribed</h1><p style="font-size:14px;color:#475569;">Price-drop email alerts have been turned off. You can turn them back on anytime under Account &amp; privacy.</p></body></html>');
    }
    return res.status(200).json({ ok: true, emailAlertsEnabled: false });
  } catch (err) {
    logEvent('ERROR', 'unsubscribe_failed', { errorCode: err?.code || 'unknown' });
    return res.status(500).json({ error: 'Failed to update alert preferences.', code: 'INTERNAL_ERROR' });
  }
});
