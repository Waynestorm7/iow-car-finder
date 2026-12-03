
require("dotenv").config();

const { createClient } = require("@supabase/supabase-js");
const cloudinary = require("cloudinary").v2;

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SECRET,
  { auth: { persistSession: false } }
);

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

function getPhotoId(value) {
  try {
    const url = new URL(value);
    const parts = url.pathname.split("/").filter(Boolean);

    if (
      url.protocol !== "https:" ||
      url.hostname !== "res.cloudinary.com" ||
      parts[0] !== process.env.CLOUDINARY_CLOUD_NAME ||
      parts[1] !== "image" ||
      parts[2] !== "upload"
    ) return null;

    const version = parts.findIndex(
      (part, i) => i >= 3 && /^v\d+$/.test(part)
    );

    if (
      version < 0 ||
      parts[version + 1] !== "cars" ||
      parts.length !== version + 3
    ) return null;

    const filename = decodeURIComponent(parts[version + 2]);
    const dot = filename.lastIndexOf(".");
    const id = filename.slice(0, dot);

    if (dot <= 0 || !/^[a-zA-Z0-9_-]+$/.test(id)) {
      return null;
    }

    return `cars/${id}`;
  } catch {
    return null;
  }
}

function expiredSold(car) {
  if (
    car?.sold !== true ||
    String(car.status || "").toLowerCase() !== "sold"
  ) return false;

  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/
    .exec(String(car.soldDate || ""));

  if (!match) return false;

  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const date = new Date(year, month - 1, day);

  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) return false;

  return Date.now() - date.getTime() >
    7 * 24 * 60 * 60 * 1000;
}

async function getAllRows(table, columns) {
  const rows = [];
  let start = 0;

  while (true) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .order("id", { ascending: true })
      .range(start, start + 499);

    if (error) throw error;

    rows.push(...(data || []));

    if ((data || []).length < 500) break;
    start += 500;
  }

  return rows;
}


const ENABLE_PHOTO_DELETION = process.env.SOLD_PHOTO_CLEANUP_ENABLED === "true";

