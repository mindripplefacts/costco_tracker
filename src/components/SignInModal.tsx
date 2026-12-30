import React, { useEffect, useState } from 'react';
import { Mail, X } from 'lucide-react';

interface SignInModalProps {
  title?: string;
  subtitle?: string;
  busy?: boolean;
  error?: string | null;
  onGoogleSignIn: () => Promise<void>;
  onSendEmailLink: (email: string) => Promise<boolean>;
  onClose: () => void;
}

const COOLDOWN_SECONDS = 60;
const COOLDOWN_KEY = 'costco_tracker_email_cooldown_until';

function readCooldownRemaining(): number {
  try {
    const raw = Number(window.localStorage.getItem(COOLDOWN_KEY) || '0');
    if (!Number.isFinite(raw)) return 0;
    return Math.max(0, Math.ceil((raw - Date.now()) / 1000));
  } catch {
    return 0;
  }
}

export const SignInModal: React.FC<SignInModalProps> = ({
  title = 'Save & track prices',
  subtitle = 'Your preview is ready. Sign in with Google or use a passwordless email link to track price drops for 30 days.',
  busy = false,
  error = null,
  onGoogleSignIn,
  onSendEmailLink,
  onClose,
}) => {
  const [email, setEmail] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(() => readCooldownRemaining());
  const [sending, setSending] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy && !sending) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, sending, onClose]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = window.setTimeout(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => window.clearTimeout(t);
  }, [cooldown]);

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (cooldown > 0 || sending) return;
    const trimmed = email.trim();
    if (trimmed.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setLocalError('Enter a valid email address.');
      return;
    }
    setLocalError(null);
    setSending(true);
    const ok = await onSendEmailLink(trimmed);
    setSending(false);
    try {
      window.localStorage.setItem(COOLDOWN_KEY, String(Date.now() + COOLDOWN_SECONDS * 1000));
    } catch {
      // Ignore
    }
    setCooldown(COOLDOWN_SECONDS);
    if (ok) {
      setSentTo(trimmed);
    }
  };

  const shownError = localError || error;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/60 p-4 flex items-center justify-center"
      onClick={() => !busy && !sending && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="signin-dialog-title"
        onClick={(e) => e.stopPropagation()}
        className="bg-white rounded-2xl max-w-md w-full p-5 space-y-4 shadow-xl"
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 id="signin-dialog-title" className="text-base font-bold text-slate-900">
              {title}
            </h2>
            <p className="text-xs text-slate-600 mt-1">{subtitle}</p>
          </div>
          <button
            type="button"
            aria-label="Close"
            disabled={busy || sending}
            onClick={onClose}
            className="w-[44px] h-[44px] -m-2 flex items-center justify-center text-slate-500 shrink-0 disabled:opacity-40"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {shownError && (
          <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
            {shownError}
          </div>
        )}

        <button
          type="button"
          disabled={busy || sending}
          onClick={onGoogleSignIn}
          className="w-full min-h-[48px] rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold disabled:opacity-50"
        >
          Continue with Google
        </button>

        <div className="flex items-center gap-3 text-[11px] text-slate-400">
          <div className="h-px bg-slate-200 flex-1" />
          <span>or just use email</span>
          <div className="h-px bg-slate-200 flex-1" />
        </div>

        {sentTo ? (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-950 space-y-2">
            <p className="font-semibold">Check your inbox</p>
            <p>
              If <strong>{sentTo}</strong> is eligible, we sent a one-time sign-in link. Open it to finish saving your receipt — no password needed.
            </p>
            <button
              type="button"
              disabled={cooldown > 0 || sending}
              onClick={handleEmailSubmit}
              className="min-h-[44px] px-3 rounded-lg border border-emerald-300 bg-white text-emerald-800 font-semibold disabled:opacity-50"
            >
              {cooldown > 0 ? `Resend in ${cooldown}s` : 'Resend link'}
            </button>
          </div>
        ) : (
          <form onSubmit={handleEmailSubmit} className="space-y-2.5">
            <label htmlFor="signin-email" className="block text-xs font-semibold text-slate-700">
              Email address
            </label>
            <input
              id="signin-email"
              type="email"
              maxLength={254}
              autoComplete="email"
              inputMode="email"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full h-[46px] rounded-xl border border-slate-300 px-3 text-sm"
            />
            <button
              type="submit"
              disabled={busy || sending || cooldown > 0}
              className="w-full min-h-[48px] rounded-xl border border-emerald-600 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-50"
            >
              <Mail className="w-4 h-4" />
              {sending ? 'Sending link…' : cooldown > 0 ? `Wait ${cooldown}s` : 'Email me a sign-in link'}
            </button>
            <p className="text-[11px] text-slate-500">
              Signing in only saves your items — price-drop email alerts stay optional in Account settings.
            </p>
          </form>
        )}
      </div>
    </div>
  );
};
