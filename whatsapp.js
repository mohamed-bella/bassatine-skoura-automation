const path = require("path");
const pino = require("pino");
const qrcode = require("qrcode-terminal");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
} = require("@whiskeysockets/baileys");

const AUTH_DIR = path.join(__dirname, "wa_auth");

let sockPromise = null;
let resolvedJid = null;
let reconnectDelayMs = 2000;

async function resolveOwnerJid(sock, number) {
  if (resolvedJid) return resolvedJid;

  const digits = String(number).replace(/[^\d]/g, "");
  const [result] = await sock.onWhatsApp(digits);

  if (!result || !result.exists) {
    throw new Error(`Number ${digits} has no WhatsApp account`);
  }

  resolvedJid = result.lid || result.jid;
  return resolvedJid;
}

function connect() {
  return new Promise((resolve, reject) => {
    (async () => {
      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      const { version } = await fetchLatestBaileysVersion();

      const sock = makeWASocket({
        auth: state,
        version,
        logger: pino({ level: "silent" }),
      });

      sock.ev.on("creds.update", saveCreds);

      sock.ev.on("connection.update", (update) => {
        const { connection, qr, lastDisconnect } = update;

        if (qr) {
          console.log("\nScan this QR with WhatsApp (Linked devices -> Link a device):\n");
          qrcode.generate(qr, { small: true });
        }

        if (connection === "open") {
          console.log("WhatsApp connected.");
          reconnectDelayMs = 2000;
          resolve(sock);
        }

        if (connection === "close") {
          const code = lastDisconnect?.error?.output?.statusCode;
          console.log(`WhatsApp connection closed (code ${code}).`);
          if (code !== DisconnectReason.loggedOut) {
            const delay = reconnectDelayMs;
            reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30000);
            console.log(`Reconnecting in ${delay}ms...`);
            setTimeout(() => {
              sockPromise = connect();
            }, delay);
          } else {
            resolvedJid = null;
            console.log("Logged out. Delete wa_auth/ and restart to re-link.");
            reject(new Error("WhatsApp logged out"));
          }
        }
      });
    })().catch(reject);
  });
}

function getSocket() {
  if (!sockPromise) sockPromise = connect();
  return sockPromise;
}

async function sendOwnerMessage(text) {
  const number = process.env.OWNER_WHATSAPP_NUMBER;
  if (!number) {
    console.log("OWNER_WHATSAPP_NUMBER not set, skipping WhatsApp notify.");
    return;
  }
  const sock = await getSocket();
  const jid = await resolveOwnerJid(sock, number);
  await sock.sendMessage(jid, { text });
}

module.exports = { getSocket, sendOwnerMessage };
