import { Router } from 'express';
import { DEFAULT_TIME_ZONE, UpdateProfileSchema } from '../../packages/core/dist/index.js';
import { adminAuth, db } from '../firebase.js';
import { logEvent } from '../logger.js';
import { requireAuth } from '../middleware/auth.js';
import { deleteQueryInBatches } from '../services/firestoreOps.js';

export const meRouter = Router();

meRouter.get('/', requireAuth, async (req, res) => {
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
        timeZone: DEFAULT_TIME_ZONE,
        emailAlertsEnabled: false,
        cohortStatus: 'active',
        createdAt: now,
        updatedAt: now,
      };
      await ref.set(profile);
      return res.json(profile);
    }
    return res.json(snap.data());
  } catch (err) {
    logEvent('ERROR', 'get_me_failed', { requestId: req.requestId, errorCode: err?.code || 'unknown' });
    return res.status(500).json({ error: 'Failed to load profile', code: 'INTERNAL_ERROR' });
  }
});

meRouter.patch('/', requireAuth, async (req, res) => {
  const parsed = UpdateProfileSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid profile update',
      code: 'VALIDATION_ERROR',
    });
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
          timeZone: parsed.data.timeZone ?? DEFAULT_TIME_ZONE,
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
  } catch (err) {
    logEvent('ERROR', 'patch_me_failed', { requestId: req.requestId, errorCode: err?.code || 'unknown' });
    return res.status(500).json({ error: 'Failed to update profile', code: 'INTERNAL_ERROR' });
  }
});

meRouter.get('/export', requireAuth, async (req, res) => {
  const RECEIPT_CAP = 500;
  const ITEM_CAP = 1000;
  const ALERT_CAP = 1000;
  try {
    const uid = req.user.uid;
    const [profileSnap, receiptsSnap, itemsSnap, alertsSnap] = await Promise.all([
      db.collection('users').doc(uid).get(),
      db.collection('receipts').where('ownerId', '==', uid).limit(RECEIPT_CAP + 1).get(),
      db.collection('trackedItems').where('ownerId', '==', uid).limit(ITEM_CAP + 1).get(),
      db.collection('alerts').where('ownerId', '==', uid).limit(ALERT_CAP + 1).get(),
    ]);
    res.setHeader('Content-Disposition', 'attachment; filename="receipt-price-tracker-export.json"');
    return res.json({
      exportedAt: new Date().toISOString(),
      truncated: {
        receipts: receiptsSnap.size > RECEIPT_CAP,
        trackedItems: itemsSnap.size > ITEM_CAP,
        alerts: alertsSnap.size > ALERT_CAP,
      },
      profile: profileSnap.exists ? profileSnap.data() : null,
      receipts: receiptsSnap.docs.slice(0, RECEIPT_CAP).map((d) => d.data()),
      trackedItems: itemsSnap.docs.slice(0, ITEM_CAP).map((d) => d.data()),
      alerts: alertsSnap.docs.slice(0, ALERT_CAP).map((d) => d.data()),
    });
  } catch (err) {
    logEvent('ERROR', 'export_me_failed', { requestId: req.requestId, errorCode: err?.code || 'unknown' });
    return res.status(500).json({ error: 'Failed to export data', code: 'INTERNAL_ERROR' });
  }
});

meRouter.delete('/', requireAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    await deleteQueryInBatches(db.collection('alerts').where('ownerId', '==', uid));
    await deleteQueryInBatches(db.collection('trackedItems').where('ownerId', '==', uid));
    await deleteQueryInBatches(db.collection('receipts').where('ownerId', '==', uid));
    await db.collection('users').doc(uid).delete();
    try {
      await adminAuth.deleteUser(uid);
    } catch (authErr) {
      if (authErr?.code !== 'auth/user-not-found') throw authErr;
    }
    return res.json({ ok: true, deleted: true });
  } catch (err) {
    logEvent('ERROR', 'delete_me_failed', { requestId: req.requestId, errorCode: err?.code || 'unknown' });
    return res.status(500).json({ error: 'Failed to delete account data', code: 'INTERNAL_ERROR' });
  }
});
