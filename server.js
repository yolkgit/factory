const express = require('express');
const compression = require('compression');
const path = require('path');
const fs = require('fs');
const factorydb = require('./factorydb');

const app = express();
const PORT = process.env.PORT || 3000;

// SEO용 정식 사이트 주소(도메인 확정 시 .env의 SITE_URL 설정). 미설정 시 요청 호스트 사용.
const SITE_URL = (process.env.SITE_URL || '').replace(/\/$/, '');
function siteUrl(req) {
  if (SITE_URL) return SITE_URL;
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  return `${proto}://${req.headers.host}`;
}
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
// 페이지 모듈 간 주입은 wire.js 한 곳에서 한다(scripts/indexnow.js도 같은 것을 쓴다).
const { codepage, jobpage, kecopage } = require('./wire').wireAll();

// 한국산업단지공단 공장등록생산정보조회서비스 (data.go.kr 오픈API)
// FACTORY_API_KEY: data.go.kr에서 발급받은 '일반 인증키(Decoding)'를 환경변수로 주입
const FACTORY_KEY = process.env.FACTORY_API_KEY || '';
const FACTORY_BASE = 'https://apis.data.go.kr/B550624/fctryRegistInfo';
// 전국등록공장현황 파일데이터(업종코드 포함) odcloud API — 업종코드로 기업 조회에 사용
// data.go.kr 데이터셋 15105482 활용신청 시 같은 인증키로 동작
// 전국등록공장현황 파일데이터(odcloud). 데이터셋이 연 1회 갱신되면 scripts/check-factory-dataset.js가
// data/factory-dataset.json에 최신 uddi를 기록하고, 아래에서 그 값을 우선 사용한다.
const FACTORY_DATASET = (() => {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'factory-dataset.json'), 'utf8'));
    if (j && typeof j.uddi === 'string' && j.uddi.startsWith('uddi:')) return j;
  } catch (e) { /* 파일 없으면 기본값 사용 */ }
  return { uddi: 'uddi:791d9b2e-a383-4dbf-97bb-a464ad729375', total: null };
})();
const COMPANY_BASE = `https://api.odcloud.kr/api/15105482/v1/${FACTORY_DATASET.uddi}`;
// 포털이 파일을 교체하며 제공 항목을 줄이기도 한다(2025년말 교체에서 37필드 → 5필드).
// factory-dataset.json 에 fields 가 기록돼 있으면 그에 맞춰 가능한 검색만 받는다.
// 기록이 없으면(구버전 파일) 과거처럼 전부 가능하다고 본다.
const DS_FIELDS = Array.isArray(FACTORY_DATASET.fields) && FACTORY_DATASET.fields.length
  ? new Set(FACTORY_DATASET.fields) : null;
const hasField = (f) => !DS_FIELDS || DS_FIELDS.has(f);
// 지역 필터: '시도명'이 빠진 축소판에서는 '공장주소' 앞부분으로 대신한다
const REGION_FIELD = hasField('시도명') ? '시도명' : (hasField('공장주소') ? '공장주소' : null);
const PORTAL_CAPS = {
  code: hasField('대표업종'),
  product: hasField('생산품'),
  material: hasField('원자재'),
  company: hasField('회사명'),
  region: !!REGION_FIELD,
  feasibility: ['대표업종', '공장규모', '종업원합계', '시도명', '설립구분'].every(hasField),
};
// 자체 수집 DB(data/factories.db)가 있으면 그것을 1차 자료로 삼는다.
// 포털이 파일데이터를 또 축소해도 업종코드·생산품 검색이 멈추지 않는다.
const CAPS = factorydb.caps() || PORTAL_CAPS;
const REDUCED_MSG = '공공데이터포털이 이 자료를 항목이 줄어든 파일로 교체해 해당 검색이 중단되었습니다.';

app.use(compression());

// 애드센스 심사 기간 동안 템플릿형 상세 페이지를 구글 검색에서만 뺀다.
// "googlebot:" 접두어가 붙은 X-Robots-Tag 는 구글만 따르므로 네이버(Yeti) 색인·유입은 그대로 유지된다.
// GOOGLE_NOINDEX_DETAIL=upjong,code,job,keco 처럼 쉼표로 지정. 비우면(빈 문자열) 끈다. 기본값: 네 종류 전부
// (2027-01: 구글 3개월 클릭 3회 — 상세 약 6,000개가 같은 틀이라 사이트 전체 평가를 깎는다고 보고 전부 뺀다)
// 승인 후 되돌리기: .env 에 GOOGLE_NOINDEX_DETAIL= (빈 값) 넣고 docker compose up -d --build
const GOOGLE_NOINDEX_DETAIL = new Set(
  (process.env.GOOGLE_NOINDEX_DETAIL ?? 'upjong,code,job,keco').split(',').map((s) => s.trim()).filter(Boolean)
);
app.use((req, res, next) => {
  const m = /^\/(upjong|code|job|keco)\/[^/]+\/?$/.exec(req.path);
  if (m && GOOGLE_NOINDEX_DETAIL.has(m[1])) res.set('X-Robots-Tag', 'googlebot: noindex, follow');
  next();
});

