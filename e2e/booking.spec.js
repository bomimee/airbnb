// A guest's whole way through the site (PLAN P6-5): search for dates, book a
// villa, pay (PayPal's window stood in for), look the booking up, cancel it
// for a full refund, and find the dates free again. playwright.config.js runs
// it against `dev-local --e2e`: a fresh database with the seeded guest and
// villas, payments taken by the in-memory PayPal stand-in.
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { addDays, firstOfMonth, todayInVillaTz } from "../lib/dates.js";
import { approxText } from "../lib/currency.js";
import { FAKE_RATES } from "../lib/exchangeRates/fake.js";

// The guest scripts/harness/dev-local.mjs seeds.
const GUEST = { name: "Local Guest", email: "guest@local.test", password: "localdev123" };
const HOST = { email: "host@local.test", password: "localdev123" };
const VILLA = "Sunrise Villa";
const PAYPAL_SDK = readFileSync(new URL("./support/paypal-sdk-stand-in.js", import.meta.url), "utf8");

// "$1,234.50" → 1234.5. The pages word amounts their own way ($410, $410.00),
// so amounts are compared as numbers.
const dollars = (text) => {
  const match = /\$([\d,]+(?:\.\d+)?)/.exec(text);
  if (!match) throw new Error(`no dollar amount in "${text}"`);
  return Number(match[1].replace(/,/g, ""));
};

const villaCard = (page) => page.locator(".card").filter({ has: page.getByRole("heading", { name: VILLA, exact: true }) });

const searchForm = (page) => page.locator("form").filter({ has: page.getByRole("button", { name: "Check", exact: true }) });

// The home page's search. "Check" waits for the villa list (#133), and so
// does the click.
const searchFor = async (page, checkIn, checkOut) => {
  const form = searchForm(page);
  await form.locator('input[type="date"]').nth(0).fill(checkIn);
  await form.locator('input[type="date"]').nth(1).fill(checkOut);
  await form.getByRole("button", { name: "Check", exact: true }).click();
};

// Holds the stay at the villa as the seeded guest and says who is coming:
// the checkout then shows PayPal.
const holdWithDetails = async (page, checkIn, checkOut, leadGuestName) => {
  await page.goto("/");
  await searchFor(page, checkIn, checkOut);
  await expect(villaCard(page).getByText("Available for your dates")).toBeVisible();
  await villaCard(page).getByRole("button", { name: "Book Now" }).click();
  await page.getByRole("button", { name: "Sign In to Book" }).click();
  const signIn = page.locator("form").filter({ has: page.getByLabel("Password", { exact: true }) });
  await signIn.getByLabel("Email", { exact: true }).fill(GUEST.email);
  await signIn.getByLabel("Password", { exact: true }).fill(GUEST.password);
  await signIn.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(signIn).toBeHidden();
  await page.getByRole("button", { name: "Proceed to Payment" }).click();
  await expect(page).toHaveURL(/\/checkout\/\d+$/);
  await page.getByLabel("Lead guest's full name").fill(leadGuestName);
  await page.getByLabel("Phone / WhatsApp").fill("+62 812 3456 7890");
  await page.getByLabel("Nationality").selectOption("ID");
  await page.getByRole("button", { name: "Continue to payment" }).click();
};

// The checkout's capture calls, answered here instead of by the server. The
// API is another origin, so each answer carries its CORS header. Playwright
// answers the preflight itself; one that comes here goes on to the server.
const CAPTURE = "**/api/bookings/*/paypal-capture";
const answerCapture = (page, answer) =>
  page.route(CAPTURE, async (route) => {
    if (route.request().method() === "OPTIONS") return route.continue();
    return answer(route);
  });
// An answer as the server sends one.
const reply = (route, status, body) =>
  route.fulfill({
    status,
    headers: { "access-control-allow-origin": route.request().headers().origin },
    contentType: "application/json",
    body: JSON.stringify(body),
  });
// The server's answer when PayPal did not answer (the capture is not sent).
const NO_ANSWER = { error: "We could not get an answer from PayPal.", code: "PAYMENT_PROVIDER_ERROR" };
// The server's answer while PayPal is still processing a capture, with the
// hold as the server shows it.
const STILL_PROCESSING = "PayPal is still processing this payment. Your booking is confirmed as soon as it completes.";
const answerProcessing = async (page, route) => {
  const bookingUrl = route.request().url().replace(/\/paypal-capture$/, "");
  const held = await page.request.get(bookingUrl, { headers: { authorization: route.request().headers().authorization } });
  return reply(route, 202, { message: STILL_PROCESSING, booking: (await held.json()).booking });
};

// The "Total (USD)" line of the booking calendar's and the checkout's summary.
const summaryTotal = async (page) => {
  const row = page.locator(".justify-between").filter({ has: page.getByText("Total (USD)", { exact: true }) });
  return dollars(await row.locator("span").last().innerText());
};

test.beforeEach(async ({ page }) => {
  // Nothing leaves this computer: PayPal's script is the stand-in, and other
  // sites (Google Fonts) are not reached.
  await page.route(
    (url) => !["localhost", "127.0.0.1"].includes(url.hostname),
    (route) => {
      const url = new URL(route.request().url());
      return url.origin === "https://www.paypal.com" && url.pathname === "/sdk/js"
        ? route.fulfill({ contentType: "text/javascript", body: PAYPAL_SDK })
        : route.abort();
    },
  );
});

