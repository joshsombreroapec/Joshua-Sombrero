import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, User } from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  onSnapshot,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { JoSheetRegion } from './types';

export const app =
  getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

export const AUTHORIZED_JO_APPROVER_EMAILS = new Set([
  'joshsombrero.apec@gmail.com',
  'jsombrero19@gmail.com',
  'jmerquiado@gmail.com',
  'jmerquiado.apec@gmail.com',
]);

export function getFirebaseUserEmail(
  user: Pick<User, 'email' | 'providerData'> | null | undefined
): string | null {
  if (!user) return null;
  const direct =
    typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
  if (direct) return direct;
  if (Array.isArray(user.providerData)) {
    for (const provider of user.providerData) {
      const providerEmail =
        typeof provider?.email === 'string'
          ? provider.email.trim().toLowerCase()
          : '';
      if (providerEmail) return providerEmail;
    }
  }
  return null;
}

export function isFirebaseUserVerified(
  user: Pick<User, 'emailVerified' | 'providerData'> | null | undefined
): boolean {
  if (!user) return false;
  if (user.emailVerified) return true;
  return Boolean(
    Array.isArray(user.providerData) &&
      user.providerData.some(
        (p) => p?.providerId === 'google.com' && Boolean(p?.email?.trim())
      )
  );
}

export function isAuthorizedApproverEmail(email?: string | null): boolean {
  if (!email) return false;
  return AUTHORIZED_JO_APPROVER_EMAILS.has(email.trim().toLowerCase());
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function parseFirestoreErrorMessage(err: unknown): {
  message: string;
  isPermissionDenied: boolean;
  path: string | null;
  email: string | null;
} {
  const raw = err instanceof Error ? err.message : String(err || 'Unknown database error');
  let message = raw;
  let path: string | null = null;
  let email: string | null = null;

  try {
    const parsed = JSON.parse(raw) as Partial<FirestoreErrorInfo>;
    if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
      message = parsed.error.trim();
      path = typeof parsed.path === 'string' ? parsed.path : null;
      email =
        typeof parsed.authInfo?.email === 'string'
          ? parsed.authInfo.email
          : parsed.authInfo?.providerInfo?.find((p) => p?.email)?.email || null;
    }
  } catch {
    // Plain error string
  }

  const lower = message.toLowerCase();
  const isPermissionDenied =
    lower.includes('permission') ||
    lower.includes('insufficient') ||
    lower.includes('permission-denied');

  return { message, isPermissionDenied, path, email };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const current = auth.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: current?.uid,
      email: getFirebaseUserEmail(current),
      emailVerified: isFirebaseUserVerified(current),
      isAnonymous: current?.isAnonymous,
      tenantId: current?.tenantId,
      providerInfo:
        current?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('the client is offline')
    ) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
testConnection();

// Blueprint constraints from /firebase-blueprint.json
const SPREADSHEET_ID_MAX_LEN = 120;
const SPREADSHEET_ID_MIN_LEN = 10;
const SPREADSHEET_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

const SPREADSHEET_URL_MAX_LEN = 500;
const SHEET_NAME_MAX_LEN = 100;

const JO_NO_MAX_LEN = 100;
const JO_NO_MIN_LEN = 1;
const JO_NO_REGEX = /^[a-zA-Z0-9_\-./#():, ]+$/;

const TARGET_COLUMN_MAX_LEN = 5;
const TARGET_COLUMN_REGEX = /^[A-Z]+$/;

const APPROVED_BY_NAME_MAX_LEN = 120;
const DOC_ID_MAX_LEN = 160;

export interface FirestoreJoApproval {
  id: string;
  spreadsheetId: string;
  region: JoSheetRegion;
  joNo: string;
  rowNumber: number;
  targetColumn: string;
  status: 'APPROVED';
  approvedByUid: string;
  approvedByName: string;
  syncedToGoogleSheet: boolean;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface FirestoreJoSourceConfig {
  spreadsheetId: string;
  spreadsheetUrl: string;
  northSheetName: string;
  southSheetName: string;
  updatedByUid: string;
  updatedByName: string;
  updatedAt?: Timestamp | null;
}

export function extractSpreadsheetIdFromLink(rawInput: string): string | null {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return null;
  const urlMatch = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]{10,120})/);
  if (urlMatch) return urlMatch[1];
  if (/^[a-zA-Z0-9-_]{15,120}$/.test(trimmed)) return trimmed;
  return null;
}

