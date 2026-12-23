# 배포와 운영 (Render + Neon)

소유자가 직접 하는 배포 절차다. 결정: 호스팅은 Render, 지역은 싱가포르. DB는 Neon(싱가포르)이다(PLAN D16). 설정 파일은 [render.yaml](../render.yaml)이다.

## 구성

| 서비스 | 무엇 | 요금제 |
|---|---|---|
| `sentilow-api` | API 서버(`node server.js`) | Render Web Service, 싱가포르, `0.5c-512mb`(유료) |
| `sentilow-web` | 사이트(`npm run build`로 만든 파일) | Render Static Site(무료, CDN) |
| DB | PostgreSQL | Neon, 싱가포르 |

API 서버 설정:
- **항상 켜져 있어야 한다.** 서버 안에서 15분마다 홀드 만료, 메일 발송, PayPal 결제 재확인이 돈다([lib/jobs.js](../lib/jobs.js)). 무료 요금제는 잠들어서 이 작업이 멈춘다.
- **서버는 1대만 둔다.** 2대로 늘리면 같은 작업이 두 번 돈다.

`main`에 머지하면 GitHub Actions의 `verify`가 통과한 뒤에만 두 서비스가 새로 배포된다(`autoDeployTrigger: checksPass`). Node 버전은 [.node-version](../.node-version)(24)이 정한다.

## 처음 배포

순서대로 한다.

### 1. DB 준비 (로컬 터미널)

`.env`의 `DATABASE_URL`이 운영 DB(Neon `main` 브랜치)를 가리키는지 확인한 뒤 실행한다. 출시 전까지는 `.env`가 운영 DB를 가리킨다(D1). 출시 뒤에는 아래 "로컬 `.env`와 운영 DB"를 따른다.

1. **백업**: Neon 콘솔 → Branches → `main`에서 새 브랜치를 만든다(예: `backup-2026-12-22`). 지금 상태가 그대로 남는다.
2. **마이그레이션 조회**: `npm run migrate -- --status`
3. **마이그레이션 적용**: `npm run migrate`. 서버는 적용 안 된 마이그레이션이 있으면 시작하지 않는다.
   - 028이 남아 있다면, 적용 전에 Neon SQL Editor에서 대소문자만 다른 중복 이메일이 없는지 본다: `SELECT lower(email), array_agg(id ORDER BY id) FROM users GROUP BY lower(email) HAVING COUNT(*) > 1;` 결과가 있으면 028이 아무것도 바꾸지 않고 멈춘다. 그때 알려 주면 합칠 방법을 정한다.

### 2. Render에 서비스 만들기

1. Render 가입 → GitHub 계정 연결(저장소 `bomimee/airbnb` 접근 허용).
2. **New → Blueprint** → 저장소 선택 → 브랜치 `main`. `render.yaml`을 읽어 두 서비스를 보여 준다.
3. 값을 넣으라는 칸이 나온다(아래 표). 아직 모르는 주소는 Render가 줄 기본 주소로 넣는다:
   - API: `https://sentilow-api.onrender.com`
   - 사이트: `https://sentilow-web.onrender.com`

   이름이 이미 쓰이고 있으면 Render가 뒤에 글자를 붙인다. 만든 뒤 실제 주소를 확인하고 다르면 고친다.
4. **Apply**를 누르면 빌드와 배포가 시작된다.
   - API는 서버가 시작해 `/api/health`가 ok를 돌려줘야 배포가 끝난다. 서버는 시작하기 전에 DB에 접속해 마이그레이션이 모두 적용됐는지 확인한다.
   - 실패하면 Logs 탭에 이유가 나온다. 흔한 원인은 마이그레이션 미적용과 빠진 환경변수다.

### 3. 환경변수

**API (`sentilow-api`)**

