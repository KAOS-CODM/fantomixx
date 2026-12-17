// Independent B2 verification for one ingested chapter.
//
// This is deliberately stricter than the upload-time checks in
// cbzIngest.js: it lists the whole chapter prefix and requires the exact
// expected object set, downloads the stored manifest and reconciles it
// against the expected manifest, and downloads **every** object to
// recompute its SHA-256 from the actual bytes. HEAD metadata alone is
// never treated as proof of content integrity.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  checkB2Connection as defaultCheckB2Connection,
  downloadB2Object as defaultDownloadB2Object,
  headB2Object as defaultHeadB2Object,
  listB2Objects as defaultListB2Objects
} from './b2.js';
import { CbzIngestionError, validateManifest } from './cbzIngest.js';

const MANIFEST_COLLECT_CAP_BYTES = 5 * 1024 * 1024;

const defaultStorage = Object.freeze({
  checkB2Connection: defaultCheckB2Connection,
  listB2Objects: defaultListB2Objects,
  headB2Object: defaultHeadB2Object,
  downloadB2Object: defaultDownloadB2Object
});

function verificationError(message, details = {}) {
  return new CbzIngestionError(`B2 verification failed: ${message}`, {
    code: 'VerificationFailed',
    stage: 'verification',
    verificationFailed: true,
    ...details
  });
}

async function listAllObjects(storage, prefix) {
  const objects = [];
  let continuationToken;
  do {
    const page = await storage.listB2Objects(prefix, {
      maxKeys: 1000,
      ...(continuationToken ? { continuationToken } : {})
    });
    for (const item of page.objects || []) {
      objects.push({ key: item.key, size: item.size ?? null });
    }
    continuationToken = page.isTruncated ? page.nextContinuationToken : null;
    if (page.isTruncated && !continuationToken) {
      throw verificationError('listing was truncated but provided no continuation token.');
    }
  } while (continuationToken);
  return objects;
}

async function hashObjectContent(storage, key, expectedSize) {
  let stream;
  try {
    stream = await storage.downloadB2Object(key);
  } catch (error) {
    const wrapped = verificationError(`could not download object for hashing (${error?.code || error?.name || 'Error'}): ${key}`, { failedKey: key });
    throw wrapped;
  }
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > expectedSize) {
      if (typeof stream.destroy === 'function') stream.destroy();
      throw verificationError(`downloaded content exceeds expected size (${size} > ${expectedSize}): ${key}`, { failedKey: key });
    }
    hash.update(buffer);
  }
  return { size, sha256: hash.digest('hex') };
}

