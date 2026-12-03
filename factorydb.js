// 자체 수집한 전국 공장 DB(data/factories.db)를 읽어 검색한다.
//
// 왜 자체 DB인가
//   공공데이터포털이 전국등록공장현황 파일데이터를 37필드 → 5필드로 축소 교체해
//   '대표업종'이 사라지면서 업종코드 검색이 불가능해졌다. 실시간 API(B550624)에서
//   전수 수집해 두면 포털의 자료 교체에 좌우되지 않고, 부업종 코드까지 검색할 수 있다.
//   DB를 만드는 쪽은 scripts/collect-factories.js.
//
// 파일이 없거나 비어 있으면 isReady()가 false가 되고, 서버는 기존 포털 경로를 쓴다.
const fs = require('fs');
const path = require('path');

const DB_PATH = process.env.FACTORY_DB_PATH || path.join(__dirname, 'data', 'factories.db');

let db = null;
let info = null;        // 열기 결과: { ready, total, codes } 또는 { ready:false, reason }
let countCache = null;  // 건수는 수집으로 늘어나므로 짧게만 캐시한다
let countAt = 0;
const COUNT_TTL = 60 * 1000;

function open() {
  if (info) return db;
  try {
    if (!fs.existsSync(DB_PATH)) { info = { ready: false, reason: 'no_file' }; return null; }
    const { DatabaseSync } = require('node:sqlite');
    let d;
    try {
      d = new DatabaseSync(DB_PATH, { readOnly: true });
    } catch {
      // WAL 모드 DB는 -shm 이 없으면 읽기전용 열기가 실패한다. 쓰기 가능하게 한 번 더 시도.
      d = new DatabaseSync(DB_PATH);
    }
    // 수집 스크립트가 쓰는 동안 잠금이 겹친다. 즉시 실패하지 말고 기다린다.
    try { d.exec('PRAGMA busy_timeout = 5000'); } catch {}
    const total = d.prepare('SELECT COUNT(*) n FROM factory').get().n;
    if (!total) { d.close(); info = { ready: false, reason: 'empty' }; return null; }
    const codes = d.prepare('SELECT COUNT(DISTINCT code) n FROM factory_induty').get().n;
    const updated = d.prepare('SELECT MAX(updated_at) v FROM factory').get().v || '';
    db = d;
    info = { ready: true, total, codes, updated: String(updated).slice(0, 10) };
    return db;
  } catch (e) {
    info = { ready: false, reason: String(e.message || e).slice(0, 200) };
    return null;
  }
}

function isReady() { open(); return !!(info && info.ready); }

// 건수를 기동 시점 값으로 굳히면, 수집으로 DB가 늘어난 뒤에도 서버가 낡은 수를 보고한다
// (검색 자체는 열린 핸들로 실제 DB를 읽으므로 최신이다). 짧은 캐시를 두고 다시 센다.
function stats() {
  const d = open();
  if (!d) return info;
  const now = Date.now();
  if (countCache && now - countAt < COUNT_TTL) return countCache;
  try {
    const total = d.prepare('SELECT COUNT(*) n FROM factory').get().n;
    const codes = d.prepare('SELECT COUNT(DISTINCT code) n FROM factory_induty').get().n;
    const updated = d.prepare('SELECT MAX(updated_at) v FROM factory').get().v || '';
    countCache = { ready: true, total, codes, updated: String(updated).slice(0, 10) };
    countAt = now;
    return countCache;
  } catch {
    return info;   // 수집 중 잠금 등으로 실패하면 기동 시점 값으로 답한다
  }
}

// 자체 DB로 가능한 검색. 원자재·공장규모는 실시간 API가 주지 않으므로 여전히 불가.
function caps() {
  if (!isReady()) return null;
  return { code: true, product: true, material: false, company: true, region: true, feasibility: false };
}

