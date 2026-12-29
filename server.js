import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, applicationDefault, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import {
  DOC_ID_RE,
  ParseReceiptRequestSchema,
  SaveReceiptRequestSchema,
  UpdateProfileSchema,
  UpdateTrackedItemSchema,
  computeNetUnitPrice,
  evaluateEligibility,
  getTodayIso,
  scrubPiiText,
} from './packages/core/dist/index.js';
import { ExtractorError, extractReceiptFromImage, parsePastedReceiptText } from './server/extractors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, 'firebase-applet-config.json');

const firebaseConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const adminApp = getApps().length
  ? getApps()[0]
  : initializeApp({
      credential: applicationDefault(),
      projectId: firebaseConfig.projectId,
    });

const adminAuth = getAuth(adminApp);
const db = getFirestore(adminApp, firebaseConfig.firestoreDatabaseId);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Global security headers (allows Firebase Auth Google Sign-In popup + Cloud Run HTTPS)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(), microphone=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://apis.google.com https://www.gstatic.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https://*.googleusercontent.com",
      "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com",
      "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'self'",
    ].join('; ')
  );
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
});

// Small global JSON limit; large 6mb parser mounted exclusively on image-parse route after auth
const smallJsonParser = express.json({ limit: '64kb' });
const parseJsonParser = express.json({ limit: '6mb' });
app.use((req, res, next) => {
  if (req.path === '/api/v1/receipts/parse') return next();
  return smallJsonParser(req, res, next);
});

function parsePositiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

// Per-user + global daily rate limits (bounded Map with stale-day eviction; persistent counter planned in Step 2)
const MAX_SCANS_PER_DAY = parsePositiveInt(process.env.MAX_SCANS_PER_DAY, 10);
const MAX_PASTE_PER_DAY = parsePositiveInt(process.env.MAX_PASTE_PER_DAY, 30);
const GLOBAL_MAX_SCANS_PER_DAY = parsePositiveInt(process.env.GLOBAL_MAX_SCANS_PER_DAY, 200);
const parseRateCounts = new Map();

function pruneOldRateKeys(today) {
  if (parseRateCounts.size < 500) return;
  for (const key of parseRateCounts.keys()) {
    if (!key.endsWith(`__${today}`)) {
      parseRateCounts.delete(key);
    }
  }
}

function reserveQuota(bucket, maxAllowed) {
  const today = getTodayIso();
  pruneOldRateKeys(today);
  const key = `${bucket}__${today}`;
  const current = parseRateCounts.get(key) || 0;
  if (current >= maxAllowed) return null;
  parseRateCounts.set(key, current + 1);
  return key;
}

function refundQuota(key) {
  if (!key) return;
  const current = parseRateCounts.get(key) || 0;
  if (current <= 1) parseRateCounts.delete(key);
  else parseRateCounts.set(key, current - 1);
}

function getProcessorDisclosure() {
  const mode = (process.env.RECEIPT_EXTRACTOR || 'gemini').toLowerCase();
  if (mode === 'openrouter') {
    return {
      extractor: 'openrouter',
      imageExtractorReady: Boolean(process.env.OPENROUTER_API_KEY),
      processorName: 'OpenRouter (zero-data-retention mode)',
      trainingNotice: 'Configured with no-training and zero-data-retention routing.',
    };
  }
  const hasPaidFlag = process.env.GEMINI_PAID_TIER === 'true';
  return {
    extractor: 'gemini',
    imageExtractorReady: Boolean(process.env.GEMINI_API_KEY),
    processorName: hasPaidFlag ? 'Google Gemini API (paid no-training tier)' : 'Google Gemini API',
    trainingNotice: hasPaidFlag
      ? 'Paid tier requests are not used to improve models.'
      : 'If using a free-tier key, avoid uploading unredacted private info — cover or crop out personal details first, or use Paste/Type mode.',
  };
}

async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const idToken = authHeader.slice('Bearer '.length).trim();
    if (!idToken) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    if (decoded.email_verified !== true) {
      return res.status(403).json({ error: 'A verified email account is required.' });
    }
    req.user = {
      uid: decoded.uid,
      email: decoded.email || null,
    };
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired session token' });
  }
}

