// 데이터 해설 페이지(/guide) — 이 사이트가 가진 공공데이터를 직접 집계해 보여주는 글.
// 상세 페이지 수천 개가 같은 틀이라 구글에서 뺐으므로(GOOGLE_NOINDEX_DETAIL),
// 구글에는 "다른 곳에서 바로 볼 수 없는 집계"를 담은 이 페이지들을 색인시킨다.
// 숫자는 전부 data/ 의 원자료에서 서버 시작 때 계산한다(손으로 적은 숫자 없음).
const fs = require('fs');
const path = require('path');

const dataDir = path.join(__dirname, 'data');
const load = (f, fb) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); } catch (e) { return fb; } };

const UPJONG = load('upjong-map.json', []);      // [{u, un, k}]
const GYEONGBI = load('gyeongbi-map.json', {});  // { u: [단순일반, 단순초과, 기준일반] }
const TREE = load('ksic-tree.json', []);         // [{code, name, level, parent}]
const OLDNEW = load('ksic-oldnew.json', []);     // [{new, old, oldName}]

const NODE = new Map(TREE.map((n) => [n.code, n]));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pct = (v) => (v == null ? '-' : `${Number(v).toFixed(1)}%`);
const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;

let headerNav = () => '';
let headerCss = '';
function setHeader(fn, css) { headerNav = fn; headerCss = css || ''; }

// 대분류(A~U) 찾기
function sectionOf(ksic) {
  let n = NODE.get(ksic);
  let guard = 0;
  while (n && n.parent && guard++ < 10) n = NODE.get(n.parent);
  return n && n.level === 1 ? n : null;
}

// ---------- 집계 ----------

// 업종코드 → 이름·연계 KSIC
const UP = new Map();
for (const r of UPJONG) {
  if (!UP.has(r.u)) UP.set(r.u, { u: r.u, un: r.un, ksic: [] });
  if (r.k && !UP.get(r.u).ksic.includes(r.k)) UP.get(r.u).ksic.push(r.k);
}
const RATED = [...UP.values()]
  .map((x) => ({ ...x, g: GYEONGBI[x.u] }))
  .filter((x) => x.g && x.g[0] != null);

// 대분류별 단순경비율 분포
function bySection() {
  const m = new Map();
  for (const x of RATED) {
    const s = x.ksic.length ? sectionOf(x.ksic[0]) : null;
    if (!s) continue;
    if (!m.has(s.code)) m.set(s.code, { code: s.code, name: s.name, vals: [] });
    m.get(s.code).vals.push(x.g[0]);
  }
  return [...m.values()]
    .map((s) => {
      const v = s.vals.slice().sort((a, b) => a - b);
      const mid = v[Math.floor(v.length / 2)];
      return { ...s, n: v.length, min: v[0], max: v[v.length - 1], median: mid };
    })
    .sort((a, b) => a.code.localeCompare(b.code));
}

// 10차→11차에서 코드가 바뀐 항목
const CHANGED = OLDNEW.filter((r) => r.old && r.new && r.old !== r.new);
const NAME_CHANGED = OLDNEW.filter((r) => r.old === r.new && NODE.get(r.new) && NODE.get(r.new).name !== r.oldName);

// 산업분류코드 하나에 업종코드가 여러 개 연결된 경우
function multiUpjong() {
  const m = new Map();
  for (const r of UPJONG) {
    if (!r.k) continue;
    if (!m.has(r.k)) m.set(r.k, new Map());
    m.get(r.k).set(r.u, r.un);
  }
  return [...m.entries()]
    .map(([k, us]) => ({ k, name: NODE.get(k) ? NODE.get(k).name : '', ups: [...us.entries()] }))
    .filter((x) => x.ups.length >= 3)
    .sort((a, b) => b.ups.length - a.ups.length);
}

// ---------- 페이지 ----------

