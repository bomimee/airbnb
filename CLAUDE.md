# Sentilow

발리에서 실제 운영 중인 빌라의 직접 예약 사이트. 게스트의 돈과 숙박 일정이 걸려 있으므로 **중복 예약 0건, 청구·환불 금액 정확**이 다른 모든 것보다 우선한다.

- 프론트: React 19 + Vite ([src/](src/)), 상태는 [src/context/AppContext.jsx](src/context/AppContext.jsx)
- API: Express. [server.js](server.js)가 앱을 조립하고 엔드포인트는 [routes/](routes/), 여러 라우터가 쓰는 처리(인증, 입력·요청 수 제한, 결제사 등 외부 서비스 핸들)는 [services/](services/)에 있다(P6-1). 쿼리는 [db.js](db.js), PostgreSQL(Neon). 결제는 **PayPal을 먼저 붙이고(PLAN P3-3) Xendit을 나중에 추가**한다(P3-5). Stripe는 쓰지 않기로 해 코드를 제거했다(P0-5). P3-3(2026-12-11)부터 PayPal 결제로 예약이 확정되고, P3-2(2026-12-18)부터 결제된 예약을 취소하면 PayPal로 환불한다
- 작업 목록과 현재 결함: **[docs/PLAN.md](docs/PLAN.md)** ← 먼저 읽는다

## 작업 루프

1. [docs/PLAN.md](docs/PLAN.md)에서 체크 안 된 첫 작업 하나를 고른다(`/next-task`가 이 절차를 그대로 수행한다).
2. 그 작업의 `{ todo: "PLAN <ID>" }` 테스트를 읽는다. 없거나 부족하면 **테스트를 먼저 쓴다.**
3. 구현한다. 범위는 그 작업 하나. 지나가다 발견한 다른 문제는 고치지 말고 PLAN에 추가한다.
4. `npm run verify`가 통과할 때까지 반복한다.
5. 끝난 작업의 테스트에서 `todo` 옵션을 지우고, PLAN 체크박스와 진행 로그를 갱신한다.
6. PLAN에 "리뷰 필수"라고 적힌 작업과 예약·결제·환불 로직을 건드린 변경은 `booking-reviewer` 서브에이전트에게 리뷰를 맡기고 지적을 반영한다.
7. 작업이 끝나면(verify 통과, 리뷰 반영, PLAN 갱신) 그 작업을 바로 커밋한다(2026-12-10 소유자 지시). 작업 하나에 커밋 하나, 메시지에 작업 ID를 넣는다. 이 작업에서 바꾼 파일만 넣고, 푸시는 사용자가 요청할 때만 한다. 방법과 `/loop /next-task` 자동 진행의 중단 조건은 [.claude/commands/next-task.md](.claude/commands/next-task.md).

🔶 표시 항목은 소유자 결정 사항이다. 추측으로 확정하지 말고 PLAN의 "기본 가정"대로 설정값으로 구현한 뒤, 결정이 필요하다는 사실을 보고에 적는다.

## 명령

