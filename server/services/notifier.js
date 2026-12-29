import crypto from 'node:crypto';
import { roundMoney } from '../../packages/core/dist/index.js';
import { logEvent } from '../logger.js';

const RESEND_API_URL = 'https://api.resend.com/emails';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripHeaderCtl(str) {
  return String(str ?? '').replace(/[\r\n\t]+/g, ' ').trim();
}

/**
 * Deterministic short alert document ID preventing duplicate sends across retries/cron runs
 * without leaking ownerId in Firestore document IDs.
 */
export function buildAlertDedupeKey({ ownerId, trackedItemId, type, triggeredPrice, deadlineDate }) {
  if (type === 'deadline_3d') {
    return `${ownerId}__${trackedItemId}__deadline_3d__${deadlineDate}`;
  }
  return `${ownerId}__${trackedItemId}__price_drop__${roundMoney(triggeredPrice).toFixed(2)}__${deadlineDate}`;
}

export function buildAlertDocId(dedupeKey) {
  return `alert_${crypto.createHash('sha256').update(dedupeKey).digest('hex').slice(0, 32)}`;
}

/**
 * Creates an HMAC-SHA256 signed unsubscribe token (RFC 8058 one-click safe).
 * Payload: base64url(JSON { uid, purpose: 'unsub', exp }).signature
 */