const CSS = `
  body{font-family:"Pretendard","Malgun Gothic","Apple SD Gothic Neo",sans-serif;color:#1c2430;background:#f4f6fa;margin:0;line-height:1.75}
  .wrap{max-width:820px;margin:0 auto;padding:16px 18px 60px}
  h1{font-size:24px;margin:22px 0 6px;line-height:1.4}
  .upd{font-size:12.5px;color:#7a8494;margin-bottom:18px}
  h2{font-size:18px;margin:30px 0 8px;padding-top:16px;border-top:1px solid #e2e7ef}
  p,li{font-size:15px;color:#3d4a5c}
  ul,ol{padding-left:22px}
  table{width:100%;border-collapse:collapse;font-size:14px;margin:10px 0 16px;background:#fff}
  th,td{border:1px solid #e2e7ef;padding:8px 10px;text-align:left;vertical-align:top}
  th{background:#f8fafc;color:#4a5568;font-weight:600}
  td.n{text-align:right;white-space:nowrap}
  .box{background:#fff;border:1px solid #e2e7ef;border-radius:10px;padding:14px 16px;margin:12px 0}
  .src{font-size:13px;color:#6b7687}
  a{color:#256ef4}
  .cards a{display:block;background:#fff;border:1px solid #e2e7ef;border-radius:10px;padding:14px 16px;margin:10px 0;text-decoration:none}
  .cards b{display:block;color:#1c2430;font-size:16px}
  .cards span{color:#5b6676;font-size:14px}
  footer{margin-top:34px;font-size:11.5px;color:#9aa3b0;text-align:center}
`;

function shell({ title, desc, url, body, updated }) {
  const ld = {
    '@context': 'https://schema.org', '@type': 'Article', headline: title, description: desc,
    dateModified: updated, author: { '@type': 'Organization', name: '산업분류코드 조회 (factory.soritok.com)' },
    mainEntityOfPage: url,
  };
  return `<!DOCTYPE html>
<html lang="ko"><head>
<meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}" />
<link rel="canonical" href="${url}" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<meta name="robots" content="index, follow" />
<meta property="og:title" content="${esc(title)}" /><meta property="og:description" content="${esc(desc)}" />
<meta property="og:url" content="${url}" /><meta property="og:type" content="article" />
<script type="application/ld+json">${JSON.stringify(ld)}</script>
<style>${headerCss}${CSS}</style>
</head><body>
${headerNav('guide')}
<div class="wrap">
  ${body}
  <p class="src"><a href="/guide">← 데이터로 보는 업종 해설 목록</a> · <a href="/">산업분류코드 조회</a> · <a href="/about">사이트 소개</a></p>
  <footer>산업분류코드 조회 · factory.soritok.com · 참고용 정보이며 세무 신고는 국세청 안내와 세무 전문가 확인을 따르세요.</footer>
</div>
</body></html>`;
}

const GUIDES = [
  {
    slug: 'gyeongbi-ranking',
    title: '단순경비율 높은 업종·낮은 업종 순위 (2025년 귀속, 업종코드별)',
    desc: '국세청 2025년 귀속 단순경비율을 업종코드 1,500여 개 전체로 집계해 높은 업종·낮은 업종 순위와 대분류별 범위를 정리했습니다.',
    render: renderGyeongbi,
  },
  {
    slug: 'ksic-11th-changed-codes',
    title: '산업분류 10차→11차, 코드가 바뀐 업종 전체 목록',
    desc: '한국표준산업분류 10차에서 11차로 개정되며 코드 번호가 바뀐 세세분류 전체를 옛 코드·새 코드·업종명으로 정리했습니다.',
    render: renderChanged,
  },
  {
    slug: 'one-ksic-many-upjong',
    title: '산업분류코드는 하나인데 업종코드가 여러 개인 업종',
    desc: '같은 산업분류코드(KSIC)에 국세청 업종코드가 3개 이상 연결된 업종을 모았습니다. 사업자등록 때 업종코드를 잘못 고르기 쉬운 곳입니다.',
    render: renderMulti,
  },
];

const UPDATED = '2027-01-02';

