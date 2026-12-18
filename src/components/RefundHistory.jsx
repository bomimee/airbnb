import { useContext, useEffect, useState } from "react";
import { Receipt } from "lucide-react";
import { AppContext } from "../context/AppContextStore";

// The host's refund history (PLAN P3-7): payments with a refund that finished
// in the last 90 days. For each, what the guest got back, and the PayPal fee
// the host did not get back: the fee PayPal took on the payment less what it
// gave back with the refunds. A fee PayPal did not report shows as unknown, to
// check in PayPal. The server computes every amount and total; this only shows
// them. Host only (HostDashboard). `reloadKey` changes after a cancel, to show
// its refund.

const box = {
  padding: "12px 14px",
  borderRadius: "12px",
  fontSize: "13px",
  marginBottom: "24px",
  backgroundColor: "var(--neutral-white)",
  border: "1px solid var(--gray-200)",
};
const money = (amount, currency) => (currency === "USD" ? `$${amount.toFixed(2)}` : `${amount} ${currency}`);
const known = (amount, currency) => (amount === null ? "알 수 없음(PayPal에서 확인)" : money(amount, currency));
const KIND = { cancellation: "취소 환불", unconfirmed_payment: "확정되지 않은 결제의 전액 환불", external: "PayPal에서 직접 한 환불" };
const formatTime = (value) => (value ? new Date(value).toLocaleString() : "");

export default function RefundHistory({ reloadKey = 0 }) {
  const { apiRequest } = useContext(AppContext);
  const [history, setHistory] = useState({ totals: [], payments: [], truncated: false });

  useEffect(() => {
    let current = true;
    apiRequest("/api/payments/refunds?days=90").then((res) => {
      if (current && res.ok) setHistory({ totals: res.data.totals || [], payments: res.data.payments || [], truncated: Boolean(res.data.truncated) });
    });
    return () => {
      current = false;
    };
  }, [apiRequest, reloadKey]);

  const { totals, payments, truncated } = history;
  if (payments.length === 0) return null;
  return (
    <details style={box}>
      <summary style={{ cursor: "pointer", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
        <Receipt size={16} />
        <strong>환불 내역 (최근 90일)</strong>
        {totals.map((total) => (
          <span key={total.currency} style={{ color: "var(--gray-700)" }}>
            · 게스트 환불액 {money(total.refunded, total.currency)} · 돌려받지 못한 PayPal 수수료 {known(total.feeKept, total.currency)}
          </span>
        ))}
      </summary>
      <ul style={{ margin: "10px 0 0", paddingLeft: "20px", display: "flex", flexDirection: "column", gap: "10px" }}>
        {payments.map((payment) => (
          <li key={payment.paymentId}>
            예약 {payment.bookingNumber} · 결제 {money(payment.charged, payment.currency)} · PayPal 수수료 {known(payment.fee, payment.currency)}
            <ul style={{ margin: "4px 0", paddingLeft: "18px", color: "var(--gray-700)" }}>
              {payment.refunds.map((refund) => (
                <li key={refund.id}>
                  {formatTime(refund.refundedAt)} · {KIND[refund.kind] || refund.kind} · 게스트에게 {money(refund.amount, payment.currency)} · 돌려받은
                  수수료 {known(refund.feeReturned, payment.currency)}
                </li>
              ))}
            </ul>
            게스트 환불액 <strong>{money(payment.refunded, payment.currency)}</strong> · 돌려받지 못한 PayPal 수수료{" "}
            <strong>{known(payment.feeKept, payment.currency)}</strong>
          </li>
        ))}
      </ul>
      <div style={{ marginTop: "8px", color: "var(--gray-500)" }}>
        돌려받지 못한 PayPal 수수료는 결제 때 PayPal이 가져간 수수료 중 환불 때 돌려주지 않은 금액입니다. 일부만 환불한 결제는 호스트가 받은 몫의
        수수료도 여기에 들어갑니다. 최근 90일 안에 환불이 끝난 결제를 보여 주고, 그 결제의 더 이전 환불도 함께 셉니다. 끝난 환불만 보입니다. 끝나지
        않은 환불은 위 목록에 있습니다.
        {truncated && " 가장 최근 200건만 보이며, 합계도 그 200건 기준입니다."}
      </div>
    </details>
  );
}
