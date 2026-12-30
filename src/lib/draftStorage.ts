import type { InputMode, ParsedReceiptDraft } from '@core/types';
import { sanitizeParsedDraft } from '@core/schemas';
import { getTodayIso } from '@core/eligibility';

const DRAFT_STORAGE_KEY = 'costco_tracker_pending_draft_v1';
const DRAFT_TTL_MS = 60 * 60 * 1000; // 60 minutes

export interface StoredDraftEnvelope {
  draft: ParsedReceiptDraft;
  inputMode: InputMode;
  idempotencyKey: string;
  savedAt: number;
}

/**
 * Persists ONLY sanitized draft items across Google Sign-In / Email Link redirect.
 * NEVER stores raw receipt images, OCR text, or pastedText.
 */
export function savePendingDraft(draft: ParsedReceiptDraft, inputMode: InputMode, idempotencyKey: string): void {
  try {
    const clean = sanitizeParsedDraft(draft, draft.extractor, getTodayIso());
    const envelope: StoredDraftEnvelope = {
      draft: clean,
      inputMode,
      idempotencyKey,
      savedAt: Date.now(),
    };
    window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(envelope));
  } catch {
    // Quota/private-mode safe no-op
  }
}

export function loadPendingDraft(): StoredDraftEnvelope | null {
  try {
    const raw = window.localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDraftEnvelope>;
    if (!parsed || typeof parsed.savedAt !== 'number' || !parsed.draft || !parsed.idempotencyKey) {
      clearPendingDraft();
      return null;
    }
    if (Date.now() - parsed.savedAt > DRAFT_TTL_MS) {
      clearPendingDraft();
      return null;
    }
    const mode: InputMode =
      parsed.inputMode === 'camera' || parsed.inputMode === 'paste' || parsed.inputMode === 'manual'
        ? parsed.inputMode
        : 'paste';
    const extractor =
      parsed.draft.extractor === 'gemini' ||
      parsed.draft.extractor === 'openrouter' ||
      parsed.draft.extractor === 'manual' ||
      parsed.draft.extractor === 'paste'
        ? parsed.draft.extractor
        : 'paste';
    return {
      draft: sanitizeParsedDraft(parsed.draft, extractor, getTodayIso()),
      inputMode: mode,
      idempotencyKey: String(parsed.idempotencyKey).slice(0, 80),
      savedAt: parsed.savedAt,
    };
  } catch {
    clearPendingDraft();
    return null;
  }
}

export function clearPendingDraft(): void {
  try {
    window.localStorage.removeItem(DRAFT_STORAGE_KEY);
  } catch {
    // Safe no-op
  }
}
