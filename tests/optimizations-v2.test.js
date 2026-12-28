'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('opt-v2: deploy configs tune UDP buffers, GOMEMLIMIT, GOGC, pre-compressed assets, and SSE', () => {
    const sysctl = read('deploy/sysctl-fastroom.conf');
    assert.match(sysctl, /net\.core\.rmem_max\s*=\s*16777216/);
    assert.match(sysctl, /net\.core\.wmem_max\s*=\s*16777216/);
    assert.match(sysctl, /net\.core\.netdev_max_backlog\s*=\s*5000/);

    const svc = read('deploy/fastroom.service');
    assert.match(svc, /GOGC=200/);
    assert.match(svc, /GOMEMLIMIT=/);

    const dc = read('docker-compose.yml');
    assert.match(dc, /GOGC:/);
    assert.match(dc, /GOMEMLIMIT:/);

    const nginx = read('deploy/nginx.conf');
    assert.match(nginx, /gzip_static on;/);
    assert.match(nginx, /location \/admin\/api\/events/);
    assert.match(nginx, /proxy_buffering off;/);

    const caddy = read('deploy/Caddyfile');
    assert.match(caddy, /encode zstd gzip/);
    assert.match(caddy, /\/admin\/api\/events/);
});

test('opt-v2: webserver enables WebSocket permessage-deflate and exposes MetricsHandler hook', () => {
    const ws = read('webserver/webserver.go');
    assert.match(ws, /EnableCompression:\s*true/);
    assert.match(ws, /var MetricsHandler http\.Handler/);
    assert.match(ws, /http\.Handle\("\/metrics", MetricsHandler\)/);
});

test('opt-v2: whiteboard supports Vector Sync while preserving server-recordable captureStream toggle', () => {
    const wb = read('static/whiteboard.js');
    assert.match(wb, /onVectorEvent/);
    assert.match(wb, /function startVectorShare/);
    assert.match(wb, /function applyRemoteEvent/);
    assert.match(wb, /canvas\.captureStream\(15\)/);
    assert.match(wb, /wb-video-sync-btn/);
});

test('opt-v2: galene.js adds contentHint motion/detail, ICE restart, audio-only, chat cap, reactions, poll, local rec, and Green Room ping', () => {
    const js = read('static/galene.js');
    assert.match(js, /t\.contentHint = 'motion'/);
    assert.match(js, /t\.contentHint = 'detail'/);
    assert.match(js, /st\.restartIce\(\)/);
    assert.match(js, /const CHAT_DOM_MAX = 200;/);
    assert.match(js, /function setAudioOnlyMode/);
    assert.match(js, /function spawnFloatingReaction/);
    assert.match(js, /case 'wbvec':/);
    assert.match(js, /case 'poll':/);
    assert.match(js, /function startLocalRecording/);
    assert.match(js, /greenroom-ping-btn/);
    assert.match(js, /document\.getElementById\('recordbutton'\)|'recordbutton'/);
    assert.match(js, /olderChatRows\.filter/);
    assert.match(js, /stopLocalRecording\(\);/);
});

test('opt-v2: skyroom.css adds CSS containment and disables blur on reduced-motion/power-save', () => {
    const css = read('static/skyroom.css');
    assert.match(css, /contain:\s*layout style paint/);
    assert.match(css, /\[data-power-save="true"\]/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*backdrop-filter:\s*none/);
});

test('opt-v2: admin panel adds room presets, SSE live updates, client CSV export, and print styles', () => {
    const html = read('static/admin/index.html');
    assert.match(html, /data-room-preset="class"/);
    assert.match(html, /data-room-preset="webinar"/);
    assert.match(html, /data-room-preset="meeting"/);
    assert.match(html, /id="att-print-btn"/);

    const js = read('static/admin/admin.js');
    assert.match(js, /new EventSource\('\/admin\/api\/events'/);
    assert.match(js, /startFallbackPolling/);
    assert.match(js, /exportAttendanceCSVClient/);
    assert.match(js, /\\uFEFF/);

    const css = read('static/admin/admin.css');
    assert.match(css, /@media print/);
});
