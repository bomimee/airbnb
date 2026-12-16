# Sentilow 보완 플랜

발리 빌라(현재 `sunrise`, `sunset` 2채) 직접 예약 사이트를 **실제 돈과 실제 예약을 맡길 수 있는 수준**으로 만드는 작업 순서다.
작업 규칙은 [CLAUDE.md](../CLAUDE.md), 검증은 `npm run verify` 하나로 한다.

- 위에서 아래로 진행한다. 한 번에 **작업 하나**(예: `P1-3`)만 한다.
- 작업을 끝내면 체크박스를 `[x]`로 바꾸고 맨 아래 **진행 로그**에 한 줄 남긴다.
- `tests/`의 `{ todo: "PLAN Px-y" }` 테스트가 그 작업의 완료 기준이다. 작업이 끝나면 `todo` 옵션을 지워 일반 테스트로 만든다.
- 🔶 표시는 **소유자 결정이 필요한 항목**이다. 결정 전에는 적힌 "기본 가정"으로 진행하되, 값은 반드시 설정으로 빼서 나중에 바꿀 수 있게 한다.

---

## 1. 현재 상태 (2026-12-10 기준, 코드와 테스트로 확인한 것)

구조: React 19 + Vite SPA(`src/`), Express 단일 파일 API([server.js](../server.js), 1,200줄), PostgreSQL 쿼리 모음([db.js](../db.js)), JWT + Google OAuth. 결제는 PayPal(P3-3, 2026-12-11). Stripe는 P0-5에서 제거.

