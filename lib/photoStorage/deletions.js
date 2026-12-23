// Removing photos from the photo storage (PLAN P6-1, #109). Deleting a photo
// row queues its storage id (the trigger from 030); the photo is removed from
// Cloudinary after the answer, and when that fails (Cloudinary down, the
// storage off, an id of another folder) the photo-deletions job tries again
// every hour, up to a day of tries. The photo is off the site in any case.
import { finishPhotoDeletion, notePhotoDeletionFailed, photoDeletionsDue, storageKeyInUse } from "../../db.js";

// A try waits this long after the last one (or after the photo was removed,
// so the try right after the answer goes first).
export const PHOTO_DELETION_RETRY_MINUTES = 60;
// After this many failed tries the queue stops trying; the row stays, with
// its last error, for the owner to remove the photo in Cloudinary.
export const PHOTO_DELETION_MAX_ATTEMPTS = 24;
const BATCH = 50;

// Removes one queued photo from `storage`: true when the storage no longer has
// it ("not found" counts: it was gone already), false when the try failed
// (recorded on the queue row). A photo row that uses the id again keeps it.
// A call to the storage cut off by `signal` (the server stops, #155) is no
// failed try: false, with nothing recorded, and the next run asks again.
export const removeStoredPhoto = async (storage, storageKey, { signal } = {}) => {
  try {
    if (await storageKeyInUse(storageKey)) {
      await finishPhotoDeletion(storageKey);
      return true;
    }
    const result = await storage.destroy(storageKey, { signal });
    if (result !== "ok" && result !== "not found") throw new Error(`the storage answered "${result}"`);
    await finishPhotoDeletion(storageKey);
    return true;
  } catch (error) {
    if (signal?.aborted) return false;
    const attempts = await notePhotoDeletionFailed(storageKey, error.message);
    const last = attempts !== null && attempts >= PHOTO_DELETION_MAX_ATTEMPTS;
    console.error(
      `[photos] ${storageKey} could not be removed from the photo storage (${error.message})` +
        (last ? "; no more tries: remove it in Cloudinary (photo_deletions keeps the id)" : "; it will be tried again"),
    );
    return false;
  }
};

// The job: tries the queued removals that are due, while the storage is on.
// None after `signal` is aborted (the server stops, #127), and the one under
// way is cut off (#155): the next run goes on.
export const runPhotoDeletions = async ({ photoStorage, signal }) => {
  if (!photoStorage) return { skipped: "photo storage off" };
  const due = await photoDeletionsDue({
    retryAfterMinutes: PHOTO_DELETION_RETRY_MINUTES,
    maxAttempts: PHOTO_DELETION_MAX_ATTEMPTS,
    limit: BATCH,
  });
  let removed = 0;
  let failed = 0;
  for (const { storage_key: storageKey } of due) {
    if (signal?.aborted) return { removed, failed, stopped: true };
    if (await removeStoredPhoto(photoStorage, storageKey, { signal })) removed += 1;
    else if (signal?.aborted) return { removed, failed, stopped: true };
    else failed += 1;
  }
  return { removed, failed };
};
