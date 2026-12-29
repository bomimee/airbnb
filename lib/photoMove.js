// Moving villa photos out of the database to the photo storage (PLAN P5-4).
// scripts/move-photos-to-storage.mjs runs this against the site's database
// once the owner has set up Cloudinary. Each photo still held as a data URL is
// uploaded, one at a time, and its row then holds the photo's address and
// storage id instead. Photos already elsewhere are left alone, so running it
// again moves only what is left (after a failure, for example). It is for a
// database before 037 (PLAN #112): from then on property_photos takes
// addresses only, so there is nothing to move.
//
// db: db.js (photosHeldAsDataUrls, photoDataUrlOf, pointPhotoAtStorage,
// getAllVillaConfigs). storage: lib/photoStorage/cloudinary.js.
import { PhotoStorageError } from "./photoStorage/cloudinary.js";

const isDataUrl = (value) => typeof value === "string" && value.startsWith("data:");

// Data URLs left in villa_configs' old photo fields (image, gallery,
// spaceSections[].photos). The site no longer shows these; their photos were
// copied to property_photos when each villa got its properties row (P4-6).
export const oldConfigPhotoCount = (configs) => {
  let count = 0;
  for (const config of Object.values(configs ?? {})) {
    if (!config || typeof config !== "object") continue;
    if (isDataUrl(config.image)) count += 1;
    if (Array.isArray(config.gallery)) count += config.gallery.filter(isDataUrl).length;
    for (const section of Array.isArray(config.spaceSections) ? config.spaceSections : []) {
      if (Array.isArray(section?.photos)) count += section.photos.filter(isDataUrl).length;
    }
  }
  return count;
};

// What a move would do: { photos, megabytes, oldConfigPhotos }.
export const photoMoveReport = async (db) => {
  const held = await db.photosHeldAsDataUrls();
  const chars = held.reduce((sum, photo) => sum + Number(photo.chars), 0);
  return {
    photos: held.length,
    megabytes: Math.round((chars / 1024 / 1024) * 10) / 10,
    oldConfigPhotos: oldConfigPhotoCount(await db.getAllVillaConfigs()),
  };
};

// Moves every photo held as a data URL: { moved, unchanged, failed: [{ id,
// reason }] }. A photo the storage refuses (or cannot take right now) is
// reported and left as it is; a photo changed or removed while it uploaded
// keeps its change, and its upload is removed again.
export const movePhotosToStorage = async ({ db, storage, log = () => {} }) => {
  const held = await db.photosHeldAsDataUrls();
  const outcome = { moved: 0, unchanged: 0, failed: [] };
  for (const [index, { id }] of held.entries()) {
    const dataUrl = await db.photoDataUrlOf(id);
    if (!dataUrl) {
      outcome.unchanged += 1;
      continue;
    }
    let uploaded;
    try {
      uploaded = await storage.uploadDataUrl(dataUrl);
    } catch (error) {
      if (!(error instanceof PhotoStorageError)) throw error;
      const reason = error.detail ? `${error.message}: ${error.detail}` : error.message;
      outcome.failed.push({ id, reason });
      log(`photo ${id}: not moved (${reason})`);
      continue;
    }
    if (await db.pointPhotoAtStorage({ id, dataUrl, imageUrl: uploaded.url, storageKey: uploaded.publicId })) {
      outcome.moved += 1;
      log(`photo ${id}: moved (${index + 1} of ${held.length})`);
    } else {
      outcome.unchanged += 1;
      log(`photo ${id}: changed while it uploaded; left as it is`);
      await storage.destroy(uploaded.publicId).catch((error) => log(`photo ${id}: its upload could not be removed again: ${error.message}`));
    }
  }
  return outcome;
};
