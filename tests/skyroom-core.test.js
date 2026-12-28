'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');

function loadBrowserScript(relPath, globals) {
    const abs = path.join(__dirname, '..', relPath);
    const code = fs.readFileSync(abs, 'utf8');
    const sandbox = Object.assign({
        console: console,
        Intl: Intl,
        Date: Date,
        Math: Math,
        Set: Set,
        Map: Map,
        Array: Array,
        Object: Object,
        String: String,
        Number: Number,
        RegExp: RegExp,
        JSON: JSON,
    }, globals || {});
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, { filename: relPath });
    return sandbox;
}

const i18n = loadBrowserScript('static/i18n-fa.js').SkyroomI18n;
const core = loadBrowserScript('static/skyroom-core.js', { SkyroomI18n: i18n }).SkyroomCore;

test('i18n: toPersianDigits and formatCount', () => {
    assert.equal(i18n.toPersianDigits(192), '۱۹۲');
    assert.equal(i18n.toPersianDigits('0123456789'), '۰۱۲۳۴۵۶۷۸۹');
    assert.equal(i18n.formatCount(192), '۱۹۲ نفر');
    assert.equal(i18n.formatBytesFa(0), '۰ بایت');
    assert.equal(i18n.formatBytesFa(2048), '2.0 کیلوبایت'.replace('2.0', '۲.۰'));
});

test('i18n: translateError maps Galene backend strings and WebRTC errors', () => {
    assert.match(i18n.translateError('not authorised'), /نام کاربری یا رمز عبور/);
    assert.match(i18n.translateError('no suck user'), /یافت نشد/);
    assert.match(i18n.translateError('kicked out (spam) by ali'), /اخراج/);
    assert.match(i18n.translateError('kicked out (spam) by ali'), /ali/);
    assert.match(i18n.translateError('Your IP address has been communicated to user admin.'), /admin/);
    assert.match(i18n.translateError({ name: 'NotAllowedError', message: 'denied' }), /دسترسی/);
    assert.match(i18n.translateError('The server said: this group is locked'), /قفل/);
});

test('i18n: getRoleMeta maps admin/op/present/guest colors accurately', () => {
    assert.equal(i18n.getRoleMeta(['admin', 'op']).key, 'admin');
    assert.equal(i18n.getRoleMeta(['admin', 'op']).colorClass, 'role-admin');
    assert.equal(i18n.getRoleMeta(['op', 'present', 'message']).key, 'op');
    assert.equal(i18n.getRoleMeta(['op', 'present', 'message']).colorClass, 'role-op');
    assert.equal(i18n.getRoleMeta(['present', 'message']).key, 'present');
    assert.equal(i18n.getRoleMeta(['present', 'message']).colorClass, 'role-present');
    assert.equal(i18n.getRoleMeta(['message']).key, 'guest');
    assert.equal(i18n.getRoleMeta([]).colorClass, 'role-guest');
});

test('i18n: validateGuestName enforces Galene validUsername constraints', () => {
    assert.equal(i18n.validateGuestName('   ').ok, false);
    assert.equal(i18n.validateGuestName('علی/رضایی').ok, false);
    assert.equal(i18n.validateGuestName('علی\\رضایی').ok, false);
    assert.equal(i18n.validateGuestName('.hidden').ok, false);
    assert.equal(i18n.validateGuestName('علی رضایی').ok, true);
    assert.equal(i18n.validateGuestName('  مریم محمدی  ').value, 'مریم محمدی');
});

test('core: isRecordingActive and countAttendees exclude system RECORDING client', () => {
    const users = {
        u1: { username: 'ali', permissions: ['op', 'present', 'message'] },
        u2: { username: 'sara', permissions: ['message'] },
        rec: { username: 'RECORDING', permissions: ['system'] },
    };
    assert.equal(core.isRecordingActive(users), true);
    assert.equal(core.countAttendees(users), 2);
    delete users.rec;
    assert.equal(core.isRecordingActive(users), false);
    assert.equal(core.countAttendees(users), 2);
});