async function requireActiveCohort(req, res, next) {
  try {
    const snap = await db.collection('users').doc(req.user.uid).get();
    if (snap.exists && snap.data()?.cohortStatus === 'paused') {
      return res.status(403).json({ error: 'Account access is currently paused.' });
    }
    return next();
  } catch {
    return res.status(500).json({ error: 'Failed to verify account status' });
  }
}

function validateDocId(id) {
  return typeof id === 'string' && DOC_ID_RE.test(id);
}

// Health check (minimal non-sensitive disclosure for UI consent banner)
app.get('/api/v1/health', (_req, res) => {
  const proc = getProcessorDisclosure();
  res.json({
    ok: true,
    version: '0.1.1',
    extractor: proc.extractor,
    imageExtractorReady: proc.imageExtractorReady,
    processorName: proc.processorName,
    trainingNotice: proc.trainingNotice,
  });
});

// User profile
app.get('/api/v1/me', requireAuth, async (req, res) => {
  try {
    const ref = db.collection('users').doc(req.user.uid);
    const snap = await ref.get();
    if (!snap.exists) {
      const now = new Date().toISOString();
      const profile = {
        uid: req.user.uid,
        email: req.user.email,
        defaultWarehouseId: null,
        defaultZip: null,
        emailAlertsEnabled: false, // explicit opt-in
        cohortStatus: 'active',
        createdAt: now,
        updatedAt: now,
      };
      await ref.set(profile);
      return res.json(profile);
    }
    return res.json(snap.data());
  } catch {
    console.error('GET /api/v1/me error');
    return res.status(500).json({ error: 'Failed to load profile' });
  }
});

app.patch('/api/v1/me', requireAuth, async (req, res) => {
  const parsed = UpdateProfileSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid profile update' });
  }
  try {
    const ref = db.collection('users').doc(req.user.uid);
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const now = new Date().toISOString();
      if (!snap.exists) {
        const profile = {
          uid: req.user.uid,
          email: req.user.email,
          defaultWarehouseId: parsed.data.defaultWarehouseId ?? null,
          defaultZip: parsed.data.defaultZip ?? null,
          emailAlertsEnabled: parsed.data.emailAlertsEnabled ?? false,
          cohortStatus: 'active',
          createdAt: now,
          updatedAt: now,
        };
        tx.set(ref, profile);
        return profile;
      }
      const update = { ...parsed.data, updatedAt: now };
      tx.update(ref, update);
      return { ...snap.data(), ...update };
    });
    return res.json(result);
  } catch {
    console.error('PATCH /api/v1/me error');
    return res.status(500).json({ error: 'Failed to update profile' });
  }
});

// Export all user data (JSON)
app.get('/api/v1/me/export', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const [profileSnap, receiptsSnap, itemsSnap, alertsSnap] = await Promise.all([
      db.collection('users').doc(uid).get(),
      db.collection('receipts').where('ownerId', '==', uid).limit(500).get(),
      db.collection('trackedItems').where('ownerId', '==', uid).limit(1000).get(),
      db.collection('alerts').where('ownerId', '==', uid).limit(1000).get(),
    ]);
    res.setHeader('Content-Disposition', 'attachment; filename="receipt-price-tracker-export.json"');
    return res.json({
      exportedAt: new Date().toISOString(),
      profile: profileSnap.exists ? profileSnap.data() : null,
      receipts: receiptsSnap.docs.map((d) => d.data()),
      trackedItems: itemsSnap.docs.map((d) => d.data()),
      alerts: alertsSnap.docs.map((d) => d.data()),
    });
  } catch {
    console.error('GET /api/v1/me/export error');
    return res.status(500).json({ error: 'Failed to export data' });
  }
});

async function deleteQueryInBatches(query) {
  const snap = await query.get();
  if (snap.empty) return 0;
  let deleted = 0;
  for (let i = 0; i < snap.docs.length; i += 400) {
    const batch = db.batch();
    for (const doc of snap.docs.slice(i, i + 400)) {
      batch.delete(doc.ref);
      deleted += 1;
    }
    await batch.commit();
  }
  return deleted;
}

