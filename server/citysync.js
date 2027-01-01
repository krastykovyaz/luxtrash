// Nightly check of the City of Luxembourg's own calendar for the original
// house (rotation.js holds the hand-checked starting point). Shifted dates are
// picked up and new months appear by themselves. Only today and later change;
// if the city's site fails or answers with something odd, nothing changes.
const fs = require("fs");
const path = require("path");
const { DATA_DIR } = require("./db");
const { SCHEDULE, DEFAULT_FLAT_SCHEDULE } = require("./rotation");

const ZONE = Number(process.env.BIN_DUTY_CITY_ZONE || 270); // Rue de Beggen
const BASE = "https://www.vdl.lu/fr/vivre/domicile-au-quotidien/collecter-et-trier-ses-dechets/calendrier-des-collectes";
const CODE = { "Déchets résiduels": "M", "Emballages Valorlux": "E", "Papier/Carton": "P", "Verre": "V", "Déchets alimentaires": "B" };
const ORDER = "MEPVB";
const MIN_DAYS_PER_YEAR = 150; // a full year has about 200 collection days
const STORE = path.join(DATA_DIR, "city-schedule.json");

// The city's iCal file -> { "2027-01-07": "VB", … }
function parse(ics) {
  const days = {};
  String(ics).split("BEGIN:VEVENT").slice(1).forEach((block) => {
    const d = (/DTSTART[^:]*:(\d{4})(\d{2})(\d{2})/.exec(block) || []).slice(1);
    const summary = ((/SUMMARY:(.*)/.exec(block) || [])[1] || "").trim();
    if (d.length !== 3) return;
    const code = CODE[summary];
    if (!code) throw new Error(`unknown collection type "${summary}"`);
    const key = d.join("-");
    days[key] = [...new Set((days[key] || "") + code)].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)).join("");
  });
  return days;
}

async function request(suffix, testFile) {
  // Tests read saved files instead of calling the city's site.
  if (process.env.BIN_DUTY_CITY_DIR) return fs.readFileSync(path.join(process.env.BIN_DUTY_CITY_DIR, testFile), "utf8");
  const res = await fetch(BASE + suffix, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

const fetchFeed = (year, zone = ZONE) => request(`/${zone}/all/ical.ics?year=${year}`, `${zone}-${year}.ics`);

// Every street in the city's own picker: [{ zone: 22, street: "Avenue des Archiducs 1-23, 2-26" }, …]
async function fetchStreets() {
  const page = await request("", "streets.html");
  const select = (/<select[^>]*>[\s\S]*?<\/select>/.exec(page) || [""])[0];
  const text = (s) => s.replace(/<[^>]+>/g, "").replace(/&#0?39;|&rsquo;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  return [...select.matchAll(/<option[^>]*value="(\d+)"[^>]*>([\s\S]*?)<\/option>/g)].map((m) => ({ zone: Number(m[1]), street: text(m[2]) })).filter((s) => s.street);
}

// One street's dates from `from` on: this year's, and next year's once published.
async function datesFor(zone, now = new Date()) {
  const year = now.getFullYear();
  const days = parse(await fetchFeed(year, zone));
  if (Object.keys(days).length < 50) throw new Error(`zone ${zone}: only ${Object.keys(days).length} collection days`);
  try { Object.assign(days, parse(await fetchFeed(year + 1, zone))); } catch (e) { /* not published yet */ }
  return days;
}

// Puts one fetched range into the live schedule; returns the dates that changed.
function overlay({ from, to, days }) {
  const changed = [];
  const [y, m, d] = from.split("-").map(Number);
  for (let date = new Date(y, m - 1, d); ; date.setDate(date.getDate() + 1)) {
    const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
    const key = `${month}-${String(date.getDate()).padStart(2, "0")}`;
    if (key > to) break;
    const old = DEFAULT_FLAT_SCHEDULE[key] || null;
    // A day marked as a public holiday stays marked unless the city collects on it.
    const next = days[key] || (old === "HOLIDAY" ? "HOLIDAY" : null);
    if (next === old) continue;
    changed.push(`${key}: ${old || "-"} -> ${next || "-"}`);
    if (next) {
      DEFAULT_FLAT_SCHEDULE[key] = next;
      (SCHEDULE[month] = SCHEDULE[month] || {})[date.getDate()] = next;
    } else {
      delete DEFAULT_FLAT_SCHEDULE[key];
      if (SCHEDULE[month]) delete SCHEDULE[month][date.getDate()];
    }
  }
  return changed;
}

function readStore() {
  try { return JSON.parse(fs.readFileSync(STORE, "utf8")); } catch (e) { return {}; }
}

// What the last successful check found, applied again after a restart.
function restore() {
  Object.values(readStore()).forEach(overlay);
}

async function sync({ now = new Date(), getFeed = fetchFeed } = {}) {
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const store = readStore();
  const changed = [];
  // This year, and next year once the city has published it.
  for (const year of [now.getFullYear(), now.getFullYear() + 1]) {
    try {
      const days = parse(await getFeed(year));
      const own = Object.keys(days).filter((k) => k.startsWith(`${year}-`));
      if (own.length < MIN_DAYS_PER_YEAR) throw new Error(`only ${own.length} collection days`);
      const from = today > `${year}-01-01` ? today : `${year}-01-01`;
      const range = { from, to: `${year}-12-31`, days: Object.fromEntries(own.filter((k) => k >= from).map((k) => [k, days[k]])) };
      changed.push(...overlay(range));
      store[year] = range;
    } catch (err) {
      console.warn(`City calendar ${year} not updated: ${err.message}`);
    }
  }
  Object.keys(store).forEach((y) => { if (Number(y) < now.getFullYear()) delete store[y]; });
  fs.writeFileSync(STORE, JSON.stringify(store));
  return changed;
}

module.exports = { parse, sync, restore, fetchStreets, datesFor };
