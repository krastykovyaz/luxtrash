// Collection calendars by address, for houses built in the app. Source: the
// national open-data file (Administration de l'environnement, CC0), updated
// daily with the next three months for each participating commune and street:
// https://data.public.lu/fr/datasets/waste-municipal-waste-collection-calendars-dechets-calendriers-municipaux-de-collecte-des-dechets/
// Streets in Luxembourg City come from the city's own site instead (citysync.js):
// it also knows which house numbers belong to which round. Both lists are kept
// on disk, so a source that is down only means slightly older dates.
// The original house keeps its own hand-checked calendar (rotation.js).
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");
const { DATA_DIR } = require("./db");
const city = require("./citysync");

const DATASET_API = "https://data.public.lu/api/1/datasets/waste-municipal-waste-collection-calendars-dechets-calendriers-municipaux-de-collecte-des-dechets/";
const CODE = { "Déchets ménagers en mélange": "M", "Valorlux": "E", "Papier/Carton": "P", "Verre": "V", "Biodéchets": "B" };
const ORDER = "MEPVB";
const ALL_STREETS = "Toutes les rues";
const CITY = "Luxembourg";
// The communes that don't publish their dates in the national file, and their
// villages. A name that does turn up in the file is never treated as missing.
const NOT_COVERED = {
  Bertrange: [], Garnich: ["Dahlem", "Hivange", "Kahler"], Habscht: ["Eischen", "Hobscheid", "Septfontaines", "Greisch"],
  Junglinster: ["Altlinster", "Beidweiler", "Bourglinster", "Eisenborn", "Godbrange", "Gonderange", "Graulinster", "Imbringen", "Rodenbourg"],
  Kehlen: ["Dondelange", "Keispelt", "Meispelt", "Nospelt", "Olm"], Koerich: ["Goeblange", "Goetzingen", "Windhof"], Kopstal: ["Bridel"],
  Leudelange: [], Lorentzweiler: ["Asselscheuer", "Blaschette", "Bofferdange", "Helmdange", "Hunsdorf"], Mondercange: ["Bergem", "Foetz", "Pontpierre"],
  "Rosport-Mompach": ["Rosport", "Mompach", "Dickweiler", "Girst", "Herborn", "Hinkel", "Moersdorf", "Osweiler", "Steinheim"],
  Sandweiler: ["Findel"], Sanem: ["Belvaux", "Soleuvre", "Ehlerange"], Steinfort: ["Kleinbettingen"], Strassen: []
};
const MAX_AGE_MS = 12 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000; // after a failed download
const MIN_STREETS = Number(process.env.BIN_DUTY_MIN_CITY_STREETS || 500);
const MIN_ROWS = Number(process.env.BIN_DUTY_MIN_CSV_ROWS || 10000); // a truncated download must not replace a good one

// Most communes publish one calendar for the whole commune (the file leaves the
// village blank), so the names people write in an address are listed here.
const ALSO_CALLED = {
  Hesperange: "Howald Alzingen Fentange Itzig", Ettelbruck: "Warken", Steinsel: "Heisdorf Mullendorf", Walferdange: "Bereldange Helmsange",
  Niederanven: "Senningerberg Senningen Oberanven Ernster Rameldange", Schuttrange: "Munsbach Uebersyren Schrassig Neuhaeusgen",
  Roeser: "Berchem Bivange Crauthem Livange Peppange", Bettembourg: "Abweiler Fennange Huncherange Noertzange", Kayl: "Tétange", Mertert: "Wasserbillig",
  Mersch: "Beringen Rollingen Moesdorf Pettingen Schoenfels", Lintgen: "Prettingen Gosseldange", Helperknapp: "Tuntange Boevange-sur-Attert Buschdorf Ansembourg Hollenfels",
  Dippach: "Bettange-sur-Mess Schouweiler Sprinkange", "Reckange-sur-Mess": "Ehlange Limpach Pissange Wickrange Roedgen",
  "Redange/Attert": "Redange Redange-sur-Attert Nagem Lannen Niederpallen Ospern Reichlange", "Erpeldange-sur-Sûre": "Ingeldorf Burden", Feulen: "Niederfeulen Oberfeulen",
  Bettendorf: "Gilsdorf Moestroff", Wormeldange: "Ahn Ehnen Machtum Dreiborn", "Weiler-la-Tour": "Hassel Syren", Stadtbredimus: "Greiveldange",
  "Bous-Waldbredimus": "Bous Waldbredimus Trintange Ersange", "Groussbus-Wal": "Groussbus Grosbous Wahl Grevels", "Parc Hosingen": "Hosingen Consthum Hoscheid",
  "Vallée de l'Ernz": "Medernach Ermsdorf Eppeldorf Stegen Savelborn", Lenningen: "Canach", "Mondorf-les-Bains": "Mondorf Altwies Ellange",
  Troisvierges: "Wilwerdange Basbellain Hautbellain Huldange Drinklange", Dalheim: "Filsdorf Welfrange", Flaxweiler: "Beyren Gostingen Niederdonven Oberdonven",
  Tandel: "Bastendorf Fouhren Longsdorf", Goesdorf: "Nocher Buederscheid", Consdorf: "Scheidgen Breidweiler", Berdorf: "Bollendorf-Pont Weilerbach",
  Waldbillig: "Christnach Haller Mullerthal", Kiischpelt: "Wilwerwiltz Kautenbach Pintsch Lellingen", "Lac de la Haute-Sûre": "Harlange Bavigne",
  "Esch-sur-Sûre": "Heiderscheid Eschdorf Insenborn", "Préizerdaul": "Bettborn Platen Reimberg Pratz", "Esch-sur-Alzette": "Esch/Alzette"
};