test("a guest finds a stay, pays, looks the booking up and cancels it for a full refund", async ({ page }) => {
  // Far enough ahead for a full refund under the default policy (14 days).
  const checkIn = addDays(todayInVillaTz(), 45);
  const checkOut = addDays(checkIn, 2);
  let total = null;
  let bookingNumber = null;

  await test.step("search the dates and choose the villa", async () => {
    await page.goto("/");
    await searchFor(page, checkIn, checkOut);
    await expect(villaCard(page).getByText("Available for your dates")).toBeVisible();
    await villaCard(page).getByRole("button", { name: "Book Now" }).click();
    await expect(page).toHaveURL(/\/villas\/sunrise\/book\?/);
  });

  await test.step("sign in and hold the dates", async () => {
    await expect(page.getByText("Total (USD)", { exact: true })).toBeVisible();
    total = await summaryTotal(page);
    expect(total).toBeGreaterThan(0);

    await page.getByRole("button", { name: "Sign In to Book" }).click();
    const signIn = page.locator("form").filter({ has: page.getByLabel("Password", { exact: true }) });
    await signIn.getByLabel("Email", { exact: true }).fill(GUEST.email);
    await signIn.getByLabel("Password", { exact: true }).fill(GUEST.password);
    await signIn.getByRole("button", { name: "Sign In", exact: true }).click();
    await expect(signIn).toBeHidden();

    await page.getByRole("button", { name: "Proceed to Payment" }).click();
    await expect(page).toHaveURL(/\/checkout\/\d+$/);
    await expect(page.getByText(`${checkIn} to ${checkOut}`)).toBeVisible();
    // The hold charges what the calendar quoted.
    expect(await summaryTotal(page)).toBe(total);
  });

  await test.step("say who is coming and pay", async () => {
    await page.getByLabel("Lead guest's full name").fill("E2E Test Guest");
    await page.getByLabel("Phone / WhatsApp").fill("+62 812 3456 7890");
    await page.getByLabel("Nationality").selectOption("ID");
    await page.getByRole("button", { name: "Continue to payment" }).click();

    await page.getByRole("button", { name: "Pay with the PayPal stand-in" }).click();
    await expect(page.getByRole("heading", { name: "Booking confirmed" })).toBeVisible();
    const receipt = page.locator("p").filter({ hasText: "Booking number" });
    bookingNumber = await receipt.locator("strong").innerText();
    expect(bookingNumber).toBeTruthy();
    expect(dollars(await page.getByText(/Paid \$[\d,.]+ with PayPal/).innerText())).toBe(total);
  });

  await test.step("the booked nights are taken", async () => {
    await page.goto("/");
    await searchFor(page, checkIn, checkOut);
    await expect(villaCard(page).getByText("Not available")).toBeVisible();
    await expect(villaCard(page).getByRole("button", { name: "Dates Unavailable" })).toBeDisabled();
  });

  await test.step("look the booking up", async () => {
    await page.getByRole("button", { name: GUEST.name }).click();
    await page.getByRole("button", { name: "My Reservations" }).click();
    await expect(page).toHaveURL(/\/account$/);
    await page.getByRole("link", { name: bookingNumber }).click();

    await expect(page).toHaveURL(new RegExp(`/bookings/${bookingNumber}$`));
    await expect(page.getByText(`Booking ${bookingNumber}`, { exact: true })).toBeVisible();
    await expect(page.getByText("Confirmed", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: VILLA, exact: true })).toBeVisible();
    const nights = page.locator("div").filter({ has: page.getByText("Nights", { exact: true }) }).last();
    await expect(nights.locator("strong")).toHaveText("2");
    // What PayPal took, as the server recorded the capture.
    const payment = page.locator("div").filter({ has: page.getByText("PayPal payment") }).last();
    await expect(payment.getByText("Paid", { exact: true })).toBeVisible();
    expect(dollars(await payment.innerText())).toBe(total);
    const ifCancelled = page.getByText(/If you cancelled today: .* back/);
    expect(dollars(await ifCancelled.innerText())).toBe(total);
  });

  // On the booking's page, where the confirmation email sends the guest to
  // cancel (#130). My bookings cancels through the same dialog.
  await test.step("cancel it from its page for a full refund", async () => {
    await page.getByRole("button", { name: "Cancel Reservation" }).click();

    await expect(page.getByRole("heading", { name: "Cancel Reservation?" })).toBeVisible();
    // "Cancelled 45 days before check-in: full refund. Refund: $453"
    const refund = page.getByText(/Refund: \$/);
    expect(dollars(await refund.innerText())).toBe(total);
    await page.getByRole("button", { name: "Yes, Cancel Booking" }).click();

    const done = page.getByText(/Your reservation has been cancelled\./);
    await expect(done).toContainText("has been sent to the account you paid with");
    expect(dollars(await done.innerText())).toBe(total);
  });

  await test.step("the page shows the refund as sent", async () => {
    await expect(page).toHaveURL(new RegExp(`/bookings/${bookingNumber}$`));
    await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel Reservation" })).toHaveCount(0);
    const refundRow = page.locator("div").filter({ has: page.getByText("Refund for the cancellation") }).last();
    await expect(refundRow.getByText("Sent", { exact: true })).toBeVisible();
    expect(dollars(await refundRow.innerText())).toBe(total);
    await expect(page.getByText("Paid, then refunded", { exact: true })).toBeVisible();
  });

  await test.step("My bookings shows it cancelled", async () => {
    await page.getByRole("link", { name: "← My bookings", exact: true }).click();
    await expect(page).toHaveURL(/\/account$/);
    const card = page
      .locator("div")
      .filter({ has: page.getByRole("link", { name: bookingNumber }) })
      .filter({ has: page.getByText("Cancelled", { exact: true }) })
      .last();
    await expect(card).toBeVisible();
    await expect(card.getByRole("button", { name: "Cancel Reservation" })).toHaveCount(0);
  });

  await test.step("the dates are free again", async () => {
    await page.goto("/");
    await searchFor(page, checkIn, checkOut);
    await expect(villaCard(page).getByText("Available for your dates")).toBeVisible();
  });
});

// On a slow connection the search form is there before the villa list (#133).
// A search then was answered "Our villas sleep up to 0 guests" and the dates
// were cleared; now "Check" waits for the list. The badge shows the dates were
// kept for the villas (it is drawn only for a kept search).
test("a search started before the villa list has loaded waits for it", async ({ page }) => {
  const checkIn = addDays(todayInVillaTz(), 60);
  const checkOut = addDays(checkIn, 2);
  let releaseVillas;
  const villasHeld = new Promise((resolve) => {
    releaseVillas = resolve;
  });
  await page.route("**/api/villa-configs", async (route) => {
    await villasHeld;
    await route.continue();
  });

  await page.goto("/");
  const form = searchForm(page);
  await form.locator('input[type="date"]').nth(0).fill(checkIn);
  await form.locator('input[type="date"]').nth(1).fill(checkOut);
  const check = form.getByRole("button", { name: "Check", exact: true });
  await expect(check).toBeDisabled();

  releaseVillas();
  await check.click();
  await expect(villaCard(page).getByText("Available for your dates")).toBeVisible();
  await expect(page.getByText(/Our villas sleep up to/)).toHaveCount(0);
});

test("a search when the villa list could not load says so", async ({ page }) => {
  const checkIn = addDays(todayInVillaTz(), 60);
  await page.route("**/api/villa-configs", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "down" }) }),
  );

  await page.goto("/");
  await searchFor(page, checkIn, addDays(checkIn, 2));
  await expect(page.getByText("Could not load the villas. Please check your connection and reload the page.")).toBeVisible();
  await expect(page.getByText(/Our villas sleep up to/)).toHaveCount(0);
});

// On a phone the search form kept its four columns side by side, so the heading
// and the check-in date ran off the screen (#185). Stacked, the form is taller:
// the photo behind it has to grow with it.
test("the home page's search fits a phone's screen (#185)", async ({ page }) => {
  const hero = page.locator("section").first();
  const form = searchForm(page);
  const parts = {
    heading: hero.getByRole("heading", { level: 1 }),
    form,
    "check in": form.locator('input[type="date"]').nth(0),
    "check out": form.locator('input[type="date"]').nth(1),
    guests: form.locator("select"),
    check: form.getByRole("button", { name: "Check", exact: true }),
  };
  for (const [width, height] of [[360, 640], [390, 844], [768, 1024]]) {
    await page.setViewportSize({ width, height });
    await page.goto("/");
    await expect(parts.check).toBeEnabled();
    for (const [name, part] of Object.entries(parts)) {
      const box = await part.boundingBox();
      expect(box.x, `${name} starts on a ${width}px screen`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `${name} ends on a ${width}px screen`).toBeLessThanOrEqual(width);
    }
    const heroBox = await hero.boundingBox();
    const badgeBox = await hero.getByText("Twin Sanctuary").boundingBox();
    const formBox = await form.boundingBox();
    expect(badgeBox.y, `the text starts on the photo at ${width}px`).toBeGreaterThanOrEqual(heroBox.y);
    expect(formBox.y + formBox.height, `the form ends on the photo at ${width}px`).toBeLessThanOrEqual(heroBox.y + heroBox.height);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  const checkIn = addDays(todayInVillaTz(), 60);
  await searchFor(page, checkIn, addDays(checkIn, 2));
  await expect(villaCard(page).getByText("Available for your dates")).toBeVisible();
});

// Gives the Sunrise Villa photos (the e2e server's villas have none): a cover
// with id 1, others in no space, and spaces, given as { name: [photo ids] }.
// Cloudinary is answered here; returns the ids of the photos asked for so far.
const photoIdOf = (address) => /sentilow\/(\d+)\.jpg$/.exec(address)?.[1];
const givePhotos = async (page, { inNoSpace, inSpaces }) => {
  const photo = (id, more = {}) => ({
    id,
    image_url: `https://res.cloudinary.com/demo/image/upload/v1/sentilow/${id}.jpg`,
    is_cover: false,
    section_id: null,
    ...more,
  });
  const spaces = Object.entries(inSpaces).map(([name, ids], index) => ({
    id: 900 + index,
    section_key: name.toLowerCase(),
    section_name: name,
    photos: ids.map((id) => photo(id, { section_id: 900 + index })),
  }));
  const photos = [photo(1, { is_cover: true }), ...inNoSpace.map((id) => photo(id)), ...spaces.flatMap((space) => space.photos)];
  const asked = new Set();
  await page.route("https://res.cloudinary.com/**", (route) => {
    asked.add(photoIdOf(route.request().url()));
    return route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40"><rect width="60" height="40" fill="teal"/></svg>',
    });
  });
  await page.route("**/api/properties", async (route) => {
    const response = await route.fetch();
    const villas = await response.json();
    villas.sunrise.photos = photos;
    await route.fulfill({ response, json: villas });
  });
  await page.route("**/api/properties/sunrise/sections", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: spaces });
  });
  // The host's content editor asks for the photos on their own too.
  await page.route("**/api/properties/sunrise/photos", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ response: await route.fetch(), json: photos });
  });
  return asked;
};

