# Sentilow

발리 빌라의 직접 예약 사이트. 게스트가 날짜를 고르고 PayPal로 결제하면 예약이 확정되고, 호스트는 관리 화면에서 요금·달력·사진·메시지를 다룬다.

- 프론트: React 19 + Vite ([src/](src/))
- API: Express ([server.js](server.js)가 앱을 조립하고, 엔드포인트는 [routes/](routes/), 공용 처리는 [services/](services/), 계산 로직은 [lib/](lib/)), 쿼리는 [db.js](db.js)
- DB: PostgreSQL(운영은 Neon). 스키마는 [sql/migrations/](sql/migrations/)
- 외부 서비스: PayPal(결제·환불), Resend(메일), Cloudinary(사진), Google 로그인, Claude(가격 비교 요약)

작업 목록과 남은 결함은 [docs/PLAN.md](docs/PLAN.md), 작업 규칙은 [CLAUDE.md](CLAUDE.md)에 있다.

## 준비

- Node.js 20 이상(개발은 24에서 한다)
- `npm ci`

로컬 개발에는 `.env`가 없어도 된다. 로컬 명령은 임시 PostgreSQL을 직접 띄운다.

## 로컬에서 실행

```bash
npm run dev:local   # API (http://localhost:4000), 로컬 임베디드 DB, 마이그레이션 자동 적용
npm run dev         # 화면 (http://localhost:5173)
```

두 창에서 각각 띄운다. `dev:local`은 테스트용 호스트·게스트 계정을 만들고 시작할 때 출력한다. 결제·메일·사진 업로드 키는 모두 비운 채로 시작한다.

- `npm run dev:local:paypal`: `.env`의 PayPal **sandbox** 키로 결제를 켠다(`PAYPAL_ENV=sandbox`가 아니면 시작하지 않는다).
- `npm run dev:local -- --cloudinary`: `.env`의 Cloudinary 키로 사진 업로드를 켠다. 폴더는 `<CLOUDINARY_FOLDER>-dev`라 사이트 사진과 섞이지 않는다.

## 검사

```bash
npm run verify   # ESLint → 빌드 → API 테스트. 이게 통과해야 작업이 끝난 것
npm test         # 테스트만. 일부만: npm test -- --test-name-pattern="refund"
npm run lint     # ESLint만
npm run e2e      # 브라우저로 검색 → 예약 → 결제 → 조회 → 취소 한 줄기(아래)
```

테스트는 파일마다 임시 PostgreSQL을 띄우고 실제 Express 앱에 요청한다. 결제사·메일·Cloudinary는 가짜 구현을 쓰고, 시간대는 발리(`Asia/Makassar`)로 고정된다.

`npm run e2e`(Playwright)는 [e2e/booking.spec.js](e2e/booking.spec.js)를 돌린다. API는 매번 새로 만드는 로컬 DB(`.test-tools/e2e-db`)로 띄우고(`dev-local --e2e`, 포트 4100), 사이트는 빌드해 `vite preview`로 띄운다(5174). 켜 둔 `dev:local`·`dev`와 겹치지 않는다. 결제는 메모리 안의 가짜 PayPal이 받고, 브라우저가 받는 PayPal 스크립트도 가짜로 바꿔 아무것도 밖으로 나가지 않는다. 이 컴퓨터의 Chrome을 쓴다(없으면 `npx playwright install chromium` 뒤 `PLAYWRIGHT_CHANNEL=chromium`). 실패하면 스크린샷과 trace가 `.test-tools/e2e-results`에 남는다(`npx playwright show-trace <trace.zip 경로>`). `npm run verify`에는 들어 있지 않다. Windows에서 드물게 API가 "Postgres init script failed … CreateFileMapping"으로 뜨지 않으면 다시 실행한다([PLAN #135](docs/PLAN.md)).

GitHub Actions([.github/workflows/ci.yml](.github/workflows/ci.yml))가 pull request와 `main` 푸시마다 Linux, Node 24에서 `npm ci` → `npm run verify`를 돌리고, 따로 `e2e` 작업이 Chromium을 받아 `npm run e2e`를 돌린다. 비밀값은 쓰지 않는다. 테스트가 실패하면 TAP 출력(`last-test-run.tap`)과 E2E 리포트를 실행 기록의 artifact로 남긴다.

## 설정(환경변수)

목록과 설명은 [.env.example](.env.example)에 있다. 운영에 필요한 것:

| 이름 | 용도 |
|---|---|
| `DATABASE_URL` | PostgreSQL 연결 문자열 |
| `JWT_SECRET` | 로그인 토큰 서명 |
| `FRONTEND_ORIGIN`, `CORS_ORIGIN`, `VITE_API_BASE_URL` | 사이트 주소와 API 주소 |
| `TRUST_PROXY` | 프록시·CDN 뒤에서 게스트 주소를 읽는 방법(https 배포에서 필수) |
| `PAYPAL_ENV`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID` | 결제(사이트의 PayPal client id는 서버가 준다) |
| `MAIL_PROVIDER`, `RESEND_API_KEY`, `MAIL_FROM` | 메일 |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `CLOUDINARY_FOLDER` | 사진 저장소 |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | Google 로그인 |
| `ANTHROPIC_API_KEY` | 가격 비교 요약(선택) |
| `NODE_ENV` | 운영에서 `production`: 요청마다 JSON 로그 한 줄 |

설정이 빠진 기능은 꺼진 채로 동작한다(예: 결제 키가 없으면 결제 대신 안내가 나오고, 사진 저장소가 없으면 업로드를 받지 않는다).

## 운영 DB와 배포

아래 명령은 `.env`의 DB(운영일 수 있다)에 접속하므로 **소유자가 직접** 실행한다.

```bash
npm run migrate -- --status   # 적용 안 된 마이그레이션 조회(바꾸지 않음)
npm run migrate               # 마이그레이션 적용. 새 코드를 배포하기 전에 한다
npm run create-host -- --email ... --name "..."   # 호스트 계정 만들기
npm run move-photos           # DB에 남은 사진을 Cloudinary로 옮길 수 있는지 세기(-- --apply로 옮김)
npm run reset-for-launch      # 출시 직전 한 번: 지울 테스트 데이터 세기(-- --apply로 지움, docs/DEPLOY.md)
```

운영 서버는 Render가 돌린다([docs/DEPLOY.md](docs/DEPLOY.md)). 운영 DB를 가리키는 `.env`로 로컬 서버(`npm run server`)를 띄우지 않는다. 정기 작업과 환불 재전송이 Render의 서버와 두 번 돌고, `.env`의 sandbox PayPal 키로 실제 환불을 보내 실패로 남을 수 있다.

서버는 적용 안 된 마이그레이션이 있으면 부팅하지 않는다. 마이그레이션은 전진 전용이다. 적용된 파일은 고치지 않고 다음 번호의 새 파일로만 바꾼다. Render에 배포하는 절차, 환경변수에 넣을 값, 되돌리기와 백업은 [docs/DEPLOY.md](docs/DEPLOY.md)에 있다.