// Cascading account deletion (CCPA/GDPR)
app.delete('/api/v1/me', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    await deleteQueryInBatches(db.collection('trackedItems').where('ownerId', '==', uid));
    await deleteQueryInBatches(db.collection('receipts').where('ownerId', '==', uid));
    await deleteQueryInBatches(db.collection('alerts').where('ownerId', '==', uid));
    await db.collection('users').doc(uid).delete();
    await adminAuth.deleteUser(uid);
    return res.json({ ok: true, deleted: true });
  } catch {
    console.error('DELETE /api/v1/me error');
    return res.status(500).json({ error: 'Failed to delete account data' });
  }
});

// Parse receipt (in-memory only — image buffer is NEVER written to disk, DB, or logs)
app.post('/api/v1/receipts/parse', requireAuth, requireActiveCohort, parseJsonParser, async (req, res) => {
  const parsed = ParseReceiptRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid parse request' });
  }

  const { imageDataUrl, pastedText, hintChannel, hintWarehouseId, hintPurchaseDate } = parsed.data;
  const hints = { hintChannel, hintWarehouseId, hintPurchaseDate };

  if (pastedText) {
    const pasteKey = reserveQuota(`paste:${req.user.uid}`, MAX_PASTE_PER_DAY);
    if (!pasteKey) {
      return res.status(429).json({
        error: `Daily paste-parse limit reached (${MAX_PASTE_PER_DAY}/day). Try again tomorrow.`,
      });
    }
    const draft = parsePastedReceiptText(pastedText, hints);
    return res.json({ draft, imageStored: false });
  }

  const userKey = reserveQuota(`scan:${req.user.uid}`, MAX_SCANS_PER_DAY);
  if (!userKey) {
    return res.status(429).json({
      error: `Daily photo-scan limit reached (${MAX_SCANS_PER_DAY}/day). Use Paste/Type mode or try again tomorrow.`,
    });
  }
  const globalKey = reserveQuota('scan:GLOBAL', GLOBAL_MAX_SCANS_PER_DAY);
  if (!globalKey) {
    refundQuota(userKey);
    return res.status(429).json({
      error: 'Daily photo-scan capacity reached. Please use Paste/Type mode or try again tomorrow.',
    });
  }

  try {
    const draft = await extractReceiptFromImage(imageDataUrl, hints);
    return res.json({ draft, imageStored: false });
  } catch (err) {
    refundQuota(userKey);
    refundQuota(globalKey);
    if (err instanceof ExtractorError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('POST /api/v1/receipts/parse unexpected error');
    return res.status(502).json({ error: 'Could not scan receipt right now. Try Paste/Type mode.' });
  }
});

