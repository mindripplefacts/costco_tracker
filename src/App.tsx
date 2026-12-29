import React, { useEffect, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  ClipboardPaste,
  Download,
  ExternalLink,
  LogIn,
  PlusCircle,
  ReceiptText,
  Settings,
  Shield,
  Trash2,
  X,
} from 'lucide-react';
import type { Channel, InputMode, ParsedReceiptDraft, TrackedItemRecord } from '@core/types';
import { getTodayIso } from '@core/eligibility';
import {
  auth,
  isEmbeddedPreview,
  normalizeLocalhostUrl,
  onAuthStateChanged,
  signInWithGoogle,
  signOutUser,
  type User,
} from './lib/firebase';
import {
  deleteMyAccount,
  deleteTrackedItem,
  exportMyData,
  fetchHealth,
  fetchProfile,
  listTrackedItems,
  parseReceipt,
  saveReceipt,
  updateProfile,
  type HealthResponse,
  type UserProfile,
} from './lib/api';
import { ReceiptCropper } from './components/ReceiptCropper';
import { ReviewItems } from './components/ReviewItems';

type View = 'add' | 'tracked' | 'settings';
type AddStep = 'choose' | 'crop' | 'review';
type LegalDoc = 'privacy' | 'terms' | null;

const SAMPLE_PASTE = `WHSE 1206
12/28/2026
6262016  KS BATH TISSUE 30CT        20.99 A
512599   KS PAPER TOWELS 12CT       20.79 A
1922924  BRITA PITCHER + 2 FILTERS  29.99 A
0000371234 /1922924                  8.00-`;

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `${Date.now()}${Math.random().toString(36).slice(2, 12)}`;
}

