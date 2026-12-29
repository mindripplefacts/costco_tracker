import { getTodayIso } from '../../packages/core/dist/index.js';
import { db } from '../firebase.js';
import { logEvent } from '../logger.js';

export function parseNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export function parseNonNegativeFloat(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function parsePositiveFloat(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getApifyLimits() {
  return {
    // Hard kill-switch defaults to 0 so nothing spends paid/free Apify credit until explicitly enabled
    maxDailyItems: parseNonNegativeInt(process.env.MAX_DAILY_APIFY_ITEMS, 0),
    // Default $4.00/mo ceiling leaves a $1 buffer inside Apify's ~$5/mo free credit (0 also halts spend)
    maxMonthlyUsd: parseNonNegativeFloat(process.env.MAX_MONTHLY_APIFY_USD, 4.0),
    // Published PPE rate (~$0.005/product), NOT Apify's tiny platform usageTotalUsd fee alone
    estCostPerItemUsd: parsePositiveFloat(process.env.ESTIMATED_COST_PER_ITEM_USD, 0.005),
    cacheTtlHours: parseNonNegativeInt(process.env.PRICE_CACHE_TTL_HOURS, 18),
  };
}

function monthKey(dayIso) {
  return dayIso.slice(0, 7);
}

/**
 * Atomically reserves one unit of daily quota in Firestore (`rateLimits/{bucket}__{YYYY-MM-DD}`).
 * Survives container restarts and scales safely past --max=1.
 */
export async function reservePersistentQuota(bucket, maxAllowed) {
  const today = getTodayIso();
  const safeBucket = String(bucket).replace(/[^A-Za-z0-9:_-]/g, '_').slice(0, 100);
  const docId = `${safeBucket}__${today}`;
  const ref = db.collection('rateLimits').doc(docId);

  const reserved = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const current = snap.exists ? Number(snap.data()?.count || 0) : 0;
    if (current >= maxAllowed) return false;
    const now = new Date().toISOString();
    tx.set(
      ref,
      {
        bucket: safeBucket,
        day: today,
        count: current + 1,
        updatedAt: now,
        ...(snap.exists ? {} : { createdAt: now }),
      },
      { merge: true }
    );
    return true;
  });

  return reserved ? docId : null;
}

export async function refundPersistentQuota(docId) {
  if (!docId) return;
  const ref = db.collection('rateLimits').doc(docId);
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const current = Number(snap.data()?.count || 0);
      tx.update(ref, {
        count: Math.max(0, current - 1),
        updatedAt: new Date().toISOString(),
      });
    });
  } catch (err) {
    logEvent('WARNING', 'refund_quota_failed', { errorCode: err?.code || 'unknown' });
  }
}

/**
 * Checks kill-switch + daily item cap + monthly USD budget (using max of estimated vs reported spend),
 * and atomically reserves item count.
 * Returns { allowed, reason, reservedCount, estimatedUsd, unitCostUsd, dayId, monthId }.
 */
export async function reserveApifyBudget(requestedItems, todayIso = getTodayIso()) {
  const limits = getApifyLimits();
  if (limits.maxDailyItems <= 0) {
    return { allowed: false, reason: 'KILL_SWITCH_ACTIVE', reservedCount: 0, estimatedUsd: 0, unitCostUsd: limits.estCostPerItemUsd };
  }
  if (limits.maxMonthlyUsd <= 0) {
    return { allowed: false, reason: 'MONTHLY_USD_CAP_REACHED', reservedCount: 0, estimatedUsd: 0, unitCostUsd: limits.estCostPerItemUsd };
  }
  const wanted = Math.max(0, Math.floor(Number(requestedItems) || 0));
  if (wanted <= 0) {
    return { allowed: false, reason: 'NO_ITEMS', reservedCount: 0, estimatedUsd: 0, unitCostUsd: limits.estCostPerItemUsd };
  }

  const dayId = todayIso;
  const monthId = monthKey(todayIso);
  const dayRef = db.collection('apifyUsage').doc(dayId);
  const monthRef = db.collection('apifyMonthly').doc(monthId);

  return db.runTransaction(async (tx) => {
    const [daySnap, monthSnap] = await Promise.all([tx.get(dayRef), tx.get(monthRef)]);
    const dayItems = daySnap.exists ? Number(daySnap.data()?.itemsRequested || 0) : 0;
    const dayRemaining = Math.max(0, limits.maxDailyItems - dayItems);
    if (dayRemaining <= 0) {
      return { allowed: false, reason: 'DAILY_ITEM_CAP_REACHED', reservedCount: 0, estimatedUsd: 0, unitCostUsd: limits.estCostPerItemUsd };
    }

    const monthEstimated = monthSnap.exists ? Number(monthSnap.data()?.estimatedCostUsd || 0) : 0;
    const monthReported = monthSnap.exists ? Number(monthSnap.data()?.reportedUsageUsd || 0) : 0;
    const monthSpent = Math.max(monthEstimated, monthReported);
    const monthBudgetRemaining = Math.max(0, limits.maxMonthlyUsd - monthSpent);
    const maxItemsByBudget = Math.floor(monthBudgetRemaining / limits.estCostPerItemUsd);
    if (maxItemsByBudget <= 0) {
      return { allowed: false, reason: 'MONTHLY_USD_CAP_REACHED', reservedCount: 0, estimatedUsd: 0, unitCostUsd: limits.estCostPerItemUsd };
    }

    const reservedCount = Math.min(wanted, dayRemaining, maxItemsByBudget);
    const estimatedUsd = Math.round(reservedCount * limits.estCostPerItemUsd * 10000) / 10000;
    const now = new Date().toISOString();

    tx.set(
      dayRef,
      {
        day: dayId,
        itemsRequested: dayItems + reservedCount,
        runs: (daySnap.exists ? Number(daySnap.data()?.runs || 0) : 0) + 1,
        estimatedCostUsd:
          Math.round(
            ((daySnap.exists ? Number(daySnap.data()?.estimatedCostUsd || 0) : 0) + estimatedUsd) *
              10000
          ) / 10000,
        updatedAt: now,
      },
      { merge: true }
    );

    tx.set(
      monthRef,
      {
        month: monthId,
        itemsRequested: (monthSnap.exists ? Number(monthSnap.data()?.itemsRequested || 0) : 0) + reservedCount,
        runs: (monthSnap.exists ? Number(monthSnap.data()?.runs || 0) : 0) + 1,
        estimatedCostUsd: Math.round((monthEstimated + estimatedUsd) * 10000) / 10000,
        updatedAt: now,
      },
      { merge: true }
    );

    return {
      allowed: true,
      reason: null,
      reservedCount,
      estimatedUsd,
      unitCostUsd: limits.estCostPerItemUsd,
      dayId,
      monthId,
    };
  });
}

