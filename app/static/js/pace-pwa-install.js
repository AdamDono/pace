/* Pace Academy PWA Installer & Service Worker Registration */
(function () {
    'use strict';

    let deferredPrompt = null;

    function isStandalone() {
        return (
            window.matchMedia('(display-mode: standalone)').matches ||
            window.navigator.standalone === true
        );
    }

    function isIOS() {
        return /iphone|ipad|ipod/i.test(window.navigator.userAgent);
    }

    function isAndroid() {
        return /android/i.test(window.navigator.userAgent);
    }

    // 1. Register root-scoped Service Worker
    if ('serviceWorker' in navigator) {
        window.addEventListener('load', function () {
            navigator.serviceWorker
                .register('/sw.js', { scope: '/' })
                .then(function (reg) {
                    window._paceSwReg = reg;
                    // If redirected after logout, immediately wipe student HTML cache
                    if (new URLSearchParams(window.location.search).get('logged_out') === '1') {
                        localStorage.removeItem('pace_pwa_role');
                        const target = reg.active || navigator.serviceWorker.controller;
                        if (target) target.postMessage({ type: 'LOGOUT' });
                    }
                })
                .catch(function (err) {
                    console.warn('Pace PWA SW registration notice:', err);
                });
        });
    }

    // 2. Track browser's native install prompt
    window.addEventListener('beforeinstallprompt', function (e) {
        e.preventDefault();
        deferredPrompt = e;
        updateInstallButtons();
    });

    window.addEventListener('appinstalled', function () {
        deferredPrompt = null;
        localStorage.setItem('pace_pwa_installed', '1');
        updateInstallButtons();
        closeInstallModal();
        if (window.location.pathname === '/') {
            window.location.replace('/login?source=pwa');
        }
    });

    // When Chrome/Brave/Edge reparents the current landing tab into a standalone PWA window,
    // display-mode flips to standalone immediately — redirect straight to /login!
    if (window.matchMedia) {
        const standaloneMql = window.matchMedia('(display-mode: standalone)');
        const onStandaloneChange = function (ev) {
            if (ev.matches) {
                updateInstallButtons();
                if (window.location.pathname === '/') {
                    window.location.replace('/login?source=pwa');
                }
            }
        };
        if (typeof standaloneMql.addEventListener === 'function') {
            standaloneMql.addEventListener('change', onStandaloneChange);
        } else if (typeof standaloneMql.addListener === 'function') {
            standaloneMql.addListener(onStandaloneChange);
        }
    }

    function updateInstallButtons() {
        const installed = isStandalone();
        document.querySelectorAll('[data-pwa-install-btn]').forEach(function (btn) {
            if (installed) {
                btn.dataset.installed = 'true';
                btn.classList.add('hidden');
            }
        });
    }

    function ensureInstallModal() {
        let modal = document.getElementById('pace-pwa-install-modal');
        if (modal) return modal;

        modal = document.createElement('div');
        modal.id = 'pace-pwa-install-modal';
        modal.className =
            'fixed inset-0 z-[99999] hidden items-center justify-center p-4 bg-black/60 backdrop-blur-sm';

        let stepsHtml = '';
        if (isIOS()) {
            stepsHtml = `
                <ol class="text-left text-sm text-gray-700 space-y-2.5 bg-blue-50/70 border border-blue-100 rounded-2xl p-4 mb-5">
                    <li><strong>1.</strong> Tap the <strong>Share</strong> icon (square with arrow) at the bottom of Safari.</li>
                    <li><strong>2.</strong> Scroll down and tap <strong>Add to Home Screen</strong>.</li>
                    <li><strong>3.</strong> Tap <strong>Add</strong> — Pace Academy will open straight to Login and work offline for learners.</li>
                </ol>`;
        } else if (isAndroid()) {
            stepsHtml = `
                <ol class="text-left text-sm text-gray-700 space-y-2.5 bg-blue-50/70 border border-blue-100 rounded-2xl p-4 mb-5">
                    <li><strong>1.</strong> Tap the <strong>⋮ menu</strong> in the top-right corner of Chrome.</li>
                    <li><strong>2.</strong> Tap <strong>Install app</strong> or <strong>Add to Home screen</strong>.</li>
                    <li><strong>3.</strong> Open Pace Academy from your home screen — it launches straight to Login with offline learner support.</li>
                </ol>`;
        } else {
            stepsHtml = `
                <ol class="text-left text-sm text-gray-700 space-y-2.5 bg-blue-50/70 border border-blue-100 rounded-2xl p-4 mb-5">
                    <li><strong>1.</strong> Click the <strong>Install icon</strong> (monitor with download arrow) on the right side of your browser's address bar.</li>
                    <li><strong>2.</strong> Or open browser menu → <strong>Save and share</strong> → <strong>Install Pace Academy</strong>.</li>
                    <li><strong>3.</strong> Launch Pace Academy right from your desktop — opens directly to Login with offline learner mode.</li>
                </ol>`;
        }

        modal.innerHTML = `
            <div class="bg-white rounded-3xl shadow-2xl border border-gray-100 max-w-md w-full p-6 sm:p-7 text-center relative">
                <button type="button" onclick="window.closePaceInstallModal()" aria-label="Close"
                    class="absolute top-4 right-4 w-8 h-8 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-600 flex items-center justify-center text-sm font-bold">✕</button>
                <div class="w-14 h-14 mx-auto mb-4 rounded-2xl bg-gradient-to-br from-blue-600 to-indigo-600 text-white flex items-center justify-center font-black text-xl shadow-md">
                    PA
                </div>
                <h3 class="text-xl font-extrabold text-gray-900 mb-1.5">Install Pace Academy App</h3>
                <p class="text-xs sm:text-sm text-gray-600 mb-4 leading-relaxed">
                    Opens directly to <strong>Login</strong> on your phone or computer — and automatically caches learner courses for offline study.
                </p>
                ${stepsHtml}
                <button type="button" onclick="window.closePaceInstallModal()"
                    class="w-full py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm shadow transition">
                    Got it
                </button>
            </div>
        `;
        modal.addEventListener('click', function (e) {
            if (e.target === modal) closeInstallModal();
        });
        document.body.appendChild(modal);
        return modal;
    }

    function openInstallModal() {
        const modal = ensureInstallModal();
        modal.classList.remove('hidden');
        modal.classList.add('flex');
    }

    function closeInstallModal() {
        const modal = document.getElementById('pace-pwa-install-modal');
        if (!modal) return;
        modal.classList.add('hidden');
        modal.classList.remove('flex');
    }

    window.closePaceInstallModal = closeInstallModal;

    window.triggerPacePwaInstall = async function () {
        if (isStandalone()) {
            return;
        }
        if (deferredPrompt) {
            try {
                deferredPrompt.prompt();
                const choice = await deferredPrompt.userChoice;
                if (choice && choice.outcome === 'accepted') {
                    deferredPrompt = null;
                    updateInstallButtons();
                    if (window.location.pathname === '/') {
                        window.location.replace('/login?source=pwa');
                    }
                }
                return;
            } catch (err) {
                console.warn('Install prompt error:', err);
            }
        }
        openInstallModal();
    };

    document.addEventListener('DOMContentLoaded', function () {
        updateInstallButtons();
        // Auto-tag hidden is_pwa input on login form when launched from installed PWA
        const pwaInput = document.getElementById('pace-login-is-pwa');
        if (pwaInput) {
            const fromQuery = new URLSearchParams(window.location.search).get('source') === 'pwa';
            if (isStandalone() || fromQuery) {
                pwaInput.value = '1';
                // Pre-check Remember Me for smooth offline student sessions
                const rememberBox = document.getElementById('remember');
                if (rememberBox && !rememberBox.checked) {
                    rememberBox.checked = true;
                }
            }
        }
    });
})();