function renderGyeongbi(site) {
  const sorted = RATED.slice().sort((a, b) => b.g[0] - a.g[0]);
  const top = sorted.slice(0, 30);
  const bottom = sorted.filter((x) => x.g[0] > 0).slice(-30).reverse();
  const sec = bySection();
  const row = (x, i) => `<tr><td class="n">${i + 1}</td><td><a href="/upjong/${x.u}">${x.u}</a></td><td>${esc(x.un)}</td><td class="n">${pct(x.g[0])}</td><td class="n">${pct(x.g[2])}</td></tr>`;
  const zero = sorted.filter((x) => x.g[0] === 0).length;
  const ex = (rate) => won(30000000 * (1 - rate / 100));
  const hi = top[0];
  const lo = bottom[0];
  return `
<h1>단순경비율 높은 업종·낮은 업종 순위</h1>
<div class="upd">기준: 국세청 2025년 귀속 기준·단순경비율 · 집계 업종코드 ${RATED.length.toLocaleString()}개 · 갱신 ${UPDATED}</div>
<p>단순경비율은 장부를 쓰지 않은 사업자의 수입 중 얼마를 경비로 인정할지 국세청이 업종마다 정해 둔 비율입니다. 같은 수입이라도 업종코드에 따라 세금이 크게 달라지는 이유가 이 숫자입니다. 이 페이지는 업종코드 ${RATED.length.toLocaleString()}개의 단순경비율을 전부 모아 순위를 매겼습니다.</p>

<div class="box"><b>같은 수입 3,000만 원일 때</b><br/>
단순경비율이 가장 높은 <a href="/upjong/${hi.u}">${esc(hi.un)}</a>(${pct(hi.g[0])})은 소득금액이 약 <b>${ex(hi.g[0])}</b>,
가장 낮은 축인 <a href="/upjong/${lo.u}">${esc(lo.un)}</a>(${pct(lo.g[0])})은 약 <b>${ex(lo.g[0])}</b>입니다.
(소득금액 = 수입금액 × (1 − 단순경비율). 실제 세액은 공제·세율을 더 반영해야 합니다.)</div>

<h2>단순경비율 높은 업종 30</h2>
<table><thead><tr><th>순위</th><th>업종코드</th><th>업종명</th><th>단순경비율(일반)</th><th>기준경비율</th></tr></thead>
<tbody>${top.map(row).join('')}</tbody></table>

<h2>단순경비율 낮은 업종 30</h2>
<p>단순경비율이 낮은 업종은 주로 인건비·재료비가 적고 수입 대부분이 소득으로 남는다고 보는 서비스업입니다. 0%로 정해진 업종 ${zero}개는 제외했습니다.</p>
<table><thead><tr><th>순위</th><th>업종코드</th><th>업종명</th><th>단순경비율(일반)</th><th>기준경비율</th></tr></thead>
<tbody>${bottom.map(row).join('')}</tbody></table>

<h2>대분류별 단순경비율 범위</h2>
<p>업종코드를 연계된 산업분류 대분류로 묶은 결과입니다. 같은 대분류 안에서도 폭이 넓어서, 대분류만 보고 경비율을 짐작하면 틀리기 쉽습니다.</p>
<table><thead><tr><th>대분류</th><th>업종 수</th><th>최저</th><th>중앙값</th><th>최고</th></tr></thead>
<tbody>${sec.map((s) => `<tr><td>${esc(s.code)} ${esc(s.name)}</td><td class="n">${s.n}</td><td class="n">${pct(s.min)}</td><td class="n">${pct(s.median)}</td><td class="n">${pct(s.max)}</td></tr>`).join('')}</tbody></table>

<h2>확인할 점</h2>
<ul>
<li>단순경비율은 직전 연도 수입이 일정 금액 미만인 사업자만 쓸 수 있습니다. 넘으면 기준경비율이나 장부 기장으로 신고합니다.</li>
<li>단순경비율에는 수입 기준을 넘는 부분에 적용하는 "초과율"이 따로 있습니다. 업종 상세 페이지에서 함께 볼 수 있습니다.</li>
<li>사업자등록 때 고른 업종코드가 실제 하는 일과 다르면 경비율도 달라집니다. 업종코드는 <a href="/upjong">업종코드·경비율 조회</a>에서 확인하세요.</li>
</ul>
<p class="src">출처: 국세청 「2025년 귀속 기준경비율·단순경비율」 원자료를 이 사이트가 집계. 업종-산업분류 연계는 국세청 홈택스 연계표.</p>`;
}

function renderChanged(site) {
  const bySec = new Map();
  for (const r of CHANGED) {
    const s = sectionOf(r.new);
    const key = s ? `${s.code} ${s.name}` : '기타';
    bySec.set(key, (bySec.get(key) || 0) + 1);
  }
  const secRows = [...bySec.entries()].sort((a, b) => b[1] - a[1]);
  const rows = CHANGED.slice().sort((a, b) => a.old.localeCompare(b.old)).map((r) => {
    const n = NODE.get(r.new);
    return `<tr><td>${esc(r.old)}</td><td>${esc(r.oldName)}</td><td><a href="/code/${r.new}">${esc(r.new)}</a></td><td>${esc(n ? n.name : '')}</td></tr>`;
  }).join('');
  return `
<h1>산업분류 10차→11차, 코드가 바뀐 업종 전체 목록</h1>
<div class="upd">기준: 통계청 한국표준산업분류 10차↔11차 연계표 · 갱신 ${UPDATED}</div>
<p>11차 개정에서 세세분류 ${OLDNEW.length.toLocaleString()}개 중 <b>${CHANGED.length}개는 코드 번호가 바뀌었고</b>, ${NAME_CHANGED.length}개는 번호는 같은데 이름이 바뀌었습니다. 옛 서류나 계약서에 적힌 10차 코드를 그대로 쓰면 다른 업종으로 잘못 읽힐 수 있으니, 아래 표에서 옛 코드를 찾아 새 코드로 바꿔 쓰세요.</p>

<h2>어느 분야에서 많이 바뀌었나</h2>
<table><thead><tr><th>대분류</th><th>바뀐 코드 수</th></tr></thead>
<tbody>${secRows.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="n">${v}</td></tr>`).join('')}</tbody></table>

