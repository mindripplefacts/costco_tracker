import {
  buildCacheKey,
  evaluateEligibility,
  getTodayIso,
} from '../../packages/core/dist/index.js';
import { db } from '../firebase.js';
import { logEvent } from '../logger.js';
import {
  acquireJobLease,
  finishJobLease,
  getApifyLimits,
  recordApifyOutcome,
  reserveApifyBudget,
} from './ledger.js';
import { fetchPricesForGroup } from './priceProvider.js';
import { buildAlertDedupeKey, buildAlertDocId, sendPriceAlertEmail } from './notifier.js';

const MAX_ALERT_ATTEMPTS = 3;
const SENDING_LEASE_MS = 5 * 60_000;

function isCacheFresh(cacheDoc, ttlHours, nowMs = Date.now()) {
  if (!cacheDoc || cacheDoc.lastCheckStatus !== 'ok' || !cacheDoc.lastCheckedAt) return false;
  const checkedMs = Date.parse(cacheDoc.lastCheckedAt);
  if (Number.isNaN(checkedMs)) return false;
  return nowMs - checkedMs < ttlHours * 3_600_000;
}

/**
 * Pure helper evaluating which alert (if any) applies to a tracked item after a price check.
 * Exported for deterministic unit testing.
 */
export function decideAlertsForItem({ item, elig, userProfile }) {
  if (!elig.isDropFound || elig.isExpired) return [];
  if (item.status === 'claimed' || item.status === 'dismissed' || item.status === 'expired') return [];
  if (!userProfile?.emailAlertsEnabled || !userProfile?.email) return [];

  const toSend = [];
  const price = Number(item.latestPrice);
  if (Number.isFinite(price) && price > 0) {
    toSend.push({
      type: 'price_drop',
      triggeredPrice: price,
      savingsAmount: elig.potentialSavings,
      deadlineDate: elig.claimDeadline,
    });
  }
  if (elig.isUrgent && elig.daysLeft >= 0) {
    toSend.push({
      type: 'deadline_3d',
      triggeredPrice: Number.isFinite(price) ? price : 0,
      savingsAmount: elig.potentialSavings,
      deadlineDate: elig.claimDeadline,
    });
  }
  return toSend;
}

/**
 * Atomically claims an alert slot inside Firestore before calling Resend so overlapping runs
 * or post-send write errors cannot duplicate emails or recreate alerts for deleted items.
 */
