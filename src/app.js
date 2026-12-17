const express = require("express");
const cors = require("cors");
const env = require("./config/env");
const { getAuth } = require("./config/auth");
const { isConfigured } = require("./config/db");
const { notFound, errorHandler } = require("./middleware/error");

const app = express();
app.set("trust proxy", 1);

app.use(
  cors({
    origin: env.clientUrl,
    credentials: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

app.get("/", (_req, res) =>
  res.json({ success: true, message: "GreenBasket server is running" })
);
app.get("/api/health", (_req, res) =>
  res.json({
    success: true,
    data: {
      status: "ok",
      databaseConfigured: isConfigured(),
      stripeConfigured: Boolean(env.stripeSecretKey),
      geminiConfigured: Boolean(env.geminiApiKey),
      time: new Date().toISOString(),
    },
  })
);

// Stripe webhook needs the raw body — mount before the JSON parser.
app.use("/api/payments", require("./routes/payments"));

// Better Auth handler (client rewrites /api/auth/* to this server).
let authHandlerPromise = null;
app.all("/api/auth/*", async (req, res, next) => {
  try {
    if (!authHandlerPromise) {
      authHandlerPromise = (async () => {
        const { toNodeHandler } = await import("better-auth/node");
        return toNodeHandler(await getAuth());
      })();
    }
    const handler = await authHandlerPromise;
    return handler(req, res);
  } catch (err) {
    return next(err);
  }
});

app.use(express.json({ limit: "12mb" }));

app.use("/api", require("./routes/public"));
app.use("/api/cart", require("./routes/cart"));
app.use("/api/orders", require("./routes/orders"));
app.use("/api", require("./routes/customer"));
app.use("/api/manager", require("./routes/manager"));
app.use("/api/admin", require("./routes/admin"));
app.use("/api/upload", require("./routes/upload"));
app.use("/api/ai", require("./routes/ai"));
app.use("/api/setup", require("./routes/setup"));

app.use(notFound);
app.use(errorHandler);

module.exports = app;
