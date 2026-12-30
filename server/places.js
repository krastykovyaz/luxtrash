// Collection calendars by address, for houses built in the app. Source: the
// national open-data file (Administration de l'environnement, CC0), updated
// daily with the next three months for each participating commune and street:
// https://data.public.lu/fr/datasets/waste-municipal-waste-collection-calendars-dechets-calendriers-municipaux-de-collecte-des-dechets/
// The original house keeps its own hand-checked calendar (rotation.js).
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");
const { DATA_DIR } = require("./db");

const DATASET_API = "https://data.public.lu/api/1/datasets/waste-municipal-waste-collection-calendars-dechets-calendriers-municipaux-de-collecte-des-dechets/";
const CODE = { "Déchets ménagers en mélange": "M", "Valorlux": "E", "Papier/Carton": "P", "Verre": "V", "Biodéchets": "B" };
const ORDER = "MEPVB";
const ALL_STREETS = "Toutes les rues";
const MAX_AGE_MS = 12 * 60 * 60 * 1000;
const MIN_ROWS = Number(process.env.BIN_DUTY_MIN_CSV_ROWS || 10000); // a truncated download must not replace a good one

let db = null;
let loading = null;

function open() {
  if (db) return db;
  db = new Database(path.join(DATA_DIR, "places.sqlite"));
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS waste (commune TEXT, localite TEXT, street TEXT, date_key TEXT, code TEXT);
    CREATE INDEX IF NOT EXISTS waste_place ON waste (commune, localite, street);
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

// "31/12/2026";"Biodéchets";"Bech";"Blumenthal";"Dikkrecherstrooss"
function parse(text) {
  const out = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (!/^"Date";"Type de collecte";"Commune";"Localité";"Rue"/.test(lines[0])) throw new Error("the calendar file changed its columns");
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const [date, type, commune, localite, street] = lines[i].slice(1, -1).split('";"').map((v) => v.replace(/""/g, '"'));
    const code = CODE[type], d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date || "");
    if (code && d && street) out.push([commune, localite, street, `${d[3]}-${d[2]}-${d[1]}`, code]);
  }
  return out;
}

// Loads the file if what we have is older than MAX_AGE_MS. If a refresh fails
// and there is older data, that keeps being used.
function refresh(force) {
  const d = open();
  const at = Number((d.prepare("SELECT value FROM meta WHERE key = 'fetched_at'").get() || {}).value || 0);
  if (!force && Date.now() - at < MAX_AGE_MS) return Promise.resolve();
  if (!loading) {
    loading = download().then((text) => {
      const rows = parse(text);
      if (rows.length < MIN_ROWS) throw new Error(`calendar file looks incomplete (${rows.length} rows)`);
      const insert = d.prepare("INSERT INTO waste VALUES (?, ?, ?, ?, ?)");
      d.transaction(() => {
        d.exec("DELETE FROM waste");
        rows.forEach((r) => insert.run(...r));
        d.prepare("INSERT OR REPLACE INTO meta VALUES ('fetched_at', ?)").run(String(Date.now()));
      })();
    }).catch((err) => {
      if (!at) throw err;
      console.error("Calendar refresh failed, keeping the older copy:", err.message);
    }).finally(() => { loading = null; });
  }
  return loading;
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

function search(text) {
  const query = norm(readPasted(text));
  if (query.trim().length < 3) return [];
  const places = open().prepare("SELECT DISTINCT commune, localite, street FROM waste").all();
  const named = places.filter((p) => p.street !== ALL_STREETS);

  // 1. A listed street appears in the text; the longest name wins ("rue de la gare" over "rue").
  let hits = named.filter((p) => query.includes(norm(p.street)));
  hits = hits.filter((p) => !hits.some((o) => o !== p && norm(o.street) !== norm(p.street) && norm(o.street).includes(norm(p.street))));

  // 2. Or only part of a street name was typed.
  if (!hits.length) {
    const part = query.replace(/\s\d+[a-z]?(?=\s)/g, "").replace(/\sl?\s?\d{4}(?=\s)/g, "").trim();
    if (part.length >= 4) hits = named.filter((p) => norm(p.street).includes(part));
  }
  // 3. Or a village whose calendar is one for all streets.
  const wholeVillage = places.filter((p) => p.street === ALL_STREETS && query.includes(norm(p.localite)));
  if (!hits.length) hits = wholeVillage;

  // Prefer the town written in the address ("Luxembourg" is also the country,
  // so another town name beats it).
  const score = (p) => {
    const rest = p.street === ALL_STREETS ? query : query.replace(norm(p.street), " ");
    const names = [norm(p.localite), norm(p.commune)].filter((n) => rest.includes(n));
    return names.some((n) => n !== " luxembourg ") ? 2 : names.length ? 1 : 0;
  };
  const best = Math.max(0, ...hits.map(score));
  return hits.filter((p) => score(p) === best)
    .sort((a, b) => a.commune.localeCompare(b.commune) || a.localite.localeCompare(b.localite) || a.street.localeCompare(b.street))
    .slice(0, 12);
}

// { "2027-01-07": "VB", … } for one listed place ({} if it isn't listed).
function scheduleFor(commune, localite, street) {
  const rows = open().prepare("SELECT date_key, code FROM waste WHERE commune = ? AND localite = ? AND street = ?").all(commune, localite, street);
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
  return houseDb.prepare("SELECT commune, localite, street, split FROM location WHERE id = 1").get() || null;
}

// Writes a place's dates into the house's own schedule. Dates from `from` on are
// replaced; earlier ones stay as history. Returns how many dates were written.
function applySchedule(houseDb, place, from) {
  const schedule = scheduleFor(place.commune, place.localite, place.street);
  const keys = Object.keys(schedule);
  if (!keys.length) return 0;
  houseDb.transaction(() => {
    houseDb.prepare("DELETE FROM schedule WHERE date_key >= ?").run(from || keys[0]);
    const insert = houseDb.prepare("INSERT OR REPLACE INTO schedule (date_key, codes) VALUES (?, ?)");
    keys.forEach((k) => insert.run(k, schedule[k]));
    houseDb.prepare("INSERT OR REPLACE INTO location (id, commune, localite, street, split, updated_at) VALUES (1, ?, ?, ?, ?, ?)")
      .run(place.commune, place.localite, place.street, isSplit(schedule) ? 1 : 0, new Date().toISOString());
  })();
  return keys.length;
}

module.exports = { expandMapLink, refresh, search, scheduleFor, applySchedule, getLocation, parse, norm };
