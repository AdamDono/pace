/* Pace Academy Student-Only Offline Engine (Auto-Cache + IndexedDB Sync Queue + Online-Only AI Guard) */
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

    async function enqueueOfflineAction(item) {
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
        const container = document.getElementById('toast-container');
        if (!container) return;
        const colors = {
            success: { border: 'border-emerald-200', bg: 'bg-emerald-100 text-emerald-700', txt: 'text-emerald-700', icon: '✓' },
            warning: { border: 'border-amber-200', bg: 'bg-amber-100 text-amber-700', txt: 'text-amber-700', icon: '⏳' },
            info: { border: 'border-blue-200', bg: 'bg-blue-100 text-blue-700', txt: 'text-blue-700', icon: 'ℹ' },
        };
        const c = colors[tone || 'info'] || colors.info;
        const el = document.createElement('div');
        el.className = `toast-item pointer-events-auto flex items-start gap-3 bg-white rounded-2xl shadow-2xl border ${c.border} p-4 relative`;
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
        }, 6500);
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
        const main = document.getElementById('main-content');
        if (!main) return;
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
        const lastKey = `pace_pwa_last_cache_${userId}`;
        const lastTs = parseInt(sessionStorage.getItem(lastKey) || '0', 10);
        if (!force && Date.now() - lastTs < AUTO_CACHE_COOLDOWN_MS) return;

        isCaching = true;
        refreshStatusPill();
        try {
            const res = await fetch('/api/pwa/offline-manifest', { credentials: 'same-origin' });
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

    // ===== 2-STEP ZERO-DATA-LOSS AUTO-SYNC =====
    async function syncOfflineQueue(manual) {
        if (!navigator.onLine || isSyncing) return;
        const items = await getQueuedItemsForUser();
        if (!items.length) {
            refreshStatusPill();
            return;
        }

        isSyncing = true;
        refreshStatusPill();

        try {
            // Step 1: Verify auth & grab fresh CSRF token (never discards queue if unauthenticated)
            const statusRes = await fetch('/api/pwa/sync-status', { credentials: 'same-origin' });
            if (!statusRes.ok) {
                isSyncing = false;
                refreshStatusPill();
                return;
            }
            const status = await statusRes.json();
            if (!status.authenticated || !status.offline_allowed || String(status.user_id) !== userId) {
                isSyncing = false;
                showReloginBanner(items.length);
                refreshStatusPill();
                return;
            }

            const freshCsrf = status.csrf_token || '';
            let syncedCount = 0;

            // Step 2: Replay FIFO (section_complete -> quiz -> assignment)
            for (const item of items) {
                try {
                    const fd = new FormData();
                    fd.append('csrf_token', freshCsrf);
                    if (Array.isArray(item.fields)) {
                        for (const pair of item.fields) {
                            if (pair[0] === 'csrf_token') continue;
                            fd.append(pair[0], pair[1]);
                        }
                    }
                    if (item.fileBlob) {
                        fd.append('file', item.fileBlob, item.fileName || 'offline_upload');
                    }

                    const headers = { 'X-CSRFToken': freshCsrf };
                    const resp = await fetch(item.url, {
                        method: 'POST',
                        body: fd,
                        headers: headers,
                        credentials: 'same-origin',
                    });

                    // If redirected to /login, abort without deleting queue
                    if (resp.redirected && new URL(resp.url).pathname === '/login') {
                        showReloginBanner(items.length - syncedCount);
                        break;
                    }

                    if (resp.ok || (resp.status >= 300 && resp.status < 400)) {
                        await removeQueuedItem(item.id);
                        syncedCount++;
                    } else if (resp.status === 400 || resp.status === 403 || resp.status === 404) {
                        // Non-transient error (e.g., max attempts already reached) — drop to avoid infinite loop
                        await removeQueuedItem(item.id);
                    } else {
                        // Server/network hiccup — retry later
                        break;
                    }
                } catch (netErr) {
                    break;
                }
            }

            if (syncedCount > 0) {
                showPwaToast(
                    'Synced Offline Work',
                    `Uploaded ${syncedCount} saved offline item${syncedCount > 1 ? 's' : ''} to Pace Academy ✓`,
                    'success'
                );
                // Refresh cached pages with newly graded/completed state
                triggerAutoCache(true);
            } else if (manual) {
                showPwaToast('Sync Pending', 'Could not sync right now. Your saved work is still safe on this device.', 'warning');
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

    // ===== OFFLINE FORM INTERCEPTION (QUIZZES, ASSIGNMENTS, SECTION COMPLETIONS) =====
    function serializeFormFields(form) {
        const fields = [];
        const fd = new FormData(form);
        for (const [k, v] of fd.entries()) {
            if (v instanceof File) continue;
            if (k === 'csrf_token') continue;
            fields.push([k, v]);
        }
        return fields;
    }

    function renderOfflineQuizSavedCard(form, label) {
        const wrapper = document.createElement('div');
        wrapper.className = 'p-6 sm:p-8 bg-white border-2 border-amber-200 rounded-3xl text-center shadow-sm my-4';
        wrapper.innerHTML = `
            <div class="w-14 h-14 mx-auto mb-3 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center text-2xl font-bold">⏳</div>
            <h3 class="text-lg font-extrabold text-gray-900 mb-1">Quiz Saved on Your Device</h3>
            <p class="text-sm text-gray-600 max-w-md mx-auto leading-relaxed mb-4">
                Your answers for <strong>${label}</strong> are safely stored offline. As soon as you have data or Wi-Fi, they will automatically submit and be graded on the server.
            </p>
            <div class="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-xs font-bold">
                <span>📡 Waiting for connection to auto-grade</span>
            </div>
        `;
        form.replaceWith(wrapper);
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

    // Capture-phase listener for standard form submissions (Quiz, Assignment, Section Complete)
    document.addEventListener(
        'submit',
        async function (e) {
            if (navigator.onLine) return;
            const form = e.target;
            if (!(form instanceof HTMLFormElement)) return;

            const actionUrl = form.getAttribute('action') || form.getAttribute('hx-post') || window.location.pathname;
            const isQuiz = /\/student\/section\/\d+\/quiz\/\d+\/take/.test(actionUrl) || form.id === 'quiz-form' || form.id.startsWith('inline-quiz-form-');
            const isAssignment = /\/student\/section\/\d+\/assignment\/\d+\/submit/.test(actionUrl);
            const isSectionComplete =
                /\/student\/section\/\d+\/(content|mark-completed)/.test(actionUrl) &&
                (form.querySelector('[name="mark_completed"]') || actionUrl.includes('mark-completed'));

            if (!isQuiz && !isAssignment && !isSectionComplete) return;

            e.preventDefault();
            e.stopImmediatePropagation();

            // Sync CodeMirror editor value into hidden textarea before serializing if present
            if (isAssignment && typeof window.codeEditor !== 'undefined' && window.codeEditor && typeof window.codeEditor.getValue === 'function') {
                const codeField = document.getElementById('code-submission');
                if (codeField) codeField.value = window.codeEditor.getValue();
            }

            const fields = serializeFormFields(form);
            let fileBlob = null;
            let fileName = null;
            if (isAssignment) {
                const fileInput = form.querySelector('input[type="file"]');
                if (fileInput && fileInput.files && fileInput.files[0]) {
                    fileBlob = fileInput.files[0];
                    fileName = fileInput.files[0].name;
                }
            }

            const kind = isQuiz ? 'quiz' : isAssignment ? 'assignment' : 'section_complete';
            const label = document.title.replace(' - Pace Academy', '') || kind;

            try {
                await enqueueOfflineAction({
                    kind: kind,
                    url: actionUrl,
                    fields: fields,
                    fileBlob: fileBlob,
                    fileName: fileName,
                    label: label,
                });
                registerBackgroundSync();
                refreshStatusPill();

                if (isQuiz) {
                    renderOfflineQuizSavedCard(form, label);
                    showPwaToast('Quiz Saved Offline', 'Answers saved locally — will auto-submit & grade when online.', 'warning');
                } else if (isAssignment) {
                    renderOfflineAssignmentSavedBanner(form);
                    showPwaToast('Assignment Saved Offline', 'Submission stored on your device — will upload automatically when online.', 'warning');
                } else {
                    const btn = form.querySelector('button[type="submit"]');
                    if (btn) {
                        btn.textContent = '✓ Completed (Saved Offline)';
                        btn.disabled = true;
                    }
                    showPwaToast('Progress Saved Offline', 'Lesson marked complete locally — will sync when online.', 'warning');
                }
            } catch (err) {
                showPwaToast('Offline Save Error', 'Could not save locally. Please check available device storage.', 'warning');
            }
        },
        true
    );

    // Intercept HTMX POST requests (inline quizzes & HTMX mark-completed buttons) while offline
    document.addEventListener('htmx:beforeRequest', async function (e) {
        if (navigator.onLine) return;
        const elt = e.detail && e.detail.elt;
        const cfg = e.detail && e.detail.requestConfig;
        if (!elt || !cfg || (cfg.verb || '').toLowerCase() !== 'post') return;

        const targetUrl = cfg.path || '';
        const isQuiz = /\/student\/section\/\d+\/quiz\/\d+\/take/.test(targetUrl);
        const isSectionComplete = /\/student\/section\/\d+\/(content|mark-completed)/.test(targetUrl);

        if (!isQuiz && !isSectionComplete) return;

        e.preventDefault();

        let fields = [];
        if (elt.tagName === 'FORM') {
            fields = serializeFormFields(elt);
        } else if (cfg.parameters) {
            for (const [k, v] of Object.entries(cfg.parameters)) {
                if (k === 'csrf_token') continue;
                if (Array.isArray(v)) {
                    v.forEach((val) => fields.push([k, val]));
                } else {
                    fields.push([k, v]);
                }
            }
        }
        if (isSectionComplete && !fields.some((f) => f[0] === 'mark_completed')) {
            fields.push(['mark_completed', '1']);
        }

        await enqueueOfflineAction({
            kind: isQuiz ? 'quiz' : 'section_complete',
            url: targetUrl,
            fields: fields,
            label: document.title.replace(' - Pace Academy', ''),
        });
        registerBackgroundSync();
        refreshStatusPill();

        if (isQuiz && elt.tagName === 'FORM') {
            renderOfflineQuizSavedCard(elt, 'this quiz');
            showPwaToast('Quiz Saved Offline', 'Answers saved locally — will auto-submit & grade when online.', 'warning');
        } else {
            if (elt.tagName === 'BUTTON') {
                elt.textContent = '✓ Completed (Saved Offline)';
                elt.disabled = true;
            }
            showPwaToast('Progress Saved Offline', 'Lesson marked complete locally — will sync when online.', 'warning');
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

    window.addEventListener('online', function () {
        updateAiOfflineState();
        refreshStatusPill();
        syncOfflineQueue(false);
        triggerAutoCache(false);
    });

    window.addEventListener('offline', function () {
        updateAiOfflineState();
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
        refreshStatusPill();
        if (navigator.onLine) {
            syncOfflineQueue(false);
            // Delay automatic course caching slightly so initial page render stays instant
            setTimeout(function () {
                triggerAutoCache(false);
            }, 1500);
        }
    });

    window.paceSyncOfflineQueue = syncOfflineQueue;
})();
