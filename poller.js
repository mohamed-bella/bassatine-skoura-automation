require("dotenv").config();

// WhatsApp (libsignal) occasionally throws from internal async retry/decrypt paths
// outside any call stack we control. Never let that kill Gmail polling / calendar / DB.
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception (continuing):", err.message);
});
process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection (continuing):", err?.message || err);
});

const { google } = require("googleapis");
const { authorize } = require("./auth");
const { classifyEmail, classifyOwnerReply } = require("./deepseek");
const state = require("./state");
const db = require("./db");
const { sendOwnerMessage } = require("./whatsapp");
const { checkWeeklyReport } = require("./weekly-report");
const { checkDailyDigest } = require("./daily-digest");

const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.events",
];

const CALENDAR_ID = process.env.CALENDAR_ID || "primary";
const LOOKBACK_DAYS = Number(process.env.LOOKBACK_DAYS || 1);

// Accepts plain milliseconds ("60000") or a shorthand duration ("30s", "5m", "1h", "2h").
function parseDuration(value, fallbackMs) {
  if (!value) return fallbackMs;

  const match = String(value).trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i);
  if (!match) {
    console.error(`Invalid duration "${value}", falling back to ${fallbackMs}ms`);
    return fallbackMs;
  }

  const amount = parseFloat(match[1]);
  const unit = (match[2] || "ms").toLowerCase();
  const unitMs = { ms: 1, s: 1000, m: 60000, h: 3600000 }[unit];

  return amount * unitMs;
}

const POLL_INTERVAL_MS = parseDuration(process.env.POLL_INTERVAL || process.env.POLL_INTERVAL_MS, 60000);

function decodeBase64Url(data) {
  return Buffer.from(data, "base64").toString("utf8");
}

