/* Pace Academy Service Worker — Student-Only Offline PWA Engine */
const SW_VERSION = 'pace-pwa-v3';
const STATIC_CACHE = `pace-static-${SW_VERSION}`;
const STUDENT_PAGE_CACHE = `pace-student-pages-${SW_VERSION}`;
const STUDENT_MEDIA_CACHE = `pace-student-media-${SW_VERSION}`;
const META_CACHE = 'pace-pwa-meta-v1';
const META_URL = '/__pace_pwa_meta__';

const MAX_CACHED_VIDEOS = 15;
const VIDEO_STORAGE_CAP_BYTES = 350 * 1024 * 1024; // 350 MB soft cap

const PRECACHE_STATIC = [
    '/offline',
    '/manifest.webmanifest',
    '/static/css/tailwind.min.css',
    '/static/js/pace-pwa-install.js',
    '/static/js/pace-pwa.js',
    '/static/images/favicon.svg',
    '/static/icons/icon-192.png',
    '/static/icons/icon-512.png',
];

const NEVER_CACHE_PREFIXES = [
    '/admin',
    '/teacher',
    '/analytics',
    '/colleague-zero',
    '/student/api/ai-tutor',
    '/student/api/career',
    '/api/execute-code',
    '/api/pwa/sync-status',
    '/api/pwa/sync-item',
    '/auth/ping-session',
    '/ping-session',
    '/logout',
];

const CDN_ALLOWLIST = [
    'cdn.tailwindcss.com',
    'cdn.jsdelivr.net',
    'cdnjs.cloudflare.com',
    'unpkg.com',
    'cdn.quilljs.com',
    'fonts.googleapis.com',
    'fonts.gstatic.com',
];

async function getMeta() {
    try {
        const cache = await caches.open(META_CACHE);
        const res = await cache.match(META_URL);
        if (res) return await res.json();
    } catch (e) {}
    return { offlineEnabled: false, role: 'guest', userId: null };
}

async function setMeta(meta) {
    try {
        const cache = await caches.open(META_CACHE);
        await cache.put(
            META_URL,
            new Response(JSON.stringify(meta), {
                headers: { 'Content-Type': 'application/json' },
            })
        );
    } catch (e) {}
}

function isNeverCache(url) {
    if (url.origin !== self.location.origin) return false;
    return NEVER_CACHE_PREFIXES.some(
        (prefix) => url.pathname === prefix || url.pathname.startsWith(prefix + '/')
    );
}

function isStaticCdn(url) {
    return CDN_ALLOWLIST.some((host) => url.hostname === host || url.hostname.endsWith('.' + host));
}

function isVideoUrl(url) {
    const p = url.pathname.toLowerCase();
    return (
        p.endsWith('.mp4') ||
        p.endsWith('.webm') ||
        p.endsWith('.mov') ||
        (url.hostname.includes('cloudinary.com') && p.includes('/video/'))
    );
}

function isMediaAsset(url) {
    const p = url.pathname.toLowerCase();
    return (
        p.startsWith('/static/uploads/') ||
        p.startsWith('/student/view-pdf/') ||
        p.startsWith('/student/serve_certificate/') ||
        url.hostname.includes('cloudinary.com') ||
        /\.(pdf|png|jpg|jpeg|webp|gif|svg|mp4|webm|mp3|wav)$/i.test(p)
    );
}

function isStudentCacheablePage(url) {
    if (url.origin !== self.location.origin) return false;
    if (isNeverCache(url)) return false;
    return (
        url.pathname === '/login' ||
        url.pathname.startsWith('/student/')
    );
}

async function serveMediaWithRange(request, cachedResponse) {
    const rangeHeader = request.headers.get('range');
    if (!rangeHeader || !cachedResponse || cachedResponse.type === 'opaque') {
        return cachedResponse;
    }
    try {
        const buf = await cachedResponse.arrayBuffer();
        const total = buf.byteLength;
        const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
        if (!match) return new Response(buf, { status: 200, headers: cachedResponse.headers });

        const start = parseInt(match[1], 10);
        const end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
        if (start >= total || start > end) {
            return new Response(null, {
                status: 416,
                headers: { 'Content-Range': `bytes */${total}` },
            });
        }
        const slice = buf.slice(start, end + 1);
        const headers = new Headers(cachedResponse.headers);
        headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
        headers.set('Content-Length', String(slice.byteLength));
        headers.set('Accept-Ranges', 'bytes');
        return new Response(slice, { status: 206, statusText: 'Partial Content', headers });
    } catch (e) {
        return cachedResponse;
    }
}

