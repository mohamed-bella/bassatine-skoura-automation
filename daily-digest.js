const fs = require("fs");
const path = require("path");
const db = require("./db");
const { sendOwnerMessage } = require("./whatsapp");

const STATE_PATH = path.join(__dirname, "daily_digest_state.json");
const DIGEST_HOUR = Number(process.env.DIGEST_HOUR || 8); // morning digest time (local)
const DIGEST_DAYS = Number(process.env.DIGEST_DAYS || 30); // how far ahead to list
const UPDATE_EVERY_MS = 60 * 60 * 1000; // new-reservation updates at most once an hour

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return { lastDigestDate: null, lastUpdateAt: 0, announced: {} };
  }
}
const saveState = (s) => fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));

// pg DATE comes back as a local-midnight Date; format with local getters (toISOString would shift a day in UTC+1).
function ymd(d) {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
}

function nights(r) {
  if (!r.checkout_date) return null;
  return Math.round((new Date(r.checkout_date) - new Date(r.checkin_date)) / 86400000);
}

function formatOne(r) {
  const n = nights(r);
  return [
    `- ${r.guest_name || "Unknown guest"} (${r.source || "Unknown"})`,
    `  Check-in: ${ymd(r.checkin_date)}  Check-out: ${r.checkout_date ? ymd(r.checkout_date) : "n/a"}${n ? ` (${n} night${n > 1 ? "s" : ""})` : ""}`,
    r.room_type ? `  Room: ${r.room_type}` : null,
    r.guests_count ? `  Guests: ${r.guests_count}` : null,
    r.booking_id ? `  Booking ID: ${r.booking_id}` : null,
    r.notes ? `  Notes: ${String(r.notes).slice(0, 200)}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function formatGrouped(rows) {
  const out = [];
  let cur = null;
  for (const r of rows) {
    const d = ymd(r.checkin_date);
    if (d !== cur) {
      cur = d;
      out.push(`\n== ${d} ==`);
    }
    out.push(formatOne(r));
  }
  return out.join("\n");
}

async function upcoming() {
  const from = new Date();
  const to = new Date();
  to.setDate(to.getDate() + DIGEST_DAYS);
  return db.getConfirmedReservationsInRange(ymd(from), ymd(to));
}

async function checkDailyDigest() {
  const now = new Date();
  if (now.getHours() < DIGEST_HOUR) return;

  const state = loadState();
  const today = ymd(now);
  const rows = await upcoming();

  // Morning digest: once per day, full list with all details.
  if (state.lastDigestDate !== today) {
    const text = rows.length
      ? `Incoming reservations (next ${DIGEST_DAYS} days) — ${today}\nTotal: ${rows.length}\n${formatGrouped(rows)}`
      : `Incoming reservations — ${today}\n\nNo confirmed reservations in the next ${DIGEST_DAYS} days.`;
    await sendOwnerMessage(text);
    for (const r of rows) state.announced[r.id] = true;
    state.lastDigestDate = today;
    state.lastUpdateAt = Date.now();
    saveState(state);
    console.log(`[daily-digest] morning digest sent (${rows.length} reservations)`);
    return;
  }

  // Later in the day: send only reservations not yet announced, at most once an hour.
  if (Date.now() - state.lastUpdateAt < UPDATE_EVERY_MS) return;
  const fresh = rows.filter((r) => !state.announced[r.id]);
  if (fresh.length === 0) return;

  await sendOwnerMessage(`New reservation${fresh.length > 1 ? "s" : ""} since last update (${fresh.length}):\n${formatGrouped(fresh)}`);
  for (const r of fresh) state.announced[r.id] = true;
  state.lastUpdateAt = Date.now();
  saveState(state);
  console.log(`[daily-digest] hourly update sent (${fresh.length} new)`);
}

module.exports = { checkDailyDigest, formatGrouped, upcoming };
