const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  effectivePrice,
  deliveryCharge,
  couponDiscount,
  priceBreakdown,
  orderNumber,
  slugify,
} = require("../src/utils/helpers");

test("effectivePrice prefers a valid discount", () => {
  assert.equal(effectivePrice({ price: 100, discountedPrice: 80 }), 80);
  assert.equal(effectivePrice({ price: 100, discountedPrice: 0 }), 100);
  assert.equal(effectivePrice({ price: 100, discountedPrice: 120 }), 100);
});

test("delivery charge is 60 below 1000 and free at/above", () => {
  assert.equal(deliveryCharge(500), 60);
  assert.equal(deliveryCharge(999), 60);
  assert.equal(deliveryCharge(1000), 0);
  assert.equal(deliveryCharge(0), 0);
});

test("percent coupon with cap and flat coupon", () => {
  assert.equal(
    couponDiscount({ discountType: "percent", discountValue: 10, maxDiscount: 200, minOrder: 500 }, 1000),
    100
  );
  assert.equal(
    couponDiscount({ discountType: "percent", discountValue: 50, maxDiscount: 200 }, 1000),
    200
  );
  assert.equal(couponDiscount({ discountType: "flat", discountValue: 50, minOrder: 800 }, 900), 50);
});

test("invalid coupons throw", () => {
  assert.throws(() => couponDiscount(null, 1000), /Invalid coupon/);
  assert.throws(
    () => couponDiscount({ discountType: "flat", discountValue: 50, minOrder: 800 }, 500),
    /Minimum order/
  );
  assert.throws(
    () =>
      couponDiscount(
        { discountType: "flat", discountValue: 50, expiresAt: new Date(Date.now() - 1000) },
        1000
      ),
    /expired/
  );
  assert.throws(
    () => couponDiscount({ discountType: "flat", discountValue: 50, usageLimit: 5, usedCount: 5 }, 1000),
    /usage limit/
  );
});

test("priceBreakdown combines subtotal, discount and delivery", () => {
  const items = [{ price: 300, qty: 2 }, { price: 100, qty: 1 }];
  assert.deepEqual(priceBreakdown(items), {
    subtotal: 700,
    discount: 0,
    deliveryCharge: 60,
    total: 760,
  });
  const withCoupon = priceBreakdown(items, { discountType: "percent", discountValue: 10 });
  assert.equal(withCoupon.discount, 70);
  assert.equal(withCoupon.total, 690);
});

test("orderNumber and slugify formats", () => {
  assert.match(orderNumber(() => 0.5), /^GB-\d{6}$/);
  assert.equal(slugify("Dairy & Eggs!"), "dairy-eggs");
});
