import { getAccessToken } from './auth';
import {
  SheetRecord,
  SummaryData,
  PaginationMeta,
  FilterState,
  ConnectionStatus,
  AnalyticsData,
  DrilldownTarget,
  DrilldownData,
  JobOrderRecord,
  JoProjectMeta,
  JoSheetRegion,
  SyncedJoRecord,
  SyncedJoSheetsResponse,
} from './types';

export async function fetchSummary(): Promise<{ summary: SummaryData; status: { lastUpdated: number; totalRecords: number } }> {
  const token = getAccessToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch('/api/sheets/summary', { headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to fetch summary: ${res.statusText}`);
  }
  return res.json();
}

export async function fetchAnalytics(filters: FilterState): Promise<AnalyticsData> {
  const token = getAccessToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const params = new URLSearchParams();
  if (filters.search) params.set('search', filters.search);
  if (filters.unitsStatus) params.set('unitsStatus', filters.unitsStatus);
  if (filters.folderStatus) params.set('folderStatus', filters.folderStatus);
  if (filters.incharge) params.set('incharge', filters.incharge);
  if (filters.area) params.set('area', filters.area);
  if (filters.project) params.set('project', filters.project);
  if (filters.block) params.set('block', filters.block);
  if (filters.lot) params.set('lot', filters.lot);
  if (filters.priorityMoveIn) params.set('priorityMoveIn', filters.priorityMoveIn);
  if (filters.stage) params.set('stage', filters.stage);
  if (filters.pwgUpdates) params.set('pwgUpdates', filters.pwgUpdates);
  if (filters.startDate) params.set('startDate', filters.startDate);
  if (filters.endDate) params.set('endDate', filters.endDate);

  const res = await fetch(`/api/sheets/analytics?${params.toString()}`, { headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to fetch analytics: ${res.statusText}`);
  }
  const data = await res.json();
  return data.analytics;
}

export async function fetchDrilldown(
  target: DrilldownTarget,
  filters: FilterState
): Promise<DrilldownData> {
  const token = getAccessToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const params = new URLSearchParams();
  // Base filters
  if (filters.search) params.set('search', filters.search);
  if (filters.unitsStatus) params.set('unitsStatus', filters.unitsStatus);
  if (filters.folderStatus) params.set('folderStatus', filters.folderStatus);
  if (filters.incharge) params.set('incharge', filters.incharge);
  if (filters.area) params.set('area', filters.area);
  if (filters.project) params.set('project', filters.project);
  if (filters.block) params.set('block', filters.block);
  if (filters.lot) params.set('lot', filters.lot);
  if (filters.priorityMoveIn) params.set('priorityMoveIn', filters.priorityMoveIn);
  if (filters.stage) params.set('stage', filters.stage);
  if (filters.pwgUpdates) params.set('pwgUpdates', filters.pwgUpdates);
  if (filters.startDate) params.set('startDate', filters.startDate);
  if (filters.endDate) params.set('endDate', filters.endDate);

  // Drilldown dimensions
  params.set('category', target.category);
  params.set('drillLabel', target.label);
  params.set('value', target.value);

  if (target.unitsStatus) {
    params.set('unitsStatus', target.unitsStatus);
  }
  if (target.folderStatus) {
    params.set('folderStatus', target.folderStatus);
  }
  if (target.incharge) {
    params.set('incharge', target.incharge);
  }

  if (target.category === 'kpiRemarks') {
    params.set('kpiRemarks', target.value);
  } else if (target.category === 'pwgUpdates') {
    params.set('pwgUpdates', target.value);
  } else if (target.category === 'kpiCard' || target.category === 'verticalComparison') {
    params.set('drillMetric', target.value);
  } else if (target.category === 'monthlyTrend') {
    if (target.month) params.set('month', target.month);
    if (target.metric) params.set('metric', target.metric);
  } else if (target.category === 'project') {
    params.set('project', target.value);
  } else if (target.category === 'facStatus') {
    params.set('facStatus', target.value);
  } else if (target.category === 'cooStatus') {
    params.set('cooStatus', target.value);
  } else if (target.category === 'sepStatus') {
    params.set('sepStatus', target.value);
  } else if (target.category === 'inchargeStatus') {
    params.set('incharge', target.value);
    if (target.metric) {
      params.set('drillMetric', target.metric);
    }
  }

  const res = await fetch(`/api/sheets/drilldown?${params.toString()}`, { headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to fetch drilldown data: ${res.statusText}`);
  }
  const data = await res.json();
  return data.drilldown;
}

export async function fetchRecords(
  filters: FilterState,
  page = 1,
  pageSize = 25
): Promise<{ records: SheetRecord[]; pagination: PaginationMeta }> {
  const token = getAccessToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const params = new URLSearchParams();
  params.set('page', String(page));
  params.set('pageSize', String(pageSize));

  if (filters.search) params.set('search', filters.search);
  if (filters.unitsStatus) params.set('unitsStatus', filters.unitsStatus);
  if (filters.folderStatus) params.set('folderStatus', filters.folderStatus);
  if (filters.incharge) params.set('incharge', filters.incharge);
  if (filters.area) params.set('area', filters.area);
  if (filters.project) params.set('project', filters.project);
  if (filters.block) params.set('block', filters.block);
  if (filters.lot) params.set('lot', filters.lot);
  if (filters.priorityMoveIn) params.set('priorityMoveIn', filters.priorityMoveIn);
  if (filters.stage) params.set('stage', filters.stage);
  if (filters.pwgUpdates) params.set('pwgUpdates', filters.pwgUpdates);
  if (filters.startDate) params.set('startDate', filters.startDate);
  if (filters.endDate) params.set('endDate', filters.endDate);

  const res = await fetch(`/api/sheets/records?${params.toString()}`, { headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to fetch records: ${res.statusText}`);
  }
  return res.json();
}