async function processVerifiedJob(job, publicId) {

  if (Number(job.id) <= 234) {
    throw new Error("Deletion blocked: protected legacy photograph.");
  }

  if (!ENABLE_PHOTO_DELETION || !process.argv.includes("--run")) {
    throw new Error("Automatic deletion is disabled.");
  }

  if (!Number.isSafeInteger(Number(job.id)) ||
      getPhotoId(job.photo_url) !== publicId ||
      job.public_id !== publicId) {
    throw new Error("Invalid cleanup job.");
  }

  const { data: car, error: carError } = await supabase
    .from("cars")
    .select("id, garage_id, status, sold, soldDate, photos")
    .eq("id", job.car_id)
    .eq("garage_id", job.garage_id)
    .maybeSingle();

  if (carError) throw carError;

  if (
    !car ||
    !expiredSold(car) ||
    !Array.isArray(car.photos) ||
    !car.photos.includes(job.photo_url)
  ) {
    throw new Error(
      "Vehicle changed during cleanup; deletion stopped."
    );
  }

  const allCars = await getAllRows("cars", "id, photos");

  for (const other of allCars) {

    const photos = Array.isArray(other.photos)
      ? other.photos
      : [];

    const usedElsewhere = photos.some(url =>
      getPhotoId(url) === publicId &&
      (
        String(other.id) !== String(job.car_id) ||
        url !== job.photo_url
      )
    );

    if (usedElsewhere) {
      throw new Error(
        "Photo is referenced elsewhere; deletion stopped."
      );
    }
  }

  const asset = await cloudinary.api.resource(publicId, {
    resource_type: "image",
    type: "upload"
  });

  if (
    asset.public_id !== publicId ||
    asset.secure_url !== job.photo_url ||
    !Array.isArray(asset.tags) ||
    !asset.tags.includes("iowcarfinder-managed-car-photo") ||
    !asset.tags.includes(
      `iowcarfinder-garage-${job.garage_id}`
    )
  ) {
    throw new Error(
      "Final Cloudinary ownership check failed."
    );
  }

  const { data: staged, error: stageError } = await supabase.rpc(
    "stage_sold_photo_cleanup",
    { p_queue_id: job.id }
  );

  if (stageError) throw stageError;
  if (staged !== true) return "not staged";

  let destroyAttempted = false;
  try {
    // Final database check before Cloudinary deletion.
    const { data: latestCar, error: latestError } = await supabase
      .from("cars")
      .select("id, garage_id, status, sold, soldDate, photos")
      .eq("id", job.car_id)
      .eq("garage_id", job.garage_id)
      .maybeSingle();

    if (latestError) throw latestError;

    const expectedPhotos = car.photos.filter(
      url => url !== job.photo_url
    );

    if (
      !latestCar ||
      !expiredSold(latestCar) ||
      !Array.isArray(latestCar.photos) ||
      JSON.stringify(latestCar.photos) !== JSON.stringify(expectedPhotos)
    ) {
      throw new Error("Vehicle changed after staging. Deletion stopped.");
    }

    const finalCars = await getAllRows("cars", "id, photos");

    for (const currentCar of finalCars) {
      if (
        Array.isArray(currentCar.photos) &&
        currentCar.photos.some(url => getPhotoId(url) === publicId)
      ) {
        throw new Error("Photo is still referenced. Deletion stopped.");
      }
    }

    destroyAttempted = true;
    const result = await cloudinary.uploader.destroy(publicId, {
      resource_type: "image",
      type: "upload",
      invalidate: true
    });

    if (result.result !== "ok") {
      throw new Error(`Cloudinary returned: ${result.result}`);
    }

  } catch (deleteError) {

    if (destroyAttempted) {
      throw new Error(
        `Deletion outcome uncertain for queue job ${job.id}. Photo links remain protected. Manual review needed.`
      );
    }

    // Only restore the gallery if the photograph still exists.
    let photoStillExists = false;

    try {
      const check = await cloudinary.api.resource(publicId, {
        resource_type: "image",
        type: "upload"
      });

      photoStillExists = check.public_id === publicId;

    } catch {
      throw new Error(
        `Photo deletion uncertain for queue job ${job.id}. Manual review needed.`
      );
    }

    if (!photoStillExists) {
      throw new Error(
        `Photo existence uncertain for queue job ${job.id}.`
      );
    }

    const { data: restored, error: restoreError } =
      await supabase.rpc(
        "restore_failed_sold_photo_cleanup",
        { p_queue_id: job.id }
      );

    if (restoreError || restored !== true) {
      throw new Error(
        `Could not safely restore photo links for queue job ${job.id}.`
      );
    }

    throw new Error(
      `Cloudinary deletion failed. Original photo links restored. ${deleteError.message}`
    );
  }

  const { data: finished, error: updateError } = await supabase
    .from("sold_photo_cleanup_queue")
    .update({
      status: "deleted",
      deleted_at: new Date().toISOString()
    })
    .eq("id", job.id)
    .eq("status", "processing")
    .select("id")
    .maybeSingle();

  if (updateError) throw updateError;

  if (!finished) {
    throw new Error(
      "Photo deleted, but queue completion not recorded."
    );
  }

  return "deleted";
}

