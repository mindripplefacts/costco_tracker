import type { Channel, EligibilityResult } from './types.js';
import { normalizeItemNumber, normalizeNumericId } from './pii.js';

const MS_PER_DAY = 86_400_000;
export const DEFAULT_TIME_ZONE = 'America/New_York';

/**
 * Checks whether a string is a valid IANA timezone identifier.
 */
export function isValidTimeZone(tz: string): boolean {
  if (!tz || typeof tz !== 'string' || tz.length > 64) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function safeTimeZone(tz: string | null | undefined): string {
  return tz && isValidTimeZone(tz) ? tz : DEFAULT_TIME_ZONE;
}

/**
 * Validates that a YYYY-MM-DD string is a real Gregorian calendar date.
 */
export function isValidCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Formats a Date (or ISO timestamp string) as YYYY-MM-DD in the given IANA timezone.
 */
export function formatDateInTimeZone(dateInput: Date | string, timeZone = DEFAULT_TIME_ZONE): string {
  const dt = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  if (Number.isNaN(dt.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTimeZone(timeZone),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(dt);
}

export function getTodayIso(timeZone = DEFAULT_TIME_ZONE): string {
  return formatDateInTimeZone(new Date(), timeZone);
}

function parseIsoUtc(dateStr: string): Date {
  const day = dateStr.slice(0, 10);
  if (!isValidCalendarDate(day)) {
    throw new Error(`Invalid calendar date: ${day}`);
  }
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatIsoUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addDaysIso(dateStr: string, days: number): string {
  const dt = parseIsoUtc(dateStr);
  dt.setUTCDate(dt.getUTCDate() + days);
  return formatIsoUtc(dt);
}

export function diffDaysIso(fromDateStr: string, toDateStr: string): number {
  const from = parseIsoUtc(fromDateStr).getTime();
  const to = parseIsoUtc(toDateStr).getTime();
  return Math.round((to - from) / MS_PER_DAY);
}

export function roundMoney(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  const sign = amount < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(amount) + 1e-9) * 100)) / 100;
}

export function computeNetUnitPrice(unitPricePaid: number, instantSavingsPerUnit: number): number {
  if (!Number.isFinite(unitPricePaid) || unitPricePaid <= 0) return 0;
  const savings = Number.isFinite(instantSavingsPerUnit) ? Math.max(0, instantSavingsPerUnit) : 0;
  return roundMoney(Math.max(0, unitPricePaid - savings));
}

/**
 * Channel-separated cache key normalizing leading zeros on both warehouseId and itemNumber
 * so "01206" and "1206" never trigger duplicate paid Apify lookups.
 */
export function buildCacheKey(
  channel: Channel,
  warehouseId: string | null,
  itemNumber: string
): string {
  const sku = normalizeItemNumber(itemNumber);
  if (channel === 'online') {
    return `online__online__${sku}`;
  }
  const wh = warehouseId ? normalizeNumericId(warehouseId) : '';
  if (!wh || !/^\d{1,6}$/.test(wh)) {
    throw new Error('Warehouse ID is required to build a warehouse cache key');
  }
  return `warehouse__${wh}__${sku}`;
}

export function getClaimInstructions(channel: Channel, warehouseId: string | null): string {
  if (channel === 'online') {
    return 'Request an adjustment via Costco.com Orders & Returns (credit typically posts in 5–10 business days). Estimate only — active membership required and Costco determines final eligibility.';
  }
  const wh = warehouseId ? `warehouse #${normalizeNumericId(warehouseId)}` : 'the same Costco warehouse where you purchased it';
  return `Visit the Returns/Membership counter at ${wh} with your receipt (or Costco app digital receipt) before the deadline. Estimate only — active membership required; clearance/manager discretion may apply.`;
}

function normalizePromoDay(promoDate: string | null | undefined, timeZone: string): string | null {
  if (!promoDate) return null;
  const trimmed = promoDate.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return isValidCalendarDate(trimmed) ? trimmed : null;
  }
  const formatted = formatDateInTimeZone(trimmed, timeZone);
  return isValidCalendarDate(formatted) ? formatted : null;
}

export interface EligibilityInput {
  channel: Channel;
  warehouseId: string | null;
  purchaseDate: string;
  qty: number;
  unitPricePaid: number;
  instantSavingsPerUnit: number;
  latestSameChannelPrice: number | null;
  promoStart?: string | null;
  promoEnd?: string | null;
  asOfDate?: string;
  timeZone?: string;
}

/**
 * Evaluates Costco's 30-day price-adjustment policy:
 * - Eligible within 30 days of purchase in the item's local timezone.
 * - For sale-dated promotions, checks promoStart <= today <= promoEnd when provided.
 * - A past promoEnd does NOT expire the item's remaining 30-day window for future drops.
 * - Strictly same-channel comparison (warehouse vs. warehouse, online vs. online).
 */
export function evaluateEligibility(input: EligibilityInput): EligibilityResult {
  const tz = safeTimeZone(input.timeZone);
  const today =
    input.asOfDate && isValidCalendarDate(input.asOfDate.slice(0, 10))
      ? input.asOfDate.slice(0, 10)
      : getTodayIso(tz);

  const eligibleUntil = addDaysIso(input.purchaseDate, 30);
  const windowDaysLeft = diffDaysIso(today, eligibleUntil);
  const isWindowExpired = windowDaysLeft < 0;

  const promoStartDay = normalizePromoDay(input.promoStart, tz);
  const promoEndDay = normalizePromoDay(input.promoEnd, tz);
  const promoNotStarted = promoStartDay !== null && diffDaysIso(today, promoStartDay) > 0;
  const isPromoActive =
    promoEndDay !== null && !promoNotStarted && diffDaysIso(today, promoEndDay) >= 0;

  const claimDeadline = isPromoActive && promoEndDay < eligibleUntil ? promoEndDay : eligibleUntil;
  const daysLeft = diffDaysIso(today, claimDeadline);
  const isExpired = isWindowExpired;

  const safeQty = Number.isFinite(input.qty) && input.qty > 0 ? Math.floor(input.qty) : 0;
  const netUnitPricePaid = computeNetUnitPrice(input.unitPricePaid, input.instantSavingsPerUnit);
  const hasPrice =
    typeof input.latestSameChannelPrice === 'number' &&
    Number.isFinite(input.latestSameChannelPrice) &&
    input.latestSameChannelPrice > 0;

  const unitDrop =
    !isExpired && !promoNotStarted && hasPrice && safeQty > 0
      ? roundMoney(Math.max(0, netUnitPricePaid - (input.latestSameChannelPrice as number)))
      : 0;
  const potentialSavings = !isExpired && unitDrop >= 0.01 ? roundMoney(unitDrop * safeQty) : 0;

  const isDropFound = !isExpired && unitDrop >= 0.01;
  const isUrgent = isDropFound && daysLeft <= 3;

  return {
    eligibleUntil,
    claimDeadline,
    daysLeft,
    isExpired,
    isDropFound,
    isUrgent,
    netUnitPricePaid,
    unitDrop,
    potentialSavings,
    claimInstructions: getClaimInstructions(input.channel, input.warehouseId),
  };
}
