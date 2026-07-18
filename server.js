import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import {
  createTables,
  getAllVillaConfigs,
  upsertVillaConfigs,
  getUserByEmail,
  getUserByGoogleId,
  getUserById,
  createUser,
  getBookingsByUserId,
  getAllBookings,
  isBookingConflict,
  createBooking,
  cancelBooking,
  getAllBlockedDates,
  toggleBlockedDate,
  createPropertyTables,
  getPropertyByVillaId,
  upsertProperty,
  getPropertyPhotos,
  addPropertyPhoto,
  deletePropertyPhoto,
  reorderPropertyPhotos,
  getPropertySections,
  createPropertySection,
  deletePropertySection,
  addSectionPhoto,
  deleteSectionPhoto,
  migrateVillaConfigsToNewTables,
  getDatePricingByVillaId,
  getAllDatePricing,
  upsertDatePricing,
  deleteDatePricing,
} from "./db.js";
import {
  createPayment,
  getPaymentByProviderReference,
  updatePaymentStatus,
  markBookingPaid,
} from "./db.js";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 4000;
const ORIGIN = process.env.CORS_ORIGIN || "http://localhost:5173";
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || "http://localhost:5173";
const JWT_SECRET = process.env.JWT_SECRET || "supersecretjwtkey";
const SALT_ROUNDS = 10;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "";
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || "";
import Stripe from "stripe";
const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;

app.use(cors({ origin: ORIGIN }));
app.use((req, res, next) => {
  if (req.path === "/webhook") {
    return next();
  }
  return express.json({ limit: "100mb" })(req, res, next);
});

const createToken = (user) => {
  return jwt.sign({ userId: user.id, role: user.role }, JWT_SECRET, {
    expiresIn: "7d",
  });
};

const authenticate = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Authorization required" });
  }

  const token = authHeader.replace("Bearer ", "");
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = await getUserById(payload.userId);
    if (!user) {
      return res.status(401).json({ error: "Invalid token" });
    }
    req.user = user;
    next();
  } catch (error) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
};

app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.post("/api/auth/register", async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) {
    return res.status(400).json({ error: "Missing registration fields" });
  }

  try {
    const existing = await getUserByEmail(email);
    if (existing) {
      return res.status(409).json({ error: "Email already registered" });
    }

    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
    const user = await createUser({ name, email, password_hash: passwordHash });
    const token = createToken(user);
    res.json({ user, token });
  } catch (error) {
    console.error("Registration failed:", error);
    res.status(500).json({ error: "Registration failed" });
  }
});

app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: "Missing login credentials" });
  }

  try {
    const user = await getUserByEmail(email);
    if (!user) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const passwordMatches = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatches) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const token = createToken(user);
    res.json({ user, token });
  } catch (error) {
    console.error("Login failed:", error);
    res.status(500).json({ error: "Login failed" });
  }
});

