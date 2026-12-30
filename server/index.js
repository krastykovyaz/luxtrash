// Force the house's timezone before anything else touches Date — the server
// itself may be provisioned anywhere (this one happened to be UTC+3), but
// every collection-day and task-window calculation assumes Luxembourg local
// time, same as the browser.
process.env.TZ = process.env.TZ || "Europe/Luxembourg";

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
// Always load the .env at the repo root, regardless of the process's cwd —
// relying on dotenv's cwd-relative default silently picks up the wrong file
// when a process manager (pm2, systemd) starts this from a different directory.
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const multer = require("multer");
const cron = require("node-cron");
const { getDb, DEFAULT_SLUG, destroyHouseDb, taskPhotoDir } = require("./db");
const houses = require("./houses");
const { checkPhoto } = require("./gemini");
const { sendDailyReminders, sendOutFollowUp, sendWeekAheadNotices, sendCheckResult, sendConfirmationEmail, sendLoginCodeEmail } = require("./mailer");
const auth = require("./auth");
const places = require("./places");
const citysync = require("./citysync");
citysync.restore();
const secret = require("./secret");
const push = require("./push");
const chat = require("./chat");
const { LANGS, t } = require("./i18n");
const { getCurrentTask, incrementOutReminderCount, confirmOut, confirmBack, skipTask, unskipTask, isSkipped, dateKeyOf } = require("./tasks");
const { SCHEDULE, DEFAULT_FLAT_SCHEDULE } = require("./rotation");
const coins = require("./coins");

// The original house's db, resolved once at startup — used unchanged by the
// background cron jobs at the bottom of this file (see the "Still open"
// note in the house-building mockup: scheduled digest emails stay scoped
// to this one house for now; interactive email actions work per-house).
const defaultDb = getDb(DEFAULT_SLUG);

// The original house now has to be opened the same way as any other one —
// a real invite link — instead of being what loads with no ?h= at all.
// This mints (once, ever — stable across restarts) a proper unguessable
// slug for it and logs it so it's recoverable from the server even if it's
// lost client-side.
const originalHouse = houses.ensureOriginalHouse("Bin Duty");
console.log(`Original house invite link: /?h=${originalHouse.slug}`);

const MAX_NAME_LENGTH = 40;
const VALID_LANGS = new Set(LANGS.map((l) => l.code));
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UNSAFE_NAME_CHARS = /[<>&"'`\x00-\x1F]/;

function currentRoster(db) {
  // Alphabetical (case-insensitive), not insertion order — so "one
  // house-mate a week, alphabetically" (what the UI actually says) stays
  // true no matter when someone was added to or removed from the roster.
  return db.prepare("SELECT name FROM roster ORDER BY name COLLATE NOCASE ASC").all().map((r) => r.name);
}

// Same order, with occupation — a separate route/shape from GET /api/roster
// so nothing that already expects a plain array of names breaks.
function currentRosterFull(db) {
  return db.prepare("SELECT name, occupation, created_at FROM roster ORDER BY name COLLATE NOCASE ASC").all();
}

// A custom house's schedule lives in its own `schedule` table (starts
// empty — see the "no collection dates yet" state in the app); the
// original house keeps using the hardcoded, real Luxembourg calendar in
// rotation.js, exactly as before multi-house existed.
function flatScheduleFor(house) {
  if (house.slug === DEFAULT_SLUG) return DEFAULT_FLAT_SCHEDULE;
  const rows = house.db.prepare("SELECT date_key, codes FROM schedule").all();
  const flat = {};
  rows.forEach((r) => { flat[r.date_key] = r.codes; });
  return flat;
}

// Links that go out in emails or link previews are built from this, never
// from the request's Host header (which the sender of the request controls).
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");
function publicOrigin(req) {
  return PUBLIC_URL || `${req.protocol}://${req.get("host")}`;
}

// Async route handlers: a rejected promise goes to the error handler at the
// bottom instead of becoming an unhandled rejection that stops the process.
function wrapAsync(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// Streams a stored file; a file that vanishes mid-read ends the response
// instead of throwing an unhandled stream error.
function sendFile(res, file) {
  fs.createReadStream(file)
    .on("error", () => { if (!res.headersSent) res.status(404); res.end(); })
    .pipe(res);
}

const app = express();
app.set("trust proxy", 1); // behind nginx — rate limiting needs the real client IP, not nginx's
// Content-Security-Policy: scripts only from this site (the page has no inline
// script or handlers), styles from here plus the page's own <style> and Google
// Fonts, pictures from here or the page's own blob:/data: previews. A stray
// uploaded file can then never run script even if it slipped through.
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      "default-src": ["'self'"],
      "script-src": ["'self'"],
      "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      "font-src": ["'self'", "https://fonts.gstatic.com"],
      "img-src": ["'self'", "data:", "blob:"],
      "connect-src": ["'self'"],
      "worker-src": ["'self'"],
      "manifest-src": ["'self'"],
      "object-src": ["'none'"],
      "base-uri": ["'self'"],
      "form-action": ["'self'"],
      "frame-ancestors": ["'none'"]
    }
  }
}));
app.use(express.json());

// Generous limits for a house of a handful of people, tight enough to stop
// a script from hammering the Gemini bill or the mail queue.
const checkLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });
const writeLimiter = rateLimit({ windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });
const mailLimiter = rateLimit({ windowMs: 60 * 1000, max: 5, standardHeaders: true, legacyHeaders: false });
const buildLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });
// Building houses: each one is a new database file, so a handful a day per address.
const createHouseLimiter = rateLimit({ windowMs: 24 * 60 * 60 * 1000, max: 8, standardHeaders: true, legacyHeaders: false });
// Every API call, reads included — far above what the app does (chat polls
// every 5 s), low enough to stop scripted scraping or table-filling.
// Looking is cheap and a whole house often shares one wifi address (every open
// chat polls every 5 s), so reads get a roomier allowance than writes.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, limit: (req) => (req.method === "GET" ? 900 : 240),
  standardHeaders: true, legacyHeaders: false
});
// Only lookups of houses that DON'T exist count — guessing invite codes.
const houseGuessLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => !res.locals.houseNotFound,
  message: { error: "Too many wrong house codes — wait a few minutes and try again.", code: "TOO_MANY_GUESSES" }
});
// Wrong sign-in codes per address (auth.js also caps them per name).
const codeGuessLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: "Too many wrong codes — try again later.", code: "AUTH_LOCKED" }
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }
});

// --- House resolution: every /api request (except building/looking up a
// house) carries its house as ?h=<slug> — no more implicit default. No
// slug at all means no house was specified (the client should never send
// this; it shows a "build or join" landing page instead of ever calling
// these routes with no house picked). An unknown slug is a 404. ---
function resolveHouse(req, res, next) {
  const raw = typeof req.query.h === "string" ? req.query.h.trim().toLowerCase() : "";
  if (!raw) {
    return res.status(400).json({ error: "No house specified — use your house's invite link.", code: "NO_HOUSE_SPECIFIED" });
  }
  const row = houses.getHouse(raw);
  if (!row) {
    res.locals.houseNotFound = true;
    return res.status(404).json({ error: "That house doesn't exist. Check the link or code.", code: "HOUSE_NOT_FOUND" });
  }
  // The original house's public slug still opens its original database —
  // req.house.slug stays the internal DEFAULT_SLUG sentinel so every other
  // "is this the original house" check in this file keeps working.
  // publicSlug is always the real, URL-usable slug (row.slug) — needed
  // anywhere a link back into this house gets built (e.g. the subscribe
  // confirmation email), since req.house.slug becomes the internal
  // DEFAULT_SLUG sentinel for the original house.
  if (row.is_original) {
    req.house = { slug: DEFAULT_SLUG, publicSlug: row.slug, db: defaultDb, name: row.name, city: row.city, language: row.language };
  } else {
    req.house = { slug: row.slug, publicSlug: row.slug, db: getDb(row.slug), name: row.name, city: row.city, language: row.language };
  }
  next();
}

