// 공장등록생산정보 API(B550624)를 회사명 부분일치로 순회해 전국 공장을 자체 DB에 모은다.
//
// 왜 필요한가
//   공공데이터포털이 전국등록공장현황 파일데이터(odcloud 15105482)를 37필드에서 5필드로
//   축소 교체해 '대표업종'이 사라졌다. 그 결과 업종코드 기업검색·원자재 필터·사업성 검토가
//   전부 불가능해졌다(scripts/check-factory-dataset.js 주석 참고).
//   한편 이 실시간 API는 회사명 부분일치를 지원하고 업종코드를 전부(부업종까지) 주므로,
//   한 번 전수 수집해 색인을 만들면 포털의 자료 변경에 더는 좌우되지 않는다.
//
// 사용
//   node scripts/collect-factories.js            오늘 한도만큼 수집(중단 지점에서 재개)
//   node scripts/collect-factories.js --status    진행 상황만 출력
//   node scripts/collect-factories.js --limit 500 오늘 쓸 호출 수 지정(기본 950)
//   node scripts/collect-factories.js --add 공업사 --add 산업   수집 키워드 추가
//   node scripts/collect-factories.js --restart   등록된 키워드를 처음부터 다시 받는다
//                                                 (정기 갱신 — 새 공장·폐업·업종코드 변경 반영)
//
// 일일 트래픽 한도(개발계정 기본 1000회)를 넘기면 그날 남은 호출이 모두 실패하므로
// 호출 수를 날짜별로 DB에 기록하고 한도 전에 멈춘다.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
// 다른 스크립트·서버와 같은 변수를 쓴다(시험용 DB로 돌릴 때 필요)
const DB_PATH = process.env.FACTORY_DB_PATH || path.join(ROOT, 'data', 'factories.db');
const BASE = 'https://apis.data.go.kr/B550624/fctryRegistInfo/getFctryPrdctnService_v2';

// 법인 표기는 상호에 거의 반드시 들어가므로 이 몇 개로 대부분이 걸린다.
// (주)=143,777건 / 주식회사=31,067건 — 전체 약 21만 건의 80%
const SEED = [
  '(주)', '주식회사', '㈜', '유한회사', '(유)', '유한책임회사',
  '농업회사법인', '영농조합법인', '협동조합', '(합)', '(재)', '(사)',
];

