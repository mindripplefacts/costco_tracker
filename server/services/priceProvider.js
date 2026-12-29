import {
  buildCacheKey,
  normalizeItemNumber,
  normalizeNumericId,
  roundMoney,
} from '../../packages/core/dist/index.js';
import { logEvent } from '../logger.js';

const APIFY_BASE_URL = 'https://api.apify.com/v2';
const DEFAULT_ZIP = '27523';
const MAX_BATCH_ITEMS = 25;

function positiveMoney(value) {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value.replace(/[$,\s]/g, ''))
        : NaN;
  return Number.isFinite(n) && n > 0 ? roundMoney(n) : null;
}

function cleanStr(value, maxLen = 160) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function firstNonEmptyId(...candidates) {
  for (const c of candidates) {
    if (c === null || c === undefined) continue;
    const s = String(c).trim();
    if (s) return s.slice(0, 32);
  }
  return null;
}

function parseBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const low = value.trim().toLowerCase();
    if (low === 'in stock' || low === 'available' || low === 'true' || low === 'yes') return true;
    if (low === 'out of stock' || low === 'unavailable' || low === 'false' || low === 'no') return false;
  }
  return null;
}

function buildErrorRecord(channel, warehouseId, sku, source, status = 'error', fetchedWarehouseId = null) {
  const reqWh = channel === 'warehouse' ? normalizeNumericId(String(warehouseId)) : null;
  const normSku = normalizeItemNumber(sku);
  return {
    cacheKey: buildCacheKey(channel, reqWh, normSku),
    channel,
    warehouseId: reqWh,
    fetchedWarehouseId,
    itemNumber: normSku,
    productUrlId: null,
    title: null,
    currency: 'USD',
    currentPrice: null,
    regularPrice: null,
    promoText: null,
    promoStart: null,
    promoEnd: null,
    inStock: null,
    source,
    lastCheckStatus: status,
    lastCheckedAt: new Date().toISOString(),
    mismatch: false,
  };
}

/**
 * Normalizes a single vant47~costco-scraper row strictly for the requested channel & warehouse.
 * Requires a verified matching warehouseId for in-warehouse prices (never silently assumes a match).
 */
export function normalizeVant47Record(rec, { channel, warehouseId, requestedSku }) {
  const sku = normalizeItemNumber(String(requestedSku));
  const cacheKey = buildCacheKey(channel, warehouseId, sku);
  const nowIso = new Date().toISOString();
  const rawFetchedWh = firstNonEmptyId(rec?.priceWarehouseNumber, rec?.storeId);
  const fetchedWarehouseId = rawFetchedWh ? normalizeNumericId(rawFetchedWh) : null;
  const productUrlId = firstNonEmptyId(rec?.sku, rec?.productId);
  const title = cleanStr(rec?.title, 140);

  if (channel === 'warehouse') {
    const reqWh = normalizeNumericId(String(warehouseId));
    if (!fetchedWarehouseId || fetchedWarehouseId !== reqWh) {
      return {
        ...buildErrorRecord(channel, reqWh, sku, 'apify_vant47', 'error', fetchedWarehouseId),
        productUrlId,
        title,
        mismatch: true,
      };
    }
    const currentPrice = positiveMoney(rec?.warehousePrice);
    const regularPrice = positiveMoney(rec?.regularPrice);
    return {
      cacheKey,
      channel,
      warehouseId: reqWh,
      fetchedWarehouseId,
      itemNumber: sku,
      productUrlId,
      title,
      currency: 'USD',
      currentPrice,
      regularPrice,
      promoText: cleanStr(rec?.promoText, 180),
      promoStart: cleanStr(rec?.promoStart, 40),
      promoEnd: cleanStr(rec?.promoEnd, 40),
      inStock: parseBool(rec?.warehouseStockStatus),
      source: 'apify_vant47',
      lastCheckStatus: currentPrice !== null ? 'ok' : 'not_found',
      lastCheckedAt: nowIso,
      mismatch: false,
    };
  }

  // Online channel: strictly use onlinePrice (never fall back to warehousePrice)
  const currentPrice = positiveMoney(rec?.onlinePrice);
  const regularPrice = positiveMoney(rec?.regularPrice);
  return {
    cacheKey,
    channel: 'online',
    warehouseId: null,
    fetchedWarehouseId: null,
    itemNumber: sku,
    productUrlId,
    title,
    currency: 'USD',
    currentPrice,
    regularPrice,
    promoText: cleanStr(rec?.promoText, 180),
    promoStart: cleanStr(rec?.promoStart, 40),
    promoEnd: cleanStr(rec?.promoEnd, 40),
    inStock: parseBool(rec?.onlineStockStatus ?? rec?.inStock),
    source: 'apify_vant47',
    lastCheckStatus: currentPrice !== null ? 'ok' : 'not_found',
    lastCheckedAt: nowIso,
    mismatch: false,
  };
}

