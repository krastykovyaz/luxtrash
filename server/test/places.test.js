// Calendar-by-address: reading the national file, matching a pasted address,
// and the routes, against a small stand-in file and a real server.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "bin-duty-places-"));
const CSV = path.join(DATA, "waste.csv");
const PORT = 3800 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;

const pad = (n) => String(n).padStart(2, "0");
function day(offset) { const d = new Date(); d.setDate(d.getDate() + offset); return d; }
const eu = (d) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const row = (offset, type, commune, localite, street) => [eu(day(offset)), type, commune, localite, street].map((v) => `"${v}"`).join(";");

const FILE = ['\uFEFF"Date";"Type de collecte";"Commune";"Localité";"Rue"',
  row(1, "Verre", "Luxembourg", "Luxembourg", "Rue de Test"),
  row(1, "Biodéchets", "Luxembourg", "Luxembourg", "Rue de Test"),
  row(2, "Papier/Carton", "Luxembourg", "Luxembourg", "Rue de Test"),
  row(2, "Arbres de Noël", "Luxembourg", "Luxembourg", "Rue de Test"),      // not a bin day
  row(3, "Valorlux", "Esch-sur-Alzette", "Esch-sur-Alzette", "Rue de Test"), // same street name, other town
  row(4, "Déchets ménagers en mélange", "Bech", "Smallville", "Toutes les rues"),
  row(5, "Valorlux", "Bech", "", "Toutes les rues").replace('""', ""),            // for the whole commune: counts in Smallville too
  row(6, "Verre", "Ettelbruck", "", "Toutes les rues").replace('""', ""),         // one calendar for the whole commune
].join("\r\n");

// The city's own site: a street picker and one iCal file per street.
const CITY = path.join(DATA, "city");
const CITY_PAGE = `<select id="streets"><option value="1">Rue de l&#039;Essai 1-9, 2-8</option><option value="2">Rue de l&#039;Essai 11-fin, 10-fin</option></select>`;
const ics = (from, days) => Array.from({ length: days }, (_, i) => `BEGIN:VEVENT\nDTSTART;VALUE=DATE:${iso(day(from + i)).replace(/-/g, "")}\nSUMMARY:Verre\nEND:VEVENT`).join("\n");

let server, original, house;
async function call(method, url, json) {
  const res = await fetch(BASE + url, { method, headers: json ? { "content-type": "application/json" } : {}, body: json ? JSON.stringify(json) : undefined });
  return { status: res.status, data: await res.json().catch(() => null) };
}

