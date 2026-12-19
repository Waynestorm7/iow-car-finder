require("dotenv").config();

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const { createClient } = require("@supabase/supabase-js");
const cloudinary = require("cloudinary").v2;
const multer = require("multer");
const { uploadPhoto } = require("./vehicle-photo-upload");

// =============================
// Upload temp directory
// =============================
const UPLOAD_DIR = path.join(__dirname, "uploads");
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

// =============================
// ENV
// =============================
const ADMIN_KEY = process.env.ADMIN_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET = process.env.SUPABASE_SECRET;
const PORT = process.env.PORT || 3000;

if (
  typeof ADMIN_KEY !== "string" ||
  ADMIN_KEY.length < 32 ||
  !SUPABASE_URL ||
  !SUPABASE_SECRET ||
  !process.env.CLOUDINARY_CLOUD_NAME ||
  !process.env.CLOUDINARY_API_KEY ||
  !process.env.CLOUDINARY_API_SECRET
) {
  console.error("Missing or invalid required environment settings.");
  process.exit(1);
}

// =============================
// Cloudinary Config
// =============================
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Multer (disk temp)
const allowedImageTypes = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
  "image/avif"
]);

const upload = multer({
  dest: UPLOAD_DIR,

  limits: {
    fileSize: 15 * 1024 * 1024,
    files: 20
  },

  fileFilter: (req, file, callback) => {
    if (!allowedImageTypes.has(file.mimetype)) {
      return callback(
        new Error("Only recognised image files are allowed.")
      );
    }

    callback(null, true);
  }
});

// Supabase client
const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET, {
  auth: { persistSession: false },
});

// =============================
// SOLD HELPERS (UK date DD/MM/YYYY)
// =============================
const SOLD_HIDE_DAYS = 7;

function parseUKDate(str) {
  if (!str) return null;
  const parts = String(str).trim().split("/");
  if (parts.length !== 3) return null;

  const day = Number(parts[0]);
  const month = Number(parts[1]);
  const year = Number(parts[2]);

  if (!Number.isInteger(day) || !Number.isInteger(month) || !Number.isInteger(year)) return null;
  if (day < 1 || day > 31 || month < 1 || month > 12 || year < 2000 || year > 2100) return null;

  const d = new Date(year, month - 1, day);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
  return d;
}

function soldTooOld(car) {
  if (!car || !car.soldDate) return false;
  const soldDate = parseUKDate(car.soldDate);
  if (!soldDate) return false;

  const hideAfterMs = SOLD_HIDE_DAYS * 24 * 60 * 60 * 1000;
  return Date.now() - soldDate.getTime() > hideAfterMs;
}

function todayUK() {
  const d = new Date();
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yyyy = String(d.getFullYear());
  return `${dd}/${mm}/${yyyy}`;
}

// =============================
// BASIC HELPERS
// =============================
function send(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
}

function sendJson(res, status, obj) {
  send(res, status, { "Content-Type": "application/json; charset=utf-8" }, JSON.stringify(obj));
}

function sendXml(res, status, xml) {
  send(
    res,
    status,
    { "Content-Type": "application/xml; charset=utf-8" },
    xml
  );
}

function getMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const types = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
  };
  return types[ext] || "application/octet-stream";
}

function serveFile(res, filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return send(res, 404, { "Content-Type": "text/plain; charset=utf-8" }, "Not found");
  }
  const data = fs.readFileSync(filePath);
  return send(res, 200, { "Content-Type": getMime(filePath) }, data);
}

