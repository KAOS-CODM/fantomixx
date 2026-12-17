// Standalone CBZ ingestion engine for Backblaze B2.
//
// Scope of this module (Phase 1B): validate and inspect a local CBZ file,
// extract its pages one at a time to temporary storage outside the
// repository, and (only when ingestCbzFile is called) upload the original
// archive, the extracted pages, and finally a JSON manifest to B2 using the
// Phase 1A storage module in ./b2.js. It has no PocketBase, Express, or
// reader dependencies.
//
// Ordering guarantee: pages are numbered strictly by ZIP central-directory
// entry order. Filenames are never sorted, alphabetically or numerically.
//
// Memory model: the archive is never loaded wholesale. The central
// directory is read from disk via yauzl, entries are extracted one at a
// time as streams to a per-run temporary directory (os.tmpdir() by
// default), and each page is hashed dimension-checked and released before
// the next page is touched. Only a bounded 64 KiB header prefix per page is
// kept in memory, for signature/dimension validation.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import {
  checkB2Connection as defaultCheckB2Connection,
  headB2Object as defaultHeadB2Object,
  uploadB2Object as defaultUploadB2Object
} from './b2.js';

export const MANIFEST_SCHEMA_VERSION = 1;

// Default ingestion limits. These are deliberately sized from the observed
// production archive profile (largest archive 13.18 MiB, most entries 17,
// largest uncompressed total 13.61 MiB, largest image ~1.41 MiB, tallest
// image side 15,000 px / 12.0 MP, max compression ratio ~1.09) with several
// times headroom, so they do not reject the existing library while still
// bounding zip bombs and decoder abuse for untrusted uploads.
export const DEFAULT_CBZ_LIMITS = Object.freeze({
  // Maximum compressed archive size accepted on disk.
  maxArchiveBytes: 50 * 1024 * 1024,
  // Maximum number of ZIP entries (files + directory entries).
  maxEntries: 100,
  // Maximum uncompressed size of any single image entry.
  maxImageBytes: 10 * 1024 * 1024,
  // Maximum sum of uncompressed image sizes in one archive.
  maxTotalExtractedBytes: 100 * 1024 * 1024,
  // Maximum tolerated uncompressed/compressed ratio per entry.
  maxCompressionRatio: 100,
  // Maximum width*height for any single image.
  maxImagePixels: 40_000_000,
  // Maximum width or height for any single image.
  maxImageDimension: 50_000
});

const HEADER_PREFIX_BYTES = 64 * 1024;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const SUPPORTED_COMPRESSION_METHODS = new Set([0, 8]); // store, deflate

const FORMAT_BY_EXTENSION = Object.freeze({
  jpg: 'jpeg',
  jpeg: 'jpeg',
  png: 'png',
  gif: 'gif',
  webp: 'webp'
});
const CONTENT_TYPE_BY_FORMAT = Object.freeze({
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp'
});
const FORMAT_BY_CONTENT_TYPE = Object.freeze(
  Object.fromEntries(Object.entries(CONTENT_TYPE_BY_FORMAT).map(([format, type]) => [type, format]))
);

const defaultStorage = Object.freeze({
  checkB2Connection: defaultCheckB2Connection,
  uploadB2Object: defaultUploadB2Object,
  headB2Object: defaultHeadB2Object
});

export class CbzIngestionError extends Error {
  constructor(message, {
    code = 'CbzIngestionFailed',
    stage = null,
    uploadedKeys = [],
    attemptedKeys = [],
    verifiedKeys = [],
    skippedKeys = [],
    failedKey = null,
    verificationFailed = false
  } = {}) {
    super(message);
    this.name = 'CbzIngestionError';
    this.code = code;
    this.stage = stage;
    // uploadedKeys: objects whose upload (PUT) succeeded in this run.
    // attemptedKeys: objects a PUT was attempted for (a superset).
    // verifiedKeys: objects proven correct (uploaded+verified, or resume-skipped).
    // skippedKeys: pre-existing objects proven correct and not re-uploaded.
    this.uploadedKeys = [...uploadedKeys];
    this.attemptedKeys = [...attemptedKeys];
    this.verifiedKeys = [...verifiedKeys];
    this.skippedKeys = [...skippedKeys];
    this.failedKey = failedKey;
    this.verificationFailed = verificationFailed;
  }
}

function ingestionError(message, code, extra = {}) {
  return new CbzIngestionError(message, { code, ...extra });
}

function safeEntryLabel(name) {
  return String(name).replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 200);
}

function sanitizedCode(error) {
  const raw = typeof error?.code === 'string' && error.code
    ? error.code
    : (typeof error?.name === 'string' && error.name ? error.name : 'Error');
  const code = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  return code || 'Error';
}

function resolveLimits(limitsOption) {
  if (limitsOption === undefined) return { ...DEFAULT_CBZ_LIMITS };
  if (limitsOption === null || typeof limitsOption !== 'object' || Array.isArray(limitsOption)) {
    throw new TypeError('limits must be an object when provided.');
  }
  const unknown = Object.keys(limitsOption).filter((key) => !(key in DEFAULT_CBZ_LIMITS));
  if (unknown.length) {
    throw new TypeError(`Unknown ingestion limit option(s): ${unknown.join(', ')}.`);
  }
  const resolved = { ...DEFAULT_CBZ_LIMITS, ...limitsOption };
  for (const [key, value] of Object.entries(resolved)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new TypeError(`Ingestion limit ${key} must be a positive finite number.`);
    }
    if (key !== 'maxCompressionRatio' && !Number.isInteger(value)) {
      throw new TypeError(`Ingestion limit ${key} must be an integer.`);
    }
  }
  if (resolved.maxCompressionRatio < 1) {
    throw new TypeError('Ingestion limit maxCompressionRatio must be at least 1.');
  }
  return resolved;
}

