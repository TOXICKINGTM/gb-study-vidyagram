import express from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

app.use(express.json({ limit: '5mb' }));

// Enable CORS for all media/API requests
app.use((_req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Range, X-Session-Id');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, OPTIONS');
  next();
});

const cache = new Map<string, { time: number; data: unknown }>();
const classMetaCache = new Map<string, { title: string; ytUrl: string; pdfUrl: string }>();
const expiredCourseMap = new Map<string, number>();
const resolvedCourseAliases = new Map<string, string[]>();
const CACHE_TTL = 1000 * 60 * 30; // 30 mins
const VIDEO_CACHE_TTL = 1000 * 60 * 10; // 10 mins for signed stream URLs
const EXPIRED_COURSE_TTL = 1000 * 60 * 15; // 15 mins before retrying a 401 course token

const UPSTREAM_BASE = 'https://vidyagram.studybeepro.site';
const DEFAULT_USER_ID = '6ad040f0194fc7878e76a090';

const UPSTREAM_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Referer': `${UPSTREAM_BASE}/`,
  'Accept': 'application/json, text/plain, */*'
};

const COURSE_FALLBACK_PRIORITIES: Record<string, string[]> = {
  // Railway Station Master 2026-27 Target Batch -> Railway Group D, Vande Bharat, Maths VOD, Prahar 4.0, Mains Capsule
  '6ae53b691715d599260b860b': [
    '6ae53b691715d599260b8607',
    '6ad5fa6d308a95d039c36eb0',
    '6afad7395a29af4b0e6b5368',
    '6ad5fa04308a95d039c33fb8',
    '6ad5fa4c308a95d039c360fe',
    '6ad5f983308a95d039c2f175',
    '6ad5faa0308a95d039c38b1f',
    '6ad5faa0308a95d039c38bf5',
    '6af60685ffad9f2e8208e587'
  ],
  // Prahar 2.0 Combo Batch
  '6af226e8575079017e4f82b5': [
    '6af226f677293308179d84d1',
    '6ad5faa0308a95d039c38b1f',
    '6ad5fa05308a95d039c346d7',
    '6ad5fa87308a95d039c3810f',
    '6ad5fa88308a95d039c381d9',
    '6ad5f9ea308a95d039c33b8c'
  ],
  // Champions 3.0 Maths Special
  '6ad5fa17308a95d039c34fcd': [
    '6ad5fa87308a95d039c3810f',
    '6ad5faa0308a95d039c38bf5',
    '6ad5f9ce308a95d039c32feb',
    '6ad5f983308a95d039c2f175',
    '6ad5fa4c308a95d039c360fe',
    '6ad5faa0308a95d039c38b1f'
  ],
  // English Special 2.0
  '6ad5fa18308a95d039c350bc': [
    '6ad5fa88308a95d039c381d9',
    '6ad5faa1308a95d039c38c28',
    '6af18cb713080deefdb7153a',
    '6ad5f9d1308a95d039c3313f',
    '6ad5faa0308a95d039c38b1f'
  ],
  // Science Special 2.0
  '6ad5fc155d6ddda93f0f52ec': [
    '6ad5f9ea308a95d039c33b8c',
    '6ad5fa7c308a95d039c379ba',
    '6ad5fa90308a95d039c383fc',
    '6ad5faa0308a95d039c38b1f'
  ],
  // UPSSSC PET 2026
  '6ad5fa85308a95d039c37e3c': [
    '6ae1a20e6ad5394897821878',
    '6ad5fa61308a95d039c36703',
    '6ad5faa0308a95d039c38b1f'
  ],
  // Lucent Bihar Exams
  '6af171815b0976f84de7a553': [
    '6ad5faa3308a95d039c38ccc',
    '6ad5faa0308a95d039c38b1f',
    '6ae53b691715d599260b8607'
  ]
};

function isCourseMarkedExpired(courseId: string): boolean {
  const ts = expiredCourseMap.get(courseId);
  if (!ts) return false;
  if (Date.now() - ts > EXPIRED_COURSE_TTL) {
    expiredCourseMap.delete(courseId);
    return false;
  }
  return true;
}

function recordWorkingAlias(primaryCourseId: string, workingCourseId: string) {
  if (!primaryCourseId || !workingCourseId || primaryCourseId === workingCourseId) return;
  const current = resolvedCourseAliases.get(primaryCourseId) || [];
  const next = [workingCourseId, ...current.filter((id) => id !== workingCourseId)].slice(0, 12);
  resolvedCourseAliases.set(primaryCourseId, next);
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 8000): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function wrapImgProxy(url?: string): string {
  const u = String(url || '').trim();
  if (!u || !/^https?:\/\//i.test(u)) return '';
  return `/api/img_proxy?url=${encodeURIComponent(u)}`;
}

function unwrapImgProxy(url?: string): string {
  const u = String(url || '').trim();
  if (!u) return '';
  if (u.startsWith('/api/img_proxy')) {
    try {
      const parsed = new URL(u, 'http://localhost');
      const target = parsed.searchParams.get('url');
      if (target) return target.trim();
    } catch {}
  }
  return u;
}

function formatThumbForClient(url?: string): string {
  const u = String(url || '').trim();
  if (!u) return '';
  if (u.startsWith('/api/img_proxy') || u.startsWith('/assets/') || u.startsWith('data:image/')) {
    return u;
  }
  return wrapImgProxy(u);
}

function extractYoutubeId(raw?: string): string {
  const u = String(raw || '').trim();
  if (!u) return '';
  if (/^[a-zA-Z0-9_-]{11}$/.test(u)) return u;
  const shortMatch = u.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/);
  if (shortMatch) return shortMatch[1];
  const vMatch = u.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
  if (vMatch) return vMatch[1];
  const pathMatch = u.match(/\/(?:embed|live|shorts)\/([a-zA-Z0-9_-]{11})/);
  if (pathMatch) return pathMatch[1];
  return '';
}

interface UpstreamBatchJsonCourse {
  oldId?: string | number;
  newId?: string | null;
  title?: string;
  thumbnail?: string;
}

interface UpstreamBatchItem {
  id?: string | number;
  _id?: string | number;
  courseId?: string | number;
  course_id?: string | number;
  name?: string;
  title?: string;
  thumbnail?: string;
  image?: string;
  banner?: string;
}

interface NormalizedBatch {
  id: string;
  oldId?: string;
  title: string;
  thumbnail: string;
  category?: string;
  tag?: string;
}

async function getUpstreamBatchesJson(): Promise<{
  map: Map<string, string>;
  courses: UpstreamBatchJsonCourse[];
}> {
  const cacheKey = 'upstream_batches_json';
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.time < CACHE_TTL) {
    return cached.data as { map: Map<string, string>; courses: UpstreamBatchJsonCourse[] };
  }

  const map = new Map<string, string>();
  let courses: UpstreamBatchJsonCourse[] = [];
  try {
    const res = await fetch(`${UPSTREAM_BASE}/batches.json`, { headers: UPSTREAM_HEADERS });
    if (res.ok) {
      const json = (await res.json()) as { courses?: UpstreamBatchJsonCourse[] };
      courses = Array.isArray(json.courses) ? json.courses : [];
      for (const c of courses) {
        if (c.oldId && c.newId) {
          map.set(String(c.oldId).trim(), String(c.newId).trim());
        }
      }
    }
  } catch (err) {
    console.warn('Could not load old->new batch map:', (err as Error).message);
  }

  const result = { map, courses };
  cache.set(cacheKey, { time: Date.now(), data: result });
  return result;
}

async function getOldToNewCourseMap(): Promise<Map<string, string>> {
  const { map } = await getUpstreamBatchesJson();
  const merged = new Map<string, string>(map);
  const { newList } = readPublicBatchesFile();
  for (const item of newList) {
    if (item.oldId && item.id) {
      merged.set(String(item.oldId).trim(), String(item.id).trim());
    }
  }
  return merged;
}

async function resolveCourseId(rawId: string): Promise<string> {
  const trimmed = String(rawId || '').trim();
  if (/^[a-f0-9]{24}$/i.test(trimmed)) {
    return trimmed;
  }
  const map = await getOldToNewCourseMap();
  return map.get(trimmed) || trimmed;
}

const DATA_DIR = path.join(__dirname, '.data');
const USER_STORE_FILE = path.join(DATA_DIR, 'user_store.json');
const CATALOG_CACHE_FILE = path.join(DATA_DIR, 'catalog_cache.json');
const PUBLIC_BATCHES_FILE = path.join(__dirname, 'public', 'batches.json');
const DIST_BATCHES_FILE = path.join(__dirname, 'dist', 'batches.json');
const SEED_BATCHES_FILE = path.join(__dirname, 'src', 'data', 'batches.json');
const EDITED_BATCHES_FILE = path.join(DATA_DIR, 'edited_batches.json');
let cachedSeedNumericIds: Set<string> | null = null;
let lastPublicBatchesMtime = 0;

function loadEditedBatchIds(): Set<string> {
  try {
    if (fs.existsSync(EDITED_BATCHES_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(EDITED_BATCHES_FILE, 'utf8'));
      if (Array.isArray(parsed)) {
        return new Set(parsed.map((x) => String(x).trim()).filter(Boolean));
      }
    }
  } catch {}
  return new Set<string>();
}

const locallyEditedBatchIds = loadEditedBatchIds();

function saveEditedBatchIds() {
  try {
    ensureDataDir();
    fs.writeFileSync(EDITED_BATCHES_FILE, JSON.stringify(Array.from(locallyEditedBatchIds), null, 2), 'utf8');
  } catch {}
}

interface UserAccountRecord {
  accountKey: string;
  userId: string;
  mobile: string;
  email?: string;
  firstName: string;
  token: string;
  enrolledIds: string[];
  syncedBatches: NormalizedBatch[];
  updatedAt: string;
}

interface SessionRecord {
  sessionId: string;
  accountKey: string;
  userId: string;
  mobile: string;
  email?: string;
  firstName: string;
  token: string;
  createdAt: string;
}

interface PersistedUserStore {
  accounts: Record<string, UserAccountRecord>;
  sessions: Record<string, SessionRecord>;
}

function ensureDataDir() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  } catch (err) {
    console.warn('Could not create .data dir:', (err as Error).message);
  }
}

function loadUserStore(): PersistedUserStore {
  try {
    if (fs.existsSync(USER_STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(USER_STORE_FILE, 'utf8')) as Partial<PersistedUserStore>;
      return {
        accounts: parsed.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {},
        sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {}
      };
    }
  } catch (err) {
    console.warn('Could not read user store:', (err as Error).message);
  }
  return { accounts: {}, sessions: {} };
}

const userStore: PersistedUserStore = loadUserStore();

function saveUserStore() {
  try {
    ensureDataDir();
    fs.writeFileSync(USER_STORE_FILE, JSON.stringify(userStore, null, 2), 'utf8');
  } catch (err) {
    console.warn('Could not persist user store:', (err as Error).message);
  }
}

function saveCatalogCache(list: NormalizedBatch[]) {
  try {
    ensureDataDir();
    fs.writeFileSync(
      CATALOG_CACHE_FILE,
      JSON.stringify({ new: list, old: [], total: list.length, updatedAt: new Date().toISOString() }),
      'utf8'
    );
  } catch (err) {
    console.warn('Could not persist catalog cache:', (err as Error).message);
  }
}

