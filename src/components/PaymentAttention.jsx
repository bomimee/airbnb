import { useEffect, useState } from "react";
import { AlertTriangle, Check, RefreshCw } from "lucide-react";
import { useAuth } from "../context/contexts";

// What needs the host about payments (PLAN P3-2, #46): refunds the site could
// not finish (failed, or still waiting for PayPal's answer), with a button to
// send them again, PayPal events kept for a person (a refund made in
// PayPal's dashboard, a dispute, a capture that could not be read), and
// payments PayPal never answered about in a day after a capture call that got
// no answer (#148): the money may have been taken; the host takes one off
// the list once checked in PayPal (#153). Host only
// (HostDashboard). `reloadKey` changes after a cancel, to show its refund. A
// failed refund shows what a retry would send: less what was refunded in
// PayPal since, and gone once that covers it.

const warningBox = {
  padding: "12px 14px",
  borderRadius: "12px",
  fontSize: "13px",
  marginBottom: "12px",
  backgroundColor: "rgba(231, 111, 81, 0.12)",
  color: "var(--accent)",
  border: "1px solid rgba(231, 111, 81, 0.25)",
};
const smallButton = { padding: "4px 10px", fontSize: "12px", borderRadius: "6px", display: "inline-flex", alignItems: "center", gap: "6px" };

const money = (amount, currency) => (currency === "USD" ? `$${amount.toFixed(2)}` : `${amount} ${currency}`);
const KIND = { cancellation: "취소 환불", unconfirmed_payment: "확정되지 않은 결제의 전액 환불" };
const STATUS = { failed: "실패", pending: "대기 중" };
const EVENT = {
  refund_not_ours: "PayPal에서 직접 한 환불",
  refund_failed: "PayPal에서 실패한 환불",
  needs_host_attention: "분쟁 또는 결제 취소(reversal)",
  booking_mismatch: "다른 예약을 가리키는 결제",
  payment_not_found: "이 사이트의 결제와 맞지 않는 PayPal 결제",
  capture_status_unexpected: "알 수 없는 결제 상태",
  capture_amount_unreadable: "금액을 읽을 수 없는 결제",
};
const formatTime = (value) => (value ? new Date(value).toLocaleString() : "");