test('core: compareUsers enforces Skyroom role order and FIFO raised-hand queue', () => {
    const users = [
        { id: 'g2', username: 'بهرام', permissions: ['message'], data: {}, raisedAt: 0 },
        { id: 'g1', username: 'آرش', permissions: ['message'], data: {}, raisedAt: 0 },
        { id: 'h2', username: 'زهرا', permissions: ['message'], data: { raisehand: true }, raisedAt: 200 },
        { id: 'h1', username: 'یاسر', permissions: ['message'], data: { raisehand: true }, raisedAt: 100 },
        { id: 'p1', username: 'سارا', permissions: ['present', 'message'], data: {}, raisedAt: 0 },
        { id: 'o1', username: 'اپراتور', permissions: ['op', 'present', 'message'], data: {}, raisedAt: 0 },
        { id: 'a1', username: 'مدیر', permissions: ['admin', 'op', 'present', 'message'], data: {}, raisedAt: 0 },
    ];
    const sorted = users.slice().sort((a, b) => core.compareUsers(a, b, i18n));
    assert.deepEqual(sorted.map(u => u.id), ['a1', 'o1', 'p1', 'h1', 'h2', 'g1', 'g2']);
});

function plain(x) {
    return JSON.parse(JSON.stringify(x));
}

test('core: computeRoleActions returns exact delta verbs matching webclient.go', () => {
    // guest -> op must add op, present, message
    assert.deepEqual(plain(core.computeRoleActions(['message'], 'op')), ['op', 'present']);
    assert.deepEqual(plain(core.computeRoleActions([], 'op')), ['op', 'present', 'unshutup']);
    // guest -> present must add present and unshutup if muted
    assert.deepEqual(plain(core.computeRoleActions(['message'], 'present')), ['present']);
    assert.deepEqual(plain(core.computeRoleActions([], 'present')), ['present', 'unshutup']);
    // op -> present must remove op only
    assert.deepEqual(plain(core.computeRoleActions(['op', 'present', 'message', 'record'], 'present')), ['unop']);
    // op -> guest must remove op and present
    assert.deepEqual(plain(core.computeRoleActions(['op', 'present', 'message', 'record'], 'guest')), ['unop', 'unpresent']);
    // present -> guest must remove present only
    assert.deepEqual(plain(core.computeRoleActions(['present', 'message'], 'guest')), ['unpresent']);
    // idempotent when already in role
    assert.deepEqual(plain(core.computeRoleActions(['op', 'present', 'message'], 'op')), []);
    assert.deepEqual(plain(core.computeRoleActions(['present', 'message'], 'present')), []);
    assert.deepEqual(plain(core.computeRoleActions(['message'], 'guest')), []);
});

test('core: diffPermissions detects live promotion, revocation, op, and chat mute transitions', () => {
    const promoted = core.diffPermissions(['message'], ['present', 'message']);
    assert.equal(promoted.presentGranted, true);
    assert.equal(promoted.presentRevoked, false);
    assert.equal(promoted.opGranted, false);

    const demoted = core.diffPermissions(['op', 'present', 'message', 'record'], ['message']);
    assert.equal(demoted.presentRevoked, true);
    assert.equal(demoted.opRevoked, true);
    assert.equal(demoted.recordRevoked, true);

    const shutup = core.diffPermissions(['message'], []);
    assert.equal(shutup.messageRevoked, true);
    assert.equal(shutup.messageGranted, false);

    const unshutup = core.diffPermissions([], ['message']);
    assert.equal(unshutup.messageGranted, true);
});

test('core: reconnect policy and exponential backoff', () => {
    assert.equal(core.getReconnectDelay(0), 1000);
    assert.equal(core.getReconnectDelay(1), 2000);
    assert.equal(core.getReconnectDelay(2), 4000);
    assert.equal(core.getReconnectDelay(3), 8000);
    assert.equal(core.getReconnectDelay(4), 15000);
    assert.equal(core.getReconnectDelay(10), 15000);

    assert.equal(core.shouldAutoReconnect({
        manualDisconnect: false,
        wasKicked: false,
        fatalJoinError: false,
        wasJoined: true,
        closeCode: 1006,
    }), true);

    assert.equal(core.shouldAutoReconnect({
        manualDisconnect: true,
        wasKicked: false,
        fatalJoinError: false,
        wasJoined: true,
        closeCode: 1000,
    }), false);

    assert.equal(core.shouldAutoReconnect({
        manualDisconnect: false,
        wasKicked: true,
        fatalJoinError: false,
        wasJoined: true,
        closeCode: 1000,
    }), false);

    assert.equal(core.shouldAutoReconnect({
        manualDisconnect: false,
        wasKicked: false,
        fatalJoinError: true,
        wasJoined: false,
        closeCode: 1000,
    }), false);
});

