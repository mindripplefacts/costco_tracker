import { initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  onAuthStateChanged,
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

export async function signOutUser(): Promise<void> {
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