const TRANSIENT_ERROR_CODES = new Set([
  'NetworkingError', 'TimeoutError', 'RequestTimeout', 'ECONNRESET', 'ECONNABORTED',
  'ETIMEDOUT', 'EAI_AGAIN', 'Throttling', 'ThrottlingException', 'SlowDown',
  'ServiceUnavailable', 'InternalError', 'RequestLimitExceeded'
]);
// Errors that must never be retried at the application level.
const NON_RETRYABLE_CODES = new Set([
  'ObjectAlreadyExists', 'ConflictingExistingObject', 'VerificationFailed',
  'InvalidArchive', 'InvalidManifest', 'LimitExceeded', 'UnsafeEntryPath',
  'DuplicateEntry', 'EncryptedEntry', 'UnsupportedCompression', 'UnsupportedImage',
  'ImageValidationFailed', 'InvalidB2Configuration'
]);

function errorStatusCode(error) {
  if (Number.isInteger(error?.statusCode)) return error.statusCode;
  if (Number.isInteger(error?.$metadata?.httpStatusCode)) return error.$metadata.httpStatusCode;
  return undefined;
}

function isTransientError(error) {
  if (!error || typeof error !== 'object') return false;
  const code = typeof error.code === 'string' ? error.code : (typeof error.name === 'string' ? error.name : '');
  if (NON_RETRYABLE_CODES.has(code)) return false;
  const status = errorStatusCode(error);
  if (status === 429 || (status !== undefined && status >= 500)) return true;
  return TRANSIENT_ERROR_CODES.has(code);
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveRetryOptions(retryOption, sleepOption) {
  const input = retryOption === undefined ? {} : retryOption;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('retry must be an object when provided.');
  }
  const unknown = Object.keys(input).filter((key) => !['maxAttempts', 'baseDelayMs', 'maxDelayMs'].includes(key));
  if (unknown.length) {
    throw new TypeError(`Unknown retry option(s): ${unknown.join(', ')}.`);
  }
  const resolved = {
    maxAttempts: input.maxAttempts === undefined ? 3 : input.maxAttempts,
    baseDelayMs: input.baseDelayMs === undefined ? 200 : input.baseDelayMs,
    maxDelayMs: input.maxDelayMs === undefined ? 5000 : input.maxDelayMs
  };
  if (!Number.isInteger(resolved.maxAttempts) || resolved.maxAttempts < 1 || resolved.maxAttempts > 10) {
    throw new TypeError('retry.maxAttempts must be an integer between 1 and 10.');
  }
  for (const key of ['baseDelayMs', 'maxDelayMs']) {
    if (typeof resolved[key] !== 'number' || !Number.isFinite(resolved[key]) || resolved[key] < 0) {
      throw new TypeError(`retry.${key} must be a non-negative finite number.`);
    }
  }
  if (resolved.maxDelayMs < resolved.baseDelayMs) {
    throw new TypeError('retry.maxDelayMs must be greater than or equal to retry.baseDelayMs.');
  }
  const sleep = sleepOption === undefined ? defaultSleep : sleepOption;
  if (typeof sleep !== 'function') {
    throw new TypeError('sleep must be a function when provided.');
  }
  return { ...resolved, sleep };
}

// Bounded retry for transient failures only. `operation` is re-invoked from
// scratch on every attempt, so callers must construct fresh bodies/streams
// inside it. Non-transient errors (validation, conflicts, hash mismatches,
// limits, 4xx) are rethrown immediately.
async function withRetry(operation, retry) {
  let lastError;
  for (let attempt = 1; attempt <= retry.maxAttempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= retry.maxAttempts || !isTransientError(error)) throw error;
      const delay = Math.min(retry.maxDelayMs, retry.baseDelayMs * (2 ** (attempt - 1)));
      await retry.sleep(delay);
    }
  }
  throw lastError;
}

function validateSafeId(value, label) {
  if (typeof value !== 'string' || value.length > 128 || !SAFE_ID_PATTERN.test(value)) {
    throw new TypeError(`${label} must be a non-empty identifier of letters, digits, underscores, or hyphens (max 128 chars).`);
  }
  return value;
}

function validateVersion(version) {
  if (!Number.isInteger(version) || version < 1 || version > 1_000_000_000) {
    throw new TypeError('version must be a positive integer.');
  }
  return version;
}

export function buildB2Prefix(comicId, chapterId, version = 1) {
  return `comics/${validateSafeId(comicId, 'comicId')}/chapters/${validateSafeId(chapterId, 'chapterId')}/v${validateVersion(version)}/`;
}

function validateEntryPath(fileName) {
  if (typeof fileName !== 'string' || fileName.length === 0) {
    throw ingestionError('ZIP entry has an empty name.', 'InvalidArchive');
  }
  if (/[\u0000-\u001f\u007f]/.test(fileName) || fileName.includes('\\')) {
    throw ingestionError(`ZIP entry name contains unsafe characters: ${safeEntryLabel(fileName)}`, 'UnsafeEntryPath');
  }
  if (fileName.startsWith('/') || /^[A-Za-z]:/.test(fileName)) {
    throw ingestionError(`ZIP entry name is an absolute path: ${safeEntryLabel(fileName)}`, 'UnsafeEntryPath');
  }
  const isDirectory = fileName.endsWith('/');
  const segments = (isDirectory ? fileName.slice(0, -1) : fileName).split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw ingestionError(`ZIP entry name contains an unsafe path segment: ${safeEntryLabel(fileName)}`, 'UnsafeEntryPath');
    }
  }
  return isDirectory;
}

