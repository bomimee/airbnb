// Moves the villa photos the database holds as data URLs to Cloudinary (PLAN
// P5-4): each row then holds the photo's address on Cloudinary instead of the
// photo. The database in DATABASE_URL (.env) and the Cloudinary account in
// CLOUDINARY_* (.env).
//   npm run move-photos              counts what would move; changes nothing
//   npm run move-photos -- --apply   moves them
// The owner runs it, once Cloudinary is set up, after taking a backup of the
// database (on Neon: a branch of it). Running it again moves only what is
// left. The site keeps working throughout: a photo shows from the database
// until its row points at Cloudinary.
const apply = process.argv.includes("--apply");
const unknown = process.argv.slice(2).filter((arg) => arg !== "--apply");
if (unknown.length) {
  console.error(`[move-photos] unknown option ${unknown[0]}. Usage: npm run move-photos [-- --apply]`);
  process.exit(1);
}

// db.js reads .env when it loads.
const db = await import("../db.js");
const { photoStorageFromEnv } = await import("../lib/photoStorage/cloudinary.js");
const { photoStorageSettings } = await import("../lib/photoStorage/config.js");
const { movePhotosToStorage, photoMoveReport } = await import("../lib/photoMove.js");

let target = "(unparseable DATABASE_URL)";
try {
  const url = new URL(process.env.DATABASE_URL);
  target = `${url.hostname}${url.port ? `:${url.port}` : ""}${url.pathname}`;
} catch {
  /* keep the placeholder */
}

let exitCode = 0;
try {
  console.log(`[move-photos] database ${target}`);
  const report = await photoMoveReport(db);
  console.log(`[move-photos] ${report.photos} photo(s) held in the database (${report.megabytes} MB).`);
  if (report.oldConfigPhotos) {
    console.log(
      `[move-photos] villa_configs' old photo fields still hold ${report.oldConfigPhotos} photo(s). The site no longer shows them (their copies are the photos above); they are left as they are.`,
    );
  }
  const settings = photoStorageSettings(process.env);
  if (!apply) {
    console.log(
      settings.enabled
        ? `[move-photos] Would upload them to Cloudinary (${settings.cloudName}, folder ${settings.folder}). Take a backup of the database, then run: npm run move-photos -- --apply`
        : `[move-photos] Cloudinary is not set up: ${settings.problem}.`,
    );
  } else if (!settings.enabled) {
    throw new Error(`Cloudinary is not set up: ${settings.problem}`);
  } else if (report.photos === 0) {
    console.log("[move-photos] Nothing to move.");
  } else {
    console.log(`[move-photos] Uploading to Cloudinary (${settings.cloudName}, folder ${settings.folder})...`);
    const outcome = await movePhotosToStorage({ db, storage: photoStorageFromEnv(process.env), log: (line) => console.log(`[move-photos] ${line}`) });
    console.log(`[move-photos] ${outcome.moved} moved, ${outcome.unchanged} left as they were, ${outcome.failed.length} failed.`);
    if (outcome.failed.length) {
      console.log("[move-photos] Run it again to retry the failed ones. A photo Cloudinary refuses stays in the database and still shows.");
      exitCode = 1;
    }
  }
} catch (error) {
  console.error(`[move-photos] failed: ${error.message}`);
  exitCode = 1;
} finally {
  await db.closePool();
}
process.exit(exitCode);
