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

test('fix: registerControlHandlers receives stream parameter c (prevents ReferenceError: c is not defined)', () => {
    const js = read('static/galene.js');
    assert.match(js, /registerControlHandlers\(c\.localId,\s*media,\s*container,\s*c\);/);
    assert.match(js, /function registerControlHandlers\(localId,\s*media,\s*container,\s*streamObj\)\s*\{\s*let c = streamObj \|\| \(serverConnection && serverConnection\.findByLocalId\(localId\)\);/);
    assert.match(js, /if\(c && !c\.up && c\.label === 'camera' && typeof IntersectionObserver !== 'undefined'\)/);
});

test('fix: toasts anchor at bottom-left and recording warns when no usable tracks exist', () => {
    const js = read('static/galene.js');
    const dispMatch = js.match(/function displayError\(message, level\)[\s\S]{0,450}/);
    assert.ok(dispMatch, 'displayError function must exist');
    assert.match(dispMatch[0], /let position = 'left';/);
    assert.match(dispMatch[0], /let gravity = 'bottom';/);

    assert.match(js, /getTracks\(\)\.some\(function\(t\)\s*\{\s*return t\.readyState === 'live';\s*\}\)/);

    const ctx = { window: {} };
    vm.runInNewContext(read('static/i18n-fa.js'), ctx);
    const msg = ctx.window.SkyroomI18n.translateError('Write to disk: no usable tracks found');
    assert.match(msg, /میکروفون|وبکم|اشتراک صفحه/);
});

test('fix: header uses non-overlapping flex layout with Tools dropdown and PDF/PPTX upload hooks', () => {
    const html = read('static/galene.html');
    assert.match(html, /id="tools-menu-btn"/);
    assert.match(html, /id="tools-menu-dropdown"/);
    assert.match(html, /id="slides-upload-btn"/);
    assert.match(html, /id="wb-slides-input"[^>]*accept="\.pdf,\.pptx,\.ppt"/);
    assert.match(html, /id="wb-upload-slides-btn"/);

    const css = read('static/skyroom.css');
    assert.match(css, /\.sr-header\s*\{[^}]*display:\s*flex;/);
    assert.match(css, /\.toastify\.toastify-top\s*\{[^}]*margin-top:\s*calc\(var\(--header-height\)/);

    const shell = read('static/skyroom-shell.js');
    assert.match(shell, /\['tools-menu-btn',\s*'tools-menu-dropdown'\]/);
    assert.match(shell, /\['reaction-btn',\s*'reaction-popover'\]/);

    const sw = read('static/sw.js');
    assert.ok(sw.includes("'/slides/'"), 'sw.js must bypass /slides/');
});

test('feature: whiteboard supports PDF/PPTX deck background layers and slide URL validation', () => {
    const wb = read('static/whiteboard.js');
    assert.match(wb, /const SLIDE_URL_RE =/);
    assert.match(wb, /function isValidSlideUrl/);
    assert.match(wb, /function loadDeck/);
    assert.match(wb, /async function uploadSlideFile/);
    assert.match(wb, /evt\.action === 'deck'/);
    assert.match(wb, /drawContainImage/);

    const proto = read('static/protocol.js');
    assert.match(proto, /sc\.slidesToken = m\.slidesToken \|\| null;/);
    assert.match(proto, /sc\.slidesViewToken = m\.slidesViewToken \|\| null;/);

    const nginx = read('deploy/nginx.conf');
    assert.match(nginx, /location \^~ \/slides\//);
    assert.match(nginx, /client_max_body_size 30m;/);

    const df = read('Dockerfile');
    assert.match(df, /poppler-utils/);
    assert.match(df, /INSTALL_LIBREOFFICE/);

    const gjs = read('static/galene.js');
    assert.match(gjs, /getSnapshotPayload\(\)/);
    assert.match(gjs, /ensureSlidesSession/);

    const sw = read('static/sw.js');
    assert.ok(sw.includes("'/slides-session/'"), 'sw.js must bypass /slides-session/');
    assert.match(wb, /buildSnapshotPayload/);
    assert.match(wb, /evt\.slideUrls/);
});
