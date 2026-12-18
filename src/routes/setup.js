const express = require("express");
const { getDb } = require("../config/db");
const { CATEGORIES, PRODUCTS, SEED_REVIEWS, img } = require("../services/seed");

const router = express.Router();

/**
 * One-time catalogue cleanup. Inert (404) unless SEED_SECRET is configured
 * and the caller sends it in the x-seed-secret header. Remove this route
 * after it has been called in production.
 *
 * - refreshes product/category images from the seed catalogue (by name)
 * - deletes leftover "GB Test Product*" products
 * - deletes test users (gbtest-* / qa-test-2026@example.com) and their
 *   carts, wishlists, sessions and accounts
 * - inserts the demo seed reviews if no reviews exist yet, keeping
 *   ratingAvg/ratingCount consistent
 */
router.post("/fix-catalogue", async (req, res, next) => {
  try {
    const secret = process.env.SEED_SECRET;
    if (!secret || req.get("x-seed-secret") !== secret) {
      return res.status(404).json({ success: false, message: "Not found" });
    }
    const db = await getDb();
    const counts = {};

    const products = db.collection("products");
    let productImagesUpdated = 0;
    for (const [name, , , , , , , imageId] of PRODUCTS) {
      const result = await products.updateMany({ name }, { $set: { image: img(imageId) } });
      productImagesUpdated += result.modifiedCount;
    }
    counts.productImagesUpdated = productImagesUpdated;

    let categoryImagesUpdated = 0;
    for (const [name, imageId] of CATEGORIES) {
      const result = await db
        .collection("categories")
        .updateMany({ name }, { $set: { image: img(imageId) } });
      categoryImagesUpdated += result.modifiedCount;
    }
    counts.categoryImagesUpdated = categoryImagesUpdated;

    const deletedProducts = await products.deleteMany({ name: /^GB Test Product/ });
    counts.testProductsDeleted = deletedProducts.deletedCount;

    const users = db.collection("user");
    const testUsers = await users
      .find(
        { $or: [{ email: /^gbtest-/ }, { email: "qa-test-2026@example.com" }] },
        { projection: { _id: 1 } }
      )
      .toArray();
    const testUserIds = testUsers.map((u) => String(u._id));
    counts.testUsersDeleted = 0;
    counts.testCartsDeleted = 0;
    counts.testWishlistsDeleted = 0;
    counts.testSessionsDeleted = 0;
    counts.testAccountsDeleted = 0;
    if (testUserIds.length) {
      counts.testCartsDeleted = (
        await db.collection("carts").deleteMany({ customerId: { $in: testUserIds } })
      ).deletedCount;
      counts.testWishlistsDeleted = (
        await db.collection("wishlists").deleteMany({ customerId: { $in: testUserIds } })
      ).deletedCount;
      counts.testSessionsDeleted = (
        await db.collection("session").deleteMany({ userId: { $in: testUserIds } })
      ).deletedCount;
      counts.testAccountsDeleted = (
        await db.collection("account").deleteMany({ userId: { $in: testUserIds } })
      ).deletedCount;
      counts.testUsersDeleted = (
        await users.deleteMany({ _id: { $in: testUsers.map((u) => u._id) } })
      ).deletedCount;
    }

    const reviews = db.collection("reviews");
    // Drop orphan reviews (product deleted) so they cannot block seeding.
    const liveProductIds = (await products.find({}, { projection: { _id: 1 } }).toArray()).map((p) =>
      String(p._id)
    );
    counts.orphanReviewsDeleted = (
      await reviews.deleteMany({ productId: { $nin: liveProductIds } })
    ).deletedCount;
    counts.seedReviewsInserted = 0;
    if ((await reviews.countDocuments()) === 0) {
      const customer = await users.findOne({ email: "customer@greenbasket.com" });
      if (!customer) {
        counts.seedReviewsSkipped = "demo customer not found";
      } else {
        for (const review of SEED_REVIEWS) {
          const product = await products.findOne({ name: review.productName });
          if (!product) continue;
          await reviews.insertOne({
            productId: String(product._id),
            userId: String(customer._id),
            userName: customer.name,
            userImage: customer.image || "",
            rating: review.rating,
            comment: review.comment,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          const [agg] = await reviews
            .aggregate([
              { $match: { productId: String(product._id) } },
              { $group: { _id: null, avg: { $avg: "$rating" }, count: { $sum: 1 } } },
            ])
            .toArray();
          await products.updateOne(
            { _id: product._id },
            {
              $set: {
                ratingAvg: Math.round((agg?.avg || 0) * 10) / 10,
                ratingCount: agg?.count || 0,
              },
            }
          );
          counts.seedReviewsInserted += 1;
        }
      }
    }

    return res.json({ success: true, message: "Catalogue fixed", data: counts });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