/**
 * Normalizes a sunny_eternity~costco-scraper row strictly requiring a matching warehouseId
 * so wrong-store or national prices are never stored under a specific warehouse cacheKey.
 */
export function normalizeSunnyEternityRecord(rec, { channel, warehouseId, requestedSku }) {
  const sku = normalizeItemNumber(String(requestedSku));
  const reqWh = channel === 'warehouse' ? normalizeNumericId(String(warehouseId)) : null;
  const cacheKey = buildCacheKey(channel, reqWh, sku);
  const nowIso = new Date().toISOString();

  if (channel === 'warehouse') {
    const rawFetchedWh = firstNonEmptyId(rec?.warehouseId, rec?.storeId, rec?.priceWarehouseNumber, rec?.warehouse_id);
    const fetchedWarehouseId = rawFetchedWh ? normalizeNumericId(rawFetchedWh) : null;
    if (!fetchedWarehouseId || fetchedWarehouseId !== reqWh) {
      return {
        ...buildErrorRecord(channel, reqWh, sku, 'apify_sunny_eternity', 'error', fetchedWarehouseId),
        productUrlId: firstNonEmptyId(rec?.sku, rec?.id),
        title: cleanStr(rec?.name ?? rec?.title, 140),
        mismatch: true,
      };
    }
    const currentPrice = positiveMoney(rec?.price);
    const regularPrice = positiveMoney(rec?.was_price ?? rec?.regularPrice);
    return {
      cacheKey,
      channel,
      warehouseId: reqWh,
      fetchedWarehouseId,
      itemNumber: sku,
      productUrlId: firstNonEmptyId(rec?.sku, rec?.id),
      title: cleanStr(rec?.name ?? rec?.title, 140),
      currency: 'USD',
      currentPrice,
      regularPrice,
      promoText: cleanStr(rec?.promo_text ?? rec?.promoText, 180),
      promoStart: cleanStr(rec?.promo_start ?? rec?.promoStart ?? rec?.sale_start, 40),
      promoEnd: cleanStr(rec?.promo_end ?? rec?.promoEnd ?? rec?.sale_end, 40),
      inStock: parseBool(rec?.in_stock ?? rec?.inStock),
      source: 'apify_sunny_eternity',
      lastCheckStatus: currentPrice !== null ? 'ok' : 'not_found',
      lastCheckedAt: nowIso,
      mismatch: false,
    };
  }

  return buildErrorRecord(channel, null, sku, 'apify_sunny_eternity', 'not_found');
}

function indexDatasetBySku(dataset, requestedSkus, idKeys) {
  const wanted = new Set(requestedSkus.map((s) => normalizeItemNumber(s)));
  const map = new Map();
  for (const row of dataset) {
    if (!row || typeof row !== 'object') continue;
    for (const key of idKeys) {
      const val = row[key];
      if (val === null || val === undefined) continue;
      const norm = normalizeItemNumber(String(val).replace(/\D/g, ''));
      if (norm && wanted.has(norm) && !map.has(norm)) {
        map.set(norm, row);
      }
    }
  }
  return map;
}