// .env 직접 읽기 — 이 스크립트는 컨테이너 밖에서도 돌린다
function loadEnv() {
  const f = path.join(ROOT, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const v = m[2].trim().replace(/^["']|["']$/g, '');
    if (!process.env[m[1]]) process.env[m[1]] = v;
  }
}

function openDb() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  // 서버가 같은 DB를 읽고 있으므로 잠금이 겹친다. 즉시 실패하지 말고 기다린다.
  db.exec('PRAGMA busy_timeout = 15000');
  // journal 모드는 기본(DELETE)을 쓴다. WAL 로 두면 -wal/-shm 이 남고,
  // 서버가 이 DB를 읽기전용으로 열 때 -shm 을 만들 수 없어 실패한다.
  // 이미 WAL 로 바뀐 DB는 되돌린다 — 서버가 열고 있으면 막히므로 실패해도 넘어간다.
  try {
    const m = db.prepare('PRAGMA journal_mode').get().journal_mode;
    if (String(m).toLowerCase() === 'wal') {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.exec('PRAGMA journal_mode = DELETE');
    }
  } catch (e) {
    console.error(`journal 모드를 되돌리지 못했습니다(${e.message}).`);
    console.error('수집은 계속합니다. 끝난 뒤 서버를 멈춘 상태에서 npm run fix-db-journal 로 정리하세요.');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS factory (
      manage_no       TEXT PRIMARY KEY,
      cmpny_nm        TEXT NOT NULL,
      rprsntv_nm      TEXT,
      induty_nm       TEXT,
      induty_codes    TEXT,
      rep_induty_code TEXT,
      main_product    TEXT,
      irstt_nm        TEXT,
      adres           TEXT,
      sido            TEXT,
      tel             TEXT,
      fax             TEXT,
      emp             TEXT,
      first_regist_de TEXT,
      mgmt_org        TEXT,
      homepage        TEXT,
      updated_at      TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_factory_cmpny   ON factory(cmpny_nm);
    CREATE INDEX IF NOT EXISTS ix_factory_product ON factory(main_product);
    CREATE INDEX IF NOT EXISTS ix_factory_sido    ON factory(sido);

    -- 업종코드 역색인. 한 공장이 여러 코드를 가지므로 별 테이블로 둔다(부업종 검색의 근거).
    CREATE TABLE IF NOT EXISTS factory_induty (
      manage_no TEXT NOT NULL,
      code      TEXT NOT NULL,
      is_rep    INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (manage_no, code)
    );
    CREATE INDEX IF NOT EXISTS ix_induty_code ON factory_induty(code);

    CREATE TABLE IF NOT EXISTS collect_keyword (
      keyword     TEXT PRIMARY KEY,
      total       INTEGER,
      next_page   INTEGER NOT NULL DEFAULT 1,
      done        INTEGER NOT NULL DEFAULT 0,
      added_at    TEXT,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS collect_calls (
      day   TEXT PRIMARY KEY,
      calls INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
}

const today = () => new Date().toISOString().slice(0, 10);

function callsToday(db) {
  const r = db.prepare('SELECT calls FROM collect_calls WHERE day = ?').get(today());
  return r ? r.calls : 0;
}
function bumpCalls(db, n = 1) {
  db.prepare(`INSERT INTO collect_calls(day, calls) VALUES(?, ?)
              ON CONFLICT(day) DO UPDATE SET calls = calls + ?`).run(today(), n, n);
}

const LIMIT_ERR = /LIMITED_NUMBER_OF_SERVICE_REQUESTS|SERVICE_ACCESS_DENIED|TRAFFIC/i;

// 호출 1회. 반환 { items, total } 또는 throw.
async function fetchPage(key, keyword, pageNo, rows) {
  const qs = new URLSearchParams({
    serviceKey: key, type: 'JSON', pageNo: String(pageNo),
    numOfRows: String(rows), cmpnyNm: keyword,
  });
  const r = await fetch(`${BASE}?${qs}`, { signal: AbortSignal.timeout(30000) });
  const text = await r.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // 인증키·한도 오류는 XML로 온다
    const e = new Error(text.slice(0, 300));
    e.quota = LIMIT_ERR.test(text);
    throw e;
  }
  const body = data.response?.body || {};
  const head = data.response?.header || {};
  if (head.resultCode && head.resultCode !== '00') {
    const e = new Error(`${head.resultCode} ${head.resultMsg || ''}`);
    e.quota = LIMIT_ERR.test(String(head.resultMsg) + String(head.resultCode));
    throw e;
  }
  const raw = body.items?.item ?? body.items ?? [];
  return {
    items: (Array.isArray(raw) ? raw : [raw]).filter(Boolean),
    total: Number(body.totalCount || 0),
  };
}

// 업종코드는 "20499, 21301, 29192" 같은 쉼표 목록으로 온다
// 주소 첫 토큰을 시도로 쓰되, 시도명 꼴이 아니면 버린다. 시도 없이 도로명으로
// 시작하는 주소가 섞여 있어 '분성로569번길' 같은 값이 지역 분포에 올라왔다.
// 개칭 전 표기는 현행 표기로 맞춘다(확실한 것만 — 모르는 통폐합은 손대지 않는다).
const SIDO_RENAME = new Map([['강원도', '강원특별자치도'], ['전라북도', '전북특별자치도']]);
function sidoOf(adres) {
  const t = String(adres || '').trim().split(/\s+/)[0] || '';
  if (!/^[가-힣]{2,10}(도|시)$/.test(t)) return '';
  return SIDO_RENAME.get(t) || t;
}

function splitCodes(v) {
  return String(v || '').split(/[,\s]+/).map((s) => s.trim()).filter((s) => /^\d{3,5}$/.test(s));
}

function makeUpsert(db) {
  const up = db.prepare(`
    INSERT INTO factory (manage_no, cmpny_nm, rprsntv_nm, induty_nm, induty_codes, rep_induty_code,
                         main_product, irstt_nm, adres, sido, tel, fax, emp, first_regist_de,
                         mgmt_org, homepage, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(manage_no) DO UPDATE SET
      cmpny_nm=excluded.cmpny_nm, rprsntv_nm=excluded.rprsntv_nm, induty_nm=excluded.induty_nm,
      induty_codes=excluded.induty_codes, rep_induty_code=excluded.rep_induty_code,
      main_product=excluded.main_product, irstt_nm=excluded.irstt_nm, adres=excluded.adres,
      sido=excluded.sido, tel=excluded.tel, fax=excluded.fax, emp=excluded.emp,
      first_regist_de=excluded.first_regist_de, mgmt_org=excluded.mgmt_org,
      homepage=excluded.homepage, updated_at=excluded.updated_at
  `);
  const upCode = db.prepare(`INSERT INTO factory_induty(manage_no, code, is_rep) VALUES(?,?,?)
                             ON CONFLICT(manage_no, code) DO UPDATE SET is_rep = MAX(is_rep, excluded.is_rep)`);
  const now = new Date().toISOString();

  return function save(items) {
    let saved = 0;
    for (const it of items) {
      const adres = it.rnAdres || it.adres || '';
      // 공장관리번호가 식별자. 없으면 회사명+주소로 대신한다(중복 적재 방지).
      const no = String(it.fctryManageNo || '').trim()
        || `x:${it.cmpnyNm || ''}|${adres}`.replace(/\s+/g, '');
      if (!it.cmpnyNm) continue;
      const rep = String(it.rprsntvIndutyCode || '').trim();
      up.run(no, it.cmpnyNm, it.rprsntvNm || '', it.indutyNm || '', it.indutyCodes || '', rep,
        it.mainProductCn || '', it.irsttNm || '', adres,
        sidoOf(adres), it.cmpnyTelno || '', it.cmpnyFxnum || '',
        it.allEmplyCo || '', it.frstFctryRegistDe || '', it.cvplChrgOrgnztNm || '',
        it.hmpadr || '', now);
      const codes = new Set([...splitCodes(it.indutyCodes), ...splitCodes(rep)]);
      for (const c of codes) upCode.run(no, c, c === rep ? 1 : 0);
      saved += 1;
    }
    return saved;
  };
}

function stats(db) {
  const f = db.prepare('SELECT COUNT(*) n FROM factory').get().n;
  const c = db.prepare('SELECT COUNT(DISTINCT code) n FROM factory_induty').get().n;
  const withCode = db.prepare('SELECT COUNT(DISTINCT manage_no) n FROM factory_induty').get().n;
  return { factories: f, codes: c, withCode };
}

function printStatus(db) {
  const s = stats(db);
  console.log(`\n수집 현황  공장 ${s.factories.toLocaleString()}곳 · 업종코드 ${s.codes}종 · 코드 보유 ${s.withCode.toLocaleString()}곳`);
  console.log(`오늘 호출  ${callsToday(db)}회`);
  const rows = db.prepare('SELECT keyword, total, next_page, done FROM collect_keyword ORDER BY done, keyword').all();
  if (!rows.length) { console.log('키워드  (아직 없음)'); return; }
  console.log('\n키워드\t전체건수\t진행\t상태');
  for (const r of rows) {
    const pages = r.total ? Math.ceil(r.total / 1000) : '?';
    console.log(`${r.keyword}\t${r.total ?? '?'}\t${r.next_page - 1}/${pages}\t${r.done ? '완료' : '진행중'}`);
  }
}

async function main() {
  loadEnv();
  const argv = process.argv.slice(2);
  const arg = (name, def) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
  };
  const adds = argv.reduce((a, v, i) => (v === '--add' && argv[i + 1] ? [...a, argv[i + 1]] : a), []);
  const dailyLimit = Number(arg('limit', 950));
  const rows = Number(arg('rows', 1000));

  const db = openDb();

  // 키워드 등록(시드 + 사용자 추가)
  const ins = db.prepare('INSERT OR IGNORE INTO collect_keyword(keyword, added_at) VALUES(?, ?)');
  for (const k of [...SEED, ...adds]) ins.run(k, new Date().toISOString());
  if (adds.length) console.log(`키워드 추가: ${adds.join(', ')}`);

  if (argv.includes('--restart')) {
    // 정기 갱신: 받은 자리 표시를 지워 처음부터 다시 받는다.
    // 기존 레코드는 지우지 않는다 — 덮어쓰기(upsert)로 갱신되고, 중간에 멈춰도 공백이 생기지 않는다.
    const n = db.prepare('UPDATE collect_keyword SET next_page = 1, done = 0, total = NULL, finished_at = NULL').run().changes;
    console.log(`키워드 ${n}개를 처음부터 다시 받도록 되돌렸습니다.`);
  }

  if (argv.includes('--status')) { printStatus(db); db.close(); return; }

  const key = process.env.FACTORY_API_KEY || '';
  if (!key) {
    console.error('FACTORY_API_KEY 가 없습니다. .env 를 확인하세요.');
    process.exitCode = 1; db.close(); return;
  }

  const save = makeUpsert(db);
  let used = callsToday(db);
  console.log(`오늘 사용한 호출 ${used}회 / 한도 ${dailyLimit}회`);
  if (used >= dailyLimit) { console.log('오늘 한도를 모두 썼습니다. 내일 다시 실행하세요.'); printStatus(db); db.close(); return; }

  const queue = db.prepare('SELECT keyword, total, next_page FROM collect_keyword WHERE done = 0 ORDER BY added_at').all();
  let quotaHit = false;
  let savedTotal = 0;

  for (const kw of queue) {
    let page = kw.next_page;
    let total = kw.total;
    while (!quotaHit) {
      if (used >= dailyLimit) { console.log(`\n한도 ${dailyLimit}회 도달 — 중단합니다. 내일 이어서 실행하세요.`); break; }
      let res = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          bumpCalls(db); used += 1;
          res = await fetchPage(key, kw.keyword, page, rows);
          break;
        } catch (e) {
          if (e.quota) {
            console.error(`\n트래픽 한도 초과로 보입니다: ${e.message.slice(0, 120)}`);
            quotaHit = true; break;
          }
          if (attempt === 3) { console.error(`  ${kw.keyword} p${page} 실패(건너뜀): ${e.message.slice(0, 120)}`); break; }
          await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
      }
      if (quotaHit || !res) break;

      if (total == null) {
        total = res.total;
        db.prepare('UPDATE collect_keyword SET total = ? WHERE keyword = ?').run(total, kw.keyword);
      }
      // 페이지 단위로 묶는다. 레코드마다 암묵적 트랜잭션을 쓰면 잠금을 수십만 번 잡아
      // 같은 DB를 읽는 서버 검색이 계속 대기하게 되고, 적재 자체도 느려진다.
      db.exec('BEGIN');
      try {
        savedTotal += save(res.items);
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        console.error(`\n${kw.keyword} p${page} 적재 실패(건너뜀): ${e.message.slice(0, 120)}`);
      }
      const pages = total ? Math.ceil(total / rows) : page;
      process.stdout.write(`\r${kw.keyword}  ${page}/${pages}  (받음 ${res.items.length}, 이번 실행 적재 ${savedTotal.toLocaleString()}, 호출 ${used})   `);

      page += 1;
      db.prepare('UPDATE collect_keyword SET next_page = ? WHERE keyword = ?').run(page, kw.keyword);
      if (res.items.length < rows || page > pages) {
        db.prepare('UPDATE collect_keyword SET done = 1, finished_at = ? WHERE keyword = ?').run(new Date().toISOString(), kw.keyword);
        console.log(`\n${kw.keyword} 완료 (${total?.toLocaleString() ?? '?'}건)`);
        break;
      }
    }
    if (quotaHit || used >= dailyLimit) break;
  }

  printStatus(db);
  const left = db.prepare('SELECT COUNT(*) n FROM collect_keyword WHERE done = 0').get().n;
  console.log(left ? `\n미완 키워드 ${left}개 — 같은 명령을 다시 실행하면 이어서 받습니다.` : '\n모든 키워드 수집 완료.');
  db.close();
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
