// One-off: scan the ENTIRE Gmail mailbox, classify every email, add reservations to Calendar + DB.
// Usage: node backfill.js [--dry] [--limit N]
// --dry: only list/count messages, no AI calls, no calendar writes.
require("dotenv").config();

// Stub WhatsApp so historical bookings don't spam the owner. Must run before requiring poller.
const waPath = require.resolve("./whatsapp");
require.cache[waPath] = {
  id: waPath, filename: waPath, loaded: true,
  exports: { sendOwnerMessage: async () => {} },
};

const { google } = require("googleapis");
const { authorize } = require("./auth");
const state = require("./state");
const db = require("./db");
const { processMessage, SCOPES, CALENDAR_ID } = require("./poller");

// Gmail-side prefilter: only mails that look booking-related. --all disables it.
const FILTER = '(subject:(reservation OR réservation OR booking OR reserva OR annulation OR annulée OR cancel OR cancelled OR modification OR "check-in" OR arrivée OR séjour OR devis OR availability OR disponibilité) OR from:(booking.com OR airbnb.com OR expedia OR viator OR getyourguide OR hostelworld OR tripadvisor OR bookingsuite OR smoobu)) -from:facebookmail.com -from:linkedin.com';
const DRY = process.argv.includes("--dry");
const li = process.argv.indexOf("--limit");
const LIMIT = li > -1 ? Number(process.argv[li + 1]) : Infinity;

async function listAll(gmail) {
  let ids = [], pageToken;
  do {
    const res = await gmail.users.messages.list({ userId: "me", maxResults: 500, pageToken, q: process.argv.includes("--all") ? undefined : FILTER });
    ids = ids.concat((res.data.messages || []).map((m) => m.id));
    pageToken = res.data.nextPageToken;
    process.stdout.write(`\r  listed ${ids.length}`);
  } while (pageToken && ids.length < LIMIT);
  console.log();
  return ids.slice(0, LIMIT);
}

async function main() {
  const auth = await authorize(SCOPES);
  const gmail = google.gmail({ version: "v1", auth });
  const calendar = google.calendar({ version: "v3", auth });
  const seen = state.load();

  const all = await listAll(gmail);
  const todo = all.filter((id) => !seen[id]).reverse(); // oldest first
  console.log(`Total: ${all.length}, already processed: ${all.length - todo.length}, to process: ${todo.length}`);
  if (DRY) return;

  await db.initSchema();
  const counts = {};
  for (let i = 0; i < todo.length; i++) {
    try {
      await processMessage(gmail, calendar, todo[i], seen);
    } catch (err) {
      console.error(`  error ${todo[i]}: ${err.message}`);
      seen[todo[i]] = { status: "error", error: err.message };
    }
    const st = seen[todo[i]]?.status || "?";
    counts[st] = (counts[st] || 0) + 1;
    state.save(seen);
    if ((i + 1) % 25 === 0) console.log(`--- ${i + 1}/${todo.length}`, counts);
  }
  console.log("DONE", counts, `calendar: ${CALENDAR_ID}`);
  process.exit(0);
}

main().catch((e) => { console.error("Fatal:", e.message); process.exit(1); });
