// The collection schedule: every day must follow the regular weekly pattern
// unless it is one of the documented holiday shifts, so a typo can't slip in.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { SCHEDULE, codesFor, personForWeek } = require("../rotation");

const pad = (n) => String(n).padStart(2, "0");
const key = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;

// Monday household, every second Tuesday Valorlux (from 8 Sep 2026), Thursday glass + bio, Friday paper.
function regular(d) {
  const dow = d.getDay();
  if (dow === 1) return "M";
  if (dow === 4) return "VB";
  if (dow === 5) return "P";
  if (dow === 2 && Math.round((d - new Date(2026, 8, 8)) / 86400000) % 14 === 0) return "E";
  return null;
}

// Public holidays that displaced a collection, as published by the City of Luxembourg:
// the holiday itself is marked HOLIDAY and the collection moves to the day shown.
const HOLIDAYS = ["2026-11-01", "2026-12-25", "2027-01-01", "2027-03-29"];
const SHIFTED = { "2026-12-26": "P", "2027-01-02": "P", "2027-03-30": "M" };

test("the schedule covers 1 September 2026 to 31 March 2027, month by month", () => {
  assert.deepEqual(Object.keys(SCHEDULE), ["2026-09", "2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03"]);
});

test("every day follows the weekly pattern, except the documented holiday shifts", () => {
  const problems = [];
  for (let d = new Date(2026, 8, 1); d <= new Date(2027, 2, 31); d.setDate(d.getDate() + 1)) {
    const iso = `${key(d)}-${pad(d.getDate())}`;
    const got = codesFor(d);
    const want = HOLIDAYS.includes(iso) ? "HOLIDAY" : SHIFTED[iso] || regular(d);
    if ((got || null) !== (want || null)) problems.push(`${iso}: expected ${want}, schedule has ${got}`);
  }
  assert.deepEqual(problems, []);
});

test("the two Christmas-week collections that were missing are there", () => {
  assert.equal(codesFor(new Date(2026, 11, 26)), "P");
  assert.equal(codesFor(new Date(2026, 11, 29)), "E");
});

test("the duty rotation carries on across the new year", () => {
  const roster = ["Akemi", "Alex", "Diana", "James", "Wenxuan", "Zheng Lin"];
  const weeks = [new Date(2026, 11, 28), new Date(2027, 0, 4), new Date(2027, 0, 11)].map((d) => personForWeek(d, roster));
  assert.equal(new Set(weeks).size, 3);                                            // three different people
  assert.equal(roster.indexOf(weeks[1]), (roster.indexOf(weeks[0]) + 1) % roster.length); // each week the next name
});
