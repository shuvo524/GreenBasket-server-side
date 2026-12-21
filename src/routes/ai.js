const router = require("express").Router();
const { col } = require("../config/db");
const env = require("../config/env");
const { ApiError, asyncHandler, ok, effectivePrice } = require("../utils/helpers");
const { deactivatedStoreIds } = require("../services/visibility");

// Shared Mongo-backed limits (per-IP and a global cost cap). In-memory
// counters reset per serverless instance and were bypassable by
// rotating across instances — verified live.
const { rateLimit, byIp } = require("../middleware/rateLimit");
const aiIpLimit = rateLimit({
  scope: "ai-ip",
  limit: 20,
  keyFn: byIp,
  message: "Too many messages. Please wait a minute and try again.",
});
const aiGlobalLimit = rateLimit({
  scope: "ai-global",
  limit: 60,
  keyFn: () => "all",
  message: "The assistant is busy right now. Please try again in a minute.",
});

async function catalogue() {
  try {
    const hiddenStores = await deactivatedStoreIds();
    const filter = { stock: { $gt: 0 } };
    if (hiddenStores.length) filter.storeId = { $nin: hiddenStores };
    const products = await (await col("products"))
      .find(filter)
      .sort({ isFeatured: -1, ratingAvg: -1 })
      .limit(40)
      .toArray();
    return products;
  } catch {
    return [];
  }
}

function fallbackReply(message, products) {
  const text = String(message || "").toLowerCase();
  const matches = products
    .filter(
      (p) =>
        text.includes(p.category.toLowerCase()) ||
        p.name.toLowerCase().split(" ").some((w) => w.length > 3 && text.includes(w))
    )
    .slice(0, 5);
  // One cart = one store: never mix stores in a suggested list.
  const pool = matches.length ? matches : products;
  const storeName = pool[0]?.storeName;
  const picks = pool
    .filter((p) => p.storeName === storeName)
    .slice(0, 5)
    .map((p) => `• ${p.name} (${p.unit}) — ${effectivePrice(p)} BDT at ${p.storeName}`)
    .join("\n");
  return (
    "Hello! I am the GreenBasket assistant. " +
    (picks
      ? `Here are some fresh picks for you:\n${picks}\nTell me what you plan to cook or your weekly list, and I will suggest more.`
      : "Ask me about fresh vegetables, fruits, dairy, weekly shopping lists or meal ideas, and browse the Shop page for today's products.")
  );
}

// POST /api/ai/chat {messages: [{role: user|assistant, content}]}
router.post(
  "/chat",
  asyncHandler(async (req, res, next) => {
    // Validate shape/size first (cheap), then spend rate-limit budget.
    let raw = Array.isArray(req.body?.messages) ? req.body.messages.slice(-12) : [];
    if (!raw.length && typeof req.body?.message === "string")
      raw = [{ role: "user", content: req.body.message }];
    const messages = raw
      .filter(
        (m) =>
          m &&
          ["user", "assistant"].includes(m.role) &&
          typeof m.content === "string" &&
          m.content.trim()
      )
      .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
    const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content || "";
    if (!lastUser.trim()) throw new ApiError(400, "Message cannot be empty");
    if (raw.some((m) => typeof m?.content === "string" && m.content.length > 1000))
      throw new ApiError(400, "Message is too long (maximum 1000 characters)");
    req.aiMessages = messages;
    req.aiLastUser = lastUser;
    next();
  }),
  aiIpLimit,
  aiGlobalLimit,
  asyncHandler(async (req, res) => {
    const messages = req.aiMessages;
    const lastUser = req.aiLastUser;
    const products = await catalogue();

    if (!env.geminiApiKey) {
      return ok(res, { reply: fallbackReply(lastUser, products), fallback: true });
    }

    const catalogueText = products
      .map(
        (p) =>
          `- ${p.name} | ${p.category} | ${p.unit} | ${effectivePrice(p)} BDT | store: ${p.storeName} | stock: ${p.stock}`
      )
      .join("\n");
    const systemPrompt = `You are the GreenBasket grocery shopping assistant for an online grocery marketplace in Bangladesh (prices in BDT).
Help customers with grocery questions, weekly shopping lists, meal-based suggestions, product units/quantities and alternatives when an item is unavailable.
Recommend products ONLY from this live catalogue when suggesting items to buy, with name, unit, price and store:
${catalogueText || "(catalogue temporarily unavailable)"}
IMPORTANT cart rule: one GreenBasket cart/order can only contain products from ONE store. Any shopping list you suggest must therefore use products from a single store only — pick the one store that covers the list best, name that store, and never mix products from different stores in one list. If an item is only available at another store, say so separately instead of adding it to the list.
When you give a list with quantities, calculate the total carefully: line total = unit price x quantity for every item, subtotal = sum of the line totals, delivery charge = 60 BDT when the subtotal is under 1000 BDT and free (0 BDT) at 1000 BDT or more, grand total = subtotal + delivery charge. Show the subtotal, delivery charge and grand total, and double-check the arithmetic before answering.
Keep answers friendly, concise and practical. Reply in plain text only — no markdown, no asterisks, no headings; use simple line breaks and hyphens for lists. If asked something unrelated to groceries/food/shopping, politely steer back.`;

    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${env.geminiModel}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": env.geminiApiKey,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: messages.map((m) => ({
              role: m.role === "assistant" ? "model" : "user",
              parts: [{ text: m.content }],
            })),
            generationConfig: { temperature: 0.7, maxOutputTokens: 700 },
          }),
        }
      );
      const data = await response.json().catch(() => null);
      const reply = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join("")?.trim();
      if (!response.ok || !reply) throw new Error(data?.error?.message || "Gemini error");
      return ok(res, { reply, fallback: false });
    } catch {
      // Quota / network / model errors must never break the chat UI.
      return ok(res, { reply: fallbackReply(lastUser, products), fallback: true });
    }
  })
);

module.exports = router;
