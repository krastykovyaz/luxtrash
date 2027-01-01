// Turn order when people join, leave and come back, and the reminders every
// house gets. Runs on throwaway databases; mail is caught, nothing is sent.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "bin-duty-turns-"));
process.env.BIN_DUTY_DATA_DIR = DATA;
process.env.SMTP_HOST = "stub"; process.env.SMTP_USER = "stub"; process.env.SMTP_PASS = "stub";
const sent = [];
require("nodemailer").createTransport = () => ({ sendMail: async (m) => { sent.push(m); } });
const { getDb } = require("../db");
const { personForWeek } = require("../rotation");
const turns = require("../turns");
const reminders = require("../reminders");
after(() => fs.rmSync(DATA, { recursive: true, force: true }));

const weeks = (db, from, n) => Array.from({ length: n }, (_, i) => personForWeek(new Date(from.getFullYear(), from.getMonth(), from.getDate() + 7 * i), turns.order(db)));
function house(slug, names) {
  const db = getDb(slug);
  names.forEach((n, i) => db.prepare("INSERT INTO roster (name, position, created_at) VALUES (?, ?, '2026-01-01')").run(n, i));
  return db;
}

test("joining puts someone at the end of the line, in any week", () => {
  for (let w = 0; w < 9; w++) {
    const now = new Date(2027, 0, 6 + 7 * w);
    const db = house(`join-${w}`, ["Akemi", "Alex", "Diana", "James"]);
    const before = weeks(db, now, 4);
    turns.add(db, "Bea", now);
    assert.deepEqual(weeks(db, now, 5), [...before, "Bea"]);
  }
});

test("leaving closes the gap and moves nobody else", () => {
  for (let w = 0; w < 9; w++) {
    const now = new Date(2027, 0, 6 + 7 * w);
    for (const gone of ["Akemi", "Alex", "Diana", "James"]) {
      const db = house(`leave-${w}-${gone.toLowerCase()}`, ["Akemi", "Alex", "Diana", "James"]);
      const before = weeks(db, now, 4);
      turns.remove(db, gone, now);
      assert.deepEqual(weeks(db, now, 3), before.filter((n) => n !== gone));
    }
  }
});

test("undo restores the order, the email reminder and the sign-in", () => {
  const now = new Date(2027, 1, 3);
  const db = house("undo", ["Akemi", "Alex", "Diana"]);
  db.prepare("INSERT INTO accounts (email, name, language, confirmed, created_at) VALUES ('alex@example.test', 'Alex', 'fr', 1, '2026-01-01')").run();
  const before = weeks(db, now, 3);
  const snap = turns.remove(db, "Alex", now);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM accounts").get().n, 0);
  assert.equal(turns.restore(db, snap, now), true);
  assert.deepEqual(weeks(db, now, 3), before);
  assert.equal(db.prepare("SELECT language FROM accounts WHERE name = 'Alex'").get().language, "fr");
  assert.equal(turns.restore(db, snap, now), false); // only once
});

test("the first start after the update keeps everyone's turn (it was alphabetical)", () => {
  const Database = require("better-sqlite3");
  const db = house("older", ["Zheng", "alex", "Diana"]);
  db.pragma("user_version = 0");
  const file = db.name;
  db.close();
  delete require.cache[require.resolve("../db")];
  const again = require("../db").getDb("older");
  assert.equal(again.name, file);
  assert.deepEqual(turns.order(again), ["alex", "Diana", "Zheng"]);
  assert.ok(Database);
});

const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

test("every house is reminded about its own calendar, and skipped or finished bins stay quiet", async () => {
  const now = new Date(); now.setHours(21, 0, 0, 0);
  const tomorrow = key(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  const make = (slug, schedule) => {
    const db = house(slug, ["Ana", "Ben"]);
    db.prepare("INSERT INTO accounts (email, name, language, confirmed, created_at) VALUES (?, 'Ana', 'en', 1, '2026-01-01')").run(`${slug}@example.test`);
    return { slug, db, language: "en", schedule };
  };
  const due = make("due", { [tomorrow]: "V" }), idle = make("idle", {}), skipped = make("skipped", { [tomorrow]: "P" });
  require("../tasks").skipTask(skipped.db, tomorrow, ["Ana", "Ben"], "Ana", skipped.schedule);
  const broken = { slug: "broken", db: { prepare() { throw new Error("bad file"); } }, language: "en", schedule: {} };
  const all = [broken, due, idle, skipped];

  const daily = await reminders.runDaily(all, now);
  assert.equal(daily.mail, 1);
  assert.equal(daily.errors, 1); // the broken house didn't stop the others
  assert.deepEqual(sent.map((m) => m.to), ["due@example.test"]);
  assert.match(sent[0].subject, /Glass/); // from that house's calendar, not the original one's

  assert.equal((await reminders.runOutFollowUp(all, now)).mail, 1);
  assert.equal((await reminders.runOutFollowUp(all, now)).mail, 1);
  assert.equal((await reminders.runOutFollowUp(all, now)).mail, 0); // twice at most
  assert.equal((await reminders.runWeekAhead(all, now)).mail, 2);   // not the house with no dates
});
