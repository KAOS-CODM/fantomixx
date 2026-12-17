// Server-side Backblaze B2 (S3-compatible) storage module.
//
// Credentials are always read explicitly from B2_* environment variables and
// passed to the SDK client; the default AWS credential provider chain is
// never relied on. This module must only be imported from server-side code:
// it reads secrets from the environment and must never be bundled for, or
// exposed to, the browser.
import dotenv from 'dotenv';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client
} from '@aws-sdk/client-s3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load functions/.env relative to this file (not the process working
// directory), matching the existing bare dotenv.config() convention in
// pb.js/server.js without inheriting their CWD dependence when this module
// is used standalone (e.g. from the connection test). Values already present
// in the real environment take precedence, as with dotenv defaults.
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const PLACEHOLDER_PATTERN = /placeholder|change[-_ ]?me|your[-_](secret|key|app[-_]?key)|<[^>]+>|^xxx+$/i;

let cachedConfig = null;
let client = null;

function configError(message) {
  const error = new Error(message);
  error.code = 'InvalidB2Configuration';
  return error;
}

function isPlaceholder(value) {
  return PLACEHOLDER_PATTERN.test(value);
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw configError(`Missing required environment variable: ${name}.`);
  }
  if (isPlaceholder(value)) {
    throw configError(`${name} appears to contain a placeholder value; set the real B2 configuration locally.`);
  }
  return value;
}

function validateEndpoint(rawEndpoint) {
  let url;
  try {
    url = new URL(rawEndpoint);
  } catch {
    throw configError('B2_ENDPOINT is not a valid URL.');
  }
  const isLocalHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !isLocalHttp) {
    throw configError('B2_ENDPOINT must use https (http is only accepted for localhost).');
  }
  if (url.username || url.password) {
    throw configError('B2_ENDPOINT must not contain credentials.');
  }
  if (url.search || url.hash) {
    throw configError('B2_ENDPOINT must not contain a query string or fragment.');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw configError('B2_ENDPOINT must not contain a path.');
  }
  if (!url.hostname || (!url.hostname.includes('.') && url.hostname !== 'localhost')) {
    throw configError('B2_ENDPOINT must contain a valid hostname.');
  }
  // Origin normalizes away any trailing slash.
  return url.origin;
}

function validateBucket(bucket) {
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || bucket.includes('..')) {
    throw configError('B2_BUCKET is not a valid bucket name.');
  }
  return bucket;
}

function validateRegion(region) {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(region) || region.length > 63) {
    throw configError('B2_REGION is not a valid region identifier.');
  }
  return region;
}

function getConfig() {
  if (cachedConfig) return cachedConfig;
  const accessKeyId = requiredEnv('B2_KEY_ID');
  const secretAccessKey = requiredEnv('B2_APP_KEY');
  if (/\s/.test(accessKeyId) || /\s/.test(secretAccessKey)) {
    throw configError('B2_KEY_ID and B2_APP_KEY must not contain whitespace.');
  }
  cachedConfig = {
    accessKeyId,
    secretAccessKey,
    bucket: validateBucket(requiredEnv('B2_BUCKET')),
    region: validateRegion(requiredEnv('B2_REGION')),
    endpoint: validateEndpoint(requiredEnv('B2_ENDPOINT'))
  };
  return cachedConfig;
}

// One reusable client for the process lifetime. forcePathStyle is
// intentionally omitted (SDK default addressing), subject to verification
// against B2 by the Phase 1A connection test.
function getClient() {
  if (client) return client;
  const config = getConfig();
  client = new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey
    },
    maxAttempts: 3,
    // Force IPv4 for B2 HTTPS connections. On hosts without a working
    // IPv6 route, Node's default Happy Eyeballs autoselection stalls on
    // unreachable IPv6 addresses and the connect dies with ETIMEDOUT
    // (~1.14s) before the working IPv4 path completes. The B2 endpoint
    // is reached over IPv4 only; this applies solely to this client.
    requestHandler: {
      httpsAgent: new https.Agent({ family: 4, keepAlive: true, maxSockets: 50 })
    }
  });
  return client;
}

