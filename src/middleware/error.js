const notFound = (req, res) =>
  res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.originalUrl}` });

// eslint-disable-next-line no-unused-vars
const errorHandler = (err, _req, res, _next) => {
  if (err?.type === "entity.too.large")
    return res.status(413).json({ success: false, message: "Request body is too large" });
  if (err?.type === "entity.parse.failed" || err instanceof SyntaxError)
    return res.status(400).json({ success: false, message: "Request body must be valid JSON" });
  if (err?.code === 11000)
    return res.status(409).json({ success: false, message: "Duplicate value already exists" });
  const status = err.status || 500;
  if (!err.status) console.error(err);
  res.status(status).json({
    success: false,
    message: err.status ? err.message : "Something went wrong on the server",
  });
};

module.exports = { notFound, errorHandler };