| 요구 기능 | 지금 있는 것 | 상태 |
|---|---|---|
| 빌라 정보·사진 관리 | 호스트 콘텐츠 편집, 사진/섹션 CRUD | 동작. 사진이 base64로 DB에 저장됨 |
| 기본가·기간별 가격 | 기본가·청소비·세율·정원·숙박 규칙은 `properties`(호스트 요금 폼, `PUT /api/properties/:villaId`), 기간 규칙은 `date_pricing` | 동작(P2-1). 화면은 견적 API(`POST /api/quotes`)만 표시하고, 견적과 청구가 같은 함수에서 나온다 |
| 성수기/비수기 조정 | 주말(금·토 밤) 요금, 7박·28박 장기 숙박 할인(호스트 요금 폼, P2-3). 기간 규칙은 수동 입력. 시즌(연도 지정·매년 반복, 고정가 또는 ±%, 시즌별 최소 숙박)은 `price_seasons`(P2-5) | 동작. 호스트 가격 캘린더(P2-4)가 날짜마다 적용가와 출처를 보여 주고, 날짜별 가격·시즌을 그 화면에서 추가·수정·삭제한다 |
| 비슷한 숙소 가격 비교 | 호스트가 다른 채널 숙소의 링크·스펙·가격을 적으면 침실 수가 같은 숙소와 우리 요금을 비교(콘텐츠 관리, P2-6) | 페이지 자동 수집은 하지 않음(D13). 버튼을 누르면 Claude가 한국어 요약과 조정 제안을 준다(P2-7, `ANTHROPIC_API_KEY`가 있을 때만, 요금은 바꾸지 않음) |
| 날짜 차단 | 가격 캘린더에서 날짜 범위로 차단·해제(P2-4). 예약 & 대시보드 탭의 달력은 하루씩 토글(서버는 기간 단위) | 예약 검증, 게스트 달력, 홈 검색에 반영(P1-3, P1-6) |
| 외부 채널 달력 | 빌라별 iCal 내보내기 링크, 채널 달력 가져오기(15분 주기 + "지금 동기화"), 충돌 경고(P1-7) | 동작. 채널끼리 반영이 늦으므로 실시간 이중 예약 방지는 아니다. 빈 피드는 호스트 확인 전까지 보류(🔶 D11) |
| 예약 신청 | `POST /api/bookings`가 15분 결제 홀드(`pending`)를 만든다(P1-4) | 동작. PayPal 결제로 확정된다(P3-3). 다시 잡아도 홀드가 늘어나지 않고, 계정당 시간 10회·주소당 가입 5회로 제한한다(P1-8). 계정 여러 개로 이어 잡는 것은 남아 있다(🔶 D9, #59) |
| 중복 예약 방지 | DB 제약(EXCLUDE) + 빌라 잠금 안의 예약·차단 판정(P1-3, P1-4) | 동작 |
| 결제 | PayPal 주문·capture·웹훅(P3-3). 자동 테스트는 가짜 어댑터, 수동 확인은 `dev:local:paypal`(sandbox) | 동작(sandbox). 결제된 예약의 취소 환불은 P3-2 전까지 막혀 있음(#45) |
| 무료 취소·자동 환불 | 7일/2일 기준 환불 계산(결제사 환불 호출 없음) | **환불액은 계산되지만(P1-1에서 0원 버그 해소) 환불 호출 없이 "환불됨" 표시** |
| 예약 조회(게스트) | 로그인 후 대시보드 | **본인 예약 취소가 항상 403** (P0-2) |
| 게스트 메시지 | 없음 (이메일 발송 자체가 없음) | 없음 |
| 테스트/CI/배포 | 이번에 추가한 하네스뿐 | 배포 구성 없음 |

### 확인된 결함 목록

테스트로 재현된 것은 (T), 코드 열람으로 확인한 것은 (C).

**예약이 아예 안 되는 문제**
1. (T) `isBookingConflict`의 `$4 IS NULL OR id <> $4`가 PostgreSQL에서 `could not determine data type of parameter $4`로 실패 → 예약 생성, 결제 intent 생성, 가용성 조회가 모두 500. [db.js:203](../db.js#L203)
2. (T) `Number(booking.guest_id) === req.user.id` — pg가 BIGINT를 문자열로 돌려주므로 항상 false → 게스트는 자기 예약을 취소할 수 없다(403). [server.js](../server.js) 취소 핸들러

**중복 예약**
3. (T) 호스트가 막은 날짜(`availability_blocks`)를 서버가 예약 검증에 쓰지 않는다. (P1-3에서 해소)
4. (T) 겹침 검사와 INSERT 사이에 잠금·제약이 없어 동시 요청 둘 다 성공한다. `pending` 예약은 날짜를 잡지 않아, 두 게스트가 같은 날짜를 각자 결제할 수 있다.
5. (C) 게스트 달력은 서버 가용성을 모른다. `/api/blocked-dates`는 호스트 전용이고, 게스트 화면은 localStorage 기본값(2026년 7월 하드코딩)과 **자기 예약만**으로 판단한다. [AppContext.jsx:38](../src/context/AppContext.jsx#L38), [AppContext.jsx:713](../src/context/AppContext.jsx#L713)
6. (C) 웹훅의 `markBookingPaid`는 예약이 이미 취소/만료됐거나 그 사이 다른 확정 예약이 생겼는지 확인하지 않는다. P0-2 이후에는 게스트가 직접 일으킬 수 있다. 게스트가 `pending`을 취소해도 PaymentIntent는 취소되지 않으므로, 결제가 끝나면 웹훅이 취소된 예약을 확정으로 되살린다. 취소 요청이 `pending`을 읽은 직후 웹훅이 먼저 확정하면, `cancelPendingBooking`은 아무 행도 바꾸지 않는데 핸들러는 200을 돌려주고 화면에는 "cancelled"가 표시된다.

**돈**
7. (T) `computeRefundPolicy`가 pg `Date` 객체를 문자열로 이어 붙여 `Invalid Date` → 환불율이 항상 0. (P1-1에서 해소: 이제 정책대로 계산된다. 돈은 여전히 움직이지 않는다 → #8)
8. (C) 환불이 실행되지 않았어도(결제사 미연결, 결제 참조 없음, 금액 0) `payment_status='refunded'`로 기록한다. 환불 기록 테이블·멱등키·실패 처리 없음.
9. (C) 호스트가 취소해도 게스트 취소 정책이 적용된다(체크인 임박 시 게스트가 0원 환불).
10. (C) 정책 표기가 서로 다르다: 서버 7일 100%/2일 50%, 푸터 "14일 전 무료 취소", 취소 팝업 "mock refund".
11. (T) 화면은 `villa_configs.config.price`를, 결제는 `properties.price_per_night`를 쓴다. 후자는 최초 1회 복사 후 갱신되지 않아(`upsertProperty` 미사용) **호스트가 가격을 바꿔도 청구액이 안 바뀐다.** 정원도 같다(P1-5 리뷰에서 재현): 예약의 인원 상한과 캘린더 `stayRules.maxGuests`는 `properties.capacity`인데, 호스트 화면과 게스트 화면의 "N Guests max"는 `villa_configs.config.capacity`다. 호스트가 정원을 4→6으로 올려도 5명 예약은 400이고, 2로 내려도 4명 예약이 들어간다. 지금은 예약을 만드는 화면이 없어 게스트가 겪지 않는다 → P2-1(가격·정원 모두), 출시 게이트 (P2-1에서 해결: 가격·청소비·세율·정원·숙박 규칙은 `properties` 한 곳이고, 화면도 그 값을 보여 준다. `villa_configs`의 가격·정원은 이행 기간 사본이다.)
12. (T) 날짜를 로컬 자정 `Date`로 만든 뒤 `toISOString()`으로 키를 뽑아, UTC 동쪽(발리 UTC+8, 한국 UTC+9)에서 시즌 요금이 하루 밀린다. 예약 날짜도 `2031-07-08T16:00:00.000Z` 같은 타임스탬프로 응답된다. 프론트 달력에도 같은 패턴이 있다. (P1-1에서 서버·프론트 모두 해소. 이 버그로 이미 저장된 행은 #32)
13. (C) 웹훅이 서명 없는 요청을 받고, 처리 중 예외를 삼켜 200을 돌려주고(재시도 안 됨), 이벤트 중복 처리·결제 금액 대조가 없었다. Stripe 웹훅째 제거(P0-5). PayPal 웹훅의 요구사항으로 → P3-3
14. (C) 청소비 $50, 세금 12%, 통화 USD가 코드 상수다. 기간 요금 겹침 검사(`OVERLAPS`)는 끝점이 같은 날 겹치는 경우를 놓친다(T). 음수 가격·역전된 기간이 500으로 떨어진다(T). (기간 요금 부분은 P2-2에서 해결: 양끝 포함 겹침 검사, 음수·0·역전 기간 400. 그 전에 저장된 행은 #65)

**보안·운영**
15. (C) **`.env.example`에 실제 Neon DB 비밀번호가 커밋되어 GitHub에 올라가 있었다.** 파일은 이번에 지웠지만 git 기록에 남아 있으므로 비밀번호 교체가 필요하다(🔶 D1). 소유자가 유출 이후 비밀번호를 이미 교체했다(2026-12-10 확인, P0-4). 해소.
16. (C) `JWT_SECRET` 미설정 시 `"supersecretjwtkey"`로 서명한다. (P0-3에서 해결: 없거나 공개된 값이면 부팅 실패)
17. (T) 로그인 응답에 `password_hash`가 포함된다.
18. (C) Google OAuth: redirect URI가 `localhost`로 하드코딩(`GOOGLE_REDIRECT_URI` 미사용), `state` 없음, `email_verified` 미확인 상태로 이메일이 같은 기존 계정에 연결, JWT를 URL 쿼리로 전달.
19. (C) rate limit·helmet 없음, JSON body 100MB, 입력 검증 거의 없음, 호스트 계정을 만드는 방법이 DB 직접 수정뿐.
20. (C) 서버가 부팅할 때마다 `CREATE TABLE`/`ALTER TABLE`을 실행하고 실패를 무시한다. 마이그레이션 이력 없음. (P1-2에서 해소: 스키마는 `sql/migrations/`와 `npm run migrate`로만 바뀌고, 서버는 부팅 때 상태만 확인한다. 아래 나머지는 남음) `completePastBookings`는 부팅 때만 돈다. `pending` 예약 만료 없음.
21. (C) `sql/airbnb_like_schema.sql`은 `DROP TABLE ... CASCADE`로 시작하며 현재 스키마와도 다르다. **실행 금지.** (P1-2에서 파일 삭제. git 기록에서 되살려 실행하지 않는다)
22. (C) 프론트: URL 라우팅 없음(새로고침하면 홈, 결제 완료 URL 없음), 빌라 ID 하드코딩, 예약·차단일·리뷰를 localStorage에 캐시, [AppContext.jsx](../src/context/AppContext.jsx) 1,000줄, ESLint 오류 48개.

**P0-1 리뷰에서 추가로 확인 (2026-12-10)**

P0-1로 예약 생성이 동작하면서 그동안 500 뒤에 가려져 있던 결함들이 실제로 일어날 수 있게 됐다(#4, #6, #8, #11, #12 포함).

23. (C) 결제 엔드포인트가 클라이언트가 보낸 `currency`를 청구 통화로 썼다(USD 센트 금액에 `krw`를 붙이면 $1,000 숙박이 약 $70로 청구). Stripe 제거(P0-5)로 해소. PayPal은 서버 견적의 통화만 쓴다 → P3-3
24. (C) 가용성 엔드포인트는 입력을 검증하지 않는다. 뒤집힌 구간(체크아웃 < 체크인)은 확정 예약과 겹쳐도 `available:true`다. 없는 빌라, 과거 날짜, PG만 해석하는 형식(`today`, `20310708`)도 받는다. 프론트는 현재 이 엔드포인트를 쓰지 않는다. → P1-3, P1-5 (P1-3에서 해소: 잘못된 형식·뒤집힌 구간은 400, 없는 빌라는 404, 과거 체크인은 `available:false`)
25. (C) 결제 화면이 이중 제출을 막지 않아 결제 요청 두 개와 pending 두 건이 생길 수 있었다. Stripe 결제 화면과 함께 제거(P0-5). PayPal 버튼도 첫 클릭에 잠근다 → P3-3
26. (T) `npm test -- --test-name-pattern=...`로 부분 실행하면 걸러진 테스트 파일이 `after(() => env.stop())`에서 `TypeError`로 실패하고 종료 코드가 1이 된다(`before`가 실행되지 않아 `env`가 없음). → P6-2

**P0-2 리뷰에서 추가로 확인 (2026-12-10)**

P0-2 전에는 게스트의 취소 요청이 모두 403이었다. P0-2로 게스트가 자기 예약을 취소할 수 있게 되면서, 그동안 호스트만 일으킬 수 있던 #7·#8을 게스트도 대시보드의 "Cancel Reservation" 버튼으로 일으킬 수 있게 됐다. 결제된 확정 예약을 60일 전에 취소해도 환불액은 0원이고, 결제사 환불 호출 없이 `payment_status='refunded'`로 기록된다. 화면은 응답과 상관없이 "successfully cancelled"를 띄우고 모달 문구는 "mock refund"다. 그래서 게스트도 호스트도 돈이 돌아가지 않았다는 것을 알 수 없다(불변식 7 위반, `PLAN P3-1`·`PLAN P3-2` todo 테스트가 이 결함으로 실패). 이 결함 때문에 배포 경고에 P3-1·P3-2를 추가했다. #6에 게스트 유발 경로를 적었다.

27. (C) 취소 → 환불 경로에 잠금·트랜잭션·멱등키가 없다. 지금은 결제사 환불 호출이 없어 드러나지 않지만(#7은 P1-1에서 풀려 환불액은 이제 0이 아니다), 결제사 환불을 붙이면 같은 예약을 두 번 환불할 수 있다. 예를 들어 50% 구간 예약을 두 탭에서 동시에 취소하거나 게스트와 호스트가 동시에 취소하면, 두 요청이 모두 `confirmed/paid`를 읽고 환불을 한 번씩 호출해 100%가 나간다. 또 결제사 환불은 성공했는데 `markBookingRefunded`가 실패하면 500이 나고, 재시도할 때 환불이 다시 나간다. → P3-1은 P3-2 없이 배포하지 않는다. P3-2 테스트로 막는다.
28. (C) 취소 핸들러가 체크인이 지났는지 검사하지 않는다. `completePastBookings`는 부팅 때만 돌기 때문에, 숙박이 끝났거나 숙박 중인 예약도 `confirmed`로 남아 게스트가 취소할 수 있다. 끝난 숙박을 취소하면 `cancelled`/`refunded`($0)로 바뀌어 리뷰 자격(`hasCompletedBooking`)이 사라진다. 숙박 중에 취소하면 남은 밤이 다른 게스트에게 열려, 사람이 묵고 있는 빌라에 새 예약이 들어올 수 있다. → P3-1, P3-4

**P0-3 리뷰에서 추가로 확인 (2026-12-10)**

29. (T) P0-3 전에는 서명 없는 위조 이벤트로 예약을 확정할 수 있었다(P0-3에서 해결). 웹훅 비밀값이 없으면 `event = req.body`를 그대로 썼다. 정확히 `/webhook`으로 오면 `express.raw`가 Buffer를 넘겨 아무 일도 일어나지 않았다. 그러나 `/webhook/`나 `/WEBHOOK`은 Express 라우트에는 걸리면서 `req.path === "/webhook"` 검사를 비켜 가, JSON 파서가 객체로 만든 위조 이벤트가 예약을 `confirmed/paid`로 바꿨다. 이 경로 비교는 P0-5에서 웹훅과 함께 지웠다. PayPal 웹훅은 경로 문자열 비교에 기대지 않는다 → P3-3
30. (T) 결제사 키가 빠져 있으면 서명이 맞는 실제 이벤트에도 200을 돌려줘, 결제사가 재시도하지 않았다. #13과 함께 결제는 됐는데 예약이 `pending`으로 남는 경로였다. Stripe 제거(P0-5)로 해소. PayPal 웹훅은 처리할 수 없을 때 5xx를 준다 → P3-3
31. (C) `npm run dev:local`은 `DATABASE_URL`과 `JWT_SECRET`만 덮어쓴다. 그래서 `db.js`의 `dotenv.config()`가 `.env`의 결제 키를 그대로 싣는다. Stripe 제거(P0-5) 뒤에는 서버가 결제 키를 읽지 않아 당장은 영향이 없지만, server.js가 PayPal 키를 읽기 시작하면 로컬 화면에서 실제 결제·환불이 호출될 수 있다(CLAUDE.md 절대 규칙 위반 경로). → P3-3

**P1-1 리뷰에서 추가로 확인 (2026-12-10)**

32. (C) **이미 저장된 시즌 요금·차단일이 하루 앞당겨져 있을 수 있다.** 예전 호스트 화면(AdminContent·HostDashboard)은 로컬 자정 `Date`에 `toISOString()`을 써서 날짜를 보냈다. 그래서 UTC 동쪽 브라우저(한국, 발리)에서 12-20~01-05를 고르면 12-19~01-04가 저장됐다. 화면도 같은 방식으로 다시 밀어 보여 줬기 때문에 호스트 눈에는 맞게 보였다. P1-1 이후에는 저장된 날짜가 그대로 표시되고 적용된다. 예를 들어 위 규칙은 01-05 밤에 기본가를 매긴다. D1 DB에 이런 행이 실제로 있는지는 확인하지 않았다(운영 DB 접속 금지). 일괄 +1일 보정은 기존 행의 의미를 바꾸므로 하지 않는다. 소유자가 호스트 화면에서 목록을 확인하고 다시 입력한다 → P6-3
33. (C) `completePastBookings`가 "오늘"을 발리 날짜가 아니라 DB의 `CURRENT_DATE`(Neon 기본 UTC)로 판단한다. 완료 처리가 최대 8시간 늦을 수 있지만 일찍 되지는 않는다 → P3-4
34. (C) 게스트 달력은 차단일이나 예약된 날을 체크아웃 날로 고를 수 없다(버튼 비활성). `[체크인, 체크아웃)` 기준으로는 그날 체크아웃할 수 있다(불변식 2, 프론트만 해당). P1-1 전에는 UTC 동쪽에서 날짜가 밀린 덕에 우연히 고를 수 있었다 → P1-6 (P1-6에서 해결: 체크아웃 날은 그 밤이 막혀 있어도 고를 수 있다)
35. (C) 50% 환불을 `Math.round(total * 0.5)`로 달러 단위에서 반올림한다($273 → $137, 불변식 8). #7이 풀리면서 이 계산이 실제로 실행된다. 지금은 돈이 움직이지 않고, 화면도 환불액을 표시하지 않는다 → P3-1

**P1-2 리뷰에서 추가로 확인 (2026-12-10)**

36. (C) `bookings.guest_id`와 `payments.booking_id`가 `ON DELETE CASCADE`다(HEAD 스키마를 기준선에 그대로 옮김). 지금은 사용자·예약을 지우는 코드가 없지만, 계정 삭제가 생기면 그 사용자의 예약과 결제 기록이 함께 사라진다. 계정 삭제·익명화를 만들기 전에 새 마이그레이션으로 `RESTRICT`로 바꾼다 → P5-3
37. (C) `.env`의 Neon DB가 어떤 코드로 만들어졌는지 모른다. git 기록상 7월 초에는 옛 스키마 파일(villa_id 없는 bookings)로 만든 DB를 썼을 가능성이 있고, `test` 브랜치 러너가 `schema_migrations(version, applied_at)`와 다른 스키마 변경을 남겼을 수도 있다. 001은 이런 형태를 만나면 아무것도 바꾸지 않고 멈추도록 했다. 실제 형태는 소유자가 `npm run migrate`를 실행할 때 드러난다 → P1-2 소유자 할 일
    - 2026-12-15 확인: production에서 딴 `dev` 브랜치에 `test` 브랜치 러너의 `schema_migrations(version, applied_at)`가 있었고 `001_core_stability`만 기록돼 있었다. 그래서 P1-2 이후 코드는 이 DB로 부팅할 수 없었다. 그 러너(`test` 브랜치 `sql/migrations/001_core_stability.sql`)는 bookings에 `villa_id`·`property_id`·`host_id`를, users에 `email_verified`·`token_version`을 더하고 `payments`·`auth_challenges`를 만들었다. 지운 데이터는 없다. 소유자가 dev 브랜치에서 옛 표의 이름만 `schema_migrations_test_branch`로 바꾸고 `npm run migrate`로 001~011을 적용했다. 그 브랜치로 띄운 서버에서 사진과 대표 사진이 정상으로 보였다.
    - production에는 아직 하지 않았다(소유자 결정). 순서: Neon에서 production 백업 브랜치를 만든다 → production에서 같은 이름 변경을 한다 → `.env`(production)로 `npm run migrate`를 실행한다. 그 전까지 지금 코드로는 production에 서버를 띄울 수 없다.

**P1-3 리뷰에서 추가로 확인 (2026-12-11)**

38. (T) 공개 경로(캘린더, availability, 리뷰 등)의 `villaId`에 NUL 문자가 있으면 PG가 22021 오류를 내고 500이 된다. 부작용은 없다. 원래 있던 패턴이다 → P1-5
39. (C) 예약 생성은 아직 빌라 잠금을 잡지 않는다. 그래서 예약 요청과 차단 요청이 같은 밤에 동시에 들어오면 둘 다 성공할 수 있다. 지금은 이렇게 생기는 행이 `pending`뿐이고 `pending`을 확정하는 경로가 없어 해가 없다. 하지만 pending이 활성이 되고(P1-4) 결제가 붙으면(P3-3) 차단된 밤에 확정 예약이 생긴다(불변식 3). EXCLUDE 제약은 예약과 차단 사이를 막지 못한다 → P1-4
40. (C) 호스트의 차단 해제는 출처와 상관없이 겹치는 차단을 모두 지운다. 지금은 차단이 모두 수동이라 문제가 없다. iCal로 가져온 차단(P1-7)이 생기면 다른 채널의 실제 예약까지 풀 수 있다 → P1-7 (P1-7에서 해결: 해제는 `source = 'manual'`만 지우고, 쪼갠 조각에 source/UID를 남긴다. 가져온 밤이 남으면 응답의 `importedKept`로 알린다)
41. (T) P1-4 이후 결제 홀드가 밤을 막는다. 게스트당 상한은 홀드 **개수**만 막는다. 기간(최대 숙박일 없음)과 지속 시간은 막지 못한다. 그래서 계정 하나가 체크인 오늘·체크아웃 3년 뒤로 홀드하면 캘린더 366일이 모두 막히고, 다른 게스트 예약과 호스트 차단이 409가 된다. 만료 직전에 인원만 바꿔 다시 요청하면 이전 홀드가 풀리고 새 15분 홀드가 생겨 틈 없이 이어진다. P1-5의 최대 숙박일만으로는 부족하다: 가입이 무료라 계정 여러 개로 나눠 잡을 수 있다. 지금은 결제가 없고 화면이 캘린더 API를 쓰지 않으며 호스트가 홀드를 취소할 수 있어 피해가 작다 → P1-5, P1-8 (출시 게이트) (P1-8에서 계정 하나의 경로는 해결: 다시 잡아도 끝 시각이 늘지 않고 연장은 한 번뿐이며, 끝난 뒤 30분은 같은 밤을 못 잡는다. 계정당 시간 10회, 주소당 가입 5회. 계정 여러 개로 이어 잡는 경로는 #59)
42. (C) 게스트의 다른 빌라 홀드 해제(`createBookingHold`의 상한 처리)와 게스트 취소(`POST /api/bookings/:id/cancel`)는 그 빌라의 잠금을 잡지 않는다. 불변식 1·3에는 안전하다(`cancelled`는 다시 활성이 되지 않는다). 하지만 P3-3의 "잠금 안에서 홀드 확인 → capture"가 빌라 잠금만 잡으면, 확인과 capture 사이에 홀드가 취소되어 capture 뒤 환불(수수료 손실)이 생길 수 있다. 또 재사용되는 홀드는 남은 시간과 관계없이 돌아오므로 만료 몇 초 전 홀드로 결제를 시작할 수 있다 → P3-3
43. (C) 게스트·호스트 예약 목록에 `hold_expires_at`이 없다. 만료된 홀드는 그 빌라에 다음 예약·차단 요청이 올 때까지 `pending`으로 남아, 목록에 진행 중인 예약처럼 보인다 → P3-4
44. (T) 요금 규칙 `POST /api/properties/:villaId/pricing`은 날짜를 검증하지 않는다(P1-5 리뷰). `"today"`·`"2031-07-08 BC"`는 201로 저장되고 `"2031-02-29"`는 500이다. BC 행은 문자열 비교 때문에 AD 날짜의 요금으로 적용된다(캘린더·청구 모두). 호스트만 쓸 수 있는 입력이다 → P2-2 (P2-2에서 해결: 추가·수정 모두 날짜·가격을 검증해 400. 이미 저장된 옛 행은 #65)
45. (C) P3-3 이후 PayPal로 결제·확정된 예약을 취소하면, 환불 호출 없이 `refunded`가 기록되는 경로였다(#8이 실제 돈 경로가 됨, P3-3 리뷰 치명). P3-3에서 임시로 막았다. 결제사 결제(`payments.status = 'succeeded'`)가 있는 예약은 게스트 취소가 409 `CONTACT_HOST`이다. 호스트 취소는 밤만 풀고 `paid`를 유지한다(`refundIssued: false`). 환불은 호스트가 PayPal에서 직접 한다. 결제 행이 없는 옛 예약은 이전 동작 그대로다 → P3-2에서 실제 환불로 바꾼다
46. (C) 결제·환불 이상은 `refunds`·`webhook_events` 행과 서버 로그에만 남는다. 해당하는 경우: 환불 `pending`/`failed`, PayPal 대시보드에서 한 환불(`refund_not_ours`), 분쟁·reversal(`needs_host_attention`), 읽을 수 없는 capture. 호스트 화면도 메일 알림도 없다. P3-3의 "양쪽 알림"은 이 기록까지만 했다 → P3-2(호스트 화면, 재시도 버튼), P4-3(메일)
47. (T) capture 중에는 그 빌라·게스트의 잠금과 DB 연결 하나를 PayPal 응답까지(호출당 최대 10초) 쥔다. 같은 잠금을 기다리는 요청은 8초 뒤 503 "try again"을 받는다(`lock_timeout`). 풀 연결 대기는 10초가 상한이다. 결제가 몰리면 503이 늘 수 있다(P3-3 리뷰) → 관찰. 필요하면 P3-4에서 capture를 잠금 밖으로 옮긴다(예약에 "capture 중" 표시를 남기는 설계)
48. (T) 전체 `npm run verify`에서 테스트 파일 하나가 파일 단위로 실패한 적이 세 번 있다(2026-12-11: booking.test.js, calendar.test.js, P1-6 중 paypal.test.js). 어느 테스트도 실패로 찍히지 않았고, 그 파일만 다시 돌리거나 전체를 다시 돌리면 통과했다. verify는 `not ok <파일>` 줄만 보여 줘서 원인을 보지 못했다. 짐작은 두 파일을 동시에 돌릴 때 임베디드 PostgreSQL 시작이 느려지는 것이다(확인 안 됨). 할 일: verify가 실패한 파일의 TAP 진단을 출력하게 하고, 다시 나오면 원인을 고친다 → P6-1(CI) 전에 세 번째도 하위 테스트 실패 없이 파일만 `not ok`였다. 그래서 테스트 본문보다 파일 단위 훅(`after`의 임베디드 PostgreSQL 종료)이나 프로세스 종료 쪽을 먼저 의심한다(확인 안 됨). 자동 진행(`/loop /next-task`)이 이 실패로 멈출 수 있으니 다음 작업 전에 처리한다. (해결: verify가 실패한 파일 아래에 TAP 진단을 보여 주게 하자 바로 원인이 나왔다. migrations.test.js의 `after`에서 `EBUSY: resource busy or locked, rmdir ...sentilow-pg-*`가 났다. embedded-postgres는 `persistent: false`이면 Windows에서 taskkill 직후 데이터 폴더를 지우는데, 그때 자식 프로세스가 아직 파일을 잡고 있으면 `stop()`이 던진다. 이제 `persistent: true`로 두고, 테스트 헬퍼가 재시도(`maxRetries`)하며 직접 지우고 실패는 무시한다. 전체 TAP과 stderr는 `.test-tools/last-test-run.tap`에 남는다.)
49. (C) 홈 검색의 인원 선택은 1~4로 고정이고 검색 결과에 쓰이지 않는다. 빌라 정원은 다르다(로컬 시드의 Sunset은 6명). 예약 달력은 P1-6부터 `stayRules.maxGuests`를 상한으로 쓴다. 홈 검색도 빌라별 정원을 받아 맞추거나, 인원으로 걸러 보여 준다 → P2-1(견적 API) 때 (예약 달력은 P1-6에서 검색 인원을 정원으로 줄이며 알린다. 홈 검색만 남았다.) (P2-1에서 해결: 홈 검색의 인원은 가장 큰 빌라 정원까지 고를 수 있고, 정원보다 많으면 그 빌라를 "Sleeps up to N guests"로 막는다.)
50. (T) 게스트가 다른 숙박을 요청하면 `createBookingHold`의 3단계(게스트당 홀드 1건)가 그 게스트의 다른 홀드를 모두 취소한다. PayPal capture가 진행 중인(PENDING) 홀드도 예외가 아니다. 같은 숙박의 재요청만 capture 진행 중 홀드를 지킨다. 그러면 나중에 capture가 완료돼도 예약이 살아 있지 않아 전액 환불로 끝난다. 돈은 돌려주지만 예약이 사라지고 결제 수수료가 남을 수 있다(P3-3 리뷰 범위 밖에서 발견, 2026-12-11 P1-6 중). 할 일: 3단계에서 capture 진행 중 홀드는 남기거나, 그런 홀드가 있으면 새 홀드를 409로 거절할지 정한다 → P3-4 전에 리뷰 필수 P1-6부터 공개 캘린더는 capture 진행 중인 본인 홀드를 본인에게도 막힌 날로 보여 준다. 그래서 달력이 이 흐름을 권하지는 않는다. 서버 쪽 동작은 그대로다. capture 요청이 응답 없이 끝난 경우(502, 결제 화면 'uncertain')는 아무 기록도 남지 않는다. 그래서 이 홀드는 capture 진행 중으로 보이지 않고, 본인에게 빈 밤으로 보이며 교체될 수 있다(P1-6 재리뷰). P1-6은 결제 화면이 paying·processing·uncertain 단계일 때 달력으로 돌아가는 버튼을 숨기는 것까지만 했다. 근본 해결은 PayPal을 부르기 전에 별도 커밋으로 'capture 요청됨'을 기록하고 `CAPTURE_IN_PROGRESS`가 그것도 보게 하는 것이다.
51. (T) `npm test -- --test-name-pattern=...`(CLAUDE.md가 안내하는 사용법)으로 돌리면 일치하는 테스트가 없는 파일이 파일 단위로 실패한다. `before`가 돌지 않아 `env`가 undefined인데 `after(() => env.stop())`이 그대로 호출되기 때문이다(booking, cancel-refund, paypal, pricing, smoke). calendar·migrations·reviews는 `env?.stop()`이라 괜찮다. 하위 테스트 실패 없이 파일만 실패하는 모양이 #48과 같으니, #48을 볼 때 `after`의 `env.stop()`이 던지는지도 함께 확인한다 → #48과 함께(P1-6 재리뷰에서 발견) (해결: 다섯 파일을 `env?.stop()`으로 바꿨다)

**P1-7 리뷰에서 추가로 확인 (2026-12-11)**

52. (C) 채널 피드가 200으로 정상 형식이지만 예약이 0건인 달력을 돌려주면, 명세대로라면 그 채널에서 가져온 밤이 한꺼번에 풀린다. 채널 쪽 일시 장애, 채널이 링크를 재발급한 뒤의 옛 URL, 다른 숙소 URL이 이렇게 보일 수 있다. P1-7은 이 경우를 보류한다(🔶 D11). 정기 동기화는 풀지 않고, 호스트가 화면에서 "채널에 정말 예약이 없다"를 확인해야 푼다(`releaseAll`). 1건이라도 남아 있으면 그대로 반영한다. 큰 비율 감소는 막지 않는다 → 소유자 결정(D11)
53. (C) 반복 일정(RRULE/RDATE)은 전개하지 않는다. 그런 일정이 있는 피드는 오류로 거부하고 호스트에게 보여 준다(첫 회만 막고 나머지를 열어 두지 않기 위해서다). 예외로 RRULE이 하나뿐이고 RDATE가 없으며, UNTIL과 DTSTART 중 늦은 쪽에서 시작하는 마지막 회차까지 오늘 전에 끝났으면 지난 일정으로 보고 건너뛴다(DTSTART는 UNTIL보다 늦어도 회차다). Airbnb·Booking.com 피드는 반복을 쓰지 않는다. 개인 Google 달력을 연결하려면 필요할 수 있다 → 관찰
54. (C) 시각이 있는 일정은 막는 쪽으로 반올림한다. 시작이 빌라 시간 정오 전이면 전날 밤도, 종료가 정오 이후면 그날 밤도 막는다. 가져온 구간은 어제 밤부터 남긴다(자정 직전 요청이 아직 어제를 오늘로 볼 수 있어서다). 이 런타임이 모르는 TZID(Outlook의 Windows 시간대 이름 등)는 빌라 시간으로 읽고 앞뒤 하루씩 넓힌다. 그 결과 하루쯤 덜 팔 수 있다. VTIMEZONE의 오프셋은 읽지 않는다 → 관찰
55. (C) 내보내기에는 직접 예약과 호스트 차단만 들어간다. 가져온 차단은 되돌려 보내면 같은 예약이 되돌아오기(에코) 때문에 넣지 않는다. 그래서 채널이 셋 이상이면 채널끼리도 서로 연결해야 한다(이 사이트를 거쳐 전달되지 않는다). 호스트 화면에 안내 문구가 있다 → 소유자 확인(D11과 함께)
56. (T) 동기화는 결제(capture)가 시작되지 않은 홀드를 취소한다. capture 요청이 응답 없이 끝난 홀드(#50)는 capture 진행 중으로 보이지 않아 취소될 수 있다. 이때 돈이 빠졌다면 웹훅이나 재호출이 `booking_not_live` 전액 환불로 처리한다. 돈은 돌아오지만 수수료가 남을 수 있다 → #50과 함께 해결
57. (T) 내보내기 `GET /ical/:villaId/:token.ics`와 채널 API에 요청 수 제한이 없다. 토큰은 32자 무작위(192비트)라 추측은 비현실적이다 → P5-2
58. (T) 피드 해석은 동기 실행이다. 2MB 상한을 TZID 시각 일정으로 채운 피드(약 18,000건)는 이벤트 루프를 약 0.8초 잡는다(P1-7 3차 리뷰 실측). 크래시는 아니고 15분에 한 번이다 → 관찰(채널이 많아지면 워커로 옮긴다)

**P1-8 리뷰에서 추가로 확인 (2026-12-11)**

59. (C) D9 기본값의 재홀드 규칙은 계정 단위다. 그래서 한 사람이 계정 3개로 같은 밤을 빈틈없이 이어 잡을 수 있다. 계정 X가 15분에 연장 10분까지 잡고, 끝나는 순간 Y가, 그다음 Z가 잡는다. Z가 끝날 때쯤이면 X의 30분 창이 지났다. 계정마다 시간당 1~2회라 10회 상한에 닿지 않는다. IPv4 주소 하나로도 가입 1시간이면 준비된다. IPv6는 /64 단위로 세지만, 회선이 /56이나 /48을 받으면 /64가 256~65,536개라 가입을 사실상 막지 못한다(보강하려면 /48 단위 상한을 하나 더 둔다). 달력 전체를 막으려면 (366 ÷ 최대 숙박일) × 3개 계정이 필요하다. 보강 방법: (a) 홀드에 요청 주소(정규화, 해시)를 남기고 재홀드 창을 계정 또는 주소 기준으로 적용, (b) 주소당 시간 홀드 수 제한(`rate_limit_events`의 `hold-ip` 버킷), (c) 이메일 인증을 P4-3 전으로 앞당기기. 호스트는 대시보드에서 홀드를 취소할 수 있다 → 소유자 결정(D9)
60. (T) 프록시(PaaS, CDN) 뒤에 배포하면서 `TRUST_PROXY`를 비워 두면 모든 게스트의 주소가 프록시 주소 하나가 된다. 그러면 사이트 전체 가입이 시간당 5건으로 막힌다. 서버는 X-Forwarded-For가 오는데 설정이 없으면 로그에 한 번 경고한다. 반대로 홉 수를 실제보다 크게 넣거나, 원본 서버에 프록시를 거치지 않고 직접 접속할 수 있으면 주소를 위조해 제한을 피할 수 있다(`true`·`/0`·4홉 이상은 서버가 거부한다) → P6-3
61. (C) 빌라의 `properties` 행은 서버 부팅 때(`migrateVillaConfigsToNewTables`)나 관리자 `POST /api/admin/migrate`로만 `villa_configs`에서 만들어진다. `PUT /api/villa-configs`로 새 빌라를 넣으면 다음 부팅까지 견적·예약·캘린더가 404이고, 호스트 요금 폼도 "불러오는 중"에 머문다. 지금 화면에는 빌라를 새로 만드는 기능이 없어 겪지 않는다(빌라는 sunrise·sunset 둘). 빌라 추가 화면을 만들 때 `properties` 행을 같은 트랜잭션에서 만들고, 기본가를 받기 전에는 예약을 열지 않는다 → 빌라 추가 기능을 만들 때 (P2-1에서 발견)
62. (T) 예약 행에는 총액(`total_amount`)과 할인 전 평균 1박 요금(`price_per_night`, 달러 정수)만 남는다. 밤별 요금, 주말 밤, 장기 숙박 할인액, 청소비·세금 내역은 남지 않아 예약 뒤에는 다시 만들 수 없다. 지금은 화면·환불이 모두 `total_amount`만 써서 문제가 없다. 부분 환불(P3-2), 영수증(P4-3), 예약 상세의 요금 내역(P4-2)이 내역을 써야 하면, 예약할 때 `stayQuote` 결과를 새 마이그레이션의 컬럼(예: `price_breakdown JSONB`)에 함께 저장한다(불변식 5). 기존 예약은 내역 없음으로 둔다 → P4-2 전에 (P2-3 리뷰에서 발견)
63. (C) `properties.bedrooms`·`baths`·`pool_type`은 부팅 때 `villa_configs`에서 한 번 복사된 뒤 갱신되지 않는다(`upsertProperty`를 부르는 곳이 없다). 호스트 콘텐츠 화면의 "방 개수"·"화장실 개수"·"수영장 유형"은 `villa_configs.config`만 고친다. #11의 가격·정원과 같은 문제다. 지금 이 값을 읽는 서버 코드는 P2-6의 비교뿐이고, 비교는 `villa_configs`의 방 개수를 먼저 쓴다. 출처를 하나로 모으는 일은 P4-1(빌라 ID 하드코딩 제거) 때 함께 한다 (P2-6에서 발견)

**P2-7 중 확인 (2026-12-15)**

64. (T) `npm audit --omit=dev`가 운영 의존성에서 취약점 10건(critical 2, high 5, moderate 3)을 보고한다: `proxy-addr`·`body-parser`·`qs`(Express 쪽), `zod` 4.6.6 미만(큰 컬렉션 검증 때 메모리), `bcrypt`가 쓰는 `@mapbox/node-pre-gyp`·`tar`·`rimraf`·`glob`·`brace-expansion`. P2-7에서 넣은 `@anthropic-ai/sdk`는 목록에 없다. 고치지 않았다 → P5-2

**P2-2 중 확인 (2026-12-15)**

65. (T) `date_pricing`에는 "한 밤에 규칙 하나"와 "1박 $1 이상"을 지키는 DB 제약이 없다. P2-2부터 API가 빌라별 잠금 안에서 양끝 포함 겹침을 검사하고 $1 미만·BC 날짜·731일 초과를 400으로 막지만, 그 전에 저장된 행은 그대로다(booking-reviewer가 임베디드 DB에서 재현). (P2-8에서 해결: 012가 겹침·$1 미만·1년 이전 시작을 DB에서 거부하고, 그런 행이 있으면 적용 전에 멈춘다. 731일 상한은 API만 막는다)
    - 옛 검사(`OVERLAPS`)는 끝날이 같은 두 규칙과, 다른 규칙의 끝날에 넣은 하루짜리 규칙을 통과시켰다. 그런 날은 시작일이 빠른 규칙이 견적·캘린더·청구에 똑같이 적용된다(불변식 4는 유지). 다만 호스트가 뜻한 가격은 조용히 빠지고, 뒤 규칙은 가격만 바꿔도 409다(구간을 줄이거나 지우면 풀린다).
    - BC 날짜 행은 문자열 비교로 AD 날짜에 적용되고, 새 겹침 검사에도 걸리지 않는다. 음수·$1 미만 행은 여러 밤 숙박의 총액을 깎는다. 731일을 넘는 행은 가격만 바꾸는 수정도 400이다.
    - 2026-12-15 소유자가 운영 DB에서 P2-8의 점검 쿼리 두 개를 실행했고 둘 다 결과가 없었다(겹치거나 BC·$1 미만·731일 초과인 옛 행 없음). 앞으로를 막는 DB 제약은 그대로 → P2-8
66. (T) `npm run dev:local`은 임베디드 PostgreSQL이 시작하지 못하면 이유 없이 `undefined`를 던지고 끝난다([scripts/harness/dev-local.mjs](../scripts/harness/dev-local.mjs)가 `onLog`·`onError`를 버린다). P2-2 화면 확인 때 이전 실행의 postgres 자식 프로세스가 부모 없이 남아 `.test-tools/dev-db`를 잡고 있었고, 포트를 바꿔도 같은 오류였다. 남은 postgres 프로세스를 끝내면 풀린다. 고치지 않았다(하네스, 작업 미배정)

**사진 테이블 확인 중 (2026-12-15, 소유자 질문)**

67. (T) 서버를 켤 때마다(`startServer` → `migrateVillaConfigsToNewTables`), 그리고 관리자가 `POST /api/admin/migrate`를 부를 때마다 `villa_configs`의 사진(`image`, `gallery`, `spaceSections[].photos`)이 `property_photos`에 다시 들어간다. `ON CONFLICT DO NOTHING`이 있지만 `property_photos`에 유일 제약이 없어 아무것도 막지 않는다. 임베디드 DB에서 재현: 사진 3장이 두 번 실행하면 3행 → 6행.
    - 운영(소유자 조회): sunrise는 130행 중 서로 다른 사진이 79장이고, 대표 사진이 4개다(1개여야 한다). sunset은 6행·6장·대표 1개로 정상이다. `villa_configs`에는 sunrise의 대표와 갤러리 2장, sunset의 대표가 남아 있다.
    - 게스트 화면에는 같은 사진이 갤러리·공간별로 반복된다. 대표 사진은 `sort_order, created_at` 순 첫 번째라서, 호스트가 고른 대표가 부팅 뒤 옛 사진으로 바뀔 수 있다 → P4-6 (P4-6에서 코드 수정. 운영의 복사본 정리는 배포 뒤 소유자가 한다)
68. (C) 운영 DB에 사진 관련 이름의 빈 테이블 두 개가 남아 있다(소유자 조회 0행). 옛 스키마(2026-07-05 `sql/airbnb_like_schema.sql`의 `property_images`·`property_section_photos`)가 만든 것으로 보인다. git 기록 전체에서 이 테이블을 읽거나 쓰는 코드는 없었다. 영향이 없어 그대로 둔다. 지우려면 소유자가 직접 한다(마이그레이션에는 `DROP`을 넣지 않는다)
69. (C) 사진 삭제 `DELETE /api/properties/:villaId/photos/:photoId`는 사진이 그 빌라의 것인지 확인하지 않고(`deletePropertyPhoto(id)`), id도 `parseInt`만 한다. P2-2 전 요금 규칙 삭제와 같은 문제다. 호스트·관리자만 부를 수 있고, 호스트별 빌라 소유 개념도 없어 지금 위험은 작다. 고치지 않았다 → P5-2
70. (T) 빌라의 최대 숙박일을 시즌 최소 숙박일보다 짧게 줄여도 막지 않는다. 그러면 그 시즌에 체크인하는 숙박은 하나도 받을 수 없다(시즌을 저장할 때는 빌라 최대보다 긴 최소를 400으로 막는다, P2-5). 호스트가 시즌을 고치면 풀린다. 고치지 않았다 → P2-4(시즌 편집 화면에서 함께) (P2-4에서 해결: 앞으로 남은 시즌의 최소보다 짧은 최대 숙박은 400으로 막고 그 시즌의 이름·기간·최소를 알린다. 시즌 저장과 같은 빌라별 잠금 안에서 확인한다)

참고: `test` 브랜치에 `createApp({ env, db })` 주입 구조, 인증 복구, 마이그레이션 시도가 남아 있다. main과 갈라져 있어 병합 대상은 아니고, 설계 참고용으로만 본다.

---

## 2. 🔶 소유자 결정 필요

| ID | 질문 | 결정 전 기본 가정 |
|---|---|---|
| D1 | ✅ 결정(2026-12-10): `.env`의 DB는 운영용이지만 **출시 전이라 실데이터가 없고, 출시 직전에 초기화**한다. 그때까지 개발·수동 테스트에 써도 된다. | 자동 테스트는 계속 임베디드 DB만 쓴다. 원격 DB로 서버를 띄우려면 소유자가 `.claude/allow-remote-db` 파일을 만든다. 유출 비밀번호는 교체 완료(2026-12-10 소유자 확인). 출시 절차는 P6-3 참고 |
| D2 | ✅ 결정(2026-12-10, 갱신): **PayPal로 먼저 출시하고, Xendit은 계정이 준비되면 카드 결제용으로 추가**한다. 소유자는 인도네시아 개인 계좌만 있고 법인 계좌가 없다. Stripe는 쓰지 않으며 코드도 지웠다(P0-5). | PayPal은 USD로 청구·환불(환율 설정 불필요). Xendit은 IDR 청구(환율 설정 필요). 구현은 P3-3(PayPal), P3-5(Xendit). 키를 받기 전까지는 가짜 어댑터로 개발한다 |
| D3 | 취소·환불 정책 수치 | 푸터에 공개된 "체크인 14일 전까지 100%"를 기준으로, 이후 구간은 설정값(기본: 7일 전까지 50%, 이후 0%) |
| D4 | 세금·서비스료율, 청소비. (Xendit 추가 시에만) USD→IDR 적용 환율 | 12%, $50 유지. 가격과 PayPal 청구는 USD. 환율은 P3-5에서 호스트 설정값으로 추가(미설정이면 Xendit 결제 수단을 숨긴다). 모두 빌라별 설정으로 이동 |
| D5 | ✅ 결정(2026-12-10): Airbnb·Booking.com 등과 **병행 판매한다.** | iCal 동기화는 필수 → P1-7로 이동 |
| D6 | 게스트 연락 채널 | 이메일 + 사이트 내 메시지. WhatsApp은 링크만 |
| D7 | 즉시 확정인가, 호스트 승인제인가? | 결제 완료 시 즉시 확정 |
| D8 | 빌라는 2채 고정인가? | 고정. 단 ID 하드코딩은 제거(P4-1) |
| D9 | 한 사람이 계정 여러 개로 달력을 잡는 홀드 남용(#41)을 어디까지 막을까? | P1-8의 설정값: 같은 게스트가 30분 안에 자기 홀드와 겹치는 밤을 다시 잡으면 이전 만료 시각을 물려받는다. 계정당 홀드 생성은 시간당 10회, IP당 가입은 시간당 5회로 제한한다. 이메일 인증 의무화는 메일(P4-3) 이후 검토한다. (P1-8에서 이대로 구현. 남는 시간이 3분 미만이면 한 번만 10분으로 연장한다. 리뷰 결과 계정 3개로 이어 잡을 수 있다. 보강 여부를 정해야 한다(#59)) |
| D11 | 채널 달력이 갑자기 예약 0건으로 오면 그 채널에서 가져온 밤을 바로 풀까?(#52) 내보내기에 다른 채널에서 가져온 날짜도 넣을까?(#55) | 풀지 않고 보류한다. 호스트가 화면에서 확인해야 풀린다(P1-7). 정기 동기화는 풀지 않는다. 내보내기에는 직접 예약과 호스트 차단만 넣는다 |
| D10 | 빌라별 숙박 규칙: 최소·최대 숙박일, 예약 가능 기간(몇 개월 앞까지) | 빌라마다 1박~30박, 체크아웃이 오늘(발리)부터 18개월 이내(P1-5, `properties.min_nights`·`max_nights`·`booking_window_months`, 최대 365박·36개월). 인원 상한은 `properties.capacity`. 호스트 화면에서 바꾸는 것은 P2-1. 그 전에는 SQL로 바꾼다 |
| D12 | ✅ 결정(2026-12-14): **주말은 금·토 밤, 장기 숙박 할인은 주간 할인(7박 이상)과 월간 할인(28박 이상), 할인율 상한은 20%.** | 주말 요금은 고정가(비우면 기본가). 둘 다 해당하면 큰 쪽 하나만 적용하고, 숙박 요금에서만 뺀다(청소비 할인 없음). 세금은 할인 뒤 숙박 요금에 붙는다. 상한은 API 검사와 `010_discount_cap.sql`(CHECK)에 있다. 기본값은 주말 요금 없음·할인 0%라 호스트가 정하기 전에는 금액이 바뀌지 않는다 |
| D13 | ✅ 결정(2026-12-14): **비슷한 숙소의 가격은 호스트가 링크와 함께 직접 적는다**(P2-6). 다른 채널 페이지를 자동으로 읽지 않는다. Airbnb·Booking.com 약관이 자동 수집을 금지하고, 가격은 날짜·인원을 넣어야 나온다. | 유료 시장 데이터(AirDNA·PriceLabs 등) 연동은 필요해지면 다시 정한다. Claude 요약(P2-7)은 호스트가 적은 비교 결과만 보내고, 가격을 바꾸지 않고 제안만 한다 |

---

## 3. 작업 순서

### P0 — 지금 깨져 있는 것 (반나절)

> ⚠ P0-1 이후 예약 생성이 실제로 동작한다. **P1-1(날짜 하루 밀림), P1-4(결제 대기 홀드), P1-5(최대 숙박일·예약 가능 기간), P1-8(홀드 남용 방지), P2-1(가격·정원의 출처, #11)이 끝나기 전에는 결제사(PayPal)를 연결해 공개 환경에 배포하지 않는다.** 중복 예약·이중 청구가 가능하고(결함 #4, #6, #12), P1-4 이후에는 계정 하나로 달력 전체를 무기한 잡을 수 있다(#41). P3-3(2026-12-11)부터 PayPal 결제로 예약이 확정된다. `PAYPAL_*` 키가 있는 서버는 실제로 결제를 받는다.
>
> ⚠ P0-2 이후 게스트가 결제된 예약을 직접 취소할 수 있다. **P3-1과 P3-2가 함께 끝나기 전에는 결제 키를 넣어 배포하지 않는다.** 지금은 게스트가 취소하면 환불액이 계산되어 응답에 나오지만(P1-1 이후) 돈은 돌아가지 않고 `refunded` 표시가 남는다(#8). 결제사 환불을 P3-2 없이 붙이면 이중 환불이 가능하다(#27). 그 전에 꼭 배포해야 한다면 결제된 예약의 게스트 취소를 409("contact the host")로 막는 임시 작업을 먼저 넣는다.

- [x] **P0-1 예약 충돌 쿼리 수정.** `isBookingConflict`의 파라미터에 타입을 준다(`$4::bigint`). 같은 패턴이 다른 쿼리에 없는지 `db.js` 전체 확인.
  완료: `PLAN P0-1` 전용 테스트 3개 통과 + 제외 ID 분기 테스트 1개 추가. 원래 `P0-1, P0-2` 공동 표시였던 2개는 예약 생성까지 통과하고 게스트 취소 403(P0-2 원인)에서만 막혀 `PLAN P0-2`로 옮겼다.
- [x] **P0-2 ID 타입 통일.** pg 타입 파서로 BIGINT(OID 20)를 Number로 받게 하고, `===` 비교 지점을 전부 점검한다(취소, 리뷰 수정/삭제).
  완료: `PLAN P0-2` 테스트 통과. 이때 `PLAN P3-2` 테스트가 실패로 바뀌는 것이 정상이다(환불 버그가 드러남).
  결과: [lib/pgTypes.js](../lib/pgTypes.js)의 파서를 db.js에서 전역 등록했다. 2^53 이상 값은 다른 id로 반올림되지 않도록 RangeError를 던지고, 쿼리는 reject되며 pool은 계속 쓸 수 있다. JS에서 id를 비교하는 곳은 취소 핸들러 하나였다. 리뷰 수정·삭제는 SQL(`WHERE guest_id = $n`)에서 소유자를 비교하므로 영향이 없었고, 회귀 방지 테스트를 추가했다. 프론트의 id 비교는 양쪽이 모두 API 응답에서 오므로 함께 Number가 된다.
- [x] **P0-3 비밀값 안전장치.** `JWT_SECRET` 없으면 부팅 실패. `STRIPE_WEBHOOK_SECRET` 없으면 `/webhook`은 400. 테스트 환경은 [tests/helpers/testEnv.js](../tests/helpers/testEnv.js)에서 값을 주입하므로 영향 없음.
  완료: 두 경우를 검증하는 테스트 추가.
  결과: [lib/secrets.js](../lib/secrets.js)의 `requireJwtSecret`이 값이 없거나, 공백이거나, 저장소에 공개된 값(`supersecretjwtkey`, `.env.example` 자리표시자)이면 예외를 던진다. server.js는 import 시점에 이를 호출하므로 DB에 닿기 전에 부팅이 멈춘다. 웹훅은 비밀값이 없으면 맨 먼저 400을 돌려주고(Stripe가 재시도한다), 서명 없이 `req.body`를 쓰던 분기를 지웠다. 이 분기는 `/webhook/`·`/WEBHOOK`으로 실제 위조 확정이 가능했다(#29). 테스트: [tests/secrets.test.js](../tests/secrets.test.js)(순수 함수, 그리고 빈 임시 폴더를 cwd로 둔 자식 프로세스에서 server.js import). 웹훅 부분은 같은 날 P0-5에서 Stripe 웹훅째 지웠고, 웹훅 테스트도 P0-5 테스트로 대체했다.
- [x] **P0-4 🔶 D1 처리 안내.** 코드 작업 없음. 소유자에게 (a) Neon 비밀번호 교체, (b) 개발용 Neon 브랜치 생성 후 `.env`를 그쪽으로 변경, (c) GitHub 저장소 공개 여부 확인을 요청하고 결과를 진행 로그에 적는다.
  결과: (a) 유출 이후 이미 교체함(소유자 확인). 유출 범위는 `.env.example`의 `DATABASE_URL`, 2026-07-05 `5c955c7`부터 2026-12-05 `ca3253d`까지이고 공개된 `main` 기록에 남아 있다. 기록 재작성은 하지 않는다(교체로 무효화됨). (b) D1 결정(출시 전까지 이 DB를 개발용으로 쓰고 출시 직전 초기화)으로 대체해 만들지 않는다. (c) 저장소 `bomimee/airbnb`는 공개 상태다. 실제 Stripe 키는 기록에 커밋된 적이 없다(`.env.example`에는 `XXXX` 자리표시자만 있었다).
- [x] **P0-5 Stripe 제거 (2026-12-10 소유자 지시: Stripe는 쓰지 않으므로 관련 코드를 모두 지운다).** 원래 P0-5였던 "Stripe 결제 통화 고정"(#23)과 P0-3 리뷰 뒤 신설했던 P0-6(dev-local 결제 키)을 대체한다. P0-6의 내용은 PayPal 키를 읽기 시작할 때 필요하므로 P3-3으로 옮겼다.
  완료: 제거된 엔드포인트가 404이고 위조 결제 이벤트가 예약을 확정하지 못하는 테스트.
  결과: server.js에서 Stripe 클라이언트, `STRIPE_*` 환경변수, `/webhook`, `POST /api/payments/create-checkout-session`·`create-payment-intent`, `refundPaidBooking`, 그리고 이 코드만 쓰던 db.js import를 지웠다. `/webhook`만 JSON 파서에서 빼던 경로 비교(#29)도 함께 없어졌다. 취소 핸들러의 결제 완료 분기는 Stripe 키가 없을 때와 똑같이 동작한다(환불 호출 없이 `refunded` 기록, #8 → P3-2). 결제 화면([PaymentGateway.jsx](../src/views/PaymentGateway.jsx))은 Stripe 카드 입력과 "Booking Confirmed!" 화면을 지우고, 요약과 함께 "Online payment is not available yet, 날짜가 잡히지 않았고 청구되지 않았다"는 안내만 보여 준다. 예약 행은 만들지 않는다. `stripe`, `@stripe/*` 의존성, `.env.example`의 Stripe 항목, 테스트 헬퍼의 `STRIPE_*`와 P0-3에서 넣은 `processEnv` 옵션, `tests/webhook.test.js`를 지웠다. db.js의 결제 함수(`createPayment`, `markBookingPaid` 등)와 `payments` 테이블·기존 행은 P3-3에서 다시 쓰므로 그대로 두었다. **이제 P3-3 전까지 어떤 경로로도 예약이 확정되지 않는다.** ESLint 오류 48 → 46.

### P1 — 중복 예약이 절대 일어나지 않게 (핵심)

- [x] **P1-1 날짜 처리 일원화.**
  - pg `DATE`(OID 1082)를 문자열 `YYYY-MM-DD` 그대로 받도록 타입 파서 설정. `block_date.toISOString()` 같은 변환 제거.
  - `lib/dates.js`(서버·프론트 공용, 순수 함수): `addDays`, `nightsBetween`, `eachNight`, `todayInVillaTz`(Asia/Makassar). 문자열과 UTC 연산만 쓴다. 로컬 `Date` → `toISOString()` 조합 금지.
  - `calculateStayTotal`, `assertDatesValid`, `computeRefundPolicy`와 프론트 달력([BookingEngine.jsx](../src/views/BookingEngine.jsx), [HostDashboard.jsx](../src/views/HostDashboard.jsx), [Home.jsx](../src/views/Home.jsx), `getDatesInRange`)을 이 모듈로 교체.
  - 주의(P0-5 리뷰): 이 작업으로 `computeRefundPolicy`의 `Invalid Date`(#7)가 저절로 고쳐진다. 그러면 취소 응답에 `refundAmount > 0`이 나오는데 돈은 움직이지 않고 `refunded`만 기록된다(#8). 결제사가 없는 지금은 기존 행과 테스트 시드에서만 일어난다. P1-1을 끝낼 때 `PLAN P3-1`·`PLAN P3-2` todo 테스트의 결과가 어떻게 바뀌는지 진행 로그에 적는다. todo 해제는 P3-1·P3-2에서 한다.
  완료: `PLAN P1-1` 테스트 2개 통과 + `lib/dates.js` 단위 테스트(월말, 연말, 윤년).
  결과: [lib/dates.js](../lib/dates.js)(`isDateString`, `addDays`, `nightsBetween`, `eachNight`, `todayInVillaTz`, 달력용 `firstOfMonth`/`monthGrid`/`monthParts`/`dayOfMonth`)를 서버와 프론트가 같이 쓴다. pg DATE는 [lib/pgTypes.js](../lib/pgTypes.js)의 파서로 `YYYY-MM-DD` 문자열로 받는다. 그 밖의 값(`infinity`, BC, ISO가 아닌 DateStyle)은 쿼리를 실패시킨다. 그래서 차단일 POST는 `YYYY-MM-DD`가 아니면 400을 돌려준다(잘못된 행 하나가 차단일 조회 전체를 500으로 만드는 것을 막는다). 서버의 `calculateStayTotal`·`assertDatesValid`·`computeRefundPolicy`와 db.js의 차단일 조회, 프론트의 `isDateRangeAvailable`·Home 검색·BookingEngine·HostDashboard·AdminContent(PLAN 목록에 없던 호스트 요금/차단 달력, 같은 결함)를 바꿨다. "오늘"은 발리 날짜다. 예약 생성은 날짜를 엄격하게 검증한다(P1-5의 일부, 가용성 조회는 아직). 테스트 헬퍼 `daysFromNow`도 발리 날짜 기준으로 바꿨다. 화면은 브라우저 확장이 연결되지 않아 직접 클릭하지 못했다. 대신 Vite SSR로 세 달력을 고정 데이터로 렌더링해 Asia/Seoul·America/Los_Angeles·UTC에서 선택·범위·차단·예약·요금 칸이 모두 같은 날짜에 나오는지 확인했다.
- [x] **P1-2 마이그레이션 체계.** `sql/migrations/NNN_설명.sql` + `schema_migrations` 테이블 + `npm run migrate`. 현재 스키마를 `001_baseline.sql`로 옮기되 **기존 DB에 다시 실행해도 안전**해야 한다(`IF NOT EXISTS`). 서버 부팅 시의 `createTables`/`createPropertyTables`/`ALTER` 반복을 제거하고 테스트 헬퍼도 마이그레이션 러너를 쓰게 바꾼다. `sql/airbnb_like_schema.sql` 삭제. 이후 모든 스키마 변경은 새 마이그레이션 파일로만 한다(전진 전용, DROP 금지).
  완료: 빈 DB와 기존 스키마 DB 양쪽에서 러너가 성공하는 테스트.
  결과: 러너는 [lib/migrations.js](../lib/migrations.js)다. 파일마다 트랜잭션 하나와 `pg_advisory_xact_lock`을 쓰므로 Neon의 transaction 모드 pooler에서도 동시 실행이 안전하다. 체크섬(CRLF·BOM 무시)으로 적용된 파일이 바뀌었는지 확인하고, 번호 역전과 다른 도구가 만든 `schema_migrations`는 거부한다. 테이블 잠금은 5초까지만 기다린다. [001_baseline.sql](../sql/migrations/001_baseline.sql)은 예전 부팅 코드의 최종 형태를 그대로 만든다. 예전 형태의 `properties`(필수 slug, villa_id 없음)는 올려 맞춘다. 끝의 검사는 기존 테이블에 앱이 쓰는 컬럼이 없거나, 날짜·금액 타입이 다르거나, 앱이 채우지 않는 필수 컬럼이 있으면 전체를 롤백한다. `server.js`는 부팅할 때 스키마를 바꾸지 않고 상태만 읽는다. 적용 안 된 파일이나 바뀐 파일이 있으면 부팅을 거부하고, 예약 완료 처리는 listen 전에 끝낸다. `npm run migrate`(`-- --status`)는 소유자용이다. 가드가 에이전트의 실행을 막고, `dev:local`과 테스트 헬퍼는 같은 러너를 쓴다. 규칙은 [sql/migrations/README.md](../sql/migrations/README.md)에 있고, 체크섬은 테스트에 고정했다. 테스트 [tests/migrations.test.js](../tests/migrations.test.js) 18개가 확인하는 것:
  - 빈 DB와 예전 부팅 코드(원본 그대로 [fixture](../tests/fixtures/legacyBootSchema.js))로 만든 DB에서 러너가 성공한다. 행은 그대로이고, 컬럼·제약·인덱스는 새 DB와 같다.
  - 예전 properties DB를 올려 맞춘다. 옛 스키마 파일 형태의 bookings와 다른 타입이면 거부한다.
  - 부팅을 거부하고 스키마를 만들지 않는다.
  - 수정·실패·번호 역전·이름 규칙·동시 실행·잠금 시간 초과를 처리한다.
  - DROP을 금지하고 체크섬을 고정한다.

  실제 `.test-tools/dev-db`(예전 부팅 코드로 만든 DB)에서 적용·재실행했고 행 수는 변하지 않았다. **소유자 할 일: 다음에 `.env` DB로 서버를 띄우기 전에 `npm run migrate`를 한 번 실행한다.** 기존 테이블이 다른 형태(예: 옛 스키마 파일로 만든 bookings, `test` 브랜치 러너의 흔적)이면 아무것도 바꾸지 않고 문제 목록과 함께 멈춘다. 그때 어떻게 맞출지 결정해야 한다.
- [x] **P1-3 차단일 반영 + 공개 캘린더 API.**
  - 예약 가능 판정을 한 함수로 모은다: 활성 예약(P1-4의 정의) **또는** 차단일과 겹치면 불가.
  - `GET /api/properties/:villaId/calendar?from=YYYY-MM-DD&to=YYYY-MM-DD` (인증 불필요): 날짜별 `{ date, available, price }`. 예약자 정보는 절대 포함하지 않는다. 없는 빌라는 404(기존 `/availability`도 같게, 결함 #24).
  - 차단 API를 기간 단위로 바꾸고(`POST /api/properties/:villaId/blocks { startDate, endDate, reason }`, `DELETE`), 활성 예약이 있는 날짜는 차단 거부(409).
  완료: `PLAN P1-3` 테스트 2개 통과 + 캘린더 응답 테스트(예약일·차단일이 `available:false`, 개인정보 없음).
  결과: 차단은 이제 밤의 구간 `[start_date, end_date)`이다([002_block_ranges.sql](../sql/migrations/002_block_ranges.sql)). 기존 1박 행은 `[block_date, +1)`로 채웠고 `block_date`는 더 쓰지 않는다(NULL 허용). **이 마이그레이션은 이전 코드와 같이 돌 수 없다.** [README](../sql/migrations/README.md)의 "하위 호환이 아닌 파일"을 참고한다. 판정 기준은 db.js의 `getTakenRanges` 하나다. 이 함수는 활성 예약과 차단을 합쳐 날짜 구간만 돌려준다. 예약 생성, `/availability`, 캘린더가 모두 이것을 쓴다. "활성 예약"은 db.js의 상수(`ACTIVE_BOOKING`) 한 곳에 정의했고 아직 `confirmed`만이다(pending 포함은 P1-4). 캘린더 가격은 예약 총액과 같은 `loadNightlyRates`/[lib/pricing.js](../lib/pricing.js)에서 나온다. 날짜별 판정은 [lib/availability.js](../lib/availability.js)의 순수 함수다. 범위 검증도 여기 있다: 캘린더 최대 366박, 차단 최대 731박, `/availability`와 캘린더는 잘못된 날짜·뒤집힌 구간이면 400이다. 과거 체크인은 `available:false`이고 없는 빌라는 404다. 차단 해제(`DELETE ...?startDate&endDate`)는 그 밤들만 풀고, 더 긴 차단은 남는 조각으로 나눈다. 차단 생성과 해제는 빌라별 advisory lock(`withVillaLock`) 안에서 한다. 잠금이 없으면 같은 차단을 동시에 자르는 해제 두 개 중 하나가 사라진다(리뷰에서 재현). 옛 토글 `POST /api/blocked-dates`는 지웠고 `GET`은 그대로다(밤 목록). 호스트 달력 두 곳(HostDashboard, AdminContent)은 새 API를 쓴다. 서버가 거부하면 로컬 토글로 넘어가지 않고 이유를 표시하며, 요청은 한 번에 하나만 보낸다. 화면은 브라우저 확장이 연결되지 않아 직접 클릭하지 못했다. 대신 `dev:local`(002가 적용된 기존 개발 DB)에 화면이 보내는 요청 순서를 그대로 보내 확인했다(차단, 다시 불러오기, 캘린더, 게스트 예약 409, 해제).
- [x] **P1-4 DB 수준 중복 방지 + 결제 대기 홀드.**
  - 마이그레이션(`sql/migrations/003_...sql`, 002는 P1-3이 썼다. 규칙은 그 폴더의 README): `btree_gist` 확장, `bookings`에 `hold_expires_at`, `EXCLUDE USING gist (villa_id WITH =, daterange(check_in_date, check_out_date, '[)') WITH &&) WHERE (booking_status IN ('pending','confirmed'))`. 테스트 DB(PG 18)와 Neon 모두 `btree_gist`를 지원한다. **적용 전 기존 데이터에 겹치는 행이 있는지 검사하는 쿼리를 마이그레이션 주석과 로그에 남긴다.** 검사 대상은 `confirmed`끼리만이 아니라 `pending` 포함 겹침이다. P0-1 이후 `POST /api/bookings`가 호출마다 새 `pending`을 만들고 만료도 없어서, 수동 테스트에 쓰는 DB(D1)에는 겹치는 `pending`이 쌓여 있을 수 있다. 제약 추가 전에 오래된 `pending`을 `cancelled`로 정리하는 단계를 마이그레이션에 넣는다(행 삭제 금지).
  - `pending`은 결제 대기 홀드다(기본 15분, 설정값). 만료된 홀드는 정리 작업이 `cancelled`로 바꾼다(P3-4에서 스케줄링, 여기서는 예약 생성 직전에 해당 빌라의 만료 홀드를 정리).
  - 예약 생성은 한 트랜잭션: 빌라 단위 `pg_advisory_xact_lock` → 만료 홀드 정리 → 차단일 검사 → INSERT. 제약 위반(23P01)은 409로 변환.
    잠금은 P1-3이 만든 db.js의 `withVillaLock`을 쓴다(차단 생성·해제가 이미 이 잠금 안에서 돈다). EXCLUDE 제약은 `bookings` 안의 겹침만 잡고 예약과 차단 사이의 겹침은 못 잡는다. 그래서 예약 생성이 같은 잠금을 잡지 않으면 예약과 차단이 같은 밤에 동시에 성공해 불변식 3이 깨진다(P1-3 리뷰, #39). 예약과 차단이 같은 밤에 동시에 들어오면 정확히 하나만 성공하는 테스트를 넣는다. `ACTIVE_BOOKING`에 만료 전 `pending`을 넣으면 `PLAN P1-4` todo 테스트("a guest's unexpired hold takes its nights…", tests/calendar.test.js)가 통과해야 한다.
    BIGINT는 P0-2에서 Number로 파싱하고, 2^53을 넘는 값이면 쿼리가 RangeError로 실패한다. 그래서 `hashtextextended()` 같은 int8 해시값은 `SELECT` 결과 컬럼으로 받지 말고 잠금 함수의 인자로만 쓴다.
  - 같은 게스트의 재시도는 기존 홀드를 재사용한다. 이 흐름(`getPendingBooking`/`clearPendingBookings`)은 Stripe 엔드포인트에만 있었고 P0-5에서 엔드포인트와 함께 지워졌다. db.js 함수는 남아 있다.
  - 홀드 남용 방지(P0-5 리뷰): 지금 `POST /api/bookings`는 결제 경로 없이 남아 있어, 로그인한 누구나 확정도 만료도 되지 않는 `pending`을 무제한으로 만들 수 있다. 지금은 겹침 검사가 `confirmed`만 보므로 무해하다. 그러나 이 작업에서 `pending`이 날짜를 막게 되면 아무 계정이나 달력 전체를 막을 수 있다. 그래서 홀드 만료와 함께 사용자별 활성 홀드 상한(기본 1건, 설정값)을 넣고 테스트한다.
  - 웹훅 결제 성공 시 예약이 이미 `cancelled`(홀드 만료)면 확정하지 말고 전액 환불 대상으로 넘긴다(P3-3과 연결, 여기서는 확정만 막고 TODO 테스트를 남긴다).
  완료: `PLAN P1-4` 테스트 2개 통과 + 홀드 만료 후 다른 게스트가 예약 가능한지 테스트. **이 작업은 `booking-reviewer` 서브에이전트 리뷰 필수.**
  결과: [003_booking_holds.sql](../sql/migrations/003_booking_holds.sql)이 세 가지를 추가한다: `btree_gist`, `bookings.hold_expires_at`, EXCLUDE 제약 `bookings_no_shared_nights`.
  - 기존 `pending` 처리: 각 행은 `created_at + 15분`을 홀드로 받는다. 이미 지났거나 `created_at`이 없으면 `cancelled`가 된다(행 삭제 없음). 러너가 취소한 예약 번호를 로그로 남긴다. 그중 결제 행이 있는 예약은 provider·참조값과 함께 따로 적는다(웹훅이 유실되면 돈이 빠져나갔어도 결제 행은 `pending`으로 남는다).
  - 멈추는 경우: `succeeded` 결제가 붙은 `pending`, 체크아웃이 체크인보다 앞선 활성 예약, 겹치는 활성 예약이 있으면 전체를 롤백하고 멈춘다. 확인 쿼리는 파일 머리 주석에 있다.
  - 러너는 마이그레이션의 `RAISE NOTICE`(SQLSTATE 00000)만 커밋 뒤에 출력한다. 롤백된 파일의 알림과 "already exists, skipping"은 출력하지 않는다.
  - 설정값: 홀드 길이 15분, 게스트당 홀드 1건([lib/holds.js](../lib/holds.js)). 활성 예약(`ACTIVE_BOOKING`)은 `confirmed` 또는 만료 전 `pending`이다.

  예약 생성(`createBookingHold`)은 한 트랜잭션에서 아래 순서로 처리한다. 잠금 키는 정렬해서 잡으므로 게스트 잠금이 항상 빌라 잠금보다 먼저다.
  1. 게스트 잠금과 빌라 잠금을 잡는다.
  2. 그 빌라의 만료 홀드를 취소한다.
  3. 같은 게스트·빌라·날짜·인원·총액의 살아 있는 홀드가 있으면 그대로 돌려준다(200, 연장 없음).
  4. 상한을 넘는 그 게스트의 다른 홀드를 해제한다.
  5. `getTakenRanges`로 검사한다.
  6. INSERT한다. 23P01도 409다.

  409가 나면 전체가 롤백되어 기존 홀드는 남는다. 차단 생성·해제도 같은 빌라 잠금을 쓰고, 만료된 홀드는 차단 전에 취소한다(#39 해소). `markBookingPaid`는 살아 있는 홀드만 확정한다. 결과는 `confirmed | already_confirmed | not_live | not_found`로 구분해 돌려준다. P3-3이 capture와 웹훅의 중복을 환불 대상으로 오인하지 않게 하기 위해서다. 남아 있던 db.js 함수 `createBooking`/`getPendingBooking`/`clearPendingBookings`는 지웠다. todo를 해제한 테스트는 `PLAN P1-4` 3개다(booking 2, calendar 1).

  새로 추가한 테스트:
  - 홀드 만료 시각, 만료 전 다른 게스트 409와 만료 후 예약, 만료 홀드의 캘린더·availability 표시
  - 같은 요청 재사용(연장 없음), 가격이 바뀌면 새 홀드, 게스트당 1건(새 요청이 이전 홀드를 해제), 실패한 요청이 기존 홀드를 지키는지, 같은 게스트의 두 빌라 동시 요청
  - `markBookingPaid` 결과 4종
  - 잠금을 거치지 않은 쓰기와 맞물린 23P01 → 409 경로
  - 예약과 차단이 같은 밤에 동시에 들어올 때(5회)
  - 만료 홀드 위 차단
  - 003 테스트 4개(정리와 로그, 겹침·뒤집힘·결제된 pending에서 멈춤, 롤백 시 로그 없음)

  P3-3 todo 테스트 하나를 남겼다(만료 홀드에 온 결제 → 전액 환불).
- [x] **P1-5 예약 입력 검증.** 인원 ≤ 정원, 최소/최대 숙박일(빌라 설정), 예약 가능 기간(예: 오늘부터 18개월), 날짜 형식 엄격 검증(`YYYY-MM-DD` 정규식 + 실제 날짜). 검증은 `zod` 스키마로 통일하고 이후 엔드포인트도 같은 방식으로 한다. 가용성 조회(`/availability`, P1-3 캘린더)에도 같은 검증을 적용한다. 지금은 뒤집힌 구간이 `available:true`, PG 전용 형식(`today`, `20310708`)이 통과, JS는 받고 PG는 거부하는 날짜(`2031-02-29`)가 400이 아니라 500이다(결함 #24).
  - P1-1에서 `POST /api/bookings`와 차단일 POST는 `isDateString`으로 날짜 형식을 이미 검증한다. zod로 옮길 때 이 동작을 유지한다.
  - P1-3에서 `/availability`, 캘린더, 차단 API는 `nightRangeError`([lib/availability.js](../lib/availability.js))로 형식·순서·최대 길이를 이미 검증한다(400). zod로 옮길 때 이 동작을 유지한다. #24 중 남은 것은 없다.
  - `villaId` 형식도 공통으로 검증한다(예: `^[a-z0-9-]{1,50}$`). 지금은 NUL 문자가 든 villaId가 PG 오류(22021)로 500이 된다(#38, 캘린더·availability·리뷰 등 공개 경로 포함).
  - 최대 숙박일 검사는 `calculateStayTotal`보다 먼저 한다(P1-1 리뷰). 지금은 상한이 없어서, 로그인한 누구나 체크아웃 `9999-12-31`로 요청하면 약 290만 박을 순회해 요청 하나가 이벤트 루프를 0.5초쯤 막는다(배열은 만들지 않게 했다).
  - P1-4 이후 홀드가 밤을 막으므로, 최대 숙박일과 예약 가능 기간은 홀드 하나가 막을 수 있는 범위의 상한이기도 하다(#41). 출시 게이트 항목이다.
  완료: `PLAN P1-5` 테스트 통과 + 경계값 테스트.
  결과: 검증은 [lib/validation.js](../lib/validation.js)의 zod 스키마(zod 4를 직접 의존성으로 추가)로 통일했다.
  - 예약 생성, `/availability`, 캘린더, 차단 생성·해제는 `checkInput`을 거치고, 첫 문제를 `field: message`로 담은 400을 돌려준다. 모르는 필드는 버린다(클라이언트 금액 무시, 불변식 4).
  - 날짜 범위는 기존 `nightRangeError`를 그대로 써서 형식·순서·최대 길이와 메시지가 바뀌지 않았다.
  - `guests`는 1 이상의 정수이고 필수다(전에는 없으면 1). 예약 요청은 365박을 넘을 수 없다.
  - `villaId`는 `^[A-Za-z0-9_-]{1,50}$`(`properties.villa_id`가 VARCHAR(50))만 받는다. 모든 `:villaId` 경로는 `app.param`으로, 예약 본문은 스키마로, 빌라를 만드는 `PUT /api/villa-configs`는 키마다 검사한다(#38 해소).
  - Express·본문 파서가 4xx로 표시한 오류(해석할 수 없는 퍼센트 인코딩, JSON이 아닌 본문)는 500이 아니라 그 상태로 답한다.

  숙박 규칙은 빌라별이다. [004_stay_rules.sql](../sql/migrations/004_stay_rules.sql)이 `properties.min_nights`·`max_nights`·`booking_window_months`를 추가한다. 기본값은 1·30·18이고(🔶 D10), CHECK로 최대 365박·36개월을 둔다. 인원 상한은 기존 `capacity`다. 판정은 [lib/stayRules.js](../lib/stayRules.js)의 순수 함수 `stayRuleError`가 한다. 체크인이 발리 기준 오늘 이후인지, 숙박일이 최소~최대인지, 체크아웃이 `addMonths(오늘, 개월)` 이내인지, 인원이 정원 이하인지를 본다.
  - 예약 생성은 가격 계산 전에 이 함수로 거부하고(400), `calculateStayTotal`에도 365박 상한을 따로 두었다.
  - `/availability`는 같은 함수로 `{ available: false, reason }`을 준다. 막힌 밤도 예약인지 차단인지 구분하지 않고 같은 형식이다.
  - 캘린더는 예약 가능 기간 끝(`lastCheckOut`)부터 `available:false`이고, `stayRules { minNights, maxNights, maxGuests, lastCheckOut }`를 함께 준다. 캘린더의 1박 판정과 예약 판정이 경계에서 일치하는지는 리뷰에서 1·18·36개월 × 약 15개월치 날짜로 확인했다.
  - [lib/dates.js](../lib/dates.js)에 `addMonths`를 추가했다(월말은 그 달의 마지막 날로 맞춘다).

  테스트:
  - 단위: `tests/validation.test.js`, `tests/stayRules.test.js`, `addMonths`, `calendarDays`의 예약 가능 기간
  - API: 정원·인원 형식·최소/최대 숙박·기본 규칙과 예약 가능 기간·필드별 400, 캘린더 기간과 `stayRules`, availability의 reason, 잘못된 villaId 경로 400, JSON 아닌 본문 400, villa-configs 키 검사
  - 마이그레이션 004

  **소유자 확인:**
  - (1) 출시 전에 두 정원 값을 맞춘다(#11):
    `SELECT p.villa_id, p.capacity, c.config->>'capacity' FROM properties p JOIN villa_configs c USING (villa_id);`
  - (2) 형식에 맞지 않는 빌라 ID가 없는지 확인한다:
    `SELECT villa_id FROM villa_configs WHERE villa_id !~ '^[A-Za-z0-9_-]{1,50}$';`
    있으면 그 빌라는 모든 경로에서 400이 된다.
  - (3) D10의 기본값을 정한다.
- [x] **P1-6 프론트 가용성을 서버 기준으로.** 게스트 달력·홈 검색이 P1-3 캘린더 API를 쓴다. `sentilow_bookings`, `sentilow_blocked_dates` localStorage 캐시와 하드코딩된 2026-07 차단일·달력 초기 월을 제거. 예약 실패(409) 시 달력을 다시 불러오고 안내 문구 표시.
  - 달력 초기 월은 소유자 테스트 보고(2026-12-11, "모든 날짜가 비활성")로 먼저 고쳤다. 예약 달력과 호스트 달력이 지난 2026-07에서 열려 모든 날이 과거로 막혀 있었는데, 이제 발리 기준 이번 달(예약 달력은 고른 체크인의 달)에서 열린다. 남은 하드코딩은 AppContext의 2026-07 차단일 기본값이다.
  - 체크아웃 날짜는 막힌 날(다른 예약의 체크인 날, 차단일)이어도 고를 수 있게 한다. 막혀야 하는 것은 `[체크인, 체크아웃)`의 밤들이다(#34, 불변식 2). 서버는 이미 이렇게 판정한다.
  - P1-1에서 `sentilow_bookings` 캐시에서 `YYYY-MM-DD`가 아닌 항목(예전 타임스탬프)을 버리게 했다. 캐시를 지울 때 이 필터도 함께 지운다.
  - 캘린더의 `price`는 실제 청구 기준인 `properties.price_per_night`에서 나온다. 다른 화면은 아직 `villa_configs` 가격을 보여 주므로(#11) P2-1 전에 캘린더 가격을 화면에 섞으면 두 가격이 다르게 보일 수 있다. P1-6에서는 `available`만 쓰고, 가격 표시는 P2-1(견적 API)에 맞춘다.
  - 캘린더의 `available`은 밤 단위라서 최소 숙박일을 반영하지 않는다(P1-5 리뷰). 예: min 3박인데 두 예약 사이에 하루만 비면, 그 밤은 `true`이지만 어떤 숙박으로도 잡을 수 없다. 달력은 `stayRules`(`minNights`·`maxNights`·`lastCheckOut`)로 고를 수 있는 체크인·체크아웃을 계산한다. 인원 선택의 상한은 하드코딩된 4가 아니라 `stayRules.maxGuests`를 쓴다(`/availability`는 인원을 받지 않는다).
  완료: `npm run dev:local` + `npm run dev`로 게스트 A가 예약한 날짜가 게스트 B(다른 브라우저 프로필)에게 막혀 보이는지 직접 확인하고 진행 로그에 기록.

  결과: 게스트 달력과 홈 검색이 서버에 묻는다. 브라우저에 남은 예약·차단 사본은 없다.
  - `src/context/AppContext.jsx`:
    - `sentilow_bookings`·`sentilow_blocked_dates` 캐시, 2026-07 차단일 기본값, 로컬 판정 `isDateRangeAvailable`을 지웠다. 예전 키는 앱이 뜰 때 지운다.
    - 예약 목록은 메모리에만 두고 `bookingsStatus`(loading·ready·error)를 함께 둔다. 그래서 대시보드가 "예약 없음"과 "불러오는 중·실패"를 구분한다.
    - 새 함수 `fetchVillaCalendar`(공개 캘린더)와 `checkStayAvailability`(`/availability`)는 로그인 토큰이 있으면 함께 보낸다.
  - [lib/stayPicker.js](../lib/stayPicker.js)(순수 함수): 달력에서 고를 수 있는 날짜를 정한다.
    - 체크인: 최소 숙박일만큼 연속으로 빈 밤이 있으면 고를 수 있다.
    - 체크아웃: `[체크인, 체크아웃)`의 밤이 모두 비고 최소·최대 숙박일, `lastCheckOut` 안이면 고를 수 있다. 그날 밤이 막혀 있어도 된다(#34).
    - 서버가 아직 답하지 않은 밤은 고를 수 없다.
    - 요청 범위는 보이는 6주, 최소 숙박일만큼의 여유, 고른 숙박으로 정하고 366박을 넘지 않는다.
  - `src/views/BookingEngine.jsx`:
    - 달마다 캘린더를 불러와 빌라별로 모은다. 늦게 온 옛 응답은 버린다.
    - 고른 날짜를 더는 예약할 수 없으면 선택을 지우고 이유를 보여 준다. 예: 409 뒤 돌아온 경우, 홈 검색 날짜가 이 빌라의 숙박 규칙에 맞지 않는 경우.
    - 인원 상한은 `stayRules.maxGuests`다. 검색 인원을 줄였으면 알린다.
    - 훅을 early return 앞으로 옮겨 rules-of-hooks 오류가 없어졌다(lint 39 → 29).
  - `src/views/Home.jsx`: 검색은 두 빌라의 `/availability`를 묻는다. 배지는 가능, 불가(이유는 title), 확인 중·확인 실패 중 하나다.
  - 리뷰 반영(중요): 결제 화면에서 달력으로 돌아온 게스트에게 자기 15분 홀드가 "남이 잡은 날"로 보였다.
    - 서버 `createBookingHold`는 그 게스트의 홀드를 재사용하거나 풀어 준다. 그래서 공개 캘린더와 `/availability`가 선택적으로 Bearer 토큰을 받게 했다. 그 게스트 자신의 `pending` 홀드는 빈 밤으로 답한다(`getTakenRanges`의 `openHoldsOf`).
    - 예외: PayPal capture가 진행 중인 홀드는 본인에게도 막힌 채로 둔다(#50을 부추기지 않게).
    - 토큰이 없거나 틀리면 익명 요청이다. 응답이 사용자마다 다르므로 `Vary: Authorization`을 붙인다.
    - 예약 생성과 호스트 차단은 지금처럼 모든 홀드를 본다.
  - 재리뷰 반영(경미):
    - 결제가 진행 중이거나 결과를 모르는 단계(paying·processing·uncertain)에서는 결제 화면의 "Back to Booking Calendar"를 숨긴다. capture 응답을 못 받은 홀드는 기록이 없어 본인에게 빈 밤으로 보이기 때문이다(#50).
    - 로그아웃하거나 계정이 바뀐 뒤 도착한 예약 목록 응답은 버린다.
    - 본인 홀드 비교는 `guest_id IS NOT DISTINCT FROM`으로 한다. 나중에 `guest_id`가 없는 행(P1-7 외부 예약)이 생겨도 빈 밤으로 새지 않게 하기 위해서다.
  - 테스트:
    - [tests/stayPicker.test.js](../tests/stayPicker.test.js): 선택 규칙과 요청 범위, 프론트에 캐시·하드코딩 날짜가 없는지 검사.
    - `tests/calendar.test.js`: 본인 홀드가 본인, 다른 게스트, 익명, 잘못된 토큰에게 각각 어떻게 보이는지, 겹치는 재요청 201, capture 진행 중 홀드는 막힘.
  - 확인(2026-12-11, `dev:local:paypal` + `dev`, Chrome):
    - 다른 계정(게스트 A)이 API로 잡은 Sunset 2027-05-10~13 홀드가 게스트 B 브라우저의 달력과 홈 검색에서 막혀 보였다. 이 브라우저는 그 예약을 한 번도 본 적이 없다.
    - 05-08 체크인 → 05-10 체크아웃(A의 첫날)을 고를 수 있었다.
    - B가 고른 날짜를 A가 먼저 잡자 결제 화면이 409를 받았다. 달력으로 돌아오자 안내와 함께 선택이 지워지고 새 상태가 보였다.
    - B가 결제 화면에서 돌아오면 자기 날짜가 그대로 선택돼 있고, 익명에게는 막혀 보이며, 다시 진행하면 같은 홀드(남은 시간 유지)를 쓴다.
    - 한 브라우저 프로필에서 다른 계정(API)과 비교했다. 브라우저 저장소를 공유하지 않는 조건은 같다.
- [x] **P1-7 외부 채널 iCal 동기화 (D5 확정으로 필수).**
  - 내보내기: 빌라별 `GET /ical/:villaId/:secret.ics` — 확정 예약(결제 대기 홀드는 제외)과 호스트 차단일을 VEVENT로 내보낸다. 예약자 정보는 넣지 않는다. secret은 빌라별 무작위 토큰이고 호스트가 재발급할 수 있다.
  - 가져오기: `external_calendars(villa_id, name, url, last_synced_at, last_error)`. 주기 작업(기본 15분)이 각 URL을 받아 `availability_blocks`에 `source='ical:<id>'`와 외부 UID를 붙여 반영한다. 외부에서 사라진 이벤트는 해당 source의 차단만 해제한다(호스트 수동 차단은 건드리지 않는다). P1-3에서 기간 단위로 바꾼 차단 구조를 쓴다. 반영은 `withVillaLock` 안에서 한다(예약 생성·차단과 같은 잠금).
  - P1-3의 `unblockNights`(호스트 해제)는 출처와 상관없이 겹치는 차단을 모두 지우고, 쪼갠 조각에는 정해진 컬럼만 복사한다(#40). `source`/UID 컬럼을 추가할 때 고친다. 호스트 해제는 수동 차단에만 적용하고(가져온 차단은 다른 채널의 실제 예약이다), 쪼갠 조각에도 source/UID를 남긴다.
  - 충돌 처리: 가져온 외부 예약이 이미 확정된 직접 예약과 겹치면 **자동 취소하지 않고** 호스트 대시보드에 경고로 올린다(메일 알림은 P4-3 이후).
  - 호스트 화면: 채널별 URL 등록, 마지막 동기화 시각·오류 표시, "지금 동기화" 버튼, 내보내기 URL 복사. 채널 쪽 반영은 수 분~수 시간 늦으므로 실시간 방지가 아니라는 안내 문구를 넣는다.
  - 파서는 종일 이벤트(`DTSTART;VALUE=DATE`, DTEND는 배타), 시각이 있는 이벤트, 줄 접힘(folding)을 처리한다. 가져오는 URL은 http(s)만 허용하고 사설 IP 대역 요청을 막는다(SSRF).
  완료: 고정 .ics 픽스처로 파서 단위 테스트, 가져온 날짜가 예약 409·캘린더 `available:false`가 되는 테스트, 외부 이벤트 삭제 시 해제 테스트, 내보내기에 개인정보가 없는지 테스트. `booking-reviewer` 리뷰 필수.
  - 결과(2026-12-11):
    - 스키마 `006_ical_sync.sql`(추가만):
      - `availability_blocks.source`(기존 행은 `'manual'`)와 `external_uid`. 가져온 행은 `'ical:<id>'`이고 같은 이벤트·구간은 유일하다.
      - `external_calendars` 테이블.
      - `ical_exports(villa_id, token)`. 공개 `GET /api/properties`가 `properties` 행을 통째로(`SELECT *`) 내보내므로 토큰은 별도 테이블에 둔다.
    - 파서 `lib/ical.js`(순수 함수):
      - 줄 접힘, CRLF/CR/LF, BOM, 따옴표 안의 파라미터를 처리한다. 종일 일정과 시각 일정(UTC, TZID, floating, DURATION)을 읽는다.
      - VALARM·VTIMEZONE 안의 속성은 무시한다. 취소·free(TRANSPARENT) 일정은 제외한다.
      - 잘린 피드, HTML, 빈 문자열은 오류로 처리한다. 마지막 정상 반영을 유지한다.
      - 가져온 구간은 어제 밤부터 36개월+7일 안으로 자른다. 7일은 자정에 예약 가능 기간이 늘어난 뒤 다음 동기화 전까지 끝 밤이 비지 않게 하는 여유다. 표현할 수 없을 만큼 먼 종료(거대한 DURATION 등)도 그 끝으로 자른다. 범위에서 며칠 이상 벗어난 단발 일정은 날짜 계산 없이 건너뛴다(수백 년 전 같은 엉뚱한 일정 하나로 피드 전체가 거부되지 않게). 피드당 최대 1000건이다.
    - 가져오기 `lib/icalFetch.js`:
      - http(s)와 기본 포트만 받는다. user:pass@는 거부한다.
      - 소켓의 DNS 조회 안에서 모든 주소가 공인 IP인지 확인한다(사설·특수 대역, IPv6에 담긴 IPv4 형태). 그래서 DNS rebinding에도 확인한 주소에만 연결한다.
      - 리다이렉트는 hop마다 다시 검사하고 최대 3회다. 15초 제한, 2MB 제한이 있다.
    - 동기화 `lib/channelSync.js`:
      - 서버가 뜰 때 15분 주기로 돈다. 호스트의 "지금 동기화"로도 돈다.
      - 빌라 잠금 안에서 그 채널의 차단만 피드와 같게 맞춘다(추가·삭제).
      - 그 밤의 결제 전 홀드는 취소한다. capture 진행 중 홀드와 확정 예약은 건드리지 않고 충돌로 표시한다.
      - 먼저 시작한 fetch는 나중에 반영된 결과를 덮지 못한다.
      - 실패(가져오기·해석·저장)는 `last_error`로 남긴다. 빈 피드는 보류한다(#52, 🔶 D11).
    - capture 직전에 그 밤이 차단됐는지도 본다. 차단됐으면 PayPal을 부르지 않고 409 `DATES_TAKEN`이다.
    - 호스트 해제는 수동 차단만 지운다(#40). 채널 캘린더를 지우면 그 채널에서 가져온 밤도 풀린다.
    - 내보내기 `GET /ical/:villaId/:token.ics`:
      - 확정 예약과 호스트 차단을 종일 "Not available"로만 내보낸다.
      - UID는 토큰 기반 HMAC이라 예약 id도 드러나지 않는다.
      - 토큰은 timing-safe로 비교한다. 재발급하면 옛 링크는 404다.
    - 호스트 화면:
      - 채널 패널([src/components/ChannelCalendars.jsx](../src/components/ChannelCalendars.jsx)): 내보내기 링크 복사·재발급, 채널 추가·삭제, 마지막 동기화, 오류, 실시간이 아니라는 안내, 빈 피드 해제 확인.
      - 대시보드 상단에 충돌 경고와, 마지막 동기화가 실패했거나 보류된 채널 달력을 띄운다(`/api/ical/conflicts`의 `failingCalendars`).
      - 두 호스트 달력(대시보드, 콘텐츠 관리)에서 가져온 밤은 점선 파랑으로 표시하고 토글하지 않는다.
  - 테스트:
    - `tests/ical.test.js` 21개: 픽스처 2개, 시간대·정오 반올림, 범위 자르기, 범위 밖 엉뚱한 날짜, 지난·진행 중 반복 일정(UNTIL이 DTSTART보다 이른 경우, RRULE 두 줄), 깨진 피드, 내보내기 왕복, SSRF 주소·DNS·리다이렉트.
    - `tests/channel-sync.test.js` 22개: 예약 409와 캘린더 `available:false`, 사라진 이벤트 해제, 빈 피드 보류·해제, 저장 실패 기록, 늦게 온 동기화 결과·오류 무시, 홀드 취소·충돌, capture 거부, 이미 결제된 홀드는 capture·웹훅 모두 확정 후 충돌 표시, 겹친 구간 표시, 해제 규칙, 내보내기 개인정보·토큰, 권한·입력.
  - 확인(2026-12-11, `dev:local:paypal` + `dev`, Chrome, 로컬 DB):
    - 실제 공개 피드(Google 인도네시아 공휴일)를 HTTPS로 받았다. 일정 202건이 모두 TRANSPARENT라 0건을 가져온 것이 맞다.
    - 로컬 DB에 넣은 가져온 차단과 확정 예약으로 충돌 배너, 달력 표시, 지금 동기화 보류·해제, 내보내기 응답(`text/calendar`, `no-store`, 개인정보 없음)을 확인했다. 확인용 데이터는 지웠다.
- [x] **P1-8 🔶 홀드 남용 방지 (P1-4 리뷰, #41, 출시 게이트).** 기준은 D9의 기본 가정이다(설정값).
  - 재홀드 연장 금지: 같은 게스트가 자기 홀드(살아 있거나, 해제·만료된 지 30분 이내)와 겹치는 밤을 다시 잡으면, 새 홀드는 이전 홀드의 만료 시각을 물려받는다(늘어나지 않는다). 이미 지났으면 409로 거부한다. 인원·날짜만 바꾸는 요청으로 홀드를 무기한 이어 가는 경로를 막는 것이 목적이다.
  - 계정당 홀드 생성 횟수 제한(기본 시간당 10회)과 IP당 가입 제한(기본 시간당 5회). 제한은 DB에 기록해 서버 재시작·여러 인스턴스에서도 유지한다. 초과는 429다.
  - P5-2의 일반 rate limit과 겹치는 부분은 같은 미들웨어를 쓰게 정리한다.
  완료: 인원만 바꿔 다시 잡아도 만료 시각이 같은지, 만료 직후 재요청이 거부되는지, 횟수 초과 429 테스트. `booking-reviewer` 리뷰 필수.
  - P3-3과의 충돌(P3-3 리뷰): P3-3은 남은 시간이 3분(`MIN_MINUTES_LEFT_TO_PAY`) 미만인 같은 숙박 홀드를 새 15분 홀드로 바꾼다. 그래야 늦게 돌아온 게스트가 결제할 수 있다. 위 "만료 시각 물려받기"를 그대로 넣으면 그런 게스트는 `HOLD_ENDING`만 받는다. 이 경우를 어떻게 다룰지 정한다. 예: 물려받되 결제 가능한 최소 시간은 보장하고, 그 연장은 1회만 허용한다.
  - 결과(2026-12-11):
    - 설정값([lib/holds.js](../lib/holds.js)): 재홀드 창 30분, 연장 10분(1회), 계정당 시간 10회, 주소당 가입 시간 5회.
    - 재홀드(`createBookingHold`, 순수 판정 `nextHoldTerms`):
      - 같은 게스트의 같은 빌라 홀드 중 결제되지 않았고, 살아 있거나 끝난 지 30분이 안 된 것을 본다. 다른 요청·취소(게스트, 호스트, 채널 동기화)로 풀린 것도 포함한다.
      - 밤마다 그 밤을 덮은 홀드 중 가장 늦은 끝을 구하고, 새 홀드는 그중 가장 이른 끝을 물려받는다. 끝이 이미 지난 밤이 있으면 409 `HOLD_ENDED`와 `Retry-After`(모든 밤이 다시 비는 시각)를 준다. 그래서 밤 하나는 한 번에 최대 15분 + 연장 10분 잡히고, 그 뒤 30분은 같은 게스트가 못 잡는다(리뷰에서 엇갈린 이웃 밤까지 확인).
      - 남은 시간이 3분 미만이면 한 번만 10분으로 연장한다(`bookings.hold_extended`). 그래서 늦게 돌아온 게스트도 결제할 수 있다(P3-3 충돌 해소).
      - PayPal이 돈을 받은 적이 있는 홀드(환불 대기 포함)는 빼고 센다.
    - 시간당 홀드 수는 `bookings.created_at`으로 게스트 잠금 안에서 센다. 같은 홀드를 다시 받는 요청은 세지 않는다. 초과하면 429 `TOO_MANY_HOLDS`다.
    - 가입 제한: `rate_limit_events` 테이블과 `takeRateLimitSlot`(bucket+subject 잠금, 24시간 지난 행 삭제)을 쓴다. 회원가입과 Google 첫 로그인에 적용하고, 초과는 429 `TOO_MANY_SIGNUPS`다. 주소는 IPv4 그대로, IPv6는 /64로 센다([lib/clientAddress.js](../lib/clientAddress.js)).
    - 새 환경변수 `TRUST_PROXY`(.env.example): 프록시 뒤에서 게스트 주소를 읽는다. `true`, `/0`, 4홉 이상은 거부한다. 설정 없이 X-Forwarded-For가 오면 한 번 경고한다(#60).
    - 스키마 `007_hold_abuse.sql`(추가만): `bookings.hold_extended`, 인덱스 2개, `rate_limit_events`.
    - 남은 것: 계정 여러 개로 이어 잡기(#59, 🔶 D9).
  - 테스트: `tests/hold-abuse.test.js` 14개
    - 판정 규칙, TRUST_PROXY, 주소 정규화
    - 인원만 바꿔도 같은 끝, 겹치는·풀린 홀드의 끝 승계, 취소 뒤 재요청
    - 만료 직후 409와 창이 지난 뒤 새 홀드, 결제된 홀드 제외
    - 연장 1회 뒤 승계와 거절, 엇갈린 이웃 밤(밤마다 자기 끝, 끝난 밤과 살아 있는 밤이 섞인 요청의 Retry-After)
    - 시간당 429, 주소당·IPv6 /64 가입 429(포트가 붙은 주소 포함), TRUST_PROXY 없이 X-Forwarded-For 무시
    - 기존 예약·캘린더·결제 테스트는 시간당 상한 때문에 테스트마다 새 게스트를 쓴다. 테스트 사용자는 저마다 다른 주소에서 가입한다.

### P2 — 가격 관리

- [x] **P2-1 가격의 출처를 하나로.** `properties`가 기준이다. 기본가, 청소비, 세율, 통화, 정원, 최소 숙박일을 `properties` 컬럼으로 두고 `PUT /api/properties/:villaId`로 수정한다. `villa_configs.price`는 읽기 호환만 남기고 UI는 properties 값을 표시. `PUT /api/villa-configs`로 가격이 들어오면 properties에도 반영(이행 기간).
  - 정원도 같은 처리를 한다(#11). 예약의 인원 상한과 캘린더 `stayRules.maxGuests`는 `properties.capacity`인데, 호스트 화면은 `villa_configs.config.capacity`만 고친다. P1-5가 추가한 숙박 규칙(`min_nights`, `max_nights`, `booking_window_months`, 🔶 D10)도 `PUT /api/properties/:villaId`로 고치고 호스트 화면에 둔다. 최소 숙박일 컬럼은 P1-5에서 이미 만들었다.
  - 견적 API를 만들 때는 예약 생성과 같은 경로(`loadVilla` → `stayRuleError` → `calculateStayTotal`)를 쓴다. 견적과 청구가 규칙 검사까지 같아야 한다(불변식 4).
  `POST /api/quotes { villaId, checkInDate, checkOutDate, guests }` → 야간별 요금·수수료·총액·적용 취소정책. **프론트는 금액을 직접 계산하지 않고 이 응답만 표시한다.** 결제 생성도 같은 함수를 호출한다.
  완료: `PLAN P2-1` 테스트 통과 + 견적 총액 = 예약 `total_amount` 테스트.
  - 결과(2026-12-11):
    - 스키마 `008_property_pricing.sql`(추가만): `properties.cleaning_fee`(기본 50), `tax_rate`(기본 0.12), `currency`('USD'만). 지금까지 코드에 박혀 있던 값이라 기존 빌라의 금액은 그대로다. 기존 값은 하나도 바꾸지 않는다. 대신 두 가지를 NOTICE로 알린다: `villa_configs`가 다른 가격·정원을 보여 주던 빌라, 가격이 0 미만이거나 정원이 1 미만인 빌라. 가격·정원에는 DB 제약을 걸지 않았다. 서버가 부팅할 때마다 하는 복사(`INSERT … ON CONFLICT DO NOTHING`)가 CHECK에 먼저 걸려, 옛 config에 음수가 있는 빌라 하나 때문에 서버가 뜨지 않게 되기 때문이다(리뷰). 값 검사는 API가 한다.
    - 계산: [lib/pricing.js](../lib/pricing.js) `stayQuote`(밤별 요금, 청소비, 세금은 숙박 요금에만 달러 단위 반올림, 센트 단위 합계)와 `villaFees`. [lib/cancellation.js](../lib/cancellation.js)는 환불 구간(값은 그대로)과 견적용 `cancellationPolicyFor`를 둔다. 서버의 `quoteStay`(숙박 규칙 → 요금)를 견적과 예약 생성이 함께 쓴다. `calculateStayTotal`, `CLEANING_FEE`, `TAX_RATE`는 지웠다. `computeRefundPolicy`의 출력은 바이트 단위로 같다(리뷰 확인).
    - API: 공개 `POST /api/quotes`(본문은 예약과 같은 스키마, 숙박 규칙 400, 없는 빌라 404, 아무것도 잡지 않음)는 밤별 요금, 청소비, 세율, 세금, 총액, 통화, 취소 정책을 돌려준다. `PUT /api/properties/:villaId`(호스트·관리자)는 기본가, 청소비, 세율, 정원, 최소·최대 숙박일, 예약 가능 기간 중 보낸 필드만 바꾼다(`propertyPricingSchema`: 센트까지, 세율 0 이상 1 미만, 최소 ≤ 최대, 저장값과 어긋나면 400).
    - 이행 기간: `PUT /api/villa-configs`의 가격·정원이 저장된 사본과 다르면 검증한 뒤 `properties`에 쓴다. 같으면 사본이 되돌아온 것으로 보고 무시한다. 그래서 요금 폼으로 바꾼 값을 예전에 열어 둔 화면이 되돌리지 못한다. 값이 없으면 사본을 유지한다. 지금 화면은 가격·정원을 빼고 저장한다. 요금 폼은 사본을 고치지 않는다. 사본은 "옛 화면이 마지막으로 저장한 값"이라는 판별 기준으로 남긴다(리뷰 지적을 검토하고 유지).
    - 화면: 예약 화면은 견적만 표시한다(금액 계산 없음. 실패하면 Proceed가 다시 묻는다). 홈·빌라 상세·결제 화면의 가격·정원·세율은 `properties` 값이다. 홈 검색 인원은 빌라 정원까지 고를 수 있다(#49). 호스트 콘텐츠 화면에 요금·인원·숙박 규칙 폼(`VillaPricingForm`)이 있다.
    - 결제 화면(리뷰): 화면의 홀드가 아직 살아 있으면(결제 최소 3분 + 30초) 다시 요청하지 않고 그 홀드로 PayPal 주문을 만든다. 그래서 호스트가 가격·정원을 바꿔도 결제 중인 홀드는 잡힌 금액 그대로 결제된다(불변식 5). 끝나 가는 홀드만 다시 요청한다(1회 연장, P1-8). 그때 총액이 바뀌었으면 PayPal을 열기 전에 새 금액을 보여 주고 멈춘다.
    - 예약 화면에는 취소 정책을 아직 표시하지 않는다. 푸터(14일)와 코드(8일 이상 100%)가 달라서다 → P3-1.
    - 발견해서 넘긴 것: #61(새 빌라의 `properties` 행은 부팅 때 생긴다).
  - 테스트:
    - `tests/quotes.test.js` 8개: 견적 총액·밤별 요금·내역 = 예약 홀드·청구(캘린더 가격 포함), 견적과 예약의 규칙 오류 동일, 로그인 없이 견적·홀드 없음·취소 정책, 요금 폼 값이 견적·캘린더 규칙에 반영, 가격 변경 뒤에도 기존 예약 금액 유지, 권한·입력 오류(401·403·400·404), villa-configs 이행 규칙(동기화, 되돌림 무시, 사본 유지, 잘못된 값 400), 옛 config 값이 이상해도 부팅 복사가 동작
    - `tests/stayQuote.test.js` 7개: 견적 계산, 센트·세금 반올림, 365박 상한, 환불 구간 경계, 정책 표시와 실제 환불의 일치, 요금 폼 스키마
    - `tests/paypal.test.js`: 홀드 뒤 가격이 바뀌어도 PayPal 주문은 홀드 금액이고, 다시 요청하면 새 규칙으로 판정
    - `tests/migrations.test.js`: 008 적용 전후 값 보존, NOTICE 두 종류, 새 제약, 체크섬 고정
    - `PLAN P2-1` todo 1개를 해제했다.
- [x] **P2-2 요금 규칙 검증·수정.** 겹침 검사를 양끝 포함 기준으로 수정(`daterange(start, end, '[]')`), 음수·0·역전 기간은 400, `PUT /api/properties/:villaId/pricing/:id` 추가, 삭제·수정 시 villaId 소속 확인.
  - 날짜는 P1-5의 범위 스키마([lib/validation.js](../lib/validation.js)의 `withNightRange` 방식)로 검증한다(#44). 지금은 `"today"`, `"2031-07-08 BC"`가 그대로 저장되고 `"2031-02-29"`는 500이다.
  - **띄엄띄엄 떨어진 날짜를 함께 골라 같은 가격을 한 번에 설정(2026-12-11 소유자 요청).** 지금 호스트 달력의 "가격 설정"은 시작일과 종료일, 연속된 한 구간만 고른다.
    - 화면: "가격 설정" 모드에서 날짜를 누를 때마다 선택에 넣고 빼고, Shift+클릭으로 직전 날짜부터 구간을 더한다. "선택한 N일에 가격 설정"으로 모달을 열고, "선택 해제"로 비운다. 지난 날짜는 고를 수 없다.
    - API: `POST /api/properties/:villaId/pricing`이 `{ dates: ["YYYY-MM-DD", …], pricePerNight, label }`도 받는다. 서버가 이어진 날짜끼리 묶어 구간마다 규칙 한 줄을 만들고(P2-3의 "날짜별로 행을 복제하지 않는다"와 같은 원칙), 한 트랜잭션에서 전부 저장하거나 하나도 저장하지 않는다. 날짜는 중복 없이 최대 366개이고, 지난 날짜·형식 오류·가격 오류는 400이다.
    - 이미 가격 규칙이 있는 날짜가 섞이면 기본은 409이고, 겹치는 날짜를 알려 주며 아무것도 저장하지 않는다. 덮어쓰기(기존 규칙을 쪼개 새 가격으로 바꾸기)는 소유자가 원하면 추가한다.
    - 테스트: 떨어진 날짜 3개와 이어진 날짜 묶음이 규칙 몇 줄로 저장되는지, 견적이 그 날짜에만 새 가격을 쓰는지, 겹침 409에서 아무것도 저장되지 않는지, 400 입력들, 권한(401·403).
  완료: `PLAN P2-2` 테스트 2개 통과 + 여러 날짜 가격 설정 테스트 + `dev:local`에서 떨어진 날짜를 골라 가격을 설정하는 화면 확인.
  - 결과(2026-12-15):
    - 검증([lib/validation.js](../lib/validation.js)): 추가는 `priceRuleSchema`, 수정은 `priceRuleEditSchema`, 날짜 목록은 `priceDatesSchema`, 경로 id는 `priceRuleParamSchema`. 날짜는 실제 `YYYY-MM-DD`(#44)이고 끝날 ≥ 시작일, 양끝 포함 최대 731일. 새 규칙은 시작일이 오늘(빌라 시간대) 이후, 수정은 끝날이 오늘 이후다(이미 시작한 규칙의 가격도 바꿀 수 있게). 가격은 기본가와 같은 `villaPriceSchema`($1~$100,000, 센트), 라벨은 80자까지(앞뒤 공백 제거, 비우면 null).
    - 저장([db.js](../db.js)): `createPriceRules`·`updatePriceRule`·`deletePriceRule`. 빌라별 잠금(`price-rules:<villa>`) 안에서 겹침 검사와 쓰기를 한다. 겹침은 `daterange(…, '[]') &&`로, `nightlyRate`(양끝 포함)와 같은 기준이다. 수정·삭제는 `id`와 `villa_id`를 함께 본다. 수정은 UPDATE 한 번이라 견적은 옛 값이나 새 값 중 하나만 본다.
    - API: `POST`(구간 또는 `dates`), `PUT /pricing/:pricingId`(새로), `DELETE`. 모두 호스트·관리자만. 400 `field: message`, 404 빌라·규칙 없음(다른 빌라의 규칙 포함), 409는 겹치는 날짜와 기존 규칙을 알려 준다(`conflicts`: id, 기간, 가격, 겹친 날짜). 덮어쓰기는 하지 않는다(기본 가정).
    - 여러 날짜: `consecutiveRuns`([lib/dates.js](../lib/dates.js))로 이어진 날짜끼리 묶어 구간마다 한 줄을 한 트랜잭션에 저장한다. 최대 366개, 중복·지난 날짜는 400.
    - 화면([AdminContent.jsx](../src/views/AdminContent.jsx)): "가격 설정" 모드에서 날짜를 누르면 넣고 빼고, Shift+클릭은 마지막으로 누른 날부터 구간을 더한다(지난 날과 이미 가격이 있는 날은 빼고 몇 일을 뺐는지 알려 준다). 이미 가격이 있는 날을 누르면 목록에서 고치라고 안내한다. 선택 바에 "선택한 N일"과 묶음, "선택한 N일에 가격 설정", "선택 해제". 모달은 몇 줄로 저장되는지 보여 주고 서버 오류를 모달 안에 표시한다. 설정된 가격 목록에 수정(끝나지 않은 규칙만)과 삭제 확인을 더했다.
    - booking-reviewer: 치명·중요 없음. 경미 3건 반영: 끝날이 9999-12-31인 규칙의 겹침이 500이던 것(겹친 날짜를 셀 때 끝 다음 날을 만들지 않는다), 테스트 3종 추가, `.env.example`의 관계없는 빈 줄은 커밋에서 뺐다. 옛 행 겹침 메시지의 중복 날짜도 한 번만 적는다. 운영 데이터 후속은 #65·P2-8.
    - 이전 테스트 하나를 바꿨다: `tests/quotes.test.js`의 $0.10 날짜 규칙은 API가 받지 않게 되어 SQL로 넣는다(P2-2 전에 저장된 행이 있어도 1달러 방어가 동작하는지 확인하는 테스트로 남김).
    - 참고: 호스트별 빌라 소유 개념은 앱 전체에 없어(`properties.host_id` 미사용) 호스트 계정이면 어느 빌라의 규칙이든 고칠 수 있다. 이번 변경에서 생긴 것이 아니다.
  - 테스트:
    - `tests/pricing.test.js` 12개 추가: 범위 입력 400(#44 날짜, 역전, 지난 시작일, 732일, 가격 0·0.5·소수 셋째 자리·문자열·없음, 라벨 81자)과 오늘 하루·센트 가격 201, 401·403·404(관리자 허용), 수정이 견적에 반영·자기 날짜 허용·다른 규칙과 겹치면 409, 다른 빌라로 수정·삭제 404와 id 형식 400, 동시 추가 3건 중 1건만 저장, 떨어진 날짜 묶음 3줄과 견적, 겹침 409에 아무것도 저장 안 됨, 날짜 목록 400(빈 목록, 문자열, 중복, 2월 29일, 형식, 지난 날짜, 367개)과 연속 366일 1줄, 9999-12-31 겹침 409, 이미 시작한 규칙 수정(끝날이 지나면 400), 수정·삭제 뒤에도 기존 예약 금액 유지, P2-2 전 겹친 행(먼저 시작한 규칙이 적용, 뒤 규칙 수정 409, 구간을 줄이면 200)
    - `tests/dates.test.js`: `consecutiveRuns`(빈 목록, 월말·중복, 윤일·연말)
    - `PLAN P2-2` todo 2개를 해제했다.
  - 화면 확인(dev:local과 같은 스크립트·시드 + Chrome): 12/17, 12/19를 누르고 12/21을 누른 뒤 12/23을 Shift+클릭해 5일을 골라 $250 "Picked"로 저장했다. 규칙 3줄이 생겼고, 견적 12/16~24는 $180·250·180·250·180·250·250·250·180, 달력 칸에 $250이 표시됐다. 가격이 있는 12/23을 누르면 안내가 나왔다. 12/21~23 규칙을 12/19부터로 고치면 모달 안에 409 안내가 나오고 저장되지 않았다. 12/21~24 $260으로 고치면 저장됐다. 12/16→12/26 Shift 구간은 가격이 있는 6일을 빼고 5일을 골랐다. 새로고침 뒤에도 콘솔 오류 없음. 확인 중 가격 모달의 `autoFocus`가 페이지를 2,000px쯤 스크롤시켜 뺐다. 기본 `.test-tools/dev-db`는 이전 실행에서 남은 postgres 프로세스가 잡고 있어 `dev:local`이 시작되지 않았다(#66). 그 프로세스는 멈추지 않았고, `dev-local.mjs` 사본을 임시 DB 폴더로 돌려 확인한 뒤 사본과 폴더를 지웠다.
- [x] **P2-3 주말 요금·장기 숙박 할인 (2026-12-14 소유자 요청으로 P2-2보다 먼저).** 소유자 요청: "숙박 규칙은 웹에서 관리자가 관리할 수 있게, 최대 숙박일, 언제까지 숙박 날짜를 열어둘지, 기본 가격과 주말 가격, 할인율 등을 조정할 수 있게". 숙박 규칙(최소·최대 숙박일, 예약 가능 기간)과 기본가는 P2-1의 호스트 요금 폼에 이미 있다. 이 작업은 빠진 주말 요금과 장기 숙박 할인을 같은 폼과 같은 계산 함수에 더한다.
  - 한 밤의 요금: 특정 기간 규칙(달력의 "가격 설정") > 주말 요금 > 기본가. 주말은 금·토 밤이다(🔶 D12). 주말 요금이 비어 있으면 기본가.
  - 장기 숙박 할인: 주간 할인(7박 이상)·월간 할인(28박 이상) %(설정값, 기본 0, 최대 20%). 둘 다 해당하면 큰 쪽 하나만. 숙박 요금에서만 빼고(센트 단위), 세금은 할인 뒤 숙박 요금에 붙는다. 청소비는 할인하지 않는다(🔶 D12).
  - 견적·예약·캘린더가 같은 `stayQuote`/`nightlyRate`를 쓴다(불변식 4). 이미 받은 예약의 금액은 바뀌지 않는다(불변식 5).
  - 화면: 호스트 요금 폼에 주말 요금·할인 칸, 예약 가능 기간이 오늘 기준 언제까지인지 표시. 예약·결제 화면에 요금별 박 수와 할인 줄, 빌라 상세에 주말 요금과 할인.
  완료: 단위 테스트(요일, 우선순위, 할인 구간·반올림) + API 테스트(견적 = 캘린더 = 예약 금액, 기존 예약 금액 유지, 입력 오류·권한) + 009 마이그레이션 테스트 + `dev:local` 화면 확인.
  - 결과(2026-12-14):
    - 스키마 `009_weekend_and_long_stay.sql`(추가만): `properties.weekend_price`(NULL = 기본가), `weekly_discount`·`monthly_discount`(비율, 기본 0), CHECK(주말 요금 1 이상, 할인 0 이상 1 미만). 기존 값은 하나도 바꾸지 않아 소유자가 정하기 전에는 금액이 그대로다.
    - 계산: [lib/pricing.js](../lib/pricing.js) `nightlyRate`(날짜 규칙 > 금·토 밤 주말 요금 > 기본가), `stayQuote`의 `discount`(`{ minNights, rate, amount }` 또는 null, 센트 단위), `villaFees`·`weekendPriceOf`. [lib/dates.js](../lib/dates.js) `weekdayOf`(문자열만으로 요일). 서버 `loadVilla`가 주말 요금을 넘긴다.
    - 세금은 센트로 반올림한 숙박 요금에 붙인다(리뷰). 그래서 할인이 없는 견적도 세금이 정확히 x.50달러인 드문 경우 1달러 오른다. 예전 값은 부동소수 합(18,644.999…)에서 나온 내림이었다. 확정 예약은 저장된 총액이라 영향이 없다. 배포 전에 잡힌 pending 홀드를 배포 뒤 다시 요청하면 새 홀드로 바뀌고 결제 화면이 새 금액을 알린다.
    - 할인 뒤 숙박 요금이 1달러 미만이면 견적·예약이 409다(리뷰: 99.99% 할인은 유효한 입력이라 총액 0 홀드가 생기고 결제할 수 없었다). 소유자가 상한을 20%로 정했다(D12). `010_discount_cap.sql`(추가만: 20%를 넘는 빌라가 있으면 이름을 알리고 멈춤, CHECK)과 API 검사로 막는다. 상한 뒤에도 1달러 방어는 남겼다. 날짜 규칙이 아직 1달러 미만 요금을 받기 때문이다(#44, P2-2).
    - 이름(D12): 7박 이상은 주간 할인(Weekly discount), 28박 이상은 월간 할인(Monthly discount).
    - API: `PUT /api/properties/:villaId`가 `weekendPrice`(null이면 지움), `weeklyDiscount`, `monthlyDiscount`도 받는다. 견적·예약 응답의 내역에 `discount`가 있다.
    - 화면: 호스트 요금 폼을 요금 / 장기 숙박 할인 / 인원·숙박 규칙으로 나눴다. 예약 가능 기간이 오늘 기준 어느 체크아웃까지인지, 할인이 적용될 숙박이 없을 때(최대 숙박일), 28박 할인이 7박 할인보다 크지 않을 때, 할인율이 50% 이상일 때 알린다. 예약·결제 화면은 요금별 박 수(`$180 x 5 nights, $220 x 2 nights`)와 할인 줄을 보여 준다(금액은 서버 견적). 빌라 상세는 주말 요금과, 실제로 받을 수 있는 할인만 보여 준다.
    - 발견해서 넘긴 것: #62(예약 행에 요금 내역이 남지 않는다).
  - 테스트:
    - `tests/stayQuote.test.js`: 요일, 한 밤의 요금 우선순위, 할인 구간(6·7·27·28박, 큰 쪽 하나, 같은 비율), 센트 반올림, 세금 x.50 경계, 폼 스키마
    - `tests/quotes.test.js`: 주말 요금·할인이 견적 = 캘린더 = 예약 금액, 날짜 규칙이 주말 요금보다 우선, 주말 요금 지우기, 기존 예약 금액 유지, 1달러 미만 409, 잘못된 입력 400
    - `tests/paypal.test.js`: 할인된 홀드의 PayPal 주문액 = 견적 총액(73544센트), 홀드 뒤 할인이 바뀌면 다시 요청할 때만 새 금액의 홀드로 바뀐다
    - `tests/migrations.test.js`: 009 적용 전후 값 보존, 기본값, 새 제약, 부팅 복사, 체크섬 고정
- [x] **P2-6 비슷한 숙소 가격 비교, 링크로 직접 입력 (2026-12-14 소유자 요청으로 P2-2보다 먼저).** 소유자 요청: "다른 비슷한 숙소(같은 방 개수에 비슷한 스펙)의 가격을 읽어와서 다른 숙소는 어떻게 판매하고 있는지 확인". 🔶 D13에 따라 페이지를 자동으로 읽지 않고, 호스트가 링크와 함께 가격·스펙을 적는다.
  - 저장: 빌라별 비교 숙소 목록 `competitor_listings`(011 마이그레이션, 추가만). 링크(http·https만), 이름, 침실 수, 욕실 수·최대 인원·개인 수영장·지역(선택), 평일 1박 요금, 주말(금·토 밤) 1박 요금(비우면 평일과 같음), 주간·월간 할인(비우면 없음), 청소비(선택), 확인한 날짜(오늘 이전), 메모. 금액은 USD다(호스트가 환산해 적는다). 빌라당 최대 30곳이고, 같은 링크는 한 번만 넣는다.
  - 서버는 링크를 열지 않는다(서버가 임의 주소에 요청하는 문제와 약관 문제가 생기지 않는다). 화면은 http(s) 링크만 새 탭으로 연다.
  - 비교는 순수 함수 [lib/marketComparison.js](../lib/marketComparison.js)가 한다. 우리 빌라와 침실 수가 같은 숙소만 통계에 넣고, 다른 숙소는 목록에만 둔다. 항목은 평일 1박, 주말 1박, 주간 할인, 월간 할인, 청소비, 7박과 28박 숙박의 할인 뒤 1박 평균(청소비·세금 제외)이다. 연속한 7박에는 금·토 밤이 꼭 2박, 28박에는 8박 들어 있다. 항목마다 우리 값, 중앙값, 최저·최고, 숙소 수, 차이(요금은 %, 할인은 %p)를 낸다. 우리 값은 `properties`의 기준 요금이다(달력의 특정 기간 요금은 넣지 않는다). 확인한 지 60일이 지난 숙소는 따로 표시한다.
  - API(호스트·관리자만): `GET/POST /api/properties/:villaId/competitors`, `PUT/DELETE /api/properties/:villaId/competitors/:listingId`. 공개 API에는 나가지 않는다.
  - 화면: 호스트 화면의 "콘텐츠 관리" 탭, 캘린더 관리와 요금 폼 사이에 "비슷한 숙소 가격 비교" 카드를 둔다. 요금 폼 바로 위라 비교를 보고 값을 고칠 수 있다. 비교 요약 표, 목록(링크, 확인 날짜, 수정·삭제), 추가 폼이 들어간다.
  완료: 단위 테스트(중앙값, 침실 수 필터, 7박·28박 평균, 차이, 오래된 확인) + API 테스트(추가·수정·삭제·목록, 비교 결과, 401·403, 잘못된 입력 400, 다른 빌라의 항목 404, 중복·개수 409) + 011 마이그레이션 테스트 + `dev:local` 화면 확인.
  - 결과(2026-12-14):
    - 스키마 `011_competitor_listings.sql`(새 테이블만): 값마다 CHECK(링크는 `http(s)://`로 시작, 요금 1달러 이상, 할인 0 이상 1 미만, 메모 500자 등), `UNIQUE (villa_id, url)`.
    - 비교: [lib/marketComparison.js](../lib/marketComparison.js) `marketReport`·`stayAverage`·`ourMarketValues`·`platformOf`·`isStale`. 중앙값은 센트(할인은 1/10000) 정수로 구해 짝수 개일 때도 정확히 반올림한다. 요금 차이는 중앙값 대비 %(소수 한 자리), 할인 차이는 %p다. 7박·28박 평균은 예약과 같은 규칙(해당하는 할인 중 큰 쪽 하나)으로 센트 단위로 계산한다. 다른 숙소의 할인은 20% 상한(D12)을 받지 않는다.
    - 우리 침실 수는 `villa_configs`(호스트가 고치는 값)를 먼저 쓰고, 없으면 `properties.bedrooms`(#63)를 쓴다.
    - API: 네 경로 모두 비교 결과 전체를 돌려주고, 추가·수정은 `listing`도 함께 준다. 수정은 모든 칸을 바꾼다(빠진 칸은 기본값). 추가의 개수 확인과 INSERT는 빌라별 잠금 안에서 한다(예약 잠금과는 다른 키).
    - 화면: [src/components/CompetitorListings.jsx](../src/components/CompetitorListings.jsx). 링크는 `rel="noopener noreferrer nofollow"`로 새 탭에서 연다. 요금 폼이나 방 개수가 저장되면 비교를 다시 불러온다.
  - 테스트:
    - `tests/marketComparison.test.js`: 7박·28박 평균과 센트 반올림, 침실 수 필터와 행별 값, 짝수 개 중앙값, 중앙값 0, 비교 대상 없음, 60일 경계, 채널 이름, 우리 값의 출처, 입력 스키마(기본값, 거부 26가지, 필수 4칸)
    - `tests/competitors.test.js`: 추가 → 비교(우리 값, 중앙값, 차이), 가격 변경 반영, 수정·삭제, 다른 빌라의 항목 404, 401·403(관리자 허용), 공개 경로에 나가지 않음, 400·404, 중복 링크·30곳 상한 409
    - `tests/migrations.test.js`: 011 적용 전후 `properties` 그대로, 기본값, 제약, 같은 빌라의 같은 링크 거부, 체크섬 고정
  - 화면 확인(`dev:local` + Chrome): Sunrise(침실 2)에 침실 2 숙소 하나(평일 $200·주말 $250·주간 10%·월간 25%·청소비 $60)를 폼으로 넣으니 표가 평일 10% 낮음, 28박 평균 12% 높음 등으로 나왔다. 침실 3 숙소는 흐리게 "비교에서 뺌"과 60일 경과 표시로 나왔다. 수정(평일 $170) 반영, `javascript:` 링크는 오류 문구로 거부, 요금 폼에서 주말 요금을 저장하면 표가 바로 바뀌었다. 콘솔 오류 없음. 확인 뒤 로컬 값은 되돌렸다.
- [x] **P2-7 Claude 가격 요약 (P2-6 다음).** P2-6의 비교 결과를 Claude API에 보내 한국어 요약과 조정 제안(주말 요금, 할인)을 받는다. 제안만 하고 값은 바꾸지 않는다. 바꾸는 것은 호스트가 요금 폼에서 한다. 게스트·예약 정보는 보내지 않는다. 호출은 어댑터 뒤에 두고 테스트는 가짜 구현을 쓴다. 키(`ANTHROPIC_API_KEY`, `.env.example`에 추가)가 없으면 화면의 버튼이 꺼지고 API는 503이다. 호스트가 누를 때만 호출한다(자동 호출 없음).
  완료: 가짜 어댑터로 API 테스트(보내는 내용에 게스트 정보 없음, 401·403, 키 없음 503, 호출 실패 502) + 화면 확인. 실제 호출은 소유자가 키를 넣은 뒤 수동으로 확인한다.
  - 결과(2026-12-15):
    - 보내는 것과 답 읽기: 순수 함수 [lib/priceAdvice.js](../lib/priceAdvice.js). 보내는 것은 우리 빌라의 기준 요금·침실 수·욕실 수·정원, 침실 수가 같은 비교 숙소의 채널 이름·스펙·지역·가격·확인 날짜(이름 대신 A, B, …), P2-6 비교표, 계산 규칙(금·토 밤, 7박·28박, 할인 상한 20%)이다. 링크, 숙소 이름, 메모, 침실 수가 다른 숙소, 게스트·예약은 보내지 않는다. 할인은 %로 보낸다.
    - 답은 structured outputs(JSON schema)로 받는다: 요약(한국어)과 제안 목록(평일 1박, 주말 1박, 주간·월간 할인 %, 청소비 중에서 항목당 하나, 이유). 서버가 다시 검사해 요금 폼이 받지 않는 값(1달러 미만, 할인 20% 초과, 10만 달러 초과, 음수), 지금과 같은 값, 같은 항목의 두 번째 제안은 버린다. 금액은 센트, 할인은 1/10000로 반올림한다. 화면에는 요금 폼의 필드 이름(`pricePerNight` 등)과 단위로 준다.
    - 어댑터: [lib/priceAdvisor/claude.js](../lib/priceAdvisor/claude.js)(`@anthropic-ai/sdk` 1.21). 모델 `claude-opus-5-5`, effort `medium`, `max_tokens` 16000. 안전 분류기가 거절하면 같은 호출 안에서 권장 대체 모델로 다시 시도한다(`fallbacks: "default"`, 베타 `server-side-fallback-2026-07-01`). 거절, 잘림, JSON이 아님, 키·요청 거부, 연결 실패는 종류별 오류가 되고 API는 502로 알린다. 키는 `ANTHROPIC_API_KEY`에서만 읽는다(같은 컴퓨터의 다른 로그인 정보를 쓰지 않는다). 테스트는 [lib/priceAdvisor/fake.js](../lib/priceAdvisor/fake.js).
    - API: `POST /api/properties/:villaId/competitors/advice`(호스트·관리자). 503 키 없음, 404 빌라 없음, 409 침실 수가 같은 숙소 없음 또는 같은 빌라의 요약이 이미 진행 중, 429 빌라당 한 시간 10번(`PRICE_ADVICE_PER_HOUR`, P1-8의 `takeRateLimitSlot`), 502 쓸 수 있는 답 없음. 비교 조회 응답에 `priceAdvice: { available, perHour }`를 더했다. 요약은 저장하지 않는다.
    - 화면: 비교 카드의 비교표 아래 "Claude 가격 요약". 키가 없으면 버튼이 꺼지고 이유를 적는다. 요약, 제안 표(항목, 지금, 제안 값, 이유), "제안일 뿐 요금은 바뀌지 않았습니다"를 보여 준다. 요약 뒤 비교가 바뀌면 다시 받으라고 알린다.
    - 키가 새는 경로를 막았다: 테스트 환경과 `dev:local`은 `ANTHROPIC_API_KEY`를 비운다. `dev:local`에서 실제 요약을 보려면 `npm run dev:local -- --claude`(유료 호출).
    - 비용: 한 번에 입력 수천 토큰, 출력(생각 포함) 수천 토큰으로 대략 몇 센트에서 10센트 안팎으로 본다. 실제 값은 키를 넣은 뒤 Console 사용량에서 확인한다.
  - 테스트:
    - `tests/priceAdvice.test.js`: 보내는 내용(링크·이름·메모·다른 침실 수 숙소 없음, 할인 %, 비교표 행), 비교 숙소가 없으면 요청 없음, 제안 검사(상한, 1달러 미만, 같은 값, 중복, 모르는 항목, 숫자 아님), 주말 요금이 없는 빌라의 주말 제안, 요약 없는 답 거부, 스키마(닫힌 객체, 숫자·길이 제한 없음), 어댑터 요청 값(모델, fallbacks, effort, JSON schema, thinking 파라미터 없음), 거절·잘림·JSON 아님·대체 모델 뒤 텍스트, SDK 오류 분류(401·400 rejected, 429·529·연결 실패 unavailable), 키 유무, `dev:local` 키 비우기
    - `tests/competitors.test.js`: 키 없음 503과 `priceAdvice.available`, 요약·제안 정상 + 보내는 내용에 게스트 이메일·이름·숙소 이름·링크·메모 없음 + 요금 행 그대로, 401·403(관리자 허용), 404·409(Claude 호출 없음), 실패·거절·잘림·빈 요약 502, 동시 요청 409·시간당 상한 429(다른 빌라는 따로)
  - 화면 확인(`dev:local` + Chrome, 키 없음): 서버 로그 `[price-advice] off`, 카드의 "Claude 가격 요약" 버튼이 흐리게 꺼지고 키가 없다는 안내가 나왔다(사이트에 꺼진 버튼 스타일이 없어 이 버튼에만 넣었다). 실제 API는 503. 켜진 화면은 그 탭의 fetch를 가짜 응답으로 바꿔 확인했다: 누르면 "요약을 쓰는 중..."으로 꺼지고, 요약(문단 나눔), 제안 표(주말 "평일과 같음 → $220", 주간 할인 "0% → 5%"), "제안일 뿐 요금은 바뀌지 않았습니다"가 나왔다. 429는 오류 상자에 "(30분 뒤 다시)"와 함께 나오고 이전 요약은 남았다. 비교 숙소를 고치면 "요약을 받은 뒤 비교가 바뀌었습니다"가 나왔다. 새로고침 뒤 콘솔 오류 없음. 확인 뒤 로컬 비교 숙소는 지웠다. 실제 Claude 호출은 키가 없어 확인하지 못했다(소유자 확인 필요).
- [x] **P2-8 요금 규칙 DB 제약 (P2-2 리뷰에서 나눔, #65).** "한 밤에 규칙 하나"를 잠금뿐 아니라 DB가 보장하게 한다.
  - 먼저 소유자 할 일: 운영 DB에서 읽기 전용 점검 쿼리 두 개를 실행한다. 나온 행은 호스트 화면에서 고친다(뒤 규칙의 시작일을 하루 미루거나 삭제). 2026-12-15 실행 결과 둘 다 없음. 마이그레이션을 배포하기 직전에 한 번 더 실행한다.
    ```sql
    SELECT a.villa_id, a.id, a.start_date, a.end_date, a.price_per_night, b.id, b.start_date, b.end_date, b.price_per_night
    FROM date_pricing a JOIN date_pricing b ON b.villa_id = a.villa_id AND b.id > a.id
     AND daterange(a.start_date, a.end_date, '[]') && daterange(b.start_date, b.end_date, '[]');
    SELECT id, villa_id, start_date, end_date, price_per_night FROM date_pricing
    WHERE start_date < DATE '0001-01-01' OR price_per_night < 1 OR end_date - start_date + 1 > 731;
    ```
  - 전진 마이그레이션: 010처럼 위반 행이 있으면 빌라와 기간을 알리고 멈추는 사전 검사, 그 뒤 `EXCLUDE USING gist (villa_id WITH =, daterange(start_date, end_date, '[]') WITH &&)`(btree_gist는 003에 있다), `CHECK (price_per_night >= 1)`, BC 날짜 금지 CHECK.
  - 서버는 제약 위반(23P01)을 지금과 같은 409로 바꾼다.
  완료: 마이그레이션 테스트(위반 행이 있으면 멈추고 알림, 없으면 적용, 체크섬 고정) + 잠금을 거치지 않은 동시 INSERT도 DB가 막는 테스트.
  결과: [012_price_rule_constraints.sql](../sql/migrations/012_price_rule_constraints.sql). 사전 검사가 하루를 함께 쓰는 규칙 쌍과, 1달러 미만이거나 1년 이전에 시작하는 규칙을 빌라·규칙 번호·기간과 함께 알리고 아무것도 바꾸지 않고 멈춘다. 이상이 없으면 `date_pricing_one_rule_a_day`(EXCLUDE, 양끝 포함), `date_pricing_price_min`(1달러 이상), `date_pricing_from_year_1`을 더한다. 행은 바꾸지 않는다. 이전 코드도 잠금 안에서 같은 규칙을 지키므로 그대로 돈다. 731일 상한은 명세대로 API만 막는다.
    - 서버: 규칙 추가·수정이 23P01을 받으면 롤백 뒤 겹치는 규칙을 다시 찾아, 잠금 안 검사와 같은 409(`conflicts` 포함)로 답한다. 그 사이 그 규칙이 다시 사라졌으면 일반 409다. 시점을 맞출 수 없어 이 분기는 테스트가 없다.
    - `quoteStay`의 "숙박 합계 1달러 이상" 검사는 이제 유효한 데이터로는 닿지 않는 마지막 방어선이라 테스트가 없다.
    - 테스트: `tests/migrations.test.js`(위반 행이 있으면 이름을 대고 멈추며 행과 제약이 그대로, 고친 뒤 적용, 직접 쓴 겹침·이어진 날·다른 빌라·9999-12-31·1달러 미만·BC 시작·UPDATE, 잠금 없는 동시 INSERT 두 개 중 하나만 저장, 체크섬 고정), `tests/pricing.test.js`(잠금을 거치지 않은 규칙이 먼저 들어오면 추가·날짜 선택·수정이 23P01 경로로 같은 409와 `conflicts`를 주고 아무것도 저장하지 않음. P2-2의 옛 겹침 행 테스트는 DB가 그런 행을 받지 않아 이것으로 바꿨다), `tests/quotes.test.js`(0.10달러 규칙 대신, DB가 그런 규칙을 거부하고 가장 싼 숙박이 1달러임을 확인).
    - booking-reviewer: 치명·중요 없음. 경미 2건 반영(위 두 분기의 설명, 테스트 주석이 검증하지 않는 것을 말하던 것). `.env.example`의 관계없는 빈 줄은 커밋에서 뺐다.
    - 소유자 할 일: (1) dev 브랜치로 서버를 띄우던 터미널에서 `npm run migrate`를 한 번 더 실행한다. 012가 적용되기 전에는 서버가 부팅을 거부한다. (2) production에 적용하기 직전에 위 점검 쿼리를 다시 실행한다. production 적용은 #37 정리 뒤다.
- [x] **P2-5 시즌 요금·일괄 조정.** (P2-3에서 나눔) 요금 우선순위에 시즌을 넣는다: 특정 기간 규칙 > 시즌 > 주말 요금 > 기본가.
  - 시즌: 이름(성수기/비수기/피크), 기간(연도 지정 또는 매년 반복), 고정가 또는 기본가 대비 ±%, 시즌별 최소 숙박일.
  - 주말 요금을 고정가 대신 기본가 대비 ±%로도 정할 수 있게 할지는 소유자가 원하면 여기서 한다.
  - 일괄 조정: "선택 기간 전체 +10%" 같은 작업은 규칙 한 줄로 표현(행을 날짜별로 복제하지 않는다).
  완료: `lib/pricing.js` 단위 테스트(우선순위, 시즌 경계, 매년 반복, 반올림) + API 테스트. 금액은 정수(최소 통화 단위)로 계산한다.
  결과: [013_price_seasons.sql](../sql/migrations/013_price_seasons.sql)(새 테이블 `price_seasons`만 더한다. 기존 행은 바꾸지 않는다), 계산은 [lib/seasons.js](../lib/seasons.js).
    - 시즌 한 줄: 이름(40자), 기간(양끝 포함), `yearly`(매년 반복이면 월-일만 본다. 12-20~01-10처럼 해를 넘길 수 있다), 고정가(`pricePerNight`, 1달러 이상)와 비율(`adjustRate`, -50%~+300%, 소수 넷째 자리까지) 중 하나, 최소 숙박일(1~365, 비우면 아래 순서로 물려받는다).
    - 요금: 기간 규칙 > 시즌 > 주말 요금 > 기본가. 한 밤에 연도 지정 시즌과 매년 시즌이 함께 걸리면 연도 지정이 이긴다(올해만 다른 값을 줄 수 있게). 같은 종류끼리는 하루도 겹칠 수 없다. API가 빌라별 잠금 안에서 409(`conflicts`)로 막고, 연도 지정끼리는 DB EXCLUDE도 막는다(매년 시즌은 월-일 비교라 DB 제약 없이 잠금이 지킨다).
    - 비율은 정수 센트로 계산한다: 그 밤의 평소 요금(센트) × (1 + 비율)을 반올림. 한 밤이 1달러 아래로 내려갈 수 있어 `quoteStay`의 "숙박 합계 1달러 이상" 검사에 다시 닿는다(테스트 있음).
    - 2월 29일: 매년 시즌은 02-29로 시작하거나 끝날 수 없고, 윤년의 02-29는 02-28로 본다(02-28에 끝나는 시즌이 02-29도 덮는다).
    - 최소 숙박: 체크인 날을 덮는 시즌의 값(연도 지정 > 매년 > 빌라). 연도 지정 시즌이 비워 두면 그 날을 덮는 매년 시즌 값을 따른다. 견적·예약·가용성 API와 게스트 달력이 같은 값을 쓴다. 캘린더 API는 날마다 `minNights`를 준다(빌라 규칙이라 예약자 정보가 아니다). 시즌 최소가 빌라 최대 숙박보다 길면 저장할 때 400.
    - 일괄 조정 "선택 기간 +10%"는 연도 지정 시즌 한 줄(`adjustRate: 0.1`)이다. 날짜별 행을 만들지 않는다.
    - API: `GET /api/properties/:villaId/seasons`(공개), `POST`, `PUT /:seasonId`, `DELETE /:seasonId`(호스트·관리자). 연도 지정 시즌은 새로 만들 때 시작일이, 고칠 때는 끝날이 오늘 이후여야 한다(진행 중인 시즌은 고칠 수 있다). 호스트 편집 화면은 P2-4.
    - 기존 예약 금액은 그대로다(예약 시점 스냅샷). 시즌을 고친 뒤에도 예약 금액이 같은지 테스트한다.
    - 테스트: `tests/seasons.test.js` 9개(덮는 날, 해 넘김, 2월 29일, 연도 지정 우선, 겹침 판정, 센트 반올림, 요금 우선순위, 견적 합계, 최소 숙박 상속, 입력 검증), `tests/seasonsApi.test.js` 8개(추가·조회·수정·삭제, 권한·404·400, 겹침 409, 우선순위 요금 [100,120,180,180,90,120,100]과 시즌 수정 뒤 기존 예약 불변, 매년+연도 지정, 최소 숙박이 견적·예약·가용성·캘린더에서 같은지, 1달러 미만 409, 잠금을 거치지 않은 시즌의 23P01 → 같은 409), `tests/stayPicker.test.js` 1개(달력이 체크인 날의 최소 숙박으로 판정), `tests/migrations.test.js`(013 제약, 체크섬 고정), `tests/calendar.test.js`(날짜 키에 `minNights`).
    - booking-reviewer: 중요 2건 반영(윤년 02-29가 02-28에 끝나는 매년 시즌에서 빠지던 것, 게스트 달력이 날짜별 최소 숙박을 무시하던 것), 경미 2건 반영(값을 비운 연도 지정 시즌이 매년 시즌 최소를 무시하던 것, 빌라 최대보다 긴 시즌 최소). `.env.example`의 관계없는 빈 줄은 커밋에서 뺐다.
    - 화면 확인(`dev:local` + Chrome, 2026-12-15): 로컬 sunrise(기본 180달러, 최소 2박)에 High(2027-01-04~01-14, +20%, 최소 4박)와 Low(01-19~01-24, 120달러, 최소 1박)를 넣었다. 1월 4일을 체크인으로 고르면 "Minimum stay: 4 nights"가 나오고, 2박 체크아웃은 "Stays checking in on 2027-01-04 are at least 4 nights"로 막혔다. 4박은 "$216 x 4 nights"로 받아졌다. Low에서는 빌라 최소 2박과 상관없이 1박(120달러)이 받아졌고, 최소가 1박이라 안내 줄은 나오지 않았다. 새로고침 뒤 콘솔 오류 없음.
    - 남은 것: 빌라 최대 숙박을 시즌 최소보다 짧게 줄이는 것은 막지 않는다 → #70. 수정 경로의 23P01은 추가 경로와 같은 함수를 쓰지만 테스트가 없다. 1박 10만 달러 × +300% × 365박은 `total_amount` NUMERIC(10,2)를 넘을 수 있다(현실적이지 않아 두었다).
    - 소유자 결정(2026-12-16): (1) 비율 시즌의 기준은 "그 밤의 평소 요금"(금·토 밤은 주말 요금, 나머지는 기본가)이다. 성수기 +20%면 평일 180달러 → 216달러, 주말 220달러 → 264달러. (2) 주말 요금을 ±%로도 정하는 것은 요청이 없어 하지 않았다. 할인율과 숙박 규칙은 모두 관리자가 페이지에서 조정한다 → P2-4.
    - 소유자 할 일: dev 브랜치로 서버를 다시 띄우기 전에 그 터미널에서 마이그레이션 명령을 한 번 더 실행한다(012·013, 적용 전에는 서버가 부팅을 거부한다). production 적용은 #37 정리 뒤다.
- [x] **P2-4 호스트 가격 캘린더.** 월 달력 한 화면에 날짜별 적용가·예약·차단을 표시. 날짜 범위를 드래그해 가격 지정/차단/해제. 시즌 목록 편집. 이미 예약된 날짜의 가격을 바꿔도 **기존 예약 금액은 변하지 않음**을 UI에 표시(예약에 금액 스냅샷이 있음).
  - 소유자 지시(2026-12-16): "모든 할인%, 숙박 규칙들은 관리자가 직접 페이지에서 조정할 수 있게". 요금 폼에 이미 있는 값(기본가, 주말 요금, 청소비, 세율, 주간·월간 할인 %, 정원, 예약 가능 기간, 최소·최대 숙박일)은 그대로 쓴다. API만 있는 시즌(이름, 기간, 매년 반복, 고정가 또는 ±%, 시즌별 최소 숙박일)의 추가·수정·삭제를 이 작업의 화면에 넣는다. 서버가 주는 400·409 메시지(겹치는 시즌, 빌라 최대보다 긴 최소 등)를 화면에 그대로 보여 주고, 달력의 날짜별 적용가로 시즌·주말·할인이 어떻게 겹쳐 적용되는지 보이게 한다. #70도 여기서 막는다.
  완료: `dev:local`에서 직접 조작해 확인 + 스크린샷을 진행 로그에 경로로 남김.
  결과: 관리자 → 숙소 콘텐츠 관리의 옛 달력 자리를 [HostPriceCalendar.jsx](../src/components/HostPriceCalendar.jsx)가 대신한다. 스키마 변경 없음.
    - 달력 칸: 그 밤에 새 예약이 받을 1박 요금(장기 할인 전)과 출처를 색으로 보인다(날짜별 가격 파랑, 시즌 주황, 주말 보라, 기본가 회색). 상태는 예약·숙박 완료·결제 대기·차단·다른 채널 이름. 칸 설명에 그날 체크인의 최소 숙박과, 예약이 있으면 "예약할 때 고정된 금액"을 적는다.
    - 고르기: 클릭, Shift+클릭(범위), 마우스 드래그(터치는 클릭만), 한 번에 최대 366일. 동작은 가격 설정(예약된 날도 된다. 대화 상자에 "기존 예약 금액은 그대로"를 알린다), 차단(빈 날만, 이어진 구간마다 요청 하나, 예약·결제 대기·다른 채널 날은 건너뛰고 알린다), 차단 해제(수동 차단만), 시즌으로 지정(이어진 한 구간일 때 시즌 폼을 그 기간으로 연다).
    - 달력 아래: 범례, "예약된 날짜의 가격을 바꿔도 이미 받은 예약의 금액은 바뀌지 않습니다", 빌라 최소·최대 숙박, 장기 할인·청소비·세금이 달력 금액에 어떻게 붙는지(요금 폼의 값으로), 이 달의 예약, 날짜별 가격 목록(수정·삭제), 시즌 목록과 추가·수정·삭제 폼([PriceSeasons.jsx](../src/components/PriceSeasons.jsx), 입력 변환은 [seasonForm.js](../src/utils/seasonForm.js)). 서버의 400·409 메시지는 그대로 보인다. 끝난 연도 지정 시즌은 흐리게 두고 수정 버튼을 뺐다. 요금 폼의 기존 칸(소유자 지시)은 그대로다.
    - API: `GET /api/properties/:villaId/host-calendar?from&to`(호스트·관리자). 날마다 적용가·출처(`rule`/`season`/`weekend`/`base`)·규칙/시즌 id·시즌 이름·체크인 최소 숙박·수동 차단·다른 채널 이름·예약 id를 주고, 그 기간의 예약(번호, 날짜, 박수, 인원, 금액, 상태, 결제 상태, 홀드 만료)을 준다. 게스트 이름·연락처는 넣지 않는다. 예약은 활성(확정, 살아 있는 홀드)과 숙박 완료만 보인다. 적용가는 견적과 같은 함수에서 나온다(`nightlyRateDetail`, `nightlyRate`는 그 `.price`). 날짜 계산은 [lib/hostCalendar.js](../lib/hostCalendar.js).
    - #70: 요금 폼에서 최대 숙박일을 줄일 때 앞으로 남은 시즌(매년 시즌, 또는 끝날이 오늘 이후인 연도 지정 시즌) 중 최소가 더 긴 것이 있으면 400으로 시즌 이름·기간·최소를 알리고 아무것도 저장하지 않는다. 시즌 저장과 같은 빌라별 잠금 안에서 확인하고, 시즌 저장 쪽도 빌라 최대를 잠금 안에서 읽게 옮겼다. 동시에 저장해도 둘 중 하나만 성공한다.
    - 테스트: `tests/hostCalendar.test.js` 5개(적용가 출처와 견적 요금이 같음, 날짜별 표시와 반열린 구간, 두 날 사이 날짜, 고른 날의 가격·차단·해제 분류, #70 대상 시즌), `tests/hostCalendarApi.test.js` 5개(적용가·출처·최소 숙박·예약·홀드·차단·이름 없는/있는 채널, 예약자 정보 없음, 견적과 같은 금액 / 규칙·시즌·기본가를 바꿔도 예약 금액 그대로 / 401·403·관리자 200·404·잘못된 범위 400, 공개 캘린더 키 불변 / #70 메시지와 저장 안 됨 / 시즌과 최대 숙박 동시 저장 5회).
    - booking-reviewer: 치명·중요 없음. 경미 4건 반영(최소를 비운 연도 지정 시즌의 목록 표시가 매년 시즌 최소를 따르게, 변경 뒤 다른 달의 오래된 날짜 정보를 버리고 모르는 날을 알림, 할인·청소비·세금 안내 추가, 채널 이름 조인 테스트).
    - 화면 확인(`dev:local` + Chrome, 2026-12-16, 로컬 sunrise): 1월에 High $216·Low $120가 시즌 색으로 보였다. 28~30을 끌어 "시즌으로 지정" → Late Jan -10%·최소 3박 저장 → $162. 결제 대기 홀드(26~27)는 노란 "결제 대기"와 이달의 예약에 보였고, 차단에서는 건너뛰어 알렸다. 홀드 날짜에 $300을 넣을 때 기존 예약 금액 안내가 나왔고, 홀드의 금액($453)은 그대로였다. 차단 2구간·해제 1구간이 됐다. 요금 폼에서 최대 숙박 3 → "maxNights: ... High (2027-01-04 ~ 2027-01-14, at least 4 nights)" 400, Late Jan(최소 3)은 나오지 않았다. 새로고침 뒤 콘솔 오류 없음. 스크린샷: [p2-4-calendar.jpg](screenshots/p2-4-calendar.jpg), [p2-4-seasons.jpg](screenshots/p2-4-seasons.jpg), [p2-4-max-nights-70.jpg](screenshots/p2-4-max-nights-70.jpg).
    - 남은 것: 동시 저장 테스트는 확률에 기댄다(5번 동시에 보내 매번 하나만 성공하는지 본다). 여러 구간 차단은 구간마다 따로 요청이라 중간에 실패하면 일부만 차단된다(실패한 구간을 알린다). 예약 & 대시보드 탭의 하루씩 차단 달력은 그대로 두었다.

### P3 — 결제·환불

- [x] **P3-0 결제사 확정 → PayPal 먼저, Xendit은 나중에 추가 (2026-12-10 소유자 결정, 같은 날 갱신).** 아래는 결정에 이른 검토 기록이다. 검토한 후보:
  - Stripe: 지원 국가의 사업체가 있어야 가입할 수 있다. Wise USD 계좌 정보를 정산 계좌로 쓸 수 있는지는 Stripe 계정 국가에 달려 있다. **Stripe·Wise 공식 문서로 확인한 뒤 진행한다.**
  - PayPal 등 다른 대행사: 카드 결제·환불 API가 있다. Wise로 출금할 수 있는지 확인이 필요하다.
  - Wise 계좌이체 직접 수령: 카드 결제가 아니다. 입금 확인과 환불이 수동이거나 Wise Business API 연동이 필요하다. 이 경우 예약 확정은 입금 확인 후로 바뀌고 홀드 시간이 길어지며, "무료 취소 기간 자동 환불"은 API 송금으로 구현해야 한다.
  완료: 선택한 결제사, 근거 링크, 예약 확정·환불 흐름의 변경점을 이 항목 아래에 적는다. 결정 전에도 P3-1, P3-2(가짜 어댑터 기준), P3-4는 진행할 수 있다.
  **2026-12-10 조사 결과와 결정:** 사업주는 인도네시아 사업자다. 미국 LLC + Stripe, 한국 개인사업자 + 한국 PG도 검토했으나 법인 추가 설립과 두 나라 세무 부담 때문에 택하지 않았다.
  - Stripe 인도네시아 계정은 초대제이고 IDR 결제만 받으며 **해외(국경 간) 거래를 지원하지 않는다**(Stripe 지원 문서). 해외 게스트가 대상이므로 **Stripe는 제외**한다.
  - 인도네시아 사업자는 인도네시아 중앙은행 규정상 카드 결제를 **IDR로만 정산**받는다(Xendit 정산 문서). 따라서 Wise USD 계좌는 카드 결제의 정산 계좌가 될 수 없고, 사업자 명의의 인도네시아 은행 계좌(IDR)가 필요하다.
  - **결정: Xendit.** 해외 발급 카드 결제, 전액·부분 환불 API(`POST /refunds`), 웹훅을 제공한다. 대안은 Midtrans(금액을 IDR로 변환해 청구, 환불 API 있음).
  - 설계에 생기는 변화: (1) 화면 가격은 USD로 보여 주되 **청구는 IDR**이다. 호스트가 정하는 환율(설정값)로 견적 시점에 IDR 금액을 확정하고, 예약에 USD 표시가·적용 환율·IDR 청구액을 모두 스냅샷한다. (2) 환불은 **IDR 청구액 기준 비율**로 계산한다. 게스트 카드에는 환불 시점 환율로 들어가므로 결제 때와 금액이 조금 다를 수 있음을 취소 화면과 정책 페이지에 명시한다. (3) P3-3에서 기존 Stripe 코드(서버 엔드포인트, 프론트 `@stripe/*` 카드 입력)를 Xendit 어댑터로 교체한다. 카드 입력은 Xendit이 호스팅하는 결제 페이지(인보이스/결제 링크)로 넘기는 방식이 PCI 부담이 가장 적다.
  - **2026-12-10 갱신:** 법인 계좌가 없어 Xendit 카드 결제가 바로 될지 불확실하므로 PayPal을 먼저 붙인다. PayPal 인도네시아 요금표 기준 해외 결제 수수료는 4.4% + $0.30이다. USD로 청구해 USD 잔액으로 받으면 판매자 쪽 환전은 없고, IDR로 인출할 때만 환전 수수료(3~4%)가 붙는다. 소유자가 PayPal에 확인할 것: USD 잔액의 인출처(USD 계좌 가능 여부), 신규 계정 지급 보류 조건.
  - 소유자가 할 일(Xendit): Xendit 계정 신청, 테스트 API 키와 웹훅 검증 토큰 발급. 가입 상담 때 확인할 것: 해외 카드 수수료율, 환불 가능 기간(문서마다 6개월/365일로 다름), 다통화 청구 기능이 인도네시아 계정에서 가능한지, USD 정산용 글로벌 계정(베타) 이용 가능 여부.
- [ ] **P3-1 취소 정책 엔진.** `lib/cancellation.js` 순수 함수: 입력(체크인 날짜, 현재 시각, 총액, 정책, 취소 주체) → 환불율·환불액·사유. 빌라 시간대 기준. 호스트 취소는 항상 100%. 정책은 빌라 설정(🔶 D3)이고 **예약 시점의 정책을 예약 행에 스냅샷**한다. `GET /api/bookings/:id/cancellation-preview`로 취소 전 환불액을 보여 준다.
  - 게스트는 체크인 이후(빌라 시간대 기준 체크인 당일부터, 정확한 경계는 정책값) 취소할 수 없다(결함 #28). 호스트 취소는 이 제한을 받지 않는다.
  - **P3-1을 P3-2 없이 배포하지 않는다.** 환불액이 0이 아니게 되는 순간 이중 환불이 가능해진다(#27).
  - 환불액은 최소 통화 단위 정수로 계산하고, 반올림 방향을 정해 테스트한다(#35: 지금 `Math.round(total * 0.5)`는 달러 단위다).
  - 날짜 경계 테스트는 `daysFromNow`(P1-1부터 발리 날짜 기준)나 `todayInVillaTz` + `addDays`로 만든다. UTC 날짜로 만들면 발리 00:00~08:00에 하루 어긋난다.
  - P1-1 이후 `PLAN P3-1` "free-cancellation window 100%" 테스트는 todo인 채로 통과한다. 이 작업에서 todo를 지운다.
  - P2-1이 환불 구간을 [lib/cancellation.js](../lib/cancellation.js)의 `CANCELLATION_TIERS`로 옮겼다(값은 그대로: 8일 이상 100%, 2~7일 50%). 견적 응답(`POST /api/quotes`)의 `cancellationPolicy`도 여기서 나온다. 그런데 푸터는 "Free up to 14 days before arrival"이고 D3 기본값도 14일이라 지금 코드 값과 다르다. 그래서 예약 화면에는 아직 정책을 표시하지 않는다. 이 작업에서 D3 값으로 맞춘 뒤 예약 화면에 견적의 정책을 표시한다.
  완료: `PLAN P3-1` 테스트 2개 통과 + 경계(정확히 14일 전, 체크인 당일, 체크인 이후) 단위 테스트 + 체크인 이후 게스트 취소가 거부되는 API 테스트.
- [ ] **P3-2 환불 실행의 신뢰성.** `refunds` 테이블(예약, 금액, 상태 `pending|succeeded|failed`, provider 참조, 멱등키). 순서: 예약을 `cancelled`로 → 환불 행 `pending` 생성 → 결제 어댑터의 환불 호출(멱등키 = 환불 행 ID) → 성공 시에만 `succeeded`와 `payment_status` 갱신. 실패는 `failed`로 남기고 호스트에게 알림, 재시도 엔드포인트(호스트). `payment_status`에 `partially_refunded` 추가. 결제사의 환불 완료 웹훅으로 대조. 환불 금액은 결제 행의 청구 통화·청구액 기준으로 계산한다(불변식 8). 환불은 결제 행의 `provider`로 어댑터를 고르고, 어댑터가 없는 provider(예: P0-5 전의 `'stripe'` 행)는 다른 결제사로 보내지도 `refunded`로 표시하지도 않고 `failed` + 호스트 알림으로 막는다.
  완료: `PLAN P3-2` 테스트 통과 + 결제 어댑터 가짜 구현으로 성공/실패/재시도/중복 호출 테스트. 중복 호출 테스트에는 같은 예약을 동시에 두 번 취소해도(게스트 두 탭, 게스트+호스트) 환불 행과 결제사 환불 호출이 각각 1건뿐인 경우를 넣는다(#27). 결제사 환불은 성공했는데 DB 기록이 실패한 뒤 다시 시도해도 환불이 한 번 더 나가지 않는 경우도 넣는다.
  - P3-3에서 이미 만든 것: `refunds` 테이블(005), `issueRefund`([lib/payments/checkout.js](../lib/payments/checkout.js)). 멱등키는 `refund-<행 ID>`이고, PayPal이 COMPLETED라고 답한 뒤에만 `succeeded`로 기록한다. 지금 종류는 `unconfirmed_payment` 하나다(확정하지 못한 결제의 전액 환불). 취소 환불은 종류를 추가해 같은 경로를 쓴다. 이 작업에서 할 일: #45의 임시 차단을 실제 환불로 바꾼다. 호스트 화면과 재시도 버튼을 만든다(#46). PayPal 대시보드에서 한 환불(`refund_not_ours`)을 결제 행과 대조한다. 환불 내역에 수수료를 구분해 보여 준다(P3-3 항목에서 이관).
- [x] **P3-3 결제 어댑터 + PayPal 연동 + 웹훅 강화.** 시작 전에 PayPal 공식 문서(developer.paypal.com, Orders v2 / Payments v2 / Webhooks)에서 현재 API 형식을 확인한다. 아래 이름은 방향이고 세부 필드는 문서를 따른다.
  - `lib/payments/`에 어댑터 인터페이스(`createPayment`, `capturePayment`, `getPayment`, `refund`, `verifyWebhook`)와 구현: `paypal.js`, 테스트용 `fake.js`. 서버 코드는 어댑터만 부른다. 예약·결제 행에는 **청구 통화와 청구액**(PayPal은 USD)을 기록하고 환불은 그 통화·금액 기준으로 계산한다. 결제 수단이 늘어도 이 구조가 그대로 쓰이게 한다(P3-5).
  - 결제 흐름: 견적(USD) → 홀드 예약 생성 → 서버가 PayPal 주문 생성(금액은 서버 견적, 예약 ID를 custom/invoice id로) → 프론트의 PayPal 버튼에서 게스트 승인 → **서버가 capture 호출** → capture 결과와 웹훅(capture 완료) 중 먼저 온 쪽에서 금액·통화·예약 ID를 대조한 뒤 확정. 두 경로가 모두 와도 한 번만 확정되어야 한다. 카드 번호는 우리 서버·프론트를 지나지 않는다.
  - 홀드 만료와 capture 경합: capture 직전에 홀드가 유효한지 같은 트랜잭션 잠금 안에서 확인하고, 만료됐으면 capture하지 않는다. 이미 capture됐는데 예약이 취소·만료 상태면 자동 전액 환불 + 양쪽 알림.
    - P1-4 이후 확정은 `markBookingPaid`의 결과로 판단한다. `confirmed`면 확정, `already_confirmed`면 아무것도 하지 않는다(환불 아님). `not_live`일 때만 전액 환불이다. 다만 `already_confirmed`가 같은 결제 건인지(다른 결제로 이미 확정된 예약에 두 번째 결제가 온 것은 아닌지)는 결제 행으로 대조한다.
    - capture 가드는 빌라 잠금만으로는 부족하다. 게스트의 다른 빌라 홀드 해제와 게스트 취소가 빌라 잠금 없이 홀드를 `cancelled`로 바꾸기 때문이다(#42). 예약 행을 `SELECT ... FOR UPDATE`로 잠그거나 게스트 잠금(`guest-holds:<id>`)도 함께 잡는다.
    - 재사용 홀드는 남은 시간과 관계없이 돌아온다(#42). PayPal 주문을 만들기 전과 capture 직전에 남은 시간을 확인하고, 기준(예: 3분) 이하면 주문을 만들지 않고 새 홀드를 안내한다. `NOW()`는 트랜잭션 시작 시각이라 잠금 대기만큼 이르다는 점도 고려한다.
    - `PLAN P3-3` todo 테스트(tests/booking.test.js "a payment that arrives for an expired hold…")를 이 흐름에 맞게 고쳐 해제한다.
  - 웹훅: PayPal 서명 검증 필수(실패 시 401), `webhook_events(event_id unique)`로 멱등 처리, 처리 실패 시 5xx로 재시도 유도. raw body 파서는 웹훅 라우트에 직접 붙이고 `req.path` 문자열 비교에 의존하지 않는다(#29). 결제사 설정이 빠져 처리할 수 없을 때도 2xx 대신 5xx를 돌려준다(#30). 환불 완료·분쟁(dispute) 이벤트도 받아 예약에 기록하고 호스트에게 알린다.
  - 로컬 서버 키 격리(#31): `dev-local.mjs`는 server.js를 import하기 전에 `PAYPAL_*`, `XENDIT_*`를 빈 값으로 둔다. sandbox 키로 수동 확인할 때만 명시적 플래그로 싣고, live 키(`PAYPAL_ENV=live`)는 플래그가 있어도 거부한다. 환경 구성 함수를 순수 함수로 빼서 테스트한다. **server.js가 PayPal 키를 읽기 시작하는 커밋보다 먼저** 넣는다.
    - 결과(2026-12-11, 먼저 커밋): [lib/payments/config.js](../lib/payments/config.js)의 `paypalSettings`(키 둘 다 있고 `PAYPAL_ENV`가 sandbox|live일 때만 사용 가능)와 `devLocalPaymentEnv`. `dev:local`은 `.env`를 먼저 읽은 뒤 결제 키 6개(`PAYMENT_KEY_NAMES`)를 빈 값으로 덮는다. `npm run dev:local:paypal`(`--paypal-sandbox`)은 PayPal 키만 남기고, 키가 빠졌거나 `PAYPAL_ENV`가 sandbox가 아니면 시작하지 않는다. 로컬 `DATABASE_URL`과 `JWT_SECRET`은 `.env`를 읽기 전에 정해 `.env` 값이 끼어들지 않는다. 테스트 헬퍼도 같은 목록으로 키를 비운다.
  - `payments.provider` 컬럼은 그대로 쓰고, 이전 Stripe 결제 행(`provider='stripe'`)은 건드리지 않는다.
  - 프론트: 금액은 견적 API 값만 표시. 결제 후 `/checkout/:bookingId` 화면은 확정될 때까지 `GET /api/bookings/:id`를 폴링한다. 결제 버튼은 첫 클릭 즉시 잠가 이중 제출을 막는다(결함 #25). 서버도 클라이언트가 보낸 금액·통화를 무시하는지 테스트한다(결함 #23). P0-5에서 결제 화면을 "Online payment is not available yet" 안내로 바꿔 두었으므로 PayPal 버튼으로 되돌린다. 결제가 없는 동안 막다른 흐름이 되는 문구(BookingEngine의 "Proceed to Payment", VillaDetails의 "Instant booking")도 이때 점검한다.
  - 환불 시 PayPal이 수수료 일부를 돌려주지 않는다. 호스트 화면의 환불 내역에 "게스트 환불액"과 "호스트 순손실(수수료)"을 구분해 보여 준다.
  - 새 환경변수(`PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID`, `PAYPAL_ENV=sandbox|live`, 프론트용 `VITE_PAYPAL_CLIENT_ID`)는 `.env.example`에 있다. 자동 테스트는 fake 어댑터만 쓰고, sandbox 키로 하는 확인은 수동으로 한다. live 키로 결제·환불을 호출하는 테스트는 만들지 않는다.
  완료: fake 어댑터로 정상 결제, capture와 웹훅 중복, 금액 불일치, 만료된 홀드에 대한 capture, 서명 실패 테스트. `booking-reviewer` 리뷰 필수.
  결과(2026-12-11, 커밋 두 개: 키 격리 `8fa95f5`, 연동):
  - 어댑터: [lib/payments/paypal.js](../lib/payments/paypal.js)의 `createOrder`·`captureOrder`·`getOrderCapture`·`refundCapture`·`verifyWebhook`·`describeEvent`, 그리고 테스트용 [fake.js](../lib/payments/fake.js). 위 인터페이스 이름(`createPayment` 등)은 PayPal 용어로 바꿨다. 금액은 [money.js](../lib/payments/money.js)로 센트 정수로 다룬다.
  - 주문: 예약에 저장된 총액(USD 센트)으로 만든다. 조건은 남은 홀드 3분 이상(`MIN_MINUTES_LEFT_TO_PAY`)이고, 같은 예약에 PayPal이 처리 중인 capture가 없는 것이다. `custom_id`는 예약 ID, `invoice_id`는 `<예약번호>-<결제 행 ID>`이다.
  - capture: 게스트·빌라 잠금과 예약 행 `FOR UPDATE` 안에서 한다. 살아 있는 홀드이고 아직 결제되지 않은 예약일 때만 부른다. capture 응답과 웹훅은 같은 판정 함수 [settle.js](../lib/payments/settle.js)를 거친다. 그래서 먼저 온 쪽이 확정하고 나머지는 아무것도 바꾸지 않는다. 다음 경우에는 돈이 나갔어도 확정하지 않고 전액 환불한다(`refunds` 행 하나 + 환불 호출): 금액·통화가 다를 때, 다른 결제로 이미 확정됐을 때, 만료·취소된 예약일 때.
  - 남은 시간 확인: 주문을 만들 때만 3분 기준을 둔다. capture 때는 홀드가 살아 있으면 된다. 잠금 안이라 capture 도중 홀드가 끝나도 그 밤을 다른 예약이 가져갈 수 없기 때문이다(리뷰에서 실행으로 확인). 위 "capture 직전에 남은 시간 확인"을 이렇게 구현했다.
  - 확실하지 않을 때는 PayPal에 다시 묻는다(`getOrderCapture`). 응답을 잃은 capture를 다시 요청할 때, 처리 중(PENDING) capture를 다시 확인할 때가 그렇다. "청구되지 않았다"는 PayPal에 capture가 없을 때만 말한다.
  - 웹훅 `POST /api/webhooks/paypal`: raw 파서를 이 라우트에만 붙인다. 이벤트 원문을 그대로 PayPal 서명 검증 API에 보낸다. 같은 트랜잭션에서 `webhook_events(provider, event_id)`에 한 번만 기록한다. 응답은 미설정이면 503, 서명 실패면 401, 처리 실패면 500이다. 환불·분쟁·reversal 이벤트는 예약과 함께 기록한다.
  - 005 마이그레이션: `payments.amount_minor`·`provider_capture_id`, PayPal 주문·capture의 고유 부분 인덱스, `refunds`, `webhook_events`를 추가한다. 기존 행은 바꾸지 않는다(리뷰가 Stripe 행 위에 적용해 확인).
  - 키: live 모드는 `PAYPAL_WEBHOOK_ID`가 없으면 결제를 켜지 않는다. sandbox는 웹훅 없이 돈다.
  - 같은 숙박을 다시 요청할 때: 남은 시간이 3분 미만인 홀드는 새 홀드로 바꾼다(#42). 단 capture가 처리 중이면 그 홀드를 유지한다.
  - API: `GET /api/payments/config`(공개 client id), `GET /api/bookings/:id`(본인·호스트), `POST /api/bookings/:id/paypal-order`, `POST /api/bookings/:id/paypal-capture`.
  - 화면: [PaymentGateway.jsx](../src/views/PaymentGateway.jsx)를 다시 만들었다.
    - 서버 견적, 홀드 카운트다운, PayPal 버튼(SDK v5)을 보여 준다. client id는 서버가 준다. `VITE_PAYPAL_CLIENT_ID`는 쓰지 않는다.
    - 승인되면 서버가 capture한다. 그동안 버튼을 잠근다(#25). "처리 중"과 "결제 확인 필요" 상태가 있다.
    - 라우팅이 없어 `/checkout/:bookingId` 대신 기존 화면 상태를 쓴다.
    - 게스트 대시보드의 취소는 서버 응답대로 표시한다. 이전에는 실패해도 "cancelled"였다.
  - 정리: `markBookingPaid`, 그리고 쓰지 않던 Stripe 시절 결제 함수 6개를 지웠다. 숙박 총액을 센트로 반올림했다(1박 99.99달러면 클릭마다 새 홀드가 생기던 문제).
  - booking-reviewer 반영:
    - 치명 #45: 결제된 예약 취소의 가짜 `refunded` 기록을 임시 차단했다.
    - 응답을 잃은 뒤 재요청하면 PayPal에 묻는다.
    - live는 웹훅 ID가 필수다.
    - capture 처리 중에는 새 주문·capture·홀드 교체를 막는다.
    - 보내지 못한 환불을 재요청·웹훅 재전송·부팅 때 다시 보낸다.
    - 잠금 대기 8초 후 503, 풀 연결 대기 10초, PayPal 호출 10초 상한. 토큰은 잠금 밖에서 받는다.
    - 거절 뒤에는 새 capture request id를 쓴다.
    - capture 중에 들어온 게스트 취소는 409다.
    - 5xx 응답이면 화면이 "결제 확인 필요"를 보여 준다.
    - 환불 기록 전에 도착한 환불 웹훅은 500으로 돌려보내 재전송을 받는다.
    - 나머지는 #46, #47, P1-8 메모, P6-3 메모로 넘겼다.
  - sandbox에서 확인할 것(자동 테스트로는 확인할 수 없음):
    - capture 응답(`Prefer: return=representation`)에 `purchase_units[].payments.captures[]`가 있는지.
    - 거절 뒤 새 request id로 다시 결제되는지.
    - 웹훅 서명 검증이 원문 이벤트를 받아들이는지. 웹훅은 로컬에서 받을 수 없으므로 배포 환경에서 확인한다.
    - Neon pooler가 최대 10초 열린 트랜잭션을 끊지 않는지.
  - 🔶 소유자 확인: CLAUDE.md 불변식 6은 "웹훅으로만 확정"이다. P3-3은 PLAN대로 서버의 capture 응답으로도 확정한다. 프론트의 "결제 성공"은 근거로 쓰지 않는다. 불변식 문구를 이 설계에 맞게 고칠지 정한다.
- [ ] **P3-4 예약 상태 머신과 정기 작업.** 상태 전이를 한 모듈에 정의(`pending → confirmed → completed`, `pending/confirmed → cancelled`), 허용되지 않는 전이는 예외. 모든 전이를 `booking_events`에 기록(누가, 언제, 무엇을). 정기 작업(홀드 만료, 지난 예약 완료 처리(#28: 지금은 부팅 때만 돌아 끝난 숙박이 `confirmed`로 남는다), 실패 환불 재시도 알림)은 `node-cron` 또는 호스팅 스케줄러로 실행하고 중복 실행에 안전해야 한다. "오늘"은 SQL `CURRENT_DATE`가 아니라 `todayInVillaTz()`를 파라미터로 넘긴다(#33).
  - 홀드 만료 정리는 P1-4의 `cancelHoldsThatLapsed`(빌라 단위, 빌라 잠금 안)를 빌라마다 부른다. 게스트·호스트 예약 목록에 `hold_expires_at`을 내려 주거나 만료된 `pending`을 만료로 표시해, 정리 전까지 진행 중인 예약처럼 보이지 않게 한다(#43).
  - P3-3에서 넘어온 정기 작업: (1) PayPal에 닿지 못한 환불의 재전송(지금은 capture 재요청, 같은 결제의 웹훅, 서버 시작 때만 보낸다), (2) PENDING capture를 PayPal에 다시 묻기(웹훅이 오지 않아도 정산되게), (3) 잠금 밖 capture 설계 검토(#47)
  완료: 전이 단위 테스트 + 작업 함수를 직접 호출하는 테스트.
- [ ] **P3-5 (Xendit 계정 준비 후) Xendit 카드 결제 추가.** 선행 조건: 소유자가 Xendit에서 해외 발급 카드 결제가 가능한 계정(개인 계정으로 되는지 확인, 안 되면 법인 계좌 개설 후 비즈니스 계정)과 테스트 키를 확보. 조건이 안 되면 이 작업은 건너뛴다.
  - `lib/payments/xendit.js` 추가. Xendit이 호스팅하는 결제 페이지를 만들고(예약 ID를 external id로, 만료 = 홀드 만료) 결제 완료 웹훅으로만 확정한다. 검증 토큰 필수.
  - 청구는 IDR이다. 호스트 설정 환율로 견적 시점에 IDR 금액을 확정하고, 예약에 USD 표시가·적용 환율·IDR 청구액을 스냅샷한다. 환불은 IDR 청구액 기준 비율이며, 게스트 카드에는 환불 시점 환율로 들어가 금액이 조금 다를 수 있음을 취소 화면과 정책 페이지에 명시한다.
  - 결제 화면에서 게스트가 수단을 고른다(PayPal / 카드). 환율 미설정이면 카드 수단을 숨긴다.
  완료: fake Xendit 어댑터로 결제·웹훅·환불 테스트, 통화 스냅샷 테스트. `booking-reviewer` 리뷰 필수.

### P4 — 게스트 경험과 메시지

- [ ] **P4-1 URL 라우팅.** `react-router` 도입: `/`, `/villas/:villaId`, `/villas/:villaId/book`, `/checkout/:bookingId`, `/bookings/:bookingNumber`, `/account`, `/host/*`. 빌라 목록은 API에서 받고 `sunrise`/`sunset` 하드코딩 제거. 새로고침·뒤로가기·링크 공유가 동작해야 한다. `AppContext`를 auth / villas / bookings로 나누고 `src/api/client.js`(토큰, 오류 처리 공통화)를 둔다.
  완료: 빌드 통과 + 주요 경로 직접 확인.
- [ ] **P4-2 예약 조회.** 예약 상세 페이지(요금 내역, 취소 정책과 현재 환불 예상액, 결제·환불 이력, 체크인 안내). 비로그인 조회: 예약번호 + 이메일 → 이메일로 일회용 링크 발송(예약번호만으로는 조회 불가, rate limit). 예약번호는 추측 불가능하게 생성(`crypto.randomBytes`).
  완료: API 테스트(타인 예약 조회 불가, 링크 만료, 1회 사용).
- [ ] **P4-3 이메일 알림.** `lib/mailer/` 어댑터(Resend 등 + 테스트 fake). `outbox` 테이블에 먼저 쓰고 워커가 발송·재시도한다(예약 트랜잭션과 메일 발송을 분리). 템플릿: 예약 확정(요금·정책·주소), 결제 영수증, 취소·환불 안내, 호스트용 신규 예약/취소 알림, 체크인 N일 전 안내. 영어 기본, 템플릿은 호스트가 문구 수정 가능.
  완료: 각 이벤트에서 outbox 행이 생기는지 테스트 + 워커 재시도 테스트.
- [ ] **P4-4 호스트↔게스트 메시지.** `messages`(booking_id, sender, body, read_at). 예약 상세에 대화 스레드, 호스트 대시보드에 예약별 받은편지함과 미확인 표시, 새 메시지는 상대에게 이메일 알림. 호스트용 저장 답변(체크인 방법, 와이파이, 공항 픽업). 권한: 해당 예약의 게스트와 호스트만.
  완료: 권한 테스트(타인 예약 스레드 접근 403) + 알림 outbox 테스트.
- [ ] **P4-5 예약 시 게스트 정보.** 대표자 이름, 전화/WhatsApp, 국적, 도착 예정 시간, 요청 사항. 호스트 예약 목록·상세에 표시. 개인정보는 필요한 범위만 저장하고 로그에 남기지 않는다.
- [x] **P4-6 빌라 사진 중복 막기와 정리 (#67, 2026-12-15 발견).**
  - 코드: 부팅과 관리자 migrate는 빌라에 사진이 하나도 없을 때만 `villa_configs`의 사진을 옮긴다(이미 있으면 건드리지 않는다).
  - 테스트: 두 번 실행해도 행 수가 같다. 호스트가 바꾼 대표 사진이 부팅 뒤에도 그대로다.
  - 배포 뒤 소유자: 미리보기 쿼리로 지울 행을 확인한다. 같은 빌라·공간·대표 여부·사진의 복사본 중 가장 먼저 들어온 것만 남긴다. 대표 사진은 하나만 남긴다(어느 것을 남길지 소유자가 고른다). 마이그레이션에는 `DELETE`를 넣지 않으므로 소유자가 직접 실행한다.
  완료: 테스트 통과 + 운영 정리 뒤 미리보기 쿼리가 0행이고 빌라마다 `covers = 1`.
  - 결과(2026-12-15):
    - `migrateVillaConfigsToNewTables`([db.js](../db.js))는 `properties`에 처음 들어가는 빌라만 사진과 공간을 옮긴다. 이미 있는 빌라는 건드리지 않는다. 그래서 호스트가 지운 사진이 돌아오지 않고, 고른 대표 사진도 유지된다.
    - 아무것도 막지 못하던 `ON CONFLICT DO NOTHING`을 지웠다. 부팅 로그는 `Copied N new villa(s) from villa_configs`로 바꿨다.
    - 예약·결제·가격 코드는 건드리지 않아 booking-reviewer는 생략했다.
    - 운영 정리 SQL을 임베디드 DB에서 확인했다. 부팅 4번과 호스트의 대표 선택을 흉내 낸 데이터로 돌렸다.
      - 복사본만 지웠다. 같은 빌라·공간·사진마다 대표인 행을, 없으면 가장 먼저 들어온 행을 남긴다.
      - 같은 사진이 갤러리와 공간에 함께 있으면 둘 다 남겼다.
      - 다른 빌라는 건드리지 않았다.
      - 두 번 실행하면 0행이다.
      ```sql
      -- 1) 미리보기(읽기만): 남길 행(keep_id)과 지울 복사본 수
      WITH ranked AS (
        SELECT p.id, pr.villa_id, p.section_id, md5(p.image_url) AS img,
               ROW_NUMBER() OVER (PARTITION BY p.property_id, p.section_id, md5(p.image_url)
                                  ORDER BY p.is_cover DESC, p.id) AS rn
        FROM property_photos p JOIN properties pr ON pr.id = p.property_id
      )
      SELECT villa_id, section_id, MIN(id) FILTER (WHERE rn = 1) AS keep_id,
             COUNT(*) FILTER (WHERE rn > 1) AS copies_to_delete
      FROM ranked GROUP BY villa_id, section_id, img
      HAVING COUNT(*) > 1 ORDER BY villa_id, section_id NULLS FIRST;

      -- 2) 복사본 지우기
      DELETE FROM property_photos
      WHERE id IN (
        SELECT id FROM (
          SELECT p.id, ROW_NUMBER() OVER (PARTITION BY p.property_id, p.section_id, md5(p.image_url)
                                          ORDER BY p.is_cover DESC, p.id) AS rn
          FROM property_photos p
        ) ranked
        WHERE rn > 1
      );
      ```
    - 소유자 할 일(배포 뒤 순서대로):
      1. 이 코드를 배포한다. 먼저 정리하면 옛 코드가 다음 부팅 때 사진을 다시 넣는다.
      2. Neon에서 브랜치를 만들어 백업한다.
      3. 미리보기로 지울 행 수를 확인한다.
      4. DELETE를 실행한다.
      5. ~~관리자 화면에서 sunrise의 대표 사진을 한 번 다시 고른다.~~ 필요 없음(2026-12-15 소유자 확인): 정리 뒤 sunrise의 대표가 1장(`covers = 1`)이고, 예전에 고른 대표 사진이 화면에 그대로 나온다. 대표가 둘 이상 남았다면 "대표로 설정"이 나머지를 끈다.
      6. 미리보기 쿼리가 0행이고, 앞의 빌라별 확인 쿼리에서 `covers = 1`인지 본다. 같은 사진을 갤러리와 공간(또는 두 공간)에 함께 쓰면 둘 다 남기므로 `photos`가 `distinct_images`보다 그만큼 클 수 있다. 2026-12-15 backup 브랜치 미리보기에서 sunrise는 5묶음에서 복사본 50행이 나왔다(130 → 80행, 서로 다른 사진 79장).
  - 테스트: `tests/photos.test.js` 3개. 한 번만 복사되는지(부팅 두 번 + 관리자 migrate), 호스트의 대표 선택과 사진 삭제가 부팅 뒤에도 유지되는지, 이미 있는 빌라에는 복사하지 않는지.

### P5 — 인증·보안

- [ ] **P5-1 인증 누수 수정.** 로그인/회원가입 응답에서 `password_hash` 제거. OAuth: `GOOGLE_REDIRECT_URI` 사용, `state` 검증, `email_verified` 확인 후에만 기존 계정 연결, JWT를 쿼리 대신 일회용 코드 교환 또는 `httpOnly` 쿠키로 전달.
  - 소유자 테스트 보고(2026-12-11)로 먼저 고친 것이 있다. Google 로그인 팝업이 `noopener`로 열려서, 로그인이 원래 탭이 아니라 팝업 안에서 끝났다. 이제 팝업은 `?token=`을 받으면 같은 origin의 opener에 `postMessage`로 넘기고 닫힌다. 원래 탭은 같은 origin의 메시지만 받는다. 팝업이 차단되면 같은 탭에서 이동한다. JWT를 쿼리로 넘기는 방식은 그대로이므로 위 항목은 남아 있다.
  완료: `PLAN P5-1` 테스트 통과 + OAuth 콜백 테스트(fetch 모킹).
- [ ] **P5-2 기본 방어.** `helmet`, 인증·조회 엔드포인트 rate limit, JSON body 1MB(이미지 업로드는 P5-4 이후 별도 경로), 모든 쓰기 엔드포인트 zod 검증, 500 응답에 내부 오류 메시지 노출 금지, CORS 운영 도메인 고정.
  - rate limit은 P1-8의 `takeRateLimitSlot`(db.js, `rate_limit_events`)과 `limitSubjectOf`(주소 정규화)를 미들웨어로 감싸 같이 쓴다. 가입 제한(`signup-ip`)도 그 미들웨어로 옮긴다.
  - 의존성 취약점(#64): `npm audit fix`(메이저 업그레이드 없이)로 고칠 수 있는 것부터 올리고 verify로 확인한다. `bcrypt` 쪽(`tar` 등)은 bcrypt 버전 업그레이드가 필요할 수 있다.
  - zod 검증은 P1-5의 [lib/validation.js](../lib/validation.js)(`checkInput`, server.js의 `validInput`)를 쓴다. 오류 미들웨어는 P1-5부터 4xx는 그대로 돌려준다. 500의 `err.message` 노출은 아직 남아 있다.
- [ ] **P5-3 계정 관리.** 계정 삭제·익명화를 만들게 되면 먼저 `bookings.guest_id`·`payments.booking_id`의 `ON DELETE CASCADE`를 `RESTRICT`로 바꾼다(#36). 비밀번호 재설정(해시된 일회용 토큰, 30분), 비밀번호 최소 요건, `npm run create-host -- --email ...`(호스트 계정 생성 스크립트), 토큰 무효화를 위한 `token_version`.
- [ ] **P5-4 이미지 저장소.** base64를 DB에 넣는 방식을 객체 저장소(Cloudflare R2/S3/Cloudinary 중 소유자 선택) 직접 업로드로 교체. DB에는 URL만. 기존 데이터 이관 스크립트(실행은 소유자 승인 후). `/api/villa-configs`의 MB 단위 로그와 응답 축소.

### P6 — 운영 준비

- [ ] **P6-1 코드 정리.** `server.js`를 `routes/` + `services/`로 분리, ESLint 오류 0으로 만들고 `scripts/harness/lint-ratchet.mjs` 대신 `eslint .`를 verify에 사용. 패키지 이름 `salesforce` → `sentilow`, README를 실제 실행 방법으로 교체.
- [ ] **P6-2 CI.** GitHub Actions: `npm ci` → `npm run verify`. main 보호.
  - 관찰(2026-12-10, P0-1 중): Windows에서 `npm run verify` 1회가 `smoke.test.js` **파일 단위** `not ok`로 실패했다. 파일 안의 테스트 4개는 모두 통과했고 재실행 2회에서는 재현되지 않았다. 임베디드 PG 기동·종료(`--test-force-exit`, io worker) 쪽 간헐 문제로 추정. CI에서 재현되면 원인을 조사하고, 그 전에는 재실행으로 판정하지 말고 실패 출력을 남긴다.
  - 테스트 파일의 `after(() => env.stop())`를 `env?.stop()`으로 바꿔 부분 실행(`--test-name-pattern`)이 걸러진 파일 때문에 실패하지 않게 한다(결함 #26). CI 전에 끝내야 하고, 작업 루프에서 자주 쓰는 명령이라 더 일찍 해도 된다.
- [ ] **P6-3 배포.** **출시 전 DB 초기화(D1)**: 사진이 DB에 들어 있는 동안 전체 포맷은 빌라 콘텐츠까지 지운다. 빌라 정보·사진·요금 설정은 남기고 테스트 예약·결제·계정만 지우는 스크립트를 만들고, 실행 전 백업하며, 실행은 소유자가 직접 한다. 초기화 후 `.claude/allow-remote-db` 파일을 지우고 실결제 키로 교체한다. **남기는 시즌 요금(`date_pricing`)과 차단일은 출시 전에 소유자가 호스트 화면에서 날짜를 하나씩 확인하고, 다르면 다시 입력한다.** P1-1 이전 화면에서 입력한 행은 하루 앞당겨 저장됐을 수 있다(#32). 스크립트로 일괄 보정하지 않는다. 호스팅 결정(🔶), 환경변수 목록, HTTPS, DB 연결까지 확인하는 `/api/health`, 구조화 로그, Sentry, Neon 백업·복구 절차 문서, 마이그레이션 배포 순서(P1-2 이후: 새 코드 배포 전 `npm run migrate`. 서버는 적용 안 된 마이그레이션이 있으면 부팅을 거부한다. 마이그레이션은 이전 버전 코드와도 함께 돌 수 있게 추가형으로 쓴다. 서버가 부팅 때 `sql/migrations/`를 읽으므로 배포물에 이 폴더를 포함한다).
  - P3-3 이후: `refunds`와 `webhook_events`는 예약·결제를 `ON DELETE CASCADE` 없이 참조한다. 결제 기록을 지키기 위해서다. 초기화 스크립트는 테스트 결제의 이 행들을 먼저 지운다. live 전환 때는 `PAYPAL_ENV=live`, live 키, `PAYPAL_WEBHOOK_ID`를 함께 넣는다. 웹훅 ID가 없으면 결제가 켜지지 않는다. PayPal 대시보드의 웹훅 URL은 `https://<도메인>/api/webhooks/paypal`이다.
  - P1-8 이후: 프록시·CDN 뒤라면 `TRUST_PROXY`를 프록시 수(또는 주소)로 설정하고, 원본 서버에는 프록시를 거쳐서만 접속되게 한다(#60). 설정 없이 배포하면 사이트 전체 가입이 시간당 5건으로 막힌다.
- [ ] **P6-4 정책·법적 페이지.** 취소·환불 정책 페이지를 **설정값에서 생성**해 코드와 문구가 어긋나지 않게 한다(푸터의 "14 days" 포함). 이용약관, 개인정보 처리방침, 하우스 룰.
- [ ] **P6-5 E2E.** Playwright로 "검색 → 예약 → (가짜 결제) → 조회 → 취소" 한 줄기 테스트를 `dev:local` 위에서 실행.

### P7 — 선택

- [ ] **P7-2 매출 리포트.** 월별 매출·점유율·평균 단가, CSV 내보내기.
- [ ] **P7-3 다국어·다통화 표시.**

---

## 4. 진행 로그

작업을 끝낼 때마다 한 줄: `날짜 · 작업 ID · 한 일 · verify 결과(passed/todo 수) · 남은 문제`

- 2026-12-10 · 하네스 · 테스트 환경(임베디드 PG), `npm run verify`, 가드 훅, 로컬 개발 서버 추가. 기준선: passed 8 · failed 0 · todo 20. ESLint 오류 48.
- 2026-12-10 · P3-0 조사 · 인도네시아 사업자 → Stripe 제외, Xendit 권고(IDR 청구·정산, USD 표시). 소유자 확인과 Xendit 가입 대기.
- 2026-12-10 · 결정 반영 · D1(출시 전까지 운영 DB를 개발용으로 사용, 출시 직전 초기화), D2(Wise USD 정산, 결제사는 P3-0에서 확정), D5(외부 채널 병행 → iCal을 P1-7로 이동).
- 2026-12-10 · P3-0 완료 · 소유자 결정: Xendit. D2 확정, D4에 환율 설정 추가, P3-3을 Xendit 연동으로 재작성. 남은 일: 소유자의 Xendit 계정 신청과 테스트 키 발급.
- 2026-12-10 · P3-0 후속 · 소유자는 인도네시아 개인 계좌만 있고 법인 계좌가 없음. Xendit 개인(Individual) 계정은 본인 명의 계좌로 정산 가능하나 **해외 카드 결제가 개인 계정에서 되는지 미확인** → 소유자가 Xendit에 문의 중. 안 되면 법인 계좌 개설(또는 PT Perorangan 설립) 후 비즈니스 계정으로 전환. 코드 영향 없음(어댑터는 계정 유형과 무관).
- 2026-12-10 · 결제 방향 갱신 · 소유자 결정: PayPal 먼저(USD 청구), Xendit은 계정 준비 후 추가. P3-3을 PayPal 연동으로 재작성, P3-5(Xendit) 신설, D2·D4 갱신. 남은 일: 소유자의 PayPal 비즈니스 계정 개설과 sandbox 키 발급, Xendit 문의.
- 2026-12-10 · P0-1 · `isBookingConflict`의 `$4`에 `::bigint` 캐스트(예약 생성·가용성 조회 500 해소). db.js의 다른 쿼리에는 같은 패턴 없음. P0-1 테스트 3개 해제 + 제외 ID 분기 테스트 추가, 공동 테스트 2개는 P0-2로 이관. booking-reviewer: 변경 자체 결함 없음. 가려져 있던 결함이 도달 가능해져 #23~#26 추가, P0-5 신설, P1-3·P1-4·P1-5·P3-3·P6-2 보강, 배포 경고 추가 · passed 12 · todo 16 (P3-2 테스트는 P0-2 전까지 todo인 채 통과) · 결제 intent 엔드포인트는 테스트에서 Stripe가 꺼져 있어 쿼리 공유로 추론만 함(P3-3에서 검증). `main`이 아니라 `plan-p0` 브랜치에서 작업.
- 2026-12-10 · P0-2 · BIGINT(OID 20)를 Number로 받는 파서(`lib/pgTypes.js`, 2^53 이상은 RangeError)를 db.js에 전역 등록하고, 취소 핸들러의 비교를 `booking.guest_id === req.user.id`로 바꿨다(게스트 본인 취소 403 해소). JS의 id 비교는 이곳 하나뿐이었고, 리뷰 수정·삭제는 SQL로 소유자를 비교한다. P0-2 테스트 3개의 todo를 해제하고 테스트를 추가했다: id 타입 API 테스트, 파서 단위 테스트, 파서 예외 시 쿼리 reject 후 pool 재사용 테스트, 리뷰 작성·수정·삭제 소유권 테스트(`tests/reviews.test.js`). `PLAN P3-2` todo 테스트는 예정대로 실패로 바뀌었다(0원 환불인데 `refunded`로 기록). booking-reviewer: 변경 자체에 결함은 없다. 다만 게스트가 결제된 예약을 취소하면 0원 환불에 `refunded`로 기록되는 결함(#7, #8)을 게스트도 일으킬 수 있게 됐다. 그래서 배포 경고에 P3-1·P3-2를 추가하고, #27(이중 환불 경합)·#28(체크인 이후 취소)을 추가하고, #6에 게스트 유발 경로를 적고, P1-4·P3-1·P3-2·P3-4를 보강했다 · passed 22 · todo 14 · 커밋 전. `lib/`가 새 디렉터리라 커밋할 때 함께 포함해야 한다.
- 2026-12-10 · P0-3 · `JWT_SECRET`이 없거나 공개된 값이면 server.js가 import 시점에 부팅을 멈춘다(`lib/secrets.js`). 웹훅은 비밀값이 없으면 400을 돌려주고, 서명 없이 `req.body`를 쓰던 분기를 지웠다. booking-reviewer: 변경 자체에 결함은 없다. 다만 HEAD 코드로 확인해 보니, 이전에는 `/webhook/`·`/WEBHOOK`으로 보낸 위조 이벤트가 예약을 확정했다(#29). 그래서 세 경로 테스트를 추가했고, 이전 server.js로 돌리면 실패한다. 기존 결함 #30(키 없을 때 200), #31(dev-local이 `.env` 결제 키를 실음)을 추가하고 P0-6을 신설했으며, P3-3을 보강했다 · passed 30 · todo 14 · 커밋 전. 새 파일 `lib/secrets.js`, `tests/secrets.test.js`, `tests/webhook.test.js`를 커밋에 포함해야 한다. 소유자 확인: `.env`에 `JWT_SECRET`이 없거나 자리표시자이면 실서버 실행(`server` 스크립트)이 이제 시작되지 않는다(dev:local은 영향 없음).
- 2026-12-10 · P0-5 Stripe 제거 · 소유자 지시("Stripe는 안 쓴다, 관련 내용은 다 지워도 된다")로 원래 P0-5(Stripe 통화 고정)와 P0-6(dev-local 결제 키)을 대체했다. P0-6의 내용은 P3-3으로 옮겼다. server.js의 Stripe 클라이언트·결제 엔드포인트 2개·웹훅·환불 헬퍼, 프론트의 카드 입력과 확정 화면, `stripe`/`@stripe/*` 의존성, `.env.example`·테스트 헬퍼의 `STRIPE_*`, `tests/webhook.test.js`를 지웠다. 결제 화면은 "결제 미지원, 날짜 미확보, 미청구" 안내만 보여 준다. 테스트 헬퍼는 `PAYPAL_*`/`XENDIT_*`를 비운다. 제거된 경로 404와 위조 이벤트 미확정 테스트를 추가했다(작성 후 기존 코드에서 실패 확인). booking-reviewer: 변경 자체에 결함은 없다. 지적에 따라 P1-1(#7이 풀리면 0이 아닌 환불액을 응답하지만 돈은 움직이지 않음), P1-4(홀드 남용 상한), P3-2(어댑터 없는 provider는 막는다), P3-3(문구 점검)을 보강했다. #8·#13·#23·#25·#29~#31과 1절 표를 갱신하고 CLAUDE.md의 결제 설명도 고쳤다 · passed 28 · todo 14 · ESLint 48 → 46 · 화면은 직접 확인하지 못함(브라우저 도구 없음, 빌드만 통과) · 커밋 전. 소유자 할 일: `.env`의 `STRIPE_*` 삭제, Stripe 대시보드의 웹훅 엔드포인트 삭제와 키 폐기.
- 2026-12-10 · P0-4 · 소유자 확인: Neon 비밀번호는 유출 이후 이미 교체했다. git 기록을 비밀번호 지문으로 대조해 보니, 유출된 값은 하나이고 `.env.example`에 `5c955c7`(07-05)부터 `ca3253d`(12-05)까지 공개 `main`에 있었다. 개발용 Neon 브랜치는 D1로 대체해 만들지 않는다. 저장소는 공개 상태다. 실제 Stripe 키는 기록에 커밋된 적이 없다. 소유자는 `.env`의 `STRIPE_*`를 지웠고, `.env.example`에 넣었던 `JWT_SECRET` 값도 자리표시자로 되돌렸다 · 코드 변경 없음 · 커밋 전.
- 2026-12-10 · P1-1 · 날짜를 `YYYY-MM-DD` 문자열로 통일했다. 공용 `lib/dates.js`를 만들고, pg DATE를 문자열로 받는 파서를 db.js에 전역 등록했다. 서버의 요금·날짜 검증·환불 계산, 차단일 조회, 프론트 달력 5곳(PLAN 목록 + AdminContent)에서 로컬 자정 `Date` → `toISOString()`을 없앴다. "오늘"은 발리 날짜다. `PLAN P1-1` 테스트 2개 todo 해제. 추가한 테스트: `lib/dates.js` 단위(월말·연말·윤년, 6개 시간대 하위 프로세스에서 결과 동일), DATE 파서, 예약 목록 3곳의 날짜 문자열, 차단일 왕복, 발리 기준 "오늘"과 형식 검증, 시즌 요금 양 끝 포함과 체크아웃 날 제외. 추가한 API 테스트는 이전 server.js/db.js로 돌리면 실패하는 것을 확인했다. todo 테스트 변화: `PLAN P3-1` "free-cancellation window 100%"는 이제 통과한다(#7 해소, todo는 P3-1에서 해제). "host cancels … 100%"는 여전히 실패한다(체크인 1일 전이라 0%). `PLAN P3-2`도 여전히 실패한다(돈은 안 움직이는데 `refunded`로 기록). booking-reviewer: 치명 결함 없음. 지적을 반영해 차단일 POST 날짜 검증(엄격한 파서 때문에 잘못된 행 하나가 차단일 조회 전체를 500으로 만들 수 있었다), 요금 계산에서 배열 생성 제거(상한 없는 숙박 기간 대비), 예전 캐시 항목 필터, `daysFromNow` 발리 기준화를 했다. #32~#35를 추가하고 P1-5·P1-6·P3-1·P3-4·P6-3을 보강했다 · passed 45 · todo 12(그중 1개는 통과 중) · ESLint 46 → 40 · 화면: 브라우저 확장 미연결로 직접 클릭은 못 했다. Vite SSR 렌더링으로 세 달력을 3개 시간대에서 확인했다 · 소유자 확인 필요: 기존 시즌 요금·차단일이 하루 앞당겨 저장됐을 수 있다(#32) · 커밋 전. 새 파일 `lib/dates.js`, `tests/dates.test.js`와 `scripts/harness/lint-baseline.json` 변경을 커밋에 포함해야 한다.
- 2026-12-10 · P1-2 · 마이그레이션 체계. 러너 `lib/migrations.js`(파일별 트랜잭션, xact advisory lock, 체크섬, 번호 역전·외부 `schema_migrations` 거부, lock_timeout 5s), `sql/migrations/001_baseline.sql`(예전 부팅 스키마 + 예전 properties 보정 + 기존 테이블 형태 검사), `npm run migrate`(`-- --status`), 폴더 README. 부팅 DDL(`createTables`/`createPropertyTables`)과 옛 스키마 파일을 지웠고, 서버는 상태만 확인하고 문제가 있으면 부팅을 거부한다. dev-local·테스트 헬퍼는 러너를 쓰고, 가드는 `.env` DB에 대한 migrate를 막는다(절대 경로·플래그 형태 포함). 테스트 18개(`tests/migrations.test.js`)를 추가했다. 그중 예전 부팅 코드 DB 케이스는 그 코드를 원본 그대로 fixture로 만들었다. booking-reviewer: 치명 결함 없음. 중요 3건을 반영했다: 기존 테이블 형태 검사가 없어 001이 잘못된 스키마에도 적용 기록되던 문제, `test` 브랜치 러너의 `schema_migrations`, 주석만 고쳐도 운영 부팅이 거부되는데 verify가 못 잡던 문제(체크섬 고정). 경미 지적도 반영했다: 제약·인덱스 비교, lock_timeout, 가드 우회 형태, 배포물에 폴더 포함. 비교 강화는 제약 하나를 지운 변형으로 테스트가 실패하는 것을 확인했다. #36(CASCADE → P5-3)과 #37(Neon 형태 미확인)을 추가했다. 실제 `.test-tools/dev-db`에 적용했고 행 수는 그대로다 · passed 63 · todo 11 · ESLint 40 유지 · 소유자 할 일: 다음에 `.env` DB로 서버를 띄우기 전에 `npm run migrate`를 실행한다(형태가 다르면 아무것도 바꾸지 않고 멈춘다).
- 2026-12-10 · 작업 방식 · 소유자 지시로 작업이 끝나면 자동 커밋하고 `/loop /next-task`로 다음 작업을 이어 간다. CLAUDE.md 작업 루프 7번과 `.claude/commands/next-task.md`(커밋 절차, 중단 조건)를 바꿨다. 푸시는 요청할 때만.
- 2026-12-11 · P1-3 · 차단일을 밤 구간 `[start_date, end_date)`로 바꿨다(`002_block_ranges.sql`, 기존 1박 행은 그대로 채움). 예약 생성·`/availability`·공개 캘린더(`GET /api/properties/:villaId/calendar`)가 같은 `getTakenRanges`(활성 예약 + 차단, 날짜만)로 판정한다. 캘린더 가격과 예약 총액은 같은 함수(`lib/pricing.js`)에서 나온다. 차단 API는 `POST`/`DELETE /api/properties/:villaId/blocks`다. 예약된 밤은 409이고, 해제하면 긴 차단을 조각으로 나눈다. 옛 토글 POST는 지웠다. `/availability`는 잘못된 입력에 400, 없는 빌라에 404, 과거 체크인에 false를 준다(#24). 호스트 달력은 새 API를 쓰고, 실패해도 로컬 토글로 넘어가지 않는다. `PLAN P1-3` 테스트 2개 todo를 해제했다. 추가한 테스트: `tests/calendar.test.js` 20개(그중 P1-4 todo 1개), `tests/availability.test.js` 순수 함수 5개, 마이그레이션 테스트를 002에 맞춰 고쳤다(기존 차단 행 보정 확인, 기준선 검사는 001만). booking-reviewer: 치명 결함은 없다. pending·잠금·제약을 P1-4로 미루는 것은 확정 경로가 없는 지금은 안전하다는 판단이다. 반영한 것: 동시 해제 두 건 중 하나가 사라지는 경합(재현됨)을 빌라 advisory lock으로 막았고 테스트를 넣었다. 호스트 달력 요청을 한 번에 하나로 했다. 과거 체크인 availability 테스트, P1-4 todo 테스트, README에 002 비호환 안내를 넣었다. #38~#40을 추가하고 P1-4(같은 잠금, 파일 번호 003), P1-5(villaId 검증), P1-6(가격 출처), P1-7(출처별 해제)을 보강했다 · passed 89 · todo 10 · ESLint 40 유지 · 화면: 브라우저 확장 미연결로 클릭은 못 했다. `dev:local`(002 적용된 개발 DB)에 화면의 요청 순서를 보내 확인했다 · 소유자 할 일: 다음 `npm run migrate` 때 002가 함께 적용된다. 이전 코드로 띄운 서버가 있으면 먼저 멈춘다.
- 2026-12-11 · P1-4 · DB 수준 중복 방지와 15분 결제 홀드. `003_booking_holds.sql`이 `btree_gist`, `hold_expires_at`, EXCLUDE 제약을 추가한다. 기존 pending은 홀드를 받거나(15분 이내) `cancelled`로 바뀌고, 결제된 pending·겹침·뒤집힌 예약이 있으면 멈춘다. 예약 생성은 게스트·빌라 잠금 안에서 처리한다: 만료 홀드 정리 → 같은 요청 재사용 → 게스트당 1건 → 판정 → INSERT(23P01도 409). 차단도 같은 잠금을 써서 #39를 해소했다. `markBookingPaid`는 살아 있는 홀드만 확정하고 결과를 4종으로 구분한다. 러너는 커밋된 마이그레이션의 RAISE NOTICE만 출력한다. `PLAN P1-4` todo 3개를 해제했고 P3-3 todo 1개를 남겼다. booking-reviewer: 치명 결함 없음(불변식 1·2·3, 잠금 순서, 시계, 재사용 규칙, 003 확인). 중요 1건(#41: 홀드 개수만 막고 기간·연장은 못 막아 계정 하나로 달력 전체를 무기한 잡음)은 출시 게이트로 올렸다. P1-5를 게이트에 추가하고 P1-8과 D9를 신설했다. 반영한 경미 지적: `markBookingPaid` 결과 구분(capture·웹훅 중복이 환불로 오인될 뻔함), 003이 결제 시도가 있던 취소 예약을 따로 로그하고 겹침 hint를 바로잡음, 러너 NOTICE를 커밋 뒤에만 SQLSTATE 00000만 출력, 23P01 경로 회귀 테스트. 나머지는 #42(→P3-3 capture 가드, 남은 시간 확인), #43(→P3-4 목록 표시)으로 넘겼다 · passed 108 · todo 8 · ESLint 40 유지 · 화면 변경 없음(차단 409 문구만 바뀜) · 소유자 할 일: 다음 `npm run migrate` 때 003이 적용된다. 15분이 지난 pending은 `cancelled`가 되고 로그에 번호가 나온다. "payment attempts" 줄이 나오면 그 참조값을 결제사 대시보드에서 확인한다. 🔶 D9(다계정 홀드 남용의 허용선) 확인.
- 2026-12-11 · P1-5 · 입력 검증을 zod(`lib/validation.js`)로 통일했다. 예약·availability·캘린더·차단 요청은 400 `field: message`를 주고, 모르는 필드는 버린다. `guests`는 필수 정수 ≥ 1이다. villaId 형식은 모든 `:villaId` 경로(`app.param`), 예약 본문, villa-configs 키에서 검사한다(#38). 빌라별 숙박 규칙(`004_stay_rules.sql`: 최소·최대 숙박일, 예약 가능 기간, 기본 1·30박·18개월, 🔶 D10)과 정원을 `lib/stayRules.js` 한 함수로 판정한다. 예약은 가격 계산 전에 400으로 거부하고, availability는 `reason`을 주고, 캘린더는 기간 밖을 막고 `stayRules`를 준다. `addMonths`를 추가했다. 4xx 프레임워크 오류(깨진 퍼센트 인코딩, JSON 아닌 본문)는 500이 아니다. `PLAN P1-5` todo 1개를 해제했다. booking-reviewer: 치명 없음(캘린더·예약 경계 일치를 1·18·36개월 × 15개월치 날짜로, `addMonths`를 85,475건으로 확인). 중요 1건(인원 상한은 `properties.capacity`인데 호스트·게스트 화면은 `villa_configs` 정원)은 #11에 추가하고 P2-1 범위와 출시 게이트에 넣었다. 반영한 경미 지적: 4xx 오류 상태 유지, `calculateStayTotal` 자체 365박 상한, villa-configs 키 검사, D10 추가. 나머지는 P1-6(달력은 최소 숙박일을 `stayRules`로 계산), P2-2(#44 요금 규칙 날짜 검증), P5-2로 넘겼다 · passed 130 · todo 7 · ESLint 40 유지 · 화면 변경 없음 · 소유자 할 일: 다음 마이그레이션 적용 때 004가 함께 적용된다(컬럼 추가만, 이전 코드와 호환). 두 정원 값과 빌라 ID 형식을 확인하는 쿼리는 P1-5 결과에 있다. 🔶 D10 확인.
- 2026-12-11 · 소유자 테스트 보고 반영 · `dev:local` + `dev`로 소유자가 직접 확인하고 보고한 두 가지를 고쳤다. (1) 예약 달력과 호스트 달력이 지난 2026-07에서 열려 모든 날짜가 막혀 있었다. 이제 발리 기준 이번 달에서 열린다(P1-6 일부). (2) Google 로그인이 팝업 안에서 끝나고 원래 탭은 로그인되지 않았다. 이제 팝업이 같은 origin의 opener에 토큰을 넘기고 닫힌다(P5-1 일부). 소유자가 두 가지를 다시 확인했다 · passed 130 · todo 7 · ESLint 40 유지. 결제는 P3-3 전이라 안내 문구만 나오는 것이 정상이다. 소유자가 sandbox 키가 `.env`에 있다고 알려 와서 P3-3을 앞당겨 진행한다.
- 2026-12-11 · P3-3 · PayPal 결제 연동(소유자가 sandbox 키를 넣고 결제 테스트 진행을 지시해 P2보다 앞당김). 두 커밋으로 나눴다. 먼저 dev:local 결제 키 격리(#31, `8fa95f5`, `npm run dev:local:paypal`은 sandbox만). 다음이 연동이다. 어댑터와 가짜 어댑터, 005 마이그레이션(`refunds`, `webhook_events`, 결제 행 센트·capture ID), 주문·capture·웹훅 API, 결제 화면. capture 응답과 웹훅은 한 판정 함수로 한 번만 확정한다. 확정 못 한 돈은 전액 환불한다. 확실하지 않으면 PayPal에 다시 묻는다. booking-reviewer: 불변식 1·3은 capture 도중 홀드가 끝나도 지켜짐을 실행으로 확인했다. 치명 1건(#45: PayPal 결제 예약 취소가 환불 없이 `refunded`)은 임시 차단으로 반영했다. 중요 5건은 반영했다(응답 유실 뒤 재확인, live 웹훅 ID 필수, 처리 중 capture의 이중 결제 차단, 미전송 환불 재전송, 잠금 대기 상한). 경미 6건 중 5건을 반영했다. 남은 것은 #46·#47, P1-8 충돌 메모다 · passed 156 · todo 6 · ESLint 40 → 39 · 소유자 할 일: (1) `npm run dev:local:paypal` + `npm run dev`로 sandbox 구매자 계정 결제 확인, (2) 다음 마이그레이션 적용 때 005가 함께 적용됨(추가만, 이전 코드와 호환), (3) 🔶 불변식 6 문구, (4) 배포 전 P3-1·P3-2(#45 해소)는 여전히 필요.
- 2026-12-11 · P1-6 · 게스트 달력과 홈 검색이 서버 캘린더와 `/availability`를 쓴다. 브라우저 캐시(`sentilow_bookings`·`sentilow_blocked_dates`)와 2026-07 하드코딩 차단일을 지웠다. 선택 규칙은 `lib/stayPicker.js`(체크아웃은 막힌 밤이어도 가능, #34). 409나 숙박 규칙 때문에 못 쓰게 된 선택은 이유와 함께 지운다. 리뷰(중요) 반영: 로그인한 게스트에게는 자기 홀드를 빈 밤으로 답한다(capture 진행 중 제외, `Vary: Authorization`). 대시보드 로딩·오류 상태를 넣고, 정원 초과 검색 인원은 알린다. 다른 계정의 홀드가 B 브라우저에서 막혀 보이는 것, 409 복귀, 본인 홀드 복귀를 Chrome에서 확인했다. verify: lint 29(39에서 내려감), passed 168 · todo 6. 그사이 verify가 한 번 paypal.test.js 파일 단위로 실패했고 다시 돌리자 통과했다(#48 세 번째). 재리뷰의 경미 2건(결제 중 달력 복귀 버튼 숨김, 늦게 온 예약 목록 응답 무시)도 반영했다. 새 항목 #49·#50·#51.
- 2026-12-11 · #48·#51 · 자동 진행을 이어 가기 전에 테스트 하네스를 손봤다. verify가 실패하면 그 항목의 TAP 진단을 보여 주고 전체 출력을 `.test-tools/last-test-run.tap`에 남긴다. 그러자 #48의 원인이 바로 보였다. Windows에서 embedded-postgres가 종료 직후 데이터 폴더를 지우다 EBUSY를 냈다. 이제 헬퍼가 재시도하며 지우고 실패는 무시한다. 테스트 이름 필터로 돌릴 때 실패하던 다섯 파일의 `after`를 `env?.stop()`으로 고쳤다(#51).
- 2026-12-11 · P1-7 · 외부 채널 iCal 동기화. 006 마이그레이션(가져온 차단의 source/UID, `external_calendars`, `ical_exports`), 순수 파서 `lib/ical.js`, SSRF를 막는 `lib/icalFetch.js`, 빌라 잠금 안에서 채널별 차단을 피드와 맞추는 동기화(15분 주기 + 지금 동기화), 공개 내보내기 `/ical/:villaId/:token.ics`(확정 예약과 호스트 차단만, 개인정보 없음), 호스트 채널 패널과 대시보드 경고. 결제 전 홀드는 동기화가 취소하고, capture 중·확정 예약은 자동 취소 없이 충돌로 보인다. capture 직전에 밤이 막혔으면 PayPal을 부르지 않고 409 `DATES_TAKEN`이다(이미 잡힌 돈은 확정 후 충돌 표시). #40 해결. booking-reviewer 3회: 1차 중요 3건(빈 피드로 전부 풀림 → 보류 🔶 D11, 늦게 시작한 fetch가 새 결과를 덮음, capture 직전 차단 미확인)과 경미 지적, 2차 경미(정오 시작 반올림, 어제 밤 유지, 끝난 반복 건너뛰기, 범위 병합 후 전개, 실패한 달력 경고, 테스트 3건), 3차 중요 1건(UNTIL이 DTSTART보다 이르면 진행 중 반복이 버려짐)과 경미 3건(RRULE 두 줄, 범위 끝 여유 7일, 범위 밖 엉뚱한 날짜로 피드 전체 거부)을 모두 반영했다. 남은 관찰은 #52~#58 · passed 211 · todo 6 · ESLint 29 유지 · 화면: Chrome으로 채널 패널, 실제 공개 피드 가져오기, 충돌 경고, 가져온 밤 표시·토글 불가, 빈 피드 보류·해제, 실패한 달력 경고를 확인하고 개발 DB의 확인용 데이터는 지웠다 · 소유자 할 일: (1) 🔶 D11(빈 피드 보류, 내보내기에 가져온 날짜 제외) 확인, (2) 다음 마이그레이션 적용 때 006이 함께 적용된다(추가만, 이전 코드와 호환), (3) 채널마다 이 사이트의 내보내기 링크를 등록하고 채널의 iCal 링크를 호스트 화면에 추가한다.
- 2026-12-11 · P1-8 · 홀드 남용 방지(🔶 D9 기본값). 같은 게스트가 다시 잡으면 밤마다 이전 홀드의 끝을 물려받는다. 남은 시간이 3분 미만이면 한 번만 10분 연장하고(P3-3 늦게 돌아온 게스트 충돌 해소), 끝난 뒤 30분은 409 `HOLD_ENDED`다. 계정당 시간 10회는 429 `TOO_MANY_HOLDS`, 주소당 가입 시간 5회는 429 `TOO_MANY_SIGNUPS`(IPv6 /64)다. 가입 제한은 DB(`rate_limit_events`, `takeRateLimitSlot`)에 남아 재시작·여러 인스턴스에서도 유지된다. 007 마이그레이션(추가만). 새 환경변수 `TRUST_PROXY`. booking-reviewer 2회: 1차 중요 3건 중 IPv6 주소마다 따로 세던 문제와 TRUST_PROXY 미설정 경고는 반영했다. 계정 3개로 이어 잡기는 소유자 결정으로 남겼다(#59, D9). 경미 4건(연장 뒤 다른 요청이 잘못 409, 환불 대기 홀드, `/0`·큰 홉 수, 테스트가 실제 시간 흐름과 다름)도 반영했다. 2차는 밤 하나가 최대 25분 뒤 30분 거절됨을 증명했다. 경미 3건(포트 붙은 주소, 섞인 요청의 Retry-After, 다른 "전체 신뢰" 표기는 주석)도 반영했다 · passed 225 · todo 6 · ESLint 29 유지 · 화면 변경 없음(결제 화면이 서버 문구를 그대로 보여 준다) · 소유자 할 일: (1) 🔶 D9: 계정 여러 개로 이어 잡기를 더 막을지(#59), (2) 배포 때 `TRUST_PROXY` 설정(#60, P6-3), (3) 다음 마이그레이션 적용 때 007이 함께 적용된다(추가만, 이전 코드와 호환).
- 2026-12-14 · P2-1 · 가격의 출처를 `properties` 하나로 모았다. 008 마이그레이션(추가만: 청소비·세율·통화 컬럼, 기본값은 지금까지 코드에 박혀 있던 50·12%·USD라 기존 금액 그대로). 순수 함수 `stayQuote`(lib/pricing.js)와 환불 구간 `lib/cancellation.js`, 서버 `quoteStay`를 견적과 예약 생성이 함께 쓴다. 공개 `POST /api/quotes`, 호스트 `PUT /api/properties/:villaId`, 호스트 요금·인원·숙박 규칙 폼(`VillaPricingForm`). 예약 화면은 견적 응답만 표시하고, 홈·상세·결제 화면의 가격·정원은 `properties` 값이다. `PUT /api/villa-configs`는 이행 기간 동안 바뀐 가격·정원만 `properties`에 쓴다. 홈 검색 인원을 빌라 정원까지로(#49). booking-reviewer 지적 반영(가격·정원 DB 제약을 빼고 API에서 검사, 결제 중인 홀드는 잡힌 금액 그대로 결제, `computeRefundPolicy` 출력 동일 확인, villa-configs 사본은 검토 뒤 유지). `dev:local`로 화면 확인: 비로그인 견적 = API 견적($180×3박 + 청소비 $50 + 세금 $65 = $655, 클라이언트 금액 무시), 요금 폼에서 기본가를 바꾸면 견적·캘린더에 바로 반영. 저장 안내가 붙으면 저장 버튼 글자가 두 줄로 꺾이던 것을 고쳤다 · passed 243 · todo 5 · ESLint 29 유지 · 넘긴 것: #61(새 빌라의 `properties` 행은 부팅 때 생긴다), 예약 화면 취소 정책 표시(푸터 14일과 코드 8일이 달라 P3-1에서) · 소유자 할 일: (1) 다음 `npm run migrate`에서 008이 적용된다(추가만, 이전 코드와 호환). 출력에 "host screen showed another price or guest limit" NOTICE가 나오면 그 빌라를 요금 폼에서 확인한다. 화면이 보여 주던 값과 실제 청구값이 달랐던 빌라다. "not bookable until fixed" NOTICE가 나온 빌라는 요금 폼에서 고칠 때까지 예약되지 않는다. (2) P3-1 todo 테스트 1개("free-cancellation window is refunded 100%")가 이미 통과한다. P3-1 작업 때 확인하고 해제한다.
- 2026-12-14 · P2-3 · 소유자 요청("숙박 규칙·기본가·주말가·할인율을 웹에서")으로 P2-2보다 먼저 했다. 숙박 규칙과 기본가는 P2-1 요금 폼에 이미 있어, 주말 요금과 장기 숙박 할인을 더했다. P2-3의 시즌·일괄 조정은 P2-5로 나눴다. 009 마이그레이션(추가만: `weekend_price` NULL, `weekly_discount`·`monthly_discount` 0, CHECK). 한 밤의 요금은 날짜 규칙 > 금·토 밤 주말 요금 > 기본가이고, 7박·28박 할인 중 큰 쪽 하나를 숙박 요금에서 센트 단위로 뺀다. 세금은 할인 뒤 숙박 요금에, 청소비는 할인 없음. 견적·캘린더·예약·PayPal 주문이 같은 `stayQuote`/`nightlyRate`를 쓴다. 호스트 요금 폼(세 묶음, 예약 가능 마지막 날 표시, 할인 경고), 예약·결제 화면의 요금별 박 수와 할인 줄, 빌라 상세의 주말 요금·할인. booking-reviewer 2회: 1차 치명·중요 없음, 경미 5건 반영(세금을 센트 합에 붙여 x.50 경계에서 1달러 차이가 날 수 있음을 받아들이고 테스트로 고정, 할인 뒤 숙박 요금 1달러 미만은 409, 빌라 상세는 받을 수 있는 할인만, 폼 경고, #62 기록, PayPal 주문액·홀드 교체 테스트). 2차 경미 2건(409 판정을 센트 정수로, D12에 할인 상한 질문)과 남은 1건(주말 문구에 특별 요금 날짜 별도)도 반영했다. `dev:local`에서 Chrome으로 확인: 폼에서 주말 $220·7박 10%·28박 20% 저장, 12/17~12/24 견적 $1,401 = API = 결제 화면($180×5박, $220×2박, −$134), 빌라 상세 표시, 경고 3종, 주말 요금 칸을 비우면 null로 저장. 확인 뒤 로컬 값은 되돌렸다 · passed 255 · todo 5 · ESLint 29 유지 · 소유자 할 일: (1) 🔶 D12(금·토 밤 주말, 할인 방식, 할인율 상한) 확인, (2) 다음 배포 때 마이그레이션을 적용하면 009가 함께 적용된다(추가만, 이전 코드와 호환. 값을 정하기 전에는 금액이 바뀌지 않는다), (3) 호스트 화면 "숙소 콘텐츠 관리 → 요금·할인·숙박 규칙"에서 빌라마다 주말 요금과 할인을 입력한다.
- 2026-12-14 · P2-3 후속(D12) · 소유자 결정 반영: 주말은 금·토 밤(그대로), 할인 이름은 주간 할인(7박 이상)·월간 할인(28박 이상), 할인율 상한 20%. API 검증(`weeklyDiscount`·`monthlyDiscount`는 0~0.2), 010 마이그레이션(추가만: `properties_discount_cap` CHECK. 20%를 넘는 빌라가 있으면 값을 바꾸지 않고 빌라를 밝히며 멈춘다), 호스트 폼(입력 최대 20, 넘으면 저장 막음), 예약·결제 화면과 빌라 상세의 할인 이름. 금액 계산 함수는 바꾸지 않아 booking-reviewer는 생략했다. 할인 뒤 1달러 미만 409 테스트는 할인 상한 때문에 날짜 규칙(1박 0.1달러)으로 바꿨다 · passed 256 · todo 5 · ESLint 29 유지 · 소유자 할 일: 다음 배포 때 마이그레이션을 적용하면 009와 010이 함께 적용된다(009가 아직 운영에 없으니 할인 값은 모두 0이고 010은 그대로 통과한다).
- 2026-12-15 · P2-6 · 소유자 요청("비슷한 숙소의 가격을 읽어와 다른 숙소는 어떻게 판매하는지 확인")으로 P2-2보다 먼저 했다. 소유자가 "링크로 직접 넣는 방식"을 골라 D13으로 기록했다(다른 채널 페이지 자동 수집 없음). 011 마이그레이션(새 테이블 `competitor_listings`만). 호스트가 링크·스펙·가격을 적으면 우리 빌라와 침실 수가 같은 숙소만 골라 평일·주말 1박, 7박·28박 할인 뒤 1박 평균, 주간·월간 할인, 청소비의 중앙값·범위·차이를 보여 준다(`lib/marketComparison.js`, 센트 정수). 서버는 링크를 열지 않고, http(s) 링크만 받는다. API 4개(호스트·관리자만), 콘텐츠 관리 탭의 비교 카드. 예약·결제·환불 코드는 건드리지 않아 booking-reviewer는 생략했다. 발견해서 넘긴 것: #63(`properties.bedrooms` 사본이 갱신되지 않음). Claude 요약은 P2-7로 나눴다 · passed 269 · todo 5 · ESLint 29 유지 · 같은 컴퓨터에서 다른 프로젝트의 테스트가 함께 돌 때 임베디드 DB 시작이 늦어 verify가 한 번 131건 hookFailed로 실패했고, 부하가 줄어든 뒤 다시 돌려 통과했다 · 소유자 할 일: 다음 배포 때 마이그레이션을 적용하면 009·010·011이 함께 적용된다(011은 새 테이블만).
- 2026-12-15 · P2-7 · 소유자 요청("API 키는 나중에 넣을 테니 기능을 구현")으로 키 없이 만들었다. 비교 카드의 "Claude 가격 요약" 버튼을 누르면 비교표와 비교 숙소의 스펙·가격만 Claude(`claude-opus-5-5`, effort medium, 거절 시 서버 측 대체 모델 `fallbacks: "default"`)에 보내 한국어 요약과 조정 제안을 structured outputs로 받는다. 서버가 제안을 요금 폼의 한도(1달러 이상, 할인 20% 이하 등)로 다시 검사하고, 요금은 바꾸지 않는다. `POST /api/properties/:villaId/competitors/advice`(호스트·관리자, 키 없음 503, 빌라당 동시 1건·시간당 10건, 실패 502). 새 의존성 `@anthropic-ai/sdk` 1.21. 새 환경변수 `ANTHROPIC_API_KEY`(`.env.example`). 테스트·`dev:local`은 키를 비운다(`dev:local -- --claude`로만 켠다). 마이그레이션 없음. 예약·결제·환불 코드는 건드리지 않아 booking-reviewer는 생략했다. 발견해서 넘긴 것: #64(`npm audit` 운영 의존성 취약점 10건, 새 SDK는 해당 없음) → P5-2 · passed 285 · todo 5 · ESLint 29 유지 · 소유자 할 일: Claude Console에서 키를 만들어 운영 서버 `.env`에 `ANTHROPIC_API_KEY`로 넣고 재시작한 뒤, 버튼으로 실제 요약을 한 번 확인한다(지출 한도를 걸어 두기를 권한다).
- 2026-12-15 · P2-2 · 요금 규칙 검증·수정과 떨어진 날짜에 한 번에 가격 설정(2026-12-11 소유자 요청). 날짜·가격을 zod로 검증해 #44(`"today"`·BC 날짜 저장, 2월 29일 500)와 #14의 음수·역전 기간을 400으로 막았다. 겹침 검사는 양끝 포함(`daterange '[]'`)으로 `nightlyRate`와 같은 기준이고, 빌라별 잠금 안에서 검사하고 쓴다. `PUT /pricing/:pricingId`(새로)와 `DELETE`는 그 빌라의 규칙만 고친다(다른 빌라면 404). `POST`가 `dates` 목록도 받아 이어진 날짜끼리 한 줄로 묶어 전부 또는 하나도 저장하지 않는다. 이미 가격이 있는 날이 섞이면 409로 그 날짜를 알려 준다(덮어쓰기 없음, 기본 가정). 호스트 달력은 클릭으로 날짜를 넣고 빼고 Shift+클릭으로 구간을 더하며, 설정된 가격을 수정할 수 있다. 마이그레이션 없음. booking-reviewer: 치명·중요 없음, 경미 3건 반영(9999-12-31 500, 테스트 3종, `.env.example` 빈 줄 제외). 옛 행(끝날 공유·BC·$1 미만)은 #65로 기록하고 DB 제약은 P2-8로 나눴다. `dev:local`이 남은 postgres 프로세스 때문에 이유 없이 죽는 문제는 #66. PLAN 정리: P2-7 때 #63 끝부분이 #64 뒤로 잘려 붙어 있던 것을 되돌렸다 · passed 300 · todo 3 · ESLint 29 유지 · 화면 확인은 P2-2 결과에 · 소유자 할 일: (1) 운영 DB에서 P2-8의 읽기 전용 점검 쿼리를 실행해 겹치거나 이상한 옛 규칙이 있는지 본다(2026-12-15 실행, 둘 다 결과 없음), (2) 이미 가격이 있는 날을 다시 고를 때 덮어쓰기를 원하면 알려 준다, (3) 다음 배포 때 마이그레이션 009·010·011 적용은 그대로(P2-2는 마이그레이션 없음).
- 2026-12-15 · P4-6 · 소유자 질문("빌라 이미지는 어느 테이블에서 가져와?")을 확인하다 발견했다(#67). 사이트는 `property_photos`만 읽고, 사진이 없으면 `villa_configs`의 사진을 쓴다. 운영의 빈 사진 테이블 두 개는 옛 스키마의 잔재다(#68). 부팅과 관리자 migrate가 `villa_configs`의 사진을 매번 다시 넣어, 운영 sunrise는 130행 중 79장, 대표 4개였다. 이제 `properties`에 처음 들어가는 빌라만 사진을 옮긴다. 테스트 3개. 운영 정리 SQL은 임베디드 DB에서 확인해 P4-6 결과에 적었다. 예약·결제·가격 코드는 건드리지 않아 booking-reviewer는 생략했다. 발견해서 넘긴 것: #69(사진 삭제가 빌라를 확인하지 않음) → P5-2 · passed 303 · todo 3 · ESLint 29 유지 · 화면 변경 없음 · 소유자 할 일: 배포한 뒤 P4-6 결과의 순서대로 한다(Neon 브랜치 백업 → 미리보기 → DELETE → sunrise 대표 다시 고르기 → 확인 쿼리).
- 2026-12-15 · P2-8 · 요금 규칙을 DB 제약으로도 지킨다(#65). 012 마이그레이션(추가만: 겹침 EXCLUDE, 1달러 이상, 1년 이후 시작. 위반 행이 있으면 빌라·규칙 번호·기간을 알리고 멈춘다). 규칙 추가·수정의 23P01은 롤백 뒤 잠금 안 검사와 같은 409. 옛 겹침 행과 0.10달러 행을 직접 넣던 테스트 2개를 새 기준으로 바꿨다. 운영 점검 쿼리는 2026-12-15에 둘 다 없음(적용 직전에 다시). 화면 변경 없음. booking-reviewer: 치명·중요 없음, 경미 2건 반영 · passed 305 · todo 3 · 소유자: dev 브랜치에 012 적용 필요, production은 #37 뒤.
- 2026-12-15 · P2-5 · 시즌 요금. 013 마이그레이션(새 테이블 `price_seasons`만 추가, 연도 지정 시즌끼리 겹침 EXCLUDE). 요금 순서는 기간 규칙 > 시즌(연도 지정 > 매년) > 주말 > 기본가, 비율은 정수 센트로 계산. 시즌별 최소 숙박을 견적·예약·가용성 API, 캘린더 API(날마다 `minNights`), 게스트 달력이 같은 값으로 쓴다. 시즌 API(공개 조회, 호스트·관리자 추가·수정·삭제, 겹침 409, 23P01도 같은 409). booking-reviewer: 중요 2건(윤년 02-29, 게스트 달력의 날짜별 최소)과 경미 2건 반영. 화면 확인: 시즌 최소 4박 안내·2박 거절·216달러, 비수기 1박 허용, 콘솔 오류 없음. 남은 것 #70 · passed 324 · todo 3 · 🔶 비율의 기준(평소 요금, 주말 포함)과 주말 ±%는 소유자 확인 · 소유자: dev 브랜치에 012·013 적용 필요, production은 #37 뒤. 같은 날 P4-6의 "sunrise 대표 다시 고르기"는 필요 없음으로 바꿨다(소유자 확인).
- 2026-12-16 · P2-4 · 호스트 가격 캘린더. 관리자 콘텐츠 관리의 달력을 바꿨다: 날짜마다 적용가와 출처(날짜별 가격·시즌·주말·기본가)·예약·결제 대기·차단·다른 채널을 보이고, 클릭·Shift·드래그로 고른 날에 가격 설정·차단·해제·시즌 지정을 한다. 시즌 추가·수정·삭제, 날짜별 가격 목록, "기존 예약 금액은 그대로" 안내, 할인·청소비·세금 안내. 새 API `GET /api/properties/:villaId/host-calendar`(호스트·관리자, 예약자 정보 없음). #70 해결(남은 시즌 최소보다 짧은 최대 숙박은 400, 시즌 잠금 안에서 확인). 스키마 변경 없음. booking-reviewer: 치명·중요 없음, 경미 4건 반영. 화면 확인(드래그 → 시즌 $162, 홀드 건너뛴 차단, 예약 금액 불변, #70 메시지, 콘솔 오류 없음). 스크린샷 `docs/screenshots/p2-4-calendar.jpg`, `p2-4-seasons.jpg`, `p2-4-max-nights-70.jpg` · passed 334 · todo 3 · ESLint 29 → 28 · 소유자 결정 필요 없음(지시대로 요금 폼의 칸은 그대로, 시즌 편집과 서버 메시지 표시를 추가).
