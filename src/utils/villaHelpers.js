export const mergeVillaConfigs = (stored, defaults = {}) => {
  if (!defaults || Object.keys(defaults).length === 0) {
    return stored ? { ...stored } : {};
  }

  const merged = { ...defaults };
  if (!stored) return merged;

  for (const villaId of Object.keys(defaults)) {
    merged[villaId] = {
      ...defaults[villaId],
      ...(stored[villaId] || {}),
      amenities: stored[villaId]?.amenities ?? defaults[villaId].amenities,
    };
  }
  return merged;
};

// The colour of a villa's placeholder picture (no photo yet): one per villa,
// by its place in the villa list (VillasProvider's villaIds).
export const fallbackHueOf = (villaIds, villaId) => 140 + 60 * Math.max(0, villaIds.indexOf(villaId));

export const getVillaImage = (villaConfig, fallbackHue = 140) => {
  if (villaConfig?.image) return villaConfig.image;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600">
    <defs>
      <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" style="stop-color:hsl(${fallbackHue},35%,25%)"/>
        <stop offset="100%" style="stop-color:hsl(${fallbackHue + 40},45%,45%)"/>
      </linearGradient>
    </defs>
    <rect width="800" height="600" fill="url(#g)"/>
    <text x="400" y="300" text-anchor="middle" fill="rgba(255,255,255,0.6)" font-family="Georgia,serif" font-size="28">${villaConfig?.name || "Villa"}</text>
  </svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
};

const CLOUDINARY_UPLOAD = /^(https:\/\/res\.cloudinary\.com\/[A-Za-z0-9_-]+\/image\/upload\/)(v\d+\/.+)$/;

// Widths (in image pixels) the screens ask for: a full-width picture, a card
// or a section picture, a thumbnail on the host's pages.
export const PHOTO_WIDTH = { full: 2560, card: 1200, thumbnail: 480 };

// The address of a photo on the photo storage (PLAN P5-4) at most `width`
// pixels wide (never wider than the photo), in the format and quality
// Cloudinary picks for the browser. Other addresses (photos still in the
// database, placeholders) are shown as they are.
export const photoSrc = (url, width) => {
  const match = CLOUDINARY_UPLOAD.exec(String(url ?? ""));
  if (!match || !width) return url;
  return `${match[1]}f_auto,q_auto,c_limit,w_${Math.round(width)}/${match[2]}`;
};

export const getCoverFromPhotos = (photos, fallbackHue = 140, fallbackConfig = null, width = PHOTO_WIDTH.full) => {
  const cover = photos.find((p) => p.is_cover);
  if (cover) return photoSrc(cover.image_url, width);
  if (photos.length > 0) return photoSrc(photos[0].image_url, width);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600">
    <defs>
      <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" style="stop-color:hsl(${fallbackHue},35%,25%)"/>
        <stop offset="100%" style="stop-color:hsl(${fallbackHue + 40},45%,45%)"/>
      </linearGradient>
    </defs>
    <rect width="800" height="600" fill="url(#g)"/>
    <text x="400" y="300" text-anchor="middle" fill="rgba(255,255,255,0.6)" font-family="Georgia,serif" font-size="28">${fallbackConfig?.name || "Villa"}</text>
  </svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
};

export const getGalleryFromPhotos = (photos, fallbackHue = 140, fallbackConfig = null) => {
  const nonCover = photos.filter((p) => !p.is_cover && !p.section_id);
  if (nonCover.length > 0) return nonCover.map((p) => photoSrc(p.image_url, PHOTO_WIDTH.full));
  const cover = getCoverFromPhotos(photos, fallbackHue, fallbackConfig);
  return [cover];
};

export const getSpaceSectionsFromPhotos = (sections) => {
  return sections.map((section) => ({
    id: section.id,
    sectionKey: section.section_key,
    label: section.section_name,
    photos: (section.photos || []).map((p) => photoSrc(p.image_url, PHOTO_WIDTH.card)),
  }));
};