// The villa page counted only the photos in no space ("+1 photos" for a villa
// with 78), and the window with all of them left the host's cover out (#186).
test("the villa page counts and shows every photo of the villa (#186)", async ({ page }) => {
  await givePhotos(page, { inNoSpace: [11, 12, 13, 14, 15, 16], inSpaces: { Pool: [21, 22, 23], Bathroom: [31, 32] } });

  for (const [width, height] of [[1280, 800], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.goto("/villas/sunrise");
    const showAll = page.getByText("Show all 12 photos", { exact: true });
    await expect(showAll).toBeVisible();
    const box = await showAll.boundingBox();
    expect(box.x + box.width, `the button fits a ${width}px screen`).toBeLessThanOrEqual(width);

    // Five are on the page above it; seven more are in the window.
    await page.getByText("+7 photos", { exact: true }).click();
    const all = page.getByRole("dialog");
    await expect(all.getByText("12 photos", { exact: true })).toBeVisible();
    const sources = await all.locator("img").evaluateAll((images) => images.map((image) => image.src));
    expect(sources.map(photoIdOf)).toEqual(["1", "11", "12", "13", "14", "15", "16", "21", "22", "23", "31", "32"]);
    await all.getByRole("button", { name: "Close photo viewer" }).click();
    await expect(all).toBeHidden();

    await showAll.click();
    await expect(all).toBeVisible();
  }
});

// Opening the villa page downloaded the photos of every space at once, about
// 11 MB for a villa with 78 (#188). Now a photo far down the page, or far down
// the window with all of them, comes when the guest gets near it.
test("the villa's photos are downloaded as the guest gets to them (#188)", async ({ page }) => {
  const spaces = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`Space ${i + 1}`, Array.from({ length: 6 }, (_, n) => 100 + i * 10 + n)]));
  const last = "235";
  for (const [width, height] of [[1280, 800], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const asked = await givePhotos(page, { inNoSpace: [11, 12, 13, 14, 15], inSpaces: spaces });
    const settled = () => page.waitForLoadState("networkidle");

    await page.goto("/villas/sunrise");
    await expect(page.getByText("Show all 90 photos", { exact: true })).toBeVisible();
    await settled();
    for (const id of ["11", "12", "13", "14", "15"]) expect([...asked], "the photos at the top").toContain(id);
    expect([...asked], `the last space's at ${width}px`).not.toContain(last);

    await page.getByText("Show all 90 photos", { exact: true }).click();
    const all = page.getByRole("dialog");
    await expect(all.getByText("90 photos", { exact: true })).toBeVisible();
    await settled();
    expect([...asked], `the last one of the window at ${width}px`).not.toContain(last);
    const lastInWindow = all.locator("img").last();
    await lastInWindow.scrollIntoViewIfNeeded();
    await expect.poll(() => lastInWindow.evaluate((image) => image.complete && image.naturalWidth)).toBe(60);
    expect([...asked]).toContain(last);

    await all.getByRole("button", { name: "Close photo viewer" }).click();
    const lastOnPage = page.getByRole("img", { name: "Space 14 6", exact: true });
    await lastOnPage.scrollIntoViewIfNeeded();
    await expect.poll(() => lastOnPage.evaluate((image) => image.complete && image.naturalWidth)).toBe(60);
    await page.unrouteAll({ behavior: "wait" });
  }
});

// The window with all the villa's photos opened inside the page's own width,
// under the site's header, with its close button in the middle (#189).
test("the window with all the villa's photos covers the screen (#189)", async ({ page }) => {
  await givePhotos(page, { inNoSpace: [11, 12, 13, 14, 15], inSpaces: { Pool: [21, 22, 23] } });
  for (const [width, height] of [[1600, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.goto("/villas/sunrise");
    await page.getByText("Show all 9 photos", { exact: true }).click();
    const all = page.getByRole("dialog");
    await expect(all.getByText("9 photos", { exact: true })).toBeVisible();
    expect(await all.boundingBox(), `at ${width}px`).toEqual({ x: 0, y: 0, width, height });
    // Over the site's header too: what is at the top of the screen is the window.
    expect(await page.evaluate(() => Boolean(document.elementFromPoint(20, 20)?.closest('[role="dialog"]')))).toBe(true);

    const count = await all.getByText("9 photos", { exact: true }).boundingBox();
    expect(count.x, `the count is on the left at ${width}px`).toBeLessThan(40);
    const close = all.getByRole("button", { name: "Close photo viewer" });
    const box = await close.boundingBox();
    expect(width - (box.x + box.width), `the close button is on the right at ${width}px`).toBeGreaterThanOrEqual(0);
    expect(width - (box.x + box.width), `the close button is on the right at ${width}px`).toBeLessThan(40);
    await close.click();
    await expect(all).toBeHidden();
    await page.unrouteAll({ behavior: "wait" });
    await givePhotos(page, { inNoSpace: [11, 12, 13, 14, 15], inSpaces: { Pool: [21, 22, 23] } });
  }
});

// Where Tab, then Shift+Tab, take the focus with a window open: round its own
// controls (and the browser's own bar, "none"), never to the page behind (#193).
const tabStaysInWindow = async (page) => {
  for (const key of ["Tab", "Shift+Tab"]) {
    const stops = [];
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press(key);
      stops.push(
        await page.evaluate(() => {
          const at = document.activeElement;
          if (!at || at === document.body) return "none";
          const dialog = at.closest('[role="dialog"]');
          return dialog ? `window ${[...dialog.querySelectorAll("*")].indexOf(at)}` : `page ${at.outerHTML.slice(0, 120)}`;
        }),
      );
    }
    expect(stops.filter((stop) => stop.startsWith("page")), `${key} leaves the window`).toEqual([]);
    expect(stops.some((stop) => stop.startsWith("window")), `${key} reaches the window's controls`).toBe(true);
    // All the way round: back at the first stop after another one.
    expect(stops.lastIndexOf(stops[0]), `${key} comes round: ${stops}`).toBeGreaterThan(stops.findIndex((stop) => stop !== stops[0]));
  }
};

// A window closed only by its button; with the keyboard, the focus stayed on
// the page behind it (#192), or went back there with Tab (#193).
test("Tab stays in the villa's photos and the sign-in window, and Escape closes them (#192, #193)", async ({ page }) => {
  await givePhotos(page, { inNoSpace: [11, 12, 13, 14, 15], inSpaces: { Pool: [21, 22, 23] } });
  await page.goto("/villas/sunrise");
  const open = page.getByRole("button", { name: "Open Sunrise Villa photos" });
  // Not open.focus(): the page would glide to the button (scroll-behavior), and
  // on a slow computer still be moving when its place is read below.
  await open.evaluate((button) => button.focus({ preventScroll: true }));
  await page.keyboard.press("Enter");
  const all = page.getByRole("dialog", { name: "Sunrise Villa photos" });
  await expect(all.getByText("9 photos", { exact: true })).toBeVisible();
  // The keyboard scrolls the photos, not the page behind them.
  const behind = await page.evaluate(() => window.scrollY);
  await page.keyboard.press("PageDown");
  await expect.poll(() => all.locator(".villa-photo-modal-content").evaluate((photos) => photos.scrollTop)).toBeGreaterThan(100);
  expect(await page.evaluate(() => window.scrollY)).toBe(behind);
  await tabStaysInWindow(page);
  await page.keyboard.press("Escape");
  await expect(all).toBeHidden();
  await expect(open).toBeFocused();

  const signInButton = page.getByRole("button", { name: "Sign In", exact: true }).first();
  await signInButton.click();
  const signIn = page.getByRole("dialog", { name: "Sign in or create an account" });
  await signIn.getByLabel("Email", { exact: true }).fill(GUEST.email);
  await tabStaysInWindow(page);
  await page.keyboard.press("Escape");
  await expect(signIn).toBeHidden();
  await expect(signInButton).toBeFocused();
});

// A new account's window stays open to say so while the page behind it gains
// a bar with a button (EmailConfirmBanner).
test("Tab stays in the sign-in window when the page behind it changes (#193)", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Sign In", exact: true }).first().click();
  const signIn = page.getByRole("dialog", { name: "Sign in or create an account" });
  await signIn.getByRole("button", { name: "Create an account" }).click();
  await signIn.getByLabel("Name", { exact: true }).fill("E2E New Guest");
  await signIn.getByLabel("Email", { exact: true }).fill(`tab-${Date.now()}@example.test`);
  await signIn.getByLabel("Password", { exact: true }).fill(GUEST.password);
  await signIn.getByRole("button", { name: "Register" }).click();
  const registered = page.getByRole("dialog", { name: "Confirm your email" });
  await expect(registered).toBeVisible();
  const sendLink = page.locator('[role="status"] button');
  await expect(sendLink).toBeVisible();
  await tabStaysInWindow(page);

  // Closed, the page can be used again.
  await registered.getByRole("button", { name: "OK" }).click();
  await expect(registered).toBeHidden();
  await sendLink.focus();
  await expect(sendLink).toBeFocused();
});

