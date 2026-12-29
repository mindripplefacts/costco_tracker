import type { Channel, EligibilityResult } from './types.js';

const MS_PER_DAY = 86_400_000;

function parseIsoUtc(dateStr: string): Date {
  // Accept both YYYY-MM-DD and full ISO timestamps by taking date portion
  const day = dateStr.slice(0, 10);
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
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

export function computeNetUnitPrice(unitPricePaid: number, instantSavingsPerUnit: number): number {
  return roundMoney(Math.max(0, unitPricePaid - Math.max(0, instantSavingsPerUnit)));
}

export function buildCacheKey(
  channel: Channel,
  warehouseId: string | null,
  itemNumber: string
): string {
  const scope = channel === 'online' ? 'online' : warehouseId || 'unknown';
  return `${channel}__${scope}__${itemNumber}`;
}

export function getClaimInstructions(channel: Channel, warehouseId: string | null): string {
  if (channel === 'online') {
    return 'Request adjustment via Costco.com Orders & Returns online form. Credit typically posts in 7-10 business days.';
  }
  const wh = warehouseId ? `warehouse #${warehouseId}` : 'the same Costco warehouse where you purchased it';
  return `Visit the Returns/Membership counter at ${wh} with your receipt (or Costco app digital receipt) before the deadline.`;
}

export interface EligibilityInput {
  channel: Channel;
  warehouseId: string | null;
  purchaseDate: string;
  qty: number;
  unitPricePaid: number;
  instantSavingsPerUnit: number;
  latestSameChannelPrice: number | null;
  promoEnd?: string | null;
  asOfDate?: string; // YYYY-MM-DD (defaults to today UTC)
}

/**
 * Evaluates Costco's 30-day price-adjustment policy:
 * - Eligible within 30 days of purchase.
 * - For sale-dated promotions, claim must occur during the promo dates AND within 30 days.
 * - Strictly same-channel comparison (warehouse vs. warehouse, online vs. online).
 */
export function evaluateEligibility(input: EligibilityInput): EligibilityResult {
  const today = input.asOfDate ? input.asOfDate.slice(0, 10) : formatIsoUtc(new Date());
  const eligibleUntil = addDaysIso(input.purchaseDate, 30);

  let claimDeadline = eligibleUntil;
  if (input.promoEnd) {
    const promoDay = input.promoEnd.slice(0, 10);
    if (promoDay < claimDeadline) {
      claimDeadline = promoDay;
    }
  }

  const daysLeft = diffDaysIso(today, claimDeadline);
  const windowDaysLeft = diffDaysIso(today, eligibleUntil);
  const isExpired = windowDaysLeft < 0 || daysLeft < 0;

  const netUnitPricePaid = computeNetUnitPrice(input.unitPricePaid, input.instantSavingsPerUnit);
  const hasPrice = typeof input.latestSameChannelPrice === 'number' && input.latestSameChannelPrice > 0;
  const unitDrop = hasPrice
    ? roundMoney(Math.max(0, netUnitPricePaid - (input.latestSameChannelPrice as number)))
    : 0;
  const potentialSavings = roundMoney(unitDrop * Math.max(1, input.qty));

  const isDropFound = !isExpired && unitDrop >= 0.01;
  const isUrgent = !isExpired && daysLeft <= 3;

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
