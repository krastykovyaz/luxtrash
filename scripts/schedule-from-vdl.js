#!/usr/bin/env node
// Prints the schedule lines for server/rotation.js for some months, taken from
// the City of Luxembourg's own published calendar (an iCal feed per street zone).
//
//   node scripts/schedule-from-vdl.js 2027 4 6      # April–June 2027
//
// What it does, so the numbers can be trusted:
//  - reads the feed for each of the nine Beggen zones and stops if they disagree
//    (they share one schedule; a difference means the city split the zone);
//  - prints the lines to paste into SCHEDULE in server/rotation.js;
//  - lists every date that departs from the regular weekly pattern (Monday
//    household, every second Tuesday Valorlux, Thursday glass + bio, Friday paper):
//    those are holiday shifts. Where a regular collection day is a public holiday
//    and nothing is collected, set that day to "HOLIDAY" by hand (as Dec 25 and
//    Jan 1 are); a day collected on another date just appears there.
//  - months that already exist in rotation.js are compared and any difference is shown.
// Nothing is written to any file.

const ZONES = [80, 136, 253, 261, 269, 270, 275, 288, 300];
const BASE = "https://www.vdl.lu/fr/vivre/domicile-au-quotidien/collecter-et-trier-ses-dechets/calendrier-des-collectes";
const CODE = { "Déchets résiduels": "M", "Emballages Valorlux": "E", "Papier/Carton": "P", "Verre": "V", "Déchets alimentaires": "B" };
const ORDER = "MEPVB";

async function feed(zone, year) {
  const res = await fetch(`${BASE}/${zone}/all/ical.ics?year=${year}`, { headers: { "user-agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`zone ${zone}: HTTP ${res.status}`);
  const months = {};
  (await res.text()).split("BEGIN:VEVENT").slice(1).forEach((block) => {
    const date = (block.match(/DTSTART[^:]*:(\d{8})/) || [])[1];
    const summary = ((block.match(/SUMMARY:(.*)/) || [])[1] || "").trim();
    if (!date) return;
    const code = CODE[summary];
    if (!code) throw new Error(`unknown collection type "${summary}" on ${date} — update CODE`);
    const key = `${date.slice(0, 4)}-${date.slice(4, 6)}`, day = Number(date.slice(6));
    months[key] = months[key] || {};
    months[key][day] = ((months[key][day] || "") + code).split("").sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)).join("");
  });
  return months;
}

// The regular weekly pattern; the Valorlux weeks are every second Tuesday from 8 Sep 2026.
function regular(date) {
  const dow = date.getDay();
  if (dow === 1) return "M";
  if (dow === 4) return "VB";
  if (dow === 5) return "P";
  if (dow === 2 && Math.round((date - new Date(2026, 8, 8)) / 86400000) % 14 === 0) return "E";
  return "";
}

(async () => {
  const [year, first, last] = process.argv.slice(2).map(Number);
  if (!year || !first || !last) { console.error("usage: node scripts/schedule-from-vdl.js <year> <first-month> <last-month>"); process.exit(1); }

  const feeds = [];
  for (const z of ZONES) feeds.push(await feed(z, year));
  const same = new Set(feeds.map((f) => JSON.stringify(f)));
  if (same.size !== 1) { console.error(`STOP: the ${ZONES.length} Beggen zones no longer share one schedule (${same.size} variants). Check the city's calendar.`); process.exit(2); }
  const months = feeds[0];

  let existing = {};
  try { existing = require("../server/rotation").SCHEDULE; } catch (e) {}

  const lines = [], shifts = [];
  for (let m = first; m <= last; m++) {
    const key = `${year}-${String(m).padStart(2, "0")}`, days = months[key] || {};
    if (!Object.keys(days).length) { console.error(`No collections published for ${key}.`); process.exit(3); }
    lines.push(`  "${key}": { ${Object.keys(days).map(Number).sort((a, b) => a - b).map((d) => `${d}: "${days[d]}"`).join(", ")} }`);
    for (let d = 1; d <= new Date(year, m, 0).getDate(); d++) {
      const date = new Date(year, m - 1, d), got = days[d] || "", want = regular(date);
      if (got !== want) shifts.push(`${key}-${String(d).padStart(2, "0")} (${"SunMonTueWedThuFriSat".slice(date.getDay() * 3, date.getDay() * 3 + 3)}): usual ${want || "nothing"}, city has ${got || "nothing"}`);
    }
    if (existing[key]) {
      const a = existing[key];
      Object.keys({ ...a, ...days }).forEach((d) => { if (a[d] !== days[d] && a[d] !== "HOLIDAY") console.error(`  note: ${key}-${d} is "${a[d] || "-"}" in rotation.js but the city has "${days[d] || "-"}"`); });
    }
  }
  console.log(lines.join(",\n"));
  console.error(`\nAll ${ZONES.length} zones agree. Departures from the weekly pattern (holiday shifts — review them):`);
  console.error(shifts.length ? shifts.map((s) => "  " + s).join("\n") : "  none");
})().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