function extensionOf(fileName) {
  const base = fileName.slice(fileName.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return null;
  return base.slice(dot + 1).toLowerCase();
}

// --- Image signature + dimension validation (header-prefix based) ---------

function detectFormat(prefix) {
  if (prefix.length >= 3 && prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) return 'jpeg';
  if (
    prefix.length >= 8 &&
    prefix[0] === 0x89 && prefix[1] === 0x50 && prefix[2] === 0x4e && prefix[3] === 0x47 &&
    prefix[4] === 0x0d && prefix[5] === 0x0a && prefix[6] === 0x1a && prefix[7] === 0x0a
  ) return 'png';
  if (prefix.length >= 6) {
    const gifHeader = prefix.toString('ascii', 0, 6);
    if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') return 'gif';
  }
  if (
    prefix.length >= 12 &&
    prefix.toString('ascii', 0, 4) === 'RIFF' &&
    prefix.toString('ascii', 8, 12) === 'WEBP'
  ) return 'webp';
  return null;
}

function parsePngDimensions(prefix) {
  if (prefix.length < 24 || prefix.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: prefix.readUInt32BE(16), height: prefix.readUInt32BE(20) };
}

function parseGifDimensions(prefix) {
  if (prefix.length < 10) return null;
  return { width: prefix.readUInt16LE(6), height: prefix.readUInt16LE(8) };
}

function parseWebpDimensions(prefix) {
  if (prefix.length < 21) return null;
  const chunkFourCc = prefix.toString('ascii', 12, 16);
  if (chunkFourCc === 'VP8X') {
    if (prefix.length < 30) return null;
    return {
      width: 1 + (prefix[24] | (prefix[25] << 8) | (prefix[26] << 16)),
      height: 1 + (prefix[27] | (prefix[28] << 8) | (prefix[29] << 16))
    };
  }
  if (chunkFourCc === 'VP8L') {
    if (prefix.length < 25 || prefix[20] !== 0x2f) return null;
    const packed = prefix.readUInt32LE(21);
    return { width: 1 + (packed & 0x3fff), height: 1 + ((packed >>> 14) & 0x3fff) };
  }
  if (chunkFourCc === 'VP8 ') {
    if (prefix.length < 30) return null;
    if (!(prefix[23] === 0x9d && prefix[24] === 0x01 && prefix[25] === 0x2a)) return null;
    return {
      width: prefix.readUInt16LE(26) & 0x3fff,
      height: prefix.readUInt16LE(28) & 0x3fff
    };
  }
  return null;
}

function parseJpegDimensions(prefix) {
  const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  let offset = 2; // skip SOI (FF D8), already signature-checked
  while (offset + 1 < prefix.length) {
    if (prefix[offset] !== 0xff) return null;
    // Skip padding 0xFF bytes before the marker code.
    let markerOffset = offset + 1;
    while (markerOffset < prefix.length && prefix[markerOffset] === 0xff) markerOffset += 1;
    if (markerOffset >= prefix.length) return null;
    const marker = prefix[markerOffset];
    offset = markerOffset - 1; // segment start (the 0xFF introducer)
    if (SOF_MARKERS.has(marker)) {
      if (offset + 9 > prefix.length) return null;
      return {
        height: prefix.readUInt16BE(offset + 5),
        width: prefix.readUInt16BE(offset + 7)
      };
    }
    if (marker === 0xda) return null; // start of scan before any SOF: no dimensions available
    if (marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2; // standalone markers carry no length field
      continue;
    }
    if (offset + 4 > prefix.length) return null;
    const segmentLength = prefix.readUInt16BE(offset + 2);
    if (segmentLength < 2) return null;
    offset += 2 + segmentLength;
  }
  return null;
}

function parseDimensions(format, prefix) {
  switch (format) {
    case 'png': return parsePngDimensions(prefix);
    case 'gif': return parseGifDimensions(prefix);
    case 'webp': return parseWebpDimensions(prefix);
    case 'jpeg': return parseJpegDimensions(prefix);
    default: return null;
  }
}

// --- Streaming helpers ------------------------------------------------------

async function hashFileStream(filePath) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { size, sha256: hash.digest('hex') };
}

async function extractEntryToFile(zipfile, entry, destPath, expectedSize, limits) {
  const readStream = await new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (error, stream) => (error ? reject(error) : resolve(stream)));
  });
  const hash = createHash('sha256');
  const prefixChunks = [];
  let prefixBytes = 0;
  let seen = 0;
  const tracker = new Transform({
    transform(chunk, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      seen += buffer.length;
      if (seen > expectedSize || seen > limits.maxImageBytes) {
        callback(ingestionError(
          `Extracted data exceeds the declared/limited size for entry: ${safeEntryLabel(entry.fileName)}`,
          'LimitExceeded'
        ));
        return;
      }
      hash.update(buffer);
      if (prefixBytes < HEADER_PREFIX_BYTES) {
        const slice = buffer.subarray(0, HEADER_PREFIX_BYTES - prefixBytes);
        prefixChunks.push(Buffer.from(slice));
        prefixBytes += slice.length;
      }
      callback(null, buffer);
    }
  });
  try {
    await pipeline(readStream, tracker, fs.createWriteStream(destPath, { flags: 'wx' }));
  } catch (error) {
    if (error instanceof CbzIngestionError) throw error;
    throw ingestionError(
      `Failed to extract ZIP entry (invalid or corrupt data): ${safeEntryLabel(entry.fileName)}`,
      'InvalidArchive'
    );
  }
  if (seen !== expectedSize) {
    throw ingestionError(
      `Extracted size does not match the central directory for entry: ${safeEntryLabel(entry.fileName)}`,
      'InvalidArchive'
    );
  }
  return { sha256: hash.digest('hex'), size: seen, headerPrefix: Buffer.concat(prefixChunks, prefixBytes) };
}

