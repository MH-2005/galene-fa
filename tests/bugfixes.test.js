'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('bugfix: management.js fixes Content-Type typo, updateObject body, and UTF-8 btoa', async () => {
    const src = read('static/management.js');
    assert.doesNotMatch(src, /'Content-Type:'/, 'must not have trailing colon in Content-Type header');

    const calls = [];
    const ctx = {
        TextEncoder,
        btoa,
        Error,
        Headers,
        fetch: async (url, opts) => {
            calls.push({ url, opts });
            if ((opts && opts.method) === 'POST') {
                return { ok: true, status: 204, statusText: 'No Content', headers: new Headers() };
            }
            return {
                ok: true,
                status: 200,
                statusText: 'OK',
                headers: new Headers({ ETag: '"1"' }),
                json: async () => ({ description: 'old' }),
            };
        },
    };
    vm.runInNewContext(src, ctx);

    await ctx.updateObject('/galene-api/v0/.groups/test', { description: 'new' });
    const putCall = calls.find(c => c.opts && c.opts.method === 'PUT');
    assert.ok(putCall && putCall.opts.body, 'updateObject PUT must include JSON body');
    assert.equal(JSON.parse(putCall.opts.body).description, 'new');

    await ctx.setPassword('test', 'علی', false, 'رمزجدید', 'رمزقدیمی');
    const postCall = calls.find(c => c.opts && c.opts.method === 'POST');
    assert.ok(postCall && /^Basic /.test(postCall.opts.headers.Authorization));
});

test('bugfix: admin.js keeps session on change-password 401 and isolates allUsers from filters', () => {
    const js = read('static/admin/admin.js');
    assert.match(js, /url\s*!==\s*'\/admin\/api\/change-password'/);
    assert.match(js, /allUsers/);
    assert.match(js, /isSafeHref/);
    assert.match(js, /نامحدود/);
    assert.doesNotMatch(js, /d\.globalMaxClients\s*\|\|\s*200/);
    assert.doesNotMatch(js, /s\.globalMaxClients\s*\|\|\s*200/);
});

test('bugfix: admin HTML allows unlimited 0 cap and text base URL with https hint', () => {
    const html = read('static/admin/index.html');
    assert.match(html, /id="set-global-max"[^>]*min="0"/);
    assert.match(html, /id="set-base-url"[^>]*type="text"/);
    assert.match(html, /placeholder="https:\/\/meet\.example\.com"/);
});

test('bugfix: guest password, token bypass, reconnect password cache, and stats Escape cleanup', () => {
    const html = read('static/galene.html');
    assert.ok(html.includes('id="guest-password-wrap"'));
    assert.ok(html.includes('id="guest-password"'));

    const shell = read('static/skyroom-shell.js');
    assert.match(shell, /data-token-ready/);
    assert.match(shell, /guest-password/);
    assert.match(shell, /SkyroomStopStats/);

    const galene = read('static/galene.js');
    assert.match(galene, /lastJoinPassword/);
    assert.match(galene, /guestPasswordRequired/);
    assert.match(galene, /data-token-ready/);
    assert.match(galene, /SkyroomStopStats/);
});

test('bugfix: whiteboard uses vector command history, single-path highlighter, inline text, and onError', () => {
    const wb = read('static/whiteboard.js');
    assert.doesNotMatch(wb, /getImageData\(/, 'must not store raw ImageData snapshots in undo stack');
    assert.doesNotMatch(wb, /putImageData\(/);
    assert.doesNotMatch(wb, /window\.prompt\(/, 'must use inline input instead of window.prompt');
    assert.match(wb, /onError/);
});

test('bugfix: i18n translates server-enforced chat lock error', () => {
    const ctx = { window: {} };
    vm.runInNewContext(read('static/i18n-fa.js'), ctx);
    const out = ctx.window.SkyroomI18n.translateError('chat is locked');
    assert.match(out, /قفل/);
});
