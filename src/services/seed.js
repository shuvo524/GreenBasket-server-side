/**
 * GreenBasket seed: categories, 3 stores, 27 products, coupons, demo users.
 * Run: npm run seed   (requires MONGODB_URI + SEED_*_PASSWORD in .env)
 * Demo users are created through Better Auth sign-up, then roles are set.
 * Re-running refreshes catalogue data and keeps existing users/orders.
 */
const { getDb } = require("../config/db");
const { getAuth } = require("../config/auth");
const { slugify } = require("../utils/helpers");

const img = (id) => `https://images.unsplash.com/${id}?w=800&q=80&auto=format&fit=crop`;

const CATEGORIES = [
  ["Vegetables", "photo-1540420773420-3366772f4999"],
  ["Fruits", "photo-1610832958506-aa56368176cf"],
  ["Dairy & Eggs", "photo-1550583724-b2692b85b150"],
  ["Meat & Fish", "photo-1519708227418-c8fd9a32b7a2"],
  ["Rice & Grains", "photo-1586201375761-83865001e31c"],
  ["Snacks", "photo-1558961363-fa8fdf82db35"],
  ["Beverages", "photo-1544145945-f90425340c7e"],
  ["Household", "photo-1528740561666-dc2479dc08ab"],
];

const STORES = [
  {
    name: "FreshMart Dhaka",
    description: "Farm-fresh vegetables, fruits and daily essentials delivered across Dhaka.",
    image: img("photo-1542838132-92c53300491e"),
    address: "House 12, Road 5, Dhanmondi, Dhaka",
    phone: "01700000001",
  },
  {
    name: "DailyBasket Uttara",
    description: "Your neighbourhood grocery store for rice, dairy, snacks and household needs.",
    image: img("photo-1578911373434-0cb395d2cbfb"),
    address: "Sector 11, Uttara, Dhaka",
    phone: "01700000002",
  },
  {
    name: "GreenLeaf Mirpur",
    description: "Organic-leaning greens, fresh fish and meat with careful cold-chain handling.",
    image: img("photo-1488459716781-31db52582fe9"),
    address: "Mirpur 10, Dhaka",
    phone: "01700000003",
  },
];