// Save confirmed receipt + create tracked item documents (idempotency-safe)
app.post('/api/v1/receipts', requireAuth, requireActiveCohort, async (req, res) => {
  const parsed = SaveReceiptRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid receipt payload' });
  }

  const input = parsed.data;
  try {
    const now = new Date().toISOString();
    const receiptId = input.idempotencyKey
      ? `rcpt_${req.user.uid.slice(0, 12)}_${input.idempotencyKey}`
      : db.collection('receipts').doc().id;
    const receiptRef = db.collection('receipts').doc(receiptId);

    const existingReceipt = await receiptRef.get();
    if (existingReceipt.exists && existingReceipt.data()?.ownerId === req.user.uid) {
      const existingItems = await db
        .collection('trackedItems')
        .where('ownerId', '==', req.user.uid)
        .where('receiptId', '==', receiptId)
        .get();
      return res.status(200).json({
        receipt: existingReceipt.data(),
        items: existingItems.docs.map((d) => d.data()),
        deduplicated: true,
      });
    }

    const receiptDoc = {
      id: receiptRef.id,
      ownerId: req.user.uid,
      channel: input.channel,
      warehouseId: input.channel === 'online' ? null : input.warehouseId,
      zipCode: input.channel === 'online' ? null : input.zipCode || null,
      purchaseDate: input.purchaseDate,
      inputMode: input.inputMode,
      subtotal: input.subtotal,
      tax: input.tax,
      itemCount: input.items.length,
      createdAt: now,
    };

    const batch = db.batch();
    batch.set(receiptRef, receiptDoc);

    const createdItems = [];
    for (const item of input.items) {
      const cleanName = scrubPiiText(item.name).text.slice(0, 120) || `Item #${item.itemNumber}`;
      const netUnitPricePaid = computeNetUnitPrice(item.unitPricePaid, item.instantSavingsPerUnit);
      const elig = evaluateEligibility({
        channel: receiptDoc.channel,
        warehouseId: receiptDoc.warehouseId,
        purchaseDate: receiptDoc.purchaseDate,
        qty: item.qty,
        unitPricePaid: item.unitPricePaid,
        instantSavingsPerUnit: item.instantSavingsPerUnit,
        latestSameChannelPrice: null,
      });

      const trackRef = db.collection('trackedItems').doc();
      const trackDoc = {
        id: trackRef.id,
        receiptId: receiptRef.id,
        ownerId: req.user.uid,
        channel: receiptDoc.channel,
        warehouseId: receiptDoc.warehouseId,
        zipCode: receiptDoc.zipCode,
        itemNumber: item.itemNumber,
        name: cleanName,
        qty: item.qty,
        unitPricePaid: item.unitPricePaid,
        instantSavingsPerUnit: item.instantSavingsPerUnit,
        netUnitPricePaid,
        taxable: item.taxable,
        purchaseDate: receiptDoc.purchaseDate,
        eligibleUntil: elig.eligibleUntil,
        claimDeadline: elig.claimDeadline,
        latestPrice: null,
        latestRegularPrice: null,
        potentialSavings: 0,
        promoText: null,
        promoStart: null,
        promoEnd: null,
        status: elig.isExpired ? 'expired' : 'tracking',
        lastCheckedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      batch.set(trackRef, trackDoc);
      createdItems.push(trackDoc);
    }

    await batch.commit();
    return res.status(201).json({ receipt: receiptDoc, items: createdItems });
  } catch {
    console.error('POST /api/v1/receipts error');
    return res.status(500).json({ error: 'Failed to save receipt' });
  }
});

app.get('/api/v1/receipts', requireAuth, async (req, res) => {
  try {
    const snap = await db
      .collection('receipts')
      .where('ownerId', '==', req.user.uid)
      .limit(200)
      .get();
    const receipts = snap.docs
      .map((d) => d.data())
      .sort((a, b) => String(b.purchaseDate).localeCompare(String(a.purchaseDate)));
    return res.json({ receipts });
  } catch {
    console.error('GET /api/v1/receipts error');
    return res.status(500).json({ error: 'Failed to fetch receipts' });
  }
});

app.delete('/api/v1/receipts/:id', requireAuth, async (req, res) => {
  if (!validateDocId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid receipt ID' });
  }
  try {
    const ref = db.collection('receipts').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Receipt not found' });
    if (snap.data()?.ownerId !== req.user.uid) return res.status(403).json({ error: 'Forbidden' });

    await deleteQueryInBatches(
      db.collection('trackedItems').where('ownerId', '==', req.user.uid).where('receiptId', '==', req.params.id)
    );
    await ref.delete();
    return res.json({ ok: true });
  } catch {
    console.error('DELETE /api/v1/receipts error');
    return res.status(500).json({ error: 'Failed to delete receipt' });
  }
});

app.get('/api/v1/tracked-items', requireAuth, async (req, res) => {
  try {
    const snap = await db
      .collection('trackedItems')
      .where('ownerId', '==', req.user.uid)
      .limit(500)
      .get();
    const items = snap.docs
      .map((d) => d.data())
      .sort((a, b) => String(a.claimDeadline).localeCompare(String(b.claimDeadline)));
    return res.json({ items });
  } catch {
    console.error('GET /api/v1/tracked-items error');
    return res.status(500).json({ error: 'Failed to fetch tracked items' });
  }
});

