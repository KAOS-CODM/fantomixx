/**
 * Session media cache for the Fantomixx reader (R3).
 *
 * Keeps verified chapter page images in IndexedDB for the duration of the
 * current page-load session, so already loaded pages stay readable during a
 * temporary network loss. This is deliberately NOT a permanent offline
 * download feature:
 *
 * - The session token lives only in memory and is regenerated on every page
 *   load. Records written by an earlier session are never treated as hits and
 *   are cleaned up safely.
 * - Only pages whose bytes match the chapter manifest's SHA-256 are stored.
 * - At most two background page fetches run at once; visible pages are
 *   prioritized. Switching chapters aborts outstanding work.
 * - Quota pressure evicts whole chapter groups (least recently used), never
 *   individual pages of the active chapter.
 *
 * Exposed as `window.FantomixxSessionCache`; it has no other dependencies.
 */
(() => {
  "use strict";

  const DB_NAME = "fantomixx-session-media-v1";
  const DB_VERSION = 1;
  const PAGE_STORE = "pages";
  const CHAPTER_STORE = "chapters";
  const PAGE_GROUP_INDEX = "byGroup";
  const PAGE_SESSION_INDEX = "bySession";
  const CHAPTER_SESSION_INDEX = "bySession";
  const CHAPTER_USED_INDEX = "byLastUsed";

  const MAX_CONCURRENT_FETCHES = 2;
  const QUOTA_SAFETY_MARGIN_BYTES = 2 * 1024 * 1024;
  const RECORD_OVERHEAD_BYTES = 1024;
  const NEARBY_PAGE_RADIUS = 2;

  const PRIORITIES = Object.freeze({ visible: 0, nearby: 1, background: 2 });
  const SHA256_HEX = /^[a-f0-9]{64}$/;

  class SessionCacheError extends Error {
    constructor(code, message, options = {}) {
      super(message, options.cause ? { cause: options.cause } : undefined);
      this.name = "SessionCacheError";
      this.code = code;
    }
  }

  function cacheError(code, message, cause) {
    return new SessionCacheError(code, message, cause ? { cause } : {});
  }

  function isAbortError(error) {
    return error?.name === "AbortError" || error?.code === "Aborted" || error?.code === 20;
  }

  function isQuotaError(error) {
    return error?.name === "QuotaExceededError" ||
      error?.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      error?.code === "QuotaExceededError" ||
      error?.code === 22 ||
      error?.code === 1014;
  }

  function normalizePriority(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    return Object.prototype.hasOwnProperty.call(PRIORITIES, value) ? PRIORITIES[value] : PRIORITIES.nearby;
  }

  // Accepts a bare hex digest or an ETag such as `"<sha256>"` / `W/"<sha256>"`.
  function normalizeHash(value) {
    if (typeof value !== "string") return null;
    const hex = value.trim().replace(/^W\//, "").replace(/^"|"$/g, "").toLowerCase();
    return SHA256_HEX.test(hex) ? hex : null;
  }

  function generateSessionToken(cryptoImpl) {
    try {
      if (typeof cryptoImpl?.randomUUID === "function") return cryptoImpl.randomUUID();
      if (typeof cryptoImpl?.getRandomValues === "function") {
        const bytes = cryptoImpl.getRandomValues(new Uint8Array(16));
        return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      }
    } catch {
      // Fall through to a non-cryptographic token: it only scopes cache
      // records to this page load, it is never a security boundary.
    }
    return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  // One token per page load, shared by every cache instance of this document.
  const pageLoadSessionToken = generateSessionToken(globalThis.crypto);

  async function sha256Hex(blob, cryptoImpl) {
    const subtle = cryptoImpl?.subtle;
    if (!subtle || typeof subtle.digest !== "function") {
      throw cacheError("CryptoUnavailable", "Web Crypto SHA-256 is not available in this browser.");
    }
    if (!blob || typeof blob.arrayBuffer !== "function") {
      throw cacheError("IntegrityError", "The cached page is not a readable Blob.");
    }
    let buffer;
    try {
      buffer = await blob.arrayBuffer();
    } catch (error) {
      throw cacheError("IntegrityError", "The page image could not be read for verification.", error);
    }
    const digest = await subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function openDatabase(indexedDBImpl) {
    return new Promise((resolve, reject) => {
      let request;
      try {
        request = indexedDBImpl.open(DB_NAME, DB_VERSION);
      } catch (error) {
        reject(cacheError("StorageUnavailable", "IndexedDB could not be opened.", error));
        return;
      }
      let settled = false;
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(PAGE_STORE)) {
          const pages = db.createObjectStore(PAGE_STORE, { keyPath: "key" });
          pages.createIndex(PAGE_GROUP_INDEX, "groupKey", { unique: false });
          pages.createIndex(PAGE_SESSION_INDEX, "sessionToken", { unique: false });
        }
        if (!db.objectStoreNames.contains(CHAPTER_STORE)) {
          const chapters = db.createObjectStore(CHAPTER_STORE, { keyPath: "groupKey" });
          chapters.createIndex(CHAPTER_SESSION_INDEX, "sessionToken", { unique: false });
          chapters.createIndex(CHAPTER_USED_INDEX, "lastUsedAt", { unique: false });
        }
      };
      request.onsuccess = () => {
        if (settled) {
          try { request.result.close(); } catch { /* already closing */ }
          return;
        }
        settled = true;
        resolve(request.result);
      };
      request.onerror = () => {
        if (settled) return;
        settled = true;
        reject(cacheError("StorageUnavailable", "IndexedDB could not be opened.", request.error));
      };
      request.onblocked = () => {
        if (settled) return;
        settled = true;
        reject(cacheError("StorageBlocked", "IndexedDB is blocked by another open reader."));
      };
    });
  }

  function transactionComplete(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || cacheError("StorageFailed", "The storage transaction failed."));
      tx.onabort = () => reject(tx.error || cacheError("StorageFailed", "The storage transaction was aborted."));
    });
  }

  function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || cacheError("StorageFailed", "The storage request failed."));
    });
  }

  class SessionMediaCache {
    constructor(db, options = {}) {
      this.db = db;
      this.indexedDB = options.indexedDB || globalThis.indexedDB;
      this.fetchImpl = options.fetch || globalThis.fetch?.bind(globalThis);
      this.cryptoImpl = options.crypto || globalThis.crypto;
      this.urlApi = options.URL || globalThis.URL;
      this.navigatorRef = options.navigator || globalThis.navigator;
      this.keyRange = options.IDBKeyRange || globalThis.IDBKeyRange;
      this.sessionToken = options.sessionToken || pageLoadSessionToken;

      this.activeChapter = null;
      this.chapterGeneration = 0;
      this.queue = [];
      this.activeRequests = 0;
      this.requestSequence = 0;
      this.pageRecords = new Map(); // page index -> { promise, settled, ok, wantUrl }
      this.failedPages = new Map(); // page index -> error
      this.objectUrls = new Map(); // page index -> object URL
      this.cachedPages = new Set(); // page indices with a current-session record
      this.networkBlocked = false;
      this.cachingStopped = false;
      this.quotaBlocked = false;
      this.disposed = false;
      this.cleanupPromise = null;
    }

    // --- Chapter lifecycle ---------------------------------------------------

    beginChapter(config = {}) {
      const { comicId, chapterId, version = 1, pages, onProgress, onUnavailable } = config;
      if (typeof comicId !== "string" || !comicId) throw new TypeError("comicId must be a non-empty string.");
      if (typeof chapterId !== "string" || !chapterId) throw new TypeError("chapterId must be a non-empty string.");
      if (!Number.isInteger(version) || version < 1) throw new TypeError("version must be a positive integer.");
      if (!Array.isArray(pages) || pages.length === 0) throw new TypeError("pages must be a non-empty array.");

      this.abortChapter();

      const pageMap = new Map();
      pages.forEach((page, position) => {
        const index = Number.isInteger(page?.index) ? page.index : position;
        const hasManifestHash = page?.sha256 !== undefined && page?.sha256 !== null;
        pageMap.set(index, {
          index,
          pageUrl: typeof page?.pageUrl === "string" ? page.pageUrl : "",
          sha256: normalizeHash(page?.sha256),
          hasManifestHash,
          size: Number.isSafeInteger(page?.size) && page.size > 0 ? page.size : null,
          contentType: typeof page?.contentType === "string" ? page.contentType : ""
        });
      });
      if (!pageMap.size) throw new TypeError("pages must contain at least one page.");

      const chapter = {
        comicId,
        chapterId,
        version,
        groupKey: `${comicId}/${chapterId}/v${version}`,
        pageCount: pageMap.size,
        pages: pageMap,
        generation: ++this.chapterGeneration,
        controller: new AbortController(),
        aborted: false,
        onProgress: typeof onProgress === "function" ? onProgress : null,
        onUnavailable: typeof onUnavailable === "function" ? onUnavailable : null
      };

      this.activeChapter = chapter;
      this.networkBlocked = false;
      this.cachingStopped = false;
      this.quotaBlocked = false;
      this.pageRecords = new Map();
      this.failedPages = new Map();
      this.objectUrls = new Map();
      this.cachedPages = new Set();

      this.touchChapter(chapter).catch(() => {});
      this.refreshCompleteness(chapter).catch(() => {});
    }

    abortChapter() {
      const chapter = this.activeChapter;
      if (!chapter) return;
      chapter.aborted = true;
      try { chapter.controller.abort(); } catch { /* already aborted */ }
      for (const entry of this.queue) {
        entry.reject(cacheError("Aborted", "Chapter caching was aborted."));
      }
      this.queue = [];
      this.revokeAllObjectUrls();
      this.pageRecords = new Map();
      this.failedPages = new Map();
      this.cachedPages = new Set();
      this.activeChapter = null;
    }

    dispose() {
      if (this.disposed) return;
      this.abortChapter();
      this.disposed = true;
      try { this.db.close(); } catch { /* already closed */ }
    }

    get activeChapterKey() {
      return this.activeChapter?.groupKey || null;
    }

    // --- Page requests -------------------------------------------------------

    /**
     * Request a page. The returned promise resolves with
     * `{ fromCache, cached, getObjectUrl? }`; `getObjectUrl()` creates (and
     * reuses) an object URL only when the caller actually needs to display it.
     * Priority is `visible`, `nearby`, or `background` (or a number).
     */
    requestPage(index, options = {}) {
      const chapter = this.activeChapter;
      if (!chapter || chapter.aborted || this.disposed) {
        return Promise.reject(cacheError("NoChapter", "No active chapter is being cached."));
      }
      const pageIndex = Number(index);
      if (!chapter.pages.has(pageIndex)) {
        return Promise.reject(new RangeError(`Page index ${index} is not part of the active chapter.`));
      }
      const priority = normalizePriority(options.priority);
      const wantUrl = options.wantUrl !== false;

      const existing = this.pageRecords.get(pageIndex);
      if (existing) {
        if (wantUrl) existing.wantUrl = true;
        this.promote(pageIndex, priority);
        return existing.promise;
      }

      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      const record = {
        index: pageIndex,
        priority,
        sequence: this.requestSequence++,
        wantUrl,
        settled: false,
        ok: false,
        promise,
        resolve,
        reject
      };
      this.pageRecords.set(pageIndex, record);
      this.queue.push(record);
      this.pump();
      return promise;
    }

    /** Queue every remaining page of the active chapter in canonical order. */
    prefetchChapter() {
      const chapter = this.activeChapter;
      if (!chapter) return;
      const indices = [...chapter.pages.keys()].sort((a, b) => a - b);
      for (const index of indices) {
        if (this.failedPages.has(index)) continue;
        this.requestPage(index, { priority: "background", wantUrl: false }).catch(() => {});
      }
    }

    /** Resume paused background work after connectivity returns. */
    resumeBackground() {
      if (this.networkBlocked) {
        this.networkBlocked = false;
        this.pump();
      }
    }

    /**
     * Drop a page that was stored but cannot be displayed (for example an
     * undecodable image), so the next retry fetches and verifies it again.
     */
    async invalidatePage(index) {
      const chapter = this.activeChapter;
      if (!chapter) return;
      const pageIndex = Number(index);
      const existing = this.pageRecords.get(pageIndex);
      if (existing && !existing.settled) return;
      this.pageRecords.delete(pageIndex);
      this.failedPages.delete(pageIndex);
      this.cachedPages.delete(pageIndex);
      this.revokeObjectUrl(pageIndex);
      await this.deletePageRecord(this.pageKey(chapter, pageIndex));
      this.emitProgress(chapter);
    }

    /** Forget a failed page and fetch it again at visible priority. */
    retryPage(index) {
      const pageIndex = Number(index);
      this.failedPages.delete(pageIndex);
      const existing = this.pageRecords.get(pageIndex);
      if (existing) {
        this.pageRecords.delete(pageIndex);
        if (existing.settled && existing.ok) return existing.promise;
      }
      this.revokeObjectUrl(pageIndex);
      return this.requestPage(pageIndex, { priority: "visible" });
    }

    pageState(index) {
      const pageIndex = Number(index);
      if (this.cachedPages.has(pageIndex)) return "cached";
      if (this.failedPages.has(pageIndex)) return "failed";
      const record = this.pageRecords.get(pageIndex);
      if (record) return record.settled ? (record.ok ? "cached" : "failed") : "loading";
      return "pending";
    }

    getCompleteness() {
      const total = this.activeChapter?.pageCount || 0;
      const cached = Math.min(this.cachedPages.size, total);
      return { cached, total, complete: total > 0 && cached === total };
    }

    promote(index, priority) {
      const pageIndex = Number(index);
      const rank = normalizePriority(priority);
      const queued = this.queue.find((entry) => entry.index === pageIndex);
      if (queued && rank < queued.priority) queued.priority = rank;
      if (rank <= PRIORITIES.visible) {
        for (let offset = -NEARBY_PAGE_RADIUS; offset <= NEARBY_PAGE_RADIUS; offset += 1) {
          if (offset === 0) continue;
          const nearby = this.queue.find(
            (entry) => entry.index === pageIndex + offset && entry.priority === PRIORITIES.background
          );
          if (nearby) nearby.priority = PRIORITIES.nearby;
        }
      }
    }

    pump() {
      const chapter = this.activeChapter;
      if (!chapter || chapter.aborted || this.disposed) return;
      while (this.activeRequests < MAX_CONCURRENT_FETCHES && this.queue.length) {
        const candidates = this.queue.filter(
          (entry) => !(this.networkBlocked && entry.priority >= PRIORITIES.background)
        );
        if (!candidates.length) return;
        candidates.sort((a, b) => a.priority - b.priority || a.sequence - b.sequence);
        const entry = candidates[0];
        this.queue = this.queue.filter((candidate) => candidate !== entry);
        this.activeRequests += 1;
        this.runRequest(entry, chapter)
          .catch(() => {})
          .finally(() => {
            this.activeRequests -= 1;
            this.pump();
          });
      }
    }

    assertCurrent(chapter) {
      if (this.disposed || chapter.aborted || this.activeChapter !== chapter) {
        throw cacheError("Aborted", "Chapter caching was aborted.");
      }
    }

    async runRequest(entry, chapter) {
      try {
        const cached = await this.findCachedPage(entry.index, chapter);
        this.assertCurrent(chapter);
        if (cached) {
          this.cachedPages.add(entry.index);
          this.finishRecord(entry, true);
          entry.resolve(this.pageResult(entry.index, cached.blob, {
            fromCache: true,
            cached: true,
            wantUrl: entry.wantUrl
          }));
          this.emitProgress(chapter);
          return;
        }

        const downloaded = await this.fetchPage(entry.index, chapter);
        this.assertCurrent(chapter);
        let stored = false;
        if (downloaded.verified) {
          stored = await this.storePage(entry.index, chapter, downloaded);
          this.assertCurrent(chapter);
          if (stored) this.cachedPages.add(entry.index);
        }
        this.networkBlocked = false;
        this.finishRecord(entry, true);
        entry.resolve(this.pageResult(entry.index, downloaded.blob, {
          fromCache: false,
          cached: stored,
          wantUrl: entry.wantUrl
        }));
        this.emitProgress(chapter);
      } catch (error) {
        this.finishRecord(entry, false);
        if (isAbortError(error)) {
          entry.reject(cacheError("Aborted", "Chapter caching was aborted."));
          return;
        }
        if (error?.code === "NetworkError") this.networkBlocked = true;
        if (error?.code === "QuotaExceeded") this.quotaBlocked = true;
        this.failedPages.set(entry.index, error);
        entry.reject(error);
      }
    }

    finishRecord(entry, ok) {
      entry.settled = true;
      entry.ok = ok;
      const record = this.pageRecords.get(entry.index);
      // Background-only requests do not keep a resolved Blob alive; a later
      // visible request re-reads the verified record from IndexedDB.
      if (record === entry && !entry.wantUrl && ok) this.pageRecords.delete(entry.index);
    }

    pageResult(index, blob, { fromCache, cached, wantUrl }) {
      return {
        fromCache,
        cached,
        getObjectUrl: wantUrl ? () => this.objectUrlFor(index, blob) : undefined
      };
    }

    // --- Cache reads and writes ---------------------------------------------

    pageKey(chapter, index) {
      return `${chapter.groupKey}/${index}`;
    }

    async findCachedPage(index, chapter) {
      const key = this.pageKey(chapter, index);
      let record;
      try {
        const tx = this.db.transaction([PAGE_STORE], "readonly");
        record = await requestResult(tx.objectStore(PAGE_STORE).get(key));
      } catch {
        return null;
      }
      if (!record) return null;

      const page = chapter.pages.get(index);
      const invalid = record.sessionToken !== this.sessionToken ||
        record.groupKey !== chapter.groupKey ||
        record.pageIndex !== index ||
        !record.blob ||
        (page.sha256 && record.sha256 !== page.sha256);
      if (invalid) {
        this.cachedPages.delete(index);
        await this.deletePageRecord(key);
        return null;
      }

      let actual;
      try {
        actual = await sha256Hex(record.blob, this.cryptoImpl);
      } catch {
        this.cachedPages.delete(index);
        await this.deletePageRecord(key);
        return null;
      }
      if (actual !== record.sha256) {
        this.cachedPages.delete(index);
        await this.deletePageRecord(key);
        return null;
      }
      if (page.size && record.blob.size !== page.size) {
        this.cachedPages.delete(index);
        await this.deletePageRecord(key);
        return null;
      }
      return record;
    }

    async fetchPage(index, chapter) {
      const page = chapter.pages.get(index);
      if (!page.pageUrl) {
        throw cacheError("InvalidPage", `Page ${index + 1} has no media URL.`);
      }
      let response;
      try {
        response = await this.fetchImpl(page.pageUrl, {
          cache: "no-store",
          credentials: "same-origin",
          signal: chapter.controller.signal
        });
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw cacheError("NetworkError", `Page ${index + 1} could not be fetched.`, error);
      }
      if (!response || !response.ok) {
        throw cacheError("HttpError", `Page ${index + 1} request failed (${response?.status ?? "no response"}).`);
      }

      let blob;
      try {
        blob = await response.blob();
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw cacheError("NetworkError", `Page ${index + 1} could not be read.`, error);
      }

      let expected = null;
      if (page.hasManifestHash) {
        if (!page.sha256) {
          throw cacheError("IntegrityError", `Page ${index + 1} has an invalid manifest SHA-256.`);
        }
        expected = page.sha256;
      } else {
        // Older backend projections omit sha256; the page response ETag is
        // set from the manifest hash, so it can still prove the bytes.
        expected = normalizeHash(response.headers?.get?.("etag"));
      }

      if (!expected) {
        // Without a trusted digest the bytes may be displayed but never
        // stored, so the reader never claims they are available offline.
        return { blob, verified: false, sha256: null };
      }
      if (page.size && blob.size !== page.size) {
        throw cacheError("IntegrityError", `Page ${index + 1} size does not match the manifest.`);
      }
      const actual = await sha256Hex(blob, this.cryptoImpl);
      if (actual !== expected) {
        throw cacheError("IntegrityError", `Page ${index + 1} failed SHA-256 verification.`);
      }
      return { blob, verified: true, sha256: expected };
    }

    async storePage(index, chapter, downloaded) {
      if (!downloaded.verified || !downloaded.sha256) return false;
      const page = chapter.pages.get(index);
      const record = {
        key: this.pageKey(chapter, index),
        groupKey: chapter.groupKey,
        comicId: chapter.comicId,
        chapterId: chapter.chapterId,
        version: chapter.version,
        pageIndex: index,
        sessionToken: this.sessionToken,
        sha256: downloaded.sha256,
        size: downloaded.blob.size,
        contentType: page.contentType || downloaded.blob.type || "",
        blob: downloaded.blob,
        cachedAt: Date.now(),
        lastUsedAt: Date.now()
      };

      const allowed = await this.ensureSpace(record.size + RECORD_OVERHEAD_BYTES);
      if (!allowed) return false;
      try {
        await this.writePageRecord(record, chapter);
        return true;
      } catch (error) {
        if (!isQuotaError(error)) {
          if (error?.code === "QuotaExceeded") this.quotaBlocked = true;
          return false;
        }
        this.quotaBlocked = true;
        const freed = await this.evictForQuota(record.size + RECORD_OVERHEAD_BYTES);
        if (!freed) {
          this.cachingStopped = true;
          return false;
        }
        try {
          await this.writePageRecord(record, chapter);
          return true;
        } catch {
          this.cachingStopped = true;
          return false;
        }
      }
    }

    async writePageRecord(record, chapter) {
      let tx;
      try {
        tx = this.db.transaction([PAGE_STORE, CHAPTER_STORE], "readwrite");
        const completion = transactionComplete(tx);
        tx.objectStore(PAGE_STORE).put(record);
        tx.objectStore(CHAPTER_STORE).put({
          groupKey: chapter.groupKey,
          comicId: chapter.comicId,
          chapterId: chapter.chapterId,
          version: chapter.version,
          sessionToken: this.sessionToken,
          pageCount: chapter.pageCount,
          lastUsedAt: Date.now()
        });
        await completion;
      } catch (error) {
        if (isQuotaError(error)) {
          throw cacheError("QuotaExceeded", "The browser storage quota was exceeded.", error);
        }
        throw error;
      }
    }

    async deletePageRecord(key) {
      try {
        const tx = this.db.transaction([PAGE_STORE], "readwrite");
        tx.objectStore(PAGE_STORE).delete(key);
        await transactionComplete(tx);
      } catch {
        // A failed cleanup must never break reading.
      }
    }

    async touchChapter(chapter) {
      const tx = this.db.transaction([CHAPTER_STORE], "readwrite");
      tx.objectStore(CHAPTER_STORE).put({
        groupKey: chapter.groupKey,
        comicId: chapter.comicId,
        chapterId: chapter.chapterId,
        version: chapter.version,
        sessionToken: this.sessionToken,
        pageCount: chapter.pageCount,
        lastUsedAt: Date.now()
      });
      await transactionComplete(tx);
    }

    async refreshCompleteness(chapter) {
      const found = new Set();
      try {
        await new Promise((resolve, reject) => {
          const tx = this.db.transaction([PAGE_STORE], "readonly");
          const request = tx.objectStore(PAGE_STORE).index(PAGE_GROUP_INDEX).openCursor(
            this.keyRange?.only ? this.keyRange.only(chapter.groupKey) : undefined
          );
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return resolve();
            const record = cursor.value;
            if (record?.sessionToken === this.sessionToken) {
              const page = chapter.pages.get(record.pageIndex);
              if (page && (!page.sha256 || record.sha256 === page.sha256)) found.add(record.pageIndex);
            }
            cursor.continue();
          };
        });
      } catch {
        return;
      }
      if (this.activeChapter !== chapter) return;
      // The scan runs concurrently with live page caching, so merge its
      // snapshot instead of replacing entries stored while it was reading.
      for (const index of found) this.cachedPages.add(index);
      this.emitProgress(chapter);
    }

    emitProgress(chapter) {
      if (!chapter || chapter !== this.activeChapter || typeof chapter.onProgress !== "function") return;
      const { cached, total, complete } = this.getCompleteness();
      try {
        chapter.onProgress({
          cached,
          total,
          complete,
          limited: !complete && (this.quotaBlocked || this.cachingStopped)
        });
      } catch {
        // A UI callback must never break caching.
      }
    }

    // --- Object URLs ---------------------------------------------------------

    objectUrlFor(index, blob) {
      const existing = this.objectUrls.get(index);
      if (existing) return existing;
      const url = this.urlApi.createObjectURL(blob);
      this.objectUrls.set(index, url);
      return url;
    }

    revokeObjectUrl(index) {
      const url = this.objectUrls.get(index);
      if (!url) return;
      this.objectUrls.delete(index);
      try { this.urlApi.revokeObjectURL(url); } catch { /* already revoked */ }
    }

    revokeAllObjectUrls() {
      for (const url of this.objectUrls.values()) {
        try { this.urlApi.revokeObjectURL(url); } catch { /* already revoked */ }
      }
      this.objectUrls.clear();
    }

    // --- Quota and eviction ---------------------------------------------------

    async estimateQuota() {
      const storage = this.navigatorRef?.storage;
      if (!storage || typeof storage.estimate !== "function") return { supported: false };
      try {
        const estimate = await storage.estimate();
        const usage = Number(estimate?.usage);
        const quota = Number(estimate?.quota);
        const safeUsage = Number.isFinite(usage) && usage > 0 ? usage : 0;
        const safeQuota = Number.isFinite(quota) && quota > 0 ? quota : 0;
        return {
          supported: true,
          usage: safeUsage,
          quota: safeQuota,
          available: safeQuota ? Math.max(0, safeQuota - safeUsage) : 0
        };
      } catch {
        return { supported: false };
      }
    }

    async ensureSpace(bytesNeeded) {
      if (this.cachingStopped) return false;
      const estimate = await this.estimateQuota();
      if (!estimate.supported || !estimate.quota) return true;
      if (estimate.available - QUOTA_SAFETY_MARGIN_BYTES >= bytesNeeded) return true;

      await this.evictForQuota(bytesNeeded);
      const after = await this.estimateQuota();
      if (after.supported && after.quota && after.available - QUOTA_SAFETY_MARGIN_BYTES < bytesNeeded) {
        this.cachingStopped = true;
        this.quotaBlocked = true;
        this.notifyUnavailable("Not enough browser storage is available to keep this chapter offline.");
        return false;
      }
      return true;
    }

    notifyUnavailable(message) {
      const chapter = this.activeChapter;
      if (!chapter || typeof chapter.onUnavailable !== "function") return;
      try { chapter.onUnavailable(message); } catch { /* UI callback */ }
    }

    async readChapterRecords() {
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction([CHAPTER_STORE], "readonly");
        const request = tx.objectStore(CHAPTER_STORE).openCursor();
        const records = [];
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return resolve(records);
          records.push(cursor.value);
          cursor.continue();
        };
      });
    }

    async evictForQuota(bytesNeeded) {
      let freed = 0;
      let groups;
      try {
        groups = await this.readChapterRecords();
      } catch {
        return 0;
      }
      const activeGroup = this.activeChapter?.groupKey;
      const eligible = groups
        .filter((group) => group && group.groupKey && group.groupKey !== activeGroup)
        .sort((a, b) => {
          const aStale = a.sessionToken !== this.sessionToken ? 1 : 0;
          const bStale = b.sessionToken !== this.sessionToken ? 1 : 0;
          if (aStale !== bStale) return bStale - aStale;
          return (a.lastUsedAt || 0) - (b.lastUsedAt || 0);
        });

      for (const group of eligible) {
        try {
          freed += await this.evictChapterGroup(group.groupKey);
        } catch {
          continue;
        }
        const estimate = await this.estimateQuota();
        if (!estimate.supported || !estimate.quota) return freed;
        if (estimate.available - QUOTA_SAFETY_MARGIN_BYTES >= bytesNeeded) return freed;
      }
      return freed;
    }

    async evictChapterGroup(groupKey) {
      if (!groupKey || groupKey === this.activeChapter?.groupKey) return 0;
      let freed = 0;
      const tx = this.db.transaction([PAGE_STORE, CHAPTER_STORE], "readwrite");
      const completion = transactionComplete(tx);
      const index = tx.objectStore(PAGE_STORE).index(PAGE_GROUP_INDEX);
      const range = this.keyRange?.only ? this.keyRange.only(groupKey) : undefined;
      await new Promise((resolve, reject) => {
        const request = index.openCursor(range);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return resolve();
          if (cursor.value?.groupKey === groupKey) {
            freed += Number(cursor.value?.size) || 0;
            cursor.delete();
          }
          cursor.continue();
        };
      });
      tx.objectStore(CHAPTER_STORE).delete(groupKey);
      await completion;
      return freed;
    }

    // --- Stale session cleanup ------------------------------------------------

    async cleanupStaleSessions() {
      for (const storeName of [PAGE_STORE, CHAPTER_STORE]) {
        try {
          const tx = this.db.transaction([storeName], "readwrite");
          const completion = transactionComplete(tx);
          await new Promise((resolve, reject) => {
            const request = tx.objectStore(storeName).openCursor();
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const cursor = request.result;
              if (!cursor) return resolve();
              if (cursor.value?.sessionToken !== this.sessionToken) cursor.delete();
              cursor.continue();
            };
          });
          await completion;
        } catch {
          // Cleanup is best effort; stale records are still rejected by token.
        }
      }
    }
  }

  function isSupported() {
    return Boolean(globalThis.indexedDB) &&
      Boolean(globalThis.crypto?.subtle) &&
      typeof globalThis.fetch === "function" &&
      typeof globalThis.AbortController === "function" &&
      typeof globalThis.URL?.createObjectURL === "function";
  }

  async function open(options = {}) {
    if (options === null || typeof options !== "object") {
      throw new TypeError("Session cache options must be an object.");
    }
    const indexedDBImpl = options.indexedDB || globalThis.indexedDB;
    if (!indexedDBImpl) {
      throw cacheError("Unsupported", "IndexedDB is not available in this browser.");
    }
    const db = await openDatabase(indexedDBImpl);
    const cache = new SessionMediaCache(db, options);
    cache.cleanupPromise = cache.cleanupStaleSessions();
    return cache;
  }

  globalThis.FantomixxSessionCache = Object.freeze({
    SessionMediaCache,
    SessionCacheError,
    open,
    isSupported,
    DB_NAME,
    PRIORITIES,
    MAX_CONCURRENT_FETCHES
  });
})();
