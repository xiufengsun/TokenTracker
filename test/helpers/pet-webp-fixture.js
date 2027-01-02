const zlib = require("node:zlib");

// Static synthetic 1536x1872 and 1536x2288 WebP images encoded by Chrome canvas.
// Only the lossless pixel frame is kept; the original ICC metadata is omitted.
// gzip keeps the repetitive real images small without a binary test artifact.
const atlases = {
  1872: "H4sIAAAAAAAACu3JoQkCYRgA0C9qOm6CAxf45ZJZ8EAwHAatjuAOBm8PJzCYtDqACAYHMB/YRDgX0GB/r775tKoeKWI5GdeLejS7p4jUna95NtzuytuzaE/9plnvV+XmfTgOXkV+6XrxXZv9CAAAAAAAAAAAAAAA4A8fT5nTVe4vAAA=",
  2288: "H4sIAAAAAAAACu3JoQkCYRgA0C8JJtEFDlzgF5NgEIQ7EAyHQbvYHMARvDl0DYvBFQwmk/lAi+lcQIP9vfoWs6J4pIhVPi2X5Wh+SxGpuYx7ncH+OLw+s/rUrqp6fd603ttd/pr0D003vrtnPwIAAAAAAAAAAAAAAPjDB9iQvGXuLwAA",
};

function petWebpFixture(height) {
  if (!atlases[height]) throw new Error("Unsupported pet fixture height");
  return zlib.gunzipSync(Buffer.from(atlases[height], "base64"));
}

module.exports = { petWebpFixture };