test("Tab stays in the host's price, season and cancel windows, and Escape closes them (#192, #193)", async ({ page }) => {
  // One confirmed booking, and what cancelling it would refund.
  await page.route("**/api/bookings", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const booking = {
      id: 901,
      booking_number: "BK-ESCAPE",
      villa_id: "sunrise",
      check_in_date: "2027-03-10",
      check_out_date: "2027-03-12",
      guests: 2,
      total_amount: "300.00",
      guest_email: "guest901@example.test",
      guest_details: null,
      booking_status: "confirmed",
      hold_lapsed: false,
    };
    return route.fulfill({ response: await route.fetch(), json: { bookings: [booking] } });
  });
  await page.route("**/api/bookings/901/cancellation-preview", (route) =>
    reply(route, 200, { canCancel: true, refundAmount: 0, alreadyRefunded: 0, policyRefund: null, reason: "" }),
  );
  const cancelled = [];
  page.on("request", (request) => {
    if (/\/api\/bookings\/901\/cancel$/.test(request.url())) cancelled.push(request.method());
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Sign In", exact: true }).first().click();
  const signIn = page.locator("form").filter({ has: page.getByLabel("Password", { exact: true }) });
  await signIn.getByLabel("Email", { exact: true }).fill(HOST.email);
  await signIn.getByLabel("Password", { exact: true }).fill(HOST.password);
  await signIn.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(signIn).toBeHidden();

  await page.goto("/host/content");
  const addSeason = page.getByRole("button", { name: "시즌 추가" });
  await addSeason.click();
  const season = page.getByRole("dialog", { name: "시즌 추가" });
  await season.getByLabel("이름").fill("성수기");
  // Escape while a Korean letter is being composed is not for the window.
  await season.getByLabel("이름").evaluate((input) =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing: true })),
  );
  await expect(season).toBeVisible();
  await tabStaysInWindow(page);
  await page.keyboard.press("Escape");
  await expect(season).toBeHidden();
  await expect(addSeason).toBeFocused();

  // A day in the middle of next month.
  await page.getByRole("button", { name: "다음 달" }).click();
  await page.locator(`button[title^="${addDays(firstOfMonth(todayInVillaTz()), 45)} · "]`).click();
  const setPrice = page.getByRole("button", { name: "가격 설정 (1일)" });
  await setPrice.click();
  const price = page.getByRole("dialog", { name: "가격 설정" });
  await price.getByPlaceholder("예: 250").fill("250");
  await tabStaysInWindow(page);
  await page.keyboard.press("Escape");
  await expect(price).toBeHidden();
  await expect(setPrice).toBeFocused();

  await page.goto("/host");
  const cancel = page.getByRole("button", { name: "Cancel Booking" });
  await cancel.click();
  const asked = page.getByRole("dialog", { name: "예약 BK-ESCAPE 취소" });
  await expect(asked).toBeVisible();
  await tabStaysInWindow(page);
  await page.keyboard.press("Escape");
  await expect(asked).toBeHidden();
  await expect(cancel).toBeFocused();
  expect(cancelled).toEqual([]);
});

// On a phone the bar's menu opens with a button that is only an icon: a screen
// reader had no name for it, nor whether the menu was open (#194).
test("the phone menu's button has a name and says whether the menu is open (#194)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const villas = page.getByRole("navigation").getByRole("button", { name: "Villas", exact: true });
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expect(villas).toBeHidden();
  await menu.click();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await expect(villas).toBeVisible();
  await menu.click();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expect(villas).toBeHidden();
  // An entry chosen closes the menu too.
  await menu.click();
  await villas.click();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
});

// The buttons on the page that a screen reader has no words for: no name, or a
// bare sign (#195).
const wordlessButtons = (page) => page.getByRole("button", { name: /^[^\p{L}\p{N}]*$/u });

test("the booking page's month and guest buttons have names (#195)", async ({ page }) => {
  await page.goto("/villas/sunrise/book");
  const month = page.locator("strong").filter({ hasText: /^[A-Z][a-z]+ \d{4}$/ });
  const opened = await month.innerText();
  const next = page.getByRole("button", { name: "Next month", exact: true });
  await expect(next).toBeVisible();
  await next.click();
  await expect(month).not.toHaveText(opened);
  await page.getByRole("button", { name: "Previous month", exact: true }).click();
  await expect(month).toHaveText(opened);

  const more = page.getByRole("button", { name: "More guests", exact: true });
  const fewer = page.getByRole("button", { name: "Fewer guests", exact: true });
  const count = fewer.locator("xpath=following-sibling::strong");
  await expect(page.getByText(/^This villa sleeps up to \d+ guests\.$/)).toBeVisible();
  const before = Number(await count.innerText());
  await more.click();
  await expect(count).toHaveText(String(before + 1));
  await fewer.click();
  await expect(count).toHaveText(String(before));
  await expect(wordlessButtons(page)).toHaveCount(0);
});

// A day was only its number, with the days of the months around it on screen
// too, and nothing said which were picked (#196).
test("the booking calendar's days say their date and what they are picked for (#196)", async ({ page }) => {
  const nameOf = (date) =>
    new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(
      new Date(`${date}T00:00:00Z`),
    );
  const day = (date, picked = "") => page.getByRole("button", { name: `${nameOf(date)}${picked}`, exact: true });
  const checkIn = addDays(firstOfMonth(todayInVillaTz(), 7), 9);
  const checkOut = addDays(checkIn, 2);

  await page.goto(`/villas/sunrise/book?checkIn=${checkIn}&guests=2`);
  await expect(day(checkIn, ", your check-in")).toBeVisible();
  // The six weeks on screen, each day with a name of its own.
  const names = await page.locator(".calendar-day-btn").evaluateAll((days) => days.map((button) => button.getAttribute("aria-label")));
  expect(names).toHaveLength(42);
  expect(new Set(names).size).toBe(42);

  await day(checkOut).click();
  await expect(day(checkOut, ", your check-out")).toBeVisible();
  await expect(day(addDays(checkIn, 1), ", during your stay")).toBeVisible();
  await expect(day(addDays(checkOut, 1))).toBeVisible();

  // The month and the number of guests are read out when they change.
  const spoken = page.locator('[aria-live="polite"]');
  const nextMonth = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year: "numeric" }).format(
    new Date(`${firstOfMonth(checkIn, 1)}T00:00:00Z`),
  );
  await page.getByRole("button", { name: "Next month", exact: true }).click();
  await expect(spoken.filter({ hasText: nextMonth })).toHaveCount(1);
  await page.getByRole("button", { name: "More guests", exact: true }).click();
  await expect(spoken.filter({ hasText: /^3$/ })).toHaveCount(1);
});