// Core preparation: validates the archive, extracts pages to a temp dir
// (one at a time, central-directory order), and returns page records with
// temp paths. Caller must call cleanup() exactly in a finally block.
async function prepareCbzArchive(filePath, limits, tempRoot) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new TypeError('filePath must be a non-empty string.');
  }
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    throw ingestionError('Input CBZ file could not be read.', 'InvalidArchive');
  }
  if (!stat.isFile()) {
    throw ingestionError('Input path is not a regular file.', 'InvalidArchive');
  }
  if (stat.size > limits.maxArchiveBytes) {
    throw ingestionError(
      `Archive size ${stat.size} exceeds the configured limit of ${limits.maxArchiveBytes} bytes.`,
      'LimitExceeded'
    );
  }
  if (stat.size === 0) {
    throw ingestionError('Input file is empty; not a valid ZIP/CBZ archive.', 'InvalidArchive');
  }

  const { sha256: archiveSha256 } = await hashFileStream(filePath);
  const tempDir = await fsp.mkdtemp(path.join(tempRoot || os.tmpdir(), 'fantomixx-cbz-'));
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await fsp.rm(tempDir, { recursive: true, force: true });
  };

  const pages = [];
  const seenNames = new Set();
  let entryCount = 0;
  let directoryCount = 0;
  let totalExtractedBytes = 0;

  let zipfile;
  try {
    try {
      zipfile = await yauzl.openPromise(filePath, {
        lazyEntries: true,
        decodeStrings: true,
        strictFileNames: true,
        validateEntrySizes: true,
        autoClose: true
      });
    } catch {
      throw ingestionError('Input is not a valid ZIP/CBZ archive (central directory could not be read).', 'InvalidArchive');
    }

    if (Number.isInteger(zipfile.entryCount) && zipfile.entryCount > limits.maxEntries) {
      throw ingestionError(
        `Archive entry count ${zipfile.entryCount} exceeds the configured limit of ${limits.maxEntries}.`,
        'LimitExceeded'
      );
    }

    for await (const entry of zipfile.eachEntry()) {
      entryCount += 1;
      if (entryCount > limits.maxEntries) {
        throw ingestionError(`Archive entry count exceeds the configured limit of ${limits.maxEntries}.`, 'LimitExceeded');
      }
      const fileName = entry.fileName;
      const isDirectory = validateEntryPath(fileName);
      if (seenNames.has(fileName)) {
        throw ingestionError(`Duplicate ZIP entry name: ${safeEntryLabel(fileName)}`, 'DuplicateEntry');
      }
      seenNames.add(fileName);

      const encrypted = typeof entry.isEncrypted === 'function'
        ? entry.isEncrypted()
        : ((entry.generalPurposeBitFlag & 0x1) !== 0);
      if (encrypted) {
        throw ingestionError(`ZIP entry is encrypted and cannot be processed: ${safeEntryLabel(fileName)}`, 'EncryptedEntry');
      }
      if (!SUPPORTED_COMPRESSION_METHODS.has(entry.compressionMethod)) {
        throw ingestionError(
          `ZIP entry uses unsupported compression method ${entry.compressionMethod}: ${safeEntryLabel(fileName)}`,
          'UnsupportedCompression'
        );
      }

      const uncompressedSize = entry.uncompressedSize ?? entry.fileSize;
      const compressedSize = entry.compressedSize;
      if (!Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0 ||
          !Number.isSafeInteger(compressedSize) || compressedSize < 0) {
        throw ingestionError(`ZIP entry has invalid sizes in the central directory: ${safeEntryLabel(fileName)}`, 'InvalidArchive');
      }

      if (isDirectory) {
        directoryCount += 1;
        if (uncompressedSize !== 0) {
          throw ingestionError(`Directory entry declares non-zero size: ${safeEntryLabel(fileName)}`, 'InvalidArchive');
        }
        continue;
      }

      if (uncompressedSize === 0) {
        throw ingestionError(`ZIP image entry is empty: ${safeEntryLabel(fileName)}`, 'InvalidArchive');
      }
      if (uncompressedSize > limits.maxImageBytes) {
        throw ingestionError(
          `ZIP entry ${safeEntryLabel(fileName)} (${uncompressedSize} bytes) exceeds the per-image limit of ${limits.maxImageBytes} bytes.`,
          'LimitExceeded'
        );
      }
      totalExtractedBytes += uncompressedSize;
      if (totalExtractedBytes > limits.maxTotalExtractedBytes) {
        throw ingestionError(
          `Total extracted size exceeds the configured limit of ${limits.maxTotalExtractedBytes} bytes.`,
          'LimitExceeded'
        );
      }
      if (compressedSize === 0) {
        throw ingestionError(`ZIP entry declares zero compressed size: ${safeEntryLabel(fileName)}`, 'InvalidArchive');
      }
      const ratio = uncompressedSize / compressedSize;
      if (ratio > limits.maxCompressionRatio) {
        throw ingestionError(
          `ZIP entry ${safeEntryLabel(fileName)} has a suspicious compression ratio (${ratio.toFixed(1)}:1, limit ${limits.maxCompressionRatio}:1).`,
          'LimitExceeded'
        );
      }

      const extension = extensionOf(fileName);
      const expectedFormat = extension ? FORMAT_BY_EXTENSION[extension] : undefined;
      if (!expectedFormat) {
        throw ingestionError(
          `ZIP entry is not a supported image type (by extension): ${safeEntryLabel(fileName)}`,
          'UnsupportedImage'
        );
      }

      // Page index follows central-directory order among image entries;
      // filenames play no part in ordering.
      const index = pages.length;
      const tempPath = path.join(tempDir, `page-${String(index).padStart(4, '0')}.${extension}`);
      const extracted = await extractEntryToFile(zipfile, entry, tempPath, uncompressedSize, limits);

      const detectedFormat = detectFormat(extracted.headerPrefix);
      if (!detectedFormat) {
        throw ingestionError(`ZIP entry does not have a recognized image signature: ${safeEntryLabel(fileName)}`, 'UnsupportedImage');
      }
      if (detectedFormat !== expectedFormat) {
        throw ingestionError(
          `ZIP entry image signature (${detectedFormat}) does not match its extension (.${extension}): ${safeEntryLabel(fileName)}`,
          'UnsupportedImage'
        );
      }
      const dimensions = parseDimensions(detectedFormat, extracted.headerPrefix);
      if (!dimensions || !Number.isInteger(dimensions.width) || !Number.isInteger(dimensions.height) ||
          dimensions.width <= 0 || dimensions.height <= 0) {
        throw ingestionError(
          `Could not validate image dimensions from the image header: ${safeEntryLabel(fileName)}`,
          'ImageValidationFailed'
        );
      }
      if (dimensions.width > limits.maxImageDimension || dimensions.height > limits.maxImageDimension) {
        throw ingestionError(
          `Image dimensions ${dimensions.width}x${dimensions.height} exceed the configured side limit of ${limits.maxImageDimension}px: ${safeEntryLabel(fileName)}`,
          'LimitExceeded'
        );
      }
      if (dimensions.width * dimensions.height > limits.maxImagePixels) {
        throw ingestionError(
          `Image ${dimensions.width}x${dimensions.height} exceeds the configured pixel limit of ${limits.maxImagePixels}: ${safeEntryLabel(fileName)}`,
          'LimitExceeded'
        );
      }

      pages.push({
        index,
        sourceName: fileName,
        format: detectedFormat,
        contentType: CONTENT_TYPE_BY_FORMAT[detectedFormat],
        extension,
        size: extracted.size,
        sha256: extracted.sha256,
        width: dimensions.width,
        height: dimensions.height,
        compressedSize,
        compressionMethod: entry.compressionMethod,
        tempPath
      });
    }
  } catch (error) {
    await cleanup();
    if (error instanceof CbzIngestionError) throw error;
    // yauzl-level failures (malformed/truncated archives, CRC problems,
    // unsafe names rejected during its own validation, ...).
    throw ingestionError('Input is not a valid ZIP/CBZ archive, or an entry failed validation during reading.', sanitizedCode(error) === 'Error' ? 'InvalidArchive' : sanitizedCode(error));
  } finally {
    if (zipfile && typeof zipfile.close === 'function') {
      try { zipfile.close(); } catch { /* already closed by iterator cleanup */ }
    }
  }

  if (pages.length === 0) {
    await cleanup();
    throw ingestionError('Archive contains no image pages.', 'InvalidArchive');
  }

  return {
    archive: {
      size: stat.size,
      sha256: archiveSha256,
      entryCount,
      imageCount: pages.length,
      directoryCount,
      totalExtractedBytes
    },
    pages,
    tempDir,
    cleanup
  };
}

