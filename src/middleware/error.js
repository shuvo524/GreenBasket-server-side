const notFound = (req, res) =>
  res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.originalUrl}` });

// eslint-disable-next-line no-unused-vars
const errorHandler = (err, _req, res, _next) => {
  if (err?.code === 11000)
    return res.status(409).json({ success: false, message: "Duplicate value already exists" });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({
    success: false,
    message: status >= 500 ? "Something went wrong on the server" : err.message,
  });
};

module.exports = { notFound, errorHandler };
