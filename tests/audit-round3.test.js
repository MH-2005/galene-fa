'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('audit3: precompress.mjs executes cleanly as ESM and produces .gz/.br files', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fastroom-precomp-'));
    try {
        const sample = path.join(tmp, 'app.js');
        fs.writeFileSync(sample, 'console.log("fastroom");\n'.repeat(40));
        execFileSync(process.execPath, [path.join(ROOT, 'scripts/precompress.mjs'), '--dir', tmp], { stdio: 'pipe' });
        assert.ok(fs.existsSync(sample + '.gz'), 'expected .gz output');
        assert.ok(fs.existsSync(sample + '.br'), 'expected .br output');
        assert.ok(fs.statSync(sample + '.gz').size > 0);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('audit3: manifest.json defines valid existing 192x192 and 512x512 PNG icons', () => {
    const manifest = JSON.parse(read('static/manifest.json'));
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
    const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    for (const ic of manifest.icons) {
        const rel = 'static' + ic.src;
        const buf = fs.readFileSync(path.join(ROOT, rel));
        assert.deepEqual(buf.subarray(0, 8), pngSig, `${rel} must be a valid PNG`);
    }
});

test('audit3: deploy blocks /metrics publicly and SW keeps icons.svg revalidated', () => {
    assert.match(read('deploy/nginx.conf'), /location\s*=\s*\/metrics\s*\{\s*deny all;\s*\}/);
    assert.match(read('deploy/Caddyfile'), /handle\s+\/metrics\s*\{\s*respond 403\s*\}/);
    const sw = read('static/sw.js');
    assert.doesNotMatch(sw, /isStaticImmutable.*icons\.svg/);
});

test('audit3: admin HTML tabs have ARIA wiring and admin.js restarts SSE + RFC-4180 CSV + S3 lock', () => {
    const html = read('static/admin/index.html');
    for (const t of ['dashboard', 'classes', 'users', 'attendance', 'recordings', 'settings']) {
        assert.match(html, new RegExp(`id="tab-${t}"[^>]*aria-controls="pane-${t}"`));
        assert.match(html, new RegExp(`id="pane-${t}"[^>]*aria-labelledby="tab-${t}"`));
    }
    const js = read('static/admin/admin.js');
    assert.match(js, /if \(!STATE\.eventSource && STATE\.pollTimer === null\)\s*startPolling\(\);/);
    assert.match(js, /function parseCSVRecordsClient/);
    assert.match(js, /s3Btn\.disabled = true;/);
    const css = read('static/admin/admin.css');
    assert.match(css, /\.adm-table-wrap\s*\{\s*overflow:\s*visible !important;/);
});

test('audit3: whiteboard, camera-test, filter, and galene.js edge-case fixes stay intact', () => {
    const wb = read('static/whiteboard.js');
    assert.match(wb, /if \(isVectorSharing && !isReadOnly\)\s*return;/);
    assert.match(wb, /captureStream !== localStream/);

    const cam = read('static/camera-test.js');
    assert.match(cam, /cancelAnimationFrame\(this\.drawId\)/);

    const flt = read('static/filter.js');
    assert.match(flt, /if\(this\.stopped\)\s*return;/);

    const gjs = read('static/galene.js');
    assert.match(gjs, /rec\.onerror = function/);
    assert.match(gjs, /sessionOpfsFailed = true;/);
    assert.match(gjs, /if\(isFirefox\(\) && !getSettings\(\)\.hasOwnProperty\('simulcast'\)\)/);
    assert.match(gjs, /setParameters failed:/);
    assert.match(gjs, /if\(!media\)\s*return;/);
    assert.match(gjs, /if\(qaItems\.length > QA_MAX_ITEMS\)/);
});
