const router = require("express").Router();
const env = require("../config/env");
const { requireAuth, requireRole } = require("../middleware/auth");
const { ApiError, asyncHandler, ok, cleanString } = require("../utils/helpers");
const { rateLimit, byUser } = require("../middleware/rateLimit");

/** Detect a real raster image by magic bytes (SVG/script payloads fail). */
function imageKind(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    return "jpeg";
  if (
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return "png";
  if (buf.length >= 6 && ["GIF87a", "GIF89a"].includes(buf.subarray(0, 6).toString("ascii")))
    return "gif";
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return "webp";
  if (buf.length >= 2 && buf.subarray(0, 2).toString("ascii") === "BM") return "bmp";
  return null;
}

// POST /api/upload {image: base64-or-data-url, name?} -> ImgBB (key server-only)
router.post(
  "/",
  requireAuth,
  requireRole("manager", "admin"),
  rateLimit({ scope: "upload", limit: 30, keyFn: byUser }),
  asyncHandler(async (req, res) => {
    if (!env.imgbbApiKey) throw new ApiError(503, "Image upload is not configured (IMGBB_API_KEY missing)");
    if (typeof req.body?.image !== "string" || !req.body.image)
      throw new ApiError(400, "Image data is required");
    const image = req.body.image.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "").trim();
    // Strict base64, then a real size + magic-byte check. Arbitrary
    // files (text, SVG with script, renamed payloads) never reach ImgBB.
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(image) || image.length % 4 !== 0)
      throw new ApiError(400, "Image data must be valid base64");
    const buf = Buffer.from(image, "base64");
    if (buf.length > 5 * 1024 * 1024)
      throw new ApiError(413, "Image is too large. Please upload an image of 5MB or smaller.");
    if (!imageKind(buf))
      throw new ApiError(400, "Only JPG, PNG, GIF, WebP or BMP images can be uploaded");

    const form = new URLSearchParams();
    form.set("image", image);
    const name = cleanString(req.body?.name ?? "", 100);
    if (name) form.set("name", name);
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
