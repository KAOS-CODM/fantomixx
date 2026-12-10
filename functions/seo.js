import path from 'path';
import { fileURLToPath } from 'url';
import { pb } from './pb.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, '../public');

export function getBaseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) {
    return process.env.PUBLIC_BASE_URL.replace(/\/$/, '');
  }
  const forwarded = req.get('x-forwarded-proto');
  const protocol = forwarded ? forwarded.split(',')[0].trim() : req.protocol;
  return `${protocol}://${req.get('host')}`;
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeJsonLd(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function absoluteUrl(baseUrl, value) {
  if (!value) return null;
  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return null;
  }
}

function coverUrl(comic, baseUrl) {
  if (comic.cover_url) {
    try {
      const cover = new URL(comic.cover_url);
      if (cover.hostname === '127.0.0.1' || cover.hostname === 'localhost') {
        return `${baseUrl}/api/files/${comic.collectionId || comic.collectionName}/${comic.id}/${comic.cover}`;
      }
      return cover.toString();
    } catch {
      return null;
    }
  }
  if (comic.cover) {
    try {
      return pb.files.getURL(comic, comic.cover);
    } catch {
      return null;
    }
  }
  return null;
}

export async function getPublicCatalog() {
  const comics = await pb.collection('comics').getFullList({
    sort: '-updated',
    requestKey: null
  });
  return { comics };
}

export async function getComicAndChapters(id) {
  const comic = await pb.collection('comics').getOne(id, { requestKey: null });
  const chapters = await pb.collection('chapters').getFullList({
    filter: `comic_id = "${id}"`,
    sort: '+order',
    requestKey: null
  });
  return {
    comic,
    chapters: chapters.map(chapter => ({
      ...chapter,
      cbz: chapter.cbz_url ? pb.files.getURL(chapter, chapter.cbz_url) : null
    }))
  };
}