function normalizeBatchTitle(title?: string): string {
  return String(title || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

function getLegacySeedNumericIds(): Set<string> {
  if (cachedSeedNumericIds) return cachedSeedNumericIds;
  const set = new Set<string>();
  try {
    if (fs.existsSync(SEED_BATCHES_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SEED_BATCHES_FILE, 'utf8')) as {
        new?: Array<{ id?: string | number }>;
      };
      for (const item of parsed.new || []) {
        const idStr = String(item?.id ?? '').trim();
        if (/^\d+$/.test(idStr)) {
          set.add(idStr);
        }
      }
    }
  } catch {}
  cachedSeedNumericIds = set;
  return set;
}

function toStoredBatchRecord(batch: NormalizedBatch): Record<string, unknown> {
  const storedId: string | number = /^\d+$/.test(batch.id) && batch.id.length <= 12 && !batch.oldId
    ? Number(batch.id)
    : batch.id;
  const record: Record<string, unknown> = {
    id: storedId,
    title: batch.title,
    thumbnail: unwrapImgProxy(batch.thumbnail)
  };
  if (batch.oldId) record.oldId = batch.oldId;
  if (batch.category) record.category = batch.category;
  if (batch.tag) record.tag = batch.tag;
  return record;
}

function formatBatchForClient(batch: NormalizedBatch): NormalizedBatch {
  return {
    id: String(batch.id),
    ...(batch.oldId ? { oldId: batch.oldId } : {}),
    title: batch.title,
    thumbnail: formatThumbForClient(batch.thumbnail),
    ...(batch.category ? { category: batch.category } : {}),
    ...(batch.tag ? { tag: batch.tag } : {})
  };
}

function getPublicBatchesMtime(): number {
  try {
    if (fs.existsSync(PUBLIC_BATCHES_FILE)) {
      return fs.statSync(PUBLIC_BATCHES_FILE).mtimeMs;
    }
  } catch {}
  return 0;
}

function readPublicBatchesFile(): {
  newList: NormalizedBatch[];
  oldList: NormalizedBatch[];
} {
  const candidates = [PUBLIC_BATCHES_FILE, DIST_BATCHES_FILE, SEED_BATCHES_FILE];
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
        new?: Array<Record<string, unknown>>;
        old?: Array<Record<string, unknown>>;
      };
      const normalizeList = (arr?: Array<Record<string, unknown>>): NormalizedBatch[] => {
        if (!Array.isArray(arr)) return [];
        const out: NormalizedBatch[] = [];
        for (const item of arr) {
          if (!item || typeof item !== 'object') continue;
          const id = String(item.id ?? '').trim();
          const title = String(item.title ?? '').trim();
          if (!id || !title) continue;
          const oldId = item.oldId ? String(item.oldId).trim() : undefined;
          const thumbnail = String(item.thumbnail ?? '').trim();
          const category = item.category ? String(item.category).trim() : undefined;
          const tag = item.tag ? String(item.tag).trim() : undefined;
          out.push({ id, oldId, title, thumbnail, category, tag });
        }
        return out;
      };
      if (filePath === PUBLIC_BATCHES_FILE) {
        lastPublicBatchesMtime = getPublicBatchesMtime();
      }
      return {
        newList: normalizeList(parsed.new),
        oldList: normalizeList(parsed.old)
      };
    } catch (err) {
      console.warn(`Could not read ${filePath}:`, (err as Error).message);
    }
  }
  return { newList: [], oldList: [] };
}

function writePublicBatchesFile(list: NormalizedBatch[], oldList: NormalizedBatch[] = []) {
  try {
    const publicDir = path.dirname(PUBLIC_BATCHES_FILE);
    if (!fs.existsSync(publicDir)) {
      fs.mkdirSync(publicDir, { recursive: true });
    }
    const payload: Record<string, unknown> = {
      new: list.map(toStoredBatchRecord)
    };
    if (oldList.length > 0) {
      payload.old = oldList.map(toStoredBatchRecord);
    }
    const serialized = `${JSON.stringify(payload, null, 4)}\n`;
    const tmpFile = `${PUBLIC_BATCHES_FILE}.tmp`;
    fs.writeFileSync(tmpFile, serialized, 'utf8');
    fs.renameSync(tmpFile, PUBLIC_BATCHES_FILE);
    lastPublicBatchesMtime = getPublicBatchesMtime();

    if (fs.existsSync(path.dirname(DIST_BATCHES_FILE))) {
      try {
        fs.writeFileSync(DIST_BATCHES_FILE, serialized, 'utf8');
      } catch {}
    }

    const clientList = list.map(formatBatchForClient);
    saveCatalogCache(clientList);
    cache.set('live_batches_public', {
      time: Date.now(),
      data: { new: clientList, old: [], total: clientList.length }
    });
  } catch (err) {
    console.warn('Could not persist public/batches.json:', (err as Error).message);
  }
}

function upsertBatchesInPublicFile(
  incoming: NormalizedBatch[],
  options: { markCustomEdit?: boolean; prependNew?: boolean; pruneObsoleteSeed?: boolean } = {}
): NormalizedBatch[] {
  const { markCustomEdit = false, prependNew = false, pruneObsoleteSeed = false } = options;
  const { newList: existingList, oldList } = readPublicBatchesFile();
  if (!Array.isArray(incoming) || incoming.length === 0) {
    return existingList.map(formatBatchForClient);
  }

  const working: NormalizedBatch[] = existingList.map((b) => ({
    ...b,
    thumbnail: unwrapImgProxy(b.thumbnail)
  }));
  const seedNumericIds = getLegacySeedNumericIds();
  let changed = false;

  const findIndexForIncoming = (item: NormalizedBatch): number => {
    const targetId = String(item.id).trim();
    const targetOldId = item.oldId ? String(item.oldId).trim() : '';

    const exactIdx = working.findIndex(
      (b) =>
        b.id === targetId ||
        (b.oldId && b.oldId === targetId) ||
        (targetOldId !== '' && (b.id === targetOldId || b.oldId === targetOldId))
    );
    if (exactIdx !== -1) return exactIdx;

    if (pruneObsoleteSeed && /^[a-f0-9]{24}$/i.test(targetId)) {
      const normIncomingTitle = normalizeBatchTitle(item.title);
      if (normIncomingTitle) {
        return working.findIndex(
          (b) =>
            seedNumericIds.has(b.id) &&
            /^\d+$/.test(b.id) &&
            normalizeBatchTitle(b.title) === normIncomingTitle
        );
      }
    }
    return -1;
  };

  for (const rawItem of incoming) {
    if (!rawItem || !rawItem.id || !rawItem.title) continue;
    const itemId = String(rawItem.id).trim();
    const itemTitle = String(rawItem.title).trim();
    const itemThumb = unwrapImgProxy(rawItem.thumbnail);
    const itemOldId = rawItem.oldId ? String(rawItem.oldId).trim() : undefined;
    const itemCategory = rawItem.category ? String(rawItem.category).trim() : undefined;
    const itemTag = rawItem.tag ? String(rawItem.tag).trim() : undefined;

    if (markCustomEdit) {
      locallyEditedBatchIds.add(itemId);
    }

    const idx = findIndexForIncoming({
      id: itemId,
      oldId: itemOldId,
      title: itemTitle,
      thumbnail: itemThumb
    });

    if (idx === -1) {
      const newEntry: NormalizedBatch = {
        id: itemId,
        ...(itemOldId ? { oldId: itemOldId } : {}),
        title: itemTitle,
        thumbnail: itemThumb,
        ...(itemCategory ? { category: itemCategory } : {}),
        ...(itemTag ? { tag: itemTag } : {})
      };
      if (prependNew) {
        working.unshift(newEntry);
      } else {
        working.push(newEntry);
      }
      changed = true;
    } else {
      const current = working[idx];
      const upgradedOldId =
        current.id !== itemId && /^\d+$/.test(current.id)
          ? current.id
          : itemOldId || current.oldId;
      const isLocallyLocked = !markCustomEdit && locallyEditedBatchIds.has(current.id);
      if (isLocallyLocked) continue;

      const isPlaceholderTitle = itemTitle.startsWith('Vidyagram Batch (') && !current.title.startsWith('Vidyagram Batch (');
      const nextTitle = isPlaceholderTitle ? current.title : itemTitle || current.title;
      const nextThumb = markCustomEdit ? itemThumb : itemThumb || current.thumbnail;
      const nextCategory = markCustomEdit ? itemCategory ?? current.category : itemCategory || current.category;
      const nextTag = markCustomEdit ? itemTag ?? current.tag : itemTag || current.tag;

      if (
        current.id !== itemId ||
        current.title !== nextTitle ||
        current.thumbnail !== nextThumb ||
        (upgradedOldId || undefined) !== (current.oldId || undefined) ||
        (nextCategory || undefined) !== (current.category || undefined) ||
        (nextTag || undefined) !== (current.tag || undefined)
      ) {
        working[idx] = {
          id: itemId,
          ...(upgradedOldId ? { oldId: upgradedOldId } : {}),
          title: nextTitle,
          thumbnail: nextThumb,
          ...(nextCategory ? { category: nextCategory } : {}),
          ...(nextTag ? { tag: nextTag } : {})
        };
        changed = true;
      }
    }
  }

  let finalList = working;
  if (pruneObsoleteSeed && incoming.length > 0) {
    const incomingIds = new Set(incoming.map((b) => String(b.id).trim()));
    const filtered = working.filter((b) => {
      if (incomingIds.has(b.id)) return true;
      if (locallyEditedBatchIds.has(b.id)) return true;
      if (seedNumericIds.has(b.id) && /^\d+$/.test(b.id)) {
        changed = true;
        return false;
      }
      return true;
    });
    finalList = filtered;
  }

  if (markCustomEdit) {
    saveEditedBatchIds();
  }

  if (changed) {
    writePublicBatchesFile(finalList, oldList);
  }

  return finalList.map(formatBatchForClient);
}

function getAccountKey(userId?: string, mobile?: string, email?: string): string {
  const uid = String(userId || '').trim();
  if (uid) return `uid:${uid.includes('@') ? uid.toLowerCase() : uid}`;
  const em = String(email || '').trim().toLowerCase();
  if (em) return `uid:${em}`;
  const mob = String(mobile || '').replace(/\D+/g, '').trim();
  return mob ? `mob:${mob}` : '';
}

function findAccountRecord(params: {
  accountKey?: string;
  userId?: string;
  mobile?: string;
  email?: string;
}): UserAccountRecord | null {
  const { accountKey, userId, mobile, email } = params;
  if (accountKey && userStore.accounts[accountKey]) {
    return userStore.accounts[accountKey];
  }
  const cleanUid = String(userId || '').trim().toLowerCase();
  const cleanEmail = String(email || (cleanUid.includes('@') ? cleanUid : '')).trim().toLowerCase();
  const cleanMob = String(mobile || '').replace(/\D+/g, '').trim();

  for (const acc of Object.values(userStore.accounts)) {
    if (cleanUid && String(acc.userId || '').trim().toLowerCase() === cleanUid) return acc;
    if (cleanEmail && String(acc.email || '').trim().toLowerCase() === cleanEmail) return acc;
    if (cleanMob && String(acc.mobile || '').replace(/\D+/g, '').trim() === cleanMob) return acc;
  }
  return null;
}

const COMBO_SUB_BATCH_MAP: Record<string, string[]> = {
  // ⚔️ प्रहार COMBO BATCH (By Team Vidyagram) 🏆
  '6ad5fa05308a95d039c346d7': [
    '6ad5f9ce308a95d039c32feb',
    '6ad5f9d1308a95d039c3313f',
    '6ad5f9d7308a95d039c33405',
    '6ad5fa0d308a95d039c347e3',
    '6ad5f9ea308a95d039c33b8c',
    '6ad5f9e8308a95d039c33a7b',
    '6ad5f9d4308a95d039c332e4'
  ],
  // ⚔️ प्रहार 2.0 COMBO BATCH (By Team Vidyagram) 🏆
  '6af226e8575079017e4f82b5': [
    '6ad5fa17308a95d039c34fcd',
    '6ad5fa18308a95d039c350bc',
    '6ad5fa1a308a95d039c3521f',
    '6ad5fa25308a95d039c35407',
    '6ad5fc155d6ddda93f0f52ec'
  ],
  // ⚔️ प्रहार 3.0 Combo Batch (By Team Vidyagram) 🏆
  '6af226f677293308179d84d1': [
    '6ad5fa87308a95d039c3810f',
    '6ad5fa88308a95d039c3816f',
    '6ad5fa88308a95d039c381d9',
    '6ad5fa90308a95d039c383fc',
    '6ad5fa8b308a95d039c382f3',
    '6ad5fa8c308a95d039c38349'
  ],
  // 3 in 1 Mastery Course By Aditya Sir
  '6af18ccb26cfab8d7c4459ca': [
    '6ad5fa96308a95d039c387f6',
    '6ad5fa96308a95d039c38833',
    '6ad5fa97308a95d039c3886e'
  ]
};

