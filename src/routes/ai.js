const router = require("express").Router();
const { col } = require("../config/db");
const env = require("../config/env");
const { asyncHandler, ok, effectivePrice } = require("../utils/helpers");

async function catalogue() {
  try {
    const products = await (await col("products"))
      .find({ stock: { $gt: 0 } })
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
    const messages = Array.isArray(req.body?.messages) ? req.body.messages.slice(-12) : [];
    const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content || "";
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
Keep answers friendly, concise and practical. If asked something unrelated to groceries/food/shopping, politely steer back.`;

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
