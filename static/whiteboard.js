// Lightweight client-side HTML5 Canvas Whiteboard for Skyroom-Clone.
// Publishes via canvas.captureStream(15) as a native Galene video track (zero backend load).
// CSP-safe: PNG export uses canvas.toBlob() + blob: URL, zero inline styles.

'use strict';

(function() {
    const CANVAS_W = 1280;
    const CANVAS_H = 720;
    const BG_WHITE = '#ffffff';
    const BG_BOARD = '#18362a';

    /** @type {HTMLCanvasElement|null} */
    let canvas = null;
    /** @type {CanvasRenderingContext2D|null} */
    let ctx = null;
    /** @type {MediaStream|null} */
    let captureStream = null;
    /** @type {number|null} */
    let keepaliveTimer = null;

    let tool = 'pen';
    let drawing = false;
    let lastX = 0;
    let lastY = 0;
    let currentColor = '#1e293b';
    let currentSize = 4;
    let isSharing = false;
    let keepaliveTick = 0;

    /** @type {Array<{ bg: string, history: any }>} */
    let slides = [];
    let slideIndex = 0;

    /** @type {{ onStartShare?: (stream: MediaStream) => Promise<void>, onStopShare?: () => void, onClose?: () => void }} */
    let callbacks = {};

    function core() {
        return /** @type {any} */(window['SkyroomCore']);
    }

    function i18n() {
        return /** @type {any} */(window['SkyroomI18n']);
    }

    function newSlide(bg) {
        const c = core();
        const history = c ? c.createWhiteboardHistory(25) : null;
        return {
            bg: bg || BG_WHITE,
            history: history,
        };
    }

    function fillBackground(bg) {
        if (!ctx)
            return;
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
        ctx.restore();
    }

    function captureSnapshot() {
        if (!ctx)
            return null;
        return ctx.getImageData(0, 0, CANVAS_W, CANVAS_H);
    }

    function restoreSnapshot(imgData) {
        if (!ctx)
            return;
        if (imgData) {
            ctx.putImageData(imgData, 0, 0);
        } else {
            const slide = slides[slideIndex];
            fillBackground(slide ? slide.bg : BG_WHITE);
        }
    }

    function pushSnapshot() {
        const slide = slides[slideIndex];
        if (!slide || !slide.history)
            return;
        const snap = captureSnapshot();
        if (snap)
            slide.history.push(snap);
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
            undoBtn.disabled = !(slide && slide.history && slide.history.canUndo());
        if (redoBtn)
            redoBtn.disabled = !(slide && slide.history && slide.history.canRedo());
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
            shareBtn.textContent = isSharing ? 'توقف اشتراک تخته' : 'شروع اشتراک تخته';
            shareBtn.classList.toggle('btn-danger', isSharing);
            shareBtn.classList.toggle('btn-primary', !isSharing);
        }
    }

    function getCanvasCoords(e) {
        if (!canvas)
            return { x: 0, y: 0 };
        const rect = canvas.getBoundingClientRect();
        const scaleX = CANVAS_W / (rect.width || CANVAS_W);
        const scaleY = CANVAS_H / (rect.height || CANVAS_H);
        return {
            x: (e.clientX - rect.left) * scaleX,
            y: (e.clientY - rect.top) * scaleY,
        };
    }

    function strokeSegment(x1, y1, x2, y2) {
        if (!ctx)
            return;
        const slide = slides[slideIndex];
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        if (tool === 'eraser') {
            ctx.strokeStyle = slide ? slide.bg : BG_WHITE;
            ctx.lineWidth = Math.max(12, currentSize * 4);
            ctx.globalAlpha = 1;
        } else if (tool === 'highlighter') {
            ctx.strokeStyle = currentColor;
            ctx.lineWidth = Math.max(16, currentSize * 4);
            ctx.globalAlpha = 0.28;
        } else {
            ctx.strokeStyle = currentColor;
            ctx.lineWidth = currentSize;
            ctx.globalAlpha = 1;
        }
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.restore();
    }

    function drawTextAt(x, y) {
        if (!ctx)
            return;
        const text = window.prompt('متن مورد نظر را برای درج روی تخته وارد کنید:');
        if (!text || !text.trim())
            return;
        ctx.save();
        ctx.fillStyle = currentColor;
        const fontSize = Math.max(20, currentSize * 6);
        ctx.font = '600 ' + fontSize + 'px Vazirmatn, Tahoma, sans-serif';
        ctx.textBaseline = 'top';
        ctx.direction = 'rtl';
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
            ctx.fillText(lines[i], x, y + i * fontSize * 1.35);
        }
        ctx.restore();
        pushSnapshot();
    }

    function onPointerDown(e) {
        if (!canvas || !ctx)
            return;
        const pt = getCanvasCoords(e);
        if (tool === 'text') {
            e.preventDefault();
            drawTextAt(pt.x, pt.y);
            return;
        }
        e.preventDefault();
        drawing = true;
        lastX = pt.x;
        lastY = pt.y;
        try {
            canvas.setPointerCapture(e.pointerId);
        } catch (err) {
            // ignore
        }
        strokeSegment(pt.x, pt.y, pt.x + 0.1, pt.y + 0.1);
    }

    function onPointerMove(e) {
        if (!drawing)
            return;
        e.preventDefault();
        const pt = getCanvasCoords(e);
        strokeSegment(lastX, lastY, pt.x, pt.y);
        lastX = pt.x;
        lastY = pt.y;
    }

    function onPointerUp() {
        if (!drawing)
            return;
        drawing = false;
        pushSnapshot();
    }

    function loadSlide(idx) {
        if (idx < 0 || idx >= slides.length)
            return;
        slideIndex = idx;
        const slide = slides[slideIndex];
        const snap = slide.history ? slide.history.current() : null;
        restoreSnapshot(snap);
        syncToolbar();
    }

    function addSlide() {
        const bg = slides[slideIndex] ? slides[slideIndex].bg : BG_WHITE;
        const s = newSlide(bg);
        slides.push(s);
        slideIndex = slides.length - 1;
        fillBackground(bg);
        pushSnapshot();
    }

    function clearCurrentSlide() {
        const slide = slides[slideIndex];
        if (!slide)
            return;
        fillBackground(slide.bg);
        pushSnapshot();
    }

    function toggleBackground() {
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
        fillBackground(slide.bg);
        pushSnapshot();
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
            a.click();
            setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
        }, 'image/png');
    }

    function startKeepalive() {
        stopKeepalive();
        // Gently nudge static canvas so late joiners see current slide immediately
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
        captureStream = canvas.captureStream(15);
        isSharing = true;
        startKeepalive();
        syncToolbar();
        if (callbacks.onStartShare) {
            try {
                await callbacks.onStartShare(captureStream);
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

    function open() {
        const panel = document.getElementById('whiteboard-panel');
        if (panel)
            panel.classList.remove('invisible');
        const btn = document.getElementById('whiteboardbutton');
        if (btn)
            btn.classList.add('is-active');
        syncToolbar();
    }

    function close() {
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
            fillBackground(BG_WHITE);
            pushSnapshot();
        }

        canvas.addEventListener('pointerdown', onPointerDown);
        canvas.addEventListener('pointermove', onPointerMove);
        canvas.addEventListener('pointerup', onPointerUp);
        canvas.addEventListener('pointercancel', onPointerUp);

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
            const s = slides[slideIndex];
            if (!s || !s.history) return;
            const snap = s.history.undo();
            if (snap) restoreSnapshot(snap);
            syncToolbar();
        });
        bind('wb-redo', function() {
            const s = slides[slideIndex];
            if (!s || !s.history) return;
            const snap = s.history.redo();
            if (snap) restoreSnapshot(snap);
            syncToolbar();
        });
        bind('wb-clear', clearCurrentSlide);
        bind('wb-bg-toggle', toggleBackground);
        bind('wb-prev-slide', function() { loadSlide(slideIndex - 1); });
        bind('wb-next-slide', function() { loadSlide(slideIndex + 1); });
        bind('wb-add-slide', addSlide);
        bind('wb-download', downloadPNG);
        bind('wb-share-btn', function() {
            if (isSharing)
                stopShare(false);
            else
                startShare().catch(function(e) { console.error(e); });
        });
        bind('wb-close-btn', function() {
            if (isSharing)
                stopShare(false);
            close();
        });

        syncToolbar();
    }

    window['SkyroomWhiteboard'] = {
        init: init,
        open: open,
        close: close,
        isOpen: isOpen,
        isSharing: function() { return isSharing; },
        startShare: startShare,
        stopShare: stopShare,
    };
})();
