import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, applicationDefault, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import {
  ParseReceiptRequestSchema,
  SaveReceiptRequestSchema,
  UpdateProfileSchema,
  UpdateTrackedItemSchema,
  computeNetUnitPrice,
  evaluateEligibility,
  scrubPiiText,
} from './packages/core/dist/index.js';
import { extractReceiptFromImage, parsePastedReceiptText } from './server/extractors.js';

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
app.use(express.json({ limit: '6mb' }));

// Security headers for mobile/web browsers
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

// Simple per-user parse rate limit (10 image scans/day default)
const MAX_SCANS_PER_DAY = Number(process.env.MAX_SCANS_PER_DAY || 10);
const parseRateCounts = new Map();

function checkAndIncrementScanLimit(uid) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${uid}__${day}`;
  const current = parseRateCounts.get(key) || 0;
  if (current >= MAX_SCANS_PER_DAY) return false;
  parseRateCounts.set(key, current + 1);
  return true;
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
    const decoded = await adminAuth.verifyIdToken(idToken);
    req.user = {
      uid: decoded.uid,
      email: decoded.email_verified === true ? decoded.email || null : null,
    };
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired session token' });
  }
}

// Health check
app.get('/api/v1/health', (_req, res) => {
  res.json({
    ok: true,
    version: '0.1.0',
    extractor: (process.env.RECEIPT_EXTRACTOR || 'gemini').toLowerCase(),
    imageExtractorReady: Boolean(process.env.GEMINI_API_KEY || process.env.OPENROUTER_API_KEY),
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
        emailAlertsEnabled: true,
        cohortStatus: 'active',
        createdAt: now,
        updatedAt: now,
      };
      await ref.set(profile);
      return res.json(profile);
    }
    return res.json(snap.data());
  } catch (err) {
    console.error('GET /api/v1/me failed:', err instanceof Error ? err.message : 'unknown');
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
    const snap = await ref.get();
    const now = new Date().toISOString();
    if (!snap.exists) {
      const profile = {
        uid: req.user.uid,
        email: req.user.email,
        defaultWarehouseId: parsed.data.defaultWarehouseId ?? null,
        defaultZip: parsed.data.defaultZip ?? null,
        emailAlertsEnabled: parsed.data.emailAlertsEnabled ?? true,
        cohortStatus: 'active',
        createdAt: now,
        updatedAt: now,
      };
      await ref.set(profile);
      return res.json(profile);
    }
    const update = {
      ...parsed.data,
      updatedAt: now,
    };
    await ref.update(update);
    return res.json({ ...snap.data(), ...update });
  } catch (err) {
    console.error('PATCH /api/v1/me failed:', err instanceof Error ? err.message : 'unknown');
    return res.status(500).json({ error: 'Failed to update profile' });
  }
});

// Parse receipt (in-memory only — image buffer is NEVER saved or logged)
app.post('/api/v1/receipts/parse', requireAuth, async (req, res) => {
  const parsed = ParseReceiptRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid parse request' });
  }

  const { imageDataUrl, pastedText, hintChannel, hintWarehouseId, hintPurchaseDate } = parsed.data;
  const hints = { hintChannel, hintWarehouseId, hintPurchaseDate };

  try {
    if (pastedText) {
      const draft = parsePastedReceiptText(pastedText, hints);
      return res.json({ draft, imageStored: false });
    }

    if (!checkAndIncrementScanLimit(req.user.uid)) {
      return res.status(429).json({
        error: `Daily scan limit reached (${MAX_SCANS_PER_DAY}/day). Use Type / Paste mode or try again tomorrow.`,
      });
    }

    const draft = await extractReceiptFromImage(imageDataUrl, hints);
    // Explicitly release reference to image payload before sending response
    return res.json({ draft, imageStored: false });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Receipt parsing failed';
    console.error('POST /api/v1/receipts/parse failed:', msg.slice(0, 160));
    return res.status(502).json({ error: msg });
  }
});

// Save confirmed receipt + create tracked item documents
app.post('/api/v1/receipts', requireAuth, async (req, res) => {
  const parsed = SaveReceiptRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid receipt payload' });
  }

  const input = parsed.data;
  if (input.channel === 'warehouse' && !input.warehouseId) {
    return res.status(400).json({ error: 'Warehouse number is required for in-warehouse receipts' });
  }

  try {
    const now = new Date().toISOString();
    const receiptRef = db.collection('receipts').doc();
    const receiptDoc = {
      id: receiptRef.id,
      ownerId: req.user.uid,
      channel: input.channel,
      warehouseId: input.channel === 'online' ? null : input.warehouseId,
      zipCode: input.zipCode || null,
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
      const cleanName = scrubPiiText(item.name).text || `Item #${item.itemNumber}`;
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
  } catch (err) {
    console.error('POST /api/v1/receipts failed:', err instanceof Error ? err.message : 'unknown');
    return res.status(500).json({ error: 'Failed to save receipt' });
  }
});

