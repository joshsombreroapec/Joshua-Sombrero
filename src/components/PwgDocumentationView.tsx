import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { onAuthStateChanged, User } from 'firebase/auth';
import {
  Download,
  RotateCw,
  FileDown,
  AlertCircle,
  CheckCircle2,
  X,
  RotateCcw,
  ShieldCheck,
  Database,
  Lock,
  Eye,
  EyeOff,
  Link2,
  ExternalLink,
  Pencil,
} from 'lucide-react';
import {
  JoSheetRegion,
  SyncedJoRecord,
  SyncedJoSheetsResponse,
} from '../lib/types';
import {
  fetchSyncedJoSheets,
  verifyJoApprovalPassword,
  approveSyncedJoRecord,
  removeJoSheetApproval,
  reconcileJoApprovalsWithServer,
  syncPendingJoApprovals,
  updateJoDataSource,
} from '../lib/api';
import {
  auth,
  clearAccessToken,
  getAccessToken,
  getAuthorizedAppUrl,
  getCurrentUserEmail,
  googleSignIn,
  subscribeAccessToken,
} from '../lib/auth';
import {
  FirestoreJoApproval,
  FirestoreJoSourceConfig,
  canUseLiveFirestoreSync,
  extractSpreadsheetIdFromLink,
  getFirebaseUserEmail,
  isAuthorizedApproverEmail,
  isFirebaseUserVerified,
  markJoApprovalSheetSyncedInFirestore,
  parseFirestoreErrorMessage,
  removeJoApprovalFromFirestore,
  saveJoApprovalToFirestore,
  saveJoSourceConfigToFirestore,
  subscribeJoApprovals,
  subscribeJoSourceConfig,
} from '../lib/firebase';
import { parseMultiFilter } from '../lib/filterUtils';
import {
  MultiSelectCheckboxFilter,
  ActiveFilterChips,
} from './MultiSelectCheckboxFilter';

const DEFAULT_JO_SPREADSHEET_ID = '1pWrABJLlKYkCwarx-Q3LTtYQEBNUHb6rGUckfZD9FM8';
const JO_SOURCE_STORAGE_KEY = 'pwg_jo_source_config_v1';

interface LocalSavedJoSource {
  spreadsheetId: string;
  spreadsheetUrl: string;
  northSheetName?: string;
  southSheetName?: string;
  savedAt: string;
}

const buildSheetUrlFromId = (spreadsheetId: string) =>
  `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit`;

const readLocalSavedJoSource = (): LocalSavedJoSource | null => {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(JO_SOURCE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const id = extractSpreadsheetIdFromLink(
      String(parsed?.spreadsheetUrl || parsed?.spreadsheetId || '')
    );
    if (!id) return null;
    const url = String(parsed?.spreadsheetUrl || '').trim() || buildSheetUrlFromId(id);
    return {
      spreadsheetId: id,
      spreadsheetUrl: url,
      northSheetName: parsed?.northSheetName ? String(parsed.northSheetName) : undefined,
      southSheetName: parsed?.southSheetName ? String(parsed.southSheetName) : undefined,
      savedAt: String(parsed?.savedAt || new Date().toISOString()),
    };
  } catch {
    return null;
  }
};

const writeLocalSavedJoSource = (cfg: {
  spreadsheetId: string;
  spreadsheetUrl?: string;
  northSheetName?: string;
  southSheetName?: string;
}): LocalSavedJoSource => {
  const payload: LocalSavedJoSource = {
    spreadsheetId: cfg.spreadsheetId,
    spreadsheetUrl: (cfg.spreadsheetUrl || '').trim() || buildSheetUrlFromId(cfg.spreadsheetId),
    ...(cfg.northSheetName ? { northSheetName: cfg.northSheetName } : {}),
    ...(cfg.southSheetName ? { southSheetName: cfg.southSheetName } : {}),
    savedAt: new Date().toISOString(),
  };
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(JO_SOURCE_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota issues
    }
  }
  return payload;
};

const getTodayIso = () => new Date().toISOString().split('T')[0];

const getValidationTextClass = (val: string) => {
  const upper = (val || '').toUpperCase();
  if (upper.includes('PROCEED')) return 'text-emerald-700 font-bold';
  if (upper.includes('CLARIFICATION')) return 'text-amber-700 font-bold';
  return 'text-slate-500 font-medium';
};

const getApprovalTextClass = (val: string) => {
  const upper = (val || '').toUpperCase();
  if (upper.includes('APPROVED')) return 'text-blue-700 font-bold';
  if (upper.includes('DISAPPROVED') || upper.includes('REJECT')) return 'text-rose-700 font-bold';
  return 'text-slate-400 font-medium';
};

const normalizeApprovalLabel = (val: string) => {
  const trimmed = (val || '').trim();
  return trimmed ? trimmed : 'Pending';
};

const isEngrOtanApproved = (rec: SyncedJoRecord) => {
  const upper = (rec.engrOtanApproval || '').trim().toUpperCase();
  return upper.includes('APPROVED') && !upper.includes('DISAPPROVED');
};

const isWebAppApproved = (rec: SyncedJoRecord) => {
  const upper = (rec.webAppApproval || '').trim().toUpperCase();
  return upper.includes('APPROVED') && !upper.includes('DISAPPROVED');
};

const isRecordApproved = (rec: SyncedJoRecord) =>
  isEngrOtanApproved(rec) || isWebAppApproved(rec);

const getApprovalTargetCol = (rec: SyncedJoRecord) =>
  rec.webAppApprovalCol || 'Q';

const isRecord100Percent = (rec: SyncedJoRecord) =>
  rec.percentage >= 100 ||
  (rec.date100 || '').trim() !== '' ||
  (rec.noOfUnits > 0 && rec.energized >= rec.noOfUnits);

