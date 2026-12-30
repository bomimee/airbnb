import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { useNavigate, useParams } from "react-router";
import { useAuth, useBookings, useVillas } from "../context/contexts";
import useDialog from "../hooks/useDialog";
import { bookingCalendarPath } from "../utils/paths";
import ApproxPrice from "../components/ApproxPrice";
import {
  fallbackHueOf,
  formatUsd,
  taxPercent,
  getAllPhotos,
  getGalleryFromPhotos,
  getSpaceSectionsFromPhotos,
} from "../utils/villaHelpers";
import {
  Star,
  MapPin,
  Check,
  ChevronLeft,
  ArrowRight,
  AlertCircle,
  X,
  Pencil,
  Trash2,
  Lock,
  CalendarCheck,
} from "lucide-react";

export default function VillaDetails({ onOpenAuth }) {
  // The villa comes from the address (/villas/:villaId, PLAN P4-1).
  const { villaId: selectedVillaId } = useParams();
  const navigate = useNavigate();
  const { currentUser } = useAuth();
  const { bookings, searchDates } = useBookings();
  const {
    villaIds,
    reviews,
    fetchReviews,
    addReview,
    updateReview,
    deleteReview,
    villaConfigs,
    villaProperties,
    propertyPhotos,
    propertySections,
  } = useVillas();

  // Form State for Review
  const [rating, setRating] = useState(5);
  const [comment, setComment] = useState("");
  const [reviewSuccess, setReviewSuccess] = useState(false);
  const [reviewError, setReviewError] = useState("");
  const [reviewLoading, setReviewLoading] = useState(false);
  const [editingReviewId, setEditingReviewId] = useState(null);
  const [editRating, setEditRating] = useState(5);
  const [editComment, setEditComment] = useState("");
  const [showPhotoModal, setShowPhotoModal] = useState(false);
  const openPhotoModal = () => setShowPhotoModal(true);
  const closePhotoModal = () => setShowPhotoModal(false);
  // On the photos, so the arrow and page keys scroll them.
  const photoModal = useDialog(showPhotoModal, closePhotoModal);

  useEffect(() => {
    if (selectedVillaId) {
      fetchReviews(selectedVillaId);
    }
  }, [selectedVillaId, fetchReviews]);

  const config = villaConfigs[selectedVillaId];
  // The price and guest limit bookings use (properties, PLAN P2-1).
  const pricing = villaProperties[selectedVillaId] || null;
  // A discount is shown only if a stay here can get it: long enough for the
  // villa's longest stay, and (monthly) larger than the weekly one, which
  // stays of 28+ nights otherwise get (lib/pricing.js).
  const showWeekly = Boolean(pricing && pricing.weeklyDiscount > 0 && pricing.maxNights >= 7);
  const showMonthly = Boolean(
    pricing && pricing.monthlyDiscount > pricing.weeklyDiscount && pricing.maxNights >= 28,
  );
  if (!config) {
    return (
      <div
        className="container"
        style={{ padding: "80px 0", textAlign: "center" }}
      >
        <p>Loading villa details...</p>
      </div>
    );
  }
  const fallbackHue = fallbackHueOf(villaIds, selectedVillaId);
  const villaName = config.name;
  const photos = propertyPhotos[selectedVillaId] || [];
  const gallery = getGalleryFromPhotos(photos, fallbackHue, config);
  const amenities = config.amenities || [];
  const rawSections = propertySections[selectedVillaId] || [];
  const spaceSections = getSpaceSectionsFromPhotos(rawSections);
  const villaReviews = reviews.filter((r) => r.villaId === selectedVillaId);
  const avgRating = villaReviews.length
    ? (
        villaReviews.reduce((s, r) => s + r.rating, 0) / villaReviews.length
      ).toFixed(1)
    : "5.0";

  const ratingCounts = [5, 4, 3, 2, 1].map((star) => ({
    star,
    count: villaReviews.filter((r) => Math.floor(r.rating) === star).length,
  }));
  const maxRatingCount = Math.max(1, ...ratingCounts.map((r) => r.count));

  const hasCompletedStay = (bookings || []).some(
    (b) => b.villaId === selectedVillaId && b.status === "Completed",
  );
  const myReview = currentUser
    ? villaReviews.find((r) => r.guestId === currentUser.id)
    : null;

  const handleAddReview = async (e) => {
    e.preventDefault();
    if (!comment) return;

    setReviewLoading(true);
    const result = await addReview(selectedVillaId, rating, comment);
    setReviewLoading(false);
    if (result && result.success) {
      setReviewSuccess(true);
      setComment("");
      setTimeout(() => {
        setReviewSuccess(false);
      }, 3000);
    } else {
      setReviewError(result?.message || "Failed to submit review");
    }
  };

  const startEditReview = (review) => {
    setEditingReviewId(review.id);
    setEditRating(review.rating);
    setEditComment(review.comment);
    setReviewError("");
  };

  const cancelEditReview = () => {
    setEditingReviewId(null);
    setEditRating(5);
    setEditComment("");
  };

  const handleUpdateReview = async (e) => {
    e.preventDefault();
    if (!editComment) return;

    const result = await updateReview(
      editingReviewId,
      selectedVillaId,
      editRating,
      editComment,
    );
    if (result && result.success) {
      cancelEditReview();
    } else {
      setReviewError(result?.message || "Failed to update review");
    }
  };

  const handleDeleteReview = async (review) => {
    if (!window.confirm("이 리뷰를 삭제할까요?")) return;
    const result = await deleteReview(review.id, selectedVillaId);
    if (result && !result.success) {
      setReviewError(result.message || "Failed to delete review");
    }
  };

  // The window with all of them, and how many the page says there are (#186).
  const villaPhotos = getAllPhotos(photos, rawSections);
  const allPhotos = villaPhotos.length > 0 ? villaPhotos : gallery;
  const galleryThumbs = gallery.slice(1, 5);
  const notInGallery = allPhotos.length - 1 - galleryThumbs.length;
  const photoCount = (count) => `${count} photo${count === 1 ? "" : "s"}`;

  // Photos below the first ones are downloaded as the guest gets near them
  // (loading="lazy", before src so that it holds for the first request; #188).
  // In the window each keeps a 3:2 space until it is there, then its own
  // shape: with no height, all of them would count as near.
  const photoSpace = "auto 3 / 2";

  const photoGroups = [];
  for (let i = 0; i < allPhotos.length; i += 3) {
    photoGroups.push(allPhotos.slice(i, i + 3));
  }

  return (
    <div
      className="container animate-fade-in"
      style={{ padding: "40px 24px 100px", position: "relative" }}
    >
      {/* Back navigation */}
      <button
        onClick={() => navigate("/#our-villas-section")}
        style={{
          display: "flex",
          alignItems: "center",
          gap: "8px",
          color: "var(--primary)",
          fontWeight: "600",
          marginBottom: "30px",
          fontSize: "15px",
        }}
      >
        <ChevronLeft size={20} /> Back to Villas
      </button>

      {/* Hero Gallery */}
      <div className="villa-gallery-shell">
        <button
          type="button"
          className="villa-gallery-main"
          onClick={() => openPhotoModal(0)}
          aria-label={`Open ${villaName} photos`}
        >
          <img src={gallery[0]} alt={villaName} />
          <span className="villa-photo-show-all">
            Show all {villaPhotos.length > 1 ? photoCount(villaPhotos.length) : "photos"}
          </span>
        </button>

        <div className="villa-gallery-side">
          {galleryThumbs.map((img, index) => {
            const thumbIndex = index + 1;
            const isLast = index === galleryThumbs.length - 1 && notInGallery > 0;

            return (
              <button
                key={`${thumbIndex}-${img}`}
                type="button"
                className="villa-gallery-thumb"
                onClick={() => openPhotoModal(thumbIndex)}
                aria-label={`View photo ${thumbIndex + 1}`}
              >
                <img src={img} alt={`Gallery ${thumbIndex + 1}`} />
                {isLast && (
                  <span className="villa-gallery-thumb-overlay">
                    +{photoCount(notInGallery)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      <div className="villa-detail-summary-layout">
        <div className="villa-detail-main">
          <div className="villa-detail-meta-row">
            <span className="villa-detail-tagline">{config.tagline}</span>
            <div className="flex align-center gap-1">
              <Star
                size={14}
                fill="var(--secondary)"
                style={{ color: "var(--secondary)" }}
              />
              <span className="villa-detail-rating">
                {avgRating} ({villaReviews.length} Reviews)
              </span>
            </div>
          </div>

          <h2 className="villa-detail-title">{villaName}</h2>
          <div className="villa-detail-location">
            <MapPin size={16} style={{ color: "var(--secondary)" }} />
            <span>{config.location}</span>
          </div>

          <p
            className="villa-detail-description"
            style={{ whiteSpace: "pre-line" }}
          >
            {config.description}
          </p>

          <div className="villa-detail-stats">
            <div>
              <span>Capacity</span>
              <strong>{pricing ? `${pricing.capacity} Guests` : "–"}</strong>
            </div>
            <div>
              <span>Beds</span>
              <strong>{config.bedrooms} Queen Beds</strong>
            </div>
            <div>
              <span>Bathrooms</span>
              <strong>{config.baths} Baths</strong>
            </div>
          </div>
        </div>

        <aside className="villa-reservation-card">
          <div className="villa-price-block">
            <div>
              <span className="villa-price-label">Rate per night</span>
              <div className="villa-price-row">
                <span className="villa-price-value">{pricing ? formatUsd(pricing.pricePerNight) : "–"}</span>
                <span className="villa-price-unit">/ night</span>
              </div>
              {pricing && <ApproxPrice usd={pricing.pricePerNight} style={{ display: "block", marginTop: "2px" }} />}
            </div>
            <div className="villa-price-badge">Instant booking</div>
          </div>

          {/* Weekend price and long-stay discounts (PLAN P2-3) a stay here can get. */}
          {pricing && (pricing.weekendPrice !== null || showWeekly || showMonthly) && (
            <ul
              style={{
                listStyle: "none",
                padding: 0,
                margin: "0 0 16px",
                fontSize: "13px",
                color: "var(--gray-800)",
                display: "flex",
                flexDirection: "column",
                gap: "4px",
              }}
            >
              {pricing.weekendPrice !== null && (
                <li>
                  Friday & Saturday nights: {formatUsd(pricing.weekendPrice)} / night (special dates are priced
                  separately)
                </li>
              )}
              {showWeekly && <li>Weekly discount (7+ nights): {taxPercent(pricing.weeklyDiscount)}% off the nightly rate</li>}
              {showMonthly && (
                <li>Monthly discount (28+ nights): {taxPercent(pricing.monthlyDiscount)}% off the nightly rate</li>
              )}
            </ul>
          )}

          {searchDates.checkIn && searchDates.checkOut && (
            <div
              style={{
                padding: "14px 16px",
                borderRadius: "var(--border-radius-md)",
                border: "1px dashed var(--gray-200)",
                backgroundColor: "var(--gray-100)",
                fontSize: "13px",
                color: "var(--gray-800)",
                display: "flex",
                flexDirection: "column",
                gap: "6px",
                marginBottom: "16px",
              }}
            >
              <div style={{ fontWeight: "700", color: "var(--primary)" }}>
                Your search dates
              </div>
              <div>Check-in: {searchDates.checkIn}</div>
              <div>Check-out: {searchDates.checkOut}</div>
              <div>Guests: {searchDates.guests || 2}</div>
            </div>
          )}

          <button
            className="btn btn-primary villa-booking-button"
            onClick={() => navigate(bookingCalendarPath(selectedVillaId, searchDates))}
          >
            Configure Reservation <ArrowRight size={18} />
          </button>
          <p className="villa-card-note">
            Flexible check-in, concierge support, and a calm arrival experience.
          </p>
        </aside>
      </div>

      {/* 모달 */}
      {/* On the body: inside the page's container, which keeps a transform from
          its entrance animation, it would cover the container only (#189). */}
      {showPhotoModal && createPortal(
        <div
          className="villa-photo-modal"
          role="dialog"
          aria-modal="true"
          aria-label={`${villaName} photos`}
          onClick={closePhotoModal}
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            width: "100%",
            height: "100%",
            backgroundColor: "#fff",
            zIndex: 1000,
            display: "flex",
            flexDirection: "column",
            alignItems: "stretch",
            padding: 0,
            overflow: "hidden", // 사진 영역 스크롤을 위해 차단
          }}
        >
          {/* 모달 헤더 */}
          <div
            className="villa-photo-modal-header"
            style={{
              padding: "20px 24px",
              borderBottom: "1px solid var(--gray-200)",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              position: "sticky",
              top: 0,
              backgroundColor: "#fff",
              zIndex: 1100, // 사진보다 위에 오도록
            }}
          >
            <div style={{ color: "var(--primary)" }}>
              <p
                className="villa-photo-modal-eyebrow"
                style={{
                  margin: 0,
                  textTransform: "uppercase",
                  fontSize: "12px",
                  color: "var(--gray-500)",
                }}
              >
                Photos
              </p>
              <strong style={{ fontSize: "18px" }}>
                {photoCount(allPhotos.length)}
              </strong>
            </div>
            <button
              type="button"
              className="villa-photo-modal-close"
              onClick={closePhotoModal}
              aria-label="Close photo viewer"
              style={{
                border: "none",
                background: "none",
                padding: 0,
                cursor: "pointer",
                color: "var(--gray-800)",
              }}
            >
              <X size={24} />
            </button>
          </div>

          {/* 모달 사진 영역 */}
          <div
            className="villa-photo-modal-content"
            ref={photoModal}
            tabIndex={-1}
            style={{
              flex: 1,
              overflowY: "auto",
              padding: "30px 24px 60px", // 아래 여백 추가
              display: "flex",
              flexDirection: "column",
              gap: "24px", // 사진 그룹 간 간격
              maxWidth: "1200px", // 너무 넓어지지 않게
              margin: "0 auto", // 중앙 정렬
              width: "100%",
              boxSizing: "border-box",
            }}
            onClick={(e) => e.stopPropagation()} // 모달 내용 클릭 시 닫히지 않게
          >
            {photoGroups.map((group, groupIndex) => (
              <div
                key={groupIndex}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "16px", // 그룹 내 사진 간 간격
                }}
              >
                {group[0] && (
                  <div style={{ borderRadius: "12px", overflow: "hidden" }}>
                    <img
                      loading="lazy"
                      src={group[0]}
                      alt={`${villaName} photo ${groupIndex * 3 + 1}`}
                      style={{
                        width: "100%",
                        height: "auto",
                        aspectRatio: photoSpace,
                        objectFit: "cover",
                        display: "block",
                      }}
                    />
                  </div>
                )}

                {(group[1] || group[2]) && (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: group[2] ? "1fr 1fr" : "1fr",
                      gap: "16px",
                    }}
                  >
                    {group[1] && (
                      <div style={{ borderRadius: "12px", overflow: "hidden" }}>
                        <img
                          loading="lazy"
                          src={group[1]}
                          alt={`${villaName} photo ${groupIndex * 3 + 2}`}
                          style={{
                            width: "100%",
                            height: "auto",
                            aspectRatio: photoSpace,
                            objectFit: "cover",
                            display: "block",
                          }}
                        />
                      </div>
                    )}
                    {group[2] && (
                      <div style={{ borderRadius: "12px", overflow: "hidden" }}>
                        <img
                          loading="lazy"
                          src={group[2]}
                          alt={`${villaName} photo ${groupIndex * 3 + 3}`}
                          style={{
                            width: "100%",
                            height: "auto",
                            aspectRatio: photoSpace,
                            objectFit: "cover",
                            display: "block",
                          }}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>,
        document.body,
      )}

      {/* Space Sections */}
      {spaceSections.length > 0 && (
        <div style={{ marginBottom: "40px" }}>
          <h3
            style={{
              fontSize: "22px",
              marginBottom: "24px",
              borderBottom: "1px solid var(--gray-200)",
              paddingBottom: "12px",
            }}
          >
            Spaces & Photos
          </h3>
          <div
            style={{ display: "flex", flexDirection: "column", gap: "24px" }}
          >
            {spaceSections.map((section) => (
              <div
                key={section.id}
                className="card"
                style={{ padding: "24px" }}
              >
                <h4
                  style={{
                    fontSize: "18px",
                    marginBottom: "12px",
                    color: "var(--primary)",
                  }}
                >
                  {section.label}
                </h4>
                {section.photos?.length > 0 ? (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                      gap: "12px",
                    }}
                  >
                    {section.photos.map((photo, photoIndex) => (
                      <div
                        key={`${section.id}-${photoIndex}`}
                        style={{
                          height: "180px",
                          borderRadius: "var(--border-radius-md)",
                          overflow: "hidden",
                        }}
                      >
                        <img
                          loading="lazy"
                          src={photo}
                          alt={`${section.label} ${photoIndex + 1}`}
                          style={{
                            width: "100%",
                            height: "100%",
                            objectFit: "cover",
                          }}
                        />
                      </div>
                    ))}
                  </div>
                ) : (
                  <p
                    style={{
                      fontSize: "14px",
                      color: "var(--gray-500)",
                      margin: 0,
                    }}
                  >
                    아직 이 공간의 사진이 없습니다.
                  </p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Tabs / Amenities & Map */}
      <div className="grid grid-cols-3 gap-4" style={{ marginBottom: "80px" }}>
        {/* Amenities Column */}
        <div className="card" style={{ gridColumn: "span 2" }}>
          <h3
            style={{
              fontSize: "22px",
              marginBottom: "24px",
              borderBottom: "1px solid var(--gray-200)",
              paddingBottom: "12px",
            }}
          >
            What this Place Offers
          </h3>
          <div className="grid grid-cols-2 gap-2">
            {amenities.map((amenity, i) => (
              <div
                key={i}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "10px",
                  fontSize: "15px",
                  color: "var(--gray-800)",
                }}
              >
                <div
                  style={{
                    color: "var(--primary)",
                    backgroundColor: "var(--gray-100)",
                    padding: "4px",
                    borderRadius: "50%",
                    display: "flex",
                  }}
                >
                  <Check size={14} />
                </div>
                <span>{amenity}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Location Map Mock */}
        <div
          className="card"
          style={{ display: "flex", flexDirection: "column" }}
        >
          <h3
            style={{
              fontSize: "22px",
              marginBottom: "24px",
              borderBottom: "1px solid var(--gray-200)",
              paddingBottom: "12px",
            }}
          >
            Location Map
          </h3>
          <div
            style={{
              flex: 1,
              backgroundColor: "var(--gray-200)",
              borderRadius: "var(--border-radius-md)",
              position: "relative",
              minHeight: "200px",
              overflow: "hidden",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {/* Elegant map layout using absolute divs */}
            <div
              style={{
                position: "absolute",
                width: "100%",
                height: "100%",
                backgroundColor: "#e2ebda",
              }}
            >
              {/* Map roads mock */}
              <div
                style={{
                  position: "absolute",
                  top: "30%",
                  left: 0,
                  width: "100%",
                  height: "8px",
                  backgroundColor: "#fff",
                  transform: "rotate(-10deg)",
                }}
              />
              <div
                style={{
                  position: "absolute",
                  top: 0,
                  left: "60%",
                  width: "8px",
                  height: "100%",
                  backgroundColor: "#fff",
                  transform: "rotate(15deg)",
                }}
              />
              {/* Coast mock */}
              <div
                style={{
                  position: "absolute",
                  bottom: 0,
                  left: 0,
                  width: "100%",
                  height: "40%",
                  backgroundColor: "#aed1d6",
                  borderRadius: "100% 100% 0 0",
                }}
              />

              {/* Villa Pin */}
              <div
                style={{
                  position: "absolute",
                  top: "55%",
                  left: "52%",
                  transform: "translate(-50%, -50%)",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                }}
              >
                <div
                  style={{
                    backgroundColor: "var(--primary)",
                    color: "var(--secondary)",
                    padding: "8px 12px",
                    borderRadius: "12px",
                    fontSize: "11px",
                    fontWeight: "bold",
                    whiteSpace: "nowrap",
                    boxShadow: "var(--shadow-md)",
                    marginBottom: "4px",
                  }}
                >
                  {villaName}
                </div>
                <div
                  style={{
                    width: "12px",
                    height: "12px",
                    backgroundColor: "var(--accent)",
                    border: "2.5px solid #fff",
                    borderRadius: "50%",
                    boxShadow: "var(--shadow-sm)",
                  }}
                />
              </div>
            </div>
            <div
              style={{
                position: "absolute",
                bottom: "12px",
                right: "12px",
                backgroundColor: "rgba(255, 255, 255, 0.8)",
                padding: "4px 8px",
                borderRadius: "4px",
                fontSize: "10px",
              }}
            >
              Latitude -8.8290, Longitude 115.0874
            </div>
          </div>
        </div>
      </div>

      {/* Reviews Section */}
      <div
        style={{ borderTop: "1px solid var(--gray-300)", paddingTop: "60px" }}
      >
        <h3 style={{ fontSize: "26px", marginBottom: "30px" }}>
          Guest Reviews
        </h3>

        {villaReviews.length > 0 && (
          <div style={{ maxWidth: "380px", marginBottom: "34px" }}>
            {ratingCounts.map(({ star, count }) => (
              <div
                key={star}
                className="flex align-center"
                style={{ gap: "10px", marginBottom: "6px" }}
              >
                <span style={{ fontSize: "13px", width: "34px" }}>
                  {star}{" "}
                  <Star size={12} style={{ color: "var(--secondary)" }} />
                </span>
                <div
                  style={{
                    flex: 1,
                    height: "8px",
                    backgroundColor: "var(--gray-200)",
                    borderRadius: "4px",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      height: "100%",
                      width: `${(count / maxRatingCount) * 100}%`,
                      backgroundColor: "var(--secondary)",
                      borderRadius: "4px",
                    }}
                  />
                </div>
                <span
                  style={{
                    fontSize: "12px",
                    color: "var(--gray-500)",
                    width: "22px",
                    textAlign: "right",
                  }}
                >
                  {count}
                </span>
              </div>
            ))}
          </div>
        )}

        <div className="grid grid-cols-3 gap-4" style={{ alignItems: "start" }}>
          {/* Reviews List */}
          <div
            style={{
              gridColumn: "span 2",
              display: "flex",
              flexDirection: "column",
              gap: "20px",
            }}
          >
            {villaReviews.length === 0 ? (
              <p style={{ color: "var(--gray-500)", fontSize: "15px" }}>
                No reviews yet for this villa. Be the first to share your
                experience!
              </p>
            ) : (
              villaReviews.map((review) => {
                const isOwn = currentUser && review.guestId === currentUser.id;
                const isEditing = editingReviewId === review.id;
                return (
                  <div
                    key={review.id}
                    className="card"
                    style={{ padding: "24px" }}
                  >
                    <div
                      className="flex align-center justify-between"
                      style={{ marginBottom: "12px" }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "12px",
                        }}
                      >
                        <div
                          style={{
                            width: "40px",
                            height: "40px",
                            borderRadius: "50%",
                            backgroundColor: "var(--gray-200)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            color: "var(--primary)",
                            fontWeight: "bold",
                            fontSize: "15px",
                          }}
                        >
                          {review.guestName.charAt(0)}
                        </div>
                        <div>
                          <strong
                            style={{
                              display: "block",
                              fontSize: "15px",
                              color: "var(--primary)",
                            }}
                          >
                            {review.guestName}
                          </strong>
                          <span
                            style={{
                              fontSize: "12px",
                              color: "var(--gray-500)",
                            }}
                          >
                            {review.date}
                          </span>
                        </div>
                      </div>
                      <div
                        className="flex align-center gap-1"
                        style={{ color: "var(--secondary)" }}
                      >
                        {[...Array(5)].map((_, i) => (
                          <Star
                            key={i}
                            size={14}
                            fill={
                              i < Math.floor(review.rating)
                                ? "var(--secondary)"
                                : "none"
                            }
                            style={{ color: "var(--secondary)" }}
                          />
                        ))}
                      </div>
                    </div>
                    {isEditing ? (
                      <form onSubmit={handleUpdateReview}>
                        <div className="form-group">
                          <label>Rating</label>
                          <select
                            className="form-control"
                            value={editRating}
                            onChange={(e) =>
                              setEditRating(parseInt(e.target.value))
                            }
                          >
                            <option value={5}>5 Stars - Perfect</option>
                            <option value={4}>4 Stars - Very Good</option>
                            <option value={3}>3 Stars - Good</option>
                            <option value={2}>2 Stars - Fair</option>
                            <option value={1}>1 Star - Poor</option>
                          </select>
                        </div>
                        <div className="form-group">
                          <label>Comment</label>
                          <textarea
                            className="form-control"
                            value={editComment}
                            onChange={(e) => setEditComment(e.target.value)}
                            rows={3}
                            required
                          />
                        </div>
                        <div className="flex gap-2">
                          <button
                            type="submit"
                            className="btn btn-secondary"
                            style={{ flex: 1 }}
                            disabled={reviewLoading}
                          >
                            {reviewLoading ? "Saving..." : "Save Changes"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={cancelEditReview}
                          >
                            Cancel
                          </button>
                        </div>
                      </form>
                    ) : (
                      <>
                        <p
                          style={{
                            fontSize: "14.5px",
                            color: "var(--gray-800)",
                            lineHeight: "1.6",
                          }}
                        >
                          "{review.comment}"
                        </p>
                        {isOwn && (
                          <div
                            className="flex gap-2"
                            style={{ marginTop: "14px" }}
                          >
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{
                                padding: "6px 10px",
                                fontSize: "12px",
                                display: "flex",
                                alignItems: "center",
                                gap: "4px",
                              }}
                              onClick={() => startEditReview(review)}
                            >
                              <Pencil size={12} /> Edit
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{
                                padding: "6px 10px",
                                fontSize: "12px",
                                display: "flex",
                                alignItems: "center",
                                gap: "4px",
                                color: "var(--danger)",
                              }}
                              onClick={() => handleDeleteReview(review)}
                            >
                              <Trash2 size={12} /> Delete
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Add Review Panel */}
          <div className="card">
            <h4 style={{ fontSize: "18px", marginBottom: "16px" }}>
              Leave a Review
            </h4>

            {reviewSuccess && (
              <div
                style={{
                  backgroundColor: "rgba(19, 46, 39, 0.1)",
                  borderLeft: "4px solid var(--primary)",
                  color: "var(--primary)",
                  padding: "10px 14px",
                  borderRadius: "4px",
                  fontSize: "13px",
                  marginBottom: "16px",
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                }}
              >
                <AlertCircle size={16} /> Review submitted successfully!
              </div>
            )}

            {reviewError && (
              <div
                style={{
                  backgroundColor: "rgba(231, 111, 81, 0.1)",
                  borderLeft: "4px solid var(--danger)",
                  color: "var(--danger)",
                  padding: "10px 14px",
                  borderRadius: "4px",
                  fontSize: "13px",
                  marginBottom: "16px",
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                }}
              >
                <AlertCircle size={16} /> {reviewError}
              </div>
            )}

            {!currentUser ? (
              <div style={{ textAlign: "center", padding: "16px 0" }}>
                <Lock
                  size={22}
                  style={{ color: "var(--gray-400)", marginBottom: "8px" }}
                />
                <p
                  style={{
                    fontSize: "14px",
                    color: "var(--gray-600)",
                    marginBottom: "12px",
                  }}
                >
                  Log in to leave a review after your stay.
                </p>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ width: "100%" }}
                  onClick={onOpenAuth}
                >
                  Log In
                </button>
              </div>
            ) : !hasCompletedStay ? (
              <div style={{ textAlign: "center", padding: "16px 0" }}>
                <CalendarCheck
                  size={22}
                  style={{ color: "var(--gray-400)", marginBottom: "8px" }}
                />
                <p
                  style={{
                    fontSize: "14px",
                    color: "var(--gray-600)",
                  }}
                >
                  Only guests who completed a stay at this villa can leave a
                  review.
                </p>
              </div>
            ) : myReview ? (
              <div style={{ textAlign: "center", padding: "16px 0" }}>
                <Check
                  size={22}
                  style={{ color: "var(--primary)", marginBottom: "8px" }}
                />
                <p
                  style={{
                    fontSize: "14px",
                    color: "var(--gray-600)",
                  }}
                >
                  You already reviewed this villa. You can edit or delete your
                  review above.
                </p>
              </div>
            ) : (
              <form onSubmit={handleAddReview}>
                <p
                  style={{
                    fontSize: "13px",
                    color: "var(--gray-600)",
                    marginBottom: "16px",
                  }}
                >
                  Reviewing as <strong>{currentUser.name}</strong>
                </p>

                <div className="form-group">
                  <label>Rating</label>
                  <select
                    className="form-control"
                    value={rating}
                    onChange={(e) => setRating(parseInt(e.target.value))}
                  >
                    <option value={5}>5 Stars - Perfect</option>
                    <option value={4}>4 Stars - Very Good</option>
                    <option value={3}>3 Stars - Good</option>
                    <option value={2}>2 Stars - Fair</option>
                    <option value={1}>1 Star - Poor</option>
                  </select>
                </div>

                <div className="form-group">
                  <label>Comment</label>
                  <textarea
                    className="form-control"
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                    placeholder="Describe your stay..."
                    rows={4}
                    required
                  />
                </div>

                <button
                  type="submit"
                  className="btn btn-secondary"
                  style={{ width: "100%", marginTop: "8px" }}
                  disabled={reviewLoading}
                >
                  {reviewLoading ? "Submitting..." : "Submit Review"}
                </button>
              </form>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