export const App: React.FC = () => {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [showBrowserSignInLink, setShowBrowserSignInLink] = useState(false);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [view, setView] = useState<View>('add');
  const [inputMode, setInputMode] = useState<InputMode>('paste');
  const [addStep, setAddStep] = useState<AddStep>('choose');
  const [legalDoc, setLegalDoc] = useState<LegalDoc>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [pastedText, setPastedText] = useState('');
  const [hintChannel, setHintChannel] = useState<Channel>('warehouse');
  const [channelEdited, setChannelEdited] = useState(false);
  const [hintWarehouseId, setHintWarehouseId] = useState('');
  const [hintPurchaseDate, setHintPurchaseDate] = useState(() => getTodayIso());
  const [dateEdited, setDateEdited] = useState(false);

  const [draft, setDraft] = useState<ParsedReceiptDraft | null>(null);
  const [draftKey, setDraftKey] = useState(0);
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [tracked, setTracked] = useState<TrackedItemRecord[]>([]);
  const [trackedError, setTrackedError] = useState<string | null>(null);
  const [loadingTracked, setLoadingTracked] = useState(false);
  const [settingsWarehouse, setSettingsWarehouse] = useState('');
  const [settingsZip, setSettingsZip] = useState('');

  const openLegalDoc = (doc: LegalDoc) => {
    setLegalDoc(doc);
    const targetPath = doc === 'privacy' ? '/privacy' : doc === 'terms' ? '/terms' : '/';
    if (window.location.pathname !== targetPath) {
      window.history.pushState(null, '', targetPath);
    }
  };

  useEffect(() => {
    const syncFromPath = () => {
      const p = window.location.pathname;
      if (p === '/privacy') setLegalDoc('privacy');
      else if (p === '/terms') setLegalDoc('terms');
      else setLegalDoc(null);
    };
    syncFromPath();
    window.addEventListener('popstate', syncFromPath);
    return () => window.removeEventListener('popstate', syncFromPath);
  }, []);

  useEffect(() => {
    if (!legalDoc) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') openLegalDoc(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [legalDoc]);

  useEffect(() => {
    fetchHealth()
      .then(setHealth)
      .catch(() => null);

    const unsub = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
      if (nextUser) {
        loadTracked();
        fetchProfile()
          .then((p) => {
            setProfile(p);
            setSettingsWarehouse(p.defaultWarehouseId || '');
            setSettingsZip(p.defaultZip || '');
            if (p.defaultWarehouseId) {
              setHintWarehouseId((prev) => prev || p.defaultWarehouseId || '');
            }
          })
          .catch(() => null);
      } else {
        setTracked([]);
        setProfile(null);
        setTrackedError(null);
      }
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [view, addStep]);

  const loadTracked = async () => {
    if (!auth.currentUser) return;
    setLoadingTracked(true);
    setTrackedError(null);
    try {
      const res = await listTrackedItems();
      if (auth.currentUser) setTracked(res.items);
    } catch (err) {
      if (auth.currentUser) {
        setTrackedError(err instanceof Error ? err.message : 'Could not load your tracked items.');
      }
    } finally {
      setLoadingTracked(false);
    }
  };

  const ensureSignedIn = async (): Promise<User | null> => {
    if (auth.currentUser) return auth.currentUser;
    setAuthNotice(null);
    setShowBrowserSignInLink(false);
    if (isEmbeddedPreview()) {
      setShowBrowserSignInLink(true);
      setAuthNotice('Sign-in popup is blocked inside embedded previews. Open in a browser tab to sign in.');
      return null;
    }
    try {
      return await signInWithGoogle();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes('popup-blocked') ||
        msg.includes('popup-closed-by-user') ||
        msg.includes('cancelled-popup-request') ||
        msg.includes('unauthorized-domain')
      ) {
        setShowBrowserSignInLink(true);
      }
      setAuthNotice('Google Sign-In could not complete here. Open the app in a normal browser tab to continue.');
      return null;
    }
  };

  const handleFileChosen = (e: React.ChangeEvent<HTMLInputElement>) => {
    setErrorMsg(null);
    const f = e.target.files?.[0];
    // Always reset input so the same file can be re-selected after cancel
    e.target.value = '';
    if (!f) return;
    if (f.size > 20 * 1024 * 1024) {
      setErrorMsg('Photo is larger than 20 MB. Try taking a standard-resolution photo.');
      return;
    }
    setSelectedFile(f);
    setInputMode('camera');
    setAddStep('crop');
  };

  const openDraftReview = (nextDraft: ParsedReceiptDraft) => {
    setDraft(nextDraft);
    setDraftKey((k) => k + 1);
    setIdempotencyKey(generateIdempotencyKey());
    setAddStep('review');
  };

  const handleParseCroppedImage = async (redactedJpegDataUrl: string) => {
    setErrorMsg(null);
    setStatusMsg(null);
    const activeUser = await ensureSignedIn();
    if (!activeUser) return;

    setBusy(true);
    try {
      const res = await parseReceipt({
        imageDataUrl: redactedJpegDataUrl,
        hintChannel: channelEdited ? hintChannel : undefined,
        hintWarehouseId: /^\d{1,6}$/.test(hintWarehouseId) ? hintWarehouseId : undefined,
        hintPurchaseDate: dateEdited ? hintPurchaseDate : undefined,
      });
      // Release unredacted local File immediately after parsing completes
      setSelectedFile(null);
      openDraftReview(res.draft);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not parse receipt image.');
    } finally {
      setBusy(false);
    }
  };

  const handleParsePasted = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    if (!pastedText.trim()) {
      setErrorMsg('Paste your receipt lines first (or tap "Try sample receipt").');
      return;
    }
    const activeUser = await ensureSignedIn();
    if (!activeUser) return;

    setBusy(true);
    try {
      const res = await parseReceipt({
        pastedText,
        hintChannel: channelEdited ? hintChannel : undefined,
        hintWarehouseId: /^\d{1,6}$/.test(hintWarehouseId) ? hintWarehouseId : undefined,
        hintPurchaseDate: dateEdited ? hintPurchaseDate : undefined,
      });
      setInputMode('paste');
      openDraftReview(res.draft);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not parse pasted text.');
    } finally {
      setBusy(false);
    }
  };

  const handleStartManual = () => {
    setErrorMsg(null);
    setStatusMsg(null);
    setInputMode('manual');
    openDraftReview({
      channel: hintChannel,
      warehouseId: hintChannel === 'online' ? null : hintWarehouseId || null,
      zipCode: null,
      purchaseDate: hintPurchaseDate,
      subtotal: null,
      tax: null,
      items: [
        {
          itemNumber: '',
          name: '',
          qty: 1,
          unitPricePaid: 0,
          instantSavingsPerUnit: 0,
          taxable: false,
        },
      ],
      warnings: [],
      extractor: 'manual',
      scrubbedFields: 0,
    });
  };

  const handleSaveReceipt = async (payload: {
    channel: Channel;
    warehouseId: string | null;
    zipCode: string | null;
    purchaseDate: string;
    subtotal: number | null;
    tax: number | null;
    items: ParsedReceiptDraft['items'];
  }) => {
    setErrorMsg(null);
    const activeUser = await ensureSignedIn();
    if (!activeUser) return;

    setBusy(true);
    try {
      const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York';
      const res = await saveReceipt({
        ...payload,
        timeZone: profile?.timeZone || browserTz,
        inputMode,
        idempotencyKey,
      });
      setStatusMsg(
        `Saved ${res.items.length} item${res.items.length === 1 ? '' : 's'} — 30-day window ends ${res.items[0]?.eligibleUntil}.`
      );
      setDraft(null);
      setSelectedFile(null);
      setPastedText('');
      setAddStep('choose');
      await loadTracked();
      setView('tracked');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not save receipt.');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteItem = async (item: TrackedItemRecord) => {
    if (deletingId) return;
    if (!window.confirm(`Remove "${item.name}" from tracking?`)) return;
    setDeletingId(item.id);
    setErrorMsg(null);
    try {
      await deleteTrackedItem(item.id);
      setTracked((prev) => prev.filter((it) => it.id !== item.id));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to remove item.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleToggleEmailAlerts = async (enabled: boolean) => {
    setErrorMsg(null);
    try {
      const next = await updateProfile({ emailAlertsEnabled: enabled });
      setProfile(next);
      setStatusMsg(enabled ? 'Email drop alerts enabled.' : 'Email drop alerts paused.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not update alert preference.');
    }
  };

  const handleSaveDefaults = async () => {
    setErrorMsg(null);
    const wh = settingsWarehouse.replace(/\D/g, '').slice(0, 6);
    const zip = settingsZip.replace(/\D/g, '').slice(0, 5);
    if (wh && !/^\d{1,6}$/.test(wh)) {
      setErrorMsg('Default warehouse # must be 1–6 digits.');
      return;
    }
    if (zip && !/^\d{5}$/.test(zip)) {
      setErrorMsg('Default ZIP code must be 5 digits.');
      return;
    }
    try {
      const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York';
      const next = await updateProfile({
        defaultWarehouseId: wh || null,
        defaultZip: zip || null,
        timeZone: browserTz,
      });
      setProfile(next);
      if (next.defaultWarehouseId) setHintWarehouseId(next.defaultWarehouseId);
      setStatusMsg('Saved default warehouse preferences.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not save defaults.');
    }
  };

  const handleExportData = async () => {
    setErrorMsg(null);
    try {
      const data = await exportMyData();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'receipt-price-tracker-export.json';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to export data.');
    }
  };

  const handleDeleteAccount = async () => {
    if (!window.confirm('Permanently delete your account, all receipts, tracked items, and alerts? This cannot be undone.')) {
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      await deleteMyAccount();
      await signOutUser();
      setStatusMsg('Your account and all saved data have been permanently deleted.');
      setView('add');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not delete account.');
    } finally {
      setBusy(false);
    }
  };

  const switchView = (next: View) => {
    if (
      view === 'add' &&
      next !== 'add' &&
      addStep === 'review' &&
      draft &&
      !window.confirm('Leave receipt confirmation? Unsaved edits will be discarded.')
    ) {
      return;
    }
    setView(next);
    setErrorMsg(null);
    setStatusMsg(null);
    if (next === 'tracked' && user) loadTracked();
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      <header className="sticky top-0 z-20 bg-slate-900 text-white pt-safe shadow-sm">
        <div className="max-w-3xl mx-auto px-4 py-2.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <img src="/icon.svg" alt="" className="w-8 h-8 rounded-lg shrink-0" />
            <div className="min-w-0">
              <h1 className="text-sm sm:text-base font-bold leading-tight truncate">Receipt Price Tracker</h1>
              <p className="text-[11px] text-slate-300 leading-tight truncate">
                <span className="sm:hidden">30-day price watch</span>
                <span className="hidden sm:inline">30-day Costco price adjustment watch</span>
              </p>
            </div>
          </div>

          {authReady && (
            <div className="shrink-0">
              {user ? (
                <button
                  type="button"
                  onClick={() => switchView('settings')}
                  className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium"
                >
                  <Settings className="w-4 h-4" />
                  Account
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => ensureSignedIn()}
                  className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold whitespace-nowrap"
                >
                  <LogIn className="w-4 h-4" />
                  <span className="sm:hidden">Sign in</span>
                  <span className="hidden sm:inline">Sign in with Google</span>
                </button>
              )}
            </div>
          )}
        </div>
      </header>

      <main className="flex-1 max-w-3xl w-full mx-auto px-4 py-5 pb-28 space-y-4">
        {authNotice && (
          <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 space-y-2">
            <div className="flex justify-between gap-2">
              <p className="py-1">{authNotice}</p>
              <button type="button" aria-label="Dismiss" onClick={() => setAuthNotice(null)} className="-m-2 w-[44px] h-[44px] flex items-center justify-center shrink-0 rounded-lg">
                <X className="w-4 h-4" />
              </button>
            </div>
            {showBrowserSignInLink && (
              <a
                href={normalizeLocalhostUrl()}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 font-semibold text-amber-950 underline min-h-[44px]"
              >
                Open in Browser to Sign In
                <ExternalLink className="w-4 h-4" />
              </a>
            )}
          </div>
        )}

        {statusMsg && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900 flex items-start justify-between gap-2">
            <div className="flex gap-2 py-1">
              <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-600" />
              <span>{statusMsg}</span>
            </div>
            <button type="button" aria-label="Dismiss" onClick={() => setStatusMsg(null)} className="-m-2 w-[44px] h-[44px] flex items-center justify-center shrink-0 rounded-lg">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {errorMsg && (
          <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800 flex items-start justify-between gap-2">
            <span className="py-1">{errorMsg}</span>
            <button type="button" aria-label="Dismiss" onClick={() => setErrorMsg(null)} className="-m-2 w-[44px] h-[44px] flex items-center justify-center shrink-0 rounded-lg">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {view === 'add' && addStep === 'choose' && (
          <div className="space-y-4">
            <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
              <div className="flex items-start gap-2.5">
                <Shield className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
                <div>
                  <h2 className="text-base font-bold text-slate-900">Add a Costco receipt</h2>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Photos are cropped &amp; blacked out manually on your device before scanning, processed in memory, and never stored. Paste/Type mode sends zero images.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Channel</label>
                  <select
                    value={hintChannel}
                    onChange={(e) => {
                      setHintChannel(e.target.value as Channel);
                      setChannelEdited(true);
                    }}
                    className="w-full h-[44px] rounded-lg border border-slate-300 px-3 bg-white"
                  >
                    <option value="warehouse">In-warehouse receipt</option>
                    <option value="online">Costco.com online order</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Purchase date</label>
                  <input
                    type="date"
                    value={hintPurchaseDate}
                    onChange={(e) => {
                      setHintPurchaseDate(e.target.value);
                      setDateEdited(true);
                    }}
                    className="w-full h-[44px] rounded-lg border border-slate-300 px-3"
                  />
                </div>
                {hintChannel === 'warehouse' && (
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Warehouse # (optional — auto-detected from receipt)
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="e.g. 1206 (Apex) or 645 (Raleigh)"
                      value={hintWarehouseId}
                      onChange={(e) => setHintWarehouseId(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      className="w-full h-[44px] rounded-lg border border-slate-300 px-3"
                    />
                  </div>
                )}
              </div>
            </section>

            {/* Option 1: Camera / Photo upload */}
            <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-semibold text-slate-900 flex items-center gap-2">
                  <Camera className="w-4 h-4 text-emerald-600" />
                  Scan receipt photo
                </h3>
                {health && !health.imageExtractorReady && (
                  <span className="rounded-full bg-amber-100 text-amber-800 text-[11px] font-medium px-2.5 py-0.5 whitespace-nowrap">
                    Scanner key pending
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-600">
                Take a photo or choose from your library. You’ll manually crop and black out private details before anything uploads.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <label className="cursor-pointer min-h-[46px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold text-center flex items-center justify-center gap-2">
                  <Camera className="w-4 h-4" />
                  Take photo
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onChange={handleFileChosen}
                    className="sr-only"
                  />
                </label>
                <label className="cursor-pointer min-h-[46px] px-4 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-sm font-medium text-center flex items-center justify-center gap-2">
                  Choose from library
                  <input type="file" accept="image/*" onChange={handleFileChosen} className="sr-only" />
                </label>
              </div>
            </section>

            {/* Option 2: Paste or Type receipt */}
            <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-semibold text-slate-900 flex items-center gap-2">
                  <ClipboardPaste className="w-4 h-4 text-emerald-600" />
                  Paste receipt text
                </h3>
                <button
                  type="button"
                  onClick={() => {
                    setPastedText(SAMPLE_PASTE);
                    setErrorMsg(null);
                  }}
                  className="min-h-[44px] px-2 text-xs font-semibold text-emerald-700 hover:underline"
                >
                  Try sample receipt
                </button>
              </div>
              <textarea
                rows={4}
                value={pastedText}
                onChange={(e) => setPastedText(e.target.value)}
                placeholder={'6262016  KS BATH TISSUE 30CT  20.99 A\n0000371234 /1922924  8.00-'}
                className="w-full rounded-xl border border-slate-300 p-3 font-mono text-sm"
              />
              <div className="flex flex-col sm:flex-row gap-2.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleParsePasted}
                  className="flex-1 min-h-[46px] rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold disabled:opacity-50"
                >
                  {busy ? 'Parsing…' : 'Parse receipt text'}
                </button>
                <button
                  type="button"
                  onClick={handleStartManual}
                  className="sm:w-auto min-h-[46px] px-4 rounded-xl border border-slate-300 bg-white text-slate-700 text-sm font-medium flex items-center justify-center gap-1.5"
                >
                  <PlusCircle className="w-4 h-4" />
                  Type manually
                </button>
              </div>
            </section>
          </div>
        )}

        {view === 'add' && addStep === 'crop' && selectedFile && (
          <ReceiptCropper
            file={selectedFile}
            busy={busy}
            processorName={health?.processorName}
            trainingNotice={health?.trainingNotice}
            onCancel={() => {
              setSelectedFile(null);
              setAddStep('choose');
            }}
            onConfirm={handleParseCroppedImage}
          />
        )}

        {view === 'add' && addStep === 'review' && draft && (
          <ReviewItems
            key={draftKey}
            draft={draft}
            saving={busy}
            onBack={() => setAddStep('choose')}
            onSave={handleSaveReceipt}
          />
        )}

        {view === 'tracked' && (
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold text-slate-900">Your tracked items</h2>
              <button
                type="button"
                onClick={() => {
                  switchView('add');
                  setAddStep('choose');
                }}
                className="min-h-[44px] px-2 text-sm font-semibold text-emerald-700 hover:underline"
              >
                + Add receipt
              </button>
            </div>

            {!user ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center space-y-3">
                <p className="text-sm text-slate-600">Sign in with Google to view your saved receipts and 30-day items.</p>
                <button
                  type="button"
                  onClick={() => ensureSignedIn()}
                  className="min-h-[44px] px-5 rounded-xl bg-emerald-600 text-white text-sm font-semibold"
                >
                  Sign in with Google
                </button>
              </div>
            ) : loadingTracked ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
                Loading your tracked items…
              </div>
            ) : trackedError ? (
              <div role="alert" className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 space-y-2">
                <p>{trackedError}</p>
                <button
                  type="button"
                  onClick={loadTracked}
                  className="font-semibold underline"
                >
                  Retry
                </button>
              </div>
            ) : tracked.length === 0 ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
                No items tracked yet. Add a receipt to start watching 30-day price drops.
              </div>
            ) : (
              <div className="space-y-2.5">
                {tracked.map((it) => (
                  <div
                    key={it.id}
                    className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-slate-900 text-sm">{it.name}</span>
                        <span className="rounded-full bg-slate-100 text-slate-600 text-[11px] font-medium px-2 py-0.5">
                          {it.channel === 'online' ? 'Costco.com' : `Whse #${it.warehouseId || '?'}`}
                        </span>
                        {it.status === 'drop_found' && (
                          <span className="rounded-full bg-emerald-100 text-emerald-800 text-[11px] font-semibold px-2 py-0.5">
                            Save ${it.potentialSavings.toFixed(2)}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-600 flex flex-wrap gap-x-3 gap-y-0.5">
                        <span className="font-mono">#{it.itemNumber}</span>
                        <span>
                          Paid <strong>${it.netUnitPricePaid.toFixed(2)}</strong>
                          {it.qty > 1 ? ` × ${it.qty}` : ''}
                          {it.instantSavingsPerUnit > 0 ? ` (after $${it.instantSavingsPerUnit.toFixed(2)} off)` : ''}
                        </span>
                        <span>Claim by {it.claimDeadline || it.eligibleUntil}</span>
                      </div>
                      <div className="text-[11px] text-emerald-700 font-medium">
                        {it.latestPrice !== null
                          ? `Latest check: $${it.latestPrice.toFixed(2)}`
                          : 'Queued for automated price check'}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={deletingId === it.id}
                      aria-label={`Remove ${it.name}`}
                      onClick={() => handleDeleteItem(it)}
                      className="w-[44px] h-[44px] flex items-center justify-center text-slate-400 hover:text-rose-600 rounded-lg shrink-0 disabled:opacity-40"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {view === 'settings' && user && (
          <section className="space-y-4">
            <h2 className="text-lg font-bold text-slate-900">Account &amp; privacy</h2>

            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
              <div className="text-sm">
                <span className="text-slate-500">Signed in as: </span>
                <span className="font-medium text-slate-900">{user.email}</span>
              </div>
              <label className="flex items-start gap-2.5 text-sm text-slate-800 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={Boolean(profile?.emailAlertsEnabled)}
                  onChange={(e) => handleToggleEmailAlerts(e.target.checked)}
                  className="mt-1 rounded border-slate-300 w-4 h-4"
                />
                <span>
                  <span className="font-medium block">Send price-drop email alerts</span>
                  <span className="text-xs text-slate-500">
                    Optional. You can turn alerts off anytime (every email also includes an unsubscribe link).
                  </span>
                </span>
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-100">
                <div>
                  <label htmlFor="default-wh" className="block text-xs font-semibold text-slate-700 mb-1">
                    Default warehouse #
                  </label>
                  <input
                    id="default-wh"
                    type="text"
                    inputMode="numeric"
                    placeholder="e.g. 1206"
                    value={settingsWarehouse}
                    onChange={(e) => setSettingsWarehouse(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    className="w-full h-[44px] rounded-lg border border-slate-300 px-3"
                  />
                </div>
                <div>
                  <label htmlFor="default-zip" className="block text-xs font-semibold text-slate-700 mb-1">
                    Default ZIP code
                  </label>
                  <input
                    id="default-zip"
                    type="text"
                    inputMode="numeric"
                    placeholder="e.g. 27523"
                    value={settingsZip}
                    onChange={(e) => setSettingsZip(e.target.value.replace(/\D/g, '').slice(0, 5))}
                    className="w-full h-[44px] rounded-lg border border-slate-300 px-3"
                  />
                </div>
              </div>
              <button
                type="button"
                onClick={handleSaveDefaults}
                className="w-full min-h-[44px] rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold"
              >
                Save defaults
              </button>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
              <h3 className="font-semibold text-sm text-slate-900">Your data</h3>
              <button
                type="button"
                onClick={handleExportData}
                className="w-full min-h-[44px] rounded-xl border border-slate-300 bg-white text-sm font-medium text-slate-800 flex items-center justify-center gap-2"
              >
                <Download className="w-4 h-4" />
                Export my data (JSON)
              </button>
              <button
                type="button"
                onClick={() => signOutUser().then(() => setView('add'))}
                className="w-full min-h-[44px] rounded-xl border border-slate-300 bg-white text-sm font-medium text-slate-700"
              >
                Sign out
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleDeleteAccount}
                className="w-full min-h-[44px] rounded-xl border border-rose-300 bg-rose-50 text-sm font-semibold text-rose-700 disabled:opacity-50"
              >
                Delete account &amp; all data
              </button>
            </div>
          </section>
        )}

        {/* Non-affiliation disclaimer + Privacy/Terms links */}
        <footer className="pt-4 pb-2 text-center text-[11px] text-slate-500 space-y-1.5">
          <p>
            Independent tool — not affiliated with, endorsed by, or sponsored by Costco Wholesale Corporation. Eligibility &amp; savings are estimates only; Costco determines final adjustments.
          </p>
          <div className="flex items-center justify-center gap-4">
            <button type="button" onClick={() => openLegalDoc('privacy')} className="min-h-[44px] px-2 underline hover:text-slate-700">
              Privacy Policy
            </button>
            <button type="button" onClick={() => openLegalDoc('terms')} className="min-h-[44px] px-2 underline hover:text-slate-700">
              Terms of Use
            </button>
          </div>
        </footer>
      </main>

      {/* Bottom mobile navigation bar */}
      <nav className="fixed bottom-0 inset-x-0 bg-white border-t border-slate-200 pb-safe z-20">
        <div className="max-w-3xl mx-auto grid grid-cols-2">
          <button
            type="button"
            onClick={() => switchView('add')}
            className={`py-3 min-h-[56px] flex flex-col items-center gap-0.5 text-xs font-medium ${
              view === 'add' ? 'text-emerald-700' : 'text-slate-500'
            }`}
          >
            <PlusCircle className="w-5 h-5" />
            Add Receipt
          </button>
          <button
            type="button"
            onClick={() => switchView('tracked')}
            className={`py-3 min-h-[56px] flex flex-col items-center gap-0.5 text-xs font-medium ${
              view === 'tracked' ? 'text-emerald-700' : 'text-slate-500'
            }`}
          >
            <ReceiptText className="w-5 h-5" />
            {user ? `Tracked (${tracked.length})` : 'Tracked'}
          </button>
        </div>
      </nav>

      {/* Accessible Privacy Policy / Terms dialog synced with /privacy and /terms */}
      {legalDoc && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 p-4 flex items-center justify-center"
          onClick={() => openLegalDoc(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="legal-dialog-title"
            className="bg-white rounded-2xl max-w-lg w-full max-h-[80vh] overflow-y-auto p-5 space-y-3 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 id="legal-dialog-title" className="text-base font-bold text-slate-900">
                {legalDoc === 'privacy' ? 'Privacy Policy (Summary)' : 'Terms of Use (Summary)'}
              </h2>
              <button
                type="button"
                aria-label="Close"
                onClick={() => openLegalDoc(null)}
                className="w-[44px] h-[44px] flex items-center justify-center text-slate-500"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            {legalDoc === 'privacy' ? (
              <div className="text-xs text-slate-700 space-y-2 leading-relaxed">
                <p><strong>What we store:</strong> Your Google Sign-In user ID, verified email, alert preference, and sanitized receipt line items (warehouse #, purchase date, item #, name, quantity, price paid, discount, tax flag).</p>
                <p><strong>Receipt photos:</strong> Photos are cropped/masked locally on your device, transmitted over HTTPS in memory only, and never written to disk, storage, or logs. We recommend covering or cropping out membership numbers, barcodes, card digits, and cashier names.</p>
                <p><strong>Third-party processors:</strong> Hosting and authentication run on Google Cloud / Firebase. Optional photo scanning sends only the cropped image to the active AI processor disclosed on the scan screen ({health?.processorName || 'configured AI provider'}). Email alerts (opt-in) will use Resend.</p>
                <p><strong>Operational logs:</strong> Standard hosting infrastructure logs request metadata (IP address, timestamp, user-agent) temporarily for security and reliability.</p>
                <p><strong>Your rights:</strong> Export your data or permanently delete your account and all saved records anytime under <strong>Account</strong>.</p>
              </div>
            ) : (
              <div className="text-xs text-slate-700 space-y-2 leading-relaxed">
                <p><strong>No affiliation:</strong> This is an independent utility not affiliated with, endorsed by, or sponsored by Costco Wholesale Corporation.</p>
                <p><strong>Estimates only:</strong> 30-day eligibility dates, promo deadlines, and price-drop amounts are informational estimates. Costco determines final price-adjustment eligibility (active membership, same channel/warehouse, receipt requirement, and clearance/manager discretion apply).</p>
                <p><strong>As-is service:</strong> Provided for personal, non-commercial use (18+) with no uptime or refund guarantees. Do not upload sensitive documents beyond redacted receipt line items.</p>
              </div>
            )}
            <button
              type="button"
              onClick={() => openLegalDoc(null)}
              className="w-full min-h-[44px] rounded-xl bg-slate-900 text-white text-sm font-semibold"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
export default App;