let db = null;
let loading = null;

function open() {
  if (db) return db;
  db = new Database(path.join(DATA_DIR, "places.sqlite"));
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS waste (commune TEXT, localite TEXT, street TEXT, date_key TEXT, code TEXT);
    CREATE INDEX IF NOT EXISTS waste_place ON waste (commune, localite, street);
    CREATE TABLE IF NOT EXISTS city (zone INTEGER PRIMARY KEY, street TEXT);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  return db;
}

async function download() {
  if (process.env.BIN_DUTY_WASTE_CSV) return fs.readFileSync(process.env.BIN_DUTY_WASTE_CSV, "utf8"); // tests
  const info = await fetch(DATASET_API, { signal: AbortSignal.timeout(20000) });
  if (!info.ok) throw new Error(`dataset lookup: HTTP ${info.status}`);
  const resources = (await info.json()).resources;
  const url = Array.isArray(resources) && resources.map((r) => r.url).find((u) => /\.csv$/i.test(u));
  if (!url || !url.startsWith("https://download.data.public.lu/")) throw new Error("no CSV in the dataset");
  const res = await fetch(url, { signal: AbortSignal.timeout(90000) });
  if (!res.ok) throw new Error(`calendar file: HTTP ${res.status}`);
  return res.text();
}

// Fields are quoted, except empty ones: "Ettelbruck";;"Toutes les rues"
const fields = (line) => [...line.matchAll(/(?:^|;)(?:"((?:[^"]|"")*)"|([^;"]*))/g)].map((m) => (m[1] === undefined ? m[2] : m[1].replace(/""/g, '"')));

// "31/12/2026";"Biodéchets";"Bech";"Blumenthal";"Dikkrecherstrooss"
function parse(text) {
  const out = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (!/^"Date";"Type de collecte";"Commune";"Localité";"Rue"/.test(lines[0])) throw new Error("the calendar file changed its columns");
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const [date, type, commune, localite, street] = fields(lines[i]);
    const code = CODE[type], d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date || "");
    if (code && d && street) out.push([commune, localite, street, `${d[3]}-${d[2]}-${d[1]}`, code]);
  }
  return out;
}

async function loadNational(d) {
  const rows = parse(await download());
  if (rows.length < MIN_ROWS) throw new Error(`calendar file looks incomplete (${rows.length} rows)`);
  const insert = d.prepare("INSERT INTO waste VALUES (?, ?, ?, ?, ?)");
  d.transaction(() => {
    d.exec("DELETE FROM waste");
    rows.forEach((r) => insert.run(...r));
  })();
}

async function loadCity(d) {
  const streets = await city.fetchStreets();
  if (streets.length < MIN_STREETS) throw new Error(`the city's street list looks incomplete (${streets.length})`);
  const insert = d.prepare("INSERT OR REPLACE INTO city VALUES (?, ?)");
  d.transaction(() => {
    d.exec("DELETE FROM city");
    streets.forEach((s) => insert.run(s.zone, s.street));
  })();
}

