// 전국등록공장현황(odcloud 15105482) 데이터셋에서 쓸 파일(uddi)을 자동 탐지한다.
// 공공데이터포털이 파일을 교체하므로(연 1회 스냅샷 갱신, 제공 항목 축소 포함) 최신 상태를 따라간다.
// 사용: node scripts/check-factory-dataset.js  → data/factory-dataset.json 갱신(변경 시)
//
// 선택 규칙
//   1) 상세 필드를 갖춘 파일이 있으면 그중 건수가 가장 많은 것
//   2) 없으면 — 2025년말 교체처럼 포털이 항목을 줄인 경우 — 남은 것 중 건수가 가장 많은 것
//      (현재 설정된 파일이 포털에서 내려가면 모든 조회가 "등록되지 않은 서비스"로 실패하므로,
//       축소판이라도 채택해야 생산품·회사명 검색이라도 살아 있다)
//   어느 쪽이든 실제 필드 목록을 기록해, 서버가 가능한 검색 종류를 런타임에 판단한다.
const fs = require('fs');
const path = require('path');

const KEY = process.env.FACTORY_API_KEY || '';
const NS = '15105482/v1';
const SWAGGER = `https://infuser.odcloud.kr/oas/docs?namespace=${NS}`;
// 전체 기능(업종코드 검색·사업성 검토)에 필요한 상세 필드
const REQUIRED = ['회사명', '생산품', '대표업종', '시도명', '공장규모', '종업원합계'];
// 이것마저 없으면 어떤 검색도 못 한다
const MINIMUM = ['회사명', '생산품'];

async function listUddis() {
  const r = await fetch(SWAGGER, { signal: AbortSignal.timeout(30000) });
  const s = await r.json();
  return Object.keys(s.paths || {}).map((p) => p.split('/').pop()).filter((u) => u.startsWith('uddi:'));
}

async function probe(uddi) {
  const base = `https://api.odcloud.kr/api/${NS}/${uddi}`;
  const qs = new URLSearchParams({ serviceKey: KEY, page: '1', perPage: '1' });
  const r = await fetch(`${base}?${qs}`, { signal: AbortSignal.timeout(25000) });
  const j = await r.json().catch(() => ({}));
  if (j.code && j.code < 0) throw new Error(j.msg || 'api error');
  const row = (j.data || [])[0] || {};
  const fields = Object.keys(row);
  return {
    uddi,
    total: Number(j.totalCount || 0),
    fields,
    detailed: REQUIRED.every((f) => fields.includes(f)),
    usable: MINIMUM.every((f) => fields.includes(f)),
  };
}

async function main() {
  if (!KEY) throw new Error('FACTORY_API_KEY 미설정');
  const uddis = await listUddis();
  const results = [];
  for (const u of uddis) {
    try { results.push(await probe(u)); }
    catch (e) { console.warn(`  ${u.slice(0, 13)} 확인 실패: ${e.message}`); }
  }
  results.forEach((r) => console.log(
    `  ${r.uddi.slice(0, 13)} 총 ${r.total.toLocaleString()} · 필드 ${r.fields.length} · ${r.detailed ? '상세' : r.usable ? '축소' : '사용불가'}`
  ));

  const byTotal = (a, b) => b.total - a.total;
  const detailed = results.filter((r) => r.detailed).sort(byTotal);
  const usable = results.filter((r) => r.usable).sort(byTotal);

  const outPath = path.join(__dirname, '..', 'data', 'factory-dataset.json');
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch (e) { /* 최초 실행 */ }

  let best = detailed[0] || usable[0];
  if (!best) {
    // 쓸 수 있는 파일이 하나도 없다 — 기존 설정을 건드리지 않는다
    console.error('사용 가능한 파일이 없습니다. 기존 설정을 유지합니다.');
    process.exit(1);
  }
  if (!detailed.length) {
    console.warn(`상세 필드를 갖춘 파일이 없습니다. 축소판을 채택합니다(업종코드 검색·사업성 검토는 중단).`);
  }
  // 현재 설정이 아직 포털에 살아 있고 더 나은 선택이 아니라면 그대로 둔다
  const prevAlive = prev && results.some((r) => r.uddi === prev.uddi && r.usable);
  if (prevAlive && prev.uddi !== best.uddi) {
    const prevRes = results.find((r) => r.uddi === prev.uddi);
    if (prevRes.detailed && !best.detailed) best = prevRes;      // 상세본을 축소판으로 바꾸지 않는다
    else if (prevRes.detailed === best.detailed && prevRes.total >= best.total) best = prevRes;
  }

  const next = { uddi: best.uddi, total: best.total, checkedFields: best.fields.length, detailed: best.detailed, fields: best.fields };
  if (prev && prev.uddi === best.uddi && prev.total === best.total && Array.isArray(prev.fields)
      && prev.fields.length === best.fields.length) {
    console.log(`변경 없음: ${best.uddi.slice(0, 13)} (${best.total.toLocaleString()}건)`);
    return;
  }
  fs.writeFileSync(outPath, JSON.stringify(next, null, 1), 'utf8');
  console.log(`갱신됨: ${prev ? `${prev.uddi.slice(0, 13)}(${(prev.total || 0).toLocaleString()}) → ` : ''}${best.uddi.slice(0, 13)}(${best.total.toLocaleString()}건, 필드 ${best.fields.length})`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
