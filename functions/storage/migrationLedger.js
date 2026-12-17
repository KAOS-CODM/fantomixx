// Local JSON migration ledger for the Fantomixx B2 migration.
//
// The ledger is operator-local state: it lives outside the repository by
// default (~/.local/state/fantomixx/b2-migration-ledger.json), is written
// atomically (temp file in the same directory + rename), and is validated
// before every read and write. It intentionally contains no credentials or
// secrets — only record IDs, hashes, sizes, statuses, and timestamps.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const LEDGER_SCHEMA_VERSION = 1;
export const LEDGER_STATUSES = Object.freeze([
  'pending', 'downloading', 'inspected', 'uploading', 'uploaded', 'verified', 'failed'
]);
export const DEFAULT_LEDGER_PATH = path.join(
  os.homedir(), '.local', 'state', 'fantomixx', 'b2-migration-ledger.json'
);

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

export class LedgerError extends Error {
  constructor(message, code = 'InvalidLedger') {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

function resolveNow(nowOption) {
  if (nowOption === undefined) return new Date().toISOString();
  const date = nowOption instanceof Date ? nowOption : new Date(nowOption);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError('Invalid timestamp value for ledger operation.');
  }
  return date.toISOString();
}

export function resolveLedgerPath(input) {
  const raw = input === undefined || input === null || input === '' ? DEFAULT_LEDGER_PATH : String(input);
  const expanded = raw === '~' ? os.homedir() : (raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw);
  return path.resolve(expanded);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(message) {
  throw new LedgerError(`Invalid migration ledger: ${message}`);
}

function assertTimestamp(value, label, { nullable = false } = {}) {
  if (value === null && nullable) return;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    fail(`${label} must be an ISO timestamp string${nullable ? ' or null' : ''}.`);
  }
}

function assertStringArray(value, label) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    fail(`${label} must be an array of strings.`);
  }
}

function validateChapterEntry(chapterId, entry) {
  const label = `chapters.${chapterId}`;
  if (!isPlainObject(entry)) fail(`${label} must be an object.`);
  if (entry.chapterId !== chapterId) fail(`${label}.chapterId must equal its ledger key.`);
  if (typeof entry.comicId !== 'string' || !SAFE_ID_PATTERN.test(entry.comicId)) fail(`${label}.comicId is invalid.`);
  if (typeof entry.chapterId !== 'string' || !SAFE_ID_PATTERN.test(entry.chapterId)) fail(`${label}.chapterId is invalid.`);
  if (typeof entry.order !== 'number' || !Number.isFinite(entry.order)) fail(`${label}.order must be a finite number.`);
  if (typeof entry.title !== 'string') fail(`${label}.title must be a string.`);

  if (!isPlainObject(entry.source)) fail(`${label}.source must be an object.`);
  if (!(entry.source.filename === null || typeof entry.source.filename === 'string')) fail(`${label}.source.filename must be a string or null.`);
  if (!(entry.source.size === null || (Number.isSafeInteger(entry.source.size) && entry.source.size >= 0))) fail(`${label}.source.size must be a non-negative integer or null.`);
  if (!(entry.source.sha256 === null || SHA256_HEX_PATTERN.test(entry.source.sha256 || ''))) fail(`${label}.source.sha256 must be a lowercase hex SHA-256 or null.`);
  if (!(entry.source.pageCount === null || (Number.isSafeInteger(entry.source.pageCount) && entry.source.pageCount >= 0))) fail(`${label}.source.pageCount must be a non-negative integer or null.`);

  if (!isPlainObject(entry.destination)) fail(`${label}.destination must be an object.`);
  if (typeof entry.destination.bucket !== 'string' || !entry.destination.bucket) fail(`${label}.destination.bucket must be a non-empty string.`);
  if (!Number.isSafeInteger(entry.destination.version) || entry.destination.version < 1) fail(`${label}.destination.version must be a positive integer.`);
  if (typeof entry.destination.prefix !== 'string' || !entry.destination.prefix.endsWith('/')) fail(`${label}.destination.prefix must be a string ending in /.`);
  if (entry.destination.manifestKey !== `${entry.destination.prefix}manifest.json`) fail(`${label}.destination.manifestKey must be prefix + manifest.json.`);

  if (!LEDGER_STATUSES.includes(entry.status)) fail(`${label}.status must be one of: ${LEDGER_STATUSES.join(', ')}.`);
  if (!Number.isSafeInteger(entry.attemptCount) || entry.attemptCount < 0) fail(`${label}.attemptCount must be a non-negative integer.`);
  if (!(entry.lastFailureStage === null || typeof entry.lastFailureStage === 'string')) fail(`${label}.lastFailureStage must be a string or null.`);
  if (!(entry.lastFailureCode === null || typeof entry.lastFailureCode === 'string')) fail(`${label}.lastFailureCode must be a string or null.`);

  if (!isPlainObject(entry.verification)) fail(`${label}.verification must be an object.`);
  if (!['pending', 'passed', 'failed'].includes(entry.verification.result)) fail(`${label}.verification.result must be pending, passed, or failed.`);
  assertTimestamp(entry.verification.timestamp, `${label}.verification.timestamp`, { nullable: true });

  assertStringArray(entry.uploadedKeys, `${label}.uploadedKeys`);
  if (entry.uploadProgress !== undefined) {
    if (!isPlainObject(entry.uploadProgress)) fail(`${label}.uploadProgress must be an object when present.`);
    for (const key of ['attemptedKeys', 'uploadedKeys', 'verifiedKeys', 'skippedKeys']) {
      if (entry.uploadProgress[key] !== undefined) assertStringArray(entry.uploadProgress[key], `${label}.uploadProgress.${key}`);
    }
    if (entry.uploadProgress.failedKey !== undefined &&
        !(entry.uploadProgress.failedKey === null || typeof entry.uploadProgress.failedKey === 'string')) {
      fail(`${label}.uploadProgress.failedKey must be a string or null.`);
    }
  }
  assertTimestamp(entry.createdAt, `${label}.createdAt`);
  assertTimestamp(entry.updatedAt, `${label}.updatedAt`);
  assertTimestamp(entry.startedAt, `${label}.startedAt`, { nullable: true });
  assertTimestamp(entry.verifiedAt, `${label}.verifiedAt`, { nullable: true });
}

