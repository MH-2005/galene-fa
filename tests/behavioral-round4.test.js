'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const core = require(path.join(ROOT, 'static', 'skyroom-core.js'));

test('escapeHtmlCell neutralizes Excel formula injection prefixes and HTML chars', () => {
    assert.equal(core.escapeHtmlCell('=HYPERLINK("https://evil.example","x")'), "'=HYPERLINK(&quot;https://evil.example&quot;,&quot;x&quot;)");
    assert.equal(core.escapeHtmlCell('+1+1'), "'+1+1");
    assert.equal(core.escapeHtmlCell('-2*3'), "'-2*3");
    assert.equal(core.escapeHtmlCell('@SUM(A1:A2)'), "'@SUM(A1:A2)");
    assert.equal(core.escapeHtmlCell('\tcmd'), "'\tcmd");
    assert.equal(core.escapeHtmlCell('\rcmd'), "'\rcmd");
    assert.equal(core.escapeHtmlCell('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
    assert.equal(core.escapeHtmlCell('001234'), '001234');
    assert.equal(core.escapeHtmlCell(null), '');
});

test('parseCSVRecordsClient handles BOM, multiline quotes, and rejects trailing junk after closing quote', () => {
    const valid = core.parseCSVRecordsClient('\uFEFFusername,password,display_name,role\r\n"ali","1234","علی\nرضایی",message\r\n"sara" , "5678", "سارا", present');
    assert.equal(valid.length, 3);
    assert.equal(valid[0].malformed, undefined);
    assert.equal(valid[1].fields[0], 'ali');
    assert.equal(valid[1].fields[2], 'علی\nرضایی');
    assert.equal(valid[1].malformed, undefined);
    assert.equal(valid[2].fields[0], 'sara');
    assert.equal(valid[2].malformed, undefined);

    const junk = core.parseCSVRecordsClient('"alice"junk,pass,Alice,message\n"bob",pass,Bob,message');
    assert.equal(junk.length, 2);
    assert.equal(junk[0].malformed, true);
    assert.equal(junk[1].malformed, undefined);

    const unclosed = core.parseCSVRecordsClient('"alice,pass,Alice,message');
    assert.equal(unclosed[0].malformed, true);
});

test('slide deck helpers validate png/webp/jpg, parse meta, and detect unchanged slideUrls', () => {
    const deckId = '0123456789abcdef0123456789abcdef';
    const pngUrl = `/slides/math-101/${deckId}/slide-001.png`;
    const webpUrl = `/slides/math-101/${deckId}/slide-002.webp`;
    const jpgUrl = `/slides/math-101/${deckId}/slide-003.jpg`;
    assert.equal(core.isValidSlideUrl(pngUrl), true);
    assert.equal(core.isValidSlideUrl(webpUrl), true);
    assert.equal(core.isValidSlideUrl(jpgUrl), true);
    assert.equal(core.isValidSlideUrl('/slides/../etc/passwd'), false);
    assert.equal(core.isValidSlideUrl('https://evil.example/slide-001.png'), false);

    assert.deepEqual(core.parseDeckMetaFromUrl(webpUrl), { groupKey: 'math-101', deckId });
    assert.deepEqual(core.parseDeckMetaFromUrl('bad'), { groupKey: '', deckId: '' });

    assert.equal(core.sameSlideUrls([pngUrl, webpUrl], [pngUrl, webpUrl]), true);
    assert.equal(core.sameSlideUrls([pngUrl, webpUrl], [pngUrl, jpgUrl]), false);
    assert.equal(core.sameSlideUrls([pngUrl], [pngUrl, webpUrl]), false);
});

test('recommendVideoCap downshifts camera quality above threshold and 2x threshold', () => {
    assert.deepEqual(core.recommendVideoCap(30, 50), { tier: 'normal', width: 0, height: 0, maxBitrate: 0 });
    assert.deepEqual(core.recommendVideoCap(50, 50), { tier: 'normal', width: 0, height: 0, maxBitrate: 0 });
    assert.deepEqual(core.recommendVideoCap(51, 50), { tier: 'medium', width: 854, height: 480, maxBitrate: 500000 });
    assert.deepEqual(core.recommendVideoCap(101, 50), { tier: 'low', width: 640, height: 360, maxBitrate: 280000 });
    assert.deepEqual(core.recommendVideoCap(500, 0), { tier: 'normal', width: 0, height: 0, maxBitrate: 0 });
});

test('theme-init password toggle helper updates type, aria-pressed, aria-label, title, and icon href', () => {
    const src = fs.readFileSync(path.join(ROOT, 'static', 'theme-init.js'), 'utf8');
    const useEl = { attrs: { href: '/icons.svg#icon-eye' }, setAttribute(k, v) { this.attrs[k] = v; } };
    let clickHandler = null;
    const toggleBtn = {
        attrs: { 'data-pw-toggle': 'usr-password', 'aria-pressed': 'false', 'aria-label': 'نمایش رمز عبور', title: 'نمایش رمز عبور' },
        getAttribute(k) { return this.attrs[k] || null; },
        setAttribute(k, v) { this.attrs[k] = v; },
        querySelector() { return useEl; },
        addEventListener(ev, fn) { if (ev === 'click') clickHandler = fn; },
    };
    const inp = { id: 'usr-password', type: 'password' };
    const doc = {
        readyState: 'complete',
        documentElement: {
            getAttribute() { return 'dark'; },
            setAttribute() {},
            style: { setProperty() {} },
        },
        getElementById(id) { return id === 'usr-password' ? inp : null; },
        querySelectorAll(sel) {
            if (sel === '[data-pw-toggle]' || sel === '[data-pw-toggle="usr-password"]') return [toggleBtn];
            return [];
        },
        addEventListener() {},
    };
    const win = {
        localStorage: { getItem() { return null; }, setItem() {} },
        matchMedia() { return { matches: true }; },
    };
    win.document = doc;
    vm.runInNewContext(src, { window: win, document: doc, navigator: {}, MutationObserver: undefined, fetch: undefined });

    assert.equal(typeof win.FastRoomSetPasswordVisibility, 'function');
    assert.equal(typeof clickHandler, 'function');

    // Programmatic reveal (simulates #usr-gen-pw-btn)
    win.FastRoomSetPasswordVisibility('usr-password', true);
    assert.equal(inp.type, 'text');
    assert.equal(toggleBtn.attrs['aria-pressed'], 'true');
    assert.equal(toggleBtn.attrs['aria-label'], 'مخفی کردن رمز عبور');
    assert.equal(toggleBtn.attrs.title, 'مخفی کردن رمز عبور');
    assert.equal(useEl.attrs.href, '/icons.svg#icon-eye-off');

    // Programmatic reset (simulates openUserModal)
    win.FastRoomSetPasswordVisibility('usr-password', false);
    assert.equal(inp.type, 'password');
    assert.equal(toggleBtn.attrs['aria-pressed'], 'false');
    assert.equal(toggleBtn.attrs['aria-label'], 'نمایش رمز عبور');
    assert.equal(useEl.attrs.href, '/icons.svg#icon-eye');

    // User click toggles reveal back on
    clickHandler.call(toggleBtn);
    assert.equal(inp.type, 'text');
    assert.equal(toggleBtn.attrs['aria-label'], 'مخفی کردن رمز عبور');
});

test('all admin password inputs include eye toggle buttons and bundled pdf.js exists locally', () => {
    const adminHtml = fs.readFileSync(path.join(ROOT, 'static', 'admin', 'index.html'), 'utf8');
    for (const id of ['auth-password', 'auth-password-confirm', 'cls-guest-pw', 'pw-current', 'pw-new', 'pw-new-confirm']) {
        assert.match(adminHtml, new RegExp(`data-pw-toggle="${id}"`), `missing eye toggle for ${id}`);
    }
    assert.ok(fs.existsSync(path.join(ROOT, 'static', 'third-party', 'pdfjs', 'pdf.min.js')));
    assert.ok(fs.existsSync(path.join(ROOT, 'static', 'third-party', 'pdfjs', 'pdf.worker.min.js')));
});

test('round-4 regression guards are present in galene.js, whiteboard.js, mainpage.js, and skyroom.css', () => {
    const galene = fs.readFileSync(path.join(ROOT, 'static', 'galene.js'), 'utf8');
    const wb = fs.readFileSync(path.join(ROOT, 'static', 'whiteboard.js'), 'utf8');
    const main = fs.readFileSync(path.join(ROOT, 'static', 'mainpage.js'), 'utf8');
    const css = fs.readFileSync(path.join(ROOT, 'static', 'skyroom.css'), 'utf8');

    assert.match(galene, /async function gotJoined\(kind, joinedGroup,/);
    assert.match(galene, /default:\s*token = null;[\s\S]{0,160}setLoginBusy\(false\);/);
    assert.match(galene, /let trimmed = data\.trim\(\);\s*if\(trimmed === ''\)/);
    assert.match(galene, /volume\.classList\.toggle\('invisible'/);
    assert.doesNotMatch(galene, /volume\.remove\(\)/);
    assert.match(galene, /!c\.up && !!getSettings\(\)\.displayAll/);
    assert.match(galene, /groupData\.qaLocked && !privileged && sqp\.indexOf\('op'\) < 0/);
    assert.match(galene, /groupData\.reactionsLocked && !privileged && srxp\.indexOf\('op'\) < 0/);
    assert.match(galene, /renderPDFClientSide/);
    assert.match(galene, /pollSlideJob/);

    assert.match(wb, /if \(!sameSlideUrls\(curUrls, nextUrls\)\)/);
    assert.match(wb, /let isDeletingDeck = false;/);

    assert.match(main, /catch \(err\) \{\s*publicRoomsLoaded = false;/);
    assert.match(css, /\.toastify\.toastify-top \{\s*margin-top: calc\(var\(--header-height\) \+ 3\.4rem\) !important;/);

    const adminHtml = fs.readFileSync(path.join(ROOT, 'static', 'admin', 'index.html'), 'utf8');
    const adminJs = fs.readFileSync(path.join(ROOT, 'static', 'admin', 'admin.js'), 'utf8');
    for (const id of ['att-pagination', 'att-page-info', 'att-page-size', 'att-page-prev', 'att-page-next', 'att-page-numbers']) {
        assert.match(adminHtml, new RegExp(`id="${id}"`), `missing ${id}`);
    }
    assert.match(adminJs, /&paged=1&page=/);
    assert.match(adminJs, /renderAttendancePagination/);
});
