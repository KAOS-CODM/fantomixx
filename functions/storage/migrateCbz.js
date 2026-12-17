// Standalone, sequential CBZ migration runner (Phase 1C.1).
//
// The runner is deliberately source-agnostic: callers provide chapter
// descriptors whose `downloadToFile(destPath)` streams/copies the CBZ to a
// local temporary file. This phase ships only a local-file source factory;
// no production PocketBase source is implemented or invoked here. Storage
// is likewise injectable (the Phase 1A B2 module by default; an in-memory
// fake in tests). Chapters are processed one at a time, in the order
// supplied, with the ledger persisted after every meaningful transition.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  checkB2Connection as defaultCheckB2Connection,
  downloadB2Object as defaultDownloadB2Object,
  headB2Object as defaultHeadB2Object,
  listB2Objects as defaultListB2Objects,
  uploadB2Object as defaultUploadB2Object
} from './b2.js';
import { verifyB2Chapter } from './b2Verify.js';
import { buildB2Prefix, ingestCbzFile, inspectCbz } from './cbzIngest.js';
import {
  backupLedger,
  ensureChapterEntry,
  loadLedger,
  loadOrCreateLedger,
  resolveLedgerPath,
  saveLedger,
  transitionChapter
} from './migrationLedger.js';
import { acquireMigrationLock } from './migrationLock.js';

const defaultStorage = Object.freeze({
  checkB2Connection: defaultCheckB2Connection,
  uploadB2Object: defaultUploadB2Object,
  headB2Object: defaultHeadB2Object,
  downloadB2Object: defaultDownloadB2Object,
  listB2Objects: defaultListB2Objects
});

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export class MigrationRunnerError extends Error {
  constructor(message, code = 'MigrationFailed', details = {}) {
    super(message);
    this.name = 'MigrationRunnerError';
    this.code = code;
    Object.assign(this, details);
  }
}

function safeCode(error) {
  const raw = typeof error?.code === 'string' && error.code
    ? error.code
    : (typeof error?.name === 'string' && error.name ? error.name : 'Error');
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'Error';
}

function validateDescriptor(descriptor, position) {
  const label = `chapters[${position}]`;
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    throw new MigrationRunnerError(`${label} must be an object.`, 'InvalidChapterSource');
  }
  const { comicId, chapterId, order, title = '', sourceFilename, downloadToFile, version } = descriptor;
  if (typeof comicId !== 'string' || !SAFE_ID_PATTERN.test(comicId)) {
    throw new MigrationRunnerError(`${label}.comicId is invalid.`, 'InvalidChapterSource');
  }
  if (typeof chapterId !== 'string' || !SAFE_ID_PATTERN.test(chapterId)) {
    throw new MigrationRunnerError(`${label}.chapterId is invalid.`, 'InvalidChapterSource');
  }
  if (typeof order !== 'number' || !Number.isFinite(order)) {
    throw new MigrationRunnerError(`${label}.order must be a finite number.`, 'InvalidChapterSource');
  }
  if (typeof title !== 'string') {
    throw new MigrationRunnerError(`${label}.title must be a string.`, 'InvalidChapterSource');
  }
  if (typeof sourceFilename !== 'string' || !sourceFilename) {
    throw new MigrationRunnerError(`${label}.sourceFilename must be a non-empty string.`, 'InvalidChapterSource');
  }
  if (typeof downloadToFile !== 'function') {
    throw new MigrationRunnerError(`${label}.downloadToFile must be a function.`, 'InvalidChapterSource');
  }
  if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
    throw new MigrationRunnerError(`${label}.version must be a positive integer.`, 'InvalidChapterSource');
  }
  return { comicId, chapterId, order, title, sourceFilename, downloadToFile, version };
}

function destinationFor(descriptor, bucket, defaultVersion) {
  const version = descriptor.version === undefined ? defaultVersion : descriptor.version;
  const prefix = buildB2Prefix(descriptor.comicId, descriptor.chapterId, version);
  return {
    bucket,
    version,
    prefix,
    manifestKey: `${prefix}manifest.json`
  };
}