| 이름 | 넣을 값 |
|---|---|
| `DATABASE_URL` | Neon `main` 브랜치의 연결 문자열. Neon 콘솔 → Connect에서 pooled(호스트에 `-pooler`) 연결을 고른다. `?sslmode=require` 포함 |
| `JWT_SECRET` | 비워 둔다. Render가 무작위 값을 만든다 |
| `FRONTEND_ORIGIN` | 사이트 주소. 예: `https://sentilow-web.onrender.com` |
| `CORS_ORIGIN` | 사이트 주소들, 쉼표로 구분. 처음에는 `FRONTEND_ORIGIN`과 같다. 도메인을 붙이면 `https://도메인,https://www.도메인` |
| `TRUST_PROXY` | 처음에는 `1`. 비워 두면 서버가 시작하지 않는다. **배포 뒤 맞는지 확인하기 전에는 다른 채널(Airbnb 등)에 내보내기 달력 주소를 연결하지 않고, PayPal을 `live`로 바꾸지 않는다.** 틀리면 주소별 요청 수 제한이 모든 사람에게 한꺼번에 걸린다: 누군가 시간당 120번 잘못된 달력 요청을 보내면 채널이 달력을 받지 못해 예전 가용일로 중복 예약을 받을 수 있고, 로그인도 모두 막힐 수 있다. 반대로 값이 크면 제한을 우회할 수 있다. 확인 방법은 아래 "배포 뒤 확인" 5번 |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google Cloud 콘솔의 OAuth 클라이언트 |
| `GOOGLE_REDIRECT_URI` | `https://<API 주소>/auth/google/callback`. 같은 주소를 Google Cloud 콘솔 → 사용자 인증 정보 → 승인된 리디렉션 URI에도 추가한다 |
| `PAYPAL_ENV` | 처음 확인은 `sandbox`, 출시 때 `live` |
| `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET` | developer.paypal.com의 앱(sandbox 앱 또는 live 앱) |
| `PAYPAL_WEBHOOK_ID` | 같은 앱의 Webhooks에 URL `https://<API 주소>/api/webhooks/paypal`로 웹훅을 만들고 그 ID를 넣는다. 이벤트는 11개를 고른다: `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.PENDING`, `PAYMENT.CAPTURE.DECLINED`, `PAYMENT.CAPTURE.DENIED`, `PAYMENT.CAPTURE.REFUNDED`, `PAYMENT.CAPTURE.REVERSED`, `PAYMENT.REFUND.PENDING`, `PAYMENT.REFUND.FAILED`, `CUSTOMER.DISPUTE.CREATED`, `CUSTOMER.DISPUTE.UPDATED`, `CUSTOMER.DISPUTE.RESOLVED`(분쟁은 호스트 화면의 "PayPal에서 확인할 일"에 뜬다). `live`에서는 필수다. 없으면 결제가 꺼진다 |
| `MAIL_PROVIDER` | 미리 `resend`로 들어가 있다 |
| `RESEND_API_KEY` | Resend의 API 키 |
| `MAIL_FROM` | 예: `Sentilow <bookings@도메인>`. Resend에서 확인을 마친 도메인이어야 한다 |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Cloudinary 콘솔 → Settings → API Keys |
| `CLOUDINARY_FOLDER` | 미리 `sentilow`로 들어가 있다. `move-photos`를 실행할 때 `.env`에 쓴 값과 같아야 한다. 다르면 옮긴 사진을 지우지 못한다 |
| `ANTHROPIC_API_KEY` | 선택. 비워 두면 가격 비교 요약 버튼이 꺼진다 |
| `NODE_ENV` | 미리 `production`으로 들어가 있다. 요청 로그를 켠다 |

`PORT`는 넣지 않는다. Render가 정한다.

**사이트 (`sentilow-web`)**

| 이름 | 넣을 값 |
|---|---|
| `VITE_API_BASE_URL` | API 주소. 예: `https://sentilow-api.onrender.com`. 빌드할 때 사이트에 들어가므로, 바꾸면 사이트를 다시 배포해야 한다(Render가 저장할 때 묻는다) |

환경변수를 바꾸면 Render가 그 서비스를 다시 시작하거나 다시 배포한다.

### 4. 배포 뒤 확인