before(async () => {
  fs.writeFileSync(CSV, FILE);
  fs.mkdirSync(CITY); // empty: as if the city's site were down
  server = spawn(process.execPath, [path.join(__dirname, "..", "index.js")], {
    env: { ...process.env, BIN_DUTY_NO_STARTUP_REFRESH: "1", PORT: String(PORT), BIN_DUTY_DATA_DIR: DATA, BIN_DUTY_WASTE_CSV: CSV, BIN_DUTY_MIN_CSV_ROWS: "1", BIN_DUTY_CITY_DIR: CITY, BIN_DUTY_MIN_CITY_STREETS: "1", SMTP_HOST: "" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  original = await new Promise((resolve, reject) => {
    let out = "";
    server.stdout.on("data", (b) => { out += b; const m = out.match(/invite link: \/\?h=([a-z0-9-]+)/); if (m && out.includes("listening")) resolve(m[1]); });
    setTimeout(() => reject(new Error("server didn't start\n" + out)), 10000);
  });
  house = (await call("POST", "/api/houses", { name: "Elsewhere", language: "en" })).data.slug;
});
after(() => { if (server) server.kill(); fs.rmSync(DATA, { recursive: true, force: true }); });

const search = async (q) => (await call("GET", `/api/location/search?h=${house}&q=${encodeURIComponent(q)}`)).data.matches;

test("a pasted address or map link finds the street, using the town to tell twins apart", async () => {
  assert.deepEqual((await search("12 rue de test, L-1234 Luxembourg")).map((p) => p.commune), ["Luxembourg"]);
  assert.deepEqual((await search("https://www.google.com/maps/place/3+Rue+de+Test,+Esch-sur-Alzette/")).map((p) => p.commune), ["Esch-sur-Alzette"]);
  assert.equal((await search("rue de test")).length, 2);
  assert.equal((await search("4 Main Road, Smallville"))[0].street, "Toutes les rues");
  assert.equal((await search("nowhere at all")).length, 0);
});

const searchAll = async (q) => (await call("GET", `/api/location/search?h=${house}&q=${encodeURIComponent(q)}`)).data;

test("typos are forgiven, whole-commune calendars are found, and an uncovered town is named", async () => {
  assert.equal((await search("rue de tset, Esch-sur-Alzette")).length, 0);     // two letters swapped in a short word: no guess
  assert.deepEqual((await search("3 rue de la gare, 9044 Ettelbruck")).map((p) => p.commune), ["Ettelbruck"]);
  assert.deepEqual((await search("rue du moulin, Etelbruck")).map((p) => p.commune), ["Ettelbruck"]);
  assert.deepEqual(await searchAll("24 rue de test, Strassen"), { matches: [], notCovered: "Strassen" });
  assert.deepEqual(await searchAll("1 rue x, Belvaux, Luxembourg"), { matches: [], notCovered: "Belvaux" });
});

test("dates given for the whole commune are included for its villages", async () => {
  const other = (await call("POST", "/api/houses", { name: "Village", language: "en" })).data.slug;
  assert.equal((await call("PUT", `/api/location?h=${other}`, { commune: "Bech", localite: "Smallville", street: "Toutes les rues" })).status, 200);
  const months = (await call("GET", `/api/schedule?h=${other}`)).data;
  assert.deepEqual(Object.values(months).flatMap((m) => Object.values(m)).sort(), ["E", "M"]);
  assert.equal((await call("PUT", `/api/location?h=${other}`, { commune: "Ettelbruck", localite: "", street: "Toutes les rues" })).status, 200);
});

test("choosing a street fills the house's calendar with bin days only", async () => {
  const r = await call("PUT", `/api/location?h=${house}`, { commune: "Luxembourg", localite: "Luxembourg", street: "Rue de Test" });
  assert.equal(r.status, 200);
  assert.equal(r.data.location.street, "Rue de Test");
  const months = (await call("GET", `/api/schedule?h=${house}`)).data;
  const flat = {};
  for (const [m, days] of Object.entries(months)) for (const [d, c] of Object.entries(days)) flat[`${m}-${pad(d)}`] = c;
  assert.deepEqual(flat, { [iso(day(1))]: "VB", [iso(day(2))]: "P" });
  const current = (await call("GET", `/api/tasks/current?h=${house}`)).data;
  assert.ok(current === null || current.date_key === iso(day(1)));
});

test("an unlisted street is refused, and the original house's calendar can't be replaced", async () => {
  assert.equal((await call("PUT", `/api/location?h=${house}`, { commune: "Luxembourg", localite: "Luxembourg", street: "Rue Nulle" })).status, 404);
  assert.equal((await call("PUT", `/api/location?h=${original}`, { commune: "Luxembourg", localite: "Luxembourg", street: "Rue de Test" })).status, 403);
  assert.equal((await call("GET", `/api/location?h=${original}`)).data.editable, false);
});

test("city streets come from the city's site, by house number, and survive either source failing", async () => {
  const dir = fs.mkdtempSync(path.join(DATA, "two-"));
  process.env.BIN_DUTY_DATA_DIR = dir;
  Object.assign(process.env, { BIN_DUTY_WASTE_CSV: path.join(dir, "missing.csv"), BIN_DUTY_CITY_DIR: CITY, BIN_DUTY_MIN_CSV_ROWS: "1", BIN_DUTY_MIN_CITY_STREETS: "1" });
  fs.writeFileSync(path.join(CITY, "streets.html"), CITY_PAGE);
  const places = require("../places");
  assert.equal(await places.ready(), true); // the national file is down, the city's list is enough
  assert.deepEqual(places.search("4 rue de l'essai, Luxembourg").matches.map((p) => p.zone), [1]);
  assert.deepEqual(places.search("27 rue de l'essai, Luxembourg").matches.map((p) => p.zone), [2]);
  assert.equal(places.search("rue de l'essai").matches.length, 2);
  assert.equal(places.search("3 rue de l'esai").matches.length, 0); // five letters at least for a typo
  const db = require("../db").getDb("city-house");
  const place = places.search("4 rue de l'essai").matches[0];
  await assert.rejects(places.applySchedule(db, place)); // the city's site is down: nothing is written
  assert.equal(places.getLocation(db), null);
  fs.writeFileSync(path.join(CITY, `1-${new Date().getFullYear()}.ics`), ics(-20, 80));
  assert.equal(await places.applySchedule(db, place), 60);
  assert.equal(places.getLocation(db).zone, 1);
  fs.rmSync(path.join(CITY, "streets.html"));
  await places.refresh(true); // now both are down
  assert.equal(places.search("4 rue de l'essai").matches.length, 1);
});

test("a Google Maps short link is expanded, and nothing but Google's short-link address is requested", async () => {
  const places = require("../places");
  const asked = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    asked.push([url, opts.redirect]);
    return { headers: { get: () => "https://www.google.com/maps/place/45+Avenue+de+la+Gare,+4130+Esch-sur-Alzette/@49.4,5.9,17z" } };
  };
  try {
    const long = await places.expandMapLink("Look: https://maps.app.goo.gl/AbC123xyz?g_st=ic");
    assert.match(long, /Avenue\+de\+la\+Gare/);
    assert.deepEqual(asked, [["https://maps.app.goo.gl/AbC123xyz?g_st=ic", "manual"]]);
    for (const other of ["http://127.0.0.1:22/x", "https://evil.example/maps.app.goo.gl/x", "https://maps.app.goo.gl.evil.example/x", "12 Rue de Test"]) {
      assert.equal(await places.expandMapLink(other), other);
    }
    assert.equal(asked.length, 1);
  } finally {
    global.fetch = realFetch;
  }
});
