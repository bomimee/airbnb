// The villas' content, prices and photos (PLAN P2-1, P4-6, P5-4).
import express from "express";
import {
  addPropertyPhoto,
  addSectionPhoto,
  createPropertySection,
  deletePropertyPhoto,
  deletePropertySection,
  deleteSectionPhoto,
  getAllVillaConfigs,
  getPropertyByVillaId,
  getPropertyPhotos,
  getPropertySections,
  migrateVillaConfigsToNewTables,
  propertySectionExists,
  reorderPropertyPhotos,
  reorderPropertySections,
  setPropertyCover,
  updatePropertyPricing,
  upsertVillaConfigs,
} from "../db.js";
import { todayInVillaTz } from "../lib/dates.js";
import { isAnswerError } from "../lib/httpErrors.js";
import { removeStoredPhoto } from "../lib/photoStorage/deletions.js";
import {
  photoOrderSchema,
  photoParamSchema,
  photoUploadSchema,
  propertyPricingSchema,
  sectionOrderSchema,
  sectionParamSchema,
  sectionPhotoParamSchema,
  sectionPhotoUploadSchema,
  sectionSchema,
  VILLA_CONFIG_PHOTO_KEYS,
  VILLA_CONTENT_KEYS,
  villaContentSchema,
  villaParamSchema,
} from "../lib/validation.js";
import { afterAnswering } from "../services/afterAnswering.js";
import { authenticate, requireRole } from "../services/auth.js";
import { providers } from "../services/providers.js";
import { validInput, villaIdParam } from "../services/requests.js";
import { stopping } from "../services/stopping.js";

const router = express.Router();
router.param("villaId", villaIdParam);

// The villas' content as the pages use it (PLAN P5-4): only the fields the
// content page edits. Photos come from /api/properties; the old photo fields
// and fields earlier screens wrote stay in the database, unsent.
const villaContentOf = (config) =>
  Object.fromEntries(Object.entries(config ?? {}).filter(([key]) => VILLA_CONTENT_KEYS.includes(key)));

router.get("/api/villa-configs", async (req, res) => {
  try {
    const configs = await getAllVillaConfigs();
    res.json(Object.fromEntries(Object.entries(configs).map(([villaId, config]) => [villaId, villaContentOf(config)])));
  } catch (error) {
    console.error("[GET villa-configs] FAILED:", error.message);
    res.status(500).json({ error: "Failed to fetch villa configs" });
  }
});

const MAX_VILLAS_SAVED = 20;
router.put("/api/villa-configs", authenticate, requireRole("host", "admin"), async (req, res) => {
  const { configs } = req.body || {};
  if (!configs || typeof configs !== "object" || Array.isArray(configs)) {
    return res.status(400).json({ error: "Invalid config payload" });
  }
  if (Object.keys(configs).length > MAX_VILLAS_SAVED) {
    return res.status(400).json({ error: `configs: at most ${MAX_VILLAS_SAVED} villas` });
  }
  // A villa is created here, so its id must be one the :villaId routes accept
  // (P1-5); otherwise its photos, calendar and bookings could never be reached.
  // Its content is checked field by field (P5-4, #99).
  const content = {};
  for (const [villaId, config] of Object.entries(configs)) {
    if (!validInput(res, villaParamSchema, { villaId })) return;
    // Would set the object's prototype below instead of saving a villa.
    if (villaId === "__proto__") return res.status(400).json({ error: "configs: __proto__ is not a villa id" });
    // A page opened before photos moved to storage still sends the old photo
    // fields: they are ignored (photos are added on the photo routes). An
    // empty field (null, as older screens stored some) is left out.
    const sent =
      config && typeof config === "object" && !Array.isArray(config)
        ? Object.fromEntries(Object.entries(config).filter(([key, value]) => !VILLA_CONFIG_PHOTO_KEYS.includes(key) && value !== null))
        : config;
    const checked = villaContentSchema.safeParse(sent);
    if (!checked.success) {
      const [issue] = checked.error.issues;
      const field = issue.path.join(".");
      return res.status(400).json({ error: `${villaId}${field ? `.${field}` : ""}: ${issue.message}` });
    }
    content[villaId] = checked.data;
  }

  try {
    // A price or guest limit edited here also goes to properties (P2-1).
    await upsertVillaConfigs(content);
    res.json({ success: true });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("[PUT villa-configs] FAILED:", error.message);
    res.status(500).json({ error: "Failed to save villa configs" });
  }
});

router.get("/api/properties", async (req, res) => {
  try {
    const configs = await getAllVillaConfigs();
    const properties = {};
    for (const villaId of Object.keys(configs)) {
      const property = await getPropertyByVillaId(villaId);
      if (property) {
        const photos = await getPropertyPhotos(villaId);
        properties[villaId] = { ...property, photos };
      }
    }
    res.json(properties);
  } catch (error) {
    console.error("[GET /api/properties] FAILED:", error.message);
    res.status(500).json({ error: "Failed to fetch properties" });
  }
});

