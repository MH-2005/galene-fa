// Pure deterministic logic shared by the Skyroom-Clone UI and unit tests.
// Zero DOM dependency, zero external libraries, compatible with strict CSP.

'use strict';

(function() {
    /**
     * @param {Array<string>|null|undefined} perms
     * @returns {boolean}
     */
    function isSystem(perms) {
        return Array.isArray(perms) && perms.indexOf('system') >= 0;
    }

    /**
     * Return true if the server-side diskwriter recording client is present.
     * @param {Record<string, any>} users
     * @returns {boolean}
     */
    function isRecordingActive(users) {
        if (!users)
            return false;
        const keys = Object.keys(users);
        for (let i = 0; i < keys.length; i++) {
            const u = users[keys[i]];
            if (u && isSystem(u.permissions) && u.username === 'RECORDING')
                return true;
        }
        return false;
    }

    /**
     * Count visible attendees, excluding system clients such as RECORDING.
     * @param {Record<string, any>} users
     * @returns {number}
     */
    function countAttendees(users) {
        if (!users)
            return 0;
        let count = 0;
        const keys = Object.keys(users);
        for (let i = 0; i < keys.length; i++) {
            const u = users[keys[i]];
            if (u && !isSystem(u.permissions))
                count++;
        }
        return count;
    }

    /**
     * Return numeric role tier for sorting: admin(0) < op(1) < present(2) < guest(3).
     * @param {Array<string>} perms
     * @returns {number}
     */
    function roleRank(perms) {
        if (!Array.isArray(perms))
            return 3;
        if (perms.indexOf('admin') >= 0)
            return 0;
        if (perms.indexOf('op') >= 0)
            return 1;
        if (perms.indexOf('present') >= 0)
            return 2;
        return 3;
    }

    /**
     * Skyroom smart sorting comparator:
     *   1. admin (Red)
     *   2. op (Blue)
     *   3. present (Green)
     *   4. normal users with raised hand (FIFO queue by raisedAt)
     *   5. other normal users (Persian alphabetical)
     *
     * @param {{ id?: string, username?: string, permissions?: Array<string>, data?: Record<string, any>, raisedAt?: number }} a
     * @param {{ id?: string, username?: string, permissions?: Array<string>, data?: Record<string, any>, raisedAt?: number }} b
     * @param {{ compareNames?: (x: string, y: string) => number }} [i18n]
     * @returns {number}
     */
    function compareUsers(a, b, i18n) {
        const ra = roleRank(a.permissions || []);
        const rb = roleRank(b.permissions || []);
        if (ra !== rb)
            return ra - rb;

        // Raised-hand priority applies within normal users (and tie-breaks same tier)
        const ha = !!(a.data && a.data.raisehand);
        const hb = !!(b.data && b.data.raisehand);
        if (ha !== hb)
            return ha ? -1 : 1;

        if (ha && hb) {
            const ta = a.raisedAt || 0;
            const tb = b.raisedAt || 0;
            if (ta !== tb)
                return ta - tb;
        }

        const cmp = (i18n && i18n.compareNames)
            ? i18n.compareNames(a.username || '', b.username || '')
            : String(a.username || '').localeCompare(String(b.username || ''));
        if (cmp !== 0)
            return cmp;
        return String(a.id || '').localeCompare(String(b.id || ''));
    }

    /**
     * Compute exact ordered Galene userAction verbs needed to transition a target
     * user's permissions to desiredRole ('op' | 'present' | 'guest').
     * Matches rtpconn/webclient.go where op/unop only toggle op+record.
     *
     * @param {Array<string>} targetPerms
     * @param {'op'|'present'|'guest'} desiredRole
     * @returns {Array<string>}
     */
    function computeRoleActions(targetPerms, desiredRole) {
        const perms = Array.isArray(targetPerms) ? targetPerms : [];
        const hasOp = perms.indexOf('op') >= 0;
        const hasPresent = perms.indexOf('present') >= 0;
        const hasMessage = perms.indexOf('message') >= 0;
        /** @type {Array<string>} */
        const actions = [];

        if (desiredRole === 'op') {
            if (!hasOp) actions.push('op');
            if (!hasPresent) actions.push('present');
            if (!hasMessage) actions.push('unshutup');
        } else if (desiredRole === 'present') {
            if (hasOp) actions.push('unop');
            if (!hasPresent) actions.push('present');
            if (!hasMessage) actions.push('unshutup');
        } else {
            if (hasOp) actions.push('unop');
            if (hasPresent) actions.push('unpresent');
        }
        return actions;
    }

    /**
     * Compute permission transition flags between previous and new joined('change') arrays.
     * @param {Array<string>} prevPerms
     * @param {Array<string>} nextPerms
     */
    function diffPermissions(prevPerms, nextPerms) {
        const prev = Array.isArray(prevPerms) ? prevPerms : [];
        const next = Array.isArray(nextPerms) ? nextPerms : [];
        const has = function(list, p) { return list.indexOf(p) >= 0; };
        return {
            presentGranted: !has(prev, 'present') && has(next, 'present'),
            presentRevoked: has(prev, 'present') && !has(next, 'present'),
            opGranted: !has(prev, 'op') && has(next, 'op'),
            opRevoked: has(prev, 'op') && !has(next, 'op'),
            messageGranted: !has(prev, 'message') && has(next, 'message'),
            messageRevoked: has(prev, 'message') && !has(next, 'message'),
            recordGranted: !has(prev, 'record') && has(next, 'record'),
            recordRevoked: has(prev, 'record') && !has(next, 'record'),
        };
    }

    /**
     * Exponential backoff delay in ms (1s -> 2s -> 4s -> 8s -> 15s cap).
     * @param {number} attempt
     * @returns {number}
     */
    function getReconnectDelay(attempt) {
        const n = Math.max(0, attempt | 0);
        return Math.min(15000, 1000 * Math.pow(2, n));
    }

    /**
     * Decide whether an unexpected WebSocket close should trigger auto-reconnect.
     * @param {{ manualDisconnect: boolean, wasKicked: boolean, fatalJoinError: boolean, wasJoined: boolean, closeCode: number }} state
     * @returns {boolean}
     */
    function shouldAutoReconnect(state) {
        if (!state)
            return false;
        if (state.manualDisconnect || state.wasKicked || state.fatalJoinError)
            return false;
        return !!state.wasJoined;
    }

    /** @type {Record<string, { preset: string, resolution: [number, number], send: string, maxBitrate: number, simulcast: string }>} */
    const MEDIA_PRESETS = {
        low: {
            preset: 'low',
            resolution: [854, 480],
            send: 'low',
            maxBitrate: 300000,
            simulcast: 'auto',
        },
        balanced: {
            preset: 'balanced',
            resolution: [1280, 720],
            send: 'normal',
            maxBitrate: 700000,
            simulcast: 'auto',
        },
        high: {
            preset: 'high',
            resolution: [1920, 1080],
            send: 'high',
            maxBitrate: 1500000,
            simulcast: 'auto',
        },
    };

    /**
     * Resolve a 200-user safe media preset key.
     * @param {string} key
     */
    function resolveMediaPreset(key) {
        return MEDIA_PRESETS[key] || MEDIA_PRESETS.balanced;
    }

    /**
     * Map sendselect value to max bitrate in bps (null means unlimited).
     * @param {string} setting
     * @returns {number|null}
     */
    function bitrateForSendSetting(setting) {
        switch (setting) {
        case 'lowest':
            return 150000;
        case 'low':
            return 300000;
        case 'normal':
            return 700000;
        case 'high':
            return 1500000;
        case 'unlimited':
            return null;
        default:
            return 700000;
        }
    }

    /**
     * Determine whether a stream belongs on the main stage or the webcam strip.
     * @param {string} label
     * @param {boolean} isPinned
     * @returns {'stage'|'strip'}
     */
    function routeStreamZone(label, isPinned) {
        if (isPinned || label === 'screenshare' || label === 'video')
            return 'stage';
        return 'strip';
    }

    /**
     * Compute RTT (ms), packet loss (%), rx/tx bitrate (kbps) between two snapshots.
     * @param {{ timestamp: number, rxBytes: number, txBytes: number, packetsReceived: number, packetsLost: number, rttSec: number }|null} prev
     * @param {{ timestamp: number, rxBytes: number, txBytes: number, packetsReceived: number, packetsLost: number, rttSec: number }} curr
     */
    function computeBitrateAndLoss(prev, curr) {
        const rttMs = (curr && typeof curr.rttSec === 'number' && curr.rttSec >= 0)
            ? Math.round(curr.rttSec * 1000)
            : null;
        if (!prev || !curr || curr.timestamp <= prev.timestamp) {
            return { rttMs: rttMs, lossPct: 0, rxKbps: 0, txKbps: 0 };
        }
        const dtSec = (curr.timestamp - prev.timestamp) / 1000;
        const dRx = Math.max(0, curr.rxBytes - prev.rxBytes);
        const dTx = Math.max(0, curr.txBytes - prev.txBytes);
        const dRecv = Math.max(0, curr.packetsReceived - prev.packetsReceived);
        const dLost = Math.max(0, curr.packetsLost - prev.packetsLost);
        const totalPkts = dRecv + dLost;
        return {
            rttMs: rttMs,
            lossPct: totalPkts > 0 ? Math.round((dLost / totalPkts) * 1000) / 10 : 0,
            rxKbps: Math.round((dRx * 8) / dtSec / 1000),
            txKbps: Math.round((dTx * 8) / dtSec / 1000),
        };
    }

    /**
     * Bounded undo/redo stack for whiteboard slides (pure JS, testable in Node).
     * @param {number} [maxDepth]
     */
    function createWhiteboardHistory(maxDepth) {
        const limit = Math.max(1, maxDepth || 25);
        /** @type {Array<any>} */
        let stack = [];
        let index = -1;

        return {
            push: function(snapshot) {
                if (index < stack.length - 1)
                    stack = stack.slice(0, index + 1);
                stack.push(snapshot);
                if (stack.length > limit) {
                    stack.shift();
                } else {
                    index++;
                }
            },
            undo: function() {
                if (index <= 0)
                    return null;
                index--;
                return stack[index];
            },
            redo: function() {
                if (index < 0 || index >= stack.length - 1)
                    return null;
                index++;
                return stack[index];
            },
            canUndo: function() {
                return index > 0;
            },
            canRedo: function() {
                return index >= 0 && index < stack.length - 1;
            },
            current: function() {
                return index >= 0 ? stack[index] : null;
            },
            size: function() {
                return stack.length;
            },
            clear: function() {
                stack = [];
                index = -1;
            },
        };
    }

    /**
     * Escape HTML cell content and neutralize spreadsheet formula prefixes.
     * @param {any} v
     * @returns {string}
     */
    function escapeHtmlCell(v) {
        const raw = String(v == null ? '' : v);
        const safe = /^[=+\-@\t\r]/.test(raw) ? ("'" + raw) : raw;
        return safe
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    /**
     * RFC-4180 multi-line CSV parser flagging trailing garbage after closing quotes.
     * @param {string} raw
     * @returns {Array<{ line: number, fields: Array<string>, malformed?: boolean }>}
     */
    function parseCSVRecordsClient(raw) {
        const clean = String(raw || '').replace(/^\uFEFF/, '');
        const records = [];
        let row = [];
        let cur = '';
        let inQuotes = false;
        let afterClosingQuote = false;
        let fieldStart = true;
        let malformed = false;
        let lineNo = 1;
        let rowStartLine = 1;
        for (let i = 0; i < clean.length; i++) {
            const ch = clean[i];
            if (inQuotes) {
                if (ch === '"') {
                    if (clean[i + 1] === '"') { cur += '"'; i++; }
                    else { inQuotes = false; afterClosingQuote = true; }
                } else {
                    if (ch === '\n') lineNo++;
                    cur += ch;
                }
            } else {
                if (afterClosingQuote) {
                    if (ch === ',') {
                        row.push(cur); cur = ''; fieldStart = true; afterClosingQuote = false;
                    } else if (ch === '\r' || ch === '\n') {
                        if (ch === '\r' && clean[i + 1] === '\n') i++;
                        row.push(cur);
                        records.push(malformed ? { line: rowStartLine, fields: row, malformed: true } : { line: rowStartLine, fields: row });
                        row = []; cur = ''; fieldStart = true; afterClosingQuote = false; malformed = false;
                        lineNo++; rowStartLine = lineNo;
                    } else if (ch !== ' ' && ch !== '\t') {
                        malformed = true;
                    }
                    continue;
                }
                if (fieldStart && (ch === ' ' || ch === '\t')) {
                    cur += ch;
                } else if (fieldStart && ch === '"') {
                    cur = '';
                    inQuotes = true;
                    fieldStart = false;
                } else if (ch === ',') {
                    row.push(cur); cur = ''; fieldStart = true;
                } else if (ch === '\r' || ch === '\n') {
                    if (ch === '\r' && clean[i + 1] === '\n') i++;
                    row.push(cur);
                    records.push(malformed ? { line: rowStartLine, fields: row, malformed: true } : { line: rowStartLine, fields: row });
                    row = []; cur = ''; fieldStart = true; malformed = false;
                    lineNo++; rowStartLine = lineNo;
                } else {
                    cur += ch; fieldStart = false;
                }
            }
        }
        if (inQuotes) malformed = true;
        if (cur !== '' || row.length > 0) {
            row.push(cur);
            records.push(malformed ? { line: rowStartLine, fields: row, malformed: true } : { line: rowStartLine, fields: row });
        }
        return records;
    }

    const SLIDE_URL_RE = /^\/slides\/[a-zA-Z0-9_-]{2,48}\/[a-f0-9]{32}\/slide-[0-9]{3}\.(png|webp|jpg)$/;

    /**
     * @param {any} url
     * @returns {boolean}
     */
    function isValidSlideUrl(url) {
        return typeof url === 'string' && SLIDE_URL_RE.test(url);
    }

    /**
     * Extract groupKey and deckId from a validated slide URL.
     * @param {string} url
     * @returns {{ groupKey: string, deckId: string }}
     */
    function parseDeckMetaFromUrl(url) {
        if (!isValidSlideUrl(url))
            return { groupKey: '', deckId: '' };
        const parts = url.split('/');
        return { groupKey: parts[2] || '', deckId: parts[3] || '' };
    }

    /**
     * Compare two slide URL lists for structural equality.
     * @param {Array<string>} a
     * @param {Array<string>} b
     * @returns {boolean}
     */
    function sameSlideUrls(a, b) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
            return false;
        for (let i = 0; i < a.length; i++) {
            if ((a[i] || '') !== (b[i] || ''))
                return false;
        }
        return true;
    }

    /**
     * Recommend camera resolution/bitrate cap when online attendees exceed threshold.
     * @param {number} onlineCount
     * @param {number} threshold
     * @returns {{ tier: 'normal'|'medium'|'low', width: number, height: number, maxBitrate: number }|null}
     */
    function recommendVideoCap(onlineCount, threshold) {
        const t = parseInt(String(threshold || 0), 10);
        if (!t || t <= 0 || onlineCount <= t)
            return { tier: 'normal', width: 0, height: 0, maxBitrate: 0 };
        if (onlineCount > t * 2)
            return { tier: 'low', width: 640, height: 360, maxBitrate: 280000 };
        return { tier: 'medium', width: 854, height: 480, maxBitrate: 500000 };
    }

    /**
     * Resolve effective chat mode and routing rules so private drafts never leak to public chat.
     * @param {{ chatMode?: string, allowPrivateToOps?: boolean, chatLocked?: boolean, isOp?: boolean, canMessage?: boolean, wantModMsg?: boolean, privateTargetId?: string|null, targetExists?: boolean, targetIsOp?: boolean }} ctx
     * @returns {{ mode: 'public'|'mods-only'|'both'|'closed', canSendPublic: boolean, canSendToMods: boolean, route: 'public'|'direct'|'modmsg'|'block', error?: string }}
     */
    function resolveChatState(ctx) {
        const c = ctx || {};
        let mode = c.chatMode;
        if (mode !== 'public' && mode !== 'mods-only' && mode !== 'both' && mode !== 'closed') {
            mode = c.chatLocked ? 'closed' : 'public';
        }
        const isOp = !!c.isOp;
        const canMsg = !!c.canMessage;
        const allowPriv = c.allowPrivateToOps !== false;
        const canSendPublic = isOp || (canMsg && (mode === 'public' || mode === 'both'));
        const canSendToMods = !isOp && canMsg && allowPriv && mode !== 'closed';

        // Never fall back from an invalid private target to public chat!
        if (c.privateTargetId) {
            if (!c.targetExists) {
                return { mode, canSendPublic, canSendToMods, route: 'block', error: 'مخاطب پیام خصوصی دیگر در اتاق حضور ندارد؛ پیام شما ارسال نشد و متن حفظ گردید.' };
            }
            if (!isOp && mode === 'closed') {
                return { mode, canSendPublic, canSendToMods, route: 'block', error: 'گفت‌وگو توسط مدیر بسته شده است.' };
            }
            if (!isOp && mode === 'mods-only' && !c.targetIsOp) {
                return { mode, canSendPublic, canSendToMods, route: 'block', error: 'در حالت «فقط پیام به مدیران»، ارسال پیام مستقیم به سایر کاربران مجاز نیست.' };
            }
            return { mode, canSendPublic, canSendToMods, route: 'direct' };
        }

        if (!isOp && mode === 'mods-only') {
            return canSendToMods
                ? { mode, canSendPublic, canSendToMods, route: 'modmsg' }
                : { mode, canSendPublic, canSendToMods, route: 'block', error: 'ارسال پیام خصوصی به مدیران در این کلاس فعال نیست.' };
        }
        if (!isOp && mode === 'both' && c.wantModMsg) {
            return canSendToMods
                ? { mode, canSendPublic, canSendToMods, route: 'modmsg' }
                : { mode, canSendPublic, canSendToMods, route: 'block', error: 'ارسال پیام خصوصی به مدیران در این کلاس فعال نیست.' };
        }
        if (!canSendPublic) {
            return { mode, canSendPublic, canSendToMods, route: 'block', error: mode === 'closed' ? 'گفت‌وگو توسط مدیر بسته شده است.' : 'امکان ارسال پیام عمومی فعال نیست.' };
        }
        return { mode, canSendPublic, canSendToMods, route: 'public' };
    }

    const API = {
        isRecordingActive: isRecordingActive,
        countAttendees: countAttendees,
        roleRank: roleRank,
        compareUsers: compareUsers,
        computeRoleActions: computeRoleActions,
        diffPermissions: diffPermissions,
        getReconnectDelay: getReconnectDelay,
        shouldAutoReconnect: shouldAutoReconnect,
        resolveMediaPreset: resolveMediaPreset,
        bitrateForSendSetting: bitrateForSendSetting,
        routeStreamZone: routeStreamZone,
        computeBitrateAndLoss: computeBitrateAndLoss,
        createWhiteboardHistory: createWhiteboardHistory,
        escapeHtmlCell: escapeHtmlCell,
        parseCSVRecordsClient: parseCSVRecordsClient,
        isValidSlideUrl: isValidSlideUrl,
        parseDeckMetaFromUrl: parseDeckMetaFromUrl,
        sameSlideUrls: sameSlideUrls,
        recommendVideoCap: recommendVideoCap,
        resolveChatState: resolveChatState,
    };
    if (typeof window !== 'undefined')
        window['SkyroomCore'] = API;
    if (typeof module !== 'undefined' && module.exports)
        module.exports = API;
})();
