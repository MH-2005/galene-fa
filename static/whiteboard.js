// Lightweight client-side HTML5 Canvas Whiteboard (3-layer O(1) engine).
// Layer 1: background fill (white/blackboard, switched freely without hurting eraser paths).
// Layer 2: committedCanvas (flattened strokes older than MAX_UNDO — drawings never disappear!)
//          + baseCanvas (committedCanvas + recent undoable vector commands).
// Layer 3: visible canvas composite = background + baseCanvas + activeStroke (O(1) per pointermove).
// Publishes via canvas.captureStream(15) as a native Galene video track (zero backend load).

'use strict';

(function() {
    const CANVAS_W = 1280;
    const CANVAS_H = 720;
    const BG_WHITE = '#ffffff';
    const BG_BOARD = '#18362a';
    const MAX_UNDO = 40;
    const MAX_SLIDE_DECK = 60;
    const MAX_SLIDE_UPLOAD_BYTES = 25 * 1024 * 1024;
    const SLIDE_URL_RE = /^\/slides\/[a-zA-Z0-9_-]{2,48}\/[a-f0-9]{32}\/slide-[0-9]{3}\.(png|webp|jpg)$/;

    function coreHelper(name) {
        const core = /** @type {any} */(window['SkyroomCore']);
        return core && typeof core[name] === 'function' ? core[name] : null;
    }

    /** @type {Map<string, HTMLImageElement>} */
    const slideImageCache = new Map();
    /** @type {HTMLCanvasElement|null} */
    let scratchCanvas = null;
    /** @type {CanvasRenderingContext2D|null} */
    let scratchCtx = null;

    /** @type {Set<string>} */
    const loadingSlideUrls = new Set();

    function isValidSlideUrl(url) {
        const fn = coreHelper('isValidSlideUrl');
        return fn ? fn(url) : (typeof url === 'string' && SLIDE_URL_RE.test(url));
    }

    function parseDeckMetaFromUrl(url) {
        const fn = coreHelper('parseDeckMetaFromUrl');
        if (fn) return fn(url);
        if (!isValidSlideUrl(url)) return { groupKey: '', deckId: '' };
        const parts = url.split('/');
        return { groupKey: parts[2] || '', deckId: parts[3] || '' };
    }

    function sameSlideUrls(a, b) {
        const fn = coreHelper('sameSlideUrls');
        if (fn) return fn(a, b);
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if ((a[i] || '') !== (b[i] || '')) return false;
        }
        return true;
    }

    function getSlideImage(url) {
        if (!isValidSlideUrl(url))
            return null;
        const cached = slideImageCache.get(url);
        if (cached) {
            return cached.complete && cached.naturalWidth > 0 ? cached : null;
        }
        if (loadingSlideUrls.has(url))
            return null;
        loadingSlideUrls.add(url);
        const startLoad = function() {
            const img = new Image();
            img.decoding = 'async';
            img.onload = function() {
                loadingSlideUrls.delete(url);
                if (slideImageCache.size >= 120) {
                    const oldestKey = slideImageCache.keys().next().value;
                    if (oldestKey) slideImageCache.delete(oldestKey);
                }
                slideImageCache.set(url, img);
                const cur = slides[slideIndex];
                if (cur && cur.bgImageUrl === url)
                    renderCurrentSlide(activeStroke);
            };
            img.onerror = function() {
                loadingSlideUrls.delete(url);
            };
            img.src = url;
        };
        if (typeof callbacks.ensureSlidesSession === 'function') {
            Promise.resolve(callbacks.ensureSlidesSession()).then(startLoad, startLoad);
        } else {
            startLoad();
        }
        return null;
    }

    function drawContainImage(targetCtx, img) {
        const iw = img.naturalWidth || img.width;
        const ih = img.naturalHeight || img.height;
        if (!iw || !ih)
            return;
        const scale = Math.min(CANVAS_W / iw, CANVAS_H / ih);
        const dw = iw * scale;
        const dh = ih * scale;
        const dx = (CANVAS_W - dw) / 2;
        const dy = (CANVAS_H - dh) / 2;
        targetCtx.drawImage(img, dx, dy, dw, dh);
    }

    /** @type {HTMLCanvasElement|null} */
    let canvas = null;
    /** @type {CanvasRenderingContext2D|null} */
    let ctx = null;
    /** @type {MediaStream|null} */
    let captureStream = null;
    /** @type {number|null} */
    let keepaliveTimer = null;
    /** @type {HTMLInputElement|null} */
    let activeTextInput = null;

    let tool = 'pen';
    let drawing = false;
    /** @type {number|null} */
    let activePointerId = null;
    /** @type {any} */
    let activeStroke = null;
    let currentColor = '#1e293b';
    let currentSize = 4;
    let isSharing = false;
    let isVectorSharing = false;
    let isReadOnly = false;
    let isUploadingSlides = false;
    let isDeletingDeck = false;
    let currentDeckId = '';
    let currentDeckGroupKey = '';
    let keepaliveTick = 0;

    /** @type {Array<{ bg: string, bgImageUrl: string|null, committedCanvas: HTMLCanvasElement, committedCtx: CanvasRenderingContext2D, baseCanvas: HTMLCanvasElement, baseCtx: CanvasRenderingContext2D, commands: Array<any>, redo: Array<any> }>} */
    let slides = [];
    let slideIndex = 0;

    /** @type {{ onStartShare?: (stream: MediaStream) => Promise<void>, onStopShare?: () => void, onClose?: () => void, onError?: (err: unknown) => void, onVectorEvent?: (evt: any) => void, onUploadSlides?: (file: File) => Promise<{ deckId?: string, slides?: Array<string>, name?: string }|null>, onDeleteDeck?: (groupKey: string, deckId: string) => Promise<void>, ensureSlidesSession?: () => Promise<void> }} */
    let callbacks = {};

    function emitVector(evt) {
        if (!isVectorSharing || isReadOnly || !callbacks.onVectorEvent)
            return;
        try {
            callbacks.onVectorEvent(evt);
        } catch (err) {
            reportError(err);
        }
    }

    function i18n() {
        return /** @type {any} */(window['SkyroomI18n']);
    }

    function reportError(err) {
        if (callbacks.onError)
            callbacks.onError(err);
        else
            console.error(err);
    }

    function makeLayer() {
        const c = document.createElement('canvas');
        c.width = CANVAS_W;
        c.height = CANVAS_H;
        const context = c.getContext('2d');
        return { canvas: c, ctx: context };
    }

    function newSlide(bg, bgImageUrl) {
        const committed = makeLayer();
        const base = makeLayer();
        return {
            bg: bg || BG_WHITE,
            bgImageUrl: isValidSlideUrl(bgImageUrl) ? bgImageUrl : null,
            committedCanvas: committed.canvas,
            committedCtx: /** @type {CanvasRenderingContext2D} */(committed.ctx),
            baseCanvas: base.canvas,
            baseCtx: /** @type {CanvasRenderingContext2D} */(base.ctx),
            commands: [],
            redo: [],
        };
    }

    function drawCommand(targetCtx, cmd) {
        if (!targetCtx || !cmd)
            return;
        if (cmd.type === 'clear') {
            targetCtx.save();
            targetCtx.globalCompositeOperation = 'source-over';
            targetCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);
            targetCtx.restore();
            return;
        }
        if (cmd.type === 'text') {
            targetCtx.save();
            targetCtx.globalCompositeOperation = 'source-over';
            targetCtx.fillStyle = cmd.color;
            targetCtx.font = '600 ' + cmd.fontSize + 'px Vazirmatn, Tahoma, sans-serif';
            targetCtx.textBaseline = 'top';
            targetCtx.direction = 'rtl';
            const lines = String(cmd.text || '').split('\n');
            for (let i = 0; i < lines.length; i++) {
                targetCtx.fillText(lines[i], cmd.x, cmd.y + i * cmd.fontSize * 1.35);
            }
            targetCtx.restore();
            return;
        }
        if (cmd.type === 'stroke' && cmd.points && cmd.points.length > 0) {
            targetCtx.save();
            targetCtx.lineCap = 'round';
            targetCtx.lineJoin = 'round';
            if (cmd.tool === 'eraser') {
                // Erase transparently on drawing layer so changing board bg never leaves white streaks
                targetCtx.globalCompositeOperation = 'destination-out';
                targetCtx.strokeStyle = '#000000';
                targetCtx.lineWidth = Math.max(12, cmd.size * 4);
                targetCtx.globalAlpha = 1;
            } else if (cmd.tool === 'highlighter') {
                targetCtx.globalCompositeOperation = 'source-over';
                targetCtx.strokeStyle = cmd.color;
                targetCtx.lineWidth = Math.max(16, cmd.size * 4);
                targetCtx.globalAlpha = 0.28;
            } else {
                targetCtx.globalCompositeOperation = 'source-over';
                targetCtx.strokeStyle = cmd.color;
                targetCtx.lineWidth = cmd.size;
                targetCtx.globalAlpha = 1;
            }
            targetCtx.beginPath();
            targetCtx.moveTo(cmd.points[0][0], cmd.points[0][1]);
            if (cmd.points.length === 1) {
                targetCtx.lineTo(cmd.points[0][0] + 0.1, cmd.points[0][1] + 0.1);
            } else {
                for (let i = 1; i < cmd.points.length; i++) {
                    targetCtx.lineTo(cmd.points[i][0], cmd.points[i][1]);
                }
            }
            targetCtx.stroke();
            targetCtx.restore();
        }
    }

    function rebuildBaseLayer(slide) {
        if (!slide || !slide.baseCtx)
            return;
        slide.baseCtx.save();
        slide.baseCtx.globalCompositeOperation = 'source-over';
        slide.baseCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);
        slide.baseCtx.drawImage(slide.committedCanvas, 0, 0);
        slide.baseCtx.restore();
        for (let i = 0; i < slide.commands.length; i++) {
            drawCommand(slide.baseCtx, slide.commands[i]);
        }
    }

    // O(1) composite on every pointermove: background + optional slide image + cached baseCanvas + activeStroke
    function renderCurrentSlide(pendingStroke) {
        const slide = slides[slideIndex];
        if (!slide || !ctx)
            return;
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        ctx.fillStyle = slide.bg;
        ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
        if (slide.bgImageUrl) {
            const bgImg = getSlideImage(slide.bgImageUrl);
            if (bgImg)
                drawContainImage(ctx, bgImg);
        }
        if (pendingStroke && pendingStroke.tool === 'eraser') {
            if (!scratchCanvas) {
                const layer = makeLayer();
                scratchCanvas = layer.canvas;
                scratchCtx = layer.ctx;
            }
            if (scratchCtx && scratchCanvas) {
                scratchCtx.save();
                scratchCtx.globalCompositeOperation = 'source-over';
                scratchCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);
                scratchCtx.drawImage(slide.baseCanvas, 0, 0);
                scratchCtx.restore();
                drawCommand(scratchCtx, pendingStroke);
                ctx.drawImage(scratchCanvas, 0, 0);
                ctx.restore();
                return;
            }
        }
        ctx.drawImage(slide.baseCanvas, 0, 0);
        ctx.restore();
        if (pendingStroke) {
            drawCommand(ctx, pendingStroke);
        }
    }

    function pushCommand(cmd, fromRemote) {
        const slide = slides[slideIndex];
        if (!slide)
            return;
        slide.commands.push(cmd);
        slide.redo = [];
        // Apply incrementally onto baseCanvas (O(1))
        if (slide.commands.length > MAX_UNDO) {
            // Flatten oldest command permanently onto committedCanvas instead of discarding drawings
            const oldest = slide.commands.shift();
            drawCommand(slide.committedCtx, oldest);
            rebuildBaseLayer(slide);
        } else {
            drawCommand(slide.baseCtx, cmd);
        }
        if (!fromRemote)
            emitVector({ action: 'cmd', slideIndex: slideIndex, bg: slide.bg, cmd: cmd });
        syncToolbar();
    }

    function syncToolbar() {
        const slide = slides[slideIndex];
        const ind = document.getElementById('wb-slide-indicator');
        if (ind) {
            const fn = i18n() ? i18n().toPersianDigits : String;
            ind.textContent = fn(slideIndex + 1) + ' / ' + fn(slides.length);
        }
        const undoBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-undo'));
        const redoBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-redo'));
        if (undoBtn)
            undoBtn.disabled = !(slide && slide.commands.length > 0);
        if (redoBtn)
            redoBtn.disabled = !(slide && slide.redo.length > 0);
        const prevBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-prev-slide'));
        const nextBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-next-slide'));
        if (prevBtn)
            prevBtn.disabled = slideIndex <= 0;
        if (nextBtn)
            nextBtn.disabled = slideIndex >= slides.length - 1;
        const bgBtn = document.getElementById('wb-bg-toggle');
        if (bgBtn && slide)
            bgBtn.textContent = slide.bg === BG_BOARD ? 'تخته سیاه' : 'تخته سفید';
        const shareBtn = document.getElementById('wb-share-btn');
        if (shareBtn) {
            shareBtn.textContent = isVectorSharing ? 'توقف اشتراک برداری' : 'اشتراک برداری زنده';
            shareBtn.classList.toggle('btn-danger', isVectorSharing);
            shareBtn.classList.toggle('btn-primary', !isVectorSharing);
            shareBtn.classList.toggle('invisible', isReadOnly);
        }
        const vidBtn = document.getElementById('wb-video-sync-btn');
        if (vidBtn) {
            vidBtn.textContent = isSharing ? 'توقف ویدیو (ضبط)' : 'ضبط تصویری تخته';
            vidBtn.classList.toggle('is-active', isSharing);
            vidBtn.classList.toggle('invisible', isReadOnly);
        }
        const delDeckBtn = document.getElementById('wb-delete-deck-btn');
        if (delDeckBtn) {
            delDeckBtn.classList.toggle('invisible', isReadOnly || !currentDeckId || !currentDeckGroupKey);
        }
        const wbUpBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-upload-slides-btn'));
        if (wbUpBtn) wbUpBtn.disabled = isUploadingSlides;
        const menuUpBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('slides-upload-btn'));
        if (menuUpBtn) menuUpBtn.disabled = isUploadingSlides;
        const panel = document.getElementById('whiteboard-panel');
        if (panel)
            panel.classList.toggle('is-readonly', isReadOnly);
    }

    function getCanvasCoords(e) {
        if (!canvas)
            return { x: 0, y: 0 };
        const rect = canvas.getBoundingClientRect();
        const scaleX = CANVAS_W / (rect.width || CANVAS_W);
        const scaleY = CANVAS_H / (rect.height || CANVAS_H);
        return {
            x: Math.max(0, Math.min(CANVAS_W, (e.clientX - rect.left) * scaleX)),
            y: Math.max(0, Math.min(CANVAS_H, (e.clientY - rect.top) * scaleY)),
        };
    }

    function removeInlineTextInput() {
        if (activeTextInput && activeTextInput.parentElement) {
            activeTextInput.parentElement.removeChild(activeTextInput);
        }
        activeTextInput = null;
    }

    function openInlineTextInput(clientX, clientY, canvasX, canvasY) {
        if (!canvas || !ctx)
            return;
        removeInlineTextInput();
        const wrap = canvas.parentElement;
        if (!wrap)
            return;
        const wrapRect = wrap.getBoundingClientRect();
        const fontSize = Math.max(20, currentSize * 6);
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'sr-wb-inline-input';
        input.placeholder = 'متن را بنویسید و Enter بزنید...';
        const relLeft = Math.max(8, Math.min(wrapRect.width - 180, clientX - wrapRect.left));
        const relTop = Math.max(8, Math.min(wrapRect.height - 44, clientY - wrapRect.top));
        input.style.left = relLeft + 'px';
        input.style.top = relTop + 'px';

        let finished = false;
        const commit = function() {
            if (finished)
                return;
            finished = true;
            const value = input.value;
            removeInlineTextInput();
            if (value && value.trim()) {
                pushCommand({
                    type: 'text',
                    color: currentColor,
                    fontSize: fontSize,
                    x: canvasX,
                    y: canvasY,
                    text: value.trim(),
                });
                renderCurrentSlide(null);
            }
        };
        const cancel = function() {
            if (finished)
                return;
            finished = true;
            removeInlineTextInput();
        };

        input.addEventListener('keydown', function(ev) {
            if (ev.key === 'Enter') {
                ev.preventDefault();
                commit();
            } else if (ev.key === 'Escape') {
                ev.preventDefault();
                cancel();
            }
        });
        input.addEventListener('blur', commit);
        wrap.appendChild(input);
        activeTextInput = input;
        input.focus();
    }

    function onPointerDown(e) {
        if (!canvas || !ctx || isReadOnly)
            return;
        const pt = getCanvasCoords(e);
        if (tool === 'text') {
            e.preventDefault();
            openInlineTextInput(e.clientX, e.clientY, pt.x, pt.y);
            return;
        }
        removeInlineTextInput();
        if (drawing)
            return;
        e.preventDefault();
        drawing = true;
        activePointerId = e.pointerId;
        activeStroke = {
            type: 'stroke',
            tool: tool,
            color: currentColor,
            size: currentSize,
            points: [[Math.round(pt.x * 10) / 10, Math.round(pt.y * 10) / 10]],
        };
        try {
            canvas.setPointerCapture(e.pointerId);
        } catch (err) {
            // ignore
        }
        renderCurrentSlide(activeStroke);
    }

    function onPointerMove(e) {
        if (!drawing || !activeStroke || (activePointerId !== null && e.pointerId !== activePointerId))
            return;
        e.preventDefault();
        const pt = getCanvasCoords(e);
        const rx = Math.round(pt.x * 10) / 10;
        const ry = Math.round(pt.y * 10) / 10;
        const pts = activeStroke.points;
        const last = pts[pts.length - 1];
        if (last && Math.hypot(rx - last[0], ry - last[1]) < 1.2)
            return;
        pts.push([rx, ry]);
        renderCurrentSlide(activeStroke);
    }

    function releaseCapture(pointerId) {
        if (canvas && pointerId !== null && canvas.releasePointerCapture) {
            try {
                if (!canvas.hasPointerCapture || canvas.hasPointerCapture(pointerId))
                    canvas.releasePointerCapture(pointerId);
            } catch (err) {
                // ignore
            }
        }
    }

    function onPointerUp(e) {
        if (!drawing || !activeStroke || (activePointerId !== null && e && e.pointerId !== activePointerId))
            return;
        releaseCapture(activePointerId);
        drawing = false;
        activePointerId = null;
        const finished = activeStroke;
        activeStroke = null;
        pushCommand(finished);
        renderCurrentSlide(null);
    }

    function onPointerCancel(e) {
        if (!drawing || (activePointerId !== null && e && e.pointerId !== activePointerId))
            return;
        releaseCapture(activePointerId);
        drawing = false;
        activePointerId = null;
        activeStroke = null;
        renderCurrentSlide(null);
    }

    function loadSlide(idx, fromRemote) {
        if (idx < 0)
            return;
        while (idx >= slides.length)
            slides.push(newSlide(BG_WHITE));
        removeInlineTextInput();
        slideIndex = idx;
        renderCurrentSlide(null);
        if (!fromRemote)
            emitVector({ action: 'slide', slideIndex: slideIndex, bgImageUrl: slides[slideIndex].bgImageUrl || '' });
        syncToolbar();
    }

    function loadDeck(urls, deckId, fromRemote) {
        const valid = (Array.isArray(urls) ? urls : []).filter(isValidSlideUrl).slice(0, MAX_SLIDE_DECK);
        if (valid.length === 0)
            return;
        const meta = parseDeckMetaFromUrl(valid[0]);
        currentDeckGroupKey = meta.groupKey;
        currentDeckId = deckId || meta.deckId;
        removeInlineTextInput();
        slides = valid.map(function(u) { return newSlide(BG_WHITE, u); });
        slideIndex = 0;
        // Preload first 2 slides immediately for crisp presentation start
        getSlideImage(valid[0]);
        if (valid.length > 1)
            getSlideImage(valid[1]);
        renderCurrentSlide(null);
        if (!fromRemote) {
            if (!isReadOnly && !isVectorSharing)
                isVectorSharing = true;
            emitVector({
                action: 'deck',
                deckId: currentDeckId,
                slides: valid,
                slideIndex: 0,
                bg: BG_WHITE,
            });
        }
        syncToolbar();
    }

    function clearDeck(fromRemote) {
        currentDeckId = '';
        currentDeckGroupKey = '';
        removeInlineTextInput();
        slides = [newSlide(BG_WHITE)];
        slideIndex = 0;
        renderCurrentSlide(null);
        if (!fromRemote)
            emitVector({ action: 'deckClear' });
        syncToolbar();
    }

    function addSlide(fromRemote) {
        removeInlineTextInput();
        const bg = slides[slideIndex] ? slides[slideIndex].bg : BG_WHITE;
        slides.push(newSlide(bg));
        slideIndex = slides.length - 1;
        renderCurrentSlide(null);
        if (!fromRemote)
            emitVector({ action: 'addSlide', bg: bg, slideIndex: slideIndex });
        syncToolbar();
    }

    function clearCurrentSlide(fromRemote) {
        removeInlineTextInput();
        const slide = slides[slideIndex];
        if (!slide)
            return;
        pushCommand({ type: 'clear' }, fromRemote);
        renderCurrentSlide(null);
    }

    function toggleBackground(fromRemote) {
        removeInlineTextInput();
        const slide = slides[slideIndex];
        if (!slide)
            return;
        slide.bg = slide.bg === BG_BOARD ? BG_WHITE : BG_BOARD;
        const colorEl = /** @type {HTMLInputElement|null} */(document.getElementById('wb-color'));
        if (slide.bg === BG_BOARD && currentColor === '#1e293b') {
            currentColor = '#f8fafc';
            if (colorEl) colorEl.value = currentColor;
        } else if (slide.bg === BG_WHITE && currentColor === '#f8fafc') {
            currentColor = '#1e293b';
            if (colorEl) colorEl.value = currentColor;
        }
        // Background is separate from transparent drawing layers, so eraser paths stay clean
        renderCurrentSlide(null);
        if (!fromRemote)
            emitVector({ action: 'bg', slideIndex: slideIndex, bg: slide.bg });
        syncToolbar();
    }

    function downloadPNG() {
        if (!canvas || !canvas.toBlob)
            return;
        canvas.toBlob(function(blob) {
            if (!blob)
                return;
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'whiteboard-slide-' + (slideIndex + 1) + '.png';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
        }, 'image/png');
    }

    function startKeepalive() {
        stopKeepalive();
        keepaliveTimer = window.setInterval(function() {
            if (!isSharing || !ctx || !captureStream)
                return;
            const tracks = captureStream.getVideoTracks();
            if (tracks.length > 0 && typeof tracks[0]['requestFrame'] === 'function') {
                tracks[0]['requestFrame']();
                return;
            }
            keepaliveTick = (keepaliveTick + 1) % 2;
            const slide = slides[slideIndex];
            ctx.save();
            ctx.fillStyle = slide ? slide.bg : BG_WHITE;
            ctx.globalAlpha = keepaliveTick === 0 ? 1 : 0.999;
            ctx.fillRect(0, 0, 1, 1);
            ctx.restore();
        }, 1000);
    }

    function stopKeepalive() {
        if (keepaliveTimer !== null) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
        }
    }

    async function startShare() {
        if (!canvas || isSharing)
            return;
        if (typeof canvas.captureStream !== 'function') {
            throw new Error('مرورگر شما از اشتراک تخته سفید پشتیبانی نمی‌کند.');
        }
        const localStream = canvas.captureStream(15);
        captureStream = localStream;
        isSharing = true;
        startKeepalive();
        syncToolbar();
        if (callbacks.onStartShare) {
            try {
                await callbacks.onStartShare(localStream);
                if (!isSharing || captureStream !== localStream) {
                    localStream.getTracks().forEach(function(t) {
                        try { t.stop(); } catch (e) { /* ignore */ }
                    });
                    if (callbacks.onStopShare)
                        callbacks.onStopShare();
                }
            } catch (err) {
                stopShare(true);
                throw err;
            }
        }
    }

    function stopShare(silent) {
        if (!isSharing && !captureStream)
            return;
        isSharing = false;
        stopKeepalive();
        if (captureStream) {
            captureStream.getTracks().forEach(function(t) {
                try { t.stop(); } catch (e) { /* ignore */ }
            });
            captureStream = null;
        }
        syncToolbar();
        if (!silent && callbacks.onStopShare)
            callbacks.onStopShare();
    }

    function buildSnapshotPayload() {
        const slide = slides[slideIndex];
        /** @type {any} */
        const payload = {
            action: 'open',
            slideIndex: slideIndex,
            bg: slide ? slide.bg : BG_WHITE,
            bgImageUrl: slide && slide.bgImageUrl ? slide.bgImageUrl : '',
            slidesCount: slides.length,
        };
        const urls = slides.slice(0, MAX_SLIDE_DECK).map(function(s) { return s.bgImageUrl || ''; });
        if (urls.some(Boolean))
            payload.slideUrls = urls;
        if (slide && slide.commands.length > 0) {
            try {
                const slice = slide.commands.slice(-MAX_UNDO);
                if (JSON.stringify(slice).length < 56000) {
                    payload.commands = slice;
                    if (slide.commands.length > MAX_UNDO)
                        payload.commandsTruncated = true;
                } else {
                    payload.commandsTruncated = true;
                }
            } catch (e) { /* skip snapshot if unserializable */ }
        }
        return payload;
    }

    function startVectorShare() {
        if (isReadOnly || isVectorSharing)
            return;
        isVectorSharing = true;
        emitVector(buildSnapshotPayload());
        syncToolbar();
    }

    function stopVectorShare(silent) {
        if (!isVectorSharing)
            return;
        if (!silent)
            emitVector({ action: 'close' });
        isVectorSharing = false;
        syncToolbar();
    }

    function applyRemoteEvent(evt) {
        if (!evt || typeof evt !== 'object')
            return;
        // Do not lock out a local presenter who is actively sharing their own whiteboard
        if (isVectorSharing && !isReadOnly)
            return;
        if (evt.action === 'close') {
            if (isReadOnly)
                close();
            return;
        }
        isReadOnly = true;
        open();
        if (evt.action === 'deck' && Array.isArray(evt.slides)) {
            loadDeck(evt.slides, evt.deckId, true);
            return;
        }
        if (evt.action === 'deckClear') {
            clearDeck(true);
            return;
        }
        if (evt.action !== 'addSlide' && typeof evt.slideIndex === 'number' && evt.slideIndex >= 0 && evt.slideIndex < 100) {
            while (evt.slideIndex >= slides.length)
                slides.push(newSlide(BG_WHITE));
            slideIndex = evt.slideIndex;
        }
        const slide = slides[slideIndex];
        if (!slide)
            return;
        if (evt.action === 'open') {
            if (Array.isArray(evt.slideUrls) && evt.slideUrls.length > 0 && evt.slideUrls.length <= MAX_SLIDE_DECK) {
                const nextUrls = evt.slideUrls.map(function(u) { return isValidSlideUrl(u) ? u : ''; });
                const curUrls = slides.map(function(s) { return s.bgImageUrl || ''; });
                if (!sameSlideUrls(curUrls, nextUrls)) {
                    slides = nextUrls.map(function(u) {
                        return newSlide(BG_WHITE, u || null);
                    });
                }
                const firstValid = nextUrls.find(Boolean);
                if (firstValid) {
                    const meta = parseDeckMetaFromUrl(firstValid);
                    currentDeckGroupKey = meta.groupKey;
                    currentDeckId = evt.deckId || meta.deckId;
                }
                const idx = (typeof evt.slideIndex === 'number' && evt.slideIndex >= 0 && evt.slideIndex < slides.length) ? evt.slideIndex : 0;
                slideIndex = idx;
            }
            const cur = slides[slideIndex];
            if (!cur)
                return;
            if (evt.bg === BG_WHITE || evt.bg === BG_BOARD)
                cur.bg = evt.bg;
            if (isValidSlideUrl(evt.bgImageUrl))
                cur.bgImageUrl = evt.bgImageUrl;
            else if (evt.bgImageUrl === '')
                cur.bgImageUrl = null;
            if (Array.isArray(evt.commands) && evt.commands.length <= MAX_UNDO) {
                cur.commands = evt.commands.slice();
                cur.redo = [];
                cur.committedCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);
                rebuildBaseLayer(cur);
            }
            if (cur.bgImageUrl)
                getSlideImage(cur.bgImageUrl);
            renderCurrentSlide(null);
            syncToolbar();
        } else if (evt.action === 'cmd' && evt.cmd) {
            if (evt.bg === BG_WHITE || evt.bg === BG_BOARD)
                slide.bg = evt.bg;
            pushCommand(evt.cmd, true);
            renderCurrentSlide(null);
        } else if (evt.action === 'undo') {
            if (slide.commands.length > 0) {
                slide.redo.push(slide.commands.pop());
                rebuildBaseLayer(slide);
                renderCurrentSlide(null);
                syncToolbar();
            }
        } else if (evt.action === 'redo') {
            if (slide.redo.length > 0) {
                const cmd = slide.redo.pop();
                slide.commands.push(cmd);
                drawCommand(slide.baseCtx, cmd);
                renderCurrentSlide(null);
                syncToolbar();
            }
        } else if (evt.action === 'bg') {
            if (evt.bg === BG_WHITE || evt.bg === BG_BOARD)
                slide.bg = evt.bg;
            renderCurrentSlide(null);
            syncToolbar();
        } else if (evt.action === 'addSlide') {
            const bgVal = evt.bg === BG_BOARD ? BG_BOARD : BG_WHITE;
            if (typeof evt.slideIndex === 'number' && evt.slideIndex >= 0 && evt.slideIndex < 100) {
                while (slides.length <= evt.slideIndex)
                    slides.push(newSlide(bgVal));
                slideIndex = evt.slideIndex;
            } else {
                slides.push(newSlide(bgVal));
                slideIndex = slides.length - 1;
            }
            renderCurrentSlide(null);
            syncToolbar();
        } else if (evt.action === 'slide') {
            if (evt.bg === BG_WHITE || evt.bg === BG_BOARD)
                slide.bg = evt.bg;
            if (isValidSlideUrl(evt.bgImageUrl))
                slide.bgImageUrl = evt.bgImageUrl;
            if (Array.isArray(evt.commands) && evt.commands.length <= MAX_UNDO) {
                slide.commands = evt.commands.slice();
                slide.redo = [];
                slide.committedCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);
                rebuildBaseLayer(slide);
            }
            renderCurrentSlide(null);
            syncToolbar();
        }
    }

    function open(asPresenter) {
        if (asPresenter)
            isReadOnly = false;
        const panel = document.getElementById('whiteboard-panel');
        if (panel)
            panel.classList.remove('invisible');
        const btn = document.getElementById('whiteboardbutton');
        if (btn)
            btn.classList.add('is-active');
        syncToolbar();
    }

    function close() {
        removeInlineTextInput();
        const panel = document.getElementById('whiteboard-panel');
        if (panel)
            panel.classList.add('invisible');
        const btn = document.getElementById('whiteboardbutton');
        if (btn)
            btn.classList.remove('is-active');
        if (callbacks.onClose)
            callbacks.onClose();
    }

    function isOpen() {
        const panel = document.getElementById('whiteboard-panel');
        return !!panel && !panel.classList.contains('invisible');
    }

    function setTool(nextTool) {
        removeInlineTextInput();
        tool = nextTool;
        document.querySelectorAll('[data-wb-tool]').forEach(function(el) {
            el.classList.toggle('is-active', el.getAttribute('data-wb-tool') === nextTool);
        });
    }

    function init(opts) {
        callbacks = opts || {};
        canvas = /** @type {HTMLCanvasElement|null} */(document.getElementById('whiteboard-canvas'));
        if (!canvas)
            return;
        ctx = canvas.getContext('2d');
        if (!ctx)
            return;

        if (slides.length === 0) {
            slides.push(newSlide(BG_WHITE));
            slideIndex = 0;
            renderCurrentSlide(null);
        }

        canvas.addEventListener('pointerdown', onPointerDown);
        canvas.addEventListener('pointermove', onPointerMove);
        canvas.addEventListener('pointerup', onPointerUp);
        canvas.addEventListener('pointercancel', onPointerCancel);

        document.querySelectorAll('[data-wb-tool]').forEach(function(btn) {
            btn.addEventListener('click', function() {
                const t = btn.getAttribute('data-wb-tool');
                if (t) setTool(t);
            });
        });

        const colorInput = /** @type {HTMLInputElement|null} */(document.getElementById('wb-color'));
        if (colorInput) {
            currentColor = colorInput.value || currentColor;
            colorInput.addEventListener('input', function() {
                currentColor = colorInput.value;
            });
        }
        const sizeSelect = /** @type {HTMLSelectElement|null} */(document.getElementById('wb-size'));
        if (sizeSelect) {
            currentSize = parseInt(sizeSelect.value, 10) || 4;
            sizeSelect.addEventListener('change', function() {
                currentSize = parseInt(sizeSelect.value, 10) || 4;
            });
        }

        const bind = function(id, fn) {
            const el = document.getElementById(id);
            if (el) el.addEventListener('click', fn);
        };
        bind('wb-undo', function() {
            if (isReadOnly) return;
            const s = slides[slideIndex];
            if (!s || s.commands.length === 0) return;
            s.redo.push(s.commands.pop());
            rebuildBaseLayer(s);
            renderCurrentSlide(null);
            emitVector({ action: 'undo', slideIndex: slideIndex });
            syncToolbar();
        });
        bind('wb-redo', function() {
            if (isReadOnly) return;
            const s = slides[slideIndex];
            if (!s || s.redo.length === 0) return;
            const cmd = s.redo.pop();
            s.commands.push(cmd);
            drawCommand(s.baseCtx, cmd);
            renderCurrentSlide(null);
            emitVector({ action: 'redo', slideIndex: slideIndex });
            syncToolbar();
        });
        bind('wb-clear', function() { if (!isReadOnly) clearCurrentSlide(false); });
        bind('wb-bg-toggle', function() { if (!isReadOnly) toggleBackground(false); });
        bind('wb-prev-slide', function() { if (!isReadOnly) loadSlide(slideIndex - 1, false); });
        bind('wb-next-slide', function() { if (!isReadOnly) loadSlide(slideIndex + 1, false); });
        bind('wb-add-slide', function() { if (!isReadOnly) addSlide(false); });
        bind('wb-download', downloadPNG);
        const uploadBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-upload-slides-btn'));
        const uploadInput = /** @type {HTMLInputElement|null} */(document.getElementById('wb-slides-input'));
        if (uploadBtn && uploadInput) {
            uploadBtn.addEventListener('click', function() {
                if (isReadOnly || isUploadingSlides) return;
                uploadInput.click();
            });
        }
        bind('wb-delete-deck-btn', async function() {
            if (isReadOnly || isDeletingDeck || isUploadingSlides || !currentDeckId || !currentDeckGroupKey) return;
            if (!confirm('آیا از حذف فایل اسلایدهای فعلی از سرور مطمئن هستید؟')) return;
            const gk = currentDeckGroupKey;
            const did = currentDeckId;
            const delBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-delete-deck-btn'));
            const uploadBtn2 = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-upload-slides-btn'));
            const menuBtn2 = /** @type {HTMLButtonElement|null} */(document.getElementById('slides-upload-btn'));
            isDeletingDeck = true;
            if (delBtn) delBtn.disabled = true;
            if (uploadBtn2) uploadBtn2.disabled = true;
            if (menuBtn2) menuBtn2.disabled = true;
            try {
                if (callbacks.onDeleteDeck)
                    await callbacks.onDeleteDeck(gk, did);
                clearDeck(false);
            } catch (err) {
                reportError(err);
            } finally {
                isDeletingDeck = false;
                if (delBtn) delBtn.disabled = false;
                if (uploadBtn2) uploadBtn2.disabled = false;
                if (menuBtn2) menuBtn2.disabled = false;
            }
        });
        bind('wb-share-btn', function() {
            if (isReadOnly) return;
            if (isVectorSharing)
                stopVectorShare(false);
            else
                startVectorShare();
        });
        bind('wb-video-sync-btn', function() {
            if (isReadOnly) return;
            if (isSharing)
                stopShare(false);
            else
                startShare().catch(reportError);
        });
        bind('wb-close-btn', function() {
            if (!isReadOnly && isVectorSharing)
                stopVectorShare(false);
            if (isSharing)
                stopShare(false);
            close();
        });

        syncToolbar();
    }

    async function uploadSlideFile(file) {
        if (!file || isReadOnly || isUploadingSlides || isDeletingDeck)
            return;
        const lower = (file.name || '').toLowerCase();
        if (!lower.endsWith('.pdf') && !lower.endsWith('.pptx') && !lower.endsWith('.ppt')) {
            reportError('فقط فایل‌های PDF، PPTX و PPT پشتیبانی می‌شوند.');
            return;
        }
        if (file.size > MAX_SLIDE_UPLOAD_BYTES) {
            reportError('حجم فایل نباید بیشتر از ۲۵ مگابایت باشد.');
            return;
        }
        if (!callbacks.onUploadSlides) {
            reportError('قابلیت بارگذاری اسلاید فعال نیست.');
            return;
        }
        const uploadBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-upload-slides-btn'));
        const menuBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('slides-upload-btn'));
        const delBtn = /** @type {HTMLButtonElement|null} */(document.getElementById('wb-delete-deck-btn'));
        const labelEl = uploadBtn ? uploadBtn.querySelector('span') : null;
        const prevText = labelEl ? labelEl.textContent : '';
        const setStatus = function(msg) {
            if (labelEl && msg) labelEl.textContent = msg;
        };
        isUploadingSlides = true;
        if (uploadBtn) uploadBtn.disabled = true;
        if (menuBtn) menuBtn.disabled = true;
        if (delBtn) delBtn.disabled = true;
        setStatus('در حال آماده‌سازی...');
        try {
            const res = await callbacks.onUploadSlides(file, setStatus);
            if (res && Array.isArray(res.slides) && res.slides.length > 0) {
                open(true);
                loadDeck(res.slides, res.deckId || '', false);
            }
        } catch (err) {
            reportError(err);
        } finally {
            isUploadingSlides = false;
            if (uploadBtn) uploadBtn.disabled = false;
            if (menuBtn) menuBtn.disabled = false;
            if (delBtn) delBtn.disabled = false;
            if (labelEl) labelEl.textContent = prevText || 'PDF / اسلاید';
        }
    }

    window['SkyroomWhiteboard'] = {
        init: init,
        open: open,
        close: close,
        isOpen: isOpen,
        isSharing: function() { return isSharing; },
        isVectorSharing: function() { return isVectorSharing; },
        isUploadingSlides: function() { return isUploadingSlides; },
        startVectorShare: startVectorShare,
        stopVectorShare: stopVectorShare,
        applyRemoteEvent: applyRemoteEvent,
        getSnapshotPayload: buildSnapshotPayload,
        loadDeck: loadDeck,
        clearDeck: clearDeck,
        uploadSlideFile: uploadSlideFile,
        openUploadDialog: function() {
            const inp = /** @type {HTMLInputElement|null} */(document.getElementById('wb-slides-input'));
            if (inp && !isReadOnly && !isUploadingSlides) inp.click();
        },
        setReadOnly: function(v) { isReadOnly = !!v; syncToolbar(); },
        startShare: startShare,
        stopShare: stopShare,
    };
})();
