import express from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import https from 'https';
import fs from 'fs';
import crypto from 'crypto';
import { parse } from 'csv-parse/sync';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SPREADSHEET_ID = '1ejSR8lencQKuBu60ozZ99yIrP2OBU91-PmkawRNz8FM';
const SHEET_NAME = 'WEBSITE';
const DEFAULT_JO_SPREADSHEET_ID = '1pWrABJLlKYkCwarx-Q3LTtYQEBNUHb6rGUckfZD9FM8';
const DEFAULT_NORTH_JO_SHEET_NAME = 'WebNorth';
const DEFAULT_NORTH_JO_GID = '1343537633';
const DEFAULT_SOUTH_JO_SHEET_NAME = 'WebSouth';
const DEFAULT_SOUTH_JO_GID = '2002804951';

function getServerConfig() {
  const args = process.argv.slice(2);
  let port = 3000;
  let host = '0.0.0.0';

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      const p = parseInt(args[i + 1], 10);
      if (!isNaN(p)) port = p;
      i++;
    } else if (args[i].startsWith('--port=')) {
      const p = parseInt(args[i].split('=')[1], 10);
      if (!isNaN(p)) port = p;
    } else if (args[i] === '--host' && args[i + 1]) {
      host = args[i + 1];
      i++;
    } else if (args[i].startsWith('--host=')) {
      host = args[i].split('=')[1];
    }
  }

  // In AI Studio, the dev server must run on port 3000.
  // process.env.PORT in Cloud Run container is 8080 (proxy), so avoid 8080.
  if (process.env.APP_PORT) {
    const p = parseInt(process.env.APP_PORT, 10);
    if (!isNaN(p)) port = p;
  }

  return { port, host };
}

const PORT = getServerConfig().port;

export interface SheetRecord {
  id: number;
  projectCode: string;
  developer: string;
  project: string;
  block: string;
  lot: string;
  unitsStatus: string;
  folderStatus: string;
  takeoutDate: string;
  energizedDate: string;
  kpiRemarks: string;
  areaSpe: string;
  facBatch: string;
  facStatus: string;
  facAdjustedTarget: string;
  cooStatus: string;
  cooAdjustedTarget: string;
  sepStatus: string;
  sepAdjustedTarget: string;
  pwgCfeiStatus: string;
  pwgJoAwardStatus: string;
  pwgUpdates: string;
  pwgRemarks: string;
  percentage: string;
  stages: string;
  finalETarget: string;
  mmsApplicationDate: string;
  priorityMoveIn: string;
  incharge: string;
  jo: string;
  raw: Record<string, string>;
}

interface CacheState {
  records: SheetRecord[];
  lastFetched: number;
  isFetching: boolean;
  error: string | null;
  summary: any | null;
}

const cache: CacheState = {
  records: [],
  lastFetched: 0,
  isFetching: false,
  error: null,
  summary: null,
};

const CACHE_TTL_MS = 60 * 1000; // 1 minute auto-sync TTL
const JO_CACHE_TTL_MS = 15 * 1000; // 15 second real-time TTL for JO Creation sheets

function fetchUrlWithRedirects(url: string, headers: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const handleRequest = (currentUrl: string, redirectCount = 0) => {
      if (redirectCount > 5) {
        return reject(new Error('Too many redirects while accessing Google Sheets'));
      }

      const req = https.get(currentUrl, { headers }, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          let nextUrl = res.headers.location;
          if (nextUrl.startsWith('/')) {
            const parsed = new URL(currentUrl);
            nextUrl = `${parsed.protocol}//${parsed.host}${nextUrl}`;
          }
          return handleRequest(nextUrl, redirectCount + 1);
        }

        if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
          return reject(new Error(`Google Sheets responded with HTTP status ${res.statusCode}`));
        }

        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve(body);
        });
      });

      req.on('error', (err) => {
        reject(err);
      });

      req.setTimeout(30000, () => {
        req.destroy();
        reject(new Error('Google Sheets request timed out'));
      });
    };

    handleRequest(url);
  });
}

function computeSummary(records: SheetRecord[]) {
  const statusCounts: Record<string, number> = {};
  const folderStatusCounts: Record<string, number> = {};
  const areaCounts: Record<string, number> = {};
  const stageCounts: Record<string, number> = {};
  const inchargeCounts: Record<string, number> = {};
  const projectCounts: Record<string, number> = {};

  const projectsSet = new Set<string>();
  const inchargeSet = new Set<string>();
  const areaSet = new Set<string>();
  const folderStatusSet = new Set<string>();
  const unitsStatusSet = new Set<string>();
  const stagesSet = new Set<string>();
  const pwgUpdatesSet = new Set<string>();

  let energizedCount = 0;
  let priorityMoveInCount = 0;

  for (const r of records) {
    // Counts
    const uStatus = r.unitsStatus || 'Unknown';
    statusCounts[uStatus] = (statusCounts[uStatus] || 0) + 1;
    unitsStatusSet.add(uStatus);

    if (uStatus.toUpperCase().includes('ENERGIZED')) {
      energizedCount++;
    }

    if (r.priorityMoveIn && r.priorityMoveIn.toUpperCase().includes('PRIORITY')) {
      priorityMoveInCount++;
    }

    const fStatus = r.folderStatus || 'Unassigned';
    folderStatusCounts[fStatus] = (folderStatusCounts[fStatus] || 0) + 1;
    folderStatusSet.add(fStatus);

    const area = r.areaSpe || 'Unknown';
    areaCounts[area] = (areaCounts[area] || 0) + 1;
    areaSet.add(area);

    const stage = r.stages || 'Unspecified';
    stageCounts[stage] = (stageCounts[stage] || 0) + 1;
    stagesSet.add(stage);

    const pwg = (r.pwgUpdates || '').trim();
    if (pwg) {
      pwgUpdatesSet.add(pwg);
    }

    const inch = r.incharge || 'Unassigned';
    inchargeCounts[inch] = (inchargeCounts[inch] || 0) + 1;
    inchargeSet.add(inch);

    const proj = r.project || 'Unknown';
    projectCounts[proj] = (projectCounts[proj] || 0) + 1;
    projectsSet.add(proj);
  }

  const total = records.length;
  const energizationRate = total > 0 ? Number(((energizedCount / total) * 100).toFixed(2)) : 0;

  return {
    totalRecords: total,
    energizedCount,
    energizationRate,
    priorityMoveInCount,
    statusCounts,
    folderStatusCounts,
    areaCounts,
    stageCounts,
    inchargeCounts,
    projectCounts,
    distinctValues: {
      projects: Array.from(projectsSet).filter(Boolean).sort(),
      incharge: Array.from(inchargeSet).filter(Boolean).sort(),
      areas: Array.from(areaSet).filter(Boolean).sort(),
      folderStatuses: Array.from(folderStatusSet).filter(Boolean).sort(),
      unitsStatuses: Array.from(unitsStatusSet).filter(Boolean).sort(),
      stages: Array.from(stagesSet).filter(Boolean).sort(),
      pwgUpdates: Array.from(pwgUpdatesSet).filter(Boolean).sort(),
    },
    lastUpdated: Date.now(),
  };
}

async function fetchFromGoogleSheets(authToken?: string): Promise<SheetRecord[]> {
  let csvData = '';

  // 1. If auth token provided, attempt official Google Sheets API v4
  if (authToken) {
    try {
      const range = encodeURIComponent(`${SHEET_NAME}!A1:AC`);
      const apiUrl = `https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}/values/${range}`;
      const jsonStr = await fetchUrlWithRedirects(apiUrl, {
        Authorization: `Bearer ${authToken}`,
      });
      const parsed = JSON.parse(jsonStr);
      if (parsed.values && parsed.values.length > 1) {
        const headers: string[] = parsed.values[0];
        const rows: string[][] = parsed.values.slice(1);
        const records: SheetRecord[] = rows.map((row, idx) => {
          const rawObj: Record<string, string> = {};
          headers.forEach((h, hIdx) => {
            rawObj[h] = row[hIdx] ? String(row[hIdx]).trim() : '';
          });
          return mapRawToRecord(rawObj, idx + 1);
        });
        return records;
      }
    } catch (apiErr: any) {
      console.warn('Direct Google Sheets v4 API call failed, falling back to public export:', apiErr.message);
    }
  }

  // 2. Fallback to Google Sheets export stream
  const exportUrl = `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/export?format=csv`;
  csvData = await fetchUrlWithRedirects(exportUrl, {
    'User-Agent': 'Mozilla/5.0 GoogleSheetsViewer/1.0',
  });

  const parsedRows: Record<string, string>[] = parse(csvData, {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
    trim: true,
  });

  return parsedRows.map((row, idx) => mapRawToRecord(row, idx + 1));
}

function mapRawToRecord(row: Record<string, string>, id: number): SheetRecord {
  return {
    id,
    projectCode: row['ProjectCode'] || '',
    developer: row['Developer'] || '',
    project: row['Project'] || '',
    block: row['Block'] || '',
    lot: row['Lot'] || '',
    unitsStatus: row['Units Status'] || '',
    folderStatus: row['Folder Status'] || '',
    takeoutDate: row['TAKEOUT DATE'] || '',
    energizedDate: row['ENERGIZED DATE'] || '',
    kpiRemarks: row['KPI Remarks'] || '',
    areaSpe: row['AreaSPE'] || '',
    facBatch: row['FAC Batch'] || '',
    facStatus: row['FAC Status'] || '',
    facAdjustedTarget: row['FAC Adjusted Target'] || '',
    cooStatus: row['COO Status'] || '',
    cooAdjustedTarget: row['COO Adjusted Target'] || '',
    sepStatus: row['SEP Status'] || '',
    sepAdjustedTarget: row['SEP Adjusted Target'] || '',
    pwgCfeiStatus: row['PWG CFEI Status'] || '',
    pwgJoAwardStatus: row['PWG JO Award Status'] || '',
    pwgUpdates: row['PWG Updates'] || '',
    pwgRemarks: row['PWG Remarks'] || '',
    percentage: row['PERCENTAGE'] || '',
    stages: row['STAGES'] || '',
    finalETarget: row['FINAL E-TARGET'] || '',
    mmsApplicationDate: row['MMS Application Date'] || '',
    priorityMoveIn: row['PriorityMoveIn'] || '',
    incharge: row['Incharge'] || '',
    jo: row['JO'] || '',
    raw: row,
  };
}

async function ensureCache(authToken?: string, force = false): Promise<SheetRecord[]> {
  const now = Date.now();
  if (!force && cache.records.length > 0 && now - cache.lastFetched < CACHE_TTL_MS) {
    return cache.records;
  }

  if (cache.isFetching) {
    // Wait until in-flight request finishes
    while (cache.isFetching) {
      await new Promise((r) => setTimeout(r, 100));
    }
    return cache.records;
  }

  cache.isFetching = true;
  try {
    const records = await fetchFromGoogleSheets(authToken);
    cache.records = records;
    cache.lastFetched = Date.now();
    cache.error = null;
    cache.summary = computeSummary(records);
    return records;
  } catch (err: any) {
    cache.error = err.message || 'Failed to fetch from Google Sheets';
    console.error('Error fetching Google Sheets data:', cache.error);
    if (cache.records.length > 0) {
      // Fallback to existing stale records if available
      return cache.records;
    }
    throw err;
  } finally {
    cache.isFetching = false;
  }
}

export const app = express();
app.use(express.json());

