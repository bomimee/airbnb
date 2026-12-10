import React, { useContext } from "react";
import { AppContext } from "../context/AppContextStore";
import { ChevronLeft, CreditCard, Info } from "lucide-react";

// Checkout. Stripe was removed (PLAN P0-5); PayPal checkout arrives in P3-3.
// Until then this page shows the summary only and reserves nothing.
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
              <Info size={20} style={{ color: "var(--secondary)" }} />
              <h3 style={{ fontSize: "18px", fontWeight: "600" }}>
                Online payment is not available yet
              </h3>
            </div>
            <p
              style={{
                color: "var(--gray-500)",
                fontSize: "14.5px",
                lineHeight: "1.6",
              }}
            >
              We are setting up secure online payment. These dates are{" "}
              <strong>not reserved</strong> and you have not been charged.
              Please check back soon.
            </p>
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
              <span>Estimated Total</span>
              <span>${currentReservation.grandTotal}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