// Each source by itself: if one fails, what it gave us last time keeps being used.
const SOURCES = [["National calendar", "fetched_at", loadNational], ["City street list", "city_at", loadCity]];
const lastTry = {};
function refresh(force) {
  const d = open();
  if (!loading) {
    loading = Promise.all(SOURCES.map(async ([label, key, load]) => {
      const at = Number((d.prepare("SELECT value FROM meta WHERE key = ?").get(key) || {}).value || 0);
      if (!force && (Date.now() - at < MAX_AGE_MS || Date.now() - (lastTry[key] || 0) < RETRY_MS)) return;
      lastTry[key] = Date.now();
      try {
        await load(d);
        d.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(key, String(Date.now()));
      } catch (err) {
        console.error(`${label} not refreshed${at ? ", keeping the older copy" : ""}: ${err.message}`);
      }
    })).finally(() => { loading = null; });
  }
  return loading;
}

// Is there anything to search in? Someone waiting for an answer isn't made to
// wait for a refresh when there is a saved copy.
async function ready() {
  const has = () => !!(open().prepare("SELECT 1 FROM city LIMIT 1").get() || open().prepare("SELECT 1 FROM waste LIMIT 1").get());
  const refreshing = refresh();
  if (!has()) await refreshing;
  return has();
}

function norm(s) {
  const flat = String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(bd|boul|blvd)\b\.?/g, "boulevard").replace(/\bav\b\.?/g, "avenue").replace(/\br\./g, "rue ")
    .replace(/[^a-z0-9]+/g, " ").trim();
  return ` ${flat} `;
}

// Google Maps' Share button gives a short link with no address in it; the
// address is in the URL it redirects to. Only these two short-link addresses
// are ever requested (never an arbitrary pasted URL), and only the redirect
// target is read, not the page.
const SHORT_LINK = /https:\/\/(?:maps\.app\.goo\.gl|goo\.gl\/maps)\/[A-Za-z0-9_-]+(?:\?[A-Za-z0-9_=&-]*)?/;
async function expandMapLink(text) {
  const found = SHORT_LINK.exec(String(text || ""));
  if (!found) return String(text || "");
  try {
    const res = await fetch(found[0], { redirect: "manual", signal: AbortSignal.timeout(8000) });
    const target = res.headers.get("location") || "";
    return /^https:\/\/(?:[a-z]+\.)?google\.[a-z.]+\//.test(target) ? `${target} ${text}` : String(text);
  } catch (e) {
    console.warn("Couldn't open a pasted map link:", e.message);
    return String(text);
  }
}

// What a person pasted: a postal address, a street name, or a map link that
// has the address in it.
function readPasted(text) {
  let s = String(text || "").slice(0, 2000).replace(/\+/g, " ");
  // Piece by piece, so one broken %-sequence doesn't leave the rest encoded.
  return s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => { try { return decodeURIComponent(run); } catch (e) { return run; } });
}

// "Avenue Pasteur 1-157, 2-128" -> the name, and which house numbers it is for.
function splitNumbers(street) {
  const m = /^(.*?)\s+(\d{1,3}[A-Za-z]?(?:\s*-\s*(?:\d+[A-Za-z]?|fin))?(?:\s*,.*)?)$/.exec(street);
  return m ? { name: m[1], numbers: m[2] } : { name: street, numbers: "" };
}
function numberIn(n, numbers) {
  return numbers.split(",").some((part) => {
    const [a, b] = part.split("-").map((v) => v.trim());
    const from = parseInt(a, 10), to = b === undefined ? from : b === "fin" ? Infinity : parseInt(b, 10);
    const bothSides = to !== Infinity && (to - from) % 2 !== 0;
    return n >= from && n <= to && (bothSides || (n - from) % 2 === 0);
  });
}

// Every street we have dates for. The city's own list replaces the national
// one for the city, once we have it.
function allPlaces() {
  const d = open();
  const cityStreets = d.prepare("SELECT zone, street FROM city").all().map((r) => ({ commune: CITY, localite: CITY, street: r.street, zone: r.zone }));
  const national = d.prepare("SELECT DISTINCT commune, localite, street FROM waste").all();
  // Dates given for a whole commune also count for its villages (scheduleFor),
  // so where villages are listed, those are what there is to choose.
  const withVillages = new Set(national.filter((p) => p.localite).map((p) => p.commune));
  return (cityStreets.length ? national.filter((p) => p.commune !== CITY) : national)
    .filter((p) => p.localite || !withVillages.has(p.commune)).concat(cityStreets)
    .map((p) => {
      const s = splitNumbers(p.street);
      const towns = [p.localite, p.commune, ...(ALSO_CALLED[p.commune] && (!p.localite || p.localite === p.commune) ? ALSO_CALLED[p.commune].split(" ") : [])];
      return { ...p, numbers: s.numbers, key: norm(s.name), towns: [...new Set(towns.filter(Boolean).map(norm))] };
    });
}

