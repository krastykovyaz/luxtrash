// The nightly city check: shifts are picked up, the past and holidays are kept,
// and a broken answer changes nothing.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.BIN_DUTY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bin-duty-city-"));
const citysync = require("../citysync");
const { SCHEDULE, codesFor } = require("../rotation");

const pad = (n) => String(n).padStart(2, "0");
// A year's feed that matches the hand-checked dates, plus the changes given.
function feed(year, changes = {}) {
  const days = {};
  for (let d = new Date(year, 0, 1); d.getFullYear() === year; d.setDate(d.getDate() + 1)) {
    const key = `${year}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const known = codesFor(d);
    const usual = { 1: "M", 4: "VB", 5: "P" }[d.getDay()];
    days[key] = SCHEDULE[key.slice(0, 7)] ? (known === "HOLIDAY" ? null : known) : usual;
  }
  Object.assign(days, changes);
  const names = { M: "Déchets résiduels", E: "Emballages Valorlux", P: "Papier/Carton", V: "Verre", B: "Déchets alimentaires" };
  return "BEGIN:VCALENDAR\n" + Object.entries(days).filter(([, c]) => c).flatMap(([k, c]) => [...c].map((x) =>
    `BEGIN:VEVENT\nDTSTART;VALUE=DATE:${k.replace(/-/g, "")}\nSUMMARY:${names[x]}\nEND:VEVENT`)).join("\n");
}
const now = new Date(2027, 0, 6);
const on = (m, d) => codesFor(new Date(2027, m - 1, d));

test("a shifted date and new months are picked up; the past and holidays stay", async () => {
  assert.equal(on(1, 7), "VB");
  const changes = { "2027-01-04": "P", "2027-01-07": null, "2027-01-09": "VB" };
  const changed = await citysync.sync({ now, getFeed: async (y) => feed(y, y === 2027 ? changes : {}) });
  assert.ok(changed.length > 3);
  assert.equal(on(1, 7), null);
  assert.equal(on(1, 9), "VB");
  assert.equal(on(1, 4), "M");          // before today: untouched
  assert.equal(on(3, 29), "HOLIDAY");
  assert.equal(on(6, 7), "M");          // a month that wasn't typed in
});

test("a broken or half-empty answer changes nothing", async () => {
  const before = JSON.stringify(SCHEDULE);
  await citysync.sync({ now, getFeed: async () => "<html>maintenance</html>" });
  await citysync.sync({ now, getFeed: async () => { throw new Error("offline"); } });
  assert.equal(JSON.stringify(SCHEDULE), before);
});

test("what was found is applied again after a restart", () => {
  delete require.cache[require.resolve("../rotation")];
  delete require.cache[require.resolve("../citysync")];
  const fresh = require("../rotation");
  assert.equal(fresh.codesFor(new Date(2027, 0, 9)), null);
  require("../citysync").restore();
  assert.equal(fresh.codesFor(new Date(2027, 0, 9)), "VB");
});