async function collectManifestBytes(storage, key) {
  let stream;
  try {
    stream = await storage.downloadB2Object(key);
  } catch (error) {
    throw verificationError(`could not download manifest (${error?.code || error?.name || 'Error'}): ${key}`, { failedKey: key });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MANIFEST_COLLECT_CAP_BYTES) {
      if (typeof stream.destroy === 'function') stream.destroy();
      throw verificationError(`manifest exceeds the ${MANIFEST_COLLECT_CAP_BYTES}-byte verification cap: ${key}`, { failedKey: key });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

// Verify a chapter's B2 objects against an expected manifest (as built by
// cbzIngest.buildManifest). Resolves only if every check succeeds; throws
// CbzIngestionError (code VerificationFailed) otherwise.
export async function verifyB2Chapter({ storage = defaultStorage, manifest } = {}) {
  if (!storage || typeof storage !== 'object') {
    throw new TypeError('storage is required for verification.');
  }
  for (const method of ['listB2Objects', 'headB2Object', 'downloadB2Object']) {
    if (typeof storage[method] !== 'function') {
      throw new TypeError(`storage.${method} must be a function.`);
    }
  }
  validateManifest(manifest);
  const prefix = manifest.original.key.slice(0, -'original.cbz'.length);
  const manifestKey = `${prefix}manifest.json`;

  const expected = new Map();
  expected.set(manifest.original.key, {
    size: manifest.original.size,
    sha256: manifest.original.sha256,
    contentType: 'application/zip'
  });
  for (const page of manifest.pages) {
    expected.set(page.key, { size: page.size, sha256: page.sha256, contentType: page.contentType });
  }
  expected.set(manifestKey, null); // size/hash derived from the stored bytes below

  const listed = await listAllObjects(storage, prefix);
  const listedKeys = new Set(listed.map((item) => item.key));
  const missingKeys = [...expected.keys()].filter((key) => !listedKeys.has(key));
  const unexpectedKeys = [...listedKeys].filter((key) => !expected.has(key));
  if (missingKeys.length || unexpectedKeys.length) {
    throw verificationError(
      `object set mismatch (missing=${missingKeys.length}, unexpected=${unexpectedKeys.length}).`,
      { failedKey: missingKeys[0] || unexpectedKeys[0] || null, missingKeys, unexpectedKeys }
    );
  }

  // Stored manifest: download, parse, validate, and reconcile contents.
  const manifestBytes = await collectManifestBytes(storage, manifestKey);
  let storedManifest;
  try {
    storedManifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    throw verificationError(`stored manifest is not valid JSON: ${manifestKey}`, { failedKey: manifestKey });
  }
  try {
    validateManifest(storedManifest);
  } catch {
    throw verificationError(`stored manifest fails schema/layout validation: ${manifestKey}`, { failedKey: manifestKey });
  }
  if (!isDeepStrictEqual(storedManifest, manifest)) {
    throw verificationError(`stored manifest contents differ from the expected manifest: ${manifestKey}`, { failedKey: manifestKey });
  }
  const storedManifestSha = createHash('sha256').update(manifestBytes).digest('hex');
  expected.set(manifestKey, {
    size: manifestBytes.length,
    sha256: storedManifestSha,
    contentType: 'application/json'
  });

  const metadataMissingKeys = [];
  const contentHashedKeys = [];
  for (const [key, expectation] of expected) {
    let head;
    try {
      head = await storage.headB2Object(key);
    } catch (error) {
      throw verificationError(`HEAD failed (${error?.code || error?.name || 'Error'}): ${key}`, { failedKey: key });
    }
    if (!head.exists) {
      throw verificationError(`object listed but HEAD reports it missing: ${key}`, { failedKey: key });
    }
    if (head.size !== expectation.size) {
      throw verificationError(`size mismatch (${head.size} != expected ${expectation.size}): ${key}`, { failedKey: key });
    }
    if (head.contentType && head.contentType !== expectation.contentType) {
      throw verificationError(`content type mismatch (${head.contentType} != expected ${expectation.contentType}): ${key}`, { failedKey: key });
    }
    const storedSha = typeof head.metadata?.sha256 === 'string' ? head.metadata.sha256.toLowerCase() : null;
    if (storedSha === null) {
      // Metadata is corroboration only; the content re-hash below is the
      // authoritative integrity proof. A present-but-wrong value fails.
      metadataMissingKeys.push(key);
    } else if (storedSha !== expectation.sha256) {
      // For the manifest itself, metadata must match its own stored bytes.
      throw verificationError(`stored SHA-256 metadata mismatch: ${key}`, { failedKey: key });
    }
    const downloaded = await hashObjectContent(storage, key, expectation.size);
    if (downloaded.size !== expectation.size || downloaded.sha256 !== expectation.sha256) {
      throw verificationError(
        `content SHA-256 mismatch (size ${downloaded.size}, sha256 ${downloaded.sha256 === expectation.sha256 ? 'matches' : 'differs'}; expected size ${expectation.size}): ${key}`,
        { failedKey: key }
      );
    }
    contentHashedKeys.push(key);
  }

  return {
    ok: true,
    comicId: manifest.comicId,
    chapterId: manifest.chapterId,
    version: manifest.version,
    pageCount: manifest.pageCount,
    objectCount: expected.size,
    verifiedKeys: [...expected.keys()],
    contentHashedKeys,
    metadataMissingKeys
  };
}