// Is `a` the word `b` with a letter or two mistyped?
function nearly(a, b) {
  if (a === b) return true;
  const allowed = Math.min(a.length, b.length) >= 9 ? 2 : Math.min(a.length, b.length) >= 5 ? 1 : 0;
  if (!allowed || Math.abs(a.length - b.length) > allowed) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length] <= allowed;
}
const wordsOf = (s) => s.trim().split(" ").filter(Boolean);
const PLAIN_WORDS = new Set("rue route avenue boulevard place allee chemin cite impasse montee cote square val the les des sur aux luxembourg luxemburg letzebuerg grand duche".split(" "));

// Nothing matched as written: allow small typos, word by word. Every word has
// to belong to the street or its town, and at least one to the street.
function searchWithTypos(query, named) {
  const words = wordsOf(query).filter((w) => w.length >= 3 && !/\d/.test(w) && !PLAIN_WORDS.has(w)).slice(0, 8);
  if (!words.length) return [];
  const memo = new Map();
  const like = (w, list) => list.some((x) => {
    const k = w + "|" + x;
    if (!memo.has(k)) memo.set(k, nearly(w, x));
    return memo.get(k);
  });
  return named.filter((p) => {
    const street = wordsOf(p.key), town = wordsOf(p.towns.join(""));
    return words.some((w) => like(w, street)) && words.every((w) => like(w, street) || like(w, town));
  });
}

// { matches: [{ commune, localite, street, zone? }], notCovered: "Strassen" | null }
function search(text) {
  const query = norm(readPasted(text));
  if (query.trim().length < 3) return { matches: [], notCovered: null };
  const places = allPlaces();
  const named = places.filter((p) => p.street !== ALL_STREETS);

  // 1. A listed street appears in the text; the longest name wins ("rue de la gare" over "rue").
  let hits = named.filter((p) => query.includes(p.key));
  hits = hits.filter((p) => !hits.some((o) => o.key !== p.key && o.key.includes(p.key)));

  // A town that doesn't publish its dates: say so, rather than offer the same
  // street somewhere else.
  const withoutStreet = hits.length ? query.replace(hits[0].key, " ") : query;
  const covered = new Set(places.flatMap((p) => p.towns));
  const missing = Object.keys(NOT_COVERED).flatMap((c) => [c, ...NOT_COVERED[c]])
    .find((name) => !covered.has(norm(name)) && withoutStreet.includes(norm(name)));
  const inTown = (p, text) => p.towns.some((name) => name !== norm(CITY) && text.includes(name));
  let town = places.filter((p) => inTown(p, withoutStreet));
  if (!town.length && !missing && !withoutStreet.includes(norm(CITY))) {
    const words = wordsOf(withoutStreet).filter((w) => w.length >= 6 && !PLAIN_WORDS.has(w));
    town = places.filter((p) => p.commune !== CITY && p.towns.some((n) => words.some((w) => nearly(w, n.trim()))));
  }
  if (missing && !town.length) return { matches: [], notCovered: missing };

  // The town is written and covered, but that street isn't listed there: look
  // at what the town does have instead of the same street elsewhere.
  if (hits.length && town.length && !hits.some((p) => town.includes(p))) {
    hits = town.filter((p) => p.street === ALL_STREETS);
    if (!hits.length) hits = searchWithTypos(query, town);
    if (!hits.length) return { matches: [], notCovered: null };
  }

  // 2. Or only part of a street name was typed.
  if (!hits.length) {
    const part = query.replace(/\s\d+[a-z]?(?=\s)/g, "").replace(/\sl?\s?\d{4}(?=\s)/g, "").trim();
    if (part.length >= 4) hits = named.filter((p) => p.key.includes(part));
  }
  // 3. Or a village whose calendar is one for all streets.
  if (!hits.length) hits = places.filter((p) => p.street === ALL_STREETS && p.towns.some((name) => query.includes(name)));
  // 4. Or it was mistyped.
  if (!hits.length) hits = searchWithTypos(query, named);
  if (!hits.length) {
    const words = wordsOf(query).filter((w) => w.length >= 5 && !PLAIN_WORDS.has(w));
    hits = places.filter((p) => p.street === ALL_STREETS && p.towns.some((n) => words.some((w) => nearly(w, n.trim()))));
  }

  // Prefer the town written in the address ("Luxembourg" is also the country,
  // so another town name beats it), also when that is slightly mistyped.
  const score = (p) => {
    const rest = p.street === ALL_STREETS ? query : query.replace(p.key, " ");
    const names = p.towns;
    const written = names.filter((n) => rest.includes(n));
    if (written.some((n) => n !== norm(CITY))) return 3;
    const words = wordsOf(rest).filter((w) => w.length >= 5);
    if (p.commune !== CITY && names.some((n) => wordsOf(n).some((t) => t.length >= 5 && !PLAIN_WORDS.has(t) && words.some((w) => nearly(w, t))))) return 2;
    return written.length ? 1 : 0;
  };
  const scored = hits.map((p) => ({ p, s: score(p) }));
  const best = Math.max(0, ...scored.map((x) => x.s));
  hits = scored.filter((x) => x.s === best).map((x) => x.p);

  // A house number picks the right part of a street that has several rounds.
  const n = hits.length ? Number((/\s(\d{1,3})[a-z]?\s/.exec(query.replace(hits[0].key, " ")) || [])[1]) : NaN;
  if (n) hits = hits.filter((p) => !p.numbers || numberIn(n, p.numbers) || !hits.some((o) => o.key === p.key && o.commune === p.commune && numberIn(n, o.numbers)));

  return {
    matches: hits.sort((a, b) => a.commune.localeCompare(b.commune) || a.localite.localeCompare(b.localite) || a.street.localeCompare(b.street, undefined, { numeric: true }))
      .slice(0, 12).map(({ commune, localite, street, zone }) => (zone ? { commune, localite, street, zone } : { commune, localite, street })),
    notCovered: null
  };
}

