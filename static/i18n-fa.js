// Persian (fa-IR) localization helpers, digit formatting, and server error map.
// Self-contained, zero external dependencies, compatible with strict CSP.

'use strict';

(function() {
    const PERSIAN_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];

    /**
     * Convert ASCII digits in a string/number to Persian digits.
     * @param {string|number} value
     * @returns {string}
     */
    function toPersianDigits(value) {
        if (value === null || value === undefined)
            return '';
        return String(value).replace(/[0-9]/g, function(d) {
            return PERSIAN_DIGITS[d.charCodeAt(0) - 48];
        });
    }

    /**
     * Format online attendee count in Persian.
     * @param {number} count
     * @returns {string}
     */
    function formatCount(count) {
        return toPersianDigits(count) + ' نفر';
    }

    /**
     * Format a Date timestamp into Persian HH:MM (or localized date if far).
     * @param {Date} time
     * @returns {string}
     */
    function formatTimeFa(time) {
        if (!time || !(time instanceof Date) || isNaN(time.getTime()))
            return '';
        const delta = Date.now() - time.getTime();
        const hh = String(time.getHours()).padStart(2, '0');
        const mm = String(time.getMinutes()).padStart(2, '0');
        if (delta > -30000 && delta < 86400000)
            return toPersianDigits(hh + ':' + mm);
        try {
            return new Intl.DateTimeFormat('fa-IR', {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
            }).format(time);
        } catch (e) {
            return toPersianDigits(hh + ':' + mm);
        }
    }

    /**
     * Format byte size into readable Persian unit string.
     * @param {number} bytes
     * @returns {string}
     */
    function formatBytesFa(bytes) {
        if (!bytes || bytes <= 0)
            return '۰ بایت';
        const units = ['بایت', 'کیلوبایت', 'مگابایت', 'گیگابایت'];
        let i = 0;
        let v = bytes;
        while (v >= 1024 && i < units.length - 1) {
            v = v / 1024;
            i++;
        }
        const formatted = i === 0 ? String(Math.round(v)) : v.toFixed(1);
        return toPersianDigits(formatted) + ' ' + units[i];
    }

    /**
     * Locale-aware Persian string comparator.
     * @type {Intl.Collator}
     */
    const faCollator = (typeof Intl !== 'undefined' && Intl.Collator)
        ? new Intl.Collator('fa', { sensitivity: 'base', numeric: true })
        : null;

    /**
     * Compare two usernames in Persian alphabetical order.
     * @param {string} a
     * @param {string} b
     * @returns {number}
     */
    function compareNames(a, b) {
        const sa = a || '';
        const sb = b || '';
        if (faCollator)
            return faCollator.compare(sa, sb);
        const la = sa.toLowerCase();
        const lb = sb.toLowerCase();
        if (la < lb) return -1;
        if (la > lb) return 1;
        return 0;
    }

    /** @type {Record<string, string>} */
    const SERVER_ERRORS = {
        'not authorised': 'نام کاربری یا رمز عبور نادرست است یا دسترسی ندارید.',
        'not authorized': 'نام کاربری یا رمز عبور نادرست است یا دسترسی ندارید.',
        'bad password': 'رمز عبور نادرست است.',
        'user not found': 'نام کاربری یافت نشد.',
        'group does not exist': 'اتاق مورد نظر یافت نشد.',
        'this group is locked': 'این اتاق در حال حاضر قفل است.',
        'this group is not open yet': 'زمان شروع این جلسه هنوز نرسیده است.',
        'this group is closed': 'این جلسه به پایان رسیده است.',
        'there are no operators in this group': 'در حال حاضر اپراتوری در اتاق حضور ندارد.',
        'too many users': 'ظرفیت اتاق تکمیل است.',
        'username required': 'لطفاً نام و نام خانوادگی خود را وارد کنید.',
        'this username is taken': 'این نام کاربری قبلاً رزرو شده است.',
        'invalid username': 'نام واردشده مجاز نیست (از / یا \\ یا نقطه در ابتدای نام استفاده نکنید).',
        'already recording': 'ضبط جلسه هم‌اکنون فعال است.',
        'write to disk: no usable tracks found': 'برای ضبط روی سرور، ابتدا میکروفون، وبکم، اشتراک صفحه یا «ضبط تصویری تخته» را فعال کنید.',
        'permission denied': 'دسترسی ارائه شما غیرفعال شد.',
        'kicked out': 'شما از اتاق اخراج شدید.',
        'you have been kicked out': 'شما از اتاق اخراج شدید.',
        'no such user': 'کاربر مورد نظر در اتاق یافت نشد.',
        'no suck user': 'کاربر مورد نظر در اتاق یافت نشد.',
        'client not found': 'کاربر مورد نظر در اتاق یافت نشد.',
        'user unknown': 'کاربر مورد نظر در اتاق یافت نشد.',
        'this user doesn\'t chat': 'ارسال پیام برای این کاربر ممکن نیست.',
        'chat is locked': 'ارسال پیام در گفتگو توسط اپراتور قفل شده است.',
        'this is not a real user': 'این عملیات روی کاربر سیستمی مجاز نیست.',
        'join a group first': 'ابتدا وارد اتاق شوید.',
        'you are not joined': 'شما در این اتاق حضور ندارید.',
        'server is shutting down': 'سرور در حال راه‌اندازی مجدد است.',
        'internal server error': 'خطای داخلی سرور رخ داد.',
        'unknown group action': 'درخواست نامعتبر برای اتاق.',
        'unknown user action': 'درخواست نامعتبر برای کاربر.',
        'unknown permission': 'سطح دسترسی ناشناخته.',
        'illegal group name': 'نام اتاق معتبر نیست.',
        'connection is not open': 'ارتباط با سرور برقرار نیست.',
        'timeout': 'پاسخی از سرور دریافت نشد (Timeout).',
    };

    /**
     * Translate Galène server errors and WebRTC DOMExceptions into natural Persian.
     * @param {unknown} raw
     * @returns {string}
     */
    function translateError(raw) {
        if (!raw)
            return 'خطای نامشخص رخ داد.';
        if (typeof raw === 'object' && raw !== null) {
            /** @type {any} */
            const err = raw;
            if (err.name === 'NotAllowedError')
                return 'اجازه دسترسی به میکروفون/دوربین یا اشتراک صفحه داده نشد.';
            if (err.name === 'NotFoundError')
                return 'دوربین یا میکروفون روی دستگاه شما یافت نشد.';
            if (err.name === 'NotReadableError')
                return 'دوربین یا میکروفون توسط برنامه دیگری در حال استفاده است.';
            if (err.name === 'OverconstrainedError')
                return 'تنظیمات کیفیت انتخاب‌شده با دستگاه شما سازگار نیست.';
            if (err.name === 'AbortError')
                return 'عملیات لغو شد.';
            if (typeof err.message === 'string' && err.message)
                return translateError(err.message);
        }

        let s = String(raw).trim();
        // Strip leading "The server said: " prefix if present
        s = s.replace(/^The server said:\s*/i, '');
        const lower = s.toLowerCase();

        if (SERVER_ERRORS[lower])
            return SERVER_ERRORS[lower];

        // Pattern: kicked out (<reason>) by <user>
        let m = /^kicked out(?:\s*\(([^)]*)\))?(?:\s*by\s*(.+))?$/i.exec(s);
        if (m) {
            const reason = m[1] ? ' (' + m[1] + ')' : '';
            const by = m[2] ? ' توسط ' + m[2] : '';
            return 'شما' + by + ' از اتاق اخراج شدید' + reason + '.';
        }

        // Pattern: Your IP address has been communicated to user <op>.
        m = /^Your IP address has been communicated to user\s+(.+?)\.?$/i.exec(s);
        if (m) {
            return 'آدرس IP شما برای اپراتور ' + m[1] + ' نمایش داده شد.';
        }

        // Pattern: Socket error / couldn't connect
        if (/socket error/i.test(s) || /couldn't connect/i.test(s))
            return 'خطا در برقراری ارتباط با سرور.';
        if (/no usable tracks found/i.test(s))
            return 'برای ضبط روی سرور، ابتدا میکروفون، وبکم، اشتراک صفحه یا «ضبط تصویری تخته» را فعال کنید.';
        if (/404|not found/i.test(s))
            return 'مورد درخواستی یافت نشد.';
        if (/401|unauthori[sz]ed/i.test(s))
            return 'نام کاربری یا رمز عبور نادرست است.';
        if (/403|forbidden/i.test(s))
            return 'شما اجازه دسترسی به این بخش را ندارید.';

        return s;
    }

    /**
     * Determine Skyroom role metadata from a Galène permissions array.
     * @param {Array<string>} perms
     * @returns {{ key: 'admin'|'op'|'present'|'guest', label: string, colorClass: string, rank: number }}
     */
    function getRoleMeta(perms) {
        const list = Array.isArray(perms) ? perms : [];
        if (list.indexOf('admin') >= 0) {
            return { key: 'admin', label: 'مدیر سیستم', colorClass: 'role-admin', rank: 0 };
        }
        if (list.indexOf('op') >= 0) {
            return { key: 'op', label: 'اپراتور', colorClass: 'role-op', rank: 1 };
        }
        if (list.indexOf('present') >= 0) {
            return { key: 'present', label: 'ارائه‌دهنده', colorClass: 'role-present', rank: 2 };
        }
        return { key: 'guest', label: 'کاربر عادی', colorClass: 'role-guest', rank: 3 };
    }

    /**
     * Return true if permissions denote an internal system client (e.g., RECORDING).
     * @param {Array<string>} perms
     * @returns {boolean}
     */
    function isSystemClient(perms) {
        return Array.isArray(perms) && perms.indexOf('system') >= 0;
    }

    /**
     * Validate guest display name against Galène's validUsername rules.
     * @param {string} raw
     * @returns {{ ok: boolean, value: string, error: string }}
     */
    function validateGuestName(raw) {
        const value = (raw || '').trim();
        if (!value)
            return { ok: false, value: '', error: 'لطفاً نام و نام خانوادگی خود را وارد کنید.' };
        if (value.length > 64)
            return { ok: false, value: value, error: 'نام واردشده نباید بیشتر از ۶۴ کاراکتر باشد.' };
        if (value.indexOf('/') >= 0 || value.indexOf('\\') >= 0)
            return { ok: false, value: value, error: 'استفاده از کاراکترهای / و \\ در نام مجاز نیست.' };
        if (value.charAt(0) === '.')
            return { ok: false, value: value, error: 'نام نمی‌تواند با نقطه (.) شروع شود.' };
        return { ok: true, value: value, error: '' };
    }

    /** @type {Record<string, string>} */
    const STRINGS = {
        appName: 'فَست‌روم',
        waitingStage: 'در انتظار شروع ارائه...',
        waitingStageSub: 'هنگامی که ارائه‌دهنده تصویر دسکتاپ، تخته سفید یا مدیا را به اشتراک بگذارد، اینجا نمایش داده می‌شود.',
        onlineLabel: 'آنلاین',
        recordingActive: 'در حال ضبط',
        roomLocked: 'اتاق قفل است',
        chatLocked: 'چت قفل است',
        chatReadOnly: 'امکان ارسال پیام فعال نیست',
        chatPlaceholder: 'پیام خود را بنویسید...',
        privateTo: 'پیام خصوصی به:',
        privateBadge: 'خصوصی',
        newMessages: 'پیام‌های جدید',
        reconnecting: 'ارتباط با سرور قطع شد — در حال اتصال مجدد...',
        promotedToast: 'اپراتور دسترسی میکروفون، وبکم و اشتراک صفحه را برای شما فعال کرد',
        demotedToast: 'دسترسی ارائه شما غیرفعال شد',
        opGrantedToast: 'نقش اپراتور به شما اعطا شد',
        opRevokedToast: 'نقش اپراتور از شما گرفته شد',
        chatMutedToast: 'امکان ارسال پیام برای شما غیرفعال شد',
        chatUnmutedToast: 'امکان ارسال پیام برای شما فعال شد',
        roomLockedToast: 'اتاق توسط اپراتور قفل شد',
        roomUnlockedToast: 'قفل اتاق باز شد',
        chatLockedToast: 'ارسال پیام در گفتگو توسط اپراتور محدود شد',
        chatUnlockedToast: 'ارسال پیام در گفتگو آزاد شد',
        mutedByOpToast: 'میکروفون شما توسط اپراتور قطع شد',
        mutedForMediaToast: 'برای پخش مدیا، میکروفون شما به‌صورت خودکار قطع شد',
        handRaisedToast: 'دست شما بالا رفت؛ منتظر تأیید اپراتور بمانید',
        handLoweredToast: 'دست شما پایین آورده شد',
        noUsersMatch: 'کاربری با این عبارت یافت نشد.',
        noPublicGroups: 'در حال حاضر اتاق عمومی فعالی وجود ندارد.',
        guestReservedError: 'این نام کاربری رزرو شده است یا امکان ورود میهمان برای این اتاق فعال نیست.',
        anonymous: 'ناشناس',
        selfBadge: 'شما',
        inviteCopied: 'لینک دعوت در حافظه کپی شد',
        inviteCopyFailed: 'کپی کردن لینک دعوت ممکن نشد',
        confirmClearChat: 'آیا از پاک کردن کامل تاریخچه گفتگو مطمئن هستید؟',
        confirmKickPrefix: 'آیا مطمئن هستید که می‌خواهید این کاربر را اخراج کنید؟',
        confirmIdentify: 'با نمایش آدرس IP این کاربر، به او نیز اطلاع داده می‌شود. ادامه می‌دهید؟',
    };

    window['SkyroomI18n'] = {
        toPersianDigits: toPersianDigits,
        formatCount: formatCount,
        formatTimeFa: formatTimeFa,
        formatBytesFa: formatBytesFa,
        compareNames: compareNames,
        translateError: translateError,
        getRoleMeta: getRoleMeta,
        isSystemClient: isSystemClient,
        validateGuestName: validateGuestName,
        strings: STRINGS,
    };
})();
