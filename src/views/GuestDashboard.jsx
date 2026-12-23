import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAuth, useBookings, useVillas } from "../context/contexts";
import { newMessagesNote } from "../../lib/messages.js";
import { bookingPath, checkoutPath, villaPath } from "../utils/paths";
import useGuestCancel from "../hooks/useGuestCancel";
import CancelBookingDialog from "../components/CancelBookingDialog";
import { User, Mail, Ban, Star, CreditCard } from "lucide-react";

export default function GuestDashboard() {
  const { currentUser } = useAuth();
  const { bookings, bookingsStatus, reloadBookings } = useBookings();
  const { villaConfigs } = useVillas();
  const navigate = useNavigate();
  // The list again each time this page opens: messages read on a booking's
  // page meanwhile no longer count as new (PLAN #92).
  useEffect(() => {
    void reloadBookings();
  }, [reloadBookings]);
  const [successMsg, setSuccessMsg] = useState("");
  // Cancelling, with the refund it would give (P3-1), and what the server
  // answered, with what happened to the refund (P3-2).
  const guestCancel = useGuestCancel((message, result) => {
    setSuccessMsg(message);
    setTimeout(() => setSuccessMsg(""), result?.ok ? 10000 : 8000);
  });

  if (!currentUser) {
    return (
      <div
        className="container"
        style={{ padding: "80px 0", textAlign: "center" }}
      >
        <h2>Access Denied</h2>
        <p>Please sign in to view your guest dashboard.</p>
      </div>
    );
  }

  // Filter bookings for this guest
  const guestBookings = bookings.filter(
    (b) => b.userEmail === currentUser.email,
  );

  const statusStyles = {
    Confirmed: {
      backgroundColor: "rgba(19, 46, 39, 0.1)",
      color: "var(--primary)",
    },
    Pending: {
      backgroundColor: "rgba(37, 99, 235, 0.1)",
      color: "#2563EB",
    },
    Completed: {
      backgroundColor: "rgba(19, 46, 39, 0.1)",
      color: "var(--secondary)",
    },
    Cancelled: {
      backgroundColor: "rgba(231, 111, 81, 0.1)",
      color: "var(--accent)",
    },
  };

  const goToVilla = (villaId) => {
    navigate(villaPath(villaId));
  };

  return (
    <div
      className="container animate-fade-in"
      style={{ padding: "40px 24px 100px" }}
    >
      <div className="flex align-center gap-2" style={{ marginBottom: "12px" }}>
        <span
          style={{
            color: "var(--secondary)",
            fontWeight: "700",
            textTransform: "uppercase",
            letterSpacing: "2px",
            fontSize: "13px",
          }}
        >
          My Account
        </span>
      </div>
      <h2 style={{ fontSize: "36px", marginBottom: "40px" }}>
        Guest Dashboard
      </h2>

      {successMsg && (
        <div
          style={{
            backgroundColor: "rgba(231, 111, 81, 0.1)",
            borderLeft: "4px solid var(--accent)",
            color: "var(--accent)",
            padding: "16px",
            borderRadius: "var(--border-radius-sm)",
            fontSize: "15px",
            marginBottom: "30px",
            fontWeight: "600",
          }}
        >
          {successMsg}
        </div>
      )}

      <div className="grid grid-cols-3 gap-4" style={{ alignItems: "start" }}>
        {/* Left Side: Profile Card */}
        <div
          className="card"
          style={{ display: "flex", flexDirection: "column", gap: "24px" }}
        >
          <h3
            style={{
              fontSize: "20px",
              borderBottom: "1px solid var(--gray-200)",
              paddingBottom: "12px",
            }}
          >
            Profile Details
          </h3>

          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "12px",
              padding: "10px 0",
            }}
          >
            <div
              style={{
                width: "80px",
                height: "80px",
                borderRadius: "50%",
                backgroundColor: "var(--primary)",
                color: "var(--secondary)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: "32px",
                fontWeight: "bold",
                boxShadow: "var(--shadow-md)",
              }}
            >
              {currentUser.name.charAt(0)}
            </div>
            <div>
              <strong
                style={{
                  display: "block",
                  fontSize: "18px",
                  textAlign: "center",
                }}
              >
                {currentUser.name}
              </strong>
              <span
                style={{
                  fontSize: "13px",
                  color: "var(--gray-500)",
                  textTransform: "uppercase",
                  letterSpacing: "1px",
                  display: "block",
                  textAlign: "center",
                }}
              >
                {currentUser.role} Account
              </span>
            </div>
          </div>

          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "16px",
              fontSize: "14.5px",
              color: "var(--gray-800)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <User size={18} style={{ color: "var(--secondary)" }} />
              <div>
                <span
                  style={{
                    display: "block",
                    fontSize: "11px",
                    color: "var(--gray-500)",
                    textTransform: "uppercase",
                  }}
                >
                  Full Name
                </span>
                <strong>{currentUser.name}</strong>
              </div>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <Mail size={18} style={{ color: "var(--secondary)" }} />
              <div>
                <span
                  style={{
                    display: "block",
                    fontSize: "11px",
                    color: "var(--gray-500)",
                    textTransform: "uppercase",
                  }}
                >
                  Email Address
                </span>
                <strong>{currentUser.email}</strong>
              </div>
            </div>
          </div>
        </div>

        {/* Right Side: Bookings History */}
        <div
          style={{
            gridColumn: "span 2",
            display: "flex",
            flexDirection: "column",
            gap: "24px",
          }}
        >
          <div className="card">
            <h3
              style={{
                fontSize: "20px",
                marginBottom: "24px",
                borderBottom: "1px solid var(--gray-200)",
                paddingBottom: "12px",
              }}
            >
              Your Reservations
            </h3>

            {guestBookings.length === 0 ? (
              <div
                style={{
                  padding: "40px 0",
                  textAlign: "center",
                  color: "var(--gray-500)",
                }}
              >
                <p style={{ marginBottom: "16px" }}>
                  {bookingsStatus === "error"
                    ? "We couldn't load your bookings. Please refresh the page."
                    : bookingsStatus === "ready"
                      ? "You don't have any bookings yet."
                      : "Loading your bookings..."}
                </p>
              </div>
            ) : (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "20px",
                }}
              >
                {guestBookings.map((booking) => {
                  const isConfirmed = booking.status === "Confirmed";
                  const isCompleted = booking.status === "Completed";
                  // A hold with time left can still be paid for.
                  const isPending = booking.status === "Pending";
                  const badgeStyle =
                    statusStyles[booking.status] || statusStyles.Cancelled;
                  // The host's messages not read yet, read on the booking's page (#92).
                  const messagesNote = newMessagesNote(booking.unreadMessages);

                  return (
                    <div
                      key={booking.id}
                      style={{
                        border: "1px solid var(--gray-200)",
                        borderRadius: "var(--border-radius-md)",
                        overflow: "hidden",
                        backgroundColor: "var(--neutral-white)",
                      }}
                    >
                      {/* Top bar with booking reference & status */}
                      <div
                        className="flex justify-between align-center"
                        style={{
                          padding: "12px 20px",
                          backgroundColor: "var(--gray-100)",
                          borderBottom: "1px solid var(--gray-200)",
                        }}
                      >
                        <div
                          style={{ fontSize: "13px", color: "var(--gray-500)" }}
                        >
                          Booking{" "}
                          <Link to={bookingPath(booking.bookingNumber)} style={{ color: "var(--primary)" }}>
                            <strong>{booking.bookingNumber}</strong>
                          </Link>
                          {messagesNote && (
                            <>
                              {" · "}
                              <Link
                                to={`${bookingPath(booking.bookingNumber)}#messages`}
                                style={{ color: "#2563EB", fontWeight: 600 }}
                              >
                                <Mail size={13} style={{ verticalAlign: "-2px", marginRight: "4px" }} />
                                {messagesNote}
                              </Link>
                            </>
                          )}
                        </div>
                        <span
                          style={{
                            padding: "4px 12px",
                            borderRadius: "20px",
                            fontSize: "12px",
                            fontWeight: "bold",
                            ...badgeStyle,
                          }}
                        >
                          {booking.status}
                        </span>
                      </div>

                      {/* Content details */}
                      <div
                        style={{
                          padding: "20px",
                          display: "grid",
                          gridTemplateColumns: "1.5fr 1fr 1fr",
                          gap: "16px",
                          alignItems: "center",
                        }}
                      >
                        <div>
                          <strong
                            style={{
                              display: "block",
                              fontSize: "16px",
                              color: "var(--primary)",
                            }}
                          >
                            {booking.villaName}
                          </strong>
                          {/* The villa's own location (its content settings, #84). */}
                          {villaConfigs[booking.villaId]?.location && (
                            <span
                              style={{
                                fontSize: "12.5px",
                                color: "var(--gray-500)",
                                display: "block",
                                marginTop: "2px",
                              }}
                            >
                              {villaConfigs[booking.villaId].location}
                            </span>
                          )}
                        </div>

                        <div>
                          <div
                            style={{
                              fontSize: "12px",
                              color: "var(--gray-500)",
                            }}
                          >
                            DATES
                          </div>
                          <strong
                            style={{
                              fontSize: "14px",
                              color: "var(--gray-800)",
                            }}
                          >
                            {booking.checkIn} → {booking.checkOut}
                          </strong>
                        </div>

                        <div style={{ textAlign: "right" }}>
                          <div
                            style={{
                              fontSize: "12px",
                              color: "var(--gray-500)",
                            }}
                          >
                            TOTAL PRICE
                          </div>
                          <strong
                            style={{
                              fontSize: "18px",
                              color: "var(--primary)",
                            }}
                          >
                            ${booking.totalPrice}
                          </strong>
                        </div>
                      </div>

                      {/* Bottom actions */}
                      {isConfirmed ? (
                        <div
                          style={{
                            padding: "12px 20px",
                            borderTop: "1px solid var(--gray-100)",
                            display: "flex",
                            justifyContent: "flex-end",
                            backgroundColor: "var(--neutral-white)",
                          }}
                        >
                          <button
                            className="btn btn-danger"
                            onClick={() => guestCancel.start(booking)}
                            disabled={guestCancel.busy}
                            style={{
                              padding: "8px 16px",
                              fontSize: "12px",
                              display: "flex",
                              alignItems: "center",
                              gap: "6px",
                            }}
                          >
                            <Ban size={14} /> Cancel Reservation
                          </button>
                        </div>
                      ) : isPending ? (
                        <div
                          style={{
                            padding: "12px 20px",
                            borderTop: "1px solid var(--gray-100)",
                            display: "flex",
                            justifyContent: "flex-end",
                            backgroundColor: "var(--neutral-white)",
                          }}
                        >
                          <button
                            className="btn btn-primary"
                            onClick={() => navigate(checkoutPath(booking.id))}
                            style={{
                              padding: "8px 16px",
                              fontSize: "12px",
                              display: "flex",
                              alignItems: "center",
                              gap: "6px",
                            }}
                          >
                            <CreditCard size={14} /> Continue to payment
                          </button>
                        </div>
                      ) : isCompleted ? (
                        <div
                          style={{
                            padding: "12px 20px",
                            borderTop: "1px solid var(--gray-100)",
                            display: "flex",
                            justifyContent: "flex-end",
                            backgroundColor: "var(--neutral-white)",
                          }}
                        >
                          <button
                            className="btn btn-secondary"
                            onClick={() => goToVilla(booking.villaId)}
                            style={{
                              padding: "8px 16px",
                              fontSize: "12px",
                              display: "flex",
                              alignItems: "center",
                              gap: "6px",
                            }}
                          >
                            <Star size={14} /> Write a Review
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      <CancelBookingDialog
        cancelling={guestCancel.cancelling}
        onKeep={guestCancel.keep}
        onConfirm={guestCancel.confirm}
      />
    </div>
  );
}
