require("dotenv").config();
const { sendOwnerMessage } = require("./whatsapp");

sendOwnerMessage("Test message from reservation bot — WhatsApp link working.")
  .then(() => {
    console.log("Sent.");
    process.exit(0);
  })
  .catch((err) => {
    console.error("Error:", err.message);
    process.exit(1);
  });