async function abortApifyRunBestEffort(runId, token, fetchImpl) {
  if (!runId) return;
  try {
    await fetchImpl(`${APIFY_BASE_URL}/actor-runs/${encodeURIComponent(runId)}/abort`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // Best-effort abort only
  }
}

async function runApifyActor({ actorId, runInput, token, fetchImpl = fetch, overallTimeoutMs = 65_000 }) {
  const overallDeadline = Date.now() + overallTimeoutMs;
  const remainingMs = () => Math.max(2_000, overallDeadline - Date.now());
  const waitSec = Math.max(10, Math.min(45, Math.floor((overallTimeoutMs - 15_000) / 1000)));

  const startUrl = `${APIFY_BASE_URL}/acts/${encodeURIComponent(actorId)}/runs?waitForFinish=${waitSec}`;
  const resp = await fetchImpl(startUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(runInput),
    signal: AbortSignal.timeout(remainingMs()),
  });
  if (!resp.ok) {
    throw new Error(`APIFY_HTTP_${resp.status}`);
  }
  const startBody = await resp.json();
  let runData = startBody?.data || {};
  const runId = runData.id;
  let status = runData.status;

  while ((status === 'READY' || status === 'RUNNING') && runId) {
    if (Date.now() + 2_500 >= overallDeadline) {
      await abortApifyRunBestEffort(runId, token, fetchImpl);
      throw new Error('APIFY_RUN_TIMEOUT');
    }
    await new Promise((r) => setTimeout(r, 2_500));
    const poll = await fetchImpl(`${APIFY_BASE_URL}/actor-runs/${encodeURIComponent(runId)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(remainingMs()),
    });
    if (!poll.ok) {
      await abortApifyRunBestEffort(runId, token, fetchImpl);
      throw new Error(`APIFY_POLL_HTTP_${poll.status}`);
    }
    const pollBody = await poll.json();
    runData = pollBody?.data || {};
    status = runData.status;
  }

  if (status !== 'SUCCEEDED' || !runData.defaultDatasetId) {
    throw new Error(`APIFY_RUN_${status || 'UNKNOWN'}`);
  }

  const dsResp = await fetchImpl(
    `${APIFY_BASE_URL}/datasets/${encodeURIComponent(runData.defaultDatasetId)}/items?clean=true&format=json`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(remainingMs()),
    }
  );
  if (!dsResp.ok) {
    throw new Error(`APIFY_DATASET_HTTP_${dsResp.status}`);
  }
  const dataset = await dsResp.json();
  const usageTotalUsd = typeof runData.usageTotalUsd === 'number' ? runData.usageTotalUsd : 0;
  return { dataset: Array.isArray(dataset) ? dataset : [], usageTotalUsd };
}

/**
 * Fetches prices for a single (channel, warehouseId) batch using vant47 primary
 * and optional budgeted sunny_eternity fallback on error or zero verified matches.
 */
export async function fetchPricesForGroup({
  channel,
  warehouseId = null,
  zipCode = null,
  itemNumbers,
  token = process.env.APIFY_API_TOKEN,
  fallbackEnabled = process.env.APIFY_FALLBACK_ENABLED !== 'false',
  reserveFallbackBudget = null,
  fetchImpl = fetch,
}) {
  if (!token) {
    throw new Error('APIFY_TOKEN_MISSING');
  }
  const uniqueSkus = [...new Set(itemNumbers.map((s) => normalizeItemNumber(String(s))).filter(Boolean))];
  const reqWh = channel === 'warehouse' ? normalizeNumericId(String(warehouseId || '')) : null;
  const effectiveZip = /^\d{5}$/.test(String(zipCode || '')) ? String(zipCode) : DEFAULT_ZIP;
  const results = [];
  let reportedUsageUsd = 0;
  let errorCount = 0;
  let mismatchCount = 0;
  let fallbackItemsBilled = 0;

  for (let i = 0; i < uniqueSkus.length; i += MAX_BATCH_ITEMS) {
    const chunk = uniqueSkus.slice(i, i + MAX_BATCH_ITEMS);
    let primaryOk = false;
    let primaryMatched = 0;
    const chunkResults = [];

    try {
      const runInput = {
        productIds: chunk,
        ...(reqWh ? { storeIds: [reqWh] } : {}),
        locations: [effectiveZip],
        maxItems: chunk.length,
        includeDetails: false,
      };
      const { dataset, usageTotalUsd } = await runApifyActor({
        actorId: 'vant47~costco-scraper',
        runInput,
        token,
        fetchImpl,
      });
      reportedUsageUsd += usageTotalUsd;
      const bySku = indexDatasetBySku(dataset, chunk, ['itemNumber', 'sku', 'productId', 'parentProductId']);
      for (const sku of chunk) {
        const rec = bySku.get(sku);
        if (!rec) {
          chunkResults.push(buildErrorRecord(channel, reqWh, sku, 'apify_vant47', 'not_found'));
          continue;
        }
        const normalized = normalizeVant47Record(rec, { channel, warehouseId: reqWh, requestedSku: sku });
        if (normalized.mismatch) mismatchCount += 1;
        if (normalized.lastCheckStatus === 'ok') primaryMatched += 1;
        chunkResults.push(normalized);
      }
      primaryOk = true;
    } catch (err) {
      errorCount += 1;
      logEvent('WARNING', 'price_provider_primary_failed', {
        provider: 'apify_vant47',
        channel,
        errorCode: String(err?.message || 'unknown').slice(0, 48),
      });
    }

    if (primaryOk && (primaryMatched > 0 || !fallbackEnabled)) {
      results.push(...chunkResults);
      continue;
    }

    if (!fallbackEnabled || channel !== 'warehouse') {
      results.push(
        ...(chunkResults.length
          ? chunkResults
          : chunk.map((s) => buildErrorRecord(channel, reqWh, s, 'apify_vant47', 'error')))
      );
      continue;
    }

    // Reserve explicit additional budget before running fallback actor (prevents 2x unbudgeted spend)
    if (typeof reserveFallbackBudget === 'function') {
      const fbBudget = await reserveFallbackBudget(chunk.length);
      if (!fbBudget?.allowed) {
        logEvent('WARNING', 'price_provider_fallback_blocked_budget', { reason: fbBudget?.reason || 'CAP' });
        results.push(
          ...(chunkResults.length
            ? chunkResults
            : chunk.map((s) => buildErrorRecord(channel, reqWh, s, 'apify_vant47', 'error')))
        );
        continue;
      }
      fallbackItemsBilled += fbBudget.reservedCount || chunk.length;
    }

    try {
      const fbInput = {
        site: 'USBC',
        postal_code: effectiveZip,
        warehouseId: reqWh,
        search_terms: chunk,
      };
      const { dataset, usageTotalUsd } = await runApifyActor({
        actorId: 'sunny_eternity~costco-scraper',
        runInput: fbInput,
        token,
        fetchImpl,
      });
      reportedUsageUsd += usageTotalUsd;
      const bySku = indexDatasetBySku(dataset, chunk, ['item_number', 'itemNumber', 'sku', 'id']);
      for (const sku of chunk) {
        const rec = bySku.get(sku);
        if (!rec) {
          results.push(buildErrorRecord(channel, reqWh, sku, 'apify_sunny_eternity', 'not_found'));
          continue;
        }
        const normalized = normalizeSunnyEternityRecord(rec, { channel, warehouseId: reqWh, requestedSku: sku });
        if (normalized.mismatch) mismatchCount += 1;
        results.push(normalized);
      }
    } catch (fbErr) {
      errorCount += 1;
      logEvent('ERROR', 'price_provider_fallback_failed', {
        provider: 'apify_sunny_eternity',
        channel,
        errorCode: String(fbErr?.message || 'unknown').slice(0, 48),
      });
      for (const sku of chunk) {
        results.push(buildErrorRecord(channel, reqWh, sku, 'apify_sunny_eternity', 'error'));
      }
    }
  }

  return { results, reportedUsageUsd, errorCount, mismatchCount, fallbackItemsBilled };
}
