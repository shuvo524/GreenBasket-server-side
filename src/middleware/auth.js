const { getAuth } = require("../config/auth");
const { ApiError, asyncHandler } = require("../utils/helpers");

const requireAuth = asyncHandler(async (req, _res, next) => {
  let session = null;
  try {
    const { fromNodeHeaders } = await import("better-auth/node");
    const auth = await getAuth();
    session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
  } catch {
    throw new ApiError(503, "Authentication service unavailable");
  }
  if (!session?.user) throw new ApiError(401, "Please log in to continue");
  req.user = {
    id: String(session.user.id),
    name: session.user.name,
    email: session.user.email,
    image: session.user.image || "",
    role: session.user.role || "customer",
    status: session.user.status || "active",
    storeId: session.user.storeId || "",
    phone: session.user.phone || "",
    address: session.user.address || "",
  };
  next();
});

const requireRole = (...roles) => (req, _res, next) => {
  if (!roles.includes(req.user.role))
    return next(new ApiError(403, "You do not have permission to access this resource"));
  if (req.user.role === "manager" && req.user.status === "deactivated")
    return next(
      new ApiError(403, "Your store manager account has been deactivated. Please contact the admin.")
    );
  next();
};

module.exports = { requireAuth, requireRole };
