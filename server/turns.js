// Whose turn it is, and keeping that fair when people join or leave.
//
// personForWeek() (rotation.js) takes the roster in turn order and picks one
// by counting weeks, so changing the list's length would move everybody. To
// keep the running cycle, the order is rewritten whenever someone joins or
// leaves: this week's person stays, everyone else keeps their place behind
// them, and a new person goes to the end of the line.
const { weekIndex } = require("./rotation");

function order(db) {
  return db.prepare("SELECT name FROM roster ORDER BY position ASC, name COLLATE NOCASE ASC").all().map((r) => r.name);
}

const mod = (a, n) => ((a % n) + n) % n;

// The roster as a queue starting with this week's person.
function queue(names, now) {
  if (!names.length) return [];
  const start = mod(weekIndex(now), names.length);
  return names.slice(start).concat(names.slice(0, start));
}

function save(db, line, now) {
  const start = mod(weekIndex(now), line.length || 1);
  const set = db.prepare("UPDATE roster SET position = ? WHERE name = ?");
  line.forEach((name, i) => set.run(mod(start + i, line.length), name));
}

function add(db, name, now = new Date(), createdAt) {
  db.transaction(() => {
    const line = queue(order(db), now);
    db.prepare("INSERT INTO roster (name, position, created_at) VALUES (?, ?, ?)").run(name, line.length, createdAt || now.toISOString());
    save(db, line.concat(name), now);
  })();
}

// Removes someone with their email reminders and sign-ins. What is returned
// is enough for restore() to put everything back.
function remove(db, name, now = new Date()) {
  const names = order(db);
  const snapshot = {
    names,
    person: db.prepare("SELECT * FROM roster WHERE name = ?").get(name),
    accounts: db.prepare("SELECT * FROM accounts WHERE name = ?").all(name),
    sessions: db.prepare("SELECT * FROM auth_sessions WHERE name = ?").all(name)
  };
  db.transaction(() => {
    const line = queue(names, now).filter((n) => n !== name);
    db.prepare("DELETE FROM roster WHERE name = ?").run(name);
    db.prepare("DELETE FROM accounts WHERE name = ?").run(name);
    db.prepare("DELETE FROM auth_sessions WHERE name = ?").run(name);
    db.prepare("DELETE FROM auth_codes WHERE name = ?").run(name);
    save(db, line, now);
  })();
  return snapshot;
}

function restore(db, snapshot, now = new Date()) {
  const { person, names } = snapshot;
  if (!person || order(db).includes(person.name)) return false;
  const insertAll = (table, rows) => rows.forEach((row) => {
    const cols = Object.keys(row);
    db.prepare(`INSERT OR IGNORE INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
  });
  db.transaction(() => {
    const rest = order(db);
    insertAll("roster", [person]);
    insertAll("accounts", snapshot.accounts);
    insertAll("auth_sessions", snapshot.sessions);
    const unchanged = rest.length === names.length - 1 && rest.every((n) => names.includes(n));
    // Nobody else came or went: exactly the old order. Otherwise the end of the line.
    if (unchanged) names.forEach((n, i) => db.prepare("UPDATE roster SET position = ? WHERE name = ?").run(i, n));
    else save(db, queue(rest, now).concat(person.name), now);
  })();
  return true;
}

module.exports = { order, add, remove, restore };