// --- Build / look up a house (unscoped — these resolve which house to use,
// so they run before resolveHouse would even make sense) ---
app.use("/api", apiLimiter);

app.post("/api/houses", buildLimiter, createHouseLimiter, (req, res) => {
  const body = req.body || {};
  try {
    const { house, ownerToken } = houses.createHouse({ name: body.name, city: body.city, language: VALID_LANGS.has(body.language) ? body.language : "en" });
    // ownerToken is the builder's proof of ownership — returned only here,
    // once; the browser keeps it, and it's what DELETE below checks.
    res.status(201).json({ slug: house.slug, name: house.name, city: house.city, language: house.language, ownerToken });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Destroy a house — only whoever built it (holds its owner key) can. The
// original house never has an owner key, so it can never be destroyed here.
// Irreversible: the registry row and the house's whole database file go.
app.delete("/api/houses/:slug", buildLimiter, (req, res) => {
  const slug = req.params.slug.toLowerCase();
  const house = houses.getHouse(slug);
  if (!house) {
    return res.status(404).json({ error: "That house doesn't exist.", code: "HOUSE_NOT_FOUND" });
  }
  const token = req.body && req.body.ownerToken;
  if (!houses.isOwner(slug, token)) {
    return res.status(403).json({ error: "Only the person who built this house can destroy it.", code: "NOT_OWNER" });
  }
  try {
    houses.deleteHouse(slug);
    destroyHouseDb(slug);
    console.log(`House destroyed by its builder: ${slug}`);
    res.json({ ok: true });
  } catch (err) {
    console.error(`Destroying house ${slug} failed: ${err.message}`);
    res.status(500).json({ error: "Couldn't destroy that house — try again." });
  }
});

app.get("/api/houses/:slug", houseGuessLimiter, (req, res) => {
  const house = houses.getHouse(req.params.slug.toLowerCase());
  if (!house) {
    res.locals.houseNotFound = true;
    return res.status(404).json({ error: "That house doesn't exist. Check the link or code.", code: "HOUSE_NOT_FOUND" });
  }
  const db = house.is_original ? defaultDb : getDb(house.slug);
  const memberCount = db.prepare("SELECT COUNT(*) AS n FROM roster").get().n;
  res.json({ slug: house.slug, name: house.name, city: house.city, language: house.language, memberCount });
});

// Everything below operates on req.house, resolved from ?h=<slug>. Scoped
// to /api only — mounting this with no path would also run it for the
// static page/asset requests (GET / , /app.js, ...), where a bad ?h= on
// the page URL would hijack the whole page load into a raw JSON 404
// instead of letting index.html load and show its own "not found" state.
app.use("/api", houseGuessLimiter, resolveHouse);

// Who this request is signed in as (a name proven with an emailed code), or
// null. Only the few routes that act on behalf of a protected name look at it.
app.use("/api", (req, res, next) => {
  const token = req.get("x-auth-token");
  req.authName = token ? auth.sessionName(req.house.db, token) : null;
  next();
});

// A protected name (one with a confirmed email) can only be acted for by a
// device that signed in as it. Open names pass straight through.
function canActAs(req, name) {
  return !auth.isLocked(req.house.db, name) || req.authName === name;
}
function isHouseOwner(req) {
  return req.house.slug !== DEFAULT_SLUG && houses.isOwner(req.house.publicSlug, req.get("x-owner-token"));
}

function requireSignedIn(req, res, name) {
  if (!auth.isLocked(req.house.db, name) || req.authName === name) return true;
  res.status(401).json({ error: "Sign in as " + name + " with the emailed code first.", code: "AUTH_REQUIRED" });
  return false;
}

// --- Camera bin-check (Gemini) ---
// multer.memoryStorage() above means the photo only ever exists as an
// in-memory buffer for this one request — it's never written to disk or a
// database, and is discarded the moment the response is sent.
const SCAN_COINS_PER_DAY = 10;
const SCANS_PER_HOUSE_PER_DAY = 80;   // the Gemini quota is shared by every house
const scanCounts = new Map();         // "<day>|<house>" -> scans
function scanSigInput(r) {
  return `scan|${r.code}|${r.item || ""}|${r.why || ""}`;
}

app.post("/api/check", checkLimiter, (req, res) => {
  const day = new Date().toISOString().slice(0, 10);
  const countKey = `${day}|${req.house.slug}`;
  if ((scanCounts.get(countKey) || 0) >= SCANS_PER_HOUSE_PER_DAY) {
    return res.status(429).json({ error: "This house has used today's scans — try again tomorrow.", code: "GEMINI_BUSY" });
  }
  for (const k of scanCounts.keys()) if (!k.startsWith(day)) scanCounts.delete(k);
  scanCounts.set(countKey, (scanCounts.get(countKey) || 0) + 1);
  upload.single("photo")(req, res, async (err) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({ error: "That photo is too large (20MB max).", code: "TOO_LARGE" });
      }
      return res.status(400).json({ error: "Couldn't read that upload.", code: "UPLOAD_ERROR" });
    }
    if (!req.file) {
      return res.status(400).json({ error: "No photo uploaded." });
    }
    try {
      const result = await checkPhoto(req.file.buffer, req.file.mimetype);
      // "name" is who the browser is currently set as (a local-only, no-login
      // preference — see the "You" picker) — not sent, not credited, when
      // nobody's picked who they are.
      const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
      let unlocked = [];
      if (name && currentRoster(req.house.db).includes(name) && canActAs(req, name) &&
          coins.countToday(req.house.db, name, "scan") < SCAN_COINS_PER_DAY) {
        unlocked = coins.afterScan(req.house.db, name);
      }
      // Signed, so "email me this result" can only ever send what was really
      // returned here — not any text someone wants mailed from this server.
      res.json({ ...result, unlocked, sig: secret.sign(scanSigInput(result)) });
    } catch (checkErr) {
      console.error(
        `/api/check failed — mimetype: ${req.file.mimetype}, size: ${req.file.size} bytes, ` +
        `code: ${checkErr.code}, message: ${checkErr.message}` +
        (checkErr.detail ? `, detail: ${checkErr.detail}` : "")
      );
      const status = (checkErr.code === "NO_API_KEY" || checkErr.code === "GEMINI_BUSY") ? 503 : 502;
      res.status(status).json({ error: checkErr.message, code: checkErr.code || "UNKNOWN" });
    }
  });
});

// Emails a copy of one already-returned check result. Takes the result back
// from the client rather than re-running Gemini — this is just "send what
// you already showed me", not a second classification.
app.post("/api/check/email", mailLimiter, wrapAsync(async (req, res) => {
  const body = req.body || {};
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const lang = VALID_LANGS.has(body.lang) ? body.lang : "en";
  const item = typeof body.item === "string" ? body.item.slice(0, 200) : "";
  const code = body.code;
  const why = typeof body.why === "string" ? body.why.slice(0, 500) : "";

  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ error: "That doesn't look like a valid email address." });
  }
  if (!/^[MEPVBR]$/.test(code) || !why) {
    return res.status(400).json({ error: "Nothing to send yet — check a photo first." });
  }
  if (!secret.verify(scanSigInput({ code, item: body.item, why: body.why }), body.sig)) {
    return res.status(400).json({ error: "Only a result from a real scan can be emailed.", code: "BAD_SIGNATURE" });
  }
  try {
    await sendCheckResult(email, lang, { item, code, why });
    res.json({ ok: true });
  } catch (err) {
    const status = err.code === "NO_SMTP" ? 503 : 502;
    res.status(status).json({ error: err.message, code: err.code || "UNKNOWN" });
  }
}));

// --- Collection schedule — the original house's is the hardcoded, real
// Luxembourg calendar in rotation.js; a custom house's is whatever's in its
// own `schedule` table (starts empty). Served as the same nested
// {"YYYY-MM": {day: code}} shape either way, so the frontend doesn't need
// to know which kind of house it's looking at. ---
app.get("/api/schedule", (req, res) => {
  if (req.house.slug === DEFAULT_SLUG) {
    return res.json(SCHEDULE);
  }
  const rows = req.house.db.prepare("SELECT date_key, codes FROM schedule").all();
  const nested = {};
  rows.forEach((r) => {
    const [y, m, d] = r.date_key.split("-");
    const monthKey = `${y}-${m}`;
    if (!nested[monthKey]) nested[monthKey] = {};
    nested[monthKey][Number(d)] = r.codes;
  });
  res.json(nested);
});

