// Where villa photos are stored (PLAN P5-4): Cloudinary (owner's decision,
// 2026-12-21), read from the environment. Pure functions, so the rules are
// tested without calling Cloudinary.

// Every photo storage setting the app knows about. Tests blank them;
// dev:local blanks them unless asked (--cloudinary).
export const PHOTO_STORAGE_KEY_NAMES = [
  "CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
  "CLOUDINARY_FOLDER",
];

export const DEFAULT_PHOTO_FOLDER = "sentilow";

// Formats a photo may be uploaded in. HEIC (an iPhone photo the browser could
// not shrink to JPEG first) is shown to browsers converted (f_auto,
// photoSrc in src/utils/villaHelpers.js).
export const PHOTO_FORMATS = ["jpg", "png", "webp", "avif", "heic"];

const value = (env, name) => (typeof env[name] === "string" ? env[name].trim() : "");

// The Cloudinary settings, or { enabled: false, problem } when photos cannot
// be uploaded (the site still shows the photos it has).
//   CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET  from the
//       Cloudinary console (API Keys).
//   CLOUDINARY_FOLDER  the prefix of every photo's id, "sentilow" when unset:
//       photos of another site or of local development stay apart.
export const photoStorageSettings = (env) => {
  const cloudName = value(env, "CLOUDINARY_CLOUD_NAME");
  const apiKey = value(env, "CLOUDINARY_API_KEY");
  const apiSecret = value(env, "CLOUDINARY_API_SECRET");
  const folder = value(env, "CLOUDINARY_FOLDER") || DEFAULT_PHOTO_FOLDER;
  if (!cloudName && !apiKey && !apiSecret) {
    return { enabled: false, problem: "no photo storage is set (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET)" };
  }
  if (!cloudName || !apiKey || !apiSecret) {
    return { enabled: false, problem: "Cloudinary needs CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET" };
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(cloudName)) {
    return { enabled: false, problem: "CLOUDINARY_CLOUD_NAME must be the cloud name only (letters, digits, - and _)" };
  }
  if (!/^[A-Za-z0-9_-]{1,40}(?:\/[A-Za-z0-9_-]{1,40}){0,3}$/.test(folder)) {
    return { enabled: false, problem: "CLOUDINARY_FOLDER must be letters, digits, - and _ (parts joined by /)" };
  }
  return { enabled: true, provider: "cloudinary", cloudName, apiKey, apiSecret, folder };
};

// What scripts/harness/dev-local.mjs sets before it loads the server. Photo
// uploads are off unless asked for (--cloudinary): then the Cloudinary keys in
// .env are used with a folder of their own ("<folder>-dev"), so photos added
// while developing never mix with the site's.
export const devLocalPhotoStorageEnv = (env, { cloudinary = false } = {}) => {
  const blank = Object.fromEntries(PHOTO_STORAGE_KEY_NAMES.map((name) => [name, ""]));
  if (!cloudinary) {
    return {
      overrides: blank,
      notice: "photo uploads off; add --cloudinary to use the Cloudinary keys in .env (folder <folder>-dev)",
    };
  }
  const settings = photoStorageSettings(env);
  if (!settings.enabled) throw new Error(`--cloudinary: ${settings.problem}`);
  const folder = `${settings.folder}-dev`;
  return { overrides: { CLOUDINARY_FOLDER: folder }, notice: `photo uploads go to Cloudinary, folder ${folder}` };
};