app.get('/api/v1/receipts', requireAuth, async (req, res) => {
  try {
    const snap = await db
      .collection('receipts')
      .where('ownerId', '==', req.user.uid)
      .limit(100)
      .get();
    const receipts = snap.docs
      .map((d) => d.data())
      .sort((a, b) => String(b.purchaseDate).localeCompare(String(a.purchaseDate)));
    return res.json({ receipts });
  } catch (err) {
    console.error('GET /api/v1/receipts failed:', err instanceof Error ? err.message : 'unknown');
    return res.status(500).json({ error: 'Failed to fetch receipts' });
  }
});

app.get('/api/v1/tracked-items', requireAuth, async (req, res) => {
  try {
    const snap = await db
      .collection('trackedItems')
      .where('ownerId', '==', req.user.uid)
      .limit(250)
      .get();
    const items = snap.docs
      .map((d) => d.data())
      .sort((a, b) => String(a.claimDeadline).localeCompare(String(b.claimDeadline)));
    return res.json({ items });
  } catch (err) {
    console.error('GET /api/v1/tracked-items failed:', err instanceof Error ? err.message : 'unknown');
    return res.status(500).json({ error: 'Failed to fetch tracked items' });
  }
});

app.patch('/api/v1/tracked-items/:id', requireAuth, async (req, res) => {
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

    const nextName = parsed.data.name ? scrubPiiText(parsed.data.name).text || existing.name : existing.name;
    const nextQty = parsed.data.qty ?? existing.qty;
    const nextPrice = parsed.data.unitPricePaid ?? existing.unitPricePaid;
    const nextSavings = parsed.data.instantSavingsPerUnit ?? existing.instantSavingsPerUnit;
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

    const patch = {
      name: nextName,
      qty: nextQty,
      unitPricePaid: nextPrice,
      instantSavingsPerUnit: nextSavings,
      netUnitPricePaid: elig.netUnitPricePaid,
      taxable: nextTaxable,
      potentialSavings: elig.potentialSavings,
      claimDeadline: elig.claimDeadline,
      status: parsed.data.status ?? existing.status,
      updatedAt: new Date().toISOString(),
    };
    await ref.update(patch);
    return res.json({ item: { ...existing, ...patch } });
  } catch (err) {
    console.error('PATCH /api/v1/tracked-items failed:', err instanceof Error ? err.message : 'unknown');
    return res.status(500).json({ error: 'Failed to update item' });
  }
});

app.delete('/api/v1/tracked-items/:id', requireAuth, async (req, res) => {
  try {
    const ref = db.collection('trackedItems').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Item not found' });
    if (snap.data().ownerId !== req.user.uid) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    await ref.delete();
    return res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/v1/tracked-items failed:', err instanceof Error ? err.message : 'unknown');
    return res.status(500).json({ error: 'Failed to delete item' });
  }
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
  console.log(`Server listening on http://localhost:${port}`);
});
