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
  return express.json({ limit: "25mb" })(req, res, next);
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
    res.json(configs);
  } catch (error) {
    console.error("Failed to fetch villa configs:", error);
    res.status(500).json({ error: "Failed to fetch villa configs" });
  }
});

app.put("/api/villa-configs", async (req, res) => {
  const { configs } = req.body;
  if (!configs || typeof configs !== "object") {
    return res.status(400).json({ error: "Invalid config payload" });
  }

  try {
    await upsertVillaConfigs(configs);
    res.json({ success: true });
  } catch (error) {
    console.error("Failed to save villa configs:", error);
    res.status(500).json({ error: "Failed to save villa configs" });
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
      if (event.type === "checkout.session.completed") {
        const session = event.data.object;
        const providerRef = session.id;
        const payment = await getPaymentByProviderReference(providerRef);

        if (payment) {
          await updatePaymentStatus(payment.id, "succeeded");
          if (payment.booking_id) {
            await markBookingPaid(payment.booking_id);
          }
        } else {
          const bookingId = session.metadata?.booking_id;
          if (bookingId) {
            await createPayment({
              bookingId,
              provider: "stripe",
              provider_reference: providerRef,
              amount: (session.amount_total || 0) / 100,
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

app.listen(PORT, async () => {
  try {
    await createTables();
    console.log(`Server listening on http://localhost:${PORT}`);
  } catch (error) {
    console.error("Failed to initialize database:", error);
    process.exit(1);
  }
});
