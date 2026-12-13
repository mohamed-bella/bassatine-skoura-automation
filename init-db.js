require("dotenv").config();
const { initSchema, getPool } = require("./db");

initSchema()
  .then(() => {
    console.log("Schema ready: reservations table created (or already existed).");
    return getPool().end();
  })
  .catch((err) => {
    console.error("Error:", err.message);
    process.exit(1);
  });
