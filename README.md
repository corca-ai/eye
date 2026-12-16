# Eye for Cloudflare Workers

서비스 소유의 Cloudflare 인프라에서 동작하는 지속형 MAB 및 실험 집계 라이브러리다. 서비스가 실제 노출과 goal 발생·가치를 전달하며, 모든 실험은 같은 Eye 설치의 goal value를 학습한다. uid 우선 선택과 로그인 이력 귀속, 시간 감쇠 학습, 음수 골, 실험·arm 추가·중지·삭제를 지원한다.

서버 요청 래퍼와 CSR 브라우저 SDK, 관리·분석 API를 제공한다. 서비스가 실제 표시·업무 사건과 UI를 연결하면 Eye가 배정·수집·학습을 처리한다. 배정은 로컬 정책을 사용하고 학습은 노출·귀속·골을 증분 처리한다. SQLite에는 학습에 필요한 상태와 집계를 보관하고, 표본은 마감 시 집계에 반영한 뒤 지운다. 검증 범위는 [구현 상태](docs/IMPLEMENTATION.md), 비용 측정은 [최신 로컬 비교](docs/INCREMENTAL-COST.md)를 참고한다.

## 연동하기

[연동 가이드](docs/INTEGRATION.md)를 순서대로 따라가면 설치 → 골·실험 등록 → 세션 연결 → 실제 노출·골 수집 → 결과 조회까지 진행할 수 있다. 아직 npm에 게시하지 않았으므로 저장소에서 tarball을 만들어 설치한다.

| 하려는 일 | 시작점 | 문서 |
| --- | --- | --- |
| 처음 설치하고 골·실험 등록 | `createEye` | [연동 가이드](docs/INTEGRATION.md) |
| 서버 페이지 선택·노출·업무 사건 | 요청마다 `createEyeRequest` | [서비스 코드 구성](docs/APPLICATION-INTEGRATION.md) · [호스트 예제](examples/host.ts) |
| CSR·SPA의 실제 표시 연결 | 브라우저 `createEyeBrowser` + 서버 `createEyeBrowserServer` | [브라우저 연동](docs/CSR.md) |
| 관리·분석·명시적 배정 준비 | `createEye` | [API 레퍼런스](docs/api/client.md) · [분석 해석](docs/ANALYTICS.md) |
| 타입·기본값·제약 확인 | 각 타입의 임포트 경로와 JSDoc | [타입 레퍼런스](docs/api/types.md) |
| 세션·캐시·미참여 처리 | 서명 토큰과 `DecisionCache` | [빠른 배정](docs/FAST-DECISIONS.md) |
| 설계·비용·검증 확인 | 현재 구현과 과거 기록 구분 | [전체 문서 안내](docs/README.md) |

브라우저 클라이언트는 `@eye/workers/browser`, 서버 SDK는 `@eye/workers`에서 가져온다. `@eye/workers/worker`는 설치 템플릿의 Worker 배포 진입점이다.