async function pruneOldVideos(mediaCache) {
    try {
        const keys = await mediaCache.keys();
        const videoKeys = keys.filter((req) => isVideoUrl(new URL(req.url)));
        if (videoKeys.length > MAX_CACHED_VIDEOS) {
            const toDelete = videoKeys.slice(0, videoKeys.length - MAX_CACHED_VIDEOS);
            await Promise.all(toDelete.map((req) => mediaCache.delete(req)));
        }
    } catch (e) {}
}

async function hasStorageBudget() {
    try {
        if (navigator.storage && navigator.storage.estimate) {
            const est = await navigator.storage.estimate();
            if (est.quota && est.usage) {
                const free = est.quota - est.usage;
                if (free < 120 * 1024 * 1024) return false;
                if (est.usage > VIDEO_STORAGE_CAP_BYTES) return false;
            }
        }
    } catch (e) {}
    return true;
}

async function cacheCoursePack(payload, sourceClient) {
    const meta = await getMeta();
    if (!meta.offlineEnabled || meta.role !== 'student') return;

    const pages = Array.isArray(payload.pages) ? payload.pages : [];
    const assets = Array.isArray(payload.assets) ? payload.assets : [];
    const videos = Array.isArray(payload.videos) ? payload.videos : [];
    const onWifi = Boolean(payload.onWifi);

    const pageCache = await caches.open(STUDENT_PAGE_CACHE);
    const mediaCache = await caches.open(STUDENT_MEDIA_CACHE);

    let cachedPages = 0;
    let cachedAssets = 0;
    let cachedVideos = 0;

    // 1. Cache student pages & section partials (fresh copy while online; X-Pace-Offline-Prefetch caches upcoming sections cleanly)
    for (const url of pages) {
        try {
            const fetchReq = new Request(url, {
                credentials: 'same-origin',
                headers: { 'X-Pace-Offline-Prefetch': '1' },
            });
            const res = await fetch(fetchReq);
            if (res.ok && !(res.redirected && new URL(res.url).pathname === '/login')) {
                const cacheKeyReq = new Request(url, { credentials: 'same-origin' });
                await pageCache.put(cacheKeyReq, res.clone());
                cachedPages++;
            }
        } catch (e) {}
    }

    // 2. Cache lightweight images & PDFs (skip if already cached)
    for (const url of assets) {
        try {
            const parsed = new URL(url, self.location.origin);
            const existing = await mediaCache.match(parsed.href);
            if (existing) {
                cachedAssets++;
                continue;
            }
            const isSameOrigin = parsed.origin === self.location.origin;
            const req = isSameOrigin
                ? new Request(parsed.href, { credentials: 'same-origin' })
                : new Request(parsed.href, { mode: 'no-cors' });
            const res = await fetch(req);
            if (res.ok || res.type === 'opaque') {
                await mediaCache.put(parsed.href, res.clone());
                cachedAssets++;
            }
        } catch (e) {}
    }

    // 3. On Wi-Fi only: auto-cache rolling window of course videos
    if (onWifi && videos.length > 0) {
        for (const url of videos) {
            try {
                if (!(await hasStorageBudget())) break;
                const parsed = new URL(url, self.location.origin);
                const existing = await mediaCache.match(parsed.href);
                if (existing) {
                    cachedVideos++;
                    continue;
                }
                const isSameOrigin = parsed.origin === self.location.origin;
                const req = isSameOrigin
                    ? new Request(parsed.href, { credentials: 'same-origin' })
                    : new Request(parsed.href, { mode: 'cors' });
                let res;
                try {
                    res = await fetch(req);
                } catch (corsErr) {
                    if (!isSameOrigin) {
                        res = await fetch(new Request(parsed.href, { mode: 'no-cors' }));
                    }
                }
                if (res && (res.ok || res.type === 'opaque')) {
                    await mediaCache.put(parsed.href, res.clone());
                    cachedVideos++;
                }
            } catch (e) {}
        }
        await pruneOldVideos(mediaCache);
    }

    const allClients = await self.clients.matchAll({ includeUncontrolled: true });
    for (const client of allClients) {
        client.postMessage({
            type: 'CACHE_PACK_DONE',
            cachedPages,
            cachedAssets,
            cachedVideos,
            onWifi,
        });
    }
}

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches
            .open(STATIC_CACHE)
            .then((cache) =>
                Promise.all(
                    PRECACHE_STATIC.map((u) =>
                        cache.add(new Request(u, { cache: 'reload' })).catch(() => {})
                    )
                )
            )
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    const keep = new Set([STATIC_CACHE, STUDENT_PAGE_CACHE, STUDENT_MEDIA_CACHE, META_CACHE]);
    event.waitUntil(
        caches
            .keys()
            .then((keys) => Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('message', (event) => {
    const data = event.data || {};
    if (data.type === 'SKIP_WAITING') {
        self.skipWaiting();
        return;
    }

    if (data.type === 'SET_ROLE') {
        event.waitUntil(
            (async () => {
                const prev = await getMeta();
                if (data.role === 'student') {
                    // If switching between two different student accounts on a shared device, clear prior student pages
                    if (prev.userId && data.userId && String(prev.userId) !== String(data.userId)) {
                        await caches.delete(STUDENT_PAGE_CACHE);
                    }
                    await setMeta({ offlineEnabled: true, role: 'student', userId: data.userId || null });
                } else {
                    // Teacher / Admin / Guest: strictly disable offline mode & purge student HTML caches (POPIA-safe)
                    await setMeta({ offlineEnabled: false, role: data.role || 'staff', userId: null });
                    await caches.delete(STUDENT_PAGE_CACHE);
                }
            })()
        );
        return;
    }

    if (data.type === 'LOGOUT') {
        event.waitUntil(
            (async () => {
                await setMeta({ offlineEnabled: false, role: 'guest', userId: null });
                await caches.delete(STUDENT_PAGE_CACHE);
            })()
        );
        return;
    }

    if (data.type === 'CACHE_COURSE_PACK') {
        event.waitUntil(cacheCoursePack(data, event.source));
    }
});

self.addEventListener('sync', (event) => {
    if (event.tag === 'pace-offline-sync') {
        event.waitUntil(
            self.clients.matchAll({ includeUncontrolled: true }).then((clients) => {
                for (const client of clients) {
                    client.postMessage({ type: 'TRIGGER_SYNC' });
                }
            })
        );
    }
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return;

    const url = new URL(request.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

    // 1. Strictly online-only routes (Admin, Teacher, AI, Auth ping)
    if (isNeverCache(url)) {
        event.respondWith(
            fetch(request).catch(async () => {
                if (request.mode === 'navigate') {
                    const staticCache = await caches.open(STATIC_CACHE);
                    return (
                        (await staticCache.match('/offline')) ||
                        new Response('Internet connection required.', {
                            status: 503,
                            headers: { 'Content-Type': 'text/plain' },
                        })
                    );
                }
                return new Response(
                    JSON.stringify({ ok: false, offline: true, error: 'Internet connection required.' }),
                    { status: 503, headers: { 'Content-Type': 'application/json' } }
                );
            })
        );
        return;
    }

    // 2. App shell static assets & CDN libraries: Stale-While-Revalidate
    if (
        (url.origin === self.location.origin &&
            (url.pathname.startsWith('/static/css/') ||
                url.pathname.startsWith('/static/js/') ||
                url.pathname.startsWith('/static/icons/') ||
                url.pathname === '/static/images/favicon.svg' ||
                url.pathname === '/manifest.webmanifest')) ||
        isStaticCdn(url)
    ) {
        event.respondWith(
            caches.open(STATIC_CACHE).then(async (cache) => {
                const cached = await cache.match(request);
                const networkPromise = fetch(request)
                    .then((res) => {
                        if (res && (res.ok || res.type === 'opaque')) {
                            cache.put(request, res.clone()).catch(() => {});
                        }
                        return res;
                    })
                    .catch(() => null);
                return cached || (await networkPromise) || new Response('', { status: 504 });
            })
        );
        return;
    }

    // 3. Course media (images, PDFs, videos): Cache-First for students with Range support
    if (isMediaAsset(url)) {
        event.respondWith(
            (async () => {
                const meta = await getMeta();
                if (meta.offlineEnabled) {
                    const mediaCache = await caches.open(STUDENT_MEDIA_CACHE);
                    const cached = await mediaCache.match(url.href);
                    if (cached) {
                        return serveMediaWithRange(request, cached);
                    }
                }
                try {
                    const res = await fetch(request);
                    if (
                        meta.offlineEnabled &&
                        res &&
                        (res.ok || res.type === 'opaque') &&
                        !isVideoUrl(url) // Videos are cached intentionally on Wi-Fi
                    ) {
                        const mediaCache = await caches.open(STUDENT_MEDIA_CACHE);
                        mediaCache.put(url.href, res.clone()).catch(() => {});
                    }
                    return res;
                } catch (e) {
                    return new Response('', { status: 503 });
                }
            })()
        );
        return;
    }

    // 4. Student pages & HTMX section partials: Network-First with Student-Only Cache Fallback
    if (isStudentCacheablePage(url)) {
        event.respondWith(
            (async () => {
                const meta = await getMeta();
                const pageCache = await caches.open(STUDENT_PAGE_CACHE);
                try {
                    const res = await fetch(request);
                    // Only cache valid student responses (never cache redirects to /login)
                    if (
                        meta.offlineEnabled &&
                        res.ok &&
                        !(res.redirected && new URL(res.url).pathname === '/login')
                    ) {
                        pageCache.put(request, res.clone()).catch(() => {});
                    }
                    return res;
                } catch (err) {
                    if (meta.offlineEnabled) {
                        // Exact match first, then pathname+search, then pathname
                        let cached = await pageCache.match(request);
                        if (!cached && url.pathname === '/login') {
                            // Installed PWA launched offline while student has cached dashboard
                            cached =
                                (await pageCache.match('/student/dashboard')) ||
                                (await pageCache.match('/login')) ||
                                (await pageCache.match('/login?source=pwa'));
                        }
                        if (!cached && url.search) {
                            cached = await pageCache.match(url.pathname + url.search);
                        }
                        if (!cached) {
                            cached = await pageCache.match(url.pathname);
                        }
                        if (cached) return cached;
                    }
                    if (request.mode === 'navigate') {
                        const staticCache = await caches.open(STATIC_CACHE);
                        const offlinePage = await staticCache.match('/offline');
                        if (offlinePage) return offlinePage;
                    }
                    const isHtmx = request.headers.get('HX-Request') === 'true';
                    return new Response(
                        '<div class="p-6 text-center bg-amber-50 border border-amber-200 rounded-2xl text-amber-900 text-sm font-medium">You are offline and this lesson has not been cached on your device yet. Connect briefly to Wi-Fi or data once so Pace Academy can save the full course for offline study.</div>',
                        {
                            status: isHtmx ? 200 : 503,
                            headers: { 'Content-Type': 'text/html', 'X-Pace-Offline-Miss': '1' },
                        }
                    );
                }
            })()
        );
        return;
    }

    // 5. All other navigation requests (e.g. iOS/desktop PWA opening / while offline)
    if (request.mode === 'navigate') {
        event.respondWith(
            fetch(request).catch(async () => {
                const meta = await getMeta();
                if (meta.offlineEnabled && url.origin === self.location.origin && url.pathname === '/') {
                    const pageCache = await caches.open(STUDENT_PAGE_CACHE);
                    const cachedDash =
                        (await pageCache.match('/student/dashboard')) ||
                        (await pageCache.match('/login?source=pwa')) ||
                        (await pageCache.match('/login'));
                    if (cachedDash) return cachedDash;
                }
                const staticCache = await caches.open(STATIC_CACHE);
                return (
                    (await staticCache.match('/offline')) ||
                    new Response('You are offline.', {
                        status: 503,
                        headers: { 'Content-Type': 'text/plain' },
                    })
                );
            })
        );
    }
});