async function claimAlertSendSlot({ itemRef, alertRef, dedupeKey, item, cand }) {
  return db.runTransaction(async (tx) => {
    const [itemSnap, alertSnap] = await Promise.all([tx.get(itemRef), tx.get(alertRef)]);
    if (!itemSnap.exists) return { claimed: false, reason: 'ITEM_DELETED' };
    const freshItem = itemSnap.data();
    if (freshItem.status === 'claimed' || freshItem.status === 'dismissed' || freshItem.status === 'expired') {
      return { claimed: false, reason: 'ITEM_CLOSED' };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let attempts = 0;

    if (alertSnap.exists) {
      const prev = alertSnap.data() || {};
      attempts = Number(prev.attempts || 0);
      if (prev.emailStatus === 'sent' || prev.emailStatus === 'skipped_opt_out') {
        return { claimed: false, reason: 'ALREADY_SENT' };
      }
      if (prev.permanentFailure === true || attempts >= MAX_ALERT_ATTEMPTS) {
        return { claimed: false, reason: 'ATTEMPTS_EXHAUSTED' };
      }
      if (
        prev.emailStatus === 'sending' &&
        prev.sendingLeaseUntil &&
        Date.parse(prev.sendingLeaseUntil) > nowMs
      ) {
        return { claimed: false, reason: 'SENDING_IN_PROGRESS' };
      }
    }

    const nextAttempts = attempts + 1;
    tx.set(alertRef, {
      id: alertRef.id,
      dedupeKey,
      ownerId: item.ownerId,
      receiptId: item.receiptId,
      trackedItemId: item.id,
      type: cand.type,
      triggeredPrice: cand.triggeredPrice,
      savingsAmount: cand.savingsAmount,
      deadlineDate: cand.deadlineDate,
      emailStatus: 'sending',
      attempts: nextAttempts,
      permanentFailure: false,
      sendingLeaseUntil: new Date(nowMs + SENDING_LEASE_MS).toISOString(),
      sentAt: nowIso,
    });
    return { claimed: true, attempts: nextAttempts };
  });
}

/**
 * Runs the daily channel-separated Costco price check job with:
 * - Job lease (`jobRuns/{YYYY-MM-DD}`) — `skipped`/`partial`/`failed` allow safe same-day retry
 * - Transactional expiry & item updates (never clobbers concurrent `claimed`/`dismissed` edits)
 * - Budgeted `vant47` primary + budgeted `sunny_eternity` fallback
 * - Preserved good `priceCache` on transient errors (so `deadline_3d` alerts remain valid)
 * - Atomic `sending` claim lock on alerts + attempt cap
 */
export async function runDailyPriceCheck({ dryRun = false, maxItemsOverride = null } = {}) {
  const todayIso = getTodayIso();
  const limits = getApifyLimits();
  const stats = {
    day: todayIso,
    dryRun: Boolean(dryRun),
    killSwitchActive: limits.maxDailyItems <= 0,
    itemsScanned: 0,
    expiredMarked: 0,
    uniqueCacheKeys: 0,
    cacheHits: 0,
    keysQueuedForFetch: 0,
    keysFetched: 0,
    providerErrors: 0,
    warehouseMismatches: 0,
    fallbackItemsBilled: 0,
    itemsUpdated: 0,
    dropsFound: 0,
    alertsCreated: 0,
    alertsSent: 0,
    alertsSkipped: 0,
    alertsFailed: 0,
    reportedUsageUsd: 0,
    estimatedUsd: 0,
    stopReason: null,
  };

  if (!dryRun) {
    const lease = await acquireJobLease(todayIso, 10);
    if (!lease.acquired) {
      return { ...stats, stopReason: lease.reason };
    }
  }

  try {
    const snap = await db
      .collection('trackedItems')
      .where('status', 'in', ['tracking', 'drop_found'])
      .limit(2000)
      .get();

    stats.itemsScanned = snap.size;
    if (snap.size === 2000) {
      logEvent('WARNING', 'price_check_scan_cap_reached', { limit: 2000, day: todayIso });
    }

    const activeItems = [];
    const expireEntries = [];

    for (const doc of snap.docs) {
      const item = doc.data();
      if (!item?.purchaseDate || !item?.itemNumber) continue;
      const elig = evaluateEligibility({
        channel: item.channel,
        warehouseId: item.warehouseId,
        purchaseDate: item.purchaseDate,
        qty: item.qty,
        unitPricePaid: item.unitPricePaid,
        instantSavingsPerUnit: item.instantSavingsPerUnit,
        latestSameChannelPrice: item.latestPrice,
        promoStart: item.promoStart,
        promoEnd: item.promoEnd,
        timeZone: item.timeZone,
      });
      if (elig.isExpired) {
        expireEntries.push({ id: doc.id, ref: doc.ref });
      } else {
        activeItems.push({ id: doc.id, ref: doc.ref, data: item });
      }
    }

    // Expire items transactionally so concurrent user claims/dismissals are never clobbered
    if (!dryRun && expireEntries.length > 0) {
      for (const entry of expireEntries) {
        const didExpire = await db.runTransaction(async (tx) => {
          const fresh = await tx.get(entry.ref);
          if (!fresh.exists) return false;
          const d = fresh.data();
          if (d.status === 'claimed' || d.status === 'dismissed' || d.status === 'expired') return false;
          tx.update(entry.ref, { status: 'expired', potentialSavings: 0, updatedAt: new Date().toISOString() });
          return true;
        });
        if (didExpire) stats.expiredMarked += 1;
      }
    } else if (dryRun) {
      stats.expiredMarked = expireEntries.length;
    }

    // Group active items by normalized cache key
    const byCacheKey = new Map();
    for (const entry of activeItems) {
      let key;
      try {
        key = buildCacheKey(entry.data.channel, entry.data.warehouseId, entry.data.itemNumber);
      } catch {
        continue;
      }
      if (!byCacheKey.has(key)) {
        byCacheKey.set(key, {
          cacheKey: key,
          channel: entry.data.channel,
          warehouseId: entry.data.warehouseId || null,
          zipCode: entry.data.zipCode || null,
          itemNumber: entry.data.itemNumber,
          items: [],
        });
      }
      const group = byCacheKey.get(key);
      if (!group.zipCode && entry.data.zipCode) group.zipCode = entry.data.zipCode;
      group.items.push(entry);
    }

    stats.uniqueCacheKeys = byCacheKey.size;
    const allKeys = [...byCacheKey.keys()];
    const cacheDocs = new Map();

    for (let i = 0; i < allKeys.length; i += 200) {
      const refs = allKeys.slice(i, i + 200).map((k) => db.collection('priceCache').doc(k));
      const snaps = await db.getAll(...refs);
      for (const s of snaps) {
        if (s.exists) cacheDocs.set(s.id, s.data());
      }
    }

    const toFetch = [];
    for (const [key, group] of byCacheKey.entries()) {
      if (isCacheFresh(cacheDocs.get(key), limits.cacheTtlHours)) {
        stats.cacheHits += 1;
      } else {
        toFetch.push(group);
      }
    }
    stats.keysQueuedForFetch = toFetch.length;

    if (!dryRun && toFetch.length > 0) {
      const capWanted =
        typeof maxItemsOverride === 'number' && maxItemsOverride >= 0
          ? Math.min(toFetch.length, Math.floor(maxItemsOverride))
          : toFetch.length;
      const budget = await reserveApifyBudget(capWanted, todayIso);
      if (!budget.allowed) {
        stats.stopReason = budget.reason;
      } else {
        const allowedFetch = toFetch.slice(0, budget.reservedCount);
        stats.estimatedUsd = budget.estimatedUsd;

        const byWarehouse = new Map();
        for (const g of allowedFetch) {
          const whKey = g.channel === 'online' ? 'online' : `wh_${g.warehouseId}`;
          if (!byWarehouse.has(whKey)) {
            byWarehouse.set(whKey, {
              channel: g.channel,
              warehouseId: g.warehouseId,
              zipCode: g.zipCode,
              itemNumbers: [],
            });
          }
          const wg = byWarehouse.get(whKey);
          if (!wg.zipCode && g.zipCode) wg.zipCode = g.zipCode;
          wg.itemNumbers.push(g.itemNumber);
        }

        let usedCount = 0;
        let totalReported = 0;
        let totalErrors = 0;

        for (const wg of byWarehouse.values()) {
          // Conservatively count requested items as used before network call (only refund pre-call APIFY_TOKEN_MISSING)
          let calledProvider = false;
          try {
            calledProvider = true;
            const res = await fetchPricesForGroup({
              ...wg,
              reserveFallbackBudget: (fbCount) => reserveApifyBudget(fbCount, todayIso),
            });
            totalReported += res.reportedUsageUsd;
            totalErrors += res.errorCount;
            stats.warehouseMismatches += res.mismatchCount;
            stats.fallbackItemsBilled += res.fallbackItemsBilled || 0;
            usedCount += wg.itemNumbers.length;

            for (const rec of res.results) {
              const { mismatch: _mismatch, ...cacheRecord } = rec;
              const prev = cacheDocs.get(cacheRecord.cacheKey);

              if (cacheRecord.lastCheckStatus === 'ok' && cacheRecord.currentPrice !== null) {
                await db.collection('priceCache').doc(cacheRecord.cacheKey).set(cacheRecord);
                cacheDocs.set(cacheRecord.cacheKey, cacheRecord);
                stats.keysFetched += 1;

                const prevDay = prev?.lastCheckedAt ? prev.lastCheckedAt.slice(0, 10) : null;
                const priceChanged = !prev || prev.currentPrice !== cacheRecord.currentPrice;
                if (priceChanged || prevDay !== todayIso) {
                  const obsId = `${cacheRecord.cacheKey}__${todayIso}__${Math.round(cacheRecord.currentPrice * 100)}`;
                  await db.collection('priceHistory').doc(obsId).set({
                    id: obsId,
                    cacheKey: cacheRecord.cacheKey,
                    price: cacheRecord.currentPrice,
                    regularPrice: cacheRecord.regularPrice ?? null,
                    promoStart: cacheRecord.promoStart ?? null,
                    promoEnd: cacheRecord.promoEnd ?? null,
                    source: cacheRecord.source,
                    observedAt: cacheRecord.lastCheckedAt,
                  });
                }
              } else if (prev?.lastCheckStatus === 'ok' && prev.currentPrice !== null) {
                // Preserve last known good price on transient error/mismatch; record error metadata separately
                await db.collection('priceCache').doc(cacheRecord.cacheKey).set(
                  {
                    lastErrorAt: cacheRecord.lastCheckedAt,
                    lastErrorStatus: cacheRecord.lastCheckStatus,
                  },
                  { merge: true }
                );
                stats.keysFetched += 1;
              } else {
                await db.collection('priceCache').doc(cacheRecord.cacheKey).set(cacheRecord);
                cacheDocs.set(cacheRecord.cacheKey, cacheRecord);
                stats.keysFetched += 1;
              }
            }
          } catch (err) {
            totalErrors += 1;
            const code = String(err?.message || 'unknown').slice(0, 48);
            // Only refund if failure occurred before initiating an external call
            if (code === 'APIFY_TOKEN_MISSING') {
              calledProvider = false;
            }
            if (calledProvider) {
              usedCount += wg.itemNumbers.length;
            }
            logEvent('ERROR', 'price_check_group_failed', { channel: wg.channel, errorCode: code });
          }
        }

        stats.providerErrors = totalErrors;
        stats.reportedUsageUsd = Math.round(totalReported * 100000) / 100000;
        const unusedItems = Math.max(0, budget.reservedCount - usedCount);
        await recordApifyOutcome(budget.dayId, budget.monthId, {
          reportedUsageUsd: totalReported,
          unusedItems,
          errorCount: totalErrors,
          unitCostUsd: budget.unitCostUsd,
        });
      }
    }

    const userCache = new Map();
    const getUser = async (uid) => {
      if (userCache.has(uid)) return userCache.get(uid);
      const usnap = await db.collection('users').doc(uid).get();
      const data = usnap.exists ? usnap.data() : null;
      userCache.set(uid, data);
      return data;
    };

    if (!dryRun) {
      for (const [key, group] of byCacheKey.entries()) {
        const cache = cacheDocs.get(key);
        if (!cache || cache.lastCheckStatus !== 'ok' || cache.currentPrice === null) continue;

        for (const entry of group.items) {
          // Skip redundant tx write if item already reflects this exact cache snapshot and is not a drop
          if (
            entry.data.lastCheckedAt === cache.lastCheckedAt &&
            entry.data.latestPrice === cache.currentPrice &&
            entry.data.status !== 'drop_found'
          ) {
            continue;
          }

          const outcome = await db.runTransaction(async (tx) => {
            const freshSnap = await tx.get(entry.ref);
            if (!freshSnap.exists) return null;
            const current = freshSnap.data();
            if (current.status === 'claimed' || current.status === 'dismissed' || current.status === 'expired') {
              return null;
            }
            const elig = evaluateEligibility({
              channel: current.channel,
              warehouseId: current.warehouseId,
              purchaseDate: current.purchaseDate,
              qty: current.qty,
              unitPricePaid: current.unitPricePaid,
              instantSavingsPerUnit: current.instantSavingsPerUnit,
              latestSameChannelPrice: cache.currentPrice,
              promoStart: cache.promoStart,
              promoEnd: cache.promoEnd,
              timeZone: current.timeZone,
            });
            const nextStatus = elig.isExpired ? 'expired' : elig.isDropFound ? 'drop_found' : 'tracking';
            const nowIso = new Date().toISOString();
            const patch = {
              latestPrice: cache.currentPrice,
              latestRegularPrice: cache.regularPrice ?? null,
              potentialSavings: elig.potentialSavings,
              promoText: cache.promoText ?? null,
              promoStart: cache.promoStart ?? null,
              promoEnd: cache.promoEnd ?? null,
              claimDeadline: elig.claimDeadline,
              productUrlId: cache.productUrlId ?? current.productUrlId ?? null,
              status: nextStatus,
              lastCheckedAt: cache.lastCheckedAt,
              updatedAt: nowIso,
            };
            tx.update(entry.ref, patch);
            return { item: { ...current, ...patch }, elig };
          });

          if (!outcome) continue;
          stats.itemsUpdated += 1;
          if (outcome.elig.isDropFound) {
            stats.dropsFound += 1;
            const profile = await getUser(outcome.item.ownerId);
            const candidates = decideAlertsForItem({
              item: outcome.item,
              elig: outcome.elig,
              userProfile: profile,
            });

            for (const cand of candidates) {
              const dedupeKey = buildAlertDedupeKey({
                ownerId: outcome.item.ownerId,
                trackedItemId: outcome.item.id,
                type: cand.type,
                triggeredPrice: cand.triggeredPrice,
                deadlineDate: cand.deadlineDate,
              });
              const alertId = buildAlertDocId(dedupeKey);
              const alertRef = db.collection('alerts').doc(alertId);

              const claim = await claimAlertSendSlot({
                itemRef: entry.ref,
                alertRef,
                dedupeKey,
                item: outcome.item,
                cand,
              });
              if (!claim.claimed) continue;

              const sendRes = await sendPriceAlertEmail({
                toEmail: profile.email,
                ownerId: outcome.item.ownerId,
                item: outcome.item,
                alertType: cand.type,
                triggeredPrice: cand.triggeredPrice,
                savingsAmount: cand.savingsAmount,
                deadlineDate: cand.deadlineDate,
                claimInstructions: outcome.elig.claimInstructions,
              });

              await alertRef.set(
                {
                  emailStatus: sendRes.status,
                  permanentFailure: Boolean(sendRes.permanent && sendRes.status === 'failed'),
                  sendingLeaseUntil: null,
                  updatedAt: new Date().toISOString(),
                },
                { merge: true }
              );
              stats.alertsCreated += 1;
              if (sendRes.status === 'sent') stats.alertsSent += 1;
              else if (sendRes.status === 'failed') stats.alertsFailed += 1;
              else stats.alertsSkipped += 1;
            }
          }
        }
      }
    }

    if (!dryRun) {
      // Only mark 'completed' when no kill-switch/cap stopped the run and no provider errored out
      const finalStatus =
        stats.stopReason !== null
          ? 'skipped'
          : stats.providerErrors > 0 && stats.keysFetched === 0
            ? 'partial'
            : 'completed';
      await finishJobLease(todayIso, finalStatus, stats);
    }
    logEvent('INFO', 'daily_price_check_finished', stats);
    return stats;
  } catch (err) {
    if (!dryRun) {
      await finishJobLease(todayIso, 'failed', {
        ...stats,
        errorCode: String(err?.message || 'unknown').slice(0, 64),
      });
    }
    throw err;
  }
}