test("the content editor's icon buttons have names (#195)", async ({ page }) => {
  await givePhotos(page, { inNoSpace: [11, 12], inSpaces: { Pool: [21], Garden: [31, 32] } });
  await page.goto("/");
  await page.getByRole("button", { name: "Sign In", exact: true }).first().click();
  const signIn = page.getByRole("dialog", { name: "Sign in or create an account" });
  await signIn.getByLabel("Email", { exact: true }).fill(HOST.email);
  await signIn.getByLabel("Password", { exact: true }).fill(HOST.password);
  await signIn.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(signIn).toBeHidden();
  await page.goto("/host/content");

  // Each says what it is for: one of several alike says which.
  for (const name of [
    "공간 추가",
    "Pool 위로 이동",
    "Pool 아래로 이동",
    "Garden 위로 이동",
    "Garden 아래로 이동",
    "Pool 사진 1 삭제",
    "Garden 사진 1 삭제",
    "Garden 사진 2 삭제",
    "사진 1 삭제",
    "사진 2 삭제",
  ]) {
    await expect(page.getByRole("button", { name, exact: true }), name).toHaveCount(1);
  }
  // An amenity put in the list and taken out again (nothing is saved).
  await page.getByPlaceholder("편의시설 추가...").fill("E2E Sauna");
  await page.getByRole("button", { name: "편의시설 추가", exact: true }).click();
  const remove = page.getByRole("button", { name: "E2E Sauna 삭제", exact: true });
  await expect(remove).toHaveCount(1);
  await expect(wordlessButtons(page)).toHaveCount(0);
  await remove.click();
  await expect(remove).toHaveCount(0);
});

// The footer's phone number and Instagram and Facebook links come from the
// host's settings (#128): none until the host gives them, then on every page,
// and none again once emptied.
test("the host gives the footer's phone number and social pages", async ({ page }) => {
  const footer = page.locator("footer");
  const phoneLink = footer.locator('a[href^="tel:"]');
  const instagram = footer.getByRole("link", { name: "Instagram" });
  const facebook = footer.getByRole("link", { name: "Facebook" });

  // The settings as the server gives them (not the footer's fallback when
  // they cannot be loaded, which has no phone number or links either).
  const settingsLoaded = page.waitForResponse((res) => res.url().endsWith("/api/site-settings") && res.request().method() === "GET");
  await page.goto("/");
  expect((await settingsLoaded).ok()).toBe(true);
  await expect(footer.getByText("contact@sentilowbali.com")).toBeVisible();
  await expect(phoneLink).toHaveCount(0);
  await expect(instagram).toHaveCount(0);
  await expect(facebook).toHaveCount(0);

  await page.getByRole("button", { name: "Sign In", exact: true }).first().click();
  const signIn = page.locator("form").filter({ has: page.getByLabel("Password", { exact: true }) });
  await signIn.getByLabel("Email", { exact: true }).fill(HOST.email);
  await signIn.getByLabel("Password", { exact: true }).fill(HOST.password);
  await signIn.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(signIn).toBeHidden();

  await page.goto("/host/content");
  const save = page.getByRole("button", { name: "연락처·하우스 룰 저장" });
  await page.getByLabel("전화번호 (선택)").fill("+62 812-3456-7890");
  await page.getByLabel("Instagram 주소 (선택)").fill("https://www.instagram.com/sentilow.bali");
  await page.getByLabel("Facebook 주소 (선택)").fill("not a page");
  await expect(page.getByText(/Facebook 주소는 https/)).toBeVisible();
  await expect(save).toBeDisabled();
  await page.getByLabel("Facebook 주소 (선택)").fill("https://www.facebook.com/sentilowbali");
  await save.click();
  await expect(page.getByText("저장했습니다. 사이트에 바로 반영됩니다.")).toBeVisible();

  await page.goto("/");
  await expect(phoneLink).toHaveText("+62 812-3456-7890");
  await expect(phoneLink).toHaveAttribute("href", "tel:+6281234567890");
  // With the contact details, by the account's name (#181).
  await expect(footer.getByRole("listitem").filter({ has: page.getByRole("link", { name: "Instagram" }) })).toHaveText("@sentilow.bali");
  await expect(instagram).toHaveAttribute("href", "https://www.instagram.com/sentilow.bali");
  await expect(instagram).toHaveAttribute("target", "_blank");
  await expect(facebook).toHaveAttribute("href", "https://www.facebook.com/sentilowbali");

  await page.goto("/host/content");
  await page.getByLabel("전화번호 (선택)").fill("");
  await page.getByLabel("Instagram 주소 (선택)").fill("");
  await page.getByLabel("Facebook 주소 (선택)").fill("");
  await save.click();
  await expect(page.getByText("저장했습니다. 사이트에 바로 반영됩니다.")).toBeVisible();
  const clearedLoaded = page.waitForResponse((res) => res.url().endsWith("/api/site-settings") && res.request().method() === "GET");
  await page.goto("/");
  expect((await clearedLoaded).ok()).toBe(true);
  await expect(footer.getByText("contact@sentilowbali.com")).toBeVisible();
  await expect(phoneLink).toHaveCount(0);
  await expect(instagram).toHaveCount(0);
  await expect(facebook).toHaveCount(0);
});

// The host's booking list (#183): this site's bookings and other channels'
// stays, by check-in date, narrowed to a booking site and to dates. Both
// answers are set here, so other tests' bookings do not change the list.
test("the host narrows the booking list to a site and dates", async ({ page }) => {
  const direct = (id, checkIn, checkOut, status) => ({
    id,
    booking_number: `BK-LIST${id}`,
    villa_id: "sunrise",
    check_in_date: checkIn,
    check_out_date: checkOut,
    guests: 2,
    total_amount: "300.00",
    guest_email: `guest${id}@example.test`,
    guest_details: null,
    booking_status: status,
    hold_lapsed: false,
  });
  const answerWith = (json) => async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ response: await route.fetch(), json });
  };
  await page.route("**/api/bookings", answerWith({
    bookings: [direct(1, "2027-03-10", "2027-03-12", "confirmed"), direct(2, "2027-01-05", "2027-01-08", "cancelled")],
  }));
  await page.route("**/api/host/channel-stays", answerWith({
    stays: [
      { villaId: "sunset", site: "airbnb", channel: "Airbnb Sunset", checkIn: "2027-02-01", checkOut: "2027-02-04" },
      { villaId: "sunrise", site: "booking", channel: "Booking.com", checkIn: "2027-01-30", checkOut: "2027-02-02" },
    ],
  }));

  await page.goto("/");
  await page.getByRole("button", { name: "Sign In", exact: true }).first().click();
  const signIn = page.locator("form").filter({ has: page.getByLabel("Password", { exact: true }) });
  await signIn.getByLabel("Email", { exact: true }).fill(HOST.email);
  await signIn.getByLabel("Password", { exact: true }).fill(HOST.password);
  await signIn.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(signIn).toBeHidden();
  await page.goto("/host");

  const list = page.getByRole("region", { name: "All Platform Bookings" });
  const stays = list.getByRole("listitem");
  const [march, january] = [/2027-03-10 to 2027-03-12/, /2027-01-05 to 2027-01-08/];
  const [airbnb, booking] = [/Airbnb[^]*2027-02-01 to 2027-02-04/, /Booking\.com[^]*2027-01-30 to 2027-02-02/];
  await expect(stays).toHaveText([january, booking, airbnb, march]);
  await list.getByLabel("Order").selectOption("latest");
  await expect(stays).toHaveText([march, airbnb, booking, january]);
  await list.getByLabel("Order").selectOption("earliest");

  await list.getByRole("button", { name: "Airbnb" }).click();
  await expect(stays).toHaveText([airbnb]);
  await list.getByRole("button", { name: "Booking.com" }).click();
  await expect(stays).toHaveText([booking]);
  await list.getByRole("button", { name: "Villa website" }).click();
  await expect(stays).toHaveText([january, march]);
  await list.getByRole("button", { name: "All sites" }).click();

  // February: a stay from the end of January has a night in it.
  await list.getByLabel("Staying from").fill("2027-02-01");
  await list.getByLabel("to", { exact: true }).fill("2027-02-28");
  await expect(stays).toHaveText([booking, airbnb]);
  await expect(list.getByText("2 of 4 bookings")).toBeVisible();
  await list.getByRole("button", { name: "Villa website" }).click();
  await expect(list.getByText("No bookings match these filters.")).toBeVisible();
  await list.getByRole("button", { name: "Clear filters" }).click();
  await expect(stays).toHaveCount(4);
});

