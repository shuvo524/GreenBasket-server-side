const env = require("./env");

// Null when no key is configured — COD still works, Stripe routes 503.
const stripe = env.stripeSecretKey ? require("stripe")(env.stripeSecretKey) : null;

module.exports = stripe;