<h2>바뀐 코드 전체 (${CHANGED.length}개, 옛 코드 순)</h2>
<table><thead><tr><th>10차 코드</th><th>10차 업종명</th><th>11차 코드</th><th>11차 업종명</th></tr></thead>
<tbody>${rows}</tbody></table>
<p>코드 하나하나의 정의·포함·제외 항목은 11차 코드를 눌러 확인하세요. 홈의 검색창에 10차 코드를 넣어도 11차로 바꿔 보여줍니다.</p>
<p class="src">출처: 통계청 통계분류포털 KSIC 10차-11차 신구연계표를 이 사이트가 집계.</p>`;
}

function renderMulti(site) {
  const list = multiUpjong();
  const rows = list.slice(0, 60).map((x) => `<tr><td><a href="/code/${x.k}">${esc(x.k)}</a><br/>${esc(x.name)}</td><td class="n">${x.ups.length}</td><td>${x.ups.map(([u, un]) => `<a href="/upjong/${u}">${u}</a> ${esc(un)}${GYEONGBI[u] ? ` <span class="src">(단순 ${pct(GYEONGBI[u][0])})</span>` : ''}`).join('<br/>')}</td></tr>`).join('');
  return `
<h1>산업분류코드는 하나인데 업종코드가 여러 개인 업종</h1>
<div class="upd">기준: 국세청 업종코드-표준산업분류 연계표 · 갱신 ${UPDATED}</div>
<p>통계청 산업분류코드(5자리)와 국세청 업종코드(6자리)는 1:1이 아닙니다. 산업분류코드 하나에 업종코드가 여러 개 붙어 있는 경우가 ${list.length}곳이고, 이런 곳은 사업자등록 때 업종코드를 잘못 고르기 쉽습니다. 업종코드마다 경비율이 달라서 고른 코드에 따라 세금도 달라집니다.</p>
<h2>업종코드가 많이 연결된 산업분류 (상위 ${Math.min(60, list.length)}곳)</h2>
<table><thead><tr><th>산업분류코드</th><th>업종코드 수</th><th>연결된 업종코드 (단순경비율)</th></tr></thead>
<tbody>${rows}</tbody></table>
<h2>고를 때 기준</h2>
<ol>
<li>실제로 가장 많이 버는 일(주업종)을 기준으로 고릅니다.</li>
<li>업종코드 이름의 "도매·소매", "제조", "서비스" 구분이 실제 거래 방식과 맞는지 봅니다.</li>
<li>헷갈리면 관할 세무서나 홈택스 업종코드 조회로 한 번 더 확인합니다.</li>
</ol>
<p class="src">출처: 국세청 홈택스 업종코드-표준산업분류 연계표, 국세청 2025년 귀속 단순경비율을 이 사이트가 집계.</p>`;
}

function renderIndex(site) {
  return shell({
    title: '데이터로 보는 업종 해설 | 산업분류코드 조회',
    desc: '국세청·통계청 원자료를 직접 집계한 업종코드·경비율·산업분류 해설 모음입니다.',
    url: `${site}/guide`,
    updated: UPDATED,
    body: `<h1>데이터로 보는 업종 해설</h1>
<div class="upd">갱신 ${UPDATED}</div>
<p>이 사이트가 가진 국세청·통계청 원자료를 전부 모아 계산한 결과입니다. 코드 한 개를 찾는 검색과 달리, 전체를 비교해야 보이는 것을 정리합니다.</p>
<div class="cards">${GUIDES.map((g) => `<a href="/guide/${g.slug}"><b>${esc(g.title)}</b><span>${esc(g.desc)}</span></a>`).join('')}</div>`,
  });
}

function renderGuide(slug, site) {
  const g = GUIDES.find((x) => x.slug === slug);
  if (!g) return null;
  return shell({ title: `${g.title} | 산업분류코드 조회`, desc: g.desc, url: `${site}/guide/${g.slug}`, updated: UPDATED, body: g.render(site) });
}

const SLUGS = () => GUIDES.map((g) => g.slug);

module.exports = { setHeader, renderIndex, renderGuide, SLUGS };
