const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";

const SYSTEM_PROMPT = `You read hotel-related emails for a small guesthouse. Classify each email's reservation status.

OTA platforms = Booking.com, Agoda, Airbnb, Expedia, Hotels.com, and similar booking sites.
Direct = guest emailing the hotel directly (gmail, yahoo, outlook, or any non-OTA address), not through a platform.

Statuses:
- "confirmed": an OTA sent a NEW BOOKING notification email (OTAs only send these for real confirmed bookings — trust them by default). Needs concrete checkin date.
- "modified": an OTA sent a notice that an EXISTING booking's dates/room/details changed (same booking_id as before, new dates). Not a cancellation, not a brand new booking.
- "pending_confirmation": a DIRECT email (not via an OTA) where a guest is asking to book / requesting a reservation with concrete or near-concrete dates. This is NOT auto-confirmed — the owner must manually reply "I confirm" to that email before it counts as confirmed.
- "cancelled": an existing booking was cancelled (OTA or direct).
- "other": anything else — OTA guest chat messages/inquiries, marketing, reviews, reminders, delivery failures, unrelated mail, or direct emails with no concrete booking request.

Respond with STRICT JSON only, no markdown, matching this shape:
{
  "status": "confirmed" | "modified" | "pending_confirmation" | "cancelled" | "other",
  "source": string,            // e.g. "Booking.com", "Agoda", "Expedia", "Airbnb", "Direct", "Unknown"
  "booking_id": string|null,
  "guest_name": string|null,
  "checkin_date": string|null,   // YYYY-MM-DD
  "checkout_date": string|null,  // YYYY-MM-DD
  "room_type": string|null,
  "guests_count": number|null,
  "notes": string|null
}
If any field unknown, use null. For "pending_confirmation", still fill in checkin_date/guest_name etc from what the guest wrote, even if approximate. For "modified", booking_id must match the original booking so it can be matched up.`;

const REPLY_SYSTEM_PROMPT = `You read a hotel owner's reply to their own email thread about a pending direct reservation request.
Decide the owner's intent:
- "confirm": owner clearly approves/confirms the booking (e.g. "I confirm", "yes confirmed", "ok go ahead", "approved").
- "decline": owner clearly rejects/cancels/refuses the request (e.g. "cancel this", "no availability", "I confirm we cannot host them", "decline").
- "unclear": anything else — a question, a note, small talk, or ambiguous text that isn't a clear yes/no on the booking itself.

Watch out: the word "confirm" can appear in a declining sentence (e.g. "I confirm I want to cancel this"). Judge the OVERALL intent, not just keyword presence.

Respond with STRICT JSON only: { "intent": "confirm" | "decline" | "unclear" }`;

async function callDeepSeek(messages, { temperature = 0, retries = 2 } = {}) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("DEEPSEEK_API_KEY not set in .env");

  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(DEEPSEEK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: "deepseek-chat",
          messages,
          response_format: { type: "json_object" },
          temperature,
        }),
      });

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`DeepSeek API error ${res.status}: ${text}`);
      }

      const data = await res.json();
      const content = data.choices[0].message.content;
      return JSON.parse(content);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const delayMs = 1000 * 2 ** attempt;
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastErr;
}

async function classifyEmail({ subject, from, date, bodyText }) {
  const userContent = `From: ${from}\nDate: ${date}\nSubject: ${subject}\n\nBody:\n${bodyText.slice(0, 6000)}`;
  return callDeepSeek([
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: userContent },
  ]);
}

async function classifyOwnerReply({ bodyText }) {
  const userContent = `Owner's reply text:\n${bodyText.slice(0, 2000)}`;
  return callDeepSeek([
    { role: "system", content: REPLY_SYSTEM_PROMPT },
    { role: "user", content: userContent },
  ]);
}

module.exports = { classifyEmail, classifyOwnerReply };
