import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, applicationDefault, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.resolve(__dirname, '..', 'firebase-applet-config.json');

export const firebaseConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

export const adminApp = getApps().length
  ? getApps()[0]
  : initializeApp({
      credential: applicationDefault(),
      projectId: firebaseConfig.projectId,
    });

export const adminAuth = getAuth(adminApp);
export const db = getFirestore(adminApp, firebaseConfig.firestoreDatabaseId);