function stripHtml(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractBodyText(payload) {
  if (!payload) return "";

  if (payload.body?.data && (payload.mimeType === "text/plain" || payload.mimeType === "text/html")) {
    const decoded = decodeBase64Url(payload.body.data);
    return payload.mimeType === "text/html" ? stripHtml(decoded) : decoded;
  }

  if (payload.parts) {
    const plainPart = payload.parts.find((p) => p.mimeType === "text/plain" && p.body?.data);
    if (plainPart) return decodeBase64Url(plainPart.body.data);

    const htmlPart = payload.parts.find((p) => p.mimeType === "text/html" && p.body?.data);
    if (htmlPart) return stripHtml(decodeBase64Url(htmlPart.body.data));

    for (const part of payload.parts) {
      const nested = extractBodyText(part);
      if (nested) return nested;
    }
  }

  return "";
}

function getHeader(headers, name) {
  return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "";
}

function toISODate(d) {
  return new Date(d).toISOString().slice(0, 10);
}

// Guards against AI misreads producing an inverted or missing checkout date.
function sanitizeDates(checkinDate, checkoutDate) {
  if (!checkinDate) return { checkinDate: null, checkoutDate: null };

  const checkin = new Date(checkinDate);
  if (Number.isNaN(checkin.getTime())) return { checkinDate: null, checkoutDate: null };

  let checkout = checkoutDate ? new Date(checkoutDate) : null;
  if (!checkout || Number.isNaN(checkout.getTime()) || checkout <= checkin) {
    checkout = new Date(checkin);
    checkout.setDate(checkout.getDate() + 1);
  }

  return { checkinDate: toISODate(checkin), checkoutDate: toISODate(checkout) };
}

async function createCalendarEvent(calendar, info, messageId) {
  const { checkinDate, checkoutDate } = sanitizeDates(info.checkin_date, info.checkout_date);

  const event = {
    summary: `Reservation: ${info.guest_name || "Unknown guest"} (${info.source || "Unknown"})`,
    description: [
      info.booking_id ? `Booking ID: ${info.booking_id}` : null,
      info.room_type ? `Room: ${info.room_type}` : null,
      info.guests_count ? `Guests: ${info.guests_count}` : null,
      info.notes || null,
      `Gmail message ID: ${messageId}`,
    ]
      .filter(Boolean)
      .join("\n"),
    start: { date: checkinDate },
    end: { date: checkoutDate },
  };

  const res = await calendar.events.insert({
    calendarId: CALENDAR_ID,
    requestBody: event,
  });

  return { eventId: res.data.id, checkinDate, checkoutDate };
}

async function updateCalendarEventDates(calendar, eventId, checkinDate, checkoutDate) {
  await calendar.events.patch({
    calendarId: CALENDAR_ID,
    eventId,
    requestBody: {
      start: { date: checkinDate },
      end: { date: checkoutDate },
    },
  });
}

async function handleCancellation(calendar, classification, seen, messageId) {
  console.log(`  cancellation detected (booking_id: ${classification.booking_id || "n/a"})`);

  if (!classification.booking_id) {
    console.log("  cancellation email has no booking_id, can't match it to a reservation");
    seen[messageId] = { status: "cancelled", classification };
    return;
  }

  try {
    const rows = await db.markCancelledByBookingId(classification.booking_id);
    if (rows.length === 0) {
      console.log("  no matching confirmed reservation found for this booking_id, nothing to update");
      seen[messageId] = { status: "cancelled", classification };
      return;
    }

    const row = rows[0];

    if (row.calendar_event_id) {
      try {
        await calendar.events.delete({ calendarId: CALENDAR_ID, eventId: row.calendar_event_id });
        console.log(`  calendar event ${row.calendar_event_id} deleted`);
      } catch (err) {
        console.error(`  calendar delete failed: ${err.message}`);
      }
    }

    await sendOwnerMessage(
      `Reservation CANCELLED\nGuest: ${row.guest_name || "n/a"}\nBooking ID: ${classification.booking_id}\nCheck-in: ${toISODate(row.checkin_date)}`
    );
  } catch (err) {
    console.error(`  db/whatsapp error: ${err.message}`);
  }

  seen[messageId] = { status: "cancelled", classification };
}

async function handleModification(calendar, classification, seen, messageId) {
  console.log(`  modification detected (booking_id: ${classification.booking_id || "n/a"})`);

  if (!classification.booking_id || !classification.checkin_date) {
    console.log("  missing booking_id or checkin_date, can't apply modification — skipping");
    seen[messageId] = { status: "incomplete", classification };
    return;
  }

  try {
    const existing = await db.findActiveByBookingId(classification.booking_id);
    if (!existing) {
      console.log("  no matching active reservation for this booking_id — treating as a new confirmed booking instead");
      await handleConfirmed(calendar, classification, seen, messageId, null);
      return;
    }

    const { checkinDate, checkoutDate } = sanitizeDates(classification.checkin_date, classification.checkout_date);

    if (existing.calendar_event_id) {
      try {
        await updateCalendarEventDates(calendar, existing.calendar_event_id, checkinDate, checkoutDate);
        console.log(`  calendar event ${existing.calendar_event_id} updated to ${checkinDate} -> ${checkoutDate}`);
      } catch (err) {
        console.error(`  calendar update failed: ${err.message}`);
      }
    }

    await db.updateReservationDates(existing.id, {
      checkinDate,
      checkoutDate,
      roomType: classification.room_type,
      guestsCount: classification.guests_count,
      notes: classification.notes,
    });

    await sendOwnerMessage(
      [
        "Reservation MODIFIED:",
        `Guest: ${existing.guest_name || "n/a"}`,
        `Booking ID: ${classification.booking_id}`,
        `New check-in: ${checkinDate}`,
        `New check-out: ${checkoutDate}`,
      ].join("\n")
    );

    seen[messageId] = { status: "modified", classification };
  } catch (err) {
    console.error(`  modification handling failed: ${err.message}`);
    seen[messageId] = { status: "error", classification, error: err.message };
  }
}

async function handleConfirmed(calendar, classification, seen, messageId, threadId) {
  if (!classification.checkin_date) {
    console.log("  confirmed reservation but no checkin_date extracted, skipping calendar add");
    seen[messageId] = { status: "incomplete", classification };
    return;
  }

  try {
    // OTAs sometimes resend a "new booking" email for a booking_id we already hold (dupe send / retry).
    // Treat that as a modification instead of creating a second calendar event.
    const existing = await db.findActiveByBookingId(classification.booking_id);
    if (existing) {
      console.log(`  booking_id ${classification.booking_id} already active — treating as modification, not a duplicate`);
      await handleModification(calendar, classification, seen, messageId);
      return;
    }

    const { eventId, checkinDate, checkoutDate } = await createCalendarEvent(calendar, classification, messageId);
    console.log(`  calendar event created: ${eventId} (${checkinDate} -> ${checkoutDate})`);

    await db.insertReservation(
      { ...classification, checkin_date: checkinDate, checkout_date: checkoutDate },
      messageId,
      "confirmed",
      eventId,
      threadId
    );

    // owner is notified by daily-digest.js (morning digest + hourly updates)

    seen[messageId] = { status: "added", classification, eventId };
  } catch (err) {
    console.error(`  calendar/db/whatsapp failed: ${err.message}`);
    seen[messageId] = { status: "error", classification, error: err.message };
  }
}

async function handlePendingConfirmation(classification, seen, messageId, threadId) {
  console.log(`  direct booking request, awaiting owner confirmation (guest: ${classification.guest_name || "n/a"})`);

  if (!classification.checkin_date) {
    console.log("  no checkin_date extracted, skipping (can't track without a date)");
    seen[messageId] = { status: "incomplete", classification };
    return;
  }

  try {
    await db.insertReservation(classification, messageId, "pending", null, threadId);
    console.log('  stored as pending — no WhatsApp sent (owner only gets 100% confirmed bookings); reply "I confirm" or "decline" on the email thread.');
    seen[messageId] = { status: "pending", classification };
  } catch (err) {
    console.error(`  db failed: ${err.message}`);
    seen[messageId] = { status: "error", classification, error: err.message };
  }
}

async function processMessage(gmail, calendar, messageId, seen) {
  const msg = await gmail.users.messages.get({
    userId: "me",
    id: messageId,
    format: "full",
  });

  const headers = msg.data.payload.headers;
  const subject = getHeader(headers, "Subject");
  const from = getHeader(headers, "From");
  const date = getHeader(headers, "Date");
  const bodyText = extractBodyText(msg.data.payload);

  console.log(`\n[check] ${date} | ${from} | ${subject}`);

  let classification;
  try {
    classification = await classifyEmail({ subject, from, date, bodyText });
  } catch (err) {
    console.error(`  classify failed: ${err.message}`);
    seen[messageId] = { status: "error", error: err.message };
    return;
  }

  switch (classification.status) {
    case "cancelled":
      await handleCancellation(calendar, classification, seen, messageId);
      return;
    case "modified":
      await handleModification(calendar, classification, seen, messageId);
      return;
    case "pending_confirmation":
      await handlePendingConfirmation(classification, seen, messageId, msg.data.threadId);
      return;
    case "confirmed":
      await handleConfirmed(calendar, classification, seen, messageId, msg.data.threadId);
      return;
    default:
      console.log(`  not a reservation (source: ${classification.source || "n/a"})`);
      seen[messageId] = { status: "skipped", classification };
  }
}

async function checkPendingConfirmations(gmail, calendar) {
  let pending;
  try {
    pending = await db.getPendingReservations();
  } catch (err) {
    console.error(`  pending-check db error: ${err.message}`);
    return;
  }

  for (const row of pending) {
    if (!row.thread_id) continue;

    let thread;
    try {
      thread = await gmail.users.threads.get({ userId: "me", id: row.thread_id, format: "full" });
    } catch (err) {
      console.error(`  thread fetch failed for ${row.thread_id}: ${err.message}`);
      continue;
    }

    const messages = thread.data.messages || [];
    const sentReplies = messages.filter((m) => (m.labelIds || []).includes("SENT"));
    const latestReply = sentReplies[sentReplies.length - 1];

    if (!latestReply) continue;
    if (row.last_reply_message_id === latestReply.id) continue; // already judged, was unclear — don't re-spend tokens

    const replyBody = extractBodyText(latestReply.payload);

    let intent;
    try {
      const result = await classifyOwnerReply({ bodyText: replyBody });
      intent = result.intent;
    } catch (err) {
      console.error(`  reply classify failed for thread ${row.thread_id}: ${err.message}`);
      continue;
    }

    if (intent === "unclear") {
      await db.markReplyChecked(row.id, latestReply.id);
      continue;
    }

    console.log(`\n[reply] owner ${intent === "confirm" ? "CONFIRMED" : "DECLINED"} thread ${row.thread_id} (guest: ${row.guest_name || "n/a"})`);

    if (intent === "decline") {
      try {
        await db.declinePendingById(row.id);
        console.log("  marked declined.");
      } catch (err) {
        console.error(`  decline flow failed: ${err.message}`);
      }
      continue;
    }

    try {
      const { checkinDate, checkoutDate } = sanitizeDates(toISODate(row.checkin_date), row.checkout_date ? toISODate(row.checkout_date) : null);

      const { eventId } = await createCalendarEvent(
        calendar,
        {
          guest_name: row.guest_name,
          source: row.source,
          booking_id: row.booking_id,
          room_type: row.room_type,
          guests_count: row.guests_count,
          notes: row.notes,
          checkin_date: checkinDate,
          checkout_date: checkoutDate,
        },
        row.message_id
      );

      await db.confirmPendingById(row.id, eventId);

      await sendOwnerMessage(
        [
          "Direct reservation CONFIRMED (added to calendar):",
          `Guest: ${row.guest_name || "n/a"}`,
          `Check-in: ${checkinDate}`,
          `Check-out: ${checkoutDate}`,
        ].join("\n")
      );

      console.log(`  calendar event created: ${eventId}`);
    } catch (err) {
      console.error(`  confirm flow failed: ${err.message}`);
    }
  }
}

async function listRecentMessages(gmail) {
  let messages = [];
  let pageToken;

  do {
    const res = await gmail.users.messages.list({
      userId: "me",
      maxResults: 100,
      labelIds: ["INBOX"],
      q: `newer_than:${LOOKBACK_DAYS}d`,
      pageToken,
    });
    messages = messages.concat(res.data.messages || []);
    pageToken = res.data.nextPageToken;
  } while (pageToken);

  return messages;
}

async function pollOnce(gmail, calendar, seen) {
  const messages = await listRecentMessages(gmail);
  const newOnes = messages.filter((m) => !seen[m.id]);

  if (newOnes.length === 0) {
    console.log(`[${new Date().toISOString()}] no new messages`);
    return;
  }

  console.log(`[${new Date().toISOString()}] ${newOnes.length} new message(s)`);

  for (const m of newOnes.reverse()) {
    try {
      await processMessage(gmail, calendar, m.id, seen);
    } catch (err) {
      console.error(`  unexpected error processing ${m.id}: ${err.message}`);
      seen[m.id] = { status: "error", error: err.message };
    }
    state.save(seen);
  }
}

async function pollCycle(gmail, calendar, seen) {
  await pollOnce(gmail, calendar, seen);
  await checkPendingConfirmations(gmail, calendar);
  await checkWeeklyReport();
  await checkDailyDigest().catch((err) => console.error("[daily-digest] failed:", err.message));
}

async function main() {
  await db.initSchema();

  const auth = await authorize(SCOPES);
  const gmail = google.gmail({ version: "v1", auth });
  const calendar = google.calendar({ version: "v3", auth });
  const seen = state.load();

  console.log(`Polling every ${POLL_INTERVAL_MS}ms, calendar: ${CALENDAR_ID}`);

  try {
    await pollCycle(gmail, calendar, seen);
  } catch (err) {
    console.error("Initial poll cycle failed, will keep retrying on interval:", err.message);
  }

  setInterval(() => {
    pollCycle(gmail, calendar, seen).catch((err) => console.error("poll error:", err.message));
  }, POLL_INTERVAL_MS);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Fatal:", err.message);
    process.exit(1);
  });
}

module.exports = { processMessage, SCOPES, CALENDAR_ID };