export const PwgDocumentationView: React.FC = () => {
  const [syncedData, setSyncedData] = useState<SyncedJoSheetsResponse | null>(null);
  const [isLoadingSynced, setIsLoadingSynced] = useState(true);
  const [regionTab, setRegionTab] = useState<JoSheetRegion>('NorthJO');

  // Requested filters: Project, Contractor & Engr. Otan Approval (multi-select checkboxes)
  const [projectFilter, setProjectFilter] = useState('');
  const [contractorFilter, setContractorFilter] = useState('');
  const [approvalFilter, setApprovalFilter] = useState('');

  // Drilldown modal & approval state
  const [previewingSyncedJo, setPreviewingSyncedJo] = useState<SyncedJoRecord | null>(null);
  const [isPromptingPassword, setIsPromptingPassword] = useState(false);
  const [approvalPasswordInput, setApprovalPasswordInput] = useState('');
  const [verifiedApprovalPassword, setVerifiedApprovalPassword] = useState('');
  const [showApprovalPassword, setShowApprovalPassword] = useState(false);
  const [isVerifyingPassword, setIsVerifyingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [isConfirmingApprove, setIsConfirmingApprove] = useState(false);
  const [isApproving, setIsApproving] = useState(false);
  const [isConfirmingUnapprove, setIsConfirmingUnapprove] = useState(false);
  const [isRemovingApproval, setIsRemovingApproval] = useState(false);
  const [needsSheetConsentRetry, setNeedsSheetConsentRetry] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [modalSheetNotice, setModalSheetNotice] = useState<string | null>(null);

  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [unauthorizedAppUrl, setUnauthorizedAppUrl] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Automatic live Firebase database & Sheet sync state
  const [firebaseUser, setFirebaseUser] = useState<User | null>(() => auth.currentUser);
  const [firestoreApprovals, setFirestoreApprovals] = useState<FirestoreJoApproval[]>([]);
  const [firestoreSourceConfig, setFirestoreSourceConfig] = useState<FirestoreJoSourceConfig | null>(null);
  const [savedLocalSource, setSavedLocalSource] = useState<LocalSavedJoSource | null>(() =>
    readLocalSavedJoSource()
  );
  const [sheetLinkInput, setSheetLinkInput] = useState<string>(
    () => readLocalSavedJoSource()?.spreadsheetUrl || ''
  );
  const [isEditingSheetLink, setIsEditingSheetLink] = useState<boolean>(
    () => !readLocalSavedJoSource()
  );
  const [isSavingSheetLink, setIsSavingSheetLink] = useState(false);
  const [sheetLinkError, setSheetLinkError] = useState<string | null>(null);
  const [hasGoogleSession, setHasGoogleSession] = useState<boolean>(() => Boolean(getAccessToken()));
  const [isConnectingDb, setIsConnectingDb] = useState(false);
  const [isRefreshingSheet, setIsRefreshingSheet] = useState(false);

  const syncedModalPreviewRef = useRef<HTMLDivElement>(null);
  const isApprovingRef = useRef(false);
  const lastReconciledSigRef = useRef('');
  const restoredSourceIdRef = useRef<string>('');
  const isEditingSheetLinkRef = useRef(isEditingSheetLink);
  isEditingSheetLinkRef.current = isEditingSheetLink;
  const syncedSpreadsheetIdRef = useRef(syncedData?.spreadsheetId || '');
  syncedSpreadsheetIdRef.current = syncedData?.spreadsheetId || '';

  const activeUserEmail = getFirebaseUserEmail(firebaseUser);
  const isLiveDbConnected = Boolean(
    firebaseUser &&
      isFirebaseUserVerified(firebaseUser) &&
      isAuthorizedApproverEmail(activeUserEmail)
  );
  const activeSpreadsheetId =
    syncedData?.spreadsheetId || savedLocalSource?.spreadsheetId || DEFAULT_JO_SPREADSHEET_ID;
  const activeSavedSheetUrl =
    firestoreSourceConfig?.spreadsheetUrl ||
    savedLocalSource?.spreadsheetUrl ||
    syncedData?.sourceConfig?.spreadsheetUrl ||
    buildSheetUrlFromId(activeSpreadsheetId);
  const hasSavedSheetLink = Boolean(firestoreSourceConfig || savedLocalSource);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage((prev) => (prev === msg ? null : prev));
    }, 5500);
  };

  const loadSyncedSheets = useCallback(
    async (silent = false, forceRefresh = false, explicitToken?: string | null) => {
      if (silent && isApprovingRef.current) return;
      if (!silent) setIsLoadingSynced(true);
      try {
        let res = await fetchSyncedJoSheets(forceRefresh, explicitToken);
        const localCfg = readLocalSavedJoSource();
        if (
          localCfg &&
          localCfg.spreadsheetId !== res.spreadsheetId &&
          (Boolean(explicitToken) || restoredSourceIdRef.current !== localCfg.spreadsheetId)
        ) {
          restoredSourceIdRef.current = localCfg.spreadsheetId;
          try {
            res = await updateJoDataSource(
              localCfg.spreadsheetUrl,
              localCfg.northSheetName || 'WebNorth',
              localCfg.southSheetName || 'WebSouth',
              explicitToken || getAccessToken()
            );
          } catch (restoreErr: any) {
            restoredSourceIdRef.current = '';
            console.warn('Auto-restore saved JO sheet source notice:', restoreErr?.message);
          }
        } else if (
          !localCfg &&
          res.spreadsheetId &&
          res.spreadsheetId !== DEFAULT_JO_SPREADSHEET_ID
        ) {
          const persisted = writeLocalSavedJoSource({
            spreadsheetId: res.spreadsheetId,
            spreadsheetUrl: res.sourceConfig?.spreadsheetUrl,
            northSheetName: res.sourceConfig?.matchedNorthSheet || res.sourceConfig?.northSheetName,
            southSheetName: res.sourceConfig?.matchedSouthSheet || res.sourceConfig?.southSheetName,
          });
          setSavedLocalSource(persisted);
          setSheetLinkInput(persisted.spreadsheetUrl);
          setIsEditingSheetLink(false);
        }

        if (silent && isApprovingRef.current) return;
        setSyncedData(res);
        setHasGoogleSession(Boolean(explicitToken || getAccessToken()));
        setErrorMessage(null);
      } catch (err: any) {
        if (!silent) {
          setErrorMessage(err.message || 'Failed to sync WebNorth and WebSouth sheets.');
        }
      } finally {
        if (!silent) setIsLoadingSynced(false);
      }
    },
    []
  );

  useEffect(() => {
    const unsubToken = subscribeAccessToken((hasToken) => {
      setHasGoogleSession(hasToken);
    });
    const unsubAuth = onAuthStateChanged(auth, (u) => {
      setFirebaseUser(u);
      if (!u) {
        setFirestoreApprovals([]);
        setFirestoreSourceConfig(null);
      }
    });
    return () => {
      unsubToken();
      unsubAuth();
    };
  }, []);

  // Automatically subscribe live to Cloud Firestore /app_config/jo_source (one-time persistent sheet link)
  useEffect(() => {
    if (!firebaseUser || !isFirebaseUserVerified(firebaseUser) || !isAuthorizedApproverEmail(activeUserEmail)) {
      setFirestoreSourceConfig(null);
      return;
    }

    const unsubSource = subscribeJoSourceConfig(
      (fsCfg) => {
        setFirestoreSourceConfig(fsCfg);
        if (fsCfg) {
          const persisted = writeLocalSavedJoSource({
            spreadsheetId: fsCfg.spreadsheetId,
            spreadsheetUrl: fsCfg.spreadsheetUrl,
            northSheetName: fsCfg.northSheetName,
            southSheetName: fsCfg.southSheetName,
          });
          setSavedLocalSource(persisted);
          if (!isEditingSheetLinkRef.current) {
            setSheetLinkInput(persisted.spreadsheetUrl);
            setIsEditingSheetLink(false);
          }

          if (
            syncedSpreadsheetIdRef.current &&
            syncedSpreadsheetIdRef.current !== fsCfg.spreadsheetId &&
            restoredSourceIdRef.current !== fsCfg.spreadsheetId
          ) {
            restoredSourceIdRef.current = fsCfg.spreadsheetId;
            updateJoDataSource(
              fsCfg.spreadsheetUrl,
              fsCfg.northSheetName || 'WebNorth',
              fsCfg.southSheetName || 'WebSouth',
              getAccessToken()
            )
              .then((updated) => {
                setSyncedData(updated);
                setErrorMessage(null);
              })
              .catch((err) => {
                restoredSourceIdRef.current = '';
                console.warn('Cloud sheet source auto-switch notice:', err?.message);
              });
          }
        } else {
          const localCfg = readLocalSavedJoSource();
          if (localCfg && canUseLiveFirestoreSync()) {
            saveJoSourceConfigToFirestore({
              spreadsheetId: localCfg.spreadsheetId,
              spreadsheetUrl: localCfg.spreadsheetUrl,
              northSheetName: localCfg.northSheetName || 'WebNorth',
              southSheetName: localCfg.southSheetName || 'WebSouth',
            }).catch((err) => {
              console.warn('Promote local sheet link to Firestore notice:', err?.message);
            });
          }
        }
      },
      (err) => {
        const parsed = parseFirestoreErrorMessage(err);
        console.warn('Firestore source config sync notice:', parsed.message);
      }
    );

    return () => unsubSource();
  }, [firebaseUser, activeUserEmail]);

  // Automatically subscribe live to Cloud Firestore /jo_approvals when authenticated
  useEffect(() => {
    setFirestoreApprovals([]);
    if (!firebaseUser || !isFirebaseUserVerified(firebaseUser) || !isAuthorizedApproverEmail(activeUserEmail)) {
      return;
    }

    const unsubDb = subscribeJoApprovals(
      activeSpreadsheetId,
      (items) => {
        setFirestoreApprovals(items);
      },
      (err) => {
        const parsed = parseFirestoreErrorMessage(err);
        if (parsed.isPermissionDenied) {
          setErrorMessage(
            `Live database permission denied for ${parsed.email || activeUserEmail || 'current account'}. Verify Firestore security rules are published for jmerquiado@gmail.com, jmerquiado.apec@gmail.com, joshsombrero.apec@gmail.com, and jsombrero19@gmail.com.`
          );
        } else {
          setErrorMessage(`Live database sync notice: ${parsed.message}`);
        }
      }
    );

    return () => unsubDb();
  }, [firebaseUser, activeUserEmail, activeSpreadsheetId]);

  useEffect(() => {
    loadSyncedSheets(false);
    const interval = setInterval(() => {
      loadSyncedSheets(true, true);
    }, 20 * 1000);

    const handleFocusRefresh = () => {
      if (!isApprovingRef.current) {
        loadSyncedSheets(true, true);
      }
    };
    const handleVisibilityRefresh = () => {
      if (document.visibilityState === 'visible' && !isApprovingRef.current) {
        loadSyncedSheets(true, true);
      }
    };

    window.addEventListener('focus', handleFocusRefresh);
    document.addEventListener('visibilitychange', handleVisibilityRefresh);

    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', handleFocusRefresh);
      document.removeEventListener('visibilitychange', handleVisibilityRefresh);
    };
  }, [loadSyncedSheets]);

  // Reconcile live Firestore approvals with server cache and Google Sheets Column Q automatically
  useEffect(() => {
    if (!syncedData) return;
    const sheetScopedApprovals = firestoreApprovals.filter(
      (a) => a.spreadsheetId === activeSpreadsheetId
    );
    if (sheetScopedApprovals.length === 0) return;

    const sig = `${activeSpreadsheetId}|${hasGoogleSession ? 'oauth' : 'noauth'}|${
      syncedData.sourceConfig?.syncedViaApi ? 'api' : 'csv'
    }|${sheetScopedApprovals
      .map((a) => `${a.id}:${a.syncedToGoogleSheet ? 1 : 0}`)
      .sort()
      .join(',')}`;

    if (lastReconciledSigRef.current === sig) return;
    lastReconciledSigRef.current = sig;

    let cancelled = false;
    (async () => {
      try {
        const sheetRowsMap = new Map<string, SyncedJoRecord>();
        for (const r of [...syncedData.northJo, ...syncedData.southJo]) {
          if (r.joNo) {
            sheetRowsMap.set(`${r.region}::${r.joNo.trim().toUpperCase()}`, r);
          }
        }

        const clearedOnSheetItems: FirestoreJoApproval[] = [];
        const approvalsToReconcile: FirestoreJoApproval[] = [];

        for (const fsItem of sheetScopedApprovals) {
          const sheetRow = sheetRowsMap.get(
            `${fsItem.region}::${fsItem.joNo.trim().toUpperCase()}`
          );
          const updatedMs = fsItem.updatedAt ? fsItem.updatedAt.toMillis() : 0;
          const pastGraceWindow = Boolean(updatedMs) && Date.now() - updatedMs > 20000;

          if (
            syncedData.sourceConfig?.syncedViaApi &&
            fsItem.syncedToGoogleSheet &&
            sheetRow &&
            !isWebAppApproved(sheetRow) &&
            pastGraceWindow
          ) {
            clearedOnSheetItems.push(fsItem);
            continue;
          }

          approvalsToReconcile.push(fsItem);

          if (
            sheetRow &&
            sheetRow.webAppApprovalSynced &&
            isWebAppApproved(sheetRow) &&
            !fsItem.syncedToGoogleSheet
          ) {
            await markJoApprovalSheetSyncedInFirestore({
              spreadsheetId: activeSpreadsheetId,
              region: fsItem.region,
              joNo: fsItem.joNo,
              rowNumber: sheetRow.rowNumber,
              targetColumn: sheetRow.webAppApprovalCol || fsItem.targetColumn,
            });
          }
        }

        if (clearedOnSheetItems.length > 0 && canUseLiveFirestoreSync()) {
          for (const clearedItem of clearedOnSheetItems) {
            await removeJoApprovalFromFirestore(
              activeSpreadsheetId,
              clearedItem.region,
              clearedItem.joNo
            ).catch(() => {});
          }
        }

        if (approvalsToReconcile.length === 0) return;

        const res = await reconcileJoApprovalsWithServer(
          approvalsToReconcile.map((a) => ({
            spreadsheetId: a.spreadsheetId,
            region: a.region,
            joNo: a.joNo,
            rowNumber: a.rowNumber,
            targetColumn: a.targetColumn,
            approvedByName: a.approvedByName,
            syncedToGoogleSheet: a.syncedToGoogleSheet,
          })),
          getAccessToken()
        );
        if (cancelled) return;

        if (res.syncedCount > 0 && res.sheets) {
          setSyncedData(res.sheets);
        }

        if (res.syncedItems && res.syncedItems.length > 0 && canUseLiveFirestoreSync()) {
          for (const syncedItem of res.syncedItems) {
            const matchFs = firestoreApprovals.find(
              (f) =>
                f.region === syncedItem.region &&
                f.joNo.trim().toUpperCase() === syncedItem.joNo.trim().toUpperCase() &&
                !f.syncedToGoogleSheet
            );
            if (matchFs) {
              await markJoApprovalSheetSyncedInFirestore({
                spreadsheetId: activeSpreadsheetId,
                region: syncedItem.region,
                joNo: syncedItem.joNo,
                rowNumber: syncedItem.rowNumber || matchFs.rowNumber,
                targetColumn: syncedItem.targetColumn || matchFs.targetColumn,
              });
            }
          }
        }
      } catch (err) {
        console.warn('Background Firestore approval reconciliation notice:', err);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [syncedData, firestoreApprovals, hasGoogleSession, activeSpreadsheetId]);

  const firestoreApprovalMap = useMemo(() => {
    const map = new Map<string, FirestoreJoApproval>();
    for (const item of firestoreApprovals) {
      map.set(`${item.region}::${item.joNo.trim().toUpperCase()}`, item);
    }
    return map;
  }, [firestoreApprovals]);

  // Merge live Cloud Firestore approvals cleanly on top of sheet rows so updates reflect immediately
  const mergedSyncedData = useMemo(() => {
    if (!syncedData) return null;
    if (firestoreApprovalMap.size === 0) return syncedData;

    const mergeRecord = (rec: SyncedJoRecord): SyncedJoRecord => {
      const fsItem = firestoreApprovalMap.get(
        `${rec.region}::${rec.joNo.trim().toUpperCase()}`
      );
      if (!fsItem) return rec;
      const updatedMs = fsItem.updatedAt ? fsItem.updatedAt.toMillis() : 0;
      const pastGraceWindow = Boolean(updatedMs) && Date.now() - updatedMs > 20000;
      if (
        syncedData.sourceConfig?.syncedViaApi &&
        fsItem.syncedToGoogleSheet &&
        !isWebAppApproved(rec) &&
        pastGraceWindow
      ) {
        return rec;
      }
      const alreadyInSheet =
        isWebAppApproved(rec) && rec.webAppApprovalSynced !== false;
      return {
        ...rec,
        webAppApproval: 'APPROVED',
        webAppApprovalCol: fsItem.targetColumn || rec.webAppApprovalCol || 'Q',
        webAppApprovalSynced: alreadyInSheet || Boolean(fsItem.syncedToGoogleSheet),
      };
    };

    const northJo = syncedData.northJo.map(mergeRecord);
    const southJo = syncedData.southJo.map(mergeRecord);
    return {
      ...syncedData,
      northJo,
      southJo,
      records: [...northJo, ...southJo],
    };
  }, [syncedData, firestoreApprovalMap]);

  // Keep open drilldown modal synced whenever live Firestore or Google Sheet updates
  useEffect(() => {
    if (!previewingSyncedJo || !mergedSyncedData) return;
    const pool =
      previewingSyncedJo.region === 'NorthJO'
        ? mergedSyncedData.northJo
        : mergedSyncedData.southJo;
    const updated = pool.find(
      (r) =>
        r.id === previewingSyncedJo.id ||
        (r.joNo &&
          previewingSyncedJo.joNo &&
          r.joNo.trim().toUpperCase() === previewingSyncedJo.joNo.trim().toUpperCase())
    );
    if (updated) {
      setPreviewingSyncedJo(updated);
    }
  }, [
    mergedSyncedData,
    previewingSyncedJo?.id,
    previewingSyncedJo?.joNo,
    previewingSyncedJo?.region,
  ]);

  const northSheetLabel =
    mergedSyncedData?.sourceConfig?.matchedNorthSheet ||
    mergedSyncedData?.sourceConfig?.northSheetName ||
    'WebNorth';
  const southSheetLabel =
    mergedSyncedData?.sourceConfig?.matchedSouthSheet ||
    mergedSyncedData?.sourceConfig?.southSheetName ||
    'WebSouth';
  const activeSheetLabel = regionTab === 'NorthJO' ? northSheetLabel : southSheetLabel;

  const allSyncedJoRecords = useMemo(() => {
    if (!mergedSyncedData) return [];
    return [...mergedSyncedData.northJo, ...mergedSyncedData.southJo];
  }, [mergedSyncedData]);

  const regionRecords = useMemo(() => {
    if (!mergedSyncedData) return [];
    return regionTab === 'NorthJO' ? mergedSyncedData.northJo : mergedSyncedData.southJo;
  }, [mergedSyncedData, regionTab]);

  // Distinct filter options for Project, Contractor and Engr. Otan Approval
  const projectOptions = useMemo(() => {
    const map = new Map<string, string>();
    regionRecords.forEach((r) => {
      const key = (r.projectName || r.site || '').trim();
      if (!key) return;
      const label =
        r.site && r.projectName && r.projectName.toUpperCase() !== r.site.toUpperCase()
          ? `${r.projectName} (${r.site})`
          : key;
      if (!map.has(key)) map.set(key, label);
    });
    return Array.from(map.entries())
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [regionRecords]);

  const contractorOptions = useMemo(() => {
    const set = new Set<string>();
    regionRecords.forEach((r) => {
      const name = (r.contractor || '').trim();
      if (name) set.add(name);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [regionRecords]);

  const approvalOptions = useMemo(() => {
    const set = new Set<string>();
    regionRecords.forEach((r) => {
      set.add(normalizeApprovalLabel(r.engrOtanApproval));
    });
    return Array.from(set).sort((a, b) => {
      if (a.toUpperCase() === 'APPROVED') return -1;
      if (b.toUpperCase() === 'APPROVED') return 1;
      if (a === 'Pending') return 1;
      if (b === 'Pending') return -1;
      return a.localeCompare(b);
    });
  }, [regionRecords]);

  const projectLabelMap = useMemo(() => {
    const map: Record<string, string> = {};
    projectOptions.forEach((o) => {
      map[o.value] = o.label;
    });
    return map;
  }, [projectOptions]);

  const filteredRecords = useMemo(() => {
    const selectedProjects = new Set(parseMultiFilter(projectFilter));
    const selectedContractors = new Set(parseMultiFilter(contractorFilter));
    const selectedApprovals = new Set(parseMultiFilter(approvalFilter));

    return regionRecords.filter((r) => {
      if (selectedProjects.size > 0) {
        const key = (r.projectName || r.site || '').trim();
        if (!selectedProjects.has(key)) return false;
      }
      if (selectedContractors.size > 0) {
        const contractor = (r.contractor || '').trim();
        if (!selectedContractors.has(contractor)) return false;
      }
      if (selectedApprovals.size > 0) {
        const label = normalizeApprovalLabel(r.engrOtanApproval);
        if (!selectedApprovals.has(label)) return false;
      }
      return true;
    });
  }, [regionRecords, projectFilter, contractorFilter, approvalFilter]);

  const hasActiveFilters =
    projectFilter !== '' || contractorFilter !== '' || approvalFilter !== '';

  // Summary KPIs: Total JO, Total Approved JO, Total 100%, Total Units, Total Energized + Filtered Site count
  const activeKpis = useMemo(() => {
    let totalApprovedJos = 0;
    let total100 = 0;
    let totalUnits = 0;
    let totalEnergized = 0;
    let totalOngoing = 0;
    const distinctSites = new Set<string>();

    for (const r of filteredRecords) {
      if (isRecordApproved(r)) totalApprovedJos++;
      if (isRecord100Percent(r)) total100++;
      totalUnits += r.noOfUnits;
      totalEnergized += r.energized;
      totalOngoing += r.ongoing;
      const siteKey = (r.site || r.projectName || '').trim().toUpperCase();
      if (siteKey) distinctSites.add(siteKey);
    }

    const totalJos = filteredRecords.length;
    const totalFilteredSites = distinctSites.size;
    const pctApproved = totalJos > 0 ? Number(((totalApprovedJos / totalJos) * 100).toFixed(1)) : 0;
    const pct100 = totalJos > 0 ? Number(((total100 / totalJos) * 100).toFixed(1)) : 0;
    const pctEnergized = totalUnits > 0 ? Number(((totalEnergized / totalUnits) * 100).toFixed(1)) : 0;

    return {
      totalJos,
      totalApprovedJos,
      pctApproved,
      totalFilteredSites,
      total100,
      pct100,
      totalUnits,
      totalEnergized,
      totalOngoing,
      pctEnergized,
    };
  }, [filteredRecords]);

  const resetApprovalPasswordState = () => {
    setIsPromptingPassword(false);
    setApprovalPasswordInput('');
    setVerifiedApprovalPassword('');
    setShowApprovalPassword(false);
    setIsVerifyingPassword(false);
    setPasswordError(null);
  };

  const openDrilldown = (rec: SyncedJoRecord) => {
    setPreviewingSyncedJo(rec);
    resetApprovalPasswordState();
    setIsConfirmingApprove(false);
    setIsConfirmingUnapprove(false);
    setNeedsSheetConsentRetry(false);
    setModalError(null);
    setModalSheetNotice(null);
  };

  const closeDrilldown = () => {
    setPreviewingSyncedJo(null);
    resetApprovalPasswordState();
    setIsConfirmingApprove(false);
    setIsConfirmingUnapprove(false);
    setNeedsSheetConsentRetry(false);
    setModalError(null);
    setModalSheetNotice(null);
  };

  const handleStartApproveFlow = () => {
    setModalError(null);
    setModalSheetNotice(null);
    setNeedsSheetConsentRetry(false);
    setIsConfirmingUnapprove(false);
    setIsConfirmingApprove(false);
    setApprovalPasswordInput('');
    setVerifiedApprovalPassword('');
    setShowApprovalPassword(false);
    setPasswordError(null);
    setIsPromptingPassword(true);
  };

  const handleVerifyApprovalPassword = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmed = approvalPasswordInput;
    if (!trimmed.trim()) {
      setPasswordError('Please enter the approval password.');
      return;
    }
    setIsVerifyingPassword(true);
    setPasswordError(null);
    try {
      await verifyJoApprovalPassword(trimmed);
      setVerifiedApprovalPassword(trimmed);
      setApprovalPasswordInput('');
      setShowApprovalPassword(false);
      setIsPromptingPassword(false);
      setIsConfirmingApprove(true);
    } catch (err: any) {
      setPasswordError(err?.message || 'Incorrect approval password.');
    } finally {
      setIsVerifyingPassword(false);
    }
  };

  const handleStartRemoveApproveFlow = () => {
    setModalError(null);
    setModalSheetNotice(null);
    setNeedsSheetConsentRetry(false);
    resetApprovalPasswordState();
    setIsConfirmingApprove(false);
    setIsConfirmingUnapprove(true);
  };

  const handleManualSheetRefresh = async () => {
    setIsRefreshingSheet(true);
    setErrorMessage(null);
    try {
      const token = getAccessToken();
      await loadSyncedSheets(true, true, token);
      const sheetScopedApprovals = firestoreApprovals.filter(
        (a) => a.spreadsheetId === activeSpreadsheetId
      );
      if (sheetScopedApprovals.length > 0 || (mergedSyncedData?.sourceConfig?.pendingSheetSyncCount || 0) > 0) {
        const res = await reconcileJoApprovalsWithServer(
          sheetScopedApprovals.map((a) => ({
            spreadsheetId: a.spreadsheetId,
            region: a.region,
            joNo: a.joNo,
            rowNumber: a.rowNumber,
            targetColumn: a.targetColumn,
            approvedByName: a.approvedByName,
            syncedToGoogleSheet: a.syncedToGoogleSheet,
          })),
          token
        );
        if (res.sheets) setSyncedData(res.sheets);
        if (res.syncedItems && res.syncedItems.length > 0 && canUseLiveFirestoreSync()) {
          for (const syncedItem of res.syncedItems) {
            const matchFs = sheetScopedApprovals.find(
              (f) =>
                f.region === syncedItem.region &&
                f.joNo.trim().toUpperCase() === syncedItem.joNo.trim().toUpperCase() &&
                !f.syncedToGoogleSheet
            );
            if (matchFs) {
              await markJoApprovalSheetSyncedInFirestore({
                spreadsheetId: activeSpreadsheetId,
                region: syncedItem.region,
                joNo: syncedItem.joNo,
                rowNumber: syncedItem.rowNumber || matchFs.rowNumber,
                targetColumn: syncedItem.targetColumn || matchFs.targetColumn,
              });
            }
          }
        }
        if (res.failedCount > 0 && res.lastError) {
          setErrorMessage(res.lastError);
          return;
        }
      }
      showToast('Synced latest rows and live database approvals with Google Sheets.');
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to sync with Google Sheets.');
    } finally {
      setIsRefreshingSheet(false);
    }
  };

  const handleConnectAutoDatabase = async (forceConsent = false) => {
    setIsConnectingDb(true);
    setErrorMessage(null);
    setUnauthorizedAppUrl(null);
    try {
      const needsAccountSwitch = Boolean(
        activeUserEmail && !isAuthorizedApproverEmail(activeUserEmail)
      );
      const res = await googleSignIn(forceConsent, needsAccountSwitch);
      if (res?.accessToken) {
        setHasGoogleSession(true);
        const signedInEmail = getFirebaseUserEmail(res.user);
        if (signedInEmail && !isAuthorizedApproverEmail(signedInEmail)) {
          setErrorMessage(
            `Signed in as ${signedInEmail}, which is not authorized for live database sync. Please switch to jmerquiado@gmail.com, jmerquiado.apec@gmail.com, joshsombrero.apec@gmail.com, or jsombrero19@gmail.com.`
          );
          return;
        }

        await loadSyncedSheets(true, true, res.accessToken);
        const sheetScopedApprovals = firestoreApprovals.filter(
          (a) => a.spreadsheetId === activeSpreadsheetId
        );
        const pendingRes = await syncPendingJoApprovals(
          res.accessToken,
          sheetScopedApprovals.map((a) => ({
            spreadsheetId: a.spreadsheetId,
            region: a.region,
            joNo: a.joNo,
            rowNumber: a.rowNumber,
            targetColumn: a.targetColumn,
            approvedByName: a.approvedByName,
            syncedToGoogleSheet: a.syncedToGoogleSheet,
          }))
        );
        if (pendingRes.sheets) {
          setSyncedData(pendingRes.sheets);
        }
        if (pendingRes.syncedCount > 0 && canUseLiveFirestoreSync()) {
          for (const fsItem of sheetScopedApprovals) {
            if (!fsItem.syncedToGoogleSheet) {
              await markJoApprovalSheetSyncedInFirestore({
                spreadsheetId: activeSpreadsheetId,
                region: fsItem.region,
                joNo: fsItem.joNo,
                rowNumber: fsItem.rowNumber,
                targetColumn: fsItem.targetColumn,
              });
            }
          }
        }
        if (pendingRes.failedCount > 0 && pendingRes.lastError) {
          setErrorMessage(pendingRes.lastError);
          return;
        }
        showToast(
          pendingRes.syncedCount > 0
            ? `Google Sheets & live database connected — synced ${pendingRes.syncedCount} pending approval(s) to Column Q.`
            : 'Live database & Google Sheet sync connected.'
        );
      }
    } catch (err: any) {
      const parsed = parseFirestoreErrorMessage(err);
      setErrorMessage(parsed.message || 'Google Sign-In could not be completed.');
      setUnauthorizedAppUrl(
        typeof err?.authorizedAppUrl === 'string' && err.authorizedAppUrl
          ? err.authorizedAppUrl
          : null
      );
    } finally {
      setIsConnectingDb(false);
    }
  };

  const handleSaveOneTimeSheetLink = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const rawLink = sheetLinkInput.trim();
    const parsedId = extractSpreadsheetIdFromLink(rawLink);
    if (!parsedId) {
      setSheetLinkError(
        'Please paste a valid Google Sheets link (e.g. https://docs.google.com/spreadsheets/d/...).'
      );
      return;
    }

    setIsSavingSheetLink(true);
    setSheetLinkError(null);
    setUnauthorizedAppUrl(null);
    try {
      let token = getAccessToken();
      let updated: SyncedJoSheetsResponse;
      try {
        updated = await updateJoDataSource(rawLink, 'WebNorth', 'WebSouth', token);
      } catch (firstErr: any) {
        if (firstErr?.needsAuth) {
          const signInRes = await googleSignIn(false);
          if (!signInRes?.accessToken) {
            throw new Error('Google sign-in was cancelled before accessing this private sheet.');
          }
          token = signInRes.accessToken;
          setHasGoogleSession(true);
          updated = await updateJoDataSource(rawLink, 'WebNorth', 'WebSouth', token);
        } else {
          throw firstErr;
        }
      }

      const resolvedNorth =
        updated.sourceConfig?.matchedNorthSheet ||
        updated.sourceConfig?.northSheetName ||
        'WebNorth';
      const resolvedSouth =
        updated.sourceConfig?.matchedSouthSheet ||
        updated.sourceConfig?.southSheetName ||
        'WebSouth';
      const resolvedUrl =
        updated.sourceConfig?.spreadsheetUrl ||
        (/^https?:\/\//i.test(rawLink) ? rawLink : buildSheetUrlFromId(updated.spreadsheetId));

      const savedLocal = writeLocalSavedJoSource({
        spreadsheetId: updated.spreadsheetId,
        spreadsheetUrl: resolvedUrl,
        northSheetName: resolvedNorth,
        southSheetName: resolvedSouth,
      });
      restoredSourceIdRef.current = updated.spreadsheetId;
      setSavedLocalSource(savedLocal);
      setSheetLinkInput(savedLocal.spreadsheetUrl);
      setIsEditingSheetLink(false);
      setSyncedData(updated);
      setErrorMessage(null);

      let syncedCloudConfig = false;
      let cloudLinkWarning: string | null = null;
      if (canUseLiveFirestoreSync()) {
        try {
          await saveJoSourceConfigToFirestore({
            spreadsheetId: updated.spreadsheetId,
            spreadsheetUrl: savedLocal.spreadsheetUrl,
            northSheetName: resolvedNorth,
            southSheetName: resolvedSouth,
          });
          syncedCloudConfig = true;
        } catch (cloudErr: any) {
          const parsed = parseFirestoreErrorMessage(cloudErr);
          cloudLinkWarning = parsed.isPermissionDenied
            ? `Saved link locally, but cloud DB rules blocked /app_config/jo_source for ${parsed.email || activeUserEmail || 'this account'}.`
            : parsed.message;
        }
      }

      if (cloudLinkWarning) {
        setErrorMessage(cloudLinkWarning);
      }
      showToast(
        syncedCloudConfig
          ? 'Google Sheet link saved permanently (cloud + local) — no need to enter it again.'
          : 'Google Sheet link saved — no need to enter it again when you reopen this page.'
      );
    } catch (err: any) {
      setSheetLinkError(err?.message || 'Failed to save Google Sheet link.');
      if (typeof err?.authorizedAppUrl === 'string' && err.authorizedAppUrl) {
        setUnauthorizedAppUrl(err.authorizedAppUrl);
      }
    } finally {
      setIsSavingSheetLink(false);
    }
  };

  const handleConfirmApprove = async (forceConsentPopup = false) => {
    if (!previewingSyncedJo) return;
    let token = getAccessToken();
    const currentEmail = getCurrentUserEmail();

    isApprovingRef.current = true;
    setIsApproving(true);
    setModalError(null);
    setModalSheetNotice(null);
    setUnauthorizedAppUrl(null);
    let signInWarning: string | null = null;
    try {
      const serverCanWriteSheet = Boolean(
        mergedSyncedData?.sourceConfig?.sheetWriteConfigured
      );
      const needsAccountSwitch = Boolean(
        currentEmail && !isAuthorizedApproverEmail(currentEmail)
      );

      // Obtain Google Sheets / Firebase Auth session when needed for live DB & Sheet sync
      if (
        forceConsentPopup ||
        (!token && !serverCanWriteSheet) ||
        !canUseLiveFirestoreSync()
      ) {
        try {
          const signInRes = await googleSignIn(
            forceConsentPopup,
            needsAccountSwitch
          );
          if (signInRes?.accessToken) {
            token = signInRes.accessToken;
            setHasGoogleSession(true);
          } else {
            signInWarning =
              'Google sign-in popup was closed before completing authorization.';
          }
        } catch (signInErr: any) {
          signInWarning =
            signInErr?.message || 'Google sign-in did not complete.';
          if (
            typeof signInErr?.authorizedAppUrl === 'string' &&
            signInErr.authorizedAppUrl
          ) {
            setUnauthorizedAppUrl(signInErr.authorizedAppUrl);
          }
          if (forceConsentPopup) {
            setModalError(signInWarning);
            return;
          }
        }
      }

      const signedInUser = auth.currentUser;
      const activeEmail = (
        getFirebaseUserEmail(signedInUser) ||
        getCurrentUserEmail() ||
        currentEmail ||
        ''
      )
        .trim()
        .toLowerCase();

      const result = await approveSyncedJoRecord(
        previewingSyncedJo.region,
        previewingSyncedJo.joNo,
        previewingSyncedJo.rowNumber,
        token,
        activeEmail,
        verifiedApprovalPassword
      );

      if (result.sheets) {
        setSyncedData(result.sheets);
      }

      const targetCol =
        result.targetColumn || getApprovalTargetCol(previewingSyncedJo);
      const isSyncedToSheet = result.syncedToGoogleSheet === true;
      const resolvedRowNumber = Math.max(
        1,
        Math.floor(
          Number(result.updatedRecord?.rowNumber || previewingSyncedJo.rowNumber || 1)
        )
      );
      const targetSpreadsheetId =
        result.sheets?.spreadsheetId || activeSpreadsheetId;
      const approverName = (
        signedInUser?.displayName ||
        (activeEmail ? activeEmail.split('@')[0] : '') ||
        'Authorized Approver'
      )
        .trim()
        .slice(0, 120);

      // Sync live to Cloud Firestore whenever authenticated as an authorized approver
      let syncedToLiveDb = false;
      let dbSyncError: string | null = null;
      if (canUseLiveFirestoreSync()) {
        try {
          syncedToLiveDb = await saveJoApprovalToFirestore({
            spreadsheetId: targetSpreadsheetId,
            region: previewingSyncedJo.region,
            joNo: previewingSyncedJo.joNo,
            rowNumber: resolvedRowNumber,
            targetColumn: targetCol,
            approvedByName: approverName,
            syncedToGoogleSheet: isSyncedToSheet,
          });
        } catch (dbErr: any) {
          const parsed = parseFirestoreErrorMessage(dbErr);
          dbSyncError = parsed.isPermissionDenied
            ? `Database write blocked for ${parsed.email || activeEmail || 'current account'} (Missing or insufficient permissions). Ensure Firestore security rules are deployed on the active Firebase project for jmerquiado@gmail.com, jmerquiado.apec@gmail.com, joshsombrero.apec@gmail.com, and jsombrero19@gmail.com.`
            : parsed.message;
        }
      } else if (activeEmail && !isAuthorizedApproverEmail(activeEmail)) {
        dbSyncError = `Signed in as "${activeEmail}", which is not in the authorized approvers list. Switch to jmerquiado@gmail.com, jmerquiado.apec@gmail.com, joshsombrero.apec@gmail.com, or jsombrero19@gmail.com to sync approvals to the live database.`;
      } else {
        dbSyncError =
          signInWarning ||
          'Sign in with an authorized Google account (jmerquiado@gmail.com, jmerquiado.apec@gmail.com, joshsombrero.apec@gmail.com, or jsombrero19@gmail.com) to sync approvals live to the database.';
      }

      if (result.updatedRecord) {
        setPreviewingSyncedJo(result.updatedRecord);
      } else {
        setPreviewingSyncedJo((prev) =>
          prev
            ? {
                ...prev,
                webAppApproval: 'APPROVED',
                webAppApprovalCol: targetCol,
                webAppApprovalSynced: isSyncedToSheet,
              }
            : null
        );
      }

      setIsConfirmingApprove(false);
      setVerifiedApprovalPassword('');

      const recSheetLabel =
        previewingSyncedJo.region === 'NorthJO' ? northSheetLabel : southSheetLabel;
      const approverLabel = result.approvedBy || activeEmail || approverName;

      if (result.needsConsent) {
        clearAccessToken();
        setHasGoogleSession(false);
      }
      setNeedsSheetConsentRetry(
        Boolean(!isSyncedToSheet && (result.needsAuth || result.needsConsent || signInWarning))
      );

      if (dbSyncError) {
        setModalError(dbSyncError);
        setModalSheetNotice(null);
        showToast(
          isSyncedToSheet
            ? `${previewingSyncedJo.joNo} synced to Google Sheet Column ${targetCol}, but live database sync needs attention.`
            : `${previewingSyncedJo.joNo} approved locally — live database sync needs attention.`
        );
      } else if (isSyncedToSheet) {
        setNeedsSheetConsentRetry(false);
        setModalError(null);
        setModalSheetNotice(null);
        showToast(
          `${previewingSyncedJo.joNo} approved (${approverLabel}) — synced live to database & Google Sheet Column ${targetCol} (${recSheetLabel}).`
        );
      } else {
        setModalError(null);
        setModalSheetNotice(
          result.sheetSyncError ||
            signInWarning ||
            `Approval synced live to the database. Click "Sync to Sheet" above to write Column ${targetCol} in ${recSheetLabel}.`
        );
        showToast(
          `${previewingSyncedJo.joNo} approved (${approverLabel}) & synced live to database — click "Sync to Sheet" to update Column ${targetCol}.`
        );
      }
    } catch (err: any) {
      setModalError(err?.message || 'Failed to approve Job Order.');
      if (typeof err?.authorizedAppUrl === 'string' && err.authorizedAppUrl) {
        setUnauthorizedAppUrl(err.authorizedAppUrl);
      }
    } finally {
      isApprovingRef.current = false;
      setIsApproving(false);
    }
  };

  const handleSyncApprovedRecordToSheet = async (forceConsentPopup = false) => {
    if (!previewingSyncedJo) return;
    isApprovingRef.current = true;
    setIsApproving(true);
    setModalError(null);
    setModalSheetNotice(null);
    setUnauthorizedAppUrl(null);
    try {
      let token = getAccessToken();
      if (!token || forceConsentPopup) {
        const signInRes = await googleSignIn(forceConsentPopup);
        if (!signInRes?.accessToken) {
          setNeedsSheetConsentRetry(true);
          setModalError(
            'Google sign-in was cancelled before granting spreadsheet write access. Click "Sync to Sheet" and complete sign-in.'
          );
          return;
        }
        token = signInRes.accessToken;
        setHasGoogleSession(true);
      }

      const targetCol = getApprovalTargetCol(previewingSyncedJo);
      const syncRes = await syncPendingJoApprovals(token, [
        {
          spreadsheetId: activeSpreadsheetId,
          region: previewingSyncedJo.region,
          joNo: previewingSyncedJo.joNo,
          rowNumber: previewingSyncedJo.rowNumber,
          targetColumn: targetCol,
          approvedByName:
            auth.currentUser?.displayName ||
            getCurrentUserEmail() ||
            'Authorized Approver',
          syncedToGoogleSheet: false,
        },
      ]);

      if (syncRes.sheets) {
        setSyncedData(syncRes.sheets);
      }

      if (syncRes.failedCount > 0 && syncRes.lastError) {
        const lower = syncRes.lastError.toLowerCase();
        if (lower.includes('insufficient') || lower.includes('scope')) {
          clearAccessToken();
          setHasGoogleSession(false);
          setNeedsSheetConsentRetry(true);
        }
        setModalError(syncRes.lastError);
        return;
      }

      if (canUseLiveFirestoreSync()) {
        await markJoApprovalSheetSyncedInFirestore({
          spreadsheetId: activeSpreadsheetId,
          region: previewingSyncedJo.region,
          joNo: previewingSyncedJo.joNo,
          rowNumber: previewingSyncedJo.rowNumber,
          targetColumn: targetCol,
        }).catch(() => {});
      }

      setNeedsSheetConsentRetry(false);
      setModalError(null);
      setModalSheetNotice(null);
      const recSheetLabel =
        previewingSyncedJo.region === 'NorthJO' ? northSheetLabel : southSheetLabel;
      showToast(
        `${previewingSyncedJo.joNo} synced directly to Google Sheet Column ${targetCol} (${recSheetLabel}).`
      );
    } catch (err: any) {
      setModalError(err?.message || 'Failed to push approval to Google Sheets.');
      if (typeof err?.authorizedAppUrl === 'string' && err.authorizedAppUrl) {
        setUnauthorizedAppUrl(err.authorizedAppUrl);
      }
    } finally {
      isApprovingRef.current = false;
      setIsApproving(false);
    }
  };

  const handleConfirmRemoveApproval = async (forceConsentPopup = false) => {
    if (!previewingSyncedJo) return;
    let token = getAccessToken();
    const currentEmail = getCurrentUserEmail();
    const isDbOnlyPending = previewingSyncedJo.webAppApprovalSynced !== true;

    isApprovingRef.current = true;
    setIsRemovingApproval(true);
    setModalError(null);
    setUnauthorizedAppUrl(null);
    try {
      if (forceConsentPopup) {
        const signInRes = await googleSignIn(true);
        if (!signInRes?.accessToken) {
          setNeedsSheetConsentRetry(true);
          setModalError(
            'Google sign-in popup was closed before completing authorization. Click "Authorize & Remove Approval" again and finish signing in.'
          );
          return;
        }
        token = signInRes.accessToken;
        setHasGoogleSession(true);
      }

      const result = await removeJoSheetApproval(
        previewingSyncedJo.region,
        previewingSyncedJo.joNo,
        previewingSyncedJo.rowNumber,
        token,
        currentEmail,
        isDbOnlyPending
      );

      if (canUseLiveFirestoreSync()) {
        try {
          await removeJoApprovalFromFirestore(
            result.sheets?.spreadsheetId || activeSpreadsheetId,
            previewingSyncedJo.region,
            previewingSyncedJo.joNo
          );
        } catch (dbErr: any) {
          console.warn('Firestore live unapprove notice:', dbErr?.message || dbErr);
        }
      }

      if (result.sheets) {
        setSyncedData(result.sheets);
      }

      const targetCol =
        result.targetColumn || getApprovalTargetCol(previewingSyncedJo);

      if (result.updatedRecord) {
        setPreviewingSyncedJo(result.updatedRecord);
      } else {
        setPreviewingSyncedJo((prev) =>
          prev
            ? {
                ...prev,
                webAppApproval: '',
                webAppApprovalCol: targetCol,
                webAppApprovalSynced: undefined,
              }
            : null
        );
      }

      setNeedsSheetConsentRetry(false);
      setIsConfirmingUnapprove(false);
      const recSheetLabel =
        previewingSyncedJo.region === 'NorthJO' ? northSheetLabel : southSheetLabel;
      showToast(
        `Removed approval for ${previewingSyncedJo.joNo} (${recSheetLabel}).`
      );
    } catch (err: any) {
      const lowerMsg = String(err?.message || '').toLowerCase();
      const isConsentError =
        Boolean(err?.needsConsent) ||
        (err?.status === 403 &&
          (lowerMsg.includes('insufficient') || lowerMsg.includes('scope')));

      if (typeof err?.authorizedAppUrl === 'string' && err.authorizedAppUrl) {
        setUnauthorizedAppUrl(err.authorizedAppUrl);
      }

      if (isConsentError) {
        clearAccessToken();
        setHasGoogleSession(false);
        setNeedsSheetConsentRetry(true);
        setModalError(
          'Google Sheets edit permission is required to clear Column Q. Click "Authorize & Remove Approval" below and allow spreadsheet editing.'
        );
      } else if (err?.needsAuth) {
        clearAccessToken();
        setHasGoogleSession(false);
        setNeedsSheetConsentRetry(true);
        setModalError(
          err?.message ||
            'Google authorization is required to clear Column Q. Click "Authorize & Remove Approval" below as jmerquiado@gmail.com, jmerquiado.apec@gmail.com, joshsombrero.apec@gmail.com, or jsombrero19@gmail.com.'
        );
      } else {
        setModalError(err?.message || 'Failed to remove Job Order approval.');
      }
    } finally {
      isApprovingRef.current = false;
      setIsRemovingApproval(false);
    }
  };

  const handleExportCsv = () => {
    const headers = [
      'Sheet',
      'JO NO',
      'SITE',
      'PROJECT',
      'CONTRACTOR',
      'BUDGET REF',
      'JO DATE',
      'DATE APPROVED',
      'CONTRACT REF',
      'NO OF UNITS',
      'ENERGIZED',
      'ONGOING',
      'PERCENTAGE',
      'DATE 100%',
      'TOTAL PENDING FOR OLD JO',
      'REMARKS',
      'JOSH VALIDATION',
      'ENGR OTAN APPROVAL',
      'WEB APP APPROVAL',
    ];
    const escape = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = filteredRecords.map((r) =>
      [
        r.region,
        r.joNo,
        r.site,
        r.projectName,
        r.contractor,
        r.budgetRef,
        r.joDate,
        r.dateApproved,
        r.contractRef,
        r.noOfUnits,
        r.energized,
        r.ongoing,
        `${r.percentage}%`,
        r.date100,
        r.totalPendingOldJo,
        r.remarks,
        r.joshValidation,
        r.engrOtanApproval,
        r.webAppApproval,
      ]
        .map(escape)
        .join(',')
    );
    const csv = [headers.map(escape).join(','), ...rows].join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `pwg_${regionTab.toLowerCase()}_${getTodayIso()}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const exportElementToPdf = async (element: HTMLElement | null, fileName: string) => {
    if (!element) return;
    setIsExportingPdf(true);
    try {
      const [{ default: jsPDF }, { default: html2canvas }] = await Promise.all([
        import('jspdf'),
        import('html2canvas-pro'),
      ]);

      const canvas = await html2canvas(element, {
        scale: 2,
        useCORS: true,
        backgroundColor: '#FFFFFF',
        logging: false,
      });

      const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
      const pageWidth = pdf.internal.pageSize.getWidth();
      const pageHeight = pdf.internal.pageSize.getHeight();
      const margin = 10;
      const printableW = pageWidth - margin * 2;
      const printableH = pageHeight - margin * 2;

      const imgW = printableW;
      const imgH = (canvas.height * imgW) / canvas.width;

      if (imgH <= printableH) {
        pdf.addImage(canvas.toDataURL('image/png'), 'PNG', margin, margin, imgW, imgH);
      } else {
        let remainingHeight = imgH;
        let positionY = 0;
        let pageIndex = 0;
        const pageSlicePx = Math.floor((printableH / imgH) * canvas.height);

        while (remainingHeight > 0 && pageIndex < 20) {
          if (pageIndex > 0) pdf.addPage();
          const sliceCanvas = document.createElement('canvas');
          const sliceH = Math.min(pageSlicePx, canvas.height - positionY);
          sliceCanvas.width = canvas.width;
          sliceCanvas.height = sliceH;
          const ctx = sliceCanvas.getContext('2d');
          if (ctx) {
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, sliceCanvas.width, sliceCanvas.height);
            ctx.drawImage(canvas, 0, positionY, canvas.width, sliceH, 0, 0, canvas.width, sliceH);
            const sliceMmH = (sliceH * imgW) / canvas.width;
            pdf.addImage(sliceCanvas.toDataURL('image/png'), 'PNG', margin, margin, imgW, sliceMmH);
          }
          positionY += pageSlicePx;
          remainingHeight -= printableH;
          pageIndex++;
        }
      }

      pdf.save(`${fileName.replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf`);
    } catch (err: any) {
      console.error('PDF generation failed:', err);
      setModalError(err.message || 'Failed to generate Job Order PDF.');
    } finally {
      setIsExportingPdf(false);
    }
  };

  const renderSyncedJoSummaryDocument = (rec: SyncedJoRecord) => {
    const recSheetLabel = rec.region === 'NorthJO' ? northSheetLabel : southSheetLabel;
    const recSiteKey = (rec.site || '').trim().toUpperCase();
    const recProjectKey = (rec.projectName || '').trim().toUpperCase();

    // Compute Total Units and Total Energized strictly from WebNorth & WebSouth records
    // matching the active Project and Contractor filters (or the opened JO's project when unfiltered).
    const selectedProjectKeys = parseMultiFilter(projectFilter);
    const hasProjectFilter = selectedProjectKeys.length > 0;
    const normalizedSelectedProjects = new Set(
      selectedProjectKeys.map((k) => k.trim().toUpperCase()).filter(Boolean)
    );

    const selectedContractorKeys = parseMultiFilter(contractorFilter);
    const hasContractorFilter = selectedContractorKeys.length > 0;
    const normalizedSelectedContractors = new Set(
      selectedContractorKeys.map((k) => k.trim().toUpperCase()).filter(Boolean)
    );

    const matchedJoRecords = allSyncedJoRecords.filter((r) => {
      const rSite = (r.site || '').trim().toUpperCase();
      const rProj = (r.projectName || '').trim().toUpperCase();
      const matchesProject = hasProjectFilter
        ? (rSite !== '' && normalizedSelectedProjects.has(rSite)) ||
          (rProj !== '' && normalizedSelectedProjects.has(rProj))
        : (recSiteKey !== '' && rSite === recSiteKey) ||
          (recProjectKey !== '' && rProj === recProjectKey);

      if (!matchesProject) return false;

      if (hasContractorFilter) {
        const rContractor = (r.contractor || '').trim().toUpperCase();
        if (!rContractor || !normalizedSelectedContractors.has(rContractor)) {
          return false;
        }
      }

      return true;
    });

    const scopeTotalUnits = matchedJoRecords.reduce((sum, r) => sum + r.noOfUnits, 0);
    const scopeTotalEnergized = matchedJoRecords.reduce((sum, r) => sum + r.energized, 0);
    const scopeJoCount = matchedJoRecords.length;
    const scopeEnergizedPct =
      scopeTotalUnits > 0 ? Number(((scopeTotalEnergized / scopeTotalUnits) * 100).toFixed(1)) : 0;

    const projectBadgeLabel = hasProjectFilter
      ? selectedProjectKeys.length === 1
        ? selectedProjectKeys[0]
        : `${selectedProjectKeys.length} Projects (${selectedProjectKeys.join(', ')})`
      : rec.site || rec.projectName || '—';

    const contractorBadgeSuffix = hasContractorFilter
      ? ` · ${
          selectedContractorKeys.length === 1
            ? selectedContractorKeys[0]
            : `${selectedContractorKeys.length} Contractors`
        }`
      : '';

    const scopeBadgeLabel = `${projectBadgeLabel}${contractorBadgeSuffix}`;

    const scopeSubtext = `${scopeJoCount} JO${scopeJoCount === 1 ? '' : 's'} in ${northSheetLabel} & ${southSheetLabel}`;

    return (
      <div className="bg-white text-slate-900 p-5 sm:p-7 space-y-5 text-xs">
        {/* Document Header */}
        <div className="flex items-start justify-between gap-4 pb-4 border-b-2 border-slate-900">
          <div className="flex items-center gap-3">
            <img
              src="/assets/aistudio/image_9ffff062.png"
              alt="Power-Water Group"
              referrerPolicy="no-referrer"
              className="w-11 h-11 rounded-lg object-contain bg-slate-900 p-1 shrink-0"
            />
            <div>
              <p className="text-[11px] font-bold text-slate-500 tracking-wide">Power-Water Group</p>
              <h3 className="text-lg font-extrabold text-slate-900 tracking-tight leading-tight">
                Job Order Record Summary
              </h3>
              <p className="text-[11px] text-slate-600">
                JO-CONTRACT CREATION · {recSheetLabel} (Row {rec.rowNumber})
              </p>
            </div>
          </div>
          <div className="text-right shrink-0">
            <p className="text-[11px] text-slate-500 font-medium">Job Order No.</p>
            <p className="text-base font-extrabold font-mono tabular-nums text-[#2563EB]">
              {rec.joNo || '—'}
            </p>
            <p className="text-[11px] text-slate-600 font-mono tabular-nums mt-0.5">
              JO Date: {rec.joDate || '—'}
            </p>
          </div>
        </div>

        {/* Section 1: Job Order Details */}
        <div className="rounded-xl bg-slate-50/80 border border-slate-200 p-4 space-y-3">
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Job Order Details
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-x-5 gap-y-3">
            <div>
              <span className="text-[11px] text-slate-500 block">Site / Project</span>
              <span className="font-bold text-slate-900">
                {rec.site}
                {rec.projectName && rec.projectName.toUpperCase() !== recSiteKey
                  ? ` · ${rec.projectName}`
                  : ''}
              </span>
            </div>
            <div>
              <span className="text-[11px] text-slate-500 block">Contractor</span>
              <span className="font-bold text-slate-900">{rec.contractor || '—'}</span>
            </div>
            <div>
              <span className="text-[11px] text-slate-500 block">Budget Reference</span>
              <span className="font-mono font-semibold text-slate-800">{rec.budgetRef || '—'}</span>
            </div>
            <div>
              <span className="text-[11px] text-slate-500 block">Contract Reference</span>
              <span className="font-mono font-semibold text-slate-800">{rec.contractRef || '—'}</span>
            </div>
            <div>
              <span className="text-[11px] text-slate-500 block">Date Approved</span>
              <span className="font-mono font-semibold text-slate-800">{rec.dateApproved || 'Pending'}</span>
            </div>
            <div>
              <span className="text-[11px] text-slate-500 block">Date 100% Completed</span>
              <span className="font-mono font-semibold text-slate-800">{rec.date100 || '—'}</span>
            </div>
          </div>
        </div>

        {/* Section 2: Job Order Unit Progress */}
        <div className="space-y-2">
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
            Job Order Progress
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-center">
              <span className="text-[10px] font-medium text-slate-500 block">No. of Units</span>
              <span className="text-lg font-extrabold font-mono tabular-nums text-slate-900 mt-0.5 block">
                {rec.noOfUnits.toLocaleString()}
              </span>
            </div>
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-center">
              <span className="text-[10px] font-medium text-slate-500 block">Energized</span>
              <span className="text-lg font-extrabold font-mono tabular-nums text-emerald-700 mt-0.5 block">
                {rec.energized.toLocaleString()}
              </span>
            </div>
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-center">
              <span className="text-[10px] font-medium text-slate-500 block">Ongoing</span>
              <span className="text-lg font-extrabold font-mono tabular-nums text-amber-700 mt-0.5 block">
                {rec.ongoing.toLocaleString()}
              </span>
            </div>
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-center">
              <span className="text-[10px] font-medium text-slate-500 block">Completion</span>
              <span className="text-lg font-extrabold font-mono tabular-nums text-[#2563EB] mt-0.5 block">
                {rec.percentage}%
              </span>
            </div>
          </div>
        </div>

        {/* Section 3: Pre-Approval Summary (Top) + Approval Status (Bottom) */}
        <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-4">
          {/* Top of Approval Status: Project Filter Total Units & Total Energized (WebNorth & WebSouth) + Pending Old JO */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                Project Summary ({northSheetLabel} &amp; {southSheetLabel}) &amp; Pending Old JO
              </p>
              <span className="text-[10px] font-semibold text-slate-500 font-mono">
                {scopeBadgeLabel}
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="px-3.5 py-3 rounded-lg bg-white border border-slate-200">
                <span className="text-[10px] font-semibold text-slate-500 block">
                  {hasProjectFilter
                    ? hasContractorFilter
                      ? 'Total Units (Filtered Project & Contractor)'
                      : 'Total Units (Filtered Project)'
                    : hasContractorFilter
                      ? 'Total Units (Project · Filtered Contractor)'
                      : 'Total Units (Project)'}
                </span>
                <span className="text-xl font-extrabold font-mono tabular-nums text-[#1E293B] mt-0.5 block">
                  {scopeTotalUnits.toLocaleString()}
                </span>
                <span className="text-[10px] text-slate-500 font-mono tabular-nums mt-0.5 block">
                  {scopeSubtext}
                </span>
              </div>

              <div className="px-3.5 py-3 rounded-lg bg-white border border-emerald-200/90">
                <span className="text-[10px] font-semibold text-slate-500 block">
                  {hasProjectFilter
                    ? hasContractorFilter
                      ? 'Total Energized (Filtered Project & Contractor)'
                      : 'Total Energized (Filtered Project)'
                    : hasContractorFilter
                      ? 'Total Energized (Project · Filtered Contractor)'
                      : 'Total Energized (Project)'}
                </span>
                <span className="text-xl font-extrabold font-mono tabular-nums text-emerald-700 mt-0.5 block">
                  {scopeTotalEnergized.toLocaleString()}
                </span>
                <span className="text-[10px] text-slate-500 font-mono tabular-nums mt-0.5 block">
                  {scopeEnergizedPct}% of {scopeTotalUnits.toLocaleString()} units energized
                </span>
              </div>

              <div className="px-3.5 py-3 rounded-lg bg-white border border-amber-200/90">
                <span className="text-[10px] font-semibold text-slate-500 block">
                  Pending Old JO
                </span>
                <span
                  className={`text-xl font-extrabold font-mono tabular-nums mt-0.5 block ${
                    rec.totalPendingOldJo > 0 ? 'text-amber-700' : 'text-slate-800'
                  }`}
                >
                  {rec.totalPendingOldJo.toLocaleString()}
                </span>
                <span className="text-[10px] text-slate-500 font-mono tabular-nums mt-0.5 block">
                  Site {rec.site || '—'} backlog
                </span>
              </div>
            </div>
          </div>

          {/* Approval Status */}
          <div className="pt-3.5 border-t border-slate-200 space-y-2.5">
            <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
              Approval Status
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="px-3.5 py-2.5 rounded-lg bg-white border border-slate-200">
                <span className="text-[10px] font-medium text-slate-500 block mb-1">
                  Josh Validation
                </span>
                <span className={`text-xs ${getValidationTextClass(rec.joshValidation)}`}>
                  {rec.joshValidation || 'Pending Validation'}
                </span>
              </div>
              <div className="px-3.5 py-2.5 rounded-lg bg-white border border-slate-200">
                <span className="text-[10px] font-medium text-slate-500 block mb-1">
                  Engr. Otan Approval
                </span>
                <span className={`text-xs ${getApprovalTextClass(rec.engrOtanApproval)}`}>
                  {rec.engrOtanApproval || 'Pending Approval'}
                </span>
              </div>
              <div
                className={`px-3.5 py-2.5 rounded-lg bg-white border ${
                  isWebAppApproved(rec)
                    ? 'border-emerald-300 bg-emerald-50/40'
                    : 'border-slate-200'
                }`}
              >
                <span className="text-[10px] font-medium text-slate-500 block mb-1">
                  Web App Approval (Col {getApprovalTargetCol(rec)})
                </span>
                <span
                  className={`text-xs ${
                    isWebAppApproved(rec)
                      ? 'text-emerald-700 font-bold'
                      : 'text-slate-400 font-medium'
                  }`}
                >
                  {isWebAppApproved(rec)
                    ? rec.webAppApprovalSynced
                      ? rec.webAppApproval
                      : `${rec.webAppApproval} (Live DB)`
                    : 'Pending'}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Section 4: Remarks */}
        {rec.remarks && (
          <div className="rounded-xl bg-slate-50 border border-slate-200 p-3.5">
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 block mb-1">
              Remarks
            </span>
            <p className="text-slate-800 font-medium leading-relaxed">{rec.remarks}</p>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-5 pb-6">
      {/* Top Workspace Header */}
      <div className="p-5 rounded-2xl bg-[#1E293B] border border-[#CBD5E1]/20 text-white space-y-3.5">
        <div>
          <div className="flex items-center gap-2 text-xs text-slate-300 font-medium">
            <span>PWG Documentation</span>
            <span aria-hidden="true">/</span>
            <span className="text-[#38bdf8] font-semibold">JO Creation</span>
          </div>
          <h2 className="text-xl font-bold text-white tracking-tight mt-1">
            JO Creation
          </h2>
          <p className="text-xs text-slate-300 mt-1">
            Automatically synced with <strong>{northSheetLabel}</strong> ({mergedSyncedData?.northJo.length ?? 0}) and{' '}
            <strong>{southSheetLabel}</strong> ({mergedSyncedData?.southJo.length ?? 0}) from the connected Google Sheet.
          </p>
        </div>

        {/* One-Time Google Sheet Link Configuration */}
        <div className="pt-3 border-t border-slate-700/80">
          {!isEditingSheetLink && hasSavedSheetLink ? (
            <div className="flex flex-wrap items-center justify-between gap-2.5 px-3 py-2 rounded-xl bg-[#0F172A] border border-slate-700/80">
              <div className="flex items-center gap-2 min-w-0">
                <Link2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span className="text-xs font-semibold text-emerald-300 shrink-0">
                  Saved Sheet Link:
                </span>
                <a
                  href={activeSavedSheetUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={activeSavedSheetUrl}
                  className="text-xs text-slate-200 hover:text-sky-300 underline truncate max-w-[260px] sm:max-w-[460px] inline-flex items-center gap-1"
                >
                  <span className="truncate">{activeSavedSheetUrl}</span>
                  <ExternalLink className="w-3 h-3 shrink-0" />
                </a>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSheetLinkInput(activeSavedSheetUrl);
                  setSheetLinkError(null);
                  setIsEditingSheetLink(true);
                }}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-xs font-semibold text-slate-200 cursor-pointer shrink-0"
              >
                <Pencil className="w-3 h-3" />
                <span>Change Link</span>
              </button>
            </div>
          ) : (
            <form onSubmit={handleSaveOneTimeSheetLink} className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="jo-one-time-sheet-link"
                  className="text-xs font-semibold text-slate-200 flex items-center gap-1.5"
                >
                  <Link2 className="w-3.5 h-3.5 text-[#38bdf8]" />
                  <span>Google Sheet Link for JO Approval (One-Time Setup)</span>
                </label>
                {hasSavedSheetLink && (
                  <button
                    type="button"
                    disabled={isSavingSheetLink}
                    onClick={() => {
                      setIsEditingSheetLink(false);
                      setSheetLinkError(null);
                    }}
                    className="text-[11px] font-semibold text-slate-300 hover:text-white underline cursor-pointer"
                  >
                    Cancel
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  id="jo-one-time-sheet-link"
                  type="text"
                  value={sheetLinkInput}
                  onChange={(e) => {
                    setSheetLinkInput(e.target.value);
                    if (sheetLinkError) setSheetLinkError(null);
                  }}
                  placeholder="Paste Google Sheets link (https://docs.google.com/spreadsheets/d/...)"
                  disabled={isSavingSheetLink}
                  className="flex-1 min-w-[240px] px-3 py-2 rounded-xl bg-[#0F172A] border border-slate-600 focus:border-[#38bdf8] focus:outline-none text-xs text-white placeholder:text-slate-400"
                />
                <button
                  type="submit"
                  disabled={isSavingSheetLink}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1d4ed8] text-white text-xs font-bold cursor-pointer disabled:opacity-60 whitespace-nowrap"
                >
                  {isSavingSheetLink ? (
                    <RotateCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  )}
                  <span>{isSavingSheetLink ? 'Saving Link...' : 'Save One-Time Link'}</span>
                </button>
              </div>

              {sheetLinkError && (
                <p className="text-xs text-rose-300 font-semibold flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>{sheetLinkError}</span>
                </p>
              )}
            </form>
          )}
        </div>
      </div>

      {/* Feedback Alerts */}
      {toastMessage && (
        <div className="px-4 py-3 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-900 text-xs font-semibold flex items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{toastMessage}</span>
          </span>
          <button
            type="button"
            onClick={() => setToastMessage(null)}
            className="text-emerald-700 hover:text-emerald-950 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {errorMessage && (
        <div className="px-4 py-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-900 text-xs font-semibold flex items-center justify-between gap-2">
          <span className="flex flex-wrap items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>{errorMessage}</span>
            {unauthorizedAppUrl && (
              <a
                href={unauthorizedAppUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="underline text-blue-700 hover:text-blue-900 font-bold"
              >
                Open Authorized App in New Tab
              </a>
            )}
          </span>
          <button
            type="button"
            onClick={() => {
              setErrorMessage(null);
              setUnauthorizedAppUrl(null);
            }}
            className="text-rose-700 hover:text-rose-950 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Summary KPI Strip: Total JO, Total Approved JO, Total 100%, Total Units, Total Energized */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3.5">
        <div className="p-4 rounded-xl bg-white border border-[#CBD5E1]">
          <span className="text-xs text-slate-500 font-medium block">Total JO</span>
          <span className="text-2xl font-extrabold font-mono tabular-nums text-[#1E293B] mt-1 block">
            {activeKpis.totalJos.toLocaleString()}
          </span>
          <span className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5 block">
            {activeSheetLabel} {hasActiveFilters ? `(of ${regionRecords.length})` : ''}
          </span>
        </div>

        <div className="p-4 rounded-xl bg-white border border-[#CBD5E1]">
          <span className="text-xs text-slate-500 font-medium block">Total Approved JO</span>
          <span className="text-2xl font-extrabold font-mono tabular-nums text-emerald-700 mt-1 block">
            {activeKpis.totalApprovedJos.toLocaleString()}
          </span>
          <span className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5 block">
            {activeKpis.pctApproved}% of filtered JOs approved
          </span>
        </div>

        <div className="p-4 rounded-xl bg-white border border-[#CBD5E1]">
          <span className="text-xs text-slate-500 font-medium block">Total 100%</span>
          <span className="text-2xl font-extrabold font-mono tabular-nums text-[#2563EB] mt-1 block">
            {activeKpis.total100.toLocaleString()}
          </span>
          <span className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5 block">
            {activeKpis.pct100}% of filtered JOs completed
          </span>
        </div>

        <div className="p-4 rounded-xl bg-white border border-[#CBD5E1]">
          <span className="text-xs text-slate-500 font-medium block">Total Units</span>
          <span className="text-2xl font-extrabold font-mono tabular-nums text-[#1E293B] mt-1 block">
            {activeKpis.totalUnits.toLocaleString()}
          </span>
          <span className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5 block">
            Ongoing: <strong className="text-amber-700">{activeKpis.totalOngoing.toLocaleString()}</strong>
          </span>
        </div>

        <div className="p-4 rounded-xl bg-white border border-[#CBD5E1] col-span-2 sm:col-span-1">
          <span className="text-xs text-slate-500 font-medium block">Total Energized</span>
          <span className="text-2xl font-extrabold font-mono tabular-nums text-emerald-700 mt-1 block">
            {activeKpis.totalEnergized.toLocaleString()}
          </span>
          <span className="text-[11px] text-slate-500 font-mono tabular-nums mt-0.5 block">
            {activeKpis.pctEnergized}% of total units energized
          </span>
        </div>
      </div>

      {/* Filters & Sheet Controls Card: NorthJO/SouthJO, Export CSV, Project, Contractor & Engr. Otan Approval */}
      <div className="p-4 rounded-2xl bg-[#1E293B] border border-[#CBD5E1]/20 space-y-3.5">
        {/* Top Row: Sheet Tabs (NorthJO / SouthJO) + Reset & Export CSV */}
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-700/80">
          <div className="flex items-center gap-1 p-1 bg-[#0F172A] border border-[#CBD5E1]/20 rounded-xl w-fit">
            <button
              type="button"
              onClick={() => {
                setRegionTab('NorthJO');
                setProjectFilter('');
                setContractorFilter('');
              }}
              className={`px-4 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                regionTab === 'NorthJO'
                  ? 'bg-[#2563EB] text-white shadow-2xs'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              {northSheetLabel} ({mergedSyncedData?.northJo.length ?? 0})
            </button>
            <button
              type="button"
              onClick={() => {
                setRegionTab('SouthJO');
                setProjectFilter('');
                setContractorFilter('');
              }}
              className={`px-4 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                regionTab === 'SouthJO'
                  ? 'bg-emerald-600 text-white shadow-2xs'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              {southSheetLabel} ({mergedSyncedData?.southJo.length ?? 0})
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isLiveDbConnected ? (
              <span
                title={`Live database connected (${activeUserEmail || 'authorized approver'})`}
                className="flex items-center gap-1.5 py-2 px-3 rounded-xl border bg-emerald-950/60 text-emerald-300 border-emerald-500/40 text-xs font-semibold whitespace-nowrap"
              >
                <Database className="w-3.5 h-3.5" />
                <span>Live Database Connected</span>
              </span>
            ) : (
              <button
                type="button"
                disabled={isConnectingDb}
                onClick={() => handleConnectAutoDatabase(false)}
                title={
                  activeUserEmail && !isAuthorizedApproverEmail(activeUserEmail)
                    ? `Signed in as ${activeUserEmail}. Switch to an authorized approver email.`
                    : 'Sign in with an authorized Google account for live database sync'
                }
                className="flex items-center gap-1.5 py-2 px-3 rounded-xl border bg-[#0F172A] hover:bg-slate-800 text-sky-300 border-sky-400/40 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                <Database className="w-3.5 h-3.5" />
                <span>
                  {isConnectingDb
                    ? 'Connecting...'
                    : activeUserEmail && !isAuthorizedApproverEmail(activeUserEmail)
                      ? 'Switch to Authorized Account'
                      : 'Sign In for Live DB & Sheets'}
                </span>
              </button>
            )}

            {isLiveDbConnected &&
              !hasGoogleSession &&
              !mergedSyncedData?.sourceConfig?.sheetWriteConfigured && (
                <button
                  type="button"
                  disabled={isConnectingDb}
                  onClick={() => handleConnectAutoDatabase(false)}
                  title="Authorize Google Sheets write access to push approvals to Column Q"
                  className="flex items-center gap-1.5 py-2 px-3 rounded-xl border bg-amber-950/60 hover:bg-amber-900/70 text-amber-200 border-amber-400/50 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>{isConnectingDb ? 'Authorizing...' : 'Authorize Google Sheets'}</span>
                </button>
              )}

            <button
              type="button"
              disabled={isRefreshingSheet}
              onClick={handleManualSheetRefresh}
              title="Sync latest changes from Google Sheet and live database"
              className="flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-[#0F172A] hover:bg-slate-800 text-slate-200 border border-[#CBD5E1]/30 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              <RotateCw className={`w-3.5 h-3.5 ${isRefreshingSheet ? 'animate-spin text-[#38bdf8]' : ''}`} />
              <span>Sync Sheet</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setProjectFilter('');
                setContractorFilter('');
                setApprovalFilter('');
              }}
              disabled={!hasActiveFilters}
              className="flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-[#0F172A] hover:bg-slate-800 text-slate-200 border border-[#CBD5E1]/30 text-xs font-semibold transition-colors disabled:opacity-40 cursor-pointer whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset</span>
            </button>

            <button
              type="button"
              onClick={handleExportCsv}
              disabled={filteredRecords.length === 0}
              className="flex items-center gap-1.5 px-3.5 py-2 bg-[#0F172A] hover:bg-slate-800 text-white border border-[#CBD5E1]/30 rounded-xl text-xs font-semibold transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5 text-[#38bdf8]" />
              <span>Export CSV</span>
            </button>
          </div>
        </div>

        {/* Filter Controls Row: Project, Contractor & Engr. Otan Approval */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
          <MultiSelectCheckboxFilter
            label="Project"
            options={projectOptions}
            value={projectFilter}
            onChange={setProjectFilter}
            placeholder="All Projects"
          />

          <MultiSelectCheckboxFilter
            label="Contractor"
            options={contractorOptions}
            value={contractorFilter}
            onChange={setContractorFilter}
            placeholder="All Contractors"
          />

          <MultiSelectCheckboxFilter
            label="Engr. Otan Approval"
            options={approvalOptions}
            value={approvalFilter}
            onChange={setApprovalFilter}
            placeholder="All Approval Statuses"
            searchable={false}
          />
        </div>

        <ActiveFilterChips
          groups={[
            {
              key: 'project',
              label: 'Project',
              value: projectFilter,
              labelMap: projectLabelMap,
              onChange: setProjectFilter,
            },
            {
              key: 'contractor',
              label: 'Contractor',
              value: contractorFilter,
              onChange: setContractorFilter,
            },
            {
              key: 'approval',
              label: 'Engr. Otan Approval',
              value: approvalFilter,
              onChange: setApprovalFilter,
            },
          ]}
        />
      </div>

      {/* Synced Sheet Card */}
      <div className="bg-white rounded-2xl border border-[#CBD5E1] overflow-hidden">

        {/* Fixed-Viewport Scrollable Table (Up/Down & Side-to-Side Scroll Only) */}
        {isLoadingSynced ? (
          <div className="h-[60vh] min-h-[380px] flex items-center justify-center gap-2 text-xs text-slate-500">
            <RotateCw className="w-4 h-4 animate-spin text-[#2563EB]" />
            <span>Syncing {northSheetLabel} and {southSheetLabel} sheets...</span>
          </div>
        ) : filteredRecords.length === 0 ? (
          <div className="h-[40vh] min-h-[260px] flex items-center justify-center text-xs text-slate-500">
            No matching records found in {activeSheetLabel}.
          </div>
        ) : (
          <div className="w-full h-[64vh] min-h-[420px] overflow-x-auto overflow-y-auto overscroll-contain">
            <table className="w-max min-w-full text-left border-collapse text-xs">
              <thead className="sticky top-0 z-10 bg-slate-50 shadow-[inset_0_-1px_0_#CBD5E1]">
                <tr className="text-[11px] text-slate-600">
                  <th className="py-3 px-4 font-bold whitespace-nowrap">#</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">JO No.</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">Site</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">Project</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">Contractor</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">Budget Ref</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">JO Date</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">Date Approved</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">Contract Ref</th>
                  <th className="py-3 px-4 font-bold text-right whitespace-nowrap">No. of Units</th>
                  <th className="py-3 px-4 font-bold text-right whitespace-nowrap">Energized</th>
                  <th className="py-3 px-4 font-bold text-right whitespace-nowrap">Ongoing</th>
                  <th className="py-3 px-4 font-bold text-right whitespace-nowrap">Percentage</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">Date 100%</th>
                  <th className="py-3 px-4 font-bold text-right whitespace-nowrap">Total Pending Old JO</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">Remarks</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">Josh Validation</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">Engr. Otan Approval</th>
                  <th className="py-3 px-4 font-bold whitespace-nowrap">Web App Approval</th>
                  <th className="py-3 px-4 font-bold text-right whitespace-nowrap">Drilldown</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {filteredRecords.map((rec, idx) => (
                  <tr
                    key={rec.id}
                    onClick={() => openDrilldown(rec)}
                    className="hover:bg-blue-50/50 transition-colors cursor-pointer"
                  >
                    <td className="py-2.5 px-4 font-mono tabular-nums text-slate-400 whitespace-nowrap">
                      {idx + 1}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span className="font-mono font-bold tabular-nums text-[#2563EB] hover:underline">
                        {rec.joNo || '—'}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 font-mono font-bold text-[#1E293B] whitespace-nowrap">
                      {rec.site || '—'}
                    </td>
                    <td className="py-2.5 px-4 font-medium text-slate-700 whitespace-nowrap">
                      {rec.projectName || '—'}
                    </td>
                    <td className="py-2.5 px-4 font-semibold text-[#1E293B] whitespace-nowrap">
                      {rec.contractor || '—'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[11px] font-semibold text-slate-800 whitespace-nowrap">
                      {rec.budgetRef || '—'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[11px] tabular-nums text-slate-700 whitespace-nowrap">
                      {rec.joDate || '—'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[11px] tabular-nums text-slate-600 whitespace-nowrap">
                      {rec.dateApproved || '—'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                      {rec.contractRef || '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono font-bold tabular-nums text-[#1E293B] whitespace-nowrap">
                      {rec.noOfUnits.toLocaleString()}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono font-bold tabular-nums text-emerald-700 whitespace-nowrap">
                      {rec.energized.toLocaleString()}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono font-bold tabular-nums text-amber-700 whitespace-nowrap">
                      {rec.ongoing.toLocaleString()}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {rec.percentage}%
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[11px] tabular-nums text-slate-600 whitespace-nowrap">
                      {rec.date100 || '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {rec.totalPendingOldJo.toLocaleString()}
                    </td>
                    <td className="py-2.5 px-4 text-[11px] text-slate-600 whitespace-nowrap">
                      {rec.remarks || '—'}
                    </td>
                    <td className="py-2.5 px-4 text-[11px] whitespace-nowrap">
                      <span className={getValidationTextClass(rec.joshValidation)}>
                        {rec.joshValidation || '—'}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-[11px] whitespace-nowrap">
                      <span className={getApprovalTextClass(rec.engrOtanApproval)}>
                        {rec.engrOtanApproval || 'Pending'}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-[11px] whitespace-nowrap">
                      <span
                        className={
                          isWebAppApproved(rec)
                            ? rec.webAppApprovalSynced === false
                              ? 'text-amber-700 font-bold'
                              : 'text-emerald-700 font-bold'
                            : 'text-slate-400 font-medium'
                        }
                      >
                        {isWebAppApproved(rec)
                          ? rec.webAppApprovalSynced === false
                            ? `${rec.webAppApproval} (Pending Sheet)`
                            : rec.webAppApproval
                          : '—'}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openDrilldown(rec);
                        }}
                        title="Open JO Drilldown"
                        className="p-1.5 text-slate-600 hover:text-[#2563EB] hover:bg-blue-50 rounded-lg cursor-pointer"
                      >
                        <FileDown className="w-4 h-4" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* JO Drilldown Modal with Approve Sync to Google Sheets */}
      {previewingSyncedJo && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-[#CBD5E1] shadow-2xl max-w-3xl w-full max-h-[92vh] flex flex-col overflow-hidden">
            {/* Modal Header */}
            <div className="px-5 py-3.5 bg-[#1E293B] text-white flex items-center justify-between gap-3 flex-wrap">
              <div>
                <h3 className="text-sm font-bold">
                  {previewingSyncedJo.joNo} ·{' '}
                  {previewingSyncedJo.region === 'NorthJO' ? northSheetLabel : southSheetLabel}
                </h3>
                <p className="text-[11px] text-slate-300">
                  {previewingSyncedJo.site}
                  {previewingSyncedJo.projectName && previewingSyncedJo.projectName !== previewingSyncedJo.site
                    ? ` (${previewingSyncedJo.projectName})`
                    : ''}{' '}
                  · {previewingSyncedJo.contractor}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {isWebAppApproved(previewingSyncedJo) ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border ${
                        previewingSyncedJo.webAppApprovalSynced
                          ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200'
                          : 'bg-amber-500/20 border-amber-400/40 text-amber-200'
                      }`}
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>
                        {previewingSyncedJo.webAppApprovalSynced
                          ? `Approved · Col ${getApprovalTargetCol(previewingSyncedJo)}`
                          : 'Approved · Pending Sheet Sync'}
                      </span>
                    </span>
                    {!previewingSyncedJo.webAppApprovalSynced && (
                      <button
                        type="button"
                        disabled={isApproving}
                        onClick={() => handleSyncApprovedRecordToSheet(needsSheetConsentRetry)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold cursor-pointer disabled:opacity-50"
                      >
                        {isApproving ? (
                          <RotateCw className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <ShieldCheck className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {needsSheetConsentRetry ? 'Authorize & Sync Sheet' : 'Sync to Sheet'}
                        </span>
                      </button>
                    )}
                    <a
                      href={activeSavedSheetUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="Open the linked Google Sheet in a new tab"
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-sky-200 border border-sky-400/40 text-xs font-semibold"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>Open Linked Sheet</span>
                    </a>
                    <button
                      type="button"
                      disabled={isRemovingApproval}
                      onClick={handleStartRemoveApproveFlow}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-rose-600/90 hover:bg-rose-500 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                      title="Remove approval from live database and Google Sheets"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Remove Approval</span>
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={isApproving}
                    onClick={handleStartApproveFlow}
                    className="flex items-center gap-1.5 px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>Approve</span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={isExportingPdf}
                  onClick={() =>
                    exportElementToPdf(
                      syncedModalPreviewRef.current,
                      previewingSyncedJo.joNo || previewingSyncedJo.id
                    )
                  }
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-[#2563EB] hover:bg-[#1d4ed8] text-white rounded-lg text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {isExportingPdf ? (
                    <RotateCw className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5" />
                  )}
                  <span>Download PDF</span>
                </button>
                <button
                  type="button"
                  onClick={closeDrilldown}
                  className="p-1.5 text-slate-300 hover:text-white rounded-lg hover:bg-white/10 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Password Gate before proceeding to JO Approval Confirmation */}
            {isPromptingPassword && !isWebAppApproved(previewingSyncedJo) && (
              <form
                onSubmit={handleVerifyApprovalPassword}
                className="px-5 py-4 bg-slate-50 border-b border-slate-200 space-y-3"
              >
                <div className="flex items-start gap-2.5">
                  <div className="p-2 rounded-lg bg-[#1E293B] text-white shrink-0 mt-0.5">
                    <Lock className="w-4 h-4" />
                  </div>
                  <div className="space-y-0.5">
                    <p className="text-xs font-extrabold text-slate-900">
                      Approval Password Required
                    </p>
                    <p className="text-xs text-slate-600">
                      Enter the approval password before proceeding to approve{' '}
                      <strong className="font-mono text-slate-900">
                        {previewingSyncedJo.joNo}
                      </strong>
                      .
                    </p>
                  </div>
                </div>

                {passwordError && (
                  <div className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-300 text-rose-800 text-xs font-semibold flex items-center gap-2">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>{passwordError}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="relative flex-1 min-w-[200px] max-w-xs">
                    <input
                      type={showApprovalPassword ? 'text' : 'password'}
                      value={approvalPasswordInput}
                      onChange={(e) => {
                        setApprovalPasswordInput(e.target.value);
                        if (passwordError) setPasswordError(null);
                      }}
                      placeholder="Enter approval password"
                      autoFocus
                      autoComplete="off"
                      disabled={isVerifyingPassword}
                      className="w-full pl-3 pr-9 py-1.5 rounded-lg bg-white border border-slate-300 focus:border-[#2563EB] focus:outline-none text-xs font-mono text-slate-900"
                    />
                    <button
                      type="button"
                      onClick={() => setShowApprovalPassword((prev) => !prev)}
                      title={showApprovalPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      {showApprovalPassword ? (
                        <EyeOff className="w-3.5 h-3.5" />
                      ) : (
                        <Eye className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>

                  <button
                    type="button"
                    disabled={isVerifyingPassword}
                    onClick={resetApprovalPasswordState}
                    className="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-xs font-semibold cursor-pointer"
                  >
                    Cancel
                  </button>

                  <button
                    type="submit"
                    disabled={isVerifyingPassword}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                  >
                    {isVerifyingPassword ? (
                      <RotateCw className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <ShieldCheck className="w-3.5 h-3.5" />
                    )}
                    <span>{isVerifyingPassword ? 'Verifying...' : 'Verify & Proceed'}</span>
                  </button>
                </div>
              </form>
            )}

            {/* Explicit Confirmation Dialog before recording approval */}
            {isConfirmingApprove && !isWebAppApproved(previewingSyncedJo) && (
              <div className="px-5 py-4 bg-amber-50 border-b border-amber-200 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <p className="text-xs font-extrabold text-slate-900">
                      Confirm Job Order Approval?
                    </p>
                    <p className="text-xs text-slate-700 leading-relaxed">
                      This will write <strong>APPROVED</strong> directly into{' '}
                      <strong>Column {getApprovalTargetCol(previewingSyncedJo)}</strong> (Row{' '}
                      {previewingSyncedJo.rowNumber} in{' '}
                      <strong>
                        {previewingSyncedJo.region === 'NorthJO' ? northSheetLabel : southSheetLabel}
                      </strong>
                      , right beside <strong>ENGR OTAN APPROVAL</strong>) for{' '}
                      <strong className="font-mono text-slate-900">{previewingSyncedJo.joNo}</strong>.
                      Original Google Sheet data will not be modified.
                    </p>
                    <p className="text-[11px] text-slate-600">
                      Authorized Approvers:{' '}
                      <strong className="font-mono text-slate-800">jmerquiado@gmail.com</strong>,{' '}
                      <strong className="font-mono text-slate-800">jmerquiado.apec@gmail.com</strong>,{' '}
                      <strong className="font-mono text-slate-800">joshsombrero.apec@gmail.com</strong>,{' '}
                      &amp;{' '}
                      <strong className="font-mono text-slate-800">jsombrero19@gmail.com</strong>
                    </p>
                  </div>
                </div>

                {modalError && (
                  <div className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-300 text-rose-800 text-xs font-semibold flex flex-wrap items-center gap-2">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>{modalError}</span>
                    {unauthorizedAppUrl && (
                      <a
                        href={unauthorizedAppUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline text-blue-700 hover:text-blue-900 font-bold"
                      >
                        Open Authorized App in New Tab
                      </a>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
                  <span className="text-[11px] font-semibold text-emerald-700">
                    {hasGoogleSession || mergedSyncedData?.sourceConfig?.sheetWriteConfigured
                      ? `Proceeds immediately to Column ${getApprovalTargetCol(previewingSyncedJo)} in your linked Google Sheet`
                      : 'Proceeds immediately — no blocking'}
                  </span>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={isApproving}
                      onClick={() => {
                        setIsConfirmingApprove(false);
                        resetApprovalPasswordState();
                        setNeedsSheetConsentRetry(false);
                        setModalError(null);
                      }}
                      className="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-xs font-semibold cursor-pointer"
                    >
                      Cancel
                    </button>

                    <button
                      type="button"
                      disabled={isApproving}
                      onClick={() => handleConfirmApprove(false)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                    >
                      {isApproving ? (
                        <RotateCw className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <CheckCircle2 className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {isApproving ? 'Syncing Approval...' : 'Confirm & Approve'}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Explicit Confirmation Dialog before removing approval */}
            {isConfirmingUnapprove && isWebAppApproved(previewingSyncedJo) && (
              <div className="px-5 py-4 bg-rose-50 border-b border-rose-200 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <p className="text-xs font-extrabold text-slate-900">
                      Remove Job Order Approval?
                    </p>
                    <p className="text-xs text-slate-700 leading-relaxed">
                      This will clear <strong>APPROVED</strong> from{' '}
                      <strong>Column {getApprovalTargetCol(previewingSyncedJo)}</strong> (Row{' '}
                      {previewingSyncedJo.rowNumber} in{' '}
                      <strong>
                        {previewingSyncedJo.region === 'NorthJO' ? northSheetLabel : southSheetLabel}
                      </strong>
                      ) for{' '}
                      <strong className="font-mono text-slate-900">{previewingSyncedJo.joNo}</strong>.
                    </p>
                    <p className="text-[11px] text-slate-600">
                      Authorized Approvers:{' '}
                      <strong className="font-mono text-slate-800">jmerquiado@gmail.com</strong>,{' '}
                      <strong className="font-mono text-slate-800">jmerquiado.apec@gmail.com</strong>,{' '}
                      <strong className="font-mono text-slate-800">joshsombrero.apec@gmail.com</strong>,{' '}
                      &amp;{' '}
                      <strong className="font-mono text-slate-800">jsombrero19@gmail.com</strong>
                    </p>
                  </div>
                </div>

                {modalError && (
                  <div className="px-3 py-2 rounded-lg bg-rose-100 border border-rose-300 text-rose-900 text-xs font-semibold flex items-center gap-2">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>{modalError}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
                  {previewingSyncedJo.webAppApprovalSynced !== true ? (
                    <span className="text-[11px] font-medium text-slate-600">
                      Removes approval live from the database
                    </span>
                  ) : mergedSyncedData?.sourceConfig?.sheetWriteConfigured ? (
                    <span className="text-[11px] font-semibold text-emerald-700">
                      Real-time Google Sheet Column {getApprovalTargetCol(previewingSyncedJo)} sync is active
                    </span>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px] font-medium text-slate-600">
                        {hasGoogleSession
                          ? `Google session active — clears Column ${getApprovalTargetCol(previewingSyncedJo)}`
                          : `Will authorize Google Sheet edit (Column ${getApprovalTargetCol(previewingSyncedJo)})`}
                      </span>
                      {(needsSheetConsentRetry || modalError) && typeof window !== 'undefined' && (
                        <a
                          href={getAuthorizedAppUrl() || window.location.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[11px] font-semibold text-slate-700 hover:text-slate-900 underline"
                        >
                          Open in New Tab
                        </a>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={isRemovingApproval}
                      onClick={() => {
                        setIsConfirmingUnapprove(false);
                        setNeedsSheetConsentRetry(false);
                        setModalError(null);
                      }}
                      className="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-xs font-semibold cursor-pointer"
                    >
                      Cancel
                    </button>

                    {needsSheetConsentRetry ? (
                      <button
                        type="button"
                        disabled={isRemovingApproval}
                        onClick={() => handleConfirmRemoveApproval(true)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#2563EB] hover:bg-[#1d4ed8] text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                      >
                        {isRemovingApproval ? (
                          <RotateCw className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <ShieldCheck className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {isRemovingApproval ? 'Authorizing...' : 'Authorize & Remove Approval'}
                        </span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isRemovingApproval}
                        onClick={() => handleConfirmRemoveApproval(false)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                      >
                        {isRemovingApproval ? (
                          <RotateCw className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <RotateCcw className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {isRemovingApproval ? 'Clearing Sheet...' : 'Confirm & Remove Approval'}
                        </span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Modal Error or Pending Sheet Notice outside confirmation */}
            {modalError && !isConfirmingApprove && !isConfirmingUnapprove && (
              <div className="px-5 py-2.5 bg-rose-50 border-b border-rose-200 text-rose-800 text-xs font-semibold flex items-center justify-between gap-2">
                <span className="flex flex-wrap items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{modalError}</span>
                  {unauthorizedAppUrl && (
                    <a
                      href={unauthorizedAppUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline text-blue-700 hover:text-blue-900 font-bold"
                    >
                      Open Authorized App in New Tab
                    </a>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => setModalError(null)}
                  className="text-rose-700 hover:text-rose-950 cursor-pointer shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {!modalError && modalSheetNotice && !isConfirmingApprove && !isConfirmingUnapprove && (
              <div className="px-5 py-2.5 bg-amber-50 border-b border-amber-200 text-amber-900 text-xs font-semibold flex items-center justify-between gap-2">
                <span className="flex flex-wrap items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>{modalSheetNotice}</span>
                  {unauthorizedAppUrl && (
                    <a
                      href={unauthorizedAppUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline text-blue-700 hover:text-blue-900 font-bold"
                    >
                      Open Authorized App in New Tab
                    </a>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => setModalSheetNotice(null)}
                  className="text-amber-700 hover:text-amber-950 cursor-pointer shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            <div className="overflow-y-auto p-5 bg-slate-100">
              <div ref={syncedModalPreviewRef} className="border border-slate-200 shadow-xs">
                {renderSyncedJoSummaryDocument(previewingSyncedJo)}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