| 명령 | 용도 |
|---|---|
| `npm run verify` | **완료 판정.** ESLint(오류 0) → 빌드 → API 테스트. 이게 통과해야 작업이 끝난 것 |
| `npm test` | 테스트만. 일부만: `npm test -- --test-name-pattern="refund"` |
| `npm run e2e` | 브라우저 E2E(Playwright, [e2e/](e2e/)): 검색 → 예약 → 가짜 결제 → 조회 → 취소. 매번 새로 만드는 로컬 DB와 메모리 안의 가짜 PayPal로 API를 띄우고(`dev-local --e2e`, 4100), 빌드한 사이트를 띄운다(5174). 이 컴퓨터의 Chrome을 쓴다. `verify`에는 없고 CI의 `e2e` 작업이 돌린다. 예약·결제·취소 화면을 바꿨으면 돌린다 |
| `npm run dev:local` | 로컬 임베디드 DB로 API 서버 실행(4000). 계정 `host@local.test` / `guest@local.test`, 비밀번호 `localdev123` |
| `npm run dev:local:paypal` | 위와 같지만 `.env`의 PayPal **sandbox** 키를 싣는다(수동 결제 확인용). 기본 `dev:local`은 결제 키를 모두 비운다. `PAYPAL_ENV`가 sandbox가 아니면 시작하지 않는다 |
| `npm run dev:local -- --cloudinary` | `dev:local`에서 사진 업로드를 켠다. `.env`의 Cloudinary 키를 폴더 `<CLOUDINARY_FOLDER>-dev`로 쓴다(기본 `dev:local`은 업로드가 꺼져 있다, PLAN P5-4) |
| `npm run dev` | 프론트(5173). UI 확인은 `dev:local`과 함께 띄워서 한다 |
| `npm run lint` | 전체 ESLint 출력(기존 오류 포함) |
| `npm run migrate` | `.env`의 DB에 [sql/migrations/](sql/migrations/)를 적용(`-- --status`는 조회만). **소유자가 배포 때 실행한다.** 에이전트는 실행하지 않는다(가드가 막는다). 서버는 적용 안 된 마이그레이션이 있으면 부팅을 거부한다 |
| `npm run create-host -- --email ... --name "..."` | `.env`의 DB에 호스트 계정을 만든다(비밀번호는 실행 중에 가려서 입력, 12자 이상). 주소를 확인한 기존 계정은 `--promote`로 호스트로 바꾸고 새 비밀번호를 정한다(PLAN P5-3). **소유자가 실행한다.** 에이전트는 `.env`의 DB에 접속하지 않으므로 실행하지 않는다(테스트는 [lib/hostAccounts.js](lib/hostAccounts.js)를 임시 DB로 검사한다) |
| `npm run move-photos` | `.env`의 DB에 data URL로 남은 빌라 사진을 Cloudinary로 옮긴다(PLAN P5-4). 기본은 세기만 하고, `-- --apply`로 옮긴다. 운영은 2026-12-29에 끝났고, 037을 적용한 DB에는 옮길 사진이 있을 수 없다(#187에서 지운다). **소유자가 DB 백업 뒤 실행한다.** 에이전트는 실행하지 않는다(테스트는 [lib/photoMove.js](lib/photoMove.js)를 임시 DB와 가짜 Cloudinary로 검사한다) |
| `npm run copy-photos` | `.env`의 DB에서 빌라 사진과 공간만 읽어(읽기 전용) `dev:local`의 테스트 DB에 넣는다(PLAN #184). 배포 전에 실제 사진을 로컬 화면에서 볼 때 쓴다. `dev:local`을 켜 둔 채 다른 터미널에서 실행한다. 두 DB에 다 있는 빌라의 로컬 사진을 바꾸고, 다시 실행하면 최신 사진으로 바뀐다. **소유자가 실행한다.** 에이전트는 실행하지 않는다(가드가 막는다. 테스트는 [lib/photoCopy.js](lib/photoCopy.js)와 스크립트를 임시 DB로 검사한다) |
| `npm run close-account -- --email ...` | 게스트가 요청하면 `.env`의 DB에서 그 계정을 닫는다(PLAN #131). 지우지 않고 이름·주소·비밀번호·Google 연결·열린 로그인 링크를 비우며 모든 로그인을 끊는다. 예약·결제·환불 기록은 남긴다. 다가올 숙박, 처리 중인 결제나 환불이 있거나 호스트 계정이면 거절한다. 기본은 보여 주기만 하고, `--apply`는 계정 번호를 입력해야 닫는다. **소유자가 실행한다.** 에이전트는 실행하지 않는다(가드가 막는다. 테스트는 [lib/accountClose.js](lib/accountClose.js)와 스크립트를 임시 DB로 검사한다) |
| `npm run reset-for-launch` | 출시 직전 한 번, `.env`의 DB에서 테스트 예약·결제·게스트 계정을 지운다. 빌라 콘텐츠·요금·차단일·호스트 계정은 남긴다(PLAN P6-3, D1). 기본은 세기만 하고, `-- --apply`는 DB 호스트와 지울 예약 수를 입력해야 지운다. **소유자가 DB 백업 뒤 실행하고, 출시 뒤 지운다(#124).** 에이전트는 실행하지 않는다(가드가 `allow-remote-db`가 있어도 막는다. 테스트는 [lib/launchReset.js](lib/launchReset.js)와 스크립트를 임시 DB로 검사한다) |

테스트는 [tests/helpers/testEnv.js](tests/helpers/testEnv.js)가 파일마다 임시 PostgreSQL을 띄우고 마이그레이션을 적용한 뒤 실제 Express 앱을 붙인다. 결제사 호출은 꺼져 있다. 시간대는 발리(`Asia/Makassar`)로 고정된다. `db.js`를 쓰는 모듈(`server.js`, `db.js`, `routes/`·`services/`의 파일, `lib/jobs.js`, `lib/channelSync.js`, `lib/emailOutbox.js`, `lib/payments/checkout.js`, `lib/photoStorage/deletions.js`)은 테스트 파일 맨 위에서 import하지 않고 `startTestEnv()` 뒤에 `await import()`로 불러온다. 먼저 불러오면 `.env`의 DB로 연결이 만들어지므로 `db.js`가 시작을 거부한다(PLAN #79).

## 절대 규칙

- **`.env`의 데이터베이스에 접속하지 않는다.** 운영 DB일 수 있고, `server.js`는 부팅할 때 데이터를 쓰며(예약 완료 처리 등) `npm run migrate`는 스키마를 바꾼다. `npm run server`/`node server.js`/`npm run migrate` 대신 `npm run dev:local`(로컬 DB, 마이그레이션 자동 적용)과 `npm test`를 쓴다. `.env`는 읽지도 고치지도 않는다. 새 환경변수는 `.env.example`에 추가하고 사용자에게 알린다.
- 스키마 변경은 전진 전용이다. [sql/migrations/](sql/migrations/)에 다음 번호의 새 파일(`NNN_설명.sql`)로만 하고, 적용된 파일은 고치지 않는다(체크섬이 달라지면 서버가 부팅을 거부한다). `DROP TABLE/COLUMN`, `TRUNCATE`, `DELETE`와 `BEGIN/COMMIT`은 넣지 않는다(테스트가 막는다). 기존 예약·결제 행을 지우거나 의미를 바꾸는 변경은 사용자 승인 없이 하지 않는다. git 기록에 남은 옛 `sql/airbnb_like_schema.sql`은 `DROP TABLE`로 시작하니 되살려 실행하지 않는다.
- 실제 결제사(PayPal live, Xendit) 키로 결제·환불을 호출하는 코드를 테스트나 스크립트에서 실행하지 않는다.
- 위 규칙 일부는 [scripts/harness/guard.mjs](scripts/harness/guard.mjs) 훅이 차단한다. 차단되면 우회하지 말고 메시지가 안내하는 방법을 쓴다.

## 도메인 불변식

코드를 바꿀 때마다 이 목록이 여전히 참인지 확인한다. 깨질 수 있는 변경이면 테스트를 먼저 추가한다.

1. 한 빌라의 같은 밤에 활성 예약(`pending` 홀드 또는 `confirmed`)은 최대 하나. 앱 검사만으로는 부족하고 **DB 제약으로 보장**한다.
2. 숙박 구간은 `[체크인, 체크아웃)`. 체크아웃 날 다른 예약의 체크인이 가능하다.
3. 호스트가 차단한 날짜에는 예약이 생기지 않고, 예약이 있는 날짜는 차단되지 않는다.
4. 금액은 서버만 계산한다. 클라이언트가 보낸 금액은 무시한다. 화면에 보인 견적과 청구액은 같은 함수에서 나온다.
5. 예약의 금액과 취소 정책은 예약 시점 값으로 고정된다. 이후 가격·정책 변경이 기존 예약을 바꾸지 않는다.
6. 예약 확정은 결제사 웹훅(서명 검증됨)으로만 일어난다. 프론트의 "결제 성공"은 확정 근거가 아니다.
7. `refunded`류 상태는 결제사가 환불 성공을 확인한 뒤에만 기록한다. 환불 요청은 멱등하다.
8. 가격은 USD로 정하고 보여 준다. 예약에는 실제 청구 통화와 청구액을 고정해 둔다(PayPal은 USD 그대로, Xendit은 예약 시점 환율로 확정한 IDR과 그 환율). 환불은 청구 통화·청구액 기준으로 계산한다. 금액은 통화별 최소 단위 정수로 다룬다.
9. 날짜는 `YYYY-MM-DD` 문자열로 다룬다. 로컬 `Date`를 만들어 `toISOString()`으로 날짜를 뽑지 않는다. "오늘"은 빌라 시간대(Asia/Makassar) 기준이다.
10. 게스트는 자기 예약만, 호스트는 관리 화면에서만 타인 정보를 본다. 공개 API(캘린더 등)에 예약자 정보가 나가지 않는다.

## 코드 규약

- ES 모듈, 2칸 들여쓰기, 큰따옴표(기존 파일 스타일).
- 계산 로직(요금, 취소 정책, 날짜)은 DB·HTTP와 분리된 순수 함수로 `lib/`에 두고 단위 테스트한다.
- 외부 서비스(결제, 메일, 저장소)는 어댑터 뒤에 두고 테스트용 가짜 구현을 함께 만든다.
- 새 엔드포인트는 입력 검증, 권한 검사, 테스트(정상 + 권한 거부 + 잘못된 입력)를 갖춘다.
- 사용자에게 보이는 문구는 영어(게스트 대상). 문서·커밋 메시지는 한국어 가능.
