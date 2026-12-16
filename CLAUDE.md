# 소셜팩토리 건대 — 작업 안내 (Claude용)

소셜팩토리 건대(모임·세미나 공간) 홈페이지, 관리자 화면, 예약·결제·주차·알림 기능을 담은 저장소입니다.
자세한 운영 설명은 `README.md`에 있습니다. 이 파일은 작업할 때 지켜야 할 핵심만 적습니다.

## 소통
- 사용자는 개발자가 아닙니다. 한국어로, 쉬운 말로 설명합니다.
- 결과를 말할 때는 "무엇이 바뀌었고, 고객·운영에 어떤 영향이 있는지"를 먼저 말합니다.

## 꼭 승인받을 것 (사용자에게 매번 물어봄)
- **`main` 병합 = 운영 사이트 자동 배포**(Cloudflare Pages). PR 병합은 사용자가 승인한 뒤에만 합니다.
- 실제 카드 결제·취소, 토스프론트 단말기·매장 설정 변경, 실제 고객에게 가는 알림톡·문자 발송.
- 운영 D1 데이터베이스를 바꾸는 작업(표 변경, 데이터 수정·삭제), Cloudflare 비밀값 변경.
- 기존 홈페이지·관리자·예약·회원·결제 기능을 망가뜨리지 않는 것이 최우선입니다.

## 구조
- 정적 페이지: 저장소 맨 위의 `*.html`, `css/`, `js/`, `images/`, `video/`, `rooms/`, `for/`, `magazine/`
- 서버 API: `functions/` (Cloudflare Pages Functions + D1). 공통 코드는 `functions/_lib/`
- 설정의 중심: `js/site-config.js`(운영 정보·요금), `functions/_lib/products.js`(홈페이지 판매 상품), `functions/_lib/kiosk-products.js`(토스프론트 상품)
- 토스프론트 플러그인: `toss-front-plugin/` — 이 폴더 **안의 파일들**을 ZIP으로 묶어 토스 개발자센터에 올립니다.
- 별도 배포 Worker: `workers/notify-cron/`(알림 발송 깨우기), `workers/spacecloud-cloud/`(스페이스클라우드 동기화, 자체 `package.json`)
- 생성 스크립트: `scripts/` — `build-pages.mjs`(배포용 `.pages-dist/` 생성), `magazine.mjs`, `landing.mjs`, `seo.mjs`. 원본 글은 `content/`
- DB 표 정의: `schema.sql`과 `schema-upgrade-*.sql`

## 테스트
- Node 22.13 이상 필요(`node:sqlite` 사용). 루트에는 설치할 패키지가 없습니다. 클라우드 세션은 시작할 때 `scripts/claude-cloud-setup.sh`가 Node를 맞춥니다.
- 전체: `node --test tests/*.test.mjs` (약 20초). 외부 API는 모의 처리되어 실제 결제·발송이 일어나지 않습니다.
- 기능별 테스트 파일 이름은 README 각 절의 "검증" 줄에 있습니다.
- 코드를 바꾸면 관련 테스트를 추가·수정하고 전체 테스트를 통과시킨 뒤 보고합니다.

## 브랜치·PR
- `main`에서 바로 작업하지 않습니다. 작업용 브랜치를 만들고 PR로 올립니다.
- 커밋 메시지·PR 설명은 한국어로, 무엇이 바뀌었는지 사용자 눈높이로 씁니다.

## 어디서 작업하나 (클라우드 우선)
- **클라우드 세션(기본)**: 화면·문구·관리자 화면·API 코드 수정, 테스트, PR 만들기. GitHub `main`에서 시작하고 브랜치·PR로 끝냅니다. 맥이 꺼져 있어도 휴대폰에서 이어서 할 수 있습니다.
- **로컬(사용자의 맥)에서만**: 비밀값이 필요한 일 — 시험 서버·Worker 배포(`wrangler`), 운영·시험 D1 직접 조회, 토스프론트 단말기 시험, 플러그인 ZIP 만들기(`dist/`), 아마노 서버(`deploy/amano-server`) 작업.
- 클라우드 작업 중 위 일이 필요해지면, 거기서 멈추고 "로컬에서 할 일"로 사용자에게 정리해 알려 줍니다.
- `.claude/settings.json`이 배포·DB 실행·비밀값·`main` 병합 명령은 매번 확인을 묻도록 막아 둡니다.

## 비밀값
- 비밀값(관리자 키, API 키, PIN, 토큰)은 절대 커밋하지 않습니다. Cloudflare 환경 변수에만 둡니다.
- `dist/`, `output/`은 로컬 전용 폴더입니다(비밀값 파일 포함, `.gitignore`로 제외). 클라우드 세션에는 이 폴더가 없습니다.
- 실제 키가 필요한 시험(실결제, 단말기, 운영 계정 로그인)은 사용자의 맥에서 사용자와 함께 진행합니다.