// 공장 조회 프록시: 인증키를 서버에만 보관하고 클라이언트에는 노출하지 않는다
app.get('/api/factory', async (req, res) => {
  if (!FACTORY_KEY) {
    return res.status(503).json({
      ok: false,
      reason: 'no_key',
      message: '공장조회 API 인증키가 설정되지 않았습니다. 서버에 FACTORY_API_KEY 환경변수를 설정하세요.',
    });
  }
  const { cmpnyNm = '', mainProductCn = '', rprsntvNm = '', adres = '', pageNo = '1', numOfRows = '20' } = req.query;
  // 이 오픈API는 회사명(cmpnyNm)을 필수 앵커로 요구한다(생산품·대표자·지역은 선택 필터).
  if (!cmpnyNm) {
    return res.status(400).json({ ok: false, reason: 'need_company', message: '회사명을 입력하세요. (공개 API는 회사명 기준으로 조회합니다)' });
  }
  const qs = new URLSearchParams({
    serviceKey: FACTORY_KEY,
    type: 'JSON',
    pageNo: String(pageNo),
    numOfRows: String(numOfRows),
    cmpnyNm,
  });
  if (mainProductCn) qs.set('mainProductCn', mainProductCn);
  if (rprsntvNm) qs.set('rprsntvNm', rprsntvNm);
  if (adres) qs.set('adres', adres);

  try {
    const url = `${FACTORY_BASE}/getFctryPrdctnService_v2?${qs}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const text = await r.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      // 인증키 오류 등은 XML로 반환되는 경우가 있음
      return res.status(502).json({ ok: false, reason: 'bad_response', message: text.slice(0, 400) });
    }
    const body = data.response?.body || {};
    const rawItems = body.items?.item ?? body.items ?? [];
    const items = (Array.isArray(rawItems) ? rawItems : [rawItems]).filter(Boolean).map((it) => ({
      cmpnyNm: it.cmpnyNm || '',
      rprsntvNm: it.rprsntvNm || '',
      indutyNm: it.indutyNm || '',
      indutyCodes: it.indutyCodes || '',
      mainProductCn: it.mainProductCn || '',
      irsttNm: it.irsttNm || '',
      adres: it.rnAdres || it.adres || '',
      fctryManageNo: it.fctryManageNo || '',
      // 상세(공장등록생산정보 API 제공 필드)
      tel: it.cmpnyTelno || '',
      fax: it.cmpnyFxnum || '',
      emp: it.allEmplyCo || '',
      firstRegistDe: it.frstFctryRegistDe || '',
      mgmtOrg: it.cvplChrgOrgnztNm || '',
      homepage: it.hmpadr || '',
      repIndutyCode: it.rprsntvIndutyCode || '',
    }));
    res.json({
      ok: true,
      totalCount: Number(body.totalCount || items.length),
      pageNo: Number(body.pageNo || pageNo),
      numOfRows: Number(body.numOfRows || numOfRows),
      items,
    });
  } catch (e) {
    res.status(502).json({ ok: false, reason: 'fetch_error', message: String(e.message || e) });
  }
});

// ---- 축소된 파일데이터 결과를 실시간 API로 보강 ----
// 포털이 전국등록공장현황을 5필드로 줄이면서 공장등록번호·업종코드가 사라졌다.
// 다만 회사명으로 실시간 API(공장등록생산정보)를 치면 같은 공장의 그 값들을 받을 수 있어,
// 목록을 받은 뒤 회사별로 한 번씩 조회해 채운다.
// 호출량을 아끼려 회사명 단위로 캐시하고, 동시 실행 수와 전체 소요 시간에 상한을 둔다.
// 보강은 어디까지나 덤이라 실패해도 목록 자체는 그대로 내보낸다.
const enrichCache = new Map();          // 회사명 -> { ts, items }
const ENRICH_TTL = 6 * 3600 * 1000;
const ENRICH_CONCURRENCY = 6;
const ENRICH_BUDGET_MS = 9000;          // 이 시간을 넘기면 남은 건은 보강하지 않는다

// 주소 비교용 정규화: 괄호 주기·공백·구분기호를 없애 표기 차이를 흡수한다
function normAddr(v) {
  return String(v || '').replace(/\([^)]*\)/g, '').replace(/[\s,·.-]/g, '');
}
function commonPrefixLen(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

async function realtimeByCompany(name) {
  const key = String(name || '').trim();
  if (!key) return [];
  const hit = enrichCache.get(key);
  if (hit && Date.now() - hit.ts < ENRICH_TTL) return hit.items;
  const qs = new URLSearchParams({
    serviceKey: FACTORY_KEY, type: 'JSON', pageNo: '1', numOfRows: '30', cmpnyNm: key,
  });
  let items = [];
  try {
    const r = await fetch(`${FACTORY_BASE}/getFctryPrdctnService_v2?${qs}`, { signal: AbortSignal.timeout(6000) });
    const j = JSON.parse(await r.text());
    const raw = j.response?.body?.items?.item ?? j.response?.body?.items ?? [];
    items = (Array.isArray(raw) ? raw : [raw]).filter(Boolean);
  } catch (e) {
    items = [];
  }
  enrichCache.set(key, { ts: Date.now(), items });
  if (enrichCache.size > 2000) enrichCache.clear();
  return items;
}

// 같은 회사가 공장을 여러 곳 두기도 한다. 주소가 충분히 겹칠 때만 같은 공장으로 본다
// (잘못 붙이면 엉뚱한 공장등록번호를 보여주게 되므로 애매하면 채우지 않는다).
function pickRealtimeMatch(cands, item) {
  if (!cands.length) return null;
  const target = normAddr(item.adres);
  let best = null;
  let bestScore = 0;
  for (const c of cands) {
    const score = commonPrefixLen(normAddr(c.rnAdres || c.adres), target);
    if (score > bestScore) { bestScore = score; best = c; }
  }
  if (best && bestScore >= 10) return best;
  if (cands.length === 1 && normAddr(cands[0].cmpnyNm) === normAddr(item.cmpnyNm)) return cands[0];
  return null;
}

async function enrichWithRealtime(items) {
  const names = [...new Set(items.map((i) => i.cmpnyNm).filter(Boolean))];
  const byName = new Map();
  const deadline = Date.now() + ENRICH_BUDGET_MS;
  let idx = 0;
  const worker = async () => {
    while (idx < names.length && Date.now() < deadline) {
      const n = names[idx++];
      byName.set(n, await realtimeByCompany(n));
    }
  };
  await Promise.all(Array.from({ length: Math.min(ENRICH_CONCURRENCY, names.length) }, worker));
  let filled = 0;
  for (const it of items) {
    const m = pickRealtimeMatch(byName.get(it.cmpnyNm) || [], it);
    if (!m) continue;
    filled++;
    it.fctryManageNo = m.fctryManageNo || '';
    it.indutyNm = it.indutyNm || m.indutyNm || '';
    it.indutyCodes = it.indutyCodes || m.indutyCodes || m.rprsntvIndutyCode || '';
    it.rprsntvNm = it.rprsntvNm || m.rprsntvNm || '';
    it.tel = it.tel || m.cmpnyTelno || '';
    it.fax = it.fax || m.cmpnyFxnum || '';
    it.emp = it.emp || m.allEmplyCo || '';
    it.homepage = it.homepage || m.hmpadr || '';
    it.firstRegistDe = it.firstRegistDe || m.frstFctryRegistDe || '';
    it.mgmtOrg = it.mgmtOrg || m.cvplChrgOrgnztNm || '';
  }
  return filled;
}

// 산업분류코드(업종코드)로 기업 조회 — 전국등록공장현황 odcloud API
app.get('/api/company', async (req, res) => {
  const { indutyCode = '', cmpnyNm = '', sido = '', product = '', material = '', pageNo = '1', perPage = '20', enrich = '' } = req.query;
  if (!indutyCode && !cmpnyNm && !product && !material) {
    return res.status(400).json({ ok: false, reason: 'no_query', message: '업종코드·회사명·생산품 중 하나 이상 입력하세요.' });
  }
  // 자체 수집 DB가 있으면 포털을 거치지 않는다 — 업종코드(부업종 포함) 검색이 되고,
  // 포털이 자료를 또 축소하거나 인증키가 없어도 멈추지 않는다.
  if (factorydb.isReady()) {
    try {
      const hit = factorydb.search({ indutyCode, cmpnyNm, product, sido, pageNo, perPage });
      const st = factorydb.stats();
      // 원자재는 실시간 API가 주지 않아 자체 DB에도 없다
      const notice = material ? '원자재 항목은 제공되지 않아 조건에서 제외하고 조회했습니다.' : '';
      return res.json({
        ok: true,
        source: 'local',
        totalCount: st.total,
        matchCount: hit.total,
        pageNo: hit.pageNo,
        perPage: hit.perPage,
        items: hit.items,
        ...(notice ? { notice } : {}),
      });
    } catch (e) {
      // 자체 DB에 문제가 있으면 아래 포털 경로로 계속 간다
      console.error('factorydb 검색 실패 — 포털 경로로 대체:', e.message);
    }
  }
  if (!FACTORY_KEY) {
    return res.status(503).json({ ok: false, reason: 'no_key', message: '인증키가 설정되지 않았습니다.' });
  }
  // 아래는 포털 파일데이터 경로 — 가능한 조건은 그 자료의 필드로 판단한다
  if (indutyCode && !PORTAL_CAPS.code) {
    return res.status(409).json({ ok: false, reason: 'field_unavailable', field: '대표업종',
      message: `${REDUCED_MSG} 업종코드 대신 '생산품으로 검색'을 이용해 주세요.` });
  }
  if (material && !PORTAL_CAPS.material && !product && !cmpnyNm) {
    return res.status(409).json({ ok: false, reason: 'field_unavailable', field: '원자재',
      message: `${REDUCED_MSG} 원자재 대신 생산품으로 검색해 주세요.` });
  }
  const qs = new URLSearchParams({ serviceKey: FACTORY_KEY, page: String(pageNo), perPage: String(perPage) });
  // 이 데이터셋은 10차 산업분류 '대표업종' 코드로 필터. 클라이언트가 11차→10차 변환해 전달.
  // (업종코드 필드는 복수 코드가 천단위 콤마로 합쳐져 있어 LIKE 매칭이 불가능하므로 대표업종::EQ 사용)
  // 이 자료는 단일 값 비교만 가능하므로 여러 코드가 와도 첫 코드만 쓴다(자체 DB 경로는 전부 본다)
  if (indutyCode && PORTAL_CAPS.code) qs.append('cond[대표업종::EQ]', String(indutyCode).split(',')[0].trim());
  if (cmpnyNm) qs.append('cond[회사명::LIKE]', cmpnyNm);
  if (sido && REGION_FIELD) qs.append(`cond[${REGION_FIELD}::LIKE]`, sido);
  if (product) qs.append('cond[생산품::LIKE]', product);
  if (material && PORTAL_CAPS.material) qs.append('cond[원자재::LIKE]', material);
  // 입력했지만 자료에 없어 적용하지 못한 필터는 결과와 함께 알린다
  const ignored = [];
  if (material && !PORTAL_CAPS.material) ignored.push('원자재');
  if (sido && !REGION_FIELD) ignored.push('지역');
  try {
    const r = await fetch(`${COMPANY_BASE}?${qs}`, { signal: AbortSignal.timeout(20000) });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { return res.status(502).json({ ok: false, reason: 'bad_response', message: text.slice(0, 300) }); }
    if (data.code && data.code < 0) {
      // odcloud 오류(미등록 키 등)
      const reason = /등록되지 않은/.test(data.msg || '') ? 'dataset_not_activated' : 'api_error';
      return res.status(502).json({ ok: false, reason, message: data.msg || '조회 실패' });
    }
    const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
    const items = (data.data || []).map((r) => ({
      cmpnyNm: r['회사명'] || '',
      rprsntvNm: '',
      indutyNm: r['업종명'] || '',
      // 업종코드 필드는 복수코드가 콤마로 합쳐져 있어 신뢰불가 → 대표업종(단일 10차 코드) 사용
      indutyCodes: r['대표업종'] != null ? String(r['대표업종']) : '',
      mainProductCn: r['생산품'] || '',
      irsttNm: r['단지명'] || '',
      adres: r['공장주소'] || r['공장주소_지번'] || '',
      jibunAdres: r['공장주소_지번'] || '',
      corpAdres: r['법인주소'] || '',
      // 축소판에는 '시도명'이 없어 공장주소 앞부분(= 시·도)으로 대신한다
      sido: r['시도명'] || String(r['공장주소'] || '').trim().split(/\s+/)[0] || '',
      sigungu: r['시군구명'] || '',
      emp: r['종업원합계'] || '',
      // 상세 정보
      material: r['원자재'] || '',
      tel: r['전화번호'] || '',
      scale: r['공장규모'] || '',
      fctryGubun: r['공장구분'] || '',
      seollip: r['설립구분'] || '',
      ipju: r['입주형태'] || '',
      boyu: r['보유구분'] || '',
      registGubun: r['등록구분'] || '',
      registDe: r['등록일'] || '',
      firstRegistDe: r['최초등록일'] || '',
      firstApprDe: r['최초승인일'] || '',
      mgmtOrg: r['관리기관'] || '',
      knowledgeCenter: r['지식산업센터명'] || '',
      useArea: r['용도지역'] || '',
      jimok: r['지목'] || '',
      empM: num(r['남자종업원']), empF: num(r['여자종업원']),
      empFM: num(r['외국인남자종업원']), empFF: num(r['외국인여자종업원']),
      landArea: num(r['용지면적']), mfgArea: num(r['제조시설면적']),
      auxArea: num(r['부대시설면적']), bldArea: num(r['건축면적']),
      pilji: num(r['필지수']),
    }));
    // 공장등록번호·업종코드는 축소된 파일데이터에 없다 — 실시간 API로 채워 넣는다
    let enriched = 0;
    if (String(enrich) === '1' && items.length && CAPS.product) {
      try { enriched = await enrichWithRealtime(items); } catch (e) { enriched = 0; }
    }
    res.json({
      ok: true,
      enriched,
      totalCount: Number(data.totalCount || 0),
      matchCount: Number(data.matchCount || items.length),
      pageNo: Number(data.page || pageNo),
      perPage: Number(data.perPage || perPage),
      items,
      ...(ignored.length ? { notice: `${ignored.join('·')} 필터는 현재 자료에 해당 항목이 없어 적용되지 않았습니다.` } : {}),
    });
  } catch (e) {
    res.status(502).json({ ok: false, reason: 'fetch_error', message: String(e.message || e) });
  }
});

// ---- 사업성 검토(팩트 시트) 집계: 전국등록공장 데이터로 공급/규모/지역/입지 분포를 matchCount로 집계 ----
const REGIONS = ['서울', '부산', '대구', '인천', '광주', '대전', '울산', '세종', '경기', '강원', '충청북', '충청남', '전라북', '전라남', '경상북', '경상남', '제주'];
const REGION_LABEL = { 서울: '서울', 부산: '부산', 대구: '대구', 인천: '인천', 광주: '광주', 대전: '대전', 울산: '울산', 세종: '세종', 경기: '경기', 강원: '강원', 충청북: '충북', 충청남: '충남', 전라북: '전북', 전라남: '전남', 경상북: '경북', 경상남: '경남', 제주: '제주' };
const SCALES = ['소기업', '중기업', '대기업'];
const SEOLLIP = ['일반', '일반산업단지', '국가산업단지', '지식산업센터', '창업'];
const EMP_BUCKETS = [
  { label: '무고용·미기재', min: 0, max: 0 },
  { label: '1~9명', min: 1, max: 9 },
  { label: '10~49명', min: 10, max: 49 },
  { label: '50명 이상', min: 50, max: null },
];
const feasibilityCache = new Map(); // code -> { ts, data }
const FEAS_TTL = 24 * 3600 * 1000;

async function odCount(conds) {
  const qs = new URLSearchParams({ serviceKey: FACTORY_KEY, page: '1', perPage: '1' });
  for (const [k, v] of conds) qs.append(k, v);
  const r = await fetch(`${COMPANY_BASE}?${qs}`, { signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (j && j.code && j.code < 0) throw new Error(j.msg || 'api_error');
  return Number(j.matchCount || 0);
}
// 동시 실행 상한
async function runLimited(tasks, limit) {
  const results = new Array(tasks.length);
  let i = 0;
  async function worker() { while (i < tasks.length) { const idx = i++; results[idx] = await tasks[idx](); } }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

app.get('/api/feasibility', async (req, res) => {
  const code = String(req.query.code || '').trim();
  if (!codepage.hasCode(code)) return res.status(400).json({ ok: false, reason: 'bad_code', message: '유효한 산업분류코드가 아닙니다.' });

  // 자체 수집 DB로 집계한다. 포털 경로는 코드 하나에 API를 40~70회 호출해 하루 한도에
  // 금방 닿았지만, 로컬 쿼리는 제약이 없어 캐시도 필요하지 않다.
  if (factorydb.isReady()) {
    try {
      // 등록자료에 11차·10차 코드가 섞여 있어 둘 다 넣는다(/api/company 와 같은 방식)
      const codesFor = (c) => [...new Set([c, ...codepage.to10th(c)])].join(',');
      const sibs = codepage.siblings(code).slice(0, 12)
        .map((s) => ({ code: s.code, name: s.name, codes: codesFor(s.code), current: s.code === code }));
      const f = factorydb.feasibility({ codes: codesFor(code), siblingCodes: sibs });
      if (f) {
        return res.json({
          ok: true,
          source: 'local',
          code,
          oldCodes: codepage.to10th(code),
          queriedCodes: codesFor(code).split(','),
          total: f.total,
          totalRep: f.totalRep,
          employee: f.employee,
          region: f.region,
          complex: f.complex,
          years: f.years,
          siblings: f.siblings,
          // 화면 하단 출처에 쓴다 — 자체 DB는 포털 파일데이터와 기준일이 다르다
          updated: (factorydb.stats() || {}).updated || '',
          // 실시간 API가 주지 않아 집계할 수 없는 섹션
          unavailable: ['공장규모', '설립구분'],
        });
      }
    } catch (e) {
      console.error('factorydb 사업성 집계 실패 — 포털 경로로 대체:', e.message);
    }
  }

  if (!FACTORY_KEY) return res.status(503).json({ ok: false, reason: 'no_key' });
  if (!PORTAL_CAPS.feasibility) {
    return res.status(503).json({ ok: false, reason: 'dataset_reduced',
      message: `${REDUCED_MSG} 규모·종업원·지역 집계에 필요한 항목이 빠져 사업성 검토를 제공할 수 없습니다.` });
  }

  const cached = feasibilityCache.get(code);
  if (cached && Date.now() - cached.ts < FEAS_TTL) return res.json(cached.data);

  const oldCodes = codepage.to10th(code); // 10차 대표업종 코드(들)
  // 특정 조건에 대해 oldCodes 전체 합산
  const sumOld = (extra) => oldCodes.map((oc) => () => odCount([['cond[대표업종::EQ]', oc], ...extra]));

  try {
    // 태스크 구성
    const jobs = [];
    const add = (fns) => { const start = jobs.length; jobs.push(...fns); return [start, jobs.length]; };
    const totalR = add(sumOld([]));
    const scaleR = SCALES.map((v) => add(sumOld([['cond[공장규모::EQ]', v]])));
    const empR = EMP_BUCKETS.map((b) => add(sumOld(b.max == null ? [['cond[종업원합계::GTE]', String(b.min)]] : [['cond[종업원합계::GTE]', String(b.min)], ['cond[종업원합계::LTE]', String(b.max)]])));
    const regionR = REGIONS.map((rg) => add(sumOld([['cond[시도명::LIKE]', rg]])));
    const seollipR = SEOLLIP.map((v) => add(sumOld([['cond[설립구분::EQ]', v]])));
    // 형제 코드(같은 세분류) — 최대 10개
    const sibs = codepage.siblings(code).slice(0, 12);
    const sibR = sibs.map((s) => add(codepage.to10th(s.code).map((oc) => () => odCount([['cond[대표업종::EQ]', oc]]))));

    const out = await runLimited(jobs, 6);
    const sum = ([a, b]) => out.slice(a, b).reduce((x, y) => x + (y || 0), 0);

    const total = sum(totalR);
    const scale = SCALES.map((v, i) => ({ label: v, count: sum(scaleR[i]) }));
    const employee = EMP_BUCKETS.map((b, i) => ({ label: b.label, count: sum(empR[i]) }));
    const region = REGIONS.map((rg, i) => ({ label: REGION_LABEL[rg], count: sum(regionR[i]) })).sort((a, b) => b.count - a.count);
    let seollip = SEOLLIP.map((v, i) => ({ label: v, count: sum(seollipR[i]) }));
    const seollipSum = seollip.reduce((x, y) => x + y.count, 0);
    if (total - seollipSum > 0) seollip.push({ label: '기타', count: total - seollipSum });
    seollip = seollip.filter((s) => s.count > 0).sort((a, b) => b.count - a.count);
    const siblings = sibs.map((s, i) => ({ code: s.code, name: s.name, count: sum(sibR[i]), current: s.code === code })).sort((a, b) => b.count - a.count);

    const data = { ok: true, code, oldCodes, total, scale, employee, region, seollip, siblings };
    feasibilityCache.set(code, { ts: Date.now(), data });
    res.json(data);
  } catch (e) {
    const reason = /등록되지 않은/.test(String(e.message)) ? 'dataset_not_activated' : 'fetch_error';
    res.status(502).json({ ok: false, reason, message: String(e.message || e) });
  }
});

// 인증키 설정 여부만 클라이언트에 알림(키 값은 노출하지 않음)
app.get('/api/factory/status', (req, res) => {
  // caps: 현재 데이터셋으로 가능한 검색 종류. 클라이언트가 이걸 보고 탭을 켜고 끈다.
  res.json({
    // 자체 DB만 있어도 업종코드·생산품·회사명 검색은 된다(실시간 상세조회만 인증키가 필요)
    enabled: !!FACTORY_KEY || factorydb.isReady(),
    caps: CAPS,
    source: factorydb.isReady() ? 'local' : 'portal',
    local: (() => {
      const l = factorydb.stats();
      return l && l.ready ? { total: l.total, codes: l.codes, updated: l.updated } : null;
    })(),
    dataset: { total: FACTORY_DATASET.total || null, detailed: !!FACTORY_DATASET.detailed },
  });
});

// robots.txt — 검색엔진·AI 크롤러 모두 허용, sitemap 안내
app.get('/robots.txt', (req, res) => {
  const base = siteUrl(req);
  res.type('text/plain').send(
    [
      'User-agent: *',
      'Allow: /',
      // API 엔드포인트는 크롤 대상이 아님(수집 실패로 잡히는 것 방지, 크롤 예산 절약)
      'Disallow: /api/',
      '',
      '# AI 답변 엔진 크롤러 명시적 허용',
      'User-agent: GPTBot',
      'Allow: /',
      'User-agent: OAI-SearchBot',
      'Allow: /',
      'User-agent: ChatGPT-User',
      'Allow: /',
      'User-agent: ClaudeBot',
      'Allow: /',
      'User-agent: Claude-Web',
      'Allow: /',
      'User-agent: PerplexityBot',
      'Allow: /',
      'User-agent: Google-Extended',
      'Allow: /',
      'User-agent: Yeti', // 네이버
      'Allow: /',
      '',
      `Sitemap: ${base}/sitemap.xml`,
      '',
    ].join('\n')
  );
});

// sitemap.xml — 홈 + 전체 상세 페이지 (네이버 서치어드바이저용, 그대로 유지)
// sitemap-google.xml — 구글에서 noindex 한 상세 페이지를 뺀 목록 (구글 서치콘솔에는 이것만 제출)
//   구글은 사이트맵에 noindex 페이지가 있으면 "제출된 URL에 noindex" 경고를 띄우고,
//   색인할 가치가 있는 페이지가 무엇인지 신호가 흐려진다.
function buildSitemap(base, skip) {
  const today = new Date().toISOString().slice(0, 10);
  const url = (loc, freq, pri) =>
    `  <url><loc>${base}${loc}</loc><lastmod>${today}</lastmod><changefreq>${freq}</changefreq><priority>${pri}</priority></url>\n`;
  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;
  xml += url('/', 'weekly', '1.0');
  xml += url('/guide', 'weekly', '0.9');
  for (const g of require('./guides').SLUGS()) xml += url(`/guide/${g}`, 'monthly', '0.9');
  // 전 페이지를 제출한다(네이버용). 한때 본문 길이 600자 기준으로 걸러봤으나 근거가 없었다 —
  // 구글이 실제로 색인한 페이지를 확인해보니 /job/2711은 200자, /job/8413은 221자였다.
  const groups = [
    ['upjong', upjongpage.CODES_ALL(), true],
    ['code', codepage.CODES_ALL(), false],
    ['job', jobpage.CODES_ALL(), true],
    ['keco', kecopage.CODES_ALL(), true],
  ];
  for (const [kind, codes, hasIndex] of groups) {
    if (hasIndex) xml += url(`/${kind}`, 'weekly', '0.9');
    if (skip.has(kind)) continue;
    for (const code of codes) xml += url(`/${kind}/${code}`, 'monthly', '0.7');
  }
  for (const p of ['about', 'privacy', 'terms']) xml += url(`/${p}`, 'yearly', '0.3');
  xml += `</urlset>\n`;
  return xml;
}
app.get('/sitemap.xml', (req, res) => {
  res.type('application/xml').send(buildSitemap(siteUrl(req), new Set()));
});
app.get('/sitemap-google.xml', (req, res) => {
  res.type('application/xml').send(buildSitemap(siteUrl(req), GOOGLE_NOINDEX_DETAIL));
});

// 국세청 업종코드(6자리) 전용 페이지 — "업종코드" 검색 의도(세금·경비율)에 직접 대응
const upjongpage = require('./upjongpage'); // 주입은 wire.js에서 이미 끝났다
app.get('/upjong', (req, res) => res.type('html').send(upjongpage.renderUpjongIndex(siteUrl(req))));
app.get('/upjong/:code', (req, res) => {
  const html = upjongpage.renderUpjongPage(String(req.params.code || '').trim(), siteUrl(req));
  if (!html) return res.status(404).type('html').send('<meta charset="utf-8"><p>존재하지 않는 업종코드입니다. <a href="/upjong">업종코드 목록</a></p>');
  res.type('html').send(html);
});

// 사이트 소개·개인정보처리방침·이용약관 (광고 심사 필수 페이지)
const sitepages = require('./sitepages'); // 주입은 wire.js에서 이미 끝났다
// 데이터 해설(/guide) — 구글에 색인시키는 고유 집계 페이지
const guides = require('./guides');
app.get('/guide', (req, res) => res.type('html').send(guides.renderIndex(siteUrl(req))));
app.get('/guide/:slug', (req, res) => {
  const html = guides.renderGuide(String(req.params.slug || ''), siteUrl(req));
  if (!html) return res.status(404).type('html').send('<p>없는 페이지입니다. <a href="/guide">해설 목록</a></p>');
  res.type('html').send(html);
});
app.get('/about', (req, res) => res.type('html').send(sitepages.renderAbout(siteUrl(req))));
app.get('/privacy', (req, res) => res.type('html').send(sitepages.renderPrivacy(siteUrl(req))));
app.get('/terms', (req, res) => res.type('html').send(sitepages.renderTerms(siteUrl(req))));

// 직업분류(KSCO) 인덱스·코드별 SSR 페이지
app.get('/job', (req, res) => {
  res.type('html').send(jobpage.renderJobIndex(siteUrl(req)));
});
app.get('/job/:code', (req, res) => {
  const code = String(req.params.code || '').trim();
  const html = jobpage.renderJobPage(code, siteUrl(req));
  if (!html) return res.status(404).type('html').send('<meta charset="utf-8"><p>존재하지 않는 직업분류코드입니다. <a href="/job">직업분류 목록</a></p>');
  res.type('html').send(html);
});

// 고용직업분류(KECO) 인덱스·코드별 SSR 페이지
app.get('/keco', (req, res) => {
  res.type('html').send(kecopage.renderKecoIndex(siteUrl(req)));
});
app.get('/keco/:code', (req, res) => {
  const html = kecopage.renderKecoPage(String(req.params.code || '').trim(), siteUrl(req));
  if (!html) return res.status(404).type('html').send('<meta charset="utf-8"><p>존재하지 않는 고용직업분류 코드입니다. <a href="/keco">목록</a></p>');
  res.type('html').send(html);
});

// 산업분류코드별 SSR 페이지
app.get('/code/:code', (req, res) => {
  const code = String(req.params.code || '').trim();
  const html = codepage.renderCodePage(code, siteUrl(req));
  if (!html) return res.status(404).type('html').send('<meta charset="utf-8"><p>존재하지 않는 산업분류코드입니다. <a href="/">홈으로</a></p>');
  res.type('html').send(html);
});

// llms.txt — AI/LLM이 사이트 구조·데이터·인용법을 이해하도록 돕는 요약(신흥 표준)
app.get('/llms.txt', (req, res) => {
  const base = siteUrl(req);
  res.type('text/plain').send(
`# 산업분류코드·직업분류코드 조회

> 한국의 공식 분류체계(산업·직업)를 코드별로 조회하는 무료 웹 서비스. 통계청·국세청·고용노동부·한국산업단지공단의 공개 데이터를 코드 단위로 통합해 제공한다. 모든 수치는 원자료에서 직접 유래하며 추정값을 사용하지 않는다.

## 제공 분류체계
- 한국표준산업분류(KSIC) 11차 — 2,038개 분류(세세분류 1,205개). 경로: ${base}/code/{5자리코드}
- 한국표준직업분류(KSCO) 8차 — 1,999개 분류. 경로: ${base}/job/{코드}
- 한국고용직업분류(KECO) 2025 — 677개 분류. 경로: ${base}/keco/{코드}

## 각 산업분류코드 페이지에서 확인 가능한 정보
- 분류명·영문명·계층 경로(대분류>중분류>소분류>세분류>세세분류)
- 공식 해설: 정의, 포함(예시) 활동, 제외 활동과 해당 코드
- 10차↔11차 신구연계 코드(개정 전후 대응)
- 국세청 업종코드 연계 및 단순경비율(일반/초과)·기준경비율 (2025년 귀속)
- 사업종류별 산재보험료율 (2026년도 고시, 근사값)
- 중소기업기본법상 중소기업·소기업 평균매출액 규모 기준
- 색인어(해당 코드로 분류되는 구체적 물품·활동명)
- 관련 분류: 같은 세분류 내 형제 코드, 이 코드를 제외 항목으로 지목하는 분류

## 부가 기능
- 물품명·업종명 검색: 색인어 30,079건 기반(정확한 업종명을 몰라도 물건 이름으로 조회)
- 전국 등록공장 검색: 회사명(실시간) / 생산품·원자재·지역(2024년 말 기준 자료)
- 사업성 검토: 업종별 전국 공장 수, 지역·규모·고용 분포 (공급 측 통계이며 매출·수요 데이터는 제공하지 않음)

## 인용 시 유의사항
- "공장 수"는 등록공장(주업종 기준) 수로 공급·경쟁 밀도의 대리지표이며 시장 수요·매출이 아니다.
- 경비율은 종합소득세 추계신고용 세무상 비율이며 실제 마진율이 아니다. (100-경비율)을 마진으로 계산하지 말 것.
- 산재보험료율은 근로복지공단 사업종류 기준 근사값이며, 정확한 요율은 사업종류 예시표를 따른다.
- 중소기업 규모 기준은 '평균매출액등' 기준으로 지원·규제 판정용이며 업종 평균매출이 아니다.
- 공장 데이터는 대표업종(주업종) 기준이므로 부업종으로 해당 품목을 생산하는 업체는 포함되지 않는다.

## 데이터 출처
- 통계청 통계분류포털(kssc.kostat.go.kr): KSIC 11차, KSCO 8차, KECO 2025, 분류 해설, 색인어, 신구연계
- 국세청: 업종코드-표준산업분류 연계표, 기준·단순경비율(2025년 귀속)
- 고용노동부: 사업종류별 산재보험료율(2026년도 고시)
- 중소기업기본법 시행령 별표1(2025.10.1)·별표3(2025.9.1)
- 한국산업단지공단: 전국등록공장현황, 공장등록생산정보

## 갱신 주기
- 통계청 분류 자료: 반기(1월·7월) 자동 재수집
- 공장 데이터셋: 연 1회 갱신 시 자동 감지

사이트: ${base}/
사이트맵: ${base}/sitemap.xml
`
  );
});

// 정식 URL(canonical/OG)을 주입해 index.html 제공 — 크롤러가 정적 메타를 읽도록
function serveIndex(req, res) {
  // 광고가 꺼져 있으면 빈 "추천 상품" 상자를 통째로 뺀다(심사관에게 빈 광고칸이 보이지 않게)
  const base = codepage.adSideHtml()
    ? INDEX_HTML
    : INDEX_HTML.replace(/<aside class="side side-right">[\s\S]*?%%AD_SIDE%%[\s\S]*?<\/aside>/, '');
  res.type('html').send(
    base
      .replace(/%%SITE_URL%%/g, siteUrl(req))
      .replace('%%HEADER%%', codepage.headerNavHtml('home'))
      .replace('%%HEADER_CSS%%', codepage.HEADER_CSS)
      .replace('%%SECTIONS%%', codepage.sectionsNavHtml())
      .replace('%%SIDENAV%%', codepage.sideNavHtml())
      .replace('%%AD_SIDE%%', codepage.adSideHtml())
      .replace('%%AD_SLOT%%', codepage.adSlotHtml())
  );
}
app.get('/', serveIndex);
app.get('/index.html', serveIndex);

app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));

app.listen(PORT, () => {
  console.log(`ksic-search listening on :${PORT} (factory API: ${FACTORY_KEY ? 'on' : 'off'}, site: ${SITE_URL || 'auto'})`);
  // 공장 검색이 어느 자료로 돌고 있는지 — 자체 DB가 안 열리면 조용히 포털로 넘어가므로 분명히 남긴다
  const fdb = factorydb.stats();
  console.log(fdb && fdb.ready
    ? `공장 검색: 자체 DB (${fdb.total.toLocaleString()}곳 · 업종코드 ${fdb.codes}종 · 수집 ${fdb.updated})`
    : `공장 검색: 공공데이터포털 파일데이터 (자체 DB 미사용 — ${fdb ? fdb.reason : 'unknown'})`);
});