// { "2027-01-07": "VB", … } for one listed place ({} if it isn't listed).
function scheduleFor(commune, localite, street) {
  const rows = open().prepare(`SELECT date_key, code FROM waste WHERE commune = ?
    AND ((localite = ? AND street = ?) OR (localite = '' AND street = '${ALL_STREETS}'))`).all(commune, localite, street);
  if (!open().prepare("SELECT 1 FROM waste WHERE commune = ? AND localite = ? AND street = ? LIMIT 1").get(commune, localite, street)) return {};
  const days = {};
  rows.forEach((r) => { (days[r.date_key] = days[r.date_key] || new Set()).add(r.code); });
  const out = {};
  Object.keys(days).sort().forEach((k) => { out[k] = [...days[k]].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)).join(""); });
  return out;
}

// Two household rounds on one street (different house numbers): noticeably more
// than the usual one household collection a week.
function isSplit(schedule) {
  const keys = Object.keys(schedule);
  if (!keys.length) return false;
  const weeks = (Date.parse(keys[keys.length - 1]) - Date.parse(keys[0])) / (7 * 86400000) + 1;
  return keys.filter((k) => schedule[k].includes("M")).length > weeks * 1.5;
}

function getLocation(houseDb) {
  return houseDb.prepare("SELECT commune, localite, street, split, zone FROM location WHERE id = 1").get() || null;
}

// One place's dates: the city's site for a city street, else the national file.
async function fetchSchedule(place) {
  if (!place.zone) return scheduleFor(place.commune, place.localite, place.street);
  const listed = open().prepare("SELECT 1 FROM city WHERE zone = ? AND street = ?").get(place.zone, place.street);
  return listed ? city.datesFor(place.zone) : {};
}

// Writes a place's dates into the house's own schedule. Dates from `from` on are
// replaced; earlier ones stay as history. Returns how many dates were written.
async function applySchedule(houseDb, place, from) {
  const all = await fetchSchedule(place);
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const start = from || (place.zone ? today : Object.keys(all).sort()[0]);
  const schedule = Object.fromEntries(Object.keys(all).filter((k) => k >= start).sort().map((k) => [k, all[k]]));
  const keys = Object.keys(schedule);
  if (!keys.length) return 0;
  houseDb.transaction(() => {
    houseDb.prepare("DELETE FROM schedule WHERE date_key >= ?").run(start);
    const insert = houseDb.prepare("INSERT OR REPLACE INTO schedule (date_key, codes) VALUES (?, ?)");
    keys.forEach((k) => insert.run(k, schedule[k]));
    houseDb.prepare("INSERT OR REPLACE INTO location (id, commune, localite, street, split, zone, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)")
      .run(place.commune, place.localite, place.street, isSplit(schedule) ? 1 : 0, place.zone || null, now.toISOString());
  })();
  return keys.length;
}

module.exports = { expandMapLink, refresh, ready, search, scheduleFor, applySchedule, getLocation, parse, norm, splitNumbers, numberIn };