function publicPageRecord(page) {
  return {
    index: page.index,
    sourceName: page.sourceName,
    format: page.format,
    contentType: page.contentType,
    extension: page.extension,
    size: page.size,
    sha256: page.sha256,
    width: page.width,
    height: page.height
  };
}

// Inspect a local CBZ without uploading anything. Extraction happens in a
// temporary directory that is removed before this returns, so the result
// contains metadata only (no temp paths).
export async function inspectCbz(filePath, options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('inspect options must be an object when provided.');
  }
  const limits = resolveLimits(options.limits);
  const prepared = await prepareCbzArchive(filePath, limits, options.tempRoot);
  try {
    return {
      archive: { ...prepared.archive },
      pages: prepared.pages.map(publicPageRecord)
    };
  } finally {
    await prepared.cleanup();
  }
}

// --- Page-order anomaly detection (advisory only) -----------------------------
// Pure analysis over inspectCbz() page records. Central-directory order is
// canonical and is never modified here; these warnings only describe how
// the archive's filenames/dimensions relate to that order.
const ANOMALY_EXAMPLE_LIMIT = 5;

function normalizedNumericKey(run) {
  return run.replace(/^0+(?=\d)/, '');
}

function compareNumericKeys(a, b) {
  if (a.length !== b.length) return a.length - b.length;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function detectPageOrderAnomalies(pages) {
  if (!Array.isArray(pages)) {
    throw new TypeError('pages must be an array.');
  }
  const analyzed = pages.map((page, position) => {
    const sourceName = typeof page?.sourceName === 'string' ? page.sourceName : '';
    const basename = sourceName.slice(sourceName.lastIndexOf('/') + 1);
    const runs = [...basename.matchAll(/\d+/g)].map((match) => normalizedNumericKey(match[0]));
    return {
      position,
      index: Number.isInteger(page?.index) ? page.index : position,
      sourceName,
      format: typeof page?.format === 'string' ? page.format : null,
      width: Number.isFinite(page?.width) ? page.width : null,
      height: Number.isFinite(page?.height) ? page.height : null,
      runs,
      trailing: runs.length ? runs[runs.length - 1] : null,
      first: runs.length ? runs[0] : null,
      nested: sourceName.includes('/')
    };
  });

  const warnings = [];
  const pushExamples = (list, entry) => {
    if (list.length < ANOMALY_EXAMPLE_LIMIT) list.push(entry);
  };
  const exampleOf = (item) => ({ index: item.index, sourceName: item.sourceName });

  // Numeric inversions between adjacent pages (trailing numbers only).
  let inversionCount = 0;
  let firstInversion = null;
  const inversionExamples = [];
  for (let i = 0; i + 1 < analyzed.length; i += 1) {
    const a = analyzed[i];
    const b = analyzed[i + 1];
    if (a.trailing === null || b.trailing === null) continue;
    if (compareNumericKeys(a.trailing, b.trailing) > 0) {
      inversionCount += 1;
      if (!firstInversion) firstInversion = { a, b };
      pushExamples(inversionExamples, exampleOf(a));
    }
  }
  if (inversionCount > 0) {
    warnings.push({
      code: 'NUMERIC_INVERSION',
      severity: 'warning',
      message: `Numeric sequence decreases between pages ${firstInversion.a.index + 1} and ${firstInversion.b.index + 1}.`,
      count: inversionCount,
      examples: inversionExamples
    });
  }

  // Duplicate numeric identifiers (trailing and first, reported separately).
  for (const [code, label, keyOf] of [
    ['DUPLICATE_TRAILING_NUMBER', 'trailing', (item) => item.trailing],
    ['DUPLICATE_FIRST_NUMBER', 'leading', (item) => item.first]
  ]) {
    const groups = new Map();
    for (const item of analyzed) {
      const key = keyOf(item);
      if (key === null) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    const duplicateGroups = [...groups.entries()]
      .filter(([, members]) => members.length > 1)
      .sort(([keyA, membersA], [keyB, membersB]) =>
        compareNumericKeys(keyA, keyB) || (membersA[0].index - membersB[0].index));
    if (duplicateGroups.length) {
      const examples = [];
      for (const [, members] of duplicateGroups) {
        for (const repeated of members.slice(1)) pushExamples(examples, exampleOf(repeated));
      }
      warnings.push({
        code,
        severity: 'warning',
        message: `Repeated ${label} page number detected.`,
        count: duplicateGroups.length,
        examples
      });
    }
  }

  const nested = analyzed.filter((item) => item.nested);
  if (nested.length) {
    const examples = [];
    nested.forEach((item) => pushExamples(examples, exampleOf(item)));
    warnings.push({
      code: 'NESTED_DIRECTORY',
      severity: 'warning',
      message: 'Pages are stored in nested folders.',
      count: nested.length,
      examples
    });
  }

  const formats = [...new Set(analyzed.map((item) => item.format).filter(Boolean))].sort();
  if (formats.length > 1) {
    const examples = [];
    for (const format of formats) {
      const first = analyzed.find((item) => item.format === format);
      if (first) pushExamples(examples, exampleOf(first));
    }
    warnings.push({
      code: 'MIXED_FORMATS',
      severity: 'warning',
      message: `Multiple image formats detected (${formats.join(', ')}).`,
      count: formats.length,
      examples
    });
  }

  const noNumeric = analyzed.filter((item) => item.runs.length === 0);
  if (noNumeric.length) {
    const examples = [];
    noNumeric.forEach((item) => pushExamples(examples, exampleOf(item)));
    warnings.push({
      code: 'NO_NUMERIC_IDENTIFIER',
      severity: 'warning',
      message: 'Some filenames have no numeric identifier.',
      count: noNumeric.length,
      examples
    });
  }

  const multipleRuns = analyzed.filter((item) => item.runs.length > 1);
  if (multipleRuns.length) {
    const examples = [];
    multipleRuns.forEach((item) => pushExamples(examples, exampleOf(item)));
    warnings.push({
      code: 'MULTIPLE_NUMERIC_RUNS',
      severity: 'warning',
      message: 'Some filenames have ambiguous numbering with multiple numbers.',
      count: multipleRuns.length,
      examples
    });
  }

  let portrait = 0;
  let landscape = 0;
  const extreme = [];
  for (const item of analyzed) {
    if (!item.width || !item.height) continue;
    if (item.height > item.width) portrait += 1;
    else if (item.width > item.height) landscape += 1;
    const ratio = Math.max(item.width, item.height) / Math.min(item.width, item.height);
    if (ratio > 8) extreme.push(item);
  }
  if (portrait > 0 && landscape > 0) {
    const examples = [];
    pushExamples(examples, exampleOf(analyzed.find((item) => item.width && item.height && item.width > item.height)));
    warnings.push({
      code: 'MIXED_ORIENTATION',
      severity: 'info',
      message: 'Mixed portrait and landscape pages detected.',
      count: Math.min(portrait, landscape),
      examples
    });
  }
  if (extreme.length) {
    const examples = [];
    extreme.forEach((item) => pushExamples(examples, exampleOf(item)));
    warnings.push({
      code: 'EXTREME_ASPECT_RATIO',
      severity: 'info',
      message: 'Some pages have an extreme aspect ratio.',
      count: extreme.length,
      examples
    });
  }

  return warnings;
}

// --- Manifest ---------------------------------------------------------------

function pageObjectKey(prefix, page) {
  return `${prefix}pages/${String(page.index).padStart(4, '0')}.${page.extension}`;
}

export function buildManifest({ comicId, chapterId, version = 1, archive, pages }) {
  const prefix = buildB2Prefix(comicId, chapterId, version);
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    comicId,
    chapterId,
    version,
    original: {
      key: `${prefix}original.cbz`,
      size: archive.size,
      sha256: archive.sha256,
      contentType: 'application/zip'
    },
    pageCount: pages.length,
    pages: pages.map((page) => ({
      index: page.index,
      sourceName: page.sourceName,
      key: pageObjectKey(prefix, page),
      contentType: page.contentType,
      size: page.size,
      sha256: page.sha256,
      width: page.width,
      height: page.height
    }))
  };
}

export function validateManifest(manifest) {
  const fail = (message) => { throw ingestionError(`Invalid manifest: ${message}`, 'InvalidManifest'); };
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) fail('manifest must be an object.');
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) fail(`schemaVersion must be ${MANIFEST_SCHEMA_VERSION}.`);
  try {
    validateSafeId(manifest.comicId, 'comicId');
    validateSafeId(manifest.chapterId, 'chapterId');
    validateVersion(manifest.version);
  } catch (error) {
    fail(error.message);
  }
  const prefix = buildB2Prefix(manifest.comicId, manifest.chapterId, manifest.version);

  const original = manifest.original;
  if (original === null || typeof original !== 'object') fail('original must be an object.');
  if (original.key !== `${prefix}original.cbz`) fail('original.key does not match the expected versioned layout.');
  if (!Number.isSafeInteger(original.size) || original.size <= 0) fail('original.size must be a positive integer.');
  if (!SHA256_HEX_PATTERN.test(original.sha256 || '')) fail('original.sha256 must be a 64-character lowercase hex SHA-256.');
  if (original.contentType !== undefined && original.contentType !== 'application/zip') {
    fail('original.contentType must be application/zip when present.');
  }

  if (!Number.isSafeInteger(manifest.pageCount) || manifest.pageCount <= 0) fail('pageCount must be a positive integer.');
  if (!Array.isArray(manifest.pages)) fail('pages must be an array.');
  if (manifest.pages.length !== manifest.pageCount) fail('pages.length must equal pageCount.');

  manifest.pages.forEach((page, position) => {
    if (page === null || typeof page !== 'object') fail(`pages[${position}] must be an object.`);
    if (page.index !== position) fail(`pages[${position}].index must be ${position} (zero-based, central-directory order).`);
    if (typeof page.sourceName !== 'string' || !page.sourceName) fail(`pages[${position}].sourceName must be a non-empty string.`);
    const keyExtension = typeof page.key === 'string' && page.key.includes('.')
      ? page.key.slice(page.key.lastIndexOf('.') + 1)
      : undefined;
    const expectedFormat = keyExtension ? FORMAT_BY_EXTENSION[keyExtension] : undefined;
    if (!expectedFormat) fail(`pages[${position}].key has an unsupported extension.`);
    if (page.key !== `${prefix}pages/${String(position).padStart(4, '0')}.${keyExtension}`) {
      fail(`pages[${position}].key does not match the expected versioned layout.`);
    }
    if (page.contentType !== CONTENT_TYPE_BY_FORMAT[expectedFormat]) {
      fail(`pages[${position}].contentType does not match its image format.`);
    }
    if (!Number.isSafeInteger(page.size) || page.size <= 0) fail(`pages[${position}].size must be a positive integer.`);
    if (!SHA256_HEX_PATTERN.test(page.sha256 || '')) fail(`pages[${position}].sha256 must be a 64-character lowercase hex SHA-256.`);
    if (!Number.isSafeInteger(page.width) || page.width <= 0) fail(`pages[${position}].width must be a positive integer.`);
    if (!Number.isSafeInteger(page.height) || page.height <= 0) fail(`pages[${position}].height must be a positive integer.`);
  });
  return true;
}

