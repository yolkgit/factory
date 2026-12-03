#!/usr/bin/env bash
# 배포 + 검증을 한 번에 한다. 서버에서 ./deploy.sh 로 실행.
#
# 하는 일: git pull → 컨테이너 재생성 → 기동 로그 → 업종코드 기준 판별 → 검색 4종 실측
# 출력 전체를 그대로 공유하면 어디가 어긋났는지 바로 알 수 있다.
set -uo pipefail
cd "$(dirname "$0")"

URL="${URL:-http://localhost:3007}"
say() { printf '\n\033[1m▶ %s\033[0m\n' "$1"; }
quiet() { grep -v ExperimentalWarning | grep -v trace-warnings; }

# WAL 모드로 남은 DB는 서버가 읽기전용으로 열지 못해 조용히 포털 경로로 넘어간다
if [ -f data/factories.db-wal ] || [ -f data/factories.db-shm ]; then
  echo "경고: data/factories.db-wal(-shm) 이 남아 있습니다 — 서버가 자체 DB를 못 읽을 수 있습니다."
  echo "     고치려면: docker compose stop ksic-search && node scripts/fix-db-journal.js && docker compose start ksic-search"
  echo ""
fi

say "코드 받기"
if ! git pull --ff-only; then
  echo "pull 실패 — 커밋되지 않은 로컬 변경이 있는지 확인하세요 (git status)"
  exit 1
fi
git log --oneline -1

say "컨테이너 재생성"
docker compose up -d --build || exit 1

say "기동 확인"
sleep 3
if ! docker compose ps --format '{{.Service}} {{.State}}' 2>/dev/null | grep -q 'ksic-search running'; then
  echo "컨테이너가 떠 있지 않습니다. 기동 로그:"
  docker compose logs --tail=30 ksic-search 2>&1
  exit 1
fi
# 지난 로그가 섞이면 이번 기동인지 알 수 없으므로 최근 것만 본다
docker compose logs --since 3m --tail=4 ksic-search 2>&1 | tail -4
# 어느 자료로 도는지 — 자체 DB를 못 읽으면 에러 없이 포털로 넘어가므로 분명히 확인한다.
# 컨테이너가 재생성되지 않으면 이번 기동 로그가 없다. 그 경우는 아래 '검색 자료 상태'로 본다.
recent=$(docker compose logs --since 3m ksic-search 2>&1 | grep '공장 검색:' | tail -1)
if [ -n "$recent" ]; then
  echo "$recent"
else
  echo "(이번에 재기동하지 않았습니다 — 아래 '검색 자료 상태'로 확인)"
fi

say "업종코드 기준 판별 (10차/11차)"
if [ -f data/factories.db ]; then
  node scripts/check-induty-codes.js 2>&1 | quiet
else
  echo "data/factories.db 가 없습니다 — node scripts/collect-factories.js 로 먼저 수집하세요."
fi

say "검색 자료 상태"
if ! status_out=$(curl -sS --max-time 20 "$URL/api/factory/status" 2>&1); then
  echo "서버 응답 없음: $status_out"
  exit 1
fi
printf '%s' "$status_out" | python3 -c "
import json,sys
d=json.load(sys.stdin)
caps=d.get('caps') or {}
print('자료:', d.get('source'))
print('가능:', ', '.join(k for k,v in caps.items() if v) or '없음')
print('불가:', ', '.join(k for k,v in caps.items() if not v) or '없음')
print('자체DB:', d.get('local'))"

probe() { # $1=설명  $2=쿼리스트링
  say "$1"
  local out
  if ! out=$(curl -sS --max-time 30 -G "$URL/api/company" $2 2>&1); then
    echo "요청 실패: $out"
    return
  fi
  printf '%s' "$out" | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin)
except Exception:
    print('JSON 아님:', sys.stdin.read()[:200] if False else '응답이 비었거나 JSON이 아닙니다'); raise SystemExit
if not d.get('ok'):
    print('실패:', d.get('reason'), str(d.get('message'))[:160]); raise SystemExit
print('일치', d.get('matchCount'), '곳 / 전체', d.get('totalCount'), '| 자료', d.get('source') or 'portal')
for i in d['items'][:3]:
    print(' ', i['cmpnyNm'], '|', i.get('indutyCodes') or '-', '|', (i.get('mainProductCn') or '-')[:40], '|', i.get('fctryManageNo') or '번호없음')"
}

probe "업종코드 검색 20499 (그 외 기타 화학제품)" "-d indutyCode=20499 -d perPage=3"
probe "업종코드 다중 조회 20499,21301"            "-d indutyCode=20499,21301 -d perPage=3"
probe "생산품 검색 제설제"                        "--data-urlencode product=제설제 -d perPage=3"
probe "회사명 검색 퓨맥스"                        "--data-urlencode cmpnyNm=퓨맥스 -d perPage=3"

say "완료"
