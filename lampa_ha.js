/*
 * lampa_ha — команды из Home Assistant (голосом через Алису) в Lampa.
 *
 * Канал: HA публикует JSON-команду в топик ntfy, плагин слушает его по SSE
 * (EventSource), а если EventSource нет — опрашивает топик раз в 3 секунды.
 * Токена HA на приставке нет: знающий имя топика может только открыть карточку.
 *
 * Команда (поле message сообщения ntfy, JSON-строка):
 *   {"v":1,"action":"open","tmdb_id":57243,"type":"tv","title":"Доктор Кто"}
 *   {"v":1,"action":"search","query":"Декстер"}
 *
 * Топик задаётся в настройках («Алиса / HA») или параметром URL плагина:
 *   https://…/lampa_ha.js?topic=<имя>
 *
 * ES5 без сборки: WebView на приставке бывает старым.
 */
(function () {
    'use strict';

    if (window.lampa_ha_loaded) return;
    window.lampa_ha_loaded = true;

    var TAG = '[lampa_ha]';
    var KEY_TOPIC = 'lampa_ha_topic';
    var KEY_SERVER = 'lampa_ha_server';
    var DEFAULT_SERVER = 'https://ntfy.sh';
    var MAX_AGE_SEC = 120;   // команды старше — вчерашние, после переподключения их не исполняем
    var POLL_MS = 3000;

    // Ссылка на свой <script> доступна только во время первого исполнения.
    var scriptSrc = (document.currentScript && document.currentScript.src) || '';

    var source = null;       // EventSource
    var pollTimer = null;
    var retryTimer = null;
    var retryDelay = 2000;
    var lastId = '';
    var lastPollSince = 0;
    var seen = [];
    var connectedOnce = false;
    var generation = 0;      // растёт на каждый reconnect, старые колбэки себя узнают и молчат

    function log() {
        var args = Array.prototype.slice.call(arguments);
        args.unshift(TAG);
        try { console.log.apply(console, args); } catch (e) {}
    }

    function noty(text) {
        try { Lampa.Noty.show(text); } catch (e) { log(text); }
    }

    function nowSec() {
        return Math.floor(Date.now() / 1000);
    }

    function urlParam(url, name) {
        var m = new RegExp('[?&]' + name + '=([^&#]*)').exec(url || '');
        return m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : '';
    }

    function getTopic() {
        return (Lampa.Storage.get(KEY_TOPIC, '') + '').trim();
    }

    function getServer() {
        var s = (Lampa.Storage.get(KEY_SERVER, '') + '').trim() || DEFAULT_SERVER;
        return s.replace(/\/+$/, '');
    }

    // ---------- команды ----------

    function openCard(id, type, title) {
        var method = type === 'movie' ? 'movie' : 'tv';
        Lampa.Activity.push({
            url: '',
            title: title || '',
            component: 'full',
            id: id,
            method: method,
            source: 'tmdb',
            card: { id: id, source: 'tmdb' }
        });
        noty('Алиса: ' + (title || ('#' + id)));
    }

    function pickBest(result) {
        var all = [];
        ['tv', 'movie'].forEach(function (type) {
            var block = result && result[type];
            if (block && block.results) {
                block.results.forEach(function (item) {
                    all.push({ item: item, type: type });
                });
            }
        });
        all.sort(function (a, b) {
            return (b.item.popularity || 0) - (a.item.popularity || 0);
        });
        return all[0];
    }

    function searchAndOpen(query) {
        if (!query) return;
        Lampa.Api.search({ query: query }, function (result) {
            var best = pickBest(result);
            if (!best) return noty('Алиса: не нашёл «' + query + '»');
            openCard(best.item.id, best.type, best.item.name || best.item.title || query);
        });
    }

    function execute(cmd) {
        if (!cmd || typeof cmd !== 'object') return;
        log('command', cmd);
        if (cmd.action === 'open' && cmd.tmdb_id) {
            openCard(parseInt(cmd.tmdb_id, 10), cmd.type, cmd.title);
        } else if (cmd.action === 'search') {
            searchAndOpen(cmd.query);
        } else {
            log('unknown command', cmd);
        }
    }

    // Сообщение ntfy: {id, time, event, topic, message}
    function handleNtfy(msg) {
        if (!msg || msg.event !== 'message' || !msg.id) return;
        if (seen.indexOf(msg.id) !== -1) return;
        seen.push(msg.id);
        if (seen.length > 50) seen.shift();
        lastId = msg.id;

        if (msg.time && nowSec() - msg.time > MAX_AGE_SEC) {
            log('stale message skipped', msg.id, nowSec() - msg.time + 's');
            return;
        }

        var cmd;
        try {
            cmd = JSON.parse(msg.message);
            // command, переданный в HA строкой, приезжает закодированным дважды.
            if (typeof cmd === 'string') cmd = JSON.parse(cmd);
        } catch (e) {
            log('bad message', msg.message);
            return;
        }
        execute(cmd);
    }

    // ---------- транспорт ----------

    function stop() {
        generation++;
        if (source) { try { source.close(); } catch (e) {} source = null; }
        if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    }

    function scheduleRetry() {
        if (retryTimer) return;
        retryTimer = setTimeout(function () {
            retryTimer = null;
            connect();
        }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 60000);
    }

    function onConnected() {
        retryDelay = 2000;
        if (!connectedOnce) {
            connectedOnce = true;
            noty('Алиса / HA: подключено');
        }
    }

    function connectSse(base, gen) {
        // since=<unix> на первом подключении: без него ntfy может отдать кэш топика.
        var url = base + '/sse' + (lastId ? '?since=' + encodeURIComponent(lastId) : '?since=' + nowSec());
        source = new EventSource(url);
        source.onopen = function () {
            if (gen !== generation) return;
            log('sse open');
            onConnected();
        };
        source.onmessage = function (e) {
            if (gen !== generation) return;
            try { handleNtfy(JSON.parse(e.data)); } catch (err) { log('sse parse', err); }
        };
        source.onerror = function () {
            if (gen !== generation) return;
            log('sse error, reconnect in', retryDelay);
            if (source) { try { source.close(); } catch (e) {} source = null; }
            scheduleRetry();
        };
    }

    function poll(base, gen) {
        var since = lastId ? encodeURIComponent(lastId) : String(lastPollSince);
        var xhr = new XMLHttpRequest();
        xhr.open('GET', base + '/json?poll=1&since=' + since, true);
        xhr.timeout = 15000;
        xhr.onload = function () {
            if (gen !== generation) return;
            if (xhr.status === 200) {
                onConnected();
                (xhr.responseText || '').split('\n').forEach(function (line) {
                    if (!line.trim()) return;
                    try { handleNtfy(JSON.parse(line)); } catch (e) {}
                });
                pollTimer = setTimeout(function () { poll(base, gen); }, POLL_MS);
            } else {
                log('poll http', xhr.status);
                scheduleRetry();
            }
        };
        xhr.onerror = xhr.ontimeout = function () {
            if (gen !== generation) return;
            log('poll error');
            scheduleRetry();
        };
        xhr.send();
    }

    function connect() {
        stop();
        var topic = getTopic();
        if (!topic) {
            log('topic is not set');
            return;
        }
        var base = getServer() + '/' + encodeURIComponent(topic);
        var gen = generation;
        lastPollSince = nowSec();
        log('connect', getServer(), typeof EventSource !== 'undefined' ? 'sse' : 'poll');
        if (typeof EventSource !== 'undefined') connectSse(base, gen);
        else poll(base, gen);
    }

    // ---------- настройки ----------

    function addSettings() {
        Lampa.SettingsApi.addComponent({
            component: 'lampa_ha',
            name: 'Алиса / HA',
            icon: '<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="3" fill="currentColor"/></svg>'
        });

        Lampa.SettingsApi.addParam({
            component: 'lampa_ha',
            param: { name: KEY_TOPIC, type: 'input', values: '', default: '' },
            field: {
                name: 'Топик ntfy',
                description: 'Имя топика, в который Home Assistant шлёт команды'
            },
            onChange: function () { connectedOnce = false; connect(); }
        });

        Lampa.SettingsApi.addParam({
            component: 'lampa_ha',
            param: { name: KEY_SERVER, type: 'input', values: '', default: DEFAULT_SERVER },
            field: {
                name: 'Сервер ntfy',
                description: 'По умолчанию ' + DEFAULT_SERVER
            },
            onChange: function () { connectedOnce = false; connect(); }
        });
    }

    // ---------- старт ----------

    function init() {
        var fromUrl = urlParam(scriptSrc, 'topic');
        if (fromUrl && fromUrl !== getTopic()) Lampa.Storage.set(KEY_TOPIC, fromUrl);

        addSettings();
        connect();

        // Приставка проснулась или Lampa вернулась на передний план — сразу переподключаемся.
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden && !source && !pollTimer) {
                retryDelay = 2000;
                connect();
            }
        });

        // Для отладки из консоли браузера.
        window.lampa_ha = { execute: execute, reconnect: connect };
        log('ready');
    }

    if (window.appready) init();
    else {
        Lampa.Listener.follow('app', function (e) {
            if (e.type === 'ready') init();
        });
    }
})();