// A villa's prices, guest limit and stay rules (PLAN P2-1): properties is
// where quotes and bookings read them. Bookings already made keep their
// amounts (invariant 5).
router.put("/api/properties/:villaId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const fields = validInput(res, propertyPricingSchema, req.body);
  if (!fields) return;
  try {
    const property = await updatePropertyPricing(req.params.villaId, fields, { today: todayInVillaTz() });
    if (!property) return res.status(404).json({ error: "Property not found" });
    res.json({ property });
  } catch (error) {
    if (isAnswerError(error)) return res.status(error.status).json({ error: error.message });
    console.error("[PUT /api/properties/:villaId] FAILED:", error.message);
    res.status(500).json({ error: "Failed to save prices" });
  }
});

router.get("/api/properties/:villaId/photos", async (req, res) => {
  try {
    const property = await getPropertyByVillaId(req.params.villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    const photos = await getPropertyPhotos(req.params.villaId);
    res.json(photos);
  } catch (error) {
    console.error("[GET /api/properties/:villaId/photos] FAILED:", error.message);
    res.status(500).json({ error: "Failed to fetch photos" });
  }
});

// The villa in the path, or null after answering 404. Photo and section
// changes act only on it (#69).
const propertyFor = async (req, res) => {
  const property = await getPropertyByVillaId(req.params.villaId);
  if (!property) res.status(404).json({ error: "Property not found" });
  return property;
};

// ───────────── Villa photos in the photo storage (PLAN P5-4) ─────────────
// The host's browser asks for a signed upload form, uploads the photo straight
// to Cloudinary with it, and adds the photo here with what Cloudinary answered
// ({ upload }). Photos never pass through this server.

const STORAGE_OFF = {
  error: "Photo storage is not set up on the server (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET).",
  code: "STORAGE_OFF",
};
const UPLOAD_NOT_OURS = {
  error: "upload: this is not a photo uploaded with this site's form. Upload it again.",
  code: "UPLOAD_NOT_OURS",
};
const PHOTO_ADDED_ALREADY = { error: "This photo has been added already.", code: "PHOTO_ADDED_ALREADY" };

// A signed form for uploading one photo (good for an hour).
router.post("/api/photo-uploads", authenticate, requireRole("host", "admin"), (req, res) => {
  if (!providers.photoStorage) return res.status(503).json(STORAGE_OFF);
  res.json(providers.photoStorage.uploadForm());
});

// The address and storage id of an uploaded photo, or null after answering:
// 503 without storage, 400 unless the storage's answer is genuine and the
// photo was uploaded with a form this server signed.
const storedPhotoOf = (res, upload) => {
  if (!providers.photoStorage) {
    res.status(503).json(STORAGE_OFF);
    return null;
  }
  if (!providers.photoStorage.isOwnUpload(upload)) {
    res.status(400).json(UPLOAD_NOT_OURS);
    return null;
  }
  return { imageUrl: providers.photoStorage.photoUrl(upload), storageKey: upload.public_id };
};

// A removed photo goes from the storage too, after the answer. Its removal was
// queued with the photo's row (030); one that fails, or waits for the storage
// to be set up, is tried again by the photo-deletions job (#109). The photo is
// off the site either way. A call to the storage is cut off once the server is
// stopping (#156); the job asks again.
const removeFromStorage = (photo) => {
  const storage = providers.photoStorage;
  if (!storage || !photo?.storage_key) return;
  afterAnswering("removing a photo from the photo storage", () =>
    removeStoredPhoto(storage, photo.storage_key, { signal: stopping() }),
  );
};

router.post("/api/properties/:villaId/photos", authenticate, requireRole("host", "admin"), async (req, res) => {
  const input = validInput(res, photoUploadSchema, req.body);
  if (!input) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    if (input.section_id && !(await propertySectionExists(property.id, input.section_id))) {
      return res.status(400).json({ error: "section_id: must be a section of this villa" });
    }
    const stored = storedPhotoOf(res, input.upload);
    if (!stored) return;
    const photo = await addPropertyPhoto({
      propertyId: property.id,
      sectionId: input.section_id ?? null,
      imageUrl: stored.imageUrl,
      storageKey: stored.storageKey,
      isCover: input.is_cover ?? false,
    });
    res.status(201).json(photo);
  } catch (error) {
    if (error.code === "23505") return res.status(409).json(PHOTO_ADDED_ALREADY);
    console.error("[POST /api/properties/:villaId/photos] FAILED:", error.message);
    res.status(500).json({ error: "Failed to add photo" });
  }
});

router.delete("/api/properties/:villaId/photos/:photoId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const params = validInput(res, photoParamSchema, req.params);
  if (!params) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    const photo = await deletePropertyPhoto(property.id, params.photoId);
    if (!photo) {
      return res.status(404).json({ error: "Photo not found" });
    }
    res.json({ success: true, photo });
    removeFromStorage(photo);
  } catch (error) {
    console.error("[DELETE /api/properties/:villaId/photos/:photoId] FAILED:", error.message);
    res.status(500).json({ error: "Failed to delete photo" });
  }
});

