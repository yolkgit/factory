// DB의 journal 모드를 기본(DELETE)으로 되돌리고 -wal/-shm 을 정리한다.
//
// 왜 필요한가
//   WAL 모드 DB는 읽을 때도 -shm 파일을 만들 수 있어야 해서, 서버가 읽기전용으로
//   열지 못한다(컨테이너에는 data/ 가 읽기전용으로 마운트된다). 그러면 서버는
//   조용히 포털 경로로 넘어가 업종코드 검색이 다시 멈춘다.
//
// 서버가 DB를 열고 있으면 잠금 때문에 실패하므로, 컨테이너를 멈춘 뒤 실행한다:
//   docker compose stop ksic-search && node scripts/fix-db-journal.js && docker compose start ksic-search
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.FACTORY_DB_PATH || path.join(__dirname, '..', 'data', 'factories.db');

if (!fs.existsSync(DB_PATH)) {
  console.error(`DB가 없습니다: ${DB_PATH}`);
  process.exit(1);
}

const side = ['-wal', '-shm'].map((s) => DB_PATH + s).filter((f) => fs.existsSync(f));
console.log(`DB: ${DB_PATH}`);
console.log(`곁 파일: ${side.length ? side.map((f) => path.basename(f)).join(', ') : '없음'}`);

const db = new DatabaseSync(DB_PATH);
const before = db.prepare('PRAGMA journal_mode').get().journal_mode;
console.log(`현재 journal 모드: ${before}`);
if (String(before).toLowerCase() === 'wal') {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.exec('PRAGMA journal_mode = DELETE');
}
const after = db.prepare('PRAGMA journal_mode').get().journal_mode;
const rows = db.prepare('SELECT COUNT(*) n FROM factory').get().n;
db.close();

const left = ['-wal', '-shm'].map((s) => DB_PATH + s).filter((f) => fs.existsSync(f));
console.log(`정리 후 journal 모드: ${after} · 공장 ${rows.toLocaleString()}곳 · 남은 곁 파일 ${left.length || '없음'}`);
console.log(String(after).toLowerCase() === 'wal'
  ? '아직 WAL 입니다 — 서버가 DB를 열고 있을 수 있습니다. 컨테이너를 멈춘 뒤 다시 실행하세요.'
  : '정상입니다. 서버를 다시 시작하면 자체 DB를 읽습니다.');