export async function sitemap(req, res, page = null) {
  const baseUrl = getBaseUrl(req);
  const { comics } = await getPublicCatalog();
  const sitemapLimit = 45000;

  if (page === null && comics.length > sitemapLimit) {
    const pageCount = Math.ceil(comics.length / sitemapLimit);
    const entries = Array.from({ length: pageCount }, (_, index) =>
      `  <sitemap>\n    <loc>${escapeXml(`${baseUrl}/sitemap-${index + 1}.xml`)}</loc>\n  </sitemap>`
    ).join('\n');
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=300');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</sitemapindex>`);
    return;
  }

  const visibleComics = page === null
    ? comics
    : comics.slice((page - 1) * sitemapLimit, page * sitemapLimit);
  const urls = new Map();

  const addUrl = (pathName, record, image) => {
    const loc = `${baseUrl}${pathName}`;
    if (!urls.has(loc)) urls.set(loc, { loc, record, image });
  };

  addUrl('/index');
  addUrl('/comic');
  addUrl('/genres');
  addUrl('/latest');
  addUrl('/about');
  addUrl('/contact');
  addUrl('/recommend');

  for (const comic of visibleComics) {
    addUrl(`/chapter?id=${encodeURIComponent(comic.id)}`, comic, coverUrl(comic, baseUrl));
    const genreNames = String(comic.genre || '').split(',').map(value => value.trim()).filter(Boolean);
    for (const genre of genreNames) {
      addUrl(`/genre?name=${encodeURIComponent(genre)}`);
    }

    let chapters = [];
    try {
      chapters = await pb.collection('chapters').getFullList({
        filter: `comic_id = "${comic.id}"`,
        sort: '+order',
        requestKey: null
      });
    } catch {
      chapters = [];
    }
    for (const chapter of chapters) {
      addUrl(`/read?comic=${encodeURIComponent(comic.id)}&chapter=${encodeURIComponent(chapter.id)}`, chapter);
    }
  }

  const entries = [...urls.values()].map(({ loc, record, image }) => {
    const lastmod = record?.updated || record?.created;
    return `  <url>\n    <loc>${escapeXml(loc)}</loc>${lastmod ? `\n    <lastmod>${escapeXml(new Date(lastmod).toISOString())}</lastmod>` : ''}${image ? `\n    <image:image>\n      <image:loc>${escapeXml(image)}</image:loc>\n    </image:image>` : ''}\n  </url>`;
  }).join('\n');

  res.set('Content-Type', 'application/xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=300');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${entries}\n</urlset>`);
}

export async function aiCatalog(req, res) {
  const baseUrl = getBaseUrl(req);
  const { comics } = await getPublicCatalog();
  const catalog = [];

  for (const comic of comics) {
    let chapters = [];
    try {
      chapters = await pb.collection('chapters').getFullList({
        filter: `comic_id = "${comic.id}"`,
        sort: '+order',
        requestKey: null
      });
    } catch {
      chapters = [];
    }
    catalog.push({
      id: comic.id,
      title: comic.title,
      description: comic.description || comic.shortdescription || null,
      shortDescription: comic.shortdescription || null,
      author: comic.author || null,
      penciller: comic.penciller || null,
      genres: String(comic.genre || '').split(',').map(value => value.trim()).filter(Boolean),
      status: comic.status || null,
      coverImageUrl: coverUrl(comic, baseUrl),
      canonicalUrl: `${baseUrl}/chapter?id=${encodeURIComponent(comic.id)}`,
      dates: {
        published: comic.created || null,
        updated: comic.updated || null
      },
      chapters: chapters.map(chapter => ({
        id: chapter.id,
        title: chapter.title || null,
        order: chapter.order ?? null,
        canonicalUrl: `${baseUrl}/read?comic=${encodeURIComponent(comic.id)}&chapter=${encodeURIComponent(chapter.id)}`
      }))
    });
  }

  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    platform: {
      name: 'Fantomixx',
      description: 'A self-hosted public comic discovery and reading platform.',
      canonicalUrl: `${baseUrl}/`,
      catalogUrl: `${baseUrl}/comic`
    },
    comics: catalog
  });
}

export async function llmsText(req, res, full = false) {
  const baseUrl = getBaseUrl(req);
  const { comics } = await getPublicCatalog();
  const genreSet = new Set();
  for (const comic of comics) {
    String(comic.genre || '').split(',').map(value => value.trim()).filter(Boolean).forEach(genre => genreSet.add(genre));
  }

  let text = [
    '# Fantomixx',
    '',
    'Fantomixx is a self-hosted comic discovery and reading platform.',
    '',
    'Public catalog:',
    `- ${baseUrl}/comic`,
    `- ${baseUrl}/genres`,
    `- Structured catalog: ${baseUrl}/ai-catalog.json`,
    `- RSS feed: ${baseUrl}/rss.xml`,
    '',
    'Comics are organized into public genre pages and individual comic detail pages. Chapters are available for supported CBZ-based comics.',
    '',
    'Content ownership remains with the respective creators and rights holders. Usage should follow applicable copyright and site terms.',
  ].join('\n');

  if (full) {
    text += `\n\n# Public catalog\n\n`;
    text += `${comics.length} comic${comics.length === 1 ? '' : 's'} are currently listed.\n\n`;
    if (genreSet.size) text += `Genres: ${[...genreSet].sort((a, b) => a.localeCompare(b)).join(', ')}\n\n`;

    for (const comic of comics) {
      text += `## ${comic.title || 'Untitled comic'}\n`;
      text += `URL: ${baseUrl}/chapter?id=${encodeURIComponent(comic.id)}\n`;
      if (comic.description || comic.shortdescription) text += `${comic.description || comic.shortdescription}\n`;
      if (comic.author) text += `Author: ${comic.author}\n`;
      if (comic.penciller) text += `Artist: ${comic.penciller}\n`;
      if (comic.genre) text += `Genres: ${comic.genre}\n`;
      if (comic.status) text += `Status: ${comic.status}\n`;
      text += '\n';
    }
  }

  res.set('Content-Type', 'text/plain; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=300');
  res.send(text);
}

