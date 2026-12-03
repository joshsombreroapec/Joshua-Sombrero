import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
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

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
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

const JO_NO_MAX_LEN = 100;
const JO_NO_MIN_LEN = 2;
const JO_NO_REGEX = /^[a-zA-Z0-9_\-./ ]+$/;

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
  return Boolean(
    user &&
      user.emailVerified &&
      isAuthorizedApproverEmail(user.email)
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
  const q = query(
    collection(db, path),
    where('status', '==', 'APPROVED'),
    where('spreadsheetId', '==', cleanSheetId)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items: FirestoreJoApproval[] = snapshot.docs.map((docSnap) => {
        const data = docSnap.data() as Record<string, any>;
        return {
          id: docSnap.id,
          spreadsheetId: String(data.spreadsheetId || cleanSheetId),
          region: data.region === 'SouthJO' ? 'SouthJO' : 'NorthJO',
          joNo: String(data.joNo || ''),
          rowNumber: Number(data.rowNumber) || 1,
          targetColumn: String(data.targetColumn || 'Q'),
          status: 'APPROVED',
          approvedByUid: String(data.approvedByUid || ''),
          approvedByName: String(data.approvedByName || 'Authorized Approver'),
          syncedToGoogleSheet: Boolean(data.syncedToGoogleSheet),
          createdAt: (data.createdAt as Timestamp) || null,
          updatedAt: (data.updatedAt as Timestamp) || null,
        };
      });
      onUpdate(items);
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
  if (!user || !user.emailVerified || !isAuthorizedApproverEmail(user.email)) {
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
