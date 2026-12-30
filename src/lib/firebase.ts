import { initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  isSignInWithEmailLink,
  onAuthStateChanged,
  sendSignInLinkToEmail,
  signInWithEmailLink,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import defaultFirebaseConfig from '../../firebase-applet-config.json';

const envConfig = import.meta.env.VITE_FIREBASE_CONFIG_JSON
  ? JSON.parse(import.meta.env.VITE_FIREBASE_CONFIG_JSON)
  : null;
const firebaseConfig = envConfig || defaultFirebaseConfig;

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

const EMAIL_FOR_LINK_KEY = 'costco_tracker_email_link_pending';
const EMAIL_LINK_TTL_MS = 60 * 60 * 1000; // 60 minutes

export function normalizeLocalhostUrl(): string {
  const standaloneUrl = new URL(window.location.href);
  if (standaloneUrl.hostname === '127.0.0.1') {
    standaloneUrl.hostname = 'localhost';
  }
  return standaloneUrl.toString();
}

export function isEmbeddedPreview(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function clearSavedEmailForLink(): void {
  try {
    window.localStorage.removeItem(EMAIL_FOR_LINK_KEY);
  } catch {
    // Ignore
  }
}

export function stripAuthCallbackParams(): void {
  try {
    if (window.location.search || window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname || '/');
    }
  } catch {
    // Ignore
  }
}

export async function signInWithGoogle(): Promise<User> {
  if (window.location.hostname === '127.0.0.1') {
    window.location.replace(normalizeLocalhostUrl());
    throw new Error('Redirecting to localhost for sign-in...');
  }
  clearSavedEmailForLink();
  const provider = new GoogleAuthProvider();
  const cred = await signInWithPopup(auth, provider);
  return cred.user;
}

export async function sendEmailSignInLink(rawEmail: string): Promise<void> {
  const email = rawEmail.trim();
  const continueUrl = `${window.location.origin}/`;
  await sendSignInLinkToEmail(auth, email, {
    url: continueUrl,
    handleCodeInApp: true,
  });
  try {
    window.localStorage.setItem(
      EMAIL_FOR_LINK_KEY,
      JSON.stringify({ email, savedAt: Date.now() })
    );
  } catch {
    // Safe fallback if storage is blocked
  }
}

export function isEmailSignInCallback(): boolean {
  try {
    return isSignInWithEmailLink(auth, window.location.href);
  } catch {
    return false;
  }
}

export function getSavedEmailForLink(): string {
  try {
    const raw = window.localStorage.getItem(EMAIL_FOR_LINK_KEY);
    if (!raw) return '';
    const parsed = JSON.parse(raw) as { email?: string; savedAt?: number };
    if (!parsed || typeof parsed.email !== 'string' || typeof parsed.savedAt !== 'number') {
      clearSavedEmailForLink();
      return '';
    }
    const ageMs = Date.now() - parsed.savedAt;
    if (ageMs > EMAIL_LINK_TTL_MS || ageMs < -60_000) {
      clearSavedEmailForLink();
      return '';
    }
    return parsed.email;
  } catch {
    clearSavedEmailForLink();
    return '';
  }
}

export async function completeEmailSignInLink(email: string, urlOverride?: string): Promise<User> {
  try {
    const cred = await signInWithEmailLink(auth, email.trim(), urlOverride || window.location.href);
    return cred.user;
  } finally {
    // Always clear pending email + strip oobCode from URL bar/history even on expired/failed link
    clearSavedEmailForLink();
    stripAuthCallbackParams();
  }
}

export async function signOutUser(): Promise<void> {
  clearSavedEmailForLink();
  await signOut(auth);
}

export async function getIdTokenOrThrow(): Promise<string> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Please sign in first.');
  }
  return user.getIdToken();
}

export { onAuthStateChanged };
export type { User };