export async function rss(req, res) {
  const baseUrl = getBaseUrl(req);
  const { comics } = await getPublicCatalog();
  const items = comics.slice(0, 50).map(comic => {
    const canonical = `${baseUrl}/chapter?id=${encodeURIComponent(comic.id)}`;
    const description = comic.description || comic.shortdescription || '';
    const image = coverUrl(comic, baseUrl);
    const published = comic.created ? new Date(comic.created).toUTCString() : null;
    return `  <item>\n    <title>${escapeXml(comic.title || 'Untitled comic')}</title>\n    <link>${escapeXml(canonical)}</link>\n    <guid isPermaLink="true">${escapeXml(canonical)}</guid>${published ? `\n    <pubDate>${escapeXml(published)}</pubDate>` : ''}\n    <description>${escapeXml(description)}${image ? `&lt;br/&gt;&lt;img src=&quot;${escapeXml(image)}&quot; alt=&quot;${escapeXml(comic.title || 'Comic')} cover&quot;/&gt;` : ''}</description>\n  </item>`;
  }).join('\n');

  res.set('Content-Type', 'application/rss+xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=300');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0">\n  <channel>\n    <title>Fantomixx</title>\n    <link>${escapeXml(baseUrl)}</link>\n    <description>Newest comics from the Fantomixx public catalog.</description>\n${items}\n  </channel>\n</rss>`);
}

