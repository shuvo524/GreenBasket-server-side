const env = require("./env");
const { db } = require("./db");
const { passwordError, personNameError, isValidImageUrl } = require("../utils/helpers");

const socialProviders =
  env.googleClientId && env.googleClientSecret
    ? {
        google: {
          clientId: env.googleClientId,
          clientSecret: env.googleClientSecret,
        },
      }
    : {};

let authPromise = null;

// better-auth ships ESM only; load it with dynamic import so the
// CommonJS server also runs on Vercel (require() throws ERR_REQUIRE_ESM).
const getAuth = () => {
  if (!authPromise) {
    authPromise = (async () => {
      const { betterAuth } = await import("better-auth");
      const { mongodbAdapter } = await import("better-auth/adapters/mongodb");
      const { createAuthMiddleware, APIError } = await import("better-auth/api");
      return betterAuth({
  hooks: {
    // Enforce the password policy on the server too (not just the form):
    // 6+ characters with uppercase + lowercase, else 400.
    before: createAuthMiddleware(async (ctx) => {
      // Privilege fields are never self-service. `role` is an input field
      // so customers/managers can choose at sign-up (the create hook
      // below coerces anything but "manager" to "customer"), but without
      // this guard POST /api/auth/update-user {role:"admin"} promoted any
      // customer to admin — verified live. status/storeId are input:false
      // already; reject all three explicitly.
      // Name/image rules match the register/profile forms on every
      // self-service path, not just PATCH /api/profile.
      if ((ctx.path === "/update-user" || ctx.path === "/sign-up/email") && ctx.body) {
        if (ctx.body.name !== undefined && personNameError(ctx.body.name))
          throw new APIError("BAD_REQUEST", {
            message: "Name must be between 2 and 100 characters",
          });
        if (
          ctx.body.image !== undefined &&
          ctx.body.image !== "" &&
          ctx.body.image !== null &&
          !isValidImageUrl(ctx.body.image)
        )
          throw new APIError("BAD_REQUEST", {
            message: "Profile image must be an http(s) image URL",
          });
      }
      if (ctx.path === "/update-user" && ctx.body) {
        for (const field of ["role", "status", "storeId"]) {
          if (field in ctx.body)
            throw new APIError("FORBIDDEN", {
              message: "Role and account status cannot be changed from your profile",
            });
        }
      }
      const passwordPaths = {
        "/sign-up/email": "password",
        "/change-password": "newPassword",
        "/reset-password": "newPassword",
      };
      const field = passwordPaths[ctx.path];
      if (!field) return;
      const error = passwordError(ctx.body?.[field]);
      if (error) throw new APIError("BAD_REQUEST", { message: error });
    }),
  },
  database: mongodbAdapter(db),
  secret: env.authSecret,
  baseURL: env.authUrl,
  trustedOrigins: [env.clientUrl],
  emailAndPassword: { enabled: true, minPasswordLength: 6 },
  // Shared (database) rate limiting: in-memory counters reset per
  // serverless instance and do not slow credential stuffing.
  rateLimit: {
    enabled: true,
    window: 60,
    max: 100,
    storage: "database",
    customRules: {
      "/sign-in/email": { window: 60, max: 20 },
      "/sign-up/email": { window: 60, max: 10 },
      "/change-password": { window: 60, max: 10 },
    },
  },
  socialProviders,
  user: {
    // Self-service account deletion (password-confirmed by Better Auth).
    deleteUser: { enabled: true },
    additionalFields: {
      role: { type: "string", required: false, defaultValue: "customer", input: true },
      status: { type: "string", required: false, defaultValue: "active", input: false },
      storeId: { type: "string", required: false, defaultValue: "", input: false },
      phone: { type: "string", required: false, defaultValue: "", input: true },
      address: { type: "string", required: false, defaultValue: "", input: true },
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          // Only manager/customer may self-register; never admin.
          const role = user.role === "manager" ? "manager" : "customer";
          return { data: { ...user, role, status: "active", storeId: user.storeId || "" } };
        },
      },
      update: {
        // Defense in depth behind the /update-user guard above: no
        // Better Auth user update may ever change privilege fields.
        // (Admin/manager flows set status/storeId directly in Mongo.)
        before: async (data) => {
          const { role, status, storeId, ...rest } = data || {};
          return { data: rest };
        },
      },
    },
  },
      });
    })();
  }
  return authPromise;
};

module.exports = { getAuth };
