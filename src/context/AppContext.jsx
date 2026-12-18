import { useState, useEffect, useCallback, useRef } from "react";
import { AppContext } from "./AppContextStore";
import { mergeVillaConfigs, villaPricingOf } from "../utils/villaHelpers";
import { addDays } from "../../lib/dates.js";
import { minNightsFromCalendarDays, nightsFromCalendarDays } from "../../lib/stayPicker.js";

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || "http://localhost:4000";

const clearLegacyVillaStorage = () => {
  localStorage.removeItem("sentilow_villa_configs");
};

// Copies of bookings and host blocks that earlier versions kept in the
// browser. Availability now always comes from the server (PLAN P1-6); a stale
// copy could show a guest nights as free or taken when they are not.
const clearLegacyAvailabilityStorage = () => {
  localStorage.removeItem("sentilow_bookings");
  localStorage.removeItem("sentilow_blocked_dates");
};

// What the Google sign-in popup posts to the tab that opened it.
const OAUTH_TOKEN_MESSAGE = "sentilow:google-sign-in-token";

// True when this window was opened by a page of this same site (the sign-in
// popup). Reading another origin's location throws, which means "no".
const openerOnThisSite = () => {
  try {
    return Boolean(window.opener && !window.opener.closed && window.opener.location.origin === window.location.origin);
  } catch {
    return false;
  }
};

const mapServerReview = (r) => ({
  id: r.id,
  villaId: r.villa_id,
  guestName: r.guest_name,
  guestId: r.guest_id,
  rating: Number(r.rating),
  date: (r.created_at || "").slice(0, 10),
  comment: r.comment,
});

