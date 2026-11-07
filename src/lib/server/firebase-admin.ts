/**
 * Firebase Admin SDK for server-side routes and jobs.
 *
 * Credentials:
 *  - Cloud Run: Application Default Credentials (the service account running the
 *    revision needs roles/datastore.user on the flomail25 project).
 *  - Local dev: set FIREBASE_SERVICE_ACCOUNT_JSON to the JSON of a service-account
 *    key (string), or GOOGLE_APPLICATION_CREDENTIALS to a key file path.
 *
 * Never import this from client components.
 */
import 'server-only';
import { getApps, initializeApp, cert, applicationDefault, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getAuth, type Auth } from 'firebase-admin/auth';

let app: App | undefined;

function init(): App {
  if (app) return app;
  const existing = getApps();
  if (existing.length > 0) {
    app = existing[0];
    return app;
  }
  const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT;
  const saJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (saJson) {
    const parsed = JSON.parse(saJson) as { project_id?: string };
    app = initializeApp({ credential: cert(parsed as never), projectId: parsed.project_id || projectId });
  } else {
    app = initializeApp({ credential: applicationDefault(), projectId });
  }
  return app;
}

export function adminDb(): Firestore {
  return getFirestore(init());
}

export function adminAuth(): Auth {
  return getAuth(init());
}
