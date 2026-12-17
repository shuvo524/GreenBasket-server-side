require("dotenv").config();
const { runSeed } = require("../src/services/seed");
const { client } = require("../src/config/db");
runSeed()
  .then(() => console.log("Seed complete."))
  .catch((err) => { console.error("Seed failed:", err.message); process.exitCode = 1; })
  .finally(() => client.close().catch(() => {}));
