// 파일데이터 명단과 수집 결과를 대조해, 빠진 업체를 가장 많이 덮는 검색 키워드를 뽑는다.
//
// 왜 이렇게 하는가
//   실시간 API는 회사명 부분일치로만 조회된다. '(주)'·'주식회사' 같은 법인 표기로 18만 곳을
//   받았지만 상호에 그런 표기가 없는 개인사업체가 빠진다. 어떤 말이 빠진 업체들에 많이
//   들어 있는지는 추측할 일이 아니라 세어 볼 일이다. 여기서는 빠진 상호의 부분문자열을
//   전부 세고, 적은 수의 키워드로 최대한 많이 덮는 조합을 그리디로 고른다.
//
// 선행: scripts/fetch-file-companies.js (명단), scripts/collect-factories.js (수집분)
// 사용: node scripts/suggest-keywords.js [--max 40] [--min-freq 20]
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const DB_PATH = process.env.FACTORY_DB_PATH || path.join(ROOT, 'data', 'factories.db');

// 표기 차이(공백, ㈜/(주), 괄호, 가운뎃점)를 지워 같은 업체를 같게 본다
const normName = (s) => String(s || '').replace(/㈜/g, '(주)').replace(/[\s()·.,\-_'"]/g, '').toLowerCase();

// 상호에서 검색어 후보가 될 부분문자열. 한글/영숫자 덩어리 안에서만 잘라
// '사(주' 처럼 경계를 넘는 조각이 나오지 않게 한다.
function tokensOf(name, minLen, maxLen) {
  const out = new Set();
  for (const seg of String(name || '').match(/[가-힣]+|[A-Za-z0-9]+/g) || []) {
    for (let L = minLen; L <= maxLen; L += 1) {
      for (let i = 0; i + L <= seg.length; i += 1) out.add(seg.slice(i, i + L));
    }
  }
  return out;
}

function main() {
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : d; };
  const MAX_KEYWORDS = arg('max', 40);
  const MIN_FREQ = arg('min-freq', 20);   // 이보다 드문 말은 키워드로 쓰면 호출만 낭비한다
  const MIN_GAIN = arg('min-gain', 30);   // 새로 덮는 업체가 이보다 적으면 멈춘다

  if (!fs.existsSync(DB_PATH)) { console.error(`DB가 없습니다: ${DB_PATH}`); process.exitCode = 1; return; }
  let db;
  try { db = new DatabaseSync(DB_PATH, { readOnly: true }); } catch { db = new DatabaseSync(DB_PATH); }

  const hasFile = db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='file_company'").get().n;
  if (!hasFile) {
    console.error('파일데이터 명단이 없습니다. 먼저 node scripts/fetch-file-companies.js 를 실행하세요.');
    process.exitCode = 1; return;
  }

  // 이미 수집한 상호
  const got = new Set(db.prepare('SELECT DISTINCT cmpny_nm FROM factory').all().map((r) => normName(r.cmpny_nm)));
  // 명단의 상호
  const listed = db.prepare('SELECT DISTINCT cmpny_nm FROM file_company').all().map((r) => r.cmpny_nm);
  const missing = listed.filter((n) => !got.has(normName(n)));

  console.log(`수집한 상호        ${got.size.toLocaleString()}개`);
  console.log(`명단의 상호        ${listed.length.toLocaleString()}개`);
  console.log(`명단에만 있는 상호 ${missing.length.toLocaleString()}개 (${(missing.length / Math.max(1, listed.length) * 100).toFixed(1)}%)`);
  if (!missing.length) { console.log('\n빠진 업체가 없습니다.'); db.close(); return; }

  // 토큰 → 그 토큰을 포함한 미수집 상호들의 인덱스
  const byToken = new Map();
  missing.forEach((n, i) => {
    for (const t of tokensOf(n, 2, 4)) {
      let a = byToken.get(t);
      if (!a) { a = []; byToken.set(t, a); }
      a.push(i);
    }
  });
  for (const [t, a] of byToken) if (a.length < MIN_FREQ) byToken.delete(t);
  console.log(`후보 키워드        ${byToken.size.toLocaleString()}개 (${MIN_FREQ}곳 이상에 등장하는 말)`);

  // 그리디 집합 덮기 — 적은 키워드로 최대한 많은 업체를 덮는다
  const covered = new Uint8Array(missing.length);
  const picked = [];
  let total = 0;
  for (let round = 0; round < MAX_KEYWORDS; round += 1) {
    let best = null;
    let bestGain = 0;
    for (const [t, arr] of byToken) {
      let g = 0;
      for (const i of arr) if (!covered[i]) g += 1;
      if (g > bestGain) { bestGain = g; best = t; }
    }
    if (!best || bestGain < MIN_GAIN) break;
    for (const i of byToken.get(best)) covered[i] = 1;
    byToken.delete(best);
    total += bestGain;
    picked.push({ kw: best, gain: bestGain, cum: total });
  }

  console.log('\n추천 키워드 (새로 덮는 업체 수 / 누적)');
  for (const p of picked) {
    console.log(`  ${p.kw.padEnd(8)} ${String(p.gain).padStart(6)}  ${(p.cum / missing.length * 100).toFixed(1)}%`);
  }
  const rest = missing.filter((_, i) => !covered[i]);
  console.log(`\n이 ${picked.length}개로 빠진 업체의 ${(total / missing.length * 100).toFixed(1)}% 를 덮습니다.`);
  console.log(`남는 ${rest.length.toLocaleString()}개 예시: ${rest.slice(0, 10).join(', ')}`);

  if (picked.length) {
    console.log('\n바로 쓸 수 있는 명령 (키워드 등록 + 수집):');
    console.log(`node scripts/collect-factories.js ${picked.map((p) => `--add '${p.kw}'`).join(' ')}`);
  }
  db.close();
}

main();
