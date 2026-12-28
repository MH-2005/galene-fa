'use strict';

(function() {
    /** @type {any} */
    const i18n = window['SkyroomI18n'] || {
        translateError: function(e) { return String(e); },
    };

    const form = document.getElementById('passwordform');
    if (!form)
        return;

    form.onsubmit = async function(e) {
        e.preventDefault();
        const msgEl = document.getElementById('message');
        if (msgEl)
            msgEl.textContent = '';

        const parms = new URLSearchParams(window.location.search);
        const group = parms.get('group');
        if (!group) {
            displayError('نام اتاق مشخص نیست.');
            return;
        }
        const user = parms.get('username');
        if (!user) {
            displayError('نام کاربری مشخص نیست.');
            return;
        }

        const oldInput = /** @type {HTMLInputElement} */(document.getElementById('old'));
        const new1Input = /** @type {HTMLInputElement} */(document.getElementById('new1'));
        const new2Input = /** @type {HTMLInputElement} */(document.getElementById('new2'));
        if (new1Input.value !== new2Input.value) {
            displayError('رمز عبور جدید و تکرار آن مطابقت ندارند.');
            return;
        }

        try {
            await setPassword(group, user, false, new1Input.value, oldInput.value);
            oldInput.value = '';
            new1Input.value = '';
            new2Input.value = '';
            displayError(null);
            if (msgEl)
                msgEl.textContent = 'رمز عبور با موفقیت تغییر یافت.';
        } catch (err) {
            displayError(i18n.translateError(err));
        }
    };

    function displayError(message) {
        const el = document.getElementById('errormessage');
        if (el)
            el.textContent = message || '';
    }
})();