export function makeJoApprovalDocId(
  spreadsheetId: string,
  region: JoSheetRegion,
  joNo: string
): string {
  const safeSheet = spreadsheetId.trim().replace(/[^a-zA-Z0-9_-]+/g, '_');
  const safeRegion = region === 'SouthJO' ? 'SouthJO' : 'NorthJO';
  const safeJo = joNo
    .trim()
    .toUpperCase()
    .replace(/[^a-zA-Z0-9_-]+/g, '_');
  const raw = `${safeSheet}__${safeRegion}__${safeJo}`;
  return raw.slice(0, DOC_ID_MAX_LEN);
}

function sanitizeJoApprovalPayload(params: {
  spreadsheetId: string;
  region: JoSheetRegion;
  joNo: string;
  rowNumber: number;
  targetColumn: string;
  approvedByName?: string | null;
  syncedToGoogleSheet: boolean;
}) {
  const spreadsheetId = String(params.spreadsheetId || '')
    .trim()
    .slice(0, SPREADSHEET_ID_MAX_LEN);
  if (
    spreadsheetId.length < SPREADSHEET_ID_MIN_LEN ||
    !SPREADSHEET_ID_REGEX.test(spreadsheetId)
  ) {
    throw new Error('Invalid spreadsheetId for database approval sync.');
  }

  const region: JoSheetRegion =
    params.region === 'SouthJO' ? 'SouthJO' : 'NorthJO';

  const joNo = String(params.joNo || '')
    .trim()
    .slice(0, JO_NO_MAX_LEN);
  if (joNo.length < JO_NO_MIN_LEN || !JO_NO_REGEX.test(joNo)) {
    throw new Error('Invalid JO Number format for database approval sync.');
  }

  const rowNumber = Math.min(
    100000,
    Math.max(1, Math.floor(Number(params.rowNumber) || 1))
  );

  const rawCol = String(params.targetColumn || 'Q')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .slice(0, TARGET_COLUMN_MAX_LEN);
  const targetColumn =
    rawCol && TARGET_COLUMN_REGEX.test(rawCol) ? rawCol : 'Q';

  const rawName = String(
    params.approvedByName ||
      auth.currentUser?.displayName ||
      getFirebaseUserEmail(auth.currentUser) ||
      'Authorized Approver'
  )
    .replace(/@.*/, '')
    .trim()
    .slice(0, APPROVED_BY_NAME_MAX_LEN);
  const approvedByName = rawName || 'Authorized Approver';

  const syncedToGoogleSheet = Boolean(params.syncedToGoogleSheet);

  return {
    spreadsheetId,
    region,
    joNo,
    rowNumber,
    targetColumn,
    approvedByName,
    syncedToGoogleSheet,
  };
}

export function canUseLiveFirestoreSync(): boolean {
  const user = auth.currentUser;
  const email = getFirebaseUserEmail(user);
  return Boolean(
    user &&
      isFirebaseUserVerified(user) &&
      isAuthorizedApproverEmail(email)
  );
}