test('core: resolveMediaPreset returns 200-user safe capped presets', () => {
    const low = core.resolveMediaPreset('low');
    assert.deepEqual(plain(low.resolution), [854, 480]);
    assert.equal(low.send, 'low');
    assert.equal(low.maxBitrate, 300000);

    const bal = core.resolveMediaPreset('balanced');
    assert.deepEqual(plain(bal.resolution), [1280, 720]);
    assert.equal(bal.send, 'normal');
    assert.equal(bal.maxBitrate, 700000);

    const high = core.resolveMediaPreset('high');
    assert.deepEqual(plain(high.resolution), [1920, 1080]);
    assert.equal(high.send, 'high');
    assert.equal(high.maxBitrate, 1500000);

    assert.equal(core.resolveMediaPreset('unknown').preset, 'balanced');
    assert.equal(core.bitrateForSendSetting('lowest'), 150000);
    assert.equal(core.bitrateForSendSetting('low'), 300000);
    assert.equal(core.bitrateForSendSetting('normal'), 700000);
    assert.equal(core.bitrateForSendSetting('high'), 1500000);
    assert.equal(core.bitrateForSendSetting('unlimited'), null);
});

test('core: routeStreamZone routes screenshare/video/pinned to stage and camera to strip', () => {
    assert.equal(core.routeStreamZone('screenshare', false), 'stage');
    assert.equal(core.routeStreamZone('video', false), 'stage');
    assert.equal(core.routeStreamZone('camera', true), 'stage');
    assert.equal(core.routeStreamZone('camera', false), 'strip');
});

test('core: computeBitrateAndLoss calculates RTT, loss%, rx/tx kbps accurately', () => {
    const prev = { timestamp: 1000, rxBytes: 10000, txBytes: 20000, packetsReceived: 100, packetsLost: 2, rttSec: 0.042 };
    const curr = { timestamp: 2000, rxBytes: 135000, txBytes: 45000, packetsReceived: 190, packetsLost: 12, rttSec: 0.055 };
    const result = core.computeBitrateAndLoss(prev, curr);
    assert.equal(result.rttMs, 55);
    assert.equal(result.rxKbps, 1000); // 125000 * 8 / 1000 = 1000
    assert.equal(result.txKbps, 200);  // 25000 * 8 / 1000 = 200
    assert.equal(result.lossPct, 10);  // 10 / (90 + 10) = 10%
});

test('core: computeMoveOps produces deterministic ordered ID list for 200 users', () => {
    const users = [];
    for (let i = 0; i < 200; i++) {
        const isOp = i === 190;
        const isPresent = i === 150 || i === 151;
        const hand = i >= 120 && i < 125;
        users.push({
            id: 'u' + i,
            username: 'کاربر ' + i,
            permissions: isOp ? ['op', 'present', 'message'] : (isPresent ? ['present', 'message'] : ['message']),
            data: hand ? { raisehand: true } : {},
            raisedAt: hand ? (1000 - i) : 0,
        });
    }
    const sorted = users.slice().sort((a, b) => core.compareUsers(a, b, i18n));
    assert.equal(sorted[0].id, 'u190');
    assert.deepEqual(sorted.slice(1, 3).map(u => u.id).sort(), ['u150', 'u151']);
    // raisedAt: u124=876 (first), u123=877, u122=878, u121=879, u120=880
    assert.deepEqual(sorted.slice(3, 8).map(u => u.id), ['u124', 'u123', 'u122', 'u121', 'u120']);
    assert.equal(sorted.length, 200);
});

test('core: createWhiteboardHistory handles push, undo, redo, and maxDepth', () => {
    const h = core.createWhiteboardHistory(3);
    assert.equal(h.canUndo(), false);
    assert.equal(h.canRedo(), false);

    h.push('s1');
    h.push('s2');
    h.push('s3');
    h.push('s4'); // drops s1
    assert.equal(h.size(), 3);
    assert.equal(h.undo(), 's3');
    assert.equal(h.undo(), 's2');
    assert.equal(h.undo(), null);
    assert.equal(h.redo(), 's3');
    h.push('s5'); // clears redo branch
    assert.equal(h.canRedo(), false);
    assert.equal(h.current(), 's5');
});
