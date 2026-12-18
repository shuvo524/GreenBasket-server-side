const router = require("express").Router();
const { col } = require("../config/db");
const env = require("../config/env");
const { ApiError, asyncHandler, ok, effectivePrice } = require("../utils/helpers");
const { deactivatedStoreIds } = require("../services/visibility");

// Simple in-memory rate limit: 20 chat requests per minute per IP.
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60 * 1000;
const hitsByIp = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const hits = (hitsByIp.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (hits.length >= RATE_LIMIT) {
    hitsByIp.set(ip, hits);
    return true;
  }
  hits.push(now);
  hitsByIp.set(ip, hits);
  if (hitsByIp.size > 5000) {
    for (const [key, times] of hitsByIp)
      if (!times.some((t) => now - t < RATE_WINDOW_MS)) hitsByIp.delete(key);
  }
  return false;
}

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
  const picks = (matches.length ? matches : products.slice(0, 5))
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
  asyncHandler(async (req, res) => {
    if (rateLimited(req.ip || req.socket?.remoteAddress || "unknown"))
      throw new ApiError(429, "Too many messages. Please wait a minute and try again.");
    let messages = Array.isArray(req.body?.messages) ? req.body.messages.slice(-12) : [];
    if (!messages.length && typeof req.body?.message === "string")
      messages = [{ role: "user", content: req.body.message }];
    const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content || "";
    if (!String(lastUser).trim()) throw new ApiError(400, "Message cannot be empty");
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
              parts: [{ text: String(m.content || "").slice(0, 4000) }],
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
