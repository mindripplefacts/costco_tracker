import { Router } from 'express';
import {
  DOC_ID_RE,
  UpdateTrackedItemSchema,
  evaluateEligibility,
  scrubPiiText,
} from '../../packages/core/dist/index.js';
import { db } from '../firebase.js';
import { logEvent } from '../logger.js';
import { requireAuth } from '../middleware/auth.js';
import { deleteAlertsForTrackedItem } from '../services/firestoreOps.js';

export const itemsRouter = Router();

itemsRouter.get('/', requireAuth, async (req, res) => {
  try {
    const snap = await db
      .collection('trackedItems')
      .where('ownerId', '==', req.user.uid)
      .orderBy('claimDeadline', 'asc')
      .limit(500)
      .get();
    return res.json({ items: snap.docs.map((d) => d.data()) });
  } catch (err) {
    logEvent('ERROR', 'list_items_failed', { requestId: req.requestId, errorCode: err?.code || 'unknown' });
    return res.status(500).json({ error: 'Failed to fetch tracked items', code: 'INTERNAL_ERROR' });
  }
});

// Transactional PATCH prevents lost updates against concurrent Step 2 cron price checks
itemsRouter.patch('/:id', requireAuth, async (req, res) => {
  if (!DOC_ID_RE.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid item ID', code: 'VALIDATION_ERROR' });
  }
  const parsed = UpdateTrackedItemSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid item update',
      code: 'VALIDATION_ERROR',
    });
  }

  try {
    const ref = db.collection('trackedItems').doc(req.params.id);
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { status: 404, error: 'Item not found', code: 'NOT_FOUND' };
      const existing = snap.data();
      if (existing.ownerId !== req.user.uid) {
        return { status: 403, error: 'Forbidden', code: 'FORBIDDEN' };
      }

      const editingPricing =
        parsed.data.qty !== undefined ||
        parsed.data.unitPricePaid !== undefined ||
        parsed.data.instantSavingsPerUnit !== undefined;
      if (editingPricing && (existing.status === 'claimed' || existing.status === 'expired')) {
        return {
          status: 409,
          error: 'Cannot edit pricing on a claimed or expired item.',
          code: 'ITEM_LOCKED',
        };
      }

      const nextName = parsed.data.name
        ? scrubPiiText(parsed.data.name).text.slice(0, 120) || existing.name
        : existing.name;
      const nextQty = parsed.data.qty ?? existing.qty;
      const nextPrice = parsed.data.unitPricePaid ?? existing.unitPricePaid;
      const nextSavings = parsed.data.instantSavingsPerUnit ?? existing.instantSavingsPerUnit;
      if (nextSavings > nextPrice) {
        return {
          status: 400,
          error: 'Instant savings cannot exceed item unit price.',
          code: 'VALIDATION_ERROR',
        };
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
        promoStart: existing.promoStart,
        promoEnd: existing.promoEnd,
        timeZone: existing.timeZone,
      });

      let nextStatus = existing.status;
      if (parsed.data.status) {
        if (existing.status === 'expired' && parsed.data.status === 'tracking') {
          return {
            status: 409,
            error: 'Cannot reopen an expired 30-day item.',
            code: 'ITEM_EXPIRED',
          };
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
      tx.update(ref, patch);
      return { status: 200, item: { ...existing, ...patch } };
    });

    if (outcome.status !== 200) {
      return res.status(outcome.status).json({ error: outcome.error, code: outcome.code });
    }
    return res.json({ item: outcome.item });
  } catch (err) {
    logEvent('ERROR', 'patch_item_failed', { requestId: req.requestId, errorCode: err?.code || 'unknown' });
    return res.status(500).json({ error: 'Failed to update item', code: 'INTERNAL_ERROR' });
  }
});

// Transactional delete updating parent receipt count + cascading linked alerts
itemsRouter.delete('/:id', requireAuth, async (req, res) => {
  if (!DOC_ID_RE.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid item ID', code: 'VALIDATION_ERROR' });
  }
  try {
    const ref = db.collection('trackedItems').doc(req.params.id);
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { status: 404, error: 'Item not found', code: 'NOT_FOUND' };
      const existing = snap.data();
      if (existing.ownerId !== req.user.uid) {
        return { status: 403, error: 'Forbidden', code: 'FORBIDDEN' };
      }

      let rcptRef = null;
      let remainingCount = null;
      if (existing.receiptId && DOC_ID_RE.test(existing.receiptId)) {
        const siblingsSnap = await tx.get(
          db
            .collection('trackedItems')
            .where('ownerId', '==', req.user.uid)
            .where('receiptId', '==', existing.receiptId)
        );
        remainingCount = siblingsSnap.docs.filter((d) => d.id !== req.params.id).length;
        rcptRef = db.collection('receipts').doc(existing.receiptId);
      }

      tx.delete(ref);
      if (rcptRef !== null) {
        if (remainingCount === 0) {
          tx.delete(rcptRef);
        } else {
          tx.update(rcptRef, { itemCount: remainingCount });
        }
      }
      return { status: 200 };
    });

    if (outcome.status !== 200) {
      return res.status(outcome.status).json({ error: outcome.error, code: outcome.code });
    }
    await deleteAlertsForTrackedItem(req.user.uid, req.params.id);
    return res.json({ ok: true });
  } catch (err) {
    logEvent('ERROR', 'delete_item_failed', { requestId: req.requestId, errorCode: err?.code || 'unknown' });
    return res.status(500).json({ error: 'Failed to delete item', code: 'INTERNAL_ERROR' });
  }
});