// --- B2 ingestion -----------------------------------------------------------

function pushUnique(list, value) {
  if (!list.includes(value)) list.push(value);
}

function attachTracking(error, tracking, failedKey) {
  if (error && typeof error === 'object') {
    error.attemptedKeys = [...tracking.attemptedKeys];
    error.uploadedKeys = [...tracking.uploadedKeys];
    error.verifiedKeys = [...tracking.verifiedKeys];
    error.skippedKeys = [...tracking.skippedKeys];
    if (failedKey && !error.failedKey) error.failedKey = failedKey;
  }
  return error;
}

async function hashDownloadStream(stream, expectedSize, key) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (expectedSize !== null && size > expectedSize) {
      if (typeof stream.destroy === 'function') stream.destroy();
      throw ingestionError(
        `Existing object is larger than expected (${size} > ${expectedSize} bytes): ${key}`,
        'ConflictingExistingObject',
        { failedKey: key }
      );
    }
    hash.update(buffer);
  }
  return { size, sha256: hash.digest('hex') };
}

// Decide whether an object that already exists in B2 may be skipped. Its key
// alone is never trusted: size must match, stored SHA-256 metadata must
// match when present, and whenever metadata is missing (or metadata and
// content disagree) the object is downloaded and hashed. A present-but-wrong
// metadata value is a conflict even if the content hashes correctly, because
// it cannot be repaired without overwriting.
async function proveExistingObject({ storage, key, head, expectedSize, expectedSha256, retry }) {
  const conflict = (detail) => ingestionError(
    `Existing object conflicts with the expected object (${detail}): ${key}`,
    'ConflictingExistingObject',
    { failedKey: key }
  );
  if (head.size !== expectedSize) {
    throw conflict(`size ${head.size} != expected ${expectedSize}`);
  }
  const storedSha = typeof head.metadata?.sha256 === 'string' ? head.metadata.sha256.toLowerCase() : null;
  if (storedSha === expectedSha256) return;
  const downloaded = await withRetry(async () => {
    const stream = await storage.downloadB2Object(key);
    return hashDownloadStream(stream, expectedSize, key);
  }, retry);
  if (downloaded.size !== expectedSize || downloaded.sha256 !== expectedSha256) {
    throw conflict(`downloaded content size/SHA-256 mismatch (size ${downloaded.size}, sha256 ${downloaded.sha256 === expectedSha256 ? 'matches' : 'differs'})`);
  }
  if (storedSha !== null) {
    throw conflict('content matches but stored SHA-256 metadata is inconsistent');
  }
  // Metadata was absent; content hash proves the object.
}