export const getGalleryImages = (villaConfig, fallbackHue = 140) => {
  const main = getVillaImage(villaConfig, fallbackHue);
  const gallery = villaConfig?.gallery?.length ? villaConfig.gallery : [main];
  return gallery;
};

export const getSpaceSections = (villaConfig) => {
  const sections = villaConfig?.spaceSections || [];
  return sections.filter(Boolean).map((section) => ({
    ...section,
    photos: Array.isArray(section.photos) ? section.photos : [],
  }));
};

// A villa's prices, guest limit and stay rules from its properties row
// (GET /api/properties, PUT /api/properties/:villaId; PLAN P2-1). The server
// prices stays with these; screens show them and compute no totals (a stay's
// price comes from POST /api/quotes). NUMERIC columns arrive as strings.
export const villaPricingOf = (property) => ({
  pricePerNight: Number(property.price_per_night),
  cleaningFee: Number(property.cleaning_fee),
  taxRate: Number(property.tax_rate),
  currency: property.currency || "USD",
  capacity: Number(property.capacity),
  minNights: Number(property.min_nights),
  maxNights: Number(property.max_nights),
  bookingWindowMonths: Number(property.booking_window_months),
  // PLAN P2-3. null: weekend nights at the base price.
  weekendPrice: property.weekend_price === null || property.weekend_price === undefined ? null : Number(property.weekend_price),
  weeklyDiscount: Number(property.weekly_discount ?? 0),
  monthlyDiscount: Number(property.monthly_discount ?? 0),
  // PLAN P3-6: { tiers: [{ daysBefore, refundRate, keepFirstNight? }] }, as stored.
  cancellationPolicy: property.cancellation_policy ?? null,
});

// The nightly prices of a quote, grouped for display: [{ price, nights }] in
// the order they first appear. Counts only; the amounts come from the quote.
export const rateGroupsOf = (nightly) => {
  const groups = [];
  for (const { price } of nightly) {
    const group = groups.find((g) => g.price === price);
    if (group) group.nights += 1;
    else groups.push({ price, nights: 1 });
  }
  return groups;
};

// "Weekly discount (10%)" (7+ nights) or "Monthly discount (20%)" (28+ nights)
// for a quote's discount (D12).
export const discountLabel = (discount) =>
  `${discount.minNights >= 28 ? "Monthly" : "Weekly"} discount (${taxPercent(discount.rate)}%)`;

// "$1,250" or "$99.90": cents only when there are some.
export const formatUsd = (amount) => {
  const value = Number(amount);
  const cents = !Number.isInteger(Math.round(value * 100) / 100);
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: cents ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
};

// A fraction (tax rate, discount) as a percentage for display: 0.12 → "12",
// 0.105 → "10.5".
export const taxPercent = (taxRate) => String(Math.round(Number(taxRate) * 10000) / 100);

const MONTH_ABBREVIATIONS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "Jan 3, 2027" for a villa date ("2027-01-03"), read from the string itself
// (no Date, so no time zone moves it a day).
export const formatVillaDate = (date) => {
  const [year, month, day] = String(date).split("-").map(Number);
  return `${MONTH_ABBREVIATIONS[month - 1]} ${day}, ${year}`;
};

// A quote's cancellation policy (P3-1), as lines a guest reads. The dates,
// refunds and first night's charge (P3-6) come from the server; this only
// words them.
export const cancellationPolicyLines = (policy) => {
  const refund = ({ refundRate, keepFirstNight }) => {
    if (!keepFirstNight) return refundRate === 1 ? "Full refund" : `${taxPercent(refundRate)}% refund`;
    const firstNight = `the first night (${formatUsd(policy.firstNightAmount)})`;
    return refundRate === 1 ? `Full refund except ${firstNight}` : `${taxPercent(refundRate)}% refund after ${firstNight}`;
  };
  const lines = policy.tiers.map((tier) => `${refund(tier)} if cancelled by ${formatVillaDate(tier.cancelBy)}`);
  lines.push(lines.length > 0 ? "No refund after that" : "No refund if cancelled");
  return lines;
};
