import { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { useAuth } from "../context/contexts";
import { SPOOF_ADDRESS, proxyVerdict } from "../utils/proxyCheck";

// Whether TRUST_PROXY fits the proxies in front of the API (PLAN P6-3, 2/4):
// measured from the host's own browser each time the host screen opens (two
// small requests). A wrong setting shows as a warning; otherwise the result
// waits, folded, at the bottom of the list. Host only (HostDashboard).

const box = {
  padding: "12px 14px",
  borderRadius: "12px",
  fontSize: "13px",
  marginBottom: "12px",
};
const warningBox = {
  ...box,
  backgroundColor: "rgba(231, 111, 81, 0.12)",
  color: "var(--accent)",
  border: "1px solid rgba(231, 111, 81, 0.25)",
};
const quietBox = {
  ...box,
  backgroundColor: "rgba(19, 46, 39, 0.05)",
  color: "var(--gray-600, #555)",
  border: "1px solid rgba(19, 46, 39, 0.1)",
};

const setting = (verdict) => `TRUST_PROXY=${verdict.trustProxy === "" ? "(비어 있음)" : verdict.trustProxy}`;

const messageFor = (verdict) => {
  switch (verdict.status) {
    case "ok":
      return `방문자 주소 설정(${setting(verdict)})이 맞습니다. 서버가 본 내 주소는 ${verdict.address}입니다. 인터넷에서 "내 IP 주소"를 검색해 같은 주소인지 한 번 확인하세요.`;
    case "no-proxy":
      return `서버 앞에 프록시가 없습니다(로컬 개발). ${setting(verdict)}.`;
    case "too-low":
      return `${setting(verdict)}이(가) 작습니다. 서버가 프록시의 주소(${verdict.address})를 방문자 주소로 봅니다. 모든 방문자가 로그인과 달력 내보내기의 요청 수 제한을 함께 써서, 한 사람이 제한을 채우면 모두 막힙니다. Render의 sentilow-api 환경변수 TRUST_PROXY를 ${verdict.suggested}(으)로 바꾸세요.`;
    case "too-high":
      return `${setting(verdict)}이(가) 큽니다. 서버가 요청에 적힌 주소(${SPOOF_ADDRESS})를 그대로 믿어서, 누구나 주소를 바꿔 요청 수 제한을 피할 수 있습니다. Render의 sentilow-api 환경변수 TRUST_PROXY를 ${verdict.suggested}(으)로 바꾸세요.`;
    default:
      return `${setting(verdict)}이(가) 맞지 않습니다. 서버 앞의 프록시가 ${verdict.suggested}개로 보이는데, 숫자 설정은 3까지만 받습니다. 이 화면을 개발자에게 보여 주세요.`;
  }
};

export default function ProxyCheck() {
  const { apiRequest } = useAuth();
  const [verdict, setVerdict] = useState(null);
  const [details, setDetails] = useState(null);

  useEffect(() => {
    let current = true;
    (async () => {
      const normal = await apiRequest("/api/host/request-address");
      const spoofed = await apiRequest("/api/host/request-address", { headers: { "X-Forwarded-For": SPOOF_ADDRESS } });
      if (!current || !normal.ok || !spoofed.ok) return;
      setVerdict(proxyVerdict({ normal: normal.data, spoofed: spoofed.data }));
      setDetails(normal.data);
    })();
    return () => {
      current = false;
    };
  }, [apiRequest]);

  if (!verdict) return null;
  const wrong = !["ok", "no-proxy"].includes(verdict.status);
  return (
    <details open={wrong} style={wrong ? warningBox : quietBox} role={wrong ? "alert" : undefined}>
      <summary style={{ cursor: "pointer", fontWeight: 600, display: "flex", alignItems: "center", gap: "8px" }}>
        {wrong && <ShieldAlert size={16} />} 방문자 주소 설정 확인 (TRUST_PROXY)
      </summary>
      <p style={{ margin: "8px 0 0" }}>{messageFor(verdict)}</p>
      {details && (
        <p style={{ margin: "6px 0 0", fontSize: "12px", opacity: 0.8 }}>
          X-Forwarded-For: {details.forwardedFor.length ? details.forwardedFor.join(", ") : "(없음)"} · 연결한 곳: {details.connectionFrom}
        </p>
      )}
    </details>
  );
}
