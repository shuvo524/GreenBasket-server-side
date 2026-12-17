const express = require("express");
const { runSeed } = require("../services/seed");
const { getDb } = require("../config/db");

const router = express.Router();

// One-time catalogue/demo seed. Inert unless SEED_SECRET is configured,
// and refuses to run again once products exist.
router.post("/seed", async (req, res, next) => {
  try {
    const secret = process.env.SEED_SECRET;
    if (!secret || req.get("x-seed-secret") !== secret) {
      return res.status(404).json({ success: false, message: "Not found" });
    }
    const db = await getDb();
    const existing = await db.collection("products").countDocuments();
    if (existing > 0) {
      return res.json({ success: true, message: "Already seeded", data: { products: existing } });
    }
    const { admin, manager, customer } = req.body || {};
    if (!admin || !manager || !customer) {
      return res.status(400).json({ success: false, message: "Demo passwords required" });
    }
    await runSeed({ admin, manager, customer });
    const products = await db.collection("products").countDocuments();
    const users = await db.collection("user").countDocuments();
    return res.json({ success: true, message: "Seed complete", data: { products, users } });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