function mergeUniqueIds(...groups: Array<Array<string | number> | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const grp of groups) {
    if (!Array.isArray(grp)) continue;
    for (const raw of grp) {
      const id = String(raw || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function mergeBatches(...lists: Array<NormalizedBatch[] | undefined>): NormalizedBatch[] {
  const map = new Map<string, NormalizedBatch>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || !item.id) continue;
      const id = String(item.id).trim();
      if (!id) continue;
      const existing = map.get(id);
      if (!existing) {
        map.set(id, {
          id,
          oldId: item.oldId,
          title: item.title,
          thumbnail: item.thumbnail,
          category: item.category,
          tag: item.tag
        });
      } else {
        map.set(id, {
          id,
          oldId: existing.oldId || item.oldId,
          title: existing.title && !existing.title.startsWith('Vidyagram Batch (') ? existing.title : item.title || existing.title,
          thumbnail: existing.thumbnail || item.thumbnail,
          category: existing.category || item.category,
          tag: existing.tag || item.tag
        });
      }
    }
  }
  return Array.from(map.values());
}

function extractCourseArray(raw: unknown, depth = 0): UpstreamBatchItem[] {
  if (depth > 5 || !raw) return [];
  if (Array.isArray(raw)) {
    return raw as UpstreamBatchItem[];
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const candidateKeys = [
      'courses',
      'batches',
      'data',
      'list',
      'my_courses',
      'enrolledCourses',
      'results',
      'items'
    ];
    for (const key of candidateKeys) {
      const val = obj[key];
      if (!val) continue;
      if (Array.isArray(val)) return val as UpstreamBatchItem[];
      if (typeof val === 'object') {
        const nested = extractCourseArray(val, depth + 1);
        if (nested.length > 0) return nested;
      }
    }
  }
  return [];
}

function normalizeRawCourseItems(raw: unknown, reverseOldMap?: Map<string, string>): NormalizedBatch[] {
  const arr = extractCourseArray(raw);

  const out: NormalizedBatch[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as UpstreamBatchItem & {
      courseName?: string;
      course_name?: string;
      oldId?: string | number;
      category?: string;
      tag?: string;
    };
    const id = String(rec.id || rec._id || rec.courseId || rec.course_id || '').trim();
    if (!id) continue;
    const rawTitle = String(rec.name || rec.title || rec.courseName || rec.course_name || '').trim();
    const title = rawTitle || `Vidyagram Batch (${id.slice(-6).toUpperCase()})`;
    const rawThumb = String(rec.thumbnail || rec.image || rec.banner || '').trim();
    const proxiedThumb = formatThumbForClient(rawThumb);
    const oldId = rec.oldId ? String(rec.oldId).trim() : reverseOldMap?.get(id);
    const category = rec.category ? String(rec.category).trim() : undefined;
    const tag = rec.tag ? String(rec.tag).trim() : undefined;
    out.push({
      id,
      ...(oldId ? { oldId } : {}),
      title,
      thumbnail: proxiedThumb,
      ...(category ? { category } : {}),
      ...(tag ? { tag } : {})
    });
  }
  return out;
}

function resolveSessionFromReq(req: Request): SessionRecord | null {
  const sessionId = String(
    req.headers['x-session-id'] ||
      req.query.session_id ||
      (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>).sessionId : '') ||
      ''
  ).trim();
  if (!sessionId) return null;
  return userStore.sessions[sessionId] || null;
}

function resolveEffectiveUserId(req: Request): string {
  const session = resolveSessionFromReq(req);
  const candidate = String(
    session?.userId || req.query.user_id || req.query.userId || ''
  ).trim();
  // Upstream Vidyagram folder/playback endpoints require a 24-char ObjectId userId;
  // fall back to DEFAULT_USER_ID when the logged-in identifier is an email or mobile string.
  if (candidate && /^[a-f0-9]{24}$/i.test(candidate)) {
    return candidate;
  }
  return DEFAULT_USER_ID;
}

async function fetchAllUpstreamBatches(): Promise<NormalizedBatch[]> {
  const PAGE_LIMIT = 200;
  const MAX_PAGES = 25;

  const [{ map: oldMap, courses: jsonCourses }] = await Promise.all([getUpstreamBatchesJson()]);

  const reverseOldMap = new Map<string, string>();
  for (const [oldId, newId] of oldMap.entries()) {
    if (!reverseOldMap.has(newId)) {
      reverseOldMap.set(newId, oldId);
    }
  }

  const batchMap = new Map<string, NormalizedBatch>();

  for (let page = 1; page <= MAX_PAGES; page++) {
    const offset = (page - 1) * PAGE_LIMIT;
    const params = new URLSearchParams({
      page: String(page),
      limit: String(PAGE_LIMIT),
      offset: String(offset),
      all: '1'
    });

    const url = `${UPSTREAM_BASE}/batches.php?${params.toString()}`;

    const phpRes = await fetch(url, { headers: UPSTREAM_HEADERS });
    if (!phpRes.ok) {
      if (page === 1) {
        throw new Error(`Upstream batches.php returned ${phpRes.status}`);
      }
      break;
    }

    const json = (await phpRes.json()) as
      | UpstreamBatchItem[]
      | {
          state?: number;
          msg?: string;
          total?: number;
          totalCount?: number;
          totalPages?: number;
          hasMore?: boolean;
          has_more?: boolean;
          nextPage?: number | null;
          data?: UpstreamBatchItem[] | { courses?: UpstreamBatchItem[]; batches?: UpstreamBatchItem[]; list?: UpstreamBatchItem[] };
          courses?: UpstreamBatchItem[];
          batches?: UpstreamBatchItem[];
          results?: UpstreamBatchItem[];
        };

    const rawItems: UpstreamBatchItem[] = Array.isArray(json)
      ? json
      : Array.isArray(json.data)
      ? json.data
      : Array.isArray(json.data?.courses)
      ? json.data.courses
      : Array.isArray(json.data?.batches)
      ? json.data.batches
      : Array.isArray(json.data?.list)
      ? json.data.list
      : Array.isArray(json.courses)
      ? json.courses
      : Array.isArray(json.batches)
      ? json.batches
      : Array.isArray(json.results)
      ? json.results
      : [];

    if (rawItems.length === 0) {
      break;
    }

    let addedThisPage = 0;
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id || item._id || item.courseId || item.course_id || '').trim();
      if (!id) continue;

      const rawTitle = String(item.name || item.title || '').trim();
      const title = rawTitle || `Vidyagram Batch (${id.slice(-6).toUpperCase()})`;
      const rawThumb = String(item.thumbnail || item.image || item.banner || '').trim();

      if (!batchMap.has(id)) {
        batchMap.set(id, {
          id,
          oldId: reverseOldMap.get(id),
          title,
          thumbnail: wrapImgProxy(rawThumb)
        });
        addedThisPage++;
      }
    }

    // Stop if upstream returned no new batches (e.g., endpoint ignores pagination and repeats page 1)
    if (addedThisPage === 0) {
      break;
    }

    if (!Array.isArray(json)) {
      const total = Number(json.total ?? json.totalCount ?? 0);
      const totalPages = Number(json.totalPages ?? 0);
      const explicitHasMore = json.hasMore ?? json.has_more;

      if (explicitHasMore === false) break;
      if (totalPages > 0 && page >= totalPages) break;
      if (total > 0 && batchMap.size >= total) break;
      if (explicitHasMore !== true && !json.nextPage && rawItems.length < PAGE_LIMIT) {
        break;
      }
    } else if (rawItems.length < PAGE_LIMIT) {
      break;
    }
  }

  // Merge any additional public courses listed in batches.json not already present from batches.php
  for (const c of jsonCourses) {
    const resolvedId = String(c.newId || c.oldId || '').trim();
    const title = String(c.title || '').trim();
    if (!resolvedId || !/^[a-f0-9]{24}$/i.test(resolvedId) || !title) continue;
    if (batchMap.has(resolvedId)) continue;

    batchMap.set(resolvedId, {
      id: resolvedId,
      oldId: c.oldId ? String(c.oldId).trim() : undefined,
      title,
      thumbnail: wrapImgProxy(c.thumbnail)
    });
  }

  return Array.from(batchMap.values());
}

