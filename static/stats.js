'use strict';

(function() {
    /** @type {any} */
    const i18n = window['SkyroomI18n'] || {
        toPersianDigits: function(v) { return String(v); },
        translateError: function(e) { return String(e); },
    };

    async function listStats() {
        const table = document.getElementById('stats-table');
        if (!table)
            return;

        let l;
        try {
            const r = await fetch('/galene-api/v0/.stats');
            if (!r.ok)
                throw new Error(r.status + ' ' + r.statusText);
            l = await r.json();
        } catch (e) {
            table.textContent = 'امکان دریافت آمار وجود ندارد: ' + i18n.translateError(e);
            return;
        }

        if (!Array.isArray(l) || l.length === 0) {
            table.textContent = 'هیچ اتاق فعالی یافت نشد.';
            return;
        }

        table.replaceChildren();
        const thead = document.createElement('thead');
        const htr = document.createElement('tr');
        ['اتاق', 'کلاینت', 'اتصال / لایه', 'جهت / نرخ بیت', 'بیت‌ریت', 'اتلاف بسته', 'تأخیر'].forEach(function(label) {
            const th = document.createElement('th');
            th.textContent = label;
            htr.appendChild(th);
        });
        thead.appendChild(htr);
        const tbody = document.createElement('tbody');
        table.appendChild(thead);
        table.appendChild(tbody);

        for (let i = 0; i < l.length; i++)
            formatGroup(tbody, l[i]);
    }

    function formatGroup(table, group) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.textContent = group.name;
        tr.appendChild(td);
        table.appendChild(tr);
        if (group.clients) {
            for (let i = 0; i < group.clients.length; i++) {
                const client = group.clients[i];
                const tr2 = document.createElement('tr');
                tr2.appendChild(document.createElement('td'));
                const td2 = document.createElement('td');
                td2.textContent = client.id;
                tr2.appendChild(td2);
                table.appendChild(tr2);
                if (client.up) {
                    for (let j = 0; j < client.up.length; j++)
                        formatConn(table, '↑', client.up[j]);
                }
                if (client.down) {
                    for (let j = 0; j < client.down.length; j++)
                        formatConn(table, '↓', client.down[j]);
                }
            }
        }
        return tr;
    }

    function formatConn(table, direction, conn) {
        const tr = document.createElement('tr');
        tr.appendChild(document.createElement('td'));
        tr.appendChild(document.createElement('td'));
        const td = document.createElement('td');
        td.textContent = conn.id;
        tr.appendChild(td);
        const td2 = document.createElement('td');
        td2.textContent = direction;
        tr.appendChild(td2);
        const td3 = document.createElement('td');
        if (conn.maxBitrate)
            td3.textContent = i18n.toPersianDigits(conn.maxBitrate);
        tr.appendChild(td3);
        table.appendChild(tr);
        if (conn.tracks) {
            for (let i = 0; i < conn.tracks.length; i++)
                formatTrack(table, conn.tracks[i]);
        }
    }

    function formatTrack(table, track) {
        const tr = document.createElement('tr');
        tr.appendChild(document.createElement('td'));
        tr.appendChild(document.createElement('td'));
        tr.appendChild(document.createElement('td'));
        const td = document.createElement('td');
        let layer = '';
        if (track.sid || track.maxSid)
            layer = layer + 's' + track.sid + '/' + track.maxSid;
        if (track.tid || track.maxTid) {
            if (layer !== '')
                layer = layer + '+';
            layer = layer + 't' + track.tid + '/' + track.maxTid;
        }
        td.textContent = layer;
        tr.appendChild(td);
        const td2 = document.createElement('td');
        if (track.maxBitrate)
            td2.textContent = i18n.toPersianDigits((track.bitrate || 0) + '/' + track.maxBitrate);
        else
            td2.textContent = i18n.toPersianDigits(track.bitrate || 0);
        tr.appendChild(td2);
        const td3 = document.createElement('td');
        td3.textContent = i18n.toPersianDigits(Math.round(track.loss * 100)) + '%';
        tr.appendChild(td3);
        const td4 = document.createElement('td');
        let text = '';
        if (track.rtt)
            text = text + i18n.toPersianDigits(Math.round(track.rtt * 1000) / 1000) + 'ms';
        if (track.jitter)
            text = text + ' ±' + i18n.toPersianDigits(Math.round(track.jitter * 1000) / 1000) + 'ms';
        td4.textContent = text;
        tr.appendChild(td4);
        table.appendChild(tr);
    }

    listStats();
})();
