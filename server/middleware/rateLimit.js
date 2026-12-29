import { getTodayIso } from '../../packages/core/dist/index.js';

export function parsePositiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export const MAX_SCANS_PER_DAY = parsePositiveInt(process.env.MAX_SCANS_PER_DAY, 10);
export const MAX_PASTE_PER_DAY = parsePositiveInt(process.env.MAX_PASTE_PER_DAY, 30);
export const GLOBAL_MAX_SCANS_PER_DAY = parsePositiveInt(process.env.GLOBAL_MAX_SCANS_PER_DAY, 200);

// In-memory limiter for --max=1 Starter Tier beta (persistent Firestore rateLimits/ planned in Step 2)
const parseRateCounts = new Map();

function pruneOldRateKeys(today) {
  if (parseRateCounts.size < 500) return;
  for (const key of parseRateCounts.keys()) {
    if (!key.endsWith(`__${today}`)) {
      parseRateCounts.delete(key);
    }
  }
}

export function reserveQuota(bucket, maxAllowed) {
  const today = getTodayIso();
  pruneOldRateKeys(today);
  const key = `${bucket}__${today}`;
  const current = parseRateCounts.get(key) || 0;
  if (current >= maxAllowed) return null;
  parseRateCounts.set(key, current + 1);
  return key;
}

export function refundQuota(key) {
  if (!key) return;
  const current = parseRateCounts.get(key) || 0;
  if (current <= 1) parseRateCounts.delete(key);
  else parseRateCounts.set(key, current - 1);
}
