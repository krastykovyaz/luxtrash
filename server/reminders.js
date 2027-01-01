// The scheduled reminders, for every house: the evening before a collection,
// the "still not out" follow-ups, and Sunday's "who's next week". One house's
// failure never stops the others. A house is { slug, db, language, schedule }
// with schedule as { "2027-01-07": "VB", … }.
const mailer = require("./mailer");
const push = require("./push");
const turns = require("./turns");
const { codesForFlat } = require("./rotation");
const { getCurrentTask, incrementOutReminderCount, isSkipped, dateKeyOf } = require("./tasks");

const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

// Is there anyone to tell?
function hasListeners(house) {
  return !!(house.db.prepare("SELECT 1 FROM accounts WHERE confirmed = 1 LIMIT 1").get() ||
    house.db.prepare("SELECT 1 FROM push_subscriptions LIMIT 1").get());
}

async function eachHouse(houses, label, send) {
  const total = { houses: 0, mail: 0, push: 0, errors: 0 };
  for (const house of houses) {
    try {
      if (!hasListeners(house)) continue;
      const result = await send(house, `/?h=${encodeURIComponent(house.slug)}`);
      if (!result) continue;
      total.houses++;
      total.mail += result.mail.sent;
      total.push += result.push.sent;
      const errors = [...result.mail.errors, ...result.push.errors];
      total.errors += errors.length;
      errors.forEach((e) => console.error(`${label}: one message failed: ${e.message}`));
    } catch (err) {
      total.errors++;
      console.error(`${label} failed for one house: ${err.message}`);
    }
  }
  console.log(`${label}: ${total.houses} house(s), ${total.mail} email(s), ${total.push} push(es)` + (total.errors ? `, ${total.errors} error(s)` : ""));
  return total;
}

// 18:00 — tomorrow's collection, unless it was skipped or there is none.
function runDaily(houses, now = new Date()) {
  const tomorrow = addDays(now, 1);
  return eachHouse(houses, "Reminder", async (house, url) => {
    const codesOf = (d) => codesForFlat(d, house.schedule);
    const codes = codesOf(tomorrow);
    if (!codes || codes === "HOLIDAY" || isSkipped(house.db, dateKeyOf(tomorrow))) return null;
    const roster = turns.order(house.db);
    return {
      mail: await mailer.sendDailyReminders(house.db, roster, house.slug, codesOf),
      push: await push.sendDailyReminderPush(house.db, roster, house.language, url, codesOf)
    };
  });
}

// 21:00 and 00:00 — still not out. getCurrentTask counts a collection as open
// from midnight the day before, but nobody has been told before 18:00.
function runOutFollowUp(houses, now = new Date()) {
  return eachHouse(houses, "Still-not-out reminder", async (house, url) => {
    const task = getCurrentTask(house.db, now, house.schedule);
    if (!task || task.out_at || task.out_reminder_count >= 2) return null;
    const [y, m, d] = task.date_key.split("-").map(Number);
    if (now < new Date(y, m - 1, d - 1, 18)) return null;
    incrementOutReminderCount(house.db, task.date_key, task.codes);
    return {
      mail: await mailer.sendOutFollowUp(house.db, turns.order(house.db), house.slug, task),
      push: await push.sendOutFollowUpPush(house.db, task, house.language, url)
    };
  });
}

// Sunday 18:00 — who is on next week, if anything is collected next week.
function runWeekAhead(houses, now = new Date()) {
  return eachHouse(houses, "Week-ahead notice", async (house, url) => {
    const due = [1, 2, 3, 4, 5, 6, 7].some((n) => (codesForFlat(addDays(now, n), house.schedule) || "HOLIDAY") !== "HOLIDAY");
    if (!due) return null;
    const roster = turns.order(house.db);
    return {
      mail: await mailer.sendWeekAheadNotices(house.db, roster, house.slug),
      push: await push.sendWeekAheadPush(house.db, roster, house.language, url)
    };
  });
}

module.exports = { runDaily, runOutFollowUp, runWeekAhead };