export function createUnsubscribeToken(uid, secret = process.env.UNSUBSCRIBE_SECRET, ttlDays = 90) {
  if (!secret || typeof secret !== 'string' || secret.length < 16) return null;
  const payload = Buffer.from(
    JSON.stringify({ uid, purpose: 'unsub', exp: Math.floor(Date.now() / 1000) + ttlDays * 86_400 }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyUnsubscribeToken(token, secret = process.env.UNSUBSCRIBE_SECRET) {
  if (!secret || typeof secret !== 'string' || secret.length < 16) return null;
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expected = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  const a = Buffer.from(sigB64, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (
      !parsed ||
      parsed.purpose !== 'unsub' ||
      typeof parsed.uid !== 'string' ||
      !parsed.uid ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }
    if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return { uid: parsed.uid };
  } catch {
    return null;
  }
}

export function buildPriceAlertEmail({
  item,
  alertType,
  triggeredPrice,
  savingsAmount,
  deadlineDate,
  claimInstructions,
  unsubscribeUrl,
  appUrl,
}) {
  const cleanName = stripHeaderCtl(item.name);
  const safeName = escapeHtml(cleanName);
  const safeSku = escapeHtml(item.itemNumber);
  const safeChannel = item.channel === 'online' ? 'Costco.com' : `Warehouse #${escapeHtml(item.warehouseId || '?')}`;
  const safeInstructions = escapeHtml(claimInstructions);
  const safeDeadline = escapeHtml(deadlineDate);
  const safeAppUrl = escapeHtml(appUrl || '');
  const safeUnsubUrl = unsubscribeUrl ? escapeHtml(unsubscribeUrl) : '';

  const isUrgent = alertType === 'deadline_3d';
  const subject = isUrgent
    ? `Urgent: ${cleanName} — $${savingsAmount.toFixed(2)} price drop expires ${deadlineDate}`
    : `Price drop: Save $${savingsAmount.toFixed(2)} on ${cleanName}`;

  const textLines = [
    isUrgent
      ? `Reminder: your 30-day price adjustment window ends on ${deadlineDate}.`
      : 'Good news — a Costco item you are tracking dropped in price!',
    '',
    `Item: ${cleanName} (#${item.itemNumber})`,
    `Channel: ${item.channel === 'online' ? 'Costco.com' : `Warehouse #${item.warehouseId || '?'}`}`,
    `Paid: $${Number(item.netUnitPricePaid).toFixed(2)}${item.qty > 1 ? ` x ${item.qty}` : ''}`,
    `Current price: $${Number(triggeredPrice).toFixed(2)}`,
    `Estimated adjustment: $${Number(savingsAmount).toFixed(2)}`,
    `Claim by: ${deadlineDate}`,
    '',
    `How to claim: ${claimInstructions}`,
    ...(appUrl ? ['', `View tracked items: ${appUrl}`] : []),
    ...(unsubscribeUrl ? ['', `Unsubscribe from price-drop alerts: ${unsubscribeUrl}`] : []),
    '',
    'Independent tool — not affiliated with or endorsed by Costco Wholesale.',
  ];

  const html = `<!doctype html>
<html>
  <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #0f172a; line-height: 1.5; max-width: 560px; margin: 0 auto; padding: 20px;">
    <h2 style="margin: 0 0 8px; color: ${isUrgent ? '#b45309' : '#047857'};">${
      isUrgent ? 'Deadline approaching' : 'Price drop found'
    }</h2>
    <p style="margin: 0 0 16px;">${
      isUrgent
        ? `Your price-adjustment window closes on <strong>${safeDeadline}</strong>.`
        : 'An item you are tracking dropped in price within your 30-day window.'
    }</p>
    <div style="border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px; background: #f8fafc;">
      <div style="font-weight: 700; font-size: 16px;">${safeName}</div>
      <div style="font-size: 13px; color: #475569; margin-top: 2px;">#${safeSku} &middot; ${safeChannel}</div>
      <div style="margin-top: 10px; font-size: 14px;">
        Paid: <strong>$${Number(item.netUnitPricePaid).toFixed(2)}</strong>${item.qty > 1 ? ` &times; ${Number(item.qty)}` : ''}<br/>
        Current: <strong>$${Number(triggeredPrice).toFixed(2)}</strong><br/>
        Estimated refund: <strong style="color: #047857;">$${Number(savingsAmount).toFixed(2)}</strong><br/>
        Claim by: <strong>${safeDeadline}</strong>
      </div>
    </div>
    <p style="font-size: 13px; color: #334155; margin-top: 16px;"><strong>How to claim:</strong> ${safeInstructions}</p>
    ${safeAppUrl ? `<p><a href="${safeAppUrl}" style="display:inline-block;padding:10px 16px;background:#059669;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:14px;">Open tracker</a></p>` : ''}
    <hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0 12px;" />
    <p style="font-size: 11px; color: #64748b; margin: 0;">
      Independent utility — not affiliated with or endorsed by Costco Wholesale.
      ${safeUnsubUrl ? `<br/><a href="${safeUnsubUrl}" style="color:#64748b;">Unsubscribe from email alerts</a>` : ''}
    </p>
  </body>
</html>`;

  return { subject, text: textLines.join('\n'), html };
}

export async function sendPriceAlertEmail({
  toEmail,
  ownerId,
  item,
  alertType,
  triggeredPrice,
  savingsAmount,
  deadlineDate,
  claimInstructions,
  resendApiKey = process.env.RESEND_API_KEY,
  fromEmail = process.env.ALERT_FROM_EMAIL,
  appBaseUrl = process.env.APP_BASE_URL || '',
  unsubscribeSecret = process.env.UNSUBSCRIBE_SECRET,
  fetchImpl = fetch,
}) {
  const base = appBaseUrl.replace(/\/$/, '');
  const token = base ? createUnsubscribeToken(ownerId, unsubscribeSecret) : null;
  // Fail closed: never send commercial alert emails without a working RFC 8058 unsubscribe link
  if (!resendApiKey || !fromEmail || !base || !token) {
    logEvent('WARNING', 'alert_email_skipped_unconfigured', { alertType });
    return { status: 'skipped_unconfigured', permanent: false };
  }
  if (!toEmail) {
    return { status: 'skipped_opt_out', permanent: true };
  }

  const unsubscribeUrl = `${base}/api/v1/unsubscribe?t=${encodeURIComponent(token)}`;
  const { subject, text, html } = buildPriceAlertEmail({
    item,
    alertType,
    triggeredPrice,
    savingsAmount,
    deadlineDate,
    claimInstructions,
    unsubscribeUrl,
    appUrl: base,
  });

  const payload = {
    from: fromEmail,
    to: [toEmail],
    subject,
    text,
    html,
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };

  try {
    const resp = await fetchImpl(RESEND_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resendApiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      const permanent = resp.status >= 400 && resp.status < 500 && resp.status !== 429;
      logEvent('ERROR', 'alert_email_send_failed', { status: resp.status, alertType, permanent });
      return { status: 'failed', permanent };
    }
    return { status: 'sent', permanent: true };
  } catch (err) {
    logEvent('ERROR', 'alert_email_send_error', { errorCode: err?.name || 'unknown', alertType });
    return { status: 'failed', permanent: false };
  }
}