export async function recordApifyOutcome(
  dayId,
  monthId,
  { reportedUsageUsd = 0, unusedItems = 0, errorCount = 0, unitCostUsd = null }
) {
  const rate = unitCostUsd && unitCostUsd > 0 ? unitCostUsd : getApifyLimits().estCostPerItemUsd;
  const refundUsd = Math.round(Math.max(0, unusedItems) * rate * 10000) / 10000;
  const safeReported = Number.isFinite(reportedUsageUsd) && reportedUsageUsd > 0 ? reportedUsageUsd : 0;
  const dayRef = db.collection('apifyUsage').doc(dayId);
  const monthRef = db.collection('apifyMonthly').doc(monthId);

  await db.runTransaction(async (tx) => {
    const [daySnap, monthSnap] = await Promise.all([tx.get(dayRef), tx.get(monthRef)]);
    const now = new Date().toISOString();

    const nextDayItems = Math.max(0, Number(daySnap.data()?.itemsRequested || 0) - Math.max(0, unusedItems));
    const nextDayEst = Math.max(
      0,
      Math.round((Number(daySnap.data()?.estimatedCostUsd || 0) - refundUsd) * 10000) / 10000
    );
    const nextDayRep = Math.round((Number(daySnap.data()?.reportedUsageUsd || 0) + safeReported) * 100000) / 100000;
    tx.set(
      dayRef,
      {
        itemsRequested: nextDayItems,
        estimatedCostUsd: nextDayEst,
        reportedUsageUsd: nextDayRep,
        errors: Number(daySnap.data()?.errors || 0) + Math.max(0, errorCount),
        updatedAt: now,
      },
      { merge: true }
    );

    const nextMonthItems = Math.max(0, Number(monthSnap.data()?.itemsRequested || 0) - Math.max(0, unusedItems));
    const nextMonthEst = Math.max(
      0,
      Math.round((Number(monthSnap.data()?.estimatedCostUsd || 0) - refundUsd) * 10000) / 10000
    );
    const nextMonthRep = Math.round((Number(monthSnap.data()?.reportedUsageUsd || 0) + safeReported) * 100000) / 100000;
    tx.set(
      monthRef,
      {
        itemsRequested: nextMonthItems,
        estimatedCostUsd: nextMonthEst,
        reportedUsageUsd: nextMonthRep,
        errors: Number(monthSnap.data()?.errors || 0) + Math.max(0, errorCount),
        updatedAt: now,
      },
      { merge: true }
    );
  });
}

/**
 * Acquires a daily job lease in `jobRuns/{dayIso}` to prevent duplicate concurrent cron executions.
 * Only `running` (active lease) and `completed` block a re-run; `skipped`, `partial`, and `failed` allow retry.
 */
export async function acquireJobLease(dayIso = getTodayIso(), leaseMinutes = 10) {
  const ref = db.collection('jobRuns').doc(dayIso);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    if (snap.exists) {
      const data = snap.data() || {};
      if (data.status === 'running' && data.leaseUntil && Date.parse(data.leaseUntil) > nowMs) {
        return { acquired: false, reason: 'ALREADY_RUNNING' };
      }
      if (data.status === 'completed') {
        return { acquired: false, reason: 'ALREADY_COMPLETED' };
      }
    }
    const leaseUntil = new Date(nowMs + leaseMinutes * 60_000).toISOString();
    tx.set(
      ref,
      {
        day: dayIso,
        status: 'running',
        startedAt: nowIso,
        leaseUntil,
        updatedAt: nowIso,
      },
      { merge: true }
    );
    return { acquired: true, reason: null };
  });
}

export async function finishJobLease(dayIso, status, stats) {
  const nowIso = new Date().toISOString();
  await db
    .collection('jobRuns')
    .doc(dayIso)
    .set(
      {
        day: dayIso,
        status,
        completedAt: nowIso,
        leaseUntil: nowIso,
        stats,
        updatedAt: nowIso,
      },
      { merge: true }
    );
}
