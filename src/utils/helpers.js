const { ObjectId } = require("mongodb");

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const ok = (res, data, status = 200, extra = {}) =>
  res.status(status).json({ success: true, data, ...extra });

function toObjectId(id) {
  return ObjectId.isValid(id) ? new ObjectId(id) : null;
}

/** Effective selling price of a product. */
function effectivePrice(product) {
  const price = Number(product.price) || 0;
  const discounted = Number(product.discountedPrice) || 0;
  return discounted > 0 && discounted < price ? discounted : price;
}

const DELIVERY_CHARGE = 60;
const FREE_DELIVERY_MIN = 1000;

function deliveryCharge(subtotal) {
  return subtotal >= FREE_DELIVERY_MIN || subtotal <= 0 ? 0 : DELIVERY_CHARGE;
}

/**
 * Coupon discount for a subtotal. Returns {discount} or throws ApiError
 * when the coupon is missing/expired/exhausted/below its minimum.
 */
function couponDiscount(coupon, subtotal, now = new Date()) {
  if (!coupon || coupon.isActive === false) throw new ApiError(400, "Invalid coupon code");
  if (coupon.expiresAt && new Date(coupon.expiresAt) < now)
    throw new ApiError(400, "This coupon has expired");
  if (coupon.usageLimit && (coupon.usedCount || 0) >= coupon.usageLimit)
    throw new ApiError(400, "This coupon has reached its usage limit");
  if (coupon.minOrder && subtotal < coupon.minOrder)
    throw new ApiError(400, `Minimum order of ${coupon.minOrder} BDT is required for this coupon`);
  let discount =
    coupon.discountType === "percent"
      ? Math.round((subtotal * Number(coupon.discountValue || 0)) / 100)
      : Number(coupon.discountValue || 0);
  if (coupon.maxDiscount) discount = Math.min(discount, Number(coupon.maxDiscount));
  return Math.max(0, Math.min(discount, subtotal));
}

/** Full price breakdown for cart items [{price, qty}] + optional coupon. */
function priceBreakdown(items, coupon = null) {
  const subtotal = items.reduce((sum, i) => sum + i.price * i.qty, 0);
  const discount = coupon ? couponDiscount(coupon, subtotal) : 0;
  const charge = deliveryCharge(subtotal - discount);
  return {
    subtotal,
    discount,
    deliveryCharge: charge,
    total: Math.max(0, subtotal - discount + charge),
  };
}

function orderNumber(random = Math.random) {
  return `GB-${String(Math.floor(100000 + random() * 900000))}`;
}

function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function pagination(req, defaultLimit = 12, maxLimit = 60) {
  const page = Math.max(1, parseInteger(req.query.page) || 1);
  const limit = Math.min(
    maxLimit,
    Math.max(1, parseInteger(req.query.limit) || defaultLimit)
  );
  return { page, limit, skip: (page - 1) * limit };
}

const ORDER_STATUSES = [
  "Pending",
  "Confirmed",
  "Processing",
  "Ready for Delivery",
  "Out for Delivery",
  "Delivered",
  "Cancelled",
];

/** Forward-only delivery flow (Cancelled is handled separately). */
const ORDER_FLOW = ORDER_STATUSES.slice(0, -1);

/**
 * Validate an order status change. Returns an error message string,
 * or null when the transition is allowed. Forward moves may skip steps
 * (e.g. Pending -> Processing); backwards moves never may.
 */
function orderTransitionError(from, to) {
  if (!ORDER_STATUSES.includes(to)) return "Invalid order status";
  if (from === to) return `Order is already ${to}`;
  if (from === "Delivered") return "A delivered order cannot be changed";
  if (from === "Cancelled") return "A cancelled order cannot be changed";
  if (to === "Cancelled") return null; // any non-delivered order may cancel
  if (ORDER_FLOW.indexOf(to) < ORDER_FLOW.indexOf(from))
    return `Order cannot move backwards from ${from} to ${to}`;
  return null;
}

/** Aggregation expression for a product's effective (selling) price. */
const EFFECTIVE_PRICE_EXPR = {
  $cond: [
    { $and: [{ $gt: ["$discountedPrice", 0] }, { $lt: ["$discountedPrice", "$price"] }] },
    "$discountedPrice",
    "$price",
  ],
};