1. `https://<API 주소>/api/health`와 `https://<API 주소>/api/health/db` → 둘 다 `{"status":"ok"}`
2. 사이트를 열고 빌라 페이지에서 새로고침한다. 404가 아니어야 한다.
3. 호스트 계정으로 로그인한다. 계정이 없으면 로컬 터미널에서 `npm run create-host`로 만든다.
4. `PAYPAL_ENV=sandbox` 상태에서 sandbox 계정으로 예약 → 결제 → 취소(환불)를 한 번 해 본다. 확정 메일이 오는지 본다.
5. **`TRUST_PROXY` 확인**: 호스트 계정으로 관리 화면(대시보드)을 열면 아래쪽에 "방문자 주소 설정 확인"이 있다. 화면을 열 때마다 브라우저가 요청 두 번으로 잰다. 하나는 평소대로, 하나는 가짜 주소를 적어서 보낸다.
   - 빨간 경고가 나오면 경고가 알려 주는 값으로 `sentilow-api`의 `TRUST_PROXY`를 바꾼다. 서버가 다시 시작되면 화면을 새로 연다.
   - "맞습니다"가 나오면 거기 적힌 "서버가 본 내 주소"가 인터넷에서 "내 IP 주소"를 검색한 결과와 같은지 한 번 본다.
   - 이 확인이 끝나기 전에는 채널 달력을 연결하지 않고 PayPal을 `live`로 바꾸지 않는다.
6. 출시 직전: 아래 "출시 전 초기화"로 테스트 예약·결제·게스트 계정을 지운다. sandbox로 만든 예약이 남아 있으면 달력의 밤을 막고 내보내기 달력에도 나간다. 그다음 PayPal을 `live` 키와 웹훅 ID로 바꾼다.

## 출시 전 초기화 (한 번)

출시 직전에 한 번 한다. 개발과 수동 테스트로 생긴 데이터를 지우고, 호스트가 만든 것은 남긴다([lib/launchReset.js](../lib/launchReset.js)).

- **남는 것**: 빌라 정보와 사진, 요금·시즌·날짜별 가격, 차단일, 채널 달력 설정과 내보내기 주소, 메일 문구, 저장 답변, 비슷한 숙소 메모, 호스트·관리자 계정. 사진은 Cloudinary에서도 그대로다.
- **지우는 것**: 모든 예약과 그 결제·환불·메시지·상태 기록·게스트 정보·링크·메일, 게스트 계정과 그 리뷰·로그인 코드·링크, 요청 수 기록.

순서(로컬의 PowerShell이나 Windows Terminal에서, 운영 DB를 가리킨 채. Git Bash 창에서는 `--apply`가 입력을 받지 못해 거부된다):

1. Render에서 `sentilow-api`를 잠시 멈춘다(Settings → Suspend). 초기화하는 동안 예약이 생기지 않게 하려는 것이다. 멈추지 않았으면 초기화가 "another connection is writing"으로 실패한다(아무것도 지우지 않는다).
2. Neon에서 백업 브랜치를 만든다(예: `before-launch-reset`).
3. `npm run reset-for-launch`: 미리보기다. 아무것도 바꾸지 않는다.
   - 첫 줄에 DB 이름과 호스트, 그리고 `DATABASE_URL`을 어디서 읽었는지(`your shell` 또는 `.env`)가 나온다. 운영 DB가 맞는지 본다. 백업 브랜치를 확인하느라 같은 창에 `$env:DATABASE_URL`을 바꿔 두었다면 그쪽이 지워진다.
   - 빌라 id, 테이블마다 지울 행 수와 남길 행 수가 나온다.
   - 남는 계정 목록이 나온다. **목록의 모든 계정이 소유자 본인 것이어야 한다.** 남는 호스트·관리자 계정은 출시 뒤 실제 게스트의 이름·연락처·메시지를 보고, 새 예약 알림 메일도 받는다.
     - 본인 것이 아닌 계정(개발 중 만든 테스트 호스트 등)은 Neon SQL Editor에서 게스트로 바꾼 뒤 미리보기를 다시 본다. 그러면 초기화가 그 계정을 지운다: `UPDATE users SET role = 'guest' WHERE email = '<주소>';`
     - 호스트 계정이 하나도 없으면 초기화 뒤 `npm run create-host`로 만든다.
   - "tables the reset does not know"가 나오면 예전 스키마의 테이블이 남아 있는 것이다. 초기화는 실행을 거부한다. 그 테이블을 어떻게 할지 정해야 하니 개발 쪽에 알린다.
