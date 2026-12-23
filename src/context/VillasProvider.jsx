import { useCallback, useEffect, useMemo, useState } from "react";
import { VillasContext, useAuth } from "./contexts";
import { apiFetch, errorOf } from "../api/client";
import { mergeVillaConfigs, villaPricingOf } from "../utils/villaHelpers";
import { uploadPhoto } from "../utils/photos";
import { DEFAULT_CONTACT_EMAIL } from "../../lib/site.js";

// The site settings before they load, and what is not given (#128: the
// footer shows no phone number or social link until the host gives one).
const NO_SITE_SETTINGS = { contactEmail: "", houseRules: [], contactPhone: "", instagramUrl: "", facebookUrl: "" };

const mapServerReview = (r) => ({
  id: r.id,
  villaId: r.villa_id,
  guestName: r.guest_name,
  guestId: r.guest_id,
  rating: Number(r.rating),
  date: (r.created_at || "").slice(0, 10),
  comment: r.comment,
});

// The villas (PLAN P4-1, from AppContext): which there are, as the API lists
// them (no ids written into the screens), their content, prices, photos and
// reviews, and the host's changes to them.
//   villaIds      the villas' ids in a fixed order (by id)
//   villasStatus  "loading", "ready" or "error"
export const VillasProvider = ({ children }) => {
  const { getToken } = useAuth();
  const [villaConfigs, setVillaConfigs] = useState({});
  const [villasStatus, setVillasStatus] = useState("loading");
  // Each villa's prices, guest limit and stay rules from properties (PLAN
  // P2-1), as villaPricingOf gives them. villa_configs still holds older
  // copies of the price and limit; screens read these instead.
  const [villaProperties, setVillaProperties] = useState({});
  const [propertyPhotos, setPropertyPhotos] = useState({});
  const [propertySections, setPropertySections] = useState({});
  const [datePricing, setDatePricing] = useState({});
  // The contact email and house rules (PLAN P6-4), and the footer's phone
  // number and social pages (#128), the same for every visitor.
  const [siteSettings, setSiteSettings] = useState(NO_SITE_SETTINGS);
  // "loading", "ready" or "error": empty settings are not yet loaded ones.
  const [siteSettingsStatus, setSiteSettingsStatus] = useState("loading");
  const [reviews, setReviews] = useState(() => {
    const stored = localStorage.getItem("sentilow_reviews");
    return stored ? JSON.parse(stored) : [];
  });

  // A request signed as the current user (host changes), never throwing.
  const send = useCallback((path, options = {}) => apiFetch(path, { ...options, token: getToken() }), [getToken]);

  const reloadConfigs = useCallback(async () => {
    const res = await apiFetch("/api/villa-configs");
    if (res.ok) setVillaConfigs(mergeVillaConfigs(res.data));
    return res.ok;
  }, []);

  const reloadSections = useCallback(async (villaId) => {
    const res = await apiFetch(`/api/properties/${villaId}/sections`);
    if (res.ok) setPropertySections((prev) => ({ ...prev, [villaId]: res.data }));
  }, []);

  // The villas' prices and photos, then each villa's photo sections.
  const loadProperties = useCallback(async () => {
    const res = await apiFetch("/api/properties");
    if (!res.ok) {
      console.warn("[villas] properties failed:", res.data.error);
      return;
    }
    const ids = Object.keys(res.data);
    setPropertyPhotos(Object.fromEntries(ids.map((id) => [id, res.data[id].photos || []])));
    setVillaProperties(Object.fromEntries(ids.map((id) => [id, villaPricingOf(res.data[id])])));
    const sections = await Promise.all(ids.map((id) => apiFetch(`/api/properties/${id}/sections`)));
    setPropertySections(Object.fromEntries(ids.map((id, i) => [id, sections[i].ok ? sections[i].data : []])));
  }, []);

  useEffect(() => {
    let current = true;
    // Copies earlier versions kept in the browser.
    localStorage.removeItem("sentilow_villa_configs");
    localStorage.removeItem("sentilow_contact_email");
    apiFetch("/api/site-settings").then((res) => {
      if (!current) return;
      if (res.ok) setSiteSettings({ ...NO_SITE_SETTINGS, ...res.data });
      else {
        console.warn("[villas] site settings unavailable:", res.data.error);
        setSiteSettings({ ...NO_SITE_SETTINGS, contactEmail: DEFAULT_CONTACT_EMAIL });
      }
      setSiteSettingsStatus(res.ok ? "ready" : "error");
    });
    apiFetch("/api/villa-configs").then((res) => {
      if (!current) return;
      if (!res.ok) console.warn("[villas] villa configs unavailable:", res.data.error);
      setVillaConfigs(res.ok ? mergeVillaConfigs(res.data) : {});
      setVillasStatus(res.ok ? "ready" : "error");
    });
    // Started from a callback: the lists are set once the server answers.
    Promise.resolve().then(loadProperties);
    return () => {
      current = false;
    };
  }, [loadProperties]);

  const villaIds = useMemo(() => Object.keys(villaConfigs).sort(), [villaConfigs]);

  // Saves the villas' content (not the price or guest limit: the pricing form
  // saves those, PLAN P2-1). Shown at once; true once the server has it.
  const saveVillaConfigs = useCallback(
    async (newConfigs) => {
      setVillaConfigs(mergeVillaConfigs(newConfigs));
      const configs = Object.fromEntries(
        Object.entries(newConfigs).map(([villaId, config]) => {
          const rest = { ...config };
          delete rest.price;
          delete rest.capacity;
          return [villaId, rest];
        }),
      );
      const res = await send("/api/villa-configs", { method: "PUT", body: { configs } });
      if (!res.ok) {
        console.error(
          "[saveVillaConfigs] failed:",
          res.status === 413
            ? "내용이 너무 깁니다. 소개 글을 줄여 다시 시도하세요."
            : `서버 응답 오류 (${res.status}): ${res.data.error || ""}`,
        );
        return false;
      }
      return reloadConfigs();
    },
    [send, reloadConfigs],
  );

  const updateVillaConfig = useCallback((villaId, updates) => {
    let nextConfigs;
    setVillaConfigs((prev) => {
      nextConfigs = { ...prev, [villaId]: { ...(prev[villaId] || {}), ...updates } };
      return nextConfigs;
    });
    return nextConfigs;
  }, []);

  // Saves the site settings (host only). { ok } or { ok: false, error } with
  // the server's message.
  const saveSiteSettings = useCallback(
    async (settings) => {
      const res = await send("/api/site-settings", { method: "PUT", body: settings });
      if (!res.ok) return { ok: false, error: errorOf(res, `Save failed (${res.status})`) };
      setSiteSettings({ ...NO_SITE_SETTINGS, ...res.data });
      setSiteSettingsStatus("ready");
      return { ok: true };
    },
    [send],
  );

  // Saves the given pricing fields of a villa (PLAN P2-1). { ok } or
  // { ok: false, error } with the server's message.
  const updateVillaPricing = useCallback(
    async (villaId, fields) => {
      const res = await send(`/api/properties/${encodeURIComponent(villaId)}`, { method: "PUT", body: fields });
      if (!res.ok) return { ok: false, error: errorOf(res, `Save failed (${res.status})`) };
      setVillaProperties((prev) => ({ ...prev, [villaId]: villaPricingOf(res.data.property) }));
      return { ok: true };
    },
    [send],
  );

  const fetchPropertyPhotos = useCallback(async (villaId) => {
    const res = await apiFetch(`/api/properties/${villaId}/photos`);
    if (!res.ok) {
      console.warn(`[fetchPropertyPhotos] ${villaId} failed:`, res.data.error);
      return [];
    }
    setPropertyPhotos((prev) => ({ ...prev, [villaId]: res.data }));
    return res.data;
  }, []);

  // A host change to a villa's photos, then the photos again. `result` turns
  // the answer into what the caller gets; `failed` is returned on failure.
  const changePhotos = useCallback(
    async (villaId, path, options, label, { result = () => true, failed = false } = {}) => {
      const res = await send(`/api/properties/${villaId}/photos${path}`, options);
      if (!res.ok) {
        console.error(`[${label}] failed:`, res.data.error || res.status);
        return failed;
      }
      await fetchPropertyPhotos(villaId);
      return result(res.data);
    },
    [send, fetchPropertyPhotos],
  );

  const removePropertyPhoto = useCallback(
    (villaId, photoId) => changePhotos(villaId, `/${photoId}`, { method: "DELETE" }, "removePropertyPhoto"),
    [changePhotos],
  );
  const setPropertyCover = useCallback(
    (villaId, photoId) => changePhotos(villaId, `/${photoId}/set-cover`, { method: "POST" }, "setPropertyCover"),
    [changePhotos],
  );
  const reorderPropertyPhotos = useCallback(
    (villaId, photoIds) =>
      changePhotos(villaId, "/reorder", { method: "PUT", body: { photo_ids: photoIds } }, "reorderPropertyPhotos"),
    [changePhotos],
  );

  // The same for a villa's photo sections.
  const changeSections = useCallback(
    async (villaId, path, options, label, { result = () => true, failed = false } = {}) => {
      const res = await send(`/api/properties/${villaId}/sections${path}`, options);
      if (!res.ok) {
        console.error(`[${label}] failed:`, res.data.error || res.status);
        return failed;
      }
      await reloadSections(villaId);
      return result(res.data);
    },
    [send, reloadSections],
  );

  // Uploads a photo to the photo storage and adds it to the villa (PLAN P5-4):
  // to its gallery, as its cover (isCover), or to one of its sections
  // (sectionId). { ok: true, photo } or { ok: false, error, code }; code
  // "STORAGE_OFF" when the server has no photo storage set up.
  const uploadVillaPhoto = useCallback(
    async (villaId, file, { isCover = false, sectionId = null } = {}) => {
      const stored = await uploadPhoto(file, { token: getToken() });
      if (!stored.ok) return stored;
      const res = sectionId
        ? await send(`/api/properties/${villaId}/sections/${sectionId}/photos`, { method: "POST", body: { upload: stored.upload } })
        : await send(`/api/properties/${villaId}/photos`, { method: "POST", body: { upload: stored.upload, is_cover: isCover } });
      if (!res.ok) return { ok: false, code: res.data.code, error: errorOf(res, `Adding the photo failed (${res.status})`) };
      if (sectionId) await reloadSections(villaId);
      else await fetchPropertyPhotos(villaId);
      return { ok: true, photo: res.data };
    },
    [getToken, send, reloadSections, fetchPropertyPhotos],
  );
  const removeSectionPhoto = useCallback(
    (villaId, sectionId, photoId) =>
      changeSections(villaId, `/${sectionId}/photos/${photoId}`, { method: "DELETE" }, "removeSectionPhoto"),
    [changeSections],
  );
  const createPropertySection = useCallback(
    (villaId, sectionKey, sectionName) =>
      changeSections(
        villaId,
        "",
        { method: "POST", body: { section_key: sectionKey, section_name: sectionName } },
        "createPropertySection",
        { result: (section) => section, failed: null },
      ),
    [changeSections],
  );
  const removePropertySection = useCallback(
    (villaId, sectionId) => changeSections(villaId, `/${sectionId}`, { method: "DELETE" }, "removePropertySection"),
    [changeSections],
  );
  const reorderPropertySections = useCallback(
    (villaId, sectionIds) =>
      changeSections(villaId, "/reorder", { method: "PUT", body: { section_ids: sectionIds } }, "reorderPropertySections"),
    [changeSections],
  );

  const fetchDatePricing = useCallback(async (villaId) => {
    const res = await apiFetch(`/api/properties/${villaId}/pricing`);
    if (!res.ok) {
      console.warn(`[fetchDatePricing] ${villaId} failed:`, res.data.error);
      return [];
    }
    setDatePricing((prev) => ({ ...prev, [villaId]: res.data }));
    return res.data;
  }, []);

  // Price rule changes (PLAN P2-2): { ok } after reloading the villa's rules,
  // or { ok: false, message } with the server's reason (a 409 names the dates
  // that already have a price).
  const changeDatePricing = useCallback(
    async (villaId, path, method, body, failure) => {
      const res = await send(`/api/properties/${villaId}/pricing${path}`, { method, body: body ?? undefined });
      if (!res.ok) return { ok: false, message: res.status === 0 ? failure : errorOf(res, failure) };
      await fetchDatePricing(villaId);
      return { ok: true };
    },
    [send, fetchDatePricing],
  );

  // One price for days picked one by one ("YYYY-MM-DD"); the server saves one
  // rule per run of days in a row, all or none.
  const setPriceForDates = useCallback(
    (villaId, dates, pricePerNight, label) =>
      changeDatePricing(villaId, "", "POST", { dates, pricePerNight, label }, "Could not save the price"),
    [changeDatePricing],
  );
  const updateDatePricing = useCallback(
    (villaId, pricingId, { startDate, endDate, pricePerNight, label }) =>
      changeDatePricing(villaId, `/${pricingId}`, "PUT", { startDate, endDate, pricePerNight, label }, "Could not save the price"),
    [changeDatePricing],
  );
  const removeDatePricing = useCallback(
    (villaId, pricingId) => changeDatePricing(villaId, `/${pricingId}`, "DELETE", null, "Could not remove the price"),
    [changeDatePricing],
  );

  const fetchReviews = useCallback(async (villaId) => {
    const res = await apiFetch(`/api/properties/${villaId}/reviews`);
    if (!res.ok) {
      console.warn(`[fetchReviews] ${villaId} failed:`, res.data.error);
      return [];
    }
    const serverReviews = (res.data.reviews || []).map(mapServerReview);
    setReviews((prev) => [...serverReviews, ...prev.filter((r) => r.villaId !== villaId)]);
    return serverReviews;
  }, []);

  const addReview = useCallback(
    async (villaId, rating, comment) => {
      if (!getToken()) return { success: false, message: "Login required to write a review" };
      const res = await send(`/api/properties/${villaId}/reviews`, { method: "POST", body: { rating, comment } });
      if (!res.ok) return { success: false, message: errorOf(res, "Failed to add review") };
      await fetchReviews(villaId);
      return { success: true, review: mapServerReview(res.data.review) };
    },
    [getToken, send, fetchReviews],
  );

  const updateReview = useCallback(
    async (reviewId, villaId, rating, comment) => {
      if (!getToken()) return { success: false, message: "Login required" };
      const res = await send(`/api/reviews/${reviewId}`, { method: "PUT", body: { rating, comment } });
      if (!res.ok) return { success: false, message: errorOf(res, "Failed to update review") };
      await fetchReviews(villaId);
      return { success: true, review: mapServerReview(res.data.review) };
    },
    [getToken, send, fetchReviews],
  );

  const deleteReview = useCallback(
    async (reviewId) => {
      if (!getToken()) return { success: false, message: "Login required" };
      const res = await send(`/api/reviews/${reviewId}`, { method: "DELETE" });
      if (!res.ok) return { success: false, message: errorOf(res, "Failed to delete review") };
      setReviews((prev) => prev.filter((r) => r.id !== reviewId));
      return { success: true };
    },
    [getToken, send],
  );

  const value = useMemo(
    () => ({
      villaIds,
      villasStatus,
      villaConfigs,
      saveVillaConfigs,
      updateVillaConfig,
      villaProperties,
      updateVillaPricing,
      siteSettings,
      siteSettingsStatus,
      contactEmail: siteSettings.contactEmail,
      houseRules: siteSettings.houseRules,
      saveSiteSettings,
      propertyPhotos,
      propertySections,
      fetchPropertyPhotos,
      uploadVillaPhoto,
      removePropertyPhoto,
      setPropertyCover,
      reorderPropertyPhotos,
      removeSectionPhoto,
      createPropertySection,
      removePropertySection,
      reorderPropertySections,
      datePricing,
      fetchDatePricing,
      setPriceForDates,
      updateDatePricing,
      removeDatePricing,
      reviews,
      fetchReviews,
      addReview,
      updateReview,
      deleteReview,
    }),
    [
      villaIds,
      villasStatus,
      villaConfigs,
      saveVillaConfigs,
      updateVillaConfig,
      villaProperties,
      updateVillaPricing,
      siteSettings,
      siteSettingsStatus,
      saveSiteSettings,
      propertyPhotos,
      propertySections,
      fetchPropertyPhotos,
      uploadVillaPhoto,
      removePropertyPhoto,
      setPropertyCover,
      reorderPropertyPhotos,
      removeSectionPhoto,
      createPropertySection,
      removePropertySection,
      reorderPropertySections,
      datePricing,
      fetchDatePricing,
      setPriceForDates,
      updateDatePricing,
      removeDatePricing,
      reviews,
      fetchReviews,
      addReview,
      updateReview,
      deleteReview,
    ],
  );
  return <VillasContext.Provider value={value}>{children}</VillasContext.Provider>;
};