// --- Where the house is: its collection dates come from that address. Only for
// houses built in the app; the original house has its own checked calendar. ---
app.get("/api/location", (req, res) => {
  const editable = req.house.slug !== DEFAULT_SLUG;
  res.json({ editable, location: editable ? places.getLocation(req.house.db) : null });
});

app.get("/api/location/search", writeLimiter, wrapAsync(async (req, res) => {
  if (req.house.slug === DEFAULT_SLUG) return res.status(403).json({ error: "This house already has its calendar." });
  try {
    await places.refresh();
  } catch (err) {
    console.error("Calendar download failed:", err.message);
    return res.status(503).json({ error: "The calendar source isn't answering — try again later." });
  }
  const q = typeof req.query.q === "string" ? req.query.q.slice(0, 2000) : "";
  res.json({ matches: places.search(await places.expandMapLink(q)) });
}));

app.put("/api/location", writeLimiter, wrapAsync(async (req, res) => {
  if (req.house.slug === DEFAULT_SLUG) return res.status(403).json({ error: "This house already has its calendar." });
  const body = req.body || {};
  const place = {};
  for (const k of ["commune", "localite", "street"]) {
    if (typeof body[k] !== "string" || !body[k] || body[k].length > 120) return res.status(400).json({ error: "Pick a street from the list." });
    place[k] = body[k];
  }
  try {
    await places.refresh();
  } catch (err) {
    return res.status(503).json({ error: "The calendar source isn't answering — try again later." });
  }
  const today = new Date();
  const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  // A new address replaces today's and later dates of the old one.
  if (!places.applySchedule(req.house.db, place, todayKey)) return res.status(404).json({ error: "No collection dates for that street." });
  res.json({ location: places.getLocation(req.house.db) });
}));

// --- Roster (housemates) ---
app.get("/api/roster", (req, res) => {
  res.json(currentRoster(req.house.db));
});

app.get("/api/roster/full", (req, res) => {
  res.json(currentRosterFull(req.house.db));
});

const MAX_OCCUPATION_LENGTH = 60;

app.patch("/api/roster/:name", writeLimiter, (req, res) => {
  const roster = currentRoster(req.house.db);
  if (!roster.includes(req.params.name)) {
    return res.status(404).json({ error: "That name isn't on the roster." });
  }
  if (!requireSignedIn(req, res, req.params.name)) return;
  const raw = req.body && req.body.occupation;
  const occupation = typeof raw === "string" ? raw.trim().slice(0, MAX_OCCUPATION_LENGTH) : "";
  if (occupation && UNSAFE_NAME_CHARS.test(occupation)) {
    return res.status(400).json({ error: "Occupation can't contain <, >, &, quotes, or control characters." });
  }
  req.house.db.prepare("UPDATE roster SET occupation = ? WHERE name = ?").run(occupation || null, req.params.name);
  res.json(currentRosterFull(req.house.db));
});

app.post("/api/roster", writeLimiter, (req, res) => {
  const raw = req.body && req.body.name;
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) {
    return res.status(400).json({ error: "Name can't be empty." });
  }
  if (name.length > MAX_NAME_LENGTH) {
    return res.status(400).json({ error: `Name must be ${MAX_NAME_LENGTH} characters or fewer.` });
  }
  if (UNSAFE_NAME_CHARS.test(name)) {
    return res.status(400).json({ error: "Name can't contain <, >, &, quotes, or control characters." });
  }
  const roster = currentRoster(req.house.db);
  if (roster.some((n) => n.toLowerCase() === name.toLowerCase())) {
    return res.status(409).json({ error: "That name is already on the roster." });
  }
  const nextPos = req.house.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM roster").get().pos;
  req.house.db.prepare("INSERT INTO roster (name, position, created_at) VALUES (?, ?, ?)").run(name, nextPos, new Date().toISOString());
  res.status(201).json(currentRoster(req.house.db));
});

app.delete("/api/roster/:name", writeLimiter, (req, res) => {
  const name = req.params.name;
  const roster = currentRoster(req.house.db);
  if (roster.length <= 1) {
    return res.status(400).json({ error: "At least one housemate has to stay on the roster." });
  }
  // A protected name can only be removed by that person (or whoever built the house).
  if (roster.includes(name) && !canActAs(req, name) && !isHouseOwner(req)) {
    return res.status(401).json({ error: name + " is protected — only they (signed in) or the house's builder can remove them.", code: "AUTH_REQUIRED" });
  }
  req.house.db.prepare("DELETE FROM roster WHERE name = ?").run(name);
  // Their email reminders and sign-ins go with them.
  req.house.db.prepare("DELETE FROM accounts WHERE name = ?").run(name);
  auth.revokeName(req.house.db, name);
  res.json(currentRoster(req.house.db));
});

// --- Bin duty tasks: two-step out/back confirmation, each optionally with
// a proof photo (bin at the curb / bin back in place) ---
const PHOTO_MIME_EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic", "image/heif": "heic" };

// The type comes from the file's own bytes, never from what the client says
// it is — a "photo" declared as text/html would otherwise be served back as a
// web page on this site.
function photoKind(file) {
  const image = chat.sniffImage(file.buffer);
  if (image) return image.mime;
  const b = file.buffer;
  if (b.length > 12 && b.slice(4, 8).toString("latin1") === "ftyp" && /^(heic|heix|hevc|heif|mif1|msf1)$/.test(b.slice(8, 12).toString("latin1"))) return "image/heic";
  return null;
}
function rejectNonImage(req, res) {
  if (!req.file) return false;
  const mime = photoKind(req.file);
  if (!mime) { res.status(400).json({ error: "That file isn't a photo.", code: "NOT_AN_IMAGE" }); return true; }
  req.file.mimetype = mime;
  return false;
}

function savePhoto(house, dateKey, which, buffer, mime) {
  const ext = PHOTO_MIME_EXT[mime] || "jpg";
  const filename = `${dateKey}-${which}.${ext}`;
  fs.writeFileSync(path.join(taskPhotoDir(house.slug), filename), buffer);
  return filename;
}

