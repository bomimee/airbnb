// The villa page's window with all its photos (PLAN #186): every photo once,
// the host's cover first, then those in no space, then each space's. Its
// length is the number the page gives ("Show all 78 photos").
import { test } from "node:test";
import assert from "node:assert/strict";
import { PHOTO_WIDTH, getAllPhotos, getGalleryFromPhotos } from "../src/utils/villaHelpers.js";

const address = (id) => `https://res.cloudinary.com/demo/image/upload/v1/sentilow/${id}.jpg`;
const shown = (id, width) => `https://res.cloudinary.com/demo/image/upload/f_auto,q_auto,c_limit,w_${width}/v1/sentilow/${id}.jpg`;
const photo = (id, { cover = false, space = null } = {}) => ({ id, image_url: address(id), is_cover: cover, section_id: space });
// As the server gives a space: its photos without the space's id.
const space = (id, photos) => ({
  id,
  section_key: `space-${id}`,
  section_name: `Space ${id}`,
  photos: photos.filter((p) => p.section_id === id).map((p) => ({ id: p.id, image_url: p.image_url })),
});

test("all the villa's photos: the cover, those in no space, then each space's in order", () => {
  const photos = [photo(1), photo(2, { cover: true }), photo(3, { space: 20 }), photo(4), photo(5, { space: 10 }), photo(6, { space: 20 })];
  assert.deepEqual(getAllPhotos(photos, [space(10, photos), space(20, photos)]), [
    shown(2, PHOTO_WIDTH.full),
    shown(1, PHOTO_WIDTH.full),
    shown(4, PHOTO_WIDTH.full),
    shown(5, PHOTO_WIDTH.card),
    shown(3, PHOTO_WIDTH.card),
    shown(6, PHOTO_WIDTH.card),
  ]);
});

test("a cover that is in a space is shown once", () => {
  const photos = [photo(1), photo(2, { space: 10 }), photo(3, { cover: true, space: 10 })];
  assert.deepEqual(getAllPhotos(photos, [space(10, photos)]), [
    shown(3, PHOTO_WIDTH.full),
    shown(1, PHOTO_WIDTH.full),
    shown(2, PHOTO_WIDTH.card),
  ]);
});

test("a villa with photos in spaces only, with no cover, and with no photo at all", () => {
  const inSpace = [photo(1, { space: 10 })];
  assert.deepEqual(getAllPhotos(inSpace, [space(10, inSpace)]), [shown(1, PHOTO_WIDTH.card)]);
  assert.deepEqual(getAllPhotos([photo(1)], [{ id: 10 }]), [shown(1, PHOTO_WIDTH.full)]);
  assert.deepEqual(getAllPhotos([], []), []);
  assert.equal(getGalleryFromPhotos([], 140, { name: "Villa" }).length, 1, "the page then shows its placeholder");
});
