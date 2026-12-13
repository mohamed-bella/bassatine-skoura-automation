const { authorize } = require("./auth");

const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.events",
];

authorize(SCOPES)
  .then(() => console.log("Done. token.json now has gmail.readonly + calendar.events."))
  .catch((err) => {
    console.error("Error:", err.message);
    process.exit(1);
  });
