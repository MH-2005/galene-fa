'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('qa-fix: gotConnected does not reveal room before server confirms join', () => {
    const js = read('static/galene.js');
    const m = js.match(/async function gotConnected\(\)\s*\{[\s\S]*?\}/);
    assert.ok(m, 'gotConnected must exist');
    assert.doesNotMatch(m[0], /setConnected\(true\)/, 'must not call setConnected(true) before join succeeds');
    assert.match(js, /if\(kind === 'join'\)\s*\{\s*setLoginBusy\(false\);\s*setConnected\(true\);\s*\}/);
});

test('qa-fix: a.btn:hover preserves button contrast and light mode styles center stage', () => {
    const common = read('static/common.css');
    assert.match(common, /a\.btn-primary:hover\s*\{[\s\S]*?color:\s*#fff/);
    assert.match(common, /a\.btn:hover\s*\{\s*text-decoration:\s*none;/);
    assert.match(common, /\[data-theme="light"\][\s\S]*--bg-stage:\s*#e8eef4/);

    const sky = read('static/skyroom.css');
    assert.match(sky, /\[data-theme="light"\] \.sr-stage-area/);
    assert.match(sky, /\[data-theme="light"\] \.sr-stage-empty/);
    assert.match(sky, /#header-theme-btn\s*\{\s*display:\s*inline-flex;/);
});

test('qa-fix: chat trims whitespace, webcam locks in-flight clicks, mic-only hides empty box, media replays', () => {
    const js = read('static/galene.js');
    assert.match(js, /let trimmed = data\.trim\(\);\s*if\(trimmed === ''\)\s*return;/);
    assert.match(js, /let localMediaBusy = false;/);
    assert.match(js, /let display = hasVideo \|\| c\.label === 'video' \|\| \(!c\.up && !!getSettings\(\)\.displayAll\);/);
    assert.match(js, /volume\.classList\.toggle\('invisible', !!\(c\.up \|\| !hasAudio\)\);/);
    assert.match(js, /video\.onended = function\(\)/);
    assert.match(js, /saveSessionToken\(targetGroup,\s*token\)/);
    assert.match(js, /loadSessionToken\(group\)/);
    assert.match(js, /local-rec-download-bar/);
    assert.match(js, /close-room-stop-rec-btn/);
});

test('qa-fix: mainpage hides public rooms by default and admin adds createdAt, dashboard Edit, Excel .xls, and settings', () => {
    const mp = read('static/mainpage.js');
    assert.match(mp, /if \(b\.showPublicRooms === true\)/);
    assert.doesNotMatch(mp, /^    listPublicGroups\(\);\s*$/m);

    const ahtml = read('static/admin/index.html');
    assert.match(ahtml, /<th>زمان ایجاد<\/th>/);
    assert.match(ahtml, /id="set-show-public"/);
    assert.match(ahtml, /id="set-max-per-ip"/);
    assert.match(ahtml, /id="att-export-xls-btn"/);
    assert.match(ahtml, /id="usr-gen-pw-btn"/);
    assert.match(ahtml, /id="auth-forgot-btn"/);
    assert.doesNotMatch(ahtml, /id="cls-public"[^>]*checked/);

    const ajs = read('static/admin/admin.js');
    assert.match(ajs, /formatDateTimeFa\(rm\.createdAt\)/);
    assert.match(ajs, /exportAttendanceXLSClient/);
    assert.match(ajs, /stop-recording/);
    assert.match(ajs, /sep=,/);
});

test('qa-fix: favicons, eye toggles, invite role, poll hideResults, Q&A/reaction locks, and nginx server_tokens off', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'static/favicon.svg')), true);
    for (const rel of [
        'static/index.html',
        'static/galene.html',
        'static/404.html',
        'static/change-password.html',
        'static/stats.html',
        'static/admin/index.html',
    ]) {
        assert.match(read(rel), /rel="icon"[^>]*href="\/favicon\.svg"/, `${rel} must link favicon.svg`);
    }
    const ghtml = read('static/galene.html');
    assert.match(ghtml, /id="invite-role"/);
    assert.match(ghtml, /id="poll-hide-results"/);
    assert.match(ghtml, /id="poll-card-reveal"/);
    assert.match(ghtml, /id="qa-lock-btn"/);
    assert.match(ghtml, /id="reactions-lock-btn"/);
    assert.match(ghtml, /data-pw-toggle="password"/);
    assert.match(ghtml, /id="login-forgot-btn"/);

    assert.match(read('static/theme-init.js'), /function wirePasswordToggles/);
    assert.match(read('deploy/nginx.conf'), /server_tokens off;/);
});

test('qa-fix: Go security caps (bulk-import 500, sessionTTL, token expiry, per-IP limits, rate limiters)', () => {
    assert.match(read('admin/users.go'), /const maxBulkImportRows = 500/);
    assert.match(read('admin/handler.go'), /maxBulkImportBody = 512 \* 1024/);
    assert.match(read('admin/auth.go'), /defaultSessionTTL = 2 \* time\.Hour/);
    assert.match(read('admin/auth.go'), /sessionIdleTTL\s*= 30 \* time\.Minute/);
    assert.match(read('rtpconn/webclient.go'), /func KickExpiredTokenClients/);
    assert.match(read('rtpconn/webclient.go'), /qaLocked/);
    assert.match(read('rtpconn/webclient.go'), /reactionsLocked/);
    assert.match(read('webserver/webserver.go'), /statusRateLimiter/);
    assert.match(read('webserver/webserver.go'), /wsRateLimiter/);
    assert.match(read('galene.go'), /KickExpiredTokenClients\(\)/);
});
