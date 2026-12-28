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

test('audit2: management.js preserves false/0/empty strings, passes etag, and JSON-stringifies createToken', async () => {
    const calls = [];
    const ctx = vm.createContext({
        TextEncoder,
        btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
        fetch: async (url, opts) => {
            calls.push({ url, opts: opts || {} });
            if (!opts || !opts.method || opts.method === 'GET') {
                return {
                    ok: true,
                    headers: { get: (k) => (k === 'ETag' ? '"etag-1"' : null) },
                    json: async () => ({ a: true, b: 5, c: 'hi', d: 'remove-me' }),
                };
            }
            return {
                ok: true,
                headers: { get: (k) => (k === 'Location' ? '/tok-1' : null) },
                json: async () => ({}),
            };
        },
    });
    vm.runInContext(read('static/management.js'), ctx);

    await ctx.updateGroup('class-a', { a: false, b: 0, c: '', d: null, e: undefined }, '"etag-1"');
    const getCall = calls[0];
    const putCall = calls[1];
    assert.equal(getCall.opts.headers['If-Match'], '"etag-1"');
    assert.equal(putCall.opts.method, 'PUT');
    assert.equal(putCall.opts.headers['If-Match'], '"etag-1"');
    assert.deepEqual(JSON.parse(putCall.opts.body), { a: false, b: 0, c: '' });

    const loc = await ctx.createToken('class-a', { group: 'class-a', permissions: ['message'] });
    assert.equal(loc, '/tok-1');
    const tokCall = calls[2];
    assert.equal(tokCall.opts.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(tokCall.opts.body), { group: 'class-a', permissions: ['message'] });
});

test('audit2: galene.js critical/high/medium fixes stay intact', () => {
    const js = read('static/galene.js');
    assert.match(js, /observedPeers\.set\(container,\s*c\.id\)/);
    assert.match(js, /if\(peer\)\s*\{\s*if\(value\)\s*peer\.classList\.add\('peer-active'\)/);
    assert.match(js, /streams:\s*\[c\.stream \|\| stream\]/);
    assert.match(js, /a\.removeAttribute\('href'\)/);
    assert.match(js, /media\.removeAttribute\('src'\)/);
    assert.match(js, /encodeURIComponent\(sg\.name\)/);
    assert.match(js, /delete st\.userdata\.requested\.low/);
    assert.match(js, /manualDisconnect = true;[\s\S]{0,160}serverConnection\.close\(\)/);
    assert.match(js, /setTimeout\(\(\) => URL\.revokeObjectURL\(url\),\s*1000\)/);
    assert.match(js, /if\(!cameraTest\)\s*return;/);
    assert.match(js, /if\(!details\.open\)\s*\{\s*await cameraTest\.stopStream\(\)/);
    assert.match(js, /let keepEndpoint = groupStatus\.endpoint;/);
});

test('audit2: camera-test, filter, whiteboard, settings, skyroom-shell safety guards', () => {
    const cam = read('static/camera-test.js');
    assert.match(cam, /src\.getAudioTracks\(\)\.length === 0/);

    const flt = read('static/filter.js');
    assert.match(flt, /this\.stopped = false;/);
    assert.match(flt, /if\(this\.stopped\)/);

    const wb = read('static/whiteboard.js');
    assert.match(wb, /activePointerId/);
    assert.match(wb, /releasePointerCapture/);
    assert.match(wb, /addEventListener\('pointercancel',\s*onPointerCancel\)/);
    assert.match(wb, /document\.body\.appendChild\(a\)/);

    const st = read('static/settings.js');
    assert.match(st, /try\s*\{\s*if\s*\(window\.localStorage\)/);
    assert.match(st, /try\s*\{\s*if\s*\(window\.sessionStorage\)/);

    const sh = read('static/skyroom-shell.js');
    assert.match(sh, /webkitRequestFullscreen/);
    assert.match(sh, /webkitFullscreenElement/);
});

test('audit2: admin.js handles bootstrap error, bulk reset, strict numbers, and authenticated downloads', () => {
    const js = read('static/admin/admin.js');
    assert.match(js, /function showBootstrapError/);
    assert.match(js, /function resetBulkPreview/);
    assert.match(js, /function downloadAuthenticated/);
    assert.match(js, /maxRaw === '' \|\| isNaN\(parsedMax\)/);
    assert.match(js, /pubRaw === '' \|\| isNaN\(parsedPub\)/);
});

test('audit2: utility HTML/JS pages include theme toggle, mr-hk.ir attribution, and table semantics', () => {
    for (const rel of ['static/404.html', 'static/change-password.html', 'static/stats.html']) {
        const html = read(rel);
        assert.match(html, /data-theme-toggle/, `${rel} should include theme toggle`);
        assert.match(html, /name="author" content="mr-hk\.ir"/, `${rel} should include author meta`);
        assert.match(html, /https:\/\/mr-hk\.ir/, `${rel} should link mr-hk.ir`);
    }
    const statsJs = read('static/stats.js');
    assert.match(statsJs, /createElement\('thead'\)/);
    assert.match(statsJs, /createElement\('tbody'\)/);
    const themeInit = read('static/theme-init.js');
    assert.match(themeInit, /MutationObserver/);
    assert.match(themeInit, /wireThemeToggles/);
});