async function run() {
  const execute = process.argv.includes("--run");

  if (process.argv.includes("--queue-only")) {
    throw new Error("Queue-only mode disabled after testing.");
  }

  if (execute && !ENABLE_PHOTO_DELETION) {
    throw new Error(
      "Deletion is locked OFF. No photographs changed."
    );
  }

  // Stop if an earlier cleanup requires manual review.
  if (execute) {
    const { data: interrupted, error: queueError } = await supabase
      .from("sold_photo_cleanup_queue")
      .select("id")
      .eq("status", "processing")
      .gt("id", 234)
      .limit(1);

    if (queueError) throw queueError;

    if (interrupted && interrupted.length > 0) {
      throw new Error(
        `Interrupted cleanup job ${interrupted[0].id} requires manual review.`
      );
    }
  }

  const cars = await getAllRows(
    "cars",
    "id, garage_id, status, sold, soldDate, photos"
  );


  // Add newly expired SOLD photo references to the queue.
  const newQueueRows = [];

  for (const car of cars) {

    if (!expiredSold(car) || !car.id || !car.garage_id) {
      continue;
    }

    const photos = Array.isArray(car.photos) ? car.photos : [];

    for (const photoUrl of photos) {
      const publicId = getPhotoId(photoUrl);

      if (!publicId) continue;

      newQueueRows.push({
        car_id: car.id,
        garage_id: car.garage_id,
        photo_url: photoUrl,
        public_id: publicId
      });
    }
  }
  if (execute || process.argv.includes("--queue-only")) {
    for (let i = 0; i < newQueueRows.length; i += 100) {
      const { error } = await supabase
        .from("sold_photo_cleanup_queue")
        .upsert(newQueueRows.slice(i, i + 100), {
          onConflict: "car_id,public_id",
          ignoreDuplicates: true
        });

      if (error) throw error;
    }
  }

  if (process.argv.includes("--queue-only")) {
    console.log("QUEUE ONLY complete. No photographs deleted.");
    return;
  }

  const jobs = await getAllRows(
    "sold_photo_cleanup_queue",
    "id, car_id, garage_id, photo_url, public_id, status"
  );

  // Include newly eligible photos in the preview without saving them.
  if (!execute) {
    for (const row of newQueueRows) {
      const alreadyQueued = jobs.some(job =>
        String(job.car_id) === String(row.car_id) &&
        job.public_id === row.public_id
      );

      if (!alreadyQueued) {
        jobs.push({
          ...row,
          id: null,
          status: "queued"
        });
      }
    }
  }

  const carsById = new Map(
    cars.map(car => [String(car.id), car])
  );

  const owners = new Map();

  for (const car of cars) {
    const photos = Array.isArray(car.photos)
      ? car.photos
      : [];

    for (const url of photos) {
      const id = getPhotoId(url);
      if (!id) continue;

      if (!owners.has(id)) {
        owners.set(id, new Set());
      }

      owners.get(id).add(String(car.id));
    }
  }

  const managed = new Map();
  let cursor;

  do {
    const page = await cloudinary.api.resources_by_tag(
      "iowcarfinder-managed-car-photo",
      {
        resource_type: "image",
        max_results: 500,
        tags: true,
        ...(cursor ? { next_cursor: cursor } : {})
      }
    );

    for (const asset of page.resources || []) {
      managed.set(asset.public_id, asset);
    }

    cursor = page.next_cursor;
  } while (cursor);

  let verified = 0;
  let deleted = 0;

  for (const job of jobs) {
    if (job.status !== "queued") continue;

    // Protect the 234 original legacy queue entries.
    if (job.id !== null && Number(job.id) <= 234) continue;

    const car = carsById.get(String(job.car_id));
    const id = getPhotoId(job.photo_url);

    if (
      !car ||
      !expiredSold(car) ||
      String(car.garage_id) !== String(job.garage_id) ||
      !Array.isArray(car.photos) ||
      !car.photos.includes(job.photo_url) ||
      !id ||
      id !== job.public_id ||
      owners.get(id)?.size !== 1 ||
      !owners.get(id)?.has(String(car.id))
    ) {
      continue;
    }

    const asset = managed.get(id);

    if (
      !asset ||
      asset.secure_url !== job.photo_url ||
      !Array.isArray(asset.tags) ||
      !asset.tags.includes(
        `iowcarfinder-garage-${job.garage_id}`
      )
    ) {
      continue;
    }

    verified++;

    if (execute) {
      const outcome = await processVerifiedJob(job, id);

      if (outcome === "deleted") {
        deleted++;
      }
    }
  }

  console.log(
    "Verified newer SOLD photographs:",
    verified
  );

  console.log(
    "Photographs deleted:",
    deleted
  );

  if (!execute) {
    console.log(
      "PREVIEW ONLY - nothing changed."
    );
  }
}

run().catch(error => {
  console.error(
    "CLEANUP STOPPED:",
    error.message
  );

  console.error(
    "Check cleanup queue before retrying."
  );

  process.exitCode = 1;
});