router.post("/api/properties/:villaId/photos/:photoId/set-cover", authenticate, requireRole("host", "admin"), async (req, res) => {
  const params = validInput(res, photoParamSchema, req.params);
  if (!params) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    const photo = await setPropertyCover(property.id, params.photoId);
    if (!photo) {
      return res.status(404).json({ error: "Photo not found" });
    }
    res.json({ success: true, photo });
  } catch (error) {
    console.error("[POST .../set-cover] FAILED:", error.message);
    res.status(500).json({ error: "Failed to set cover photo" });
  }
});

router.put("/api/properties/:villaId/photos/reorder", authenticate, requireRole("host", "admin"), async (req, res) => {
  const input = validInput(res, photoOrderSchema, req.body);
  if (!input) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    if (!(await reorderPropertyPhotos(property.id, input.photo_ids))) {
      return res.status(400).json({ error: "photo_ids: must be this villa's photos" });
    }
    res.json({ success: true });
  } catch (error) {
    console.error("[PUT /api/properties/:villaId/photos/reorder] FAILED:", error.message);
    res.status(500).json({ error: "Failed to reorder photos" });
  }
});

router.get("/api/properties/:villaId/sections", async (req, res) => {
  try {
    const property = await getPropertyByVillaId(req.params.villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    const sections = await getPropertySections(req.params.villaId);
    res.json(sections);
  } catch (error) {
    console.error("[GET /api/properties/:villaId/sections] FAILED:", error.message);
    res.status(500).json({ error: "Failed to fetch sections" });
  }
});

router.post("/api/properties/:villaId/sections", authenticate, requireRole("host", "admin"), async (req, res) => {
  const input = validInput(res, sectionSchema, req.body);
  if (!input) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    const section = await createPropertySection({
      propertyId: property.id,
      sectionKey: input.section_key,
      sectionName: input.section_name,
    });
    res.status(201).json(section);
  } catch (error) {
    console.error("[POST /api/properties/:villaId/sections] FAILED:", error.message);
    res.status(500).json({ error: "Failed to create section" });
  }
});

router.delete("/api/properties/:villaId/sections/:sectionId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const params = validInput(res, sectionParamSchema, req.params);
  if (!params) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    const section = await deletePropertySection(property.id, params.sectionId);
    if (!section) {
      return res.status(404).json({ error: "Section not found" });
    }
    res.json({ success: true, section });
  } catch (error) {
    console.error("[DELETE /api/properties/:villaId/sections/:sectionId] FAILED:", error.message);
    res.status(500).json({ error: "Failed to delete section" });
  }
});

router.put("/api/properties/:villaId/sections/reorder", authenticate, requireRole("host", "admin"), async (req, res) => {
  const input = validInput(res, sectionOrderSchema, req.body);
  if (!input) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    if (!(await reorderPropertySections(property.id, input.section_ids))) {
      return res.status(400).json({ error: "section_ids: must be this villa's sections" });
    }
    res.json({ success: true });
  } catch (error) {
    console.error("[PUT /api/properties/:villaId/sections/reorder] FAILED:", error.message);
    res.status(500).json({ error: "Failed to reorder sections" });
  }
});

router.post("/api/properties/:villaId/sections/:sectionId/photos", authenticate, requireRole("host", "admin"), async (req, res) => {
  const params = validInput(res, sectionParamSchema, req.params);
  if (!params) return;
  const input = validInput(res, sectionPhotoUploadSchema, req.body);
  if (!input) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    if (!(await propertySectionExists(property.id, params.sectionId))) {
      return res.status(404).json({ error: "Section not found" });
    }
    const stored = storedPhotoOf(res, input.upload);
    if (!stored) return;
    const photo = await addSectionPhoto({
      propertyId: property.id,
      sectionId: params.sectionId,
      imageUrl: stored.imageUrl,
      storageKey: stored.storageKey,
    });
    res.status(201).json(photo);
  } catch (error) {
    if (error.code === "23505") return res.status(409).json(PHOTO_ADDED_ALREADY);
    console.error("[POST /api/properties/:villaId/sections/:sectionId/photos] FAILED:", error.message);
    res.status(500).json({ error: "Failed to add section photo" });
  }
});

router.delete("/api/properties/:villaId/sections/:sectionId/photos/:photoId", authenticate, requireRole("host", "admin"), async (req, res) => {
  const params = validInput(res, sectionPhotoParamSchema, req.params);
  if (!params) return;
  try {
    const property = await propertyFor(req, res);
    if (!property) return;
    const photo = await deleteSectionPhoto(property.id, params.sectionId, params.photoId);
    if (!photo) {
      return res.status(404).json({ error: "Photo not found" });
    }
    res.json({ success: true, photo });
    removeFromStorage(photo);
  } catch (error) {
    console.error("[DELETE .../photos/:photoId] FAILED:", error.message);
    res.status(500).json({ error: "Failed to delete section photo" });
  }
});

router.post("/api/admin/migrate", authenticate, requireRole("admin"), async (req, res) => {
  try {
    const result = await migrateVillaConfigsToNewTables();
    res.json(result);
  } catch (error) {
    console.error("[POST /api/admin/migrate] FAILED:", error.message);
    res.status(500).json({ error: "Migration failed" });
  }
});

export default router;
