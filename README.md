# ksic-search

한국표준산업분류(KSIC) 11차 코드 검색 웹앱.
제조 물품·업종명을 입력하면 알맞은 산업분류코드(세세분류 5자리)와 비슷한 항목을 함께 보여준다.

- 데이터 출처
  - 통계청 통계분류포털(kssc.kostat.go.kr): 분류 계층 트리 2,038개 항목, 색인어 약 3만 건, 10차↔11차 신구연계표, 세세분류 해설(정의·예시·제외) 1,205개
  - 국세청 홈택스: 업종코드-11차 표준산업분류 연계표(`data/upjong-ksic.xlsx` → `npm run build-upjong`)
  - 국세청 기준·단순경비율(2025년 귀속): 업종코드별 단순/기준경비율(`data/gyeongbi-2025.xlsx` → `npm run build-gyeongbi`)
    원본: nts.go.kr 자료실 "○○년 귀속 기준경비율·단순경비율" 게시글 첨부 xlsx
  - 고용노동부 사업종류별 산재보험료율(2026년도): `data/sanjae-2026.pdf`. 근로복지공단 '사업종류'는 KSIC와
    별도 체계라, 대분류(제조업은 중분류) 기준 근사 요율을 `public/index.html`의 SANJAE_* 상수에 하드코딩
    (연 1회 고시 개정 시 PDF 재확인 후 갱신 필요)
  - 중소기업기본법 시행령 별표1(2025.10.1 개정)·별표3(2025.9.1 개정): 업종별 중소기업/소기업 평균매출액 기준
    (원본 PDF: `data/byl1-sme.pdf`, `data/byl3-small.pdf` — 기준표는 `public/index.html`의 SME_* 상수에 하드코딩,
    법령 개정 시 별표 PDF 재확인 후 갱신 필요)
- 검색은 전부 브라우저(클라이언트)에서 수행 — 서버는 정적 파일만 제공
- 검색 지원: 물품·업종명, 해설 본문, KSIC 코드(11차), 구 10차 코드 변환, 국세청 업종코드(6자리) 변환
- 세세분류 카드에 표시: 국세청 업종코드별 단순·기준경비율, 산재보험료율(참고), 중소기업/소기업 기준
- 각 세세분류 카드에 공식 해설(정의·포함 예시·제외 항목) 표시, 제외 코드는 클릭 시 해당 코드로 이동
- 관련 분류: 카드 클릭 시 같은 세분류 내 형제 코드 + 이 코드를 제외·참조로 안내하는 다른 분류(역참조)를 표시
  (해설의 교차 참조 코드를 클라이언트에서 인덱싱 — 별도 데이터 없음)

## 실행

```bash
npm install
npm start        # http://localhost:3000
```

## 여러 컴퓨터에서 작업 이어가기 (GitHub)

코드는 GitHub(`yolkgit/factory`)에 보관한다. **기준 브랜치는 `main`.**

> ⚠️ 이 저장소는 **공개(public)** 다. 인증키·비밀값은 반드시 `.env`에만 두고 커밋하지 않는다(`.gitignore` 처리됨).

### 새 컴퓨터에서 처음 준비 (1회만)

```bash
git clone https://github.com/yolkgit/factory.git
cd factory
npm install
cp .env.example .env      # 그 다음 .env 에 FACTORY_API_KEY 등을 채운다
npm start                 # http://localhost:3000
```

### 작업 시작 전 — 항상 먼저 내려받기

```bash
git pull
npm install               # package.json 이 바뀐 경우에만
```

### 작업 끝낸 뒤 — 올리기

```bash
git add -A
git commit -m "무엇을 바꿨는지 한 줄로"
git push
```

### push가 거부될 때 (다른 컴퓨터 작업과 겹침)

**강제 푸시하지 말고** 합친다.

```bash
git pull --no-rebase
# 충돌 파일을 고친 뒤
git add -A && git commit
git push
```

### 운영 서버(factory.soritok.com)와의 관계

운영 서버의 `~/factory`도 이 저장소의 클론이다. 배포는 **서버에서 내려받아 재빌드**한다.

```bash
# 서버에서
cd ~/factory
git status            # 서버에서 직접 고친 내용이 남아 있는지 먼저 확인
git pull
docker compose up -d --build
```

서버에서 급하게 고친 내용이 있으면 **먼저 서버에서 커밋·푸시**해야 다른 컴퓨터로 전달된다.

```bash
# 서버에서 (고친 내용이 있을 때)
cd ~/factory
git add -A && git commit -m "서버에서 수정한 내용" && git push
```

### 컴퓨터 간에 공유되지 않는 것

