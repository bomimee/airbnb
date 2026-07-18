import React, { useContext, useState, useEffect } from "react";
import { AppContext } from "../context/AppContextStore";
import {
  ShieldCheck,
  ChevronLeft,
  CreditCard,
  Award,
  CheckCircle2,
  Ticket,
  Loader2,
} from "lucide-react";
import { loadStripe } from "@stripe/stripe-js";
import {
  Elements,
  CardElement,
  useStripe,
  useElements,
} from "@stripe/react-stripe-js";

const stripePromise = loadStripe(
  import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY || "",
);

function PaymentForm() {
  const stripe = useStripe();
  const elements = useElements();
  const {
    currentReservation,
    setCurrentView,
    setCurrentReservation,
    currentUser,
    authToken,
    fetchBookings,
  } = useContext(AppContext);

  const [errors, setErrors] = useState({});
  const [paymentStatus, setPaymentStatus] = useState("idle");
  const [processingMsg, setProcessingMsg] = useState("");
  const [confirmedBookingId, setConfirmedBookingId] = useState("");

  const handlePay = async (e) => {
    e.preventDefault();

    if (!stripe || !elements) {
      setErrors({ card: "Stripe is not ready. Please try again." });
      return;
    }

    const cardElement = elements.getElement(CardElement);
    if (!cardElement) {
      setErrors({ card: "Card information is required." });
      return;
    }

    setErrors({});

    let paymentMethod;
    try {
      const result = await stripe.createPaymentMethod({
        type: "card",
        card: cardElement,
      });
      if (result.error) {
        throw new Error(result.error.message);
      }
      paymentMethod = result.paymentMethod;
    } catch (err) {
      setErrors({ card: err.message });
      return;
    }

    setPaymentStatus("processing");
    setProcessingMsg("Creating secure payment...");

    try {
      const resp = await fetch(
        `${import.meta.env.VITE_API_BASE_URL || "http://localhost:4000"}/api/payments/create-payment-intent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${localStorage.getItem("sentilow_auth_token")}`,
          },
          body: JSON.stringify({
            villaId: currentReservation.villaId,
            checkInDate: currentReservation.checkIn,
            checkOutDate: currentReservation.checkOut,
            guests: currentReservation.guests,
            nights: currentReservation.nights || 1,
            pricePerNight:
              currentReservation.accommodationTotal /
              Math.max(1, currentReservation.nights || 1),
            totalAmount: currentReservation.grandTotal,
            currency: "USD",
          }),
        },
      );

      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        let msg = "Payment failed. Please try again.";
        try {
          const json = JSON.parse(text);
          msg = json.error || msg;
        } catch {}
        throw new Error(msg);
      }

      const payload = await resp.json();

      setProcessingMsg("Confirming payment...");

      const { error, paymentIntent } = await stripe.confirmCardPayment(
        payload.clientSecret,
        { payment_method: paymentMethod.id },
      );

      if (error) {
        throw new Error(error.message || "Payment failed");
      }

      if (paymentIntent.status === "succeeded") {
        setConfirmedBookingId(payload.bookingId);
        fetchBookings(currentUser, authToken, currentUser.email);
        setPaymentStatus("success");
      } else {
        throw new Error("Payment was not completed. Please try again.");
      }
    } catch (err) {
      console.error("Payment failed:", err);
      setErrors({ card: err.message || "Payment failed. Please try again." });
      setPaymentStatus("idle");
    }
  };

  if (paymentStatus === "success") {
    return (
      <div
        className="container animate-fade-in"
        style={{ padding: "60px 24px 100px", maxWidth: "650px" }}
      >
        <div
          className="card"
          style={{
            padding: "40px",
            textAlign: "center",
            display: "flex",
            flexDirection: "column",
            gap: "30px",
            alignItems: "center",
          }}
        >
          <div
            style={{
              color: "var(--primary)",
              backgroundColor: "rgba(19, 46, 39, 0.1)",
              padding: "20px",
              borderRadius: "50%",
              display: "flex",
            }}
          >
            <CheckCircle2 size={50} style={{ color: "var(--primary)" }} />
          </div>

          <div>
            <h2
              style={{
                fontSize: "32px",
                color: "var(--primary)",
                marginBottom: "8px",
              }}
            >
              Booking Confirmed!
            </h2>
            <p style={{ color: "var(--gray-500)", fontSize: "15px" }}>
              Your tropical stay at {currentReservation.villaName} has been
              secured.
            </p>
          </div>

          <div
            className="glass"
            style={{
              width: "100%",
              backgroundColor: "var(--gray-100)",
              borderRadius: "var(--border-radius-md)",
              padding: "24px",
              textAlign: "left",
              display: "flex",
              flexDirection: "column",
              gap: "12px",
              border: "1px solid var(--gray-300)",
              fontSize: "14px",
              color: "var(--gray-800)",
            }}
          >
            <div
              className="flex justify-between"
              style={{
                borderBottom: "1px dashed var(--gray-300)",
                paddingBottom: "10px",
                color: "var(--primary)",
                fontWeight: "bold",
              }}
            >
              <span className="flex align-center gap-1">
                <Ticket size={16} /> Booking Reference
              </span>
              <span>{confirmedBookingId}</span>
            </div>

            <div className="flex justify-between">
              <span>Villa</span>
              <strong style={{ color: "var(--primary)" }}>
                {currentReservation.villaName}
              </strong>
            </div>

            <div className="flex justify-between">
              <span>Check-In</span>
              <strong style={{ color: "var(--primary)" }}>
                {currentReservation.checkIn}
              </strong>
            </div>

            <div className="flex justify-between">
              <span>Check-Out</span>
              <strong style={{ color: "var(--primary)" }}>
                {currentReservation.checkOut}
              </strong>
            </div>

            <div className="flex justify-between">
              <span>Guests</span>
              <strong style={{ color: "var(--primary)" }}>
                {currentReservation.guests} Guests
              </strong>
            </div>

            <div
              className="flex justify-between"
              style={{
                borderTop: "1px solid var(--gray-300)",
                paddingTop: "10px",
                fontWeight: "bold",
                fontSize: "16px",
                color: "var(--primary)",
              }}
            >
              <span>Total Paid</span>
              <span>${currentReservation.grandTotal}</span>
            </div>
          </div>

          <div
            style={{
              fontSize: "13px",
              color: "var(--gray-500)",
              lineHeight: "1.6",
            }}
          >
            A confirmation receipt, check-in instructions, and packing
            guidelines have been sent to{" "}
            <strong>{currentReservation.userEmail}</strong>.
          </div>

          <div className="flex gap-2" style={{ width: "100%" }}>
            <button
              className="btn btn-secondary"
              onClick={() => {
                setCurrentReservation(null);
                setCurrentView("home");
              }}
              style={{ flex: 1 }}
            >
              Back to Home
            </button>
            <button
              className="btn btn-primary"
              onClick={() => {
                setCurrentReservation(null);
                setCurrentView("guest-dashboard");
              }}
              style={{ flex: 1 }}
            >
              My Dashboard
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="container animate-fade-in"
      style={{ padding: "40px 24px 100px" }}
    >
      <button
        onClick={() => setCurrentView(`booking-${currentReservation.villaId}`)}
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
        <ChevronLeft size={20} /> Back to Booking Calendar
      </button>

      {paymentStatus === "processing" ? (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            minHeight: "400px",
            textAlign: "center",
            gap: "24px",
          }}
        >
          <Loader2
            size={50}
            style={{
              color: "var(--primary)",
              animation: "spin 1s linear infinite",
            }}
          />
          <div>
            <h3
              style={{
                fontSize: "22px",
                color: "var(--primary)",
                marginBottom: "8px",
              }}
            >
              Processing Payment...
            </h3>
            <p style={{ color: "var(--gray-500)", fontSize: "15px" }}>
              {processingMsg}
            </p>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4" style={{ alignItems: "start" }}>
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "40px",
              alignItems: "center",
            }}
          >
            <div
              className="card"
              style={{
                padding: "32px",
                width: "100%",
                maxWidth: "400px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  marginBottom: "24px",
                  borderBottom: "1px solid var(--gray-200)",
                  paddingBottom: "12px",
                }}
              >
                <CreditCard size={20} style={{ color: "var(--secondary)" }} />
                <h3 style={{ fontSize: "18px", fontWeight: "600" }}>
                  Payment Details
                </h3>
              </div>

              <form onSubmit={handlePay}>
                <div className="form-group">
                  <label>Card Information</label>
                  <div
                    style={{
                      padding: "12px",
                      border: errors.card
                        ? "1px solid var(--accent)"
                        : "1px solid var(--gray-300)",
                      borderRadius: "var(--border-radius-sm)",
                      backgroundColor: "white",
                    }}
                  >
                    <CardElement
                      options={{
                        style: {
                          base: {
                            fontSize: "16px",
                            color: "#424770",
                            "::placeholder": {
                              color: "#aab7c4",
                            },
                          },
                          invalid: {
                            color: "#e76f51",
                          },
                        },
                      }}
                    />
                  </div>
                  {errors.card && (
                    <span
                      style={{
                        color: "var(--accent)",
                        fontSize: "12px",
                        marginTop: "6px",
                        display: "block",
                      }}
                    >
                      {errors.card}
                    </span>
                  )}
                </div>

                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={!stripe}
                  style={{
                    width: "100%",
                    marginTop: "16px",
                    padding: "14px 0",
                    display: "flex",
                    justifyContent: "center",
                    gap: "8px",
                    opacity: !stripe ? 0.6 : 1,
                    cursor: !stripe ? "not-allowed" : "pointer",
                  }}
                >
                  <ShieldCheck size={18} /> Pay ${currentReservation.grandTotal}{" "}
                  USD
                </button>
              </form>
            </div>
          </div>

          <div className="card">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                marginBottom: "20px",
                borderBottom: "1px solid var(--gray-200)",
                paddingBottom: "12px",
              }}
            >
              <CreditCard size={20} style={{ color: "var(--secondary)" }} />
              <h3 style={{ fontSize: "20px" }}>Booking Summary</h3>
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
              <div className="flex justify-between">
                <span>Villa Selection</span>
                <strong style={{ color: "var(--primary)" }}>
                  {currentReservation.villaName}
                </strong>
              </div>

              <div className="flex justify-between">
                <span>Dates</span>
                <strong style={{ color: "var(--primary)" }}>
                  {currentReservation.checkIn} to {currentReservation.checkOut}
                </strong>
              </div>

              <div className="flex justify-between">
                <span>Total Nights</span>
                <strong style={{ color: "var(--primary)" }}>
                  {currentReservation.nights} Nights
                </strong>
              </div>

              <div className="flex justify-between">
                <span>Guests count</span>
                <strong style={{ color: "var(--primary)" }}>
                  {currentReservation.guests} Guests
                </strong>
              </div>

              <div
                style={{
                  borderTop: "1px solid var(--gray-200)",
                  margin: "10px 0",
                }}
              />

              <div className="flex justify-between">
                <span>Accommodation Rate</span>
                <span>${currentReservation.accommodationTotal}</span>
              </div>

              <div className="flex justify-between">
                <span>Cleaning Service Fee</span>
                <span>${currentReservation.cleaningFee}</span>
              </div>

              <div className="flex justify-between">
                <span>Tax (12%)</span>
                <span>${currentReservation.serviceTax}</span>
              </div>

              <div
                style={{
                  borderTop: "1px solid var(--gray-200)",
                  margin: "10px 0",
                }}
              />

              <div
                className="flex justify-between"
                style={{
                  fontSize: "18px",
                  fontWeight: "800",
                  color: "var(--primary)",
                }}
              >
                <span>Amount Due</span>
                <span>${currentReservation.grandTotal}</span>
              </div>
            </div>

            <div
              className="glass"
              style={{
                marginTop: "30px",
                padding: "16px",
                borderRadius: "var(--border-radius-md)",
                border: "1px dashed var(--gray-300)",
                fontSize: "12px",
                color: "var(--gray-500)",
                display: "flex",
                flexDirection: "column",
                gap: "6px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "4px",
                  fontWeight: "bold",
                  color: "var(--primary)",
                }}
              >
                <Award size={14} style={{ color: "var(--secondary)" }} /> Secure
                Stripe Transaction
              </div>
              <p>
                Your payment is processed securely by Stripe. Card details are
                never stored on our servers.
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function PaymentGateway() {
  const { currentReservation, setCurrentView } = useContext(AppContext);

  if (!currentReservation) {
    return (
      <div
        className="container"
        style={{ padding: "80px 0", textAlign: "center" }}
      >
        <p>No active booking session found.</p>
        <button
          className="btn btn-primary"
          onClick={() => setCurrentView("home")}
        >
          Go Home
        </button>
      </div>
    );
  }

  return (
    <Elements stripe={stripePromise}>
      <PaymentForm />
    </Elements>
  );
}
