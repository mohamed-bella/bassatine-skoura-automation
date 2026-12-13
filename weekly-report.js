const fs = require("fs");
const path = require("path");
const db = require("./db");
const { sendOwnerMessage } = require("./whatsapp");

const STATE_PATH = path.join(__dirname, "weekly_report_state.json");
const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";

function loadState() {
  if (!fs.existsSync(STATE_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function toISODate(d) {
  return new Date(d).toISOString().slice(0, 10);
}

function startOfWeek(date) {
  const d = new Date(date);
  const day = (d.getDay() + 6) % 7; // Monday = 0
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - day);
  return d;
}

async function buildReportText(rows, weekStart, weekEnd) {
  if (rows.length === 0) {
    return `Weekly check-in report (${toISODate(weekStart)} to ${toISODate(weekEnd)})\n\nNo confirmed check-ins this week.`;
  }

  const simplified = rows.map((r) => ({
    guest_name: r.guest_name,
    source: r.source,
    checkin_date: toISODate(r.checkin_date),
    checkout_date: r.checkout_date ? toISODate(r.checkout_date) : null,
    room_type: r.room_type,
    guests_count: r.guests_count,
    booking_id: r.booking_id,
  }));

  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("DEEPSEEK_API_KEY not set in .env");

  const prompt = `You are preparing a weekly check-in report for a small hotel/guesthouse owner, to be sent over WhatsApp.
Week: ${toISODate(weekStart)} to ${toISODate(weekEnd)}.
Confirmed reservations this week (JSON): ${JSON.stringify(simplified)}

Write a clean, scannable plain-text WhatsApp report:
- One header line with the week range and total number of reservations.
- Grouped by check-in date, one line per guest: guest name, source, room (if known), guests count (if known), checkout date.
- No markdown tables, no code blocks. Light use of dashes/emojis is fine.
- Keep it under 1500 characters.`;

  const res = await fetch(DEEPSEEK_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "deepseek-chat",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.3,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`DeepSeek report error ${res.status}: ${text}`);
  }

  const data = await res.json();
  return data.choices[0].message.content;
}

async function checkWeeklyReport() {
  const now = new Date();
  const isMondayMorning = now.getDay() === 1 && now.getHours() >= 8;
  if (!isMondayMorning) return;

  const weekStart = startOfWeek(now);
  const weekKey = toISODate(weekStart);

  const state = loadState();
  if (state.lastSentWeek === weekKey) return;

  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 7);

  console.log(`\n[weekly-report] generating report for week starting ${weekKey}`);

  try {
    const rows = await db.getConfirmedReservationsInRange(toISODate(weekStart), toISODate(weekEnd));
    const text = await buildReportText(rows, weekStart, weekEnd);
    await sendOwnerMessage(text);
    saveState({ ...state, lastSentWeek: weekKey });
    console.log("[weekly-report] sent.");
  } catch (err) {
    console.error("[weekly-report] failed:", err.message);
  }
}

module.exports = { checkWeeklyReport };