function escapeHtmlForSeo(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

function safeReadJsonArray(filename) {
  const filePath = path.join(__dirname, filename);
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function readGaragesFile() {
  // Legacy file-based garages.json (optional)
  return safeReadJsonArray("garages.json");
}

// =============================
// ADMIN SECURITY - RATE LIMITING
// =============================

const adminFailedAttempts = new Map();

const ADMIN_FAILURE_LIMIT = 10;
const ADMIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;

function getAdminClientIp(req) {
  const { isIP } = require("net");

  const clientIp = String(
    req.headers["cf-connecting-ip"] || ""
  ).trim();

  if (isIP(clientIp)) {
    return clientIp;
  }

  // Local development or missing proxy header
  return String(req.socket.remoteAddress || "unknown");
}

function isAdmin(req) {
  const ip = getAdminClientIp(req);
  const now = Date.now();

  let attempts = adminFailedAttempts.get(ip);

  // Reset expired lockouts
  if (attempts && now >= attempts.resetAt) {
    adminFailedAttempts.delete(ip);
    attempts = null;
  }

  // Block after too many failed attempts
  if (attempts && attempts.count >= ADMIN_FAILURE_LIMIT) {
    return false;
  }

  const key = String(
    req.headers["x-garage-key"] || ""
  ).trim();

  const validKey =
    typeof ADMIN_KEY === "string" &&
    ADMIN_KEY.length >= 32 &&
    key.length > 0 &&
    key === ADMIN_KEY;

  // Successful authentication clears previous failures
  if (validKey) {
    adminFailedAttempts.delete(ip);
    return true;
  }

  // Record failed authentication
  if (attempts) {
    attempts.count += 1;
  } else {
    // Bound memory usage on this server instance
    if (adminFailedAttempts.size >= 5000) {
      const oldestIp = adminFailedAttempts.keys().next().value;
      adminFailedAttempts.delete(oldestIp);
    }

    adminFailedAttempts.set(ip, {
      count: 1,
      resetAt: now + ADMIN_FAILURE_WINDOW_MS
    });
  }

  return false;
}

async function getGarageFromAuth(req) {
  const authHeader = String(
    req.headers.authorization || ""
  ).trim();

  if (!authHeader.startsWith("Bearer ")) {
    return null;
  }

  const token = authHeader
    .replace("Bearer ", "")
    .trim();

  const {
    data: userData,
    error: userError
  } = await supabase.auth.getUser(token);

  if (
    userError ||
    !userData ||
    !userData.user
  ) {
    return null;
  }

  const userId = userData.user.id;

  const { data, error } = await supabase
    .from("garage_users")
    .select("garage_id, role, status")
    .eq("user_id", userId)
    .eq("status", "active")
    .single();

  if (error || !data) {
    return null;
  }

  const {
    data: garage,
    error: garageError
  } = await supabase
    .from("garages")
    .select("account_status")
    .eq("id", data.garage_id)
    .maybeSingle();

  if (garageError || !garage) {
    return null;
  }

  return {
    userId,
    garageId: data.garage_id,
    role: data.role,
    status: data.status,
    accountStatus:
      garage.account_status || "active"
  };
}

function rejectPausedGarage(auth, res) {
  if (auth.accountStatus === "active") {
    return false;
  }

  sendJson(res, 403, {
    success: false,
    message: "Garage account is paused. Changes are disabled."
  });

  return true;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch { }
}

// =============================
// SUPABASE MAPPING (DB -> frontend)
// =============================
function mapDbCar(row) {
  const photos = Array.isArray(row.photos) ? row.photos.filter(Boolean) : [];

  // If you used a join, Supabase may return the garage row under "garages"
  const joinedGarage = row.garages || row.garage || null;

  return {
    id: row.id,
    name: row.name ?? null,
    year: row.year ?? null,
    price: row.price ?? null,
    previousPrice: row.previous_price ?? null,
    priceReducedAt: row.price_reduced_at ?? null,

    // supports both column styles
    garageId: row.garage_id ?? null,

    // ✅ NEW: garageName (used by cars.html so you don’t show UUID)
    garageName: joinedGarage?.name ?? row.garageName ?? null,

    photos,
    photo: photos.length ? photos[0] : null,

    mileage: row.mileage ?? null,
    fuel: row.fuel ?? null,
    transmission: row.transmission ?? null,
    engine: row.engine ?? null,
    owners: row.owners ?? null,
    colour: row.colour ?? null,
    serviceHistory: row.serviceHistory ?? null,

    description: row.description ?? null,
    extras: row.extras ?? null,
    highlight: row.highlight ?? null,

    createdAt: row.created_at ?? null,
    updatedAt: row.updatedAt ?? null,

    status: row.status ?? "available",
    sold: row.sold ?? false,
    soldDate: row.soldDate ?? row.sold_date ?? null,
  };
}

// =============================
// SUPABASE DB FUNCTIONS (CARS)
// =============================

async function dbListCars(countOnly = false) {
  const { data, error } = await supabase
    .from("cars")
    .select(countOnly ? "garage_id,status,sold,soldDate" : `
      *,
      garages (
        id,
        name
      )
    `)
    .order("updatedAt", { ascending: false });

  if (error) throw error;

  return (data || []).map(row => {
    const mapped = mapDbCar(row);
    mapped.garageName = row.garages?.name || null;
    return mapped;
  });
}

async function dbGetCarByName(name) {
  const { data, error } = await supabase
    .from("cars")
    .select(`
      *,
      garages (
        id,
        name
      )
    `)
    .ilike("name", name)
    .limit(1);

  if (error) throw error;

  const row = (data || [])[0];
  if (!row) return null;

  const mapped = mapDbCar(row);
  mapped.garageName = row.garages?.name || null;

  return mapped;
}

function normaliseVehicleHighlight(value) {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw new Error("Vehicle highlight must be text.");
  }

  const highlight = value.trim().replace(/\s+/g, " ");

  if (highlight.length > 25) {
    throw new Error(
      "Vehicle highlight must be 25 characters or fewer."
    );
  }

  return highlight || null;
}

async function dbInsertCar(payload) {
  const name = String(payload.name || "").trim();

  const garage_id_raw = payload.garage_id ?? payload.garageId ?? null;
  const garage_id = garage_id_raw ? String(garage_id_raw).trim() : null;

  const row = {
    name,
    year: Number(payload.year),
    price: Number(payload.price),
    garage_id,
    mileage: payload.mileage
      ? Number(String(payload.mileage).replace(/[,\s.]/g, ""))
      : null,
    fuel: payload.fuel ?? null,
    transmission: payload.transmission ?? null,
    engine: payload.engine ?? null,
    owners: payload.owners ?? null,
    colour: payload.colour ?? null,
    serviceHistory: payload.serviceHistory ?? null,
    description: (payload.description && String(payload.description).trim())
      ? String(payload.description).trim()
      : null,
    photos: (Array.isArray(payload.photos) ? payload.photos : [])
      .map(x => String(x).trim())
      .filter(Boolean),
    extras: (payload.extras && String(payload.extras).trim())
      ? String(payload.extras).trim()
      : null,

    highlight: normaliseVehicleHighlight(payload.highlight),

    status: "available",
    sold: false,
    soldDate: null,
    updatedAt: new Date().toISOString(),
  };

  const { error } = await supabase
    .from("cars")
    .insert(row);

  if (error) throw error;
}

async function dbUpdateCar(payload, garageId = null) {
  const row = {
    name: payload.name,
    year: Number(payload.year),
    price: Number(payload.price),

    mileage: payload.mileage
      ? Number(String(payload.mileage).replace(/[,\s.]/g, ""))
      : null,

    fuel: payload.fuel ?? null,
    transmission: payload.transmission ?? null,
    engine: payload.engine ?? null,
    owners: payload.owners ?? null,
    colour: payload.colour ?? null,
    serviceHistory: payload.serviceHistory ?? null,
    description: payload.description ?? null,
    photos: payload.photos ?? [],
    extras: payload.extras ?? null,
    updatedAt: new Date().toISOString()
  };

  if (Object.prototype.hasOwnProperty.call(payload, "highlight")) {
    row.highlight = normaliseVehicleHighlight(payload.highlight);
  }

  let existingQuery = supabase
    .from("cars")
    .select("price, created_at, previous_price, price_reduced_at, status, sold, soldDate, photos")
    .eq("id", payload.id);

  if (garageId) {
    existingQuery = existingQuery.eq("garage_id", garageId);
  }

  const { data: existingCar, error: existingError } =
    await existingQuery.maybeSingle();

  if (existingError) throw existingError;
  if (!existingCar) return null;

  const wasSold =
    String(existingCar.status || "").toLowerCase() === "sold" ||
    existingCar.sold === true;

  const oldPhotos = Array.isArray(existingCar.photos)
    ? existingCar.photos
    : [];

  const newPhotos = Array.isArray(payload.photos)
    ? payload.photos
    : [];

  const addingPhotos = newPhotos.some(url => !oldPhotos.includes(url));
  const relisting = payload.relist === true;

  function relistError(message) {
    const error = new Error(message);
    error.code = "RELIST_CONFLICT";
    throw error;
  }

  if (relisting) {
    if (!wasSold) {
      relistError("Vehicle status has changed. Please refresh and retry.");
    }

    if (!newPhotos.length || !newPhotos.every(url =>
      typeof url === "string" && url.trim()
    )) {
      relistError("Upload at least one photograph before relisting.");
    }

    const photoCheck = await checkRelistCover(newPhotos);

    if (photoCheck === "photo-check-unavailable") {
      relistError("Photographs could not be verified. Please try again shortly.");
    }

    if (photoCheck !== "ok") {
      relistError("A working cover photograph is required before relisting.");
    }

    row.status = "available";
    row.sold = false;
    row.soldDate = null;
  } else if (wasSold && addingPhotos) {
    relistError("New photographs must be saved together with relisting this SOLD vehicle.");
  }

  const oldPrice = Number(existingCar.price);
  const newPrice = Number(payload.price);
  const listedAt = Date.parse(existingCar.created_at || "");

  const listedLongEnough =
    Number.isFinite(listedAt) &&
    Date.now() - listedAt >= 7 * 24 * 60 * 60 * 1000;

  if (newPrice < oldPrice && listedLongEnough) {
    row.previous_price = oldPrice;
    row.price_reduced_at = new Date().toISOString();
  } else if (newPrice !== oldPrice) {
    row.previous_price = null;
    row.price_reduced_at = null;
  }

  let query = supabase
    .from("cars")
    .update(row)
    .eq("id", payload.id);

  if (garageId) {
    query = query.eq("garage_id", garageId);
  }

  for (const field of ["status", "sold", "soldDate", "photos"]) {
    const value = existingCar[field];

    query = value == null
      ? query.is(field, null)
      : query.eq(field, field === "photos" ? JSON.stringify(value) : value);
  }

  const { data, error } = await query
    .select("id")
    .maybeSingle();

  if (error) throw error;

  if (!data) {
    relistError("Vehicle details have changed. Please refresh and retry.");
  }

  return data;
}

async function dbDeleteCarByName(name) {
  const { error, count } = await supabase
    .from("cars")
    .delete({ count: "exact" })
    .eq("name", name);

  if (error) throw error;
  return count || 0;
}

async function checkRelistCover(photos) {
  const cover = Array.isArray(photos)
    ? photos.filter(Boolean)[0]
    : null;

  if (typeof cover !== "string" || !cover.trim()) {
    return "photos-required";
  }

  let url;

  try {
    url = new URL(cover);
  } catch {
    return "photos-required";
  }

  if (
    url.origin !== "https://res.cloudinary.com" ||
    url.username || url.password ||
    !url.pathname.startsWith(
      "/" + process.env.CLOUDINARY_CLOUD_NAME + "/image/upload/"
    )
  ) {
    return "photos-required";
  }

  try {
    const response = await fetch(url, {
      method: "HEAD",
      redirect: "error",
      signal: AbortSignal.timeout(5000)
    });

    if (response.status === 404 || response.status === 410) {
      return "photos-required";
    }

    if (!response.ok) return "photo-check-unavailable";

    return /^image\//i.test(
      response.headers.get("content-type") || ""
    ) ? "ok" : "photos-required";

  } catch {
    return "photo-check-unavailable";
  }
}

async function dbChangeCarStatus(id, update, garageId = null) {
  let query = supabase.from("cars").update(update).eq("id", id);

  if (garageId) {
    query = query.eq("garage_id", garageId);
  }

  if (update.status !== "sold") {
    let readQuery = supabase
      .from("cars")
      .select("status, sold, photos")
      .eq("id", id);

    if (garageId) {
      readQuery = readQuery.eq("garage_id", garageId);
    }

    const { data: current, error: readError } =
      await readQuery.maybeSingle();

    if (readError) throw readError;
    if (!current) return "missing";

    const wasSold =
      String(current.status || "").toLowerCase() === "sold" ||
      current.sold === true;

    if (wasSold) {
      const hasPhotos = Array.isArray(current.photos) &&
        current.photos.some(url => typeof url === "string" && url.trim());

      if (!hasPhotos) return "photos-required";

      const photoCheck = await checkRelistCover(current.photos);
      if (photoCheck !== "ok") return photoCheck;

      query = query.eq("photos", JSON.stringify(current.photos));
    }

    query = current.status == null
      ? query.is("status", null)
      : query.eq("status", current.status);

    query = current.sold == null
      ? query.is("sold", null)
      : query.eq("sold", current.sold);
  }

  const { data, error } = await query.select("id").maybeSingle();

  if (error) throw error;

  return data ? "updated" : "changed";
}

async function dbMarkSoldByName(name) {
  const soldDate = todayUK();

  const { error, data } = await supabase
    .from("cars")
    .update({
      sold: true,
      soldDate,
      updatedAt: new Date().toISOString(),
    })
    .eq("name", name)
    .select("soldDate")
    .single();

  if (error) throw error;
  return data?.soldDate || soldDate;
}

async function dbGetCarById(id) {
  const { data, error } = await supabase
    .from("cars")
    .select(`
      *,
      garages (
        id,
        name
      )
    `)
    .eq("id", id)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  const mapped = mapDbCar(data);
  mapped.garageName = data.garages?.name || null;

  return mapped;
}


// =============================
// SUPABASE DB FUNCTIONS (GARAGES)
// =============================

async function dbListGarages() {
  const { data, error } = await supabase
    .from("garages")
    .select(`
  id,
  name,
  address,
  town,
  postcode,
  phone,
  email,
  website,
  logo_url,
  banner_url,
  opening_hours,
  description
`)
    .eq("account_status", "active")
    .eq("public_status", "live")
    .order("name", { ascending: true });

  if (error) throw error;
  return data || [];
}

async function dbGetGarageById(id) {
  const cleanId = String(id || "").trim();
  if (!cleanId) return null;

  const { data, error } = await supabase
    .from("garages")
    .select(`
      id,
      name,
      address,
      town,
      postcode,
      phone,
      email,
website,
logo_url,
banner_url,
opening_hours,
description,
account_status,
public_status
`)
    .eq("id", cleanId)
    .single();

  if (error) throw error;
  return data || null;
}

