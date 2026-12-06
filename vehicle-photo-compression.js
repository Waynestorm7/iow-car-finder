const sharp = require("sharp");
const fs = require("fs/promises");

const MIN_BYTES = 300 * 1024;
const MAX_DIMENSION = 1920;
const JPEG_QUALITY = 75;
const MIN_SAVING = 0.15;

async function compressVehiclePhoto(filePath) {
  const originalBytes = (await fs.stat(filePath)).size;

  function keepOriginal(reason) {
    return {
      buffer: null,
      originalBytes,
      outputBytes: originalBytes,
      reason
    };
  }

  if (originalBytes < MIN_BYTES) {
    return keepOriginal("already-small");
  }

  try {
    const input = await fs.readFile(filePath);
    const image = sharp(input, {
      limitInputPixels: 40000000
    });

    const metadata = await image.metadata();

    if (
      !["jpeg", "webp"].includes(metadata.format) ||
      metadata.hasAlpha ||
      (metadata.pages || 1) > 1
    ) {
      return keepOriginal("preserve-format");
    }

    const buffer = await image
      .rotate()
      .resize(MAX_DIMENSION, MAX_DIMENSION, {
        fit: "inside",
        withoutEnlargement: true
      })
      .jpeg({ quality: JPEG_QUALITY })
      .toBuffer();

    const saving = 1 - buffer.length / originalBytes;

    if (saving < MIN_SAVING) {
      return keepOriginal("insufficient-saving");
    }

    return {
      buffer,
      originalBytes,
      outputBytes: buffer.length,
      reason: "compressed"
    };

  } catch (error) {
    return keepOriginal("compression-fallback");
  }
}

module.exports = { compressVehiclePhoto };