// Upload (or, in resume mode, adopt a proven existing) one object, then
// verify it by HEAD (size + stored SHA-256 metadata). Tracking distinguishes
// attempted, uploaded (PUT succeeded), and verified keys, including the key
// whose verification failed. Every PUT attempt gets a fresh body from
// openBody(), with bounded transient retries.
async function ensureB2Object({ storage, key, contentType, expectedSize, expectedSha256, openBody, resume, retry, tracking }) {
  if (resume) {
    let head;
    try {
      head = await withRetry(() => storage.headB2Object(key), retry);
    } catch (error) {
      throw attachTracking(error, tracking, key);
    }
    if (head.exists) {
      try {
        await proveExistingObject({ storage, key, head, expectedSize, expectedSha256, retry });
      } catch (error) {
        throw attachTracking(error, tracking, key);
      }
      pushUnique(tracking.verifiedKeys, key);
      pushUnique(tracking.skippedKeys, key);
      return { skipped: true };
    }
  }

  pushUnique(tracking.attemptedKeys, key);
  try {
    await withRetry(() => storage.uploadB2Object({
      key,
      body: openBody(),
      contentType,
      metadata: { sha256: expectedSha256 },
      overwrite: false
    }), retry);
  } catch (error) {
    throw attachTracking(error, tracking, key);
  }
  // The object now exists in B2 even if verification below fails.
  pushUnique(tracking.uploadedKeys, key);

  let head;
  try {
    head = await withRetry(() => storage.headB2Object(key), retry);
  } catch (error) {
    if (error && typeof error === 'object') error.verificationFailed = true;
    throw attachTracking(error, tracking, key);
  }
  const storedSha = typeof head.metadata?.sha256 === 'string' ? head.metadata.sha256.toLowerCase() : null;
  if (!head.exists || head.size !== expectedSize || storedSha !== expectedSha256) {
    const error = ingestionError(
      `Uploaded object failed post-upload verification (exists=${Boolean(head.exists)}, size=${head.size} vs expected ${expectedSize}, metadata SHA-256 ${storedSha === expectedSha256 ? 'matches' : 'differs'}): ${key}`,
      'VerificationFailed',
      { failedKey: key, verificationFailed: true }
    );
    throw attachTracking(error, tracking, key);
  }
  pushUnique(tracking.verifiedKeys, key);
  return { skipped: false };
}

