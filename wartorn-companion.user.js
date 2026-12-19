// ==UserScript==
// @name         Wartorn Companion
// @namespace    http://tampermonkey.net/
// @version      4.54.2
// @description  Wartorn's companion for your faction: side panels for War Targets, Chain Targets, Chain Hits, Vendettas, Flights, and Faction Chat right on torn.com, with a Flights panel that shows a browsable list of bundled multi-item trips (or the live stock to grab while traveling/abroad) plus whichever one you've picked pinned at the bottom, a custom countdown timer, and a live radio player for factions that have one set up. Also feeds live Torn data back to the Wartorn Dashboard in the background. Links or signs up with just your Torn API key - no dashboard visit required.
// @author       Calvaros
// @match        https://www.torn.com/*
// @match        https://wartorn.spiffer10.com/*
// @match        https://wartorn-fallback.spiffer10.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      wartorn.spiffer10.com
// @connect      wartorn-fallback.spiffer10.com
// @connect      api.torn.com
// @connect      s12.myradiostream.com
// @require      https://cdn.jsdelivr.net/npm/butterchurn@2.6.7/lib/butterchurn.min.js
// @require      https://cdn.jsdelivr.net/npm/butterchurn-presets@2.4.7/lib/butterchurnPresetsMinimal.min.js
// @downloadURL  https://update.greasyfork.org/scripts/595166/Wartorn%20Companion.user.js
// @updateURL    https://update.greasyfork.org/scripts/595166/Wartorn%20Companion.meta.js
// @license MIT
// ==/UserScript==
 
(function() {
    'use strict';
    const WARTORN_MAIN_HOST = 'https://wartorn.spiffer10.com';
    // Office-VM fallback - see GET /api/public/fallback-status server-side
    // and the companion-fallback-server plan. WARTORN_HOST is the
    // CURRENTLY ACTIVE host (starts as main, reassigned by
    // wtSwitchToFallback/wtSwitchToMain near the bottom of this file) -
    // every fetchFromWartorn/postToWartorn call below reads it fresh at
    // call time, so reassigning this one variable alone redirects every
    // existing poll/interval without needing to restart any of them.
    const WARTORN_FALLBACK_HOST = 'https://wartorn-fallback.spiffer10.com';
    let WARTORN_HOST = WARTORN_MAIN_HOST;
    // Used by the reachability probes further down (wtProbeServer/
    // wtCheckFallback). Confirmed live 2026-10-14: a flat 1000ms (tuned for
    // desktop Tampermonkey's fast round-trip) made TornPDA's companion
    // report "server unreachable" permanently, even with the server fully
    // up - its own bridging between the webview and GM_xmlhttpRequest adds
    // real overhead a 1s budget doesn't survive. isTornPDA() is a function
    // declaration (hoisted - callable here regardless of its own later
    // position in the file).
    const WT_PROBE_TIMEOUT_MS = isTornPDA() ? 4000 : 1200;

    // Confirmed live 2026-09-24: GM_info.script.version reads as undefined
    // in at least one real TornPDA session (its own version display fell
    // back to "v?", and the admin panel showed no companion_version for
    // that same user) - TornPDA's script engine apparently doesn't always
    // populate GM_info the way Tampermonkey does. This hardcoded literal
    // is the one thing guaranteed to exist regardless of GM_info support -
    // used wherever GM_info.script.version is read below. Keep it equal to
    // the @version line above on every bump, or this becomes a silent lie
    // instead of a useful fallback. Declared up here specifically (not
    // nearer its first use) since checkForCompanionUpdate() below calls
    // itself before the file reaches most other module-level consts.
    const COMPANION_VERSION_FALLBACK = '4.54.2';

    // A real, positive signal instead of inferring TornPDA indirectly from
    // GM_* calls throwing (see safeGmGet/safeGmSet below, which still stay
    // as a defensive fallback regardless - this is for behavior that
    // genuinely differs, like knowing an option is definitely broken here
    // rather than just possibly broken). Three independent markers: the
    // script manager self-reporting as TornPDA, TornPDA's Flutter WebView
    // JS bridge, and TornPDA's own injected API helper. Any one of them
    // being present is enough.
    function isTornPDA() {
        try {
            if (typeof GM_info !== 'undefined' && GM_info.scriptHandler && /pda/i.test(GM_info.scriptHandler)) return true;
        } catch (e) {}
        try {
            if (typeof window.flutter_inappwebview !== 'undefined') return true;
        } catch (e) {}
        try {
            if (typeof window.PDA_httpGet !== 'undefined') return true;
        } catch (e) {}
        return false;
    }

    // Defensive wrappers around Tampermonkey's GM_* storage/menu API.
    // Leading theory for why TornPDA's embedded browser only ever showed
    // the ghost logo (even after the window.name popup-detection fix):
    // GM_getValue is the very first GM_* call that runs right after the
    // logo renders (see the auth section below) - if that environment's
    // script engine doesn't fully support it and it throws, every line
    // after it silently never executes for the rest of this run, which
    // matches the symptom exactly. Falling back to localStorage instead of
    // hard-crashing means the rest of the script - buttons, panels, all of
    // it - can still run even somewhere GM_getValue/GM_setValue don't work,
    // just without settings persisting across page loads there.
    function safeGmGet(key, def) {
        try {
            if (typeof GM_getValue === 'function') return GM_getValue(key, def);
        } catch (e) {}
        try {
            const raw = localStorage.getItem('wt_gm_' + key);
            return raw !== null ? JSON.parse(raw) : def;
        } catch (e) {}
        return def;
    }
    function safeGmSet(key, val) {
        try {
            if (typeof GM_setValue === 'function') { GM_setValue(key, val); return; }
        } catch (e) {}
        try { localStorage.setItem('wt_gm_' + key, JSON.stringify(val)); } catch (e) {}
    }
    function safeRegisterMenuCommand(label, fn) {
        try {
            if (typeof GM_registerMenuCommand === 'function') GM_registerMenuCommand(label, fn);
        } catch (e) {}
    }
 
    // --- DASHBOARD HANDSHAKE ---
    // Derived from WARTORN_HOST itself rather than a separate hardcoded
    // domain literal - a second copy of this exact code (staging, on a
    // different hostname) had its own WARTORN_HOST updated correctly but
    // this check was a SEPARATE hardcoded string that never matched the
    // staging domain, so this entire block - including auto-link - never
    // ran there at all. Exact hostname comparison, not .includes(), so
    // one domain can never accidentally match another as a substring.
    if (window.location.hostname === new URL(WARTORN_HOST).hostname) {
        // Flag the DOM so the dashboard knows the script is installed
        document.body.dataset.companionInstalled = 'true';

        // Auto-link: if this browser doesn't have a key stashed yet, pull it
        // from whatever account is actively logged into the dashboard right
        // now. The auth_token cookie is httpOnly and same-origin, so it's
        // invisible to the torn.com side of this script - a plain fetch()
        // here on wartorn.spiffer10.com is the only place that can use it.
        // If nobody's logged in, this 401s and does nothing; the torn.com
        // side just stays unlinked until someone visits the dashboard and
        // logs in (see the menu command below for the manual path there).
        if (!safeGmGet('wt_api_key', '')) {
            fetch('/api/companion/link', { credentials: 'same-origin' })
                .then(r => r.ok ? r.json() : null)
                .then(data => {
                    if (data && data.apiKey) {
                        safeGmSet('wt_api_key', data.apiKey);
                        // This whole handshake ran completely silently before -
                        // on a genuinely new browser/system, the sequence is
                        // "click Link Wartorn on torn.com, log in here on a
                        // NEW tab" - with zero feedback, there was nothing
                        // telling the user it actually worked or that they
                        // needed to go back and reload the ORIGINAL torn.com
                        // tab for it to take effect (this page load already
                        // has the key; that other one doesn't, yet). Easy to
                        // read as "auto-link doesn't work" when it actually
                        // just succeeded silently.
                        try {
                            const banner = document.createElement('div');
                            banner.style.cssText = 'position:fixed; top:20px; left:50%; transform:translateX(-50%); z-index:99999999; background:#15171c; border:1px solid #4CAF50; border-left:4px solid #4CAF50; color:#fff; padding:14px 20px; border-radius:6px; font-family:sans-serif; font-size:0.95em; box-shadow:0 8px 24px rgba(0,0,0,0.6); max-width:90vw; text-align:center;';
                            banner.innerHTML = '✅ <b>Wartorn Companion linked!</b><br><span style="color:#aaa; font-size:0.9em;">Go back to your Torn tab and refresh the page to activate it.</span>';
                            document.body.appendChild(banner);
                            setTimeout(() => banner.remove(), 10000);
                        } catch (e) {}
                    }
                })
                .catch(() => {});
        }

        // Consumes a "add to trip planner" request from the in-game shop
        // modal (see showItemHistoryModal on the torn.com side) - that
        // side can only write to shared GM storage (a different origin
        // entirely from here), it has no access to this page's own
        // window.flightDataRows/populateScheduler. This side reaches into
        // those directly via unsafeWindow instead of asking flight-
        // planner.js to also know about GM storage, which it has no
        // access to as a plain page script.
        const pendingTarget = safeGmGet('wt_pending_scheduler_target', null);
        if (pendingTarget && (Date.now() - (pendingTarget.ts || 0)) < 5 * 60 * 1000) {
            safeGmSet('wt_pending_scheduler_target', null); // consume once regardless of match outcome below
            let attempts = 0;
            const tryPopulate = () => {
                attempts++;
                const rows = unsafeWindow.flightDataRows;
                if (Array.isArray(rows) && rows.length) {
                    const match = rows.find(r => r.countryRaw === pendingTarget.country && r.item && r.item.toLowerCase() === String(pendingTarget.itemName).toLowerCase());
                    if (match && typeof unsafeWindow.populateScheduler === 'function') {
                        unsafeWindow.populateScheduler(match.countryRaw, match.restockMs);
                    }
                    return;
                }
                // Flight Planner's own data loads async and this may run
                // before the Flights tab has even been opened yet this
                // session - keeps trying briefly rather than giving up on
                // the very first empty check.
                if (attempts < 20) setTimeout(tryPopulate, 500);
            };
            tryPopulate();
        }

        // Opposite direction from the trip-planner bridge above: the TOT
        // Scheduler's "Send to Companion" button (sendScheduleToCompanion
        // in flight-planner.js) calls this directly - it's a plain page
        // script with no GM_* access of its own, so this is the only way
        // it can reach shared GM storage. See renderFlightSelectedCard
        // further down for the torn.com side that reads
        // wt_active_flight_target back out.
        //
        // flight-planner.js's countryRaw is the full lowercase country
        // name ("mexico"), not the short YATA code ("mex") the torn.com
        // side's lookups (FLIGHT_COUNTRY_NAMES, and the flag badge's own
        // uppercase-of-code) are keyed by - without this translation the
        // flag/country-name display
        // silently misses for every dashboard-pushed target (auto-picked
        // ones already come back from the backend as short codes, so they
        // were never affected). Kept local to this branch rather than
        // reusing a sibling map further down, since this whole block
        // returns before that code ever runs on this domain.
        const FLIGHT_NAME_TO_CODE = { mexico: 'mex', cayman: 'cay', canada: 'can', hawaii: 'haw', 'united kingdom': 'uni', argentina: 'arg', switzerland: 'swi', japan: 'jap', china: 'chi', uae: 'uae', 'south africa': 'sou' };
        unsafeWindow.wtSendFlightToCompanion = function(target) {
            const rawCountry = String(target.countryRaw || '').toLowerCase();
            safeGmSet('wt_active_flight_target', {
                source: 'dashboard',
                code: FLIGHT_NAME_TO_CODE[rawCountry] || rawCountry,
                itemId: target.itemId,
                itemName: target.itemName,
                profit: target.roi || null,
                launchMs: target.launchMs,
                landMs: target.landMs,
                ts: Date.now()
            });
        };
        return;
    }

    // --- 0. HIDE CHAT ON THE ATTACK POPUP ---
    // The dashboard's Attack button opens Torn's attack page in a small
    // popup (window.open(..., 'attack_window', 'width=450,height=750,...'))
    // sized just for the attack log/action buttons. Torn's chat widget floats
    // fixed at the bottom of every page, including this popup, and at that
    // size it covers the attack controls. Hide it ONLY on this page - not
    // site-wide - and run unconditionally (before the Wartorn-key gate below)
    // so it works even for someone who hasn't linked a key yet.
    //
    // Only do this when the window is taller than it is wide (the 450x750
    // popup, or a phone screen) - a normal wide desktop browser tab
    // ("monitor" shape) has plenty of room for chat not to overlap
    // anything, so hiding it there would just remove wanted functionality
    // for no reason.
    //
    // Best-known selector for Torn's chat container as of this writing is
    // #chatRoot. If Torn changes their markup and this stops working, right-
    // click the chat overlay in the attack popup -> Inspect, and swap in
    // whatever id/class actually wraps it.
    if (/sid=attack/.test(window.location.href) && window.innerHeight > window.innerWidth) {
        const style = document.createElement('style');
        style.id = 'wt-hide-attack-chat';
        style.textContent = `
            #chatRoot, .chat-wrap, #chat-form-wrap, .chat-box-wrap { display: none !important; }
        `;
        (document.head || document.documentElement).appendChild(style);
    }
    // TornPDA's attack page is the whole screen - the companion's own UI (edge
    // buttons, panels) just gets in the way there. Hidden by
    // stylesheet rather than skipped, so it's back as soon as you navigate away.
    if (/sid=attack/.test(window.location.href) && isTornPDA()) {
        const hideCompanion = document.createElement('style');
        hideCompanion.id = 'wt-hide-companion-attack';
        hideCompanion.textContent = '[id^="wt-"] { display: none !important; }';
        (document.head || document.documentElement).appendChild(hideCompanion);
    }

    // --- DRAGGABLE POSITION ---
    // Every piece of the left-edge UI (logo, button stack, collapse toggle,
    // link-notice, manual-link button) was independently positioned via a
    // hardcoded "top:25vh, left:9-10px" - fine as a default, but nobody
    // could move it. All of them now derive their top/left from this one
    // shared anchor instead, offset by the same amounts those hardcoded
    // values used, so dragging the logo (the drag handle - see the
    // mousedown/mousemove/mouseup wiring right after it's created) moves
    // the whole cluster together and the result persists across reloads.
    let companionAnchorTop = safeGmGet('wt_anchor_top', null);
    let companionAnchorLeft = safeGmGet('wt_anchor_left', null);
    if (typeof companionAnchorTop !== 'number') companionAnchorTop = Math.round(window.innerHeight * 0.25);
    if (typeof companionAnchorLeft !== 'number') companionAnchorLeft = 9;

    function clampCompanionAnchor() {
        // Rough total footprint of the cluster below the anchor (toggle
        // sits 23px above it, the manual-link button's bottom edge is the
        // lowest point at +195+~50px) - just enough to stop it being
        // dragged somewhere entirely unreachable, not pixel-perfect.
        const maxTop = Math.max(0, window.innerHeight - 260);
        const maxLeft = Math.max(0, window.innerWidth - 60);
        companionAnchorTop = Math.min(Math.max(0, companionAnchorTop), maxTop);
        companionAnchorLeft = Math.min(Math.max(0, companionAnchorLeft), maxLeft);
    }

    // Called after creating/updating any of these elements - safe to call
    // before some of them exist yet (e.g. the link-notice only renders when
    // unlinked), each lookup just no-ops if that element isn't there.
    function applyCompanionAnchor() {
        clampCompanionAnchor();
        const place = (id, dTop, dLeft) => {
            const el = document.getElementById(id);
            if (el) {
                el.style.top = (companionAnchorTop + dTop) + 'px';
                el.style.left = (companionAnchorLeft + dLeft) + 'px';
            }
        };
        place('wt-ghost-logo', 0, 0);
        place('wt-side-buttons', 129, 1);
        place('wt-edge-toggle', -23, 0); // toggle is 24px tall now - keep its bottom edge flush against the logo
        place('wt-link-notice', 140, 1);
        place('wt-link-manual', 195, 1);
        place('wt-version-notice', 45, 44); // right of the logo, vertically centered on its 130px height
        place('wt-unreachable-notice', 45, 44); // same slot as wt-version-notice - the two don't realistically show at once
        place('wt-addiction-badge', -4, 28); // pinned to the logo's top-right corner (logo is 40px wide)
        // Open panel windows (War Targets/Chain Targets/etc) used to follow
        // a drag of this anchor too, back when there was only ever one of
        // them and it had no independent position of its own. Now that
        // each window is independently draggable (see
        // openPanelWindow/makeWindowDraggable further down), they
        // intentionally stay wherever they were put - only the viewport-
        // clamping on resize (clampAllWindowPositions, registered
        // separately once that module has loaded) still applies to them.
    }
    // Re-clamp (not re-center) on resize, so shrinking the window can't
    // strand a dragged position somewhere off-screen and unreachable.
    window.addEventListener('resize', applyCompanionAnchor);

    // Logo + button stack both live inside this one wrapper so the "hide
    // buttons" toggle (added in the gated module below, since it's
    // meaningless without buttons) can slide BOTH together with a single
    // transform on the wrapper, without touching either element's own
    // transform (the logo already uses its own for the hover scale-up, and
    // stomping that from two places would fight itself). A transformed
    // element becomes the containing block for its position:fixed
    // descendants, so the logo/buttons keep their exact normal-state
    // top/left values unchanged while still sliding with this wrapper.
    // Created here (unconditionally, alongside the logo) rather than in the
    // gated module below, since the logo itself renders even on the attack
    // popup where that module never runs.
    function getOrCreateEdgeCluster() {
        let cluster = document.getElementById('wt-edge-cluster');
        if (!cluster) {
            cluster = document.createElement('div');
            cluster.id = 'wt-edge-cluster';
            cluster.style.cssText = 'position:fixed; inset:0; pointer-events:none; transform:translateX(0); transition:transform 0.3s ease; z-index:9999999;';
            document.body.appendChild(cluster);
        }
        return cluster;
    }

    // --- 1. THE GHOST HUD LOGO ---
    function injectGhostLogo() {
        if (document.getElementById('wt-ghost-logo')) return;

        const link = document.createElement('a');
        link.id = 'wt-ghost-logo';
        link.href = WARTORN_HOST;
        // A named target opens/reuses a separate tab on a real browser,
        // which is what's wanted on desktop - but TornPDA's webview has no
        // popup/new-tab windows at all (same limitation openAttackPopup
        // already works around), so a named target there just does
        // nothing when tapped. Reported live 2026-11-17: a PDA user
        // couldn't open the dashboard from this logo at all. Left off
        // entirely on TornPDA; the click handler below navigates
        // window.location.href instead, same-tab, which actually works.
        if (!isTornPDA()) link.target = 'wartorn_dashboard';
        
        // Position (top/left) is applied below via applyCompanionAnchor() -
        // defaults to 25% down the viewport, with the side-panel button
        // stack directly below it (see injectSidePanels()'s wrapper top
        // offset), but is draggable and persisted from there on. Sized to
        // the FINAL (post-rotation) footprint - 40 wide x 130 tall.
        link.style.cssText = `position: fixed; z-index: 9999999; opacity: 0.85; transition: opacity 0.2s ease, transform 0.2s ease; cursor: grab; display: flex; align-items: center; justify-content: center; width: 40px; height: 130px; overflow: hidden; pointer-events: auto;`;

        const img = document.createElement('img');
        img.src = `${WARTORN_HOST}/wartornlogo.png`;
        // Rotated to read vertically alongside the button stack below it.
        // A 90-degree rotation swaps an element's visual width/height, so
        // to land on the container's 40x130 footprint above, the image's
        // OWN (pre-rotation) box is declared as 130 wide x 40 tall here -
        // object-fit: contain then fits the actual logo into that box
        // without distortion regardless of its real aspect ratio, and the
        // rotation swaps it back to exactly match the container, centered,
        // with nothing clipped or bleeding into the button stack below.
        img.style.cssText = `width: 130px; height: 40px; object-fit: contain; filter: drop-shadow(0 0 2px rgba(0,229,255,0.8)); transform: rotate(-90deg);`;
        
        // Base opacity is 0.85 (set above) - mouseleave used to drop it to
        // 0.35, well below that, making the logo look far more transparent
        // after hovering than it was before. Restores to the same 0.85 it
        // started at instead.
        link.addEventListener('mouseenter', () => { link.style.opacity = '1'; link.style.transform = 'scale(1.05)'; });
        link.addEventListener('mouseleave', () => { link.style.opacity = '0.85'; link.style.transform = 'scale(1)'; });

        // Drag-to-move: the logo is the one handle for repositioning the
        // WHOLE companion (buttons/toggle/link-notice all follow, since
        // they're all placed off the same shared anchor). A plain click
        // still needs to navigate to the dashboard as before, so this only
        // treats it as a drag once the pointer has actually moved past a
        // small threshold - a real click never crosses that, and the
        // 'click' handler below suppresses navigation for the cases that do.
        // Pointer Events (not separate mouse/touch handlers) so this works
        // the same way on a touch device as with a mouse - the previous
        // mouse-only version couldn't be dragged at all on mobile/TornPDA.
        link.style.touchAction = 'none';
        let dragging = false;
        let dragMoved = false;
        let dragStartX = 0, dragStartY = 0;
        let dragStartAnchorTop = 0, dragStartAnchorLeft = 0;
        const DRAG_THRESHOLD_PX = 5;

        link.addEventListener('pointerdown', (e) => {
            if (e.button !== undefined && e.button !== 0) return; // left click only (touch/pen report button as 0 or -1)
            dragging = true;
            dragMoved = false;
            dragStartX = e.clientX;
            dragStartY = e.clientY;
            dragStartAnchorTop = companionAnchorTop;
            dragStartAnchorLeft = companionAnchorLeft;
            link.setPointerCapture(e.pointerId);
            e.preventDefault(); // no text-selection/native image-drag ghost
        });
        link.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            const dx = e.clientX - dragStartX;
            const dy = e.clientY - dragStartY;
            if (!dragMoved && (Math.abs(dx) > DRAG_THRESHOLD_PX || Math.abs(dy) > DRAG_THRESHOLD_PX)) {
                dragMoved = true;
                link.style.cursor = 'grabbing';
            }
            if (!dragMoved) return;
            companionAnchorTop = dragStartAnchorTop + dy;
            companionAnchorLeft = dragStartAnchorLeft + dx;
            applyCompanionAnchor();
        });
        link.addEventListener('pointerup', () => {
            if (!dragging) return;
            dragging = false;
            link.style.cursor = 'grab';
            if (dragMoved) {
                safeGmSet('wt_anchor_top', companionAnchorTop);
                safeGmSet('wt_anchor_left', companionAnchorLeft);
            }
        });
        link.addEventListener('click', (e) => {
            // A drag ends with the same 'click' event a plain tap would -
            // without this, every drag would also open the dashboard.
            if (dragMoved) { e.preventDefault(); dragMoved = false; return; }
            // No target attribute on TornPDA (see above) - href alone would
            // still try the webview's normal default-target navigation,
            // which is this same behavior anyway, but doing it explicitly
            // avoids depending on whatever TornPDA's webview treats a
            // target-less link as by default.
            if (isTornPDA()) { e.preventDefault(); window.location.href = WARTORN_HOST; }
        });

        link.appendChild(img);
        getOrCreateEdgeCluster().appendChild(link);

        const addictionBadge = document.createElement('div');
        addictionBadge.id = 'wt-addiction-badge';
        addictionBadge.textContent = '🧠';
        getOrCreateEdgeCluster().appendChild(addictionBadge);

        applyCompanionAnchor();
    }

    injectGhostLogo();

    // Mirrors the dashboard's own-profile "BRAIN ICON ACTIVE" addiction
    // warning (frontend/index.html's updateProfileCard) - same source field
    // (war-status's user_icons, matched on the icon's tooltip TEXT rather
    // than its key, for the same reason given there: Torn doesn't guarantee
    // a fixed meaning per icon key). Called from checkLiveAlerts, which
    // already fetches war-status on its existing 30s/4s/2s cadence, so this
    // adds no new network traffic.
    // A plain substring match on 'brain' false-fired for someone reading
    // the book "Brawn over Brains" (2026-11-22); a word-boundary regex
    // fixed that, but then false-fired a third time on 2026-12-18 for a
    // company icon reading "Company - Brain Surgeon" (a real Torn job
    // title). Standalone "brain" isn't a safe signal on its own - Torn's
    // actual addiction/debuff icon tooltip always contains the word
    // "addiction" itself, so that alone is the reliable check.
    function updateAddictionBadge(userIcons) {
        const badge = document.getElementById('wt-addiction-badge');
        if (!badge) return;
        let text = '';
        if (userIcons) {
            for (const key in userIcons) {
                const title = String(userIcons[key]).toLowerCase();
                if (title.includes('addiction')) { text = userIcons[key]; break; }
            }
        }
        badge.classList.toggle('wt-addiction-active', !!text);
        badge.title = text ? `⚠️ ${text}` : '';
    }

    // --- 1b. UPDATE-AVAILABLE NOTICE ---
    // Compares this installed copy's own version (GM_info.script.version -
    // Tampermonkey's own account of what's actually running, not anything
    // this script could get stale about itself) against whatever's
    // currently live on our own domain - always in sync with whatever was
    // last pushed, no GreasyFork indexing lag to wait out. Checked on
    // EVERY load (the actual ask - a fetch that only fires every 6 hours
    // can sit on a stale "you're up to date" verdict for hours after a
    // real release ships, which is exactly the confusion that kept
    // happening while testing this). That's only cheap enough to do
    // unthrottled because it hits /api/public/companion-version - a few
    // bytes of JSON reading just the @version line server-side - rather
    // than fetching the whole ~250KB script every time; the raw script
    // itself is only ever fetched once, when the notice's own "click to
    // update" link is actually clicked.
    function compareVersions(a, b) {
        const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
        const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
            const diff = (pa[i] || 0) - (pb[i] || 0);
            if (diff !== 0) return diff;
        }
        return 0;
    }
    function showUpdateNotice() {
        if (document.getElementById('wt-version-notice')) return;
        const notice = document.createElement('div');
        notice.id = 'wt-version-notice';
        // Starts at width:0 (slid fully into the logo) - the transition on
        // width, not on transform/opacity, is what makes it read as
        // sliding OUT from behind the logo rather than fading in beside it.
        notice.style.cssText = 'position:fixed; z-index:9999998; height:40px; width:0; overflow:hidden; background:#15171c; border:1px solid #00e5ff; border-radius:0 6px 6px 0; box-shadow:0 4px 15px rgba(0,0,0,0.6); transition:width 0.4s ease; display:flex; align-items:center; white-space:nowrap; cursor:pointer;';
        notice.innerHTML = '<span style="padding:0 14px; color:#00e5ff; font-size:0.8em; font-weight:bold;">🚀 New version available - click to update</span>';
        notice.title = 'Opens the update file directly - your script manager should offer to install/update from it.';
        notice.addEventListener('click', () => {
            // Links straight to the @downloadURL/@updateURL file itself
            // (update.greasyfork.org, not the greasyfork.org info page) -
            // per an explicit ask, this is the one that actually triggers
            // the script manager's install/update prompt.
            window.open('https://update.greasyfork.org/scripts/595166/Wartorn%20Companion.user.js', '_blank');
        });
        document.body.appendChild(notice);
        applyCompanionAnchor();
        // Two-step (append at width:0, THEN set the target width) so the
        // transition actually has a starting value to animate FROM -
        // setting both in the same paint would just render already-open,
        // no slide at all.
        requestAnimationFrame(() => { notice.style.width = '280px'; });
        setTimeout(() => {
            notice.style.width = '0';
            setTimeout(() => notice.remove(), 450);
        }, 10000);
    }
    // Same visual pattern as the "Wartorn Companion linked!" banner in the
    // dashboard handshake above - a real, visible result instead of a
    // silent check, so a manual/verbose run can actually be debugged from
    // what's on screen instead of only from Tampermonkey's storage viewer.
    function showDiagnosticToast(html, borderColor) {
        try {
            const banner = document.createElement('div');
            banner.style.cssText = `position:fixed; top:20px; left:50%; transform:translateX(-50%); z-index:99999999; background:#15171c; border:1px solid ${borderColor}; border-left:4px solid ${borderColor}; color:#fff; padding:14px 20px; border-radius:6px; font-family:sans-serif; font-size:0.9em; box-shadow:0 8px 24px rgba(0,0,0,0.6); max-width:90vw; text-align:center;`;
            banner.innerHTML = html;
            document.body.appendChild(banner);
            setTimeout(() => banner.remove(), 8000);
        } catch (e) {}
    }
    // verbose=true (the manual menu command below) shows a result either
    // way, including "you're up to date" and the specific failure reason
    // if something went wrong - the normal silent path (every page load)
    // only ever shows anything when there's actually an update.
    function checkForCompanionUpdate(verbose) {
        const currentVersion = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || COMPANION_VERSION_FALLBACK;
        try {
            GM_xmlhttpRequest({
                method: 'GET',
                url: `${WARTORN_HOST}/api/public/companion-version?_=${Date.now()}`,
                timeout: 8000,
                onload: (res) => {
                    let latest = null, notifyEnabled = true;
                    try {
                        const parsed = JSON.parse(res.responseText);
                        latest = parsed.version;
                        notifyEnabled = parsed.notifyEnabled !== false;
                    } catch (e) {}
                    if (!latest) {
                        if (verbose) showDiagnosticToast(`⚠️ <b>Update check failed</b><br><span style="color:#aaa;">Got HTTP ${res.status} but couldn't read a version out of the response.</span>`, '#f44336');
                        return;
                    }
                    const isNewer = compareVersions(latest, currentVersion) > 0;
                    // Admin-disabled notices (see /api/admin/companion-update-notice)
                    // only suppress this silent per-page-load popup - a manual
                    // check (verbose=true) still shows the real result either way.
                    if (isNewer && (verbose || notifyEnabled)) showUpdateNotice();
                    if (verbose) showDiagnosticToast(`✅ <b>Checked for updates</b><br><span style="color:#aaa;">You have ${currentVersion} - latest is ${latest}${isNewer ? ' <b style="color:#00e5ff;">(update available!)</b>' : ' (up to date)'}</span>${isNewer && !notifyEnabled ? '<br><span style="color:#FF9800;">Auto-notice is admin-disabled right now, so other users won\'t see this.</span>' : ''}`, isNewer ? '#00e5ff' : '#4CAF50');
                },
                onerror: () => { if (verbose) showDiagnosticToast(`⚠️ <b>Update check failed</b><br><span style="color:#aaa;">Network request to ${WARTORN_HOST} failed.</span>`, '#f44336'); },
                ontimeout: () => { if (verbose) showDiagnosticToast('⚠️ <b>Update check failed</b><br><span style="color:#aaa;">Request timed out after 8s.</span>', '#f44336'); }
            });
        } catch (e) {
            if (verbose) showDiagnosticToast(`⚠️ <b>Update check failed</b><br><span style="color:#aaa;">${e.message}</span>`, '#f44336');
        }
    }
    checkForCompanionUpdate();
    // Manual version, purely for a visible on-demand result (see verbose
    // above) - the silent check above already runs on every load now, so
    // this isn't bypassing a throttle anymore, just reporting back.
    safeRegisterMenuCommand('🔄 Check for Companion update now', () => checkForCompanionUpdate(true));

    // --- 2. AUTHENTICATION ---
    // No more pasting a raw API key into a Tampermonkey prompt - the key
    // this needs is pulled automatically from an active Wartorn login (see
    // the DASHBOARD HANDSHAKE block above). If that hasn't happened yet,
    // this just sends you to log in there instead of asking you to hand
    // your key to a popup dialog directly.
    let userApiKey = safeGmGet('wt_api_key', '');
    // Sent as x-wartorn-companion-version on every authenticated request
    // below so the admin panel's online-users table can show which build
    // someone's actually running - previously the only way to know was
    // asking, since this side never told the backend anything about
    // itself beyond the linked key. See COMPANION_VERSION_FALLBACK near
    // the top of the file for why this can't just read GM_info directly.
    const COMPANION_VERSION = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || COMPANION_VERSION_FALLBACK;

    // Every authenticated request below (x-wartorn-key) checks its
    // response for this - a 401 means the backend no longer recognizes
    // the linked key at all, not a transient error. That happens when the
    // SAME Torn account gets logged into the dashboard with a DIFFERENT
    // key (verifyAndUpsertTornUser upserts by player_id, so the new key
    // replaces the old one's hash), or the key's simply been regenerated -
    // either way, this stored key is permanently stale, not temporarily
    // unreachable, so silently retrying it forever (the previous
    // behavior) just meant every feature quietly stopped working with no
    // way to notice why. Reuses the exact same reset the "Unlink Wartorn"
    // menu command already does - clears the stored key and reloads,
    // which drops this script back to its unlinked first-run state (the
    // 🔑 Link Wartorn button) so relinking is just entering the key again.
    let wtHandlingUnauthorized = false;
    function wtHandleUnauthorized() {
        if (wtHandlingUnauthorized) return;
        wtHandlingUnauthorized = true;
        safeGmSet('wt_api_key', '');
        location.reload();
    }

    // The dashboard-side auto-link (see DASHBOARD HANDSHAKE above) writes
    // the key via safeGmSet() on wartorn.spiffer10.com, and this side reads
    // it via safeGmGet() on torn.com - that only actually crosses origins
    // through real, globally-shared GM_setValue/GM_getValue storage.
    //
    // Tried detecting that with typeof GM_getValue === 'function' and
    // branching on it, but that turned out unreliable in practice: an
    // environment (TornPDA, apparently) can define these as real callable
    // functions without them actually behaving like standard Tampermonkey
    // storage shared across every domain the script runs on - so the
    // detection said "should work" while the actual cross-origin bridge
    // still silently didn't. Rather than keep guessing at environment
    // detection, both entry points below now always offer the manual path
    // as a visible second option, so it doesn't matter whether the
    // automatic one can be verified to work - there's always a way through.
    function linkWartorn() {
        window.open(`${WARTORN_HOST}/login`, '_blank');
    }

    // Posts a candidate key straight to the unauthenticated bootstrap
    // endpoint (no x-wartorn-key header - there's no known-good key yet,
    // that's the whole point) instead of postToWartorn's authenticated
    // pattern further below. Shares /api/login's exact verification/TOS/
    // subscription logic server-side (verifyAndUpsertTornUser), so this
    // works standalone for both an existing account (new device) and a
    // brand new signup, entirely from torn.com.
    function registerWithWartorn(payload) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'POST',
                url: `${WARTORN_HOST}/api/companion/register`,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify(payload),
                timeout: 15000,
                onload: (res) => {
                    let data = {};
                    try { data = JSON.parse(res.responseText); } catch (e) {}
                    resolve({ status: res.status, data });
                },
                onerror: () => reject(new Error('network error')),
                ontimeout: () => reject(new Error('timeout'))
            });
        });
    }

    // Swaps the panel to the same subscription-required view login.html
    // shows (same wording/pricing fields) when verifyAndUpsertTornUser
    // reports requiresPayment - reachable both on the first submit and
    // again after a trial/retry attempt that still isn't paid up.
    function renderPaywallView(panel, data, apiKeyVal, tosChecked) {
        let trialBox = '';
        if (data.offerTrial) {
            trialBox = `
            <div style="background:#111; border:1px solid #4CAF50; padding:12px; border-radius:6px; margin-bottom:14px; text-align:left;">
                <div style="color:#4CAF50; font-weight:bold; margin-bottom:4px; font-size:0.95em;">🎁 7-Day Free Trial</div>
                <div style="color:#aaa; font-size:0.78em; margin-bottom:10px; line-height:1.4;">Activate a one-time free week of Individual Access. No payment required.</div>
                <button id="wt-manual-trial-btn" style="background:#4CAF50; color:#fff; border:none; padding:8px; border-radius:4px; font-weight:bold; cursor:pointer; width:100%;">Start Free Trial</button>
            </div>`;
        }
        panel.innerHTML = `
            <div style="color:#FF9800; font-weight:bold; font-size:1.05em; margin-bottom:10px;">Subscription Required</div>
            <div style="font-size:0.8em; color:#ccc; margin-bottom:12px; line-height:1.4;">Your Wartorn access has expired. Send Xanax directly to the developer in Torn to automate activation.</div>
            ${trialBox}
            <div style="background:#111; border:1px solid #333; padding:10px; border-radius:6px; margin-bottom:10px; font-size:0.78em;">
                <div style="color:#00e5ff; font-weight:bold; margin-bottom:3px;">👤 Individual</div>
                <div style="color:#aaa;">Send any amount of Xanax to <a href="https://www.torn.com/profiles.php?XID=${data.adminId}" target="_blank" style="color:#4CAF50;">[${data.adminId}]</a> - each one is worth <b>${data.individualDaysPerXanax} days</b>.</div>
            </div>
            <div style="background:#111; border:1px solid #333; padding:10px; border-radius:6px; margin-bottom:14px; font-size:0.78em;">
                <div style="color:#00e5ff; font-weight:bold; margin-bottom:3px;">🛡️ Faction (${data.factionDays} Days)</div>
                <div style="color:#aaa;">Send exactly <b>${data.factionPrice} Xanax</b> to <a href="https://www.torn.com/profiles.php?XID=${data.adminId}" target="_blank" style="color:#4CAF50;">[${data.adminId}]</a> with <b>"faction"</b> in the attached message. All members of your faction gain access.</div>
            </div>
            <div style="display:flex; gap:8px;">
                <button id="wt-manual-retry-btn" style="flex:1; background:#252525; border:1px solid #444; color:#fff; padding:8px; border-radius:4px; cursor:pointer;">I've sent it (Retry)</button>
                <button id="wt-manual-key-cancel2" style="background:#252525; color:#ccc; border:1px solid #444; padding:8px 12px; border-radius:4px; cursor:pointer;">Close</button>
            </div>
            <div id="wt-manual-key-msg2" style="font-size:0.8em; margin-top:8px; min-height:1.2em;"></div>
        `;
        const attempt = async (claimTrial) => {
            const msg2 = document.getElementById('wt-manual-key-msg2');
            msg2.style.color = '#aaa'; msg2.innerText = 'Verifying...';
            try {
                const res = await registerWithWartorn({ apiKey: apiKeyVal, tosAccepted: tosChecked, claimTrial });
                if (res.data && res.data.success) {
                    userApiKey = apiKeyVal;
                    safeGmSet('wt_api_key', userApiKey);
                    msg2.style.color = '#4CAF50';
                    msg2.innerText = 'Linked! Reloading...';
                    setTimeout(() => location.reload(), 700);
                    return;
                }
                if (res.data && res.data.requiresPayment) { renderPaywallView(panel, res.data, apiKeyVal, tosChecked); return; }
                msg2.style.color = '#f44336';
                msg2.innerHTML = (res.data && res.data.error) || 'Still not available. Please try again.';
            } catch (e) {
                msg2.style.color = '#f44336';
                msg2.innerText = 'Network error - please try again.';
            }
        };
        if (data.offerTrial) document.getElementById('wt-manual-trial-btn').addEventListener('click', () => attempt(true));
        document.getElementById('wt-manual-retry-btn').addEventListener('click', () => attempt(false));
        document.getElementById('wt-manual-key-cancel2').addEventListener('click', () => {
            panel.style.transform = 'translateX(-100%)';
            setTimeout(() => { const el = document.getElementById('wt-manual-link-panel'); if (el) el.remove(); }, 250);
        });
    }

    // A real slide-out panel instead of a plain prompt() dialog - prompt()
    // is exactly the kind of native browser UI that can render oddly, get
    // silently blocked, or just be easy to miss/dismiss inside an embedded
    // webview like TornPDA's. Defined up here (not inside the gated panel
    // system further below) since it has to work even when nothing else in
    // this file has run yet - see the early `return` right after this
    // block for someone who isn't linked at all.
    //
    // This is the PRIMARY onboarding path (see the floating buttons below)
    // - it actually creates/links the Wartorn account itself via
    // registerWithWartorn, entirely from torn.com. Auto-linking from an
    // existing dashboard session (linkWartorn) is the secondary, optional
    // shortcut - it's just a link at the bottom of this panel now, not a
    // separate primary flow.
    function showManualLinkPanel() {
        if (document.getElementById('wt-manual-link-panel')) return;

        const overlay = document.createElement('div');
        overlay.id = 'wt-manual-link-panel';
        overlay.style.cssText = 'position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.75); z-index:10000000; display:flex; align-items:center; justify-content:flex-start;';

        const panel = document.createElement('div');
        panel.style.cssText = 'background:#15171c; border:1px solid #3a3f4b; border-left:3px solid #00e5ff; width:280px; max-width:85vw; padding:18px; box-shadow:0 10px 30px rgba(0,0,0,0.8); font-family:sans-serif; color:#ccc; box-sizing:border-box; transform:translateX(-100%); transition:transform 0.25s ease;';
        panel.innerHTML = `
            <div style="color:#00e5ff; font-weight:bold; font-size:1.05em; margin-bottom:10px;">🔑 Link Wartorn</div>
            <div style="font-size:0.85em; color:#aaa; margin-bottom:12px; line-height:1.4;">Paste your Torn API key - works whether you already have a Wartorn account or you're signing up for the first time. No need to visit the dashboard.</div>
            <input id="wt-manual-key-input" type="text" placeholder="Torn API key" style="width:100%; box-sizing:border-box; padding:8px; background:#0b0c10; border:1px solid #3a3f4b; border-radius:4px; color:#fff; font-size:0.9em; margin-bottom:10px;">
            <label style="display:flex; align-items:flex-start; gap:6px; font-size:0.78em; color:#aaa; margin-bottom:12px; cursor:pointer; line-height:1.3;">
                <input type="checkbox" id="wt-manual-tos" style="margin-top:2px; cursor:pointer;">
                <span>I agree to the <a href="${WARTORN_HOST}/login" target="_blank" style="color:#00e5ff;">Terms of Service</a></span>
            </label>
            <div style="display:flex; gap:8px;">
                <button id="wt-manual-key-save" style="flex:1; background:#00e5ff; color:#111; border:none; padding:8px; border-radius:4px; font-weight:bold; cursor:pointer;">Save &amp; Link</button>
                <button id="wt-manual-key-cancel" style="background:#252525; color:#ccc; border:1px solid #444; padding:8px 12px; border-radius:4px; cursor:pointer;">Cancel</button>
            </div>
            <div id="wt-manual-key-msg" style="font-size:0.8em; margin-top:8px; min-height:1.2em;"></div>
            <div style="margin-top:12px; padding-top:10px; border-top:1px solid #2a2d35; font-size:0.75em; text-align:center;">
                <a href="#" id="wt-manual-autolink" style="color:#888;">Already logged into the dashboard elsewhere? Auto-link instead</a>
            </div>
        `;

        overlay.appendChild(panel);
        document.body.appendChild(overlay);
        requestAnimationFrame(() => { panel.style.transform = 'translateX(0)'; });

        const close = () => {
            panel.style.transform = 'translateX(-100%)';
            setTimeout(() => overlay.remove(), 250);
        };
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
        document.getElementById('wt-manual-key-cancel').addEventListener('click', close);
        document.getElementById('wt-manual-autolink').addEventListener('click', (e) => {
            e.preventDefault();
            close();
            linkWartorn();
        });

        const input = document.getElementById('wt-manual-key-input');
        input.value = userApiKey || '';
        // Pre-check for a returning user re-opening this to change their
        // key - they've already agreed once to get this far.
        document.getElementById('wt-manual-tos').checked = !!userApiKey;
        input.focus();

        const saveBtn = document.getElementById('wt-manual-key-save');
        const save = async () => {
            const val = input.value.trim();
            const tosChecked = document.getElementById('wt-manual-tos').checked;
            const msg = document.getElementById('wt-manual-key-msg');
            if (!val) { msg.style.color = '#f44336'; msg.innerText = 'Please paste a key first.'; return; }
            // No hard client-side TOS gate here - a returning user who
            // already accepted it shouldn't have to recheck the box just
            // to change their key. The server is the real source of truth
            // (same as /api/login): it only actually requires tosAccepted
            // for an account that hasn't accepted the CURRENT version yet,
            // and its "Please accept..." message surfaces below via the
            // generic error branch if that's genuinely still needed.
            saveBtn.disabled = true;
            saveBtn.innerText = 'Verifying...';
            msg.style.color = '#aaa';
            msg.innerText = '';
            try {
                const res = await registerWithWartorn({ apiKey: val, tosAccepted: tosChecked, claimTrial: false });
                if (res.data && res.data.success) {
                    userApiKey = val;
                    safeGmSet('wt_api_key', userApiKey);
                    msg.style.color = '#4CAF50';
                    msg.innerText = 'Linked! Reloading...';
                    setTimeout(() => location.reload(), 700);
                    return;
                }
                if (res.data && res.data.requiresPayment) { renderPaywallView(panel, res.data, val, tosChecked); return; }
                msg.style.color = '#f44336';
                msg.innerHTML = (res.data && res.data.error) || 'Something went wrong. Please try again.';
            } catch (e) {
                msg.style.color = '#f44336';
                msg.innerText = 'Network error - please try again.';
            } finally {
                saveBtn.disabled = false;
                saveBtn.innerText = 'Save & Link';
            }
        };
        saveBtn.addEventListener('click', save);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
    }
    function linkWartornManually() {
        showManualLinkPanel();
    }

    safeRegisterMenuCommand(userApiKey ? '✅ Wartorn Linked (re-link)' : '🔑 Link Wartorn Account', linkWartornManually);
    safeRegisterMenuCommand('🔗 Auto-link from dashboard session', linkWartorn);
    // Previously the only way to clear a stored key was Tampermonkey's own
    // Storage tab (hidden unless it's out of Beginner config mode) or
    // DevTools. Genuinely useful for testing relink flows, not just a
    // one-off - GM_setValue (already granted) is enough, no need for the
    // separate GM_deleteValue grant since an empty string already reads as
    // "no key" everywhere this is checked.
    if (userApiKey) {
        safeRegisterMenuCommand('🔓 Unlink Wartorn', () => {
            safeGmSet('wt_api_key', '');
            location.reload();
        });
    }

    // Pasting a key directly (linkWartornManually) is the PRIMARY path now -
    // it works standalone, entirely from torn.com, for both an existing
    // account (re-linking a new device) and a brand new signup (see
    // registerWithWartorn/showManualLinkPanel below). Auto-link
    // (linkWartorn, opening the dashboard's login page) still exists as an
    // optional secondary shortcut for anyone who's already got the
    // dashboard open elsewhere and just wants to reuse that session - it's
    // the smaller, second button below, not the main entry point.
    if (!userApiKey) {
        const notice = document.createElement('div');
        notice.id = 'wt-link-notice';
        notice.style.cssText = 'position: fixed; z-index: 9999999; width: 60px; background: #15171c; border: 1px solid #00e5ff; border-radius: 6px; padding: 8px 6px; text-align: center; cursor: pointer; box-shadow: 0 4px 15px rgba(0,0,0,0.6);';
        notice.innerHTML = '<div style="font-size:1.3em; line-height:1;">🔑</div><div style="color:#00e5ff; font-size:0.65em; font-weight:bold; margin-top:4px; line-height:1.2;">Link Wartorn</div>';
        notice.title = 'Link or create your Wartorn account with your Torn API key.';
        notice.addEventListener('click', linkWartornManually);
        document.body.appendChild(notice);

        // Secondary/optional shortcut for someone who already has an active
        // dashboard login elsewhere and would rather reuse that session
        // than re-paste their key here. Skipped entirely on a confirmed
        // TornPDA run - it depends on GM storage bridging the key across
        // origins, which doesn't reliably work there (see isTornPDA above),
        // so showing it would just be a dead end that looks like it should
        // work. Everywhere else this is still unconditional (unverified,
        // not just "maybe TornPDA") since a false negative here only costs
        // an extra button, not a broken flow.
        if (!isTornPDA()) {
            const manualLink = document.createElement('div');
            manualLink.id = 'wt-link-manual';
            manualLink.style.cssText = 'position: fixed; z-index: 9999999; width: 60px; background: #15171c; border: 1px solid #666; border-radius: 6px; padding: 6px 4px; text-align: center; color: #888; font-size: 0.68em; font-weight: bold; cursor: pointer; line-height: 1.25; box-shadow: 0 4px 15px rgba(0,0,0,0.6);';
            manualLink.innerHTML = '<div style="font-size:1.1em; line-height:1;">🔗</div><div style="margin-top:3px;">Auto-link</div>';
            manualLink.title = 'Already logged into the Wartorn dashboard elsewhere? Auto-link from that session instead.';
            manualLink.addEventListener('click', linkWartorn);
            document.body.appendChild(manualLink);
        }
        applyCompanionAnchor();

        // This page's own script instance already decided "no key" at load
        // time - linking on wartorn.spiffer10.com's tab stashes the key via
        // GM storage, but doesn't touch THIS already-running page, so
        // without this it just sits there unlinked until manually
        // refreshed. Poll for the key showing up (works everywhere GM
        // storage itself works, unlike GM_addValueChangeListener which
        // isn't reliably available in every environment this runs in -
        // e.g. TornPDA) and reload automatically the moment it appears.
        const linkPollInterval = setInterval(() => {
            if (safeGmGet('wt_api_key', '')) {
                clearInterval(linkPollInterval);
                location.reload();
            }
        }, 2000);
        return;
    }
 
    // --- 3. CORE COMMUNICATION ENGINE ---
    function sendToWartorn(endpoint, payload) {
        GM_xmlhttpRequest({
            method: "POST",
            url: `${WARTORN_HOST}/api/companion/${endpoint}`,
            headers: { "Content-Type": "application/json", "x-wartorn-key": userApiKey, "x-wartorn-companion-version": COMPANION_VERSION },
            data: JSON.stringify(payload),
            onload: (res) => { if (res.status === 401) wtHandleUnauthorized(); }
        });
    }
 
    // --- 4. MODULE: ZERO-LATENCY MARKET SCRAPER ---
    // Previously gated on `index.php?page=people` - unrelated to the travel
    // agency market this actually scrapes, so this never fired in practice.
    // The item shop lives at sid=travel, but Torn's Travel Agency is a
    // single-page app: switching between the hub, a country, and that
    // country's shop never changes window.location.href, so a one-shot
    // check on load only ever catches whatever happened to already be
    // rendered at that instant. A MutationObserver watches for the shop's
    // markup actually appearing/updating instead, no matter how the user
    // navigated there.
    //
    // Confirmed live 2026-09-23 (real page markup pulled via DevTools) that
    // the selectors this used to read (.travel-agency-market, .items-list
    // li, .stck-amount) no longer exist at all - Torn's shop table now uses
    // CSS-module hashed class names (e.g. "cell___wu8_h") that churn on
    // every rebuild, so this reads the stable, semantic bits instead: each
    // cell carries a data-tt-content-type attribute ("stock", "name", ...)
    // regardless of build hash, and the country name lives on
    // document.body's own data-country attribute (confirmed present on
    // every travel-related page, not just this shop), not anything scraped
    // out of the shop markup itself.
    //
    // Confirmed live 2026-09-24 (real markup pulled from a live TornPDA
    // session, via a temporary debug endpoint) that data-tt-content-type
    // is missing ENTIRELY inside TornPDA's webview, on the exact same page
    // (identical cell/row classes otherwise) that has it on desktop -
    // scrapeItemMarket() was finding zero stock cells there as a result,
    // hence stock never updating. findShopRows() below tries the data
    // attribute first (desktop's existing, unchanged path) and only falls
    // back to a pure text/structure match - a screen-reader-only span
    // whose own text is exactly "stock", immediately followed by the
    // quantity - when that finds nothing. That fallback depends on
    // neither the data attribute nor any hashed class name, both of which
    // have now independently broken once already.
    function findShopRows() {
        const attrCells = document.querySelectorAll('[data-tt-content-type="stock"]');
        if (attrCells.length > 0) {
            return Array.from(attrCells).map(cell => ({ row: cell.closest('li') || cell.parentElement, stockText: cell.textContent }));
        }
        // Scanning every <span> on the whole page (a busy Torn page easily
        // has hundreds - icons, tooltips, chat, sidebar) to find the one
        // "stock" label per row, on every 500ms tick, was heavy enough to
        // visibly lock up the page on TornPDA. Anchoring on the item name
        // buttons instead (aria-controls="item-{id}-..." is far rarer -
        // roughly one per shop row) and scoping the label search to just
        // that one row's own handful of children cuts this from "scan the
        // whole document" down to "scan ~20-30 small subtrees".
        const rows = [];
        document.querySelectorAll('button[aria-controls^="item-"]').forEach(btn => {
            const row = btn.closest('li');
            if (!row) return;
            const label = Array.from(row.querySelectorAll('span')).find(el =>
                el.children.length === 0 && el.textContent.replace(/\u00a0/g, ' ').trim().toLowerCase() === 'stock'
            );
            if (!label) return;
            rows.push({ row, stockText: label.parentElement ? label.parentElement.textContent : '' });
        });
        return rows;
    }

    // Price column, same dual-strategy as findShopRows() above (a
    // data-tt-content-type attribute first, falling back to a plain
    // sr-only-label text match when that's missing - e.g. inside TornPDA's
    // webview). "cost"/"price" are a best-effort guess at Torn's actual
    // attribute/label name, following the same convention "stock" already
    // confirmed live - unverified against a real page as of 2026-10-29,
    // so this fails safe: if neither matches, the row just has no cost and
    // scrapeItemMarket() below skips it for new-item discovery exactly like
    // before this existed, never breaking the existing quantity-only scrape.
    function findRowCost(row) {
        const attrCell = row.querySelector('[data-tt-content-type="cost"]') || row.querySelector('[data-tt-content-type="price"]');
        let text = attrCell ? attrCell.textContent : null;
        if (!text) {
            const label = Array.from(row.querySelectorAll('span')).find(el =>
                el.children.length === 0 && ['cost', 'price'].includes(el.textContent.replace(/ /g, ' ').trim().toLowerCase())
            );
            text = label && label.parentElement ? label.parentElement.textContent : null;
        }
        if (!text) return null;
        const match = text.replace(/,/g, '').match(/\d+/);
        return match ? parseInt(match[0], 10) : null;
    }

    let lastMarketSignature = '';
    function scrapeItemMarket(shopRows) {
        const countryName = document.body && document.body.dataset && document.body.dataset.country;
        if (!countryName) return;
        const items = [];

        shopRows.forEach(({ row, stockText }) => {
            if (!row) return;
            // The image cell's filename is the most reliable id source (every
            // row has one, even a sold-out row that might be missing the
            // expandable name button's aria-controls) - the name button is
            // kept as a fallback in case the image ever fails to load/render.
            // Each also falls back from the data-attribute-scoped lookup to a
            // plain element lookup, same reasoning as findShopRows() above.
            const img = row.querySelector('[data-tt-content-type="item"] img') || row.querySelector('img');
            const imgMatch = img && img.src && img.src.match(/\/items\/(\d+)\//);
            const nameBtn = !imgMatch && (row.querySelector('[data-tt-content-type="name"] button[aria-controls]') || row.querySelector('button[aria-controls]'));
            const btnMatch = nameBtn && nameBtn.getAttribute('aria-controls') && nameBtn.getAttribute('aria-controls').match(/^item-(\d+)-/);
            const id = imgMatch ? parseInt(imgMatch[1], 10) : (btnMatch ? parseInt(btnMatch[1], 10) : null);
            if (!id) return;
            // Grabs the first run of digits in the cell's own text rather
            // than trying to strip an exact label - the sr-only "stock "
            // prefix (a non-breaking space, not a plain one) is otherwise
            // easy to get subtly wrong.
            const qtyMatch = stockText.replace(/,/g, '').match(/\d+/);
            if (!qtyMatch) return;
            // Cost is only needed for an item the server has never seen
            // before in this country (see POST /api/companion/market's new-
            // item branch) - sent whenever found, harmless/unused otherwise.
            const cost = findRowCost(row);
            items.push({ id: id, quantity: parseInt(qtyMatch[0], 10), cost: cost });
        });

        if (items.length === 0) return;

        // Skip sending a snapshot identical to the last one - the shop
        // re-renders on far more than just stock changing (price ticks,
        // countdowns), and this avoids a network call every time it does.
        const signature = countryName + '|' + items.map(i => i.id + ':' + i.quantity).sort().join(',');
        if (signature === lastMarketSignature) return;
        lastMarketSignature = signature;

        sendToWartorn('market', { country: countryName, items: items });
    }

    // Small 📊 button injected into each item row, opening a history/
    // planning modal - kept entirely separate from Torn's own name-button
    // click (which expands their own info panel) rather than hijacking
    // it, so this can't break if that interaction changes shape again.
    // Idempotent (checks for its own marker before adding) since this
    // runs on the same poll as the scraper above and rows aren't
    // recreated on every tick.
    function injectItemHistoryButtons(shopRows) {
        const countryName = document.body && document.body.dataset && document.body.dataset.country;
        if (!countryName) return;
        shopRows.forEach(({ row }) => {
            if (!row || row.querySelector('.wt-item-info-btn')) return;
            const img = row.querySelector('[data-tt-content-type="item"] img') || row.querySelector('img');
            const imgMatch = img && img.src && img.src.match(/\/items\/(\d+)\//);
            const nameCell = row.querySelector('[data-tt-content-type="name"]');
            const nameBtn = (nameCell && nameCell.querySelector('button[aria-controls]')) || row.querySelector('button[aria-controls]');
            const btnMatch = nameBtn && nameBtn.getAttribute('aria-controls') && nameBtn.getAttribute('aria-controls').match(/^item-(\d+)-/);
            const id = imgMatch ? parseInt(imgMatch[1], 10) : (btnMatch ? parseInt(btnMatch[1], 10) : null);
            // Falls back to the name button's own parent when there's no
            // data-tt-content-type="name" wrapper to append the 📊 button
            // to - see findShopRows() above for why that attribute can be
            // absent entirely.
            const targetCell = nameCell || (nameBtn && nameBtn.parentElement);
            if (!id || !targetCell) return;
            const itemName = (nameBtn ? nameBtn.textContent : targetCell.textContent).trim();
            const btn = document.createElement('span');
            btn.className = 'wt-item-info-btn';
            btn.textContent = '📊';
            btn.title = 'Wartorn: restock history & trip planner';
            btn.style.cssText = 'cursor:pointer; margin-left:8px; font-size:0.95em; vertical-align:middle; display:inline-block;';
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                showItemHistoryModal(countryName, id, itemName);
            });
            targetCell.appendChild(btn);
        });
    }

    // "Notify me when this is back in stock" tags, set from the dashboard's
    // Flights tab (🔔 button) - Map of YATA country code -> Set of tagged
    // item ids. Declared out here (not inside startCompanionFeatures,
    // where it used to live next to wtCompanyAddictionCache) because
    // marketTick's first synchronous call below runs on every sid=travel
    // page load regardless of whether startCompanionFeatures has even
    // started yet (it's gated behind an async server-reachability probe -
    // see its own comment) - a `let` declared inside that function isn't
    // in scope out here at all, not just not-yet-initialized, which is
    // what made every single tick throw "wtFlightTagsCache is not
    // defined" uncaught and abort the rest of this script's top-level
    // execution: why controls disappeared during a flight and the
    // price-history graphs stopped showing on abroad stock too, both
    // reported directly. The actual loader (loadFlightTags) still has to
    // live inside startCompanionFeatures, since it needs fetchFromWartorn
    // - it just writes into this outer variable via closure.
    let wtFlightTagsCache = null;

    // Highlights any shop row whose item is tagged for the country
    // currently being viewed - reuses the same id extraction each row
    // already needed for injectItemHistoryButtons just above, no new DOM
    // scan. Idempotent: it only ever adds/removes one class, based on the
    // tag list, so it's safe to call on every tick even though the item
    // rarely changes.
    const WT_COUNTRY_NAME_TO_CODE = { mexico: 'mex', cayman: 'cay', canada: 'can', hawaii: 'haw', 'united kingdom': 'uni', argentina: 'arg', switzerland: 'swi', japan: 'jap', china: 'chi', uae: 'uae', 'south africa': 'sou' };
    function highlightTaggedRows(shopRows) {
        if (!wtFlightTagsCache) return;
        const countryName = document.body && document.body.dataset && document.body.dataset.country;
        const code = countryName && WT_COUNTRY_NAME_TO_CODE[countryName.toLowerCase()];
        const tagged = code && wtFlightTagsCache.get(code);
        shopRows.forEach(({ row }) => {
            if (!row) return;
            const img = row.querySelector('[data-tt-content-type="item"] img') || row.querySelector('img');
            const imgMatch = img && img.src && img.src.match(/\/items\/(\d+)\//);
            const nameBtn = !imgMatch && (row.querySelector('[data-tt-content-type="name"] button[aria-controls]') || row.querySelector('button[aria-controls]'));
            const btnMatch = nameBtn && nameBtn.getAttribute('aria-controls') && nameBtn.getAttribute('aria-controls').match(/^item-(\d+)-/);
            const id = imgMatch ? parseInt(imgMatch[1], 10) : (btnMatch ? parseInt(btnMatch[1], 10) : null);
            row.classList.toggle('wt-tagged-row', !!(id && tagged && tagged.has(id)));
        });
    }

    // Draws the chart once, plus wires mousemove/mouseleave to redraw with
    // a hover indicator (a vertical guide, a dot on the line, and a
    // time+quantity tooltip) - matching torn-intel.com's own graph
    // interaction, not just the static area/line it was before.
    function renderHistoryChart(canvas, samples) {
        const ctx = canvas.getContext('2d');
        const w = canvas.width, h = canvas.height;
        canvas.onmousemove = null;
        canvas.onmouseleave = null;
        if (!samples || samples.length < 2) {
            ctx.clearRect(0, 0, w, h);
            ctx.fillStyle = '#666';
            ctx.font = '13px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText('Not enough history yet', w / 2, h / 2);
            return;
        }
        // Left/bottom padding for axis labels - the old version drew edge-
        // to-edge with no scale at all.
        const PAD_L = 46, PAD_R = 10, PAD_T = 10, PAD_B = 8;
        const plotW = w - PAD_L - PAD_R;
        const plotH = h - PAD_T - PAD_B;
        const minTs = samples[0].sampled_at;
        const maxTs = samples[samples.length - 1].sampled_at;
        const maxQty = Math.max(1, ...samples.map(s => s.quantity));
        const spanTs = Math.max(1, maxTs - minTs);
        const x = ts => PAD_L + ((ts - minTs) / spanTs) * plotW;
        const y = qty => PAD_T + plotH - (qty / maxQty) * plotH;

        function draw(hoverIdx) {
            ctx.clearRect(0, 0, w, h);

            // Y-axis gridlines/labels (0, half, max) - gives the shape an
            // actual scale instead of just a relative silhouette.
            ctx.strokeStyle = '#1e1e1e';
            ctx.lineWidth = 1;
            ctx.font = '11px sans-serif';
            ctx.textAlign = 'right';
            [0, 0.5, 1].forEach(f => {
                const gy = PAD_T + plotH * (1 - f);
                ctx.beginPath(); ctx.moveTo(PAD_L, gy); ctx.lineTo(w - PAD_R, gy); ctx.stroke();
                ctx.fillStyle = '#666';
                ctx.fillText(Math.round(maxQty * f).toLocaleString(), PAD_L - 8, gy + 4);
            });

            ctx.beginPath();
            ctx.moveTo(x(samples[0].sampled_at), PAD_T + plotH);
            samples.forEach(s => ctx.lineTo(x(s.sampled_at), y(s.quantity)));
            ctx.lineTo(x(samples[samples.length - 1].sampled_at), PAD_T + plotH);
            ctx.closePath();
            ctx.fillStyle = 'rgba(0,229,255,0.15)';
            ctx.fill();

            ctx.beginPath();
            ctx.strokeStyle = '#00e5ff';
            ctx.lineWidth = 2;
            samples.forEach((s, i) => {
                const px = x(s.sampled_at), py = y(s.quantity);
                if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
            });
            ctx.stroke();

            if (hoverIdx == null) return;
            const s = samples[hoverIdx];
            const px = x(s.sampled_at), py = y(s.quantity);

            ctx.strokeStyle = 'rgba(255,255,255,0.35)';
            ctx.lineWidth = 1;
            ctx.beginPath(); ctx.moveTo(px, PAD_T); ctx.lineTo(px, PAD_T + plotH); ctx.stroke();

            ctx.fillStyle = '#fff';
            ctx.beginPath(); ctx.arc(px, py, 4, 0, Math.PI * 2); ctx.fill();

            const label = new Date(s.sampled_at).toLocaleString([], { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + '  ·  ' + s.quantity.toLocaleString();
            ctx.font = 'bold 11px sans-serif';
            const tw = ctx.measureText(label).width + 14;
            let boxX = Math.min(Math.max(2, px - tw / 2), w - 2 - tw);
            const boxY = py > PAD_T + 26 ? py - 26 : py + 8;
            ctx.fillStyle = 'rgba(0,0,0,0.88)';
            ctx.fillRect(boxX, boxY, tw, 20);
            ctx.strokeStyle = '#00e5ff';
            ctx.strokeRect(boxX, boxY, tw, 20);
            ctx.fillStyle = '#fff';
            ctx.textAlign = 'left';
            ctx.fillText(label, boxX + 7, boxY + 14);
        }

        draw(null);

        canvas.onmousemove = (e) => {
            const rect = canvas.getBoundingClientRect();
            const mouseX = (e.clientX - rect.left) * (w / rect.width);
            let nearest = 0, nearestDist = Infinity;
            samples.forEach((s, i) => {
                const d = Math.abs(x(s.sampled_at) - mouseX);
                if (d < nearestDist) { nearestDist = d; nearest = i; }
            });
            draw(nearest);
        };
        canvas.onmouseleave = () => draw(null);
    }

    function showItemHistoryModal(countryName, itemId, itemName) {
        if (document.getElementById('wt-item-modal')) return;
        const overlay = document.createElement('div');
        overlay.id = 'wt-item-modal';
        overlay.style.cssText = 'position:fixed; inset:0; z-index:999999999; background:rgba(0,0,0,0.75); display:flex; align-items:center; justify-content:center; padding:20px;';
        overlay.innerHTML = `
            <div style="background:#15171c; border:1px solid #333; border-radius:10px; padding:22px; max-width:620px; width:100%; box-shadow:0 20px 60px rgba(0,0,0,0.7); font-family:sans-serif;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
                    <div style="color:#00e5ff; font-weight:bold; font-size:1.05em;">${itemName}</div>
                    <span id="wt-item-modal-close" style="cursor:pointer; color:#888; font-size:1.4em; line-height:1;">&times;</span>
                </div>
                <canvas id="wt-item-modal-chart" width="560" height="260" style="width:100%; height:260px; background:#0b0c10; border-radius:6px; display:block; cursor:crosshair;"></canvas>
                <div style="color:#555; font-size:0.7em; margin-top:6px;">Last 48h - stock quantity over time</div>
                <div id="wt-item-modal-restock" style="color:#00e5ff; font-size:0.85em; margin-top:8px;">Checking restock estimate...</div>
                <div style="display:flex; flex-direction:column; gap:10px; margin-top:16px; border-top:1px solid #333; padding-top:14px;">
                    <label style="display:flex; align-items:center; gap:8px; color:#ccc; font-size:0.85em; cursor:pointer;">
                        <input type="checkbox" id="wt-item-modal-ignore" style="cursor:pointer;">
                        Ignore this item in the Flight Planner
                    </label>
                    <button id="wt-item-modal-trip" style="background:#252525; border:1px solid #444; color:#00e5ff; padding:9px 12px; border-radius:4px; font-size:0.85em; font-weight:bold; cursor:pointer; text-align:left;">➕ Add to Time-On-Target Scheduler</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);
        const close = () => overlay.remove();
        document.getElementById('wt-item-modal-close').addEventListener('click', close);
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

        // Same wording as the dashboard's item modal (wfRestockLine in flight-planner.js).
        function restockLineText(restockAt) {
            if (!restockAt) return 'No restock estimate yet';
            const ms = restockAt - Date.now();
            if (ms <= 0) return 'Est. restock: any moment';
            const when = new Date(restockAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
            return 'Est. next restock: ' + when + ' (in ' + Math.floor(ms / 3600000) + 'h ' + Math.floor((ms % 3600000) / 60000) + 'm)';
        }
        const setRestockText = (t) => { const el = document.getElementById('wt-item-modal-restock'); if (el) el.textContent = t; };

        GM_xmlhttpRequest({
            method: 'GET',
            url: `${WARTORN_HOST}/api/public/stock-history?country=${encodeURIComponent(countryName)}&item=${itemId}&hours=48`,
            timeout: 8000,
            onload: (res) => {
                let data = null;
                try { data = JSON.parse(res.responseText); } catch (e) {}
                const canvas = document.getElementById('wt-item-modal-chart');
                if (canvas) renderHistoryChart(canvas, data && data.samples);
                setRestockText(data ? restockLineText(data.restockAt) : 'Restock estimate unavailable');
            },
            onerror: () => { const c = document.getElementById('wt-item-modal-chart'); if (c) renderHistoryChart(c, null); setRestockText('Restock estimate unavailable'); },
            ontimeout: () => { const c = document.getElementById('wt-item-modal-chart'); if (c) renderHistoryChart(c, null); setRestockText('Restock estimate unavailable'); }
        });

        // "Ignore" checkbox reflects/toggles the SAME hidden-items list the
        // Flight Planner's own filter modal reads/writes (see
        // /api/companion/hidden-items and wfSyncHiddenItems in
        // flight-planner.js) - genuinely shared state, not a separate
        // local-only toggle, despite this being a different origin.
        const ignoreCb = document.getElementById('wt-item-modal-ignore');
        const fetchHiddenItems = (cb) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url: `${WARTORN_HOST}/api/companion/hidden-items`,
                headers: { 'x-wartorn-key': userApiKey, 'x-wartorn-companion-version': COMPANION_VERSION },
                timeout: 8000,
                onload: (res) => {
                    if (res.status === 401) { wtHandleUnauthorized(); cb([]); return; }
                    let data = null;
                    try { data = JSON.parse(res.responseText); } catch (e) {}
                    cb((data && data.items) || []);
                },
                onerror: () => cb([]),
                ontimeout: () => cb([])
            });
        };
        fetchHiddenItems(items => { ignoreCb.checked = items.includes(itemName); });
        ignoreCb.addEventListener('change', () => {
            fetchHiddenItems(items => {
                let next = items.filter(x => x !== itemName);
                if (ignoreCb.checked) next.push(itemName);
                GM_xmlhttpRequest({
                    method: 'POST',
                    url: `${WARTORN_HOST}/api/companion/hidden-items`,
                    headers: { 'x-wartorn-key': userApiKey, 'Content-Type': 'application/json', 'x-wartorn-companion-version': COMPANION_VERSION },
                    data: JSON.stringify({ items: next }),
                    timeout: 8000,
                    onload: (res) => { if (res.status === 401) wtHandleUnauthorized(); }
                });
            });
        });

        // "Trip planner" hands off to the dashboard's own Time-On-Target
        // scheduler - this side has no access to window.flightDataRows/
        // populateScheduler (a different origin, and no DOM to reach into
        // even with GM storage bridging that), so it just leaves a
        // pending request for the dashboard-side companion instance to
        // pick up and act on (see the DASHBOARD HANDSHAKE block above).
        const tripBtn = document.getElementById('wt-item-modal-trip');
        tripBtn.addEventListener('click', () => {
            safeGmSet('wt_pending_scheduler_target', { country: countryName, itemName: itemName, ts: Date.now() });
            tripBtn.disabled = true;
            tripBtn.innerText = '✓ Sent to Scheduler';
            tripBtn.style.color = '#4CAF50';
            tripBtn.style.borderColor = '#4CAF50';
            tripBtn.style.cursor = 'default';
        });
    }

    if (/sid=travel/.test(window.location.href)) {
        // A plain 500ms poll instead of a MutationObserver - a restock
        // doesn't add/remove any DOM nodes, React just updates the stock
        // cell's own text content in place, which a { childList: true }
        // observer (the previous approach) never sees fire at all. This
        // isn't nearly as wasteful as it sounds: scrapeItemMarket() itself
        // already no-ops (no network call) unless the actual quantities
        // changed since the last scrape, so a live shop page is the only
        // place this runs at all, and it's cheap even there (a few dozen
        // cells, not thousands).
        //
        // A plain setInterval on the main thread is exactly what stops
        // updating while this tab is unfocused - Chrome throttles a
        // backgrounded page's own timers hard (clamped to roughly once a
        // minute after a few minutes away), which is fine for most things
        // but defeats the entire point here. A dedicated Worker's own
        // timers aren't subject to that same page-visibility throttling,
        // so the actual 500ms tick lives there instead - it has no DOM
        // access of its own, so it just posts a message back for the main
        // thread to do the real scrape on. Falls back to the plain timer
        // if Worker construction is blocked for any reason (e.g. a
        // restrictive CSP) - at least keeps working while focused instead
        // of losing the feature outright.
        // Confirmed live 2026-09-23: the Worker tick keeps firing at the
        // real 500ms rate regardless of focus (verified via a temporary
        // tick-counter log, since removed) - Torn's own page apparently
        // pauses refreshing the stock numbers it displays while
        // backgrounded too, so there's nothing newer to find while
        // hidden regardless of how fast this polls. That's Torn's own
        // ceiling, not something pollable around from here.
        // Computed once and shared - findShopRows() was being called twice
        // per tick (once from each function below), doubling the cost of
        // an already-expensive DOM scan for no reason.
        const marketTick = () => {
            const shopRows = findShopRows();
            scrapeItemMarket(shopRows);
            injectItemHistoryButtons(shopRows);
            highlightTaggedRows(shopRows);
        };
        marketTick();
        // The try/catch below only catches Worker CONSTRUCTION throwing -
        // in TornPDA's webview it's been reported not to scrape stock at
        // all past the first tick, with no error logged anywhere, which
        // points at the worker being silently blocked from actually
        // running its blob: script (e.g. a strict worker-src CSP) rather
        // than failing to construct. New Worker(...) succeeds, onmessage
        // just never fires, and nothing here would ever know. Skipping
        // straight to the plain-timer fallback there avoids betting on a
        // failure mode with no way to detect it - and TornPDA's webview is
        // the visible foreground app while it's actually being used, not a
        // backgrounded browser tab, so the throttling the Worker exists to
        // route around doesn't apply there anyway.
        if (isTornPDA()) {
            setInterval(marketTick, 500);
        } else {
            try {
                const worker = new Worker(URL.createObjectURL(new Blob(
                    ['setInterval(() => postMessage(1), 500);'],
                    { type: 'application/javascript' }
                )));
                worker.onmessage = marketTick;
            } catch (e) {
                setInterval(marketTick, 500);
            }
        }
    }

    // --- 5. MODULE: LEFT-EDGE CONDENSED PANELS ---
    // Three small buttons stacked under the ghost logo, each opening a
    // slide-out panel: War Targets (enemy members under your own current
    // power level, strongest-beatable-first, abbreviated status - the same
    // filter as the Priority Target box on the dashboard's War tab, not a
    // full roster dump - plus a call/release button per target so the
    // faction doesn't pile multiple hits onto the same person - or toggle
    // to a compact 2-column view showing our own faction's status
    // alongside enemies, both with an online/idle/offline dot), Chain
    // Targets (the FFScouter-scouted target
    // list), and Chain Hits (call a hit number in the 10-hit buildup before
    // a chain milestone, and vote on who takes the bonus-awarding hit -
    // same shared chain_hit_calls/chain_bonus_votes state the dashboard's
    // own buildup UI reads/writes). Bars/cooldowns were dropped from here -
    // that's already visible on Torn's own page. Skipped specifically on
    // the attack popup (matched by window.name, the exact name every
    // window.open() call in this app and the dashboard uses for it) since
    // that's a small, single-purpose window where this would just be
    // clutter. Previously checked `!window.opener` instead, which also
    // hid every button inside TornPDA's embedded browser - that webview
    // apparently sets window.opener on its own for unrelated reasons, so a
    // generic "has an opener" check was too broad a net. A fourth button,
    // ⚙️ Settings, holds panel width/height/font size/opacity, the Chain
    // Targets FF value, the two War Targets toggles above, and two sound
    // alerts (flight landing, chain timeout warning) ported from the
    // dashboard's own audio alerts so they work while browsing torn.com
    // directly.
    if (window.name !== 'attack_window') {
        // Everything below (side panels, chat, OC/flight/radio polling, all
        // of it) is gated behind a fast reachability probe first - reported
        // live 2026-10-13: while the Wartorn server was down for planned
        // maintenance (a CPU swap), this module's many recurring polls
        // (each with its own ~8-10s timeout, across however many Torn tabs
        // happened to be open) piled up enough pending/timing-out requests
        // to visibly lock up OTHER, unrelated userscripts too - almost
        // certainly by saturating whatever shared queue/concurrency limit
        // the script manager's background process uses for GM_xmlhttpRequest
        // across every script, not just this one. A short (2s) probe here
        // means a dead server gets noticed and the whole module quietly
        // never starts, instead of every individual feature discovering the
        // outage on its own, slowly, over and over, on every tab.
        function startCompanionFeatures() {
        // OC Master/Issues state - declared here, well before
        // injectSidePanels() (which unconditionally calls
        // wtUpdateOcIssuesBadge() on every page load, and reopens any
        // panel - including OC Issues - that was left open before this
        // navigation) rather than down near wtCheckOcAccessStatus/
        // wtFetchOcCrimes where they're actually assigned. Those are plain
        // `let`s, not hoisted the way a function declaration is - having
        // them declared AFTER injectSidePanels()'s call site meant every
        // page load hit a "Cannot access before initialization" TDZ
        // ReferenceError the instant wtUpdateOcIssuesBadge() (or a reopened
        // OC Issues panel's renderOcIssuesPanel()) touched them, which
        // silently aborted everything else in injectSidePanels() (and
        // startCompanionFeatures() after it) for that page load - exactly
        // why a panel left open showed stuck on "Loading..." after
        // navigating, not just OC Issues specifically. Same class of bug as
        // the wtUpdateChatVisibility cross-scope fix earlier (v4.9.1) -
        // the fix there was narrowing a dependency; here it's hoisting one
        // above where it's first needed.
        let wtHasOcView = false;
        let wtCanReceiveOcAlerts = false;
        let wtOcCrimesTimer = null;
        let wtOcCrimesCache = [];
        let wtOcIssueList = [];
        // Same class of bug, same fix, this time hitting the Flights panel -
        // confirmed live via a console screenshot ("Cannot access
        // 'travelLandAtMs' before initialization", thrown from
        // flightStateMode via a reopened Flights panel's renderFlightsPanel,
        // the exact injectSidePanels()-reopens-a-left-open-panel path
        // described above). These three used to live far below, next to
        // checkTravelStatus (the code that actually SETS them) - fine for
        // that code's own later reads, not for flightStateMode's much
        // earlier one.
        let travelLandAtMs = null;
        let travelDestination = null;
        let wtIsFlying = false;
        // One quick, immediate retry on a timeout/network error before
        // actually giving up - reported directly as panels (War Targets'
        // "Our Faction" column among them) "sometimes" failing to load,
        // which this function previously surfaced as a hard, un-retried
        // failure on the very first blip. A one-off network hiccup on a
        // mobile connection (TornPDA's own webview is the prime suspect -
        // see isTornPDA() and its other quirk-handling throughout this
        // file) is exactly the kind of thing a single retry fixes for
        // free, same "a few fast retries cost nothing when it just works"
        // philosophy already used by wtProbeServerInitial's startup retry.
        // Never retries a 401 (unauthorized) or a bad JSON body (res
        // arrived fine, so retrying would just get the identical answer) -
        // only onerror/ontimeout, which are the actually-transient cases.
        function fetchFromWartorn(endpoint, timeoutMs = 10000, _isRetry) {
            return new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: `${WARTORN_HOST}/api/companion/${endpoint}`,
                    headers: { 'x-wartorn-key': userApiKey, 'x-wartorn-companion-version': COMPANION_VERSION },
                    timeout: timeoutMs,
                    onload: (res) => {
                        if (res.status === 401) { wtHandleUnauthorized(); reject(new Error('unauthorized')); return; }
                        try { resolve(JSON.parse(res.responseText)); }
                        catch (e) { reject(e); }
                    },
                    onerror: () => {
                        if (!_isRetry) { fetchFromWartorn(endpoint, timeoutMs, true).then(resolve, reject); return; }
                        reject(new Error('network error'));
                    },
                    ontimeout: () => {
                        if (!_isRetry) { fetchFromWartorn(endpoint, timeoutMs, true).then(resolve, reject); return; }
                        reject(new Error('timeout'));
                    }
                });
            });
        }

        // Same as sendToWartorn() but resolves with the response instead of
        // firing and forgetting - calling/voting on a chain hit needs to
        // know whether it actually succeeded (someone else may have already
        // claimed that exact hit number) so the panel can react.
        function postToWartorn(endpoint, payload) {
            return new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'POST',
                    url: `${WARTORN_HOST}/api/companion/${endpoint}`,
                    headers: { 'Content-Type': 'application/json', 'x-wartorn-key': userApiKey, 'x-wartorn-companion-version': COMPANION_VERSION },
                    data: JSON.stringify(payload),
                    timeout: 10000,
                    onload: (res) => {
                        if (res.status === 401) { wtHandleUnauthorized(); reject(new Error('unauthorized')); return; }
                        let data = {};
                        try { data = JSON.parse(res.responseText); } catch (e) {}
                        resolve({ status: res.status, data });
                    },
                    onerror: () => reject(new Error('network error')),
                    ontimeout: () => reject(new Error('timeout'))
                });
            });
        }

        // Only the Vendettas panel needs an actual DELETE (removing a saved
        // target) - everything else so far only ever GETs or POSTs.
        function deleteFromWartorn(endpoint) {
            return new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: 'DELETE',
                    url: `${WARTORN_HOST}/api/companion/${endpoint}`,
                    headers: { 'x-wartorn-key': userApiKey, 'x-wartorn-companion-version': COMPANION_VERSION },
                    timeout: 10000,
                    onload: (res) => {
                        if (res.status === 401) { wtHandleUnauthorized(); reject(new Error('unauthorized')); return; }
                        let data = {};
                        try { data = JSON.parse(res.responseText); } catch (e) {}
                        resolve({ status: res.status, data });
                    },
                    onerror: () => reject(new Error('network error')),
                    ontimeout: () => reject(new Error('timeout'))
                });
            });
        }

        // Short client-side cache so re-opening a panel (or the 1s countdown
        // tick re-render below) doesn't re-hit the backend every time -
        // war-status and targets are shared straight from the same
        // fetchCached()/fetchFfScouter()-backed handlers the dashboard itself
        // polls, so this is purely to avoid redundant round-trips, not a
        // second rate limit.
        const PANEL_CACHE_TTL = 20000;
        const panelCache = {};
        // War-aware polling for checkLiveAlerts (the logo danger indicator) below -
        // mirrors the dashboard's own wfRateConfig (backend/server.js's apiRateConfig),
        // fetched once per page load since this value rarely changes and every
        // poller below just re-reads this object on each tick.
        let wtRateConfig = { dashboardPollMs: 30000, dashboardPollMsWar: 4000, dashboardPollMsBurst: 2000 };
        fetchFromWartorn('rate-config').then(d => { if (d && d.config) Object.assign(wtRateConfig, d.config); }).catch(() => {});
        let wtLastWarActive = false;
        let wtLastInBurst = false;
        // Torn's server clock vs this machine's local clock - a countdown
        // computed against a drifted local clock won't "match reality"
        // (Torn's own on-page timers), so this is captured whenever
        // war-status hands back a server_time and applied to every
        // countdown below instead of raw Date.now(). Chain Targets doesn't
        // carry its own server_time, so it rides on whatever the War
        // Targets panel last supplied - close enough, since this is
        // correcting clock drift (typically well under a minute), not
        // network latency.
        let serverClockOffsetMs = 0;
        function nowServerMs() { return Date.now() + serverClockOffsetMs; }
        // data.user_cooldowns.server_time is only ever non-zero while the
        // backend's companion-self-status skip path happens to be active for
        // THIS user (see backend/server.js's currentWarHandler) - the rest of
        // the time it reads as a flat 0 (Torn's /user endpoint never actually
        // returns this field), silently leaving serverClockOffsetMs
        // uncorrected. Every one of this file's own clock-offset call sites
        // used to read user_cooldowns.server_time alone for that reason -
        // confirmed live (2026-10-25) as a real cause of "timer not matching
        // Torn" that a page reload couldn't fix on its own, since the next
        // poll just read the same always-zero field again. data.chain.
        // server_time (from the same response) is reliably fresh - same
        // defensive Math.max() the dashboard (index.html) already does.
        function wfBestServerTimeSecs(data) {
            const a = (data && data.user_cooldowns && data.user_cooldowns.server_time) || 0;
            const b = (data && data.chain && data.chain.server_time) || 0;
            return Math.max(a, b);
        }
        // War Targets' chain display re-renders every 1s (startWindowTick),
        // but getPanelData('war', ...) caches its response for 20s -
        // formatDuration(data.chain.timeout) on the raw cached value looked
        // frozen for stretches of ~20s at a time, then jumped, instead of
        // ticking down smoothly. Anchoring to an absolute target epoch
        // (computed once, only when the underlying data object actually
        // changes - i.e. a real fetch happened, not a cache hit) and
        // recomputing "remaining" against the live clock on every render
        // fixes that, same pattern as every other countdown in this file.
        let companionChainAnchorData = null;
        // Freshest known chain snapshot, fed by whichever poller last got a
        // real fetch - checkLiveAlerts (war-status, 30s/4s/2s), the fast
        // quick-chain overdrive poll, or this panel's own fetch below.
        // Every chain-timer display reads this through getBestChainAnchor()
        // instead of trusting whichever ONE source it happened to be wired
        // to, so none of them can serve something staler than what another
        // poller already knows. See the matching writeup further down
        // (next to pollCompanionQuickChain) - confirmed live 2026-11-02 as
        // the fix for the chain timer "often lagging behind reality."
        // Anchored to nowServerMs() AT NOTE TIME, never to a source's own
        // absolute "server_time" field - confirmed live 2026-11-02 that
        // mixing bases caused big jumps (5:00 -> 2:34 -> 4:59), not just
        // small jitter. Quick-chain's server_time is Torn's own real
        // clock; war-status's chain.server_time is the BACKEND's Date.now()
        // re-stamped on every return (decayCachedChain) - neither is
        // guaranteed to agree with the CLIENT's own nowServerMs() closely
        // enough for absolute-epoch arithmetic against it, even though
        // nowServerMs() itself is calibrated from these same responses.
        // Treating timeoutSecs/cooldownSecs as "seconds remaining as of
        // right now" and adding them straight onto the client's own
        // already-consistent clock (same thing the original, single-
        // source version of this code always did) sidesteps that - the
        // only error this can introduce is however stale that one
        // specific reading was when it was fetched (bounded, a few
        // seconds at most), never a cross-source clock mismatch.
        let companionChainKnownState = null; // { count, cooldownEndMs, expiryMs, fetchedAtMs }
        function noteChainSnapshot(current, timeoutSecs, cooldownSecs, fetchedAtMs) {
            if (companionChainKnownState && fetchedAtMs < companionChainKnownState.fetchedAtMs) return;
            const nowMs = nowServerMs();
            companionChainKnownState = {
                count: current || 0,
                cooldownEndMs: cooldownSecs > 0 ? nowMs + cooldownSecs * 1000 : 0,
                expiryMs: timeoutSecs > 0 ? nowMs + timeoutSecs * 1000 : 0,
                fetchedAtMs
            };
        }
        function getBestChainAnchor() {
            return companionChainKnownState;
        }
        function secsUntil(untilEpochSecs) {
            if (!untilEpochSecs) return null;
            const diff = untilEpochSecs - Math.floor(nowServerMs() / 1000);
            return diff > 0 ? diff : null;
        }
        // Some panels also keep their last result in browser storage, so a page
        // change (a fresh script run with an empty in-memory cache) can reuse it
        // instead of refetching everything at once. Only the targets list and war
        // status - and only for a short window, so they stay current. Scoped to
        // the API key so two accounts in one browser never see each other's data.
        const PERSIST_TTL = { targets: 60000, war: PANEL_CACHE_TTL };
        function persistTtlFor(cacheKey) {
            if (cacheKey === 'war') return PERSIST_TTL.war;
            if (cacheKey.indexOf('targets') === 0) return PERSIST_TTL.targets;
            return 0;
        }
        function panelPersistStoreKey() { return 'wt_panel_persist_' + String(userApiKey || '').slice(-8); }
        function readPersistedPanel(cacheKey) {
            const ttl = persistTtlFor(cacheKey);
            if (!ttl) return null;
            const store = safeGmGet(panelPersistStoreKey(), {});
            const entry = store && store[cacheKey];
            if (!entry || !entry.data || (Date.now() - entry.ts) >= ttl) return null;
            return entry;
        }
        function writePersistedPanel(cacheKey, entry) {
            const ttl = persistTtlFor(cacheKey);
            if (!ttl) return;
            // _wtId is a per-page-load counter used for render keys - never persist it.
            const data = Object.assign({}, entry.data);
            delete data._wtId;
            const store = safeGmGet(panelPersistStoreKey(), {});
            const now = Date.now();
            Object.keys(store).forEach(k => { if (!store[k] || (now - store[k].ts) >= 60000) delete store[k]; });
            store[cacheKey] = { data, ts: entry.ts };
            safeGmSet(panelPersistStoreKey(), store);
        }
        // Drops a stored copy so the next read goes to the server (used by the live refresh timers).
        function forgetPersistedPanel(cacheKey) {
            const store = safeGmGet(panelPersistStoreKey(), {});
            if (store && store[cacheKey]) { delete store[cacheKey]; safeGmSet(panelPersistStoreKey(), store); }
        }
        async function getPanelData(cacheKey, endpoint, timeoutMs) {
            const cached = panelCache[cacheKey];
            if (cached && (Date.now() - cached.ts) < PANEL_CACHE_TTL) return cached.data;
            // Only the first read after a page change uses the stored copy. Once this page
            // has its own entry (even an expired one), reads go to the server as before.
            const persisted = cached ? null : readPersistedPanel(cacheKey);
            if (persisted) {
                // The server clock offset is worked out from the fetch time, so a
                // stored snapshot gives it the same way, using when it was fetched.
                if (cacheKey === 'war') {
                    const st = wfBestServerTimeSecs(persisted.data);
                    if (st) serverClockOffsetMs = (st * 1000) - persisted.ts;
                }
                panelCache[cacheKey] = persisted;
                return persisted.data;
            }
            const data = await fetchFromWartorn(endpoint, timeoutMs);
            if (cacheKey === 'war') {
                const st = wfBestServerTimeSecs(data);
                if (st) serverClockOffsetMs = (st * 1000) - Date.now();
            }
            panelCache[cacheKey] = { data, ts: Date.now() };
            writePersistedPanel(cacheKey, panelCache[cacheKey]);
            return data;
        }

        // Chain timeout display only (not tied to any target's clock-drift-
        // sensitive countdown) - human "4m 12s" style is fine there.
        function formatDuration(totalSecs) {
            if (!totalSecs || totalSecs <= 0) return null;
            const h = Math.floor(totalSecs / 3600);
            const m = Math.floor((totalSecs % 3600) / 60);
            const s = Math.floor(totalSecs % 60);
            if (h > 0) return `${h}h ${m}m`;
            if (m > 0) return `${m}m ${s}s`;
            return `${s}s`;
        }
        // "Xm Ys left" for a target call, using the same calledAt+ttlMs the
        // backend already returns (and now uses itself to auto-expire a
        // call) - lets someone judge whether it's worth waiting on a call
        // or it's about to lapse, instead of just seeing a name with no
        // sense of how fresh the claim is.
        function targetCallRemainingLabel(call) {
            const ttlMs = companionTargetCalls.ttlMs || (5 * 60 * 1000);
            const remainingSecs = Math.floor((call.calledAt + ttlMs - Date.now()) / 1000);
            const label = formatDuration(remainingSecs);
            return label ? `${label} left` : 'expiring';
        }
        // Same 24h "can't stack energy/drugs" cooldown as the dashboard's
        // OD badge (getOdCooldownRemainingMs in index.html) - kept as an
        // icon-only badge here (hover for the exact time left) since the
        // panel's rows are tighter than the dashboard's roster table.
        const OD_COOLDOWN_MS = 24 * 60 * 60 * 1000;
        function getOdCooldownRemainingMs(lastOd) {
            if (!lastOd || lastOd <= 0) return 0;
            const remaining = (lastOd + OD_COOLDOWN_MS) - Date.now();
            return remaining > 0 ? remaining : 0;
        }
        function odBadgeHtml(lastOd) {
            const remainingMs = getOdCooldownRemainingMs(lastOd);
            if (remainingMs <= 0) return '';
            const rHrs = Math.floor(remainingMs / 3600000);
            const rMins = Math.floor((remainingMs % 3600000) / 60000);
            return `<span style="font-size:1.1em; margin-left:4px; cursor:help; filter: drop-shadow(0 0 3px rgba(233,30,99,0.5));" title="OD cooldown: ${rHrs}h ${rMins}m left - can't stack energy/drugs until this clears">💊</span>`;
        }

        // Same continuous blue->green->red gradient as the dashboard's own
        // getFFColour() (frontend/index.html) - ported here rather than
        // shared, since this is a standalone userscript with no access to
        // that file. Keep these two in sync if the dashboard's ever tuned.
        function getFFColour(value) {
            let r, g, b;
            if (value <= 1) { r = 0x28; g = 0x28; b = 0xc6; }
            else if (value <= 3) {
                const t = (value - 1) / 2;
                r = 0x28; g = Math.round(0x28 + (0xc6 - 0x28) * t); b = Math.round(0xc6 - (0xc6 - 0x28) * t);
            } else if (value <= 5) {
                const t = (value - 3) / 2;
                r = Math.round(0x28 + (0xc6 - 0x28) * t); g = Math.round(0xc6 - (0xc6 - 0x28) * t); b = 0x28;
            } else { r = 0xc6; g = 0x28; b = 0x28; }
            return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1).toUpperCase()}`;
        }
        function ffBadgeHtml(ffScore) {
            if (!ffScore || ffScore <= 0) return '';
            const ffColor = getFFColour(ffScore);
            // Text only, no box - sits beside the name rather than on the
            // status line, which got cluttered next to a long travel status
            // ("TRN > USA 00:27") when this was a bordered badge there.
            return `<span style="color:${ffColor}; font-size:0.85em; font-weight:normal; margin-left:5px;" title="Fair Fight">FF ${Number(ffScore).toFixed(2)}</span>`;
        }
        function levelTextHtml(level) {
            if (!level || level <= 0) return '';
            return `<span style="color:#888; font-size:0.85em; font-weight:normal; margin-left:5px;" title="Level">Lv ${level}</span>`;
        }
        // H:MM:SS - hospital/jail countdowns run down to the second.
        function formatHMS(totalSecs) {
            if (totalSecs == null || totalSecs <= 0) return null;
            totalSecs = Math.floor(totalSecs);
            const h = Math.floor(totalSecs / 3600);
            const m = Math.floor((totalSecs % 3600) / 60);
            const s = totalSecs % 60;
            return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
        }
        // Same country list/matching syntax as the backend's own
        // syncFactionMembersToDb() - keeps destination parsing consistent
        // with however server.js already reads Torn's status descriptions.
        const COUNTRY_ABBR = {
            mexico: 'MEX', cayman: 'CAY', canada: 'CAN', hawaii: 'HAW',
            'united kingdom': 'UK', argentina: 'ARG', switzerland: 'SWI',
            japan: 'JPN', china: 'CHN', uae: 'UAE', 'south africa': 'SA'
        };
        function parseDestination(desc) {
            const d = String(desc || '').toLowerCase();
            for (const name in COUNTRY_ABBR) {
                if (d.includes(name)) return COUNTRY_ABBR[name];
            }
            return null;
        }
        // Opens the same small attack popup the dashboard's own Attack
        // button does (page.php?sid=attack, not a full new tab) - the
        // previous loader2.php?sid=getInAttack URL was an old, no-longer-
        // working endpoint. This has to be a real click listener rather
        // than an inline onclick="" string: Tampermonkey scripts commonly
        // run in a sandboxed scope separate from the page's own `window`,
        // so a function referenced from injected HTML's onclick attribute
        // wouldn't resolve. Buttons instead carry a data-attack-id and get
        // wired up via wireAttackButtons() after every render.
        function attackButtonHtml(id) {
            return `<span class="wt-attack-btn" data-attack-id="${id}" style="background:#4CAF50; color:#fff; padding:0 12px; border-radius:4px; font-size:1.05em; font-weight:bold; white-space:nowrap; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; box-sizing:border-box;">⚔️</span>`;
        }
        // Populated by renderWarTargetsPanel() from /api/companion/target-calls -
        // shared here so EVERY attack button (War Targets and Chain Targets
        // alike) warns before piling onto a target someone else already
        // called, not just the panel that happens to fetch the data.
        let companionTargetCalls = { calls: {}, myPlayerId: null, ttlMs: 5 * 60 * 1000 };

        // Mirrors the dashboard's own favorites (GET /api/companion/favorites,
        // a read-only view of the same user_preferences row) so War/Chain
        // Targets can star and prioritize the same people someone already
        // favorited on the dashboard, instead of having no concept of
        // favorites at all. Rides getPanelData's own 20s cache like every
        // other panel data source, so this doesn't add its own extra polling.
        let companionFavorites = [];
        let companionFavoritesFetchedAt = 0;
        async function refreshCompanionFavorites() {
            if (Date.now() - companionFavoritesFetchedAt < 10000) return;
            try {
                const data = await fetchFromWartorn('favorites');
                companionFavorites = (data && Array.isArray(data.favorites)) ? data.favorites.map(Number) : [];
                companionFavoritesFetchedAt = Date.now();
            } catch (e) {}
        }
        function isFavorited(id) {
            return companionFavorites.includes(Number(id));
        }

        // Item hotbar favorites (Inventory/Armory quick-use bar) - separate
        // list from the player-id favorites above. Same 10s cache gate.
        let wtItemFavorites = [];
        let wtItemFavoritesFetchedAt = 0;
        async function refreshItemFavorites(force) {
            if (!force && Date.now() - wtItemFavoritesFetchedAt < 10000) return;
            try {
                const data = await fetchFromWartorn('item-favorites');
                wtItemFavorites = (data && Array.isArray(data.items)) ? data.items : [];
                wtItemFavoritesFetchedAt = Date.now();
            } catch (e) {}
        }
        async function wtToggleItemFavorite(name, favorite, icon, variant, source, category) {
            const v = variant || '';
            const src = source || '';
            const cat = category || null;
            try {
                await postToWartorn('item-favorites', { name, favorite, icon: icon || '', variant: v, source: src, category: cat });
                const matches = it => it.name === name && (it.variant || '') === v && (it.source || '') === src;
                wtItemFavorites = favorite
                    ? wtItemFavorites.filter(it => !matches(it)).concat([{ name, icon: icon || '', variant: v, source: src, category: cat }])
                    : wtItemFavorites.filter(it => !matches(it));
                wtItemFavoritesFetchedAt = Date.now();
            } catch (e) {}
        }
        // Full-list overwrite for drag-reorder - sends the client's own
        // already-correct array back as-is so the new order persists
        // server-side (same user_preferences row, so it syncs across
        // devices exactly like the favorites themselves already do).
        async function wtSaveItemFavoritesOrder() {
            try { await postToWartorn('item-favorites/reorder', { items: wtItemFavorites }); } catch (e) {}
        }

        // War Targets panel view mode - persisted via GM_setValue so the
        // choice sticks across page loads instead of resetting on every
        // torn.com navigation.
        let showFactionStatusPanel = safeGmGet('wt_show_faction_status', false);
        // Defaults on to match the panel's original always-beatable-only
        // behavior - turning it off is what's new, not the other way
        // around, so nobody who never touches this setting sees a change.
        let beatableOnlyFilter = safeGmGet('wt_beatable_only', true);
        // Same "Targets Only (Hide stats > effective)" toggle the dashboard
        // has next to its own base-stat one - caps the beatable filter at
        // effective_user_stat (temp modifiers applied, e.g. boosters)
        // instead of the raw base total. Off by default, same as the
        // dashboard's own default for this specific checkbox.
        let beatableUseEffective = safeGmGet('wt_beatable_effective', false);
        // FF, Level, and status next to the name/status line in War
        // Targets - FF and Level default OFF (opt-in clutter), status
        // defaults ON since hiding it is the new behavior, not showing it.
        let showFfScore = safeGmGet('wt_show_ff', false);
        let showEnemyLevel = safeGmGet('wt_show_level', false);
        let showStatus = safeGmGet('wt_show_status', true);

        // All settings below live in one place (the ⚙️ Settings panel) -
        // these are just the persisted values, all defaulting to whatever
        // the panel already looked/behaved like before this existed, so
        // nobody who never opens Settings sees any change. Width/height
        // are no longer settings at all - every window is individually
        // resizable now (see makeWindowDraggable), so a global default
        // only matters for a window's very first open (see
        // getWindowGeometryStyle).
        let fontSizeSetting = safeGmGet('wt_font_size', 14);
        let opacitySetting = safeGmGet('wt_panel_opacity', 0.9);
        let chainFfSetting = safeGmGet('wt_chain_ff', 3.0);
        let chainBarEnabled = safeGmGet('wt_show_chain_bar', false);
        // Sound alerts default OFF - opt-in, since audio surprising someone
        // mid-browsing is worse than them having to turn it on once.
        let flightSoundEnabled = safeGmGet('wt_flight_sound', false);
        let chainSoundEnabled = safeGmGet('wt_chain_sound', false);
        let chainHitsSirenEnabled = safeGmGet('wt_chain_hits_siren', false);
        // Per-device display preference (not synced server-side, unlike the
        // favorites/order themselves) - 'item-armory-only' (default) only
        // shows the bar on the matching real page, 'everywhere' shows it on
        // any page (clicking one elsewhere navigates to the right page
        // first, see wtItemFavoriteTargetUrl), 'hide' turns the whole
        // feature off without having to unpin everything.
        let wtItemHotbarMode = safeGmGet('wt_item_hotbar_mode', 'item-armory-only');
        // Set from the milestone panel's own data and from checkChainHitsActive's
        // background check - whichever last saw real data - so both the open
        // panel's refresh cadence and the background active-check can speed up
        // together as a buildup gets close, without either depending on the
        // other being the one actually fetching.
        let lastMilestoneHitsRemaining = null;
        let chainWarnSecs = safeGmGet('wt_chain_warn_secs', 120);
        const CHAIN_WARN_SOUNDS = { beep: 'Beep', chime: 'Chime', pulse: 'Triple pulse', siren: 'Siren' };
        let chainWarnSound = safeGmGet('wt_chain_warn_sound', 'beep');
        let chainWarnSoundSynced = false;
        // Static chrome (border/shadow/font/colors/scrollbar) - identical
        // for every window, set once at creation and never touched again.
        // Geometry (top/left/width/height/z-index) is computed separately
        // per window (see getWindowGeometryStyle below) since each one now
        // has its own independent position and size instead of sharing one.
        function getWindowChromeStyle() {
            // No overflow here - that lives on the inner body div only
            // (see openPanelWindow's markup), so the title bar stays
            // pinned in place instead of scrolling away with the content.
            return `overflow:hidden; border:1px solid #3a3f4b; border-left:3px solid #00e5ff; border-radius:0 6px 6px 0; box-shadow:0 10px 30px rgba(0,0,0,0.8); font-family:sans-serif; color:#ccc;`;
        }
        // Default size/position for a window that's never been manually
        // moved/resized before (see openPanelWindow, which prefers stored
        // geometry over this once a window has been touched). Width is a
        // fixed 320px. Height mimics the visual height of the ghost-logo +
        // button-stack cluster on the left edge (#wt-side-buttons sits
        // 129px below the logo itself - see the `place('wt-side-buttons',
        // 129, 1)` call in applyCompanionAnchor - so the cluster's total
        // height is that 129px offset plus however tall the button stack
        // itself renders). Falls back to a sane fixed height if the
        // button stack isn't in the DOM yet for some reason.
        // Small visual gap between our chat window and whichever native
        // chat window it snaps next to - shared by both call sites so they
        // always agree.
        const WT_CHAT_WINDOW_GAP = 6;
        // Finds whichever of Torn's OWN currently-open chat windows (e.g.
        // "Tesseract", "Your private chats") sits furthest left, so our own
        // chat window/button can snap next to it instead of
        // overlapping (see getWindowGeometryStyle and wtPositionChatUi,
        // both of which call this). Walked structurally - from any chat
        // tab button, up to the tab row, up to that row's parent, then
        // whichever OTHER child of that parent isn't the tab row is where
        // Torn renders its open windows - rather than hardcoding one of
        // Torn's own hashed CSS class names, which would silently stop
        // matching the next time Torn's front end gets rebuilt. Top-level
        // (not nested inside injectSidePanels) so both call sites can
        // reach it without a repeat of the wtUpdateChatVisibility
        // cross-scope bug from an earlier version of this feature.
        function wtFindOpenNativeChatWindowRect() {
            const firstTab = document.querySelector('[id^="chat_panel_button:"]');
            if (!firstTab) return null;
            const tabRow = firstTab.parentElement && firstTab.parentElement.parentElement;
            const outer = tabRow && tabRow.parentElement;
            if (!outer) return null;
            let windowsContainer = null;
            for (const child of outer.children) {
                if (child !== tabRow) { windowsContainer = child; break; }
            }
            if (!windowsContainer) return null;
            let leftmost = null;
            for (const child of windowsContainer.children) {
                const r = child.getBoundingClientRect();
                // Skips empty/collapsed placeholders - a real open chat
                // window is always much bigger than this.
                if (r.width < 50 || r.height < 50) continue;
                if (!leftmost || r.left < leftmost.left) leftmost = r;
            }
            return leftmost;
        }
        // Where a native Torn chat window WOULD sit if one were open right
        // now - the whole tab row's own bounding rect, flush against the
        // viewport's right edge (same "outer"/tabRow structural walk as
        // wtFindOpenNativeChatWindowRect, just one level shallower - the
        // row itself, not whichever open window sits inside its sibling
        // container). Used as the fallback anchor when no native window
        // is actually open, so our own chat window still lands in the
        // same spot a real Torn one would (flush right, just above the
        // tab row) instead of hanging above whichever one of our OWN
        // buttons happens to be chained furthest left.
        function wtNativeChatRowRect() {
            const firstTab = document.querySelector('[id^="chat_panel_button:"]');
            if (!firstTab) return null;
            const tabRow = firstTab.parentElement && firstTab.parentElement.parentElement;
            return tabRow ? tabRow.getBoundingClientRect() : null;
        }
        // Every open Wartorn chat window (default channel or any extra
        // one) shares ONE size/position scheme. Chained-left position is
        // ranked among only the OTHER chat windows that are ALSO
        // currently open (button order: default first, then extras in
        // registration order) - NOT among every registered chat button
        // regardless of open/closed state. A channel's docked BUTTON
        // always sits at its own fixed slot whether its window is open or
        // not (same as Torn's own tabs never shuffle), but a window that
        // skipped a CLOSED channel's slot in the chain would leave an
        // empty window-sized gap where that closed window "would" sit -
        // nothing ever draws there, so there's nothing to skip past. This
        // walks buttons in slot order and stops counting as soon as it
        // reaches `key` itself, so it never depends on key's own
        // open/closed state (needed since getWindowGeometryStyle calls
        // this for a window that doesn't exist in the DOM yet).
        function wtChatOpenWindowIndex(key) {
            const all = document.querySelectorAll('.wt-side-btn[data-key="chat"], .wt-side-btn[data-key^="chat:"]');
            let idx = 0;
            for (const btn of all) {
                const k = btn.dataset.key;
                if (k === key) return idx;
                if (document.getElementById('wt-window-' + k)) idx++;
            }
            return idx;
        }
        function getWindowGeometryStyle(key) {
            // Chat stacks directly above its own button - which itself
            // floats next to Torn's native chat tab row (see
            // wtPositionChatUi) - rather than cascading off the side
            // buttons, exactly like Torn's own chat windows stack above
            // their tabs. openPanelWindow ignores any saved geometry for
            // chat (it's never draggable/resizable), so this always runs.
            if (isChatKey(key)) {
                const width = 320, height = 420;
                const i = wtChatOpenWindowIndex(key);
                // Snaps near (not flush against - small gap, see
                // WT_CHAT_WINDOW_GAP) an already-open native chat window on
                // this very first open, same as the live wtPositionChatUi
                // loop does afterward - otherwise it'd briefly open
                // overlapping one until that loop's next tick corrects it.
                const nativeRect = wtFindOpenNativeChatWindowRect();
                if (nativeRect) {
                    return {
                        top: Math.max(0, nativeRect.top),
                        left: Math.max(0, nativeRect.left - (i + 1) * (width + WT_CHAT_WINDOW_GAP)),
                        width, height: nativeRect.height
                    };
                }
                // No native window open to snap against - lands where one
                // WOULD sit (flush with the right edge of Torn's own tab
                // row), not above our own button, which is chained further
                // left per channel and would put each channel's window in
                // a different spot instead of the one shared slot real
                // Torn chat windows always use.
                const rowRect = wtNativeChatRowRect();
                if (rowRect) {
                    return {
                        top: Math.max(0, rowRect.top - height - 6),
                        left: Math.max(0, rowRect.right - width - i * (width + WT_CHAT_WINDOW_GAP)),
                        width, height
                    };
                }
                return {
                    top: Math.max(0, window.innerHeight - height - 20),
                    left: Math.max(0, window.innerWidth - width - 20),
                    width, height
                };
            }
            const cascade = openWindows.size * 30;
            const maxTop = Math.max(0, window.innerHeight - 150);
            const maxLeft = Math.max(0, window.innerWidth - 150);
            const top = Math.min(Math.max(0, companionAnchorTop + cascade), maxTop);
            const left = Math.min(Math.max(0, companionAnchorLeft + 47 + cascade), maxLeft);
            const width = 320;
            const buttons = document.getElementById('wt-side-buttons');
            const height = Math.round(buttons ? (129 + buttons.getBoundingClientRect().height) : 420);
            return { top, left, width, height };
        }
        // Font-size and opacity are the only two Settings sliders that
        // still apply live to windows already on screen - width/height
        // only change the DEFAULT for the next freshly-opened window (a
        // manually-resized window keeps its own size regardless), since
        // there's no sane single width/height to force onto every
        // independently-sized open window at once.
        function applyLiveAppearanceToAllWindows() {
            openWindows.forEach((w) => {
                if (!w.el) return;
                w.el.style.background = `rgba(21,23,28,${opacitySetting})`;
                w.el.style.fontSize = fontSizeSetting + 'px';
            });
            // The flight card isn't part of openWindows (it lives inside
            // the Flights panel's own body, not a panel itself), and it
            // rebuilds its own style.cssText from scratch on every 1s tick
            // anyway (see renderFlightSelectedCard) - this just makes a
            // font-size change land immediately instead of waiting up to a
            // second for the next tick to pick it up. A no-op if the
            // Flights panel isn't currently open (getFlightSelectedCardEl
            // returns null, the function exits immediately).
            if (typeof renderFlightSelectedCard === 'function') renderFlightSelectedCard();
        }

        function openAttackPopup(id) {
            const call = companionTargetCalls.calls[id];
            if (call && call.callerId !== companionTargetCalls.myPlayerId) {
                if (!confirm(`${call.callerName} already called this target - attack anyway?`)) return;
            }
            // TornPDA's webview has no popup windows, and browsers can block them too -
            // either way the attack page opens in this same tab instead.
            const attackUrl = `https://www.torn.com/page.php?sid=attack&user2ID=${id}`;
            if (isTornPDA()) {
                window.location.href = attackUrl;
            } else if (safeGmGet('wt_attack_new_tab', false)) {
                // Same as the dashboard's 'Open Attacks in New Tab' option: a plain _blank tab, no popup features.
                const tab = window.open(attackUrl, '_blank');
                if (!tab) window.location.href = attackUrl;
            } else {
                const popup = window.open(attackUrl, 'attack_window', 'width=450,height=750,left=150,top=100,popup=yes,scrollbars=yes');
                if (!popup) window.location.href = attackUrl;
            }
            // Fire-and-forget - tells the backend someone's about to attack,
            // so it briefly (WAR_BURST_WINDOW_MS server-side) allows the
            // shared war-data cache to go down to 500ms fresh instead of the
            // usual 4s, right when a target's status is most likely to
            // actually change. Faction-wide, not just for this viewer - see
            // getSharedWarData's inBurst.
            sendToWartorn('attack-burst', {});
            sendToWartorn('attack-started', { targetId: id });
        }
        function wireAttackButtons(container) {
            container.querySelectorAll('.wt-attack-btn').forEach(btn => {
                btn.addEventListener('click', () => openAttackPopup(btn.dataset.attackId));
            });
        }
        // Torn's own status strings ("Traveling", "In a federal jail", full
        // "Hospitalized until ..." descriptions, etc.) are too long for a
        // 290px-wide condensed row - collapse them to a short tag + a
        // countdown that actually matches Torn's own (clock-drift-corrected
        // via secsUntil(), not raw local time). Hospital/jail/federal count
        // down to the second (H:MM:SS); travel shows H:MM plus the
        // destination, matching how Torn displays flight time remaining.
        function abbreviateStatus(state, untilSecs, desc) {
            const secsLeft = secsUntil(untilSecs);
            const s = String(state || '').toLowerCase();
            if (s === 'okay') return { label: 'OK', color: '#4CAF50' };
            if (s.includes('hospital')) {
                const t = formatHMS(secsLeft);
                return { label: t ? `HOSP ${t}` : 'HOSP', color: '#f44336' };
            }
            if (s.includes('federal')) {
                const t = formatHMS(secsLeft);
                return { label: t ? `FED ${t}` : 'FED', color: '#9C27B0' };
            }
            if (s.includes('jail')) {
                const t = formatHMS(secsLeft);
                return { label: t ? `JAIL ${t}` : 'JAIL', color: '#FF9800' };
            }
            if (s.includes('travel')) {
                const dest = parseDestination(desc);
                // parseDestination only finds WHICH country is mentioned, not
                // which direction - Torn phrases a return leg as "Traveling
                // from X to Torn", which used to show as "TRN > X" (implying
                // outbound) same as an actual outbound "Traveling to X".
                const isReturning = /from .+ to torn/i.test(desc || '');
                const t = formatHMS(secsLeft);
                let label;
                if (!dest) label = 'TRN';
                else label = isReturning ? `${dest} > TRN` : `TRN > ${dest}`;
                return { label: `${label}${t ? ' ' + t : ''}`.trim(), color: '#2196F3' };
            }
            if (s.includes('abroad')) {
                // Landed, not counting down a flight - no timer to show.
                const dest = parseDestination(desc);
                return { label: `ABR${dest ? ' ' + dest : ''}`, color: '#2196F3' };
            }
            return { label: (state || '?').slice(0, 10), color: '#888' };
        }
        // Torn's last_action.status ("Online"/"Idle"/anything else means
        // offline) - a separate signal from state (Okay/Hospital/etc.):
        // someone can be "Okay" but not actually at the keyboard right now,
        // which matters when deciding who's likely to react.
        function onlineDotHtml(onlineStatus) {
            const color = onlineStatus === 'Online' ? '#4CAF50' : (onlineStatus === 'Idle' ? '#FF9800' : '#666');
            return `<span style="color:${color}; font-size:1.5em; line-height:0; margin-right:5px; vertical-align:middle;" title="${onlineStatus || 'Offline'}">●</span>`;
        }
        // last_action_ts is unix SECONDS (straight off Torn's own
        // last_action.timestamp). Every panel using this re-renders fully
        // every 1s via startWindowTick's tickTimer, so this is computed fresh
        // at render time rather than needing its own incremental DOM-patch
        // ticker the way the dashboard's live-lastaction-timer spans do.
        function formatLastAction(ts) {
            if (!ts) return '';
            const diffSecs = Math.max(0, Math.floor(nowServerMs() / 1000) - ts);
            if (diffSecs < 60) return 'just now';
            const mins = Math.floor(diffSecs / 60);
            if (mins < 60) return mins + 'm ago';
            const hrs = Math.floor(mins / 60);
            if (hrs < 24) return hrs + 'h ' + (mins % 60) + 'm ago';
            const days = Math.floor(hrs / 24);
            return days + 'd ago';
        }
        function rowHtml(name, subtitleHtml, actionHtml, onlineStatus, profileId, odBadge, lastActionTs) {
            const dot = onlineStatus !== undefined ? onlineDotHtml(onlineStatus) : '';
            const nameHtml = profileId
                ? `<a href="https://www.torn.com/profiles.php?XID=${profileId}" target="_blank" style="color:#fff; text-decoration:none;">${name}</a>`
                : name;
            const lastActionHtml = lastActionTs ? ` <span style="color:#666;">·</span> <span style="color:#888;">🕐 ${formatLastAction(lastActionTs)}</span>` : '';
            // Genuine two-row layout (name+dot+OD icon on row 1, status and
            // call/attack actions on row 2) instead of squeezing actionHtml
            // into a single column vertically centered beside both rows -
            // that layout ran out of horizontal room the moment a call
            // badge, countdown, and attack button all needed to show at
            // once. Splitting across two rows gives each its own line.
            // actionHtml is a sibling of the name+status column (not nested
            // inside the status row) so align-items:stretch on this outer
            // row lets it span both lines - the name row on top and the
            // status row underneath - instead of only matching the shorter
            // status-only row's height.
            return `<div style="display:flex; align-items:stretch; gap:8px; padding:6px 0; border-bottom:1px solid #1f2229;">
                <div style="flex:1; min-width:0; display:flex; flex-direction:column; justify-content:center; gap:2px; overflow:hidden;">
                    <div style="color:#fff; font-weight:bold; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${dot}${nameHtml}${odBadge || ''}</div>
                    <div style="font-size:0.8em; overflow:hidden; text-overflow:ellipsis;">${subtitleHtml}${lastActionHtml}</div>
                </div>
                ${actionHtml || ''}
            </div>`;
        }

        // Multi-window: every open panel gets its own entry here instead of
        // there being one single "active" panel - key -> { el, tickTimer,
        // refreshTimer, resized }. `resized` marks a window the user has
        // manually dragged/resized, so a later Settings width/height slider
        // change (which only sets the DEFAULT for a fresh window) leaves it
        // alone. topZIndex is a shared, ever-increasing counter so clicking
        // any open window (even one buried behind others) can raise it
        // above the rest without needing to renumber every other window.
        const openWindows = new Map();
        let topZIndex = 9999998;

        function stopWindowTick(key) {
            const w = openWindows.get(key);
            if (!w) return;
            if (w.tickTimer) clearInterval(w.tickTimer);
            w.tickTimer = null;
            if (w.refreshTimer) clearInterval(w.refreshTimer);
            w.refreshTimer = null;
        }
        function startWindowTick(key) {
            stopWindowTick(key);
            const w = openWindows.get(key);
            if (!w) return;
            // Cheap 1s re-render off the already-cached snapshot, purely to
            // keep countdown text (hosp/travel ETA, chain timeout) ticking
            // down smoothly without hitting the backend every second.
            w.tickTimer = setInterval(() => {
                if (!openWindows.has(key)) { return; }
                PANEL_DEFS[key].render();
            }, 1000);
            // War status and milestone buildup both genuinely change while
            // a war/chain is active (members come out of hospital, hits get
            // called, votes come in) - force past the 20s client cache
            // every 5s so these stay live while someone's actually
            // watching, not just a snapshot from whenever the panel opened.
            // Matches the backend's own roster/outer-cache TTL, which was
            // tightened from 20s to 4s for an active war on the same
            // request (that's one shared cache slot per faction, not one
            // per viewer, so polling it this often costs nothing extra
            // against Torn's own rate limit no matter how many people have
            // this panel open). Milestone specifically speeds up further as
            // the buildup gets close - hits can get called and claimed
            // within a couple of seconds in the final few, where a flat 5s
            // cadence meant looking at (and acting on) stale coordination
            // state. Checked every 1s so the adaptive interval can actually
            // take effect without waiting out a long-stale setInterval period.
            let lastForceRefresh = 0;
            w.refreshTimer = setInterval(() => {
                if (key !== 'war' && key !== 'milestone') return;
                let intervalMs = 5000;
                if (key === 'milestone' && typeof lastMilestoneHitsRemaining === 'number') {
                    if (lastMilestoneHitsRemaining <= 2) intervalMs = 1000;
                    else if (lastMilestoneHitsRemaining <= 5) intervalMs = 2000;
                    else if (lastMilestoneHitsRemaining <= 10) intervalMs = 3000;
                }
                const now = Date.now();
                if (now - lastForceRefresh < intervalMs) return;
                lastForceRefresh = now;
                delete panelCache[key];
                forgetPersistedPanel(key);
                if (key === 'war') delete panelCache.targetCalls;
                PANEL_DEFS[key].render();
            }, 1000);
        }

        // Chain Targets filter settings - shared with the dashboard (same account
        // settings), so a change on either side shows up on the other.
        let companionChainSettings = { loaded: false, fetchedAt: 0, chainTargetSettings: {}, hideFaction: false, hideAbroad: false };
        const companionHospChecks = {};
        let targetsSnapshotSeq = 0;
        async function refreshCompanionChainSettings() {
            try {
                const d = await fetchFromWartorn('chain-settings');
                companionChainSettings = { loaded: true, fetchedAt: Date.now(), chainTargetSettings: d.chainTargetSettings || {}, hideFaction: !!d.hideFaction, hideAbroad: !!d.hideAbroad };
            } catch (e) {}
        }
        // Same parameters the dashboard's buildChainTargetQuery sends.
        function companionChainQuery(s) {
            const p = new URLSearchParams();
            const add = (k, v) => { if (v !== null && v !== undefined && !Number.isNaN(v)) p.set(k, v); };
            add('limit', s.limit ?? 30);
            add('minlevel', s.minlevel); add('maxlevel', s.maxlevel);
            add('minff', s.minff); add('maxff', s.maxff);
            p.set('inactiveonly', s.inactiveonly === false ? 0 : 1);
            p.set('factionless', s.factionless ? 1 : 0);
            return p.toString();
        }
        // "In hospital for X:XX" - same wording and format as the dashboard.
        function hospRemainingLabel(secs) {
            const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), sec = secs % 60;
            const ss = String(sec).padStart(2, '0');
            return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + ss : m + ':' + ss;
        }
// Mirrors the dashboard's Chains list row. Status lives on the button column: a green
// Attack when they're fair game, otherwise a coloured status button (red HOSP with the
// timer under it, grey for jail/travel/etc.). The last-hit line stays on the row.
function targetStatusInfo(t) {
    const override = companionHospChecks[String(t.player_id)];
    const st = override ? override.state : t.state;
    const until = override ? override.until : t.until;
    const left = until ? (secsUntil(until) || 0) : 0;
    if (!st || st === 'Okay' || (st === 'Hospital' && left <= 0)) return { kind: 'okay', left: 0 };
    const labels = { Hospital: 'HOSP', Jail: 'JAIL', Federal: 'FED', Traveling: 'TRAVEL', Abroad: 'ABROAD' };
    const icons = { Hospital: '🏥', Jail: '🔒', Federal: '🏛️', Traveling: '✈️', Abroad: '✈️' };
    return { kind: 'blocked', left, until, icon: icons[st] || '⛔', label: labels[st] || String(st).toUpperCase().slice(0, 6), color: st === 'Hospital' ? '#c62828' : '#616161' };
}
// Once a second: update the countdown text in place. Rows are rebuilt only when
// something real changes, so the list doesn't jump while a timer runs.
function tickTargetTimers() {
    let expired = false;
    document.querySelectorAll('.wt-hosp-live').forEach(el => {
        const left = secsUntil(parseInt(el.dataset.until, 10));
        if (!left) expired = true;
        else el.textContent = hospRemainingLabel(left);
    });
    if (expired) {
        const body = document.getElementById('wt-panel-body-targets');
        if (body) body.dataset.wtKey = '';
        renderTargetsPanel();
    }
}
function hospCheckCaption(t) {
    const hitAgo = t.last_attack ? (Date.now() / 1000 - t.last_attack) : null;
    if (companionHospChecks[String(t.player_id)] || t.last_attack_result !== 'Hospitalized' || hitAgo === null || hitAgo >= 86400 || t.status_checked_at > t.last_attack) return '';
    return '<span class="wt-hosp-check" data-pid="' + t.player_id + '" style="color:#00e5ff; text-decoration:underline; cursor:pointer;">check hosp</span>';
}
function targetRowHtml(t, estRespect) {
    const ffColor = getFFColour(t.fair_fight || 1);
    const ffText = t.fair_fight ? Number(t.fair_fight).toFixed(2) : '-';
    const est = t.bs_estimate ? Number(t.bs_estimate).toLocaleString() : '?';
    const avatar = t.avatar_url ? '<img src="' + wtChatAbsUrl(t.avatar_url) + '" style="width:42px; height:58px; object-fit:cover; border-radius:3px; flex-shrink:0;" onerror="this.style.display=\'none\';">' : '';
    const star = isFavorited(t.player_id) ? '⭐' : '☆';
    let lastHit = '';
    if (t.last_attack) {
        const resText = t.last_attack_result === 'Attacked' ? 'Left' : (t.last_attack_result || '');
        const color = ['Lost', 'Stalemate', 'Escape', 'Defended'].includes(t.last_attack_result) ? '#dc3545' : '#28a745';
        const mins = Math.max(0, Math.floor((Date.now() / 1000 - t.last_attack) / 60));
        const ago = mins >= 60 ? Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm' : mins + 'm';
        lastHit = '<span style="color:#aaa;">Last hit: <b style="color:' + color + ';">' + resText + '</b> (' + ago + ' ago)</span>';
    } else {
        lastHit = '<span style="color:#888; font-style:italic;">No recent attacks</span>';
    }
    const status = targetStatusInfo(t);
    let button, caption;
    if (status.kind === 'okay') {
        button = '<span class="wt-attack-btn" data-attack-id="' + t.player_id + '" style="flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; line-height:1.15; background:linear-gradient(to bottom, #4CAF50, #2E7D32); color:#fff; border:1px solid #1B5E20; border-radius:2px; padding:4px 2px; font-weight:bold; text-transform:uppercase; cursor:pointer; white-space:nowrap;"><span style="font-size:1.2em;">⚔️</span><span style="font-size:0.7em;">Attack</span></span>';
        caption = hospCheckCaption(t);
    } else {
        const timer = status.left > 0 ? '<span class="wt-hosp-live" data-until="' + status.until + '" style="font-family:monospace; font-size:0.75em; font-weight:bold;">' + hospRemainingLabel(status.left) + '</span>' : '';
        button = '<span style="flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; line-height:1.15; background:' + status.color + '; color:#fff; border:1px solid ' + status.color + '; border-radius:2px; padding:4px 2px; font-weight:bold; text-transform:uppercase; white-space:nowrap;"><span style="font-size:1.2em;">' + status.icon + '</span><span style="font-size:0.7em;">' + status.label + '</span>' + timer + '</span>';
        caption = '';
    }
    return '<div style="display:flex; justify-content:space-between; align-items:stretch; gap:10px; padding:6px 0; border-bottom:1px solid #1f2229;">'
        + '<div style="display:flex; align-items:center; gap:8px; flex:1; min-width:0;">'
        + (t.online_status !== undefined ? onlineDotHtml(t.online_status) : '')
        + avatar
        + '<div style="display:flex; flex-direction:column; min-width:0; flex:1; overflow:hidden;">'
        + '<div style="display:flex; align-items:center; flex-wrap:wrap;">'
        + '<a href="https://www.torn.com/profiles.php?XID=' + t.player_id + '" target="_blank" style="color:inherit; text-decoration:none; font-weight:bold;">' + t.name + '</a>'
        + '<span style="margin-left:4px; font-size:0.8em; background:#252525; border:1px solid #444; color:#aaa; padding:0 4px; border-radius:3px;">Lv ' + (t.level || 0) + '</span>'
        + '</div>'
        + '<div style="font-size:0.85em; margin-top:2px;"><span style="color:#fbbf24; font-weight:bold;">Est: ' + est + '</span></div>'
        + '<div style="margin-top:2px;"><span style="display:inline-block; color:' + ffColor + '; border:1px solid ' + ffColor + '; font-size:0.8em; padding:1px 4px; border-radius:3px; white-space:nowrap;">FF ' + ffText + ' · ~' + estRespect + ' rep</span></div>'
        + '<div style="font-size:0.8em; margin-top:3px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + lastHit + '</div>'
        + '</div></div>'
        + '<div style="display:flex; align-items:stretch; gap:4px; flex-shrink:0;">'
        + '<span class="wt-fav-btn" data-pid="' + t.player_id + '" title="Favorite" style="display:inline-flex; align-items:center; flex-shrink:0; padding:0 6px; font-size:1.05em; cursor:pointer;">' + star + '</span>'
        + '<div style="display:flex; flex-direction:column; align-items:stretch; width:60px; flex-shrink:0;">' + button
        + '<div style="text-align:center; font-size:0.7em; white-space:nowrap; min-height:1em;">' + caption + '</div></div>'
        + '</div></div>';
}
        // Target FF lives on the Chain Targets toolbar as a quick adjuster.
        function adjustTargetFf(delta) {
            const next = Math.min(10, Math.max(1, Math.round(((parseFloat(chainFfSetting) || 3.0) + delta) * 20) / 20));
            chainFfSetting = next;
            safeGmSet('wt_chain_ff', next);
            renderTargetsPanel();
        }
        // Filter button and settings form live above the body, outside what each
        // render replaces, so opening them isn't undone by the next refresh.
        function ensureTargetsSettingsUI(body) {
            if (document.getElementById('wt-targets-toolbar')) return;
            const parent = body.parentElement;
            const bar = document.createElement('div');
            bar.id = 'wt-targets-toolbar';
            bar.style.cssText = 'display:flex; justify-content:space-between; align-items:center; padding:4px 8px; border-bottom:1px solid #333;';
            bar.innerHTML = '<span style="display:flex; align-items:center; gap:4px;"><button id="wt-ff-minus" style="background:#252525; border:1px solid #555; color:#ccc; border-radius:3px; padding:0 6px; cursor:pointer;">−</button><span id="wt-targets-ff" style="color:#ccc; font-size:0.8em; min-width:84px; text-align:center;"></span><button id="wt-ff-plus" style="background:#252525; border:1px solid #555; color:#ccc; border-radius:3px; padding:0 6px; cursor:pointer;">+</button></span><span style="display:flex; align-items:center; gap:10px;"><span id="wt-targets-refresh" title="Refresh" style="cursor:pointer; color:#ccc; font-size:0.9em;">🔄</span><span id="wt-targets-gear" title="Target options" style="cursor:pointer; color:#ccc; font-size:0.85em;">⚙️ Options</span></span>';
            const form = document.createElement('div');
            form.id = 'wt-targets-settings';
            form.style.cssText = 'display:none; padding:8px; border-bottom:1px solid #333; font-size:0.8em; color:#ccc;';
            const field = (id, label, type, extra) => '<label style="display:flex; justify-content:space-between; gap:6px; margin-bottom:4px;">' + label + ' <input id="' + id + '" type="' + type + '" ' + (extra || '') + ' style="width:70px; background:#111; color:#fff; border:1px solid #555; border-radius:4px; padding:2px;"></label>';
            const check = (id, label) => '<label style="display:flex; align-items:center; gap:6px; margin-bottom:4px;"><input id="' + id + '" type="checkbox"> ' + label + '</label>';
            form.innerHTML = check('wt-tgs-custom', '<b>Use custom filters</b>')
                + field('wt-tgs-minlevel', 'Min level', 'number', 'min="1" max="100"')
                + field('wt-tgs-maxlevel', 'Max level', 'number', 'min="1" max="100"')
                + field('wt-tgs-minff', 'Min FF', 'number', 'step="0.1" min="1"')
                + field('wt-tgs-maxff', 'Max FF', 'number', 'step="0.1" min="1"')
                + field('wt-tgs-limit', 'Limit', 'number', 'min="1" max="50"')
                + check('wt-tgs-inactive', 'Inactive only')
                + check('wt-tgs-factionless', 'Factionless only')
                + check('wt-tgs-hidefaction', 'Hide faction members')
                + check('wt-tgs-hideabroad', 'Hide abroad')
                + check('wt-tgs-chainbar', 'Floating chain timer bar')
                + check('wt-tgs-attacktab', 'Open attacks in new tab')
                + '<div style="text-align:right; margin-top:6px;"><button id="wt-tgs-save" style="background:#9C27B0; color:#fff; border:none; padding:4px 10px; border-radius:4px; cursor:pointer;">Save &amp; refresh</button></div>';
            parent.insertBefore(form, body);
            parent.insertBefore(bar, form);
            bar.querySelector('#wt-targets-gear').addEventListener('click', () => {
                const opening = form.style.display === 'none';
                form.style.display = opening ? 'block' : 'none';
                if (opening) loadTargetsSettingsForm(form);
            });
            form.querySelector('#wt-tgs-save').addEventListener('click', () => saveTargetsSettings(form));
            // Local to this browser, like the chain bar toggle - not part of the synced target settings.
            form.querySelector('#wt-tgs-attacktab').checked = !!safeGmGet('wt_attack_new_tab', false);
            form.querySelector('#wt-tgs-attacktab').addEventListener('change', (e) => safeGmSet('wt_attack_new_tab', e.target.checked));
            form.querySelector('#wt-tgs-chainbar').addEventListener('change', (e) => {
                chainBarEnabled = e.target.checked;
                safeGmSet('wt_show_chain_bar', chainBarEnabled);
                renderChainBar();
            });
            bar.querySelector('#wt-ff-minus').addEventListener('click', () => adjustTargetFf(-0.05));
            bar.querySelector('#wt-ff-plus').addEventListener('click', () => adjustTargetFf(0.05));
            // Manual retry - clears this panel's cache (client AND the
            // persisted copy, same as changing FF/settings already does) so a
            // failed scout (FFScouter down, a 502, a dropped connection) can
            // be retried without needing to touch the FF value first.
            bar.querySelector('#wt-targets-refresh').addEventListener('click', () => {
                Object.keys(panelCache).filter(k => k.startsWith('targets_')).forEach(k => { delete panelCache[k]; forgetPersistedPanel(k); });
                body.dataset.wtKey = '';
                renderTargetsPanel();
            });
        }
        function loadTargetsSettingsForm(form) {
            const cts = companionChainSettings.chainTargetSettings || {};
            const q = id => form.querySelector('#' + id);
            q('wt-tgs-custom').checked = !!cts.custom;
            q('wt-tgs-minlevel').value = cts.minlevel ?? '';
            q('wt-tgs-maxlevel').value = cts.maxlevel ?? '';
            q('wt-tgs-minff').value = cts.minff ?? '';
            q('wt-tgs-maxff').value = cts.maxff ?? '';
            q('wt-tgs-limit').value = cts.limit ?? 30;
            q('wt-tgs-inactive').checked = cts.inactiveonly !== false;
            q('wt-tgs-factionless').checked = !!cts.factionless;
            q('wt-tgs-hidefaction').checked = !!companionChainSettings.hideFaction;
            q('wt-tgs-hideabroad').checked = !!companionChainSettings.hideAbroad;
            q('wt-tgs-chainbar').checked = !!chainBarEnabled;
        }
        async function saveTargetsSettings(form) {
            const q = id => form.querySelector('#' + id);
            const num = id => { const v = q(id).value; return v === '' ? null : Number(v); };
            const cts = {
                custom: q('wt-tgs-custom').checked,
                minlevel: num('wt-tgs-minlevel'), maxlevel: num('wt-tgs-maxlevel'),
                minff: num('wt-tgs-minff'), maxff: num('wt-tgs-maxff'),
                limit: num('wt-tgs-limit'),
                inactiveonly: q('wt-tgs-inactive').checked,
                factionless: q('wt-tgs-factionless').checked
            };
            const hideFaction = q('wt-tgs-hidefaction').checked;
            const hideAbroad = q('wt-tgs-hideabroad').checked;
            const btn = q('wt-tgs-save');
            btn.disabled = true;
            const res = await postToWartorn('chain-settings', { chainTargetSettings: cts, hideFaction, hideAbroad }).catch(() => null);
            btn.disabled = false;
            if (!res || res.status >= 300) return;
            companionChainSettings = { loaded: true, fetchedAt: Date.now(), chainTargetSettings: cts, hideFaction, hideAbroad };
            Object.keys(panelCache).filter(k => k.startsWith('targets_')).forEach(k => delete panelCache[k]);
            form.style.display = 'none';
            renderTargetsPanel();
        }
        // Favorite toggle - same stored list as the dashboard's star.
        document.addEventListener('click', async (e) => {
            const el = e.target.closest && e.target.closest('.wt-fav-btn');
            if (!el) return;
            const pid = Number(el.dataset.pid);
            const favorite = !isFavorited(pid);
            const res = await postToWartorn('favorites', { playerId: pid, favorite }).catch(() => null);
            if (!res || res.status >= 300 || !Array.isArray(res.data.favorites)) return;
            companionFavorites = res.data.favorites.map(Number);
            companionFavoritesFetchedAt = 0;
            renderTargetsPanel();
        });
        // On-demand hospital check for a target we hit - one Torn status read, never on load.
        document.addEventListener('click', async (e) => {
            const el = e.target.closest && e.target.closest('.wt-hosp-check');
            if (!el) return;
            el.textContent = 'checking...';
            try {
                const st = await fetchFromWartorn('chain-target-status/' + el.dataset.pid);
                companionHospChecks[String(el.dataset.pid)] = { state: st.state, until: st.until };
            } catch (err) {
                el.textContent = 'check failed';
                return;
            }
            renderTargetsPanel();
        });

        async function renderTargetsPanel() {
            const body = document.getElementById('wt-panel-body-targets');
            if (!body) return;
            try {
                // Exact 3.0 uses the same optimized "respect" preset the
                // dashboard's Chains tab does for that specific value;
                // anything else is a real min/max FF query. Cache key
                // includes the FF value so changing it in Settings doesn't
                // return a stale result cached under the old value.
                // Re-read every so often so a change made on the dashboard shows up here without a reload.
                if (!companionChainSettings.loaded || Date.now() - companionChainSettings.fetchedAt > 10000) await refreshCompanionChainSettings();
                const cts = companionChainSettings.chainTargetSettings || {};
                const ff = parseFloat(chainFfSetting) || 3.0;
                const endpoint = cts.custom ? 'targets?' + companionChainQuery(cts) : (ff === 3.0 ? 'targets?limit=30&preset=respect' : `targets?limit=30&minff=${ff}&maxff=${ff}&inactive=1`);
                const cacheKey = cts.custom ? 'targets_custom_' + endpoint : 'targets_' + ff;
                // FFScouter-backed and can run slow - the default 10s timeout turned
                // ordinary slow loads into a "network error" for this panel.
                const data = await getPanelData(cacheKey, endpoint, 30000);
                // Reaching here means the round trip itself succeeded (even
                // if the payload turns out to be an error/empty state below) -
                // see the catch block, which uses this to tell "never loaded
                // yet" from "just this one poll dropped" (common on a flaky
                // mobile connection, e.g. TornPDA backgrounding the webview).
                body.dataset.wtLoaded = '1';
                body.dataset.wtRetried = '';
                await refreshCompanionFavorites();
                if (!openWindows.has('targets') || !document.getElementById('wt-panel-body-targets')) return;
                // Built unconditionally, BEFORE the error/empty checks below - this
                // used to only run on a successful load, which meant a failed first
                // scout (FFScouter down, a 502) left no way to change the FF value
                // or retry at all, ever, until something else happened to succeed.
                ensureTargetsSettingsUI(body);
                const ffLabel = document.getElementById('wt-targets-ff');
                if (ffLabel) ffLabel.textContent = (cts.custom ? 'Custom · ' : '') + (parseFloat(chainFfSetting) || 3.0).toFixed(2);
                if (data.error || !data.targets || !data.targets.length) {
                    body.innerHTML = `<div style="color:#888;">${data.error || 'No targets found.'}</div>`;
                    return;
                }
                // Same endpoint/response as the dashboard's Chains tab, which
                // re-sorts client-side favorites-first, then highest level -
                // now matched here too instead of showing FFScouter's raw
                // match order, which often buried whichever targets the
                // dashboard puts first further down this much smaller panel.
                const visibleTargets = data.targets.filter(t => !(companionChainSettings.hideFaction && t.has_faction) && !(companionChainSettings.hideAbroad && (t.state === 'Traveling' || t.state === 'Abroad')));
                if (!visibleTargets.length) { body.innerHTML = '<div style="color:#888;">No targets match your filters.</div>'; return; }
                const sortedTargets = [...visibleTargets].sort((a, b) => {
                    const aFav = isFavorited(a.player_id) ? 1 : 0;
                    const bFav = isFavorited(b.player_id) ? 1 : 0;
                    if (aFav !== bFav) return bFav - aFav;
                    return (b.level || 0) - (a.level || 0);
                });
                if (wtPressActive) { setTimeout(() => { if (openWindows.has('targets')) renderTargetsPanel(); }, 120); return; }
                // Same respect estimate as the dashboard: scaled by the live chain modifier
                // and by the target's level (fit to observed hits).
                const warPanel = await getPanelData('war', 'war-status').catch(() => null);
                const chainMod = (warPanel && warPanel.chain && warPanel.chain.modifier) || 1.0;
                const renderKey = [data._wtId || (data._wtId = ++targetsSnapshotSeq), companionFavorites.join(','),
                    Object.keys(companionHospChecks).map(k => k + ':' + companionHospChecks[k].state + ':' + companionHospChecks[k].until).join(','),
                    companionChainSettings.hideFaction, companionChainSettings.hideAbroad, cts.custom, ff, chainMod].join('|');
                if (body.dataset.wtKey === renderKey && body.children.length) { tickTargetTimers(); return; }
                body.dataset.wtKey = renderKey;
                const keepScroll = body.scrollTop;
                body.innerHTML = sortedTargets.map(t => {
                    const estRespect = ((0.7 + 1.36 * (t.fair_fight || 1.0)) * chainMod * (0.6226 + 0.00321 * (t.level || 25))).toFixed(2);
                    return targetRowHtml(t, estRespect);
                }).join('');
                body.scrollTop = keepScroll;
                wireAttackButtons(body);
            } catch (e) {
                // A transient hiccup (timeout/network error on a flaky mobile
                // connection - TornPDA backgrounding the webview is the
                // common case) shouldn't blank out a panel that was already
                // showing good data; the next successful poll a few seconds
                // later fixes it on its own. Only show the scary message on
                // a genuinely first-ever failed load, when there's nothing
                // else on screen to preserve.
                if (body.dataset.wtLoaded === '1') { console.warn('[Wartorn] Chain Targets refresh failed:', e); return; }
                if (openWindows.has('targets') && document.getElementById('wt-panel-body-targets')) {
                    const el = document.getElementById('wt-panel-body-targets');
                    ensureTargetsSettingsUI(el);
                    const slow = e && (e.message === 'timeout' || e.message === 'network error');
                    if (slow && !body.dataset.wtRetried) {
                        body.dataset.wtRetried = '1';
                        el.innerHTML = '<div style="color:#888;">Still loading - the server is slow right now. Retrying...</div>';
                        setTimeout(() => { if (openWindows.has('targets')) renderTargetsPanel(); }, 3000);
                    } else {
                        el.innerHTML = `<div style="color:#f44336;">Failed to load (${(e && e.message) || 'unknown error'}) - if this persists, check your Wartorn key is still valid.</div>`;
                    }
                }
            }
        }

        // Optimistic: patch the cached call state and repaint immediately
        // instead of waiting on the POST round trip AND THEN a full
        // re-fetch (the old delete-cache-then-refetch approach made two
        // network round trips happen before anything visibly changed).
        // Overwriting panelCache.targetCalls with a fresh timestamp makes
        // the getPanelData() call inside renderWarTargetsPanel resolve from
        // cache (near-instant) instead of hitting the network again right
        // away. Either way, both caches are cleared once the real request
        // settles so the final render always reflects server truth -
        // that's what "rolls back" a rejected call, rather than a separate
        // explicit rollback step.
        async function callTargetCompanion(id, name) {
            const optimisticCalls = { ...companionTargetCalls.calls, [id]: { callerId: companionTargetCalls.myPlayerId, callerName: 'You', calledAt: Date.now() } };
            companionTargetCalls = { ...companionTargetCalls, calls: optimisticCalls };
            panelCache.targetCalls = { data: companionTargetCalls, ts: Date.now() };
            renderWarTargetsPanel();
            try { await postToWartorn('target-calls/call', { target_id: id, target_name: name }); } catch (e) {}
            delete panelCache.war;
            delete panelCache.targetCalls;
            renderWarTargetsPanel();
        }
        async function releaseTargetCompanion(id) {
            const optimisticCalls = { ...companionTargetCalls.calls };
            delete optimisticCalls[id];
            companionTargetCalls = { ...companionTargetCalls, calls: optimisticCalls };
            panelCache.targetCalls = { data: companionTargetCalls, ts: Date.now() };
            renderWarTargetsPanel();
            try { await postToWartorn('target-calls/release', { target_id: id }); } catch (e) {}
            delete panelCache.war;
            delete panelCache.targetCalls;
            renderWarTargetsPanel();
        }

        async function renderWarTargetsPanel() {
            const body = document.getElementById('wt-panel-body-war');
            if (!body) return;
            try {
                const data = await getPanelData('war', 'war-status');
                body.dataset.wtLoaded = '1';
                await refreshCompanionFavorites();
                if (!openWindows.has('war') || !document.getElementById('wt-panel-body-war')) return;
                if (data.error || !data.them) {
                    document.getElementById('wt-panel-body-war').innerHTML = `<div style="color:#888;">${data.error || 'No active war.'}</div>`;
                    return;
                }

                // "We often fight over targets" - lets someone claim a target
                // they're about to attack so the rest of the faction sees
                // it's taken. Shares the same target_calls rows the
                // dashboard's roster reads/writes.
                const callsData = await getPanelData('targetCalls', 'target-calls').catch(() => ({ calls: {}, myPlayerId: null }));
                companionTargetCalls = callsData || { calls: {}, myPlayerId: null };

                // Same "targets under your current power level" filter as the
                // Priority Target box on the dashboard's War tab (sort_stat
                // <= your own stat, strongest-beatable first) - not the full
                // enemy roster. That's what makes this an actual hit list
                // instead of a scroll-through of everyone regardless of
                // whether you could even beat them. Now user-toggleable
                // (beatableOnlyFilter) instead of always-on, and shared by
                // both view modes so it also scopes the 2-column enemy side.
                // beatableUseEffective swaps the cap to effective_user_stat
                // (temp modifiers applied) instead of the raw base total -
                // same "ignore base, use effective" priority as the
                // dashboard's own pair of checkboxes.
                const statCap = (beatableUseEffective && data.effective_user_stat > 0)
                    ? data.effective_user_stat
                    : (data.current_user_stat || 0);
                const enemyList = (beatableOnlyFilter && statCap > 0)
                    ? data.them.filter(m => m.sort_stat > 0 && m.sort_stat <= statCap)
                    : data.them.slice();
                // Favorites first (matching Chain Targets/the dashboard's own
                // behavior), then strongest-beatable-first within each group -
                // marking a favorite with a star but leaving them wherever
                // their stat happened to land wasn't much use for actually
                // finding them in the list.
                enemyList.sort((a, b) => {
                    const aFav = isFavorited(a.id) ? 1 : 0;
                    const bFav = isFavorited(b.id) ? 1 : 0;
                    if (aFav !== bFav) return bFav - aFav;
                    return (b.sort_stat || 0) - (a.sort_stat || 0);
                });
                const validTargets = enemyList;

                // Only feed this panel's own fetch into the shared chain
                // state when it's genuinely a new fetch (a new data
                // object), not merely a re-render of the same cached one -
                // noting it on every 1s tick would wrongly look "freshest"
                // forever even though the underlying fetch is up to 20s
                // old. getBestChainAnchor() then picks whichever of this,
                // the fast quick-chain poll, or war-status's own
                // checkLiveAlerts call actually has the newest data -
                // confirmed live 2026-11-02 as the fix for the chain timer
                // "often lagging behind reality" during normal chaining.
                if (data.chain && data !== companionChainAnchorData) {
                    companionChainAnchorData = data;
                    noteChainSnapshot(data.chain.current, data.chain.timeout, data.chain.cooldown, Date.now());
                }
                const chainAnchor = getBestChainAnchor();
                let chainTimeLabel = '';
                if (data.chain && chainAnchor) {
                    const now = nowServerMs();
                    const isCooldown = chainAnchor.cooldownEndMs > now;
                    const remainingSecs = Math.max(0, Math.floor(((isCooldown ? chainAnchor.cooldownEndMs : chainAnchor.expiryMs) - now) / 1000));
                    const d = formatDuration(remainingSecs);
                    if (d) chainTimeLabel = ` · ${d} ${isCooldown ? 'cooldown' : 'left'}`;
                }
                const chainCountDisplay = chainAnchor ? chainAnchor.count : (data.chain ? (data.chain.current || 0) : 0);
                const chainHtml = data.chain ? `<div style="margin-bottom:8px; padding-bottom:8px; border-bottom:1px solid #333; color:#FF9800; font-weight:bold;">⛓️ Chain: ${chainCountDisplay}${chainTimeLabel}</div>` : '';

                // Same start_time/end_time check the dashboard's own roster
                // uses to disable attacking before a queued war actually
                // starts - this panel had no such check at all, so its
                // attack button stayed live (and clickable) the whole time a
                // war was merely queued, not yet active.
                const nowSecsForWar = Math.floor(Date.now() / 1000);
                const warIsActive = data.start_time > 0 && data.start_time <= nowSecsForWar && data.end_time === 0;

                // Same call/attack markup for both view modes - lets someone
                // claim a target (📣) or attack (⚔️) directly from either,
                // instead of the compact 2-column view being read-only.
                const buildTargetActionHtml = (m) => {
                    const call = companionTargetCalls.calls ? companionTargetCalls.calls[m.id] : null;
                    const mine = call && call.callerId === companionTargetCalls.myPlayerId;
                    // Calling dibs works regardless of their current state -
                    // factions often want to claim a target BEFORE they land
                    // or get released from hospital/jail so nobody else grabs
                    // the first hit the instant they become available. The
                    // attack button now shows for every state too, not just
                    // Okay - people often want the attack window already
                    // open and waiting on a hospitalized/traveling target so
                    // the hit lands the instant they become available,
                    // rather than losing time opening it fresh at that
                    // moment. Torn's own attack page handles a not-yet-
                    // attackable target gracefully; only whether the WAR
                    // itself has started is checked here.
                    const attackHtml = warIsActive ? attackButtonHtml(m.id) : `<span style="color:#666; font-size:0.75em; display:inline-flex; align-items:center;" title="War hasn't started yet">⏳</span>`;
                    if (call && !mine) {
                        // Someone else already called this - warn, don't
                        // block (same philosophy as the dashboard's own
                        // shouldWarnAboutTargetCall): a caller may be wrong,
                        // AFK, or a double-team may be intended. The attack
                        // button stays available; openAttackPopup() below
                        // nags before actually opening the attack window.
                        // Was a single crammed line ("📣 Name · Xm Ys left")
                        // that was easy to miss entirely - now a proper
                        // two-row chip taking over the call button's own
                        // slot, caller name on top and the live countdown
                        // underneath, with its own background/border so it
                        // actually reads as "claimed" at a glance instead of
                        // blending into the row. Re-renders every second
                        // while the panel's open (startWindowTick), so the
                        // countdown ticks down live.
                        return `<div style="display:flex; gap:4px; align-items:stretch;">
                            <div style="display:flex; flex-direction:column; justify-content:center; gap:1px; background:#2a1f0a; border:1px solid #FF9800; border-radius:4px; padding:2px 8px; min-width:0;">
                                <span style="color:#FF9800; font-size:0.72em; font-weight:bold; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:120px;">📣 ${call.callerName}</span>
                                <span style="color:#FF9800; font-size:0.68em; opacity:0.85; white-space:nowrap;">${targetCallRemainingLabel(call)}</span>
                            </div>
                            ${attackHtml}
                        </div>`;
                    }
                    const safeName = String(m.name || '').replace(/"/g, '&quot;');
                    if (mine) {
                        // Same two-row chip, in the caller's own colors -
                        // now the WHOLE chip is the release control (not a
                        // separate tiny ✅ off to the side), so clicking
                        // anywhere on "you called" cancels it.
                        return `<div style="display:flex; gap:4px; align-items:stretch;">
                            <div class="wt-release-target-btn" data-tid="${m.id}" title="Click to release" style="display:flex; flex-direction:column; justify-content:center; gap:1px; background:#0f2a12; border:1px solid #4CAF50; border-radius:4px; padding:2px 8px; min-width:0; cursor:pointer;">
                                <span style="color:#4CAF50; font-size:0.72em; font-weight:bold; white-space:nowrap;">✅ You called</span>
                                <span style="color:#4CAF50; font-size:0.68em; opacity:0.85; white-space:nowrap;">${targetCallRemainingLabel(call)}</span>
                            </div>
                            ${attackHtml}
                        </div>`;
                    }
                    const callBtn = `<span class="wt-call-target-btn" data-tid="${m.id}" data-tname="${safeName}" style="background:#252525; border:1px solid #444; color:#ccc; padding:0 9px; border-radius:4px; font-size:1em; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; box-sizing:border-box;">📣</span>`;
                    return `<div style="display:flex; gap:4px; align-items:stretch;">${callBtn}${attackHtml}</div>`;
                };

                // "Show our faction too" and "Beatable only" now live in the
                // ⚙️ Settings panel instead of inline checkboxes here - one
                // place for both this panel's view and everything else.
                let contentHtml;
                if (showFactionStatusPanel) {
                    // Compact 2-column overview: name + online dot + status,
                    // plus call/attack actions on the enemy side only (can't
                    // attack your own faction) so both sides still fit
                    // side by side in the panel.
                    const compactRow = (m, isEnemy) => {
                        const tag = abbreviateStatus(m.state, m.until, m.desc);
                        const actionHtml = isEnemy ? buildTargetActionHtml(m) : '';
                        const star = isFavorited(m.id) ? '⭐ ' : '';
                        // OD cooldown matters for our own side just as much as
                        // the enemy's - knowing one of our own is still weak
                        // (can't stack) is exactly the "are they weak now"
                        // info this was built for, not just an enemy tell.
                        const odIcon = odBadgeHtml(m.last_od);
                        // Two rows here too (name+dot+OD icon on row 1, status
                        // on row 2) - this is the side-by-side "our faction
                        // too" view, and it's the narrowest one (half-width
                        // column plus a second column beside it), so a
                        // single crammed row is where the tag/action squeeze
                        // actually happened. actionHtml is a sibling of the
                        // name+status column, not nested inside the status
                        // row, so align-items:stretch on the outer row lets
                        // it span BOTH lines instead of only the shorter
                        // status row.
                        // FF and Level are a measure of how tough THEY are -
                        // meaningless against your own faction, so only the
                        // enemy side ever gets them, and only if not hidden
                        // via the ⚙️ Settings toggles.
                        const levelBadge = (isEnemy && showEnemyLevel) ? levelTextHtml(m.level) : '';
                        const ffBadge = (isEnemy && showFfScore) ? ffBadgeHtml(m.ff_score) : '';
                        // Only the enemy side gets this - "when did they last
                        // act" is a threat signal against the opponent, not
                        // something that means anything for your own faction.
                        const lastActionHtml = (isEnemy && m.last_action_ts) ? ` <span style="color:#666;">·</span> <span style="color:#888;">🕐 ${formatLastAction(m.last_action_ts)}</span>` : '';
                        return `<div style="display:flex; align-items:stretch; gap:4px; padding:3px 0; border-bottom:1px solid #1f2229; font-size:0.72em; overflow:hidden;">
                            <div style="flex:1; min-width:0; display:flex; flex-direction:column; justify-content:center; gap:1px; overflow:hidden;">
                                <div style="display:flex; align-items:center; gap:3px; overflow:hidden;">
                                    ${onlineDotHtml(m.online_status)}
                                    <a href="https://www.torn.com/profiles.php?XID=${m.id}" target="_blank" style="color:#fff; text-decoration:none; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; min-width:0; flex:0 1 auto;">${star}${m.name}</a>
                                    ${levelBadge}
                                    ${ffBadge}
                                    ${odIcon}
                                </div>
                                ${showStatus ? `<span style="color:${tag.color}; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${tag.label}</span>${lastActionHtml}` : ''}
                            </div>
                            ${actionHtml}
                        </div>`;
                    };
                    // Same descending-by-stat sort as the enemy side, so
                    // strongest-first ordering is consistent on both columns
                    // instead of whatever raw order war-status happened to
                    // return "our faction" in.
                    const usList = (data.us || []).slice().sort((a, b) => (b.sort_stat || 0) - (a.sort_stat || 0));
                    const usRows = usList.map(m => compactRow(m, false)).join('') || '<div style="color:#666; font-size:0.75em;">No data</div>';
                    const themRows = validTargets.map(m => compactRow(m, true)).join('') || '<div style="color:#666; font-size:0.75em;">No data</div>';
                    contentHtml = `<div style="display:flex; gap:8px;">
                        <div style="flex:0 0 38%; min-width:0;">
                            <div style="color:#4CAF50; font-weight:bold; font-size:0.7em; margin-bottom:4px; text-align:center;">OUR FACTION</div>
                            ${usRows}
                        </div>
                        <div style="flex:1; min-width:0; border-left:1px solid #333; padding-left:8px;">
                            <div style="color:#f44336; font-weight:bold; font-size:0.7em; margin-bottom:4px; text-align:center;">ENEMY</div>
                            ${themRows}
                        </div>
                    </div>`;
                } else {
                    const rowsHtml = validTargets.map(m => {
                        const tag = abbreviateStatus(m.state, m.until, m.desc);
                        const name = (isFavorited(m.id) ? `⭐ ${m.name}` : m.name) + (showEnemyLevel ? levelTextHtml(m.level) : '') + (showFfScore ? ffBadgeHtml(m.ff_score) : '');
                        return rowHtml(name, showStatus ? `<span style="color:${tag.color};">${tag.label}</span>` : '', buildTargetActionHtml(m), m.online_status, m.id, odBadgeHtml(m.last_od), m.last_action_ts);
                    }).join('');
                    contentHtml = rowsHtml || `<div style="color:#888;">${beatableOnlyFilter ? 'No valid targets found under your stats.' : 'No enemy members found.'}</div>`;
                }

                document.getElementById('wt-panel-body-war').innerHTML = chainHtml + contentHtml;
                wireAttackButtons(document.getElementById('wt-panel-body-war'));
                document.querySelectorAll('.wt-call-target-btn').forEach(btn => {
                    btn.addEventListener('click', () => callTargetCompanion(parseInt(btn.dataset.tid, 10), btn.dataset.tname));
                });
                document.querySelectorAll('.wt-release-target-btn').forEach(btn => {
                    btn.addEventListener('click', () => releaseTargetCompanion(parseInt(btn.dataset.tid, 10)));
                });
            } catch (e) {
                // See renderTargetsPanel's catch for why this is skipped once
                // the panel has already loaded successfully at least once.
                if (body.dataset.wtLoaded === '1') { console.warn('[Wartorn] War panel refresh failed:', e); return; }
                if (openWindows.has('war') && document.getElementById('wt-panel-body-war')) {
                    document.getElementById('wt-panel-body-war').innerHTML = `<div style="color:#f44336;">Failed to load (${(e && e.message) || 'unknown error'}) - if this persists, check your Wartorn key is still valid.</div>`;
                }
            }
        }

        // Same coordination mechanism as the dashboard's own milestone
        // buildup UI - reads/writes the exact same chain_hit_calls/
        // chain_bonus_votes rows via the mirrored /api/companion/chain-calls*
        // routes, so calling a hit here shows up on the dashboard instantly
        // (well, next ~15s poll) and vice versa.
        async function renderMilestonePanel() {
            const body = document.getElementById('wt-panel-body-milestone');
            if (!body) return;
            try {
                const data = await getPanelData('milestone', 'chain-calls');
                body.dataset.wtLoaded = '1';
                if (!openWindows.has('milestone') || !document.getElementById('wt-panel-body-milestone')) return;
                if (!data || !data.active) {
                    lastMilestoneHitsRemaining = null;
                    document.getElementById('wt-panel-body-milestone').innerHTML = '<div style="color:#888;">No chain hit coordination active right now.</div>';
                    return;
                }
                lastMilestoneHitsRemaining = data.hitsRemaining;

                let html = `<div style="color:#FF9800; font-weight:bold; margin-bottom:8px;">Chain Hit ${data.milestone} - ${data.hitsRemaining} hit${data.hitsRemaining === 1 ? '' : 's'} away</div>`;
                data.hitNumbers.forEach(hit => {
                    const call = data.calls[hit];
                    const isMine = call && call.playerId === data.myPlayerId;
                    const isBonus = hit === data.milestone;
                    const action = call
                        ? `<span style="color:#aaa; font-size:0.8em;">${call.playerName}${isMine ? ' (you)' : ''}</span>`
                        : `<span class="wt-call-btn" data-hit="${hit}" style="background:#4CAF50; color:#fff; padding:2px 8px; border-radius:3px; font-size:0.8em; cursor:pointer;">Call</span>`;
                    html += `<div style="display:flex; justify-content:space-between; align-items:center; padding:5px 0; border-bottom:1px solid #1f2229;">
                        <span style="color:${isBonus ? '#f44336' : '#00e5ff'}; font-weight:bold;">#${hit}${isBonus ? ' 🎁' : ''}</span>
                        ${action}
                    </div>`;
                });

                html += `<div style="margin-top:10px; padding-top:8px; border-top:1px solid #333; color:#f44336; font-weight:bold; font-size:0.85em;">🎁 Vote for bonus hit:</div>`;
                (data.bonusCandidates || []).forEach(c => {
                    const isMyVote = data.myVote === c.playerId;
                    const safeName = String(c.playerName || 'Unknown').replace(/"/g, '&quot;');
                    html += `<div style="display:flex; justify-content:space-between; align-items:center; padding:4px 0;">
                        <span style="color:#fff; font-size:0.85em;">${c.playerName} (${c.votes})</span>
                        <span class="wt-vote-btn" data-cid="${c.playerId}" data-cname="${safeName}" style="background:${isMyVote ? '#4CAF50' : '#252525'}; border:1px solid #444; color:#fff; padding:2px 8px; border-radius:3px; font-size:0.8em; cursor:pointer;">${isMyVote ? '✓' : 'Vote'}</span>
                    </div>`;
                });

                document.getElementById('wt-panel-body-milestone').innerHTML = html;
                document.querySelectorAll('.wt-call-btn').forEach(btn => {
                    btn.addEventListener('click', () => callMilestoneHit(parseInt(btn.dataset.hit, 10)));
                });
                document.querySelectorAll('.wt-vote-btn').forEach(btn => {
                    btn.addEventListener('click', () => voteMilestoneBonus(parseInt(btn.dataset.cid, 10), btn.dataset.cname));
                });
            } catch (e) {
                // See renderTargetsPanel's catch for why this is skipped once
                // the panel has already loaded successfully at least once.
                if (body.dataset.wtLoaded === '1') { console.warn('[Wartorn] Chain Hits refresh failed:', e); return; }
                if (openWindows.has('milestone') && document.getElementById('wt-panel-body-milestone')) {
                    document.getElementById('wt-panel-body-milestone').innerHTML = `<div style="color:#f44336;">Failed to load (${(e && e.message) || 'unknown error'}) - if this persists, check your Wartorn key is still valid.</div>`;
                }
            }
        }
        async function callMilestoneHit(hit) {
            try { await postToWartorn('chain-calls/call', { hit_number: hit }); } catch (e) {}
            delete panelCache.milestone;
            renderMilestonePanel();
        }
        async function voteMilestoneBonus(candidateId, candidateName) {
            try { await postToWartorn('chain-calls/vote', { candidate_id: candidateId, candidate_name: candidateName }); } catch (e) {}
            delete panelCache.milestone;
            renderMilestonePanel();
        }

        function renderSettingsPanel() {
            const body = document.getElementById('wt-panel-body-settings');
            if (!body) return;

            const slider = (id, label, value, min, max, step, unit) => `
                <label style="display:flex; flex-direction:column; gap:3px; color:#aaa; font-size:0.75em;">
                    <span>${label}: <span id="${id}-val" style="color:#00e5ff; font-weight:bold;">${value}${unit || ''}</span></span>
                    <input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${value}" style="cursor:pointer;">
                </label>`;

            body.innerHTML = `
                <div style="display:flex; flex-direction:column; gap:12px;">
                    ${slider('wt-set-font', 'Font Size', fontSizeSetting, 10, 18, 1, 'px')}
                    ${slider('wt-set-opacity', 'Opacity', Math.round(opacitySetting * 100), 50, 100, 5, '%')}


                    <div style="display:flex; flex-direction:column; gap:8px; border-top:1px solid #333; padding-top:10px;">
                        <label style="display:flex; align-items:center; gap:8px; color:#ccc; font-size:0.85em; cursor:pointer;">
                            <input type="checkbox" id="wt-set-showfaction" ${showFactionStatusPanel ? 'checked' : ''} style="cursor:pointer;">
                            Show our faction too (War Targets)
                        </label>
                        <label style="display:flex; align-items:center; gap:8px; color:#ccc; font-size:0.85em; cursor:pointer;">
                            <input type="checkbox" id="wt-set-beatable" ${beatableOnlyFilter ? 'checked' : ''} style="cursor:pointer;">
                            Beatable targets only
                        </label>
                        <label style="display:flex; align-items:center; gap:8px; color:#8BC34A; font-size:0.85em; cursor:pointer; padding-left:18px;">
                            <input type="checkbox" id="wt-set-beatable-eff" ${beatableUseEffective ? 'checked' : ''} style="cursor:pointer;">
                            ...using effective stats (not base)
                        </label>
                        <label style="display:flex; align-items:center; gap:8px; color:#ccc; font-size:0.85em; cursor:pointer;">
                            <input type="checkbox" id="wt-set-showff" ${showFfScore ? 'checked' : ''} style="cursor:pointer;">
                            Show FF score (War Targets)
                        </label>
                        <label style="display:flex; align-items:center; gap:8px; color:#ccc; font-size:0.85em; cursor:pointer;">
                            <input type="checkbox" id="wt-set-showlevel" ${showEnemyLevel ? 'checked' : ''} style="cursor:pointer;">
                            Show enemy level (War Targets)
                        </label>
                        <label style="display:flex; align-items:center; gap:8px; color:#ccc; font-size:0.85em; cursor:pointer;">
                            <input type="checkbox" id="wt-set-showstatus" ${showStatus ? 'checked' : ''} style="cursor:pointer;">
                            Show status (War Targets)
                        </label>
                        <label style="display:flex; align-items:center; gap:8px; color:#ccc; font-size:0.85em; cursor:pointer;">
                            <input type="checkbox" id="wt-set-flightsound" ${flightSoundEnabled ? 'checked' : ''} style="cursor:pointer;">
                            ✈️ Flight landing sound (30s warning)
                        </label>
                        <label style="display:flex; align-items:center; gap:8px; color:#ccc; font-size:0.85em; cursor:pointer;">
                            <input type="checkbox" id="wt-set-chainsound" ${chainSoundEnabled ? 'checked' : ''} style="cursor:pointer;">
                            ⛓️ Chain warning sound
                        </label>
                        <label style="display:flex; align-items:center; gap:8px; color:#ccc; font-size:0.85em;">
                            Sound <select id="wt-set-chainsound-type" style="background:#0b0c10; border:1px solid #444; color:#fff; padding:3px 6px; border-radius:3px;">${Object.keys(CHAIN_WARN_SOUNDS).map(k => '<option value="' + k + '"' + (k === chainWarnSound ? ' selected' : '') + '>' + CHAIN_WARN_SOUNDS[k] + '</option>').join('')}</select>
                        </label>
                        <label style="display:flex; align-items:center; gap:8px; color:#ccc; font-size:0.85em;">
                            Warn at <input type="number" id="wt-set-chainwarn" min="30" max="300" step="10" value="${chainWarnSecs}" style="width:70px; background:#0b0c10; border:1px solid #444; color:#fff; padding:3px 6px; border-radius:3px;"> seconds left
                        </label>
                        <label style="display:flex; align-items:center; gap:8px; color:#ccc; font-size:0.85em; cursor:pointer;">
                            <input type="checkbox" id="wt-set-chainhitssiren" ${chainHitsSirenEnabled ? 'checked' : ''} style="cursor:pointer;">
                            🔔 Chain Hits alert sound
                            <span id="wt-set-chainhitssiren-test" style="cursor:pointer; color:#00e5ff; font-size:0.85em; margin-left:auto; text-decoration:underline;">Test</span>
                        </label>
                        <label style="display:flex; align-items:center; gap:8px; color:#ccc; font-size:0.85em;">
                            🎒 Item Hotbar <select id="wt-set-item-hotbar-mode" style="background:#0b0c10; border:1px solid #444; color:#fff; padding:3px 6px; border-radius:3px; margin-left:auto;">
                                <option value="item-armory-only"${wtItemHotbarMode === 'item-armory-only' ? ' selected' : ''}>Show on Items/Armory only</option>
                                <option value="everywhere"${wtItemHotbarMode === 'everywhere' ? ' selected' : ''}>Show everywhere</option>
                                <option value="hide"${wtItemHotbarMode === 'hide' ? ' selected' : ''}>Hide</option>
                            </select>
                        </label>
                    </div>

                    <div style="display:flex; flex-direction:column; gap:6px; border-top:1px solid #333; padding-top:10px;">
                        <div style="color:#888; font-size:0.75em;">
                            🔑 Wartorn key: ${userApiKey ? ('••••' + userApiKey.slice(-4)) : '<span style="color:#f44336;">not linked</span>'}
                        </div>
                        <button id="wt-set-change-key" style="background:#252525; border:1px solid #444; color:#00e5ff; padding:7px; border-radius:4px; cursor:pointer; font-size:0.8em; font-weight:bold;">Change Wartorn Key</button>
                    </div>

                    <div style="text-align:center; color:#555; font-size:0.7em; padding-top:4px;">
                        Wartorn Companion v${(typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || COMPANION_VERSION_FALLBACK}${wtOnFallback ? ' <span style="color:#E91E63; font-weight:bold;">(Fallback)</span>' : ''}
                    </div>
                </div>
            `;

            // Width/height no longer have sliders here at all - every
            // window is individually resizable now (see
            // makeWindowDraggableAndResizable), so there's no single
            // global size worth exposing a setting for. Font-size/opacity
            // still apply live to whatever's already open.
            const bindSlider = (id, gmKey, setter, unit, isPercent) => {
                document.getElementById(id).addEventListener('input', (e) => {
                    const raw = parseInt(e.target.value, 10);
                    const stored = isPercent ? raw / 100 : raw;
                    setter(stored);
                    safeGmSet(gmKey, stored);
                    document.getElementById(id + '-val').innerText = raw + unit;
                    applyLiveAppearanceToAllWindows();
                });
            };
            bindSlider('wt-set-font', 'wt_font_size', (v) => fontSizeSetting = v, 'px', false);
            bindSlider('wt-set-opacity', 'wt_panel_opacity', (v) => opacitySetting = v, '%', true);

            document.getElementById('wt-set-showfaction').addEventListener('change', (e) => {
                showFactionStatusPanel = e.target.checked;
                safeGmSet('wt_show_faction_status', showFactionStatusPanel);
            });
            document.getElementById('wt-set-beatable').addEventListener('change', (e) => {
                beatableOnlyFilter = e.target.checked;
                safeGmSet('wt_beatable_only', beatableOnlyFilter);
            });
            document.getElementById('wt-set-beatable-eff').addEventListener('change', (e) => {
                beatableUseEffective = e.target.checked;
                safeGmSet('wt_beatable_effective', beatableUseEffective);
            });
            document.getElementById('wt-set-showff').addEventListener('change', (e) => {
                showFfScore = e.target.checked;
                safeGmSet('wt_show_ff', showFfScore);
            });
            document.getElementById('wt-set-showlevel').addEventListener('change', (e) => {
                showEnemyLevel = e.target.checked;
                safeGmSet('wt_show_level', showEnemyLevel);
            });
            document.getElementById('wt-set-showstatus').addEventListener('change', (e) => {
                showStatus = e.target.checked;
                safeGmSet('wt_show_status', showStatus);
            });
            document.getElementById('wt-set-flightsound').addEventListener('change', (e) => {
                flightSoundEnabled = e.target.checked;
                safeGmSet('wt_flight_sound', flightSoundEnabled);
                if (flightSoundEnabled) unlockAudioContext();
            });
            document.getElementById('wt-set-chainsound').addEventListener('change', (e) => {
                chainSoundEnabled = e.target.checked;
                safeGmSet('wt_chain_sound', chainSoundEnabled);
                if (chainSoundEnabled) unlockAudioContext();
            });
            document.getElementById('wt-set-chainwarn').addEventListener('change', (e) => {
                chainWarnSecs = Math.min(300, Math.max(30, parseInt(e.target.value, 10) || 120));
                e.target.value = chainWarnSecs;
                safeGmSet('wt_chain_warn_secs', chainWarnSecs);
            });
            document.getElementById('wt-set-chainsound-type').addEventListener('change', (e) => {
                chainWarnSound = Object.prototype.hasOwnProperty.call(CHAIN_WARN_SOUNDS, e.target.value) ? e.target.value : 'beep';
                safeGmSet('wt_chain_warn_sound', chainWarnSound);
                // Saved to the account so the same choice follows you to other devices.
                postToWartorn('chain-settings', { chainWarnSound: chainWarnSound }).catch(() => {});
            });
            document.getElementById('wt-set-chainhitssiren').addEventListener('change', (e) => {
                chainHitsSirenEnabled = e.target.checked;
                safeGmSet('wt_chain_hits_siren', chainHitsSirenEnabled);
                if (chainHitsSirenEnabled) unlockAudioContext();
            });
            document.getElementById('wt-set-item-hotbar-mode').addEventListener('change', (e) => {
                wtItemHotbarMode = e.target.value;
                safeGmSet('wt_item_hotbar_mode', wtItemHotbarMode);
                wtRenderItemHotbar();
            });
            document.getElementById('wt-set-chainhitssiren-test').addEventListener('click', (e) => {
                // Sits inside the checkbox's own <label> for layout, which
                // would otherwise also toggle the checkbox on click (native
                // browser behavior for anything inside a label) - stopped
                // here so "Test" only ever plays the sound.
                e.preventDefault();
                e.stopPropagation();
                unlockAudioContext();
                playChainHitsChime();
            });
            // Same slide-out panel the Tampermonkey menu command and the
            // "Auto-link not working?" link use - previously the ONLY way
            // to change the key from inside the companion itself was that
            // menu, which is easy to never notice since it's tucked away
            // in the browser extension's own dropdown, not the page.
            document.getElementById('wt-set-change-key').addEventListener('click', showManualLinkPanel);
        }

        // Torn's status.color ('green'/'red'/'blue'/etc.) straight from the
        // API - a plain hex map instead of the dashboard's CSS classes
        // (status-green etc.), which don't exist inside this userscript's
        // injected DOM.
        function tornColorToHex(c) {
            if (c === 'green') return '#4CAF50';
            if (c === 'red') return '#f44336';
            if (c === 'blue') return '#2196F3';
            return '#888';
        }
        async function addVendettaCompanion() {
            const input = document.getElementById('wt-vendetta-add-input');
            if (!input) return;
            const raw = input.value.trim();
            if (!raw) return;
            const idMatch = raw.match(/\D*(\d+)/);
            const target_id = idMatch ? idMatch[1] : raw;
            input.value = '';
            try { await postToWartorn('vendettas', { target_id }); } catch (e) {}
            delete panelCache.vendetta;
            renderVendettaPanel();
        }
        async function deleteVendettaCompanion(id) {
            try { await deleteFromWartorn('vendettas/' + id); } catch (e) {}
            delete panelCache.vendetta;
            renderVendettaPanel();
        }

        // Targets vs Faction - same split as the dashboard's own Vendettas
        // tab. Which mode is showing is purely a local display choice (GM
        // storage, like every other panel toggle), but WHICH faction is
        // tracked is shared with the dashboard server-side (see
        // GET/POST .../vendettas/faction-id) - that's the whole point of
        // this toggle: see "your" faction target here without re-typing it
        // on torn.com.
        let vendettaViewMode = safeGmGet('wt_vendetta_view', 'targets');
        let companionVendettaFactionId = { loaded: false, fetchedAt: 0, id: null };
        async function refreshVendettaFactionId(force) {
            if (!force && companionVendettaFactionId.loaded && Date.now() - companionVendettaFactionId.fetchedAt < 10000) return;
            try {
                const d = await fetchFromWartorn('vendettas/faction-id');
                companionVendettaFactionId = { loaded: true, fetchedAt: Date.now(), id: (d && d.factionId) ? String(d.factionId) : null };
            } catch (e) {}
        }
        async function setVendettaFactionIdCompanion(id) {
            try { await postToWartorn('vendettas/faction-id', { factionId: id || null }); } catch (e) {}
            companionVendettaFactionId = { loaded: true, fetchedAt: Date.now(), id: id || null };
            delete panelCache['vendettaFaction_' + id];
            renderVendettaPanel();
        }
        function setVendettaViewMode(mode) {
            vendettaViewMode = mode;
            safeGmSet('wt_vendetta_view', mode);
            // A fresh mode starts its own "has this ever loaded" tracking -
            // without this, switching to Faction right after Targets loaded
            // successfully would make a genuine first-time Faction failure
            // silently swallow its own error (see the wtLoaded check in both
            // bodies below), since the flag was already '1' from Targets.
            const body = document.getElementById('wt-panel-body-vendetta');
            if (body) body.dataset.wtLoaded = '';
            renderVendettaPanel();
        }
        function vendettaToggleBarHtml() {
            const targetsActive = vendettaViewMode !== 'faction';
            const btn = (mode, label, active) => `<span class="wt-vendetta-mode-btn" data-mode="${mode}" style="flex:1; text-align:center; padding:6px 0; border-radius:4px; font-size:0.85em; font-weight:bold; cursor:pointer; background:${active ? '#E91E63' : '#252525'}; color:${active ? '#fff' : '#888'}; border:1px solid ${active ? '#E91E63' : '#444'};">${label}</span>`;
            return `<div style="display:flex; gap:4px; margin-bottom:10px;">${btn('targets', '🔪 Targets', targetsActive)}${btn('faction', '🏴 Faction', !targetsActive)}</div>`;
        }
        function wireVendettaToggleBar(body) {
            body.querySelectorAll('.wt-vendetta-mode-btn').forEach(btn => {
                btn.addEventListener('click', () => setVendettaViewMode(btn.dataset.mode));
            });
        }

        async function renderVendettaTargetsBody(body) {
            const addFormHtml = vendettaToggleBarHtml() + `<div style="display:flex; gap:4px; margin-bottom:10px;">
                <input id="wt-vendetta-add-input" type="text" placeholder="Player ID or profile link" style="flex:1; min-width:0; background:#0b0c10; border:1px solid #444; color:#fff; padding:6px 8px; border-radius:4px; font-size:0.85em;">
                <span id="wt-vendetta-add-btn" style="background:#E91E63; color:#fff; padding:0 12px; border-radius:4px; font-size:0.9em; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; white-space:nowrap;">+ Add</span>
            </div>`;
            const wireAddForm = () => {
                wireVendettaToggleBar(body);
                const addBtn = document.getElementById('wt-vendetta-add-btn');
                if (addBtn) addBtn.addEventListener('click', addVendettaCompanion);
                const addInput = document.getElementById('wt-vendetta-add-input');
                if (addInput) addInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') addVendettaCompanion(); });
            };
            try {
                const data = await getPanelData('vendetta', 'vendettas');
                body.dataset.wtLoaded = '1';
                if (!openWindows.has('vendetta') || vendettaViewMode === 'faction' || !document.getElementById('wt-panel-body-vendetta')) return;
                const vendettas = (data && data.vendettas) || [];
                if (!vendettas.length) {
                    body.innerHTML = addFormHtml + '<div style="color:#888;">No vendetta targets saved yet.</div>';
                    wireAddForm();
                    return;
                }
                const rowsHtml = vendettas.map(v => {
                    const statusText = v.desc || v.state || 'Unknown';
                    const statText = v.display_stat || v.stat_estimate || '?';
                    const subtitleHtml = `<span style="color:${tornColorToHex(v.color)};">${statusText}</span> <span style="color:#666;">·</span> <span style="color:#888;">${statText}</span>`;
                    const safeName = String(v.name || 'Unknown').replace(/"/g, '&quot;');
                    const attackHtml = attackButtonHtml(v.target_id);
                    const messageBtn = `<a href="https://www.torn.com/messages.php#/p=compose&XID=${v.target_id}" target="_blank" style="background:#252525; border:1px solid #444; color:#ccc; padding:0 8px; border-radius:4px; font-size:0.95em; text-decoration:none; display:inline-flex; align-items:center; justify-content:center; box-sizing:border-box;" title="Message">✉️</a>`;
                    const bountyBtn = `<a href="https://www.torn.com/bounties.php?p=add&XID=${v.target_id}" target="_blank" style="background:#252525; border:1px solid #444; color:#ccc; padding:0 8px; border-radius:4px; font-size:0.95em; text-decoration:none; display:inline-flex; align-items:center; justify-content:center; box-sizing:border-box;" title="Bounty">🎯</a>`;
                    const deleteBtn = `<span class="wt-vendetta-delete-btn" data-tid="${v.target_id}" style="background:#252525; border:1px solid #444; color:#ff5555; padding:0 8px; border-radius:4px; font-size:0.95em; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; box-sizing:border-box;" title="Delete">🗑️</span>`;
                    const actionHtml = `<div style="display:flex; gap:3px; align-items:stretch;">${messageBtn}${bountyBtn}${deleteBtn}${attackHtml}</div>`;
                    return rowHtml(safeName, subtitleHtml, actionHtml, v.online_status, v.target_id);
                }).join('');
                body.innerHTML = addFormHtml + rowsHtml;
                wireAddForm();
                wireAttackButtons(body);
                body.querySelectorAll('.wt-vendetta-delete-btn').forEach(btn => {
                    btn.addEventListener('click', () => deleteVendettaCompanion(btn.dataset.tid));
                });
            } catch (e) {
                // See renderTargetsPanel's catch for why this is skipped once
                // the panel has already loaded successfully at least once.
                if (body.dataset.wtLoaded === '1') { console.warn('[Wartorn] Vendettas refresh failed:', e); return; }
                if (openWindows.has('vendetta') && vendettaViewMode !== 'faction' && document.getElementById('wt-panel-body-vendetta')) {
                    document.getElementById('wt-panel-body-vendetta').innerHTML = addFormHtml + `<div style="color:#f44336;">Failed to load (${(e && e.message) || 'unknown error'}) - if this persists, check your Wartorn key is still valid.</div>`;
                    wireAddForm();
                }
            }
        }

        // Grouped sort, same order as the dashboard's own
        // vendettaFactionSortCompare (frontend/index.html) - can't literally
        // share the function across these two files, so keep this in sync
        // by hand if the order ever changes. OK first (highest battlestat),
        // then Hospital (soonest release first), then Traveling/Abroad
        // (soonest landing first), then Jail/Federal last.
        function vendettaFactionSortGroup(state) {
            const s = String(state || '').toLowerCase();
            if (s === 'okay') return 0;
            if (s === 'hospital') return 1;
            if (s === 'traveling' || s === 'abroad') return 2;
            if (s === 'jail' || s === 'federal') return 3;
            return 4;
        }
        function vendettaFactionSortCompare(a, b) {
            const ga = vendettaFactionSortGroup(a.state);
            const gb = vendettaFactionSortGroup(b.state);
            if (ga !== gb) return ga - gb;
            if (ga === 1 || ga === 2) {
                const ua = a.until || Infinity;
                const ub = b.until || Infinity;
                if (ua !== ub) return ua - ub;
            }
            const sa = a.sort_stat || 0;
            const sb = b.sort_stat || 0;
            if (sa !== sb) return sb - sa;
            return (a.name || '').localeCompare(b.name || '');
        }

        // Faction mode - mirrors the dashboard's Faction Tracker sub-tab:
        // pick (or just view, if already set on the dashboard) a faction ID
        // and see its members' live status, grouped OK/Hospital/Traveling/
        // Jail (see vendettaFactionSortCompare above), with an attack
        // button straight from this panel. No attack-log side here (there's
        // no room for it in a 280px panel, and the dashboard already has
        // it) - this is the status-tracking half only.
        // Compact tracked-factions chip row + unread-alert line - the small
        // part of the dashboard's Stakeouts UI that fits a 280px panel.
        // Tapping a chip loads it into the roster view below (same
        // setVendettaFactionIdCompanion the input bar already uses). Full
        // threshold editing stays on the dashboard - no room for 5 inline
        // controls here.
        async function stakeoutChipsAndAlertsHtml() {
            let chipsHtml = '';
            let alertsLineHtml = '';
            try {
                const data = await getPanelData('vendettaStakeouts', 'vendettas/stakeouts');
                const stakeouts = (data && data.stakeouts) || [];
                if (stakeouts.length) {
                    chipsHtml = `<div style="display:flex; gap:4px; flex-wrap:wrap; margin-bottom:6px;">${stakeouts.map(s =>
                        `<span class="wt-vendetta-stakeout-chip" data-fid="${s.target_faction_id}" style="background:#252525; border:1px solid #444; color:#ccc; padding:2px 8px; border-radius:10px; font-size:0.75em; cursor:pointer;">${s.faction_name || ('Faction ' + s.target_faction_id)}</span>`
                    ).join('')}</div>`;
                }
            } catch (e) {}
            try {
                const alertData = await getPanelData('vendettaStakeoutAlertsUnread', 'vendettas/stakeout-alerts/unread-count');
                const unread = (alertData && alertData.unread) || 0;
                if (unread > 0) {
                    alertsLineHtml = `<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; color:#E91E63; font-size:0.8em;"><span>🔔 ${unread} new alert${unread > 1 ? 's' : ''}</span><span id="wt-vendetta-stakeout-mark-read" style="cursor:pointer; text-decoration:underline; color:#888;">mark read</span></div>`;
                }
            } catch (e) {}
            return chipsHtml + alertsLineHtml;
        }

        async function renderVendettaFactionBody(body) {
            await refreshVendettaFactionId();
            const factionId = companionVendettaFactionId.id;
            const inputBarHtml = `<div style="display:flex; gap:4px; margin-bottom:8px;">
                <input id="wt-vendetta-faction-input" type="text" placeholder="Faction ID" value="${factionId || ''}" style="flex:1; min-width:0; background:#0b0c10; border:1px solid #444; color:#fff; padding:6px 8px; border-radius:4px; font-size:0.85em;">
                <span id="wt-vendetta-faction-track-btn" style="background:#E91E63; color:#fff; padding:0 10px; border-radius:4px; font-size:0.85em; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; white-space:nowrap;">Track</span>
                ${factionId ? `<span id="wt-vendetta-faction-clear-btn" title="Clear" style="background:#252525; border:1px solid #444; color:#ccc; padding:0 10px; border-radius:4px; font-size:0.85em; cursor:pointer; display:inline-flex; align-items:center; justify-content:center;">✕</span>` : ''}
            </div>`;
            const stakeoutExtrasHtml = await stakeoutChipsAndAlertsHtml();
            const header = vendettaToggleBarHtml() + stakeoutExtrasHtml + inputBarHtml;
            const wireHeader = () => {
                wireVendettaToggleBar(body);
                const trackBtn = document.getElementById('wt-vendetta-faction-track-btn');
                if (trackBtn) trackBtn.addEventListener('click', () => {
                    const input = document.getElementById('wt-vendetta-faction-input');
                    const match = input && String(input.value || '').match(/\d+/);
                    if (!match) return;
                    setVendettaFactionIdCompanion(match[0]);
                    postToWartorn('vendettas/stakeouts', { target_faction_id: match[0] }).then(() => {
                        delete panelCache.vendettaStakeouts;
                        renderVendettaPanel();
                    }).catch(() => {});
                });
                const inputEl = document.getElementById('wt-vendetta-faction-input');
                if (inputEl) inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('wt-vendetta-faction-track-btn').click(); });
                const clearBtn = document.getElementById('wt-vendetta-faction-clear-btn');
                if (clearBtn) clearBtn.addEventListener('click', () => setVendettaFactionIdCompanion(null));
                body.querySelectorAll('.wt-vendetta-stakeout-chip').forEach(chip => {
                    chip.addEventListener('click', () => setVendettaFactionIdCompanion(chip.dataset.fid));
                });
                const markReadEl = document.getElementById('wt-vendetta-stakeout-mark-read');
                if (markReadEl) markReadEl.addEventListener('click', () => {
                    postToWartorn('vendettas/stakeout-alerts/mark-read', {}).then(() => {
                        delete panelCache.vendettaStakeoutAlertsUnread;
                        pollStakeoutAlerts();
                        renderVendettaPanel();
                    }).catch(() => {});
                });
            };

            if (!factionId) {
                body.innerHTML = header + '<div style="color:#888;">No faction tracked yet - set one here or on the dashboard\'s Vendettas tab.</div>';
                wireHeader();
                return;
            }

            try {
                const data = await getPanelData('vendettaFaction_' + factionId, 'vendettas/faction/' + factionId, 15000);
                body.dataset.wtLoaded = '1';
                if (!openWindows.has('vendetta') || vendettaViewMode !== 'faction' || !document.getElementById('wt-panel-body-vendetta')) return;
                if (!data || data.error) {
                    body.innerHTML = header + `<div style="color:#f44336;">${(data && data.error) || 'Failed to load faction.'}</div>`;
                    wireHeader();
                    return;
                }
                const members = data.members || [];
                if (!members.length) {
                    body.innerHTML = header + '<div style="color:#888;">No members found.</div>';
                    wireHeader();
                    return;
                }
                const sorted = members.slice().sort(vendettaFactionSortCompare);
                const nameLine = `<div style="color:#aaa; font-size:0.8em; margin-bottom:8px;">${data.faction_name || ''}${data.tag ? ' [' + data.tag + ']' : ''}</div>`;
                const rowsHtml = sorted.map(m => {
                    const abbr = abbreviateStatus(m.state, m.until, m.desc);
                    const statColor = m.stat_source === 'API' ? '#00BCD4' : (m.stat_source === 'SPY' ? '#FFD700' : (m.stat_source === 'TS' ? '#4CAF50' : '#FF9800'));
                    const statLabel = m.sort_stat > 0 ? ((m.stat_source === 'FFS' ? 'Est: ' : '') + Number(m.sort_stat).toLocaleString()) : '?';
                    const ffHtml = m.ff_score ? ` <span style="color:${getFFColour(m.ff_score)};">FF ${Number(m.ff_score).toFixed(2)}</span>` : '';
                    const subtitleHtml = `<span style="color:${abbr.color}; font-weight:bold;">${abbr.label}</span> <span style="color:#666;">·</span> <span style="color:${statColor};">${statLabel}</span>${ffHtml}`;
                    const attackHtml = attackButtonHtml(m.id);
                    return rowHtml(m.name, subtitleHtml, attackHtml, m.online_status, m.id);
                }).join('');
                body.innerHTML = header + nameLine + rowsHtml;
                wireHeader();
                wireAttackButtons(body);
            } catch (e) {
                if (body.dataset.wtLoaded === '1') { console.warn('[Wartorn] Faction tracker refresh failed:', e); return; }
                if (openWindows.has('vendetta') && vendettaViewMode === 'faction' && document.getElementById('wt-panel-body-vendetta')) {
                    body.innerHTML = header + `<div style="color:#f44336;">Failed to load (${(e && e.message) || 'unknown error'}).</div>`;
                    wireHeader();
                }
            }
        }

        async function renderVendettaPanel() {
            const body = document.getElementById('wt-panel-body-vendetta');
            if (!body) return;
            if (vendettaViewMode === 'faction') await renderVendettaFactionBody(body);
            else await renderVendettaTargetsBody(body);
        }

        // Persisted via GM storage (not just an in-memory variable) so a
        // running timer survives Torn's frequent page navigations/reloads,
        // not just staying alive as long as this one page stays open.
        let customTimerTargetMs = safeGmGet('wt_timer_target_ms', null);
        let customTimerLabel = safeGmGet('wt_timer_label', '');
        function startCustomTimer(durationMs, label) {
            customTimerTargetMs = Date.now() + durationMs;
            customTimerLabel = label || '';
            safeGmSet('wt_timer_target_ms', customTimerTargetMs);
            safeGmSet('wt_timer_label', customTimerLabel);
            unlockAudioContext();
            if (openWindows.has('timer')) renderTimerPanel();
        }
        function cancelCustomTimer() {
            customTimerTargetMs = null;
            customTimerLabel = '';
            safeGmSet('wt_timer_target_ms', null);
            safeGmSet('wt_timer_label', '');
            if (openWindows.has('timer')) renderTimerPanel();
        }
        // A small floating notice for when the timer fires while its panel
        // isn't even open - the sound alone is easy to miss/misattribute if
        // there's nothing on screen explaining what just made noise.
        // clickUrl (optional) makes the whole toast clickable, opening
        // that URL in a new tab - used by wtChatSend's "link your Discord
        // account" nudge to jump straight to the relevant Discord
        // channel, since this toast is plain text (textContent, not
        // innerHTML) and can't embed an actual <a> itself.
        function showCompanionToast(msg, clickUrl) {
            const toast = document.createElement('div');
            toast.textContent = msg;
            toast.style.cssText = 'position:fixed; top:16px; right:16px; z-index:99999999; background:rgba(21,23,28,0.97); border:1px solid #00e5ff; color:#fff; padding:10px 16px; border-radius:6px; font-size:0.9em; font-weight:bold; box-shadow:0 4px 16px rgba(0,0,0,0.6); max-width:280px;';
            if (clickUrl) {
                toast.style.cursor = 'pointer';
                toast.title = 'Click to open';
                toast.addEventListener('click', () => window.open(clickUrl, '_blank'));
            }
            document.body.appendChild(toast);
            setTimeout(() => toast.remove(), 8000);
        }
        function renderTimerPanel() {
            const body = document.getElementById('wt-panel-body-timer');
            if (!body) return;
            if (customTimerTargetMs !== null && Date.now() < customTimerTargetMs) {
                const remainingSecs = Math.ceil((customTimerTargetMs - Date.now()) / 1000);
                body.innerHTML = `<div style="text-align:center; padding:10px 0;">
                    ${customTimerLabel ? `<div style="color:#ccc; font-size:0.9em; margin-bottom:6px;">${customTimerLabel}</div>` : ''}
                    <div style="font-size:1.8em; font-weight:bold; color:#00e5ff; font-variant-numeric:tabular-nums;">${formatHMS(remainingSecs)}</div>
                    <span id="wt-timer-cancel-btn" style="display:inline-block; margin-top:12px; background:#252525; border:1px solid #f44336; color:#f44336; padding:6px 14px; border-radius:4px; cursor:pointer; font-size:0.85em;">Cancel Timer</span>
                </div>`;
                const cancelBtn = document.getElementById('wt-timer-cancel-btn');
                if (cancelBtn) cancelBtn.addEventListener('click', cancelCustomTimer);
                return;
            }
            body.innerHTML = `<div style="display:flex; flex-direction:column; gap:8px;">
                <div style="color:#888; font-size:0.8em;">Set a timer - plays a sound (and shows a notice) when it goes off, even if this panel isn't open.</div>
                <input id="wt-timer-label-input" type="text" placeholder="Label (optional)" style="background:#0b0c10; border:1px solid #444; color:#fff; padding:6px 8px; border-radius:4px; font-size:0.85em;">
                <div style="display:flex; gap:4px; align-items:center; justify-content:center;">
                    <input id="wt-timer-hours" type="number" min="0" max="23" value="0" style="width:44px; background:#0b0c10; border:1px solid #444; color:#fff; padding:6px 4px; border-radius:4px; text-align:center;">
                    <span style="color:#888;">h</span>
                    <input id="wt-timer-mins" type="number" min="0" max="59" value="5" style="width:44px; background:#0b0c10; border:1px solid #444; color:#fff; padding:6px 4px; border-radius:4px; text-align:center;">
                    <span style="color:#888;">m</span>
                    <input id="wt-timer-secs" type="number" min="0" max="59" value="0" style="width:44px; background:#0b0c10; border:1px solid #444; color:#fff; padding:6px 4px; border-radius:4px; text-align:center;">
                    <span style="color:#888;">s</span>
                </div>
                <span id="wt-timer-start-btn" style="background:#4CAF50; color:#fff; text-align:center; padding:8px; border-radius:4px; cursor:pointer; font-weight:bold; font-size:0.9em;">Start Timer</span>
            </div>`;
            const startBtn = document.getElementById('wt-timer-start-btn');
            if (startBtn) startBtn.addEventListener('click', () => {
                const h = parseInt(document.getElementById('wt-timer-hours').value, 10) || 0;
                const m = parseInt(document.getElementById('wt-timer-mins').value, 10) || 0;
                const s = parseInt(document.getElementById('wt-timer-secs').value, 10) || 0;
                const totalMs = ((h * 3600) + (m * 60) + s) * 1000;
                if (totalMs <= 0) return;
                const label = (document.getElementById('wt-timer-label-input').value || '').trim();
                startCustomTimer(totalMs, label);
            });
        }

        // --- MODULE: FACTION CHAT (companion panel) ---
        // Polls rather than pushing live (the dashboard's own SSE stream
        // isn't an option here - plain EventSource can't attach the
        // x-wartorn-key header the way GM_xmlhttpRequest does for every
        // other request in this file, and it's a genuine cross-origin
        // request from torn.com besides). A ~20s poll is fine for a
        // casual faction chat; it just isn't real-time the way the
        // dashboard's own chat bubble is.
        const CHAT_POLL_MS = 5000;
        // Informational, not a conversation - a lighter cadence than chat's.
        const VENDETTA_STAKEOUT_ALERT_POLL_MS = 60000;
        // Tracked by ts (a real millisecond timestamp), NOT id - chat moved
        // onto MySQL with id now a server-generated UUID (so two
        // independently-writable databases can never collide one - see
        // routes/chat.js), which has no meaningful > ordering. Comparing
        // UUID strings with > here used to silently drop "new" messages
        // (and any image sent as one) within the first poll or two after
        // they arrived - confirmed live via screenshot, the companion
        // panel was missing images and recent messages the dashboard's own
        // chat bubble showed fine (it never did this id-based comparison
        // in the first place, only the companion's poll-based unread/
        // incremental-append logic did).
        // Each Wartorn channel is now its OWN docked tab next to Torn's
        // native chat row (see "Chat button: docked next to Torn's own
        // chat tabs" below), not one tab with an inner switcher - so
        // every bit of per-channel state that used to be a singleton is
        // now keyed by channelKey (null = this faction's own default
        // channel, same meaning the old singleton null already had).
        // chatPanelKeyOf/chatChannelKeyOf convert between that and the
        // PANEL_DEFS/openWindows key a channel's button+window live
        // under ('chat' for the default, 'chat:<channelKey>' for any
        // other channel) - isChatKey is true for either.
        function chatPanelKeyOf(channelKey) { return channelKey ? 'chat:' + channelKey : 'chat'; }
        function chatChannelKeyOf(panelKey) { return panelKey === 'chat' ? null : panelKey.slice(5); }
        function isChatKey(key) { return key === 'chat' || key.startsWith('chat:'); }
        function wtChatSafeId(channelKey) { return (channelKey || 'default').replace(/[^a-zA-Z0-9]/g, '_'); }
        // Seeded with just the default channel so the common case (no
        // extra channels) never depends on a fetch resolving - extended
        // in place once /api/companion/chat-channels comes back (see the
        // "Chat button" section below), read live by pollChat and the
        // docking position loop.
        let wtChatChannels = [{ channelKey: null, name: 'Faction Chat', icon: '💬' }];
        // TornPDA + more than one channel: no per-extra-channel docked
        // button (too cramped on a phone screen) - the single 'chat'
        // window instead gets an in-window tab strip (see
        // wtRenderPdaChatTabs/wtSwitchPdaChatChannel) and this tracks
        // which channel it's currently showing. Stays null forever on
        // desktop/single-channel accounts, since nothing there ever calls
        // wtSwitchPdaChatChannel.
        let wtPdaChatActiveChannel = null;
        const wtChatUnreadByChannel = new Map(); // channelKey -> last known unread count, for the aggregate badge + tab dots
        // The single 'chat' window's displayed channel can change at
        // runtime now (TornPDA only) - every spot that used to assume
        // chatChannelKeyOf(key) (always null for key 'chat') goes through
        // this instead, so closing/rebuilding/polling the window matches
        // what's actually on screen rather than silently falling back to
        // the default channel underneath an unrelated one. A no-op
        // everywhere wtPdaChatActiveChannel never leaves null.
        function wtChatKeyChannel(key) { return key === 'chat' ? wtPdaChatActiveChannel : chatChannelKeyOf(key); }
        const wtChatState = new Map(); // channelKey -> { renderedMaxTs, myPlayerId, typingPollTimer, lastTypingPingAt, lastSeenTs }
        function wtChatStateFor(channelKey) {
            if (!wtChatState.has(channelKey)) {
                wtChatState.set(channelKey, {
                    renderedMaxTs: 0, // resets to 0 each time that channel's panel is freshly (re)opened
                    myPlayerId: null,
                    typingPollTimer: null,
                    lastTypingPingAt: 0,
                    lastSeenTs: safeGmGet('wt_chat_last_seen_ts_' + (channelKey || 'default'), 0)
                });
            }
            return wtChatState.get(channelKey);
        }
        // Typing status has no SSE here (see the file comment above
        // CHAT_POLL_MS) - a much faster poll than the general 20s one,
        // but only ever running while that channel's panel is actually
        // open (started/stopped alongside it, see renderChatPanel/
        // closePanelWindow) so it costs nothing while the panel's closed.
        const CHAT_TYPING_POLL_MS = 2500;
        function wtChatEscapeHtml(s) {
            return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        }
        // Same approach as the dashboard's window.wfLinkifyChat - escape
        // first, then wrap URL substrings in an anchor, so escaped text is
        // never re-parsed as HTML. Trailing sentence punctuation is peeled
        // off the link; a closing )/] is only peeled when unbalanced within
        // the URL itself.
        function wtChatLinkify(s) {
            const text = s == null ? '' : String(s);
            const urlRe = /https?:\/\/[^\s<>"']+/g;
            let out = '', last = 0, m;
            while ((m = urlRe.exec(text)) !== null) {
                out += wtChatEscapeHtml(text.slice(last, m.index));
                let url = m[0], trail = '';
                while (url.length) {
                    const c = url[url.length - 1];
                    if ('.,!?\'":;'.includes(c)) { trail = c + trail; url = url.slice(0, -1); continue; }
                    if (c === ')' && (url.split('(').length - 1) < (url.split(')').length - 1)) { trail = c + trail; url = url.slice(0, -1); continue; }
                    if (c === ']' && (url.split('[').length - 1) < (url.split(']').length - 1)) { trail = c + trail; url = url.slice(0, -1); continue; }
                    break;
                }
                if (url) {
                    const safe = wtChatEscapeHtml(url);
                    out += `<a href="${safe}" target="_blank" rel="noopener noreferrer" style="color:#4FC3F7 !important; text-decoration:underline;">${safe}</a>`;
                }
                out += wtChatEscapeHtml(trail);
                last = m.index + m[0].length;
            }
            out += wtChatEscapeHtml(text.slice(last));
            return out;
        }
        // Both avatarUrl and a /chat-uploads/... imageUrl come back from
        // the server as ORIGIN-RELATIVE paths (e.g. /api/avatar/123) -
        // correct as-is on the dashboard, which IS wartorn.spiffer10.com,
        // but this panel renders on torn.com, where a relative path
        // resolves against the wrong origin entirely (silently 404s,
        // which is exactly why avatars weren't showing). A Giphy URL is
        // already absolute (https://...giphy.com/...) and must NOT get
        // WARTORN_HOST prepended too, or it'd be mangled into nonsense.
        function wtChatAbsUrl(u) {
            if (!u) return u;
            return u.startsWith('/') ? (WARTORN_HOST + u) : u;
        }
        // A channel/default-chat icon can now be a server-generated
        // /chat-uploads/icons/... upload (see /api/staff/chat-icon-upload,
        // routes/chat.js) instead of one of the fixed preset emoji -
        // distinguished the same way the dashboard does, by this prefix.
        function wtChatIsCustomIcon(icon) { return typeof icon === 'string' && icon.startsWith('/chat-uploads/icons/'); }
        // Clears `el` and fills it with either an <img> (custom upload,
        // resolved via wtChatAbsUrl since this script runs on torn.com,
        // not WARTORN_HOST) or the plain emoji glyph as text - shared by
        // every chat tab button so a custom icon renders consistently
        // wherever a button's icon gets (re)built.
        // Same thing as wtChatSetIconContent, but returning an HTML string
        // instead of mutating a live element - for the one spot (the
        // window titlebar) that builds its markup as a win.innerHTML
        // template string rather than assembling DOM nodes.
        function wtChatIconHtml(icon) {
            return wtChatIsCustomIcon(icon)
                ? `<img src="${wtChatAbsUrl(icon)}" style="width:18px; height:18px; object-fit:contain; vertical-align:middle; border-radius:3px;">`
                : wtChatEscapeHtml(icon || '💬');
        }
        function wtChatSetIconContent(el, icon) {
            // The unread-count badge (see buildSideButton) is a sibling
            // inside this same button - saved and re-appended rather than
            // lost when this runs after the button already has one
            // (the default channel's icon getting patched in once its
            // real value is fetched, or the favicon <img>'s own onerror).
            const badge = el.querySelector('span[id^="wt-chat-unread-badge-"]');
            el.innerHTML = '';
            if (wtChatIsCustomIcon(icon)) {
                const img = document.createElement('img');
                img.src = wtChatAbsUrl(icon);
                img.style.cssText = 'width:22px; height:22px; object-fit:contain; border-radius:3px;';
                img.onerror = () => { el.innerText = '💬'; if (badge) el.appendChild(badge); };
                el.appendChild(img);
            } else {
                el.innerText = icon || '💬';
            }
            if (badge) el.appendChild(badge);
        }
        // Re-validated here (not just trusted from the server) since it
        // lands straight in a CSS color: value - see
        // resolveDiscordIdentityForPlayer/ingestExternalMessage (routes/chat.js).
        const WT_CHAT_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
        const WT_CHAT_QUICK_EMOJI = ['❤️', '👍', '👎', '😂', '😮', '😢'];
        // Shared by every rendered reaction strip AND the poll-driven patch
        // of already-displayed rows (see renderChatPanel's "else" branch) -
        // takes the raw per-message reactions array straight off whatever
        // chat-history just returned, no persistent client-side state to
        // keep in sync (unlike the dashboard's SSE-driven
        // wfChatReactionsByNonce - the companion has no live push to patch
        // incrementally against, it just re-derives this fresh every poll).
        function wtChatReactionPillsHtml(reactions, myPlayerId) {
            if (!reactions || !reactions.length) return '';
            const byEmoji = new Map();
            for (const r of reactions) {
                if (!byEmoji.has(r.emoji)) byEmoji.set(r.emoji, []);
                byEmoji.get(r.emoji).push(r);
            }
            const myActorKey = 'p:' + myPlayerId;
            return [...byEmoji.entries()].map(([emoji, list]) => {
                const mine = list.some(r => r.actorKey === myActorKey);
                const names = list.map(r => r.displayName).join(', ');
                const safeEmoji = wtChatEscapeHtml(emoji);
                return `<span class="wt-chat-reaction-pill" data-emoji="${safeEmoji}" title="${wtChatEscapeHtml(names)}" style="cursor:pointer; font-size:0.72em; background:${mine ? '#1b3a2e' : '#1a1d24'}; border:1px solid ${mine ? '#4CAF50' : '#333'}; border-radius:9px; padding:0 5px; color:#ccc;">${safeEmoji} ${list.length}</span>`;
            }).join('');
        }
        function wtChatMsgRowHtml(m, myPlayerId, isOlder) {
            const editedHtml = m.editedAt ? `<span class="wt-chat-edited-marker" style="color:#666; font-size:0.68em; margin-left:3px;">(edited)</span>` : '';
            const textHtml = m.message ? `<div class="wt-chat-msg-text" style="color:#ddd; font-size:0.85em; white-space:pre-wrap; word-break:break-word;">${wtChatLinkify(m.message)}${editedHtml}</div>` : '';
            // imageUrl only ever comes from the server's own history
            // (already validated server-side when it was posted - see
            // isAllowedChatImageUrl in server.js), not something this
            // side has to re-validate, just escape for safe attribute use.
            const imgUrl = wtChatAbsUrl(m.imageUrl);
            // The only way this is ever a video is a rehosted Discord
            // video attachment (see rehostFirstImageAttachment,
            // discordBridge.js) - Wartorn's own picture picker only ever
            // accepts image mime types.
            const imgHtml = !imgUrl ? '' : (/\.(mp4|webm|mov)$/i.test(imgUrl)
                ? `<video controls preload="metadata" style="max-width:160px; max-height:160px; border-radius:6px; margin-top:4px; display:block;" src="${wtChatEscapeHtml(imgUrl)}"></video>`
                : `<a href="${wtChatEscapeHtml(imgUrl)}" target="_blank" rel="noopener"><img src="${wtChatEscapeHtml(imgUrl)}" loading="lazy" style="max-width:160px; max-height:160px; border-radius:6px; margin-top:4px; display:block;"></a>`);
            // A Discord-linked sender's own role color wins over the plain
            // default cyan - same "whatever Discord calls a user is how it
            // should show" request this chat already follows for name/avatar.
            const nameColor = WT_CHAT_HEX_COLOR_RE.test(m.nameColor) ? m.nameColor : '#00e5ff';
            // name/message stashed as data- attributes (the browser
            // HTML-decodes them back on read via .dataset) rather than a
            // separate nonce->preview Map, so wtChatStartReply (bound once,
            // delegated - see wtChatBindMsgActions) can read "what am I
            // replying to" straight off the clicked row without needing
            // any extra state of its own.
            const replyHtml = m.replyTo
                ? `<div class="wt-chat-reply-ref" data-jump-nonce="${wtChatEscapeHtml(m.replyTo.nonce)}" style="color:#888; font-size:0.72em; margin-bottom:2px; cursor:pointer; border-left:2px solid #3a3f4b; padding-left:5px;">↪ <b>${wtChatEscapeHtml(m.replyTo.name)}:</b> ${wtChatEscapeHtml(m.replyTo.snippet)}</div>`
                : (m.replyToNonce ? `<div style="color:#666; font-size:0.68em; font-style:italic; margin-bottom:2px;">↪ original message deleted</div>` : '');
            // Hidden by default (user call: always-visible was too
            // cluttered), shown only on tapping the message itself - see
            // the delegated click handler in wtChatBindMsgActions, which
            // toggles this same class. A message's existing reactions
            // still show as pills below regardless - that's the "someone
            // reacted to this" signal, no separate icon needed on top.
            const actionsHtml = `<div class="wt-chat-msg-actions" style="display:none; position:absolute; top:-3px; right:0; gap:1px; background:#1a1d24; border:1px solid #3a3f4b; border-radius:5px; padding:1px 3px;">
                ${WT_CHAT_QUICK_EMOJI.map(e => `<span class="wt-chat-react-btn" data-emoji="${wtChatEscapeHtml(e)}" style="cursor:pointer; font-size:0.8em; padding:0 1px;">${e}</span>`).join('')}
                <span class="wt-chat-reply-btn" title="Reply" style="cursor:pointer; font-size:0.8em; padding:0 2px; color:#888;">↩</span>
                ${m.playerId && m.playerId === myPlayerId ? `<span class="wt-chat-edit-btn" title="Edit" style="cursor:pointer; font-size:0.8em; padding:0 2px; color:#888;">✎</span>` : ''}
            </div>`;
            // data-older marks a row pulled in by wtChatLoadOlder - excluded
            // from renderChatPanel's poll-driven delete-sync sweep below,
            // which only ever sees the server's most-recent-page fetch and
            // would otherwise mistake every older row for one deleted on
            // Discord's side.
            return `<div class="wt-chat-msg-row"${isOlder ? ' data-older="1"' : ''} data-nonce="${wtChatEscapeHtml(m.id)}" data-name="${wtChatEscapeHtml(m.name)}" data-text="${wtChatEscapeHtml(m.message || '')}" style="display:flex; gap:6px; position:relative;">
                ${actionsHtml}
                <img class="wt-chat-avatar" src="${wtChatAbsUrl(m.avatarUrl)}" style="width:22px; height:22px; border-radius:50%; object-fit:cover; flex-shrink:0;">
                <div style="min-width:0; flex:1;">
                    ${replyHtml}
                    <span style="color:${nameColor}; font-weight:bold; font-size:0.8em;">${wtChatEscapeHtml(m.name)}</span>
                    ${textHtml}${imgHtml}
                    <div class="wt-chat-reactions" data-nonce="${wtChatEscapeHtml(m.id)}" data-cache="${wtChatEscapeHtml(JSON.stringify(m.reactions || []))}" style="display:flex; gap:3px; flex-wrap:wrap; margin-top:3px;">${wtChatReactionPillsHtml(m.reactions, myPlayerId)}</div>
                </div>
            </div>`;
        }
        // One delegated listener per scroll body (bound once, same
        // _wtStickBound-style guard as wtChatScrollToBottom) rather than
        // per-row - row HTML gets replaced wholesale often enough (every
        // freshOpen) that per-row listeners would mean constant
        // rebinding. panelKey is fixed for a given body for its whole
        // lifetime; the CHANNEL it's currently showing is re-resolved via
        // wtChatKeyChannel on every click rather than captured once, since
        // on TornPDA this exact body can get reused across different
        // channels as the tab strip switches (see wtSwitchPdaChatChannel) -
        // a captured-at-bind-time channelKey would go stale the moment
        // that happens.
        function wtChatBindMsgActions(body, panelKey) {
            if (body._wtActionsBound) return;
            body._wtActionsBound = true;
            body.addEventListener('click', (e) => {
                const channelKey = wtChatKeyChannel(panelKey);
                const loadOlderBtn = e.target.closest('.wt-chat-load-older-btn');
                if (loadOlderBtn) { wtChatLoadOlder(channelKey, loadOlderBtn, body); return; }
                const reactBtn = e.target.closest('.wt-chat-react-btn');
                if (reactBtn) {
                    const row = reactBtn.closest('.wt-chat-msg-row');
                    if (row) wtChatToggleReaction(channelKey, row.dataset.nonce, reactBtn.dataset.emoji);
                    return;
                }
                const pill = e.target.closest('.wt-chat-reaction-pill');
                if (pill) {
                    const row = pill.closest('.wt-chat-msg-row');
                    if (row) wtChatToggleReaction(channelKey, row.dataset.nonce, pill.dataset.emoji);
                    return;
                }
                const replyBtn = e.target.closest('.wt-chat-reply-btn');
                if (replyBtn) {
                    const row = replyBtn.closest('.wt-chat-msg-row');
                    if (row) wtChatStartReply(channelKey, row.dataset.nonce, row.dataset.name, row.dataset.text);
                    return;
                }
                const editBtn = e.target.closest('.wt-chat-edit-btn');
                if (editBtn) {
                    const row = editBtn.closest('.wt-chat-msg-row');
                    if (row) wtChatStartEdit(channelKey, row.dataset.nonce, row.dataset.text);
                    return;
                }
                const jumpEl = e.target.closest('[data-jump-nonce]');
                if (jumpEl) { wtChatJumpToMessage(body, jumpEl.dataset.jumpNonce); return; }
                // A tap anywhere else on the row (not a link/image, which
                // should open/navigate instead) toggles its action row.
                if (e.target.closest('a, img')) return;
                const row = e.target.closest('.wt-chat-msg-row');
                if (!row) return;
                const actions = row.querySelector('.wt-chat-msg-actions');
                if (actions) actions.style.display = actions.style.display === 'flex' ? 'none' : 'flex';
            });
        }
        // Pulls another page before st.oldestTs and prepends it, right
        // after the button itself so the button stays pinned at the top
        // for the next click - same "load older" design as the dashboard's
        // (index.html's renderMsg/connectFactionChat), adapted to this
        // file's delegated-click/row-tagging pattern (see wtChatMsgRowHtml's
        // isOlder param) instead of inline onclick handlers.
        async function wtChatLoadOlder(channelKey, btn, body) {
            const st = wtChatStateFor(channelKey);
            if (!btn || st.oldestTs == null) return;
            btn.innerText = 'Loading...';
            try {
                const data = await fetchFromWartorn('chat-history' + wtChatChannelParam(channelKey) + (channelKey ? '&' : '?') + 'before=' + st.oldestTs);
                const older = (data && Array.isArray(data.messages)) ? data.messages : [];
                st.hasMore = !!(data && data.hasMore);
                if (older.length) {
                    st.oldestTs = older[0].ts;
                    const scrollHeightBefore = body.scrollHeight;
                    const scrollTopBefore = body.scrollTop;
                    btn.insertAdjacentHTML('afterend', older.map(m => wtChatMsgRowHtml(m, st.myPlayerId, true)).join(''));
                    body.scrollTop = scrollTopBefore + (body.scrollHeight - scrollHeightBefore);
                }
                if (!st.hasMore) btn.remove();
                else btn.innerText = '↑ Load older messages';
            } catch (e) {
                btn.innerText = '↑ Load older messages (failed - tap to retry)';
            }
        }
        function wtChatToggleReaction(channelKey, messageNonce, emoji) {
            postToWartorn('chat-react', { messageNonce, emoji }).then(({ data }) => {
                if (!data || typeof data.added !== 'boolean') return;
                // Optimistic, immediate patch rather than waiting out
                // CHAT_POLL_MS (5s) - the next poll tick re-derives the
                // same thing from the server anyway, this just avoids a
                // click feeling laggy in the meantime.
                const safeId = wtChatSafeId(channelKey);
                const el = document.querySelector('#wt-chat-list-' + safeId + ' .wt-chat-reactions[data-nonce="' + messageNonce + '"]');
                if (!el) return;
                const st = wtChatStateFor(channelKey);
                const current = el.dataset.cache ? JSON.parse(el.dataset.cache) : [];
                const myActorKey = 'p:' + st.myPlayerId;
                const idx = current.findIndex(r => r.actorKey === myActorKey && r.emoji === emoji);
                if (data.added && idx === -1) current.push({ emoji, actorKey: myActorKey, displayName: 'You' });
                else if (!data.added && idx !== -1) current.splice(idx, 1);
                el.dataset.cache = JSON.stringify(current);
                el.innerHTML = wtChatReactionPillsHtml(current, st.myPlayerId);
            }).catch(() => {});
        }
        function wtChatStartReply(channelKey, nonce, name, text) {
            const safeId = wtChatSafeId(channelKey);
            wtChatCancelEdit(channelKey); // mutually exclusive input modes
            wtChatStateFor(channelKey).replyingTo = { nonce, name, snippet: (text || '').slice(0, 140) };
            const bar = document.getElementById('wt-chat-reply-preview-' + safeId);
            const nameEl = document.getElementById('wt-chat-reply-name-' + safeId);
            const snippetEl = document.getElementById('wt-chat-reply-snippet-' + safeId);
            if (nameEl) nameEl.innerText = name;
            if (snippetEl) snippetEl.innerText = text || '';
            if (bar) bar.style.display = 'flex';
            const input = document.getElementById('wt-chat-input-' + safeId);
            if (input) input.focus();
        }
        function wtChatCancelReply(channelKey) {
            wtChatStateFor(channelKey).replyingTo = null;
            const bar = document.getElementById('wt-chat-reply-preview-' + wtChatSafeId(channelKey));
            if (bar) bar.style.display = 'none';
        }
        // Own messages only - the ✎ button itself is only ever rendered
        // for m.playerId === myPlayerId (see wtChatMsgRowHtml), and
        // makeChatEditHandler re-checks ownership server-side regardless.
        // Reuses the input bar Send already posts from (becomes a Save,
        // see wtChatSend) rather than an inline-edit box, same "reuse the
        // reply plumbing" call the dashboard's equivalent makes.
        function wtChatStartEdit(channelKey, nonce, text) {
            const safeId = wtChatSafeId(channelKey);
            wtChatCancelReply(channelKey);
            wtChatStateFor(channelKey).editingNonce = nonce;
            const bar = document.getElementById('wt-chat-edit-preview-' + safeId);
            if (bar) bar.style.display = 'flex';
            const input = document.getElementById('wt-chat-input-' + safeId);
            if (input) { input.value = text || ''; input.focus(); }
        }
        function wtChatCancelEdit(channelKey) {
            const safeId = wtChatSafeId(channelKey);
            if (wtChatStateFor(channelKey).editingNonce) {
                const input = document.getElementById('wt-chat-input-' + safeId);
                if (input) input.value = '';
            }
            wtChatStateFor(channelKey).editingNonce = null;
            const bar = document.getElementById('wt-chat-edit-preview-' + safeId);
            if (bar) bar.style.display = 'none';
        }
        function wtChatJumpToMessage(body, nonce) {
            const row = body.querySelector('[data-nonce="' + nonce + '"]');
            if (!row) return;
            row.scrollIntoView({ behavior: 'smooth', block: 'center' });
            const prevBg = row.style.background;
            row.style.transition = 'background 0.3s';
            row.style.background = 'rgba(76,175,80,0.2)';
            setTimeout(() => { row.style.background = prevBg; }, 1200);
        }
        // Takes an unread MESSAGE COUNT (not just a boolean) - drives the
        // small corner badge (see buildSideButton) the same way Torn's own
        // tabs show a count rather than just recoloring. dataset.unread
        // stays a plain '0'/'1' for refreshButtonHighlights/wtUnreadColor,
        // which only care whether there's anything unread at all.
        function wtChatSetButtonUnread(channelKey, count) {
            wtChatUnreadByChannel.set(channelKey, count);
            const btn = document.querySelector('.wt-side-btn[data-key="' + chatPanelKeyOf(channelKey) + '"]');
            if (btn) {
                btn.dataset.unread = count > 0 ? '1' : '0';
                const badge = document.getElementById('wt-chat-unread-badge-' + wtChatSafeId(channelKey));
                if (badge) {
                    badge.style.display = count > 0 ? 'block' : 'none';
                    badge.textContent = count > 99 ? '99+' : String(count);
                }
            }
            wtRefreshPdaChatAggregateBadge();
            refreshButtonHighlights();
        }
        // TornPDA + more than one channel only - there's no per-extra-
        // channel button there (see wtRenderPdaChatTabs), so the single
        // 'chat' button instead shows the TOTAL unread across every
        // channel. Guard is load-bearing: on desktop each channel already
        // has its own correct per-channel badge (set just above) - running
        // this there too would stomp the default channel's real count with
        // an all-channels total.
        function wtRefreshPdaChatAggregateBadge() {
            if (!isTornPDA() || wtChatChannels.length <= 1) return;
            const total = [...wtChatUnreadByChannel.values()].reduce((a, b) => a + (b || 0), 0);
            const btn = document.querySelector('.wt-side-btn[data-key="chat"]');
            if (btn) {
                btn.dataset.unread = total > 0 ? '1' : '0';
                const badge = document.getElementById('wt-chat-unread-badge-' + wtChatSafeId(null));
                if (badge) {
                    badge.style.display = total > 0 ? 'block' : 'none';
                    badge.textContent = total > 99 ? '99+' : String(total);
                }
            }
            wtRenderPdaChatTabs();
        }
        // Vendettas' side-button (🔪) covers both Targets and the Stakeouts
        // list, not chat - a pending alert gets the same dataset.unread
        // boolean-only treatment as OC Issues (wtUpdateOcIssuesBadge), not
        // chat's numeric badge, since there's no single "message count"
        // concept here, just "something's pending."
        function wtVendettaSetButtonUnread(hasUnread) {
            const btn = document.querySelector('.wt-side-btn[data-key="vendetta"]');
            if (!btn) return;
            btn.dataset.unread = hasUnread ? '1' : '0';
            refreshButtonHighlights();
        }
        async function pollStakeoutAlerts() {
            try {
                const data = await fetchFromWartorn('vendettas/stakeout-alerts/unread-count');
                wtVendettaSetButtonUnread((data && data.unread) > 0);
            } catch (e) {}
        }
        // Handles both the panel's first render (full list + input,
        // fetched fresh) and every later poll while it stays open
        // (appends only genuinely new messages, never touching the
        // input - so a draft in progress survives a background refresh).
        // The server hands back its whole rolling buffer (up to 200
        // messages) on every call, same as the dashboard's chat does -
        // fine there (one render, then incremental SSE pushes from then
        // on), but rebuilding up to 200 rows' worth of HTML and images
        // into innerHTML in one shot every time this panel is freshly
        // (re)opened was heavy enough to show up as a genuine Chrome
        // "Violation" warning on the triggering click, and felt sluggish/
        // "not live" rather than snappy. Only the most recent
        // CHAT_PANEL_INITIAL_LIMIT are actually drawn on open - a casual
        // side-panel chat has no real use for scrolling back through a
        // 200-message backlog anyway. Each channel's own renderedMaxTs
        // (wtChatStateFor) still tracks the TRUE latest ts off the full
        // (unsliced) list, so later polls correctly append only what's
        // genuinely new from there.
        const CHAT_PANEL_INITIAL_LIMIT = 40;
        function wtChatChannelParam(channelKey) {
            return channelKey ? '?channel=' + encodeURIComponent(channelKey) : '';
        }
        function wtChatStopTypingPoll(channelKey) {
            const st = wtChatStateFor(channelKey);
            if (st.typingPollTimer) { clearInterval(st.typingPollTimer); st.typingPollTimer = null; }
        }
        function wtChatRenderTyping(channelKey, typers) {
            const el = document.getElementById('wt-chat-typing-' + wtChatSafeId(channelKey));
            if (!el) return;
            const names = (typers || []).map(t => t.name);
            if (!names.length) { el.style.display = 'none'; return; }
            el.style.display = 'block';
            el.innerText = names.length === 1 ? `${names[0]} is typing...` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} are typing...`;
        }
        function wtChatStartTypingPoll(channelKey) {
            wtChatStopTypingPoll(channelKey);
            const tick = () => {
                // wtChatOpenWindowKeyFor, not a raw openWindows.has(panelKey) -
                // on TornPDA a non-default channel's "window" is the shared
                // 'chat' one, never its own 'chat:<key>', which a plain
                // panelKey check would never find (self-stopping the poll
                // on its very first tick).
                if (!wtChatOpenWindowKeyFor(channelKey)) { wtChatStopTypingPoll(channelKey); return; }
                fetchFromWartorn('chat-typing' + wtChatChannelParam(channelKey)).then(data => {
                    wtChatRenderTyping(channelKey, data && Array.isArray(data.typing) ? data.typing : []);
                }).catch(() => {});
            };
            tick();
            wtChatStateFor(channelKey).typingPollTimer = setInterval(tick, CHAT_TYPING_POLL_MS);
        }
        // Throttled to once per ~2.5s while actively typing, not every keystroke.
        function wtChatPingTyping(channelKey) {
            const st = wtChatStateFor(channelKey);
            const now = Date.now();
            if (now - st.lastTypingPingAt < 2500) return;
            st.lastTypingPingAt = now;
            postToWartorn('chat-typing', { channel: channelKey || undefined }).catch(() => {});
        }
        // --- @mention autocomplete (mirrors the dashboard's same feature
        // on #home-chat-input) - suggests who's actually in this channel
        // as you type "@", Discord-style. Mention UI state lives on this
        // channel's own wtChatStateFor() bucket (st.mention), not a
        // separate map, since only one channel's input can be focused at
        // a time anyway and this piggybacks that existing per-channel
        // lifecycle (cleared for free whenever that bucket resets).
        const wtChatMentionableCache = new Map(); // channelKey -> string[] of usernames
        const wtChatMentionableLoading = new Map(); // channelKey -> in-flight Promise, de-dupes rapid keystrokes
        function wtChatLoadMentionable(channelKey) {
            if (wtChatMentionableCache.has(channelKey)) return Promise.resolve(wtChatMentionableCache.get(channelKey));
            if (wtChatMentionableLoading.has(channelKey)) return wtChatMentionableLoading.get(channelKey);
            const p = fetchFromWartorn('mentionable' + wtChatChannelParam(channelKey)).then(data => {
                const users = (data && data.users) || [];
                wtChatMentionableCache.set(channelKey, users);
                wtChatMentionableLoading.delete(channelKey);
                return users;
            }).catch(() => { wtChatMentionableLoading.delete(channelKey); return []; });
            wtChatMentionableLoading.set(channelKey, p);
            return p;
        }
        function wtChatCloseMentionDropdown(channelKey) {
            wtChatStateFor(channelKey).mention = null;
            const dd = document.getElementById('wt-chat-mention-dropdown-' + wtChatSafeId(channelKey));
            if (dd) dd.style.display = 'none';
        }
        function wtChatRenderMentionDropdown(channelKey) {
            const m = wtChatStateFor(channelKey).mention;
            const dd = document.getElementById('wt-chat-mention-dropdown-' + wtChatSafeId(channelKey));
            if (!dd || !m) return;
            dd.innerHTML = m.matches.map((name, i) =>
                `<div data-i="${i}" style="padding:5px 8px; cursor:pointer; font-size:0.82em; color:#eee; border-radius:4px; ${i === m.selected ? 'background:#2d3a2d;' : ''}">@${wtChatEscapeHtml(name)}</div>`
            ).join('');
            dd.querySelectorAll('div[data-i]').forEach(el => {
                el.addEventListener('mousedown', (e) => { e.preventDefault(); wtChatAcceptMention(channelKey, parseInt(el.dataset.i, 10)); });
            });
        }
        function wtChatAcceptMention(channelKey, i) {
            const m = wtChatStateFor(channelKey).mention;
            if (!m || !m.matches[i]) return;
            const inputEl = document.getElementById('wt-chat-input-' + wtChatSafeId(channelKey));
            if (!inputEl) return;
            const name = m.matches[i];
            const val = inputEl.value;
            inputEl.value = val.slice(0, m.start) + '@' + name + ' ' + val.slice(m.pos);
            const newPos = m.start + 1 + name.length + 1;
            inputEl.focus();
            inputEl.setSelectionRange(newPos, newPos);
            wtChatCloseMentionDropdown(channelKey);
        }
        // Same "walk back from the cursor to an unfinished @token" shape as
        // the dashboard's wfHandleChatInput - an '@' not preceded by
        // whitespace/start-of-line is mid-word, not a mention being typed.
        function wtChatHandleMentionInput(channelKey) {
            const inputEl = document.getElementById('wt-chat-input-' + wtChatSafeId(channelKey));
            if (!inputEl) return;
            const val = inputEl.value;
            const pos = inputEl.selectionStart;
            let start = -1;
            for (let i = pos - 1; i >= 0; i--) {
                const c = val[i];
                if (c === '@') { start = i; break; }
                if (/\s/.test(c)) break;
            }
            if (start === -1 || (start > 0 && !/\s/.test(val[start - 1]))) { wtChatCloseMentionDropdown(channelKey); return; }
            const partial = val.slice(start + 1, pos);
            if (/\s/.test(partial)) { wtChatCloseMentionDropdown(channelKey); return; }
            wtChatLoadMentionable(channelKey).then(users => {
                // Bails if the input moved on while this (possibly
                // first-load, async) lookup was in flight.
                if (inputEl.selectionStart !== pos || inputEl.value !== val) return;
                const matches = users.filter(u => u.toLowerCase().startsWith(partial.toLowerCase())).slice(0, 8);
                const dd = document.getElementById('wt-chat-mention-dropdown-' + wtChatSafeId(channelKey));
                if (!matches.length || !dd) { wtChatCloseMentionDropdown(channelKey); return; }
                wtChatStateFor(channelKey).mention = { start, pos, selected: 0, matches };
                wtChatRenderMentionDropdown(channelKey);
                dd.style.display = 'flex';
            });
        }
        function wtChatInputKeydown(channelKey, e) {
            const m = wtChatStateFor(channelKey).mention;
            if (m) {
                if (e.key === 'ArrowDown') { e.preventDefault(); m.selected = (m.selected + 1) % m.matches.length; wtChatRenderMentionDropdown(channelKey); return; }
                if (e.key === 'ArrowUp') { e.preventDefault(); m.selected = (m.selected - 1 + m.matches.length) % m.matches.length; wtChatRenderMentionDropdown(channelKey); return; }
                if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); wtChatAcceptMention(channelKey, m.selected); return; }
                if (e.key === 'Escape') { e.preventDefault(); wtChatCloseMentionDropdown(channelKey); return; }
            }
            if (e.key === 'Enter') wtChatSend(channelKey);
            else if (e.key === 'Escape' && wtChatStateFor(channelKey).editingNonce) wtChatCancelEdit(channelKey);
        }
        // Built ONCE per window, by openPanelWindow right after the window
        // itself is created - NOT by renderChatPanel, and NOT inside the
        // scrollable message area (#wt-chat-scroll-${key}). This is static
        // chrome (buttons, input, pickers), not message data, and it needs
        // to be a true non-scrolling sibling of the scroll div so it never
        // rides away with the message history the way it did when it lived
        // inside the same scrollable element (position:sticky only holds
        // once the list is already taller than the box - exactly backwards
        // for a brand new channel, which starts with the least content of
        // all - and plain flex:0 0 auto inside the SAME scroll container
        // still scrolls with everything else once there's enough history
        // to overflow). Appended as the second child of
        // #wt-panel-body-${key}, after the scroll div.
        function buildChatInputBar(key, channelKey) {
            const safeId = wtChatSafeId(channelKey);
            const container = document.getElementById('wt-panel-body-' + key);
            if (!container) return;
            const bar = document.createElement('div');
            bar.id = 'wt-chat-inputbar-' + safeId;
            bar.style.cssText = 'flex:0 0 auto; position:relative; padding:8px 12px; background:#15171c; border-top:1px solid #333; display:flex; flex-direction:column; gap:6px;';
            bar.innerHTML = `
                <div id="wt-chat-reply-preview-${safeId}" style="display:none; align-items:center; gap:6px; background:#0b0c10; border:1px solid #444; border-left:2px solid #4CAF50; border-radius:4px; padding:4px 6px;">
                    <span style="color:#888; font-size:0.72em; flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">Replying to <b id="wt-chat-reply-name-${safeId}" style="color:#ccc;"></b>: <span id="wt-chat-reply-snippet-${safeId}"></span></span>
                    <span id="wt-chat-reply-cancel-${safeId}" style="color:#f44336; cursor:pointer; font-size:0.9em;">✕</span>
                </div>
                <div id="wt-chat-edit-preview-${safeId}" style="display:none; align-items:center; gap:6px; background:#0b0c10; border:1px solid #444; border-left:2px solid #ffa726; border-radius:4px; padding:4px 6px;">
                    <span style="color:#888; font-size:0.72em; flex:1;">Editing message...</span>
                    <span id="wt-chat-edit-cancel-${safeId}" style="color:#f44336; cursor:pointer; font-size:0.9em;">✕</span>
                </div>
                <div style="display:flex; gap:6px; align-items:center; position:relative;">
                    <span id="wt-chat-emoji-btn-${safeId}" title="Emoji" style="background:#252525; border:1px solid #444; color:#ccc; width:26px; height:26px; border-radius:4px; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; font-size:0.9em; flex-shrink:0;">😀</span>
                    <span id="wt-chat-img-btn-${safeId}" title="Send an image or video (or paste an image)" style="background:#252525; border:1px solid #444; color:#ccc; width:26px; height:26px; border-radius:4px; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; font-size:0.8em; flex-shrink:0;">🖼️</span>
                    <span id="wt-chat-gif-btn-${safeId}" title="GIF" style="background:#252525; border:1px solid #444; color:#ccc; width:26px; height:26px; border-radius:4px; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; font-size:0.6em; font-weight:bold; flex-shrink:0;">GIF</span>
                    <span id="wt-chat-discordlink-btn-${safeId}" title="Link your Discord account" style="background:#252525; border:1px solid #444; color:#ccc; width:26px; height:26px; border-radius:4px; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; font-size:0.85em; flex-shrink:0;">🔗</span>
                    <input id="wt-chat-input-${safeId}" type="text" placeholder="Message..." maxlength="1000" style="flex:1; min-width:0; background:#0b0c10; border:1px solid #444; color:#fff; padding:6px 8px; border-radius:4px; font-size:0.85em;">
                    <span id="wt-chat-send-btn-${safeId}" style="background:#4CAF50; color:#fff; padding:0 12px; height:26px; border-radius:4px; font-size:0.9em; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; flex-shrink:0;">Send</span>
                    <div id="wt-chat-mention-dropdown-${safeId}" style="display:none; flex-direction:column; position:absolute; bottom:calc(100% + 6px); left:8px; min-width:140px; max-height:160px; overflow-y:auto; background:#1a1d24; border:1px solid #444; border-radius:6px; padding:4px; box-shadow:0 6px 16px rgba(0,0,0,0.5); z-index:51;"></div>
                    <div id="wt-chat-emoji-picker-${safeId}" class="wt-chat-emoji-picker" style="display:none; flex-wrap:wrap; gap:2px; position:absolute; bottom:calc(100% + 6px); left:8px; width:220px; max-height:180px; overflow-y:auto; background:#1a1d24; border:1px solid #444; border-radius:6px; padding:8px; box-shadow:0 6px 16px rgba(0,0,0,0.5); z-index:50;"></div>
                    <input id="wt-chat-img-input-${safeId}" type="file" accept="image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm,video/quicktime" style="display:none;">
                    <div id="wt-chat-gif-picker-${safeId}" class="wt-chat-gif-picker" style="display:none; flex-direction:column; gap:6px; position:absolute; bottom:calc(100% + 6px); left:8px; width:220px; background:#1a1d24; border:1px solid #444; border-radius:6px; padding:8px; box-shadow:0 6px 16px rgba(0,0,0,0.5); z-index:50;"></div>
                    <div id="wt-chat-discordlink-popover-${safeId}" class="wt-chat-discordlink-popover" style="display:none; flex-direction:column; position:absolute; bottom:calc(100% + 6px); right:8px; width:220px; background:#1a1d24; border:1px solid #444; border-radius:6px; padding:10px; box-shadow:0 6px 16px rgba(0,0,0,0.5); z-index:50; color:#ccc; font-size:0.78em;">
                        <div style="font-weight:bold; color:#eee; margin-bottom:6px;">Link Discord Account</div>
                        <div id="wt-chat-discordlink-status-${safeId}" style="margin-bottom:8px; line-height:1.4;">Checking...</div>
                        <div id="wt-chat-discordlink-codebox-${safeId}" style="display:none; margin-bottom:8px;">
                            <div style="color:#888; margin-bottom:4px;">In any Discord channel the bot can see, type (click to copy):</div>
                            <div id="wt-chat-discordlink-code-${safeId}" title="Click to copy" style="background:#0b0c10; border:1px solid #444; border-radius:4px; padding:6px; font-family:monospace; font-size:1em; text-align:center; color:#5865F2; letter-spacing:1px; cursor:pointer;"></div>
                            <div style="color:#666; margin-top:4px;">Expires in 10 minutes.</div>
                        </div>
                        <div style="display:flex; gap:6px;">
                            <span id="wt-chat-discordlink-gen-${safeId}" style="flex:1; text-align:center; background:#5865F2; color:#fff; padding:6px; border-radius:4px; cursor:pointer; font-weight:bold;">Generate Code</span>
                            <span id="wt-chat-discordlink-unlink-${safeId}" style="display:none; flex:1; text-align:center; background:#252525; border:1px solid #dc3545; color:#dc3545; padding:6px; border-radius:4px; cursor:pointer; font-weight:bold;">Unlink</span>
                        </div>
                    </div>
                </div>
            `;
            container.appendChild(bar);
            document.getElementById('wt-chat-reply-cancel-' + safeId).addEventListener('click', () => wtChatCancelReply(channelKey));
            document.getElementById('wt-chat-edit-cancel-' + safeId).addEventListener('click', () => wtChatCancelEdit(channelKey));
            document.getElementById('wt-chat-send-btn-' + safeId).addEventListener('click', () => wtChatSend(channelKey));
            document.getElementById('wt-chat-input-' + safeId).addEventListener('keydown', (e) => wtChatInputKeydown(channelKey, e));
            document.getElementById('wt-chat-input-' + safeId).addEventListener('input', () => { wtChatPingTyping(channelKey); wtChatHandleMentionInput(channelKey); });
            document.getElementById('wt-chat-emoji-btn-' + safeId).addEventListener('click', (e) => wtChatToggleEmojiPicker(channelKey, e));
            document.getElementById('wt-chat-gif-btn-' + safeId).addEventListener('click', (e) => wtChatToggleGifPicker(channelKey, e));
            document.getElementById('wt-chat-img-btn-' + safeId).addEventListener('click', () => document.getElementById('wt-chat-img-input-' + safeId).click());
            document.getElementById('wt-chat-discordlink-btn-' + safeId).addEventListener('click', (e) => wtChatToggleDiscordLinkPopover(channelKey, e));
            document.getElementById('wt-chat-discordlink-gen-' + safeId).addEventListener('click', () => wtChatGenerateDiscordLinkCode(channelKey));
            document.getElementById('wt-chat-discordlink-unlink-' + safeId).addEventListener('click', () => wtChatUnlinkDiscordAccount(channelKey));
            document.getElementById('wt-chat-img-input-' + safeId).addEventListener('change', (e) => { wtChatSendImageFile(channelKey, e.target.files[0]); e.target.value = ''; });
            document.getElementById('wt-chat-input-' + safeId).addEventListener('paste', (e) => {
                const items = (e.clipboardData && e.clipboardData.items) || [];
                for (const it of items) {
                    if (it.kind === 'file' && /^image\//.test(it.type)) { e.preventDefault(); wtChatSendImageFile(channelKey, it.getAsFile()); return; }
                }
            });
        }
        // channelKey identifies which channel to load; windowKey identifies
        // which window's DOM to render it into - normally the same thing
        // (each channel is its own top-level tab, see "Chat button: docked
        // next to Torn's own chat tabs" below), EXCEPT on TornPDA with
        // more than one channel, where every channel shares the single
        // 'chat' window via an in-window tab strip instead (see
        // wtSwitchPdaChatChannel) and windowKey is passed explicitly as
        // 'chat' regardless of which channel that currently is.
        async function renderChatPanel(channelKey, windowKey) {
            const panelKey = windowKey || chatPanelKeyOf(channelKey);
            const safeId = wtChatSafeId(channelKey);
            // The scrollable message area only, NOT the whole window body -
            // the input row/buttons live in a separate, non-scrolling
            // sibling built once by buildChatInputBar (see openPanelWindow),
            // so they never scroll away with the message history.
            const body = document.getElementById('wt-chat-scroll-' + panelKey);
            if (!body) return;
            const st = wtChatStateFor(channelKey);
            const freshOpen = !document.getElementById('wt-chat-list-' + safeId);
            try {
                const data = await fetchFromWartorn('chat-history' + wtChatChannelParam(channelKey));
                st.myPlayerId = (data && data.myPlayerId) || null;
                const messages = (data && Array.isArray(data.messages)) ? data.messages : [];
                if (!openWindows.has(panelKey) || !document.getElementById('wt-chat-scroll-' + panelKey)) return;
                if (freshOpen) {
                    st.renderedMaxTs = messages.length ? messages[messages.length - 1].ts : 0;
                    const shown = messages.slice(-CHAT_PANEL_INITIAL_LIMIT);
                    // More to show here is either still sitting unshown in
                    // this same fetch (CHAT_PANEL_INITIAL_LIMIT trimmed it)
                    // or on the server past this page (data.hasMore) - either
                    // way wtChatLoadOlder's own fetch (before=st.oldestTs)
                    // covers it, so both collapse to the same flag/cursor.
                    st.oldestTs = shown.length ? shown[0].ts : null;
                    st.hasMore = messages.length > shown.length || !!(data && data.hasMore);
                    const loadOlderHtml = st.hasMore ? `<div class="wt-chat-load-older-btn" style="text-align:center; color:#00e5ff; font-size:0.72em; cursor:pointer; padding:3px 0;">↑ Load older messages</div>` : '';
                    // The input row/buttons live outside this scrollable
                    // element entirely now (see buildChatInputBar, built
                    // once by openPanelWindow) - this only ever holds the
                    // message list and typing indicator, so there's
                    // nothing here fighting the scroll for space.
                    body.innerHTML = `
                        <div id="wt-chat-list-${safeId}" style="display:flex; flex-direction:column; gap:8px;">
                            ${loadOlderHtml}
                            ${shown.length ? shown.map(m => wtChatMsgRowHtml(m, st.myPlayerId)).join('') : '<div style="color:#888;">No messages yet - say hello.</div>'}
                        </div>
                        <div id="wt-chat-typing-${safeId}" style="display:none; color:#888; font-size:0.72em; font-style:italic; padding:4px 2px 0;"></div>
                    `;
                    wtChatScrollToBottom(body);
                    wtChatStartTypingPoll(channelKey);
                    wtChatBindMsgActions(body, panelKey);
                } else {
                    const newOnes = messages.filter(m => m.ts > st.renderedMaxTs);
                    if (newOnes.length) {
                        const list = document.getElementById('wt-chat-list-' + safeId);
                        if (list) {
                            if (list.firstElementChild && list.firstElementChild.innerText === 'No messages yet - say hello.') list.innerHTML = '';
                            list.insertAdjacentHTML('beforeend', newOnes.map(m => wtChatMsgRowHtml(m, st.myPlayerId)).join(''));
                            wtChatScrollToBottom(body);
                        }
                        st.renderedMaxTs = messages[messages.length - 1].ts;
                    }
                    // Patches reaction pills on rows rendered in a PRIOR
                    // poll tick too, not just brand-new ones above - a
                    // reaction added to an older, already-displayed
                    // message would otherwise never show up here (there's
                    // no live push to catch it the way the dashboard's SSE
                    // 'reaction' event does). Skips the DOM write entirely
                    // when nothing actually changed since the cached
                    // snapshot, so a quiet channel's poll stays a no-op.
                    const listForReactions = document.getElementById('wt-chat-list-' + safeId);
                    if (listForReactions) {
                        const byNonce = new Map(messages.map(m => [m.id, m]));
                        listForReactions.querySelectorAll('.wt-chat-reactions[data-nonce]').forEach(el => {
                            const m = byNonce.get(el.dataset.nonce);
                            if (!m) return;
                            const freshJson = JSON.stringify(m.reactions || []);
                            if (el.dataset.cache === freshJson) return;
                            el.dataset.cache = freshJson;
                            el.innerHTML = wtChatReactionPillsHtml(m.reactions, st.myPlayerId);
                        });
                        // Same "patch a row rendered in a prior poll tick"
                        // treatment, for a message EDITED on Discord's side
                        // (see setExternalMessageEdit, routes/chat.js) - no
                        // live push here either, so a stale row would
                        // otherwise sit there showing the pre-edit text
                        // forever. data-text (already stashed per-row for
                        // wtChatStartReply) doubles as the "did this
                        // change" cache, same role data-cache plays above.
                        listForReactions.querySelectorAll('.wt-chat-msg-row[data-nonce]').forEach(row => {
                            const m = byNonce.get(row.dataset.nonce);
                            if (!m || row.dataset.text === (m.message || '')) return;
                            row.dataset.text = m.message || '';
                            let textEl = row.querySelector('.wt-chat-msg-text');
                            if (!textEl && m.message) {
                                textEl = document.createElement('div');
                                textEl.className = 'wt-chat-msg-text';
                                textEl.style.cssText = 'color:#ddd; font-size:0.85em; white-space:pre-wrap; word-break:break-word;';
                                row.querySelector('.wt-chat-reactions').insertAdjacentElement('beforebegin', textEl);
                            }
                            if (!textEl) return;
                            const editedHtml = m.editedAt ? `<span class="wt-chat-edited-marker" style="color:#666; font-size:0.68em; margin-left:3px;">(edited)</span>` : '';
                            textEl.innerHTML = wtChatLinkify(m.message || '') + editedHtml;
                        });
                    }
                    // There's no live push here (no SSE on the companion -
                    // see the file comment above CHAT_TYPING_POLL_MS), so a
                    // message deleted on Discord's side (see
                    // deleteMessageByDiscordId, routes/chat.js) would
                    // otherwise just sit in this already-rendered list
                    // forever. Only ever removes rows actually in the DOM
                    // (at most CHAT_PANEL_INITIAL_LIMIT + however many
                    // appended since) against the fetched set (up to the
                    // 200-message server cap), so there's no risk of a
                    // genuinely-older, merely-off-screen message being
                    // mistaken for deleted.
                    const list = document.getElementById('wt-chat-list-' + safeId);
                    if (list) {
                        const live = new Set(messages.map(m => m.id));
                        list.querySelectorAll('[data-nonce]').forEach(row => { if (!row.dataset.older && !live.has(row.dataset.nonce)) row.remove(); });
                    }
                }
                // Viewing the panel marks everything currently loaded as
                // seen - pollChat's own check (further down) only ever
                // flags messages newer than this once the panel's closed
                // again.
                if (messages.length) {
                    st.lastSeenTs = messages[messages.length - 1].ts;
                    safeGmSet('wt_chat_last_seen_ts_' + (channelKey || 'default'), st.lastSeenTs);
                }
                wtChatSetButtonUnread(channelKey, 0);
            } catch (e) {
                if (freshOpen) body.innerHTML = `<div style="color:#f44336;">Failed to load chat.</div>`;
            }
        }
        // Pins the chat to the newest message. Stays pinned only while the reader is
        // at the bottom, so images loading later (which grow the list) don't leave it mid-chat.
        function wtChatScrollToBottom(body) {
            body._wtStick = true;
            if (!body._wtStickBound) {
                body._wtStickBound = true;
                body.addEventListener('scroll', () => { body._wtStick = body.scrollHeight - body.scrollTop - body.clientHeight < 60; });
            }
            const pin = () => { if (body._wtStick) body.scrollTop = body.scrollHeight; };
            pin();
            requestAnimationFrame(pin);
            body.querySelectorAll('img').forEach(img => {
                if (!img.complete) img.addEventListener('load', pin, { once: true });
            });
        }
        // Uploads a picked or pasted image/video through the companion route, then posts it to chat.
        // Size matches CHAT_UPLOAD_MAX_BYTES/CHAT_UPLOAD_VIDEO_MAX_BYTES (routes/chat.js) -
        // checked here too so a too-big file never even reaches the FileReader/base64
        // round trip just to get rejected server-side.
        function wtChatSendImageFile(channelKey, file) {
            if (!file) return;
            const isVideo = /^video\//.test(file.type);
            const maxBytes = (isVideo ? 25 : 5) * 1024 * 1024;
            if (file.size > maxBytes) { alert(`${isVideo ? 'Video' : 'Image'} must be under ${maxBytes / (1024 * 1024)}MB.`); return; }
            const safeId = wtChatSafeId(channelKey);
            const input = document.getElementById('wt-chat-input-' + safeId);
            const flash = (text) => {
                if (!input) return;
                input.placeholder = text;
                setTimeout(() => { input.placeholder = 'Message...'; }, 3000);
            };
            flash(isVideo ? 'Uploading video...' : 'Uploading image...');
            const reader = new FileReader();
            reader.onload = () => {
                GM_xmlhttpRequest({
                    method: 'POST',
                    url: `${WARTORN_HOST}/api/companion/chat-upload`,
                    headers: { 'Content-Type': 'application/json', 'x-wartorn-key': userApiKey, 'x-wartorn-companion-version': COMPANION_VERSION },
                    data: JSON.stringify({ imageData: reader.result }),
                    timeout: isVideo ? 60000 : 30000,
                    onload: (res) => {
                        if (res.status === 401) { wtHandleUnauthorized(); return; }
                        let d = {};
                        try { d = JSON.parse(res.responseText); } catch (e) {}
                        if (res.status === 200 && d.success && d.url) {
                            postToWartorn('chat-send', { message: '', imageUrl: d.url, replyToNonce: wtChatConsumeReplyToNonce(channelKey), channel: channelKey || undefined }).then(({ status, data }) => {
                                if (status === 403 && data && data.needsDiscordLink) {
                                    flash('Link your Discord account first');
                                    const pop = document.getElementById('wt-chat-discordlink-popover-' + safeId);
                                    if (pop) { pop.style.display = 'flex'; wtChatRefreshDiscordLinkStatus(channelKey); }
                                    return;
                                }
                                renderChatPanel(channelKey);
                            }).catch(() => flash('Could not send image'));
                        } else {
                            flash(d.error || 'Upload failed');
                        }
                    },
                    onerror: () => flash(isVideo ? 'Video upload failed' : 'Upload failed'),
                    ontimeout: () => flash('Upload timed out')
                });
            };
            reader.readAsDataURL(file);
        }
        // Clears the reply bar (if open) and hands back the nonce it was
        // showing, for both send paths below to include in their POST -
        // shared rather than duplicated since an image send
        // (wtChatSendImageFile) can be a reply too, same as a text one.
        function wtChatConsumeReplyToNonce(channelKey) {
            const r = wtChatStateFor(channelKey).replyingTo;
            if (r) wtChatCancelReply(channelKey);
            return r ? r.nonce : undefined;
        }
        function wtChatSend(channelKey) {
            const input = document.getElementById('wt-chat-input-' + wtChatSafeId(channelKey));
            if (!input) return;
            const message = input.value.trim();
            if (!message) return;
            const editingNonce = wtChatStateFor(channelKey).editingNonce;
            if (editingNonce) {
                input.value = '';
                wtChatCancelEdit(channelKey);
                postToWartorn('chat-edit', { messageNonce: editingNonce, message }).then(({ data }) => {
                    if (data && data.error) showCompanionToast('⚠️ ' + data.error, null);
                    renderChatPanel(channelKey);
                }).catch(() => {});
                return;
            }
            input.value = '';
            const replyToNonce = wtChatConsumeReplyToNonce(channelKey);
            postToWartorn('chat-send', { message, imageUrl: '', replyToNonce, channel: channelKey || undefined }).then(({ status, data }) => {
                // The companion's chat-send route hard-blocks (403) rather
                // than letting an unlinked sender's message through and
                // just skipping the Discord relay - a message that posts
                // in Wartorn but silently never reaches Discord just
                // clutters the bridged chat. Restore what they typed and
                // force the Discord-link popover open instead of sending.
                if (status === 403 && data && data.needsDiscordLink) {
                    input.value = message;
                    showCompanionToast('🔒 Link your Discord account to chat in this channel.' + (data.discordChannelUrl ? ' (click to open the Discord channel)' : ''), data.discordChannelUrl || null);
                    const safeId = wtChatSafeId(channelKey);
                    const pop = document.getElementById('wt-chat-discordlink-popover-' + safeId);
                    if (pop) { pop.style.display = 'flex'; wtChatRefreshDiscordLinkStatus(channelKey); }
                    return;
                }
                renderChatPanel(channelKey);
            }).catch(() => { input.value = message; });
        }
        // Curated fixed grid, no external service - same list the
        // dashboard's own emoji picker uses.
        const WT_CHAT_EMOJIS = ['😀','😁','😂','🤣','😅','🙂','😉','😊','😇','🥰','😍','😘','😜','🤪','🤔','🙄','😴','🤯','🥳','😎','🤩','😭','😢','😡','🤬','🤢','🤮','😱','😨','😰','🤗','🤫','🤭','😏','🤝','👍','👎','👏','🙌','🙏','💪','✌️','🤘','👋','👊','✊','🔥','💯','⭐','✅','❌','❗','💥','💀','👻','🤖','👀','💰','💵','🍺','☕','🍕','🎉','🎂','🏆','⚔️','🚀','✈️','⏰','❤️','🧡','💛','💚','💙','💜'];
        function wtChatToggleEmojiPicker(channelKey, e) {
            if (e) e.stopPropagation();
            const safeId = wtChatSafeId(channelKey);
            const picker = document.getElementById('wt-chat-emoji-picker-' + safeId);
            const gifPicker = document.getElementById('wt-chat-gif-picker-' + safeId);
            if (!picker) return;
            if (gifPicker) gifPicker.style.display = 'none';
            const opening = picker.style.display !== 'flex';
            if (opening && !picker.dataset.built) {
                picker.innerHTML = WT_CHAT_EMOJIS.map(em =>
                    `<span class="wt-chat-emoji" data-em="${em}" style="cursor:pointer; font-size:1.1em; padding:3px; border-radius:3px; line-height:1;">${em}</span>`
                ).join('');
                picker.dataset.built = '1';
                picker.querySelectorAll('span[data-em]').forEach(s => s.addEventListener('click', () => wtChatInsertEmoji(channelKey, s.dataset.em)));
            }
            picker.style.display = opening ? 'flex' : 'none';
        }
        function wtChatInsertEmoji(channelKey, em) {
            const input = document.getElementById('wt-chat-input-' + wtChatSafeId(channelKey));
            if (!input) return;
            const start = input.selectionStart != null ? input.selectionStart : input.value.length;
            const end = input.selectionEnd != null ? input.selectionEnd : input.value.length;
            input.value = input.value.slice(0, start) + em + input.value.slice(end);
            const pos = start + em.length;
            input.focus();
            input.setSelectionRange(pos, pos);
        }
        // Per-player Discord identity link (not the staff-only per-channel
        // bridge in Faction Options) - lets anyone tie their own Discord
        // account to their Torn player, same endpoint pair the dashboard's
        // chat bubble uses, just through the companion's authenticated
        // fetchFromWartorn/postToWartorn/deleteFromWartorn instead of a
        // page fetch().
        function wtChatToggleDiscordLinkPopover(channelKey, e) {
            if (e) e.stopPropagation();
            const safeId = wtChatSafeId(channelKey);
            const pop = document.getElementById('wt-chat-discordlink-popover-' + safeId);
            const emojiPicker = document.getElementById('wt-chat-emoji-picker-' + safeId);
            const gifPicker = document.getElementById('wt-chat-gif-picker-' + safeId);
            if (!pop) return;
            if (emojiPicker) emojiPicker.style.display = 'none';
            if (gifPicker) gifPicker.style.display = 'none';
            const opening = pop.style.display !== 'flex';
            pop.style.display = opening ? 'flex' : 'none';
            if (opening) wtChatRefreshDiscordLinkStatus(channelKey);
        }
        function wtChatRefreshDiscordLinkStatus(channelKey) {
            const safeId = wtChatSafeId(channelKey);
            const statusEl = document.getElementById('wt-chat-discordlink-status-' + safeId);
            const codeBox = document.getElementById('wt-chat-discordlink-codebox-' + safeId);
            const genBtn = document.getElementById('wt-chat-discordlink-gen-' + safeId);
            const unlinkBtn = document.getElementById('wt-chat-discordlink-unlink-' + safeId);
            if (!statusEl) return;
            statusEl.innerText = 'Checking...';
            if (codeBox) codeBox.style.display = 'none';
            // The outer 🔗 button used to hide itself entirely once linked -
            // removed: Unlink lives INSIDE the popover this button opens,
            // so hiding the button made Unlink unreachable with no way
            // back in. It now always stays visible/clickable; this
            // popover is what reflects linked vs not.
            fetchFromWartorn('chat-discord-link').then(data => {
                if (data && data.linked) {
                    statusEl.innerHTML = 'Linked to Discord as <b style="color:#5865F2;">' + (data.discordUsername || 'unknown') + '</b>.';
                    if (genBtn) genBtn.style.display = 'none';
                    if (unlinkBtn) unlinkBtn.style.display = 'block';
                } else {
                    statusEl.innerText = 'Not linked. Generate a code, then send it in any Discord channel the Wartorn bot can see.';
                    if (genBtn) genBtn.style.display = 'block';
                    if (unlinkBtn) unlinkBtn.style.display = 'none';
                }
            }).catch(() => { statusEl.innerText = 'Failed to load status.'; });
        }
        function wtChatGenerateDiscordLinkCode(channelKey) {
            const safeId = wtChatSafeId(channelKey);
            const codeBox = document.getElementById('wt-chat-discordlink-codebox-' + safeId);
            const codeEl = document.getElementById('wt-chat-discordlink-code-' + safeId);
            postToWartorn('chat-discord-link', {}).then(({ data }) => {
                if (!data || !data.code) return;
                // Full command, not the bare code - pasted straight into
                // Discord as-is instead of making the player type "!link "
                // themselves. Click-to-copy on top of that, same reasoning.
                const full = '!link ' + data.code;
                if (codeEl) {
                    codeEl.innerText = full;
                    codeEl.onclick = () => {
                        (navigator.clipboard ? navigator.clipboard.writeText(full) : Promise.reject()).then(() => {
                            const prev = codeEl.innerText;
                            codeEl.innerText = 'Copied!';
                            setTimeout(() => { codeEl.innerText = prev; }, 1200);
                        }).catch(() => {});
                    };
                }
                if (codeBox) codeBox.style.display = 'block';
            }).catch(() => {});
        }
        function wtChatUnlinkDiscordAccount(channelKey) {
            if (!confirm('Unlink your Discord account?')) return;
            deleteFromWartorn('chat-discord-link').then(() => wtChatRefreshDiscordLinkStatus(channelKey)).catch(() => {});
        }
        // GIF search via /api/companion/chat-gif-search (the same Giphy
        // proxy the dashboard's picker uses, just reached through
        // fetchFromWartorn's authenticated channel instead of a page
        // fetch()). Opens on trending, debounced search as you type,
        // click a result to send it immediately.
        let wtChatGifSearchTimer = null;
        function wtChatToggleGifPicker(channelKey, e) {
            if (e) e.stopPropagation();
            const safeId = wtChatSafeId(channelKey);
            const picker = document.getElementById('wt-chat-gif-picker-' + safeId);
            const emojiPicker = document.getElementById('wt-chat-emoji-picker-' + safeId);
            if (!picker) return;
            if (emojiPicker) emojiPicker.style.display = 'none';
            const opening = picker.style.display !== 'flex';
            if (opening && !picker.dataset.built) {
                picker.dataset.built = '1';
                picker.innerHTML = `
                    <input id="wt-chat-gif-search-${safeId}" type="text" placeholder="Search GIFs..." style="background:#0b0c10; border:1px solid #444; color:#fff; padding:5px 7px; border-radius:4px; font-size:0.8em;">
                    <div id="wt-chat-gif-results-${safeId}" style="display:grid; grid-template-columns:1fr 1fr; gap:4px; max-height:160px; overflow-y:auto;"><div style="color:#888; font-size:0.78em; grid-column:1/-1;">Loading...</div></div>
                `;
                document.getElementById('wt-chat-gif-search-' + safeId).addEventListener('input', (ev) => {
                    clearTimeout(wtChatGifSearchTimer);
                    const q = ev.target.value;
                    wtChatGifSearchTimer = setTimeout(() => wtChatLoadGifResults(channelKey, q), 350);
                });
                wtChatLoadGifResults(channelKey, '');
            }
            picker.style.display = opening ? 'flex' : 'none';
        }
        function wtChatLoadGifResults(channelKey, q) {
            const resultsEl = document.getElementById('wt-chat-gif-results-' + wtChatSafeId(channelKey));
            if (!resultsEl) return;
            resultsEl.innerHTML = '<div style="color:#888; font-size:0.78em; grid-column:1/-1;">Loading...</div>';
            fetchFromWartorn('chat-gif-search?q=' + encodeURIComponent(q)).then(data => {
                const results = (data && Array.isArray(data.results)) ? data.results : [];
                if (!results.length) {
                    resultsEl.innerHTML = (data && data.error)
                        ? `<div style="color:#f44336; font-size:0.75em; grid-column:1/-1;">${wtChatEscapeHtml(data.error)}</div>`
                        : '<div style="color:#888; font-size:0.78em; grid-column:1/-1;">No results.</div>';
                    return;
                }
                resultsEl.innerHTML = '';
                results.forEach(r => {
                    const img = document.createElement('img');
                    img.src = r.previewUrl;
                    img.loading = 'lazy';
                    img.style.cssText = 'width:100%; height:60px; object-fit:cover; border-radius:4px; cursor:pointer; background:#0b0c10;';
                    img.addEventListener('click', () => wtChatSendGif(channelKey, r.url));
                    resultsEl.appendChild(img);
                });
            }).catch(() => { resultsEl.innerHTML = '<div style="color:#f44336; font-size:0.75em; grid-column:1/-1;">Failed to load.</div>'; });
        }
        function wtChatSendGif(channelKey, url) {
            const safeId = wtChatSafeId(channelKey);
            const picker = document.getElementById('wt-chat-gif-picker-' + safeId);
            if (picker) picker.style.display = 'none';
            postToWartorn('chat-send', { message: '', imageUrl: url, replyToNonce: wtChatConsumeReplyToNonce(channelKey), channel: channelKey || undefined }).then(({ status, data }) => {
                if (status === 403 && data && data.needsDiscordLink) {
                    showCompanionToast('🔒 Link your Discord account to chat in this channel.' + (data.discordChannelUrl ? ' (click to open the Discord channel)' : ''), data.discordChannelUrl || null);
                    const pop = document.getElementById('wt-chat-discordlink-popover-' + safeId);
                    if (pop) { pop.style.display = 'flex'; wtChatRefreshDiscordLinkStatus(channelKey); }
                    return;
                }
                renderChatPanel(channelKey);
            }).catch(() => {});
        }
        // Closes any open emoji/GIF picker on an outside click - class-
        // based (not a fixed id) since there's now one pair of pickers per
        // open chat channel, not a singleton. Registered once,
        // unconditionally, rather than inside renderChatPanel's freshOpen
        // branch, which runs again every time a panel is closed and
        // reopened and would otherwise pile up a duplicate listener per
        // open/close cycle.
        document.addEventListener('click', (e) => {
            document.querySelectorAll('.wt-chat-emoji-picker').forEach(emojiPicker => {
                if (emojiPicker.style.display === 'flex' && !emojiPicker.contains(e.target) && !e.target.id.startsWith('wt-chat-emoji-btn-')) emojiPicker.style.display = 'none';
            });
            document.querySelectorAll('.wt-chat-gif-picker').forEach(gifPicker => {
                if (gifPicker.style.display === 'flex' && !gifPicker.contains(e.target) && !e.target.id.startsWith('wt-chat-gif-btn-')) gifPicker.style.display = 'none';
            });
            document.querySelectorAll('.wt-chat-discordlink-popover').forEach(pop => {
                if (pop.style.display === 'flex' && !pop.contains(e.target) && !e.target.id.startsWith('wt-chat-discordlink-btn-')) pop.style.display = 'none';
            });
        });
        // Hides a broken avatar image instead of leaving Torn's default
        // broken-image icon showing. Torn's own page CSP blocks inline
        // event handler attributes (confirmed live - an onerror="..."
        // attribute here was silently never executing), which is exactly
        // why every other interactive bit in this file already uses
        // addEventListener instead of an inline on* attribute - this is
        // delegated the same way, registered once on the document rather
        // than per-image. 'error' doesn't bubble on media elements, so
        // this has to listen in the CAPTURE phase (the third `true`) to
        // see it at all via delegation.
        document.addEventListener('error', (e) => {
            if (e.target && e.target.classList && e.target.classList.contains('wt-chat-avatar')) {
                e.target.style.display = 'none';
            }
        }, true);
        // Which window (if any) is currently showing a given channel's
        // messages - usually its own dedicated panelKey, but on TornPDA
        // every channel (including the default one) shares the single
        // 'chat' window instead, showing whichever channel the in-window
        // tab strip currently has active (see wtSwitchPdaChatChannel).
        // That TornPDA case has to be checked FIRST and exclusively - the
        // default channel's own panelKey is also literally 'chat', so
        // checking openWindows.has(panelKey) first (as a previous version
        // did) matched the default channel unconditionally whenever the
        // window was open, regardless of which tab was actually active -
        // pollChat (runs on an interval regardless of which panel is
        // open) then kept re-rendering the default channel's messages
        // into the window every tick, stomping whatever other channel
        // the user had switched to and making it look like chat kept
        // switching channels on its own.
        function wtChatOpenWindowKeyFor(channelKey) {
            if (isTornPDA() && wtChatChannels.length > 1) {
                return (channelKey === wtPdaChatActiveChannel && openWindows.has('chat')) ? 'chat' : null;
            }
            const panelKey = chatPanelKeyOf(channelKey);
            if (openWindows.has(panelKey)) return panelKey;
            return null;
        }
        // --- TornPDA in-window channel switcher (more than one channel,
        // no room for a docked button per channel - see the "Chat button:
        // extra channels" fetch handler below, which skips building those
        // on TornPDA and calls this instead). ---
        function wtRenderPdaChatTabs() {
            if (!isTornPDA() || wtChatChannels.length <= 1) return;
            const strip = document.getElementById('wt-chat-pda-tabs-chat');
            if (!strip) return; // window isn't open right now
            strip.innerHTML = wtChatChannels.map(c => {
                const active = c.channelKey === wtPdaChatActiveChannel;
                const unread = wtChatUnreadByChannel.get(c.channelKey) || 0;
                return `<span data-ck="${wtChatEscapeHtml(c.channelKey || '')}" title="${wtChatEscapeHtml(c.name)}"
                    style="position:relative; flex-shrink:0; padding:4px 8px; border-radius:4px; cursor:pointer; font-size:0.85em;
                    background:${active ? '#2d3a2d' : '#1a1d24'}; border:1px solid ${active ? '#4CAF50' : '#333'};">
                    ${wtChatIconHtml(c.icon || '💬')}${(!active && unread > 0) ? '<span style="position:absolute; top:-2px; right:-2px; width:7px; height:7px; border-radius:50%; background:#f44336;"></span>' : ''}
                </span>`;
            }).join('');
            strip.style.display = 'flex';
            strip.querySelectorAll('span[data-ck]').forEach(el => {
                el.addEventListener('click', () => wtSwitchPdaChatChannel(el.dataset.ck || null));
            });
        }
        // Swaps which channel the single 'chat' window shows, in place -
        // never closes/reopens the window. Tears down the old channel's
        // input bar/typing-poll (both keyed by channel, not window) and
        // rebuilds them for the new one, same functions openPanelWindow
        // itself uses on first open.
        function wtSwitchPdaChatChannel(newChannelKey) {
            if (newChannelKey === wtPdaChatActiveChannel) return;
            wtChatStopTypingPoll(wtPdaChatActiveChannel);
            const oldBar = document.getElementById('wt-chat-inputbar-' + wtChatSafeId(wtPdaChatActiveChannel));
            if (oldBar) oldBar.remove();
            wtPdaChatActiveChannel = newChannelKey;
            safeGmSet('wt_chat_pda_active_channel', newChannelKey || '');
            const scroll = document.getElementById('wt-chat-scroll-chat');
            if (scroll) scroll.innerHTML = 'Loading...';
            buildChatInputBar('chat', newChannelKey);
            const meta = wtChatChannels.find(c => c.channelKey === newChannelKey);
            const titleEl = document.getElementById('wt-window-title-chat');
            if (titleEl && meta) titleEl.innerHTML = `${wtChatIconHtml(meta.icon || '💬')} ${wtChatEscapeHtml(meta.name)}`;
            renderChatPanel(newChannelKey, 'chat');
            wtRenderPdaChatTabs();
        }
        // The actual unread-detection loop - runs regardless of whether a
        // given channel's panel is open, unlike renderChatPanel above
        // (which only ever runs while its window exists). Started
        // unconditionally once the side buttons exist, not gated to one
        // faction the way Radio is. Loops every channel this account
        // currently knows about (wtChatChannels - starts as just the
        // default, extended once the "Chat button" section's fetch below
        // resolves) rather than one implicit channel, since each is now
        // its own independent tab.
        async function pollChat() {
            for (const c of wtChatChannels) {
                const windowKey = wtChatOpenWindowKeyFor(c.channelKey);
                if (windowKey) { renderChatPanel(c.channelKey, windowKey); continue; }
                try {
                    const data = await fetchFromWartorn('chat-history' + wtChatChannelParam(c.channelKey));
                    const messages = (data && Array.isArray(data.messages)) ? data.messages : [];
                    if (!messages.length) continue;
                    const st = wtChatStateFor(c.channelKey);
                    wtChatSetButtonUnread(c.channelKey, messages.filter(m => m.ts > st.lastSeenTs).length);
                } catch (e) {}
            }
        }

        const PANEL_DEFS = {
            war: { icon: '⚔️', title: 'War Targets', render: renderWarTargetsPanel, ticking: true },
            targets: { icon: '⛓️', title: 'Chain Targets', render: renderTargetsPanel, ticking: true },
            milestone: { icon: '🔥', title: 'Chain Hits', render: renderMilestonePanel, ticking: true },
            // A browsable list of bundled trips, with whichever one is
            // currently selected pinned as a card at the bottom - see the
            // FLIGHTS PANEL block below for renderFlightsPanel itself.
            flights: { icon: '✈️', title: 'Flights', render: renderFlightsPanel, ticking: false },
            vendetta: { icon: '🔪', title: 'Vendettas', render: renderVendettaPanel, ticking: false },
            // Extra channels (beyond this faction's own default one) get
            // their own entry registered dynamically - see the "Chat
            // button" section below - each with its own render closure
            // bound to that channel's key.
            chat: { icon: '💬', title: 'Faction Chat', render: () => renderChatPanel(wtChatKeyChannel('chat'), 'chat'), ticking: false },
            // Not ticking: the setup form (label/h/m/s inputs) would get
            // wiped out and reset every second by that window's own tick
            // timer (startWindowTick) while someone's still typing into it. The live
            // countdown display (once a timer is actually running) instead
            // gets its own dedicated 1s redraw below, well past PANEL_DEFS.
            timer: { icon: '⏰', title: 'Custom Timer', render: renderTimerPanel, ticking: false },
            // Master/Helper/admin only - button hidden otherwise (see
            // wtUpdateOcIssuesBadge). Not ticking: content comes from the
            // already-cached wtOcCrimesCache (refreshed every 90s by the
            // shared OC poll), nothing to redraw every second. Placed last
            // (PANEL_DEFS order drives the button stack order) so it lands
            // right before 'settings' - see the key === 'settings' check below.
            ocIssues: { icon: '💰', title: 'OC Issues', render: renderOcIssuesPanel, ticking: false },
            settings: { icon: '⚙️', title: 'Settings', render: renderSettingsPanel, ticking: false }
        };

        // Filled once the async company-addiction gate (see the Company
        // Addiction button block further down) confirms this user is a
        // current employee of the tracked company - renderCompanyAddictionPanel
        // reads straight from this cache rather than re-fetching, since the
        // underlying figure only changes about once a day server-side.
        let wtCompanyAddictionCache = null;

        // Fills the OUTER wtFlightTagsCache (declared up near
        // highlightTaggedRows, well before this function even runs - that
        // scraping tick needs to read it on every tick regardless of
        // whether startCompanionFeatures has started yet). This loader
        // itself has to live in here instead, since it needs
        // fetchFromWartorn, which only exists inside this function -
        // moving the loader out to the outer scope alongside the cache (an
        // earlier attempt at this fix) threw "fetchFromWartorn is not
        // defined" instead, confirmed live via a console screenshot.
        function loadFlightTags() {
            fetchFromWartorn('flight-tags').then(data => {
                if (!data || !Array.isArray(data.tags)) return;
                const map = new Map();
                data.tags.forEach(t => {
                    if (!map.has(t.countryCode)) map.set(t.countryCode, new Set());
                    map.get(t.countryCode).add(t.itemId);
                });
                wtFlightTagsCache = map;
            }).catch(() => {});
        }
        loadFlightTags();
        setInterval(loadFlightTags, 5 * 60000);

        // --- FLIGHT SELECTED-TARGET CARD ---
        // Shows whichever target is currently active - a bundled trip
        // auto-picked from /api/public/top-flight-bundles, a live in-flight/
        // abroad pick, or one pushed from the dashboard's Time-On-Target
        // scheduler (see wtSendFlightToCompanion in the DASHBOARD HANDSHAKE
        // block) - as a small card pinned to the bottom of the Flights
        // panel (renderFlightsPanel, below), under its browsable list.
        // Originally its own always-visible floating widget sitting
        // alongside a separate "Flights" list button - combined into one
        // single panel per explicit request, since having both was two
        // buttons for what's really one feature.
        //
        // Small local copies of flight-planner.js's own flagMap/
        // flightTimesStd (keyed by YATA code, not full country name, to
        // match what top-flight-bundles already returns) - duplicated
        // rather than shared since that file doesn't run on torn.com at all.
        // flagcdn.com images looked right in a normal browser from the
        // start, so that stays the default there. TornPDA's webview is the
        // one place that doesn't reliably load images from a third-party
        // domain (only torn.com's own CDN is guaranteed) - isTornPDA()
        // skips the image there entirely rather than let it fail, falling
        // straight to the plain code-badge below. The badge also backs up
        // the image in a normal browser too (see the onerror wiring in
        // renderFlightSelectedCard) in case flagcdn.com itself is unreachable
        // there for some unrelated reason (blocked, offline, etc).
        const FLIGHT_FLAG_ISO = { mex: 'mx', cay: 'ky', can: 'ca', haw: 'us-hi', uni: 'gb', arg: 'ar', swi: 'ch', jap: 'jp', chi: 'cn', uae: 'ae', sou: 'za' };
        // Same names/spellings as flight-planner.js's own yataMap, so the
        // card's country label matches what the dashboard already shows.
        const FLIGHT_COUNTRY_NAMES = { mex: 'Mexico', cay: 'Cayman', can: 'Canada', haw: 'Hawaii', uni: 'United Kingdom', arg: 'Argentina', swi: 'Switzerland', jap: 'Japan', chi: 'China', uae: 'UAE', sou: 'South Africa' };

        function getFlightSelectedCardEl() { return document.getElementById('wt-flight-selected-card'); }

        // On TornPDA a tap can end after the element it started on was rebuilt by a
        // periodic render, which silently drops the click. Renders that replace
        // clickable markup wait out an in-progress press.
        let wtPressActive = false;
        let wtPressReleaseTimer = null;
        const wtPressStart = () => { wtPressActive = true; clearTimeout(wtPressReleaseTimer); };
        const wtPressEnd = () => { clearTimeout(wtPressReleaseTimer); wtPressReleaseTimer = setTimeout(() => { wtPressActive = false; }, 250); };
        ['pointerdown', 'touchstart'].forEach(ev => document.addEventListener(ev, wtPressStart, { capture: true, passive: true }));
        ['pointerup', 'pointercancel', 'touchend', 'touchcancel'].forEach(ev => document.addEventListener(ev, wtPressEnd, { capture: true, passive: true }));

        // Cascades through h/m/s properly instead of collapsing straight to
        // a lossy "Xh" once minutes cross 100 - an hour out shows "1:00:00"
        // and keeps ticking down through every unit from there.
        function formatFlightCountdown(remainingMs) {
            if (remainingMs <= 0) return { text: 'GO', color: '#4CAF50' };
            const totalSecs = Math.floor(remainingMs / 1000);
            const hrs = Math.floor(totalSecs / 3600);
            const mins = Math.floor((totalSecs % 3600) / 60);
            const secs = totalSecs % 60;
            const text = hrs > 0
                ? `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
                : `${mins}:${String(secs).padStart(2, '0')}`;
            const color = remainingMs < 60000 ? '#f44336' : '#00e5ff';
            return { text, color };
        }

        function formatRestockIn(ms) {
            if (ms <= 0) return 'now';
            const totalMins = Math.ceil(ms / 60000);
            const h = Math.floor(totalMins / 60);
            const m = totalMins % 60;
            return h > 0 ? `${h}h ${m}m` : `${m}m`;
        }
        function renderFlightSelectedCard() {
            const el = getFlightSelectedCardEl();
            // Null whenever the Flights panel isn't open - the dedicated
            // tick that calls this (started in renderFlightsPanel, stored
            // on the window's own tickTimer slot) is already stopped by
            // closePanelWindow the moment the panel closes, so this is
            // just a quiet no-op for any stray call that slips in between.
            if (!el) return;
            if (wtPressActive) { setTimeout(renderFlightSelectedCard, 120); return; }
            const target = safeGmGet('wt_active_flight_target', null);
            if (!target) {
                el.innerHTML = '<div style="text-align:center; color:#888; padding:10px 4px; font-size:0.85em;">Nothing selected yet - pick a trip above.</div>';
                el.title = '';
                return;
            }
            // Dashboard-pushed targets write `code`; auto-picked ones used
            // to write `country` instead - normalized to `code` below (see
            // applyAutoFlightCandidate) but tolerate either here in case a
            // stale value from before that fix is still sitting in storage.
            const code = target.code || target.country;
            const countryName = FLIGHT_COUNTRY_NAMES[code] || (code || '').toUpperCase();
            const showFlagImg = !isTornPDA() && FLIGHT_FLAG_ISO[code];
            const flagImgHtml = showFlagImg
                ? `<img id="wt-flight-flag-img" src="https://flagcdn.com/w40/${FLIGHT_FLAG_ISO[code]}.png" draggable="false" style="width:20px; border-radius:2px; flex-shrink:0;">`
                : '';
            const flagBadgeHtml = `<span id="wt-flight-flag-badge" style="font-size:0.62em; font-weight:bold; letter-spacing:0.5px; background:#252525; border:1px solid #444; color:#00e5ff; border-radius:3px; padding:2px 4px; flex-shrink:0; ${showFlagImg ? 'display:none;' : ''}">${(code || '??').toUpperCase()}</span>`;
            const flagHtml = flagImgHtml + flagBadgeHtml;
            // 'auto' targets are now a whole BUNDLED trip (items: [...]),
            // not one itemId/itemName/profit - everything else (dashboard
            // push, flight-detected, abroad) is still single-item and
            // unchanged. Shown as "N items" + total profit here; the full
            // per-item breakdown lives in the Flights panel's list view.
            const isBundle = target.source === 'auto' && Array.isArray(target.items);
            const bundleItemCount = isBundle ? target.items.length : 0;
            const itemImgHtml = isBundle
                ? `<span style="font-size:1.1em;">🧳</span>`
                : (target.itemId ? `<img src="https://www.torn.com/images/items/${target.itemId}/medium.png" draggable="false" style="width:28px; height:28px; object-fit:contain; flex-shrink:0;">` : '<span style="font-size:1.1em;">✈️</span>');
            const itemLabelText = isBundle ? `${bundleItemCount} item${bundleItemCount === 1 ? '' : 's'}` : (target.itemName || 'Item');
            const profitValue = isBundle ? target.totalProfit : target.profit;
            // A flight-detected target means you're already in the air -
            // there's no "time until launch" left to show, what matters
            // now is time until LANDING. Every other source (dashboard
            // push, auto-pick) is still pre-flight, counting down to
            // launchMs same as before.
            const isInFlight = target.source === 'flight-detected';
            const isAbroadView = target.source === 'abroad';
            const remainingMs = (isInFlight ? target.landMs : target.launchMs) - Date.now();
            // In-flight targets show live stock left instead of a countdown -
            // Torn's own in-flight timer already covers time-to-landing, and
            // it doesn't line up with our locally-computed remainingMs closely
            // enough to be trustworthy next to it. Stock count has no such
            // clock-sync problem. Alternates every few seconds with an
            // estimated quantity AT landing (expectedQty, from the server's
            // linear-depletion model over stock_history's own observed
            // peak) when that estimate is available - falls back to just
            // the live current number on repeat if it isn't (e.g. no
            // history yet for a brand new item/country pairing). Same teal
            // the countdown itself used (formatFlightCountdown's normal,
            // non-urgent color) rather than a green/red stock-level color,
            // to match the rest of the widget's look.
            const showExpected = isInFlight && target.expectedQty != null && Math.floor(Date.now() / 4000) % 2 === 1;
            const abroadRestockMs = target.restockAt ? target.restockAt - Date.now() : null;
            const { text: countdownText, color: countdownColor } = isAbroadView
                ? (target.available
                    ? { text: `Stock: ${target.stockQty ?? '?'}`, color: '#00e5ff' }
                    : { text: abroadRestockMs != null ? `Restock: ${formatRestockIn(abroadRestockMs)}` : 'Sold out', color: '#FF9800' })
                : isInFlight
                    ? { text: showExpected ? `Land: ~${target.expectedQty}` : `Stock: ${target.stockQty ?? '?'}`, color: '#00e5ff' }
                    : formatFlightCountdown(remainingMs);
            const profitHtml = (profitValue != null)
                ? `<div style="font-size:0.72em; color:#4CAF50; font-weight:bold;">+$${Math.round(profitValue).toLocaleString()} est.</div>`
                : '';
            // Cycling picks from the cross-country ranking, which makes
            // no sense once you're already committed to one destination
            // mid-flight - hidden for this source rather than offering an
            // action that would just replace it with an unrelated country.
            const cycleBtnHtml = isInFlight ? '' : `<button id="wt-flight-cycle-btn" title="Try a different item" style="width:20px; height:20px; line-height:1; padding:0; flex-shrink:0; background:#252525; border:1px solid #444; color:#00e5ff; border-radius:4px; font-size:0.95em; font-weight:bold; cursor:pointer;">+</button>`;
            // Clicking anywhere else on an in-flight target now cycles
            // items instead of dismissing - the only way left to close the
            // card mid-flight.
            const closeBtnHtml = `<span id="wt-flight-close-btn" title="Hide" style="width:20px; height:20px; display:flex; align-items:center; justify-content:center; font-size:1.1em; line-height:1; color:#999; cursor:pointer; flex-shrink:0;">&times;</span>`;
            el.style.cssText = 'display:flex; flex-direction:column; gap:5px; background:#1a1c21; border:1px solid #333; border-radius:6px; padding:8px 10px;';
            el.innerHTML = `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">
                    <div style="display:flex; align-items:center; gap:6px; overflow:hidden;">${flagHtml}<span style="font-size:0.85em; color:#ddd; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${countryName}</span></div>
                    ${closeBtnHtml}
                </div>
                <div style="display:flex; align-items:center; gap:6px;">
                    ${itemImgHtml}
                    <span style="font-size:0.85em; color:#ddd; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${itemLabelText}</span>
                </div>
                ${profitHtml}
                <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">
                    <div style="display:flex; align-items:baseline; gap:4px; overflow:hidden;">
                        <span style="font-size:1.15em; font-weight:bold; color:${countdownColor}; font-family:monospace; white-space:nowrap;">${countdownText}</span>
                        ${(isInFlight || isAbroadView) ? '' : `<span style="font-size:0.65em; color:${countdownColor}; white-space:nowrap;">&gt; Takeoff</span>`}
                    </div>
                    ${cycleBtnHtml}
                </div>
            `;
            el.title = isAbroadView
                ? (target.itemName || 'Flight target') + (target.available ? ' - in stock: ' + (target.stockQty ?? '?') : ' - restocks in ' + (abroadRestockMs != null ? formatRestockIn(abroadRestockMs) : 'unknown')) + '. Click + to try another item.'
                : isInFlight
                ? (target.itemName || 'Flight target') + ' - stock: ' + (target.stockQty ?? '?') + (target.expectedQty != null ? `, ~${target.expectedQty} expected on landing` : '') + '. Click + to try another item.'
                : isBundle
                ? target.items.map(i => `${i.itemName} x${i.qty}${i.direction === 'sell' ? ' (sell)' : ''}`).join(', ') + ' - launch ' + (remainingMs <= 0 ? 'now' : 'in ' + countdownText) + '.'
                : (target.itemName || 'Flight target') + ' - launch ' + (remainingMs <= 0 ? 'now' : 'in ' + countdownText) + '.';
            // Recreated every render (innerHTML replaces it each tick), so
            // this has to be rewired every time rather than once at creation.
            const flagImgEl = document.getElementById('wt-flight-flag-img');
            if (flagImgEl) {
                flagImgEl.addEventListener('error', () => {
                    flagImgEl.style.display = 'none';
                    const badge = document.getElementById('wt-flight-flag-badge');
                    if (badge) badge.style.display = 'inline-block';
                });
            }
            const cycleBtn = document.getElementById('wt-flight-cycle-btn');
            if (cycleBtn) {
                cycleBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    cycleCurrentFlightView();
                });
            }
            const closeBtn = document.getElementById('wt-flight-close-btn');
            if (closeBtn) {
                closeBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    dismissFlightDetectedTarget();
                });
            }
        }

        // Real-flight detection: when checkTravelStatus (further down,
        // where the actual selections=travel poll lives) finds you're
        // genuinely traveling right now, this looks up the single best
        // catchable item for that EXACT destination + landing time and
        // shows it automatically - no click needed, unlike the idle-state
        // auto-pick, since there's nothing to choose here, just something
        // worth knowing about where you're already headed. Won't override
        // an explicit dashboard-pushed target (source: 'dashboard') -
        // that's a deliberate choice you made, not something this should
        // silently replace.
        let flightDetectRequestInFlight = false;
        let flightDetectFetchedForLandAtMs = null;
        let dismissedFlightDetectLandAtMs = null;
        // Full ranked list of catchable items for the CURRENT trip (not
        // just the single best one) - lets a click cycle through the rest
        // of them without a round trip per click, same idea as
        // flightAutoCandidates below but scoped to this one destination/
        // landing time rather than the cross-country ranking. Re-derived
        // from scratch on every genuinely new trip; refreshFlightDetectStock
        // below refreshes quantities on this same list periodically without
        // touching which item/index is currently selected.
        let flightDetectCandidates = [];
        let flightDetectCandidateIndex = 0;
        let flightDetectCode = null;
        let flightDetectLastStockRefresh = 0;
        // Matches the server's own YATA_SYNC_INTERVAL_MS - polling our
        // backend faster than its underlying stock data actually changes
        // would just re-show the same numbers.
        const FLIGHT_DETECT_STOCK_REFRESH_MS = 60000;
        function applyFlightDetectCandidate(idx, source = 'flight-detected') {
            const c = flightDetectCandidates[idx];
            if (!c) return;
            flightDetectCandidateIndex = idx;
            safeGmSet('wt_active_flight_target', {
                source,
                code: flightDetectCode,
                itemId: c.itemId,
                itemName: c.itemName,
                profit: c.roi || null,
                stockQty: c.quantity,
                expectedQty: (c.expectedQty != null) ? c.expectedQty : null,
                available: c.available ?? null,
                restockAt: c.restockAt ?? null,
                landMs: travelLandAtMs,
                ts: Date.now()
            });
            renderFlightSelectedCard();
            wtRefreshFlightsPanelIfOpen();
        }
        // Called by the card's close (x) button - remembers the dismissal
        // so it doesn't just pop back on the next travel poll for this
        // same trip.
        function dismissFlightDetectedTarget() {
            dismissedFlightDetectLandAtMs = travelLandAtMs;
            safeGmSet('wt_active_flight_target', null);
            renderFlightSelectedCard();
        }
        function updateFlightWidgetForTravel() {
            const current = safeGmGet('wt_active_flight_target', null);
            if (travelLandAtMs === null || !travelDestination) {
                // Trip's over (or never started) - clear it, but only if
                // THIS mechanism is what set it. A dashboard push or a
                // manually-cycled pick should survive landing, same as
                // they always have.
                if (current && current.source === 'flight-detected') {
                    safeGmSet('wt_active_flight_target', null);
                    renderFlightSelectedCard();
                }
                flightDetectFetchedForLandAtMs = null;
                dismissedFlightDetectLandAtMs = null;
                flightDetectCandidates = [];
                flightDetectCandidateIndex = 0;
                flightDetectLastStockRefresh = 0;
                return;
            }
            if (current && current.source === 'dashboard') return;
            if (dismissedFlightDetectLandAtMs === travelLandAtMs) return;
            // Only re-fetch on a genuinely new trip (a different landing
            // time) - the destination/landing time barely move between
            // polls once a flight's confirmed, so there's nothing new to
            // ask for most of the time this runs.
            if (flightDetectFetchedForLandAtMs === travelLandAtMs) return;
            if (flightDetectRequestInFlight) return;
            flightDetectRequestInFlight = true;
            flightDetectFetchedForLandAtMs = travelLandAtMs;
            GM_xmlhttpRequest({
                method: 'GET',
                url: `${WARTORN_HOST}/api/public/landing-pick?country=${encodeURIComponent(travelDestination)}&landAtMs=${travelLandAtMs}`,
                headers: { 'x-wartorn-key': userApiKey, 'x-wartorn-companion-version': COMPANION_VERSION },
                timeout: 8000,
                onload: (res) => {
                    flightDetectRequestInFlight = false;
                    if (res.status === 401) { wtHandleUnauthorized(); return; }
                    let data = null;
                    try { data = JSON.parse(res.responseText); } catch (e) {}
                    if (!data || !data.item || !data.code) return;
                    flightDetectCode = data.code;
                    flightDetectCandidates = data.items && data.items.length ? data.items : [data.item];
                    flightDetectLastStockRefresh = Date.now();
                    applyFlightDetectCandidate(0);
                },
                onerror: () => { flightDetectRequestInFlight = false; },
                ontimeout: () => { flightDetectRequestInFlight = false; }
            });
        }
        // Re-polls landing-pick periodically for as long as a
        // flight-detected target is on screen, so the stock number keeps
        // catching up to the server's own YATA sync instead of freezing at
        // whatever it read the moment the flight was first detected.
        // Deliberately tries to keep showing the SAME item across a
        // refresh (matched back up by itemId) - only its quantity should
        // visibly change here, not which item is displayed; that's still
        // only ever a click away.
        function refreshFlightDetectStock() {
            const current = safeGmGet('wt_active_flight_target', null);
            if (!current) return;
            const isAbroadView = current.source === 'abroad';
            if (!isAbroadView && current.source !== 'flight-detected') return;
            if (isAbroadView ? !currentAbroadDestination : (travelLandAtMs === null || !travelDestination)) return;
            if (Date.now() - flightDetectLastStockRefresh < FLIGHT_DETECT_STOCK_REFRESH_MS) return;
            if (flightDetectRequestInFlight) return;
            flightDetectRequestInFlight = true;
            flightDetectLastStockRefresh = Date.now();
            const refreshUrl = isAbroadView
                ? `${WARTORN_HOST}/api/public/abroad-stock?country=${encodeURIComponent(currentAbroadDestination)}`
                : `${WARTORN_HOST}/api/public/landing-pick?country=${encodeURIComponent(travelDestination)}&landAtMs=${travelLandAtMs}`;
            GM_xmlhttpRequest({
                method: 'GET',
                url: refreshUrl,
                headers: { 'x-wartorn-key': userApiKey, 'x-wartorn-companion-version': COMPANION_VERSION },
                timeout: 8000,
                onload: (res) => {
                    flightDetectRequestInFlight = false;
                    if (res.status === 401) { wtHandleUnauthorized(); return; }
                    let data = null;
                    try { data = JSON.parse(res.responseText); } catch (e) {}
                    if (!data || !data.code) return;
                    flightDetectCode = data.code;
                    flightDetectCandidates = data.items || (data.item ? [data.item] : []);
                    if (!flightDetectCandidates.length) {
                        // Nothing catchable here any more - clear rather
                        // than keep showing a stale/wrong quantity.
                        safeGmSet('wt_active_flight_target', null);
                        renderFlightSelectedCard();
                        return;
                    }
                    const stillShowing = safeGmGet('wt_active_flight_target', null);
                    const keepIdx = stillShowing ? flightDetectCandidates.findIndex(c => c.itemId === stillShowing.itemId) : -1;
                    applyFlightDetectCandidate(keepIdx >= 0 ? keepIdx : 0, isAbroadView ? 'abroad' : 'flight-detected');
                },
                onerror: () => { flightDetectRequestInFlight = false; },
                ontimeout: () => { flightDetectRequestInFlight = false; }
            });
        }
        setInterval(refreshFlightDetectStock, 15000);

        // Set by checkTravelStatus whenever you're genuinely standing in a
        // foreign country (not traveling, destination isn't home) - lets
        // the Flights panel and the card's own "+" button know there's an
        // abroad-style lookup to run on demand. Nothing here fetches or
        // shows anything by itself; it only activates on a real click or
        // panel open now, even while
        // flying or freshly landed (see fetchAbroadStockNow below).
        let currentAbroadDestination = null;
        let abroadFetchRequestInFlight = false;
        function fetchAbroadStockNow(destination) {
            if (!destination || abroadFetchRequestInFlight) return;
            abroadFetchRequestInFlight = true;
            GM_xmlhttpRequest({
                method: 'GET',
                url: `${WARTORN_HOST}/api/public/abroad-stock?country=${encodeURIComponent(destination)}`,
                headers: { 'x-wartorn-key': userApiKey, 'x-wartorn-companion-version': COMPANION_VERSION },
                timeout: 8000,
                onload: (res) => {
                    abroadFetchRequestInFlight = false;
                    if (res.status === 401) { wtHandleUnauthorized(); return; }
                    let data = null;
                    try { data = JSON.parse(res.responseText); } catch (e) {}
                    if (!data || !data.code) return;
                    if (!data.items || !data.items.length) {
                        safeGmSet('wt_active_flight_target', null);
                        renderFlightSelectedCard();
                        return;
                    }
                    flightDetectCode = data.code;
                    flightDetectCandidates = data.items;
                    flightDetectCandidateIndex = 0;
                    flightDetectLastStockRefresh = Date.now();
                    applyFlightDetectCandidate(0, 'abroad');
                },
                onerror: () => { abroadFetchRequestInFlight = false; },
                ontimeout: () => { abroadFetchRequestInFlight = false; }
            });
        }

        // Cached briefly rather than re-fetched on every idle click - the
        // ranking itself only changes as often as restocks do, not every
        // second. Each candidate is now a whole BUNDLED trip (1+ items,
        // buy- or sell-abroad, ranked using this player's real Flight
        // Planner settings) rather than a single item on generic defaults -
        // see /api/public/top-flight-bundles (backend/server.js).
        let flightAutoCandidates = null;
        let flightAutoCandidatesFetchedAt = 0;
        function applyAutoFlightCandidate() {
            if (!flightAutoCandidates || !flightAutoCandidates.length) return;
            const idx = safeGmGet('wt_flight_cycle_index', 0) % flightAutoCandidates.length;
            const b = flightAutoCandidates[idx];
            safeGmSet('wt_flight_cycle_index', (idx + 1) % flightAutoCandidates.length);
            safeGmSet('wt_active_flight_target', {
                source: 'auto', code: b.code, items: b.items, totalProfit: b.totalProfit,
                launchMs: b.launchMs, landMs: b.landMs, ts: Date.now()
            });
            renderFlightSelectedCard();
            wtRefreshFlightsPanelIfOpen();
        }
        // Populates flightAutoCandidates WITHOUT touching the active
        // floating-widget target - shared by cycleFlightCandidate below
        // (which does then apply one) and the Flights panel's own list
        // view (which only wants to BROWSE candidates, not silently change
        // what the widget is currently showing just by being opened).
        function ensureFlightAutoCandidates(onDone) {
            const useCache = flightAutoCandidates && (Date.now() - flightAutoCandidatesFetchedAt) < 10 * 60 * 1000;
            if (useCache) { if (onDone) onDone(); return; }
            GM_xmlhttpRequest({
                method: 'GET',
                url: `${WARTORN_HOST}/api/public/top-flight-bundles`,
                headers: { 'x-wartorn-key': userApiKey, 'x-wartorn-companion-version': COMPANION_VERSION },
                timeout: 8000,
                onload: (res) => {
                    if (res.status === 401) { wtHandleUnauthorized(); return; }
                    let data = null;
                    try { data = JSON.parse(res.responseText); } catch (e) {}
                    flightAutoCandidates = (data && data.bundles) || [];
                    flightAutoCandidatesFetchedAt = Date.now();
                    if (onDone) onDone();
                },
                onerror: () => { if (onDone) onDone(); },
                ontimeout: () => { if (onDone) onDone(); }
            });
        }
        // Shared by the idle-click auto-pick and the expanded card's "+"
        // cycle button - ensures a (possibly cached) ranking is loaded,
        // then advances to the next candidate in it.
        function cycleFlightCandidate() {
            ensureFlightAutoCandidates(() => applyAutoFlightCandidate());
        }
        // What the flight button shows depends only on where you are right now:
        // recommendations while in Torn or flying home, predicted landing stock
        // while flying out, and live stock with restock timers once abroad.
        function flightStateMode() {
            if (travelLandAtMs !== null && travelDestination) return 'predicted';
            if (currentAbroadDestination) return 'abroad';
            return 'recommend';
        }
        // Shared by the card's own "+" cycle button and the panel's list
        // rows below. In predicted/abroad mode this just steps to the next
        // already-fetched candidate for the current trip/stop; otherwise
        // it's the cross-country recommend-mode cycle.
        function cycleCurrentFlightView() {
            const current = safeGmGet('wt_active_flight_target', null);
            if (current && (current.source === 'flight-detected' || current.source === 'abroad')) {
                if (flightDetectCandidates.length > 1) {
                    applyFlightDetectCandidate((flightDetectCandidateIndex + 1) % flightDetectCandidates.length, current.source);
                }
                return;
            }
            cycleFlightCandidate();
        }

        // --- FLIGHTS PANEL: a browsable list of trips, with whichever one
        // is currently selected pinned as a card at the bottom (see
        // renderFlightSelectedCard, above). Mirrors whichever mode
        // flightStateMode() reports right now - recommend shows the full
        // top-flight-bundles ranking, predicted/abroad show the same
        // flightDetectCandidates array the selected card's own "+" button
        // already cycles through one at a time. Opening this panel never
        // silently changes the selection in recommend mode
        // (ensureFlightAutoCandidates only fetches, never applies) - but in
        // predicted/abroad mode it CAN trigger the same on-demand fetch a
        // direct "+" click would, since nothing auto-fetches those
        // otherwise (see the "button never auto-populates" note on
        // checkTravelStatus above) and there'd otherwise be nothing here
        // to show at all.
        //
        // Only the selected card at the bottom (renderFlightSelectedCard)
        // gets its own dedicated 1s tick (started below, stored on this
        // window's own tickTimer slot so closePanelWindow's existing
        // stopWindowTick cleans it up automatically) - the list above it
        // is deliberately NOT part of PANEL_DEFS's generic ticking
        // (ticking:false), since re-running this whole function every
        // second would re-fetch/redraw the full list just to keep a
        // countdown moving.
        function wtRefreshFlightsPanelIfOpen() {
            if (!openWindows.has('flights')) return;
            // Only the selection changed, not the underlying list - redraw
            // just the card, not the whole panel.
            renderFlightSelectedCard();
            // EXCEPT in predicted/abroad mode, this is also exactly what
            // fires once the landing-pick/abroad-stock fetch resolves (see
            // applyFlightDetectCandidate) - the only thing that ever turns
            // the list out of renderFlightsPanel's initial "Loading live
            // stock..." placeholder for those two modes. Without this, the
            // list stayed stuck on that placeholder forever once opened
            // before the fetch resolved - closing and reopening the panel
            // was the only way to see it, since THAT re-render finds
            // flightDetectCandidates already populated and skips the
            // loading branch entirely. Recommend mode's list is populated
            // by ensureFlightAutoCandidates's own onDone instead, so it's
            // deliberately left alone here.
            const mode = flightStateMode();
            if ((mode === 'predicted' || mode === 'abroad') && flightDetectCandidates.length) {
                renderFlightsDetectList(mode);
            }
        }
        function wtFlightRowFlagHtml(code) {
            const showImg = !isTornPDA() && FLIGHT_FLAG_ISO[code];
            return showImg
                ? `<img src="https://flagcdn.com/w40/${FLIGHT_FLAG_ISO[code]}.png" draggable="false" style="width:18px; border-radius:2px; flex-shrink:0;" onerror="this.style.display='none';">`
                : `<span style="font-size:0.65em; font-weight:bold; background:#252525; border:1px solid #444; color:#00e5ff; border-radius:3px; padding:1px 4px; flex-shrink:0;">${(code || '??').toUpperCase()}</span>`;
        }
        // --- MAX CASH OVERRIDE ---
        // Mirrors the dashboard's own "Max Cash / Trip" box (ftSettingsBar
        // in flight-testing.js) through the same backend field
        // (flight_planner_settings.maxCash, GET/POST /api/companion/
        // flight-settings - a companion-mirrored pair of the dashboard's
        // own /api/flight-settings, same requireAuth/requireCompanionAuth
        // dual-mount convention every other route here follows) - typing a
        // number on EITHER side sets the same value the other side reads,
        // same as the two sides already share hidden-items. Blank means
        // "auto": /api/public/top-flight-bundles always re-reads the live
        // wallet balance for that case rather than trusting a stored
        // number that can go stale the moment you spend or earn cash.
        // Same shorthand parsing as the dashboard's own ftParseMoney
        // (flight-testing.js) - "42k", "23.4m" etc - so a value typed on
        // either side reads back the same way on the other.
        function wtParseMoneyInput(str) {
            const t = String(str).trim().toLowerCase().replace(/[$,\s_]/g, '');
            if (t === '') return null;
            const m = t.match(/^(\d+(\.\d+)?)([kmbt])?$/);
            if (!m) return undefined;
            const mult = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[m[3]] || 1;
            return Math.round(parseFloat(m[1]) * mult);
        }
        function wtFormatMoneyInput(n) { return (n == null) ? '' : n.toLocaleString(); }
        function wtLoadFlightMaxCashBox() {
            GM_xmlhttpRequest({
                method: 'GET',
                url: `${WARTORN_HOST}/api/companion/flight-settings`,
                headers: { 'x-wartorn-key': userApiKey, 'x-wartorn-companion-version': COMPANION_VERSION },
                timeout: 8000,
                onload: (res) => {
                    if (res.status === 401) { wtHandleUnauthorized(); return; }
                    let data = null;
                    try { data = JSON.parse(res.responseText); } catch (e) {}
                    const el = document.getElementById('wt-flight-maxcash-input');
                    if (!el) return;
                    const maxCash = (data && data.settings && data.settings.maxCash != null) ? data.settings.maxCash : null;
                    el.value = wtFormatMoneyInput(maxCash);
                },
                onerror: () => {},
                ontimeout: () => {}
            });
        }
        function wtSaveFlightMaxCash(inputEl) {
            const parsed = wtParseMoneyInput(inputEl.value);
            if (parsed === undefined) { inputEl.style.borderColor = '#f44336'; return; }
            inputEl.style.borderColor = '#444';
            inputEl.value = wtFormatMoneyInput(parsed);
            GM_xmlhttpRequest({
                method: 'POST',
                url: `${WARTORN_HOST}/api/companion/flight-settings`,
                headers: { 'x-wartorn-key': userApiKey, 'x-wartorn-companion-version': COMPANION_VERSION, 'Content-Type': 'application/json' },
                data: JSON.stringify({ maxCash: parsed }),
                timeout: 8000,
                onload: (res) => {
                    if (res.status === 401) { wtHandleUnauthorized(); return; }
                    // The new cap can change which bundle wins - force a
                    // fresh fetch rather than serve the stale 10-minute
                    // recommend-mode cache (see ensureFlightAutoCandidates).
                    flightAutoCandidates = null;
                    const listEl = document.getElementById('wt-flight-list-container');
                    if (listEl && flightStateMode() === 'recommend') {
                        listEl.innerHTML = '<div style="text-align:center; color:#888; padding:20px;">Loading...</div>';
                        ensureFlightAutoCandidates(() => renderFlightsBundleList());
                    }
                },
                onerror: () => {},
                ontimeout: () => {}
            });
        }
        function wtWireFlightMaxCashInput() {
            const el = document.getElementById('wt-flight-maxcash-input');
            if (!el) return;
            wtLoadFlightMaxCashBox();
            el.addEventListener('change', () => wtSaveFlightMaxCash(el));
        }
        async function renderFlightsPanel() {
            const body = document.getElementById('wt-panel-body-flights');
            if (!body) return;
            body.innerHTML = `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px; padding:6px 8px; background:#1a1c21; border:1px solid #333; border-radius:6px;">
                    <label for="wt-flight-maxcash-input" style="font-size:0.7em; color:#888; text-transform:uppercase; letter-spacing:0.5px; flex-shrink:0;" title="Caps how much a trip is allowed to cost. Same setting as the dashboard's Max Cash / Trip box - changing it here changes it there too.">Max Cash / Trip</label>
                    <input id="wt-flight-maxcash-input" type="text" placeholder="Auto (wallet)" style="width:100px; background:#222; color:#FF9800; border:1px solid #444; padding:3px 6px; border-radius:3px; font-size:0.8em; text-align:right;">
                </div>
                <div id="wt-flight-list-container"><div style="text-align:center; color:#888; padding:20px;">Loading...</div></div>
                <div style="margin-top:10px; padding-top:8px; border-top:1px solid #333;">
                    <div style="font-size:0.7em; color:#888; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:5px;">Currently Selected</div>
                    <div id="wt-flight-selected-card"></div>
                </div>
            `;
            wtWireFlightMaxCashInput();
            renderFlightSelectedCard();
            const w = openWindows.get('flights');
            if (w && !w.tickTimer) w.tickTimer = setInterval(renderFlightSelectedCard, 1000);
            const mode = flightStateMode();
            if (mode === 'recommend') {
                ensureFlightAutoCandidates(() => renderFlightsBundleList());
                return;
            }
            // predicted/abroad - trigger the same on-demand fetch a direct
            // "+" click would if nothing's loaded for this trip/stop yet.
            if (!flightDetectCandidates.length) {
                const listEl = document.getElementById('wt-flight-list-container');
                if (listEl) listEl.innerHTML = '<div style="text-align:center; color:#888; padding:20px;">Loading live stock...</div>';
                if (mode === 'predicted') updateFlightWidgetForTravel();
                else fetchAbroadStockNow(currentAbroadDestination);
                return;
            }
            renderFlightsDetectList(mode);
        }
        function renderFlightsBundleList() {
            const body = document.getElementById('wt-flight-list-container');
            if (!body) return;
            if (!flightAutoCandidates || !flightAutoCandidates.length) {
                body.innerHTML = '<div style="text-align:center; color:#888; padding:20px;">No profitable trips found right now.</div>';
                return;
            }
            body.innerHTML = flightAutoCandidates.map((b, idx) => {
                const chipsHtml = b.items.map(i =>
                    `<span style="display:inline-flex; align-items:center; gap:3px; background:#1a1c21; border:1px solid #333; border-radius:3px; padding:2px 5px; font-size:0.78em; color:#ccc; margin:2px 3px 0 0;">
                        ${i.direction === 'sell' ? '<span style="color:#FF9800;" title="Sell abroad">🔄</span>' : ''}${i.itemName} ×${i.qty}
                    </span>`
                ).join('');
                const nowBadge = b.isCatchableNow
                    ? `<span style="color:#4CAF50; font-size:0.68em; font-weight:bold; text-transform:uppercase;">Now</span>`
                    : `<span style="color:#FF9800; font-size:0.68em;" title="Best option requires waiting on a predicted restock">Wait</span>`;
                return `<div class="wt-flight-bundle-row" data-idx="${idx}" style="background:#1a1c21; border:1px solid #333; border-radius:6px; padding:8px; margin-bottom:8px; cursor:pointer;">
                    <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">
                        <div style="display:flex; align-items:center; gap:6px;">${wtFlightRowFlagHtml(b.code)}<span style="color:#ddd; font-weight:bold;">${b.countryName}</span>${nowBadge}</div>
                        <span style="color:#4CAF50; font-weight:bold;">+$${Math.round(b.totalProfit).toLocaleString()}</span>
                    </div>
                    <div style="display:flex; flex-wrap:wrap; margin-top:4px;">${chipsHtml}</div>
                </div>`;
            }).join('');
            body.querySelectorAll('.wt-flight-bundle-row').forEach(row => {
                row.addEventListener('click', () => {
                    safeGmSet('wt_flight_cycle_index', parseInt(row.dataset.idx, 10));
                    applyAutoFlightCandidate();
                });
            });
        }
        function renderFlightsDetectList(mode) {
            const body = document.getElementById('wt-flight-list-container');
            if (!body) return;
            body.innerHTML = flightDetectCandidates.map((c, idx) => {
                const stockLine = c.available
                    ? `<span style="color:#00e5ff;">Stock: ${c.quantity ?? '?'}</span>`
                    : `<span style="color:#FF9800;">${c.restockAt ? 'Restock: ' + formatRestockIn(c.restockAt - Date.now()) : 'Sold out'}</span>`;
                return `<div class="wt-flight-detect-row" data-idx="${idx}" style="display:flex; align-items:center; justify-content:space-between; gap:8px; background:#1a1c21; border:1px solid #333; border-radius:6px; padding:8px; margin-bottom:6px; cursor:pointer;">
                    <div style="display:flex; align-items:center; gap:8px; overflow:hidden;">
                        <img src="https://www.torn.com/images/items/${c.itemId}/medium.png" draggable="false" style="width:24px; height:24px; object-fit:contain; flex-shrink:0;">
                        <span style="color:#ddd; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${c.itemName}</span>
                    </div>
                    <div style="display:flex; flex-direction:column; align-items:flex-end; flex-shrink:0; font-size:0.85em;">
                        ${c.roi != null ? `<span style="color:#4CAF50; font-weight:bold;">+$${Math.round(c.roi).toLocaleString()}</span>` : ''}
                        ${stockLine}
                    </div>
                </div>`;
            }).join('');
            body.querySelectorAll('.wt-flight-detect-row').forEach(row => {
                row.addEventListener('click', () => {
                    applyFlightDetectCandidate(parseInt(row.dataset.idx, 10), mode === 'predicted' ? 'flight-detected' : 'abroad');
                });
            });
        }

        // Shared by refreshButtonHighlights and the per-button hover
        // handlers below, so "unread" (chat and ocIssues both set
        // dataset.unread - see wtChatSetButtonUnread/wtUpdateOcIssuesBadge)
        // stays correct through hover in/out instead of being a one-off
        // flash that the very next mouseleave wipes back to plain grey.
        // ocIssues gets red instead of chat's green - everything else
        // (no transform, no keyframes, just a plain background/border swap
        // on the same element chat already uses successfully) is identical,
        // per explicit request to stop trying bespoke animated treatments.
        function wtUnreadColor(key) {
            return key === 'ocIssues' ? '#f44336' : '#4CAF50';
        }
        function buttonRestColor(key, btn) {
            // Chat uses Torn's own "black theme" tab gradients (its
            // --tabs-black-*-gradient custom properties, copied from a
            // live dev-tools inspection) instead of the generic
            // panel-button fill every other side button uses - gray at
            // rest/open. Confirmed live via screenshot that Torn's own
            // tabs turn a darkish green AND show the count badge when
            // unread (not just the badge alone) - matches that here too.
            if (isChatKey(key)) {
                if (openWindows.has(key)) return 'linear-gradient(180deg, #303840 0%, #4E565E 100%)';
                if (btn.dataset.unread === '1') return 'linear-gradient(180deg, #2f4a08 0%, #4e7d0a 100%)';
                return 'linear-gradient(0deg, #303840 0%, #4E565E 100%)';
            }
            if (openWindows.has(key)) return 'rgba(10,11,14,0.95)';
            if (btn.dataset.unread === '1') return key === 'ocIssues' ? 'rgba(244,67,54,0.3)' : 'rgba(76,175,80,0.25)';
            return 'rgba(21,23,28,0.9)';
        }
        function refreshButtonHighlights() {
            document.querySelectorAll('.wt-side-btn').forEach(b => {
                const isOpen = openWindows.has(b.dataset.key);
                b.style.background = buttonRestColor(b.dataset.key, b);
                b.style.borderColor = (!isOpen && b.dataset.unread === '1') ? wtUnreadColor(b.dataset.key) : '#3a3f4b';
                b.style.opacity = isOpen ? '1' : '0.85';
            });
        }

        // Which windows were open persists across Torn's full-page
        // navigations too, not just each window's own position/size - so
        // reopening the same set on every fresh load is a deliberate
        // reversal of this feature's original "always start with nothing
        // open" behavior, not an oversight.
        function persistOpenWindowKeys() {
            safeGmSet('wt_open_windows', Array.from(openWindows.keys()));
        }

        function closePanelWindow(key) {
            stopWindowTick(key);
            const w = openWindows.get(key);
            if (w && w.el) w.el.remove();
            openWindows.delete(key);
            persistOpenWindowKeys();
            refreshButtonHighlights();
            // Belt-and-suspenders: renderChatPanel already detects a fresh
            // open by checking whether #wt-chat-list still exists (gone
            // the instant w.el.remove() above runs), so this isn't load-
            // bearing - but resetting explicitly here means there's no
            // way a stale id could ever survive into a future reopen.
            // The typing poll (see wtChatStartTypingPoll) only runs while
            // that channel's panel is open - its own tick already checks
            // openWindows.has(panelKey) and self-stops, but closing it
            // here too means there's no gap between the window closing and
            // that check next firing.
            if (isChatKey(key)) {
                const channelKey = wtChatKeyChannel(key);
                wtChatStateFor(channelKey).renderedMaxTs = 0;
                wtChatStopTypingPoll(channelKey);
            }
        }
        // Used by the edge-cluster collapse toggle below, which used to
        // close the one single panel - now needs to close every open
        // window, not just one.
        function closeAllPanelWindows() {
            Array.from(openWindows.keys()).forEach(closePanelWindow);
        }

        // Bumps a shared, ever-increasing counter so clicking any open
        // window (even one buried behind others) raises it above the rest
        // without needing to renumber every other window's z-index.
        function bringWindowToFront(key) {
            const w = openWindows.get(key);
            if (!w || !w.el) return;
            topZIndex += 1;
            w.el.style.zIndex = topZIndex;
        }

        // Re-clamp (not re-center) every open window on resize, same
        // reasoning as clampCompanionAnchor's own resize handling above -
        // shrinking the browser window can't strand a dragged window
        // somewhere off-screen and unreachable. Registered here (not
        // folded into applyCompanionAnchor itself) since openWindows only
        // exists once this module has loaded, well after
        // applyCompanionAnchor's own resize listener is already wired up
        // near the top of the script.
        function clampAllWindowPositions() {
            const maxTop = Math.max(0, window.innerHeight - 60);
            const maxLeft = Math.max(0, window.innerWidth - 60);
            openWindows.forEach((w) => {
                if (!w.el) return;
                const top = parseInt(w.el.style.top, 10) || 0;
                const left = parseInt(w.el.style.left, 10) || 0;
                w.el.style.top = Math.min(Math.max(0, top), maxTop) + 'px';
                w.el.style.left = Math.min(Math.max(0, left), maxLeft) + 'px';
            });
        }
        window.addEventListener('resize', clampAllWindowPositions);

        // Pointer Events (not the ghost logo's mouse-only drag, see
        // injectGhostLogo above) so mouse, touch, and pen both go through
        // one code path - the companion also runs inside TornPDA's mobile
        // webview, where real touch dragging matters. Both drag (title
        // bar) and resize (bottom-right corner handle) persist the full
        // {top, left, width, height} together, since a resize needs to
        // remember its new size the same way a drag needs to remember its
        // new position - see openPanelWindow for how a window with saved
        // geometry skips the fresh-open default entirely.
        function makeWindowDraggable(key, winEl, titlebarEl, resizeHandleEl) {
            titlebarEl.style.touchAction = 'none';
            resizeHandleEl.style.touchAction = 'none';

            const persistGeometry = () => {
                safeGmSet('wt_window_' + key, {
                    top: parseInt(winEl.style.top, 10) || 0,
                    left: parseInt(winEl.style.left, 10) || 0,
                    width: parseInt(winEl.style.width, 10) || 320,
                    height: parseInt(winEl.style.height, 10) || 420
                });
            };

            let dragging = false;
            let dragStartX = 0, dragStartY = 0, dragStartTop = 0, dragStartLeft = 0;
            titlebarEl.addEventListener('pointerdown', (e) => {
                const w = openWindows.get(key);
                if (w && w.locked) return;
                bringWindowToFront(key);
                dragging = true;
                dragStartX = e.clientX;
                dragStartY = e.clientY;
                dragStartTop = parseInt(winEl.style.top, 10) || 0;
                dragStartLeft = parseInt(winEl.style.left, 10) || 0;
                titlebarEl.setPointerCapture(e.pointerId);
            });
            titlebarEl.addEventListener('pointermove', (e) => {
                if (!dragging) return;
                winEl.style.top = (dragStartTop + (e.clientY - dragStartY)) + 'px';
                winEl.style.left = (dragStartLeft + (e.clientX - dragStartX)) + 'px';
            });
            titlebarEl.addEventListener('pointerup', () => {
                if (!dragging) return;
                dragging = false;
                persistGeometry();
            });

            let resizing = false;
            let resizeStartX = 0, resizeStartY = 0, resizeStartWidth = 0, resizeStartHeight = 0;
            resizeHandleEl.addEventListener('pointerdown', (e) => {
                const w = openWindows.get(key);
                if (w && w.locked) return;
                bringWindowToFront(key);
                resizing = true;
                resizeStartX = e.clientX;
                resizeStartY = e.clientY;
                resizeStartWidth = parseInt(winEl.style.width, 10) || 320;
                resizeStartHeight = parseInt(winEl.style.height, 10) || 420;
                resizeHandleEl.setPointerCapture(e.pointerId);
                e.stopPropagation();
            });
            resizeHandleEl.addEventListener('pointermove', (e) => {
                if (!resizing) return;
                winEl.style.width = Math.max(200, resizeStartWidth + (e.clientX - resizeStartX)) + 'px';
                winEl.style.height = Math.max(150, resizeStartHeight + (e.clientY - resizeStartY)) + 'px';
            });
            resizeHandleEl.addEventListener('pointerup', () => {
                if (!resizing) return;
                resizing = false;
                persistGeometry();
            });
        }

        function openPanelWindow(key) {
            if (openWindows.has(key)) { bringWindowToFront(key); return; }
            const def = PANEL_DEFS[key];

            // Full geometry (position AND size) is persisted per window -
            // once a window's been dragged and/or resized even once, it
            // keeps that exact geometry on every future reopen instead of
            // falling back to the fresh-open default.
            // Chat is fixed/non-draggable/non-resizable (see below) and
            // always stacks fresh above wherever its button currently sits -
            // any geometry saved from before this behavior shipped (or from
            // a window resize/move that's no longer possible) is ignored
            // rather than pinning it to a stale spot.
            const savedGeo = isChatKey(key) ? null : safeGmGet('wt_window_' + key, null);
            const hasSavedGeo = savedGeo && typeof savedGeo.top === 'number' && typeof savedGeo.left === 'number';
            const defaultGeo = getWindowGeometryStyle(key);
            const geo = {
                top: hasSavedGeo ? savedGeo.top : defaultGeo.top,
                left: hasSavedGeo ? savedGeo.left : defaultGeo.left,
                width: (hasSavedGeo && typeof savedGeo.width === 'number') ? savedGeo.width : defaultGeo.width,
                height: (hasSavedGeo && typeof savedGeo.height === 'number') ? savedGeo.height : defaultGeo.height
            };
            const maxTop = Math.max(0, window.innerHeight - 60);
            const maxLeft = Math.max(0, window.innerWidth - 60);
            const locked = safeGmGet('wt_window_locked_' + key, false);

            // Chat is pinned above its button (not draggable) and never
            // resized, per the user's explicit ask that it "open exactly
            // like" Torn's own chat windows - no lock icon (nothing to
            // lock), no resize handle, and a minimize dash instead of a
            // close ×, matching Torn's own chat window chrome (its
            // minimize just collapses it back to the tab, same as our
            // close already does functionally).
            const isChat = isChatKey(key);
            const win = document.createElement('div');
            win.id = 'wt-window-' + key;
            win.className = 'wt-window';
            topZIndex += 1;
            win.style.cssText = `position:fixed; display:flex; flex-direction:column; top:${Math.min(Math.max(0, geo.top), maxTop)}px; left:${Math.min(Math.max(0, geo.left), maxLeft)}px; width:${geo.width}px; height:${geo.height}px; z-index:${topZIndex}; background:rgba(21,23,28,${opacitySetting}); font-size:${fontSizeSetting}px; ${getWindowChromeStyle()}`;
            win.innerHTML = `
                <div id="wt-window-titlebar-${key}" style="cursor:${isChat ? 'default' : 'move'}; flex:0 0 auto; display:flex; justify-content:space-between; align-items:center; padding:10px 12px; background:#0b0c10; border-bottom:1px solid #333;">
                    <span id="wt-window-title-${key}" style="color:#00e5ff; font-weight:bold; font-size:0.9em;">${wtChatIconHtml(def.icon)} ${wtChatEscapeHtml(def.title)}</span>
                    <span style="display:flex; align-items:center; gap:8px;">
                        ${isChat ? '' : `<span id="wt-window-lock-${key}" title="Lock this window in place" style="cursor:pointer; color:#888; font-size:1em; line-height:1;">${locked ? '🔒' : '🔓'}</span>`}
                        <span id="wt-window-close-${key}" title="${isChat ? 'Minimize' : 'Close'}" style="cursor:pointer; color:#888; font-size:1.2em; line-height:1; padding:0 4px;">${isChat ? '&minus;' : '&times;'}</span>
                    </span>
                </div>
                ${isChat
                    ? `<div id="wt-panel-body-${key}" class="wt-window-body" style="flex:1 1 auto; display:flex; flex-direction:column; overflow:hidden; font-size:0.85em;">
                        <div id="wt-chat-pda-tabs-${key}" style="display:none; flex:0 0 auto; gap:4px; padding:6px 8px; background:#0b0c10; border-bottom:1px solid #222; overflow-x:auto;"></div>
                        <div id="wt-chat-scroll-${key}" style="flex:1 1 auto; overflow-y:auto; padding:10px 12px;">Loading...</div>
                       </div>`
                    : `<div id="wt-panel-body-${key}" class="wt-window-body" style="flex:1 1 auto; overflow-y:auto; padding:10px 12px; font-size:0.85em;">Loading...</div>`
                }
                ${isChat ? '' : `<div id="wt-window-resize-${key}" title="Drag to resize" style="position:absolute; right:0; bottom:0; width:16px; height:16px; cursor:nwse-resize; background:linear-gradient(135deg, transparent 50%, #3a3f4b 50%); border-radius:0 0 6px 0;"></div>`}
            `;
            document.body.appendChild(win);
            openWindows.set(key, { el: win, tickTimer: null, refreshTimer: null, locked });
            persistOpenWindowKeys();

            // Chat's real scrollable element is the nested
            // #wt-chat-scroll-${key} div (see markup above) - its own
            // #wt-panel-body-${key} wrapper is just a non-scrolling flex
            // column holding that scroll div plus the static input bar
            // below it. Every other panel still scrolls on
            // #wt-panel-body-${key} directly, same as always.
            const body = document.getElementById(isChat ? 'wt-chat-scroll-' + key : 'wt-panel-body-' + key);
            // Manually drive scrolling and stop the wheel event from
            // bubbling - Torn's own page can otherwise swallow/intercept
            // wheel events before the browser's native overflow-y:auto
            // scrolling on this injected, unrelated element gets a chance
            // to apply. A hand-rolled catch-up-to-target easing was tried
            // here first and converged too fast to actually read as smooth -
            // looked like a plain instant jump (same complaint as before,
            // just now per-notch instead of per-event). scrollBy's own
            // native smooth behavior is the browser's real scroll-physics
            // implementation, not a from-scratch approximation of it, and
            // handles a burst of wheel events (extending the animation
            // instead of restarting it) far more reliably than a hand-timed
            // easing loop would.
            // The browser's own wheel scroll is cancelled and replaced by this. Each wheel
            // event adds to a target position, and the list eases toward that target a fixed
            // fraction per frame. Fast wheel spins just move the target further, so the speed
            // stays the same however quickly the wheel turns. Programmatic scroll changes
            // (keeping position on refresh, pinning chat) stay instant.
            body.addEventListener('wheel', (e) => {
                e.stopPropagation();
                e.preventDefault();
                const unit = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? body.clientHeight : 1);
                const max = Math.max(0, body.scrollHeight - body.clientHeight);
                const base = body._wtScrollFrame ? body._wtScrollTarget : body.scrollTop;
                body._wtScrollTarget = Math.max(0, Math.min(max, base + e.deltaY * unit));
                if (body._wtScrollFrame) return;
                body._wtScrollLast = body.scrollTop;
                const step = () => {
                    // The list moved by something other than this easing (scrollbar drag,
                    // touch, keyboard), so hand control back to the browser.
                    if (Math.abs(body.scrollTop - body._wtScrollLast) > 2) { body._wtScrollFrame = null; return; }
                    const diff = body._wtScrollTarget - body.scrollTop;
                    if (Math.abs(diff) < 0.5) { body.scrollTop = body._wtScrollTarget; body._wtScrollFrame = null; return; }
                    body.scrollTop = body.scrollTop + diff * 0.2;
                    body._wtScrollLast = body.scrollTop;
                    body._wtScrollFrame = requestAnimationFrame(step);
                };
                body._wtScrollFrame = requestAnimationFrame(step);
            }, { passive: false });
            // Pressing on the list (scrollbar, touch) always ends any wheel easing right away.
            const stopWheelEasing = () => { if (body._wtScrollFrame) { cancelAnimationFrame(body._wtScrollFrame); body._wtScrollFrame = null; } };
            body.addEventListener('pointerdown', stopWheelEasing, { passive: true });
            body.addEventListener('touchstart', stopWheelEasing, { passive: true });

            const closeBtn = document.getElementById('wt-window-close-' + key);
            // Stops the close click from also being seen as the start of a
            // drag by the title bar's own pointerdown listener right below
            // it (pointerdown bubbles from this button up through its
            // parent title bar, same as any other nested element's click).
            closeBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
            closeBtn.addEventListener('click', () => closePanelWindow(key));

            if (!isChat) {
                const lockBtn = document.getElementById('wt-window-lock-' + key);
                lockBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
                lockBtn.addEventListener('click', () => {
                    const w = openWindows.get(key);
                    if (!w) return;
                    w.locked = !w.locked;
                    lockBtn.innerText = w.locked ? '🔒' : '🔓';
                    safeGmSet('wt_window_locked_' + key, w.locked);
                });
            }

            win.addEventListener('pointerdown', () => bringWindowToFront(key));
            // Chat has no titlebar drag or resize handle (see markup above) -
            // wiring makeWindowDraggable to it anyway would throw reaching
            // into a resize handle that doesn't exist.
            if (!isChat) {
                makeWindowDraggable(key, win, document.getElementById('wt-window-titlebar-' + key), document.getElementById('wt-window-resize-' + key));
            } else {
                // Static chrome (input/send/emoji/gif/discord-link), built
                // once here rather than by def.render() below - see
                // buildChatInputBar for why it has to be a non-scrolling
                // sibling of the scroll div, not inside it.
                buildChatInputBar(key, wtChatKeyChannel(key));
                if (key === 'chat') wtRenderPdaChatTabs();
            }

            refreshButtonHighlights();
            def.render();
            if (def.ticking) startWindowTick(key);
        }

        function togglePanelWindow(key) {
            if (openWindows.has(key)) closePanelWindow(key);
            else openPanelWindow(key);
        }

        function injectSidePanels() {
            if (document.getElementById('wt-side-buttons')) return;

            // Snapshot once, up front - which windows were open right
            // before this fresh page load. Reopened below once each key's
            // button/PANEL_DEFS entry actually exists (immediately for
            // the synchronous panels, later inside the whoami .then() for
            // radio, which only registers once faction membership is
            // confirmed).
            const keysToReopen = safeGmGet('wt_open_windows', []);

            // Webkit scrollbar pseudo-elements can't be set via an inline
            // style attribute - needs a real stylesheet rule. Targets the
            // shared .wt-window class (every window, not one ID) so this
            // one-time injection covers every window opened for the rest
            // of this page's lifetime, however many are ever created.
            const scrollbarStyle = document.createElement('style');
            scrollbarStyle.textContent = `
                .wt-window-body { scrollbar-width: thin; scrollbar-color: rgba(255,255,255,0.15) transparent; }
                .wt-window-body::-webkit-scrollbar { width: 6px; }
                .wt-window-body::-webkit-scrollbar-track { background: transparent; }
                .wt-window-body::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.15); border-radius: 3px; }
                .wt-window-body::-webkit-scrollbar-thumb:hover { background: rgba(255,255,255,0.3); }
                .wt-chat-emoji:hover { background: #2a2d34; }
                @keyframes wt-danger-pulse {
                    0%, 100% { filter: drop-shadow(0 0 3px rgba(244,67,54,0.9)) drop-shadow(0 0 2px rgba(244,67,54,0.9)); }
                    50% { filter: drop-shadow(0 0 16px rgba(244,67,54,1)) drop-shadow(0 0 8px rgba(244,67,54,1)); }
                }
                @keyframes wt-away-pulse {
                    0%, 100% { filter: drop-shadow(0 0 3px rgba(255,152,0,0.85)) drop-shadow(0 0 2px rgba(255,152,0,0.85)); }
                    50% { filter: drop-shadow(0 0 14px rgba(255,152,0,1)) drop-shadow(0 0 6px rgba(255,152,0,1)); }
                }
                #wt-ghost-logo img.wt-logo-danger { animation: wt-danger-pulse 1s ease-in-out infinite; }
                #wt-ghost-logo img.wt-logo-away { animation: wt-away-pulse 1.4s ease-in-out infinite; }
                /* A flight-tagged item's shop row (see highlightTaggedRows) - restock
                   notification tags set from the dashboard's Flights tab. */
                @keyframes wt-tagged-row-pulse {
                    0%, 100% { outline: 2px solid rgba(255,152,0,0.5); background: rgba(255,152,0,0.04); }
                    50% { outline: 2px solid rgba(255,152,0,1); background: rgba(255,152,0,0.12); }
                }
                .wt-tagged-row { animation: wt-tagged-row-pulse 1.2s ease-in-out infinite; border-radius: 4px; }
                /* Personal drug-addiction ("brain") badge - mirrors the
                   dashboard's own-profile addiction-warning widget, sourced
                   from the same war-status user_icons field (see
                   updateAddictionBadge). Positioned via applyCompanionAnchor's
                   place() like the logo/buttons it sits next to, rather than
                   nested inside #wt-ghost-logo - that link has overflow:hidden
                   on a tight 40x130 box (sized for the rotated logo image), so
                   a child badge pinned to its corner would get clipped. */
                #wt-addiction-badge {
                    position: fixed; width: 18px; height: 18px; z-index: 9999999;
                    background: #f44336; border-radius: 50%; display: none; align-items: center;
                    justify-content: center; font-size: 11px; line-height: 1; pointer-events: none;
                    box-shadow: 0 0 6px rgba(244,67,54,0.9);
                }
                #wt-addiction-badge.wt-addiction-active { display: flex; animation: wt-danger-pulse 1.4s ease-in-out infinite; }
                /* Chain Hits button - fires while a chain-hit coordination
                   buildup is live (see checkChainHitsActive), same red as
                   the dashboard's own buildup banner. Pulse and wiggle are
                   separate animations on the same element so they run on
                   independent timers instead of having to keep one giant
                   keyframe's percentages in sync for both effects. */
                /* Police-light strobe: paired stops with the SAME value
                   right next to each other (0%/49% both red, 50%/100% both
                   blue) so the color holds steady then snaps instantly at
                   the boundary, instead of smoothly fading between red and
                   blue like the old single-color version did. */
                @keyframes wt-chainbtn-pulse {
                    0%, 49% { background: rgba(244,67,54,0.55); border-color: #f44336; box-shadow: 0 0 20px rgba(244,67,54,1), 0 2px 8px rgba(0,0,0,0.5); }
                    50%, 100% { background: rgba(33,150,243,0.55); border-color: #2196f3; box-shadow: 0 0 20px rgba(33,150,243,1), 0 2px 8px rgba(0,0,0,0.5); }
                }
                /* scale(1.25) is repeated at every stop (not just set once
                   on the base .wt-chain-active rule) because a keyframe's
                   transform value fully replaces whatever's already there
                   each frame rather than combining with it - without it
                   here, the button would shrink back to normal size the
                   instant the wiggle animation takes over on each tick. */
                @keyframes wt-chainbtn-wiggle {
                    0%, 16% { transform: scale(1.25) rotate(0deg); }
                    22% { transform: scale(1.25) rotate(-10deg); }
                    28% { transform: scale(1.25) rotate(8deg); }
                    34% { transform: scale(1.25) rotate(-6deg); }
                    40%, 100% { transform: scale(1.25) rotate(0deg); }
                }
                .wt-side-btn.wt-chain-active {
                    animation: wt-chainbtn-pulse 0.5s linear infinite, wt-chainbtn-wiggle 2.4s ease-in-out infinite;
                }
            `;
            document.head.appendChild(scrollbarStyle);

            const wrap = document.createElement('div');
            wrap.id = 'wt-side-buttons';
            // Positioned below via applyCompanionAnchor() - directly below
            // the logo, which is 130px tall (see injectGhostLogo() above).
            const WRAP_TRANSITION = 'opacity 0.3s ease, transform 0.3s ease';
            wrap.style.cssText = `position:fixed; z-index:9999999; display:flex; flex-direction:column; gap:6px; pointer-events:none; transform-origin:top center; transition:${WRAP_TRANSITION};`;
            // These three only make sense conditionally (war: only during an
            // active war; milestone/Chain Hits: only during a 20-hits-out
            // buildup; ocIssues: Master/Helper/admin only) and each has its
            // own async check (updateWarButtonVisibility/checkChainHitsActive/
            // wtUpdateOcIssuesBadge) that runs immediately on load and flips
            // display on or off once it resolves. Previously the button was
            // built visible by default and only hidden once that check came
            // back negative - a visible flash on every page load for anyone
            // it doesn't apply to. Starting hidden here and letting the check
            // reveal it instead means it only ever appears once confirmed,
            // never flashes and disappears.
            const GATED_BUTTON_KEYS = new Set(['war', 'milestone', 'ocIssues']);
            function buildSideButton(key) {
                const def = PANEL_DEFS[key];
                const btn = document.createElement('div');
                btn.className = 'wt-side-btn';
                btn.dataset.key = key;
                btn.style.pointerEvents = 'auto';
                btn.dataset.unread = '0';
                btn.title = def.title;
                // Chat's icon is the Wartorn favicon (not the big logo image
                // used for the ghost logo elsewhere - that one's sized for a
                // 130px avatar, not a 24px tab icon) - part of making it
                // read as "the same chat, styled to match," not just another
                // generic floating panel. Falls back to the plain emoji
                // glyph on a load error (fallback host unreachable, etc.)
                // rather than showing a broken-image icon.
                if (isChatKey(key)) {
                    // Only the default channel's tab uses the Wartorn
                    // favicon (not the big logo image used for the ghost
                    // logo elsewhere - that one's sized for a 130px
                    // avatar, not a 24px tab icon) - part of making the
                    // common case read as "the same chat, styled to
                    // match," not just another generic floating panel.
                    // Every other channel shows its own flat icon glyph
                    // instead, same size/position - visually consistent
                    // with Torn's own non-favicon tabs (Company/Global).
                    // Falls back to the plain emoji glyph on a load error
                    // (fallback host unreachable, etc.) rather than
                    // showing a broken-image icon.
                    if (key === 'chat' && !wtChatIsCustomIcon(def.icon)) {
                        const img = document.createElement('img');
                        img.src = `${WARTORN_HOST}/favicon-32x32.png`;
                        img.style.cssText = 'width:24px; height:24px; object-fit:contain;';
                        img.onerror = () => wtChatSetIconContent(btn, def.icon);
                        btn.appendChild(img);
                    } else {
                        wtChatSetIconContent(btn, def.icon);
                    }
                    // Unread shows a small count badge in the corner, on
                    // top of the darkish-green background buttonRestColor
                    // switches to - matching how Torn flags an unread tab
                    // (confirmed live via screenshot, both together, not
                    // just one or the other). See wtChatSetButtonUnread
                    // for where the badge itself gets filled in. Keyed per
                    // channel (not a fixed id) since there's now one of
                    // these per open chat tab, not a singleton.
                    const badge = document.createElement('span');
                    badge.id = 'wt-chat-unread-badge-' + wtChatSafeId(chatChannelKeyOf(key));
                    badge.style.cssText = 'position:absolute; top:-4px; right:-4px; min-width:15px; height:15px; padding:0 3px; border-radius:8px; background:#5c940d; color:#fff; font-size:10px; font-weight:bold; line-height:15px; text-align:center; display:none; pointer-events:none; box-shadow:0 1px 3px rgba(0,0,0,0.6);';
                    btn.appendChild(badge);
                } else {
                    btn.innerText = def.icon;
                }
                // Same opacity scheme as the ghost logo (0.85 base, 1 on
                // hover) for visual consistency across the whole left-edge
                // UI - background color separately signals which panel (if
                // any) is currently open, or (chat) unread - see
                // buttonRestColor.
                // line-height:1 keeps the emoji glyph's own font metrics
                // from pushing it off-center vertically inside the flex box
                // (seen live on some emoji/webviews without it).
                // display:grid + place-items:center (rather than flex) centers
                // the icon glyph itself, not just its line box - flex centering
                // left some color-emoji glyphs (money bag in particular) sitting
                // low-left in testing, since their intrinsic baseline metrics
                // don't match plain text.
                // Chat sits in Torn's own chat-tab row (see
                // wtPositionChatUi), so instead of the box/border/shadow
                // chrome every other side button has, its base cssText here
                // only sets layout (size/centering/cursor) - the actual
                // gray bevel/radius matching Torn's real tab buttons is
                // applied afterward as explicit inline styles (see
                // injectSidePanels, right after this button is built),
                // copied from a live dev-tools inspection of Torn's own
                // .root___zZRe1 tab button rather than guessed. Gray at
                // rest/open, green for unread - see buttonRestColor.
                btn.style.cssText = isChatKey(key)
                    ? 'display:grid; place-items:center; line-height:1; transform-origin:center center; cursor:pointer; transition:0.15s; opacity:0.85;'
                    : 'width:34px; height:34px; display:grid; place-items:center; line-height:1; transform-origin:center center; background:rgba(21,23,28,0.9); border:1px solid #3a3f4b; border-radius:6px; cursor:pointer; font-size:1.35em; transition:0.15s; box-shadow:0 2px 8px rgba(0,0,0,0.5); opacity:0.85;';
                if (GATED_BUTTON_KEYS.has(key)) btn.style.display = 'none';
                btn.addEventListener('mouseenter', () => {
                    btn.style.opacity = '1';
                    btn.style.transform = 'scale(1.05)';
                    if (!openWindows.has(key)) btn.style.background = isChatKey(key) ? 'linear-gradient(180deg, #4E565E 0%, #404850 100%)' : 'rgba(10,11,14,0.95)';
                });
                btn.addEventListener('mouseleave', () => {
                    btn.style.opacity = openWindows.has(key) ? '1' : '0.85';
                    btn.style.transform = 'scale(1)';
                    btn.style.background = buttonRestColor(key, btn);
                });
                btn.addEventListener('click', () => togglePanelWindow(key));
                return btn;
            }
            Object.keys(PANEL_DEFS).forEach(key => {
                // ocIssues is placed manually right before Settings below
                // instead of here, so it lands there regardless of where
                // it sits in PANEL_DEFS itself.
                if (key === 'ocIssues') return;
                // Every chat channel (default + any extras) is pulled out
                // of the left-edge stack entirely and anchored to Torn's
                // own native chat tab row instead - see wtPositionChatUi
                // below. Built and placed separately, right after this
                // loop (the default) or once fetched (extras).
                if (isChatKey(key)) return;
                // 'settings' is guaranteed to be PANEL_DEFS' last key - an
                // explicit ask puts ocIssues right before it.
                if (key === 'settings') {
                    wrap.appendChild(buildSideButton('ocIssues'));
                }
                wrap.appendChild(buildSideButton(key));
            });

            // --- Chat buttons: docked next to Torn's own chat tabs ---
            // Torn's native chat row (the little icon strip fixed at the
            // bottom-right of every page - faction/company/global tabs,
            // then notes/people/settings) is built by Torn's own React app
            // and reorderable via drag-and-drop (confirmed live via dev
            // tools - its tabs sit inside a react-beautiful-dnd-managed
            // list, id="DndDescribedBy-*"/"DndLiveRegion-*" siblings).
            // Injecting a real node into that list would risk Torn's own
            // re-render wiping it out, or breaking drag reordering - so
            // instead each of these buttons lives in our own DOM,
            // independently fixed-positioned flush against the left edge
            // of that row's live bounding rect every couple seconds (see
            // wtPositionChatUi for why the left side, not the right), so
            // each reads as "one more tab" without ever touching Torn's
            // actual tab list. Every faction gets the default channel's
            // button built right here, synchronously, exactly as before -
            // extra channels (if any) get their own button appended the
            // same way, once fetched, a little further down.
            function buildDockedChatButton(key) {
                const btn = buildSideButton(key);
                btn.style.position = 'fixed';
                btn.style.zIndex = '9999999';
                // Bevel/radius/shadow is an exact copy of Torn's own tab-
                // button styling (.root___zZRe1), read straight out of a
                // live dev-tools inspection the user pasted - height 38px
                // is Torn's own value, width matched to it since Torn
                // doesn't set one explicitly there (icon + flex centering
                // decides it). The fill color itself is gray at rest
                // (Torn's own --tabs-black-* gradient) rather than that
                // inspected element's teal, which turned out to be its
                // "currently open" state, not its resting one - see
                // buttonRestColor, which this starting value matches.
                btn.style.width = '38px';
                btn.style.height = '38px';
                btn.style.background = buttonRestColor(key, btn);
                btn.style.border = 'none';
                btn.style.borderRadius = '5px 5px 0 0';
                btn.style.boxShadow = 'inset 0 0 4px rgba(255,255,255,0.25), inset 0 -2px 4px rgba(0,0,0,0.5)';
                document.body.appendChild(btn);
                return btn;
            }
            buildDockedChatButton('chat');
            function wtPositionChatUi() {
                // Torn's whole row (.root___cqpqn) is right-anchored flush
                // against the browser's own right edge (confirmed via
                // dev-tools - only ~5px from the viewport edge) and grows
                // LEFTWARD as more tabs exist. Two earlier versions both
                // anchored to the right of something in that row - one
                // landed on top of the very next real icon (no gap
                // between tabs), the other pushed past the whole row's
                // right edge straight off the visible viewport (no room
                // there at all - it's already flush against the edge).
                // Anchoring to the LEFT of the first chat tab instead is
                // the only side of this row with actual open space, since
                // the row only ever grows away from the viewport edge, not
                // into it. Every Wartorn chat button chains further left
                // from there, in the order each was built (the default
                // channel first/closest, each extra channel further out).
                const chatTabs = document.querySelectorAll('[id^="chat_panel_button:"]');
                const anchor = chatTabs.length ? chatTabs[0] : null;
                const ourButtons = document.querySelectorAll('.wt-side-btn[data-key="chat"], .wt-side-btn[data-key^="chat:"]');
                ourButtons.forEach((btn, i) => {
                    if (btn.style.display === 'none') return;
                    if (anchor) {
                        const rect = anchor.getBoundingClientRect();
                        // A small gap (not flush) reads as "sitting next to"
                        // the row rather than jammed against it or merged into
                        // it - 2px, trimmed down from an earlier 4px that read
                        // as a hair too wide. Each further button adds one more
                        // button-width-plus-gap to the left of the last.
                        btn.style.top = Math.max(0, Math.round(rect.top + rect.height - 38)) + 'px';
                        btn.style.left = Math.max(0, Math.round(rect.left - (i + 1) * (38 + 2))) + 'px';
                        btn.style.right = 'auto';
                        btn.style.bottom = 'auto';
                    } else {
                        // Torn's own chat row isn't found (not rendered yet, or
                        // this page doesn't have one) - fall back to a fixed
                        // bottom-right spot (chained leftward the same way) so
                        // every button stays reachable instead of sitting at (0,0).
                        btn.style.top = 'auto';
                        btn.style.left = 'auto';
                        btn.style.right = (12 + i * (38 + 2)) + 'px';
                        btn.style.bottom = '12px';
                    }
                    // Every open Wartorn chat window (default or any extra
                    // channel) stacks near its own button, same as Torn's
                    // own chat windows sit right above their tab - kept in
                    // step with the button here since none of them are
                    // draggable (see openPanelWindow). If Torn itself has a
                    // chat window open too (e.g. "Tesseract" or "Your
                    // private chats"), EVERY one of our windows matches its
                    // height and chains further left of it by index (found
                    // structurally - two levels up from any chat tab
                    // button, then whichever sibling of the tab row isn't
                    // the tab row itself - rather than by a hashed class
                    // name, so it keeps working across a Torn front-end
                    // redeploy) - so our windows read as "more of the same
                    // row," not a differently-sized outlier next to it.
                    const key = btn.dataset.key;
                    const win = document.getElementById('wt-window-' + key);
                    if (!win) return;
                    const DEFAULT_W = 320, DEFAULT_H = 420;
                    const btnRect = btn.getBoundingClientRect();
                    win.style.width = DEFAULT_W + 'px';
                    const nativeRect = wtFindOpenNativeChatWindowRect();
                    if (nativeRect) {
                        // Ranked among only the chat windows that are
                        // ACTUALLY open right now (see
                        // wtChatOpenWindowIndex) - not this button's own
                        // fixed slot index `i`, which would leave a whole
                        // window-sized gap where a closed earlier-slot
                        // channel's window "would" sit.
                        const windowIndex = wtChatOpenWindowIndex(key);
                        win.style.top = Math.max(0, Math.round(nativeRect.top)) + 'px';
                        win.style.height = Math.round(nativeRect.height) + 'px';
                        win.style.left = Math.max(0, Math.round(nativeRect.left - (windowIndex + 1) * (DEFAULT_W + WT_CHAT_WINDOW_GAP))) + 'px';
                        return;
                    }
                    // No native window actually open - lands where one
                    // WOULD sit (flush with the tab row's right edge),
                    // chained left by how many of OUR OWN chat windows are
                    // open (wtChatOpenWindowIndex, same ranking the
                    // nativeRect branch above uses), not by this button's
                    // own fixed slot `i` - the button and its window don't
                    // share a position (see getWindowGeometryStyle's
                    // matching branch), same as a real Torn chat window
                    // never floats above the tab that happened to open it.
                    const rowRect = wtNativeChatRowRect();
                    const windowIndex = wtChatOpenWindowIndex(key);
                    if (rowRect) {
                        win.style.top = Math.max(0, Math.round(rowRect.top - DEFAULT_H - 6)) + 'px';
                        win.style.height = DEFAULT_H + 'px';
                        win.style.left = Math.max(0, Math.round(rowRect.right - DEFAULT_W - windowIndex * (DEFAULT_W + WT_CHAT_WINDOW_GAP))) + 'px';
                        return;
                    }
                    win.style.top = Math.max(0, Math.round(btnRect.top - DEFAULT_H - 6)) + 'px';
                    win.style.height = DEFAULT_H + 'px';
                    win.style.left = Math.max(0, Math.round(btnRect.right - DEFAULT_W)) + 'px';
                });
            }
            // requestAnimationFrame, not a slower setInterval - tracks
            // Torn's own tab/window position in real time (e.g. while its
            // open/close animation is still running), rather than lagging
            // behind by up to a full interval tick before snapping into
            // place. Cheap enough per frame (a handful of
            // getBoundingClientRect calls per button) to run continuously.
            function wtChatUiLoop() {
                wtPositionChatUi();
                requestAnimationFrame(wtChatUiLoop);
            }
            wtChatUiLoop();

            wtUpdateOcIssuesBadge(); // hides the button immediately for anyone not Master/Helper/admin, rather than a visible flash until the first OC status check resolves
            wtUpdateChatVisibility(); // hides chat immediately if this page load already started on the fallback, rather than a visible flash before it's hidden

            // Reopen whichever of these synchronous panels were open
            // before this navigation - radio (async, faction-gated) is
            // handled separately below once its own button exists.
            keysToReopen.forEach(key => {
                if (key !== 'radio' && PANEL_DEFS[key]) openPanelWindow(key);
            });

            // Chat's unread check runs unconditionally (not gated to one
            // faction the way Radio is below) and regardless of whether
            // the panel itself is open - that's the whole point, it's
            // what colors the button green for a message nobody's seen
            // yet. One immediate check on load, then every CHAT_POLL_MS.
            pollChat();
            setInterval(pollChat, CHAT_POLL_MS);

            // Same "regardless of whether the panel is open" treatment as
            // chat's unread check above, just lighter-weight.
            pollStakeoutAlerts();
            setInterval(pollStakeoutAlerts, VENDETTA_STAKEOUT_ALERT_POLL_MS);

            // --- Chat: extra channels (beyond this faction's own default
            // one) each get their own docked button too, appended once
            // fetched - same async-gated pattern as Radio just below, not
            // gated to one faction, just to "does this account have more
            // than one channel" (most never do). wtChatChannels (read by
            // pollChat and used above by wtChatSafeId/badge ids) is
            // extended in place as each one is registered.
            fetchFromWartorn('chat-channels').then(chData => {
                const channels = (chData && Array.isArray(chData.channels)) ? chData.channels : [];
                // channels[0] is always this faction's own default channel
                // (listChannelsForFaction, routes/chat.js) - its name/icon
                // can now be customized per-faction (default-chat-settings),
                // so the hardcoded 'Faction Chat'/💬 seeded above gets
                // replaced with the real values once they're known. The
                // button/title bar were already built synchronously with
                // the hardcoded placeholder (so chat never waits on this
                // fetch to appear) - patched in place here rather than
                // rebuilt. A custom icon overrides the default favicon-image
                // treatment (the one thing that makes "edit icon" visible on
                // this button at all); leaving it as 💬 (the literal
                // default) keeps the favicon exactly as before.
                if (channels[0]) {
                    // channelKey stays null (never the real server key the
                    // listing returns) - null is the sentinel every other
                    // part of chat (chatPanelKeyOf, wtChatChannelParam,
                    // PANEL_DEFS.chat's own render closure) uses to mean
                    // "the default channel." Overwriting it with the real
                    // key used to make pollChat compute panelKey as
                    // 'chat:<realKey>' instead of 'chat' - never matching
                    // the actual open window's key, so openWindows.has()
                    // came back false and the poll silently stopped
                    // refreshing an already-open default chat window,
                    // falling through to the unread-badge-only branch
                    // (itself targeting a '.wt-side-btn[data-key="chat:..."]'
                    // selector that doesn't exist either).
                    wtChatChannels[0] = { ...channels[0], channelKey: null };
                    PANEL_DEFS.chat.title = channels[0].name;
                    PANEL_DEFS.chat.icon = channels[0].icon || '💬';
                    const defBtn = document.querySelector('.wt-side-btn[data-key="chat"]');
                    if (defBtn) {
                        defBtn.title = PANEL_DEFS.chat.title;
                        if (channels[0].icon && channels[0].icon !== '💬') wtChatSetIconContent(defBtn, channels[0].icon);
                    }
                    // openPanelWindow bakes def.title into the titlebar
                    // once, at window-creation time - if the window was
                    // already open (or got reopened via keysToReopen)
                    // before this fetch resolved, it's stuck showing the
                    // hardcoded 'Faction Chat' placeholder seeded on
                    // PANEL_DEFS.chat forever otherwise. Patches the live
                    // DOM too, same values just set above.
                    const titleEl = document.getElementById('wt-window-title-chat');
                    if (titleEl) titleEl.innerHTML = `${wtChatIconHtml(PANEL_DEFS.chat.icon)} ${wtChatEscapeHtml(PANEL_DEFS.chat.title)}`;
                }
                channels.slice(1).forEach(c => {
                    wtChatChannels.push(c);
                    // TornPDA: no per-extra-channel button/window - see
                    // wtRenderPdaChatTabs below, built once after this
                    // whole loop instead of per-channel here.
                    if (isTornPDA()) return;
                    const panelKey = chatPanelKeyOf(c.channelKey);
                    PANEL_DEFS[panelKey] = { icon: c.icon || '💬', title: c.name, render: () => renderChatPanel(c.channelKey), ticking: false };
                    buildDockedChatButton(panelKey);
                    wtUpdateChatVisibility();
                    if (keysToReopen.includes(panelKey)) openPanelWindow(panelKey);
                });
                // TornPDA + more than one channel: restore whichever
                // channel the single 'chat' window last showed, and let
                // the in-window tab strip (not a dedicated button per
                // channel) handle switching between them from here on.
                if (isTornPDA() && wtChatChannels.length > 1) {
                    const saved = safeGmGet('wt_chat_pda_active_channel', '') || null;
                    if (wtChatChannels.some(ch => ch.channelKey === saved)) wtPdaChatActiveChannel = saved;
                    if (openWindows.has('chat') && wtPdaChatActiveChannel) {
                        // Already open (reopened via keysToReopen before
                        // this fetch resolved) and still showing the
                        // hardcoded default placeholder - patch it to the
                        // real restored channel now that it's known, same
                        // "patch in place" posture as the channels[0]
                        // name/icon patch just above this.
                        const meta = wtChatChannels.find(ch => ch.channelKey === wtPdaChatActiveChannel);
                        if (meta) {
                            const titleEl = document.getElementById('wt-window-title-chat');
                            if (titleEl) titleEl.innerHTML = `${wtChatIconHtml(meta.icon || '💬')} ${wtChatEscapeHtml(meta.name)}`;
                            const defaultBar = document.getElementById('wt-chat-inputbar-' + wtChatSafeId(null));
                            if (defaultBar) defaultBar.remove();
                            buildChatInputBar('chat', wtPdaChatActiveChannel);
                            renderChatPanel(wtPdaChatActiveChannel, 'chat');
                        }
                    }
                    wtRenderPdaChatTabs();
                }
            }).catch(() => {});

            // --- Radio: Tesseract (tesseract.on-air.fm) ---
            // Slides open the same way every other panel does (registered
            // into PANEL_DEFS below, opened via the normal togglePanelWindow()
            // path) - same button styling as the panel buttons above for
            // visual consistency. Open to every faction now (was Tesseract-
            // only - user said it's fine being public) - "Tesseract Radio"
            // is just the station's own name, same as it stays the station
            // name for every listener regardless of which faction they're in.
            fetchFromWartorn('whoami').then(data => {
                if (!data) return;
                PANEL_DEFS.radio = { icon: '🎵', title: 'Tesseract Radio', render: renderRadioPanel, ticking: false };
                const radioBtn = document.createElement('div');
                radioBtn.id = 'wt-radio-side-btn';
                radioBtn.className = 'wt-side-btn';
                radioBtn.dataset.key = 'radio';
                radioBtn.style.pointerEvents = 'auto';
                radioBtn.title = 'Tesseract Radio';
                radioBtn.innerText = '🎵';
                radioBtn.style.cssText = 'width:34px; height:34px; display:grid; place-items:center; line-height:1; transform-origin:center center; background:rgba(21,23,28,0.9); border:1px solid #3a3f4b; border-radius:6px; cursor:pointer; font-size:1.35em; transition:0.15s; box-shadow:0 2px 8px rgba(0,0,0,0.5); opacity:0.85;';
                radioBtn.addEventListener('mouseenter', () => {
                    radioBtn.style.opacity = '1';
                    radioBtn.style.transform = 'scale(1.05)';
                    if (!openWindows.has('radio')) radioBtn.style.background = 'rgba(10,11,14,0.95)';
                });
                radioBtn.addEventListener('mouseleave', () => {
                    radioBtn.style.opacity = openWindows.has('radio') ? '1' : '0.85';
                    radioBtn.style.transform = 'scale(1)';
                    if (!openWindows.has('radio')) radioBtn.style.background = 'rgba(21,23,28,0.9)';
                });
                radioBtn.addEventListener('click', () => togglePanelWindow('radio'));
                wrap.appendChild(radioBtn);

                if (keysToReopen.includes('radio')) openPanelWindow('radio');

                // Reconnect automatically on this fresh page load if it was
                // still playing recently (see maybeAutoResumeRadio below).
                maybeAutoResumeRadio();
            }).catch(() => {});

            // --- Company Addiction (effectiveness.addiction from Torn's
            // own /v2/company/employees) ---
            // Same async-gated pattern as Radio above, but the gate is
            // "are you currently an employee of the one tracked company"
            // (checked server-side, companyAddictionHandler) rather than a
            // faction check - whoever's asking either shows up in that
            // company's own roster or they don't.
            fetchFromWartorn('company-addiction').then(data => {
                if (!data || !data.employee) return;
                wtCompanyAddictionCache = data;
                PANEL_DEFS.companyAddiction = { icon: '🏢', title: 'Job Addiction', render: renderCompanyAddictionPanel, ticking: false };
                const addictionBtn = document.createElement('div');
                addictionBtn.id = 'wt-company-addiction-side-btn';
                addictionBtn.className = 'wt-side-btn';
                addictionBtn.dataset.key = 'companyAddiction';
                addictionBtn.style.pointerEvents = 'auto';
                addictionBtn.title = `Job Addiction (yours: ${data.mine.addiction})`;
                addictionBtn.innerText = '🏢';
                addictionBtn.style.cssText = 'width:34px; height:34px; display:grid; place-items:center; line-height:1; transform-origin:center center; background:rgba(21,23,28,0.9); border:1px solid #3a3f4b; border-radius:6px; cursor:pointer; font-size:1.35em; transition:0.15s; box-shadow:0 2px 8px rgba(0,0,0,0.5); opacity:0.85;';
                addictionBtn.addEventListener('mouseenter', () => {
                    addictionBtn.style.opacity = '1';
                    addictionBtn.style.transform = 'scale(1.05)';
                    if (!openWindows.has('companyAddiction')) addictionBtn.style.background = 'rgba(10,11,14,0.95)';
                });
                addictionBtn.addEventListener('mouseleave', () => {
                    addictionBtn.style.opacity = openWindows.has('companyAddiction') ? '1' : '0.85';
                    addictionBtn.style.transform = 'scale(1)';
                    if (!openWindows.has('companyAddiction')) addictionBtn.style.background = 'rgba(21,23,28,0.9)';
                });
                addictionBtn.addEventListener('click', () => togglePanelWindow('companyAddiction'));
                wrap.appendChild(addictionBtn);

                if (keysToReopen.includes('companyAddiction')) openPanelWindow('companyAddiction');
            }).catch(() => {});

            const cluster = getOrCreateEdgeCluster();
            cluster.appendChild(wrap);

            // --- HIDE/SHOW TOGGLE ---
            // Collapsing has two stages: the buttons shrink and fade upward
            // as if being pulled into the logo above them, then (only once
            // that finishes) the whole cluster - logo included - slides left
            // to nearly off-screen. Expanding reverses the order: slide back
            // in first, then the buttons drop back down out of the logo.
            // The toggle tab itself lives OUTSIDE the cluster (appended to
            // body, not into it) so it never slides away and stays
            // reachable no matter how collapsed things are.
            const EDGE_SLIDE_PX = 32; // logo is 40px wide - this leaves ~8px peeking out
            const EDGE_ANIM_MS = 300;
            const CLUSTER_TRANSITION = 'transform 0.3s ease';
            let edgeCollapsed = safeGmGet('wt_edge_collapsed', false);

            // One opacity for both states, not two - it used to dim further
            // when collapsed (0.2, then 0.55), but that made it fade right
            // when it's most useful to still be able to see it.
            const TOGGLE_OPACITY = '0.9';

            const toggle = document.createElement('div');
            toggle.id = 'wt-edge-toggle';
            toggle.title = 'Hide/show the Wartorn buttons';
            // Sits just above the logo rather than between the logo and the
            // button stack - that gap was thin enough that it visually ran
            // into the War Targets button below it. Position applied below
            // via applyCompanionAnchor(). Was a 40x10px sliver with an 8px
            // glyph - well under any reasonable touch-target size, so on
            // mobile it was both hard to see and hard to tap accurately.
            toggle.style.cssText = 'position:fixed; z-index:9999999; width:40px; height:24px; display:flex; align-items:center; justify-content:center; background:rgba(21,23,28,0.9); border:1px solid #3a3f4b; border-bottom:none; border-radius:4px 4px 0 0; cursor:pointer; font-size:16px; line-height:1; color:#00e5ff; opacity:0.9; transition:0.15s; pointer-events:auto;';
            toggle.addEventListener('mouseenter', () => { toggle.style.opacity = '1'; });
            toggle.addEventListener('mouseleave', () => { toggle.style.opacity = TOGGLE_OPACITY; });

            function applyEdgeCollapsed(animate) {
                toggle.innerText = edgeCollapsed ? '›' : '‹'; // › : ‹
                toggle.style.opacity = TOGGLE_OPACITY;
                if (edgeCollapsed) {
                    wrap.style.pointerEvents = 'none';
                    wrap.style.opacity = '0';
                    wrap.style.transform = 'translateY(-120px) scale(0.4)';
                    setTimeout(() => { cluster.style.transform = `translateX(-${EDGE_SLIDE_PX}px)`; }, animate ? EDGE_ANIM_MS : 0);
                } else {
                    cluster.style.transform = 'translateX(0)';
                    setTimeout(() => {
                        wrap.style.opacity = '1';
                        wrap.style.transform = 'translateY(0) scale(1)';
                        wrap.style.pointerEvents = 'auto';
                    }, animate ? EDGE_ANIM_MS : 0);
                }
            }

            toggle.addEventListener('click', () => {
                edgeCollapsed = !edgeCollapsed;
                safeGmSet('wt_edge_collapsed', edgeCollapsed);
                if (edgeCollapsed) closeAllPanelWindows();
                applyEdgeCollapsed(true);
            });
            document.body.appendChild(toggle);
            applyCompanionAnchor();

            // Apply the persisted state instantly on page load, skipping the
            // transition (only an actual click should animate, not every
            // fresh page load landing back in the same state) - and always,
            // not just when starting collapsed. It used to only run in the
            // collapsed branch, so the toggle's glyph/opacity were never set
            // at all when starting expanded (the default) - the toggle sat
            // there blank until the first click.
            cluster.style.transition = 'none';
            wrap.style.transition = 'none';
            applyEdgeCollapsed(false);
            requestAnimationFrame(() => {
                cluster.style.transition = CLUSTER_TRANSITION;
                wrap.style.transition = WRAP_TRANSITION;
            });
        }

        // --- Radio: Tesseract (tesseract.on-air.fm) ---
        // A plain <audio> element, same as every other in-page element
        // here - a real Torn page navigation destroys it just like it
        // destroys the rest of this script's DOM (Torn does real page
        // loads, not SPA routing, so a fresh script instance runs on
        // every click to a new page). Rather than fighting that with a
        // separate popup window, this leans into it: since it's a LIVE
        // stream (not a seekable file), reconnecting on the next page's
        // fresh script instance is imperceptible - a brief buffering gap,
        // not lost playback position. "Was this playing a moment ago"
        // persists via GM storage across that reload, so it can
        // reconnect on its own instead of forcing a re-click every time -
        // see maybeAutoResumeRadio() and the 5-minute window below.
        const RADIO_STREAM_URL = 'https://s12.myradiostream.com:20014/;';
        // Re-points the element at a freshly cache-busted URL (never the
        // bare RADIO_STREAM_URL by itself) so the browser can't serve a
        // previously buffered/cached copy of this exact URL instead of
        // genuinely reconnecting to the live stream. Matters most right
        // before resuming playback on an element that was simply paused
        // earlier (e.g. clicking play again after the pop-out auto-paused
        // this one) - without this, .play() on an already-loaded element
        // can pick back up from wherever it left off in the browser's own
        // buffer rather than jumping to the current live position, which
        // is exactly what "it plays from where I left off, not live"
        // looks like for a live broadcast.
        function reconnectRadioSrc(audio) {
            audio.src = RADIO_STREAM_URL + '?_=' + Date.now();
        }
        // Shoutcast's own JSON stats endpoint on the same stream server -
        // found alongside the stream URL itself. songtitle DOES carry
        // real per-track metadata (verified live 2026-09-22, an earlier
        // comment here claiming it always came back empty was stale/wrong
        // by the time this was checked) - falls back to "Tesseract Radio"
        // as a generic label only on the rare response with no title at
        // all. No CORS header on this one (unlike the stream itself), so
        // it has to go through GM_xmlhttpRequest rather than a page fetch().
        const RADIO_STATS_URL = 'https://s12.myradiostream.com:20014/stats?json=1';
        // Tesseract's own station logo (hosted on myradiostream.com,
        // where the station's owner uploaded it) - used as the art
        // fallback whenever there's no per-track art (between songs, or
        // iTunes doesn't have a given title).
        const RADIO_LOGO_URL = 'https://myradiostream.com/station/uploads/logo/9c2556acdff82914d47271d04d06dd8ba0081a38.jpg';
        const RADIO_RESUME_WINDOW_MS = 5 * 60 * 1000;
        const RADIO_LOCK_RENEW_MS = 10000;
        // Identifies this TAB to the backend's lock, kept stable across
        // Torn's own page navigations rather than regenerated on every
        // script load. Torn navigates with real page loads (a fresh
        // script instance runs on every click to a new page), so a
        // brand-new random id here every time made ordinary browsing
        // look identical to a second tab trying to steal the lock - the
        // server denies a claim from a DIFFERENT id while the previous
        // one is still fresh (see /api/companion/radio/heartbeat), and
        // the previous page's script had no chance to release before its
        // whole JS context was torn down mid-navigation - so playback
        // stayed refused until that old claim finally went stale (up to
        // RADIO_LOCK_STALE_MS server-side). sessionStorage is the fix:
        // unlike GM storage/localStorage (shared across every tab of this
        // browser profile), it's scoped to this one tab and survives
        // same-tab navigation, so a fresh Torn page picks up the SAME id
        // its previous page already held - a plain renewal, not a
        // competing claim - while a genuinely separate tab (its own,
        // empty sessionStorage) still gets its own distinct id and has to
        // win the claim normally.
        function getRadioInstanceId() {
            try {
                let id = sessionStorage.getItem('wt_radio_instance_id');
                if (!id) {
                    id = Math.random().toString(36).slice(2) + Date.now().toString(36);
                    sessionStorage.setItem('wt_radio_instance_id', id);
                }
                return id;
            } catch (e) {
                return Math.random().toString(36).slice(2) + Date.now().toString(36);
            }
        }
        const radioInstanceId = getRadioInstanceId();

        // Cross-tab/cross-device mutex, backed by the server (see
        // /api/companion/radio/heartbeat - GM storage alone can't see
        // across separate browsers/devices on the same account, and has
        // no reach into the pop-out's own page at all). Every place that
        // actually starts playback - the in-page toggle, auto-resume, and
        // the pop-out - claims first and refuses to play if denied,
        // rather than trusting local state alone.
        function claimRadioLock() {
            return postToWartorn('radio/heartbeat', { instanceId: radioInstanceId })
                .then(r => !!(r.data && r.data.ok))
                .catch(() => true); // a network hiccup shouldn't block solo use
        }
        function releaseRadioLock() {
            postToWartorn('radio/release', { instanceId: radioInstanceId }).catch(() => {});
        }
        let radioLockRenewInterval = null;
        function ensureRadioLockRenewal() {
            if (radioLockRenewInterval) return;
            radioLockRenewInterval = setInterval(() => {
                const stillActive = (radioAudioEl && !radioAudioEl.paused) || isRadioPoppedOut();
                if (!stillActive) {
                    clearInterval(radioLockRenewInterval);
                    radioLockRenewInterval = null;
                    return;
                }
                claimRadioLock().then(granted => {
                    // Only a real, explicit denial (someone else's fresh
                    // claim) stops in-page playback here - a dropped
                    // request already defaults to true above, so this
                    // only ever fires on a genuine handoff to elsewhere.
                    if (!granted && radioAudioEl && !radioAudioEl.paused) radioAudioEl.pause();
                });
            }, RADIO_LOCK_RENEW_MS);
        }

        let radioAudioEl = null;
        function getRadioAudioEl() {
            if (!radioAudioEl) {
                radioAudioEl = document.createElement('audio');
                // 'auto' (not 'none') so the browser starts actually
                // connecting to/buffering the live stream the moment
                // this element exists (panel opened, or an auto-resume
                // attempt), in parallel with the lock-claim network
                // round trip below - rather than only starting that
                // connection the instant .play() is finally called,
                // which is what made the very first sound after opening
                // the panel take noticeably longer than it needed to.
                radioAudioEl.preload = 'auto';
                // The visualizer no longer taps THIS element at all (see
                // radioShadowEl further down), so this is really only for
                // the iOS volume workaround's GainNode - harmless either
                // way since the stream already sends Access-Control-
                // Allow-Origin: *. Set at creation, before .src, since
                // applying it after the element has already started
                // loading doesn't reliably take effect.
                radioAudioEl.crossOrigin = 'anonymous';
                reconnectRadioSrc(radioAudioEl);
                radioAudioEl.volume = (safeGmGet('wt_radio_volume', 80)) / 100;
                // wt_radio_playing tracks INTENT (did the user ask for
                // this to be on), separately from whatever the element's
                // own .paused happens to be at a given instant (buffering,
                // a dropped connection, etc. all report as effectively
                // paused/stalled without the user having asked for that) -
                // maybeAutoResumeRadio() below only ever reads the
                // intent flag, so a stream hiccup doesn't cancel the
                // auto-reconnect on the next page.
                radioAudioEl.addEventListener('play', () => {
                    safeGmSet('wt_radio_playing', true);
                    touchRadioHeartbeat();
                    ensureRadioHeartbeat();
                    ensureRadioLockRenewal();
                });
                radioAudioEl.addEventListener('pause', () => {
                    safeGmSet('wt_radio_playing', false);
                    touchRadioHeartbeat();
                });
            }
            return radioAudioEl;
        }
        function touchRadioHeartbeat() {
            safeGmSet('wt_radio_last_active_ts', Date.now());
        }
        let radioHeartbeatInterval = null;
        function ensureRadioHeartbeat() {
            if (radioHeartbeatInterval) return;
            // Keeps the "still playing" timestamp fresh while audio
            // actually keeps flowing, so "more than 5 minutes since it
            // was closed" (the user's own words) measures time since
            // playback genuinely stopped updating - i.e. the tab/browser
            // was closed outright - not just time since the last click.
            radioHeartbeatInterval = setInterval(() => {
                if (radioAudioEl && !radioAudioEl.paused) touchRadioHeartbeat();
                else { clearInterval(radioHeartbeatInterval); radioHeartbeatInterval = null; }
            }, 30000);
        }
        // --- Visualizer: reads real frequency/waveform data off the
        // stream via the Web Audio API, drawn as an "old school"
        // background behind the panel (classic spectrum bars, an
        // oscilloscope-style waveform, or a dot-matrix EQ grid).
        //
        // This used to tap the signal by calling createMediaElementSource
        // directly on radioAudioEl - the ONE element actually connected to
        // the speakers. That call permanently reroutes an element's output
        // through the Web Audio graph for the rest of the page's life (per
        // spec, once wired in, its audio can only ever reach the speakers
        // via that graph - there's no way back to native playback without
        // a fresh element). A report of audibly reduced quality specific
        // to a phone's built-in speaker, present with EVERY visualizer
        // style (not just the GPU-heavy ones) and unrelated to how
        // powerful the device was, pointed at that rerouting itself, not
        // render cost: some phones apply speaker-specific tuning
        // (protection limiting, small-driver EQ compensation) only to the
        // OS's native media playback pipeline, not to raw Web Audio API
        // output, so the exact same bits can come out sounding different
        // once anything taps them this way - independent of visual style,
        // exactly what was reported.
        //
        // Fixed by never wiring the real element into Web Audio for the
        // visualizer at all. Instead, a second, silent, hidden <audio>
        // element (radioShadowEl) independently loads the SAME live
        // stream and is the one that actually gets tapped - it never
        // reaches the speakers (muted at the element level AND through a
        // zero-gain node below), so the visualizer can read real
        // frequency data with zero effect on what the primary element
        // sends to the speakers. It's a second live connection to the
        // same broadcast (roughly 2x the stream's own bandwidth while a
        // visualizer is on), not a perfectly sample-synced copy - fine for
        // a reactive background effect, not fine for anything that needed
        // exact sync.
        const RADIO_VIZ_STYLES = ['off', 'bars', 'wave', 'dots', 'plasma', 'kaleido', 'tunnel', 'orbit', 'strobe', 'rain', 'ripple', 'milkdrop'];
        let radioShadowEl = null;
        function getRadioShadowEl() {
            if (!radioShadowEl) {
                radioShadowEl = document.createElement('audio');
                radioShadowEl.crossOrigin = 'anonymous';
                radioShadowEl.preload = 'auto';
                // Deliberately NOT muted - confirmed live (both here and
                // the pop-out page) that a muted element fed a flatline,
                // never-changing analyser reading, on every platform
                // tested. createMediaElementSource already disconnects an
                // element from its own native output the moment it's
                // called (see ensureRadioAnalyser below) - from then on,
                // .muted/.volume can't make anything audible OR silent on
                // their own, only the Web Audio graph's own nodes control
                // that, and this graph's silentGain already guarantees
                // silence there. Muting the element on top of that seems
                // to additionally tell at least some browsers "don't
                // bother actually decoding this," which is exactly the
                // "no real signal reaches the analyser" symptom this was
                // built to avoid in the first place.
                reconnectRadioSrc(radioShadowEl);
                // Only ever "on" exactly when the real element is - this
                // exists purely to feed the analyser, not to play
                // anything in its own right.
                const primary = getRadioAudioEl();
                primary.addEventListener('play', () => { radioShadowEl.play().catch(() => {}); });
                primary.addEventListener('pause', () => { if (!radioShadowEl.paused) radioShadowEl.pause(); });
            }
            return radioShadowEl;
        }
        let radioShadowAudioCtx = null;
        let radioAnalyser = null;
        function ensureRadioAnalyser() {
            if (radioAnalyser) return radioAnalyser;
            try {
                const shadow = getRadioShadowEl();
                radioShadowAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
                const source = radioShadowAudioCtx.createMediaElementSource(shadow);
                radioAnalyser = radioShadowAudioCtx.createAnalyser();
                radioAnalyser.fftSize = 128;
                // Never meant to be audible - routed through a zero-gain
                // node here rather than left unconnected, since some
                // browsers deprioritize (or outright suspend) processing
                // for a node with no downstream path to destination at
                // all. This is the ONLY thing silencing the shadow
                // element (see getRadioShadowEl above for why it's not
                // also muted at the element level).
                const silentGain = radioShadowAudioCtx.createGain();
                silentGain.gain.value = 0;
                source.connect(radioAnalyser);
                radioAnalyser.connect(silentGain);
                silentGain.connect(radioShadowAudioCtx.destination);
                // A fresh AudioContext starts suspended until explicitly
                // resumed - same gotcha as before, just on the shadow
                // element/context now instead of the real one.
                if (radioShadowAudioCtx.state === 'suspended') radioShadowAudioCtx.resume();
                if (!getRadioAudioEl().paused) shadow.play().catch(() => {});
            } catch (e) { radioAnalyser = null; }
            return radioAnalyser;
        }

        // Milkdrop, via Butterchurn (butterchurn/butterchurn-presets,
        // loaded through @require in the metadata block above - a WebGL
        // reimplementation of the real Milkdrop preset engine, same one
        // Webamp uses). This is the one style that can never share the
        // other styles' 2D canvas - WebGL needs its own canvas/context,
        // and a <canvas> can only ever bind to ONE kind of context for
        // its whole lifetime - so it gets a second, normally-hidden
        // canvas (wt-radio-viz-milkdrop) that this shows/hides in
        // lockstep with the 2D one as the style changes, both driven from
        // the SAME draw() tick in startRadioViz rather than a second
        // independent render loop competing for the same frame budget.
        let milkdropViz = null;
        let milkdropVizCanvas = null; // which canvas element milkdropViz is currently bound to
        let milkdropPresets = null;
        let milkdropPresetKeys = null;
        // Confirmed live (console log 2026-09-22): the @require actually
        // loads fine - butterchurn is defined - but butterchurn.
        // createVisualizer isn't a function. butterchurn's UMD build is a
        // webpack bundle of an ES module, and its real class sits on the
        // module's "default" export (butterchurn.default.createVisualizer),
        // not flattened onto the global itself the way the plain `import
        // butterchurn from 'butterchurn'` usage in butterchurn's own docs
        // implies once that import is compiled away. butterchurn-presets'
        // bundle looked like it might export flat (module.exports = v
        // directly in one internal chunk) rather than nested under
        // .default, so rather than assume BOTH libraries share one shape,
        // this checks for a working createVisualizer/getPresets method
        // directly and falls back to .default only if the flat object
        // doesn't have it - works regardless of which shape either
        // library actually turns out to use.
        function resolveButterchurnLib() {
            if (typeof butterchurn === 'undefined') return null;
            if (typeof butterchurn.createVisualizer === 'function') return butterchurn;
            if (butterchurn.default && typeof butterchurn.default.createVisualizer === 'function') return butterchurn.default;
            return null;
        }
        function resolveButterchurnPresetsLib() {
            if (typeof butterchurnPresetsMinimal === 'undefined') return null;
            if (typeof butterchurnPresetsMinimal.getPresets === 'function') return butterchurnPresetsMinimal;
            if (butterchurnPresetsMinimal.default && typeof butterchurnPresetsMinimal.default.getPresets === 'function') return butterchurnPresetsMinimal.default;
            return null;
        }
        function ensureMilkdropVisualizer() {
            const canvas = document.getElementById('wt-radio-viz-milkdrop');
            if (!canvas) return null;
            // Closing and reopening the radio panel rebuilds its whole
            // innerHTML from scratch, including this canvas - a fresh
            // element, not the same one milkdropViz (if it already
            // exists) was bound to. Reusing it in that case would try to
            // render into a dead, detached WebGL context, so it has to be
            // rebuilt whenever the canvas identity changes, not just once
            // ever.
            if (milkdropViz && milkdropVizCanvas === canvas) return milkdropViz;
            milkdropViz = null;
            const lib = resolveButterchurnLib();
            const presetsLib = resolveButterchurnPresetsLib();
            // Logged rather than silently swallowed - this is the one
            // style depending on an external dependency loaded via
            // @require, which can fail for reasons the rest of this
            // script can't (CDN blocked, Tampermonkey not having
            // re-fetched a newly-added @require on an existing install,
            // an unexpected export shape, etc.) - worth being loud about
            // exactly where it breaks instead of just quietly not
            // drawing anything.
            if (!lib || !presetsLib) {
                console.error('[Wartorn] Milkdrop unavailable: butterchurn lib=' + !!lib + ', presets lib=' + !!presetsLib + ' (typeof butterchurn=' + (typeof butterchurn) + ', typeof butterchurnPresetsMinimal=' + (typeof butterchurnPresetsMinimal) + '). If both are "undefined", the @require script(s) didn\'t load - try reinstalling the companion script. If they\'re defined but this still fails, their export shape has changed again.');
                return null;
            }
            const analyser = ensureRadioAnalyser();
            if (!analyser || !radioShadowAudioCtx) {
                console.error('[Wartorn] Milkdrop unavailable: radio audio graph not ready (analyser=' + !!analyser + ', audioCtx=' + !!radioShadowAudioCtx + ')');
                return null;
            }
            try {
                milkdropViz = lib.createVisualizer(radioShadowAudioCtx, canvas, {
                    width: canvas.width || 300,
                    height: canvas.height || 300
                });
                // Same tap point as the 2D visualizers (the shadow
                // element's analyser) - it's an entirely separate,
                // independently-decoded copy of the stream from the real
                // playback element, so it's never affected by the volume
                // slider at all, let alone needing a gain node placed
                // after it to avoid that.
                milkdropViz.connectAudio(analyser);
                milkdropVizCanvas = canvas;
                // Presets don't depend on the canvas - only fetched once
                // ever, not re-fetched on every panel reopen.
                if (!milkdropPresets) {
                    milkdropPresets = presetsLib.getPresets();
                    milkdropPresetKeys = Object.keys(milkdropPresets);
                }
                // Torn's own page CSP blocks 'unsafe-eval' (confirmed live
                // 2026-09-22), which loadPreset needs to compile a
                // preset's equations - it throws every single time here,
                // deterministically, so a real Milkdrop preset can never
                // actually load on torn.com itself (this is a hard wall,
                // not a bug - other Butterchurn integrations explicitly
                // require 'unsafe-eval' in their OWN page's CSP to work
                // at all). Left as a single, silently-caught attempt
                // rather than a repeating retry loop, since a
                // deterministic failure will never start succeeding on a
                // later try - if it DOES throw, this just quietly leaves
                // Butterchurn's own default (a reactive ring) on screen,
                // which is still a real, live, audio-reactive visual, just
                // not a curated preset. (The pop-out radio player is a
                // separate page on our own domain with no such CSP
                // restriction - see /radio-player in server.js, which
                // gets real preset cycling.)
                pickRandomMilkdropPreset();
            } catch (e) {
                console.error('[Wartorn] Milkdrop failed to initialize:', e.message, e.stack);
                milkdropViz = null; milkdropVizCanvas = null;
            }
            return milkdropViz;
        }
        function pickRandomMilkdropPreset() {
            if (!milkdropViz || !milkdropPresetKeys || !milkdropPresetKeys.length) return;
            const key = milkdropPresetKeys[Math.floor(Math.random() * milkdropPresetKeys.length)];
            try { milkdropViz.loadPreset(milkdropPresets[key], 1.5); } catch (e) {}
        }
        // Previously ran at full resolution on the assumption that
        // Butterchurn's WebGL rendering is GPU-bound and wouldn't compete
        // with audio the way the CPU-drawn 2D canvas effects were found to
        // on a real phone (see RADIO_VIZ_FRAME_MS above). That assumption
        // doesn't hold on every device - a report of audibly reduced
        // playback quality specifically while a visualizer is running
        // (2026-09-30) points at the same class of main-thread/GPU
        // contention, just on weaker hardware than whatever this was
        // originally verified against. WebGL fill-rate cost scales with
        // pixel count, so this scales the canvas down the same way the 2D
        // styles already do (RADIO_VIZ_RES_SCALE, further down) - less
        // aggressively (0.6 vs 0.5) since Milkdrop's actual imagery is
        // detail-dependent in a way the deliberately chunky/retro 2D
        // styles aren't, but still a real cut to per-frame GPU work.
        const MILKDROP_RES_SCALE = 0.6;
        function sizeMilkdropCanvas() {
            const canvas = document.getElementById('wt-radio-viz-milkdrop');
            if (!canvas || !canvas.parentElement) return;
            const rect = canvas.parentElement.getBoundingClientRect();
            const w = Math.max(1, Math.round(rect.width * MILKDROP_RES_SCALE));
            const h = Math.max(1, Math.round(rect.height * MILKDROP_RES_SCALE));
            if (canvas.width === w && canvas.height === h) return;
            canvas.width = w;
            canvas.height = h;
            if (milkdropViz) {
                try { milkdropViz.setRendererSize(w, h); }
                catch (e) { console.error('[Wartorn] Milkdrop setRendererSize failed:', e.message); }
            }
        }
        let milkdropRenderErrorLogged = false; // this runs at ~30fps - log a failure once, not every frame
        function renderMilkdropFrame(audio) {
            const viz = ensureMilkdropVisualizer();
            const canvas = document.getElementById('wt-radio-viz-milkdrop');
            if (!viz || !canvas) return;
            if (canvas.style.display === 'none') canvas.style.display = 'block';
            sizeMilkdropCanvas();
            if (!audio || audio.paused) return;
            try { viz.render(); }
            catch (e) {
                if (!milkdropRenderErrorLogged) {
                    milkdropRenderErrorLogged = true;
                    console.error('[Wartorn] Milkdrop render() failed:', e.message);
                }
            }
        }
        function hideMilkdropCanvasIfShown() {
            const canvas = document.getElementById('wt-radio-viz-milkdrop');
            if (canvas && canvas.style.display !== 'none') canvas.style.display = 'none';
        }

        // iOS Safari's HTMLMediaElement.volume setter is a documented
        // no-op - only the phone's physical volume buttons actually
        // change output there, audio.volume = x silently does nothing. A
        // GainNode isn't subject to that same restriction, so it's the
        // standard workaround - but that means wiring the REAL/audible
        // element into Web Audio via createMediaElementSource, which is
        // exactly the rerouting the visualizer's own shadow element
        // above exists to avoid. Scoped to iOS specifically (the one
        // platform actually confirmed to need it) rather than applied
        // everywhere "to be safe" - everywhere else, plain .volume works
        // and this never has to touch the primary element's graph at all.
        function wtIsIOS() { return /iP(hone|ad|od)/.test(navigator.userAgent); }
        let radioVolumeAudioCtx = null;
        let radioVolumeGain = null;
        function ensureRadioVolumeGain() {
            if (radioVolumeGain) return radioVolumeGain;
            try {
                const audio = getRadioAudioEl();
                radioVolumeAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
                const source = radioVolumeAudioCtx.createMediaElementSource(audio);
                radioVolumeGain = radioVolumeAudioCtx.createGain();
                radioVolumeGain.gain.value = safeGmGet('wt_radio_volume', 80) / 100;
                audio.volume = 1;
                source.connect(radioVolumeGain);
                radioVolumeGain.connect(radioVolumeAudioCtx.destination);
                if (radioVolumeAudioCtx.state === 'suspended') radioVolumeAudioCtx.resume();
            } catch (e) { radioVolumeGain = null; }
            return radioVolumeGain;
        }
        function primeRadioVolumeGraph() {
            ensureRadioVolumeGain();
            if (radioVolumeAudioCtx && radioVolumeAudioCtx.state === 'suspended') radioVolumeAudioCtx.resume().catch(() => {});
        }
        // v01 is 0-1.
        function setRadioVolume(v01) {
            const audio = getRadioAudioEl();
            if (!wtIsIOS()) { audio.volume = v01; return; }
            ensureRadioVolumeGain();
            if (radioVolumeGain) {
                radioVolumeGain.gain.value = v01;
                audio.volume = 1;
            } else {
                audio.volume = v01; // graph failed to init - best effort
            }
        }
        function getRadioVizStyleIndex() {
            // Off by default for anyone who's never touched this setting -
            // was defaulted to Milkdrop, which meant a first-time user got
            // a visualizer (and, before the shadow-element fix above, a
            // rerouted audio path) they never actually asked for. Looked
            // up by name rather than a hardcoded index so it keeps working
            // if RADIO_VIZ_STYLES ever gets reordered.
            return safeGmGet('wt_radio_viz_style', RADIO_VIZ_STYLES.indexOf('off'));
        }
        let radioVizRunning = false;
        function startRadioViz(canvas) {
            if (radioVizRunning) return;
            const analyser = ensureRadioAnalyser();
            if (!analyser) return;
            radioVizRunning = true;
            const bufferLen = analyser.frequencyBinCount;
            const freqData = new Uint8Array(bufferLen);
            const timeData = new Uint8Array(bufferLen);
            const ctx2d = canvas.getContext('2d');

            // Persisted across frames (not re-created inside draw()) -
            // plasma needs a running clock, and tunnel needs its
            // particles to keep moving from wherever they were last
            // frame rather than resetting every tick.
            let plasmaTime = 0;
            const TUNNEL_COUNT = 60;
            const tunnelParticles = Array.from({ length: TUNNEL_COUNT }, () => ({
                angle: Math.random() * Math.PI * 2,
                dist: Math.random(),
                hue: Math.random() * 360
            }));
            // strobe/ripple both peak-detect bass hits rather than
            // reacting to raw loudness every frame - without it they'd
            // just read as a continuous wash/pulse instead of distinct
            // hits landing on the actual beat.
            //
            // Two earlier versions compared against a rolling AVERAGE
            // (pulled up by every loud frame including the hits
            // themselves, so it eventually converges and stops firing) and
            // then a rolling MINIMUM with thresholds guessed without ever
            // seeing this stream's actual bass-energy numbers - which
            // turned out too strict and stopped it firing at all. Rather
            // than guess a fourth set of numbers blind, this keeps the
            // local-minimum idea (still the right shape - it can't
            // converge toward the peaks the way an average does) but with
            // a much lower bar, AND a hard fallback: if genuinely nothing
            // has cleared even that low bar in 3s, fire anyway off
            // whatever's loudest in the recent window. That fallback means
            // this literally cannot go silent for more than ~3s regardless
            // of how far off these specific thresholds still are for this
            // stream's real dynamics.
            function makeBeatDetector() {
                const HISTORY_LEN = 24; // ~0.8s at 30fps
                const history = [];
                let cooldownUntil = 0;
                let lastHitTs = 0;
                return (value, nowTs) => {
                    history.push(value);
                    if (history.length > HISTORY_LEN) history.shift();
                    const floor = Math.min(...history);
                    const peak = Math.max(...history);
                    const cooledDown = nowTs >= cooldownUntil;
                    let isHit = cooledDown && value > floor + 0.03 && value > peak * 0.7;
                    if (!isHit && cooledDown && nowTs - lastHitTs > 3000 && peak > 0.02) {
                        isHit = value >= peak * 0.85;
                    }
                    if (isHit) { cooldownUntil = nowTs + 150; lastHitTs = nowTs; }
                    return isHit;
                };
            }
            const strobeBeat = makeBeatDetector();
            const rippleBeat = makeBeatDetector();
            let strobeFlash = 0, strobeHue = 0;
            const ripples = [];
            const RAIN_COLS = 24;
            const rainDrops = Array.from({ length: RAIN_COLS }, () => Math.random() * 300);
            function avgEnergy(data) {
                let sum = 0;
                for (let i = 0; i < data.length; i++) sum += data[i];
                return (sum / data.length) / 255;
            }
            function bassEnergy(data) {
                const n = Math.max(1, Math.floor(data.length * 0.12));
                let sum = 0;
                for (let i = 0; i < n; i++) sum += data[i];
                return (sum / n) / 255;
            }

            // Canvas drawing and audio decoding/output share the same
            // main thread on a phone, and this was found to visibly
            // stutter both the visuals AND the audio itself on a real
            // device (Galaxy S23 Ultra) once running unthrottled at
            // whatever refresh rate the display panel drives
            // requestAnimationFrame at (many modern phones are 90-120Hz,
            // not 60). A background visual effect doesn't need to match
            // that - capping it to 30fps roughly halves (or more) the
            // per-second drawing work with no real visual cost.
            const RADIO_VIZ_FRAME_MS = 1000 / 30;
            let lastVizDrawTs = 0;
            function draw(ts) {
                // Self-terminates once the panel (and this exact canvas)
                // is gone, same pattern as the other radio timers here.
                if (!document.body.contains(canvas)) { radioVizRunning = false; return; }
                requestAnimationFrame(draw);
                if (ts - lastVizDrawTs < RADIO_VIZ_FRAME_MS) return;
                lastVizDrawTs = ts;

                const styleIdx = getRadioVizStyleIndex();
                const audio = radioAudioEl;
                const style = RADIO_VIZ_STYLES[styleIdx];

                // Milkdrop draws on its own separate WebGL canvas (see
                // ensureMilkdropVisualizer above) - handled entirely apart
                // from the shared 2D canvas the rest of these styles use,
                // including its own paused/off checks, so it returns
                // before ever touching ctx2d.
                if (style === 'milkdrop') {
                    canvas.style.display = 'none';
                    renderMilkdropFrame(audio);
                    return;
                }
                hideMilkdropCanvasIfShown();
                canvas.style.display = 'block';

                ctx2d.clearRect(0, 0, canvas.width, canvas.height);
                if (styleIdx === 0 || !audio || audio.paused) return;

                if (style === 'bars') {
                    analyser.getByteFrequencyData(freqData);
                    const barW = canvas.width / bufferLen;
                    for (let i = 0; i < bufferLen; i++) {
                        const v = freqData[i] / 255;
                        const h = v * canvas.height;
                        ctx2d.fillStyle = `hsl(${180 + v * 90}, 85%, 55%)`;
                        ctx2d.fillRect(i * barW, canvas.height - h, Math.max(1, barW - 1), h);
                    }
                } else if (style === 'wave') {
                    analyser.getByteTimeDomainData(timeData);
                    ctx2d.strokeStyle = '#00e5ff';
                    ctx2d.lineWidth = 2;
                    ctx2d.beginPath();
                    const sliceW = canvas.width / bufferLen;
                    for (let i = 0; i < bufferLen; i++) {
                        const v = (timeData[i] / 128) - 1;
                        const y = (canvas.height / 2) + v * (canvas.height / 2);
                        if (i === 0) ctx2d.moveTo(0, y); else ctx2d.lineTo(i * sliceW, y);
                    }
                    ctx2d.stroke();
                } else if (style === 'dots') {
                    analyser.getByteFrequencyData(freqData);
                    const cols = 16, rows = 8;
                    const cw = canvas.width / cols, ch = canvas.height / rows;
                    for (let c = 0; c < cols; c++) {
                        const v = freqData[Math.floor(c * bufferLen / cols)] / 255;
                        const litRows = Math.round(v * rows);
                        for (let r = 0; r < rows; r++) {
                            const lit = r >= rows - litRows;
                            ctx2d.fillStyle = lit ? `hsl(${180 + (r / rows) * 130}, 85%, 55%)` : 'rgba(255,255,255,0.04)';
                            ctx2d.fillRect(c * cw + 2, r * ch + 2, Math.max(1, cw - 4), Math.max(1, ch - 4));
                        }
                    }
                } else if (style === 'plasma') {
                    // Classic demoscene-style plasma - a sum of offset sine
                    // waves mapped to hue, sped up by how loud the stream
                    // currently is. Drawn on a chunky grid rather than
                    // per-pixel (a full-res version would be thousands of
                    // fillRect calls a frame) - the blockiness fits the
                    // "old school" look anyway rather than fighting it.
                    analyser.getByteFrequencyData(freqData);
                    const energy = avgEnergy(freqData);
                    plasmaTime += 0.02 + energy * 0.06;
                    const cell = 22;
                    for (let y = 0; y < canvas.height; y += cell) {
                        for (let x = 0; x < canvas.width; x += cell) {
                            const val = Math.sin(x * 0.018 + plasmaTime) +
                                        Math.sin(y * 0.022 + plasmaTime * 1.3) +
                                        Math.sin((x + y) * 0.012 + plasmaTime * 0.7) +
                                        energy * 2.5;
                            const hue = ((val * 60) + plasmaTime * 25) % 360;
                            ctx2d.fillStyle = `hsl(${hue < 0 ? hue + 360 : hue}, 85%, ${40 + energy * 20}%)`;
                            ctx2d.fillRect(x, y, cell, cell);
                        }
                    }
                } else if (style === 'kaleido') {
                    // A rotating radial burst - one wedge of spectrum bars
                    // repeated/mirrored around the center, spinning faster
                    // the louder the stream gets. Same frequency data as
                    // "bars", just wrapped around a circle instead of laid
                    // out in a line.
                    analyser.getByteFrequencyData(freqData);
                    const energy = avgEnergy(freqData);
                    plasmaTime += 0.005 + energy * 0.03;
                    const cx = canvas.width / 2, cy = canvas.height / 2;
                    const maxR = Math.min(canvas.width, canvas.height) * 0.48;
                    const spokes = 32;
                    ctx2d.save();
                    ctx2d.translate(cx, cy);
                    ctx2d.rotate(plasmaTime);
                    for (let i = 0; i < spokes; i++) {
                        const v = freqData[Math.floor(i * bufferLen / spokes)] / 255;
                        const len = 20 + v * maxR;
                        ctx2d.rotate((Math.PI * 2) / spokes);
                        ctx2d.fillStyle = `hsl(${(i / spokes) * 360}, 85%, 55%)`;
                        ctx2d.fillRect(0, -6, len, 12);
                    }
                    ctx2d.restore();
                } else if (style === 'tunnel') {
                    // Warp-speed particle field - each dot crawls outward
                    // from center every frame and snaps back to the middle
                    // once it passes the edge, sized up as it "approaches"
                    // for a rough sense of depth. Speed is tied to bass
                    // energy specifically (not the whole spectrum) since
                    // that's usually where a track's actual beat lives.
                    analyser.getByteFrequencyData(freqData);
                    const bassNow = bassEnergy(freqData);
                    const cx = canvas.width / 2, cy = canvas.height / 2;
                    const maxDist = Math.max(canvas.width, canvas.height) * 0.7;
                    ctx2d.fillStyle = 'rgba(0,0,0,0.25)';
                    ctx2d.fillRect(0, 0, canvas.width, canvas.height);
                    for (const p of tunnelParticles) {
                        p.dist += (2 + bassNow * 14) * (0.3 + p.dist / maxDist);
                        if (p.dist > maxDist) { p.dist = 0; p.angle = Math.random() * Math.PI * 2; p.hue = Math.random() * 360; }
                        const x = cx + Math.cos(p.angle) * p.dist;
                        const y = cy + Math.sin(p.angle) * p.dist;
                        const size = 1 + (p.dist / maxDist) * 5;
                        ctx2d.fillStyle = `hsl(${p.hue}, 85%, 60%)`;
                        ctx2d.beginPath();
                        ctx2d.arc(x, y, size, 0, Math.PI * 2);
                        ctx2d.fill();
                    }
                } else if (style === 'orbit') {
                    // Same per-bin frequency data as "bars", laid out as
                    // fixed spokes around a static ring instead of a line -
                    // a classic circular EQ look, and (unlike kaleido) it
                    // doesn't spin, so it reads more like a calm dial than
                    // a burst.
                    analyser.getByteFrequencyData(freqData);
                    const cx = canvas.width / 2, cy = canvas.height / 2;
                    const baseR = Math.min(canvas.width, canvas.height) * 0.22;
                    const maxLen = Math.min(canvas.width, canvas.height) * 0.26;
                    const spokes = 48;
                    for (let i = 0; i < spokes; i++) {
                        const v = freqData[Math.floor(i * bufferLen / spokes)] / 255;
                        const angle = (i / spokes) * Math.PI * 2;
                        const len = baseR + v * maxLen;
                        ctx2d.strokeStyle = `hsl(${180 + v * 140}, 85%, 55%)`;
                        ctx2d.lineWidth = 3;
                        ctx2d.beginPath();
                        ctx2d.moveTo(cx + Math.cos(angle) * baseR, cy + Math.sin(angle) * baseR);
                        ctx2d.lineTo(cx + Math.cos(angle) * len, cy + Math.sin(angle) * len);
                        ctx2d.stroke();
                    }
                } else if (style === 'strobe') {
                    // Deliberately the odd one out - no bars/particles at
                    // all, just a full-canvas color flash on bass hits,
                    // like a simple beat strobe.
                    analyser.getByteFrequencyData(freqData);
                    const bassNow = bassEnergy(freqData);
                    if (strobeBeat(bassNow, ts)) {
                        strobeHue = Math.random() * 360;
                        strobeFlash = 1;
                    } else {
                        strobeFlash *= 0.85;
                    }
                    ctx2d.fillStyle = `hsla(${strobeHue}, 90%, 55%, ${strobeFlash * 0.6})`;
                    ctx2d.fillRect(0, 0, canvas.width, canvas.height);
                } else if (style === 'rain') {
                    // "Digital rain" - one falling column per (downsampled)
                    // frequency bin, speed and brightness tied to that
                    // bin's current energy so louder frequencies visibly
                    // fall faster and brighter instead of everything
                    // dropping at the same random rate.
                    analyser.getByteFrequencyData(freqData);
                    ctx2d.fillStyle = 'rgba(0,0,0,0.2)';
                    ctx2d.fillRect(0, 0, canvas.width, canvas.height);
                    const colW = canvas.width / RAIN_COLS;
                    for (let c = 0; c < RAIN_COLS; c++) {
                        const v = freqData[Math.floor(c * bufferLen / RAIN_COLS)] / 255;
                        rainDrops[c] += 2 + v * 12;
                        if (rainDrops[c] > canvas.height) rainDrops[c] = 0;
                        ctx2d.fillStyle = `hsla(${140 + v * 40}, 90%, ${50 + v * 30}%, ${0.5 + v * 0.5})`;
                        ctx2d.fillRect(c * colW + 1, rainDrops[c], Math.max(1, colW - 2), 14 + v * 20);
                    }
                } else if (style === 'ripple') {
                    // Concentric rings expanding from center, spawned on
                    // bass hits (same peak-detection as strobe) rather than
                    // continuously, so distinct beats read as distinct
                    // rings instead of blurring into one pulsing blob.
                    analyser.getByteFrequencyData(freqData);
                    const bassNow = bassEnergy(freqData);
                    if (rippleBeat(bassNow, ts)) {
                        ripples.push({ r: 0, hue: Math.random() * 360 });
                        if (ripples.length > 8) ripples.shift();
                    }
                    const cx = canvas.width / 2, cy = canvas.height / 2;
                    const maxR = Math.max(canvas.width, canvas.height) * 0.6;
                    for (let i = ripples.length - 1; i >= 0; i--) {
                        const rp = ripples[i];
                        rp.r += 6;
                        if (rp.r > maxR) { ripples.splice(i, 1); continue; }
                        ctx2d.strokeStyle = `hsla(${rp.hue}, 85%, 60%, ${1 - rp.r / maxR})`;
                        ctx2d.lineWidth = 3;
                        ctx2d.beginPath();
                        ctx2d.arc(cx, cy, rp.r, 0, Math.PI * 2);
                        ctx2d.stroke();
                    }
                }
            }
            // Always entered via rAF (never called directly) so the very
            // first invocation already has a real timestamp to compare
            // against - a bare draw() call would pass ts as undefined,
            // and undefined - 0 is NaN, which fails every < comparison
            // afterward and would leave the throttle permanently broken.
            requestAnimationFrame(draw);
        }
        function maybeAutoResumeRadio() {
            const wasPlaying = safeGmGet('wt_radio_playing', false);
            const lastActive = safeGmGet('wt_radio_last_active_ts', 0);
            if (!wasPlaying || (Date.now() - lastActive) >= RADIO_RESUME_WINDOW_MS) return;
            const audio = getRadioAudioEl();
            // Claims before resuming, same as every other place that
            // starts playback - if another tab/device already won the
            // claim (e.g. it auto-resumed first, or someone's actively
            // listening there), this one quietly stays paused instead of
            // doubling up.
            const tryResume = () => claimRadioLock().then(granted => { if (granted) audio.play().catch(() => {}); });
            tryResume();
            // Browsers can block autoplay on a fresh page load with no
            // gesture yet on THIS specific page - same situation
            // unlockAudioContext() already handles for the sound alerts,
            // so this piggybacks on the identical fallback: resume on
            // whatever gesture happens first.
            ['click', 'keydown', 'mousedown', 'touchstart'].forEach(evt =>
                document.addEventListener(evt, tryResume, { once: true, passive: true }));
        }

        // Pop-out: hands playback off to a real separate window (see
        // GET /radio-player) for anyone who'd rather have it survive
        // Torn navigation directly instead of relying on the in-page
        // player's reconnect-on-reload trick above. Only one of the two
        // is ever meant to be making sound at a time - opening the
        // pop-out pauses the in-page element first (which also flips
        // wt_radio_playing to false via its own pause listener, so a
        // later Torn page load won't try to auto-resume the in-page
        // copy and end up with both playing at once).
        let radioPopoutWin = null;
        let radioPopoutPoll = null;
        let radioNpInterval = null;
        let radioVisibilityHandler = null;
        function isRadioPoppedOut() {
            return !!radioPopoutWin && !radioPopoutWin.closed;
        }
        // onStateChange(deniedMsg) - called with a message string if the
        // claim was refused (nothing opened), or with no argument on a
        // real state change (opened, or later closed).
        function openRadioPopout(onStateChange) {
            if (isRadioPoppedOut()) { radioPopoutWin.focus(); return; }
            claimRadioLock().then(granted => {
                if (!granted) {
                    if (onStateChange) onStateChange('Already playing on another tab/device');
                    return;
                }
                const audio = getRadioAudioEl();
                // Paused, not released - the claim stays held on this
                // instance's behalf for as long as the pop-out stays
                // open (ensureRadioLockRenewal treats isRadioPoppedOut()
                // as "still active" too), so nothing else can start
                // playing elsewhere while this window is up. Muted too,
                // as a belt-and-suspenders guarantee of actual silence -
                // cleared again by the toggle button's own resume branch
                // below, the only place that's meant to bring this copy
                // back to life while popped out is impossible anyway
                // (its click handler bails immediately if isRadioPoppedOut()).
                audio.pause();
                audio.muted = true;
                // Reads the persisted slider setting, not audio.volume
                // directly - on iOS specifically, setRadioVolume's GainNode
                // workaround pins audio.volume at 1 for the rest of that
                // element's life once it's ever been touched (see
                // setRadioVolume above), so reading it here would hand the
                // pop-out 100% regardless of where the slider actually is.
                // Harmless to always read it this way even on platforms
                // where audio.volume would've been accurate too.
                const vol = safeGmGet('wt_radio_volume', 80);
                // No window-feature string (width/height/etc.) - that's
                // what tells the browser to open a separate popup window
                // rather than a normal tab. A bare window.open(url, name)
                // opens as a tab, and still reuses the same one by name
                // on a later click instead of opening duplicates.
                radioPopoutWin = window.open(`${WARTORN_HOST}/radio-player?volume=${vol}`, 'wt_radio_player');
                if (radioPopoutWin) radioPopoutWin.focus();
                ensureRadioLockRenewal();
                // Closes the panel window outright (not just its
                // contents) and hides its side button entirely - both
                // reappear in the poll below the moment the pop-out
                // closes, but while it's open there's nothing useful for
                // either to show or do.
                if (openWindows.has('radio')) closePanelWindow('radio');
                const sideBtn = document.getElementById('wt-radio-side-btn');
                if (sideBtn) sideBtn.style.display = 'none';
                if (onStateChange) onStateChange();
                if (radioPopoutPoll) clearInterval(radioPopoutPoll);
                radioPopoutPoll = setInterval(() => {
                    if (!isRadioPoppedOut()) {
                        clearInterval(radioPopoutPoll);
                        radioPopoutPoll = null;
                        releaseRadioLock();
                        const sideBtn2 = document.getElementById('wt-radio-side-btn');
                        if (sideBtn2) sideBtn2.style.display = 'flex';
                        // Resume in-page the moment the pop-out is gone -
                        // claims first, same as every other place that
                        // starts playback, in case something else (another
                        // tab/device) beat it to the lock in the meantime.
                        audio.muted = false;
                        reconnectRadioSrc(audio);
                        audio.load();
                        claimRadioLock().then(g => { if (g) audio.play().catch(() => {}); });
                        openPanelWindow('radio');
                        if (onStateChange) onStateChange();
                    }
                }, 1000);
            });
        }
        function fetchRadioStats(cb) {
            try {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: RADIO_STATS_URL,
                    timeout: 8000,
                    onload: (res) => {
                        try { cb(JSON.parse(res.responseText)); }
                        catch (e) { cb(null); }
                    },
                    onerror: () => cb(null),
                    ontimeout: () => cb(null)
                });
            } catch (e) { cb(null); }
        }
        // Cover art via Apple's public iTunes Search API - free, no key,
        // Routed through Wartorn's own server-side cache (GET
        // /api/public/radio-art) rather than iTunes directly - the
        // station's rotation is finite, so the same title keeps coming
        // back around and only ever needs looking up once across every
        // listener, not once per listener per play.
        function fetchAlbumArt(songtitle, cb) {
            try {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: `${WARTORN_HOST}/api/public/radio-art?title=${encodeURIComponent(songtitle)}`,
                    timeout: 8000,
                    onload: (res) => {
                        try {
                            const data = JSON.parse(res.responseText) || {};
                            cb({ url: data.url || null, year: data.year || null });
                        } catch (e) { cb({ url: null, year: null }); }
                    },
                    onerror: () => cb({ url: null, year: null }),
                    ontimeout: () => cb({ url: null, year: null })
                });
            } catch (e) { cb({ url: null, year: null }); }
        }

        function renderRadioPanel() {
            const body = document.getElementById('wt-panel-body-radio');
            if (!body) return;
            const audio = getRadioAudioEl();
            const poppedOut = isRadioPoppedOut();
            // The side button that opens this whole panel stays in the DOM
            // across renders (built once, not part of body.innerHTML) - has
            // to be hidden/shown here in lockstep with the panel body
            // rather than only ever set once at creation.
            const sideBtn = document.getElementById('wt-radio-side-btn');
            if (sideBtn) sideBtn.style.display = poppedOut ? 'none' : 'flex';
            // Completely replaces the player UI while popped out, rather
            // than showing the normal controls faded/disabled - none of
            // them (toggle/volume/visualizer) do anything meaningful
            // here once playback has genuinely moved to the separate tab,
            // so a dead-looking control set was just confusing.
            if (poppedOut) {
                body.innerHTML = `<div style="padding:24px 10px; text-align:center; display:flex; flex-direction:column; align-items:center; gap:12px;">
                    <img src="${RADIO_LOGO_URL}" style="width:56px; height:56px; border-radius:8px; object-fit:contain; opacity:0.5;">
                    <div style="color:#888; font-size:0.85em;">Playing in a separate tab</div>
                    <span id="wt-radio-popout" style="color:#00e5ff; font-size:0.8em; cursor:pointer; text-decoration:underline;">↗ Switch to that tab</span>
                </div>`;
                const switchBtn = document.getElementById('wt-radio-popout');
                switchBtn.addEventListener('click', () => openRadioPopout(renderRadioPanel));
                return;
            }
            // Reads the persisted slider setting, not audio.volume
            // directly - on iOS, setRadioVolume's GainNode workaround
            // pins audio.volume at 1 for the rest of that element's life
            // once it's ever been touched (see setRadioVolume below), so
            // this would otherwise show 100% there regardless of where
            // the slider actually is. Harmless to always read it this way.
            const volume = safeGmGet('wt_radio_volume', 80);
            const vizStyleIdx = getRadioVizStyleIndex();
            body.innerHTML = `<div style="position:relative; padding:10px 0;">
                <canvas id="wt-radio-viz" style="position:absolute; inset:0; width:100%; height:100%; z-index:0; border-radius:8px; pointer-events:none;"></canvas>
                <canvas id="wt-radio-viz-milkdrop" style="display:none; position:absolute; inset:0; width:100%; height:100%; z-index:0; border-radius:8px; pointer-events:none;"></canvas>
                <div style="position:relative; z-index:1; display:flex; flex-direction:column; gap:12px;">
                    <div style="display:flex; gap:12px; align-items:flex-start;">
                        <div id="wt-radio-art-wrap" style="flex:0 0 100px; width:100px; height:100px; border-radius:8px; overflow:hidden; background:#252525; display:flex; align-items:center; justify-content:center; box-shadow:0 2px 10px rgba(0,0,0,0.5);"><img src="${RADIO_LOGO_URL}" style="width:100%; height:100%; object-fit:contain;"></div>
                        <div style="flex:1; min-width:0; display:flex; flex-direction:column; gap:3px; justify-content:center;">
                            <div id="wt-radio-title" style="color:#fff; font-weight:bold; font-size:0.85em; line-height:1.3; min-height:1.2em;">Loading…</div>
                            <div id="wt-radio-artist" style="color:#aaa; font-size:0.8em; line-height:1.3; min-height:1.1em;"></div>
                            <div id="wt-radio-year" style="color:#666; font-size:0.75em; line-height:1.3; min-height:1.1em;"></div>
                            <div style="display:flex; gap:6px; margin-top:6px;">
                                <span id="wt-radio-toggle" style="width:38px; height:38px; border-radius:50%; background:#252525; border:2px solid #00e5ff; display:flex; align-items:center; justify-content:center; font-size:1.1em; cursor:pointer; opacity:${poppedOut ? '0.4' : '1'};">${audio.paused ? '▶️' : '⏸️'}</span>
                                <span id="wt-radio-viz-btn" title="Visualizer: ${RADIO_VIZ_STYLES[vizStyleIdx]}" style="width:38px; height:38px; border-radius:50%; background:#252525; border:1px solid #444; display:flex; align-items:center; justify-content:center; font-size:1em; cursor:pointer;">📊</span>
                            </div>
                        </div>
                    </div>
                    <div style="display:flex; align-items:center; gap:8px; width:100%;">
                        <span style="font-size:0.9em;">🔉</span>
                        <input id="wt-radio-volume" type="range" min="0" max="100" value="${volume}" style="flex:1;">
                        <span id="wt-radio-volume-label" style="color:#888; font-size:0.8em; width:32px; text-align:right;">${volume}%</span>
                    </div>
                    <span id="wt-radio-popout" style="color:#00e5ff; font-size:0.8em; cursor:pointer; text-decoration:underline; opacity:0.85; text-align:center;">${poppedOut ? '↗ Playing in a tab' : '↗ Open in a tab'}</span>
                </div>
            </div>`;

            const toggleBtn = document.getElementById('wt-radio-toggle');
            toggleBtn.addEventListener('click', () => {
                if (isRadioPoppedOut()) return;
                if (audio.paused) {
                    toggleBtn.innerText = '⏳';
                    claimRadioLock().then(granted => {
                        if (!granted) {
                            toggleBtn.innerText = '▶️';
                            const titleEl = document.getElementById('wt-radio-title');
                            if (titleEl) titleEl.innerText = 'Already playing on another tab/device';
                            return;
                        }
                        // Force a genuinely fresh connection rather than
                        // resuming this same element from wherever it left
                        // off in the browser's own buffer (common when this
                        // was just paused a while ago - e.g. the pop-out
                        // auto-pauses this one while it's open) - a live
                        // stream should always resume at the current live
                        // position, not mid-playback from whenever it was
                        // paused.
                        // iOS only lets an AudioContext start from a real tap - slider 'input'
                        // events don't count - so the volume graph is built and resumed here.
                        if (wtIsIOS()) primeRadioVolumeGraph();
                        reconnectRadioSrc(audio);
                        audio.load();
                        audio.muted = false;
                        audio.play().catch(() => { toggleBtn.innerText = '▶️'; });
                    });
                } else {
                    audio.pause();
                    releaseRadioLock();
                }
            });
            const volumeSlider = document.getElementById('wt-radio-volume');
            if (wtIsIOS()) ['pointerdown', 'touchstart'].forEach(ev => volumeSlider.addEventListener(ev, primeRadioVolumeGraph, { passive: true }));
            volumeSlider.addEventListener('input', (e) => {
                const v = parseInt(e.target.value, 10);
                setRadioVolume(v / 100);
                safeGmSet('wt_radio_volume', v);
                const label = document.getElementById('wt-radio-volume-label');
                if (label) label.innerText = v + '%';
            });

            // Visualizer button cycles off -> bars -> wave -> dots -> off.
            // The canvas is sized here (once, on open) rather than on
            // every frame - side panels don't resize while open.
            const vizCanvas = document.getElementById('wt-radio-viz');
            const vizBtn = document.getElementById('wt-radio-viz-btn');
            // Drawn at half resolution and stretched to fill via CSS
            // (position:absolute; inset:0 already does that regardless
            // of the canvas's own internal pixel dimensions) - a quarter
            // of the pixels/cells to touch every frame for a background
            // effect that's already chunky/retro by design, so the
            // softer upscale isn't really noticeable. Halves real
            // drawing work on top of the 30fps cap above.
            const RADIO_VIZ_RES_SCALE = 0.5;
            function sizeVizCanvas() {
                if (!vizCanvas || !vizCanvas.parentElement) return;
                const rect = vizCanvas.parentElement.getBoundingClientRect();
                vizCanvas.width = rect.width * RADIO_VIZ_RES_SCALE;
                vizCanvas.height = rect.height * RADIO_VIZ_RES_SCALE;
            }
            sizeVizCanvas();
            // Starting the draw loop is deferred until either the button
            // is actually clicked, OR (here) a non-off style was already
            // saved from a previous session. ensureRadioAnalyser no longer
            // touches the real/audible element at all (see its own
            // comment above - it wires up a separate silent shadow
            // element instead), but it still shouldn't run at all for
            // someone who's never touched this button - no reason to open
            // a second live connection to the stream, spin up an
            // AudioContext, etc. for a visualizer nobody asked for. The
            // whole point of remembering the choice is that someone who
            // DID turn it on before shouldn't have to click through the
            // cycle again on every fresh page load just to get back to
            // what they had.
            if (getRadioVizStyleIndex() > 0) startRadioViz(vizCanvas);
            vizBtn.addEventListener('click', () => {
                const next = (getRadioVizStyleIndex() + 1) % RADIO_VIZ_STYLES.length;
                safeGmSet('wt_radio_viz_style', next);
                vizBtn.title = 'Visualizer: ' + RADIO_VIZ_STYLES[next];
                vizBtn.style.background = next === 0 ? '#252525' : 'rgba(0,229,255,0.15)';
                if (next > 0) startRadioViz(vizCanvas);
            });

            const popoutBtn = document.getElementById('wt-radio-popout');
            popoutBtn.addEventListener('click', () => {
                openRadioPopout((deniedMsg) => {
                    if (deniedMsg) {
                        const titleEl = document.getElementById('wt-radio-title');
                        if (titleEl) titleEl.innerText = deniedMsg;
                        return;
                    }
                    // Fired both right after opening and again once the
                    // pop-out window is later closed - re-render is cheap
                    // here (unlike the ticking case above) since it's only
                    // ever triggered by an actual state change, not a timer.
                    renderRadioPanel();
                });
            });

            // Reflects buffering/playing/paused/error state on the one
            // button in place, rather than a full re-render (this panel
            // is ticking:false specifically so an active drag on the
            // volume slider above never gets wiped out mid-gesture).
            audio.onwaiting = () => { if (!isRadioPoppedOut()) toggleBtn.innerText = '⏳'; };
            audio.onplaying = () => { if (!isRadioPoppedOut()) toggleBtn.innerText = '⏸️'; };
            audio.onpause = () => { if (!isRadioPoppedOut()) toggleBtn.innerText = '▶️'; };
            // 'waiting' (buffering) doesn't always get a matching
            // 'playing' afterward for a live stream once real data
            // starts flowing again - leaving the icon stuck on the
            // hourglass even though audio is genuinely playing fine
            // underneath. 'timeupdate' only fires while currentTime is
            // actually advancing, so it's a reliable way to self-correct
            // a stale icon rather than trusting that one specific event
            // always shows up.
            audio.ontimeupdate = () => { if (!isRadioPoppedOut() && !audio.paused) toggleBtn.innerText = '⏸️'; };
            audio.onerror = () => {
                if (isRadioPoppedOut()) return;
                toggleBtn.innerText = '▶️';
                const titleEl = document.getElementById('wt-radio-title');
                if (titleEl) titleEl.innerText = 'Stream error - try again';
            };

            // Self-terminates once the panel closes (its own body node
            // stops existing) rather than needing closePanelWindow() to
            // know about every panel's own extra timers. Also cleared and
            // restarted here on every render (not just the first), since
            // the pop-out toggle re-renders this same open panel in place -
            // without clearing the old one first, each toggle would stack
            // another redundant polling interval on top of it.
            stopRadioPolling();
            // Only re-queries iTunes when the song actually changes, not
            // on every 30s stats poll - the title is usually unchanged
            // between polls, and there's no reason to repeat the same
            // art/year lookup for a song already showing.
            let lastArtTitle = null;
            function setArt(url) {
                const artWrap = document.getElementById('wt-radio-art-wrap');
                if (!artWrap) return;
                // The logo (used whenever there's no real track art) is a
                // 400x100 wide banner, not a square icon like real cover
                // art - cover would crop most of it away/distort it into
                // this square box, so it gets "contain" (letterboxed,
                // whole thing visible) while real art keeps "cover" (a
                // clean full-bleed fill, since those are already ~square).
                const isLogo = !url;
                artWrap.innerHTML = `<img src="${url || RADIO_LOGO_URL}" style="width:100%; height:100%; object-fit:${isLogo ? 'contain' : 'cover'};">`;
            }
            // Shared by both self-termination checks below - stops the
            // interval AND removes the visibilitychange listener together,
            // so closing the panel doesn't leave that listener firing
            // (and immediately no-op-ing) for the rest of the page's life.
            function stopRadioPolling() {
                if (radioNpInterval) clearInterval(radioNpInterval);
                if (radioVisibilityHandler) { document.removeEventListener('visibilitychange', radioVisibilityHandler); radioVisibilityHandler = null; }
            }
            function refreshNowPlaying() {
                const titleEl = document.getElementById('wt-radio-title');
                if (!titleEl) { stopRadioPolling(); return; }
                fetchRadioStats((stats) => {
                    const titleEl2 = document.getElementById('wt-radio-title');
                    const artistEl = document.getElementById('wt-radio-artist');
                    const yearEl = document.getElementById('wt-radio-year');
                    if (!titleEl2) { stopRadioPolling(); return; }

                    // songtitle comes as "Artist - Track" - swapped here
                    // since the ask was title first, artist second.
                    // "Radio Tesseract - Live" specifically is the
                    // station's own generic placeholder (no real
                    // per-track metadata right now - a talk segment, a
                    // gap between tracks), not an actual song - treated
                    // as no title at all rather than parsed into a
                    // nonsense "Live" track by "Radio Tesseract" sent
                    // straight to the art lookup.
                    let raw = stats && stats.songtitle;
                    if (raw && /^radio tesseract\s*-\s*live$/i.test(raw.trim())) raw = '';
                    const dashIdx = raw ? raw.indexOf(' - ') : -1;
                    const artist = dashIdx > 0 ? raw.slice(0, dashIdx) : '';
                    const track = dashIdx > 0 ? raw.slice(dashIdx + 3) : (raw || '');

                    if (track) {
                        titleEl2.innerText = track;
                        if (artistEl) artistEl.innerText = artist;
                        if (yearEl && raw !== lastArtTitle) yearEl.innerText = '';
                        if (raw !== lastArtTitle) {
                            lastArtTitle = raw;
                            fetchAlbumArt(raw, (result) => {
                                // Bail if the song (or panel) has already
                                // moved on by the time this resolves -
                                // an in-flight lookup for the PREVIOUS
                                // song shouldn't overwrite newer art/year.
                                if (lastArtTitle !== raw || !document.getElementById('wt-radio-art-wrap')) return;
                                setArt(result.url);
                                const yearEl2 = document.getElementById('wt-radio-year');
                                if (yearEl2) yearEl2.innerText = result.year || '';
                            });
                        }
                    } else {
                        titleEl2.innerText = 'Tesseract Radio';
                        if (artistEl) artistEl.innerText = '';
                        if (yearEl) yearEl.innerText = '';
                        if (lastArtTitle !== null) { lastArtTitle = null; setArt(null); }
                    }
                });
            }
            refreshNowPlaying();
            radioNpInterval = setInterval(refreshNowPlaying, 30000);
            // A backgrounded browser tab gets its setInterval throttled by
            // the browser (Chrome clamps inactive tabs to roughly once a
            // minute or slower) - Torn is frequently open in a background
            // tab while someone works in another one, so the 30s interval
            // above can silently stretch out to well over a minute without
            // this. Catching document.visibilitychange and refreshing
            // immediately the moment the tab is looked at again is what
            // actually fixes "stale mid-song" and "missed a track change" -
            // both are explained by a throttled timer quietly falling
            // behind while the tab wasn't in focus, not by anything wrong
            // with the station's own metadata (verified live - it does
            // report real per-track titles).
            radioVisibilityHandler = () => {
                if (document.visibilityState === 'visible') refreshNowPlaying();
            };
            document.addEventListener('visibilitychange', radioVisibilityHandler);
        }

        injectSidePanels();

        // --- MODULE: TRAVEL SCREEN OC NAG ---
        // Warns big and loud if the player's organized crime will become
        // ready to execute within the time it'd take them to fly to
        // their farthest destination - a plane ride can't be cut short,
        // so they'd otherwise only find out it went stale (or someone
        // else stepped in) after landing. Checked once per Travel-screen
        // page load (see /api/companion/oc-nag-check, which does the
        // real work server-side) - Torn does a real page navigation for
        // every click to a new page, so there's no continuous poll to
        // stop here and no risk of re-nagging the same visit.
        //
        // The URL here (sid=travel) never changes across "booking a
        // ticket," "in the air," and "landed abroad" - Torn just swaps
        // what's rendered underneath it. "Don't fly yet" only makes
        // sense in the first of those, so oc-nag-check itself (not this
        // client-side check, which has no way to tell them apart) skips
        // the nag whenever member_stats.status_state already reads
        // Traveling or Abroad.
        if (/sid=travel/.test(window.location.href)) {
            fetchFromWartorn('oc-nag-check').then(data => {
                if (!data || !data.nag) return;
                showOcNagModal(data);
            }).catch(() => {});
        }
        function showOcNagModal(data) {
            if (document.getElementById('wt-oc-nag-modal')) return;
            const overlay = document.createElement('div');
            overlay.id = 'wt-oc-nag-modal';
            overlay.style.cssText = 'position:fixed; inset:0; z-index:999999999; background:rgba(0,0,0,0.75); display:flex; align-items:center; justify-content:center; padding:20px;';
            const readyIn = formatHMS(data.secsUntilReady) || 'soon';
            overlay.innerHTML = `
                <div style="background:#15171c; border:2px solid #f44336; border-radius:10px; max-width:420px; width:100%; padding:26px; text-align:center; box-shadow:0 8px 40px rgba(0,0,0,0.8); font-family:sans-serif;">
                    <div style="font-size:2.4em; margin-bottom:8px;">🚨</div>
                    <div style="color:#f44336; font-weight:bold; font-size:1.4em; margin-bottom:14px;">Don't fly yet!</div>
                    <div style="color:#ddd; font-size:1em; line-height:1.6; margin-bottom:18px;">
                        <b>${data.crimeName}</b> will be ready to execute in <b style="color:#00e5ff;">${readyIn}</b> -
                        that's within the time it'd take to reach your farthest destination. You could land to find it's gone stale, or someone else stepped in while you were in the air.
                    </div>
                    <span id="wt-oc-nag-dismiss" style="display:inline-block; background:#252525; border:1px solid #555; color:#fff; padding:9px 24px; border-radius:6px; cursor:pointer; font-weight:bold; font-size:0.95em;">Got it</span>
                </div>
            `;
            document.body.appendChild(overlay);
            document.getElementById('wt-oc-nag-dismiss').addEventListener('click', () => overlay.remove());
        }

        // --- 6. MODULE: SOUND ALERTS ---
        // Same two alerts the dashboard itself has (Flight Alert, chain
        // timeout warning), ported here so they work while browsing
        // torn.com directly, not just with the dashboard tab open. Both
        // default off (see the settings declarations above) - opt in via
        // ⚙️ Settings.
        let sharedAudioCtx = null;
        function unlockAudioContext() {
            try {
                if (!sharedAudioCtx) sharedAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
                if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume();
            } catch (e) {}
        }
        // Browsers block audio until a real user gesture happens on the
        // page - this is that gesture, same trick the dashboard uses.
        // Companion pages are shorter-lived than the dashboard's own tab
        // though (a fresh script instance runs per page load, not once for
        // a whole session) - someone who loads torn.com and immediately
        // alt-tabs away to another game without ever clicking anything on
        // THAT specific page load never unlocks audio for it, so both
        // alerts silently no-op for the rest of that page's lifetime even
        // though everything else (polling, threshold checks) keeps working.
        // Listening for several common gesture types instead of only
        // 'click' catches more of what someone does in the ordinary course
        // of arriving at/using a Torn page before switching away.
        // unlockAudioContext() is idempotent, so redundant listeners are
        // harmless - whichever fires first does the real work.
        ['click', 'keydown', 'mousedown', 'touchstart'].forEach(evt => {
            document.addEventListener(evt, unlockAudioContext, { once: true, passive: true });
        });

        // Airline-style double-chime, same synthesis as the dashboard's
        // playBongBong() - two sine "bong" notes with a slow exponential
        // decay so it reads as a landing chime, not a beep.
        function playTravelLandingChime() {
            if (!sharedAudioCtx) return;
            try {
                const ctx = sharedAudioCtx;
                const playBong = (startTime, freq) => {
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = 'sine';
                    osc.frequency.setValueAtTime(freq, startTime);
                    gain.gain.setValueAtTime(0, startTime);
                    gain.gain.linearRampToValueAtTime(0.7, startTime + 0.05);
                    gain.gain.exponentialRampToValueAtTime(0.01, startTime + 1.5);
                    osc.connect(gain);
                    gain.connect(ctx.destination);
                    osc.start(startTime);
                    osc.stop(startTime + 1.8);
                };
                const now = ctx.currentTime;
                playBong(now, 659.25);
                playBong(now + 0.5, 523.25);
            } catch (e) {}
        }

        // Matches the dashboard's checkChainAudioAlerts(): a soft single
        // beep with over a minute left, an urgent double square-wave beep
        // under 90s.
        function playChainBeep(urgent) {
            if (!sharedAudioCtx) return;
            try {
                const ctx = sharedAudioCtx;
                const beep = (startTime) => {
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = urgent ? 'square' : 'sine';
                    osc.frequency.setValueAtTime(urgent ? 880 : 440, startTime);
                    gain.gain.setValueAtTime(0.2, startTime);
                    gain.gain.exponentialRampToValueAtTime(0.001, startTime + (urgent ? 0.15 : 0.3));
                    osc.connect(gain);
                    gain.connect(ctx.destination);
                    osc.start(startTime);
                    osc.stop(startTime + (urgent ? 0.15 : 0.3));
                };
                beep(ctx.currentTime);
                if (urgent) beep(ctx.currentTime + 0.2);
            } catch (e) {}
        }

        // Picks the warning sound chosen in Options. 'beep' keeps the original
        // sound; the others reuse the travel chime and police siren, plus a short triple pulse.
        function playChainWarnSound(urgent) {
            if (chainWarnSound === 'chime') playTravelLandingChime();
            else if (chainWarnSound === 'pulse') playPulseWarning();
            else if (chainWarnSound === 'siren') playPoliceSiren();
            else playChainBeep(urgent);
        }
        function playPulseWarning() {
            if (!sharedAudioCtx) return;
            try {
                const ctx = sharedAudioCtx;
                for (let i = 0; i < 3; i++) {
                    const t = ctx.currentTime + i * 0.2;
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = 'square';
                    osc.frequency.setValueAtTime(600, t);
                    gain.gain.setValueAtTime(0.2, t);
                    gain.gain.setValueAtTime(0, t + 0.12);
                    osc.connect(gain);
                    gain.connect(ctx.destination);
                    osc.start(t);
                    osc.stop(t + 0.12);
                }
            } catch (e) {}
        }
        // Reads the account's saved sound once per page load, the first time a warning
        // is due, so a choice made on another device applies here without extra polling.
        async function syncChainWarnSound() {
            if (chainWarnSoundSynced) return;
            chainWarnSoundSynced = true;
            try {
                const d = await fetchFromWartorn('chain-settings');
                if (d && Object.prototype.hasOwnProperty.call(CHAIN_WARN_SOUNDS, d.chainWarnSound)) {
                    chainWarnSound = d.chainWarnSound;
                    safeGmSet('wt_chain_warn_sound', chainWarnSound);
                }
            } catch (e) {}
        }

        // Chain Hits going active. The first version was two short, gapped
        // "chirps" - real siren wails don't have silence in the middle,
        // they sweep continuously - so this instead ramps ONE oscillator's
        // frequency up and down back-to-back with no gain-to-zero in
        // between, for a genuinely continuous wail. Two layered voices
        // (a sawtooth fundamental for body/buzz, plus a sine an octave up
        // for the higher "whistle" real siren horns have) instead of a
        // single flat tone, which is what made the old version read as a
        // toy buzzer rather than a siren.
        function playPoliceSiren() {
            if (!sharedAudioCtx) return;
            try {
                const ctx = sharedAudioCtx;
                const now = ctx.currentTime;
                const LOW = 500, HIGH = 1000;
                const HALF_CYCLE = 0.45; // one sweep up, or one sweep down
                const CYCLES = 4;        // 4 half-cycles = 2 full up-down wails, ~1.8s total

                const voice = (type, freqMult, peakGain) => {
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = type;
                    let t = now;
                    osc.frequency.setValueAtTime(LOW * freqMult, t);
                    gain.gain.setValueAtTime(0, t);
                    gain.gain.linearRampToValueAtTime(peakGain, t + 0.08);
                    for (let i = 0; i < CYCLES; i++) {
                        const target = (i % 2 === 0) ? HIGH * freqMult : LOW * freqMult;
                        t += HALF_CYCLE;
                        osc.frequency.linearRampToValueAtTime(target, t);
                    }
                    gain.gain.setValueAtTime(peakGain, t - 0.1);
                    gain.gain.linearRampToValueAtTime(0, t);
                    osc.connect(gain);
                    gain.connect(ctx.destination);
                    osc.start(now);
                    osc.stop(t + 0.05);
                };
                voice('sawtooth', 1, 0.28);
                voice('sine', 2, 0.12);
            } catch (e) {}
        }

        // Chain Hits going active - this used to be playPoliceSiren(), repeated
        // every 5s for the entire buildup window, which the user flagged as
        // genuinely annoying (a near-2s wail, over and over, for as long as a
        // milestone buildup runs). Replaced with a short, soft two-note upward
        // "ping" instead - still its own clearly distinct sound, just something
        // nobody needs to mute the tab over. playChainWarnSound's own 'siren'
        // option (chain-timeout warnings) is untouched - that's a deliberate
        // user choice from the dropdown, not this feature.
        function playChainHitsChime() {
            if (!sharedAudioCtx) return;
            try {
                const ctx = sharedAudioCtx;
                const now = ctx.currentTime;
                const ping = (startTime, freq) => {
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = 'triangle';
                    osc.frequency.setValueAtTime(freq, startTime);
                    gain.gain.setValueAtTime(0, startTime);
                    gain.gain.linearRampToValueAtTime(0.3, startTime + 0.02);
                    gain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.25);
                    osc.connect(gain);
                    gain.connect(ctx.destination);
                    osc.start(startTime);
                    osc.stop(startTime + 0.28);
                };
                ping(now, 740);        // F#5
                ping(now + 0.14, 988); // B5 - quick upward lift, done in under 0.4s
            } catch (e) {}
        }

        // The Custom Timer's alert sound. Can't embed the actual copyrighted
        // Final Fantasy moogle "Kupo!" clip this is named after, so this
        // synthesizes a stand-in with the same two-syllable feel: a short
        // "ku" note followed by a "po!" that bends upward in pitch. Repeats
        // (default 5x) rather than playing once, since a single ~0.5s chime
        // is easy to miss entirely if you're not already looking at the
        // screen right when the timer fires - scheduled up front via the
        // AudioContext's own clock (absolute startTime offsets) rather than
        // a setTimeout chain, so the repeats stay precisely spaced even if
        // the tab is throttled in the background.
        function playKupoSound(times = 5) {
            if (!sharedAudioCtx) return;
            try {
                const ctx = sharedAudioCtx;
                const now = ctx.currentTime;
                const note = (startTime, freq, dur, glideToFreq) => {
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = 'triangle';
                    osc.frequency.setValueAtTime(freq, startTime);
                    if (glideToFreq) osc.frequency.linearRampToValueAtTime(glideToFreq, startTime + dur);
                    gain.gain.setValueAtTime(0, startTime);
                    gain.gain.linearRampToValueAtTime(0.5, startTime + 0.02);
                    gain.gain.exponentialRampToValueAtTime(0.01, startTime + dur);
                    osc.connect(gain);
                    gain.connect(ctx.destination);
                    osc.start(startTime);
                    osc.stop(startTime + dur + 0.05);
                };
                const CYCLE_S = 0.7; // ~0.53s for the two notes + a short gap
                for (let i = 0; i < times; i++) {
                    const t0 = now + i * CYCLE_S;
                    note(t0, 392, 0.15);
                    note(t0 + 0.18, 523.25, 0.35, 659.25);
                }
            } catch (e) {}
        }

        let hasPlayedTravelAlert = false;
        let lastChainBeepTime = 0;

        // Flight landing timing used to ride on the same war-status fetch as
        // everything else, which goes through Wartorn's backend and its own
        // cache - fine for a roster list, but it meant the countdown here
        // could be several seconds stale. The script already runs on
        // torn.com with the user's own real Torn API key in hand
        // (userApiKey - see DASHBOARD HANDSHAKE above), so this instead
        // hits api.torn.com directly: no backend round-trip, no shared
        // cache, and it's each player's own key/quota, not the server's
        // shared one, so this doesn't touch the shared-queue rate limits.
        //
        // travel.time_left is "seconds remaining as of this specific call",
        // not perfectly monotonic between calls - Torn's own rounding/
        // caching can report a couple seconds MORE remaining on one poll
        // than the previous one implied. Re-deriving the countdown fresh
        // from that value every 5s poll let a noisy reading nudge the
        // estimate back above 30s right as the alert flag had just been
        // reset for landing, re-arming it and firing the chime again on
        // the next crossing - repeating roughly every poll. So instead this
        // locks in one absolute landing timestamp (travelLandAtMs, declared
        // up near wtOcIssueList - see its own comment for why) that can
        // only be pulled EARLIER by a later poll, never later, unless the
        // jump is big enough to mean a genuinely new/extended trip rather
        // than jitter - that's the only case allowed to push it later, and
        // it also re-arms the alert for the new countdown.
        const TRAVEL_NEW_TRIP_JUMP_SECS = 60;

        function fetchTornTravel() {
            return new Promise((resolve) => {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: `https://api.torn.com/user/?selections=travel&key=${encodeURIComponent(userApiKey)}`,
                    timeout: 8000,
                    onload: (res) => {
                        try {
                            const data = JSON.parse(res.responseText);
                            resolve((data && !data.error) ? data.travel : null);
                        } catch (e) { resolve(null); }
                    },
                    onerror: () => resolve(null),
                    ontimeout: () => resolve(null)
                });
            });
        }

        // Right after a real landing, Torn's API can briefly still return a
        // small leftover time_left (a stale/cached read from just before it
        // actually hit 0) instead of a clean 0. Since landing had already
        // nulled travelLandAtMs, that stray reading looked like a brand
        // new trip and got accepted immediately - re-arming the alert
        // under the 30s threshold and firing the chime again right after
        // you'd just landed. Torn's shortest real flight is many minutes,
        // so any "first" reading (starting fresh from null) under this
        // floor is almost certainly that kind of stale artifact, not an
        // actual trip, and is ignored rather than accepted.
        const MIN_FRESH_TRAVEL_SECS = 45;

        async function checkTravelStatus() {
            // Only userApiKey gates this now - flightSoundEnabled used to
            // gate the whole poll, but the flight widget's real-flight
            // detection (updateFlightWidgetForTravel below) needs this
            // tracked regardless of whether the sound alert itself is on.
            // The sound's own on/off check stays separate, right where it
            // actually plays.
            if (!userApiKey) { travelLandAtMs = null; travelDestination = null; wtIsFlying = false; updateFlightWidgetForTravel(); wtRenderItemHotbar(); return; }
            const travel = await fetchTornTravel();
            const stillTraveling = !!(travel && typeof travel.time_left === 'number' && travel.time_left > 0);
            wtIsFlying = stillTraveling;
            // travel.destination is populated both mid-flight and while
            // genuinely Abroad in a foreign country - but it ALSO reads
            // "Torn" for a return trip (mid-flight back) and once you've
            // actually landed home, neither of which is a real YATA stock
            // country (resolveYataCode finds nothing for "Torn" server-
            // side, so a landing-pick call for it would just come back
            // empty).
            const rawDest = travel && travel.destination ? travel.destination.trim() : '';
            const isHomeDest = !rawDest || rawDest.toLowerCase() === 'torn';
            // An abroad view's stock and restock timers only mean anything while
            // you're actually standing in that country - drop it once you're not.
            if (!(!stillTraveling && !isHomeDest)) {
                const shownView = safeGmGet('wt_active_flight_target', null);
                if (shownView && shownView.source === 'abroad') {
                    safeGmSet('wt_active_flight_target', null);
                    renderFlightSelectedCard();
                }
            }

            // This poll never auto-populates the selected card any more,
            // in flight or not - every branch below only tracks STATE
            // (what the Flights panel/"+" button should look up if and
            // when it's actually opened or clicked). Nothing here calls
            // updateFlightWidgetForTravel/fetchAbroadStockNow - doing that
            // on every poll would immediately clear out whatever the user
            // just picked to see (travelLandAtMs is null in every branch
            // below, so updateFlightWidgetForTravel's own clear-path would
            // fire right away). A stale flight-detected pick from before a
            // state change like this is left for the user to dismiss (the
            // x button) or cycle past themselves, same as it already was
            // mid-flight.
            if (!stillTraveling) {
                travelLandAtMs = null;
                travelDestination = null;
                // Resolved BEFORE the re-render below, so landing abroad
                // (stillTraveling flips true->false here) hides the item
                // hotbar on the travel page immediately instead of briefly
                // flashing it while wtIsFlying is already false but this
                // hadn't been set yet.
                currentAbroadDestination = isHomeDest ? null : rawDest;
                wtRenderItemHotbar();
                return;
            }

            if (isHomeDest) {
                // Flying BACK - nothing to catch by landing in Torn, and
                // no in-flight countdown makes sense for it either, so
                // this skips the normal travelLandAtMs tracking entirely.
                travelLandAtMs = null;
                travelDestination = null;
                currentAbroadDestination = null;
                wtRenderItemHotbar();
                return;
            }
            currentAbroadDestination = null; // still airborne, not abroad yet
            wtRenderItemHotbar();
            if (travelLandAtMs === null && travel.time_left < MIN_FRESH_TRAVEL_SECS) return;
            travelDestination = rawDest || null;
            const candidateLandAtMs = Date.now() + travel.time_left * 1000;
            if (travelLandAtMs === null || candidateLandAtMs > travelLandAtMs + TRAVEL_NEW_TRIP_JUMP_SECS * 1000) {
                travelLandAtMs = candidateLandAtMs;
                hasPlayedTravelAlert = false;
            } else if (candidateLandAtMs < travelLandAtMs) {
                travelLandAtMs = candidateLandAtMs;
            }
            // No updateFlightWidgetForTravel() call here - that's the
            // on-demand auto-fetch-and-show path (the card's "+" button,
            // or opening the Flights panel). Mid-flight state (for the
            // countdown/landing chime above) is still tracked either way;
            // that path reads travelLandAtMs/travelDestination directly
            // to run this same lookup on demand instead.
        }
        // Once travelLandAtMs is locked in, the countdown itself ticks down
        // locally every second in tickLocalAlertClocks() below at zero API
        // cost - a poll here only needs to catch takeoff, correct drift, and
        // confirm the actual landing, not babysit a countdown that already
        // knows where it's going. So instead of a flat 5s interval (which
        // burns a real Torn call every 5s for the ENTIRE length of a flight,
        // including multi-hour ones), back off hard once a flight is
        // confirmed and only wake up again as landing approaches. Capped at
        // 5 minutes so an unexpected early landing/trip cancellation is
        // still caught reasonably quickly instead of being missed for hours.
        let travelCheckTimer = null;
        function scheduleTravelCheck(delayMs) {
            if (travelCheckTimer) clearTimeout(travelCheckTimer);
            travelCheckTimer = setTimeout(async () => {
                await checkTravelStatus();
                const msUntilLanding = travelLandAtMs !== null ? (travelLandAtMs - Date.now()) : null;
                let nextDelay = 5000;
                if (msUntilLanding !== null && msUntilLanding > 60000) {
                    nextDelay = Math.min(msUntilLanding - 40000, 5 * 60 * 1000);
                }
                scheduleTravelCheck(nextDelay);
            }, delayMs);
        }
        scheduleTravelCheck(0);

        // Pulses the ghost logo when a war is active and an enemy with
        // higher stats than you is both attackable and present:
        //   Red    - Online (actually at the keyboard right now)
        //   Orange - Idle (logged in, but not actively at the keyboard)
        // "Attackable" depends on where you are: normally that's just
        // being Okay, but if you're abroad yourself, only enemies who are
        // ALSO abroad actually count - someone sitting in Torn can't be
        // the one who hits you while you're overseas, so they're excluded
        // even if they're online and stronger than you. Always-on (not a
        // Settings toggle, unlike the sounds) since it's a passive visual
        // state, not something that interrupts with noise. Red takes
        // priority over orange when both would apply.
        function updateLogoDangerState(dangerTarget, awayTarget) {
            const img = document.querySelector('#wt-ghost-logo img');
            const link = document.getElementById('wt-ghost-logo');
            if (!img || !link) return;
            img.classList.remove('wt-logo-danger', 'wt-logo-away');
            if (dangerTarget) {
                img.classList.add('wt-logo-danger');
                link.title = `⚠️ ${dangerTarget.name} (higher stats than you) is Online and able to attack you right now.`;
            } else if (awayTarget) {
                img.classList.add('wt-logo-away');
                link.title = `🕐 ${awayTarget.name} (higher stats than you) is Away and able to attack you.`;
            } else {
                link.title = '';
            }
        }

        // Network fetch and the actual threshold checks are deliberately
        // decoupled: fetching war-status every 5s (checkLiveAlerts) keeps
        // load reasonable, but only checking the 30s/120s/90s thresholds
        // at that same 5s cadence meant an alert could fire several
        // seconds late - a threshold crossed between two polls wasn't
        // caught until the next one. tickLocalAlertClocks() instead
        // recomputes against the last fetched snapshot every 1s using pure
        // elapsed-time math, so it catches the exact second a threshold is
        // crossed without needing a fresh network round-trip for it.
        let lastAlertSnapshot = null; // { amAbroad, fetchedAtMs } - chain timer fields now live in companionChainKnownState (see noteChainSnapshot/getBestChainAnchor above)
        // Small floating bar with the chain count and its timer (or cooldown). Click-through,
        // so it never blocks Torn underneath. Toggled in the chain options.
        let chainBarPos = safeGmGet('wt_chain_bar_pos', null);
        let chainBarDrag = null;
        function createChainBar() {
            const bar = document.createElement('div');
            bar.id = 'wt-chain-bar';
            bar.style.cssText = 'position:fixed; top:6px; left:50%; transform:translateX(-50%); z-index:9999998; pointer-events:auto; touch-action:none; cursor:move; user-select:none; background:rgba(21,23,28,0.92); border:1px solid #3a3f4b; border-radius:8px; padding:6px 14px; font-family:monospace; font-size:18px; font-weight:bold; color:#fff; white-space:nowrap; box-shadow:0 2px 8px rgba(0,0,0,0.5);';
            const main = document.createElement('span');
            main.id = 'wt-chain-bar-main';
            main.style.cssText = 'display:inline-block;';
            if (!document.getElementById('wt-chain-wiggle-style')) {
                const st = document.createElement('style');
                st.id = 'wt-chain-wiggle-style';
                st.textContent = '@keyframes wt-chain-wiggle { 0%,100% { transform: translateX(0) rotate(0); } 25% { transform: translateX(-2px) rotate(-3deg); } 75% { transform: translateX(2px) rotate(3deg); } } .wt-chain-wiggle { animation: wt-chain-wiggle 0.35s ease-in-out infinite; }';
                document.head.appendChild(st);
            }
            bar.appendChild(main);
            if (chainBarPos) { bar.style.left = chainBarPos.x + 'px'; bar.style.top = chainBarPos.y + 'px'; bar.style.transform = 'none'; }
            bar.addEventListener('pointerdown', (e) => {
                chainBarDrag = { dx: e.clientX - bar.offsetLeft, dy: e.clientY - bar.offsetTop };
                bar.setPointerCapture(e.pointerId);
            });
            bar.addEventListener('pointermove', (e) => {
                if (!chainBarDrag) return;
                const x = Math.min(Math.max(0, e.clientX - chainBarDrag.dx), window.innerWidth - bar.offsetWidth);
                const y = Math.min(Math.max(0, e.clientY - chainBarDrag.dy), window.innerHeight - bar.offsetHeight);
                bar.style.left = x + 'px'; bar.style.top = y + 'px'; bar.style.transform = 'none';
            });
            const endDrag = () => {
                if (!chainBarDrag) return;
                chainBarDrag = null;
                chainBarPos = { x: bar.offsetLeft, y: bar.offsetTop };
                safeGmSet('wt_chain_bar_pos', chainBarPos);
            };
            bar.addEventListener('pointerup', endDrag);
            bar.addEventListener('pointercancel', endDrag);
            document.body.appendChild(bar);
            return bar;
        }
        // Torn's own chain timer in the sidebar (class names carry a build suffix, so match
        // on the stable part). Null when it isn't on the page.
        //
        // The stable part is camelCase ("chainBar___t4bd0", "barTimeLeft___VpBl9",
        // "barValue___KkM6k" - confirmed live off a real page dump, 2026-11-02),
        // not the kebab-case this used to look for ("chain-bar"/"bar-timeleft"/
        // "bar-value") - that mismatch meant this NEVER matched anything, silently
        // falling back to the (less accurate) API-derived estimate on every single
        // call. That's why the floating chain bar/the backend's chainTimerReports
        // override never actually kicked in, even though this function has existed
        // the whole time - confirmed as the real explanation for the companion's
        // chain timer reading noticeably ahead of Torn's own sidebar value.
        function readSidebarChain() {
            try {
                const t = document.querySelector('[class*="chainBar"] [class*="barTimeLeft"]');
                if (!t) return null;
                const parts = t.textContent.trim().split(':').map(n => parseInt(n, 10));
                if (parts.length < 2 || parts.length > 3 || parts.some(isNaN)) return null;
                const secs = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
                const v = document.querySelector('[class*="chainBar"] [class*="barValue"]');
                const count = v ? parseInt(v.textContent, 10) : NaN;
                return { secs, count: isNaN(count) ? null : count };
            } catch (e) { return null; }
        }
        // Reports the in-game timer to the backend (throttled), so the server's own chain
        // timer agrees with what Torn shows.
        let lastChainReportAt = 0;
        function reportSidebarChain(side) {
            if (Date.now() - lastChainReportAt < 10000) return;
            lastChainReportAt = Date.now();
            sendToWartorn('chain-timer', { secondsLeft: side.secs, chainCount: side.count || 0 });
        }
        setInterval(() => { const side = readSidebarChain(); if (side) reportSidebarChain(side); }, 1000);
        // Anything under 10 hits isn't treated as a real chain here - the bar
        // stays hidden until it's actually worth watching, rather than
        // popping up/wiggling for a one-or-two-hit chain that's as likely to
        // get abandoned as continued.
        const CHAIN_BAR_MIN_HITS = 10;
        function renderChainBar() {
            let bar = document.getElementById('wt-chain-bar');
            if (!chainBarEnabled) { if (bar) bar.remove(); return; }
            const side = readSidebarChain();
            if (side) {
                const count = side.count != null ? side.count : ((getBestChainAnchor() || {}).count ?? 0);
                if (count < CHAIN_BAR_MIN_HITS) { if (bar) bar.remove(); return; }
                if (!bar) bar = createChainBar();
                const main = document.getElementById('wt-chain-bar-main');
                main.classList.toggle('wt-chain-wiggle', side.secs <= 60);
                main.textContent = '⛓️ ' + count + ' · ' + Math.floor(side.secs / 60) + ':' + String(side.secs % 60).padStart(2, '0');
                main.style.color = side.secs <= 60 ? '#f44336' : (side.secs <= 90 ? '#FFEB3B' : '#4CAF50');
                return;
            }
            const s = getBestChainAnchor();
            if (!s || (s.count || 0) < CHAIN_BAR_MIN_HITS) { if (bar) bar.remove(); return; }
            if (!bar) bar = createChainBar();
            const main = document.getElementById('wt-chain-bar-main');
            const fmt = secs => Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
            const now = nowServerMs();
            main.classList.remove('wt-chain-wiggle');
            if (s.cooldownEndMs > now) {
                main.textContent = '⛓️ ' + s.count + ' · cooldown ' + fmt(Math.ceil((s.cooldownEndMs - now) / 1000));
                main.style.color = '#FF9800';
            } else if (s.expiryMs > now) {
                const left = Math.ceil((s.expiryMs - now) / 1000);
                main.textContent = '⛓️ ' + s.count + ' · ' + fmt(left);
                if (left <= 60) { main.style.color = '#f44336'; main.classList.add('wt-chain-wiggle'); }
                else if (left <= 90) main.style.color = '#FFEB3B';
                else main.style.color = '#4CAF50';
            } else {
                main.textContent = '⛓️ ' + (s.count || 'no chain');
                main.style.color = '#fff';
            }
        }
        setInterval(renderChainBar, 1000);
        function currentChainSecsLeft() {
            const side = readSidebarChain();
            if (side) return side.secs;
            const s = getBestChainAnchor();
            if (!s || !(s.expiryMs > 0)) return null;
            const left = Math.ceil((s.expiryMs - nowServerMs()) / 1000);
            return left > 0 ? left : null;
        }

        // Reads Torn's own self-status straight off the page
        // (window.topBannerInitData - a real JS object Torn embeds inline on
        // every page load, not something scraped via CSS selectors that
        // could silently break) at zero API cost. Requires unsafeWindow -
        // this script runs in a sandboxed JS context (any @grant besides
        // none), where plain `window` is a proxy, not the actual page.
        function getPageSelfStatus() {
            try {
                const w = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
                const d = w.topBannerInitData;
                if (!d || !d.user || !d.user.state) return null;
                return {
                    isTravelling: !!d.user.state.isTravelling,
                    isAbroad: !!d.user.state.isAbroad,
                    // The country on the page (e.g. "Canada") when abroad, for the flight planner.
                    country: (document.body && document.body.dataset && document.body.dataset.country) || null,
                    hospitalUntil: (d.user.data && d.user.data.hospitalStamp) || 0,
                    jailUntil: (d.user.data && d.user.data.jailStamp) || 0
                };
            } catch (e) { return null; }
        }

        // Bars and the chain counter live inside Torn's own sidebar SPA,
        // which renders into an initially-empty #sidebarroot after the page
        // loads - not present in raw page source, only in the live DOM.
        // Torn's build hashes these CSS module class suffixes per deploy
        // (e.g. "energy___hc9Jz"), so matching is done on the stable
        // prefix substring via [class*="..."] rather than an exact class
        // name, which would silently break on Torn's next frontend
        // rebuild.
        function parseBarTimeToSecs(text) {
            if (!text) return 0;
            const parts = String(text).trim().split(':').map(n => parseInt(n, 10) || 0);
            if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
            if (parts.length === 2) return parts[0] * 60 + parts[1];
            return 0;
        }
        function parseBarValue(el) {
            if (!el) return null;
            // Chain's value reads like "4788/5k" (Torn abbreviates the max to
            // "5k"/"10k"/etc past 1000), unlike Energy/Nerve/Happy/Life which
            // always show a plain number - handle the optional k/m suffix on
            // the second number so chain's max doesn't parse as 5 instead of
            // 5000.
            const m = String(el.textContent || '').match(/(-?\d+)\s*\/\s*(-?\d+(?:\.\d+)?)\s*([km])?/i);
            if (!m) return null;
            let max = parseFloat(m[2]);
            if (m[3]) max *= (m[3].toLowerCase() === 'k' ? 1000 : 1000000);
            return { current: parseInt(m[1], 10), max: Math.round(max) };
        }
        function getPageBarsAndChain() {
            try {
                const w = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
                const doc = w.document || document;
                const scope = doc.querySelector('#sidebarroot') || doc;
                const bars = {};
                ['energy', 'nerve', 'happy', 'life'].forEach(name => {
                    const el = scope.querySelector(`[class*="${name}___"]`);
                    // See readSidebarChain's comment above - Torn's stable class
                    // prefixes are camelCase ("barValue___...", "barTimeLeft___..."),
                    // not kebab-case.
                    const v = el ? parseBarValue(el.querySelector('[class*="barValue"]')) : null;
                    if (v) bars[name] = v;
                });
                let chain = null;
                const chainEl = scope.querySelector('[class*="chainBar"]');
                if (chainEl) {
                    const v = parseBarValue(chainEl.querySelector('[class*="barValue"]'));
                    const timeEl = chainEl.querySelector('[class*="barTimeLeft"]');
                    if (v) chain = { current: v.current, max: v.max, timeoutSecs: parseBarTimeToSecs(timeEl ? timeEl.textContent : '') };
                }
                return (Object.keys(bars).length || chain) ? { bars, chain } : null;
            } catch (e) { return null; }
        }

        // Pushes self-status (+ bars/chain when available) to Wartorn so the
        // backend can skip its own live Torn calls when this is fresh - the
        // self-profile call was only ever needed for coarse travel/hospital
        // state plus bars (battlestats change slowly and tolerate being
        // cached longer), and the shared faction chain fetch is exactly
        // what this sidebar widget already shows. All of this is read for
        // free from a page Torn already rendered. Falls back to a real
        // Torn call itself whenever this hasn't been reported recently
        // (companion not installed, hasn't been on torn.com in a while,
        // etc.) - never the only source.
        async function pushSelfStatus() {
            const status = getPageSelfStatus();
            if (!status) return;
            const barsChain = getPageBarsAndChain();
            if (barsChain) {
                if (Object.keys(barsChain.bars).length) status.bars = barsChain.bars;
                if (barsChain.chain) status.chain = barsChain.chain;
            }
            try { await postToWartorn('self-status', status); } catch (e) {}
        }

        // A faction or war-opponent member's own profile page shows a travel status bar
        // ("Traveling from Argentina to Torn . Type of plane: Personal") with no timer of its
        // own - FFScouter upsells its paid tier for exactly this. Reads it passively (same as
        // self-status above: no click, no navigation) and asks the backend for a countdown,
        // which gates on own-faction/war-opponent same as Vendettas and returns nothing for
        // anyone else. The backend also owns the flight-time math and the first-seen clock, so
        // whichever faction member's companion happens to see it first starts it for everyone.
        let wtFlightTimerState = { key: null, tickInterval: null };
        function getProfileTargetId() {
            const m = window.location.href.match(/XID=(\d+)/);
            return m ? parseInt(m[1], 10) : null;
        }
        function parseProfileTravelBar() {
            try {
                const w = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
                const bar = w.document.querySelector('.profile-status');
                if (!bar) return null;
                const labelEl = bar.querySelector('[aria-label]');
                const aria = labelEl ? labelEl.getAttribute('aria-label') || '' : '';
                const m = aria.match(/travel+ing from (.+?) to (.+?)\s*\./i);
                if (!m) return null;
                const planeM = aria.match(/Type of plane:\s*([^".]+)/i);
                return { bar, origin: m[1].trim(), destination: m[2].trim(), planeType: planeM ? planeM[1].trim() : '' };
            } catch (e) { return null; }
        }
        function renderFlightTimer(bar, etaMs, isEstimate) {
            // Inside the blue box's own .description (alongside the "X to Torn" text and the
            // FFScouter upsell line), not as a child of the outer .profile-status wrapper - that
            // rendered outside the box's own background and padding, small and low-contrast
            // against the page behind it instead of sitting in the box people actually look at.
            const slot = bar.querySelector('.description') || bar;
            let el = slot.querySelector('.wt-flight-timer');
            if (!el) {
                el = document.createElement('div');
                el.className = 'wt-flight-timer';
                el.style.cssText = 'display:block; margin-bottom:4px; color:#fff; font-weight:bold; font-size:15px; text-shadow:0 1px 2px rgba(0,0,0,0.6);';
                slot.prepend(el); // above the "X to Torn" text, not below it
            }
            if (wtFlightTimerState.tickInterval) clearInterval(wtFlightTimerState.tickInterval);
            const tick = () => {
                if (!document.body.contains(el)) { clearInterval(wtFlightTimerState.tickInterval); return; }
                if (etaMs == null) { el.textContent = '🛬 (unknown route)'; return; }
                const remain = etaMs - nowServerMs(); // Wartorn's own clock, not the browser's local one
                const suffix = isEstimate ? ' (est.)' : '';
                if (remain <= 0) { el.textContent = '🛬 Landing any moment' + suffix; el.style.color = '#ff5252'; return; }
                // Exact data (never a guess), close to landing: seconds, not minutes - post-landing
                // immunity is only ~15s, so "landing in 1m" is nowhere near tight enough to time an
                // attack against it. Estimates stay minute-level; showing fake second-precision on a
                // guess would be misleading in exactly the situation accuracy matters most.
                if (!isEstimate && remain < 5 * 60000) {
                    const totalSecs = Math.ceil(remain / 1000);
                    const mm = Math.floor(totalSecs / 60), ss = totalSecs % 60;
                    el.textContent = `🛬 Landing in ${mm}:${String(ss).padStart(2, '0')}`;
                    el.style.color = remain <= 20000 ? '#ff5252' : '#fff';
                    return;
                }
                el.style.color = '#fff';
                const h = Math.floor(remain / 3600000), m = Math.floor((remain % 3600000) / 60000);
                el.textContent = `🛬 Landing in ${h > 0 ? h + 'h ' : ''}${m}m` + suffix;
            };
            tick();
            wtFlightTimerState.tickInterval = setInterval(tick, 1000);
        }
        async function scanProfileFlightBar() {
            if (!/profiles\.php/.test(window.location.pathname)) return;
            const targetId = getProfileTargetId();
            const info = targetId ? parseProfileTravelBar() : null;
            if (!info) return;
            const key = targetId + '|' + info.origin + '|' + info.destination + '|' + info.planeType;
            if (wtFlightTimerState.key === key) {
                // Already have this flight's data - just a cheap defensive check that the element
                // is still there (no network call either way), in case Torn's own profile widget
                // ever re-renders that part of the page and discards anything injected into it.
                if (wtFlightTimerState.fetched && !info.bar.querySelector('.wt-flight-timer')) {
                    renderFlightTimer(info.bar, wtFlightTimerState.etaMs, wtFlightTimerState.estimate);
                }
                return;
            }
            wtFlightTimerState = { key, fetched: false, etaMs: null, estimate: false, tickInterval: wtFlightTimerState.tickInterval };
            try {
                // postToWartorn resolves {status, data} - the actual payload is under .data.
                const res = await postToWartorn('flight-sighting', { targetId, origin: info.origin, destination: info.destination, planeType: info.planeType });
                const data = res && res.data;
                if (data && data.allowed) {
                    wtFlightTimerState.fetched = true;
                    wtFlightTimerState.etaMs = data.etaMs;
                    wtFlightTimerState.estimate = data.estimate;
                    renderFlightTimer(info.bar, data.etaMs, data.estimate);
                }
            } catch (e) {}
        }

        // Reads the book being read from the sidebar icon's label, e.g.
// "Reading Book: Weaseling Out Of TroubleProvides a passive 100% bonus ..." (no separator
// between the title and the effect). Only sends when the book changes.
function readActiveBook() {
    const el = document.querySelector('a[aria-label^="Reading Book"]');
    if (!el) return null;
    const m = (el.getAttribute('aria-label') || '').match(/^Reading Book:\s*(.+?)(Provides\s.*)$/);
    if (!m) return null;
    const effect = m[2].trim();
    return { name: m[1].trim(), effect };
}
let lastActiveBookName = null;
function syncActiveBook() {
    const b = readActiveBook();
    const name = b ? b.name : '';
    if (name === lastActiveBookName) return;
    lastActiveBookName = name;
    sendToWartorn('active-book', b || { name: null });
}
syncActiveBook();
setInterval(syncActiveBook, 15000);
setInterval(pushSelfStatus, 20000);
        pushSelfStatus();
setInterval(scanProfileFlightBar, 3000);
        scanProfileFlightBar();

        // --- MODULE: OC MASTER ALERTS + OC LIST PAGE ENRICHMENT ---
        // Two features sharing one data poll: (1) ambient toast notifications
        // for the OC Master role specifically, runs regardless of which Torn
        // page is open; (2) a payment-split/stalled/missing-item badge
        // injected after each crime's name on Torn's own OC list page,
        // visible to anyone with OC view access (not just the Master) -
        // same idea as scanProfileFlightBar's landing timer, just a
        // different target page. hasOcView/isOcMaster are re-checked
        // occasionally rather than once, since both can change (Faction
        // Options) without a companion reload.
        // wtHasOcView/wtCanReceiveOcAlerts/wtOcCrimesTimer/wtOcCrimesCache/
        // wtOcIssueList are declared up near the top of startCompanionFeatures
        // now, not here - see that comment for why.
        function wtCheckOcAccessStatus() {
            fetchFromWartorn('oc/status').then(data => {
                wtHasOcView = !!(data && data.hasOcView);
                // Master OR Helper OR the site admin (testing) - same
                // combined flag the dashboard uses now.
                wtCanReceiveOcAlerts = !!(data && data.canReceiveOcAlerts);
                // Polling no longer gated on wtHasOcView - the crimes
                // endpoint itself now redacts money/blame detail for
                // anyone without it (see ocCrimesHandler server-side), so
                // every companion user gets at least the stalled/missing-
                // item status, not just whoever has the configured OC-view
                // rank. Per explicit request: that's genuinely useful to
                // anyone who might help - give someone the item, message
                // them to hurry back from abroad.
                if (!wtOcCrimesTimer) {
                    wtFetchOcCrimes();
                    wtOcCrimesTimer = setInterval(wtFetchOcCrimes, 90000);
                }
            }).catch(() => {});
        }
        wtCheckOcAccessStatus();
        setInterval(wtCheckOcAccessStatus, 300000);

        function wtFetchOcCrimes() {
            fetchFromWartorn('oc/crimes').then(data => {
                if (!data || !Array.isArray(data.crimes)) return;
                wtOcCrimesCache = data.crimes;
                wtOcIssueList = Array.isArray(data.issues) ? data.issues : [];
                wtUpdateOcIssuesBadge();
                // Keep an already-open panel live rather than frozen at
                // whatever it showed when first opened - same "only redraw
                // if actually open" guard the other ticking panels use.
                if (openWindows.has('ocIssues')) renderOcIssuesPanel();
            }).catch(() => {});
        }

        // Button only shows for Master/Helper/admin (a regular member has no
        // action to take on any of this), and turns solid red only while
        // there's at least one UNACKNOWLEDGED issue - real, server-side,
        // shared state now (see oc_issue_acks), not a per-device "have I
        // opened this panel" latch, so it stays in sync with whichever
        // other OC Master/Helper last cleared something, and with the
        // Staff OC panel's own Issues list. Same dataset.unread +
        // refreshButtonHighlights() mechanism the chat button already uses
        // successfully, just red instead of green (see wtUnreadColor).
        function wtUpdateOcIssuesBadge() {
            const btn = document.querySelector('.wt-side-btn[data-key="ocIssues"]');
            if (!btn) return;
            // 'grid', not '' - buildSideButton sets display:grid inline (for
            // place-items:center) and nothing else ever re-asserts it from a
            // stylesheet, so clearing it with '' silently fell back to a
            // plain <div>'s default display:block, which is exactly why the
            // icon looked "centered until this ran" - place-items:center
            // does nothing once the box isn't a grid anymore.
            btn.style.display = wtCanReceiveOcAlerts ? 'grid' : 'none';
            btn.dataset.unread = wtOcIssueList.some(i => !i.acked) ? '1' : '0';
            refreshButtonHighlights();
        }

        // Posts the ack, then updates local state optimistically (no need
        // to wait for the next 90s poll to see it take effect) - a failure
        // just leaves it as still-unacked, caught on the next real poll.
        function wtOcAckIssue(key) {
            postToWartorn('oc/issues/ack', { key }).then(({ data }) => {
                if (data && data.success) {
                    const issue = wtOcIssueList.find(i => i.key === key);
                    if (issue) { issue.acked = true; issue.ackedBy = 'You'; }
                    wtUpdateOcIssuesBadge();
                    renderOcIssuesPanel();
                }
            }).catch(() => {});
        }

        function renderOcIssuesPanel() {
            const body = document.getElementById('wt-panel-body-ocIssues');
            if (!body) return;
            body.dataset.wtLoaded = '1';
            if (!wtOcIssueList.length) { body.innerHTML = '<div style="color:#888;">No OC issues right now.</div>'; return; }
            // Already sorted server-side (payment, stalled, item, pass) -
            // just group by type here for the section headers.
            const TYPE_LABELS = { payment: '💰 Ready to Pay Out', stalled: '🛑 Stalled', item: '🎒 Missing Item', pass: '⚠️ Under Success Rate' };
            let html = '', lastType = null;
            wtOcIssueList.forEach(issue => {
                if (issue.type !== lastType) {
                    lastType = issue.type;
                    html += `<div style="color:#888; font-size:0.75em; font-weight:bold; text-transform:uppercase; margin:10px 0 4px; letter-spacing:0.5px;">${TYPE_LABELS[issue.type] || issue.type}</div>`;
                }
                html += `<div style="display:flex; align-items:center; gap:8px; padding:6px 0; border-bottom:1px solid #1f2229; font-size:0.85em; color:${issue.acked ? '#666' : '#ddd'}; ${issue.acked ? 'text-decoration:line-through;' : ''}">
                    <span style="flex:1;">${wtChatEscapeHtml(issue.message)}</span>
                    ${issue.acked
                        ? `<span style="font-size:0.8em; color:#4CAF50; white-space:nowrap;" title="Acknowledged by ${wtChatEscapeHtml(issue.ackedBy || '')}">✓ ${wtChatEscapeHtml(issue.ackedBy || '')}</span>`
                        : `<span data-ack-key="${wtChatEscapeHtml(issue.key)}" class="wt-oc-ack-btn" title="Mark acknowledged" style="cursor:pointer; width:20px; height:20px; flex-shrink:0; border:1px solid #444; border-radius:4px; display:inline-flex; align-items:center; justify-content:center; color:#4CAF50; font-size:0.9em;">✓</span>`}
                </div>`;
            });
            body.innerHTML = html;
            body.querySelectorAll('.wt-oc-ack-btn').forEach(el => {
                el.addEventListener('click', () => wtOcAckIssue(el.dataset.ackKey));
            });
        }

        // Reads straight from wtCompanyAddictionCache (filled by the async
        // gate that decides whether this button exists at all) rather than
        // fetching again - see that block's own comment.
        function renderCompanyAddictionPanel() {
            const body = document.getElementById('wt-panel-body-companyAddiction');
            if (!body || !wtCompanyAddictionCache) return;
            const updated = new Date(wtCompanyAddictionCache.fetchedAt).toLocaleString();
            let html = `<div style="color:#888; font-size:0.75em; margin-bottom:8px;">Updated ${wtChatEscapeHtml(updated)}</div>`;
            wtCompanyAddictionCache.employees.forEach(e => {
                const color = e.addiction <= -10 ? '#f44336' : e.addiction < 0 ? '#FFA726' : '#4CAF50';
                html += `<div style="display:flex; justify-content:space-between; align-items:center; padding:5px 0; border-bottom:1px solid #1f2229; font-size:0.85em;">
                    <span style="color:#ddd;">${wtChatEscapeHtml(e.name)} <span style="color:#666; font-size:0.85em;">${wtChatEscapeHtml(e.position)}</span></span>
                    <span style="color:${color}; font-weight:bold; font-family:monospace;">${e.addiction}</span>
                </div>`;
            });
            body.innerHTML = html;
        }

        // Torn's OC list (.tt-oc2-list, seen on the faction Crimes tab) is a
        // hash-routed SPA panel, not a real page navigation - polled on an
        // interval like scanProfileFlightBar rather than keyed off a URL
        // change. data-oc-id on each card is Torn's own stable attribute
        // (unlike the hashed CSS-module class names around it, e.g.
        // "panelTitle____Ko9_" - matched with [class*=] so a hash change on
        // Torn's end doesn't silently break this), and happens to be the
        // exact same id oc_crimes.id already keys on, so no translation
        // needed to look a card up in wtOcCrimesCache.
        function wtEnrichOcListPage() {
            // No longer gated on wtHasOcView - the crimes fetch itself now
            // works (with redacted detail) for anyone, so this runs for
            // every companion user; the money-shaped lines further down
            // stay gated on wtCanReceiveOcAlerts individually.
            if (!wtOcCrimesCache.length) return;
            const cards = document.querySelectorAll('[data-oc-id]');
            if (!cards.length) return;
            const nowSecs = Math.floor(Date.now() / 1000);
            const crimesById = {};
            wtOcCrimesCache.forEach(c => { crimesById[c.id] = c; });
            cards.forEach(card => {
                const c = crimesById[parseInt(card.getAttribute('data-oc-id'), 10)];
                if (!c) return;
                const titleEl = card.querySelector('[class*="panelTitle"]');
                if (!titleEl) return;
                let badge = card.querySelector('.wt-oc-badge');
                if (!badge) {
                    badge = document.createElement('div');
                    badge.className = 'wt-oc-badge';
                    // Dark backdrop (not just bare text) - this sits directly
                    // on Torn's own page background, and plain yellow text
                    // with nothing behind it was unreadable there regardless
                    // of Torn's skin. The pill keeps every line (red/green/
                    // yellow/grey) readable the same way.
                    badge.style.cssText = 'margin-top:4px; font-size:11px; font-weight:bold; line-height:1.7; background:rgba(21,23,28,0.92); border:1px solid #2a2d34; border-radius:5px; padding:4px 8px; display:inline-block; max-width:100%;';
                    titleEl.insertAdjacentElement('afterend', badge);
                }
                const lines = [];
                const stuck = c.status === 'Planning' && c.readyAt && !c.executedAt && nowSecs >= c.readyAt;
                if (stuck) lines.push('<span style="color:#ff5252;">🛑 Stalled</span>');
                const missingSlot = (c.slots || []).find(s => s.filled && s.itemId && !s.itemOk);
                if (missingSlot) lines.push(`<span style="color:#ff5252;">🎒 ${wtChatEscapeHtml(missingSlot.name)} missing ${wtChatEscapeHtml(missingSlot.itemName || 'item')}</span>`);
                // Plain payout split - visible to everyone with OC view
                // (not gated), per explicit request: some crimes pay poorly
                // and the crew should see that upfront, not just whoever's
                // Master/Helper. Shown on every crime, not just Successful
                // ones - the configured split is already known before the
                // crime even executes, and seeing it in advance is the
                // point.
                const splitLabel = `${c.factionCutPct}% faction / ${100 - c.factionCutPct}% player`;
                if (c.status === 'Successful') {
                    // Torn's own payout news only covers the last ~25
                    // recent entries (~a day) - older than that can never
                    // be confirmed either way, so say so rather than
                    // implying it's simply sitting unactioned.
                    lines.push(c.paidOut
                        ? `<span style="color:#4CAF50;">💰 ${splitLabel} - Paid</span>`
                        : c.paidOutUnknown
                            ? `<span style="color:#888;">💰 ${splitLabel} - Payout unknown (too old to confirm)</span>`
                            : `<span style="color:#FFD700;">💰 ${splitLabel} - Awaiting payment</span>`);
                } else if (c.status === 'Recruiting' || c.status === 'Planning') {
                    lines.push(`<span style="color:#888;">💰 Expected split: ${splitLabel}</span>`);
                }
                // BLAME specifically (who's getting docked, not just the
                // plain split above) stays restricted to OC Master/Helper/
                // admin (wtCanReceiveOcAlerts) - the server doesn't even
                // send delaySeconds to anyone else, so this naturally comes
                // back empty for them regardless, but the explicit check
                // stays here too as the real enforcement for anyone who DID
                // get the full response (hasOcView without also being
                // Master/Helper/admin).
                if (wtCanReceiveOcAlerts) {
                    const delayedSlots = (c.slots || []).filter(s => s.filled && s.delaySeconds > 0);
                    if (delayedSlots.length) {
                        lines.push('<span style="color:#ff9800; font-weight:bold;">⚠️ Delayed on Torn - do NOT split evenly, review in dashboard</span>');
                    }
                }
                badge.innerHTML = lines.join(' &middot; ');
                badge.style.display = lines.length ? 'block' : 'none';
            });
        }
        setInterval(wtEnrichOcListPage, 3000);
        wtEnrichOcListPage();

        // --- MODULE: WHAT'S NEW POPUP (one-time) ---
        // Shows the dashboard's own changelog entry (whats-new.json, a
        // public static file - not behind /api/companion/, so this talks to
        // WARTORN_HOST directly rather than through fetchFromWartorn) once
        // on the companion too, the first time its version differs from
        // what's already been acknowledged HERE - a separate GM-stored flag
        // from the dashboard's own localStorage, since they're completely
        // different origins with no shared storage.
        function wtCheckWhatsNew() {
            GM_xmlhttpRequest({
                method: 'GET',
                url: `${WARTORN_HOST}/whats-new.json`,
                timeout: 10000,
                onload: (res) => {
                    try {
                        const changelog = JSON.parse(res.responseText);
                        if (!Array.isArray(changelog) || !changelog.length) return;
                        const latest = changelog[0];
                        const seen = safeGmGet('wt_whats_new_seen', '');
                        if (seen === latest.version) return;
                        safeGmSet('wt_whats_new_seen', latest.version);
                        // Never pop up on the very first install - nothing to
                        // compare against yet, this just seeds the baseline
                        // silently so only a REAL later update triggers it.
                        if (!seen) return;
                        wtShowWhatsNewPopup(latest);
                    } catch (e) {}
                },
                onerror: () => {},
                ontimeout: () => {}
            });
        }
        function wtShowWhatsNewPopup(entry) {
            if (document.getElementById('wt-whats-new-popup')) return;
            const overlay = document.createElement('div');
            overlay.id = 'wt-whats-new-popup';
            overlay.style.cssText = 'position:fixed; inset:0; z-index:999999999; background:rgba(0,0,0,0.75); display:flex; align-items:center; justify-content:center; padding:20px;';
            overlay.innerHTML = `
                <div style="background:#15171c; border:2px solid #00e5ff; border-radius:10px; max-width:420px; width:100%; padding:24px; box-shadow:0 8px 40px rgba(0,0,0,0.8); font-family:sans-serif;">
                    <div style="color:#00e5ff; font-weight:bold; font-size:1.2em; margin-bottom:4px;">🆕 What's New - v${wtChatEscapeHtml(entry.version || '')}</div>
                    <div style="color:#888; font-size:0.8em; margin-bottom:14px;">${wtChatEscapeHtml(entry.date || '')}</div>
                    <ul style="color:#ddd; font-size:0.9em; line-height:1.6; margin:0 0 18px; padding-left:20px;">
                        ${(entry.items || []).map(i => `<li>${wtChatEscapeHtml(i)}</li>`).join('')}
                    </ul>
                    <div style="text-align:right;">
                        <span id="wt-whats-new-dismiss" style="background:#00e5ff; color:#000; padding:8px 18px; border-radius:6px; cursor:pointer; font-weight:bold; display:inline-block;">Got it</span>
                    </div>
                </div>
            `;
            document.body.appendChild(overlay);
            // Not an inline onclick="" string - see attackButtonHtml's own
            // comment above on why that doesn't reliably fire for injected
            // HTML here. Click listener wired up after the real DOM node
            // exists, same as everywhere else in this file. Backdrop click
            // (anywhere outside the card) dismisses it too, standard modal
            // behavior, matching how other full-screen overlays in the
            // Companion already close.
            const dismiss = () => overlay.remove();
            document.getElementById('wt-whats-new-dismiss').addEventListener('click', dismiss);
            overlay.addEventListener('click', (e) => { if (e.target === overlay) dismiss(); });
        }
        wtCheckWhatsNew();

        // --- MODULE: NEWSLETTER POPUP ---
        // Ports the dashboard's own newsletter renderer (frontend/index.html's
        // wfNlRenderDelta/wfNlRenderBlocks/wfNlRenderInline/wfNlDeltaNode)
        // so the companion can show the REAL issue - title, author, date,
        // and full rich body including images - not just a one-line toast
        // naming it.
        const WT_NL_FONT_MAP = { 'arial': 'Arial', 'georgia': 'Georgia', 'times-new-roman': 'Times New Roman', 'courier-new': 'Courier New', 'verdana': 'Verdana', 'trebuchet-ms': 'Trebuchet MS', 'impact': 'Impact', 'comic-sans-ms': 'Comic Sans MS' };
        function wtNlSafeHref(h) { return /^https?:\/\//i.test(h || '') ? h : null; }
        // Chat-upload image paths are relative to WARTORN_HOST (the
        // dashboard's own origin, where the dashboard's identical renderer
        // runs same-origin) - this script runs on torn.com, so a bare
        // "/chat-uploads/..." path has to be prefixed or it 404s against
        // torn.com instead.
        function wtNlSafeSrc(s) {
            s = s || '';
            if (s.indexOf('/chat-uploads/') === 0 && s.indexOf('..') < 0) return WARTORN_HOST + s;
            if (/^https:\/\/[^\s]*giphy\.com\//i.test(s)) return s;
            return null;
        }
        function wtNlDeltaNode(text, a) {
            let node = document.createTextNode(text);
            if (a.underline) { const e = document.createElement('u'); e.appendChild(node); node = e; }
            if (a.italic) { const e = document.createElement('i'); e.appendChild(node); node = e; }
            if (a.bold) { const e = document.createElement('b'); e.appendChild(node); node = e; }
            if (a.link) {
                const href = wtNlSafeHref(a.link);
                const e = document.createElement(href ? 'a' : 'span');
                if (href) { e.href = href; e.target = '_blank'; e.rel = 'noopener'; e.style.color = '#00e5ff'; }
                e.appendChild(node); node = e;
            }
            if (a.font || a.size || a.color) {
                const sp = document.createElement('span');
                if (WT_NL_FONT_MAP[a.font]) sp.style.fontFamily = WT_NL_FONT_MAP[a.font];
                if (a.size) sp.style.fontSize = a.size;
                if (a.color) sp.style.color = a.color;
                sp.appendChild(node); node = sp;
            }
            return node;
        }
        function wtNlRenderDelta(ops) {
            const wrap = document.createElement('div');
            wrap.style.cssText = 'color:#ddd; line-height:1.6; word-break:break-word; font-size:1.05em;';
            const lines = [];
            let cur = { frag: document.createDocumentFragment(), attrs: {} };
            (ops || []).forEach(op => {
                const a = op.attributes || {};
                if (typeof op.insert === 'string') {
                    const parts = op.insert.split('\n');
                    parts.forEach((part, i) => {
                        if (part) cur.frag.appendChild(wtNlDeltaNode(part, a));
                        if (i < parts.length - 1) { cur.attrs = a; lines.push(cur); cur = { frag: document.createDocumentFragment(), attrs: {} }; }
                    });
                } else if (op.insert && typeof op.insert.image === 'string') {
                    const src = wtNlSafeSrc(op.insert.image);
                    if (!src) return;
                    const img = document.createElement('img');
                    img.src = src; img.loading = 'lazy';
                    img.style.cssText = 'max-width:100%; height:auto; border-radius:6px; margin:8px 0; display:block;' + (a.width ? ' width:' + a.width + ';' : '');
                    cur.frag.appendChild(img);
                }
            });
            if (cur.frag.childNodes.length) lines.push(cur);
            let list = null;
            lines.forEach(ln => {
                if (ln.attrs.list) {
                    const tag = ln.attrs.list === 'ordered' ? 'ol' : 'ul';
                    if (!list || list.tagName.toLowerCase() !== tag) { list = document.createElement(tag); list.style.cssText = 'margin:0 0 10px 22px;'; wrap.appendChild(list); }
                    const li = document.createElement('li'); li.appendChild(ln.frag); list.appendChild(li);
                    return;
                }
                list = null;
                const h = parseInt(ln.attrs.header, 10);
                const el = document.createElement(h ? 'h' + Math.min(h, 3) : 'p');
                el.style.cssText = h ? 'margin:12px 0 8px; color:#fff; font-size:' + (h === 1 ? '1.4em' : h === 2 ? '1.25em' : '1.1em') + ';' : 'margin:0 0 10px; min-height:1em;';
                el.appendChild(ln.frag);
                wrap.appendChild(el);
            });
            return wrap;
        }
        function wtNlRenderInline(list) {
            const frag = document.createDocumentFragment();
            (list || []).forEach(n => {
                if (n.t === 'br') { frag.appendChild(document.createElement('br')); return; }
                if (n.t === 'a') {
                    const href = wtNlSafeHref(n.href || '');
                    const a = document.createElement(href ? 'a' : 'span');
                    if (href) { a.href = href; a.target = '_blank'; a.rel = 'noopener'; a.style.color = '#00e5ff'; }
                    a.appendChild(wtNlRenderInline(n.c));
                    frag.appendChild(a);
                    return;
                }
                let node = document.createTextNode(n.s || '');
                if (n.u) { const e = document.createElement('u'); e.appendChild(node); node = e; }
                if (n.i) { const e = document.createElement('i'); e.appendChild(node); node = e; }
                if (n.b) { const e = document.createElement('b'); e.appendChild(node); node = e; }
                if (n.f || n.z || n.c) { const sp = document.createElement('span'); if (n.f) sp.style.fontFamily = n.f; if (n.z) sp.style.fontSize = n.z + 'px'; if (n.c) sp.style.color = n.c; sp.appendChild(node); node = sp; }
                frag.appendChild(node);
            });
            return frag;
        }
        function wtNlRenderBlocks(blocks) {
            const wrap = document.createElement('div');
            wrap.style.cssText = 'color:#ddd; line-height:1.6; word-break:break-word; font-size:1.05em;';
            (blocks || []).forEach(b => {
                if (b.t === 'p') {
                    const p = document.createElement('p'); p.style.margin = '0 0 10px';
                    p.appendChild(wtNlRenderInline(b.c)); wrap.appendChild(p);
                } else if (b.t === 'h3') {
                    const h = document.createElement('h3'); h.style.cssText = 'margin:12px 0 8px; color:#fff; font-size:1.1em;';
                    h.appendChild(wtNlRenderInline(b.c)); wrap.appendChild(h);
                } else if (b.t === 'ul' || b.t === 'ol') {
                    const l = document.createElement(b.t); l.style.cssText = 'margin:0 0 10px 22px;';
                    (b.items || []).forEach(it => { const li = document.createElement('li'); li.appendChild(wtNlRenderInline(it)); l.appendChild(li); });
                    wrap.appendChild(l);
                } else if (b.t === 'img') {
                    const src = wtNlSafeSrc(b.src || '');
                    if (src) { const img = document.createElement('img'); img.src = src; img.loading = 'lazy'; img.style.cssText = 'width:' + (b.w || 100) + '%; max-width:100%; height:auto; border-radius:6px; margin:8px 0; display:block;'; wrap.appendChild(img); }
                }
            });
            return wrap;
        }
        // Large (600px, up to 85vh scrollable) rather than a toast - per
        // explicit request, so images and longer issues are actually
        // readable instead of just naming the issue.
        function wtShowNewsletterPopup(issue) {
            const old = document.getElementById('wt-newsletter-popup');
            if (old) old.remove();
            const overlay = document.createElement('div');
            overlay.id = 'wt-newsletter-popup';
            overlay.style.cssText = 'position:fixed; inset:0; z-index:999999999; background:rgba(0,0,0,0.8); display:flex; align-items:center; justify-content:center; padding:20px;';
            const card = document.createElement('div');
            card.style.cssText = 'background:#15171c; border:2px solid #FFD700; border-radius:10px; width:600px; max-width:95vw; max-height:85vh; display:flex; flex-direction:column; box-shadow:0 8px 40px rgba(0,0,0,0.8); font-family:sans-serif;';
            const header = document.createElement('div');
            header.style.cssText = 'padding:20px 24px 12px; border-bottom:1px solid #2a2d34; flex-shrink:0;';
            header.innerHTML = `
                <div style="color:#FFD700; font-weight:bold; font-size:1.3em; margin-bottom:4px;">📰 ${wtChatEscapeHtml(issue.title)}</div>
                <div style="color:#888; font-size:0.8em;">By ${wtChatEscapeHtml(issue.authorName)} - ${new Date(issue.publishedAt).toLocaleString()}</div>
            `;
            const body = document.createElement('div');
            body.style.cssText = 'padding:18px 24px; overflow-y:auto; flex:1;';
            if (issue.format === 'delta') body.appendChild(wtNlRenderDelta(issue.ops));
            else if (issue.format === 'blocks') body.appendChild(wtNlRenderBlocks(issue.blocks));
            else {
                const p = document.createElement('div');
                p.style.cssText = 'color:#ddd; white-space:pre-wrap; word-break:break-word; font-size:1.05em;';
                p.textContent = issue.body || '';
                body.appendChild(p);
            }
            const footer = document.createElement('div');
            footer.style.cssText = 'padding:12px 24px 20px; text-align:right; flex-shrink:0;';
            const gotIt = document.createElement('span');
            gotIt.textContent = 'Got it';
            gotIt.style.cssText = 'background:#FFD700; color:#000; padding:8px 18px; border-radius:6px; cursor:pointer; font-weight:bold; display:inline-block;';
            gotIt.addEventListener('click', () => overlay.remove());
            footer.appendChild(gotIt);
            card.appendChild(header); card.appendChild(body); card.appendChild(footer);
            overlay.appendChild(card);
            document.body.appendChild(overlay);
        }

        // Faction newsletters are published on the dashboard's Home tab with
        // no companion equivalent at all - a staff member publishing one
        // while people are mostly on torn.com via the companion otherwise
        // had no way of knowing it existed until they happened to open the
        // dashboard. Checks via /api/companion/newsletter-latest on load and
        // every 5 minutes after - a new issue can get published at any point
        // while already browsing. Deliberately does NOT suppress the very
        // first check the way wtCheckWhatsNew does for the changelog popup -
        // that convention exists because the changelog is already visible
        // elsewhere the instant you open the dashboard, so a same-session
        // popup would be redundant; a faction newsletter has no such
        // elsewhere-visible fallback for someone living in the companion, so
        // the first real check genuinely should pop up if there's an
        // unseen-by-this-script issue (this also means it fires once for
        // brand-new companion installs about whatever's currently the
        // latest issue, which is the right tradeoff over never firing).
        let wtNewsletterSeenId = safeGmGet('wt_newsletter_seen_id', '');
        function wtCheckNewsletter() {
            fetchFromWartorn('newsletter-latest').then(data => {
                const issue = data && data.issue;
                if (!issue) return;
                const idStr = String(issue.id);
                if (wtNewsletterSeenId === idStr) return;
                wtNewsletterSeenId = idStr;
                safeGmSet('wt_newsletter_seen_id', idStr);
                wtShowNewsletterPopup(issue);
            }).catch(() => {});
        }
        wtCheckNewsletter();
        setInterval(wtCheckNewsletter, 300000);

        async function checkLiveAlerts() {
            try {
                const data = await fetchFromWartorn('war-status');
                if (!data || data.error) {
                    lastAlertSnapshot = null;
                    updateLogoDangerState(null, null);
                    return;
                }
                updateAddictionBadge(data.user_icons);
                const wfSt = wfBestServerTimeSecs(data);
                if (wfSt) {
                    serverClockOffsetMs = (wfSt * 1000) - Date.now();
                }

                const me = (data.us || []).find(m => String(m.id) === String(data.current_user_id));
                const myStateLower = me ? String(me.state || '').toLowerCase() : '';
                // Page-sourced state is fresher than whatever war-status
                // last polled (it's read live, not on a 5s cycle) and free -
                // prefer it, falling back to the API-derived value if the
                // page data isn't available for some reason.
                const pageStatus = getPageSelfStatus();
                const amAbroad = pageStatus
                    ? (pageStatus.isTravelling || pageStatus.isAbroad)
                    : (myStateLower.includes('travel') || myStateLower.includes('abroad'));

                lastAlertSnapshot = { amAbroad, fetchedAtMs: Date.now() };
                // Chain timer state now goes through the same shared
                // noteChainSnapshot/getBestChainAnchor race as the fast
                // quick-chain poll and the War Targets panel's own fetch
                // (see companionChainAnchorData above) - this call just
                // means war-status's own chain reading is ALSO a candidate
                // for "freshest known," not the sole source it used to be.
                noteChainSnapshot(
                    data.chain ? data.chain.current : 0,
                    data.chain ? data.chain.timeout : 0,
                    data.chain ? data.chain.cooldown : 0,
                    Date.now()
                );

                // "Attackable" depends on where you are: normally that
                // means Okay (in Torn, not hospital/jail/traveling). If
                // you're abroad yourself, only enemies who are ALSO abroad
                // are actually able to reach you - someone sitting in Torn
                // can't be the one who hits you while you're overseas, so
                // they shouldn't count as a threat right now even if
                // they're online and stronger than you.
                const nowSecs = Math.floor(nowServerMs() / 1000);
                const warIsActive = data.start_time > 0 && data.start_time <= nowSecs && data.end_time === 0;
                wtLastWarActive = warIsActive;
                wtLastInBurst = data.in_burst === true;
                const myStat = data.current_user_stat || 0;
                let dangerTarget = null; // red: Online
                let awayTarget = null;   // orange: Idle
                if (warIsActive && myStat > 0 && data.them) {
                    data.them.forEach(m => {
                        if (m.sort_stat <= myStat) return;
                        const enemyStateLower = String(m.state || '').toLowerCase();
                        const enemyAbroad = enemyStateLower.includes('abroad') || enemyStateLower.includes('travel');
                        const isAttackable = amAbroad ? enemyAbroad : m.state === 'Okay';
                        if (!isAttackable) return;
                        if (m.online_status === 'Online') {
                            if (!dangerTarget || m.sort_stat > dangerTarget.sort_stat) dangerTarget = m;
                        } else if (m.online_status === 'Idle') {
                            if (!awayTarget || m.sort_stat > awayTarget.sort_stat) awayTarget = m;
                        }
                    });
                }
                updateLogoDangerState(dangerTarget, awayTarget);
                updateWarButtonVisibility(warIsActive);
            } catch (e) {}
        }
        // Was a flat 5s interval - same gap the dashboard's own dashboardPollMs
        // fix addressed: war-target online/idle/offline state (what actually
        // drives the logo's red/orange danger glow) could sit stale for up to
        // 5s even during an active war or a post-attack burst window, when the
        // backend itself is refreshing far faster. Ticks every 1s but only
        // actually polls at the rate matching the LAST known war/burst state
        // (updated inside checkLiveAlerts itself above) - same idiom as the
        // dashboard's own poll tick.
        let wtLastLiveAlertsPollAt = Date.now();
        setInterval(() => {
            const pollMs = wtLastInBurst
                ? (wtRateConfig.dashboardPollMsBurst || 2000)
                : wtLastWarActive
                    ? (wtRateConfig.dashboardPollMsWar || 4000)
                    : (wtRateConfig.dashboardPollMs || 30000);
            if (Date.now() - wtLastLiveAlertsPollAt < pollMs) return;
            wtLastLiveAlertsPollAt = Date.now();
            checkLiveAlerts();
        }, 1000);
        checkLiveAlerts(); // don't wait for the first tick

        // Fast chain-timer refresh (/api/companion/quick-chain) - same fix
        // as the dashboard's own overdrive poller, index.html. Both
        // readSidebarChain() (while Torn's own sidebar timer is on the
        // page) and this fast poll exist because checkLiveAlerts above
        // only refetches war-status every 30s outside an active war/burst
        // (and the War Targets panel's own fetch is a flat 20s) - a real
        // hit resets Torn's chain timeout back to full, and neither of
        // those is fast enough to reflect that promptly during normal
        // (non-war) chaining, which is most of the time a chain actually
        // runs. Confirmed live 2026-11-02 as the cause of the chain timer
        // "often lagging behind reality." The endpoint is cheap to poll
        // this often: cached per-faction server-side for 4s regardless of
        // how many companions/tabs ask. Feeds noteChainSnapshot (declared
        // next to getBestChainAnchor, near companionChainAnchorData above)
        // rather than keeping its own separate state.
        let isFetchingCompanionQuickChain = false;
        async function pollCompanionQuickChain() {
            if (isFetchingCompanionQuickChain) return;
            isFetchingCompanionQuickChain = true;
            try {
                const data = await fetchFromWartorn('quick-chain');
                if (data && typeof data.timeout !== 'undefined') {
                    // Deliberately never touches serverClockOffsetMs here,
                    // and never passes data.server_time to noteChainSnapshot
                    // (which doesn't take it at all anymore - see its own
                    // writeup above). Two confirmed-live bugs, both from
                    // trusting an absolute server-side timestamp instead of
                    // the client's own already-consistent nowServerMs():
                    // (1) data.server_time can be up to
                    // CHAIN_POLL_CACHE_TTL_MS (4s) stale on a cache hit (the
                    // backend only refreshes `now`, not `server_time`, on
                    // that path) - using it to recalibrate the GLOBAL clock
                    // offset (shared by every timer in this file) corrupted
                    // it by up to 4s on every cache-hit poll, then snapped
                    // back on the next fresh one. (2) even just anchoring
                    // THIS poll's own chain target against data.server_time
                    // (Torn's real clock) while war-status's own anchors
                    // used the backend's Date.now() caused big jumps
                    // between the two bases (5:00 -> 2:34 -> 4:59), not
                    // just jitter. noteChainSnapshot now only ever takes
                    // the relative timeout/cooldown seconds and anchors
                    // them to nowServerMs() at note time, same as every
                    // other source.
                    noteChainSnapshot(data.current, data.timeout, data.cooldown, Date.now());
                }
            } catch (e) {}
            isFetchingCompanionQuickChain = false;
        }
        let lastCompanionQuickChainAt = 0;
        setInterval(() => {
            const anchor = getBestChainAnchor();
            const looksActive = anchor && anchor.count > 0 && !(anchor.cooldownEndMs > nowServerMs());
            if (!looksActive) return;
            if (Date.now() - lastCompanionQuickChainAt < 4000) return;
            lastCompanionQuickChainAt = Date.now();
            pollCompanionQuickChain();
        }, 1000);

        // War button only makes sense to show while a war is actually
        // running - hidden the rest of the time instead of sitting there
        // as a dead button. Only ever hides/shows the BUTTON, never force-
        // closes an already-open War window (e.g. one reopened from a
        // previous session right as the war ended) - that's left for the
        // user to close themselves.
        function updateWarButtonVisibility(warIsActive) {
            const btn = document.querySelector('.wt-side-btn[data-key="war"]');
            if (!btn) return;
            // 'grid', not 'flex' - buildSideButton sets display:grid inline
            // for place-items:center; 'flex' still centers vertically
            // (align-items carries over) but drops horizontal centering
            // (justify-items has no effect outside grid), same bug class as
            // wtUpdateOcIssuesBadge/checkChainHitsActive above.
            btn.style.display = warIsActive ? 'grid' : 'none';
        }

        // Chain Hits button pulses + wiggles while a chain-hit coordination
        // buildup is actually live (same "active" flag renderMilestonePanel
        // itself checks) - a completely separate, lightweight fetch so this
        // works even when nobody has that panel open to trigger its own
        // poll. Self-schedules its own next check rather than a flat
        // setInterval, so it speeds up the closer the buildup gets to the
        // milestone - hits can get called and claimed within a couple of
        // seconds in the final few, and a flat 5s cadence meant seeing (and
        // acting on) data that was already stale by the time it rendered.
        async function checkChainHitsActive() {
            let nextDelay = 5000;
            try {
                const btn = document.querySelector('.wt-side-btn[data-key="milestone"]');
                if (btn) {
                    const data = await fetchFromWartorn('chain-calls');
                    const isActive = !!(data && data.active);
                    btn.classList.toggle('wt-chain-active', isActive);
                    // Only shown while a coordination window is open (20 hits out from a milestone).
                    // 'grid', not '' - same reasoning as wtUpdateOcIssuesBadge:
                    // clearing it with '' falls back to a plain <div>'s default
                    // display:block, losing buildSideButton's place-items:center.
                    btn.style.display = isActive ? 'grid' : 'none';
                    if (!isActive && openWindows.has('milestone')) closePanelWindow('milestone');
                    // Repeats on this same cadence for as long as it stays
                    // active - same "keep alerting while the condition holds"
                    // pattern as the chain-timeout warning beep above, not a
                    // one-shot ping that's easy to miss if you're not looking
                    // right when it first goes active.
                    if (isActive && chainHitsSirenEnabled) playChainHitsChime();
                    lastMilestoneHitsRemaining = isActive ? data.hitsRemaining : null;
                    if (isActive && typeof data.hitsRemaining === 'number') {
                        if (data.hitsRemaining <= 2) nextDelay = 1000;
                        else if (data.hitsRemaining <= 5) nextDelay = 2000;
                        else if (data.hitsRemaining <= 10) nextDelay = 3000;
                    }
                }
            } catch (e) {}
            setTimeout(checkChainHitsActive, nextDelay);
        }
        checkChainHitsActive();

        function tickLocalAlertClocks() {
            // Flight timing is self-contained (travelLandAtMs, tracked
            // above from direct Torn API polls) and shouldn't depend on
            // war-status having loaded, so it's checked before the
            // lastAlertSnapshot guard below rather than inside it.
            if (flightSoundEnabled && travelLandAtMs !== null) {
                const travelSecsNow = (travelLandAtMs - Date.now()) / 1000;
                if (travelSecsNow <= 0) {
                    // Landed - clear the target and let the next poll (or
                    // a new trip) start a fresh countdown from scratch.
                    travelLandAtMs = null;
                    hasPlayedTravelAlert = false;
                } else if (travelSecsNow <= 30 && !hasPlayedTravelAlert) {
                    playTravelLandingChime();
                    hasPlayedTravelAlert = true;
                }
            }

            const chainAnchorForBeep = getBestChainAnchor();
            if (chainSoundEnabled && chainAnchorForBeep && chainAnchorForBeep.count >= 10 && !(chainAnchorForBeep.cooldownEndMs > nowServerMs())) {
                const left = currentChainSecsLeft();
                if (left !== null && left > 0 && left <= chainWarnSecs) {
                    const now = Date.now();
                    if (now - lastChainBeepTime >= 4000) {
                        lastChainBeepTime = now;
                        syncChainWarnSound();
                        playChainWarnSound(left <= chainWarnSecs * 0.75);
                    }
                }
            }

            // Fires independently of whether the Timer panel is even open -
            // checked here (alongside the other background alert checks)
            // rather than only inside renderTimerPanel(), which only runs
            // while that specific panel is on screen.
            if (customTimerTargetMs !== null && Date.now() >= customTimerTargetMs) {
                playKupoSound();
                showCompanionToast(customTimerLabel ? `⏰ ${customTimerLabel}` : '⏰ Timer\'s up!');
                customTimerTargetMs = null;
                customTimerLabel = '';
                safeGmSet('wt_timer_target_ms', null);
                safeGmSet('wt_timer_label', '');
                if (openWindows.has('timer')) renderTimerPanel();
            }
        }
        setInterval(tickLocalAlertClocks, 1000);
        // Purely cosmetic live countdown for the Timer panel while it's
        // open and actually counting down - separate from the expiry check
        // above so the setup form (still showing when no timer is running)
        // never gets rebuilt out from under someone mid-typing.
        setInterval(() => {
            if (openWindows.has('timer') && customTimerTargetMs !== null) renderTimerPanel();
        }, 1000);

        // --- MODULE: ITEM HOTBAR (Inventory/Armory quick-use favorites) ---
        // Torn has no sitewide quick-items dropdown (confirmed) - items can
        // only actually be used from the real Inventory (item.php) or
        // Faction Armory page, each of which renders a real "Use" trigger
        // per row: either an <a data-role="use" aria-label="ItemName. Action: Use">
        // (ordinary items, both personal and armory - same markup, armory
        // context is scoped by its own list container) or a
        // <button class="option-use" aria-label="Eat ItemName"> (event/
        // temporary items with a custom verb). Clicking it opens one of two
        // real Torn confirm dialogs (.use-act-wrap or .use-cont.action-cont,
        // both with a .next-act "Okay"/"Yes" button) - rather than reverse-
        // engineer the AJAX call those fire, this just drives Torn's own
        // real UI with two simulated clicks, so it keeps working through
        // any internal request/endpoint change on Torn's side.
        // No URL/page gating at all - the bar only ever renders when a
        // matching "use" element actually exists on the current page, which
        // already limits it to Inventory/Armory (and auto-hides itself
        // anywhere else) without hardcoding either page's URL shape, which
        // matters for Armory since it's a hash-routed SPA tab under
        // factions.php, not a real navigation.
        function wtFindUseElements() {
            return Array.from(document.querySelectorAll('[data-role="use"].use.active[aria-label], button.option-use[aria-label]'));
        }
        function wtItemNameFromEl(el) {
            const label = el.getAttribute('aria-label') || '';
            if (el.matches('[data-role="use"]')) return label.split(/\.\s*Action:/i)[0].trim();
            // button.option-use: "Eat Bag of Bon Bons" -> "Bag of Bon Bons" -
            // verb is always one word, so dropping the first token is enough.
            return label.replace(/^\s*\S+\s+/, '').trim();
        }
        function wtFindUseElementForName(name) {
            const target = name.trim().toLowerCase();
            return wtFindUseElements().find(el => wtItemNameFromEl(el).toLowerCase() === target) || null;
        }
        // Best-effort icon scrape - no item-id lookup exists anywhere in
        // this app, so this just climbs a few levels up from the real
        // "Use" trigger looking for the item row's own <img> (its icon),
        // which every row has in both the Inventory and Armory layouts.
        // Returns null (not a guess) if nothing turns up within a few
        // levels - the render falls back to a plain monogram badge then.
        function wtFindIconNear(el) {
            let node = el;
            for (let i = 0; i < 6 && node; i++) {
                node = node.parentElement;
                if (!node) break;
                const img = node.querySelector('img');
                if (img && img.src) return img.src;
            }
            return null;
        }
        // Live personal-inventory quantity (confirmed markup:
        // <span class="name-wrap"><span class="qty ...">x197</span>
        // <span class="name">Box of Sweet Hearts</span>...) - read fresh on
        // every render, never stored, since it changes every time the item
        // is used. Not meaningful for Armory (shared faction stock a
        // regular user has no control over), so only ever called for an
        // inventory-sourced favorite.
        function wtFindQtyNear(el) {
            if (!el) return null;
            let node = el;
            for (let i = 0; i < 6 && node; i++) {
                node = node.parentElement;
                if (!node) break;
                const qtyEl = node.querySelector('.name-wrap .qty, .qty.bold');
                if (qtyEl) {
                    const m = (qtyEl.textContent || '').trim().match(/(\d[\d,]*)/);
                    if (m) return parseInt(m[1].replace(/,/g, ''), 10);
                }
            }
            return null;
        }
        function wtSleep(ms) { return new Promise(r => setTimeout(r, ms)); }
        // Reads whichever real Torn confirm dialog is CURRENTLY open and
        // visible (.use-act-wrap for personal items, including the Game
        // Console's own .multiple-act variant; .use-cont.action-cont for
        // Armory) - every option inside is a .next-act, differentiated
        // only by its own visible text (Game Console: "Quick Game (1
        // energy)" etc; ordinary items: a single "Okay"/"Yes"). Used both
        // to drive a real use (pick the right option, see
        // wtWaitAndClickConfirm) and, during ADD, to safely inspect what
        // an item offers without using it (see wtWaitForDialog - the add
        // flow always backs out via closeEl instead of confirming).
        // source distinguishes a personal item (.use-act-wrap, Inventory)
        // from a faction item (.use-cont.action-cont, Armory - data-fac="1"
        // on its own .next-act confirms it's shared faction stock) - used
        // so a favorite only ever shows up on the matching page.
        function wtReadOpenUseDialog() {
            const wraps = document.querySelectorAll('.use-act-wrap, .use-cont.action-cont');
            for (const wrap of wraps) {
                if (wrap.offsetParent === null) continue;
                const nextActs = Array.from(wrap.querySelectorAll('.next-act')).filter(el => el.offsetParent !== null);
                if (!nextActs.length) continue;
                return {
                    options: nextActs.map(el => (el.textContent || '').trim()).filter(Boolean),
                    closeEl: wrap.querySelector('.close-act, .wai-support'),
                    source: wrap.classList.contains('use-cont') ? 'armory' : 'inventory'
                };
            }
            return null;
        }
        // Items/Armory are two different real pages (item.php vs the
        // Armory hash-tab under factions.php) - used to hide a favorite
        // added on one from ever showing on the other, even though their
        // "Use" trigger markup looks identical.
        function wtCurrentItemPageType() {
            if (/item\.php/.test(location.pathname)) return 'inventory';
            if (/factions\.php/.test(location.pathname)) return 'armory';
            return null;
        }
        // Both pages gate which items actually RENDER behind a jQuery-UI
        // tabs widget - Items' own left-hand category list (#categoriesList,
        // li[data-type="Drug"/"Candy"/etc]) and Armory's top tab bar
        // (.armory-main-tab, <a href="#tab=armoury&sub=drugs">) - confirmed
        // via real page markup. A favorited item only exists in the DOM at
        // all while ITS category/sub-tab is the one currently selected
        // (aria-selected="true" in both widgets), which is exactly what
        // PDA doesn't require - this captures which one an item belongs to
        // at add time, so wtEnsureCategorySelected can click the right tab
        // automatically before looking for it at use time, matching PDA's
        // behavior instead of requiring the right tab already be open.
        function wtCurrentCategoryInfo() {
            const itemsActive = document.querySelector('#categoriesList > li[aria-selected="true"]');
            if (itemsActive && itemsActive.dataset.type) {
                return { kind: 'items-category', value: itemsActive.dataset.type };
            }
            const armoryActiveA = document.querySelector('.armory-main-tab li[aria-selected="true"] a');
            if (armoryActiveA) {
                const m = (armoryActiveA.getAttribute('href') || '').match(/sub=([a-zA-Z]+)/);
                if (m) return { kind: 'armory-sub', value: m[1] };
            }
            return null;
        }
        // Clicks the real tab <a> (jQuery UI tabs - a real click is enough
        // to trigger Torn's own switch, same reasoning as the Use/confirm
        // automation) only if it isn't already the active one, then gives
        // it a moment to render its content before the caller looks for
        // anything. No-ops entirely for a favorite with no recorded
        // category (added before this existed, or neither widget matched).
        async function wtEnsureCategorySelected(category) {
            if (!category) return;
            if (category.kind === 'items-category') {
                const li = document.querySelector(`#categoriesList > li[data-type="${category.value}"]`);
                if (!li || li.getAttribute('aria-selected') === 'true') return;
                const a = li.querySelector('a');
                if (a) { a.click(); await wtSleep(500); }
            } else if (category.kind === 'armory-sub') {
                const a = document.querySelector(`.armory-main-tab a[href$="sub=${category.value}"]`);
                if (!a) return;
                const li = a.closest('li');
                if (li && li.getAttribute('aria-selected') === 'true') return;
                a.click();
                await wtSleep(500);
            }
        }
        function wtWaitForDialog(maxTries) {
            return new Promise(resolve => {
                let tries = 0;
                const poll = setInterval(() => {
                    tries++;
                    const dlg = wtReadOpenUseDialog();
                    if (dlg) { clearInterval(poll); resolve(dlg); }
                    else if (tries >= maxTries) { clearInterval(poll); resolve(null); }
                }, 100);
            });
        }
        // Drives an ALREADY-OPEN dialog to completion for a real use -
        // picks the .next-act matching `variant` by its visible text (a
        // multi-option item like Game Console), or just the first/only one
        // when there's no variant to disambiguate.
        function wtWaitAndClickConfirm(variant) {
            return new Promise(resolve => {
                let tries = 0;
                const poll = setInterval(() => {
                    tries++;
                    const nextActs = Array.from(document.querySelectorAll('.use-act-wrap .next-act, .use-cont.action-cont .next-act')).filter(el => el.offsetParent !== null);
                    if (nextActs.length) {
                        const target = variant ? nextActs.find(el => (el.textContent || '').trim() === variant) : nextActs[0];
                        if (target) { target.click(); clearInterval(poll); resolve(true); return; }
                    }
                    if (tries >= 20) { clearInterval(poll); resolve(false); } // ~2s, never showed up
                }, 100);
            });
        }
        let wtItemHotbarInFlight = new Set();
        // Exactly one real click-trigger -> wait-for-dialog -> click-
        // confirm cycle, never more - a loop that fires multiple real
        // actions from a single user click is against Torn's own
        // scripting rules (one user input may only produce one action/
        // request; a previous version of this feature let one click use
        // several items in a row via an "ask quantity" prompt, which is
        // exactly the violating pattern - removed). This still automates
        // the SAME two clicks a human would make for one single logical
        // use (Use, then its own confirm), not an extra action beyond
        // that. Shared by wtClickItemFavorite and
        // wtCheckPendingItemHotbarAction (the cross-page-navigation
        // continuation below) so both report results identically.
        async function wtAttemptUse(name, variant) {
            const el = wtFindUseElementForName(name);
            if (!el) return false;
            el.click();
            return await wtWaitAndClickConfirm(variant);
        }
        function wtReportUseResult(name, ok) {
            if (!ok) showCompanionToast(`⚠️ "${name}" not available here`);
        }
        // Where a favorite's OWN real page is, for navigating there when
        // it's shown outside Items/Armory ('everywhere' mode) or clicked
        // from the wrong one of the two. Armory deep-links straight to the
        // right sub-tab via the same #tab=armoury&sub=X hash confirmed in
        // its own tab markup; Items doesn't support deep-linking a
        // category by URL, so it just lands on item.php and
        // wtEnsureCategorySelected takes it from there once loaded.
        function wtItemFavoriteTargetUrl(fav) {
            if (fav.source === 'inventory') return 'https://www.torn.com/item.php';
            if (fav.source === 'armory') {
                const sub = (fav.category && fav.category.kind === 'armory-sub') ? fav.category.value : '';
                return 'https://www.torn.com/factions.php?step=your&type=1#/tab=armoury' + (sub ? '&sub=' + sub : '');
            }
            return null;
        }
        async function wtClickItemFavorite(fav) {
            const name = fav.name;
            const lockKey = name + '|' + (fav.variant || '');
            if (wtItemHotbarInFlight.has(lockKey)) return;
            // Not on the right real page at all (e.g. clicked from the
            // 'everywhere' bar while on an unrelated page, or an Armory
            // favorite clicked while on Items) - no amount of category-tab
            // switching helps from here. Navigate there and remember what
            // to finish once it's actually loaded (wtCheckPendingItemHotbarAction,
            // run on every page load) - lets a favorite work from
            // literally anywhere, matching PDA, instead of just failing.
            const pageType = wtCurrentItemPageType();
            if (fav.source && pageType !== fav.source) {
                const url = wtItemFavoriteTargetUrl(fav);
                if (!url) { showCompanionToast(`⚠️ "${name}" not available here`); return; }
                safeGmSet('wt_item_hotbar_pending', { name, variant: fav.variant || '', source: fav.source, category: fav.category || null, ts: Date.now() });
                window.location.href = url;
                return;
            }
            wtItemHotbarInFlight.add(lockKey);
            // Switches to the item's own category/sub-tab if it isn't
            // already active - a favorite doesn't require the right tab
            // be open first, matching PDA.
            await wtEnsureCategorySelected(fav.category);
            const ok = await wtAttemptUse(name, fav.variant);
            wtReportUseResult(name, ok);
            wtItemHotbarInFlight.delete(lockKey);
        }
        // Picks up where wtClickItemFavorite left off after a real page
        // navigation (see wt_item_hotbar_pending above) - cleared
        // immediately on read so a failed/abandoned attempt is never
        // silently retried on some later, unrelated page load.
        async function wtCheckPendingItemHotbarAction() {
            const pending = safeGmGet('wt_item_hotbar_pending', null);
            if (!pending) return;
            safeGmSet('wt_item_hotbar_pending', null);
            if (Date.now() - (pending.ts || 0) > 30000) return; // stale - took too long to land here
            if (wtCurrentItemPageType() !== pending.source) return; // ended up somewhere unexpected
            const lockKey = pending.name + '|' + (pending.variant || '');
            if (wtItemHotbarInFlight.has(lockKey)) return;
            wtItemHotbarInFlight.add(lockKey);
            await wtSleep(800); // let the freshly-loaded page actually finish rendering first
            await wtEnsureCategorySelected(pending.category);
            const ok = await wtAttemptUse(pending.name, pending.variant);
            wtReportUseResult(pending.name, ok);
            wtItemHotbarInFlight.delete(lockKey);
        }
        function wtItemHotbarPickerOutsideClick(e) {
            const picker = document.getElementById('wt-item-hotbar-picker');
            if (!picker) { document.removeEventListener('click', wtItemHotbarPickerOutsideClick); return; }
            if (!picker.contains(e.target) && e.target.id !== 'wt-item-hotbar-add') {
                picker.remove();
                document.removeEventListener('click', wtItemHotbarPickerOutsideClick);
            }
        }
        function wtClosePicker() {
            const p = document.getElementById('wt-item-hotbar-picker');
            if (p) p.remove();
        }
        // Step 2 of adding a multi-option item (Game Console etc) - each
        // option becomes its own separate favorite (own variant), so you
        // can pin "Quick Game" and "Hardcore Game" side by side. Stays open
        // after each add so more than one can be picked without reopening.
        function wtShowVariantPicker(name, icon, options, source, category) {
            const box = document.createElement('div');
            box.id = 'wt-item-hotbar-picker';
            box.style.cssText = 'position:fixed; left:50%; transform:translateX(-50%); bottom:46px; z-index:999991; background:#15171c; border:1px solid #2a2d34; border-radius:8px; padding:8px; max-height:260px; overflow-y:auto; box-shadow:0 4px 15px rgba(0,0,0,0.6); min-width:220px;';
            box.innerHTML = `<div style="color:#888; font-size:11px; padding:2px 6px 6px;">Pin which option(s)?</div>` +
                options.map((opt, i) => `<div class="wt-item-variant-row" data-idx="${i}" style="padding:6px 8px; font-size:12px; color:#ddd; cursor:pointer; border-radius:4px;">${wtChatEscapeHtml(opt)}</div>`).join('');
            document.body.appendChild(box);
            box.querySelectorAll('.wt-item-variant-row').forEach(row => {
                row.addEventListener('mouseenter', () => row.style.background = '#1f2229');
                row.addEventListener('mouseleave', () => { if (row.dataset.added !== '1') row.style.background = ''; });
                row.addEventListener('click', async () => {
                    if (row.dataset.added === '1') return;
                    const opt = options[parseInt(row.dataset.idx, 10)];
                    await wtToggleItemFavorite(name, true, icon, opt, source, category);
                    wtRenderItemHotbar();
                    row.dataset.added = '1';
                    row.style.background = '#1f3d24';
                    row.innerHTML = '✓ ' + wtChatEscapeHtml(opt);
                });
            });
            const doneBtn = document.createElement('div');
            doneBtn.style.cssText = 'margin-top:4px; text-align:center; padding:5px; font-size:11px; color:#888; cursor:pointer; border-top:1px solid #2a2d34;';
            doneBtn.textContent = 'Done';
            doneBtn.addEventListener('click', () => box.remove());
            box.appendChild(doneBtn);
        }
        // Clicking a candidate here OPENS the real dialog (to see if it's
        // single or multi-option) then always backs out via its own
        // Cancel/No link - never confirms anything during add, so simply
        // browsing what's addable can never actually use an item.
        async function wtShowItemHotbarAddPicker(useEls) {
            const existing = document.getElementById('wt-item-hotbar-picker');
            if (existing) { existing.remove(); return; }
            const pageType = wtCurrentItemPageType();
            const favKeys = new Set(wtItemFavorites.filter(it => !pageType || !it.source || it.source === pageType).map(it => it.name + '|' + (it.variant || '')));
            // Captured once for this whole picker-open, not per candidate -
            // every use-trigger currently on screen belongs to whichever
            // category/sub-tab is active right now, so they all share it.
            const category = wtCurrentCategoryInfo();
            const seen = new Set();
            const candidates = [];
            useEls.forEach(el => {
                const n = wtItemNameFromEl(el);
                // An item with ANY variant already pinned still shows up
                // here, since Game Console-style items can have several
                // separately-pinned options - only skip a plain item that
                // has no variant at all and is already pinned as-is.
                if (!n || seen.has(n) || favKeys.has(n + '|')) return;
                seen.add(n);
                candidates.push({ name: n, icon: wtFindIconNear(el) || '' });
            });
            const picker = document.createElement('div');
            picker.id = 'wt-item-hotbar-picker';
            picker.style.cssText = 'position:fixed; left:50%; transform:translateX(-50%); bottom:46px; z-index:999991; background:#15171c; border:1px solid #2a2d34; border-radius:8px; padding:8px; max-height:220px; overflow-y:auto; box-shadow:0 4px 15px rgba(0,0,0,0.6); min-width:200px;';
            picker.innerHTML = candidates.length
                ? candidates.map((c, i) => `<div class="wt-item-add-row" data-idx="${i}" style="display:flex; align-items:center; gap:6px; padding:5px 8px; font-size:12px; color:#ddd; cursor:pointer; border-radius:4px;">${c.icon ? `<img src="${wtChatEscapeHtml(c.icon)}" style="height:20px; width:auto; max-width:48px; border-radius:3px;">` : ''}<span>${wtChatEscapeHtml(c.name)}</span></div>`).join('')
                : '<div style="color:#888; font-size:12px; padding:4px;">No use-able items found on this page.</div>';
            document.body.appendChild(picker);
            picker.querySelectorAll('.wt-item-add-row').forEach(row => {
                row.addEventListener('mouseenter', () => row.style.background = '#1f2229');
                row.addEventListener('mouseleave', () => row.style.background = '');
                row.addEventListener('click', async () => {
                    const c = candidates[parseInt(row.dataset.idx, 10)];
                    if (!c) return;
                    const el = wtFindUseElementForName(c.name);
                    if (!el) return;
                    el.click();
                    const dlg = await wtWaitForDialog(20);
                    if (dlg && dlg.closeEl) dlg.closeEl.click();
                    wtClosePicker();
                    if (!dlg) { showCompanionToast(`⚠️ Couldn't read options for "${c.name}"`); return; }
                    if (dlg.options.length > 1) {
                        wtShowVariantPicker(c.name, c.icon, dlg.options, dlg.source, category);
                    } else {
                        await wtToggleItemFavorite(c.name, true, c.icon, '', dlg.source, category);
                        wtRenderItemHotbar();
                    }
                });
            });
            setTimeout(() => document.addEventListener('click', wtItemHotbarPickerOutsideClick), 0);
        }
        // Anchored next to the Items page's own "Items" header
        // (.content-title.m-bottom10, confirmed via real page markup) when
        // that's on screen - sits in normal page flow there, not floating,
        // so it reads as part of that page rather than an overlay. Falls
        // back to a fixed bar pinned above the bottom of the viewport
        // anywhere else a "Use" trigger is found (e.g. the Armory tab,
        // whose own header markup hasn't been confirmed).
        function wtPositionItemHotbar(bar) {
            const anchor = document.querySelector('.content-title.m-bottom10');
            if (anchor) {
                if (anchor.previousElementSibling !== bar) anchor.insertAdjacentElement('beforebegin', bar);
                bar.style.cssText = 'position:static; margin:0 0 10px 0; background:rgba(21,23,28,0.95); border:1px solid #2a2d34; border-radius:8px; padding:8px 10px; display:flex; align-items:center; gap:8px; flex-wrap:wrap; box-shadow:0 2px 8px rgba(0,0,0,0.3);';
            } else {
                if (bar.parentElement !== document.body) document.body.appendChild(bar);
                bar.style.cssText = 'position:fixed; left:50%; transform:translateX(-50%); bottom:10px; z-index:999990; background:rgba(21,23,28,0.95); border:1px solid #2a2d34; border-radius:8px; padding:8px 10px; display:flex; align-items:center; gap:8px; flex-wrap:wrap; max-width:90vw; box-shadow:0 4px 15px rgba(0,0,0,0.5);';
            }
        }
        function wtItemMonogramHtml(name, available) {
            const letter = (name.trim()[0] || '?').toUpperCase();
            return `<span style="display:inline-flex; align-items:center; justify-content:center; width:44px; height:28px; border-radius:4px; background:#333; color:${available ? '#fff' : '#777'}; font-size:14px; font-weight:bold;">${wtChatEscapeHtml(letter)}</span>`;
        }
        let wtDragFavIdx = null;
        function wtRenderItemHotbar() {
            // The Travel Agency page (sid=travel) is where flying AND
            // abroad both live - wtIsFlying alone only catches the airborne
            // half, so once landed abroad (stillTraveling goes false) the
            // bar could reappear there even though you're still not "in
            // Torn". Only on this one page, also hide for abroad - nowhere
            // else needs that since being abroad doesn't block real item
            // use the way flying does.
            const onTravelPage = /sid=travel/.test(window.location.href);
            if (wtItemHotbarMode === 'hide' || wtIsFlying || (onTravelPage && !!currentAbroadDestination)) {
                const existingBar = document.getElementById('wt-item-hotbar');
                if (existingBar) existingBar.remove();
                return;
            }
            // Never touch the bar while the add-picker/variant/qty-ask
            // popups are open - all separate top-level elements, but
            // re-deriving useEls here is still cheap and keeps whichever
            // one's "not already favorited" list implicitly correct next
            // time it's opened.
            const useEls = wtFindUseElements();
            const pageType = wtCurrentItemPageType();
            const everywhere = wtItemHotbarMode === 'everywhere';
            // Items and Armory are two different real pages - in the
            // default mode, a favorite only ever shows on the one it was
            // added from (fav.source), never both AND never off those two
            // pages at all, even though the underlying trigger markup is
            // identical on either page. A favorite with no recorded source
            // (added before this existed) shows nowhere until re-added,
            // same as every earlier item-hotbar schema change this
            // session. 'everywhere' mode skips all of this - clicking one
            // from the wrong page (or no page at all) navigates to its own
            // real page first, see wtClickItemFavorite.
            const visible = [];
            wtItemFavorites.forEach((fav, realIdx) => {
                if (!everywhere) {
                    if (!pageType) return;
                    if (fav.source && fav.source !== pageType) return;
                }
                visible.push({ fav, realIdx });
            });
            let bar = document.getElementById('wt-item-hotbar');
            if (!useEls.length && !visible.length) {
                if (bar) bar.remove();
                return;
            }
            if (!bar) {
                bar = document.createElement('div');
                bar.id = 'wt-item-hotbar';
            }
            wtPositionItemHotbar(bar);
            const foundNames = new Set(useEls.map(wtItemNameFromEl));
            const useElByName = new Map();
            useEls.forEach(el => useElByName.set(wtItemNameFromEl(el), el));
            let html = visible.map(({ fav, realIdx }) => {
                // "Available" here just means clicking it will work, not
                // that it's literally rendered on screen right now - a
                // favorite with a recorded category can always get there
                // itself (wtEnsureCategorySelected switches tabs on click),
                // so it's shown as usable even while a different tab is
                // currently open. Only a legacy favorite with no recorded
                // category (added before tab-switching existed) still
                // depends on already being on the right tab.
                const available = foundNames.has(fav.name) || !!fav.category;
                const isArmory = fav.source === 'armory';
                // height-only sizing (no forced width) so a wide Torn item
                // icon keeps its real aspect ratio instead of being
                // squished into a square - matches how Torn itself shows
                // these in the Inventory/Armory rows.
                const icon = fav.icon
                    ? `<img src="${wtChatEscapeHtml(fav.icon)}" style="height:28px; width:auto; max-width:60px; border-radius:4px; ${available ? '' : 'opacity:0.4;'}">`
                    : wtItemMonogramHtml(fav.name, available);
                const label = fav.variant ? `${fav.name} — ${fav.variant}` : fav.name;
                // Quantity is read live, every render - never stored, since
                // it changes every time the item is used. Only shown for a
                // personal item that's actually on screen right now; not
                // meaningful for Armory (shared faction stock, not the
                // viewer's own to track) per explicit request.
                const qty = (!isArmory && foundNames.has(fav.name)) ? wtFindQtyNear(useElByName.get(fav.name)) : null;
                const qtyBadge = (qty !== null) ? `<span style="position:absolute; bottom:-6px; right:-2px; font-size:9px; font-weight:bold; color:#fff; background:#15171c; border:1px solid #444; padding:0 3px; border-radius:3px; line-height:1.3;">x${qty}</span>` : '';
                const facBadge = isArmory ? `<span style="position:absolute; bottom:-6px; left:-2px; font-size:8px; font-weight:bold; color:#15171c; background:#FFC107; padding:1px 3px; border-radius:3px; line-height:1;">FAC</span>` : '';
                return `<span class="wt-item-fav-btn" draggable="true" data-idx="${realIdx}" title="${available ? 'Use ' + wtChatEscapeHtml(label) : wtChatEscapeHtml(label) + ' not available here'}" style="position:relative; display:inline-flex; align-items:center; justify-content:center; background:${isArmory ? (available ? '#332b14' : '#2a2a2a') : (available ? '#1f3d24' : '#2a2a2a')}; border:1px solid ${isArmory ? (available ? '#FFC107' : '#444') : (available ? '#4CAF50' : '#444')}; border-radius:6px; padding:4px; cursor:grab;">${icon}${facBadge}${qtyBadge}<span class="wt-item-fav-remove" data-idx="${realIdx}" title="Remove from hotbar" style="position:absolute; top:-7px; right:-7px; width:15px; height:15px; line-height:15px; text-align:center; font-size:10px; background:#15171c; border:1px solid #444; border-radius:50%; opacity:0.8;">✕</span></span>`;
            }).join('');
            html += `<span id="wt-item-hotbar-add" title="Add an item to the hotbar" style="display:inline-flex; align-items:center; justify-content:center; width:32px; height:32px; border:1px solid #444; border-radius:6px; color:#888; cursor:pointer; font-size:16px;">+</span>`;
            bar.innerHTML = html;
            bar.querySelectorAll('.wt-item-fav-remove').forEach(el => {
                el.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const fav = wtItemFavorites[parseInt(el.dataset.idx, 10)];
                    if (!fav) return;
                    wtToggleItemFavorite(fav.name, false, fav.icon, fav.variant, fav.source, fav.category).then(() => wtRenderItemHotbar());
                });
            });
            // Click-and-drag reorder (native HTML5 DnD) - reorders the real
            // underlying array (not just the filtered visible list, since
            // data-idx is always the real index) and saves the new order
            // server-side via wtSaveItemFavoritesOrder so it's the same on
            // every device, not a local-only UI preference.
            bar.querySelectorAll('.wt-item-fav-btn').forEach(el => {
                el.addEventListener('dragstart', (e) => {
                    wtDragFavIdx = parseInt(el.dataset.idx, 10);
                    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
                });
                el.addEventListener('dragover', (e) => { e.preventDefault(); });
                el.addEventListener('drop', (e) => {
                    e.preventDefault();
                    const targetIdx = parseInt(el.dataset.idx, 10);
                    if (wtDragFavIdx === null || wtDragFavIdx === targetIdx) return;
                    const moved = wtItemFavorites.splice(wtDragFavIdx, 1)[0];
                    wtItemFavorites.splice(targetIdx, 0, moved);
                    wtDragFavIdx = null;
                    wtSaveItemFavoritesOrder();
                    wtRenderItemHotbar();
                });
                el.addEventListener('click', (e) => {
                    if (e.target.classList.contains('wt-item-fav-remove')) return;
                    const fav = wtItemFavorites[parseInt(el.dataset.idx, 10)];
                    if (fav) wtClickItemFavorite(fav);
                });
            });
            const addBtn = bar.querySelector('#wt-item-hotbar-add');
            if (addBtn) addBtn.addEventListener('click', () => wtShowItemHotbarAddPicker(useEls));
        }
        function wtScanItemHotbarPage() {
            refreshItemFavorites();
            wtRenderItemHotbar();
        }
        setInterval(wtScanItemHotbarPage, 3000);
        wtScanItemHotbarPage();
        wtCheckPendingItemHotbarAction();

        } // end startCompanionFeatures

        // Slide-out notice from the logo, same visual pattern as
        // showUpdateNotice() above (width:0 -> width:Npx on a transition,
        // positioned off the logo's own anchor via applyCompanionAnchor's
        // place() calls) - then slides the logo itself away too, and hides
        // the side-button stack in case an earlier, successful probe this
        // same browser session already built it (Torn's SPA navigation
        // doesn't tear this down between page loads, so a server that goes
        // down mid-session could otherwise leave buttons sitting there that
        // no longer do anything). Defined inline rather than reusing
        // showCompanionToast/showUpdateNotice since those are declared
        // inside startCompanionFeatures or depend on state only it sets up -
        // out of reach when this is the branch that runs instead of it.
        function wtShowUnreachableNotice() {
            if (document.getElementById('wt-unreachable-notice')) return;
            const notice = document.createElement('div');
            notice.id = 'wt-unreachable-notice';
            notice.style.cssText = 'position:fixed; z-index:9999998; height:40px; width:0; overflow:hidden; background:#15171c; border:1px solid #f44336; border-radius:0 6px 6px 0; box-shadow:0 4px 15px rgba(0,0,0,0.6); transition:width 0.4s ease; display:flex; align-items:center; white-space:nowrap;';
            notice.innerHTML = '<span style="padding:0 14px; color:#f44336; font-size:0.8em; font-weight:bold;">⚠️ Wartorn server unreachable</span>';
            document.body.appendChild(notice);
            applyCompanionAnchor();
            requestAnimationFrame(() => { notice.style.width = '260px'; });
            setTimeout(() => {
                notice.style.width = '0';
                setTimeout(() => notice.remove(), 450);
            }, 3000);

            const logo = document.getElementById('wt-ghost-logo');
            // translateX/opacity, not display:none - the logo's own
            // mouseenter/leave handlers already animate these same two
            // properties via its existing transition, so this slides
            // smoothly using the same mechanism rather than a separate one.
            if (logo) { logo.style.transform = 'translateX(-60px)'; logo.style.opacity = '0'; logo.style.pointerEvents = 'none'; }
            const buttons = document.getElementById('wt-side-buttons');
            if (buttons) buttons.style.display = 'none';
        }
        // Reverses wtShowUnreachableNotice's hide - 'flex'/'0.85', not '',
        // for the same reason the OC Issues button fix mattered: clearing
        // an inline style that was ALSO part of the element's original
        // base cssText removes it entirely rather than restoring it,
        // falling back to the browser default (block / fully opaque) and
        // breaking the button stack's flex layout.
        function wtRestoreUnreachableUi() {
            wtUnreachableNoticeShown = false;
            const notice = document.getElementById('wt-unreachable-notice');
            if (notice) notice.remove();
            const logo = document.getElementById('wt-ghost-logo');
            if (logo) { logo.style.transform = ''; logo.style.opacity = '0.85'; logo.style.pointerEvents = 'auto'; }
            const buttons = document.getElementById('wt-side-buttons');
            if (buttons) buttons.style.display = 'flex';
        }

        let wtCompanionStarted = false;
        let wtOnFallback = false;
        // Whether the "server unreachable" slide-out notice is the live one
        // for the CURRENT outage - distinct from the notice's own DOM
        // element, which removes itself after ~3.5s regardless of whether
        // the outage is still ongoing (see wtShowUnreachableNotice), so the
        // element's presence alone can't be used to mean "already told the
        // user about this outage."
        let wtUnreachableNoticeShown = false;

        // Chrome (and most browsers) throttle setInterval way down in a
        // background tab to save battery/CPU - often to once a minute or
        // less, sometimes effectively stalling altogether. Confirmed live
        // 2026-10-15: the reachability watchdog just sat there indefinitely
        // while main was down and the tab wasn't focused, only actually
        // recovering once the page was reloaded (which restarts everything
        // fresh, including the timer). Same pattern already used for the
        // radio's now-playing refresh elsewhere in this file - re-probe
        // immediately the moment the tab regains focus, rather than
        // trusting a possibly-throttled timer alone to get there
        // eventually. Harmless to fire while already healthy -
        // wtProbeServer's own success path just confirms that.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') wtProbeServer();
        });

        // startCompanionFeatures() only ever needs to run ONCE, against
        // whichever host first succeeds - every fetchFromWartorn/
        // postToWartorn call it set up reads WARTORN_HOST fresh each time,
        // so later switching between main and fallback is just reassigning
        // that one variable, never re-running this.
        // Chat has no merge-back path at all (it's in-memory per faction on
        // whichever server is running, snapshotted to a local JSON file -
        // never synced to the fallback, and nothing carries fallback-sent
        // messages back to main once it returns) - confirmed live
        // 2026-10-15 that leaving it visible on the fallback just showed an
        // empty history with no indication why. Hidden there entirely for
        // now rather than half-working; dataset.unread stays untouched so
        // it starts fresh (not a stale red dot) whenever it reappears.
        // display:'grid'/'none' only, never '' - see wtUpdateOcIssuesBadge's
        // own comment on why an empty string silently breaks place-items.
        // BUG FIXED 2026-10-16: this used to also reach into openWindows/
        // closePanelWindow to auto-close an already-open chat panel on
        // switchover - both of those (and everything THEY depend on, like
        // stopWindowTick/refreshButtonHighlights) are local to
        // startCompanionFeatures()'s own function body, which ends around
        // line 6945 - this function sits well outside that, in the
        // reachability-handling code that has to exist BEFORE deciding
        // whether to ever call startCompanionFeatures() at all. Referencing
        // openWindows here was a ReferenceError waiting to happen -
        // confirmed live: it only actually threw on the specific case where
        // a page load's FIRST successful connection landed on the fallback
        // rather than main (the only path where this ran with the chat
        // button already built AND wtOnFallback already true), which
        // silently aborted the rest of startCompanionFeatures() mid-setup -
        // every panel/button past whatever ran before this point just never
        // got created, read as "companion randomly stalls out, shows the
        // logo but no buttons." Simplified to only touch the button itself,
        // which is all this ever actually needed to do reliably - if the
        // chat panel happens to already be open at the moment of switching,
        // it's left as whatever it was showing; its own '×' still closes it
        // manually.
        function wtUpdateChatVisibility() {
            document.querySelectorAll('.wt-side-btn[data-key="chat"], .wt-side-btn[data-key^="chat:"]').forEach(btn => {
                btn.style.display = wtOnFallback ? 'none' : 'grid';
            });
        }
        function wtSwitchToMain() {
            WARTORN_HOST = WARTORN_MAIN_HOST;
            wtOnFallback = false;
            const logo = document.getElementById('wt-ghost-logo');
            if (logo) { logo.href = WARTORN_MAIN_HOST; logo.style.cursor = 'grab'; logo.title = ''; }
            wtRestoreUnreachableUi();
            wtUpdateChatVisibility();
            if (!wtCompanionStarted) { wtCompanionStarted = true; startCompanionFeatures(); }
        }
        // Click-through disabled (not just repointed) rather than linking
        // to the fallback's own copy of the dashboard - it doesn't serve
        // the full staff dashboard at all, only the companion-facing API,
        // per the companion-fallback-server plan's scope decision, so a
        // working link there would just be confusing.
        function wtSwitchToFallback() {
            WARTORN_HOST = WARTORN_FALLBACK_HOST;
            wtOnFallback = true;
            // Undoes any hidden state from wtShowUnreachableNotice first
            // (this can run right after a prior failed attempt that hid
            // the logo/buttons), then applies the fallback-specific
            // disabled-click-through treatment on top.
            wtRestoreUnreachableUi();
            const logo = document.getElementById('wt-ghost-logo');
            if (logo) { logo.removeAttribute('href'); logo.style.cursor = 'default'; logo.title = 'Running on the fallback server - main server is down'; }
            wtUpdateChatVisibility();
            if (!wtCompanionStarted) { wtCompanionStarted = true; startCompanionFeatures(); }
            // Checking for main's return is handled by the single persistent
            // watchdog started once at the bottom of this file (see its own
            // comment) - no separate timer needed here.
        }
        // Only routes to the fallback if IT has independently decided it's
        // ACTIVE (see GET /api/public/fallback-status's own comment
        // server-side) - never just because this one companion couldn't
        // reach main, which protects against one person's flaky home
        // connection sending them to the fallback while main is fine for
        // everyone else.
        function wtCheckFallback() {
            GM_xmlhttpRequest({
                method: 'GET',
                url: `${WARTORN_FALLBACK_HOST}/api/public/fallback-status?_=${Date.now()}`,
                timeout: WT_PROBE_TIMEOUT_MS,
                onload: (res) => {
                    let data = null;
                    try { data = JSON.parse(res.responseText); } catch (e) {}
                    if (data && data.active) wtSwitchToFallback();
                    else { console.warn('[Wartorn] fallback reachable but not active (or bad response):', res.status, res.responseText); wtHandleUnreachable(); }
                },
                onerror: (e) => { console.warn('[Wartorn] fallback probe onerror:', e); wtHandleUnreachable(); },
                ontimeout: () => { console.warn('[Wartorn] fallback probe ontimeout'); wtHandleUnreachable(); }
            });
        }
        // WT_PROBE_TIMEOUT_MS (1.2s desktop / 4s TornPDA), nowhere near the
        // 8-10s used elsewhere - this one exists specifically to fail fast,
        // just not so fast it misreads TornPDA's own normal latency as an
        // outage (see WT_PROBE_TIMEOUT_MS's own comment near the top of
        // this file). Always probes WARTORN_MAIN_HOST specifically, never
        // the currently-active WARTORN_HOST - this is also what the retry
        // loop uses to notice main's back while running on the fallback.
        //
        // onload fires for ANY completed HTTP response, including one
        // nginx generates itself (502/503/504) when the Node backend
        // behind it is down - onerror/ontimeout only cover actual
        // network-level failures (connection refused, DNS, true timeout),
        // not "got a response, but it's an error page." Confirmed live:
        // with the backend stopped but nginx still running, this fired
        // onload with a non-2xx status and an earlier version (missing
        // this check) happily started everything anyway. Only a real 2xx
        // counts as reachable.
        function wtProbeServer() {
            GM_xmlhttpRequest({
                method: 'GET',
                url: `${WARTORN_MAIN_HOST}/api/public/companion-version?_=${Date.now()}`,
                timeout: WT_PROBE_TIMEOUT_MS,
                onload: (res) => {
                    if (res.status >= 200 && res.status < 300) {
                        wtSwitchToMain();
                    } else {
                        console.warn('[Wartorn] main probe got non-2xx status:', res.status);
                        wtCheckFallback();
                    }
                },
                // Logged so a real failure cause is visible (TornPDA's own
                // console/logs) instead of just the end result ("server
                // unreachable") with no way to tell timeout from a genuine
                // connection error apart.
                onerror: (e) => { console.warn('[Wartorn] main probe onerror:', e); wtCheckFallback(); },
                ontimeout: () => { console.warn('[Wartorn] main probe ontimeout after', WT_PROBE_TIMEOUT_MS, 'ms'); wtCheckFallback(); }
            });
        }
        // Only the FIRST detected total failure (main AND fallback both
        // down/not active) shows the notice/slide-hide - every later tick
        // of the persistent watchdog (see the bottom of this file) that
        // also fails just stays quiet and tries again, rather than
        // re-showing the notice every time. wtRestoreUnreachableUi resets
        // the flag once things recover.
        function wtHandleUnreachable() {
            if (!wtUnreachableNoticeShown) {
                wtUnreachableNoticeShown = true;
                wtShowUnreachableNotice();
            }
        }
        // A flat upfront delay (tried last) made EVERY load pay the same
        // tax, including the overwhelming common case where the server
        // and TornPDA's bridge are both already fine - reported as "very
        // slow to load." A few fast retries right at startup only costs
        // time when something's actually slow to respond (TornPDA's
        // bridge not ready yet), and costs nothing when the first attempt
        // just works, which is almost always. wtProbeServer itself (used
        // for the slow 60s ongoing-outage retry loop above) stays a
        // single plain attempt - this quick-retry behavior is only for
        // the initial connection decision.
        let wtInitialAttempts = 0;
        function wtProbeServerInitial() {
            GM_xmlhttpRequest({
                method: 'GET',
                url: `${WARTORN_MAIN_HOST}/api/public/companion-version?_=${Date.now()}`,
                timeout: WT_PROBE_TIMEOUT_MS,
                onload: (res) => {
                    if (res.status >= 200 && res.status < 300) wtSwitchToMain();
                    else wtInitialRetryOrGiveUp('non-2xx status ' + res.status);
                },
                onerror: (e) => wtInitialRetryOrGiveUp('onerror: ' + JSON.stringify(e)),
                ontimeout: () => wtInitialRetryOrGiveUp('ontimeout after ' + WT_PROBE_TIMEOUT_MS + 'ms')
            });
        }
        function wtInitialRetryOrGiveUp(reason) {
            wtInitialAttempts++;
            if (wtInitialAttempts < 3) {
                console.warn('[Wartorn] initial probe attempt', wtInitialAttempts, 'failed (' + reason + ') - retrying shortly');
                setTimeout(wtProbeServerInitial, 400 * wtInitialAttempts); // 400ms, then 800ms
            } else {
                console.warn('[Wartorn] initial probe failed after', wtInitialAttempts, 'attempts (' + reason + ') - checking fallback');
                wtCheckFallback();
            }
        }
        wtProbeServerInitial();

        // The persistent reachability watchdog - runs for the entire life
        // of this page load, regardless of current state. Previously, a
        // retry timer only ever got created REACTIVELY, inside
        // wtHandleUnreachable/wtSwitchToFallback - meaning once the
        // companion was successfully connected to main (the common case),
        // NOTHING was left watching for a LATER failure. Confirmed live
        // 2026-10-15: a companion already running fine against main never
        // noticed main go down mid-session at all - only a page reload
        // (which re-runs wtProbeServerInitial from scratch) ever
        // re-triggered detection. This single timer now covers every case
        // (healthy, unreachable, and on-fallback-watching-for-main) with
        // one always-on loop instead of three different on-demand ones.
        setInterval(wtProbeServer, 15000);
    }

})();