test("the host reads the revenue report and downloads it as a CSV", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Sign In", exact: true }).first().click();
  const signIn = page.locator("form").filter({ has: page.getByLabel("Password", { exact: true }) });
  await signIn.getByLabel("Email", { exact: true }).fill(HOST.email);
  await signIn.getByLabel("Password", { exact: true }).fill(HOST.password);
  await signIn.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(signIn).toBeHidden();

  // The dashboard's occupancy is this month's, from the report (P7-2).
  await page.goto("/host");
  const occupancy = page.locator(".card").filter({ hasText: "Occupancy Rate" });
  await expect(occupancy.locator("strong")).toHaveText(/^\d{1,3}\.\d%$/);
  await occupancy.getByRole("link", { name: "매출 리포트" }).click();
  await expect(page).toHaveURL(/\/host\/revenue$/);

  const year = Number(todayInVillaTz().slice(0, 4));
  const table = page.getByRole("table");
  await expect(table.getByRole("rowheader", { name: `${year}년 합계` })).toBeVisible();
  await expect(table.getByRole("row")).toHaveCount(1 + 12 + 1);
  await expect(table.getByRole("rowheader", { name: "1월", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "이전 해" }).click();
  await expect(table.getByRole("rowheader", { name: `${year - 1}년 합계` })).toBeVisible();
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "CSV 내려받기" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(`sentilow-revenue-${year - 1}.csv`);
  const csv = readFileSync(await download.path(), "utf8");
  expect(csv.startsWith("\uFEFF빌라,월,판매 가능 숙박일,")).toBe(true);
  expect(csv).toContain(`\r\n${VILLA},${year - 1}-01,31,`);
  expect(csv).toContain(`\r\n전체 빌라,${year - 1} 합계,`);
});

test("a guest sees prices roughly in a currency they pick, and is charged in USD", async ({ page }) => {
  // dev-local --e2e gives the rates job fixed rates (lib/exchangeRates/fake.js);
  // its first run is a few seconds after the server starts.
  await expect
    .poll(async () => (await (await page.request.get("http://localhost:4100/api/exchange-rates")).json()).rates.IDR?.perUsd ?? null)
    .toBe(FAKE_RATES.IDR);
  const rates = { IDR: { perUsd: FAKE_RATES.IDR } };
  // The PayPal script is asked for in the currency it will charge.
  const paypalScripts = [];
  page.on("request", (request) => {
    if (request.url().startsWith("https://www.paypal.com/sdk/js")) paypalScripts.push(request.url());
  });
  const checkIn = addDays(todayInVillaTz(), 70);
  const checkOut = addDays(checkIn, 3);

  await test.step("pick rupiah on the home page: the nightly rate shows roughly in it", async () => {
    await page.goto("/");
    const picker = page.getByRole("combobox", { name: "Show approximate prices in" });
    await expect(picker).toHaveValue("USD");
    await expect(villaCard(page).locator(".approx-price")).toHaveCount(0);
    await picker.selectOption("IDR");
    const nightly = dollars(await villaCard(page).getByText("/ night").locator("..").innerText());
    await expect(villaCard(page).locator(".approx-price")).toHaveText(approxText(nightly, "IDR", rates));
  });

  let total = null;
  await test.step("the stay's total in USD, with the rough rupiah amount and how it is charged", async () => {
    await searchFor(page, checkIn, checkOut);
    await expect(villaCard(page).getByText("Available for your dates")).toBeVisible();
    await villaCard(page).getByRole("button", { name: "Book Now" }).click();
    await expect(page.getByText("Total (USD)", { exact: true })).toBeVisible();
    total = await summaryTotal(page);
    const note = page.locator(".approx-total");
    await expect(note).toContainText(approxText(total, "IDR", rates));
    await expect(note).toContainText("You are charged in US dollars");
  });

  await test.step("the checkout charges the same USD total, with the same rough amount beside it", async () => {
    await page.getByRole("button", { name: "Sign In to Book" }).click();
    const signIn = page.locator("form").filter({ has: page.getByLabel("Password", { exact: true }) });
    await signIn.getByLabel("Email", { exact: true }).fill(GUEST.email);
    await signIn.getByLabel("Password", { exact: true }).fill(GUEST.password);
    await signIn.getByRole("button", { name: "Sign In", exact: true }).click();
    await expect(signIn).toBeHidden();
    await page.getByRole("button", { name: "Proceed to Payment" }).click();
    await expect(page).toHaveURL(/\/checkout\/\d+$/);
    expect(await summaryTotal(page)).toBe(total);
    const note = page.locator(".approx-total");
    await expect(note).toContainText(approxText(total, "IDR", rates));
    await expect(note).toContainText("You are charged in US dollars");
  });

  await test.step("the choice stays after a reload, and paying charges the USD total in USD", async () => {
    await page.reload();
    await expect(page.locator(".approx-total")).toContainText(approxText(total, "IDR", rates));
    await page.getByLabel("Lead guest's full name").fill("E2E Currency Guest");
    await page.getByLabel("Phone / WhatsApp").fill("+62 812 3456 7890");
    await page.getByLabel("Nationality").selectOption("ID");
    await page.getByRole("button", { name: "Continue to payment" }).click();
    await page.getByRole("button", { name: "Pay with the PayPal stand-in" }).click();
    await expect(page.getByRole("heading", { name: "Booking confirmed" })).toBeVisible();
    expect(dollars(await page.getByText(/Paid \$[\d,.]+ with PayPal/).innerText())).toBe(total);
    expect(paypalScripts.length).toBeGreaterThan(0);
    for (const url of paypalScripts) expect(new URL(url).searchParams.get("currency")).toBe("USD");
    // Once paid, no rough amount is shown beside what was charged.
    await expect(page.locator(".approx-total")).toHaveCount(0);
  });

  await test.step("back to USD: the rough amounts go away", async () => {
    await page.goto("/");
    await page.getByRole("combobox", { name: "Show approximate prices in" }).selectOption("USD");
    await expect(villaCard(page).locator(".approx-price")).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("combobox", { name: "Show approximate prices in" })).toHaveValue("USD");
  });
});

test("a payment with no clear answer is checked, not paid again (#141)", async ({ page }) => {
  const checkIn = addDays(todayInVillaTz(), 90);
  const checkOut = addDays(checkIn, 2);

  await test.step("hold a stay and give who is coming", () => holdWithDetails(page, checkIn, checkOut, "E2E Unsure Guest"));

  const payButton = page.getByRole("button", { name: "Pay with the PayPal stand-in" });

  await test.step("the capture gets no clear answer: only checking is offered", async () => {
    await answerCapture(page, (route) => reply(route, 502, NO_ANSWER));
    await payButton.click();
    await expect(page.getByText("We could not get an answer from PayPal. Please do not pay again: check the payment instead.")).toBeVisible();
    await expect(payButton).toBeHidden();
  });

  await test.step("while the check waits for its answer, PayPal stays hidden; then the booking is confirmed", async () => {
    await page.unroute(CAPTURE);
    let release;
    const released = new Promise((resolve) => {
      release = resolve;
    });
    await answerCapture(page, async (route) => {
      await released;
      await route.continue();
    });
    await page.getByRole("button", { name: "Check the payment" }).click();
    await expect(page.getByText("Confirming your payment… please keep this page open.")).toBeVisible();
    await expect(payButton).toBeHidden();
    release();
    await expect(page.getByRole("heading", { name: "Booking confirmed" })).toBeVisible();
  });
});