app.patch('/api/v1/tracked-items/:id', requireAuth, async (req, res) => {
  if (!validateDocId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid item ID' });
  }
  const parsed = UpdateTrackedItemSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid item update' });
  }
  try {
    const ref = db.collection('trackedItems').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Item not found' });
    const existing = snap.data();
    if (existing.ownerId !== req.user.uid) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const editingPricing =
      parsed.data.qty !== undefined ||
      parsed.data.unitPricePaid !== undefined ||
      parsed.data.instantSavingsPerUnit !== undefined;
    if (editingPricing && (existing.status === 'claimed' || existing.status === 'expired')) {
      return res.status(409).json({ error: 'Cannot edit pricing on a claimed or expired item.' });
    }

    const nextName = parsed.data.name
      ? scrubPiiText(parsed.data.name).text.slice(0, 120) || existing.name
      : existing.name;
    const nextQty = parsed.data.qty ?? existing.qty;
    const nextPrice = parsed.data.unitPricePaid ?? existing.unitPricePaid;
    const nextSavings = parsed.data.instantSavingsPerUnit ?? existing.instantSavingsPerUnit;
    if (nextSavings > nextPrice) {
      return res.status(400).json({ error: 'Instant savings cannot exceed item unit price.' });
    }
    const nextTaxable = parsed.data.taxable ?? existing.taxable;

    const elig = evaluateEligibility({
      channel: existing.channel,
      warehouseId: existing.warehouseId,
      purchaseDate: existing.purchaseDate,
      qty: nextQty,
      unitPricePaid: nextPrice,
      instantSavingsPerUnit: nextSavings,
      latestSameChannelPrice: existing.latestPrice,
      promoEnd: existing.promoEnd,
    });

    let nextStatus = existing.status;
    if (parsed.data.status) {
      if (existing.status === 'expired' && parsed.data.status === 'tracking') {
        return res.status(409).json({ error: 'Cannot reopen an expired 30-day item.' });
      }
      nextStatus = parsed.data.status;
    } else if (elig.isExpired) {
      nextStatus = 'expired';
    } else if (existing.status !== 'claimed' && existing.status !== 'dismissed') {
      nextStatus = elig.isDropFound ? 'drop_found' : 'tracking';
    }

    const patch = {
      name: nextName,
      qty: nextQty,
      unitPricePaid: nextPrice,
      instantSavingsPerUnit: nextSavings,
      netUnitPricePaid: elig.netUnitPricePaid,
      taxable: nextTaxable,
      potentialSavings: elig.potentialSavings,
      claimDeadline: elig.claimDeadline,
      status: nextStatus,
      updatedAt: new Date().toISOString(),
    };
    await ref.update(patch);
    return res.json({ item: { ...existing, ...patch } });
  } catch {
    console.error('PATCH /api/v1/tracked-items error');
    return res.status(500).json({ error: 'Failed to update item' });
  }
});

app.delete('/api/v1/tracked-items/:id', requireAuth, async (req, res) => {
  if (!validateDocId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid item ID' });
  }
  try {
    const ref = db.collection('trackedItems').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Item not found' });
    const existing = snap.data();
    if (existing.ownerId !== req.user.uid) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    await ref.delete();

    // Clean up parent receipt count (or remove orphaned empty receipt)
    if (existing.receiptId && validateDocId(existing.receiptId)) {
      const remaining = await db
        .collection('trackedItems')
        .where('ownerId', '==', req.user.uid)
        .where('receiptId', '==', existing.receiptId)
        .get();
      const rcptRef = db.collection('receipts').doc(existing.receiptId);
      if (remaining.empty) {
        await rcptRef.delete();
      } else {
        await rcptRef.update({ itemCount: remaining.size });
      }
    }
    return res.json({ ok: true });
  } catch {
    console.error('DELETE /api/v1/tracked-items error');
    return res.status(500).json({ error: 'Failed to delete item' });
  }
});

// JSON error handler for malformed JSON or oversized payloads (prevents HTML stack traces)
app.use((err, _req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'Request payload is too large. Crop the photo tighter and try again.' });
  }
  if (err && (err instanceof SyntaxError || err.status === 400)) {
    return res.status(400).json({ error: 'Malformed JSON request body.' });
  }
  return next(err);
});

// Serve built Vite PWA from dist/
const distDir = path.join(__dirname, 'dist');
app.use(express.static(distDir));
app.get(/^(?!\/api\/).*/, (_req, res) => {
  res.sendFile(path.join(distDir, 'index.html'));
});

const port = Number(process.env.PORT || 8080);
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
app.listen(port, host, () => {
  console.log(process.env.K_SERVICE ? `Server listening on port ${port}` : `Server listening on http://localhost:${port}`);
});
