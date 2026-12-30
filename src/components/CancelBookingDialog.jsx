import { createPortal } from "react-dom";
import useDialog from "../hooks/useDialog";
import { formatUsd } from "../utils/villaHelpers";

// Asks a guest to confirm cancelling their booking, with the refund the server
// says it would give (useGuestCancel's `cancelling`). On document.body: a
// page's fade-in animation would otherwise hold position: fixed inside it.
export default function CancelBookingDialog({ cancelling, onKeep, onConfirm }) {
  const dialog = useDialog(Boolean(cancelling), onKeep);
  if (!cancelling) return null;
  const { preview } = cancelling;
  return createPortal(
    <div
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        width: "100%",
        height: "100%",
        backgroundColor: "rgba(19, 46, 39, 0.4)",
        backdropFilter: "blur(4px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1100,
        padding: "20px",
      }}
    >
      <div
        className="card"
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Cancel Reservation?"
        style={{
          width: "100%",
          maxWidth: "400px",
          textAlign: "center",
          padding: "30px",
        }}
      >
        <h4
          style={{
            fontSize: "20px",
            color: "var(--primary)",
            marginBottom: "12px",
          }}
        >
          Cancel Reservation?
        </h4>
        <div
          style={{
            color: "var(--gray-500)",
            fontSize: "14.5px",
            marginBottom: "24px",
            lineHeight: 1.6,
          }}
        >
          {!preview ? (
            <p>Checking your refund…</p>
          ) : preview.canCancel ? (
            <>
              {cancelling.changed && (
                <p style={{ marginBottom: "8px", color: "var(--accent)", fontWeight: 600 }}>
                  The refund has changed since you opened this. Please check it again.
                </p>
              )}
              <p>
                Cancel booking <strong>{cancelling.bookingNumber}</strong>? This cannot be undone.
              </p>
              <p style={{ marginTop: "8px", color: "var(--primary)" }}>
                {preview.reason}
                {preview.refundAmount > 0 && (
                  <>
                    {" "}
                    Refund: <strong>{formatUsd(preview.refundAmount)}</strong>
                  </>
                )}
              </p>
            </>
          ) : (
            <p>{preview.reason}</p>
          )}
        </div>
        <div className="flex gap-2" style={{ width: "100%" }}>
          <button className="btn btn-secondary" onClick={onKeep} style={{ flex: 1 }}>
            {preview && !preview.canCancel ? "Close" : "No, Keep It"}
          </button>
          {preview?.canCancel && (
            <button className="btn btn-danger" onClick={onConfirm} style={{ flex: 1 }}>
              Yes, Cancel Booking
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
