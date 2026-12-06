const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { compressVehiclePhoto } = require("./vehicle-photo-compression");

let compressionQueue = Promise.resolve();

function preparePhoto(filePath) {
  const task = compressionQueue.then(async () => {
    const result = await compressVehiclePhoto(filePath);

    if (!result.buffer) {
      return null;
    }

    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "iow-photo-")
    );

    const compressedPath = path.join(directory, "photo.jpg");

    try {
      await fs.writeFile(compressedPath, result.buffer);

      return {
        directory,
        filePath: compressedPath
      };
    } catch (error) {
      await fs.rm(directory, {
        recursive: true,
        force: true
      }).catch(() => {});

      throw error;
    }
  });

  compressionQueue = task.catch(() => {});
  return task;
}

async function uploadPhoto(uploader, filePath, options, shouldCompress) {
  let prepared = null;

  if (shouldCompress === true) {
    try {
      prepared = await preparePhoto(filePath);
    } catch (error) {
      console.warn("[COMPRESSION] Using original photograph.");
    }
  }

  try {
    return await uploader.upload(
      prepared ? prepared.filePath : filePath,
      options
    );
  } finally {
    if (prepared) {
      await fs.rm(prepared.directory, {
        recursive: true,
        force: true
      }).catch(() => {
        console.warn("[COMPRESSION] Temporary file cleanup failed.");
      });
    }
  }
}

module.exports = { uploadPhoto };
