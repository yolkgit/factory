// 포털 파일데이터(odcloud 15105482)의 회사명·주소를 전수 받아 같은 DB에 넣는다.
//
// 왜 필요한가
//   실시간 API 수집(scripts/collect-factories.js)은 회사명 부분일치 키워드로 긁는 방식이라,
//   상호에 법인 표기가 없는 개인사업체가 빠진다. 어떤 키워드를 더 넣어야 할지 알려면
//   '전체 명단'이 필요한데, 그 명단 역할을 하는 것이 이 파일데이터다.
//   업종코드는 없지만(그래서 축소 사고가 났다) 회사명과 주소는 남아 있다.
//
// 사용: node scripts/fetch-file-companies.js [--limit 300]
//   받은 뒤 scripts/suggest-keywords.js 로 빠진 업체의 공통 토큰을 뽑는다.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const DB_PATH = process.env.FACTORY_DB_PATH || path.join(ROOT, 'data', 'factories.db');
const DATASET = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'factory-dataset.json'), 'utf8'));
const BASE = `https://api.odcloud.kr/api/15105482/v1/${DATASET.uddi}`;
const PER_PAGE = 1000;

function loadEnv() {
  const f = path.join(ROOT, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    if (!process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
}

function openDb() {
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS file_company (
      seq       TEXT PRIMARY KEY,   -- 파일데이터의 '순번'
      cmpny_nm  TEXT NOT NULL,
      adres     TEXT,
      product   TEXT,
      irstt_nm  TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_file_cmpny ON file_company(cmpny_nm);
    CREATE TABLE IF NOT EXISTS file_fetch_state (
      k TEXT PRIMARY KEY,
      v TEXT
    );
  `);
  return db;
}

const getState = (db, k, d) => {
  const r = db.prepare('SELECT v FROM file_fetch_state WHERE k = ?').get(k);
  return r ? r.v : d;
};
const setState = (db, k, v) =>
  db.prepare('INSERT INTO file_fetch_state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));

async function fetchPage(key, page) {
  const qs = new URLSearchParams({ serviceKey: key, page: String(page), perPage: String(PER_PAGE) });
  const r = await fetch(`${BASE}?${qs}`, { signal: AbortSignal.timeout(30000) });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(text.slice(0, 200)); }
  if (data.code && data.code < 0) throw new Error(data.msg || '조회 실패');
  return { rows: data.data || [], total: Number(data.totalCount || 0) };
}

async function main() {
  loadEnv();
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--limit');
  const callLimit = i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : 300;

  const key = process.env.FACTORY_API_KEY || '';
  if (!key) { console.error('FACTORY_API_KEY 가 없습니다.'); process.exitCode = 1; return; }

  const db = openDb();
  const up = db.prepare('INSERT OR REPLACE INTO file_company(seq, cmpny_nm, adres, product, irstt_nm) VALUES(?,?,?,?,?)');
  let page = Number(getState(db, 'next_page', '1'));
  let calls = 0;
  let total = Number(getState(db, 'total', '0')) || null;

  console.log(`파일데이터 회사명 수집 — ${page}페이지부터, 이번 실행 최대 ${callLimit}회 호출`);

  while (calls < callLimit) {
    let res;
    try {
      res = await fetchPage(key, page);
      calls += 1;
    } catch (e) {
      console.error(`\n${page}페이지 실패: ${e.message.slice(0, 160)}`);
      break;
    }
    if (total == null || !total) { total = res.total; setState(db, 'total', total); }
    if (!res.rows.length) { setState(db, 'done', '1'); console.log('\n마지막 페이지까지 받았습니다.'); break; }

    for (const r of res.rows) {
      const seq = String(r['순번'] ?? '').trim() || `p${page}:${r['회사명'] ?? ''}:${r['공장주소'] ?? ''}`;
      if (!r['회사명']) continue;
      up.run(seq, r['회사명'], r['공장주소'] || '', r['생산품'] || '', r['단지명'] || '');
    }
    page += 1;
    setState(db, 'next_page', page);
    const have = db.prepare('SELECT COUNT(*) n FROM file_company').get().n;
    const pages = total ? Math.ceil(total / PER_PAGE) : '?';
    process.stdout.write(`\r${page - 1}/${pages} 페이지 · 누적 ${have.toLocaleString()}건 · 호출 ${calls}   `);
    if (total && page > Math.ceil(total / PER_PAGE)) { setState(db, 'done', '1'); console.log('\n전부 받았습니다.'); break; }
  }

  const have = db.prepare('SELECT COUNT(*) n FROM file_company').get().n;
  const uniq = db.prepare('SELECT COUNT(DISTINCT cmpny_nm) n FROM file_company').get().n;
  console.log(`\n파일데이터 ${have.toLocaleString()}건 (회사명 ${uniq.toLocaleString()}개) · 전체 ${total ? total.toLocaleString() : '?'}`);
  if (getState(db, 'done', '') !== '1') console.log('아직 남았습니다 — 같은 명령을 다시 실행하면 이어서 받습니다.');
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('PRAGMA journal_mode = DELETE');
  } catch {}
  db.close();
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
