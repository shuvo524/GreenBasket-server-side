const { MongoClient } = require("mongodb");
const env = require("./env");
const { ApiError } = require("../utils/helpers");

// Lazily connected so the server boots (and /api/health answers) even when
// MongoDB credentials are missing or the cluster is unreachable.
const uri = env.mongoUri || "mongodb://127.0.0.1:27017/greenbasket";
const client = new MongoClient(uri, { serverSelectionTimeoutMS: 4000, maxPoolSize: 10, minPoolSize: 1, maxIdleTimeMS: 60000, connectTimeoutMS: 4000, socketTimeoutMS: 20000, compressors: ["zlib"] });
const db = client.db(env.dbName);

let connectPromise = null;
let indexesReady = false;

async function ensureIndexes() {
  if (indexesReady) return;
  indexesReady = true;
  const jobs = [
    db.collection("products").createIndex({ name: "text", description: "text", category: "text" }),
    db.collection("products").createIndex({ category: 1, storeId: 1 }),
    db.collection("orders").createIndex({ customerId: 1, createdAt: -1 }),
    db.collection("orders").createIndex({ storeId: 1, createdAt: -1 }),
    db.collection("orders").createIndex({ orderNumber: 1 }, { unique: true }),
    db.collection("carts").createIndex({ customerId: 1 }, { unique: true }),
    db.collection("wishlists").createIndex({ customerId: 1 }, { unique: true }),
    db.collection("coupons").createIndex({ code: 1 }, { unique: true }),
    db.collection("reviews").createIndex({ productId: 1, userId: 1 }, { unique: true }),
    db.collection("transactions").createIndex({ createdAt: -1 }),
    db.collection("stores").createIndex({ managerId: 1 }),
    db.collection("newsletterSubscribers").createIndex({ email: 1 }, { unique: true }),
    db.collection("transactions").createIndex({ orderId: 1 }),
    db.collection("user").createIndex({ role: 1, status: 1 }),
    db.collection("transactions").createIndex({ transactionId: 1 }, { unique: true }),
    db.collection("rateLimits").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection("orders").createIndex({ stripeSessionId: 1 }),
  ];
  await Promise.allSettled(jobs);
}

async function getDb() {
  if (!env.mongoUri) throw new ApiError(503, "Database is not configured (MONGODB_URI missing)");
  if (!connectPromise) {
    connectPromise = client.connect().catch((err) => {
      connectPromise = null;
      throw err;
    });
  }
  try {
    await connectPromise;
  } catch {
    throw new ApiError(503, "Database connection failed. Please try again shortly.");
  }
  ensureIndexes().catch(() => {});
  return db;
}

const col = async (name) => (await getDb()).collection(name);

module.exports = { client, db, getDb, col, isConfigured: () => Boolean(env.mongoUri) };
