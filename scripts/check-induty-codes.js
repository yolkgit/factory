// 자체 수집 DB의 업종코드가 10차인지 11차인지 판별한다.
//
// 왜 필요한가
//   클라이언트는 입력된 11차 코드를 신구연계로 10차로 바꿔 조회한다(to10th).
//   수집한 자료의 코드 기준이 다르면 검색이 조용히 빈 결과를 내므로 한 번 확인해야 한다.
//
// 사용: node scripts/check-induty-codes.js
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const DB_PATH = process.env.FACTORY_DB_PATH || path.join(ROOT, 'data', 'factories.db');

function load(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', name), 'utf8'));
}

function main() {
  if (!fs.existsSync(DB_PATH)) {
    console.error(`DB가 없습니다: ${DB_PATH}\nscripts/collect-factories.js 로 먼저 수집하세요.`);
    process.exitCode = 1;
    return;
  }
  let db;
  try { db = new DatabaseSync(DB_PATH, { readOnly: true }); } catch { db = new DatabaseSync(DB_PATH); }
  const dbCodes = new Set(db.prepare('SELECT DISTINCT code FROM factory_induty').all().map((r) => String(r.code)));
  const counts = new Map(db.prepare('SELECT code, COUNT(DISTINCT manage_no) n FROM factory_induty GROUP BY code').all().map((r) => [String(r.code), r.n]));

  // 11차 세세분류(5자리)
  const n11 = new Set(load('ksic-tree.json').filter((x) => String(x.code || '').length === 5).map((x) => String(x.code)));
  // 신구연계는 '코드가 바뀐 것'만 수록한다
  const link = load('ksic-oldnew.json');
  const changedNew = new Set(link.map((r) => String(r.new)).filter(Boolean));
  const changedOld = new Set(link.map((r) => String(r.old)).filter(Boolean));
  // 10차 전체 = 11차에서 바뀌지 않은 코드 + 바뀐 것들의 옛 코드
  const n10 = new Set([...[...n11].filter((c) => !changedNew.has(c)), ...changedOld]);

  const only10 = [...dbCodes].filter((c) => n10.has(c) && !n11.has(c));
  const only11 = [...dbCodes].filter((c) => n11.has(c) && !n10.has(c));
  const both = [...dbCodes].filter((c) => n10.has(c) && n11.has(c));
  const neither = [...dbCodes].filter((c) => !n10.has(c) && !n11.has(c));
  const show = (arr) => arr.slice(0, 12).map((c) => `${c}(${counts.get(c) ?? 0}곳)`).join(', ') || '없음';

  console.log(`DB 업종코드 종류      ${dbCodes.size}`);
  console.log(`10차·11차 공통        ${both.length}`);
  console.log(`10차에만 있는 코드    ${only10.length}  ${show(only10)}`);
  console.log(`11차에만 있는 코드    ${only11.length}  ${show(only11)}`);
  console.log(`어느 쪽에도 없음      ${neither.length}  ${show(neither)}`);

  console.log('');
  if (only10.length > only11.length * 3) {
    console.log('판정: 10차 기준. 클라이언트의 11차→10차 변환(to10th)이 맞습니다.');
  } else if (only11.length > only10.length * 3) {
    console.log('판정: 11차 기준. 변환 없이 입력 코드를 그대로 조회해야 합니다 — to10th 를 거치면 안 됩니다.');
  } else if (only10.length === 0 && only11.length === 0) {
    console.log('판정: 양쪽에 공통인 코드만 있어 기준을 가릴 수 없습니다. 변환해도 결과가 같습니다.');
  } else {
    console.log('판정: 두 기준이 섞여 있습니다. 조회 시 10차·11차 코드를 함께 넣는 쪽이 안전합니다.');
    console.log(`      (10차 전용 ${only10.length}종 / 11차 전용 ${only11.length}종)`);
  }

  // 커버리지 — 수집이 어디까지 닿았는지
  const total = db.prepare('SELECT COUNT(*) n FROM factory').get().n;
  const noCode = db.prepare('SELECT COUNT(*) n FROM factory f WHERE NOT EXISTS (SELECT 1 FROM factory_induty i WHERE i.manage_no = f.manage_no)').get().n;
  console.log(`\n공장 ${total.toLocaleString()}곳 · 업종코드 없는 공장 ${noCode.toLocaleString()}곳`);
  db.close();
}

main();