test("a payment PayPal turns down when checked can be paid again (#146)", async ({ page }) => {
  const checkIn = addDays(todayInVillaTz(), 100);
  const checkOut = addDays(checkIn, 2);
  const payButton = page.getByRole("button", { name: "Pay with the PayPal stand-in" });
  const checkOffered = page.getByRole("button", { name: "Check the payment" });

  await test.step("hold a stay and give who is coming", () => holdWithDetails(page, checkIn, checkOut, "E2E Declined Guest"));

  // Pays, gets no clear answer, then checks: the check gets `answer`.
  const payThenCheck = async (status, answer) => {
    await answerCapture(page, (route) => reply(route, 502, NO_ANSWER));
    await payButton.click();
    await expect(checkOffered).toBeVisible();
    await page.unroute(CAPTURE);
    await answerCapture(page, (route) => reply(route, status, answer));
    await checkOffered.click();
  };

  await test.step("PayPal could not use the payment method: the guest pays again, choosing another", async () => {
    await payThenCheck(422, { error: "PayPal could not use that payment method. Please choose another one.", code: "PAYMENT_METHOD_DECLINED" });
    await expect(page.getByText("PayPal could not use that payment method. Please choose another one.")).toBeVisible();
    await expect(payButton).toBeVisible();
    await page.unroute(CAPTURE);
    // The page lets go of the declined payment, so a reload does not ask about it.
    const unsettled = () =>
      page.evaluate(() => Object.keys(sessionStorage).some((key) => key.startsWith("sentilow_unsettled_payment_")));
    await expect.poll(unsettled).toBe(false);
    await page.reload();
    await expect(payButton).toBeVisible();
    await expect(checkOffered).toBeHidden();
  });

  await test.step("PayPal did not take the payment: after a reload the guest can pay", async () => {
    const notTaken = "PayPal did not take this payment, so you have not been charged. Please go back to the calendar and try again.";
    await payThenCheck(422, { error: notTaken, code: "PAYMENT_NOT_COMPLETED" });
    await expect(page.getByText(notTaken)).toBeVisible();
    await page.unroute(CAPTURE);
    await page.reload();
    await expect(payButton).toBeVisible();
    await expect(checkOffered).toBeHidden();
  });

  await test.step("a failure that may have taken the money is still asked about after a reload; the check confirms", async () => {
    // Taken and being refunded, the server says (made up here: PayPal has not
    // captured the order).
    const refunding = "We could not confirm the booking with this payment, so it is being refunded in full.";
    await payThenCheck(409, { error: refunding, code: "NOT_CONFIRMED" });
    await expect(page.getByText(refunding)).toBeVisible();
    await page.unroute(CAPTURE);
    await page.reload();
    await expect(checkOffered).toBeVisible();
    await expect(payButton).toBeHidden();
    // The check reaches the server now, which captures the order.
    await checkOffered.click();
    await expect(page.getByRole("heading", { name: "Booking confirmed" })).toBeVisible();
  });
});

test("while PayPal finishes a payment, the page asks again only after each answer (#145)", async ({ page }) => {
  const checkIn = addDays(todayInVillaTz(), 110);
  const checkOut = addDays(checkIn, 2);
  const payButton = page.getByRole("button", { name: "Pay with the PayPal stand-in" });

  await test.step("hold a stay and give who is coming", () => holdWithDetails(page, checkIn, checkOut, "E2E Patient Guest"));

  await test.step("PayPal is slow: one check at a time, then the booking is confirmed", async () => {
    let calls = 0;
    let inFlight = 0;
    let most = 0;
    const processing = (route) => answerProcessing(page, route);
    await answerCapture(page, async (route) => {
      calls += 1;
      // The capture itself.
      if (calls === 1) return processing(route);
      inFlight += 1;
      most = Math.max(most, inFlight);
      try {
        // The first check takes longer than the time between checks; the
        // next goes to the server, which captures the order.
        if (calls === 2) {
          await new Promise((resolve) => setTimeout(resolve, 7000));
          return await processing(route);
        }
        return await route.continue();
      } finally {
        inFlight -= 1;
      }
    });
    await payButton.click();
    await expect(page.getByText(STILL_PROCESSING)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Booking confirmed" })).toBeVisible({ timeout: 30_000 });
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(most).toBe(1);
    await page.unroute(CAPTURE);
  });
});

// My bookings cancels through the same dialog as the booking's page (#130),
// with its own button and message (#136).
test("a guest cancels a paid stay from My bookings for a full refund (#136)", async ({ page }) => {
  const checkIn = addDays(todayInVillaTz(), 120);
  const checkOut = addDays(checkIn, 2);
  let bookingNumber = null;
  let total = null;

  await test.step("hold a stay and pay for it", async () => {
    await holdWithDetails(page, checkIn, checkOut, "E2E Dashboard Guest");
    total = await summaryTotal(page);
    await page.getByRole("button", { name: "Pay with the PayPal stand-in" }).click();
    await expect(page.getByRole("heading", { name: "Booking confirmed" })).toBeVisible();
    bookingNumber = await page.locator("p").filter({ hasText: "Booking number" }).locator("strong").innerText();
    expect(bookingNumber).toBeTruthy();
  });

  // The booking's card in My bookings: the one box with both its number (in
  // the top bar) and its total (in the body).
  const card = (status) =>
    page
      .locator("div")
      .filter({ has: page.getByRole("link", { name: bookingNumber }) })
      .filter({ has: page.getByText("TOTAL PRICE", { exact: true }) })
      .filter({ has: page.getByText(status, { exact: true }) })
      .last();

  await test.step("cancel it from My bookings", async () => {
    const account = page.getByRole("button", { name: GUEST.name });
    // The account's menu says whether it is open (#195).
    await expect(account).toHaveAttribute("aria-expanded", "false");
    await account.click();
    await expect(account).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("button", { name: "My Reservations" }).click();
    await expect(page).toHaveURL(/\/account$/);
    const cancel = card("Confirmed").getByRole("button", { name: "Cancel Reservation" });
    await cancel.click();
    const asked = page.getByRole("dialog", { name: "Cancel Reservation?" });
    await expect(asked.getByRole("button", { name: "Yes, Cancel Booking" })).toBeVisible();
    await tabStaysInWindow(page);
    // Escape keeps the booking (#192).
    await page.keyboard.press("Escape");
    await expect(asked).toBeHidden();
    await expect(cancel).toBeFocused();
    await expect(card("Confirmed")).toBeVisible();
    await cancel.click();

    await expect(page.getByRole("heading", { name: "Cancel Reservation?" })).toBeVisible();
    expect(dollars(await page.getByText(/Refund: \$/).innerText())).toBe(total);
    await page.getByRole("button", { name: "Yes, Cancel Booking" }).click();

    const done = page.getByText(/Your reservation has been cancelled\./);
    await expect(done).toContainText("has been sent to the account you paid with");
    expect(dollars(await done.innerText())).toBe(total);
  });

  await test.step("the card shows it cancelled, and the dates are free again", async () => {
    await expect(card("Cancelled")).toBeVisible();
    await expect(card("Cancelled").getByRole("button", { name: "Cancel Reservation" })).toHaveCount(0);
    await page.goto("/");
    await searchFor(page, checkIn, checkOut);
    await expect(villaCard(page).getByText("Available for your dates")).toBeVisible();
  });
});

// The server refuses the order when another channel has taken one of the
// hold's nights (#147); its answer is given here.
test("a stay another channel took meanwhile is not sent to PayPal (#147)", async ({ page }) => {
  const checkIn = addDays(todayInVillaTz(), 130);
  const checkOut = addDays(checkIn, 2);
  const payButton = page.getByRole("button", { name: "Pay with the PayPal stand-in" });
  const taken = "These dates were just booked on another channel. You have not been charged.";

  await test.step("hold a stay and give who is coming", () => holdWithDetails(page, checkIn, checkOut, "E2E Taken Guest"));

  await test.step("the order is refused: other dates are offered, PayPal is not asked to take the money", async () => {
    let captures = 0;
    await answerCapture(page, (route) => {
      captures += 1;
      return route.continue();
    });
    await page.route("**/api/bookings/*/paypal-order", (route) =>
      route.request().method() === "OPTIONS" ? route.continue() : reply(route, 409, { error: taken, code: "DATES_TAKEN" }),
    );
    await payButton.click();
    await expect(page.getByText(taken)).toBeVisible();
    await expect(page.getByRole("button", { name: "Choose other dates" })).toBeVisible();
    await expect(payButton).toBeHidden();
    await expect(page.getByText(/PayPal ran into a problem/)).toHaveCount(0);
    expect(captures).toBe(0);
  });
});

// A check whose answer never comes is given up, and the guest is asked to
// check the payment (#149). The page waits a minute; here, 3 seconds, until
// the test turns that off for the server's own answers.
test("a check that never gets its answer is given up, and checking is offered (#149)", async ({ page }) => {
  await page.addInitScript(() => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    window.shortAnswerWait = true;
    AbortSignal.timeout = (ms) => realTimeout(window.shortAnswerWait ? Math.min(ms, 3000) : ms);
  });
  const checkIn = addDays(todayInVillaTz(), 140);
  const checkOut = addDays(checkIn, 2);
  const payButton = page.getByRole("button", { name: "Pay with the PayPal stand-in" });

  // Capture calls the test answers; the ones after the first wait for release().
  let calls = 0;
  let release;
  const released = new Promise((resolve) => {
    release = resolve;
  });

  await test.step("hold a stay and give who is coming", () => holdWithDetails(page, checkIn, checkOut, "E2E Waiting Guest"));

  await test.step("PayPal is processing, and the next check never gets an answer: the page stops waiting", async () => {
    await answerCapture(page, async (route) => {
      calls += 1;
      if (calls === 1) return answerProcessing(page, route);
      // The connection is lost without a reset: no answer, no error.
      await released;
      return route.abort().catch(() => {});
    });
    await payButton.click();
    await expect(page.getByText(STILL_PROCESSING)).toBeVisible();
    await expect(page.getByText("The server took too long to answer. Please do not pay again: check the payment instead.")).toBeVisible({
      timeout: 20_000,
    });
    await expect(payButton).toBeHidden();
    expect(calls).toBe(2);
  });

  await test.step("after a reload the payment is still to be checked, not paid again", async () => {
    await page.reload();
    await expect(page.getByText("We have not had an answer about your last payment for this booking yet.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Check the payment" })).toBeVisible();
    await expect(payButton).toBeHidden();
    expect(calls).toBe(2);
    release();
    await page.unroute(CAPTURE);
  });

  await test.step("checking again reaches the server, which confirms the booking", async () => {
    await page.evaluate(() => {
      window.shortAnswerWait = false;
    });
    await page.getByRole("button", { name: "Check the payment" }).click();
    await expect(page.getByRole("heading", { name: "Booking confirmed" })).toBeVisible();
  });
});

