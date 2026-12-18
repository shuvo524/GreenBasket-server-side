const router = require("express").Router();
const env = require("../config/env");
const { requireAuth, requireRole } = require("../middleware/auth");
const { ApiError, asyncHandler, ok } = require("../utils/helpers");

// POST /api/upload {image: base64-or-data-url, name?} -> ImgBB (key server-only)
router.post(
  "/",
  requireAuth,
  requireRole("manager", "admin"),
  asyncHandler(async (req, res) => {
    if (!env.imgbbApiKey) throw new ApiError(503, "Image upload is not configured (IMGBB_API_KEY missing)");
    let image = String(req.body?.image || "");
    if (!image) throw new ApiError(400, "Image data is required");
    image = image.replace(/^data:image\/[a-zA-Z+]+;base64,/, "");
    // 5MB binary limit; base64 inflates size by ~4/3.
    const approxBytes = Math.floor((image.length * 3) / 4);
    if (approxBytes > 5 * 1024 * 1024)
      throw new ApiError(413, "Image is too large. Please upload an image of 5MB or smaller.");

    const form = new URLSearchParams();
    form.set("image", image);
    if (req.body?.name) form.set("name", String(req.body.name).slice(0, 100));
    const response = await fetch(`https://api.imgbb.com/1/upload?key=${env.imgbbApiKey}`, {
      method: "POST",
      body: form,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.data?.url)
      throw new ApiError(502, data?.error?.message || "Image upload failed");
    ok(res, { url: data.data.url, displayUrl: data.data.display_url }, 201);
  })
);

module.exports = router;
