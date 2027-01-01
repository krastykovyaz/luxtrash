(function () {
  "use strict";

  // Fetched from /api/schedule at boot — the server (rotation.js) is the
  // single source of truth; this used to be a second hand-copied version
  // here that could silently drift from the one the API actually uses.
  var SCHEDULE = {};

  var BIN_COLOR = { M: "var(--bin-m)", E: "var(--bin-e)", P: "var(--bin-p)", V: "var(--bin-v)", B: "var(--bin-b)", R: "var(--bin-r)" };
  var GAME_CODES = ["M", "E", "P", "V", "B", "R"];

  var ITEMS = [
    { name: "Plastic water bottle", code: "E", why: "Bottles, tubs, cans & cartons all go in the blue Valorlux bag." },
    { name: "Empty wine bottle, rinsed", code: "V", why: "Bottles & jars only — lid, cork ring and sleeve come off first." },
    { name: "Milk or juice carton", code: "E", why: "Drink cartons are Valorlux, not paper — officially excluded from the blue bin." },
    { name: "Clean cardboard box, flattened", code: "P", why: "Paper & cardboard — has to stay clean and dry to be recycled." },
    { name: "Used cotton buds", code: "M", why: "Not recyclable anywhere — household bin." },
    { name: "Old rug", code: "R", why: "Too bulky for any bin — Resource Center or on-request pickup." },
    { name: "Banana peel", code: "B", why: "Food scraps — even raw or cooked, into biowaste." },
    { name: "Empty drink can", code: "E", why: "Metal packaging is Valorlux, with the bottles." },
    { name: "Newspaper, bundled", code: "P", why: "Clean paper — weekly with the cardboard." },
    { name: "Broken toaster", code: "R", why: "Household appliances go to the Resource Center, never the curb." },
    { name: "Rinsed jam jar, lid off", code: "V", why: "The jar is glass — the metal lid isn't, and goes in household waste." },
    { name: "Cooked leftovers", code: "B", why: "Cooked food counts too — even meat and fish go in biowaste here." },
    { name: "Used batteries", code: "R", why: "Hazardous — explicitly barred from the household bin, always dropped off." },
    { name: "Greasy pizza box", code: "M", why: "Soiled cardboard is explicitly excluded from paper recycling." },
    { name: "Yogurt pot", code: "E", why: "Plastic pots, tubs and trays are now accepted in the Valorlux bag." },
    { name: "Used aluminium foil", code: "M", why: "Explicitly excluded from Valorlux — foil goes in household waste." },
    { name: "Burnt-out light bulb", code: "R", why: "Barred from both glass and household waste — a drop-off item." },
    { name: "Used cat litter", code: "M", why: "Named as excluded from biowaste — household bin instead." }
  ];

  var ROSTER = []; // loaded from /api/roster before first render
  var ROSTER_OCCUPATION = {}; // name -> occupation string, loaded from /api/roster/full
  var ROSTER_CREATED_AT = {}; // name -> ISO date string, loaded from /api/roster/full (only known for names added after this shipped)
  var subscribedNames = {}; // name -> true, refreshed by loadSubscribers()
  var AVATAR_COLORS = ["#55A3CE", "#E7B62B", "#D08A3E", "#B08DE0", "#E2604A", "#6FB25F", "#63C7A6", "#C77DBB"];
  var ANCHOR_MONDAY = new Date(2026, 8, 21);

  // ---- which house — a plain URL param (?h=slug), never a login. The
  // original house (this app's very first one) has no param at all, so
  // every link and bookmark that predates multi-house keeps working
  // unchanged. api() appends it to every request; a bare "" means "the
  // original house" both here and on the server. ----
  var HOUSE_SLUG = "";
  try {
    HOUSE_SLUG = new URLSearchParams(location.search).get("h") || "";
  } catch (e) {}
  function api(path) {
    if (!HOUSE_SLUG) return path;
    var sep = path.indexOf("?") === -1 ? "?" : "&";
    return path + sep + "h=" + encodeURIComponent(HOUSE_SLUG);
  }
  // The houses this device has built or joined — shown on the You tab, each
  // with its own shareable link. Purely local, like everything else here:
  // nothing about "which houses you're in" lives on any server.
  var MY_HOUSES = [];
  (function initMyHouses() {
    try {
      var saved = JSON.parse(localStorage.getItem("binDutyMyHouses") || "[]");
      // slug === "" used to mean "the original house" before it needed its
      // own real invite link too — that entry is stale now (it would point
      // at the landing page), so it's dropped on load rather than shown.
      if (Array.isArray(saved)) MY_HOUSES = saved.filter(function (h) { return h && h.slug; });
    } catch (e) {}
  })();
  // ---- opening from a notification. An installed iPhone web app launches at
  // its start page and ignores the address a tapped notification carries, so
  // the service worker leaves the destination in Cache Storage and the page
  // collects it itself: on launch, when brought back to the front, and when
  // the worker pings it (see sw.js). ----
  var OPEN_INTENT_CACHE = "bd-open-intent", OPEN_INTENT_KEY = "/__open-intent";
  function readOpenIntent() {
    if (!window.caches) return Promise.resolve(null);
    return caches.open(OPEN_INTENT_CACHE).then(function (c) {
      return c.match(OPEN_INTENT_KEY).then(function (r) {
        if (!r) return null;
        return r.json().then(function (d) {
          if (d && d.url && Date.now() - d.at <= 120000) return d;
          return c.delete(OPEN_INTENT_KEY).then(function () { return null; }); // too old to be the tap that just happened
        });
      });
    }).catch(function () { return null; });
  }
  function clearOpenIntent() {
    if (!window.caches) return Promise.resolve();
    return caches.open(OPEN_INTENT_CACHE).then(function (c) { return c.delete(OPEN_INTENT_KEY); }).catch(function () {});
  }
  function intentHouse(d) {
    try { return new URL(d.url).searchParams.get("h") || ""; } catch (e) { return null; }
  }
  // A notification for another house than the one open (or for none, if the
  // app launched at the bare start page) means go there; the same house is
  // handled further down, once the chat exists.
  var intentRedirected = readOpenIntent().then(function (d) {
    if (!d) return false;
    var h = intentHouse(d);
    if (h === null || h === HOUSE_SLUG) return false;
    return clearOpenIntent().then(function () { location.replace(d.url); return true; });
  });
  // An installed app that opens at the bare start page has no house in its
  // address; take it straight to the one used last on this device.
  if (!HOUSE_SLUG && MY_HOUSES.length &&
      (window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true)) {
    intentRedirected.then(function (redirected) {
      if (!redirected) location.replace(location.pathname + "?h=" + encodeURIComponent(MY_HOUSES[0].slug));
    });
  }

  function rememberHouse(slug, name) {
    // slug === "" is the original house, a legitimate value here — not
    // "nothing to remember" — so this only guards against a truly missing
    // argument (undefined/null), never against the empty string.
    if (slug == null) return;
    MY_HOUSES = MY_HOUSES.filter(function (h) { return h.slug !== slug; });
    MY_HOUSES.unshift({ slug: slug, name: name || slug });
    try { localStorage.setItem("binDutyMyHouses", JSON.stringify(MY_HOUSES)); } catch (e) {}
  }
  // Owner keys for houses this browser built — the only proof of "who built
  // it" in an app with no accounts. Handed out once by the server at build
  // time; needed to destroy the house. Losing this storage loses the key.
  function getOwnerTokens() {
    try {
      var t = JSON.parse(localStorage.getItem("binDutyOwnerTokens") || "{}");
      return t && typeof t === "object" ? t : {};
    } catch (e) { return {}; }
  }
  function setOwnerToken(slug, token) {
    var t = getOwnerTokens();
    if (token) t[slug] = token; else delete t[slug];
    try { localStorage.setItem("binDutyOwnerTokens", JSON.stringify(t)); } catch (e) {}
  }
  function forgetHouse(slug) {
    MY_HOUSES = MY_HOUSES.filter(function (h) { return h.slug !== slug; });
    try {
      localStorage.setItem("binDutyMyHouses", JSON.stringify(MY_HOUSES));
      ["binDutyMe", "binDutyBestStreak", "binDutyAuth", "binDutyChatToken", "binDutyChatSeen"].forEach(function (k) {
        localStorage.removeItem(k + ":" + slug);
      });
    } catch (e) {}
    setOwnerToken(slug, null);
  }
  // The lang param lets a social app's link-preview crawler (which never
  // runs this page's JS) render its title/description in the sharer's own
  // language instead of always English — see the "/" route in server/index.js.
  function houseLink(slug) {
    var url = new URL(location.href);
    var params = [];
    if (slug) params.push("h=" + encodeURIComponent(slug));
    params.push("lang=" + encodeURIComponent(currentLang));
    url.search = "?" + params.join("&");
    url.hash = "";
    return url.toString();
  }
  // Per-person state (who you are, your best streak) is scoped per house —
  // the original house keeps its unprefixed key untouched, so nothing about
  // existing data changes; every other house gets its own namespaced key so
  // switching houses never leaks or prefills the wrong identity.
  function houseKey(base) {
    return HOUSE_SLUG ? base + ":" + HOUSE_SLUG : base;
  }

  // ---- "who am I" — a local-only preference, not an account. There is no
  // login anywhere in this app; this is exactly the same kind of choice as
  // the language picker (stored in this browser, nothing sent anywhere
  // until it's used to attribute a scan, a reaction, a donation, or a
  // quiz round to a name already on the shared roster). ----
  var ME = "";
  (function initMe() {
    try {
      var saved = localStorage.getItem(houseKey("binDutyMe"));
      if (saved) ME = saved;
    } catch (e) {}
  })();
  function setMe(name) {
    ME = name || "";
    try {
      if (ME) localStorage.setItem(houseKey("binDutyMe"), ME);
      else localStorage.removeItem(houseKey("binDutyMe"));
    } catch (e) {}
  }

  // ---- signing in as a protected name. A name with a confirmed email needs a
  // code emailed to that address; the session token it earns is kept per
  // house and sent with every request, so the device stays signed in until
  // the person signs out (and then needs a new code). ----
  function getAuthToken() {
    try { return localStorage.getItem(houseKey("binDutyAuth")) || ""; } catch (e) { return ""; }
  }
  function setAuthToken(token) {
    try {
      if (token) localStorage.setItem(houseKey("binDutyAuth"), token);
      else localStorage.removeItem(houseKey("binDutyAuth"));
    } catch (e) {}
  }
  // fetch() for the house's own API: same call, plus the session token if there is one.
  function apiFetch(url, opts) {
    var token = getAuthToken();
    if (!token) return fetch(url, opts);
    opts = Object.assign({}, opts);
    var headers = new Headers(opts.headers || {});
    headers.set("x-auth-token", token);
    opts.headers = headers;
    return fetch(url, opts);
  }
  var AUTH = { session: null, locked: [] };
  function isLockedName(name) { return AUTH.locked.indexOf(name) !== -1; }
  // Called once the server has said who this device is signed in as: a
  // protected name can only stay picked while the session is for that name.
  function enforceSession(state) {
    AUTH = state && Array.isArray(state.locked) ? state : AUTH;
    if (state && !state.session) setAuthToken("");
    if (ME && isLockedName(ME) && AUTH.session !== ME) setMe("");
  }

  var ACHIEVEMENT_META = {
    first_scrap: { icon: "\u{1F4F7}" },
    perfect_round: { icon: "⭐" },
    on_time_streak: { icon: "⚡" },
    house_hero: { icon: "\u{1F3C6}" },
    generous_scrapper: { icon: "❤️" }
  };

  // ---- i18n ----
  var currentLang = "en";
  (function initLang() {
    try {
      var saved = localStorage.getItem("binDutyLang");
      if (saved && window.T[saved]) { currentLang = saved; return; }
      // No saved preference yet — a link shared by someone else carries
      // their language (see houseLink()) so a first-time visitor lands in
      // the same language the link's preview was already shown in, rather
      // than switching to English right after opening it.
      var fromLink = new URLSearchParams(location.search).get("lang");
      if (fromLink && window.T[fromLink]) currentLang = fromLink;
    } catch (e) {}
  })();

  function tr(key) {
    var dict = window.T[currentLang] || window.T.en;
    return (dict && dict[key] != null) ? dict[key] : window.T.en[key];
  }
  function fmt(key, vars) {
    var s = tr(key) || "";
    if (vars) Object.keys(vars).forEach(function (k) { s = s.split("{" + k + "}").join(vars[k]); });
    return s;
  }
  function binLabel(code) {
    var dict = window.T[currentLang] || window.T.en;
    var labels = (dict && dict.binLabels) || window.T.en.binLabels;
    return labels[code] || code;
  }
  // Short labels for the six answer pills (they sit in one row); falls back
  // to the full name in languages that haven't got the short set yet.
  function binShort(code) {
    var dict = window.T[currentLang] || window.T.en;
    var shorts = (dict && dict.binShort) || window.T.en.binShort || {};
    return shorts[code] || binLabel(code);
  }
  function guideFor(code) {
    var g = (window.GUIDE_T[currentLang] && window.GUIDE_T[currentLang][code]) || window.GUIDE_T.en[code];
    return g;
  }

  function pad(n) { return String(n).padStart(2, "0"); }
  function monthKey(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1); }
  function dateKeyOf(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function codesFor(d) {
    var map = SCHEDULE[monthKey(d)];
    if (!map) return null;
    return map[d.getDate()] || null;
  }
  function mondayOf(d) {
    var day = (d.getDay() + 6) % 7;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() - day);
  }
  function fmtShort(d) {
    return tr("weekdays")[(d.getDay() + 6) % 7];
  }
  function fmtLong(d) {
    return fmtShort(d) + " " + d.getDate() + " " + tr("months")[d.getMonth()];
  }
  function dot(color) {
    var s = document.createElement("span");
    s.className = "dot";
    s.style.background = color;
    return s;
  }
  function initials(name) {
    return name.split(" ").map(function (p) { return p[0]; }).join("").slice(0, 2).toUpperCase();
  }
  // Weeks since the same fixed Monday the duty rotation counts from — one
  // shared "which week is this" clock the whole app can index into,
  // whether that's whose turn it is or which tip shows on the calendar.
  function weeksSinceAnchor(date) {
    var mon = mondayOf(date);
    var anchorMon = mondayOf(ANCHOR_MONDAY);
    return Math.round((mon - anchorMon) / (7 * 86400000));
  }
  function personForWeek(date) {
    if (!ROSTER.length) return { name: "", idx: 0 }; // a new house nobody has been added to yet
    var diffWeeks = weeksSinceAnchor(date);
    var idx = ((diffWeeks % ROSTER.length) + ROSTER.length) % ROSTER.length;
    return { name: ROSTER[idx], idx: idx };
  }

  var today = new Date();
  var tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  var thisWeek = { name: "", idx: 0 };
  var nextWeek = { name: "", idx: 0 };
  function recomputeWeek() {
    thisWeek = personForWeek(today);
    nextWeek = personForWeek(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7));
  }

  // ---- custom-themed dropdowns: a native <select>'s open popup can't be
  // styled with CSS in any browser, so every select in the app gets
  // wrapped in a small custom trigger + popup that IS themed, matching
  // the rest of the UI. The real <select> stays in the DOM (hidden,
  // display:none) as the actual value-holder — every existing call site
  // elsewhere in this file keeps reading/writing .value and listening for
  // "change" on it exactly as before; this only replaces how it's shown
  // and clicked. Options are re-read from the select fresh each time the
  // popup opens, so it always reflects whatever the many render*Select
  // functions below have just filled it with. ----
  function enhanceSelect(select) {
    if (select.dataset.enhanced) return;
    select.dataset.enhanced = "1";
    var baseClass = select.className;

    var wrap = document.createElement("span");
    wrap.className = "select-wrap"; // display:contents — invisible to layout, so every
    select.parentNode.insertBefore(wrap, select); // existing contextual rule on .claim-select/
    wrap.appendChild(select);                     // .lang-select still matches the trigger below
    select.classList.add("select-native");
    select.tabIndex = -1;
    select.setAttribute("aria-hidden", "true");

    var trigger = document.createElement("div");
    // The real select is already display:none unconditionally (see
    // .select-native), so its own .hidden no longer has any visible
    // effect. Existing code all over this file still sets
    // outNameSelect.hidden = ... etc. to show/hide the whole control
    // depending on app state — this keeps that working by mirroring
    // every such assignment onto the trigger, which is what's actually
    // shown or hidden now.
    var nativeHidden = select.hidden;
    Object.defineProperty(select, "hidden", {
      configurable: true,
      get: function () { return nativeHidden; },
      set: function (v) { nativeHidden = !!v; trigger.hidden = nativeHidden; }
    });
    trigger.className = baseClass + " select-trigger";
    trigger.setAttribute("role", "button");
    trigger.tabIndex = 0;
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    var labelSpan = document.createElement("span");
    labelSpan.className = "select-trigger-label";
    var chev = document.createElement("span");
    chev.className = "select-chev";
    var popup = document.createElement("div");
    popup.className = "select-popup";
    popup.setAttribute("role", "listbox");
    popup.hidden = true;
    trigger.appendChild(labelSpan);
    trigger.appendChild(chev);
    trigger.appendChild(popup);
    wrap.appendChild(trigger);

    var activeIndex = -1;

    function sync() {
      var opt = select.options[select.selectedIndex];
      labelSpan.textContent = opt ? opt.textContent : "";
    }
    select._syncTrigger = sync;

    function setActive(i) {
      var rows = popup.children;
      if (activeIndex >= 0 && rows[activeIndex]) rows[activeIndex].classList.remove("active");
      activeIndex = ((i % rows.length) + rows.length) % rows.length;
      if (rows[activeIndex]) {
        rows[activeIndex].classList.add("active");
        rows[activeIndex].scrollIntoView({ block: "nearest" });
      }
    }
    function commit(i) {
      select.selectedIndex = i;
      sync();
      close();
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
    function close() {
      trigger.classList.remove("open");
      trigger.setAttribute("aria-expanded", "false");
      popup.hidden = true;
    }
    function open() {
      popup.innerHTML = "";
      activeIndex = select.selectedIndex;
      Array.prototype.forEach.call(select.options, function (opt, i) {
        var row = document.createElement("div");
        row.className = "select-option" + (i === select.selectedIndex ? " selected" : "");
        row.setAttribute("role", "option");
        row.textContent = opt.textContent;
        row.addEventListener("click", function (ev) { ev.stopPropagation(); commit(i); });
        popup.appendChild(row);
      });
      trigger.classList.remove("drop-up");
      popup.hidden = false;
      trigger.classList.add("open");
      trigger.setAttribute("aria-expanded", "true");
      // Flip above the trigger when there isn't room below (a picker
      // opened from near the bottom tab bar, most often).
      if (popup.getBoundingClientRect().bottom > window.innerHeight - 12) trigger.classList.add("drop-up");
      setActive(activeIndex);
    }

    trigger.addEventListener("click", function () {
      if (trigger.classList.contains("open")) close(); else open();
    });
    trigger.addEventListener("keydown", function (ev) {
      var isOpen = trigger.classList.contains("open");
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        if (isOpen) commit(activeIndex); else open();
      } else if (ev.key === "ArrowDown") {
        ev.preventDefault();
        if (isOpen) setActive(activeIndex + 1); else open();
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        if (isOpen) setActive(activeIndex - 1); else open();
      } else if (ev.key === "Escape" && isOpen) {
        ev.preventDefault();
        close();
      } else if (ev.key === "Home" && isOpen) {
        ev.preventDefault();
        setActive(0);
      } else if (ev.key === "End" && isOpen) {
        ev.preventDefault();
        setActive(popup.children.length - 1);
      }
    });
    document.addEventListener("click", function (ev) {
      if (!wrap.contains(ev.target)) close();
    });

    sync();
  }
  function syncSelectTrigger(select) {
    if (select && select._syncTrigger) select._syncTrigger();
  }
  document.querySelectorAll("select.claim-select, select.lang-select").forEach(enhanceSelect);

  // ---- language switcher ----
  function setupLangSelect(select, onChange) {
    window.LANGS.forEach(function (l) {
      var opt = document.createElement("option");
      opt.value = l.code;
      opt.textContent = l.name;
      select.appendChild(opt);
    });
    select.value = currentLang;
    syncSelectTrigger(select);
    select.addEventListener("change", function () {
      currentLang = select.value;
      try { localStorage.setItem("binDutyLang", currentLang); } catch (e) {}
      onChange();
    });
  }
  var langSelect = document.getElementById("langSelect");
  setupLangSelect(langSelect, function () { applyLang(); });
  function renderLangRow() {
    langSelect.value = currentLang;
    syncSelectTrigger(langSelect);
  }

  // ---- tabbed views (phone width) — every [data-view] section stays in
  // the DOM always; only the active one is un-hidden. Wide screens ignore
  // this entirely via CSS (see index.html's @media (min-width:900px)) and
  // show every view at once, so this never runs there in any way that
  // matters visually. ----
  var VIEWS = ["home", "roster", "rewards", "you"];
  var currentView = "home";
  (function initView() {
    try {
      var saved = localStorage.getItem("binDutyView");
      if (saved && VIEWS.indexOf(saved) !== -1) currentView = saved;
    } catch (e) {}
  })();
  // ---- Home sub-views: Scan and Sort It are launched full-screen from
  // Home's buttons rather than always sitting inline on the dashboard.
  // All three (dashboard/scan/sortit) carry data-view="home", so the tab
  // switcher above already hides/shows them together as a group — this
  // just decides which ONE of the three is active while home is showing. ----
  var homeDashboard = document.getElementById("homeDashboard");
  var scanSubview = document.getElementById("scanSubview");
  var sortItSubview = document.getElementById("sortItSubview");
  var chatSubview = document.getElementById("chatSubview");
  // The page scrolls inside this element, not the window (see the app-shell note in index.html).
  var pageScroller = document.getElementById("scroller");
  function scrollPageTop() { pageScroller.scrollTop = 0; }
  // iOS pans the whole window up to reveal a focused field and can leave it
  // panned after the keyboard closes; the window itself never needs to scroll.
  document.addEventListener("focusout", function () {
    setTimeout(function () { if (window.scrollY) window.scrollTo(0, 0); }, 60);
  });
  function showHomeSubview(which) {
    homeDashboard.hidden = which !== "dashboard";
    scanSubview.hidden = which !== "scan";
    sortItSubview.hidden = which !== "sortit";
    chatSubview.hidden = which !== "chat";
    // The chat takes the whole screen: no tab bar under it.
    document.body.classList.toggle("in-chat", which === "chat");
    scrollPageTop();
    if (which === "chat") chatOpened(); else chatClosed();
  }
  document.getElementById("scanLaunchBtn").addEventListener("click", function () { showHomeSubview("scan"); });
  document.getElementById("sortItLaunchBtn").addEventListener("click", function () { showHomeSubview("sortit"); });
  document.getElementById("scanBackBtn").addEventListener("click", function () { showHomeSubview("dashboard"); });
  document.getElementById("sortItBackBtn").addEventListener("click", function () { showHomeSubview("dashboard"); });
  // Anonymous house chat — see the chat section further down.
  document.getElementById("chatEntryBtn").addEventListener("click", function () { showHomeSubview("chat"); });
  document.getElementById("chatBackBtn").addEventListener("click", function () { showHomeSubview("dashboard"); });

  function showView(view) {
    if (VIEWS.indexOf(view) === -1) view = "home";
    currentView = view;
    try { localStorage.setItem("binDutyView", view); } catch (e) {}
    document.querySelectorAll("[data-view]").forEach(function (el) {
      el.hidden = el.getAttribute("data-view") !== view;
    });
    document.querySelectorAll(".tab-btn").forEach(function (btn) {
      btn.classList.toggle("active", btn.getAttribute("data-goto") === view);
    });
    // Reaching Home (from any route — a tab click, or a jump button like
    // "Full calendar" on another tab) always lands on its dashboard, never
    // wherever a Scan/Sort It sub-view was left open.
    if (view === "home") showHomeSubview("dashboard");
    else document.body.classList.remove("in-chat");
    scrollPageTop();
  }
  document.querySelectorAll(".tab-btn").forEach(function (btn) {
    btn.addEventListener("click", function () { showView(btn.getAttribute("data-goto")); });
  });
  showView(currentView);

  document.getElementById("fullCalendarJumpBtn").addEventListener("click", function () { showView("roster"); });

  // The collection calendar is a fixed list of dates. When what's left of it is
  // about a month or less (or it has run out), say so on Home and Roster — after
  // its last date there are no tasks or reminders, which is easy to miss.
  // First and last collection date the schedule covers, as ISO keys ("" if none).
  function scheduleBounds() {
    var first = "", last = "";
    Object.keys(SCHEDULE || {}).forEach(function (mk) {
      Object.keys(SCHEDULE[mk]).forEach(function (d) {
        if (!SCHEDULE[mk][d]) return;
        var k = mk + "-" + String(d).padStart(2, "0");
        if (!first || k < first) first = k;
        if (k > last) last = k;
      });
    });
    return { first: first, last: last };
  }
  // "Collections verified against vdl.lu · covers 1 September 2026 – 31 March 2027",
  // with the dates taken from the schedule and written the way each language writes dates.
  // ---- the house's address: its collection dates are filled from it (server/places.js). ----
  var LOCATION = { editable: false, location: null };
  var locationInput = document.getElementById("locationInput");
  var locationFind = document.getElementById("locationFind");
  var locationMatches = document.getElementById("locationMatches");
  var locationStatus = document.getElementById("locationStatus");
  function placeName(p) {
    var town = !p.localite || p.localite === p.commune ? p.commune : p.localite + " (" + p.commune + ")";
    return p.street === "Toutes les rues" ? town : p.street + ", " + town;
  }
  function renderLocation() {
    var block = document.getElementById("locationBlock");
    block.hidden = !LOCATION.editable;
    var loc = LOCATION.location;
    document.getElementById("locationCurrent").textContent = loc ? placeName(loc) : "";
    if (loc && loc.split && !locationStatus.textContent) locationStatus.textContent = tr("locSplit");
    if (loc && !locationStatus.textContent) {
      // Some towns publish dates for a few of their bins only.
      var codes = {};
      Object.keys(SCHEDULE || {}).forEach(function (mk) { Object.keys(SCHEDULE[mk]).forEach(function (d) { String(SCHEDULE[mk][d]).split("").forEach(function (c) { if (BIN_COLOR[c]) codes[c] = true; }); }); });
      if (!codes.M || !codes.P || !codes.V) locationStatus.textContent = fmt("locPartial", { bins: Object.keys(codes).map(binLabel).join(", ") });
    }
    renderStart();
  }
  function loadLocation() {
    return apiFetch(api("/api/location"))
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d) { LOCATION = d; renderLocation(); renderFooterRange(); } })
      .catch(function () {});
  }
  function chooseLocation(p) {
    locationStatus.textContent = tr("locLoading");
    apiFetch(api("/api/location"), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(p) })
      .then(function (r) { if (!r.ok) throw new Error("failed"); return r.json(); })
      .then(function () { location.reload(); }) // everything on screen depends on the dates
      .catch(function () { locationStatus.textContent = tr("locFailed"); });
  }
  function findLocation() {
    var q = locationInput.value.trim();
    if (!q) return;
    locationFind.disabled = true;
    locationMatches.textContent = "";
    locationStatus.textContent = tr("locLoading");
    apiFetch(api("/api/location/search?q=" + encodeURIComponent(q)))
      .then(function (r) { if (!r.ok) throw new Error("failed"); return r.json(); })
      .then(function (d) {
        locationStatus.textContent = d.notCovered ? fmt("locNotCovered", { town: d.notCovered }) : d.matches.length ? tr("locPick") : tr("locNone");
        d.matches.forEach(function (p) {
          var b = document.createElement("button");
          b.type = "button";
          b.className = "location-match";
          b.textContent = placeName(p);
          b.addEventListener("click", function () { chooseLocation(p); });
          locationMatches.appendChild(b);
        });
      })
      .catch(function () { locationStatus.textContent = tr("locFailed"); })
      .finally(function () { locationFind.disabled = false; });
  }
  locationFind.addEventListener("click", findLocation);
  locationInput.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); findLocation(); } });
  document.getElementById("locationPrompt").addEventListener("click", function () {
    showView("you");
    locationInput.scrollIntoView({ block: "center" });
  });

  // ---- first steps: what a new house still needs, and who is holding the phone ----
  var HOUSE_LOADED = false;
  var setupCard = document.getElementById("setupCard");
  var setupSteps = document.getElementById("setupSteps");
  var whoCard = document.getElementById("whoCard");
  var whoNames = document.getElementById("whoNames");
  function stored(key, value) { // remembered per house on this device
    try {
      if (value === undefined) return localStorage.getItem(houseKey(key)) === "1";
      localStorage.setItem(houseKey(key), "1");
    } catch (e) {}
    return false;
  }
  function renderStart() {
    if (!HOUSE_LOADED) return;
    var hasDates = !!scheduleBounds().first;
    var isBuilder = !!getOwnerTokens()[HOUSE_SLUG];
    var steps = [
      { key: "setupAddress", done: hasDates, go: function () { showView("you"); locationInput.scrollIntoView({ block: "center" }); locationInput.focus(); } },
      { key: "setupPeople", done: ROSTER.length > 1, go: function () { showView("roster"); addNameInput.scrollIntoView({ block: "center" }); addNameInput.focus(); } },
      { key: "setupInvite", done: stored("binDutyInvited"), go: function (btn) { copyHouseLink(HOUSE_SLUG, btn.querySelector(".setup-text"), "setupInvite"); } }
    ];
    var open = !steps[0].done || !steps[1].done || (isBuilder && !steps[2].done);
    setupCard.hidden = !(LOCATION.editable && open && !stored("binDutySetupHidden"));
    if (!setupCard.hidden) {
      setupSteps.textContent = "";
      steps.forEach(function (step, i) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "setup-step" + (step.done ? " done" : "");
        var mark = document.createElement("span");
        mark.className = "setup-mark";
        mark.textContent = step.done ? "✓" : String(i + 1);
        var text = document.createElement("span");
        text.className = "setup-text";
        text.textContent = tr(step.key);
        b.appendChild(mark);
        b.appendChild(text);
        b.addEventListener("click", function () { step.go(b); });
        setupSteps.appendChild(b);
      });
    }
    // Nothing to do yet without dates or people, so no "all caught up" card.
    document.getElementById("homeHero").hidden = !hasDates || !ROSTER.length;
    document.getElementById("thisWeekCard").hidden = !hasDates;
    document.getElementById("homeRosterBlock").hidden = !ROSTER.length;
    document.getElementById("locationPrompt").hidden = !(LOCATION.editable && !hasDates && setupCard.hidden);

    whoCard.hidden = !(ROSTER.length && !(ME && ROSTER.includes(ME)) && !stored("binDutyJustLooking"));
    if (whoCard.hidden) return;
    whoNames.textContent = "";
    ROSTER.forEach(function (name) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "who-name";
      b.textContent = name;
      b.addEventListener("click", function () {
        pickMe(name);
        if (ME !== name) showView("you"); // a protected name: the emailed code is entered there
        renderStart();
      });
      whoNames.appendChild(b);
    });
  }
  document.getElementById("setupHide").addEventListener("click", function () { stored("binDutySetupHidden", true); renderStart(); });
  document.getElementById("whoSkip").addEventListener("click", function () { stored("binDutyJustLooking", true); renderStart(); });

  // Copies a house's invite link; `label` shows "Copied!" for a moment.
  function copyHouseLink(slug, label, restoreKey) {
    var link = houseLink(slug);
    var mark = function () {
      if (slug === HOUSE_SLUG) stored("binDutyInvited", true);
      label.textContent = tr("housesCopied");
      label.classList.add("copied");
      setTimeout(function () {
        label.textContent = tr(restoreKey);
        label.classList.remove("copied");
        renderStart();
      }, 1800);
    };
    var byHand = function () { window.prompt(tr("housesCopyManual"), link); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(link).then(mark).catch(byHand);
    else byHand();
  }
  document.getElementById("inviteBtn").addEventListener("click", function (e) { copyHouseLink(HOUSE_SLUG, e.currentTarget, "inviteBtn"); });

  function renderFooterRange() {
    var el = document.getElementById("footerRange");
    var b = scheduleBounds();
    if (!el) return;
    if (!b.first) { el.textContent = ""; return; }
    // The hand-checked calendar covers whole months: the 1st of the first to the last day of the last.
    // An address's dates come from a rolling file, so show exactly the first and last date there are.
    if (!LOCATION.location) {
      var lastMonth = b.last.split("-");
      b = { first: b.first.slice(0, 7) + "-01", last: b.last.slice(0, 7) + "-" + String(new Date(Number(lastMonth[0]), Number(lastMonth[1]), 0).getDate()).padStart(2, "0") };
    }
    var locale = currentLang, formatter = null;
    try {
      formatter = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric" });
      // A browser that doesn't know the language silently answers in English — then use the app's own month names.
      if (formatter.resolvedOptions().locale.toLowerCase().indexOf(locale) !== 0) formatter = null;
    } catch (e) { formatter = null; }
    var show = function (iso) {
      var d = new Date(iso + "T00:00:00");
      if (formatter) return formatter.format(d);
      return d.getDate() + (locale === "lb" ? ". " : " ") + tr("months")[d.getMonth()] + " " + d.getFullYear();
    };
    // A house with an address gets its dates from the national open-data file, not the hand-checked calendar.
    el.textContent = fmt(LOCATION.location ? "locFooter" : "footerText", { from: show(b.first), to: show(b.last), source: LOCATION.location && LOCATION.location.zone ? "vdl.lu" : "data.public.lu" });
  }

  function renderScheduleNote() {
    var last = "";
    Object.keys(SCHEDULE || {}).forEach(function (mk) {
      Object.keys(SCHEDULE[mk]).forEach(function (d) {
        if (!SCHEDULE[mk][d] || SCHEDULE[mk][d] === "HOLIDAY") return;
        var k = mk + "-" + String(d).padStart(2, "0");
        if (k > last) last = k;
      });
    });
    var text = "";
    if (last) {
      var end = new Date(last + "T00:00:00");
      var now = new Date();
      var daysLeft = Math.round((end - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
      if (daysLeft <= 30) text = fmt(daysLeft < 0 ? "scheduleEnded" : "scheduleEnds", { date: fmtLong(end) });
    }
    ["scheduleNoteHome", "scheduleNoteRoster"].forEach(function (id) {
      var el = document.getElementById(id);
      el.textContent = text;
      el.hidden = !text;
    });
  }

  function applyLang() {
    var meta = window.LANGS.find(function (l) { return l.code === currentLang; }) || window.LANGS[0];
    document.documentElement.setAttribute("dir", meta.dir);
    document.documentElement.setAttribute("lang", meta.code);
    document.body.style.fontFamily = meta.font ? meta.font + ", 'Inter', system-ui, sans-serif" : "";

    document.querySelectorAll("[data-i18n]").forEach(function (el) {
      var key = el.getAttribute("data-i18n");
      var val = tr(key);
      if (val != null) el.textContent = val;
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach(function (el) {
      var key = el.getAttribute("data-i18n-placeholder");
      var val = tr(key);
      if (val != null) el.placeholder = val;
    });
    document.querySelectorAll("[data-i18n-title]").forEach(function (el) {
      var val = tr(el.getAttribute("data-i18n-title"));
      if (val != null) { el.title = val; el.setAttribute("aria-label", val); }
    });
    chatRerender();

    renderLangRow();
    var todayLabelEl = document.getElementById("todayLabel");
    if (todayLabelEl) {
      todayLabelEl.textContent = fmtShort(today) + " · " + String(tr("months")[today.getMonth()]).slice(0, 3) + " " + today.getDate();
    }
    renderWeekStrip();
    renderThisWeek();
    renderDuty();
    renderGuide();
    renderLegend();
    renderStakes();
    renderCalendar();
    renderTaskForm();
    renderTask(currentTask);
    renderNotifyForm();
    renderPushUI();
    renderHousesList();
    renderDestroyBox();
    gameShowItem();
    loadLeaderboard();
    loadSubscribers();
    loadMySubscription();
    renderMeSelect();
    renderDonateSelect();
    loadAchievements();
    loadReactions();
    renderScheduleNote();
    renderFooterRange();
    renderStart();
    renderLocation();
  }

  function renderBadges(container, codes) {
    container.innerHTML = "";
    if (codes === "HOLIDAY") {
      var h = document.createElement("span");
      h.className = "holiday-note";
      h.textContent = tr("publicHoliday");
      container.appendChild(h);
      return;
    }
    if (!codes) {
      var n = document.createElement("span");
      n.className = "none";
      n.textContent = tr("nothingScheduled");
      container.appendChild(n);
      return;
    }
    codes.split("").forEach(function (c) {
      if (!BIN_COLOR[c]) return;
      var b = document.createElement("span");
      b.className = "badge";
      b.appendChild(dot(BIN_COLOR[c]));
      b.appendChild(document.createTextNode(binLabel(c)));
      container.appendChild(b);
    });
  }

  // ---- week strip ----
  function renderWeekStrip() {
    var strip = document.getElementById("weekStrip");
    if (!strip) return;
    strip.innerHTML = "";
    for (var i = 0; i < 7; i++) {
      var d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
      var cell = document.createElement("div");
      cell.className = "day" + (i === 0 ? " today" : "");
      var codes = codesFor(d);
      var dotsHtml = "";
      if (codes && codes !== "HOLIDAY") {
        dotsHtml = codes.split("").map(function (c) {
          return BIN_COLOR[c] ? '<span class="dot" style="background:' + BIN_COLOR[c] + '"></span>' : "";
        }).join("");
      }
      cell.innerHTML =
        '<div class="dow">' + fmtShort(d) + '</div>' +
        '<div class="num mono">' + d.getDate() + '</div>' +
        '<div class="dots">' + (codes === "HOLIDAY" ? '<span class="dot" style="background:var(--wrong)"></span>' : dotsHtml) + '</div>';
      strip.appendChild(cell);
    }
  }

  // ---- "This week" on Home: only the days in the next 7 that actually have
  // a collection, one compact row each (the full 7-day strip lives on the
  // Roster tab) ----
  // "Today" / "Tonight" / "In 3 days", or "Done" once its bins are in (or it was skipped).
  function setWhen(el, date, days) {
    var h = TASK_HISTORY[dateKeyOf(date)];
    var done = !!(h && (h.back_at || h.skipped_at));
    el.textContent = done ? "✓ " + tr("relDone") : days === 0 ? tr("relToday") : days === 1 ? tr("relTonight") : fmt("relInDays", { n: days });
    el.classList.toggle("tonight", !done && days === 1);
  }

  function renderThisWeek() {
    var list = document.getElementById("thisWeekList");
    if (!list) return;
    list.innerHTML = "";
    var shown = 0;
    for (var i = 0; i < 7; i++) {
      var d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
      var codes = codesFor(d);
      if (!codes) continue;
      var row = document.createElement("div");
      row.className = "this-week-row";
      var dateEl = document.createElement("span");
      dateEl.className = "tw-date";
      dateEl.textContent = fmtShort(d) + " " + d.getDate();
      row.appendChild(dateEl);
      var badges = document.createElement("span");
      badges.className = "badge-row";
      if (codes === "HOLIDAY") {
        var h = document.createElement("span");
        h.className = "holiday-note";
        h.style.fontSize = "11px";
        h.textContent = tr("publicHoliday");
        badges.appendChild(h);
      } else {
        codes.split("").forEach(function (c) {
          if (!BIN_COLOR[c]) return;
          var b = document.createElement("span");
          b.className = "badge";
          b.style.background = BIN_COLOR[c];
          b.textContent = binLabel(c);
          badges.appendChild(b);
        });
      }
      row.appendChild(badges);
      var rel = document.createElement("span");
      rel.className = "tw-rel";
      setWhen(rel, d, i);
      row.appendChild(rel);
      list.appendChild(row);
      shown++;
    }
    if (!shown) {
      var none = document.createElement("div");
      none.className = "this-week-empty";
      none.textContent = tr("thisWeekEmpty");
      list.appendChild(none);
    }
  }

  // ---- duty ----
  function renderDuty() {
    document.getElementById("dutyName").textContent = thisWeek.name;
    renderWeekBadges();
    renderUpcoming();
    renderRotationList(document.getElementById("rosterStrip"));
    renderRosterAvatars(document.getElementById("rosterStripHome"));
  }

  function solidBadge(code) {
    var b = document.createElement("span");
    b.className = "badge";
    b.style.background = BIN_COLOR[code];
    b.textContent = binLabel(code);
    return b;
  }

  // Every bin type collected at some point this week (Mon–Sun), once each.
  function renderWeekBadges() {
    var el = document.getElementById("weekBadges");
    if (!el) return;
    el.innerHTML = "";
    var mon = mondayOf(today);
    var seen = {};
    for (var i = 0; i < 7; i++) {
      var d = new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + i);
      var codes = codesFor(d);
      if (!codes || codes === "HOLIDAY") continue;
      codes.split("").forEach(function (c) {
        if (BIN_COLOR[c] && !seen[c]) { seen[c] = true; el.appendChild(solidBadge(c)); }
      });
    }
    if (!el.children.length) {
      var n = document.createElement("span");
      n.className = "none";
      n.textContent = tr("nothingScheduled");
      el.appendChild(n);
    }
  }

  // The next three collection days, looking up to three weeks ahead.
  function renderUpcoming() {
    var list = document.getElementById("upcomingList");
    if (!list) return;
    list.innerHTML = "";
    var shown = 0;
    for (var i = 0; i < 21 && shown < 3; i++) {
      var d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
      var codes = codesFor(d);
      if (!codes || codes === "HOLIDAY") continue;
      var row = document.createElement("div");
      row.className = "poster upcoming-row";
      var tile = document.createElement("div");
      tile.className = "date-tile";
      var dow = document.createElement("div");
      dow.className = "dt-dow";
      dow.textContent = fmtShort(d);
      var num = document.createElement("div");
      num.className = "dt-num";
      num.textContent = d.getDate();
      tile.appendChild(dow);
      tile.appendChild(num);
      row.appendChild(tile);
      var badges = document.createElement("span");
      badges.className = "badge-row";
      codes.split("").forEach(function (c) { if (BIN_COLOR[c]) badges.appendChild(solidBadge(c)); });
      row.appendChild(badges);
      var rel = document.createElement("span");
      rel.className = "up-rel";
      setWhen(rel, d, i);
      row.appendChild(rel);
      list.appendChild(row);
      shown++;
    }
    if (!shown) {
      var none = document.createElement("div");
      none.className = "upcoming-empty";
      none.textContent = tr("thisWeekEmpty");
      list.appendChild(none);
    }
  }

  // Everyone, starting from whoever has this week, in the order their
  // turns come up — with the remove control kept per row.
  function renderRotationList(container) {
    if (!container) return;
    container.innerHTML = "";
    var n = ROSTER.length;
    for (var k = 0; k < n; k++) {
      var name = ROSTER[(thisWeek.idx + k) % n];
      var row = document.createElement("div");
      row.className = "poster rotation-row" + (subscribedNames[name] ? " subscribed" : "");
      var av = document.createElement("span");
      av.className = "avatar";
      av.textContent = initials(name);
      if (subscribedNames[name]) av.title = tr("subscribedBadge");
      row.appendChild(av);
      var text = document.createElement("div");
      text.className = "rr-text";
      var nm = document.createElement("div");
      nm.className = "rr-name";
      nm.textContent = name;
      text.appendChild(nm);
      if (ROSTER_OCCUPATION[name]) {
        var occ = document.createElement("div");
        occ.className = "rr-occ";
        occ.textContent = ROSTER_OCCUPATION[name];
        text.appendChild(occ);
      }
      row.appendChild(text);
      var when = document.createElement("span");
      when.className = "rr-when";
      when.textContent = k === 0 ? tr("relThisWeek") : k === 1 ? tr("relNextWeek") : fmt("relInWeeks", { n: k });
      row.appendChild(when);
      var removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "chip-remove";
      removeBtn.setAttribute("aria-label", "Remove " + name);
      removeBtn.textContent = "×";
      removeBtn.addEventListener("click", (function (nm2, rowEl) { return function () { askRemove(nm2, rowEl); }; })(name, row));
      row.appendChild(removeBtn);
      container.appendChild(row);
    }
  }

  // Home's compact roster: a circle per person with the name (and
  // occupation, when set) stacked underneath — read-only; adding/removing
  // people stays on the Roster tab.
  function renderRosterAvatars(container) {
    if (!container) return;
    container.innerHTML = "";
    ROSTER.forEach(function (name) {
      var person = document.createElement("div");
      person.className = "roster-person" + (subscribedNames[name] ? " subscribed" : "");
      var av = document.createElement("span");
      av.className = "avatar";
      av.textContent = initials(name);
      if (subscribedNames[name]) av.title = tr("subscribedBadge");
      person.appendChild(av);
      var nm = document.createElement("div");
      nm.className = "rp-name";
      nm.textContent = name;
      person.appendChild(nm);
      if (ROSTER_OCCUPATION[name]) {
        var occ = document.createElement("div");
        occ.className = "rp-occ";
        occ.textContent = ROSTER_OCCUPATION[name];
        person.appendChild(occ);
      }
      container.appendChild(person);
    });
  }

  // ---- roster management (add / remove housemates) ----
  var rosterMsg = document.getElementById("rosterMsg");
  var addNameInput = document.getElementById("addNameInput");
  var addNameBtn = document.getElementById("addNameBtn");

  function loadRosterFull() {
    return apiFetch(api("/api/roster/full"))
      .then(function (r) { if (!r.ok) throw new Error("bad status"); return r.json(); })
      .then(function (rows) {
        ROSTER_OCCUPATION = {};
        ROSTER_CREATED_AT = {};
        rows.forEach(function (row) {
          if (row.occupation) ROSTER_OCCUPATION[row.name] = row.occupation;
          if (row.created_at) ROSTER_CREATED_AT[row.name] = row.created_at;
        });
        renderDuty();
        renderProfileHead();
      })
      .catch(function () {});
  }

  function afterRosterChange(newRoster) {
    ROSTER = newRoster;
    recomputeWeek();
    renderDuty();
    renderTaskForm();
    renderNotifyForm();
    loadTask();
    loadLeaderboard();
    loadRosterFull();
    renderMeSelect();
    renderDonateSelect();
    renderStart();
  }

  function addToRoster() {
    var name = addNameInput.value.trim();
    if (!name) return;
    addNameBtn.disabled = true;
    apiFetch(api("/api/roster"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: name })
    })
      .then(function (r) {
        if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || "failed"); });
        return r.json();
      })
      .then(function (roster) {
        addNameInput.value = "";
        rosterMsg.textContent = "";
        afterRosterChange(roster);
      })
      .catch(function (e) { rosterMsg.textContent = e.message || tr("tryAgain"); })
      .finally(function () { addNameBtn.disabled = false; });
  }

  // × asks first, in the row itself.
  function askRemove(name, row) {
    row.textContent = "";
    row.classList.add("asking");
    var q = document.createElement("div");
    q.className = "remove-ask";
    q.textContent = fmt("removeAsk", { name: name });
    var yes = document.createElement("button");
    yes.type = "button";
    yes.className = "stamp-btn destroy-btn";
    yes.textContent = tr("removeYes");
    yes.addEventListener("click", function () { yes.disabled = true; removeFromRoster(name); });
    var no = document.createElement("button");
    no.type = "button";
    no.className = "stamp-btn ghost";
    no.textContent = tr("authCancel");
    no.addEventListener("click", renderDuty);
    var buttons = document.createElement("div");
    buttons.className = "remove-buttons";
    buttons.appendChild(yes);
    buttons.appendChild(no);
    row.appendChild(q);
    row.appendChild(buttons);
    no.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  }

  function offerUndo(name, token) {
    rosterMsg.textContent = fmt("removedMsg", { name: name }) + " ";
    if (!token) return;
    var b = document.createElement("button");
    b.type = "button";
    b.className = "undo-btn";
    b.textContent = tr("undoBtn");
    b.addEventListener("click", function () {
      b.disabled = true;
      apiFetch(api("/api/roster/undo"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: token }) })
        .then(function (r) { if (!r.ok) throw new Error("failed"); return r.json(); })
        .then(function (roster) { rosterMsg.textContent = ""; afterRosterChange(roster); loadSubscribers(); })
        .catch(function () { rosterMsg.textContent = tr("tryAgain"); });
    });
    rosterMsg.appendChild(b);
  }

  function removeFromRoster(name) {
    var undoToken = "";
    var ownerToken = HOUSE_SLUG ? getOwnerTokens()[HOUSE_SLUG] : null;
    apiFetch(api("/api/roster/" + encodeURIComponent(name)), { method: "DELETE", headers: ownerToken ? { "x-owner-token": ownerToken } : {} })
      .then(function (r) {
        if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || "failed"); });
        undoToken = r.headers.get("x-undo-token") || "";
        return r.json();
      })
      .then(function (roster) {
        afterRosterChange(roster);
        offerUndo(name, undoToken);
      })
      .catch(function (e) { renderDuty(); rosterMsg.textContent = e.message || tr("tryAgain"); });
  }

  addNameBtn.addEventListener("click", addToRoster);
  addNameInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); addToRoster(); }
  });

  // ---- sort-it game ----
  var gScore = document.getElementById("gScore");
  var gStreak = document.getElementById("gStreak");
  var gBest = document.getElementById("gBest");
  var gItemEl = document.getElementById("gameItem");
  var gNameEl = document.getElementById("gItemName");
  var gBinsEl = document.getElementById("binButtons");
  var gFeedbackEl = document.getElementById("gFeedback");
  var gProgressEl = document.getElementById("gProgress");
  var gNextBtn = document.getElementById("gNextBtn");
  var gQueue = [], gIndex = 0, gScoreVal = 0, gStreakVal = 0, gBestVal = 0, gAnswered = false, gRoundReported = false;
  var gButtonsByCode = {};

  try { gBestVal = parseInt(localStorage.getItem(houseKey("binDutyBestStreak")) || "0", 10) || 0; } catch (e) { gBestVal = 0; }
  gBest.textContent = gBestVal;

  function shuffle(arr) {
    var a = arr.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }

  GAME_CODES.forEach(function (code) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "bin-btn";
    btn.style.background = BIN_COLOR[code];
    btn.innerHTML = '<span class="bin-btn-label"></span>';
    btn.addEventListener("click", function () { gameAnswer(code, btn); });
    gBinsEl.appendChild(btn);
    gButtonsByCode[code] = btn;
  });

  function gameResetButtons() {
    GAME_CODES.forEach(function (code) {
      var btn = gButtonsByCode[code];
      btn.disabled = false;
      btn.classList.remove("pick-correct", "pick-wrong");
      btn.querySelector(".bin-btn-label").textContent = binShort(code);
    });
  }

  function gameShowItem() {
    gAnswered = false;
    gFeedbackEl.textContent = "";
    gItemEl.classList.remove("correct", "wrong", "pulse");
    gameResetButtons();
    gNextBtn.disabled = true;

    if (gIndex >= gQueue.length) {
      gNameEl.textContent = tr("roundComplete");
      document.getElementById("gEyebrow").textContent = tr("scoreLabel") + " " + gScoreVal + " / " + gQueue.length;
      gBinsEl.style.display = "none";
      gProgressEl.textContent = tr("bestLabel") + ": " + gBestVal;
      gNextBtn.textContent = tr("playAgain");
      gNextBtn.disabled = false;
      gFeedbackEl.textContent = gScoreVal === gQueue.length ? tr("perfectRound") : tr("solidRound");
      if (gScoreVal === gQueue.length && ME && !gRoundReported) {
        gRoundReported = true;
        apiFetch(api("/api/quiz/complete"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: ME, correct: gScoreVal, total: gQueue.length })
        })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (data) { if (data && data.awarded) celebrateAchievements(data.unlocked); })
          .catch(function () {});
      }
      return;
    }

    gBinsEl.style.display = "";
    document.getElementById("gEyebrow").textContent = tr("tapRightBin");
    gNextBtn.textContent = tr("next");
    gNameEl.textContent = gQueue[gIndex].name;
    gProgressEl.textContent = fmt("quizProgress", { n: gIndex + 1, total: gQueue.length });
    var bar = document.getElementById("gBar");
    if (bar) bar.style.width = Math.round((gIndex / gQueue.length) * 100) + "%";
  }

  function gameAnswer(code, btn) {
    if (gAnswered || gIndex >= gQueue.length) return;
    gAnswered = true;
    var item = gQueue[gIndex];
    var correct = code === item.code;

    GAME_CODES.forEach(function (c) { gButtonsByCode[c].disabled = true; });

    if (correct) {
      gScoreVal++; gStreakVal++;
      if (gStreakVal > gBestVal) {
        gBestVal = gStreakVal; gBest.textContent = gBestVal;
        try { localStorage.setItem(houseKey("binDutyBestStreak"), String(gBestVal)); } catch (e) {}
        if (statStreak) statStreak.textContent = gBestVal;
      }
      btn.classList.add("pick-correct");
      gItemEl.classList.add("correct", "pulse");
      gFeedbackEl.innerHTML = "<strong>" + tr("rightWord") + "</strong> " + item.why;
    } else {
      gStreakVal = 0;
      btn.classList.add("pick-wrong");
      gButtonsByCode[item.code].classList.add("pick-correct");
      gItemEl.classList.add("wrong", "pulse");
      gFeedbackEl.innerHTML = "<strong>" + tr("notQuiteWord") + "</strong> " + item.why;
    }

    gScore.textContent = gScoreVal;
    gStreak.textContent = gStreakVal;
    gNextBtn.disabled = false;
  }

  gNextBtn.addEventListener("click", function () {
    if (gIndex >= gQueue.length) {
      gQueue = shuffle(ITEMS);
      gIndex = 0; gScoreVal = 0; gStreakVal = 0; gRoundReported = false;
      gScore.textContent = "0"; gStreak.textContent = "0";
      gameShowItem();
      return;
    }
    gIndex++;
    gameShowItem();
  });

  gQueue = shuffle(ITEMS);

  // ---- sorting guide ----
  function renderGuide() {
    var grid = document.getElementById("guideGrid");
    grid.innerHTML = "";
    GAME_CODES.forEach(function (code) {
      var g = guideFor(code);
      var card = document.createElement("div");
      card.className = "guide-card" + (g.flagged ? " flagged" : "");
      card.innerHTML =
        '<span class="guide-letter" style="background:' + BIN_COLOR[code] + '"></span>' +
        '<div><span class="guide-title">' + code + ' · ' + g.title + '</span> ' +
        '<span class="guide-body" style="display:inline;">' + g.body + '</span></div>';
      grid.appendChild(card);
    });
    var vn = document.getElementById("verifyNote");
    if (!vn.dataset.custom) vn.textContent = fmt("verifyPrefix", {}) + " " + fmtLong(today);
  }

  // ---- "worth knowing" tip on the Full Calendar section: a different one
  // each week, same week clock as the duty rotation, so it's identical for
  // everyone in the house at any given moment and just moves on Monday. ----
  function renderStakes() {
    var stories = tr("stakesStories");
    if (!stories || !stories.length) return;
    var idx = ((weeksSinceAnchor(today) % stories.length) + stories.length) % stories.length;
    var story = stories[idx];
    document.getElementById("stakesStrong").textContent = story.strong;
    document.getElementById("stakesRest").textContent = story.rest;
  }

  // ---- legend ----
  function renderLegend() {
    var row = document.getElementById("legendRow");
    row.innerHTML = "";
    GAME_CODES.forEach(function (code) {
      var s = document.createElement("span");
      s.appendChild(dot(BIN_COLOR[code]));
      s.appendChild(document.createTextNode(code + " " + binLabel(code)));
      row.appendChild(s);
    });
    var hs = document.createElement("span");
    hs.appendChild(dot("var(--wrong)"));
    hs.appendChild(document.createTextNode(tr("publicHoliday")));
    row.appendChild(hs);
  }

  // ---- calendar ----
  // Every month the schedule has dates for, in order — so adding a quarter to
  // the schedule needs no change here.
  function calendarMonths() {
    return Object.keys(SCHEDULE || {}).sort().map(function (k) {
      var p = k.split("-");
      return { y: Number(p[0]), m: Number(p[1]) - 1 };
    });
  }
  // date_key -> {codes, out_by, out_at, back_by, back_at, hasOutPhoto,
  // hasBackPhoto} for every task ever started, so the full calendar can
  // show who actually marked a collection out/back — not just whose
  // rotation turn it theoretically was — and whether proof photos exist.
  var TASK_HISTORY = {};
  function loadTaskHistory() {
    // Returns the promise — callers that render the "next collection"
    // fallback (which reads TASK_HISTORY) sequence themselves after this,
    // so that check never runs against stale/empty history.
    return apiFetch(api("/api/tasks/history"))
      .then(function (r) { if (!r.ok) throw new Error("bad status"); return r.json(); })
      .then(function (rows) {
        TASK_HISTORY = {};
        rows.forEach(function (r) { TASK_HISTORY[r.date_key] = r; });
        renderCalendar();
        renderThisWeek();
        renderUpcoming();
      })
      .catch(function () {});
  }

  function renderCalendar() {
    var container = document.getElementById("calendarMonths");
    container.innerHTML = "";
    calendarMonths().forEach(function (mo) {
      var details = document.createElement("details");
      details.className = "month";
      var isCurrent = today.getFullYear() === mo.y && today.getMonth() === mo.m;
      if (isCurrent) details.open = true;

      var summary = document.createElement("summary");
      summary.textContent = tr("months")[mo.m] + " " + mo.y;
      details.appendChild(summary);

      var body = document.createElement("div");
      body.className = "month-body";
      var table = document.createElement("table");
      table.className = "cal";
      var thead = document.createElement("tr");
      tr("weekdays").forEach(function (dw) {
        var th = document.createElement("th");
        th.textContent = dw;
        thead.appendChild(th);
      });
      table.appendChild(thead);

      var firstOfMonth = new Date(mo.y, mo.m, 1);
      var lastOfMonth = new Date(mo.y, mo.m + 1, 0);
      var startOffset = (firstOfMonth.getDay() + 6) % 7;
      var totalRows = Math.ceil((startOffset + lastOfMonth.getDate()) / 7);
      var dayNum = 1;

      for (var r = 0; r < totalRows; r++) {
        var trEl = document.createElement("tr");
        for (var c = 0; c < 7; c++) {
          var td = document.createElement("td");
          var cellIndex = r * 7 + c;
          if (cellIndex >= startOffset && dayNum <= lastOfMonth.getDate()) {
            var thisDate = new Date(mo.y, mo.m, dayNum);
            var codes2 = codesFor(thisDate);
            var isToday = thisDate.toDateString() === today.toDateString();
            var hist = TASK_HISTORY[dateKeyOf(thisDate)];
            var hasPhotos = !!(hist && (hist.hasOutPhoto || hist.hasBackPhoto));
            var cellDiv = document.createElement("div");
            cellDiv.className = "cal-cell" + (codes2 && codes2 !== "HOLIDAY" ? " has-data" : "") + (codes2 === "HOLIDAY" ? " holiday" : "") + (hasPhotos ? " has-photos" : "");
            if (isToday) cellDiv.style.outline = "1.5px solid var(--accent)";
            var dotsMarkup = "";
            if (codes2 && codes2 !== "HOLIDAY") {
              dotsMarkup = codes2.split("").map(function (cc) {
                return BIN_COLOR[cc] ? '<span class="dot" style="background:' + BIN_COLOR[cc] + '"></span>' : "";
              }).join("");
            }
            // Who actually marked it out — not just whose rotation turn it
            // theoretically was — shown right on the day, plus a camera
            // glyph when a proof photo exists for it.
            var whoMarkup = hist && hist.out_by
              ? '<span class="cal-who">' + initials(hist.out_by) + '</span>' + (hasPhotos ? '<span class="cal-cam">\u{1F4F7}</span>' : "")
              : hist && hist.skipped_at
                ? '<span class="cal-who skipped" title="' + tr("skippedCalTitle") + '">\u2013</span>'
                : "";
            cellDiv.innerHTML =
              '<span class="n mono">' + dayNum + '</span>' +
              (codes2 === "HOLIDAY" ? '<span class="hday"></span>' : '<span class="dots">' + dotsMarkup + '</span>') +
              whoMarkup;
            if (hasPhotos) {
              cellDiv.setAttribute("role", "button");
              cellDiv.setAttribute("tabindex", "0");
              (function (dateKey, histRow) {
                cellDiv.addEventListener("click", function () { openTaskPhotoModal(dateKey, histRow); });
                cellDiv.addEventListener("keydown", function (ev) {
                  if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); openTaskPhotoModal(dateKey, histRow); }
                });
              })(dateKeyOf(thisDate), hist);
            }
            td.appendChild(cellDiv);
            dayNum++;
          }
          trEl.appendChild(td);
        }
        table.appendChild(trEl);
      }
      body.appendChild(table);
      details.appendChild(body);
      container.appendChild(details);
    });
  }

  // ---- proof-photo viewer for a past calendar day ----
  var photoModalEl = document.getElementById("taskPhotoModal");
  var photoModalTitle = document.getElementById("photoModalTitle");
  var photoModalGrid = document.getElementById("photoModalGrid");
  function openTaskPhotoModal(dateKey, hist) {
    photoModalTitle.textContent = fmtLong(new Date(dateKey + "T00:00:00"));
    photoModalGrid.innerHTML = "";
    [
      { which: "out", has: hist.hasOutPhoto, who: hist.out_by, takenAt: hist.out_photo_taken_at, captionKey: "photoModalOutCaption" },
      { which: "back", has: hist.hasBackPhoto, who: hist.back_by, takenAt: hist.back_photo_taken_at, captionKey: "photoModalBackCaption" }
    ].forEach(function (entry) {
      if (!entry.has) return;
      var fig = document.createElement("figure");
      fig.className = "photo-modal-fig";
      var img = document.createElement("img");
      img.src = api("/api/tasks/" + dateKey + "/photo/" + entry.which);
      img.alt = tr(entry.captionKey);
      img.loading = "lazy";
      fig.appendChild(img);
      var cap = document.createElement("figcaption");
      cap.textContent = tr(entry.captionKey) + (entry.who ? " — " + entry.who : "");
      fig.appendChild(cap);
      if (entry.takenAt) {
        var takenDate = new Date(entry.takenAt);
        if (!isNaN(takenDate)) {
          var stampLine = document.createElement("div");
          stampLine.className = "photo-modal-stamp";
          stampLine.textContent = tr("photoTakenLabel") + " " + fmtLong(takenDate) + ", " +
            String(takenDate.getHours()).padStart(2, "0") + ":" + String(takenDate.getMinutes()).padStart(2, "0");
          fig.appendChild(stampLine);
        }
      }
      photoModalGrid.appendChild(fig);
    });
    photoModalEl.hidden = false;
  }
  function closeTaskPhotoModal() {
    photoModalEl.hidden = true;
    photoModalGrid.innerHTML = "";
  }
  document.getElementById("photoModalClose").addEventListener("click", closeTaskPhotoModal);
  document.getElementById("photoModalBackdrop").addEventListener("click", closeTaskPhotoModal);
  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape" && !photoModalEl.hidden) closeTaskPhotoModal();
  });

  // ---- bin duty task: two-step out/back confirmation + leaderboard ----
  var taskDateLabel = document.getElementById("taskDateLabel");
  var taskBadges = document.getElementById("taskBadges");
  var claimStatus = document.getElementById("claimStatus");
  var outRow = document.getElementById("outRow");
  var backRow = document.getElementById("backRow");
  var outNameSelect = document.getElementById("outNameSelect");
  var backNameSelect = document.getElementById("backNameSelect");
  var outBtn = document.getElementById("outBtn");
  var skipBtn = document.getElementById("skipBtn");
  var skipNotice = document.getElementById("skipNotice");
  var skipNoticeText = document.getElementById("skipNoticeText");
  var unskipBtn = document.getElementById("unskipBtn");
  var backBtn = document.getElementById("backBtn");
  var leaderboardEl = document.getElementById("leaderboard");
  var currentTask = null;
  var lastRenderedTaskKey = null;

  // ---- optional proof photo on out/back: a small attach control that
  // previews the chosen image locally (an object URL — nothing is
  // uploaded until the Mark-out/Confirm-back button is pressed) and
  // resets itself whenever the underlying task changes. ----
  // ---- reading a photo's real creation time from its own EXIF data,
  // client-side — so "when was this actually taken" isn't just taken on
  // faith, whether the photo comes from the camera or the library. Only
  // JPEGs carry EXIF; anything else (PNG, HEIC re-encoded by the browser,
  // etc.) falls back to the file's own lastModified, clearly labeled as
  // such since that's a weaker signal (it's when the FILE was last
  // touched, not necessarily when the photo was taken). Hand-rolled
  // rather than a library: this only ever needs one tag out of a JPEG's
  // first ~64KB, not a general-purpose EXIF reader. ----
  function readExifDate(file) {
    return new Promise(function (resolve) {
      if (!file || !/^image\/jpe?g$/i.test(file.type)) { resolve(null); return; }
      var reader = new FileReader();
      reader.onerror = function () { resolve(null); };
      reader.onload = function () {
        try { resolve(parseExifDate(new DataView(reader.result))); }
        catch (e) { resolve(null); }
      };
      reader.readAsArrayBuffer(file.slice(0, 131072)); // EXIF always sits near the start
    });
  }
  function parseExifDate(view) {
    if (view.byteLength < 4 || view.getUint16(0) !== 0xFFD8) return null; // not a JPEG
    var offset = 2;
    while (offset + 4 <= view.byteLength) {
      var marker = view.getUint16(offset);
      if ((marker & 0xFF00) !== 0xFF00) break; // not a real marker — give up
      var segLen = view.getUint16(offset + 2);
      if (marker === 0xFFE1 && offset + 4 + 6 <= view.byteLength && view.getUint32(offset + 4) === 0x45786966) {
        var tiffStart = offset + 4 + 6; // past marker, length, "Exif\0\0"
        return readExifTiff(view, tiffStart);
      }
      offset += 2 + segLen;
    }
    return null;
  }
  function readExifTiff(view, tiffStart) {
    var little = view.getUint16(tiffStart) === 0x4949;
    var ifd0 = tiffStart + view.getUint32(tiffStart + 4, little);
    var dateStr = null, subIfdOffset = null;
    var entries = view.getUint16(ifd0, little);
    for (var i = 0; i < entries; i++) {
      var e = ifd0 + 2 + i * 12;
      var tag = view.getUint16(e, little);
      if (tag === 0x8769) subIfdOffset = tiffStart + view.getUint32(e + 8, little); // Exif SubIFD pointer
      else if (tag === 0x0132) dateStr = readExifAscii(view, tiffStart, e, little); // plain DateTime, fallback
    }
    if (subIfdOffset != null) {
      var subEntries = view.getUint16(subIfdOffset, little);
      for (var j = 0; j < subEntries; j++) {
        var se = subIfdOffset + 2 + j * 12;
        if (view.getUint16(se, little) === 0x9003) { // DateTimeOriginal — the one that matters
          dateStr = readExifAscii(view, tiffStart, se, little);
          break;
        }
      }
    }
    if (!dateStr) return null;
    var m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(dateStr);
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  }
  function readExifAscii(view, tiffStart, entryOffset, little) {
    var count = view.getUint32(entryOffset + 4, little);
    var valueOffset = entryOffset + 8;
    var dataStart = count <= 4 ? valueOffset : tiffStart + view.getUint32(valueOffset, little);
    var chars = [];
    for (var k = 0; k < count - 1 && dataStart + k < view.byteLength; k++) chars.push(String.fromCharCode(view.getUint8(dataStart + k)));
    return chars.join("");
  }

  // A picked-but-unsubmitted photo has to survive a page reload: the "back"
  // photo in particular is often picked hours after "out" was confirmed
  // (someone has to go back outside once the bin's actually been emptied),
  // long enough for iOS Safari to silently discard and reload the tab in
  // the background — no beforeunload warning fires for that, the in-memory
  // File is just gone, and the person never notices their photo wasn't
  // attached anymore. Stash every picked photo in IndexedDB immediately and
  // restore it on the next render of that same task/step so it's never
  // silently lost between picking it and pressing confirm.
  var pendingDbPromise = null;
  function pendingDb() {
    if (!pendingDbPromise) {
      pendingDbPromise = new Promise(function (resolve, reject) {
        if (!window.indexedDB) { reject(new Error("no indexedDB")); return; }
        var req = indexedDB.open("bin-duty-pending", 1);
        req.onupgradeneeded = function () { req.result.createObjectStore("photos"); };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
    }
    return pendingDbPromise;
  }
  function withPendingStore(mode, fn) {
    return pendingDb().then(function (db) {
      return new Promise(function (resolve) {
        var tx = db.transaction("photos", mode);
        var result = fn(tx.objectStore("photos"));
        tx.oncomplete = function () { resolve(result && result.result); };
        tx.onerror = function () { resolve(null); };
      });
    }).catch(function () { return null; });
  }
  function savePendingPhoto(key, record) { return withPendingStore("readwrite", function (store) { return store.put(record, key); }); }
  function loadPendingPhoto(key) { return withPendingStore("readonly", function (store) { return store.get(key); }); }
  function deletePendingPhoto(key) { return withPendingStore("readwrite", function (store) { return store.delete(key); }); }

  function makePhotoAttach(prefix) {
    var attachEl = document.getElementById(prefix + "PhotoAttach");
    var input = document.getElementById(prefix + "PhotoInput");
    var thumb = document.getElementById(prefix + "PhotoThumb");
    var clearBtn = document.getElementById(prefix + "PhotoClear");
    var metaEl = document.getElementById(prefix + "PhotoMeta");
    var file = null;
    var takenAt = null; // Date, or null when unknown
    var activeKey = null; // "out:2026-09-25" style IndexedDB key for the task/step this attach currently represents

    function reset() {
      if (activeKey) deletePendingPhoto(activeKey);
      activeKey = null;
      file = null;
      takenAt = null;
      input.value = "";
      if (thumb.src) URL.revokeObjectURL(thumb.src);
      thumb.removeAttribute("src");
      thumb.hidden = true;
      clearBtn.hidden = true;
      metaEl.hidden = true;
      metaEl.classList.remove("warn");
    }
    function renderMeta(date, fromExif) {
      if (!date) { metaEl.hidden = true; return; }
      var sameDay = date.toDateString() === new Date().toDateString();
      var stamp = fmtLong(date) + ", " + String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
      metaEl.textContent = (fromExif ? tr("photoTakenLabel") : tr("photoFileDateLabel")) + " " + stamp + (sameDay ? "" : " " + tr("photoNotTodayNote"));
      metaEl.classList.toggle("warn", !sameDay);
      metaEl.hidden = false;
    }
    // Called every time this attach becomes the active step for a task
    // (out photo when out isn't confirmed yet, back photo once it is). If
    // nothing's picked in this session yet, checks IndexedDB for a photo
    // that was picked before an in-between reload wiped this session's JS
    // state, and silently restores it so the person never has to notice.
    function forTask(dateKey) {
      var key = dateKey ? prefix + ":" + dateKey : null;
      activeKey = key;
      if (!key || file) return;
      loadPendingPhoto(key).then(function (record) {
        if (!record || activeKey !== key || file) return; // stale response, or the person already picked something since
        file = record.blob;
        takenAt = record.takenAt ? new Date(record.takenAt) : null;
        if (thumb.src) URL.revokeObjectURL(thumb.src);
        thumb.src = URL.createObjectURL(record.blob);
        thumb.hidden = false;
        clearBtn.hidden = false;
        renderMeta(takenAt, !!record.fromExif);
      });
    }
    input.addEventListener("change", function () {
      var f = input.files && input.files[0];
      if (!f) return;
      file = f;
      takenAt = null;
      if (thumb.src) URL.revokeObjectURL(thumb.src);
      thumb.src = URL.createObjectURL(f);
      thumb.hidden = false;
      clearBtn.hidden = false;
      metaEl.hidden = true;
      if (activeKey) savePendingPhoto(activeKey, { blob: f, takenAt: null, fromExif: false });
      readExifDate(f).then(function (exifDate) {
        if (file !== f) return; // a different file was picked while this was reading
        takenAt = exifDate || (f.lastModified ? new Date(f.lastModified) : null);
        renderMeta(takenAt, !!exifDate);
        if (activeKey) savePendingPhoto(activeKey, { blob: f, takenAt: takenAt ? takenAt.toISOString() : null, fromExif: !!exifDate });
      });
    });
    clearBtn.addEventListener("click", function (ev) { ev.preventDefault(); reset(); });

    return {
      getFile: function () { return file; },
      getTakenAt: function () { return takenAt; },
      reset: reset,
      forTask: forTask,
      setHidden: function (h) { attachEl.hidden = h; }
    };
  }
  var outPhoto = makePhotoAttach("out");
  var backPhoto = makePhotoAttach("back");
  // A picked photo only lives in memory until Mark-out/Confirm-back is
  // actually pressed — nothing is uploaded before that. Warn before an
  // accidental reload or tab close throws it away unsubmitted.
  window.addEventListener("beforeunload", function (ev) {
    if (outPhoto.getFile() || backPhoto.getFile()) {
      ev.preventDefault();
      ev.returnValue = "";
    }
  });

  function fillNameSelect(select) {
    var current = select.value;
    select.innerHTML = "";
    var known = ME && ROSTER.includes(ME);
    if (!known) {
      var ask = document.createElement("option");
      ask.value = "";
      ask.textContent = tr("mePickPrompt");
      select.appendChild(ask);
    }
    ROSTER.forEach(function (name) {
      var opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      select.appendChild(opt);
    });
    select.value = current && ROSTER.includes(current) ? current : known ? ME : "";
    syncSelectTrigger(select);
  }

  function renderTaskForm() {
    fillNameSelect(outNameSelect);
    fillNameSelect(backNameSelect);
  }

  // "Alex skipped today's bins — they were empty. [Undo skip]" — shown for a
  // skipped collection until its date has passed, so a skip made by mistake
  // (or by someone who shouldn't have) is visible and can be taken back.
  var skippedDateKey = null;
  function renderSkipNotice() {
    var todayKey = dateKeyOf(new Date());
    var found = null;
    Object.keys(TASK_HISTORY).sort().forEach(function (k) {
      var r = TASK_HISTORY[k];
      if (!found && r.skipped_at && k >= todayKey) found = r;
    });
    skippedDateKey = found ? found.date_key : null;
    skipNotice.hidden = !found;
    if (!found) return;
    skipNoticeText.textContent = found.date_key === todayKey
      ? fmt("skippedNotice", { name: found.skipped_by || "?" })
      : fmt("skippedNoticeLater", { name: found.skipped_by || "?", date: fmtShort(new Date(found.date_key + "T00:00:00")) + " " + new Date(found.date_key + "T00:00:00").getDate() });
  }
  unskipBtn.addEventListener("click", function () {
    if (!skippedDateKey) return;
    unskipBtn.disabled = true;
    apiFetch(api("/api/tasks/" + skippedDateKey + "/unskip"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
      .then(function (r) {
        if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || "failed"); });
        return r.json();
      })
      .then(function () { return loadTaskHistory().then(loadTask); })
      .catch(function (e) { claimStatus.textContent = e.message || tr("unskipFailed"); })
      .finally(function () { unskipBtn.disabled = false; });
  });

  function renderTask(task) {
    currentTask = task;
    // A picked-but-not-yet-submitted photo belongs to one specific task; if
    // the underlying task changed (a new day opened, or the current one
    // finished and something else took its place) any pending photo is
    // stale and gets dropped rather than silently attached to the wrong day.
    var taskKey = task ? task.date_key : null;
    if (taskKey !== lastRenderedTaskKey) {
      outPhoto.reset();
      backPhoto.reset();
      lastRenderedTaskKey = taskKey;
    }
    renderSkipNotice();
    var homeDutyAvatar = document.getElementById("homeDutyAvatar");
    var homeHero = document.getElementById("homeHero");
    var reactionsRowEl = document.getElementById("reactionsRow");
    if (!task) {
      // Nothing is open right now (today's collection is done, or its window
      // hasn't opened) — show the NEXT collection instead of an empty card,
      // with the button disabled until its window opens the evening before.
      // Reactions are only for a live task, so they stay hidden here.
      var next = null, nextOffset = 0;
      for (var i = 1; i <= 60; i++) {
        var cand = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
        var cc = codesFor(cand);
        if (!cc || cc === "HOLIDAY") continue;
        // A date can have real collection codes and still not be "next" —
        // its task may already be fully done (confirmed out AND back), most
        // commonly tonight's own task, finished before the actual pickup
        // day even arrives. TASK_HISTORY is kept fresh for exactly this
        // check (see loadTaskHistory, sequenced before this ever renders).
        var candHist = TASK_HISTORY[dateKeyOf(cand)];
        if (candHist && (candHist.back_at || candHist.skipped_at)) continue;
        next = cand; nextOffset = i; break;
      }
      backRow.hidden = true;
      backPhoto.setHidden(true);
      reactionsRowEl.hidden = true;
      skipBtn.hidden = true;
      if (!next) {
        taskDateLabel.textContent = "";
        taskBadges.innerHTML = "";
        outRow.hidden = true;
        outPhoto.setHidden(true);
        claimStatus.textContent = tr("taskNothing");
        homeDutyAvatar.hidden = true;
        homeHero.classList.add("no-task");
        return;
      }
      homeHero.classList.remove("no-task");
      taskDateLabel.textContent = nextOffset === 1 ? tr("tonightBinsLabel") : fmtLong(next);
      renderBadges(taskBadges, codesFor(next));
      var who = personForWeek(next).name;
      homeDutyAvatar.hidden = false;
      homeDutyAvatar.textContent = initials(who);
      claimStatus.innerHTML = "";
      var upParts = fmt(nextOffset === 1 ? "dutyTonight" : "dutyUpcoming", { name: who }).split(who);
      claimStatus.appendChild(document.createTextNode(upParts[0]));
      var upStrong = document.createElement("strong");
      upStrong.textContent = who;
      claimStatus.appendChild(upStrong);
      claimStatus.appendChild(document.createTextNode(upParts[1] || ""));
      var opens = new Date(next.getFullYear(), next.getMonth(), next.getDate() - 1);
      outRow.hidden = false;
      // Not open yet, so no photo attach either — nothing to confirm.
      outPhoto.setHidden(true);
      outNameSelect.hidden = true;
      outBtn.disabled = true;
      outBtn.textContent = fmt("opensLater", { date: fmtShort(opens) + " " + opens.getDate() });
      return;
    }
    homeHero.classList.remove("no-task");
    outBtn.disabled = false;
    outBtn.textContent = tr("confirmOutBtn");
    reactionsRowEl.hidden = false;
    loadReactions();

    var date = new Date(task.date_key + "T00:00:00");
    // The mockup's "TONIGHT'S BINS" eyebrow, but only when that's literally
    // true — an overdue or same-day task shows its real date instead, since
    // that's the whole point of surfacing it.
    var isTomorrow = date.toDateString() === tomorrow.toDateString();
    taskDateLabel.textContent = isTomorrow ? tr("tonightBinsLabel") : fmtLong(date);
    renderBadges(taskBadges, task.codes);

    // Whoever's turn it is for THIS task's own date — not "this calendar
    // week" (thisWeek), which is wrong the moment the task's date falls in
    // a different week bucket than today. That's exactly Sunday evening:
    // today is still in this week, but the task that just opened is for
    // Monday, next week's rotation.
    var dutyPerson = task.out_by || personForWeek(date).name;
    homeDutyAvatar.hidden = false;
    homeDutyAvatar.textContent = initials(dutyPerson);

    // With a local "who am I" set, the picker defaults to that person —
    // but stays visible and editable, since whoever's actually doing a
    // given step (especially "back", often a different housemate than
    // whoever took it out) is who the reward and achievements go to.
    var meOnRoster = ME && ROSTER.includes(ME);
    if (meOnRoster) {
      outNameSelect.value = ME;
      backNameSelect.value = ME;
      syncSelectTrigger(outNameSelect);
      syncSelectTrigger(backNameSelect);
    }

    resetSkipBtn();
    skipBtn.hidden = !!task.out_at;
    if (!task.out_at) {
      outRow.hidden = false;
      outPhoto.setHidden(false);
      outPhoto.forTask(task.date_key);
      backRow.hidden = true;
      backPhoto.setHidden(true);
      claimStatus.innerHTML = "";
      var parts = fmt("dutyTonight", { name: dutyPerson }).split(dutyPerson);
      claimStatus.appendChild(document.createTextNode(parts[0]));
      var strongName = document.createElement("strong");
      strongName.style.color = "var(--ink)";
      strongName.textContent = dutyPerson;
      claimStatus.appendChild(strongName);
      var tail = parts.slice(1).join(dutyPerson);
      var tonightWord = tr("relTonight").toLowerCase();
      var tIdx = tail.toLowerCase().lastIndexOf(tonightWord);
      if (tIdx !== -1) {
        claimStatus.appendChild(document.createTextNode(tail.slice(0, tIdx)));
        var strongTonight = document.createElement("strong");
        strongTonight.textContent = tail.slice(tIdx, tIdx + tonightWord.length);
        claimStatus.appendChild(strongTonight);
        claimStatus.appendChild(document.createTextNode(tail.slice(tIdx + tonightWord.length)));
      } else {
        claimStatus.appendChild(document.createTextNode(tail));
      }
    } else {
      outRow.hidden = true;
      outPhoto.setHidden(true);
      backRow.hidden = false;
      backPhoto.setHidden(false);
      backPhoto.forTask(task.date_key);
      if (!meOnRoster) fillNameSelect(backNameSelect);
      claimStatus.textContent = fmt("outConfirmedBy", { name: task.out_by });
    }
  }

  function loadTask() {
    if (!HOUSE_SLUG) return Promise.resolve();
    return apiFetch(api("/api/tasks/current"))
      .then(function (r) { if (!r.ok) throw new Error("bad status"); return r.json(); })
      .then(renderTask)
      .catch(function () { claimStatus.textContent = tr("taskFailed"); });
  }

  function loadLeaderboard() {
    return apiFetch(api("/api/tasks/leaderboard"))
      .then(function (r) { if (!r.ok) throw new Error("bad status"); return r.json(); })
      .then(function (rows) {
        var tally = {};
        ROSTER.forEach(function (n) { tally[n] = 0; });
        rows.forEach(function (row) { if (tally[row.name] != null) tally[row.name] = Number(row.coins) || 0; });
        var ranked = ROSTER.slice().sort(function (a, b) { return tally[b] - tally[a]; });

        leaderboardEl.innerHTML = "";
        ranked.forEach(function (name, i) {
          var idx = ROSTER.indexOf(name);
          var row = document.createElement("div");
          row.className = "poster lb-row" + (i === 0 ? " top" : "") + (name === ME ? " mine" : "");
          var av = document.createElement("span");
          av.className = "avatar lb-avatar";
          av.textContent = initials(name);
          row.innerHTML = '<span class="lb-rank">' + (i + 1) + '</span>';
          row.appendChild(av);
          var nameSpan = document.createElement("span");
          nameSpan.className = "lb-name";
          nameSpan.appendChild(document.createTextNode(name));
          if (name === ME) {
            var youTag = document.createElement("span");
            youTag.className = "you-tag";
            youTag.textContent = " " + tr("youTag");
            nameSpan.appendChild(youTag);
          }
          row.appendChild(nameSpan);
          var coinSpan = document.createElement("span");
          coinSpan.className = "lb-coins";
          coinSpan.textContent = tally[name];
          row.appendChild(coinSpan);
          leaderboardEl.appendChild(row);
        });
      })
      .catch(function () {});
  }

  function celebrate(name, coins) {
    var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    var toast = document.createElement("div");
    toast.textContent = "+" + coins + " SCRAP — " + name;
    toast.style.cssText =
      "position:fixed; left:50%; top:16px; transform:translateX(-50%); z-index:1000;" +
      "background:var(--accent); color:var(--accent-ink); font-family:'Oswald',sans-serif;" +
      "font-weight:700; letter-spacing:.03em; text-transform:uppercase; font-size:13px;" +
      "padding:10px 18px; border-radius:6px; box-shadow:var(--shadow);";
    document.body.appendChild(toast);
    setTimeout(function () { toast.remove(); }, 2600);

    if (reduce) return;
    var colors = ["var(--bin-m)", "var(--bin-e)", "var(--bin-p)", "var(--bin-v)", "var(--bin-b)", "var(--bin-r)", "var(--accent)"];
    for (var i = 0; i < 18; i++) {
      var bit = document.createElement("div");
      var x = 40 + Math.random() * 20;
      var dx = (Math.random() - 0.5) * 220;
      var dy = 160 + Math.random() * 140;
      var rot = (Math.random() - 0.5) * 540;
      var size = 6 + Math.random() * 7;
      bit.style.cssText =
        "position:fixed; left:" + x + "%; top:70px; width:" + size + "px; height:" + size + "px;" +
        "background:" + colors[i % colors.length] + "; z-index:999; pointer-events:none;" +
        "border-radius:" + (Math.random() > 0.5 ? "2px" : "50%") + ";" +
        "transition: transform 900ms cubic-bezier(.2,.7,.3,1), opacity 900ms ease;" +
        "opacity:1; transform: translate(0,0) rotate(0deg);";
      document.body.appendChild(bit);
      (function (el, dx2, dy2, rot2) {
        requestAnimationFrame(function () {
          el.style.transform = "translate(" + dx2 + "px," + dy2 + "px) rotate(" + rot2 + "deg)";
          el.style.opacity = "0";
        });
        setTimeout(function () { el.remove(); }, 950);
      })(bit, dx, dy, rot);
    }
  }

  // "Bins are empty": two taps, since it closes the collection for everyone.
  var skipArmTimer = null;
  function resetSkipBtn() {
    clearTimeout(skipArmTimer);
    skipBtn.classList.remove("confirming");
    skipBtn.textContent = tr("skipBtn");
    skipBtn.disabled = false;
  }
  skipBtn.addEventListener("click", function () {
    if (!currentTask || currentTask.out_at) return;
    if (!outNameSelect.value && !ME) { claimStatus.textContent = tr("mePickPrompt"); return; }
    if (!skipBtn.classList.contains("confirming")) {
      skipBtn.classList.add("confirming");
      skipBtn.textContent = tr("skipConfirm");
      skipArmTimer = setTimeout(resetSkipBtn, 5000);
      return;
    }
    clearTimeout(skipArmTimer);
    skipBtn.disabled = true;
    skipBtn.textContent = tr("skipSending");
    apiFetch(api("/api/tasks/" + currentTask.date_key + "/skip"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: outNameSelect.value || ME || "" })
    })
      .then(function (r) {
        if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || "failed"); });
        return r.json();
      })
      .then(function () {
        return loadTaskHistory().then(loadTask);
      })
      .catch(function (e) { resetSkipBtn(); claimStatus.textContent = e.message || tr("skipFailed"); });
  });

  outBtn.addEventListener("click", function () {
    if (!currentTask) return;
    if (!outNameSelect.value) { claimStatus.textContent = tr("mePickPrompt"); return; }
    outBtn.disabled = true;
    claimStatus.textContent = tr("outLogging");
    var form = new FormData();
    form.append("name", outNameSelect.value);
    var outFile = outPhoto.getFile();
    if (outFile) {
      form.append("photo", outFile);
      var outTaken = outPhoto.getTakenAt();
      if (outTaken) form.append("photoTakenAt", outTaken.toISOString());
    }
    // No content-type header — fetch sets the multipart boundary itself
    // from the FormData body; setting it manually breaks the upload.
    apiFetch(api("/api/tasks/" + currentTask.date_key + "/out"), { method: "POST", body: form })
      .then(function (r) {
        if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || "failed"); });
        return r.json();
      })
      .then(function (task) {
        // Consumed — the date_key doesn't change here (still the same
        // task, now marked out), so renderTask's own key-change reset
        // wouldn't catch this; clear it explicitly.
        outPhoto.reset();
        renderTask(task);
        if (task.photoBonus) celebrate(task.out_by, task.photoBonus);
        celebrateAchievements(task.unlocked);
        if (task.photoBonus) loadLeaderboard();
        loadTaskHistory();
      })
      .catch(function () { claimStatus.textContent = tr("taskFailed"); })
      .finally(function () { outBtn.disabled = false; });
  });

  backBtn.addEventListener("click", function () {
    if (!currentTask) return;
    if (!backNameSelect.value) { claimStatus.textContent = tr("mePickPrompt"); return; }
    backBtn.disabled = true;
    claimStatus.textContent = tr("backLogging");
    var form = new FormData();
    form.append("name", backNameSelect.value);
    var backFile = backPhoto.getFile();
    if (backFile) {
      form.append("photo", backFile);
      var backTaken = backPhoto.getTakenAt();
      if (backTaken) form.append("photoTakenAt", backTaken.toISOString());
    }
    apiFetch(api("/api/tasks/" + currentTask.date_key + "/back"), { method: "POST", body: form })
      .then(function (r) {
        if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || "failed"); });
        return r.json();
      })
      .then(function (task) {
        backPhoto.reset();
        celebrate(task.back_by, task.coins + (task.photoBonus || 0));
        celebrateAchievements(task.unlocked);
        loadLeaderboard();
        // History has to be fresh before loadTask re-renders — the "no
        // task open, show next" fallback reads TASK_HISTORY to skip a day
        // that's already done (most often tonight's own task, just
        // finished), so it can't run against a stale/empty history.
        return loadTaskHistory().then(loadTask);
      })
      .catch(function () { claimStatus.textContent = tr("taskFailed"); })
      .finally(function () { backBtn.disabled = false; });
  });

  claimStatus.textContent = tr("taskLoading");
  if (HOUSE_SLUG) {
    loadTaskHistory().then(loadTask); // history first — see the note in backBtn's handler
    loadLeaderboard();
  }

  // ---- email notification subscriptions ----
  var subscribePickNote = document.getElementById("subscribePickNote");
  var subscribeFields = document.getElementById("subscribeFields");
  var notifyEmailInput = document.getElementById("notifyEmailInput");
  var notifyLangSelect = document.getElementById("notifyLangSelect");
  var notifySubscribeBtn = document.getElementById("notifySubscribeBtn");
  var notifyStatus = document.getElementById("notifyStatus");
  var notifyList = document.getElementById("notifyList");
  var unsubEmailInput = document.getElementById("unsubEmailInput");
  var unsubBtn = document.getElementById("unsubBtn");

  function renderNotifyForm() {
    // The subscription is for whoever was picked under "Who are you?" —
    // no second name picker. Until a name is picked, the form just points
    // up to that field.
    var meOnRoster = !!(ME && ROSTER.includes(ME));
    subscribePickNote.hidden = meOnRoster;
    subscribeFields.hidden = !meOnRoster;

    var currentSubLang = notifyLangSelect.value;
    notifyLangSelect.innerHTML = "";
    window.LANGS.forEach(function (l) {
      var opt = document.createElement("option");
      opt.value = l.code;
      opt.textContent = l.name;
      notifyLangSelect.appendChild(opt);
    });
    notifyLangSelect.value = currentSubLang || currentLang;
    syncSelectTrigger(notifyLangSelect);
  }

  // Who's subscribed (names only) — drives the dot on roster avatars.
  function loadSubscribers() {
    apiFetch(api("/api/subscribe"))
      .then(function (r) { if (!r.ok) throw new Error("bad status"); return r.json(); })
      .then(function (rows) {
        subscribedNames = {};
        rows.forEach(function (row) { subscribedNames[row.name] = true; });
        renderDuty(); // re-draw the roster with the subscribed badge
      })
      .catch(function () {});
  }

  // The "You" tab's own card: subscribed state (masked address, bonus chip,
  // unsubscribe) vs. the subscribe form.
  var subscribedState = document.getElementById("subscribedState");
  var subscribeForm = document.getElementById("subscribeForm");
  var subEmail = document.getElementById("subEmail");
  var subBonus = document.getElementById("subBonus");

  function loadMySubscription() {
    if (!ME) {
      subscribedState.hidden = true;
      subscribeForm.hidden = false;
      return;
    }
    apiFetch(api("/api/subscribe/status/" + encodeURIComponent(ME)))
      .then(function (r) { if (!r.ok) throw new Error("bad status"); return r.json(); })
      .then(function (s) {
        subscribedState.hidden = !s.subscribed;
        subscribeForm.hidden = !!s.subscribed;
        subEmail.textContent = s.email || "";
        subBonus.hidden = !s.bonusAwarded;
      })
      .catch(function () {
        subscribedState.hidden = true;
        subscribeForm.hidden = false;
      });
  }

  notifySubscribeBtn.addEventListener("click", function () {
    if (!ME) { renderNotifyForm(); return; }
    notifySubscribeBtn.disabled = true;
    notifyStatus.textContent = tr("notifySubscribing");
    apiFetch(api("/api/subscribe"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: ME,
        email: notifyEmailInput.value.trim(),
        language: notifyLangSelect.value
      })
    })
      .then(function (r) {
        if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || "failed"); });
        return r.json();
      })
      .then(function (data) {
        // First email on an open name: this device is the one setting it up, so it stays signed in.
        if (data && data.session) { setAuthToken(data.session); AUTH.session = ME; }
        notifyEmailInput.value = "";
        if (data && data.subscribed) { notifyStatus.textContent = ""; loadMySubscription(); return; }
        notifyStatus.textContent = tr("notifyPending");
      })
      .catch(function (e) { notifyStatus.textContent = e.message || tr("notifyFailed"); })
      .finally(function () { notifySubscribeBtn.disabled = false; });
  });

  unsubBtn.addEventListener("click", function () {
    if (!ME) return;
    unsubBtn.disabled = true;
    apiFetch(api("/api/subscribe/by-name/" + encodeURIComponent(ME)), { method: "DELETE" })
      .then(function (r) { if (!r.ok) throw new Error("failed"); return r.json(); })
      .then(function () {
        notifyStatus.textContent = tr("unsubDone");
        loadSubscribers();
        loadMySubscription();
      })
      .catch(function () { notifyStatus.textContent = tr("unsubFailed"); })
      .finally(function () { unsubBtn.disabled = false; });
  });

  // ---- anonymous house chat. One thread per house; everyone posts under a
  // codename the server derives per device per week. This device's only
  // identity is a random token it makes up for itself (kept per house), so
  // there's no name, login or roster entry anywhere in the chat. ----
  var chatThread = document.getElementById("chatThread");
  var chatInput = document.getElementById("chatInput");
  var chatSendBtn = document.getElementById("chatSendBtn");
  var chatPhotoInput = document.getElementById("chatPhotoInput");
  var chatStatus = document.getElementById("chatStatus");
  var chatReplyBar = document.getElementById("chatReplyBar");
  var chatReplyText = document.getElementById("chatReplyText");
  var chatAttachBar = document.getElementById("chatAttachBar");
  var chatAttachThumb = document.getElementById("chatAttachThumb");
  var chatAttachText = document.getElementById("chatAttachText");
  var chatLightbox = document.getElementById("chatLightbox");
  var chatLightboxImg = document.getElementById("chatLightboxImg");
  var chatMeName = document.getElementById("chatMeName");
  var chatUnreadEl = document.getElementById("chatUnread");
  var chatMessages = [];
  var chatMe = null;
  var chatSignature = null; // null = nothing drawn yet, so an empty chat still gets its placeholder
  var chatReplyTo = null;     // {id, codename}
  var chatPhotoBlob = null;   // already resized, ready to send
  var chatSending = false;
  var chatTimer = null;
  // True while the reader is at (or has been taken to) the bottom of the
  // thread. New messages and late-loading pictures only pull the page down
  // while this holds, so scrolling up to read history is never yanked away.
  var chatStick = true;
  // On a phone the chat is the whole screen, so "the newest message" is the
  // bottom of the page. On a wide screen it sits inline among the other
  // sections, so scroll to the newest message itself, not the page's bottom.
  function chatWide() { return window.matchMedia("(min-width: 900px)").matches; }
  function chatToBottom() {
    var last = chatThread.lastElementChild;
    if (chatWide() && last && !last.classList.contains("chat-empty")) {
      var composerH = document.getElementById("chatComposer").offsetHeight;
      var edge = pageScroller.getBoundingClientRect().bottom - composerH - 12;
      pageScroller.scrollTop += last.getBoundingClientRect().bottom - edge;
      return;
    }
    pageScroller.scrollTop = pageScroller.scrollHeight;
  }
  // Is the newest message (about) in view — i.e. should new ones keep it pinned?
  function chatAtBottom() {
    var last = chatThread.lastElementChild;
    if (chatWide() && last) return last.getBoundingClientRect().bottom <= pageScroller.getBoundingClientRect().bottom + 140;
    return pageScroller.clientHeight + pageScroller.scrollTop >= pageScroller.scrollHeight - 140;
  }
  // Layout keeps moving for a moment after a send (the textarea shrinks, a
  // keyboard animates, a picture decodes), so pin once now and again as it settles.
  function chatPinSoon() {
    chatAnchor = null;
    chatStick = true;
    chatToBottom();
    requestAnimationFrame(chatToBottom);
    [150, 400].forEach(function (ms) { setTimeout(function () { if (chatStick) chatToBottom(); }, ms); });
  }
  pageScroller.addEventListener("scroll", function () {
    if (chatSubview.offsetParent === null) return;
    chatStick = chatAtBottom();
  }, { passive: true });

  // On iPhones the on-screen keyboard doesn't shrink the page — iOS just pans it
  // up, which hides the conversation while you type. Follow the visible area
  // instead: while the keyboard is up, the app is exactly the space above it.
  if (window.visualViewport) {
    var vv = window.visualViewport;
    var syncViewport = function () {
      var open = vv.height < window.innerHeight - 100;
      var root = document.documentElement;
      if (open) {
        root.style.setProperty("--app-h", vv.height + "px");
        root.style.setProperty("--app-top", vv.offsetTop + "px");
      }
      var changed = document.body.classList.contains("kbd") !== open;
      document.body.classList.toggle("kbd", open);
      if ((changed || open) && chatStick && chatSubview.offsetParent !== null) chatToBottom();
    };
    vv.addEventListener("resize", syncViewport);
    vv.addEventListener("scroll", syncViewport);
  }

  function chatToken() {
    var key = houseKey("binDutyChatToken");
    var t = "";
    try { t = localStorage.getItem(key) || ""; } catch (e) {}
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(t)) {
      var bytes = new Uint8Array(18);
      (window.crypto || window.msCrypto).getRandomValues(bytes);
      t = btoa(String.fromCharCode.apply(null, bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      try { localStorage.setItem(key, t); } catch (e) {}
    }
    return t;
  }
  function chatFetch(path, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ "x-chat-token": chatToken() }, opts.headers || {});
    return apiFetch(api(path), opts).then(function (r) {
      if (!r.ok) return r.json().catch(function () { return {}; }).then(function (e) { throw new Error(e.error || "failed"); });
      return r.json();
    });
  }
  function chatColor(hue) { return "hsl(" + hue + " 62% 72%)"; }
  function chatClock(iso) {
    var d = new Date(iso);
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }
  function chatSnippet(q) { return q.snippet || (q.hasPhoto ? "\u{1F4F7} " + tr("chatPhoto") : ""); }

  // Each message's DOM is built once and kept (chatEls). A redraw only
  // re-attaches the existing elements, adds the new ones and patches changed
  // reactions — so pictures already on screen are never rebuilt, which is what
  // used to shift the page under you every time anything changed.
  var chatEls = {};

  function chatBuildReacts(m) {
    var reacts = document.createElement("div");
    reacts.className = "chat-reacts";
    m.reactions.forEach(function (r) {
      if (!r.count) return; // unused reactions stay out of sight — press and hold to add one
      var b = document.createElement("button");
      b.type = "button";
      b.className = "chat-react" + (r.count ? " has" : "") + (r.mine ? " on" : "");
      b.setAttribute("aria-pressed", r.mine ? "true" : "false");
      b.textContent = r.emoji + (r.count ? " " + r.count : "");
      b.addEventListener("click", function () { chatReact(m.id, r.emoji); });
      reacts.appendChild(b);
    });
    return reacts;
  }
  function chatReactSig(m) { return m.reactions.map(function (r) { return r.count + (r.mine ? "m" : ""); }).join(""); }
  function chatMsgSig(m) { return m.id + ":" + (m.mine ? 1 : 0) + ":" + (m.replyTo ? (m.replyTo.deleted ? "d" : m.replyTo.id) : "") + ":" + (m.hasPhoto ? "p" : m.photoExpired ? "x" : ""); }

  function chatBuildMsg(m) {
    var el = document.createElement("div");
    el.className = "chat-msg" + (m.mine ? " mine" : "");
    el.dataset.id = m.id;

    var meta = document.createElement("div");
    meta.className = "chat-meta";
    var name = document.createElement("span");
    name.className = "chat-name";
    name.style.color = chatColor(m.hue);
    name.textContent = m.codename + (m.mine ? " (" + tr("chatYou") + ")" : "");
    var time = document.createElement("time");
    time.className = "chat-time";
    time.textContent = chatClock(m.createdAt);
    meta.appendChild(name);
    meta.appendChild(time);
    el.appendChild(meta);

    if (m.replyTo) {
      var q = document.createElement("button");
      q.type = "button";
      q.className = "chat-quote" + (m.replyTo.deleted ? " gone" : "");
      if (m.replyTo.deleted) {
        q.textContent = tr("chatOriginalGone");
        q.disabled = true;
      } else {
        var qn = document.createElement("b");
        qn.style.color = chatColor(m.replyTo.hue);
        qn.textContent = m.replyTo.codename;
        q.appendChild(qn);
        q.appendChild(document.createTextNode(chatSnippet(m.replyTo)));
        q.addEventListener("click", function () { chatJumpTo(m.replyTo.id); });
      }
      el.appendChild(q);
    }
    if (m.body) {
      var body = document.createElement("div");
      body.className = "chat-body";
      body.textContent = m.body;
      el.appendChild(body);
    }
    if (m.hasPhoto) {
      var img = document.createElement("img");
      img.className = "chat-pic";
      img.alt = tr("chatPhoto");
      img.addEventListener("load", function () { if (chatAnchor && chatHoldNow) chatHoldNow(); else if (chatStick) chatToBottom(); });
      img.src = api("/api/chat/photo/" + m.id);
      img.addEventListener("click", function () { chatLightboxImg.src = img.src; chatLightbox.hidden = false; });
      el.appendChild(img);
    }
    if (m.photoExpired) {
      var gone = document.createElement("div");
      gone.className = "chat-pic-gone";
      gone.textContent = "\u{1F5BC} " + tr("chatPhotoExpired");
      el.appendChild(gone);
    }
    var actions = document.createElement("div");
    actions.className = "chat-actions";
    var reply = document.createElement("button");
    reply.type = "button"; reply.className = "chat-act";
    reply.textContent = tr("chatReply");
    reply.addEventListener("click", function () { chatSetReply(m); });
    actions.appendChild(reply);
    if (m.mine) {
      var del = document.createElement("button");
      del.type = "button"; del.className = "chat-act danger";
      del.textContent = tr("chatDelete");
      del.addEventListener("click", function () {
        chatFetch("/api/chat/messages/" + m.id, { method: "DELETE" }).then(chatRefresh).catch(function () {});
      });
      actions.appendChild(del);
    }
    actions.appendChild(chatBuildReacts(m));
    el.appendChild(actions);
    chatHoldToReact(el, m.id);
    if (chatObserver) chatObserver.observe(el);
    return el;
  }

  // ---- press and hold a message: reactions + actions over a dimmed screen ----
  var chatReactLayer = document.getElementById("chatReactLayer");
  var chatReactBar = document.getElementById("chatReactBar");
  var chatReactMenu = document.getElementById("chatReactMenu");
  var chatReactClone = null;
  var CHAT_EMOJI = ["\u{1F44D}", "\u2764\uFE0F", "\u{1F602}"];

  function chatHoldToReact(el, id) {
    var timer = null, sx = 0, sy = 0, opened = false;
    function cancel() { clearTimeout(timer); timer = null; }
    el.addEventListener("touchstart", function (e) {
      opened = false;
      if (e.touches.length !== 1 || e.target.closest("button")) return;
      sx = e.touches[0].clientX; sy = e.touches[0].clientY;
      timer = setTimeout(function () {
        timer = null; opened = true;
        if (navigator.vibrate) navigator.vibrate(12);
        chatOpenReactMenu(id, el);
      }, 420);
    }, { passive: true });
    el.addEventListener("touchmove", function (e) {
      if (timer && Math.hypot(e.touches[0].clientX - sx, e.touches[0].clientY - sy) > 10) cancel();
    }, { passive: true });
    el.addEventListener("touchend", function (e) { cancel(); if (opened) e.preventDefault(); });
    el.addEventListener("touchcancel", cancel);
    // A computer: right-click (or the menu key). Android also sends this on a long press.
    el.addEventListener("contextmenu", function (e) {
      e.preventDefault();
      if (chatReactLayer.hidden) chatOpenReactMenu(id, el);
    });
  }

  function chatCloseReactMenu() {
    chatReactLayer.hidden = true;
    if (chatReactClone) { chatReactClone.remove(); chatReactClone = null; }
  }

  function chatOpenReactMenu(id, el) {
    var m = chatMessages.filter(function (x) { return x.id === id; })[0];
    if (!m) return;
    chatCloseReactMenu();
    chatReactBar.textContent = "";
    chatReactMenu.textContent = "";

    var mineEmoji = null;
    m.reactions.forEach(function (r) { if (r.mine) mineEmoji = r.emoji; });
    CHAT_EMOJI.forEach(function (emoji) {
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = emoji;
      b.setAttribute("aria-label", tr("chatReactLabel") + " " + emoji);
      b.setAttribute("aria-pressed", emoji === mineEmoji ? "true" : "false");
      if (emoji === mineEmoji) b.className = "on";
      b.addEventListener("click", function () { chatCloseReactMenu(); chatReact(id, emoji); });
      chatReactBar.appendChild(b);
    });

    function item(label, fn, danger) {
      var b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "menuitem");
      b.textContent = label;
      if (danger) b.className = "danger";
      b.addEventListener("click", function () { chatCloseReactMenu(); fn(); });
      chatReactMenu.appendChild(b);
    }
    item(tr("chatReply"), function () { chatSetReply(m); });
    if (m.body) item(tr("chatCopy"), function () {
      var done = function () { chatStatus.textContent = tr("chatCopied"); setTimeout(function () { if (chatStatus.textContent === tr("chatCopied")) chatStatus.textContent = ""; }, 1600); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(m.body).then(done).catch(function () {});
    });
    if (m.mine) item(tr("chatDelete"), function () {
      chatFetch("/api/chat/messages/" + m.id, { method: "DELETE" }).then(chatRefresh).catch(function () {});
    }, true);

    // The message itself, lifted above the dimmed screen where it was.
    var r = el.getBoundingClientRect();
    chatReactClone = el.cloneNode(true);
    chatReactClone.classList.remove("flash");
    chatReactClone.classList.add("chat-react-clone");
    chatReactClone.removeAttribute("data-id");
    chatReactClone.style.width = r.width + "px";
    chatReactClone.style.left = r.left + "px";
    chatReactLayer.appendChild(chatReactClone);
    chatReactLayer.hidden = false;

    // Reactions above, actions below, everything kept on screen.
    var vw = window.innerWidth, vh = window.innerHeight, gap = 8, edge = 12, topEdge = 52;
    var barH = chatReactBar.offsetHeight, barW = chatReactBar.offsetWidth;
    var menuH = chatReactMenu.offsetHeight, menuW = chatReactMenu.offsetWidth;
    var h = Math.max(48, Math.min(r.height, vh - topEdge - edge - barH - menuH - gap * 2));
    chatReactClone.style.maxHeight = h + "px";
    var top = Math.min(Math.max(r.top, topEdge + barH + gap), vh - edge - menuH - gap - h);
    chatReactClone.style.top = top + "px";
    function across(w) {
      var x = m.mine ? r.right - w : r.left; // line up with the message's own side
      return Math.max(edge, Math.min(x, vw - edge - w)) + "px";
    }
    chatReactBar.style.top = (top - gap - barH) + "px";
    chatReactBar.style.left = across(barW);
    chatReactMenu.style.top = (top + h + gap) + "px";
    chatReactMenu.style.left = across(menuW);
    var first = chatReactBar.querySelector("button");
    if (first) first.focus({ preventScroll: true });
  }

  document.getElementById("chatReactBackdrop").addEventListener("click", chatCloseReactMenu);
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !chatReactLayer.hidden) chatCloseReactMenu(); });
  // Turning the phone moves everything; the keyboard closing (height only) doesn't.
  var chatReactWidth = window.innerWidth;
  window.addEventListener("resize", function () {
    if (window.innerWidth !== chatReactWidth && !chatReactLayer.hidden) chatCloseReactMenu();
    chatReactWidth = window.innerWidth;
  });

  function chatRender() {
    var stick = chatStick;
    chatThread.textContent = "";
    if (!chatMessages.length) {
      chatForgetAll();
      var empty = document.createElement("div");
      empty.className = "chat-empty";
      empty.textContent = tr("chatEmpty");
      chatThread.appendChild(empty);
      return;
    }
    var live = {};
    var lastDay = "";
    var dividerPlaced = false;
    chatMessages.forEach(function (m) {
      var day = dateKeyOf(new Date(m.createdAt));
      if (day !== lastDay) {
        lastDay = day;
        var sep = document.createElement("div");
        sep.className = "chat-day";
        sep.textContent = day === dateKeyOf(new Date()) ? tr("todayLabel") : fmtLong(new Date(m.createdAt));
        chatThread.appendChild(sep);
      }
      if (!dividerPlaced && chatDividerAfter !== null && !m.mine && m.id > chatDividerAfter) {
        dividerPlaced = true;
        var mark = document.createElement("div");
        mark.className = "chat-new";
        mark.textContent = tr("chatNewMessages");
        chatThread.appendChild(mark);
      }
      var sig = chatMsgSig(m), rsig = chatReactSig(m), entry = chatEls[m.id];
      if (!entry || entry.sig !== sig) {
        if (entry && chatObserver) chatObserver.unobserve(entry.el); // the old copy is about to be replaced
        entry = chatEls[m.id] = { el: chatBuildMsg(m), sig: sig, rsig: rsig };
      } else if (entry.rsig !== rsig) {
        var old = entry.el.querySelector(".chat-reacts");
        old.parentNode.replaceChild(chatBuildReacts(m), old);
        entry.rsig = rsig;
      }
      live[m.id] = true;
      chatThread.appendChild(entry.el);
    });
    Object.keys(chatEls).forEach(function (id) {
      if (live[id]) return;
      if (chatObserver) chatObserver.unobserve(chatEls[id].el); // deleted or expired: stop watching it
      delete chatEls[id];
    });
    if (stick) chatToBottom();
  }
  // Drop every cached message (and stop watching them) — a full redraw.
  function chatForgetAll() {
    if (chatObserver) chatObserver.disconnect();
    chatEls = {};
  }
  function chatRerender() { chatSignature = null; chatForgetAll(); if (chatMe) chatRender(); }

  function chatReact(id, emoji) {
    chatFetch("/api/chat/messages/" + id + "/reaction", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ emoji: emoji })
    }).then(function (d) {
      // Look the message up now — the 5s refresh swaps in fresh objects without
      // redrawing, so anything captured when the button was drawn can be stale.
      var current = chatMessages.filter(function (x) { return x.id === id; })[0];
      if (current) { current.reactions = d.reactions; chatSignature = null; chatRender(); }
    }).catch(function () { chatRefresh(); });
  }

  function chatJumpTo(id) {
    var el = chatThread.querySelector('.chat-msg[data-id="' + id + '"]');
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.remove("flash");
    void el.offsetWidth;
    el.classList.add("flash");
  }
  function chatSetReply(m) {
    chatReplyTo = { id: m.id, codename: m.codename };
    chatReplyText.textContent = fmt("chatReplyingTo", { name: m.codename }) + " — " + (m.body ? chatSnippet({ snippet: m.body.slice(0, 60) }) : "\u{1F4F7} " + tr("chatPhoto"));
    chatReplyBar.hidden = false;
    chatInput.focus();
  }
  function chatClearReply() { chatReplyTo = null; chatReplyBar.hidden = true; }
  document.getElementById("chatReplyCancel").addEventListener("click", chatClearReply);

  function chatRefresh() {
    return chatFetch("/api/chat/messages").then(function (data) {
      chatMe = data.me;
      chatMeName.textContent = data.me.codename;
      chatMeName.style.color = chatColor(data.me.hue);
      var sig = data.messages.map(function (m) {
        return m.id + ":" + (m.replyTo && m.replyTo.deleted ? "d" : "") + (m.photoExpired ? "x" : "") + ":" + m.reactions.map(function (r) { return r.count + (r.mine ? "m" : ""); }).join("");
      }).join(",");
      chatMessages = data.messages;
      if (sig !== chatSignature) { chatSignature = sig; chatRender(); }
      chatUnreadEl.hidden = true; // the chat is open; what has been SEEN is tracked as messages scroll into view
      if (chatStatus.textContent === tr("chatLoadFailed")) chatStatus.textContent = "";
    }).catch(function () { chatStatus.textContent = tr("chatLoadFailed"); });
  }

  // Unread badge on the Home button: messages from other devices since this
  // one last had the chat open.
  function chatSeenKey() { return houseKey("binDutyChatSeen"); }
  // The newest message this device has actually had on screen — not merely
  // downloaded. null = never opened the chat here (so it opens at the bottom).
  function chatReadSeen() {
    try {
      var v = localStorage.getItem(chatSeenKey());
      return v === null ? null : (parseInt(v, 10) || 0);
    } catch (e) { return null; }
  }
  var chatSeenId = chatReadSeen() || 0;
  function chatNoteSeen(id) {
    if (id <= chatSeenId) return;
    chatSeenId = id;
    try { localStorage.setItem(chatSeenKey(), String(id)); } catch (e) {}
  }
  // A message counts as seen once most of it is above the message box. Used
  // for the "where you left off" position and the unread badge.
  var chatObserver = ("IntersectionObserver" in window) ? new IntersectionObserver(function (entries) {
    if (document.hidden || chatSubview.offsetParent === null) return;
    entries.forEach(function (e) {
      if (!e.isIntersecting) return;
      var id = parseInt(e.target.dataset.id, 10);
      if (id) chatNoteSeen(id);
    });
  }, { root: pageScroller, threshold: 0.6, rootMargin: "0px 0px -90px 0px" }) : null;
  // Observers only report changes, so after the page was hidden or the chat
  // reopened, start watching again to catch what is already in view.
  function chatReobserve() {
    if (!chatObserver) return;
    chatObserver.disconnect();
    Object.keys(chatEls).forEach(function (id) { if (chatEls[id].el.isConnected) chatObserver.observe(chatEls[id].el); });
  }
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && chatSubview.offsetParent !== null) chatReobserve();
  });
  function chatRefreshUnread() {
    var seen = 0;
    try { seen = parseInt(localStorage.getItem(chatSeenKey()), 10) || 0; } catch (e) {}
    chatFetch("/api/chat/unread?after=" + seen).then(function (d) {
      chatUnreadEl.textContent = d.unread > 99 ? "99+" : String(d.unread);
      chatUnreadEl.hidden = !d.unread;
    }).catch(function () {});
  }

  // Opening the chat puts you where you left off: the first message you
  // haven't seen, under a "New messages" line — or the bottom if you're up to
  // date (or have never opened the chat on this device).
  var chatDividerAfter = null;   // id of the newest message already seen when the chat was opened
  var chatAnchor = null;         // the "New messages" line, while it is still being held in place
  ["touchstart", "wheel", "keydown", "mousedown"].forEach(function (t) {
    pageScroller.addEventListener(t, function () { chatAnchor = null; }, { passive: true });
  });
  function chatLand() {
    var marker = chatThread.querySelector(".chat-new");
    if (!marker) { chatStick = true; chatToBottom(); chatReobserve(); return; }
    chatStick = false;
    chatAnchor = marker;
    // Pictures above and below keep loading and shifting things; hold the line
    // in place for a moment, until the reader moves it themselves.
    var hold = function () {
      if (chatAnchor !== marker) return;
      pageScroller.scrollTop += marker.getBoundingClientRect().top - pageScroller.getBoundingClientRect().top - 56;
    };
    hold(); requestAnimationFrame(hold);
    [150, 450, 1000].forEach(function (ms) { setTimeout(hold, ms); });
    setTimeout(function () { if (chatAnchor === marker) chatAnchor = null; }, 1300);
    chatHoldNow = hold;
    chatReobserve();
  }
  var chatHoldNow = null;

  function chatOpened(quiet) {
    // quiet: wide screens show the chat inline with everything else, so it
    // loads in place without scrolling the page away from where you are.
    chatDividerAfter = quiet ? null : chatReadSeen();
    chatSignature = null; // redraw once so the line lands in the right place
    chatStick = !quiet;
    chatRefresh().then(function () { if (!quiet) chatLand(); else chatReobserve(); });
    if (!chatTimer) chatTimer = setInterval(function () {
      if (document.hidden || chatSubview.offsetParent === null) return;
      chatRefresh();
    }, 5000);
  }
  function chatClosed() {
    chatDividerAfter = null; chatAnchor = null;
    if (chatTimer) { clearInterval(chatTimer); chatTimer = null; }
    if (chatMe) chatRefreshUnread();
  }
  setInterval(function () {
    if (!document.hidden && !homeDashboard.hidden && homeDashboard.offsetParent !== null) chatRefreshUnread();
  }, 60000);

  // Pictures are shrunk and re-encoded in the browser before they leave the
  // device: it keeps uploads small, and drawing to a canvas drops every bit
  // of camera metadata (GPS position, device model), which matters in a chat
  // that promises anonymity.
  function chatShrink(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var max = 1280, scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
        var canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        var ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        canvas.toBlob(function (blob) { blob ? resolve(blob) : reject(new Error("encode")); }, "image/jpeg", 0.82);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("decode")); };
      img.src = url;
    });
  }
  function chatClearPhoto() {
    chatPhotoBlob = null;
    chatPhotoInput.value = "";
    if (chatAttachThumb.src) URL.revokeObjectURL(chatAttachThumb.src);
    chatAttachThumb.removeAttribute("src");
    chatAttachBar.hidden = true;
  }
  chatPhotoInput.addEventListener("change", function () {
    var f = chatPhotoInput.files && chatPhotoInput.files[0];
    if (!f) return;
    chatStatus.textContent = "";
    chatShrink(f).then(function (blob) {
      chatPhotoBlob = blob;
      if (chatAttachThumb.src) URL.revokeObjectURL(chatAttachThumb.src);
      chatAttachThumb.src = URL.createObjectURL(blob);
      chatAttachText.textContent = tr("chatPhoto") + " · " + Math.max(1, Math.round(blob.size / 1024)) + " KB";
      chatAttachBar.hidden = false;
      chatSyncSend();
    }).catch(function () { chatClearPhoto(); chatStatus.textContent = tr("chatBadPhoto"); });
  });
  document.getElementById("chatAttachClear").addEventListener("click", function () { chatClearPhoto(); chatSyncSend(); });

  function chatSyncSend() { chatSendBtn.disabled = chatSending || (!chatInput.value.trim() && !chatPhotoBlob); }
  function chatGrow() {
    chatInput.style.height = "auto";
    var border = chatInput.offsetHeight - chatInput.clientHeight; // scrollHeight leaves the border out
    chatInput.style.height = Math.min(chatInput.scrollHeight + border, 120) + "px";
  }
  chatInput.addEventListener("input", function () { chatGrow(); chatSyncSend(); });
  chatInput.addEventListener("keydown", function (ev) {
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); chatSend(); }
  });
  // Tapping a button normally steals focus from the textarea, which drops the
  // keyboard and makes the page resize and jump. Keeping focus where it is
  // also means you can keep typing straight after sending.
  chatSendBtn.addEventListener("mousedown", function (ev) { ev.preventDefault(); });
  chatSendBtn.addEventListener("click", chatSend);
  chatSyncSend();

  function chatSend() {
    var text = chatInput.value.trim();
    if (chatSending || (!text && !chatPhotoBlob)) return;
    chatSending = true;
    chatSyncSend();
    chatStatus.textContent = "";
    var form = new FormData();
    form.append("body", text);
    if (chatReplyTo) form.append("replyTo", String(chatReplyTo.id));
    if (chatPhotoBlob) form.append("photo", chatPhotoBlob, "photo.jpg");
    chatFetch("/api/chat/messages", { method: "POST", body: form })
      .then(function () {
        chatInput.value = "";
        chatGrow();
        chatClearReply();
        chatClearPhoto();
        return chatRefresh();
      })
      .then(function () { chatPinSoon(); })
      .catch(function (e) { chatStatus.textContent = e.message && e.message !== "failed" ? e.message : tr("chatFailed"); })
      .then(function () { chatSending = false; chatSyncSend(); });
  }

  chatLightbox.addEventListener("click", function () { chatLightbox.hidden = true; chatLightboxImg.removeAttribute("src"); });
  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape" && !chatLightbox.hidden) { chatLightbox.hidden = true; chatLightboxImg.removeAttribute("src"); }
  });
  if (HOUSE_SLUG) {
    if (window.matchMedia("(min-width: 900px)").matches) chatOpened(true);
    else chatRefreshUnread();
    // Tapping a chat notification lands here with ?chat=1 — open the chat,
    // then drop the flag so a reload doesn't keep reopening it.
    // The same, when the app was already open or launched at its start page:
    // pick up what the notification left behind.
    var chatOpenFromIntent = function () {
      readOpenIntent().then(function (d) {
        if (!d || intentHouse(d) !== HOUSE_SLUG) return;
        var u; try { u = new URL(d.url); } catch (e) { return; }
        clearOpenIntent();
        if (u.searchParams.get("chat") === "1") { showView("home"); showHomeSubview("chat"); }
      });
    };
    chatOpenFromIntent();
    document.addEventListener("visibilitychange", function () { if (!document.hidden) chatOpenFromIntent(); });
    // iOS doesn't always fire visibilitychange when an installed app is
    // brought back by a notification; these cover the other ways it wakes.
    window.addEventListener("focus", chatOpenFromIntent);
    window.addEventListener("pageshow", chatOpenFromIntent);
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", function (ev) {
        if (ev.data && ev.data.type === "open-intent") chatOpenFromIntent();
      });
    }
    // An update reloaded the page while the chat was open — put it back.
    try {
      if (sessionStorage.getItem("binDutyResumeChat") === "1") {
        sessionStorage.removeItem("binDutyResumeChat");
        showView("home");
        showHomeSubview("chat");
      }
    } catch (e) {}
    var wantChat = new URLSearchParams(location.search);
    if (wantChat.get("chat") === "1") {
      showView("home");
      showHomeSubview("chat");
      wantChat.delete("chat");
      var cleaned = location.pathname + (wantChat.toString() ? "?" + wantChat.toString() : "");
      try { history.replaceState(null, "", cleaned); } catch (e) {}
    }
  }

  // ---- push notifications — same reminders as email, delivered as a real
  // OS notification on this device instead. Opt-in is the browser's own
  // permission prompt; there's no server-side account to confirm, a
  // subscription is useless to anyone but the device that created it. ----
  var pushStatus = document.getElementById("pushStatus");
  var pushToggleBtn = document.getElementById("pushToggleBtn");
  var pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  // iOS Safari can't do push from an ordinary browser tab at all — only
  // from a page already added to the Home Screen (iOS 16.4+, "standalone"
  // display mode). Detect that case specifically so the hint is accurate
  // instead of just failing silently when the button's pressed.
  // iPadOS reports itself as a Mac; a touch-capable "Mac" is an iPad.
  var isIpad = /ipad/i.test(navigator.userAgent) || (/macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  var isIos = isIpad || /iphone|ipod/i.test(navigator.userAgent);
  var pushNote = document.getElementById("pushNote");
  var isStandalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  var iosNeedsHomeScreen = isIos && !isStandalone;

  function urlBase64ToUint8Array(base64) {
    var padding = "=".repeat((4 - (base64.length % 4)) % 4);
    var base64Safe = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
    var raw = atob(base64Safe);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  function swRegistration() {
    return pushSupported ? navigator.serviceWorker.register("/sw.js") : Promise.reject(new Error("unsupported"));
  }

  // The switch is always on screen. Where push can't work on this page it
  // stays off and disabled, with the status line saying why — hiding it
  // just left people looking for a control that wasn't there.
  var pushChatBtn = document.getElementById("pushChatToggleBtn");
  function setPushChat(on, usable) {
    pushChatBtn.setAttribute("aria-checked", on ? "true" : "false");
    pushChatBtn.setAttribute("aria-label", tr("pushChatLabel"));
    pushChatBtn.disabled = !usable;
  }
  // Chat notifications ride on this device's push subscription, so the
  // switch only works once push itself is on; otherwise it stays off and greyed.
  function loadPushChat(sub) {
    setPushChat(false, false);
    if (!sub) return;
    apiFetch(api("/api/push/chat?endpoint=" + encodeURIComponent(sub.endpoint)))
      .then(function (r) { return r.json(); })
      .then(function (d) { setPushChat(!!d.enabled, true); })
      .catch(function () { setPushChat(false, true); });
  }
  pushChatBtn.addEventListener("click", function () {
    var turningOn = pushChatBtn.getAttribute("aria-checked") !== "true";
    pushChatBtn.disabled = true;
    swRegistration().then(function (reg) { return reg.pushManager.getSubscription(); })
      .then(function (sub) {
        if (!sub) throw new Error("not subscribed");
        return chatFetch("/api/push/chat", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ endpoint: sub.endpoint, enabled: turningOn })
        });
      })
      .then(function (d) { setPushChat(!!d.enabled, true); })
      .catch(function () { renderPushUI(true); });
  });

  function renderPushUI(failed) {
    function setSwitch(on, usable, statusKey) {
      if (!usable || !on) setPushChat(false, false);
      pushToggleBtn.setAttribute("aria-checked", on ? "true" : "false");
      pushToggleBtn.setAttribute("aria-label", on ? tr("pushDisableBtn") : tr("pushEnableBtn"));
      pushToggleBtn.dataset.subscribed = on ? "1" : "";
      pushToggleBtn.disabled = !usable;
      pushStatus.textContent = tr(statusKey);
    }
    // The Home Screen note is only ever shown to iPhone/iPad users in a
    // Safari tab — nobody else needs it, and it sits under the switch as a
    // note rather than replacing the status line.
    pushNote.hidden = !iosNeedsHomeScreen;
    if (iosNeedsHomeScreen) {
      pushNote.textContent = fmt("pushIosHint", { device: isIpad ? "iPad" : "iPhone" });
      setSwitch(false, false, "pushDisabledStatus");
      return;
    }
    if (!pushSupported) { setSwitch(false, false, "pushUnsupportedStatus"); return; }
    if (Notification.permission === "denied") { setSwitch(false, false, "pushDeniedStatus"); return; }
    swRegistration().then(function (reg) {
      return reg.pushManager.getSubscription();
    }).then(function (sub) {
      setSwitch(!!sub, true, failed === true ? "pushErrorStatus" : sub ? "pushEnabledStatus" : "pushDisabledStatus");
      loadPushChat(sub);
    }).catch(function () {
      setSwitch(false, true, "pushErrorStatus"); // left enabled so a tap can retry
    });
  }

  function pushUnsubscribe() {
    return swRegistration().then(function (reg) { return reg.pushManager.getSubscription(); })
      .then(function (sub) {
        if (!sub) return;
        var endpoint = sub.endpoint;
        return sub.unsubscribe().then(function () {
          return apiFetch(api("/api/push/unsubscribe"), {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ endpoint: endpoint })
          });
        });
      });
  }

  function pushSubscribe() {
    return Notification.requestPermission().then(function (perm) {
      if (perm !== "granted") return;
      return apiFetch(api("/api/push/vapid-public-key"))
        .then(function (r) { if (!r.ok) throw new Error("no key"); return r.json(); })
        .then(function (data) { return swRegistration().then(function (reg) {
          return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(data.key) });
        }); })
        .then(function (sub) {
          return apiFetch(api("/api/push/subscribe"), {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ subscription: sub.toJSON() })
          });
        })
        .then(function (r) { if (!r.ok) throw new Error("not saved"); });
    });
  }

  pushToggleBtn.addEventListener("click", function () {
    pushToggleBtn.disabled = true;
    var failed = false;
    (pushToggleBtn.dataset.subscribed ? pushUnsubscribe() : pushSubscribe())
      .catch(function () { failed = true; })
      .then(function () { renderPushUI(failed); });
  });

  if (pushSupported) swRegistration().catch(function () {});

  // ---- picking up new versions. An installed app can sit in the background for
  // days and is never reloaded, so without this it keeps running whatever
  // version it last opened as. Every time it's brought to the front it asks
  // the server for the current version (and for a newer service worker); if
  // either changed, the page reloads — but only when it goes to the
  // background, never while it's being looked at, and never over something in
  // progress (a half-written chat message, an attached picture, an open scan
  // or quiz). An open chat is reopened after. ----
  var updateReady = false;
  var loadedVersion = null;
  // Is something half-done on screen that a restart would throw away? Text
  // typed in ANY visible field (a name, an email, a code, an amount, a
  // message), an attached photo, or an open scan / quiz. (A focused but empty
  // field has nothing to lose — and on iPhones the chat box stays focused.)
  var typedText = function () {
    var fields = document.querySelectorAll('input:not([type=hidden]):not([type=file]):not([type=checkbox]):not([type=radio]):not([type=button]), textarea');
    for (var i = 0; i < fields.length; i++) {
      if (fields[i].offsetParent !== null && String(fields[i].value || "").trim()) return true;
    }
    return false;
  };
  var workInProgress = function () {
    return !!(typedText() || chatPhotoBlob || outPhoto.getFile() || backPhoto.getFile() ||
      !scanSubview.hidden || !sortItSubview.hidden);
  };
  // Every self-started reload (an update, a new day, a pull-to-refresh) goes
  // through here. If the chat is open — or a tapped notification has just asked
  // for it and the page hasn't acted on that yet — the reloaded page is told to
  // reopen it. Without this, waking up on a new day for a notification tap
  // could reload before the tap's "open the chat" note was used, and land on Home.
  var reloadApp = function () {
    var go = function () {
      try { if (!chatSubview.hidden) sessionStorage.setItem("binDutyResumeChat", "1"); } catch (e) {}
      location.reload();
    };
    readOpenIntent().then(function (d) {
      var wantsChat = false;
      try { wantsChat = !!(d && intentHouse(d) === HOUSE_SLUG && new URL(d.url).searchParams.get("chat") === "1"); } catch (e) {}
      if (wantsChat) { try { sessionStorage.setItem("binDutyResumeChat", "1"); } catch (e) {} }
      go();
    }, go);
  };
  var reloadIfReady = function () {
    if (!updateReady || workInProgress()) return;
    reloadApp();
  };
  var fetchVersion = function () {
    return fetch("/version", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { return (d && d.version) || null; })
      .catch(function () { return null; });
  };
  fetchVersion().then(function (v) { loadedVersion = v; });
  if (pushSupported) {
    var hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener("controllerchange", function () {
      if (!hadController) { hadController = true; return; } // first-ever install, nothing to replace
      updateReady = true;
      if (document.hidden) reloadIfReady();
    });
  }
  // A new day. Today's date, "tonight", whose week it is and the open task
  // were all worked out when the app started, and an installed app can stay
  // open in the background for days — so when the date has moved on, start
  // fresh (on coming back to the screen, or within a minute if it's open at
  // midnight), never in the middle of a message, photo or scan.
  var loadedDay = dateKeyOf(new Date());
  var reloadForNewDay = function () {
    if (dateKeyOf(new Date()) === loadedDay || workInProgress()) return false;
    reloadApp();
    return true;
  };
  setInterval(reloadForNewDay, 60 * 1000);
  window.addEventListener("pageshow", function (e) { if (e.persisted) reloadForNewDay(); });
  window.addEventListener("focus", reloadForNewDay);

  // ---- pull down to refresh. An installed iPhone app gets no browser
  // refresh, and the page scrolls inside #scroller, so the gesture is done
  // here: pull from the very top past the threshold and let go. ----
  function refreshEverything() {
    // A new day or a new version of the app: start completely fresh.
    if (dateKeyOf(new Date()) !== loadedDay && reloadForNewDay()) return new Promise(function () {});
    return fetchVersion().then(function (v) {
      if (v && loadedVersion && v !== loadedVersion && !workInProgress()) {
        reloadApp();
        return new Promise(function () {});
      }
      var quiet = function (p) { return Promise.resolve(p).catch(function () {}); };
      return Promise.all([
        apiFetch(api("/api/roster")).then(function (r) { return r.ok ? r.json() : null; }).then(function (roster) {
          // Someone joined or left: the rotation changes, so redo everything that depends on it.
          if (roster && roster.length && roster.join("|") !== ROSTER.join("|")) afterRosterChange(roster);
        }),
        loadTaskHistory().then(loadTask),
        loadLeaderboard(), loadRosterFull(), loadSubscribers(), loadAchievements(), loadReactions(), loadMySubscription(),
        chatSubview.hidden ? chatRefreshUnread() : chatRefresh()
      ].map(quiet));
    });
  }

  (function pullToRefresh() {
    var ptr = document.getElementById("ptr");
    var content = document.getElementById("app");
    var THRESHOLD = 70, MAX = 110, HOLD = 52;
    var startX = 0, startY = null, pull = 0, busy = false, decided = false;

    function setPull(px, animate) {
      pull = px;
      var tr = animate ? "transform 0.25s ease, opacity 0.25s ease" : "none";
      content.style.transition = tr;
      ptr.style.transition = tr;
      content.style.transform = px ? "translateY(" + px + "px)" : "";
      ptr.style.opacity = String(Math.min(1, px / THRESHOLD));
      ptr.style.transform = "translate(-50%, " + (px - 50) + "px) rotate(" + Math.round(px * 3) + "deg)";
      ptr.classList.toggle("armed", px >= THRESHOLD);
    }
    function ignored(target) {
      return !!(target.closest && target.closest(".select-popup, .chat-lightbox, #taskPhotoModal, textarea, input"));
    }

    pageScroller.addEventListener("touchstart", function (e) {
      startY = null;
      if (busy || e.touches.length !== 1 || pageScroller.scrollTop > 0 || ignored(e.target)) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      decided = false;
    }, { passive: true });

    pageScroller.addEventListener("touchmove", function (e) {
      if (startY === null) return;
      var dx = e.touches[0].clientX - startX, dy = e.touches[0].clientY - startY;
      if (!decided) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        decided = true;
        // A sideways swipe (the week strip, a wide table) or scrolling up isn't a pull.
        if (Math.abs(dx) > Math.abs(dy) || dy < 0) { startY = null; return; }
      }
      if (dy <= 0 || pageScroller.scrollTop > 0) { if (pull) setPull(0); return; }
      e.preventDefault(); // the pull replaces the rubber-band bounce
      setPull(Math.min(MAX, dy * 0.5));
    }, { passive: false });

    function release() {
      if (startY === null) return;
      startY = null;
      if (pull < THRESHOLD) { setPull(0, true); return; }
      busy = true;
      setPull(HOLD, true);
      ptr.style.opacity = "1";
      ptr.classList.add("spinning");
      var started = Date.now();
      refreshEverything().then(function () {
        // Long enough to see that something happened, even on a fast network.
        return new Promise(function (r) { setTimeout(r, Math.max(0, 500 - (Date.now() - started))); });
      }).then(function () {
        ptr.classList.remove("spinning");
        setPull(0, true);
        busy = false;
      });
    }
    pageScroller.addEventListener("touchend", release);
    pageScroller.addEventListener("touchcancel", release);
  })();

  document.addEventListener("visibilitychange", function () {
    if (reloadForNewDay()) return;
    if (document.hidden) { reloadIfReady(); return; }
    fetchVersion().then(function (v) {
      if (!v) return;
      if (!loadedVersion) { loadedVersion = v; return; }
      if (v !== loadedVersion) updateReady = true;
    });
    if (pushSupported) navigator.serviceWorker.getRegistration().then(function (reg) { if (reg) reg.update(); }).catch(function () {});
  });

  // ---- houses: build one, join one with a code/link, list the ones this
  // device has been to. Same philosophy as everything else here — no
  // accounts, nothing server-side tracks "your" houses, it's purely what's
  // saved in this browser (MY_HOUSES / rememberHouse, defined up top).
  //
  // One factory, two instances: the You tab's card (used while already
  // inside a house, to see/switch/add more) and the landing page (used
  // with no house at all — the only two ways in from there are build or
  // join, there's nothing "current" to show). ----
  function initHousesWidget(ids) {
    var listEl = document.getElementById(ids.list);
    var buildToggleBtn = document.getElementById(ids.buildToggle);
    var joinToggleBtn = document.getElementById(ids.joinToggle);
    var buildForm = document.getElementById(ids.buildForm);
    var joinForm = document.getElementById(ids.joinForm);
    var buildName = document.getElementById(ids.buildName);
    var buildSubmitBtn = document.getElementById(ids.buildSubmit);
    var buildStatus = document.getElementById(ids.buildStatus);
    var joinInput = document.getElementById(ids.joinInput);
    var joinSubmitBtn = document.getElementById(ids.joinSubmit);
    var joinStatus = document.getElementById(ids.joinStatus);

    function render() {
      listEl.innerHTML = "";
      if (!MY_HOUSES.length) {
        var empty = document.createElement("div");
        empty.className = "houses-empty";
        empty.textContent = tr("housesEmpty");
        listEl.appendChild(empty);
        return;
      }
      MY_HOUSES.forEach(function (h) {
        var row = document.createElement("div");
        row.className = "house-row" + (h.slug === HOUSE_SLUG ? " current" : "");

        var icon = document.createElement("div");
        icon.className = "house-row-icon";
        icon.textContent = "\u{1F3E0}";
        row.appendChild(icon);

        var text = document.createElement("div");
        text.className = "house-row-text";
        var name = document.createElement("div");
        name.className = "house-row-name";
        name.textContent = h.name;
        text.appendChild(name);
        var sub = document.createElement("div");
        sub.className = "house-row-sub";
        sub.textContent = h.slug === HOUSE_SLUG ? tr("housesCurrentTag") : tr("housesSwitchHint");
        text.appendChild(sub);
        row.appendChild(text);

        var copyBtn = document.createElement("button");
        copyBtn.className = "house-row-copy";
        copyBtn.type = "button";
        copyBtn.textContent = tr("housesCopyLink");
        copyBtn.addEventListener("click", function (ev) {
          ev.stopPropagation();
          copyHouseLink(h.slug, copyBtn, "housesCopyLink");
        });
        row.appendChild(copyBtn);

        if (h.slug !== HOUSE_SLUG) {
          row.style.cursor = "pointer";
          row.addEventListener("click", function () { location.href = houseLink(h.slug); });
        }

        listEl.appendChild(row);
      });
    }

    function closeForms() {
      buildForm.hidden = true;
      joinForm.hidden = true;
      buildStatus.textContent = "";
      joinStatus.textContent = "";
    }

    buildToggleBtn.addEventListener("click", function () {
      var opening = buildForm.hidden;
      closeForms();
      buildForm.hidden = !opening;
      if (opening) buildName.focus();
    });
    joinToggleBtn.addEventListener("click", function () {
      var opening = joinForm.hidden;
      closeForms();
      joinForm.hidden = !opening;
      if (opening) joinInput.focus();
    });

    buildSubmitBtn.addEventListener("click", function () {
      var name = buildName.value.trim();
      if (!name) { buildStatus.textContent = tr("buildHouseNameRequired"); return; }
      buildSubmitBtn.disabled = true;
      buildStatus.textContent = tr("buildHouseBuilding");
      fetch("/api/houses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name, language: currentLang })
      })
        .then(function (r) {
          if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || "failed"); });
          return r.json();
        })
        .then(function (house) {
          rememberHouse(house.slug, house.name);
          if (house.ownerToken) setOwnerToken(house.slug, house.ownerToken);
          location.href = houseLink(house.slug);
        })
        .catch(function (e) {
          buildStatus.textContent = e.message || tr("buildHouseFailed");
          buildSubmitBtn.disabled = false;
        });
    });

    joinSubmitBtn.addEventListener("click", function () {
      // A slug and the human-facing "code" are the same string — see
      // houses.js — so whatever someone pastes (a bare code or a full
      // ?h=... link) just needs the slug picked out of it.
      var raw = joinInput.value.trim();
      var slug = raw;
      try {
        if (/^https?:\/\//i.test(raw)) {
          slug = new URL(raw).searchParams.get("h") || raw;
        }
      } catch (e) {}
      slug = slug.toLowerCase().replace(/\s+/g, "");
      if (!slug) { joinStatus.textContent = tr("joinHouseEmpty"); return; }
      joinSubmitBtn.disabled = true;
      joinStatus.textContent = tr("joinHouseChecking");
      fetch("/api/houses/" + encodeURIComponent(slug))
        .then(function (r) {
          if (!r.ok) throw new Error(tr("joinHouseNotFound"));
          return r.json();
        })
        .then(function (house) {
          rememberHouse(house.slug, house.name);
          location.href = houseLink(house.slug);
        })
        .catch(function (e) {
          joinStatus.textContent = e.message || tr("joinHouseNotFound");
          joinSubmitBtn.disabled = false;
        });
    });

    return { render: render };
  }

  var housesWidget = initHousesWidget({
    list: "housesList", buildToggle: "buildHouseToggleBtn", joinToggle: "joinHouseToggleBtn",
    buildForm: "buildHouseForm", joinForm: "joinHouseForm", buildName: "buildHouseName",
    buildSubmit: "buildHouseSubmitBtn", buildStatus: "buildHouseStatus",
    joinInput: "joinHouseInput", joinSubmit: "joinHouseSubmitBtn", joinStatus: "joinHouseStatus"
  });
  function renderHousesList() { housesWidget.render(); }

  // ---- destroy this house: only on the browser that built it (holds its
  // owner key). Two steps, and the house name has to be typed to confirm,
  // since it wipes the house for everyone and can't be undone. ----
  var HOUSE_NAME = "";
  var destroyBox = document.getElementById("destroyHouseBox");
  var destroyToggleBtn = document.getElementById("destroyToggleBtn");
  var destroyConfirm = document.getElementById("destroyConfirm");
  var destroyWarning = document.getElementById("destroyWarning");
  var destroyNameInput = document.getElementById("destroyNameInput");
  var destroySubmitBtn = document.getElementById("destroySubmitBtn");
  var destroyStatus = document.getElementById("destroyStatus");

  function renderDestroyBox() {
    var token = HOUSE_SLUG ? getOwnerTokens()[HOUSE_SLUG] : null;
    destroyBox.hidden = !(token && HOUSE_NAME);
    if (destroyBox.hidden) return;
    destroyWarning.innerHTML = "";
    var parts = fmt("destroyHouseWarning", { name: "\u0000" }).split("\u0000");
    destroyWarning.appendChild(document.createTextNode(parts[0]));
    var strong = document.createElement("strong");
    strong.textContent = HOUSE_NAME;
    destroyWarning.appendChild(strong);
    destroyWarning.appendChild(document.createTextNode(parts[1] || ""));
  }
  destroyToggleBtn.addEventListener("click", function () {
    destroyConfirm.hidden = !destroyConfirm.hidden;
    destroyNameInput.value = "";
    destroySubmitBtn.disabled = true;
    destroyStatus.textContent = "";
    if (!destroyConfirm.hidden) destroyNameInput.focus();
  });
  destroyNameInput.addEventListener("input", function () {
    destroySubmitBtn.disabled = destroyNameInput.value.trim() !== HOUSE_NAME.trim();
  });
  destroySubmitBtn.addEventListener("click", function () {
    var token = getOwnerTokens()[HOUSE_SLUG];
    if (!token || destroyNameInput.value.trim() !== HOUSE_NAME.trim()) return;
    destroySubmitBtn.disabled = true;
    destroyStatus.textContent = tr("destroyHouseDestroying");
    fetch("/api/houses/" + encodeURIComponent(HOUSE_SLUG), {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ownerToken: token })
    })
      .then(function (r) {
        if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || "failed"); });
        return r.json();
      })
      .then(function () {
        forgetHouse(HOUSE_SLUG);
        location.href = location.pathname; // back to the landing page
      })
      .catch(function (e) {
        destroyStatus.textContent = e.message || tr("destroyHouseFailed");
        destroySubmitBtn.disabled = false;
      });
  });

  // The landing page's own instance — same widget, different DOM, shown
  // full-page (see startApp/landing bootstrap below) when no house is
  // selected at all.
  var landingHousesWidget = initHousesWidget({
    list: "landingHousesList", buildToggle: "landingBuildToggleBtn", joinToggle: "landingJoinToggleBtn",
    buildForm: "landingBuildForm", joinForm: "landingJoinForm", buildName: "landingBuildName",
    buildSubmit: "landingBuildSubmitBtn", buildStatus: "landingBuildStatus",
    joinInput: "landingJoinInput", joinSubmit: "landingJoinSubmitBtn", joinStatus: "landingJoinStatus"
  });

  // ---- "You": who am I, my achievements ----
  var meSelect = document.getElementById("meSelect");
  var meStatus = document.getElementById("meStatus");

  function renderMeSelect() {
    var current = ME;
    meSelect.innerHTML = "";
    var blank = document.createElement("option");
    blank.value = "";
    blank.textContent = tr("mePickPrompt");
    meSelect.appendChild(blank);
    ROSTER.forEach(function (name) {
      var opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      meSelect.appendChild(opt);
    });
    meSelect.value = current && ROSTER.includes(current) ? current : "";
    if (meSelect.value !== current) setMe(meSelect.value);
    syncSelectTrigger(meSelect);
    meStatus.textContent = ME ? "" : tr("meNotPicked");
    renderProfileHead();
  }

  var profileHead = document.getElementById("profileHead");
  var profileAvatar = document.getElementById("profileAvatar");
  var profileName = document.getElementById("profileName");
  var profileSince = document.getElementById("profileSince");
  var profileStats = document.getElementById("profileStats");
  var statTurns = document.getElementById("statTurns");
  var statCoins = document.getElementById("statCoins");
  var statStreak = document.getElementById("statStreak");

  // The name picker + occupation field live in a collapsible panel: with no
  // name picked it's the whole screen; once picked, the screen matches the
  // mockup (head, stats, language, reminders) and an "Edit" link opens it.
  var profileEdit = document.getElementById("profileEdit");
  var meSignOut = document.getElementById("meSignOut");
  var profileEditBtn = document.getElementById("profileEditBtn");
  var profileEditOpen = false;

  function renderProfileEdit() {
    profileEdit.hidden = !!ME && !profileEditOpen;
    profileEditBtn.hidden = !ME;
    meSignOut.hidden = !ME;
    profileEditBtn.textContent = tr(profileEditOpen ? "profileDoneBtn" : "profileEditBtn");
  }
  profileEditBtn.addEventListener("click", function () {
    profileEditOpen = !profileEditOpen;
    renderProfileEdit();
  });

  function renderProfileHead() {
    renderProfileEdit();
    if (!ME) {
      profileHead.hidden = true;
      profileStats.hidden = true;
      return;
    }
    var idx = ROSTER.indexOf(ME);
    profileHead.hidden = false;
    profileStats.hidden = false;
    profileAvatar.style.background = AVATAR_COLORS[idx % AVATAR_COLORS.length];
    profileAvatar.textContent = initials(ME);
    profileName.textContent = ME;
    // "In the roster since Mar 2025" as in the mockup; when the join date
    // isn't known, the occupation takes that line instead (or nothing).
    var since = ROSTER_CREATED_AT[ME];
    var sinceDate = since ? new Date(since) : null;
    profileSince.textContent = sinceDate
      ? (tr("profileSincePrefix") + " " + tr("months")[sinceDate.getMonth()] + " " + sinceDate.getFullYear())
      : (ROSTER_OCCUPATION[ME] || "");
    statStreak.textContent = gBestVal;
  }

  // Everything that depends on who "me" is, redrawn after it changes.
  function commitMe(name) {
    setMe(name);
    profileEditOpen = false; // picking a name collapses the panel
    meStatus.textContent = ME ? "" : tr("meNotPicked");
    renderProfileHead();
    renderDonateSelect();
    loadAchievements();
    loadReactions();
    loadLeaderboard();
    renderTaskForm();
    renderTask(currentTask);
    renderNotifyForm();
    loadMySubscription();
    renderStart();
  }

  // ---- the emailed-code step for protected names ----
  var meAuth = document.getElementById("meAuth");
  var meAuthMsg = document.getElementById("meAuthMsg");
  var meAuthSend = document.getElementById("meAuthSend");
  var meAuthCancel = document.getElementById("meAuthCancel");
  var meAuthCodeRow = document.getElementById("meAuthCodeRow");
  var meAuthCode = document.getElementById("meAuthCode");
  var meAuthVerify = document.getElementById("meAuthVerify");
  var pendingName = "";

  function closeAuthPanel() {
    pendingName = "";
    meAuth.hidden = true;
    meAuthCodeRow.hidden = true;
    meAuthCode.value = "";
  }
  function openAuthPanel(name) {
    pendingName = name;
    meSelect.value = name;
    syncSelectTrigger(meSelect);
    meAuth.hidden = false;
    meAuthCodeRow.hidden = true;
    meAuthCode.value = "";
    meAuthSend.disabled = false;
    meAuthMsg.textContent = tr("authProtected");
  }
  function postAuth(path, body) {
    return apiFetch(api(path), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body || {})
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) { return { ok: r.ok, status: r.status, data: data }; });
    });
  }
  function dropSession() {
    if (getAuthToken()) postAuth("/api/auth/logout").catch(function () {});
    setAuthToken("");
    AUTH.session = null;
  }

  function pickMe(picked) {
    if (picked && picked !== ME && isLockedName(picked)) {
      openAuthPanel(picked); // not "me" until the code is entered
      return;
    }
    closeAuthPanel();
    // A device is one person at a time: moving to another name ends the old session.
    if (picked !== AUTH.session) dropSession();
    commitMe(picked);
    renderMeSelect();
  }
  meSelect.addEventListener("change", function () { pickMe(meSelect.value); });

  meAuthCancel.addEventListener("click", function () {
    closeAuthPanel();
    renderMeSelect(); // put the picker back on whoever is signed in
  });

  meAuthSend.addEventListener("click", function () {
    if (!pendingName) return;
    meAuthSend.disabled = true;
    meAuthMsg.textContent = tr("authSending");
    postAuth("/api/auth/request", { name: pendingName })
      .then(function (res) {
        if (res.ok) {
          meAuthMsg.textContent = fmt("authSent", { email: res.data.email || "" });
        } else if (res.data && res.data.code === "AUTH_COOLDOWN") {
          meAuthMsg.textContent = tr("authCooldown");
        } else if (res.data && res.data.code === "AUTH_LOCKED") {
          meAuthMsg.textContent = tr("authWait");
          return;
        } else {
          meAuthMsg.textContent = (res.data && res.data.error) || tr("authFailed");
          return;
        }
        meAuthCodeRow.hidden = false;
        meAuthCode.focus();
      })
      .catch(function () { meAuthMsg.textContent = tr("authFailed"); })
      .finally(function () { meAuthSend.disabled = false; meAuthSend.textContent = tr("authSend"); });
  });

  function verifyCode() {
    var code = meAuthCode.value.replace(/\D/g, "");
    if (!pendingName || code.length !== 6) return;
    var name = pendingName;
    meAuthVerify.disabled = true;
    meAuthMsg.textContent = tr("authVerifying");
    postAuth("/api/auth/verify", { name: name, code: code })
      .then(function (res) {
        if (res.ok && res.data.token) {
          setAuthToken(res.data.token);
          AUTH.session = name;
          closeAuthPanel();
          commitMe(name);
          return;
        }
        var c = res.data && res.data.code;
        meAuthCode.value = "";
        if (c === "AUTH_WRONG") meAuthMsg.textContent = fmt("authWrong", { n: res.data.left });
        else if (c === "AUTH_LOCKED") meAuthMsg.textContent = tr("authWait");
        else meAuthMsg.textContent = tr("authExpired");
      })
      .catch(function () { meAuthMsg.textContent = tr("authFailed"); })
      .finally(function () { meAuthVerify.disabled = false; });
  }
  meAuthVerify.addEventListener("click", verifyCode);
  meAuthCode.addEventListener("input", function () {
    meAuthCode.value = meAuthCode.value.replace(/\D/g, "").slice(0, 6);
    if (meAuthCode.value.length === 6) verifyCode();
  });

  // "Out": forgets who this device is. A protected name needs a new code to come back.
  meSignOut.addEventListener("click", function () {
    dropSession();
    closeAuthPanel();
    commitMe("");
    renderMeSelect();
  });

  // ---- achievements ----
  var achvGrid = document.getElementById("achvGrid");
  var achvUnlockedMsg = document.getElementById("achvUnlockedMsg");

  function renderAchievements(list) {
    achvGrid.innerHTML = "";
    list.forEach(function (a) {
      var badge = document.createElement("div");
      badge.className = "achv-badge" + (a.unlockedAt ? " unlocked" : "");
      var circle = document.createElement("div");
      circle.className = "achv-circle";
      circle.textContent = (ACHIEVEMENT_META[a.code] && ACHIEVEMENT_META[a.code].icon) || "•";
      badge.appendChild(circle);
      var label = document.createElement("div");
      label.className = "achv-label";
      label.textContent = tr("achv_" + a.code);
      badge.appendChild(label);
      achvGrid.appendChild(badge);
    });
  }

  var balanceHero = document.getElementById("balanceHero");
  var balanceNum = document.getElementById("balanceNum");

  function loadAchievements() {
    if (!ME) {
      achvGrid.innerHTML = "";
      achvUnlockedMsg.textContent = tr("meNotPickedForAchievements");
      achvUnlockedMsg.classList.add("muted");
      balanceNum.textContent = "—";
      return;
    }
    achvUnlockedMsg.textContent = "";
    apiFetch(api("/api/coins/" + encodeURIComponent(ME)))
      .then(function (r) { if (!r.ok) throw new Error("bad status"); return r.json(); })
      .then(function (data) {
        renderAchievements(data.achievements);
        // "Just unlocked: …" — the most recently earned badge, if any.
        var latest = null;
        data.achievements.forEach(function (a) {
          if (a.unlockedAt && (!latest || a.unlockedAt > latest.unlockedAt)) latest = a;
        });
        achvUnlockedMsg.classList.toggle("muted", !latest);
        achvUnlockedMsg.textContent = latest ? fmt("justUnlocked", { name: tr("achv_" + latest.code) }) : tr("achvNone");
        balanceNum.textContent = data.balance;
        statCoins.textContent = data.balance;
        statTurns.textContent = data.turnsTaken;
      })
      .catch(function () {});
  }

  function celebrateAchievements(unlocked) {
    if (!unlocked || !unlocked.length) return;
    unlocked.forEach(function (code, i) {
      setTimeout(function () {
        var toast = document.createElement("div");
        toast.textContent = ((ACHIEVEMENT_META[code] && ACHIEVEMENT_META[code].icon) || "") + " " + tr("achievementUnlocked") + ": " + tr("achv_" + code);
        toast.style.cssText =
          "position:fixed; left:50%; top:16px; transform:translateX(-50%); z-index:1000;" +
          "background:var(--surface-2); color:var(--ink); border:1px solid var(--accent);" +
          "font-family:'Oswald',sans-serif; font-weight:600; font-size:13px;" +
          "padding:10px 18px; border-radius:6px; box-shadow:var(--shadow);";
        document.body.appendChild(toast);
        setTimeout(function () { toast.remove(); }, 3000);
      }, i * 700);
    });
    loadAchievements();
  }

  // ---- donate coins ----
  var donateToSelect = document.getElementById("donateToSelect");
  var donateAmountInput = document.getElementById("donateAmountInput");
  var donateAmountMinus = document.getElementById("donateAmountMinus");
  var donateAmountPlus = document.getElementById("donateAmountPlus");
  var donateBtn = document.getElementById("donateBtn");
  var donateStatus = document.getElementById("donateStatus");

  // Themed +/- stand-ins for the number input's native spinner (styling
  // that spinner directly isn't possible in any browser).
  var donateAmountMin = Number(donateAmountInput.min) || 1;
  var donateAmountMax = Number(donateAmountInput.max) || Infinity;
  // Empty is the real starting state: + takes it to the minimum, and − from
  // the minimum takes it back to empty, so the two buttons mirror each other
  // (the amount itself still can't go below the minimum — empty isn't an
  // amount, it's "nothing entered yet").
  function syncDonateAmountBtns() {
    var n = parseInt(donateAmountInput.value, 10);
    donateAmountMinus.disabled = isNaN(n);
    donateAmountPlus.disabled = !isNaN(n) && n >= donateAmountMax;
  }
  function stepDonateAmount(delta) {
    var n = parseInt(donateAmountInput.value, 10);
    if (delta > 0) {
      n = isNaN(n) ? donateAmountMin : Math.min(donateAmountMax, Math.max(donateAmountMin, n + 1));
      donateAmountInput.value = n;
    } else if (!isNaN(n)) {
      n = Math.min(n, donateAmountMax + 1) - 1;
      donateAmountInput.value = n >= donateAmountMin ? n : "";
    }
    syncDonateAmountBtns();
  }
  donateAmountMinus.addEventListener("click", function () { stepDonateAmount(-1); });
  donateAmountPlus.addEventListener("click", function () { stepDonateAmount(1); });
  donateAmountInput.addEventListener("input", syncDonateAmountBtns);
  syncDonateAmountBtns();

  function renderDonateSelect() {
    var current = donateToSelect.value;
    donateToSelect.innerHTML = "";
    ROSTER.filter(function (n) { return n !== ME; }).forEach(function (name) {
      var opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      donateToSelect.appendChild(opt);
    });
    donateToSelect.value = current || (donateToSelect.options[0] && donateToSelect.options[0].value) || "";
    syncSelectTrigger(donateToSelect);
    donateBtn.disabled = !ME;
    donateStatus.textContent = ME ? "" : tr("meNotPickedForDonate");
  }

  donateBtn.addEventListener("click", function () {
    if (!ME) return;
    var amount = parseInt(donateAmountInput.value, 10);
    if (!amount || amount < 1) {
      donateStatus.textContent = tr("donateBadAmount");
      return;
    }
    donateBtn.disabled = true;
    donateStatus.textContent = tr("donateSending");
    apiFetch(api("/api/coins/donate"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: ME, to: donateToSelect.value, amount: amount })
    })
      .then(function (r) {
        if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || "failed"); });
        return r.json();
      })
      .then(function (data) {
        donateAmountInput.value = "";
        donateStatus.textContent = fmt("donateDone", { amount: amount, to: donateToSelect.value });
        loadLeaderboard();
        celebrateAchievements(data.unlocked);
      })
      .catch(function (e) { donateStatus.textContent = e.message || tr("donateFailed"); })
      .finally(function () { donateBtn.disabled = false; });
  });

  // ---- reactions on tonight's task ----
  var reactHeart = document.getElementById("reactHeart");
  var reactUp = document.getElementById("reactUp");
  var reactDown = document.getElementById("reactDown");
  var reactButtons = { heart: reactHeart, up: reactUp, down: reactDown };
  var reactionHintEl = document.getElementById("reactionHint");

  function reactionDateKey() {
    // Reactions belong to the task the hero card is showing; the row is
    // hidden whenever there's no live task, so the fallback is only a guard.
    if (currentTask && currentTask.date_key) return currentTask.date_key;
    var y = tomorrow.getFullYear(), m = String(tomorrow.getMonth() + 1).padStart(2, "0"), d = String(tomorrow.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + d;
  }

  function renderReactionCounts(counts, mine) {
    Object.keys(reactButtons).forEach(function (emoji) {
      var btn = reactButtons[emoji];
      btn.querySelector("span").textContent = (counts && counts[emoji]) || 0;
      btn.classList.toggle("mine", mine === emoji);
    });
  }

  var myReaction = null;
  function loadReactions() {
    // No live task → the row is hidden, nothing to fetch (renderTask calls
    // this again once a task is shown).
    if (!currentTask) return;
    apiFetch(api("/api/reactions/" + reactionDateKey()))
      .then(function (r) { if (!r.ok) throw new Error("bad status"); return r.json(); })
      .then(function (data) {
        var mine = null;
        (data.rows || []).forEach(function (row) { if (row.name === ME) mine = row.emoji; });
        myReaction = mine;
        renderReactionCounts(data.counts, mine);
      })
      .catch(function () {});
    // Always the donate prompt now, whether or not a name is picked yet —
    // clicking it jumps to Rewards, which itself asks for a name first if
    // one isn't set (see meNotPickedForDonate).
    reactionHintEl.textContent = tr("donateHeading");
    reactionHintEl.classList.add("donate");
  }
  reactionHintEl.addEventListener("click", function () {
    showView("rewards");
  });

  Object.keys(reactButtons).forEach(function (emoji) {
    reactButtons[emoji].addEventListener("click", function () {
      if (!ME) return;
      apiFetch(api("/api/reactions/" + reactionDateKey()), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: ME, emoji: emoji })
      })
        .then(function (r) { if (!r.ok) throw new Error("failed"); return r.json(); })
        .then(function (data) {
          myReaction = emoji;
          renderReactionCounts(data.counts, emoji);
        })
        .catch(function () {});
    });
  });

  // ---- camera check (backend-backed, Gemini) ----
  (function () {
    var input = document.getElementById("scanInput");
    var resultEl = document.getElementById("scanResult");

    var thumbEl = document.getElementById("scanThumb");
    var idleEl = document.getElementById("scanPhotoIdle");
    var titleEl = document.getElementById("scanTitle");

    function showPhoto(url) {
      if (thumbEl.src && thumbEl.src.indexOf("blob:") === 0 && thumbEl.src !== url) URL.revokeObjectURL(thumbEl.src);
      thumbEl.src = url;
      thumbEl.hidden = false;
      idleEl.hidden = true;
    }
    function resetScan() {
      resultEl.hidden = true;
      resultEl.innerHTML = "";
      thumbEl.hidden = true;
      if (thumbEl.src && thumbEl.src.indexOf("blob:") === 0) URL.revokeObjectURL(thumbEl.src);
      thumbEl.removeAttribute("src");
      idleEl.hidden = false;
      titleEl.textContent = tr("scanScreenTitle");
      input.value = "";
    }

    function setStatus(text) {
      resultEl.hidden = false;
      resultEl.innerHTML = '<div class="scan-body"><div class="scan-status">' + text + '</div></div>';
    }

    function addAgainHandler() {
      var b = document.getElementById("scanAgainBtn");
      if (!b) return;
      b.addEventListener("click", resetScan);
    }
    document.getElementById("scanBackBtn").addEventListener("click", resetScan);

    // data.item / data.why come from Gemini's read of a user-supplied photo —
    // treated as untrusted input (the JSON schema constrains structure, not
    // string contents, and a photo can carry a prompt-injection payload).
    // Every piece of it goes through textContent, never innerHTML.
    function renderResult(thumbUrl, data) {
      var g = guideFor(data.code);
      resultEl.hidden = false;
      resultEl.innerHTML = "";

      showPhoto(thumbUrl);
      titleEl.textContent = tr("scanResultTitle");

      var bodyDiv = document.createElement("div");
      bodyDiv.className = "scan-body";

      var head = document.createElement("div");
      head.className = "guide-head";
      head.style.alignItems = "center";
      var pill = document.createElement("span");
      pill.className = "bin-pill";
      pill.style.background = BIN_COLOR[data.code];
      pill.textContent = binLabel(data.code);
      head.appendChild(pill);
      if (data.item) {
        var title = document.createElement("span");
        title.className = "guide-title";
        title.textContent = data.item;
        head.appendChild(title);
      }
      bodyDiv.appendChild(head);

      var bodyText = document.createElement("div");
      bodyText.className = "guide-body";
      bodyText.appendChild(document.createTextNode(data.why));
      bodyDiv.appendChild(bodyText);

      // Mockup layout: two buttons — "Email me this" (reveals the address
      // field) and "Scan another" (resets) — instead of an always-open form.
      var actions = document.createElement("div");
      actions.className = "scan-actions";
      var emailToggle = document.createElement("button");
      emailToggle.type = "button";
      emailToggle.className = "launch-btn launch-primary";
      emailToggle.textContent = tr("scanEmailMe");
      var again = document.createElement("button");
      again.className = "stamp-btn hero-btn";
      again.type = "button";
      again.id = "scanAgainBtn";
      again.textContent = tr("scanAnother");
      actions.appendChild(emailToggle);
      actions.appendChild(again);
      bodyDiv.appendChild(actions);

      var emailRow = document.createElement("div");
      emailRow.className = "scan-email-row";
      emailRow.hidden = true;
      emailToggle.addEventListener("click", function () {
        emailRow.hidden = !emailRow.hidden;
        if (!emailRow.hidden) emailInput.focus();
      });
      var emailInput = document.createElement("input");
      emailInput.type = "email";
      emailInput.className = "claim-select";
      emailInput.placeholder = tr("scanEmailPlaceholder");
      var emailBtn = document.createElement("button");
      emailBtn.type = "button";
      emailBtn.className = "stamp-btn ghost";
      emailBtn.textContent = tr("scanEmailBtn");
      var emailStatus = document.createElement("div");
      emailStatus.className = "claim-status";
      emailBtn.addEventListener("click", function () {
        var addr = emailInput.value.trim();
        if (!addr) return;
        emailBtn.disabled = true;
        emailStatus.textContent = tr("scanEmailSending");
        apiFetch(api("/api/check/email"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: addr, lang: currentLang, item: data.item, code: data.code, why: data.why, sig: data.sig })
        })
          .then(function (r) {
            if (!r.ok) return r.json().then(function (e) { throw new Error(e.error || "failed"); });
            return r.json();
          })
          .then(function () { emailStatus.textContent = tr("scanEmailDone"); })
          .catch(function () { emailStatus.textContent = tr("scanEmailFailed"); })
          .finally(function () { emailBtn.disabled = false; });
      });
      emailRow.appendChild(emailInput);
      emailRow.appendChild(emailBtn);
      bodyDiv.appendChild(emailRow);
      bodyDiv.appendChild(emailStatus);

      resultEl.appendChild(bodyDiv);
      addAgainHandler();
    }

    function renderError(msg) {
      resultEl.hidden = false;
      resultEl.innerHTML = '<div class="scan-body"><div class="scan-status">' + msg + '</div><button class="scan-again" type="button" id="scanAgainBtn">' + tr("scanTryAgain") + '</button></div>';
      addAgainHandler();
    }

    var busy = false;
    input.addEventListener("change", function () {
      var file = input.files && input.files[0];
      if (!file || busy) return;
      busy = true;
      var thumbUrl = URL.createObjectURL(file);
      showPhoto(thumbUrl);
      setStatus(tr("scanThinking"));

      var formData = new FormData();
      formData.append("photo", file);
      if (ME) formData.append("name", ME);

      apiFetch(api("/api/check"), { method: "POST", body: formData })
        .then(function (r) {
          if (r.status === 413) throw { code: "TOO_LARGE" };
          if (!r.ok) {
            // The server sends {code} for its own failures (no key, every
            // Gemini model out of quota, …); fall back to a generic code.
            return r.json().catch(function () { return {}; }).then(function (e) {
              throw { code: (e && e.code) || (r.status === 503 ? "NO_API_KEY" : "SERVER") };
            });
          }
          return r.json();
        })
        .then(function (data) {
          if (!data || !/^[MEPVBR]$/.test(data.code) || !data.why) {
            renderError(tr("scanNoTell"));
          } else {
            renderResult(thumbUrl, data);
            celebrateAchievements(data.unlocked);
          }
        })
        .catch(function (e) {
          if (e && e.code === "NO_API_KEY") renderError(tr("scanUnavailable"));
          else if (e && e.code === "GEMINI_BUSY") renderError(tr("scanBusy"));
          else if (e && e.code === "TOO_LARGE") renderError(tr("scanTooLarge"));
          else renderError(tr("scanFailed"));
        })
        .finally(function () { busy = false; });
    });
  })();

  // ---- bootstrap: load the roster + schedule, then render everything that depends on them ----
  function startApp() {
    var scheduleLoadFailed = false;
    Promise.all([
      apiFetch(api("/api/roster")).then(function (r) { if (!r.ok) throw new Error("bad status"); return r.json(); }),
      apiFetch(api("/api/schedule"))
        .then(function (r) { if (!r.ok) throw new Error("bad status"); return r.json(); })
        .catch(function () { scheduleLoadFailed = true; return {}; }),
      apiFetch(api("/api/auth/state"))
        .then(function (r) { if (!r.ok) throw new Error("bad status"); return r.json(); })
        .catch(function () { return null; })
    ])
      .then(function (results) {
        ROSTER = results[0] || [];
        HOUSE_LOADED = !scheduleLoadFailed;
        SCHEDULE = results[1];
        enforceSession(results[2]);
        recomputeWeek();
        if (scheduleLoadFailed) rosterMsg.textContent = tr("tryAgain");
        applyLang();
        loadRosterFull();
        loadLocation();
      })
      .catch(function () {
        ROSTER = [];
        recomputeWeek();
        rosterMsg.textContent = tr("tryAgain");
        applyLang();
      });
  }

  // A house link (?h=slug) has to actually exist before the rest of the app
  // tries to use it — an old/mistyped/deleted-house link shows a plain
  // "this house doesn't exist" page instead of a broken, empty app.
  var houseNotFoundEl = document.getElementById("houseNotFound");
  var houseNotFoundHomeLink = document.getElementById("houseNotFoundHomeLink");
  if (houseNotFoundHomeLink) houseNotFoundHomeLink.href = location.pathname;

  // Same trick as houseNotFound above: neither startApp() nor applyLang()
  // ever run on this path, so this page's own [data-i18n] text needs
  // filling directly.
  function fillI18n(root) {
    root.querySelectorAll("[data-i18n]").forEach(function (el) {
      var val = tr(el.getAttribute("data-i18n"));
      if (val != null) el.textContent = val;
    });
    root.querySelectorAll("[data-i18n-placeholder]").forEach(function (el) {
      var val = tr(el.getAttribute("data-i18n-placeholder"));
      if (val != null) el.placeholder = val;
    });
  }

  // No house at all — every session starts here now. Nothing loads, nothing
  // is assumed: the only two ways forward are building a new house or
  // opening one you already have a link/code for (including this device's
  // own remembered houses, if any).
  if (!HOUSE_SLUG) {
    var landingEl = document.getElementById("landingPage");
    var drawLanding = function () {
      var meta = window.LANGS.find(function (l) { return l.code === currentLang; }) || window.LANGS[0];
      document.documentElement.setAttribute("dir", meta.dir);
      document.documentElement.setAttribute("lang", meta.code);
      fillI18n(landingEl);
      landingHousesWidget.render();
    };
    setupLangSelect(document.getElementById("landingLangSelect"), drawLanding);
    drawLanding();
    landingEl.hidden = false;
  } else {
    fetch("/api/houses/" + encodeURIComponent(HOUSE_SLUG))
      .then(function (r) { if (!r.ok) throw new Error("not found"); return r.json(); })
      .then(function (house) {
        rememberHouse(house.slug, house.name);
        HOUSE_NAME = house.name;
        document.title = house.name + " · Bin Duty";
        startApp();
      })
      .catch(function () {
        // Not [hidden] — #app carries a class (.wrap) that sets its own
        // display, same specificity as the [hidden] UA rule, so the
        // attribute alone wouldn't actually hide it.
        var appEl = document.getElementById("app");
        if (appEl) appEl.style.display = "none";
        var hazardTop = document.querySelector(".hazard-bar.hazard-top");
        if (hazardTop) hazardTop.style.display = "none";
        fillI18n(houseNotFoundEl);
        houseNotFoundEl.hidden = false;
      });
  }
})();