// Google OAuth: redirect user to Google's consent screen
app.get("/auth/google", (req, res) => {
  if (!GOOGLE_CLIENT_ID)
    return res.status(500).send("Google OAuth is not configured.");
  const redirectUri = `http://localhost:${PORT}/auth/google/callback`;
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    access_type: "offline",
    prompt: "consent",
  });
  res.redirect(
    `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
  );
});

// Google OAuth callback - exchange code for tokens, verify id_token, create/find user, then redirect to frontend with token
app.get("/auth/google/callback", async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).send("Missing code");
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET)
    return res.status(500).send("Google OAuth not configured");

  try {
    const redirectUri = `http://localhost:${PORT}/auth/google/callback`;
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: String(code),
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });

    const tokenJson = await tokenRes.json();
    if (!tokenJson.id_token) {
      console.error("No id_token from Google:", tokenJson);
      return res.status(400).send("Failed to get id_token");
    }

    // Validate id_token with Google's tokeninfo endpoint
    const infoRes = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${tokenJson.id_token}`,
    );
    const info = await infoRes.json();
    if (!info || !info.sub) {
      console.error("Invalid id_token info:", info);
      return res.status(400).send("Invalid id_token");
    }

    const googleId = info.sub;
    const email = info.email;
    const name = info.name || info.email || "Google User";

    // find or create user
    let user = await getUserByGoogleId(googleId);
    if (!user) {
      // try find by email first
      user = await getUserByEmail(email);
    }
    if (!user) {
      user = await createUser({ name, email, google_id: googleId });
    }

    const token = createToken(user);
    const target = `${FRONTEND_ORIGIN}/?token=${encodeURIComponent(token)}`;
    res.redirect(target);
  } catch (error) {
    console.error("Google OAuth callback failed:", error);
    res.status(500).send("Google OAuth failed");
  }
});

app.get("/api/auth/me", authenticate, async (req, res) => {
  res.json({ user: req.user });
});

app.get("/api/villa-configs", async (req, res) => {
  try {
    const configs = await getAllVillaConfigs();
    for (const [villaId, config] of Object.entries(configs)) {
      const configSize = JSON.stringify(config).length;
      const hasImage = !!config.image;
      const galleryCount = (config.gallery || []).length;
      console.log(
        `[GET villa-configs] villaId=${villaId} ` +
        `configSize=${(configSize / 1024 / 1024).toFixed(2)}MB ` +
        `hasImage=${hasImage} gallery=${galleryCount}`
      );
    }
    res.json(configs);
  } catch (error) {
    console.error("[GET villa-configs] FAILED:", error.message);
    res.status(500).json({ error: "Failed to fetch villa configs" });
  }
});

app.put("/api/villa-configs", async (req, res) => {
  const { configs } = req.body;
  if (!configs || typeof configs !== "object") {
    return res.status(400).json({ error: "Invalid config payload" });
  }

  try {
    for (const [villaId, config] of Object.entries(configs)) {
      const configSize = JSON.stringify(config).length;
      const hasImage = !!config.image;
      const galleryCount = (config.gallery || []).length;
      const spacePhotoCount = (config.spaceSections || []).reduce(
        (sum, s) => sum + (s.photos || []).length, 0
      );
      console.log(
        `[PUT villa-configs] villaId=${villaId} ` +
        `configSize=${(configSize / 1024 / 1024).toFixed(2)}MB ` +
        `hasImage=${hasImage} gallery=${galleryCount} spacePhotos=${spacePhotoCount}`
      );
    }

    await upsertVillaConfigs(configs);
    console.log("[PUT villa-configs] SUCCESS");
    res.json({ success: true });
  } catch (error) {
    console.error("[PUT villa-configs] FAILED:", error.message);
    res.status(500).json({ error: "Failed to save villa configs" });
  }
});

app.get("/api/properties", async (req, res) => {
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

app.get("/api/properties/:villaId/photos", async (req, res) => {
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

app.post("/api/properties/:villaId/photos", async (req, res) => {
  try {
    const property = await getPropertyByVillaId(req.params.villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    const { image_url, is_cover, section_id } = req.body;
    if (!image_url) {
      return res.status(400).json({ error: "image_url is required" });
    }
    const photo = await addPropertyPhoto({
      propertyId: property.id,
      sectionId: section_id || null,
      imageUrl: image_url,
      isCover: is_cover || false,
    });
    res.status(201).json(photo);
  } catch (error) {
    console.error("[POST /api/properties/:villaId/photos] FAILED:", error.message);
    res.status(500).json({ error: "Failed to add photo" });
  }
});

app.delete("/api/properties/:villaId/photos/:photoId", async (req, res) => {
  try {
    const photo = await deletePropertyPhoto(parseInt(req.params.photoId));
    if (!photo) {
      return res.status(404).json({ error: "Photo not found" });
    }
    res.json({ success: true, photo });
  } catch (error) {
    console.error("[DELETE /api/properties/:villaId/photos/:photoId] FAILED:", error.message);
    res.status(500).json({ error: "Failed to delete photo" });
  }
});

app.put("/api/properties/:villaId/photos/reorder", async (req, res) => {
  try {
    const { photo_ids } = req.body;
    if (!Array.isArray(photo_ids)) {
      return res.status(400).json({ error: "photo_ids array is required" });
    }
    await reorderPropertyPhotos(photo_ids);
    res.json({ success: true });
  } catch (error) {
    console.error("[PUT /api/properties/:villaId/photos/reorder] FAILED:", error.message);
    res.status(500).json({ error: "Failed to reorder photos" });
  }
});

app.get("/api/properties/:villaId/sections", async (req, res) => {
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

app.post("/api/properties/:villaId/sections", async (req, res) => {
  try {
    const property = await getPropertyByVillaId(req.params.villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    const { section_key, section_name } = req.body;
    if (!section_key || !section_name) {
      return res.status(400).json({ error: "section_key and section_name are required" });
    }
    const section = await createPropertySection({
      propertyId: property.id,
      sectionKey: section_key,
      sectionName: section_name,
    });
    res.status(201).json(section);
  } catch (error) {
    console.error("[POST /api/properties/:villaId/sections] FAILED:", error.message);
    res.status(500).json({ error: "Failed to create section" });
  }
});

app.delete("/api/properties/:villaId/sections/:sectionId", async (req, res) => {
  try {
    const section = await deletePropertySection(parseInt(req.params.sectionId));
    if (!section) {
      return res.status(404).json({ error: "Section not found" });
    }
    res.json({ success: true, section });
  } catch (error) {
    console.error("[DELETE /api/properties/:villaId/sections/:sectionId] FAILED:", error.message);
    res.status(500).json({ error: "Failed to delete section" });
  }
});

app.post("/api/properties/:villaId/sections/:sectionId/photos", async (req, res) => {
  try {
    const property = await getPropertyByVillaId(req.params.villaId);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    const { image_url } = req.body;
    if (!image_url) {
      return res.status(400).json({ error: "image_url is required" });
    }
    const photo = await addSectionPhoto({
      propertyId: property.id,
      sectionId: parseInt(req.params.sectionId),
      imageUrl: image_url,
    });
    res.status(201).json(photo);
  } catch (error) {
    console.error("[POST /api/properties/:villaId/sections/:sectionId/photos] FAILED:", error.message);
    res.status(500).json({ error: "Failed to add section photo" });
  }
});

app.delete("/api/properties/:villaId/sections/:sectionId/photos/:photoId", async (req, res) => {
  try {
    const photo = await deleteSectionPhoto(parseInt(req.params.photoId));
    if (!photo) {
      return res.status(404).json({ error: "Photo not found" });
    }
    res.json({ success: true, photo });
  } catch (error) {
    console.error("[DELETE .../photos/:photoId] FAILED:", error.message);
    res.status(500).json({ error: "Failed to delete section photo" });
  }
});

app.post("/api/admin/migrate", async (req, res) => {
  try {
    const result = await migrateVillaConfigsToNewTables();
    res.json(result);
  } catch (error) {
    console.error("[POST /api/admin/migrate] FAILED:", error.message);
    res.status(500).json({ error: "Migration failed" });
  }
});

app.get("/api/bookings/me", authenticate, async (req, res) => {
  try {
    const bookings = await getBookingsByUserId(req.user.id);
    res.json({ bookings });
  } catch (error) {
    console.error("Failed to fetch user bookings:", error);
    res.status(500).json({ error: "Failed to fetch bookings" });
  }
});

app.get("/api/bookings", authenticate, async (req, res) => {
  if (!["host", "admin"].includes(req.user.role)) {
    return res.status(403).json({ error: "Host access required" });
  }

  try {
    const bookings = await getAllBookings();
    res.json({ bookings });
  } catch (error) {
    console.error("Failed to fetch all bookings:", error);
    res.status(500).json({ error: "Failed to fetch bookings" });
  }
});

app.get("/api/blocked-dates", authenticate, async (req, res) => {
  if (!["host", "admin"].includes(req.user.role)) {
    return res.status(403).json({ error: "Host access required" });
  }

  try {
    const blockedDates = await getAllBlockedDates();
    res.json({ blockedDates });
  } catch (error) {
    console.error("Failed to fetch blocked dates:", error);
    res.status(500).json({ error: "Failed to fetch blocked dates" });
  }
});

app.post("/api/blocked-dates", authenticate, async (req, res) => {
  if (!["host", "admin"].includes(req.user.role)) {
    return res.status(403).json({ error: "Host access required" });
  }

  const { villaId, date } = req.body;
  if (!villaId || !date) {
    return res.status(400).json({ error: "Missing villaId or date" });
  }

  try {
    await toggleBlockedDate(villaId, date);
    const blockedDates = await getAllBlockedDates();
    res.json({ blockedDates });
  } catch (error) {
    console.error("Failed to toggle blocked date:", error);
    res.status(500).json({ error: "Failed to update blocked dates" });
  }
});

app.get("/api/properties/:villaId/pricing", async (req, res) => {
  try {
    const pricing = await getDatePricingByVillaId(req.params.villaId);
    res.json(pricing);
  } catch (error) {
    console.error("Failed to fetch pricing:", error);
    res.status(500).json({ error: "Failed to fetch pricing" });
  }
});

app.post("/api/properties/:villaId/pricing", authenticate, async (req, res) => {
  if (!["host", "admin"].includes(req.user.role)) {
    return res.status(403).json({ error: "Host access required" });
  }
  const { startDate, endDate, pricePerNight, label } = req.body;
  if (!startDate || !endDate || !pricePerNight) {
    return res.status(400).json({ error: "Missing startDate, endDate, or pricePerNight" });
  }
  try {
    const entry = await upsertDatePricing({
      villaId: req.params.villaId,
      startDate,
      endDate,
      pricePerNight: Number(pricePerNight),
      label,
    });
    res.status(201).json(entry);
  } catch (error) {
    console.error("Failed to create pricing:", error);
    res.status(500).json({ error: "Failed to create pricing" });
  }
});

app.delete("/api/properties/:villaId/pricing/:pricingId", authenticate, async (req, res) => {
  if (!["host", "admin"].includes(req.user.role)) {
    return res.status(403).json({ error: "Host access required" });
  }
  try {
    const deleted = await deleteDatePricing(parseInt(req.params.pricingId));
    if (!deleted) return res.status(404).json({ error: "Pricing entry not found" });
    res.json({ success: true });
  } catch (error) {
    console.error("Failed to delete pricing:", error);
    res.status(500).json({ error: "Failed to delete pricing" });
  }
});

app.post("/api/bookings", authenticate, async (req, res) => {
  const {
    villaId,
    checkInDate,
    checkOutDate,
    guests,
    pricePerNight,
    totalAmount,
  } = req.body;

  if (
    !villaId ||
    !checkInDate ||
    !checkOutDate ||
    !guests ||
    !pricePerNight ||
    !totalAmount
  ) {
    return res.status(400).json({ error: "Missing booking information" });
  }

  try {
    const conflict = await isBookingConflict(
      villaId,
      checkInDate,
      checkOutDate,
    );
    if (conflict) {
      return res
        .status(409)
        .json({ error: "Selected dates are no longer available" });
    }

    const checkIn = new Date(checkInDate);
    const checkOut = new Date(checkOutDate);
    const nights = Math.max(
      1,
      Math.ceil(
        (checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60 * 24),
      ),
    );

    const booking = await createBooking({
      villaId,
      guestId: req.user.id,
      checkInDate,
      checkOutDate,
      guests,
      nights,
      pricePerNight,
      totalAmount,
    });

    res.status(201).json({ booking });
  } catch (error) {
    console.error("Failed to create booking:", error);
    res.status(500).json({ error: "Failed to create booking" });
  }
});

// Create a Stripe Checkout Session for a booking (requires authentication)
app.post(
  "/api/payments/create-checkout-session",
  authenticate,
  async (req, res) => {
    if (!stripe)
      return res.status(500).json({ error: "Stripe not configured" });
    const {
      villaId,
      checkInDate,
      checkOutDate,
      guests,
      nights,
      pricePerNight,
      totalAmount,
      currency,
    } = req.body;
    if (!villaId || !checkInDate || !checkOutDate || !totalAmount) {
      return res.status(400).json({ error: "Missing booking/payment fields" });
    }

    try {
      // Create booking record pending payment
      const booking = await createBooking({
        villaId,
        guestId: req.user.id,
        checkInDate,
        checkOutDate,
        guests,
        nights: nights || 1,
        pricePerNight: pricePerNight || totalAmount / Math.max(1, nights || 1),
        totalAmount,
      });

      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        mode: "payment",
        line_items: [
          {
            price_data: {
              currency: (currency || "usd").toLowerCase(),
              product_data: { name: `Booking ${booking.booking_number}` },
              unit_amount: Math.round(Number(totalAmount) * 100),
            },
            quantity: 1,
          },
        ],
        success_url: `${FRONTEND_ORIGIN}/payment-success?bookingId=${booking.id}`,
        cancel_url: `${FRONTEND_ORIGIN}/payment-cancel?bookingId=${booking.id}`,
        metadata: { booking_id: String(booking.id) },
      });

      // create payment record referencing session
      await createPayment({
        bookingId: booking.id,
        provider: "stripe",
        provider_reference: session.id,
        amount: totalAmount,
        currency: currency || "USD",
        status: "pending",
      });

      res.json({ url: session.url });
    } catch (error) {
      console.error("Failed to create checkout session:", error);
      res.status(500).json({ error: "Failed to create checkout session" });
    }
  },
);

// Create a Stripe PaymentIntent for in-page payment (requires authentication)
app.post(
  "/api/payments/create-payment-intent",
  authenticate,
  async (req, res) => {
    if (!stripe)
      return res.status(500).json({ error: "Stripe not configured" });
    const {
      villaId,
      checkInDate,
      checkOutDate,
      guests,
      nights,
      pricePerNight,
      totalAmount,
      currency,
    } = req.body;
    if (!villaId || !checkInDate || !checkOutDate || !totalAmount) {
      return res.status(400).json({ error: "Missing booking/payment fields" });
    }

    try {
      // Create booking record pending payment
      const booking = await createBooking({
        villaId,
        guestId: req.user.id,
        checkInDate,
        checkOutDate,
        guests,
        nights: nights || 1,
        pricePerNight: pricePerNight || totalAmount / Math.max(1, nights || 1),
        totalAmount,
      });

      const paymentIntent = await stripe.paymentIntents.create({
        amount: Math.round(Number(totalAmount) * 100),
        currency: (currency || "usd").toLowerCase(),
        automatic_payment_methods: { enabled: true },
        metadata: { booking_id: String(booking.id) },
      });

      // create payment record referencing PaymentIntent
      await createPayment({
        bookingId: booking.id,
        provider: "stripe",
        provider_reference: paymentIntent.id,
        amount: totalAmount,
        currency: currency || "USD",
        status: "pending",
      });

      res.json({
        clientSecret: paymentIntent.client_secret,
        bookingId: booking.id,
      });
    } catch (error) {
      console.error("Failed to create payment intent:", error);
      res.status(500).json({ error: "Failed to create payment intent" });
    }
  },
);

// Stripe webhook endpoint
app.post(
  "/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    if (!stripe) return res.status(200).send("Stripe not configured");
    const sig = req.headers["stripe-signature"];
    let event;
    try {
      if (STRIPE_WEBHOOK_SECRET) {
        event = stripe.webhooks.constructEvent(
          req.body,
          sig,
          STRIPE_WEBHOOK_SECRET,
        );
      } else {
        event = req.body;
      }
    } catch (err) {
      console.error("Webhook signature verification failed.", err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
      if (
        event.type === "checkout.session.completed" ||
        event.type === "payment_intent.succeeded"
      ) {
        const obj = event.data.object;
        const providerRef = obj.id;
        const payment = await getPaymentByProviderReference(providerRef);

        if (payment) {
          await updatePaymentStatus(payment.id, "succeeded");
          if (payment.booking_id) {
            await markBookingPaid(payment.booking_id);
          }
        } else {
          const bookingId = obj.metadata?.booking_id;
          if (bookingId) {
            await createPayment({
              bookingId,
              provider: "stripe",
              provider_reference: providerRef,
              amount: ((obj.amount_total || obj.amount) || 0) / 100,
              status: "succeeded",
            });
            await markBookingPaid(bookingId);
          } else {
            console.log(
              "Stripe webhook completed without booking metadata; skipping booking update.",
            );
          }
        }
      }
    } catch (err) {
      console.error("Webhook handling error:", err);
    }

    res.json({ received: true });
  },
);

app.post("/api/bookings/:id/cancel", authenticate, async (req, res) => {
  const bookingId = parseInt(req.params.id, 10);
  if (!bookingId) {
    return res.status(400).json({ error: "Invalid booking id" });
  }

  try {
    const booking = await cancelBooking(bookingId, req.user.id);
    if (!booking) {
      return res
        .status(404)
        .json({ error: "Booking not found or cannot be cancelled" });
    }
    res.json({ booking });
  } catch (error) {
    console.error("Failed to cancel booking:", error);
    res.status(500).json({ error: "Failed to cancel booking" });
  }
});

app.get("/api/properties/:villaId/availability", async (req, res) => {
  const { villaId } = req.params;
  const { checkInDate, checkOutDate } = req.query;

  if (!villaId || !checkInDate || !checkOutDate) {
    return res.status(400).json({ error: "Missing availability query" });
  }

  try {
    const conflict = await isBookingConflict(
      villaId,
      checkInDate,
      checkOutDate,
    );
    res.json({ available: !conflict });
  } catch (error) {
    console.error("Availability check failed:", error);
    res.status(500).json({ error: "Failed to check availability" });
  }
});

app.use((err, req, res, _next) => {
  console.error("Unhandled error:", err);
  res.status(500).json({ error: err.message || "Internal server error" });
});

app.listen(PORT, async () => {
  try {
    await createTables();
    await createPropertyTables();
    await migrateVillaConfigsToNewTables();
    console.log(`Server listening on http://localhost:${PORT}`);
  } catch (error) {
    console.error("Failed to initialize database:", error);
    process.exit(1);
  }
});
