import type {
  Channel,
  InputMode,
  ParsedReceiptDraft,
  ReceiptLineDraft,
  ReceiptRecord,
  TrackedItemRecord,
} from '@core/types';
import { getIdTokenOrThrow } from './firebase';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');

export interface HealthResponse {
  ok: boolean;
  version: string;
  extractor: string;
  imageExtractorReady: boolean;
  processorName?: string;
  trainingNotice?: string;
}

export interface UserProfile {
  uid: string;
  email: string | null;
  defaultWarehouseId: string | null;
  defaultZip: string | null;
  emailAlertsEnabled: boolean;
  cohortStatus: string;
  createdAt: string;
  updatedAt: string;
}

async function apiFetch<T>(path: string, init: RequestInit = {}, authRequired = true): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (authRequired) {
    const token = await getIdTokenOrThrow();
    headers.set('Authorization', `Bearer ${token}`);
  }
  const resp = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
    signal: init.signal || AbortSignal.timeout(30_000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data.error || `Request failed (${resp.status})`) as Error & { status?: number };
    err.status = resp.status;
    throw err;
  }
  return data as T;
}

export function fetchHealth(): Promise<HealthResponse> {
  return apiFetch<HealthResponse>('/api/v1/health', {}, false);
}

export function fetchProfile(): Promise<UserProfile> {
  return apiFetch<UserProfile>('/api/v1/me');
}

export function updateProfile(
  patch: Partial<Pick<UserProfile, 'defaultWarehouseId' | 'defaultZip' | 'emailAlertsEnabled'>>
): Promise<UserProfile> {
  return apiFetch<UserProfile>('/api/v1/me', { method: 'PATCH', body: JSON.stringify(patch) });
}

export function exportMyData(): Promise<Record<string, unknown>> {
  return apiFetch<Record<string, unknown>>('/api/v1/me/export');
}

export function deleteMyAccount(): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>('/api/v1/me', { method: 'DELETE' });
}

export interface ParseReceiptInput {
  imageDataUrl?: string;
  pastedText?: string;
  hintChannel?: Channel;
  hintWarehouseId?: string;
  hintPurchaseDate?: string;
}

export function parseReceipt(input: ParseReceiptInput): Promise<{ draft: ParsedReceiptDraft; imageStored: boolean }> {
  return apiFetch('/api/v1/receipts/parse', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export interface SaveReceiptInput {
  channel: Channel;
  warehouseId: string | null;
  zipCode: string | null;
  purchaseDate: string;
  inputMode: InputMode;
  subtotal: number | null;
  tax: number | null;
  idempotencyKey?: string;
  items: ReceiptLineDraft[];
}

export function saveReceipt(
  input: SaveReceiptInput
): Promise<{ receipt: ReceiptRecord; items: TrackedItemRecord[]; deduplicated?: boolean }> {
  return apiFetch('/api/v1/receipts', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function listTrackedItems(): Promise<{ items: TrackedItemRecord[] }> {
  return apiFetch('/api/v1/tracked-items');
}

export function updateTrackedItem(
  id: string,
  patch: Partial<Pick<TrackedItemRecord, 'name' | 'qty' | 'unitPricePaid' | 'instantSavingsPerUnit' | 'taxable' | 'status'>>
): Promise<{ item: TrackedItemRecord }> {
  return apiFetch(`/api/v1/tracked-items/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteTrackedItem(id: string): Promise<{ ok: boolean }> {
  return apiFetch(`/api/v1/tracked-items/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}
