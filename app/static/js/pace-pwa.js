/* Pace Academy Student-Only Offline Engine (Auto-Cache + Offline Auto-Advance + Resilient Sync Queue) */
(function () {
    'use strict';

    const ctx = window.PACE_PWA_CONTEXT || {};
    const role = (ctx.role || '').toLowerCase();
    const userId = ctx.userId ? String(ctx.userId) : null;
    const DB_NAME = 'pace_offline_db';
    const DB_VERSION = 1;
    const SYNC_STORE = 'sync_queue';
    const PROFILE_STORE = 'offline_profile';
    const AUTO_CACHE_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes

    let isSyncing = false;
    let isCaching = false;
    let cachedSummary = null;
    let syncRetryTimer = null;

    function postToSw(msg) {
        if (!('serviceWorker' in navigator)) return;
        const send = function (worker) {
            try {
                if (worker) worker.postMessage(msg);
            } catch (e) {}
        };
        if (navigator.serviceWorker.controller) {
            send(navigator.serviceWorker.controller);
        } else {
            navigator.serviceWorker.ready
                .then(function (reg) {
                    send(reg.active);
                })
                .catch(function () {});
        }
    }

    // ===== STRICT ROLE ISOLATION: NON-STUDENTS NEVER USE OFFLINE MODE =====
    if (role && role !== 'student') {
        try {
            localStorage.setItem('pace_pwa_role', role);
        } catch (e) {}
        postToSw({ type: 'SET_ROLE', role: role, userId: null });
        return;
    }

    if (role !== 'student' || !userId) {
        return;
    }

    try {
        localStorage.setItem('pace_pwa_role', 'student');
    } catch (e) {}

    postToSw({ type: 'SET_ROLE', role: 'student', userId: userId });

    const LOCAL_DONE_KEY = `pace_offline_completed_${userId}`;

    function getOfflineCompletedIds() {
        try {
            const raw = localStorage.getItem(LOCAL_DONE_KEY);
            const arr = raw ? JSON.parse(raw) : [];
            return Array.isArray(arr) ? arr.map(String) : [];
        } catch (e) {
            return [];
        }
    }

    function addOfflineCompletedId(secId) {
        if (!secId) return;
        try {
            const set = new Set(getOfflineCompletedIds());
            set.add(String(secId));
            localStorage.setItem(LOCAL_DONE_KEY, JSON.stringify(Array.from(set)));
        } catch (e) {}
    }

    function removeOfflineCompletedIds(secIds) {
        if (!secIds || !secIds.length) return;
        try {
            const removeSet = new Set(secIds.map(String));
            const remaining = getOfflineCompletedIds().filter(function (id) {
                return !removeSet.has(String(id));
            });
            if (remaining.length) {
                localStorage.setItem(LOCAL_DONE_KEY, JSON.stringify(remaining));
            } else {
                localStorage.removeItem(LOCAL_DONE_KEY);
            }
        } catch (e) {}
    }

    // ===== INDEXEDDB HELPERS =====
    function openDb() {
        return new Promise(function (resolve, reject) {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = function (e) {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(SYNC_STORE)) {
                    const store = db.createObjectStore(SYNC_STORE, { keyPath: 'id', autoIncrement: true });
                    store.createIndex('userId', 'userId', { unique: false });
                }
                if (!db.objectStoreNames.contains(PROFILE_STORE)) {
                    db.createObjectStore(PROFILE_STORE, { keyPath: 'key' });
                }
            };
            req.onsuccess = function () {
                resolve(req.result);
            };
            req.onerror = function () {
                reject(req.error);
            };
        });
    }

    async function saveOfflineProfile() {
        try {
            const db = await openDb();
            const tx = db.transaction(PROFILE_STORE, 'readwrite');
            tx.objectStore(PROFILE_STORE).put({
                key: 'active_student',
                userId: userId,
                role: 'student',
                updatedAt: Date.now(),
                expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
            });
        } catch (e) {}
    }

    async function clearOfflineProfile() {
        try {
            const db = await openDb();
            const tx = db.transaction(PROFILE_STORE, 'readwrite');
            tx.objectStore(PROFILE_STORE).delete('active_student');
        } catch (e) {}
    }

    async function getQueuedItemsForUser() {
        try {
            const db = await openDb();
            return await new Promise(function (resolve, reject) {
                const tx = db.transaction(SYNC_STORE, 'readonly');
                const req = tx.objectStore(SYNC_STORE).getAll();
                req.onsuccess = function () {
                    const all = req.result || [];
                    const mine = all
                        .filter(function (item) {
                            return String(item.userId) === userId;
                        })
                        .sort(function (a, b) {
                            return (a.id || 0) - (b.id || 0);
                        });
                    resolve(mine);
                };
                req.onerror = function () {
                    reject(req.error);
                };
            });
        } catch (e) {
            return [];
        }
    }

    async function enqueueOfflineAction(item) {
        // Deduplicate repeated clicks on Mark Complete for the same section
        if (item.kind === 'section_complete' && item.sectionId) {
            const existing = await getQueuedItemsForUser();
            const dup = existing.find(function (x) {
                return x.kind === 'section_complete' && String(x.sectionId || '') === String(item.sectionId);
            });
            if (dup) return dup.id;
        }

        const db = await openDb();
        return new Promise(function (resolve, reject) {
            const tx = db.transaction(SYNC_STORE, 'readwrite');
            const record = Object.assign(
                {
                    userId: userId,
                    createdAt: Date.now(),
                    attempts: 0,
                },
                item
            );
            const req = tx.objectStore(SYNC_STORE).add(record);
            req.onsuccess = function () {
                resolve(req.result);
            };
            req.onerror = function () {
                reject(req.error);
            };
        });
    }

    async function removeQueuedItem(id) {
        try {
            const db = await openDb();
            return await new Promise(function (resolve) {
                const tx = db.transaction(SYNC_STORE, 'readwrite');
                tx.objectStore(SYNC_STORE).delete(id);
                tx.oncomplete = function () {
                    resolve();
                };
                tx.onerror = function () {
                    resolve();
                };
            });
        } catch (e) {}
    }

    // ===== TOAST & STATUS PILL UI =====
    function showPwaToast(title, message, tone) {
        let container = document.getElementById('toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'toast-container';
            container.className = 'fixed top-20 right-6 z-[9999] flex flex-col gap-3 pointer-events-none';
            document.body.appendChild(container);
        }
        const colors = {
            success: { border: 'border-emerald-200', bg: 'bg-emerald-100 text-emerald-700', txt: 'text-emerald-700', icon: '✓' },
            warning: { border: 'border-amber-200', bg: 'bg-amber-100 text-amber-700', txt: 'text-amber-700', icon: '⏳' },
            info: { border: 'border-blue-200', bg: 'bg-blue-100 text-blue-700', txt: 'text-blue-700', icon: 'ℹ' },
        };
        const c = colors[tone || 'info'] || colors.info;
        const el = document.createElement('div');
        el.className = `toast-item pointer-events-auto flex items-start gap-3 bg-white rounded-2xl shadow-2xl border ${c.border} p-4 relative max-w-sm`;
        el.innerHTML = `
            <div class="flex-shrink-0 w-9 h-9 rounded-xl flex items-center justify-center font-black ${c.bg}">${c.icon}</div>
            <div class="flex-1 min-w-0">
                <p class="text-xs font-black uppercase tracking-wider ${c.txt}">${title}</p>
                <p class="text-xs text-gray-600 mt-0.5 leading-snug">${message}</p>
            </div>
            <button type="button" onclick="this.closest('.toast-item').remove()" class="flex-shrink-0 text-gray-400 hover:text-gray-600 text-xs font-bold">✕</button>
        `;
        container.appendChild(el);
        setTimeout(function () {
            if (el.parentNode) el.remove();
        }, 5500);
    }

    async function refreshStatusPill() {
        const pill = document.getElementById('pace-pwa-status-pill');
        if (!pill) return;
        const queued = await getQueuedItemsForUser();
        const qCount = queued.length;
        const online = navigator.onLine;

        if (!online) {
            pill.className =
                'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800 border border-amber-200';
            pill.innerHTML = `<span class="w-2 h-2 rounded-full bg-amber-500"></span><span>Offline${qCount > 0 ? ' · ' + qCount + ' saved' : ''}</span>`;
            pill.title = 'You are studying offline. Completed lessons, quizzes & assignments will sync automatically once data returns.';
            pill.onclick = null;
            pill.classList.remove('hidden');
            return;
        }

        if (isSyncing && qCount > 0) {
            pill.className =
                'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-blue-100 text-blue-800 border border-blue-200';
            pill.innerHTML = `<span class="w-2 h-2 rounded-full bg-blue-600 animate-ping"></span><span>Syncing ${qCount}...</span>`;
            pill.classList.remove('hidden');
            return;
        }

        if (qCount > 0) {
            pill.className =
                'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800 border border-amber-200 cursor-pointer';
            pill.innerHTML = `<span class="w-2 h-2 rounded-full bg-amber-500"></span><span>${qCount} pending sync</span>`;
            pill.title = 'Click to sync saved offline work now';
            pill.onclick = function () {
                syncOfflineQueue(true);
            };
            pill.classList.remove('hidden');
            return;
        }

        if (isCaching) {
            pill.className =
                'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-blue-50 text-blue-700 border border-blue-100';
            pill.innerHTML = `<span class="w-2 h-2 rounded-full bg-blue-500 animate-pulse"></span><span>Caching offline...</span>`;
            pill.classList.remove('hidden');
            return;
        }

        pill.className =
            'hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200';
        pill.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-500"></span><span>Offline Ready</span>`;
        if (cachedSummary) {
            pill.title = `Ready for offline study (${cachedSummary.cachedPages} lessons/pages, ${cachedSummary.cachedAssets} assets${cachedSummary.cachedVideos ? ', ' + cachedSummary.cachedVideos + ' Wi-Fi videos' : ''}).`;
        } else {
            pill.title = 'Enrolled courses are automatically saved for offline study.';
        }
        pill.onclick = null;
    }

    function showReloginBanner(count) {
        if (document.getElementById('pace-relogin-sync-banner')) return;
        const main = document.getElementById('main-content') || document.body;
        const banner = document.createElement('div');
        banner.id = 'pace-relogin-sync-banner';
        banner.className =
            'mx-4 mt-4 p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs sm:text-sm font-semibold flex flex-wrap items-center justify-between gap-3 shadow-sm';
        banner.innerHTML = `
            <span>🔐 Your session expired while offline — sign back in to upload your <strong>${count} saved item(s)</strong>. Nothing was lost!</span>
            <a href="/login?source=pwa" class="px-3.5 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs">Sign In to Sync</a>
        `;
        main.prepend(banner);
    }

    // ===== WI-FI DETECTION & SILENT AUTOMATIC COURSE CACHING =====
    function isOnWifiConnection() {
        try {
            const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
            if (!conn) return false;
            if (conn.saveData) return false;
            if (conn.type === 'wifi' || conn.type === 'ethernet') return true;
            return false;
        } catch (e) {
            return false;
        }
    }

    async function triggerAutoCache(force) {
        if (!navigator.onLine || isCaching) return;
        const lastKey = `pace_pwa_last_cache_v3_${userId}`;
        const lastTs = parseInt(sessionStorage.getItem(lastKey) || '0', 10);
        if (!force && Date.now() - lastTs < AUTO_CACHE_COOLDOWN_MS) return;

        isCaching = true;
        refreshStatusPill();
        try {
            const res = await fetch('/api/pwa/offline-manifest?_=' + Date.now(), {
                cache: 'no-store',
                credentials: 'same-origin',
            });
            if (!res.ok) {
                isCaching = false;
                refreshStatusPill();
                return;
            }
            const data = await res.json();
            if (data && data.ok) {
                sessionStorage.setItem(lastKey, String(Date.now()));
                postToSw({
                    type: 'CACHE_COURSE_PACK',
                    pages: data.pages || [],
                    assets: data.assets || [],
                    videos: data.videos || [],
                    onWifi: isOnWifiConnection(),
                });
            } else {
                isCaching = false;
                refreshStatusPill();
            }
        } catch (e) {
            isCaching = false;
            refreshStatusPill();
        }
    }

    // Ensure active course's sections are cached immediately when opening a course reader while online
    function ensureActiveCourseSectionsCached() {
        if (!navigator.onLine) return;
        const links = Array.from(document.querySelectorAll('.sidebar-section-link[hx-get]'));
        if (!links.length) return;
        const courseKey = 'pace_course_cached_' + window.location.pathname;
        if (sessionStorage.getItem(courseKey)) return;
        sessionStorage.setItem(courseKey, '1');
        const sectionUrls = links
            .map(function (btn) {
                return btn.getAttribute('hx-get');
            })
            .filter(Boolean);
        if (sectionUrls.length) {
            postToSw({
                type: 'CACHE_COURSE_PACK',
                pages: [window.location.pathname].concat(sectionUrls),
                assets: [],
                videos: [],
                onWifi: false,
            });
        }
    }

    // ===== RESILIENT ZERO-DATA-LOSS AUTO-SYNC WITH RETRY BACKOFF =====
    function scheduleSyncRetry(delayMs) {
        if (syncRetryTimer) clearTimeout(syncRetryTimer);
        syncRetryTimer = setTimeout(function () {
            syncRetryTimer = null;
            if (navigator.onLine) {
                syncOfflineQueue(false);
            }
        }, delayMs);
    }

    async function fetchFreshSyncStatus() {
        const res = await fetch('/api/pwa/sync-status?_=' + Date.now(), {
            method: 'GET',
            cache: 'no-store',
            credentials: 'same-origin',
        });
        if (!res.ok) return null;
        return await res.json();
    }

    function extractSectionIdFromUrl(urlStr) {
        const m = /\/section\/(\d+)/.exec(urlStr || '');
        return m ? m[1] : null;
    }

    async function syncOfflineQueue(manual, retryAttempt) {
        const attemptNum = typeof retryAttempt === 'number' ? retryAttempt : 0;
        if (!navigator.onLine || isSyncing) return;
        const items = await getQueuedItemsForUser();
        if (!items.length) {
            refreshStatusPill();
            return;
        }

        isSyncing = true;
        refreshStatusPill();

        let syncedCount = 0;
        let syncedSectionIds = [];
        let droppedPermanent = 0;
        let transientFailure = false;

        try {
            let status = await fetchFreshSyncStatus();
            if (!status) {
                transientFailure = true;
            } else if (!status.authenticated || !status.offline_allowed || String(status.user_id) !== userId) {
                showReloginBanner(items.length);
                return;
            } else {
                let freshCsrf = status.csrf_token || '';

                for (const item of items) {
                    try {
                        const buildFormData = function (csrfTok) {
                            const fd = new FormData();
                            fd.append('csrf_token', csrfTok);
                            fd.append('__pace_kind', item.kind || '');
                            fd.append('__pace_url', item.url || '');
                            const secId = item.sectionId || extractSectionIdFromUrl(item.url);
                            if (secId) fd.append('__pace_section_id', String(secId));

                            if (Array.isArray(item.fields)) {
                                for (const pair of item.fields) {
                                    if (!pair || pair[0] === 'csrf_token') continue;
                                    fd.append(pair[0], pair[1]);
                                }
                            }
                            if (item.kind === 'section_complete') {
                                fd.append('mark_completed', '1');
                            }
                            if (item.fileBuffer) {
                                const blob = new Blob([item.fileBuffer], {
                                    type: item.fileType || 'application/octet-stream',
                                });
                                fd.append('file', blob, item.fileName || 'offline_upload');
                            } else if (item.fileBlob) {
                                try {
                                    fd.append('file', item.fileBlob, item.fileName || 'offline_upload');
                                } catch (blobErr) {}
                            }
                            return fd;
                        };

                        let resp = await fetch('/api/pwa/sync-item', {
                            method: 'POST',
                            body: buildFormData(freshCsrf),
                            headers: { 'X-CSRFToken': freshCsrf, 'X-Pace-Sync': '1' },
                            cache: 'no-store',
                            credentials: 'same-origin',
                        });

                        // If CSRF rotated mid-flight, refresh CSRF once and retry immediately
                        if (resp.status === 400) {
                            let errData = null;
                            try {
                                errData = await resp.clone().json();
                            } catch (e) {}
                            if (errData && errData.csrf_invalid) {
                                const refreshed = await fetchFreshSyncStatus();
                                if (refreshed && refreshed.csrf_token) {
                                    freshCsrf = refreshed.csrf_token;
                                    resp = await fetch('/api/pwa/sync-item', {
                                        method: 'POST',
                                        body: buildFormData(freshCsrf),
                                        headers: { 'X-CSRFToken': freshCsrf, 'X-Pace-Sync': '1' },
                                        cache: 'no-store',
                                        credentials: 'same-origin',
                                    });
                                }
                            }
                        }

                        if (resp.status === 401 || (resp.redirected && new URL(resp.url).pathname === '/login')) {
                            showReloginBanner(items.length - syncedCount);
                            return;
                        }

                        if (resp.ok) {
                            await removeQueuedItem(item.id);
                            syncedCount++;
                            const sid = item.sectionId || extractSectionIdFromUrl(item.url);
                            if (sid) syncedSectionIds.push(sid);
                        } else if (resp.status >= 400 && resp.status < 500) {
                            let errData = null;
                            try {
                                errData = await resp.json();
                            } catch (e) {}
                            if (errData && errData.csrf_invalid) {
                                transientFailure = true;
                                break;
                            }
                            // Permanent validation/404 item: remove it and CONTINUE syncing remaining items!
                            await removeQueuedItem(item.id);
                            droppedPermanent++;
                        } else {
                            transientFailure = true;
                            break;
                        }
                    } catch (itemErr) {
                        transientFailure = true;
                        break;
                    }
                }
            }

            if (syncedSectionIds.length > 0) {
                removeOfflineCompletedIds(syncedSectionIds);
            }

            if (syncedCount > 0) {
                showPwaToast(
                    'Synced Offline Work',
                    `Uploaded ${syncedCount} saved offline item${syncedCount > 1 ? 's' : ''} to Pace Academy ✓`,
                    'success'
                );
                sessionStorage.removeItem('pace_course_cached_' + window.location.pathname);
                triggerAutoCache(true);
            } else if (transientFailure) {
                // Wi-Fi often reports navigator.onLine 2-6s before DHCP/DNS finishes routing — retry automatically!
                const backoffSchedule = [2000, 4500, 10000, 20000];
                if (attemptNum < backoffSchedule.length) {
                    setTimeout(function () {
                        if (navigator.onLine) syncOfflineQueue(manual, attemptNum + 1);
                    }, backoffSchedule[attemptNum]);
                }
                if (manual && attemptNum === 0) {
                    showPwaToast(
                        'Reconnecting to Server...',
                        'Waiting for Wi-Fi internet route to stabilize — will auto-sync in a few seconds.',
                        'info'
                    );
                } else if (manual && attemptNum >= 2) {
                    showPwaToast(
                        'Sync Pending',
                        'Server is temporarily unreachable. Your saved work is safe and will sync automatically.',
                        'warning'
                    );
                }
            } else if (droppedPermanent > 0 && manual) {
                showPwaToast('Queue Cleared', 'Cleared already-completed offline record.', 'info');
            }
        } catch (outerErr) {
            // Network still warming up right after Wi-Fi toggle
            scheduleSyncRetry(3000);
            if (manual) {
                showPwaToast(
                    'Waiting for Internet...',
                    'Wi-Fi connected — syncing automatically as soon as internet routing is ready.',
                    'info'
                );
            }
        } finally {
            isSyncing = false;
            refreshStatusPill();
        }
    }

    function registerBackgroundSync() {
        if ('serviceWorker' in navigator && 'SyncManager' in window) {
            navigator.serviceWorker.ready
                .then(function (reg) {
                    return reg.sync.register('pace-offline-sync');
                })
                .catch(function () {});
        }
    }

    // ===== OFFLINE SIDEBAR UNLOCKING & AUTOMATIC ADVANCE TO NEXT SECTION =====
    function findNextSectionLink(currentSectionId) {
        const allLinks = Array.from(document.querySelectorAll('.sidebar-section-link'));
        const idx = allLinks.findIndex(function (el) {
            return String(el.getAttribute('data-section-id')) === String(currentSectionId);
        });
        if (idx >= 0 && idx + 1 < allLinks.length) {
            return allLinks[idx + 1];
        }
        return null;
    }

    function applySidebarCompletionAndUnlock(sectionId, keepCurrentActive) {
        const nextBtn = findNextSectionLink(sectionId);
        const nextSectionId = nextBtn ? nextBtn.getAttribute('data-section-id') : null;

        document.dispatchEvent(
            new CustomEvent('sectionCompleted', {
                detail: {
                    section_id: Number(sectionId),
                    sectionId: Number(sectionId),
                    next_section_id: nextSectionId ? Number(nextSectionId) : null,
                    nextSectionId: nextSectionId ? Number(nextSectionId) : null,
                    keep_current_active: Boolean(keepCurrentActive),
                },
            })
        );
        return { nextBtn: nextBtn, nextSectionId: nextSectionId };
    }

    function executeInlineScripts(container) {
        if (!container) return;
        const scripts = Array.from(container.querySelectorAll('script'));
        for (const oldScript of scripts) {
            const newScript = document.createElement('script');
            for (const attr of Array.from(oldScript.attributes)) {
                newScript.setAttribute(attr.name, attr.value);
            }
            newScript.textContent = oldScript.textContent;
            oldScript.parentNode.replaceChild(newScript, oldScript);
        }
    }

    async function loadSectionOfflineIntoReader(nextBtn, nextSectionId) {
        if (!nextBtn || !nextSectionId) return;
        const reader = document.getElementById('main-reader-content');
        if (!reader) return;

        const nextUrl = nextBtn.getAttribute('hx-get') || `/student/section/${nextSectionId}/content`;

        // Update sidebar active highlight & header breadcrumbs immediately
        const allLinks = document.querySelectorAll('.sidebar-section-link');
        allLinks.forEach(function (l) {
            l.classList.remove('bg-indigo-50', 'bg-indigo-50/80', 'text-indigo-700', 'font-bold', 'border-l-4', 'border-indigo-600');
            l.classList.add('border-transparent');
        });
        nextBtn.classList.remove('bg-white', 'border-transparent');
        nextBtn.classList.add('bg-indigo-50', 'text-indigo-700', 'font-bold', 'border-l-4', 'border-indigo-600');
        nextBtn.scrollIntoView({ block: 'nearest', behavior: 'smooth' });

        const parentModuleId = nextBtn.getAttribute('data-parent-module-id');
        const parentHeader = parentModuleId
            ? document.querySelector(`button[onclick="toggleSidebarModule('${parentModuleId}')"]`)
            : null;
        const moduleTitle =
            parentHeader && parentHeader.querySelector('.font-bold')
                ? parentHeader.querySelector('.font-bold').textContent.trim()
                : 'Course';
        const sectionTitleEl = nextBtn.querySelector('span.truncate');
        const sectionTitle = sectionTitleEl ? sectionTitleEl.textContent.trim() : 'Next Activity';
        const crumbs = document.getElementById('reader-breadcrumbs');
        if (crumbs) crumbs.textContent = `${moduleTitle} / ${sectionTitle}`;

        try {
            sessionStorage.setItem('activeSectionId', String(nextSectionId));
        } catch (e) {}

        // Fetch next section HTML from Service Worker cache
        try {
            const res = await fetch(nextUrl, {
                method: 'GET',
                headers: { 'HX-Request': 'true' },
                credentials: 'same-origin',
            });
            const html = await res.text();
            reader.innerHTML = html;
            executeInlineScripts(reader);
            if (window.htmx && typeof window.htmx.process === 'function') {
                window.htmx.process(reader);
            }
            if (typeof window.autoConvertYouTube === 'function') {
                window.autoConvertYouTube(reader);
            }
            handleOfflineEmbedFallbacks(reader);
            if (typeof window.updateNavigationButtons === 'function') {
                window.updateNavigationButtons();
            }
            reader.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch (err) {
            // Fallback to native button click if fetch threw
            nextBtn.click();
        }
    }

    function restoreOfflineCompletionsInSidebar() {
        const doneIds = getOfflineCompletedIds();
        if (!doneIds.length) return;
        const allLinks = document.querySelectorAll('.sidebar-section-link');
        if (!allLinks.length) return;
        for (const sid of doneIds) {
            applySidebarCompletionAndUnlock(sid, true);
        }
        if (typeof window.updateNavigationButtons === 'function') {
            window.updateNavigationButtons();
        }
    }

    // Replace broken offline YouTube/Vimeo iframes (dead dinosaur) with a clean offline study card
    function handleOfflineEmbedFallbacks(root) {
        const scope = root || document;
        const iframes = scope.querySelectorAll('iframe[src*="youtube.com"], iframe[src*="youtu.be"], iframe[src*="vimeo.com"]');
        if (!navigator.onLine) {
            iframes.forEach(function (ifr) {
                if (ifr.dataset.paceOfflineHidden === '1') return;
                ifr.dataset.paceOfflineHidden = '1';
                ifr.style.display = 'none';
                const notice = document.createElement('div');
                notice.className =
                    'pace-offline-video-placeholder my-4 p-6 rounded-2xl bg-slate-50 border border-slate-200 text-center flex flex-col items-center justify-center gap-2';
                notice.innerHTML = `
                    <div class="w-11 h-11 rounded-xl bg-blue-100 text-blue-700 flex items-center justify-center text-lg font-bold">🎬</div>
                    <p class="text-sm font-bold text-slate-800">External Video Streams When Online</p>
                    <p class="text-xs text-slate-500 max-w-md">You can still read all lesson notes below, mark this lesson complete, and continue to the next section offline.</p>
                `;
                ifr.insertAdjacentElement('afterend', notice);
            });
        } else {
            scope.querySelectorAll('.pace-offline-video-placeholder').forEach(function (el) {
                el.remove();
            });
            scope.querySelectorAll('iframe[data-pace-offline-hidden="1"]').forEach(function (ifr) {
                delete ifr.dataset.paceOfflineHidden;
                ifr.style.display = '';
                // Reload iframe src so YouTube player recovers cleanly once Wi-Fi returns
                const s = ifr.getAttribute('src');
                if (s) ifr.setAttribute('src', s);
            });
        }
    }

    // ===== OFFLINE FORM INTERCEPTION (QUIZZES, ASSIGNMENTS, SECTION COMPLETIONS) =====
    function serializeFormFields(form, submitter) {
        const fields = [];
        let fd;
        try {
            fd = submitter ? new FormData(form, submitter) : new FormData(form);
        } catch (e) {
            fd = new FormData(form);
        }
        for (const [k, v] of fd.entries()) {
            if (v instanceof File) continue;
            if (k === 'csrf_token') continue;
            fields.push([k, v]);
        }
        return fields;
    }

    function renderOfflineQuizSavedCard(form, label, nextBtn, nextSectionId) {
        const wrapper = document.createElement('div');
        wrapper.className = 'p-6 sm:p-8 bg-white border-2 border-amber-200 rounded-3xl text-center shadow-sm my-4';
        const nextCtaHtml =
            nextBtn && nextSectionId
                ? `<div class="mt-5">
                       <button type="button" id="pace-offline-quiz-next-btn"
                           class="inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs sm:text-sm font-bold shadow-md transition">
                           <span>Continue to Next Section →</span>
                       </button>
                   </div>`
                : '';
        wrapper.innerHTML = `
            <div class="w-14 h-14 mx-auto mb-3 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center text-2xl font-bold">⏳</div>
            <h3 class="text-lg font-extrabold text-gray-900 mb-1">Quiz Saved on Your Device</h3>
            <p class="text-sm text-gray-600 max-w-md mx-auto leading-relaxed mb-4">
                Your answers for <strong>${label}</strong> are safely stored offline and the next section is now unlocked. As soon as you have data or Wi-Fi, your quiz will auto-submit and grade on the server.
            </p>
            <div class="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-xs font-bold">
                <span>📡 Waiting for connection to auto-grade</span>
            </div>
            ${nextCtaHtml}
        `;
        form.replaceWith(wrapper);
        if (nextBtn && nextSectionId) {
            const cta = wrapper.querySelector('#pace-offline-quiz-next-btn');
            if (cta) {
                cta.addEventListener('click', function () {
                    loadSectionOfflineIntoReader(nextBtn, nextSectionId);
                });
            }
        }
    }

    function renderOfflineAssignmentSavedBanner(form) {
        const existing = form.querySelector('.pace-offline-saved-notice');
        if (existing) existing.remove();
        const box = document.createElement('div');
        box.className = 'pace-offline-saved-notice mt-4 p-4 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs sm:text-sm font-semibold';
        box.innerHTML =
            '⏳ <strong>Saved on your device!</strong> Your assignment submission is queued and will upload automatically the moment you reconnect to data or Wi-Fi.';
        form.appendChild(box);
    }

    // Capture-phase listener for standard & HTMX form submissions (Quiz, Assignment, Section Complete)
    document.addEventListener(
        'submit',
        async function (e) {
            if (navigator.onLine) return;
            const form = e.target;
            if (!(form instanceof HTMLFormElement)) return;

            const actionUrl = form.getAttribute('action') || form.getAttribute('hx-post') || window.location.pathname;
            const isQuiz =
                /\/student\/section\/\d+\/quiz\/\d+\/take/.test(actionUrl) ||
                form.id === 'quiz-form' ||
                (form.id && form.id.startsWith('inline-quiz-form-'));
            const isAssignment = /\/student\/section\/\d+\/assignment\/\d+\/submit/.test(actionUrl);
            const isSectionComplete =
                /\/student\/section\/\d+\/(content|mark-completed)/.test(actionUrl) &&
                (form.querySelector('[name="mark_completed"]') || actionUrl.includes('mark-completed'));

            if (!isQuiz && !isAssignment && !isSectionComplete) return;

            // Validate step-by-step inline quizzes first so unanswered questions alert normally
            if (isQuiz && form.id && form.id.startsWith('inline-quiz-form-') && typeof window.validateStepQuizSubmit === 'function') {
                const qzId = parseInt(form.id.replace('inline-quiz-form-', ''), 10);
                const totalQ = parseInt(form.dataset.totalQuestions || '0', 10);
                if (!window.validateStepQuizSubmit(qzId, totalQ)) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    return;
                }
            }

            e.preventDefault();
            e.stopImmediatePropagation();

            // Sync CodeMirror editor value into hidden textarea before serializing if present
            if (isAssignment && typeof window.codeEditor !== 'undefined' && window.codeEditor && typeof window.codeEditor.getValue === 'function') {
                const codeField = document.getElementById('code-submission');
                if (codeField) codeField.value = window.codeEditor.getValue();
            }

            const fields = serializeFormFields(form, e.submitter);
            if (isSectionComplete && !fields.some(function (f) { return f[0] === 'mark_completed'; })) {
                fields.push(['mark_completed', '1']);
            }

            let fileBuffer = null;
            let fileType = null;
            let fileName = null;
            if (isAssignment) {
                const fileInput = form.querySelector('input[type="file"]');
                if (fileInput && fileInput.files && fileInput.files[0]) {
                    const f = fileInput.files[0];
                    fileName = f.name;
                    fileType = f.type || 'application/octet-stream';
                    try {
                        fileBuffer = await f.arrayBuffer();
                    } catch (fileErr) {}
                }
            }

            const kind = isQuiz ? 'quiz' : isAssignment ? 'assignment' : 'section_complete';
            const sectionId = extractSectionIdFromUrl(actionUrl);
            const label = document.title.replace(' - Pace Academy', '') || kind;

            try {
                await enqueueOfflineAction({
                    kind: kind,
                    sectionId: sectionId,
                    url: actionUrl,
                    fields: fields,
                    fileBuffer: fileBuffer,
                    fileType: fileType,
                    fileName: fileName,
                    label: label,
                });
                registerBackgroundSync();
                refreshStatusPill();

                if (sectionId) {
                    addOfflineCompletedId(sectionId);
                }

                if (isQuiz) {
                    const nav = sectionId ? applySidebarCompletionAndUnlock(sectionId, true) : { nextBtn: null, nextSectionId: null };
                    renderOfflineQuizSavedCard(form, label, nav.nextBtn, nav.nextSectionId);
                    showPwaToast('Quiz Saved Offline', 'Answers saved locally & next section unlocked!', 'warning');
                } else if (isAssignment) {
                    if (sectionId) applySidebarCompletionAndUnlock(sectionId, true);
                    renderOfflineAssignmentSavedBanner(form);
                    showPwaToast('Assignment Saved Offline', 'Submission stored on your device — will upload automatically when online.', 'warning');
                } else {
                    const btn = form.querySelector('button[type="submit"]');
                    if (btn) {
                        btn.textContent = '✓ Completed (Saved Offline)';
                        btn.disabled = true;
                    }
                    const nav = sectionId ? applySidebarCompletionAndUnlock(sectionId, false) : { nextBtn: null, nextSectionId: null };
                    if (nav.nextBtn && nav.nextSectionId) {
                        showPwaToast('Saved Offline · Advancing', 'Marked complete locally — opening next section...', 'success');
                        await loadSectionOfflineIntoReader(nav.nextBtn, nav.nextSectionId);
                    } else {
                        showPwaToast('Progress Saved Offline', 'Final section marked complete locally — will sync when online.', 'success');
                    }
                }
            } catch (err) {
                showPwaToast('Offline Save Error', 'Could not save locally. Please check available device storage.', 'warning');
            }
        },
        true
    );

    // Intercept non-form HTMX POST buttons (e.g. standalone mark-completed buttons) while offline
    document.addEventListener('htmx:beforeRequest', async function (e) {
        if (navigator.onLine) return;
        const elt = e.detail && e.detail.elt;
        const cfg = e.detail && e.detail.requestConfig;
        if (!elt || !cfg || (cfg.verb || '').toLowerCase() !== 'post') return;
        if (elt.tagName === 'FORM') return; // Handled by capture-phase submit listener above

        const targetUrl = cfg.path || '';
        const isSectionComplete = /\/student\/section\/\d+\/(content|mark-completed)/.test(targetUrl);
        if (!isSectionComplete) return;

        e.preventDefault();

        const fields = [['mark_completed', '1']];
        const sectionId = extractSectionIdFromUrl(targetUrl);

        await enqueueOfflineAction({
            kind: 'section_complete',
            sectionId: sectionId,
            url: targetUrl,
            fields: fields,
            label: document.title.replace(' - Pace Academy', ''),
        });
        registerBackgroundSync();
        refreshStatusPill();

        if (sectionId) {
            addOfflineCompletedId(sectionId);
        }
        if (elt.tagName === 'BUTTON') {
            elt.textContent = '✓ Completed (Saved Offline)';
            elt.disabled = true;
        }
        const nav = sectionId ? applySidebarCompletionAndUnlock(sectionId, false) : { nextBtn: null, nextSectionId: null };
        if (nav.nextBtn && nav.nextSectionId) {
            showPwaToast('Saved Offline · Advancing', 'Marked complete locally — opening next section...', 'success');
            await loadSectionOfflineIntoReader(nav.nextBtn, nav.nextSectionId);
        } else {
            showPwaToast('Progress Saved Offline', 'Lesson marked complete locally — will sync when online.', 'success');
        }
    });

    // ===== ONLINE-ONLY AI GUARD (BOOKWORM) =====
    function updateAiOfflineState() {
        const root = document.getElementById('bookworm-companion-root');
        if (!root) return;
        let badge = document.getElementById('pace-bookworm-offline-badge');
        if (!navigator.onLine) {
            root.classList.add('opacity-75');
            if (!badge) {
                badge = document.createElement('div');
                badge.id = 'pace-bookworm-offline-badge';
                badge.className =
                    'absolute -top-2 -left-2 z-50 px-2 py-0.5 rounded-full bg-gray-800 text-white text-[10px] font-bold shadow pointer-events-none';
                badge.textContent = 'Needs data';
                root.appendChild(badge);
            }
        } else {
            root.classList.remove('opacity-75');
            if (badge) badge.remove();
        }
    }

    document.addEventListener(
        'click',
        function (e) {
            if (navigator.onLine) return;
            const bw = e.target && e.target.closest && e.target.closest('#bookworm-companion-root');
            if (bw) {
                e.preventDefault();
                e.stopImmediatePropagation();
                showPwaToast(
                    'Bookworm AI Needs Internet',
                    'AI tutoring works when you have data — your lessons, quizzes & assignments still work offline!',
                    'info'
                );
            }
        },
        true
    );

    // ===== LOGOUT CLEANUP =====
    document.addEventListener('click', function (e) {
        const link = e.target && e.target.closest && e.target.closest('a[href*="/logout"]');
        if (link) {
            try {
                localStorage.removeItem('pace_pwa_role');
            } catch (err) {}
            clearOfflineProfile();
            postToSw({ type: 'LOGOUT' });
        }
    });

    // ===== SERVICE WORKER MESSAGES & NETWORK LISTENERS =====
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', function (event) {
            const data = event.data || {};
            if (data.type === 'CACHE_PACK_DONE') {
                isCaching = false;
                cachedSummary = data;
                refreshStatusPill();
            } else if (data.type === 'TRIGGER_SYNC') {
                syncOfflineQueue(false);
            }
        });
    }

    document.body &&
        document.body.addEventListener('htmx:afterSwap', function (evt) {
            if (evt.detail && evt.detail.target && evt.detail.target.id === 'main-reader-content') {
                handleOfflineEmbedFallbacks(evt.detail.target);
            }
        });

    window.addEventListener('online', function () {
        updateAiOfflineState();
        handleOfflineEmbedFallbacks(document);
        refreshStatusPill();
        // Attempt immediately AND schedule staggered follow-up retries while Wi-Fi DNS stabilizes
        syncOfflineQueue(false, 0);
        scheduleSyncRetry(2500);
        triggerAutoCache(false);
    });

    window.addEventListener('offline', function () {
        updateAiOfflineState();
        handleOfflineEmbedFallbacks(document);
        refreshStatusPill();
        showPwaToast(
            'Offline Mode Active',
            'No data detected — cached lessons, quizzes & assignments will keep working and auto-sync later.',
            'warning'
        );
    });

    // ===== INITIALIZE ON PAGE LOAD =====
    document.addEventListener('DOMContentLoaded', function () {
        saveOfflineProfile();
        updateAiOfflineState();
        restoreOfflineCompletionsInSidebar();
        handleOfflineEmbedFallbacks(document);
        refreshStatusPill();
        if (navigator.onLine) {
            syncOfflineQueue(false, 0);
            ensureActiveCourseSectionsCached();
            setTimeout(function () {
                triggerAutoCache(false);
            }, 1200);
        }
    });

    window.paceSyncOfflineQueue = syncOfflineQueue;
})();
