import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import PocketBase from 'pocketbase';
import { canManageComment, COMMENT_EDIT_DELETE_WINDOW_MS } from './engagement.js';

const baseUrl = process.env.PUBLIC_BASE_URL || 'http://localhost:3000';

const checks = [
  ['/robots.txt', 'text/plain'],
  ['/sitemap.xml', 'application/xml'],
  ['/ai-catalog.json', 'application/json'],
  ['/llms.txt', 'text/plain'],
  ['/llms-full.txt', 'text/plain'],
  ['/rss.xml', 'application/rss+xml'],
  ['/site.webmanifest', 'application/manifest+json'],
  ['/opensearch.xml', 'application/opensearchdescription+xml'],
  ['/.well-known/security.txt', 'text/plain'],
  ['/login', 'text/html'],
  ['/signup', 'text/html'],
  ['/forgot-password', 'text/html'],
  ['/reset-password', 'text/html'],
  ['/vendor/emailjs/email.min.js', 'javascript'],
  ['/vendor/pocketbase/pocketbase.umd.js', 'javascript'],
  ['/comic', 'text/html'],
  ['/genres', 'text/html'],
  ['/admin-login', 'text/html']
];

let failed = false;

const commentCreated = Date.parse('2026-12-15T08:00:00.000Z');
const userComment = {
  author_user: 'reader-id',
  author_admin: '',
  created: new Date(commentCreated).toISOString()
};
const reader = { collectionName: 'users', id: 'reader-id' };
const commentPermissionChecks = [
  [
    'owner can manage comment before five-minute limit',
    canManageComment(userComment, reader, commentCreated + COMMENT_EDIT_DELETE_WINDOW_MS - 1),
    true
  ],
  [
    'owner cannot manage comment at five-minute limit',
    canManageComment(userComment, reader, commentCreated + COMMENT_EDIT_DELETE_WINDOW_MS),
    false
  ],
  [
    'another user cannot manage comment within time limit',
    canManageComment(userComment, { collectionName: 'users', id: 'other-reader' }, commentCreated),
    false
  ],
  [
    'admin owner can manage comment after five-minute limit',
    canManageComment(
      { author_user: '', author_admin: 'admin-id', created: userComment.created },
      { collectionName: 'admins', id: 'admin-id' },
      commentCreated + COMMENT_EDIT_DELETE_WINDOW_MS
    ),
    true
  ],
  [
    'invalid comment timestamp does not grant management access',
    canManageComment({ ...userComment, created: 'invalid' }, reader, commentCreated),
    false
  ]
];

const resetPaths = [];
const resetServer = createServer((req, res) => {
  resetPaths.push(req.url);
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    res.end('{}');
  });
});
resetServer.listen(0, '127.0.0.1');
await once(resetServer, 'listening');
try {
  const { port } = resetServer.address();
  const resetClient = new PocketBase(`http://127.0.0.1:${port}`);
  resetClient.autoCancellation(false);
  await resetClient.collection('users').requestPasswordReset('reader@example.test');
  await resetClient.collection('admins').requestPasswordReset('admin@example.test');
  await resetClient.collection('users').confirmPasswordReset(
    'test-token',
    'ValidPass123!',
    'ValidPass123!'
  );
  assert.deepEqual(resetPaths, [
    '/api/collections/users/request-password-reset',
    '/api/collections/admins/request-password-reset',
    '/api/collections/users/confirm-password-reset'
  ]);
  console.log('PASS PocketBase password reset uses the correct auth collection endpoints');
} catch (error) {
  console.log(`FAIL PocketBase password reset endpoint test ${error.message}`);
  failed = true;
} finally {
  await new Promise((resolve, reject) => {
    resetServer.close(error => error ? reject(error) : resolve());
  });
}

for (const [label, actual, expected] of commentPermissionChecks) {
  const ok = actual === expected;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
  if (!ok) failed = true;
}

for (const [path, expectedType] of checks) {
  try {
    const response = await fetch(`${baseUrl}${path}`);
    const contentType = response.headers.get('content-type') || '';
    const ok = response.ok && contentType.includes(expectedType);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${path} ${response.status} ${contentType}`);
    if (!ok) failed = true;
  } catch (error) {
    console.log(`FAIL ${path} ${error.message}`);
    failed = true;
  }
}

for (const path of ['/library', '/library.html', '/favorites', '/favorites.html', '/account', '/account.html']) {
  try {
    const response = await fetch(`${baseUrl}${path}`, { redirect: 'manual' });
    const ok = response.status === 302 && (response.headers.get('location') || '').startsWith('/login?next=');
    console.log(`${ok ? 'PASS' : 'FAIL'} unauthenticated page ${path} ${response.status}`);
    if (!ok) failed = true;
  } catch (error) {
    console.log(`FAIL unauthenticated page ${path} ${error.message}`);
    failed = true;
  }
}

for (const path of ['/api/account/profile', '/api/account/library']) {
  try {
    const response = await fetch(`${baseUrl}${path}`);
    console.log(`${response.status === 401 ? 'PASS' : 'FAIL'} unauthenticated account API ${path} ${response.status}`);
    if (response.status !== 401) failed = true;
  } catch (error) {
    console.log(`FAIL unauthenticated account API ${path} ${error.message}`);
    failed = true;
  }
}

try {
  const response = await fetch(`${baseUrl}/api/comics/000000000000000/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'Unauthenticated reply attempt', parentComment: '000000000000000' })
  });
  console.log(`${response.status === 401 ? 'PASS' : 'FAIL'} unauthenticated comment reply ${response.status}`);
  if (response.status !== 401) failed = true;
} catch (error) {
  console.log(`FAIL unauthenticated comment reply ${error.message}`);
  failed = true;
}

try {
  const response = await fetch(`${baseUrl}/api/public-config`, { cache: 'no-store' });
  const config = await response.json();
  const ok = response.ok
    && typeof config.pocketBaseUrl === 'string'
    && typeof config.emailjs?.serviceId === 'string'
    && typeof config.emailjs?.templateId === 'string'
    && typeof config.emailjs?.publicKey === 'string'
    && !Object.keys(config).some(key => /private|secret/i.test(key))
    && !Object.keys(config.emailjs).some(key => /private|secret/i.test(key));
  console.log(`${ok ? 'PASS' : 'FAIL'} public runtime config excludes privileged credentials ${response.status}`);
  if (!ok) failed = true;
} catch (error) {
  console.log(`FAIL public runtime config ${error.message}`);
  failed = true;
}

try {
  const response = await fetch(`${baseUrl}/api/admin/users`);
  console.log(`${response.status === 401 ? 'PASS' : 'FAIL'} unauthenticated admin users ${response.status}`);
  if (response.status !== 401) failed = true;
} catch (error) {
  console.log(`FAIL unauthenticated admin users ${error.message}`);
  failed = true;
}

if (failed) process.exit(1);
