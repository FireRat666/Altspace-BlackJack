(function () {
    let scene;
    let currentScript = document.currentScript;

    const MAX_PLAYERS = 7;
    const MIN_PLAYERS = 1;
    const DECKS = 2; // decks in the shoe (kept small: the whole shoe is saved in the space state)
    const TURN_DURATION = 60 * 1000;
    const DISCONNECT_TIMEOUT_MS = 45000;
    const DOMAIN = "https://blackjack.firer.at/";
    // --- How moves reach the table ---
    // Everyone plays their hand at the same time. Each player writes what they want to do (join,
    // bet, hit, stand...) only to their own space key, `<instance>_act_<uid>` (see actPrefix), as a short list of
    // numbered requests. Only the host writes the table itself: it reads every player's key, applies
    // requests it hasn't applied yet (their ids are kept in the table, so a new host carries on), and
    // saves the table. Nobody else's write can wipe out yours, however many press at once.
    const ACTION_KEEP = 8; // requests kept in a player's key
    const ACTION_FORGET_MS = 60000; // how long a player must be gone before the host empties their key
    // A player's key holds { kind: ACTION_KIND, actions: [...] }. Only keys with that kind are read as
    // requests, so another table's state whose name happens to start with our prefix is never mistaken for one.
    const ACTION_KIND = 'bj-actions';
    // Tables saved by this version carry protocol: PROTOCOL. An older script still running as host
    // rewrites the whole table without it and never reads players' request keys.
    const PROTOCOL = 2;
    // Requests that only count in the round they were made for. START names the round before it, so a
    // second press can't deal another round once the first has started.
    const ROUND_ACTIONS = ['hit', 'stand', 'double-down', 'split', 'start'];
    const HAND_ACTIONS = ['hit', 'stand', 'double-down', 'split']; // also name the hand they were for (after a split)
    // --- AI players ---
    // The host can add AI players (ids starting "ai-") between rounds and choose how they play
    // (state.aiLevel). The host plays their hands. When the table is full and a person joins, they
    // take an AI's seat straight away.
    //   easy: hits until somewhere around 15-17, never doubles or splits
    //   hard: plays the standard basic-strategy chart against the dealer's face-up card
    const AI_PREFIX = 'ai-';
    const isAIId = uid => typeof uid === 'string' && uid.startsWith(AI_PREFIX);

    // --- Hearing distance ---
    // Sounds fade with the local player's distance from the game: full volume within `near` metres,
    // silent from `far` metres, so people elsewhere in the world aren't disturbed. The head position
    // comes from an empty object attached to the player's head (Unity reports where it is), or from
    // pose-update until that works. All the games on a page share one tracker.
    function headTracker() {
        if (window.BanterGamesHead) return window.BanterGamesHead;
        const head = window.BanterGamesHead = { marker: null, attaching: false, markerPos: null, posePos: null };
        const scene = BS.BanterScene.GetInstance();
        scene.On('pose-update', e => {
            const h = e && e.detail && e.detail.head;
            if (h && h.position) head.posePos = h.position;
        });
        const attach = async () => {
            const uid = scene.localUser && scene.localUser.uid;
            if (!uid || head.marker || head.attaching) return;
            head.attaching = true;
            try {
                const go = await new BS.GameObject("GameSoundsHead").Async();
                head.marker = go;
                if (typeof BS.AttachedObject === 'function') {
                    const point = BS.AvatarBoneName ? BS.AvatarBoneName.HEAD : 0;
                    const attached = await go.AddComponent(new BS.AttachedObject({ uid, avatarAttachmentPoint: point }));
                    await attached.Attach(uid);
                } else if (typeof scene.LegacyAttachObject === 'function' && BS.LegacyAttachmentPosition) {
                    await scene.LegacyAttachObject(go, uid, BS.LegacyAttachmentPosition.HEAD);
                } else {
                    return; // no way to attach here: pose-update only
                }
                const PN = BS.PN || BS.PropertyName;
                if (typeof go.WatchTransform === 'function' && PN) {
                    await go.WatchTransform([PN.position], t => {
                        if (head.marker === go && t && t.position) head.markerPos = t.position;
                    });
                }
            } finally {
                head.attaching = false;
            }
        };
        const tryAttach = () => attach().catch(e => console.warn("Game sounds: could not follow the head", e));
        // The SDK drops attachments when the player leaves, so the marker is made again when they
        // come back (a moment later, so the SDK is ready).
        scene.On('user-left', e => {
            if (!(e && e.detail && e.detail.isLocal)) return;
            try { if (head.marker) head.marker.Destroy(); } catch (err) { }
            head.marker = null;
            head.markerPos = null;
        });
        scene.On('user-joined', e => {
            if (e && e.detail && e.detail.isLocal && !head.marker) setTimeout(tryAttach, 5000);
        });
        (async () => {
            while (!scene.localUser || scene.localUser.uid === undefined) await new Promise(r => setTimeout(r, 500));
            await tryAttach();
        })();
        return head;
    }

    // 0-1: how loud a sound from `centre` (a world position) is for the local player.
    function distanceGain(centre, near, far) {
        const head = headTracker();
        const p = head.markerPos || head.posePos;
        if (!p || !centre) return 1; // not known yet, so play it
        const d = Math.hypot(p.x - centre.x, p.y - centre.y, p.z - centre.z);
        if (d <= near) return 1;
        if (!(far > near) || d >= far) return 0;
        const f = 1 - (d - near) / (far - near);
        return f * f;
    }

    // Deletes an object and everything in it. The SDK's page takes only the object itself off its list and
    // keeps all its children, so without this the list would grow with every rebuild.
    function destroyTree(obj) {
        try {
            const inside = new Map(); // each object's children
            for (const o of Object.values(obj.scene.objects)) {
                const id = String(o.parent);
                if (inside.has(id)) inside.get(id).push(o);
                else inside.set(id, [o]);
            }
            const forget = parent => {
                const id = String(parent.unityId);
                const children = parent.unityId ? inside.get(id) : null;
                if (!children) return;
                inside.delete(id);
                for (const o of children) {
                    forget(o);
                    o.Destroy(true); // off the page's list only: Unity deletes it along with obj
                }
            };
            forget(obj);
        } catch (e) { console.warn("Could not clear a deleted object's children", e); }
        obj.Destroy();
    }

    // --- Deleting the table when far away ---
    // Beyond `cull-distance` metres the whole table is deleted (its objects and UI panels), and it is
    // built again when the player comes back, so a game nobody is near costs next to nothing. It is
    // never shrunk to nothing instead: the SDK drops a panel whose scale is 0. The game logic and the
    // host duties keep running meanwhile; nothing in them may need the panels.
    function distanceSwitch(game) {
        const head = headTracker();
        const c = game.parseVector3(game.params.position);
        const centre = { x: c.x, y: c.y + 1, z: c.z }; // table height
        const far = game.params.cullDistance;
        let busy = false; // one change at a time: a player may turn round while the table is being built
        let retryAt = 0;
        const distance = () => {
            const p = head.markerPos || head.posePos;
            return p ? Math.hypot(p.x - centre.x, p.y - centre.y, p.z - centre.z) : null;
        };
        const show = async () => {
            try {
                await game.buildEnvironment();
            } catch (err) {
                await deleteTable(game); // whatever was built of it
                retryAt = steadyNow() + 10000;
                throw err;
            }
            game.culled = false;
            if (game.gameState) game.updateUI();
        };
        const check = async () => {
            const d = distance();
            if (busy || d === null || steadyNow() < retryAt) return;
            if (game.culled ? d >= far : d <= far + 1) return;
            busy = true;
            try {
                if (game.culled) {
                    await show();
                    game.log(`Table built (${d.toFixed(1)} m away).`);
                } else {
                    await deleteTable(game);
                    game.log(`Table deleted (${d.toFixed(1)} m away).`);
                }
            } catch (err) {
                console.warn("Building or deleting the table failed", err);
            } finally {
                busy = false;
            }
        };
        return {
            // Builds the table, unless the player is far from it. Their position can take a moment to
            // arrive; if it doesn't, the table is built anyway.
            async start() {
                game.culled = true;
                if (far > 0) {
                    for (let i = 0; i < 20 && distance() === null; i++) await new Promise(r => setTimeout(r, 250));
                    setInterval(check, 1000);
                    if (distance() > far) return;
                }
                busy = true;
                try { await show(); }
                catch (err) {
                    console.error("Building the table failed", err);
                    if (!(far > 0)) setTimeout(() => show().catch(e => console.error("Building the table failed", e)), 10000);
                }
                finally { busy = false; }
            }
        };
    }

    // Deletes the table. The panels' elements go first, one by one: deleting only the object leaves
    // them all in the page's list of elements, which would grow with every rebuild.
    async function deleteTable(game) {
        const { ui, root } = game;
        game.culled = true;
        game.ui = game.emptyUI();
        game.root = null;
        game.isConfirmationDialogOpen = false;
        game.confirmCallback = null;
        if (game.onTableDeleted) game.onTableDeleted();
        // Things still being added to the old table finish first, so none are left behind.
        await Promise.race([
            Promise.allSettled([game._infoButton, ...ui.slices.map(s => s.handBusy)]),
            new Promise(r => setTimeout(r, 8000))
        ]);
        for (const el of [...ui.slices.flatMap(s => [s.sRoot, s.hRoot]), ui.centralPanel && ui.centralPanel.rootEl]) {
            try { if (el) el.Destroy(); } catch (err) { console.warn("Deleting a panel failed", err); }
        }
        await new Promise(r => setTimeout(r, 60)); // let the elements go before their panels do
        if (root) destroyTree(root);
    }

    // --- Times from other players ---
    // Timestamps in the game state come from the clock of whoever wrote them, and players' clocks can
    // be minutes or hours apart. So a stored timestamp is never compared with this device's clock:
    // it's treated as a marker, and its age is counted from when this device first saw it.
    const firstSeen = new Map();
    // `event` names what the timestamp belongs to (a host's tenure, a player's timer), so a new
    // event gets a fresh age even if its timestamp matches an earlier one.
    function ageOf(ts, event = '') {
        const key = `${event}|${ts}`;
        if (!firstSeen.has(key)) firstSeen.set(key, steadyNow());
        return steadyNow() - firstSeen.get(key);
    }

    // --- Shared internet time ---
    // Players' clocks can be minutes apart, so times saved in the game (a turn's start, a deadline) can't be
    // compared with this device's clock directly. When the game loads it asks the internet for the time
    // (firer.at first, then public time servers) and netNow() is that time, kept running on a steady clock
    // (performance.now, which changing the device's clock doesn't move). If no source answers, netNow() is
    // this device's own clock and NET_TIME.synced stays false. A time saved in the game counts as internet
    // time only if it was saved with a matching internet-time copy beside it; anything else is timed from when this device first saw
    // it, as before. Every minute the steady clock is checked against the device's clock: if they have
    // drifted apart (the clock was changed, or the device slept), the time is asked for again, and until it
    // answers the game falls back to the device's clock. One check is shared by every FireRat game on the page.
    const NET_TIME = (() => {
        const w = typeof window !== 'undefined' ? window : {};
        if (w.__firerNetTime4) return w.__firerNetTime4;
        const mono = () => (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
        const clock = { synced: false, source: 'device', base: null, offset: 0, mono };
        const listeners = new Set();
        clock.onChange = fn => { listeners.add(fn); };
        const changed = () => { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } };
        w.__firerNetTime4 = clock;
        clock.now = () => clock.synced && clock.base ? clock.base.net + (mono() - clock.base.mono) : Date.now();
        // Asks one source; returns the internet time at the steady-clock moment the answer arrived (half the
        // round trip after the server read its clock).
        const ask = async (url, read) => {
            const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
            try {
                const m0 = mono();
                const res = await fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const server = await read(res);
                const m1 = mono();
                if (!Number.isFinite(server)) throw new Error('no time in the answer');
                return { net: server + (m1 - m0) / 2, mono: m1, wall: Date.now() };
            } finally { if (timer) clearTimeout(timer); }
        };
        const SOURCES = [
            // firer.at (GitHub Pages): its Date header, which a game can only read if the site lets other sites
            // see it (Access-Control-Expose-Headers: Date). It doesn't yet, so this is skipped quickly for now.
            ['firer.at', 'https://firer.at/', async r => { const d = r.headers.get('date'); return d ? Date.parse(d) + 500 : NaN; }], // whole seconds: +0.5 s on average
            // Public time servers that any website may ask (no key).
            ['timeapi.io', 'https://timeapi.io/api/time/current/zone?timeZone=UTC', async r => { const j = await r.json(); return Date.parse(String(j.dateTime).slice(0, 23) + 'Z'); }],
            ['utctime.app', 'https://utctime.app/api/now', async r => { const j = await r.json(); return Number(j.unix_ms); }],
            ['timezone.io', 'https://worldtime.timezone.io/api/timezone/Etc/UTC', async r => { const j = await r.json(); return Date.parse(j.utc_datetime); }],
            ['timeapi.io (again)', 'https://timeapi.io/api/time/current/zone?timeZone=UTC', async r => { const j = await r.json(); return Date.parse(String(j.dateTime).slice(0, 23) + 'Z'); }]
        ];
        const calibrate = async () => {
            if (typeof fetch !== 'function') return false;
            for (const [name, url, read] of SOURCES) {
                try {
                    const base = await ask(url, read);
                    if (Math.abs(base.net - base.wall) > 30 * 24 * 3600 * 1000) throw new Error('implausible time');
                    clock.base = base;
                    clock.offset = base.net - base.wall;
                    clock.synced = true;
                    clock.source = name;
                    console.log(`Internet time from ${name}: this device's clock is ${Math.round(-clock.offset)} ms off`);
                    return true;
                } catch (e) { console.warn(`Internet time from ${name} failed:`, e && e.message ? e.message : e); }
            }
            console.warn("No internet time: using this device's clock");
            return false;
        };
        let checking = true; // one lookup at a time, the first one included
        let failures = 0;
        const lookup = async () => {
            checking = true;
            const was = clock.synced;
            let ok = false;
            try { ok = await calibrate(); } finally { checking = false; }
            if (ok) failures = 0;
            else {
                clock.synced = false; // the old answer (if any) is dropped only now
                // Asked again after 1, 2, 4... minutes, at most every 10, by a timer of its own.
                failures++;
                setTimeout(() => { if (!checking && !clock.synced) lookup(); }, Math.min(600000, 60000 * 2 ** (failures - 1)));
            }
            if (was || clock.synced) changed();
            return ok;
        };
        clock.ready = lookup().then(ok => { if (!ok) changed(); return ok; });
        // While it has the time, every minute: has the device's clock drifted from the steady clock?
        setInterval(() => {
            if (checking || !clock.synced) return;
            const drift = Date.now() - (clock.base.wall + (mono() - clock.base.mono));
            if (Math.abs(drift) >= 2000) lookup();
        }, 60000);
        return clock;
    })();
    // This device's steady clock (ms), for timing things locally: changing the device's clock doesn't move it.
    const steadyNow = () => NET_TIME.mono();
    const netNow = () => Math.round(NET_TIME.now());

    // A time saved in the game state is internet time only if a copy of it is saved beside it under the same
    // name plus "Net" (turnStartTime and turnStartTimeNet). setNetTime() writes both; a device without
    // internet time writes null as the copy, and older versions don't write it at all, so their times don't
    // match their copy and are timed the old way.
    function setNetTime(obj, key, t = netNow()) {
        obj[key] = t;
        obj[key + 'Net'] = NET_TIME.synced ? t : null;
        return t;
    }
    // The same as an object's fields, for building one: { ...netField('hostSince') }.
    function netField(key, t = netNow()) {
        return { [key]: t, [key + 'Net']: NET_TIME.synced ? t : null };
    }
    // Whether obj[key] was saved as internet time (and this device has it too).
    function netSaved(obj, key) {
        const t = obj ? obj[key] : 0;
        return NET_TIME.synced && typeof t === 'number' && t > 0 && obj[key + 'Net'] === t;
    }
    // The last internet-time age read for each timer, and when (steady clock): if internet time is lost, the
    // timer carries on from that age instead of from when this device first saw it.
    const lastNetAge = new Map();
    function netAge(k, age) {
        lastNetAge.set(k, { age, at: steadyNow() });
        if (lastNetAge.size > 200) lastNetAge.delete(lastNetAge.keys().next().value);
        return age;
    }
    function keptAge(k, local) {
        const n = lastNetAge.get(k);
        return n ? n.age + (steadyNow() - n.at) : local;
    }
    // Age of a time saved in the game state (a turn's start, a disconnect, the host's start): by internet time
    // when it was saved as one and this device has it, so every player and a new host agree; otherwise from
    // when this device first saw it (ageOf).
    function savedAge(obj, key, event = '') {
        const t = obj ? obj[key] : 0;
        const local = ageOf(t, event); // always started: a timer never read by internet time counts from here
        return netSaved(obj, key) ? netAge(`${event}|${t}`, Math.max(0, netNow() - t)) : keptAge(`${event}|${t}`, local);
    }

    // --- Host ---
    // One person, the host, runs the timers, kicks and automatic steps. When the host leaves the
    // space (or none is set), the next host is the connected player in the game with the lowest uid,
    // or the lowest uid in the space when nobody is playing. Everyone works this out the same way, so
    // only that person takes over and saves it. The host has to be gone for HOST_GRACE_MS first, and
    // nobody takes over in their first HOST_GRACE_MS after loading, while the user list fills in.
    const HOST_GRACE_MS = 5000;
    // A host who isn't seated in the game while others are playing hands over to the seated player with
    // the lowest uid after HOST_AWAY_MS (unless the host is the space owner or an admin). Players who go
    // AFK at the table are removed by the game's own timers, so an AFK host ends up here too.
    const HOST_AWAY_MS = 3 * 60 * 1000;
    // After any host change, only the space owner and admins can use CLAIM HOST for this long.
    const HOST_CLAIM_COOLDOWN_MS = 2 * 60 * 1000;
    const isStaff = uid => {
        if (!uid) return false;
        const owner = scene.space && scene.space.owner && String(scene.space.owner.uid);
        const u = (scene.localUser && String(scene.localUser.uid) === String(uid)) ? scene.localUser : (scene.users || {})[uid];
        return String(uid) === owner || !!(u && u.isSpaceAdmin);
    };
    function hostFor(game) {
        const users = scene.users || {};
        const state = game.gameState;
        const host = state && state.currentHostUid;
        const now = steadyNow(); // local timers only (never compared with saved times)
        const seated = Object.keys((state && state.players) || {}).filter(uid => users[uid]).sort();
        // Local timers: when this host started, and since when they've been sitting out.
        if (!game._hostWatch || game._hostWatch.uid !== host) game._hostWatch = { uid: host, since: now };
        if (state && state.hostSince) ageOf(state.hostSince, `host:${host}`); // start its age on this device's clock (see hostChangeAge)
        // Only time sitting out while a round is on counts (not time between rounds), added up over rounds
        // until the host sits down or the host changes.
        const sittingOut = !!host && !seated.includes(host) && !isStaff(host);
        if (!sittingOut || (game._hostOut && game._hostOut.uid !== host)) game._hostOut = null;
        if (sittingOut) {
            const running = !!(state && state.gameStarted) && seated.length > 0;
            const o = game._hostOut || (game._hostOut = { uid: host, total: 0, since: null });
            if (running && o.since === null) o.since = now;
            else if (!running && o.since !== null) { o.total += now - o.since; o.since = null; }
        }
        const awayMs = game._hostOut ? game._hostOut.total + (game._hostOut.since !== null ? now - game._hostOut.since : 0) : 0;
        if (host && users[host]) {
            game._hostGone = null;
            // The host keeps running the game until the replacement has saved itself as host, so
            // there is never a gap with nobody hosting while the clients' timers disagree.
            const local = scene.localUser && String(scene.localUser.uid);
            if (awayMs >= HOST_AWAY_MS && seated.length > 0 && local !== String(host)) return seated[0];
            return host;
        }
        if (host) {
            if (!game._hostGone || game._hostGone.uid !== host) game._hostGone = { uid: host, since: now };
            const loadedAt = game.readyTime || now;
            if (now - game._hostGone.since < HOST_GRACE_MS || now - loadedAt < HOST_GRACE_MS) return host;
        }
        // No host saved yet: nobody is elected in the first HOST_GRACE_MS after loading either, while
        // the user list and the saved state fill in.
        if (!host && (!game.readyTime || now - game.readyTime < HOST_GRACE_MS)) return null;
        return seated[0] || Object.keys(users).sort()[0] || null;
    }

    // A player's name as shown: without rich-text tags or line breaks, which upset the panels.
    const cleanName = n => String(n === undefined || n === null ? '' : n).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim() || 'Player';
    const START_CHIPS = 1000; // also what a player who has lost everything gets at the next deal
    const MIN_BET = 10;

    class BlackjackGame {
        constructor() {
            this.gameState = null;
            this.ui = this.emptyUI();
            this.isConfirmationDialogOpen = false;
            this.confirmCallback = null;
            this.isMuted = false;
            this.playersInitiallyLoaded = {}; // Track initial connected state for sound suppression
            this.joinTime = Date.now();

            const urlParams = new URLSearchParams(window.location.search);
            const getParam = (attr, defaultValue) => {
                return urlParams.get(attr) ||
                       (currentScript && currentScript.getAttribute(attr)) ||
                       (currentScript && currentScript.dataset?.[attr]) ||
                       defaultValue;
            };

            this.params = {
                position: getParam("position", "0 0 2"),
                volume: parseFloat(getParam("sound-volume", "0.4")), // 0-1; 0 = no sounds
                soundNear: parseFloat(getParam("sound-near", "2.5")), // metres: full volume within this
                soundFar: parseFloat(getParam("sound-far", "10")), // metres: silent from here
                cullDistance: parseFloat(getParam("cull-distance", "20")), // metres: switched off beyond this (0 = never)
                rotation: getParam("rotation", "0 0 0"),
                instance: getParam("instance", "blackjack_game"),
                debug: getParam("debug", "false") === "true"
            };
            if (isNaN(this.params.volume)) this.params.volume = 0.4;
            if (isNaN(this.params.soundNear)) this.params.soundNear = 2.5;
            if (isNaN(this.params.soundFar)) this.params.soundFar = 10;
            if (isNaN(this.params.cullDistance)) this.params.cullDistance = 20;
            this.stateKey = this.params.instance;
        }

        log(...args) {
            if (this.params.debug) console.log("[Blackjack]", ...args);
        }

        // A sound saved in the table. The host plays its own at once, before the room echoes it back.
        playSoundOnce(sound) {
            this._playedSounds = this._playedSounds || [];
            const id = `${sound.file}|${sound.ts}`;
            if (this._playedSounds.includes(id)) return;
            this._playedSounds = [...this._playedSounds.slice(-19), id];
            this.playLocalSound(sound.file);
        }

        // Sound files in Assets/sfx (made by sound-tools/make_sounds.py)
        playLocalSound(soundFile) {
            if (this.isMuted || !soundFile) return;
            // The original recordings are in Assets/, the newer sounds in Assets/sfx/ (made by
            // sound-tools/make_sounds.py). A list means several takes, picked at random.
            const soundMap = {
                "join": "playerJoin.ogg",
                "leave": "sfx/leave.ogg",
                "start": "sfx/start.ogg",
                "chips": "sfx/chips.ogg",
                "deal": ["sfx/deal1.ogg", "sfx/deal2.ogg"],
                "knock": "sfx/knock.ogg",
                "bust": "sfx/bust.ogg",
                "lose": "sfx/lose.ogg",
                "win": "sfx/win.ogg"
            };
            let file = soundMap[soundFile];
            if (Array.isArray(file)) file = file[Math.floor(Math.random() * file.length)];
            if (!file) return;
            const audio = new Audio(`${DOMAIN}Assets/${encodeURI(file)}`);
            audio.crossOrigin = "anonymous";
            // Quieter the further you are from the table (see distanceGain)
            const volume = this.params.volume * distanceGain(this.parseVector3(this.params.position), this.params.soundNear, this.params.soundFar);
            if (!(volume > 0.005)) return;
            audio.volume = Math.min(1, volume);
            audio.play().catch(e => this.log("Audio play error:", e));
        }

        // The panels and buttons while there is no table (see deleteTable).
        emptyUI() {
            return {
                slices: [],
                centralPanel: null,
            };
        }

        parseVector3(str) {
            const parts = str.trim().split(/[\s,]+/).map(parseFloat);
            return new BS.Vector3(parts[0] || 0, parts[1] || 0, parts[2] || 0);
        }

        // Returns the outline suit symbol — BMP characters, confirmed to render in Banter SDK
        getSuitSymbol(suit) {
            switch (suit) {
                case 'hearts':   return '\u2661'; // ♡
                case 'diamonds': return '\u25C7'; // ◇
                case 'clubs':    return '\u2667'; // ♧
                case 'spades':   return '\u2664'; // ♤
                default: return '?';
            }
        }

        // Returns the rank display string: plain letters for J, Q and K (the Quest font has no chess
        // glyphs, so they showed as squares)
        getRankDisplay(rank) {
            return rank;
        }

        async init() {
            if (scene) return;
            scene = BS.BanterScene.GetInstance();

            if (!scene.unityLoaded) {
                await new Promise(resolve => {
                    scene.On("unity-loaded", resolve);
                    window.addEventListener("unity-loaded", resolve, { once: true });
                });
            }

            this.log("Initializing Blackjack Game...");
            await distanceSwitch(this).start(); // also starts following the head, for sound distance

            scene.On("space-state-changed", this.onSpaceStateChanged.bind(this));
            scene.On("user-left", this.onSpaceUserLeft.bind(this));
            
            this.sync();

            setInterval(() => this.tick(), 1000);
            this.readyTime = steadyNow();
        }

        async buildEnvironment() {
            const rootPos = this.parseVector3(this.params.position);
            const rootRot = this.parseVector3(this.params.rotation);
            this.root = await new BS.GameObject({ name: "Blackjack_Root", localPosition: rootPos, localEulerAngles: rootRot }).Async();

            // Table Base
            const tableObj = await new BS.GameObject({ name: "Blackjack_Table", parent: this.root, localPosition: new BS.Vector3(0, 1, 0), localEulerAngles: new BS.Vector3(90, 0, 0) }).Async();
            await tableObj.AddComponent(new BS.BanterCircle({ radius: 1.8, segments: 32 }));
            await tableObj.AddComponent(new BS.BanterMaterial({ shaderName: "Standard", color: new BS.Vector4(0.05, 0.2, 0.1, 1) })); // Dark Green felt

            // Player Slices (Seats)
            this.ui.slices = [];
            for (let i = 0; i < MAX_PLAYERS; i++) {
                this.ui.slices.push(await this.buildPlayerSlice(i));
            }

            // Central Hub UI
            await this.buildCentralUI();
            this._infoButton = this.addInfoButton(); // not awaited: the game doesn't wait for the button

            this.log("Environment built.");
        }

        async buildPlayerSlice(index) {
            // Full circle arrangement for 7 players
            const angleDeg = (360 / MAX_PLAYERS) * index;
            
            const sliceRoot = await new BS.GameObject({
                name: `Blackjack_PlayerSeat_${index}`,
                parent: this.root,
                localEulerAngles: new BS.Vector3(0, angleDeg, 0)
            }).Async();

            // Geometric Wedge for the placemat
            const wedgeObj = await new BS.GameObject({ name: "Blackjack_Placemat", parent: sliceRoot, localPosition: new BS.Vector3(0, 1.01, 0), localEulerAngles: new BS.Vector3(90, 0, 0) }).Async();
            const sliceAngleRad = (Math.PI * 2) / MAX_PLAYERS; // Full circle divided by players
            await wedgeObj.AddComponent(new BS.BanterCircle({
                radius: 1.6,
                segments: 8,
                thetaStart: (Math.PI / 2) - (sliceAngleRad * 0.95) / 2,
                thetaLength: sliceAngleRad * 0.95
            }));
            const wedgeMat = await wedgeObj.AddComponent(new BS.BanterMaterial(
                "Unlit/Color",
                null,
                new BS.Vector4(0.15, 0.15, 0.15, 1),
                0,
                false,
                "Blackjack_Wedge_" + index
            ));

            // Status Bar UI
            const statusObj = await new BS.GameObject({
                name: "Blackjack_StatusUI",
                parent: sliceRoot,
                localPosition: new BS.Vector3(0, 1.15, 1.75),
                localEulerAngles: new BS.Vector3(35, 180, 0),
                localScale: new BS.Vector3(0.1, 0.1, 0.1)
            }).Async();

            const sPanel = await statusObj.AddComponent(new BS.BanterUI(new BS.Vector2(750, 100), false));
            const sRoot = sPanel.CreateVisualElement();
            await sRoot.Async();
            sRoot.SetStyles({
                backgroundColor: 'rgba(0, 0, 0, 0.8)',
                display: 'none',
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                width: '100%',
                height: '100%',
                paddingTop: '25px',
                paddingBottom: '25px',
                paddingLeft: '30px',
                paddingRight: '30px',
                borderRadius: '40px',
                borderWidth: '4px',
                borderColor: 'rgba(102, 102, 102, 1)'
            });
            if (sRoot.parent && sRoot.parent.SetStyles) {
                sRoot.parent.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)' });
            }

            const nameText = sPanel.CreateLabel(undefined, sRoot);
            await nameText.Async();
            nameText.text = "Empty Seat";
            nameText.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'white', fontSize: '27px', fontWeight: 'bold', marginRight: '40px', marginLeft: '15px' });

            const timerText = sPanel.CreateLabel(undefined, sRoot);
            await timerText.Async();
            timerText.text = "";
            timerText.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgba(255, 51, 51, 1)', fontSize: '20px', fontWeight: 'bold' });

            return {
                root: sliceRoot, wedgeMat,
                statusObj, sRoot, nameText, timerText,
                handReady: false, handParts: null, handBusy: null // (see showHandPanel)
            };
        }

        // Only its own player sees a hand panel, so it exists only at the local player's seat: it is
        // built when they sit down there and deleted when they leave it.
        showHandPanel(slice, index, wanted) {
            if (slice.handBusy || slice.handReady === wanted || Date.now() < (slice.handRetryAt || 0)) return;
            slice.handBusy = (async () => {
                let done = false;
                try {
                    if (wanted) {
                        Object.assign(slice, await this.buildHand(slice));
                        slice.handReady = true;
                    } else await this.deleteHand(slice);
                    done = true;
                } catch (err) {
                    console.warn("[Blackjack] The hand panel could not be built or deleted:", err);
                    slice.handRetryAt = Date.now() + 5000;
                    await this.deleteHand(slice).catch(() => { });
                }
                slice.handBusy = null;
                if (done && this.ui.slices[index] === slice) this.updateUI();
            })();
        }

        async deleteHand(slice) {
            const parts = slice.handParts;
            slice.handReady = false;
            slice.handParts = slice.hRoot = null;
            if (!parts) return;
            // The elements first: deleting only the object would leave them in the page's list.
            try { if (parts.hRoot) parts.hRoot.Destroy(); } catch (err) { console.warn(err); }
            await new Promise(r => setTimeout(r, 60));
            destroyTree(parts.handObj);
        }

        async buildHand(slice) {
            const handObj = await new BS.GameObject({
                name: "Blackjack_HandUI",
                parent: slice.root,
                localPosition: new BS.Vector3(0, 1.25, 1.55),
                localEulerAngles: new BS.Vector3(60, 180, 0),
                localScale: new BS.Vector3(0.08, 0.08, 0.08)
            }).Async();

            slice.handParts = { handObj }; // so a half-built hand can be deleted too
            const hPanel = await handObj.AddComponent(new BS.BanterUI(new BS.Vector2(1000, 370), false)); // Fits 5 cards horizontally
            const hRoot = hPanel.CreateVisualElement();
            slice.handParts.hRoot = hRoot;
            await hRoot.Async();
            hRoot.SetStyles({
                backgroundColor: 'rgba(25, 25, 25, 0.93)',
                display: 'none',
                flexDirection: 'column',
                alignItems: 'center',
                width: '100%',
                height: '100%',
                paddingTop: '20px',
                paddingRight: '20px',
                paddingBottom: '20px',
                paddingLeft: '20px',
                borderRadius: '25px',
                borderWidth: '3px',
                borderColor: 'rgba(102, 102, 102, 1)'
            });
            if (hRoot.parent && hRoot.parent.SetStyles) {
                hRoot.parent.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)' });
            }

            const cardsContainer = hPanel.CreateVisualElement(hRoot);
            await cardsContainer.Async();
            cardsContainer.panel = hPanel;
            cardsContainer.SetStyles({
                display: 'flex',
                flexDirection: 'row',
                flexWrap: 'wrap',
                justifyContent: 'center',
                width: '100%',
                height: '200px',
                backgroundColor: 'rgba(0,0,0,0)'
            });

            const controlsRow = hPanel.CreateVisualElement(hRoot);
            await controlsRow.Async();
            controlsRow.SetStyles({
                display: 'flex',
                flexDirection: 'row',
                justifyContent: 'center',
                width: '100%',
                marginTop: '15px',
                marginBottom: '15px',
                backgroundColor: 'rgba(0,0,0,0)'
            });

            const createBtn = async (pnl, parent, text, color, handler) => {
                const btn = pnl.CreateButton(parent);
                await btn.Async();
                btn.text = text;
                btn.SetStyles({
                    backgroundColor: color,
                    color: 'white',
                    fontSize: '30px',
                    paddingTop: '15px',
                    paddingBottom: '15px',
                    paddingLeft: '30px',
                    paddingRight: '30px',
                    borderRadius: '15px',
                    marginRight: '15px'
                });
                btn.OnClick(handler);
                return btn;
            };

            const hitBtn = await createBtn(hPanel, controlsRow, "HIT", "#d32f2f", () => this.sendAction("hit"));
            const standBtn = await createBtn(hPanel, controlsRow, "STAND", "#1976d2", () => this.sendAction("stand"));
            const doubleBtn = await createBtn(hPanel, controlsRow, "DOUBLE", "#fbc02d", () => this.sendAction("double-down"));
            const splitBtn = await createBtn(hPanel, controlsRow, "SPLIT", "#7b1fa2", () => this.sendAction("split"));

            const bettingRow = hPanel.CreateVisualElement(hRoot);
            await bettingRow.Async();
            bettingRow.SetStyles({
                display: 'none',
                flexDirection: 'row',
                justifyContent: 'center',
                alignItems: 'center',
                width: '100%',
                marginTop: '15px',
                marginBottom: '15px',
                backgroundColor: 'rgba(0,0,0,0)'
            });

            const createBetBtn = async (parent, text, color, handler) => {
                const btn = hPanel.CreateButton(parent);
                await btn.Async();
                btn.text = text;
                btn.SetStyles({
                    backgroundColor: color, color: 'white', fontSize: '24px', fontWeight: 'bold',
                    paddingTop: '10px', paddingBottom: '10px', paddingLeft: '20px', paddingRight: '20px',
                    borderRadius: '10px', marginRight: '10px'
                });
                btn.OnClick(handler);
                return btn;
            };

            await createBetBtn(bettingRow, "-50", "#c62828", () => this.sendAction("adjust-bet", { amount: -50 }));
            await createBetBtn(bettingRow, "-10", "#d32f2f", () => this.sendAction("adjust-bet", { amount: -10 }));
            
            const betLabel = hPanel.CreateLabel(undefined, bettingRow);
            await betLabel.Async();
            betLabel.text = "Bet: 10";
            betLabel.SetStyles({ color: '#ffcc00', fontSize: '32px', fontWeight: 'bold', marginRight: '10px', backgroundColor: 'rgba(0,0,0,0)' });
            
            await createBetBtn(bettingRow, "+10", "#2e7d32", () => this.sendAction("adjust-bet", { amount: 10 }));
            await createBetBtn(bettingRow, "+50", "#1b5e20", () => this.sendAction("adjust-bet", { amount: 50 }));

            return {
                handObj, hRoot, cardsContainer, hitBtn, standBtn, doubleBtn, splitBtn, hPanel,
                controlsRow, bettingRow, betLabel
            };
        }


        // FireRat's shared (i) info button (credits, setup guide, donate) in the central panel's top
        // right corner. Optional: if game-info.js doesn't load within a few seconds, there's no button.
        async addInfoButton() {
            const c = this.ui.centralPanel;
            if (!c) return;
            const gameInfo = window.FireGameInfo || await new Promise((resolve) => {
                const s = document.createElement('script');
                s.src = 'https://firer.at/donate/game-info.js';
                s.onload = () => resolve(window.FireGameInfo || null);
                s.onerror = () => { console.log('No info button: game-info.js did not load'); resolve(null); };
                setTimeout(() => resolve(window.FireGameInfo || null), 5000);
                document.head.appendChild(s);
            });
            if (!gameInfo || this.ui.centralPanel !== c) return; // (or the table was deleted meanwhile)
            try {
                await gameInfo.attach({
                    panel: c.panel, root: c.rootEl, anchor: c.obj, anchorScale: 0.15,
                    panelPixels: [1050, 820], fontScale: 1.6,
                    mount: { parent: this.root, position: [0, 2.2, 0], parentScale: 1 },
                    game: 'Blackjack', guideUrl: 'https://blackjack.firer.at/'
                });
            } catch (e) { console.log('Blackjack: could not add the info button: ' + (e && e.message || e)); }
        }

        async buildCentralUI() {
            const centralObj = await new BS.GameObject({
                name: "Blackjack_CentralUI",
                parent: this.root,
                localPosition: new BS.Vector3(0, 2.2, 0),
                localScale: new BS.Vector3(0.15, 0.15, 0.15)
            }).Async();
            let centralBillboardObj = await centralObj.AddComponent(new BS.BanterBillboard({ smoothing: 1, enableXAxis: false, enableYAxis: true }));
            centralBillboardObj.enableXAxis = false;

            const panel = await centralObj.AddComponent(new BS.BanterUI(new BS.Vector2(1050, 820), false));
            const rootEl = panel.CreateVisualElement();
            await rootEl.Async();
            rootEl.SetStyles({
                backgroundColor: 'rgba(10, 10, 10, 0.9)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                paddingTop: '20px',
                paddingBottom: '20px',
                paddingLeft: '20px',
                paddingRight: '20px',
                borderRadius: '25px',
                borderWidth: '4px',
                borderColor: 'rgba(74, 78, 105, 1)',
                width: '100%',
                height: '100%'
            });
            if (rootEl.parent && rootEl.parent.SetStyles) {
                rootEl.parent.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)' });
            }

            const title = panel.CreateLabel(undefined, rootEl);
            await title.Async();
            title.text = "BLACKJACK";
            title.SetStyles({ color: 'white', fontSize: '64px', fontWeight: 'bold', marginBottom: '30px', backgroundColor: 'rgba(0,0,0,0)' });

            const settingsRow = panel.CreateVisualElement(rootEl);
            await settingsRow.Async();
            settingsRow.SetStyles({ flexDirection: 'row', marginBottom: '30px', backgroundColor: 'rgba(0,0,0,0)' });
            this.ui.settingsRow = settingsRow;

            const createToggle = async (parent, text, initialValue, key) => {
                const row = panel.CreateVisualElement(parent);
                await row.Async();
                row.SetStyles({ flexDirection: 'row', alignItems: 'center', marginRight: '40px', backgroundColor: 'rgba(0,0,0,0)' });
                
                const lbl = panel.CreateLabel(undefined, row);
                await lbl.Async();
                lbl.text = text;
                lbl.SetStyles({ color: '#ccc', fontSize: '28px', marginRight: '10px', backgroundColor: 'rgba(0,0,0,0)' });

                const toggle = panel.CreateToggle(row);
                await toggle.Async();
                await scene.WaitForEndOfFrame();
                toggle.SetProperty('value', initialValue ? 'true' : 'false');
                toggle._shown = !!initialValue; // what it shows now (see showToggle)
                toggle.On('change', async (e) => {
                    // Only the saved host changes the rules (checked again after the wait: the host may have changed).
                    if (this.isSavedHost()) {
                        let val = e.detail?.value;
                        if (val === undefined) val = await toggle.GetProperty('value');
                        val = String(val).toLowerCase(); // 'true' or 'false'
                        toggle._shown = val === 'true';
                        if (this.isSavedHost() && this.gameState && this.gameState.advancedSettings &&
                            (this.gameState.advancedSettings[key] !== false) !== (val === 'true')) { // (not when it was only shown again)
                            const patch = { advancedSettings: { ...this.gameState.advancedSettings, [key]: val === 'true' } };
                            this.updateState(patch);
                        }
                    } else {
                        // Not theirs to change: put back what the table has.
                        toggle._shown = null;
                        this.showToggles();
                    }
                });
                return toggle;
            };

            this.ui.doubleToggle = await createToggle(settingsRow, "Double Down", this.gameState?.advancedSettings?.doubleDown !== false, "doubleDown");
            this.ui.splitToggle = await createToggle(settingsRow, "Split Pairs", this.gameState?.advancedSettings?.split !== false, "split");

            const dLabel = panel.CreateLabel(undefined, rootEl);
            await dLabel.Async();
            dLabel.text = "DEALER";
            dLabel.SetStyles({ color: '#fff', fontSize: '32px', fontWeight: 'bold', marginBottom: '10px', backgroundColor: 'rgba(0,0,0,0)' });
            this.ui.dealerLabel = dLabel;

            const dealerCards = panel.CreateVisualElement(rootEl);
            await dealerCards.Async();
            dealerCards.panel = panel;
            dealerCards.SetStyles({
                display: 'flex',
                flexDirection: 'row',
                justifyContent: 'center',
                width: '100%',
                height: '200px',
                marginBottom: '20px',
                backgroundColor: 'rgba(0,0,0,0)'
            });
            this.ui.dealerCards = dealerCards;

            const winnerLabel = panel.CreateLabel(undefined, rootEl);
            await winnerLabel.Async();
            winnerLabel.text = "";
            winnerLabel.SetStyles({ color: '#ffcc00', fontSize: '28px', fontWeight: 'bold', marginTop: '15px', marginBottom: '15px', backgroundColor: 'rgba(0,0,0,0)', display: 'none', textAlign: 'center' });
            this.ui.winnerLabel = winnerLabel;

            const statusLabel = panel.CreateLabel(undefined, rootEl);
            await statusLabel.Async();
            statusLabel.text = "";
            statusLabel.SetStyles({ color: '#ffcc00', fontSize: '28px', marginBottom: '15px', backgroundColor: 'rgba(0,0,0,0)', display: 'none' });
            this.ui.statusLabel = statusLabel;

            const buttonsRow = panel.CreateVisualElement(rootEl);
            await buttonsRow.Async();
            buttonsRow.SetStyles({ display: 'flex', width: '100%', flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0)' });

            const createBtn = async (parent, text, color, handler) => {
                const btn = panel.CreateButton(parent);
                await btn.Async();

                if (btn.parent && btn.parent.SetStyles) {
                    btn.parent.SetStyles({ backgroundColor: 'rgba(0,0,0,0)', backgroundImage: 'none' });
                }

                btn.text = text;
                btn.SetStyles({
                    backgroundColor: color,
                    color: 'white',
                    fontSize: '24px',
                    paddingTop: '15px',
                    paddingBottom: '15px',
                    paddingLeft: '30px',
                    paddingRight: '30px',
                    borderRadius: '8px',
                    margin: '8px',
                    borderWidth: '0px',
                    backgroundImage: 'none'
                });
                btn.OnClick(handler);
                return btn;
            };

            this.ui.joinBtn = await createBtn(buttonsRow, "JOIN", "#2e7d32", () => this.sendAction("join"));
            this.ui.startBtn = await createBtn(buttonsRow, "START", "#1565c0", () => this.sendAction("start"));
            this.ui.leaveBtn = await createBtn(buttonsRow, "LEAVE", "#c62828", () => this.sendAction("leave"));
            this.ui.addAIBtn = await createBtn(buttonsRow, "+ AI", "#6a1b9a", () => this.sendAction("add-ai"));
            this.ui.removeAIBtn = await createBtn(buttonsRow, "- AI", "#4a148c", () => this.sendAction("remove-ai"));
            this.ui.aiLevelBtn = await createBtn(buttonsRow, "AI: HARD", "#7b1fa2", () =>
                this.sendAction("set-ai-level", { level: this.gameState && this.gameState.aiLevel === 'easy' ? 'hard' : 'easy' }));
            this.ui.muteBtn = await createBtn(buttonsRow, this.isMuted ? "🔇" : "🔊", "#607D8B", () => {
                this.isMuted = !this.isMuted;
                this.ui.muteBtn.text = this.isMuted ? "🔇" : "🔊";
            });
            this.ui.claimBtn = await createBtn(buttonsRow, "CLAIM HOST", "#e69900", () => this.onHostButton(this.ui.claimBtn));

            const creditLabel = panel.CreateLabel(undefined, rootEl);
            await creditLabel.Async();
            creditLabel.text = "This game is based on previous works:\nOriginal \"Holograms Against Humanity\"\nDerogatory, falkrons, schmidtec, Shane\nPorted to new Altspace & Banter by FireRat\nBeta v0.3.2";
            creditLabel.SetStyles({ color: '#aaaaaa', fontSize: '24px', marginTop: '30px', textAlign: 'center', backgroundColor: 'rgba(0,0,0,0)' });
            this.ui.creditLabel = creditLabel;

            this.ui.centralPanel = { obj: centralObj, panel, rootEl };
        }

        // The rule switches show the table's rules, also after the host changes them.
        showToggles() {
            const rules = (this.gameState && this.gameState.advancedSettings) || {};
            for (const [toggle, on] of [[this.ui.doubleToggle, rules.doubleDown !== false], [this.ui.splitToggle, rules.split !== false]]) {
                if (!toggle || toggle._shown === on) continue;
                toggle._shown = on;
                toggle.SetProperty('value', on ? 'true' : 'false');
            }
        }

        // --- State Management ---

        // CLAIM HOST: the space owner and admins can always claim. Anyone else can claim when the host
        // has left; or, once HOST_CLAIM_COOLDOWN_MS has passed since the last host change, when they're
        // playing and the host isn't. (A host who sits out while others play also hands over on their
        // own after HOST_AWAY_MS; see hostFor.)
        // The host button: CLAIM HOST for others; for the host, GIVE UP HOST opens the host role so
        // anyone can take it at once (no cooldown), and KEEP HOST closes it again. The host keeps
        // running the game until someone takes over, so nothing stalls.
        // The saved host, not just the client hostFor elects: a newly elected client hasn't taken over
        // the role (or its open/closed setting) until it has saved itself as host.
        isSavedHost() {
            const state = this.gameState || {};
            return !!scene.localUser && state.currentHostUid !== undefined && state.currentHostUid !== null &&
                String(state.currentHostUid) === String(scene.localUser.uid);
        }
        onHostButton(button) {
            const state = this.gameState || {};
            if (this.isSavedHost()) {
                this.setHostOpen(!state.hostOpen);
            } else if (state.hostOpen || this.mayClaimHost(button)) {
                this.takeHost();
            }
            this.updateHostButton(button);
        }
        updateHostButton(button) {
            if (!button || this.culled || Date.now() < (this._hostBtnMsgUntil || 0)) return;
            const open = !!(this.gameState && this.gameState.hostOpen);
            const text = this.isSavedHost() ? (open ? "KEEP HOST" : "GIVE UP HOST") : (open ? "TAKE HOST" : "CLAIM HOST");
            if (button.text !== text) button.text = text;
        }
        takeHost() {
            this.updateState({ currentHostUid: scene.localUser.uid, ...netField('hostSince'), hostOpen: false });
        }
        setHostOpen(open) {
            this.updateState({ hostOpen: open });
        }

        mayClaimHost(button) {
            const users = scene.users || {};
            const state = this.gameState || {};
            const host = state.currentHostUid;
            const me = scene.localUser && String(scene.localUser.uid);
            if (isStaff(me) || !host || !users[host] || state.hostOpen) return true;
            const players = state.players || {};
            let reason = null;
            if (this.hostChangeAge(state, host) < HOST_CLAIM_COOLDOWN_MS) reason = "HOST JUST CHANGED";
            else if (players[host]) reason = "HOST IS PLAYING";
            else if (!players[me]) reason = "JOIN FIRST";
            if (!reason) return true;
            if (button) {
                button.text = reason;
                this._hostBtnMsgUntil = Date.now() + 2000;
                setTimeout(() => this.updateHostButton(button), 2100);
            }
            return false;
        }

        // How long ago the host changed: by internet time when hostSince was saved as one, else on this device's
        // clock from when this device saw the change (hostFor notes it every tick), as players' clocks can
        // disagree. States saved before hostSince existed fall back to when this client saw the host.
        hostChangeAge(state, host) {
            if (!state.hostSince) return this._hostWatch && this._hostWatch.uid === host ? steadyNow() - this._hostWatch.since : Infinity;
            const seen = savedAge(state, 'hostSince', `host:${host}`);
            // Saved as internet time: every device counts the same age, so it needs no fallback.
            if (netSaved(state, 'hostSince')) return seen;
            // Else from when this device first saw it (on the steady clock), also for the tenure already there when
            // this device loaded: the writer's clock can't be compared with this one.
            return seen;
        }

        isHost() {
            if (!scene || !scene.localUser) return false;
            return hostFor(this) === scene.localUser.uid;
        }

        sync() {
            if (!scene || !scene.spaceState) return;
            const raw = scene.spaceState.public[this.stateKey];
            try {
                const newState = raw ? JSON.parse(raw) : this.getDefaultState();
                for (const p of [...Object.values(newState.players || {}), ...(newState.queue || [])]) if (p) p.name = cleanName(p.name);
                // The host tenure in the first state this device reads (none, if it has no host): only that
                // one predates this device, so only it may use the writer's clock (see hostChangeAge).
                if (this._initialHostSince === undefined) this._initialHostSince = (newState && newState.currentHostUid && newState.hostSince) ? `${newState.currentHostUid}|${newState.hostSince}` : null;
                // Note when this device first saw the round start, even if it isn't drawing the table
                // (culled): a host taking over mid-round then knows how long it has been running.
                if (newState && newState.gameStarted && newState.turnStartTime) {
                    ageOf(newState.turnStartTime);
                    const c = newState.roundClock;
                    if (c && c.round === newState.roundId) ageOf(`${c.round}|${c.left}`, 'roundLeft');
                }
                // Every state seen (also while culled, or between ticks): the host's sitting-out time starts
                // again once the host has sat down or the host has changed (see hostFor).
                if (this._hostOut && newState && (String(newState.currentHostUid) !== String(this._hostOut.uid) ||
                    (newState.players && newState.players[newState.currentHostUid]))) this._hostOut = null;
                // Our own requests the host has applied are finished with: the saved table doesn't list them for
                // ever (see applyPlayerActions), so drop them now and never send them again.
                const applied = newState && newState.seenActions && newState.seenActions[scene.localUser?.uid];
                if (Array.isArray(applied) && Array.isArray(this._myActions)) this._myActions = this._myActions.filter(a => a && !applied.includes(a.id));
                if (JSON.stringify(this.gameState) !== JSON.stringify(newState)) {
                    // The first table read soon after loading holds a sound from before we arrived.
                    const hadState = this._sawTable || (this.readyTime && steadyNow() - this.readyTime > 5000);
                    const oldSound = this.gameState ? this.gameState.lastSound : null;
                    this.gameState = newState;
                    
                    if (this.gameState.lastSound && (!oldSound || this.gameState.lastSound.ts !== oldSound.ts)) {
                        if (hadState) { // not sounds from before we arrived
                            this.playSoundOnce(this.gameState.lastSound);
                        }
                    }
                    if (raw) this._sawTable = true;

                    // Populate playersInitiallyLoaded only once upon first valid state sync
                    if (Object.keys(this.playersInitiallyLoaded).length === 0) {
                        for (const playerId in this.gameState.players) {
                            this.playersInitiallyLoaded[playerId] = this.gameState.players[playerId].connected;
                        }
                    }

                    this.updateUI();
                }
            } catch (e) {
                this.log("Sync error:", e, "Raw value:", raw);
                // If it fails to parse, initialize with default to recover
                if (!this.gameState) {
                    if (this._initialHostSince === undefined) this._initialHostSince = null;
                    this.gameState = this.getDefaultState();
                    this.playersInitiallyLoaded = {}; // Clear if state is reset
                    this.updateUI();
                }
            }
        }

        getDefaultState() {
            return {
                players: {},
                protocol: PROTOCOL,
                roundId: Math.random().toString(36).slice(2, 10), // the round to come: START names it
                dealerHand: [],
                deck: [],
                gameStarted: false,
                currentPlayerId: null,
                turnStartTime: null,
                currentHostUid: null,
                winnerSummary: "",
                advancedSettings: { doubleDown: true, split: true },
                queue: [], // people waiting to sit down at the next round: [{ uid, name }]
                lastSound: null,
                history: [],
                tableId: Math.random().toString(36).slice(2, 10), // marks requests meant for this table
                seenActions: {}, // per player, the ids of requests already applied
                aiLevel: 'hard'
            };
        }

        // Milliseconds left in the round. Counted on this device's clock from when it first saw the round, and
        // never more than the host last saved (roundClock, counted from when this device first saw that), so a
        // new host or someone who arrived mid-round goes on with the time that is left, not a fresh timer.
        roundTimeLeft(state) {
            let left = TURN_DURATION - savedAge(state, 'turnStartTime');
            const c = state.roundClock;
            if (c && c.round === state.roundId && Number.isFinite(c.left)) left = Math.min(left, c.left - ageOf(`${c.round}|${c.left}`, 'roundLeft'));
            return left;
        }

        updateState(patch) {
            if (!this.gameState) return;
            Object.assign(this.gameState, patch);
            // The host saves the time left with every write in a round (see roundTimeLeft).
            if (this.gameState.gameStarted && this.isSavedHost() && this.gameState.roundId) {
                const left = Math.max(0, Math.round(this.roundTimeLeft(this.gameState)));
                this.gameState.roundClock = { round: this.gameState.roundId, left };
                ageOf(`${this.gameState.roundId}|${left}`, 'roundLeft');
            }

            // If a sound was triggered during logic, sync it
            if (this.gameState._triggerSound) {
                this.gameState.lastSound = { file: this.gameState._triggerSound, ts: Date.now() };
                delete this.gameState._triggerSound;
                // Our own echo matches what we already hold, so sync won't play it: play it here, once.
                this.playSoundOnce(this.gameState.lastSound);
            }

            this._unsaved = false;
            try {
                const saving = scene.SetPublicSpaceProps({ [this.stateKey]: JSON.stringify(this.gameState) });
                if (saving && typeof saving.catch === 'function') saving.catch(e => { this.log("Saving the table failed; trying again", e); this._unsaved = true; });
            } catch (e) { this.log("Saving the table failed; trying again", e); this._unsaved = true; }
            this.updateUI();
        }

        onSpaceStateChanged(e) {
            if (e.detail.changes.some(c => c.property === this.stateKey)) {
                this.sync();
            }
            // A player's request: the host applies it straight away rather than on the next tick.
            const prefix = this.actPrefix();
            // Only the saved host applies requests: an elected host takes over in tick(), in the same write.
            if (this.gameState && this.isSavedHost() && e.detail.changes.some(c => String(c.property).startsWith(prefix))) {
                if (this.applyPlayerActions(this.gameState)) this.updateState({});
            }
        }

        onSpaceUserLeft(e) {
            const uid = e.detail.uid;
            if (this.gameState && this.gameState.players[uid]) {
                this.log(`User ${uid} left the space. Grace period started.`);
                // Handled by host in tick
            }
        }

        // --- Game Logic ---

        // A shoe of DECKS shuffled decks, so a full table with splits can't run out.
        createDeck() {
            const deck = [];
            for (let d = 0; d < DECKS; d++) deck.push(...this.createSingleDeck());
            return this.shuffle(deck);
        }

        // Takes the next card, starting a fresh shoe if this one is empty.
        drawCard(state) {
            if (!state.deck || state.deck.length === 0) state.deck = this.createDeck();
            return state.deck.pop();
        }

        createSingleDeck() {
            const suits = ['hearts', 'diamonds', 'clubs', 'spades'];
            const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
            const deck = [];
            for (const suit of suits) {
                for (const rank of ranks) {
                    let val = parseInt(rank);
                    if (['J', 'Q', 'K'].includes(rank)) val = 10;
                    if (rank === 'A') val = [1, 11];
                    deck.push({ suit, rank, val, id: Math.random().toString(36).substr(2, 9) });
                }
            }
            return deck;
        }

        shuffle(array) {
            for (let i = array.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [array[i], array[j]] = [array[j], array[i]];
            }
            return array;
        }

        calculateHandValue(hand) {
            let total = 0;
            let aces = 0;
            for (const card of hand) {
                if (card.rank === 'A') {
                    aces++;
                } else {
                    total += card.val;
                }
            }
            // Every ace counts 1, and one of them 11 if that doesn't bust (A+A+K is 12, not 22).
            total += aces;
            if (aces > 0 && total + 10 <= 21) total += 10;
            return total;
        }

        // --- Actions ---

        // The start of every player's request key. Space keys are kept short (at most 64 characters, uid included):
        // a long instance name is shortened to a hash of it, the same on every device.
        actPrefix() {
            const p = `${this.stateKey}_act_`;
            if (p.length <= 24) return p;
            let h = 2166136261;
            for (let i = 0; i < this.stateKey.length; i++) { h ^= this.stateKey.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
            return `bj${h.toString(36)}_act_`;
        }

        actionKey(uid) {
            return `${this.actPrefix()}${uid}`;
        }

        // Puts a request in our own key for the host to apply (see the note at the top).
        async sendAction(type, data = {}) {
            if (!scene || !scene.spaceState || !scene.localUser) return;
            const uid = scene.localUser.uid;
            const key = this.actionKey(uid);
            if (!this._myActions) {
                // Carry on from what is already in our key (from before a reload)
                try {
                    const saved = JSON.parse(scene.spaceState.public[key] || '{}');
                    this._myActions = saved && saved.kind === ACTION_KIND && Array.isArray(saved.actions) ? saved.actions : [];
                } catch (e) { this._myActions = []; }
            }
            if (!Array.isArray(this._myActions)) this._myActions = [];
            // Requests the host has applied can go; the rest stay until it has.
            const applied = (this.gameState && this.gameState.seenActions && this.gameState.seenActions[uid]) || [];
            this._myActions = this._myActions.filter(a => a && !applied.includes(a.id));
            if (this._myActions.length >= ACTION_KEEP) {
                this.log("Earlier moves are still waiting for the host; this one was not sent.");
                if (this.ui && this.ui.statusLabel) {
                    this.ui.statusLabel.text = "Your earlier moves are still on their way to the host...";
                    this.ui.statusLabel.SetStyles({ display: 'flex', color: '#ffcc00' });
                }
                return;
            }
            const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            // The table this request is for: only once the host has saved one (before that, any table).
            const saved = this.savedTable();
            const table = saved ? saved.tableId : undefined;
            const me = this.gameState && this.gameState.players[uid];
            if (HAND_ACTIONS.includes(type) && me) data = { ...data, hand: me.activeHandIndex || 1, rev: me.handRev || 0 };
            // Moves in a round name the round, so one pressed just as a round ended can't land in the next.
            const round = ROUND_ACTIONS.includes(type) && this.gameState ? this.gameState.roundId : undefined;
            const action = { id, type, data, table, round };
            this._myActions = [...this._myActions, action];
            try {
                await scene.SetPublicSpaceProps({ [key]: JSON.stringify({ kind: ACTION_KIND, actions: this._myActions }) });
            } catch (e) {
                // Not sent: take it back so it doesn't hold a place, and say so.
                this._myActions = this._myActions.filter(a => a !== action);
                this.log("Sending a move failed:", e);
                if (this.ui && this.ui.statusLabel) {
                    this.ui.statusLabel.text = "That didn't go through. Try again";
                    this.ui.statusLabel.SetStyles({ display: 'flex', color: '#ffcc00' });
                }
            }
        }

        // Host: applies every player's requests that haven't been applied yet. True if any were.
        applyPlayerActions(state) {
            if (!scene || !scene.spaceState || !state.tableId) return false;
            const prefix = this.actPrefix();
            if (!state.seenActions || typeof state.seenActions !== 'object' || Array.isArray(state.seenActions)) state.seenActions = {};
            let changed = false;
            const listed = new Map(); // per player, the ids still in their key
            for (const [key, raw] of Object.entries(scene.spaceState.public || {})) {
                if (!key.startsWith(prefix) || !raw) continue;
                const uid = key.slice(prefix.length);
                if (!uid || uid in Object.prototype) continue; // not a player id (e.g. "__proto__")
                let list;
                try {
                    const saved = JSON.parse(raw);
                    if (!saved || saved.kind !== ACTION_KIND || !Array.isArray(saved.actions)) continue;
                    list = saved.actions;
                } catch (e) { continue; }
                const seen = Array.isArray(state.seenActions[uid]) ? state.seenActions[uid] : [];
                for (const a of list) {
                    if (!a || seen.includes(a.id)) continue;
                    if (typeof a.type !== 'string') continue; // not a request (only this entry is skipped)
                    seen.push(a.id);
                    // Requests made at an earlier table (before the state was cleared) are ignored.
                    // A move made for another round (one that has ended) is dropped too.
                    const staleRound = ROUND_ACTIONS.includes(a.type) && a.round !== state.roundId; // also one naming no round
                    // A move for the other hand of a split (the first one finished meanwhile) is dropped too.
                    const p = state.players[uid];
                    // So is one pressed before a split was applied (the hands it was for have been dealt again).
                    const staleHand = HAND_ACTIONS.includes(a.type) && p && a.data && ((a.data.hand !== undefined && a.data.hand !== (p.activeHandIndex || 1)) ||
                        (a.data.rev !== undefined && a.data.rev !== (p.handRev || 0)));
                    if ((!a.table || a.table === state.tableId) && !staleRound && !staleHand) this.handleAction(state, uid, a.type, a.data || {});
                    changed = true;
                }
                state.seenActions[uid] = seen.slice(-ACTION_KEEP * 2);
                listed.set(uid, list.map(a => a && a.id));
            }
            // The table is one saved value of at most 16 KB, so it can't remember everyone who ever played. For
            // anyone not at the table, only the requests still in their key need remembering (the rest can't come
            // back), and nothing once their key is empty (see forgetGonePlayers).
            for (const uid of Object.keys(state.seenActions)) {
                if (state.players[uid]) continue;
                const ids = listed.get(uid) || [];
                const seen = Array.isArray(state.seenActions[uid]) ? state.seenActions[uid].filter(id => ids.includes(id)) : [];
                if (seen.length) state.seenActions[uid] = seen;
                else delete state.seenActions[uid];
            }
            return changed;
        }

        // Host: empties the request keys of players who left the space a while ago. Every request in them has been
        // applied, and once a key is empty the table can forget its player.
        forgetGonePlayers(state) {
            if (!this._goneSince) this._goneSince = new Map();
            const patch = {};
            for (const [uid, ids] of Object.entries(state.seenActions || {})) {
                if (scene.users[uid] || uid === scene.localUser.uid || state.players[uid] || (state.queue || []).some(q => q.uid === uid)) {
                    this._goneSince.delete(uid);
                    continue;
                }
                if (!this._goneSince.has(uid)) this._goneSince.set(uid, steadyNow());
                if (steadyNow() - this._goneSince.get(uid) < ACTION_FORGET_MS) continue;
                this._goneSince.delete(uid); // tried again after another wait if the key isn't emptied
                const key = this.actionKey(uid);
                try {
                    // Not if it holds a request that hasn't been applied (they are just coming back).
                    const saved = JSON.parse((scene.spaceState.public || {})[key] || '{}');
                    if (Array.isArray(saved.actions) && saved.actions.every(a => !a || ids.includes(a.id))) patch[key] = JSON.stringify({ kind: ACTION_KIND, actions: [] });
                } catch (e) { /* not a request list */ }
            }
            if (!Object.keys(patch).length) return;
            try {
                const saving = scene.SetPublicSpaceProps(patch);
                if (saving && typeof saving.catch === 'function') saving.catch(e => this.log("Emptying old request keys failed", e));
            } catch (e) { this.log("Emptying old request keys failed", e); }
        }

        handleAction(state, senderUid, type, data) {
            this.log(`Handling action: ${type} from ${senderUid}`);
            const player = state.players[senderUid];

            if (type === "join") {
                if (!state.queue) state.queue = [];
                const queued = state.queue.some(q => q.uid === senderUid);
                if (!player && !queued) {
                    if (state.gameStarted) {
                        // A round is being played: wait in the queue and sit down when it ends.
                        const aiSeat = Object.keys(state.players).find(isAIId);
                        if (Object.keys(state.players).length + state.queue.length < MAX_PLAYERS) {
                            state.queue.push({ uid: senderUid, name: cleanName(scene.users[senderUid]?.name) });
                            this.playSound(state, "join");
                        } else if (aiSeat) {
                            this.joinAtAISeat(state, aiSeat, senderUid);
                        }
                    } else if (this.seatPlayer(state, senderUid)) {
                        this.playSound(state, "join");
                    } else {
                        const aiSeat = Object.keys(state.players).find(isAIId);
                        if (aiSeat) this.joinAtAISeat(state, aiSeat, senderUid);
                    }
                }
            } else if (type === "add-ai") {
                if (senderUid === state.currentHostUid && !state.gameStarted) {
                    const taken = new Set(Object.values(state.players).map(p => p.name));
                    let n = 1;
                    while (taken.has(`AI ${n}`)) n++;
                    const id = AI_PREFIX + Math.random().toString(36).slice(2, 8);
                    if (this.seatPlayer(state, id, `AI ${n}`)) {
                        state.players[id].ai = true;
                        this.playSound(state, "join");
                    }
                }
            } else if (type === "remove-ai") {
                const ais = Object.keys(state.players).filter(isAIId);
                if (senderUid === state.currentHostUid && !state.gameStarted && ais.length) this.handleAction(state, ais[ais.length - 1], "leave", {});
            } else if (type === "set-ai-level") {
                if (senderUid === state.currentHostUid && !state.gameStarted && ['easy', 'hard'].includes(data.level)) state.aiLevel = data.level;
            } else if (type === "adjust-bet" && player) {
                // Only the bet buttons' steps.
                if (!state.gameStarted && [-50, -10, 10, 50].includes(data.amount)) {
                    player.bet = this.betFor(player, (player.bet || MIN_BET) + data.amount);
                    this.playSound(state, "chips");
                }
            } else if (type === "start") {
                if (senderUid !== state.currentHostUid) return; // only the host deals
                if (!state.gameStarted) this.seatQueue(state); // anyone still waiting plays this round
                if (!state.gameStarted && Object.keys(state.players).length >= MIN_PLAYERS) {
                    state.winnerSummary = "";
                    // The shoe carries on from the last round; shuffling what is left keeps the cards' order,
                    // which everyone can read in the saved state, from telling the next deal before bets are set.
                    if (state.deck && state.deck.length) this.shuffle(state.deck);
                    state.dealerHand = [this.drawCard(state), this.drawCard(state)];
                    for (const pid in state.players) {
                        const p = state.players[pid];
                        if (!(p.chips > 0)) p.chips = START_CHIPS;
                        if (isAIId(pid)) p.bet = [10, 20, 30, 50, 100][Math.floor(Math.random() * 5)];
                        delete p._aiStop; // the easy AI picks a new total to stop at each round
                        p.bet = this.betFor(p, p.bet);
                        
                        p.chips -= p.bet;
                        
                        p.hand = [this.drawCard(state), this.drawCard(state)];
                        p.splitHand = null;
                        p.activeHandIndex = 1;
                        p.status = 'playing';
                        p.actedThisRound = false;
                        delete p.result;
                        delete p.splitResult;
                        delete p.doubled;
                        delete p.splitDoubled;
                    }
                    state.gameStarted = true;
                    state.roundId = Math.random().toString(36).slice(2, 10);
                    state.currentPlayerId = null; // everyone plays at once
                    setNetTime(state, 'turnStartTime'); // the round's timer
                    state.roundClock = null; // time left, as the host last saved it (see roundTimeLeft)
                    this.playSound(state, "start");
                    // The dealer checks for blackjack first: if they have one, the round is settled at
                    // once (nobody can double or split into it). A player dealt a blackjack has nothing
                    // to decide, so they stand straight away.
                    const dealerBJ = this.isBlackjack(state.dealerHand);
                    for (const pid in state.players) {
                        const p = state.players[pid];
                        if (dealerBJ || this.isBlackjack(p.hand)) {
                            p.status = 'stand';
                            p.idleRounds = 0; // nothing to decide this round: it doesn't count as idle
                        }
                    }
                    this.checkRoundEnd(state);
                }
            } else if (type === "leave") {
                if (state.queue) state.queue = state.queue.filter(q => q.uid !== senderUid);
                if (player) {
                    // Remove them first, so they aren't paid out if they were the last to play; then the
                    // turn goes to whoever sat after them.
                    delete state.players[senderUid];
                    if (data.playSound !== false) { // Only play sound if explicitly not false
                        this.playSound(state, "leave");
                    }
                    this.checkRoundEnd(state); // they may have been the last one still playing
                }
            } else if (player && type === "hit") {
                if (state.gameStarted && player.status === 'playing') {
                    player.actedThisRound = true;
                    player.idleRounds = 0;
                    const activeHand = player.activeHandIndex === 2 ? player.splitHand : player.hand;
                    activeHand.push(this.drawCard(state));
                    this.playSound(state, "deal");
                    if (this.calculateHandValue(activeHand) > 21) {
                        this.playSound(state, "bust");
                        if (player.activeHandIndex === 1 && player.splitHand) {
                            player.activeHandIndex = 2;
                        } else {
                            player.status = player.splitHand ? 'stand' : 'bust'; // If busted on second hand, overall state is 'stand' for resolution
                            this.checkRoundEnd(state);
                        }
                    }
                }
            } else if (player && type === "stand") {
                if (state.gameStarted && player.status === 'playing') {
                    player.actedThisRound = true;
                    player.idleRounds = 0;
                    this.playSound(state, "knock");
                    if (player.activeHandIndex === 1 && player.splitHand) {
                        player.activeHandIndex = 2;
                    } else {
                        player.status = 'stand';
                        this.checkRoundEnd(state);
                    }
                }
            } else if (player && type === "double-down") {
                if (state.advancedSettings.doubleDown && state.gameStarted && player.status === 'playing') {
                    const activeHand = player.activeHandIndex === 2 ? player.splitHand : player.hand;
                    if (activeHand.length === 2 && player.chips >= player.bet) {
                        player.actedThisRound = true;
                        player.idleRounds = 0;
                        player.chips -= player.bet;
                        activeHand.push(this.drawCard(state));
                        this.playSound(state, "deal");
                        
                        if (player.activeHandIndex === 2) {
                            player.splitDoubled = true;
                        } else {
                            player.doubled = true;
                        }

                        if (player.activeHandIndex === 1 && player.splitHand) {
                            player.activeHandIndex = 2;
                        } else {
                            player.status = 'stand';
                            this.checkRoundEnd(state);
                        }
                    }
                }
            } else if (player && type === "split") {
                if (state.advancedSettings.split && state.gameStarted && player.status === 'playing') {
                    if (player.hand.length === 2 && player.hand[0].rank === player.hand[1].rank && !player.splitHand && player.chips >= player.bet) {
                        player.actedThisRound = true;
                        player.idleRounds = 0;
                        player.chips -= player.bet;
                        player.handRev = (player.handRev || 0) + 1; // moves pressed before this split are dropped
                        player.splitHand = [player.hand.pop()];
                        player.hand.push(this.drawCard(state));
                        player.splitHand.push(this.drawCard(state));
                        player.activeHandIndex = 1;
                        this.playSound(state, "deal");
                    }
                }
            }

            return state;
        }

        // The bet a player can make: at least MIN_BET, at most their chips. Someone with none left gets
        // START_CHIPS at the next deal, so they bet from those.
        betFor(player, bet) {
            return Math.min(Math.max(MIN_BET, bet || 0), player.chips > 0 ? player.chips : START_CHIPS);
        }

        // Gives a seat to a player. Returns false if the table is full.
        seatPlayer(state, uid, name) {
            if (state.players[uid] || Object.keys(state.players).length >= MAX_PLAYERS) return false;
            const pos = [0, 1, 2, 3, 4, 5, 6].find(p => !Object.values(state.players).some(pl => pl.position === p));
            state.players[uid] = { uid, name: cleanName(name || scene.users[uid]?.name), position: pos, hand: [], status: 'waiting', trophies: 0, connected: true, disconnectTime: 0, chips: START_CHIPS, bet: MIN_BET };
            return true;
        }

        // The table is full and someone joins: whoever has been waiting in the queue longest gets the AI's
        // seat, and the newcomer queues; with nobody waiting they get it themselves.
        joinAtAISeat(state, aiId, uid) {
            const waiting = (state.queue || []).find(q => scene.users[q.uid] && !state.players[q.uid]);
            if (!waiting) return this.takeAISeat(state, aiId, uid);
            if (!this.takeAISeat(state, aiId, waiting.uid)) return false;
            state.queue = [...state.queue.filter(q => q !== waiting), { uid, name: cleanName(scene.users[uid]?.name) }];
            return true;
        }

        // A person takes over an AI's seat: its place, and its hand if a round is on.
        takeAISeat(state, aiId, uid) {
            // Not for someone who has left the space meanwhile (the AI would be gone for nobody).
            if (!scene.users[uid] && !(scene.localUser && String(scene.localUser.uid) === String(uid))) return false;
            const ai = state.players[aiId];
            delete state.players[aiId];
            // Keeps the AI's hand and bet; the person's own time-out count starts afresh.
            // A new hand revision: a move this person pressed for a seat they had before (e.g. through another
            // copy of the game, before leaving it) isn't taken for this hand.
            const handRev = (ai.handRev || 0) + 1 + 10 * Math.floor(Math.random() * 1e6);
            state.players[uid] = { ...ai, uid, name: cleanName(scene.users[uid]?.name), trophies: 0, connected: true, disconnectTime: 0, actedThisRound: false, idleRounds: 0, handRev };
            delete state.players[uid].ai;
            this.playSound(state, "join");
            return true;
        }

        // After a round, everyone in the queue who is still in the space sits down.
        seatQueue(state) {
            const queue = state.queue || [];
            state.queue = [];
            for (const q of queue) {
                if (!scene.users[q.uid]) continue; // left while waiting
                if (!this.seatPlayer(state, q.uid)) state.queue.push(q); // table full: keep waiting
            }
        }

        // Once nobody is still playing, the dealer plays and the round is settled.
        checkRoundEnd(state) {
            if (!state.gameStarted) return;
            if (Object.values(state.players).some(p => p.status === 'playing')) return;
            state.currentPlayerId = "dealer";
            this.resolveDealer(state);
        }

        isBlackjack(hand) {
            return !!hand && hand.length === 2 && this.calculateHandValue(hand) === 21;
        }

        resolveDealer(state) {
            // The dealer only draws if someone still has a hand that hasn't bust.
            const live = Object.values(state.players).some(p =>
                (p.hand && p.hand.length && this.calculateHandValue(p.hand) <= 21) ||
                (p.splitHand && this.calculateHandValue(p.splitHand) <= 21));
            while (live && this.calculateHandValue(state.dealerHand) < 17) {
                state.dealerHand.push(this.drawCard(state));
            }
            state.gameStarted = false;
            state.currentPlayerId = null;
            const dealerVal = this.calculateHandValue(state.dealerHand);
            const dealerBJ = this.isBlackjack(state.dealerHand);
            const winners = [];
            const results = [];

            // A blackjack (two-card 21) beats any other 21, and loses to nothing but a dealer blackjack.
            // A 21 on a split hand is a plain 21, not a blackjack: it pays 1:1 (standard rules).
            const evaluateHand = (handVal, dealerV, isBlackjack) => {
                if (handVal > 21) return 'BUST';
                if (isBlackjack && dealerBJ) return 'PUSH';
                if (isBlackjack) return 'BLACKJACK';
                if (dealerBJ) return 'LOSE';
                if (dealerV > 21 || handVal > dealerV) return 'WIN';
                if (handVal === dealerV) return 'PUSH';
                return 'LOSE';
            };

            for (const pid in state.players) {
                const p = state.players[pid];
                
                // Evaluate Main Hand
                const playerVal = this.calculateHandValue(p.hand);
                const isBj = p.hand.length === 2 && playerVal === 21 && !p.splitHand;
                p.result = evaluateHand(playerVal, dealerVal, isBj);
                
                let totalWins = 0;
                let totalChipsWon = 0;
                
                const processPayout = (res, doubled) => {
                    const betAmount = doubled ? p.bet * 2 : p.bet;
                    if (res === 'BLACKJACK') {
                        totalWins++;
                        totalChipsWon += betAmount + Math.ceil(betAmount * 1.5); // 3:2, rounded up to whole chips
                    } else if (res === 'WIN') {
                        totalWins += doubled ? 2 : 1;
                        totalChipsWon += betAmount * 2; // 1:1
                    } else if (res === 'PUSH') {
                        totalChipsWon += betAmount; // Return bet
                    }
                };
                
                processPayout(p.result, p.doubled);
                results.push(p.result);

                // Evaluate Split Hand
                if (p.splitHand) {
                    const splitVal = this.calculateHandValue(p.splitHand);
                    p.splitResult = evaluateHand(splitVal, dealerVal, false);
                    processPayout(p.splitResult, p.splitDoubled);
                    results.push(p.splitResult);
                }

                if (totalChipsWon > 0) {
                    p.chips += totalChipsWon;
                }

                if (totalWins > 0) {
                    p.trophies = (p.trophies || 0) + totalWins;
                    const name = cleanName(p.name || scene.users[pid]?.name);
                    winners.push(`${name} (+${totalChipsWon} 🪙)`);
                }
            }
            if (winners.length > 0) {
                state.winnerSummary = "WINNERS: " + winners.join(", ");
                this.playSound(state, "win");
            } else if (results.length && results.every(r => r === 'PUSH')) {
                state.winnerSummary = "PUSH";
            } else if (dealerVal <= 21) {
                state.winnerSummary = `DEALER WINS (${dealerVal})`;
                this.playSound(state, "lose");
            } else {
                state.winnerSummary = "EVERYONE WINS! (Dealer Bust)";
                this.playSound(state, "win");
            }

            // The round is over: people waiting in the queue sit down for the next one.
            this.seatQueue(state);
        }

        // Host: plays the AI players' hands, each move a second or two after the last.
        driveAI(state) {
            if (!state.gameStarted) { this._aiNext = {}; return false; }
            if (!this._aiNext) this._aiNext = {};
            const up = state.dealerHand && state.dealerHand[0];
            const upVal = !up ? 10 : up.rank === 'A' ? 11 : ['J', 'Q', 'K'].includes(up.rank) ? 10 : parseInt(up.rank, 10);
            let changed = false;
            for (const [uid, p] of Object.entries(state.players)) {
                if (!isAIId(uid) || p.status !== 'playing') continue;
                const now = steadyNow(); // (local delay only)
                if (!this._aiNext[uid]) this._aiNext[uid] = now + 1000 + Math.random() * 1500;
                if (now < this._aiNext[uid]) continue;
                this._aiNext[uid] = now + 1000 + Math.random() * 1000;
                const move = this.aiMove(state, p, upVal);
                this.handleAction(state, uid, move, {});
                changed = true;
            }
            return changed;
        }

        // The AI's choice for its active hand: "hit", "stand", "double-down" or "split".
        aiMove(state, p, up) {
            const hand = p.activeHandIndex === 2 ? (p.splitHand || []) : p.hand;
            const total = this.calculateHandValue(hand);
            if (state.aiLevel === 'easy') {
                if (!p._aiStop) p._aiStop = 15 + Math.floor(Math.random() * 3);
                return total < p._aiStop ? "hit" : "stand";
            }
            const rules = state.advancedSettings || {};
            const two = hand.length === 2;
            const canDouble = two && rules.doubleDown && p.chips >= p.bet;
            // Pairs: always split aces and eights; nines against 2-6 and 8-9; sevens, sixes,
            // threes and twos against a low card
            if (two && rules.split && !p.splitHand && hand[0].rank === hand[1].rank && p.chips >= p.bet) {
                const r = hand[0].rank;
                if (r === 'A' || r === '8') return "split";
                if (r === '9' && up !== 7 && up < 10) return "split";
                if ((r === '7' || r === '3' || r === '2') && up <= 7) return "split";
                if (r === '6' && up <= 6) return "split";
            }
            // Soft totals (an ace counted as 11)
            const hardTotal = hand.reduce((t, c) => t + (c.rank === 'A' ? 1 : ['J', 'Q', 'K'].includes(c.rank) ? 10 : parseInt(c.rank, 10)), 0);
            const soft = hand.some(c => c.rank === 'A') && hardTotal + 10 === total;
            if (soft) {
                if (total >= 19) return "stand";
                if (total === 18) return (canDouble && up >= 3 && up <= 6) ? "double-down" : (up >= 9 ? "hit" : "stand");
                return (canDouble && up >= 4 && up <= 6) ? "double-down" : "hit";
            }
            if (total >= 17) return "stand";
            if (total >= 13) return up <= 6 ? "stand" : "hit";
            if (total === 12) return (up >= 4 && up <= 6) ? "stand" : "hit";
            if (total === 11) return canDouble ? "double-down" : "hit";
            if (total === 10) return (canDouble && up <= 9) ? "double-down" : "hit";
            if (total === 9) return (canDouble && up >= 3 && up <= 6) ? "double-down" : "hit";
            return "hit";
        }

        // The table as saved, or null if it is missing, isn't valid JSON or has no tableId yet.
        savedTable() {
            const raw = scene.spaceState && scene.spaceState.public[this.stateKey];
            if (!raw) return null;
            try { const t = JSON.parse(raw); return t && t.tableId ? t : null; } catch (e) { return null; }
        }

        // True when a host who is here runs an older script (see PROTOCOL): it won't see our requests.
        olderHostRunning() {
            const t = this.savedTable() || (scene.spaceState && scene.spaceState.public[this.stateKey] ? this.gameState : null);
            const host = t && t.currentHostUid;
            if (!host || !scene.localUser || String(host) === String(scene.localUser.uid)) return false;
            return (t.protocol !== PROTOCOL || String(t.protocolHost) !== String(host)) && !!(scene.users || {})[host];
        }

        tick() {
            if (!this.gameState || !scene.localUser) return;
            if (this.isHost()) {
                let changed = false;
                // We're running this, so we're the host (see hostFor). Save it if the old host left.
                if (this.gameState.currentHostUid !== scene.localUser.uid) {
                    this.log(`Taking over as host from ${this.gameState.currentHostUid || 'nobody'}.`);
                    this.gameState.currentHostUid = scene.localUser.uid;
                    setNetTime(this.gameState, 'hostSince');
                    this.gameState.hostOpen = false;
                    changed = true;
                }
                const now = Date.now();
                
                // Disconnect logic
                if (this.gameState.players) {
                    const playerUids = Object.keys(this.gameState.players);
                    for (const uid of playerUids) {
                        const p = this.gameState.players[uid];
                        if (!p || isAIId(uid)) continue; // AI players never disconnect
                        const isConnected = !!scene.users[uid];
                        
                        if (p.connected !== isConnected) {
                            p.connected = isConnected;
                            setNetTime(p, 'disconnectTime', isConnected ? 0 : netNow());
                            changed = true;
                        }
                        
                        if (!isConnected && p.disconnectTime > 0 && (savedAge(p, 'disconnectTime') > DISCONNECT_TIMEOUT_MS)) {
                            this.log(`Kicking ${uid} for disconnect.`);
                            // Determine if sound should be played:
                            // Play sound if the player was NOT disconnected when the state was initially loaded.
                            const wasInitiallyConnected = this.playersInitiallyLoaded.hasOwnProperty(uid) && this.playersInitiallyLoaded[uid];
                            const playSound = wasInitiallyConnected; // If they were connected initially, and now disconnected, play sound
                            this.handleAction(this.gameState, uid, "leave", { playSound: playSound });
                            changed = true;
                        }
                    }
                }

                // The state may not exist yet: write it, so requests have a table to go to.
                if (!this.gameState.tableId) this.gameState.tableId = Math.random().toString(36).slice(2, 10);
                // Every table has a round marker, so a move or START always names the round it was for.
                if (!this.gameState.roundId) { this.gameState.roundId = Math.random().toString(36).slice(2, 10); changed = true; }
                // A save that failed is made again (the requests it applied are already marked as applied).
                if (this._unsaved) { this._unsaved = false; changed = true; }
                // In a round, the time left is saved every 10 s (see roundTimeLeft).
                const rc = this.gameState.roundClock;
                if (this.gameState.gameStarted && (!rc || rc.round !== this.gameState.roundId || ageOf(`${rc.round}|${rc.left}`, 'roundLeft') >= 10000)) changed = true;
                if (!this.savedTable()) changed = true;
                // Advertise that this host reads request keys (an older host keeps the field but not the uid).
                if (this.gameState.protocol !== PROTOCOL || this.gameState.protocolHost !== this.gameState.currentHostUid) {
                    this.gameState.protocol = PROTOCOL;
                    this.gameState.protocolHost = this.gameState.currentHostUid;
                    changed = true;
                }
                if (this.applyPlayerActions(this.gameState)) changed = true;
                this.forgetGonePlayers(this.gameState);
                if (this.driveAI(this.gameState)) changed = true;

                if (this.gameState.gameStarted && this.roundTimeLeft(this.gameState) <= 0) {
                    // Out of time: anyone still playing stands. Someone who let the clock run out
                    // twice in a row without touching their hand is taken off the table (they can join again).
                    for (const [uid, p] of Object.entries(this.gameState.players)) {
                        if (p.status !== 'playing') continue;
                        p.idleRounds = p.actedThisRound ? 0 : (p.idleRounds || 0) + 1;
                        if (p.idleRounds >= 2) {
                            this.log(`Removing ${uid}: out of time twice.`);
                            this.handleAction(this.gameState, uid, "leave", { playSound: true });
                        } else {
                            p.status = 'stand';
                        }
                    }
                    this.checkRoundEnd(this.gameState);
                    changed = true;
                } else if (this.gameState.gameStarted) {
                    for (const p of Object.values(this.gameState.players)) if (p.actedThisRound) p.idleRounds = 0;
                }
                
                // Safety net: nobody should be waiting in the queue between rounds. Every client
                // writes the whole state, so a write from an older copy can put the queue back after
                // the end of the round seated it.
                if (!this.gameState.gameStarted && (this.gameState.queue || []).length > 0) {
                    const before = JSON.stringify([this.gameState.queue, Object.keys(this.gameState.players)]);
                    this.seatQueue(this.gameState);
                    if (JSON.stringify([this.gameState.queue, Object.keys(this.gameState.players)]) !== before) changed = true;
                }

                if (changed) {
                    this.updateState({});
                }
            }

            this.updateTimerDisplay();

            // A new host needs a moment to mark the table as theirs: only a mismatch that lasts is an older script.
            const old = this.olderHostRunning();
            this._olderTicks = old ? (this._olderTicks || 0) + 1 : 0;
            const show = this._olderTicks >= 4;
            if (show !== !!this._olderHost) { this._olderHost = show; this.updateUI(); }
        }

        updateTimerDisplay() {
            if (this.culled) return;
            if (!this.gameState || !this.gameState.players) return;

            for (let i = 0; i < MAX_PLAYERS; i++) {
                const slice = this.ui.slices[i];
                const player = Object.values(this.gameState.players).find(p => p.position === i);
                if (!slice || !player) {
                    if (slice) slice.timerText.text = "";
                    continue;
                }

                const pid = player.uid;
                const isMyTurn = this.gameState.gameStarted && player.status === 'playing'; // still playing this round

                if (isMyTurn && this.gameState.turnStartTime && this.gameState.gameStarted) {
                    const timeLeft = Math.max(0, Math.ceil(this.roundTimeLeft(this.gameState) / 1000));
                    slice.timerText.text = `(${timeLeft}s)`;
                } else {
                    slice.timerText.text = "";
                }
            }
        }

        // --- UI Updates ---

        updateUI() {
            this.updateHostButton(this.ui.claimBtn);
            if (this.culled) return;
            if (!this.gameState) return;

            this.showToggles();
            // Watchers see how the round ended for a while, then the credits again.
            if (this.gameState.gameStarted) this._roundSeen = true;
            else if (this._roundSeen) {
                this._roundSeen = false;
                this._resultUntil = steadyNow() + 10000;
                setTimeout(() => this.updateUI(), 10100);
            }
            const showResult = steadyNow() < (this._resultUntil || 0) && this.gameState.dealerHand.length > 0;

            // Update Central Hub
            const isPlayer = !!this.gameState.players[scene.localUser.uid];
            const numPlayers = Object.keys(this.gameState.players).length;
            const queue = this.gameState.queue || [];
            const isQueued = queue.some(q => q.uid === scene.localUser.uid);

            if (!this.gameState.gameStarted) {
                if (this.ui.settingsRow) this.ui.settingsRow.SetStyles({ display: 'flex' });
                if (this.ui.creditLabel) this.ui.creditLabel.SetStyles({ display: isPlayer || showResult ? 'none' : 'flex' });
                if (this.gameState.winnerSummary) {
                    this.ui.winnerLabel.text = this.gameState.winnerSummary;
                    this.ui.winnerLabel.SetStyles({ display: 'flex' });
                } else {
                    this.ui.winnerLabel.SetStyles({ display: 'none' });
                }

                this.ui.statusLabel.text = `Players: ${numPlayers}/${MAX_PLAYERS}`;
                this.ui.statusLabel.SetStyles({ display: 'flex', color: numPlayers >= MIN_PLAYERS ? '#4CAF50' : '#ffcc00' });
                this.ui.startBtn.SetStyles({ display: (this.isSavedHost() && numPlayers >= MIN_PLAYERS) ? 'flex' : 'none' });
            } else {
                if (this.ui.settingsRow) this.ui.settingsRow.SetStyles({ display: 'none' });
                if (this.ui.creditLabel) this.ui.creditLabel.SetStyles({ display: 'none' });
                this.ui.winnerLabel.SetStyles({ display: 'none' });
                this.ui.startBtn.SetStyles({ display: 'none' });
                if (queue.length > 0) {
                    this.ui.statusLabel.text = `Joining next round: ${queue.map(q => q.name).join(", ")}`;
                    this.ui.statusLabel.SetStyles({ display: 'flex', color: '#ffcc00' });
                } else {
                    this.ui.statusLabel.SetStyles({ display: 'none' });
                }
            }

            // Update Dealer UI (Now in Central Hub)
            if (!this.gameState.gameStarted && !isPlayer && !showResult) {
                if (this.ui.dealerLabel) this.ui.dealerLabel.SetStyles({ display: 'none' });
                if (this.ui.dealerCards) this.ui.dealerCards.SetStyles({ display: 'none' });
            } else {
                if (this.ui.dealerLabel) this.ui.dealerLabel.SetStyles({ display: 'flex' });
                if (this.ui.dealerCards) this.ui.dealerCards.SetStyles({ display: 'flex' });
                this.renderHand(this.ui.dealerCards, this.gameState.dealerHand, !this.gameState.gameStarted && this.gameState.dealerHand.length > 0);
            }

            // During a round, JOIN puts you in the queue for the next one.
            const hasRoom = numPlayers + queue.length < MAX_PLAYERS;
            const numAI = Object.keys(this.gameState.players).filter(isAIId).length;
            const takesAISeat = !hasRoom && numAI > 0; // a full table with an AI: joining takes its seat now
            this.ui.joinBtn.text = this.gameState.gameStarted && !takesAISeat ? "JOIN NEXT ROUND" : "JOIN";
            this.ui.joinBtn.SetStyles({ display: (!isPlayer && !isQueued && (hasRoom || takesAISeat)) ? 'flex' : 'none' });
            const hostBetween = this.isSavedHost() && !this.gameState.gameStarted; // START and AI requests are applied only for the saved host
            this.ui.addAIBtn.SetStyles({ display: hostBetween && hasRoom ? 'flex' : 'none' });
            this.ui.removeAIBtn.SetStyles({ display: hostBetween && numAI > 0 ? 'flex' : 'none' });
            this.ui.aiLevelBtn.text = this.gameState.aiLevel === 'easy' ? "AI: EASY" : "AI: HARD";
            this.ui.aiLevelBtn.SetStyles({ display: hostBetween && numAI > 0 ? 'flex' : 'none' });
            this.ui.leaveBtn.text = isQueued ? "LEAVE QUEUE" : "LEAVE";
            this.ui.leaveBtn.SetStyles({ display: (isPlayer || isQueued) ? 'flex' : 'none' });
            this.ui.claimBtn.SetStyles({ display: 'flex' }); // CLAIM/TAKE HOST for others, GIVE UP/KEEP HOST for the host
            if (this._olderHost) {
                this.ui.statusLabel.text = "This table runs an older version: everyone needs to rejoin";
                this.ui.statusLabel.SetStyles({ display: 'flex', color: '#ff7043' });
            }

            // Update Slices
            for (let i = 0; i < MAX_PLAYERS; i++) {
                const slice = this.ui.slices[i];
                const player = Object.values(this.gameState.players).find(p => p.position === i);
                const pid = player ? player.uid : null;

                if (!player) {
                    slice.sRoot.SetStyles({ display: 'none' });
                    this.showHandPanel(slice, i, false);
                    if (slice.wedgeMat) slice.wedgeMat.color = new BS.Vector4(0.15, 0.15, 0.15, 1);
                    continue;
                }

                const isMyTurn = this.gameState.gameStarted && player.status === 'playing'; // still playing this round
                if (slice.wedgeMat) {
                    if (isMyTurn) {
                        slice.wedgeMat.color = new BS.Vector4(0.4, 1.0, 0.4, 1); // Vibrant Green
                    } else if (pid === scene.localUser.uid) {
                        slice.wedgeMat.color = new BS.Vector4(0.2, 0.6, 1.0, 1); // Vibrant Blue
                    } else {
                        slice.wedgeMat.color = new BS.Vector4(0.3, 0.3, 0.3, 1); // Lighter Grey
                    }
                }

                slice.sRoot.SetStyles({ display: 'flex' });
                const trophies = player.trophies || 0;
                const chips = player.chips || 0;
                
                let valStr = "";
                if (this.gameState.gameStarted || (player.hand && player.hand.length > 0)) {
                    valStr = `[${this.calculateHandValue(player.hand)}]`;
                    if (player.splitHand) {
                        valStr = `[${this.calculateHandValue(player.hand)} | ${this.calculateHandValue(player.splitHand)}]`;
                    }
                }
                slice.nameText.text = cleanName(player.name || scene.users[pid]?.name) + ` (🪙${chips} | 🏆${trophies}) ${valStr}`;
                
                if (player.result) {
                    slice.nameText.text += ` - ${player.result}`;
                    if (player.splitResult) slice.nameText.text += ` | ${player.splitResult}`;
                }

                
                // Update Timer Display
                this.updateTimerDisplay();

                // The hand panel is only at your own seat. (While it is being built, updateUI runs again when it's there.)
                this.showHandPanel(slice, i, pid === scene.localUser.uid);
                if (pid === scene.localUser.uid && slice.handReady) {
                    slice.hRoot.SetStyles({ display: 'flex' });
                    
                    if (this.gameState.gameStarted) {
                        if (slice.bettingRow) slice.bettingRow.SetStyles({ display: 'none' });
                        if (slice.controlsRow) slice.controlsRow.SetStyles({ display: 'flex' });
                        
                        const activeHand = player.activeHandIndex === 2 ? (player.splitHand || []) : player.hand;
                        
                        slice.hitBtn.SetStyles({ display: isMyTurn ? 'flex' : 'none' });
                        slice.standBtn.SetStyles({ display: isMyTurn ? 'flex' : 'none' });
                        slice.doubleBtn.SetStyles({ display: (isMyTurn && activeHand.length === 2 && this.gameState.advancedSettings.doubleDown && player.chips >= player.bet) ? 'flex' : 'none' });
                        slice.splitBtn.SetStyles({ display: (isMyTurn && activeHand.length === 2 && activeHand[0].rank === activeHand[1].rank && this.gameState.advancedSettings.split && !player.splitHand && player.chips >= player.bet) ? 'flex' : 'none' });
                    } else {
                        if (slice.controlsRow) slice.controlsRow.SetStyles({ display: 'none' });
                        if (slice.bettingRow) {
                            slice.bettingRow.SetStyles({ display: 'flex' });
                            if (slice.betLabel) slice.betLabel.text = `Bet: ${this.betFor(player, player.bet)}`;
                        }
                    }

                    const handToRender = player.activeHandIndex === 2 ? (player.splitHand || player.hand) : player.hand;
                    this.renderHand(slice.cardsContainer, handToRender, true);
                }

                // Turn highlight
                if (isMyTurn) {
                    slice.sRoot.SetStyles({ borderColor: '#4CAF50', borderWidth: '4px' });
                } else {
                    slice.sRoot.SetStyles({ borderColor: 'rgba(255, 255, 255, 0.3)', borderWidth: '2px' });
                }
            }
        }



        playSound(state, soundFile) {
            state._triggerSound = soundFile;
        }

        renderHand(container, hand, showAll) {
            // The card labels are kept and used again: making new ones at every change left the old ones in
            // the page's list of elements. Only a place whose card has changed is drawn.
            const slots = container._cards = container._cards || [];
            slots.slice(hand.length).forEach(slot => {
                if (!slot.shown) return;
                slot.shown = '';
                slot.ready.then(() => { if (!slot.shown) slot.el.SetStyles({ display: 'none' }); });
            });
            hand.forEach((card, idx) => {
                const isHidden = !showAll && idx === 1;
                const isRed = ['hearts', 'diamonds'].includes(card.suit);
                if (!slots[idx]) {
                    const el = container.panel.CreateLabel(undefined, container);
                    slots[idx] = { el, ready: el.Async(), shown: '' };
                }
                const slot = slots[idx], cardEl = slot.el;
                const shown = isHidden ? 'back' : `${card.rank}|${card.suit}`;
                if (slot.shown === shown) return;
                slot.shown = shown;
                slot.ready.then(() => {
                    if (slot.shown !== shown) return; // changed again meanwhile
                    if (isHidden) {
                        // Card back — filled suit grid pattern on navy
                        cardEl.text = '\u2664\u25C7\n\u2667\u2661'; // ♤◇ / ♧♡
                        cardEl.SetStyles({
                            display: 'flex',
                            width: '130px',
                            height: '175px',
                            backgroundColor: 'rgba(8, 13, 67, 1)',
                            color: 'rgba(252, 202, 38, 0.91)',
                            fontSize: '46px',
                            fontWeight: 'bold',
                            textAlign: 'center',
                            borderRadius: '12px',
                            marginRight: '10px',
                            paddingTop: '10px',
                            borderWidth: '3px',
                            borderColor: 'rgba(255, 220, 100, 0.4)'
                        });
                    } else {
                        // Card face — rank on top line, outline suit symbol on bottom
                        const rank = this.getRankDisplay(card.rank);
                        const suit = this.getSuitSymbol(card.suit);
                        cardEl.text = rank + '\n' + suit;
                        cardEl.SetStyles({
                            display: 'flex',
                            width: '130px',
                            height: '175px',
                            backgroundColor: 'rgba(255, 255, 255, 0.8)',
                            color: isRed ? 'rgba(143, 0, 0, 1)' : 'rgba(0, 0, 0, 1)',
                            fontSize: '54px',
                            // fontWeight: 'bold',
                            textAlign: 'center',
                            borderRadius: '12px',
                            marginRight: '10px',
                            paddingTop: '15px',
                            borderWidth: '3px',
                            borderColor: isRed ? 'rgba(143, 0, 0, 1)' : 'rgb(0, 0, 0, 1)'
                        });
                    }
                });
            });
        }
    }

    const game = new BlackjackGame();
    if (window.BS) {
        game.init();
    } else {
        window.addEventListener("bs-loaded", () => game.init());
    }
})();
