'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const core = require(path.join(ROOT, 'static', 'skyroom-core.js'));

test('resolveChatState never falls back from invalid private target to public chat (#1)', () => {
    const res = core.resolveChatState({
        chatMode: 'public',
        isOp: false,
        canMessage: true,
        privateTargetId: 'gone-user-id',
        targetExists: false,
    });
    assert.equal(res.route, 'block');
    assert.ok(res.error && res.error.length > 0);
});

test('resolveChatState enforces all 4 chat modes accurately', () => {
    // mods-only: student routes to modmsg, cannot DM peer, can DM op, op can post publicly
    assert.equal(core.resolveChatState({ chatMode: 'mods-only', isOp: false, canMessage: true }).route, 'modmsg');
    assert.equal(core.resolveChatState({ chatMode: 'mods-only', isOp: false, canMessage: true, privateTargetId: 'p1', targetExists: true, targetIsOp: false }).route, 'block');
    assert.equal(core.resolveChatState({ chatMode: 'mods-only', isOp: false, canMessage: true, privateTargetId: 'o1', targetExists: true, targetIsOp: true }).route, 'direct');
    assert.equal(core.resolveChatState({ chatMode: 'mods-only', isOp: true, canMessage: true }).route, 'public');

    // mods-only with allowPrivateToOps=false blocks student
    assert.equal(core.resolveChatState({ chatMode: 'mods-only', allowPrivateToOps: false, isOp: false, canMessage: true }).route, 'block');

    // both: toggles between public and modmsg cleanly
    assert.equal(core.resolveChatState({ chatMode: 'both', isOp: false, canMessage: true, wantModMsg: false }).route, 'public');
    assert.equal(core.resolveChatState({ chatMode: 'both', isOp: false, canMessage: true, wantModMsg: true }).route, 'modmsg');

    // closed: blocks non-op (including modmsg and direct), allows op
    assert.equal(core.resolveChatState({ chatMode: 'closed', isOp: false, canMessage: true, wantModMsg: true }).route, 'block');
    assert.equal(core.resolveChatState({ chatMode: 'closed', isOp: true, canMessage: true }).route, 'public');
});

test('round-5 regression guards: protocol #8/#39, admin #5, whiteboard #9, and mod inbox UI', () => {
    const proto = fs.readFileSync(path.join(ROOT, 'static', 'protocol.js'), 'utf8');
    assert.match(proto, /sc\.group = null;/);
    assert.match(proto, /deletedUser = sc\.users\[m\.id\] \|\| null;/);
    assert.match(proto, /sc\.onuser\.call\(sc, m\.id, m\.kind, deletedUser\);/);

    const galene = fs.readFileSync(path.join(ROOT, 'static', 'galene.js'), 'utf8');
    assert.match(galene, /function gotUser\(id, kind, deletedUser\)/);
    assert.match(galene, /function findDesktopShare\(\)/);
    assert.match(galene, /c\.userdata\.isWhiteboard = true;/);
    assert.match(galene, /case 'modmsg':/);
    assert.match(galene, /case 'modreply':/);
    assert.match(galene, /clearModInboxUI\(\);/);
    assert.doesNotMatch(galene, /if\(privateTargetId\)\s*setPrivateTarget\(null, ''\);\s*serverConnection\.chat/);

    const ghtml = fs.readFileSync(path.join(ROOT, 'static', 'galene.html'), 'utf8');
    for (const id of ['chat-tabs', 'chat-mode-select', 'mod-inbox-panel', 'mod-thread-list', 'mod-thread-messages', 'chat-dest-row']) {
        assert.match(ghtml, new RegExp(`id="${id}"`), `missing ${id}`);
    }

    const adminHtml = fs.readFileSync(path.join(ROOT, 'static', 'admin', 'index.html'), 'utf8');
    const adminJs = fs.readFileSync(path.join(ROOT, 'static', 'admin', 'admin.js'), 'utf8');
    assert.match(adminHtml, /id="cls-chat-mode"/);
    assert.match(adminHtml, /id="cls-allow-private-ops"/);
    assert.match(adminJs, /classesLoaded:/);
    assert.match(adminJs, /editingUserClasses/);
});