async function collectDownloadLimited(storage, key, maxBytes) {
  const stream = await storage.downloadB2Object(key);
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      if (typeof stream.destroy === 'function') stream.destroy();
      throw ingestionError(
        `Existing manifest is larger than expected (${total} bytes so far, cap ${maxBytes}): ${key}`,
        'ConflictingExistingObject',
        { failedKey: key }
      );
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

// Manifests are verified by content, never by key existence: in resume mode
// an existing manifest is downloaded, hashed, parsed, validated, and
// reconciled field-by-field against the manifest built from the current
// source before it may be skipped.
async function ensureManifestObject({ storage, key, manifestBody, manifestSha256, expectedManifest, resume, retry, tracking }) {
  if (resume) {
    let head;
    try {
      head = await withRetry(() => storage.headB2Object(key), retry);
    } catch (error) {
      throw attachTracking(error, tracking, key);
    }
    if (head.exists) {
      const conflict = (detail) => attachTracking(
        ingestionError(`Existing manifest conflicts with the expected manifest (${detail}): ${key}`, 'ConflictingExistingObject', { failedKey: key }),
        tracking,
        key
      );
      let bytes;
      try {
        bytes = await withRetry(() => collectDownloadLimited(storage, key, Math.max(1024 * 1024, manifestBody.length * 4)), retry);
      } catch (error) {
        if (error instanceof CbzIngestionError && error.code === 'ConflictingExistingObject') throw attachTracking(error, tracking, key);
        throw attachTracking(error, tracking, key);
      }
      let parsed;
      try {
        parsed = JSON.parse(bytes.toString('utf8'));
      } catch {
        throw conflict('existing manifest is not valid JSON');
      }
      try {
        validateManifest(parsed);
      } catch {
        throw conflict('existing manifest fails schema/layout validation');
      }
      if (!isDeepStrictEqual(parsed, expectedManifest)) {
        throw conflict('existing manifest contents differ from the manifest built from the current source');
      }
      pushUnique(tracking.verifiedKeys, key);
      pushUnique(tracking.skippedKeys, key);
      return { skipped: true };
    }
  }
  return ensureB2Object({
    storage,
    key,
    contentType: 'application/json',
    expectedSize: manifestBody.length,
    expectedSha256: manifestSha256,
    openBody: () => manifestBody,
    resume: false,
    retry,
    tracking
  });
}

// Ingest a local CBZ to B2 under comics/{comicId}/chapters/{chapterId}/v{version}/.
//
// Upload order is strictly: original.cbz, then pages in index order, then
// manifest.json last. Every object is verified (HEAD size + stored SHA-256
// metadata) before the next upload begins, and the manifest is published
// only after all of them pass. On any failure the thrown CbzIngestionError
// carries `stage` and `uploadedKeys`; partially uploaded objects are left
// in place (never auto-deleted) for inspection, with tracking that
// distinguishes attempted / uploaded / verified / skipped keys. Pass
// resume:true to adopt (never overwrite) existing objects that are proven
// correct by size + SHA-256 metadata, falling back to a download-and-hash
// proof; transient upload failures are retried a bounded number of times
// with a fresh body stream per attempt (options.retry / options.sleep).
// Existing objects are never overwritten. `options.storage` may inject an object with the same
// {checkB2Connection, uploadB2Object, headB2Object} surface (used by tests
// with an in-memory fake); it defaults to the real Phase 1A B2 module.
export async function ingestCbzFile(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Ingestion options object is required.');
  }
  const { filePath, comicId, chapterId, version = 1, tempRoot } = options;
  const limits = resolveLimits(options.limits);
  const resume = options.resume === true;
  const retry = resolveRetryOptions(options.retry, options.sleep);
  const storage = options.storage === undefined ? defaultStorage : options.storage;
  const requiredMethods = resume
    ? ['checkB2Connection', 'uploadB2Object', 'headB2Object', 'downloadB2Object']
    : ['checkB2Connection', 'uploadB2Object', 'headB2Object'];
  for (const method of requiredMethods) {
    if (!storage || typeof storage[method] !== 'function') {
      throw new TypeError(`storage.${method} must be a function.`);
    }
  }
  // Validate identifiers up front, before any extraction or upload work.
  const prefix = buildB2Prefix(comicId, chapterId, version);

  const tracking = { attemptedKeys: [], uploadedKeys: [], verifiedKeys: [], skippedKeys: [] };
  let stage = 'prepare';
  let prepared = null;
  try {
    prepared = await prepareCbzArchive(filePath, limits, tempRoot);

    stage = 'build-manifest';
    const manifest = buildManifest({
      comicId,
      chapterId,
      version: validateVersion(version),
      archive: prepared.archive,
      pages: prepared.pages
    });
    validateManifest(manifest);
    const manifestBody = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const manifestSha256 = createHash('sha256').update(manifestBody).digest('hex');

    stage = 'connection-check';
    const connection = await storage.checkB2Connection();
    if (!connection || connection.ok !== true) {
      const code = typeof connection?.code === 'string' && connection.code ? sanitizedCode(connection) : 'B2Unavailable';
      throw ingestionError('Backblaze B2 bucket check failed; refusing to upload.', code);
    }

    stage = 'upload-original';
    await ensureB2Object({
      storage,
      key: manifest.original.key,
      contentType: 'application/zip',
      expectedSize: manifest.original.size,
      expectedSha256: manifest.original.sha256,
      openBody: () => fs.createReadStream(filePath),
      resume,
      retry,
      tracking
    });

    for (const page of prepared.pages) {
      stage = `upload-page-${page.index}`;
      await ensureB2Object({
        storage,
        key: pageObjectKey(prefix, page),
        contentType: page.contentType,
        expectedSize: page.size,
        expectedSha256: page.sha256,
        openBody: () => fs.createReadStream(page.tempPath),
        resume,
        retry,
        tracking
      });
    }

    stage = 'upload-manifest';
    await ensureManifestObject({
      storage,
      key: `${prefix}manifest.json`,
      manifestBody,
      manifestSha256,
      expectedManifest: manifest,
      resume,
      retry,
      tracking
    });

    return {
      manifest,
      prefix,
      pageCount: manifest.pageCount,
      // All objects proven present for this chapter (uploaded now or
      // resume-skipped), in ensured order, manifest last.
      objectKeys: [...tracking.verifiedKeys],
      // Objects whose PUT succeeded during this run (excludes skips).
      uploadedKeys: [...tracking.uploadedKeys],
      attemptedKeys: [...tracking.attemptedKeys],
      verifiedKeys: [...tracking.verifiedKeys],
      skippedKeys: [...tracking.skippedKeys]
    };
  } catch (error) {
    const failedKey = typeof error?.failedKey === 'string' ? error.failedKey : null;
    const effectiveStage = error?.verificationFailed && stage.startsWith('upload-')
      ? stage.replace('upload-', 'verify-')
      : stage;
    if (error instanceof CbzIngestionError) {
      attachTracking(error, tracking, failedKey);
      if (!error.stage) error.stage = effectiveStage;
      throw error;
    }
    const wrapped = ingestionError(
      `CBZ ingestion failed during stage "${effectiveStage}" (${sanitizedCode(error)}); ${tracking.uploadedKeys.length} object(s) had been uploaded and were left in place.`,
      sanitizedCode(error),
      { stage: effectiveStage, failedKey, verificationFailed: Boolean(error?.verificationFailed) }
    );
    throw attachTracking(wrapped, tracking, failedKey);
  } finally {
    if (prepared) await prepared.cleanup();
  }
}