export function validateLedger(ledger) {
  if (!isPlainObject(ledger)) fail('ledger must be an object.');
  if (ledger.schemaVersion !== LEDGER_SCHEMA_VERSION) fail(`schemaVersion must be ${LEDGER_SCHEMA_VERSION}.`);
  assertTimestamp(ledger.createdAt, 'createdAt');
  assertTimestamp(ledger.updatedAt, 'updatedAt');
  if (!isPlainObject(ledger.chapters)) fail('chapters must be an object keyed by chapter ID.');
  for (const [chapterId, entry] of Object.entries(ledger.chapters)) {
    validateChapterEntry(chapterId, entry);
  }
  return true;
}

export function createLedger({ now } = {}) {
  const timestamp = resolveNow(now);
  return {
    schemaVersion: LEDGER_SCHEMA_VERSION,
    createdAt: timestamp,
    updatedAt: timestamp,
    chapters: {}
  };
}

export function createChapterEntry({
  comicId, chapterId, order, title,
  sourceFilename = null,
  destination
}, { now } = {}) {
  const timestamp = resolveNow(now);
  const entry = {
    comicId,
    chapterId,
    order,
    title: title ?? '',
    source: { filename: sourceFilename, size: null, sha256: null, pageCount: null },
    destination: {
      bucket: destination?.bucket,
      version: destination?.version,
      prefix: destination?.prefix,
      manifestKey: destination?.manifestKey
    },
    status: 'pending',
    attemptCount: 0,
    lastFailureStage: null,
    lastFailureCode: null,
    verification: { result: 'pending', timestamp: null },
    uploadedKeys: [],
    uploadProgress: { attemptedKeys: [], uploadedKeys: [], verifiedKeys: [], skippedKeys: [], failedKey: null },
    createdAt: timestamp,
    updatedAt: timestamp,
    startedAt: null,
    verifiedAt: null
  };
  validateChapterEntry(chapterId, entry);
  return entry;
}

