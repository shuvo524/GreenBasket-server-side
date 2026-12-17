const { betterAuth } = require("better-auth");
const { mongodbAdapter } = require("better-auth/adapters/mongodb");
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

const auth = betterAuth({
  database: mongodbAdapter(db),
  secret: env.authSecret,
  baseURL: env.authUrl,
  trustedOrigins: [env.clientUrl],
  emailAndPassword: { enabled: true },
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

module.exports = auth;
