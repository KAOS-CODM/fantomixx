// Small bounded cache for fully validated B2 chapter manifests.
//
// A manifest is immutable for a given chapter/version, but the reader requests
// it once per page. This cache keeps the validated projection per identity so
// a chapter load performs one B2 manifest retrieval instead of N+1.
//
// Safety properties:
// - The key must encode the complete identity (chapter, version, manifest key,
//   source record revision, page count); callers build it with
//   buildManifestCacheKey.
// - Entries expire after ttlMs, and the cache is bounded (LRU).
// - Only fulfilled loads are stored; failures are never cached.
// - Concurrent loads for one key share a single in-flight promise.
// - Values are shared by reference and must be treated as read-only.

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 50;

function assertKey(key) {
  if (typeof key !== 'string' || !key) {
    throw new TypeError('Manifest cache key must be a non-empty string.');
  }
  return key;
}

export function buildManifestCacheKey({
  chapterId,
  version,
  manifestKey,
  chapterUpdated = '',
  pageCount = 0
} = {}) {
  if (typeof chapterId !== 'string' || !chapterId) {
    throw new TypeError('chapterId must be a non-empty string.');
  }
  if (!Number.isInteger(version) || version < 1) {
    throw new TypeError('version must be a positive integer.');
  }
  if (typeof manifestKey !== 'string' || !manifestKey) {
    throw new TypeError('manifestKey must be a non-empty string.');
  }
  const revision = typeof chapterUpdated === 'string' ? chapterUpdated : '';
  const pages = Number.isSafeInteger(pageCount) && pageCount > 0 ? pageCount : 0;
  // The manifest key already contains comic/chapter/version; the remaining
  // fields make a changed PocketBase record or projection a different entry.
  return [chapterId, `v${version}`, manifestKey, revision, `p${pages}`].join('|');
}

export function createManifestCache(options = {}) {
  const {
    ttlMs = DEFAULT_TTL_MS,
    maxEntries = DEFAULT_MAX_ENTRIES,
    now = Date.now
  } = options;
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError('ttlMs must be a positive finite number.');
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new TypeError('maxEntries must be a positive integer.');
  }
  if (typeof now !== 'function') {
    throw new TypeError('now must be a function.');
  }

  const entries = new Map(); // key -> { value, expiresAt }, oldest first
  const inFlight = new Map(); // key -> Promise
  const stats = { hits: 0, misses: 0, loads: 0, failures: 0, evictions: 0, expirations: 0 };

  function pruneExpired() {
    const current = now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= current) {
        entries.delete(key);
        stats.expirations += 1;
      }
    }
  }

  async function get(rawKey, loader) {
    const key = assertKey(rawKey);
    if (typeof loader !== 'function') {
      throw new TypeError('A loader function is required.');
    }
    pruneExpired();

    const cached = entries.get(key);
    if (cached) {
      // Refresh LRU position.
      entries.delete(key);
      entries.set(key, cached);
      stats.hits += 1;
      return cached.value;
    }
    if (inFlight.has(key)) {
      stats.hits += 1;
      return inFlight.get(key);
    }

    stats.misses += 1;
    const promise = (async () => {
      stats.loads += 1;
      const value = await loader();
      entries.delete(key);
      entries.set(key, { value, expiresAt: now() + ttlMs });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        entries.delete(oldest);
        stats.evictions += 1;
      }
      return value;
    })();
    inFlight.set(key, promise);
    try {
      return await promise;
    } catch (error) {
      stats.failures += 1;
      throw error;
    } finally {
      inFlight.delete(key);
    }
  }

  return {
    get,
    delete(key) { return entries.delete(assertKey(key)); },
    clear() { entries.clear(); },
    get size() { return entries.size; },
    get inFlightCount() { return inFlight.size; },
    stats
  };
}