// Returns the existing entry unchanged if present, else creates a pending
// one. Callers must compare destination fields themselves if they need to
// detect a changed target for an already-tracked chapter.
export function ensureChapterEntry(ledger, fields, { now } = {}) {
  validateLedger(ledger);
  const existing = ledger.chapters[fields.chapterId];
  if (existing) return existing;
  const entry = createChapterEntry(fields, { now });
  ledger.chapters[fields.chapterId] = entry;
  ledger.updatedAt = resolveNow(now);
  return entry;
}

const IMMUTABLE_ENTRY_FIELDS = new Set(['comicId', 'chapterId', 'createdAt']);

export function transitionChapter(ledger, chapterId, status, patch = {}, { now } = {}) {
  validateLedger(ledger);
  if (!LEDGER_STATUSES.includes(status)) {
    throw new LedgerError(`Invalid ledger status: ${status}`);
  }
  const entry = ledger.chapters[chapterId];
  if (!entry) throw new LedgerError(`Unknown chapter in ledger: ${chapterId}`);
  for (const key of Object.keys(patch)) {
    if (IMMUTABLE_ENTRY_FIELDS.has(key)) {
      throw new LedgerError(`Cannot change immutable ledger field: ${key}`);
    }
  }
  const timestamp = resolveNow(now);
  Object.assign(entry, patch);
  entry.status = status;
  entry.updatedAt = timestamp;
  ledger.updatedAt = timestamp;
  validateLedger(ledger);
  return entry;
}

export async function loadLedger(ledgerPath) {
  const resolved = resolveLedgerPath(ledgerPath);
  let raw;
  try {
    raw = await fsp.readFile(resolved, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new LedgerError(`Could not read migration ledger at ${resolved}: ${error?.code || 'read error'}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new LedgerError(`Migration ledger at ${resolved} is not valid JSON; refusing to overwrite it.`);
  }
  validateLedger(parsed);
  return parsed;
}

async function atomicWriteLedger(resolvedPath, ledger) {
  const dir = path.dirname(resolvedPath);
  await fsp.mkdir(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(resolvedPath)}.tmp-${process.pid}-${randomUUID()}`);
  try {
    await fsp.writeFile(tempPath, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await fsp.rename(tempPath, resolvedPath);
  } catch (error) {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    throw new LedgerError(`Could not persist migration ledger at ${resolvedPath}: ${error?.code || 'write error'}`);
  }
}

export async function saveLedger(ledgerPath, ledger, { now } = {}) {
  const resolved = resolveLedgerPath(ledgerPath);
  ledger.updatedAt = resolveNow(now);
  validateLedger(ledger);
  await atomicWriteLedger(resolved, ledger);
  return resolved;
}

export async function loadOrCreateLedger(ledgerPath, { now } = {}) {
  const resolved = resolveLedgerPath(ledgerPath);
  const existing = await loadLedger(resolved);
  if (existing) return { ledger: existing, created: false, path: resolved };
  const ledger = createLedger({ now });
  await atomicWriteLedger(resolved, ledger);
  return { ledger, created: true, path: resolved };
}

// Create a timestamped copy of the current ledger beside it, before a batch
// mutates anything. Returns the backup path.
export async function backupLedger(ledgerPath, { now } = {}) {
  const resolved = resolveLedgerPath(ledgerPath);
  const current = await loadLedger(resolved);
  if (!current) {
    throw new LedgerError(`Cannot back up a migration ledger that does not exist: ${resolved}`);
  }
  const timestamp = resolveNow(now).replace(/[:.]/g, '-');
  const dir = path.dirname(resolved);
  const base = path.basename(resolved).replace(/\.json$/, '');
  let backupPath = path.join(dir, `${base}.${timestamp}.bak.json`);
  let suffix = 0;
  for (;;) {
    try {
      await fsp.copyFile(resolved, backupPath, fs.constants.COPYFILE_EXCL);
      return backupPath;
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw new LedgerError(`Could not create ledger backup: ${error?.code || 'copy error'}`);
      }
      suffix += 1;
      backupPath = path.join(dir, `${base}.${timestamp}-${suffix}.bak.json`);
    }
  }
}
