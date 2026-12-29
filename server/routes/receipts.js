import crypto from 'node:crypto';
import express, { Router } from 'express';
import {
  DOC_ID_RE,
  ParseReceiptRequestSchema,
  SaveReceiptRequestSchema,
  computeNetUnitPrice,
  evaluateEligibility,
  scrubPiiText,
} from '../../packages/core/dist/index.js';
import { db } from '../firebase.js';
import { logEvent } from '../logger.js';
import { requireActiveCohort, requireAuth } from '../middleware/auth.js';
import {
  GLOBAL_MAX_SCANS_PER_DAY,
  MAX_PASTE_PER_DAY,
  MAX_SCANS_PER_DAY,
} from '../middleware/rateLimit.js';
import { ExtractorError, extractReceiptFromImage, parsePastedReceiptText } from '../extractors/index.js';
import { deleteAlertsForReceipt, deleteQueryInBatches } from '../services/firestoreOps.js';
import { refundPersistentQuota, reservePersistentQuota } from '../services/ledger.js';

const parseJsonParser = express.json({ limit: '6mb' });
export const receiptsRouter = Router();

function hashUid(uid) {
  return crypto.createHash('sha256').update(uid).digest('hex').slice(0, 20);
}

receiptsRouter.post('/parse', requireAuth, requireActiveCohort, parseJsonParser, async (req, res) => {
  const parsed = ParseReceiptRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid parse request',
      code: 'VALIDATION_ERROR',
    });
  }

  const { imageDataUrl, pastedText, hintChannel, hintWarehouseId, hintPurchaseDate } = parsed.data;
  const hints = { hintChannel, hintWarehouseId, hintPurchaseDate };
  const uidHash = hashUid(req.user.uid);

  if (pastedText) {
    let pasteKey;
    try {
      pasteKey = await reservePersistentQuota(`paste:${uidHash}`, MAX_PASTE_PER_DAY);
    } catch (err) {
      logEvent('ERROR', 'quota_check_failed', { requestId: req.requestId, errorCode: err?.code || 'unknown' });
      return res.status(503).json({ error: 'Rate limit check unavailable. Try again shortly.', code: 'QUOTA_UNAVAILABLE' });
    }
    if (!pasteKey) {
      return res.status(429).json({
        error: `Daily paste-parse limit reached (${MAX_PASTE_PER_DAY}/day). Try again tomorrow.`,
        code: 'RATE_LIMITED',
      });
    }
    const draft = parsePastedReceiptText(pastedText, hints);
    return res.json({ draft, imageStored: false });
  }

  let userKey = null;
  let globalKey = null;
  try {
    userKey = await reservePersistentQuota(`scan:${uidHash}`, MAX_SCANS_PER_DAY);
    if (!userKey) {
      return res.status(429).json({
        error: `Daily photo-scan limit reached (${MAX_SCANS_PER_DAY}/day). Use Paste/Type mode or try again tomorrow.`,
        code: 'RATE_LIMITED',
      });
    }
    globalKey = await reservePersistentQuota('scan:GLOBAL', GLOBAL_MAX_SCANS_PER_DAY);
    if (!globalKey) {
      await refundPersistentQuota(userKey);
      return res.status(429).json({
        error: 'Daily photo-scan capacity reached. Please use Paste/Type mode or try again tomorrow.',
        code: 'GLOBAL_RATE_LIMITED',
      });
    }
  } catch (err) {
    if (userKey) await refundPersistentQuota(userKey);
    logEvent('ERROR', 'quota_check_failed', { requestId: req.requestId, errorCode: err?.code || 'unknown' });
    return res.status(503).json({ error: 'Rate limit check unavailable. Try again shortly.', code: 'QUOTA_UNAVAILABLE' });
  }

  try {
    const draft = await extractReceiptFromImage(imageDataUrl, hints);
    return res.json({ draft, imageStored: false });
  } catch (err) {
    await refundPersistentQuota(userKey);
    await refundPersistentQuota(globalKey);
    if (err instanceof ExtractorError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    logEvent('ERROR', 'parse_receipt_unexpected', { requestId: req.requestId });
    return res.status(502).json({
      error: 'Could not scan receipt right now. Try Paste/Type mode.',
      code: 'EXTRACTOR_ERROR',
    });
  }
});