선택과 실제 노출은 별개다. 요청 래퍼·브라우저에서 준비가 안 됐으면 명시적 `defaultArm`의 유효한 default 배정이나 미참여 `fallback`을 사용한다. 기본 구현·데이터는 서비스가 소유한다. 선택한 화면을 실제 제공한 뒤 `expose()`를 호출한다. 외부 사건은 발생 후 15초 이내 SDK와 수집 서버에 제출해야 한다. Queue 이후 재시도는 최초 서버 수신 시각을 유지한다. 서버 수집은 `waitUntil()`에서 전송하며 로컬 `accepted`가 저장·학습 완료를 뜻하지 않는다. [신원·세션 연결](docs/INTEGRATION.md#3-ciduid와-서버-세션-연결)을 먼저 확인한다.

문구 등은 [데이터 arm](docs/DATA-ARMS.md)으로 코드 재배포 없이 추가·정지할 수 있다.

## 개발과 문서 갱신

Node.js 22 이상에서 실행한다.

```sh
npm ci
npm run check
npm run check:package
```

`check`는 타입·테스트·빌드와 생성 문서의 최신성을 확인한다. `check:package`는 외부 소비자 타입, 패키지 문서 링크, 설치 설정과 Worker 번들 dry-run을 검증한다. 실제 리소스는 배포하지 않는다. 바인딩 변경 시 `npm run types`로 타입을 갱신한다.

API 설명은 TypeScript 소스의 JSDoc에 작성하고 `npm run build && npm run docs:api`로 생성한다. 새 체크아웃에서는 예제의 패키지 자체 참조를 해석할 `dist`가 먼저 필요하다. 생성 문서를 직접 수정하지 않는다. `npm run docs:check`는 공개 export·클라이언트 메서드의 설명 누락과 생성 문서의 최신성을 검사한다. 문서 생성은 안정된 컴파일러 API를 제공하는 별칭 의존성 `typescript-docs`(6.x)를 사용하며, 제품 빌드와 타입 검사는 기존 TypeScript 7을 유지한다.

## 라이선스

[MIT](LICENSE) © 2026 Corca, Inc.

페이지·부분 요소·클라이언트 함수·API를 지연 없이 선택하고 default arm도 실제 참여로 기록하려면
[빠른 실험 적용](docs/LOW-LATENCY.md)을 따른다. 기존 fallback 호출은 계속 미참여다.

## Behaviour metrics and offline analysis

Deploy the matching template (including the METRICS SQLite binding) before connecting a host.
The private Worker implements the `MetricsService` contract from `@eye/workers/metrics`.
Keep this binding behind staff authorization. Never accept the RPC input directly from a browser.

- `createMetricBuffer(send)` combines allowlisted counter increments for up to 30 seconds or 32 keys. Flush on hide and stop at identity changes. The host checks consent and supplies unit, subject and dimensions. Never pass content or identifying strings as dimensions.
- `observe({id,events})` takes at most 100 observations. A retry must reuse the batch ID within two minutes. The subject is hashed with an installation-specific salt. The server clock defines UTC receipt hours. The optional amount is per occurrence, and histogram bins use floor(log2(1+abs(amount))), capped at 15. Delivery is best effort. The separate MAB queue projects accepted compatible goals and exposures only. Its admission budget is 10,000 events and 10 MB/minute, with 20% reserved for packets without exposures. A full budget rejects collection without changing selection probabilities.
- The series cap is 204,000 hourly cells (60 days), with 20,000 admitted observations per minute. Only queue projections may use the final 60,000 cells and 4,000 minute slots. Use `discovery: true` for uncontrolled labels on a fixed signal. Per installation the first eight distinct dimensions per processing hour survive, with subsequent unseen values grouped into `other`. This favors early arrivals and is not a popularity ranking. Discovery rows never populate feature samples. Use `start: true` for acquisition observations, with explicit `source: "unknown"` if unavailable. Reserve `other` for discovery overflow. A separate `source` code fills an empty sample label once, independently of signal delivery order. `metricStatus()` reports retained series, admitted event items and series-cap exclusions. Rate rejections are counted once per overloaded minute (a lower bound). Pre-ingestion losses and duplicates are excluded. Callers must handle a false admission result.
- Set `start` for eligibility. A bottom-512 sample per unit and epoch week records binned weeks of activity, at most 64 counters per sampled unit and 20,000 active rows total. The first eligible interval is partial. New eligible units are not sampled when the global cap is reached. The observed population estimate applies only to admitted candidates. Treat the result as exploratory. Feature records expire eight weeks from the cohort boundary. Do not use stable high-cardinality identifiers for dimensions.
- `configureFrequency` replaces up to 16 calendar-day rules. Changes reset the affected day samples. `frequencyReport` supplies the observed distinct count or bottom-k estimate, sample size and warmup. Fixed UTC offsets only. Configure before collecting. Missing input is not corrected by the estimator.
- `measure` imports up to 24 completed UTC hour measurements per request. Retries are idempotent, newer revisions replace the full hour. List levels explicitly. The latest level and summed flows form each UTC day. Missing cells remain missing. Hours expire together at the UTC day boundary after 60 days, daily summaries after 1,096 days. Only enable these periods under the host's retention policy.
- Call `metricExport(null,0)` then use the returned snapshot and next cursor until null. Pages hold up to 1,024 rows within a 1 MiB estimated data budget, plus frequency metadata. One 10-minute snapshot per installation. Concurrent changes and retention cleanup preserve old aggregate rows for the active snapshot. Restart after expiry, replacement or more than 4,096 distinct changes. `reportPage(0,0)` separately pages live experiment aggregates with its own continuation and no cross-store atomicity. Identifying runtime receipts, raw subjects, salts and queue contents are excluded. Restrict access to the resulting files.

Run `eye export snapshot.ndjson --out ./analysis` with uv installed. Alternatively specify the trusted HTTPS staff endpoint and set EYE_COOKIE in the process environment. Supply one ExportPage per line. Use a new destination. The CLI writes compressed Parquet tables and a schema and SHA-256 manifest, computes weighted sums, counts and means at 1/7/28-day half-lives locally, and refuses incomplete streams.

Only explicit eligibility observations should set `start`. Projected goals update existing subject samples and frequency statistics without recruiting subjects on every repeat. Default assignments use the `default_count` signal with the authority revision. Policy exposures retain the `exposure` signal with probability as value. The experiment and arm fields escape percent and colon as %25 and %3A. A mixed learning packet rejected under exposure saturation still attempts its identity and goal subset in order before reporting an admission error. Keep the original event IDs on retries.
