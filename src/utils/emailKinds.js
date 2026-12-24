// The booking emails (PLAN P4-3, lib/mailer/bookingEmails.js), as the host's
// screens name them.
export const EMAIL_KIND_NAMES = {
  booking_confirmed: "예약 확정 메일",
  payment_receipt: "결제 영수증",
  booking_cancelled: "취소 안내",
  refund_sent: "환불 완료 안내",
  pre_arrival: "체크인 안내",
  host_new_booking: "새 예약 알림",
  host_booking_cancelled: "예약 취소 알림",
  message_to_guest: "호스트 메시지 알림(게스트에게)",
  message_to_host: "게스트 메시지 알림",
  host_payment_attention: "결제 확인 알림",
};

// When each guest email goes out and what it carries besides the host's
// opening paragraph.
export const GUEST_EMAIL_WHEN = {
  booking_confirmed: "결제로 예약이 확정되면 보냅니다. 예약 번호, 날짜와 체크인·체크아웃 시간, 요금 내역, 취소 정책, 주소, 예약 페이지 링크가 함께 갑니다.",
  payment_receipt: "결제가 끝나면 확정 메일과 함께 보냅니다. 결제 금액·날짜·수단과 요금 내역이 함께 갑니다.",
  booking_cancelled: "확정된 예약이 취소되면 보냅니다. 누가 취소했는지와 환불 금액·방법이 함께 갑니다.",
  refund_sent: "PayPal이 환불을 끝냈다고 알린 뒤에 보냅니다. 환불 금액이 함께 갑니다.",
  pre_arrival: "체크인 하루 전에 한 번 보냅니다(예약이 확정된 지 하루가 안 됐으면 확정 메일에 같은 내용이 있어 보내지 않습니다). 날짜·시간·주소가 함께 갑니다.",
};
