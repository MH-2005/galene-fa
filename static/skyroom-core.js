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

    window['SkyroomCore'] = {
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
    };
})();