// A booking page loaded for one account is not shown to the next one signed
// in on this tab while their page loads (#137). Another tab signs in as the
// host; the host's page of the booking is held back here, to look meanwhile.
test("a booking page is not shown to the next account signed in while theirs loads (#137)", async ({ page }) => {
  const checkIn = addDays(todayInVillaTz(), 150);
  const checkOut = addDays(checkIn, 2);
  const API = "http://localhost:4100";
  const continueToPayment = page.getByRole("link", { name: "Continue to payment" });

  let bookingNumber = null;
  await test.step("the guest holds a stay and opens its page", async () => {
    await holdWithDetails(page, checkIn, checkOut, "E2E Private Guest");
    const bookingId = new URL(page.url()).pathname.split("/").pop();
    const guestToken = await page.evaluate(() => localStorage.getItem("sentilow_auth_token"));
    const held = await page.request.get(`${API}/api/bookings/${bookingId}`, { headers: { authorization: `Bearer ${guestToken}` } });
    bookingNumber = (await held.json()).booking.booking_number;
    await page.goto(`/bookings/${bookingNumber}`);
    await expect(continueToPayment).toBeVisible();
  });

  let release;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  await test.step("another tab signs in as the host: the guest's page is gone while the host's loads", async () => {
    await page.route("**/api/bookings/by-number/**", async (route) => {
      if (route.request().method() !== "OPTIONS") await released;
      return route.continue();
    });
    const signedIn = await page.request.post(`${API}/api/auth/login`, { data: HOST });
    const hostToken = (await signedIn.json()).token;
    expect(hostToken).toBeTruthy();
    const other = await page.context().newPage();
    // A file of the site, not the app: the token is stored for this origin.
    await other.goto("/favicon.svg");
    await other.evaluate((token) => localStorage.setItem("sentilow_auth_token", token), hostToken);
    await expect(page.getByText("Loading your booking…")).toBeVisible();
    await expect(continueToPayment).toBeHidden();
    await other.close();
  });

  await test.step("the host's page of it then shows, without the guest's payment", async () => {
    release();
    await expect(page.getByText("E2E Private Guest")).toBeVisible();
    await expect(continueToPayment).toBeHidden();
    await page.unroute("**/api/bookings/by-number/**");
  });
});

// Another tab's capture call has had no answer yet (#162): the server starts
// no order and names that tab's order, which the page checks instead of
// letting the guest pay again. The server's refusal is given here, with an
// order made on the server for the booking as the other tab's.
test("a payment another tab made that has no answer yet is checked, not paid again (#162)", async ({ page }) => {
  const checkIn = addDays(todayInVillaTz(), 160);
  const checkOut = addDays(checkIn, 2);
  const payButton = page.getByRole("button", { name: "Pay with the PayPal stand-in" });
  let earlierOrder;
  const captured = [];

  await test.step("hold a stay and give who is coming", () => holdWithDetails(page, checkIn, checkOut, "E2E Other Tab Guest"));

  await test.step("paying again starts no order: the earlier payment is to be checked", async () => {
    await page.route("**/api/bookings/*/paypal-order", async (route) => {
      if (route.request().method() === "OPTIONS") return route.continue();
      const made = await page.request.post(route.request().url(), {
        headers: { authorization: route.request().headers().authorization },
        data: {},
      });
      earlierOrder = (await made.json()).orderId;
      return reply(route, 409, {
        error: "We are still waiting for PayPal's answer about an earlier payment for this booking. Please check that payment instead of paying again.",
        code: "PAYMENT_BEING_CHECKED",
        orderId: earlierOrder,
      });
    });
    await answerCapture(page, (route) => {
      captured.push(route.request().postDataJSON().orderId);
      return route.continue();
    });
    await payButton.click();
    await expect(
      page.getByText("We have not had an answer about an earlier payment for this booking yet. Please do not pay again: check the payment instead."),
    ).toBeVisible();
    await expect(payButton).toBeHidden();
    await expect(page.getByText(/PayPal ran into a problem/)).toHaveCount(0);
    expect(captured).toEqual([]);
  });

  await test.step("checking asks about the earlier order, whose payment confirms the booking", async () => {
    await page.getByRole("button", { name: "Check the payment" }).click();
    await expect(page.getByRole("heading", { name: "Booking confirmed" })).toBeVisible();
    expect(captured).toEqual([earlierOrder]);
  });
});
