// Copies the villas' photos into the local test database (PLAN #184), so the
// test site shows the real ones before the site is deployed.
// scripts/copy-photos-to-local.mjs runs this with the site's database as the
// source and dev:local's as the target.
//
// The source is only read, in one read-only transaction, and only its villas,
// their spaces and their photos: no guest, booking or payment is looked at.
// In the target the photos and spaces of each villa both databases have are
// replaced, all in one transaction: a failure leaves them as they were.

// source, target: connected pg clients (one connection each).
// Returns { villas: [{ villaId, photos, replaced }], skipped: [villaId] };
// `skipped`: the source's villas with no photo, or that the target lacks.
export const copyPhotos = async ({ source, target, log = () => {} }) => {
  await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const { rows: villas } = await source.query("SELECT id, villa_id FROM properties ORDER BY villa_id");
    const outcome = { villas: [], skipped: [] };
    await target.query("BEGIN");
    try {
      for (const villa of villas) {
        const local = (await target.query("SELECT id FROM properties WHERE villa_id = $1", [villa.villa_id])).rows[0];
        const { rows: photos } = await source.query(
          "SELECT id, section_id, is_cover, sort_order, created_at::text AS created_at FROM property_photos WHERE property_id = $1 ORDER BY id",
          [villa.id],
        );
        if (!local || photos.length === 0) {
          outcome.skipped.push(villa.villa_id);
          continue;
        }
        const replaced = await target.query("DELETE FROM property_photos WHERE property_id = $1", [local.id]);
        await target.query("DELETE FROM property_sections WHERE property_id = $1", [local.id]);

        const sections = await source.query(
          "SELECT id, section_key, section_name, sort_order FROM property_sections WHERE property_id = $1 ORDER BY id",
          [villa.id],
        );
        const localSections = new Map();
        for (const section of sections.rows) {
          const added = await target.query(
            "INSERT INTO property_sections (property_id, section_key, section_name, sort_order) VALUES ($1, $2, $3, $4) RETURNING id",
            [local.id, section.section_key, section.section_name, section.sort_order],
          );
          localSections.set(section.id, added.rows[0].id);
        }

        // One at a time. The target takes addresses only (037, PLAN #112): a
        // photo the source still holds itself fails the copy.
        // storage_key is left out: with it, removing the photo in the test
        // site would ask Cloudinary to delete the real one (migration 030).
        for (const [index, photo] of photos.entries()) {
          const { rows } = await source.query("SELECT image_url FROM property_photos WHERE id = $1", [photo.id]);
          await target.query(
            "INSERT INTO property_photos (property_id, section_id, image_url, is_cover, sort_order, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
            [local.id, localSections.get(photo.section_id) ?? null, rows[0].image_url, photo.is_cover, photo.sort_order, photo.created_at],
          );
          if ((index + 1) % 20 === 0 && index + 1 < photos.length) log(`${villa.villa_id}: ${index + 1} of ${photos.length} photos`);
        }
        outcome.villas.push({ villaId: villa.villa_id, photos: photos.length, replaced: replaced.rowCount });
      }
      await target.query("COMMIT");
    } catch (error) {
      await target.query("ROLLBACK").catch(() => {});
      throw error;
    }
    return outcome;
  } finally {
    await source.query("ROLLBACK").catch(() => {});
  }
};