4. `npm run reset-for-launch -- --apply`: DB 호스트 이름과, 미리보기에 나온 지울 예약 수를 차례로 입력해야 지운다.
   - 한 트랜잭션이라 중간에 실패하면 아무것도 바뀌지 않는다.
   - 지우는 동안 남길 테이블의 행 수가 바뀌거나(예전 스키마의 연쇄 삭제 등), 미리보기 뒤에 예약·게스트 수가 달라졌으면 스스로 멈추고 되돌린다.
5. `.claude/allow-remote-db` 파일이 있으면 지운다.
6. 호스트 화면에서 시즌 요금, 날짜별 가격, 차단일을 날짜별로 확인한다. P1-1 이전 화면에서 입력한 것은 하루 앞당겨 저장됐을 수 있다(#32). 다르면 다시 입력한다. 스크립트로 일괄 보정하지 않는다.
   - 채널 달력 목록도 본다. 테스트용으로 연결한 달력은 지운다. 그 달력에서 가져온 차단일이 남아 밤을 막는다.
   - 테스트 중에 내보내기 달력 주소를 어딘가(채널 등)에 붙였다면 주소를 새로 만든다. 그대로 두면 옛 주소로 계속 읽힌다.
7. PayPal을 `live` 키와 웹훅 ID로 바꾸고, `sentilow-api`를 다시 켠다(Resume).
8. 출시 뒤에는 `.env`를 dev 브랜치로 바꾼다(아래 "로컬 `.env`와 운영 DB").

## 이후 배포

1. 변경은 PR로 올라오고, CI(`verify`)가 통과해야 머지할 수 있다(`main` 보호).
2. 머지하면 CI가 `main`에서 다시 돈 뒤 Render가 자동으로 배포한다.
3. **마이그레이션이 들어 있는 PR**은 머지하기 전에 로컬에서 운영 DB에 `npm run migrate`로 먼저 적용한다(아래 "로컬 `.env`와 운영 DB").
   - 마이그레이션은 이전 버전 코드와도 함께 돌 수 있게 추가형으로만 쓴다.
   - 머지를 먼저 하면 새 버전이 시작을 거부한다. 이전 버전이 계속 서비스하므로 사이트는 멈추지 않는다. 적용한 뒤 Render에서 **Manual Deploy → Deploy latest commit**을 누른다.

## 로컬 `.env`와 운영 DB

- 출시 전에는 `.env`가 운영 DB를 가리킨다(D1). **출시 뒤에는 `.env`를 Neon의 dev 브랜치 연결 문자열로 바꾼다.**
- 운영 DB에 하는 명령(마이그레이션, `create-host`, `move-photos`, 출시 전 초기화)은 그 터미널에만 운영 연결 문자열을 넣고 실행한다. 이 값은 `.env`보다 우선하고, 터미널을 닫으면 사라진다:
  ```powershell
  $env:DATABASE_URL = "<운영 연결 문자열>"
  npm run migrate -- --status
  ```
- **운영 DB로 로컬 서버(`npm run server`)를 띄우지 않는다.** Render의 서버와 함께 정기 작업과 환불 재전송이 두 번 돈다. 그리고 `.env`의 sandbox PayPal 키로 실제 환불을 보내 실패로 기록될 수 있다.

## 게스트 계정 닫기 (요청이 왔을 때)

개인정보 처리방침은 "To close it, write to us"라고 적었다. 게스트가 계정을 닫아 달라고 하면:

1. 요청한 사람이 그 주소의 주인인지 확인한다(그 주소로 온 메일에 답하는 식으로).
2. 운영 연결 문자열을 넣은 터미널에서(위 "로컬 `.env`와 운영 DB") 먼저 보기만 한다:
   ```powershell
   npm run close-account -- --email guest@example.com
   ```
   계정 번호, 이름, 로그인 방법, 남길 예약 수가 나온다. 다가올 숙박, PayPal이 처리 중인 결제, 끝나지 않은 환불이 있으면 이유를 말하고 닫지 않는다. 숙박이 끝나거나 게스트가 취소한 뒤 다시 한다.
3. 닫는다. 계정 번호를 입력해야 닫힌다(PowerShell이나 Windows Terminal에서):
   ```powershell
   npm run close-account -- --email guest@example.com --apply
   ```
4. 게스트에게 닫았다고 알린다. 같은 주소로 나중에 새 계정을 만들 수 있다(예전 예약과는 이어지지 않는다).

닫은 계정은 되돌릴 수 없다.
- 바뀌는 것: 이름은 "Former guest"(후기에 보이는 이름도), 주소는 `closed-<번호>@closed.invalid`가 된다. 비밀번호, Google 연결, 열린 로그인 링크는 지워지고 모든 로그인이 끊긴다. 그 주소로 보낼 메일은 보내지 않는다.
- 남는 것: 예약·결제·환불·메시지, 후기 본문, 예약에 적은 투숙객 정보(대표 투숙객 이름, 전화, 국적, 도착 시간, 요청). 개인정보 처리방침이 이것들을 예약 기록으로 적었기 때문이다. 투숙객 정보까지 지울지는 PLAN #157에서 정한다.
- 세금·회계 기록에 게스트 이름이 필요하면 닫기 전에 호스트 화면에서 그 예약을 기록해 둔다.

## 되돌리기

- **코드**: Render → 서비스 → Events에서 이전 배포를 골라 **Rollback**한다. 롤백 뒤 자동 배포가 꺼졌는지 Settings에서 확인하고, 고친 코드가 머지되면 다시 켠다.
- **DB**: 마이그레이션은 되돌리지 않는다(전진 전용). 데이터가 잘못되었으면 Neon의 복원을 쓴다(아래).

## 백업과 복구 (Neon)

- **자동**: Neon은 정해진 기간 동안 모든 변경 기록을 보관한다. 보관 기간은 요금제마다 다르므로 콘솔 → Settings에서 확인한다. 그 기간 안의 아무 시점으로 되돌릴 수 있다.
- **위험한 작업 전**: 운영 DB를 바꾸는 작업(마이그레이션, `move-photos -- --apply`, `reset-for-launch -- --apply`) 전에는 `main`에서 백업 브랜치를 만든다. 브랜치를 만드는 데는 몇 초면 된다.
- **복구 방법**: 두 가지가 있다.
  - Neon 콘솔 → Branches → `main` → **Restore**로 특정 시점이나 백업 브랜치의 상태로 되돌린다.
  - 데이터 일부만 필요하면 그 시점으로 새 브랜치를 만들어 조회한 뒤 필요한 행만 옮긴다.
- **복구 뒤 확인**: 마이그레이션 상태를 다시 본다(`npm run migrate -- --status`). 복원한 시점이 마이그레이션 전이면 다시 적용해야 서버가 시작한다.

## 로그와 문제 찾기

- **보는 곳**: Render → `sentilow-api` → Logs.
- **요청 로그**: 요청마다 JSON 한 줄이 남는다.
  - 예: `{"time":…,"level":"info","event":"request","requestId":…,"method":"GET","route":"/api/bookings/:id","status":200,"ms":12}`
  - 주소에 들어 있는 값(토큰 등)이나 게스트 정보는 남기지 않는다.
  - 성공한 `/api/health` 요청은 남기지 않는다.
- **오류 찾기**:
  - 서버 오류는 `"event":"unhandled-error"` 줄로 남는다. 같은 `requestId`로 검색하면 그 요청의 요청 줄(어느 경로, 몇 ms)이 나온다.
  - 각 경로가 스스로 잡은 오류는 예전처럼 `Failed to ...` 줄로 id 없이 남는다. 이 줄에는 DB 오류의 상세(행 값)가 들어갈 수 있으니 로그에는 개인정보가 있다고 보고 다룬다.
- **DB 연결**:
  - DB 연결이 끊기면 `[db] lost a database connection` 줄이 남는다. 서버는 계속 돌고 다음 요청에서 새로 연결한다.
  - DB가 응답하지 않으면 `/api/health/db`가 503을 주고 `"event":"health"` 줄이 남는다(이 주소를 누가 열었을 때). Render의 확인(`/api/health`)은 DB를 보지 않으므로 DB 때문에 서버를 다시 시작하지 않는다. 다시 시작해도 DB가 돌아오지는 않는다.
  - `/api/health/db`를 외부 감시 서비스로 자주 부르면 Neon이 잠들지 않는다. 감시를 붙인다면 간격을 길게(예: 15분) 둔다.