// A chapter source backed by a local file (synthetic fixtures in this
// phase; production PocketBase sourcing is a separate, later phase).
export function createLocalFileChapterSource({ filePath, comicId, chapterId, order, title = '', sourceFilename, version } = {}) {
  if (typeof filePath !== 'string' || !filePath) {
    throw new TypeError('createLocalFileChapterSource requires a filePath string.');
  }
  return validateDescriptor({
    comicId,
    chapterId,
    order,
    title,
    sourceFilename: sourceFilename || path.basename(filePath),
    version,
    downloadToFile: async (destPath) => {
      await fs.promises.copyFile(filePath, destPath);
    }
  }, 0);
}

function mergeUnique(...lists) {
  const out = [];
  for (const list of lists) {
    for (const item of list || []) {
      if (typeof item === 'string' && !out.includes(item)) out.push(item);
    }
  }
  return out;
}

// Run a sequential, resumable migration batch.
//
// options: { chapters (required descriptors), chapterIds (optional explicit
// selection), ledgerPath, bucket, version=1, dryRun=false, storage,
// limits, retry, sleep, tempRoot, backup=true, quiet=false }
export async function runMigration(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Migration options object is required.');
  }
  if (!Array.isArray(options.chapters) || options.chapters.length === 0) {
    throw new MigrationRunnerError('At least one chapter source descriptor is required.', 'InvalidChapterSource');
  }
  const descriptors = options.chapters.map(validateDescriptor);
  const descriptorIds = descriptors.map((d) => d.chapterId);
  if (new Set(descriptorIds).size !== descriptorIds.length) {
    throw new MigrationRunnerError('Duplicate chapterId values in the supplied chapter sources.', 'DuplicateChapterSelection');
  }

  let selected = descriptors;
  if (options.chapterIds !== undefined) {
    if (!Array.isArray(options.chapterIds) || options.chapterIds.some((id) => typeof id !== 'string' || !id)) {
      throw new MigrationRunnerError('chapterIds selection must be an array of non-empty strings.', 'InvalidChapterSelection');
    }
    if (new Set(options.chapterIds).size !== options.chapterIds.length) {
      throw new MigrationRunnerError('Duplicate chapterId values in the explicit chapter selection.', 'DuplicateChapterSelection');
    }
    const unknown = options.chapterIds.filter((id) => !descriptorIds.includes(id));
    if (unknown.length) {
      throw new MigrationRunnerError(`Selected chapterId(s) not present in the supplied sources: ${unknown.join(', ')}`, 'UnknownChapterSelection');
    }
    const byId = new Map(descriptors.map((d) => [d.chapterId, d]));
    selected = options.chapterIds.map((id) => byId.get(id));
  }

  const dryRun = options.dryRun === true;
  const ledgerPath = resolveLedgerPath(options.ledgerPath);
  const version = options.version === undefined ? 1 : options.version;
  if (!Number.isInteger(version) || version < 1) {
    throw new MigrationRunnerError('version must be a positive integer.', 'InvalidMigrationOptions');
  }
  const bucket = (options.bucket ?? process.env.B2_BUCKET ?? '').trim();
  if (!dryRun && !bucket) {
    throw new MigrationRunnerError('Destination bucket is required (options.bucket or B2_BUCKET).', 'InvalidMigrationOptions');
  }
  const log = options.quiet === true ? () => {} : (...args) => console.log(...args);

  if (dryRun) {
    const existingLedger = await loadLedger(ledgerPath);
    const planned = selected.map((descriptor) => {
      const entry = existingLedger?.chapters[descriptor.chapterId];
      return {
        chapterId: descriptor.chapterId,
        comicId: descriptor.comicId,
        order: descriptor.order,
        status: entry ? entry.status : 'pending',
        action: entry?.status === 'verified' ? 'skip-verified' : 'would-process',
        destination: destinationFor(descriptor, bucket || '(unconfigured)', version)
      };
    });
    return { dryRun: true, ledgerPath, backupPath: null, results: [], planned, stoppedEarly: false };
  }

  const storage = options.storage === undefined ? defaultStorage : options.storage;
  for (const method of ['checkB2Connection', 'uploadB2Object', 'headB2Object', 'downloadB2Object', 'listB2Objects']) {
    if (!storage || typeof storage[method] !== 'function') {
      throw new MigrationRunnerError(`storage.${method} must be a function.`, 'InvalidMigrationOptions');
    }
  }

  const lock = await acquireMigrationLock(ledgerPath);
  try {
    const { ledger } = await loadOrCreateLedger(ledgerPath);

    // Destination conflicts against already-tracked chapters abort the
    // batch before anything is processed.
    for (const descriptor of selected) {
      const existing = ledger.chapters[descriptor.chapterId];
      if (!existing) continue;
      const destination = destinationFor(descriptor, bucket, version);
      const differs = existing.comicId !== descriptor.comicId ||
        existing.destination.bucket !== destination.bucket ||
        existing.destination.version !== destination.version ||
        existing.destination.prefix !== destination.prefix ||
        existing.destination.manifestKey !== destination.manifestKey;
      if (differs) {
        throw new MigrationRunnerError(
          `Chapter ${descriptor.chapterId} is already tracked with a different comic/destination in the ledger; refusing to migrate it into a conflicting target.`,
          'DestinationConflict',
          { chapterId: descriptor.chapterId }
        );
      }
    }

    let backupPath = null;
    if (options.backup !== false && selected.length > 0) {
      backupPath = await backupLedger(ledgerPath);
    }

    for (const descriptor of selected) {
      ensureChapterEntry(ledger, {
        comicId: descriptor.comicId,
        chapterId: descriptor.chapterId,
        order: descriptor.order,
        title: descriptor.title,
        sourceFilename: descriptor.sourceFilename,
        destination: destinationFor(descriptor, bucket, version)
      });
    }
    await saveLedger(ledgerPath, ledger);

    const results = [];
    let stoppedEarly = false;

    for (const descriptor of selected) {
      const entry = ledger.chapters[descriptor.chapterId];
      if (entry.status === 'verified') {
        log(`[order ${descriptor.order}] ${descriptor.chapterId}: already verified, skipping`);
        results.push({ chapterId: descriptor.chapterId, order: descriptor.order, status: 'verified', skipped: true });
        continue;
      }

      const destination = entry.destination;
      const workDir = await fsp.mkdtemp(path.join(options.tempRoot || os.tmpdir(), 'fantomixx-migrate-'));
      let phase = 'downloading';
      try {
        const startedAt = entry.startedAt ?? new Date().toISOString();
        transitionChapter(ledger, descriptor.chapterId, 'downloading', {
          attemptCount: entry.attemptCount + 1,
          startedAt,
          uploadProgress: { attemptedKeys: [], uploadedKeys: [], verifiedKeys: [], skippedKeys: [], failedKey: null }
        });
        await saveLedger(ledgerPath, ledger);
        log(`[order ${descriptor.order}] ${descriptor.chapterId}: downloading (attempt ${entry.attemptCount})`);

        const sourcePath = path.join(workDir, 'source.cbz');
        await descriptor.downloadToFile(sourcePath);

        phase = 'inspected';
        const inspection = await inspectCbz(sourcePath, { limits: options.limits, tempRoot: workDir });
        transitionChapter(ledger, descriptor.chapterId, 'inspected', {
          source: {
            filename: descriptor.sourceFilename,
            size: inspection.archive.size,
            sha256: inspection.archive.sha256,
            pageCount: inspection.archive.imageCount
          }
        });
        await saveLedger(ledgerPath, ledger);
        log(`[order ${descriptor.order}] ${descriptor.chapterId}: inspected (${inspection.archive.imageCount} pages)`);

        phase = 'uploading';
        transitionChapter(ledger, descriptor.chapterId, 'uploading', {});
        await saveLedger(ledgerPath, ledger);
        const ingestResult = await ingestCbzFile({
          filePath: sourcePath,
          comicId: descriptor.comicId,
          chapterId: descriptor.chapterId,
          version: destination.version,
          limits: options.limits,
          retry: options.retry,
          sleep: options.sleep,
          resume: true,
          storage,
          tempRoot: workDir
        });
        transitionChapter(ledger, descriptor.chapterId, 'uploaded', {
          uploadedKeys: [...ingestResult.objectKeys],
          uploadProgress: {
            attemptedKeys: [...ingestResult.attemptedKeys],
            uploadedKeys: [...ingestResult.uploadedKeys],
            verifiedKeys: [...ingestResult.verifiedKeys],
            skippedKeys: [...ingestResult.skippedKeys],
            failedKey: null
          },
          lastFailureStage: null,
          lastFailureCode: null
        });
        await saveLedger(ledgerPath, ledger);
        log(`[order ${descriptor.order}] ${descriptor.chapterId}: uploaded (${ingestResult.objectKeys.length} objects), verifying`);

        phase = 'verification';
        await verifyB2Chapter({ storage, manifest: ingestResult.manifest });
        const verifiedAt = new Date().toISOString();
        transitionChapter(ledger, descriptor.chapterId, 'verified', {
          verification: { result: 'passed', timestamp: verifiedAt },
          verifiedAt
        }, { now: verifiedAt });
        await saveLedger(ledgerPath, ledger);
        log(`[order ${descriptor.order}] ${descriptor.chapterId}: verified`);
        results.push({ chapterId: descriptor.chapterId, order: descriptor.order, status: 'verified', skipped: false });
      } catch (error) {
        const code = safeCode(error);
        const failureStage = phase === 'verification'
          ? 'verification'
          : (typeof error?.stage === 'string' && error.stage ? error.stage : phase);
        const failedAt = new Date().toISOString();
        const mergedUploadedKeys = mergeUnique(
          entry.uploadedKeys,
          Array.isArray(error?.verifiedKeys) ? error.verifiedKeys : [],
          Array.isArray(error?.uploadedKeys) ? error.uploadedKeys : []
        );
        try {
          transitionChapter(ledger, descriptor.chapterId, 'failed', {
            lastFailureStage: failureStage,
            lastFailureCode: code,
            uploadedKeys: mergedUploadedKeys,
            uploadProgress: {
              attemptedKeys: [...(error?.attemptedKeys || [])],
              uploadedKeys: [...(error?.uploadedKeys || [])],
              verifiedKeys: [...(error?.verifiedKeys || [])],
              skippedKeys: [...(error?.skippedKeys || [])],
              failedKey: typeof error?.failedKey === 'string' ? error.failedKey : null
            },
            ...(phase === 'verification'
              ? { verification: { result: 'failed', timestamp: failedAt } }
              : {})
          }, { now: failedAt });
          await saveLedger(ledgerPath, ledger);
        } catch {
          // Ledger persistence failure is fatal to the batch; surface the
          // original chapter failure if recording it is impossible.
          stoppedEarly = true;
          results.push({ chapterId: descriptor.chapterId, order: descriptor.order, status: 'failed', stage: failureStage, code, ledgerPersistFailed: true });
          break;
        }
        log(`[order ${descriptor.order}] ${descriptor.chapterId}: FAILED stage=${failureStage} code=${code}`);
        results.push({ chapterId: descriptor.chapterId, order: descriptor.order, status: 'failed', stage: failureStage, code });
        stoppedEarly = true;
        break;
      } finally {
        await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    return {
      dryRun: false,
      ledgerPath,
      backupPath,
      results,
      stoppedEarly,
      verifiedCount: results.filter((r) => r.status === 'verified').length,
      failed: results.find((r) => r.status === 'failed') || null
    };
  } finally {
    await lock.release().catch(() => {});
  }
}