export function subscribeJoApprovals(
  spreadsheetId: string,
  onUpdate: (approvals: FirestoreJoApproval[]) => void,
  onError?: (err: Error) => void
): () => void {
  const cleanSheetId = String(spreadsheetId || '').trim();
  if (
    !canUseLiveFirestoreSync() ||
    cleanSheetId.length < SPREADSHEET_ID_MIN_LEN ||
    !SPREADSHEET_ID_REGEX.test(cleanSheetId)
  ) {
    return () => {};
  }

  const path = 'jo_approvals';
  // Single-field query matches `allow list: if isAuthorizedApprover() && existing().status == 'APPROVED';`
  // with zero composite index required, then filters cleanly to cleanSheetId client-side.
  const q = query(
    collection(db, path),
    where('status', '==', 'APPROVED')
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items: FirestoreJoApproval[] = snapshot.docs
        .map((docSnap) => {
          const data = docSnap.data() as Record<string, any>;
          return {
            id: docSnap.id,
            spreadsheetId: String(data.spreadsheetId || ''),
            region: (data.region === 'SouthJO' ? 'SouthJO' : 'NorthJO') as JoSheetRegion,
            joNo: String(data.joNo || ''),
            rowNumber: Number(data.rowNumber) || 1,
            targetColumn: String(data.targetColumn || 'Q'),
            status: 'APPROVED' as const,
            approvedByUid: String(data.approvedByUid || ''),
            approvedByName: String(data.approvedByName || 'Authorized Approver'),
            syncedToGoogleSheet: Boolean(data.syncedToGoogleSheet),
            createdAt: (data.createdAt as Timestamp) || null,
            updatedAt: (data.updatedAt as Timestamp) || null,
          };
        })
        .filter((item) => item.spreadsheetId === cleanSheetId);
      onUpdate(items);
    },
    (error) => {
      if (onError) {
        try {
          handleFirestoreError(error, OperationType.LIST, path);
        } catch (wrappedErr) {
          onError(
            wrappedErr instanceof Error
              ? wrappedErr
              : new Error(String(wrappedErr))
          );
        }
        return;
      }
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

export function subscribeJoSourceConfig(
  onUpdate: (cfg: FirestoreJoSourceConfig | null) => void,
  onError?: (err: Error) => void
): () => void {
  if (!canUseLiveFirestoreSync()) {
    return () => {};
  }

  const path = 'app_config/jo_source';
  const docRef = doc(db, 'app_config', 'jo_source');

  return onSnapshot(
    docRef,
    (docSnap) => {
      if (!docSnap.exists()) {
        onUpdate(null);
        return;
      }
      const data = docSnap.data() as Record<string, any>;
      const spreadsheetId = String(data.spreadsheetId || '').trim();
      if (!spreadsheetId || !SPREADSHEET_ID_REGEX.test(spreadsheetId)) {
        onUpdate(null);
        return;
      }
      onUpdate({
        spreadsheetId,
        spreadsheetUrl:
          String(data.spreadsheetUrl || '').trim() ||
          `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
        northSheetName: String(data.northSheetName || 'WebNorth').trim() || 'WebNorth',
        southSheetName: String(data.southSheetName || 'WebSouth').trim() || 'WebSouth',
        updatedByUid: String(data.updatedByUid || ''),
        updatedByName: String(data.updatedByName || 'Authorized Approver'),
        updatedAt: (data.updatedAt as Timestamp) || null,
      });
    },
    (error) => {
      if (onError) {
        try {
          handleFirestoreError(error, OperationType.GET, path);
        } catch (wrappedErr) {
          onError(
            wrappedErr instanceof Error
              ? wrappedErr
              : new Error(String(wrappedErr))
          );
        }
        return;
      }
      handleFirestoreError(error, OperationType.GET, path);
    }
  );
}

export async function saveJoSourceConfigToFirestore(params: {
  spreadsheetId: string;
  spreadsheetUrl: string;
  northSheetName?: string;
  southSheetName?: string;
}): Promise<boolean> {
  const user = auth.currentUser;
  const email = getFirebaseUserEmail(user);
  if (!user || !isFirebaseUserVerified(user) || !isAuthorizedApproverEmail(email)) {
    return false;
  }

  const spreadsheetId = String(params.spreadsheetId || '')
    .trim()
    .slice(0, SPREADSHEET_ID_MAX_LEN);
  if (
    spreadsheetId.length < SPREADSHEET_ID_MIN_LEN ||
    !SPREADSHEET_ID_REGEX.test(spreadsheetId)
  ) {
    throw new Error('Invalid Google Spreadsheet ID.');
  }

  const spreadsheetUrl = (
    String(params.spreadsheetUrl || '').trim() ||
    `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`
  ).slice(0, SPREADSHEET_URL_MAX_LEN);

  const northSheetName =
    String(params.northSheetName || 'WebNorth')
      .trim()
      .slice(0, SHEET_NAME_MAX_LEN) || 'WebNorth';
  const southSheetName =
    String(params.southSheetName || 'WebSouth')
      .trim()
      .slice(0, SHEET_NAME_MAX_LEN) || 'WebSouth';

  const rawName = String(
    user.displayName || email || 'Authorized Approver'
  )
    .replace(/@.*/, '')
    .trim()
    .slice(0, APPROVED_BY_NAME_MAX_LEN);
  const updatedByName = rawName || 'Authorized Approver';

  const path = 'app_config/jo_source';
  const docRef = doc(db, 'app_config', 'jo_source');

  let exists = false;
  try {
    const snap = await getDoc(docRef);
    exists = snap.exists();
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }

  const payload = {
    spreadsheetId,
    spreadsheetUrl,
    northSheetName,
    southSheetName,
    updatedByUid: user.uid,
    updatedByName,
    updatedAt: serverTimestamp(),
  };

  try {
    if (exists) {
      await updateDoc(docRef, payload);
    } else {
      await setDoc(docRef, payload);
    }
    return true;
  } catch (error) {
    handleFirestoreError(
      error,
      exists ? OperationType.UPDATE : OperationType.CREATE,
      path
    );
  }
}

export async function saveJoApprovalToFirestore(params: {
  spreadsheetId: string;
  region: JoSheetRegion;
  joNo: string;
  rowNumber: number;
  targetColumn: string;
  approvedByName?: string | null;
  syncedToGoogleSheet: boolean;
}): Promise<boolean> {
  const user = auth.currentUser;
  const email = getFirebaseUserEmail(user);
  if (!user || !isFirebaseUserVerified(user) || !isAuthorizedApproverEmail(email)) {
    return false;
  }

  const clean = sanitizeJoApprovalPayload(params);
  const approvalId = makeJoApprovalDocId(
    clean.spreadsheetId,
    clean.region,
    clean.joNo
  );
  const path = `jo_approvals/${approvalId}`;
  const docRef = doc(db, 'jo_approvals', approvalId);

  let exists = false;
  try {
    const snap = await getDoc(docRef);
    exists = snap.exists();
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }

  if (exists) {
    try {
      await updateDoc(docRef, {
        rowNumber: clean.rowNumber,
        targetColumn: clean.targetColumn,
        approvedByName: clean.approvedByName,
        syncedToGoogleSheet: clean.syncedToGoogleSheet,
        updatedAt: serverTimestamp(),
      });
      return true;
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  } else {
    try {
      await setDoc(docRef, {
        spreadsheetId: clean.spreadsheetId,
        region: clean.region,
        joNo: clean.joNo,
        rowNumber: clean.rowNumber,
        targetColumn: clean.targetColumn,
        status: 'APPROVED',
        approvedByUid: user.uid,
        approvedByName: clean.approvedByName,
        syncedToGoogleSheet: clean.syncedToGoogleSheet,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return true;
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, path);
    }
  }
}

export async function markJoApprovalSheetSyncedInFirestore(params: {
  spreadsheetId: string;
  region: JoSheetRegion;
  joNo: string;
  rowNumber?: number;
  targetColumn?: string;
}): Promise<boolean> {
  if (!canUseLiveFirestoreSync()) return false;

  const clean = sanitizeJoApprovalPayload({
    spreadsheetId: params.spreadsheetId,
    region: params.region,
    joNo: params.joNo,
    rowNumber: params.rowNumber || 1,
    targetColumn: params.targetColumn || 'Q',
    syncedToGoogleSheet: true,
  });

  const approvalId = makeJoApprovalDocId(
    clean.spreadsheetId,
    clean.region,
    clean.joNo
  );
  const path = `jo_approvals/${approvalId}`;
  const docRef = doc(db, 'jo_approvals', approvalId);

  try {
    const snap = await getDoc(docRef);
    if (!snap.exists()) return false;
    await updateDoc(docRef, {
      rowNumber: clean.rowNumber,
      targetColumn: clean.targetColumn,
      syncedToGoogleSheet: true,
      updatedAt: serverTimestamp(),
    });
    return true;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function removeJoApprovalFromFirestore(
  spreadsheetId: string,
  region: JoSheetRegion,
  joNo: string
): Promise<boolean> {
  if (!canUseLiveFirestoreSync()) return false;

  const cleanSheetId = String(spreadsheetId || '').trim();
  const cleanJoNo = String(joNo || '').trim();
  if (!cleanSheetId || !cleanJoNo) return false;

  const approvalId = makeJoApprovalDocId(cleanSheetId, region, cleanJoNo);
  const path = `jo_approvals/${approvalId}`;
  const docRef = doc(db, 'jo_approvals', approvalId);

  try {
    const snap = await getDoc(docRef);
    if (!snap.exists()) return true;
    await deleteDoc(docRef);
    return true;
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
