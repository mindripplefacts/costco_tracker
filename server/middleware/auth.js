import { adminAuth, db } from '../firebase.js';
import { logEvent } from '../logger.js';

export async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Authentication required', code: 'UNAUTHENTICATED' });
    }
    const idToken = authHeader.slice('Bearer '.length).trim();
    if (!idToken) {
      return res.status(401).json({ error: 'Authentication required', code: 'UNAUTHENTICATED' });
    }
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    if (decoded.email_verified !== true) {
      return res.status(403).json({
        error: 'A verified email account is required.',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }
    req.user = {
      uid: decoded.uid,
      email: decoded.email || null,
    };
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired session token', code: 'INVALID_TOKEN' });
  }
}

export async function requireActiveCohort(req, res, next) {
  try {
    const snap = await db.collection('users').doc(req.user.uid).get();
    if (snap.exists && snap.data()?.cohortStatus === 'paused') {
      return res.status(403).json({
        error: 'Account access is currently paused.',
        code: 'COHORT_PAUSED',
      });
    }
    return next();
  } catch (err) {
    logEvent('ERROR', 'cohort_check_failed', {
      requestId: req.requestId,
      errorCode: err?.code || 'unknown',
    });
    return res.status(500).json({ error: 'Failed to verify account status', code: 'INTERNAL_ERROR' });
  }
}
