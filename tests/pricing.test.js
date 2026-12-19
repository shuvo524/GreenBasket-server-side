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

const {
  orderTransitionError,
  parseInteger,
  isValidPhone,
  isValidEmail,
  passwordError,
  fillSalesByDay,
} = require("../src/utils/helpers");

test("password policy needs 6+ chars with uppercase and lowercase", () => {
  assert.equal(passwordError("Abcdef"), null);
  assert.match(passwordError("abcdef"), /uppercase/);
  assert.match(passwordError("ABCDEF"), /lowercase/);
  assert.match(passwordError("Ab1"), /at least 6/);
  assert.match(passwordError(""), /at least 6/);
});

test("order transitions are forward-only, cancel from non-delivered", () => {
  assert.equal(orderTransitionError("Pending", "Confirmed"), null);
  assert.equal(orderTransitionError("Pending", "Processing"), null);
  assert.equal(orderTransitionError("Processing", "Cancelled"), null);
  assert.match(orderTransitionError("Processing", "Pending"), /backwards/);
  assert.match(orderTransitionError("Delivered", "Cancelled"), /delivered/);
  assert.match(orderTransitionError("Cancelled", "Pending"), /cancelled/);
  assert.match(orderTransitionError("Pending", "Pending"), /already/);
  assert.match(orderTransitionError("Pending", "Bogus"), /Invalid/);
});

test("parseInteger rejects floats and non-numbers", () => {
  assert.equal(parseInteger(3), 3);
  assert.equal(parseInteger("3"), 3);
  assert.equal(parseInteger(0), 0);
  assert.equal(parseInteger(2.5), null);
  assert.equal(parseInteger("2.5"), null);
  assert.equal(parseInteger(""), null);
  assert.equal(parseInteger(true), null);
  assert.equal(parseInteger(undefined), null);
});

test("phone and email validation", () => {
  assert.equal(isValidPhone("01782019073"), true);
  assert.equal(isValidPhone("+880 1782-019073"), true);
  assert.equal(isValidPhone("123"), false);
  assert.equal(isValidPhone("call-me"), false);
  assert.equal(isValidPhone("1234567890123456"), false);
  assert.equal(isValidEmail("a@b.com"), true);
  assert.equal(isValidEmail("a@b"), false);
  assert.equal(isValidEmail(" a@b.com "), true);
});

test("fillSalesByDay returns 14 zero-filled days", () => {
  const now = new Date(Date.UTC(2026, 11, 18, 12));
  const filled = fillSalesByDay([{ _id: "2026-12-18", sales: 500, orders: 2 }], 14, now);
  assert.equal(filled.length, 14);
  assert.deepEqual(filled[0], { _id: "2026-12-05", sales: 0, orders: 0 });
  assert.deepEqual(filled[13], { _id: "2026-12-18", sales: 500, orders: 2 });
});

const { parseMoney, cleanString, isValidImageUrl } = require("../src/utils/helpers");

test("parseInteger rejects coercion tricks", () => {
  assert.equal(parseInteger([2]), null);
  assert.equal(parseInteger({ $gt: 0 }), null);
  assert.equal(parseInteger("0x10"), null);
  assert.equal(parseInteger("1e3"), null);
  assert.equal(parseInteger(" 3 "), 3);
  assert.equal(parseInteger(10 ** 21), null);
});

test("parseMoney accepts paisa amounts, rejects abuse", () => {
  assert.equal(parseMoney(100), 100);
  assert.equal(parseMoney("10.55"), 10.55);
  assert.equal(parseMoney(10.555), null);
  assert.equal(parseMoney(true), null);
  assert.equal(parseMoney([100]), null);
  assert.equal(parseMoney(-5), null);
  assert.equal(parseMoney(1e20), null);
  assert.equal(parseMoney("1e3"), null);
});

test("cleanString and image URL validation", () => {
  assert.equal(cleanString("  Dhaka ", 100), "Dhaka");
  assert.equal(cleanString({ $gt: "" }, 100), null);
  assert.equal(cleanString("x".repeat(101), 100), null);
  assert.equal(isValidImageUrl("https://example.com/a.jpg"), true);
  assert.equal(isValidImageUrl("javascript:alert(1)"), false);
  assert.equal(isValidImageUrl("data:image/svg+xml;base64,PHN2Zz4="), false);
});