/**
 * Parse a value that must be an integer (qty, stock, rating, ...).
 * Accepts integer numbers and integer strings; returns null otherwise
 * (floats, booleans, blank strings, non-numeric values).
 */
function parseInteger(value) {
  // Strict: only integer numbers and plain decimal integer strings.
  // Arrays/objects/booleans and hex/scientific strings ("0x10", "1e3")
  // must not silently coerce into a quantity, stock or rating.
  if (typeof value === "number")
    return Number.isSafeInteger(value) ? value : null;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const num = Number(value.trim());
    return Number.isSafeInteger(num) ? num : null;
  }
  return null;
}

const MAX_MONEY = 10000000; // 1 crore BDT — far above any grocery price/order

/**
 * Parse a money amount (price, discount, coupon value). Accepts numbers
 * and plain decimal strings with at most 2 decimal places (paisa);
 * rejects booleans, arrays, objects, hex/scientific notation, negatives
 * and absurd magnitudes. Returns null when invalid.
 */
function parseMoney(value, max = MAX_MONEY) {
  let num;
  if (typeof value === "number") num = value;
  else if (typeof value === "string" && /^\d+(\.\d{1,2})?$/.test(value.trim()))
    num = Number(value.trim());
  else return null;
  if (!Number.isFinite(num) || num < 0 || num > max) return null;
  // Reject >2dp numbers too (e.g. 10.555) — totals must stay in paisa.
  if (Math.round(num * 100) !== Math.round(num * 100 * 1e6) / 1e6) return null;
  return Math.round(num * 100) / 100;
}

/**
 * Trimmed string field with a length cap. Returns null for non-strings
 * (objects/arrays/numbers must not become "[object Object]") and for
 * values longer than max.
 */
function cleanString(value, max) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > max ? null : trimmed;
}

/** http(s) image URL only — no javascript:/data:/blob: schemes. */
function isValidImageUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Basic phone check: digits with optional leading +, spaces/dashes allowed, 6-15 digits. */
function isValidPhone(phone) {
  const cleaned = (typeof phone === "string" ? phone : "").trim().replace(/[\s-]/g, "");
  return /^\+?\d{6,15}$/.test(cleaned);
}

function isValidEmail(email) {
  return typeof email === "string" && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
}

/**
 * Server-side password policy (requirement): at least 6 characters with
 * both an uppercase and a lowercase letter. Returns an error message, or
 * null when the password is acceptable.
 */
function passwordError(password) {
  const value = String(password || "");
  if (value.length < 6) return "Password must be at least 6 characters long";
  if (!/[A-Z]/.test(value)) return "Password must contain at least one uppercase letter";
  if (!/[a-z]/.test(value)) return "Password must contain at least one lowercase letter";
  return null;
}

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Fill a salesByDay aggregation result ([{_id: "YYYY-MM-DD", sales, orders}])
 * into the last `days` calendar days (UTC, matching $dateToString default),
 * oldest first, with zeros for days that had no orders.
 */
function fillSalesByDay(rows, days = 14, now = new Date()) {
  const byDay = new Map((rows || []).map((r) => [r._id, r]));
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    const key = date.toISOString().slice(0, 10);
    const row = byDay.get(key);
    out.push({ _id: key, sales: row?.sales || 0, orders: row?.orders || 0 });
  }
  return out;
}

/** Start (UTC midnight) of the salesByDay window, for $match filtering. */
function salesWindowStart(days = 14, now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
}

module.exports = {
  ApiError,
  asyncHandler,
  ok,
  toObjectId,
  effectivePrice,
  deliveryCharge,
  couponDiscount,
  priceBreakdown,
  orderNumber,
  slugify,
  pagination,
  ORDER_STATUSES,
  ORDER_FLOW,
  orderTransitionError,
  EFFECTIVE_PRICE_EXPR,
  parseInteger,
  parseMoney,
  cleanString,
  isValidImageUrl,
  MAX_MONEY,
  isValidPhone,
  isValidEmail,
  passwordError,
  escapeRegex,
  fillSalesByDay,
  salesWindowStart,
  DELIVERY_CHARGE,
  FREE_DELIVERY_MIN,
};
