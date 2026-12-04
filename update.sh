#!/bin/sh
# 반기 자동 데이터 업데이트: 통계청 산업분류 자료(트리·색인어·신구연계·해설) 재수집 → 검증 → 반영.
# 호스트에 node가 없어 node 컨테이너에서 크롤/빌드를 실행한다. 실패 시 기존 데이터 유지.
# 참고: 경비율·산재요율·중소기업 기준은 법령/기관 파일 기반 상수라 자동 갱신 대상이 아님(연 1회 수동 점검).
set -eu
export PATH="/usr/local/bin:/usr/bin:/bin:$PATH"
cd "$(dirname "$0")"

LOG="update.log"
ts() { date '+%Y-%m-%d %H:%M:%S'; }
log() { echo "[$(ts)] $1" | tee -a "$LOG"; }

log "=== 자동 업데이트 시작 ==="

# 1) 기존 데이터 백업
#    자체 수집 공장 DB(factories.db)는 제외한다 — 수십 MB라 복사가 낭비이고,
#    산업분류 크롤이 실패해도 되돌릴 대상이 아니다(서로 무관한 자료).
rm -rf data.bak
mkdir -p data.bak
find data -maxdepth 1 -type f ! -name 'factories.db*' -exec cp {} data.bak/ \;
cp public/ksic-data.json public/ksic-data.json.bak

# 2) node 컨테이너에서 크롤 + 빌드 (파일 소유권을 호스트 사용자로 유지)
UID_GID="$(id -u):$(id -g)"
# 공장 데이터셋(연 1회 갱신) 최신 파일 확인 — 실패해도 전체 업데이트는 계속(기존 설정 유지)
if [ -f .env ]; then set -a; . ./.env; set +a; fi
docker run --rm -u "$UID_GID" -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
  -e FACTORY_API_KEY="${FACTORY_API_KEY:-}" \
  -v "$PWD":/app -w /app node:22-alpine \
  node scripts/check-factory-dataset.js >> "$LOG" 2>&1 \
  || log "공장 데이터셋 확인 실패(기존 설정 유지)"

# 공장 자체 DB 갱신(업종코드 검색의 근거). 등록된 키워드를 처음부터 다시 받아
# 새 공장·폐업·업종코드 변경을 반영한다. 기존 레코드는 덮어쓰기로 갱신되므로
# 한도에 닿아 중간에 멈춰도 공백이 생기지 않고, 실패해도 기존 DB로 서비스가 계속된다.
log "공장 DB 갱신 시작"
docker run --rm -u "$UID_GID" -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
  -e FACTORY_API_KEY="${FACTORY_API_KEY:-}" \
  -v "$PWD":/app -w /app node:22-alpine \
  node scripts/collect-factories.js --restart --limit 900 >> "$LOG" 2>&1 \
  && log "공장 DB 갱신 완료" \
  || log "공장 DB 갱신 실패 또는 한도 도달(기존 DB 유지 — 다음 실행에서 이어받음)"

# 시도값 안전망. 수집 쪽에서 이미 거르므로 보통 '고칠 것 없음'으로 끝난다.
docker run --rm -u "$UID_GID" -e HOME=/tmp \
  -v "$PWD":/app -w /app node:22-alpine \
  node scripts/fix-sido.js >> "$LOG" 2>&1 \
  && log "시도값 정리 완료" \
  || log "시도값 정리 실패(무시하고 진행)"

if docker run --rm -u "$UID_GID" -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
     -v "$PWD":/app -w /app node:22-alpine \
     sh -c "npm ci --no-audit --no-fund --loglevel=error && npm run crawl && npm run build-all" \
     >> "$LOG" 2>&1; then
  # build-data.js가 검증 통과 시에만 ksic-data.json을 갱신(비정상이면 exit 1 → 아래 else)
  log "크롤·빌드 성공 → 컨테이너 재빌드"
  if docker compose up -d --build >> "$LOG" 2>&1; then
    rm -rf data.bak public/ksic-data.json.bak
    log "=== 업데이트 완료 ==="
  else
    log "컨테이너 재기동 실패 → 데이터 백업 복원"
    cp -f data.bak/* data/ 2>/dev/null || log "백업 복원 중 일부 실패"
    rm -rf data.bak
    mv public/ksic-data.json.bak public/ksic-data.json
    docker compose up -d --build >> "$LOG" 2>&1 || true
    exit 1
  fi
else
  log "크롤/빌드/검증 실패 → 데이터 백업 복원(서비스 영향 없음)"
  cp -f data.bak/* data/ 2>/dev/null || log "백업 복원 중 일부 실패"
  rm -rf data.bak
  mv public/ksic-data.json.bak public/ksic-data.json
  exit 1
fi