async function dbUpdateGarage(id, payload) {
  const cleanId = String(id || "").trim();

  if (!cleanId) {
    throw new Error("Missing garage id");
  }

  const row = {
    name: payload.name ? String(payload.name).trim() : null,
    phone: payload.phone ? String(payload.phone).trim() : null,
    email: payload.email ? String(payload.email).trim() : null,
    website: payload.website ? String(payload.website).trim() : null,
    address: payload.address ? String(payload.address).trim() : null,
    town: payload.town ? String(payload.town).trim() : null,
    postcode: payload.postcode ? String(payload.postcode).trim() : null,
    opening_hours: payload.opening_hours ? String(payload.opening_hours).trim() : null,
    description: payload.description ? String(payload.description).trim() : null,
  };

  if (payload.logo_url !== undefined) {
    row.logo_url = payload.logo_url
      ? String(payload.logo_url).trim()
      : null;
  }

  if (payload.banner_url !== undefined) {
    row.banner_url = payload.banner_url
      ? String(payload.banner_url).trim()
      : null;
  }

  const { error } = await supabase
    .from("garages")
    .update(row)
    .eq("id", cleanId);

  if (error) throw error;
}

async function dbAdminUpdateGarage(id, payload) {
  const cleanId = String(id || "").trim();

  if (!cleanId) {
    throw new Error("Missing garage id");
  }

  const row = {
    name: payload.name ? String(payload.name).trim() : null,
    phone: payload.phone ? String(payload.phone).trim() : null,
    email: payload.email ? String(payload.email).trim() : null,
    website: payload.website ? String(payload.website).trim() : null,
    address: payload.address ? String(payload.address).trim() : null,
    town: payload.town ? String(payload.town).trim() : null,
    postcode: payload.postcode ? String(payload.postcode).trim() : null,
    opening_hours: payload.opening_hours
      ? String(payload.opening_hours).trim()
      : null,
    description: payload.description
      ? String(payload.description).trim()
      : null
  };

  if (payload.logo_url !== undefined) {
    row.logo_url = payload.logo_url
      ? String(payload.logo_url).trim()
      : null;
  }

  if (payload.banner_url !== undefined) {
    row.banner_url = payload.banner_url
      ? String(payload.banner_url).trim()
      : null;
  }

  const accountStatus = String(
    payload.account_status || ""
  ).trim().toLowerCase();

  if (["active", "paused"].includes(accountStatus)) {
    row.account_status = accountStatus;
  }

  const publicStatus = String(
    payload.public_status || ""
  ).trim().toLowerCase();

  if (["live", "hidden"].includes(publicStatus)) {
    row.public_status = publicStatus;
  }

  const billingStatus = String(
    payload.billing_status || ""
  ).trim().toLowerCase();

  if (
    ["free_permanent", "free_trial", "paying"].includes(
      billingStatus
    )
  ) {
    row.billing_status = billingStatus;
  }

  const serviceType = String(
    payload.service_type || ""
  ).trim().toLowerCase();

  if (["self_service", "managed"].includes(serviceType)) {
    row.service_type = serviceType;
  }

  if (payload.founding_garage !== undefined) {
    row.founding_garage =
      payload.founding_garage === true ||
      String(payload.founding_garage).toLowerCase() === "true";
  }

  if (payload.trial_start !== undefined) {
    row.trial_start = payload.trial_start || null;
  }

  if (payload.trial_end !== undefined) {
    row.trial_end = payload.trial_end || null;
  }

  if (payload.package_name !== undefined) {
    row.package_name =
      String(payload.package_name || "").trim() || "Standard";
  }

  if (payload.monthly_price !== undefined) {
    const monthlyPrice = Number(payload.monthly_price);

    if (!Number.isFinite(monthlyPrice) || monthlyPrice < 0) {
      throw new Error("Invalid monthly price");
    }

    row.monthly_price = monthlyPrice;
  }

  if (payload.next_review_date !== undefined) {
    row.next_review_date = payload.next_review_date || null;
  }

  if (payload.internal_notes !== undefined) {
    row.internal_notes =
      String(payload.internal_notes || "").trim() || null;
  }

  const { error } = await supabase
    .from("garages")
    .update(row)
    .eq("id", cleanId);

  if (error) throw error;
}

async function dbGetGaragesByIds(ids) {
  const clean = [...new Set((ids || []).filter(Boolean))];
  if (!clean.length) return [];

  const { data, error } = await supabase
    .from("garages")
    .select("id, name, account_status, public_status")
    .in("id", clean);

  if (error) throw error;
  return data || [];
}


// =============================
// SERVER
// =============================

async function cleanupUploadFiles(files) {
  await Promise.all(files.map(async file => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await fs.promises.unlink(file.path);
        return;
      } catch (error) {
        if (error.code === "ENOENT") return;

        if (attempt < 2 && ["EBUSY", "EPERM"].includes(error.code)) {
          await new Promise(resolve => setTimeout(resolve, 150));
          continue;
        }

        console.warn("[UPLOAD CLEANUP] Temporary file removal failed:", error.code);
        return;
      }
    }
  }));
}

