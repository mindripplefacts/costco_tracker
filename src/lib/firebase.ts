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

export async function signInWithGoogle(): Promise<User> {
  if (window.location.hostname === '127.0.0.1') {
    window.location.replace(normalizeLocalhostUrl());
    throw new Error('Redirecting to localhost for sign-in...');
  }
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
    window.localStorage.setItem(EMAIL_FOR_LINK_KEY, email);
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
    return window.localStorage.getItem(EMAIL_FOR_LINK_KEY) || '';
  } catch {
    return '';
  }
}

export async function completeEmailSignInLink(email: string): Promise<User> {
  const cred = await signInWithEmailLink(auth, email.trim(), window.location.href);
  try {
    window.localStorage.removeItem(EMAIL_FOR_LINK_KEY);
  } catch {
    // Ignore
  }
  // Remove Firebase oobCode parameters from URL bar cleanly
  window.history.replaceState(null, '', '/');
  return cred.user;
}

export async function signOutUser(): Promise<void> {
  try {
    window.localStorage.removeItem(EMAIL_FOR_LINK_KEY);
  } catch {
    // Ignore
  }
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