// Reduce any SDK error to a safe code/status. The original error object is
// deliberately never attached (no `cause`) and its raw message is never
// reused, so credentials, authorization data, or signed URLs cannot leak
// through errors thrown or logged by callers.
function sanitizedError(operation, error) {
  const statusCode = Number.isInteger(error?.$metadata?.httpStatusCode)
    ? error.$metadata.httpStatusCode
    : (Number.isInteger(error?.statusCode) ? error.statusCode : undefined);
  const rawCode = typeof error?.name === 'string' && error.name ? error.name : 'UnknownError';
  const code = rawCode.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'UnknownError';
  const sanitized = new Error(
    `Backblaze B2 ${operation} failed (${code}${statusCode ? `, HTTP ${statusCode}` : ''}).`
  );
  sanitized.code = code;
  if (statusCode) sanitized.statusCode = statusCode;
  sanitized.operation = operation;
  return sanitized;
}

function toIsoString(value) {
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' ? value : null;
}

function validateObjectKey(key) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new TypeError('A non-empty object key string is required.');
  }
  if (key.startsWith('/') || key.endsWith('/') || key.includes('//') || key.includes('\\') || /[\u0000-\u001f\u007f]/.test(key)) {
    throw new TypeError('Object key must be a slash-delimited key without a leading/trailing slash, backslashes, or control characters.');
  }
  return key;
}

function validatePrefix(prefix) {
  if (typeof prefix !== 'string') {
    throw new TypeError('Prefix must be a string.');
  }
  if (prefix.includes('\\') || /[\u0000-\u001f\u007f]/.test(prefix)) {
    throw new TypeError('Prefix must not contain backslashes or control characters.');
  }
  return prefix;
}

// Verify the configured bucket is accessible. Always resolves to a sanitized
// result object; never returns credentials or raw SDK internals.
export async function checkB2Connection() {
  let config;
  try {
    config = getConfig();
  } catch (error) {
    return {
      ok: false,
      bucket: null,
      code: error.code || 'InvalidB2Configuration',
      message: 'Backblaze B2 configuration is invalid.'
    };
  }
  try {
    await getClient().send(new HeadBucketCommand({ Bucket: config.bucket }));
    return { ok: true, bucket: config.bucket };
  } catch (error) {
    const sanitized = sanitizedError('bucket check', error);
    return {
      ok: false,
      bucket: config.bucket,
      code: sanitized.code,
      ...(sanitized.statusCode ? { statusCode: sanitized.statusCode } : {}),
      message: sanitized.message
    };
  }
}

// List one page of objects under `prefix`. Pass the returned
// nextContinuationToken back in options.continuationToken to paginate.
export async function listB2Objects(prefix = '', options = {}) {
  const config = getConfig();
  const cleanPrefix = validatePrefix(prefix);
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('List options must be an object when provided.');
  }
  const maxKeys = options.maxKeys === undefined ? 100 : options.maxKeys;
  if (!Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > 1000) {
    throw new TypeError('maxKeys must be an integer between 1 and 1000.');
  }
  const commandInput = {
    Bucket: config.bucket,
    Prefix: cleanPrefix,
    MaxKeys: maxKeys
  };
  if (options.continuationToken !== undefined) {
    if (typeof options.continuationToken !== 'string' || !options.continuationToken) {
      throw new TypeError('continuationToken must be a non-empty string when provided.');
    }
    commandInput.ContinuationToken = options.continuationToken;
  }
  if (options.delimiter !== undefined) {
    if (typeof options.delimiter !== 'string' || !options.delimiter) {
      throw new TypeError('delimiter must be a non-empty string when provided.');
    }
    commandInput.Delimiter = options.delimiter;
  }

  let response;
  try {
    response = await getClient().send(new ListObjectsV2Command(commandInput));
  } catch (error) {
    throw sanitizedError('list objects', error);
  }
  const objects = (response.Contents || []).map((item) => ({
    key: item.Key,
    size: item.Size ?? null,
    etag: item.ETag ?? null,
    lastModified: toIsoString(item.LastModified),
    storageClass: item.StorageClass ?? null
  }));
  const result = {
    prefix: cleanPrefix,
    objects,
    count: objects.length,
    isTruncated: Boolean(response.IsTruncated),
    nextContinuationToken: response.NextContinuationToken ?? null
  };
  if (response.CommonPrefixes) {
    result.prefixes = response.CommonPrefixes.map((item) => item.Prefix).filter(Boolean);
  }
  return result;
}