async function fetchUserSpecificBatches(userId: string, token?: string): Promise<NormalizedBatch[]> {
  if (!userId || userId === DEFAULT_USER_ID) return [];
  try {
    const oldMap = await getOldToNewCourseMap();
    const reverseOldMap = new Map<string, string>();
    for (const [oldId, newId] of oldMap.entries()) {
      if (!reverseOldMap.has(newId)) reverseOldMap.set(newId, oldId);
    }
    const headers: Record<string, string> = { ...UPSTREAM_HEADERS };
    const params = new URLSearchParams({
      userId,
      user_id: userId,
      page: '1',
      limit: '200',
      all: '1'
    });
    if (token) {
      params.set('token', token);
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch(`${UPSTREAM_BASE}/batches.php?${params.toString()}`, { headers });
    if (!res.ok) return [];
    const json = await res.json();
    return normalizeRawCourseItems(json, reverseOldMap);
  } catch {
    return [];
  }
}

// API: Live Batches list directly from upstream server (persisted to public/batches.json on add/update)
app.get(['/api/batches', '/batches.json'], async (req: Request, res: Response) => {
  const publicCacheKey = 'live_batches_public';
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  const session = resolveSessionFromReq(req);
  const requestedUserId = String(session?.userId || req.query.user_id || '').trim();

  const fileMtime = getPublicBatchesMtime();
  const cached = cache.get(publicCacheKey);
  const cacheStillFresh =
    !forceRefresh &&
    cached &&
    Date.now() - cached.time < CACHE_TTL &&
    fileMtime <= lastPublicBatchesMtime;

  let publicList: NormalizedBatch[] = [];
  if (cacheStillFresh) {
    publicList = (cached.data as { new: NormalizedBatch[] }).new || [];
  } else {
    try {
      const upstreamList = await fetchAllUpstreamBatches();
      if (upstreamList.length > 0) {
        publicList = upsertBatchesInPublicFile(upstreamList, { pruneObsoleteSeed: true });
        cache.set(publicCacheKey, { time: Date.now(), data: { new: publicList, old: [], total: publicList.length } });
      } else {
        publicList = readPublicBatchesFile().newList.map(formatBatchForClient);
      }
    } catch (err: unknown) {
      const error = err as Error;
      console.warn('Upstream batches fetch failed, falling back to public/batches.json:', error.message);

      publicList = readPublicBatchesFile().newList.map(formatBatchForClient);

      if (publicList.length === 0 && fs.existsSync(CATALOG_CACHE_FILE)) {
        try {
          const cachedDisk = JSON.parse(fs.readFileSync(CATALOG_CACHE_FILE, 'utf8')) as { new?: NormalizedBatch[] };
          if (Array.isArray(cachedDisk.new) && cachedDisk.new.length > 0) {
            publicList = cachedDisk.new.map(formatBatchForClient);
          }
        } catch {}
      }

      if (publicList.length === 0) {
        return res.status(500).json({ error: 'Failed to fetch batches', message: error.message });
      }
    }
  }

  // Additively merge any synced account batches without ever filtering out public batches
  let userBatches: NormalizedBatch[] = [];
  let userEnrolledIds: string[] = [];
  if (requestedUserId) {
    const inferredEmail = requestedUserId.includes('@') ? requestedUserId : session?.email;
    const accountKey = getAccountKey(requestedUserId, session?.mobile, inferredEmail);
    const account = findAccountRecord({
      accountKey,
      userId: requestedUserId,
      mobile: session?.mobile,
      email: inferredEmail
    });
    const publicIdSet = new Set(publicList.map((b) => String(b.id)));
    const liveUserBatches = await fetchUserSpecificBatches(requestedUserId, session?.token || account?.token);
    const isFilteredUserList =
      liveUserBatches.length > 0 && publicList.length > 0 && liveUserBatches.length < publicList.length;
    const discoveredAccountBatches = isFilteredUserList
      ? liveUserBatches
      : liveUserBatches.filter((b) => !publicIdSet.has(String(b.id)));

    userBatches = mergeBatches(account?.syncedBatches, discoveredAccountBatches);
    userEnrolledIds = mergeUniqueIds(
      account?.enrolledIds,
      discoveredAccountBatches.map((b) => b.id)
    );

    if (userBatches.length > 0) {
      publicList = upsertBatchesInPublicFile(userBatches);
    }
    if (account && discoveredAccountBatches.length > 0) {
      account.syncedBatches = userBatches;
      account.enrolledIds = userEnrolledIds;
      account.updatedAt = new Date().toISOString();
      saveUserStore();
    }
  }

  const merged = mergeBatches(publicList, userBatches).map(formatBatchForClient);
  return res.json({
    new: merged,
    old: [],
    total: merged.length,
    ...(requestedUserId
      ? {
          userBatches: userBatches.map(formatBatchForClient),
          enrolledIds: userEnrolledIds
        }
      : {})
  });
});

// API: Add or update batches and persist directly into public/batches.json
app.post('/api/batches', (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const rawList: Array<Record<string, unknown>> = Array.isArray(body.batches)
    ? (body.batches as Array<Record<string, unknown>>)
    : Array.isArray(body.new)
    ? (body.new as Array<Record<string, unknown>>)
    : body.batch && typeof body.batch === 'object'
    ? [body.batch as Record<string, unknown>]
    : [body];

  const existingBefore = new Set(readPublicBatchesFile().newList.map((b) => b.id));
  const incoming: NormalizedBatch[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rawTitle = String(item.title ?? item.name ?? '').trim();
    if (!rawTitle) continue;
    const rawId = String(item.id ?? item._id ?? item.courseId ?? item.course_id ?? '').trim();
    const id = rawId || crypto.randomBytes(12).toString('hex');
    const oldId = item.oldId ? String(item.oldId).trim() : undefined;
    const thumbnail = String(item.thumbnail ?? item.image ?? item.banner ?? '').trim();
    const category = item.category ? String(item.category).trim() : undefined;
    const tag = item.tag ? String(item.tag).trim() : undefined;
    incoming.push({ id, oldId, title: rawTitle, thumbnail, category, tag });
  }

  if (incoming.length === 0) {
    return res.status(400).json({ success: false, error: 'Batch title is required' });
  }

  const fromClientCache = Boolean(body.fromClientCache || body.preserveOrder);
  const persisted = upsertBatchesInPublicFile(incoming, {
    markCustomEdit: !fromClientCache,
    prependNew: !fromClientCache
  });
  const savedItems = incoming.map((inc) => persisted.find((p) => p.id === inc.id) || formatBatchForClient(inc));
  const anyCreated = incoming.some((inc) => !existingBefore.has(inc.id));

  return res.status(anyCreated ? 201 : 200).json({
    success: true,
    created: anyCreated,
    updated: incoming.some((inc) => existingBefore.has(inc.id)),
    batch: savedItems[0],
    batches: savedItems,
    total: persisted.length
  });
});

app.route('/api/batches/:id').put((req: Request, res: Response) => {
  const targetId = String(req.params.id || '').trim();
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const { newList } = readPublicBatchesFile();
  const existing = newList.find((b) => b.id === targetId || b.oldId === targetId);

  const nextTitle = String(body.title ?? body.name ?? existing?.title ?? '').trim();
  if (!targetId || !nextTitle) {
    return res.status(400).json({ success: false, error: 'Valid batch id and title are required' });
  }

  const updatedBatch: NormalizedBatch = {
    id: existing ? existing.id : targetId,
    oldId: body.oldId !== undefined ? String(body.oldId).trim() || undefined : existing?.oldId,
    title: nextTitle,
    thumbnail:
      body.thumbnail !== undefined || body.image !== undefined || body.banner !== undefined
        ? String(body.thumbnail ?? body.image ?? body.banner ?? '').trim()
        : existing?.thumbnail || '',
    category: body.category !== undefined ? String(body.category).trim() || undefined : existing?.category,
    tag: body.tag !== undefined ? String(body.tag).trim() || undefined : existing?.tag
  };

  const persisted = upsertBatchesInPublicFile([updatedBatch], { markCustomEdit: true });
  const saved = persisted.find((p) => p.id === updatedBatch.id) || formatBatchForClient(updatedBatch);
  return res.json({ success: true, updated: Boolean(existing), batch: saved, total: persisted.length });
}).patch((req: Request, res: Response) => {
  const targetId = String(req.params.id || '').trim();
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const { newList } = readPublicBatchesFile();
  const existing = newList.find((b) => b.id === targetId || b.oldId === targetId);

  if (!existing) {
    return res.status(404).json({ success: false, error: 'Batch not found' });
  }

  const nextTitle = String(body.title ?? body.name ?? existing.title).trim();
  if (!nextTitle) {
    return res.status(400).json({ success: false, error: 'Batch title cannot be empty' });
  }

  const updatedBatch: NormalizedBatch = {
    id: existing.id,
    oldId: body.oldId !== undefined ? String(body.oldId).trim() || undefined : existing.oldId,
    title: nextTitle,
    thumbnail:
      body.thumbnail !== undefined || body.image !== undefined || body.banner !== undefined
        ? String(body.thumbnail ?? body.image ?? body.banner ?? '').trim()
        : existing.thumbnail,
    category: body.category !== undefined ? String(body.category).trim() || undefined : existing.category,
    tag: body.tag !== undefined ? String(body.tag).trim() || undefined : existing.tag
  };

  const persisted = upsertBatchesInPublicFile([updatedBatch], { markCustomEdit: true });
  const saved = persisted.find((p) => p.id === updatedBatch.id) || formatBatchForClient(updatedBatch);
  return res.json({ success: true, updated: true, batch: saved, total: persisted.length });
});

// API: Send OTP via Vidyagram auth.php
app.all('/api/auth/send_otp', async (req: Request, res: Response) => {
  const mobile = String(req.query.mobile || req.body?.mobile || '').replace(/\D+/g, '').trim();
  if (!mobile || mobile.length < 10) {
    return res.status(400).json({ success: false, msg: 'Valid mobile number is required' });
  }

  try {
    const upstream = await fetch(
      `${UPSTREAM_BASE}/auth.php?action=send_otp&mobile=${encodeURIComponent(mobile)}`,
      { headers: UPSTREAM_HEADERS }
    );
    const data = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    return res.status(upstream.ok ? 200 : upstream.status).json(data);
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(502).json({ success: false, msg: error.message || 'Failed to send OTP' });
  }
});

// API: Verify Login via Vidyagram auth.php & persist/sync user batches
app.all('/api/auth/verify_login', async (req: Request, res: Response) => {
  const mobile = String(req.query.mobile || req.body?.mobile || '').replace(/\D+/g, '').trim();
  const otp = String(req.query.otp || req.body?.otp || '').trim();
  const localEnrolledIds = Array.isArray(req.body?.localEnrolledIds)
    ? (req.body.localEnrolledIds as Array<string | number>)
    : [];

  if (!mobile || !otp) {
    return res.status(400).json({ success: false, msg: 'Mobile number and OTP are required' });
  }

  try {
    const url = `${UPSTREAM_BASE}/auth.php?action=verify_login&mobile=${encodeURIComponent(mobile)}&otp=${encodeURIComponent(otp)}&logged_in_via=web`;
    const upstream = await fetch(url, { headers: UPSTREAM_HEADERS });
    const payload = (await upstream.json().catch(() => ({}))) as {
      token?: string;
      user_id?: string;
      error?: string;
      login_response?: {
        data?: {
          state?: number;
          msg?: string;
          data?: {
            token?: string;
            user_id?: string;
            first_name?: string;
          } | null;
        };
      };
      my_courses_response?: {
        data?: unknown;
      };
    };

    const loginInner = payload?.login_response?.data?.data || {};
    const token = String(loginInner.token || payload.token || '').trim();
    const userId = String(loginInner.user_id || payload.user_id || '').trim();
    const firstName = String(loginInner.first_name || '').trim();

    if (!upstream.ok || (!token && !userId)) {
      const msg =
        payload?.login_response?.data?.msg ||
        payload?.error ||
        'OTP verification failed';
      return res.status(upstream.ok ? 401 : upstream.status).json({ success: false, msg, raw: payload });
    }

    const oldMap = await getOldToNewCourseMap();
    const reverseOldMap = new Map<string, string>();
    for (const [oldId, newId] of oldMap.entries()) {
      if (!reverseOldMap.has(newId)) reverseOldMap.set(newId, oldId);
    }

    // Ensure full catalog remains intact with any synced user batches merged in & persisted to public/batches.json
    let publicCatalog: NormalizedBatch[] = [];
    try {
      publicCatalog = await fetchAllUpstreamBatches();
    } catch {
      publicCatalog = readPublicBatchesFile().newList.map(formatBatchForClient);
    }
    const publicIdSet = new Set(publicCatalog.map((b) => String(b.id)));

    // Extract courses from my_courses_response + genuinely user-scoped batches from batches.php
    const myCoursesNormalized = normalizeRawCourseItems(payload?.my_courses_response, reverseOldMap);
    const liveUserBatches = await fetchUserSpecificBatches(userId, token);
    const isFilteredLiveList =
      liveUserBatches.length > 0 && publicCatalog.length > 0 && liveUserBatches.length < publicCatalog.length;
    const discoveredFromBatchesPhp = isFilteredLiveList
      ? liveUserBatches
      : liveUserBatches.filter((b) => !publicIdSet.has(String(b.id)));
    const newlySyncedBatches = mergeBatches(myCoursesNormalized, discoveredFromBatchesPhp);

    const accountKey = getAccountKey(userId, mobile);
    const existingAccount = userStore.accounts[accountKey];

    const syncedBatchIds = newlySyncedBatches.map((b) => b.id);
    const mergedEnrolledIds = mergeUniqueIds(
      existingAccount?.enrolledIds,
      syncedBatchIds,
      localEnrolledIds
    );
    const mergedSyncedBatches = mergeBatches(existingAccount?.syncedBatches, newlySyncedBatches);

    const nowIso = new Date().toISOString();
    userStore.accounts[accountKey] = {
      accountKey,
      userId,
      mobile,
      firstName: firstName || existingAccount?.firstName || '',
      token: token || existingAccount?.token || '',
      enrolledIds: mergedEnrolledIds,
      syncedBatches: mergedSyncedBatches,
      updatedAt: nowIso
    };

    const sessionId = crypto.randomUUID();
    const session: SessionRecord = {
      sessionId,
      accountKey,
      userId,
      mobile,
      firstName: userStore.accounts[accountKey].firstName,
      token: userStore.accounts[accountKey].token,
      createdAt: nowIso
    };
    userStore.sessions[sessionId] = session;
    saveUserStore();

    const toPersist = mergeBatches(publicCatalog, mergedSyncedBatches);
    const persistedCatalog = toPersist.length > 0
      ? upsertBatchesInPublicFile(toPersist, { pruneObsoleteSeed: publicCatalog.length > 0 })
      : readPublicBatchesFile().newList.map(formatBatchForClient);
    const fullCatalog = mergeBatches(persistedCatalog, mergedSyncedBatches).map(formatBatchForClient);

    return res.json({
      success: true,
      session: {
        sessionId: session.sessionId,
        userId: session.userId,
        mobile: session.mobile,
        firstName: session.firstName,
        token: session.token,
        syncedAt: nowIso
      },
      enrolledIds: mergedEnrolledIds,
      syncedBatches: mergedSyncedBatches,
      catalogBatches: fullCatalog
    });
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(502).json({ success: false, msg: error.message || 'Login verification failed' });
  }
});

// API: Restore current session & synced user batches
app.get('/api/auth/session', async (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  if (!session) {
    return res.status(401).json({ success: false, authenticated: false });
  }

  const account = userStore.accounts[session.accountKey];
  const publicCatalog = readPublicBatchesFile().newList;
  const publicIdSet = new Set(publicCatalog.map((b) => String(b.id)));

  const liveUserBatches = await fetchUserSpecificBatches(session.userId, session.token || account?.token);
  const isFilteredLiveList =
    liveUserBatches.length > 0 && publicCatalog.length > 0 && liveUserBatches.length < publicCatalog.length;
  const discoveredAccountBatches = isFilteredLiveList
    ? liveUserBatches
    : liveUserBatches.filter((b) => !publicIdSet.has(String(b.id)));

  const mergedSyncedBatches = mergeBatches(account?.syncedBatches, discoveredAccountBatches);
  const mergedEnrolledIds = mergeUniqueIds(
    account?.enrolledIds,
    discoveredAccountBatches.map((b) => b.id)
  );

  if (mergedSyncedBatches.length > 0) {
    upsertBatchesInPublicFile(mergedSyncedBatches);
  }

  if (account && discoveredAccountBatches.length > 0) {
    account.enrolledIds = mergedEnrolledIds;
    account.syncedBatches = mergedSyncedBatches;
    account.updatedAt = new Date().toISOString();
    saveUserStore();
  }

  return res.json({
    success: true,
    authenticated: true,
    session: {
      sessionId: session.sessionId,
      userId: session.userId,
      mobile: session.mobile,
      email: session.email || account?.email || '',
      firstName: session.firstName,
      token: session.token,
      syncedAt: account?.updatedAt || session.createdAt
    },
    enrolledIds: mergedEnrolledIds,
    syncedBatches: mergedSyncedBatches.map(formatBatchForClient)
  });
});

// API: Logout (ends session token ONLY; preserves persisted user account batches & public catalog)
app.post('/api/auth/logout', (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  if (session) {
    delete userStore.sessions[session.sessionId];
    saveUserStore();
  }
  return res.json({ success: true });
});

// API: Email / ID & Password login with immediate full batch fetch & public/batches.json persistence
app.post('/api/auth/password_login', async (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const rawLoginId = String(body.loginId || body.userId || body.email || body.mobile || '').trim();
  const rawPassword = String(body.password || '').trim();
  if (!rawLoginId || !rawPassword) {
    return res.status(400).json({ success: false, msg: 'User ID (or Mobile/Email) and Password are required.' });
  }

  const looksLikePhone = /^\+?[\d\s-]{10,}$/.test(rawLoginId);
  const effectiveMobile = String(body.mobile || (looksLikePhone ? rawLoginId.replace(/\D+/g, '') : '')).trim();
  const effectiveEmail = String(
    body.email || (rawLoginId.includes('@') ? rawLoginId.toLowerCase() : '')
  ).trim();
  const effectiveUserId = String(
    body.userId || (looksLikePhone ? effectiveMobile : effectiveEmail || rawLoginId)
  ).trim();
  const derivedName = String(
    body.firstName ||
      (looksLikePhone
        ? ''
        : effectiveEmail
        ? effectiveEmail.split('@')[0]
        : effectiveUserId)
  ).trim();

  const localEnrolledIds = Array.isArray(body.localEnrolledIds)
    ? (body.localEnrolledIds as Array<string | number>)
    : [];
  const localBatches = normalizeRawCourseItems(body.localBatches);

  try {
    const existingMatched = findAccountRecord({
      accountKey: getAccountKey(effectiveUserId, effectiveMobile, effectiveEmail),
      userId: effectiveUserId,
      mobile: effectiveMobile,
      email: effectiveEmail
    });
    const accountKey =
      existingMatched?.accountKey || getAccountKey(effectiveUserId, effectiveMobile, effectiveEmail);

    let publicCatalog: NormalizedBatch[] = [];
    try {
      publicCatalog = await fetchAllUpstreamBatches();
    } catch {
      publicCatalog = readPublicBatchesFile().newList.map(formatBatchForClient);
    }

    const publicIdSet = new Set(publicCatalog.map((b) => String(b.id)));
    const liveUserBatches = await fetchUserSpecificBatches(
      effectiveUserId,
      existingMatched?.token || undefined
    );
    const isFilteredUserList =
      liveUserBatches.length > 0 && publicCatalog.length > 0 && liveUserBatches.length < publicCatalog.length;
    const discoveredAccountBatches = isFilteredUserList
      ? liveUserBatches
      : liveUserBatches.filter((b) => !publicIdSet.has(String(b.id)));

    const mergedEnrolledIds = mergeUniqueIds(
      existingMatched?.enrolledIds,
      discoveredAccountBatches.map((b) => b.id),
      localEnrolledIds
    );
    const mergedSyncedBatches = mergeBatches(
      existingMatched?.syncedBatches,
      discoveredAccountBatches,
      localBatches
    );

    const nowIso = new Date().toISOString();
    const updatedAccount: UserAccountRecord = {
      accountKey,
      userId: existingMatched?.userId || effectiveUserId,
      mobile: existingMatched?.mobile || effectiveMobile,
      email: effectiveEmail || existingMatched?.email || '',
      firstName: derivedName || existingMatched?.firstName || '',
      token: existingMatched?.token || '',
      enrolledIds: mergedEnrolledIds,
      syncedBatches: mergedSyncedBatches,
      updatedAt: nowIso
    };
    userStore.accounts[accountKey] = updatedAccount;

    const sessionId = crypto.randomUUID();
    const session: SessionRecord = {
      sessionId,
      accountKey,
      userId: updatedAccount.userId,
      mobile: updatedAccount.mobile,
      email: updatedAccount.email,
      firstName: updatedAccount.firstName,
      token: updatedAccount.token,
      createdAt: nowIso
    };
    userStore.sessions[sessionId] = session;
    saveUserStore();

    const toPersist = mergeBatches(publicCatalog, mergedSyncedBatches);
    const persistedCatalog =
      toPersist.length > 0
        ? upsertBatchesInPublicFile(toPersist, { pruneObsoleteSeed: publicCatalog.length > 0 })
        : readPublicBatchesFile().newList.map(formatBatchForClient);
    const fullCatalog = mergeBatches(persistedCatalog, mergedSyncedBatches).map(formatBatchForClient);

    return res.json({
      success: true,
      session: {
        sessionId: session.sessionId,
        userId: session.userId,
        mobile: session.mobile,
        email: session.email,
        firstName: session.firstName,
        token: session.token,
        syncedAt: nowIso
      },
      enrolledIds: mergedEnrolledIds,
      syncedBatches: mergedSyncedBatches.map(formatBatchForClient),
      catalogBatches: fullCatalog
    });
  } catch (err: unknown) {
    const error = err as Error;
    return res.status(500).json({ success: false, msg: error.message || 'Password login failed' });
  }
});

// API: Sync enrolled/saved batches for logged-in user across reloads & login cycles
app.all('/api/user/sync', (req: Request, res: Response) => {
  const session = resolveSessionFromReq(req);
  const rawUserId = String(session?.userId || req.query.user_id || req.body?.userId || '').trim();
  const rawMobile = String(session?.mobile || req.query.mobile || req.body?.mobile || '').trim();
  const rawEmail = String(
    session?.email || req.query.email || req.body?.email || (rawUserId.includes('@') ? rawUserId : '')
  )
    .trim()
    .toLowerCase();
  const matched = findAccountRecord({
    accountKey: session?.accountKey || getAccountKey(rawUserId, rawMobile, rawEmail),
    userId: rawUserId,
    mobile: rawMobile,
    email: rawEmail
  });
  const accountKey = matched?.accountKey || session?.accountKey || getAccountKey(rawUserId, rawMobile, rawEmail);

  if (!accountKey) {
    return res.status(401).json({ success: false, msg: 'Active session or account identifier required' });
  }

  const rawFirstName = String(req.body?.firstName || session?.firstName || '').trim();
  const existing: UserAccountRecord = matched || {
    accountKey,
    userId: rawUserId,
    mobile: rawMobile,
    email: rawEmail,
    firstName: rawFirstName,
    token: session?.token || '',
    enrolledIds: [],
    syncedBatches: [],
    updatedAt: new Date().toISOString()
  };

  if (req.method === 'POST') {
    const incomingEnrolled = Array.isArray(req.body?.enrolledIds)
      ? (req.body.enrolledIds as Array<string | number>)
      : [];
    const replaceEnrolled = Boolean(req.body?.replaceEnrolled);
    const incomingBatches = normalizeRawCourseItems(req.body?.batches);

    if (rawFirstName && !existing.firstName) {
      existing.firstName = rawFirstName;
    }
    if (rawEmail && !existing.email) {
      existing.email = rawEmail;
    }
    existing.enrolledIds = replaceEnrolled
      ? mergeUniqueIds(incomingEnrolled)
      : mergeUniqueIds(existing.enrolledIds, incomingEnrolled);
    existing.syncedBatches = mergeBatches(existing.syncedBatches, incomingBatches);
    existing.updatedAt = new Date().toISOString();
    userStore.accounts[accountKey] = existing;
    saveUserStore();

    if (incomingBatches.length > 0) {
      upsertBatchesInPublicFile(incomingBatches);
    }
  }

  return res.json({
    success: true,
    enrolledIds: existing.enrolledIds,
    syncedBatches: existing.syncedBatches.map(formatBatchForClient),
    updatedAt: existing.updatedAt
  });
});

// API: Folder contents (Folders, Lectures/Videos, Attached PDFs, Standalone PDFs)
app.get(['/api/folder_contents', '/get/folder_contentsv3'], async (req: Request, res: Response) => {
  const rawCourseId = (req.query.course_id as string) || (req.query.id as string);
  const parentId = (req.query.parent_id as string) || '-1';
  const rawPathParam = req.query.path as string | undefined;

  if (!rawCourseId) {
    return res.status(400).json({ error: 'course_id is required' });
  }

  let courseId = await resolveCourseId(rawCourseId);
  let virtualSubCourseId = '';
  let pathArray: string[] = [];

  if (parentId && parentId.startsWith('__COURSE__:')) {
    const remainder = parentId.slice('__COURSE__:'.length);
    const sepIdx = remainder.indexOf('::');
    if (sepIdx !== -1) {
      virtualSubCourseId = remainder.slice(0, sepIdx).trim();
      const rawSubPath = remainder.slice(sepIdx + 2);
      try {
        const parsed = JSON.parse(rawSubPath);
        if (Array.isArray(parsed)) pathArray = parsed.map(String);
      } catch {
        if (rawSubPath) pathArray = [rawSubPath];
      }
    } else {
      virtualSubCourseId = remainder.trim();
    }
    if (virtualSubCourseId) {
      courseId = await resolveCourseId(virtualSubCourseId);
    }
  } else if (rawPathParam) {
    try {
      const parsed = JSON.parse(rawPathParam);
      if (Array.isArray(parsed)) pathArray = parsed.map(String);
    } catch {
      pathArray = [rawPathParam];
    }
  } else if (parentId && parentId !== '-1') {
    if (parentId.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(parentId);
        if (Array.isArray(parsed)) pathArray = parsed.map(String);
      } catch {
        pathArray = [parentId];
      }
    } else {
      pathArray = [parentId];
    }
  }

  const effectiveUserId = resolveEffectiveUserId(req);
  const cacheKey = `folder_${courseId}_${effectiveUserId}_${JSON.stringify(pathArray)}_${virtualSubCourseId ? 'v' : 'n'}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.time < CACHE_TTL) {
    return res.json(cached.data);
  }

  try {
    const fetchUpstreamFolder = async (uid: string) => {
      const query = new URLSearchParams({
        action: 'folder',
        courseId,
        userId: uid
      });
      if (pathArray.length > 0) {
        query.set('path', JSON.stringify(pathArray));
      }
      const targetUrl = `${UPSTREAM_BASE}/api.php?${query.toString()}`;
      return fetch(targetUrl, { headers: UPSTREAM_HEADERS });
    };

    let upstream = await fetchUpstreamFolder(effectiveUserId);
    if (!upstream.ok && effectiveUserId !== DEFAULT_USER_ID) {
      upstream = await fetchUpstreamFolder(DEFAULT_USER_ID);
    }

    if (!upstream.ok) {
      if (upstream.status === 404) {
        return res.json({ status: 200, message: 'Success', data: [], path: pathArray });
      }
      throw new Error(`Upstream returned ${upstream.status}`);
    }

    let json = (await upstream.json()) as {
      state?: number;
      msg?: string;
      data?: {
        path?: string[];
        folders?: Array<{
          name?: string;
          videos?: number;
          pdfs?: number;
          locked?: boolean;
          position?: number;
          image?: string;
        }>;
        classes?: Array<{
          _id?: string;
          classId?: string;
          courseClassId?: string;
          course?: string;
          title?: string;
          teacherName?: string;
          duration?: number;
          image?: string;
          class_link?: string;
          link?: string;
          isYoutubeRedirect?: boolean;
          streamStatus?: string;
          hasPlayback?: boolean;
          startDate?: string;
          addedAt?: string;
          classCreatedAt?: string;
          classPdf?: Array<{
            id?: string;
            _id?: string;
            pdfId?: string;
            title?: string;
            fileName?: string;
            name?: string;
            asset?: { sizeBytes?: number };
          }>;
        }>;
        pdfs?: Array<{
          id?: string;
          _id?: string;
          pdfId?: string;
          course?: string;
          title?: string;
          fileName?: string;
          name?: string;
          teacherName?: string;
          createdAt?: string;
          updatedAt?: string;
          asset?: { sizeBytes?: number };
        }>;
      } | null;
    };

    const isPayloadEmpty = (d?: typeof json.data) =>
      !d ||
      ((!Array.isArray(d.folders) || d.folders.length === 0) &&
        (!Array.isArray(d.classes) || d.classes.length === 0) &&
        (!Array.isArray(d.pdfs) || d.pdfs.length === 0));

    // If a user-specific userId failed, returned non-200, or yielded empty data, retry cleanly with DEFAULT_USER_ID
    if (
      effectiveUserId !== DEFAULT_USER_ID &&
      ((json.state && json.state !== 200) || isPayloadEmpty(json.data))
    ) {
      const fallbackRes = await fetchUpstreamFolder(DEFAULT_USER_ID);
      if (fallbackRes.ok) {
        const fallbackJson = (await fallbackRes.json()) as typeof json;
        if (!fallbackJson.state || fallbackJson.state === 200 || !isPayloadEmpty(fallbackJson.data)) {
          json = fallbackJson;
        }
      }
    }

    if (json.state && json.state !== 200) {
      if (json.state === 404 || /empty|not found|no folder/i.test(json.msg || '')) {
        return res.json({ status: 200, message: 'Success', data: [], path: pathArray });
      }
      throw new Error(json.msg || `Upstream state ${json.state}`);
    }

    const folderData = json.data || {};
    const currentPath = Array.isArray(folderData.path) ? folderData.path : pathArray;
    const items: unknown[] = [];

    // 1. Subfolders
    const folders = [...(folderData.folders || [])].sort(
      (a, b) => (a.position ?? 9999) - (b.position ?? 9999)
    );
    for (const folder of folders) {
      if (!folder.name) continue;
      const nextPath = [...currentPath, folder.name];
      const nextFolderId = virtualSubCourseId
        ? `__COURSE__:${virtualSubCourseId}::${JSON.stringify(nextPath)}`
        : JSON.stringify(nextPath);
      items.push({
        id: nextFolderId,
        course_id: courseId,
        parent_id: parentId,
        Title: folder.name,
        title: folder.name,
        material_type: 'FOLDER',
        type: 'FOLDER',
        thumbnail: wrapImgProxy(folder.image),
        videos_count: folder.videos ?? 0,
        files_count: folder.pdfs ?? 0
      });
    }

    // Combo / bundle fallback: if root of a combo batch is empty on upstream, expose its constituent batches as subject folders
    if (
      !virtualSubCourseId &&
      pathArray.length === 0 &&
      isPayloadEmpty(folderData) &&
      COMBO_SUB_BATCH_MAP[courseId]
    ) {
      const { newList } = readPublicBatchesFile();
      const byId = new Map(newList.map((b) => [String(b.id), b]));
      for (const subId of COMBO_SUB_BATCH_MAP[courseId]) {
        const subBatch = byId.get(subId);
        const subTitle = subBatch?.title || `Subject Batch (${subId.slice(-6).toUpperCase()})`;
        items.push({
          id: `__COURSE__:${subId}`,
          course_id: subId,
          parent_id: parentId,
          Title: subTitle,
          title: subTitle,
          material_type: 'FOLDER',
          type: 'FOLDER',
          thumbnail: formatThumbForClient(subBatch?.thumbnail || ''),
          videos_count: 0,
          files_count: 0
        });
      }
    }

    // 2. Classes / Video Lectures
    for (const cls of folderData.classes || []) {
      const videoId = String(cls.classId || cls._id || cls.courseClassId || '').trim();
      if (!videoId) continue;

      const clsCourseId = String(cls.course || courseId).trim();
      const ytRaw = String(cls.class_link || cls.link || '').trim();
      const isYt = Boolean(cls.isYoutubeRedirect) || /youtube\.com|youtu\.be/i.test(ytRaw);

      const attachedPdfs = (Array.isArray(cls.classPdf) ? cls.classPdf : [])
        .map((p) => {
          const pdfId = String(p.id || p.pdfId || p._id || '').trim();
          if (!pdfId) return null;
          const pdfTitle = String(p.title || p.fileName || p.name || 'Class Notes').trim();
          const pdfLink = `${UPSTREAM_BASE}/play.php?type=pdf&course_id=${encodeURIComponent(clsCourseId)}&class_id=${encodeURIComponent(videoId)}&pdf_id=${encodeURIComponent(pdfId)}`;
          return {
            id: pdfId,
            title: pdfTitle,
            pdf_link: pdfLink,
            sizeBytes: p.asset?.sizeBytes || 0
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      const firstPdfUrl = attachedPdfs[0]?.pdf_link || '';
      const clsTitle = String(cls.title || 'Untitled Lecture').trim();

      const meta = {
        title: clsTitle,
        ytUrl: isYt ? ytRaw : '',
        pdfUrl: firstPdfUrl
      };
      classMetaCache.set(`${clsCourseId}_${videoId}`, meta);
      classMetaCache.set(`${courseId}_${videoId}`, meta);

      const streamStatus = String(cls.streamStatus || '').toLowerCase();
      const isUpcoming =
        streamStatus === 'upcoming' ||
        (cls.hasPlayback === false && !isYt && !ytRaw);
      const isLiveNow = !isUpcoming && streamStatus === 'live';

      items.push({
        id: videoId,
        course_id: clsCourseId,
        parent_id: parentId,
        Title: clsTitle,
        title: clsTitle,
        material_type: 'VIDEO',
        type: 'VIDEO',
        thumbnail: wrapImgProxy(cls.image),
        duration: '',
        duration_in_secs: String(cls.duration || 0),
        event_date: cls.startDate || cls.addedAt || cls.classCreatedAt || '',
        teacherName: cls.teacherName || '',
        pdf_link: firstPdfUrl,
        class_pdfs: attachedPdfs,
        live_status: isLiveNow ? 1 : isUpcoming ? 2 : 0
      });
    }

    // 3. Standalone PDFs / Notes
    for (const pdf of folderData.pdfs || []) {
      const pdfId = String(pdf.id || pdf.pdfId || pdf._id || '').trim();
      if (!pdfId) continue;

      const pdfCourseId = String(pdf.course || courseId).trim();
      const pdfTitle = String(pdf.title || pdf.fileName || pdf.name || 'PDF Document').trim();
      const pdfLink = `${UPSTREAM_BASE}/play.php?type=pdf&course_id=${encodeURIComponent(pdfCourseId)}&pdf_id=${encodeURIComponent(pdfId)}`;

      items.push({
        id: pdfId,
        course_id: pdfCourseId,
        parent_id: parentId,
        Title: pdfTitle,
        title: pdfTitle,
        material_type: 'PDF',
        type: 'PDF',
        pdf_link: pdfLink,
        event_date: pdf.createdAt || pdf.updatedAt || '',
        teacherName: pdf.teacherName || '',
        sizeBytes: pdf.asset?.sizeBytes || 0
      });
    }

    const responsePayload = {
      status: 200,
      message: 'Success',
      data: items,
      path: currentPath
    };

    cache.set(cacheKey, { time: Date.now(), data: responsePayload });
    return res.json(responsePayload);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in folder_contents:', error.message);
    res.status(500).json({ status: 500, message: error.message, data: [] });
  }
});

// API: Course Live / Recent Classes & Tests aggregation
app.get('/api/course_extras', async (req: Request, res: Response) => {
  const rawCourseId = (req.query.course_id as string) || (req.query.id as string);
  if (!rawCourseId) {
    return res.status(400).json({ error: 'course_id is required' });
  }

  const courseId = await resolveCourseId(rawCourseId);
  const effectiveUserId = resolveEffectiveUserId(req);
  const cacheKey = `extras_${courseId}_${effectiveUserId}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.time < 1000 * 60 * 15) {
    return res.json(cached.data);
  }

  try {
    const fetchFolderJson = async (targetCourseId: string, pathArr: string[]) => {
      const q = new URLSearchParams({
        action: 'folder',
        courseId: targetCourseId,
        userId: effectiveUserId
      });
      if (pathArr.length > 0) q.set('path', JSON.stringify(pathArr));
      let r = await fetch(`${UPSTREAM_BASE}/api.php?${q.toString()}`, { headers: UPSTREAM_HEADERS });
      if (!r.ok && effectiveUserId !== DEFAULT_USER_ID) {
        q.set('userId', DEFAULT_USER_ID);
        r = await fetch(`${UPSTREAM_BASE}/api.php?${q.toString()}`, { headers: UPSTREAM_HEADERS });
      }
      if (!r.ok) return null;
      const parsed = (await r.json()) as {
        state?: number;
        data?: {
          folders?: Array<{ name?: string }>;
          classes?: Array<Record<string, unknown>>;
        };
      };
      if (
        effectiveUserId !== DEFAULT_USER_ID &&
        ((parsed.state && parsed.state !== 200) ||
          (!parsed.data?.folders?.length && !parsed.data?.classes?.length))
      ) {
        q.set('userId', DEFAULT_USER_ID);
        const fb = await fetch(`${UPSTREAM_BASE}/api.php?${q.toString()}`, { headers: UPSTREAM_HEADERS });
        if (fb.ok) return (await fb.json()) as typeof parsed;
      }
      return parsed;
    };

    const root = await fetchFolderJson(courseId, []);
    const rawClasses: Array<Record<string, unknown>> = [...(root?.data?.classes || [])];
    let topFolders = (root?.data?.folders || []).slice(0, 12);
    let subResults: Array<{ targetCourseId: string; name: string; data?: { folders?: Array<{ name?: string }>; classes?: Array<Record<string, unknown>> } } | null> = [];

    if (topFolders.length === 0 && rawClasses.length === 0 && COMBO_SUB_BATCH_MAP[courseId]) {
      const subRoots = await Promise.all(
        COMBO_SUB_BATCH_MAP[courseId].slice(0, 6).map(async (subCid) => {
          const subRoot = await fetchFolderJson(subCid, []);
          return { subCid, data: subRoot?.data };
        })
      );
      const subTargets: Array<{ targetCourseId: string; name: string }> = [];
      for (const sr of subRoots) {
        if (!sr.data) continue;
        if (Array.isArray(sr.data.classes)) rawClasses.push(...sr.data.classes);
        for (const f of (sr.data.folders || []).slice(0, 2)) {
          if (f.name) subTargets.push({ targetCourseId: sr.subCid, name: f.name });
        }
      }
      subResults = await Promise.all(
        subTargets.slice(0, 10).map(async (t) => {
          const sub = await fetchFolderJson(t.targetCourseId, [t.name]);
          return { targetCourseId: t.targetCourseId, name: t.name, data: sub?.data };
        })
      );
    } else {
      subResults = await Promise.all(
        topFolders.map(async (f) => {
          if (!f.name) return null;
          const sub = await fetchFolderJson(courseId, [f.name]);
          return { targetCourseId: courseId, name: f.name, data: sub?.data };
        })
      );
    }

    const nestedTargets: Array<{ targetCourseId: string; path: [string, string] }> = [];
    for (const sub of subResults) {
      if (!sub?.data) continue;
      if (Array.isArray(sub.data.classes) && sub.data.classes.length > 0) {
        rawClasses.push(...sub.data.classes);
      } else if (Array.isArray(sub.data.folders) && sub.data.folders.length > 0) {
        for (const nf of sub.data.folders.slice(0, 3)) {
          if (nf.name) nestedTargets.push({ targetCourseId: sub.targetCourseId, path: [sub.name, nf.name] });
        }
      }
    }

    if (nestedTargets.length > 0) {
      const nestedResults = await Promise.all(
        nestedTargets.slice(0, 10).map((t) => fetchFolderJson(t.targetCourseId, t.path))
      );
      for (const nr of nestedResults) {
        if (nr?.data?.classes) {
          rawClasses.push(...nr.data.classes);
        }
      }
    }

    const seenVideoIds = new Set<string>();
    const seenTestIds = new Set<string>();
    const liveItems: Array<Record<string, unknown>> = [];
    const allVideoItems: Array<Record<string, unknown> & { _sortTs: number }> = [];
    const tests: Array<{
      id: string;
      title: string;
      questions: number;
      marks: number;
      durationMins: number;
      classTitle?: string;
      classId?: string;
    }> = [];

    for (const cls of rawClasses) {
      const videoId = String(cls.classId || cls._id || cls.courseClassId || '').trim();
      if (!videoId || seenVideoIds.has(videoId)) continue;
      seenVideoIds.add(videoId);

      const clsCourseId = String(cls.course || courseId).trim();
      const ytRaw = String(cls.class_link || cls.link || '').trim();
      const isYt = Boolean(cls.isYoutubeRedirect) || /youtube\.com|youtu\.be/i.test(ytRaw);
      const clsTitle = String(cls.title || 'Untitled Lecture').trim();

      const rawPdfs = Array.isArray(cls.classPdf) ? (cls.classPdf as Array<Record<string, unknown>>) : [];
      const attachedPdfs = rawPdfs
        .map((p) => {
          const pdfId = String(p.id || p.pdfId || p._id || '').trim();
          if (!pdfId) return null;
          const pdfTitle = String(p.title || p.fileName || p.name || 'Class Notes').trim();
          const pdfLink = `${UPSTREAM_BASE}/play.php?type=pdf&course_id=${encodeURIComponent(clsCourseId)}&class_id=${encodeURIComponent(videoId)}&pdf_id=${encodeURIComponent(pdfId)}`;
          const asset = p.asset as { sizeBytes?: number } | undefined;
          return { id: pdfId, title: pdfTitle, pdf_link: pdfLink, sizeBytes: asset?.sizeBytes || 0 };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      const firstPdfUrl = attachedPdfs[0]?.pdf_link || '';
      classMetaCache.set(`${clsCourseId}_${videoId}`, {
        title: clsTitle,
        ytUrl: isYt ? ytRaw : '',
        pdfUrl: firstPdfUrl
      });

      const streamStatus = String(cls.streamStatus || '').toLowerCase();
      const isUpcoming = streamStatus === 'upcoming' || (cls.hasPlayback === false && !isYt && !ytRaw);
      const isLiveNow = !isUpcoming && streamStatus === 'live';

      const dateStr = String(cls.startDate || cls.addedAt || cls.classCreatedAt || '');
      const sortTs = dateStr ? new Date(dateStr).getTime() || 0 : 0;

      const normalized = {
        id: videoId,
        course_id: clsCourseId,
        Title: clsTitle,
        title: clsTitle,
        material_type: 'VIDEO',
        type: 'VIDEO',
        thumbnail: wrapImgProxy(String(cls.image || '')),
        duration: '',
        duration_in_secs: String(cls.duration || 0),
        event_date: dateStr,
        teacherName: String(cls.teacherName || ''),
        pdf_link: firstPdfUrl,
        class_pdfs: attachedPdfs,
        live_status: isLiveNow ? 1 : isUpcoming ? 2 : 0,
        _sortTs: sortTs
      };

      if (isLiveNow || isUpcoming) {
        liveItems.push(normalized);
      }
      allVideoItems.push(normalized);

      const rawTests = Array.isArray(cls.classTest) ? (cls.classTest as Array<Record<string, unknown>>) : [];
      for (const t of rawTests) {
        const tid = String(t.id || t._id || '').trim();
        if (!tid || seenTestIds.has(tid)) continue;
        seenTestIds.add(tid);
        tests.push({
          id: tid,
          title: String(t.title || t.name || t.series_name || 'Practice Test').trim(),
          questions: Number(t.totalquestion || t.totalQuestion || 0),
          marks: Number(t.marks || 0),
          durationMins: Number(t.series_time || 0),
          classTitle: clsTitle,
          classId: videoId
        });
      }
    }

    allVideoItems.sort((a, b) => b._sortTs - a._sortTs);
    const recent = allVideoItems.slice(0, 25).map(({ _sortTs: _unused, ...rest }) => rest);

    const payload = { live: liveItems, recent, tests };
    cache.set(cacheKey, { time: Date.now(), data: payload });
    return res.json(payload);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in course_extras:', error.message);
    return res.status(500).json({ live: [], recent: [], tests: [], error: error.message });
  }
});

function buildCandidateCoursePools(
  primaryCourseId: string,
  rawCourseId?: string
): { priorityIds: string[]; catalogIds: string[] } {
  const exclude = new Set<string>([primaryCourseId]);
  if (rawCourseId) exclude.add(rawCourseId);

  const prioritySet = new Set<string>();
  const addPriority = (cid?: string) => {
    const clean = String(cid || '').trim();
    if (!clean || exclude.has(clean) || isCourseMarkedExpired(clean)) return;
    prioritySet.add(clean);
  };

  for (const alias of resolvedCourseAliases.get(primaryCourseId) || []) addPriority(alias);
  if (rawCourseId) {
    for (const alias of resolvedCourseAliases.get(rawCourseId) || []) addPriority(alias);
  }
  for (const cid of COURSE_FALLBACK_PRIORITIES[primaryCourseId] || []) addPriority(cid);
  for (const cid of COMBO_SUB_BATCH_MAP[primaryCourseId] || []) addPriority(cid);

  // Also add general high-coverage working courses to priority tier
  const generalFallbacks = [
    '6ae53b691715d599260b8607',
    '6ad5fa4c308a95d039c360fe',
    '6ad5f983308a95d039c2f175',
    '6ad5faa0308a95d039c38b1f',
    '6af226f677293308179d84d1',
    '6ad5faa0308a95d039c38bf5',
    '6af60685ffad9f2e8208e587'
  ];
  for (const cid of generalFallbacks) addPriority(cid);

  const catalogIds: string[] = [];
  const { newList } = readPublicBatchesFile();
  for (const b of newList) {
    const cid = String(b.id || '').trim();
    if (!/^[a-f0-9]{24}$/i.test(cid)) continue;
    if (exclude.has(cid) || prioritySet.has(cid) || isCourseMarkedExpired(cid)) continue;
    catalogIds.push(cid);
  }

  return {
    priorityIds: Array.from(prioritySet),
    catalogIds
  };
}

interface UpstreamPlayJson {
  state?: number;
  msg?: string;
  title?: string;
  name?: string;
  fileName?: string;
  url?: string;
  streamUrl?: string;
  stream_url?: string;
  hlsUrl?: string;
  playbackUrl?: string;
  videoUrl?: string;
  data?: {
    url?: string;
    title?: string;
    name?: string;
    fileName?: string;
    videoUrl?: string;
    hlsUrl?: string;
    playbackUrl?: string;
    streamUrl?: string;
    stream_url?: string;
  };
}

function extractStreamUrlFromPlayJson(json?: UpstreamPlayJson | null): string {
  if (!json) return '';
  return String(
    json.data?.url ||
      json.data?.hlsUrl ||
      json.data?.playbackUrl ||
      json.data?.videoUrl ||
      json.data?.streamUrl ||
      json.data?.stream_url ||
      json.url ||
      json.hlsUrl ||
      json.playbackUrl ||
      json.videoUrl ||
      json.streamUrl ||
      json.stream_url ||
      ''
  ).trim();
}

function buildPlayHeadersAndParams(session: SessionRecord | null): {
  headers: Record<string, string>;
  extraParams: Record<string, string>;
} {
  const headers: Record<string, string> = { ...UPSTREAM_HEADERS };
  const extraParams: Record<string, string> = {};
  if (session?.token) {
    headers['X-Auth-Token'] = session.token;
    headers['Authorization'] = `Bearer ${session.token}`;
    extraParams.token = session.token;
  }
  if (session?.userId && /^[a-f0-9]{24}$/i.test(session.userId)) {
    extraParams.user_id = session.userId;
  }
  return { headers, extraParams };
}

// API: Video Details & Stream URL resolution
app.get(['/api/video_details', '/get/fetchVideoDetailsById'], async (req: Request, res: Response) => {
  const rawCourseId = String(req.query.course_id || '').trim();
  const videoId = String(req.query.video_id || '').trim();

  if (!rawCourseId || !videoId) {
    return res.status(400).json({ success: false, error: 'course_id and video_id are required' });
  }

  const session = resolveSessionFromReq(req);
  const courseId = await resolveCourseId(rawCourseId);
  const cacheKey = `video_${courseId}_${videoId}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.time < VIDEO_CACHE_TTL) {
    return res.json(cached.data);
  }

  const meta = classMetaCache.get(`${courseId}_${videoId}`) || classMetaCache.get(`${rawCourseId}_${videoId}`);

  // If class has a direct YouTube link cached from folder metadata
  if (meta?.ytUrl) {
    const ytId = extractYoutubeId(meta.ytUrl);
    if (ytId) {
      const payload = {
        success: true,
        video_id: videoId,
        course_id: courseId,
        title: meta.title || 'YouTube Class',
        decoded_video_link: ytId,
        decoded_pdf_link: meta.pdfUrl || null
      };
      cache.set(cacheKey, { time: Date.now(), data: payload });
      return res.json(payload);
    }
  }

  try {
    const tryPlayPhp = async (cid: string, useSessionAuth = false) => {
      const params = new URLSearchParams({
        course_id: cid,
        video_id: videoId
      });
      let headers: Record<string, string> = { ...UPSTREAM_HEADERS };
      if (useSessionAuth && session) {
        const auth = buildPlayHeadersAndParams(session);
        headers = auth.headers;
        for (const [k, v] of Object.entries(auth.extraParams)) {
          params.set(k, v);
        }
      }
      const targetUrl = `${UPSTREAM_BASE}/play.php?${params.toString()}`;
      const r = await fetchWithTimeout(targetUrl, { headers }, 8000);
      const j = (await r.json().catch(() => null)) as UpstreamPlayJson | null;
      if (r.status === 401 || j?.state === 401) {
        if (!useSessionAuth) {
          expiredCourseMap.set(cid, Date.now());
        }
      }
      const streamUrl = r.ok && (!j?.state || j.state === 200) ? extractStreamUrlFromPlayJson(j) : '';
      return {
        ok: Boolean(streamUrl),
        status: j?.state || r.status,
        msg: j?.msg || '',
        json: j,
        streamUrl,
        courseId: cid
      };
    };

    let winning = await tryPlayPhp(courseId, Boolean(session?.token));
    if (!winning.ok && session?.token) {
      winning = await tryPlayPhp(courseId, false);
    }
    if (!winning.ok && rawCourseId !== courseId) {
      const alt = await tryPlayPhp(rawCourseId, false);
      if (alt.ok) winning = alt;
    }

    // Fallback to sibling/working courses when primary course returned 401/403/404
    if (!winning.ok && (winning.status === 401 || winning.status === 403 || winning.status === 404 || winning.status === 0)) {
      const { priorityIds, catalogIds } = buildCandidateCoursePools(courseId, rawCourseId);
      const probeInBatches = async (ids: string[], batchSize: number) => {
        for (let i = 0; i < ids.length; i += batchSize) {
          const chunk = ids.slice(i, i + batchSize);
          const results = await Promise.all(
            chunk.map((cid) => tryPlayPhp(cid, false).catch(() => null))
          );
          const hit = results.find((r) => r && r.ok);
          if (hit) return hit;
        }
        return null;
      };

      const priorityHit = await probeInBatches(priorityIds, 5);
      if (priorityHit) {
        winning = priorityHit;
      } else {
        const catalogHit = await probeInBatches(catalogIds, 8);
        if (catalogHit) {
          winning = catalogHit;
        }
      }
    }

    if (!winning.ok || !winning.streamUrl) {
      const errStatus = winning.status === 401 || winning.status === 403 || winning.status === 404 ? winning.status : 502;
      const errMsg =
        winning.status === 401
          ? 'Upstream token expired for this batch and no mirror stream was found. Sign in with an enrolled Vidyagram account or try another lecture.'
          : winning.msg || `Upstream returned ${winning.status || 'error'}`;
      return res.status(errStatus).json({ success: false, error: errMsg });
    }

    if (winning.courseId !== courseId) {
      recordWorkingAlias(courseId, winning.courseId);
    }

    const streamUrl = winning.streamUrl;
    const json = winning.json;
    const ytId = /youtube\.com|youtu\.be/i.test(streamUrl) ? extractYoutubeId(streamUrl) : '';
    const title = meta?.title || json?.data?.title || json?.title || json?.data?.name || json?.name || 'Lecture Video';

    const payload = ytId
      ? {
          success: true,
          video_id: videoId,
          course_id: courseId,
          title,
          decoded_video_link: ytId,
          decoded_pdf_link: meta?.pdfUrl || null
        }
      : {
          success: true,
          video_id: videoId,
          course_id: courseId,
          title,
          decoded_video_link: streamUrl,
          file_link: streamUrl,
          qualities: [{ quality: 'Auto (HLS)', url: streamUrl }],
          decoded_pdf_link: meta?.pdfUrl || null
        };

    cache.set(cacheKey, { time: Date.now(), data: payload });
    return res.json(payload);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in video_details:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// API: Proxy Thumbnails & Course Images (avoids CDN Referer hotlink 403s)
app.get('/api/img_proxy', async (req: Request, res: Response) => {
  const rawUrl = req.query.url as string;
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    return res.status(400).send('Invalid url parameter');
  }

  try {
    const response = await fetch(rawUrl, {
      headers: {
        'User-Agent': UPSTREAM_HEADERS['User-Agent'],
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
      }
    });

    if (!response.ok) {
      return res.status(response.status).send('Image fetch failed');
    }

    const ct = response.headers.get('content-type') || 'image/jpeg';
    if (!ct.startsWith('image/')) {
      return res.status(404).send('Not an image');
    }

    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Access-Control-Allow-Origin', '*');

    const buffer = Buffer.from(await response.arrayBuffer());
    return res.end(buffer);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in img proxy:', error.message);
    return res.status(500).send('Image proxy failure');
  }
});

// API: Proxy PDF / Notes (resolves play.php?type=pdf JSON -> signed CDN PDF binary with sibling fallback)
app.get(['/api/pdf_proxy', '/pdf'], async (req: Request, res: Response) => {
  const rawUrl = String(req.query.url || '').trim();
  if (!rawUrl) {
    return res.status(400).json({ error: 'Missing url parameter' });
  }

  const session = resolveSessionFromReq(req);

  try {
    let targetPdfUrl = rawUrl;
    let fileName = 'l2r_study_notes.pdf';

    // If URL is a Vidyagram play.php?type=pdf resolver, resolve the signed CDN PDF URL first
    if (rawUrl.includes('play.php') && rawUrl.includes('type=pdf')) {
      const parsedPlay = new URL(rawUrl, UPSTREAM_BASE);
      const rawCourseId = parsedPlay.searchParams.get('course_id') || '';
      const classId = parsedPlay.searchParams.get('class_id') || '';
      const pdfId = parsedPlay.searchParams.get('pdf_id') || '';
      const courseId = rawCourseId ? await resolveCourseId(rawCourseId) : '';

      const tryResolvePdf = async (cid: string, includeClassId: boolean, useSessionAuth = false) => {
        const q = new URLSearchParams({
          type: 'pdf',
          course_id: cid,
          pdf_id: pdfId
        });
        if (includeClassId && classId) {
          q.set('class_id', classId);
        }
        let headers: Record<string, string> = { ...UPSTREAM_HEADERS };
        if (useSessionAuth && session) {
          const auth = buildPlayHeadersAndParams(session);
          headers = auth.headers;
          for (const [k, v] of Object.entries(auth.extraParams)) {
            q.set(k, v);
          }
        }
        const r = await fetchWithTimeout(`${UPSTREAM_BASE}/play.php?${q.toString()}`, { headers }, 8000);
        const j = (await r.json().catch(() => null)) as UpstreamPlayJson | null;
        if (r.status === 401 || j?.state === 401) {
          if (!useSessionAuth) {
            expiredCourseMap.set(cid, Date.now());
          }
        }
        const resolved = r.ok && (!j?.state || j.state === 200) ? String(j?.data?.url || j?.url || '').trim() : '';
        return {
          ok: Boolean(resolved),
          status: j?.state || r.status,
          msg: j?.msg || '',
          resolved,
          fileName: j?.data?.fileName || j?.fileName || '',
          courseId: cid
        };
      };

      if (!pdfId || !courseId) {
        const resolveRes = await fetchWithTimeout(rawUrl, { headers: UPSTREAM_HEADERS }, 8000);
        if (!resolveRes.ok) {
          return res.status(resolveRes.status).json({ error: `Failed to resolve PDF: ${resolveRes.statusText}` });
        }
        const resolveJson = (await resolveRes.json().catch(() => ({}))) as UpstreamPlayJson;
        const resolved = resolveJson.data?.url || resolveJson.url || '';
        if (!resolved) {
          return res.status(404).json({ error: resolveJson.msg || 'PDF link not available' });
        }
        targetPdfUrl = resolved;
        fileName = resolveJson.data?.fileName || resolveJson.fileName || fileName;
      } else {
        let winning = await tryResolvePdf(courseId, Boolean(classId), Boolean(session?.token));
        if (!winning.ok && session?.token) {
          winning = await tryResolvePdf(courseId, Boolean(classId), false);
        }
        if (!winning.ok && classId) {
          const noClassAttempt = await tryResolvePdf(courseId, false, false);
          if (noClassAttempt.ok) winning = noClassAttempt;
        }
        if (!winning.ok && rawCourseId && rawCourseId !== courseId) {
          const alt = await tryResolvePdf(rawCourseId, Boolean(classId), false);
          if (alt.ok) winning = alt;
        }

        if (!winning.ok && (winning.status === 401 || winning.status === 403 || winning.status === 404 || winning.status === 0)) {
          const { priorityIds, catalogIds } = buildCandidateCoursePools(courseId, rawCourseId);
          const probePdfInBatches = async (ids: string[], batchSize: number) => {
            for (let i = 0; i < ids.length; i += batchSize) {
              const chunk = ids.slice(i, i + batchSize);
              const results = await Promise.all(
                chunk.map(async (cid) => {
                  const res1 = await tryResolvePdf(cid, Boolean(classId), false).catch(() => null);
                  if (res1?.ok) return res1;
                  if (classId && res1?.status === 404) {
                    const res2 = await tryResolvePdf(cid, false, false).catch(() => null);
                    if (res2?.ok) return res2;
                  }
                  return null;
                })
              );
              const hit = results.find((r) => r && r.ok);
              if (hit) return hit;
            }
            return null;
          };

          const priorityHit = await probePdfInBatches(priorityIds, 5);
          if (priorityHit) {
            winning = priorityHit;
          } else {
            const catalogHit = await probePdfInBatches(catalogIds, 8);
            if (catalogHit) {
              winning = catalogHit;
            }
          }
        }

        if (!winning.ok || !winning.resolved) {
          const errStatus = winning.status === 401 || winning.status === 403 || winning.status === 404 ? winning.status : 502;
          const errMsg =
            winning.status === 401
              ? 'Upstream token expired for this batch and no mirror PDF was found. Sign in with an enrolled Vidyagram account or try another note.'
              : winning.msg || 'PDF link not available';
          return res.status(errStatus).json({ error: errMsg });
        }

        if (winning.courseId !== courseId) {
          recordWorkingAlias(courseId, winning.courseId);
        }
        targetPdfUrl = winning.resolved;
        if (winning.fileName) fileName = winning.fileName;
      }
    }

    const response = await fetchWithTimeout(
      targetPdfUrl,
      {
        headers: {
          'User-Agent': UPSTREAM_HEADERS['User-Agent'],
          'Referer': `${UPSTREAM_BASE}/`
        }
      },
      25000
    );

    if (!response.ok) {
      return res.status(response.status).json({ error: `Failed to fetch PDF: ${response.statusText}` });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/"/g, '')}"`);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Access-Control-Allow-Origin', '*');

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    res.end(buffer);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in pdf proxy:', error.message);
    res.status(500).json({ error: `Error fetching PDF: ${error.message}` });
  }
});

