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
  ['/comic', 'text/html'],
  ['/genres', 'text/html'],
  ['/admin-login', 'text/html']
];

let failed = false;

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

try {
  const response = await fetch(`${baseUrl}/api/admin/users`);
  console.log(`${response.status === 401 ? 'PASS' : 'FAIL'} unauthenticated admin users ${response.status}`);
  if (response.status !== 401) failed = true;
} catch (error) {
  console.log(`FAIL unauthenticated admin users ${error.message}`);
  failed = true;
}

if (failed) process.exit(1);