// Transactional save preventing cross-user overwrites and concurrent duplicate-item races
receiptsRouter.post('/', requireAuth, requireActiveCohort, async (req, res) => {
  const parsed = SaveReceiptRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid receipt payload',
      code: 'VALIDATION_ERROR',
    });
  }

  const input = parsed.data;
  try {
    const uid = req.user.uid;
    const receiptId = input.idempotencyKey
      ? `rcpt_${hashUid(uid)}_${input.idempotencyKey}`
      : db.collection('receipts').doc().id;
    const receiptRef = db.collection('receipts').doc(receiptId);

    const txResult = await db.runTransaction(async (tx) => {
      const existingSnap = await tx.get(receiptRef);
      if (existingSnap.exists) {
        const existingData = existingSnap.data();
        if (existingData?.ownerId !== uid) {
          return { conflict: true };
        }
        return { deduplicated: true, receipt: existingData };
      }

      const now = new Date().toISOString();
      const receiptDoc = {
        id: receiptRef.id,
        ownerId: uid,
        channel: input.channel,
        warehouseId: input.channel === 'online' ? null : input.warehouseId,
        zipCode: input.channel === 'online' ? null : input.zipCode || null,
        timeZone: input.timeZone,
        purchaseDate: input.purchaseDate,
        inputMode: input.inputMode,
        subtotal: input.subtotal,
        tax: input.tax,
        itemCount: input.items.length,
        createdAt: now,
      };
      tx.create(receiptRef, receiptDoc);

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
          timeZone: receiptDoc.timeZone,
        });

        const trackRef = db.collection('trackedItems').doc();
        const trackDoc = {
          id: trackRef.id,
          receiptId: receiptRef.id,
          ownerId: uid,
          channel: receiptDoc.channel,
          warehouseId: receiptDoc.warehouseId,
          zipCode: receiptDoc.zipCode,
          timeZone: receiptDoc.timeZone,
          itemNumber: item.itemNumber,
          productUrlId: null,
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
        tx.create(trackRef, trackDoc);
        createdItems.push(trackDoc);
      }

      return { deduplicated: false, receipt: receiptDoc, items: createdItems };
    });

    if (txResult.conflict) {
      return res.status(409).json({ error: 'Receipt identifier conflict.', code: 'ID_CONFLICT' });
    }
    if (txResult.deduplicated) {
      const existingItems = await db
        .collection('trackedItems')
        .where('ownerId', '==', uid)
        .where('receiptId', '==', receiptId)
        .get();
      return res.status(200).json({
        receipt: txResult.receipt,
        items: existingItems.docs.map((d) => d.data()),
        deduplicated: true,
      });
    }
    return res.status(201).json({ receipt: txResult.receipt, items: txResult.items });
  } catch (err) {
    logEvent('ERROR', 'save_receipt_failed', { requestId: req.requestId, errorCode: err?.code || 'unknown' });
    return res.status(500).json({ error: 'Failed to save receipt', code: 'INTERNAL_ERROR' });
  }
});

receiptsRouter.get('/', requireAuth, async (req, res) => {
  try {
    const snap = await db
      .collection('receipts')
      .where('ownerId', '==', req.user.uid)
      .orderBy('purchaseDate', 'desc')
      .limit(200)
      .get();
    return res.json({ receipts: snap.docs.map((d) => d.data()) });
  } catch (err) {
    logEvent('ERROR', 'list_receipts_failed', { requestId: req.requestId, errorCode: err?.code || 'unknown' });
    return res.status(500).json({ error: 'Failed to fetch receipts', code: 'INTERNAL_ERROR' });
  }
});

receiptsRouter.delete('/:id', requireAuth, async (req, res) => {
  if (!DOC_ID_RE.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid receipt ID', code: 'VALIDATION_ERROR' });
  }
  try {
    const ref = db.collection('receipts').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'Receipt not found', code: 'NOT_FOUND' });
    if (snap.data()?.ownerId !== req.user.uid) {
      return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
    }
    await deleteAlertsForReceipt(req.user.uid, req.params.id);
    await deleteQueryInBatches(
      db.collection('trackedItems').where('ownerId', '==', req.user.uid).where('receiptId', '==', req.params.id)
    );
    await ref.delete();
    return res.json({ ok: true });
  } catch (err) {
    logEvent('ERROR', 'delete_receipt_failed', { requestId: req.requestId, errorCode: err?.code || 'unknown' });
    return res.status(500).json({ error: 'Failed to delete receipt', code: 'INTERNAL_ERROR' });
  }
});
