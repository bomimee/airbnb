# sql/migrations

스키마는 이 폴더의 파일로만 바뀐다(PLAN P1-2). 러너는 [lib/migrations.js](../../lib/migrations.js)다.

| 언제 | 무엇이 적용하나 |
|---|---|
| 테스트 | [tests/helpers/testEnv.js](../../tests/helpers/testEnv.js)가 임시 DB마다 적용 |
| 로컬 개발 | `npm run dev:local`이 `.test-tools/dev-db`에 적용 |
| 운영(`.env`의 DB) | 소유자가 새 코드를 띄우기 전에 `npm run migrate`. 확인만: `npm run migrate -- --status` |

서버(`server.js`)는 스키마를 바꾸지 않는다. 적용 안 된 파일이 있거나 적용된 파일이 바뀌었으면 부팅을 거부한다.

## 새 마이그레이션 쓰는 법

- 파일 이름: 다음 번호 `NNN_짧은_설명.sql`(소문자, 숫자, `_`). 예: `002_booking_overlap_guard.sql`.
- 파일 하나가 트랜잭션 하나로 실행된다. `BEGIN`/`COMMIT`을 넣지 않는다. 실패하면 그 파일 전체가 롤백되고 뒤 파일은 실행되지 않는다.
- 전진 전용: `DROP TABLE/COLUMN`, `TRUNCATE`, `DELETE`를 넣지 않는다(테스트가 막는다). 기존 예약·결제 행을 지우거나 의미를 바꾸는 변경은 소유자 승인이 먼저다. 상태 정리는 `UPDATE ... SET booking_status = 'cancelled'`처럼 행을 남긴다.
- 운영 DB에 적용하기 전에 기존 데이터가 새 제약을 깨는지 확인하는 쿼리를 파일 주석에 남긴다.
- 이전 버전 코드가 새 스키마에서 잠시 같이 돌 수 있게 추가형으로 쓴다(컬럼 추가는 NULL 허용이나 기본값과 함께).
- 제약 이름에 기대지 않는다. 예: `properties.villa_id`의 유니크 제약은 새 DB에서는 `properties_villa_id_key`, 예전 부팅 코드로 만든 DB에서는 그것과 `properties_villa_id_unique` 두 개다.
- 운영 서버가 쓰는 테이블을 오래 잠그지 않는다. 러너는 잠금을 5초까지만 기다리고 실패하면 롤백한다. 다시 실행하면 된다.

### 하위 호환이 아닌 파일

이전 버전 코드와 같이 돌 수 없는 파일은 여기에 적는다. 이런 파일을 적용하기 전에는 이전 버전 서버를 멈춘다. 서버는 DB가 코드보다 새로워도(코드가 모르는 마이그레이션이 적용돼 있어도) 경고 없이 부팅하므로 막아 주지 않는다.

- `002_block_ranges.sql`(P1-3): 차단일을 기간(`start_date`, `end_date`, NOT NULL)으로 바꾼다. 이전 코드의 차단 토글은 `block_date`만 넣으므로 500으로 실패한다. 이전 호스트 화면은 실패하면 로컬에서만 토글해 서버에 없는 차단을 보여 준다. 적용 후에는 새 코드를 띄우고, 열려 있던 호스트 화면은 새로고침한다.
- `015_first_night_cancellation.sql`, `016_first_night_known.sql`(P3-6): 015는 빌라 정책을 "7~13일 전은 첫날 요금 빼고 환불"로 바꾸는데, P3-1 코드는 그 구간을 "전액 환불"로 보여 주고 예약에 첫날 요금(`first_night_amount`)을 남기지 않는다. 그런 예약은 새 코드에서 취소·미리보기가 500이 된다. 016은 그런 예약이 생기지 못하게 막는 제약이라, 015만 적용된 DB에서 P3-1 서버가 만든 예약이 있으면 016이 실패한다(파일 주석의 쿼리로 찾는다). 두 파일은 P3-1 서버를 멈춘 상태에서 한 번에(`npm run migrate`) 적용하고 바로 새 코드를 띄운다. 적용 후 P3-1 서버가 남아 있으면 예약 생성이 500으로 실패한다.

### 037이 멈추면

`037_photo_addresses_only.sql`은 `property_photos`에 사진 파일(데이터 URL)이 남아 있으면 멈춘다. 운영 DB는 2026-12-29에 사진을 모두 옮기고 적용했으므로, 그 전의 백업을 복원한 DB에서만 생긴다. 메시지가 말하는 `npm run move-photos`는 지웠다(PLAN #187). 필요하면 커밋 `feeaa70`을 체크아웃해 쓴다.

## 적용된 파일은 고치지 않는다

러너는 파일마다 체크섬을 기록한다. 적용된 파일이 한 글자라도(주석 포함) 바뀌면 러너와 서버가 멈춘다. 줄바꿈(CRLF/LF)과 BOM 차이는 무시한다. 바꿀 것이 있으면 새 번호의 파일을 쓴다.

[tests/migrations.test.js](../../tests/migrations.test.js)의 `PINNED_CHECKSUMS`에 파일별 체크섬이 고정되어 있어서, 파일이 바뀌면 운영에 나가기 전에 `npm run verify`가 실패한다. 새 파일을 추가할 때 실패 메시지에 나온 값을 거기에 추가한다. 이미 고정된 값은 그 파일이 어떤 공유 DB(Neon)에도 적용된 적이 없을 때만 바꾼다.