// [name, category, storeIndex, unit, price, discountedPrice, stock, imageId, featured]
const PRODUCTS = [
  ["Fresh Tomato", "Vegetables", 0, "1 kg", 80, 65, 120, "photo-1592924357228-91a4daadcfea", true],
  ["Green Chilli", "Vegetables", 0, "250 g", 60, 0, 80, "photo-1596040033229-a9821ebd058d", false],
  ["Cauliflower", "Vegetables", 2, "1 pc", 70, 55, 45, "photo-1510627498534-cf7e9002facc", false],
  ["Spinach Bunch", "Vegetables", 2, "1 bunch", 40, 0, 60, "photo-1576045057995-568f588f82fb", false],
  ["Potato (Deshi)", "Vegetables", 1, "2 kg", 110, 95, 200, "photo-1518977676601-b53f82aba655", true],
  ["Onion", "Vegetables", 1, "1 kg", 90, 0, 4, "photo-1518977956812-cd3dbadaaf31", false],
  ["Banana (Shagor)", "Fruits", 0, "1 dozen", 120, 99, 70, "photo-1571771894821-ce9b6c11b08e", true],
  ["Apple (Fuji)", "Fruits", 0, "1 kg", 320, 280, 55, "photo-1568702846914-96b305d2aaeb", true],
  ["Mango (Himsagar)", "Fruits", 2, "1 kg", 450, 0, 0, "photo-1553279768-865429fa0078", false],
  ["Orange (Malta)", "Fruits", 1, "1 kg", 260, 220, 65, "photo-1547514701-42782101795e", false],
  ["Farm Eggs", "Dairy & Eggs", 1, "12 pcs", 150, 135, 90, "photo-1582722872445-44dc5f7e3c8f", true],
  ["Fresh Milk", "Dairy & Eggs", 0, "1 L", 90, 0, 75, "photo-1550583724-b2692b85b150", false],
  ["Greek Yogurt", "Dairy & Eggs", 0, "500 g", 180, 160, 40, "photo-1488477181946-6428a0291777", false],
  ["Cheddar Cheese", "Dairy & Eggs", 1, "200 g", 340, 0, 25, "photo-1486297678162-eb2a19b0a32d", false],
  ["Broiler Chicken", "Meat & Fish", 2, "1 kg", 280, 250, 35, "photo-1587593810167-a84920ea0781", true],
  ["Beef (Bone-in)", "Meat & Fish", 2, "1 kg", 750, 0, 20, "photo-1607623814075-e51df1bdc82f", false],
  ["Rui Fish", "Meat & Fish", 2, "1 kg", 420, 380, 3, "photo-1615141982883-c7ad0e69fd62", false],
  ["Miniket Rice", "Rice & Grains", 1, "5 kg", 380, 350, 100, "photo-1586201375761-83865001e31c", true],
  ["Red Lentils (Masoor Dal)", "Rice & Grains", 1, "1 kg", 140, 0, 85, "photo-1631452180519-c014fe946bc7", false],
  ["Whole Wheat Flour (Atta)", "Rice & Grains", 0, "2 kg", 130, 115, 60, "photo-1610725664285-7c57e6eeac3f", false],
  ["Potato Chips", "Snacks", 1, "150 g", 60, 0, 150, "photo-1566478989037-eec170784d0b", false],
  ["Roasted Peanuts", "Snacks", 0, "500 g", 160, 140, 50, "photo-1567892737950-30c4db37cd89", false],
  ["Orange Juice", "Beverages", 0, "1 L", 140, 120, 65, "photo-1600271886742-f049cd451bba", true],
  ["Green Tea", "Beverages", 2, "100 g", 220, 0, 45, "photo-1564890369478-c89ca6d9cde9", false],
  ["Dishwashing Liquid", "Household", 1, "500 ml", 110, 95, 80, "photo-1528740561666-dc2479dc08ab", false],
  ["Laundry Detergent", "Household", 1, "1 kg", 240, 0, 55, "photo-1626806787461-102c1bfaaea1", false],
  ["Honey (Pure)", "Snacks", 2, "500 g", 550, 480, 30, "photo-1558642452-9d2a7deb7f62", true],
];

// Demo reviews (seed only) so popular products show real ratings.
const SEED_REVIEWS = [
  { productName: "Fresh Tomato", rating: 5, comment: "Very fresh and juicy, perfect for cooking and salads." },
  { productName: "Farm Eggs", rating: 5, comment: "Clean, fresh eggs and none were broken. Will order again." },
  { productName: "Miniket Rice", rating: 4, comment: "Good quality rice, cooks nicely. Delivery was on time." },
  { productName: "Honey (Pure)", rating: 5, comment: "Thick, pure honey with a lovely natural taste." },
  { productName: "Banana (Shagor)", rating: 4, comment: "Sweet and ripe, just right for breakfast." },
  { productName: "Broiler Chicken", rating: 5, comment: "Fresh and well cleaned, ready to cook straight away." },
];

async function ensureDemoUser(db, { name, email, password, role, storeId }) {
  const users = db.collection("user");
  let user = await users.findOne({ email });
  if (!user) {
    if (!password) {
      console.warn(`Skipping ${email}: seed password env is not set`);
      return null;
    }
    const auth = await getAuth();
    await auth.api.signUpEmail({
      body: { name, email, password, role: role === "manager" ? "manager" : "customer" },
    });
    user = await users.findOne({ email });
  }
  if (user) {
    await users.updateOne(
      { _id: user._id },
      { $set: { role, status: "active", ...(storeId ? { storeId } : {}) } }
    );
    console.log(`Demo user ready: ${email} (${role})`);
  }
  return user;
}