// Normalization middleware in case Vercel rewrites strip /api prefix
app.use((req, res, next) => {
  if (req.url.startsWith('/sheets') || req.url.startsWith('/jo')) {
    req.url = '/api' + req.url;
  }
  next();
});

  // Background warm-up
  ensureCache().catch((err) => {
    console.warn('Initial cache warm-up notice:', err.message);
  });

  // Extract bearer token middleware helper
  const getAuthToken = (req: Request): string | undefined => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.substring(7).trim();
    }
    return undefined;
  };

  // API Route: Status & Diagnostics
  app.get('/api/sheets/status', async (req: Request, res: Response) => {
    res.json({
      spreadsheetId: SPREADSHEET_ID,
      sheetName: SHEET_NAME,
      isLoaded: cache.records.length > 0,
      totalRecords: cache.records.length,
      lastFetched: cache.lastFetched ? new Date(cache.lastFetched).toISOString() : null,
      error: cache.error,
      cacheTtlSeconds: CACHE_TTL_MS / 1000,
    });
  });

  // API Route: Summary & Aggregates
  app.get('/api/sheets/summary', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      await ensureCache(token);
      res.json({
        success: true,
        summary: cache.summary,
        status: {
          lastUpdated: cache.lastFetched,
          totalRecords: cache.records.length,
        },
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Failed to load summary',
        recordsCount: cache.records.length,
      });
    }
  });

  const parseRecordDate = (str: string): number | null => {
    if (!str || str === '-' || str === '#N/A') return null;
    const parts = str.split('/');
    if (parts.length === 3) {
      const d = new Date(parseInt(parts[2]), parseInt(parts[0]) - 1, parseInt(parts[1]));
      const t = d.getTime();
      return isNaN(t) ? null : t;
    }
    const d = new Date(str);
    const t = d.getTime();
    return isNaN(t) ? null : t;
  };

  const parseDateObj = (str: string): Date | null => {
    if (!str || str === '-' || str === '#N/A') return null;
    const parts = str.split('/');
    if (parts.length === 3) {
      const d = new Date(parseInt(parts[2]), parseInt(parts[0]) - 1, parseInt(parts[1]));
      return isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(str);
    return isNaN(d.getTime()) ? null : d;
  };

  const isEnergizedWithin21Days = (kpiRemarks: string): boolean => {
    const k = (kpiRemarks || '').trim().toUpperCase();
    return k.includes('ENERGIZED') && k.includes('WITHIN 21') && !k.includes('121');
  };

  const matchesFacStatus = (recordFac: string, filterVal: string): boolean => {
    if (!filterVal || filterVal === 'ALL') return true;
    const raw = (recordFac || '').trim();
    const f = filterVal.trim().toLowerCase();

    if (f === '100% completed' || f === '100%' || f === '100') {
      return raw === '100' || raw === '100%' || raw.toLowerCase().includes('100');
    }
    if (f === '0% not started' || f === '0%' || f === '0') {
      return raw === '0' || raw === '0%' || raw.toLowerCase().includes('0% not started') || raw.toLowerCase().includes('not started');
    }
    const pctMatch = f.match(/^(\d+)%?$/);
    if (pctMatch) {
      const num = pctMatch[1];
      return raw === num || raw === `${num}%`;
    }
    if (f === 'unspecified' || f === 'unspecified%' || f === 'blank' || f === '-' || f === 'none') {
      return !raw || raw === '-' || raw.toLowerCase() === 'unspecified';
    }
    return raw.toLowerCase() === f || raw.toLowerCase().includes(f);
  };

  const matchesSepStatus = (recordSep: string, filterVal: string): boolean => {
    if (!filterVal || filterVal === 'ALL') return true;
    const raw = (recordSep || '').trim().toUpperCase();
    const f = filterVal.trim().toUpperCase();

    if (f.includes('YES') || f === 'SEP APPROVED (YES)') {
      return raw === 'YES' || raw.includes('YES');
    }
    if ((f.includes('NO') && !f.includes('NOTREQ')) || f === 'NO SEP (NO)') {
      return raw === 'NO' || raw.includes('NO');
    }
    if (f.includes('NOTREQ') || f.includes('NOT REQ')) {
      return raw.includes('NOTREQ') || raw.includes('NOT REQ');
    }
    if (f === 'UNSPECIFIED' || f === 'BLANK' || f === '-') {
      return !raw || raw === '-' || raw === 'UNSPECIFIED';
    }
    return raw === f;
  };

  const matchesCooStatus = (recordCoo: string, filterVal: string): boolean => {
    if (!filterVal || filterVal === 'ALL') return true;
    const raw = (recordCoo || '').trim().toLowerCase();
    const f = filterVal.trim().toLowerCase();

    if (f === 'unspecified' || f === 'blank' || f === '-') {
      return !raw || raw === '-' || raw === 'unspecified';
    }
    return raw === f || raw.includes(f);
  };

  const parseMultiFilter = (val: any): string[] => {
    if (!val) return [];
    const rawList = Array.isArray(val) ? val : [val];
    return rawList
      .flatMap((v) => String(v).split('||'))
      .map((s) => s.trim())
      .filter((s) => s !== '' && s.toUpperCase() !== 'ALL');
  };

  function filterRecords(records: SheetRecord[], query: any): SheetRecord[] {
    const search = ((query.search as string) || '').toLowerCase().trim();
    let unitsStatus = ((query.unitsStatus as string) || '').trim();
    const folderStatus = ((query.folderStatus as string) || '').trim();
    let incharge = ((query.incharge as string) || (query.category === 'inchargeStatus' ? (query.value as string) : '') || '').trim();
    const area = ((query.area as string) || '').trim();
    let project = ((query.project as string) || '').trim();
    const block = ((query.block as string) || '').trim();
    const lot = ((query.lot as string) || '').trim();
    const stage = ((query.stage as string) || '').trim();
    const priorityMoveIn = ((query.priorityMoveIn as string) || '').trim();
    const pwgUpdates = ((query.pwgUpdates as string) || '').trim();
    const kpiRemarks = ((query.kpiRemarks as string) || '').trim();
    let drillMetric = ((query.drillMetric as string) || '').trim();
    const month = ((query.month as string) || '').trim();
    const facStatus = ((query.facStatus as string) || (query.category === 'facStatus' ? (query.value as string) : '') || '').trim();
    const cooStatus = ((query.cooStatus as string) || (query.category === 'cooStatus' ? (query.value as string) : '') || '').trim();
    const sepStatus = ((query.sepStatus as string) || (query.category === 'sepStatus' ? (query.value as string) : '') || '').trim();

    if (!project && query.category === 'project' && query.value) {
      project = (query.value as string).trim();
    }

    const drillLabel = ((query.drillLabel as string) || '').toUpperCase();
    if (!unitsStatus && (drillLabel.includes('CRITICAL ONGOING') || drillLabel.includes('ONGOING DELAY') || drillLabel.includes('ONGOING UNITS'))) {
      unitsStatus = 'ONGOING';
    }
    if (!drillMetric && (drillLabel.includes('WITHIN 21 DAYS ENERGIZED') || drillLabel.includes('WITHIN 21 DAYS'))) {
      drillMetric = 'within21days';
    }

    let filtered = records;

    if (search) {
      filtered = filtered.filter((r) => {
        return (
          r.project.toLowerCase().includes(search) ||
          r.projectCode.toLowerCase().includes(search) ||
          r.developer.toLowerCase().includes(search) ||
          r.block.toLowerCase().includes(search) ||
          r.lot.toLowerCase().includes(search) ||
          r.incharge.toLowerCase().includes(search) ||
          r.areaSpe.toLowerCase().includes(search) ||
          r.unitsStatus.toLowerCase().includes(search) ||
          r.folderStatus.toLowerCase().includes(search) ||
          r.kpiRemarks.toLowerCase().includes(search) ||
          r.pwgUpdates.toLowerCase().includes(search) ||
          matchesFacStatus(r.facStatus, search) ||
          matchesCooStatus(r.cooStatus, search) ||
          matchesSepStatus(r.sepStatus, search)
        );
      });
    }

    const unitsStatusList = parseMultiFilter(unitsStatus);
    if (unitsStatusList.length > 0) {
      const targetSet = new Set(unitsStatusList.map((s) => s.toLowerCase()));
      filtered = filtered.filter((r) => targetSet.has((r.unitsStatus || 'Unknown').trim().toLowerCase()));
    }

    const folderStatusList = parseMultiFilter(folderStatus);
    if (folderStatusList.length > 0) {
      const targetSet = new Set(folderStatusList.map((s) => s.toLowerCase()));
      filtered = filtered.filter((r) => targetSet.has((r.folderStatus || 'Unassigned').trim().toLowerCase()));
    }

    const inchargeList = parseMultiFilter(incharge);
    if (inchargeList.length > 0) {
      const targetSet = new Set(inchargeList.map((s) => s.toLowerCase()));
      filtered = filtered.filter((r) => targetSet.has((r.incharge || 'Unassigned').trim().toLowerCase()));
    }

    const areaList = parseMultiFilter(area);
    if (areaList.length > 0) {
      const targetSet = new Set(areaList.map((s) => s.toLowerCase()));
      filtered = filtered.filter((r) => targetSet.has((r.areaSpe || 'Unknown').trim().toLowerCase()));
    }

    const projectList = parseMultiFilter(project);
    if (projectList.length > 0) {
      const targetSet = new Set(projectList.map((s) => s.toLowerCase()));
      filtered = filtered.filter((r) => targetSet.has((r.project || 'Unknown').trim().toLowerCase()));
    }

    const stageList = parseMultiFilter(stage);
    if (stageList.length > 0) {
      const targetSet = new Set(stageList.map((s) => s.toLowerCase()));
      filtered = filtered.filter((r) => targetSet.has((r.stages || 'Unspecified').trim().toLowerCase()));
    }

    const pwgUpdatesList = parseMultiFilter(pwgUpdates);
    if (pwgUpdatesList.length > 0) {
      filtered = filtered.filter((r) =>
        pwgUpdatesList.some((p) => {
          if (p === 'No Update' || p === 'Unassigned') {
            return !r.pwgUpdates || r.pwgUpdates === '-';
          }
          return (r.pwgUpdates || '').trim().toLowerCase() === p.toLowerCase();
        })
      );
    }

    const kpiRemarksList = parseMultiFilter(kpiRemarks);
    if (kpiRemarksList.length > 0) {
      filtered = filtered.filter((r) =>
        kpiRemarksList.some((k) => (r.kpiRemarks || '').toLowerCase().includes(k.toLowerCase()))
      );
    }

    const facStatusList = parseMultiFilter(facStatus);
    if (facStatusList.length > 0) {
      filtered = filtered.filter((r) => facStatusList.some((f) => matchesFacStatus(r.facStatus, f)));
    }

    const cooStatusList = parseMultiFilter(cooStatus);
    if (cooStatusList.length > 0) {
      filtered = filtered.filter((r) => cooStatusList.some((c) => matchesCooStatus(r.cooStatus, c)));
    }

    const sepStatusList = parseMultiFilter(sepStatus);
    if (sepStatusList.length > 0) {
      filtered = filtered.filter((r) => sepStatusList.some((s) => matchesSepStatus(r.sepStatus, s)));
    }

    if (drillMetric) {
      const m = drillMetric.toLowerCase();
      if (m === 'energized' || m === 'energized_other') {
        filtered = filtered.filter((r) => (r.unitsStatus || '').toUpperCase().includes('ENERGIZED'));
      } else if (m === 'ongoing') {
        filtered = filtered.filter((r) => (r.unitsStatus || '').toUpperCase().includes('ONGOING'));
      } else if (m === 'nys') {
        filtered = filtered.filter((r) => (r.unitsStatus || '').toUpperCase().includes('NYS') || (r.unitsStatus || '').toUpperCase().includes('NOT YET STARTED'));
      } else if (m === 'takenout') {
        filtered = filtered.filter((r) => (r.folderStatus || '').toUpperCase().includes('TAKEN OUT') || (r.folderStatus || '').toUpperCase().includes('TAKEOUT'));
      } else if (m === 'priority') {
        filtered = filtered.filter((r) => (r.priorityMoveIn || '').toUpperCase().includes('PRIORITY'));
      } else if (m === 'within21days') {
        filtered = filtered.filter((r) => isEnergizedWithin21Days(r.kpiRemarks));
      }
    }

    if (month) {
      const metric = query.metric || 'energized';
      filtered = filtered.filter((r) => {
        if (metric === 'takenOut') {
          const d = parseDateObj(r.takeoutDate);
          return d && `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` === month;
        } else if (metric === 'within21Days') {
          const d = parseDateObj(r.energizedDate);
          return (
            d &&
            `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` === month &&
            isEnergizedWithin21Days(r.kpiRemarks)
          );
        } else {
          const d = parseDateObj(r.energizedDate);
          return d && `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` === month;
        }
      });
    }

    if (block) {
      const blockList = block.split(/,|\|\|/).map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (blockList.length > 0) {
        const blockSet = new Set(blockList);
        filtered = filtered.filter((r) => blockSet.has((r.block || '').trim().toLowerCase()));
      }
    }

    if (lot) {
      const lotList = lot.split(/,|\|\|/).map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (lotList.length > 0) {
        const lotSet = new Set(lotList);
        filtered = filtered.filter((r) => lotSet.has((r.lot || '').trim().toLowerCase()));
      }
    }

    const priorityList = parseMultiFilter(priorityMoveIn);
    if (priorityList.length > 0) {
      filtered = filtered.filter((r) =>
        priorityList.some((p) => {
          const up = p.toUpperCase();
          if (up === 'PRIORITY') {
            return r.priorityMoveIn.toUpperCase().includes('PRIORITY');
          } else if (up === 'NON_PRIORITY') {
            return !r.priorityMoveIn.toUpperCase().includes('PRIORITY');
          }
          return r.priorityMoveIn.toLowerCase() === p.toLowerCase();
        })
      );
    }

    const startDateStr = ((query.startDate as string) || '').trim();
    const endDateStr = ((query.endDate as string) || '').trim();
    if (startDateStr || endDateStr) {
      const start = startDateStr ? new Date(startDateStr).getTime() : 0;
      const end = endDateStr ? new Date(`${endDateStr}T23:59:59.999Z`).getTime() : Infinity;

      filtered = filtered.filter((r) => {
        const eTime = parseRecordDate(r.energizedDate);
        const tTime = parseRecordDate(r.takeoutDate);
        if (eTime && eTime >= start && eTime <= end) return true;
        if (tTime && tTime >= start && tTime <= end) return true;
        return false;
      });
    }

    return filtered;
  }

  // API Route: Dynamic Analytics & Distribution (respecting active filters & date range)
  app.get('/api/sheets/analytics', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const records = await ensureCache(token);
      const filtered = filterRecords(records, req.query);

      let energizedCount = 0;
      let ongoingCount = 0;
      let nysCount = 0;
      let takenOutCount = 0;
      let priorityCount = 0;
      let within21DaysCount = 0;

      const monthlyTakenOutMap: Record<string, number> = {};
      const monthlyEnergizedMap: Record<string, number> = {};
      const monthlyWithin21Map: Record<string, number> = {};

      const kpiRemarksMap: Record<string, number> = {};
      const pwgUpdatesMap: Record<string, number> = {};
      const stagesMap: Record<string, number> = {};
      const facStatusMap: Record<string, number> = {};
      const cooStatusMap: Record<string, number> = {};
      const sepStatusMap: Record<string, number> = {};

      const monthKeysSet = new Set<string>();

      for (const r of filtered) {
        const uStatus = (r.unitsStatus || '').toUpperCase();
        if (uStatus.includes('ENERGIZED')) energizedCount++;
        else if (uStatus.includes('ONGOING')) ongoingCount++;
        else if (uStatus.includes('NYS')) nysCount++;

        const isTakenOut = (r.folderStatus || '').toUpperCase().includes('TAKEN OUT') || (r.folderStatus || '').toUpperCase().includes('TAKEOUT');
        if (isTakenOut) takenOutCount++;

        const isPriority = (r.priorityMoveIn || '').toUpperCase().includes('PRIORITY');
        if (isPriority) priorityCount++;

        const kpi = (r.kpiRemarks || '').trim();
        if (isEnergizedWithin21Days(r.kpiRemarks)) within21DaysCount++;

        // Categorical breakdowns
        if (kpi) {
          kpiRemarksMap[kpi] = (kpiRemarksMap[kpi] || 0) + 1;
        }

        const pwg = (r.pwgUpdates || '').trim() || 'No Update';
        pwgUpdatesMap[pwg] = (pwgUpdatesMap[pwg] || 0) + 1;

        const stage = r.stages || 'Unspecified';
        stagesMap[stage] = (stagesMap[stage] || 0) + 1;

        const fac = r.facStatus || 'Unspecified';
        facStatusMap[fac] = (facStatusMap[fac] || 0) + 1;

        const coo = r.cooStatus || 'Unspecified';
        cooStatusMap[coo] = (cooStatusMap[coo] || 0) + 1;

        const sep = r.sepStatus || 'Unspecified';
        sepStatusMap[sep] = (sepStatusMap[sep] || 0) + 1;

        // Monthly trends
        const tDate = parseDateObj(r.takeoutDate);
        if (tDate) {
          const mKey = `${tDate.getFullYear()}-${String(tDate.getMonth() + 1).padStart(2, '0')}`;
          monthlyTakenOutMap[mKey] = (monthlyTakenOutMap[mKey] || 0) + 1;
          monthKeysSet.add(mKey);
        }

        const eDate = parseDateObj(r.energizedDate);
        if (eDate) {
          const mKey = `${eDate.getFullYear()}-${String(eDate.getMonth() + 1).padStart(2, '0')}`;
          monthlyEnergizedMap[mKey] = (monthlyEnergizedMap[mKey] || 0) + 1;
          monthKeysSet.add(mKey);

          if (isEnergizedWithin21Days(r.kpiRemarks)) {
            monthlyWithin21Map[mKey] = (monthlyWithin21Map[mKey] || 0) + 1;
          }
        }
      }

      // Format monthly trend array (last 12 active months, sorted)
      const sortedMonthKeys = Array.from(monthKeysSet).sort();
      const recentMonthKeys = sortedMonthKeys.slice(-12);

      const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const monthlyTrend = recentMonthKeys.map((key) => {
        const [yearStr, monthStr] = key.split('-');
        const monthIndex = parseInt(monthStr, 10) - 1;
        const label = `${monthNames[monthIndex]} ${yearStr}`;
        return {
          key,
          label,
          takenOut: monthlyTakenOutMap[key] || 0,
          energized: monthlyEnergizedMap[key] || 0,
          within21Days: monthlyWithin21Map[key] || 0,
        };
      });

      const total = filtered.length || 1;

      const kpiRemarksDistribution = Object.entries(kpiRemarksMap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([label, count]) => ({
          label,
          count,
          percentage: Number(((count / total) * 100).toFixed(1)),
        }));

      const pwgUpdatesDistribution = Object.entries(pwgUpdatesMap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([label, count]) => ({
          label,
          count,
          percentage: Number(((count / total) * 100).toFixed(1)),
        }));

      const stagesDistribution = Object.entries(stagesMap)
        .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
        .map(([label, count]) => ({
          label,
          count,
          percentage: Number(((count / total) * 100).toFixed(1)),
        }));

      const facStatusDistribution = Object.entries(facStatusMap)
        .sort((a, b) => b[1] - a[1])
        .map(([label, count]) => ({
          label:
            label === '100'
              ? '100% Completed'
              : label === '0'
              ? '0% Not Started'
              : label === 'Unspecified' || !label
              ? 'Unspecified'
              : label.endsWith('%')
              ? label
              : `${label}%`,
          count,
          percentage: Number(((count / total) * 100).toFixed(1)),
        }));

      const cooStatusDistribution = Object.entries(cooStatusMap)
        .sort((a, b) => b[1] - a[1])
        .map(([label, count]) => ({
          label,
          count,
          percentage: Number(((count / total) * 100).toFixed(1)),
        }));

      const sepStatusDistribution = Object.entries(sepStatusMap)
        .sort((a, b) => b[1] - a[1])
        .map(([label, count]) => ({
          label: label === 'YES' ? 'SEP Approved (YES)' : label === 'NO' ? 'No SEP (NO)' : label,
          count,
          percentage: Number(((count / total) * 100).toFixed(1)),
        }));

      const verticalComparison = [
        { key: 'takenOut', label: 'Taken Out', count: takenOutCount },
        { key: 'priority', label: 'Priority', count: priorityCount },
        { key: 'energized', label: 'Energized', count: energizedCount },
        { key: 'within21Days', label: 'Within 21 Days', count: within21DaysCount },
        { key: 'ongoing', label: 'Ongoing Works', count: ongoingCount },
        { key: 'nys', label: 'Pending / NYS', count: nysCount },
      ];

      const recentRecords = filtered.slice(0, 5);

      const projectStatsMap: Record<string, { count: number; energized: number }> = {};
      for (const r of filtered) {
        if (r.project) {
          if (!projectStatsMap[r.project]) {
            projectStatsMap[r.project] = { count: 0, energized: 0 };
          }
          projectStatsMap[r.project].count++;
          if ((r.unitsStatus || '').toUpperCase().includes('ENERGIZED')) {
            projectStatsMap[r.project].energized++;
          }
        }
      }

      const topProjects = Object.entries(projectStatsMap)
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 5)
        .map(([name, stat], idx) => ({
          rank: idx + 1,
          name,
          count: stat.count,
          energized: stat.energized,
          percentage: stat.count > 0 ? Number(((stat.energized / stat.count) * 100).toFixed(1)) : 0,
        }));

      // Top 6 Projects with ENERGIZED - 1. WITHIN 21 DAYS
      const within21ProjectsMap: Record<string, { count: number; totalEnergized: number }> = {};
      // Top 6 Critical Ongoing Delay Projects from Takeout Date
      const ongoingDelayProjectsMap: Record<
        string,
        { count: number; totalOngoing: number; totalDelayDays: number; maxDelayDays: number }
      > = {};
      const todayTimestamp = new Date('2026-10-24').getTime();

      for (const r of filtered) {
        if (!r.project) continue;
        const projName = r.project;
        const u = (r.unitsStatus || '').toUpperCase();
        const k = (r.kpiRemarks || '').toUpperCase();

        // 1. Within 21 Days
        if (isEnergizedWithin21Days(r.kpiRemarks)) {
          if (!within21ProjectsMap[projName]) {
            within21ProjectsMap[projName] = { count: 0, totalEnergized: 0 };
          }
          within21ProjectsMap[projName].count++;
        }
        if (u.includes('ENERGIZED')) {
          if (!within21ProjectsMap[projName]) {
            within21ProjectsMap[projName] = { count: 0, totalEnergized: 0 };
          }
          within21ProjectsMap[projName].totalEnergized++;
        }

        // 2. Critical Ongoing Delay from Takeout Date
        if (u.includes('ONGOING')) {
          if (!ongoingDelayProjectsMap[projName]) {
            ongoingDelayProjectsMap[projName] = {
              count: 0,
              totalOngoing: 0,
              totalDelayDays: 0,
              maxDelayDays: 0,
            };
          }
          ongoingDelayProjectsMap[projName].totalOngoing++;

          const tStr = (r.takeoutDate || '').trim();
          if (tStr && tStr !== '-' && tStr !== '#N/A') {
            const tTime = parseRecordDate(tStr);
            if (tTime) {
              const delayDays = Math.max(0, Math.floor((todayTimestamp - tTime) / (1000 * 60 * 60 * 24)));
              ongoingDelayProjectsMap[projName].count++;
              ongoingDelayProjectsMap[projName].totalDelayDays += delayDays;
              if (delayDays > ongoingDelayProjectsMap[projName].maxDelayDays) {
                ongoingDelayProjectsMap[projName].maxDelayDays = delayDays;
              }
            }
          }
        }
      }

      const topWithin21Projects = Object.entries(within21ProjectsMap)
        .filter(([, stat]) => stat.count > 0)
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 6)
        .map(([name, stat], idx) => ({
          rank: idx + 1,
          name,
          count: stat.count,
          totalEnergized: stat.totalEnergized,
          percentage:
            stat.totalEnergized > 0
              ? Number(((stat.count / stat.totalEnergized) * 100).toFixed(1))
              : 100,
        }));

      const topCriticalOngoingDelayProjects = Object.entries(ongoingDelayProjectsMap)
        .filter(([, stat]) => stat.count > 0)
        .sort((a, b) => b[1].count - a[1].count || b[1].maxDelayDays - a[1].maxDelayDays)
        .slice(0, 6)
        .map(([name, stat], idx) => ({
          rank: idx + 1,
          name,
          count: stat.count,
          totalOngoing: stat.totalOngoing,
          avgDelayDays: Math.round(stat.totalDelayDays / stat.count),
          maxDelayDays: stat.maxDelayDays,
        }));

      // Compute Incharge Status Breakdown for RENZ, RONALD, MARK across 5 status categories
      const targetPeople = [
        { name: 'RENZ' as const, color: '#2563EB' },
        { name: 'RONALD' as const, color: '#0D9488' },
        { name: 'MARK' as const, color: '#7C3AED' },
      ];

      const statusCategories = [
        'TAKEN OUT',
        'ENERGIZED',
        'ENERGIZED - 1. WITHIN 21 DAYS',
        'ONGOING',
        'NYS',
      ];

      const peopleStatsMap: Record<
        string,
        {
          name: 'RENZ' | 'RONALD' | 'MARK';
          color: string;
          total: number;
          standardCounts: Record<string, number>;
          lifecycleCounts: Record<string, number>;
          unmatchedCount: number;
        }
      > = {
        RENZ: {
          name: 'RENZ',
          color: '#2563EB',
          total: 0,
          standardCounts: { 'TAKEN OUT': 0, 'ENERGIZED': 0, 'ENERGIZED - 1. WITHIN 21 DAYS': 0, 'ONGOING': 0, 'NYS': 0 },
          lifecycleCounts: { 'TAKEN OUT': 0, 'ENERGIZED': 0, 'ENERGIZED - 1. WITHIN 21 DAYS': 0, 'ONGOING': 0, 'NYS': 0 },
          unmatchedCount: 0,
        },
        RONALD: {
          name: 'RONALD',
          color: '#0D9488',
          total: 0,
          standardCounts: { 'TAKEN OUT': 0, 'ENERGIZED': 0, 'ENERGIZED - 1. WITHIN 21 DAYS': 0, 'ONGOING': 0, 'NYS': 0 },
          lifecycleCounts: { 'TAKEN OUT': 0, 'ENERGIZED': 0, 'ENERGIZED - 1. WITHIN 21 DAYS': 0, 'ONGOING': 0, 'NYS': 0 },
          unmatchedCount: 0,
        },
        MARK: {
          name: 'MARK',
          color: '#7C3AED',
          total: 0,
          standardCounts: { 'TAKEN OUT': 0, 'ENERGIZED': 0, 'ENERGIZED - 1. WITHIN 21 DAYS': 0, 'ONGOING': 0, 'NYS': 0 },
          lifecycleCounts: { 'TAKEN OUT': 0, 'ENERGIZED': 0, 'ENERGIZED - 1. WITHIN 21 DAYS': 0, 'ONGOING': 0, 'NYS': 0 },
          unmatchedCount: 0,
        },
      };

      const unmatchedDetails: {
        id: number;
        incharge: string;
        unitsStatus: string;
        folderStatus: string;
        project: string;
      }[] = [];

      for (const r of filtered) {
        const inc = (r.incharge || '').trim().toUpperCase();
        if (inc === 'RENZ' || inc === 'RONALD' || inc === 'MARK') {
          const pStat = peopleStatsMap[inc];
          pStat.total++;

          const u = (r.unitsStatus || '').trim().toUpperCase();
          const f = (r.folderStatus || '').trim().toUpperCase();

          // Strict status definitions per user request
          const isTaken = f.includes('TAKEN OUT') || f.includes('TAKEOUT');
          const isEnergized = u.includes('ENERGIZED');
          const isWithin21 = isEnergizedWithin21Days(r.kpiRemarks);
          const isOngoing = u.includes('ONGOING');
          const isNys = u.includes('NYS') || u.includes('NOT YET STARTED');

          // Taken out show only TAKEN OUT
          if (isTaken) {
            pStat.standardCounts['TAKEN OUT']++;
            pStat.lifecycleCounts['TAKEN OUT']++;
          }
          // Energized show only ENERGIZED
          if (isEnergized) {
            pStat.standardCounts['ENERGIZED']++;
            pStat.lifecycleCounts['ENERGIZED']++;
          }
          // ENERGIZED- 1.WITHIN 21 DAYS only show ENERGIZED- 1.WITHIN 21 DAYS
          if (isWithin21) {
            pStat.standardCounts['ENERGIZED - 1. WITHIN 21 DAYS']++;
            pStat.lifecycleCounts['ENERGIZED - 1. WITHIN 21 DAYS']++;
          }
          // Ongoing only show ONGOING
          if (isOngoing) {
            pStat.standardCounts['ONGOING']++;
            pStat.lifecycleCounts['ONGOING']++;
          }
          // NYS show only NYS
          if (isNys) {
            pStat.standardCounts['NYS']++;
            pStat.lifecycleCounts['NYS']++;
          }

          if (!isTaken && !isEnergized && !isOngoing && !isNys) {
            pStat.unmatchedCount++;
            if (unmatchedDetails.length < 50) {
              unmatchedDetails.push({
                id: r.id,
                incharge: r.incharge,
                unitsStatus: r.unitsStatus,
                folderStatus: r.folderStatus,
                project: r.project,
              });
            }
          }
        }
      }

      const inchargeStatusBreakdown = {
        categories: statusCategories,
        people: targetPeople.map((p) => peopleStatsMap[p.name]),
        unmatchedCount: unmatchedDetails.length,
        unmatchedDetails,
        totalAssignedUnits: targetPeople.reduce((acc, p) => acc + peopleStatsMap[p.name].total, 0),
      };

      res.json({
        success: true,
        analytics: {
          totalUnits: filtered.length,
          energizedCount,
          ongoingCount,
          nysCount,
          takenOutCount,
          priorityCount,
          within21DaysCount,
          monthlyTrend,
          kpiRemarksDistribution,
          pwgUpdatesDistribution,
          stagesDistribution,
          verticalComparison,
          facStatusDistribution,
          cooStatusDistribution,
          sepStatusDistribution,
          recentRecords,
          topProjects,
          topWithin21Projects,
          topCriticalOngoingDelayProjects,
          inchargeStatusBreakdown,
          distinctValues: cache.summary?.distinctValues || {
            projects: [],
            incharge: [],
            areas: [],
            folderStatuses: [],
            unitsStatuses: [],
            stages: [],
            pwgUpdates: [],
          },
          lastUpdated: cache.lastFetched,
        },
      });
    } catch (err: any) {
      console.error('Analytics computation error:', err);
      res.status(500).json({ success: false, error: err.message || 'Failed to compute analytics' });
    }
  });

  const SNAPSHOTS_FILE = path.resolve(__dirname, 'data', 'weekly_snapshots.json');

  function loadWeeklySnapshots(): Record<string, any> {
    try {
      if (fs.existsSync(SNAPSHOTS_FILE)) {
        const raw = fs.readFileSync(SNAPSHOTS_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        return parsed.snapshots || {};
      }
    } catch (e) {
      console.error('Failed to read weekly snapshots:', e);
    }
    return {};
  }

  function saveWeeklySnapshots(snapshots: Record<string, any>) {
    try {
      const dir = path.dirname(SNAPSHOTS_FILE);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(
        SNAPSHOTS_FILE,
        JSON.stringify(
          {
            updatedAt: new Date().toISOString(),
            timezone: 'Asia/Manila',
            snapshots,
          },
          null,
          2
        ),
        'utf-8'
      );
    } catch (e) {
      console.error('Failed to save weekly snapshots:', e);
    }
  }

  function getWeekRangeMondayToSunday(dateStr: string) {
    if (!dateStr || dateStr === '-' || dateStr === '#N/A') return null;
    const parts = dateStr.split('/');
    let d: Date;
    if (parts.length === 3) {
      d = new Date(Date.UTC(parseInt(parts[2]), parseInt(parts[0]) - 1, parseInt(parts[1])));
    } else {
      d = new Date(dateStr);
    }
    if (isNaN(d.getTime())) return null;

    // Timezone: Asia/Manila (UTC+8)
    const manilaTime = new Date(d.getTime() + 8 * 3600 * 1000);
    const day = manilaTime.getUTCDay(); // 0 is Sun, 1 is Mon...
    const diffToMon = (day === 0 ? -6 : 1) - day;

    const mon = new Date(manilaTime);
    mon.setUTCDate(manilaTime.getUTCDate() + diffToMon);

    const sun = new Date(mon);
    sun.setUTCDate(sun.getUTCDate() + 6);

    const monStr = mon.toISOString().split('T')[0];
    const sunStr = sun.toISOString().split('T')[0];

    const mNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const label =
      mNames[mon.getUTCMonth()] +
      ' ' +
      mon.getUTCDate() +
      '–' +
      (mon.getUTCMonth() === sun.getUTCMonth()
        ? sun.getUTCDate()
        : mNames[sun.getUTCMonth()] + ' ' + sun.getUTCDate());

    const fullLabel = `${label}, ${mon.getUTCFullYear()}`;

    return {
      monStr,
      sunStr,
      label,
      fullLabel,
      weekKey: `${monStr}_${sunStr}`,
      monTime: mon.getTime(),
      sunTime: sun.getTime(),
    };
  }

  function getRecordUpdatedDate(r: SheetRecord): string {
    return (
      r.raw['Updated Date'] ||
      r.raw['Date Updated'] ||
      r.raw['Update Date'] ||
      r.energizedDate ||
      r.takeoutDate ||
      ''
    );
  }

  function calculateWeeklyMatrix(records: SheetRecord[], query: any) {
    // Dynamic Present Week calculation in Asia/Manila (UTC+8)
    const now = new Date();
    const manilaNow = new Date(now.getTime() + 8 * 3600 * 1000);
    const manilaIsoToday = manilaNow.toISOString().split('T')[0];
    const currentWeekInfo = getWeekRangeMondayToSunday(manilaIsoToday)!;
    const currentWeekKey = currentWeekInfo.weekKey;
    const baselineWeekInfo = getWeekRangeMondayToSunday('2026-07-27')!;
    const baselineWeekKey = baselineWeekInfo.weekKey; // '2026-07-27_2026-08-02'
    const baselineMonTime = baselineWeekInfo.monTime;

    let filtered = filterRecords(records, query);
    const datePreset = ((query.datePreset as string) || 'all').trim();
    const takeoutStatus = ((query.takeoutStatus as string) || '').trim();
    const updatedStartDate = ((query.updatedStartDate as string) || '').trim();
    const updatedEndDate = ((query.updatedEndDate as string) || '').trim();
    const takeoutStartDate = ((query.takeoutStartDate as string) || '').trim();
    const takeoutEndDate = ((query.takeoutEndDate as string) || '').trim();

    if (takeoutStatus === 'with_takeout') {
      filtered = filtered.filter((r) => r.takeoutDate && r.takeoutDate !== '-' && r.takeoutDate !== '#N/A');
    } else if (takeoutStatus === 'without_takeout') {
      filtered = filtered.filter((r) => !r.takeoutDate || r.takeoutDate === '-' || r.takeoutDate === '#N/A');
    }

    if (updatedStartDate || updatedEndDate) {
      const start = updatedStartDate ? new Date(updatedStartDate).getTime() : 0;
      const end = updatedEndDate ? new Date(`${updatedEndDate}T23:59:59.999Z`).getTime() : Infinity;
      filtered = filtered.filter((r) => {
        const uDate = getRecordUpdatedDate(r);
        const t = parseRecordDate(uDate);
        return t ? t >= start && t <= end : false;
      });
    }

    if (takeoutStartDate || takeoutEndDate) {
      const start = takeoutStartDate ? new Date(takeoutStartDate).getTime() : 0;
      const end = takeoutEndDate ? new Date(`${takeoutEndDate}T23:59:59.999Z`).getTime() : Infinity;
      filtered = filtered.filter((r) => {
        const t = parseRecordDate(r.takeoutDate);
        return t ? t >= start && t <= end : false;
      });
    }

    const weekMap = new Map<
      string,
      {
        weekKey: string;
        monStr: string;
        sunStr: string;
        label: string;
        fullLabel: string;
        monTime: number;
        sunTime: number;
        isLive: boolean;
        status: 'LIVE' | 'FINAL';
      }
    >();

    // Pre-populate all weekly columns starting from baseline "Jul 27-Aug 2" to current week
    let currentIter = new Date('2026-07-27T00:00:00Z');
    const endIter = new Date(`${currentWeekInfo.sunStr}T23:59:59Z`);
    while (currentIter.getTime() <= endIter.getTime()) {
      const iterStr = currentIter.toISOString().split('T')[0];
      const wInfo = getWeekRangeMondayToSunday(iterStr);
      if (wInfo) {
        const isLive = wInfo.weekKey === currentWeekKey;
        weekMap.set(wInfo.weekKey, {
          ...wInfo,
          isLive,
          status: isLive ? 'LIVE' : 'FINAL',
        });
      }
      currentIter.setUTCDate(currentIter.getUTCDate() + 7);
    }

    const kpiRemarksSet = new Set<string>();
    const projectsSet = new Set<string>();

    const seenUnitsKpi = new Set<string>();
    const seenUnitsTakeout = new Set<string>();

    let totalTakeouts = 0;
    let recordsUpdatedThisWeek = 0;

    const liveKpiCounts = new Map<string, Map<string, number>>();
    const liveTakeoutCounts = new Map<string, Map<string, number>>();

    filtered.forEach((r) => {
      const unitKey = `${r.projectCode || r.project}__${r.block}__${r.lot}__${r.id}`;
      const kpi = (r.kpiRemarks || '').trim();
      const proj = (r.project || '').trim() || 'Unknown Project';
      projectsSet.add(proj);

      if (kpi && kpi.toLowerCase() !== 'unassigned remarks' && kpi.toLowerCase() !== 'unassigned' && kpi !== '-') {
        kpiRemarksSet.add(kpi);
      }

      const hasValidTakeout = r.takeoutDate && r.takeoutDate !== '-' && r.takeoutDate !== '#N/A';
      if (hasValidTakeout && !seenUnitsTakeout.has(unitKey)) {
        seenUnitsTakeout.add(unitKey);
        totalTakeouts++;

        let tWeek = getWeekRangeMondayToSunday(r.takeoutDate);
        if (!tWeek || tWeek.monTime < baselineMonTime) {
          tWeek = baselineWeekInfo;
        }

        if (tWeek) {
          if (!weekMap.has(tWeek.weekKey)) {
            const isLive = tWeek.weekKey === currentWeekKey;
            weekMap.set(tWeek.weekKey, {
              ...tWeek,
              isLive,
              status: isLive ? 'LIVE' : 'FINAL',
            });
          }

          if (!liveTakeoutCounts.has(proj)) {
            liveTakeoutCounts.set(proj, new Map<string, number>());
          }
          const pMap = liveTakeoutCounts.get(proj)!;
          pMap.set(tWeek.weekKey, (pMap.get(tWeek.weekKey) || 0) + 1);
        }
      }

      const updatedDateStr = getRecordUpdatedDate(r);
      let uWeek = getWeekRangeMondayToSunday(updatedDateStr);
      // On KPI Remarks: Any data not covered before Jul 27-Aug 2 is mapped to first column "Jul 27-Aug 2"
      if (!uWeek || uWeek.monTime < baselineMonTime) {
        uWeek = baselineWeekInfo;
      }

      if (!seenUnitsKpi.has(unitKey)) {
        seenUnitsKpi.add(unitKey);

        if (uWeek.weekKey === currentWeekKey) {
          recordsUpdatedThisWeek++;
        }

        if (!weekMap.has(uWeek.weekKey)) {
          const isLive = uWeek.weekKey === currentWeekKey;
          weekMap.set(uWeek.weekKey, {
            ...uWeek,
            isLive,
            status: isLive ? 'LIVE' : 'FINAL',
          });
        }

        // Remove Unassigned Remarks - only track actual non-empty remarks
        if (kpi && kpi.toLowerCase() !== 'unassigned remarks' && kpi.toLowerCase() !== 'unassigned' && kpi !== '-') {
          kpiRemarksSet.add(kpi);

          if (!liveKpiCounts.has(kpi)) {
            liveKpiCounts.set(kpi, new Map<string, number>());
          }
          const kMap = liveKpiCounts.get(kpi)!;
          kMap.set(uWeek.weekKey, (kMap.get(uWeek.weekKey) || 0) + 1);
        }
      }
    });

    let sortedWeeks = Array.from(weekMap.values()).sort((a, b) => a.monTime - b.monTime);

    const currentTimestamp = currentWeekInfo.sunTime;
    if (datePreset === '30d') {
      const cutoff = currentTimestamp - 30 * 86400000;
      sortedWeeks = sortedWeeks.filter((w) => w.sunTime >= cutoff);
    } else if (datePreset === '60d') {
      const cutoff = currentTimestamp - 60 * 86400000;
      sortedWeeks = sortedWeeks.filter((w) => w.sunTime >= cutoff);
    } else if (datePreset === '90d') {
      const cutoff = currentTimestamp - 90 * 86400000;
      sortedWeeks = sortedWeeks.filter((w) => w.sunTime >= cutoff);
    } else if (datePreset === '180d') {
      const cutoff = currentTimestamp - 180 * 86400000;
      sortedWeeks = sortedWeeks.filter((w) => w.sunTime >= cutoff);
    }

    if (!sortedWeeks.some((w) => w.weekKey === currentWeekKey)) {
      sortedWeeks.push({
        ...currentWeekInfo,
        isLive: true,
        status: 'LIVE',
      });
    }

    // Freeze & Finalize Past Ended Weeks / Keep Present Week LIVE
    const snapshots = loadWeeklySnapshots();
    let hasNewSnapshots = false;

    const filterKey = (query.project || query.incharge || query.area || query.unitsStatus || query.folderStatus)
      ? `${query.project || ''}__${query.incharge || ''}__${query.area || ''}__${query.unitsStatus || ''}__${query.folderStatus || ''}`
      : 'global';

    sortedWeeks.forEach((w) => {
      const isPastEndedWeek = !w.isLive && w.weekKey !== currentWeekKey;

      if (isPastEndedWeek) {
        if (!snapshots[w.weekKey]) {
          snapshots[w.weekKey] = {
            weekKey: w.weekKey,
            label: w.label,
            fullLabel: w.fullLabel,
            status: 'FINAL',
            frozenAt: new Date().toISOString(),
            kpiByFilter: {},
            takeoutByFilter: {},
          };
        }
        if (!snapshots[w.weekKey].kpiByFilter) {
          snapshots[w.weekKey].kpiByFilter = {};
        }
        if (!snapshots[w.weekKey].takeoutByFilter) {
          snapshots[w.weekKey].takeoutByFilter = {};
        }

        // Freeze if not already snapshotted for this filter configuration
        if (!snapshots[w.weekKey].kpiByFilter[filterKey]) {
          const weekKpi: Record<string, number> = {};
          liveKpiCounts.forEach((counts, kpi) => {
            const c = counts.get(w.weekKey) || 0;
            if (c > 0) weekKpi[kpi] = c;
          });
          snapshots[w.weekKey].kpiByFilter[filterKey] = weekKpi;
          hasNewSnapshots = true;
        }

        if (!snapshots[w.weekKey].takeoutByFilter[filterKey]) {
          const weekTakeout: Record<string, number> = {};
          liveTakeoutCounts.forEach((counts, proj) => {
            const c = counts.get(w.weekKey) || 0;
            if (c > 0) weekTakeout[proj] = c;
          });
          snapshots[w.weekKey].takeoutByFilter[filterKey] = weekTakeout;
          hasNewSnapshots = true;
        }
      }
    });

    if (hasNewSnapshots) {
      saveWeeklySnapshots(snapshots);
    }

    const sortedKpiRemarks = Array.from(kpiRemarksSet).sort((a, b) => a.localeCompare(b));
    const finalizedKpiCounts = new Map<string, Record<string, number>>();
    const finalizedTakeoutCounts = new Map<string, Record<string, number>>();

    sortedWeeks.forEach((w) => {
      const isPastEndedWeek = !w.isLive && w.weekKey !== currentWeekKey;
      const weekKpi: Record<string, number> = {};
      const weekTakeout: Record<string, number> = {};

      if (isPastEndedWeek && snapshots[w.weekKey]?.kpiByFilter?.[filterKey]) {
        // FROZEN & FINAL: Use permanently locked snapshot data for ended week
        const frozenKpi = snapshots[w.weekKey].kpiByFilter[filterKey];
        sortedKpiRemarks.forEach((kpi) => {
          weekKpi[kpi] = frozenKpi[kpi] || 0;
        });

        const frozenTakeout = snapshots[w.weekKey].takeoutByFilter?.[filterKey] || {};
        projectsSet.forEach((proj) => {
          weekTakeout[proj] = frozenTakeout[proj] || 0;
        });
      } else {
        // PRESENT WEEK: LIVE and dynamic from real-time incoming Google Sheet data
        liveKpiCounts.forEach((counts, kpi) => {
          weekKpi[kpi] = counts.get(w.weekKey) || 0;
        });
        liveTakeoutCounts.forEach((counts, proj) => {
          weekTakeout[proj] = counts.get(w.weekKey) || 0;
        });
      }

      finalizedKpiCounts.set(w.weekKey, weekKpi);
      finalizedTakeoutCounts.set(w.weekKey, weekTakeout);
    });

    // 5. Cumulative KPI Matrix calculation across reporting weeks
    let runningCumulative: Record<string, number> = {};
    let runningGrandTotal = 0;

    const finalizedCumulativeKpiCounts = new Map<string, Record<string, number>>();
    const weeklyGrandTotals: Record<string, number> = {};
    const cumulativeGrandTotals: Record<string, number> = {};

    sortedWeeks.forEach((w) => {
      const weekKpi = finalizedKpiCounts.get(w.weekKey) || {};
      let weekTotal = 0;
      const currentCumulativeForWeek: Record<string, number> = {};

      sortedKpiRemarks.forEach((kpi) => {
        const count = weekKpi[kpi] || 0;
        weekTotal += count;
        currentCumulativeForWeek[kpi] = (runningCumulative[kpi] || 0) + count;
      });

      runningCumulative = { ...currentCumulativeForWeek };
      runningGrandTotal += weekTotal;

      finalizedCumulativeKpiCounts.set(w.weekKey, currentCumulativeForWeek);
      weeklyGrandTotals[w.weekKey] = weekTotal;
      cumulativeGrandTotals[w.weekKey] = runningGrandTotal;
    });

    const cumulativeKpiRows = sortedKpiRemarks.map((kpi) => {
      const weeklyCounts: Record<string, number> = {};
      const cumulativeCounts: Record<string, number> = {};

      sortedWeeks.forEach((w) => {
        const weekKpiMap = finalizedKpiCounts.get(w.weekKey) || {};
        const cumKpiMap = finalizedCumulativeKpiCounts.get(w.weekKey) || {};

        weeklyCounts[w.weekKey] = weekKpiMap[kpi] || 0;
        cumulativeCounts[w.weekKey] = cumKpiMap[kpi] || 0;
      });

      const lastWeekKey = sortedWeeks[sortedWeeks.length - 1]?.weekKey;
      const cumulativeTotal = lastWeekKey ? cumulativeCounts[lastWeekKey] || 0 : 0;

      return {
        kpiRemark: kpi,
        weeklyCounts,
        cumulativeCounts,
        cumulativeTotal,
      };
    });

    const cumulativeWeeks = sortedWeeks.map((w) => ({
      weekKey: w.weekKey,
      startDate: w.monStr,
      endDate: w.sunStr,
      label: w.label,
      fullLabel: w.fullLabel,
      isLive: w.isLive,
      status: w.status,
      weekTotal: weeklyGrandTotals[w.weekKey] || 0,
      cumulativeGrandTotal: cumulativeGrandTotals[w.weekKey] || 0,
    }));

    const kpiGrandTotals: Record<string, number> = {};
    sortedWeeks.forEach((w) => {
      kpiGrandTotals[w.weekKey] = 0;
    });
    let overallKpiTotal = 0;

    const kpiMatrixRows = sortedKpiRemarks.map((kpi) => {
      const counts: Record<string, number> = {};
      let rowTotal = 0;

      sortedWeeks.forEach((w) => {
        const weekKpiMap = finalizedKpiCounts.get(w.weekKey) || {};
        const count = weekKpiMap[kpi] || 0;
        counts[w.weekKey] = count;
        rowTotal += count;
        kpiGrandTotals[w.weekKey] = (kpiGrandTotals[w.weekKey] || 0) + count;
      });

      overallKpiTotal += rowTotal;

      return {
        kpiRemark: kpi,
        counts,
        total: rowTotal,
      };
    });

    const sortedProjects = Array.from(projectsSet).sort().slice(0, 50);
    const takeoutWeeklyTotals: Record<string, number> = {};
    sortedWeeks.forEach((w) => {
      takeoutWeeklyTotals[w.weekKey] = 0;
    });
    let overallTakeoutTotal = 0;

    const takeoutMatrixRows = sortedProjects
      .map((proj) => {
        const counts: Record<string, number> = {};
        let rowTotal = 0;

        sortedWeeks.forEach((w) => {
          const weekTakeoutMap = finalizedTakeoutCounts.get(w.weekKey) || {};
          const count = weekTakeoutMap[proj] || 0;
          counts[w.weekKey] = count;
          rowTotal += count;
          takeoutWeeklyTotals[w.weekKey] = (takeoutWeeklyTotals[w.weekKey] || 0) + count;
        });

        overallTakeoutTotal += rowTotal;

        return {
          project: proj,
          incharge: '',
          counts,
          total: rowTotal,
        };
      })
      .filter((r) => r.total > 0)
      .sort((a, b) => b.total - a.total);

    const kpiTrendChart = sortedWeeks.map((w) => {
      const weekKpiMap = finalizedKpiCounts.get(w.weekKey) || {};
      const total = kpiGrandTotals[w.weekKey] || 0;
      return {
        weekKey: w.weekKey,
        label: w.label,
        total,
        isLive: w.isLive,
        byKpi: weekKpiMap,
      };
    });

    const takeoutTrendChart = sortedWeeks.map((w) => {
      const takeoutCount = takeoutWeeklyTotals[w.weekKey] || 0;
      return {
        weekKey: w.weekKey,
        label: w.label,
        takeoutCount,
        isLive: w.isLive,
      };
    });

    const weeksResult = sortedWeeks.map((w) => ({
      weekKey: w.weekKey,
      startDate: w.monStr,
      endDate: w.sunStr,
      label: w.label,
      fullLabel: w.fullLabel,
      isLive: w.isLive,
      status: w.status,
      totalRecords: kpiGrandTotals[w.weekKey] || 0,
      totalTakeouts: takeoutWeeklyTotals[w.weekKey] || 0,
    }));

    return {
      success: true,
      timezone: 'Asia/Manila',
      currentWeekKey,
      summaryCards: {
        totalRecords: filtered.length,
        totalTakeouts,
        activeKpiRemarksCount: kpiRemarksSet.size,
        recordsUpdatedThisWeek,
      },
      weeks: weeksResult,
      kpiMatrix: {
        rows: kpiMatrixRows,
        grandTotals: {
          counts: kpiGrandTotals,
          overallTotal: overallKpiTotal,
        },
      },
      cumulativeKpiMatrix: {
        weeks: cumulativeWeeks,
        rows: cumulativeKpiRows,
        grandTotals: {
          weeklyCounts: weeklyGrandTotals,
          cumulativeCounts: cumulativeGrandTotals,
          cumulativeGrandTotal: runningGrandTotal,
        },
        totalUniqueKpis: sortedKpiRemarks.length,
      },
      takeoutMatrix: {
        rows: takeoutMatrixRows,
        weeklyTotals: {
          counts: takeoutWeeklyTotals,
          overallTotal: overallTakeoutTotal,
        },
      },
      kpiTrendChart,
      takeoutTrendChart,
      allKpiRemarks: sortedKpiRemarks,
      allProjects: Array.from(projectsSet).sort(),
      lastUpdated: cache.lastFetched,
    };
  }

  // API Route: Weekly KPI Remarks & Takeout Matrix Dashboard
  app.get('/api/sheets/weekly-matrix', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const records = await ensureCache(token);
      const data = calculateWeeklyMatrix(records, req.query);
      res.json(data);
    } catch (err: any) {
      console.error('Weekly matrix computation error:', err);
      res.status(500).json({ success: false, error: err.message || 'Failed to compute weekly matrix' });
    }
  });

  // API Route: Cumulative Weekly KPI Matrix
  app.get('/api/sheets/cumulative-kpi-matrix', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const records = await ensureCache(token);
      const data = calculateWeeklyMatrix(records, req.query);
      res.json({
        success: true,
        timezone: data.timezone,
        currentWeekKey: data.currentWeekKey,
        weeks: data.cumulativeKpiMatrix.weeks,
        rows: data.cumulativeKpiMatrix.rows,
        grandTotals: data.cumulativeKpiMatrix.grandTotals,
        totalUniqueKpis: data.cumulativeKpiMatrix.totalUniqueKpis,
        lastUpdated: data.lastUpdated,
      });
    } catch (err: any) {
      console.error('Cumulative KPI matrix error:', err);
      res.status(500).json({ success: false, error: err.message || 'Failed to compute cumulative KPI matrix' });
    }
  });

  // API Route: Manual Snapshot / Freeze Week
  app.post('/api/sheets/weekly-matrix/freeze', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const records = await ensureCache(token);
      const data = calculateWeeklyMatrix(records, req.query);
      res.json({
        success: true,
        message: 'Historical week snapshots updated and frozen to disk successfully',
        data,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // API Route: Drill-Down Breakdown (In charge, Project, KPI Remarks, PWG Updates)
  app.get('/api/sheets/drilldown', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const records = await ensureCache(token);
      const filtered = filterRecords(records, req.query);

      const total = filtered.length || 1;

      // 1. In charge breakdown
      const inchargeMap: Record<string, number> = {};
      // 2. Project breakdown
      const projectMap: Record<string, number> = {};
      // 3. KPI Remarks breakdown
      const kpiRemarksMap: Record<string, number> = {};
      // 4. PWG Updates breakdown
      const pwgUpdatesMap: Record<string, number> = {};

      for (const r of filtered) {
        const inch = (r.incharge || '').trim() || 'Unassigned';
        inchargeMap[inch] = (inchargeMap[inch] || 0) + 1;

        const proj = (r.project || '').trim() || 'Unknown Project';
        projectMap[proj] = (projectMap[proj] || 0) + 1;

        const kpi = (r.kpiRemarks || '').trim();
        if (kpi && kpi.toLowerCase() !== 'unassigned remarks' && kpi.toLowerCase() !== 'unassigned' && kpi !== '-') {
          kpiRemarksMap[kpi] = (kpiRemarksMap[kpi] || 0) + 1;
        }

        const pwg = (r.pwgUpdates || '').trim() || 'No PWG Update';
        pwgUpdatesMap[pwg] = (pwgUpdatesMap[pwg] || 0) + 1;
      }

      const inchargeBreakdown = Object.entries(inchargeMap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([label, count]) => ({
          label,
          count,
          percentage: Number(((count / total) * 100).toFixed(1)),
        }));

      const projectBreakdown = Object.entries(projectMap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([label, count]) => ({
          label,
          count,
          percentage: Number(((count / total) * 100).toFixed(1)),
        }));

      const kpiRemarksBreakdown = Object.entries(kpiRemarksMap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([label, count]) => ({
          label,
          count,
          percentage: Number(((count / total) * 100).toFixed(1)),
        }));

      const pwgUpdatesBreakdown = Object.entries(pwgUpdatesMap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([label, count]) => ({
          label,
          count,
          percentage: Number(((count / total) * 100).toFixed(1)),
        }));

      const drillLabel = (req.query.drillLabel as string) || (req.query.value as string) || 'Visual Drill-Down';

      res.json({
        success: true,
        drilldown: {
          title: drillLabel,
          subtitle: `${filtered.length.toLocaleString()} matching units identified in active selection`,
          target: {
            category: req.query.category || 'general',
            value: (req.query.value as string) || '',
            label: drillLabel,
            metric: req.query.metric as string,
            month: req.query.month as string,
            unitsStatus: (req.query.unitsStatus as string) || undefined,
            folderStatus: (req.query.folderStatus as string) || undefined,
            incharge: (req.query.incharge as string) || undefined,
          },
          totalUnits: filtered.length,
          inchargeBreakdown,
          projectBreakdown,
          kpiRemarksBreakdown,
          pwgUpdatesBreakdown,
          sampleRecords: filtered.slice(0, 25),
          drillFilterParams: req.query,
        },
      });
    } catch (err: any) {
      console.error('Drilldown error:', err);
      res.status(500).json({ success: false, error: err.message || 'Failed to compute drill-down' });
    }
  });

  // API Route: Paginated & Filtered Records
  app.get('/api/sheets/records', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const records = await ensureCache(token);

      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const pageSize = Math.min(100, Math.max(5, parseInt(req.query.pageSize as string) || 25));

      const filtered = filterRecords(records, req.query);
      const totalMatches = filtered.length;
      const totalPages = Math.ceil(totalMatches / pageSize) || 1;
      const startIndex = (page - 1) * pageSize;
      const paginatedRecords = filtered.slice(startIndex, startIndex + pageSize);

      res.json({
        success: true,
        records: paginatedRecords,
        pagination: {
          page,
          pageSize,
          totalRecords: totalMatches,
          totalPages,
          hasPrev: page > 1,
          hasNext: page < totalPages,
        },
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Failed to query records',
      });
    }
  });

  // API Route: Export Filtered CSV
  app.get('/api/sheets/export-csv', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const records = await ensureCache(token);
      const filtered = filterRecords(records, req.query);

      const columns: { header: string; get: (r: SheetRecord) => string }[] = [
        { header: 'Unit ID', get: (r) => String(r.id) },
        { header: 'Project Code', get: (r) => r.projectCode },
        { header: 'Developer', get: (r) => r.developer },
        { header: 'Project Name', get: (r) => r.project },
        { header: 'Block', get: (r) => r.block },
        { header: 'Lot', get: (r) => r.lot },
        { header: 'Unit Status', get: (r) => r.unitsStatus },
        { header: 'Folder Status', get: (r) => r.folderStatus },
        { header: 'Priority Move-In', get: (r) => r.priorityMoveIn || 'No' },
        { header: 'Area / SPE', get: (r) => r.areaSpe },
        { header: 'Personnel In Charge', get: (r) => r.incharge },
        { header: 'Energized Date', get: (r) => r.energizedDate },
        { header: 'Takeout Date', get: (r) => r.takeoutDate },
        { header: 'Completion Percentage', get: (r) => r.percentage },
        { header: 'Progression Stage', get: (r) => r.stages },
        { header: 'Final E-Target', get: (r) => r.finalETarget },
        { header: 'MMS Application Date', get: (r) => r.mmsApplicationDate },
        { header: 'FAC Batch', get: (r) => r.facBatch },
        { header: 'FAC Status', get: (r) => r.facStatus },
        { header: 'FAC Adjusted Target', get: (r) => r.facAdjustedTarget },
        { header: 'COO Status', get: (r) => r.cooStatus },
        { header: 'COO Adjusted Target', get: (r) => r.cooAdjustedTarget },
        { header: 'SEP Status', get: (r) => r.sepStatus },
        { header: 'SEP Adjusted Target', get: (r) => r.sepAdjustedTarget },
        { header: 'PWG CFEI Status', get: (r) => r.pwgCfeiStatus },
        { header: 'PWG JO Award Status', get: (r) => r.pwgJoAwardStatus },
        { header: 'PWG Updates', get: (r) => r.pwgUpdates },
        { header: 'PWG Remarks', get: (r) => r.pwgRemarks },
        { header: 'Job Order (JO)', get: (r) => r.jo },
        { header: 'KPI Remarks', get: (r) => r.kpiRemarks },
      ];

      const escapeVal = (val: string) => {
        const str = val == null ? '' : String(val);
        if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
          return `"${str.replace(/"/g, '""')}"`;
        }
        return `"${str}"`;
      };

      const headerLine = columns.map((c) => escapeVal(c.header)).join(',');
      const rowsLines = filtered.map((r) => columns.map((c) => escapeVal(c.get(r))).join(','));
      const csvContent = [headerLine, ...rowsLines].join('\r\n');

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="energization_filtered_units.csv"');
      res.send(csvContent);
    } catch (err: any) {
      console.error('CSV export failed:', err);
      res.status(500).json({ success: false, error: err.message || 'Failed to export CSV' });
    }
  });

  // API Route: Single Record by ID
  app.get('/api/sheets/record/:id', async (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      const token = getAuthToken(req);
      const records = await ensureCache(token);
      const record = records.find((r) => r.id === id);
      if (!record) {
        return res.status(404).json({ success: false, error: 'Record not found' });
      }
      res.json({ success: true, record });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // API Route: Manual Invalidation & Refresh
  app.post('/api/sheets/refresh', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const records = await ensureCache(token, true);
      res.json({
        success: true,
        message: 'Spreadsheet cache refreshed successfully',
        totalRecords: records.length,
        lastUpdated: cache.lastFetched,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err.message || 'Failed to refresh cache',
      });
    }
  });

  // =========================================================================
  // PWG Documentation: JO Creation Persistence & Live Sheet Integration
  // =========================================================================
  const JOB_ORDERS_FILE = path.resolve(__dirname, 'data', 'job_orders.json');
  const JO_SOURCE_CONFIG_FILE = path.resolve(__dirname, 'data', 'jo_source_config.json');
  const JO_SHEETS_SNAPSHOT_FILE = path.resolve(__dirname, 'data', 'jo_sheets_snapshot.json');
  const JO_APPROVALS_FILE = path.resolve(__dirname, 'data', 'jo_approvals.json');

  const DEFAULT_AUTHORIZED_APPROVERS = [
    'jmerquiado@gmail.com',
    'jmerquiado.apec@gmail.com',
    'joshsombrero.apec@gmail.com',
    'jsombrero19@gmail.com',
  ];

  function getAuthorizedApprovers(): Set<string> {
    const set = new Set<string>(DEFAULT_AUTHORIZED_APPROVERS);
    const extra = String(process.env.AUTHORIZED_JO_APPROVERS || '');
    for (const part of extra.split(',')) {
      const normalized = part.trim().toLowerCase();
      if (normalized && normalized.includes('@')) {
        set.add(normalized);
      }
    }
    return set;
  }

  interface PersistedJoApproval {
    spreadsheetId: string;
    region: JoSheetRegion;
    joNo: string;
    rowNumber: number;
    targetColumn: string;
    status: string;
    approvedBy: string;
    approvedAt: string;
    syncedToGoogleSheet: boolean;
  }

  function makeJoApprovalKey(spreadsheetId: string, region: JoSheetRegion, joNo: string): string {
    return `${spreadsheetId.trim()}::${region}::${joNo.trim().toUpperCase()}`;
  }

  function loadJoApprovals(): Record<string, PersistedJoApproval> {
    try {
      if (!fs.existsSync(JO_APPROVALS_FILE)) return {};
      const raw = fs.readFileSync(JO_APPROVALS_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
      console.warn('Could not read JO approvals file:', err);
      return {};
    }
  }

  function writeJoApprovalsMap(approvals: Record<string, PersistedJoApproval>): void {
    try {
      const dir = path.dirname(JO_APPROVALS_FILE);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(JO_APPROVALS_FILE, JSON.stringify(approvals, null, 2), 'utf-8');
    } catch (err) {
      console.error('Could not save JO approvals map:', err);
    }
  }

  function saveJoApproval(entry: PersistedJoApproval): void {
    const existing = loadJoApprovals();
    const key = makeJoApprovalKey(entry.spreadsheetId, entry.region, entry.joNo);
    existing[key] = entry;
    writeJoApprovalsMap(existing);
  }

  function deleteJoApproval(spreadsheetId: string, region: JoSheetRegion, joNo: string): void {
    const existing = loadJoApprovals();
    const key = makeJoApprovalKey(spreadsheetId, region, joNo);
    if (key in existing) {
      delete existing[key];
      writeJoApprovalsMap(existing);
    }
  }

  function applyPersistedJoApprovals(
    spreadsheetId: string,
    region: JoSheetRegion,
    records: SyncedJoRecord[],
    fetchedViaApi = false
  ): SyncedJoRecord[] {
    const approvals = loadJoApprovals();
    let approvalsDirty = false;
    const now = Date.now();
    const updated = records.map((rec) => {
      const key = makeJoApprovalKey(spreadsheetId, region, rec.joNo);
      const saved = approvals[key];
      const existingColVal = (rec.webAppApproval || '').trim();
      const sheetAlreadyApproved =
        existingColVal.toUpperCase().includes('APPROVED') &&
        !existingColVal.toUpperCase().includes('DISAPPROVED');

      if (sheetAlreadyApproved) {
        if (saved && !saved.syncedToGoogleSheet) {
          approvals[key] = { ...saved, syncedToGoogleSheet: true };
          approvalsDirty = true;
        }
        return {
          ...rec,
          webAppApprovalSynced: true,
        };
      }

      if (!saved) {
        return rec;
      }

      // If this approval was previously synced to Google Sheets and a live real-time Sheets API v4
      // read now shows Column Q cleared/changed in the spreadsheet, reflect the sheet's state in the web app.
      const savedTime = saved.approvedAt ? Date.parse(saved.approvedAt) : 0;
      const pastGraceWindow = !savedTime || Number.isNaN(savedTime) || now - savedTime > 15000;
      if (fetchedViaApi && saved.syncedToGoogleSheet && pastGraceWindow) {
        delete approvals[key];
        approvalsDirty = true;
        return rec;
      }

      return {
        ...rec,
        webAppApproval: saved.status || 'APPROVED',
        webAppApprovalCol: saved.targetColumn || rec.webAppApprovalCol || 'Q',
        webAppApprovalSynced: Boolean(saved.syncedToGoogleSheet),
      };
    });

    if (approvalsDirty) {
      writeJoApprovalsMap(approvals);
    }
    return updated;
  }

  async function inspectGoogleAccessToken(token: string): Promise<{
    valid: boolean;
    email: string | null;
    scopes: string[];
    tokenError: string | null;
  }> {
    const [userinfoRes, tokeninfoRes] = await Promise.all([
      fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(6000),
      })
        .then(async (resp) => {
          const data: any = await resp.json().catch(() => ({}));
          return { ok: resp.ok, status: resp.status, data };
        })
        .catch(() => null),
      fetch(
        `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`,
        { signal: AbortSignal.timeout(6000) }
      )
        .then(async (resp) => {
          const data: any = await resp.json().catch(() => ({}));
          return { ok: resp.ok, status: resp.status, data };
        })
        .catch(() => null),
    ]);

    const emailRaw =
      (typeof userinfoRes?.data?.email === 'string' && userinfoRes.data.email.trim()) ||
      (typeof tokeninfoRes?.data?.email === 'string' && tokeninfoRes.data.email.trim()) ||
      '';
    const email = emailRaw ? emailRaw.toLowerCase() : null;

    const scopeStr =
      typeof tokeninfoRes?.data?.scope === 'string' ? tokeninfoRes.data.scope : '';
    const scopes = scopeStr
      .split(/\s+/)
      .map((s: string) => s.trim())
      .filter(Boolean);

    const valid = Boolean(tokeninfoRes?.ok || userinfoRes?.ok);
    const tokenError =
      !valid
        ? tokeninfoRes?.data?.error_description ||
          tokeninfoRes?.data?.error ||
          userinfoRes?.data?.error_description ||
          'Google sign-in token is expired or invalid.'
        : null;

    return { valid, email, scopes, tokenError };
  }

  function sanitizeAppsScriptWebhookUrl(rawUrl: string): string | null {
    const cleanedUrl = String(rawUrl || '')
      .trim()
      .replace(/^['"]+|['"]+$/g, '')
      .trim();
    if (!cleanedUrl || !cleanedUrl.toLowerCase().startsWith('https://')) {
      return null;
    }

    let parsed: URL;
    try {
      parsed = new URL(cleanedUrl);
    } catch {
      return null;
    }

    const allowedHosts = new Set(['script.google.com', 'script.googleusercontent.com']);
    if (parsed.protocol !== 'https:' || !allowedHosts.has(parsed.hostname.toLowerCase())) {
      return null;
    }
    return parsed.toString();
  }

  let cachedServiceAccountToken: {
    token: string;
    clientEmail: string;
    expiresAt: number;
  } | null = null;

  const serviceAccountHealth: {
    clientEmail: string | null;
    tokenOk: boolean | null;
    sheetAccessOk: boolean | null;
    error: string | null;
  } = {
    clientEmail: null,
    tokenOk: null,
    sheetAccessOk: null,
    error: null,
  };

  async function getServiceAccountAccessToken(): Promise<{
    token: string | null;
    clientEmail: string | null;
    error: string | null;
  }> {
    const rawJson = String(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
    if (!rawJson || rawJson.startsWith('MY_')) {
      serviceAccountHealth.clientEmail = null;
      serviceAccountHealth.tokenOk = null;
      serviceAccountHealth.sheetAccessOk = null;
      serviceAccountHealth.error = null;
      return { token: null, clientEmail: null, error: null };
    }

    if (cachedServiceAccountToken && Date.now() < cachedServiceAccountToken.expiresAt) {
      return {
        token: cachedServiceAccountToken.token,
        clientEmail: cachedServiceAccountToken.clientEmail,
        error: null,
      };
    }

    try {
      let jsonStr = rawJson;
      if (!jsonStr.startsWith('{')) {
        jsonStr = Buffer.from(rawJson, 'base64').toString('utf-8');
      }
      const creds = JSON.parse(jsonStr);
      const clientEmail = String(creds?.client_email || '').trim();
      const privateKey = String(creds?.private_key || '').replace(/\\n/g, '\n').trim();
      if (!clientEmail || !privateKey) {
        const msg = 'GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key.';
        serviceAccountHealth.clientEmail = clientEmail || null;
        serviceAccountHealth.tokenOk = false;
        serviceAccountHealth.error = msg;
        return { token: null, clientEmail: clientEmail || null, error: msg };
      }

      serviceAccountHealth.clientEmail = clientEmail;

      const nowSec = Math.floor(Date.now() / 1000);
      const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
      const payloadB64 = Buffer.from(
        JSON.stringify({
          iss: clientEmail,
          scope: 'https://www.googleapis.com/auth/spreadsheets',
          aud: 'https://oauth2.googleapis.com/token',
          exp: nowSec + 3600,
          iat: nowSec,
        })
      ).toString('base64url');

      const unsigned = `${headerB64}.${payloadB64}`;
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(unsigned);
      signer.end();
      const sigB64 = signer.sign(privateKey, 'base64url');

      const resp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: `${unsigned}.${sigB64}`,
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!resp.ok) {
        const errData: any = await resp.json().catch(() => ({}));
        const msg =
          errData?.error_description ||
          errData?.error ||
          `Service account token exchange failed (HTTP ${resp.status}).`;
        serviceAccountHealth.tokenOk = false;
        serviceAccountHealth.error = msg;
        return { token: null, clientEmail, error: msg };
      }
      const tokenData: any = await resp.json().catch(() => ({}));
      const accessToken = String(tokenData?.access_token || '').trim();
      if (!accessToken) {
        const msg = 'Service account token response did not include an access token.';
        serviceAccountHealth.tokenOk = false;
        serviceAccountHealth.error = msg;
        return { token: null, clientEmail, error: msg };
      }

      cachedServiceAccountToken = {
        token: accessToken,
        clientEmail,
        expiresAt: Date.now() + 50 * 60 * 1000,
      };
      serviceAccountHealth.tokenOk = true;
      return { token: accessToken, clientEmail, error: null };
    } catch (err) {
      const isSyntaxErr = err instanceof SyntaxError;
      const msg = isSyntaxErr
        ? null
        : err instanceof Error
          ? err.message
          : 'Service account authentication failed.';
      console.warn(
        'Service account token exchange notice:',
        isSyntaxErr ? 'GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON' : msg
      );
      serviceAccountHealth.tokenOk = false;
      serviceAccountHealth.error = msg;
      return { token: null, clientEmail: serviceAccountHealth.clientEmail, error: msg };
    }
  }

  function getActiveApprovalWebhookUrl(): string | null {
    const envUrl = sanitizeAppsScriptWebhookUrl(process.env.GOOGLE_SHEETS_APPROVAL_WEBHOOK_URL || '');
    if (envUrl) return envUrl;
    const cfg = loadJoSourceConfig();
    return cfg.approvalWebhookUrl ? sanitizeAppsScriptWebhookUrl(cfg.approvalWebhookUrl) : null;
  }

  async function pushApprovalViaAppsScriptWebhook(payload: {
    spreadsheetId: string;
    sheetName: string;
    joNo: string;
    rowNumber: number;
    targetColumn: string;
    approvedBy: string;
    value?: string;
  }): Promise<{ ok: boolean; error?: string }> {
    const webhookUrl = getActiveApprovalWebhookUrl();
    if (!webhookUrl) {
      return { ok: false, error: 'Google Apps Script Web App URL is not configured.' };
    }

    try {
      const cellValue = payload.value !== undefined ? payload.value : 'APPROVED';
      const resp = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...payload,
          value: cellValue,
        }),
        redirect: 'follow',
        signal: AbortSignal.timeout(12000),
      });

      const bodyText = await resp.text().catch(() => '');
      const trimmed = bodyText.trim();

      if (
        trimmed.startsWith('<!DOCTYPE') ||
        trimmed.startsWith('<!doctype') ||
        trimmed.startsWith('<html') ||
        /Sign in\s*-\s*Google Accounts/i.test(trimmed)
      ) {
        return {
          ok: false,
          error:
            'Apps Script returned a Google login/permission HTML page. Deploy the Web App with "Execute as: Me" and "Who has access: Anyone".',
        };
      }

      if (!resp.ok) {
        return { ok: false, error: `Apps Script responded with HTTP ${resp.status}.` };
      }

      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && parsed.success === false) {
            return {
              ok: false,
              error: String(parsed.error || 'Apps Script rejected the approval update.'),
            };
          }
          if (parsed && parsed.success === true) {
            return { ok: true };
          }
        } catch {
          // Non-JSON text with 200 OK
        }
      }

      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('Apps Script approval webhook failed:', msg);
      return { ok: false, error: msg };
    }
  }

  type JoSheetRegion = 'NorthJO' | 'SouthJO';

  interface JoSourceConfig {
    spreadsheetId: string;
    spreadsheetUrl?: string;
    northSheetName: string;
    southSheetName: string;
    approvalWebhookUrl?: string;
    updatedAt?: string;
  }

  interface JoSourceConfigStatus {
    spreadsheetId: string;
    spreadsheetUrl?: string;
    northSheetName: string;
    southSheetName: string;
    matchedNorthSheet: string | null;
    matchedSouthSheet: string | null;
    availableTabs: string[];
    missingTabs: string[];
    needsAuth?: boolean;
    syncNotice?: string | null;
    sheetWriteConfigured?: boolean;
    sheetWriteMethod?: 'service_account' | 'webhook' | 'none';
    sheetWriteWarning?: string | null;
    pendingSheetSyncCount?: number;
    syncedViaApi?: boolean;
  }

  interface DiscoveredSheetTab {
    name: string;
    gid: string;
  }

  function extractSpreadsheetId(rawInput: string): string | null {
    const trimmed = String(rawInput || '').trim();
    if (!trimmed) return null;
    const urlMatch = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]{20,})/);
    if (urlMatch) return urlMatch[1];
    if (/^[a-zA-Z0-9-_]{20,}$/.test(trimmed)) return trimmed;
    return null;
  }

  function extractSpreadsheetGid(rawInput: string): string | null {
    const trimmed = String(rawInput || '').trim();
    if (!trimmed) return null;
    const gidMatch = trimmed.match(/(?:[?#&])gid=(\d+)/i);
    return gidMatch ? gidMatch[1] : null;
  }

  function buildCanonicalSpreadsheetUrl(spreadsheetId: string, gid?: string | null): string {
    const base = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit`;
    return gid ? `${base}#gid=${encodeURIComponent(gid)}` : base;
  }

  function sanitizeSpreadsheetUrlInput(rawInput: string, spreadsheetId: string): string {
    const trimmed = String(rawInput || '').trim();
    if (/^https:\/\/docs\.google\.com\/spreadsheets\/d\/[a-zA-Z0-9-_]{20,}/i.test(trimmed)) {
      return trimmed;
    }
    return buildCanonicalSpreadsheetUrl(spreadsheetId, extractSpreadsheetGid(trimmed));
  }

  function loadJoSourceConfig(): JoSourceConfig {
    try {
      if (fs.existsSync(JO_SOURCE_CONFIG_FILE)) {
        const raw = fs.readFileSync(JO_SOURCE_CONFIG_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        const id = extractSpreadsheetId(parsed?.spreadsheetUrl || parsed?.spreadsheetId || '');
        if (id) {
          const validWebhook = parsed?.approvalWebhookUrl
            ? sanitizeAppsScriptWebhookUrl(parsed.approvalWebhookUrl)
            : null;
          const spreadsheetUrl = parsed?.spreadsheetUrl
            ? sanitizeSpreadsheetUrlInput(String(parsed.spreadsheetUrl), id)
            : buildCanonicalSpreadsheetUrl(id);
          return {
            spreadsheetId: id,
            spreadsheetUrl,
            northSheetName: String(parsed?.northSheetName || DEFAULT_NORTH_JO_SHEET_NAME).trim() || DEFAULT_NORTH_JO_SHEET_NAME,
            southSheetName: String(parsed?.southSheetName || DEFAULT_SOUTH_JO_SHEET_NAME).trim() || DEFAULT_SOUTH_JO_SHEET_NAME,
            ...(validWebhook ? { approvalWebhookUrl: validWebhook } : {}),
            updatedAt: parsed?.updatedAt,
          };
        }
      }
    } catch (e) {
      console.error('Failed to read JO source config file:', e);
    }
    return {
      spreadsheetId: DEFAULT_JO_SPREADSHEET_ID,
      spreadsheetUrl: buildCanonicalSpreadsheetUrl(DEFAULT_JO_SPREADSHEET_ID),
      northSheetName: DEFAULT_NORTH_JO_SHEET_NAME,
      southSheetName: DEFAULT_SOUTH_JO_SHEET_NAME,
    };
  }

  function saveJoSourceConfig(cfg: JoSourceConfig): JoSourceConfig {
    const dir = path.dirname(JO_SOURCE_CONFIG_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const existing = loadJoSourceConfig();
    const nextWebhook =
      cfg.approvalWebhookUrl !== undefined
        ? sanitizeAppsScriptWebhookUrl(cfg.approvalWebhookUrl)
        : existing.approvalWebhookUrl
          ? sanitizeAppsScriptWebhookUrl(existing.approvalWebhookUrl)
          : null;

    const resolvedUrl = cfg.spreadsheetUrl
      ? sanitizeSpreadsheetUrlInput(cfg.spreadsheetUrl, cfg.spreadsheetId)
      : cfg.spreadsheetId === existing.spreadsheetId && existing.spreadsheetUrl
        ? existing.spreadsheetUrl
        : buildCanonicalSpreadsheetUrl(cfg.spreadsheetId);

    const payload: JoSourceConfig = {
      spreadsheetId: cfg.spreadsheetId,
      spreadsheetUrl: resolvedUrl,
      northSheetName: cfg.northSheetName.trim() || DEFAULT_NORTH_JO_SHEET_NAME,
      southSheetName: cfg.southSheetName.trim() || DEFAULT_SOUTH_JO_SHEET_NAME,
      ...(nextWebhook ? { approvalWebhookUrl: nextWebhook } : {}),
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(JO_SOURCE_CONFIG_FILE, JSON.stringify(payload, null, 2), 'utf-8');
    return payload;
  }

  function buildJoSourceWriteMeta(spreadsheetId: string): {
    sheetWriteConfigured: boolean;
    sheetWriteMethod: 'service_account' | 'webhook' | 'none';
    sheetWriteWarning: string | null;
    pendingSheetSyncCount: number;
  } {
    const rawSa = String(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
    const hasServiceAccountEnv = Boolean(rawSa && !rawSa.startsWith('MY_'));
    const saVerified =
      hasServiceAccountEnv &&
      serviceAccountHealth.tokenOk === true &&
      serviceAccountHealth.sheetAccessOk === true;
    const hasWebhook = Boolean(getActiveApprovalWebhookUrl());

    const sheetWriteMethod: 'service_account' | 'webhook' | 'none' = saVerified
      ? 'service_account'
      : hasWebhook
        ? 'webhook'
        : 'none';

    const approvals = loadJoApprovals();
    let pendingSheetSyncCount = 0;
    for (const entry of Object.values(approvals)) {
      if (
        entry &&
        entry.spreadsheetId === spreadsheetId &&
        !entry.syncedToGoogleSheet
      ) {
        pendingSheetSyncCount++;
      }
    }

    let sheetWriteWarning: string | null = null;
    if (hasServiceAccountEnv && !saVerified && !hasWebhook) {
      if (serviceAccountHealth.sheetAccessOk === false && serviceAccountHealth.clientEmail) {
        sheetWriteWarning = `Share the JO-CONTRACT CREATION Google Sheet as Editor with ${serviceAccountHealth.clientEmail}, or sign in with Google when approving.`;
      } else if (serviceAccountHealth.error) {
        sheetWriteWarning = serviceAccountHealth.error;
      }
    }

    return {
      sheetWriteConfigured: saVerified || hasWebhook,
      sheetWriteMethod,
      sheetWriteWarning,
      pendingSheetSyncCount,
    };
  }

  function loadJoSheetsSnapshot(spreadsheetId: string): {
    northJo: SyncedJoRecord[];
    southJo: SyncedJoRecord[];
    lastFetched: number;
  } | null {
    try {
      if (!fs.existsSync(JO_SHEETS_SNAPSHOT_FILE)) return null;
      const raw = fs.readFileSync(JO_SHEETS_SNAPSHOT_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (
        parsed?.spreadsheetId === spreadsheetId &&
        Array.isArray(parsed?.northJo) &&
        Array.isArray(parsed?.southJo) &&
        (parsed.northJo.length > 0 || parsed.southJo.length > 0)
      ) {
        return {
          northJo: parsed.northJo,
          southJo: parsed.southJo,
          lastFetched: Number(parsed.lastFetched) || Date.now(),
        };
      }
    } catch {
      // Ignore corrupt snapshot
    }
    return null;
  }

  function saveJoSheetsSnapshot(
    spreadsheetId: string,
    northJo: SyncedJoRecord[],
    southJo: SyncedJoRecord[],
    lastFetched: number
  ) {
    try {
      const dir = path.dirname(JO_SHEETS_SNAPSHOT_FILE);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(
        JO_SHEETS_SNAPSHOT_FILE,
        JSON.stringify({ spreadsheetId, northJo, southJo, lastFetched }, null, 2),
        'utf-8'
      );
    } catch (e) {
      console.error('Failed to persist JO sheets snapshot:', e);
    }
  }

  async function discoverSpreadsheetTabs(
    spreadsheetId: string,
    authToken?: string
  ): Promise<{ tabs: DiscoveredSheetTab[]; needsAuth: boolean }> {
    // 0. Fast-path for the dedicated JO-CONTRACT CREATION spreadsheet (WebNorth & WebSouth)
    if (spreadsheetId === DEFAULT_JO_SPREADSHEET_ID && !authToken) {
      return {
        tabs: [
          { name: DEFAULT_NORTH_JO_SHEET_NAME, gid: DEFAULT_NORTH_JO_GID },
          { name: DEFAULT_SOUTH_JO_SHEET_NAME, gid: DEFAULT_SOUTH_JO_GID },
        ],
        needsAuth: false,
      };
    }

    // 1. Prefer Google Sheets API v4 metadata when authenticated (fast ~300ms & supports private sheets)
    if (authToken) {
      try {
        const metaUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
          spreadsheetId
        )}?fields=sheets.properties(sheetId,title)`;
        const resp = await fetch(metaUrl, {
          headers: { Authorization: `Bearer ${authToken}` },
          signal: AbortSignal.timeout(8000),
        });
        if (resp.ok) {
          const data: any = await resp.json();
          const tabs: DiscoveredSheetTab[] = Array.isArray(data?.sheets)
            ? data.sheets
                .map((s: any) => ({
                  name: String(s?.properties?.title || '').trim(),
                  gid: String(s?.properties?.sheetId ?? ''),
                }))
                .filter((t: DiscoveredSheetTab) => Boolean(t.name))
            : [];
          if (tabs.length > 0) return { tabs, needsAuth: false };
        } else if (resp.status === 401 || resp.status === 403) {
          if (spreadsheetId === DEFAULT_JO_SPREADSHEET_ID) {
            return {
              tabs: [
                { name: DEFAULT_NORTH_JO_SHEET_NAME, gid: DEFAULT_NORTH_JO_GID },
                { name: DEFAULT_SOUTH_JO_SHEET_NAME, gid: DEFAULT_SOUTH_JO_GID },
              ],
              needsAuth: true,
            };
          }
          return { tabs: [], needsAuth: true };
        }
      } catch {
        // Fall through to lightweight /edit discovery
      }
    }

    // 2. Fast /edit HTML metadata discovery (~500ms even on 17-tab workbooks where /htmlview times out)
    try {
      const editUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(
        spreadsheetId
      )}/edit`;
      const resp = await fetch(editUrl, {
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0 GoogleSheetsViewer/1.0' },
        signal: AbortSignal.timeout(8000),
      });

      if (
        resp.status === 401 ||
        resp.status === 403 ||
        (resp.url && resp.url.includes('accounts.google.com'))
      ) {
        return { tabs: [], needsAuth: true };
      }

      if (resp.ok) {
        const html = await resp.text();
        // Parse tabs FIRST — public /edit pages contain a "Sign in" button link in their toolbar,
        // so never check for ServiceLogin substring before extracting real sheet tabs!
        const tabs: DiscoveredSheetTab[] = [];
        const seen = new Set<string>();
        const editRegex =
          /\[21350203,"\[\d+,\d+,\\"(\d+)\\",\[\{\\"1\\":\[\[0,0,\\"((?:[^"\\]|\\.)*?)\\"\]/g;
        let match: RegExpExecArray | null;
        while ((match = editRegex.exec(html)) !== null) {
          const gid = match[1];
          const rawName = match[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
          const key = `${rawName.toLowerCase()}::${gid}`;
          if (rawName && !seen.has(key)) {
            seen.add(key);
            tabs.push({ name: rawName, gid });
          }
        }
        if (tabs.length > 0) {
          return { tabs, needsAuth: false };
        }
        if (/<title>\s*Sign in\s*-\s*Google Accounts\s*<\/title>/i.test(html)) {
          return { tabs: [], needsAuth: true };
        }
      }
    } catch {
      // Fall through to bounded /htmlview fallback
    }

    // 3. Fallback: bounded /htmlview discovery (6s timeout)
    try {
      const htmlUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(
        spreadsheetId
      )}/htmlview`;
      const resp = await fetch(htmlUrl, {
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0 GoogleSheetsViewer/1.0' },
        signal: AbortSignal.timeout(6000),
      });

      if (
        resp.status === 401 ||
        resp.status === 403 ||
        (resp.url && resp.url.includes('accounts.google.com'))
      ) {
        return { tabs: [], needsAuth: true };
      }

      if (resp.ok) {
        const html = await resp.text();
        const tabs: DiscoveredSheetTab[] = [];
        const seen = new Set<string>();
        const regex =
          /items\.push\(\{name:\s*"((?:[^"\\]|\\.)*)"\s*,\s*pageUrl:\s*"(?:[^"\\]|\\.)*"\s*,\s*gid:\s*"(\d+)"/g;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(html)) !== null) {
          const rawName = match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
          const gid = match[2];
          const key = `${rawName.toLowerCase()}::${gid}`;
          if (rawName && !seen.has(key)) {
            seen.add(key);
            tabs.push({ name: rawName, gid });
          }
        }
        if (tabs.length > 0) {
          return { tabs, needsAuth: false };
        }
        if (/<title>\s*Sign in\s*-\s*Google Accounts\s*<\/title>/i.test(html)) {
          return { tabs: [], needsAuth: true };
        }
      }
    } catch {
      // Ignore timeout
    }

    // 4. Known default JO-CONTRACT CREATION sheet tabs fallback
    if (spreadsheetId === DEFAULT_JO_SPREADSHEET_ID) {
      return {
        tabs: [
          { name: DEFAULT_NORTH_JO_SHEET_NAME, gid: DEFAULT_NORTH_JO_GID },
          { name: DEFAULT_SOUTH_JO_SHEET_NAME, gid: DEFAULT_SOUTH_JO_GID },
        ],
        needsAuth: false,
      };
    }

    return { tabs: [], needsAuth: false };
  }

  function findMatchingTab(
    tabs: DiscoveredSheetTab[],
    candidateNames: string[]
  ): DiscoveredSheetTab | null {
    const normalizedCandidates = candidateNames
      .map((n) => String(n || '').trim().toLowerCase())
      .filter(Boolean);

    for (const candidate of normalizedCandidates) {
      const exact = tabs.find((t) => t.name.trim().toLowerCase() === candidate);
      if (exact) return exact;
    }
    return null;
  }

  interface SyncedJoRecord {
    id: string;
    region: JoSheetRegion;
    rowNumber: number;
    site: string;
    projectName: string;
    contractor: string;
    budgetRef: string;
    joDate: string;
    dateApproved: string;
    joNo: string;
    contractRef: string;
    noOfUnits: number;
    energized: number;
    ongoing: number;
    percentage: number;
    date100: string;
    totalPendingOldJo: number;
    remarks: string;
    joshValidation: string;
    engrOtanApproval: string;
    webAppApproval: string;
    webAppApprovalCol: string;
    webAppApprovalSynced?: boolean;
  }

  interface JoSheetsCacheState {
    spreadsheetId: string;
    northJo: SyncedJoRecord[];
    southJo: SyncedJoRecord[];
    sourceConfig: JoSourceConfigStatus;
    lastFetched: number;
    isFetching: boolean;
    error: string | null;
  }

  const initialJoCfg = loadJoSourceConfig();
  const joSheetsCache: JoSheetsCacheState = {
    spreadsheetId: initialJoCfg.spreadsheetId,
    northJo: [],
    southJo: [],
    sourceConfig: {
      spreadsheetId: initialJoCfg.spreadsheetId,
      spreadsheetUrl: initialJoCfg.spreadsheetUrl,
      northSheetName: initialJoCfg.northSheetName,
      southSheetName: initialJoCfg.southSheetName,
      matchedNorthSheet: null,
      matchedSouthSheet: null,
      availableTabs: [],
      missingTabs: [],
      needsAuth: false,
      ...buildJoSourceWriteMeta(initialJoCfg.spreadsheetId),
    },
    lastFetched: 0,
    isFetching: false,
    error: null,
  };

  function extractJoSequence(joStr: string): number {
    if (!joStr) return 0;
    const m = String(joStr).trim().match(/(\d{3,5})\s*$/);
    return m ? parseInt(m[1], 10) : 0;
  }

  function parseJoCountValue(rawVal: string, fallback = 0): number {
    const str = String(rawVal || '').trim();
    if (!str) return fallback;
    // Handle Google Sheets numeric values accidentally formatted as 1899/1900 dates (e.g., 12/31/1899 = 1, 1/2/1900 = 3)
    const epochDateMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(1899|1900)(?:\s+.*)?$/);
    if (epochDateMatch) {
      const m = parseInt(epochDateMatch[1], 10);
      const d = parseInt(epochDateMatch[2], 10);
      const y = parseInt(epochDateMatch[3], 10);
      const serial = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
      if (serial >= 0 && serial <= 5000) return serial;
    }
    const cleaned = str.replace(/,/g, '').replace(/%$/, '').trim();
    const num = Number(cleaned);
    return Number.isFinite(num) ? Math.max(0, Math.round(num)) : fallback;
  }

  function parseJoPercentage(rawVal: string, energized: number, totalUnits: number): number {
    const str = String(rawVal || '').trim();
    if (str) {
      const isPercentStr = str.includes('%');
      const cleaned = str.replace(/%/g, '').replace(/,/g, '').trim();
      const num = Number(cleaned);
      if (Number.isFinite(num)) {
        if (!isPercentStr && num > 0 && num <= 1) {
          return Number((num * 100).toFixed(1));
        }
        return Number(num.toFixed(1));
      }
    }
    if (totalUnits > 0) {
      return Number(((energized / totalUnits) * 100).toFixed(1));
    }
    return 0;
  }

  function buildSiteCodeToProjectMap(records: SheetRecord[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const r of records) {
      const code = (r.projectCode || '').trim().toUpperCase();
      const proj = (r.project || '').trim();
      if (code && proj && !map.has(code)) {
        map.set(code, proj);
      }
    }
    return map;
  }

  function columnIndexToLetter(colIdx: number): string {
    let n = colIdx + 1;
    let letters = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      letters = String.fromCharCode(65 + rem) + letters;
      n = Math.floor((n - 1) / 26);
    }
    return letters;
  }

  function formatSheetRange(sheetName: string, cellRange?: string): string {
    const clean = String(sheetName || '').trim().replace(/'/g, "''");
    return cellRange ? `'${clean}'!${cellRange}` : `'${clean}'`;
  }

  async function fetchJoSheetTab(
    spreadsheetId: string,
    region: JoSheetRegion,
    matchedTab: DiscoveredSheetTab | null,
    siteMap: Map<string, string>,
    authToken?: string
  ): Promise<{
    records: SyncedJoRecord[];
    timedOut: boolean;
    authError: boolean;
    fetchedViaApi: boolean;
    apiError?: string;
  }> {
    if (!matchedTab) {
      return { records: [], timedOut: false, authError: false, fetchedViaApi: false };
    }

    let rows: string[][] = [];
    let timedOut = false;
    let authError = false;
    let fetchedViaApi = false;
    let apiStatus = 0;
    let apiError: string | undefined;

    // 1. Primary path when token available: Google Sheets API v4 (fast & always real-time)
    if (authToken) {
      try {
        const range = encodeURIComponent(formatSheetRange(matchedTab.name));
        const apiUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
          spreadsheetId
        )}/values/${range}`;
        const apiResp = await fetch(apiUrl, {
          headers: { Authorization: `Bearer ${authToken}` },
          signal: AbortSignal.timeout(12000),
        });
        apiStatus = apiResp.status;
        if (apiResp.status === 401 || apiResp.status === 403) {
          authError = true;
          const errJson: any = await apiResp.json().catch(() => ({}));
          apiError = errJson?.error?.message || `HTTP ${apiResp.status}`;
        } else if (apiResp.ok) {
          const parsed: any = await apiResp.json();
          fetchedViaApi = true;
          if (Array.isArray(parsed.values) && parsed.values.length > 1) {
            rows = parsed.values.map((r: any[]) =>
              r.map((c) => (c !== undefined && c !== null ? String(c) : ''))
            );
          }
        }
      } catch (err: any) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          timedOut = true;
        }
      }
    }

    // 2. Public CSV export (automatic fallback when unauthenticated or OAuth token expired)
    if (rows.length === 0 && (!authError || apiStatus === 401) && matchedTab.gid) {
      try {
        const exportUrl = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(
          spreadsheetId
        )}/export?format=csv&gid=${encodeURIComponent(matchedTab.gid)}`;
        const csvResp = await fetch(exportUrl, {
          redirect: 'follow',
          headers: { 'User-Agent': 'Mozilla/5.0 GoogleSheetsViewer/1.0' },
          signal: AbortSignal.timeout(15000),
        });
        if (
          csvResp.status === 401 ||
          csvResp.status === 403 ||
          (csvResp.url && csvResp.url.includes('accounts.google.com'))
        ) {
          authError = true;
        } else if (csvResp.ok) {
          const csvText = await csvResp.text();
          if (
            !csvText.trim().startsWith('<!DOCTYPE') &&
            !csvText.trim().startsWith('<html')
          ) {
            rows = parse(csvText, {
              relax_column_count: true,
              skip_empty_lines: false,
            }) as string[][];
            if (rows.length > 0) {
              authError = false;
            }
          } else {
            authError = true;
          }
        }
      } catch (err: any) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          timedOut = true;
        }
      }
    }

    if (rows.length <= 1) return { records: [], timedOut, authError, fetchedViaApi, apiError };

    // Locate the header row (handles sheets with a title/group row above headers)
    let headerRowIndex = 0;
    for (let r = 0; r < Math.min(rows.length, 5); r++) {
      const normalized = rows[r].map((h) =>
        String(h || '').trim().toUpperCase().replace(/\s+/g, ' ')
      );
      if (
        normalized.some((h) => h === 'JO NO' || h === 'JO NUMBER' || h === 'CONTRACTOR' || h === 'SITE')
      ) {
        headerRowIndex = r;
        break;
      }
    }

    const headerRow = rows[headerRowIndex].map((h) =>
      String(h || '').trim().toUpperCase().replace(/\s+/g, ' ')
    );
    const findCol = (aliases: string[]): number => {
      for (const alias of aliases) {
        const idx = headerRow.findIndex((h) => h === alias);
        if (idx !== -1) return idx;
      }
      for (const alias of aliases) {
        const idx = headerRow.findIndex((h) => h.includes(alias));
        if (idx !== -1) return idx;
      }
      return -1;
    };

    const idxSite = findCol(['SITE', 'PROJECT CODE']);
    const idxProject = findCol(['PROJECT NAME', 'PROJECT']);
    const idxContractor = findCol(['CONTRACTOR']);
    const idxBudgetRef = findCol(['BUDGET REF', 'BUDGET']);
    const idxJoDate = findCol(['JO DATE']);
    const idxDateApproved = findCol(['DATE APPROVED', 'DATE APPROVE']);
    const idxJoNo = findCol(['JO NO', 'JO NUMBER']);
    const idxContractRef = findCol(['CONTRACT REF']);
    const idxNoOfUnits = findCol(['NO OF UNITS', 'NO. OF UNITS', 'UNITS']);
    const idxEnergized = findCol(['ENERGIZED']);
    const idxOngoing = findCol(['ONGOING']);
    const idxPercentage = findCol(['PERCENTAGE', '%']);
    const idxDate100 = findCol(['DATE 100%']);
    const idxPendingOldJo = findCol(['TOTAL PENDING FOR OLD JO', 'PENDING FOR OLD JO']);
    const idxRemarks = findCol(['REMARKS']);
    const idxJoshVal = findCol(['JOSH VALIDATION', 'VALIDATION']);
    const idxEngrOtan = findCol(['ENGR OTAN APPROVAL', 'ENGR. OTAN APPROVAL', 'OTAN APPROVAL']);
    const idxExplicitWebApp = findCol(['WEB APP APPROVAL']);
    // Column Q (strictly beside ENGR OTAN APPROVAL, never mutating original columns)
    const idxWebAppApproval =
      idxExplicitWebApp !== -1
        ? idxExplicitWebApp
        : idxEngrOtan !== -1
          ? idxEngrOtan + 1
          : 16;
    const webAppApprovalCol = columnIndexToLetter(idxWebAppApproval);

    const getCell = (row: string[], idx: number): string => {
      if (idx < 0 || idx >= row.length) return '';
      return String(row[idx] ?? '').trim();
    };

    const result: SyncedJoRecord[] = [];
    for (let i = headerRowIndex + 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.every((c) => String(c || '').trim() === '')) continue;

      const rawSite = getCell(row, idxSite);
      const rawProject = getCell(row, idxProject);
      const site = rawSite || rawProject;
      const contractor = getCell(row, idxContractor);
      const joNo = getCell(row, idxJoNo);
      const budgetRef = getCell(row, idxBudgetRef);

      if (!site && !joNo && !contractor && !budgetRef) continue;

      const energized = parseJoCountValue(getCell(row, idxEnergized), 0);
      const ongoing = parseJoCountValue(getCell(row, idxOngoing), 0);
      const rawNoOfUnits = parseJoCountValue(getCell(row, idxNoOfUnits), 0);
      const noOfUnits = rawNoOfUnits > 0 ? rawNoOfUnits : energized + ongoing;
      const percentage = parseJoPercentage(getCell(row, idxPercentage), energized, noOfUnits);
      const totalPendingOldJo = parseJoCountValue(getCell(row, idxPendingOldJo), 0);

      result.push({
        id: `${region}-${i + 1}-${joNo || site}`,
        region,
        rowNumber: i + 1,
        site,
        projectName: rawProject || siteMap.get(site.toUpperCase()) || site,
        contractor,
        budgetRef,
        joDate: getCell(row, idxJoDate),
        dateApproved: getCell(row, idxDateApproved),
        joNo,
        contractRef: getCell(row, idxContractRef),
        noOfUnits,
        energized,
        ongoing,
        percentage,
        date100: getCell(row, idxDate100),
        totalPendingOldJo,
        remarks: getCell(row, idxRemarks),
        joshValidation: getCell(row, idxJoshVal),
        engrOtanApproval: getCell(row, idxEngrOtan),
        webAppApproval: getCell(row, idxWebAppApproval),
        webAppApprovalCol,
      });
    }

    return { records: result, timedOut: false, authError: false, fetchedViaApi, apiError };
  }

  let joSheetsInFlight: Promise<{
    spreadsheetId: string;
    northJo: SyncedJoRecord[];
    southJo: SyncedJoRecord[];
    sourceConfig: JoSourceConfigStatus;
    lastFetched: number;
  }> | null = null;

  async function ensureJoSheetsCache(
    authToken?: string,
    forceRefresh = false
  ): Promise<{
    spreadsheetId: string;
    northJo: SyncedJoRecord[];
    southJo: SyncedJoRecord[];
    sourceConfig: JoSourceConfigStatus;
    lastFetched: number;
  }> {
    const activeCfg = loadJoSourceConfig();
    const now = Date.now();
    const configChanged =
      joSheetsCache.spreadsheetId !== activeCfg.spreadsheetId ||
      joSheetsCache.sourceConfig.northSheetName !== activeCfg.northSheetName ||
      joSheetsCache.sourceConfig.southSheetName !== activeCfg.southSheetName;

    // Seed from disk snapshot on cold start if available so reloads are instant
    if (joSheetsCache.lastFetched === 0 && !configChanged) {
      const snap = loadJoSheetsSnapshot(activeCfg.spreadsheetId);
      if (snap) {
        joSheetsCache.northJo = snap.northJo;
        joSheetsCache.southJo = snap.southJo;
        joSheetsCache.sourceConfig.matchedNorthSheet = activeCfg.northSheetName;
        joSheetsCache.sourceConfig.matchedSouthSheet = activeCfg.southSheetName;
        joSheetsCache.lastFetched = snap.lastFetched;
      }
    }

    const isFresh =
      !configChanged &&
      joSheetsCache.lastFetched > 0 &&
      now - joSheetsCache.lastFetched < JO_CACHE_TTL_MS &&
      (!authToken || (!joSheetsCache.sourceConfig.needsAuth && (joSheetsCache.northJo.length > 0 || joSheetsCache.southJo.length > 0)));

    if (!forceRefresh && isFresh) {
      const mergedNorth = applyPersistedJoApprovals(
        joSheetsCache.spreadsheetId,
        'NorthJO',
        joSheetsCache.northJo
      );
      const mergedSouth = applyPersistedJoApprovals(
        joSheetsCache.spreadsheetId,
        'SouthJO',
        joSheetsCache.southJo
      );
      const freshSourceConfig: JoSourceConfigStatus = {
        ...joSheetsCache.sourceConfig,
        ...buildJoSourceWriteMeta(joSheetsCache.spreadsheetId),
      };
      joSheetsCache.sourceConfig = freshSourceConfig;
      return {
        spreadsheetId: joSheetsCache.spreadsheetId,
        northJo: mergedNorth,
        southJo: mergedSouth,
        sourceConfig: freshSourceConfig,
        lastFetched: joSheetsCache.lastFetched,
      };
    }

    // Deduplicate concurrent requests cleanly
    if (joSheetsInFlight && !forceRefresh && !authToken && !configChanged) {
      return joSheetsInFlight;
    }

    const runSync = async () => {
      joSheetsCache.isFetching = true;
      try {
        // Never block JO Creation waiting on the 11MB main WEBSITE cache
        const siteMap = buildSiteCodeToProjectMap(cache.records);

        // If user has no OAuth token, attempt service account token for fast API v4 reads & health check
        let effectiveReadToken = authToken;
        let usedServiceAccountForRead = false;
        if (!effectiveReadToken) {
          const saRes = await getServiceAccountAccessToken();
          if (saRes.token) {
            effectiveReadToken = saRes.token;
            usedServiceAccountForRead = true;
          }
        }

        const { tabs, needsAuth: discoveryNeedsAuth } = await discoverSpreadsheetTabs(
          activeCfg.spreadsheetId,
          effectiveReadToken
        );

        let matchedNorth = findMatchingTab(tabs, [
          activeCfg.northSheetName,
          'WebNorth',
          'NorthJO',
          'North JO',
          'North',
        ]);
        const matchedSouth = findMatchingTab(tabs, [
          activeCfg.southSheetName,
          'WebSouth',
          'SouthJO',
          'South JO',
          'South',
        ]);
        if (!matchedNorth && !matchedSouth && tabs.length > 0) {
          const urlGid = activeCfg.spreadsheetUrl
            ? extractSpreadsheetGid(activeCfg.spreadsheetUrl)
            : null;
          matchedNorth =
            (urlGid ? tabs.find((t) => t.gid === urlGid) : null) || tabs[0];
        }

        const missingTabs: string[] = [];
        if (!matchedNorth) missingTabs.push(activeCfg.northSheetName);
        if (!matchedSouth && tabs.length > 1) missingTabs.push(activeCfg.southSheetName);

        const [northRes, southRes] = await Promise.all([
          fetchJoSheetTab(activeCfg.spreadsheetId, 'NorthJO', matchedNorth, siteMap, effectiveReadToken),
          fetchJoSheetTab(activeCfg.spreadsheetId, 'SouthJO', matchedSouth, siteMap, effectiveReadToken),
        ]);

        const anyTimedOut = northRes.timedOut || southRes.timedOut;
        const anyAuthError = discoveryNeedsAuth || northRes.authError || southRes.authError;
        const fetchedAnyData = northRes.records.length > 0 || southRes.records.length > 0;

        if (usedServiceAccountForRead) {
          if (fetchedAnyData && !northRes.authError && !southRes.authError) {
            serviceAccountHealth.sheetAccessOk = true;
            serviceAccountHealth.error = null;
          } else if (anyAuthError) {
            serviceAccountHealth.sheetAccessOk = false;
            serviceAccountHealth.error =
              northRes.apiError ||
              southRes.apiError ||
              'Service account does not have permission on this Google Sheet.';
          }
        }

        let finalNorth = northRes.records;
        let finalSouth = southRes.records;
        let syncNotice: string | null = null;
        let needsAuth = anyAuthError;

        // If public unauthenticated export timed out on this large multi-tab workbook,
        // keep any previously synced snapshot and guide user to Sign in with Google for fast API v4 sync
        if (!fetchedAnyData && anyTimedOut) {
          const snap =
            !configChanged && (joSheetsCache.northJo.length > 0 || joSheetsCache.southJo.length > 0)
              ? { northJo: joSheetsCache.northJo, southJo: joSheetsCache.southJo }
              : loadJoSheetsSnapshot(activeCfg.spreadsheetId);

          if (snap) {
            finalNorth = snap.northJo;
            finalSouth = snap.southJo;
          }
          if (!authToken) {
            needsAuth = true;
            syncNotice =
              'Google Sheets public CSV export is timing out on this large multi-tab workbook. Sign in with Google to sync WebNorth and WebSouth directly via the Google Sheets API.';
          } else {
            syncNotice =
              'Google Sheets took too long to respond. Please click Refresh or try again in a moment.';
          }
        } else if (!fetchedAnyData && anyAuthError) {
          syncNotice =
            'Sign in with Google to load WebNorth and WebSouth from this Google Sheet.';
        }

        finalNorth = applyPersistedJoApprovals(
          activeCfg.spreadsheetId,
          'NorthJO',
          finalNorth,
          northRes.fetchedViaApi
        );
        finalSouth = applyPersistedJoApprovals(
          activeCfg.spreadsheetId,
          'SouthJO',
          finalSouth,
          southRes.fetchedViaApi
        );

        const sourceConfig: JoSourceConfigStatus = {
          spreadsheetId: activeCfg.spreadsheetId,
          spreadsheetUrl: activeCfg.spreadsheetUrl,
          northSheetName: activeCfg.northSheetName,
          southSheetName: activeCfg.southSheetName,
          matchedNorthSheet: matchedNorth?.name || null,
          matchedSouthSheet: matchedSouth?.name || null,
          availableTabs: tabs.map((t) => t.name),
          missingTabs,
          needsAuth,
          syncNotice,
          syncedViaApi: Boolean(northRes.fetchedViaApi || southRes.fetchedViaApi),
          ...buildJoSourceWriteMeta(activeCfg.spreadsheetId),
        };

        joSheetsCache.spreadsheetId = activeCfg.spreadsheetId;
        joSheetsCache.northJo = finalNorth;
        joSheetsCache.southJo = finalSouth;
        joSheetsCache.sourceConfig = sourceConfig;
        joSheetsCache.lastFetched = Date.now();
        joSheetsCache.error = null;

        if (fetchedAnyData) {
          saveJoSheetsSnapshot(
            activeCfg.spreadsheetId,
            finalNorth,
            finalSouth,
            joSheetsCache.lastFetched
          );
        }

        return {
          spreadsheetId: joSheetsCache.spreadsheetId,
          northJo: joSheetsCache.northJo,
          southJo: joSheetsCache.southJo,
          sourceConfig: joSheetsCache.sourceConfig,
          lastFetched: joSheetsCache.lastFetched,
        };
      } catch (err: any) {
        joSheetsCache.error = err.message || 'Failed to sync JO sheets';
        if (joSheetsCache.lastFetched > 0) {
          return {
            spreadsheetId: joSheetsCache.spreadsheetId,
            northJo: joSheetsCache.northJo,
            southJo: joSheetsCache.southJo,
            sourceConfig: {
              ...joSheetsCache.sourceConfig,
              ...buildJoSourceWriteMeta(joSheetsCache.spreadsheetId),
            },
            lastFetched: joSheetsCache.lastFetched,
          };
        }
        throw err;
      } finally {
        joSheetsCache.isFetching = false;
        joSheetsInFlight = null;
      }
    };

    joSheetsInFlight = runSync();
    return joSheetsInFlight;
  }

  // Warm up JO Creation sheets cache in the background on startup
  ensureJoSheetsCache().catch((err) => {
    console.warn('Initial JO Creation warm-up notice:', err.message);
  });

  function computeJoSheetsSummary(northJo: SyncedJoRecord[], southJo: SyncedJoRecord[]) {
    const all = [...northJo, ...southJo];
    const sitesSet = new Set<string>();
    const contractorsSet = new Set<string>();
    const validationsSet = new Set<string>();
    const approvalsSet = new Set<string>();

    let totalUnits = 0;
    let totalEnergized = 0;
    let totalOngoing = 0;
    let approvedCount = 0;
    let forClarificationCount = 0;
    let proceedForApprovalCount = 0;
    let pendingApprovalCount = 0;
    let northMaxSeq = 0;
    let southMaxSeq = 0;

    for (const r of northJo) {
      const seq = extractJoSequence(r.joNo);
      if (seq > northMaxSeq) northMaxSeq = seq;
    }
    for (const r of southJo) {
      const seq = extractJoSequence(r.joNo);
      if (seq > southMaxSeq) southMaxSeq = seq;
    }

    for (const r of all) {
      totalUnits += r.noOfUnits;
      totalEnergized += r.energized;
      totalOngoing += r.ongoing;

      if (r.site) sitesSet.add(r.site);
      if (r.contractor) contractorsSet.add(r.contractor);
      if (r.joshValidation) validationsSet.add(r.joshValidation);
      if (r.engrOtanApproval) approvalsSet.add(r.engrOtanApproval);

      const approvalUpper = r.engrOtanApproval.toUpperCase();
      const valUpper = r.joshValidation.toUpperCase();

      if (approvalUpper.includes('APPROVED')) {
        approvedCount++;
      } else {
        pendingApprovalCount++;
      }

      if (valUpper.includes('CLARIFICATION')) {
        forClarificationCount++;
      } else if (valUpper.includes('PROCEED')) {
        proceedForApprovalCount++;
      }
    }

    return {
      totalJos: all.length,
      northCount: northJo.length,
      southCount: southJo.length,
      totalUnits,
      totalEnergized,
      totalOngoing,
      approvedCount,
      forClarificationCount,
      proceedForApprovalCount,
      pendingApprovalCount,
      northMaxSeq,
      southMaxSeq,
      distinctSites: Array.from(sitesSet).sort(),
      distinctContractors: Array.from(contractorsSet).sort(),
      distinctValidations: Array.from(validationsSet).sort(),
      distinctApprovals: Array.from(approvalsSet).sort(),
    };
  }

  interface StoredJobOrderUnit {
    id: string;
    sheetRecordId?: number;
    block: string;
    lot: string;
    unitsStatus?: string;
    pwgUpdates?: string;
    unitCost: number;
    notes?: string;
  }

  interface StoredJobOrder {
    id: string;
    joNumber: string;
    joDate: string;
    targetCompletionDate: string;
    project: string;
    projectCode: string;
    developer: string;
    areaSpe: string;
    region?: JoSheetRegion;
    budgetRef?: string;
    contractRef?: string;
    incharge: string;
    contractor: string;
    scopeOfWork: string;
    priority: 'Standard' | 'Priority Move-In';
    status: 'Draft' | 'For Approval' | 'Awarded' | 'Completed' | 'Cancelled';
    preparedBy: string;
    checkedBy: string;
    approvedBy: string;
    remarks: string;
    units: StoredJobOrderUnit[];
    totalUnits: number;
    totalAmount: number;
    createdAt: string;
    updatedAt: string;
  }

  function loadJobOrders(): StoredJobOrder[] {
    try {
      if (fs.existsSync(JOB_ORDERS_FILE)) {
        const raw = fs.readFileSync(JOB_ORDERS_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.jobOrders)) {
          return parsed.jobOrders;
        }
      }
    } catch (e) {
      console.error('Failed to read job orders file:', e);
    }
    return [];
  }

  function saveJobOrders(jobOrders: StoredJobOrder[]) {
    try {
      const dir = path.dirname(JOB_ORDERS_FILE);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(
        JOB_ORDERS_FILE,
        JSON.stringify({ updatedAt: new Date().toISOString(), jobOrders }, null, 2),
        'utf-8'
      );
    } catch (e) {
      console.error('Failed to save job orders file:', e);
      throw new Error('Failed to persist Job Order to storage');
    }
  }

  // API Route: Synced JO Creation Google Sheet Tabs (WebNorth & WebSouth / configured source)
  app.get('/api/jo/sheets', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const forceRefresh = req.query.refresh === 'true';
      const activeCfg = loadJoSourceConfig();
      const hasPendingApprovals = Object.values(loadJoApprovals()).some(
        (entry) => entry && entry.spreadsheetId === activeCfg.spreadsheetId && !entry.syncedToGoogleSheet
      );
      if (hasPendingApprovals && (token || getActiveApprovalWebhookUrl())) {
        try {
          await flushPendingJoApprovals(
            activeCfg.spreadsheetId,
            activeCfg.northSheetName,
            activeCfg.southSheetName,
            token
          );
        } catch {
          // Non-fatal: pending approvals remain queued until an authorized writer syncs
        }
      }

      const { spreadsheetId, northJo, southJo, sourceConfig, lastFetched } =
        await ensureJoSheetsCache(token, forceRefresh);
      const records = [...northJo, ...southJo];
      const summary = computeJoSheetsSummary(northJo, southJo);

      res.json({
        success: true,
        spreadsheetId,
        northJo,
        southJo,
        records,
        summary,
        sourceConfig,
        lastSynced: new Date(lastFetched).toISOString(),
      });
    } catch (err: any) {
      console.error('JO sheets sync error:', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Failed to sync JO Creation sheets',
      });
    }
  });

  // API Route: Force Refresh JO Creation Sheets
  app.post('/api/jo/sheets/refresh', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const activeCfg = loadJoSourceConfig();
      const hasPendingApprovals = Object.values(loadJoApprovals()).some(
        (entry) => entry && entry.spreadsheetId === activeCfg.spreadsheetId && !entry.syncedToGoogleSheet
      );
      if (hasPendingApprovals && (token || getActiveApprovalWebhookUrl())) {
        try {
          await flushPendingJoApprovals(
            activeCfg.spreadsheetId,
            activeCfg.northSheetName,
            activeCfg.southSheetName,
            token
          );
        } catch {
          // Non-fatal: pending approvals remain queued until an authorized writer syncs
        }
      }

      const { spreadsheetId, northJo, southJo, sourceConfig, lastFetched } =
        await ensureJoSheetsCache(token, true);
      const records = [...northJo, ...southJo];
      const summary = computeJoSheetsSummary(northJo, southJo);

      res.json({
        success: true,
        spreadsheetId,
        northJo,
        southJo,
        records,
        summary,
        sourceConfig,
        lastSynced: new Date(lastFetched).toISOString(),
      });
    } catch (err: any) {
      console.error('JO sheets refresh error:', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Failed to refresh JO Creation sheets',
      });
    }
  });

  // API Route: Connect / Switch JO Creation Google Sheet Data Source (e.g., WebNorth & WebSouth)
  app.post('/api/jo/source', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const body = req.body || {};
      const rawUrlOrId = String(body.spreadsheetUrlOrId || body.spreadsheetId || '').trim();
      const spreadsheetId = extractSpreadsheetId(rawUrlOrId);
      if (!spreadsheetId) {
        return res.status(400).json({
          success: false,
          error: 'Please enter a valid Google Sheets URL or Spreadsheet ID.',
        });
      }

      const northSheetName =
        String(body.northSheetName || DEFAULT_NORTH_JO_SHEET_NAME).trim() ||
        DEFAULT_NORTH_JO_SHEET_NAME;
      const southSheetName =
        String(body.southSheetName || DEFAULT_SOUTH_JO_SHEET_NAME).trim() ||
        DEFAULT_SOUTH_JO_SHEET_NAME;
      const urlGid = extractSpreadsheetGid(rawUrlOrId);

      // Prefer user OAuth token or service account token so private sheets also work cleanly
      let readToken = token;
      if (!readToken) {
        const saRes = await getServiceAccountAccessToken();
        if (saRes.token) readToken = saRes.token;
      }

      const { tabs, needsAuth } = await discoverSpreadsheetTabs(spreadsheetId, readToken);
      if (needsAuth) {
        return res.status(401).json({
          success: false,
          needsAuth: true,
          error:
            'This Google Sheet is private. Please sign in with Google (or share it as "Anyone with the link can view") to sync JO data.',
        });
      }

      if (tabs.length === 0) {
        return res.status(400).json({
          success: false,
          error:
            'Could not read sheet tabs from that Google Sheet. Please verify the URL and sharing permissions.',
        });
      }

      let matchedNorth = findMatchingTab(tabs, [
        northSheetName,
        'WebNorth',
        'NorthJO',
        'North JO',
        'North',
      ]);
      const matchedSouth = findMatchingTab(tabs, [
        southSheetName,
        'WebSouth',
        'SouthJO',
        'South JO',
        'South',
      ]);
      if (!matchedNorth && !matchedSouth) {
        matchedNorth = (urlGid ? tabs.find((t) => t.gid === urlGid) : null) || tabs[0];
      }

      const resolvedUrl = sanitizeSpreadsheetUrlInput(rawUrlOrId, spreadsheetId);
      saveJoSourceConfig({
        spreadsheetId,
        spreadsheetUrl: resolvedUrl,
        northSheetName: matchedNorth?.name || northSheetName,
        southSheetName: matchedSouth?.name || southSheetName,
      });

      const synced = await ensureJoSheetsCache(token, true);
      const records = [...synced.northJo, ...synced.southJo];
      const summary = computeJoSheetsSummary(synced.northJo, synced.southJo);

      res.json({
        success: true,
        spreadsheetId: synced.spreadsheetId,
        northJo: synced.northJo,
        southJo: synced.southJo,
        records,
        summary,
        sourceConfig: synced.sourceConfig,
        lastSynced: new Date(synced.lastFetched).toISOString(),
      });
    } catch (err: any) {
      console.error('Update JO source error:', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Failed to connect JO Creation Google Sheet',
      });
    }
  });

  async function writeApprovalViaSheetsApi(params: {
    spreadsheetId: string;
    sheetName: string;
    joNo: string;
    rowNumber: number;
    bearerToken: string;
    value?: string;
  }): Promise<{
    ok: boolean;
    targetColumn: string;
    targetRowNumber: number;
    error?: string;
    status?: number;
    needsConsent?: boolean;
  }> {
    const { spreadsheetId, sheetName, joNo, rowNumber, bearerToken } = params;
    const cellValue = params.value !== undefined ? params.value : 'APPROVED';
    let targetColLetter = 'Q';
    let targetRowNumber = rowNumber;

    try {
      // Read the full tab without hardcoded A1:Z5000 bounds so sheets with <26 columns or <5000 rows never throw "exceeds grid limits"
      const readRange = encodeURIComponent(formatSheetRange(sheetName));
      const readUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values/${readRange}`;
      const readResp = await fetch(readUrl, {
        headers: { Authorization: `Bearer ${bearerToken}` },
        signal: AbortSignal.timeout(10000),
      });

      if (!readResp.ok) {
        const errBody: any = await readResp.json().catch(() => ({}));
        const msg = errBody?.error?.message || readResp.statusText || `HTTP ${readResp.status}`;
        const lower = msg.toLowerCase();
        return {
          ok: false,
          targetColumn: targetColLetter,
          targetRowNumber,
          error: msg,
          status: readResp.status,
          needsConsent:
            readResp.status === 403 &&
            (lower.includes('insufficient') || lower.includes('scope')),
        };
      }

      const readData: any = await readResp.json();
      const values: string[][] = Array.isArray(readData.values) ? readData.values : [];
      if (values.length <= 1) {
        return {
          ok: false,
          targetColumn: targetColLetter,
          targetRowNumber,
          error: `Sheet "${sheetName}" returned no data rows.`,
        };
      }

      let headerRowIndex = 0;
      for (let r = 0; r < Math.min(values.length, 10); r++) {
        const normalized = values[r].map((h) =>
          String(h || '').trim().toUpperCase().replace(/\s+/g, ' ')
        );
        if (
          normalized.some(
            (h) =>
              h === 'JO NO' ||
              h === 'JO NO.' ||
              h === 'JO NUMBER' ||
              h === 'JOB ORDER NO' ||
              h.includes('JO NO')
          )
        ) {
          headerRowIndex = r;
          break;
        }
      }

      const headerRow = values[headerRowIndex].map((h) =>
        String(h || '').trim().toUpperCase().replace(/\s+/g, ' ')
      );
      const findCol = (aliases: string[]): number => {
        for (const alias of aliases) {
          const idx = headerRow.findIndex((h) => h === alias);
          if (idx !== -1) return idx;
        }
        for (const alias of aliases) {
          const idx = headerRow.findIndex((h) => h.includes(alias));
          if (idx !== -1) return idx;
        }
        return -1;
      };

      const idxJoNo = findCol(['JO NO', 'JO NO.', 'JO NUMBER', 'J.O. NO', 'JOB ORDER NO', 'JO #']);
      const idxExplicitWebApp = findCol(['WEB APP APPROVAL']);
      const idxApproval = findCol([
        'ENGR OTAN APPROVAL',
        'ENGR. OTAN APPROVAL',
        'OTAN APPROVAL',
      ]);

      if (idxJoNo === -1) {
        return {
          ok: false,
          targetColumn: targetColLetter,
          targetRowNumber,
          error: `Could not locate JO NO column in "${sheetName}".`,
        };
      }

      const targetColIdx =
        idxExplicitWebApp !== -1
          ? idxExplicitWebApp
          : idxApproval !== -1
            ? idxApproval + 1
            : 16; // Column Q (0-indexed 16)
      targetColLetter = columnIndexToLetter(targetColIdx);

      const normJo = (v: unknown) =>
        String(v || '').trim().toUpperCase().replace(/\s+/g, ' ');
      const targetJoNorm = normJo(joNo);

      let resolvedRow = -1;
      if (
        rowNumber >= headerRowIndex + 2 &&
        rowNumber <= values.length &&
        normJo(values[rowNumber - 1]?.[idxJoNo]) === targetJoNorm
      ) {
        resolvedRow = rowNumber;
      } else {
        for (let i = headerRowIndex + 1; i < values.length; i++) {
          if (normJo(values[i]?.[idxJoNo]) === targetJoNorm) {
            resolvedRow = i + 1;
            break;
          }
        }
      }

      if (resolvedRow === -1) {
        return {
          ok: false,
          targetColumn: targetColLetter,
          targetRowNumber,
          error: `Could not find Job Order "${joNo}" in "${sheetName}".`,
        };
      }

      targetRowNumber = resolvedRow;
      const cellRange = encodeURIComponent(
        formatSheetRange(sheetName, `${targetColLetter}${targetRowNumber}`)
      );
      const cellWriteUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values/${cellRange}?valueInputOption=USER_ENTERED`;
      const doCellPut = () =>
        fetch(cellWriteUrl, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${bearerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            values: [[cellValue]],
          }),
          signal: AbortSignal.timeout(10000),
        });

      let writeResp = await doCellPut();

      // Auto-expand sheet grid if Column Q (or target row) exceeds current sheet columnCount/rowCount
      if (!writeResp.ok && writeResp.status === 400) {
        const firstErrBody: any = await writeResp.json().catch(() => ({}));
        const firstMsg = String(firstErrBody?.error?.message || writeResp.statusText || '');
        if (firstMsg.toLowerCase().includes('grid limits')) {
          try {
            const metaResp = await fetch(
              `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
                spreadsheetId
              )}?fields=sheets.properties(sheetId,title,gridProperties)`,
              {
                headers: { Authorization: `Bearer ${bearerToken}` },
                signal: AbortSignal.timeout(8000),
              }
            );
            if (metaResp.ok) {
              const metaJson: any = await metaResp.json();
              const sheetProps = (metaJson?.sheets || []).find(
                (s: any) =>
                  String(s?.properties?.title || '').trim().toLowerCase() ===
                  sheetName.trim().toLowerCase()
              )?.properties;
              if (sheetProps && typeof sheetProps.sheetId === 'number') {
                const currentRows = Number(sheetProps.gridProperties?.rowCount || 1000);
                const currentCols = Number(sheetProps.gridProperties?.columnCount || 16);
                const nextRows = Math.max(currentRows, targetRowNumber);
                const nextCols = Math.max(currentCols, targetColIdx + 1);
                const resizeResp = await fetch(
                  `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
                    spreadsheetId
                  )}:batchUpdate`,
                  {
                    method: 'POST',
                    headers: {
                      Authorization: `Bearer ${bearerToken}`,
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                      requests: [
                        {
                          updateSheetProperties: {
                            properties: {
                              sheetId: sheetProps.sheetId,
                              gridProperties: {
                                rowCount: nextRows,
                                columnCount: nextCols,
                              },
                            },
                            fields: 'gridProperties(rowCount,columnCount)',
                          },
                        },
                      ],
                    }),
                    signal: AbortSignal.timeout(8000),
                  }
                );
                if (resizeResp.ok) {
                  writeResp = await doCellPut();
                }
              }
            }
          } catch {
            // Fall through to error handling below
          }
        } else {
          return {
            ok: false,
            targetColumn: targetColLetter,
            targetRowNumber,
            error: firstMsg || `HTTP ${writeResp.status}`,
            status: writeResp.status,
            needsConsent: false,
          };
        }
      }

      if (writeResp.ok) {
        // Best-effort ensure column header says WEB APP APPROVAL if blank (never fail approval if Row 1 is protected)
        const existingHeader = String(values[headerRowIndex]?.[targetColIdx] || '').trim();
        if (!existingHeader && cellValue !== '') {
          try {
            const headerRange = encodeURIComponent(
              formatSheetRange(sheetName, `${targetColLetter}${headerRowIndex + 1}`)
            );
            await fetch(
              `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
                spreadsheetId
              )}/values/${headerRange}?valueInputOption=USER_ENTERED`,
              {
                method: 'PUT',
                headers: {
                  Authorization: `Bearer ${bearerToken}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ values: [['WEB APP APPROVAL']] }),
                signal: AbortSignal.timeout(6000),
              }
            );
          } catch {
            // Non-fatal if Row 1 is protected
          }
        }
        return { ok: true, targetColumn: targetColLetter, targetRowNumber };
      }

      const errBody: any = await writeResp.json().catch(() => ({}));
      const msg = errBody?.error?.message || writeResp.statusText || `HTTP ${writeResp.status}`;
      const lower = msg.toLowerCase();
      return {
        ok: false,
        targetColumn: targetColLetter,
        targetRowNumber,
        error: msg,
        status: writeResp.status,
        needsConsent:
          writeResp.status === 403 &&
          (lower.includes('insufficient') || lower.includes('scope')),
      };
    } catch (err) {
      return {
        ok: false,
        targetColumn: targetColLetter,
        targetRowNumber,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function writeApprovalToGoogleSheet(params: {
    spreadsheetId: string;
    sheetName: string;
    joNo: string;
    rowNumber: number;
    targetColumn: string;
    oauthToken?: string;
    approvedBy: string;
    value?: string;
  }): Promise<{
    synced: boolean;
    targetColumn: string;
    targetRowNumber: number;
    error: string | null;
    needsConsent?: boolean;
    oauthStatus?: number;
  }> {
    const cellValue = params.value !== undefined ? params.value : 'APPROVED';
    let targetColLetter = params.targetColumn || 'Q';
    let targetRowNumber = params.rowNumber || 0;
    const errors: string[] = [];
    let needsConsent = false;
    let oauthStatus: number | undefined;

    // 1. Authorized Google OAuth user token
    if (params.oauthToken) {
      const res = await writeApprovalViaSheetsApi({
        spreadsheetId: params.spreadsheetId,
        sheetName: params.sheetName,
        joNo: params.joNo,
        rowNumber: targetRowNumber,
        bearerToken: params.oauthToken,
        value: cellValue,
      });
      targetColLetter = res.targetColumn || targetColLetter;
      targetRowNumber = res.targetRowNumber || targetRowNumber;
      if (res.ok) {
        return {
          synced: true,
          targetColumn: targetColLetter,
          targetRowNumber,
          error: null,
        };
      }
      oauthStatus = res.status;
      if (res.needsConsent) needsConsent = true;
      if (res.error) {
        if (res.status === 403 && !res.needsConsent) {
          errors.push(
            `Google OAuth: Account "${params.approvedBy}" needs Editor access on the JO-CONTRACT CREATION Google Sheet (${res.error}). Share the sheet as Editor with ${params.approvedBy}.`
          );
        } else {
          errors.push(`Google OAuth: ${res.error}`);
        }
      }
    }

    // 2. Optional Server Service Account JSON (zero-login server-to-server write)
    const saRes = await getServiceAccountAccessToken();
    if (saRes.token) {
      const res = await writeApprovalViaSheetsApi({
        spreadsheetId: params.spreadsheetId,
        sheetName: params.sheetName,
        joNo: params.joNo,
        rowNumber: targetRowNumber,
        bearerToken: saRes.token,
        value: cellValue,
      });
      targetColLetter = res.targetColumn || targetColLetter;
      targetRowNumber = res.targetRowNumber || targetRowNumber;
      if (res.ok) {
        serviceAccountHealth.sheetAccessOk = true;
        serviceAccountHealth.error = null;
        return {
          synced: true,
          targetColumn: targetColLetter,
          targetRowNumber,
          error: null,
        };
      }
      if (res.status === 401 || res.status === 403) {
        serviceAccountHealth.sheetAccessOk = false;
        serviceAccountHealth.error = res.error || 'Permission denied';
      }
      if (res.error) {
        const hint =
          res.status === 403 && saRes.clientEmail
            ? ` (Share the Google Sheet as Editor with ${saRes.clientEmail})`
            : '';
        errors.push(`Service Account: ${res.error}${hint}`);
      }
    } else if (saRes.error) {
      errors.push(`Service Account: ${saRes.error}`);
    }

    // 3. Google Apps Script Web App webhook (zero-login real-time write configured on the spreadsheet)
    if (getActiveApprovalWebhookUrl()) {
      const webhookRes = await pushApprovalViaAppsScriptWebhook({
        spreadsheetId: params.spreadsheetId,
        sheetName: params.sheetName,
        joNo: params.joNo,
        rowNumber: targetRowNumber,
        targetColumn: targetColLetter,
        approvedBy: params.approvedBy,
        value: cellValue,
      });
      if (webhookRes.ok) {
        return {
          synced: true,
          targetColumn: targetColLetter,
          targetRowNumber,
          error: null,
        };
      }
      if (webhookRes.error) {
        errors.push(`Apps Script: ${webhookRes.error}`);
      }
    }

    const fallbackError =
      errors.length > 0
        ? errors.join(' | ')
        : 'Sign in with Google (jmerquiado@gmail.com, jmerquiado.apec@gmail.com, joshsombrero.apec@gmail.com, or jsombrero19@gmail.com with Editor permission) to update Column Q.';

    return {
      synced: false,
      targetColumn: targetColLetter,
      targetRowNumber,
      error: fallbackError,
      needsConsent,
      oauthStatus,
    };
  }

  async function flushPendingJoApprovals(
    spreadsheetId: string,
    northSheetName: string,
    southSheetName: string,
    oauthToken?: string
  ): Promise<{ syncedCount: number; failedCount: number; lastError: string | null }> {
    const approvals = loadJoApprovals();
    let syncedCount = 0;
    let failedCount = 0;
    let lastError: string | null = null;
    let modified = false;

    for (const [key, entry] of Object.entries(approvals)) {
      if (!entry || entry.spreadsheetId !== spreadsheetId || entry.syncedToGoogleSheet) {
        continue;
      }

      const sheetName = entry.region === 'NorthJO' ? northSheetName : southSheetName;
      const writeRes = await writeApprovalToGoogleSheet({
        spreadsheetId,
        sheetName,
        joNo: entry.joNo,
        rowNumber: entry.rowNumber,
        targetColumn: entry.targetColumn || 'Q',
        oauthToken,
        approvedBy: entry.approvedBy,
      });

      if (writeRes.synced) {
        approvals[key] = {
          ...entry,
          rowNumber: writeRes.targetRowNumber || entry.rowNumber,
          targetColumn: writeRes.targetColumn || entry.targetColumn,
          syncedToGoogleSheet: true,
        };
        syncedCount++;
        modified = true;
      } else {
        failedCount++;
        lastError = writeRes.error;
      }
    }

    if (modified) {
      writeJoApprovalsMap(approvals);
    }

    return { syncedCount, failedCount, lastError };
  }

  // API Route: Configure or test Google Apps Script Web App URL for passwordless real-time Column Q writes
  app.post('/api/jo/sheets/webhook', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const rawUrl = String(req.body?.approvalWebhookUrl || '').trim();

      let sanitized: string | null = null;
      if (rawUrl) {
        sanitized = sanitizeAppsScriptWebhookUrl(rawUrl);
        if (!sanitized) {
          return res.status(400).json({
            success: false,
            error:
              'Please enter a valid Google Apps Script Web App URL (must start with https://script.google.com/macros/s/...).',
          });
        }
      }

      const currentCfg = loadJoSourceConfig();
      saveJoSourceConfig({
        spreadsheetId: currentCfg.spreadsheetId,
        northSheetName: currentCfg.northSheetName,
        southSheetName: currentCfg.southSheetName,
        approvalWebhookUrl: sanitized || '',
      });

      const currentSheets = await ensureJoSheetsCache(token, false);
      const northSheetName =
        currentSheets.sourceConfig.matchedNorthSheet || currentCfg.northSheetName;
      const southSheetName =
        currentSheets.sourceConfig.matchedSouthSheet || currentCfg.southSheetName;

      const flushRes = sanitized
        ? await flushPendingJoApprovals(
            currentCfg.spreadsheetId,
            northSheetName,
            southSheetName,
            token
          )
        : { syncedCount: 0, failedCount: 0, lastError: null };

      const refreshed = await ensureJoSheetsCache(token, true);
      const records = [...refreshed.northJo, ...refreshed.southJo];
      const summary = computeJoSheetsSummary(refreshed.northJo, refreshed.southJo);

      res.json({
        success: true,
        syncedCount: flushRes.syncedCount,
        failedCount: flushRes.failedCount,
        lastError: flushRes.lastError,
        sheets: {
          success: true,
          spreadsheetId: refreshed.spreadsheetId,
          northJo: refreshed.northJo,
          southJo: refreshed.southJo,
          records,
          summary,
          sourceConfig: refreshed.sourceConfig,
          lastSynced: new Date(refreshed.lastFetched).toISOString(),
        },
      });
    } catch (err: any) {
      console.error('Save JO approval webhook error:', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Failed to configure Google Apps Script Web App URL',
      });
    }
  });

  function mergeExternalJoApprovals(
    spreadsheetId: string,
    incomingApprovals: any[]
  ): void {
    if (!Array.isArray(incomingApprovals) || incomingApprovals.length === 0) return;
    const approvals = loadJoApprovals();
    let changed = false;

    for (const item of incomingApprovals) {
      if (!item || typeof item !== 'object') continue;
      const itemRegion: JoSheetRegion | null =
        item.region === 'SouthJO'
          ? 'SouthJO'
          : item.region === 'NorthJO'
            ? 'NorthJO'
            : null;
      const joNo = String(item.joNo || '').trim();
      const itemSheetId = String(item.spreadsheetId || spreadsheetId).trim();
      if (!itemRegion || !joNo || itemSheetId !== spreadsheetId) continue;

      const key = makeJoApprovalKey(spreadsheetId, itemRegion, joNo);
      const existing = approvals[key];
      const alreadySynced =
        Boolean(existing?.syncedToGoogleSheet) || Boolean(item.syncedToGoogleSheet);

      if (!existing) {
        approvals[key] = {
          spreadsheetId,
          region: itemRegion,
          joNo,
          rowNumber: Number(item.rowNumber) || 0,
          targetColumn: String(item.targetColumn || 'Q').trim() || 'Q',
          status: 'APPROVED',
          approvedBy: String(item.approvedByName || item.approvedBy || 'Authorized Approver').trim(),
          approvedAt: String(item.approvedAt || new Date().toISOString()),
          syncedToGoogleSheet: alreadySynced,
        };
        changed = true;
      } else if (alreadySynced && !existing.syncedToGoogleSheet) {
        approvals[key] = {
          ...existing,
          syncedToGoogleSheet: true,
        };
        changed = true;
      }
    }

    if (changed) {
      writeJoApprovalsMap(approvals);
    }
  }

  // API Route: Reconcile live Firestore approvals with server cache and Google Sheets Column Q (no popup required)
  app.post('/api/jo/sheets/reconcile', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const activeCfg = loadJoSourceConfig();
      const activeSpreadsheetId = activeCfg.spreadsheetId;
      const incomingApprovals = Array.isArray(req.body?.approvals)
        ? req.body.approvals
        : [];

      const currentSheets = await ensureJoSheetsCache(token, false);
      const existingApprovals = loadJoApprovals();
      const sheetRowLookup = new Map<string, SyncedJoRecord>();
      for (const r of [...currentSheets.northJo, ...currentSheets.southJo]) {
        if (r.joNo) {
          sheetRowLookup.set(`${r.region}::${r.joNo.trim().toUpperCase()}`, r);
        }
      }

      const filteredIncoming = incomingApprovals.filter((item: any) => {
        if (!item || typeof item !== 'object') return false;
        const itemRegion: JoSheetRegion | null =
          item.region === 'SouthJO'
            ? 'SouthJO'
            : item.region === 'NorthJO'
              ? 'NorthJO'
              : null;
        const joNo = String(item.joNo || '').trim();
        if (!itemRegion || !joNo) return false;
        const sheetRec = sheetRowLookup.get(`${itemRegion}::${joNo.toUpperCase()}`);
        const sheetApproved = Boolean(
          sheetRec &&
            (sheetRec.webAppApproval || '').toUpperCase().includes('APPROVED') &&
            !(sheetRec.webAppApproval || '').toUpperCase().includes('DISAPPROVED')
        );
        const key = makeJoApprovalKey(activeSpreadsheetId, itemRegion, joNo);
        if (
          currentSheets.sourceConfig.syncedViaApi &&
          Boolean(item.syncedToGoogleSheet) &&
          sheetRec &&
          !sheetApproved &&
          !existingApprovals[key]
        ) {
          return false;
        }
        return true;
      });

      mergeExternalJoApprovals(activeSpreadsheetId, filteredIncoming);

      const northSheetName =
        currentSheets.sourceConfig.matchedNorthSheet || activeCfg.northSheetName;
      const southSheetName =
        currentSheets.sourceConfig.matchedSouthSheet || activeCfg.southSheetName;

      const hasSheetWriter =
        Boolean(token) ||
        Boolean(getActiveApprovalWebhookUrl()) ||
        Boolean(
          String(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim() &&
            !String(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '')
              .trim()
              .startsWith('MY_')
        );

      let flushRes = { syncedCount: 0, failedCount: 0, lastError: null as string | null };
      if (hasSheetWriter) {
        flushRes = await flushPendingJoApprovals(
          activeSpreadsheetId,
          northSheetName,
          southSheetName,
          token
        );
      }

      const refreshed =
        flushRes.syncedCount > 0 && token
          ? await ensureJoSheetsCache(token, true)
          : await ensureJoSheetsCache(token, false);

      const finalApprovals = loadJoApprovals();
      const syncedItems = Object.values(finalApprovals)
        .filter(
          (entry) =>
            entry &&
            entry.spreadsheetId === activeSpreadsheetId &&
            entry.syncedToGoogleSheet
        )
        .map((entry) => ({
          region: entry.region,
          joNo: entry.joNo,
          rowNumber: entry.rowNumber,
          targetColumn: entry.targetColumn || 'Q',
        }));

      const records = [...refreshed.northJo, ...refreshed.southJo];
      const summary = computeJoSheetsSummary(refreshed.northJo, refreshed.southJo);

      res.json({
        success: true,
        syncedCount: flushRes.syncedCount,
        failedCount: flushRes.failedCount,
        syncedItems,
        lastError: flushRes.lastError,
        sheets: {
          success: true,
          spreadsheetId: refreshed.spreadsheetId,
          northJo: refreshed.northJo,
          southJo: refreshed.southJo,
          records,
          summary,
          sourceConfig: refreshed.sourceConfig,
          lastSynced: new Date(refreshed.lastFetched).toISOString(),
        },
      });
    } catch (err: any) {
      console.error('Reconcile JO approvals error:', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Failed to reconcile Job Order approvals',
      });
    }
  });

  // API Route: Push any pending locally-saved approvals to Google Sheets Column Q
  app.post('/api/jo/sheets/sync-pending', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);

      if (token) {
        try {
          const tokenInfo = await inspectGoogleAccessToken(token);
          if (!tokenInfo.valid) {
            return res.status(401).json({
              success: false,
              needsAuth: true,
              error: 'Your Google session expired. Please sign in again to sync Column Q.',
            });
          }
          if (
            tokenInfo.scopes.length > 0 &&
            !tokenInfo.scopes.includes('https://www.googleapis.com/auth/spreadsheets')
          ) {
            return res.status(403).json({
              success: false,
              needsAuth: true,
              needsConsent: true,
              error:
                'Google Sheets edit permission was not granted. Please sign in again and allow spreadsheet editing.',
            });
          }
        } catch {
          // Allow direct Sheets API attempt below if tokeninfo check fails transiently
        }
      }

      const activeCfg = loadJoSourceConfig();
      if (Array.isArray(req.body?.approvals)) {
        mergeExternalJoApprovals(activeCfg.spreadsheetId, req.body.approvals);
      }
      const currentSheets = await ensureJoSheetsCache(token, false);
      const northSheetName =
        currentSheets.sourceConfig.matchedNorthSheet || activeCfg.northSheetName;
      const southSheetName =
        currentSheets.sourceConfig.matchedSouthSheet || activeCfg.southSheetName;

      const flushRes = await flushPendingJoApprovals(
        activeCfg.spreadsheetId,
        northSheetName,
        southSheetName,
        token
      );

      const refreshed = await ensureJoSheetsCache(token, true);
      const records = [...refreshed.northJo, ...refreshed.southJo];
      const summary = computeJoSheetsSummary(refreshed.northJo, refreshed.southJo);

      res.json({
        success: true,
        syncedCount: flushRes.syncedCount,
        failedCount: flushRes.failedCount,
        lastError: flushRes.lastError,
        sheets: {
          success: true,
          spreadsheetId: refreshed.spreadsheetId,
          northJo: refreshed.northJo,
          southJo: refreshed.southJo,
          records,
          summary,
          sourceConfig: refreshed.sourceConfig,
          lastSynced: new Date(refreshed.lastFetched).toISOString(),
        },
      });
    } catch (err: any) {
      console.error('Sync pending JO approvals error:', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Failed to sync pending approvals to Google Sheets',
      });
    }
  });

  function verifyJoApprovalPassword(submitted: string): boolean {
    const expected = String(process.env.JO_APPROVAL_PASSWORD || 'pwgeo');
    const submittedHash = crypto.createHash('sha256').update(String(submitted || ''), 'utf8').digest();
    const expectedHash = crypto.createHash('sha256').update(expected, 'utf8').digest();
    return crypto.timingSafeEqual(submittedHash, expectedHash);
  }

  // API Route: Verify approval password before allowing drilldown approval to proceed
  app.post('/api/jo/sheets/verify-password', (req: Request, res: Response) => {
    const submitted = String(req.body?.password || '');
    if (!submitted) {
      return res.status(400).json({
        success: false,
        error: 'Approval password is required.',
      });
    }
    if (!verifyJoApprovalPassword(submitted)) {
      return res.status(403).json({
        success: false,
        error: 'Incorrect approval password.',
      });
    }
    return res.json({ success: true });
  });

  // API Route: Approve a Job Order non-destructively into Column Q (beside ENGR OTAN APPROVAL)
  // Requires approval password, then writes Column Q in Google Sheets in real time whenever write access is present.
  app.post('/api/jo/sheets/approve', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);

      const body = req.body || {};
      const region: JoSheetRegion | null =
        body.region === 'SouthJO' ? 'SouthJO' : body.region === 'NorthJO' ? 'NorthJO' : null;
      const joNo = String(body.joNo || '').trim();
      const hintedRowNumber = Number(body.rowNumber) || 0;
      const rawApproverEmail = String(body.approverEmail || '').trim().toLowerCase();
      const submittedPassword = String(body.approvalPassword || '');

      if (!region) {
        return res
          .status(400)
          .json({ success: false, error: 'Invalid sheet region (expected NorthJO or SouthJO).' });
      }
      if (!joNo || joNo.length > 120) {
        return res
          .status(400)
          .json({ success: false, error: 'A valid JO Number is required to approve this Job Order.' });
      }
      if (!verifyJoApprovalPassword(submittedPassword)) {
        return res.status(403).json({
          success: false,
          needsPassword: true,
          error: 'Incorrect or missing approval password.',
        });
      }

      // Inspect OAuth token best-effort to extract email; always pass token directly to Sheets API when present.
      let verifiedEmail: string | null = null;
      if (token) {
        try {
          const tokenInfo = await inspectGoogleAccessToken(token);
          if (tokenInfo.valid && tokenInfo.email) {
            verifiedEmail = tokenInfo.email;
          }
        } catch {
          // Proceed directly with Google Sheets API
        }
      }

      const activeCfg = loadJoSourceConfig();
      const activeSpreadsheetId = activeCfg.spreadsheetId;
      // Refresh if cache belongs to another linked spreadsheet or hasn't loaded yet
      if (
        joSheetsCache.spreadsheetId !== activeSpreadsheetId ||
        (joSheetsCache.northJo.length === 0 && joSheetsCache.southJo.length === 0)
      ) {
        await ensureJoSheetsCache(token, false);
      }
      const sheetName =
        region === 'NorthJO'
          ? joSheetsCache.sourceConfig.matchedNorthSheet || activeCfg.northSheetName
          : joSheetsCache.sourceConfig.matchedSouthSheet || activeCfg.southSheetName;

      const regionList = region === 'NorthJO' ? joSheetsCache.northJo : joSheetsCache.southJo;
      const matchedCachedRecord = regionList.find(
        (r) => r.joNo.trim().toUpperCase() === joNo.toUpperCase()
      );

      let targetColLetter = matchedCachedRecord?.webAppApprovalCol || 'Q';
      let targetRowNumber = matchedCachedRecord?.rowNumber || hintedRowNumber || 0;
      const approvedBy =
        verifiedEmail || rawApproverEmail || DEFAULT_AUTHORIZED_APPROVERS.join(' / ');

      const writeRes = await writeApprovalToGoogleSheet({
        spreadsheetId: activeSpreadsheetId,
        sheetName,
        joNo,
        rowNumber: targetRowNumber,
        targetColumn: targetColLetter,
        oauthToken: token,
        approvedBy,
      });

      targetColLetter = writeRes.targetColumn || targetColLetter;
      targetRowNumber = writeRes.targetRowNumber || targetRowNumber;
      const syncedToGoogleSheet = writeRes.synced;

      if (!matchedCachedRecord && !syncedToGoogleSheet) {
        return res.status(404).json({
          success: false,
          error: `Could not find Job Order "${joNo}" in ${sheetName}.`,
        });
      }

      // Persist approval server-side (marks syncedToGoogleSheet=true when written to Column Q, or queues for sync)
      saveJoApproval({
        spreadsheetId: activeSpreadsheetId,
        region,
        joNo,
        rowNumber: targetRowNumber,
        targetColumn: targetColLetter,
        status: 'APPROVED',
        approvedBy,
        approvedAt: new Date().toISOString(),
        syncedToGoogleSheet,
      });

      const markApprovedInList = (list: SyncedJoRecord[]) =>
        list.map((r) =>
          r.joNo.trim().toUpperCase() === joNo.toUpperCase()
            ? {
                ...r,
                webAppApproval: 'APPROVED',
                webAppApprovalCol: targetColLetter,
                webAppApprovalSynced: syncedToGoogleSheet,
              }
            : r
        );

      if (region === 'NorthJO') {
        joSheetsCache.northJo = markApprovedInList(joSheetsCache.northJo);
      } else {
        joSheetsCache.southJo = markApprovedInList(joSheetsCache.southJo);
      }

      let northJo = applyPersistedJoApprovals(
        activeSpreadsheetId,
        'NorthJO',
        joSheetsCache.northJo
      );
      let southJo = applyPersistedJoApprovals(
        activeSpreadsheetId,
        'SouthJO',
        joSheetsCache.southJo
      );
      let nextSourceConfig: JoSourceConfigStatus = {
        ...joSheetsCache.sourceConfig,
        ...buildJoSourceWriteMeta(activeSpreadsheetId),
      };

      // Force-refresh live from the Google Sheet when Column Q write succeeded via OAuth or Service Account
      if (syncedToGoogleSheet && (token || serviceAccountHealth.sheetAccessOk)) {
        try {
          const refreshed = await ensureJoSheetsCache(token, true);
          northJo = refreshed.northJo;
          southJo = refreshed.southJo;
          nextSourceConfig = refreshed.sourceConfig;
        } catch {
          // Keep immediately updated cache if re-read times out
        }
      } else {
        saveJoSheetsSnapshot(activeSpreadsheetId, northJo, southJo, Date.now());
      }

      const allRecords = [...northJo, ...southJo];
      const summary = computeJoSheetsSummary(northJo, southJo);
      const updatedRecord =
        (region === 'NorthJO' ? northJo : southJo).find(
          (r) => r.joNo.trim().toUpperCase() === joNo.toUpperCase()
        ) || null;

      res.json({
        success: true,
        approvedJoNo: joNo,
        approvedBy,
        targetColumn: targetColLetter,
        syncedToGoogleSheet,
        sheetSyncError: syncedToGoogleSheet ? null : writeRes.error || null,
        needsAuth:
          !syncedToGoogleSheet &&
          (!token || writeRes.oauthStatus === 401 || Boolean(writeRes.needsConsent)),
        needsConsent: !syncedToGoogleSheet && Boolean(writeRes.needsConsent),
        updatedRecord,
        sheets: {
          success: true,
          spreadsheetId: activeSpreadsheetId,
          northJo,
          southJo,
          records: allRecords,
          summary,
          sourceConfig: nextSourceConfig,
          lastSynced: new Date(joSheetsCache.lastFetched || Date.now()).toISOString(),
        },
      });
    } catch (err: any) {
      console.error('Approve JO sheet error:', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Failed to approve Job Order',
      });
    }
  });

  // API Route: Remove / Clear Web App Approval in Column Q of Google Sheets
  app.post('/api/jo/sheets/unapprove', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);

      const body = req.body || {};
      const region: JoSheetRegion | null =
        body.region === 'SouthJO' ? 'SouthJO' : body.region === 'NorthJO' ? 'NorthJO' : null;
      const joNo = String(body.joNo || '').trim();
      const hintedRowNumber = Number(body.rowNumber) || 0;
      const rawApproverEmail = String(body.approverEmail || '').trim().toLowerCase();

      if (!region) {
        return res
          .status(400)
          .json({ success: false, error: 'Invalid sheet region (expected NorthJO or SouthJO).' });
      }
      if (!joNo || joNo.length > 120) {
        return res
          .status(400)
          .json({ success: false, error: 'A valid JO Number is required to remove approval.' });
      }

      // Inspect OAuth token best-effort without host-side rejections
      let verifiedEmail: string | null = null;
      if (token) {
        try {
          const tokenInfo = await inspectGoogleAccessToken(token);
          if (tokenInfo.valid && tokenInfo.email) {
            verifiedEmail = tokenInfo.email;
          }
        } catch {
          // Proceed directly with Google Sheets API
        }
      }

      const activeCfg = loadJoSourceConfig();
      const activeSpreadsheetId = activeCfg.spreadsheetId;
      if (joSheetsCache.northJo.length === 0 && joSheetsCache.southJo.length === 0) {
        await ensureJoSheetsCache(token, false);
      }
      const sheetName =
        region === 'NorthJO'
          ? joSheetsCache.sourceConfig.matchedNorthSheet || activeCfg.northSheetName
          : joSheetsCache.sourceConfig.matchedSouthSheet || activeCfg.southSheetName;

      const regionList = region === 'NorthJO' ? joSheetsCache.northJo : joSheetsCache.southJo;
      const matchedCachedRecord = regionList.find(
        (r) => r.joNo.trim().toUpperCase() === joNo.toUpperCase()
      );
      const existingSaved =
        loadJoApprovals()[makeJoApprovalKey(activeSpreadsheetId, region, joNo)];
      const isLocalPendingOnly = Boolean(
        body.dbOnlyPending ||
          (existingSaved && !existingSaved.syncedToGoogleSheet) ||
          (matchedCachedRecord && matchedCachedRecord.webAppApprovalSynced === false)
      );

      let targetColLetter = matchedCachedRecord?.webAppApprovalCol || 'Q';
      let targetRowNumber = matchedCachedRecord?.rowNumber || hintedRowNumber || 0;
      const approvedBy =
        verifiedEmail || rawApproverEmail || DEFAULT_AUTHORIZED_APPROVERS.join(' / ');

      const clearRes = await writeApprovalToGoogleSheet({
        spreadsheetId: activeSpreadsheetId,
        sheetName,
        joNo,
        rowNumber: targetRowNumber,
        targetColumn: targetColLetter,
        oauthToken: token,
        approvedBy,
        value: '',
      });

      targetColLetter = clearRes.targetColumn || targetColLetter;
      targetRowNumber = clearRes.targetRowNumber || targetRowNumber;

      if (!matchedCachedRecord && !clearRes.synced && !existingSaved && !body.dbOnlyPending) {
        return res.status(404).json({
          success: false,
          error: `Could not find Job Order "${joNo}" in ${sheetName}.`,
        });
      }

      if (!clearRes.synced && !isLocalPendingOnly) {
        const statusCode = clearRes.needsConsent
          ? 403
          : clearRes.oauthStatus === 401 || !token
            ? 401
            : 502;
        return res.status(statusCode).json({
          success: false,
          needsAuth:
            !token ||
            clearRes.oauthStatus === 401 ||
            Boolean(clearRes.needsConsent),
          needsConsent: Boolean(clearRes.needsConsent),
          error:
            clearRes.error ||
            `Failed to clear Column ${targetColLetter} of ${sheetName}.`,
        });
      }

      deleteJoApproval(activeSpreadsheetId, region, joNo);

      const clearRecordInList = (list: SyncedJoRecord[]) =>
        list.map((r) =>
          r.joNo.trim().toUpperCase() === joNo.toUpperCase()
            ? { ...r, webAppApproval: '', webAppApprovalSynced: undefined }
            : r
        );

      if (region === 'NorthJO') {
        joSheetsCache.northJo = clearRecordInList(joSheetsCache.northJo);
      } else {
        joSheetsCache.southJo = clearRecordInList(joSheetsCache.southJo);
      }

      let northJo = applyPersistedJoApprovals(
        activeSpreadsheetId,
        'NorthJO',
        joSheetsCache.northJo
      );
      let southJo = applyPersistedJoApprovals(
        activeSpreadsheetId,
        'SouthJO',
        joSheetsCache.southJo
      );
      let nextSourceConfig: JoSourceConfigStatus = {
        ...joSheetsCache.sourceConfig,
        ...buildJoSourceWriteMeta(activeSpreadsheetId),
      };

      if (clearRes.synced && (token || serviceAccountHealth.sheetAccessOk)) {
        try {
          const refreshed = await ensureJoSheetsCache(token, true);
          northJo = refreshed.northJo;
          southJo = refreshed.southJo;
          nextSourceConfig = refreshed.sourceConfig;
        } catch {
          // Keep cleared cache if immediate re-read times out
        }
      } else {
        saveJoSheetsSnapshot(activeSpreadsheetId, northJo, southJo, Date.now());
      }

      const allRecords = [...northJo, ...southJo];
      const summary = computeJoSheetsSummary(northJo, southJo);
      const updatedRecord =
        (region === 'NorthJO' ? northJo : southJo).find(
          (r) => r.joNo.trim().toUpperCase() === joNo.toUpperCase()
        ) || null;

      res.json({
        success: true,
        clearedJoNo: joNo,
        targetColumn: targetColLetter,
        syncedToGoogleSheet: true,
        updatedRecord,
        sheets: {
          success: true,
          spreadsheetId: activeSpreadsheetId,
          northJo,
          southJo,
          records: allRecords,
          summary,
          sourceConfig: nextSourceConfig,
          lastSynced: new Date(joSheetsCache.lastFetched || Date.now()).toISOString(),
        },
      });
    } catch (err: any) {
      console.error('Unapprove JO sheet error:', err);
      res.status(500).json({
        success: false,
        error: err.message || 'Failed to remove Job Order approval',
      });
    }
  });

  // API Route: JO Project Metadata & Auto-Sequence Generator (Synced with NorthJO & SouthJO)
  app.get('/api/jo/meta', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const [records, joSheets] = await Promise.all([
        ensureCache(token),
        ensureJoSheetsCache(token).catch(() => ({ northJo: [], southJo: [], lastFetched: 0 })),
      ]);
      const savedJos = loadJobOrders();
      const currentYear = new Date().getFullYear();

      // Regional global max sequences directly from NorthJO & SouthJO sheets + local saved JOs
      let northMaxSeq = 0;
      let southMaxSeq = 0;
      const contractorsSet = new Set<string>();
      const syncedSiteCounts = new Map<string, Set<string>>();

      for (const item of joSheets.northJo) {
        const seq = extractJoSequence(item.joNo);
        if (seq > northMaxSeq) northMaxSeq = seq;
        if (item.contractor) contractorsSet.add(item.contractor);
        const siteKey = item.site.trim().toUpperCase();
        if (siteKey && item.joNo) {
          if (!syncedSiteCounts.has(siteKey)) syncedSiteCounts.set(siteKey, new Set());
          syncedSiteCounts.get(siteKey)!.add(item.joNo);
        }
      }
      for (const item of joSheets.southJo) {
        const seq = extractJoSequence(item.joNo);
        if (seq > southMaxSeq) southMaxSeq = seq;
        if (item.contractor) contractorsSet.add(item.contractor);
        const siteKey = item.site.trim().toUpperCase();
        if (siteKey && item.joNo) {
          if (!syncedSiteCounts.has(siteKey)) syncedSiteCounts.set(siteKey, new Set());
          syncedSiteCounts.get(siteKey)!.add(item.joNo);
        }
      }

      for (const jo of savedJos) {
        const seq = extractJoSequence(jo.joNumber);
        const isSouth =
          jo.region === 'SouthJO' || (jo.areaSpe || '').toUpperCase().includes('SOUTH');
        if (isSouth) {
          if (seq > southMaxSeq) southMaxSeq = seq;
        } else {
          if (seq > northMaxSeq) northMaxSeq = seq;
        }
        if (jo.contractor) contractorsSet.add(jo.contractor);
      }

      const projectMap = new Map<
        string,
        {
          project: string;
          projectCode: string;
          developer: string;
          areaSpe: string;
          inchargeCounts: Record<string, number>;
          totalUnits: number;
          energizedCount: number;
          readyForAwardCount: number;
          unassignedJoCount: number;
          existingJos: Set<string>;
          maxSeq: number;
        }
      >();

      for (const r of records) {
        const proj = (r.project || '').trim();
        if (!proj) continue;

        let entry = projectMap.get(proj);
        if (!entry) {
          entry = {
            project: proj,
            projectCode: (r.projectCode || '').trim(),
            developer: (r.developer || '').trim(),
            areaSpe: (r.areaSpe || '').trim(),
            inchargeCounts: {},
            totalUnits: 0,
            energizedCount: 0,
            readyForAwardCount: 0,
            unassignedJoCount: 0,
            existingJos: new Set<string>(),
            maxSeq: 0,
          };
          projectMap.set(proj, entry);
        }

        if (!entry.projectCode && r.projectCode) entry.projectCode = r.projectCode.trim();
        if (!entry.developer && r.developer) entry.developer = r.developer.trim();
        if (!entry.areaSpe && r.areaSpe) entry.areaSpe = r.areaSpe.trim();

        const inc = (r.incharge || '').trim();
        if (inc && inc !== '-') {
          entry.inchargeCounts[inc] = (entry.inchargeCounts[inc] || 0) + 1;
        }

        entry.totalUnits++;
        if ((r.unitsStatus || '').toUpperCase().includes('ENERGIZED')) {
          entry.energizedCount++;
        }

        const joVal = (r.jo || '').trim();
        const hasValidJo =
          joVal !== '' &&
          joVal !== '-' &&
          joVal.toUpperCase() !== 'FOR PROCESS' &&
          joVal.toUpperCase() !== '#N/A';

        if (hasValidJo) {
          entry.existingJos.add(joVal);
          const seq = extractJoSequence(joVal);
          if (seq > entry.maxSeq) entry.maxSeq = seq;
        } else {
          entry.unassignedJoCount++;
        }

        if ((r.pwgUpdates || '').trim().toUpperCase().includes('READY FOR AWARD')) {
          entry.readyForAwardCount++;
        }
      }

      // Include sequences from saved JOs in data/job_orders.json so numbers never collide
      for (const jo of savedJos) {
        const entry = projectMap.get(jo.project);
        if (entry) {
          entry.existingJos.add(jo.joNumber);
          const seq = extractJoSequence(jo.joNumber);
          if (seq > entry.maxSeq) entry.maxSeq = seq;
        }
      }

      const projects = Array.from(projectMap.values())
        .sort((a, b) => a.project.localeCompare(b.project))
        .map((entry) => {
          const defaultIncharge =
            Object.entries(entry.inchargeCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
          const code = entry.projectCode || entry.project.slice(0, 4).toUpperCase().replace(/\s+/g, '');
          const region: JoSheetRegion = entry.areaSpe.toUpperCase().includes('SOUTH')
            ? 'SouthJO'
            : 'NorthJO';

          // Merge existing JO count from NorthJO/SouthJO tab for this site code
          const syncedForSite = syncedSiteCounts.get(code.toUpperCase());
          if (syncedForSite) {
            syncedForSite.forEach((joNo) => entry.existingJos.add(joNo));
          }

          const regionalMax = region === 'SouthJO' ? southMaxSeq : northMaxSeq;
          const nextSeq = Math.max(regionalMax, entry.maxSeq) + 1;
          const suggestedJoNumber = `${code}-JO-${currentYear}-${String(nextSeq).padStart(4, '0')}`;

          return {
            project: entry.project,
            projectCode: code,
            developer: entry.developer,
            areaSpe: entry.areaSpe,
            region,
            defaultIncharge,
            totalUnits: entry.totalUnits,
            energizedCount: entry.energizedCount,
            readyForAwardCount: entry.readyForAwardCount,
            unassignedJoCount: entry.unassignedJoCount,
            existingJoCount: entry.existingJos.size,
            nextSequenceNumber: nextSeq,
            suggestedJoNumber,
          };
        });

      const incharges = (cache.summary?.distinctValues?.incharge || []).filter(
        (v: string) => v && v !== '-' && v !== 'Unassigned'
      );

      res.json({
        success: true,
        projects,
        incharges,
        contractors: Array.from(contractorsSet).sort(),
        northMaxSeq,
        southMaxSeq,
        year: currentYear,
      });
    } catch (err: any) {
      console.error('JO metadata error:', err);
      res.status(500).json({ success: false, error: err.message || 'Failed to compute JO metadata' });
    }
  });

  // API Route: Eligible Units for a Project (for picking Block & Lot during JO Creation)
  app.get('/api/jo/eligible-units', async (req: Request, res: Response) => {
    try {
      const token = getAuthToken(req);
      const records = await ensureCache(token);
      const project = ((req.query.project as string) || '').trim();
      const mode = ((req.query.mode as string) || 'ready').trim().toLowerCase();
      const search = ((req.query.search as string) || '').trim().toLowerCase();

      if (!project) {
        return res.json({ success: true, records: [], total: 0 });
      }

      let matched = records.filter(
        (r) => (r.project || '').trim().toLowerCase() === project.toLowerCase()
      );

      if (mode === 'ready') {
        matched = matched.filter((r) => {
          const joVal = (r.jo || '').trim();
          const noJo = !joVal || joVal === '-' || joVal.toUpperCase() === 'FOR PROCESS';
          const isReady = (r.pwgUpdates || '').toUpperCase().includes('READY FOR AWARD');
          const notEnergized = !(r.unitsStatus || '').toUpperCase().includes('ENERGIZED');
          return isReady || (noJo && notEnergized);
        });
      }

      if (search) {
        matched = matched.filter(
          (r) =>
            (r.block || '').toLowerCase().includes(search) ||
            (r.lot || '').toLowerCase().includes(search) ||
            `blk ${r.block} lot ${r.lot}`.toLowerCase().includes(search) ||
            `b${r.block} l${r.lot}`.toLowerCase().includes(search) ||
            (r.pwgUpdates || '').toLowerCase().includes(search) ||
            (r.unitsStatus || '').toLowerCase().includes(search)
        );
      }

      // Sort Ready for Award first, then by Block & Lot numerically
      matched.sort((a, b) => {
        const aReady = (a.pwgUpdates || '').toUpperCase().includes('READY FOR AWARD') ? 0 : 1;
        const bReady = (b.pwgUpdates || '').toUpperCase().includes('READY FOR AWARD') ? 0 : 1;
        if (aReady !== bReady) return aReady - bReady;
        const blkDiff = (parseInt(a.block, 10) || 0) - (parseInt(b.block, 10) || 0);
        if (blkDiff !== 0) return blkDiff;
        return (parseInt(a.lot, 10) || 0) - (parseInt(b.lot, 10) || 0);
      });

      res.json({
        success: true,
        total: matched.length,
        records: matched.slice(0, 150),
      });
    } catch (err: any) {
      console.error('JO eligible units error:', err);
      res.status(500).json({ success: false, error: err.message || 'Failed to load eligible units' });
    }
  });

  // API Route: List all created Job Orders
  app.get('/api/jo', (_req: Request, res: Response) => {
    try {
      const jobOrders = loadJobOrders().sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
      res.json({ success: true, jobOrders });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message || 'Failed to fetch Job Orders' });
    }
  });

  // API Route: Create a new Job Order
  app.post('/api/jo', (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const joNumber = String(body.joNumber || '').trim();
      const project = String(body.project || '').trim();
      const contractor = String(body.contractor || '').trim();
      const scopeOfWork = String(body.scopeOfWork || '').trim();

      if (!joNumber) {
        return res.status(400).json({ success: false, error: 'JO Number is required.' });
      }
      if (!project) {
        return res.status(400).json({ success: false, error: 'Project is required.' });
      }
      if (!contractor) {
        return res.status(400).json({ success: false, error: 'Contractor / Subcontractor is required.' });
      }
      if (!scopeOfWork) {
        return res.status(400).json({ success: false, error: 'Scope of Work is required.' });
      }

      const rawUnits: StoredJobOrderUnit[] = Array.isArray(body.units)
        ? body.units
            .map((u: any, idx: number) => ({
              id: String(u.id || `u-${Date.now()}-${idx}`),
              sheetRecordId: u.sheetRecordId ? Number(u.sheetRecordId) : undefined,
              block: String(u.block || '').trim(),
              lot: String(u.lot || '').trim(),
              unitsStatus: String(u.unitsStatus || '').trim(),
              pwgUpdates: String(u.pwgUpdates || '').trim(),
              unitCost: Math.max(0, Number(u.unitCost) || 0),
              notes: String(u.notes || '').trim(),
            }))
            .filter((u: StoredJobOrderUnit) => u.block !== '' || u.lot !== '')
        : [];

      if (rawUnits.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'At least one unit (Block & Lot) must be added to the Job Order.',
        });
      }

      const existing = loadJobOrders();
      if (existing.some((item) => item.joNumber.toLowerCase() === joNumber.toLowerCase())) {
        return res.status(409).json({
          success: false,
          error: `Job Order number "${joNumber}" already exists in the registry.`,
        });
      }

      const now = new Date().toISOString();
      const totalAmount = rawUnits.reduce((sum, u) => sum + (Number(u.unitCost) || 0), 0);
      const allowedStatuses = ['Draft', 'For Approval', 'Awarded', 'Completed', 'Cancelled'];
      const status = allowedStatuses.includes(body.status) ? body.status : 'Draft';

      const newJo: StoredJobOrder = {
        id: `jo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        joNumber,
        joDate: String(body.joDate || now.split('T')[0]).trim(),
        targetCompletionDate: String(body.targetCompletionDate || '').trim(),
        project,
        projectCode: String(body.projectCode || '').trim(),
        developer: String(body.developer || '').trim(),
        areaSpe: String(body.areaSpe || '').trim(),
        region:
          body.region === 'SouthJO' || String(body.areaSpe || '').toUpperCase().includes('SOUTH')
            ? 'SouthJO'
            : 'NorthJO',
        budgetRef: String(body.budgetRef || '').trim(),
        contractRef: String(body.contractRef || '').trim(),
        incharge: String(body.incharge || '').trim(),
        contractor,
        scopeOfWork,
        priority: body.priority === 'Priority Move-In' ? 'Priority Move-In' : 'Standard',
        status,
        preparedBy: String(body.preparedBy || 'Joshua Sombrero').trim(),
        checkedBy: String(body.checkedBy || '').trim(),
        approvedBy: String(body.approvedBy || '').trim(),
        remarks: String(body.remarks || '').trim(),
        units: rawUnits,
        totalUnits: rawUnits.length,
        totalAmount,
        createdAt: now,
        updatedAt: now,
      };

      existing.unshift(newJo);
      saveJobOrders(existing);

      res.status(201).json({ success: true, jobOrder: newJo });
    } catch (err: any) {
      console.error('Create JO error:', err);
      res.status(500).json({ success: false, error: err.message || 'Failed to create Job Order' });
    }
  });

  // API Route: Update an existing Job Order
  app.patch('/api/jo/:id', (req: Request, res: Response) => {
    try {
      const id = String(req.params.id || '').trim();
      const body = req.body || {};
      const existing = loadJobOrders();
      const idx = existing.findIndex((item) => item.id === id);

      if (idx === -1) {
        return res.status(404).json({ success: false, error: 'Job Order not found.' });
      }

      const current = existing[idx];
      const nextJoNumber =
        body.joNumber !== undefined ? String(body.joNumber).trim() : current.joNumber;

      if (
        nextJoNumber.toLowerCase() !== current.joNumber.toLowerCase() &&
        existing.some((item) => item.id !== id && item.joNumber.toLowerCase() === nextJoNumber.toLowerCase())
      ) {
        return res.status(409).json({
          success: false,
          error: `Job Order number "${nextJoNumber}" already exists.`,
        });
      }

      const nextUnits: StoredJobOrderUnit[] = Array.isArray(body.units)
        ? body.units
            .map((u: any, uIdx: number) => ({
              id: String(u.id || `u-${Date.now()}-${uIdx}`),
              sheetRecordId: u.sheetRecordId ? Number(u.sheetRecordId) : undefined,
              block: String(u.block || '').trim(),
              lot: String(u.lot || '').trim(),
              unitsStatus: String(u.unitsStatus || '').trim(),
              pwgUpdates: String(u.pwgUpdates || '').trim(),
              unitCost: Math.max(0, Number(u.unitCost) || 0),
              notes: String(u.notes || '').trim(),
            }))
            .filter((u: StoredJobOrderUnit) => u.block !== '' || u.lot !== '')
        : current.units;

      const allowedStatuses = ['Draft', 'For Approval', 'Awarded', 'Completed', 'Cancelled'];
      const nextStatus =
        body.status && allowedStatuses.includes(body.status) ? body.status : current.status;

      const updated: StoredJobOrder = {
        ...current,
        joNumber: nextJoNumber || current.joNumber,
        joDate: body.joDate !== undefined ? String(body.joDate).trim() : current.joDate,
        targetCompletionDate:
          body.targetCompletionDate !== undefined
            ? String(body.targetCompletionDate).trim()
            : current.targetCompletionDate,
        project: body.project !== undefined ? String(body.project).trim() : current.project,
        projectCode:
          body.projectCode !== undefined ? String(body.projectCode).trim() : current.projectCode,
        developer: body.developer !== undefined ? String(body.developer).trim() : current.developer,
        areaSpe: body.areaSpe !== undefined ? String(body.areaSpe).trim() : current.areaSpe,
        region:
          body.region === 'NorthJO' || body.region === 'SouthJO'
            ? body.region
            : current.region,
        budgetRef:
          body.budgetRef !== undefined ? String(body.budgetRef).trim() : current.budgetRef,
        contractRef:
          body.contractRef !== undefined ? String(body.contractRef).trim() : current.contractRef,
        incharge: body.incharge !== undefined ? String(body.incharge).trim() : current.incharge,
        contractor:
          body.contractor !== undefined ? String(body.contractor).trim() : current.contractor,
        scopeOfWork:
          body.scopeOfWork !== undefined ? String(body.scopeOfWork).trim() : current.scopeOfWork,
        priority:
          body.priority === 'Priority Move-In'
            ? 'Priority Move-In'
            : body.priority === 'Standard'
            ? 'Standard'
            : current.priority,
        status: nextStatus,
        preparedBy:
          body.preparedBy !== undefined ? String(body.preparedBy).trim() : current.preparedBy,
        checkedBy:
          body.checkedBy !== undefined ? String(body.checkedBy).trim() : current.checkedBy,
        approvedBy:
          body.approvedBy !== undefined ? String(body.approvedBy).trim() : current.approvedBy,
        remarks: body.remarks !== undefined ? String(body.remarks).trim() : current.remarks,
        units: nextUnits,
        totalUnits: nextUnits.length,
        totalAmount: nextUnits.reduce((sum, u) => sum + (Number(u.unitCost) || 0), 0),
        updatedAt: new Date().toISOString(),
      };

      existing[idx] = updated;
      saveJobOrders(existing);

      res.json({ success: true, jobOrder: updated });
    } catch (err: any) {
      console.error('Update JO error:', err);
      res.status(500).json({ success: false, error: err.message || 'Failed to update Job Order' });
    }
  });

  // API Route: Delete a Job Order
  app.delete('/api/jo/:id', (req: Request, res: Response) => {
    try {
      const id = String(req.params.id || '').trim();
      const existing = loadJobOrders();
      const next = existing.filter((item) => item.id !== id);
      if (next.length === existing.length) {
        return res.status(404).json({ success: false, error: 'Job Order not found.' });
      }
      saveJobOrders(next);
      res.json({ success: true });
    } catch (err: any) {
      console.error('Delete JO error:', err);
      res.status(500).json({ success: false, error: err.message || 'Failed to delete Job Order' });
    }
  });

export default app;

// Standalone server lifecycle (used for local development and non-serverless Node hosting)
export async function startStandaloneServer() {
  const { port, host } = getServerConfig();

  // Ensure unmatched /api/* routes ALWAYS return JSON (never fall through to index.html)
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ success: false, error: 'API endpoint not found.' });
  });

  // Mount Vite or Static Files
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (req: Request, res: Response) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  // Re-fetch every 1 minute in the background to stay in sync
  setInterval(async () => {
    try {
      await ensureCache(undefined, true);
      await ensureJoSheetsCache(undefined, true);
      console.log(
        `[Auto-sync] Re-synced ${cache.records.length} DATA records, ${joSheetsCache.northJo.length} NorthJO, ${joSheetsCache.southJo.length} SouthJO`
      );
    } catch (err: any) {
      console.error('[Auto-sync] Background re-fetch failed (retaining existing data):', err.message);
    }
  }, 60 * 1000);

  app.listen(port, host, () => {
    console.log(`Server listening on http://${host}:${port}`);
  });
}

// Only start standalone server when run directly (not in Vercel serverless environment)
if (!process.env.VERCEL) {
  startStandaloneServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