export async function fetchRecordById(id: number): Promise<SheetRecord> {
  const token = getAccessToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`/api/sheets/record/${id}`, { headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to fetch record #${id}`);
  }
  const data = await res.json();
  return data.record;
}

export async function refreshCache(): Promise<{ totalRecords: number; message: string }> {
  const token = getAccessToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch('/api/sheets/refresh', {
    method: 'POST',
    headers,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to refresh sheet data');
  }
  return res.json();
}

export function getExportCSVUrl(
  filters: FilterState,
  extraParams?: Record<string, string>
): string {
  const params = new URLSearchParams();
  if (filters.search) params.set('search', filters.search);
  if (filters.unitsStatus) params.set('unitsStatus', filters.unitsStatus);
  if (filters.folderStatus) params.set('folderStatus', filters.folderStatus);
  if (filters.incharge) params.set('incharge', filters.incharge);
  if (filters.area) params.set('area', filters.area);
  if (filters.project) params.set('project', filters.project);
  if (filters.block) params.set('block', filters.block);
  if (filters.lot) params.set('lot', filters.lot);
  if (filters.priorityMoveIn) params.set('priorityMoveIn', filters.priorityMoveIn);
  if (filters.stage) params.set('stage', filters.stage);
  if (filters.pwgUpdates) params.set('pwgUpdates', filters.pwgUpdates);
  if (filters.startDate) params.set('startDate', filters.startDate);
  if (filters.endDate) params.set('endDate', filters.endDate);

  if (extraParams) {
    Object.entries(extraParams).forEach(([k, v]) => {
      if (v) params.set(k, v);
    });
  }

  return `/api/sheets/export-csv?${params.toString()}`;
}

export async function exportFilteredCSV(
  filters: FilterState,
  extraParams?: Record<string, string>,
  fileNamePrefix = 'energization_units'
): Promise<void> {
  const url = getExportCSVUrl(filters, extraParams);
  const token = getAccessToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(url, { headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to download exported CSV');
  }

  const blob = await res.blob();
  const downloadUrl = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = downloadUrl;
  a.download = `${fileNamePrefix}_${Date.now()}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.URL.revokeObjectURL(downloadUrl);
}

export async function fetchConnectionStatus(): Promise<ConnectionStatus> {
  const res = await fetch('/api/sheets/status');
  if (!res.ok) {
    throw new Error(`Failed to check connection: ${res.statusText}`);
  }
  return res.json();
}

export async function fetchJoMeta(): Promise<{
  projects: JoProjectMeta[];
  incharges: string[];
  contractors: string[];
  northMaxSeq: number;
  southMaxSeq: number;
  year: number;
}> {
  const token = getAccessToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch('/api/jo/meta', { headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to load Job Order project metadata');
  }
  return res.json();
}

async function parseApiJsonResponse<T = any>(
  res: Response,
  fallbackError: string
): Promise<T> {
  const rawText = await res.text();
  const trimmed = rawText.trim();
  const looksLikeHtml =
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<!DOCTYPE') ||
    trimmed.startsWith('<html');

  if (looksLikeHtml) {
    const err: any = new Error(
      res.status >= 500
        ? 'The server took too long to respond from Google Sheets. Please try again or sign in with Google for faster sync.'
        : fallbackError
    );
    err.status = res.status;
    err.isHtmlResponse = true;
    throw err;
  }

  let parsed: any = {};
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const err: any = new Error(fallbackError);
      err.status = res.status;
      throw err;
    }
  }

  if (!res.ok) {
    const err: any = new Error(parsed?.error || fallbackError);
    err.needsAuth =
      parsed?.needsAuth !== undefined ? Boolean(parsed.needsAuth) : res.status === 401;
    err.needsConsent = Boolean(parsed?.needsConsent);
    err.status = res.status;
    throw err;
  }

  return parsed as T;
}

export async function fetchSyncedJoSheets(
  forceRefresh = false,
  explicitToken?: string | null
): Promise<SyncedJoSheetsResponse> {
  const token = explicitToken || getAccessToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const url = forceRefresh ? '/api/jo/sheets?refresh=true' : '/api/jo/sheets';
  const res = await fetch(url, { headers });
  return parseApiJsonResponse<SyncedJoSheetsResponse>(
    res,
    'Failed to sync WebNorth and WebSouth sheets'
  );
}

export async function refreshSyncedJoSheets(
  explicitToken?: string | null
): Promise<SyncedJoSheetsResponse> {
  const token = explicitToken || getAccessToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const res = await fetch('/api/jo/sheets/refresh', {
    method: 'POST',
    headers,
  });
  return parseApiJsonResponse<SyncedJoSheetsResponse>(
    res,
    'Failed to refresh WebNorth and WebSouth sheets'
  );
}

export async function verifyJoApprovalPassword(
  password: string
): Promise<{ success: boolean }> {
  const res = await fetch('/api/jo/sheets/verify-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });

  return parseApiJsonResponse<{ success: boolean }>(
    res,
    'Incorrect approval password.'
  );
}

export async function approveSyncedJoRecord(
  region: JoSheetRegion,
  joNo: string,
  rowNumber?: number,
  explicitToken?: string | null,
  approverEmail?: string | null,
  approvalPassword?: string | null
): Promise<{
  success: boolean;
  updatedRecord: SyncedJoRecord | null;
  targetColumn?: string;
  approvedBy?: string;
  syncedToGoogleSheet?: boolean;
  sheetSyncError?: string | null;
  needsAuth?: boolean;
  needsConsent?: boolean;
  dateApproved?: string;
  sheets: SyncedJoSheetsResponse;
}> {
  const token = explicitToken || getAccessToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch('/api/jo/sheets/approve', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      region,
      joNo,
      rowNumber,
      ...(approverEmail ? { approverEmail } : {}),
      ...(approvalPassword ? { approvalPassword } : {}),
    }),
  });

  return parseApiJsonResponse(
    res,
    'Failed to approve Job Order in Google Sheets'
  );
}

export async function removeJoSheetApproval(
  region: JoSheetRegion,
  joNo: string,
  rowNumber?: number,
  explicitToken?: string | null,
  approverEmail?: string | null,
  dbOnlyPending = false
): Promise<{
  success: boolean;
  clearedJoNo?: string;
  targetColumn?: string;
  syncedToGoogleSheet?: boolean;
  updatedRecord: SyncedJoRecord | null;
  sheets: SyncedJoSheetsResponse;
}> {
  const token = explicitToken || getAccessToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch('/api/jo/sheets/unapprove', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      region,
      joNo,
      rowNumber,
      ...(approverEmail ? { approverEmail } : {}),
      ...(dbOnlyPending ? { dbOnlyPending: true } : {}),
    }),
  });

  return parseApiJsonResponse(
    res,
    'Failed to remove Job Order approval in Google Sheets'
  );
}

export async function updateJoApprovalWebhook(
  approvalWebhookUrl: string,
  explicitToken?: string | null
): Promise<{
  success: boolean;
  syncedCount?: number;
  failedCount?: number;
  lastError?: string | null;
  sheets: SyncedJoSheetsResponse;
}> {
  const token = explicitToken || getAccessToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch('/api/jo/sheets/webhook', {
    method: 'POST',
    headers,
    body: JSON.stringify({ approvalWebhookUrl }),
  });

  return parseApiJsonResponse(
    res,
    'Failed to save Google Apps Script Web App URL'
  );
}

export interface ReconcilableJoApprovalItem {
  spreadsheetId?: string;
  region: JoSheetRegion;
  joNo: string;
  rowNumber?: number;
  targetColumn?: string;
  approvedByName?: string;
  syncedToGoogleSheet?: boolean;
}

export async function reconcileJoApprovalsWithServer(
  approvals: ReconcilableJoApprovalItem[],
  explicitToken?: string | null
): Promise<{
  success: boolean;
  syncedCount: number;
  failedCount: number;
  syncedItems: Array<{
    region: JoSheetRegion;
    joNo: string;
    rowNumber: number;
    targetColumn: string;
  }>;
  lastError?: string | null;
  sheets: SyncedJoSheetsResponse;
}> {
  const token = explicitToken || getAccessToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch('/api/jo/sheets/reconcile', {
    method: 'POST',
    headers,
    body: JSON.stringify({ approvals }),
  });

  return parseApiJsonResponse(
    res,
    'Failed to reconcile live approvals with server'
  );
}

export async function syncPendingJoApprovals(
  explicitToken?: string | null,
  approvals: ReconcilableJoApprovalItem[] = []
): Promise<{
  success: boolean;
  syncedCount: number;
  failedCount: number;
  lastError?: string | null;
  sheets: SyncedJoSheetsResponse;
}> {
  const token = explicitToken || getAccessToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch('/api/jo/sheets/sync-pending', {
    method: 'POST',
    headers,
    body: JSON.stringify({ approvals }),
  });

  return parseApiJsonResponse(
    res,
    'Failed to sync pending approvals to Google Sheets'
  );
}

export async function updateJoDataSource(
  spreadsheetUrlOrId: string,
  northSheetName = 'WebNorth',
  southSheetName = 'WebSouth',
  explicitToken?: string | null
): Promise<SyncedJoSheetsResponse> {
  const token = explicitToken || getAccessToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch('/api/jo/source', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      spreadsheetUrlOrId,
      northSheetName,
      southSheetName,
    }),
  });

  return parseApiJsonResponse<SyncedJoSheetsResponse>(
    res,
    'Failed to connect JO Creation Google Sheet'
  );
}

export async function fetchJoEligibleUnits(
  project: string,
  mode: 'ready' | 'all' = 'ready',
  search = ''
): Promise<{ records: SheetRecord[]; total: number }> {
  const token = getAccessToken();
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const params = new URLSearchParams();
  if (project) params.set('project', project);
  params.set('mode', mode);
  if (search) params.set('search', search);

  const res = await fetch(`/api/jo/eligible-units?${params.toString()}`, { headers });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to load project units');
  }
  return res.json();
}

export async function fetchJobOrders(): Promise<JobOrderRecord[]> {
  const res = await fetch('/api/jo');
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to load Job Orders');
  }
  const data = await res.json();
  return data.jobOrders || [];
}

export async function createJobOrder(
  payload: Omit<JobOrderRecord, 'id' | 'createdAt' | 'updatedAt' | 'totalUnits' | 'totalAmount'>
): Promise<JobOrderRecord> {
  const res = await fetch('/api/jo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to create Job Order');
  }
  const data = await res.json();
  return data.jobOrder;
}

export async function updateJobOrder(
  id: string,
  payload: Partial<Omit<JobOrderRecord, 'id' | 'createdAt'>>
): Promise<JobOrderRecord> {
  const res = await fetch(`/api/jo/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to update Job Order');
  }
  const data = await res.json();
  return data.jobOrder;
}

export async function deleteJobOrder(id: string): Promise<void> {
  const res = await fetch(`/api/jo/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to delete Job Order');
  }
}