// The client sends the photo's own EXIF/file creation time (ISO string) when
// it can read one — trust only a real, parseable date, never raw user input.
function parsePhotoTakenAt(raw) {
  if (typeof raw !== "string" || !raw) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function deletePhotoFile(house, filename) {
  if (!filename) return;
  const file = path.join(taskPhotoDir(house.slug), filename);
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

// A proof photo only needs to outlive its own collection cycle: once a new
// task with the SAME codes is confirmed out, every older task sharing those
// codes has its photos deleted (file + columns) — "stored until the next
// same-kind collection", not kept forever.
function cleanupOldPhotos(house, codes, beforeDateKey) {
  const rows = house.db.prepare(
    "SELECT date_key, out_photo, back_photo FROM tasks WHERE codes = ? AND date_key < ? AND (out_photo IS NOT NULL OR back_photo IS NOT NULL)"
  ).all(codes, beforeDateKey);
  if (!rows.length) return;
  rows.forEach((r) => {
    deletePhotoFile(house, r.out_photo);
    deletePhotoFile(house, r.back_photo);
  });
  house.db.prepare(
    "UPDATE tasks SET out_photo = NULL, out_photo_mime = NULL, out_photo_taken_at = NULL, back_photo = NULL, back_photo_mime = NULL, back_photo_taken_at = NULL WHERE codes = ? AND date_key < ?"
  ).run(codes, beforeDateKey);
}

app.get("/api/tasks/current", (req, res) => {
  res.json(getCurrentTask(req.house.db, new Date(), flatScheduleFor(req.house)));
});

app.post("/api/tasks/:dateKey/out", writeLimiter, (req, res) => {
  upload.single("photo")(req, res, (uploadErr) => {
    if (uploadErr) {
      const status = uploadErr.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      return res.status(status).json({ error: "Couldn't read that photo.", code: uploadErr.code || "UPLOAD_ERROR" });
    }
    if (rejectNonImage(req, res)) return;
    const name = req.body && req.body.name;
    try {
      const row = confirmOut(req.house.db, req.params.dateKey, currentRoster(req.house.db), name, flatScheduleFor(req.house));
      let unlocked = [];
      let photoBonus = 0;
      if (req.file) {
        const filename = savePhoto(req.house, req.params.dateKey, "out", req.file.buffer, req.file.mimetype);
        const takenAt = parsePhotoTakenAt(req.body && req.body.photoTakenAt);
        req.house.db.prepare("UPDATE tasks SET out_photo = ?, out_photo_mime = ?, out_photo_taken_at = ? WHERE date_key = ?")
          .run(filename, req.file.mimetype, takenAt, req.params.dateKey);
        row.out_photo = filename;
        row.out_photo_mime = req.file.mimetype;
        row.out_photo_taken_at = takenAt;
        // Proof photos earn Scrap coins too, same tier as a scan — always
        // credited to whoever marked the bin out (row.out_by, just set by
        // confirmOut above), the same person every other task reward goes to.
        photoBonus = 5;
        unlocked = coins.afterPhoto(req.house.db, row.out_by, "out");
      }
      cleanupOldPhotos(req.house, row.codes, req.params.dateKey);
      res.json({ ...row, unlocked, photoBonus });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });
});

app.post("/api/tasks/:dateKey/back", writeLimiter, (req, res) => {
  upload.single("photo")(req, res, (uploadErr) => {
    if (uploadErr) {
      const status = uploadErr.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      return res.status(status).json({ error: "Couldn't read that photo.", code: uploadErr.code || "UPLOAD_ERROR" });
    }
    if (rejectNonImage(req, res)) return;
    const name = req.body && req.body.name;
    try {
      const row = confirmBack(req.house.db, req.params.dateKey, currentRoster(req.house.db), name);
      let photoBonus = 0;
      let photoUnlocked = [];
      if (req.file) {
        const filename = savePhoto(req.house, req.params.dateKey, "back", req.file.buffer, req.file.mimetype);
        const takenAt = parsePhotoTakenAt(req.body && req.body.photoTakenAt);
        req.house.db.prepare("UPDATE tasks SET back_photo = ?, back_photo_mime = ?, back_photo_taken_at = ? WHERE date_key = ?")
          .run(filename, req.file.mimetype, takenAt, req.params.dateKey);
        row.back_photo = filename;
        row.back_photo_mime = req.file.mimetype;
        row.back_photo_taken_at = takenAt;
        // Same +5 bonus as the out photo — credited to whoever actually
        // attached THIS photo, i.e. whoever confirmed it back, which can be
        // a different person than who took it out.
        if (row.back_by) { photoBonus = 5; photoUnlocked = coins.afterPhoto(req.house.db, row.back_by, "back"); }
      }
      // Coins for completing the task go to whoever actually confirmed it
      // back — the person who was selected and clicked the button, not
      // whoever happened to take it out earlier. Those can be different
      // people, and it's the back step that closes the loop.
      const unlocked = row.back_by ? coins.afterTaskCompleted(req.house.db, row.back_by) : [];
      res.json({ ...row, unlocked: [...unlocked, ...photoUnlocked], photoBonus });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });
});

// "Bins are empty — skip": closes tonight's collection without anyone taking
// the bins out, so nobody earns coins and the reminders stop.
app.post("/api/tasks/:dateKey/skip", writeLimiter, (req, res) => {
  const name = typeof (req.body || {}).name === "string" ? req.body.name.trim() : "";
  try {
    const task = skipTask(req.house.db, req.params.dateKey, currentRoster(req.house.db), name, flatScheduleFor(req.house));
    res.json(task);
    // Replace the duty reminder still showing on people's phones. After the
    // response, never in its way.
    push.sendSkippedPush(req.house.db, task, req.house.language, `/?h=${encodeURIComponent(req.house.publicSlug)}`)
      .catch((err) => console.error("Skip push threw:", err.message));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Takes a skip back, until the collection's date passes — so a skip by mistake
// (or by someone who shouldn't have) can be undone by anyone in the house.
app.post("/api/tasks/:dateKey/unskip", writeLimiter, (req, res) => {
  try {
    const task = unskipTask(req.house.db, req.params.dateKey, flatScheduleFor(req.house));
    res.json(task);
    push.sendUnskippedPush(req.house.db, task, req.house.language, `/?h=${encodeURIComponent(req.house.publicSlug)}`)
      .catch((err) => console.error("Unskip push threw:", err.message));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Serves a stored proof photo. 404 with no body when there isn't one —
// the client treats that as "no photo", not an error worth surfacing.
app.get("/api/tasks/:dateKey/photo/:which", (req, res) => {
  const which = req.params.which;
  if (which !== "out" && which !== "back") return res.status(400).end();
  const row = req.house.db.prepare(
    `SELECT ${which}_photo AS photo, ${which}_photo_mime AS mime FROM tasks WHERE date_key = ?`
  ).get(req.params.dateKey);
  if (!row || !row.photo) return res.status(404).end();
  const file = path.join(taskPhotoDir(req.house.slug), row.photo);
  if (!fs.existsSync(file)) return res.status(404).end();
  res.set("Cache-Control", "private, max-age=86400");
  // Older rows stored whatever type the uploader claimed — only ever answer as an image.
  res.type(PHOTO_MIME_EXT[row.mime] ? row.mime : "application/octet-stream");
  sendFile(res, file);
});

app.get("/api/tasks/leaderboard", (req, res) => {
  res.json(coins.getLeaderboard(req.house.db));
});

// Every task that was ever started, most recent first — the full calendar
// uses this to show who actually confirmed each collection out/back (not
// just whose rotation turn it theoretically was) and whether photos exist
// for it. Capped generously; nobody's calendar needs unbounded history.
app.get("/api/tasks/history", (req, res) => {
  const rows = req.house.db.prepare(
    `SELECT date_key, codes, out_by, out_at, back_by, back_at,
            out_photo IS NOT NULL AS hasOutPhoto, back_photo IS NOT NULL AS hasBackPhoto,
            out_photo_taken_at, back_photo_taken_at, skipped_by, skipped_at
     FROM tasks WHERE out_at IS NOT NULL OR skipped_at IS NOT NULL ORDER BY date_key DESC LIMIT 400`
  ).all();
  res.json(rows.map((r) => ({ ...r, hasOutPhoto: !!r.hasOutPhoto, hasBackPhoto: !!r.hasBackPhoto })));
});

// --- Scrap coins: balance/history/achievements for one person, donations,
// and the Sort It quiz's perfect-round bonus ---
app.get("/api/coins/:name", (req, res) => {
  const name = req.params.name;
  if (!currentRoster(req.house.db).includes(name)) {
    return res.status(404).json({ error: "That name isn't on the roster." });
  }
  const turnsRow = req.house.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE out_by = ? AND back_at IS NOT NULL").get(name);
  res.json({
    name,
    balance: coins.getBalance(req.house.db, name),
    history: coins.getHistory(req.house.db, name, 20),
    achievements: coins.getAchievements(req.house.db, name),
    turnsTaken: turnsRow.n
  });
});

app.post("/api/coins/donate", writeLimiter, (req, res) => {
  const body = req.body || {};
  const from = typeof body.from === "string" ? body.from.trim() : "";
  const to = typeof body.to === "string" ? body.to.trim() : "";
  const amount = Number(body.amount);
  const roster = currentRoster(req.house.db);
  if (!roster.includes(from) || !roster.includes(to)) {
    return res.status(400).json({ error: "Pick two names that are on the roster." });
  }
  if (from === to) {
    return res.status(400).json({ error: "Pick someone else to give coins to." });
  }
  if (!requireSignedIn(req, res, from)) return;
  if (!Number.isInteger(amount) || amount <= 0 || amount > 1000) {
    return res.status(400).json({ error: "Amount has to be a whole number between 1 and 1000." });
  }
  try {
    const unlocked = coins.donate(req.house.db, from, to, amount);
    res.json({ ok: true, balance: coins.getBalance(req.house.db, from), unlocked });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Sort It is otherwise entirely client-side (see public/app.js) — this is
// the one moment it touches the server, and only when the house member has
// picked who they are locally. A perfect round pays out once; nothing stops
// someone re-running easy rounds for coins beyond "it isn't very many
// coins" — same trust model as the rest of this app.
const QUIZ_MIN_ITEMS = 10;
const QUIZ_AWARDS_PER_DAY = 3;

app.post("/api/quiz/complete", writeLimiter, (req, res) => {
  const body = req.body || {};
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const correct = Number(body.correct);
  const total = Number(body.total);
  if (!currentRoster(req.house.db).includes(name)) {
    return res.status(400).json({ error: "That name isn't on the roster." });
  }
  if (!requireSignedIn(req, res, name)) return;
  // A real round is the whole item list (18 today); a few perfect rounds a day pay out.
  if (!Number.isInteger(correct) || !Number.isInteger(total) || total < QUIZ_MIN_ITEMS || total > 100 || correct > total) {
    return res.status(400).json({ error: "That doesn't look like a real round result." });
  }
  if (correct < total || coins.countToday(req.house.db, name, "sortit") >= QUIZ_AWARDS_PER_DAY) {
    return res.json({ awarded: false, unlocked: [] });
  }
  const unlocked = coins.afterPerfectRound(req.house.db, name);
  res.json({ awarded: true, unlocked, balance: coins.getBalance(req.house.db, name) });
});

// --- Reactions on tonight's task (heart / thumbs up / thumbs down) ---
const REACTION_EMOJI = new Set(["heart", "up", "down"]);

app.get("/api/reactions/:dateKey", (req, res) => {
  const rows = req.house.db.prepare("SELECT name, emoji FROM reactions WHERE date_key = ?").all(req.params.dateKey);
  const counts = { heart: 0, up: 0, down: 0 };
  rows.forEach((r) => { if (counts[r.emoji] !== undefined) counts[r.emoji]++; });
  res.json({ counts, mine: {}, rows });
});

app.post("/api/reactions/:dateKey", writeLimiter, (req, res) => {
  const body = req.body || {};
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const emoji = body.emoji;
  if (!currentRoster(req.house.db).includes(name)) {
    return res.status(400).json({ error: "That name isn't on the roster." });
  }
  if (!REACTION_EMOJI.has(emoji)) {
    return res.status(400).json({ error: "Unknown reaction." });
  }
  if (!requireSignedIn(req, res, name)) return;
  req.house.db.prepare(
    "INSERT INTO reactions (date_key, name, emoji, created_at) VALUES (?, ?, ?, ?) " +
    "ON CONFLICT(date_key, name) DO UPDATE SET emoji = excluded.emoji, created_at = excluded.created_at"
  ).run(req.params.dateKey, name, emoji, new Date().toISOString());
  const rows = req.house.db.prepare("SELECT name, emoji FROM reactions WHERE date_key = ?").all(req.params.dateKey);
  const counts = { heart: 0, up: 0, down: 0 };
  rows.forEach((r) => { if (counts[r.emoji] !== undefined) counts[r.emoji]++; });
  res.json({ counts, rows });
});

// --- Notification subscriptions (double opt-in) ---
// Only ever lists/emails CONFIRMED accounts — an unconfirmed row is just a
// pending request nobody else can see or be notified from.
app.get("/api/subscribe", (req, res) => {
  const rows = req.house.db.prepare("SELECT name, language FROM accounts WHERE confirmed = 1 ORDER BY created_at ASC").all();
  res.json(rows);
});

app.post("/api/subscribe", mailLimiter, wrapAsync(async (req, res) => {
  const body = req.body || {};
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const language = VALID_LANGS.has(body.language) ? body.language : "en";

  if (!currentRoster(req.house.db).includes(name)) {
    return res.status(400).json({ error: "Pick a name that's on the housemate roster." });
  }
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ error: "That doesn't look like a valid email address." });
  }
  if (!requireSignedIn(req, res, name)) return;

  const existing = req.house.db.prepare("SELECT name, confirmed FROM accounts WHERE email = ?").get(email);
  if (existing && existing.confirmed && existing.name !== name) {
    // Re-registering someone's confirmed address under another name would
    // quietly take it (and the protection it gives) away from them.
    return res.status(409).json({ error: "That email is already used by another housemate.", code: "EMAIL_TAKEN" });
  }
  if (existing && existing.confirmed && existing.name === name) {
    // Already confirmed for this name: just the language. Re-confirming would
    // drop the protection until the new link is clicked.
    req.house.db.prepare("UPDATE accounts SET language = ? WHERE email = ?").run(language, email);
    return res.json({ pending: false, subscribed: true });
  }

  // The first email on an open name: this device is setting the name up, so
  // it gets signed in as it — a session that only counts once THIS address is
  // the one confirmed (see auth.js).
  const wasOpen = !auth.isLocked(req.house.db, name) && req.authName !== name;
  const token = crypto.randomBytes(24).toString("hex");
  req.house.db.prepare(
    "INSERT INTO accounts (email, name, language, created_at, confirmed, confirm_token) VALUES (?, ?, ?, ?, 0, ?) " +
    "ON CONFLICT(email) DO UPDATE SET name = excluded.name, language = excluded.language, confirmed = 0, confirm_token = excluded.confirm_token"
  ).run(email, name, language, new Date().toISOString(), token);

  // Always carries ?h= now — there's no implicit default house left for a
  // bare confirm link to fall back to.
  const confirmUrl = `${publicOrigin(req)}/api/subscribe/confirm/${token}` +
    `?h=${encodeURIComponent(req.house.publicSlug)}`;
  try {
    await sendConfirmationEmail(email, language, name, confirmUrl, req.house.publicSlug);
    res.status(202).json({ pending: true, session: wasOpen ? auth.createSession(req.house.db, name, email) : undefined });
  } catch (err) {
    const status = err.code === "NO_SMTP" ? 503 : 502;
    res.status(status).json({ error: err.message, code: err.code || "UNKNOWN" });
  }
}));

app.get("/api/subscribe/confirm/:token", (req, res) => {
  const row = req.house.db.prepare("SELECT email, name FROM accounts WHERE confirm_token = ?").get(req.params.token);
  if (!row) {
    return res.status(404).send("<p>That confirmation link is invalid or already used. Close this tab and subscribe again from Bin Duty.</p>");
  }
  req.house.db.prepare("UPDATE accounts SET confirmed = 1, confirm_token = NULL WHERE email = ?").run(row.email);
  // One-time signup bonus — guarded so re-subscribing under a new email
  // later doesn't pay out twice for the same person.
  let bonusLine = "";
  if (currentRoster(req.house.db).includes(row.name)) {
    const already = req.house.db.prepare("SELECT 1 FROM coin_ledger WHERE name = ? AND reason = 'subscribe' LIMIT 1").get(row.name);
    if (!already) {
      coins.afterSubscribe(req.house.db, row.name);
      bonusLine = " You've also earned +10 Scrap coins for subscribing.";
    }
  }
  res.send(`<p>Confirmed — you'll get an email the evening before bin duty, plus a heads-up on who's up next week.${bonusLine} You can close this tab.</p>`);
});

// The "You" screen's view of one person's own subscription. The address is
// masked (j•••@house.lu) so the roster's emails aren't readable house-wide;
// unsubscribing by name below means nobody has to type it back in either.
function maskEmail(email) {
  const at = email.indexOf("@");
  if (at < 1) return email;
  return email[0] + "•••" + email.slice(at);
}

app.get("/api/subscribe/status/:name", (req, res) => {
  const name = req.params.name;
  if (!currentRoster(req.house.db).includes(name)) {
    return res.status(404).json({ error: "That name isn't on the roster." });
  }
  const row = req.house.db.prepare(
    "SELECT email, language FROM accounts WHERE name = ? AND confirmed = 1 ORDER BY created_at DESC LIMIT 1"
  ).get(name);
  const bonus = req.house.db.prepare("SELECT 1 FROM coin_ledger WHERE name = ? AND reason = 'subscribe' LIMIT 1").get(name);
  res.json({
    subscribed: !!row,
    email: row ? maskEmail(row.email) : null,
    language: row ? row.language : null,
    bonusAwarded: !!bonus
  });
});

app.delete("/api/subscribe/by-name/:name", writeLimiter, (req, res) => {
  if (!requireSignedIn(req, res, req.params.name)) return;
  req.house.db.prepare("DELETE FROM accounts WHERE name = ?").run(req.params.name);
  res.json({ ok: true });
});

app.delete("/api/subscribe/:email", writeLimiter, (req, res) => {
  const owner = req.house.db.prepare("SELECT name FROM accounts WHERE email = ?").get(req.params.email.toLowerCase());
  if (owner && !requireSignedIn(req, res, owner.name)) return;
  req.house.db.prepare("DELETE FROM accounts WHERE email = ?").run(req.params.email.toLowerCase());
  res.json({ ok: true });
});

// RFC 8058 one-click unsubscribe target for the List-Unsubscribe-Post
// header below — mail clients' own "Unsubscribe" button POSTs here directly,
// no page load or confirmation click required. Same effect as the DELETE
// route above, just reachable the way a mail client actually calls it.
// The link carries the address plus a signature only this server can make
// (see unsubscribeHeaders in mailer.js) — a bare address is not enough, or
// anyone could switch off someone's reminders and the protection they give.
app.post("/api/subscribe/unsubscribe/:token", writeLimiter, (req, res) => {
  const value = req.params.token;
  let row = req.house.db.prepare("SELECT email FROM accounts WHERE confirm_token = ?").get(value);
  if (!row && secret.verify(`unsub|${req.house.publicSlug}|${value.toLowerCase()}`, req.query.s)) {
    row = req.house.db.prepare("SELECT email FROM accounts WHERE email = ?").get(value.toLowerCase());
  }
  if (row) req.house.db.prepare("DELETE FROM accounts WHERE email = ?").run(row.email);
  res.status(200).send("OK");
});

// --- Web Push: same trigger points as the email reminders above, delivered
// as a real OS notification instead. No confirm-by-email step needed here —
// the browser's own permission prompt is the opt-in, and a subscription is
// useless to anyone but the device that created it.
// ---- signing in as a housemate with an emailed code (see server/auth.js) ----

// Which names are protected, and (if this device sent a session token) who it
// is signed in as. A token the server no longer knows comes back as null so
// the page can drop it.
app.get("/api/auth/state", (req, res) => {
  res.json({ session: req.authName, locked: auth.lockedNames(req.house.db) });
});

function authName(req) {
  const name = typeof (req.body || {}).name === "string" ? req.body.name.trim() : "";
  return currentRoster(req.house.db).includes(name) ? name : "";
}

app.post("/api/auth/request", mailLimiter, wrapAsync(async (req, res) => {
  const name = authName(req);
  if (!name) return res.status(400).json({ error: "Pick a name that's on the housemate roster." });
  const account = auth.accountFor(req.house.db, name);
  if (!account) return res.status(400).json({ error: "That name has no confirmed email, so it doesn't need a code.", code: "NOT_LOCKED" });

  const issued = auth.issueCode(req.house.db, name);
  if (issued.error) {
    return res.status(429).json({
      error: issued.error === "locked" ? "Too many wrong codes — try again later." : "A code was just sent — wait a minute before asking again.",
      code: issued.error === "locked" ? "AUTH_LOCKED" : "AUTH_COOLDOWN",
      wait: issued.wait
    });
  }
  try {
    await sendLoginCodeEmail(account.email, account.language, name, issued.code);
    res.json({ sent: true, email: maskEmail(account.email) });
  } catch (err) {
    auth.dropCode(req.house.db, name);
    const status = err.code === "NO_SMTP" ? 503 : 502;
    res.status(status).json({ error: err.message, code: err.code || "UNKNOWN" });
  }
}));

app.post("/api/auth/verify", writeLimiter, codeGuessLimiter, (req, res) => {
  const name = authName(req);
  if (!name) return res.status(400).json({ error: "Pick a name that's on the housemate roster." });
  const code = typeof req.body.code === "string" ? req.body.code.replace(/\s+/g, "") : "";
  const result = auth.verifyCode(req.house.db, name, code);
  if (result.token) return res.json({ token: result.token, name });
  const status = result.error === "locked" ? 429 : 400;
  res.status(status).json({ error: "Code not accepted.", code: "AUTH_" + result.error.toUpperCase(), left: result.left, wait: result.wait });
});

app.post("/api/auth/logout", writeLimiter, (req, res) => {
  auth.revoke(req.house.db, req.get("x-auth-token"));
  res.json({ ok: true });
});

app.get("/api/push/vapid-public-key", (req, res) => {
  const key = push.publicKey();
  if (!key) return res.status(503).json({ error: "Push isn't configured on the server." });
  res.json({ key });
});

app.post("/api/push/subscribe", writeLimiter, (req, res) => {
  const sub = req.body && req.body.subscription;
  if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    return res.status(400).json({ error: "Malformed subscription." });
  }
  // The server will POST to this address later, so it has to be a real push
  // service — never an arbitrary URL (an internal address, someone's site).
  if (!push.isPushServiceUrl(sub.endpoint) || String(sub.keys.p256dh).length > 200 || String(sub.keys.auth).length > 100) {
    return res.status(400).json({ error: "That isn't a browser push address." });
  }
  if (!push.hasRoomFor(req.house.db, sub.endpoint)) {
    return res.status(429).json({ error: "This house has too many devices with notifications on." });
  }
  push.saveSubscription(req.house.db, sub);
  res.status(201).json({ ok: true });
});

app.post("/api/push/unsubscribe", writeLimiter, (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  if (!endpoint) return res.status(400).json({ error: "Missing endpoint." });
  push.removeSubscription(req.house.db, endpoint);
  res.status(200).json({ ok: true });
});

// --- Anonymous house chat. A device identifies itself with a random token it
// made up (x-chat-token); that's all the server ever learns about who posts.
// Clients get codenames and a "mine" flag, never an author id. ---
const chatUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024 } });

function chatKey(req, res) {
  const token = req.get("x-chat-token");
  if (!chat.validToken(token)) {
    res.status(400).json({ error: "Missing chat token.", code: "NO_CHAT_TOKEN" });
    return null;
  }
  return chat.authorKey(token);
}

app.get("/api/chat/messages", (req, res) => {
  const key = chatKey(req, res);
  if (!key) return;
  res.set("Cache-Control", "no-store");
  res.json(chat.list(req.house.db, req.house.slug, key));
});

app.get("/api/chat/unread", (req, res) => {
  const key = chatKey(req, res);
  if (!key) return;
  const after = parseInt(req.query.after, 10) || 0;
  res.set("Cache-Control", "no-store");
  res.json({ unread: chat.unreadCount(req.house.db, key, after) });
});

app.post("/api/chat/messages", writeLimiter, (req, res) => {
  chatUpload.single("photo")(req, res, (uploadErr) => {
    if (uploadErr) {
      const status = uploadErr.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      return res.status(status).json({ error: uploadErr.code === "LIMIT_FILE_SIZE" ? "That picture is too large (6MB max)." : "Couldn't read that picture." });
    }
    const key = chatKey(req, res);
    if (!key) return;
    try {
      const message = chat.post(req.house.db, req.house.slug, key, {
        body: req.body && req.body.body,
        replyTo: req.body && req.body.replyTo,
        file: req.file
      });
      res.status(201).json(message);
      // After the response, never in its way — a push hiccup must not fail a post.
      push.notifyChat(req.house.db, {
        authorKey: key,
        parentAuthorKey: message.replyTo ? chat.authorKeyOf(req.house.db, message.replyTo.id) : null,
        lang: req.house.language,
        url: `/?h=${encodeURIComponent(req.house.publicSlug)}&chat=1`
      }).catch((err) => console.error("Chat push threw:", err.message));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });
});

app.delete("/api/chat/messages/:id", writeLimiter, (req, res) => {
  const key = chatKey(req, res);
  if (!key) return;
  const result = chat.remove(req.house.db, req.house.slug, key, parseInt(req.params.id, 10) || 0);
  if (result === "ok") return res.json({ ok: true });
  res.status(result === "forbidden" ? 403 : 404).json({ error: result === "forbidden" ? "You can only delete your own messages." : "That message is already gone." });
});

app.put("/api/chat/messages/:id/reaction", writeLimiter, (req, res) => {
  const key = chatKey(req, res);
  if (!key) return;
  try {
    res.json({ reactions: chat.react(req.house.db, key, parseInt(req.params.id, 10) || 0, req.body && req.body.emoji) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.get("/api/chat/photo/:id", (req, res) => {
  const photo = chat.photoOf(req.house.db, req.house.slug, parseInt(req.params.id, 10) || 0);
  if (!photo) return res.status(404).end();
  res.set("Cache-Control", "private, max-age=86400");
  res.type(photo.mime);
  sendFile(res, photo.file);
});

// Chat notifications are a second opt-in on top of push itself: this device
// must already be subscribed, and turning it on ties the subscription to the
// device's chat identity so it never buzzes for its own posts.
app.get("/api/push/chat", (req, res) => {
  const endpoint = typeof req.query.endpoint === "string" ? req.query.endpoint : "";
  res.set("Cache-Control", "no-store");
  res.json({ enabled: push.chatPushEnabled(req.house.db, endpoint) });
});

app.post("/api/push/chat", writeLimiter, (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  if (!endpoint) return res.status(400).json({ error: "Missing endpoint." });
  const enabled = !!(req.body && req.body.enabled);
  let key = null;
  if (enabled) {
    key = chatKey(req, res);
    if (!key) return;
  }
  if (!push.setChatPush(req.house.db, endpoint, key)) {
    return res.status(404).json({ error: "Turn on push notifications on this device first." });
  }
  res.json({ enabled });
});

// --- Static frontend ---
const INDEX_HTML_PATH = path.join(__dirname, "..", "public", "index.html");

function escapeHtmlAttr(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c]));
}

// Social apps (Telegram, WhatsApp, Facebook, iMessage, …) fetch a shared
// link server-side and read its <meta> tags without ever running the page's
// JS — so the client-only i18n in app.js can't localize the preview. A link
// carries the sharer's language (see houseLink() in app.js, which appends
// it), falling back to the house's own stored language for an older link
// that predates this, then English.
// Only the public start page belongs in search results. A house's address (?h=…)
// works like its key, so house pages say "don't index" — in the page and in a
// header. (They stay crawlable on purpose: a crawler has to read that.)
function searchTags(req) {
  if (req.query.h !== undefined) return '<meta name="robots" content="noindex, nofollow">';
  const home = `${publicOrigin(req)}/`;
  const site = JSON.stringify({ "@context": "https://schema.org", "@type": "WebSite", name: "Bin Duty", url: home }).replace(/</g, "\\u003c");
  return `<link rel="canonical" href="${escapeHtmlAttr(home)}">\n<script type="application/ld+json">${site}</script>`;
}

app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(`User-agent: *\nDisallow: /api/\n\nSitemap: ${publicOrigin(req)}/sitemap.xml\n`);
});
app.get("/sitemap.xml", (req, res) => {
  res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${escapeHtmlAttr(publicOrigin(req))}/</loc></url>\n</urlset>\n`);
});
// The file on disk is a template; its address is the start page's.
app.get("/index.html", (req, res) => res.redirect(301, "/" + req.originalUrl.slice("/index.html".length)));

app.get("/", (req, res) => {
  const slug = typeof req.query.h === "string" ? req.query.h.trim().toLowerCase() : "";
  const house = slug ? houses.getHouse(slug) : null;
  const queryLang = typeof req.query.lang === "string" ? req.query.lang.trim().toLowerCase() : "";
  const lang = VALID_LANGS.has(queryLang) ? queryLang : VALID_LANGS.has(house && house.language) ? house.language : "en";

  const title = house ? `${house.name} · Bin Duty` : "Bin Duty";
  const description = t(lang, "tagline");
  const origin = publicOrigin(req);
  const url = `${origin}${req.originalUrl}`;
  const image = `${origin}/icon-512.png`;

  let html = fs.readFileSync(INDEX_HTML_PATH, "utf8");
  html = html
    .replace(/\{\{HTML_LANG\}\}/g, escapeHtmlAttr(lang))
    .replace(/\{\{OG_TITLE\}\}/g, escapeHtmlAttr(title))
    .replace(/\{\{OG_DESCRIPTION\}\}/g, escapeHtmlAttr(description))
    .replace(/\{\{OG_URL\}\}/g, escapeHtmlAttr(url))
    .replace(/\{\{OG_IMAGE\}\}/g, escapeHtmlAttr(image));
  html = html.replace("{{SEARCH_TAGS}}", () => searchTags(req));
  if (req.query.h !== undefined) res.set("X-Robots-Tag", "noindex, nofollow");
  res.type("html").send(html);
});

// A fingerprint of the files that make up the app. An installed app compares
// it with the one it loaded as, to notice that a newer version is out — it is
// never reloaded on its own, so it would otherwise run stale code for days.
const VERSION_FILES = ["index.html", "app.js", "i18n.js", "sw.js"].map((f) => path.join(__dirname, "..", "public", f));
app.get("/version", (req, res) => {
  const stamp = VERSION_FILES.map((f) => {
    try { const st = fs.statSync(f); return `${st.size}:${Math.round(st.mtimeMs)}`; } catch (e) { return "0"; }
  }).join("|");
  res.set("Cache-Control", "no-store");
  res.json({ version: crypto.createHash("sha1").update(stamp).digest("hex").slice(0, 12) });
});

app.use(express.static(path.join(__dirname, "..", "public")));

// Last in line: any error (a malformed request body, a thrown handler) gets a
// plain message — never Express's default page with a stack trace and paths.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(`${req.method} ${req.path} failed: ${err.message}`);
  res.status(status).json({ error: status >= 500 ? "Something went wrong on the server." : "That request couldn't be read." });
});

// Only nginx talks to this process, so it listens on this machine alone —
// reachable from outside it would bypass HTTPS and, by faking the forwarded
// address, every rate limit. A container sets HOST=0.0.0.0.
// Houses with an address get the newly published dates every night. The file
// only covers three months ahead, so this is what keeps their calendar going.
async function refreshHouseCalendars() {
  try {
    const withAddress = houses.listHouses().map((h) => getDb(h.slug)).filter((db) => places.getLocation(db));
    if (!withAddress.length) return;
    await places.refresh();
    let updated = 0;
    withAddress.forEach((db) => { if (places.applySchedule(db, places.getLocation(db))) updated++; });
    console.log(`Calendar refresh: ${updated} of ${withAddress.length} house(s) with an address updated.`);
  } catch (err) {
    console.error("Calendar refresh threw:", err.message);
  }
}
// The original house's dates are checked against the city's site.
async function refreshCityCalendar() {
  try {
    const changed = await citysync.sync();
    console.log(changed.length
      ? `City calendar: ${changed.length} date(s) changed, first ones: ${changed.slice(0, 10).join("; ")}`
      : "City calendar: no changes.");
  } catch (err) {
    console.error("City calendar check threw:", err.message);
  }
}
function refreshCalendars() {
  refreshCityCalendar();
  refreshHouseCalendars();
}
cron.schedule("15 4 * * *", refreshCalendars);
// And shortly after a start. Tests switch this off so they never call out.
if (!process.env.BIN_DUTY_NO_STARTUP_REFRESH) setTimeout(refreshCalendars, 30 * 1000).unref();

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "127.0.0.1";
app.listen(PORT, HOST, () => {
  console.log(`Bin Duty server listening on http://localhost:${PORT} (TZ=${process.env.TZ})`);
  if (!process.env.GEMINI_API_KEY) {
    console.warn("GEMINI_API_KEY is not set — the camera check will return a 503 until it is.");
  }
});

// Checked every day at 18:00 Luxembourg time — "6pm the day before" — same
// window rule the in-app task card already uses. Most days there's nothing
// due tomorrow, so most runs send zero mail; that's expected, not a bug.
// Validated at startup: an invalid cron expression must not crash the whole
// server, and a typo in .env must not silently disable the reminder either.
//
// Scoped to the original house only — a custom house's members can still
// subscribe and get a one-off confirmation/scan-result email (both routes
// above are per-house), but this scheduled digest doesn't yet iterate every
// house. Worth building once there's more than a couple of custom houses.
const DEFAULT_NOTIFY_CRON = "0 18 * * *";
const NOTIFY_CRON = process.env.NOTIFY_CRON || DEFAULT_NOTIFY_CRON;
if (!cron.validate(NOTIFY_CRON)) {
  console.error(`NOTIFY_CRON "${NOTIFY_CRON}" is not a valid cron expression — falling back to "${DEFAULT_NOTIFY_CRON}".`);
}
cron.schedule(cron.validate(NOTIFY_CRON) ? NOTIFY_CRON : DEFAULT_NOTIFY_CRON, async () => {
  try {
    // The calendar is a fixed list of dates; shout in the log well before it runs out.
    const lastDate = Object.keys(DEFAULT_FLAT_SCHEDULE).sort().pop();
    if (lastDate) {
      const [ly, lm, ld] = lastDate.split("-").map(Number);
      const left = Math.round((new Date(ly, lm - 1, ld) - new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate())) / 86400000);
      if (left <= 30) console.warn(`WARNING: the collection calendar ${left < 0 ? "ran out" : "ends"} on ${lastDate} (${left} days) — add the new dates in server/rotation.js, or there will be no tasks or reminders.`);
    }
    // Skipped because the bins were empty: no reminder about it, by mail or push.
    const now = new Date();
    if (isSkipped(defaultDb, dateKeyOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)))) {
      console.log("Reminder check: tomorrow's collection was skipped (bins empty), no mail or push sent.");
      return;
    }
    const result = await sendDailyReminders(defaultDb, currentRoster(defaultDb), originalHouse.slug);
    if (!result.dueTomorrow) {
      console.log("Reminder check: nothing due tomorrow, no mail sent.");
      return;
    }
    console.log(`Reminder run: sent ${result.sent}, skipped ${result.skipped}` +
      (result.errors.length ? `, ${result.errors.length} error(s): ${JSON.stringify(result.errors)}` : ""));
    const pushResult = await push.sendDailyReminderPush(defaultDb, currentRoster(defaultDb), originalHouse.language, `/?h=${originalHouse.slug}`);
    console.log(`Reminder push: sent ${pushResult.sent}, pruned ${pushResult.pruned}` +
      (pushResult.errors.length ? `, ${pushResult.errors.length} error(s): ${JSON.stringify(pushResult.errors)}` : ""));
  } catch (err) {
    // An error here must never take the whole process down with it — it's
    // a background job, not a request handler.
    console.error("Reminder run threw:", err.message);
  }
});

// "Still not out" follow-up: if nobody's confirmed the bins out a few hours
// after the evening reminder, nudge again — up to twice, 3 hours apart
// (21:00 and 00:00, following the fixed 18:00 opening time every task
// already uses). Stops the moment someone confirms out, photo or not; the
// nudge itself is about getting the bins out, the photo bonus is just the
// extra incentive worth repeating. Same original-house-only scope as the
// reminder cron above.
// getCurrentTask counts a task as current from midnight of the day before,
// but the first reminder only goes out at 18:00 that day — a follow-up
// before then would be "still not out" for a task nobody's been told about.
function outFollowUpEarliest(dateKey) {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(y, m - 1, d - 1, 18, 0, 0);
}

async function runOutFollowUp() {
  try {
    const now = new Date();
    const task = getCurrentTask(defaultDb, now, DEFAULT_FLAT_SCHEDULE);
    if (!task || task.out_at || task.out_reminder_count >= 2) return;
    if (now < outFollowUpEarliest(task.date_key)) return;
    const result = await sendOutFollowUp(defaultDb, currentRoster(defaultDb), originalHouse.slug, task);
    incrementOutReminderCount(defaultDb, task.date_key, task.codes);
    console.log(`Out-reminder follow-up: sent ${result.sent}, skipped ${result.skipped}` +
      (result.errors.length ? `, ${result.errors.length} error(s): ${JSON.stringify(result.errors)}` : ""));
    const pushResult = await push.sendOutFollowUpPush(defaultDb, task, originalHouse.language, `/?h=${originalHouse.slug}`);
    console.log(`Out-reminder push: sent ${pushResult.sent}, pruned ${pushResult.pruned}` +
      (pushResult.errors.length ? `, ${pushResult.errors.length} error(s): ${JSON.stringify(pushResult.errors)}` : ""));
  } catch (err) {
    console.error("Out-reminder follow-up threw:", err.message);
  }
}
const DEFAULT_OUT_REMINDER_CRONS = ["0 21 * * *", "0 0 * * *"];
const OUT_REMINDER_CRONS = (process.env.OUT_REMINDER_CRONS || DEFAULT_OUT_REMINDER_CRONS.join(","))
  .split(",").map((s) => s.trim()).filter(Boolean);
OUT_REMINDER_CRONS.forEach((expr, i) => {
  if (!cron.validate(expr)) {
    console.error(`OUT_REMINDER_CRONS entry "${expr}" is not a valid cron expression — falling back to "${DEFAULT_OUT_REMINDER_CRONS[i] || DEFAULT_OUT_REMINDER_CRONS[0]}".`);
  }
  cron.schedule(cron.validate(expr) ? expr : (DEFAULT_OUT_REMINDER_CRONS[i] || DEFAULT_OUT_REMINDER_CRONS[0]), runOutFollowUp);
});

// End-of-week heads-up — who's on duty starting tomorrow, sent to
// everyone (not just that person) so the whole house finds out in advance
// instead of mid-week. Sunday 18:00 by default, independently configurable
// from NOTIFY_CRON since it's a different kind of message on its own cadence.
const DEFAULT_WEEK_AHEAD_CRON = "0 18 * * 0";
const WEEK_AHEAD_CRON = process.env.WEEK_AHEAD_CRON || DEFAULT_WEEK_AHEAD_CRON;
if (!cron.validate(WEEK_AHEAD_CRON)) {
  console.error(`WEEK_AHEAD_CRON "${WEEK_AHEAD_CRON}" is not a valid cron expression — falling back to "${DEFAULT_WEEK_AHEAD_CRON}".`);
}
cron.schedule(cron.validate(WEEK_AHEAD_CRON) ? WEEK_AHEAD_CRON : DEFAULT_WEEK_AHEAD_CRON, async () => {
  try {
    const result = await sendWeekAheadNotices(defaultDb, currentRoster(defaultDb), originalHouse.slug);
    console.log(`Week-ahead notice run: sent ${result.sent}, skipped ${result.skipped}` +
      (result.errors.length ? `, ${result.errors.length} error(s): ${JSON.stringify(result.errors)}` : ""));
    const pushResult = await push.sendWeekAheadPush(defaultDb, currentRoster(defaultDb), originalHouse.language, `/?h=${originalHouse.slug}`);
    console.log(`Week-ahead push: sent ${pushResult.sent}, pruned ${pushResult.pruned}` +
      (pushResult.errors.length ? `, ${pushResult.errors.length} error(s): ${JSON.stringify(pushResult.errors)}` : ""));
  } catch (err) {
    console.error("Week-ahead notice run threw:", err.message);
  }
});