| 항목 | 공유 | 비고 |
|------|------|------|
| 코드·데이터(`data/`, `public/ksic-data.json`) | ✅ | git으로 관리 (공공데이터라 저장소에 포함) |
| `.env` (FACTORY_API_KEY 등) | ❌ | 컴퓨터마다 직접 작성 |
| `update.log`, `data.bak/` | ❌ | 자동 업데이트 산출물 |
| cron 등록 | ❌ | 서버에만 설정 (아래 "반기 자동 업데이트" 참고) |

## 공장 조회 (선택 기능)

"공장 조회" 탭은 한국산업단지공단 **공장등록생산정보조회서비스** 오픈API(data.go.kr)를 사용한다.
개인 로그인(factoryon.go.kr) 대신 공식 오픈API를 서버 프록시로 호출하며, 인증키는 서버에만 보관한다.

1. [data.go.kr](https://www.data.go.kr/data/15087611/openapi.do)에서 해당 서비스 활용신청 → **일반 인증키(Decoding)** 발급
2. 서버 실행 시 환경변수로 주입:
   ```bash
   FACTORY_API_KEY="발급받은_디코딩_키" npm start
   ```
   (docker-compose.yml의 environment 또는 배포 서버 .env에 추가)
3. 키가 없으면 다른 기능은 정상 동작하고, 공장 조회 탭에서만 안내 문구가 표시된다.

공장 조회 탭은 두 가지 모드:
- **업종코드로 기업검색**: 전국등록공장현황 odcloud API(데이터셋 15105482)로 산업분류코드에 해당하는 전국 기업을 조회.
  코드 검색 결과 카드의 "🏭 이 업종 기업 검색" 버튼으로 연결된다. **데이터셋 15105482 활용신청 필요**(같은 인증키로 동작).
- **회사명으로 검색**: 공장등록생산정보조회서비스 API. 회사명 필수, 생산품·지역은 추가 필터.

두 기능 모두 `FACTORY_API_KEY` 하나로 동작한다(각 데이터셋을 data.go.kr에서 활용신청하면 같은 키가 인증됨).

## 광고 (쿠팡 파트너스)

- `ad-slot.html`에 쿠팡 파트너스 배너/다이나믹 배너 스크립트를 붙여넣으면 홈·전체 코드 페이지 하단에 광고가 표시된다.
- 광고가 있을 때만 법정 고지문구("본 사이트는 쿠팡 파트너스 활동의 일환으로…")가 자동 부착된다. 비어 있으면 슬롯 자체가 렌더되지 않는다.
- 상품검색 API는 시간당 10회 제한이라 실시간 조회는 부적합 → 다이나믹 배너(클라이언트 스크립트) 방식 사용.
- 트래킹코드는 클라이언트에 노출되는 값이라 파일에 두어도 무방(비밀키 아님).

## SEO / 코드별 페이지

- `SITE_URL` 환경변수로 canonical/OG/sitemap 주소 설정(배포: https://factory.soritok.com).
- `/code/:code` — 산업분류코드별 SSR 페이지(`codepage.js`). 전체 2,038개 분류를 서버렌더링(해설·색인어·경비율·산재·중소기업 기준·신구연계·업종코드·관련코드)하고 내부링크로 연결.
- `/sitemap.xml` — 홈 + 전체 코드 페이지 자동 포함. `/robots.txt`(구글·네이버·AI 크롤러 허용), `/llms.txt`.
- 홈 하단 소개·FAQ·대분류 링크는 크롤러용 정적 콘텐츠.
- 주의: `codepage.js`의 SME/산재 상수는 `public/index.html`과 동일값 — 법령 개정 시 양쪽 갱신.

## 데이터 갱신 (분류 개정 시)

```bash
npm run crawl        # 통계청에서 트리·색인어·신구연계·해설 재수집 → data/
npm run build-all    # 업종코드·경비율 + 병합 → public/ksic-data.json
```

### 반기 자동 업데이트 (서버)

통계청 산업분류 자료(트리·색인어·신구연계·해설)를 1월·7월에 자동 재수집한다.
`update.sh`가 node 컨테이너로 크롤·빌드 후 컨테이너를 재빌드하며, 크롤/검증 실패 시 기존 데이터를 복원한다.
서버 cron 등록(예):

```cron
0 4 1 1,7 * cd ~/factory && ./update.sh >> update.log 2>&1
```

경비율(국세청)·산재요율(고용부)·중소기업 기준(법령)은 파일·PDF 기반 상수라 자동 대상이 아니며,
개정 시 각 원본을 받아 `data/`의 xlsx 교체(경비율/업종코드) 또는 `public/index.html`·`codepage.js`의
상수 갱신(산재/중소기업) 후 `npm run build-all`로 반영한다.

## 배포

```bash
docker compose up -d --build   # 호스트 포트 3007
```
