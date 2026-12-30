// UI shell controller (theme, two-tab login, dropdowns, modals, layout toggles).
// Protocol, roles, chat, and WebRTC wiring live in galene.js.

'use strict';

(function() {
    const STORAGE_THEME = 'fastroom.theme';
    const STORAGE_GUEST_NAME = 'fastroom.displayName';
    const STORAGE_SIDE_MODE = 'fastroom.sideMode';

    function readMigrated(newKey, oldKey) {
        if (typeof window['FastRoomReadStorage'] === 'function')
            return window['FastRoomReadStorage'](newKey, oldKey);
        try {
            return window.localStorage.getItem(newKey) || window.localStorage.getItem(oldKey);
        } catch (e) {
            return null;
        }
    }

    function getTheme() {
        const t = document.documentElement.getAttribute('data-theme');
        return t === 'light' ? 'light' : 'dark';
    }

    function applyTheme(theme) {
        const next = theme === 'light' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', next);
        try {
            window.localStorage.setItem(STORAGE_THEME, next);
        } catch (e) {
            // ignore storage errors
        }
        const iconHref = next === 'dark' ? '/icons.svg#icon-sun' : '/icons.svg#icon-moon';
        ['header-theme-icon', 'login-theme-icon', 'menu-theme-icon'].forEach(function(id) {
            const el = document.getElementById(id);
            if (el)
                el.setAttribute('href', iconHref);
        });
        const label = document.getElementById('menu-theme-label');
        if (label)
            label.textContent = next === 'dark' ? 'حالت روشن' : 'حالت تیره';
    }

    function toggleTheme() {
        applyTheme(getTheme() === 'dark' ? 'light' : 'dark');
    }

    function setLoginTab(mode) {
        const isGuest = mode !== 'account';
        const form = document.getElementById('loginform');
        const guestPane = document.getElementById('guest-pane');
        const accountPane = document.getElementById('account-pane');
        const guestBtn = document.getElementById('tab-guest-btn');
        const accountBtn = document.getElementById('tab-account-btn');
        const errEl = document.getElementById('login-error');

        if (form)
            form.setAttribute('data-login-mode', isGuest ? 'guest' : 'account');
        if (guestPane)
            guestPane.classList.toggle('invisible', !isGuest);
        if (accountPane)
            accountPane.classList.toggle('invisible', isGuest);
        if (guestBtn) {
            guestBtn.classList.toggle('is-active', isGuest);
            guestBtn.setAttribute('aria-selected', isGuest ? 'true' : 'false');
        }
        if (accountBtn) {
            accountBtn.classList.toggle('is-active', !isGuest);
            accountBtn.setAttribute('aria-selected', !isGuest ? 'true' : 'false');
        }
        if (errEl) {
            errEl.textContent = '';
            errEl.classList.add('invisible');
        }
        const focusTarget = document.getElementById(isGuest ? 'guest-name' : 'username');
        if (focusTarget)
            focusTarget.focus();
    }

    function closeAllDropdowns() {
        const pairs = [
            ['room-menu-btn', 'room-menu-dropdown'],
            ['chat-menu-btn', 'chat-menu-dropdown'],
            ['tools-menu-btn', 'tools-menu-dropdown'],
            ['reaction-btn', 'reaction-popover'],
        ];
        pairs.forEach(function(pair) {
            const btn = document.getElementById(pair[0]);
            const menu = document.getElementById(pair[1]);
            if (btn)
                btn.setAttribute('aria-expanded', 'false');
            if (menu)
                menu.classList.add('invisible');
        });
    }

    function bindDropdown(btnId, menuId) {
        const btn = document.getElementById(btnId);
        const menu = document.getElementById(menuId);
        if (!btn || !menu)
            return;
        btn.addEventListener('click', function(e) {
            e.stopPropagation();
            const isOpen = !menu.classList.contains('invisible');
            closeAllDropdowns();
            if (!isOpen) {
                menu.classList.remove('invisible');
                btn.setAttribute('aria-expanded', 'true');
            }
        });
    }

    function openModal(id) {
        closeAllDropdowns();
        const modal = document.getElementById(id);
        if (modal)
            modal.classList.remove('invisible');
    }

    function closeModal(id) {
        const modal = document.getElementById(id);
        if (modal)
            modal.classList.add('invisible');
        if (id === 'stats-modal' && typeof window['SkyroomStopStats'] === 'function')
            window['SkyroomStopStats']();
    }

    function bindModalClose(modalId, closeIds) {
        const modal = document.getElementById(modalId);
        if (!modal)
            return;
        modal.addEventListener('click', function(e) {
            if (e.target === modal)
                closeModal(modalId);
        });
        closeIds.forEach(function(cid) {
            const btn = document.getElementById(cid);
            if (btn)
                btn.addEventListener('click', function() { closeModal(modalId); });
        });
    }

    function setSideMode(mode) {
        const panel = document.getElementById('left-sidebar');
        const icon = document.getElementById('side-mode-icon');
        const next = mode === 'tabs' ? 'tabs' : 'split';
        if (panel)
            panel.setAttribute('data-side-mode', next);
        if (icon)
            icon.setAttribute('href', next === 'split' ? '/icons.svg#icon-layout-tabs' : '/icons.svg#icon-layout-split');
        try {
            window.localStorage.setItem(STORAGE_SIDE_MODE, next);
        } catch (e) {
            // ignore
        }
    }

    function setSideTab(tab) {
        const panel = document.getElementById('left-sidebar');
        const next = tab === 'users' ? 'users' : 'chat';
        if (panel)
            panel.setAttribute('data-active-tab', next);
        const u = document.getElementById('side-tab-users');
        const c = document.getElementById('side-tab-chat');
        if (u) u.classList.toggle('is-active', next === 'users');
        if (c) c.classList.toggle('is-active', next === 'chat');
    }

    function setMobileTab(tab) {
        const ws = document.getElementById('mainrow');
        if (ws)
            ws.setAttribute('data-mobile-tab', tab);
        document.querySelectorAll('.sr-mobile-tab').forEach(function(btn) {
            btn.classList.toggle('is-active', btn.getAttribute('data-mobile-target') === tab);
        });
    }

    function syncLoginTitleFromHeader() {
        const titleEl = document.getElementById('title');
        const loginTitle = document.getElementById('login-room-title');
        if (titleEl && loginTitle && titleEl.textContent)
            loginTitle.textContent = titleEl.textContent;
    }

    function init() {
        applyTheme(getTheme());

        // Theme buttons
        ['header-theme-btn', 'login-theme-btn', 'menu-theme-btn'].forEach(function(id) {
            const btn = document.getElementById(id);
            if (btn)
                btn.addEventListener('click', toggleTheme);
        });

        // Login tabs & saved guest name
        const guestInput = /** @type {HTMLInputElement|null} */(document.getElementById('guest-name'));
        if (guestInput) {
            try {
                const savedName = readMigrated(STORAGE_GUEST_NAME, 'skyroom.displayName');
                if (savedName)
                    guestInput.value = savedName;
            } catch (e) {
                // ignore
            }
        }
        const guestTab = document.getElementById('tab-guest-btn');
        const accountTab = document.getElementById('tab-account-btn');
        if (guestTab)
            guestTab.addEventListener('click', function() { setLoginTab('guest'); });
        if (accountTab)
            accountTab.addEventListener('click', function() { setLoginTab('account'); });

        // Capture-phase hook so guest entry maps cleanly onto #username before galene.js submit runs
        const loginForm = document.getElementById('loginform');
        if (loginForm) {
            loginForm.addEventListener('submit', function(e) {
                if (loginForm.getAttribute('data-token-ready') === 'true')
                    return;
                if (loginForm.getAttribute('data-login-mode') !== 'guest')
                    return;
                const errEl = document.getElementById('login-error');
                /** @type {any} */
                const i18n = window['SkyroomI18n'];
                const rawName = guestInput ? guestInput.value : '';
                const res = i18n ? i18n.validateGuestName(rawName) : { ok: !!rawName.trim(), value: rawName.trim(), error: 'لطفاً نام خود را وارد کنید.' };
                if (!res.ok) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    if (errEl) {
                        errEl.textContent = res.error;
                        errEl.classList.remove('invisible');
                    }
                    if (guestInput)
                        guestInput.focus();
                    return;
                }
                const guestPwWrap = document.getElementById('guest-password-wrap');
                const guestPwInput = /** @type {HTMLInputElement|null} */(document.getElementById('guest-password'));
                const needsGuestPw = guestPwWrap && !guestPwWrap.classList.contains('invisible');
                if (needsGuestPw && (!guestPwInput || !guestPwInput.value)) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    if (errEl) {
                        errEl.textContent = 'لطفاً رمز عبور عمومی کلاس را وارد کنید.';
                        errEl.classList.remove('invisible');
                    }
                    if (guestPwInput)
                        guestPwInput.focus();
                    return;
                }
                if (errEl) {
                    errEl.textContent = '';
                    errEl.classList.add('invisible');
                }
                try {
                    window.localStorage.setItem(STORAGE_GUEST_NAME, res.value);
                } catch (err) {
                    // ignore
                }
                const usernameInput = /** @type {HTMLInputElement|null} */(document.getElementById('username'));
                const pwInput = /** @type {HTMLInputElement|null} */(document.getElementById('password'));
                if (usernameInput)
                    usernameInput.value = res.value;
                if (pwInput) {
                    pwInput.value = (needsGuestPw && guestPwInput) ? guestPwInput.value : '';
                }
                if (guestPwInput)
                    guestPwInput.value = '';
            }, true);
        }

        // Keep login card title synced with #title updated by galene.js
        const titleEl = document.getElementById('title');
        if (titleEl && typeof MutationObserver !== 'undefined') {
            new MutationObserver(syncLoginTitleFromHeader).observe(titleEl, {
                childList: true,
                characterData: true,
                subtree: true,
            });
            syncLoginTitleFromHeader();
        }

        // Dropdowns
        bindDropdown('room-menu-btn', 'room-menu-dropdown');
        bindDropdown('chat-menu-btn', 'chat-menu-dropdown');
        bindDropdown('tools-menu-btn', 'tools-menu-dropdown');
        const toolsDrop = document.getElementById('tools-menu-dropdown');
        if (toolsDrop) {
            toolsDrop.addEventListener('click', function(e) {
                const target = /** @type {HTMLElement} */(e.target);
                if (target.closest && target.closest('.sr-dropdown-item'))
                    closeAllDropdowns();
            });
        }
        document.addEventListener('click', closeAllDropdowns);
        document.addEventListener('keydown', function(e) {
            if (e.key === 'Escape') {
                closeAllDropdowns();
                closeModal('settings-modal');
                closeModal('stats-modal');
                closeModal('close-room-modal');
                closeModal('poll-modal');
                closeModal('qa-modal');
            }
        });

        // Modals
        const settingsBtn = document.getElementById('menu-settings-btn');
        if (settingsBtn)
            settingsBtn.addEventListener('click', function() { openModal('settings-modal'); });
        const statsBtn = document.getElementById('menu-stats-btn');
        if (statsBtn)
            statsBtn.addEventListener('click', function() { openModal('stats-modal'); });
        const closeRoomBtn = document.getElementById('menu-close-room-btn');
        if (closeRoomBtn)
            closeRoomBtn.addEventListener('click', function() { openModal('close-room-modal'); });

        bindModalClose('settings-modal', ['settings-close-btn', 'settings-done-btn']);
        bindModalClose('stats-modal', ['stats-close-btn', 'stats-done-btn']);
        bindModalClose('close-room-modal', ['close-room-x-btn', 'close-room-cancel-btn']);

        // Layout toggles
        const ws = document.getElementById('mainrow');
        const toggleSidebar = document.getElementById('toggle-sidebar-btn');
        if (toggleSidebar && ws) {
            toggleSidebar.addEventListener('click', function() {
                const open = ws.getAttribute('data-sidebar') !== 'closed';
                ws.setAttribute('data-sidebar', open ? 'closed' : 'open');
                toggleSidebar.classList.toggle('is-active', !open);
                window.dispatchEvent(new Event('resize'));
            });
        }
        const toggleStrip = document.getElementById('toggle-strip-btn');
        if (toggleStrip && ws) {
            toggleStrip.addEventListener('click', function() {
                const open = ws.getAttribute('data-webcam-strip') !== 'closed';
                ws.setAttribute('data-webcam-strip', open ? 'closed' : 'open');
                toggleStrip.classList.toggle('is-active', !open);
                window.dispatchEvent(new Event('resize'));
            });
        }

        // Fullscreen stage toggle
        const fsBtn = document.getElementById('fullscreen-stage-btn');
        const fsIcon = document.getElementById('fullscreen-stage-icon');
        const stageCol = document.getElementById('right');
        if (fsBtn && stageCol) {
            fsBtn.addEventListener('click', function() {
                const doc = /** @type {any} */(document);
                const stage = /** @type {any} */(stageCol);
                if (document.fullscreenElement || doc.webkitFullscreenElement) {
                    const exit = document.exitFullscreen || doc.webkitExitFullscreen;
                    if (exit) {
                        const res = exit.call(document);
                        if (res && typeof res.catch === 'function')
                            res.catch(function() { /* ignore */ });
                    }
                } else {
                    const req = stageCol.requestFullscreen || stage.webkitRequestFullscreen;
                    if (req) {
                        const res = req.call(stageCol);
                        if (res && typeof res.catch === 'function')
                            res.catch(function() { /* ignore */ });
                    }
                }
            });
            const onFsChange = function() {
                const doc = /** @type {any} */(document);
                if (fsIcon)
                    fsIcon.setAttribute('href', (document.fullscreenElement || doc.webkitFullscreenElement) ? '/icons.svg#icon-minimize' : '/icons.svg#icon-maximize');
            };
            document.addEventListener('fullscreenchange', onFsChange);
            document.addEventListener('webkitfullscreenchange', onFsChange);
        }

        // Side column split vs tabs
        try {
            const savedSideMode = readMigrated(STORAGE_SIDE_MODE, 'skyroom.sideMode');
            if (savedSideMode === 'tabs' || savedSideMode === 'split')
                setSideMode(savedSideMode);
        } catch (e) {
            // ignore
        }
        const modeToggle = document.getElementById('side-mode-toggle');
        if (modeToggle) {
            modeToggle.addEventListener('click', function() {
                const panel = document.getElementById('left-sidebar');
                const current = panel ? panel.getAttribute('data-side-mode') : 'split';
                setSideMode(current === 'split' ? 'tabs' : 'split');
            });
        }
        const tabUsers = document.getElementById('side-tab-users');
        const tabChat = document.getElementById('side-tab-chat');
        if (tabUsers)
            tabUsers.addEventListener('click', function() { setSideTab('users'); });
        if (tabChat)
            tabChat.addEventListener('click', function() { setSideTab('chat'); });

        // Mobile tabs
        document.querySelectorAll('.sr-mobile-tab').forEach(function(btn) {
            btn.addEventListener('click', function() {
                const target = btn.getAttribute('data-mobile-target');
                if (target)
                    setMobileTab(target);
            });
        });

        // Public UI helpers for companion modules
        window['SkyroomShell'] = {
            applyTheme: applyTheme,
            setLoginTab: setLoginTab,
            openModal: openModal,
            closeModal: closeModal,
            closeAllDropdowns: closeAllDropdowns,
            setSideMode: setSideMode,
            setSideTab: setSideTab,
            setMobileTab: setMobileTab,
        };
    }

    init();
})();