// LIKE 와일드카드가 섞인 입력을 그대로 넣으면 의도하지 않은 매칭이 된다
const likeArg = (v) => `%${String(v).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

// API가 같은 공장을 업종별로 나눠 주면서 생산품·업종명을 반복 연결해 보내는 경우가 있다
// (예: "하수도관, PVC관, 제설제, 하수도관, PVC관, 제설제"). 중복 항목을 걷어낸다.
function dedupList(v) {
  const seen = new Set();
  return String(v || '')
    .split(/\s*,\s*/)
    .map((s) => s.trim())
    .filter((s) => s && !seen.has(s) && seen.add(s))
    .join(', ');
}

function toItem(r) {
  const no = String(r.manage_no || '');
  return {
    cmpnyNm: r.cmpny_nm || '',
    rprsntvNm: r.rprsntv_nm || '',
    indutyNm: dedupList(r.induty_nm),
    indutyCodes: dedupList(r.induty_codes),
    repIndutyCode: r.rep_induty_code || '',
    mainProductCn: dedupList(r.main_product),
    irsttNm: r.irstt_nm || '',
    adres: r.adres || '',
    sido: r.sido || '',
    emp: r.emp || '',
    tel: r.tel || '',
    fax: r.fax || '',
    // 'x:' 로 시작하는 값은 공장등록번호가 없어 회사명+주소로 대신 만든 내부 키다
    fctryManageNo: no.startsWith('x:') ? '' : no,
    mgmtOrg: r.mgmt_org || '',
    firstRegistDe: r.first_regist_de || '',
    homepage: r.homepage || '',
    // 실시간 API가 주지 않는 항목 — 클라이언트 렌더링을 그대로 쓰도록 빈 값으로 채운다
    jibunAdres: '', corpAdres: '', sigungu: '', material: '', scale: '',
    fctryGubun: '', seollip: '', ipju: '', boyu: '', registGubun: '', registDe: '',
    firstApprDe: '', knowledgeCenter: '', useArea: '', jimok: '',
    empM: null, empF: null,
  };
}

function search({ indutyCode = '', cmpnyNm = '', product = '', sido = '', pageNo = 1, perPage = 20 }) {
  const d = open();
  if (!d) return null;
  const where = [];
  const args = [];
  // 쉼표로 여러 코드를 받는다. 11차 코드 하나가 10차 여러 코드로 갈라지는 경우
  // 포털 파일데이터는 '대표업종::EQ' 단일 비교뿐이어서 첫 코드만 썼지만, 자체 DB는 전부 본다.
  const codes = String(indutyCode).split(/[,\s]+/).map((c) => c.trim()).filter(Boolean);
  if (codes.length) {
    // 대표업종만이 아니라 부업종으로도 걸리게 한다 — 축소 전 파일데이터보다 넓은 검색
    where.push(`EXISTS (SELECT 1 FROM factory_induty i WHERE i.manage_no = f.manage_no
                        AND i.code IN (${codes.map(() => '?').join(',')}))`);
    args.push(...codes);
  }
  if (cmpnyNm) { where.push("f.cmpny_nm LIKE ? ESCAPE '\\'"); args.push(likeArg(cmpnyNm)); }
  if (product) { where.push("f.main_product LIKE ? ESCAPE '\\'"); args.push(likeArg(product)); }
  if (sido) { where.push("f.adres LIKE ? ESCAPE '\\'"); args.push(likeArg(sido)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const total = d.prepare(`SELECT COUNT(*) n FROM factory f ${w}`).get(...args).n;
  const per = Math.min(100, Math.max(1, Number(perPage) || 20));
  const page = Math.max(1, Number(pageNo) || 1);
  const rows = d
    .prepare(`SELECT * FROM factory f ${w} ORDER BY f.cmpny_nm, f.manage_no LIMIT ? OFFSET ?`)
    .all(...args, per, (page - 1) * per);
  return { total, items: rows.map(toItem), pageNo: page, perPage: per };
}

// 업종코드별 공장 수 — UI에서 "이 코드에 N곳" 같은 안내에 쓴다
function countByCode(code) {
  const d = open();
  if (!d) return null;
  return d.prepare('SELECT COUNT(DISTINCT manage_no) n FROM factory_induty WHERE code = ?').get(String(code).trim()).n;
}

module.exports = { isReady, stats, caps, search, countByCode, DB_PATH };