export async function injectPublicSeo(req, res, htmlPath, next) {
  const baseUrl = getBaseUrl(req);
  let html;
  try {
    html = await import('node:fs/promises').then(({ readFile }) => readFile(htmlPath, 'utf8'));
  } catch {
    next();
    return;
  }

  let title = 'Fantomixx';
  let description = 'Discover comics and start reading on Fantomixx.';
  let canonical = `${baseUrl}${req.path}`;
  let image = null;
  let jsonLd = null;
  let robots = 'index,follow';

  const staticSeo = {
    '/': ['Fantomixx — Comics worth getting lost in', 'Discover public comics, browse genres and read chapters on Fantomixx.', 'Organization'],
    '/index': ['Fantomixx — Comics worth getting lost in', 'Discover public comics, browse genres and read chapters on Fantomixx.', 'Organization'],
    '/comic': ['Comic Library — Fantomixx', 'Browse the Fantomixx public comic library and filter by genre or status.', 'CollectionPage'],
    '/genres': ['Genres — Fantomixx', 'Explore Fantomixx comics by genre.', 'CollectionPage'],
    '/latest': ['Recently Added Comics — Fantomixx', 'Browse recently added comics in the Fantomixx public catalog.', 'CollectionPage'],
    '/genre': ['Genres — Fantomixx', 'Explore comics in this Fantomixx genre.', 'CollectionPage'],
    '/about': ['About Fantomixx', 'Learn about Fantomixx and its public comic reading experience.', 'WebPage'],
    '/contact': ['Contact Fantomixx', 'Contact Fantomixx for questions, chapter issues or feedback.', 'WebPage'],
    '/recommend': ['Recommend a Comic — Fantomixx', 'Recommend a comic or creator for the Fantomixx library.', 'WebPage'],
    '/login-signup': ['Reader Accounts — Fantomixx', 'Reader account information for Fantomixx.', 'WebPage'],
    '/login': ['Log in — Fantomixx', 'Log in to manage your Fantomixx reading list and favorites.', 'WebPage'],
    '/signup': ['Sign up — Fantomixx', 'Create a Fantomixx reader account to save comics and join discussions.', 'WebPage'],
    '/forgot-password': ['Reset your password — Fantomixx', 'Request password reset instructions for your Fantomixx account.', 'WebPage'],
    '/reset-password': ['Choose a new password — Fantomixx', 'Set a new password for your Fantomixx account.', 'WebPage'],
  };

  const staticEntry = staticSeo[req.path];
  if (staticEntry) [title, description] = staticEntry;
  if (['/login', '/signup', '/forgot-password', '/reset-password'].includes(req.path)) {
    robots = 'noindex,nofollow';
  }

  if (req.path === '/chapter') {
    const id = req.query.id;
    if (id) {
      try {
        const { comic, chapters } = await getComicAndChapters(id);
        title = `${comic.title || 'Comic'} — Fantomixx`;
        description = comic.shortdescription || comic.description || `Read ${comic.title || 'this comic'} and browse available chapters on Fantomixx.`;
        canonical = `${baseUrl}/chapter?id=${encodeURIComponent(comic.id)}`;
        image = coverUrl(comic, baseUrl);
        jsonLd = {
          '@context': 'https://schema.org',
          '@type': 'ComicSeries',
          name: comic.title,
          description: description,
          url: canonical,
          ...(image ? { image } : {}),
          ...(comic.author ? { author: { '@type': 'Person', name: comic.author } } : {}),
          ...(comic.penciller ? { creator: { '@type': 'Person', name: comic.penciller } } : {}),
          ...(comic.genre ? { genre: String(comic.genre).split(',').map(value => value.trim()).filter(Boolean) } : {}),
          ...(comic.created ? { datePublished: new Date(comic.created).toISOString() } : {}),
          ...(comic.updated ? { dateModified: new Date(comic.updated).toISOString() } : {}),
          inLanguage: 'en'
        };
      } catch {
        robots = 'noindex,follow';
      }
    } else {
      robots = 'noindex,follow';
    }
  }

  if (req.path === '/read') {
    const comicId = req.query.comic;
    const chapterId = req.query.chapter;
    if (comicId && chapterId) {
      try {
        const { comic, chapters } = await getComicAndChapters(comicId);
        const chapter = chapters.find(item => item.id === chapterId);
        if (chapter) {
          title = `${comic.title || 'Comic'} — Chapter ${chapter.title || chapter.order || ''} | Fantomixx`;
          description = `Read ${comic.title || 'comic'} chapter ${chapter.title || chapter.order || ''} on Fantomixx.`;
          canonical = `${baseUrl}/read?comic=${encodeURIComponent(comicId)}&chapter=${encodeURIComponent(chapterId)}`;
          image = coverUrl(comic, baseUrl);
          jsonLd = {
            '@context': 'https://schema.org',
            '@type': 'WebPage',
            name: title,
            description,
            url: canonical,
            ...(image ? { image } : {}),
            isPartOf: { '@type': 'WebSite', name: 'Fantomixx', url: `${baseUrl}/` }
          };
        } else {
          robots = 'noindex,follow';
        }
      } catch {
        robots = 'noindex,follow';
      }
    } else {
      robots = 'noindex,follow';
    }
  }

  if (req.path === '/genre') {
    const genre = String(req.query.name || '').trim();
    if (genre) {
      title = `${genre} Comics — Fantomixx`;
      description = `Browse Fantomixx comics in the ${genre} genre.`;
      canonical = `${baseUrl}/genre?name=${encodeURIComponent(genre)}`;
    } else {
      robots = 'noindex,follow';
    }
  }

  const orgLd = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: 'Fantomixx',
    url: `${baseUrl}/`
  };
  const breadcrumbLd = null;
  const ldItems = jsonLd ? [orgLd, jsonLd] : [orgLd];

  const meta = `
    <meta name="description" content="${escapeXml(description)}">
    <meta name="robots" content="${robots}">
    <meta name="theme-color" content="#100e12">
    <link rel="canonical" href="${escapeXml(canonical)}">
    <meta property="og:type" content="${req.path === '/chapter' || req.path === '/read' ? 'article' : 'website'}">
    <meta property="og:site_name" content="Fantomixx">
    <meta property="og:title" content="${escapeXml(title)}">
    <meta property="og:description" content="${escapeXml(description)}">
    <meta property="og:url" content="${escapeXml(canonical)}">
    ${image ? `<meta property="og:image" content="${escapeXml(image)}">` : ''}
    <meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">
    <meta name="twitter:title" content="${escapeXml(title)}">
    <meta name="twitter:description" content="${escapeXml(description)}">
    ${image ? `<meta name="twitter:image" content="${escapeXml(image)}">` : ''}
    <meta http-equiv="content-language" content="en">
    <script type="application/ld+json">${escapeJsonLd({ '@context': 'https://schema.org', '@graph': ldItems.map(item => {
      const { '@context': _context, ...rest } = item;
      return rest;
    }) })}</script>`;

  html = html.replace(/<title>[^<]*<\/title>/i, `<title>${escapeXml(title)}</title>`);
  html = html.replace('</head>', `${meta}\n  </head>`);
  res.set('Cache-Control', 'public, max-age=60');
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}

export { PUBLIC_DIR };
