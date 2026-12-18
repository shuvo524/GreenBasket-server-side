const env = require("./env");
const { db } = require("./db");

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
      return betterAuth({
  database: mongodbAdapter(db),
  secret: env.authSecret,
  baseURL: env.authUrl,
  trustedOrigins: [env.clientUrl],
  emailAndPassword: { enabled: true, minPasswordLength: 6 },
  socialProviders,
  user: {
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
    },
  },
      });
    })();
  }
  return authPromise;
};

module.exports = { getAuth };
