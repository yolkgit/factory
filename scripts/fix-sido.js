#!/usr/bin/env node
// 이미 수집된 DB의 sido 값을 정리한다.
//
// 수집 초기에 주소 첫 토큰을 그대로 시도로 썼더니, 시도 없이 도로명으로 시작하는
// 주소에서 '분성로569번길' 같은 값이 들어왔고, 개칭 전 표기('강원도')도 섞였다.
// collect-factories.js 는 고쳤으므로 앞으로는 들어오지 않는다. 이 스크립트는
// 남아 있는 값을 한 번 바로잡는다. 여러 번 돌려도 결과가 같다.
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const DB_PATH = process.env.FACTORY_DB_PATH || path.join(ROOT, 'data', 'factories.db');

const SIDO_RENAME = new Map([['강원도', '강원특별자치도'], ['전라북도', '전북특별자치도']]);
const looksLikeSido = (t) => /^[가-힣]{2,10}(도|시)$/.test(t);

function main() {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 15000');

  const rows = db.prepare(
    "SELECT sido, COUNT(*) n FROM factory WHERE sido <> '' GROUP BY sido ORDER BY n DESC",
  ).all();

  const fixes = [];
  for (const r of rows) {
    if (SIDO_RENAME.has(r.sido)) fixes.push([r.sido, SIDO_RENAME.get(r.sido), r.n, '개칭']);
    else if (!looksLikeSido(r.sido)) fixes.push([r.sido, '', r.n, '시도 아님']);
  }

  if (!fixes.length) {
    console.log(`시도값 ${rows.length}종 — 고칠 것 없음`);
    db.close();
    return;
  }

  console.log('고칠 값:');
  for (const [from, to, n, why] of fixes) {
    console.log(`  ${from} → ${to || '(빈 값)'}  ${n}곳  [${why}]`);
  }

  const upd = db.prepare('UPDATE factory SET sido = ? WHERE sido = ?');
  let changed = 0;
  db.exec('BEGIN');
  try {
    for (const [from, to] of fixes) changed += upd.run(to, from).changes;
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    console.error('실패 — 되돌렸다:', e.message);
    db.close();
    process.exitCode = 1;
    return;
  }

  const after = db.prepare("SELECT COUNT(DISTINCT sido) n FROM factory WHERE sido <> ''").get().n;
  console.log(`${changed}곳 수정 · 시도 ${rows.length}종 → ${after}종`);
  db.close();
}

main();