async function runSeed(passwords = {}) {
  const db = await getDb();

  const categories = db.collection("categories");
  for (const [name, imageId] of CATEGORIES) {
    await categories.updateOne(
      { name },
      { $set: { name, slug: slugify(name), image: img(imageId) } },
      { upsert: true }
    );
  }
  console.log(`Categories: ${CATEGORIES.length}`);

  const storesCol = db.collection("stores");
  const stores = [];
  for (const store of STORES) {
    await storesCol.updateOne(
      { name: store.name },
      { $set: { ...store, slug: slugify(store.name), isActive: true }, $setOnInsert: { createdAt: new Date() } },
      { upsert: true }
    );
    stores.push(await storesCol.findOne({ name: store.name }));
  }
  console.log(`Stores: ${stores.length}`);

  const productsCol = db.collection("products");
  for (const [name, category, storeIdx, unit, price, discountedPrice, stock, imageId, isFeatured] of PRODUCTS) {
    const store = stores[storeIdx];
    await productsCol.updateOne(
      { name, storeId: String(store._id) },
      {
        $set: {
          name,
          slug: slugify(name),
          description: `${name} — fresh quality from ${store.name}, carefully packed for home delivery.`,
          category,
          storeId: String(store._id),
          storeName: store.name,
          image: img(imageId),
          unit,
          price,
          discountedPrice,
          stock,
          isFeatured,
        },
        $setOnInsert: { ratingAvg: 0, ratingCount: 0, createdAt: new Date() },
      },
      { upsert: true }
    );
  }
  console.log(`Products: ${PRODUCTS.length}`);

  const coupons = db.collection("coupons");
  const couponData = [
    { code: "WELCOME10", discountType: "percent", discountValue: 10, minOrder: 500, maxDiscount: 200, usageLimit: 100 },
    { code: "FRESH50", discountType: "flat", discountValue: 50, minOrder: 800, maxDiscount: 0, usageLimit: 100 },
  ];
  for (const coupon of couponData) {
    await coupons.updateOne(
      { code: coupon.code },
      {
        $set: { ...coupon, isActive: true, expiresAt: new Date(Date.now() + 90 * 24 * 3600 * 1000) },
        $setOnInsert: { usedCount: 0, createdAt: new Date() },
      },
      { upsert: true }
    );
  }
  console.log(`Coupons: ${couponData.length}`);

  const manager = await ensureDemoUser(db, {
    name: "GreenBasket Manager",
    email: "manager@greenbasket.com",
    password: passwords.manager || process.env.SEED_MANAGER_PASSWORD,
    role: "manager",
    storeId: String(stores[0]._id),
  });
  if (manager) {
    // The demo manager runs every seeded store, so an order placed at
    // any store can be advanced from the manager dashboard.
    await storesCol.updateMany(
      { _id: { $in: stores.map((store) => store._id) } },
      { $set: { managerId: String(manager._id), managerName: manager.name } }
    );
  }
  await ensureDemoUser(db, {
    name: "GreenBasket Admin",
    email: "admin@greenbasket.com",
    password: passwords.admin || process.env.SEED_ADMIN_PASSWORD,
    role: "admin",
  });
  const customer = await ensureDemoUser(db, {
    name: "GreenBasket Customer",
    email: "customer@greenbasket.com",
    password: passwords.customer || process.env.SEED_CUSTOMER_PASSWORD,
    role: "customer",
  });

  if (customer) {
    const reviews = db.collection("reviews");
    let seededReviews = 0;
    for (const review of SEED_REVIEWS) {
      const product = await productsCol.findOne({ name: review.productName });
      if (!product) continue;
      await reviews.updateOne(
        { productId: String(product._id), userId: String(customer._id) },
        {
          $set: {
            productId: String(product._id),
            userId: String(customer._id),
            userName: customer.name,
            userImage: customer.image || "",
            rating: review.rating,
            comment: review.comment,
            updatedAt: new Date(),
          },
          $setOnInsert: { createdAt: new Date() },
        },
        { upsert: true }
      );
      const [agg] = await reviews
        .aggregate([
          { $match: { productId: String(product._id) } },
          { $group: { _id: null, avg: { $avg: "$rating" }, count: { $sum: 1 } } },
        ])
        .toArray();
      await productsCol.updateOne(
        { _id: product._id },
        { $set: { ratingAvg: Math.round((agg?.avg || 0) * 10) / 10, ratingCount: agg?.count || 0 } }
      );
      seededReviews += 1;
    }
    console.log(`Seed reviews: ${seededReviews}`);
  }

  console.log("Seed complete.");
}

module.exports = { runSeed, CATEGORIES, PRODUCTS, SEED_REVIEWS, img };