export default function PaymentAttention({ reloadKey = 0 }) {
  const { apiRequest } = useAuth();
  const [found, setFound] = useState({ refunds: [], events: [], unansweredCaptures: [], capturesTruncated: false });
  const [reloads, setReloads] = useState(0);
  const [busy, setBusy] = useState(null); // the refund id being sent again, or "capture:<payment id>" being checked off
  const [message, setMessage] = useState(null); // { kind: "ok" | "error", text }
  const [confirming, setConfirming] = useState(null); // the payment id asked "checked?" about

  useEffect(() => {
    let current = true;
    apiRequest("/api/payments/attention").then((res) => {
      if (current && res.ok)
        setFound({
          refunds: res.data.refunds || [],
          events: res.data.events || [],
          unansweredCaptures: res.data.unansweredCaptures || [],
          capturesTruncated: Boolean(res.data.unansweredCapturesTruncated),
        });
    });
    return () => {
      current = false;
    };
  }, [apiRequest, reloadKey, reloads]);

  const retry = async (refund) => {
    setBusy(refund.id);
    setMessage(null);
    const res = await apiRequest(`/api/refunds/${refund.id}/retry`, { method: "POST", body: { expectedAmount: refund.amount } });
    setBusy(null);
    if (res.data.code === "AMOUNT_CHANGED") {
      setMessage({
        kind: "error",
        text: `${refund.bookingNumber}: 그사이 PayPal에서 일부가 환불되어 보낼 금액이 ${money(res.data.amount, refund.currency)}(으)로 바뀌었습니다. 확인하고 다시 눌러 주세요.`,
      });
    } else if (!res.ok) {
      setMessage({ kind: "error", text: `다시 보내지 못했습니다: ${res.data.error || "서버에 연결하지 못했습니다."}` });
    } else {
      const sent = res.data.refund;
      const text =
        sent.status === "succeeded"
          ? `${refund.bookingNumber}: ${money(sent.amount, sent.currency)} 환불을 보냈습니다.`
          : sent.status === "failed"
            ? `${refund.bookingNumber}: PayPal이 이번에도 환불을 거절했습니다. PayPal에서 직접 환불해 주세요.`
            : `${refund.bookingNumber}: PayPal 응답을 기다리는 중입니다. 잠시 뒤 다시 확인하세요.`;
      setMessage({ kind: sent.status === "succeeded" ? "ok" : "error", text });
    }
    setReloads((n) => n + 1);
  };

  // The host checked this payment's order in PayPal (#153): off the list,
  // for the call shown. The payment itself is left as it is.
  const checkedInPayPal = async (payment) => {
    setConfirming(null);
    setBusy(`capture:${payment.paymentId}`);
    setMessage(null);
    const res = await apiRequest(`/api/payments/${payment.paymentId}/unanswered-checked`, {
      method: "POST",
      body: { unansweredAt: payment.unansweredAt },
    });
    setBusy(null);
    if (res.data.code === "CAPTURE_CHANGED") {
      setMessage({ kind: "error", text: `${payment.bookingNumber}: 그사이 이 결제가 바뀌었습니다. 목록을 다시 확인해 주세요.` });
    } else if (!res.ok) {
      setMessage({ kind: "error", text: `목록에서 내리지 못했습니다: ${res.data.error || "서버에 연결하지 못했습니다."}` });
    } else {
      setMessage({ kind: "ok", text: `${payment.bookingNumber}: PayPal 주문 ${payment.orderId}을(를) 확인한 것으로 기록하고 목록에서 내렸습니다.` });
    }
    setReloads((n) => n + 1);
  };

  const { refunds, events, unansweredCaptures, capturesTruncated } = found;
  if (refunds.length === 0 && events.length === 0 && unansweredCaptures.length === 0 && !message) return null;
  return (
    <div style={{ marginBottom: "24px" }}>
      {message && (
        <div
          role="status"
          style={{
            ...warningBox,
            ...(message.kind === "ok" ? { backgroundColor: "rgba(19, 46, 39, 0.08)", color: "var(--primary)", border: "1px solid rgba(19, 46, 39, 0.15)" } : {}),
          }}
        >
          {message.text}
        </div>
      )}
      {refunds.length > 0 && (
        <div style={warningBox} role="alert">
          <strong style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
            <AlertTriangle size={16} /> 끝나지 않은 환불
          </strong>
          <ul style={{ margin: 0, paddingLeft: "20px", display: "flex", flexDirection: "column", gap: "6px" }}>
            {refunds.map((refund) => (
              <li key={refund.id}>
                예약 {refund.bookingNumber} · {KIND[refund.kind] || refund.kind} {money(refund.amount, refund.currency)} ·{" "}
                {STATUS[refund.status] || refund.status}
                {refund.attempt > 0 ? ` (재시도 ${refund.attempt}회)` : ""}
                {refund.lastError ? <span style={{ color: "var(--gray-700)" }}> — {refund.lastError}</span> : null}
                <span style={{ color: "var(--gray-500)" }}> · {formatTime(refund.updatedAt)}</span>{" "}
                {refund.canRetry ? (
                  <button className="btn btn-secondary" style={smallButton} disabled={busy !== null} onClick={() => retry(refund)}>
                    <RefreshCw size={12} /> {busy === refund.id ? "보내는 중…" : `${money(refund.amount, refund.currency)} 다시 보내기`}
                  </button>
                ) : (
                  <span style={{ color: "var(--gray-700)" }}>
                    {refund.provider !== "paypal"
                      ? `(${refund.provider} 결제라 이 사이트에서 보낼 수 없습니다. ${refund.provider}에서 직접 환불해 주세요.)`
                      : refund.status === "pending" && refund.providerRefundId
                        ? "(PayPal이 처리 중입니다. 끝나면 자동으로 반영됩니다.)"
                        : refund.externalPending
                          ? "(PayPal에서 직접 한 이 결제의 환불을 PayPal이 아직 처리 중입니다. 끝난 뒤 남은 금액을 다시 보낼 수 있습니다.)"
                          : "(온라인 결제가 꺼져 있어 지금은 보낼 수 없습니다.)"}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {unansweredCaptures.length > 0 && (
        <div style={warningBox} role="alert">
          <strong style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
            <AlertTriangle size={16} /> PayPal의 답을 받지 못한 결제
          </strong>
          <ul style={{ margin: 0, paddingLeft: "20px", display: "flex", flexDirection: "column", gap: "6px" }}>
            {unansweredCaptures.map((payment) => (
              <li key={payment.paymentId}>
                예약 {payment.bookingNumber} · PayPal 주문 {payment.orderId} · {money(payment.amount, payment.currency)}
                <span style={{ color: "var(--gray-500)" }}> · {formatTime(payment.unansweredAt)}</span>{" "}
                {confirming === payment.paymentId ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                    <strong>PayPal에서 주문 {payment.orderId}을(를) 확인했나요? 내리면 다시 보이지 않습니다.</strong>
                    <button className="btn btn-secondary" style={smallButton} disabled={busy !== null} onClick={() => checkedInPayPal(payment)}>
                      <Check size={12} /> 확인했음, 내리기
                    </button>
                    <button className="btn btn-secondary" style={smallButton} onClick={() => setConfirming(null)}>
                      취소
                    </button>
                  </span>
                ) : (
                  <button
                    className="btn btn-secondary"
                    style={smallButton}
                    disabled={busy !== null}
                    onClick={() => setConfirming(payment.paymentId)}
                  >
                    <Check size={12} /> {busy === `capture:${payment.paymentId}` ? "기록하는 중…" : "PayPal에서 확인함 · 목록에서 내리기"}
                  </button>
                )}
              </li>
            ))}
          </ul>
          {capturesTruncated && (
            <div style={{ marginTop: "6px", fontWeight: 600 }}>
              목록이 길어 가장 최근 것만 보입니다. 확인한 것을 내리면 더 오래된 것이 보입니다.
            </div>
          )}
          <div style={{ marginTop: "6px" }}>
            결제 요청에 PayPal이 답하지 않았고, 하루 동안 다시 물어도 답을 받지 못했습니다. 이 사이트는 더 묻지 않습니다. PayPal에서
            이 주문에 돈이 잡혔는지 확인해 주세요. 잡혔다면 PayPal에서 환불하거나 게스트에게 연락해 주세요. 확인한 뒤 버튼을 누르면
            목록에서 내립니다(결제 기록은 바뀌지 않습니다).
          </div>
        </div>
      )}
      {events.length > 0 && (
        <div style={warningBox} role="alert">
          <strong style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
            <AlertTriangle size={16} /> PayPal에서 확인할 일 (최근 90일)
          </strong>
          <ul style={{ margin: 0, paddingLeft: "20px" }}>
            {events.map((event) => (
              <li key={event.id}>
                {EVENT[event.outcome] || event.outcome}
                {event.bookingNumber ? ` · 예약 ${event.bookingNumber}` : ""} · {event.type}
                <span style={{ color: "var(--gray-500)" }}> · {formatTime(event.receivedAt)}</span>
              </li>
            ))}
          </ul>
          <div style={{ marginTop: "6px" }}>
            PayPal에서 직접 한 환불은 해당 결제에 기록됩니다. 이후 취소와 실패한 환불의 다시 보내기는 그만큼 빼고 보냅니다.
          </div>
        </div>
      )}
    </div>
  );
}
