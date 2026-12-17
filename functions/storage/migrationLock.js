// Exclusive single-runner lock for the local B2 migration.
//
// The lock is an O_EXCL-created file beside the ledger containing the
// holder's PID and start timestamp. It is never stolen automatically: a
// second process refuses to run while a lock file exists, and removing a
// stale lock requires an operator to inspect it and explicitly confirm the
// exact PID recorded inside (see recoverStaleMigrationLock).
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { resolveLedgerPath } from './migrationLedger.js';

export class MigrationLockError extends Error {
  constructor(message, code = 'MigrationLockHeld', details = {}) {
    super(message);
    this.name = 'MigrationLockError';
    this.code = code;
    Object.assign(this, details);
  }
}

export function lockPathForLedger(ledgerPath) {
  return `${resolveLedgerPath(ledgerPath)}.lock`;
}

function pidIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but is owned by someone else.
    return error?.code === 'EPERM';
  }
}

async function readLockFile(lockPath) {
  let raw;
  try {
    raw = await fsp.readFile(lockPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new MigrationLockError(`Could not read migration lock at ${lockPath}: ${error?.code || 'read error'}`, 'MigrationLockUnreadable');
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
    return {
      pid: Number.isSafeInteger(parsed.pid) ? parsed.pid : null,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
      token: typeof parsed.token === 'string' ? parsed.token : null,
      ledgerPath: typeof parsed.ledgerPath === 'string' ? parsed.ledgerPath : null
    };
  } catch {
    return { pid: null, startedAt: null, token: null, ledgerPath: null, malformed: true };
  }
}

export async function inspectMigrationLock(ledgerPath) {
  const lockPath = lockPathForLedger(ledgerPath);
  const info = await readLockFile(lockPath);
  if (!info) return { exists: false, lockPath, pid: null, startedAt: null, pidAlive: false, malformed: false };
  return {
    exists: true,
    lockPath,
    pid: info.pid,
    startedAt: info.startedAt,
    pidAlive: info.pid !== null ? pidIsAlive(info.pid) : false,
    malformed: Boolean(info.malformed)
  };
}

// Acquire the lock with O_EXCL semantics. On contention, throws
// MigrationLockError (code MigrationLockHeld) carrying the holder's pid and
// startedAt. The returned handle's release() removes the file only if it
// still contains this holder's token.
export async function acquireMigrationLock(ledgerPath, { now } = {}) {
  const resolvedLedger = resolveLedgerPath(ledgerPath);
  const lockPath = lockPathForLedger(resolvedLedger);
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const startedAt = (now instanceof Date ? now : new Date(now ?? Date.now())).toISOString();
  const payload = JSON.stringify({ pid: process.pid, startedAt, token, ledgerPath: resolvedLedger }, null, 2);
  let handle;
  try {
    handle = await fsp.open(lockPath, 'wx');
  } catch (error) {
    if (error?.code === 'EEXIST') {
      const existing = await inspectMigrationLock(resolvedLedger).catch(() => null);
      throw new MigrationLockError(
        `Another migration process appears to hold the lock (${lockPath}). Refusing to steal it. ` +
        'Inspect it with inspectMigrationLock(), and only after confirming the holder is stopped, ' +
        'recover it explicitly via recoverStaleMigrationLock(ledgerPath, { confirmedPid }). ' +
        'See the recovery procedure in functions/storage/migrationLock.js.',
        'MigrationLockHeld',
        { lockPath, pid: existing?.pid ?? null, startedAt: existing?.startedAt ?? null, pidAlive: existing?.pidAlive ?? null }
      );
    }
    throw new MigrationLockError(`Could not acquire migration lock at ${lockPath}: ${error?.code || 'open error'}`, 'MigrationLockError');
  }
  try {
    await handle.writeFile(payload);
    await handle.sync().catch(() => {});
  } catch (error) {
    await handle.close().catch(() => {});
    await fsp.rm(lockPath, { force: true }).catch(() => {});
    throw new MigrationLockError(`Could not write migration lock at ${lockPath}: ${error?.code || 'write error'}`, 'MigrationLockError');
  }

  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    try { await handle.close(); } catch { /* already closed */ }
    try {
      const current = await readLockFile(lockPath);
      if (current && current.token === token) {
        await fsp.rm(lockPath, { force: true });
      }
    } catch { /* best effort: a leftover lock is recoverable manually */ }
  };
  return { lockPath, pid: process.pid, startedAt, token, release };
}

// Explicit, operator-driven stale-lock recovery. This is intentionally NOT
// automatic: the caller must confirm the exact PID recorded in the lock, and
// recovery is refused while that PID is alive. A PID that cannot be proven
// alive is never, by itself, treated as permission to steal a lock in any
// other code path — this function exists solely for manual recovery after
// human inspection.
export async function recoverStaleMigrationLock(ledgerPath, { confirmedPid } = {}) {
  const resolvedLedger = resolveLedgerPath(ledgerPath);
  const lockPath = lockPathForLedger(resolvedLedger);
  const info = await inspectMigrationLock(resolvedLedger);
  if (!info.exists) {
    throw new MigrationLockError(`No migration lock exists at ${lockPath}; nothing to recover.`, 'MigrationLockNotFound', { lockPath });
  }
  if (info.malformed || info.pid === null) {
    throw new MigrationLockError(
      `Migration lock at ${lockPath} is malformed and cannot be recovered automatically. Inspect it manually, confirm no migration is running, then delete it explicitly.`,
      'MigrationLockMalformed',
      { lockPath }
    );
  }
  if (confirmedPid !== info.pid) {
    throw new MigrationLockError(
      'Refusing stale-lock recovery: confirmedPid does not match the PID recorded in the lock. Inspect the lock and retry with the exact PID.',
      'MigrationLockRecoveryRefused',
      { lockPath, pid: info.pid, startedAt: info.startedAt, pidAlive: info.pidAlive }
    );
  }
  if (info.pidAlive) {
    throw new MigrationLockError(
      'Refusing stale-lock recovery: the PID recorded in the lock is still alive. Stop that process first if it is truly abandoned.',
      'MigrationLockHeld',
      { lockPath, pid: info.pid, startedAt: info.startedAt, pidAlive: true }
    );
  }
  await fsp.rm(lockPath, { force: true });
  return { lockPath, removedPid: info.pid, startedAt: info.startedAt };
}
