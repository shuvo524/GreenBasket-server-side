require("dotenv").config();

const env = {
  port: Number(process.env.PORT) || 5000,
  mongoUri: process.env.MONGODB_URI || "",
  dbName: process.env.DB_NAME || "greenbasket",
  authSecret: process.env.BETTER_AUTH_SECRET || "dev-only-change-me",
  // Auth is exposed on the CLIENT url (client rewrites /api/auth/* here).
  authUrl: process.env.BETTER_AUTH_URL || "http://localhost:3000",
  clientUrl: (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, ""),
  googleClientId: process.env.GOOGLE_CLIENT_ID || "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
  imgbbApiKey: process.env.IMGBB_API_KEY || "",
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  geminiModel: process.env.GEMINI_MODEL || "gemini-2.0-flash",
};

module.exports = env;
