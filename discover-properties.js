require("dotenv").config();
const { google } = require("googleapis");
const { authorize } = require("./auth");

const SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"];
const MAX_MESSAGES = Number(process.env.DISCOVER_MAX || 400);
const BATCH_SIZE = 20;

function getHeader(headers, name) {
  return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "";
}

async function listMessageIds(gmail, max) {
  let ids = [];
  let pageToken;

  do {
    const res = await gmail.users.messages.list({
      userId: "me",
      labelIds: ["INBOX"],
      maxResults: Math.min(100, max - ids.length),
      pageToken,
    });
    ids = ids.concat((res.data.messages || []).map((m) => m.id));
    pageToken = res.data.nextPageToken;
  } while (pageToken && ids.length < max);

  return ids;
}

async function fetchMeta(gmail, id) {
  const msg = await gmail.users.messages.get({
    userId: "me",
    id,
    format: "metadata",
    metadataHeaders: ["Subject", "From"],
  });
  const headers = msg.data.payload.headers;
  return {
    id,
    subject: getHeader(headers, "Subject"),
    from: getHeader(headers, "From"),
    snippet: msg.data.snippet || "",
  };
}

async function extractBatch(items) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  const prompt = `You see a list of email subjects/senders/snippets from a travel agency's inbox that books stays at riads, kasbahs, hotels, guesthouses, auberges, and desert camps across Morocco.
For each item, if it mentions or implies a specific PROPERTY (riad/kasbah/hotel/camp/guesthouse/auberge name) and/or a CITY/REGION in Morocco, extract them. If an item is just marketing, reviews, generic notifications, or mentions no identifiable property/city, return nulls for it.

Items (JSON array, each has "index"):
${JSON.stringify(items)}

Respond with STRICT JSON only: { "results": [ { "index": number, "property_name": string|null, "city": string|null } ] }`;

  const res = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: "deepseek-chat",
      messages: [{ role: "user", content: prompt }],
      response_format: { type: "json_object" },
      temperature: 0,
    }),
  });

  if (!res.ok) throw new Error(`DeepSeek error ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return JSON.parse(data.choices[0].message.content).results || [];
}

function normalizeKey(name) {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

async function main() {
  const auth = await authorize(SCOPES);
  const gmail = google.gmail({ version: "v1", auth });

  console.log(`Listing up to ${MAX_MESSAGES} inbox messages...`);
  const ids = await listMessageIds(gmail, MAX_MESSAGES);
  console.log(`Found ${ids.length} messages. Fetching metadata...`);

  const metas = [];
  for (let i = 0; i < ids.length; i++) {
    try {
      metas.push(await fetchMeta(gmail, ids[i]));
    } catch (err) {
      console.error(`  failed to fetch ${ids[i]}: ${err.message}`);
    }
    if ((i + 1) % 50 === 0) console.log(`  fetched ${i + 1}/${ids.length}`);
  }

  console.log("Extracting property/city mentions via DeepSeek...");
  const registry = new Map(); // normalized key -> { displayName, cities: Set, count, examples: [] }

  for (let i = 0; i < metas.length; i += BATCH_SIZE) {
    const chunk = metas.slice(i, i + BATCH_SIZE).map((m, idx) => ({
      index: i + idx,
      subject: m.subject.slice(0, 200),
      from: m.from,
      snippet: m.snippet.slice(0, 200),
    }));

    let results;
    try {
      results = await extractBatch(chunk);
    } catch (err) {
      console.error(`  batch ${i}-${i + chunk.length} failed: ${err.message}`);
      continue;
    }

    for (const r of results) {
      if (!r.property_name) continue;
      const key = normalizeKey(r.property_name);
      if (!registry.has(key)) {
        registry.set(key, { displayName: r.property_name.trim(), cities: new Set(), count: 0 });
      }
      const entry = registry.get(key);
      entry.count++;
      if (r.city) entry.cities.add(r.city.trim());
    }

    console.log(`  processed ${Math.min(i + BATCH_SIZE, metas.length)}/${metas.length}`);
  }

  console.log("\n=== PROPERTIES FOUND ===\n");
  const sorted = [...registry.values()].sort((a, b) => b.count - a.count);
  if (sorted.length === 0) {
    console.log("No distinct properties detected.");
  } else {
    for (const entry of sorted) {
      const cities = entry.cities.size ? [...entry.cities].join(", ") : "city unknown";
      console.log(`- ${entry.displayName}  (${cities})  — mentioned ${entry.count}x`);
    }
  }
}

main().catch((err) => {
  console.error("Fatal:", err.message);
  process.exit(1);
});