// API: Video & Segment Proxy (supports HLS playlists + binary .ts/.m4s segments via hlsproxy.php)
app.get(['/video', '/api/video_proxy'], async (req: Request, res: Response) => {
  const rawUrl = req.query.url as string;
  if (!rawUrl) {
    return res.status(400).send('Missing url parameter');
  }

  try {
    const clientHeaders: Record<string, string> = {
      'User-Agent': (req.headers['user-agent'] as string) || UPSTREAM_HEADERS['User-Agent'],
      'Referer': `${UPSTREAM_BASE}/`
    };
    if (req.headers.range) {
      clientHeaders.Range = req.headers.range as string;
    }

    const upstreamProxyUrl = rawUrl.startsWith(`${UPSTREAM_BASE}/hlsproxy.php`)
      ? rawUrl
      : `${UPSTREAM_BASE}/hlsproxy.php?url=${encodeURIComponent(rawUrl)}`;

    let response = await fetch(upstreamProxyUrl, { headers: clientHeaders });

    // Fallback: direct fetch if hlsproxy returned error
    if (!response.ok && upstreamProxyUrl !== rawUrl) {
      response = await fetch(rawUrl, { headers: clientHeaders });
    }

    if (!response.ok) {
      return res.status(response.status).send('Video stream error');
    }

    const ct = response.headers.get('content-type') || '';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Range');

    // M3U8 Playlist -> rewrite upstream hlsproxy.php and relative segment URLs to local /video?url=
    const isPlaylist = ct.includes('mpegurl') || rawUrl.includes('.m3u8');
    if (isPlaylist) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      let bodyText = await response.text();
      bodyText = bodyText
        .replace(/https?:\/\/vidyagram\.studybeepro\.site\/hlsproxy\.php\?/gi, '/video?')
        .replace(/\/hlsproxy\.php\?/gi, '/video?')
        .split(/\r?\n/)
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('/video?')) {
            return line;
          }
          try {
            const absUrl = new URL(trimmed, rawUrl).toString();
            return `/video?url=${encodeURIComponent(absUrl)}`;
          } catch {
            return line;
          }
        })
        .join('\n');
      return res.send(bodyText);
    }

    // Binary .ts / .m4s / .mp4 segment
    res.setHeader('Content-Type', ct || 'video/mp2t');
    if (response.headers.get('content-range')) {
      res.setHeader('Content-Range', response.headers.get('content-range')!);
      res.status(206);
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    res.setHeader('Content-Length', buffer.length.toString());
    return res.end(buffer);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in video proxy:', error.message);
    res.status(500).send('Stream proxy failure');
  }
});

// API: MPD DASH stream proxy
app.get('/mpd', async (req: Request, res: Response) => {
  const rawUrl = req.query.url as string;
  if (!rawUrl) return res.status(400).send('Missing url');

  try {
    const upstreamUrl = `${UPSTREAM_BASE}/mpd?url=${encodeURIComponent(rawUrl)}`;
    const response = await fetch(upstreamUrl, { headers: UPSTREAM_HEADERS });

    if (!response.ok) return res.status(response.status).send('MPD error');

    const ct = response.headers.get('content-type') || 'application/dash+xml';
    res.setHeader('Content-Type', ct);
    res.setHeader('Access-Control-Allow-Origin', '*');
    const buf = Buffer.from(await response.arrayBuffer());
    res.end(buf);
  } catch (err: unknown) {
    const error = err as Error;
    console.error('Error in mpd proxy:', error.message);
    res.status(500).send('MPD failure');
  }
});

async function startServer() {
  const isDev = process.env.NODE_ENV !== 'production';

  if (isDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`L2R STUDY server running at http://0.0.0.0:${PORT}`);
  });
}

startServer();