export const AppProvider = ({ children }) => {
  const [currentView, setCurrentView] = useState("home");
  const [selectedVillaId, setSelectedVillaId] = useState(null);
  const [currentUser, setCurrentUser] = useState(null);
  const [authToken, setAuthToken] = useState(() =>
    localStorage.getItem("sentilow_auth_token"),
  );
  const authTokenRef = useRef(authToken);
  useEffect(() => {
    authTokenRef.current = authToken;
  }, [authToken]);

  // The signed-in user's bookings (all of them for a host) and the host's
  // blocked nights, as the server last answered. Kept in memory only.
  const [bookings, setBookings] = useState([]);
  // "idle" (signed out), "loading", "ready" or "error", so the dashboards can
  // tell "no bookings" from "not loaded".
  const [bookingsStatus, setBookingsStatus] = useState("idle");
  const [blockedDates, setBlockedDates] = useState({});
  // Nights imported from other channels' calendars (PLAN P1-7), with the
  // channel names: { villaId: { "YYYY-MM-DD": "Airbnb" } }. Not the host's to unblock.
  const [importedDates, setImportedDates] = useState({});
  const [blockedDatesLoading, setBlockedDatesLoading] = useState(false);
  const [blockedDatesError, setBlockedDatesError] = useState(null);
  const blockUpdateInFlight = useRef(false);

  const [reviews, setReviews] = useState(() => {
    const stored = localStorage.getItem("sentilow_reviews");
    return stored ? JSON.parse(stored) : [];
  });

  const [villaConfigs, setVillaConfigs] = useState({});
  // Each villa's prices, guest limit and stay rules from properties (PLAN
  // P2-1), as villaPricingOf gives them. villa_configs still holds older
  // copies of the price and limit; screens read these instead.
  const [villaProperties, setVillaProperties] = useState({});
  const [propertyPhotos, setPropertyPhotos] = useState({});
  const [propertySections, setPropertySections] = useState({});
  const [datePricing, setDatePricing] = useState({});
  const [contactEmail, setContactEmail] = useState(
    () =>
      localStorage.getItem("sentilow_contact_email") ||
      "contact@sentilowbali.com",
  );
  const [currentReservation, setCurrentReservation] = useState(null);
  const [searchDates, setSearchDates] = useState({
    checkIn: "",
    checkOut: "",
    guests: 2,
  });

  // The ref is set at once (not only after the next render) so a response to a
  // request made with an older token can tell it is stale.
  const setToken = (token) => {
    authTokenRef.current = token;
    setAuthToken(token);
    localStorage.setItem("sentilow_auth_token", token);
  };

  const clearAuthToken = useCallback(() => {
    authTokenRef.current = null;
    setAuthToken(null);
    localStorage.removeItem("sentilow_auth_token");
    setCurrentUser(null);
    setBookings([]);
    setBookingsStatus("idle");
  }, []);

  const fetchBookings = useCallback(
    async (user, token, userEmail) => {
      if (!token || !user) return;

      setBookingsStatus("loading");
      try {
        const endpoint =
          user.role === "host" || user.role === "admin"
            ? `${API_BASE_URL}/api/bookings`
            : `${API_BASE_URL}/api/bookings/me`;

        const response = await fetch(endpoint, {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

        if (!response.ok) throw new Error("Failed to load bookings");
        const payload = await response.json();
        // Signed out or in as someone else meanwhile: this list is not theirs.
        if (token !== authTokenRef.current) return;
        const nextBookings = (payload.bookings || []).map((booking) => ({
          id: booking.id,
          bookingNumber: booking.booking_number,
          villaId: booking.villa_id,
          villaName: villaConfigs[booking.villa_id]?.name || booking.villa_id,
          checkIn: booking.check_in_date,
          checkOut: booking.check_out_date,
          guests: booking.guests,
          totalPrice: Number(booking.total_amount),
          userEmail: userEmail || booking.guest_email || "",
          // A payment hold whose time is up is "Expired" until the server
          // marks it cancelled (PLAN P3-4, #43).
          status:
            booking.booking_status === "confirmed"
              ? "Confirmed"
              : booking.booking_status === "completed"
                ? "Completed"
                : booking.booking_status === "cancelled"
                  ? "Cancelled"
                  : booking.booking_status === "pending"
                    ? booking.hold_lapsed
                      ? "Expired"
                      : "Pending"
                    : booking.booking_status,
          createdAt: booking.created_at,
        }));
        setBookings(nextBookings);
        setBookingsStatus("ready");
      } catch (error) {
        console.warn("Booking sync failed:", error);
        if (token === authTokenRef.current) setBookingsStatus("error");
      }
    },
    [villaConfigs],
  );

  useEffect(() => {
    let isMounted = true;
    clearLegacyAvailabilityStorage();

    const loadVillaConfigs = async () => {
      try {
        const response = await fetch(`${API_BASE_URL}/api/villa-configs`);
        if (!response.ok) throw new Error("Failed to load configs");
        const apiConfigs = await response.json();
        const nextConfigs = mergeVillaConfigs(apiConfigs);
        if (isMounted) {
          setVillaConfigs(nextConfigs);
          clearLegacyVillaStorage();
        }
      } catch (error) {
        console.warn("Villa config API unavailable, using defaults.", error);
        if (isMounted) {
          setVillaConfigs({});
          clearLegacyVillaStorage();
        }
      }
    };

    void loadVillaConfigs();
    void fetchAllPropertyPhotos();

    return () => {
      isMounted = false;
    };
  }, []);

  const fetchBlockedDates = useCallback(async (token) => {
    setBlockedDatesLoading(true);
    setBlockedDatesError(null);
    try {
      const response = await fetch(`${API_BASE_URL}/api/blocked-dates`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      if (payload.blockedDates) {
        setBlockedDates(payload.blockedDates);
        setImportedDates(payload.importedDates || {});
      }
    } catch (error) {
      setBlockedDatesError(`Failed to load blocked dates: ${error.message}`);
      console.warn("Blocked dates sync failed:", error);
    } finally {
      setBlockedDatesLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!authToken) return;

    const syncAuthState = async () => {
      try {
        const authResponse = await fetch(`${API_BASE_URL}/api/auth/me`, {
          headers: {
            Authorization: `Bearer ${authToken}`,
          },
        });

        if (!authResponse.ok) {
          clearAuthToken();
          return;
        }

        const { user } = await authResponse.json();
        setCurrentUser(user);
        await fetchBookings(user, authToken, user.email);
        if (user.role === "host" || user.role === "admin") {
          await fetchBlockedDates(authToken);
        }
      } catch (error) {
        console.warn("Failed to sync auth state:", error);
        clearAuthToken();
      }
    };

    syncAuthState();
  }, [authToken, clearAuthToken, fetchBookings, fetchBlockedDates]);

  // Google sign-in runs in a popup (AuthModal). The popup ends on this site
  // with ?token=... and hands the token to the tab that opened it; that tab
  // signs in here. Only messages from this site's own origin are accepted.
  useEffect(() => {
    const onMessage = (event) => {
      if (event.origin !== window.location.origin) return;
      const { type, token } = event.data || {};
      if (type !== OAUTH_TOKEN_MESSAGE || typeof token !== "string" || !token) return;
      authTokenRef.current = token;
      setAuthToken(token);
      localStorage.setItem("sentilow_auth_token", token);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // Handle token provided via redirect (e.g., /?token=... after OAuth)
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const tokenParam = params.get("token");
      if (tokenParam && openerOnThisSite()) {
        // This is the sign-in popup: sign in the tab that opened it, not this one.
        window.opener.postMessage({ type: OAUTH_TOKEN_MESSAGE, token: tokenParam }, window.location.origin);
        window.close();
        return;
      }
      if (tokenParam) {
        setToken(tokenParam);
        // remove token from URL
        params.delete("token");
        const base =
          window.location.pathname +
          (params.toString() ? `?${params.toString()}` : "");
        window.history.replaceState({}, document.title, base);
      }
    } catch (e) {
      // ignore
    }
  }, []);

  const saveVillaConfigs = async (newConfigs) => {
    const optimisticConfigs = mergeVillaConfigs(newConfigs);
    setVillaConfigs(optimisticConfigs);
    clearLegacyVillaStorage();

    try {
      // The price and guest limit are edited in the pricing form (PLAN P2-1);
      // left out here, the server keeps its stored copies and properties.
      const configsToSave = Object.fromEntries(
        Object.entries(newConfigs).map(([villaId, config]) => {
          const rest = { ...config };
          delete rest.price;
          delete rest.capacity;
          return [villaId, rest];
        }),
      );
      const requestBody = JSON.stringify({ configs: configsToSave });
      console.log(
        `[saveVillaConfigs] sending ${(requestBody.length / 1024 / 1024).toFixed(2)}MB`,
      );

      for (const [villaId, config] of Object.entries(newConfigs)) {
        const configSize = JSON.stringify(config).length;
        console.log(
          `[saveVillaConfigs] villaId=${villaId} ` +
            `hasImage=${!!config.image} gallery=${(config.gallery || []).length} ` +
            `configSize=${(configSize / 1024 / 1024).toFixed(2)}MB`,
        );
      }

      const response = await fetch(`${API_BASE_URL}/api/villa-configs`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(authTokenRef.current ? { Authorization: `Bearer ${authTokenRef.current}` } : {}),
        },
        body: requestBody,
      });
      if (response.status === 413) {
        throw new Error(
          "파일 크기가 너무 큽니다. 이미지 수를 줄이거나 페이지를 새로고침 후 다시 시도하세요.",
        );
      }
      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        throw new Error(`서버 응답 오류 (${response.status}): ${errorText}`);
      }

      console.log("[saveVillaConfigs] PUT succeeded, re-fetching...");

      const refreshedResponse = await fetch(
        `${API_BASE_URL}/api/villa-configs`,
      );
      if (!refreshedResponse.ok) throw new Error("Failed to refresh configs");
      const apiConfigs = await refreshedResponse.json();

      for (const [villaId, config] of Object.entries(apiConfigs)) {
        const configSize = JSON.stringify(config).length;
        console.log(
          `[saveVillaConfigs re-fetch] villaId=${villaId} ` +
            `hasImage=${!!config.image} gallery=${(config.gallery || []).length} ` +
            `configSize=${(configSize / 1024 / 1024).toFixed(2)}MB`,
        );
      }

      const nextConfigs = mergeVillaConfigs(apiConfigs);
      setVillaConfigs(nextConfigs);
      clearLegacyVillaStorage();
      return true;
    } catch (error) {
      console.error("[saveVillaConfigs] failed", error);
      setVillaConfigs(mergeVillaConfigs(newConfigs));
      clearLegacyVillaStorage();
      return false;
    }
  };

  const saveContactEmail = (newEmail) => {
    setContactEmail(newEmail);
    localStorage.setItem("sentilow_contact_email", newEmail);
  };

  const updateVillaConfig = (villaId, updates) => {
    let nextConfigs;
    setVillaConfigs((prevConfigs) => {
      nextConfigs = {
        ...prevConfigs,
        [villaId]: { ...(prevConfigs[villaId] || {}), ...updates },
      };
      clearLegacyVillaStorage();
      return nextConfigs;
    });
    return nextConfigs;
  };

  const fetchPropertyPhotos = useCallback(async (villaId) => {
    try {
      const response = await fetch(
        `${API_BASE_URL}/api/properties/${villaId}/photos`,
      );
      if (!response.ok) throw new Error("Failed to fetch photos");
      const photos = await response.json();
      setPropertyPhotos((prev) => ({ ...prev, [villaId]: photos }));
      return photos;
    } catch (error) {
      console.warn(`[fetchPropertyPhotos] ${villaId} failed:`, error);
      return [];
    }
  }, []);

  const fetchDatePricing = useCallback(async (villaId) => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/properties/${villaId}/pricing`);
      if (!response.ok) throw new Error("Failed to fetch pricing");
      const pricing = await response.json();
      setDatePricing((prev) => ({ ...prev, [villaId]: pricing }));
      return pricing;
    } catch (error) {
      console.warn(`[fetchDatePricing] ${villaId} failed:`, error);
      return [];
    }
  }, []);

  // Price rule changes (PLAN P2-2): { ok } after reloading the villa's rules,
  // or { ok: false, message } with the server's reason (a 409 names the dates
  // that already have a price).
  const changeDatePricing = useCallback(async (villaId, path, method, body, failure) => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/properties/${villaId}/pricing${path}`, {
        method,
        headers: {
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(authTokenRef.current ? { Authorization: `Bearer ${authTokenRef.current}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) return { ok: false, message: payload.error || failure };
      await fetchDatePricing(villaId);
      return { ok: true };
    } catch (error) {
      console.error(`[${method} pricing] failed:`, error);
      return { ok: false, message: failure };
    }
  }, [fetchDatePricing]);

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

  const fetchAllPropertyPhotos = useCallback(async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/properties`);
      if (!response.ok) throw new Error("Failed to fetch properties");
      const data = await response.json();
      const photosMap = {};
      const sectionsMap = {};
      const pricingMap = {};
      for (const villaId of Object.keys(data)) {
        photosMap[villaId] = data[villaId].photos || [];
        pricingMap[villaId] = villaPricingOf(data[villaId]);
      }
      setPropertyPhotos(photosMap);
      setVillaProperties(pricingMap);
      for (const villaId of Object.keys(data)) {
        try {
          const secRes = await fetch(
            `${API_BASE_URL}/api/properties/${villaId}/sections`,
          );
          if (secRes.ok) {
            sectionsMap[villaId] = await secRes.json();
          }
        } catch {
          sectionsMap[villaId] = [];
        }
      }
      setPropertySections(sectionsMap);
    } catch (error) {
      console.warn("[fetchAllPropertyPhotos] failed:", error);
    }
  }, []);

  const addPropertyPhoto = useCallback(
    async (villaId, imageUrl, isCover = false) => {
      try {
        const response = await fetch(
          `${API_BASE_URL}/api/properties/${villaId}/photos`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(authTokenRef.current ? { Authorization: `Bearer ${authTokenRef.current}` } : {}),
            },
            body: JSON.stringify({ image_url: imageUrl, is_cover: isCover }),
          },
        );
        if (!response.ok) throw new Error("Failed to add photo");
        const photo = await response.json();
        await fetchPropertyPhotos(villaId);
        return photo;
      } catch (error) {
        console.error("[addPropertyPhoto] failed:", error);
        return null;
      }
    },
    [fetchPropertyPhotos],
  );

  const removePropertyPhoto = useCallback(
    async (villaId, photoId) => {
      try {
        const response = await fetch(
          `${API_BASE_URL}/api/properties/${villaId}/photos/${photoId}`,
          {
            method: "DELETE",
            headers: authTokenRef.current ? { Authorization: `Bearer ${authTokenRef.current}` } : {},
          },
        );
        if (!response.ok) throw new Error("Failed to delete photo");
        await fetchPropertyPhotos(villaId);
        return true;
      } catch (error) {
        console.error("[removePropertyPhoto] failed:", error);
        return false;
      }
    },
    [fetchPropertyPhotos],
  );

  const setPropertyCover = useCallback(
    async (villaId, photoId) => {
      try {
        const response = await fetch(
          `${API_BASE_URL}/api/properties/${villaId}/photos/${photoId}/set-cover`,
          {
            method: "POST",
            headers: authTokenRef.current ? { Authorization: `Bearer ${authTokenRef.current}` } : {},
          },
        );
        if (!response.ok) throw new Error("Failed to set cover");
        await fetchPropertyPhotos(villaId);
        return true;
      } catch (error) {
        console.error("[setPropertyCover] failed:", error);
        return false;
      }
    },
    [fetchPropertyPhotos],
  );

  const reorderPropertyPhotos = useCallback(
    async (villaId, photoIds) => {
      try {
        const response = await fetch(
          `${API_BASE_URL}/api/properties/${villaId}/photos/reorder`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              ...(authTokenRef.current ? { Authorization: `Bearer ${authTokenRef.current}` } : {}),
            },
            body: JSON.stringify({ photo_ids: photoIds }),
          },
        );
        if (!response.ok) throw new Error("Failed to reorder photos");
        await fetchPropertyPhotos(villaId);
        return true;
      } catch (error) {
        console.error("[reorderPropertyPhotos] failed:", error);
        return false;
      }
    },
    [fetchPropertyPhotos],
  );

  const addSectionPhoto = useCallback(async (villaId, sectionId, imageUrl) => {
    try {
      const response = await fetch(
        `${API_BASE_URL}/api/properties/${villaId}/sections/${sectionId}/photos`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(authTokenRef.current ? { Authorization: `Bearer ${authTokenRef.current}` } : {}),
          },
          body: JSON.stringify({ image_url: imageUrl }),
        },
      );
      if (!response.ok) throw new Error("Failed to add section photo");
      const photo = await response.json();
      const secRes = await fetch(
        `${API_BASE_URL}/api/properties/${villaId}/sections`,
      );
      if (secRes.ok) {
        const sections = await secRes.json();
        setPropertySections((prev) => ({ ...prev, [villaId]: sections }));
      }
      return photo;
    } catch (error) {
      console.error("[addSectionPhoto] failed:", error);
      return null;
    }
  }, []);

  const removeSectionPhoto = useCallback(
    async (villaId, sectionId, photoId) => {
      try {
        const response = await fetch(
          `${API_BASE_URL}/api/properties/${villaId}/sections/${sectionId}/photos/${photoId}`,
          {
            method: "DELETE",
            headers: authTokenRef.current ? { Authorization: `Bearer ${authTokenRef.current}` } : {},
          },
        );
        if (!response.ok) throw new Error("Failed to delete section photo");
        const secRes = await fetch(
          `${API_BASE_URL}/api/properties/${villaId}/sections`,
        );
        if (secRes.ok) {
          const sections = await secRes.json();
          setPropertySections((prev) => ({ ...prev, [villaId]: sections }));
        }
        return true;
      } catch (error) {
        console.error("[removeSectionPhoto] failed:", error);
        return false;
      }
    },
    [],
  );

  const createPropertySection = useCallback(
    async (villaId, sectionKey, sectionName) => {
      try {
        const response = await fetch(
          `${API_BASE_URL}/api/properties/${villaId}/sections`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(authTokenRef.current ? { Authorization: `Bearer ${authTokenRef.current}` } : {}),
            },
            body: JSON.stringify({
              section_key: sectionKey,
              section_name: sectionName,
            }),
          },
        );
        if (!response.ok) throw new Error("Failed to create section");
        const section = await response.json();
        const secRes = await fetch(
          `${API_BASE_URL}/api/properties/${villaId}/sections`,
        );
        if (secRes.ok) {
          const sections = await secRes.json();
          setPropertySections((prev) => ({ ...prev, [villaId]: sections }));
        }
        return section;
      } catch (error) {
        console.error("[createPropertySection] failed:", error);
        return null;
      }
    },
    [],
  );

  const removePropertySection = useCallback(async (villaId, sectionId) => {
    try {
      const response = await fetch(
        `${API_BASE_URL}/api/properties/${villaId}/sections/${sectionId}`,
        {
          method: "DELETE",
          headers: authTokenRef.current ? { Authorization: `Bearer ${authTokenRef.current}` } : {},
        },
      );
      if (!response.ok) throw new Error("Failed to delete section");
      const secRes = await fetch(
        `${API_BASE_URL}/api/properties/${villaId}/sections`,
      );
      if (secRes.ok) {
        const sections = await secRes.json();
        setPropertySections((prev) => ({ ...prev, [villaId]: sections }));
      }
      return true;
    } catch (error) {
      console.error("[removePropertySection] failed:", error);
      return false;
    }
  }, []);

  const reorderPropertySections = useCallback(async (villaId, sectionIds) => {
    try {
      const response = await fetch(
        `${API_BASE_URL}/api/properties/${villaId}/sections/reorder`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            ...(authTokenRef.current ? { Authorization: `Bearer ${authTokenRef.current}` } : {}),
          },
          body: JSON.stringify({ section_ids: sectionIds }),
        },
      );
      if (!response.ok) throw new Error("Failed to reorder sections");
      const secRes = await fetch(
        `${API_BASE_URL}/api/properties/${villaId}/sections`,
      );
      if (secRes.ok) {
        const sections = await secRes.json();
        setPropertySections((prev) => ({ ...prev, [villaId]: sections }));
      }
      return true;
    } catch (error) {
      console.error("[reorderPropertySections] failed:", error);
      return false;
    }
  }, []);

  const login = async (email, password) => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const payload = await response.json();
      if (!response.ok) {
        return { success: false, message: payload.error || "Login failed" };
      }
      setToken(payload.token);
      setCurrentUser(payload.user);
      await fetchBookings(payload.user, payload.token, payload.user.email);
      return { success: true, user: payload.user };
    } catch (error) {
      console.error("Login failed:", error);
      return { success: false, message: "Login failed" };
    }
  };

  const register = async (name, email, password) => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, password }),
      });
      const payload = await response.json();
      if (!response.ok) {
        return {
          success: false,
          message: payload.error || "Registration failed",
        };
      }
      setToken(payload.token);
      setCurrentUser(payload.user);
      await fetchBookings(payload.user, payload.token, payload.user.email);
      return { success: true, user: payload.user };
    } catch (error) {
      console.error("Registration failed:", error);
      return { success: false, message: "Registration failed" };
    }
  };

  const logout = () => {
    clearAuthToken();
    setCurrentView("home");
  };

  // Which nights of [from, to) can be booked at a villa, and its stay rules,
  // from the public calendar (PLAN P1-3/P1-6). Other guests' bookings and
  // holds count, with nothing about who made them. Signed in, the guest's own
  // holds count as open (a new request of theirs replaces them).
  // Never throws: { ok: true, nights, minNightsOn, rules } or { ok: false, error }.
  const fetchVillaCalendar = useCallback(async (villaId, from, to) => {
    try {
      const response = await fetch(
        `${API_BASE_URL}/api/properties/${encodeURIComponent(villaId)}/calendar?${new URLSearchParams({ from, to })}`,
        { headers: authToken ? { Authorization: `Bearer ${authToken}` } : {} },
      );
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        return { ok: false, error: payload.error || "Could not load availability." };
      }
      return {
        ok: true,
        nights: nightsFromCalendarDays(payload.days),
        minNightsOn: minNightsFromCalendarDays(payload.days),
        rules: payload.stayRules || null,
      };
    } catch {
      return { ok: false, error: "Could not reach the server. Please check your connection." };
    }
  }, [authToken]);

  // Whether the stay [checkIn, checkOut) can be booked at a villa, by the same
  // rules as a booking request. { available: true|false, reason } or, when the
  // server could not answer, { available: null, reason }.
  const checkStayAvailability = useCallback(async (villaId, checkIn, checkOut) => {
    try {
      const response = await fetch(
        `${API_BASE_URL}/api/properties/${encodeURIComponent(villaId)}/availability?${new URLSearchParams({
          checkInDate: checkIn,
          checkOutDate: checkOut,
        })}`,
        { headers: authToken ? { Authorization: `Bearer ${authToken}` } : {} },
      );
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) return { available: null, reason: payload.error || "Could not check availability." };
      return { available: payload.available === true, reason: payload.reason || null };
    } catch {
      return { available: null, reason: "Could not reach the server. Please check your connection." };
    }
  }, [authToken]);

  // Saves the given pricing fields of a villa (PLAN P2-1). { ok } or
  // { ok: false, error } with the server's message.
  const updateVillaPricing = useCallback(async (villaId, fields) => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/properties/${encodeURIComponent(villaId)}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(authTokenRef.current ? { Authorization: `Bearer ${authTokenRef.current}` } : {}),
        },
        body: JSON.stringify(fields),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) return { ok: false, error: payload.error || `Save failed (${response.status})` };
      setVillaProperties((current) => ({ ...current, [villaId]: villaPricingOf(payload.property) }));
      return { ok: true };
    } catch {
      return { ok: false, error: "Could not reach the server. Please check your connection." };
    }
  }, []);

  // The server's price for a stay (POST /api/quotes, PLAN P2-1): { quote } or
  // { error }. The same function prices the booking, so this is what is charged.
  const fetchStayQuote = useCallback(async ({ villaId, checkIn, checkOut, guests }) => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/quotes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ villaId, checkInDate: checkIn, checkOutDate: checkOut, guests }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) return { error: payload.error || "Could not price this stay." };
      return { quote: payload.quote };
    } catch {
      return { error: "Could not reach the server. Please check your connection." };
    }
  }, []);

  const createBooking = async (bookingData) => {
    if (!authToken || !currentUser) return null;

    try {
      const response = await fetch(`${API_BASE_URL}/api/bookings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          villaId: bookingData.villaId,
          checkInDate: bookingData.checkIn,
          checkOutDate: bookingData.checkOut,
          guests: bookingData.guests,
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "Failed to create booking");
      }

      const booking = payload.booking;
      const nextBooking = {
        id: booking.id,
        bookingNumber: booking.booking_number,
        villaId: booking.villa_id,
        villaName: villaConfigs[booking.villa_id]?.name || booking.villa_id,
        checkIn: booking.check_in_date,
        checkOut: booking.check_out_date,
        guests: booking.guests,
        totalPrice: Number(booking.total_amount),
        userEmail: bookingData.userEmail || currentUser?.email || "",
        status:
          booking.booking_status === "confirmed"
            ? "Confirmed"
            : booking.booking_status === "pending"
              ? "Pending"
              : booking.booking_status,
        createdAt: booking.created_at,
      };
      const updatedBookings = [nextBooking, ...bookings];
      setBookings(updatedBookings);
      await fetchBookings(currentUser, authToken, currentUser.email);
      return nextBooking;
    } catch (error) {
      console.error("Failed to create booking:", error);
      return null;
    }
  };

  // Cancels for the refund the cancellation preview showed, `expectedRefundAmount`
  // (P3-1): if the refund has changed since, nothing is cancelled and the new
  // preview comes back. `refundChoice`: the host's "full" or "policy" (P3-2).
  // Returns { ok: true, refundAmount, refundIssued, refund, refundMessage }
  // (the refund sent, and what to tell the guest about it) or
  // { ok: false, error, code, preview } with the server's reason.
  const cancelBooking = async (bookingId, expectedRefundAmount, refundChoice) => {
    if (!authToken || !currentUser) return { ok: false, error: "Please sign in again." };

    try {
      const response = await fetch(
        `${API_BASE_URL}/api/bookings/${bookingId}/cancel`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${authToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            ...(expectedRefundAmount === undefined ? {} : { expectedRefundAmount }),
            ...(refundChoice === undefined ? {} : { refund: refundChoice }),
          }),
        },
      );
      const payload = await response.json();
      if (!response.ok) {
        console.warn(payload.error || "Failed to cancel booking");
        return {
          ok: false,
          error: payload.error || "The booking could not be cancelled.",
          code: payload.code,
          preview: payload.preview,
        };
      }

      const updatedBookings = bookings.map((booking) => {
        if (booking.id === bookingId) {
          return { ...booking, status: "Cancelled" };
        }
        return booking;
      });
      setBookings(updatedBookings);
      await fetchBookings(currentUser, authToken, currentUser.email);
      // What the booking's policy gives back (P3-1), and how sending it went (P3-2).
      return {
        ok: true,
        refundAmount: payload.refundAmount,
        refundIssued: payload.refundIssued,
        refund: payload.refund ?? null,
        refundMessage: payload.refundMessage ?? null,
      };
    } catch (error) {
      console.error("Failed to cancel booking:", error);
      return { ok: false, error: "The booking could not be cancelled. Please try again." };
    }
  };

  // Blocks or unblocks one night. Blocks are ranges [startDate, endDate) on the
  // server (PLAN P1-3). If the server refuses (e.g. 409: the night is booked),
  // nothing changes here and the reason is shown: the calendar only ever shows
  // blocks the server stored. One change at a time, so a reload started before
  // a later change cannot arrive last and show its stale list.
  const toggleDateBlock = async (villaId, dateString) => {
    if (!authToken || !currentUser || !["host", "admin"].includes(currentUser.role)) {
      return;
    }
    if (blockUpdateInFlight.current) return;
    blockUpdateInFlight.current = true;
    try {
      await updateDateBlock(villaId, dateString);
    } finally {
      blockUpdateInFlight.current = false;
    }
  };

  const updateDateBlock = async (villaId, dateString) => {
    const range = { startDate: dateString, endDate: addDays(dateString, 1) };
    const isBlocked = (blockedDates[villaId] || []).includes(dateString);
    const blocksUrl = `${API_BASE_URL}/api/properties/${encodeURIComponent(villaId)}/blocks`;
    setBlockedDatesError(null);
    try {
      const response = isBlocked
        ? await fetch(`${blocksUrl}?${new URLSearchParams(range)}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${authToken}` },
          })
        : await fetch(blocksUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify(range),
          });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.error || `HTTP ${response.status}`);
      }
      if (payload.importedKept) {
        setBlockedDatesError(
          `${dateString} stays blocked: it is booked on another channel. Cancel it there; the next sync frees it here.`,
        );
      }
    } catch (error) {
      setBlockedDatesError(`Could not update ${dateString}: ${error.message}`);
      return;
    }
    try {
      const response = await fetch(`${API_BASE_URL}/api/blocked-dates`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      setBlockedDates(payload.blockedDates || {});
      setImportedDates(payload.importedDates || {});
    } catch (error) {
      setBlockedDatesError(`Saved, but failed to reload blocked dates: ${error.message}`);
    }
  };

  // After a channel calendar is added, synced or removed (HostDashboard).
  const reloadBlockedDates = useCallback(async () => {
    if (authToken) await fetchBlockedDates(authToken);
  }, [authToken, fetchBlockedDates]);

  const fetchReviews = useCallback(async (villaId) => {
    try {
      const response = await fetch(
        `${API_BASE_URL}/api/properties/${villaId}/reviews`,
      );
      if (!response.ok) throw new Error("Failed to fetch reviews");
      const payload = await response.json();
      const serverReviews = (payload.reviews || []).map(mapServerReview);
      setReviews((prev) => {
        const others = prev.filter((r) => r.villaId !== villaId);
        return [...serverReviews, ...others];
      });
      return serverReviews;
    } catch (error) {
      console.warn(`[fetchReviews] ${villaId} failed:`, error);
      return [];
    }
  }, []);

  const addReview = async (villaId, rating, comment) => {
    if (!authToken || !currentUser) {
      return { success: false, message: "Login required to write a review" };
    }
    try {
      const response = await fetch(
        `${API_BASE_URL}/api/properties/${villaId}/reviews`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({ rating, comment }),
        },
      );
      const payload = await response.json();
      if (!response.ok) {
        return { success: false, message: payload.error || "Failed to add review" };
      }
      await fetchReviews(villaId);
      return { success: true, review: mapServerReview(payload.review) };
    } catch (error) {
      console.error("[addReview] failed:", error);
      return { success: false, message: "Failed to add review" };
    }
  };

  const updateReview = async (reviewId, villaId, rating, comment) => {
    if (!authToken) return { success: false, message: "Login required" };
    try {
      const response = await fetch(
        `${API_BASE_URL}/api/reviews/${reviewId}`,
        {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({ rating, comment }),
        },
      );
      const payload = await response.json();
      if (!response.ok) {
        return { success: false, message: payload.error || "Failed to update review" };
      }
      await fetchReviews(villaId);
      return { success: true, review: mapServerReview(payload.review) };
    } catch (error) {
      console.error("[updateReview] failed:", error);
      return { success: false, message: "Failed to update review" };
    }
  };

  const deleteReview = async (reviewId) => {
    if (!authToken) return { success: false, message: "Login required" };
    try {
      const response = await fetch(`${API_BASE_URL}/api/reviews/${reviewId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const payload = await response.json();
      if (!response.ok) {
        return { success: false, message: payload.error || "Failed to delete review" };
      }
      setReviews((prev) => prev.filter((r) => r.id !== reviewId));
      return { success: true };
    } catch (error) {
      console.error("[deleteReview] failed:", error);
      return { success: false, message: "Failed to delete review" };
    }
  };

  // A request to the API as the signed-in user, for the checkout (PLAN P3-3).
  // Never throws: { ok, status, data } with status 0 when the server could not
  // be reached.
  const apiRequest = useCallback(
    async (path, { method = "GET", body } = {}) => {
      try {
        const response = await fetch(`${API_BASE_URL}${path}`, {
          method,
          headers: {
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
            ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const data = await response.json().catch(() => ({}));
        return { ok: response.ok, status: response.status, data: data || {} };
      } catch {
        return { ok: false, status: 0, data: { error: "Could not reach the server. Please check your connection." } };
      }
    },
    [authToken],
  );

  return (
    <AppContext.Provider
      value={{
        apiRequest,
        currentView,
        setCurrentView,
        selectedVillaId,
        setSelectedVillaId,
        currentUser,
        setCurrentUser,
        authToken,
        login,
        register,
        logout,
        bookings,
        bookingsStatus,
        apiBaseUrl: API_BASE_URL,
        blockedDates,
        importedDates,
        reloadBlockedDates,
        blockedDatesLoading,
        blockedDatesError,
        toggleDateBlock,
        fetchVillaCalendar,
        checkStayAvailability,
        createBooking,
        cancelBooking,
        reviews,
        addReview,
        fetchReviews,
        updateReview,
        deleteReview,
        currentReservation,
        setCurrentReservation,
        villaConfigs,
        saveVillaConfigs,
        updateVillaConfig,
        villaProperties,
        updateVillaPricing,
        fetchStayQuote,
        contactEmail,
        saveContactEmail,
        propertyPhotos,
        propertySections,
        fetchPropertyPhotos,
        addPropertyPhoto,
        removePropertyPhoto,
        setPropertyCover,
        reorderPropertyPhotos,
        addSectionPhoto,
        removeSectionPhoto,
        createPropertySection,
        removePropertySection,
        reorderPropertySections,
        fetchBookings,
        datePricing,
        fetchDatePricing,
        setPriceForDates,
        updateDatePricing,
        removeDatePricing,
        searchDates,
        setSearchDates,
      }}
    >
      {children}
    </AppContext.Provider>
  );
};
