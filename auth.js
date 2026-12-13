const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { google } = require("googleapis");

const CRED_PATH = path.join(
  __dirname,
  "client_secret_2_281090517912-8e69fv68t9gqh6qfbdga2ic18dtt646c.apps.googleusercontent.com.json"
);
const TOKEN_PATH = path.join(__dirname, "token.json");

function loadOAuthClient() {
  const { client_id, client_secret, redirect_uris } = JSON.parse(
    fs.readFileSync(CRED_PATH, "utf8")
  ).web;
  return new google.auth.OAuth2(client_id, client_secret, redirect_uris[0]);
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (ans) => { rl.close(); resolve(ans.trim()); }));
}

function persistRefreshedTokens(oAuth2Client, savedScope) {
  oAuth2Client.on("tokens", (tokens) => {
    try {
      const existing = fs.existsSync(TOKEN_PATH) ? JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8")) : {};
      const merged = { ...existing, ...tokens, scope: tokens.scope || savedScope || existing.scope };
      if (!merged.refresh_token && existing.refresh_token) merged.refresh_token = existing.refresh_token;
      fs.writeFileSync(TOKEN_PATH, JSON.stringify(merged, null, 2));
    } catch (err) {
      console.error("Failed to persist refreshed token:", err.message);
    }
  });
}

async function authorize(scopes) {
  const oAuth2Client = loadOAuthClient();

  if (fs.existsSync(TOKEN_PATH)) {
    const saved = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8"));
    const savedScopes = (saved.scope || "").split(" ").filter(Boolean);
    const hasAll = scopes.every((s) => savedScopes.includes(s));
    if (hasAll) {
      oAuth2Client.setCredentials(saved);
      persistRefreshedTokens(oAuth2Client, saved.scope);
      return oAuth2Client;
    }
    console.log("Saved token missing required scope(s), re-auth needed:");
    console.log("  have:", savedScopes.join(", ") || "(none)");
    console.log("  need:", scopes.join(", "));
  }

  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: "offline",
    scope: scopes,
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
  persistRefreshedTokens(oAuth2Client, tokens.scope);
  return oAuth2Client;
}

module.exports = { authorize, TOKEN_PATH };