const server = http.createServer(async (req, res) => {
  const base = `http://${req.headers.host || "localhost"}`;
  const urlObj = new URL(req.url, base);
  const pathname = urlObj.pathname;

  // =============================
  // ROUTE: POST /upload (Cloudinary multiple)
  // Field name: "photos" (up to 12)
  // Returns: { success: true, urls: [...] }
  // =============================
  if (req.method === "POST" && pathname === "/upload") {
    const auth = await getGarageFromAuth(req);

    if (!auth) {
      return sendJson(res, 401, {
        success: false,
        message: "Unauthorized"
      });
    }

    if (rejectPausedGarage(auth, res)) {
      return;
    }

    return upload.array("photos", 20)(req, res, async (err) => {
      if (err) {
        console.error("multer error:", err);

        return sendJson(res, 400, {
          success: false,
          message: "Upload parse failed"
        });
      }

      const files = Array.isArray(req.files)
        ? req.files
        : [];

      if (!files.length) {
        return sendJson(res, 400, {
          success: false,
          message:
            "No files uploaded. Field name must be 'photos'."
        });
      }

      try {
        const shouldCompress =
          process.env.VEHICLE_PHOTO_COMPRESSION_ENABLED === "true" &&
          req.body?.uploadPurpose === "vehicle-photo";

        const results = await Promise.allSettled(
          files.map(file =>
            uploadPhoto(cloudinary.uploader, file.path, {
              folder: "cars",
              tags: [
                "iowcarfinder-managed-car-photo",
                `iowcarfinder-garage-${auth.garageId}`
              ]
            }, shouldCompress)
          )
        );

        const failed = results.find(result => result.status === "rejected");
        if (failed) throw failed.reason;

        const urls = results.map(result => result.value.secure_url);

        await cleanupUploadFiles(files);

        return sendJson(res, 200, {
          success: true,
          urls
        });

      } catch (error) {
        console.error(
          "Cloudinary upload failed:",
          error
        );

        await cleanupUploadFiles(files);

        return sendJson(res, 500, {
          success: false,
          message: "Cloudinary upload failed"
        });
      }
    });
  }

  // =============================
  // Admin: POST /admin-upload
  // Field name: "photos" (up to 12)
  // Returns: { success: true, urls: [...] }
  // =============================
  if (req.method === "POST" && pathname === "/admin-upload") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    return upload.array("photos", 20)(req, res, async (err) => {
      if (err) {
        console.error("admin multer error:", err);
        return sendJson(res, 400, {
          success: false,
          message: "Upload parse failed"
        });
      }

      const files = Array.isArray(req.files) ? req.files : [];

      if (!files.length) {
        return sendJson(res, 400, {
          success: false,
          message: "No files uploaded. Field name must be 'photos'."
        });
      }

      try {
        const garageId = String(req.body?.garageId || "").trim();

        const { data: garage, error: garageError } = await supabase
          .from("garages")
          .select("id")
          .eq("id", garageId)
          .maybeSingle();

        if (garageError || !garage) {
          await cleanupUploadFiles(files);

          return sendJson(res, 400, {
            success: false,
            message: "Invalid garage selected."
          });
        }

        const shouldCompress =
          process.env.VEHICLE_PHOTO_COMPRESSION_ENABLED === "true" &&
          req.body?.uploadPurpose === "vehicle-photo";

        const results = await Promise.allSettled(
          files.map(file =>
            uploadPhoto(cloudinary.uploader, file.path, {
              folder: "cars",
              tags: [
                "iowcarfinder-managed-car-photo",
                `iowcarfinder-garage-${garage.id}`
              ]
            }, shouldCompress)
          )
        );

        const failed = results.find(result => result.status === "rejected");
        if (failed) throw failed.reason;

        const urls = results.map(result => result.value.secure_url);

        await cleanupUploadFiles(files);

        return sendJson(res, 200, {
          success: true,
          urls
        });

      } catch (e) {
        console.error("Admin Cloudinary upload failed:", e);

        await cleanupUploadFiles(files);

        return sendJson(res, 500, {
          success: false,
          message: "Cloudinary upload failed"
        });
      }
    });
  }

  // -----------------------------
  // STATIC FILES
  // -----------------------------
  if (req.method === "GET" && pathname === "/favicon.ico") {
    return serveFile(res, path.join(__dirname, "favicon.ico"));
  }

  // -----------------------------
  // SITEMAP
  // -----------------------------
  if (req.method === "GET" && pathname === "/sitemap.xml") {
    try {
      const baseUrl = "https://www.iowcarfinder.co.uk";

      const visibleGarages = await dbListGarages();

      const visibleGarageIds = new Set(
        visibleGarages.map(garage => String(garage.id))
      );

      const cars = (await dbListCars())
        .filter(car => !soldTooOld(car))
        .filter(car =>
          car.id &&
          visibleGarageIds.has(String(car.garageId))
        );

      const urls = [
        `${baseUrl}/`,
        `${baseUrl}/cars-page`,
        `${baseUrl}/garages`,
        `${baseUrl}/for-garages`,

        ...visibleGarages
          .filter(garage => garage.id)
          .map(garage =>
            `${baseUrl}/garage?id=${encodeURIComponent(garage.id)}`
          ),

        ...cars.map(car =>
          `${baseUrl}/car?id=${encodeURIComponent(car.id)}`
        )
      ];

      const xml =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
        urls.map(url =>
          `  <url>\n` +
          `    <loc>${url.replace(/&/g, "&amp;")}</loc>\n` +
          `  </url>`
        ).join("\n") +
        `\n</urlset>`;

      return sendXml(res, 200, xml);

    } catch (error) {
      console.error("GET /sitemap.xml error:", error);

      return send(
        res,
        500,
        { "Content-Type": "text/plain; charset=utf-8" },
        "Could not generate sitemap"
      );
    }
  }

  if (req.method === "GET") {
    if (pathname.startsWith("/images/")) {
      const imagesRoot = path.resolve(__dirname, "images");

      const imagePath = path.resolve(
        imagesRoot,
        "." + pathname.slice("/images".length)
      );

      const isInsideImages =
        imagePath === imagesRoot ||
        imagePath.startsWith(imagesRoot + path.sep);

      if (!isInsideImages) {
        return send(
          res,
          404,
          { "Content-Type": "text/plain; charset=utf-8" },
          "Not found"
        );
      }

      return serveFile(res, imagePath);
    }

    const allowedStaticExtensions = new Set([
      ".html",
      ".css",
      ".png",
      ".jpg",
      ".jpeg",
      ".webp",
      ".svg",
      ".ico"
    ]);

    const extension = path.extname(pathname).toLowerCase();
    const projectRoot = path.resolve(__dirname);
    const possible = path.resolve(projectRoot, "." + pathname);

    const isInsideProject =
      possible === projectRoot ||
      possible.startsWith(projectRoot + path.sep);

    const isHiddenFile = path
      .basename(possible)
      .startsWith(".");

    if (
      pathname !== "/" &&
      isInsideProject &&
      !isHiddenFile &&
      allowedStaticExtensions.has(extension) &&
      fs.existsSync(possible) &&
      fs.statSync(possible).isFile()
    ) {
      return serveFile(res, possible);
    }
  }

  // -----------------------------
  // API: GET /cars
  // -----------------------------
  if (req.method === "GET" && pathname === "/cars") {
    try {
      const countOnly = urlObj.searchParams.get("view") === "count";
      const carsRaw = (await dbListCars(countOnly)).filter((c) => !soldTooOld(c));

      const garageIds = carsRaw.map(c => c.garageId).filter(Boolean);
      const garages = await dbGetGaragesByIds(garageIds);

      const visibleGarages = garages.filter(
        garage =>
          garage.account_status === "active" &&
          garage.public_status === "live"
      );

      const visibleGarageIds = new Set(
        visibleGarages.map(garage => String(garage.id))
      );

      const garageMap = new Map(
        visibleGarages.map(garage => [
          String(garage.id),
          garage.name
        ])
      );

      const cars = carsRaw
        .filter(car =>
          visibleGarageIds.has(String(car.garageId))
        )
        .map(car => ({
          ...car,
          garageName:
            garageMap.get(String(car.garageId)) || null
        }));

      if (countOnly) {
        const availableCount = cars.filter(car => {
          const status = String(car.status || "").toLowerCase();
          return status !== "sold" && status !== "reserved" && car.sold !== true;
        }).length;

        return sendJson(res, 200, { availableCount });
      }

      if (urlObj.searchParams.get("view") === "summary") {
        const summaries = cars.map(car => ({
          id: car.id,
          name: car.name,
          year: car.year,
          price: car.price,
          previousPrice: car.previousPrice,
          priceReducedAt: car.priceReducedAt,
          garageId: car.garageId,
          garageName: car.garageName,
          photo: car.photo,
          mileage: car.mileage,
          fuel: car.fuel,
          transmission: car.transmission,
          engine: car.engine,
          colour: car.colour,
          highlight: car.highlight,
          createdAt: car.createdAt,
          status: car.status,
          sold: car.sold,
          soldDate: car.soldDate
        }));

        return sendJson(res, 200, summaries);
      }

      return sendJson(res, 200, cars);
    } catch (e) {
      console.error("GET /cars error:", e);
      return sendJson(res, 500, { success: false, message: "Database error" });
    }
  }

  // API: GET /car-data?id=
  if (req.method === "GET" && pathname === "/car-data") {
    const id = String(urlObj.searchParams.get("id") || "").trim();
    if (!id) return sendJson(res, 400, { success: false, message: "Missing id" });

    try {
      const car = await dbGetCarById(id);
      if (!car || soldTooOld(car)) {
        return sendJson(res, 404, { success: false, message: "Car not found" });
      }

      // If you have garageName already on car, you may not even need this:
      const garage = car.garageId
        ? await dbGetGarageById(car.garageId)
        : null;

      if (
        !garage ||
        garage.account_status !== "active" ||
        garage.public_status !== "live"
      ) {
        return sendJson(res, 404, {
          success: false,
          message: "Car not found"
        });
      }

      const {
        account_status,
        public_status,
        ...publicGarage
      } = garage;

      return sendJson(res, 200, {
        car,
        garage: publicGarage
      });
    } catch (e) {
      console.error("GET /car-data error:", e);
      return sendJson(res, 500, { success: false, message: "Database error" });
    }
  }

  // -----------------------------
  // (Optional/legacy) GET /garages-data from file
  // -----------------------------
  if (req.method === "GET" && pathname === "/garages-data") {
    try {
      const garages = await dbListGarages();
      return sendJson(res, 200, garages);
    } catch (e) {
      console.error("GET /garages-data error:", e);
      return sendJson(res, 500, {
        success: false,
        message: "Could not load garages."
      });
    }
  }

  // -----------------------------
  // Analytics: POST /analytics-event
  // Stage 1: car views and garage views
  // -----------------------------
  if (req.method === "POST" && pathname === "/analytics-event") {
    let data;

    try {
      const raw = await readBody(req);
      data = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, {
        success: false,
        message: "Bad JSON"
      });
    }

    const eventType = String(
      data.eventType || data.event_type || ""
    ).trim().toLowerCase();

    const carId = String(
      data.carId || data.car_id || ""
    ).trim();

    const garageId = String(
      data.garageId || data.garage_id || ""
    ).trim();

    if (![
      "car_view",
      "garage_view",
      "call_click",
      "email_click",
      "directions_click",
      "website_click",
      "share_click",
      "homepage_view",
      "browse_cars_view"
    ].includes(eventType)) {
      return sendJson(res, 400, {
        success: false,
        message: "Invalid analytics event"
      });
    }

    try {
      const analyticsRow = {
        event_type: eventType,
        garage_id: null,
        car_id: null
      };

      const actionEvents = [
        "call_click",
        "email_click",
        "directions_click",
        "website_click",
        "share_click"
      ];

      if (
        eventType === "homepage_view" ||
        eventType === "browse_cars_view"
      ) {
        const { error } = await supabase
          .from("analytics_events")
          .insert(analyticsRow);

        if (error) throw error;

        return sendJson(res, 200, {
          success: true
        });
      }

      if (
        eventType === "car_view" ||
        (actionEvents.includes(eventType) && carId)
      ) {
        if (!carId) {
          return sendJson(res, 400, {
            success: false,
            message: "Missing car id"
          });
        }

        const { data: car, error: carError } = await supabase
          .from("cars")
          .select("id, garage_id")
          .eq("id", carId)
          .maybeSingle();

        if (carError) throw carError;

        if (!car) {
          return sendJson(res, 404, {
            success: false,
            message: "Car not found"
          });
        }

        analyticsRow.car_id = car.id;
        analyticsRow.garage_id = car.garage_id || null;

      } else if (
        eventType === "garage_view" ||
        (actionEvents.includes(eventType) && garageId)
      ) {
        if (!garageId) {
          return sendJson(res, 400, {
            success: false,
            message: "Missing garage id"
          });
        }

        const { data: garage, error: garageError } = await supabase
          .from("garages")
          .select("id")
          .eq("id", garageId)
          .maybeSingle();

        if (garageError) throw garageError;

        if (!garage) {
          return sendJson(res, 404, {
            success: false,
            message: "Garage not found"
          });
        }

        analyticsRow.garage_id = garage.id;

      } else {
        return sendJson(res, 400, {
          success: false,
          message: "Missing car or garage id"
        });
      }

      const { error: insertError } = await supabase
        .from("analytics_events")
        .insert(analyticsRow);

      if (insertError) throw insertError;

      return sendJson(res, 200, {
        success: true
      });

    } catch (e) {
      console.error("POST /analytics-event error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Could not record analytics event"
      });
    }
  }

  // -----------------------------
  // Auth: GET /my-garage
  // -----------------------------
  if (req.method === "GET" && pathname === "/my-garage") {
    const auth = await getGarageFromAuth(req);

    if (!auth) {
      return sendJson(res, 401, {
        success: false,
        message: "Unauthorized"
      });
    }

    try {
      const garage = await dbGetGarageById(auth.garageId);

      if (!garage) {
        return sendJson(res, 404, {
          success: false,
          message: "Garage not found"
        });
      }

      return sendJson(res, 200, {
        success: true,
        garage
      });

    } catch (e) {
      console.error("GET /my-garage error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Database error"
      });
    }
  }


  // -----------------------------
  // Admin: GET /admin-site-analytics
  // Homepage and Browse Cars views
  // -----------------------------
  if (req.method === "GET" && pathname === "/admin-site-analytics") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    const range = String(
      urlObj.searchParams.get("range") || "30d"
    ).trim().toLowerCase();

    if (!["7d", "30d", "all"].includes(range)) {
      return sendJson(res, 400, {
        success: false,
        message: "Invalid range"
      });
    }

    const days = range === "7d" ? 7 : range === "30d" ? 30 : null;

    const sinceIso = days
      ? new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
      : null;

    try {
      async function countPageViews(eventType) {
        let query = supabase
          .from("analytics_events")
          .select("id", { count: "exact", head: true })
          .eq("event_type", eventType);

        if (sinceIso) {
          query = query.gte("created_at", sinceIso);
        }

        const { count, error } = await query;

        if (error) throw error;

        return count || 0;
      }

      const [homepageViews, browseCarsViews] = await Promise.all([
        countPageViews("homepage_view"),
        countPageViews("browse_cars_view")
      ]);

      return sendJson(res, 200, {
        success: true,
        range,
        totals: {
          homepageViews,
          browseCarsViews
        }
      });

    } catch (error) {
      console.error("GET /admin-site-analytics error:", error);

      return sendJson(res, 500, {
        success: false,
        message: "Could not load website analytics"
      });
    }
  }

  // -----------------------------
  // Admin: GET /admin-analytics
  // Example:
  // /admin-analytics?garageId=GARAGE_ID&range=30d
  // Ranges: 7d, 30d, all
  // -----------------------------
  if (req.method === "GET" && pathname === "/admin-analytics") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    const garageId = String(
      urlObj.searchParams.get("garageId") || ""
    ).trim();

    const range = String(
      urlObj.searchParams.get("range") || "30d"
    ).trim().toLowerCase();

    if (!garageId) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing garageId"
      });
    }

    if (!["7d", "30d", "all"].includes(range)) {
      return sendJson(res, 400, {
        success: false,
        message: "Invalid range"
      });
    }

    let sinceIso = null;

    if (range === "7d") {
      sinceIso = new Date(
        Date.now() - (7 * 24 * 60 * 60 * 1000)
      ).toISOString();
    }

    if (range === "30d") {
      sinceIso = new Date(
        Date.now() - (30 * 24 * 60 * 60 * 1000)
      ).toISOString();
    }

    try {
      const garage = await dbGetGarageById(garageId);

      if (!garage) {
        return sendJson(res, 404, {
          success: false,
          message: "Garage not found"
        });
      }

      /*
  Load every analytics row in batches.
  This avoids silently stopping at Supabase's normal row limit.
*/

      const events = [];
      const pageSize = 1000;
      let from = 0;

      while (true) {
        let eventsQuery = supabase
          .from("analytics_events")
          .select("event_type, car_id, created_at")
          .eq("garage_id", garageId)
          .order("id", { ascending: true })
          .range(from, from + pageSize - 1);

        if (sinceIso) {
          eventsQuery = eventsQuery.gte("created_at", sinceIso);
        }

        const {
          data: eventBatch,
          error: eventsError
        } = await eventsQuery;

        if (eventsError) throw eventsError;

        const batch = eventBatch || [];
        events.push(...batch);

        if (batch.length < pageSize) {
          break;
        }

        from += pageSize;
      }

      const { data: cars, error: carsError } = await supabase
        .from("cars")
        .select("id, name, status, sold")
        .eq("garage_id", garageId);

      if (carsError) throw carsError;

      const eventTotals = {
        garage_view: 0,
        car_view: 0,
        call_click: 0,
        email_click: 0,
        directions_click: 0,
        website_click: 0,
        share_click: 0
      };

      const vehicleMap = new Map(
        (cars || []).map(car => [
          String(car.id),
          {
            carId: car.id,
            name: car.name || "Unnamed vehicle",
            status: car.status || "available",
            views: 0,
            callClicks: 0,
            emailClicks: 0,
            directionsClicks: 0,
            websiteClicks: 0,
            shareClicks: 0
          }
        ])
      );

      events.forEach(event => {
        const eventType = String(event.event_type || "");

        if (Object.prototype.hasOwnProperty.call(eventTotals, eventType)) {
          eventTotals[eventType] += 1;
        }

        if (!event.car_id) return;

        const vehicle = vehicleMap.get(String(event.car_id));
        if (!vehicle) return;

        if (eventType === "car_view") {
          vehicle.views += 1;
        }

        if (eventType === "call_click") {
          vehicle.callClicks += 1;
        }

        if (eventType === "email_click") {
          vehicle.emailClicks += 1;
        }

        if (eventType === "directions_click") {
          vehicle.directionsClicks += 1;
        }

        if (eventType === "website_click") {
          vehicle.websiteClicks += 1;
        }

        if (eventType === "share_click") {
          vehicle.shareClicks += 1;
        }
      });

      const contactActions =
        eventTotals.call_click +
        eventTotals.email_click +
        eventTotals.directions_click +
        eventTotals.website_click +
        eventTotals.share_click;

      const vehicles = [...vehicleMap.values()]
        .map(vehicle => ({
          ...vehicle,
          contactActions:
            vehicle.callClicks +
            vehicle.emailClicks +
            vehicle.directionsClicks +
            vehicle.websiteClicks +
            vehicle.shareClicks
        }))
        .sort((a, b) =>
          b.views - a.views ||
          b.contactActions - a.contactActions ||
          a.name.localeCompare(b.name)
        );

      return sendJson(res, 200, {
        success: true,
        range,
        garage: {
          id: garage.id,
          name: garage.name
        },
        totals: {
          garageViews: eventTotals.garage_view,
          carViews: eventTotals.car_view,
          contactActions,
          callClicks: eventTotals.call_click,
          emailClicks: eventTotals.email_click,
          directionsClicks: eventTotals.directions_click,
          websiteClicks: eventTotals.website_click,
          shareClicks: eventTotals.share_click
        },
        vehicles
      });

    } catch (error) {
      console.error("GET /admin-analytics error:", error);

      return sendJson(res, 500, {
        success: false,
        message: "Could not load analytics"
      });
    }
  }

  // -----------------------------
  // Auth: PUT /my-garage
  // -----------------------------
  if (req.method === "PUT" && pathname === "/my-garage") {
    const auth = await getGarageFromAuth(req);

    if (!auth) {
      return sendJson(res, 401, {
        success: false,
        message: "Unauthorized"
      });
    }

    if (rejectPausedGarage(auth, res)) {
      return;
    }

    let data;

    try {
      const raw = await readBody(req);
      data = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, {
        success: false,
        message: "Bad JSON"
      });
    }

    try {
      await dbUpdateGarage(auth.garageId, data);

      return sendJson(res, 200, {
        success: true
      });

    } catch (e) {
      console.error("PUT /my-garage error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Garage profile update failed"
      });
    }
  }

  // -----------------------------
  // Auth: GET /my-cars
  // -----------------------------
  if (req.method === "GET" && pathname === "/my-cars") {
    const auth = await getGarageFromAuth(req);

    if (!auth) {
      return sendJson(res, 401, {
        success: false,
        message: "Unauthorized"
      });
    }

    try {
      const cars = await dbListCars();

      const myCars = cars.filter(
        car => String(car.garageId) === String(auth.garageId)
      );

      return sendJson(res, 200, myCars);

    } catch (e) {
      console.error("GET /my-cars error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Database error"
      });
    }
  }

  // -----------------------------
  // Admin: GET /cars-admin
  // -----------------------------
  if (req.method === "GET" && pathname === "/cars-admin") {
    if (!isAdmin(req)) return sendJson(res, 403, { success: false, message: "Forbidden" });

    try {
      const cars = await dbListCars();
      return sendJson(res, 200, cars);
    } catch (e) {
      console.error("GET /cars-admin error:", e);
      return sendJson(res, 500, { success: false, message: "Database error" });
    }
  }

  // -----------------------------
  // API: POST /garage-apply
  // -----------------------------
  if (req.method === "POST" && pathname === "/garage-apply") {
    let data;

    try {
      const raw = await readBody(req);
      data = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, {
        success: false,
        message: "Bad JSON"
      });
    }

    const garageName = String(data.garageName || "").trim();
    const contactName = String(data.contactName || "").trim();
    const email = String(data.email || "").trim().toLowerCase();
    const phone = String(data.phone || "").trim();
    const website = String(data.website || "").trim();
    const message = String(data.message || "").trim();
    const password = String(data.password || "").trim();

    if (!garageName || !email || !password) {
      return sendJson(res, 400, {
        success: false,
        message: "Garage name, email and password are required."
      });
    }

    if (password.length < 8) {
      return sendJson(res, 400, {
        success: false,
        message: "Password must be at least 8 characters."
      });
    }

    try {
      const { data: authData, error: authError } = await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true
      });

      if (authError) {
        console.error("Create auth user error:", authError);

        return sendJson(res, 400, {
          success: false,
          message: authError.message || "Could not create login account."
        });
      }

      const userId = authData?.user?.id;

      if (!userId) {
        return sendJson(res, 500, {
          success: false,
          message: "Login account was not created correctly."
        });
      }

      const { error } = await supabase
        .from("garage_applications")
        .insert({
          garage_name: garageName,
          contact_name: contactName || null,
          email,
          phone: phone || null,
          website: website || null,
          message: message || null,
          user_id: userId,
          status: "pending"
        });

      if (error) {
        console.error("Create garage application error:", error);
        throw error;
      }

      return sendJson(res, 200, {
        success: true
      });

    } catch (err) {
      console.error("POST /garage-apply:", err);

      return sendJson(res, 500, {
        success: false,
        message: "Could not save application."
      });
    }
  }

  // -----------------------------
  // Auth: POST /my-cars
  // -----------------------------
  if (req.method === "POST" && pathname === "/my-cars") {
    const auth = await getGarageFromAuth(req);

    if (!auth) {
      return sendJson(res, 401, {
        success: false,
        message: "Unauthorized"
      });
    }

    if (rejectPausedGarage(auth, res)) {
      return;
    }

    let data;

    try {
      const raw = await readBody(req);
      data = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, {
        success: false,
        message: "Bad JSON"
      });
    }

    const name = String(data.name || "").trim();
    const year = Number(data.year);
    const price = Number(String(data.price).replace(/[£,\s.]/g, ""));
    data.price = price;
    const photos = Array.isArray(data.photos) ? data.photos.filter(Boolean) : [];

    if (Array.isArray(data.photos) && data.photos.length > 100) {
      return sendJson(res, 400, { success: false, message: "Maximum 100 photos per vehicle." });
    }

    if (!name) return sendJson(res, 400, { success: false, message: "Missing name" });
    if (!Number.isInteger(year)) return sendJson(res, 400, { success: false, message: "Year must be integer" });
    if (!Number.isFinite(price) || price <= 0) return sendJson(res, 400, { success: false, message: "Price must be > 0" });
    if (!photos.length) return sendJson(res, 400, { success: false, message: "At least 1 photo required" });

    data.garageId = auth.garageId;
    data.garage_id = auth.garageId;

    try {
      await dbInsertCar(data);
      return sendJson(res, 200, {
        success: true
      });
    } catch (e) {
      console.error("POST /my-cars error:", e);
      return sendJson(res, 500, {
        success: false,
        message: "Database insert failed"
      });
    }
  }

  // -----------------------------
  // Auth: PUT /my-cars
  // -----------------------------
  if (req.method === "PUT" && pathname === "/my-cars") {
    const auth = await getGarageFromAuth(req);

    if (!auth) {
      return sendJson(res, 401, {
        success: false,
        message: "Unauthorized"
      });
    }

    if (rejectPausedGarage(auth, res)) {
      return;
    }

    let data;

    try {
      const raw = await readBody(req);
      data = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, {
        success: false,
        message: "Bad JSON"
      });
    }

    const carId = String(data.id || "").trim();

    if (!carId) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing car id"
      });
    }

    if (Array.isArray(data.photos) && data.photos.length > 100) {
      return sendJson(res, 400, { success: false, message: "Maximum 100 photos per vehicle." });
    }

    data.id = carId;

    try {
      const updatedCar = await dbUpdateCar(
        data,
        auth.garageId
      );

      if (!updatedCar) {
        return sendJson(res, 404, {
          success: false,
          message: "Car not found"
        });
      }

      return sendJson(res, 200, {
        success: true
      });

    } catch (e) {
      if (e.code === "RELIST_CONFLICT") {
        return sendJson(res, 409, {
          success: false,
          message: e.message
        });
      }

      console.error("PUT /my-cars error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Database update failed"
      });
    }
  }

  // -----------------------------
  // API: POST /cars
  // -----------------------------
  if (req.method === "POST" && pathname === "/cars") {
    if (!isAdmin(req)) return sendJson(res, 403, { success: false, message: "Wrong key" });

    let data;
    try {
      const raw = await readBody(req);
      data = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, { success: false, message: "Bad JSON" });
    }

    const name = String(data.name || "").trim();
    const garageId = String(data.garageId || "").trim();
    const year = Number(data.year);
    const price = Number(String(data.price).replace(/[£,\s.]/g, ""));
    data.price = price;
    const photos = Array.isArray(data.photos) ? data.photos.filter(Boolean) : [];

    if (Array.isArray(data.photos) && data.photos.length > 100) {
      return sendJson(res, 400, { success: false, message: "Maximum 100 photos per vehicle." });
    }

    if (!name || !garageId) return sendJson(res, 400, { success: false, message: "Missing name/garageId" });
    if (!Number.isInteger(year)) return sendJson(res, 400, { success: false, message: "Year must be integer" });
    if (!Number.isFinite(price) || price <= 0) return sendJson(res, 400, { success: false, message: "Price must be > 0" });
    if (!photos.length) return sendJson(res, 400, { success: false, message: "At least 1 photo required" });

    try {
      await dbInsertCar(data);
      return sendJson(res, 200, { success: true });
    } catch (e) {
      console.error("POST /cars error:", e);
      return sendJson(res, 500, { success: false, message: "Database insert failed" });
    }
  }

  // -----------------------------
  // Auth: DELETE /my-cars?id=
  // -----------------------------
  if (req.method === "DELETE" && pathname === "/my-cars") {
    const auth = await getGarageFromAuth(req);

    if (!auth) {
      return sendJson(res, 401, {
        success: false,
        message: "Unauthorized"
      });
    }

    if (rejectPausedGarage(auth, res)) {
      return;
    }

    const id = String(
      urlObj.searchParams.get("id") || ""
    ).trim();

    if (!id) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing car id"
      });
    }

    try {
      const { error, count } = await supabase
        .from("cars")
        .delete({ count: "exact" })
        .eq("id", id)
        .eq("garage_id", auth.garageId);

      if (error) throw error;

      if (!count) {
        return sendJson(res, 404, {
          success: false,
          message: "Car not found"
        });
      }

      return sendJson(res, 200, {
        success: true
      });

    } catch (e) {
      console.error("DELETE /my-cars error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Database delete failed"
      });
    }
  }

  // -----------------------------
  // API: POST /cars-sold?name=
  // -----------------------------
  if (req.method === "POST" && pathname === "/cars-sold") {
    if (!isAdmin(req)) return sendJson(res, 403, { success: false, message: "Wrong key" });

    const name = String(urlObj.searchParams.get("name") || "").trim();
    if (!name) return sendJson(res, 400, { success: false, message: "Missing name" });

    try {
      const soldDate = await dbMarkSoldByName(name);
      return sendJson(res, 200, { success: true, soldDate });
    } catch (e) {
      console.error("POST /cars-sold error:", e);
      return sendJson(res, 500, { success: false, message: "Database update failed" });
    }
  }

  // -----------------------------
  // API: POST /cars-status
  // -----------------------------
  if (req.method === "POST" && pathname === "/cars-status") {
    const auth = await getGarageFromAuth(req);

    if (!auth) {
      return sendJson(res, 401, {
        success: false,
        message: "Unauthorized"
      });
    }

    if (rejectPausedGarage(auth, res)) {
      return;
    }

    let data;

    try {
      const raw = await readBody(req);
      data = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, {
        success: false,
        message: "Bad JSON"
      });
    }

    const id = String(data.id || "").trim();
    const status = String(data.status || "").trim().toLowerCase();

    if (!id) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing car id"
      });
    }

    if (!["available", "reserved", "sold"].includes(status)) {
      return sendJson(res, 400, {
        success: false,
        message: "Invalid status"
      });
    }

    try {
      const update = {
        status,
        sold: status === "sold",
        soldDate: status === "sold" ? todayUK() : null,
        updatedAt: new Date().toISOString()
      };

      const outcome = await dbChangeCarStatus(id, update, auth.garageId);

      if (outcome === "photo-check-unavailable") {
        return sendJson(res, 503, {
          success: false,
          message: "Photographs could not be verified. Please try again shortly."
        });
      }

      if (outcome === "photos-required") {
        return sendJson(res, 409, {
          success: false,
          message: "This vehicle no longer has photographs. New photographs are required before relisting."
        });
      }

      if (outcome === "missing" || (outcome === "changed" && status === "sold")) {
        return sendJson(res, 404, {
          success: false,
          message: "Car not found"
        });
      }

      if (outcome !== "updated") {
        return sendJson(res, 409, {
          success: false,
          message: "Vehicle details have changed. Please refresh and try again."
        });
      }

      return sendJson(res, 200, {
        success: true,
        status,
        soldDate: update.soldDate
      });

    } catch (e) {
      console.error("POST /cars-status error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Database update failed"
      });
    }
  }

  // -----------------------------
  // Admin: GET /admin-garage-preview-data?id=
  // Allows admins to preview hidden garages safely
  // -----------------------------
  if (req.method === "GET" && pathname === "/admin-garage-preview-data") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    const id = String(
      urlObj.searchParams.get("id") || ""
    ).trim();

    if (!id) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing garage id"
      });
    }

    try {
      const garage = await dbGetGarageById(id);

      if (!garage) {
        return sendJson(res, 404, {
          success: false,
          message: "Garage not found"
        });
      }

      const allCars = await dbListCars();

      const cars = allCars.filter(
        car =>
          String(car.garageId) === String(id) &&
          !soldTooOld(car)
      );

      return sendJson(res, 200, {
        success: true,
        garage,
        cars
      });

    } catch (e) {
      console.error("GET /admin-garage-preview-data error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Could not load garage preview"
      });
    }
  }

  // -----------------------------
  // Admin: GET /admin-garages-data
  // -----------------------------
  if (req.method === "GET" && pathname === "/admin-garages-data") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    try {
      const { data: garages, error: garageError } = await supabase
        .from("garages")
        .select(`
  id,
  name,
  address,
  town,
  postcode,
  phone,
  email,
  website,
  logo_url,
  banner_url,
  opening_hours,
  description,
  account_status,
  public_status,
  billing_status,
  service_type,
  founding_garage,
  trial_start,
  trial_end,
  package_name,
  monthly_price,
  next_review_date,
  internal_notes
`)
        .order("name", { ascending: true });

      if (garageError) throw garageError;

      const { data: cars, error: carError } = await supabase
        .from("cars")
        .select("id, garage_id, status, sold");

      if (carError) throw carError;

      const counts = new Map();

      (cars || []).forEach((car) => {
        const garageId = car.garage_id;
        if (!garageId) return;

        if (!counts.has(garageId)) {
          counts.set(garageId, {
            total: 0,
            available: 0,
            reserved: 0,
            sold: 0
          });
        }

        const item = counts.get(garageId);
        const status = String(car.status || "available").toLowerCase();

        item.total += 1;

        if (status === "reserved") {
          item.reserved += 1;
        } else if (status === "sold" || car.sold === true) {
          item.sold += 1;
        } else {
          item.available += 1;
        }
      });

      const result = (garages || []).map((garage) => ({
        ...garage,
        counts: counts.get(garage.id) || {
          total: 0,
          available: 0,
          reserved: 0,
          sold: 0
        }
      }));

      return sendJson(res, 200, {
        success: true,
        garages: result
      });

    } catch (e) {
      console.error("GET /admin-garages-data error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Could not load garages."
      });
    }
  }

  // -----------------------------
  // Admin: PUT /admin-garages
  // -----------------------------
  if (req.method === "PUT" && pathname === "/admin-garages") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    let data;

    try {
      const raw = await readBody(req);
      data = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, {
        success: false,
        message: "Bad JSON"
      });
    }

    const id = String(data.id || "").trim();
    const name = String(data.name || "").trim();

    if (!id) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing garage id"
      });
    }

    if (!name) {
      return sendJson(res, 400, {
        success: false,
        message: "Garage name is required"
      });
    }

    try {
      await dbAdminUpdateGarage(id, data);

      return sendJson(res, 200, {
        success: true
      });

    } catch (e) {
      console.error("PUT /admin-garages error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Could not update garage."
      });
    }
  }

  // -----------------------------
  // Admin: GET /admin-cars-data?garageId=
  // -----------------------------
  if (req.method === "GET" && pathname === "/admin-cars-data") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    const garageId = String(urlObj.searchParams.get("garageId") || "").trim();

    if (!garageId) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing garageId"
      });
    }

    try {
      const garage = await dbGetGarageById(garageId);

      if (!garage) {
        return sendJson(res, 404, {
          success: false,
          message: "Garage not found"
        });
      }

      const cars = await dbListCars();

      const garageCars = cars.filter(
        car => String(car.garageId) === String(garageId)
      );

      return sendJson(res, 200, {
        success: true,
        garage,
        cars: garageCars
      });

    } catch (e) {
      console.error("GET /admin-cars-data error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Could not load garage cars."
      });
    }
  }

  // -----------------------------
  // Admin: POST /admin-cars-status
  // -----------------------------
  if (req.method === "POST" && pathname === "/admin-cars-status") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    let data;

    try {
      const raw = await readBody(req);
      data = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, {
        success: false,
        message: "Bad JSON"
      });
    }

    const id = String(data.id || "").trim();
    const status = String(data.status || "").trim().toLowerCase();

    if (!id) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing car id"
      });
    }

    if (!["available", "reserved", "sold"].includes(status)) {
      return sendJson(res, 400, {
        success: false,
        message: "Invalid status"
      });
    }

    try {
      const update = {
        status,
        sold: status === "sold",
        soldDate: status === "sold" ? todayUK() : null,
        updatedAt: new Date().toISOString()
      };

      const outcome = await dbChangeCarStatus(id, update);

      if (outcome === "photo-check-unavailable") {
        return sendJson(res, 503, {
          success: false,
          message: "Photographs could not be verified. Please try again shortly."
        });
      }

      if (outcome === "photos-required") {
        return sendJson(res, 409, {
          success: false,
          message: "This vehicle no longer has photographs. New photographs are required before relisting."
        });
      }

      if (outcome === "missing" || (outcome === "changed" && status === "sold")) {
        return sendJson(res, 404, {
          success: false,
          message: "Car not found"
        });
      }

      if (outcome !== "updated") {
        return sendJson(res, 409, {
          success: false,
          message: "Vehicle details have changed. Please refresh and try again."
        });
      }

      return sendJson(res, 200, {
        success: true,
        status,
        soldDate: update.soldDate
      });

    } catch (e) {
      console.error("POST /admin-cars-status error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Could not update car status."
      });
    }
  }

  // -----------------------------
  // Admin: PUT /admin-cars
  // -----------------------------
  if (req.method === "PUT" && pathname === "/admin-cars") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    let data;

    try {
      const raw = await readBody(req);
      data = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, {
        success: false,
        message: "Bad JSON"
      });
    }

    const id = String(data.id || "").trim();
    const name = String(data.name || "").trim();
    const year = Number(data.year);
    const price = Number(String(data.price).replace(/[£,\s.]/g, ""));
    const photos = Array.isArray(data.photos) ? data.photos.filter(Boolean) : [];

    if (Array.isArray(data.photos) && data.photos.length > 100) {
      return sendJson(res, 400, { success: false, message: "Maximum 100 photos per vehicle." });
    }

    if (!id) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing car id"
      });
    }

    if (!name) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing name"
      });
    }

    if (!Number.isInteger(year)) {
      return sendJson(res, 400, {
        success: false,
        message: "Year must be integer"
      });
    }

    if (!Number.isFinite(price) || price <= 0) {
      return sendJson(res, 400, {
        success: false,
        message: "Price must be > 0"
      });
    }

    if (!photos.length) {
      return sendJson(res, 400, {
        success: false,
        message: "At least 1 photo required"
      });
    }

    data.id = id;
    data.name = name;
    data.year = year;
    data.price = price;
    data.photos = photos;

    try {
      await dbUpdateCar(data);

      return sendJson(res, 200, {
        success: true
      });

    } catch (e) {
      if (e.code === "RELIST_CONFLICT") {
        return sendJson(res, 409, {
          success: false,
          message: e.message
        });
      }

      console.error("PUT /admin-cars error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Could not update vehicle."
      });
    }
  }

  // -----------------------------
  // Admin: DELETE /admin-cars?id=
  // -----------------------------
  if (req.method === "DELETE" && pathname === "/admin-cars") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    const id = String(urlObj.searchParams.get("id") || "").trim();

    if (!id) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing car id"
      });
    }

    try {
      const { error, count } = await supabase
        .from("cars")
        .delete({ count: "exact" })
        .eq("id", id);

      if (error) throw error;

      if (!count) {
        return sendJson(res, 404, {
          success: false,
          message: "Car not found"
        });
      }

      return sendJson(res, 200, {
        success: true
      });

    } catch (e) {
      console.error("DELETE /admin-cars error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Could not delete car."
      });
    }
  }

  // -----------------------------
  // Admin: GET /garage-applications-data
  // -----------------------------
  if (req.method === "GET" && pathname === "/garage-applications-data") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    try {
      const { data, error } = await supabase
        .from("garage_applications")
        .select("*")
        .order("created_at", { ascending: false });

      if (error) throw error;

      return sendJson(res, 200, data || []);
    } catch (e) {
      console.error("POST /cars-status error:", e);
      return sendJson(res, 500, {
        success: false,
        message: "Database update failed"
      });
    }
  }

  // -----------------------------
  // Admin: POST /garage-applications-approve
  // -----------------------------
  if (req.method === "POST" && pathname === "/garage-applications-approve") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    let data;

    try {
      const raw = await readBody(req);
      data = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, {
        success: false,
        message: "Bad JSON"
      });
    }

    const applicationId = String(data.applicationId || "").trim();

    if (!applicationId) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing application id."
      });
    }

    try {
      const { data: application, error: appError } = await supabase
        .from("garage_applications")
        .select("*")
        .eq("id", applicationId)
        .single();

      if (appError || !application) {
        return sendJson(res, 404, {
          success: false,
          message: "Application not found."
        });
      }

      if (!application.user_id) {
        return sendJson(res, 400, {
          success: false,
          message: "This application has no user_id, so it cannot be approved automatically."
        });
      }

      const { data: garage, error: garageError } = await supabase
        .from("garages")
        .insert({
          name: application.garage_name || "Unnamed garage",
          phone: application.phone || null,
          email: application.email || null,
          website: application.website || null,
          description: application.message || null,

          account_status: "active",
          public_status: "hidden",
          billing_status: "free_trial",
          service_type: "self_service",
          founding_garage: false,
          package_name: "Standard",
          monthly_price: 50
        })
        .select("id")
        .single();

      if (garageError || !garage) {
        console.error("Create garage error:", garageError);
        throw garageError;
      }

      const { error: linkError } = await supabase
        .from("garage_users")
        .insert({
          user_id: application.user_id,
          garage_id: garage.id,
          role: "owner",
          status: "active",
          subscription_status: "trial"
        });

      if (linkError) {
        console.error("Create garage user link error:", linkError);
        throw linkError;
      }

      const { error: updateError } = await supabase
        .from("garage_applications")
        .update({
          status: "approved"
        })
        .eq("id", applicationId);

      if (updateError) {
        console.error("Update application error:", updateError);
        throw updateError;
      }

      return sendJson(res, 200, {
        success: true,
        garageId: garage.id
      });

    } catch (e) {
      console.error("POST /garage-applications-approve error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Could not approve application."
      });
    }
  }

  // -----------------------------
  // Admin: POST /garage-applications-reject
  // -----------------------------
  if (req.method === "POST" && pathname === "/garage-applications-reject") {
    if (!isAdmin(req)) {
      return sendJson(res, 403, {
        success: false,
        message: "Forbidden"
      });
    }

    let data;

    try {
      const raw = await readBody(req);
      data = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, {
        success: false,
        message: "Bad JSON"
      });
    }

    const applicationId = String(data.applicationId || "").trim();

    if (!applicationId) {
      return sendJson(res, 400, {
        success: false,
        message: "Missing application id."
      });
    }

    try {
      const { error } = await supabase
        .from("garage_applications")
        .update({
          status: "rejected"
        })
        .eq("id", applicationId);

      if (error) {
        console.error("Reject application error:", error);
        throw error;
      }

      return sendJson(res, 200, {
        success: true
      });

    } catch (e) {
      console.error("POST /garage-applications-reject error:", e);

      return sendJson(res, 500, {
        success: false,
        message: "Could not reject application."
      });
    }
  }

  // -----------------------------
  // PAGES
  // -----------------------------
  if (req.method === "GET" && pathname === "/header.html") {
    return serveFile(res, path.join(__dirname, "public", "header.html"));
  }
  if (req.method === "GET" && pathname === "/iow-dialog.css") {
    return serveFile(res, path.join(__dirname, "public", "iow-dialog.css"));
  }
  if (req.method === "GET" && pathname === "/iow-dialog.js") {
    return serveFile(res, path.join(__dirname, "public", "iow-dialog.js"));
  }

  if (req.method === "GET" && pathname === "/cookie-consent.js") {
    return serveFile(res, path.join(__dirname, "public", "cookie-consent.js"));
  }

  if (req.method === "GET" && pathname === "/") return serveFile(res, path.join(__dirname, "index.html"));
  if (req.method === "GET" && pathname === "/cars-page") return serveFile(res, path.join(__dirname, "cars.html"));
  if (req.method === "GET" && pathname === "/garages") return serveFile(res, path.join(__dirname, "garages-page.html"));
  if (req.method === "GET" && pathname === "/car") {
    const carId = String(urlObj.searchParams.get("id") || "").trim();
    const htmlPath = path.join(__dirname, "car.html");

    if (urlObj.searchParams.get("preview") === "1") {
      const html = fs.readFileSync(htmlPath, "utf8")
        .replace('content="index, follow"', 'content="noindex, nofollow"');
      return send(res, 200, {
        "Content-Type": "text/html; charset=utf-8",
        "X-Robots-Tag": "noindex, nofollow"
      }, html);
    }

    if (!carId) return send(res, 302, { Location: "/cars-page" }, "");

    try {
      const car = await dbGetCarById(carId);
      const garage = car?.garageId ? await dbGetGarageById(car.garageId) : null;

      if (!car || soldTooOld(car) || !garage ||
        garage.account_status !== "active" ||
        garage.public_status !== "live") {
        return send(res, 404, {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Robots-Tag": "noindex"
        }, "Car not found");
      }

      const name = String(car.name || "Used car").trim();
      const town = String(garage.town || "").trim();
      const garageName = String(garage.name || "Island garage").trim();
      const price = Number(car.price);
      const priceText = Number.isFinite(price) && price > 0
        ? `£${price.toLocaleString("en-GB")}` : "";

      const title = `${name}${town ? ` for sale in ${town}` : " for sale"} | IOW Car Finder`;
      const description = `${name} for sale${town ? ` in ${town}, Isle of Wight` : " on the Isle of Wight"}${priceText ? ` for ${priceText}` : ""}. View photos and details from ${garageName}.`;
      const canonical = `https://www.iowcarfinder.co.uk/car?id=${encodeURIComponent(car.id)}`;

      const photo = String(car.photo || "");
      const image = /^https:\/\/[^\s"<>]+$/i.test(photo)
        ? photo : "https://www.iowcarfinder.co.uk/images/hero-desktop.webp";

      let html = fs.readFileSync(htmlPath, "utf8");

      html = html.replace(/<title>[^<]*<\/title>/i,
        `<title>${escapeHtmlForSeo(title)}</title>`);

      html = html.replace(/<link id="canonicalLink" rel="canonical">/i,
        `<link id="canonicalLink" rel="canonical" href="${escapeHtmlForSeo(canonical)}">`);

      const setMeta = (type, key, value) => {
        const pattern = new RegExp(
          `(<meta\\s+${type}="${key}"\\s+content=")[^"]*(")`, "i"
        );
        html = html.replace(pattern,
          (_, start, end) => start + escapeHtmlForSeo(value) + end);
      };

      setMeta("name", "description", description);
      setMeta("property", "og:title", title);
      setMeta("property", "og:description", description);
      setMeta("property", "og:url", canonical);
      setMeta("property", "og:image", image);
      setMeta("name", "twitter:title", title);
      setMeta("name", "twitter:description", description);
      setMeta("name", "twitter:image", image);

      const summary = `<h1>${escapeHtmlForSeo(name)}</h1>` +
        (priceText ? `<p><strong>${escapeHtmlForSeo(priceText)}</strong></p>` : "") +
        `<p>Sold by ${escapeHtmlForSeo(garageName)}${town ? ` in ${escapeHtmlForSeo(town)}` : ""}.</p>` +
        (car.description ? `<p style="white-space:pre-line">${escapeHtmlForSeo(car.description)}</p>` : "");

      html = html.replace(
        '<div id="loading" class="status">Loading car…</div>',
        `<div id="loading" class="status">${summary}</div>`
      );

      return send(res, 200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store"
      }, html);

    } catch (error) {
      console.error("GET /car SEO error:", error);
      return send(res, 500, {
        "Content-Type": "text/plain; charset=utf-8"
      }, "Could not load car");
    }
  }
  if (req.method === "GET" && pathname === "/garages-page") return serveFile(res, path.join(__dirname, "garages-page.html"));
  if (req.method === "GET" && pathname === "/garage") return serveFile(res, path.join(__dirname, "garage.html"));
  if (req.method === "GET" && pathname === "/for-garages") return serveFile(res, path.join(__dirname, "for-garages.html"));
  if (req.method === "GET" && pathname === "/garage-dashboard") return serveFile(res, path.join(__dirname, "garage-dashboard.html"));
  if (req.method === "GET" && pathname === "/admin-dashboard") return serveFile(res, path.join(__dirname, "admin-dashboard.html"));
  if (req.method === "GET" && pathname === "/admin-site-analytics-page") return serveFile(res, path.join(__dirname, "admin-site-analytics.html"));
  if (req.method === "GET" && pathname === "/admin-analytics-page") return serveFile(res, path.join(__dirname, "admin-analytics.html"));
  if (req.method === "GET" && pathname === "/admin-garages") return serveFile(res, path.join(__dirname, "admin-garages.html"));
  if (req.method === "GET" && pathname === "/admin-stock") return serveFile(res, path.join(__dirname, "admin-stock.html"));
  if (req.method === "GET" && pathname === "/login") return serveFile(res, path.join(__dirname, "login.html"));
  if (req.method === "GET" && pathname === "/reset-password") return serveFile(res, path.join(__dirname, "reset-password.html"));
  if (req.method === "GET" && pathname === "/privacy") return serveFile(res, path.join(__dirname, "privacy.html"));
  if (req.method === "GET" && pathname === "/terms") return serveFile(res, path.join(__dirname, "terms.html"));
  if (req.method === "GET" && pathname === "/cookie-policy") return serveFile(res, path.join(__dirname, "cookie-policy.html"));

  if (req.method === "GET" && pathname === "/garage-applications") {
    return serveFile(res, path.join(__dirname, "garage-applications.html"));
  }

  // -----------------------------
  // 404
  // -----------------------------
  return fs.readFile(path.join(__dirname, "404.html"), (err, data) => {
    if (err) {
      return send(res, 404, { "Content-Type": "text/plain; charset=utf-8" }, "Not found");
    }

    return send(res, 404, { "Content-Type": "text/html; charset=utf-8" }, data);
  });

});

server.listen(PORT, () => {

  if (process.env.SOLD_PHOTO_CLEANUP_ENABLED === "true") {
    let cleanupRunning = false;

    function runDailySoldCleanup() {
      if (cleanupRunning) return;

      cleanupRunning = true;

      const worker = require("node:child_process").spawn(
        process.execPath,
        [
          require("node:path").join(
            __dirname,
            "sold-photo-cleanup-auto.js"
          ),
          "--run"
        ],
        {
          cwd: __dirname,
          stdio: "inherit",
          windowsHide: true
        }
      );

      worker.on("error", error => {
        console.error("[SOLD CLEANUP]", error.message);
      });

      worker.once("close", code => {
        cleanupRunning = false;
        console.log("[SOLD CLEANUP] Worker exit:", code);
      });
    }

    setTimeout(runDailySoldCleanup, 60 * 1000);
    setInterval(runDailySoldCleanup, 24 * 60 * 60 * 1000);

    console.log("[SOLD CLEANUP] Daily scheduling enabled.");
  }
  console.log("✅ Server running on port", PORT);
});