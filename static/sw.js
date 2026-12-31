// FastRoom lightweight Service Worker (static shell caching only).
// Never intercepts WebSocket, signaling, API, recordings, metrics, or live branding responses.

'use strict';

const CACHE_NAME = 'fastroom-shell-v9';
const SHELL_ASSETS = [
    '/common.css',
    '/skyroom.css',
    '/mainpage.css',
    '/icons.svg',
    '/favicon.svg',
    '/fonts/Vazirmatn-Variable.woff2',
    '/theme-init.js',
    '/i18n-fa.js',
    '/skyroom-core.js',
    '/settings.js',
];

const BYPASS_PREFIXES = [
    '/ws',
    '/galene-api/',
    '/admin/api/',
    '/recordings/',
    '/slides/',
    '/slides-images/',
    '/slides-session/',
    '/metrics',
    '/branding.json',
    '/public-groups.json',
];

self.addEventListener('install', function(event) {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(function(cache) { return cache.addAll(SHELL_ASSETS); })
            .catch(function() { /* keep installing even if one asset misses */ })
            .then(function() { return self.skipWaiting(); })
    );
});

self.addEventListener('activate', function(event) {
    event.waitUntil(
        caches.keys().then(function(keys) {
            return Promise.all(
                keys.filter(function(k) { return k.startsWith('fastroom-shell-') && k !== CACHE_NAME; })
                    .map(function(k) { return caches.delete(k); })
            );
        }).then(function() { return self.clients.claim(); })
    );
});

self.addEventListener('fetch', function(event) {
    const req = event.request;
    if (req.method !== 'GET')
        return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin)
        return;
    for (let i = 0; i < BYPASS_PREFIXES.length; i++) {
        if (url.pathname.startsWith(BYPASS_PREFIXES[i]))
            return;
    }

    // Cache-first for immutable font/icon assets; stale-while-revalidate for JS/CSS shell assets
    const isShell = SHELL_ASSETS.indexOf(url.pathname) >= 0;
    if (isShell) {
        const isStaticImmutable = url.pathname.endsWith('.woff2');
        event.respondWith(
            caches.match(req).then(function(cached) {
                const networkFetch = fetch(req).then(function(resp) {
                    if (resp && resp.ok) {
                        const copy = resp.clone();
                        caches.open(CACHE_NAME).then(function(c) { c.put(req, copy); });
                    }
                    return resp;
                }).catch(function() { return cached; });

                if (isStaticImmutable && cached)
                    return cached;
                return cached ? (event.waitUntil(networkFetch), cached) : networkFetch;
            })
        );
    }
});
