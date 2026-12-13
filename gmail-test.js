const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { google } = require("googleapis");

const CRED_PATH = path.join(
  __dirname,
  "client_secret_2_281090517912-8e69fv68t9gqh6qfbdga2ic18dtt646c.apps.googleusercontent.com.json"
);
const TOKEN_PATH = path.join(__dirname, "token.json");
const SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"];

function loadCreds() {
  const { client_id, client_secret, redirect_uris } = JSON.parse(
    fs.readFileSync(CRED_PATH, "utf8")
  ).web;
  return new google.auth.OAuth2(client_id, client_secret, redirect_uris[0]);
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (ans) => { rl.close(); resolve(ans.trim()); }));
}

async function getAuthedClient() {
  const oAuth2Client = loadCreds();

  if (fs.existsSync(TOKEN_PATH)) {
    oAuth2Client.setCredentials(JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8")));
    return oAuth2Client;
  }

  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: "offline",
    scope: SCOPES,
    prompt: "consent",
  });

  console.log("\n1. Open this URL, log in, approve access:\n");
  console.log(authUrl);
  console.log(
    "\n2. You'll land on automation.bassatine-skoura.com (may show error page) — that's fine."
  );
  console.log('3. Copy the "code" value from the address bar query string and paste below.\n');

  const code = await ask("Paste code here: ");
  const { tokens } = await oAuth2Client.getToken(code.trim());
  oAuth2Client.setCredentials(tokens);
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2));
  console.log("\nToken saved to token.json\n");
  return oAuth2Client;
}

async function main() {
  const auth = await getAuthedClient();
  const gmail = google.gmail({ version: "v1", auth });

  const res = await gmail.users.messages.list({ userId: "me", maxResults: 5 });
  const messages = res.data.messages || [];
  console.log(`Found ${messages.length} messages.\n`);

  for (const m of messages) {
    const msg = await gmail.users.messages.get({
      userId: "me",
      id: m.id,
      format: "metadata",
      metadataHeaders: ["Subject", "From", "Date"],
    });
    const headers = msg.data.payload.headers;
    const get = (name) => headers.find((h) => h.name === name)?.value || "";
    console.log(`- ${get("Date")} | ${get("From")} | ${get("Subject")}`);
  }
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