// Upload a Buffer, Uint8Array, string, or readable/async-iterable stream.
// An explicit key and content type are required. Overwriting is refused by
// default: pass overwrite:true to replace an existing object. The existence
// check is best-effort (head-then-put is not atomic in S3).
export async function uploadB2Object(options) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('Upload options object is required.');
  }
  const config = getConfig();
  const key = validateObjectKey(options.key);
  if (typeof options.contentType !== 'string' || !options.contentType.trim()) {
    throw new TypeError('An explicit contentType string is required for uploadB2Object.');
  }
  const contentType = options.contentType.trim();
  if (/[\u0000-\u001f\u007f]/.test(contentType)) {
    throw new TypeError('contentType must not contain control characters.');
  }
  const body = options.body;
  const isStreamLike = body && (typeof body.pipe === 'function' || typeof body[Symbol.asyncIterator] === 'function');
  const isBytes = Buffer.isBuffer(body) || body instanceof Uint8Array;
  if (!isBytes && typeof body !== 'string' && !isStreamLike) {
    throw new TypeError('body is required and must be a Buffer, Uint8Array, string, or readable stream.');
  }
  const size = isBytes ? body.byteLength : (typeof body === 'string' ? Buffer.byteLength(body) : null);

  let metadata;
  if (options.metadata !== undefined) {
    if (options.metadata === null || typeof options.metadata !== 'object' || Array.isArray(options.metadata)) {
      throw new TypeError('metadata must be a plain object of string values when provided.');
    }
    metadata = {};
    for (const [metaKey, metaValue] of Object.entries(options.metadata)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(metaKey)) {
        throw new TypeError('Metadata keys must contain only letters, digits, underscores, and hyphens.');
      }
      if (typeof metaValue !== 'string') {
        throw new TypeError('Metadata values must be strings.');
      }
      metadata[metaKey.toLowerCase()] = metaValue;
    }
  }

  const overwrite = options.overwrite === true;
  if (!overwrite) {
    const existing = await headB2Object(key);
    if (existing.exists) {
      const error = new Error(`Backblaze B2 object already exists; pass overwrite:true to replace it: ${key}`);
      error.code = 'ObjectAlreadyExists';
      error.operation = 'upload object';
      throw error;
    }
  }

  let response;
  try {
    response = await getClient().send(new PutObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
      ...(size !== null ? { ContentLength: size } : {}),
      ...(metadata ? { Metadata: metadata } : {})
    }));
  } catch (error) {
    throw sanitizedError('upload object', error);
  }
  return {
    key,
    bucket: config.bucket,
    size,
    etag: response.ETag ?? null,
    overwritten: overwrite
  };
}

// Download an object as a stream. The body is returned without buffering;
// callers own consuming it and handling stream errors.
export async function downloadB2Object(key) {
  const config = getConfig();
  const cleanKey = validateObjectKey(key);
  let response;
  try {
    response = await getClient().send(new GetObjectCommand({
      Bucket: config.bucket,
      Key: cleanKey
    }));
  } catch (error) {
    throw sanitizedError('download object', error);
  }
  if (!response.Body) {
    const error = new Error('Backblaze B2 download object failed: empty response body.');
    error.code = 'EmptyResponseBody';
    error.operation = 'download object';
    throw error;
  }
  return response.Body;
}

// Verify whether an object exists and return sanitized metadata. A missing
// object resolves with exists:false instead of throwing.
export async function headB2Object(key) {
  const config = getConfig();
  const cleanKey = validateObjectKey(key);
  try {
    const response = await getClient().send(new HeadObjectCommand({
      Bucket: config.bucket,
      Key: cleanKey
    }));
    return {
      exists: true,
      key: cleanKey,
      bucket: config.bucket,
      size: response.ContentLength ?? null,
      contentType: response.ContentType ?? null,
      etag: response.ETag ?? null,
      lastModified: toIsoString(response.LastModified),
      metadata: response.Metadata || {}
    };
  } catch (error) {
    const statusCode = error?.$metadata?.httpStatusCode;
    const code = typeof error?.name === 'string' ? error.name : '';
    if (statusCode === 404 || code === 'NotFound' || code === 'NoSuchKey') {
      return {
        exists: false,
        key: cleanKey,
        bucket: config.bucket,
        size: null,
        contentType: null,
        etag: null,
        lastModified: null,
        metadata: {}
      };
    }
    throw sanitizedError('head object', error);
  }
}
