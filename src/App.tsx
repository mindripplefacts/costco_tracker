import React, { useEffect, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  ClipboardPaste,
  ExternalLink,
  LogIn,
  LogOut,
  PlusCircle,
  ReceiptText,
  Shield,
  Trash2,
} from 'lucide-react';
import type { Channel, InputMode, ParsedReceiptDraft, TrackedItemRecord } from '@core/types';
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
  deleteTrackedItem,
  fetchHealth,
  listTrackedItems,
  parseReceipt,
  saveReceipt,
  type HealthResponse,
} from './lib/api';
import { ReceiptCropper } from './components/ReceiptCropper';
import { ReviewItems } from './components/ReviewItems';

type View = 'add' | 'tracked';
type AddStep = 'choose' | 'crop' | 'review';

const SAMPLE_PASTE = `WHSE 1206
12/28/2026
6262016  KS BATH TISSUE 30CT        20.99 A
512599   KS PAPER TOWELS 12CT       20.79 A
1922924  BRITA PITCHER + 2 FILTERS  29.99 A
0000371234 /1922924                  8.00-`;

export const App: React.FC = () => {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [showBrowserSignInLink, setShowBrowserSignInLink] = useState(false);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [view, setView] = useState<View>('add');
  const [inputMode, setInputMode] = useState<InputMode>('paste');
  const [addStep, setAddStep] = useState<AddStep>('choose');

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [pastedText, setPastedText] = useState('');
  const [hintChannel, setHintChannel] = useState<Channel>('warehouse');
  const [hintWarehouseId, setHintWarehouseId] = useState('');
  const [hintPurchaseDate, setHintPurchaseDate] = useState(() => new Date().toISOString().slice(0, 10));

  const [draft, setDraft] = useState<ParsedReceiptDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [tracked, setTracked] = useState<TrackedItemRecord[]>([]);
  const [loadingTracked, setLoadingTracked] = useState(false);

  useEffect(() => {
    fetchHealth()
      .then(setHealth)
      .catch(() => null);

    const unsub = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
      if (nextUser) {
        loadTracked();
      } else {
        setTracked([]);
      }
    });
    return () => unsub();
  }, []);

  const loadTracked = async () => {
    setLoadingTracked(true);
    try {
      const res = await listTrackedItems();
      setTracked(res.items);
    } catch (err) {
      console.error(err);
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
      setAuthNotice('Google Sign-In could not complete here. You can open the app in your browser tab to continue.');
      return null;
    }
  };

  const handleFileChosen = (e: React.ChangeEvent<HTMLInputElement>) => {
    setErrorMsg(null);
    const f = e.target.files?.[0];
    if (!f) return;
    setSelectedFile(f);
    setInputMode('camera');
    setAddStep('crop');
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
        hintChannel,
        hintWarehouseId: /^\d{1,6}$/.test(hintWarehouseId) ? hintWarehouseId : undefined,
        hintPurchaseDate,
      });
      setDraft(res.draft);
      setAddStep('review');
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
        hintChannel,
        hintWarehouseId: /^\d{1,6}$/.test(hintWarehouseId) ? hintWarehouseId : undefined,
        hintPurchaseDate,
      });
      setDraft(res.draft);
      setInputMode('paste');
      setAddStep('review');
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
    setDraft({
      channel: hintChannel,
      warehouseId: hintWarehouseId || null,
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
    setAddStep('review');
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
      const res = await saveReceipt({
        ...payload,
        inputMode,
      });
      setStatusMsg(
        `Saved ${res.items.length} item${res.items.length === 1 ? '' : 's'} — 30-day price tracking window ends ${res.items[0]?.eligibleUntil}.`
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

  const handleDeleteItem = async (id: string) => {
    try {
      await deleteTrackedItem(id);
      setTracked((prev) => prev.filter((it) => it.id !== id));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete item.');
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      <header className="sticky top-0 z-20 bg-slate-900 text-white pt-safe shadow-sm">
        <div className="max-w-3xl mx-auto px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <img src="/icon.svg" alt="" className="w-8 h-8 rounded-lg shrink-0" />
            <div className="truncate">
              <h1 className="text-base font-bold leading-tight truncate">Receipt Price Tracker</h1>
              <p className="text-[11px] text-slate-300 leading-tight">30-day Costco price adjustment watch</p>
            </div>
          </div>

          {authReady && (
            <div className="shrink-0">
              {user ? (
                <button
                  type="button"
                  onClick={() => signOutUser()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">{user.email?.split('@')[0]}</span>
                  <span className="sm:hidden">Sign out</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => ensureSignedIn()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold"
                >
                  <LogIn className="w-3.5 h-3.5" />
                  Sign in with Google
                </button>
              )}
            </div>
          )}
        </div>
      </header>

      <main className="flex-1 max-w-3xl w-full mx-auto px-4 py-5 pb-24 space-y-4">
        {authNotice && (
          <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 space-y-2">
            <p>{authNotice}</p>
            {showBrowserSignInLink && (
              <a
                href={normalizeLocalhostUrl()}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 font-semibold text-amber-950 underline"
              >
                Open in Browser to Sign In
                <ExternalLink className="w-4 h-4" />
              </a>
            )}
          </div>
        )}

        {statusMsg && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900 flex gap-2">
            <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-600" />
            <span>{statusMsg}</span>
          </div>
        )}

        {errorMsg && (
          <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
            {errorMsg}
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
                    Photos are cropped &amp; blacked out on your device before scanning, never stored, and stripped of member/card numbers.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Channel</label>
                  <select
                    value={hintChannel}
                    onChange={(e) => setHintChannel(e.target.value as Channel)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 bg-white"
                  >
                    <option value="warehouse">In-warehouse purchase</option>
                    <option value="online">Costco.com online order</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Purchase date</label>
                  <input
                    type="date"
                    value={hintPurchaseDate}
                    onChange={(e) => setHintPurchaseDate(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2"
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
                      placeholder="e.g. 1206 for Apex, NC or 645 for Raleigh, NC"
                      value={hintWarehouseId}
                      onChange={(e) => setHintWarehouseId(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2"
                    />
                  </div>
                )}
              </div>
            </section>

            {/* Option 1: Camera / Photo upload */}
            <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-semibold text-slate-900 flex items-center gap-2">
                  <Camera className="w-4 h-4 text-emerald-600" />
                  Scan receipt photo
                </h3>
                {health && !health.imageExtractorReady && (
                  <span className="rounded-full bg-amber-100 text-amber-800 text-[11px] font-medium px-2.5 py-0.5">
                    Photo scanner key pending
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-600">
                Take a photo or choose one from your library. You’ll crop and black out private lines on-device before anything is uploaded.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <label className="cursor-pointer py-3 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold text-center flex items-center justify-center gap-2">
                  <Camera className="w-4 h-4" />
                  Take photo
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onChange={handleFileChosen}
                    className="hidden"
                  />
                </label>
                <label className="cursor-pointer py-3 px-4 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-sm font-medium text-center flex items-center justify-center gap-2">
                  Choose from library
                  <input type="file" accept="image/*" onChange={handleFileChosen} className="hidden" />
                </label>
              </div>
            </section>

            {/* Option 2: Paste or Type receipt */}
            <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-semibold text-slate-900 flex items-center gap-2">
                  <ClipboardPaste className="w-4 h-4 text-emerald-600" />
                  Paste receipt text
                </h3>
                <button
                  type="button"
                  onClick={() => setPastedText(SAMPLE_PASTE)}
                  className="text-xs font-medium text-emerald-700 hover:underline"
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
                  className="flex-1 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold disabled:opacity-50"
                >
                  {busy ? 'Parsing…' : 'Parse receipt text'}
                </button>
                <button
                  type="button"
                  onClick={handleStartManual}
                  className="sm:w-auto px-4 py-3 rounded-xl border border-slate-300 bg-white text-slate-700 text-sm font-medium flex items-center justify-center gap-1.5"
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
            onCancel={() => {
              setSelectedFile(null);
              setAddStep('choose');
            }}
            onConfirm={handleParseCroppedImage}
          />
        )}

        {view === 'add' && addStep === 'review' && draft && (
          <ReviewItems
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
                  setView('add');
                  setAddStep('choose');
                }}
                className="text-sm font-semibold text-emerald-700 hover:underline"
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
                  className="px-4 py-2.5 rounded-xl bg-emerald-600 text-white text-sm font-semibold"
                >
                  Sign in with Google
                </button>
              </div>
            ) : loadingTracked ? (
              <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
                Loading your tracked items…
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
                      </div>
                      <div className="text-xs text-slate-600 flex flex-wrap gap-x-3 gap-y-0.5">
                        <span className="font-mono">#{it.itemNumber}</span>
                        <span>
                          Paid <strong>${it.netUnitPricePaid.toFixed(2)}</strong>
                          {it.qty > 1 ? ` × ${it.qty}` : ''}
                          {it.instantSavingsPerUnit > 0 ? ` (after $${it.instantSavingsPerUnit.toFixed(2)} off)` : ''}
                        </span>
                        <span>Eligible thru {it.eligibleUntil}</span>
                      </div>
                      <div className="text-[11px] text-emerald-700 font-medium">
                        {it.latestPrice !== null
                          ? `Latest check: $${it.latestPrice.toFixed(2)}`
                          : 'Queued for automated daily price check'}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={`Remove ${it.name}`}
                      onClick={() => handleDeleteItem(it.id)}
                      className="p-2 text-slate-400 hover:text-rose-600 rounded-lg shrink-0"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </main>

      {/* Bottom mobile navigation bar */}
      <nav className="fixed bottom-0 inset-x-0 bg-white border-t border-slate-200 pb-safe z-20">
        <div className="max-w-3xl mx-auto grid grid-cols-2">
          <button
            type="button"
            onClick={() => {
              setView('add');
              setStatusMsg(null);
            }}
            className={`py-3 flex flex-col items-center gap-0.5 text-xs font-medium ${
              view === 'add' ? 'text-emerald-700' : 'text-slate-500'
            }`}
          >
            <PlusCircle className="w-5 h-5" />
            Add Receipt
          </button>
          <button
            type="button"
            onClick={() => {
              setView('tracked');
              if (user) loadTracked();
            }}
            className={`py-3 flex flex-col items-center gap-0.5 text-xs font-medium ${
              view === 'tracked' ? 'text-emerald-700' : 'text-slate-500'
            }`}
          >
            <ReceiptText className="w-5 h-5" />
            Tracked ({tracked.length})
          </button>
        </div>
      </nav>
    </div>
  );
};
export default App;
