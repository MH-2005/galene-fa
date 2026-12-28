'use strict';
// Pre-compress static assets into .gz and .br files for zero-CPU Nginx gzip_static / Caddy serving.
// Usage: node scripts/precompress.mjs

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const STATIC_DIR = path.join(__dirname, '..', 'static');
const EXTS = new Set(['.js', '.css', '.svg', '.html', '.json']);
let count = 0;

function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walk(full);
            continue;
        }
        const ext = path.extname(entry.name).toLowerCase();
        if (!EXTS.has(ext) || entry.name.endsWith('.gz') || entry.name.endsWith('.br'))
            continue;
        const raw = fs.readFileSync(full);
        if (raw.length < 256)
            continue;
        fs.writeFileSync(full + '.gz', zlib.gzipSync(raw, { level: 9 }));
        if (typeof zlib.brotliCompressSync === 'function') {
            fs.writeFileSync(full + '.br', zlib.brotliCompressSync(raw, {
                params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 },
            }));
        }
        count++;
    }
}

walk(STATIC_DIR);
console.log(`Pre-compressed ${count} static asset(s) to .gz/.br`);
