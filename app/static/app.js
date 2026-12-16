'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 曲を鳴らす部品は 2 つ。audio は「今の曲」のほうを指す（ギャップレスでつなぐと入れ替わる。もう 1 つは次の曲の先読み・クロスフェード）
const AUDS = [$('#audio'), $('#audioFade')];
let audio = AUDS[0];
const spareAudio = () => (audio === AUDS[0] ? AUDS[1] : AUDS[0]);
// 今の曲の部品の合図だけ受ける（入れ替わったあと、前の曲の終わり・止まりの合図で動かないように）
function onAudio(ev, fn) { for (const el of AUDS) el.addEventListener(ev, e => { if (e.target === audio) fn(e); }); }
const CID = Math.random().toString(36).slice(2, 12);   // この画面の番号（操作を受けて鳴らす画面を 1 つに決めるため）
const ROW = 34;
const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });

const LIB_TABS = ['songs', 'albums', 'artists', 'genres', 'years', 'folders'];
const TAB_NAMES = { songs: '曲', albums: 'アルバム', artists: 'アーティスト', genres: 'ジャンル', years: '年', folders: 'フォルダ' };
const TAB_GROUP = { artists: 'artist', genres: 'genre', years: 'year', folders: 'folder' };
const GROUP_NAMES = { artist: 'アルバムアーティスト', tartist: 'アーティスト（曲）', alias: 'アーティスト名義', composer: '作曲者', lyricist: '作詞者', genre: 'ジャンル', year: '年', folder: 'フォルダ' };
const VIEW_TITLES = { recent: '最近追加', top: 'よく聴く', listening: '聴いた記録', untagged: 'タグが足りない曲', nowplaying: '再生中' };

const S = {
  tracks: [], allTracks: [], byId: new Map(), pls: [], ext: new Map(), openPos: -1,   // ext：エクスプローラーから開いた、ライブラリの外の曲
  kind: localStorage.getItem('kanade.kind') || 'music',   // 見ている種類（ミュージック・ポッドキャスト・ASMR など）
  kindNames: { music: 'ミュージック', podcast: 'ポッドキャスト', asmr: 'ASMR', drama: 'ドラマCD', audiobook: 'オーディオブック' },
  resumeKinds: [], pick: null,   // 続きから再生する種類・順番を選んで再生（アルバムの画面）
  aliasGroups: [],   // 名義のまとまり [{display: 代表名[], name: 名前, aliases: 名義[]}]
  tab: localStorage.getItem('mp.tab') || 'albums',
  view: null, arg: null, history: [],
  search: '', sort: { key: null, dir: 1 },
  mode: 'list',            // list / grid / groups / now
  visible: [], sel: new Set(), anchor: -1, listBody: null,
  gridAlbums: [], selAlb: new Set(), albAnchor: -1,
  groupItems: [],
  queue: [], qi: -1, shuffle: false, repeat: 'off', counted: false,
  queueTab: 'queue',
  npTab: 'queue',
  panel: null, drag: null,
};
if (!LIB_TABS.includes(S.tab)) S.tab = 'albums';
S.view = S.tab;

// ---------- 共通 ----------

async function api(path, body) {
  const opt = { headers: {} };
  if (body !== undefined) {
    opt.method = 'POST';
    opt.headers['Content-Type'] = 'application/json';
    opt.headers['X-MP'] = '1';
    opt.body = JSON.stringify(body);
  }
  const r = await fetch(path, opt);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `エラー（${r.status}）`);
  return j;
}

let toastTimer;
function toast(msg, err = false, action = null) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast' + (err ? ' err' : '');
  if (action) {   // ボタンつき（押すとすぐ閉じる）
    const b = document.createElement('button');
    b.className = 'toast-act';
    b.textContent = action.label;
    b.onclick = () => { el.hidden = true; action.fn(); };
    el.append(b);
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, err || action ? 6000 : 2500);
}

function ask(text, yes = 'OK', input = null) {
  const d = $('#ask');
  const inp = $('#askInput');
  $('#askText').textContent = text;
  $('#askYes').textContent = yes;
  inp.hidden = input === null;
  if (input !== null) inp.value = input;
  d.showModal();
  if (input !== null) { inp.focus(); inp.select(); }
  return new Promise(res => {
    const done = v => {
      d.close();
      $('#askYes').onclick = $('#askNo').onclick = inp.onkeydown = null;
      res(v);
    };
    $('#askYes').onclick = () => done(input === null ? true : inp.value.trim());
    $('#askNo').onclick = () => done(input === null ? false : null);
    inp.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); done(inp.value.trim()); } };
    d.oncancel = () => done(input === null ? false : null);
  });
}
const askText = (text, value = '', yes = 'OK') => ask(text, yes, value);

const fmt = sec => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};
const fmtDb = v => (v ? `${v > 0 ? '+' : ''}${(+v).toFixed(1)} dB` : 'なし');
const fmtPrecise = sec => {
  const s = Math.max(0, +sec || 0);
  const m = Math.floor(s / 60), r = s - m * 60;
  return `${m}:${r < 10 ? '0' : ''}${Number.isInteger(r) ? r : r.toFixed(1)}`;
};
const fmtSize = b => {
  const mb = (b || 0) / 1024 ** 2;
  return mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : mb >= 10 ? Math.round(mb) + ' MB' : mb.toFixed(1) + ' MB';
};
const sum = (arr, f) => arr.reduce((s, x) => s + (f(x) || 0), 0);
const stem = f => f.replace(/\.[^.]+$/, '');
const dirname = p => p.replace(/[\\/][^\\/]*$/, '');
const basename = p => p.replace(/^.*[\\/]/, '');
const tTitle = t => t.title || stem(t.file);
const tArtist = t => t.artist || t.albumartist || '';
const aArtist = t => t.albumartist || t.artist || '';
const albumKey = t => aArtist(t) + '\u0000' + (t.album || '');
// ジャケット：embed＝曲に埋め込み、folder＝フォルダの画像（cover.jpg など）
const artUrl = (t, src, kind = 'thumb') => `/${kind}/${t.id}?src=${src}&v=${src === 'folder' ? t.fc_mtime : t.mtime}`;
// 曲のジャケット：その曲の埋め込み → フォルダの画像
const trackArt = (t, kind = 'thumb') => (!t ? null : t.isVideo ? (t.art || null) : t.has_cover ? artUrl(t, 'embed', kind) : t.folder_cover ? artUrl(t, 'folder', kind) : null);
// アルバムのジャケット：フォルダの画像 → 曲の埋め込み
function albumArt(tracks, kind = 'thumb') {
  const f = tracks.find(t => t.folder_cover);
  if (f) return artUrl(f, 'folder', kind);
  const e = tracks.find(t => t.has_cover);
  return e ? artUrl(e, 'embed', kind) : null;
}
const isUntagged = t => !t.title || !t.artist || !t.album;
const normStr = s => String(s || '').normalize('NFKC').toLowerCase();
// 前の形（{まとめる名前: [名義]}）も読む
const toAliasGroups = v => (Array.isArray(v) ? v : Object.entries(v || {}).map(([k, a]) => ({ display: [], name: k, aliases: a })))
  .map(g => ({ display: g.display || [], name: g.name || '', aliases: g.aliases || [], units: g.units || [] }));
// 名義のまとまりの名前全部（代表名・名前・名義）
const groupNames = g => [...new Set([...g.display, g.name, ...g.aliases].filter(Boolean))];
// その名前が入っている名義のまとまり（なければ null）
// 名前 → まとまりの索引（S.aliasGroups が変わったら作り直す。5 万曲でも曲ごとに全部の名前を見ないように）
let aliasIdx = { of: null, map: new Map(), norm: [] };
function aliasIndex() {
  if (aliasIdx.of !== S.aliasGroups) {
    const map = new Map();
    for (const g of S.aliasGroups || []) for (const n of groupNames(g)) { const k = normStr(n); if (!map.has(k)) map.set(k, g); }
    // 検索用：まとまりごとに、正規化した名前・ユニット名（2 文字以上）
    const norm = (S.aliasGroups || []).map(g => ({ g, names: groupNames(g), words: [...groupNames(g), ...g.units].map(normStr).filter(w => w.length >= 2) }));
    aliasIdx = { of: S.aliasGroups, map, norm };
  }
  return aliasIdx;
}
function aliasGroupOf(name) {
  const n = normStr(name);
  return n ? aliasIndex().map.get(n) || null : null;
}
function artistNames(name) { const g = aliasGroupOf(name); return g ? groupNames(g) : name ? [name] : []; }
// アーティストの一覧に出す名前：代表名ならそのまま、ほかの名義は 1 つ目の代表名（なければ名前）にまとめる
function artistPrimary(name) {
  const g = aliasGroupOf(name);
  if (!g) return name || '';
  const d = g.display.find(x => normStr(x) === normStr(name));
  return d || g.display[0] || g.name || name;
}
// 検索用：タグの中に名義が入っていれば（「donnma feat. ○○」「A vs. B」なども）、同じ人のほかの名義も足す
let aliasCache = new Map();
// タグ（n）の中に名義（w）が入っているか。英数字の名義は単語の途中では当てない（「Dai」が「Daisuke」に、「255」が「2550」に当たらないように）
function nameIn(n, w) {
  if (w.length < 2) return false;
  let i = n.indexOf(w);
  while (i >= 0) {
    const before = n[i - 1] || '', after = n[i + w.length] || '';
    if (!(/[a-z0-9]/.test(w[0]) && /[a-z0-9]/.test(before)) && !(/[a-z0-9]/.test(w[w.length - 1]) && /[a-z0-9]/.test(after))) return true;
    i = n.indexOf(w, i + 1);
  }
  return false;
}
function aliasExpand(s) {
  const n = normStr(s);
  if (!n) return [];
  let out = aliasCache.get(n);
  if (out) return out;
  out = [];
  for (const { names, words } of aliasIndex().norm) if (words.some(w => nameIn(n, w))) out.push(...names);
  aliasCache.set(n, out);
  return out;
}
const withAliases = (...vals) => [...vals, ...vals.flatMap(aliasExpand)];
const GROUPERS = {
  artist: t => artistPrimary(aArtist(t)),
  tartist: t => tArtist(t),   // 曲ごとのアーティスト（タグのまま全部。コンピレーション・ゲストの曲もそのアーティストに入る）
  alias: t => artistPrimary(tArtist(t)),   // 名義ごと：登録した名義を代表名にまとめる
  composer: t => artistPrimary(t.composer || ''),   // 作曲者・作詞者も、名義を代表名にまとめる
  lyricist: t => artistPrimary(t.lyricist || ''),
  genre: t => t.genre || '',
  year: t => String(t.year || '').slice(0, 4),
  folder: t => dirname(t.path),
};
const groupLabel = (type, v) => v || { artist: '不明なアーティスト', tartist: '不明なアーティスト', alias: '不明なアーティスト', composer: '作曲者なし', lyricist: '作詞者なし', genre: 'ジャンルなし', year: '年なし', folder: '' }[type];

function hay(t) {
  if (t._hay === undefined) t._hay = normStr([t.title, t.artist, t.albumartist, t.album, t.genre, t.year, t.file, ...(t.labels || []), ...withAliases(t.artist, t.albumartist, t.composer, t.lyricist).slice(4)].join(' '));
  return t._hay;
}
// ---------- 検索 ----------
// ふつうの言葉は曲名・アーティスト・アルバムなどをまとめて探す。「列:値」でその列だけ。
// 「-」を頭に付けると「含まない」。空白を含む値は "…" で囲む。
//   artist:DECO  album:"VOCALOID COLLECTION"  year:2010-2015  year:>=2018  rating:4（★4以上）
//   plays:>10  format:flac  hr（ハイレゾだけ）  -genre:アニメ
const SEARCH_FIELDS = {
  title: { names: ['title', '曲名', 'タイトル'], get: t => [t.title, t.titlesort, t.file] },
  // 名義を登録していれば、別名義でも見つかる（artist:どんま で donnma の曲も）
  artist: { names: ['artist', 'アーティスト'], get: t => [...withAliases(t.artist, t.albumartist), t.artistsort, t.albumartistsort] },
  albumartist: { names: ['albumartist', 'aa', 'アルバムアーティスト'], get: t => [...withAliases(t.albumartist), t.albumartistsort] },
  album: { names: ['album', 'アルバム'], get: t => [t.album, t.albumsort] },
  genre: { names: ['genre', 'ジャンル'], get: t => [t.genre] },
  composer: { names: ['composer', '作曲', '作曲者'], get: t => withAliases(t.composer) },
  lyricist: { names: ['lyricist', '作詞', '作詞者'], get: t => withAliases(t.lyricist) },
  // その人の曲（登録した全部の名義と、参加しているユニット・合作。アーティスト・作曲者・作詞者のどれか）
  person: { names: ['person', '名義', '人'], person: true },
  // 自分で付けたラベル（label:作業用・label:=作業用）
  label: { names: ['label', 'ラベル', 'tag'], get: t => t.labels || [] },
  file: { names: ['file', 'ファイル'], get: t => [t.file] },
  folder: { names: ['folder', 'フォルダ'], get: t => [dirname(t.path)] },
  format: { names: ['format', '形式'], exact: true, get: t => [t.format] },
  // 種類（kind:asmr・種類:ポッドキャスト）。これだけを指定したら、その種類に切り替えて探す（searchKind）
  kind: { names: ['kind', '種類'], exact: true, get: t => [kindOf(t), kindName(kindOf(t))] },
  year: { names: ['year', '年'], num: t => parseInt(t.year, 10) },
  rating: { names: ['rating', '評価'], num: t => t.rating || 0, atLeast: true },
  plays: { names: ['plays', '回数'], num: t => t.play_count || 0, atLeast: true },
  // 長さ（秒。len:>=300・長さ:<3:30・len:2分-5分）
  len: { names: ['len', 'length', '長さ'], num: t => t.duration || 0, dur: true },
  bits: { names: ['bits', 'bit'], num: t => t.bits || 0, atLeast: true },
  khz: { names: ['khz'], num: t => (t.sample_rate || 0) / 1000, atLeast: true },
  // 何日前か（played:<30 ＝ 30 日以内に再生、added:<7 ＝ 7 日以内に追加）。再生したことがなければ ∞
  played: { names: ['played', '再生した日'], num: t => (t.last_played ? (Date.now() / 1000 - t.last_played) / 86400 : Infinity) },
  added: { names: ['added', '追加した日'], num: t => (t.added ? (Date.now() / 1000 - t.added) / 86400 : Infinity) },
};
const SEARCH_FLAGS = {
  hr: t => isHiRes(t), 'ハイレゾ': t => isHiRes(t), lossless: t => !!t.lossless, 'ロスレス': t => !!t.lossless,
  nocover: t => !t.has_cover && !t.folder_cover, 'ジャケットなし': t => !t.has_cover && !t.folder_cover,
};
const FIELD_BY_NAME = {};
for (const [k, f] of Object.entries(SEARCH_FIELDS)) for (const n of f.names) FIELD_BY_NAME[normStr(n)] = k;

// 長さの書き方（3:30・1:02:03・5分・90秒・2分30秒）を秒に
const durToSec = v => String(v)
  .replace(/(\d+):(\d{1,2}):(\d{1,2})/g, (_, h, m, s) => +h * 3600 + +m * 60 + +s)
  .replace(/(\d+):(\d{1,2})/g, (_, m, s) => +m * 60 + +s)
  .replace(/(\d+(?:\.\d+)?)分(?:(\d+)秒)?/g, (_, m, s) => Math.round(+m * 60 + (+s || 0)))
  .replace(/(\d+(?:\.\d+)?)秒/g, '$1');
// 「年:2010-2015」「>=4」などを判定の関数に
function numTest(v, atLeast) {
  let m;
  if ((m = /^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)$/.exec(v))) return x => x >= +m[1] && x <= +m[2];
  if ((m = /^(>=|<=|>|<|=)?\s*(\d+(?:\.\d+)?)$/.exec(v))) {
    const n = +m[2], op = m[1] || (atLeast ? '>=' : '=');
    return { '>=': x => x >= n, '<=': x => x <= n, '>': x => x > n, '<': x => x < n, '=': x => x === n }[op];
  }
  return null;
}
// 検索の言葉を分ける（"…" は 1 つ）
function searchTokens(q) {
  const out = [];
  const re = /(-?)(?:([^\s:"]+):)?(?:"([^"]*)"?|(\S+))/g;
  let m;
  while ((m = re.exec(q))) {
    const neg = !!m[1], key = m[2], val = m[3] ?? m[4] ?? '';
    out.push({ neg, key, val });
  }
  return out;
}
let searchCache = { q: null, tests: [] };
function searchTests(q) {
  if (searchCache.q === q) return searchCache.tests;
  // 「OR」で区切ると「どれかに当てはまる」（詳細検索の「いずれか」）
  const groups = [[]];
  for (const tk of searchTokens(q)) {
    if (!tk.key && !tk.neg && tk.val === 'OR') groups.push([]);
    else groups[groups.length - 1].push(tk);
  }
  let tests;
  if (groups.length > 1) {
    const gs = groups.filter(g => g.length).map(g => tokenTests(g));
    tests = gs.length ? [t => gs.some(g => g.every(f => f(t)))] : [];
  } else tests = tokenTests(groups[0]);
  searchCache = { q, tests };
  return tests;
}
function tokenTests(tokens) {
  const tests = [];
  for (const { neg, key, val } of tokens) {
    let test = null;
    // 「artist:」まで打ったところ（値がまだない）は、まだ絞らない
    if (!key && /:$/.test(val) && FIELD_BY_NAME[normStr(val.slice(0, -1))]) continue;
    const k = key && FIELD_BY_NAME[normStr(key)];
    if (k) {
      const f = SEARCH_FIELDS[k], v = normStr(val);
      if (!v) continue;
      if (f.person) test = personTest(v);
      else if (f.num) {
        const nt = numTest(f.dur ? durToSec(v) : v, f.atLeast);
        test = nt ? t => nt(f.num(t)) : () => false;
      } else if (f.exact) test = t => f.get(t).some(x => normStr(x) === v);
      // 「artist:^DECO」＝で始まる、「artist:=DECO*27」＝と同じ
      else if (v.startsWith('^') && v.length > 1) { const w = v.slice(1); test = t => f.get(t).some(x => normStr(x).startsWith(w)); }
      else if (v.startsWith('=') && v.length > 1) { const w = v.slice(1); test = t => f.get(t).some(x => normStr(x) === w); }
      else test = t => f.get(t).some(x => normStr(x).includes(v));
    } else if (!key && SEARCH_FLAGS[normStr(val)]) {
      test = SEARCH_FLAGS[normStr(val)];
    } else {
      // 知らない「列:」は、言葉ごと探す
      const w = normStr(key ? `${key}:${val}` : val);
      if (!w) continue;
      test = t => hay(t).includes(w);
    }
    tests.push(neg ? t => !test(t) : test);
  }
  return tests;
}
// person:名前 → その名前の名義のまとまり（なければその名前）が、アーティスト・アルバムアーティスト・作曲者・作詞者のどれかに入っている曲
function personTest(v) {
  v = v.replace(/^[\^=]/, '');
  const g = aliasGroupOf(v);
  const words = (g ? [...groupNames(g), ...g.units] : [v]).map(normStr).filter(w => w.length >= 2 || !g);
  return t => ['artist', 'albumartist', 'composer', 'lyricist'].some(k => { const n = normStr(t[k]); return n && words.some(w => g ? nameIn(n, w) : n.includes(w)); });
}
// 検索で種類を 1 つだけ指定していれば、その種類（OR・含まないは除く）
function searchKind(q) {
  const ks = new Set();
  for (const { neg, key, val } of searchTokens(q || '')) {
    if (!key && !neg && val === 'OR') return null;
    if (neg || !key || FIELD_BY_NAME[normStr(key)] !== 'kind') continue;
    const v = normStr(val);
    const k = Object.keys(S.kindNames).find(k => normStr(k) === v || normStr(kindName(k)) === v);
    if (k && !kindHidden(k)) ks.add(k);
  }
  return ks.size === 1 ? [...ks][0] : null;
}
function matches(t) {
  if (!S.search) return true;
  return searchTests(S.search).every(f => f(t));
}
// 検索欄に条件を足す（右クリックの「絞り込む」）
function addSearch(cond) {
  const box = $('#search');
  const cur = box.value.trim();
  if (searchTokens(cur).some(x => `${x.neg ? '-' : ''}${x.key ? x.key + ':' : ''}${/\s/.test(x.val) ? `"${x.val}"` : x.val}` === cond)) return;
  box.value = (cur ? cur + ' ' : '') + cond;
  box.dispatchEvent(new Event('input'));
}
const qv = v => (/[\s"]/.test(v) ? `"${String(v).replace(/"/g, '')}"` : v);

function byAlbumOrder(a, b) {
  return collator.compare(sortAArtist(a), sortAArtist(b)) || collator.compare(sortAlbum(a), sortAlbum(b))
    || (a.disc || 1) - (b.disc || 1) || (a.track || 0) - (b.track || 0)
    || collator.compare(dirname(a.path || ''), dirname(b.path || '')) || collator.compare(sortTitle(a), sortTitle(b));
}
// 並べ替えの読み（タグの「並べ替え」）。なければ名前そのもの
const sortTitle = t => t.titlesort || tTitle(t);
const sortArtist = t => t.artistsort || tArtist(t);
const sortAlbum = t => t.albumsort || t.album || '';
const sortAArtist = t => (t.albumartist ? t.albumartistsort || t.albumartist : t.artistsort || t.artist || '');
const byStr = f => (a, b) => collator.compare(f(a) || '', f(b) || '') || byAlbumOrder(a, b);
const byNum = f => (a, b) => (f(a) || 0) - (f(b) || 0) || byAlbumOrder(a, b);
const fmtDate = (s, withTime) => (s ? new Date(s * 1000).toLocaleString('ja-JP', withTime
  ? { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }
  : { year: 'numeric', month: '2-digit', day: '2-digit' }) : '');
const kbps = t => (t.duration ? Math.round((t.size || 0) * 8 / t.duration / 1000) : 0);
const numPair = (n, total) => (n ? `${n}${total ? '/' + total : ''}` : '');

// 曲の一覧の列。w は幅、num は右寄せ、miss は値がないとき「（なし）」と出す
// ハイレゾ：ロスレス（FLAC・WAV・ALAC など）で、CD（44.1kHz/16bit）を超えるもの
const isHiRes = t => !!t.lossless && ((t.sample_rate || 0) > 48000 || (t.bits || 0) > 16);
const qualityText = t => [t.bits ? `${t.bits}bit` : '', t.sample_rate ? `${+(t.sample_rate / 1000).toFixed(1)}kHz` : ''].filter(Boolean).join(' / ');
const qualityNum = t => (t.lossless ? 1e9 : 0) + (t.bits || 0) * 1e6 + (t.sample_rate || 0);
const COLUMNS = [
  // アルバム（同じアルバムの曲をまとめて左に。曲が多ければジャケットも。Media Go のように）
  { k: 'jacket', label: 'アルバム', menu: 'アルバム（まとめて・ジャケットつき）', w: '132px', sort: (a, b) => byAlbumOrder(a, b) },
  // 1 行ずつの小さいジャケット（初めは出さない）
  { k: 'thumb', label: '', menu: 'ジャケット（1曲ずつ）', w: '26px', sort: byNum(t => (t.has_cover || t.folder_cover ? 0 : 1)) },
  // つないでいる機械（USB メモリなど）に入っている曲（機械をつないでいるあいだだけ出す）
  { k: 'dev', label: '💾', menu: 'デバイスに入っている（つないでいるとき）', w: '44px', val: t => (DEV.onDev.get(t.id) || []).map(id => DEV.list.find(d => d.id === id)?.letter || '').join(' '), sort: byNum(t => -(DEV.onDev.get(t.id)?.length || 0)) },
  { k: 'hr', label: 'HR', w: '30px', val: t => (isHiRes(t) ? 'HR' : ''), sort: (a, b) => isHiRes(b) - isHiRes(a) || qualityNum(b) - qualityNum(a) },
  { k: 'no', label: '#', w: '44px', num: true, sort: (a, b) => (a.track || 0) - (b.track || 0) },
  // 曲名の出し方は 3 つ（列で選ぶ）：タグの曲名がなければファイル名／タグの曲名だけ／ファイル名（下の file）
  { k: 'title', label: 'タイトル', menu: 'タイトル（なければファイル名）', w: 'minmax(160px, 3fr)', val: tTitle, sort: byStr(sortTitle) },
  { k: 'tagtitle', label: 'タイトル（タグ）', menu: 'タイトル（タグだけ）', w: 'minmax(160px, 3fr)', val: t => t.title, miss: t => !t.title && kindOf(t) === 'music', sort: byStr(t => t.titlesort || t.title || '') },
  { k: 'artist', label: 'アーティスト', w: 'minmax(100px, 2fr)', val: tArtist, miss: t => !tArtist(t) && kindOf(t) === 'music', sort: byStr(sortArtist) },
  { k: 'album', label: 'アルバム', w: 'minmax(100px, 2fr)', val: t => t.album, miss: t => !t.album, sort: byStr(sortAlbum) },
  { k: 'albumartist', label: 'アルバムアーティスト', w: 'minmax(100px, 1.5fr)', val: t => t.albumartist, sort: byStr(sortAArtist) },
  { k: 'composer', label: '作曲者', w: 'minmax(90px, 1.5fr)', val: t => t.composer, sort: byStr(t => t.composer) },
  { k: 'lyricist', label: '作詞者', w: 'minmax(90px, 1.5fr)', val: t => t.lyricist, sort: byStr(t => t.lyricist) },
  { k: 'genre', label: 'ジャンル', w: 'minmax(70px, 1fr)', val: t => t.genre, sort: byStr(t => t.genre) },
  { k: 'year', label: '年', w: '52px', num: true, val: t => String(t.year || '').slice(0, 4), sort: byNum(t => parseInt(t.year, 10)) },
  { k: 'track', label: 'トラック', w: '64px', num: true, val: t => numPair(t.track, t.tracktotal), sort: (a, b) => (a.track || 0) - (b.track || 0) },
  { k: 'disc', label: 'ディスク', w: '60px', num: true, val: t => numPair(t.disc, t.disctotal), sort: byNum(t => t.disc) },
  { k: 'duration', label: '時間', w: '56px', num: true, val: t => fmt(t.duration), sort: byNum(t => t.duration) },
  { k: 'rating', label: '評価', w: '86px', val: t => t.rating || 0, sort: byNum(t => t.rating) },
  { k: 'labels', label: 'ラベル', w: 'minmax(90px, 1.5fr)', val: t => (t.labels || []).join('、'), sort: byStr(t => (t.labels || []).join(' ')) },
  { k: 'plays', label: '回数', w: '54px', num: true, val: t => t.play_count || '', sort: byNum(t => t.play_count) },
  { k: 'finish_rate', label: '聴き終わり率', w: '90px', num: true, val: t => t.finish_rate == null ? '—' : `${Math.round(t.finish_rate * 100)}%`, sort: byNum(t => t.finish_rate) },
  { k: 'last_played', label: '最後に再生', w: '128px', num: true, val: t => fmtDate(t.last_played, true), sort: byNum(t => t.last_played) },
  { k: 'added', label: '追加日', w: '92px', num: true, val: t => fmtDate(t.added), sort: byNum(t => t.added) },
  { k: 'format', label: '形式', w: '56px', val: t => (t.format || '').toUpperCase(), sort: byStr(t => t.format) },
  { k: 'quality', label: '音質', w: '118px', num: true, val: qualityText, sort: (a, b) => qualityNum(a) - qualityNum(b) },
  { k: 'bitrate', label: 'ビットレート', w: '84px', num: true, val: t => (kbps(t) ? `${kbps(t)} kbps` : ''), sort: byNum(kbps) },
  { k: 'size', label: 'サイズ', w: '72px', num: true, val: t => fmtSize(t.size), sort: byNum(t => t.size) },
  { k: 'rg', label: 'ReplayGain', w: '84px', num: true, val: t => (t.rg_track != null ? `${t.rg_track > 0 ? '+' : ''}${t.rg_track.toFixed(1)} dB` : ''), sort: byNum(t => t.rg_track) },
  { k: 'file', label: 'ファイル名', w: 'minmax(120px, 2fr)', val: t => t.file, sort: byStr(t => t.file) },
  { k: 'folder', label: 'フォルダ', w: 'minmax(120px, 2fr)', val: t => dirname(t.path), sort: byStr(t => dirname(t.path)) },
];
const COL = Object.fromEntries(COLUMNS.map(c => [c.k, c]));
// 曲名を出す列。どれか 1 つは出しておく
const TITLE_COLS = ['title', 'tagtitle', 'file'];
const SORTERS = Object.fromEntries(COLUMNS.map(c => [c.k, c.sort]));
// 初めの列：Media Go のように ジャケット（アルバム）→ 番号 → タイトル…
const DEFAULT_COLS = ['jacket', 'no', 'title', 'artist', 'duration', 'plays', 'finish_rate'];
// ジャケットはいつもいちばん左（左にかぶせて描くため）
const fixCols = cols => [...(cols.includes('jacket') ? ['jacket'] : []), ...cols.filter(k => k !== 'jacket' && COL[k])];
let shownCols = (() => {
  try {
    let v = JSON.parse(localStorage.getItem('mp.cols'));
    if (Array.isArray(v) && v.some(k => TITLE_COLS.includes(k))) {
      // ジャケット列ができる前に保存した列には、一度だけジャケットを足す
      if (!localStorage.getItem('mp.cols.jk')) {
        localStorage.setItem('mp.cols.jk', '1');
        v = fixCols(['jacket', ...v]);
        localStorage.setItem('mp.cols', JSON.stringify(v));
      }
      if (!localStorage.getItem('mp.cols.finishRate')) {
        localStorage.setItem('mp.cols.finishRate', '1');
        if (!v.includes('finish_rate')) v = [...v, 'finish_rate'];
        localStorage.setItem('mp.cols', JSON.stringify(v));
      }
      return fixCols(v);
    }
  } catch { /* 壊れていたら初めの形 */ }
  localStorage.setItem('mp.cols.jk', '1');
  localStorage.setItem('mp.cols.finishRate', '1');
  return DEFAULT_COLS.slice();
})();
function saveCols(cols) {
  shownCols = fixCols(cols);
  localStorage.setItem('mp.cols', JSON.stringify(shownCols));
  render();
}
// 列の幅（見出しの右端をドラッグで変えたもの。px）
const colW = JSON.parse(localStorage.getItem('mp.colw') || '{}');
const colsTemplate = () => shownCols.map(k => (colW[k] ? colW[k] + 'px' : COL[k].w)).join(' ') + ' 28px';  // 最後は「⋯」の分

function columnMenu(x, y) {
  showMenu(x, y, [
    ...COLUMNS.filter(c => !c.fixed).map(c => ({
      label: `${shownCols.includes(c.k) ? '✓' : '　'} ${c.menu || (c.label === '#' ? '番号（#）' : c.label)}`,
      fn: () => {
        if (c.k === 'dev') localStorage.setItem('mp.cols.devAuto', 'manual');
        if (shownCols.includes(c.k)) {
          const rest = shownCols.filter(k => k !== c.k);
          if (TITLE_COLS.includes(c.k) && !rest.some(k => TITLE_COLS.includes(k))) { toast('タイトル・ファイル名の列は、どれか 1 つは出しておいてください'); return; }
          saveCols(rest);
          return;
        }
        // 足すときは、COLUMNS の並びで手前にある列のうしろへ（入れ替えた順番はそのまま）
        const order = COLUMNS.map(x => x.k);
        const before = order.slice(0, order.indexOf(c.k)).reverse().find(k => shownCols.includes(k));
        const cols = shownCols.slice();
        cols.splice(before ? cols.indexOf(before) + 1 : 0, 0, c.k);
        saveCols(cols);
      },
    })),
    { sep: true },
    { label: '初めの列に戻す（幅も）', fn: () => { for (const k in colW) delete colW[k]; localStorage.removeItem('mp.colw'); saveCols(DEFAULT_COLS.slice()); } },
  ]);
}

// ---------- 読み込み ----------

async function loadTracks() {
  const [j, p, settings] = await Promise.all([api('/api/tracks'), api('/api/playlists'), api('/api/settings')]);
  S.allTracks = j.tracks;
  if (settings.kinds) S.kindNames = settings.kinds;
  S.resumeKinds = settings.resume_kinds || [];
  S.hiddenKinds = settings.hidden_kinds || [];
  applyKind();
  S.aliasGroups = toAliasGroups(settings.artist_aliases);
  S.aliasMarks = settings.alias_marks || { ignored: [], dismissed: [] };
  S.byId = new Map(S.allTracks.map(t => [t.id, t]));
  // ミュージックビデオもキューに入れられるように残す（読み直すたびに消えて、MV を選んでも流れなくなっていた）
  for (const v of S.videos || []) S.byId.set('v:' + v.id, videoItem(v));
  for (const t of S.ext.values()) S.byId.set(t.id, t);   // ライブラリの外の曲もキューに残す
  S.pls = p.playlists;
  const cur = S.queue[S.qi];
  S.queue = S.queue.filter(id => S.byId.has(id));
  S.qi = S.queue.indexOf(cur);
  [...S.sel].forEach(id => { if (!S.byId.has(id)) S.sel.delete(id); });
  updateUntagged();
  renderRatingNav();
  renderPlNav();
  render();
  if (S.panel) renderPanel();
}

// 左の「整理」の件数：片付けの候補＋タグが足りない曲
let cleanupN = 0;
function updateOrgBadge() {
  const n = (cleanupN + S.allTracks.filter(isUntagged).length + aiPendingCount()) || '';
  $('#orgTabCnt').textContent = n;
  $('#orgSideCnt').textContent = n;
}
function updateUntagged() { updateOrgBadge(); }

function replaceTracks(list) {
  for (const t of list) {
    const i = S.allTracks.findIndex(x => x.id === t.id);
    if (i >= 0) S.allTracks[i] = t; else S.allTracks.push(t);
    S.byId.set(t.id, t);
  }
  applyKind();   // ジャンルを変えると種類が変わることもある
  updateUntagged();
}

// ---------- 種類（ミュージック・ポッドキャスト・ASMR・ドラマCD など） ----------
// 種類ごとに「ライブラリ」を分ける。S.tracks はいま見ている種類の曲だけ（アルバム・アーティスト・検索・おすすめもその中で）。
// S.allTracks は全部（整理・書き出し・プレイリストなど、種類に関係ないところで使う）
const kindOf = t => t?.kind || 'music';
// 続きから再生する曲か（設定で選んだ種類。はじめはミュージック以外）
const resumeOn = t => !!t && !t.isVideo && (S.resumeKinds || []).includes(kindOf(t));
// 次に流すときに始める位置（終わり近くまで聴いた曲・始めたばかりの曲は最初から）
const resumeAt = t => (resumeOn(t) && t.resume_pos > 0 && (!t.duration || t.resume_pos < t.duration - 15) ? t.resume_pos : 0);
const RES = { id: null, cur: 0, dur: 0, saved: 0 };
function storeResume(t, cur, dur) {
  if (!t || !resumeOn(t)) return;
  const pos = cur < 5 || (dur && cur > dur - 15) ? 0 : Math.floor(cur);
  RES.saved = cur;
  if ((t.resume_pos || 0) === pos) return;
  t.resume_pos = pos || null;
  api('/api/tracks/resume', { id: t.id, pos }).catch(() => {});
  if (S.mode === 'list') drawRows();
}
// 再生中：10 秒ごとに位置を覚える
function resumeTick(cur, d) {
  const t = curItem();
  if (!resumeOn(t)) return;
  if (RES.id !== t.id) { RES.id = t.id; RES.saved = cur; }
  RES.cur = cur; RES.dur = d || t.duration || 0;
  if (Math.abs(cur - RES.saved) >= 10) storeResume(t, cur, RES.dur);
}
// 曲を変える・止める前に、今の位置を覚える
function flushResume() {
  if (RES.id == null) return;
  const t = S.byId.get(RES.id);
  if (t && Math.abs(RES.cur - RES.saved) >= 1) storeResume(t, RES.cur, RES.dur);
}
function clearResume(ids, msg = false) {
  const ts = ids.map(id => S.byId.get(id)).filter(t => t && t.resume_pos);
  if (!ts.length) return 0;
  for (const t of ts) t.resume_pos = null;
  api('/api/tracks/settings', { ids: ts.map(t => t.id), values: { resume_pos: null } }).catch(e => toast(e.message, true));
  if (RES.id != null && ids.includes(RES.id)) RES.saved = RES.cur;
  if (S.mode === 'list') drawRows();
  if (msg) toast(`${ts.length}曲の続きの位置を消しました（次は最初から流します）`);
  return ts.length;
}
const kindName = k => S.kindNames[k] || k;
const kindTitle = () => S.kind === 'music' ? 'ミュージック' : kindName(S.kind);
function kindCounts() {
  const n = {};
  for (const t of S.allTracks) n[kindOf(t)] = (n[kindOf(t)] || 0) + 1;
  return n;
}
function applyKind() {
  // その種類の曲がなくなった・隠したら、ミュージックへ
  if (S.kind !== 'music' && (!S.allTracks.some(t => kindOf(t) === S.kind) || kindHidden(S.kind))) S.kind = 'music';   // その種類の曲がなくなったら、ミュージックへ
  S.tracks = S.allTracks.filter(t => kindOf(t) === S.kind);
  renderKindNav();
}
// 左のメニュー：種類ごとの見出し（▸ で開く）。見ている種類の下に 曲・アルバム… を出す（ミュージックをまとめたときと同じ形）
function renderKindNav() {
  if ($('#nav').dataset.ready) renderMusicNav();   // 読み込みの途中（メニューを作る前）は作らない
}
// 設定で隠した種類（左のメニュー・検索の「ほかの種類」・スマホの画面に出さない）
const kindHidden = k => k !== 'music' && (S.hiddenKinds || []).includes(k);
const kindList = () => { const n = kindCounts(); return { n, ks: Object.keys(S.kindNames).filter(k => k === 'music' || (n[k] && !kindHidden(k))) }; };
function setKind(k, quiet) {
  if (k === S.kind) return;
  S.kind = k;
  localStorage.setItem('kanade.kind', k);
  applyKind();
  // 種類ごとに：設定で決めた表示か、その種類で前に見ていた一覧のタブ（なければ今のタブ）。
  // 開いたアルバム・アーティスト・フォルダは前の種類のものなので、かならず一覧のタブへ
  if (!quiet) navigate(kindStartTab(k));
}
// 種類を開いたときの表示（設定）：'last'（前に見ていたもの）か LIB_TABS のどれか
const KIND_START = JSON.parse(localStorage.getItem('mp.kindStart') || '{}');
const KIND_TABS = JSON.parse(localStorage.getItem('mp.kindTabs') || '{}');   // 種類ごとに最後に見ていた一覧のタブ
function kindStartTab(k) {
  const pref = KIND_START[k];
  if (LIB_TABS.includes(pref)) return pref;
  if (LIB_TABS.includes(KIND_TABS[k])) return KIND_TABS[k];
  return LIB_TABS.includes(S.view) ? S.view : S.tab || 'albums';
}
// ほかの種類の曲だけのアルバム・アーティストを開いたとき（聴いた記録・再生中などから）、その種類へ切り替える
function kindFallback(test) {
  if (S.tracks.some(test)) return;
  const t = S.allTracks.find(test);
  if (t && kindOf(t) !== S.kind) setKind(kindOf(t), true);
}
// 曲の種類を手で決める（右クリック）。null でフォルダ・ジャンルから決める
async function setTracksKind(ids, kind) {
  try {
    const r = await api('/api/tracks/settings', { ids, values: { kind_set: kind } });
    replaceTracks(r.tracks.filter(Boolean));
    render();
    if (S.panel) renderPanel();
    toast(kind ? `${ids.length}曲を「${kindName(kind)}」にしました` : `${ids.length}曲の種類を、フォルダ・ジャンルから決めるように戻しました`);
  } catch (e) { toast(e.message, true); }
}
// 基本情報・タグの編集の「種類」の欄。自動（フォルダ・ジャンルから）か、手で選んだ種類
function tagKindRow(ts) {
  ts = ts.filter(t => t && !t.isVideo);
  if (!ts.length) return '';
  const sets = new Set(ts.map(t => t.kind_set || ''));
  const cur = T && 'kind' in T ? T.kind || '' : sets.size === 1 ? [...sets][0] : null;
  // 自動のときに決まる種類と理由（設定でフォルダに付けた種類 → ジャンル → ミュージック）
  const why = ([k, how, x]) => `${kindName(k)}（${how === 'folder' ? `フォルダ「${x}」の設定` : how === 'genre' ? `ジャンル「${x}」` : 'フォルダ・ジャンルの指定なし'}）`;
  const autos = [...new Set(ts.map(t => JSON.stringify(t.kind_auto || ['music', 'default', ''])))].map(x => JSON.parse(x));
  const autoLabel = autos.length === 1 ? `自動：${why(autos[0])}` : '自動（曲ごとに決まる）';
  return `<label class="tag-kind" title="このアプリの中だけの分け方です（ファイルは書き換えません）。&#10;自動：設定の「読み込むフォルダ」でフォルダに付けた種類 → 曲のジャンル（Podcast・ASMR など）→ ミュージック の順に決まります">種類
    <select id="tagKind"${S.tagEdit ? '' : ' disabled'}>${cur === null ? '<option value="" selected disabled>（曲ごとに違う）</option>' : ''}
      <option value=""${cur === '' ? ' selected' : ''}>${esc(autoLabel)}</option>
      ${Object.keys(S.kindNames).map(k => `<option value="${k}"${cur === k ? ' selected' : ''}>${esc(kindName(k))}</option>`).join('')}
    </select></label>`;
}

let pollTimer = null;
async function pollStatus() {
  clearTimeout(pollTimer);
  let st;
  try { st = await api('/api/status'); } catch { return; }
  const el = $('#scanStatus');
  if (st.scanning) {
    const p = st.total ? Math.round(st.done / st.total * 100) : 0;
    el.innerHTML = `読み込み中… ${st.done} / ${st.total}<div class="progress"><div style="width:${p}%"></div></div>`;
    pollTimer = setTimeout(pollStatus, 800);
    S.wasScanning = true;
  } else {
    el.textContent = '';
    updateCleanup(st.problems);
    if (S.wasScanning) {
      S.wasScanning = false;
      await loadOrganize();
      await loadTracks();
      loadVideos(true);
      toast(`読み込みました（${S.allTracks.length}曲）` +
        (st.cleaned ? `\n空のフォルダ・ファイル ${st.cleaned}件をごみ箱へ移しました` : '') +
        (st.problems ? `\n片付けの候補が ${st.problems}件あります（左の「整理」）` : ''));
    }
  }
}

// ---------- 画面の切り替え ----------

// push=true：今の画面を「戻る」の履歴に積む（ブラウザのように。進む履歴は消える）。同じ画面へは積まない
async function navigate(view, arg = null, push = true, scroll = 0) {
  if (!(await confirmDiscard())) return;
  if (push && view === S.view && arg === S.arg) push = false;
  // 設定を開く前の画面（「✕ 閉じる」で戻る先）
  // 設定と整理はひとまとまり（整理のカード → 整理 →「戻る」で設定、としても、閉じる先は設定・整理の外のまま）
  const inSet = v => v === 'settings' || v === 'organize';
  if (inSet(view) && !inSet(S.view)) S.beforeSettings = { view: S.view, arg: S.arg };
  if (push) {
    // 検索の文字もいっしょに覚える（ラベル・評価の一覧から開くと検索欄に label:= などが入るので、戻ったら元の文字に）
    S.history.push({ view: S.view, arg: S.arg, scroll: $('#content').scrollTop, search: S.shownSearch ?? S.search });
    if (S.history.length > 100) S.history.shift();
    S.fwd = [];
  }
  if (S.searchAuto && ['playlists', 'label-list', 'rating-list'].includes(view)) { S.search = ''; $('#search').value = ''; S.searchAuto = false; }
  if (LIB_TABS.includes(view)) {
    S.tab = view;
    localStorage.setItem('mp.tab', view);
    if (KIND_TABS[S.kind] !== view) { KIND_TABS[S.kind] = view; localStorage.setItem('mp.kindTabs', JSON.stringify(KIND_TABS)); }
  }
  if (MV_VIEWS.includes(view) && !MV_VIEWS.includes(S.view) && typeof openSection === 'function' && !SIDE.mv) openSection('mv');
  S.view = view; S.arg = arg;
  S.plFilter = null;   // プレイリストの中の絞り込み（アルバム・アーティストなどのタブから）は、画面を移ったら外す
  S.sort = { key: null, dir: 1 };
  S.sel.clear(); S.anchor = -1;
  S.selAlb.clear(); S.albAnchor = -1;
  $('#content').scrollTop = 0;
  if (view === 'organize') await loadOrganize();
  render();
  S.shownSearch = S.search;   // この画面を出したときの検索の文字（次に移るとき履歴に積む）
  if (scroll) $('#content').scrollTop = scroll;   // 戻る・進むでは見ていた場所へ
  if (S.panel === 'tags') { S.tagEdit = false; renderPanel(); }
}

// ラベル・評価から曲を開く（検索欄に label:= などを入れて曲の画面へ）。一覧のページへ移るときは外す（一覧が検索の文字で絞られて空にならないように）
function openSearch(q) {
  S.search = q; $('#search').value = q; S.searchAuto = true;
  navigate('songs');
}
// 戻る・進む（ボタン・マウスの横のボタン・Alt+←→・Backspace）
const historyOk = h => h.view !== 'playlist' || S.pls.some(p => p.id === h.arg);   // 消したプレイリストは飛ばす
function goHistory(dir) {
  const from = dir < 0 ? S.history : (S.fwd ||= []), to = dir < 0 ? (S.fwd ||= []) : S.history;
  // 設定の中で「戻る」：設定で「すぐ設定を開く前の画面へ」なら、設定のタブは飛ばす
  const skipSet = dir < 0 && S.view === 'settings' && PB.setBack === 'close';
  let h;
  while ((h = from.pop()) && (!historyOk(h) || (skipSet && h.view === 'settings')));
  if (!h) return;
  to.push({ view: S.view, arg: S.arg, scroll: $('#content').scrollTop, search: S.search });
  if (h.search != null && h.search !== S.search) { S.search = h.search; $('#search').value = h.search; S.searchAuto = /^(label|rating):=/.test(h.search); }
  navigate(h.view, h.arg, false, h.scroll);
}
const goBack = () => goHistory(-1), goForward = () => goHistory(1);
// マウスの「戻る」(button 3)・「進む」(button 4)。WebView2 自身のページ移動は止める
for (const ev of ['mousedown', 'auxclick']) window.addEventListener(ev, e => { if (e.button === 3 || e.button === 4) e.preventDefault(); }, true);
window.addEventListener('mouseup', e => {
  if (e.button !== 3 && e.button !== 4) return;
  e.preventDefault();
  if (!$('#menu').hidden) hideMenu();
  if (document.querySelector('dialog[open]')) return;
  if (PB.mouseSide === 'track') { e.button === 3 ? prev() : next(false); return; }
  e.button === 3 ? goBack() : goForward();
}, true);
document.addEventListener('keydown', e => {
  if (!e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
  if (e.target.closest?.('input[type=text], input[type=search], textarea')) return;
  e.preventDefault();
  if (document.querySelector('dialog[open]')) return;   // 小さな画面の裏で、本体の画面だけ動かさない
  e.key === 'ArrowLeft' ? goBack() : goForward();
});

// ミュージックビデオの画面（種類とは別。左のメニューの「ミュージックビデオ」の下）
const MV_VIEWS = ['videos', 'vartists'];
const isMvView = (v = S.view) => MV_VIEWS.includes(v);
// 選んでいる MV のタブ（アーティストから開いたビデオは「アーティスト」）
const mvTab = () => (S.view === 'videos' && S.arg && typeof S.arg === 'object' && 'artist' in S.arg ? 'vartists' : S.view);
function isLibraryView(v = S.view) {
  return LIB_TABS.includes(v) || ['album', 'group', 'folder'].includes(v);
}

function updateChrome() {
  const lib = isLibraryView(), mv = isMvView();   // ミュージックビデオは種類とは別（上のタブも「ビデオ・アーティスト」に替える）
  $('#btnBack').hidden = !S.history.length || localStorage.getItem('mp.showBack') !== '1';   // 戻るボタンは設定で出す
  $$('#nav button').forEach(b => b.classList.toggle('on', b.dataset.tab
    ? (lib && b.dataset.tab === S.tab) || (mv && b.dataset.tab === mvTab())
    : b.dataset.nav === 'library' ? lib && (b.classList.contains('kind-head') ? !SIDE.music : musicNavGrouped) : !lib && !mv && b.dataset.nav === S.view));
  // ミュージックビデオ：たたんでいるときは見出しを光らせる（種類の見出しと同じ）
  $('#nav .mv-head')?.classList.toggle('on', mv && !SIDE.mv);
  $('#nowplayingNav [data-nav="nowplaying"]').classList.toggle('on', S.view === 'nowplaying');
  requestAnimationFrame(dockVideo);   // 描き終わったあと、再生中の画面なら MV をジャケットの場所へ
  const setMode = S.view === 'organize' || S.view === 'settings';
  $('#btnSettings').classList.toggle('on', setMode);
  // 設定・整理を開いているあいだは、左を設定のメニューに
  document.body.classList.toggle('org-mode', setMode);
  $('#setSide').hidden = !setMode;
  // 設定・整理では、検索欄を「設定を検索」にする（曲の検索の文字は取っておいて、ぬけたら戻す）
  if (S.view !== 'settings' && S.setQuery) { S.setQuery = ''; if (setMode) $('#search').value = ''; }   // 設定の画面を出たら、設定の検索はやめる
  if (document.body.classList.contains('set-search') !== setMode) {
    document.body.classList.toggle('set-search', setMode);
    const box = $('#search');
    if (!setMode) S.setQuery = '';
    box.placeholder = setMode ? '設定を検索' : '検索（-言葉 で除外）';
    box.value = setMode ? S.setQuery || '' : S.search || '';
  }
  $$('#setSide [data-ss]').forEach(b => b.classList.toggle('on', b.dataset.ss === (S.view === 'organize' ? 'org' : S.arg)));
  $$('#plNav button').forEach(b => b.classList.toggle('on', S.view === 'playlist' && +b.dataset.pl === S.arg));
  $$('#plNav button[data-nav]').forEach(b => b.classList.toggle('on', b.dataset.nav === S.view));
  $('#btnPlAll').classList.toggle('on', S.view === 'playlists');
  $$('#toolsNav [data-pin]').forEach(b => b.classList.toggle('on', b.dataset.pin === 'listen' ? S.view === 'listening' : S.view === 'tool' && S.arg === b.dataset.pin));
  $('#btnToolsAll').classList.toggle('on', S.view === 'tool' && !S.arg);
  $('#btnLabelAll').classList.toggle('on', S.view === 'label-list');
  $('#btnRatingAll').classList.toggle('on', S.view === 'rating-list');
  updateLabelNavActive();
  updateRatingNavActive();
  $('#vtabs').hidden = !lib && !mv;
  $$('#vtabs button').forEach(b => {
    b.hidden = mv ? !isMvView(b.dataset.tab) : isMvView(b.dataset.tab);
    b.classList.toggle('on', mv ? b.dataset.tab === mvTab() : b.dataset.tab === S.tab);
  });
}

function render() {
  S.listBody = null;
  S.mode = 'list';
  S.visible = [];
  S.gridAlbums = [];
  S.groupItems = [];
  updateChrome();
  const c = $('#content');
  c.innerHTML = '';
  c.oncontextmenu = null;
  // 設定は #content ではなく、その隣の #settings に出す（中身は index.html にある）
  // 左のメニューに出した便利機能（view 'tool'）：設定の便利機能のページだけを、ふつうの画面として出す
  const toolView = S.view === 'tool';
  document.body.classList.toggle('tool-view', toolView);
  document.body.classList.toggle('tool-all', toolView && !S.arg);   // 見出しから開いたとき：便利機能のタブも出す
  c.hidden = S.view === 'settings' || toolView;
  $('#settings').hidden = S.view !== 'settings' && !toolView;
  if (S.view !== 'settings') S.setShown = null;
  if (toolView) {
    $('#rail').hidden = true;
    $('#viewTitle').textContent = TOOL_PINS.find(([k]) => k === S.arg)?.[1] || '便利機能';
    if (S.arg) localStorage.setItem('mp.toolTab', S.arg);
    showSettingsTab('tools');
  } else if (S.view === 'settings') {
    $('#rail').hidden = true; $('#viewTitle').textContent = '設定';
    // 作り直すのはタブが変わったとき・開き直したときだけ（ほかの理由の描き直しで、入力の途中が消えないように）
    if (S.setShown !== (S.arg || 'top') || S.setForce) showSettingsTab(S.arg || 'top');
    S.setShown = S.arg || 'top'; S.setForce = false;
    if (S.setQuery) renderSetSearch();
  } else if (!S.allTracks.length && !['nowplaying', 'playlist', 'organize', 'listening', 'label-list', 'rating-list'].includes(S.view)) {
    $('#viewTitle').textContent = kindTitle();
    c.innerHTML = `<div class="empty-msg">曲がまだありません。<br><button class="primary" id="emptySettings">フォルダを選ぶ</button></div>`;
    $('#emptySettings').onclick = openSettings;
  } else {
    const v = S.view;
    if (v === 'songs') showSongs(c, S.tracks.filter(matches).sort(byAlbumOrder), kindTitle());
    else if (v === 'albums') { $('#viewTitle').textContent = kindTitle(); showGrid(c, S.tracks, ALBSORT.by, true); }
    else if (TAB_GROUP[v]) showGroups(c, TAB_GROUP[v]);
    else if (v === 'album') showAlbum(c);
    else if (v === 'group') showGroup(c);
    else if (v === 'folder') showFolder(c);
    else if (v === 'recent') showSongs(c, S.tracks.filter(matches).sort((a, b) => (b.added || 0) - (a.added || 0)), VIEW_TITLES.recent);
    else if (v === 'top') showSongs(c, S.tracks.filter(t => t.play_count > 0 && matches(t)).sort((a, b) => b.play_count - a.play_count || (b.last_played || 0) - (a.last_played || 0)), VIEW_TITLES.top, { numMode: 'index', emptyText: 'まだ再生した曲がありません。' });
    else if (v === 'listening') showListeningSummary(c);
    else if (v === 'untagged') showSongs(c, S.allTracks.filter(t => isUntagged(t) && matches(t)).sort(byAlbumOrder), VIEW_TITLES.untagged, { emptyText: 'タグが足りない曲はありません。' });
    else if (v === 'playlist') showPlaylist(c);
    else if (v === 'nowplaying') showNowPlaying(c);
    else if (v === 'organize') showOrganize(c);
    else if (v === 'cd') showCd(c);
    else if (v === 'device') showDevice(c);
    else if (v === 'videos') showVideos(c);
    else if (v === 'vartists') showVArtists(c);
    else if (v === 'playlists') showPlaylists(c);
    else if (v === 'label-list') showLabelList(c);
    else if (v === 'rating-list') showRatingList(c);
  }
  renderKindHint();
  $('#zoomBox').hidden = S.mode !== 'grid' || albView() === 'list';
  $('#vtabMenu').textContent = `${$('#vtabs button.on')?.textContent || 'ミュージック'} ▾`;
  $('#albView').hidden = S.mode !== 'grid' && S.mode !== 'groups' && S.view !== 'videos';
  $$('#albView [data-av]').forEach(b => b.classList.toggle('on', b.dataset.av === curView()));
  updateAlbSortBtn();
  updateToolbar();
  updateStatus();
  paintPlaying();
}

// 検索で、見ている種類の外にも見つかったとき：「ほかの種類に◯曲」。押すとその種類で同じ検索
const KIND_HINT_VIEWS = [...LIB_TABS, 'recent', 'top'];
function renderKindHint() {
  const box = $('#kindHint');
  const n = {};
  if (S.search && KIND_HINT_VIEWS.includes(S.view) && $('#settings').hidden) {
    const own = S.kind;
    for (const t of S.allTracks) { const k = kindOf(t); if (k !== own && matches(t)) n[k] = (n[k] || 0) + 1; }
  }
  const ks = Object.keys(S.kindNames).filter(k => n[k] && !kindHidden(k));
  box.hidden = !ks.length;
  if (!ks.length) { box.innerHTML = ''; return; }
  box.innerHTML = `<span>ほかの種類にも見つかりました：</span>${ks.map(k => `<button class="mini" data-hintkind="${k}" title="${esc(kindName(k))}に切り替えて、同じ言葉で探す">${esc(kindName(k))} ${n[k].toLocaleString()}曲</button>`).join('')}`;
}
$('#kindHint').onclick = e => {
  const k = e.target.closest('[data-hintkind]')?.dataset.hintkind;
  if (!k) return;
  const v = S.view;
  setKind(k, true);   // 検索の言葉はそのまま。表示（曲・アルバムなど）も今のまま
  navigate(v, null, true);
  toast(`${kindName(k)}に切り替えました`);
};

async function showListeningSummary(c) {
  $('#viewTitle').textContent = '聴いた記録';
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const keep = S.listenSel || {};
  c.innerHTML = `<div class="listen-report">
    <div class="row"><select id="listenPeriod"><option value="month">今月</option><option value="year"${keep.period === 'year' ? ' selected' : ''}>今年</option></select>
      <input id="listenMonth" type="month" value="${keep.month || ym}"><button id="listenLoad" class="primary">表示</button>
      <button id="listenImage" disabled>まとめ画像を保存</button></div>
    <div id="listenStats" class="muted">読み込み中…</div>
  </div>`;
  const load = async () => {
    const period = $('#listenPeriod').value;
    S.listenSel = { period, month: $('#listenMonth').value || ym };
    const [year, month] = ($('#listenMonth').value || ym).split('-').map(Number);
    const start = period === 'year' ? new Date(year, 0, 1) : new Date(year, month - 1, 1);
    const end = period === 'year' ? new Date(year + 1, 0, 1) : new Date(year, month, 1);
    const r = await api(`/api/listening-summary?from=${start.getTime() / 1000}&to=${end.getTime() / 1000}`);
    const prevStart = period === 'year' ? new Date(year - 1, 0, 1) : new Date(year, month - 2, 1);
    const prevEnd = period === 'year' ? start : new Date(year, month - 1, 1);
    const prev = await api(`/api/listening-summary?from=${prevStart.getTime() / 1000}&to=${prevEnd.getTime() / 1000}`);
    const label = period === 'year' ? `${year}年` : `${year}年${month}月`;
    const totalHours = Math.floor(r.seconds / 3600), mins = Math.floor(r.seconds % 3600 / 60);
    // 押すと：曲は流す、アーティスト・アルバム・ジャンルは開く（ライブラリにもうない曲は押せない）
    const has = x => x.id != null && S.byId.has(x.id);
    const rank = (title, rows, kind, extra = '') => `<section><h3>${title}${extra}</h3>${rows.length ? rows.map((x, i) => `<div class="listen-rank${has(x) && !(kind === 'genre' && x.name === 'ジャンルなし') ? ' go' : ''}" data-lk="${kind}" data-li="${i}" ${has(x) ? `title="${kind === 'song' ? '押すと再生（右クリックでメニュー）' : '押すと開く'}"` : ''}><b>${i + 1}.</b><span>${esc(x.name)}${x.detail ? `<small>${esc(x.detail)}</small>` : ''}</span><b>${x.plays}回</b></div>`).join('') : '<p class="muted">記録がありません</p>'}</section>`;
    const diffTime = (a, b) => `${a >= b ? '+' : '−'}${fmt(Math.abs(a - b))}`;
    const diffCount = (a, b) => `${a >= b ? '+' : '−'}${Math.abs(a - b).toLocaleString()}`;
    const genreMap = new Map(prev.genres.map(g => [g.name, g.plays]));
    const allGenres = new Map([...prev.genres, ...r.genres].map(g => [g.name, g]));
    const genreCompare = [...allGenres.keys()].sort((a, b) => (r.genres.find(g => g.name === b)?.plays || 0) - (r.genres.find(g => g.name === a)?.plays || 0)).slice(0, 10);
    const genreRows = genreCompare.map((name, i) => {
      const current = r.genres.find(g => g.name === name)?.plays || 0, before = genreMap.get(name) || 0;
      return `<div class="listen-rank${name !== 'ジャンルなし' ? ' go' : ''}" data-lk="genreName" data-ln="${esc(name)}" title="押すと開く"><b>${i + 1}.</b><span>${esc(name)}<small>前${period === 'year' ? '年' : '月'} ${before}回</small></span><b>${current}回 ${current >= before ? '↑' : '↓'}${Math.abs(current - before)}</b></div>`;
    }).join('');
    let calendar = '';
    if (period === 'month') {
      const offset = new Date(year, month - 1, 1).getDay(), count = new Date(year, month, 0).getDate();
      const dayMap = new Map(r.days.map(d => [Number(d.date.slice(-2)), d]));
      calendar = `<section><h3>聴いた日</h3><div class="listen-calendar">${['日','月','火','水','木','金','土'].map(d => `<b>${d}</b>`).join('')}${'<i></i>'.repeat(offset)}${Array.from({ length: count }, (_, i) => { const d = i + 1, x = dayMap.get(d); return `<button data-day="${d}" class="${x ? 'heard' : ''}" title="${x ? `${x.plays}回・${fmt(x.seconds)}` : '記録なし'}">${d}</button>`; }).join('')}</div><div id="listenDayDetail" class="muted"></div></section>`;
    } else {
      const max = Math.max(1, ...r.months.map(m => m.seconds));
      calendar = `<section><h3>月ごとの聴取時間</h3><div class="listen-months">${Array.from({ length: 12 }, (_, i) => { const m = r.months.find(x => +x.month.slice(-2) === i + 1); return `<div title="${i + 1}月: ${m ? fmt(m.seconds) : '0分'}"><span style="height:${Math.max(3, (m?.seconds || 0) / max * 100)}%"></span><small>${i + 1}月</small></div>`; }).join('')}</div></section>`;
    }
    $('#listenStats').innerHTML = `<div class="listen-cards"><div><small>再生回数</small><strong>${r.plays.toLocaleString()}回</strong></div><div><small>聴いた時間</small><strong>${totalHours}時間 ${mins}分</strong></div><div><small>よく聴いた時間帯</small><strong>${r.hours.some(Boolean) ? `${r.hours.indexOf(Math.max(...r.hours))}時台` : '—'}</strong></div></div>
      <p class="muted">前${period === 'year' ? '年' : '月'}比：再生 ${diffCount(r.plays, prev.plays)}回・聴取時間 ${diffTime(r.seconds, prev.seconds)}</p>
      ${calendar}<section><h3>時間帯</h3><div class="listen-hours">${r.hours.map((n, i) => `<div title="${i}時: ${n}回" style="height:${Math.max(3, n / Math.max(1, ...r.hours) * 100)}%"><small>${i % 3 === 0 ? i : ''}</small></div>`).join('')}</div></section>
      <div class="listen-columns">${rank('よく聴いた曲', r.songs, 'song', r.songs.some(has) ? ' <button class="ghost mini" data-lplay title="よく聴いた曲を上から順に再生">▶ 再生</button>' : '')}${rank('よく聴いたアーティスト', r.artists, 'artist')}${rank('よく聴いたアルバム', r.albums, 'album')}<section><h3>ジャンルの変化</h3>${genreRows || '<p class="muted">記録がありません</p>'}</section></div>
      <p class="muted">${label}の記録です。記録機能を追加する前の再生は回数と最終再生日のみのため、聴取時間・時間帯には含まれません。</p>`;
    let daySongs = [];
    const lists = { song: r.songs, artist: r.artists, album: r.albums, day: daySongs };
    const rowOf = el => el.dataset.lk === 'genreName' ? null : lists[el.dataset.lk]?.[+el.dataset.li];
    const openRow = el => {
      const k = el.dataset.lk;
      if (k === 'genreName') { if (el.dataset.ln !== 'ジャンルなし') navigate('group', { type: 'genre', value: el.dataset.ln }); return; }
      const x = rowOf(el), t = x && S.byId.get(x.id);
      if (!t) { toast('この曲はライブラリにありません', true); return; }
      if (k === 'song' || k === 'day') playQueue([t.id], 0);
      else if (k === 'album') navigate('album', albumKey(t));
      else if (k === 'artist') navigate('group', { type: 'artist', value: GROUPERS.artist(t) });
    };
    $('#listenStats').onclick = e => {
      if (e.target.closest('[data-lplay]')) { playQueue(r.songs.filter(has).map(x => x.id), 0); return; }
      const row = e.target.closest('.listen-rank.go, .listen-day-song');
      if (row) { openRow(row); return; }
      const b = e.target.closest('[data-day]'); if (!b) return;
      const day = r.days.find(x => +x.date.slice(-2) === +b.dataset.day);
      daySongs.length = 0; if (day) daySongs.push(...day.songs);
      $('#listenDayDetail').innerHTML = day ? `${day.date} · ${day.plays}回 · ${fmt(day.seconds)}<br>${day.songs.map((s, i) => has(s) ? `<a class="listen-day-song" data-lk="day" data-li="${i}" title="押すと再生">${esc(s.name)}</a> (${s.plays}回)` : `${esc(s.name)} (${s.plays}回)`).join('、')}` : '';
    };
    $('#listenStats').oncontextmenu = e => {
      const row = e.target.closest('.listen-rank.go[data-lk="song"], .listen-day-song');
      const x = row && rowOf(row);
      if (!x || !S.byId.has(x.id)) return;
      e.preventDefault();
      showMenu(e.clientX, e.clientY, trackMenu([x.id], { editTags: async () => { S.sel = new Set([x.id]); await openPanel('tags'); } }));
    };
    $('#listenImage').disabled = !r.plays;
    $('#listenImage').onclick = () => saveListeningImage(label, r);
  };
  $('#listenLoad').onclick = () => load().catch(e => toast(e.message, true));
  $('#listenPeriod').onchange = () => { $('#listenMonth').hidden = $('#listenPeriod').value === 'year'; };
  $('#listenMonth').hidden = $('#listenPeriod').value === 'year';
  await load().catch(e => { $('#listenStats').textContent = e.message; });
}

function saveListeningImage(label, r) {
  const canvas = document.createElement('canvas'); canvas.width = 1200; canvas.height = 1500;
  const x = canvas.getContext('2d');
  const grad = x.createLinearGradient(0, 0, 1200, 1500); grad.addColorStop(0, '#171b2a'); grad.addColorStop(1, '#252a42');
  x.fillStyle = grad; x.fillRect(0, 0, 1200, 1500); x.fillStyle = '#fff'; x.font = 'bold 64px "Yu Gothic UI", sans-serif'; x.fillText('Kanade · 聴いた記録', 72, 115);
  x.fillStyle = '#aebce8'; x.font = '42px "Yu Gothic UI", sans-serif'; x.fillText(label, 76, 180);
  x.fillStyle = '#fff'; x.font = 'bold 72px "Yu Gothic UI", sans-serif'; x.fillText(`${r.plays} 回`, 76, 310);
  x.font = '38px "Yu Gothic UI", sans-serif'; x.fillText(`合計 ${Math.floor(r.seconds / 3600)}時間 ${Math.floor(r.seconds % 3600 / 60)}分`, 76, 375);
  const lists = [['よく聴いた曲', r.songs], ['アーティスト', r.artists], ['アルバム', r.albums]];
  let y = 490;
  for (const [title, rows] of lists) {
    x.fillStyle = '#aebce8'; x.font = 'bold 34px "Yu Gothic UI", sans-serif'; x.fillText(title, 76, y); y += 48;
    x.fillStyle = '#fff'; x.font = '28px "Yu Gothic UI", sans-serif';
    for (const [i, row] of rows.slice(0, 5).entries()) { x.fillText(`${i + 1}. ${row.name}  ·  ${row.plays}回`, 82, y); y += 42; }
    y += 28;
  }
  x.fillStyle = '#8990aa'; x.font = '24px "Yu Gothic UI", sans-serif'; x.fillText('Kanade', 76, 1440);
  const a = document.createElement('a'); a.download = `Kanade-${label}-summary.png`; a.href = canvas.toDataURL('image/png'); a.click();
}

function sorted(list) {
  const { key, dir } = S.sort;
  if (!key) return list.map(t => t.id);
  return list.slice().sort((a, b) => SORTERS[key](a, b) * dir).map(t => t.id);
}

function showSongs(c, list, title, opts = {}) {
  $('#viewTitle').textContent = title;
  renderList(c, sorted(list), opts);
}

function detailHead({ kind, title, sub, cover, buttons }) {
  // 上の見出しは種類（アルバム・プレイリストなど）、名前はここに出す
  $('#viewTitle').textContent = kind;
  return `<div class="dhead">
    ${cover !== undefined ? `<div class="art">${cover ? `<img src="${cover}" alt="">` : '♪'}</div>` : ''}
    <div class="meta">
      <div class="t" title="${esc(title)}">${esc(title)}</div>
      <div class="s">${sub}</div>
      <div class="btns">${buttons}</div>
    </div></div>`;
}

function headButtons(extra = '') {
  return `<button class="primary" data-h="play">▶ 再生</button><button data-h="shuffle">⤮ シャッフル</button>${extra}`;
}

function bindHead(c, ids, handlers = {}) {
  c.querySelector('.dhead').onclick = e => {
    const h = e.target.closest('[data-h]')?.dataset.h;
    if (!h) return;
    if (h === 'play') playQueue(ids, 0);
    else if (h === 'shuffle') {
      S.shuffle = true; updateModeButtons();
      playQueue(ids, Math.floor(Math.random() * ids.length));
    } else handlers[h]?.();
  };
}

// ---------- 曲の一覧（見える行だけ描く） ----------

function renderList(container, ids, opts = {}) {
  S.mode = 'list';
  S.visible = ids;
  S.reorder = !!opts.reorder && !S.sort.key && !S.search;
  if (S.view !== 'album') S.pick = null;   // 順番を選んで再生は、アルバムの画面だけ
  const arrow = k => (S.sort.key === k ? (S.sort.dir > 0 ? ' ▲' : ' ▼') : '');
  container.insertAdjacentHTML('beforeend', `
    <div class="tlist" style="--cols:${colsTemplate()}">
      <div class="thead" title="右クリックで、出す列を選べます">
        ${shownCols.map(k => `<span class="${COL[k].num ? 'num' : ''}" data-k="${k}"${k === 'jacket' ? '' : ' draggable="true"'}>${COL[k].label}${arrow(k)}${k === 'jacket' ? '' : `<i class="col-rz" data-rz="${k}" title="ドラッグで幅を変える（ダブルクリックで元に戻す）"></i>`}</span>`).join('')}
        <button class="ghost col-btn" data-cols title="出す列を選ぶ">⋯</button>
      </div>
      <div class="tbody"><div class="spacer"></div></div>
    </div>`);
  const tl = container.lastElementChild;
  const body = $('.tbody', tl);
  const head = $('.thead', tl);
  body.addEventListener('scroll', () => { if (head.scrollLeft !== body.scrollLeft) head.scrollLeft = body.scrollLeft; }, { passive: true });   // 見出しも一緒に横へ
  head.onclick = e => {
    if (e.target.closest('[data-cols]')) {
      const r = e.target.closest('[data-cols]').getBoundingClientRect();
      columnMenu(r.right - 220, r.bottom + 4);
      return;
    }
    const k = e.target.closest('[data-k]')?.dataset.k;
    if (!k) return;
    S.sort = S.sort.key === k ? (S.sort.dir > 0 ? { key: k, dir: -1 } : { key: null, dir: 1 }) : { key: k, dir: 1 };
    render();
  };
  head.oncontextmenu = e => { e.preventDefault(); columnMenu(e.clientX, e.clientY); };
  // 見出しの右端をドラッグして列の幅を変える
  let rzJustDone = false;
  // 幅を変えたあとのクリックと、つまみの上のクリックでは並べ替えない
  head.addEventListener('click', e => {
    if (rzJustDone || e.target.closest('[data-rz]')) { e.stopImmediatePropagation(); rzJustDone = false; }
  }, true);
  head.onmousedown = e => {
    const h = e.target.closest('[data-rz]');
    if (!h || e.button !== 0) return;
    e.preventDefault();   // 列の入れ替え（ドラッグ）を始めない
    const k = h.dataset.rz, sp = h.parentElement;
    const x0 = e.clientX, w0 = sp.getBoundingClientRect().width;
    document.body.classList.add('col-resizing');
    const move = ev => {
      colW[k] = Math.max(24, Math.round(w0 + ev.clientX - x0));
      tl.style.setProperty('--cols', colsTemplate());
    };
    const up = ev => {
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      document.body.classList.remove('col-resizing');
      if (Math.abs(ev.clientX - x0) > 2) rzJustDone = true;
      localStorage.setItem('mp.colw', JSON.stringify(colW));
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  };
  head.ondblclick = e => {
    const h = e.target.closest('[data-rz]');
    if (!h) return;
    delete colW[h.dataset.rz];
    localStorage.setItem('mp.colw', JSON.stringify(colW));
    $$('.tlist').forEach(x => x.style.setProperty('--cols', colsTemplate()));
  };
  // 見出しをドラッグして列の順番を入れ替える（ジャケットはいつも左）
  let colDrag = null, dropAt = null;
  const clearMark = () => $$('[data-k].col-drop-l, [data-k].col-drop-r', head).forEach(x => x.classList.remove('col-drop-l', 'col-drop-r'));
  head.ondragstart = e => {
    const sp = e.target.closest('[data-k]');
    if (!sp || sp.dataset.k === 'jacket') { e.preventDefault(); return; }
    colDrag = sp.dataset.k;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', colDrag);
    e.stopPropagation();
  };
  head.ondragover = e => {
    if (!colDrag) return;
    e.preventDefault();
    const sp = e.target.closest('[data-k]');
    clearMark();
    if (!sp || sp.dataset.k === 'jacket') { dropAt = null; return; }
    const r = sp.getBoundingClientRect(), right = e.clientX > r.left + r.width / 2;
    sp.classList.add(right ? 'col-drop-r' : 'col-drop-l');
    dropAt = { k: sp.dataset.k, right };
  };
  head.ondragleave = e => { if (!head.contains(e.relatedTarget)) clearMark(); };
  head.ondrop = e => {
    if (!colDrag) return;
    e.preventDefault();
    clearMark();
    const from = colDrag;
    colDrag = null;
    if (!dropAt || dropAt.k === from) return;
    const cols = shownCols.filter(k => k !== from);
    cols.splice(cols.indexOf(dropAt.k) + (dropAt.right ? 1 : 0), 0, from);
    saveCols(cols);
  };
  head.ondragend = () => { colDrag = null; clearMark(); };
  if (!ids.length) {
    body.innerHTML = `<div class="empty-msg">${esc(opts.emptyText || (S.search ? '見つかりませんでした。' : '曲がありません。'))}</div>`;
    return;
  }
  $('.spacer', body).style.height = ids.length * ROW + 'px';
  S.listBody = body;
  S.numMode = opts.numMode || 'track';
  let raf = 0;
  body.onscroll = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(drawRows); };
  body.onmousedown = e => { if (e.shiftKey) e.preventDefault(); };
  body.onclick = e => {
    const r = e.target.closest('.trow');
    const star = e.target.closest('.c-rating [data-r]');
    if (r && star) {
      // ★を押したら評価（同じ★をもう一度押すと 0 に）
      const t = S.byId.get(S.visible[+r.dataset.i]);
      setTrackSettings([t.id], { rating: (t.rating || 0) === +star.dataset.r ? 0 : +star.dataset.r });
      return;
    }
    if (r && e.target.closest('[data-resume-clear]')) { clearResume([S.visible[+r.dataset.i]]); return; }
    if (r && S.pick) { togglePick(S.visible[+r.dataset.i]); return; }
    if (r) clickRow(+r.dataset.i, e);
    const jk = e.target.closest('.jk');
    if (jk) selectRun(+jk.dataset.run, e);
  };
  body.ondblclick = e => {
    if (S.pick) return;
    const r = e.target.closest('.trow');
    if (r) playQueue(S.visible, +r.dataset.i);
    const jk = e.target.closest('.jk');
    if (jk) { const run = S.runs[+jk.dataset.run]; playQueue(S.visible.slice(run.start, run.end), 0); }
  };
  body.oncontextmenu = async e => {
    const jk = e.target.closest('.jk');
    if (jk) {
      e.preventDefault();
      const run = S.runs[+jk.dataset.run];
      if (!S.sel.has(S.visible[run.start])) await selectRun(+jk.dataset.run, {});
      showMenu(e.clientX, e.clientY, trackMenu(selectedIds(), { inPlaylist: S.view === 'playlist' }));
      return;
    }
    const r = e.target.closest('.trow');
    if (!r) return;
    e.preventDefault();
    const i = +r.dataset.i;
    if (!S.sel.has(S.visible[i])) { S.anchor = i; await setSel(new Set([S.visible[i]])); }
    showMenu(e.clientX, e.clientY, trackMenu(selectedIds(), { inPlaylist: S.view === 'playlist' }));
  };
  body.ondragstart = e => {
    const r = e.target.closest('.trow');
    if (!r) return;
    const i = +r.dataset.i;
    if (!S.sel.has(S.visible[i])) {
      if (tagDirty()) { e.preventDefault(); toast('タグの変更を保存してから動かしてください'); return; }
      S.sel = new Set([S.visible[i]]); S.anchor = i;
      drawRows(); afterSelect();
    }
    startDrag(e, selectedIds(), S.reorder);
  };
  body.ondragover = e => {
    if (!S.drag?.reorder) return;
    const r = e.target.closest('.trow');
    e.preventDefault();
    e.dataTransfer.dropEffect = S.drag.native ? 'copy' : 'move';   // Windows のドラッグはコピーだけ許しているので
    $$('.trow.drop-before, .trow.drop-after', body).forEach(x => x.classList.remove('drop-before', 'drop-after'));
    if (r) {
      const after = e.offsetY > ROW / 2;
      r.classList.add(after ? 'drop-after' : 'drop-before');
      S.dropAt = +r.dataset.i + (after ? 1 : 0);
    } else S.dropAt = S.visible.length;
  };
  body.ondrop = e => {
    if (!S.drag?.reorder) return;
    e.preventDefault();
    const moving = new Set(S.drag.ids);
    const before = S.visible.slice(0, S.dropAt).filter(id => !moving.has(id));
    const after = S.visible.slice(S.dropAt).filter(id => !moving.has(id));
    setPlaylistItems(S.arg, [...before, ...S.drag.ids, ...after]);
  };
  drawRows();
}

const starsHtml = r => [1, 2, 3, 4, 5].map(i => `<i data-r="${i}" class="${i <= (r || 0) ? 'on' : ''}">★</i>`).join('');

// 評価・曲ごとの再生設定（このアプリのデータベースだけに入れる）
// ---------- ラベル（自分で自由に付ける。Kanade の中に保存。設定でファイルにも書ける） ----------
S.labels = {};   // ラベル → 曲の数
const labelNames = () => Object.keys(S.labels).sort((a, b) => S.labels[b] - S.labels[a] || collator.compare(a, b));
async function editLabels(ids, { add = [], remove = [], rename = null, del = null } = {}) {
  try {
    const r = await api('/api/labels', rename ? { rename } : del ? { delete: del } : { ids, add, remove });
    replaceTracks(r.tracks);
    for (const t of r.tracks) delete t._hay;
    S.labels = r.labels;
    renderLabelNav();
    searchCache = { q: null, tests: [] };
    drawRows();
    if (r.errors?.length) toast(`ファイルに書けなかった曲 ${r.errors.length}曲:\n${r.errors.slice(0, 4).join('\n')}`, true);
    return r;
  } catch (e) { toast(e.message, true); }
}
async function loadLabels() {
  try { const r = await api('/api/labels', {}); S.labels = r.labels; S.labelsToFile = r.to_file; renderLabelNav(); } catch { /* 古いサーバー */ }
}
function renderLabelNav() {
  const nav = $('#labelNav'), head = $('#labelHead'), names = labelNames();
  const show = names.length > 0;
  head.hidden = !show;
  nav.hidden = !show;
  $('#labelHeadN').textContent = names.length || '';
  nav.innerHTML = names.map(name => `<button data-label="${esc(name)}" title="${esc(name)}"><span>${esc(name)}</span><span class="n">${S.labels[name]}</span></button>`).join('');
  updateLabelNavActive();
}
function updateLabelNavActive() {
  $$('#labelNav [data-label]').forEach(b => b.classList.toggle('on', S.view === 'songs' && S.search === `label:=${qq(b.dataset.label)}`));
}
function ratingCounts() {
  const counts = Array(6).fill(0);
  for (const t of S.tracks) {
    const rating = Number(t.rating);
    if (Number.isInteger(rating) && rating >= 1 && rating <= 5) counts[rating]++;
  }
  return counts;
}
function renderRatingNav() {
  const nav = $('#ratingNav'), head = $('#ratingHead'), counts = ratingCounts();
  const ratings = [5, 4, 3, 2, 1].filter(rating => counts[rating]);
  const scroll = nav.scrollTop;
  head.hidden = !ratings.length;
  nav.hidden = !ratings.length;
  $('#ratingHeadN').textContent = counts.reduce((a, b) => a + b, 0) || '';
  nav.innerHTML = ratings.map(rating => `<button data-rating="${rating}" title="★${rating} の曲"><span class="rating-stars"><b>${'★'.repeat(rating)}</b><i>${'☆'.repeat(5 - rating)}</i></span><span class="n">${counts[rating]}</span></button>`).join('');
  nav.scrollTop = scroll;
  updateRatingNavActive();
}
function updateRatingNavActive() {
  $$('#ratingNav [data-rating]').forEach(b => b.classList.toggle('on', S.view === 'songs' && S.search === `rating:=${b.dataset.rating}`));
}
// 右クリックの「ラベル ▸」：全部に付いていれば ✓（押すと外す）、新しいラベル
function labelMenu(ids) {
  const ts = ids.map(id => S.byId.get(id)).filter(t => t && !t.isVideo);
  if (!ts.length) return [];
  const names = labelNames().slice(0, 25);
  return [{ label: 'ラベル', sub: [
    ...names.map(n => {
      const k = ts.filter(t => (t.labels || []).includes(n)).length;
      return { label: `${k === ts.length ? '✓ ' : k ? '－ ' : '　'}${n}`, fn: () => editLabels(ts.map(t => t.id), k === ts.length ? { remove: [n] } : { add: [n] }) };
    }),
    ...(names.length ? [{ sep: true }] : []),
    { label: '新しいラベル…', fn: async () => {
      const v = await askText(`${ts.length > 1 ? `${ts.length}曲に` : ''}付けるラベル（「;」で区切るといくつも）`, '', '付ける');
      if (v) editLabels(ts.map(t => t.id), { add: v.split(/[;；]/).map(x => x.trim()).filter(Boolean) });
    } },
    ...(names.length ? [{ label: 'このラベルの曲を見る', sub: names.map(n => ({ label: n, fn: () => openSearch(`label:=${qq(n)}`) })) }] : []),
  ] }];
}
let tagLabelListSeq = 0;
// 評価の下に表示するラベル操作（部分選択のラベルは押すと全曲に付与）
function renderTagLabels(box, ids, allowEditMode = true) {
  const ts = ids.map(id => S.byId.get(id)).filter(t => t && !t.isVideo);
  if (!ts.length) { box.innerHTML = ''; return; }
  const cnt = new Map();
  for (const t of ts) for (const x of t.labels || []) cnt.set(x, (cnt.get(x) || 0) + 1);
  const canEdit = () => !PB.tagQuickEditLock || (allowEditMode && S.tagEdit);
  const editable = canEdit();
  const listId = `tag-label-list-${++tagLabelListSeq}`;
  box.innerHTML = `<span class="muted">ラベル</span>${[...cnt].map(([x, n]) => `<span class="lbl${n < ts.length ? ' part' : ''}" ${n < ts.length ? `title="${n} / ${ts.length}曲に付いています。押すと全部に付けます" data-lall="${esc(x)}"` : ''}>${esc(x)}${editable ? `<button data-ldel="${esc(x)}" title="外す">✕</button>` : ''}</span>`).join('')}
    ${editable ? `<input class="lbl-in" list="${listId}" placeholder="＋ ラベルを足す"><datalist id="${listId}">${labelNames().map(x => `<option value="${esc(x)}">`).join('')}</datalist>`
      : (cnt.size ? '' : `<span class="muted">${allowEditMode ? 'なし（「✎ 編集する」で付けられます）' : 'なし（「タグを編集」から付けられます）'}</span>`)}`;
  box.onclick = async e => {
    if (!canEdit()) return;
    const d = e.target.closest('[data-ldel]');
    if (d) { await editLabels(ts.map(t => t.id), { remove: [d.dataset.ldel] }); renderTagLabels(box, ids, allowEditMode); return; }
    const a = e.target.closest('[data-lall]');
    if (a) { await editLabels(ts.map(t => t.id), { add: [a.dataset.lall] }); renderTagLabels(box, ids, allowEditMode); }
  };
  const inp = box.querySelector('.lbl-in');
  if (inp) inp.onkeydown = async e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    if (!canEdit()) return;
    e.preventDefault();
    const v = inp.value.split(/[;；]/).map(x => x.trim()).filter(Boolean);
    if (!v.length) return;
    await editLabels(ts.map(t => t.id), { add: v });
    renderTagLabels(box, ids, allowEditMode);
    box.querySelector('.lbl-in')?.focus();
  };
}
// ---------- 配信（OBS）に再生中の曲を出す ----------
// 見た目は URL（/obs?…）に入れる。ここで選ぶと横の見本が変わり、URL をコピーして OBS のブラウザソースに貼る
const OBS_DEF = { layout: 'card', bg: 'dark', bgc: '#202533', fg: '#ffffff', acc: '#7c9cff', size: 100, r: 14, w: 520, font: 'sans', align: 'left', anim: 'slide',
  hp: true, flow: true, shadow: true, label: 'Now Playing', show: ['art', 'title', 'artist', 'label'] };
let OBS = { ...OBS_DEF, ...JSON.parse(localStorage.getItem('mp.obs') || '{}') };
function obsQuery(o = OBS) {
  const p = new URLSearchParams();
  const put = (k, v, d) => { if (String(v) !== String(d)) p.set(k, v); };
  put('layout', o.layout, OBS_DEF.layout);
  put('bg', o.bg === 'color' ? o.bgc.replace('#', '') + 'e6' : o.bg, OBS_DEF.bg);
  put('fg', o.fg.replace('#', ''), o.bg === 'light' ? '1d2030' : 'ffffff');
  put('acc', o.acc.replace('#', ''), '7c9cff');
  put('size', o.size, 100); put('r', o.r, 14); put('w', o.w, 520);
  put('font', o.font, 'sans'); put('align', o.align, 'left'); put('anim', o.anim, 'slide');
  put('hp', o.hp ? 1 : 0, 1); put('flow', o.flow ? 1 : 0, 1); if (o.bg !== 'none') put('shadow', o.shadow ? 1 : 0, o.bg === 'light' ? 0 : 1);
  put('label', o.label, OBS_DEF.label);
  put('show', o.show.join(','), OBS_DEF.show.join(','));
  const q = p.toString();
  return q ? '?' + q : '';
}
const obsUrl = () => `${location.origin}/obs${obsQuery()}`;
function renderObs() {
  const box = $('#obsSet');
  if (!box) return;
  const o = OBS;
  const sel = (k, opts) => `<select data-o="${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(o[k]) === String(v) ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const SHOW = [['art', 'ジャケット'], ['title', '曲名'], ['artist', 'アーティスト'], ['album', 'アルバム'], ['label', '見出し'], ['bar', '進み具合のバー'], ['time', '時間']];
  box.innerHTML = `<div class="obs-grid">
    <div class="obs-form">
      <label>形${sel('layout', [['card', 'カード（ジャケット＋文字）'], ['line', '1 行（細い帯）'], ['big', 'ジャケットを大きく'], ['text', '文字だけ']])}</label>
      <label>背景${sel('bg', [['dark', '半透明の黒'], ['black', '黒'], ['light', '白'], ['none', 'なし（文字に影）'], ['color', '色を選ぶ']])}</label>
      ${o.bg === 'color' ? `<label>背景の色<input type="color" data-o="bgc" value="${o.bgc}"></label>` : ''}
      <label>文字の色<input type="color" data-o="fg" value="${o.fg}"></label>
      <label>強調の色（見出し・バー）<input type="color" data-o="acc" value="${o.acc}"></label>
      <label>大きさ <b>${o.size}%</b><input type="range" data-o="size" min="50" max="250" step="10" value="${o.size}"></label>
      <label>幅（いちばん広いとき） <b>${o.w}px</b><input type="range" data-o="w" min="240" max="1400" step="20" value="${o.w}"></label>
      <label>角の丸さ <b>${o.r}px</b><input type="range" data-o="r" min="0" max="32" step="1" value="${o.r}"></label>
      <label>フォント${sel('font', [['sans', 'ゴシック'], ['round', '丸ゴシック'], ['serif', '明朝'], ['mono', '等幅']])}</label>
      <label>寄せる${sel('align', [['left', '左'], ['right', '右']])}</label>
      <label>曲が変わるときの動き${sel('anim', [['slide', 'スライド'], ['fade', 'ふわっと'], ['none', 'なし']])}</label>
      <label>見出しの文字<input data-o="label" value="${esc(o.label)}" maxlength="40" placeholder="Now Playing"></label>
      <div class="obs-show"><span class="muted">出すもの</span>${SHOW.map(([k, l]) => `<label class="check"><input type="checkbox" data-show="${k}" ${o.show.includes(k) ? 'checked' : ''}> ${l}</label>`).join('')}</div>
      <label class="check"><input type="checkbox" data-o="hp" ${o.hp ? 'checked' : ''}> 止めているときは隠す</label>
      <label class="check"><input type="checkbox" data-o="flow" ${o.flow ? 'checked' : ''}> 長い曲名は流す</label>
      ${o.bg !== 'none' ? `<label class="check"><input type="checkbox" data-o="shadow" ${o.shadow ? 'checked' : ''}> 文字に影を付ける</label>` : ''}
    </div>
    <div class="obs-prev"><span class="muted">見本（実際は背景が透明です）</span><iframe id="obsPrev" src="/obs${obsQuery()}${obsQuery() ? '&' : '?'}demo=1" title="見本"></iframe></div>
  </div>
  <div class="row"><input id="obsUrl" readonly value="${esc(obsUrl())}" style="flex:1"><button id="obsCopy" class="primary">URL をコピー</button><button id="obsReset" class="ghost">はじめに戻す</button></div>
  <p class="muted">OBS のブラウザソースは、幅 ${Math.max(600, o.w + 60)}・高さ ${o.layout === 'big' ? Math.round(o.w * 1.5) : Math.round(160 * o.size / 100)} くらいにしてください（はみ出す分は OBS で切れます）。</p>
  <h4 style="margin:22px 0 6px">配信に音を入れる</h4>
  <p class="obs-warn">⚠ OBS の「アプリケーション音声キャプチャ」で Kanade のウィンドウを選んでも、音は取れません（Kanade の画面の部品は、音を囲われた別の処理で鳴らしているため。Edge・Teams なども同じです）。配信に音を入れるときは、下のブラウザソースを使ってください。OBS が同じ曲を同じ位置で鳴らします。</p>
  <ol class="muted" style="font-size:12px;line-height:1.8;padding-left:20px;margin:4px 0">
    <li>OBS の「ソース」→「＋」→「ブラウザ」で、下の URL を貼る（幅・高さは 1 で大丈夫。見えるものはありません）</li>
    <li>「<b>OBS で音声を制御する</b>」にチェックを入れる → 音声ミキサーに出ます。配信の音量はそこで変えてください</li>
    <li>「デスクトップ音声」も入れていると Kanade の音が 2 回入るので、デスクトップ音声はミュートにするか、Kanade のほうを別の機器（ヘッドホンなど）で聴いてください</li>
  </ol>
  <div class="row"><input id="obsAudioUrl" readonly value="${location.origin}/obs-audio" style="flex:1"><button id="obsAudioCopy" class="ghost">URL をコピー</button></div>
  <p class="muted" style="font-size:12px">Kanade の音量・イコライザー・クロスフェードは通りません（元の音のまま）。ミュージックビデオの音は入りません。</p>`;
  const save = () => { localStorage.setItem('mp.obs', JSON.stringify(OBS)); };
  const refresh = (full) => {
    save();
    if (full) { renderObs(); return; }
    $('#obsUrl').value = obsUrl();
    $('#obsPrev').src = `/obs${obsQuery()}${obsQuery() ? '&' : '?'}demo=1`;
    box.querySelectorAll('label > b').forEach(b => { const inp = b.parentElement.querySelector('input[type=range]'); if (inp) b.textContent = inp.dataset.o === 'size' ? `${inp.value}%` : `${inp.value}px`; });
  };
  box.oninput = e => {
    const k = e.target.dataset.o;
    if (k && e.target.type === 'range') { OBS[k] = +e.target.value; refresh(false); }
    else if (k && (e.target.type === 'color' || e.target.tagName === 'INPUT') && e.target.type !== 'checkbox') { OBS[k] = e.target.value; clearTimeout(OBS._t); OBS._t = setTimeout(() => refresh(false), 300); }
  };
  box.onchange = e => {
    const k = e.target.dataset.o, sh = e.target.dataset.show;
    if (sh) { OBS.show = e.target.checked ? [...new Set([...OBS.show, sh])] : OBS.show.filter(x => x !== sh); refresh(false); return; }
    if (!k) return;
    if (e.target.type === 'checkbox') { OBS[k] = e.target.checked; refresh(false); return; }
    if (e.target.tagName === 'SELECT') {
      OBS[k] = e.target.value;
      if (k === 'bg') { OBS.fg = OBS.bg === 'light' ? '#1d2030' : (OBS.fg === '#1d2030' ? '#ffffff' : OBS.fg); OBS.shadow = OBS.bg !== 'light'; }
      refresh(true);
    }
  };
  $('#obsAudioCopy').onclick = () => navigator.clipboard.writeText($('#obsAudioUrl').value).then(() => toast('URL をコピーしました。OBS のブラウザソースの「URL」に貼ってください'), () => { $('#obsAudioUrl').select(); toast('コピーできませんでした。Ctrl+C でコピーしてください', true); });
  $('#obsCopy').onclick = async () => {
    try { await navigator.clipboard.writeText(obsUrl()); toast('URL をコピーしました。OBS のブラウザソースの「URL」に貼ってください'); }
    catch { $('#obsUrl').select(); toast('コピーできませんでした。URL を選んだので Ctrl+C でコピーしてください', true); }
  };
  $('#obsReset').onclick = () => { OBS = { ...OBS_DEF }; refresh(true); };
}

// 設定の「ライブラリ」：Discogs のトークン
async function renderDiscogs(r = null) {
  try { r = r || await api('/api/discogs', {}); } catch { return; }
  $('#discogsToken').value = '';
  $('#discogsToken').placeholder = r.has_token ? `保存しています（${r.hint}）。変えるときは貼り直す` : 'トークンを貼る';
  $('#discogsClear').hidden = !r.has_token;
  $('#discogsState').textContent = r.error ? r.error : r.user ? `${r.user} のトークンで探します` : r.has_token ? 'トークンを保存しています' : '使っていません';
  $('#discogsState').classList.toggle('err-text', !!r.error);
}
async function renderAcoustid(r = null) {
  try { r = r || await api('/api/acoustid/status'); } catch (e) { $('#acoustidState').textContent = e.message; return; }
  $('#acoustidAppKey').value = $('#acoustidUserKey').value = '';
  $('#acoustidAppKey').placeholder = r.has_app_key ? 'アプリキーを保存しています（変えるときは貼り直す）' : 'アプリキー';
  $('#acoustidUserKey').placeholder = r.has_user_key ? 'ユーザーキーを保存しています（変えるときは貼り直す）' : 'ユーザーキー';
  $('#fpcalcPath').value = r.fpcalc || '';
  $('#acoustidClear').hidden = !r.has_app_key && !r.has_user_key && !r.fpcalc;
  $('#acoustidState').textContent = `${r.fpcalc ? 'fpcalc を使えます' : 'fpcalc が未設定です'} · ${r.has_app_key ? 'アプリキー設定済み' : 'アプリキー未設定'} · ${r.has_user_key ? 'ユーザーキー設定済み' : 'ユーザーキー未設定'}`;
}
$('#acoustidSave').onclick = async () => {
  try { renderAcoustid(await api('/api/acoustid/settings', { app_key: $('#acoustidAppKey').value.trim(), user_key: $('#acoustidUserKey').value.trim(), fpcalc_path: $('#fpcalcPath').value.trim() })); toast('AcoustID の設定を保存しました'); }
  catch (e) { toast(e.message, true); }
};
$('#acoustidClear').onclick = async () => {
  try { renderAcoustid(await api('/api/acoustid/settings', { clear: true })); toast('AcoustID の設定を外しました'); }
  catch (e) { toast(e.message, true); }
};
$('#discogsSave').onclick = async () => {
  const v = $('#discogsToken').value.trim();
  try { renderDiscogs(await api('/api/discogs', v ? { token: v, test: true } : { test: true })); } catch (e) { toast(e.message, true); }
};
$('#discogsClear').onclick = async () => { try { renderDiscogs(await api('/api/discogs', { token: '' })); toast('Discogs のトークンを外しました'); } catch (e) { toast(e.message, true); } };
// 設定の「ライブラリ」：ラベルのファイル保存
async function renderLabelSettings() {
  await loadLabels();
  const box = $('#labelSettings');
  const names = labelNames();
  box.innerHTML = `<label class="check"><input type="checkbox" id="lblToFile" ${S.labelsToFile ? 'checked' : ''}> ラベルを曲のファイルにも書く（MP3・FLAC・Ogg・M4A のタグの KANADE_LABELS。ほかの PC や、ファイルを動かしたときも残ります）</label>
    <div class="row"><button class="ghost" id="lblExport" ${names.length ? '' : 'disabled'}>今あるラベルを全部ファイルに書き出す</button></div>`;
  $('#lblToFile').onchange = async e => {
    try { await api('/api/labels', { to_file: e.target.checked }); S.labelsToFile = e.target.checked; toast(e.target.checked ? 'これからはラベルを曲のファイルにも書きます（今あるものは「書き出す」で）' : 'ラベルは Kanade の中だけに保存します'); }
    catch (er) { toast(er.message, true); }
  };
  $('#lblExport').onclick = async () => {
    if (!(await ask(`ラベルの付いた曲のファイルに、ラベルを書きます（ほかのタグはそのまま）。よろしいですか？`, '書き出す'))) return;
    try { await api('/api/labels', { export: true }); S.jobWatching = true; pollJob(); } catch (er) { toast(er.message, true); }
  };
}

async function setTrackSettings(ids, values) {
  try {
    const r = await api('/api/tracks/settings', { ids, values });
    replaceTracks(r.tracks);
    if (Object.prototype.hasOwnProperty.call(values, 'rating')) renderRatingNav();
    drawRows();
    if (S.view === 'nowplaying' && ids.includes(S.queue[S.qi])) render();
    return r;
  } catch (e) { toast(e.message, true); }
}

// 「1:23」「1:23.5」「83」 → 秒
function parseTime(s) {
  s = String(s || '').trim();
  if (!s) return null;
  const p = s.split(':').map(Number);
  if (p.some(isNaN)) return NaN;
  return p.reduce((a, b) => a * 60 + b, 0);
}

function drawRows() {
  const body = S.listBody;
  if (!body || !body.isConnected) return;
  const spacer = body.firstElementChild;
  const top = body.scrollTop, h = body.clientHeight || 800;
  const a = Math.max(0, Math.floor(top / ROW) - 8);
  const b = Math.min(S.visible.length, Math.ceil((top + h) / ROW) + 8);
  const playing = S.queue[S.qi];
  const resumeCol = TITLE_COLS.find(k => shownCols.includes(k));   // 「続き 12:34」は曲名の列に
  let html = '';
  for (let i = a; i < b; i++) {
    const t = S.byId.get(S.visible[i]);
    if (!t) continue;
    const pk = S.pick ? S.pick.ids.indexOf(t.id) + 1 : 0;
    const no = S.pick ? (pk ? `<b class="pick-no">${pk}</b>` : '') : S.numMode === 'track' ? (t.track || '') : i + 1;
    const cls = 'trow' + (S.sel.has(t.id) ? ' sel' : '') + (t.id === playing ? ' playing' : '') + (pk ? ' picked' : '');
    const cells = shownCols.map(k => {
      const c = COL[k];
      if (k === 'no') return `<span class="c-no">${t.id === playing && !pk ? '♪' : no}</span>`;
      if (k === 'rating') return `<span class="c-rating stars">${starsHtml(t.rating)}</span>`;
      if (k === 'labels') return `<span class="c-labels">${(t.labels || []).map(x => `<i class="lbl">${esc(x)}</i>`).join('')}</span>`;
      if (k === 'jacket') return '<span class="c-jacket"></span>';
      if (k === 'thumb') { const a = trackArt(t) || albumArt([t]); return `<span class="c-thumb">${a ? `<img loading="lazy" src="${a}" alt="" draggable="false">` : ''}</span>`; }
      if (k === 'dev') return `<span class="c-dev">${devTrackMarks(t)}</span>`;
      if (k === 'hr') return `<span class="c-hr">${isHiRes(t) ? `<b class="hr" title="ハイレゾ（${esc(qualityText(t))}）">HR</b>` : ''}</span>`;
      const miss = c.miss && c.miss(t);
      const v = miss ? '（なし）' : String(c.val(t) ?? '');
      const fromFile = k === 'title' && !t.title;   // タグに曲名がないので、ファイル名を出している
      const tip = fromFile ? `タグに曲名がないので、ファイル名を出しています（${t.file}）` : k === 'title' ? t.file : v;
      const res = k === resumeCol && resumeAt(t) ? `<i class="resume-mark" title="${fmt(t.resume_pos)} まで聴きました。次はその少し前から流します">続き ${fmt(t.resume_pos)}<b data-resume-clear title="続きの位置を消す（次は最初から）">×</b></i>` : '';
      return `<span class="c-${k}${c.num ? ' r' : ''}${miss ? ' missing' : ''}${fromFile ? ' from-file' : ''}" title="${esc(tip)}">${res}${esc(v)}</span>`;
    }).join('');
    html += `<div class="${cls}" data-i="${i}" draggable="true" style="top:${i * ROW}px">${cells}</div>`;
  }
  if (shownCols.includes('jacket')) html += jacketHtml(a, b);
  spacer.innerHTML = html;
}

// ジャケットを押したら、そのアルバムの曲をまとめて選ぶ（Ctrl で足す）
async function selectRun(r, e) {
  const run = S.runs?.[r];
  if (!run) return;
  const next = new Set(e.ctrlKey || e.metaKey ? S.sel : []);
  for (let i = run.start; i < run.end; i++) next.add(S.visible[i]);
  S.anchor = run.start;
  await setSel(next);
}

// 続けて並んでいる同じアルバムの曲を 1 つにまとめ、左にジャケット・アルバム名を出す
function albumRuns() {
  if (S.runsFor === S.visible) return S.runs;
  const runs = [];
  let prev = null;
  S.visible.forEach((id, i) => {
    const t = S.byId.get(id);
    const k = t ? albumKey(t) : '';
    if (k !== prev) { runs.push({ start: i, end: i + 1 }); prev = k; } else runs[runs.length - 1].end = i + 1;
  });
  S.runs = runs; S.runsFor = S.visible;
  return runs;
}
function jacketHtml(a, b) {
  const runs = albumRuns();
  // a〜b にかかるまとまりを探す（二分探索）
  let lo = 0, hi = runs.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (runs[m].start <= a) lo = m; else hi = m - 1; }
  let html = '';
  for (let r = lo; r < runs.length && runs[r].start < b; r++) {
    const { start, end } = runs[r];
    const ts = S.visible.slice(start, end).map(id => S.byId.get(id)).filter(Boolean);
    const t = ts[0];
    if (!t) continue;
    const n = end - start, art = albumArt(ts);
    const hr = ts.some(isHiRes) ? '<b class="hr">HR</b>' : '';
    // ジャケットは、入りきるだけ曲があるアルバムだけ（Media Go と同じ）。少ないときは名前だけ
    const withArt = n * ROW >= 190;
    const lines = withArt ? 2 : Math.max(1, Math.min(3, n * 2 - 1));   // 名前に使える行数
    const sel = ts.every(x => S.sel.has(x.id));
    html += `<div class="jk${sel ? ' sel' : ''}${withArt ? '' : ' text'}" data-run="${r}" style="top:${start * ROW}px;height:${n * ROW}px">
      <div class="jk-in">${withArt ? (art ? `<img loading="lazy" src="${art}" alt="" draggable="false">` : '<span class="noart">♪</span>') : ''}
        <div class="jk-t" style="-webkit-line-clamp:${lines}" title="${esc(t.album || '')}">${hr}${esc(t.album || '（アルバムなし）')}</div>
        ${withArt || n >= 3 ? `<div class="jk-s">${esc(aArtist(t) || '')}</div>` : ''}
      </div></div>`;
  }
  return html;
}

async function clickRow(i, e) {
  const id = S.visible[i];
  const next = new Set(e.ctrlKey || e.metaKey || (e.shiftKey && e.ctrlKey) ? S.sel : []);
  if (e.shiftKey && S.anchor >= 0) {
    const [a, b] = [Math.min(S.anchor, i), Math.max(S.anchor, i)];
    for (let k = a; k <= b; k++) next.add(S.visible[k]);
  } else if (e.ctrlKey || e.metaKey) {
    next.has(id) ? next.delete(id) : next.add(id);
    S.anchor = i;
  } else {
    next.add(id);
    S.anchor = i;
  }
  await setSel(next);
}

async function setSel(next) {
  const same = next.size === S.sel.size && [...next].every(id => S.sel.has(id));
  if (same) return;
  if (!(await confirmDiscard())) return;
  S.sel = next;
  S.panelIds = null;   // 一覧で選び直したら、キューなどから開いた曲ではなく選んだ曲
  drawRows();
  afterSelect();
}

function afterSelect() {
  updateToolbar();
  updateStatus();
  // 選び直したら「見るだけ」に戻す（うっかり別の曲を書き換えないように）
  if (S.panel === 'tags') { S.tagEdit = false; renderPanel(); }
}

function selectedInOrder() {
  const inView = S.visible.filter(id => S.sel.has(id));
  return inView.length === S.sel.size ? inView : [...S.sel];
}

function selectedIds() {
  if (S.mode === 'grid') {
    return S.gridAlbums.filter(a => S.selAlb.has(a.key))
      .flatMap(a => a.tracks.slice().sort(byAlbumOrder).map(t => t.id));
  }
  if (S.mode === 'list') return selectedInOrder();
  return [];
}

function updateToolbar() {
  const n = selectedIds().length;
  $('#toolbar').classList.toggle('empty', !n);
  // 操作の説明（ダブルクリックで再生 など）は出さない（ユーザーと決めた。見れば分かるため）
  $('#hint').textContent = '';
}

function updateStatus() {
  const info = (label, ts) => `${label}（${ts.length}曲・${fmt(sum(ts, t => t.duration))}・${fmtSize(sum(ts, t => t.size))}）`;
  let txt = '';
  if (S.view === 'vartists') {
    txt = `ミュージックビデオ：アーティスト ${new Set(S.videos.map(v => vArtist(v) || '')).size}人（${S.videos.length}本）`;
  } else if (S.view === 'videos') {
    const linked = S.videos.filter(v => v.track_id).length;
    txt = `ミュージックビデオ：${S.videos.length}本（曲と結び付いている ${linked}本・${fmtSize(sum(S.videos, v => v.size))}）`;
  } else if (S.mode === 'grid') {
    const sel = S.gridAlbums.filter(a => S.selAlb.has(a.key));
    const base = sel.length ? sel : S.gridAlbums;
    txt = info(`${sel.length ? '選択したアルバム' : 'アルバム'}：${base.length}`, base.flatMap(a => a.tracks));
  } else if (S.mode === 'list') {
    const ids = S.sel.size ? selectedInOrder() : S.visible;
    txt = info(S.sel.size ? '選択した曲' : '曲', ids.map(id => S.byId.get(id)).filter(Boolean));
  } else if (S.mode === 'groups') {
    txt = `${S.groupItems.length}件`;
  }
  $('#status').textContent = txt;
}

// ---------- アルバムの並び ----------

function groupAlbums(list) {
  const m = new Map();
  for (const t of list) {
    const k = albumKey(t);
    let a = m.get(k);
    if (!a) m.set(k, a = { key: k, album: t.album || '', artist: aArtist(t), tracks: [], year: '', sa: sortAArtist(t), sal: sortAlbum(t), added: 0 });
    a.tracks.push(t);
    if ((t.added || 0) > a.added) a.added = t.added;
    if (!a.year && t.year) a.year = String(t.year).slice(0, 4);
  }
  const albums = [...m.values()];
  for (const a of albums) a.art = albumArt(a.tracks);
  return albums;
}

// アルバム一覧の並び（Media Go のように、アーティスト・年・アルバム名・追加日。逆順も）
const ALBSORT = Object.assign({ by: 'artist', rev: false }, JSON.parse(localStorage.getItem('mp.albsort') || '{}'));
const ALBSORT_LABEL = { artist: 'アーティスト順', year: '年順', album: 'アルバム名順', added: '追加日順' };
const byArtistAlbum = (a, b) => collator.compare(a.sa, b.sa) || collator.compare(a.sal, b.sal);
const ALBSORT_FN = {
  artist: byArtistAlbum,
  year: (a, b) => collator.compare(b.year, a.year) || byArtistAlbum(a, b),     // 新しい年から
  album: (a, b) => collator.compare(a.sal, b.sal) || collator.compare(a.sa, b.sa),
  added: (a, b) => b.added - a.added || byArtistAlbum(a, b),                    // 新しく入れたものから
};
if (ALBSORT.sep === undefined) ALBSORT.sep = true;

// アーティスト・ジャンル・年・フォルダの並び（タブごとに覚える）
const GSORT_LABEL = {
  artists: { name: '名前順', tracks: '曲数順', albums: 'アルバム数順', added: '追加日順' },
  genres: { name: '名前順', tracks: '曲数順', albums: 'アルバム数順', added: '追加日順' },
  years: { year: '年順', tracks: '曲数順', albums: 'アルバム数順' },
  folders: { name: '場所順', tracks: '曲数順', added: '追加日順' },
};
const GSORT = JSON.parse(localStorage.getItem('mp.gsort') || '{}');
for (const v in GSORT_LABEL) GSORT[v] = Object.assign({ by: Object.keys(GSORT_LABEL[v])[0], rev: false, sep: true }, GSORT[v]);
// ミュージックビデオの並び・区切り・表示するもの（すべて／曲と結び付いている／いない）
const VSORT_LABEL = { name: '名前順', artist: 'アーティスト順', song: '結び付いた曲の順', added: '追加日順', size: '大きさ順' };
const VSORT = Object.assign({ by: 'name', rev: false, sep: true, show: 'all' }, JSON.parse(localStorage.getItem('mp.vsort') || '{}'));
const VSHOW_LABEL = { all: 'すべて表示', linked: '曲と結び付いている MV だけ', unlinked: '結び付いていない MV だけ' };
// 今の画面の並べ替え（なければ null）
function curSort() {
  if (S.view === 'videos') return { labels: VSORT_LABEL, st: VSORT, save: () => localStorage.setItem('mp.vsort', JSON.stringify(VSORT)),
    extra: Object.entries(VSHOW_LABEL).map(([k, l]) => ({ label: `${VSORT.show === k ? '●' : '　'} ${l}`, k })) };
  if (S.mode === 'grid' && S.view === 'albums') return { labels: ALBSORT_LABEL, st: ALBSORT, save: () => localStorage.setItem('mp.albsort', JSON.stringify(ALBSORT)) };
  if (S.mode === 'groups' && GSORT_LABEL[S.view]) return { labels: GSORT_LABEL[S.view], st: GSORT[S.view], save: () => localStorage.setItem('mp.gsort', JSON.stringify(GSORT)) };
  return null;
}
// 区切りが意味を持つ並び（曲数順などは区切らない）
const sepUseful = by => !['tracks', 'albums', 'size'].includes(by);
function updateAlbSortBtn() {
  const cs = curSort();
  $('#albSort').hidden = !cs;
  if (cs) $('#albSort').textContent = `${cs.labels[cs.st.by] || ''}${cs.st.rev ? '（逆）' : ''} ▾`;
}
function albSortMenu(x, y) {
  const cs = curSort();
  if (!cs) return;
  const st = cs.st;
  const set = (k, v) => { st[k] = v; cs.save(); render(); };
  showMenu(x, y, [
    ...Object.entries(cs.labels).map(([k, label]) => ({ label: `${st.by === k ? '●' : '　'} ${label}に並べ替え`, fn: () => set('by', k) })),
    { sep: true },
    { label: `${st.rev ? '✓' : '　'} 逆の順番`, fn: () => set('rev', !st.rev) },
    { label: `${st.sep ? '✓' : '　'} 区切りを表示${S.view === 'years' ? '（年代）' : S.view === 'folders' ? '（親フォルダ）' : S.view === 'videos' && st.by === 'artist' ? '（アーティストごと）' : '（A・B・C…）'}`,
      fn: () => set('sep', !st.sep), disabled: !sepUseful(st.by) },
    ...(cs.extra ? [{ sep: true }, ...cs.extra.map(x => ({ label: x.label, fn: () => set('show', x.k) }))] : []),
    // アルバムの並び：ジャケットを並べる／1 行ずつ（下の ▦／☰ と同じ）
    ...(S.mode === 'grid' || S.mode === 'groups' || S.view === 'videos' ? [{ sep: true },
      { label: `${curView() === 'grid' ? '●' : '　'} ${S.mode === 'groups' ? 'ならべて表示' : 'ジャケットを並べる'}`, fn: () => setCurView('grid') },
      { label: `${curView() === 'list' ? '●' : '　'} 1 行ずつ（一覧）`, fn: () => setCurView('list') }] : []),
  ]);
}
// アーティストなどの1件の、見出し・キーで飛ぶときの文字
function groupSection(g, type, by) {
  if (!g.value) return groupLabel(type, '') || '不明';
  if (by === 'added') { const d = new Date(g.added * 1000); return g.added ? `${d.getFullYear()}年${d.getMonth() + 1}月` : '不明'; }
  if (type === 'year') return `${Math.floor(+g.value / 10) * 10}年代`;
  if (type === 'folder') {
    // 親フォルダを、全部に共通する上のフォルダからの相対で（長いパスにしない）
    const d = dirname(g.value), root = S.groupRoot || '';
    const rel = d.startsWith(root) ? d.slice(root.length).replace(/^[\\/]+/, '') : d;
    return rel ? `${basename(root) || root}\\${rel}` : (basename(root) || root || d);
  }
  return initialOf(g.sname);
}

// 区切りの見出し：A〜Z、数字・記号は #、かなは「あ・か・さ…」の行、漢字などは「その他」
const KANA_ROWS = 'あかさたなはまやらわ';
const KANA_HEADS = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん';
function initialOf(s) {
  const c = (s || '').trim().normalize('NFKC').charAt(0).toUpperCase();
  if (!c) return '#';
  if (/[A-Z]/.test(c)) return c;
  if (/[0-9\p{P}\p{S}]/u.test(c)) return '#';
  // カタカナ → ひらがな、濁点・小さい字を外す
  let h = c.replace(/[ァ-ヶ]/, k => String.fromCharCode(k.charCodeAt(0) - 0x60)).normalize('NFD').charAt(0);
  h = { 'ぁ': 'あ', 'ぃ': 'い', 'ぅ': 'う', 'ぇ': 'え', 'ぉ': 'お', 'っ': 'つ', 'ゃ': 'や', 'ゅ': 'ゆ', 'ょ': 'よ', 'ゎ': 'わ', 'ゔ': 'う' }[h] || h;
  const p = KANA_HEADS.indexOf(h);
  if (p >= 0) return KANA_ROWS[Math.min(9, Math.floor(p / 5))] + '行';
  return 'その他';
}
// 並び順ごとの見出しと、キーで飛ぶときに見る文字
function albSection(a, by) {
  if (!a.album) return 'アルバムなし';
  if (by === 'year') return a.year ? a.year + '年' : '年なし';
  if (by === 'added') { const d = new Date(a.added * 1000); return a.added ? `${d.getFullYear()}年${d.getMonth() + 1}月` : '不明'; }
  return initialOf(by === 'album' ? a.sal : a.sa);
}
const normJ = s => (s || '').normalize('NFKC').toUpperCase();
// 読み（並べ替えのタグ）と、見えている名前の両方で探す
const albJumpTexts = (a, by) => by === 'year' ? [a.year || '']
  : by === 'album' ? [normJ(a.sal), normJ(a.album)] : [normJ(a.sa), normJ(a.artist)];

const ROMA_ROW = { A: 'あ行', I: 'あ行', U: 'あ行', E: 'あ行', O: 'あ行', K: 'か行', G: 'か行', S: 'さ行', Z: 'さ行', J: 'さ行', T: 'た行', D: 'た行', C: 'た行',
  N: 'な行', H: 'は行', B: 'は行', P: 'は行', F: 'は行', M: 'ま行', Y: 'や行', R: 'ら行', W: 'わ行' };
// 打った文字を画面のまん中に少しだけ出す（見つからないときは薄く）
function jumpHint(text, ok) {
  let el = $('#jumpHint');
  if (!el) { el = document.createElement('div'); el.id = 'jumpHint'; document.body.append(el); }
  el.textContent = text;
  el.classList.toggle('miss', !ok);
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 700);
}

// アルバム一覧でキーを打つと、その文字から始まるところへ飛ぶ（続けて打てば「DE」→ DECO*27 など）
// 日本語入力がオンだと e.key が「Process」になるので、押したキーの位置（e.code）から文字を出す
let jumpBuf = '', jumpAt = 0;
document.addEventListener('keydown', e => {
  if (!curSort() || e.ctrlKey || e.metaKey || e.altKey) return;
  const m = /^(?:Key([A-Z])|Digit([0-9])|Numpad([0-9]))$/.exec(e.code || '');
  if (!m) return;
  const t = e.target;
  if (t.closest?.('textarea, select, dialog, [contenteditable]') || !$('#menu').hidden) return;
  if (t.matches?.('input') && !['range', 'checkbox', 'radio', 'button'].includes(t.type)) return;   // 文字を打つ欄では飛ばない
  const ch = m[1] || m[2] || m[3];
  const now = Date.now();
  jumpBuf = (now - jumpAt < 900 ? jumpBuf : '') + ch;
  jumpAt = now;
  e.preventDefault();
  if (S.mode === 'groups') { jumpGroup(); return; }
  if (S.view === 'videos') { jumpVideo(); return; }
  const by = ALBSORT.by, list = S.gridAlbums;
  const find = f => list.findIndex(f);
  // ① 並び順の名前（読み・表示名）が打った文字で始まる
  let i = find(a => albJumpTexts(a, by).some(x => x.startsWith(jumpBuf)));
  // ② ローマ字の頭文字でかなの行へ（T → た行、K → か行…。読みのタグがある曲）
  const row = ROMA_ROW[jumpBuf[0]];
  if (i < 0 && row && by !== 'year' && by !== 'added') i = find(a => a.album && albSection(a, by) === row);
  // ③ アルバム名でも探す
  if (i < 0) i = find(a => [normJ(a.sal), normJ(a.album)].some(x => x.startsWith(jumpBuf)));
  jumpHint(jumpBuf, i >= 0);
  if (i < 0) return;
  const card = $(`.grid .card[data-i="${i}"]`);
  if (!card) return;
  // 見出しの先頭なら見出しごと見せる
  const prev = card.previousElementSibling;
  const target = prev?.classList.contains('gsep') ? prev : card;
  const box = $('#content');
  box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - 4;
  S.albAnchor = i;
  setSelAlb(new Set([list[i].key]));
});
function scrollToItem(el) {
  const prev = el.previousElementSibling;
  const target = prev?.classList.contains('gsep') ? prev : el;
  const box = $('#content');
  // 上に固定している切り替え（アーティストのタブ）の下に止める（裏に隠れないように）
  const stuck = $('.g-toggle', box)?.offsetHeight || 0;
  box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - stuck - 4;
}
// ミュージックビデオでキーを打ったとき（名前・アーティスト・結び付いた曲名で探す）
function jumpVideo() {
  const list = S.vlist || [];
  const texts = v => { const t = S.byId.get(v.track_id); return VSORT.by === 'artist' ? [normJ(vArtist(v))] : VSORT.by === 'song' && t ? [normJ(tTitle(t))] : [normJ(vLabel(v))]; };
  let i = list.findIndex(v => texts(v).some(x => x.startsWith(jumpBuf)));
  const row = ROMA_ROW[jumpBuf[0]];
  if (i < 0 && row && ['name', 'song'].includes(VSORT.by)) i = list.findIndex(v => vSection(v, VSORT.by) === row);
  jumpHint(jumpBuf, i >= 0);
  const card = i >= 0 && $(`.vgrid .vcard[data-i="${i}"]`);
  if (card) scrollToItem(card);
}
// アーティスト・ジャンル・年・フォルダでキーを打ったとき
function jumpGroup() {
  const type = TAB_GROUP[S.view], by = GSORT[S.view].by, list = S.groupItems;
  const texts = g => [normJ(g.sname), normJ(g.name)];
  let i = list.findIndex(g => g.value && texts(g).some(x => x.startsWith(jumpBuf)));
  const row = ROMA_ROW[jumpBuf[0]];
  if (i < 0 && row && type !== 'year' && type !== 'folder') i = list.findIndex(g => g.value && initialOf(g.sname) === row);
  jumpHint(jumpBuf, i >= 0);
  if (i < 0) return;
  const el = $(`.glist .gitem[data-i="${i}"]`);
  if (!el) return;
  scrollToItem(el);
  el.focus({ preventScroll: true });
}
$('#albSort').onclick = e => { const r = e.currentTarget.getBoundingClientRect(); albSortMenu(r.left, r.top - 150); };

function showGrid(c, tracks, sortBy = 'artist', sortable = false, openArg = a => a.key) {
  S.mode = 'grid';
  // 検索に当たった曲があるアルバムを出す（再生はアルバム全部）
  const keys = new Set(tracks.filter(matches).map(albumKey));
  const albums = groupAlbums(tracks.filter(t => keys.has(albumKey(t))));
  const fn = ALBSORT_FN[sortBy] || byArtistAlbum;
  const rev = sortable && ALBSORT.rev ? -1 : 1;
  albums.sort((a, b) => (!a.album - !b.album) || rev * fn(a, b));   // 「アルバムなし」はいつも最後
  // 空いているところの右クリックで並べ替え
  if (sortable) c.oncontextmenu = e => { if (!e.target.closest('.card')) { e.preventDefault(); albSortMenu(e.clientX, e.clientY); } };
  S.gridAlbums = albums;
  if (!albums.length) { c.insertAdjacentHTML('beforeend', '<div class="empty-msg">見つかりませんでした。</div>'); return; }
  const seps = sortable && ALBSORT.sep;
  let lastSec = null;
  const sepHtml = a => {
    if (!seps) return '';
    const s = albSection(a, sortBy);
    if (s === lastSec) return '';
    lastSec = s;
    return `<div class="gsep">${esc(s)}</div>`;
  };
  // 一覧（1 行ずつ。エクスプローラーの「詳細」）のときは、同じカードを行に並べる（選ぶ・右クリック・ドラッグはそのまま）
  const asList = albView() === 'list';
  const acols = asList ? albCols() : [];
  const asort = k => (k === 'name' ? 'album' : k);   // 見出しのキー → 並べ替えのキー
  const hcell = (k, l, num) => { const sk = asort(k), can = sortable && ALBSORT_FN[sk], on = can && ALBSORT.by === sk;
    return `<span data-asort="${sk}" class="${can ? 'can' : ''}${on ? ' on' : ''}${num ? ' num' : ''}">${l}${on ? (ALBSORT.rev ? ' ▼' : ' ▲') : ''}</span>`; };
  const head = asList ? `<div class="alist-head">${hcell('art', '')}${hcell('name', 'アルバム')}${ALB_OPT.filter(o => acols.includes(o[0])).map(([k, l, , num]) => hcell(k, l, num)).join('')}<button class="ghost cols-btn" data-cols title="出す列を選ぶ（見出しの右クリックでも）">⋯</button></div>` : '';
  c.insertAdjacentHTML('beforeend', `<div class="grid${seps ? ' has-sep' : ''}${asList ? ' as-list' : ''}${asList && !acols.includes('artist') ? ' no-sub' : ''}" style="--cover:${$('#zoom').value}px;${asList ? `--alcols:${colTemplate(['44px', 'minmax(160px, 3fr)'], ALB_OPT, acols)}` : ''}">${head}${albums.map((a, i) => `${sepHtml(a)}
    <div class="card" data-i="${i}" draggable="true" title="${esc(a.album || '（アルバムなし）')}\n${esc(a.artist || '不明なアーティスト')}">
      <div class="art">${a.art ? `<img loading="lazy" src="${a.art}" alt="" draggable="false">` : '♪'}
        <span class="cnt">${a.tracks.length}曲</span><span class="now-mark" title="再生中">♪</span><button class="pbtn" title="再生">▶</button>${devBadge(a.tracks)}</div>
      <div class="name">${a.tracks.some(isHiRes) ? '<b class="hr" title="ハイレゾの曲があります">HR</b>' : ''}${esc(a.album || '（アルバムなし）')}</div>
      <div class="sub">${esc(a.artist || '不明なアーティスト')}</div>
      ${asList ? albListCells(a, acols) : ''}
    </div>`).join('')}</div>`);
  const grid = c.lastElementChild;
  // 見出しを押して並べ替え（アルバムのタブだけ。同じ列をもう一度押すと逆順）
  const ah = grid.querySelector('.alist-head');
  ah?.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); listColsMenu(e.clientX, e.clientY, 'mp.albCols', ALB_OPT, ALB_DEF); });
  ah?.querySelector('[data-cols]')?.addEventListener('click', e => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); listColsMenu(r.left - 120, r.bottom + 4, 'mp.albCols', ALB_OPT, ALB_DEF); });
  ah?.addEventListener('click', e => {
    const k = e.target.closest('[data-asort].can')?.dataset.asort;
    if (!k) return;
    if (ALBSORT.by === k) ALBSORT.rev = !ALBSORT.rev; else { ALBSORT.by = k; ALBSORT.rev = false; }
    localStorage.setItem('mp.albsort', JSON.stringify(ALBSORT));
    render();
  });
  const albumIds = a => a.tracks.slice().sort(byAlbumOrder).map(t => t.id);
  grid.onmousedown = e => { if (e.shiftKey) e.preventDefault(); };
  grid.onclick = e => {
    const card = e.target.closest('.card');
    if (!card) { if (!e.ctrlKey && !e.shiftKey) setSelAlb(new Set()); return; }
    const i = +card.dataset.i;
    if (e.target.closest('.pbtn')) { playQueue(albumIds(albums[i]), 0); return; }
    clickAlbum(i, e);
  };
  grid.ondblclick = e => {
    const card = e.target.closest('.card');
    if (card && !e.target.closest('.pbtn')) navigate('album', openArg(albums[+card.dataset.i]));
  };
  grid.oncontextmenu = async e => {
    const card = e.target.closest('.card');
    if (!card) return;
    e.preventDefault();
    const i = +card.dataset.i;
    if (!S.selAlb.has(albums[i].key)) { S.albAnchor = i; await setSelAlb(new Set([albums[i].key])); }
    const ids = selectedIds();
    const one = S.selAlb.size === 1 ? albums[i] : null;
    showMenu(e.clientX, e.clientY, [
      ...(one ? [{ label: 'アルバムを開く', fn: () => navigate('album', openArg(one)) }, { sep: true }] : []),
      ...trackMenu(ids),
    ]);
  };
  grid.ondragstart = e => {
    const card = e.target.closest('.card');
    if (!card) return;
    const a = albums[+card.dataset.i];
    if (!S.selAlb.has(a.key)) {
      if (tagDirty()) { e.preventDefault(); return; }
      S.selAlb = new Set([a.key]); S.albAnchor = +card.dataset.i;
      paintAlbumSel(); afterSelect();
    }
    startDrag(e, selectedIds(), false);
  };
}

// アーティスト・ジャンル・年・フォルダの表示：tile（今まで）／list（1 行ずつ）。アルバムとは別に覚える
const grpView = () => (localStorage.getItem('mp.grpView') === 'list' ? 'list' : 'tile');
function grpListCells(g, cols) {
  return `<span class="gm">${GRP_OPT.filter(o => cols.includes(o[0])).map(([k, , , num]) => `<span class="${num ? 'num' : ''}">${listCell(k, g.tracks, { albums: g.albums?.size })}</span>`).join('')}</span>`;
}
// 下の ▦／☰・並べ替えのメニュー：今の画面がアルバムの並びならアルバムの、アーティストなどの並びならそちらの表示を変える
const mvView = () => (localStorage.getItem('mp.mvView') === 'list' ? 'list' : 'grid');
const curView = () => (S.view === 'videos' ? mvView() : S.mode === 'groups' ? (grpView() === 'list' ? 'list' : 'grid') : albView());
function setCurView(v) {
  if (S.view === 'videos') { localStorage.setItem('mp.mvView', v); render(); return; }
  if (S.mode === 'groups') { localStorage.setItem('mp.grpView', v === 'list' ? 'list' : 'tile'); render(); }
  else setAlbView(v);
}
// アルバムの表示：grid（ジャケットを並べる）／list（1 行ずつ）
const albView = () => (localStorage.getItem('mp.albView') === 'list' ? 'list' : 'grid');
// 一覧（1 行ずつ）の列。[キー, 見出し, 幅, 数字か]。ジャケットと名前はいつも出す
const ALB_OPT = [['artist', 'アーティスト', 'minmax(110px, 2fr)'], ['year', '年', '52px'], ['genre', 'ジャンル', 'minmax(70px, 1fr)'],
  ['tracks', '曲数', '48px', 1], ['time', '時間', '70px', 1], ['fmt', '形式', '92px'], ['size', '大きさ', '76px', 1],
  ['added', '追加日', '96px', 1], ['plays', '再生回数', '64px', 1]];
const ALB_DEF = ['artist', 'year', 'genre', 'tracks', 'time', 'fmt', 'size'];
const GRP_OPT = [['albums', 'アルバム', '70px', 1], ['tracks', '曲数', '64px', 1], ['time', '時間', '76px', 1], ['years', '年', '100px'],
  ['genre', 'ジャンル', 'minmax(70px, 1fr)'], ['size', '大きさ', '80px', 1], ['added', '追加日', '96px', 1], ['plays', '再生回数', '64px', 1]];
const GRP_DEF = ['albums', 'tracks', 'time', 'years', 'size'];
const MV_OPT = [['artist', 'アーティスト', 'minmax(110px, 2fr)'], ['song', '結び付いた曲', 'minmax(120px, 2fr)'], ['album', 'アルバム', 'minmax(110px, 2fr)'],
  ['year', '年', '52px'], ['fmt', '形式', '60px'], ['size', '大きさ', '80px', 1], ['added', '追加日', '96px', 1], ['folder', 'フォルダ', 'minmax(120px, 2fr)']];
const MV_DEF = ['artist', 'song', 'fmt', 'size', 'added'];
const mvCols = () => listCols('mp.mvCols', MV_OPT, MV_DEF);
function mvCell(k, v) {
  const t = S.byId.get(v.track_id);
  switch (k) {
    case 'artist': return esc(vArtist(v) || '');
    case 'song': return t ? `<a href="#" data-song="${t.id}" title="この曲を曲の一覧で表示">${esc(tTitle(t))}</a>` : '';
    case 'album': return esc(t?.album || v.tags?.album || '');
    case 'year': return esc(String(v.tags?.year || t?.year || '').slice(0, 4));
    case 'fmt': return esc((v.format || '').toUpperCase());
    case 'size': return fmtSize(v.size);
    case 'added': return fmtDate(v.mtime);
    case 'folder': return esc(basename(v.folder));
    default: return '';
  }
}
function listCols(key, opt, def) {
  let v; try { v = JSON.parse(localStorage.getItem(key) || 'null'); } catch { v = null; }
  const ok = new Set(opt.map(o => o[0]));
  return (Array.isArray(v) ? v : def).filter(k => ok.has(k));
}
const albCols = () => listCols('mp.albCols', ALB_OPT, ALB_DEF);
const grpCols = () => listCols('mp.grpCols', GRP_OPT, GRP_DEF);
// 見出しの右クリック・⋯：出す列を選ぶ
function listColsMenu(x, y, key, opt, def) {
  const cur = listCols(key, opt, def);
  const save = v => { localStorage.setItem(key, JSON.stringify(opt.map(o => o[0]).filter(k => v.includes(k)))); render(); };
  showMenu(x, y, [
    ...opt.map(([k, l]) => ({ label: `${cur.includes(k) ? '✓' : '　'} ${l}`, fn: () => save(cur.includes(k) ? cur.filter(c => c !== k) : [...cur, k]) })),
    { sep: true },
    { label: 'はじめに戻す', fn: () => { localStorage.removeItem(key); render(); } },
  ]);
}
const colTemplate = (fixed, opt, cols) => [...fixed, ...opt.filter(o => cols.includes(o[0])).map(o => o[2])].join(' ');
const yearsText = ts => {
  const ys = ts.map(t => parseInt(t.year, 10)).filter(y => y > 0);
  return ys.length ? (Math.min(...ys) === Math.max(...ys) ? `${Math.min(...ys)}` : `${Math.min(...ys)}〜${Math.max(...ys)}`) : '';
};
const topGenre = ts => {
  const m = new Map();
  for (const t of ts) if (t.genre) m.set(t.genre, (m.get(t.genre) || 0) + 1);
  return [...m].sort((x, y) => y[1] - x[1])[0]?.[0] || '';
};
// 1 つの列の中身（アルバム・アーティストなどで共通）
function listCell(k, ts, extra = {}) {
  switch (k) {
    case 'year': { const ys = ts.map(t => parseInt(t.year, 10)).filter(y => y > 0); return ys.length ? String(Math.min(...ys)) : ''; }
    case 'years': return yearsText(ts);
    case 'genre': return esc(topGenre(ts));
    case 'tracks': return String(ts.length);
    case 'albums': return String(extra.albums ?? new Set(ts.map(albumKey)).size);
    case 'time': return fmt(sum(ts, t => t.duration));
    case 'size': return fmtSize(sum(ts, t => t.size));
    case 'added': return fmtDate(Math.max(0, ...ts.map(t => t.added || 0)));
    case 'plays': return String(sum(ts, t => t.play_count) || '');
    case 'fmt': {
      const fs = [...new Set(ts.map(t => (t.format || '').toUpperCase()).filter(Boolean))];
      return `${fs.slice(0, 2).join('・')}${fs.length > 2 ? '…' : ''}${ts.some(isHiRes) ? ' <b class="hr">HR</b>' : ''}`;
    }
    default: return '';
  }
}
function albListCells(a, cols) {
  return `<div class="alm">${ALB_OPT.filter(o => cols.includes(o[0]) && o[0] !== 'artist').map(([k, , , num]) => `<span class="${num ? 'num' : ''}">${listCell(k, a.tracks)}</span>`).join('')}</div>`;
}
function setAlbView(v) {
  localStorage.setItem('mp.albView', v);
  render();
}
$('#albView').onclick = e => { const b = e.target.closest('[data-av]'); if (b) setCurView(b.dataset.av); };

async function clickAlbum(i, e) {
  const key = S.gridAlbums[i].key;
  const next = new Set(e.ctrlKey || e.metaKey ? S.selAlb : []);
  if (e.shiftKey && S.albAnchor >= 0) {
    const [a, b] = [Math.min(S.albAnchor, i), Math.max(S.albAnchor, i)];
    for (let k = a; k <= b; k++) next.add(S.gridAlbums[k].key);
  } else if (e.ctrlKey || e.metaKey) {
    next.has(key) ? next.delete(key) : next.add(key);
    S.albAnchor = i;
  } else {
    next.add(key);
    S.albAnchor = i;
  }
  await setSelAlb(next);
}

async function setSelAlb(next) {
  const same = next.size === S.selAlb.size && [...next].every(k => S.selAlb.has(k));
  if (same) return;
  if (!(await confirmDiscard())) return;
  S.selAlb = next;
  S.panelIds = null;
  paintAlbumSel();
  afterSelect();
}

function paintAlbumSel() {
  $$('.grid .card').forEach(c => c.classList.toggle('sel', S.selAlb.has(S.gridAlbums[+c.dataset.i]?.key)));
}

$('#zoom').value = localStorage.getItem('mp.zoom') || 120;
$('#zoom').addEventListener('input', () => {
  $$('.grid').forEach(g => g.style.setProperty('--cover', $('#zoom').value + 'px'));
  localStorage.setItem('mp.zoom', $('#zoom').value);
});
// Ctrl＋ホイールでジャケットの大きさを変える（アルバムの並び）。マウスの下のアルバムが動かないように、スクロールも合わせる
$('#content').addEventListener('wheel', e => {
  if (!e.ctrlKey || !$('#content .grid')) return;
  e.preventDefault();   // 画面全体の拡大はしない
  const z = $('#zoom'), box = $('#content');
  const v0 = +z.value, v = Math.max(+z.min, Math.min(+z.max, v0 + (e.deltaY < 0 ? 12 : -12)));
  if (v === v0) return;
  const card = e.target.closest('.card');
  const before = card ? card.getBoundingClientRect().top : 0;
  z.value = v;
  z.dispatchEvent(new Event('input'));
  if (card) box.scrollTop += card.getBoundingClientRect().top - before;
  zoomHint((v - z.min) / (z.max - z.min));
}, { passive: false });
// 大きさの目安：数字ではなく、小さい ▫━━━▣ の帯で見せる（少しで消える）
function zoomHint(k) {
  let el = $('#zoomHint');
  if (!el) {
    el = document.createElement('div');
    el.id = 'zoomHint';
    el.innerHTML = '<span class="s">▫</span><div class="bar"><div></div></div><span class="l">▣</span>';
    document.body.append(el);
  }
  el.querySelector('.bar > div').style.width = Math.round(k * 100) + '%';
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 800);
}

// ---------- アーティスト・ジャンル・年・フォルダ ----------

// アーティストのタブの上の切り替えに、それぞれを出すか（設定の「表示」→「アーティストのタブ」）
function artistTabVis() {
  const on = k => localStorage.getItem(k) !== '0';
  return { album: on('mp.showAlbumArtist'), track: on('mp.showTrackArtist'), alias: on('mp.showAlias'), composer: on('mp.showComposer'), lyricist: on('mp.showLyricist') };
}

function showGroups(c, type, tracksIn = null, onPick = null) {   // tracksIn・onPick：プレイリストの中で使うとき
  S.mode = 'groups';
  // アーティスト：アルバムアーティストで分けるか、曲のアーティストで分けるか（上の切り替え。覚えておく）
  const artistTab = type === 'artist';
  // 作曲者・作詞者は設定で出さないこともできる（出さないものを選んでいたらアルバムアーティストに戻す）
  // アルバムアーティスト・曲のアーティストも出さないことができる（出さないものを選んでいたら、出ているうちの最初に戻す）
  const ABV = artistTabVis(), showAA = ABV.album, showT = ABV.track, showC = ABV.composer, showL = ABV.lyricist, showA = ABV.alias;
  // フォルダ：「フォルダをたどる」（エクスプローラーのように）を選んでいたら、そちらで出す
  if (type === 'folder' && !onPick && localStorage.getItem('mp.folderView') === 'tree') return showFolderTree(c);
  if (artistTab) { const av = { album: showAA && 'artist', track: showT && 'tartist', alias: showA && 'alias', composer: showC && 'composer', lyricist: showL && 'lyricist' }; type = av[localStorage.getItem('mp.artistBy')] || Object.values(av).find(Boolean) || 'artist'; }
  $('#viewTitle').textContent = kindTitle();
  const m = new Map();
  for (const t of tracksIn || S.tracks) {
    if (!matches(t)) continue;
    const k = GROUPERS[type](t);
    let g = m.get(k);
    if (!g) m.set(k, g = { value: k, tracks: [], albums: new Set(), added: 0 });
    g.tracks.push(t);
    g.albums.add(albumKey(t));
    if ((t.added || 0) > g.added) g.added = t.added;
  }
  const list = [...m.values()];
  for (const g of list) {
    g.art = albumArt(g.tracks);
    g.name = type === 'folder' ? basename(g.value) : groupLabel(type, g.value);
    g.sname = type === 'artist' ? sortAArtist(g.tracks[0]) : type === 'tartist' ? sortArtist(g.tracks[0]) : g.name;   // アーティストは読みで
  }
  // 並べ替え（右クリック・下のボタン）。「不明」はいつも最後
  const st = GSORT[S.view] || { by: 'name', rev: false, sep: false };
  const byName = type === 'year' ? (a, b) => (b.value || '0').localeCompare(a.value || '0')
    : type === 'folder' ? (a, b) => collator.compare(a.value, b.value)
    : (a, b) => collator.compare(a.sname, b.sname);
  const fn = { tracks: (a, b) => b.tracks.length - a.tracks.length || byName(a, b),
    albums: (a, b) => b.albums.size - a.albums.size || byName(a, b),
    added: (a, b) => b.added - a.added || byName(a, b) }[st.by] || byName;
  const rev = st.rev ? -1 : 1;
  list.sort((a, b) => (!a.value) - (!b.value) || rev * fn(a, b));
  S.groupItems = list;
  if (type === 'folder') {
    // 全部の親フォルダに共通する部分
    const parts = list.filter(g => g.value).map(g => dirname(g.value).split(/[\\/]/));
    let n = parts.length ? Math.min(...parts.map(p => p.length)) : 0;
    for (let k = 0; k < n; k++) if (parts.some(p => p[k] !== parts[0][k])) { n = k; break; }
    S.groupRoot = parts.length ? parts[0].slice(0, n).join('\\') : '';
  }
  c.oncontextmenu =e => { if (!e.target.closest('.gitem')) { e.preventDefault(); albSortMenu(e.clientX, e.clientY); } };
  const toggle = artistTab ? `<div class="g-toggle"><div class="seg">${showAA ? `<button data-ab="album" class="${type === 'artist' ? 'on' : ''}" title="アルバムのアーティストで分ける（コンピレーションは「Various Artists」などにまとまる）">アルバムアーティスト</button>` : ''}${showT ? `<button data-ab="track" class="${type === 'tartist' ? 'on' : ''}" title="曲ごとのアーティストで分ける（コンピレーション・ゲストの曲もそのアーティストに入る）">曲のアーティスト</button>` : ''}${showA ? `<button data-ab="alias" class="${type === 'alias' ? 'on' : ''}" title="登録したアーティスト名義でまとめる（整理の「アーティスト名義」で登録）">名義ごと</button>` : ''}${showC ? `<button data-ab="composer" class="${type === 'composer' ? 'on' : ''}" title="作曲者のタグで分ける">作曲者</button>` : ''}${showL ? `<button data-ab="lyricist" class="${type === 'lyricist' ? 'on' : ''}" title="作詞者のタグで分ける">作詞者</button>` : ''}</div><span class="muted">${list.length}人</span></div>` : '';
  const toggleF = type === 'folder' && !onPick ? folderViewToggle(`${list.length}フォルダ`) : '';
  const bindToggle = () => {
    const tg = $('.g-toggle', c);
    if (tg) tg.onclick = e => {
      if (bindFolderView(e)) return;
      const b = e.target.closest('[data-ab]'); if (!b) return; localStorage.setItem('mp.artistBy', b.dataset.ab); render();
    };
  };
  if (!list.length) {
    c.innerHTML = (toggle || toggleF) + '<div class="empty-msg">見つかりませんでした。</div>';
    bindToggle();
    return;
  }
  const seps = st.sep && sepUseful(st.by);
  let lastSec = null;
  const sepHtml = g => {
    if (!seps) return '';
    const s = groupSection(g, type, st.by);
    if (s === lastSec) return '';
    lastSec = s;
    return `<div class="gsep">${esc(s)}</div>`;
  };
  // 一覧（1 行ずつ）のときは列の見出し（タブの画面では押して並べ替え）
  const asList = grpView() === 'list';
  const sortable = !onPick && !!GSORT_LABEL[S.view];
  const nameKey = S.view === 'years' ? 'year' : 'name';
  const gc = asList ? grpCols() : [];
  const ghc = (k, l, num) => { const can = sortable && GSORT_LABEL[S.view][k], on = can && st.by === k;
    return `<span data-gsort="${k}" class="${can ? 'can' : ''}${on ? ' on' : ''}${num ? ' num' : ''}">${l}${on ? (st.rev ? ' ▼' : ' ▲') : ''}</span>`; };
  const ghead = asList ? `<div class="glist-head">${ghc('art', '')}${ghc(nameKey, GROUP_NAMES[type] || '名前')}${GRP_OPT.filter(o => gc.includes(o[0])).map(([k, l, , num]) => ghc(k, l, num)).join('')}<button class="ghost cols-btn" data-cols title="出す列を選ぶ（見出しの右クリックでも）">⋯</button></div>` : '';
  c.innerHTML = (toggle || toggleF) + `<div class="glist${seps ? ' has-sep' : ''}${asList ? ' as-list' : ''}"${asList ? ` style="--gcols:${colTemplate(['40px', 'minmax(180px, 3fr)'], GRP_OPT, gc)}"` : ''}>${ghead}${list.map((g, i) => {
    const name = g.name;
    const sub = type === 'folder' ? (seps ? '' : dirname(g.value)) : `アルバム ${g.albums.size}枚 · ${g.tracks.length}曲`;
    return `${sepHtml(g)}<button class="gitem" data-i="${i}" title="${esc(type === 'folder' ? g.value : name)}">
      <span class="gthumb">${g.art ? `<img loading="lazy" src="${g.art}" alt="">` : '♪'}</span>
      <span class="gtext"><b>${esc(name)}<span class="now-mark">♪</span></b><small>${esc(sub)}${type === 'folder' ? `${sub ? ' · ' : ''}${g.tracks.length}曲` : ''}</small></span>${asList ? grpListCells(g, gc) : ''}</button>`;
  }).join('')}</div>`;
  bindToggle();
  const el = $('.glist', c);
  const gh = el.querySelector('.glist-head');
  gh?.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); listColsMenu(e.clientX, e.clientY, 'mp.grpCols', GRP_OPT, GRP_DEF); });
  gh?.querySelector('[data-cols]')?.addEventListener('click', e => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); listColsMenu(r.left - 120, r.bottom + 4, 'mp.grpCols', GRP_OPT, GRP_DEF); });
  gh?.addEventListener('click', e => {
    const k = e.target.closest('[data-gsort].can')?.dataset.gsort;
    if (!k) return;
    e.stopPropagation();
    if (st.by === k) st.rev = !st.rev; else { st.by = k; st.rev = false; }
    localStorage.setItem('mp.gsort', JSON.stringify(GSORT));
    render();
  });
  el.onclick = e => {
    const b = e.target.closest('.gitem');
    if (!b) return;
    const g = list[+b.dataset.i];
    if (onPick) { onPick(type, g.value); return; }
    navigate(type === 'folder' ? 'folder' : 'group', type === 'folder' ? g.value : { type, value: g.value });
  };
  el.oncontextmenu = e => {
    const b = e.target.closest('.gitem');
    if (!b) return;
    e.preventDefault();
    const ids = list[+b.dataset.i].tracks.slice().sort(byAlbumOrder).map(t => t.id);
    showMenu(e.clientX, e.clientY, trackMenu(ids, { noTags: true }));
  };
}

// ---------- フォルダをたどる（エクスプローラーのように、読み込むフォルダから下へ） ----------
// フォルダのタブの上の切り替え：「一覧」（曲の入ったフォルダを全部並べる）と「フォルダをたどる」
function folderViewToggle(count) {
  const tree = localStorage.getItem('mp.folderView') === 'tree';
  return `<div class="g-toggle"><div class="seg"><button data-fv="list" class="${tree ? '' : 'on'}" title="曲の入ったフォルダを全部並べる">一覧</button><button data-fv="tree" class="${tree ? 'on' : ''}" title="エクスプローラーのように、読み込むフォルダから下へたどる">フォルダをたどる</button></div><span class="muted">${esc(count)}</span>`
    + (tree ? `<span class="sp" style="flex:1"></span><div class="seg"><button data-gv="tile" class="${grpView() === 'list' ? '' : 'on'}" title="タイル">▦</button><button data-gv="list" class="${grpView() === 'list' ? 'on' : ''}" title="一覧（1 行ずつ）">☰</button></div>` : '') + '</div>';
}
function bindFolderView(e) {
  const gv = e.target.closest('[data-gv]');
  if (gv) { localStorage.setItem('mp.grpView', gv.dataset.gv); render(); return true; }   // ▦／☰（ほかのタブの一覧と同じ設定）
  const b = e.target.closest('[data-fv]');
  if (!b) return false;
  localStorage.setItem('mp.folderView', b.dataset.fv);
  if (S.arg) navigate('folders', null, false); else render();
  return true;
}
const driveLabel = p => (/^\\\\/.test(p) ? 'ネットワーク' : /^[a-z]:/i.test(p) ? `${p[0].toUpperCase()} ドライブ` : '');
const underDir = (p, dir) => p.toLowerCase().startsWith(dir.replace(/[\\/]+$/, '').toLowerCase() + '\\') || p.toLowerCase().startsWith(dir.replace(/[\\/]+$/, '').toLowerCase() + '/');
async function showFolderTree(c) {
  S.mode = 'groups';
  $('#viewTitle').textContent = kindTitle();
  if (!S.rootFolders) {   // 読み込むフォルダ（いちばん上）。設定から 1 回だけ読む
    c.innerHTML = '<div class="empty-msg">読み込んでいます…</div>';
    try { S.rootFolders = (await api('/api/settings')).folders || []; } catch { S.rootFolders = []; }
    if (S.view === 'folders') render();
    return;
  }
  const path = S.arg || '';
  const tracks = S.tracks.filter(matches), vids = S.videos || [];
  // 今のフォルダの中：下のフォルダ（中の曲・MV の数）と、ここにじかにある曲・MV
  const subs = new Map(), here = [], vhere = [];
  const put = (x, isV) => {
    const rest = x.path.slice(path.replace(/[\\/]+$/, '').length + 1), i = rest.search(/[\\/]/);
    if (i < 0) { (isV ? vhere : here).push(x); return; }
    const name = rest.slice(0, i);
    let g = subs.get(name);
    if (!g) subs.set(name, g = { name, path: path.replace(/[\\/]+$/, '') + '\\' + name, tracks: [], videos: 0 });
    if (isV) g.videos++; else g.tracks.push(x);
  };
  let rows;
  if (!path) {
    rows = S.rootFolders.map(r => ({ name: basename(r.replace(/[\\/]+$/, '')) || r, path: r, where: `${driveLabel(r)}${driveLabel(r) ? '　' : ''}${r}`,
      tracks: tracks.filter(t => underDir(t.path, r)), videos: vids.filter(v => underDir(v.path, r)).length }));
  } else {
    tracks.forEach(t => underDir(t.path, path) && put(t, false));
    vids.forEach(v => underDir(v.path, path) && put(v, true));
    rows = [...subs.values()].sort((a, b) => collator.compare(a.name, b.name));
  }
  // 上のパンくず：フォルダ › 読み込むフォルダ › … › 今のフォルダ
  const root = path && S.rootFolders.find(r => path.toLowerCase() === r.toLowerCase() || underDir(path, r));
  const crumbs = [{ label: 'フォルダ', path: '' }];
  if (root) {
    crumbs.push({ label: basename(root.replace(/[\\/]+$/, '')) || root, path: root });
    let p = root.replace(/[\\/]+$/, '');
    for (const seg of path.slice(p.length).split(/[\\/]/).filter(Boolean)) { p += '\\' + seg; crumbs.push({ label: seg, path: p }); }
  }
  const count = (n, v) => [n || !v ? `${n}曲` : '', v ? `MV ${v}本` : ''].filter(Boolean).join(' · ');
  S.groupItems = rows;   // 下の「○件」
  const asList = grpView() === 'list';
  // 1 行ずつ：名前・場所・曲・MV の列
  const lhead = asList ? `<div class="glist-head"><span></span><span>名前</span><span>${path ? '' : '場所'}</span><span class="num">曲</span><span class="num">MV</span></div>` : '';
  const lcells = (where, n, v) => asList ? `<span class="gm"><span title="${esc(where || '')}">${esc(where || '')}</span><span class="num">${n || ''}</span><span class="num">${v || ''}</span></span>` : '';
  here.sort((a, b) => (a.disc || 1) - (b.disc || 1) || (a.track || 0) - (b.track || 0) || collator.compare(a.file || a.path, b.file || b.path));
  const ids = here.map(t => t.id);
  // このフォルダと下のフォルダの、続きの位置がある曲
  const under = path ? S.tracks.filter(t => resumeAt(t) && normStr(t.path).startsWith(normStr(path.replace(/[\\/]+$/, '') + '\\'))) : [];
  c.innerHTML = folderViewToggle(path ? `${rows.length}フォルダ · ${count(here.length, vhere.length)}` : `${rows.length}フォルダ`)
    + `<div class="detail${here.length ? ' fill' : ''} ftree">
      <div class="ftree-crumb">${crumbs.map((x, i) => i === crumbs.length - 1 ? `<b>${esc(x.label)}</b>` : `<button class="ghost" data-fpath="${esc(x.path)}">${esc(x.label)}</button><span class="muted">›</span>`).join('')}
        <span class="sp"></span>${path ? `${ids.length ? '<button data-fact="play">▶ 再生</button>' : ''}${under.length ? `<button data-fact="unresume" title="このフォルダ（下のフォルダも）の曲の続きの位置を消します（次は最初から）">続きを消す（${under.length}曲）</button>` : ''}<button class="ghost" data-fact="open" title="エクスプローラーで開く">エクスプローラーで開く</button>` : ''}</div>
      ${rows.length ? `<div class="glist ftree-dirs${here.length ? ' has-tracks' : ''}${asList ? ' as-list' : ''}">${lhead}${rows.map((g, i) => `<button class="gitem" data-fi="${i}" title="${esc(g.path)}">
        <span class="gthumb">${g.tracks.length && albumArt(g.tracks) ? `<img loading="lazy" src="${albumArt(g.tracks)}" alt="">` : '📁'}</span>
        <span class="gtext"><b>${esc(g.name)}</b>${g.where ? `<small>${esc(g.where)}</small>` : ''}<small>${count(g.tracks.length, g.videos)}</small></span>${lcells(g.where, g.tracks.length, g.videos)}</button>`).join('')}</div>` : ''}
      ${vhere.length ? `<div class="ftree-sec muted">ミュージックビデオ</div><div class="glist${asList ? ' as-list' : ''}">${vhere.map(v => `<button class="gitem" data-fv-id="${esc(v.id)}" title="${esc(v.path)}"><span class="gthumb">🎬</span><span class="gtext"><b>${esc(v.name)}</b><small>MV · ${fmtSize(v.size || 0)}</small></span>${asList ? `<span class="gm"><span>MV</span><span></span><span class="num">${fmtSize(v.size || 0)}</span></span>` : ''}</button>`).join('')}</div>` : ''}
      ${!rows.length && !here.length && !vhere.length ? `<div class="empty-msg">${path ? '何もありません。' : '読み込むフォルダがありません。設定の「ライブラリ」で選んでください。'}</div>` : ''}
    </div>`;
  const d = $('.ftree', c);
  if (here.length) renderList(d, sorted(here), { numMode: 'track' });
  $('.g-toggle', c).onclick = bindFolderView;
  d.addEventListener('click', e => {
    const fp = e.target.closest('[data-fpath]');
    if (fp) { navigate('folders', fp.dataset.fpath || null); return; }
    const fi = e.target.closest('[data-fi]');
    if (fi) { navigate('folders', rows[+fi.dataset.fi].path); return; }
    const fv = e.target.closest('[data-fv-id]');
    if (fv) { openVideo(fv.dataset.fvId); return; }
    const a = e.target.closest('[data-fact]')?.dataset.fact;
    if (a === 'play') playQueue(ids, 0);
    else if (a === 'unresume') { clearResume(under.map(t => t.id), true); render(); }
    else if (a === 'open') api('/api/reveal-folder', { path }).catch(err => toast(err.message, true));   // MV だけのフォルダも開けるように、フォルダそのものを開く
  });
  d.addEventListener('contextmenu', e => {   // フォルダの右クリック：中の曲を全部
    const fi = e.target.closest('[data-fi]');
    if (!fi) return;
    e.preventDefault();
    const tids = rows[+fi.dataset.fi].tracks.slice().sort(byAlbumOrder).map(t => t.id);
    if (tids.length) showMenu(e.clientX, e.clientY, trackMenu(tids, { noTags: true }));
  });
}

// その人（名義のまとまり、なければその名前）の合作・参加の曲か：タグにその人の名前かユニット名が入っている
const GROUP_FIELDS = { artist: ['artist', 'albumartist'], tartist: ['artist', 'albumartist'], alias: ['artist', 'albumartist'], composer: ['composer'], lyricist: ['lyricist'] };
function collabTest(type, value) {
  const g = aliasGroupOf(value);
  const words = (g ? [...groupNames(g), ...g.units] : [value]).map(normStr).filter(w => w.length >= 2);
  return t => GROUP_FIELDS[type].some(f => { const n = normStr(t[f]); return n && words.some(w => nameIn(n, w)); });
}
// ページの曲を、タグに書いてある名前で絞るとき（名義を押したとき）に見る値
const GROUP_RAW = { artist: aArtist, tartist: tArtist, alias: tArtist, composer: t => t.composer || '', lyricist: t => t.lyricist || '' };
function showGroup(c) {
  const { type, value, only } = S.arg;
  // 「名義ごと」から開いても、名義を登録していれば全部の名義の曲を出す。名義を押すと、その名義だけ
  const grp0 = GROUP_FIELDS[type] && value ? aliasGroupOf(value) : null;
  const names = type === 'alias' && grp0 ? new Set(groupNames(grp0).map(normStr)) : null;
  const ownTest = names ? t => names.has(normStr(GROUP_RAW.alias(t))) : t => GROUPERS[type](t) === value;
  kindFallback(ownTest);
  let own = S.tracks.filter(ownTest);
  if (only) own = own.filter(t => normStr(GROUP_RAW[type](t)) === normStr(only));
  const person0 = GROUP_FIELDS[type] && value;
  const ownSet = new Set(own);
  const collabs = person0 && !only ? S.tracks.filter(t => !ownSet.has(t) && collabTest(type, value)(t)) : [];
  const withCollab = !!collabs.length && localStorage.getItem('mp.withCollab') === '1';
  const tracks = withCollab ? [...own, ...collabs] : own;
  const label = groupLabel(type, value);
  $('#viewTitle').textContent = label;
  const ids = tracks.slice().sort(byAlbumOrder).map(t => t.id);
  const albums = new Set(tracks.map(albumKey)).size;
  // アーティスト・作曲者・作詞者の画面では、名義をその場で登録できる
  const person = ['artist', 'tartist', 'alias', 'composer', 'lyricist'].includes(type) && value;
  const songsView = localStorage.getItem('mp.groupView') === 'songs';
  const grp = person ? aliasGroupOf(value) : null;
  const aliasLine = (grp ? `<div class="alias-line">${grp.name ? `<span class="nm" title="名前（本名など）">${esc(grp.name)}</span>` : ''}${[...grp.display, ...grp.aliases].map(n => `<button class="nmchip${only && normStr(n) === normStr(only) ? ' cur' : ''}${grp.display.includes(n) ? ' disp' : ''}" data-only="${esc(n)}" title="${only && normStr(n) === normStr(only) ? '押すと全部の名義に戻す' : `「${esc(n)}」の名義の曲だけ出す`}">${esc(n)}</button>`).join('')}${only ? '<button class="nmchip all" data-only="">全部の名義</button>' : ''}<a href="#" data-h="allnames">検索で全部の名義の曲を見る</a></div>
      ${grp.units.length ? `<div class="alias-line units">参加：${grp.units.map(n => `<span>${esc(n)}</span>`).join('')}</div>` : ''}` : '')
;
  c.innerHTML = `<div class="detail${songsView ? ' fill' : ''}">${detailHead({
    kind: GROUP_NAMES[type], title: label,
    sub: `${only ? `「${esc(only)}」の名義だけ · ` : ''}アルバム ${albums}枚 · ${tracks.length}曲${withCollab ? `（合作・参加 ${collabs.length}曲）` : ''} · ${fmt(sum(tracks, t => t.duration))}${aliasLine}`,
    buttons: headButtons(`${collabs.length ? `<button data-h="collab" class="collab-btn${withCollab ? ' on' : ''}" title="ユニット・合作の曲（タグにこの人の名前かユニット名が入っている曲）も入れる">${withCollab ? '☑' : '☐'} 合作・参加も入れる（${collabs.length}曲）</button>` : ''}${person ? `<button data-h="alias">${grp ? '名義を編集' : '名義を登録'}</button>` : ''}<span class="seg gview"><button data-h="gv-albums" class="${songsView ? '' : 'on'}">アルバム</button><button data-h="gv-songs" class="${songsView ? 'on' : ''}">曲</button></span>`),
  })}</div>`;
  const d = c.firstElementChild;
  bindHead(d, ids, {
    alias: () => openAliasDlg(value),
    allnames: () => { $('#search').value = qv(grp.name || grp.display[0] || grp.aliases[0]); $('#search').dispatchEvent(new Event('input')); navigate('songs'); },
    'gv-albums': () => { localStorage.setItem('mp.groupView', 'albums'); render(); },
    'gv-songs': () => { localStorage.setItem('mp.groupView', 'songs'); render(); },
    collab: () => { localStorage.setItem('mp.withCollab', withCollab ? '0' : '1'); render(); },
  });
  d.querySelectorAll('[data-only]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    const o = b.dataset.only;
    navigate('group', { type, value, ...(o && normStr(o) !== normStr(only || '') ? { only: o } : {}) });
  });
  $('.dhead', d).addEventListener('click', e => { if (e.target.closest('a')) e.preventDefault(); });
  if (songsView) renderList(d, sorted(tracks.filter(matches).sort(byAlbumOrder)), {});
  // アルバムを開くと、その人の曲だけ（「アルバム全部を見る」で全体）
  else showGrid(d, tracks, type === 'artist' ? 'year' : 'artist', false, a => ({ key: a.key, pf: { type, value, label: only || label, collab: withCollab, names: names && !only ? [...names] : null, only } }));
}

function showAlbum(c) {
  const key = S.arg && typeof S.arg === 'object' ? S.arg.key : S.arg;
  const pf = S.arg && typeof S.arg === 'object' ? S.arg.pf : null;
  kindFallback(t => albumKey(t) === key);
  const tracks = S.tracks.filter(t => albumKey(t) === key);
  const a = groupAlbums(tracks)[0];
  if (!a) { c.innerHTML = '<div class="empty-msg">このアルバムの曲はありません。</div>'; return; }
  $('#viewTitle').textContent = a.album || '（アルバムなし）';
  const pfOwn = !pf ? null : pf.only ? t => normStr(GROUP_RAW[pf.type](t)) === normStr(pf.only)
    : pf.names ? (ns => t => ns.has(normStr(GROUP_RAW.alias(t))))(new Set(pf.names)) : t => GROUPERS[pf.type](t) === pf.value;
  const pfTest = pf && GROUPERS[pf.type] ? (pf.collab ? (ct => t => pfOwn(t) || ct(t))(collabTest(pf.type, pf.value)) : pfOwn) : null;
  const mine = pfTest ? a.tracks.filter(pfTest) : a.tracks;
  const list = mine.filter(matches).sort(byAlbumOrder);
  const ids = mine.slice().sort(byAlbumOrder).map(t => t.id);
  const noNum = !a.tracks.some(t => t.track);   // 曲番号がない（タグのない ASMR など）は 1・2・3…
  if (S.pick && S.pick.key !== key) S.pick = null;
  const picking = !!S.pick;
  const pickBtn = `<button data-h="pick" class="${picking ? 'on' : ''}" title="流したい曲を、流したい順に押していきます">${picking ? '✕ 選ぶのをやめる' : '順番を選んで再生'}</button>`;
  const pfChip = pf ? `<div class="alb-pf"><span class="pl-chip">${esc(pf.label)}の曲${pf.collab ? 'と合作・参加' : 'だけ'}（${mine.length} / ${a.tracks.length}曲）<button data-h="pfall" title="アルバムの曲を全部出す">✕ アルバム全部を見る</button></span></div>` : '';
  c.innerHTML = `<div class="detail fill">${detailHead({
    kind: 'アルバム', title: a.album || '（アルバムなし）', cover: albumArt(a.tracks, 'cover'),
    sub: `<a href="#" data-h="artist" style="color:inherit">${esc(a.artist || '不明なアーティスト')}</a>${a.year ? ' · ' + esc(a.year) : ''} · ${a.tracks.length}曲 · ${fmt(sum(a.tracks, t => t.duration))} · ${fmtSize(sum(a.tracks, t => t.size))}${pfChip}`,
    buttons: headButtons(pickBtn + (a.tracks.some(resumeAt) ? `<button data-h="unresume" title="この作品の曲の続きの位置を消します（次は最初から）">続きを消す（${a.tracks.filter(resumeAt).length}曲）</button>` : '') + '<button data-h="edit">アルバムのタグを編集</button>'),
  })}${picking ? '<div class="order-hint pick-bar" id="pickBar"></div>' : ''}</div>`;
  const d = c.firstElementChild;
  bindHead(d, ids, {
    pick: () => { S.pick = picking ? null : { key, ids: [] }; render(); },
    unresume: () => { clearResume(a.tracks.map(t => t.id), true); render(); },
    edit: async () => { await setSel(new Set(a.tracks.map(t => t.id))); openPanel('tags'); },
    artist: () => navigate('group', { type: 'artist', value: a.artist }),
    pfall: () => { S.arg = key; render(); },
  });
  $('.dhead', d).addEventListener('click', e => { if (e.target.closest('a')) e.preventDefault(); });
  renderList(d, sorted(list), { numMode: noNum ? 'index' : 'track' });
  if (picking) updatePickBar();
}

// ---------- 順番を選んで再生（アルバムの画面で、曲を押した順に流す。押した順は作品ごとに覚えておく） ----------
const lastPicks = () => JSON.parse(localStorage.getItem('kanade.picks') || '{}');
function togglePick(id) {
  const ids = S.pick.ids, i = ids.indexOf(id);
  if (i >= 0) ids.splice(i, 1); else ids.push(id);
  drawRows();
  updatePickBar();
}
function updatePickBar() {
  const bar = $('#pickBar');
  if (!bar || !S.pick) return;
  const ids = S.pick.ids;
  const last = (lastPicks()[S.pick.key] || []).filter(id => S.byId.has(id));
  const names = ids.map((id, i) => `<span class="pick-chip">${i + 1}. ${esc(tTitle(S.byId.get(id)))}</span>`).join('');
  bar.innerHTML = `<div>${ids.length ? names : '流したい曲を、流したい順に押してください（もう一度押すと外します）。'}</div>
    <div class="pick-btns">
      <button class="primary" data-pk="play"${ids.length ? '' : ' disabled'}>▶ この順で再生${ids.length ? `（${ids.length}曲）` : ''}</button>
      <button data-pk="queue"${ids.length ? '' : ' disabled'}>キューの後ろに足す</button>
      ${ids.length ? '<button data-pk="clear">選び直す</button>' : ''}
      ${!ids.length && last.length ? `<button data-pk="last" title="${esc(last.map(id => tTitle(S.byId.get(id))).join(' → '))}">前回の順（${last.length}曲）</button>` : ''}
    </div>`;
  bar.onclick = e => {
    const k = e.target.closest('[data-pk]')?.dataset.pk;
    if (!k) return;
    if (k === 'clear') { ids.length = 0; drawRows(); updatePickBar(); return; }
    if (k === 'last') { ids.push(...last); drawRows(); updatePickBar(); return; }
    const all = lastPicks();
    all[S.pick.key] = ids.slice();
    localStorage.setItem('kanade.picks', JSON.stringify(all));
    if (k === 'play') playPicked(ids.slice());
    else { addToQueue(ids.slice(), false); toast(`キューの後ろに ${ids.length}曲 足しました`); }
    S.pick = null;
    render();
  };
}
// 選んだ順のまま流す（シャッフルしない・「順番に流すときは飛ばす」も見ない）
function playPicked(ids) {
  if (!ids.length) return;
  S.queue = ids; S.qi = 0; S.qExplicit = true;
  playCurrent(true);
}

function showFolder(c) {
  const dir = S.arg;
  kindFallback(t => dirname(t.path) === dir);
  const tracks = S.tracks.filter(t => dirname(t.path) === dir);
  $('#viewTitle').textContent = basename(dir);
  const list = tracks.filter(matches).sort((a, b) => (a.disc || 1) - (b.disc || 1) || (a.track || 0) - (b.track || 0) || collator.compare(a.file, b.file));
  c.innerHTML = `<div class="detail fill">${detailHead({
    kind: 'フォルダ', title: basename(dir),
    sub: `${esc(dir)} · ${tracks.length}曲`,
    buttons: headButtons((tracks.some(resumeAt) ? `<button data-h="unresume" title="このフォルダの曲の続きの位置を消します（次は最初から）">続きを消す（${tracks.filter(resumeAt).length}曲）</button>` : '') + '<button data-h="open">エクスプローラーで開く</button>'),
  })}</div>`;
  const d = c.firstElementChild;
  bindHead(d, list.map(t => t.id), { open: () => tracks[0] && reveal(tracks[0].id), unresume: () => { clearResume(tracks.map(t => t.id), true); render(); } });
  renderList(d, sorted(list), { numMode: tracks.some(t => t.track) ? 'track' : 'index' });
}

// ---------- プレイリスト ----------

// ---------- 自動のプレイリスト（条件で中身が変わる） ----------
const RULE_SORTS = {
  album: 'アルバム順', added: '追加した日が新しい順', plays: '再生回数が多い順', finish_rate: '聴き終わり率が高い順', last_played: '最近再生した順',
  not_played: '長く再生していない順', rating: '評価が高い順', year: '年が新しい順', title: '曲名順', random: 'ランダム',
};
const RULE_PRESETS = [
  { name: '最近よく聴く', rule: { q: 'played:<30 plays:>=2', sort: 'plays', limit: 100 } },
  { name: 'しばらく聴いていないお気に入り', rule: { q: 'rating:4 -played:<90', sort: 'not_played', limit: 100 } },
  { name: '最近追加した曲', rule: { q: 'added:<30', sort: 'added', limit: 0 } },
  { name: 'まだ聴いていない曲', rule: { q: 'plays:=0', sort: 'added', limit: 0 } },
  { name: 'ハイレゾ', rule: { q: 'hr', sort: 'album', limit: 0 } },
  { name: '★4 以上', rule: { q: 'rating:4', sort: 'rating', limit: 0 } },
];
const ruleSeed = {};   // ランダムの並びは、アプリを開いているあいだは同じに
function ruleIds(rule, pid = 0) {
  const tests = searchTests(rule.q || '');
  let list = S.allTracks.filter(t => kindOf(t) === 'music' && tests.every(f => f(t)));   // 自動のプレイリストはミュージックから（見ている種類で中身が変わらないように）
  const s = rule.sort;
  const cmp = {
    added: (a, b) => (b.added || 0) - (a.added || 0),
    plays: (a, b) => (b.play_count || 0) - (a.play_count || 0) || (b.last_played || 0) - (a.last_played || 0),
    finish_rate: (a, b) => (b.finish_rate ?? -1) - (a.finish_rate ?? -1) || byAlbumOrder(a, b),
    last_played: (a, b) => (b.last_played || 0) - (a.last_played || 0),
    not_played: (a, b) => (a.last_played || 0) - (b.last_played || 0),
    rating: (a, b) => (b.rating || 0) - (a.rating || 0) || byAlbumOrder(a, b),
    year: (a, b) => (parseInt(b.year, 10) || 0) - (parseInt(a.year, 10) || 0) || byAlbumOrder(a, b),
    title: (a, b) => collator.compare(sortTitle(a), sortTitle(b)),
  }[s] || byAlbumOrder;
  if (s === 'random') {
    const seed = ruleSeed[pid] ||= Math.random() * 1e9 | 0;
    const h = id => { let x = (id * 2654435761 + seed) >>> 0; x ^= x >>> 15; x = Math.imul(x, 2246822507) >>> 0; return x ^ (x >>> 13); };
    list.sort((a, b) => h(a.id) - h(b.id));
  } else list.sort(cmp);
  if (rule.limit > 0) list = list.slice(0, rule.limit);
  return list.map(t => t.id);
}
// プレイリストの曲（自動のものは条件から）
const plIds = p => (p.rule ? ruleIds(p.rule, p.id) : p.ids.filter(id => S.byId.has(id)));

// 左のメニューで隠しているプレイリスト（一覧の「☰」・設定から戻せる）
const PL_HIDE = new Set(JSON.parse(localStorage.getItem('mp.plHidden') || '[]'));
function setPlHidden(id, hide) {
  if (hide) PL_HIDE.add(id); else PL_HIDE.delete(id);
  localStorage.setItem('mp.plHidden', JSON.stringify([...PL_HIDE]));
  renderPlNav();
  if (S.view === 'playlists') render();
  if (setOpen()) renderNavOpts();
}
function renderPlNav() {
  const nav = $('#plNav');
  const shown = S.pls.filter(p => !PL_HIDE.has(p.id));
  const hid = S.pls.length - shown.length;
  $('#plHeadN').textContent = S.pls.length || '';
  const smart = [['recent', '最近追加'], ['top', 'よく聴く']];
  const smartHtml = smart.map(([view, label]) => `<button data-nav="${view}">${label}</button>`).join('');
  const smartSep = smart.some(([view]) => !NAV_HIDE.has(view)) ? '<div class="pl-nav-sep"></div>' : '';
  nav.innerHTML = smartHtml + smartSep + (shown.length
    ? shown.map(p => `<button data-pl="${p.id}" title="${esc(p.name)}${p.rule ? `\n自動：${esc(p.rule.q || 'すべての曲')}` : ''}"><span>${p.rule ? '<i class="auto-pl">✦</i>' : ''}${esc(p.name)}</span><span class="n">${plIds(p).length}</span></button>`).join('')
    : hid ? '' : '<div class="pl-empty">「＋」で作るか、曲やアルバムを「＋」へドラッグ</div>')
    + (hid ? `<button class="pl-hidden-note" data-plall title="隠しているプレイリストは、一覧（☰）から開けます。右クリックで戻せます">隠している ${hid}件</button>` : '');
  applyNavHide();
  updateChrome();
}

// 自動のプレイリストを作る・条件を変える
// ---------- 条件を選んで作る（書き方を覚えなくていいように） ----------
// 1 行 = 1 つの条件。行から検索の書き方（ruleQ）を作る。書き方から行にも戻す（戻せない書き方なら書き方のまま）
const DAY_STEPS = [1, 3, 7, 14, 30, 60, 90, 180, 365, 730];
const dayLabel = d => (d >= 365 ? `${d / 365}年` : d >= 30 ? `${Math.round(d / 30)}か月` : `${d}日`);
const COND_FIELDS = {
  artist: { label: 'アーティスト', kind: 'text', list: () => [...new Set(S.tracks.map(aArtist).filter(Boolean))] },
  album: { label: 'アルバム', kind: 'text', list: () => [...new Set(S.tracks.map(t => t.album).filter(Boolean))] },
  title: { label: '曲名', kind: 'text' },
  genre: { label: 'ジャンル', kind: 'text', list: () => [...new Set(S.tracks.map(t => t.genre).filter(Boolean))] },
  composer: { label: '作曲者', kind: 'text', list: () => [...new Set(S.tracks.map(t => t.composer).filter(Boolean))] },
  person: { label: 'アーティスト名義（全部の名義・合作）', kind: 'text', list: () => [...new Set((S.aliasGroups || []).flatMap(g => [...g.display, g.name].filter(Boolean)))] },
  label: { label: 'ラベル（自分で付けたもの）', kind: 'text', list: () => labelNames() },
  word: { label: 'どこかに含む（曲名・アーティストなど）', kind: 'text' },
  year: { label: '年', kind: 'years' },
  rating: { label: '評価', kind: 'stars' },
  plays: { label: '再生回数', kind: 'plays' },
  len: { label: '長さ', kind: 'len', ops: [['ge', '以上'], ['lt', '未満']] },
  played: { label: '最後に再生した日', kind: 'days', ops: [['in', '以内に再生した'], ['out', '再生していない（その期間）']] },
  added: { label: '追加した日', kind: 'days', ops: [['in', '以内に追加した'], ['out', 'より前に追加した']] },
  hr: { label: 'ハイレゾ', kind: 'flag', ops: [['yes', 'ハイレゾだけ'], ['no', 'ハイレゾ以外']] },
  lossless: { label: 'ロスレス（FLAC・WAV など）', kind: 'flag', ops: [['yes', 'ロスレスだけ'], ['no', 'ロスレス以外']] },
  format: { label: '形式', kind: 'select', list: () => [...new Set(S.tracks.map(t => t.format).filter(Boolean))].sort() },
  kind: { label: '種類', kind: 'kind', ops: [['is', 'だけ'], ['not', '以外']] },
};
const qq = v => (/[\s"]/.test(v) ? `"${String(v).replace(/"/g, '')}"` : v);
// 1 行 → 書き方
function condToQuery(c) {
  const f = COND_FIELDS[c.f];
  if (!f) return '';
  const neg = c.op === 'not' ? '-' : '';
  if (f.kind === 'text') {
    if (!c.v) return '';
    const pre = c.op === 'start' ? '^' : c.op === 'eq' ? '=' : '';
    return `${neg}${c.f === 'word' ? '' : c.f + ':'}${qq(pre + c.v)}`;
  }
  if (f.kind === 'select') return c.v ? `format:${c.v}` : '';
  if (f.kind === 'kind') return c.v ? `${c.op === 'not' ? '-' : ''}kind:${c.v}` : '';
  if (f.kind === 'years') return `year:${c.a}-${c.b}`;
  if (f.kind === 'stars') return `rating:${c.v}`;
  if (f.kind === 'plays') return `plays:${{ le: '<=', eq: '=' }[c.op] || '>='}${c.v}`;
  if (f.kind === 'len') return `len:${c.op === 'lt' ? '<' : '>='}${c.v}`;
  if (f.kind === 'days') return `${c.op === 'out' ? '-' : ''}${c.f}:<${c.v}`;
  if (f.kind === 'flag') return `${c.op === 'no' ? '-' : ''}${c.f}`;
  return '';
}
// 書き方 → 行（戻せないものがあれば null）
function queryToConds(q) {
  const out = [];
  for (const { neg, key, val } of searchTokens(q || '')) {
    const k = key ? FIELD_BY_NAME[normStr(key)] : null;
    const v = val;
    let m;
    if (!key && !neg && v === 'OR') return null;   // 「どれか」は行では選べない（詳細検索で扱う）
    if (!key && SEARCH_FLAGS[normStr(v)]) {
      const f = ({ hr: 'hr', 'ハイレゾ': 'hr', lossless: 'lossless', 'ロスレス': 'lossless' })[normStr(v)];
      if (!f) return null;
      out.push({ f, op: neg ? 'no' : 'yes' });
    } else if (!key) out.push({ f: 'word', op: neg ? 'not' : 'has', v });
    else if (['artist', 'album', 'title', 'genre', 'composer', 'person', 'label'].includes(k)) {
      const op = neg ? 'not' : v.startsWith('^') ? 'start' : v.startsWith('=') ? 'eq' : 'has';
      out.push({ f: k, op, v: op === 'start' || op === 'eq' ? v.slice(1) : v });
    }
    else if (k === 'format' && !neg) out.push({ f: 'format', v });
    else if (k === 'kind' && Object.keys(S.kindNames).some(x => normStr(x) === normStr(v) || normStr(kindName(x)) === normStr(v)))
      out.push({ f: 'kind', op: neg ? 'not' : 'is', v: Object.keys(S.kindNames).find(x => normStr(x) === normStr(v) || normStr(kindName(x)) === normStr(v)) });
    else if (k === 'year' && !neg && (m = /^(\d{4})-(\d{4})$/.exec(v))) out.push({ f: 'year', a: +m[1], b: +m[2] });
    else if (k === 'year' && !neg && /^\d{4}$/.test(v)) out.push({ f: 'year', a: +v, b: +v });
    else if (k === 'rating' && !neg && /^[1-5]$/.test(v)) out.push({ f: 'rating', v: +v });
    else if (k === 'plays' && !neg && (m = /^(>=|<=|=)?(\d+)$/.exec(v))) out.push({ f: 'plays', op: m[1] === '<=' ? 'le' : m[1] === '=' ? 'eq' : 'ge', v: +m[2] });
    else if (k === 'len' && !neg && (m = /^(>=|<)(\d+)$/.exec(durToSec(v)))) out.push({ f: 'len', op: m[1] === '<' ? 'lt' : 'ge', v: +m[2] });
    else if ((k === 'played' || k === 'added') && (m = /^<(\d+)$/.exec(v))) out.push({ f: k, op: neg ? 'out' : 'in', v: +m[1] });
    else return null;
  }
  return out;
}
function yearRange() {
  const ys = S.tracks.map(t => parseInt(t.year, 10)).filter(y => y > 1900);
  return ys.length ? [Math.min(...ys), Math.max(...ys)] : [1980, new Date().getFullYear()];
}
function newCond(f) {
  const [y0, y1] = yearRange();
  return { artist: { f, op: 'has', v: '' }, year: { f, a: y0, b: y1 }, rating: { f, v: 4 }, plays: { f, op: 'ge', v: 3 }, len: { f, op: 'ge', v: 300 },
    played: { f, op: 'in', v: 30 }, added: { f, op: 'in', v: 30 }, hr: { f, op: 'yes' }, lossless: { f, op: 'yes' },
    format: { f, v: 'flac' }, kind: { f, op: 'is', v: S.kind } }[f] || { f, op: 'has', v: '' };
}
// 行を描く（変えたら onChange）
function renderConds(box, conds, onChange) {
  const fieldSel = c => `<select class="rf">${Object.entries(COND_FIELDS).map(([k, f]) => `<option value="${k}"${k === c.f ? ' selected' : ''}>${f.label}</option>`).join('')}</select>`;
  const maxPlays = Math.max(10, ...S.tracks.map(t => t.play_count || 0));
  const [y0, y1] = yearRange();
  box.innerHTML = conds.map((c, i) => {
    const f = COND_FIELDS[c.f];
    let w = '';
    if (f.kind === 'text') {
      const dl = f.list ? `<datalist id="${box.id}-dl${i}">${f.list().slice(0, 500).map(x => `<option value="${esc(x)}">`).join('')}</datalist>` : '';
      const ops = c.f === 'word' ? [['has', 'を含む'], ['not', 'を含まない']]
        : [['has', 'を含む'], ['start', 'で始まる'], ['eq', 'と同じ'], ['not', 'を含まない']];
      w = `<select data-k="op">${ops.map(([k, l]) => `<option value="${k}"${(c.op || 'has') === k ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <input data-k="v" value="${esc(c.v || '')}" placeholder="入れる・選ぶ"${f.list ? ` list="${box.id}-dl${i}"` : ''}>${dl}`;
    } else if (f.kind === 'select') {
      w = `<select data-k="v">${f.list().map(x => `<option${x === c.v ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select>`;
    } else if (f.kind === 'years') {
      w = `<span class="rng"><input type="range" data-k="a" min="${y0}" max="${y1}" value="${c.a}"><b>${c.a}</b>年 〜 <input type="range" data-k="b" min="${y0}" max="${y1}" value="${c.b}"><b>${c.b}</b>年</span>`;
    } else if (f.kind === 'stars') {
      w = `<span class="stars pick">${[1, 2, 3, 4, 5].map(n => `<i data-star="${n}" class="${n <= c.v ? 'on' : ''}">★</i>`).join('')}</span><span class="muted">以上</span>`;
    } else if (f.kind === 'plays') {
      w = `<input type="range" data-k="v" min="0" max="${maxPlays}" value="${c.v}"><b>${c.v}</b>回
        <select data-k="op">${[['ge', '以上'], ['le', '以下'], ['eq', 'ちょうど']].map(([k, l]) => `<option value="${k}"${(c.op || 'ge') === k ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    } else if (f.kind === 'len') {   // 分と秒で入れる（中は秒）
      w = `<input type="number" class="len-in" data-k="lm" min="0" max="999" value="${Math.floor(c.v / 60)}" > 分 <input type="number" class="len-in" data-k="ls" min="0" max="59" value="${c.v % 60}" > 秒
        <select data-k="op">${f.ops.map(([k, l]) => `<option value="${k}"${(c.op || 'ge') === k ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    } else if (f.kind === 'days') {
      const idx = Math.max(0, DAY_STEPS.findIndex(d => d >= c.v));
      w = `<input type="range" data-k="days" min="0" max="${DAY_STEPS.length - 1}" value="${idx}"><b>${dayLabel(c.v)}</b>
        <select data-k="op">${f.ops.map(([k, l]) => `<option value="${k}"${k === c.op ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    } else if (f.kind === 'kind') {
      w = `<select data-k="v">${Object.keys(S.kindNames).map(k => `<option value="${k}"${k === c.v ? ' selected' : ''}>${esc(kindName(k))}</option>`).join('')}</select>
        <select data-k="op">${f.ops.map(([k, l]) => `<option value="${k}"${k === c.op ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    } else if (f.kind === 'flag') {
      w = `<select data-k="op">${f.ops.map(([k, l]) => `<option value="${k}"${k === c.op ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    }
    return `<div class="rule-row" data-i="${i}">${fieldSel(c)}<span class="rv">${w}</span><button class="ghost rx" title="この条件を外す">✕</button></div>`;
  }).join('') || '<div class="muted rule-empty">条件なし（全部の曲）。「＋ 条件を足す」で選べます。</div>';
  box.oninput = box.onchange = e => {
    const row = e.target.closest('.rule-row');
    if (!row) return;
    const c = conds[+row.dataset.i];
    if (e.target.classList.contains('rf')) {
      if (e.type !== 'change') return;
      conds[+row.dataset.i] = newCond(e.target.value);
      renderConds(box, conds, onChange); onChange(); return;
    }
    const k = e.target.dataset.k;
    if (!k) return;
    if (k === 'lm' || k === 'ls') {
      const r = e.target.closest('.rule-row');
      c.v = Math.max(0, (+r.querySelector('[data-k="lm"]').value || 0) * 60 + Math.min(59, +r.querySelector('[data-k="ls"]').value || 0));
    }
    else if (k === 'days') { c.v = DAY_STEPS[+e.target.value]; e.target.nextElementSibling.textContent = dayLabel(c.v); }
    else if (k === 'a' || k === 'b') {
      c[k] = +e.target.value;
      if (c.a > c.b) { if (k === 'a') c.b = c.a; else c.a = c.b; renderConds(box, conds, onChange); onChange(); return; }
      e.target.nextElementSibling.textContent = c[k];
    } else if (e.target.type === 'range') { c[k] = +e.target.value; e.target.nextElementSibling.textContent = c[k]; }
    else c[k] = e.target.value;
    onChange();
  };
  box.onclick = e => {
    const row = e.target.closest('.rule-row');
    if (!row) return;
    const i = +row.dataset.i;
    if (e.target.closest('.rx')) { conds.splice(i, 1); renderConds(box, conds, onChange); onChange(); return; }
    const st = e.target.closest('[data-star]');
    if (st) { conds[i].v = +st.dataset.star; renderConds(box, conds, onChange); onChange(); }
  };
}

// addTo：ふつうのプレイリストへ、条件に合う曲をまとめて足す（足したあとは固定。自動では変わらない）
async function editRule(p = null, preset = null, { addTo = null } = {}) {
  const d = $('#ruleDlg');
  // ふつうのプレイリストへ足すとき：前にこのプレイリストへ足したときの条件から始める（プレイリストごとに覚えておく）
  const lastKey = addTo ? `mp.addRule.${addTo.id}` : null;
  let last = null;
  try { last = lastKey && JSON.parse(localStorage.getItem(lastKey) || 'null'); } catch { last = null; }
  const r = p?.rule || preset?.rule || last || { q: '', sort: 'album', limit: 0 };
  $('#ruleName').value = p?.name || preset?.name || `自動のプレイリスト ${S.pls.length + 1}`;
  $('#ruleQ').value = r.q || '';
  $('#ruleSort').innerHTML = Object.entries(RULE_SORTS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
  $('#ruleSort').value = r.sort || 'album';
  $('#ruleLimit').value = r.limit || '';
  $('#ruleOk').textContent = addTo ? '追加する' : p ? '変える' : '作る';
  $('#ruleDlg h2').textContent = addTo ? `「${addTo.name}」に、条件に合う曲をまとめて追加` : '自動のプレイリスト';
  $('#ruleDlg .rule-note').textContent = addTo ? '条件に合う曲を、今のプレイリストのうしろへまとめて足します（もう入っている曲は足しません）。足したあとは自動では変わりません。'
    + (last ? `前にこのプレイリストへ足したときの条件（${last.at ? new Date(last.at).toLocaleDateString('ja-JP') : ''}）から始めています。` : '')
    : '条件に合う曲が自動で入ります。曲を足したり、再生したりすると中身が変わります。';
  $('#ruleName').closest('label').hidden = !!addTo;
  const have = new Set(addTo ? addTo.ids : []);
  const count = () => {
    const ids = ruleIds({ q: $('#ruleQ').value.trim(), sort: $('#ruleSort').value, limit: +$('#ruleLimit').value || 0 });
    const dup = ids.filter(id => have.has(id)).length;
    $('#ruleCount').textContent = addTo ? `追加 ${ids.length - dup}曲${dup ? `（もう入っている ${dup}曲は除く）` : ''}` : `いま ${ids.length}曲`;
  };
  // 条件の行（選んで作る）と、書き方の欄をつなぐ
  const box = $('#ruleRows');
  let conds = queryToConds(r.q) || [];
  const fromRows = () => { $('#ruleQ').value = conds.map(condToQuery).filter(Boolean).join(' '); count(); };
  const showRows = () => {
    const parsed = queryToConds($('#ruleQ').value);
    if (parsed) { conds = parsed; renderConds(box, conds, fromRows); }
    else box.innerHTML = '<div class="muted rule-empty">この条件は下の「書き方で入力する」の欄にあります（ここでは選べない書き方です）。</div>';
  };
  $('#ruleAdv').open = !queryToConds(r.q);
  showRows();
  $('#ruleAddRow').onclick = () => {
    if (!queryToConds($('#ruleQ').value)) { conds = []; $('#ruleQ').value = ''; }
    conds.push(newCond('artist'));
    renderConds(box, conds, fromRows);
    fromRows();
    box.querySelector('.rule-row:last-child input:not([type=range])')?.focus();
  };
  $('#ruleQ').oninput = () => { showRows(); count(); };
  $('#ruleSort').onchange = $('#ruleLimit').oninput = count;
  $('#ruleHelp').onclick = showSearchHelp;
  count();
  d.showModal();
  const ok = await new Promise(res => {
    $('#ruleOk').onclick = () => res(true);
    $('#ruleCancel').onclick = () => res(false);
    d.oncancel = () => res(false);
  });
  d.close();
  if (!ok) return;
  const name = $('#ruleName').value.trim() || '自動のプレイリスト';
  const rule = { q: $('#ruleQ').value.trim(), sort: $('#ruleSort').value, limit: +$('#ruleLimit').value || 0 };
  try {
    if (addTo) {
      const ids = ruleIds(rule).filter(id => !have.has(id));
      localStorage.setItem(lastKey, JSON.stringify({ ...rule, at: Date.now() }));   // 次に開いたときの条件（足せる曲がなくても覚える）
      if (!ids.length) { toast('足せる曲がありませんでした（条件に合う曲がないか、もう全部入っています）'); return; }
      await addToPlaylist(addTo.id, ids);
    } else if (p) {
      if (name !== p.name) await api(`/api/playlists/${p.id}/rename`, { name });
      S.pls = (await api(`/api/playlists/${p.id}/rule`, { rule })).playlists;
      renderPlNav();
      if (S.view === 'playlist' && S.arg === p.id) render();
    } else {
      const res = await api('/api/playlists', { name, rule });
      S.pls = res.playlists;
      renderPlNav();
      navigate('playlist', res.id);
    }
  } catch (e) { toast(e.message, true); }
}

$('#plNav').onclick = e => {
  if (e.target.closest('[data-plall]')) { navigate('playlists'); return; }
  const view = e.target.closest('button[data-nav]');
  if (view) { navigate(view.dataset.nav); return; }
  const b = e.target.closest('[data-pl]');
  if (b) { navigate('playlist', +b.dataset.pl); }
};
$('#labelNav').onclick = e => {
  const b = e.target.closest('[data-label]');
  if (!b) return;
  openSearch(`label:=${qq(b.dataset.label)}`);
};
$('#ratingNav').onclick = e => {
  const b = e.target.closest('[data-rating]');
  if (!b) return;
  openSearch(`rating:=${b.dataset.rating}`);
};
$('#plNav').oncontextmenu = e => {
  const b = e.target.closest('[data-pl]');
  if (!b) return;
  e.preventDefault();
  plMenu(S.pls.find(x => x.id === +b.dataset.pl), e.clientX, e.clientY);
};
// プレイリストの右クリック（左のメニューとプレイリストの一覧で同じ）
function plMenu(p, x, y) {
  if (!p) return;
  const ids = plIds(p);
  showMenu(x, y, [
    { label: '開く', fn: () => navigate('playlist', p.id) },
    { label: '再生', fn: () => playQueue(ids, 0), disabled: !ids.length },
    { label: 'シャッフル再生', fn: () => { S.shuffle = true; updateModeButtons(); playQueue(ids, Math.floor(Math.random() * ids.length)); }, disabled: !ids.length },
    { label: 'キューに追加', fn: () => addToQueue(ids, false), disabled: !ids.length },
    { sep: true },
    ...(p.rule ? [{ label: '条件を変える…', fn: () => editRule(p) }, { label: 'ふつうのプレイリストとして保存…', fn: () => newPlaylist(ids) }]
      : [{ label: '条件に合う曲をまとめて追加…', fn: () => editRule(null, null, { addTo: p }) }]),
    { label: p.note ? '説明を変える…' : '説明を書く…', fn: () => editPlaylistNote(p) },
    { label: '名前を変える…', fn: () => renamePlaylist(p) },
    { label: PL_HIDE.has(p.id) ? '左のメニューに出す' : '左のメニューで隠す', fn: () => setPlHidden(p.id, !PL_HIDE.has(p.id)) },
    { label: '削除…', fn: () => deletePlaylist(p) },
  ]);
}
for (const el of [$('#plNav'), $('#btnNewPl')]) {
  el.addEventListener('dragover', e => {
    if (!S.drag) return;
    const target = el === $('#btnNewPl') ? el : e.target.closest('[data-pl]');
    $$('#plNav .drop, #btnNewPl.drop').forEach(x => x !== target && x.classList.remove('drop'));
    if (!target) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    target.classList.add('drop');
  });
  el.addEventListener('dragleave', e => { e.target.closest?.('.drop')?.classList.remove('drop'); });
  el.addEventListener('drop', e => {
    if (!S.drag) return;
    e.preventDefault();
    const ids = S.drag.ids;
    $$('.drop').forEach(x => x.classList.remove('drop'));
    if (el === $('#btnNewPl')) newPlaylist(ids);
    else {
      const b = e.target.closest('[data-pl]');
      if (b) addToPlaylist(+b.dataset.pl, ids);
    }
  });
}
// プレイリスト・ラベル・評価の見出し：名前を押すと一覧、▾ で開く・たたむ
const listHead = (sel, view, clear) => { $(sel).onclick = e => {
  if (e.target.closest('.fold')) return;   // ▾ は下の fold-head（開く・たたむ）へ
  e.stopPropagation();
  if (clear) { S.search = ''; $('#search').value = ''; }
  openSection(sel === '#btnPlAll' ? 'pl' : sel === '#btnLabelAll' ? 'labels' : 'rating');
  navigate(view);
}; };
listHead('#btnPlAll', 'playlists', false);
listHead('#btnLabelAll', 'label-list', true);
listHead('#btnRatingAll', 'rating-list', true);
$('#btnNewPl').onclick = e => {
  e.stopPropagation();
  const r = e.currentTarget.getBoundingClientRect();
  showMenu(r.left, r.bottom + 4, [
    { label: '新しいプレイリスト…', fn: () => newPlaylist([], true) },
    { label: '新しい自動のプレイリスト…', fn: () => editRule() },
    { label: 'よく使う自動のプレイリスト', sub: RULE_PRESETS.map(pr => ({ label: pr.name, fn: () => editRule(null, pr) })) },
  ]);
};

// アプリのウィンドウで開いているときは、Windows のドラッグ（ファイルつき）に切り替える。
// アプリの中（プレイリストなど）へも、デスクトップ・エクスプローラーへも落とせる。外へはコピーだけ
S.app = false;
// アルバムを選んで外へ出すときは、アルバムごとにフォルダにする（サーバーでフォルダを決める）
function outGroups(ids) {
  if (S.mode !== 'grid') return null;
  const albs = S.gridAlbums.filter(a => S.selAlb.has(a.key));
  if (!albs.length || albs.reduce((n, a) => n + a.tracks.length, 0) !== ids.length) return null;
  return albs.map(a => ({ name: a.album, artist: a.artist, ids: a.tracks.slice().sort(byAlbumOrder).map(t => t.id) }));
}
api('/api/app-info').then(r => { S.app = !!r.app; S.version = r.version || ''; S.dataDir = r.data || ''; }).catch(() => {});
function startDrag(e, ids, reorder) {
  if (S.app && ids.length) {
    e.preventDefault();   // ブラウザのドラッグはやめて、Windows のドラッグで始め直す
    S.drag = { ids, reorder, native: true };
    api('/api/drag-out', { ids, groups: outGroups(ids) }).catch(() => { endDrag(); });
    return;
  }
  S.drag = { ids, reorder };
  e.dataTransfer.setData('text/plain', `${ids.length}曲`);
  e.dataTransfer.effectAllowed = 'copyMove';
  const g = $('#dragGhost');
  g.textContent = `♪ ${ids.length}曲`;
  e.dataTransfer.setDragImage(g, -10, -10);
}
function endDrag() {
  if (S.drag?.native) S.dragEndAt = Date.now();
  S.drag = null;
  $$('.drop, .drop-before, .drop-after').forEach(x => x.classList.remove('drop', 'drop-before', 'drop-after'));
}
document.addEventListener('dragend', endDrag);
// Windows のドラッグのとき：落とせない場所では「できない」の印にし、ファイルとして開かれないようにする
document.addEventListener('dragover', e => {
  if (!S.drag?.native || e.defaultPrevented) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'none';
});
document.addEventListener('drop', e => { if (S.drag?.native) e.preventDefault(); });
// 選んでいる曲・アルバムを Ctrl+C でもコピー（文字を打つ欄では、ふつうのコピー）
document.addEventListener('keydown', e => {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.code !== 'KeyC') return;
  if (e.target.closest?.('input, textarea, select, [contenteditable]') || String(getSelection()) || !S.app) return;
  const ids = selectedIds();
  if (!ids.length) return;
  e.preventDefault();
  copyFiles(ids);
});
// 右クリックの「ファイルをコピー」（エクスプローラーで Ctrl+V）
async function copyFiles(ids) {
  try {
    const r = await api('/api/clipboard-files', { ids, groups: outGroups(ids) });
    if (!r.ok) { toast('アプリのウィンドウで開いているときだけ使えます', true); return; }
    toast(`${r.count}曲のファイルをコピーしました。エクスプローラーやデスクトップで Ctrl+V で貼り付けられます`);
  } catch (e) { toast(e.message, true); }
}

async function shareFiles(ids) {
  if (!S.app) { toast('共有は Kanade アプリのウィンドウで使えます', true); return; }
  try { await api('/api/share-files', { ids }); }
  catch (e) { toast(e.message, true); }
}

async function newPlaylist(ids = [], open = false) {
  const n = S.pls.length + 1;
  const name = await askText(ids.length ? `${ids.length}曲で新しいプレイリストを作ります。名前：` : '新しいプレイリストの名前：', `プレイリスト ${n}`, '作る');
  if (!name) return;
  try {
    const r = await api('/api/playlists', { name, ids });
    S.pls = r.playlists;
    renderPlNav();
    toast(`「${name}」を作りました${ids.length ? `（${ids.length}曲）` : ''}`);
    if (open) { navigate('playlist', r.id); }
  } catch (e) { toast(e.message, true); }
}

async function addToPlaylist(pid, ids) {
  const p = S.pls.find(x => x.id === pid);
  if (p?.rule) { toast('自動のプレイリストには曲を入れられません（条件で中身が決まります）', true); return; }
  try {
    const r = await api(`/api/playlists/${pid}/add`, { ids });
    S.pls = r.playlists;
    renderPlNav();
    const skipped = ids.length - r.added;
    toast(`「${p.name}」に${r.added}曲追加しました${skipped ? `（もう入っている${skipped}曲はそのまま）` : ''}`);
    if (S.view === 'playlist' && S.arg === pid) render();
  } catch (e) { toast(e.message, true); }
}

async function setPlaylistItems(pid, ids) {
  try {
    const r = await api(`/api/playlists/${pid}/set`, { ids });
    S.pls = r.playlists;
    renderPlNav();
    const scroll = S.listBody?.scrollTop;
    render();
    if (S.listBody && scroll) { S.listBody.scrollTop = scroll; drawRows(); }
  } catch (e) { toast(e.message, true); }
}

async function removeFromPlaylist() {
  const p = S.pls.find(x => x.id === S.arg);
  if (!p || !S.sel.size || p.rule) return;
  const n = S.sel.size;
  const keep = p.ids.filter(id => !S.sel.has(id));
  S.sel.clear();
  await setPlaylistItems(p.id, keep);
  toast(`${n}曲をプレイリストから外しました（ファイルはそのままです）`);
}

async function renamePlaylist(p) {
  const name = await askText('プレイリストの新しい名前：', p.name, '変える');
  if (!name || name === p.name) return;
  try {
    S.pls = (await api(`/api/playlists/${p.id}/rename`, { name })).playlists;
    renderPlNav();
    if (S.view === 'playlist' && S.arg === p.id) render();
  } catch (e) { toast(e.message, true); }
}

async function deletePlaylist(p) {
  if (!(await ask(`プレイリスト「${p.name}」を削除しますか？（曲のファイルは消えません）`, '削除'))) return;
  try {
    S.pls = (await api(`/api/playlists/${p.id}/delete`, {})).playlists;
    renderPlNav();
    if (S.view === 'playlist' && S.arg === p.id) { S.history = []; navigate(S.tab, null, false); }
  } catch (e) { toast(e.message, true); }
}

// プレイリストのジャケット：入っている曲のアルバムのジャケット（違うものを 4 つまで）
function plCovers(tracks) {
  const out = [], seen = new Set();
  for (const t of tracks) {
    const k = albumKey(t);
    if (seen.has(k)) continue;
    seen.add(k);
    const a = albumArt([t]) || trackArt(t);
    if (a) out.push(a);
    if (out.length >= 4) break;
  }
  return out;
}
function plArtHtml(tracks, fallback = '♪') {
  const covers = plCovers(tracks);
  const art = covers.length >= 4 ? `<div class="pl-art four">${covers.map(u => `<img loading="lazy" src="${u}" alt="">`).join('')}</div>`
    : `<div class="pl-art">${covers[0] ? `<img loading="lazy" src="${covers[0]}" alt="">` : fallback}</div>`;
  return art;
}
async function editPlaylistNote(p) {
  const note = await askText(`「${p.name}」の説明（どんなときに聴くか、など。空にすると消えます）：`, p.note || '', '保存');
  if (note === null || note === (p.note || '')) return;
  try {
    S.pls = (await api(`/api/playlists/${p.id}/note`, { note })).playlists;
    renderPlNav();
    render();
  } catch (e) { toast(e.message, true); }
}

// プレイリストの一覧（左の「プレイリスト」の ☰ から）
function showPlaylists(c) {
  $('#viewTitle').textContent = 'プレイリスト';
  const q = normStr(S.search);
  const smart = [
    { view: 'recent', name: '最近追加', mark: '↻', note: '追加した順に表示', tracks: S.tracks.slice().sort((a, b) => (b.added || 0) - (a.added || 0)) },
    { view: 'top', name: 'よく聴く', mark: '★', note: '再生回数の多い順に表示', tracks: S.tracks.filter(t => t.play_count > 0).sort((a, b) => b.play_count - a.play_count || (b.last_played || 0) - (a.last_played || 0)) },
  ].filter(p => !q || normStr(`${p.name} ${p.note}`).includes(q));
  const list = S.pls.filter(p => !q || normStr(p.name + ' ' + (p.note || '')).includes(q));
  c.innerHTML = `<div class="pl-page">
    <div class="row pl-actions"><button class="primary" data-a="new">＋ 新しいプレイリスト</button><button data-a="auto">＋ 自動のプレイリスト</button>
      <button class="ghost" data-a="preset">よく使う自動のプレイリスト ▾</button><span class="muted" style="margin-left:auto">${S.pls.length + 2}件</span></div>
    ${smart.length || list.length ? `<div class="pl-grid">${smart.map(p => `<div class="pl-card" data-smart="${p.view}" title="${p.name}">
        ${plArtHtml(p.tracks, p.mark)}<div class="name">${p.name}</div>
        <div class="sub">${p.tracks.length}曲 · 自動</div><div class="note">${p.note}</div></div>`).join('')}${list.map(p => {
      const tracks = plIds(p).map(id => S.byId.get(id)).filter(Boolean);
      const art = plArtHtml(tracks);
      return `<div class="pl-card" data-pl="${p.id}" title="${esc(p.name)}">${art}
        <div class="name">${p.rule ? '<i class="auto-pl">✦</i>' : ''}${esc(p.name)}</div>
        <div class="sub">${tracks.length}曲 · ${fmt(sum(tracks, t => t.duration))}${p.rule ? ' · 自動' : ''}</div>
        ${p.note ? `<div class="note">${esc(p.note)}</div>` : p.rule ? `<div class="note muted"><code>${esc(p.rule.q || 'すべての曲')}</code></div>` : ''}</div>`;
    }).join('')}</div>` : '<div class="empty-msg">見つかりませんでした。</div>'}
  </div>`;
  const page = c.firstElementChild;
  page.onclick = e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'new') return newPlaylist([], true);
    if (a === 'auto') return editRule();
    if (a === 'preset') {
      const r = e.target.closest('[data-a]').getBoundingClientRect();
      return showMenu(r.left, r.bottom + 4, RULE_PRESETS.map(pr => ({ label: pr.name, fn: () => editRule(null, pr) })));
    }
    const smart = e.target.closest('[data-smart]');
    if (smart) return navigate(smart.dataset.smart);
    const card = e.target.closest('.pl-card');
    if (card) navigate('playlist', +card.dataset.pl);
  };
  page.oncontextmenu = e => {
    const card = e.target.closest('.pl-card');
    if (!card) return;
    e.preventDefault();
    if (card.dataset.smart) {
      showMenu(e.clientX, e.clientY, [{ label: '開く', fn: () => navigate(card.dataset.smart) }]);
      return;
    }
    plMenu(S.pls.find(x => x.id === +card.dataset.pl), e.clientX, e.clientY);
  };
}

function showLabelList(c) {
  $('#viewTitle').textContent = 'ラベル一覧';
  const all = labelNames(), q = normStr(S.search);
  const list = all.filter(name => !q || normStr(name).includes(q));
  c.innerHTML = `<div class="meta-list-page"><div class="row pl-actions"><span class="muted">${list.length}件</span></div>
    ${list.length ? `<div class="meta-list">${list.map(name => `<button class="meta-list-row" data-label-item="${esc(name)}"><span class="lbl">${esc(name)}</span><span class="count">${S.labels[name]}曲</span></button>`).join('')}</div>`
      : `<div class="empty-msg">${all.length ? '見つかりませんでした。' : 'ラベルはまだありません。'}</div>`}
  </div>`;
  const box = c.querySelector('.meta-list');
  if (box) {
    box.onclick = e => {
      const b = e.target.closest('[data-label-item]');
      if (!b) return;
      openSearch(`label:=${qq(b.dataset.labelItem)}`);
    };
    box.oncontextmenu = e => {
      const b = e.target.closest('[data-label-item]');
      if (!b) return;
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [
        { label: 'ラベル名を置換…', fn: () => replaceLabelFromList(b.dataset.labelItem) },
        { label: 'このラベルを消す…', fn: () => deleteLabelFromList(b.dataset.labelItem) },
      ]);
    };
  }
}

async function deleteLabelFromList(name) {
  const count = S.labels[name] || 0;
  if (!(await ask(`ラベル「${name}」を ${count}曲から外しますか？（曲はそのまま）`, '外す'))) return;
  if (await editLabels([], { del: name })) render();
}

async function replaceLabelFromList(oldName) {
  const entered = await askText(`「${oldName}」の置き換え先のラベル名`, oldName, '置換');
  if (entered === null) return;
  const newName = entered.trim();
  if (!newName) { toast('ラベル名を入れてください', true); return; }
  if ([...newName].length > 40) { toast('ラベル名は40文字以内で入力してください', true); return; }
  if (newName === oldName) return;
  const count = S.labels[oldName] || 0;
  const mergeNote = S.labels[newName] ? `「${newName}」が付いた曲には統合されます。` : '';
  if (!(await ask(`「${oldName}」の ${count}曲を「${newName}」に置き換えます。${mergeNote}`, '置換'))) return;
  const result = await editLabels([], { rename: [oldName, newName] });
  if (result) render();
}

function showRatingList(c) {
  $('#viewTitle').textContent = '評価一覧';
  const counts = ratingCounts(), q = normStr(S.search);
  const all = [5, 4, 3, 2, 1].filter(rating => counts[rating]);
  const list = all.filter(rating => !q || normStr(`${rating} ${'★'.repeat(rating)} ${'☆'.repeat(5 - rating)}`).includes(q));
  c.innerHTML = `<div class="meta-list-page"><div class="row pl-actions"><span class="muted">${list.length}件</span></div>
    ${list.length ? `<div class="meta-list">${list.map(rating => `<button class="meta-list-row" data-rating-item="${rating}"><span class="rating-stars"><b>${'★'.repeat(rating)}</b><i>${'☆'.repeat(5 - rating)}</i></span><span class="count">${counts[rating]}曲</span></button>`).join('')}</div>`
      : `<div class="empty-msg">${all.length ? '見つかりませんでした。' : '評価のついた曲はありません。'}</div>`}
  </div>`;
  const box = c.querySelector('.meta-list');
  if (box) {
    box.onclick = e => {
      const b = e.target.closest('[data-rating-item]');
      if (!b) return;
      openSearch(`rating:=${b.dataset.ratingItem}`);
    };
    box.oncontextmenu = e => {
      const b = e.target.closest('[data-rating-item]');
      if (!b) return;
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [{ label: '評価を一括置換…', fn: () => replaceRatingFromList(+b.dataset.ratingItem) }]);
    };
  }
}

async function replaceRatingFromList(oldRating) {
  const entered = await askText('変更後の評価（0〜5。0 は評価なし）', String(oldRating), '変更');
  if (entered === null) return;
  const value = entered.trim();
  if (!/^[0-5]$/.test(value)) { toast('評価は0〜5の数字で入力してください', true); return; }
  const newRating = Number(value);
  if (newRating === oldRating) return;
  const ids = S.allTracks.filter(t => Number(t.rating) === oldRating).map(t => t.id);
  if (!ids.length) return;
  const target = newRating ? `★${newRating}` : '評価なし';
  if (!(await ask(`${ids.length}曲の評価を ★${oldRating} から「${target}」に変更しますか？`, '変更'))) return;
  const result = await setTrackSettings(ids, { rating: newRating });
  if (result) render();
}

function showPlaylist(c) {
  const p = S.pls.find(x => x.id === S.arg);
  if (!p) { c.innerHTML = '<div class="empty-msg">プレイリストが見つかりません。</div>'; return; }
  $('#viewTitle').textContent = p.name;
  let tracks = plIds(p).map(id => S.byId.get(id)).filter(Boolean);
  const all = tracks;
  // アルバム・アーティストなどのタブから選んだ絞り込み（このプレイリストの中だけ）
  const pf = S.plFilter && S.plFilter.pid === p.id ? S.plFilter : null;
  if (pf) tracks = tracks.filter(t => GROUPERS[pf.type] ? GROUPERS[pf.type](t) === pf.value : albumKey(t) === pf.value);
  const list = tracks.filter(matches);
  const info = `${all.length}曲 · ${fmt(sum(all, t => t.duration))} · ${fmtSize(sum(all, t => t.size))}`;
  const note = p.note ? `<div class="pl-note" data-edit="note" title="ダブルクリックで直す">${esc(p.note)}</div>`
    : '<div class="pl-note add" data-edit="note">＋ 説明を書く</div>';
  const tab = S.plTab || 'songs';
  const TABS = [['songs', '曲'], ['albums', 'アルバム'], ['artist', 'アーティスト'], ['genre', 'ジャンル'], ['year', '年']];
  c.innerHTML = `<div class="detail fill">${detailHead({
    kind: p.rule ? '自動のプレイリスト' : 'プレイリスト', title: p.name, cover: plCovers(all)[0] || null,
    sub: (p.rule ? `${info}<br><span class="muted">条件：<code>${esc(p.rule.q || 'すべての曲')}</code> · ${esc(RULE_SORTS[p.rule.sort] || '')}${p.rule.limit ? ` · ${p.rule.limit}曲まで` : ''}</span>` : info) + note,
    buttons: headButtons('<button data-h="edit" title="名前・説明・条件・削除">✎ 編集 ▾</button>'),
  })}
    <div class="pl-tabs">${TABS.map(([k, l]) => `<button data-pt="${k}" class="${k === tab ? 'on' : ''}">${l}</button>`).join('')}
      ${pf ? `<span class="pl-chip">${esc(pf.label)}<button data-pf="x" title="絞り込みを外す">✕</button></span>` : ''}</div>
  </div>`;
  const d = c.firstElementChild;
  const head = $('.dhead', d);
  // 名前はダブルクリック（か右クリック）で、その場で直す
  const title = $('.dhead .t', d);
  title.title = 'ダブルクリックで名前を変える・右クリックで編集';
  title.ondblclick = () => inlineEdit(title, p.name, async v => { if (v && v !== p.name) await savePlaylistField(p, 'rename', { name: v }); });
  head.oncontextmenu = e => { if (e.target.closest('.t, .pl-note, .art')) { e.preventDefault(); plEditMenu(p, e.clientX, e.clientY); } };
  $('.pl-note', d).ondblclick = $('.pl-note.add', d) ? null : () => inlineEdit($('.pl-note', d), p.note || '', v => savePlaylistField(p, 'note', { note: v }), true);
  const addNote = $('.pl-note.add', d);
  if (addNote) addNote.onclick = () => { addNote.classList.remove('add'); inlineEdit(addNote, '', v => savePlaylistField(p, 'note', { note: v }), true); };
  bindHead(d, tracks.map(t => t.id), {
    edit: () => { const r = $('[data-h=edit]', d).getBoundingClientRect(); plEditMenu(p, r.left, r.bottom + 4); },
  });
  $('.pl-tabs', d).onclick = e => {
    if (e.target.closest('[data-pf]')) { S.plFilter = null; render(); return; }
    const b = e.target.closest('[data-pt]');
    if (b) { S.plTab = b.dataset.pt; localStorage.setItem('mp.plTab', S.plTab); render(); }
  };
  if (tab === 'songs') {
    if (p.rule) renderList(d, list.map(t => t.id), { numMode: 'index', emptyText: '条件に合う曲がありません。「編集 → 条件を変える」で直せます。' });
    else renderList(d, pf ? list.map(t => t.id) : sorted(list), { reorder: !pf, numMode: 'index', emptyText: '曲がありません。ほかの画面から曲やアルバムを、左のプレイリスト名へドラッグすると追加できます。' });
    return;
  }
  // アルバム・アーティスト・ジャンル・年：このプレイリストの曲だけで並べる。選ぶと「曲」タブでその分だけ
  d.insertAdjacentHTML('beforeend', '<div class="pl-body"></div>');
  const body = d.lastElementChild;
  const pick = (type, value, label) => { S.plFilter = { pid: p.id, type, value, label }; S.plTab = 'songs'; render(); };
  if (tab === 'albums') {
    showGrid(body, tracks, 'artist', false);
    // アルバムをダブルクリック：このプレイリストの中のその曲だけ（ふつうはアルバムの画面へ行くので、上書き）
    const grid = $('.grid', body);
    if (grid) grid.ondblclick = e => {
      const card = e.target.closest('.card');
      if (!card || e.target.closest('.pbtn')) return;
      const a = S.gridAlbums[+card.dataset.i];
      pick('album', a.key, `アルバム：${a.album || '（アルバムなし）'}`);
    };
  } else {
    showGroups(body, tab, tracks, (type, value) => pick(type, value, `${GROUP_NAMES[type] || type}：${groupLabel(type, value)}`));
  }
  $('#viewTitle').textContent = p.rule ? '自動のプレイリスト' : 'プレイリスト';   // 曲のタブと同じ見出しに
}

S.plTab = localStorage.getItem('mp.plTab') || 'songs';

// その場で書き換える（Enter で決定・Esc でやめる。multi は説明：Ctrl+Enter で決定）
function inlineEdit(el, value, save, multi = false) {
  const inp = document.createElement(multi ? 'textarea' : 'input');
  inp.className = 'inline-edit' + (multi ? ' multi' : '');
  inp.value = value;
  if (multi) inp.placeholder = 'どんなときに聴くか、など（Ctrl+Enter で決定、Esc でやめる）';
  const old = el.innerHTML;
  el.innerHTML = '';
  el.append(inp);
  inp.focus(); inp.select();
  let done = false;
  const finish = async ok => {
    if (done) return;
    done = true;
    if (ok) { try { await save(inp.value.trim()); return; } catch (e) { toast(e.message, true); } }
    el.innerHTML = old;
    render();
  };
  inp.onkeydown = e => {
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    else if (e.key === 'Enter' && !e.isComposing && (!multi || e.ctrlKey)) { e.preventDefault(); finish(true); }
  };
  inp.onblur = () => finish(true);
}
async function savePlaylistField(p, what, body) {
  S.pls = (await api(`/api/playlists/${p.id}/${what}`, body)).playlists;
  renderPlNav();
  render();
}
// 「編集」のメニュー（名前・説明・条件・削除）
function plEditMenu(p, x, y) {
  showMenu(x, y, [
    { label: '名前を変える', fn: () => { const t = $('.dhead .t'); if (t) t.dispatchEvent(new MouseEvent('dblclick')); else renamePlaylist(p); } },
    { label: p.note ? '説明を変える' : '説明を書く', fn: () => { const n = $('.dhead .pl-note'); if (n) n.classList.contains('add') ? n.click() : n.dispatchEvent(new MouseEvent('dblclick')); else editPlaylistNote(p); } },
    { sep: true },
    ...(p.rule ? [{ label: '条件を変える…', fn: () => editRule(p) }, { label: 'ふつうのプレイリストとして保存…', fn: () => newPlaylist(plIds(p)) }]
      : [{ label: '条件に合う曲をまとめて追加…', fn: () => editRule(null, null, { addTo: p }) }]),
    { sep: true },
    { label: 'このプレイリストを削除…', fn: () => deletePlaylist(p) },
  ]);
}

// ---------- 右クリックメニュー ----------

let menuFns = [];
function showMenu(x, y, items) {
  const m = $('#menu');
  menuFns = [];
  const build = list => list.map(it => {
    if (it.sep) return '<div class="sep"></div>';
    if (it.sub) return `<div class="mi has-sub${it.disabled ? ' dis' : ''}">${esc(it.label)}<span>▸</span><div class="menu sub">${build(it.sub)}</div></div>`;
    menuFns.push(it.fn);
    return `<div class="mi${it.disabled ? ' dis' : ''}" data-k="${menuFns.length - 1}">${esc(it.label)}</div>`;
  }).join('');
  m.innerHTML = build(items);
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 4) + 'px';
  m.style.top = Math.min(y, innerHeight - r.height - 4) + 'px';
  m.classList.toggle('flip', x + r.width * 2 > innerWidth);
}
function hideMenu() { $('#menu').hidden = true; }
// サブメニューが画面の下（や右）からはみ出すときは、上へずらして収める
$('#menu').addEventListener('mouseover', e => {
  const item = e.target.closest('.has-sub');
  const sub = item && item.querySelector(':scope > .sub');
  if (!sub || sub.dataset.fit === '1') return;
  sub.style.top = '';
  sub.style.display = 'block';   // 測るあいだだけ出す
  const r = sub.getBoundingClientRect();
  sub.style.display = '';
  const over = r.bottom - (innerHeight - 6);
  if (over > 0) sub.style.top = `${-5 - Math.min(over, r.top - 6)}px`;
  sub.dataset.fit = '1';
});
$('#menu').onclick = e => {
  const it = e.target.closest('[data-k]');
  if (!it) return;
  hideMenu();
  menuFns[+it.dataset.k]?.();
};
document.addEventListener('mousedown', e => { if (!e.target.closest('#menu')) hideMenu(); });
window.addEventListener('blur', hideMenu);
document.addEventListener('scroll', hideMenu, true);

function trackMenu(ids, { inPlaylist = false, noTags = false, top = null, editTags = null, info = null } = {}) {
  return [
    ...(top || [
      { label: '再生', fn: () => playQueue(ids, 0) },
      { label: '次に再生', fn: () => addToQueue(ids, true) },
      { label: 'キューに追加', fn: () => addToQueue(ids, false) },
    ]),
    ...(ids.some(id => resumeAt(S.byId.get(id))) ? [
      { label: '最初から再生', fn: () => { clearResume(ids); playQueue(ids, 0); } },
      { label: '続きの位置を消す（次は最初から）', fn: () => clearResume(ids) },
    ] : []),
    ...(ids.length === 1 ? mvMenu(ids[0]) : []),
    { sep: true },
    ...goToMenu(ids),
    { label: 'プレイリストに追加', sub: playlistSubmenu(ids) },
    ...(inPlaylist ? [{ label: 'プレイリストから外す', fn: removeFromPlaylist }] : []),
    ...labelMenu(ids),
    ...filterMenu(ids),
    { sep: true },
    { label: 'ファイルの操作', sub: [
      { label: '基本情報を見る', fn: info || (() => openPanel('tags', false)), disabled: !ids.length },
      ...(noTags ? [] : [{ label: ids.length > 1 ? `タグを編集（${ids.length}曲）` : 'タグを編集', fn: editTags || (() => openPanel('tags')) }]),
      { label: ids.length > 1 ? `ファイルをコピー（${ids.length}曲）` : 'ファイルをコピー', fn: () => copyFiles(ids), disabled: !ids.length },
      { label: ids.length > 1 ? `共有…（${ids.length}曲）` : '共有…', fn: () => shareFiles(ids), disabled: !ids.length || !S.app },
      { label: 'パスをコピー', fn: () => copyPaths(ids), disabled: !ids.length },
      { label: 'ライブラリから非表示', fn: () => hideFromLibrary(ids), disabled: !ids.length },
      { label: ids.length > 1 ? `ファイルをゴミ箱へ（${ids.length}曲）` : 'ファイルをゴミ箱へ', fn: () => trashFromMenu(ids), disabled: !ids.length },
      { label: ids.length > 1 ? `ファイルを完全に消す（${ids.length}曲）` : 'ファイルを完全に消す', fn: () => trashFromMenu(ids, true), disabled: !ids.length },
      { label: ids.length > 1 ? `形式を変換…（${ids.length}曲）` : '形式を変換…（MP3・FLAC など）', fn: () => openConvert(ids), disabled: !ids.length },
      { label: 'エクスプローラーで表示', fn: () => reveal(ids[0]), disabled: !ids.length },
    ] },
    ...(S.view === 'device' ? [{ label: ids.length > 1 ? `この機械から消す（${ids.length}曲）` : 'この機械から消す', fn: () => devRemove(ids), disabled: !ids.length }]
      : DEV.list.length ? [{ label: 'デバイスへ送る', sub: DEV.list.map(d => ({ label: devName(d), fn: () => devSend(d, ids) })) }] : []),
  ];
}

// 1曲のとき：アルバム・アーティストを開く、曲の一覧のその場所へ
async function copyPaths(ids) {
  const paths = ids.map(id => S.byId.get(id)?.path).filter(Boolean);
  if (!paths.length) return;
  try { await navigator.clipboard.writeText(paths.join('\n')); toast(paths.length === 1 ? 'ファイルパスをコピーしました' : `${paths.length}件のファイルパスをコピーしました`); }
  catch { toast('ファイルパスをコピーできませんでした', true); }
}

async function hideFromLibrary(ids) {
  if (!(await ask(`${ids.length}曲をライブラリから非表示にしますか？ファイルは削除されません。`, '非表示にする'))) return;
  try {
    const r = await api('/api/hide', { ids });
    const gone = new Set(r.removed);
    S.allTracks = S.allTracks.filter(t => !gone.has(t.id)); applyKind();
    gone.forEach(id => S.byId.delete(id));
    S.pls = (await api('/api/playlists')).playlists;
    renderPlNav(); render();
    toast(`${r.removed.length}曲をライブラリから非表示にしました`);
  } catch (e) { toast(e.message, true); }
}

async function trashFromMenu(ids, permanent = false) {
  if (!(await ask(permanent ? `${ids.length}曲のファイルを完全に消しますか？（ごみ箱に入れないので、元に戻せません）`
    : `${ids.length}曲のファイルをごみ箱へ移しますか？（ごみ箱から元に戻せます）`, permanent ? '完全に消す' : 'ごみ箱へ移す'))) return;
  await trashTracks(ids, permanent);
}

// ごみ箱がないドライブ（USB メモリ・SD カード・NAS など）のものは消さずに nobin で返ってくる。
// 完全に消してよいか聞いて、よければもう一度 permanent で送り、結果をまとめる
async function trashWithNoBin(url, key, items, permanent = false) {
  const r = await api(url, { [key]: items, permanent });
  r.kept = 0;
  if (r.nobin?.length) {
    if (await ask(`${r.nobin.length}件は、ごみ箱がないドライブ（USB メモリ・SD カード・NAS など）にあります。完全に消しますか？（元に戻せません）`, '完全に消す')) {
      try {
        const r2 = await api(url, { [key]: r.nobin, permanent: true });
        for (const k of ['removed', 'moved', 'errors', 'skipped']) if (r2[k]) r[k] = [...(r[k] || []), ...r2[k]];
        if (r2.problems) r.problems = r2.problems;
        r.nuked = r.nobin.length - (r2.nobin?.length || 0);
      } catch (e) { r.errors = [...(r.errors || []), e.message]; }
    } else r.kept = r.nobin.length;
  }
  r.note = r.kept ? `（${r.kept}件はごみ箱がないドライブなので残しました）` : r.nuked ? `（うち ${r.nuked}件は完全に消しました）` : '';
  return r;
}

function goToMenu(ids) {
  const t = ids.length === 1 && S.byId.get(ids[0]);
  if (!t || t.isVideo) return [];
  const short = x => (x.length > 20 ? x.slice(0, 19) + '…' : x);
  const aa = GROUPERS.artist(t), ta = GROUPERS.tartist(t), al = GROUPERS.alias(t);
  const open = (type, value) => openAndReveal('group', { type, value }, t.id);
  // 曲のアーティストとアルバムアーティストが違うとき（コンピレーション・ゲストの曲など）は両方。名義を登録している人は「名義を開く」も
  const artistItems = ta && normStr(ta) !== normStr(aa)
    ? [{ label: `アーティストを開く（${short(ta)}）`, fn: () => open('tartist', ta) },
       { label: `アルバムアーティストを開く（${short(aa)}）`, fn: () => open('artist', aa), disabled: !aa }]
    : [{ label: 'アーティストを開く', fn: () => open('artist', aa), disabled: !aa }];
  const hasAlias = !!(aliasGroupOf(t.artist) || aliasGroupOf(aArtist(t)));
  return [
    { label: 'アルバムを開く', fn: () => openAndReveal('album', albumKey(t), t.id), disabled: !t.album },
    ...artistItems,
    ...(hasAlias && al ? [{ label: `名義を開く（${short(al)}）`, fn: () => open('alias', al) }] : []),
    { label: '曲の一覧で表示', fn: () => revealInSongs(t.id) },
    { sep: true },
  ];
}
// アルバム・アーティストなどを開いて、その曲（アルバムの並びなら、その曲の入ったアルバム）を選んで見える位置へ
async function openAndReveal(view, arg, id) {
  await navigate(view, arg);
  if (S.mode === 'list') {
    const i = S.visible.indexOf(id);
    if (i < 0) return;
    S.anchor = i;
    await setSel(new Set([id]));
    const body = S.listBody;
    if (body) { body.scrollTop = Math.max(0, i * ROW - body.clientHeight / 3); drawRows(); }
  } else if (S.mode === 'grid') {
    const n = S.gridAlbums.findIndex(a => a.tracks.some(x => x.id === id));
    if (n < 0) return;
    await setSelAlb(new Set([S.gridAlbums[n].key]));
    $(`.grid .card[data-i="${n}"]`)?.scrollIntoView({ block: 'center' });
  }
}
// 曲の一覧（「曲」タブ）を開いて、その曲を選んで見える位置へ
async function revealInSongs(id) {
  if (S.search && !matches(S.byId.get(id))) { $('#search').value = ''; S.search = ''; }   // 絞り込みで隠れていたら外す
  await navigate('songs');
  const i = S.visible.indexOf(id);
  if (i < 0) return;
  S.anchor = i;
  await setSel(new Set([id]));
  const body = S.listBody;
  if (body) { body.scrollTop = Math.max(0, i * ROW - body.clientHeight / 3); drawRows(); }
}

// 右クリックの「この値で絞り込む」（検索欄に「列:値」を足す）
function filterMenu(ids) {
  const t = S.byId.get(ids[0]);
  if (!t) return [];
  const short = s => (s.length > 24 ? s.slice(0, 23) + '…' : s);
  const items = [];
  const add = (label, key, v) => { if (v) items.push({ label: `${label}「${short(String(v))}」`, fn: () => addSearch(`${key}:${qv(v)}`) }); };
  add('アーティスト', 'artist', t.artist);
  if (t.albumartist && t.albumartist !== t.artist) add('アルバムアーティスト', 'albumartist', t.albumartist);
  add('アルバム', 'album', t.album);
  add('ジャンル', 'genre', t.genre);
  add('年', 'year', String(t.year || '').slice(0, 4));
  add('作曲者', 'composer', t.composer);
  // 登録した名義（その人の全部の名義・合作）：タグに名義かユニット名が入っている人
  const fields = [t.artist, t.albumartist, t.composer, t.lyricist].map(normStr).filter(Boolean);
  const people = aliasIndex().norm.filter(({ words }) => fields.some(n => words.some(w => nameIn(n, w))));
  for (const { g } of people.slice(0, 5)) add('名義', '名義', g.display[0] || g.name || g.aliases[0]);
  if (isHiRes(t)) items.push({ label: 'ハイレゾだけ', fn: () => addSearch('hr') });
  items.push({ sep: true }, { label: '検索の書き方…', fn: showSearchHelp });
  // ネットで探す（ブラウザで開く。曲名・アーティスト名をそのサイトへ送る）
  const words = [tTitle(t), tArtist(t)].filter(Boolean).join(' ');
  const web = (site, q) => () => api('/api/search-web', { site, q }).catch(e => toast(e.message, true));
  const webItems = [
    { label: 'YouTube で探す', fn: web('youtube', words) },
    { label: 'ニコニコ動画で探す', fn: web('niconico', words) },
    { label: 'ニコニコ静画で探す（イラスト）', fn: web('seiga', [tArtist(t), t.album || tTitle(t)].filter(Boolean).join(' ')) },
    { label: 'Google で探す', fn: web('google', [words, t.album].filter(Boolean).join(' ')) },
    { label: 'ジャケットを Google 画像で探す', fn: web('googleimg', [t.album || tTitle(t), aArtist(t)].filter(Boolean).join(' ')) },
    { label: 'ジャケットを Amazon で探す', fn: web('amazon', [t.album || tTitle(t), aArtist(t)].filter(Boolean).join(' ')) }];
  if (S.search) items.push({ label: '絞り込みを消す', fn: () => { $('#search').value = ''; $('#search').dispatchEvent(new Event('input')); } });
  return [{ label: 'この値で絞り込む', sub: items }, { label: 'ネットで探す', sub: webItems }];
}
function showSearchHelp() { $('#searchHelp').showModal(); }
$('#btnSearchHelp').onclick = e => { e.preventDefault(); showSearchHelp(); };

// ---------- 設定の「AI 連携」：対応 AI へ MCP を登録 ----------
async function renderMcpRows(st = null) {
  const box = $('#mcpRows');
  if (!st) {
    box.innerHTML = '<div class="muted">調べています…</div>';
    try { st = await api('/api/mcp/status'); } catch (e) { box.innerHTML = `<div class="err-text">${esc(e.message)}</div>`; return; }
  }
  const row = (id, name, s, missing, installUrl, installLabel = 'インストール案内') => `<div class="mcp-row">
    <div class="mcp-name"><b>${name}</b><br><span class="muted">${!s.found ? `${missing} <a href="${installUrl}" target="_blank" rel="noopener noreferrer">${installLabel}</a>` : s.registered ? '✓ 登録済み' : 'まだ登録していません'}</span></div>
    ${s.found ? (s.registered
      ? `<button data-mcp="${id}" data-on="1" class="ghost" title="登録し直す（場所が変わったときなど）">登録し直す</button><button data-mcp="${id}" data-on="0" class="ghost">外す</button>`
      : `<button data-mcp="${id}" data-on="1" class="primary">登録する</button>`) : ''}</div>`;
  box.innerHTML = row('desktop', 'Claude Desktop', st.desktop, '見つかりません。', 'https://claude.com/download', 'Claude Desktop をダウンロード')
    + row('code', 'Claude Code', st.code, 'claude コマンドが見つかりません。', 'https://code.claude.com/docs/en/setup', 'Claude Code の導入案内')
    + `<div class="mcp-row"><div class="mcp-name"><b>Google Antigravity CLI</b><br><span class="muted">${!st.antigravity.found ? `${st.antigravity.app_found ? 'デスクトップアプリはありますが、agy CLI は未検出です。' : 'agy CLI が見つかりません。'} <a href="https://antigravity.google/docs/getting-started?tab=cli" target="_blank" rel="noopener noreferrer">Antigravity CLI の導入案内</a>` : st.antigravity.registered ? '✓ 登録済み' : '接続設定を作成できます'}</span></div>
      <button class="${st.antigravity.registered ? 'ghost' : 'primary'}" data-mcp="antigravity" data-on="${st.antigravity.registered ? '0' : '1'}">${st.antigravity.registered ? '外す' : '登録する'}</button></div>`
    + `<details class="mcp-manual"><summary>ほかの AI に手で登録するとき</summary><code>${esc(JSON.stringify({ mcpServers: { kanade: st.command } }, null, 2))}</code></details>`;
  box.onclick = async e => {
    const b = e.target.closest('[data-mcp]');
    if (!b) return;
    const on = b.dataset.on === '1';
    const name = { desktop: 'Claude Desktop', code: 'Claude Code', antigravity: 'Google Antigravity CLI' }[b.dataset.mcp];
    if (!on && !(await ask(`${name} から外しますか？`, '外す'))) return;
    b.disabled = true; b.textContent = on ? '登録しています…' : '外しています…';
    try {
      const r = await api('/api/mcp/register', { target: b.dataset.mcp, on });
      toast(on ? `登録しました。${name} を終了して開き直すと使えます` : '外しました');
      renderMcpRows(r);
    } catch (err) { toast(err.message, true); renderMcpRows(); }
  };
}

// ---------- 管理フォルダ・ドロップで取り込み ----------
// 'kind:asmr' のような種類の取り込み先は kind_dirs で送る
const managedBody = (k, path) => k.startsWith('kind:') ? { kind_dirs: { [k.slice(5)]: path } } : { [k]: path };
async function renderManaged(c = null) {
  const box = $('#managedBox');
  if (!c) { try { c = await api('/api/managed'); } catch (e) { box.innerHTML = `<div class="err-text">${esc(e.message)}</div>`; return; } }
  const row = (key, label, val, missing, clearTitle) => `
    <div class="managed-label">${label}</div>
    <div class="managed-path">${val
      ? `<span class="main-col">${esc(val)}${missing ? ' <span class="err-text">（見つかりません）</span>' : ''}</span><button class="ghost small" data-m="clear" data-k="${key}" title="${clearTitle}">✕</button>`
      : '<span class="muted">まだ決まっていません</span>'}
      <button class="small" data-m="pick" data-k="${key}">${val ? '変える…' : '選ぶ…'}</button></div>`;
  const PATS = [['artist_title', 'アーティスト \\ 曲名'], ['artist_dash_title', 'アーティスト - 曲名'], ['title', '曲名'], ['keep', '元の名前のまま']];
  box.innerHTML = `
    <div class="managed-sec">
      ${row('dir', '曲', c.dir, c.missing, '取り込み先をやめる（曲はそのまま）')}
      <div class="muted small managed-sub">並べ方：<code>${esc(c.pattern.replaceAll('/', '\\'))}</code> <button class="ghost small" data-go-rename title="「整理」→「ファイル名の整理」を開く">並べ方を変える…</button></div>
      <label class="check managed-sub"><input type="checkbox" data-m="auto" ${c.auto ? 'checked' : ''} ${c.dir ? '' : 'disabled'}>
        タグを直したら、<b>ファイル名とフォルダもタグに合わせて付け直す</b></label>
    </div>
    <div class="managed-sec">
      ${row('video_dir', 'ミュージックビデオ', c.video_dir, c.missing_video, '取り込み先をやめる（動画はそのまま）')}
      <div class="row managed-sub" style="gap:8px"><span class="muted small">並べ方：</span><select data-m="vpat">${PATS.map(([k, l]) =>
        `<option value="${k}"${k === c.video_pattern ? ' selected' : ''}>${l}</option>`).join('')}</select><span class="muted small">（取り込むときも。タグの曲名がない動画は元の名前のまま）</span> <button class="ghost small" data-go-rename="mv" title="「整理」→「ファイル名の整理」の「ミュージックビデオ」を開く">今ある MV を並べ直す…</button></div>
      <label class="check managed-sub"><input type="checkbox" data-m="vauto" ${c.video_auto ? 'checked' : ''} ${c.video_dir ? '' : 'disabled'}>
        タグを直したら、<b>ファイル名とフォルダもタグに合わせて付け直す</b></label>
    </div>
    <div class="managed-sec">
      <div class="managed-label">ポッドキャスト・ASMR・ドラマCD など</div>
      <p class="muted small managed-sub">種類ごとに取り込み先を分けられます。取り込むときに種類を選ぶと、そのフォルダへ<b>落としたフォルダの形のまま</b>コピーします（タグから名前を付け直しません）。選んだフォルダの曲は、その種類として左のメニューで分けて見られます。</p>
      ${Object.keys(S.kindNames).filter(k => k !== 'music').map(k => row('kind:' + k, kindName(k), c.kind_dirs?.[k], (c.missing_kinds || []).includes(k), '取り込み先をやめる（中のファイルはそのまま）')).join('')}
    </div>
    <p class="muted">「付け直す」をオンにすると、タグを直したときにファイルが自動で動きます（管理フォルダの外には触りません）。
      曲で動かしたものは「整理」→「ファイル名の整理」の「元に戻す」で戻せます（その前に手で整理していたときは、そちらの記録を残します）。</p>`;
  const send = async body => {
    try {
      const r = await api('/api/managed', body);
      if (body.kind_dirs) {   // 種類のフォルダを変えた：曲の種類が変わる
        const s = await api('/api/settings'); SET.folders = s.folders; SET.kinds = s.folder_kinds || {}; $$('.folder-box[data-list]').forEach(renderFolderBox);
        if (!r.added) await loadTracks();
      }
      if (r.added) {
        toast('取り込み先を「読み込むフォルダ」にも足しました');
        const s = await api('/api/settings'); SET.folders = s.folders; $$('.folder-box[data-list]').forEach(renderFolderBox);
        S.wasScanning = true; setTimeout(pollStatus, 500);
      }
      renderManaged(r);
    } catch (e) { toast(e.message, true); renderManaged(); }
  };
  box.onclick = async e => {
    const b = e.target.closest('[data-m]');
    if (!b || b.type === 'checkbox') return;
    if (b.dataset.m === 'pick') {
      const r = await api('/api/pick-folder', {}).catch(err => { toast(err.message, true); return {}; });
      if (r.path) send(managedBody(b.dataset.k, r.path));
    }
    if (b.dataset.m === 'clear' && await ask('この取り込み先をやめますか？\n（中のファイルはそのまま残り、一覧にも出ます）', 'やめる')) send(b.dataset.k === 'dir' ? { dir: '', auto: false } : managedBody(b.dataset.k, ''));
  };
  box.onchange = async e => {
    if (e.target.dataset.m === 'vpat') { send({ video_pattern: e.target.value }); return; }
    if (e.target.dataset.m === 'vauto') {
      if (e.target.checked && !(await ask('MV のタグを直したときに、MV の管理フォルダの中の動画のファイル名とフォルダを自動で付け直します。よろしいですか？', 'オンにする'))) { e.target.checked = false; return; }
      send({ video_auto: e.target.checked }); return;
    }
    if (e.target.dataset.m !== 'auto') return;
    if (e.target.checked && !(await ask('タグを直したときに、管理フォルダの中の曲のファイル名とフォルダを自動で付け直します。よろしいですか？', 'オンにする'))) { e.target.checked = false; return; }
    send({ auto: e.target.checked });
  };
}

// エクスプローラーからのドロップ：画面では場所が分からないので、アプリ（app.py）が受け取って 'drop' で知らせてくる
function hasFiles(e) { return !S.drag && [...(e.dataTransfer?.types || [])].includes('Files'); }
let dropHide = null;
document.addEventListener('dragover', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();   // 落とせるように（落とさないとブラウザがファイルを開いてしまう）
  if (e.target.closest?.('[data-cv]')) return;   // ジャケットの欄は画像を受ける
  e.dataTransfer.dropEffect = 'copy';
  $('#dropHint').hidden = false;
  clearTimeout(dropHide); dropHide = setTimeout(() => { $('#dropHint').hidden = true; }, 300);
});
document.addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  $('#dropHint').hidden = true;
  if (!S.app) toast('取り込みは、アプリのウィンドウで開いているときだけ使えます', true);
});

let IMP = null;
async function openImport(paths, kind = null) {
  if (!paths?.length) return;
  const dlg = $('#importDlg'), body = $('#importBody'), go = $('#importGo');
  // 種類：はじめは見ている種類（ASMR を見ながら落としたら ASMR の取り込み先へ）
  IMP = { paths, kind: kind || S.kind || 'music' };
  body.innerHTML = '<div class="muted">調べています…</div>';
  go.disabled = true; go.textContent = '取り込む';
  if (!dlg.open) dlg.showModal();
  let p;
  try { p = await api('/api/import/preview', { paths, kind: IMP.kind }); } catch (e) { body.innerHTML = `<div class="err-text">${esc(e.message)}</div>`; return; }
  const keep = !!p.keep, kname = kindName(IMP.kind);
  const rel = it => { const base = it.video ? p.video_dest : p.dest; return (it.video ? '🎬 ' : '') + it.to.slice(base.length).replace(/^[\\/]/, ''); };
  const lack = p.bytes > p.free;
  const need = (k, what, n) => `<div class="import-need"><span>${what} <b>${n}</b>件の取り込み先が決まっていません。</span><button class="primary small" data-need="${k}">取り込み先を選ぶ…</button></div>`;
  body.innerHTML = `
    <div class="row import-kind"><span class="muted small">種類：</span><select id="importKind">${Object.entries(S.kindNames).map(([k, n]) => `<option value="${k}"${k === IMP.kind ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>
      <span class="muted small">${keep ? '落としたフォルダの形のままコピーします' : 'タグから名前を付けて並べます'}</span></div>
    ${p.no_dest ? need(keep ? 'kind:' + IMP.kind : 'dir', keep ? kname : '曲', p.no_dest) : ''}${p.no_video_dest ? need('video_dir', 'ミュージックビデオ', p.no_video_dest) : ''}
    ${p.count + p.videos ? `<p class="import-sum">${p.count ? `${keep ? kname + 'の ' : ''}<b>${p.count}曲</b>を <code>${esc(p.dest)}</code> へ` : ''}${p.count && p.videos ? '、' : ''}${p.videos ? `ミュージックビデオ <b>${p.videos}本</b>を <code>${esc(p.video_dest)}</code> へ` : ''}コピーします（${fmtSize(p.bytes)}）。元のファイルはそのままです。</p>` : ''}
    ${lack ? `<p class="err-text">取り込み先の空きが足りません（空き ${fmtSize(p.free)}）</p>` : ''}
    ${p.found === 0 ? '<p class="muted">落としたものの中に、曲のファイルが見つかりませんでした。</p>' : ''}
    ${p.items.length ? `<div class="import-list">${p.items.map(it => `<div class="import-row" title="${esc(it.from)}">
      <span class="main-col">${esc(it.title || it.from.split('\\').pop())}<small>${esc([it.artist, it.album].filter(Boolean).join(' — '))}</small></span>
      <span class="to">${esc(rel(it))}</span></div>`).join('')}${p.count + p.videos > p.items.length ? `<div class="muted">ほか ${p.count + p.videos - p.items.length}件</div>` : ''}</div>` : ''}
    ${p.images.length ? `<p class="muted">フォルダのジャケット画像 ${p.images.length}枚も一緒にコピーします。</p>` : ''}
    ${p.skipped_count ? `<details><summary>取り込まないもの ${p.skipped_count}件</summary>${p.skipped.map(s => `<div class="import-row"><span class="main-col">${esc(s.from)}</span><span class="to muted">${esc(s.reason)}</span></div>`).join('')}</details>` : ''}
    ${p.errors.length ? `<details open><summary class="err-text">読めなかったもの ${p.errors.length}件</summary>${p.errors.map(s => `<div class="import-row"><span class="main-col">${esc(s.from)}</span><span class="to err-text">${esc(s.error)}</span></div>`).join('')}</details>` : ''}
    ${p.count && !keep ? `<p class="muted small">曲の並べ方：<code>${esc(p.pattern.replaceAll('/', '\\'))}</code> <button class="ghost small" data-go-rename title="取り込みをやめて「整理」→「ファイル名の整理」を開く">並べ方を変える…</button>　ミュージックビデオは元の名前のまま。</p>` : ''}`;
  go.disabled = !(p.count + p.videos) || lack;
  $('#importKind').onchange = e => openImport(paths, e.target.value);
  body.onclick = async e => {
    const b = e.target.closest('[data-need]');
    if (!b) return;
    const r = await api('/api/pick-folder', {}).catch(err => { toast(err.message, true); return {}; });
    if (!r.path) return;
    try {
      const m = await api('/api/managed', managedBody(b.dataset.need, r.path));
      if (m.added) toast('取り込み先を「読み込むフォルダ」にも足しました');
      openImport(paths, IMP.kind);   // 選び直したので計画を作り直す
    } catch (err) { toast(err.message, true); }
  };
}
$('#importCancel').onclick = () => $('#importDlg').close();
$('#importGo').onclick = async () => {
  const go = $('#importGo');
  go.disabled = true; go.textContent = '始めています…';
  try {
    await api('/api/import/start', { paths: IMP.paths, kind: IMP.kind });
    $('#importDlg').close();
    watchJob();
  } catch (e) { toast(e.message, true); go.disabled = false; go.textContent = '取り込む'; }
};

// 相手の AI に貼るプロンプト。トークンは入れない（チャットに残るため。相手の AI の設定画面の欄へ自分で入れる）
function mcpHttpPrompt(st) {
  const local = st.host === '127.0.0.1', auth = st.auth, tok = '<トークン>';
  return `音楽プレイヤーの MCP サーバーにつないで、使えるようにしてください。

■ つなぎ先
- 方式: MCP の Streamable HTTP（JSON-RPC 2.0 を POST、返事はいつも JSON。SSE の GET はなし）
- URL: ${st.url}
${auth ? `- 認証: HTTP ヘッダー「Authorization: Bearer ${tok}」を毎回付ける。トークンはこのチャットには書きません。設定画面のトークン・シークレットの欄に私が自分で入れるので、入れる場所を教えてください` : '- 認証: なし'}
${local ? `- この URL は同じ PC の中からしかつながりません。${auth ? 'Tailscale Serve などの https の中継を使うときは、URL をその https の URL（最後は /mcp）に読み替えてください' : ''}`
    : '- この URL は Tailscale の中だけで届きます。こちらの PC とあなたの動いている PC が、同じ Tailscale のネットワークにつながっている必要があります'}

■ やってほしいこと
1. あなたの MCP（リモート MCP・カスタムコネクタ）の設定に、名前「kanade」で上のつなぎ先を登録してください。
   自分で設定を変えられない場合は、私がどこに何を入れればよいかを、画面の場所つきで短く教えてください。
   設定ファイルに書く形式なら、たとえば次のとおりです（キーの名前はクライアントに合わせてください）:
   {"mcpServers": {"kanade": {"type": "http", "url": "${st.url}"${auth ? `, "headers": {"Authorization": "Bearer ${tok}"}` : ''}}}}
2. つながったら tools/list で道具の一覧を確かめ、now_playing を呼んで結果を見せてください。
3. つながらないときは、次の順に確かめて、どれでつまずいたか教えてください:
   - ${local ? 'あなたがこの PC の中で動いているか（https の中継を使うときは、その URL に届くか）' : 'Tailscale がつながっているか（相手の 100.x.x.x に届くか）'}
   - URL の最後が /mcp になっているか
   - 401 のときはトークンの写し間違い、接続できないときはプレイヤーのアプリが開いているか・設定の「始める」が押されているか

■ 使うときの決まり
- タグは直接書き換えられません。propose_tag_changes で「変更案」を出すと、私がアプリの画面で見て承認したものだけ保存されます。変える前に get_tracks で今の値を確かめ、自信のない値は入れないでください。
- アーティスト名義（同じ人の別名義）は、list_artist_aliases で今の登録とまだ入っていない名前を見て、propose_artist_aliases で案を出せます。これも私が承認したものだけ登録されます。
- ファイルの削除・移動・整理はできませんし、しないでください。
- 再生（player・play_tracks）は、私が頼んだときだけ使ってください。${auth ? '\n- トークンは、ほかの場所に書き写したり、人に見せたりしないでください。' : ''}`;
}

// 別の PC の AI から使う HTTP の入口（mcp_server.py --http をアプリが動かす）
async function renderMcpHttp(st = null) {
  const box = $('#mcpHttp');
  if (!st) {
    try { st = await api('/api/mcp/http'); } catch (e) { box.innerHTML = `<div class="err-text">${esc(e.message)}</div>`; return; }
  }
  const ts = st.addresses.filter(a => a.host !== '127.0.0.1');
  const state = st.running ? '<span class="ok-text">● 待っています</span>'
    : st.on && st.error ? `<span class="err-text">${esc(st.error)}</span>` : '<span class="muted">止まっています</span>';
  const sample = { mcpServers: { kanade: { type: 'http', url: st.url, ...(st.auth ? { headers: { Authorization: `Bearer ${st.token}` } } : {}) } } };
  box.innerHTML = `
    <div class="mcp-row">
      <div class="mcp-name"><b>HTTP の入口</b><br>${state}</div>
      <button class="${st.on ? 'ghost' : 'primary'}" data-h="toggle">${st.on ? '止める' : '始める'}</button>
    </div>
    <div class="mcp-steps">
      <div class="mcp-step"><span class="mcp-num">1</span><div>
        <b>どこから使えるようにするか</b>
        <div class="row" style="margin:6px 0 0"><select data-h="host">${st.addresses.map(a =>
          `<option value="${esc(a.host)}"${a.host === st.host ? ' selected' : ''}>${esc(a.label)}</option>`).join('')}</select>
          <label class="muted">ポート <input data-h="port" type="number" min="1024" max="65535" value="${st.port}" style="width:80px"></label></div>
        ${ts.length ? '' : '<div class="muted small">Tailscale の IP が見つかりません。Tailscale を入れてログインし、つながってから開き直してください。</div>'}
        ${st.host === '127.0.0.1' ? `<div class="muted small">「この PC だけ」では、ほかの PC からは直接つながりません。</div>
        <label class="check" style="margin-top:6px"><input type="checkbox" data-h="reqtok"${st.require_token ? ' checked' : ''}> このPCだけでもトークンを付ける</label>
        <div class="muted small">Tailscale Serve など、https の中継から使うとき用です。中継から来た接続も、この PC の中からに見えるためです。</div>` : ''}
      </div></div>
      <div class="mcp-step"><span class="mcp-num">2</span><div>
        <b>相手の AI に入れる URL</b>
        <div class="mcp-copy"><code>${esc(st.url)}</code><button class="ghost small" data-copy="${esc(st.url)}">コピー</button></div>
      </div></div>
      <div class="mcp-step"><span class="mcp-num">3</span><div>
        <b>トークン（合言葉）</b>
        ${st.auth ? `<div class="muted small">相手の AI の設定でヘッダーに <code>Authorization: Bearer &lt;トークン&gt;</code> として入れます。ほかの人に見せないでください。</div>
        <div class="mcp-copy"><code data-h="tok">${'•'.repeat(24)}</code><button class="ghost small" data-h="show">表示</button><button class="ghost small" data-copy="${esc(st.token)}">コピー</button><button class="ghost small" data-h="renew" title="前のトークンは使えなくなります">作り直す</button></div>`
          : '<div class="muted small">この PC だけのときは要りません。Tailscale を選ぶか、「このPCだけでもトークンを付ける」をオンにすると付きます。</div>'}
      </div></div>
    </div>
    <div class="mcp-step"><span class="mcp-num">4</span><div>
      <b>相手の AI にまかせる</b>
      <div class="muted small">下のプロンプトを、つなぎたい AI（Muse など）にそのまま貼ると、設定のしかたを案内したり、自分で設定したりしてくれます。${st.auth ? 'トークンは入っていません。チャットには貼らず、相手の AI の設定画面の欄に、3 のコピーから入れてください。' : ''}</div>
      <div class="mcp-copy"><button class="primary small" data-copy="${esc(mcpHttpPrompt(st))}">プロンプトをコピー</button>
        <details class="mcp-manual" style="flex:1"><summary>中身を見る</summary><code style="white-space:pre-wrap">${esc(mcpHttpPrompt(st))}</code></details></div>
    </div></div>
    <details class="mcp-manual"><summary>設定の書き方の例（JSON）</summary><code>${esc(JSON.stringify(sample, null, 2))}</code>
      <div class="muted small" style="margin-top:6px">書き方は AI によって少し違います。「Streamable HTTP」「リモート MCP」などの欄に URL とヘッダーを入れてください。
      Windows のファイアウォールの確認が出たら「プライベート ネットワーク」だけ許可してください。このアプリを開いているあいだだけ使えます。</div></details>
    <details class="mcp-chatgpt">
      <summary>ChatGPT から使う</summary>
      <div class="mcp-chatgpt-body">
      <p class="muted small">ChatGPT はこの PC の localhost に直接つなげないため、OpenAI の Secure MCP Tunnel を使います。トンネルの設定と起動は別途必要です。</p>
      <ol class="muted small">
        <li>上の接続先を「この PC だけ」にして「始める」を押します。MCP の接続先は <code>${esc(st.url)}</code> です。</li>
        <li><a href="https://developers.openai.com/api/docs/guides/secure-mcp-tunnels" target="_blank" rel="noopener">OpenAI Secure MCP Tunnel の公式手順</a>に沿って、OpenAI Platform でトンネルを作り、この PC で tunnel-client を起動します。接続先には上の localhost URL を指定します。</li>
        <li>ChatGPT の Plugins で「Add custom MCP server」を選び、Connection を「Tunnel」にして、そのトンネルを選択します。接続後、道具一覧に <code>propose_tag_changes</code> が出ることを確認してください。</li>
        <li>チャットで Kanade のアプリを選び、タグの変更案を頼みます。案はこのアプリの「AI の変更案」に届き、承認したものだけ保存されます。</li>
      </ol>
      <p class="muted small">ChatGPT の書き込み可能なカスタム MCP は Business／Enterprise／Edu 向けです。Pro は読み取りのみのため、変更案の送信には使えません。</p>
      </div>
    </details>`;
  const send = async (body, msg) => {
    box.querySelectorAll('button,select,input').forEach(x => x.disabled = true);
    try {
      const r = await api('/api/mcp/http', body);
      renderMcpHttp(r);
      if (r.on && r.error) toast(r.error, true); else if (msg) toast(msg);
    } catch (err) { toast(err.message, true); renderMcpHttp(); }
  };
  box.onclick = async e => {
    const c = e.target.closest('[data-copy]');
    if (c) { navigator.clipboard.writeText(c.dataset.copy).then(() => toast('コピーしました')); return; }
    const b = e.target.closest('[data-h]');
    if (!b) return;
    if (b.dataset.h === 'toggle') send({ on: !st.on }, st.on ? '止めました' : null);
    if (b.dataset.h === 'show') { const t = box.querySelector('[data-h="tok"]'); const shown = b.textContent === '隠す'; t.textContent = shown ? '•'.repeat(24) : st.token; b.textContent = shown ? '表示' : '隠す'; }
    if (b.dataset.h === 'renew' && await ask('トークンを作り直しますか？\n相手の AI の設定も新しいトークンに直す必要があります。', '作り直す')) send({ new_token: true }, '作り直しました。相手の AI の設定も直してください');
  };
  box.onchange = e => {
    if (e.target.dataset.h === 'host') send({ host: e.target.value });
    if (e.target.dataset.h === 'reqtok') send({ require_token: e.target.checked }, e.target.checked ? 'トークンを付けました。相手の AI の設定にも入れてください' : 'トークンを外しました');
    if (e.target.dataset.h === 'port') send({ port: +e.target.value });
  };
}

// ---------- AI からのタグの変更案（MCP） ----------
// 届いた案は承認するまでファイルを書き換えない。曲ごとにチェックして保存・却下

const AI_FIELD_LABEL = { title: '曲名', artist: 'アーティスト', album: 'アルバム', albumartist: 'アルバムアーティスト', track: 'トラック',
  tracktotal: 'トラック数', disc: 'ディスク', disctotal: 'ディスク数', year: '年', genre: 'ジャンル', composer: '作曲者', lyricist: '作詞者',
  comment: 'コメント', grouping: 'グループ', bpm: 'BPM', copyright: '著作権', publisher: 'レーベル', originalartist: 'オリジナルアーティスト',
  titlesort: '曲名の読み', artistsort: 'アーティストの読み', albumsort: 'アルバムの読み', albumartistsort: 'アルバムアーティストの読み', lyrics: '歌詞' };
S.aiProps = [];
async function loadAiProposals() {
  try { S.aiProps = (await api('/api/ai/proposals')).proposals; } catch { return; }
  const pending = S.aiProps.filter(p => p.status === 'pending');
  // 右上の「AI」：変更案が1つでもあるか、AI につないでいるときは出す（つないだのに入口が見つからない、とならないように）
  $('#btnAi').hidden = true;   // 入口は設定の「AI 連携」（ユーザーと決めた）。届いたときはお知らせ
  $('#aiCount').textContent = pending.length ? sum(pending, p => p.changes.length) : '';
  $('#aiCount2').textContent = $('#aiCount').textContent;
  $('#aiTabCnt').textContent = $('#aiCount').textContent;
  $('#aiSideCnt').textContent = $('#aiCount').textContent;
  updateOrgBadge();
  if ($('#aiDlg').open || $('#orgAiList')) renderAiList();
}
function aiPendingCount() { return sum((S.aiProps || []).filter(p => p.status === 'pending'), p => p.changes.length); }
// 整理の「AI の変更案」：ダイアログと同じ一覧をここにも出す
function orgAi(body) {
  S.mode = 'org';
  body.innerHTML = `<div class="org-pad"><p class="org-lead">AI（Claude など）が MCP から送ってきたタグの変更案と名義の案です。チェックしたものだけ、タグはファイルに保存し、名義は今の登録に足します（緑の名前が新しく入るもの）。AI につなぐのは設定の「AI 連携」から。</p>
    <div class="org-actions"><label class="check"><input type="checkbox" id="orgAiDone" ${S.aiShowDone ? 'checked' : ''}> 済んだものも見る</label></div>
    <div id="orgAiList" class="ai-list"></div></div>`;
  $('#orgAiDone').onchange = e => { S.aiShowDone = e.target.checked; $('#aiShowDone').checked = S.aiShowDone; renderAiList(); };
  $('#orgAiList').onchange = aiOnChange;
  $('#orgAiList').onclick = aiOnClick;
  renderAiList();
}
function renderAiList() {
  const showDone = !!S.aiShowDone;
  const list = S.aiProps.filter(p => showDone || p.status === 'pending');
  const short = v => (v.length > 120 ? v.slice(0, 120) + '…' : v);
  const ST = { pending: '確認待ち', applied: '保存済み', partial: '一部を保存', rejected: '却下' };
  const chips = (arr, cls) => (arr || []).map(n => `<span class="${cls}">${esc(n)}</span>`).join(' ');
  const aliasRow = (p, c) => { const g = c.group, cur = c.current;
    const isNew = n => !cur || ![cur.name, ...cur.display, ...cur.aliases, ...cur.units].some(x => x && x.toLowerCase() === n.toLowerCase());
    const mark = (arr, cls) => (arr || []).map(n => `<span class="${cls}${isNew(n) ? ' add' : ''}">${esc(n)}</span>`).join(' ');
    return `<tr class="${p.applied_ids?.includes(c.id) ? 'done' : ''}">
      <td class="ck">${p.status === 'pending' ? `<input type="checkbox" data-id="${c.id}" checked>` : ''}</td>
      <td class="tt"><b>${esc(g.display[0] || g.name || g.aliases[0] || '')}</b><br><span class="muted">${cur ? `今のまとまり「${esc(cur.display[0] || cur.name || cur.aliases[0])}」に足す` : '新しく登録'}</span></td>
      <td>${g.display.length ? `<div class="ai-d"><span class="k">代表名</span>${mark(g.display, 'disp')}</div>` : ''}${g.name ? `<div class="ai-d"><span class="k">名前</span>${mark([g.name], 'al')}</div>` : ''}
        ${g.aliases.length ? `<div class="ai-d"><span class="k">名義</span>${mark(g.aliases, 'al')}</div>` : ''}${g.units.length ? `<div class="ai-d"><span class="k">参加</span>${mark(g.units, 'al unit')}</div>` : ''}
        ${cur ? `<div class="ai-d muted small">今：${chips([...cur.display, cur.name, ...cur.aliases].filter(Boolean), 'al')}</div>` : ''}</td></tr>`; };
  const html = list.length ? list.map(p => `<div class="ai-prop" data-p="${p.id}">
    <div class="ai-head"><b>#${p.id}</b><span class="muted">${fmtDate(p.at, true)} · ${p.kind === 'aliases' ? `名義 ${p.changes.length}件` : `${p.changes.length}曲`} · ${ST[p.status] || p.status}</span>
      ${p.status === 'pending' ? `<span style="flex:1"></span><label class="check"><input type="checkbox" data-all checked> 全部</label>` : ''}</div>
    ${p.note ? `<div class="ai-note">${esc(p.note)}</div>` : ''}
    <table class="ai-tbl">${p.kind === 'aliases' ? p.changes.map(c => aliasRow(p, c)).join('') : p.changes.map(c => `<tr class="${p.applied_ids?.includes(c.id) ? 'done' : ''}">
      <td class="ck">${p.status === 'pending' ? `<input type="checkbox" data-id="${c.id}" checked>` : ''}</td>
      <td class="tt"><b>${esc(c.title || '')}</b><br><span class="muted">${esc([c.artist, c.album].filter(Boolean).join(' — '))}</span></td>
      <td>${Object.entries(c.diff).map(([k, d]) => `<div class="ai-d"><span class="k">${esc(AI_FIELD_LABEL[k] || k)}</span>
        ${d.from ? `<span class="from">${esc(short(d.from))}</span>` : '<i>（空）</i>'} → ${d.to ? `<span class="to">${esc(short(d.to))}</span>` : '<i>（消す）</i>'}</div>`).join('')}</td></tr>`).join('')}</table>
    ${p.status === 'pending' ? `<div class="row end"><button class="ghost" data-act="reject">却下</button><button class="primary" data-act="apply">${p.kind === 'aliases' ? 'チェックした名義を登録' : 'チェックした曲を保存'}</button></div>` : ''}
  </div>`).join('') : `<div class="empty-msg">${showDone ? 'まだ変更案はありません。' : '確認待ちの変更案はありません。'}</div>`;
  for (const el of [$('#aiList'), $('#orgAiList')]) if (el) el.innerHTML = html;   // ダイアログと整理の両方へ
}
$('#btnAi').onclick = async () => { $('#aiDlg').showModal(); await loadAiProposals(); renderAiList(); };
$('#btnAiOpen').onclick = () => { $('#btnAi').onclick(); };
$('#aiClose').onclick = () => { $('#aiDlg').close(); loadAiProposals(); };
$('#aiShowDone').onchange = e => { S.aiShowDone = e.target.checked; renderAiList(); };
const aiOnChange = e => {
  const all = e.target.closest('[data-all]');
  if (all) e.target.closest('.ai-prop').querySelectorAll('[data-id]').forEach(c => { c.checked = all.checked; });
};
$('#aiList').onchange = aiOnChange;
const aiOnClick = async e => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const box = b.closest('.ai-prop'), pid = +box.dataset.p;
  const p = S.aiProps.find(x => x.id === pid);
  if (b.dataset.act === 'reject') {
    await api(`/api/ai/proposals/${pid}/resolve`, { status: 'rejected' });
    toast(p?.kind === 'aliases' ? '名義の案を却下しました（登録はそのままです）' : '変更案を却下しました（ファイルはそのままです）');
    return loadAiProposals();
  }
  if (p?.kind === 'aliases') {
    const ids = [...box.querySelectorAll('[data-id]:checked')].map(c => +c.dataset.id);
    if (!ids.length) { toast('登録する名義にチェックを入れてください', true); return; }
    const sel = p.changes.filter(c => ids.includes(c.id));
    if (await saveAliases(mergeAliasGroups(sel.map(c => c.group), false).groups)) {
      await api(`/api/ai/proposals/${pid}/resolve`, { status: ids.length === p.changes.length ? 'applied' : 'partial', applied_ids: ids });
      toast(`${ids.length}件の名義を登録しました`);
    }
    return loadAiProposals();
  }
  const ids = [...box.querySelectorAll('[data-id]:checked')].map(c => +c.dataset.id).filter(id => S.byId.has(id));
  if (!ids.length) { toast('保存する曲にチェックを入れてください', true); return; }
  b.disabled = true; b.textContent = '保存しています…';
  const changed = new Map(), errors = [];
  try {
    await withAudioReleased(ids, async () => {
      for (const c of p.changes.filter(c => ids.includes(c.id))) {
        const fields = Object.fromEntries(Object.entries(c.diff).map(([k, d]) => [k, d.to]));
        const r = await api('/api/tags', { ids: [c.id], fields });
        r.tracks.forEach(t => changed.set(t.id, t));
        errors.push(...r.errors);
      }
      replaceTracks([...changed.values()]);
    });
    await api(`/api/ai/proposals/${pid}/resolve`, { status: ids.length === p.changes.length && !errors.length ? 'applied' : 'partial', applied_ids: [...changed.keys()] });
    toast(errors.length ? '保存できなかったものがあります:\n' + errors.join('\n') : `${changed.size}曲のタグを保存しました`, !!errors.length);
    render();
    if (S.panel === 'tags') renderPanel();
  } catch (err) { toast('保存できませんでした: ' + err.message, true); }
  loadAiProposals();
};
$('#aiList').onclick = aiOnClick;
loadAiProposals();

// ---------- 形式の変換（右クリックの「形式を変換…」） ----------

async function openConvert(ids) {
  ids = ids.filter(id => S.byId.has(id));
  if (!ids.length) return;
  const d = $('#convDlg');
  const saved = await api('/api/convert/opts').catch(() => ({}));
  const st = { fmt: saved.fmt || 'mp3', opts: { kbps: 256, quality: 'normal', bits: 'keep', max_rate: 0, vbr: false, ...(saved.opts || {}) },
    dest_mode: saved.dest_mode || 'same', dest: saved.dest || '' };
  const ts = ids.map(id => S.byId.get(id));
  $('#convWhat').textContent = `${ts.length}曲（${fmt(sum(ts, t => t.duration))}・${fmtSize(sum(ts, t => t.size))}）${ts.length === 1 ? `：${tTitle(ts[0])}` : ''}`;
  $('#convFmt').value = st.fmt;
  $$('[name=convDest]').forEach(r => { r.checked = r.value === st.dest_mode; });
  $('#convDest').value = st.dest;
  // 形式ごとの音質の選び方
  const drawOpts = () => {
    const o = st.opts, f = $('#convFmt').value;
    const sel = (k, list) => `<select data-o="${k}">${list.map(([v, l]) => `<option value="${v}"${String(o[k]) === String(v) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    let h = '';
    if (f === 'mp3') h = `<label class="field">音質${sel('kbps', [[320, '320kbps（いちばん良い）'], [256, '256kbps'], [192, '192kbps'], [160, '160kbps'], [128, '128kbps（小さい）']])}</label>
      <label class="check"><input type="checkbox" data-o="vbr"${o.vbr ? ' checked' : ''}> 可変ビットレート（VBR）</label>`;
    else if (f === 'opus') h = `<label class="field">音質${sel('kbps', [[256, '256kbps'], [192, '192kbps（とても良い）'], [160, '160kbps'], [128, '128kbps（十分）'], [96, '96kbps（小さい）'], [64, '64kbps']])}</label>`;
    else if (f === 'ogg') h = `<label class="field">音質${sel('quality', [['high', '高い'], ['normal', 'ふつう'], ['small', '小さく']])}</label>`;
    else h = `<label class="field">ビット深度${sel('bits', [['keep', '元のまま'], [16, '16bit（CD と同じ）'], [24, '24bit']])}</label>
      <label class="field">サンプルレート${sel('max_rate', [[0, '元のまま'], [48000, '48kHz まで'], [44100, '44.1kHz まで（CD と同じ）']])}</label>`;
    $('#convOpts').innerHTML = h;
    if ((f === 'mp3' || f === 'opus') && ![320, 256, 192, 160, 128, 96, 64].includes(+o.kbps)) o.kbps = f === 'mp3' ? 256 : 160;
    if (f === 'opus' && +o.kbps === 320) o.kbps = 256;
  };
  const body = () => ({ ids, fmt: $('#convFmt').value, opts: st.opts, dest_mode: $('[name=convDest]:checked').value, dest: $('#convDest').value.trim(), overwrite: $('#convOverwrite').checked });
  let planT = 0, plan = null;
  const refresh = () => {
    $('#convDestRow').style.display = $('[name=convDest]:checked').value === 'folder' ? '' : 'none';
    clearTimeout(planT);
    planT = setTimeout(async () => {
      try {
        plan = await api('/api/convert/plan', body());
        const go = plan.items.filter(i => !i.skip), skip = plan.items.length - go.length, ex = go.filter(i => i.exists).length;
        const m4a = go.filter(i => i.m4a).length;
        $('#convSum').innerHTML = `<b>${go.length}曲</b>を変換（できあがりは約 ${fmtSize(plan.size)}）${skip ? `<br><span class="muted">飛ばす ${skip}曲（${esc([...new Set(plan.items.filter(i => i.skip).map(i => i.skip))].join('・'))}）</span>` : ''}
          ${ex ? `<br><span class="${$('#convOverwrite').checked ? 'err-text' : 'muted'}">同じ名前のファイルがある ${ex}曲（${$('#convOverwrite').checked ? '上書きします' : '飛ばします'}）</span>` : ''}
          ${m4a ? `<br><span class="muted">M4A の ${m4a}曲は、先にこの画面で読み込みます（44.1kHz・16bit になります）</span>` : ''}
          ${go[0] ? `<br><span class="muted">例：${esc(go[0].dst)}</span>` : ''}`;
        $('#convOk').disabled = !go.length;
      } catch (e) { $('#convSum').innerHTML = `<span class="err-text">${esc(e.message)}</span>`; $('#convOk').disabled = true; }
    }, 200);
  };
  drawOpts(); refresh();
  $('#convFmt').onchange = () => { drawOpts(); refresh(); };
  $('#convOpts').onchange = e => {
    const k = e.target.dataset.o;
    if (!k) return;
    st.opts[k] = e.target.type === 'checkbox' ? e.target.checked : /^\d+$/.test(e.target.value) ? +e.target.value : e.target.value;
    refresh();
  };
  $$('[name=convDest]').forEach(r => { r.onchange = refresh; });
  $('#convDest').oninput = refresh;
  $('#convOverwrite').onchange = refresh;
  $('#convPick').onclick = async () => {
    const r = await api('/api/pick-folder', {}).catch(() => ({}));
    if (r.path) { $('#convDest').value = r.path; $$('[name=convDest]').forEach(x => { x.checked = x.value === 'folder'; }); refresh(); }
  };
  d.showModal();
  const ok = await new Promise(res => { $('#convOk').onclick = () => res(true); $('#convCancel').onclick = () => res(false); d.oncancel = () => res(false); });
  d.close();
  if (!ok) return;
  try {
    const b = body();
    plan = await api('/api/convert/plan', b);
    // M4A は先にこの画面で読み解いて渡す
    const m4a = plan.items.filter(i => !i.skip && i.m4a);
    for (const [n, it] of m4a.entries()) {
      toast(`M4A を読み込んでいます… ${n + 1} / ${m4a.length}`);
      await decodeForConvert(S.byId.get(it.id));
    }
    const r = await api('/api/convert', b);
    toast(`${r.count}曲の変換を始めました。左下に進み具合が出ます`);
    S.jobWatching = true;
    pollJob();
  } catch (e) { toast(e.message, true); }
}
async function decodeForConvert(t) {
  const buf = await (await fetch(`/audio/${t.id}`)).arrayBuffer();
  const ab = await new OfflineAudioContext(2, 44100, 44100).decodeAudioData(buf);
  const L = ab.getChannelData(0), R = ab.numberOfChannels > 1 ? ab.getChannelData(1) : L;
  const out = new Int16Array(ab.length * 2);
  for (let i = 0; i < ab.length; i++) {
    out[2 * i] = Math.max(-1, Math.min(1, L[i])) * 32767;
    out[2 * i + 1] = Math.max(-1, Math.min(1, R[i])) * 32767;
  }
  const r = await fetch(`/api/convert/pcm/${t.id}`, { method: 'POST', headers: { 'X-MP': '1', 'Content-Type': 'application/octet-stream' }, body: out.buffer });
  if (!r.ok) throw new Error(`「${tTitle(t)}」を読み込めませんでした`);
}

// ---------- 詳細検索（条件を行で選ぶ。検索欄の右のボタン） ----------
// すべて＝そのまま並べる、いずれか＝「OR」でつなぐ。結果は検索欄に書き方で入る
function openAdvSearch() {
  const d = $('#advSearch');
  const cur = $('#search').value.trim();
  const any = /(^|\s)OR(\s|$)/.test(cur);
  let conds = queryToConds(any ? cur.replace(/(^|\s)OR(\s|$)/g, ' ') : cur);
  if (!conds) { conds = []; toast('今の検索は、ここでは選べない書き方なので、新しく条件を作ります'); }
  if (!conds.length) conds.push(newCond('artist'));
  $('#advMode').value = any ? 'any' : 'all';
  $('#advAutoClose').checked = localStorage.getItem('mp.advClose') !== '0';
  const query = () => conds.map(condToQuery).filter(Boolean).join($('#advMode').value === 'any' ? ' OR ' : ' ');
  const update = () => {
    const q = query();
    $('#advQ').textContent = q || '（条件なし）';
    const tests = searchTests(q), sk = searchKind(q);
    const pool = sk ? S.allTracks.filter(t => kindOf(t) === sk) : S.tracks;   // 種類を指定したら、その種類の中で数える
    $('#advCount').textContent = `${pool.filter(t => tests.every(f => f(t))).length}曲`;
  };
  const draw = () => { renderConds($('#advRows'), conds, update); update(); };
  draw();
  $('#advMode').onchange = update;
  $('#advAdd').onclick = () => { conds.push(newCond('artist')); draw(); $('#advRows .rule-row:last-child input:not([type=range])')?.focus(); };
  $('#advReset').onclick = () => { conds = [newCond('artist')]; draw(); };
  $('#advAutoClose').onchange = e => localStorage.setItem('mp.advClose', e.target.checked ? '1' : '0');
  $('#advApply').onclick = () => {
    const box = $('#search');
    box.value = query();
    box.dispatchEvent(new Event('input'));
    if ($('#advAutoClose').checked) d.close();
  };
  $('#advClose').onclick = () => d.close();
  d.showModal();
  $('#advRows input:not([type=range])')?.focus();
}
$('#btnAdvSearch').onclick = openAdvSearch;

function playlistSubmenu(ids) {
  return [
    { label: '新しいプレイリスト…', fn: () => newPlaylist(ids) },
    ...(S.pls.length ? [{ sep: true }] : []),
    ...S.pls.filter(p => !p.rule).map(p => ({ label: p.name, fn: () => addToPlaylist(p.id, ids) })),
  ];
}

function reveal(id) {
  api(`/api/reveal/${id}`, {}).catch(e => toast(e.message, true));
}

// ---------- 再生 ----------

function shuffleArr(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function playQueue(ids, start = 0) {
  if (!ids.length) return;
  S.qExplicit = false;
  S.queue = ids.slice();
  S.qi = Math.max(0, Math.min(start, ids.length - 1));
  if (S.shuffle) shuffleRest();
  playCurrent(true);
}

function shuffleRest() {
  if (S.qi < 0) return;
  const cur = S.queue[S.qi];
  // 「シャッフルでは流さない」曲は外す
  S.queue = [cur, ...shuffleArr(S.queue.filter((id, i) => i !== S.qi && !S.byId.get(id)?.no_shuffle))];
  S.qi = 0;
}

// キャスト中は、音はテレビなどの機器から出る。操作はここで機器へ送り分ける
const casting = () => !!S.cast;
// キューには曲と MV（id が 'v:…'）が入る。MV のときは動画で鳴らし、再生バーの操作も動画へ
const curItem = () => S.byId.get(S.queue[S.qi]);
const onVideo = () => !!curItem()?.isVideo;
const med = () => (onVideo() ? $('#videoEl') : audio);
const castOn = () => casting() && !onVideo();
const curTime = () => (castOn() ? S.castSt.time || 0 : med().currentTime || 0);
const curDur = () => (castOn() ? S.castSt.duration || curItem()?.duration || 0 : med().duration || 0);
const isPlaying = () => (castOn() ? ['PLAYING', 'BUFFERING'].includes(S.castSt.state) : !med().paused);
const castCtl = (action, value) => api('/api/cast/control', { action, value }).then(st => { S.castSt = st; }).catch(e => toast(e.message, true));

function doPlay() {
  if (!castOn()) return med().play();
  if (S.castSt.state === 'IDLE') playCurrent(true, S.castSt.time || 0);
  else castCtl('PLAY');
}
function doPause() { castOn() ? castCtl('PAUSE') : med().pause(); }
function seekTo(sec) {
  if (castOn()) { S.castSt.time = sec; castCtl('SEEK', sec); onProgress(sec, curDur()); }
  else med().currentTime = sec;
}

function playCurrent(autoplay = true, startAt = 0) {
  const t = S.byId.get(S.queue[S.qi]);
  if (!t) return;
  flushResume();
  if (t.isVideo) { RES.id = null; playVideoItem(t, autoplay, startAt); return; }
  if (!startAt && autoplay && resumeAt(t)) {
    startAt = Math.max(0, resumeAt(t) - 3);   // 少し前から（どこまで聴いたか分かるように）
    toast(`続きから再生します（${fmt(startAt)}）`, false, { label: '最初から', fn: () => { clearResume([t.id]); if (curItem()?.id === t.id) seekTo(0); } });
  }
  RES.id = t.id; RES.cur = RES.saved = startAt; RES.dur = t.duration || 0;
  hideVideo();   // 曲に移ったら、動画は閉じる
  if (!XF.handoff) endCrossfade();   // 自分で曲を変えたら、重ねている前の曲は止める
  if (autoplay) api(`/api/now-playing/${t.id}`, {}).catch(() => {});   // 再生の記録をオンにしていれば「今聴いている曲」を送る
  S.counted = false;
  S.playSeq = (S.playSeq || 0) + 1;
  if (!startAt && t.start_time) startAt = t.start_time;  // 曲ごとの開始時刻
  if (casting()) {
    // 機器に曲を渡す。このパソコンでは鳴らさない
    audio.pause();
    S.castSeq = (S.castSeq || 0) + 1;
    S.castLoading = true;
    S.castSt = { ...S.castSt, state: autoplay ? 'BUFFERING' : 'PAUSED', time: startAt, duration: t.duration, idle_reason: null };
    const seq = S.castSeq;
    castLoad(t, startAt, autoplay, seq)
      .then(st => { if (st && seq === S.castSeq) { S.castSt = st; castHintNext(); } })
      .catch(e => toast(e.message, true))
      .finally(() => { if (seq === S.castSeq) S.castLoading = false; });
    onProgress(startAt, t.duration);
    setPlayingUI(autoplay);
  } else if (XF.handoff && GAP.swapped && Date.now() - GAP.swapped < 1000 && audio.src.endsWith(`/audio/${t.id}`)) {
    GAP.swapped = 0;
    if (startAt) audio.currentTime = startAt;   // 先に読み込んでおいた曲でも、続きの位置へ
    applyGain();  // 曲ごとの音量（ReplayGain）
  } else {
    gapCancel();
    audio.src = `/audio/${t.id}`;
    applyGain();  // 曲ごとの音量（ReplayGain）
    if (startAt) audio.addEventListener('loadedmetadata', () => { audio.currentTime = startAt; }, { once: true });
    if (autoplay) audio.play().catch(err => { if (err.name !== 'AbortError') toast('再生できませんでした: ' + err.message, true); });
  }
  updateNow();
  drawRows();
  if (S.panel === 'queue') renderPanel();
  if (S.view === 'nowplaying') render();
  saveState();
}

// 次に流す曲の場所（「順番に流すときは飛ばす」曲は飛ばす）。なければ -1
function stepIndex(from) {
  for (let n = 0, i = from; n < S.queue.length; n++) {
    i = i + 1 < S.queue.length ? i + 1 : (S.repeat === 'all' ? 0 : -1);
    if (i < 0) return -1;
    if (S.qExplicit || !S.byId.get(S.queue[i])?.no_play) return i;
  }
  return -1;
}

function next(auto = false) {
  if (!S.queue.length) return;
  if (auto && S.repeat === 'one') {
    if (castOn()) playCurrent(true);
    else { med().currentTime = curItem()?.start_time || 0; med().play(); }
    return;
  }
  const i = stepIndex(S.qi);
  if (i < 0) { if (!auto) toast('キューの最後の曲です'); else { med().pause(); setPlayingUI(false); } return; }
  S.qi = i;
  playCurrent(true);
}

function prev() {
  if (curTime() > 3 || S.qi <= 0) { seekTo(0); return; }
  S.qi--;
  playCurrent(true);
}

// キューから外す。今の曲なら次の曲へ（流していたら続けて流す）。最後の曲なら 1 つ前を止めたまま出す
function removeQueueAt(i) {
  if (i < 0 || i >= S.queue.length) return;
  if (i !== S.qi) { S.queue.splice(i, 1); if (i < S.qi) S.qi--; return; }
  const was = isPlaying();
  flushResume();
  RES.id = null;
  stop();
  S.queue.splice(i, 1);
  if (!S.queue.length) { S.qi = -1; return; }
  S.qi = Math.min(i, S.queue.length - 1);
  playCurrent(was && i < S.queue.length);
}
function stop() {
  if (castOn()) { castCtl('PAUSE'); seekTo(0); return; }
  med().pause();
  if (med().src) med().currentTime = 0;
}

function togglePlay() {
  if (!med().src && !casting() || S.qi < 0) {
    const ids = selectedIds();
    if (ids.length) playQueue(ids, 0);
    else if (S.visible.length) playQueue(S.visible, 0);
    return;
  }
  isPlaying() ? doPause() : doPlay();
}

function setPlayingUI(playing) {
  $('#btnPlay').textContent = playing ? '❚❚' : '▶';
  const b = $('#bigPlay');
  if (b) b.textContent = playing ? '❚❚' : '▶';
  if (typeof pushRemote === 'function') pushRemote();
  // Windows のメディア表示（音量キーで出るもの）にも再生中かを知らせる
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
}

// エクスプローラーから開いた曲：「再生」は今の曲のうしろに差し込んで流す（選んで開いた続きの曲はそのうしろへ）、「次に再生」はキューへ
async function takeOpenFiles() {
  let r; try { r = await api('/api/open-files/take', {}); } catch { return; }
  for (const q of r.requests) {
    for (const t of q.ext || []) { S.ext.set(t.id, t); S.byId.set(t.id, t); }
    const ids = q.ids.filter(id => S.byId.has(id));
    if (!ids.length) continue;
    if (q.mode === 'next') { addToQueue(ids, true); continue; }
    if (q.follow && S.openPos >= 0 && S.openPos < S.queue.length) {
      S.queue.splice(S.openPos + 1, 0, ...ids); S.openPos += ids.length;
      if (S.panel === 'queue') renderPanel();
      if (S.view === 'nowplaying') render();
      saveState(); castHintNext();
      continue;
    }
    if (S.qi < 0 || !S.queue.length) { S.queue = ids.slice(); S.qi = 0; }
    else { S.queue.splice(S.qi + 1, 0, ...ids); S.qi++; }
    S.openPos = S.qi + ids.length - 1;
    playCurrent(true);
    if (S.panel === 'queue') renderPanel();
  }
}
// エクスプローラーから開けるようにする（設定の「起動」）
async function renderFreg() {
  let st; try { st = await api('/api/filereg'); } catch { return; }
  const redo = st.moved || st.old;
  $('#fregNote').textContent = st.registered ? (st.moved ? '登録してあります（前の場所の Kanade を指しています。登録し直してください）' : st.old ? '登録してあります（前の版の形です。登録し直してください）' : '登録してあります') : 'まだ登録していません';
  $('#fregOn').textContent = st.registered && !redo ? '外す' : redo ? '登録し直す' : '登録する';
  $('#fregOn').dataset.on = st.registered && !redo ? '0' : '1';
  $('#fregDirRow').hidden = !st.registered;
  $('#fregDir').checked = !!st.folders;
}
$('#fregDir').onchange = async e => {
  const on = e.target.checked;
  try { await api('/api/filereg', { on: true, folders: on }); toast(on ? 'フォルダの右クリックにも出すようにしました' : 'フォルダの右クリックから外しました'); } catch (er) { toast(er.message, true); }
  renderFreg();
};
$('#fregOn').onclick = async e => {
  const on = e.target.dataset.on === '1';
  try { await api('/api/filereg', { on }); toast(on ? 'エクスプローラーから開けるようにしました' : 'エクスプローラーの登録を外しました'); } catch (er) { toast(er.message, true); }
  renderFreg();
};

function addToQueue(ids, playNext) {
  if (!ids.length) return;
  if (S.qi < 0 || !S.queue.length) {
    S.queue = ids.slice(); S.qi = 0;
    playCurrent(false);
  } else if (playNext) {
    S.queue.splice(S.qi + 1, 0, ...ids);
  } else {
    S.queue.push(...ids);
  }
  toast(`${ids.length}曲を${playNext ? '次に再生' : 'キューに追加'}しました`);
  if (S.panel === 'queue') renderPanel();
  if (S.view === 'nowplaying') render();
  saveState();
  castHintNext();
}

function updateNow() {
  const t = S.byId.get(S.queue[S.qi]);
  const img = $('#nowCover');
  setMarquee($('#nowTitle'), t ? tTitle(t) : '　');
  setMarquee($('#nowSub'), t ? [tArtist(t), t.album].filter(Boolean).join(' — ') : '');
  const cu = trackArt(t);
  img.hidden = !cu; $('#nowCoverEmpty').hidden = !!cu;
  if (cu) img.src = cu;
  document.title = t ? `${tTitle(t)} - Kanade` : 'Kanade';
  if ('mediaSession' in navigator && t) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: tTitle(t), artist: tArtist(t), album: t.album || '',
      artwork: cu ? [{ src: location.origin + cu, sizes: '320x320', type: 'image/jpeg' }] : [],
    });
  }
  updateBig();
  ensureLyrics();
  if (typeof pushRemote === 'function') pushRemote(true);
  paintPlaying();   // アルバムの並びの印も、曲が変わったら付け直す
}

function updateModeButtons() {
  $('#btnShuffle').classList.toggle('on', S.shuffle);
  $('#btnRepeat').classList.toggle('on', S.repeat !== 'off');
  $('#btnRepeat').textContent = S.repeat === 'one' ? '↻¹' : '↻';
  $('#btnRepeat').title = { off: 'リピート：なし', all: 'リピート：全部', one: 'リピート：1曲' }[S.repeat];
}

function saveState() {
  localStorage.setItem('mp.state', JSON.stringify({
    queue: S.queue.slice(0, 5000), qi: S.qi, time: curTime(),
    shuffle: S.shuffle, repeat: S.repeat, volume: +$('#volume').value,
  }));
}

function restoreState() {
  let st = {};
  try { st = JSON.parse(localStorage.getItem('mp.state') || '{}'); } catch { /* 壊れていたら無視 */ }
  S.shuffle = !!st.shuffle;
  S.repeat = st.repeat || 'off';
  if (st.volume !== undefined) $('#volume').value = st.volume;
  setVolume();
  updateModeButtons();
  if (Array.isArray(st.queue)) {
    S.queue = st.queue.filter(id => S.byId.has(id));
    S.qi = S.queue.indexOf(st.queue[st.qi]);
    if (S.qi >= 0) playCurrent(PB.resume, st.time || 0);
  }
}

// ---------- 再生の速さ（0.5〜2 倍。音の高さはそのまま。曲を変えても同じ速さ） ----------
const RATES = [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
function applyRate() {
  const r = +PB.rate || 1;
  for (const el of [...AUDS, $('#videoEl')]) {
    if (!el) continue;
    el.preservesPitch = true;
    el.defaultPlaybackRate = r;   // 曲を変えても（src を入れ直しても）この速さ
    el.playbackRate = r;
  }
  for (const b of [$('#btnRate'), $('#bigRate')]) {
    if (b) { b.textContent = `${r.toFixed(r % 1 && r * 100 % 10 ? 2 : 1)}×`; b.classList.toggle('on', r !== 1); }
  }
}
function setRate(r) {
  PB.rate = Math.max(0.5, Math.min(2, Math.round((+r || 1) * 100) / 100));
  savePB();
  applyRate();
  pushRemote(true);
}
function stepRate(dir) {
  const r = +PB.rate || 1;
  const i = RATES.findIndex(x => x >= r - 0.001);
  setRate(RATES[Math.max(0, Math.min(RATES.length - 1, (i < 0 ? RATES.length - 1 : i) + dir))]);
  toast(`再生の速さ ${(+PB.rate).toFixed(2).replace(/0$/, '')}×`);
}

// ---------- カラオケ（真ん中のボーカルを小さくする） ----------
function applyKaraoke(quiet) {
  const on = !!PB.karaoke;
  if (G) {
    const now = G.ctx.currentTime;
    G.dry.gain.setTargetAtTime(on ? 0 : 1, now, quiet ? 0.001 : 0.05);
    G.wet.gain.setTargetAtTime(on ? 1.3 : 0, now, quiet ? 0.001 : 0.05);   // 打ち消した分、少し大きく
  }
  if ($('#eqKara')) $('#eqKara').checked = on;
  updateEqBtn();
}
function setKaraoke(on) {
  PB.karaoke = on === undefined || on === null ? !PB.karaoke : !!on;
  savePB();
  if (PB.karaoke) ensureGraph();
  applyKaraoke();
  pushRemote(true);
  if (PB.karaoke && !localStorage.getItem('mp.karaTold')) {
    localStorage.setItem('mp.karaTold', '1');
    toast('カラオケ：真ん中にあるボーカルを小さくします。ボーカルが左右に広がっている曲・モノラルの曲では、うまく消えません。ミュージックビデオ・キャストでは効きません');
  }
}

// ---------- 曲のつなぎ（クロスフェード） ----------
// 終わりかけの曲を audioFade に引き継いで鳴らし続け、audio では次の曲を始める。音量を交差させて入れ替える
const XF = { active: false, handoff: false, timer: 0 };
function sameAlbumNext(a, b) {
  return !!a.album && albumKey(a) === albumKey(b) && (b.disc || 1) * 1000 + (b.track || 0) === (a.disc || 1) * 1000 + (a.track || 0) + 1;
}
function checkCrossfade(cur, d) {
  const sec = +PB.xfade || 0;
  if (!sec || XF.active || seeking || !G || audio.paused || onVideo() || S.repeat === 'one' || SLEEP.afterTrack || SLEEP.fading || (+PB.rate || 1) !== 1) return;
  const t = S.byId.get(S.queue[S.qi]);
  if (!t) return;
  const end = t.end_time && t.end_time < d ? t.end_time : d;
  const rem = end - cur;
  if (!end || rem > sec || rem < 0.4 || end < sec * 3) return;   // 短すぎる曲は重ねない
  const i = stepIndex(S.qi);
  const nt = i >= 0 && S.byId.get(S.queue[i]);
  if (!nt || nt.isVideo || (PB.xfAlbum && sameAlbumNext(t, nt))) return;
  startCrossfade(i, rem);
}
function startCrossfade(i, rem) {
  gapCancel();
  const fe = spareAudio();
  XF.active = true;
  const at = audio.currentTime;
  fe.src = audio.currentSrc || audio.src;
  fe.volume = audio.volume;
  const ready = () => {
    if (!XF.active) return;
    fe.currentTime = audio.currentTime || at;   // 引き継ぐ瞬間に位置を合わせる
    fe.play().then(() => {
      if (!XF.active) { fe.pause(); return; }
      const now = G.ctx.currentTime, left = Math.max(0.4, Math.min(rem, +PB.xfade));
      // 前の曲：今の大きさ → 0、次の曲：0 → 1
      const og = G.gainOf(fe).gain, ig = G.gainOf(audio).gain;
      og.cancelScheduledValues(now); og.setValueAtTime(1, now); og.linearRampToValueAtTime(0, now + left);
      ig.cancelScheduledValues(now); ig.setValueAtTime(0, now); ig.linearRampToValueAtTime(1, now + left);
      XF.handoff = true;
      XF.at = Date.now();
      S.qi = i;
      try { playCurrent(true); } finally { XF.handoff = false; }
      clearTimeout(XF.timer);
      XF.timer = setTimeout(() => endCrossfade(), (left + 0.3) * 1000);
    }).catch(() => endCrossfade());
  };
  fe.addEventListener('canplay', ready, { once: true });
  fe.addEventListener('error', () => endCrossfade(), { once: true });
}
function endCrossfade() {
  clearTimeout(XF.timer);
  const fe = spareAudio();
  if (XF.active && fe.src) { fe.pause(); fe.removeAttribute('src'); fe.load(); }
  if (G && XF.active) {
    const now = G.ctx.currentTime;
    G.inG.gain.cancelScheduledValues(now); G.inG.gain.setValueAtTime(1, now);
    G.outG.gain.cancelScheduledValues(now); G.outG.gain.setValueAtTime(1, now);
  }
  XF.active = false;
}
// 重ねているあいだに一時停止したら、前の曲も止めて入れ替えを終える
// （入れ替えた直後は、曲を変えたことによる合図が遅れて来ることがあるので見ない）
onAudio('pause', () => { if (XF.active && !XF.handoff && Date.now() - (XF.at || 0) > 1000 && audio.paused) endCrossfade(); });

// ---------- 曲間を空けずにつなぐ（ギャップレス） ----------
// 重ねないでつなぐとき、次の曲をもう 1 つの部品に先に読み込んでおき、今の曲の終わりぎわに鳴らし始めて役目を入れ替える
// （次の曲を読み込むあいだの無音がなくなる）。クロスフェードで重ねるときは使わない
const GAP = { id: null, i: -1, el: null, ready: false, timer: 0, lead: 0.01 };
function gaplessWanted(t, nt) {
  if (PB.gapless === false || !nt || nt.isVideo || nt.start_time) return false;
  if (t.end_time && t.end_time < (audio.duration || Infinity) - 0.5) return false;   // 終了時刻で切る曲は、ふつうに次へ
  const sec = +PB.xfade || 0;
  return !sec || (PB.xfAlbum && sameAlbumNext(t, nt)) || (+PB.rate || 1) !== 1;   // クロスフェードで重ねる曲どうしでなければ
}
function gapCancel() {
  clearTimeout(GAP.timer);
  if (GAP.el && GAP.el !== audio) { GAP.el.pause(); GAP.el.removeAttribute('src'); GAP.el.load(); }
  Object.assign(GAP, { id: null, i: -1, el: null, ready: false, timer: 0 });
}
function checkGapless(cur, d) {
  if (XF.active || seeking || audio.paused || onVideo() || S.repeat === 'one' || SLEEP.afterTrack || SLEEP.fading) { if (GAP.id && (seeking || S.repeat === 'one')) gapCancel(); return; }
  const t = S.byId.get(S.queue[S.qi]);
  const i = stepIndex(S.qi);
  const nt = i >= 0 && S.byId.get(S.queue[i]);
  if (!t || !d || !gaplessWanted(t, nt)) { if (GAP.id) gapCancel(); return; }
  const rem = (d - cur) / (audio.playbackRate || 1);
  if (GAP.id && GAP.id !== nt.id) gapCancel();   // 次の曲が変わった（シャッフル・キューの並べ替え）
  // 終わりの 8 秒前から、次の曲を読み込んでおく
  if (!GAP.id && rem < 8) {
    const el = spareAudio();
    if (el.src && !el.paused) return;   // クロスフェードの残りが鳴っている
    Object.assign(GAP, { id: nt.id, i, el, ready: false });
    el.preload = 'auto';
    el.src = `/audio/${nt.id}`;
    el.addEventListener('canplaythrough', () => { if (GAP.el === el && GAP.id === nt.id) GAP.ready = true; }, { once: true });
    el.load();
    if (G) { const g = G.gainOf(el).gain; g.cancelScheduledValues(G.ctx.currentTime); g.setValueAtTime(1, G.ctx.currentTime); }
  }
  // 終わりぎわ：残りが少しになったら、その時刻に鳴らし始める（見えていないときはタイマーが遅れるので、終わりの合図でもつなぐ）
  if (GAP.ready && rem < 0.6 && !GAP.timer) GAP.timer = setTimeout(gapSwap, Math.max(0, (rem - GAP.lead) * 1000));
}
function gapSwap() {
  clearTimeout(GAP.timer);
  if (!GAP.ready || !GAP.el || GAP.el === audio) return false;
  const old = audio, el = GAP.el, i = GAP.i;
  completeListenEvent();
  const p = el.play();
  audio = el;
  Object.assign(GAP, { id: null, i: -1, el: null, ready: false, timer: 0 });
  GAP.swapped = Date.now();
  S.qi = i;
  XF.handoff = true;   // playCurrent に「もう鳴らしている」と伝える
  try { playCurrent(true); } finally { XF.handoff = false; }
  p?.catch?.(() => {});
  // 前の曲は自分で終わる（その合図は audio ではないので無視される）。終わったら空にして、次の先読みに使う
  const done = () => { if (old !== audio) { old.removeAttribute('src'); old.load(); } };
  if (old.ended || old.paused) done(); else old.addEventListener('ended', done, { once: true });
  return true;
}

function setVolume() {
  const v = +$('#volume').value / 100;
  for (const el of AUDS) el.volume = v * v;
  $('#videoEl').volume = v * v;
}

let seeking = false;
let lastSaved = 0;
let listenTrackId = 0, listenPlaySeq = null, listenLastCur = null, listenSeconds = 0;
let listenEventPromise = null, listenEventTrackId = 0, listenEventPlaySeq = null;
async function completeListenEvent() {
  const trackId = listenEventTrackId, playSeq = listenEventPlaySeq;
  if (!trackId || playSeq !== S.playSeq || !listenEventPromise) return;
  const seconds = Math.round(listenSeconds);
  const eventId = await listenEventPromise;
  if (!eventId) return;
  try {
    await api('/api/play-complete', { event_id: eventId, listened_seconds: seconds });
    const t = S.byId.get(trackId);
    if (t) {
      const total = (t.finish_total || 0) + 1;
      const count = (t.finish_count || 0) + 1;
      t.finish_total = total; t.finish_count = count; t.finish_rate = count / total;
      if (!document.hidden) render();
    }
  } catch { /* 履歴の送信に失敗した場合は次回更新時に反映 */ }
}
let timeDisplayMode = [0, 1, 2].includes(Number(localStorage.getItem('mp.timeDisplay'))) ? Number(localStorage.getItem('mp.timeDisplay')) : 0;
function renderTimeDisplay(cur, duration) {
  const labels = ['経過時間・曲の長さ', '残り時間', '経過時間・残り時間'];
  $('#tCur').textContent = timeDisplayMode === 1 ? '' : fmt(cur);
  $('#tDur').textContent = timeDisplayMode === 0 ? fmt(duration) : `${duration ? '−' : ''}${fmt(Math.max(0, duration - cur))}`;
  for (const el of [$('#tCur'), $('#tDur')]) {
    el.title = `時間表示：${labels[timeDisplayMode]}（クリックで切替）`;
    el.setAttribute('aria-label', `時間表示：${labels[timeDisplayMode]}。クリックで切替`);
  }
}
function cycleTimeDisplay() {
  setTimeDisplayMode((timeDisplayMode + 1) % 3);
}
function setTimeDisplayMode(mode) {
  timeDisplayMode = mode;
  localStorage.setItem('mp.timeDisplay', String(timeDisplayMode));
  renderTimeDisplay(curTime(), curDur());
  updateBigProgress(curTime(), curDur());
  pushRemote(true);
}
for (const el of [$('#tCur'), $('#tDur')]) {
  el.addEventListener('click', cycleTimeDisplay);
  el.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); cycleTimeDisplay(); }
  });
}
for (const el of [$('#bigCur'), $('#bigDur')]) {
  el.addEventListener('click', cycleTimeDisplay);
  el.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); cycleTimeDisplay(); }
  });
}
// 再生位置が進んだとき（このパソコンでもキャストでも）
function onProgress(cur, d) {
  if (!casting()) { checkCrossfade(cur, d); checkGapless(cur, d); }
  resumeTick(cur, d);
  if (!seeking) {
    $('#seek').value = d ? Math.round(cur / d * 1000) : 0;
    renderTimeDisplay(cur, d);
  }
  const t = S.byId.get(S.queue[S.qi]);
  if (t && (t.id !== listenTrackId || listenPlaySeq !== S.playSeq)) {
    listenTrackId = t.id; listenPlaySeq = S.playSeq; listenLastCur = null; listenSeconds = 0;
    listenEventPromise = null; listenEventTrackId = 0; listenEventPlaySeq = null;
  }
  if (t && listenLastCur != null && cur >= listenLastCur) {
    const delta = cur - listenLastCur;
    if (delta <= 5) listenSeconds += delta;
  }
  listenLastCur = cur;
  if (t && !t.isVideo && !S.counted && d > 0 && cur > Math.min(d * 0.5, 240)) {
    S.counted = true;
    t.play_count = (t.play_count || 0) + 1;
    t.last_played = Date.now() / 1000;
    listenEventTrackId = t.id; listenEventPlaySeq = S.playSeq;
    listenEventPromise = api(`/api/play/${t.id}`, { started: Math.round(Date.now() / 1000 - cur), listened_seconds: Math.round(listenSeconds) })
      .then(r => r.event_id).catch(() => null);   // 再生の記録
  }
  if (Date.now() - lastSaved > 5000) { lastSaved = Date.now(); saveState(); }
  // 曲ごとの終了時刻で次の曲へ（AirPlay は送る側で止めるので、ここでは見ない）
  if (t && t.end_time && cur >= t.end_time && S.cast?.kind !== 'airplay' && S.endKey !== S.playSeq) {
    S.endKey = S.playSeq;
    next(true);
  }
  updateBigProgress(cur, d);
  updateLrc(cur);
  updateLyricsUI(cur);
}
onAudio('timeupdate', () => { if (!casting()) onProgress(audio.currentTime, audio.duration || 0); });
onAudio('durationchange', () => { if (!casting()) renderTimeDisplay(audio.currentTime || 0, audio.duration || 0); });
onAudio('play', () => { if (!casting()) setPlayingUI(true); });
onAudio('pause', () => { if (!casting()) { setPlayingUI(false); saveState(); flushResume(); } });
onAudio('pause', () => { listenLastCur = null; });
onAudio('seeking', () => { listenLastCur = null; });
onAudio('ended', () => {
  if (casting()) return;
  if (GAP.ready && !sleepAfterTrack() && gapSwap()) return;   // 先に読み込んでおいた次の曲へ、すぐつなぐ
  completeListenEvent();
  const done = curItem();
  if (done && done.id === RES.id) { RES.cur = RES.dur || RES.cur; storeResume(done, RES.cur, RES.dur); }   // 最後まで聴いた：次は最初から
  if (!sleepAfterTrack()) next(true);
});
onAudio('error', () => {
  if (casting() || !audio.src || !audio.error) return;
  const t = S.byId.get(S.queue[S.qi]);
  toast(`再生できませんでした: ${t ? t.file : ''}\n（対応していない形式かもしれません）`, true);
});

$('#seek').addEventListener('input', () => {
  seeking = true;
  const sec = $('#seek').value / 1000 * curDur();
  renderTimeDisplay(sec, curDur());
  showSeekPreview(sec);
});
$('#seek').addEventListener('change', () => {
  if (curDur()) seekTo($('#seek').value / 1000 * curDur());
  seeking = false;
  clearTimeout(seekPreviewTimer);
  seekPreviewTimer = setTimeout(() => { $('#seekPreview').hidden = true; }, 700);
});
let seekPreviewTimer;
function showSeekPreview(sec) {
  const slider = $('#seekSlider'), preview = $('#seekPreview');
  const ratio = Math.max(0, Math.min(1, +$('#seek').value / 1000));
  const inset = 8, width = slider.clientWidth;
  preview.textContent = fmt(sec);
  preview.style.left = `${inset + ratio * Math.max(0, width - inset * 2)}px`;
  preview.hidden = false;
  clearTimeout(seekPreviewTimer);
}
let volTimer;
$('#volume').addEventListener('input', () => {
  if (casting()) {
    // キャスト中は機器の音量を変える
    S.volTouched = Date.now();
    clearTimeout(volTimer);
    volTimer = setTimeout(() => castCtl('VOLUME', +$('#volume').value / 100).then(() => { if (S.cast?.group && !$('#castPop').hidden) setTimeout(loadZone, 700); }), 120);
    return;
  }
  setVolume(); saveState();
});
// 音量のボタン：押すと消音・戻す、ホイールで音量。形は今の音量に合わせる
var VOL_ICONS = {   // var：起動中、ここより前から updateVolIcon が呼ばれても大丈夫なように
  mute: 'M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z',
  low: 'M7 9v6h4l5 5V4l-5 5H7z',
  mid: 'M18.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM5 9v6h4l5 5V4L9 9H5z',
  high: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z',
};
function updateVolIcon() {
  if (!VOL_ICONS) return;
  const v = +$('#volume').value;
  const k = v === 0 ? 'mute' : v < 34 ? 'low' : v < 67 ? 'mid' : 'high';
  $('#volIcon').innerHTML = `<path fill="currentColor" d="${VOL_ICONS[k]}"/>`;
  $('#btnMute').classList.toggle('muted', v === 0);
  $('#btnMute').title = v === 0 ? '消音中（押すと戻す）' : `音量 ${v}（押すと消音・ホイールで変える）`;
  $('#volPct').textContent = v;
  $('#volLevel').style.width = v + '%';   // いつも見える細い目盛り（乗せると縦のつまみ）
}
function setVol(v) {
  $('#volume').value = Math.max(0, Math.min(100, Math.round(v)));
  $('#volume').dispatchEvent(new Event('input'));
}
$('#volume').addEventListener('input', updateVolIcon);
$('#btnMute').onclick = () => {
  const v = +$('#volume').value;
  if (v > 0) { localStorage.setItem('mp.unmuteVol', v); setVol(0); }
  else setVol(+localStorage.getItem('mp.unmuteVol') || 60);
};
$('#volWrap').addEventListener('wheel', e => {
  e.preventDefault();
  setVol(+$('#volume').value + (e.deltaY < 0 ? 5 : -5));
  // ホイールで動かしているあいだは、つまみを出したままにする
  $('#volWrap').classList.add('open');
  clearTimeout(S.volOpenT);
  S.volOpenT = setTimeout(() => $('#volWrap').classList.remove('open'), 1200);
}, { passive: false });
setTimeout(updateVolIcon);
$('#btnPlay').onclick = togglePlay;
$('#btnStop').onclick = stop;
$('#btnNext').onclick = () => next(false);
$('#btnPrev').onclick = prev;
$('#btnShuffle').onclick = () => {
  S.shuffle = !S.shuffle;
  if (S.shuffle) shuffleRest();
  updateModeButtons();
  if (S.panel === 'queue') renderPanel();
  if (S.view === 'nowplaying') render();
  saveState();
  castHintNext();
};
$('#btnRepeat').onclick = () => {
  S.repeat = { off: 'all', all: 'one', one: 'off' }[S.repeat];
  updateModeButtons();
  saveState();
  castHintNext();
};
$('#btnQueue').onclick = () => (S.panel === 'queue' ? closePanel() : openPanel('queue'));
$('#nowBox').onclick = () => { if (S.view !== 'nowplaying') { navigate('nowplaying'); } };
// 再生バーの曲（ジャケット・曲名）の右クリック：今の曲のメニュー（アルバムを開く・曲の一覧で表示・エクスプローラーなど）
$('#nowBox').oncontextmenu = e => {
  e.preventDefault();
  const id = S.queue[S.qi];
  if (id == null || !S.byId.has(id)) return;
  showMenu(e.clientX, e.clientY - 10, trackMenu([id], {
    top: [
      { label: '再生中の画面を開く', fn: () => navigate('nowplaying'), disabled: S.view === 'nowplaying' },
      { label: '大きいジャケットで再生', fn: () => openBig(true) },
      { label: 'ミニプレイヤー', fn: () => openMini() },
      { label: '最初から再生', fn: () => seekTo(S.byId.get(id).start_time || 0) },
    ],
    editTags: async () => { S.sel = new Set([id]); await openPanel('tags'); },
  }));
};

if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', () => doPlay());
  ms.setActionHandler('pause', () => doPause());
  ms.setActionHandler('stop', stop);
  ms.setActionHandler('previoustrack', prev);
  ms.setActionHandler('nexttrack', () => next(false));
  try { ms.setActionHandler('seekto', d => seekTo(d.seekTime)); } catch { /* 未対応 */ }
}

// ---------- ミニプレイヤー・タスクバーのボタン（サーバー経由で操作を受ける） ----------

var remoteTimer = 0, remoteLast = '';   // var：起動中、ここより前から呼ばれても大丈夫なように
// 今の再生の様子をサーバーへ（変わったときと、再生中は 5 秒ごと）
function pushRemote(force = false) {
  clearTimeout(remoteTimer);
  // 本体がしまわれている（ミニプレイヤーのとき）と、タイマーは遅らされるので待たずに送る
  const run = fn => (document.hidden ? fn() : (remoteTimer = setTimeout(fn, 150)));
  if (S.isCtl === false) return;   // 鳴らしていない画面（ブラウザで別に開いたものなど）は送らない
  run(() => {
    const t = S.byId.get(S.queue[S.qi]);
    const st = {
      id: t?.id ?? null, title: t ? tTitle(t) : '', artist: t ? tArtist(t) : '', album: t?.album || '',
      art: t ? (albumArt([t]) || trackArt(t) || '') : '', playing: !!isPlaying(),
      pos: Math.round(curTime() * 10) / 10, dur: Math.round((curDur() || t?.duration || 0) * 10) / 10,
      volume: +$('#volume').value, has_prev: S.qi > 0 || curTime() > 3, has_next: S.qi >= 0 && S.qi < S.queue.length - 1,
      casting: !!casting(),
      timeDisplay: timeDisplayMode,
      lyric: S.miniLine?.[0] || '', lyric_next: S.miniLine?.[1] || '',
      has_lyrics: !!(S.lyr && S.lyr.tid === t?.id && S.lyr.lines),
      shuffle: !!S.shuffle, repeat: S.repeat || 'off', rate: +PB.rate || 1, karaoke: !!PB.karaoke,
      queue: S.queue.slice(0, 2000), qi: S.qi,   // スマホの画面のキュー
      cid: CID,
      sleep_at: typeof SLEEP !== 'undefined' && SLEEP.at ? SLEEP.at / 1000 : 0, sleep_track: typeof SLEEP !== 'undefined' && SLEEP.afterTrack,
      // スマホの画面のイコライザー：オン・オフと、選べる設定（自分で名前を付けたものも）
      eq_on: !!PB.eqOn, eq_preset: PB.eqPreset, eq_name: eqPresetInfo(PB.eqPreset)?.name || '手で調整',
      eq_presets: [...Object.entries(EQ_PRESETS).map(([k, [l]]) => [k, l]), ...PB.eqUser.map(u => ['u:' + u.id, u.name])],
      lyrics_online: PB.lyricsOnline !== false,   // スマホの歌詞もネットから探してよいか
    };
    const key = JSON.stringify({ ...st, pos: 0 });
    if (!force && key === remoteLast) return;
    remoteLast = key;
    api('/api/remote/state', st).catch(() => {});
  });
}
setInterval(() => { if (isPlaying()) pushRemote(true); }, 5000);
['play', 'pause', 'seeked', 'loadedmetadata'].forEach(ev => onAudio(ev, () => pushRemote(true)));

function remoteCmd(cmd, arg) {
  if (cmd === 'toggle') togglePlay();
  else if (cmd === 'play') doPlay();
  else if (cmd === 'pause') doPause();
  else if (cmd === 'next') next(false);
  else if (cmd === 'prev') prev();
  else if (cmd === 'stop') stop();
  else if (cmd === 'seek' && Number.isFinite(+arg)) seekTo(Math.max(0, +arg));
  else if (cmd === 'time_display' && [0, 1, 2].includes(+arg)) setTimeDisplayMode(+arg);
  else if (cmd === 'lyrics') { S.miniLyrics = !!arg; ensureLyrics(); }
  else if (cmd === 'shuffle') $('#btnShuffle').click();
  else if (cmd === 'mute') $('#btnMute').click();
  else if (cmd === 'play_ids' || cmd === 'queue_ids') {   // AI（MCP）・スマホから
    const ids = (arg?.ids || []).map(Number).filter(id => S.byId.has(id));
    if (!ids.length) return;
    if (cmd === 'play_ids') playQueue(ids, Math.max(0, Math.min(ids.length - 1, +arg.start || 0)));   // start：何曲目から（アルバムの途中の曲を押したとき）
    else addToQueue(ids, !!arg.next);
    const who = arg.from === 'remote' ? 'スマホから' : 'AI が';
    toast(cmd === 'play_ids' ? `${who} ${ids.length}曲を再生しました` : `${who} ${ids.length}曲を${arg.next ? '次に再生' : 'キューに追加'}しました`);
  }
  else if (cmd === 'play_video' && S.byId.has('v:' + arg)) { openVideo(String(arg)); toast('スマホから MV を再生しました'); }
  else if (cmd === 'eq' && arg && typeof arg === 'object') {   // スマホから：オン・オフ、設定を選ぶ
    // EQ の画面を開いていなくても効くように、設定を直接変える（画面の選択肢は開いたときに作るため）
    const info = typeof arg.preset === 'string' && eqPresetInfo(arg.preset);
    if (info) { PB.eqPreset = arg.preset; PB.eq = info.eq.slice(); PB.eqOn = true; PB.eqFrom = null; }
    else if (typeof arg.on === 'boolean') PB.eqOn = arg.on;
    savePB(); applyEq(); renderEqPanel(); pushRemote();
  }
  else if (['queue_remove', 'queue_move', 'queue_clear_after'].includes(cmd)) {
    // スマホからキューを変える。i と id がずれていたら（その間に変わった）何もしない
    const i = +arg?.i;
    const ok = cmd === 'queue_clear_after' || (Number.isInteger(i) && i >= 0 && i < S.queue.length && String(S.queue[i]) === String(arg?.id));
    if (!ok) return;
    if (cmd === 'queue_clear_after') S.queue = S.queue.slice(0, S.qi + 1);
    else if (cmd === 'queue_remove') removeQueueAt(i);
    else {
      const to = Math.max(0, Math.min(S.queue.length - 1, +arg.to));
      const [x] = S.queue.splice(i, 1);
      S.queue.splice(to, 0, x);
      // 今の曲の位置を合わせる（同じ曲が 2 回入っていても合うように、番号で数える）
      let q = S.qi;
      if (i === q) q = to; else { if (i < q) q--; if (to <= q) q++; }
      S.qi = q;
    }
    if (S.panel === 'queue') renderPanel();
    if (S.view === 'nowplaying') render();
    saveState();
  }
  else if (cmd === 'rate' && Number.isFinite(+arg)) setRate(+arg);
  else if (cmd === 'karaoke') setKaraoke(typeof arg === 'boolean' ? arg : undefined);
  else if (cmd === 'play_at' && Number.isInteger(+arg) && +arg >= 0 && +arg < S.queue.length) { S.qi = +arg; playCurrent(true); }
  else if (cmd === 'repeat') $('#btnRepeat').click();
  else if (cmd === 'sleep') arg === 'track' ? setSleep(0, true) : setSleep(Math.max(0, Math.min(600, +arg || 0)));
  else if (cmd === 'volume' && Number.isFinite(+arg)) {
    $('#volume').value = Math.max(0, Math.min(100, +arg));
    $('#volume').dispatchEvent(new Event('input'));
  }
  setTimeout(() => pushRemote(true), 300);
}
// この画面の番号。アプリのウィンドウとブラウザの両方で開いていても、操作を受けて鳴らす画面は 1 つだけ（サーバーが決める）
S.isCtl = true;
window.addEventListener('pywebviewready', () => api('/api/client', { cid: CID, app: true }).catch(() => {}));
// つなぎっぱなし。切れたら EventSource が自分でつなぎ直す
(function listenRemote() {
  if (!window.EventSource) return;
  const es = S.es = new EventSource(`/api/events?who=main&cid=${CID}&app=${window.pywebview ? 1 : 0}`);
  es.addEventListener('controller', e => {
    let c = '';
    try { c = JSON.parse(e.data).cid; } catch { /* なし */ }
    const was = S.isCtl;
    S.isCtl = !c || c === CID;
    if (S.isCtl && !was) pushRemote(true);   // 鳴らす画面になった
    if (!S.isCtl && was && !S.ctlTold) {
      S.ctlTold = true;
      toast('スマホ・ミニプレイヤー・タスクバーからの操作は、アプリのウィンドウで受けます（この画面では受けません）');
    }
  });
  es.addEventListener('cmd', e => { try { const d = JSON.parse(e.data); remoteCmd(d.cmd, d.arg); } catch { /* 壊れたお知らせ */ } });
  // フォルダの見張りで曲が増えた・変わった
  es.addEventListener('library', async e => {
    let n = 0;
    try { n = JSON.parse(e.data).changed; } catch { /* なし */ }
    const before = S.allTracks.length;
    await loadTracks();
    loadVideos(true);
    const d = S.allTracks.length - before;
    toast(d > 0 ? `曲が ${d}曲 増えました（フォルダの変化を読み込みました）` : d < 0 ? `${-d}曲 なくなりました（フォルダの変化を読み込みました）` : `${n}曲 の変化を読み込みました`);
  });
  // Subsonic 互換のアプリで評価・プレイリスト・再生回数が変わった（まとめて読み直す）
  let subTimer = 0;
  es.addEventListener('phone', e => { S.phone = JSON.parse(e.data); paintPhone(); });
  es.addEventListener('subsonic', () => { clearTimeout(subTimer); subTimer = setTimeout(() => loadTracks().catch(() => {}), 1500); });
  es.onopen = () => pushRemote(true);
  // ミニプレイヤーを閉じたら、そのための歌詞の読み込みはやめる
  // AI（MCP）からタグの変更案が届いた
  es.addEventListener('proposal', e => {
    let d = {};
    try { d = JSON.parse(e.data); } catch { /* なし */ }
    toast(`AI からタグの変更案が届きました（${d.count}曲）。右上の ⚙（設定）→「AI 連携」の「AI からの変更案を見る」で確かめてください`);
    loadAiProposals();
  });
  es.addEventListener('open-files', () => takeOpenFiles());   // エクスプローラーの「Kanade で再生」など
  es.addEventListener('dragend', () => endDrag());   // Windows のドラッグが終わった
  es.addEventListener('drop', e => {   // エクスプローラーから落とされた（このアプリの曲を窓の中で動かしただけのときは取り込まない）
    if (S.drag?.native || Date.now() - (S.dragEndAt || 0) < 3000) return;
    try { openImport(JSON.parse(e.data).paths); } catch { /* なし */ }
  });
  es.addEventListener('mini', e => { try { if (!JSON.parse(e.data).count) { S.miniLyrics = false; S.miniLine = null; } } catch { /* なし */ } });
})();
$('#btnMini').onclick = () => openMini();
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'm') { e.preventDefault(); openMini(); }
});
async function openMini() {
  const r = await api('/api/mini', { on: true }).catch(() => ({ ok: false }));
  if (!r.ok) window.open('/static/mini.html', 'mini', 'width=360,height=120');   // ブラウザで開いているとき
}

// ---------- 再生の設定（再生機器・音量をそろえる・イコライザー） ----------

const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_PRESETS = {
  flat: ['フラット', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
  bass: ['低音を強く', [6, 5, 4, 2, 0, 0, 0, 0, 0, 0]],
  treble: ['高音を強く', [0, 0, 0, 0, 0, 0, 2, 4, 5, 6]],
  vocal: ['ボーカル', [-2, -1, 0, 2, 4, 4, 3, 1, 0, -1]],
  rock: ['ロック', [4, 3, 1, -1, -2, -1, 1, 3, 4, 4]],
  pop: ['ポップ', [-1, 1, 3, 4, 3, 0, -1, -1, 0, 1]],
  classical: ['クラシック', [3, 2, 1, 0, 0, 0, -1, -1, 1, 2]],
  loudness: ['小さい音でも聴きやすく', [5, 4, 1, 0, -1, 0, -1, 0, 3, 5]],
};
const PB = Object.assign({ sinkId: '', sinkLabel: '', rg: 'off', rgPre: 0, eqOn: false, eqPreset: 'flat', eq: EQ_PRESETS.flat[1].slice(), eqUser: [], resume: false, xfade: 0, xfAlbum: true, rate: 1, karaoke: false,
  fxMode: 'off', fxEffects: ['spectrum'], fxStyle: 'auto', tagQuickEditLock: false, multi: [], mainVol: 1, mainDelay: 0 },
  JSON.parse(localStorage.getItem('mp.playback') || '{}'));
const savePB = () => localStorage.setItem('mp.playback', JSON.stringify(PB));
if (!Array.isArray(PB.eqUser)) PB.eqUser = [];
if (!Array.isArray(PB.multi)) PB.multi = [];
// プリセットの名前と帯（もとからあるもの・自分で名前を付けたもの〈u:番号〉）
function eqPresetInfo(key) {
  if (EQ_PRESETS[key]) return { name: EQ_PRESETS[key][0], eq: EQ_PRESETS[key][1] };
  const u = key?.startsWith('u:') && PB.eqUser.find(x => 'u:' + x.id === key);
  return u ? { name: u.name, eq: u.eq, user: u } : null;
}
let G = null; // { ctx, filters, gain }

// 音は audio → イコライザー → 音量 → 再生機器 の順に通す。最初に再生したときに作る
function ensureGraph() {
  if (G) return G;
  try {
    const ctx = new AudioContext({ latencyHint: 'playback' });
    const src = ctx.createMediaElementSource(AUDS[0]);
    const filters = EQ_FREQS.map((f, i) => {
      const b = ctx.createBiquadFilter();
      b.type = i === 0 ? 'lowshelf' : i === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
      b.frequency.value = f;
      b.Q.value = 1.1;
      return b;
    });
    const gain = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.82;
    const inG = ctx.createGain(), outG = ctx.createGain(), pre = ctx.createGain();
    src.connect(inG); inG.connect(pre);
    [...filters, gain, analyser].reduce((a, b) => (a.connect(b), b));
    // ここから先は機器ごと。いつもの機器（mainG → mainD → 再生機器）と、同時に鳴らすほかの機器（applyMulti）
    const mainG = ctx.createGain(), mainD = ctx.createDelay(1);
    analyser.connect(mainG); mainG.connect(mainD); mainD.connect(ctx.destination);
    // クロスフェードで終わりかけの曲を鳴らす（同じ EQ・音量・再生機器を通る）
    ctx.createMediaElementSource(AUDS[1]).connect(outG);
    outG.connect(pre);
    // カラオケ：真ん中の音（ボーカルが多い）を、左 − 右 で打ち消す。低い音（ベース・バスドラム）は元の音を残して混ぜる
    // dry（そのまま）と wet（カラオケ）の音量を交差させて切り替える（音が途切れないように）
    const dry = ctx.createGain(), wet = ctx.createGain();
    pre.connect(dry); dry.connect(filters[0]);
    const split = ctx.createChannelSplitter(2), right = ctx.createGain(), side = ctx.createGain();
    right.gain.value = -1;
    side.channelCount = 1; side.channelCountMode = 'explicit';
    pre.connect(split);
    split.connect(side, 0); split.connect(right, 1); right.connect(side);
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 120;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 120;
    const merge = ctx.createChannelMerger(2), kOut = ctx.createGain();
    side.connect(hp); hp.connect(merge, 0, 0); hp.connect(merge, 0, 1);
    merge.connect(kOut); pre.connect(lp); lp.connect(kOut);
    kOut.connect(wet); wet.connect(filters[0]);
    G = { ctx, filters, gain, analyser, inG, outG, dry, wet, mainG, mainD, extras: new Map(), gainOf: el => (el === AUDS[0] ? inG : outG) };
    applyKaraoke(true);
    applyEq();
    applyGain();
    applySink(true);
    applyMulti();
  } catch (e) {
    console.error(e);
  }
  return G;
}

function applyEq() {
  if (!G) return;
  G.filters.forEach((f, i) => f.gain.setTargetAtTime(PB.eqOn ? PB.eq[i] : 0, G.ctx.currentTime, 0.03));
  applyGain();
}

function rgDb(t) {
  if (!t || PB.rg === 'off') return 0;
  const v = PB.rg === 'album' ? (t.rg_album ?? t.rg_track) : (t.rg_track ?? t.rg_album);
  return v == null ? 0 : v + (+PB.rgPre || 0);
}

function applyGain() {
  if (!G) return;
  // イコライザーで持ち上げた分だけ全体を下げて、音割れを防ぐ
  const eqHead = PB.eqOn ? Math.max(0, ...PB.eq) : 0;
  const cur = S.byId.get(S.queue[S.qi]);
  // ReplayGain ＋ 曲ごとの音量調整 − イコライザーで持ち上げた分
  const db = Math.min(12, rgDb(cur) + (cur?.vol_adj || 0)) - eqHead;
  G.gain.gain.setTargetAtTime(Math.pow(10, db / 20), G.ctx.currentTime, 0.05);
}

async function applySink(quiet = false) {
  const id = PB.sinkId || '';
  try {
    if (G && G.ctx.setSinkId) await G.ctx.setSinkId(id);
    else if (audio.setSinkId) for (const el of AUDS) await el.setSinkId?.(id);
    return true;
  } catch (e) {
    if (!quiet || id) toast(`再生機器「${PB.sinkLabel || id}」が見つからないので、Windows の既定の機器で鳴らします`, true);
    if (id) {
      PB.sinkId = ''; PB.sinkLabel = ''; savePB();
      try { if (G?.ctx.setSinkId) await G.ctx.setSinkId(''); else await audio.setSinkId?.(''); } catch { /* 既定に戻せないことはない */ }
    }
    return false;
  }
}

// 同時に鳴らす（このパソコンにつないだ別の機器。例：スピーカー＋Bluetooth のヘッドホン）
// 同じ音（EQ・音量のあと）を MediaStream にして、機器ごとの <audio> から出す。機器ごとに音量と「遅らせる」を持つ
const multiFail = new Set();   // 今は鳴らせない機器（抜かれた など）
const multiOn = () => PB.multi.filter(m => m.id && m.id !== (PB.sinkId || ''));
async function applyMulti() {
  if (!G) return;
  const t = G.ctx.currentTime, many = multiOn().length > 0;
  G.mainG.gain.setTargetAtTime(many ? PB.mainVol : 1, t, 0.03);
  G.mainD.delayTime.setTargetAtTime(many ? PB.mainDelay / 1000 : 0, t, 0.05);
  const want = new Map(multiOn().filter(m => !multiFail.has(m.id)).map(m => [m.id, m]));
  for (const [id, x] of G.extras) {
    if (want.has(id)) continue;
    x.el.pause(); x.el.srcObject = null; x.g.disconnect(); G.extras.delete(id);
  }
  for (const [id, m] of want) {
    let x = G.extras.get(id);
    if (!x) {
      const g = G.ctx.createGain(), d = G.ctx.createDelay(1), dest = G.ctx.createMediaStreamDestination();
      G.analyser.connect(g); g.connect(d); d.connect(dest);
      const el = new Audio();
      el.srcObject = dest.stream;
      x = { g, d, el };
      G.extras.set(id, x);
      try { await el.setSinkId(id); } catch {
        g.disconnect(); G.extras.delete(id); multiFail.add(id);
        toast(`「${m.label || '機器'}」が見つからないので、同時に鳴らすのを休みます（つなぎ直すと戻ります）`, true);
        continue;
      }
      el.play().catch(() => { /* 再生を始めたときにもう一度 */ });
    }
    x.g.gain.setTargetAtTime(m.vol ?? 1, t, 0.03);
    x.d.delayTime.setTargetAtTime((m.delay || 0) / 1000, t, 0.05);
  }
}

function renderMultiPane() {
  const box = $('#multiPane');
  if (!box) return;
  const on = multiOn();
  if (!on.length || casting()) { box.innerHTML = ''; return; }
  const row = (key, name, vol, delay, extra) => `<div class="mp-row" data-mk="${esc(key)}">
    <span class="nm" title="${esc(name)}">${esc(name)}</span>
    <input type="range" min="0" max="100" step="1" value="${Math.round((vol ?? 1) * 100)}" data-mv title="この機器の音量">
    <label class="mp-delay" title="この機器の音を遅らせる（ミリ秒）"><input type="number" min="0" max="1000" step="10" value="${delay || 0}" data-md>ms</label>
    ${extra ? '<button class="ghost" data-mx title="同時に鳴らすのをやめる">✕</button>' : '<span class="mp-x"></span>'}</div>`;
  box.innerHTML = '<div class="cast-sec">同時に鳴らす機器ごとの音量・遅らせる</div>' +
    row('', PB.sinkId ? PB.sinkLabel : 'Windows の既定の機器', PB.mainVol, PB.mainDelay, false) +
    on.map(m => row(m.id, (m.label || '機器') + (multiFail.has(m.id) ? '（つながっていません）' : ''), m.vol, m.delay, true)).join('') +
    '<p class="muted cast-note">再生バーの音量は、全部の機器をまとめて上下します。Bluetooth は音が遅れて届くので、ずれて聞こえるときは<b>ほかの機器</b>の「ms」を増やしてそろえます（目安 100〜300）。</p>';
}

async function listOutputs(askNames) {
  const get = async () => (await navigator.mediaDevices.enumerateDevices())
    .filter(d => d.kind === 'audiooutput' && d.deviceId && !['default', 'communications'].includes(d.deviceId));
  let outs = await get();
  if (askNames && (!outs.length || !outs[0].label)) {
    // 名前を出すにはマイクの許可が要る（アプリが自分の画面にだけ許可する）。すぐ止めるので録音はしない
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach(t => t.stop());
      outs = await get();
    } catch { /* 名前なしで続ける */ }
  }
  return outs;
}

async function renderPlaybackSettings() {
  // 再生機器
  const sel = $('#sinkSelect');
  let outs = [];
  try { outs = await listOutputs(true); } catch { /* 一覧が取れない */ }
  sel.innerHTML = '<option value="">Windows の既定の機器</option>' + outs.map((d, i) =>
    `<option value="${esc(d.deviceId)}">${esc(d.label || `機器 ${i + 1}`)}</option>`).join('');
  if (PB.sinkId && !outs.some(d => d.deviceId === PB.sinkId)) {
    sel.insertAdjacentHTML('beforeend', `<option value="${esc(PB.sinkId)}">${esc(PB.sinkLabel || '前に選んだ機器')}（今はつながっていません）</option>`);
  }
  sel.value = PB.sinkId || '';
  $('#sinkNote').textContent = outs.length && !outs[0].label
    ? '機器の名前が読めませんでした（Windows の「プライバシー → マイク」で、デスクトップ アプリのマイクを許可すると名前が出ます）' : '';
  // 音量をそろえる
  $('#rgMode').value = PB.rg;
  $('#rgPre').value = PB.rgPre;
  const withRg = S.allTracks.filter(t => t.rg_track != null || t.rg_album != null).length;
  $('#rgNote').textContent = `ReplayGain の情報がある曲：${withRg} / ${S.allTracks.length}曲` +
    (withRg ? '' : '（下の測定ボタンから ReplayGain を書き込めます）');
  try {
    const rg = await api('/api/replaygain/status');
    $('#rgainPath').value = rg.path || '';
    $('#rgainNote').textContent = rg.available
      ? `測定エンジン：${rg.executable}`
      : 'rsgain が見つかりません。上の公式配布ページから入手し、rsgain.exe の場所を指定してください。';
    $('#rgainScan').disabled = !rg.available || !S.allTracks.some(t => t.rg_track == null);
  } catch { /* status is optional */ }
  $('#resumePlay').checked = PB.resume;
  renderScrobble();
  $('#xfSel').value = String(PB.xfade || 0);
  $('#xfAlbum').checked = PB.xfAlbum !== false;
  $('#xfAlbum').disabled = !+PB.xfade;
  $('#gapless').checked = PB.gapless !== false;
  $('#lyricsOnline').checked = PB.lyricsOnline !== false;
}
$('#mouseSide').onchange = e => { PB.mouseSide = e.target.value; savePB(); };
$('#setBack').onchange = e => { PB.setBack = e.target.value; savePB(); };
$('#lyricsOnline').onchange = e => { PB.lyricsOnline = e.target.checked; savePB(); lyrCache.clear(); S.lyr = null; };
$('#tagQuickEditLock').onchange = e => {
  PB.tagQuickEditLock = e.target.checked;
  savePB();
  const box = $('.tag-labels', $('#panelBody'));
  if (S.panel === 'tags' && T && !S.tagEdit && box) renderTagLabels(box, T.ids);
  const id = S.queue[S.qi];
  if (id) for (const info of [$('#npInfo'), $('#queueInfo')]) {
    if (!info) continue;
    const labels = $('.tag-labels', info);
    if (labels) renderTagLabels(labels, [id], false);
  }
};

// イコライザーは再生バーの「EQ」から開く
function renderEqPanel() {
  $('#eqOn').checked = PB.eqOn;
  $('#eqKara').checked = !!PB.karaoke;
  if (PB.eqPreset !== 'custom' && !eqPresetInfo(PB.eqPreset)) PB.eqPreset = 'custom';
  $('#eqPreset').innerHTML = Object.entries(EQ_PRESETS).map(([k, [l]]) => `<option value="${k}">${l}</option>`).join('') +
    (PB.eqUser.length ? `<optgroup label="自分のプリセット">${PB.eqUser.map(u => `<option value="u:${u.id}">${esc(u.name)}</option>`).join('')}</optgroup>` : '') +
    '<option value="custom">自分で調整（保存していない）</option>';
  $('#eqPreset').value = PB.eqPreset;
  renderEqActions();
  renderEqBands();
}
// 「名前を付けて保存」と、自分のプリセットの「上書き・名前を変える・消す」
function renderEqActions() {
  const cur = eqPresetInfo(PB.eqPreset);
  const from = PB.eqPreset === 'custom' && eqPresetInfo(PB.eqFrom)?.user;
  $('#eqActs').innerHTML = `<button class="ghost" data-eqa="save" title="今の帯の設定に名前を付けて、プルダウンに足す">名前を付けて保存…</button>`
    + (from ? `<button class="ghost" data-eqa="over" title="変えた帯の設定で「${esc(from.name)}」を上書きする">「${esc(from.name)}」に上書き</button>` : '')
    + (cur?.user ? `<button class="ghost" data-eqa="rename">名前を変える…</button><button class="ghost" data-eqa="del">消す</button>` : '');
}
$('#eqActs').onclick = async e => {
  const a = e.target.closest('[data-eqa]')?.dataset.eqa;
  if (!a) return;
  const cur = eqPresetInfo(PB.eqPreset)?.user;
  if (a === 'save') {
    const base = eqPresetInfo(PB.eqPreset)?.name;
    let name = await askText('このイコライザーの設定に名前を付けてください', PB.eqPreset !== 'custom' && !EQ_PRESETS[PB.eqPreset] ? base : `自分の設定 ${PB.eqUser.length + 1}`, '保存');
    if (!name) return;
    name = name.slice(0, 40);
    const same = PB.eqUser.find(u => u.name === name);
    if (same) {
      if (!(await ask(`「${name}」はもうあります。上書きしますか？`, '上書きする'))) return;
      same.eq = PB.eq.slice(); PB.eqPreset = 'u:' + same.id;
    } else {
      const id = Math.max(0, ...PB.eqUser.map(u => u.id)) + 1;
      PB.eqUser.push({ id, name, eq: PB.eq.slice() });
      PB.eqPreset = 'u:' + id;
    }
    toast(`イコライザー「${name}」を保存しました`);
  } else if (a === 'over') {
    const u = eqPresetInfo(PB.eqFrom)?.user; if (!u) return;
    u.eq = PB.eq.slice(); PB.eqPreset = 'u:' + u.id;
    toast(`「${u.name}」を上書きしました`);
  } else if (a === 'rename' && cur) {
    const name = await askText('新しい名前', cur.name, '変える');
    if (!name) return;
    cur.name = name.slice(0, 40);
  } else if (a === 'del' && cur) {
    if (!(await ask(`イコライザー「${cur.name}」を消しますか？（今の音はそのまま）`, '消す'))) return;
    PB.eqUser = PB.eqUser.filter(u => u !== cur);
    PB.eqPreset = 'custom';
  }
  PB.eqFrom = null;
  savePB(); renderEqPanel();
};

function toggleEq(open = $('#eqPop').hidden) {
  $('#eqPop').hidden = !open;
  if (open) { $('#castPop').hidden = true; $('#outPop').hidden = true; }
  $('#btnEq').classList.toggle('open', open);
  if (open) renderEqPanel();
}
$('#btnEq').onclick = () => { $('#eqPop').classList.remove('in-big'); toggleEq(); };
$('#eqKara').onchange = e => setKaraoke(e.target.checked);
$('#bigRate').onclick = e => { const r = e.currentTarget.getBoundingClientRect(); rateMenu(r.left - 40, r.bottom + 6); };
applyKaraoke(true);
function rateMenu(x, y) {
  showMenu(x, y, RATES.map(v => ({ label: `${v === +PB.rate ? '✓ ' : '　'}${v.toFixed(2).replace(/0$/, '')}×`, fn: () => setRate(v) })));
}
$('#btnRate').onclick = e => {
  const r = e.currentTarget.getBoundingClientRect();
  showMenu(r.left, r.top - 8 - RATES.length * 30, RATES.map(x => ({ label: `${x === +PB.rate ? '✓ ' : '　'}${x.toFixed(2).replace(/0$/, '')}×`, fn: () => setRate(x) })));
};
['loadedmetadata', 'play'].forEach(ev => onAudio(ev, () => { if (audio.playbackRate !== (+PB.rate || 1)) applyRate(); }));
applyRate();
$('#eqClose').onclick = () => toggleEq(false);
document.addEventListener('mousedown', e => {
  if (!$('#eqPop').hidden && !e.target.closest('#eqPop, #btnEq, #bigEq, #ask')) toggleEq(false);
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#eqPop').hidden && !$('#ask').open) toggleEq(false); });

function renderEqBands() {
  const box = $('#eqBands');
  box.classList.toggle('off', !PB.eqOn);
  updateEqBtn();
  box.innerHTML = EQ_FREQS.map((f, i) => `<div>
    <div class="db" data-db="${i}">${PB.eq[i] > 0 ? '+' : ''}${PB.eq[i]}</div>
    <input type="range" min="-12" max="12" step="1" value="${PB.eq[i]}" data-band="${i}">
    <div>${f >= 1000 ? f / 1000 + 'k' : f}</div></div>`).join('');
}

// 「EQ」ボタン：イコライザーかカラオケを使っているとき光らせる
function updateEqBtn() {
  const on = PB.eqOn || PB.karaoke;
  const parts = [PB.eqOn ? `イコライザー：${eqPresetInfo(PB.eqPreset)?.name || '自分で調整'}` : 'イコライザー（使っていない）'];
  if (PB.karaoke) parts.push('カラオケ：オン（Ctrl+K）');
  for (const id of ['#btnEq', '#bigEq']) { const b = $(id); if (!b) continue; b.classList.toggle('on', on); b.title = parts.join('・'); }
}

$('#sinkSelect').onchange = async e => {
  const prev = { id: PB.sinkId, label: PB.sinkLabel };
  PB.sinkId = e.target.value;
  PB.sinkLabel = e.target.selectedOptions[0]?.textContent || '';
  if (await applySink()) { savePB(); toast(`「${PB.sinkId ? PB.sinkLabel : 'Windows の既定の機器'}」で鳴らします`); }
  else { Object.assign(PB, { sinkId: prev.id, sinkLabel: prev.label }); renderPlaybackSettings(); }
  updateCastUI();
};
$('#sinkRefresh').onclick = () => renderPlaybackSettings();
$('#sinkTest').onclick = () => {
  // 選んだ機器から短い音を鳴らす
  const g = ensureGraph();
  if (!g) return;
  g.ctx.resume();
  const o = g.ctx.createOscillator(), v = g.ctx.createGain();
  o.frequency.value = 660;
  v.gain.setValueAtTime(0.0001, g.ctx.currentTime);
  v.gain.exponentialRampToValueAtTime(0.25, g.ctx.currentTime + 0.03);
  v.gain.exponentialRampToValueAtTime(0.0001, g.ctx.currentTime + 0.6);
  o.connect(v).connect(g.ctx.destination);
  o.start(); o.stop(g.ctx.currentTime + 0.65);
};
$('#rgMode').onchange = e => { PB.rg = e.target.value; savePB(); applyGain(); };
$('#rgPre').onchange = e => { PB.rgPre = Math.max(-12, Math.min(12, +e.target.value || 0)); savePB(); applyGain(); };
$('#rgainSave').onclick = async () => {
  try {
    const rg = await api('/api/replaygain/settings', { path: $('#rgainPath').value.trim() });
    $('#rgainNote').textContent = rg.available ? `測定エンジン：${rg.executable}` : 'rsgain が見つかりません。場所を確認してください。';
    $('#rgainScan').disabled = !rg.available;
    toast(rg.available ? 'rsgain の場所を保存しました' : 'rsgain が見つかりません');
  } catch (er) { toast(er.message, true); }
};
$('#rgainScan').onclick = async () => {
  const missing = S.allTracks.filter(t => t.rg_track == null).length;
  if (!missing || !await ask(`ReplayGain がない曲を含むアルバムを測定します。対象アルバムの既存 ReplayGain 値も再計算します。音声データは変更しません。続けますか？（対象 ${missing} 曲以上）`, '測定する')) return;
  try { await api('/api/replaygain/scan', {}); S.jobWatching = true; pollJob(); toast('ReplayGain の測定を始めました'); }
  catch (er) { toast(er.message, true); }
};
$('#eqOn').onchange = e => { PB.eqOn = e.target.checked; savePB(); applyEq(); renderEqBands(); pushRemote(); };
$('#eqPreset').onchange = e => {
  PB.eqPreset = e.target.value;
  const info = eqPresetInfo(PB.eqPreset);
  if (info) PB.eq = info.eq.slice();
  PB.eqOn = true; $('#eqOn').checked = true; PB.eqFrom = null;
  savePB(); applyEq(); renderEqActions(); renderEqBands(); pushRemote();
};
$('#eqReset').onclick = () => { PB.eq = EQ_PRESETS.flat[1].slice(); PB.eqPreset = 'flat'; PB.eqFrom = null; $('#eqPreset').value = 'flat'; savePB(); applyEq(); renderEqActions(); renderEqBands(); };
$('#eqBands').oninput = e => {
  const i = e.target.dataset.band;
  if (i === undefined) return;
  PB.eq[i] = +e.target.value;
  if (PB.eqPreset !== 'custom') { PB.eqFrom = PB.eqPreset; PB.eqPreset = 'custom'; $('#eqPreset').value = 'custom'; renderEqActions(); }
  $(`[data-db="${i}"]`).textContent = (PB.eq[i] > 0 ? '+' : '') + PB.eq[i];
  savePB(); applyEq();
};
$('#resumePlay').onchange = e => { PB.resume = e.target.checked; savePB(); };
// 再生の記録（Last.fm・ListenBrainz）
async function renderScrobble(r = null) {
  try { r = r || await api('/api/scrobble'); } catch { return; }
  const lf = r.lastfm, lb = r.listenbrainz;
  $('#lfState').textContent = lf.linked ? `${lf.user} としてつないでいます` : lf.waiting ? 'ブラウザで許可してから「許可したら押す」' : 'つないでいません';
  $('#lfLink').hidden = lf.linked; $('#lfOn').hidden = !lf.linked;
  $('#lfFinish').hidden = !lf.waiting;
  $('#lfKey').value = lf.key || ''; $('#lfSecret').placeholder = lf.has_secret ? '共有シークレット（入れてあります）' : '共有シークレット';
  $('#lfToggle').checked = lf.on;
  $('#lbState').textContent = lb.has_token ? `${lb.user} としてつないでいます` : 'つないでいません';
  $('#lbLink').hidden = lb.has_token; $('#lbOn').hidden = !lb.has_token;
  $('#lbToggle').checked = lb.on;
  $('#scrobPending').innerHTML = (r.pending ? `まだ送れていない記録：${r.pending}件 <button class="ghost small" id="scrobFlush">今送る</button>` : '')
    + (r.error ? `<br><span class="err-text">${esc(r.error)}</span>` : '');
  $('#scrobFlush')?.addEventListener('click', async () => { try { const x = await api('/api/scrobble/flush', {}); renderScrobble(x); toast(`${x.sent}件送りました`); } catch (e) { toast(e.message, true); } });
}
const scrobOp = async (op, body = {}, msg = '') => {
  try { const r = await api(`/api/scrobble/${op}`, body); renderScrobble(r); if (msg) toast(msg); return r; } catch (e) { toast(e.message, true); }
};
$('#lfBegin').onclick = () => scrobOp('lastfm/begin', { key: $('#lfKey').value, secret: $('#lfSecret').value }, 'ブラウザで Last.fm を開きました。「許可」を押してから、ここの「許可したら押す」を押してください');
$('#lfFinish').onclick = () => scrobOp('lastfm/finish', {}, 'Last.fm とつなぎました');
$('#lfUnlink').onclick = () => scrobOp('lastfm/unlink', {}, 'Last.fm とつなぐのをやめました');
$('#lfToggle').onchange = e => scrobOp('toggle', { service: 'lastfm', on: e.target.checked });
$('#lbLinkBtn').onclick = () => scrobOp('listenbrainz/link', { token: $('#lbToken').value }, 'ListenBrainz とつなぎました');
$('#lbUnlink').onclick = () => scrobOp('listenbrainz/unlink', {}, 'ListenBrainz とつなぐのをやめました');
$('#lbToggle').onchange = e => scrobOp('toggle', { service: 'listenbrainz', on: e.target.checked });
$('#xfSel').onchange = e => { PB.xfade = +e.target.value; savePB(); $('#xfAlbum').disabled = !PB.xfade; };
$('#xfAlbum').onchange = e => { PB.xfAlbum = e.target.checked; savePB(); };
$('#gapless').onchange = e => { PB.gapless = e.target.checked; savePB(); if (!PB.gapless) gapCancel(); };
onAudio('play', () => { const g = ensureGraph(); g?.ctx.resume(); for (const x of g?.extras.values() || []) if (x.el.paused) x.el.play().catch(() => {}); });
navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
  // 同時に鳴らす機器：つなぎ直されたらもう一度
  if (multiFail.size) { multiFail.clear(); applyMulti().then(renderMultiPane); }
  // 選んでいた機器が抜かれたら既定に戻す
  if (!PB.sinkId) return;
  const outs = await listOutputs(false).catch(() => []);
  if (outs.length && !outs.some(d => d.deviceId === PB.sinkId)) applySink();
  if (setOpen() && S.setTab === 'play') renderPlaybackSettings();
});

// ---------- キャスト（テレビなどで再生） ----------

// AirPlay では M4A をサーバーで読めないので、ここ（WebView2）で読み解いて 44.1kHz・16bit の音にして渡す
const pcmReady = new Map(); // 曲 → 読み解き中・済みの Promise
function decodeForAirPlay(t) {
  const key = `${t.id}:${t.mtime}`;
  if (!pcmReady.has(key)) {
    pcmReady.set(key, (async () => {
      toast(`「${tTitle(t)}」を AirPlay 用に読み込んでいます…`);
      const buf = await (await fetch(`/audio/${t.id}`)).arrayBuffer();
      const ab = await new OfflineAudioContext(2, 44100, 44100).decodeAudioData(buf);
      const L = ab.getChannelData(0), R = ab.numberOfChannels > 1 ? ab.getChannelData(1) : L;
      const out = new Int16Array(ab.length * 2);
      for (let i = 0; i < ab.length; i++) {
        out[2 * i] = Math.max(-1, Math.min(1, L[i])) * 32767;
        out[2 * i + 1] = Math.max(-1, Math.min(1, R[i])) * 32767;
      }
      const r = await fetch(`/api/cast/pcm/${t.id}`, {
        method: 'POST', headers: { 'X-MP': '1', 'Content-Type': 'application/octet-stream' }, body: out.buffer,
      });
      if (!r.ok) throw new Error('AirPlay 用の音を渡せませんでした');
    })().catch(e => { pcmReady.delete(key); throw new Error(`「${tTitle(t)}」を読み込めませんでした（${e.message}）`); }));
  }
  return pcmReady.get(key);
}

async function castLoad(t, start, autoplay, seq) {
  try {
    return await api('/api/cast/load', { id: t.id, start, autoplay });
  } catch (e) {
    if (e.message !== 'need_pcm') throw e;
    await decodeForAirPlay(t);
    if (seq !== S.castSeq) return null;
    return api('/api/cast/load', { id: t.id, start, autoplay });
  }
}

// 次に流す曲（AirPlay では曲のあいだを空けずにつなぐ）
function nextQueueIndex() {
  if (!S.queue.length || S.qi < 0) return -1;
  if (S.repeat === 'one') return S.qi;
  return stepIndex(S.qi);
}
async function castHintNext() {
  if (!casting() || S.cast.kind !== 'airplay') return;
  const i = nextQueueIndex();
  const t = i >= 0 ? S.byId.get(S.queue[i]) : null;
  const seq = S.castSeq;
  try {
    let r = await api('/api/cast/next', { id: t ? t.id : null });
    if (r.need_pcm && t) {
      await decodeForAirPlay(t);
      if (seq === S.castSeq && S.queue[nextQueueIndex()] === t.id) r = await api('/api/cast/next', { id: t.id });
    }
  } catch (e) { toast(e.message, true); }
}

// 機器のほうで次の曲へ進んだ（AirPlay のすき間なし再生）。送り直さずに、キューだけ進める
function followCastTrack(tid) {
  let i = -1;
  const ni = nextQueueIndex();
  if (ni >= 0 && S.queue[ni] === tid) i = ni;
  else i = S.queue.indexOf(tid, Math.max(0, S.qi));
  if (i < 0) return;
  S.qi = i;
  S.counted = false;
  updateNow();
  drawRows();
  if (S.panel === 'queue') renderPanel();
  if (S.view === 'nowplaying') render();
  saveState();
  castHintNext();
}

S.cast = null;
S.castSt = {};
let castTimer = null;
let castDevices = null;

// キャストのアイコン（Material Icons の cast / cast_connected）
const CAST_ICON = {
  off: 'M1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm0-4v2c4.97 0 9 4.03 9 9h2c0-6.08-4.93-11-11-11zm20-7H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z',
  on: 'M1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm18-7H5v1.63c3.96 1.28 7.09 4.41 8.37 8.37H19V7zM1 10v2c4.97 0 9 4.03 9 9h2c0-6.08-4.93-11-11-11zm20-7H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z',
};
const shortLabel = l => (l || '').replace(/\s*\(.*\)\s*$/, '');

function updateCastUI() {
  // キャストのボタン：つないでいる機器
  const b = $('#btnCast');
  b.classList.toggle('on', casting());
  $('#castIcon path').setAttribute('d', casting() ? CAST_ICON.on : CAST_ICON.off);
  $('#castName').textContent = casting() ? S.cast.name : '';
  b.title = casting() ? `「${S.cast.name}」へキャスト中（押すと切り替え・やめる）` : 'テレビなどで再生（キャスト）';
  // スピーカーのボタン：このパソコンで鳴らす機器（既定以外を選んでいるときだけ名前を出す）
  const o = $('#btnOut');
  o.classList.toggle('dim', casting());
  $('#outName').textContent = casting() ? '' : (PB.sinkId ? shortLabel(PB.sinkLabel) : '') + ((n => n ? ` ＋${n}` : '')(multiOn().filter(m => !multiFail.has(m.id)).length));
  o.title = `このパソコンで鳴らす機器：${PB.sinkId ? PB.sinkLabel : 'Windows の既定の機器'}${casting() ? '（今はキャスト中）' : ''}`;
  $('#bigCast').textContent = casting() ? `${S.cast.name}へキャスト中` : '';
  $('#btnEq').disabled = casting();  // イコライザー・音量をそろえるは、このパソコンで鳴らすときだけ
  if (!$('#castPop').hidden) renderCastList();
  if (!$('#outPop').hidden) renderOutList();
}

let localOuts = [];
function outIcon(label) {
  const l = (label || '').toLowerCase();
  return /tv|hdmi|nvidia|display|モニター/.test(l) ? '🖥' : /bluetooth|echo|alexa|headphone|ヘッドホン|イヤホン|buds|airpods/.test(l) ? '🎧' : '🔈';
}

function renderOutList() {
  // このパソコンから鳴らす機器（スピーカー・HDMI のテレビ・Bluetooth の Echo など）
  $('#outList').innerHTML = [{ deviceId: '', label: 'Windows の既定の機器' }, ...localOuts].map((d, i) => {
    const on = (PB.sinkId || '') === d.deviceId;
    const also = i && !on && !casting()
      ? `<label class="out-also" title="いつもの機器といっしょに、この機器でも鳴らす"><input type="checkbox" data-also="${i}" ${PB.multi.some(m => m.id === d.deviceId) ? 'checked' : ''}>同時に</label>` : '';
    return `<div class="out-row"><button data-local="${i}" class="${on ? 'on' : ''}"><span class="ic">${i ? outIcon(d.label) : '💻'}</span>
      <span class="nm">${esc(d.label || `機器 ${i}`)}</span>${on ? '<span>✓</span>' : ''}</button>${also}</div>`;
  }).join('') + (casting() ? '<div class="muted" style="padding:6px 10px;font-size:12px">選ぶと、キャストをやめてこのパソコンで鳴らします。</div>' : '');
}

function renderCastList() {
  const check = '<span>✓</span>';
  const off = casting() ? `<button data-off class=""><span class="ic">💻</span><span class="nm">キャストをやめる<small>このパソコンで続きを鳴らす</small></span></button>` : '';
  const net = castDevices === null ? '<div class="muted" style="padding:8px 10px">探しています…</div>'
    : castDevices.length ? castDevices.map((d, i) => {
      const on = casting() && S.cast.id === d.id;
      const how = d.kind === 'airplay' ? 'AirPlay' : 'Google Cast';
      return `<button data-i="${i}" class="${on ? 'on' : ''}"><span class="ic">${d.group ? '🔊' : '📺'}</span>
        <span class="nm">${esc(d.name)}<small>${esc(`${d.model}${d.group ? '（グループ）' : ''} · ${how}`)}</small></span>${on ? check : ''}</button>`;
    }).join('')
      : '<div class="muted" style="padding:8px 10px">見つかりませんでした。機器の電源と、同じ Wi-Fi につながっているかを確かめてください。</div>';
  $('#castList').innerHTML = net + off;
  renderZone();
}

// グループに流しているときの、中のスピーカーごとの音量（グループ全体は再生バーの音量）
let zoneTouched = 0;
function renderZone(force) {
  const box = $('#zonePane');
  const zone = casting() && S.cast.group ? (S.castZone || []) : [];
  if (!zone.length) { box.innerHTML = ''; return; }
  // つまみを動かしている間は書き直さない
  if (!force && (Date.now() - zoneTouched < 1500 || box.contains(document.activeElement) && document.activeElement.type === 'range')) return;
  box.innerHTML = '<div class="cast-sec">スピーカーごとの音量</div>' + zone.map(z => `<div class="mp-row" data-zid="${esc(z.id)}">
    <button class="ghost" data-zmute title="${z.muted ? '消音をやめる' : '消音'}">${z.muted ? '🔇' : '🔈'}</button>
    <span class="nm" title="${esc(z.name)}">${esc(z.name)}</span>
    <input type="range" min="0" max="100" step="1" value="${Math.round((z.level ?? 0) * 100)}" data-zv>
    <span class="mp-pct">${Math.round((z.level ?? 0) * 100)}</span></div>`).join('') +
    '<p class="muted cast-note">再生バーの音量はグループ全体（それぞれの音量の比率を保ったまま上下）。ここでは 1 台ずつ変えます。</p>';
}
async function loadZone() {
  if (!(casting() && S.cast.group)) { S.castZone = []; renderZone(true); return; }
  try { S.castZone = (await api('/api/cast/members')).members; } catch { S.castZone = []; }
  renderZone(true);
}
let zoneTimer = 0;
$('#zonePane').addEventListener('input', e => {
  if (!e.target.matches('[data-zv]')) return;
  const id = e.target.closest('[data-zid]').dataset.zid, level = +e.target.value / 100;
  zoneTouched = Date.now();
  e.target.nextElementSibling.textContent = e.target.value;
  const z = (S.castZone || []).find(x => x.id === id);
  if (z) z.level = level;
  clearTimeout(zoneTimer);
  zoneTimer = setTimeout(() => api('/api/cast/member-volume', { id, level }).catch(err => toast(err.message, true)), 150);
});
$('#zonePane').addEventListener('click', async e => {
  const b = e.target.closest('[data-zmute]');
  if (!b) return;
  const id = b.closest('[data-zid]').dataset.zid, z = (S.castZone || []).find(x => x.id === id);
  try { S.castZone = (await api('/api/cast/member-volume', { id, muted: !z?.muted })).members; } catch (err) { toast(err.message, true); }
  renderZone(true);
});

function toggleOutPop(open = $('#outPop').hidden) {
  $('#outPop').hidden = !open;
  if (open) {
    toggleEq(false);
    toggleCastPop(false);
    renderOutList();
    renderMultiPane();
    listOutputs(true).then(o => { localOuts = o; renderOutList(); }).catch(() => {});
  }
}
$('#btnOut').onclick = () => { $('#outPop').classList.remove('in-big'); toggleOutPop(); };
$('#outClose').onclick = () => toggleOutPop(false);
document.addEventListener('mousedown', e => {
  if (!$('#outPop').hidden && !e.target.closest('#outPop, #btnOut, #bigOut')) toggleOutPop(false);
});
$('#outList').onclick = async e => {
  const lb = e.target.closest('[data-local]');
  if (!lb) return;
  const d = [{ deviceId: '', label: '' }, ...localOuts][+lb.dataset.local];
  toggleOutPop(false);
  if (casting()) await stopCast(true);
  PB.sinkId = d.deviceId;
  PB.sinkLabel = d.label;
  if (await applySink()) { savePB(); toast(`「${d.deviceId ? d.label : 'Windows の既定の機器'}」で鳴らします`); }
  await applyMulti();
  updateCastUI();
};
$('#outList').addEventListener('change', async e => {
  const c = e.target.closest('[data-also]');
  if (!c) return;
  const d = localOuts[+c.dataset.also - 1];
  if (!d) return;
  if (c.checked) {
    if (!PB.multi.some(m => m.id === d.deviceId)) PB.multi.push({ id: d.deviceId, label: d.label, vol: 1, delay: 0 });
  } else PB.multi = PB.multi.filter(m => m.id !== d.deviceId);
  multiFail.delete(d.deviceId);
  savePB();
  ensureGraph();
  await applyMulti();
  renderMultiPane();
  updateCastUI();
  if (c.checked) toast(`「${d.label}」でも鳴らします`);
});
let multiSave = 0;
$('#multiPane').addEventListener('input', e => {
  const r = e.target.closest('.mp-row');
  if (!r) return;
  const m = r.dataset.mk ? PB.multi.find(x => x.id === r.dataset.mk) : null;
  if (e.target.matches('[data-mv]')) { const v = +e.target.value / 100; if (m) m.vol = v; else PB.mainVol = v; }
  if (e.target.matches('[data-md]')) { const v = Math.max(0, Math.min(1000, Math.round(+e.target.value || 0))); if (m) m.delay = v; else PB.mainDelay = v; }
  applyMulti();
  clearTimeout(multiSave); multiSave = setTimeout(savePB, 300);
});
$('#multiPane').addEventListener('click', async e => {
  const b = e.target.closest('[data-mx]');
  if (!b) return;
  PB.multi = PB.multi.filter(m => m.id !== b.closest('.mp-row').dataset.mk);
  savePB();
  await applyMulti();
  renderMultiPane(); renderOutList(); updateCastUI();
});

async function findCastDevices() {
  castDevices = null;
  renderCastList();
  try { castDevices = (await api('/api/cast/devices')).devices; } catch (e) { castDevices = []; toast(e.message, true); }
  renderCastList();
}

function toggleCastPop(open = $('#castPop').hidden) {
  $('#castPop').hidden = !open;
  if (open) {
    toggleEq(false);
    toggleOutPop(false);
    renderCastList();
    loadZone();
    if (castDevices === null || !castDevices.length) findCastDevices();
  }
}
$('#btnCast').onclick = () => { $('#castPop').classList.remove('in-big'); toggleCastPop(); };
$('#castClose').onclick = () => toggleCastPop(false);
$('#castRescan').onclick = findCastDevices;
document.addEventListener('mousedown', e => {
  if (!$('#castPop').hidden && !e.target.closest('#castPop, #btnCast, #bigCastBtn')) toggleCastPop(false);
});
$('#castList').onclick = async e => {
  if (e.target.closest('[data-off]')) { toggleCastPop(false); await stopCast(true); return; }
  const b = e.target.closest('[data-i]');
  if (!b) return;
  const i = +b.dataset.i;
  const dev = castDevices[i];
  if (casting() && S.cast.id === dev.id) { toggleCastPop(false); return; }
  toggleCastPop(false);
  await startCast(dev);
};

async function startCast(dev) {
  const pos = curTime();
  const playing = isPlaying();
  if (casting()) await stopCast(false);
  toast(`「${dev.name}」につないでいます…`);
  let st;
  try {
    st = await api('/api/cast/connect', { device: dev });
  } catch (e) { toast(e.message, true); return; }
  audio.pause();
  S.localVol = $('#volume').value;
  // 音量のつまみは、すぐに機器の音量に（PC の音量のまま触って大きな音にならないように）
  if (st && st.volume != null) { $('#volume').value = Math.round(st.volume * 100); updateVolIcon(); }
  S.cast = dev;
  S.castSt = {};
  updateCastUI();
  if (S.qi >= 0) playCurrent(playing || !audio.src, pos);
  toast(`「${dev.name}」で再生します`);
  pollCast();
}

async function stopCast(resumeHere) {
  const pos = curTime();
  const playing = isPlaying();
  clearTimeout(castTimer);
  S.castSeq = (S.castSeq || 0) + 1;
  try { await api('/api/cast/disconnect', {}); } catch { /* もう切れている */ }
  S.cast = null;
  S.castSt = {};
  S.castZone = [];
  if (S.localVol !== undefined) { $('#volume').value = S.localVol; setVolume(); updateVolIcon(); }
  updateCastUI();
  if (S.qi >= 0) playCurrent(resumeHere && playing, pos);
  else setPlayingUI(false);
}

async function pollCast() {
  clearTimeout(castTimer);
  if (!casting()) return;
  let st;
  try { st = await api('/api/cast/status'); } catch { castTimer = setTimeout(pollCast, 2000); return; }
  if (!casting()) return;
  if (!st.connected) {
    toast(st.error || `「${S.cast.name}」とのつながりが切れました`, true);
    const pos = curTime();
    S.cast = null; S.castSt = {};
    updateCastUI();
    if (S.qi >= 0) playCurrent(false, pos);
    return;
  }
  if (!S.castLoading) S.castSt = st;
  if (st.zone?.length) { S.castZone = st.zone; if (!$('#castPop').hidden) renderZone(); }
  // 機器の音量を音量のつまみに出す（さわっている間は動かさない）
  if (st.volume != null && Date.now() - (S.volTouched || 0) > 1500) { $('#volume').value = Math.round(st.volume * 100); updateVolIcon(); }
  if (!S.castLoading && st.state === 'PLAYING' && st.track_id != null && st.track_id !== S.queue[S.qi]) {
    followCastTrack(st.track_id);
  }
  if (!S.castLoading) {
    setPlayingUI(['PLAYING', 'BUFFERING'].includes(st.state));
    onProgress(st.time || 0, st.duration || curDur());
    if (st.error && st.error !== S.lastCastErr) { S.lastCastErr = st.error; toast(st.error, true); }
    // 曲が終わったら次の曲を送る
    const key = `${st.track_id}:${S.castSeq}`;
    if (st.state === 'IDLE' && st.idle_reason === 'FINISHED' && st.track_id === S.queue[S.qi] && S.castEnded !== key) {
      S.castEnded = key;
      completeListenEvent();
      next(true);
    } else if (st.state === 'IDLE' && st.idle_reason === 'CLOSED' && S.castEnded !== 'closed') {
      S.castEnded = 'closed';
      toast(`「${S.cast.name}」でほかのものが再生されたので、キャストを終わりました`);
      S.cast = null; S.castSt = {};
      updateCastUI();
      api('/api/cast/disconnect', {}).catch(() => {});
      setPlayingUI(false);
      return;
    }
  }
  castTimer = setTimeout(pollCast, 1000);
}

// ---------- 大きいジャケットで再生 ----------

function openBig(open = $('#big').hidden) {
  $('#big').hidden = !open;
  if (open) { toggleEq(false); toggleCastPop(false); updateBig(); bigIdle(); ensureLyrics(); applyFx(); }
  else if (S.bigFull) toggleFullscreen(false);
}

function updateBig() {
  if ($('#big').hidden) return;
  const t = S.byId.get(S.queue[S.qi]);
  const full = trackArt(t, 'cover');
  $('#bigArt').innerHTML = full ? `<img src="${full}" alt="">` : '♪';
  $('#bigBg').style.backgroundImage = full ? `url("${trackArt(t)}")` : 'none';
  extractFxPalette(full);
  $('#bigTitle').textContent = t ? tTitle(t) : '再生している曲はありません';
  $('#bigArtist').textContent = t ? tArtist(t) : '';
  $('#bigAlbum').textContent = t ? [t.album, t.year && String(t.year).slice(0, 4)].filter(Boolean).join(' · ') : '';
  const nx = S.queue.slice(S.qi + 1, S.qi + 4).map(id => S.byId.get(id)).filter(Boolean);
  $('#bigNext2').innerHTML = nx.length ? '次に再生<br>' + nx.map(x => `${esc(tTitle(x))} <span style="opacity:.7">— ${esc(tArtist(x))}</span>`).join('<br>') : '';
  setPlayingUI(isPlaying());
  updateBigProgress(curTime(), curDur());
}

function updateBigProgress(cur, d) {
  if ($('#big').hidden) return;
  $('#bigBar').style.width = d ? `${Math.min(100, cur / d * 100)}%` : '0';
  $('#bigCur').textContent = timeDisplayMode === 1 ? '' : fmt(cur);
  $('#bigDur').textContent = timeDisplayMode === 0 ? fmt(d) : `${d ? '−' : ''}${fmt(Math.max(0, d - cur))}`;
  const label = ['経過時間・曲の長さ', '残り時間', '経過時間・残り時間'][timeDisplayMode];
  $('#bigCur').title = $('#bigDur').title = `時間表示：${label}（クリックで切替）`;
}

async function toggleFullscreen(on = !S.bigFull) {
  S.bigFull = on;
  // アプリのウィンドウを全画面に（ブラウザで開いているときはブラウザの全画面。
  // ブラウザから送ると、裏で開いているアプリのウィンドウのほうが全画面になってしまう）
  if (window.pywebview) {
    try {
      const r = await api('/api/window/fullscreen', { on });
      if (r.ok) return;
    } catch { /* 使えない */ }
  }
  try {
    if (on && !document.fullscreenElement) await document.documentElement.requestFullscreen();
    if (!on && document.fullscreenElement) await document.exitFullscreen();
  } catch { /* 使えない */ }
}

let bigIdleTimer;
function bigIdle() {
  // しばらく動かさないと、マウスと上のボタンを隠す
  $('#big').classList.remove('idle');
  clearTimeout(bigIdleTimer);
  bigIdleTimer = setTimeout(() => $('#big').classList.add('idle'), 3000);
}
$('#big').addEventListener('mousemove', bigIdle);
$('#btnBig').onclick = () => openBig(true);
$('#bigClose').onclick = () => openBig(false);
$('#bigFull').onclick = () => toggleFullscreen();
$('#bigArt').ondblclick = () => toggleFullscreen();
$('#bigPlay').onclick = togglePlay;
$('#bigPrev').onclick = prev;
$('#bigNext').onclick = () => next(false);
// 大きい画面：シャッフル・リピート（下の段の左右）と、上の段の音量・EQ・スリープ
// でかジャケ（ジャケットだけ）：覚えておく
function applyBigJk() {
  $('#big').classList.toggle('jk', !!PB.bigJacket);
  $('#bigJk').classList.toggle('on', !!PB.bigJacket);
}
$('#bigJk').onclick = () => { PB.bigJacket = !PB.bigJacket; savePB(); applyBigJk(); bigIdle(); };
document.addEventListener('keydown', e => {
  if (!$('#big').hidden && e.code === 'KeyJ' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.target.closest?.('input, textarea, select')) $('#bigJk').click();
});
applyBigJk();

let fxFrame = 0, fxFreq = null, fxWave = null, fxPalette = null;
const fxPaletteCache = new Map();

function extractFxPalette(src) {
  if (!src) { fxPalette = null; return; }
  if (fxPaletteCache.has(src)) { fxPalette = fxPaletteCache.get(src); return; }
  const img = new Image();
  img.onload = () => {
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 32;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(img, 0, 0, 32, 32);
      const d = x.getImageData(0, 0, 32, 32).data, bins = new Map();
      for (let i = 0; i < d.length; i += 16) {
        const r = d[i], g = d[i + 1], b = d[i + 2], a = d[i + 3];
        if (a < 180) continue;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        if (max < 20 || max - min < 10) continue;
        const key = `${r >> 4}-${g >> 4}-${b >> 4}`;
        bins.set(key, (bins.get(key) || 0) + 1);
      }
      const colors = [...bins.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
        .map(([key]) => key.split('-').map(v => (+v << 4) + 7))
        .filter(rgb => rgb.reduce((a, v) => a + v, 0) > 90).slice(0, 5)
        .map(rgb => `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`);
      fxPalette = colors.length ? colors : ['#809aff', '#a9bcff', '#d6ddff'];
      fxPaletteCache.set(src, fxPalette);
    } catch { fxPalette = null; }
  };
  img.src = src;
}

function fxAverage(from, to) {
  if (!fxFreq?.length) return 0;
  let sum = 0, n = 0;
  const start = Math.floor(fxFreq.length * from), end = Math.max(start + 1, Math.floor(fxFreq.length * to));
  for (let i = start; i < end && i < fxFreq.length; i++) { sum += fxFreq[i]; n++; }
  return n ? sum / n / 255 : 0;
}

function fxColor(i, count, value) {
  if (PB.fxStyle === 'bands') {
    if (i / count < 0.28) return fxPalette?.[0] || '#ff6878';
    if (i / count < 0.62) return fxPalette?.[1] || '#62d9a4';
    return fxPalette?.[2] || '#809aff';
  }
  if ((PB.fxStyle === 'cover' || PB.fxStyle === 'auto') && fxPalette?.length) return fxPalette[i % fxPalette.length];
  if (PB.fxStyle === 'aurora') return `hsl(${145 + i / count * 110},82%,${42 + value * 28}%)`;
  if (PB.fxStyle === 'rainbow') return `hsl(${i / count * 300 + 200},88%,${48 + value * 22}%)`;
  if (PB.fxStyle === 'sunset') return `hsl(${330 - i / count * 330},88%,${55 + value * 18}%)`;
  if (PB.fxStyle === 'mono') return `rgba(255,255,255,${0.38 + value * 0.62})`;
  if (PB.fxStyle === 'auto') return `hsl(${(performance.now() * 0.018 + i / count * 220) % 360},88%,${48 + value * 26}%)`;
  return i % 3 === 0 ? '#d6ddff' : i % 2 === 0 ? '#a9bcff' : '#809aff';
}

function drawFxSpectrum(x, rect) {
  if (!fxFreq?.length) return;
  const count = rect.width < 700 ? 64 : 96, gap = Math.max(2, rect.width / count * 0.28);
  const barWidth = rect.width / count - gap;
  for (let i = 0; i < count; i++) {
    const p = Math.floor(Math.pow(i / count, 1.8) * (fxFreq.length - 1));
    const value = fxFreq[p] / 255, height = Math.max(3, value * rect.height * 0.58);
    x.fillStyle = fxColor(i, count, value);
    x.beginPath();
    x.roundRect(i * rect.width / count + gap / 2, rect.height - height - rect.height * 0.04, barWidth, height, Math.min(4, barWidth / 2));
    x.fill();
  }
}

function drawFxWave(x, rect) {
  if (!G?.analyser) return;
  if (!fxWave) fxWave = new Uint8Array(G.analyser.fftSize);
  G.analyser.getByteTimeDomainData(fxWave);
  const colors = fxPalette?.length ? fxPalette : ['#ff6878', '#62d9a4', '#809aff'];
  for (let line = 0; line < 3; line++) {
    x.save();
    x.strokeStyle = colors[line % colors.length];
    x.globalAlpha = 0.42;
    x.lineWidth = line === 1 ? 2.4 : 1.2;
    x.beginPath();
    for (let px = 0; px < rect.width; px++) {
      const p = Math.min(fxWave.length - 1, Math.floor(px / rect.width * fxWave.length));
      const v = (fxWave[p] - 128) / 128;
      const py = rect.height * 0.56 + (line - 1) * rect.height * 0.055 + v * rect.height * (line === 1 ? 0.34 : 0.24);
      if (px === 0) x.moveTo(px, py); else x.lineTo(px, py);
    }
    x.stroke();
    x.restore();
  }
}

function drawFxParticles(x, rect) {
  const bass = fxAverage(0, 0.14), mid = fxAverage(0.14, 0.45), treble = fxAverage(0.45, 1);
  const colors = fxPalette?.length ? fxPalette : ['#ff6878', '#62d9a4', '#809aff'];
  const now = performance.now();
  for (let i = 0; i < 90; i++) {
    const band = i % 3, level = [bass, mid, treble][band];
    const px = ((i * 89 + now * (0.012 + band * 0.004)) % (rect.width + 80)) - 40;
    const py = rect.height * (0.18 + ((i * 47) % 70) / 100) - Math.sin(now * 0.0015 + i) * 18 * level;
    x.fillStyle = colors[band % colors.length];
    x.globalAlpha = 0.22 + level * 0.5;
    x.beginPath();
    x.arc(px, py, 2 + level * (8 + i % 5), 0, Math.PI * 2);
    x.fill();
  }
  x.globalAlpha = 1;
}

function drawFxGlow(x, rect) {
  const levels = [fxAverage(0, 0.14), fxAverage(0.14, 0.45), fxAverage(0.45, 1)];
  const colors = fxPalette?.length ? fxPalette : ['#ff6878', '#62d9a4', '#809aff'];
  const spots = [[0.18, 0.64], [0.5, 0.38], [0.82, 0.58]];
  for (let i = 0; i < 3; i++) {
    x.save();
    x.globalAlpha = 0.34 + levels[i] * 0.5;
    x.fillStyle = colors[i % colors.length];
    x.filter = `blur(${24 + levels[i] * 35}px)`;
    x.beginPath();
    x.arc(rect.width * spots[i][0], rect.height * spots[i][1], rect.width * (0.12 + levels[i] * 0.24), 0, Math.PI * 2);
    x.fill();
    x.restore();
  }
}

function drawFxDj(x, rect) {
  const bass = fxAverage(0, 0.14), mid = fxAverage(0.14, 0.45), treble = fxAverage(0.45, 1);
  const colors = fxPalette?.length ? fxPalette : ['#ff6878', '#62d9a4', '#809aff'];
  const cx = rect.width / 2, cy = rect.height * 0.58, now = performance.now();
  x.save();
  x.translate(cx, cy);
  x.rotate(now * 0.00012);
  x.globalAlpha = 0.34 + bass * 0.38;
  x.strokeStyle = colors[0];
  x.lineWidth = 1 + bass * 5;
  for (let r = 80 + bass * 90, i = 0; r < Math.max(rect.width, rect.height) * 0.65; r += 95 + mid * 35, i++) {
    x.beginPath();
    x.ellipse(0, 0, r * (1 + treble * 0.12), r * 0.42, i % 2 ? now * 0.00008 : -now * 0.00008, 0, Math.PI * 2);
    x.stroke();
  }
  x.restore();
  x.save();
  x.globalCompositeOperation = 'screen';
  x.fillStyle = colors[2 % colors.length];
  x.globalAlpha = treble * 0.12;
  x.fillRect(0, 0, rect.width, rect.height);
  x.restore();
}

function applyFx() {
  if (PB.fxMode === 'front') { PB.fxMode = 'back'; savePB(); }
  if (!['off', 'back'].includes(PB.fxMode)) PB.fxMode = 'off';
  if (!['auto', 'cover', 'bands', 'blue', 'aurora', 'rainbow', 'sunset', 'mono'].includes(PB.fxStyle)) PB.fxStyle = 'auto';
  if (!Array.isArray(PB.fxEffects)) PB.fxEffects = ['spectrum'];
  PB.fxEffects = [...new Set(PB.fxEffects.filter(e => ['spectrum', 'wave', 'particles', 'glow', 'dj', 'cover'].includes(e)))];
  $('#big').classList.toggle('fx-back', PB.fxMode === 'back');
  $('#big').classList.toggle('effect-cover', PB.fxEffects.includes('cover'));
  $('#big').classList.toggle('effect-dj', PB.fxEffects.includes('dj'));
  $('#bigSpectrum').hidden = PB.fxMode === 'off' || !PB.fxEffects.some(e => ['spectrum', 'wave', 'particles', 'glow', 'dj'].includes(e));
  $('#bigFx').classList.toggle('on', PB.fxMode !== 'off');
  $('#bigFx').title = `背景エフェクト：${{ off: '非表示', back: 'ジャケットの後ろ' }[PB.fxMode]}（右クリックで選択）`;
  if (PB.fxMode !== 'off') {
    ensureGraph();
    if (G?.analyser) {
      fxFreq = new Uint8Array(G.analyser.frequencyBinCount);
      fxWave = new Uint8Array(G.analyser.fftSize);
    }
  }
  drawFx();
  bigIdle();
}

function drawFx() {
  if (fxFrame) cancelAnimationFrame(fxFrame);
  fxFrame = 0;
  const canvas = $('#bigSpectrum');
  if ($('#big').hidden || PB.fxMode === 'off') return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) { fxFrame = requestAnimationFrame(drawFx); return; }
  const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  const w = Math.round(rect.width * dpr), h = Math.round(rect.height * dpr);
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const x = canvas.getContext('2d');
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.clearRect(0, 0, rect.width, rect.height);
  if (G?.analyser && fxFreq) G.analyser.getByteFrequencyData(fxFreq);
  if (PB.fxEffects.includes('spectrum')) drawFxSpectrum(x, rect);
  if (PB.fxEffects.includes('wave')) drawFxWave(x, rect);
  if (PB.fxEffects.includes('particles')) drawFxParticles(x, rect);
  if (PB.fxEffects.includes('glow')) drawFxGlow(x, rect);
  if (PB.fxEffects.includes('dj')) drawFxDj(x, rect);
  fxFrame = requestAnimationFrame(drawFx);
}

function setFxMode(mode) {
  PB.fxMode = mode;
  savePB();
  applyFx();
}

function setFxEffect(effect) {
  if (!Array.isArray(PB.fxEffects)) PB.fxEffects = [];
  PB.fxEffects = PB.fxEffects.includes(effect) ? PB.fxEffects.filter(e => e !== effect) : [...PB.fxEffects, effect];
  savePB();
  applyFx();
}

function setFxStyle(style) {
  PB.fxStyle = style;
  savePB();
  applyFx();
}

function showFxMenu(button) {
  const r = button.getBoundingClientRect();
  const modes = { off: '非表示', back: 'ジャケットの後ろ' };
  const effects = { spectrum: 'スペクトラム', wave: '波形', particles: 'パーティクル', glow: '光のグラデーション', dj: 'DJ風', cover: 'ジャケットの拡散' };
  const styles = { auto: 'おまかせ', cover: 'ジャケットから', bands: '低・中・高', blue: 'ブルー', aurora: 'オーロラ', rainbow: 'レインボー', sunset: '夕焼け', mono: 'モノクロ' };
  showMenu(r.left - 100, r.bottom + 6, [
    { label: 'エフェクト', sub: Object.entries(effects).map(([effect, label]) => ({ label: `${PB.fxEffects.includes(effect) ? '☑ ' : '☐ '}${label}`, fn: () => setFxEffect(effect) })) },
    { label: '表示位置', sub: Object.entries(modes).map(([mode, label]) => ({ label: `${PB.fxMode === mode ? '✓ ' : '　'}${label}`, fn: () => setFxMode(mode) })) },
    { label: 'デザイン', sub: Object.entries(styles).map(([style, label]) => ({ label: `${PB.fxStyle === style ? '✓ ' : '　'}${label}`, fn: () => setFxStyle(style) })) },
  ]);
}

$('#bigFx').onclick = () => {
  const modes = ['off', 'back'];
  setFxMode(modes[(modes.indexOf(PB.fxMode) + 1) % modes.length]);
};
$('#bigFx').addEventListener('contextmenu', e => {
  e.preventDefault();
  showFxMenu(e.currentTarget);
});
document.addEventListener('keydown', e => {
  if (!$('#big').hidden && e.code === 'KeyW' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.target.closest?.('input, textarea, select')) $('#bigFx').click();
});
applyFx();

$('#bigShuffle').onclick = () => $('#btnShuffle').click();
$('#bigRepeat').onclick = () => $('#btnRepeat').click();
$('#bigMute').onclick = () => $('#btnMute').click();
$('#bigVol').addEventListener('input', e => setVol(+e.target.value));
$('#bigVolWrap').addEventListener('wheel', e => {
  e.preventDefault();
  setVol(+$('#volume').value + (e.deltaY < 0 ? 5 : -5));
  $('#bigVolWrap').classList.add('open');
  clearTimeout(S.bigVolT);
  S.bigVolT = setTimeout(() => $('#bigVolWrap').classList.remove('open'), 1200);
}, { passive: false });
$('#bigEq').onclick = () => {
  const open = $('#eqPop').hidden;
  toggleEq(open);
  $('#eqPop').classList.toggle('in-big', open);
};
$('#bigSleep').onclick = e => {
  const r = e.currentTarget.getBoundingClientRect();
  showMenu(r.left - 140, r.bottom + 6, sleepMenuItems());
};
// 本体の再生バーと表示をそろえる
function syncBigControls() {
  $('#bigShuffle').classList.toggle('on', !!S.shuffle);
  $('#bigRepeat').classList.toggle('on', S.repeat !== 'off');
  $('#bigRepeat').textContent = $('#btnRepeat').textContent;
  $('#bigRepeat').title = $('#btnRepeat').title;
  $('#bigVol').value = $('#volume').value;
  $('#bigVolPct').textContent = $('#volume').value;
  $('#bigVolIcon').innerHTML = $('#volIcon').innerHTML;
  $('#bigMute').classList.toggle('muted', +$('#volume').value === 0);
  $('#bigEq').classList.toggle('on', $('#btnEq').classList.contains('on'));
  $('#bigEq').title = $('#btnEq').title;
  $('#bigSleep').classList.toggle('on', $('#btnSleep').classList.contains('on'));
  $('#bigSleep').title = $('#btnSleep').title;
  // 鳴らす機器・キャスト・ミニプレイヤー：絵と状態を本体のボタンから写す
  for (const [big, src] of [['#bigOut', '#btnOut'], ['#bigCastBtn', '#btnCast'], ['#bigMini', '#btnMini']]) {
    const b = $(big), s = $(src), svg = s.querySelector('svg')?.outerHTML || '';
    if (b.innerHTML !== svg) b.innerHTML = svg;
    b.classList.toggle('on', s.classList.contains('on'));
    b.classList.toggle('dim', s.classList.contains('dim'));
    b.title = s.title;
  }
}
// 大きい画面から開くポップアップは、上のボタンの下に出す
const bigPop = (pop, toggle) => () => { const open = $(pop).hidden; toggle(open); $(pop).classList.toggle('in-big', open); };
$('#bigOut').onclick = bigPop('#outPop', toggleOutPop);
$('#bigCastBtn').onclick = bigPop('#castPop', toggleCastPop);
$('#bigMini').onclick = () => openMini();
$('#bigStop').onclick = stop;
syncBigControls();
// ボタンの見た目が変わったら写す（どこから変えても大きい画面にそろう）
new MutationObserver(() => syncBigControls()).observe($('.player'), { subtree: true, attributes: true, attributeFilter: ['class', 'title'], childList: true, characterData: true });
$('#volume').addEventListener('input', syncBigControls);
setTimeout(syncBigControls);
$('#bigSeek').onclick = e => {
  const r = $('#bigSeek').getBoundingClientRect();
  if (curDur()) seekTo((e.clientX - r.left) / r.width * curDur());
};
$('#bigSeek').addEventListener('pointermove', e => {
  const r = $('#bigSeek').getBoundingClientRect(), ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  const tip = $('#bigSeekPreview');
  tip.textContent = fmt(ratio * curDur()); tip.style.left = `${ratio * r.width}px`; tip.hidden = false;
});
$('#bigSeek').addEventListener('pointerleave', () => { $('#bigSeekPreview').hidden = true; });
document.addEventListener('keydown', e => {
  if (e.key === 'F11') { e.preventDefault(); if ($('#big').hidden) openBig(true); toggleFullscreen(); return; }
  if ($('#big').hidden) return;
  if (e.key === 'Escape') { e.preventDefault(); openBig(false); }
  else if (e.key === 'ArrowRight' && !e.target.closest?.('input')) next(false);
  else if (e.key === 'ArrowLeft' && !e.target.closest?.('input')) prev();
}, true);

// ---------- 再生中・キュー ----------

async function renderNowInfo(t, target = null) {
  const el = target || $('#npInfo');
  if (!el) return;
  el.innerHTML = '<span class="muted">読み込んでいます…</span>';
  let extra = {};
  try { const r = await api(`/api/tracks/${t.id}/info`); extra = r.extra || {}; } catch {}
  const rows = [
    ['タイトル', tTitle(t), 'title'], ['アーティスト', tArtist(t), 'tartist'], ['アルバム', t.album, 'album'],
    ['アルバムアーティスト', t.albumartist, 'artist'], ['作曲者', t.composer, 'composer'], ['作詞者', t.lyricist, 'lyricist'],
    ['ジャンル', t.genre, 'genre'], ['年', t.year, 'year'], ['トラック', t.track], ['ディスク', t.disc],
    ['形式', t.format?.toUpperCase(), 'format'], ['ビットレート', t.bitrate ? `${Math.round(t.bitrate / 1000)} kbps` : ''],
    ['サンプルレート', t.sample_rate ? `${(t.sample_rate / 1000).toFixed(1)} kHz` : ''],
    ['ビット深度', t.bits ? `${t.bits} bit` : ''], ['容量', t.size ? fmtSize(t.size) : ''],
    ['再生時間', t.duration ? fmt(t.duration) : ''], ['ファイル', t.path || t.file, 'file'],
  ].filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '');
  el.innerHTML = `<div class="np-info-head"><span><b>基本情報</b>${isHiRes(t) ? ` <b class="hr" title="ハイレゾ（${esc(qualityText(t))}）">HR</b>` : ''}</span><button class="ghost" data-np-edit>タグを編集</button></div>` +
    `<div class="tag-stars stars" title="評価（同じ★をもう一度押すと消える）">${starsHtml(t.rating)}</div>` +
    '<div class="tag-labels" title="ラベル"></div>' +
    `<dl>${rows.map(([k, v, action]) => `<dt>${esc(k)}</dt><dd>${action
      ? `<button class="np-info-link" data-info-nav="${action}">${esc(String(v))}</button>`
      : esc(String(v))}</dd>`).join('')}</dl>`;
  el.querySelector('[data-np-edit]').onclick = () => openPanel('tags', true, [t.id]);
  renderTagLabels($('.tag-labels', el), [t.id], false);
  $('dl', el).onclick = async e => {
    const b = e.target.closest('[data-info-nav]');
    if (!b) return;
    const action = b.dataset.infoNav;
    if (action === 'file') { reveal(t.id); return; }
    if (el.id === 'queueInfo' && S.panel === 'queue') {
      await closePanel();
      if (S.panel === 'queue') return;
    }
    if (action === 'album') { navigate('album', albumKey(t)); return; }
    if (action === 'title' || action === 'format') {
      S.search = action === 'title' ? `title:=${qv(b.textContent)}` : `format:${qv(b.textContent)}`;
      $('#search').value = S.search;
      navigate('songs');
      return;
    }
    navigate('group', { type: action, value: GROUPERS[action](t) });
  };
  $('.tag-stars', el).onclick = e => {
    const star = e.target.closest('[data-r]');
    if (!star || PB.tagQuickEditLock) return;
    const current = S.byId.get(t.id) || t;
    const rating = (current.rating || 0) === +star.dataset.r ? 0 : +star.dataset.r;
    $('.tag-stars', el).innerHTML = starsHtml(rating);
    setTrackSettings([t.id], { rating });
  };
}

function showNowPlaying(c) {
  S.mode = 'now';
  if (!['queue', 'lyrics', 'info', 'recs'].includes(S.npTab)) S.npTab = 'queue';
  $('#viewTitle').textContent = VIEW_TITLES.nowplaying;
  const t = S.byId.get(S.queue[S.qi]);
  if (!t) { c.innerHTML = '<div class="empty-msg">再生している曲はありません。</div>'; return; }
  c.innerHTML = `<div class="now-view">
    <div class="np-left">
      ${t.vid ? '<div class="np-art np-video" id="npVideoSlot"></div>' : `<div class="np-art">${trackArt(t) ? `<img src="${trackArt(t, 'cover')}" alt="">` : '♪'}</div>`}
      <div>
        <div class="np-title">${esc(tTitle(t))}</div>
        <div class="np-sub">${esc(tArtist(t) || '不明なアーティスト')}<br>${esc(t.album || '')}${t.year ? ' · ' + esc(String(t.year).slice(0, 4)) : ''}<br>
        <span style="font-size:12px">${t.vid ? '動画' :`${esc((t.format || '').toUpperCase())} · ${fmtSize(t.size)}`}${t.genre ? ' · ' + esc(t.genre) : ''}</span></div>
        ${S.videoByTrack?.get(t.id) ? `<div class="mv-btns">${S.videosByTrack.get(t.id).map((v, i) => `<button class="mv-btn" onclick="openVideo('${v.id}')" title="${esc(v.path)}">▶ ${S.videosByTrack.get(t.id).length > 1 ? esc(vLabel(v)) : 'ミュージックビデオを見る'}</button>`).join('')}</div>` : ''}
      </div>
    </div>
    <div class="np-right">
      <div class="np-tabs"><button data-np="queue" class="${S.npTab === 'queue' ? 'on' : ''}">キュー</button><button data-np="lyrics" class="${S.npTab === 'lyrics' ? 'on' : ''}">歌詞</button><button data-np="info" class="${S.npTab === 'info' ? 'on' : ''}">基本情報</button><button data-np="recs" class="${S.npTab === 'recs' ? 'on' : ''}">おすすめ</button></div>
      <div id="npQueue" ${S.npTab === 'queue' ? '' : 'hidden'}></div>
      <div id="npLyrics" class="np-lyrics" ${S.npTab === 'lyrics' ? '' : 'hidden'}><span class="muted">読み込んでいます…</span></div>
      <div id="npInfo" class="np-info" ${S.npTab === 'info' ? '' : 'hidden'}><span class="muted">読み込んでいます…</span></div>
      <div id="npRecs" class="np-recs" ${S.npTab === 'recs' ? '' : 'hidden'}></div>
    </div></div>`;
  renderQueueInto($('#npQueue'));
  if (S.npTab === 'info') renderNowInfo(t);
  if (S.npTab === 'recs') renderRecs(t, $('#npRecs'));
  if (S.npTab === 'queue') renderQueueInto($('#npQueue'));
  $('.np-tabs', c).onclick = e => {
    const b = e.target.closest('[data-np]');
    if (!b) return;
    S.npTab = b.dataset.np;
    S.queueTab = S.npTab;
    $$('.np-tabs button', c).forEach(x => x.classList.toggle('on', x === b));
    $('#npQueue').hidden = S.npTab !== 'queue';
    $('#npLyrics').hidden = S.npTab !== 'lyrics';
    $('#npInfo').hidden = S.npTab !== 'info';
    $('#npRecs').hidden = S.npTab !== 'recs';
    if (S.npTab === 'queue') { delete $('.np-right', c).dataset.qcur; renderQueueInto($('#npQueue')); }
    if (S.npTab === 'info') renderNowInfo(t);
    if (S.npTab === 'recs') renderRecs(t, $('#npRecs'));
    if (S.lrc) { S.lrc.cur = -2; updateLrc(curTime()); }
  };
  getLyrics(t).then(({ text, online }) => {
    const el = $('#npLyrics');
    if (!el || S.queue[S.qi] !== t.id) return;
    renderLyrics(el, t.id, text, online);
  }).catch(() => {});
}

// ---------- おすすめ（この PC の中だけで選ぶ：聴いた記録・プレイリスト・同じアーティスト・ジャンルと年代） ----------
const REC = { cache: new Map(), shuffle: 0 };
const recYear = x => parseInt(String(x.year || '').slice(0, 4), 10) || 0;
const recGenres = x => new Set(normStr(x.genre).split(/[\/;,、・|]+/).map(s => s.trim()).filter(Boolean));
const recArtist = x => normStr(tArtist(x)).trim();
async function renderRecs(t, el) {
  if (!el) return;
  if (!t) { el.innerHTML = '<div class="empty-msg">再生中の曲がありません。</div>'; return; }
  let rel = REC.cache.get(t.id);
  if (!rel) {
    if (!el.firstChild) el.innerHTML = '<span class="muted">探しています…</span>';
    try { rel = await api('/api/related/' + t.id); } catch { rel = { together: [] }; }
    REC.cache.set(t.id, rel);
    if (REC.cache.size > 50) REC.cache.delete(REC.cache.keys().next().value);
  }
  if (!el.isConnected || S.byId.get(S.queue[S.qi]) !== t) return;
  const coming = new Set(S.queue.slice(S.qi));   // これから流れる曲は出さない
  const seen = new Set();
  const take = (arr, n) => {
    const out = [];
    for (const x of arr) {
      if (out.length >= n) break;
      if (!x || x.id === t.id || x.isVideo || x.vid || x.no_play || coming.has(x.id) || seen.has(x.id)) continue;
      seen.add(x.id); out.push(x);
    }
    return out;
  };
  const pop = x => ((x.rating || 0) >= 4 ? 1 : 0) + Math.min(1.5, Math.log10(1 + (x.play_count || 0)));
  const ar = recArtist(t);
  // 同じ点数の中では「入れ替える」ごとに順番を変える（いつも同じ曲ばかりにならないように）
  const jitter = x => (((x.id + 1) * 2654435761 + (t.id + REC.shuffle * 7919) * 40503) >>> 0) % 1000 / 1000;
  const together = take(rel.together.map(r => S.byId.get(r.id)).filter(x => x && (!ar || recArtist(x) !== ar)), 8);   // 同じアーティストは下の欄で
  const same = ar ? take(S.tracks.filter(x => recArtist(x) === ar)
    .sort((a, b) => (a.album === t.album) - (b.album === t.album) || pop(b) + jitter(b) - pop(a) - jitter(a)), 8) : [];
  const g0 = recGenres(t), y0 = recYear(t);
  const similar = take(S.tracks.map(x => {
    if (!x || recArtist(x) === ar) return null;
    let s = 0;
    for (const g of recGenres(x)) if (g0.has(g)) s += 3;
    if (t.composer && x.composer && normStr(x.composer) === normStr(t.composer)) s += 3;
    if (!s) return null;   // ジャンルか作曲者が同じ曲だけ
    const y = recYear(x), d = y0 && y ? Math.abs(y - y0) : 99;
    s += d <= 2 ? 2 : d <= 6 ? 1 : 0;
    return [s + pop(x) + jitter(x) * 2, x];
  }).filter(Boolean).sort((a, b) => b[0] - a[0]).map(p => p[1]), 12);
  const why = [g0.size ? 'ジャンル' : '', t.composer ? '作曲者' : '', y0 ? '年代' : ''].filter(Boolean).join('・');
  const sec = (key, title, note, list) => !list.length ? '' : `<div class="rec-sec" data-rec="${key}">
      <div class="rec-head"><div><b>${esc(title)}</b><small>${esc(note)}</small></div>
        <button class="ghost mini" data-rec-act="next" title="この ${list.length} 曲を、今の曲の次に入れる">次に再生</button>
        <button class="ghost mini" data-rec-act="add" title="この ${list.length} 曲を、キューの最後に足す">キューに足す</button></div>
      ${list.map(x => {
        const art = trackArt(x);
        return `<div class="qitem rec-item" data-id="${x.id}" title="押すとすぐ再生（右クリックでメニュー）">
          ${art ? `<img class="q-art" src="${esc(art)}" alt="" loading="lazy" draggable="false">` : '<span class="q-art q-art-empty">♪</span>'}
          <div class="qi"><div>${esc(tTitle(x))}</div><div class="a">${esc([tArtist(x), x.album].filter(Boolean).join(' — '))}</div></div>
          <span class="muted">${fmt(x.duration)}</span>
          <button class="ghost" data-rec-next title="次に再生">＋</button></div>`;
      }).join('')}</div>`;
  const html = sec('together', 'よく一緒に聴いている曲', 'ほかのアーティスト。この曲の前後に聴いた記録・同じプレイリストから', together)
    + sec('same', `${tArtist(t) || 'このアーティスト'} のほかの曲`, 'ほかのアルバムを先に', same)
    + sec('similar', '似ている曲', `${why || 'ジャンル'}が近いほかのアーティスト`, similar);
  el.innerHTML = html ? html + '<div class="rec-foot"><button class="ghost" data-rec-act="shuffle" title="ほかの候補を出す">⟳ 入れ替える</button><span class="muted">この PC の中の曲・聴いた記録だけで選んでいます</span></div>'
    : `<div class="empty-msg">おすすめを出せる曲が見つかりませんでした。<br><small class="muted">ジャンル・年・アーティストのタグや、聴いた記録が増えると出てきます。</small></div>`;
  const lists = { together, same, similar };
  el.onclick = e => {
    const act = e.target.closest('[data-rec-act]')?.dataset.recAct;
    if (act === 'shuffle') { REC.shuffle++; renderRecs(t, el); return; }
    if (act) { addToQueue(lists[e.target.closest('[data-rec]').dataset.rec].map(x => x.id), act === 'next'); return; }
    const row = e.target.closest('.rec-item');
    if (!row) return;
    const id = +row.dataset.id;
    if (e.target.closest('[data-rec-next]')) { addToQueue([id], true); return; }
    S.queue.splice(S.qi + 1, 0, id); S.qi++;   // すぐ再生（キューの今の曲の次に入れて進む）
    playCurrent();
    saveState();
  };
  el.oncontextmenu = e => {
    const row = e.target.closest('.rec-item');
    if (!row) return;
    e.preventDefault();
    const id = +row.dataset.id;
    showMenu(e.clientX, e.clientY, trackMenu([id], { editTags: async () => { S.sel = new Set([id]); await openPanel('tags'); } }));
  };
}

// ---------- 歌詞（LRC の時刻つきなら、今の行を光らせて送る） ----------

function parseLrc(text) {
  let offset = 0;
  const lines = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const off = raw.match(/^\[offset:\s*([+-]?\d+)\]/i);
    if (off) { offset = +off[1] / 1000; continue; }
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
    if (!stamps.length) continue;
    const words = raw.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of stamps) lines.push({ t: +m[1] * 60 + parseFloat(m[2].replace(':', '.')), text: words });
  }
  if (lines.length < 2) return null;  // 時刻がほとんどなければ、ふつうの歌詞
  lines.forEach(l => { l.t -= offset; });
  return lines.sort((a, b) => a.t - b.t);
}

function shiftLrcTimestamps(text, delta) {
  const original = String(text || '');
  let count = 0, beforeZero = false;
  const shifted = original.replace(/\[(\d{1,3}):(\d{1,2})(?:([.:])(\d{1,3}))?\]/g,
    (stamp, minText, secText, separator, fraction = '') => {
      count++;
      const precision = Math.max(1, fraction.length);
      const unit = 10 ** precision;
      const current = (Number(minText) * 60 + Number(secText)) * unit
        + Number(fraction || 0) * 10 ** (precision - fraction.length);
      const next = current + Math.round(delta * unit);
      if (next < 0) { beforeZero = true; return stamp; }
      const minutes = Math.floor(next / (60 * unit));
      const remainder = next - minutes * 60 * unit;
      const seconds = Math.floor(remainder / unit);
      const decimal = String(remainder % unit).padStart(precision, '0');
      return `[${String(minutes).padStart(minText.length, '0')}:${String(seconds).padStart(secText.length, '0')}${separator || '.'}${decimal}]`;
    });
  return { text: beforeZero ? original : shifted, count, beforeZero };
}

function formatLrcStamp(seconds) {
  const centiseconds = Math.max(0, Math.floor(seconds * 100));
  const minutes = String(Math.floor(centiseconds / 6000)).padStart(2, '0');
  const secs = String(Math.floor(centiseconds % 6000 / 100)).padStart(2, '0');
  const fraction = String(centiseconds % 100).padStart(2, '0');
  return `[${minutes}:${secs}.${fraction}]`;
}

S.lrc = null;
function renderLyrics(el, tid, text, online = null) {
  const lrc = parseLrc(text);
  S.lrc = lrc ? { tid, lines: lrc, cur: -1 } : null;
  const offset = S.byId.get(tid)?.lyrics_offset || 0;
  const controls = lrc || online ? `<div class="lyr-adjust">
    ${lrc ? `<button class="ghost" data-lyr-shift="-0.1" title="歌詞を0.1秒早める">−</button>
      <span class="muted" data-lyr-offset>${offset >= 0 ? '+' : ''}${offset.toFixed(1)}秒</span>
      <button class="ghost" data-lyr-shift="0.1" title="歌詞を0.1秒遅らせる">＋</button>` : ''}
    ${online ? `<span class="lyr-online" title="LRCLIB で見つかりました（${esc(online.matched)}）">
      <span class="muted">LRCLIB</span><button class="ghost" data-lyr-save="${tid}">曲に保存</button></span>` : ''}
  </div>` : '';
  if (lrc) {
    el.classList.add('synced');
    el.dataset.lyricTrack = String(tid);
    el.innerHTML = `${lrc.map((l, i) => `<div class="lrc" data-li="${i}" data-t="${l.t}">${esc(l.text) || '♪'}</div>`).join('')}${controls}`;
  } else {
    el.classList.remove('synced');
    delete el.dataset.lyricTrack;
    el.innerHTML = `${text ? esc(text) : '<span class="muted">歌詞は入っていません。タグの編集の「歌詞」で入れるか、曲と同じ名前の .lrc ファイルを置いてください。</span>'}${controls}`;
  }
  el.onclick = e => {
    const save = e.target.closest('[data-lyr-save]');
    if (save) { saveLyricsToTrack(tid, text); return; }
    const shift = e.target.closest('[data-lyr-shift]');
    if (shift) {
      adjustLyricsOffset(tid, +(S.byId.get(tid)?.lyrics_offset || 0) + +shift.dataset.lyrShift, el);
      return;
    }
    const line = e.target.closest('[data-t]');
    if (line) seekTo(Math.max(0, +line.dataset.t + (S.byId.get(tid)?.lyrics_offset || 0)));
  };
  updateLrc(curTime());
}

async function saveLyricsToTrack(tid, text) {
  const buttons = $$('.np-lyrics [data-lyr-save]').filter(button => button.dataset.lyrSave === String(tid));
  buttons.forEach(button => { button.disabled = true; });
  try {
    await withAudioReleased([tid], async () => {
      const r = await api('/api/tags', { ids: [tid], fields: { lyrics: text } });
      replaceTracks(r.tracks);
    });
    lyrCache.delete(tid);
    toast('歌詞を曲のタグに保存しました');
    buttons.forEach(button => button.closest('.lyr-online')?.remove());
  } catch (e) {
    buttons.forEach(button => { button.disabled = false; });
    toast(e.message, true);
  }
}

const lyricOffsetSaves = new Map();
function adjustLyricsOffset(tid, value, el) {
  const t = S.byId.get(tid);
  if (!t) return;
  const offset = Math.max(-30, Math.min(30, Math.round(value * 10) / 10));
  t.lyrics_offset = offset;
  const label = $('[data-lyr-offset]', el);
  if (label) label.textContent = `${offset >= 0 ? '+' : ''}${offset.toFixed(1)}秒`;
  if (S.lrc?.tid === tid) { S.lrc.cur = -2; updateLrc(curTime()); }
  if (S.lyr?.tid === tid) { S.lyr.cur = -2; updateLyricsUI(curTime()); }

  const previous = lyricOffsetSaves.get(tid) || Promise.resolve();
  const saving = previous.then(async () => {
    const r = await api('/api/tracks/settings', { ids: [tid], values: { lyrics_offset: offset } });
    replaceTracks(r.tracks);
  }).catch(e => toast(e.message, true));
  lyricOffsetSaves.set(tid, saving);
  saving.finally(() => {
    if (lyricOffsetSaves.get(tid) === saving) lyricOffsetSaves.delete(tid);
  });
}

function updateLrc(cur) {
  const L = S.lrc;
  if (!L || L.tid !== S.queue[S.qi]) return;
  const offset = S.byId.get(L.tid)?.lyrics_offset || 0;
  let i = -1;
  for (let k = 0; k < L.lines.length && L.lines[k].t + offset <= cur + 0.15; k++) i = k;
  if (i === L.cur) return;
  L.cur = i;
  const targets = $$('.np-lyrics.synced').filter(el => el.dataset.lyricTrack === String(L.tid));
  targets.forEach(el => {
    $$('.lrc.now', el).forEach(x => x.classList.remove('now'));
    const line = el.querySelector(`[data-li="${i}"]`);
    if (line) {
      line.classList.add('now');
      if (el.getClientRects().length) line.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  });
}

// ---------- 再生バー・大きい画面の歌詞 ----------

S.lyr = null; // { tid, text, lines（時刻つきなら）, cur }
const lyricsWanted = () => PB.lyricsBar || (PB.lyricsBig && !$('#big').hidden) || S.miniLyrics;

// 曲の歌詞：タグ → 同じ名前の .lrc → （設定がオンなら）ネットの LRCLIB の順に探す
const lyrCache = new Map();
async function getLyrics(t) {
  if (lyrCache.has(t.id)) return lyrCache.get(t.id);
  let text = '', online = null;
  try {
    // タグの歌詞と同じ名前の .lrc：時刻つきのほうを先に使う
    const r = await api(`/api/tracks/${t.id}/info`);
    const cands = [r.extra.lyrics, r.lrc].filter(Boolean);
    text = cands.find(x => parseLrc(x)) || cands[0] || '';
  } catch { /* 歌詞なし */ }
  if (!text && PB.lyricsOnline !== false) {
    try {
      const o = await api(`/api/tracks/${t.id}/lyrics-online`);
      if (o.found) { text = o.synced || o.plain; online = o; }
    } catch { /* 探せなかった */ }
  }
  const res = { text, online };
  lyrCache.set(t.id, res);
  return res;
}

async function ensureLyrics() {
  const t = S.byId.get(S.queue[S.qi]);
  if (!t || t.isVideo || !lyricsWanted() || (S.lyr && S.lyr.tid === t.id)) { refreshLyricsUI(); return; }
  S.lyr = { tid: t.id, loading: true };
  const { text } = await getLyrics(t);
  if (S.lyr?.tid !== t.id) return;
  S.lyr = { tid: t.id, text, lines: parseLrc(text), cur: -2 };
  refreshLyricsUI();
}

function refreshLyricsUI() {
  if (S.lyr) S.lyr.cur = -2;
  const bl = $('#bigLyrics');
  if (bl) delete bl.dataset.tid;
  updateLyricsUI(curTime());
}

function updateLyricsUI(cur) {
  $('#btnLyr').classList.toggle('on', !!PB.lyricsBar);
  $('#bigLyr').classList.toggle('on', !!PB.lyricsBig);
  const t = S.byId.get(S.queue[S.qi]);
  const L = S.lyr && t && S.lyr.tid === t.id && !S.lyr.loading ? S.lyr : null;
  let i = -1;
  if (L?.lines) for (let k = 0; k < L.lines.length && L.lines[k].t + (t.lyrics_offset || 0) <= cur + 0.15; k++) i = k;
  if (L && i === L.cur) return;  // 行が変わっていなければ何もしない
  if (L) L.cur = i;
  // ミニプレイヤー：今の行と次の行を送る
  const ml = S.miniLyrics && L?.lines ? [i >= 0 ? (L.lines[i].text || '♪') : '', L.lines[i + 1]?.text || ''] : ['', ''];
  if (ml[0] !== S.miniLine?.[0] || ml[1] !== S.miniLine?.[1]) { S.miniLine = ml; pushRemote(); }
  // 再生バー：アーティスト名のところに今の行
  const sub = $('#nowSub');
  if (PB.lyricsBar && L?.lines && i >= 0) {
    setMarquee(sub, L.lines[i].text || '♪');
    sub.classList.add('lyric');
  } else {
    sub.classList.remove('lyric');
    setMarquee(sub, t ? [tArtist(t), t.album].filter(Boolean).join(' — ') : '');
  }
  // 大きい画面：前の行・今の行・次の行（時刻のない歌詞なら全文）
  const bl = $('#bigLyrics');
  const showBig = PB.lyricsBig && !$('#big').hidden && L && (L.lines || L.text);
  bl.hidden = !showBig;
  $('#bigNext2').hidden = !!showBig;
  if (!showBig) return;
  if (L.lines) {
    if ($('#big').classList.contains('jk')) {
      bl.className = 'big-lyrics';
      bl.innerHTML = L.lines.map((line, k) =>
        `<div class="bl${k === i ? ' now' : ''}" data-li="${k}" data-t="${line.t}">${esc(line.text || '♪')}</div>`
      ).join('');
      bl.onclick = e => {
        const line = e.target.closest('[data-t]');
        if (line) seekTo(Math.max(0, +line.dataset.t + (t.lyrics_offset || 0)));
      };
      requestAnimationFrame(() => {
        const now = bl.querySelector('.bl.now');
        if (now) now.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
      return;
    }
    const at = k => (L.lines[k] ? esc(L.lines[k].text || '♪') : '');
    bl.className = 'big-lyrics';
    bl.innerHTML = `<div class="bl">${at(i - 1)}</div><div class="bl now">${i >= 0 ? at(i) : '…'}</div><div class="bl">${at(i + 1)}</div><div class="bl">${at(i + 2)}</div>`;
  } else if (bl.dataset.tid !== String(L.tid)) {
    bl.className = 'big-lyrics plain';
    bl.textContent = L.text;
    bl.dataset.tid = L.tid;
  }
}

$('#btnLyr').onclick = async () => {
  PB.lyricsBar = !PB.lyricsBar;
  savePB();
  await ensureLyrics();
  if (PB.lyricsBar && S.lyr && !S.lyr.lines) toast('この曲には時刻つきの歌詞がありません（時刻つきの曲になったら出ます）');
};
$('#bigLyr').onclick = async () => {
  PB.lyricsBig = !PB.lyricsBig;
  savePB();
  await ensureLyrics();
  if (PB.lyricsBig && S.lyr && !S.lyr.text) toast('この曲には歌詞がありません');
};

// キューは順番どおりの 1 本のリスト。再生した曲は薄く、再生中は色付き。曲が進んだらそこまでスクロールする
// キューの from 番目の曲を、to 番目の前へ動かす（再生中の場所 S.qi も合わせる）
function moveQueueItem(from, to) {
  const at = to > from ? to - 1 : to;
  const [id] = S.queue.splice(from, 1);
  S.queue.splice(at, 0, id);
  if (from === S.qi) S.qi = at;
  else {
    if (from < S.qi) S.qi--;
    if (at <= S.qi) S.qi++;
  }
}

function renderQueueInto(el) {
  const rightQueue = el === $('#panelBody');
  if (rightQueue) {
    if (S.queueTab === 'lyrics') {
      el.innerHTML = '<div id="queueLyrics" class="np-lyrics"><span class="muted">読み込んでいます…</span></div>';
      const t = S.byId.get(S.queue[S.qi]);
      const lyricEl = $('#queueLyrics');
      if (t) getLyrics(t).then(({ text, online }) => {
        if (lyricEl?.isConnected && S.queue[S.qi] === t.id) renderLyrics(lyricEl, t.id, text, online);
      });
      return;
    }
    if (S.queueTab === 'recs') {
      el.innerHTML = '<div id="queueRecs" class="np-recs"></div>';
      renderRecs(S.byId.get(S.queue[S.qi]), $('#queueRecs'));
      return;
    }
    if (S.queueTab === 'info') {
      el.innerHTML = '<div id="queueInfo" class="np-info"><span class="muted">読み込んでいます…</span></div>';
      const t = S.byId.get(S.queue[S.qi]);
      if (t) renderNowInfo(t, $('#queueInfo'));
      else $('#queueInfo').innerHTML = '<div class="empty-msg">再生中の曲がありません。</div>';
      return;
    }
  }
  if (!S.queue.length) {
    el.innerHTML = '<div class="empty-msg">キューは空です。</div>';
    return;
  }
  const scroller = el.closest('.panel-body, .np-right') || el;
  const keep = scroller.scrollTop;
  if (!el.querySelector('.qitem')) delete scroller.dataset.qcur;   // 開いたばかりなら再生中へ
  const item = (id, i) => {
    const t = S.byId.get(id);
    if (!t) return '';
    const cls = i === S.qi ? ' cur' : i < S.qi ? ' done' : '';
    const art = trackArt(t);
    return `<div class="qitem${cls}" data-i="${i}">
      <span class="qn">${i === S.qi ? '♪' : i + 1}</span>
      ${art ? `<img class="q-art" src="${esc(art)}" alt="" loading="lazy" draggable="false">` : '<span class="q-art q-art-empty">♪</span>'}
      <div class="qi"><div>${t.isVideo ? '<span class="q-mv" title="ミュージックビデオ">MV</span>' : ''}${esc(tTitle(t))}</div><div class="a">${esc(tArtist(t))}</div></div>
      <span class="muted">${fmt(t.duration)}</span>
      <button class="ghost" data-rm title="${i === S.qi ? 'キューから外す（次の曲へ）' : 'キューから外す'}">✕</button></div>`;
  };
  // とても長いキューは、再生中のまわりだけ出す
  const from = Math.max(0, S.qi - 500), to = Math.min(S.queue.length, Math.max(S.qi, 0) + 1500);
  const rest = S.queue.slice(S.qi + 1).reduce((s, id) => s + (S.byId.get(id)?.duration || 0), 0);
  el.innerHTML = `
      <div class="q-head"><span>${S.queue.length}曲 · 残り ${S.queue.length - S.qi - 1}曲（${fmt(rest)}）</span>
      <button class="ghost" data-act="menu" title="キューのほかの操作">⋯</button></div>
    ${from > 0 ? `<div class="muted q-more">前に ${from}曲</div>` : ''}
    ${S.queue.slice(from, to).map((id, k) => item(id, from + k)).join('')}
    ${to < S.queue.length ? `<div class="muted q-more">ほか ${S.queue.length - to}曲</div>` : ''}`;
  const refresh = () => { if (S.panel === 'queue') renderPanel(); if (S.view === 'nowplaying') render(); saveState(); castHintNext(); };
  const clearQueueAfter = () => { S.queue = S.queue.slice(0, S.qi + 1); refresh(); };
  const arrangeQueueAfter = () => {
    const from = Math.max(0, S.qi + 1), rest = S.queue.slice(from);
    const ordered = [];
    const artist = id => normStr(tArtist(S.byId.get(id)));
    const album = id => { const t = S.byId.get(id); return normStr(`${t?.albumartist || t?.artist || ''}|${t?.album || ''}`); };
    while (rest.length) {
      let best = 0, bestScore = Infinity;
      for (let i = 0; i < rest.length; i++) {
        const cand = rest[i], a = artist(cand), al = album(cand), n = ordered.length;
        let score = 0;
        for (let back = 1; back <= Math.min(3, n); back++) {
          if (a && a === artist(ordered[n - back])) score += back === 1 ? 80 : 25 / back;
          if (al && al === album(ordered[n - back])) score += back === 1 ? 120 : 20 / back;
        }
        if (score < bestScore) { best = i; bestScore = score; }
      }
      ordered.push(rest.splice(best, 1)[0]);
    }
    S.queue.splice(from, ordered.length, ...ordered);
    refresh();
    toast('同じアーティスト・アルバムが続きにくい順にしました');
  };
  const showQueueMenu = (x, y) => {
    showMenu(x, y, [
      { label: 'プレイリストにする', fn: () => newPlaylist(S.queue.slice()) },
      { label: '曲順を整える', fn: arrangeQueueAfter, disabled: S.qi < 0 || S.qi >= S.queue.length - 1 },
      { label: '次からを消す', fn: clearQueueAfter, disabled: S.qi < 0 || S.qi >= S.queue.length - 1 },
    ]);
  };
  el.onclick = e => {
    const tab = e.target.closest('[data-qtab]');
    if (tab) {
      S.queueTab = tab.dataset.qtab;
      S.npTab = S.queueTab;
      renderPanel();
      if (S.queueTab === 'lyrics') {
        requestAnimationFrame(() => updateLrc(curTime()));
      }
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'clear') { clearQueueAfter(); return; }
    if (act === 'arrange') { arrangeQueueAfter(); return; }
    if (act === 'menu') {
      const r = e.target.closest('[data-act]').getBoundingClientRect();
      showQueueMenu(r.left - 120, r.bottom + 4);
      return;
    }
    const it = e.target.closest('.qitem');
    if (it && e.target.closest('[data-rm]')) {
      removeQueueAt(+it.dataset.i);
      refresh();
    }
  };
  el.ondblclick = e => {
    const it = e.target.closest('.qitem');
    if (it) { S.qi = +it.dataset.i; playCurrent(true); }
  };
  // 右クリック：ここから再生・キューから外す と、いつもの曲のメニュー（アルバムを開く・エクスプローラーで表示など）
  el.oncontextmenu = e => {
    const it = e.target.closest('.qitem');
    e.preventDefault();
    if (!it) {
      showQueueMenu(e.clientX, e.clientY);
      return;
    }
    const i = +it.dataset.i, id = S.queue[i];
    const remove = () => { removeQueueAt(i); refresh(); };
    const info = () => openPanel('tags', false, [id]);
    showMenu(e.clientX, e.clientY, trackMenu([id], {
      top: [
        { label: i === S.qi ? '最初から再生' : 'ここから再生', fn: () => { S.qi = i; playCurrent(true); } },
        { label: i === S.qi ? 'キューから外す（次の曲へ）' : 'キューから外す', fn: remove },
        ...(i > S.qi + 1 ? [{ label: '次に再生する', fn: () => { S.queue.splice(i, 1); S.queue.splice(S.qi + 1, 0, id); refresh(); } }] : []),
        ...(S.byId.get(id) && !S.byId.get(id).isVideo ? [{ label: '基本情報を見る', fn: info }] : []),
      ],
      // タグの編集・基本情報は、その曲を選んでから開く（一覧で選んでいる曲ではなく）
      editTags: () => openPanel('tags', true, [id]),
      info,
    }));
  };
  // ドラッグで並べ替え（再生中の曲も動かせる）。マウスのボタンを押して少し動かすと始まる
  el.onpointerdown = e => {
    const it = e.target.closest('.qitem');
    if (!it || e.button !== 0 || e.target.closest('button')) return;
    const from = +it.dataset.i, y0 = e.clientY;
    let on = false, to = null, timer = 0, lastY = y0;
    const clear = () => el.querySelectorAll('.q-drop-before, .q-drop-after').forEach(x => x.classList.remove('q-drop-before', 'q-drop-after'));
    const mark = y => {
      clear();
      const list = [...el.querySelectorAll('.qitem')];
      if (!list.length) return;
      // 指している行（行のあいだ・端の外でも、いちばん近い行）
      let over = list.find(x => { const r = x.getBoundingClientRect(); return y >= r.top && y < r.bottom; });
      if (!over) over = y < list[0].getBoundingClientRect().top ? list[0] : list[list.length - 1];
      const r = over.getBoundingClientRect(), after = y > r.top + r.height / 2;
      over.classList.add(after ? 'q-drop-after' : 'q-drop-before');
      to = +over.dataset.i + (after ? 1 : 0);
    };
    // 端に近いときは、動かさなくても少しずつスクロール
    const edge = () => {
      const sr = scroller.getBoundingClientRect();
      const dy = lastY < sr.top + 36 ? -14 : lastY > sr.bottom - 36 ? 14 : 0;
      if (dy) { scroller.scrollTop += dy; mark(lastY); }
      timer = requestAnimationFrame(edge);
    };
    const move = ev => {
      lastY = ev.clientY;
      if (!on) {
        if (Math.abs(ev.clientY - y0) < 6) return;
        on = true;
        it.classList.add('q-dragging');
        document.body.classList.add('q-drag');
        timer = requestAnimationFrame(edge);
      }
      ev.preventDefault();
      mark(ev.clientY);
    };
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      cancelAnimationFrame(timer);
      document.body.classList.remove('q-drag');
      it.classList.remove('q-dragging');
      clear();
      if (!on || to == null || to === from || to === from + 1) return;
      moveQueueItem(from, to);
      refresh();
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  };
  // 再生中の曲が変わったときだけ、そこまでスクロールする（曲を外したときなどは、見ていた場所のまま）
  const curEl = el.querySelector('.qitem.cur');
  const key = `${S.queue[S.qi]}:${S.qi}`;
  if (curEl && curEl.offsetParent && scroller.dataset.qcur !== key) {
    scroller.dataset.qcur = key;
    const y = curEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTop = Math.max(0, y - scroller.clientHeight / 3);
  } else {
    scroller.scrollTop = keep;
  }
}

// ---------- 右のパネル ----------

// 右のパネル：キュー、またはタグの編集（別々に開く。タグは「タグを編集」からだけ）
// ids：一覧で選んでいる曲ではなく、この曲を開く（キューの右クリックなど）
async function openPanel(name, edit = name === 'tags', ids = null) {
  if (S.panel === 'tags' && name !== 'tags' && !(await confirmDiscard())) return;
  S.panel = name;
  S.panelIds = name === 'tags' && ids ? ids.slice() : null;
  // 「タグを編集」で開いたときだけ、すぐ書き換えられる。ほかは見るだけ
  S.tagEdit = name === 'tags' && edit;
  if (name === 'tags' && !edit) S.tagTab = 'basic';
  $('#panel').hidden = false;
  renderPanel();
}
async function closePanel() {
  if (!(await confirmDiscard())) return;
  S.panel = null;
  S.tagEdit = false;
  T = null;
  $('#panel').hidden = true;
  $('#btnQueue').classList.remove('on');
}
$('#panelClose').onclick = closePanel;

$('#panelTabs').onclick = e => {
  const b = e.target.closest('[data-qtab]');
  if (!b) return;
  S.queueTab = b.dataset.qtab;
  renderPanel();
};

function renderPanel() {
  const isQueue = S.panel === 'queue';
  $('#panelTitle').textContent = S.panel === 'tags' ? (S.tagEdit ? 'タグの編集' : '基本情報') : '';
  $('#panelTitle').hidden = isQueue;
  $('#panelTabs').hidden = !isQueue;
  if (isQueue) $$('#panelTabs [data-qtab]').forEach(b => b.classList.toggle('on', b.dataset.qtab === S.queueTab));
  $('#btnQueue').classList.toggle('on', S.panel === 'queue');
  if (S.panel === 'tags') renderTagPanel();
  else if (S.panel === 'queue') { T = null; renderQueueInto($('#panelBody')); }
}

// ---------- タグ編集 ----------

let T = null; // { ids, dirty:Set, cover, multi }
const TAG_LAYOUT = [
  ['title', 'タイトル', 'wide'], ['artist', 'アーティスト', 'wide'], ['album', 'アルバム', 'wide'],
  ['albumartist', 'アルバムアーティスト', 'wide'],
  ['track', 'トラック番号', 'pair:tracktotal'], ['disc', 'ディスク番号', 'pair:disctotal'],
  ['year', '年'], ['genre', 'ジャンル'],
];
const ALBUM_FIELDS = ['album', 'albumartist', 'year', 'genre', 'tracktotal', 'disctotal'];
const PER_TRACK = new Set(['title', 'track']);

function tagDirty() { return !!(T && (T.dirty.size || T.alb || T.trk || 'kind' in T)); }
async function confirmDiscard() {
  if (!tagDirty()) return true;
  const ok = await ask('保存していないタグの変更があります。捨てますか？', '捨てる');
  if (ok && T) { T.dirty.clear(); T.alb = T.trk = null; delete T.kind; }
  return ok;
}

const DETAIL_LAYOUT = [
  ['composer', '作曲者', 'wide'], ['lyricist', '作詞者', 'wide'], ['originalartist', 'オリジナルアーティスト', 'wide'],
  ['grouping', 'グループ', 'wide'], ['publisher', 'レーベル'], ['bpm', 'BPM'], ['copyright', '著作権', 'wide'],
  ['comment', 'コメント', 'area'],
];
const SORT_LAYOUT = [
  ['titlesort', 'タイトルの読み', 'wide'], ['artistsort', 'アーティストの読み', 'wide'], ['albumsort', 'アルバムの読み', 'wide'],
  ['albumartistsort', 'アルバムアーティストの読み', 'wide'], ['composersort', '作曲者の読み', 'wide'],
];
const TAG_TABS = [['basic', '基本'], ['detail', '詳細'], ['sort', '並べ替え'], ['lyrics', '歌詞'], ['art', 'アートワーク'], ['play', '再生設定'], ['file', 'ファイル'], ['json', 'JSON'], ['sugg', '候補']];
const PIC_TYPE_NAMES = { 3: '表紙（フロント）', 4: '裏表紙', 5: 'ブックレット', 6: 'CD・メディア', 8: 'アーティスト', 7: 'リードアーティスト', 0: 'その他' };
let tagSeq = 0;

async function renderTagPanel() {
  const body = $('#panelBody');
  const ts = (S.panelIds || selectedIds()).map(id => S.byId.get(id)).filter(Boolean);
  if (!ts.length) {
    T = null;
    body.innerHTML = '<div class="empty-msg">曲かアルバムを選ぶとタグを編集できます。<br>Ctrl・Shift で何曲もまとめて選べます。</div>';
    return;
  }
  // 詳細・並べ替え・歌詞・ファイルの情報は、ファイルから読む
  const seq = ++tagSeq;
  let info = null, extra = {};
  try {
    if (ts.length === 1) {
      info = await api(`/api/tracks/${ts[0].id}/info`);
      extra[ts[0].id] = { ...info.extra, lyrics: info.extra?.lyrics || info.lrc || '' };
    } else {
      extra = (await api('/api/tracks/extra', { ids: ts.map(t => t.id) })).extra;
    }
  } catch (e) { toast(e.message, true); }
  if (seq !== tagSeq) return;  // 読んでいるあいだに選び直された
  renderTagPanelWith(ts, info, extra);
}

function renderTagPanelWith(tsBase, info, extra) {
  const body = $('#panelBody');
  const ts = tsBase.map(t => ({ ...t, ...(extra[t.id] || {}) }));
  const multi = ts.length > 1;
  // アルバムのジャケットをどの曲に使うか：選んだ曲が1つのアルバムなら、そのアルバムの曲全部
  const keys = new Set(ts.map(albumKey));
  const oneAlbum = keys.size === 1 && !!ts[0].album;
  const albumTracks = oneAlbum ? S.allTracks.filter(t => albumKey(t) === albumKey(ts[0])) : ts;
  const anyFolder = albumTracks.some(t => t.folder_cover);
  const anyEmbed = albumTracks.some(t => t.has_cover);
  T = {
    ids: ts.map(t => t.id), dirty: new Set(), multi,
    albumIds: albumTracks.map(t => t.id),
    alb: null, trk: null,            // 保存待ちのジャケット：{data}／{url}／'remove'
    albEmbed: anyEmbed || !anyFolder, // 曲に埋め込む
    albFolder: anyFolder,             // フォルダに画像を置く
  };
  const albArt = albumArt(albumTracks);
  const own = !multi && ts[0].has_cover ? artUrl(ts[0], 'embed') : null;
  // タグのない ASMR などは、アルバムに作品のフォルダ名を仮に出している（album_auto）。編集欄では空にする
  const tagOf = (t, k) => (k === 'album' && t.album_auto ? '' : t[k]);
  const val = k => {
    const vs = [...new Set(ts.map(t => String(tagOf(t, k) ?? '')))];
    return vs.length === 1 ? { v: vs[0] } : { mixed: true };
  };
  const input = (k, extra = '') => {
    const x = val(k);
    const dis = multi && PER_TRACK.has(k);
    const auto = k === 'album' && !x.mixed && !x.v && ts.every(t => t.album_auto) ? ts[0].album : '';
    return `<input data-k="${k}" value="${esc(x.v ?? '')}" ${x.mixed ? 'placeholder="（曲ごとに違う）"' : auto ? `placeholder="${esc(`タグなし（フォルダ名「${auto}」で表示中）`)}"` : ''} ${dis ? 'disabled title="まとめて選んでいるときは変えられません"' : ''} ${extra}>`;
  };
  const area = k => {
    const x = val(k);
    return `<textarea data-k="${k}" rows="${k === 'lyrics' ? 18 : 3}" ${x.mixed ? 'placeholder="（曲ごとに違う）"' : ''}>${esc(x.v ?? '')}</textarea>`;
  };
  const form = layout => layout.map(([k, label, opt = '']) => {
    if (opt.startsWith('pair:')) {
      const k2 = opt.slice(5);
      return `<label data-for="${k} ${k2}">${label}<span class="pair">${input(k, 'inputmode="numeric"')}<span class="muted">/</span>${input(k2, 'inputmode="numeric" placeholder="全体"')}</span></label>`;
    }
    if (opt === 'area') return `<label data-for="${k}" class="wide">${label}${area(k)}</label>`;
    return `<label data-for="${k}" class="${opt}">${label}${input(k)}</label>`;
  }).join('');
  const fields = form(TAG_LAYOUT);
  const albLabel = oneAlbum ? `アルバム（${albumTracks.length}曲）` : `選んだ ${albumTracks.length}曲`;
  const albNow = anyFolder && anyEmbed ? 'フォルダの画像と曲の埋め込み' : anyFolder ? 'フォルダの画像' : anyEmbed ? '曲の埋め込み' : '';
  const tab = S.tagTab || 'basic';
  const t0 = ts[0];
  const same = k => (ts.every(t => (tagOf(t, k) ?? null) === (tagOf(t0, k) ?? null)) ? tagOf(t0, k) ?? null : null);
  const fileRows = info ? [
    ['形式', `${(t0.format || '').toUpperCase()}（${info.audio.codec}）`],
    ['長さ', fmt(info.audio.length)],
    ['ビットレート', info.audio.bitrate ? `${Math.round(info.audio.bitrate / 1000)} kbps` : `${kbps(t0)} kbps（大きさ÷長さ）`],
    ['サンプルレート', info.audio.sample_rate ? `${(info.audio.sample_rate / 1000).toFixed(1)} kHz` : ''],
    ['ビット深度', info.audio.bits ? `${info.audio.bits} bit` : ''],
    ['チャンネル', { 1: 'モノラル', 2: 'ステレオ' }[info.audio.channels] || (info.audio.channels ? `${info.audio.channels} ch` : '')],
    ['エンコーダー', info.audio.encoder],
    ['タグの形式', { id3: 'ID3v2', vorbis: 'Vorbis コメント', mp4: 'MP4（iTunes）' }[info.audio.tag_type] || ''],
    ['ReplayGain', t0.rg_track != null ? `曲 ${t0.rg_track.toFixed(2)} dB${t0.rg_album != null ? ` ／ アルバム ${t0.rg_album.toFixed(2)} dB` : ''}` : ''],
    ['ファイルの大きさ', fmtSize(info.file.size)],
    ['作成日', fmtDate(info.file.created, true)], ['変更日', fmtDate(info.file.modified, true)],
    ['ライブラリに追加', fmtDate(t0.added, true)], ['再生回数', `${t0.play_count || 0}回`], ['最後に再生', fmtDate(t0.last_played, true)],
    ['場所', t0.path],
  ].filter(r => r[1]) : [];
  const pics = info ? info.pictures : [];
  body.innerHTML = `
    <div class="tag-file">${multi ? `${ts.length}曲をまとめて編集（空欄にした欄は消えます。触っていない欄はそのまま）` : esc(ts[0].title || ts[0].file)}</div>
    <div class="tag-stars stars" title="評価（このアプリだけに保存。同じ★をもう一度押すと消える）">${starsHtml(same('rating'))}</div>
    <div class="tag-labels" title="ラベル（自分で自由に付ける。検索の label:〇〇・条件のプレイリストで使えます）"></div>
    ${tagKindRow(ts)}
    <div class="tag-tabs">${TAG_TABS.map(([k, l]) => `<button data-tt="${k}" class="${k === tab ? 'on' : ''}">${l}</button>`).join('')}</div>
    ${S.tagEdit ? '' : `<div class="view-note">${PB.tagQuickEditLock
      ? '見るだけの状態です。★・ラベルも変更するには下の「✎ 編集する」を押してください。'
      : 'ほかのタグは見るだけです。★とラベルはこの画面で直接変更できます。'}</div>`}
    <fieldset class="tag-fs" ${S.tagEdit ? '' : 'disabled'}>
    <section class="tt" data-tsec="play" ${tab === 'play' ? '' : 'hidden'}>
      <p class="muted tt-note">このアプリだけの設定です（ファイルは書き換えません）。下の「保存」で決まります。${multi ? `<b>選んだ ${ts.length}曲すべて</b>に同じ設定をします。` : ''}</p>
      <div class="tag-form play-form">
        <label class="wide">音量調整 <span class="muted" id="volAdjVal">${fmtDb(same('vol_adj'))}</span>
          <input type="range" data-ps="vol_adj" min="-12" max="12" step="0.5" value="${same('vol_adj') ?? 0}"></label>
        <label>開始時刻<input data-ps="start_time" placeholder="0:00" value="${same('start_time') ? fmtPrecise(same('start_time')) : ''}"></label>
        <label>終了時刻<input data-ps="end_time" placeholder="${multi ? '' : fmtPrecise(t0.duration)}" value="${same('end_time') ? fmtPrecise(same('end_time')) : ''}"></label>
        <label class="wide check"><input type="checkbox" data-ps="no_play" ${same('no_play') ? 'checked' : ''}> 順番に流すときは飛ばす（選んで再生したときだけ流す）</label>
        <label class="wide check"><input type="checkbox" data-ps="no_shuffle" ${same('no_shuffle') ? 'checked' : ''}> シャッフルでは流さない</label>
      </div>
      <p class="muted tt-note">音量調整はこのパソコンで鳴らすときだけ効きます。開始・終了時刻はキャスト・AirPlay でも効きます。</p>
    </section>
    <section class="tt" data-tsec="basic" ${tab === 'basic' ? '' : 'hidden'}>
      <div class="tag-form">${fields}</div>
    </section>
    <section class="tt" data-tsec="sugg" ${tab === 'sugg' ? '' : 'hidden'}>
      <div class="sugg-top"><button id="suggBtn" class="primary">候補を探す</button><span class="muted">ネットとファイル名から探します${multi ? '。1曲目で探して、アルバムの情報だけ使います（GnuDB をオンにしていれば、選んだ曲の長さで CD 1 枚分を探して、曲ごとの曲名・番号も入れられます）' : ''}。「全部試す」か、▼で項目ごとに選べます（別の候補と組み合わせられます）</span></div>
      <div id="trialSum" hidden></div>
      <div class="sugg-top"><button id="acoustidBtn" ${multi ? 'disabled title="音からの検索は1曲ずつです"' : ''}>音から曲を調べる</button><span class="muted">曲名やタグが空でも、曲の音から候補を探します${multi ? '（1曲選択時に使えます）' : ''}</span></div>
      <div id="sugg"></div>
    </section>
    <section class="tt" data-tsec="detail" ${tab === 'detail' ? '' : 'hidden'}><div class="tag-form">${form(DETAIL_LAYOUT)}</div></section>
    <section class="tt" data-tsec="sort" ${tab === 'sort' ? '' : 'hidden'}>
      <p class="muted tt-note">一覧の並べ替えに使う読みです（「ほしのみらい」など）。空なら、ふつうの名前で並びます。</p>
      <div class="tag-form">${form(SORT_LAYOUT)}</div>
    </section>
    <section class="tt" data-tsec="lyrics" ${tab === 'lyrics' ? '' : 'hidden'}>
      <div class="lyrics-edit-tools">
        <div class="lyrics-edit-row">
          <span>全時刻を</span><input id="lyrShiftSeconds" type="number" min="0.1" step="0.1" value="0.1" aria-label="一括移動する秒数" ${multi ? 'disabled title="1曲だけ選んで使えます"' : ''}>
          <span>秒</span><button type="button" class="ghost" id="lyrShiftMinus" title="全時刻を入力秒数分早める" ${multi ? 'disabled' : ''}>−</button>
          <button type="button" class="ghost" id="lyrShiftPlus" title="全時刻を入力秒数分遅らせる" ${multi ? 'disabled' : ''}>＋</button><span class="muted">一括移動</span>
        </div>
        <div class="lyrics-edit-row">
          <button type="button" class="ghost" id="lyrTimeMode" aria-pressed="false" ${multi ? 'disabled title="1曲だけ選んで使えます"' : ''}>時刻入力モード</button>
          <span class="muted">ON中はEnterで現在行の時刻を再生位置にし、次の行へ進みます</span>
        </div>
      </div>
      <div class="tag-form">${form([['lyrics', '歌詞', 'area']])}</div>
    </section>

    <section class="tt" data-tsec="file" ${tab === 'file' ? '' : 'hidden'}>
      ${multi ? '<p class="muted tt-note">1曲だけ選ぶと、ファイルの情報が出ます。</p>'
        : `<table class="info-table">${fileRows.map(([k, v]) => `<tr><th>${k}</th><td>${esc(v)}</td></tr>`).join('')}</table>`}
    </section>
    <section class="tt" data-tsec="art" ${tab === 'art' ? '' : 'hidden'}>
    <div class="covers${multi ? ' one' : ''}">
      <div class="cover-col" data-target="alb">
        <div class="cv-label">ジャケット：${esc(albLabel)}</div>
        <div class="cv" data-cv>${albArt ? `<img src="${albArt}" alt="">` : 'なし'}</div>
        <div class="cv-btns"><button data-cv-act="pick">画像を選ぶ…</button><button class="ghost" data-cv-act="remove" ${albArt ? '' : 'disabled'}>外す</button></div>
        <div class="cv-btns"><button class="ghost" data-cv-act="web" title="ブラウザで Google 画像検索を開きます。気に入った画像の URL をコピーして下に貼るか、画像をここへドラッグ">Google で探す ↗</button><button class="ghost" data-cv-act="amazon" title="ブラウザで Amazon（ミュージック）を開きます。商品の画像をここへドラッグするか、画像の URL を下に貼ってください（大きいサイズに直して使います）">Amazon で探す ↗</button></div>
        <input class="cv-url" data-cv-url placeholder="画像の URL を貼って Enter">
        <label class="check sm"><input type="checkbox" data-opt="albEmbed" ${T.albEmbed ? 'checked' : ''}> 曲に埋め込む</label>
        <label class="check sm"><input type="checkbox" data-opt="albFolder" ${T.albFolder ? 'checked' : ''}> フォルダに画像を置く</label>
        <div class="note" data-note>${albNow ? `今は${albNow}` : ''}</div>
      </div>
      ${multi ? '' : `<div class="cover-col" data-target="trk">
        <div class="cv-label">この曲だけのジャケット</div>
        <div class="cv" data-cv>${own ? `<img src="${own}" alt="">` : '<span>アルバムと<br>同じ</span>'}</div>
        <div class="cv-btns"><button data-cv-act="pick">画像を選ぶ…</button><button class="ghost" data-cv-act="remove" ${own ? '' : 'disabled'} title="この曲に埋め込んだ画像を外して、アルバムのジャケットを使う">アルバムと同じにする</button></div>
        <div class="cv-btns"><button class="ghost" data-cv-act="web" title="ブラウザで Google 画像検索を開きます">Google で探す ↗</button><button class="ghost" data-cv-act="amazon" title="ブラウザで Amazon（ミュージック）を開きます">Amazon で探す ↗</button></div>
        <input class="cv-url" data-cv-url placeholder="画像の URL を貼って Enter">
        <div class="note" data-note>${own ? 'この曲に埋め込んであります' : ''}</div>
      </div>`}
      <input type="file" id="cvFile" accept="image/*" hidden>
    </div>
    <div class="muted cv-hint">画像はドロップ・貼り付け（アルバムのほうへ）・URL・「ネットで探す」からも入れられます。表示は、曲はその曲の画像 → アルバム、アルバムはフォルダの画像 → 曲の埋め込み、の順です。</div>
    ${multi ? '' : `<div class="pics-head"><b>この曲に入っている画像（${pics.length}枚）</b>
        <span class="sp"></span><select id="picAddType">${Object.entries(PIC_TYPE_NAMES).map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
        <button id="picAdd">追加…</button><input type="file" id="picFile" accept="image/*" hidden></div>
      <div class="pics">${pics.length ? pics.map(p => `<div class="pic" data-pi="${p.index}">
        <img src="/api/tracks/${t0.id}/picture/${p.index}?v=${Date.now()}" alt="">
        <div class="pic-meta"><select data-ptype>${Object.entries(PIC_TYPE_NAMES).map(([v, l]) => `<option value="${v}" ${+v === p.type ? 'selected' : ''}>${l}</option>`).join('')}${PIC_TYPE_NAMES[p.type] ? '' : `<option selected>${esc(p.type_name)}</option>`}</select>
          <small>${p.mime.replace('image/', '').toUpperCase()} · ${fmtSize(p.size)}${p.type === 3 ? ' · <b>メイン</b>' : ''}</small>
          <div class="pic-btns">${p.type === 3 ? '' : '<button data-pop="main">メインにする</button>'}
            <a class="btnlike" href="/api/tracks/${t0.id}/picture/${p.index}" download="${esc(stem(t0.file))}-${p.index + 1}.${p.mime === 'image/png' ? 'png' : 'jpg'}">保存</a>
            <button data-pop="delete" class="ghost">削除</button></div></div></div>`).join('')
        : '<p class="muted tt-note">画像は入っていません。</p>'}</div>`}
    </section>
    </fieldset>
    <section class="tt" data-tsec="json" ${tab === 'json' ? '' : 'hidden'}>
<p class="muted tt-note">タグをJSONで書き出してAIに渡したり、返ってきたJSONを貼って一括で反映できます。書かれていない項目は変わりません。空文字は消去です。</p>
<div class="tag-form">
<label class="wide">JSON<textarea id="tagJsonText" rows="14" placeholder="ここにJSONを貼るか、下のボタンで現在のタグを書き出してください"></textarea></label>
</div>
<div>
<button id="tagJsonExport" class="link">現在のタグをJSONで書き出す</button>
<button id="tagJsonCopyPrompt" class="link">AIへのお願い文つきでコピー</button>
<button id="tagJsonPreviewBtn" class="link" ${S.tagEdit ? '' : 'hidden'}>差分を確認</button>
<button id="tagJsonApply" class="link" ${S.tagEdit ? '' : 'hidden'} disabled title="下の「保存」とは別に、貼ったJSONの内容だけをすぐ書き込みます">JSONの内容を書き込む</button>
</div>
${S.tagEdit ? '' : '<p class="muted tt-note">書き出しとコピーは今のままで使えます。貼ったJSONを反映するときは、下の「✎ 編集する」を押してください。</p>'}
<div id="tagJsonPreview"></div>
</section>
    <div class="tag-actions">${S.tagEdit
      ? '<button class="primary" id="tagSave">保存</button><button id="tagReset" class="ghost" title="変えたところを捨てて、見るだけに戻す">編集をやめる</button>'
      : `<button class="primary" id="tagEditBtn">✎ 編集する${multi ? `（${ts.length}曲）` : ''}</button>`}</div>`;
  if (!S.tagEdit) {
    $('#tagEditBtn').onclick = () => { S.tagEdit = true; renderPanel(); };
  }
  $('.tag-tabs', body).onclick = e => {
    const b = e.target.closest('[data-tt]');
    if (!b) return;
    S.tagTab = b.dataset.tt;
    $$('.tag-tabs button', body).forEach(x => x.classList.toggle('on', x === b));
    $$('section.tt', body).forEach(s => { s.hidden = s.dataset.tsec !== S.tagTab; });
    jsonTabSave();
  };
  // JSON のタブでは、下の「保存」は出さない（JSON は「JSONの内容を書き込む」で別に書き込むので、二つあると紛らわしい）
  const jsonTabSave = () => { const b = $('#tagSave'); if (b) b.hidden = S.tagTab === 'json'; };
  jsonTabSave();
  if (!multi) bindPictures(body, tsBase[0]);
  // 種類（このアプリだけ。「✎ 編集する」のあと、下の「保存」で決まる）
  const kindSel = $('#tagKind', body);
  if (kindSel) kindSel.onchange = () => {
    T.kind = kindSel.value || null;
    kindSel.closest('label').classList.add('dirty');
  };
  // 評価
  renderTagLabels($('.tag-labels', body), T.ids);
  $('.tag-stars', body).onclick = e => {
    const s = e.target.closest('[data-r]');
    if (!s || (!S.tagEdit && PB.tagQuickEditLock)) return;
    const r = (same('rating') || 0) === +s.dataset.r ? 0 : +s.dataset.r;
    ts.forEach(t => { t.rating = r; });
    $('.tag-stars', body).innerHTML = starsHtml(r);
    setTrackSettings(T.ids, { rating: r });
  };
  // 再生設定：変えたものを覚えておき、下の「保存」でまとめて保存（何曲も選んでいるときにうっかり変わらないように）
  const play = $('[data-tsec="play"]', body);
  play.oninput = e => { if (e.target.dataset.ps === 'vol_adj') $('#volAdjVal').textContent = fmtDb(+e.target.value); };
  play.onchange = e => {
    const k = e.target.dataset.ps;
    if (!k) return;
    let v = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    if (k === 'vol_adj') v = +v;
    if (k === 'start_time' || k === 'end_time') {
      v = parseTime(v);
      if (Number.isNaN(v)) { toast('時刻は「1:23」のように入れてください', true); return; }
    }
    T.play = { ...(T.play || {}), [k]: v };
    e.target.closest('label')?.classList.add('dirty');
  };

  body.oninput = e => {
    const k = e.target.dataset.k;
    if (!k) return;
    T.dirty.add(k);
    e.target.closest('label').classList.add('dirty');
  };
  const lyricsField = $('textarea[data-k="lyrics"]', body);
  const lyricModeButton = $('#lyrTimeMode', body);
  let lyricTimeMode = false;
  const setLyricTimeMode = enabled => {
    lyricTimeMode = enabled;
    lyricModeButton.classList.toggle('primary', enabled);
    lyricModeButton.classList.toggle('ghost', !enabled);
    lyricModeButton.textContent = enabled ? '時刻入力モード ON' : '時刻入力モード';
    lyricModeButton.setAttribute('aria-pressed', String(enabled));
  };
  const markLyricsDirty = () => {
    T.dirty.add('lyrics');
    lyricsField.closest('label').classList.add('dirty');
  };
  const shiftAllLyrics = direction => {
    const amount = Number($('#lyrShiftSeconds', body).value);
    if (!Number.isFinite(amount) || amount <= 0) { toast('移動秒数は0より大きい数を入れてください', true); return; }
    const delta = direction * amount;
    const result = shiftLrcTimestamps(lyricsField.value, delta);
    if (!result.count) { toast('時刻つきの歌詞がありません', true); return; }
    if (result.beforeZero) { toast('時刻が0秒未満になるため、一括変更できません', true); return; }
    if (result.text === lyricsField.value) { toast('時刻に変更はありません', true); return; }
    const start = lyricsField.selectionStart, end = lyricsField.selectionEnd;
    lyricsField.value = result.text;
    lyricsField.focus();
    lyricsField.setSelectionRange(Math.min(start, result.text.length), Math.min(end, result.text.length));
    markLyricsDirty();
    toast(`${result.count}個の時刻を${amount.toFixed(1)}秒${delta < 0 ? '早め' : '遅らせ'}ました`);
  };
  $('#lyrShiftMinus', body).onclick = () => shiftAllLyrics(-1);
  $('#lyrShiftPlus', body).onclick = () => shiftAllLyrics(1);
  lyricModeButton.onclick = () => setLyricTimeMode(!lyricTimeMode);
  lyricsField.onkeydown = e => {
    if (e.key !== 'Enter' || e.isComposing || !lyricTimeMode) return;
    const tid = T.ids.length === 1 ? T.ids[0] : null;
    if (tid == null || S.queue[S.qi] !== tid || S.byId.get(tid)?.isVideo) {
      setLyricTimeMode(false);
      toast('時刻を入れるには、編集中の曲を再生してください', true);
      return;
    }
    const seconds = curTime();
    if (!Number.isFinite(seconds)) { toast('再生位置を取得できません', true); return; }
    const start = lyricsField.selectionStart;
    const lineStart = lyricsField.value.lastIndexOf('\n', start - 1) + 1;
    const foundLineEnd = lyricsField.value.indexOf('\n', start);
    const lineEnd = foundLineEnd < 0 ? lyricsField.value.length : foundLineEnd;
    const line = lyricsField.value.slice(lineStart, lineEnd);
    const indent = line.match(/^\s*/)[0];
    const body = line.slice(indent.length);
    const oldTimestamps = body.match(/^((?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+)/);
    if (!(oldTimestamps ? body.slice(oldTimestamps[0].length) : body).trim()) {
      e.preventDefault();
      toast('時刻を付ける歌詞行にカーソルを置いてください', true);
      return;
    }
    e.preventDefault();
    const offsets = [...lyricsField.value.matchAll(/^\[offset:\s*([+-]?\d+)\]/gim)];
    const lrcOffset = offsets.length ? Number(offsets[offsets.length - 1][1]) / 1000 : 0;
    const stamp = formatLrcStamp(seconds + lrcOffset);
    const updatedLine = oldTimestamps
      ? `${indent}${stamp}${body.slice(oldTimestamps[0].length)}`
      : `${indent}${stamp} ${body}`;
    lyricsField.value = lyricsField.value.slice(0, lineStart) + updatedLine + lyricsField.value.slice(lineEnd);
    const nextLineStart = lyricsField.value.indexOf('\n', lineStart);
    const cursor = nextLineStart < 0 ? lyricsField.value.length : nextLineStart + 1;
    lyricsField.setSelectionRange(cursor, cursor);
    markLyricsDirty();
  };
  body.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing && e.target.matches('.tag-form input[data-k]')) saveTags(); };
  if (S.tagEdit) {
    $('#tagSave').onclick = saveTags;
    // やめる：変えたところを捨てて、見るだけに戻す
    $('#tagReset').onclick = () => { T.dirty.clear(); T.alb = T.trk = null; T.play = null; delete T.kind; S.tagEdit = false; renderPanel(); };
  }
  let pickTarget = 'alb';
  $('#cvFile').onchange = e => { if (e.target.files[0]) setCoverFile(e.target.files[0], pickTarget); e.target.value = ''; };
  for (const col of $$('.cover-col', body)) {
    const target = col.dataset.target;
    col.onclick = e => {
      const act = e.target.closest('[data-cv-act]')?.dataset.cvAct;
      if (act === 'pick') { pickTarget = target; $('#cvFile').click(); }
      if (act === 'web' || act === 'amazon') api('/api/search-web', { site: act === 'web' ? 'googleimg' : 'amazon', q: [target === 'trk' ? tTitle(ts[0]) : (ts[0].album || tTitle(ts[0])), aArtist(ts[0])].filter(Boolean).join(' ') }).catch(er => toast(er.message, true));
      if (act === 'remove') setCoverPending(target, 'remove');
    };
    const urlIn = $('[data-cv-url]', col);
    if (urlIn) urlIn.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); setCoverUrl(urlIn.value.trim(), target); } };
    col.onchange = e => {
      const opt = e.target.dataset.opt;
      if (opt) T[opt] = e.target.checked;
    };
    const cv = $('[data-cv]', col);
    cv.ondragover = e => { if (S.drag) return; e.preventDefault(); cv.classList.add('drop'); };
    cv.ondragleave = () => cv.classList.remove('drop');
    cv.ondrop = e => {
      e.preventDefault();
      e.stopPropagation();   // 取り込み（アプリへのドロップ）にしない
      cv.classList.remove('drop');
      const f = [...e.dataTransfer.files].find(f => f.type.startsWith('image/'));
      if (f) { setCoverFile(f, target); return; }
      // ブラウザから画像をドラッグしたとき（ファイルではなく URL が来る）
      const u = (e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain') || '').split(/\r?\n/).find(x => /^https?:\/\//.test(x));
      if (u) setCoverUrl(u.trim(), target);
    };
  }
  $('#suggBtn').onclick = () => loadSuggestions(ts[0]);
  $('#acoustidBtn').onclick = () => loadAcoustidSuggestion(ts[0]);
  bindTagJson(ts);
}

function readAsBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
}

// 保存待ちのジャケットを決めて、見た目を変える。value: {data}／{url}／'remove'
function setCoverPending(target, value, preview = null, note = '') {
  if (!T) return;
  T[target] = value;
  const col = $(`#panelBody .cover-col[data-target="${target}"]`);
  if (!col) return;
  const cv = $('[data-cv]', col);
  if (value === 'remove') {
    cv.innerHTML = target === 'trk' ? '<span>アルバムと<br>同じ</span>' : 'なし';
    $('[data-note]', col).textContent = target === 'trk'
      ? '保存すると、この曲に埋め込んだ画像を外します'
      : `保存すると外します（${[T.albEmbed && '曲の埋め込み', T.albFolder && 'フォルダの画像（ごみ箱へ）'].filter(Boolean).join('・') || 'チェックした場所'}）`;
  } else {
    cv.innerHTML = `<img src="${esc(preview)}" alt="">`;
    $('[data-note]', col).textContent = note || '保存するとこの画像にします';
    $('[data-cv-act="remove"]', col).disabled = false;
  }
}

// 画像ファイル → 曲に入れる形（JPEG・PNG の base64）。大きい画像や JPEG・PNG 以外は 1200px の JPEG にする
async function imageData(file) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('画像を読めませんでした')); img.src = url; });
  const w = img.naturalWidth, h = img.naturalHeight;
  if (/^image\/(jpeg|png)$/.test(file.type) && file.size <= 3 * 1024 * 1024 && Math.max(w, h) <= 1600) {
    return { data: await readAsBase64(file), preview: url, w, h };
  }
  const sc = Math.min(1, 1200 / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * sc); c.height = Math.round(h * sc);
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, 0, c.width, c.height);
  const preview = c.toDataURL('image/jpeg', 0.9);
  return { data: preview.split(',')[1], preview, w, h };
}

// 曲に入っている画像の操作（すぐにファイルへ書く）
function bindPictures(body, t) {
  const run = async payload => {
    try {
      const r = await withAudioReleased([t.id], () => api(`/api/tracks/${t.id}/pictures`, payload));
      replaceTracks([r.track]);
      updateNow();
      renderTagPanel();
    } catch (e) { toast(e.message, true); }
  };
  $('#picAdd').onclick = () => $('#picFile').click();
  $('#picFile').onchange = async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try { run({ op: 'add', type: +$('#picAddType').value, data: (await imageData(f)).data }); } catch (err) { toast(err.message, true); }
  };
  const list = $('.pics', body);
  list.onclick = async e => {
    const pi = e.target.closest('[data-pi]');
    const op = e.target.closest('[data-pop]')?.dataset.pop;
    if (!pi || !op) return;
    if (op === 'delete' && !(await ask('この画像を曲から消しますか？', '消す'))) return;
    run({ op, index: +pi.dataset.pi });
  };
  list.onchange = e => {
    const sel = e.target.closest('[data-ptype]');
    if (sel) run({ op: 'type', index: +sel.closest('[data-pi]').dataset.pi, type: +sel.value });
  };
}

// URL の画像をジャケットに（保存するときにサーバーが取ってくる。JPEG・PNG だけ）
function setCoverUrl(url, target = 'alb') {
  if (!T || !S.tagEdit) { toast('「✎ 編集する」を押してから入れてください', true); return; }
  if (!/^https?:\/\//.test(url)) { toast('http で始まる画像の URL を入れてください', true); return; }
  url = url.replace(/^(https:\/\/(?:m\.media-amazon\.com|images-[a-z]+\.ssl-images-amazon\.com)\/images\/I\/[^./]+)\.[^/]*?\.(jpe?g|png)(\?.*)?$/i, '$1.$2');
  setCoverPending(target, { url, user: true }, url, '保存するとこの URL の画像にします');
}
async function setCoverFile(file, target = 'alb') {
  if (!T || !S.tagEdit) return;  // 見るだけのときは変えない
  try {
    const { data, preview, w, h } = await imageData(file);
    setCoverPending(target, { data }, preview, `保存するとこの画像にします（${w}×${h}）`);
  } catch (e) {
    toast(e.message, true);
  }
}

document.addEventListener('paste', e => {
  if (S.panel !== 'tags' || !T || !S.tagEdit) return;
  const f = [...(e.clipboardData?.files || [])].find(f => f.type.startsWith('image/'));
  if (f) { e.preventDefault(); setCoverFile(f, 'alb'); }
});

async function saveTags() {
  if (!T) return;
  const fields = {};
  for (const k of T.dirty) {
    const el = $(`#panelBody [data-k="${k}"]`);
    if (el && !el.disabled) fields[k] = el.value.trim();
  }
  // 1) タグ 2) アルバムのジャケット 3) この曲だけのジャケット（アルバムのあとに上書き）
  const calls = [];
  if (Object.keys(fields).length) calls.push({ ids: T.ids, fields });
  // 候補の「曲ごとの曲名・番号」（GnuDB）：曲ごとに違う値なので 1 曲ずつ
  const per = T.trial?.perTrack?.map;
  if (per) for (const id of T.ids) if (per[id] && Object.keys(per[id]).length) calls.push({ ids: [id], fields: per[id] });
  if (T.alb) {
    if (!T.albEmbed && !T.albFolder) { toast('アルバムのジャケットの保存先（曲に埋め込む・フォルダに置く）を選んでください', true); return; }
    calls.push({ ids: T.albumIds, fields: {}, ...(T.albEmbed ? { cover: T.alb } : {}), ...(T.albFolder ? { folder_cover: T.alb } : {}) });
  }
  if (T.trk) calls.push({ ids: [T.ids[0]], fields: {}, cover: T.trk });
  // 種類（このアプリだけのデータ）
  if ('kind' in T) {
    const k = T.kind;
    delete T.kind;
    await setTracksKind(T.ids, k);
    if (!calls.length && !(T.play && Object.keys(T.play).length)) { S.tagEdit = false; renderPanel(); return; }
  }
  // 再生設定（このアプリだけのデータ）
  if (T.play && Object.keys(T.play).length) {
    const ps = T.play;
    if (T.ids.length > 1 && !(await ask(`選んだ ${T.ids.length}曲すべての再生設定を変えます。よろしいですか？`, '変える'))) return;
    T.ids.forEach(id => { const t = S.byId.get(id); if (t) Object.assign(t, ps); });
    await setTrackSettings(T.ids, ps);
    if ('vol_adj' in ps) applyGain();
    T.play = null;
    if (!calls.length) { toast('再生設定を保存しました'); S.tagEdit = false; renderPanel(); return; }
  }
  if (!calls.length) { toast('変えたところがありません'); return; }
  const btn = $('#tagSave');
  btn.disabled = true; btn.textContent = '保存しています…';
  const touched = [...new Set(calls.flatMap(c => c.ids))];
  try {
    const changed = new Map(), errors = [];
    let renamed = 0;
    await withAudioReleased(touched, async () => {
      for (const body of calls) {
        const r = await api('/api/tags', body);
        r.tracks.forEach(t => changed.set(t.id, t));
        errors.push(...r.errors);
        renamed += r.renamed || 0;
      }
      replaceTracks([...changed.values()]);
    });
    T.dirty.clear(); T.alb = T.trk = null;
    if (T.trial) T.trial.perTrack = null;
    if (errors.length) toast('保存できなかったものがあります:\n' + errors.join('\n'), true);
    else toast(`${changed.size}曲を保存しました${renamed ? `（管理フォルダの ${renamed}曲は、ファイル名とフォルダもタグに合わせました）` : ''}`);
    // アルバム名が変わると選び直しになるので、曲の id で選び直す
    if (S.mode === 'grid') {
      const ids = new Set(T.ids);
      const keep = S.listBody?.scrollTop;
      const contentScroll = $('#content').scrollTop;
      render();
      S.selAlb = new Set(S.gridAlbums.filter(a => a.tracks.some(t => ids.has(t.id))).map(a => a.key));
      paintAlbumSel();
      $('#content').scrollTop = contentScroll;
      if (keep) S.listBody.scrollTop = keep;
    } else {
      const scroll = S.listBody?.scrollTop;
      const contentScroll = $('#content').scrollTop;
      render();
      $('#content').scrollTop = contentScroll;
      if (S.listBody && scroll) { S.listBody.scrollTop = scroll; drawRows(); }
    }
    updateStatus();
    S.lyr = null;  // 歌詞を直したかもしれないので読み直す
    lyrCache.clear();
    updateNow();
    S.tagEdit = false;  // 保存したら見るだけに戻す
    renderPanel();
  } catch (e) {
    toast('保存できませんでした: ' + e.message, true);
    btn.disabled = false; btn.textContent = '保存';
  }
}

async function loadSuggestions(track) {
  const box = $('#sugg');
  const ids = T.ids;
  trialClear();
  box.innerHTML = '<div class="muted">探しています…</div>';
  let r, ra = null;
  try {
    [r, ra] = await Promise.all([api(`/api/suggest/${track.id}`), T.multi ? api('/api/suggest/album', { ids }).catch(() => null) : null]);
  } catch (e) { box.innerHTML = `<div class="muted">${esc(e.message)}</div>`; return; }
  if (!T || T.ids !== ids) return;
  const q = r.query;
  if (ra) { r.candidates = [...ra.candidates, ...r.candidates]; r.errors = [...ra.errors, ...r.errors]; }
  S.candHead = `<div class="muted sugg-q">「${esc([q.artist, q.title].filter(Boolean).join(' '))}」で探しました${ra?.candidates.length ? `・GnuDB は選んだ ${ids.length}曲の長さで探しました` : ''}${r.errors.map(x => `<br>⚠ ${esc(x)}`).join('')}${ra?.off ? '<br><span class="muted">設定の「ライブラリ」→「CD の取り込み」で GnuDB をオンにすると、CD 1 枚分の曲の長さで GnuDB も探せます（曲名もまとめて入ります）</span>' : ''}</div>`;
  if (!r.candidates.length) { box.innerHTML = S.candHead + '<div class="muted">見つかりませんでした。曲名を入れてからもう一度探すと見つかることがあります。</div>'; return; }
  S.cands = r.candidates;
  S.candTrackId = track.id;
  S.candOpen = -1;
  renderCands();
  box.onclick = e => {
    if (!T || !S.tagEdit) return;
    const pick = e.target.closest('[data-pick]');
    if (pick) {
      const [ci, k] = pick.dataset.pick.split(':');
      const i = +ci;
      const tr = trialOf();
      if (k === 'cover') { tr.cover && tr.cover.ci === i ? trialUnputCover() : trialPutCover(i); }
      else if (tr.put[k] && tr.put[k].ci === i) trialUnput(k);
      else trialPut(k, S.cands[i].fields[k], i);
      trialRefresh();
      return;
    }
    const pt = e.target.closest('[data-pertrack]');
    if (pt) { const i = +pt.dataset.pertrack; const tr = trialOf(); tr.perTrack = tr.perTrack?.ci === i ? null : { ci: i, map: S.cands[i].per_track }; trialRefresh(); return; }
    const all = e.target.closest('[data-all]');
    if (all) { trialAll(+all.dataset.all); return; }
    const head = e.target.closest('.cand-head');
    if (head) { const i = +head.parentNode.dataset.ci; S.candOpen = S.candOpen === i ? -1 : i; renderCands(); }
  };
}

async function loadAcoustidSuggestion(track) {
  const box = $('#sugg');
  const ids = T?.ids;
  box.innerHTML = '<div class="muted">音の指紋を作って調べています…</div>';
  try {
    const r = await api('/api/suggest/acoustid', { id: track.id });
    if (!T || T.ids !== ids) return;
    const base = S.candTrackId === track.id ? (S.cands || []) : [];
    S.cands = [...r.candidates, ...base].slice(0, 20);
    S.candTrackId = track.id;
    S.candHead = `<div class="muted sugg-q">音（AcoustID）で調べました。${r.candidates.length ? `${r.candidates.length}件の候補` : '候補は見つかりませんでした'}。${r.candidates.length ? '' : 'データベースに登録されていない曲は見つからないことがあります。'}</div>`;
    if (!S.cands.length) { box.innerHTML = S.candHead; return; }
    S.candOpen = -1;
    renderCands();
  } catch (e) { box.innerHTML = `<div class="err-text">${esc(e.message)}</div>`; }
}

// ---------- 候補を試しに入れる ----------
// 欄に入れるだけで、ファイルへは「保存」で書く。項目ごとに別の候補から選べる。T.trial = { prev: {k: {value, dirty}}, put: {k: {v, ci}}, cover }
const TAG_NAMES = Object.fromEntries([...TAG_LAYOUT, ...DETAIL_LAYOUT, ...SORT_LAYOUT].map(([k, l]) => [k, l]));
Object.assign(TAG_NAMES, { tracktotal: 'トラック数', disctotal: 'ディスク数' });

function tagInput(k) { return $(`#panelBody input[data-k="${k}"]`); }
function trialOf() { if (!T.trial) T.trial = { prev: {}, put: {}, cover: null }; return T.trial; }
function trialOrig(k) { const tr = T.trial; return tr && k in tr.prev ? tr.prev[k].value : (tagInput(k)?.value ?? ''); }
function candKeys(c) { return (T.multi ? ALBUM_FIELDS : Object.keys(c.fields)).filter(k => { const el = tagInput(k); return el && !el.disabled; }); }
function candName(i) { const c = S.cands[i]; return `${c.fields.album || c.fields.title || ''}（${c.source_label}）`; }

function trialPut(k, v, ci) {
  const el = tagInput(k);
  if (!el || el.disabled || v === undefined || v === '') return;
  const tr = trialOf();
  if (!(k in tr.prev)) tr.prev[k] = { value: el.value, dirty: T.dirty.has(k) };
  if (String(v) === tr.prev[k].value) { trialUnput(k); return; }
  el.value = v;
  tr.put[k] = { v: String(v), ci };
  T.dirty.add(k);
}
function trialUnput(k) {
  const tr = T.trial;
  if (!tr || !(k in tr.prev)) return;
  const el = tagInput(k), p = tr.prev[k];
  // 試したあとで自分で書き換えた欄はそのまま
  if (el && (!tr.put[k] || el.value === tr.put[k].v)) {
    el.value = p.value;
    if (!p.dirty) T.dirty.delete(k);
  }
  delete tr.put[k]; delete tr.prev[k];
}
function trialPutCover(ci) {
  const c = S.cands[ci];
  if (!c.cover_url) return;
  const tr = trialOf();
  const col = $('#panelBody .cover-col[data-target="alb"]');
  if (!tr.cover) tr.cover = { saved: { alb: T.alb, html: col && $('[data-cv]', col).innerHTML, note: col && $('[data-note]', col).textContent, rm: col && $('[data-cv-act="remove"]', col).disabled } };
  setCoverPending('alb', { url: c.cover_url }, c.thumb || c.cover_url, '保存するとこのジャケットにします');
  tr.cover.ci = ci; tr.cover.val = T.alb;
}
function trialUnputCover() {
  const tr = T.trial;
  if (!tr || !tr.cover) return;
  const sv = tr.cover.saved;
  if (T.alb === tr.cover.val) {   // そのあとで自分で別の画像にしていなければ
    T.alb = sv.alb;
    const col = $('#panelBody .cover-col[data-target="alb"]');
    if (col) { $('[data-cv]', col).innerHTML = sv.html; $('[data-note]', col).textContent = sv.note; $('[data-cv-act="remove"]', col).disabled = sv.rm; }
  }
  tr.cover = null;
}
function trialClear() {
  if (!T || !T.trial) return;
  T.trial.perTrack = null;
  Object.keys(T.trial.prev).forEach(trialUnput);
  trialUnputCover();
  T.trial = null;
  trialRefresh();
}
// 候補をまるごと試す（ほかの候補から入れていた分は戻してから）
function trialAll(ci) {
  if (T.trial) { Object.keys(T.trial.prev).forEach(trialUnput); trialUnputCover(); T.trial.perTrack = null; }
  const c = S.cands[ci];
  candKeys(c).forEach(k => trialPut(k, c.fields[k], ci));
  if (c.per_track) trialOf().perTrack = { ci, map: c.per_track };
  if (c.cover_url) trialPutCover(ci);
  S.candOpen = ci;
  trialRefresh();
}

// 欄の印・上のまとめ・候補のカードを今の試しに合わせる
function trialRefresh() {
  if (!T) return;
  const tr = T.trial || { prev: {}, put: {}, cover: null };
  $$('#panelBody .tag-form label[data-for]').forEach(lab => {
    const keys = (lab.dataset.for || '').split(' ');
    if (keys.some(k => k in tr.put)) {
      lab.classList.add('trial', 'dirty');
      lab.dataset.was = '前：' + keys.map(k => (k in tr.prev ? tr.prev[k].value : tagInput(k)?.value) || '（空）').join(' / ');
    } else {
      lab.classList.remove('trial'); delete lab.dataset.was;
      if (!keys.some(k => T.dirty.has(k))) lab.classList.remove('dirty');
    }
  });
  const sum = $('#trialSum');
  if (sum) {
    const rows = Object.entries(tr.put).map(([k, p]) => `<tr><th>${esc(TAG_NAMES[k] || k)}</th><td><div class="old${tr.prev[k].value ? '' : ' empty'}">${esc(tr.prev[k].value) || '（空）'}</div><div class="new">→ ${esc(p.v)}</div><div class="from">${esc(candName(p.ci))}</div></td><td><button class="x" data-undo="${k}" title="この項目だけ元に戻す">×</button></td></tr>`).join('');
    const cv = tr.cover ? `<tr><th>ジャケット</th><td><div class="cvs">${tr.cover.saved.html && /<img/.test(tr.cover.saved.html) ? tr.cover.saved.html : '<span class="muted">なし</span>'}<span>→</span><img src="${esc(S.cands[tr.cover.ci].thumb || S.cands[tr.cover.ci].cover_url)}" alt=""></div><div class="from">${esc(candName(tr.cover.ci))}</div></td><td><button class="x" data-undo="cover" title="ジャケットだけ元に戻す">×</button></td></tr>` : '';
    const pt = tr.perTrack ? `<tr><th>曲ごと</th><td><div class="new">→ 曲名・番号を ${Object.keys(tr.perTrack.map).length}曲に</div><div class="from">${esc(candName(tr.perTrack.ci))}</div></td><td><button class="x" data-undo="pertrack" title="曲ごとの値だけ元に戻す">×</button></td></tr>` : '';
    sum.hidden = !(rows || cv || pt);
    sum.innerHTML = `<div class="trial-title"><b>試し中</b><button class="ghost" data-undo="all">全部元に戻す</button></div><table>${rows}${cv}${pt}</table><div class="muted trial-note">まだファイルは変わっていません。下の「保存」で書き込みます</div>`;
    sum.onclick = e => {
      const u = e.target.closest('[data-undo]')?.dataset.undo;
      if (!u) return;
      if (u === 'all') { trialClear(); return; }
      if (u === 'cover') trialUnputCover(); else if (u === 'pertrack') tr.perTrack = null; else trialUnput(u);
      trialRefresh();
    };
  }
  if ($('#sugg .cand')) renderCands();
}

function renderCands() {
  const box = $('#sugg');
  const tr = (T && T.trial) || { put: {}, cover: null };
  box.innerHTML = S.candHead + S.cands.map((c, i) => {
    const ptOn = tr.perTrack?.ci === i;
    const f = c.fields;
    const no = f.track ? `${f.disc && f.disctotal > 1 ? f.disc + '-' : ''}${f.track}${f.tracktotal ? '/' + f.tracktotal : ''}` : '';
    const [t1, t2, t3] = T.multi
      ? [f.album || '（アルバム名なし）', f.albumartist || f.artist || '', [f.year, f.tracktotal && `全${f.tracktotal}曲`, f.genre].filter(Boolean).join(' · ')]
      : [f.title || '（曲名なし）', f.artist || '', [f.album, f.year, no && '#' + no, f.genre].filter(Boolean).join(' · ')];
    const used = Object.values(tr.put).filter(p => p.ci === i).length + (tr.cover && tr.cover.ci === i ? 1 : 0) + (ptOn ? 1 : 0);
    const open = S.candOpen === i;
    let detail = '';
    if (open) {
      const rows = candKeys(c).filter(k => f[k] !== undefined && f[k] !== '').map(k => {
        const on = tr.put[k] && tr.put[k].ci === i, same = String(f[k]) === trialOrig(k);
        return `<tr class="${on ? 'on' : ''}"><th>${esc(TAG_NAMES[k] || k)}</th><td>${esc(f[k])}</td><td>${same ? '<span class="muted">今と同じ</span>' : `<button data-pick="${i}:${k}" class="${on ? 'on' : ''}">${on ? '✓ 使用中' : '使う'}</button>`}</td></tr>`;
      }).join('');
      const cvOn = tr.cover && tr.cover.ci === i;
      const cv = c.cover_url ? `<tr class="${cvOn ? 'on' : ''}"><th>ジャケット</th><td><img src="${esc(c.thumb || c.cover_url)}" alt=""></td><td><button data-pick="${i}:cover" class="${cvOn ? 'on' : ''}">${cvOn ? '✓ 使用中' : '使う'}</button></td></tr>` : '';
      const ptRow = c.per_track ? `<tr class="${ptOn ? 'on' : ''}"><th>曲ごとの曲名・番号</th><td class="cand-titles">${(c.titles || []).map((x, j) => `${j + 1}. ${esc(x)}`).join('<br>')}</td><td><button data-pertrack="${i}" class="${ptOn ? 'on' : ''}">${ptOn ? '✓ 使用中' : '使う'}</button></td></tr>` : '';
      detail = `<div class="cand-detail"><table>${rows}${ptRow}${cv}</table></div>`;
    }
    return `<div class="cand${used ? ' using' : ''}${open ? ' open' : ''}" data-ci="${i}">
      <div class="cand-head" title="押すと項目ごとに選べます">
      ${c.thumb ? `<img src="${esc(c.thumb)}" alt="" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'noimg',textContent:'♪'}))">` : '<div class="noimg">♪</div>'}
      <div class="info">
        <div class="t">${esc(t1)}</div>
        <div class="a">${esc(t2)}</div>
        <div class="m">${esc(t3)}</div>${used ? `<div class="usedn">✓ ${used}項目を使用中</div>` : ''}
      </div>
      <div class="side2">
        <span class="src">${esc(c.source_label)}${c.source === 'local' || c.score == null ? '' : ` <span class="score${c.score >= 75 ? ' hi' : ''}" title="曲名・アーティスト・長さの近さ">${c.score}%</span>`}</span>
        <button data-all="${i}" title="この候補をまるごと試す（ほかの候補から入れた分は戻します）">全部試す</button>
        <span class="chev">${open ? '▲' : '▼ 項目ごと'}</span>
      </div></div>${detail}</div>`;
  }).join('');
}

// ---------- 設定 ----------

// 続きから再生する種類（チェックを変えたらすぐ保存）
function renderResumeKinds() {
  const box = $('#resumeKinds');
  if (!box) return;
  box.innerHTML = Object.keys(S.kindNames).map(k => `<label class="check"><input type="checkbox" data-rk="${k}"${S.resumeKinds.includes(k) ? ' checked' : ''}> ${esc(kindName(k))}</label>`).join('');
  const n = S.allTracks.filter(t => t.resume_pos).length;
  const clr = $('#resumeClearAll');
  clr.textContent = `覚えている続きの位置をすべて消す（${n}曲）`;
  clr.disabled = !n;
  clr.onclick = async () => {
    if (!(await ask(`${n}曲の続きの位置を消します。次からは最初から流します。よろしいですか？`, '消す'))) return;
    clearResume(S.allTracks.filter(t => t.resume_pos).map(t => t.id), true);
    renderResumeKinds();
  };
  box.onchange = async () => {
    const kinds = $$('[data-rk]', box).filter(x => x.checked).map(x => x.dataset.rk);
    try {
      S.resumeKinds = (await api('/api/settings/resume-kinds', { kinds })).resume_kinds;
      toast(S.resumeKinds.length ? `続きから再生：${S.resumeKinds.map(kindName).join('・')}` : '続きから再生をやめました');
      if (S.mode === 'list') drawRows();
    } catch (e) { toast(e.message, true); }
  };
}

const SET = { folders: [], exclude_dirs: [], auto: [], kinds: {} };
async function openSettings(tab) {
  let r;
  try { r = await api('/api/settings'); } catch (e) { toast(e.message, true); return; }
  SET.folders = r.folders;
  SET.offline = r.offline || [];
  SET.exclude_dirs = r.exclude_dirs || [];
  SET.auto = r.auto_folders || [];
  SET.kinds = r.folder_kinds || {};
  if (r.kinds) S.kindNames = r.kinds;
  S.resumeKinds = r.resume_kinds || [];
  renderResumeKinds();
  $('#patternInput').value = (r.exclude_patterns || []).join('\n');
  $$('.folder-box').forEach(renderFolderBox);
  // フォルダがまだなければライブラリから。設定はふつうの画面の 1 つ（タブを移るのも画面の移動。「戻る」で戻れる）
  const t = typeof tab === 'string' ? tab : !SET.folders.length ? 'lib' : 'top';   // ふつうはトップ（一覧）から
  S.setForce = true;   // 開くたびに中身を読み直す
  if (S.setQuery) { S.setQuery = ''; $('#search').value = ''; $('#setResults').hidden = true; }   // タブを選んだら、設定の検索はやめる
  if (S.view === 'settings' && S.arg === t) render();
  else await navigate('settings', t);
}
// 「✕ 閉じる」：設定を開く前の画面へ
const setOpen = () => S.view === 'settings';
function closeSettings() {
  if (!setOpen() && S.view !== 'organize') return;
  const b = S.beforeSettings && !['settings', 'organize'].includes(S.beforeSettings.view) ? S.beforeSettings : { view: S.tab || 'albums', arg: null };
  navigate(b.view, b.arg);
}

// ---------- 設定を検索（設定を開いているときの上の検索欄） ----------
// 見出し（h3・h4）ごとに、その下の文を集めて探す。中身は index.html にあるので、開いていないタブも探せる
function setSearchIndex() {
  const tabName = k => $(`#setSide [data-ss="${k}"]`)?.firstChild?.textContent.trim() || k;
  const out = [];
  for (const [k, l] of ORG_TABS) out.push({ tab: 'org', where: '整理', title: l, body: ORG_NOTES[k] || '', go: () => { ORG.tab = k; navigate('organize', k); } });
  for (const b of $$('#toolTabs [data-tool-tab]')) {
    const page = $(`[data-tool-page="${b.dataset.toolTab}"]`);
    out.push({ tab: 'tools', tool: b.dataset.toolTab, where: '便利機能', title: b.textContent.trim(), body: page?.querySelector('p')?.textContent || '' });
  }
  for (const sec of $$('#settings section[data-sec]:not([data-sec="top"])')) {
    const tab = sec.dataset.sec, hs = [...sec.querySelectorAll('h3, h4')];
    hs.forEach((h, i) => {
      if (h.textContent.trim() === tabName(tab)) return;   // タブの名前と同じ見出し（左のメニューで足りる）
      // 隠してある部分（この PC では使えない機能など）の見出しは出さない
      for (let p = h.parentElement; p && p !== sec; p = p.parentElement) if (p.hidden && !p.dataset.toolPage) return;
      const r = document.createRange();
      r.setStartAfter(h);
      if (hs[i + 1]) r.setEndBefore(hs[i + 1]); else r.setEnd(sec, sec.childNodes.length);
      const tool = h.closest('[data-tool-page]')?.dataset.toolPage;
      const where = tabName(tab) + (tool ? ' › ' + ($(`#toolTabs [data-tool-tab="${tool}"]`)?.textContent.trim() || '') : '');
      const title = h.textContent.trim();
      out.push({ tab, tool, where, title, body: r.toString().replace(/\s+/g, ' ').trim() + ' ' + (SET_KW[title] || ''), el: h });
    });
  }
  return out;
}
// 画面の言葉と違う呼び方で探しても見つかるように（見出し → 別の言い方）
const SET_KW = {
  '画面の色': 'テーマ ダーク ライト 明るい 暗い 黒 白 dark light',
  'キーボード': 'ショートカット キー 早見',
  '再生機器': 'スピーカー 出力 デバイス 排他 wasapi イヤホン ヘッドホン',
  '音量をそろえる（ReplayGain）': 'ボリューム 音量 ノーマライズ',
  '曲のつなぎ': 'クロスフェード ギャップレス フェード 曲間',
  '再生の記録（Last.fm・ListenBrainz）': 'スクロブル scrobble 履歴',
  '起動したとき': '続きから 再開',
  '起動': 'スタートアップ 自動起動 ポート',
  'AI から操作する（MCP）': 'claude クロード チャット',
  '左のメニュー': 'サイドバー サイド',
  'アンインストール': '削除 消す',
  'ラベル': 'タグ 色分け',
  '読み込むフォルダ': 'ライブラリ 追加 場所 ドライブ',
  'テレビなどから使う（DLNA）': 'テレビ upnp regza レグザ',
  '音楽アプリから使う（Subsonic 互換）': 'スマホ アプリ navidrome',
};
const setNorm = s => String(s || '').normalize('NFKC').toLowerCase();
function renderSetSearch() {
  const box = $('#setResults'), q = S.setQuery || '';
  const secs = $$('#settings section[data-sec]');
  $$('#setSide [data-ss]').forEach(b => b.classList.toggle('on', !q && b.dataset.ss === (S.arg || 'top')));   // 探しているあいだは、どのタブも選ばない
  if (!q) {
    box.hidden = true; box.innerHTML = '';
    secs.forEach(s => { s.hidden = s.dataset.sec !== (S.arg || 'top'); });
    return;
  }
  secs.forEach(s => { s.hidden = true; });
  box.hidden = false;
  $('#settings').scrollTop = 0;
  const words = setNorm(q).split(/\s+/).filter(Boolean);
  const hits = setSearchIndex().map(x => {
    const t = setNorm(x.title), b = setNorm(x.body), w = setNorm(x.where);
    if (!words.every(v => t.includes(v) || b.includes(v) || w.includes(v))) return null;
    return { ...x, score: words.filter(v => t.includes(v)).length * 10 + (words.some(v => t.startsWith(v)) ? 5 : 0) };
  }).filter(Boolean).sort((a, b) => b.score - a.score);
  const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mark = s => { let h = esc(s); for (const v of words) h = h.replace(new RegExp(reEsc(esc(v)), 'gi'), m => `<mark>${m}</mark>`); return h; };
  const snip = x => {
    const b = x.body; if (!b) return '';
    const n = setNorm(b), at = words.map(v => n.indexOf(v)).filter(i => i >= 0);
    const s = Math.max(0, (at.length ? Math.min(...at) : 0) - 30);
    return (s ? '…' : '') + b.slice(s, s + 110) + (b.length > s + 110 ? '…' : '');
  };
  box.innerHTML = `<h3>「${esc(q)}」の設定 <span class="muted" style="font-weight:normal;font-size:13px">${hits.length} 件</span></h3>`
    + (hits.length ? hits.slice(0, 60).map((x, i) => `<button class="set-hit" data-i="${i}"><span class="where">${esc(x.where)}</span><b>${mark(x.title)}</b><span class="snip">${mark(snip(x))}</span></button>`).join('')
      : '<p class="muted">見つかりませんでした。別の言葉で探してみてください。</p>');
  box.onclick = async e => {
    const b = e.target.closest('.set-hit');
    if (!b) return;
    const x = hits[+b.dataset.i];
    S.setQuery = ''; $('#search').value = ''; box.hidden = true; box.innerHTML = '';
    if (x.go) return x.go();
    if (x.tool) localStorage.setItem('mp.toolTab', x.tool);
    await openSettings(x.tab);
    if (x.tool) renderConvenienceTools();
    if (x.el) {
      x.el.scrollIntoView({ block: 'start' });
      x.el.classList.remove('set-flash'); void x.el.offsetWidth; x.el.classList.add('set-flash');
    } else $('#settings').scrollTop = 0;
  };
}
function showSettingsTab(tab) {
  S.setTab = tab;
  $$('#setTabs button').forEach(b => b.classList.toggle('on', b.dataset.st === tab));
  $$('#settings section').forEach(s => { s.hidden = s.dataset.sec !== tab; });
  if (tab === 'top') renderSetTop();
  if (tab === 'org') renderOrgCards();
  if (tab === 'tools') renderConvenienceTools();
  if (tab === 'lib') renderManaged();
  if (tab === 'lib') renderCdDefaults();
  if (tab === 'lib') renderLabelSettings();
  if (tab === 'lib') renderDiscogs();
  if (tab === 'lib') renderAcoustid();
  if (tab === 'play') renderPlaybackSettings();
  if (tab === 'ops' || tab === 'view') { $('#mouseSide').value = PB.mouseSide || 'nav'; $('#setBack').value = PB.setBack || 'tab'; $('#tagQuickEditLock').checked = !!PB.tagQuickEditLock; }
  if (tab === 'about') { $('#aboutVer').textContent = S.version ? `バージョン ${S.version}` : ''; $('#aboutData').textContent = S.dataDir || 'data フォルダ'; }
  if (tab === 'ops' || tab === 'view' || tab === 'start') { renderAutoStart(); renderNavOpts(); renderPort(); renderFreg(); }
  if (tab === 'ops' || tab === 'view' || tab === 'start') { $('#showAlbumArtist').checked = localStorage.getItem('mp.showAlbumArtist') !== '0'; $('#showTrackArtist').checked = localStorage.getItem('mp.showTrackArtist') !== '0'; $('#showAlias').checked = localStorage.getItem('mp.showAlias') !== '0'; $('#showComposer').checked = localStorage.getItem('mp.showComposer') !== '0'; $('#showLyricist').checked = localStorage.getItem('mp.showLyricist') !== '0';
    $('#themeSel').value = localStorage.getItem('mp.theme') || 'dark'; $('#showBack').checked = localStorage.getItem('mp.showBack') === '1'; $('#appUrl').textContent = location.origin + '/'; }
  if (tab === 'ai') { renderMcpRows(); renderMcpHttp(); }
}
// 設定のトップ：タブごとのカード。説明は、そのタブの見出しを並べて作る（見出しを足せば自動で増える）
function renderSetTop() {
  const strip = s => s.replace(/（[^）]*）/g, '').trim();
  const items = $$('#setSide [data-ss]').filter(b => !['top', 'close'].includes(b.dataset.ss)).map(b => {
    const k = b.dataset.ss;
    let parts;
    if (k === 'org') parts = ORG_TABS.map(([, l]) => l);
    else if (k === 'tools') parts = $$('#toolTabs [data-tool-tab]').map(x => x.textContent.trim());
    else {
      const sec = $(`#settings section[data-sec="${k}"]`);
      parts = sec ? [...sec.querySelectorAll('h3, h4')].filter(h => !h.closest('[hidden]:not(section)')).map(h => strip(h.textContent)) : [];
      if (k === 'about') parts = [S.version ? `バージョン ${S.version}` : '', 'アップデートの確認', ...parts];
    }
    const name = b.firstChild.textContent.trim(), cnt = b.querySelector('.cnt')?.textContent || '';
    parts = [...new Set(parts.filter(p => p && p !== name))];
    return `<button class="org-card" data-top="${k}"><b>${esc(name)}${cnt ? `<span class="cnt warn">${esc(cnt)}</span>` : ''}</b><span class="muted">${esc(parts.join('・'))}</span></button>`;
  });
  $('#setTopCards').innerHTML = items.join('');
}
$('#setTopCards').onclick = e => { const b = e.target.closest('[data-top]'); if (b) openSettings(b.dataset.top); };
$('#setTabs').onclick = e => { const b = e.target.closest('[data-st]'); if (b) openSettings(b.dataset.st); };
$('#openListening').onclick = () => navigate('listening');   // 聴いた記録（左のメニューから便利機能へ移した）
$('#toolTabs').onclick = e => {
  const b = e.target.closest('[data-tool-tab]');
  if (!b) return;
  localStorage.setItem('mp.toolTab', b.dataset.toolTab);
  renderConvenienceTools();
};
function renderConvenienceTools() {
  const tab = ['listen', 'ytm', 'obs', 'lan', 'bt'].includes(localStorage.getItem('mp.toolTab')) ? localStorage.getItem('mp.toolTab') : 'export';
  $$('#toolTabs [data-tool-tab]').forEach(b => b.classList.toggle('on', b.dataset.toolTab === tab));
  $$('[data-tool-page]').forEach(p => { p.hidden = p.dataset.toolPage !== tab; });
  if (tab === 'export') { renderLibraryExport(); renderAlbumExport(); renderPlaylistExport(); }
  else if (tab === 'obs') renderObs();
  else if (tab === 'lan') renderLan();
  else if (tab === 'bt') renderBt();
  else renderYtmTool();
}

// ---------- スマホの音をこの PC で（Bluetooth の受け側） ----------
let btBusy = '';
async function renderBt(r = null) {
  const box = $('#btList');
  if (!r) { box.innerHTML = '<div class="muted">読み込み中…</div>'; }
  try { r = r || await api('/api/btsink'); } catch (e) { $('#btErr').textContent = e.message; box.innerHTML = ''; return; }
  if ('phone' in r) { S.phone = r.phone; paintPhone(); }
  if ('lan_on' in r) renderBtSetup(r);
  $('#btErr').textContent = r.error || '';
  box.innerHTML = r.devices.length ? r.devices.map(d => {
    const on = d.state === 'Opened';
    const busy = btBusy === d.id;
    return `<div class="bt-row${on ? ' on' : ''}"><span class="ic">📱</span><span class="nm">${esc(d.name)}<small>${busy ? 'つないでいます…' : on ? 'この PC で鳴らしています' : d.enabled ? '' : '使えません'}</small></span>
      <button data-bt="${esc(d.id)}" data-bt-act="${on ? 'close' : 'open'}" ${busy || !d.enabled ? 'disabled' : ''} class="${on ? '' : 'primary'}">${on ? 'やめる' : 'つなぐ'}</button></div>`;
  }).join('') : '<div class="muted">ペアリングしたスマホが見つかりません。</div>';
}
$('#btList').addEventListener('click', async e => {
  const b = e.target.closest('[data-bt]');
  if (!b) return;
  const id = b.dataset.bt, act = b.dataset.btAct;
  if (act === 'open' && isPlaying() && !casting()) { togglePlay(); toast('Kanade の再生を止めました（スマホの音と重ならないように）'); }
  btBusy = id; renderBt({ devices: [...$('#btList').querySelectorAll('[data-bt]')].map(x => ({ id: x.dataset.bt, name: x.closest('.bt-row').querySelector('.nm').firstChild.textContent, enabled: true, state: x.dataset.btAct === 'close' ? 'Opened' : '' })), error: '' });
  let r = null;
  try { r = await api('/api/btsink', { action: act, id }); toast(act === 'open' ? 'スマホの音をこの PC で鳴らします' : 'スマホの音を鳴らすのをやめました'); }
  catch (err) { toast(err.message, true); }
  btBusy = '';
  renderBt(r);
});
$('#btRefresh').onclick = () => renderBt();
// スマホで流している曲（MacroDroid などから届く）
S.phone = null;
const phoneFresh = () => S.phone && Date.now() / 1000 - S.phone.at < 20 * 60 ? S.phone : null;
function paintPhone() {
  const p = phoneFresh(), el = $('#phoneNow');
  el.hidden = !p || isPlaying();
  if (p) el.textContent = `📱 ${p.title}${p.artist ? ' — ' + p.artist : ''}`;
  const box = $('#btPhone');
  if (box) box.innerHTML = p ? `<div class="bt-row on"><span class="ic">🎵</span><span class="nm">${esc(p.title)}<small>${esc(p.artist)}</small></span></div>`
    : '<div class="muted" style="font-size:12px">まだ届いていません（スマホで曲を流すと、ここに出ます）。</div>';
}
function renderBtSetup(r) {
  const box = $('#btSetup');
  if (!r.lan_on) {
    box.innerHTML = '<p class="muted" style="font-size:12px">使うには、まず「スマホ・ほかの PC から使う」をオンにしてください（その合言葉で受け取ります）。</p><div class="row"><button class="ghost" data-goto-lan>スマホ・ほかの PC から使う を開く</button></div>';
    return;
  }
  const u = r.phone_url;
  box.innerHTML = `<details class="bt-howto"><summary>MacroDroid の設定のしかた</summary><ol>
    <li>スマホに MacroDroid を入れて、「マクロを追加」。</li>
    <li><b>トリガー</b>：「通知」→「通知を受信」→ アプリで <b>YouTube Music</b> を選ぶ（「進行中の通知」も対象にする）。通知を読む許可を求められたら許可します。</li>
    <li><b>アクション</b>：「Web 操作」→「HTTP リクエスト」。方法は GET、URL に下の送り先を貼り、クエリパラメータを足します：<br>
      <code>title</code> ＝ <code>[not_title]</code>、<code>artist</code> ＝ <code>[notification]</code></li>
    <li>（あると便利）止めたら消す：トリガー「音楽／音声の再生」→「停止」、アクションは同じ送り先に <code>clear</code> ＝ <code>1</code>。</li>
  </ol>
  <div class="row"><code id="btPhoneUrl" class="ss-url">${esc(u)}</code><button class="ghost" data-copy-phone>送り先をコピー</button><button class="ghost" data-test-phone>試しに送る</button></div>
  <p class="muted" style="font-size:12px">送り先には合言葉が入っています。人に見せないでください。スマホが家の Wi-Fi（または Tailscale）につながっているときだけ届きます。</p></details>`;
}
$('#btSetup').addEventListener('click', async e => {
  if (e.target.closest('[data-goto-lan]')) return $('#toolTabs [data-tool-tab="lan"]').click();
  if (e.target.closest('[data-copy-phone]')) return navigator.clipboard.writeText($('#btPhoneUrl').textContent).then(() => toast('送り先をコピーしました'));
  if (e.target.closest('[data-test-phone]')) {
    try {
      await fetch($('#btPhoneUrl').textContent + '&title=' + encodeURIComponent('テストの曲（どんま）') + '&artist=' + encodeURIComponent('どんま'), { mode: 'no-cors' });
      setTimeout(() => api('/api/phone').then(r => { S.phone = r.phone; paintPhone(); toast(r.phone ? '届きました' : '届きませんでした（「スマホ・ほかの PC から使う」が動いているか見てください）', !r.phone); }), 400);
    } catch (err) { toast('送れませんでした：' + err.message, true); }
  }
});
['play', 'pause'].forEach(ev => onAudio(ev, () => paintPhone()));
setInterval(paintPhone, 60000);
api('/api/phone').then(r => { S.phone = r.phone; paintPhone(); }).catch(() => {});
$$('#settings [data-close]').forEach(b => { b.onclick = closeSettings; });
const ncase = p => p.replace(/[\\/]+$/, '').toLowerCase();
const isAutoFolder = f => SET.auto.some(a => ncase(a) === ncase(f));
const folderKind = f => Object.entries(SET.kinds).find(([a]) => ncase(a) === ncase(f))?.[1] || 'music';
const kindSelect = f => `<select class="fl-kind" data-kpath="${esc(f)}" title="このフォルダの曲の種類。ミュージック以外にすると、左のメニューで別のライブラリとして分けて見られます">${Object.entries(S.kindNames).map(([k, n]) => `<option value="${k}"${folderKind(f) === k ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>`;
// 読み込むフォルダの中のフォルダに付けた種類（種類ごとの取り込み先など）。ここで変える・外せる
const subKindRows = list => Object.keys(SET.kinds).filter(f => !list.some(x => ncase(x) === ncase(f)))
  .map(f => `<li class="fl-sub"><span class="fl-path" title="中のフォルダに付けた種類">↳ ${esc(f)}</span>${kindSelect(f)}<button class="ghost" data-kunset="${esc(f)}" title="種類を外す（ミュージックに戻す）">✕</button></li>`).join('');
const isOffline = f => (SET.offline || []).some(o => ncase(o) === ncase(f));
// 場所を付け替える：見つからない読み込むフォルダを、新しい場所へ（番号はそのままなので★・プレイリストなどが残る）
async function relocateFolder(old) {
  let r;
  try { r = await api('/api/relocate', { old, dry: true }); } catch (er) { toast(er.message, true); return; }
  if (!r.ok) return;
  const miss = r.count - r.found;
  if (!await ask(`「${old}」を「${r.new}」に付け替えますか？\n${r.count.toLocaleString()}曲のうち ${r.found.toLocaleString()}曲が新しい場所で見つかりました。${miss ? `\n見つからない ${miss.toLocaleString()}曲は、次に読み込んだときに一覧から外れます（★・プレイリストからも消えます）。` : ''}${r.merged ? `\n新しい場所でもう読み込んだ ${r.merged.toLocaleString()}曲は、前の★・プレイリスト・再生回数のほうにまとめます。` : ''}`, '付け替える')) return;
  try {
    r = await api('/api/relocate', { old, new: r.new });
    toast(`付け替えました（${r.count.toLocaleString()}曲）。読み込み直しています…`);
    const s = await api('/api/settings');
    SET.folders = s.folders; SET.offline = s.offline || []; SET.auto = s.auto_folders || []; SET.kinds = s.folder_kinds || {};
    $$('.folder-box[data-list]').forEach(renderFolderBox);
    S.rootFolders = null; S.wasScanning = true; setTimeout(pollStatus, 500);
  } catch (er) { toast(er.message, true); }
}
function renderFolderBox(box) {
  const key = box.dataset.list;
  const list = SET[key];
  box.innerHTML = `
    <ul class="folder-list">${list.length
      ? list.map((f, i) => `<li><span class="fl-path">${esc(f)}${key === 'folders' && isOffline(f) ? ' <b class="fl-off">見つかりません</b>' : ''}</span>${key === 'folders' && isOffline(f) ? `<button class="ghost" data-reloc="${i}" title="ドライブの文字が変わった・別の PC に移したとき。★・ラベル・プレイリスト・再生回数を引き継ぎます">場所を付け替える…</button>` : ''}${key === 'folders' ? `<label class="check fl-auto" title="この中の曲・ミュージックビデオのタグを直したら、「ファイル名の整理」の並べ方でファイル名とフォルダも付け直す"><input type="checkbox" data-auto="${i}" ${isAutoFolder(f) ? 'checked' : ''}> タグを直したら付け直す</label>${kindSelect(f)}` : ''}<button class="ghost" data-rm="${i}" title="外す">✕</button></li>`).join('')
      : `<li class="none">${key === 'folders' ? 'まだフォルダがありません' : 'なし'}</li>`}${key === 'folders' ? subKindRows(list) : ''}</ul>
    ${key === 'folders' && list.some(isOffline) ? '<p class="muted small">見つからないフォルダの曲は、★・ラベル・プレイリスト・再生回数を消さずに残してあります（一覧には出しません）。外付けのドライブならつないでから「読み込み直す」、場所が変わったなら「場所を付け替える」。</p>' : ''}
    <div class="row">
      <button data-pick>フォルダを選ぶ…</button>
      <input placeholder="またはフォルダの場所を貼り付け">
      <button data-add>追加</button>
    </div>`;
  const add = p => {
    p = (p || '').trim().replace(/^"(.*)"$/, '$1');
    if (p && !list.includes(p)) list.push(p);
    renderFolderBox(box);
  };
  box.onchange = async e => {
    const ks = e.target.closest('[data-kpath]');
    if (ks) {
      // フォルダの種類はすぐ覚える（読み直しはいらない）。足したばかりのフォルダでも、曲は読み込んだときにこの種類になる
      const f = ks.dataset.kpath;
      const next = Object.fromEntries(Object.entries(SET.kinds).filter(([a]) => ncase(a) !== ncase(f)));
      if (ks.value !== 'music') next[f] = ks.value;
      try {
        SET.kinds = (await api('/api/settings/folder-kinds', { kinds: next })).folder_kinds;
        $$('.folder-box[data-list]').forEach(renderFolderBox);   // 中のフォルダの行を出し直す
        await loadTracks();
        const n = S.allTracks.filter(t => underDir(t.path, f)).length;
        toast(`「${f.replace(/[\\/]+$/, '').split(/[\\/]/).pop()}」を「${kindName(ks.value)}」にしました${n ? `（${n}曲）` : ''}` + (ks.value !== 'music' && n ? '\n左のメニューの「' + kindName(ks.value) + '」から見られます' : ''));
      } catch (err) { toast(err.message, true); }
      return;
    }
    const cb = e.target.closest('[data-auto]');
    if (!cb) return;
    const f = list[+cb.dataset.auto];
    if (cb.checked && !(await ask(`「${f.replace(/[\\/]+$/, '').split(/[\\/]/).pop()}」フォルダの中の曲とミュージックビデオは、タグを直すとファイル名とフォルダも自動で付け直します（曲の並べ方は「整理」→「ファイル名の整理」、MV は取り込み先の設定の並べ方）。\n\nほかのソフト（MediaGo・iTunes・同期ソフトなど）でも使っているフォルダには付けないでください。ファイルの場所が変わると、そちらのプレイリストなどが切れます。`, '付け直す'))) { cb.checked = false; return; }
    SET.auto = SET.auto.filter(a => ncase(a) !== ncase(f));
    if (cb.checked) SET.auto.push(f);
    // すでに保存されているフォルダなら、すぐ覚える（読み直しはしない）。足したばかりのフォルダは「保存して読み込む」で
    try { SET.auto = (await api('/api/settings/auto-folders', { folders: SET.auto })).auto_folders; } catch (err) { toast(err.message, true); }
  };
  box.onclick = async e => {
    const ku = e.target.closest('[data-kunset]');
    if (ku) { const sel = $(`select[data-kpath="${CSS.escape(ku.dataset.kunset)}"]`, box); if (sel) { sel.value = 'music'; sel.dispatchEvent(new Event('change', { bubbles: true })); } return; }
    const rl = e.target.closest('[data-reloc]');
    if (rl) { relocateFolder(list[+rl.dataset.reloc]); return; }
    const rm = e.target.closest('[data-rm]');
    if (rm) { list.splice(+rm.dataset.rm, 1); renderFolderBox(box); }
    if (e.target.closest('[data-add]')) add($('input', box).value);
    if (e.target.closest('[data-pick]')) {
      try { add((await api('/api/pick-folder', {})).path); } catch (err) { toast(err.message, true); }
    }
  };
  $('input', box).onkeydown = e => { if (e.key === 'Enter') add(e.target.value); };
}
$('#btnSettings').onclick = openSettings;
// 設定で Esc：設定を開く前の画面へ（上に小さな画面が開いているときは、そちらが先。入力中は閉じない）
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !setOpen() || document.querySelector('dialog[open]') || document.fullscreenElement) return;
  if (e.target.closest?.('input, textarea, select')) return;
  e.preventDefault();
  closeSettings();
});
// ---------- アーティストの名義 ----------
async function saveAliases(groups) {
  try {
    const r = await api('/api/artist-aliases', { groups });
    S.aliasGroups = toAliasGroups(r.groups);
    S.allTracks.forEach(t => { delete t._hay; }); searchCache = { q: null, tests: [] }; aliasCache = new Map();
    render();
    return true;
  } catch (e) { toast(e.message, true); return false; }
}
// まとまりを入れる：同じ名前を持つほかのまとまりからは、その名前を外す（old はそのまとまりの前の形）
function putAliasGroup(g, old = null) {
  const taken = new Set(groupNames(g).map(normStr));
  const out = [];
  for (const x of S.aliasGroups) {
    if (x === old) continue;
    const y = { display: x.display.filter(n => !taken.has(normStr(n))), name: taken.has(normStr(x.name)) ? '' : x.name,
                aliases: x.aliases.filter(n => !taken.has(normStr(n))), units: x.units };
    if (groupNames(y).length >= 2 || (groupNames(y).length && y.units.length)) out.push(y);
  }
  if (g) out.push(g);
  return out;
}
// ライブラリにある名前（アーティスト・作曲者・作詞者）
// 名義の整理の印（ignored：「登録しない」名前、dismissed：「違う」と言った候補）
async function saveAliasMarks(kind, add = [], remove = []) {
  try { S.aliasMarks = (await api('/api/alias-marks', { kind, add, remove })).marks; render(); return true; }
  catch (e) { toast(e.message, true); return false; }
}
// まとめられそうな名前：書き方が少しだけ違う（全角・半角、大文字・小文字、空白・記号、カタカナ・ひらがな）
const aliasFold = s => normKey(s).replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
function aliasCandidates(counts, ignored) {
  const groupOf = new Map();
  S.aliasGroups.forEach((g, i) => groupNames(g).forEach(n => groupOf.set(normStr(n), i)));
  const dismissed = new Set(S.aliasMarks?.dismissed || []);
  const byKey = new Map();
  for (const [n, k] of counts) {
    if (ignored.has(normStr(n))) continue;
    const key = aliasFold(n);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push([n, k]);
  }
  const out = [];
  for (const list of byKey.values()) {
    // 大文字・小文字（と全角・半角）だけの違いは、もう同じ名前として扱っている
    const uniq = [...new Map(list.map(x => [normStr(x[0]), x])).values()];
    if (uniq.length < 2) continue;
    const gi = [...new Set(uniq.map(([n]) => groupOf.get(normStr(n))).filter(i => i != null))];
    if (gi.length > 1) continue;   // 別々のまとまりに入っている名前どうしは、人が決める
    const loose = uniq.filter(([n]) => !groupOf.has(normStr(n)));
    if (!loose.length) continue;
    const sig = uniq.map(([n]) => normStr(n)).sort().join('\u0001');
    if (dismissed.has(sig)) continue;
    const junk = n => n.length - normKey(n).length;   // 曲の数が同じなら、空白・記号の少ない名前を代表に
    uniq.sort((a, b) => b[1] - a[1] || junk(a[0]) - junk(b[0]) || collator.compare(a[0], b[0]));
    const g = gi.length ? S.aliasGroups[gi[0]] : null;
    out.push({ sig, names: uniq, group: g, songs: uniq.reduce((n, x) => n + x[1], 0),
      add: g ? { display: [...g.display], name: g.name, aliases: loose.map(x => x[0]), units: [] }
        : { display: [], name: uniq[0][0], aliases: uniq.slice(1).map(x => x[0]), units: [] } });
  }
  return out.sort((a, b) => b.songs - a.songs || collator.compare(a.names[0][0], b.names[0][0]));
}
function libraryNames() {
  const all = new Map();
  S.allTracks.forEach(t => new Set([t.artist, t.albumartist, t.composer, t.lyricist].filter(Boolean)).forEach(x => all.set(x, (all.get(x) || 0) + 1)));
  return all;
}
// 名前の欄（Enter・「足す」で足す、× で外す）
function chipList(box, input, btn, list, move = null) {
  const draw = () => {
    box.innerHTML = list.length ? list.map((n, i) => `<span class="chip">${esc(n)}${move ? `<button data-mv="${i}" title="${move.title}">${move.icon}</button>` : ''}<button data-rm="${i}" title="外す">×</button></span>`).join('')
      : '<span class="muted">なし</span>';
  };
  box._draw = draw;
  const add = () => {
    for (const v of input.value.split(/\s*[,、，]\s*/).map(x => x.trim()).filter(Boolean))
      if (!list.some(n => normStr(n) === normStr(v))) list.push(v);
    input.value = ''; draw(); input.focus();
  };
  box.onclick = e => {
    const b = e.target.closest('[data-rm]');
    if (b) { list.splice(+b.dataset.rm, 1); draw(); return; }
    const m = e.target.closest('[data-mv]');
    if (m && move) { const [n] = list.splice(+m.dataset.mv, 1); if (!move.to.some(x => normStr(x) === normStr(n))) move.to.push(n); draw(); move.box._draw?.(); }
  };
  btn.onclick = add;
  input.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); add(); } };
  input.value = '';
  draw();
  return add;
}
// 名義の登録・編集（アーティストの画面・整理から）。name を渡すと、その名前のまとまり（なければ新しく）
function openAliasDlg(name = '', group = null) {
  const d = $('#aliasDlg');
  const old = group || (name ? aliasGroupOf(name) : null);
  const display = old ? [...old.display] : name ? [name] : [];
  const aliases = old ? [...old.aliases] : [];
  const units = old ? [...old.units] : [];
  $('#aliasDlgTitle').textContent = old ? '名義を編集' : name ? `「${name}」の名義を登録` : '名義を登録';
  $('#aliasName').value = old ? old.name : '';
  $('#aliasRemove').hidden = !old;
  $('#aliasNames').innerHTML = [...libraryNames().keys()].sort(collator.compare).slice(0, 3000).map(x => `<option value="${esc(x)}">`).join('');
  const addD = chipList($('#aliasDispChips'), $('#aliasDispAdd'), $('#aliasDispBtn'), display);
  const addA = chipList($('#aliasChips'), $('#aliasAdd'), $('#aliasAddBtn'), aliases, { icon: '↓', title: '参加（ユニット・合作）へ移す', to: units, box: $('#aliasUnitChips') });
  const addU = chipList($('#aliasUnitChips'), $('#aliasUnitAdd'), $('#aliasUnitBtn'), units, { icon: '↑', title: '名義へ移す', to: aliases, box: $('#aliasChips') });
  $('#aliasCancel').onclick = () => d.close();
  // JSON で編集：項目ごと ⇄ JSON を切り替える（切り替えるときに中身を移す）
  let jsonMode = false;
  const toJson = () => JSON.stringify({ display, name: $('#aliasName').value.trim(), aliases, units }, null, 2);
  const fromJson = () => {
    let j;
    const raw = $('#aliasJson').value.trim().replace(/^[\s\S]*?```(?:json)?\s*([\s\S]*?)\s*```[\s\S]*$/, '$1');   // AI の答えのコードブロックの中だけ
    try { j = JSON.parse(raw); } catch (e) { toast('JSON を読めませんでした：' + e.message, true); return false; }
    if (Array.isArray(j)) j = j[0] || {};
    const g = parseAliasBulk(JSON.stringify([j]))[0];
    if (!g) { toast('JSON を読めませんでした', true); return false; }
    display.splice(0, display.length, ...g.display); aliases.splice(0, aliases.length, ...g.aliases); units.splice(0, units.length, ...g.units);
    $('#aliasName').value = g.name;
    [$('#aliasDispChips'), $('#aliasChips'), $('#aliasUnitChips')].forEach(b => b._draw?.());
    return true;
  };
  const setMode = json => {
    if (json === jsonMode) return;
    if (json) {
      if ($('#aliasDispAdd').value.trim()) addD();
      if ($('#aliasAdd').value.trim()) addA();
      if ($('#aliasUnitAdd').value.trim()) addU();
      $('#aliasJson').value = toJson();
    } else if (!fromJson()) return;
    jsonMode = json;
    $('#aliasJsonBox').hidden = !json; $('#aliasFormBox').hidden = json;
    $('#aliasModeJson').classList.toggle('on', json); $('#aliasModeForm').classList.toggle('on', !json);
    if (json) $('#aliasJson').focus();
  };
  $('#aliasModeJson').onclick = () => setMode(true);
  $('#aliasAi').onclick = async () => {
    const cur = jsonMode ? $('#aliasJson').value : (setMode(true), $('#aliasJson').value);
    try { await navigator.clipboard.writeText(aliasPromptOne(cur)); } catch { toast('コピーできませんでした', true); return; }
    setMode(true);
    $('#aliasJson').select();
    toast('お願い文をコピーしました。AI に送って、返ってきた JSON をこの欄に貼ってください（今の中身を選んであるので、そのまま貼ると置き換わります）');
  };
  $('#aliasModeForm').onclick = () => setMode(false);
  $('#aliasJsonBox').hidden = true; $('#aliasFormBox').hidden = false;   // いつも項目ごとで開く
  $('#aliasModeJson').classList.remove('on'); $('#aliasModeForm').classList.add('on');
  $('#aliasSave').onclick = async () => {
    if (jsonMode && !fromJson()) return;
    if ($('#aliasDispAdd').value.trim()) addD();
    if ($('#aliasAdd').value.trim()) addA();
    if ($('#aliasUnitAdd').value.trim()) addU();
    const g = { display: [...display], name: $('#aliasName').value.trim(), aliases: aliases.filter(n => !display.some(x => normStr(x) === normStr(n))), units: [...units] };
    if (groupNames(g).length < 2 && !(groupNames(g).length && units.length)) { toast('代表名・名前・名義のうち 2つ以上か、名前と参加を入れてください', true); return; }
    if (await saveAliases(putAliasGroup(g, old))) { d.close(); toast('名義を保存しました'); if (S.view === 'organize') render(); }
  };
  $('#aliasRemove').onclick = async () => {
    if (!(await ask('この名義のまとまりを消しますか？（タグはそのまま）', '消す'))) return;
    if (await saveAliases(putAliasGroup(null, old))) { d.close(); toast('名義のまとまりを消しました'); }
  };
  d.showModal();
  (old ? $('#aliasAdd') : $('#aliasName')).focus();
}

// 一括登録：JSON（[{display, name, aliases}]・日本語の項目名・前の {名前: [名義]}）、「名前 = 名義, …」の行、wiki などの表（タブ・| 区切り、1 列目が名前）
function parseAliasBulk(text) {
  text = text.trim();
  if (!text) return [];
  const list = v => (Array.isArray(v) ? v : v ? String(v).split(/\s*[,、，/／]\s*/) : []).map(x => String(x).trim()).filter(Boolean);
  const j = text.replace(/^```(?:json)?\s*|\s*```$/g, '');
  if (/^[[{]/.test(j)) {
    let data;
    try { data = JSON.parse(j); } catch (e) { throw new Error('JSON を読めませんでした：' + e.message); }
    if (!Array.isArray(data)) {
      if (Array.isArray(data.groups)) data = data.groups;
      else data = Object.entries(data).map(([k, v]) => ({ name: k, aliases: v }));
    }
    return data.map(g => ({ display: list(g.display ?? g['代表名']), name: String(g.name ?? g['名前'] ?? g['本名'] ?? '').trim(),
      aliases: list(g.aliases ?? g['名義'] ?? g['別名義']), units: list(g.units ?? g['参加'] ?? g['ユニット'] ?? g['合作']) }));
  }
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let name, rest;
    if (line.includes('=')) { const at = line.indexOf('='); name = line.slice(0, at).trim(); rest = [line.slice(at + 1)]; }
    else if (/[\t|]/.test(line)) {
      const cells = (line.includes('\t') ? line.split('\t') : line.replace(/^\||\|$/g, '').split('|')).map(c => c.replace(/^[~!*]+/, '').trim()).filter(Boolean);
      [name, ...rest] = cells;
      if (!name || /^(名義|名前|本名|アーティスト|アーティスト名|artist|name)$/i.test(name)) continue;   // 表の見出し
    } else continue;
    out.push({ display: [], name, aliases: rest.flatMap(list), units: [] });
  }
  return out;
}
// CSV・Excel の表（1 行目が見出し）→ まとまり。見出しは書き出しと同じ（代表名・名前（本名など）・名義・参加…）
function aliasGroupsFromRows(records) {
  if (records.length < 2) throw new Error('名義の行がありません');
  const headers = records[0].map(normKey);
  const col = aliases => headers.findIndex(h => aliases.some(a => h === normKey(a)));
  const c = { display: col(['代表名', 'display']), name: col(['名前（本名など）', '名前', '本名', 'name']),
    aliases: col(['名義', '別名義', 'aliases']), units: col(['参加しているユニット・合作', '参加（ユニット・合作）', '参加', 'ユニット', 'units']) };
  if (c.name < 0 && c.display < 0) throw new Error('「代表名」か「名前（本名など）」の列が見つかりません（Kanade で書き出した表を直して使ってください）');
  const list = v => String(v ?? '').split(/\s*[,、，/／]\s*/).map(x => x.trim()).filter(Boolean);
  return records.slice(1).map(r => ({ display: c.display >= 0 ? list(r[c.display]) : [], name: c.name >= 0 ? String(r[c.name] ?? '').trim() : '',
    aliases: c.aliases >= 0 ? list(r[c.aliases]) : [], units: c.units >= 0 ? list(r[c.units]) : [] }))
    .filter(g => g.display.length || g.name || g.aliases.length);
}
// 入ってきたまとまりを、今の登録に足す（同じ名前があるまとまりには混ぜる）。replace なら置き換える
function mergeAliasGroups(incoming, replace) {
  let groups = replace ? [] : S.aliasGroups.map(g => ({ display: [...g.display], name: g.name, aliases: [...g.aliases], units: [...g.units] }));
  let added = 0, merged = 0;
  for (const raw of incoming) {
    const g = { display: raw.display || [], name: raw.name || '', aliases: raw.aliases || [], units: raw.units || [] };
    if (groupNames(g).length < 2 && !(groupNames(g).length && g.units.length)) continue;
    const keys = new Set(groupNames(g).map(normStr));
    const hit = groups.find(x => groupNames(x).some(n => keys.has(normStr(n))));
    if (hit) {
      const uniq = arr => arr.filter((n, i) => arr.findIndex(m => normStr(m) === normStr(n)) === i);
      hit.display = uniq([...hit.display, ...g.display]);
      hit.name = hit.name || g.name;
      hit.aliases = uniq([...hit.aliases, ...g.aliases, ...(g.name && hit.name !== g.name ? [g.name] : [])])
        .filter(n => !hit.display.some(d => normStr(d) === normStr(n)) && normStr(n) !== normStr(hit.name));
      hit.units = uniq([...hit.units, ...g.units]);
      merged++;
    } else { groups.push(g); added++; }
  }
  return { groups, added, merged };
}
// AI に頼むときの決まりと答えの形（全体・1 人のどちらでも使う）
const ALIAS_RULES = `大事な決まり：
- aliases には「その人ひとりの別名義」だけを入れます。一緒に曲を作った人・ボーカル・ユニットの相方など、ほかの人の名前は絶対に入れないでください。
- ユニットや合作の名前（その人が加わっているもの）は units に入れます。ただし「A vs. B」「A feat. B」「A & B」のように、その人の名前が書いてあるものは入れなくてかまいません。
- 表記ゆれ（記号の違い、半角・全角など）は aliases に入れます。大文字・小文字だけの違いは入れなくてかまいません。
- display は一覧に出す名前なので、ふつうは 1 つにしてください。
- あなたが確かに知っていることだけを書いてください。自信がないものは入れないでください。

項目：
- display：音楽プレイヤーのアーティスト一覧に出す名前（ふつうは 1 つ）
- name：本名・中心になる名前（わからなければ ""）
- aliases：その人ひとりのほかの名義・表記ゆれ
- units：その人が加わっているユニット・合作の名前（片方向。なければ []）`;
// 1 人分のお願い文（今の中身を直す・足す）
function aliasPromptOne(cur) {
  const names = [...libraryNames().entries()].sort((a, b) => b[1] - a[1]).slice(0, 1500).map(([n]) => n);
  return `音楽プレイヤーに登録している、あるアーティストの名義のまとまりです。間違いを直して、足りない名義・ユニットを足してください。
ほかの人の名前が入っていたら外してください。

今の登録：
${cur}

${ALIAS_RULES}

答えは、同じ形の JSON（1 つのオブジェクト）だけを、コードブロックで返してください（説明はいりません）。

参考：私のライブラリにあるアーティスト・作曲者・作詞者の名前（この中にある名義なら、同じ書き方で入れてください）：
${names.join('\n')}`;
}
// AI に頼むときのお願い文（ライブラリの名前を付ける）
function aliasPrompt() {
  const names = [...libraryNames().entries()].sort((a, b) => b[1] - a[1]).slice(0, 1500).map(([n]) => n);
  return `次は私の音楽ライブラリにあるアーティスト・作曲者・作詞者の名前です。
同じ人の別名義をまとめてください。ライブラリにない名義を足すのはかまいません。

${ALIAS_RULES}

答えは次の形の JSON（配列）だけを、コードブロックで返してください（説明はいりません）。

[
  {"display": ["donnma"], "name": "どんま", "aliases": ["DONNMA*"], "units": ["どんまーず"]}
]

名前の一覧：
${names.join('\n')}`;
}

function orgAliases(body) {
  S.mode = 'org';
  const q = normStr(ORG.aliasQ || '');
  const view = ORG.aliasView || 'groups';
  const counts = libraryNames();
  const songs = g => groupNames(g).reduce((n, x) => n + (counts.get(x) || 0), 0);
  const hit = names => !q || names.some(n => normStr(n).includes(q));
  const groups = S.aliasGroups.map((g, i) => ({ g, i })).filter(({ g }) => hit([...groupNames(g), ...g.units]))
    .sort((a, b) => collator.compare(a.g.display[0] || a.g.name || a.g.aliases[0], b.g.display[0] || b.g.name || b.g.aliases[0]));
  // 未分類：ライブラリにあって、どのまとまりにも入っていない名前（曲の多い順）
  const inGroup = new Set(S.aliasGroups.flatMap(g => [...groupNames(g), ...g.units]).map(normStr));
  const ignored = new Set((S.aliasMarks?.ignored || []).map(normStr));
  const loose = [...counts.entries()].filter(([n]) => !inGroup.has(normStr(n)) && !ignored.has(normStr(n)));
  const ignoredHit = (S.aliasMarks?.ignored || []).filter(n => !inGroup.has(normStr(n)) && hit([n])).map(n => [n, counts.get(n) || 0])
    .sort((a, b) => collator.compare(a[0], b[0]));
  const cands = view === 'groups' || view === 'ignored' ? [] : aliasCandidates(counts, ignored).filter(c => hit(c.names.map(x => x[0])));
  const CAND_LIMIT = 50;
  const candBox = cands.length ? `<div class="al-cands"><div class="row"><h4 class="al-h">まとめられそうな名前（${cands.length}）</h4>
      <span class="muted small">書き方が少しだけ違う名前です（全角・半角、空白・記号、カタカナ・ひらがな）。タグは書き換えません。</span><span class="sp"></span>
      <button class="ghost small" id="alCandAll">表示中を全部まとめる</button></div>
    ${cands.slice(0, ORG.aliasCandMore ? Infinity : CAND_LIMIT).map((c, i) => `<div class="al-cand"><span class="main-col">${c.names.map(([n, k]) => `<span class="al">${esc(n)} <small class="muted">${k}</small></span>`).join(' ')}
      ${c.group ? `<small class="muted">→「${esc(c.group.display[0] || c.group.name || c.group.aliases[0])}」の名義に足す</small>` : `<small class="muted">→「${esc(c.add.name)}」でまとめる</small>`}</span>
      <button class="small" data-cand-ok="${i}">まとめる</button><button class="ghost small" data-cand-no="${i}" title="この候補はもう出さない">違う</button></div>`).join('')}
    ${cands.length > CAND_LIMIT && !ORG.aliasCandMore ? `<div class="row"><button class="ghost" id="alCandMore">残り ${cands.length - CAND_LIMIT}件も出す</button></div>` : ''}</div>` : '';
  const looseHit = loose.filter(([n]) => hit([n])).sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0]));
  const LIMIT = 300;
  const chips = (arr, cls) => arr.map(n => `<span class="${cls}">${esc(n)}</span>`).join('');
  const groupOpts = S.aliasGroups.map((g, i) => ({ i, l: g.display[0] || g.name || g.aliases[0] })).sort((a, b) => collator.compare(a.l, b.l))
    .map(o => `<option value="${o.i}">${esc(o.l)}</option>`).join('');
  const groupTable = groups.length ? `<table class="al-table"><thead><tr><th>代表名</th><th>名前（本名など）</th><th>名義</th><th>参加（ユニット・合作）</th><th>曲</th><th></th></tr></thead><tbody>${groups.map(({ g, i }) => `<tr>
        <td>${chips(g.display, 'disp')}</td><td>${esc(g.name)}</td><td>${chips(g.aliases, 'al')}</td><td>${chips(g.units, 'al unit')}</td><td class="muted">${songs(g)}</td>
        <td><button class="ghost small" data-al-edit="${i}">編集</button></td></tr>`).join('')}</tbody></table>`
    : `<div class="empty-msg">${S.aliasGroups.length ? '当てはまる名義はありません。' : 'まだ登録していません。'}</div>`;
  const looseTable = looseHit.length ? `<div class="row al-loose-acts"><span class="muted small">名義が 1 つだけの人は「登録しない」にすると、未分類から外れます（「登録しない」の一覧から戻せます）。</span><span class="sp"></span>
      <button class="ghost small" id="alCheckAll">表示中を全部チェック</button><button class="small" id="alIgnoreChecked">チェックしたものを登録しない</button></div>
    <table class="al-table loose"><thead><tr><th></th><th>名前（まだどこにも入っていない）</th><th>曲</th><th></th></tr></thead><tbody>${looseHit.slice(0, ORG.aliasMore ? Infinity : LIMIT).map(([n, k]) => `<tr>
        <td><input type="checkbox" data-al-chk="${esc(n)}"></td><td><a href="#" data-al-open="${esc(n)}">${esc(n)}</a></td><td class="muted">${k}</td>
        <td><button class="ghost small" data-al-new="${esc(n)}">登録</button>${groupOpts ? `<button class="ghost small" data-al-joinbtn="${esc(n)}" title="今あるまとまりに、名義か参加として足す">足す…</button>` : ''}<button class="ghost small" data-al-ignore="${esc(n)}" title="名義が 1 つだけの人など。未分類から外す">登録しない</button></td></tr>`).join('')}</tbody></table>
      ${looseHit.length > LIMIT && !ORG.aliasMore ? `<div class="row"><button class="ghost" id="alMore">残り ${looseHit.length - LIMIT}件も出す</button></div>` : ''}`
    : '<div class="empty-msg">未分類の名前はありません。</div>';
  const ignoredTable = ignoredHit.length ? `<div class="row al-loose-acts"><span class="muted small">「登録しない」にした名前です。戻すと未分類に出ます。</span><span class="sp"></span><button class="ghost small" id="alUnignoreAll">表示中を全部戻す</button></div>
    <table class="al-table loose"><thead><tr><th>名前</th><th>曲</th><th></th></tr></thead><tbody>${ignoredHit.map(([n, k]) => `<tr>
      <td><a href="#" data-al-open="${esc(n)}">${esc(n)}</a></td><td class="muted">${k}</td><td><button class="ghost small" data-al-unignore="${esc(n)}">戻す</button></td></tr>`).join('')}</tbody></table>`
    : '<div class="empty-msg">「登録しない」にした名前はありません。</div>';
  const tab = (k, l, n) => `<button data-al-view="${k}" class="${view === k ? 'on' : ''}">${l}${n != null ? `<span class="cnt">${n}</span>` : ''}</button>`;
  body.innerHTML = `<div class="org-pad">
    <p class="org-lead">同じ人の名義をまとめます。どの名義で検索しても全部の名義の曲が出て、アーティストの一覧では代表名にまとまります。<br>
      参加（ユニット・合作）は片方向です。その人の名前で探すとユニットの曲も出ますが、ユニット名で探しても、その人のほかの曲は出ません。タグは書き換えません。<br>
      アーティストの画面の「名義を登録」からも足せます。</p>
    <div class="org-actions"><button class="primary" id="alNew">名義を登録</button><button id="alBulkBtn">まとめて登録（JSON・表・CSV・Excel）</button><button id="alAi">AI に頼む（お願い文をコピー）</button>
      <span class="sp"></span><input id="alQ" placeholder="名前で絞り込む" value="${esc(ORG.aliasQ || '')}"></div>
    <div class="seg al-view">${tab('groups', '登録済み', S.aliasGroups.length)}${tab('loose', '未分類', loose.length)}${tab('ignored', '登録しない', (S.aliasMarks?.ignored || []).length)}${tab('all', 'すべて', null)}</div>
    <div id="alBulk" class="al-bulk" ${ORG.aliasBulk ? '' : 'hidden'}>
      <p class="muted">JSON（<code>[{"display": ["donnma"], "name": "どんま", "aliases": ["DONNMA*"], "units": ["どんまーず"]}]</code>）、<code>名前 = 名義1, 名義2</code> の行、wiki などからコピーした表（1列目が名前）を貼れます。<br>
        AI に頼むときは「AI に頼む」でお願い文をコピーして AI に送り、返ってきた JSON をここに貼ってください。</p>
      <textarea id="alText" rows="8" spellcheck="false" placeholder='[{"display": ["donnma"], "name": "どんま", "aliases": ["DONNMA*"], "units": ["どんまーず"]}]'></textarea>
      <div class="row"><label class="check"><input type="checkbox" id="alReplace"> 今の登録を全部置き換える</label><span class="sp"></span>
        <button id="alExportCsv" class="ghost" title="Excel・スプレッドシートで直して、「CSV・Excel を読む」で戻せます">CSV で書き出す</button><label class="ghost btn-file">CSV・Excel を読む<input type="file" id="alFile" accept=".csv,.xlsx,text/csv" hidden></label>
        <button id="alExport" class="ghost">今の登録を JSON で書き出す</button><button id="alCheck">確かめる</button><button class="primary" id="alApply" disabled>登録する</button></div>
      <div id="alPreview" class="muted"></div>
    </div>
    ${view !== 'loose' ? (view === 'all' ? '<h4 class="al-h">登録済み</h4>' : '') + groupTable : ''}
    ${view === 'loose' || view === 'all' ? candBox + (view === 'all' ? '<h4 class="al-h">未分類</h4>' : '') + looseTable : ''}
    ${view === 'ignored' ? ignoredTable : ''}
  </div>`;
  $('#alCandMore')?.addEventListener('click', () => { ORG.aliasCandMore = true; render(); });
  const candShown = cands.slice(0, ORG.aliasCandMore ? Infinity : CAND_LIMIT);
  $('#alCandAll')?.addEventListener('click', async () => {
    if (!(await ask(`表示中の ${candShown.length}件の候補を、全部まとめますか？（タグは書き換えません）`, 'まとめる'))) return;
    if (await saveAliases(mergeAliasGroups(candShown.map(c => c.add), false).groups)) toast(`${candShown.length}件をまとめました`);
  });
  $('#alCheckAll')?.addEventListener('click', () => $$('[data-al-chk]').forEach(c => { c.checked = true; }));
  $('#alIgnoreChecked')?.addEventListener('click', async () => {
    const names = $$('[data-al-chk]:checked').map(c => c.dataset.alChk);
    if (!names.length) { toast('チェックしたものがありません'); return; }
    if (await saveAliasMarks('ignored', names)) toast(`${names.length}件を「登録しない」にしました`);
  });
  $('#alUnignoreAll')?.addEventListener('click', async () => {
    if (await saveAliasMarks('ignored', [], ignoredHit.map(x => x[0]))) toast(`${ignoredHit.length}件を未分類に戻しました`);
  });
  body.querySelector('.al-view').onclick = e => { const b = e.target.closest('[data-al-view]'); if (b) { ORG.aliasView = b.dataset.alView; ORG.aliasMore = false; render(); } };
  $('#alMore')?.addEventListener('click', () => { ORG.aliasMore = true; render(); });
  body.onclick = async e => {
    const ok = e.target.closest('[data-cand-ok]'), no = e.target.closest('[data-cand-no]');
    if (ok) { const c = candShown[+ok.dataset.candOk]; if (await saveAliases(mergeAliasGroups([c.add], false).groups)) toast(`「${c.names.map(x => x[0]).join('」「')}」をまとめました`); return; }
    if (no) { await saveAliasMarks('dismissed', [candShown[+no.dataset.candNo].sig]); return; }
    const ig = e.target.closest('[data-al-ignore]'), un = e.target.closest('[data-al-unignore]');
    if (ig) { await saveAliasMarks('ignored', [ig.dataset.alIgnore]); return; }
    if (un) { await saveAliasMarks('ignored', [], [un.dataset.alUnignore]); return; }
    const o = e.target.closest('[data-al-open]');
    if (o) { e.preventDefault(); navigate('group', { type: 'alias', value: o.dataset.alOpen }); return; }
    const nw = e.target.closest('[data-al-new]');
    if (nw) openAliasDlg(nw.dataset.alNew);
    // 「足す…」：押したときだけ選択肢を作る（未分類が多くても重くならないように）
    const jb = e.target.closest('[data-al-joinbtn]');
    if (jb) {
      const sel = document.createElement('select');
      sel.dataset.alJoin = jb.dataset.alJoinbtn;
      sel.innerHTML = `<option value="">足す先を選ぶ…</option><optgroup label="名義として">${groupOpts}</optgroup><optgroup label="参加（ユニット・合作）として">${groupOpts.replace(/value="/g, 'value="u')}</optgroup>`;
      jb.replaceWith(sel);
      sel.focus(); try { sel.showPicker?.(); } catch { /* 開けないときは、選ぶ欄が出るだけ */ }
    }
  };
  body.onchange = async e => {
    const sel = e.target.closest('[data-al-join]');
    if (!sel || sel.value === '') return;
    const unit = sel.value.startsWith('u'), g = S.aliasGroups[+sel.value.replace('u', '')], n = sel.dataset.alJoin;
    const ng = { display: [...g.display], name: g.name, aliases: unit ? [...g.aliases] : [...g.aliases, n], units: unit ? [...g.units, n] : [...g.units] };
    if (await saveAliases(putAliasGroup(ng, g)))
      toast(`「${n}」を「${g.display[0] || g.name || g.aliases[0]}」の${unit ? '参加（ユニット・合作）' : '名義'}に足しました`);
  };

  $('#alNew').onclick = () => openAliasDlg();
  $('#alQ').oninput = e => { ORG.aliasQ = e.target.value; const p = e.target.selectionStart; render(); const x = $('#alQ'); x.focus(); x.setSelectionRange(p, p); };
  $('#alBulkBtn').onclick = () => { ORG.aliasBulk = !ORG.aliasBulk; $('#alBulk').hidden = !ORG.aliasBulk; if (ORG.aliasBulk) $('#alText').focus(); };
  $('#alAi').onclick = async () => {
    try { await navigator.clipboard.writeText(aliasPrompt()); toast('お願い文をコピーしました。AI に送って、返ってきた JSON を「まとめて登録」に貼ってください'); }
    catch { toast('コピーできませんでした', true); }
    ORG.aliasBulk = true; $('#alBulk').hidden = false;
  };
  $('#alExport').onclick = () => { $('#alText').value = JSON.stringify(S.aliasGroups, null, 2); $('#alReplace').checked = true; };
  $('#alExportCsv').onclick = exportAliasesCsv;
  // CSV・Excel を読む：JSON にして下の欄に入れ、確かめる（Excel は「アーティスト名義」のシート）
  $('#alFile').onchange = async e => {
    const file = e.target.files?.[0]; e.target.value = '';
    if (!file) return;
    try {
      if (file.size > 25 * 1024 * 1024) throw new Error('ファイルは 25 MB 以下のものを選んでください');
      const groups = aliasGroupsFromRows(await readTableFile(file, ['アーティスト名義']));
      $('#alText').value = JSON.stringify(groups, null, 2);
      check();
      if (pending && !$('#alReplace').checked) $('#alPreview').textContent += '（表で消した名義も消すなら「今の登録を全部置き換える」にチェック）';
    } catch (err) { $('#alPreview').textContent = err.message; }
  };
  let pending = null;
  const check = () => {
    pending = null; $('#alApply').disabled = true;
    try {
      const inc = parseAliasBulk($('#alText').value);
      if (!inc.length) { $('#alPreview').textContent = '読める名義がありませんでした'; return; }
      const r = mergeAliasGroups(inc, $('#alReplace').checked);
      pending = r.groups;
      $('#alPreview').textContent = $('#alReplace').checked ? `${r.groups.length}件に置き換えます` : `新しく ${r.added}件、今のまとまりに混ぜる ${r.merged}件`;
      $('#alApply').disabled = false;
    } catch (e) { $('#alPreview').textContent = e.message; }
  };
  $('#alCheck').onclick = check;
  $('#alText').oninput = () => { pending = null; $('#alApply').disabled = true; $('#alPreview').textContent = ''; };
  $('#alReplace').onchange = () => { if (pending) check(); };
  $('#alApply').onclick = async () => {
    if (!pending) return;
    if ($('#alReplace').checked && !(await ask('今の登録を全部置き換えますか？', '置き換える'))) return;
    ORG.aliasBulk = false;
    if (await saveAliases(pending)) toast('名義を登録しました'); else { ORG.aliasBulk = true; }
  };
  body.querySelector('.al-table')?.addEventListener('click', e => {
    const b = e.target.closest('[data-al-edit]');
    if (b) openAliasDlg('', S.aliasGroups[+b.dataset.alEdit]);
  });
}

$('#btnSettingsSave').onclick = async () => {
  try {
    const r = await api('/api/settings', {
      folders: SET.folders, exclude_dirs: SET.exclude_dirs, auto_folders: SET.auto,
      exclude_patterns: $('#patternInput').value.split('\n').map(s => s.trim()).filter(Boolean),
    });
    SET.folders = r.folders; SET.auto = r.auto_folders || [];
    S.rootFolders = null;   // フォルダをたどる：いちばん上を読み直す
    closeSettings();
    S.wasScanning = true;
    pollStatus();
  } catch (e) { toast(e.message, true); }
};
$('#btnRescan').onclick = async () => {
  await api('/api/scan', {});
  closeSettings();
  S.wasScanning = true;
  pollStatus();
};

// ---------- 整理 ----------

// 設定の「整理」：道具の一覧（件数つき）。選ぶと設定を閉じて、曲の一覧の画面で開く
const ORG_NOTES = {
  cleanup: '空のフォルダ・0 バイトのファイル・読めなかったファイルを、ごみ箱へ',
  dupes: '同じ曲が 2 つ以上入っていないか',
  variants: '大文字・小文字や全角・半角だけ違う、アーティスト名などをそろえる',
  nocover: 'ジャケット画像のないアルバム',
  untagged: '曲名・アーティスト・アルバムが空の曲',
  rename: 'タグに合わせて、フォルダとファイルの名前を付け直す',
  backup: 'ライブラリを別のドライブなどへコピーしておく',
  ai: 'AI（Claude など）が出したタグの変更案を、差分を見て承認する',
  playlistimport: 'CSV からプレイリストを取り込み、曲順を復元する',
  hidden: 'ライブラリから非表示にした曲を確認して、表示に戻す',
  aliases: '同じ人の別名義をまとめる（検索・アーティストの一覧）。まとめて登録・AI に頼むこともできます',
  csvimport: '表計算ソフトで編集した曲のタグを、確認してからまとめて反映する',
};
async function renderOrgCards() {
  const box = $('#orgCards');
  if (!ORG.problems) box.innerHTML = '<div class="muted">調べています…</div>';
  await loadOrganize();
  const counts = { cleanup: (ORG.problems || []).length, dupes: findDupes().length, variants: findVariants().length,
    nocover: noCoverAlbums().length, untagged: S.allTracks.filter(isUntagged).length, ai: aiPendingCount(), hidden: ORG.hiddenFiles.length };
  box.innerHTML = ORG_TABS.map(([k, l]) => `<button class="org-card" data-org="${k}">
    <b>${l}${counts[k] != null ? `<span class="cnt${counts[k] ? ' warn' : ''}">${counts[k]}</span>` : ''}</b>
    <span class="muted">${ORG_NOTES[k] || ''}</span></button>`).join('');
  box.onclick = e => {
    const b = e.target.closest('[data-org]');
    if (!b) return;
    ORG.tab = b.dataset.org;
    navigate('organize', b.dataset.org);   // 「戻る」で設定の「整理」へ
  };
}
// 「並べ方を変える…」のボタン（設定のライブラリ・取り込みの画面）：「整理」→「ファイル名の整理」を開く
document.addEventListener('click', e => {
  const b = e.target.closest('[data-go-rename]');
  if (!b) return;
  if ($('#importDlg')?.open) $('#importDlg').close();
  ORG.tab = 'rename';
  ORG.rnKind = b.dataset.goRename === 'mv' ? 'mv' : 'track';
  if (ORG.rnKind === 'mv') { ORG.mvPattern = null; ORG.mvRename = null; }   // 設定で選んでいる MV の並べ方から始める
  navigate('organize', 'rename');
});
const ORG_TABS = [
  ['cleanup', '片付け'], ['dupes', '重複かも'], ['variants', '表記ゆれ'],
  ['nocover', 'ジャケットなし'], ['untagged', 'タグが足りない'], ['ai', 'AI の変更案'], ['hidden', '非表示中'], ['aliases', 'アーティスト名義'], ['csvimport', '表からタグを反映'], ['playlistimport', 'プレイリストを読み込む'], ['rename', 'ファイル名の整理'], ['backup', 'バックアップ'],
];
const CLEAN_KINDS = [
  ['empty_dir', '空のフォルダ', '中に何も入っていません', true],
  ['empty_file', '0 バイトのファイル', '中身がありません', true],
  ['broken', '読めなかったファイル', '壊れているか、対応していない作りです。確かめてから選んでください', false],
];
const VARIANT_FIELDS = [['albumartist', 'アルバムアーティスト'], ['artist', 'アーティスト'], ['album', 'アルバム'], ['genre', 'ジャンル']];
const LOSSLESS = new Set(['flac', 'wav']);
const ORG = { tab: 'cleanup', problems: [], autoClean: false, rename: null, pattern: null, presets: {}, roots: [], hiddenFiles: [], hiddenTracks: [], hiddenMode: 'album', ytm: null };
const normKey = s => normStr(s).replace(/[\s\p{P}\p{S}]+/gu, '');
const ignoredVariants = new Set(JSON.parse(localStorage.getItem('mp.ignoreVariants') || '[]'));

function updateCleanup(n) {
  cleanupN = n || 0;
  updateOrgBadge();
}

function findDupes() {
  const m = new Map();
  for (const t of S.allTracks) {
    if (!t.title) continue;
    const k = normKey(t.title) + '\u0000' + normKey(tArtist(t));
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(t);
  }
  const groups = [];
  for (const list of m.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => (a.duration || 0) - (b.duration || 0));
    let cur = [list[0]];
    for (const t of list.slice(1)) {
      // 長さが 3 秒以内なら同じ曲とみなす（ライブ版・別バージョンは分かれる）
      if (Math.abs((t.duration || 0) - (cur[cur.length - 1].duration || 0)) <= 3) cur.push(t);
      else { if (cur.length > 1) groups.push(cur); cur = [t]; }
    }
    if (cur.length > 1) groups.push(cur);
  }
  return groups;
}

function bestOf(group) {
  // 音質（FLAC・WAV）→ 大きさ → よく聴いている → 先に入っていた、の順で選ぶ
  return group.slice().sort((a, b) => LOSSLESS.has(b.format) - LOSSLESS.has(a.format) || (b.size || 0) - (a.size || 0)
    || (b.play_count || 0) - (a.play_count || 0) || (a.added || 0) - (b.added || 0) || a.id - b.id)[0];
}

function findVariants() {
  const out = [];
  for (const [field, label] of VARIANT_FIELDS) {
    const m = new Map();
    for (const t of S.allTracks) {
      const v = t[field];
      const k = v && normKey(v);
      if (!k) continue;
      if (!m.has(k)) m.set(k, new Map());
      const g = m.get(k);
      if (!g.has(v)) g.set(v, []);
      g.get(v).push(t.id);
    }
    for (const [k, g] of m) {
      if (g.size < 2 || ignoredVariants.has(field + ':' + k)) continue;
      out.push({ field, label, key: k, values: [...g].map(([v, ids]) => ({ v, ids })).sort((a, b) => b.ids.length - a.ids.length) });
    }
  }
  return out;
}

const noCoverAlbums = () => groupAlbums(S.allTracks).filter(a => !a.art);

async function loadOrganize() {
  try {
    const [c, o, s, b, h] = await Promise.all([api('/api/cleanup'), api('/api/organize'), api('/api/settings'), api('/api/backup'), api('/api/hidden')]);
    ORG.undo = o.undo;
    ORG.copyDest = ORG.copyDest || o.copy_dest;
    ORG.backup = { ...b, ...(ORG.backup?.dest ? { dest: ORG.backup.dest, removed: ORG.backup.removed } : {}), last: b.last };
    ORG.problems = c.problems;
    ORG.autoClean = c.auto_clean;
    ORG.presets = o.presets;
    ORG.pattern = ORG.pattern || o.pattern;
    ORG.mvPattern = ORG.mvPattern || o.video_pattern;
    ORG.opts = ORG.opts || o.opts;
    ORG.detected = o.detected;
    ORG.optsSaved = o.saved;
    ORG.roots = s.folders;
    ORG.hiddenFiles = s.hidden_files || [];
    ORG.hiddenTracks = h.tracks || [];
    updateCleanup(ORG.problems.length);
  } catch (e) { toast(e.message, true); }
}

function showOrganize(c) {
  $('#viewTitle').textContent = '整理';
  if (S.arg && ORG_TABS.some(([k]) => k === S.arg)) ORG.tab = S.arg;
  const counts = {
    cleanup: ORG.problems.length, dupes: findDupes().length, variants: findVariants().length,
    nocover: noCoverAlbums().length, untagged: S.allTracks.filter(isUntagged).length,
    rename: ORG.rename ? ORG.rename.items.length : null, ai: aiPendingCount(), hidden: ORG.hiddenFiles.length,
  };
  c.innerHTML = `<div class="org">
    <div class="org-tabs">${ORG_TABS.map(([k, l]) => `<button data-o="${k}" class="${k === ORG.tab ? 'on' : ''}">${l}${counts[k] != null ? `<span class="cnt${counts[k] ? ' warn' : ''}">${counts[k]}</span>` : ''}</button>`).join('')}</div>
    <div class="org-body" id="orgBody"></div></div>`;
  $('.org-tabs', c).onclick = e => {
    const b = e.target.closest('[data-o]');
    if (!b || b.dataset.o === ORG.tab) return;
    ORG.tab = b.dataset.o;
    S.arg = ORG.tab;
    S.sel.clear(); S.selAlb.clear();
    render();
  };
  const body = $('#orgBody');
  ({ cleanup: orgCleanup, dupes: orgDupes, variants: orgVariants, nocover: orgNoCover, untagged: orgUntagged, ai: orgAi, hidden: orgHidden, aliases: orgAliases, csvimport: orgCsvImport, playlistimport: orgPlaylistImport, rename: orgRename, backup: orgBackup })[ORG.tab](body);
}

function orgCsvImport(body) {
  S.mode = 'org';
  body.innerHTML = '<div class="org-pad"><p class="org-lead">まず「Excel で書き出す」か「CSV で書き出す」で今のタグを保存し、Excel・Google スプレッドシートなどで直してから読み込みます（Excel は「曲」のシートを読みます）。変更内容を確認してから、選んだ曲だけファイルへ保存します。<b>ラベル</b>の列も読みます（「 / 」区切り）。評価・再生回数は読み込みません。</p><div class="org-group csv-import-panel"><h4>表（Excel・CSV）からタグを上書き</h4><p class="muted">Kanade ID 列は消さずに残してください。空欄は初期状態では無視します。</p><label class="check"><input id="csvClearEmpty" type="checkbox"> 表の空欄で既存タグを消す</label><div class="row"><button id="exportAllForImport">Excel で書き出す</button><button id="exportLibraryForImport">CSV で書き出す</button><input id="importLibraryCsv" type="file" accept=".csv,.xlsx,text/csv"></div><div id="importLibraryPreview"></div></div></div>';
  $('#exportLibraryForImport').onclick = exportLibraryCsv;
  $('#exportAllForImport').onclick = exportAllXlsx;
  renderLibraryCsvImport();
}

let PLAYLIST_IMPORT = null;
function orgPlaylistImport(body) {
  S.mode = 'org';
  body.innerHTML = '<div class="org-pad"><p class="org-lead">プレイリストの CSV か Excel を読み込みます。まず書き出しボタンで Kanade の一覧を保存し、そのファイルを選んでください（Excel は「プレイリスト」のシートを読みます）。</p><div class="org-group csv-import-panel"><h4>プレイリストを読み込む</h4><p class="muted">Kanade ID とファイルパスで曲を照合し、曲順を保って追加します。別の PC へ移す場合も、パスが一致すれば読み込めます。スマートプレイリストは現在の曲一覧として取り込まれます。</p><div class="row"><button id="exportPlaylistsForImport">プレイリストを書き出す</button><input id="importPlaylistsCsv" type="file" accept=".csv,.xlsx,text/csv"></div><label class="check"><input id="playlistImportOverwrite" type="checkbox"> 同名の通常プレイリストを上書き</label><div id="playlistImportPreview"></div></div></div>';
  $('#exportPlaylistsForImport').onclick = exportPlaylistsCsv;
  renderPlaylistImport();
}

function preparePlaylistImport(text, filename) {
  const records = Array.isArray(text) ? text : parseYtmCsv(text);
  if (records.length < 2) throw new Error('プレイリストのデータがありません');
  const headers = records[0].map(normKey);
  const col = aliases => headers.findIndex(h => aliases.some(a => h === normKey(a)));
  const plCol = col(['プレイリスト', 'プレイリスト名', 'playlist']);
  const idCol = col(['Kanade ID', 'id']), pathCol = col(['ファイルパス', 'path']);
  if (plCol < 0 || (idCol < 0 && pathCol < 0)) throw new Error('Kanade のプレイリスト CSV ではありません');
  const byPath = new Map(S.allTracks.map(t => [normStr(t.path).replace(/\//g, '\\').toLocaleLowerCase(), t]));
  const groups = new Map(); let unmatched = 0, duplicate = 0;
  for (const cells of records.slice(1)) {
    const name = String(cells[plCol] || '').trim();
    if (!name) continue;
    if (!groups.has(name)) groups.set(name, { name, ids: [], seen: new Set() });
    const group = groups.get(name);
    const id = idCol >= 0 ? Number(cells[idCol]) : 0;
    const path = pathCol >= 0 ? normStr(cells[pathCol] || '').replace(/\//g, '\\').toLocaleLowerCase() : '';
    const track = (path && byPath.get(path)) || (id && S.byId.get(id));
    if (!track) { if (path || id) unmatched++; continue; }
    if (group.seen.has(track.id)) { duplicate++; continue; }
    group.seen.add(track.id); group.ids.push(track.id);
  }
  PLAYLIST_IMPORT = { filename, groups: [...groups.values()], unmatched, duplicate };
}

function renderPlaylistImport() {
  const input = $('#importPlaylistsCsv'), box = $('#playlistImportPreview');
  input.onchange = async e => {
    const file = e.target.files?.[0]; if (!file) return;
    try {
      if (file.size > 25 * 1024 * 1024) throw new Error('ファイルは 25 MB 以下のものを選んでください');
      preparePlaylistImport(await readTableFile(file, ['プレイリスト']), file.name); renderPlaylistImport();
    } catch (err) { PLAYLIST_IMPORT = null; box.textContent = err.message; }
  };
  $('#playlistImportOverwrite').onchange = () => renderPlaylistImport();
  if (!PLAYLIST_IMPORT) { box.innerHTML = '<p class="muted">プレイリスト一覧の CSV を選ぶと、取り込むリストと照合結果が表示されます。</p>'; return; }
  const state = PLAYLIST_IMPORT, overwrite = $('#playlistImportOverwrite').checked;
  box.innerHTML = '<div class="csv-import-head"><b>' + esc(state.filename) + '</b><span>' + state.groups.length + ' リスト · ' + state.groups.reduce((n, g) => n + g.ids.length, 0) + ' 曲を照合 · 見つからない曲 ' + state.unmatched + ' · 重複 ' + state.duplicate + '</span></div>' +
    '<div class="csv-import-rows">' + state.groups.map(g => '<div class="org-row"><span class="main-col">' + esc(g.name) + '<small>' + g.ids.length + ' 曲' + (overwrite && S.pls.some(p => !p.rule && p.name.toLocaleLowerCase() === g.name.toLocaleLowerCase()) ? ' · 上書き' : ' · 新規作成') + '</small></span></div>').join('') + '</div>' +
    '<div class="row csv-import-actions"><button class="primary" id="applyPlaylistImport" ' + (state.groups.length ? '' : 'disabled') + '>プレイリストを取り込む</button></div>';
  $('#applyPlaylistImport').onclick = async () => {
    if (!await ask(state.groups.length + ' 個のプレイリストを取り込みます。' + (overwrite ? '\n同名の通常プレイリストは内容を置き換えます。' : '') + '\n同名のスマートプレイリストは上書きしません。', 'プレイリストを取り込む')) return;
    let created = 0, updated = 0, errors = [];
    for (const group of state.groups) {
      try {
        const existing = overwrite && S.pls.find(p => !p.rule && p.name.toLocaleLowerCase() === group.name.toLocaleLowerCase());
        if (existing) {
          S.pls = (await api(`/api/playlists/${existing.id}/set`, { ids: group.ids })).playlists; updated++;
        } else {
          let name = group.name, n = 2;
          while (S.pls.some(p => p.name.toLocaleLowerCase() === name.toLocaleLowerCase())) name = group.name + ' (' + n++ + ')';
          S.pls = (await api('/api/playlists', { name, ids: group.ids })).playlists; created++;
        }
      } catch (err) { errors.push(group.name + ': ' + err.message); }
    }
    PLAYLIST_IMPORT = null;
    renderPlaylistImport();
    if (S.view === 'playlist' || S.view === 'playlists') render();
    toast(created + ' 個を追加・' + updated + ' 個を上書きしました' + (errors.length ? ' · 失敗 ' + errors.length + '件' : ''), !!errors.length);
  };
}

function parseYtmCsv(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); if (row.some(x => x.trim())) rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  row.push(cell); if (row.some(x => x.trim())) rows.push(row);
  return rows;
}
function ytmDuration(s) {
  const v = String(s || '').trim();
  if (/^\d+:\d{1,2}(?::\d{1,2})?$/.test(v)) return v.split(':').map(Number).reduce((a, n) => a * 60 + n, 0);
  return /^\d+(?:\.\d+)?\s*s?$/i.test(v) ? parseFloat(v) : null;
}
function orgYoutube(body) {
  const data = ORG.ytm;
  body.innerHTML = '<div class="org-pad"><p class="org-lead">Google Takeout の YouTube Music アップロード一覧（CSV）を読み込み、曲名・アーティスト・アルバム・長さで照合します。ファイルはこの PC 内で処理し、外へ送信しません。<a href="https://takeout.google.com/" target="_blank" rel="noopener">Google Takeout を開く</a>から「YouTube と YouTube Music」→「YouTube Music のアップロード曲のメタデータ」を書き出してください。</p><div class="row"><input id="ytmCsv" type="file" accept=".csv,text/csv"><span class="muted">CSV を選ぶと照合します</span></div><div id="ytmResult">' +
    (data ? '' : '<p class="muted">まだ一覧を読み込んでいません。タグが異なる曲は未確認になることがあります。</p>') + '</div></div>';
  $('#ytmCsv').onchange = async e => {
    const file = e.target.files && e.target.files[0]; if (!file) return;
    try {
      if (file.size > 25 * 1024 * 1024) throw new Error('CSV は 25 MB 以下のものを選んでください');
      const rows = parseYtmCsv(await file.text());
      if (rows.length < 2) throw new Error('曲の一覧がありません');
      const heads = rows[0].map(normKey);
      const col = (names, fallback) => { const i = heads.findIndex(h => names.some(n => h.includes(normKey(n)))); return i < 0 ? fallback : i; };
      const ix = { title: col(['songtitle', 'title', '曲名'], 0), album: col(['albumtitle', 'album', 'アルバム'], 1), artist: col(['artistname', 'artist', 'アーティスト'], 2), duration: col(['duration', '長さ'], 3) };
      const takeout = rows.slice(1).map(r => ({ title: r[ix.title] || '', album: r[ix.album] || '', artist: r[ix.artist] || '', duration: ytmDuration(r[ix.duration]) })).filter(r => r.title);
      if (!takeout.length) throw new Error('曲名の列を見つけられませんでした。YouTube Music のアップロード曲 CSV を選んでください');
      const byTitle = new Map(), key = normKey;
      for (const t of S.allTracks) {
        const title = key(t.title); if (!title) continue;
        const aliases = new Set([t.artist, t.albumartist, ...artistNames(t.artist), ...artistNames(t.albumartist)].map(key).filter(Boolean));
        if (!byTitle.has(title)) byTitle.set(title, []);
        byTitle.get(title).push({ t, aliases });
      }
      const uploaded = new Set(), unsure = new Set(); let ambiguous = 0;
      for (const row of takeout) {
        const aa = byTitle.get(key(row.title)) || [], artist = key(row.artist);
        if (!artist) { if (aa.length) { aa.forEach(x => unsure.add(x.t.id)); ambiguous++; } continue; }
        let cs = aa.filter(x => x.aliases.has(artist)).map(x => x.t);
        if (cs.length > 1 && row.album) { const a = cs.filter(t => key(t.album) === key(row.album)); if (a.length) cs = a; }
        if (cs.length > 1 && row.duration != null) { const d = cs.filter(t => Math.abs((t.duration || 0) - row.duration) <= 4); if (d.length) cs = d; }
        if (cs.length === 1) uploaded.add(cs[0].id);
        else if (cs.length > 1) { cs.forEach(t => unsure.add(t.id)); ambiguous++; }
      }
      const missing = S.allTracks.filter(t => !uploaded.has(t.id) && !unsure.has(t.id));
      ORG.ytm = { file: file.name, takeout: takeout.length, matched: uploaded.size, ambiguous, missing: missing.map(t => t.id), unsure: [...unsure] };
      renderYtmTool();
    } catch (err) { toast(err.message, true); }
  };
  if (!data) return;
  const missing = data.missing.map(id => S.byId.get(id)).filter(Boolean);
  const unsure = data.unsure.map(id => S.byId.get(id)).filter(Boolean);
  $('#ytmResult').innerHTML = '<div class="listen-cards"><div><small>Takeout の曲</small><strong>' + data.takeout + '曲</strong></div><div><small>一致</small><strong>' + data.matched + '曲</strong></div><div><small>未アップロード候補</small><strong>' + missing.length + '曲</strong></div></div>' +
    '<p class="muted">' + esc(data.file) + ' · 同じ曲が複数ある候補 ' + data.ambiguous + '件（未確認 ' + unsure.length + '曲）。候補はタグ情報による照合結果です。</p>' +
    '<div class="org-actions"><button id="ytmExport" ' + (missing.length ? '' : 'disabled') + '>未アップロード候補を CSV に保存</button></div>' +
    (unsure.length ? '<div class="org-group"><h4>未確認の曲</h4>' + unsure.slice(0, 200).map(t => '<div class="org-row"><span class="main-col">' + esc(t.title) + '<small>' + esc([t.artist || t.albumartist, t.album, t.path].filter(Boolean).join(' · ')) + '</small></span></div>').join('') + (unsure.length > 200 ? '<p class="muted">ほか ' + (unsure.length - 200) + '曲</p>' : '') + '</div>' : '') +
    '<div class="org-group"><h4>未アップロード候補 <span class="muted">' + missing.length + '曲</span></h4>' + (missing.length ? missing.slice(0, 500).map(t => '<div class="org-row"><span class="main-col">' + esc(t.title || t.file) + '<small>' + esc([t.artist || t.albumartist, t.album, t.path].filter(Boolean).join(' · ')) + '</small></span></div>').join('') + (missing.length > 500 ? '<p class="muted">ほか ' + (missing.length - 500) + '曲</p>' : '') : '<p class="muted">候補はありません。</p>') + '</div>';
  $('#ytmExport').onclick = () => {
    const cell = s => '"' + String(s || '').replace(/"/g, '""') + '"';
    const csv = ['曲名,アーティスト,アルバム,ファイルパス', ...missing.map(t => [t.title, t.artist || t.albumartist, t.album, t.path].map(cell).join(','))].join('\r\n');
    downloadCsv('YouTube-Music-未アップロード候補.csv', '\uFEFF' + csv)
      .then(saved => { if (saved) toast('候補一覧を書き出しました'); })
      .catch(e => toast(e.message, true));
  };
}
function renderLibraryExport() {
  $('#exportLibraryCount').textContent = S.allTracks.length.toLocaleString() + ' 曲';
  $('#exportLibraryCsv').onclick = exportLibraryCsv;
}
// ---------- 書き出し（CSV・Excel） ----------
// 一覧は「行の配列」で作り、CSV にも Excel（シートごと）にも使う。数は数のまま（Excel で数として扱える）
const csvCell = value => {
  let s = Array.isArray(value) ? value.join(' / ') : value == null ? '' : String(value);
  if (/^[\s\u0000-\u001f]*[=+\-@]/.test(s)) s = "'" + s;   // 表計算ソフトで式にならないように
  return '"' + s.replace(/"/g, '""') + '"';
};
const toCsv = rows => '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
const exportDate = v => v ? new Date(v * 1000).toLocaleString('sv-SE') : '';
const LIB_EXPORT_COLUMNS = [
  ['Kanade ID', 'id'],
  ['曲名', 'title'], ['アーティスト', 'artist'], ['アルバムアーティスト', 'albumartist'], ['アルバム', 'album'],
  ['曲番号', 'track'], ['曲数', 'tracktotal'], ['ディスク番号', 'disc'], ['ディスク数', 'disctotal'],
  ['年', 'year'], ['ジャンル', 'genre'], ['作曲者', 'composer'], ['作詞者', 'lyricist'],
  ['曲名読み', 'titlesort'], ['アーティスト読み', 'artistsort'], ['アルバム読み', 'albumsort'], ['アルバムアーティスト読み', 'albumartistsort'],
  ['長さ（秒）', 'duration'], ['形式', 'format'], ['ビット深度', 'bits'], ['サンプルレート', 'sample_rate'], ['ロスレス', 'lossless'],
  ['曲の ReplayGain（dB）', 'rg_track'], ['アルバムの ReplayGain（dB）', 'rg_album'],
  ['評価', 'rating'], ['再生回数', 'play_count'], ['最後に再生した日時', 'last_played'], ['追加日時', 'added'],
  ['ラベル', 'labels'], ['ファイルサイズ（バイト）', 'size'], ['ファイルパス', 'path'],
];
function libraryRows() {
  const tracks = S.allTracks.slice().sort((a, b) => collator.compare(tArtist(a), tArtist(b)) || collator.compare(a.album || '', b.album || '') || (a.disc || 0) - (b.disc || 0) || (a.track || 0) - (b.track || 0) || collator.compare(tTitle(a), tTitle(b)));
  const val = (t, k) => k === 'last_played' || k === 'added' ? exportDate(t[k]) : k === 'lossless' ? (t[k] ? 'はい' : 'いいえ') : k === 'labels' ? (t.labels || []).join(' / ') : t[k] ?? '';
  return [LIB_EXPORT_COLUMNS.map(x => x[0]), ...tracks.map(t => LIB_EXPORT_COLUMNS.map(([, k]) => val(t, k)))];
}
function albumRows() {
  const albums = groupAlbums(S.allTracks).sort(byArtistAlbum);
  return [['アルバム', 'アルバムアーティスト', 'アーティスト', '年', '曲数', '長さ（秒）'],
    ...albums.map(a => [a.album, a.artist, [...new Set(a.tracks.map(t => t.artist).filter(Boolean))].sort(collator.compare).join(' / '), a.year ?? '',
      a.tracks.length, Math.round(a.tracks.reduce((n, t) => n + (t.duration || 0), 0))])];
}
function playlistRows() {
  const rows = [['プレイリスト', '順番', 'Kanade ID', '曲名', 'アーティスト', 'アルバム', 'ファイルパス']];
  for (const p of S.pls) {
    const tracks = plIds(p).map(id => S.byId.get(id)).filter(Boolean);
    if (!tracks.length) rows.push([p.name, '', '', '', '', '', '']);
    tracks.forEach((t, i) => rows.push([p.name, i + 1, t.id, t.title, t.artist || t.albumartist, t.album, t.path]));
  }
  return rows;
}
function videoRows() {
  const vs = (S.videos || []).slice().sort((a, b) => collator.compare(a.tags?.artist || '', b.tags?.artist || '') || collator.compare(a.tags?.title || a.name, b.tags?.title || b.name));
  return [['MV ID', '曲名', 'アーティスト', 'アルバム', '年', 'ジャンル', '結び付いた曲', '結び付いた曲の Kanade ID', 'いちばんの MV', '形式', 'ファイルサイズ（バイト）', '更新日時', 'ファイルパス'],
    ...vs.map(v => { const t = v.track_id ? S.byId.get(v.track_id) : null; const g = v.tags || {};
      return [v.id, g.title || v.name, g.artist || g.albumartist || '', g.album || '', g.year || '', g.genre || '', t ? tTitle(t) : '', t ? t.id : '',
        v.primary ? 'はい' : '', v.format, v.size, exportDate(v.mtime), v.path]; })];
}
function aliasRows() {
  const j = v => (v || []).join(' / ');
  const gs = (S.aliasGroups || []).slice().sort((a, b) => collator.compare(a.display?.[0] || a.name || '', b.display?.[0] || b.name || ''));
  return [['代表名', '名前（本名など）', '名義', '参加しているユニット・合作'], ...gs.map(g => [j(g.display), g.name || '', j(g.aliases), j(g.units)])];
}
function labelRows() {
  const counts = new Map();
  for (const t of S.allTracks) for (const l of t.labels || []) counts.set(l, (counts.get(l) || 0) + 1);
  return [['ラベル', '曲数'], ...[...counts].sort((a, b) => collator.compare(a[0], b[0]))];
}
function exportLibraryCsv() {
  const rows = libraryRows();
  downloadCsv('Kanade-ライブラリ.csv', toCsv(rows))
    .then(saved => { if (saved) toast((rows.length - 1).toLocaleString() + ' 曲を書き出しました'); })
    .catch(e => toast(e.message, true));
}
function renderAlbumExport() {
  $('#exportAlbumCount').textContent = groupAlbums(S.allTracks).length.toLocaleString() + ' アルバム';
  $('#exportAlbumsCsv').onclick = () => {
    const rows = albumRows();
    downloadCsv('Kanade-アルバム一覧.csv', toCsv(rows))
      .then(saved => { if (saved) toast((rows.length - 1).toLocaleString() + ' アルバムを書き出しました'); })
      .catch(e => toast(e.message, true));
  };
}
function renderPlaylistExport() {
  $('#exportPlaylistCount').textContent = S.pls.length.toLocaleString() + ' リスト';
  $('#exportPlaylistsCsv').onclick = exportPlaylistsCsv;
  $('#exportAllXlsx').onclick = exportAllXlsx;
  $('#exportAliasCount').textContent = (S.aliasGroups || []).length.toLocaleString() + ' 件';
  $('#exportAliasesCsv').onclick = exportAliasesCsv;
}
function exportAliasesCsv() {
  const rows = aliasRows();
  downloadCsv('Kanade-アーティスト名義.csv', toCsv(rows))
    .then(saved => { if (saved) toast((rows.length - 1) + '件の名義を書き出しました'); })
    .catch(e => toast(e.message, true));
}
function exportPlaylistsCsv() {
  downloadCsv('Kanade-プレイリスト一覧.csv', toCsv(playlistRows()))
    .then(saved => { if (saved) toast(S.pls.length.toLocaleString() + ' 個のプレイリストを書き出しました'); })
    .catch(e => toast(e.message, true));
}
// Excel：曲・アルバム・プレイリスト・MV・ラベルを、1 つのファイルにシート（タブ）ごとにまとめる
async function exportAllXlsx() {
  if (!S.videos?.length) await loadVideos();
  const sheets = [{ name: '曲', rows: libraryRows() }, { name: 'アルバム', rows: albumRows() }, { name: 'プレイリスト', rows: playlistRows() },
    { name: 'ミュージックビデオ', rows: videoRows() }, { name: 'ラベル', rows: labelRows() }, { name: 'アーティスト名義', rows: aliasRows() }];
  toast('Excel を作っています…');
  try {
    const r = await api('/api/save-xlsx', { filename: 'Kanade-ライブラリ.xlsx', sheets });
    if (r.data) {   // ブラウザで開いているとき
      const bin = Uint8Array.from(atob(r.data), c => c.charCodeAt(0));
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([bin], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      a.download = 'Kanade-ライブラリ.xlsx'; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } else if (r.cancelled) return;
    toast(`Excel に書き出しました（曲 ${(sheets[0].rows.length - 1).toLocaleString()}・アルバム ${(sheets[1].rows.length - 1).toLocaleString()}・プレイリスト ${S.pls.length}・MV ${sheets[3].rows.length - 1}・ラベル ${sheets[4].rows.length - 1}・名義 ${sheets[5].rows.length - 1}）`);
  } catch (e) { toast(e.message, true); }
}
// 読み込み：CSV か Excel。Excel は names のシート（なければ最初のシート）→ 行の配列
async function readTableFile(file, names) {
  if (!/\.xlsx$/i.test(file.name)) return parseYtmCsv(await file.text());
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  const r = await api('/api/read-xlsx', { data: btoa(bin) });
  const sh = r.sheets.find(x => names.includes(x.name)) || r.sheets[0];
  if (!sh) throw new Error('シートがありません');
  return sh.rows;
}
const CSV_TAG_COLUMNS = [
  ['title', ['曲名', 'title']], ['artist', ['アーティスト', 'artist']],
  ['albumartist', ['アルバムアーティスト', 'albumartist']], ['album', ['アルバム', 'album']],
  ['track', ['曲番号', 'track']], ['tracktotal', ['曲数', 'tracktotal']],
  ['disc', ['ディスク番号', 'disc']], ['disctotal', ['ディスク数', 'disctotal']],
  ['year', ['年', 'year']], ['genre', ['ジャンル', 'genre']],
  ['composer', ['作曲者', 'composer']], ['lyricist', ['作詞者', 'lyricist']],
  ['titlesort', ['曲名読み', 'titlesort']], ['artistsort', ['アーティスト読み', 'artistsort']],
  ['albumsort', ['アルバム読み', 'albumsort']], ['albumartistsort', ['アルバムアーティスト読み', 'albumartistsort']],
];
let CSV_IMPORT = null;
function prepareCsvImport(text, filename) {
  const records = Array.isArray(text) ? text : parseYtmCsv(text);
  if (records.length < 2) throw new Error('曲の一覧がありません');
  const headers = records[0].map(normKey);
  const col = aliases => headers.findIndex(h => aliases.some(a => h === normKey(a)));
  const idCol = col(['Kanade ID', 'id']), pathCol = col(['ファイルパス', 'path']);
  if (idCol < 0 && pathCol < 0) throw new Error('Kanade の書き出し CSV ではありません（ID またはファイルパス列が必要です）');
  const fieldCols = CSV_TAG_COLUMNS.map(([key, aliases]) => [key, col(aliases)]).filter(([, i]) => i >= 0);
  const labelCol = col(['ラベル', 'labels', 'label']);
  if (!fieldCols.length && labelCol < 0) throw new Error('更新できるタグ列が見つかりません');
  const byPath = new Map(S.allTracks.map(t => [normStr(t.path).replace(/\//g, '\\'), t]));
  const seen = new Set(), updates = [];
  let unmatched = 0, duplicate = 0;
  for (const cells of records.slice(1)) {
    const id = idCol >= 0 ? Number(cells[idCol]) : 0;
    const path = pathCol >= 0 ? normStr(cells[pathCol] || '').replace(/\//g, '\\') : '';
    const track = id ? S.byId.get(id) : byPath.get(path);
    if (!track) { unmatched++; continue; }
    if (seen.has(track.id)) { duplicate++; continue; }
    seen.add(track.id);
    const fields = {}, changes = [];
    for (const [key, i] of fieldCols) {
      const value = String(cells[i] ?? '').trim().replace(/^'(?=[\s\u0000-\u001f]*[=+\-@])/, '');
      if (!value && !$('#csvClearEmpty').checked) continue;
      const before = track[key] == null ? '' : String(track[key]).trim();
      if (value !== before) { fields[key] = value; changes.push({ key, before, value }); }
    }
    // ラベル：前後に空白のある「 / 」で区切る（書き出しと同じ。「a/b」のように空白なしの / はラベル名の一部）。、・改行・; も区切り。順番は気にしない
    let labels = null;
    if (labelCol >= 0) {
      const raw = String(cells[labelCol] ?? '').trim();
      if (raw || $('#csvClearEmpty').checked) {
        const after = [...new Set(raw.split(/\s+[/／]\s+|\s*[、;；\n]\s*/).map(x => x.trim()).filter(Boolean))];
        const before = track.labels || [];
        const add = after.filter(x => !before.includes(x)), remove = before.filter(x => !after.includes(x));
        if (add.length || remove.length) {
          labels = { add, remove };
          changes.push({ key: 'labels', before: before.join(' / '), value: after.join(' / ') });
        }
      }
    }
    if (changes.length) updates.push({ id: track.id, title: tTitle(track), path: track.path, fields, labels, changes });
  }
  CSV_IMPORT = { filename, raw: text, updates, unmatched, duplicate, page: 0, selected: new Set() };
}
function renderLibraryCsvImport() {
  const input = $('#importLibraryCsv'), box = $('#importLibraryPreview');
  input.onchange = async e => {
    const file = e.target.files && e.target.files[0]; if (!file) return;
    try {
      if (file.size > 25 * 1024 * 1024) throw new Error('ファイルは 25 MB 以下のものを選んでください');
      prepareCsvImport(await readTableFile(file, ['曲']), file.name);
      renderLibraryCsvImport();
    } catch (err) { CSV_IMPORT = null; box.textContent = err.message; }
  };
  $('#csvClearEmpty').onchange = () => {
    if (!CSV_IMPORT?.raw) return;
    try { prepareCsvImport(CSV_IMPORT.raw, CSV_IMPORT.filename); renderLibraryCsvImport(); } catch (err) { toast(err.message, true); }
  };
  if (!CSV_IMPORT) { box.innerHTML = '<p class="muted">書き出した CSV を編集して読み込むと、変更のプレビューが表示されます。Kanade ID 列は消さずに残してください。</p>'; return; }
  const state = CSV_IMPORT, pageSize = 100, pages = Math.max(1, Math.ceil(state.updates.length / pageSize));
  state.page = Math.max(0, Math.min(state.page, pages - 1));
  const start = state.page * pageSize, shown = state.updates.slice(start, start + pageSize);
  const selected = state.selected.size;
  box.innerHTML = '<div class="csv-import-head"><b>' + esc(state.filename) + '</b><span>' + state.updates.length.toLocaleString() + ' 曲に変更あり · 選択 ' + selected.toLocaleString() + ' 曲 · 一致しない行 ' + state.unmatched + ' · 重複行 ' + state.duplicate + '</span></div>' +
    '<div class="row csv-import-actions"><button data-ci-act="all">このページを選ぶ</button><button data-ci-act="none">選択を解除</button><span class="sp"></span><button data-ci-act="prev" ' + (state.page ? '' : 'disabled') + '>前へ</button><span>' + (state.page + 1) + ' / ' + pages + '</span><button data-ci-act="next" ' + (state.page + 1 < pages ? '' : 'disabled') + '>次へ</button><button class="primary" data-ci-act="apply" ' + (selected ? '' : 'disabled') + '>選択した ' + selected + ' 曲を反映</button></div>' +
    '<div class="csv-import-rows">' + (shown.length ? shown.map(item => '<label class="org-row"><input type="checkbox" data-ci-id="' + item.id + '" ' + (state.selected.has(item.id) ? 'checked' : '') + '><span class="main-col">' + esc(item.title) + '<small>' + esc(item.changes.map(c => (c.key === 'labels' ? 'ラベル' : CSV_TAG_COLUMNS.find(x => x[0] === c.key)?.[1][0] || c.key) + ': 「' + (c.before || '（空）') + '」→「' + (c.value || '（空）') + '」').join(' · ')) + '</small></span></label>').join('') : '<p class="muted">変更するタグはありません。</p>') + '</div>';
  box.onchange = e => {
    const input = e.target.closest('[data-ci-id]'); if (!input) return;
    const id = +input.dataset.ciId;
    if (input.checked) state.selected.add(id); else state.selected.delete(id);
    renderLibraryCsvImport();
  };
  box.onclick = async e => {
    const b = e.target.closest('[data-ci-act]'); if (!b) return;
    const act = b.dataset.ciAct;
    if (act === 'all') shown.forEach(x => state.selected.add(x.id));
    else if (act === 'none') state.selected.clear();
    else if (act === 'prev') state.page--;
    else if (act === 'next') state.page++;
    else if (act === 'apply') {
      const items = state.updates.filter(x => state.selected.has(x.id));
      const warning = $('#csvClearEmpty').checked ? '\nCSV の空欄もタグを消します。' : '';
      const tagItems = items.filter(x => Object.keys(x.fields).length), labelItems = items.filter(x => x.labels);
      const what = [tagItems.length ? tagItems.length + ' 曲のタグをファイルに書き込みます。' : '', labelItems.length ? labelItems.length + ' 曲のラベルを変えます。' : ''].join('');
      if (!items.length || !await ask(what + warning + '\n処理前のバックアップがあることを確認してください。', 'タグを反映')) return;
      const ids = items.map(x => x.id), errors = [];
      await withAudioReleased(ids, async () => {
        // ラベル：同じ足し方・外し方の曲はまとめて1回で
        const groups = new Map();
        for (const x of labelItems) {
          const k = JSON.stringify([x.labels.add.slice().sort(), x.labels.remove.slice().sort()]);
          if (!groups.has(k)) groups.set(k, { ...x.labels, ids: [] });
          groups.get(k).ids.push(x.id);
        }
        for (const g of groups.values()) {
          const r = await editLabels(g.ids, { add: g.add, remove: g.remove });
          if (!r) errors.push('ラベルを変えられませんでした');
        }
        for (let i = 0; i < tagItems.length; i += 50) {
          const batch = tagItems.slice(i, i + 50);
          try {
            const r = await api('/api/tags/import', { items: batch.map(x => ({ id: x.id, title: x.title, fields: x.fields })) });
            replaceTracks(r.tracks || []); errors.push(...(r.errors || []));
          } catch (err) { errors.push(err.message); }
          toast('タグを書き込み中… ' + Math.min(i + batch.length, tagItems.length) + ' / ' + tagItems.length);
        }
      });
      render();
      toast('タグを反映しました' + (errors.length ? ' · 失敗 ' + errors.length + '件' : ''));
      if (errors.length) errors.slice(0, 8).forEach(msg => toast(msg, true));
      prepareCsvImport(CSV_IMPORT.raw, CSV_IMPORT.filename);
      renderLibraryCsvImport();
      return;
    }
    renderLibraryCsvImport();
  };
}
async function downloadCsv(filename, text) {
  if (S.app) {
    const r = await api('/api/save-csv', { filename, text });
    return !r.cancelled;
  }
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return true;
}
function renderYtmTool() { orgYoutube($('#ytmTool')); }

function orgHidden(body) {
  S.mode = 'org';
  const tracks = ORG.hiddenTracks || [];
  tracks.sort((a, b) => collator.compare(a.albumartist || a.artist || '', b.albumartist || b.artist || '')
    || collator.compare(a.album || '', b.album || '') || (+a.disc || 1) - (+b.disc || 1)
    || (+a.track || 0) - (+b.track || 0) || collator.compare(a.title || '', b.title || ''));
  const albumGroups = new Map();
  for (const t of tracks) {
    const slash = Math.max(t.path.lastIndexOf('/'), t.path.lastIndexOf('\\'));
    const key = t.album ? `${t.albumartist || t.artist}\0${t.album}` : `folder:${t.path.slice(0, slash)}`;
    if (!albumGroups.has(key)) albumGroups.set(key, []);
    albumGroups.get(key).push(t);
  }
  const groups = [...albumGroups.values()];
  const trackRow = t => `<label class="org-row"><input type="checkbox" data-hidden-path="${esc(t.path)}"><span class="main-col">${esc(t.title || basename(t.path))}<small>${esc([t.artist || t.albumartist, t.album, t.path].filter(Boolean).join(' · '))}</small></span></label>`;
  const rows = ORG.hiddenMode === 'track' ? tracks.map(trackRow).join('')
    : groups.map((g, i) => `<div class="org-group"><h4><button class="ghost small" data-hidden-toggle="${i}" aria-expanded="false" title="アルバムの曲を展開">▸</button> <label class="check"><input type="checkbox" data-hidden-group="${i}"> ${esc(g[0].album || basename(g[0].path))}</label> <span class="muted">${g.length}曲 · ${esc(g[0].albumartist || g[0].artist || '')}</span></h4><div data-hidden-album-rows="${i}" hidden>${g.map(trackRow).join('')}</div></div>`).join('');
  body.innerHTML = `<div class="org-pad">
    <p class="org-lead">ライブラリから非表示にした曲です。曲ごと・アルバムごとに表示できます。チェックした曲は表示に戻すか、ゴミ箱へ移せます。</p>
    ${tracks.length ? `<div class="org-actions"><button data-hidden-mode="track" class="${ORG.hiddenMode === 'track' ? 'primary' : ''}">曲ごと</button><button data-hidden-mode="album" class="${ORG.hiddenMode === 'album' ? 'primary' : ''}">アルバムごと</button><span class="sp"></span><button id="unhideRun">チェックした曲を表示に戻す</button><button class="danger" id="trashHiddenRun">チェックした曲をゴミ箱へ</button></div>
      ${rows}`
      : '<div class="empty-msg">非表示中の曲はありません。</div>'}</div>`;
  body.querySelectorAll('[data-hidden-mode]').forEach(b => b.onclick = () => { ORG.hiddenMode = b.dataset.hiddenMode; render(); });
  body.querySelectorAll('[data-hidden-toggle]').forEach(b => b.onclick = () => {
    const expanded = b.getAttribute('aria-expanded') !== 'true';
    b.setAttribute('aria-expanded', String(expanded));
    b.textContent = expanded ? '▾' : '▸';
    b.title = expanded ? 'アルバムの曲を折りたたむ' : 'アルバムの曲を展開';
    body.querySelector(`[data-hidden-album-rows="${b.dataset.hiddenToggle}"]`).hidden = !expanded;
  });
  body.querySelectorAll('[data-hidden-group]').forEach(b => b.onchange = () => {
    const children = groups[+b.dataset.hiddenGroup].map(t => t.path);
    body.querySelectorAll('input[data-hidden-path]').forEach(i => { if (children.includes(i.dataset.hiddenPath)) i.checked = b.checked; });
  });
  body.querySelectorAll('input[data-hidden-path]').forEach(i => i.onchange = () => {
    body.querySelectorAll('[data-hidden-group]').forEach(b => {
      const children = groups[+b.dataset.hiddenGroup].map(t => t.path);
      if (children.includes(i.dataset.hiddenPath)) {
        const boxes = [...body.querySelectorAll('input[data-hidden-path]')].filter(x => children.includes(x.dataset.hiddenPath));
        b.checked = boxes.every(x => x.checked);
        b.indeterminate = boxes.some(x => x.checked) && !b.checked;
      }
    });
  });
  $('#unhideRun')?.addEventListener('click', async () => {
    const selected = $$('input[data-hidden-path]:checked', body).map(i => i.dataset.hiddenPath);
    if (!selected.length) { toast('チェックした曲がありません'); return; }
    try {
      const r = await api('/api/unhide', { paths: selected });
      ORG.hiddenFiles = r.hidden_files || [];
      const restored = new Set(selected);
      ORG.hiddenTracks = tracks.filter(t => !restored.has(t.path));
      S.wasScanning = true;
      setTimeout(pollStatus, 300);
      render();
      toast(`${selected.length}曲を表示に戻しました。読み込みが終わると一覧に追加されます`);
    } catch (e) { toast(e.message, true); }
  });
  $('#trashHiddenRun')?.addEventListener('click', async () => {
    const selected = $$('input[data-hidden-path]:checked', body).map(i => i.dataset.hiddenPath);
    if (!selected.length) { toast('チェックした曲がありません'); return; }
    if (!(await ask(`${selected.length}曲をゴミ箱へ移しますか？（ゴミ箱から元に戻せます）`, 'ゴミ箱へ移す'))) return;
    try {
      const r = await trashWithNoBin('/api/trash-hidden', 'paths', selected);
      const gone = new Set(r.removed);
      ORG.hiddenTracks = tracks.filter(t => !gone.has(t.path));
      ORG.hiddenFiles = ORG.hiddenTracks.map(t => t.path);
      render();
      toast(`${!r.removed.length && r.kept ? 'ごみ箱がないドライブなので、消さずに残しました' : `${r.removed.length}曲をゴミ箱へ移しました${r.note}`}${r.errors.length ? `\n${r.errors.join('\n')}` : ''}`, !!r.errors.length);
    } catch (e) { toast(e.message, true); }
  });
}

function orgCleanup(body) {
  S.mode = 'org';
  const ps = ORG.problems;
  body.innerHTML = `<div class="org-pad">
    <p class="org-lead">読み込みのときに見つけたものです。チェックしたものを<b>ごみ箱</b>へ移します（ごみ箱から元に戻せます）。</p>
    <div class="org-actions">
      <button class="primary" id="clRun" ${ps.length ? '' : 'disabled'}>チェックしたものをごみ箱へ</button>
      <label class="check"><input type="checkbox" id="autoClean" ${ORG.autoClean ? 'checked' : ''}> 空のフォルダと 0 バイトのファイルは、読み込みのときに自動でごみ箱へ</label>
    </div>
    ${ps.length ? CLEAN_KINDS.map(([kind, title, note, checked]) => {
      const list = ps.filter(p => p.kind === kind);
      if (!list.length) return '';
      return `<div class="org-group"><h4>${title}（${list.length}） <span class="muted">${note}</span></h4>${list.map(p => `
        <label class="org-row"><input type="checkbox" data-path="${esc(p.path)}" ${checked ? 'checked' : ''}>
          <span class="main-col">${esc(p.path)}${p.error ? `<small>${esc(p.error)}</small>` : ''}</span></label>`).join('')}</div>`;
    }).join('') : '<div class="empty-msg">片付けるものはありません。</div>'}</div>`;
  $('#autoClean').onchange = e => {
    ORG.autoClean = e.target.checked;
    api('/api/cleanup', { paths: [], auto_clean: e.target.checked })
      .then(() => toast(e.target.checked ? '次から自動でごみ箱へ移します' : '自動で片付けるのをやめました'))
      .catch(err => toast(err.message, true));
  };
  $('#clRun').onclick = async () => {
    const paths = $$('#orgBody input[data-path]:checked').map(i => i.dataset.path);
    if (!paths.length) { toast('チェックしたものがありません'); return; }
    if (!(await ask(`${paths.length}件をごみ箱へ移しますか？（ごみ箱から元に戻せます）`, 'ごみ箱へ移す'))) return;
    try {
      const r = await trashWithNoBin('/api/cleanup', 'paths', paths);
      ORG.problems = r.problems;
      updateCleanup(ORG.problems.length);
      toast((!r.moved.length && r.kept ? 'ごみ箱がないドライブなので、消さずに残しました' : `${r.moved.length}件をごみ箱へ移しました${r.note}`) +
        (r.skipped.length ? `\n移さなかったもの:\n${r.skipped.map(s => `${basename(s.path)}（${s.reason}）`).join('\n')}` : ''), !!r.skipped.length);
      render();
    } catch (e) { toast(e.message, true); }
  };
}

function orgDupes(body) {
  S.mode = 'org';
  const groups = findDupes();
  body.innerHTML = `<div class="org-pad">
    <p class="org-lead">曲名とアーティストが同じで、長さが 3 秒以内の曲です。シングルとアルバムに同じ曲が入っている場合もあるので、確かめてから選んでください。<br>
    「残す」の印は、FLAC・WAV を先に、そのあと大きいファイルを選んでいます。▶ で聴き比べられます。</p>
    <div class="org-actions">
      <button id="dpPick" ${groups.length ? '' : 'disabled'}>「残す」以外を全部チェック</button>
      <button id="dpNone" class="ghost" ${groups.length ? '' : 'disabled'}>チェックを外す</button>
      <button class="primary" id="dpRun" ${groups.length ? '' : 'disabled'}>チェックした曲をごみ箱へ</button>
    </div>
    ${groups.length ? groups.map(g => {
      const best = bestOf(g);
      return `<div class="org-group"><h4>${esc(tTitle(g[0]))} <span class="muted">${esc(tArtist(g[0]))} · ${g.length}曲</span></h4>${g.map(t => `
        <label class="org-row"><input type="checkbox" data-id="${t.id}" ${t.id === best.id ? 'data-best' : ''}>
          <span class="main-col">${esc(t.album || '（アルバムなし）')}<small>${esc(t.path)}</small></span>
          ${t.id === best.id ? '<span class="tagx">残す</span>' : ''}
          <span class="fmt">${esc(t.format.toUpperCase())}<br>${fmtSize(t.size)} · ${fmt(t.duration)}</span>
          <button class="ghost" data-play="${t.id}" title="聴く">▶</button></label>`).join('')}</div>`;
    }).join('') : '<div class="empty-msg">重複していそうな曲は見つかりませんでした。</div>'}</div>`;
  body.onclick = e => {
    const p = e.target.closest('[data-play]');
    if (p) { e.preventDefault(); playQueue([+p.dataset.play], 0); }
  };
  if (!groups.length) return;
  $('#dpPick').onclick = () => $$('#orgBody input[data-id]').forEach(i => { i.checked = !i.hasAttribute('data-best'); });
  $('#dpNone').onclick = () => $$('#orgBody input[data-id]').forEach(i => { i.checked = false; });
  $('#dpRun').onclick = async () => {
    const ids = $$('#orgBody input[data-id]:checked').map(i => +i.dataset.id);
    if (!ids.length) { toast('チェックした曲がありません'); return; }
    // グループの曲を全部消そうとしていないか
    const all = groups.find(g => g.every(t => ids.includes(t.id)));
    const warn = all ? `\n「${tTitle(all[0])}」は全部チェックされています。` : '';
    if (!(await ask(`${ids.length}曲のファイルをごみ箱へ移しますか？${warn}（ごみ箱から元に戻せます）`, 'ごみ箱へ移す'))) return;
    await trashTracks(ids);
  };
}

async function trashTracks(ids, permanent = false) {
  const playing = S.queue[S.qi];
  if (ids.includes(playing)) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
  try {
    const r = await trashWithNoBin('/api/trash', 'ids', ids, permanent);
    const gone = new Set(r.removed);
    S.allTracks = S.allTracks.filter(t => !gone.has(t.id)); applyKind();
    gone.forEach(id => S.byId.delete(id));
    const cur = S.queue[S.qi];
    S.queue = S.queue.filter(id => !gone.has(id));
    S.qi = S.queue.indexOf(cur);
    if (gone.has(playing)) updateNow();
    S.pls = (await api('/api/playlists')).playlists;
    renderPlNav();
    updateUntagged();
    toast((!r.removed.length && r.kept ? 'ごみ箱がないドライブなので、消さずに残しました' : `${r.removed.length}曲を${permanent ? '消しました' : 'ごみ箱へ移しました'}${r.note}`) + (r.errors.length ? '\n' + r.errors.join('\n') : ''), !!r.errors.length);
    render();
  } catch (e) { toast(e.message, true); }
}

function orgVariants(body) {
  S.mode = 'org';
  const vs = findVariants();
  body.innerHTML = `<div class="org-pad">
    <p class="org-lead">大文字・小文字、全角・半角、空白や記号だけが違う名前です。使いたいほうを選んで「そろえる」と、ほかの曲のタグを書き換えます。<br>
    わざと分けている場合は「このままでいい」で、次から出なくなります。</p>
    ${vs.length ? vs.map((g, gi) => `<div class="org-group" data-g="${gi}">
      <h4>${esc(g.label)} <span class="muted">${g.values.reduce((s, v) => s + v.ids.length, 0)}曲</span><span class="sp"></span>
        <button class="primary" data-act="apply">そろえる</button><button class="ghost" data-act="ignore">このままでいい</button></h4>
      ${g.values.map((v, vi) => `<label class="org-row"><input type="radio" name="v${gi}" value="${vi}" ${vi === 0 ? 'checked' : ''}>
        <span class="main-col">${esc(v.v)}</span><span class="fmt">${v.ids.length}曲</span></label>`).join('')}</div>`).join('')
      : '<div class="empty-msg">表記ゆれは見つかりませんでした。</div>'}</div>`;
  body.onclick = async e => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    e.preventDefault();
    const g = vs[+b.closest('[data-g]').dataset.g];
    if (b.dataset.act === 'ignore') {
      ignoredVariants.add(g.field + ':' + g.key);
      localStorage.setItem('mp.ignoreVariants', JSON.stringify([...ignoredVariants]));
      render();
      return;
    }
    const pick = g.values[+$(`input[name="v${b.closest('[data-g]').dataset.g}"]:checked`).value];
    const ids = g.values.filter(v => v !== pick).flatMap(v => v.ids);
    if (!(await ask(`${ids.length}曲の${g.label}を「${pick.v}」にそろえますか？（ファイルのタグを書き換えます）`, 'そろえる'))) return;
    await withAudioReleased(ids, async () => {
      try {
        const r = await api('/api/tags', { ids, fields: { [g.field]: pick.v } });
        replaceTracks(r.tracks);
        toast(`${r.tracks.length}曲をそろえました` + (r.errors.length ? '\n' + r.errors.join('\n') : ''), !!r.errors.length);
      } catch (err) { toast(err.message, true); }
    });
    render();
  };
}

async function withAudioReleased(ids, fn) {
  // 再生中のファイルはつかまれていて書き換え・移動ができないので、いったん手放す
  const pid = S.queue[S.qi];
  const hit = pid !== undefined && audio.src && ids.includes(pid);
  const pos = audio.currentTime, paused = audio.paused;
  if (hit) {
    audio.pause(); audio.removeAttribute('src'); audio.load();
    await new Promise(r => setTimeout(r, 300));
  }
  try { return await fn(); } finally {
    if (hit && S.byId.has(pid)) playCurrent(!paused, pos);
  }
}

function orgNoCover(body) {
  const albums = noCoverAlbums();
  const keys = new Set(albums.map(a => a.key));
  body.innerHTML = '<div class="org-pad" style="padding-bottom:0"><p class="org-lead">ジャケットがないアルバムです。アルバムを選んで「タグを編集」→「候補を探す」で、ジャケットを付けられます。</p></div>';
  showGrid(body, S.allTracks.filter(t => keys.has(albumKey(t))));
}

function orgUntagged(body) {
  body.classList.add('fill');
  body.innerHTML = '<div class="org-pad" style="padding-bottom:0"><p class="org-lead">タイトル・アーティスト・アルバムのどれかがない曲です。選んで「タグを編集」→「候補を探す」が早いです。</p></div>';
  renderList(body, S.allTracks.filter(t => isUntagged(t) && matches(t)).sort(byAlbumOrder).map(t => t.id), { emptyText: 'タグが足りない曲はありません。' });
}

// 「ファイル名の整理」の上の切り替え：曲／ミュージックビデオ
const rnKindSeg = () => `<div class="seg rn-kind"><button data-rnk="track" class="${ORG.rnKind !== 'mv' ? 'on' : ''}">曲</button><button data-rnk="mv" class="${ORG.rnKind === 'mv' ? 'on' : ''}">ミュージックビデオ</button></div>`;
function bindRnKind() {
  $('.rn-kind').onclick = e => {
    const b = e.target.closest('[data-rnk]');
    if (!b || (ORG.rnKind || 'track') === b.dataset.rnk) return;
    ORG.rnKind = b.dataset.rnk;
    render();
  };
}
const rnUndoBox = () => ORG.undo ? `<div class="undo-box">前回の整理（${new Date(ORG.undo.at * 1000).toLocaleString('ja-JP')}・${ORG.undo.count}件${ORG.undo.videos ? `（うち MV ${ORG.undo.videos}件）` : ''}）<span class="sp"></span><button id="rnUndo">元に戻す</button></div>` : '';
function bindRnUndo() {
  if (!$('#rnUndo')) return;
  $('#rnUndo').onclick = async () => {
    if (!(await ask(`前回の整理（${ORG.undo.count}件）を元に戻しますか？ ファイルを前の名前・場所へ戻します。`, '元に戻す'))) return;
    let nv = 0;
    await withAudioReleased(S.allTracks.map(t => t.id), async () => {
      try {
        const r = await api('/api/organize/undo', {});
        replaceTracks(r.tracks);
        nv = r.videos || 0;
        toast(`${r.tracks.length + nv}件を元に戻しました` + (r.errors.length ? `\n戻さなかったもの:\n${r.errors.slice(0, 8).join('\n')}` : ''), !!r.errors.length);
      } catch (e) { toast(e.message, true); }
    });
    if (nv) await loadVideos(true);
    ORG.rename = null; ORG.mvRename = null;
    await loadOrganize();
    render();
  };
}
const MV_PATS = [['artist_title', 'アーティスト \\ 曲名'], ['artist_dash_title', 'アーティスト - 曲名'], ['title', '曲名']];
function orgRenameMv(body) {
  S.mode = 'org';
  const R = ORG.mvRename;
  const pat = MV_PATS.some(([k]) => k === ORG.mvPattern) ? ORG.mvPattern : 'artist_title';
  const rel = p => {
    const root = ORG.roots.find(r => p.toLowerCase().startsWith(r.toLowerCase().replace(/[\\/]$/, '') + '\\'));
    return root ? p.slice(root.replace(/[\\/]$/, '').length + 1) : p;
  };
  body.innerHTML = `<div class="org-pad">${rnKindSeg()}
    <p class="org-lead">ミュージックビデオのファイルの名前と入っているフォルダを、タグ（曲名・アーティスト）に合わせて直します。読み込むフォルダの中で動かすだけで、外には出しません。<br>
    曲との結び付き（手で決めたもの・いちばんの MV）はそのまま付いていきます。<b>曲名のタグがない動画</b>と、タグを書けない形式（WebM・MKV など）は動かしません。</p>
    <div class="pattern-box">
      <select id="mvrPat">${MV_PATS.map(([k, l]) => `<option value="${k}" ${k === pat ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <button id="mvrPreview" class="primary">確かめる</button>
    </div>
    <div class="tokens">使えない文字の直し方は、曲の「ファイル名の整理」で最後に使ったものと同じです。</div>
    ${rnUndoBox()}
    <div id="mvrResult">${R ? '' : '<div class="empty-msg">「確かめる」を押すと、動かす前と後を一覧で見られます。まだ何も動きません。</div>'}</div></div>`;
  bindRnKind(); bindRnUndo();
  $('#mvrPat').onchange = e => { ORG.mvPattern = e.target.value; ORG.mvRename = null; render(); };
  $('#mvrPreview').onclick = async () => {
    try { ORG.mvRename = await api('/api/organize/video-preview', { pattern: pat }); render(); } catch (e) { toast(e.message, true); }
  };
  if (!R) return;
  const box = $('#mvrResult');
  box.innerHTML = `
    <div class="org-actions">
      <span class="muted">${R.items.length ? `${R.items.length}件を動かします` : '動かすものはありません（もう整っています）'}${R.skipped ? `・曲名のタグがない／タグを書けないので動かさない ${R.skipped}件` : ''}</span>
      ${R.items.length ? `<button class="primary" id="mvrApply">チェックしたものを動かす</button><button class="ghost" id="mvrAll">全部チェック</button><button class="ghost" id="mvrNone">チェックを外す</button>` : ''}
    </div>
    ${R.errors.length ? `<div class="org-group"><h4>作れなかったもの（${R.errors.length}）</h4>${R.errors.map(e => `<div class="org-row"><span class="main-col">${esc(rel(e.from))}<small>${esc(e.error)}</small></span></div>`).join('')}</div>` : ''}
    ${R.items.length ? `<div class="org-group">${R.items.map(it => `
      <label class="org-row"><input type="checkbox" data-vid="${it.id}" checked>
        <span class="main-col"><span class="old">${esc(rel(it.from))}</span><br><span class="arrow">→</span> ${esc(rel(it.to))}</span></label>`).join('')}</div>` : ''}`;
  if (!R.items.length) return;
  $('#mvrAll').onclick = () => $$('#mvrResult input[data-vid]').forEach(i => { i.checked = true; });
  $('#mvrNone').onclick = () => $$('#mvrResult input[data-vid]').forEach(i => { i.checked = false; });
  $('#mvrApply').onclick = async () => {
    const ids = $$('#mvrResult input[data-vid]:checked').map(i => i.dataset.vid);
    if (!ids.length) { toast('チェックしたものがありません'); return; }
    if (!(await ask(`${ids.length}件のミュージックビデオの名前と場所を変えますか？（あとで「元に戻す」ができます）`, '動かす'))) return;
    const btn = $('#mvrApply');
    btn.disabled = true; btn.textContent = '動かしています…';
    try {
      const r = await api('/api/organize/video-apply', { pattern: pat, ids });
      toast(`${r.moved}件を動かしました` + (r.errors.length ? `\nできなかったもの:\n${r.errors.slice(0, 8).join('\n')}` : ''), !!r.errors.length);
    } catch (e) { toast(e.message, true); }
    await loadVideos(true);
    ORG.mvRename = null;
    await loadOrganize();
    render();
  };
}
function orgRename(body) {
  if (ORG.rnKind === 'mv') return orgRenameMv(body);
  S.mode = 'org';
  const presetName = Object.entries(ORG.presets).find(([, v]) => v === ORG.pattern)?.[0] || 'custom';
  const labels = { artist_album: 'アーティスト \\ アルバム \\ 01 曲名', artist_album_year: 'アーティスト \\ アルバム (年) \\ 01 曲名', artist_dash_album: 'アーティスト - アルバム \\ 01 曲名', custom: '自分で書く' };
  const R = ORG.rename;
  const copy = !!ORG.copyMode;
  const rel = p => {
    const root = [...ORG.roots, ...(copy && ORG.copyDest ? [ORG.copyDest] : [])]
      .find(r => p.toLowerCase().startsWith(r.toLowerCase().replace(/[\\/]$/, '') + '\\'));
    return root ? p.slice(root.replace(/[\\/]$/, '').length + 1) : p;
  };
  body.innerHTML = `<div class="org-pad">${rnKindSeg()}
    <p class="org-lead">タグに合わせて、ファイルの名前と入っているフォルダを直します。読み込むフォルダの中で動かすだけで、外には出しません。<br>
    動かしても<b>プレイリスト・再生回数はそのまま</b>です。曲がいなくなって空になったフォルダはごみ箱へ移します（画像などが残っていればそのまま）。</p>
    <div class="pattern-box">
      <select id="rnPreset">${Object.keys(labels).map(k => `<option value="${k}" ${k === presetName ? 'selected' : ''}>${labels[k]}</option>`).join('')}</select>
      <input id="rnPattern" value="${esc(ORG.pattern || '')}" spellcheck="false">
      <button id="rnPreview" class="primary">確かめる</button>
    </div>
    <div class="tokens">使える言葉：${['albumartist', 'artist', 'album', 'year', 'no', 'track', 'disc', 'title', 'genre'].map(k => `<code data-tok="{${k}}">{${k}}</code>`).join(' ')}
      <br>{no} はトラック番号（ディスク番号の付け方は下で選ぶ）。<code>/</code> でフォルダを分けます。</div>
    <div class="pattern-box">
      <label class="check">ディスク番号 <select id="rnDisc">
        ${[['always', 'いつも付ける（1-01）'], ['multi', '2 枚組以上だけ（01・2-01）'], ['never', '付けない（01）']].map(([k, l]) => `<option value="${k}" ${ORG.opts.disc === k ? 'selected' : ''}>${l}</option>`).join('')}
      </select></label>
      <label class="check">使えない文字（<code>* ? : " &lt; &gt; |</code> など） <select id="rnReplace">
        ${[['space', '空白にする'], ['fullwidth', '全角にする（＊ ？）'], ['underscore', '_ にする'], ['remove', '消す']].map(([k, l]) => `<option value="${k}" ${ORG.opts.replace === k ? 'selected' : ''}>${l}</option>`).join('')}
      </select></label>
    </div>
    <div class="tokens">${ORG.optsSaved ? '前に整理したときの付け方です。' : '今のファイル名・フォルダ名から、多いほうを選んであります。'}
      （今の名前の付け方：ディスク番号「${{ always: 'いつも付ける', multi: '2 枚組以上だけ', never: '付けない' }[ORG.detected.disc]}」・使えない文字「${{ space: '空白', fullwidth: '全角', underscore: '_', remove: '消す' }[ORG.detected.replace]}」）</div>
    <label class="check" style="margin-bottom:12px"><input type="checkbox" id="rnSkipUntagged" ${ORG.skipUntagged !== false ? 'checked' : ''}> タグが足りない曲は動かさない（「不明なアーティスト」などに入るのを防ぐ）</label>
    <div class="org-group mode-box">
      <label class="org-row"><input type="radio" name="rnMode" value="move" ${copy ? '' : 'checked'}>
        <span class="main-col"><b>このまま名前と場所を変える</b><small>ライブラリの中で動かします。あとから「元に戻す」で前回の整理をそっくり戻せます。</small></span></label>
      <label class="org-row"><input type="radio" name="rnMode" value="copy" ${copy ? 'checked' : ''}>
        <span class="main-col"><b>別のフォルダへコピーしながら整理する</b><small>元のファイルには触りません。コピー先は、読み込むフォルダの外（別のドライブなど）にしてください。同じ大きさのファイルがもうあれば飛ばします。</small></span></label>
      <div class="org-row dest-row" ${copy ? '' : 'hidden'}>コピー先 <input id="rnDest" value="${esc(ORG.copyDest || '')}" placeholder="フォルダの場所"><button id="rnDestPick">選ぶ…</button></div>
    </div>
    ${copy ? '' : rnUndoBox()}
    <div id="rnResult">${R ? '' : `<div class="empty-msg">「確かめる」を押すと、${copy ? 'コピーする前と後' : '動かす前と後'}を一覧で見られます。まだ何も${copy ? 'コピーしません' : '動きません'}。</div>`}</div></div>`;
  $$('input[name=rnMode]').forEach(r => {
    r.onchange = () => { ORG.copyMode = r.value === 'copy'; ORG.rename = null; render(); };
  });
  if (copy) {
    $('#rnDest').oninput = e => { ORG.copyDest = e.target.value.trim().replace(/^"(.*)"$/, '$1'); ORG.rename = null; };
    $('#rnDestPick').onclick = async () => {
      const r = await api('/api/pick-folder', {}).catch(e => toast(e.message, true));
      if (r?.path) { ORG.copyDest = r.path; ORG.rename = null; render(); }
    };
  }
  bindRnKind(); bindRnUndo();
  $('#rnPreset').onchange = e => {
    if (e.target.value !== 'custom') $('#rnPattern').value = ORG.presets[e.target.value];
    ORG.pattern = $('#rnPattern').value;
    ORG.rename = null;
    render();
  };
  $('#rnPattern').oninput = e => { ORG.pattern = e.target.value; $('#rnPreset').value = 'custom'; };
  $('.tokens').onclick = e => {
    const tok = e.target.closest('[data-tok]')?.dataset.tok;
    if (!tok) return;
    const inp = $('#rnPattern');
    const at = inp.selectionStart ?? inp.value.length;
    inp.value = inp.value.slice(0, at) + tok + inp.value.slice(inp.selectionEnd ?? at);
    ORG.pattern = inp.value;
    $('#rnPreset').value = 'custom';
    inp.focus();
  };
  $('#rnSkipUntagged').onchange = e => { ORG.skipUntagged = e.target.checked; };
  for (const [id, key] of [['#rnDisc', 'disc'], ['#rnReplace', 'replace']]) {
    $(id).onchange = e => { ORG.opts = { ...ORG.opts, [key]: e.target.value }; ORG.rename = null; render(); };
  }
  $('#rnPreview').onclick = async () => {
    const ids = S.allTracks.filter(t => !(ORG.skipUntagged !== false && isUntagged(t))).map(t => t.id);
    if (copy && !ORG.copyDest) { toast('コピー先のフォルダを選んでください', true); return; }
    try {
      ORG.rename = await api(copy ? '/api/organize/copy-preview' : '/api/organize/preview',
        { pattern: $('#rnPattern').value, ids, ...ORG.opts, ...(copy ? { dest: ORG.copyDest } : {}) });
      ORG.rename.copy = copy;
      ORG.pattern = ORG.rename.pattern;
      render();
    } catch (e) { toast(e.message, true); }
  };
  if (!R) return;
  const box = $('#rnResult');
  const short = copy && R.bytes > R.free;
  const summary = copy
    ? (R.items.length ? `${R.items.length}件をコピーします（${fmtSize(R.bytes)}・コピー先の空き ${fmtSize(R.free)}）` : 'コピーするものはありません')
      + (R.skipped ? `・コピー済みで飛ばす ${R.skipped}件` : '') + (R.images?.length ? `・ジャケット画像 ${R.images.length}枚も` : '')
    : (R.items.length ? `${R.items.length}件を動かします` : '動かすものはありません（もう整っています）');
  box.innerHTML = `
    <div class="org-actions">
      <span class="${short ? 'warn-text' : 'muted'}">${summary}${short ? '（空きが足りません）' : ''}</span>
      ${R.items.length ? `<button class="primary" id="rnApply" ${short ? 'disabled' : ''}>${copy ? 'チェックしたものをコピー' : 'チェックしたものを動かす'}</button><button class="ghost" id="rnAll">全部チェック</button><button class="ghost" id="rnNone">チェックを外す</button>` : ''}
    </div>
    ${R.errors.length ? `<div class="org-group"><h4>作れなかったもの（${R.errors.length}）</h4>${R.errors.map(e => `<div class="org-row"><span class="main-col">${esc(rel(e.from))}<small>${esc(e.error)}</small></span></div>`).join('')}</div>` : ''}
    ${R.items.length ? `<div class="org-group">${R.items.slice(0, 2000).map(it => `
      <label class="org-row"><input type="checkbox" data-id="${it.id}" checked>
        <span class="main-col"><span class="old">${esc(rel(it.from))}</span><br><span class="arrow">→</span> ${esc(rel(it.to))}</span></label>`).join('')}</div>
      ${R.items.length > 2000 ? `<p class="muted">ほか ${R.items.length - 2000}件（一覧には出していませんが、「全部チェック」のまま動かすと含まれます）</p>` : ''}` : ''}`;
  if (!R.items.length) return;
  $('#rnAll').onclick = () => $$('#rnResult input[data-id]').forEach(i => { i.checked = true; });
  $('#rnNone').onclick = () => $$('#rnResult input[data-id]').forEach(i => { i.checked = false; });
  $('#rnApply').onclick = async () => {
    const shown = new Set(R.items.slice(0, 2000).map(it => it.id));
    const unchecked = new Set($$('#rnResult input[data-id]:not(:checked)').map(i => +i.dataset.id));
    const ids = R.items.map(it => it.id).filter(id => !unchecked.has(id) && (shown.has(id) || !unchecked.size));
    if (!ids.length) { toast('チェックしたものがありません'); return; }
    if (copy) {
      if (!(await ask(`${ids.length}件を「${ORG.copyDest}」へコピーしますか？（元のファイルはそのまま）`, 'コピー'))) return;
      try {
        await api('/api/organize/copy', { pattern: ORG.pattern, ids, ...ORG.opts, dest: ORG.copyDest });
        ORG.rename = null;
        watchJob();
        render();
      } catch (e) { toast(e.message, true); }
      return;
    }
    if (!(await ask(`${ids.length}件のファイルの名前と場所を変えますか？（あとで「元に戻す」ができます）`, '動かす'))) return;
    const btn = $('#rnApply');
    btn.disabled = true; btn.textContent = '動かしています…';
    await withAudioReleased(ids, async () => {
      try {
        const r = await api('/api/organize/apply', { pattern: ORG.pattern, ids, ...ORG.opts });
        replaceTracks(r.tracks);
        toast(`${r.tracks.length}件を動かしました` + (r.errors.length ? `\nできなかったもの:\n${r.errors.slice(0, 8).join('\n')}` : ''), !!r.errors.length);
      } catch (e) { toast(e.message, true); }
    });
    ORG.rename = null;
    await loadOrganize();
    render();
  };
}

function orgBackup(body) {
  S.mode = 'org';
  const B = ORG.backup || {};
  const P = ORG.bkPlan;
  const last = B.last;
  body.innerHTML = `<div class="org-pad">
    <p class="org-lead">読み込むフォルダを丸ごと、別のフォルダへコピーします。2 回目からは<b>増えたもの・変わったものだけ</b>をコピーするので速く終わります。<br>
    プレイリスト・再生回数などのデータも「_Kanade のデータ」に一緒に保存します。外付けドライブなど、<b>別のドライブ</b>がおすすめです。</p>
    <div class="pattern-box">バックアップ先 <input id="bkDest" value="${esc(B.dest || '')}" placeholder="フォルダの場所"><button id="bkPick">選ぶ…</button>
      <button class="primary" id="bkPreview">確かめる</button></div>
    <div class="pattern-box">ライブラリから消えたファイル <select id="bkRemoved" style="flex:none">
      <option value="keep">バックアップ先に残す</option>
      <option value="trash">バックアップ先の「_消したもの」へ移す</option>
      <option value="delete">バックアップ先からも消す</option></select></div>
    <div class="pattern-box">自動でバックアップ <select id="bkWhen" style="flex:none">
      <option value="off">しない（「確かめる」→「バックアップする」で）</option>
      <option value="daily">1 日 1 回</option>
      <option value="time">毎日、決めた時刻に</option>
      <option value="change">変わったらすぐ</option></select>
      <input type="time" id="bkAt" step="60" style="flex:none;width:8em" value="${esc(B.at || '03:00')}" ${B.when === 'time' ? '' : 'hidden'}></div>
    <p class="muted" id="bkAutoNote" style="font-size:12px;margin:2px 0 8px"></p>
    <div class="bk-last">${last ? `前回のバックアップ：${new Date(last.at * 1000).toLocaleString('ja-JP')}（${esc(last.dest)}・コピー ${last.copied}件${last.removed ? `・${last.removed_mode === 'delete' ? '消した' : '外した'} ${last.removed}件` : ''}${last.auto ? '・自動' : ''}${last.errors ? `・できなかった ${last.errors}件` : ''}）` : 'まだバックアップしていません。'}</div>
    <div id="bkResult">${P ? '' : '<div class="empty-msg">「確かめる」を押すと、コピーするものの数と大きさが分かります。まだ何もコピーしません。</div>'}</div></div>`;
  const save = () => { ORG.backup = { ...B, dest: $('#bkDest').value.trim().replace(/^"(.*)"$/, '$1'), removed: $('#bkRemoved').value }; };
  $('#bkRemoved').value = B.removed || 'keep'; $('#bkWhen').value = B.when || 'off';
  const conf = async x => { try { const r = await api('/api/backup/config', x); ORG.backup = { ...ORG.backup, ...r, dest: ORG.backup?.dest ?? r.dest, removed: x.removed ?? ORG.backup?.removed ?? r.removed }; return true; } catch (e) { toast(e.message, true); return false; } };
  const note = () => {
    const w = $('#bkWhen').value;
    $('#bkAutoNote').textContent = ({ off: '', daily: 'バックアップ先がつながっていれば、前のバックアップから 20 時間たったころに始めます。',
      time: `毎日 ${$('#bkAt').value || '03:00'} ごろに始めます。その時刻に開いていなかったり、バックアップ先がつながっていなかったりしたら、あとで開いた・つないだときに始めます。`,
      change: '曲を入れたり消したり、タグを直したりしたら、少し待ってから始めます（増えた・変わったものだけをコピーします）。' }[w] || '')
      + (w !== 'off' ? '（Kanade を開いているあいだ。トレイにしまっていても動きます。自動のときに一度にたくさん消すことになったら、念のため消さずに止めます）' : '')
      + (B.state ? `　${B.state}` : '');
  };
  note();
  $('#bkDest').oninput = () => { save(); ORG.bkPlan = null; };
  $('#bkDest').onchange = () => { save(); conf({ dest: ORG.backup.dest }); };
  $('#bkRemoved').onchange = async () => {
    if ($('#bkRemoved').value === 'delete' && !(await ask('ライブラリから消えたファイルを、バックアップ先からも消します（ごみ箱に入れずに消すので、元に戻せません）。よろしいですか？', '消すようにする'))) { $('#bkRemoved').value = B.removed || 'keep'; return; }
    save(); conf({ removed: ORG.backup.removed }); ORG.bkPlan = null; render();
  };
  $('#bkWhen').onchange = async () => {
    const w = $('#bkWhen').value;
    if (w !== 'off' && !$('#bkDest').value.trim()) { toast('先にバックアップ先を選んでください', true); $('#bkWhen').value = B.when || 'off'; return; }
    save(); if (await conf({ when: w, dest: ORG.backup.dest })) { $('#bkAt').hidden = w !== 'time'; B.when = w; note(); }
  };
  $('#bkAt').onchange = async () => { if ($('#bkAt').value && await conf({ at: $('#bkAt').value })) note(); };
  $('#bkPick').onclick = async () => {
    const r = await api('/api/pick-folder', {}).catch(e => toast(e.message, true));
    if (r?.path) { $('#bkDest').value = r.path; save(); ORG.bkPlan = null; render(); }
  };
  $('#bkPreview').onclick = async () => {
    save();
    if (!ORG.backup.dest) { toast('バックアップ先のフォルダを選んでください', true); return; }
    try {
      ORG.bkPlan = await api('/api/backup/preview', { dest: ORG.backup.dest, removed: ORG.backup.removed });
      render();
    } catch (e) { toast(e.message, true); }
  };
  if (!P) return;
  const short = P.bytes > P.free;
  $('#bkResult').innerHTML = `
    <div class="bk-sum">
      <span>新しい <b>${P.new}</b>件</span><span>変わった <b>${P.changed}</b>件</span>
      <span>コピーする大きさ <b>${fmtSize(P.bytes)}</b></span><span>空き <b class="${short ? 'warn-text' : ''}">${fmtSize(P.free)}</b></span>
      ${P.mode !== 'keep' ? `<span>${P.mode === 'delete' ? '消す' : 'ごみ箱へ'} <b>${P.remove}</b>件</span>` : ''}
    </div>
    <div class="org-actions">
      ${P.count || P.remove ? `<button class="primary" id="bkRun" ${short ? 'disabled' : ''}>バックアップする</button>` : '<span class="muted">もう最新です。コピーするものはありません（データだけ保存し直すなら「バックアップする」）</span><button id="bkRun">データだけ保存</button>'}
      ${short ? '<span class="warn-text">空きが足りません</span>' : ''}
    </div>
    ${P.sample.length ? `<div class="org-group"><h4>コピーするもの <span class="muted">${P.count > 30 ? `（はじめの 30件）` : ''}</span></h4>${P.sample.map(s => `
      <div class="org-row"><span class="main-col">${esc(s.src)}</span><span class="fmt">${s.reason === 'new' ? '新しい' : '変わった'}</span></div>`).join('')}</div>` : ''}
    ${P.notes?.length ? `<div class="warn-text">${P.notes.map(esc).join('<br>')}</div>` : ''}
    ${P.remove_sample.length ? `<div class="org-group"><h4>バックアップ先から${P.mode === 'delete' ? '消すもの' : '外すもの（「_消したもの」へ）'}<span class="muted">${P.remove > 30 ? '（はじめの 30件）' : ''}</span></h4>${P.remove_sample.map(p => `
      <div class="org-row"><span class="main-col">${esc(p)}</span></div>`).join('')}</div>` : ''}`;
  $('#bkRun').onclick = async () => {
    if (P.remove && !(await ask(P.mode === 'delete' ? `バックアップ先の ${P.remove}件を消します（元に戻せません）。よろしいですか？` : `バックアップ先の ${P.remove}件を「_消したもの」フォルダへ移します。よろしいですか？`, '続ける'))) return;
    try {
      await api('/api/backup/run', { dest: ORG.backup.dest, removed: ORG.backup.removed });
      ORG.bkPlan = null;
      watchJob();
      render();
    } catch (e) { toast(e.message, true); }
  };
}

// ---------- 裏で動くコピー（バックアップ・整理しながらコピー） ----------

let jobTimer = null;
function watchJob() {
  S.jobWatching = true;
  pollJob();
}

async function pollJob() {
  clearTimeout(jobTimer);
  let j;
  try { j = await api('/api/job'); } catch { return; }
  S.job = j;
  const hist = j.history || [], notes = j.notes || [], queue = j.queue || [];
  // 初めて見たとき（画面を開いたとき）は、前に終わったものを知らせない
  const first = S.jobSeen == null;
  const fresh = first ? [] : hist.filter(h => h.seq > S.jobSeen);
  const freshNotes = first ? [] : notes.filter(n => n.seq > S.noteSeen);
  S.jobSeen = Math.max(S.jobSeen ?? 0, 0, ...hist.map(h => h.seq));
  S.noteSeen = Math.max(S.noteSeen ?? 0, 0, ...notes.map(n => n.seq));
  const el = $('#jobStatus');
  if (j.running || queue.length) {
    const p = j.total_bytes ? Math.round(j.bytes / j.total_bytes * 100) : (j.total ? Math.round(j.done / j.total * 100) : 0);
    el.innerHTML = `<div class="job-box">${j.running ? `<div class="row"><span>${esc(j.label)}中… ${p}%</span><button class="ghost" id="jobCancel">やめる</button></div>
      <div>${j.done} / ${j.total}件・${j.kind === 'convert' ? `${fmt(j.bytes / 1000)} / ${fmt(j.total_bytes / 1000)}` : `${fmtSize(j.bytes)} / ${fmtSize(j.total_bytes)}`}</div>
      <div class="progress"><div style="width:${p}%"></div></div>` : ''}
      ${queue.length ? `<div class="job-q"><span class="muted">順番待ち</span>${queue.map((q, i) => `<div class="row"><span>${i + 1}. ${esc(q.label)}</span><button class="ghost" data-deq="${q.qid}" title="順番待ちから外す（送らない）">✕</button></div>`).join('')}</div>` : ''}</div>`;
    S.jobWatching = true;
    jobTimer = setTimeout(pollJob, 600);
  } else el.innerHTML = '';
  if (DEV.list.length) renderDevNav();   // 機械の行の「転送中」「待ち」
  for (const n of freshNotes) toast(n.msg, true);
  let devDone = false;
  for (const h of fresh) {
    const r = h.result || {};
    const msg = r.cancelled ? `${h.label}をやめました（${h.done}件まで）`
      : h.kind === 'convert' ? `${h.label}が終わりました（${(r.files || []).length}曲）`
      : h.kind === 'import' ? `取り込みが終わりました（${r.imported || 0}曲${r.videos ? `・ミュージックビデオ ${r.videos}本` : ''}）`
      : `${h.label}が終わりました（${h.done}件・${fmtSize(h.bytes)}${r.removed ? `・外した ${r.removed}件` : ''}）`;
    toast(msg + (h.error_count ? `\nできなかったもの ${h.error_count}件:\n${h.errors.join('\n')}` : ''), !!h.error_count);
    if (h.kind === 'device') devDone = true;
    if (h.kind === 'replaygain') { await loadTracks(); if (setOpen() && S.setTab === 'play') renderPlaybackSettings(); }
    if (h.kind === 'cd' || h.kind === 'convert' || h.kind === 'import') { S.wasScanning = true; setTimeout(pollStatus, 500); if (S.view === 'cd') render(); }
  }
  if (!fresh.length) return;
  if (S.view === 'organize') { await loadOrganize(); render(); }
  if (devDone) { DEV.contents = {}; await pollDevices(); await refreshOnDev(); if (S.view === 'device') render(); }
}
$('#jobStatus').addEventListener('click', async e => {
  const dq = e.target.closest('[data-deq]');
  if (dq) { try { await api('/api/job/dequeue', { qid: +dq.dataset.deq }); } catch (er) { toast(er.message, true); } pollJob(); return; }
  if (e.target.closest('#jobCancel')) {
    const j = S.job || {}, nq = (j.queue || []).length;
    if (await ask(`${j.label}をやめますか？（ここまでコピーしたものは残ります）${nq ? `\n順番待ちの ${nq}件は、このあと続けて送ります（送らないときは ✕ で外してください）` : ''}`, 'やめる')) api('/api/job/cancel', {}).catch(() => {});
  }
});

// ---------- デバイス（USB メモリ・SD カード・音楽プレイヤー）への転送 ----------
const DEV = { list: [], seen: null, presets: {}, plan: null, q: { playlists: '', artists: '', albums: '' } };
const DEV_FMTS = [['keep', 'そのまま（いちばんいい音）'], ['mp3_320', 'MP3 320kbps（車・古い機械向け）'], ['mp3_256', 'MP3 256kbps'], ['mp3_192', 'MP3 192kbps（小さく）'], ['opus_160', 'Opus 160kbps（小さく・新しい機械向け）']];
const PRESET_LABELS = { artist_album: 'アーティスト\\アルバム\\番号 曲名', artist_album_year: 'アーティスト\\アルバム (年)\\番号 曲名', artist_dash_album: 'アーティスト - アルバム\\番号 曲名' };
// 転送を頼んだあと：すぐ始まったか、順番待ちに入ったか
function devStarted(d, r) {
  if (r.queued) toast(`ほかのコピーが終わったら、続けて「${devName(d)}」へ送ります（順番待ち ${r.queued}番目）`);
  S.jobWatching = true; pollJob();
}
const devIcon = d => (d.kind === 'mtp' ? '📱' : d.removable ? '💾' : '🗄');
const devName = d => `${d.label || (d.removable ? 'USB メモリ' : '外付けドライブ')}${d.letter ? `（${d.letter}:）` : ''}`;
// 機械ごとの色（1つ目は青、2つ目は緑…）。機械を覚えておき、つなぎ直しても同じ色
const DEV_COLORS = ['#3b82f6', '#22c55e', '#f59e0b', '#ec4899', '#a855f7', '#14b8a6'];
const DEV_COLOR_NAMES = ['青', '緑', '黄', 'ピンク', '紫', '水色'];
function devColorIdx(id) {
  let m; try { m = JSON.parse(localStorage.getItem('mp.devColors') || '{}'); } catch { m = {}; }
  if (m[id] == null) {
    const used = new Set(Object.values(m));
    let i = DEV_COLORS.findIndex((_, k) => !used.has(k));
    if (i < 0) {   // 6つを超えたら、いまつないでいる機械と重ならない色
      const now = new Set(DEV.list.filter(d => d.id !== id).map(d => m[d.id]));
      i = Math.max(0, DEV_COLORS.findIndex((_, k) => !now.has(k)));
    }
    m[id] = i; localStorage.setItem('mp.devColors', JSON.stringify(m));
  }
  return m[id];
}
const devColor = id => DEV_COLORS[devColorIdx(id) % DEV_COLORS.length];
// 機械の印：その機械の色の小さな札（中はドライブの文字）
function devChip(d, text) {
  return `<i class="dev-chip" style="--c:${devColor(d.id)}">${esc(text ?? (d.letter || String(DEV.list.indexOf(d) + 1 || '•')))}</i>`;
}
let devTimer;
async function pollDevices() {
  clearTimeout(devTimer);
  try {
    const r = await api('/api/devices');
    const ids = r.devices.map(d => d.id).join();
    const changed = ids !== DEV.list.map(d => d.id).join();
    DEV.presets = r.presets;
    if (DEV.seen) for (const d of r.devices) if (!DEV.seen.has(d.id)) toast(`${devName(d)}をつなぎました。左の「デバイス」から曲を送れます`);
    DEV.seen = new Set(r.devices.map(d => d.id));
    // スマホをつないだが中が見えない（ロック中・「充電だけ」）：1回だけ知らせる
    DEV.waitTold ||= new Set();
    for (const w of r.waiting || []) if (!DEV.waitTold.has(w)) { DEV.waitTold.add(w); toast(`${w}の中が見えません。スマホのロックを外して、USB の使い方を「ファイル転送」にしてください`, true); }
    for (const w of [...DEV.waitTold]) if (!(r.waiting || []).includes(w)) DEV.waitTold.delete(w);
    // 設定は画面で変えたもの（まだ保存していないかもしれない）を残す。空きなどだけ新しくする
    const old = new Map(DEV.list.map(d => [d.id, d]));
    DEV.list = r.devices.map(d => (old.has(d.id) ? Object.assign(old.get(d.id), { ...d, conf: old.get(d.id).conf }) : d));
    renderDevNav();
    if (changed) refreshOnDev();
    if (changed && S.view === 'device') render();
  } catch { /* サーバーが止まっているなど */ }
  devTimer = setTimeout(pollDevices, document.hidden ? 15000 : 4000);
}
function renderDevNav() {
  const nav = $('#devNav');
  $('#devHead').hidden = nav.hidden = !DEV.list.length;
  const j = S.job || {};
  nav.innerHTML = DEV.list.map(d => {
    const st = j.running && j.dev === d.id ? '<span class="n dev-busy">転送中</span>'
      : (j.queue || []).some(q => q.dev === d.id) ? '<span class="n dev-busy">待ち</span>' : `<span class="n">${fmtSize(d.free)}</span>`;
    return `<button data-dev="${d.id}" class="${S.view === 'device' && S.arg === d.id ? 'on' : ''}" title="${esc(devName(d))}：押すと転送の画面。曲やアルバムをここへドラッグすると、その場で送ります。一覧の ${DEV_COLOR_NAMES[devColorIdx(d.id) % DEV_COLORS.length]}の印は、この機械に入っている曲">
    <span>${devChip(d)} ${esc(devName(d))}</span>${st}</button>`;
  }).join('');
}
$('#devNav').onclick = e => { const b = e.target.closest('[data-dev]'); if (b) navigate('device', b.dataset.dev); };
// 曲・アルバムを落とすと、その場で送る（足すだけ。消さない）
$('#devNav').ondragover = e => { const b = e.target.closest('[data-dev]'); if (!b || !S.drag) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; $$('#devNav .drop').forEach(x => x.classList.remove('drop')); b.classList.add('drop'); };
$('#devNav').ondragleave = e => e.target.closest('[data-dev]')?.classList.remove('drop');
$('#devNav').ondrop = async e => {
  const b = e.target.closest('[data-dev]'); if (!b || !S.drag) return;
  e.preventDefault();
  const ids = S.drag.ids.slice();
  endDrag();
  devSend(DEV.list.find(x => x.id === b.dataset.dev), ids);
};
// ---------- ミュージックの一覧に「機械に入っている」印 ----------
DEV.onDev = new Map();   // 曲の番号 → [入っている機械の番号]
// 曲の一覧の列：入っている機械の札を並べる
function devTrackMarks(t) {
  const ids = DEV.onDev.get(t.id);
  if (!ids) return '';
  const ds = ids.map(id => DEV.list.find(d => d.id === id)).filter(Boolean);
  return `<span class="dev-marks" title="${esc(ds.map(devName).join('・'))}に入っています">${ds.map(d => devChip(d)).join('')}</span>`;
}
// アルバムのカード：機械ごとに、何曲入っているか（全部なら文字だけ、一部なら 3/10）
function devBadge(ts) {
  if (!DEV.onDev.size) return '';
  const out = [], tip = [];
  for (const d of DEV.list) {
    const n = ts.filter(t => DEV.onDev.get(t.id)?.includes(d.id)).length;
    if (!n) continue;
    out.push(devChip(d, n < ts.length ? `${d.letter ? d.letter + ' ' : ''}${n}/${ts.length}` : null));
    tip.push(`${devName(d)}：${n} / ${ts.length}曲`);
  }
  return out.length ? `<span class="dev-mark" title="${esc(tip.join('\n'))}">${out.join('')}</span>` : '';
}
async function refreshOnDev() {
  const m = new Map();
  for (const d of DEV.list) {
    const ct = await loadDevContents(d, true);
    for (const x of ct.tracks) if (x.id != null) { if (!m.has(x.id)) m.set(x.id, []); m.get(x.id).push(d.id); }
    for (const x of ct.videos || []) { const k = 'v:' + x.vid; if (!m.has(k)) m.set(k, []); m.get(k).push(d.id); }
  }
  DEV.onDev = m;
  // 曲の一覧の「💾」列：機械をつないでいるあいだだけ出す（自分で出し入れしたら、そのまま）
  const auto = localStorage.getItem('mp.cols.devAuto');
  if (auto !== 'manual') {
    if (DEV.list.length && !shownCols.includes('dev')) { localStorage.setItem('mp.cols.devAuto', '1'); saveCols([...shownCols.slice(0, (shownCols.indexOf('title') + 1) || 1), 'dev', ...shownCols.slice((shownCols.indexOf('title') + 1) || 1)]); return; }
    if (!DEV.list.length && shownCols.includes('dev') && auto === '1') { saveCols(shownCols.filter(k => k !== 'dev')); return; }
  }
  if (['songs', 'albums', 'album', 'group', 'folder', 'playlist', 'recent', 'top', 'videos'].includes(S.view)) render();
}

// ---------- 機械の画面：曲・アルバム・アーティスト（機械の中身）と転送設定 ----------
const DEV_TABS = [['songs', '曲'], ['albums', 'アルバム'], ['artists', 'アーティスト'], ['playlists', 'プレイリスト'], ['mv', 'MV'], ['settings', '転送設定']];
DEV.tab = localStorage.getItem('mp.devTab') || 'albums';
DEV.contents = {};   // 機械の番号 → { tracks, others, at }
function devHeadHtml(d) {
  const used = d.total - d.free;
  const ct = DEV.contents[d.id];
  return `<div class="dev-head"><span class="dev-ic">${devIcon(d)}</span><div><b>${devChip(d)} ${esc(devName(d))}</b>
      <div class="muted">${esc(d.fs)} · ${fmtSize(d.total)} 中 ${fmtSize(used)} 使用 · 空き ${fmtSize(d.free)}${ct ? ` · Kanade が入れた曲 ${ct.tracks.length}曲${ct.videos?.length ? `・MV ${ct.videos.length}本` : ''}` : ''}</div>
      <div class="dev-bar"><i style="width:${Math.round(used / d.total * 100)}%"></i></div></div><span class="sp"></span>
      <button id="devSync" class="primary" title="「転送設定」で選んだものに、機械の中身をそろえる">⟳ 同期</button>
      ${d.letter ? '<button id="devEject" class="ghost">⏏ 取り出す</button>' : ''}</div>
    <div class="dev-tabs seg">${DEV_TABS.map(([k, l]) => `<button data-dt="${k}" class="${DEV.tab === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
}
function bindDevHead(c, d) {
  c.querySelector('.dev-tabs').onclick = e => {
    const b = e.target.closest('[data-dt]'); if (!b) return;
    DEV.tab = b.dataset.dt; DEV.filter = null; localStorage.setItem('mp.devTab', DEV.tab); render();
  };
  $('#devEject')?.addEventListener('click', async () => {
    try { await api(`/api/devices/${d.id}/eject`, {}); toast(`${devName(d)}を取り出しました。外してかまいません`); setTimeout(pollDevices, 1500); }
    catch (e) { toast(e.message, true); }
  });
  $('#devSync').onclick = () => devSync(d);
}
async function loadDevContents(d, force = false) {
  const ct = DEV.contents[d.id];
  if (ct && !force && Date.now() - ct.at < 15000) return ct;
  try {
    const r = await api(`/api/devices/${d.id}/contents`, {});
    DEV.contents[d.id] = { ...r, at: Date.now() };
  } catch (e) { toast(e.message, true); DEV.contents[d.id] = { tracks: [], others: [], at: Date.now() }; }
  return DEV.contents[d.id];
}
function showDevice(c) {
  S.mode = 'device';
  const d = DEV.list.find(x => x.id === S.arg);
  $('#viewTitle').textContent = 'デバイス';
  renderDevNav();
  if (!d) { c.innerHTML = '<div class="empty-msg">この機械は外されました。つなぎ直すと、左の「デバイス」に出ます。</div>'; return; }
  if (DEV.tab === 'settings') { showDeviceSettings(c, d); return; }
  const ct = DEV.contents[d.id];
  if (!ct || Date.now() - ct.at > 15000) {
    if (!ct) c.innerHTML = `<div class="dev org-pad">${devHeadHtml(d)}<p class="muted">機械の中を読んでいます…</p></div>`;
    loadDevContents(d).then(() => { if (S.view === 'device' && S.arg === d.id) render(); });
    if (!ct) return;
  }
  // 機械に入っている曲（ライブラリの曲として出す。ライブラリから消えた曲は数だけ）
  let tracks = ct.tracks.map(x => S.byId.get(x.id)).filter(Boolean);
  const lost = ct.tracks.length - tracks.length;
  const f = DEV.filter;
  if (f && DEV.tab === 'songs') tracks = f.ids ? tracks.filter(t => f.ids.has(t.id)) : tracks.filter(t => GROUPERS[f.type](t) === f.value);
  const extra = (lost ? `<span class="muted">ライブラリにない曲 ${lost}曲</span>` : '')
    + (ct.others.length ? `<details class="dev-others"><summary>ほかのファイル ${ct.others.length}件（Kanade が入れていないもの。ここでは消しません）</summary><ul>${ct.others.slice(0, 300).map(x => `<li>${esc(x)}</li>`).join('')}</ul></details>` : '')
    + (f && DEV.tab === 'songs' ? `<span class="pl-chip">${esc(f.label)}<button data-devf="x" title="絞り込みを外す">✕</button></span>` : '');
  c.innerHTML = `<div class="detail${DEV.tab === 'songs' ? ' fill' : ''} dev-view"><div class="dev org-pad dev-top">${devHeadHtml(d)}${extra ? `<div class="dev-extra">${extra}</div>` : ''}</div></div>`;
  const box = c.firstElementChild;
  bindDevHead(box, d);
  box.querySelector('[data-devf]')?.addEventListener('click', () => { DEV.filter = null; render(); });
  const dvids = (ct.videos || []).map(x => S.videos.find(v => v.id === x.vid)).filter(Boolean);
  if (DEV.tab === 'mv') { showDevVideos(box, d, dvids, (ct.videos || []).length - dvids.length); $('#viewTitle').textContent = 'デバイス'; return; }
  if (DEV.tab === 'playlists') { showDevPlaylists(box, d, ct); $('#viewTitle').textContent = 'デバイス'; return; }
  if (!ct.tracks.length) {
    box.insertAdjacentHTML('beforeend', `<div class="empty-msg">Kanade が入れた曲はまだありません。<br>ミュージックから曲やアルバムを、左の「${esc(devName(d))}」へドラッグするか、右クリックの「デバイスへ送る」で送れます。<br>「転送設定」で入れるものを選んで「⟳ 同期」でも入れられます。</div>`);
    return;
  }
  if (DEV.tab === 'songs') renderList(box, sorted(tracks.filter(matches).sort(byAlbumOrder)), { numMode: 'track', emptyText: '当てはまる曲はありません。' });
  else if (DEV.tab === 'albums') { const g = document.createElement('div'); box.append(g); showGrid(g, tracks, 'artist', false); }
  else {
    const g = document.createElement('div'); box.append(g);
    showGroups(g, 'tartist', tracks, (type, value) => { DEV.filter = { type, value, label: `${GROUP_NAMES[type] || ''}：${groupLabel(type, value)}` }; DEV.tab = 'songs'; render(); });
  }
  $('#viewTitle').textContent = 'デバイス';   // 一覧の部品が見出しを変えるので戻す
}
// プレイリストごとに、この機械に何曲入っているか（押すとその曲の一覧。足りない曲を送る・同期で入れる）
function showDevPlaylists(box, d, ct) {
  const on = new Set(ct.tracks.map(x => x.id));
  const m3u = new Set((ct.m3u || []).map(x => x.toLowerCase()));
  const sel = d.conf.select || {};
  const pls = S.pls.filter(p => !PL_HIDE.has(p.id));
  if (!pls.length) { box.insertAdjacentHTML('beforeend', '<div class="empty-msg">プレイリストがありません。</div>'); return; }
  const rows = pls.map(p => {
    const ids = plIds(p).filter(id => S.byId.has(id) && !S.byId.get(id).isVideo);
    const have = ids.filter(id => on.has(id)).length;
    const fname = (p.name || '').toLowerCase();
    const hasM3u = [...m3u].some(x => x === fname + '.m3u8' || x === fname + '.m3u');
    const synced = sel.all || (sel.playlists || []).includes(p.id);
    return `<div class="dev-pl" data-pl="${p.id}">
      <button class="dev-pl-name" data-open="${p.id}" title="この機械に入っている曲を見る"><b>${esc(p.name)}</b>${p.rule ? '<span class="muted">（自動）</span>' : ''}</button>
      <span class="dev-pl-n ${!ids.length ? '' : have === ids.length ? 'full' : have ? 'part' : ''}">${have} / ${ids.length}曲</span>
      <span class="muted">${hasM3u ? 'M3U あり' : ''}</span>
      <button class="ghost" data-send="${p.id}" ${have === ids.length ? 'disabled' : ''} title="この機械にまだない曲だけ送る（足すだけ）">足りない曲を送る</button>
      <label class="check" title="「⟳ 同期」で、このプレイリストの曲をそろえる（転送設定のプレイリストと同じ）"><input type="checkbox" data-sync="${p.id}" ${synced ? 'checked' : ''} ${sel.all ? 'disabled' : ''}> 同期で入れる</label>
    </div>`;
  }).join('');
  box.insertAdjacentHTML('beforeend', `<div class="dev-pls org-pad">${rows}</div>`);
  const el = box.querySelector('.dev-pls');
  el.onclick = e => {
    const o = e.target.closest('[data-open]');
    if (o) { const p = S.pls.find(x => x.id === +o.dataset.open); DEV.filter = { ids: new Set(plIds(p)), label: `プレイリスト：${p.name}` }; DEV.tab = 'songs'; render(); return; }
    const sn = e.target.closest('[data-send]');
    if (sn) { const p = S.pls.find(x => x.id === +sn.dataset.send); devSend(d, plIds(p).filter(id => !on.has(id))); }
  };
  el.onchange = e => {
    const sy = e.target.dataset.sync; if (!sy) return;
    const id = +sy;
    sel.playlists = (sel.playlists || []).filter(x => x !== id);
    if (e.target.checked) sel.playlists.push(id);
    d.conf.select = sel; devSave(d);
    toast(e.target.checked ? '「⟳ 同期」で、このプレイリストの曲も入れます' : '同期で入れるものから外しました（次の「⟳ 同期」で、Kanade が入れたほかで要らない曲は消えます）');
  };
}
// 機械に入っている MV（押すと再生、右クリックで「この機械から消す」）
function showDevVideos(box, d, list, lost) {
  if (!list.length) {
    box.insertAdjacentHTML('beforeend', `<div class="empty-msg">Kanade が入れた MV はまだありません。<br>MV の画面で右クリックの「デバイスへ送る」か、「転送設定」の「ミュージックビデオ」で入れられます。${lost ? `<br><span class="muted">ライブラリにない MV ${lost}本</span>` : ''}</div>`);
    return;
  }
  box.insertAdjacentHTML('beforeend', `${lost ? `<p class="muted org-pad">ライブラリにない MV ${lost}本</p>` : ''}<div class="vgrid">${list.map((v, i) => `<div class="vcard" data-v="${v.id}" data-i="${i}" title="${esc(v.path)}">
    <div class="vthumb">${v.tags?.has_cover ? `<img src="/video-cover/${v.id}?m=${v.mtime}" alt="">` : `<video muted preload="metadata" src="/video/${v.id}#t=20"></video>`}<span class="vplay">▶</span></div>
    <div class="vmeta"><div class="name">${esc(vLabel(v))}</div><div class="sub">${esc(vArtist(v) || '')}<span class="vsize">${fmtSize(v.size)}</span></div></div></div>`).join('')}</div>`);
  const g = box.querySelector('.vgrid');
  g.onclick = e => { const c = e.target.closest('.vcard'); if (c) playQueue(list.map(v => 'v:' + v.id), +c.dataset.i); };
  g.oncontextmenu = e => {
    const c = e.target.closest('.vcard'); if (!c) return;
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [{ label: '再生', fn: () => openVideo(c.dataset.v) }, { label: 'この機械から消す', fn: () => devRemove(['v:' + c.dataset.v]) }]);
  };
}
// 「⟳ 同期」：転送設定で選んだものに、機械をそろえる（確かめてから）
async function devSync(d) {
  const cf = d.conf;
  const ids = devIds(cf);
  if (!ids.length && !(cf.select?.all)) { toast('「転送設定」で、入れるものを選んでください'); DEV.tab = 'settings'; render(); return; }
  const body = { conf: cf, ids, vids: devVids(cf, ids), playlists: cf.playlists_m3u ? devPlaylists(cf) : [] };
  try {
    const p = await api(`/api/devices/${d.id}/plan`, body);
    if (!(p.copy_count || p.video_count || p.delete.length || p.m3u.length)) { toast('もうそろっています（足すものも消すものもありません）'); return; }
    if (p.bytes > p.free) { toast(`空きが足りません（要る ${fmtSize(p.bytes)}・空き ${fmtSize(p.free)}）`, true); return; }
    if (!(await ask(`${devName(d)}を同期します。\n足す ${p.copy_count}曲${p.video_count ? `・MV ${p.video_count}本` : ''}（約 ${fmtSize(p.bytes)}）・もう入っている ${p.same}曲・消す ${p.delete.length}曲（Kanade が入れた曲だけ）${p.busy ? '\n（いまほかのコピーが動いているので、順番待ちに入れて、終わったら続けて送ります）' : ''}`, '同期する'))) return;
    devStarted(d, await api(`/api/devices/${d.id}/run`, body));
  } catch (e) { toast(e.message, true); }
}
// 曲を機械へ送る（足すだけ。ドラッグ・右クリックから）
const splitVids = ids => ({ ids: ids.filter(id => S.byId.has(id) && !S.byId.get(id).isVideo),
  vids: ids.filter(id => typeof id === 'string' && id.startsWith('v:')).map(id => id.slice(2)) });
const countText = (n, v) => [n ? `${n}曲` : '', v ? `MV ${v}本` : ''].filter(Boolean).join('と');
async function devSend(d, all) {
  const { ids, vids } = splitVids(all);
  if (!d || !(ids.length || vids.length)) return;
  if (!(await ask(`${countText(ids.length, vids.length)}を「${devName(d)}」へ送りますか？（形式・名前の付け方は、この機械の転送設定のとおり。MV はそのまま。もう入っているものは飛ばします）`, '送る'))) return;
  try { devStarted(d, await api(`/api/devices/${d.id}/run`, { ids, vids, only_add: true })); }
  catch (er) { toast(er.message, true); }
}
// この機械から消す（Kanade が入れた曲だけ。機械の画面の右クリック）
async function devRemove(all) {
  const d = DEV.list.find(x => x.id === S.arg);
  const { ids, vids } = splitVids(all);
  if (!d || !(ids.length || vids.length)) return;
  if (!(await ask(`${countText(ids.length, vids.length)}を「${devName(d)}」から消しますか？（ライブラリのファイルはそのまま）`, '消す'))) return;
  try {
    const r = await api(`/api/devices/${d.id}/remove`, { ids, vids });
    toast(`${r.removed}件を消しました` + (r.errors.length ? '\n' + r.errors.slice(0, 3).join('\n') : ''), !!r.errors.length);
    await loadDevContents(d, true); await pollDevices(); await refreshOnDev(); render();
  } catch (e) { toast(e.message, true); }
}
// 入れるものを曲の一覧に（自動のプレイリストも、今の中身で）
function devIds(c) {
  const sel = c.select || {};
  const songs = S.allTracks.filter(t => !t.isVideo);
  if (sel.all) return songs.map(t => t.id);
  const out = new Set();
  for (const pid of sel.playlists || []) { const p = S.pls.find(x => x.id === pid); if (p) plIds(p).forEach(id => out.add(id)); }
  const ar = new Set(sel.artists || []), al = new Set(sel.albums || []);
  if (ar.size || al.size) for (const t of songs) if (ar.has(aArtist(t)) || al.has(albumKey(t))) out.add(t.id);
  return [...out].filter(id => S.byId.has(id));
}
// 入れる MV：none（入れない）／linked（入れる曲の MV）／all（全部）
function devVids(c, ids) {
  if (c.mv === 'all') return S.videos.map(v => v.id);
  if (c.mv === 'linked') { const on = new Set(ids); return S.videos.filter(v => v.track_id && on.has(v.track_id)).map(v => v.id); }
  return [];
}
const devPlaylists = c => (c.select?.all ? S.pls : S.pls.filter(p => (c.select?.playlists || []).includes(p.id))).map(p => ({ name: p.name, ids: plIds(p) }));
let devSaveT;
function devSave(d) {
  clearTimeout(devSaveT);
  devSaveT = setTimeout(() => api(`/api/devices/${d.id}/conf`, { conf: d.conf }).catch(e => toast(e.message, true)), 400);
}
function showDeviceSettings(c, d) {
  const cf = d.conf, sel = cf.select;
  const ids = devIds(cf);
  const vids = devVids(cf, ids);
  const bytes = ids.reduce((n, id) => n + (S.byId.get(id)?.size || 0), 0);
  const vbytes = vids.reduce((n, id) => n + (S.videos.find(v => v.id === id)?.size || 0), 0);
  const songs = S.allTracks.filter(t => !t.isVideo);
  // チェックの一覧（多いときは絞り込みと、はじめの 300 件）
  const pick = (kind, label, items) => {
    const q = normStr(DEV.q[kind]);
    const on = new Set(sel[kind]);
    const hit = items.filter(it => !q || normStr(it.label).includes(q));
    hit.sort((a, b) => (on.has(b.key) - on.has(a.key)) || collator.compare(a.label, b.label));
    return `<details class="dev-pick" ${on.size || DEV.open === kind ? 'open' : ''} data-kind="${kind}"><summary>${label}<span class="muted">（${on.size ? `${on.size}件 選んでいる` : '選んでいない'}）</span></summary>
      <input class="dev-q" data-q="${kind}" placeholder="絞り込む" value="${esc(DEV.q[kind])}">
      <div class="dev-list">${hit.slice(0, 300).map(it => `<label class="check"><input type="checkbox" data-pk="${kind}" data-key="${encodeURIComponent(String(it.key))}" ${on.has(it.key) ? 'checked' : ''}> ${esc(it.label)} <span class="muted">${it.sub || ''}</span></label>`).join('')}
        ${hit.length > 300 ? `<p class="muted">ほか ${hit.length - 300}件（絞り込んでください）</p>` : ''}</div></details>`;
  };
  const arts = new Map(), albs = new Map();
  for (const t of songs) {
    const a = aArtist(t); if (a) arts.set(a, (arts.get(a) || 0) + 1);
    if (t.album) { const k = albumKey(t); const e = albs.get(k) || { key: k, label: `${t.album} — ${aArtist(t)}`, n: 0 }; e.n++; albs.set(k, e); }
  }
  c.innerHTML = `<div class="dev org-pad">
    ${devHeadHtml(d)}
    <h3>入れるもの</h3>
    <div class="seg dev-mode"><button data-all="1" class="${sel.all ? 'on' : ''}">ライブラリ全部</button><button data-all="0" class="${sel.all ? '' : 'on'}">選ぶ</button></div>
    ${sel.all ? `<p class="muted">ライブラリの曲を全部入れます（${songs.length}曲）。プレイリストも全部 M3U で書きます。</p>` : `
      ${pick('playlists', 'プレイリスト', S.pls.map(p => ({ key: p.id, label: p.name, sub: `${plIds(p).length}曲${p.rule ? '・自動' : ''}` })))}
      ${pick('artists', 'アーティスト', [...arts].map(([n, k]) => ({ key: n, label: n, sub: `${k}曲` })))}
      ${pick('albums', 'アルバム', [...albs.values()].map(e => ({ key: e.key, label: e.label, sub: `${e.n}曲` })))}`}
    <div class="dev-form"><label>ミュージックビデオ<select id="devMv">${[['none', '入れない'], ['linked', '入れる曲の MV だけ'], ['all', '全部の MV']].map(([k, l]) => `<option value="${k}" ${k === (cf.mv || 'none') ? 'selected' : ''}>${l}</option>`).join('')}</select><small class="muted">形式は変えずにそのまま。入れ先の中の「MV」フォルダに入れます</small></label></div>
    <p class="dev-sum">入れる曲：<b>${ids.length}曲</b>（元の大きさで ${fmtSize(bytes)}）${vids.length ? `・MV：<b>${vids.length}本</b>（${fmtSize(vbytes)}）` : ''}</p>
    <h3>送り方</h3>
    <div class="dev-form">
      <label>入れ先のフォルダ<input id="devDest" value="${esc(cf.dest)}" placeholder="Music"><small class="muted">${esc(d.root)}${esc(cf.dest)}</small></label>
      <label>形式<select id="devFmt">${DEV_FMTS.map(([k, l]) => `<option value="${k}" ${k === cf.fmt ? 'selected' : ''}>${l}</option>`).join('')}</select><small class="muted">M4A は変えずにそのまま送ります</small></label>
      <label>フォルダと名前<select id="devPreset">${Object.keys(DEV.presets).map(k => `<option value="${k}" ${k === cf.preset ? 'selected' : ''}>${PRESET_LABELS[k] || DEV.presets[k]}</option>`).join('')}</select></label>
    </div>
    <label class="check"><input type="checkbox" id="devSync" ${cf.sync_delete ? 'checked' : ''}> 入れるものから外した曲は、機械からも消す（Kanade が入れたファイルだけ。もともと入っていた曲には触りません）</label>
    <label class="check"><input type="checkbox" id="devM3u" ${cf.playlists_m3u ? 'checked' : ''}> プレイリストを M3U（.m3u8）でも書く（ウォークマン・車などでプレイリストとして流せます）</label>
    <div class="row"><button id="devCheck" class="primary">確かめる</button></div>
    <div id="devPlan"></div>
  </div>`;
  const set = (k, v) => { cf[k] = v; devSave(d); DEV.plan = null; };
  c.querySelector('.dev-mode').onclick = e => { const b = e.target.closest('[data-all]'); if (b) { sel.all = b.dataset.all === '1'; set('select', sel); render(); } };
  c.querySelectorAll('.dev-q').forEach(inp => inp.oninput = e => {
    DEV.q[e.target.dataset.q] = e.target.value; DEV.open = e.target.dataset.q;
    const p = e.target.selectionStart; render(); const x = $(`.dev-q[data-q="${DEV.open}"]`); x?.focus(); x?.setSelectionRange(p, p);
  });
  c.querySelectorAll('.dev-pick').forEach(dt => dt.ontoggle = () => { if (dt.open) DEV.open = dt.dataset.kind; });
  c.querySelector('.dev').onchange = e => {
    const pk = e.target.dataset.pk;
    if (pk) {
      const raw = decodeURIComponent(e.target.dataset.key);   // アルバムの見分けには見えない文字（\0）が入るので、符号にして書いてある
      const key = pk === 'playlists' ? +raw : raw;
      const arr = sel[pk] = (sel[pk] || []).filter(x => x !== key);
      if (e.target.checked) arr.push(key);
      DEV.open = pk; set('select', sel); render(); return;
    }
    if (e.target.id === 'devFmt') set('fmt', e.target.value);
    if (e.target.id === 'devPreset') set('preset', e.target.value);
    if (e.target.id === 'devSync') set('sync_delete', e.target.checked);
    if (e.target.id === 'devM3u') set('playlists_m3u', e.target.checked);
    if (e.target.id === 'devMv') { set('mv', e.target.value); render(); }
  };
  $('#devDest').oninput = e => set('dest', e.target.value.trim());
  bindDevHead(c, d);
  $('#devCheck').onclick = async () => {
    const box = $('#devPlan');
    box.innerHTML = '<p class="muted">調べています…</p>';
    try {
      const sids = devIds(cf);
      const body = { conf: cf, ids: sids, vids: devVids(cf, sids), playlists: cf.playlists_m3u ? devPlaylists(cf) : [] };
      const p = await api(`/api/devices/${d.id}/plan`, body);
      const short = p.bytes > p.free;
      box.innerHTML = `<div class="dev-plan">
        <div class="dev-plan-n"><div><b>${p.copy_count}</b><span>曲を足す</span></div>${p.video_count ? `<div><b>${p.video_count}</b><span>本の MV を足す</span></div>` : ''}<div><b>${p.same}</b><span>曲はもう入っている</span></div><div><b>${p.delete.length}</b><span>曲を消す</span></div></div>
        <p>${p.convert_count ? `そのうち ${p.convert_count}曲は形式を変えて送ります。` : ''}足す大きさ 約 ${fmtSize(p.bytes)}（空き ${fmtSize(p.free)}）${short ? ' <b class="err-text">空きが足りません</b>' : ''}</p>
        ${p.m3u.length ? `<p class="muted">プレイリスト：${p.m3u.map(esc).join('・')}</p>` : ''}
        ${p.delete.length ? `<details><summary>消すもの（${p.delete.length}曲）</summary><ul class="dev-del">${p.delete.slice(0, 100).map(x => `<li>${esc(x)}</li>`).join('')}</ul></details>` : ''}
        ${p.copy_sample.length ? `<details><summary>足すもの（はじめの ${p.copy_sample.length}曲）</summary><ul class="dev-del">${p.copy_sample.map(x => `<li>${esc(x)}</li>`).join('')}</ul></details>` : ''}
        ${p.errors.length ? `<p class="err-text">${p.errors.slice(0, 5).map(esc).join('<br>')}</p>` : ''}
        <div class="row"><button id="devRun" class="primary" ${short || !(p.copy_count || p.video_count || p.delete.length || p.m3u.length) ? 'disabled' : ''}>転送する</button>
          ${!(p.copy_count || p.video_count || p.delete.length) ? '<span class="muted">足すものも消すものもありません</span>' : ''}</div></div>`;
      $('#devRun').onclick = async () => {
        if (p.delete.length && !(await ask(`${devName(d)}から ${p.delete.length}曲を消します（Kanade が前に入れた曲だけ）。よろしいですか？`, '転送する'))) return;
        try { const r = await api(`/api/devices/${d.id}/run`, body); box.innerHTML = `<p class="muted">${r.queued ? `順番待ちに入れました（${r.queued}番目）。ほかのコピーが終わったら続けて送ります。` : '転送しています。'}進み具合は左下に出ます。</p>`; devStarted(d, r); }
        catch (e) { toast(e.message, true); }
      };
    } catch (e) { box.innerHTML = `<p class="err-text">${esc(e.message)}</p>`; }
  };
}
pollDevices();

// ---------- 再生中の曲が入っているアルバム・アーティストなどに印 ----------
function paintPlaying() {
  const id = S.queue[S.qi];
  $$('.grid .card').forEach(c => {
    const a = S.gridAlbums[+c.dataset.i];
    c.classList.toggle('playing', !!(a && id != null && a.tracks.some(t => t.id === id)));
  });
  $$('.glist .gitem').forEach(b => {
    const g = S.groupItems[+b.dataset.i];
    b.classList.toggle('playing', !!(g && id != null && g.tracks.some(t => t.id === id)));
  });
}

// ---------- 長い曲名は横に流す ----------
// 入りきらないときだけ、ゆっくり左へ流して、端で少し止まってから戻る（同じ文字なら何もしない）
function setMarquee(el, text) {
  if (el.dataset.mq === text && el.firstElementChild) return;
  el.dataset.mq = text;
  el.innerHTML = `<span class="mq">${esc(text)}</span>`;
  fitMarquee(el);
}
function fitMarquee(el) {
  const span = el.firstElementChild;
  if (!span) return;
  span.classList.remove('run');
  el.title = '';
  requestAnimationFrame(() => {
    const over = span.scrollWidth - el.clientWidth;
    if (over <= 2) return;
    el.title = el.dataset.mq;
    span.style.setProperty('--mq-d', `-${over + 8}px`);
    span.style.setProperty('--mq-t', `${Math.max(6, (over + 8) / 30 + 4)}s`);   // 1 秒に 30px くらい＋端で止まる分
    span.classList.add('run');
  });
}
window.addEventListener('resize', () => { clearTimeout(S.mqT); S.mqT = setTimeout(() => ['#nowTitle', '#nowSub'].forEach(q => fitMarquee($(q))), 200); });

// ---------- スリープタイマー ----------

var SLEEP = { at: 0, afterTrack: false, timer: 0, tick: 0, fading: false };   // var：起動中に pushRemote から見られても大丈夫なように
function setSleep(min, afterTrack = false) {
  clearTimeout(SLEEP.timer); clearInterval(SLEEP.tick);
  Object.assign(SLEEP, { at: min ? Date.now() + min * 60000 : 0, afterTrack, fading: false });
  if (min) SLEEP.timer = setTimeout(sleepNow, min * 60000);
  if (min || afterTrack) SLEEP.tick = setInterval(updateSleepBtn, 15000);
  updateSleepBtn(); pushRemote();
  toast(min ? `${min}分後に止めます（⏾ から解除できます）` : afterTrack ? '今の曲が終わったら止めます（⏾ から解除できます）' : 'スリープタイマーを解除しました');
}
function updateSleepBtn() {
  const b = $('#btnSleep');
  const on = SLEEP.at || SLEEP.afterTrack;
  b.classList.toggle('on', !!on);
  $('#btnMore').classList.toggle('on', !!on);   // 「⋯」に隠れていても分かるように
  pushRemote(true);   // ミニプレイヤーにも
  b.title = SLEEP.at ? `スリープタイマー：あと ${Math.max(1, Math.ceil((SLEEP.at - Date.now()) / 60000))}分` : SLEEP.afterTrack ? 'スリープタイマー：今の曲が終わったら' : 'スリープタイマー';
}
// 10 秒かけて音を小さくしてから止める（音量のつまみは元に戻す）
function sleepNow() {
  clearInterval(SLEEP.tick);
  SLEEP.at = 0; SLEEP.afterTrack = false;
  updateSleepBtn();
  if (!isPlaying()) return;
  if (casting()) { doPause(); return; }
  SLEEP.fading = true;
  const v0 = audio.volume, t0 = Date.now();
  const step = () => {
    if (!SLEEP.fading) { audio.volume = v0; return; }
    const k = (Date.now() - t0) / 10000;
    if (k >= 1) { audio.pause(); audio.volume = v0; SLEEP.fading = false; toast('スリープタイマーで止めました'); return; }
    audio.volume = v0 * (1 - k);
    setTimeout(step, 100);
  };
  step();
}
function sleepMenuItems() {
  const left = SLEEP.at ? `（あと ${Math.max(1, Math.ceil((SLEEP.at - Date.now()) / 60000))}分）` : '';
  const on = SLEEP.at || SLEEP.afterTrack;
  return [
    // オンのときは、いちばん上に「解除」
    ...(on ? [{ label: `⏹ タイマーを解除${left || '（今の曲が終わったら）'}`, fn: () => setSleep(0) }, { sep: true }] : []),
    ...[15, 30, 45, 60, 90, 120].map(m => ({ label: `${m}分後に止める`, fn: () => setSleep(m) })),
    { label: '今の曲が終わったら止める', fn: () => setSleep(0, true) },
  ];
}
$('#btnSleep').onclick = e => {
  const r = e.currentTarget.getBoundingClientRect();
  showMenu(r.left - 120, r.top - 260, sleepMenuItems());
};
// 狭いウィンドウで隠れたボタンは「⋯」から
$('#btnMore').onclick = e => {
  const r = e.currentTarget.getBoundingClientRect();
  const hidden = id => getComputedStyle($(id)).display === 'none';
  const items = [];
  if (hidden('#btnMini')) items.push({ label: 'ミニプレイヤー（Ctrl+M）', fn: () => openMini() });
  if (hidden('#btnBig')) items.push({ label: '大きいジャケットで再生（F11）', fn: () => $('#btnBig').click() });
  if (hidden('#btnLyr')) items.push({ label: `${$('#btnLyr').classList.contains('on') ? '✓ ' : ''}歌詞をバーに出す`, fn: () => $('#btnLyr').click() });
  if (hidden('#btnSleep')) items.push({ label: `スリープタイマー${SLEEP.at || SLEEP.afterTrack ? '（オン）' : ''}`, sub: sleepMenuItems() });
  showMenu(r.left - 150, r.top - 36 * items.length - 16, items);
};
// 曲の終わり：「今の曲が終わったら」なら次へ進まずに止める（audio の ended から呼ぶ）
function sleepAfterTrack() {
  if (!SLEEP.afterTrack) return false;
  SLEEP.afterTrack = false; clearInterval(SLEEP.tick); updateSleepBtn();
  setPlayingUI(false);
  toast('スリープタイマーで止めました');
  return true;
}
// 手で再生を始めたら、音を小さくしている途中でもやめる
onAudio('play', () => { if (SLEEP.fading) SLEEP.fading = false; });

// ---------- ミュージックビデオ ----------

S.videos = []; S.videoByTrack = new Map(); S.videosByTrack = new Map();
async function loadVideos(fresh = false) {
  try {
    const r = await api('/api/videos' + (fresh ? '?fresh=1' : ''));
    S.videos = r.videos;
    for (const v of r.videos) S.byId.set('v:' + v.id, videoItem(v));   // キューに入れられるように
    // 曲 → MV（いくつかあれば、いちばんの MV を先に。あとは名前順）
    S.videosByTrack = new Map();
    for (const v of r.videos) if (v.track_id) (S.videosByTrack.get(v.track_id) || S.videosByTrack.set(v.track_id, []).get(v.track_id)).push(v);
    for (const l of S.videosByTrack.values()) l.sort((a, b) => (b.primary - a.primary) || collator.compare(vLabel(a), vLabel(b)));
    S.videoByTrack = new Map([...S.videosByTrack].map(([k, l]) => [k, l[0]]));
    renderMusicNav();   // 左のメニューの「ミュージックビデオ」（本数・あるかどうか）
    if (isMvView()) render();
    if (S.view === 'nowplaying') render();
  } catch { /* なくても困らない */ }
}
// ミュージックビデオをアーティストごとに（押すとそのアーティストのビデオだけ）
function showVArtists(c) {
  $('#viewTitle').textContent = 'ミュージックビデオ';
  const m = new Map();
  for (const v of S.videos) {
    const a = vArtist(v) || '';
    if (S.search && !normStr(a).includes(normStr(S.search))) continue;
    (m.get(a) || m.set(a, []).get(a)).push(v);
  }
  const rows = [...m].sort((x, y) => (!x[0]) - (!y[0]) || collator.compare(x[0], y[0]));
  if (!rows.length) { c.innerHTML = `<div class="empty-msg">${S.videos.length ? '見つかりませんでした。' : 'ミュージックビデオがありません。'}</div>`; return; }
  c.innerHTML = `<div class="vgrid">${rows.map(([a, vs], i) => {
    const v = vs.find(x => x.tags?.has_cover) || vs[0];
    const thumb = v.tags?.has_cover ? `<img src="/video-cover/${v.id}?m=${v.mtime}" alt="">` : `<video muted preload="none" data-src="/video/${v.id}#t=20"></video>`;
    return `<div class="vcard" data-va="${i}" title="${esc(a || 'アーティストなし')}のビデオを見る">
      <div class="vthumb">${thumb}<span class="vplay" data-vaplay title="このアーティストのビデオを流す">▶</span></div>
      <div class="vmeta"><div class="name">${esc(a || 'アーティストなし')}</div><div class="sub">${vs.length}本</div></div></div>`;
  }).join('')}</div>`;
  const grid = c.firstElementChild;
  const io = new IntersectionObserver(es => es.forEach(e => {
    if (e.isIntersecting) { const vd = e.target; if (!vd.src) { vd.preload = 'metadata'; vd.src = vd.dataset.src; } io.unobserve(vd); }
  }), { root: c });
  grid.querySelectorAll('video[data-src]').forEach(v => io.observe(v));
  grid.onclick = e => {
    const card = e.target.closest('.vcard');
    if (!card) return;
    const [a, vs] = rows[+card.dataset.va];
    if (e.target.closest('[data-vaplay]')) { playQueue(vs.slice().sort(VSORT_FN.name).map(x => 'v:' + x.id), 0); return; }
    navigate('videos', { artist: a });
  };
}
// MV のアーティスト：タグ → 結び付いた曲
function vArtist(v) { const t = S.byId.get(v.track_id); return v.tags?.artist || (t ? tArtist(t) : ''); }
function vSection(v, by) {
  const t = S.byId.get(v.track_id);
  if (by === 'artist') return vArtist(v) || 'アーティスト不明';
  if (by === 'song') return t ? initialOf(tTitle(t)) : '曲と結び付いていない';
  if (by === 'added') { const d = new Date(v.mtime * 1000); return `${d.getFullYear()}年${d.getMonth() + 1}月`; }
  return initialOf(vLabel(v));
}
const VSORT_FN = {
  name: (a, b) => collator.compare(vLabel(a), vLabel(b)),
  artist: (a, b) => (!vArtist(a) - !vArtist(b)) || collator.compare(vArtist(a), vArtist(b)) || collator.compare(vLabel(a), vLabel(b)),
  song: (a, b) => { const ta = S.byId.get(a.track_id), tb = S.byId.get(b.track_id);
    return (!ta - !tb) || (ta && tb ? collator.compare(tTitle(ta), tTitle(tb)) : 0) || collator.compare(vLabel(a), vLabel(b)); },
  added: (a, b) => b.mtime - a.mtime,
  size: (a, b) => b.size - a.size,
};
function showVideos(c) {
  const only = S.arg && typeof S.arg === 'object' && 'artist' in S.arg ? S.arg.artist : null;   // アーティストから開いたとき
  $('#viewTitle').textContent = only == null ? 'ミュージックビデオ' : only || 'アーティストなし';
  let list = (only == null ? S.videos : S.videos.filter(v => vArtist(v) === only)).filter(v => !S.search || normStr(v.name + ' ' + vLabel(v) + ' ' + vArtist(v) + ' ' + (S.byId.get(v.track_id) ? tTitle(S.byId.get(v.track_id)) : '')).includes(normStr(S.search)));
  if (VSORT.show === 'linked') list = list.filter(v => S.byId.get(v.track_id));
  if (VSORT.show === 'unlinked') list = list.filter(v => !S.byId.get(v.track_id));
  list.sort(VSORT_FN[VSORT.by] || VSORT_FN.name);
  if (VSORT.rev) list.reverse();
  S.vlist = list;
  const chip = only == null ? '' : `<div class="alb-pf mv-only-chip"><span class="pl-chip">${esc(only || 'アーティストなし')}のビデオ（${list.length}本）<button data-mvall title="ミュージックビデオを全部出す">✕ すべてのビデオ</button></span></div>`;
  if (!list.length) { c.innerHTML = `<div class="empty-msg">${S.videos.length ? (VSORT.show !== 'all' ? `「${VSHOW_LABEL[VSORT.show]}」で見つかりませんでした（下の「${VSORT_LABEL[VSORT.by]} ▾」で切り替え）。` : '見つかりませんでした。') : '読み込むフォルダの中に動画（MP4・WebM など）がありません。<br><span class="muted">曲と同じフォルダに「曲と同じ名前.mp4」で置くと、その曲の MV になります。</span>'}</div>`; return; }
  const cand = v => (v.candidates || []).map(x => S.byId.get(x.track_id)).filter(Boolean);
  // 区切りは数が多いときだけ（少ないと見出しばかりになる）
  const seps = VSORT.sep && sepUseful(VSORT.by) && list.length >= 12;
  let lastSec = null;
  const playing = S.queue[S.qi];
  const asList = mvView() === 'list';
  const mc = asList ? mvCols() : [];
  const mhc = (k, l, num) => { const can = !!VSORT_LABEL[k], on = can && VSORT.by === k;
    return `<span data-vsort="${k}" class="${can ? 'can' : ''}${on ? ' on' : ''}${num ? ' num' : ''}">${l}${on ? (VSORT.rev ? ' ▼' : ' ▲') : ''}</span>`; };
  const mhead = asList ? `<div class="vlist-head">${mhc('thumb', '')}${mhc('name', '名前')}${MV_OPT.filter(o => mc.includes(o[0])).map(([k, l, , num]) => mhc(k === 'song' ? 'song' : k, l, num)).join('')}<button class="ghost cols-btn" data-cols title="出す列を選ぶ（見出しの右クリックでも）">⋯</button></div>` : '';
  c.innerHTML = `${chip}<div class="vgrid${asList ? ' as-list' : ''}"${asList ? ` style="--vcols:${colTemplate(['72px', 'minmax(180px, 3fr)'], MV_OPT, mc)}"` : ''}>${mhead}${list.map((v, i) => {
    const t = S.byId.get(v.track_id);
    let head = '';
    if (seps) { const s = vSection(v, VSORT.by); if (s !== lastSec) { lastSec = s; head = `<div class="gsep">${esc(s)}</div>`; } }
    const thumb = v.tags?.has_cover ? `<img src="/video-cover/${v.id}?m=${v.mtime}" alt="">` : `<video muted preload="none" data-src="/video/${v.id}#t=20"></video>`;
    const isNow = t && t.id === playing;
    return `${head}<div class="vcard${isNow ? ' vplaying' : ''}" data-v="${v.id}" data-i="${i}" title="${esc(v.path)}">
      <div class="vthumb">${thumb}<span class="vplay">▶</span>${devTrackMarks({ id: 'v:' + v.id }) ? `<span class="vdev">${devTrackMarks({ id: 'v:' + v.id })}</span>` : ''}
        ${isNow ? '<span class="vbadge">再生中の曲</span>' : ''}
        ${t ? `<button class="vsong" data-song="${t.id}" title="この曲を曲の一覧で表示"><img src="/thumb/${t.id}" alt="" loading="lazy"><span>${esc(tTitle(t))}</span></button>` : ''}
      </div>
      <div class="vmeta"><div class="name">${esc(vLabel(v))}</div>
        <div class="sub">${esc(vArtist(v) || basename(v.folder))}<span class="vsize">${fmtSize(v.size)}</span></div></div>
      ${asList ? `<div class="vm">${MV_OPT.filter(o => mc.includes(o[0])).map(([k, , , num]) => `<span class="${num ? 'num' : ''}">${mvCell(k, v)}</span>`).join('')}</div>` : ''}
    </div>`;
  }).join('')}</div>`;  const grid = c.querySelector('.vgrid');
  c.querySelector('[data-mvall]')?.addEventListener('click', () => navigate('videos'));
  // 一覧：見出しで並べ替え・右クリック／⋯で列を選ぶ・結び付いた曲の名前を押すと曲の一覧へ
  const vh = grid.querySelector('.vlist-head');
  vh?.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); listColsMenu(e.clientX, e.clientY, 'mp.mvCols', MV_OPT, MV_DEF); });
  vh?.querySelector('[data-cols]')?.addEventListener('click', e => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); listColsMenu(r.left - 120, r.bottom + 4, 'mp.mvCols', MV_OPT, MV_DEF); });
  vh?.addEventListener('click', e => {
    e.stopPropagation();
    const k = e.target.closest('[data-vsort].can')?.dataset.vsort;
    if (!k) return;
    if (VSORT.by === k) VSORT.rev = !VSORT.rev; else { VSORT.by = k; VSORT.rev = false; }
    localStorage.setItem('mp.vsort', JSON.stringify(VSORT));
    render();
  });
  // 見えたところだけ動画の頭を読む（サムネイル代わり）
  const io = new IntersectionObserver(es => es.forEach(e => {
    if (e.isIntersecting) { const vd = e.target; if (!vd.src) { vd.preload = 'metadata'; vd.src = vd.dataset.src; } io.unobserve(vd); }
  }), { root: c });
  grid.querySelectorAll('video[data-src]').forEach(v => io.observe(v));
  const setLink = async (v, track_id, msg) => {
    try { await api('/api/videos/link', { id: v.id, track_id }); toast(msg); await loadVideos(true); } catch (er) { toast(er.message, true); }
  };
  grid.onclick = e => {
    const card = e.target.closest('.vcard');
    if (!card) return;
    const song = e.target.closest('.vsong[data-song], .vm [data-song]');
    if (song) { e.preventDefault(); revealInSongs(+song.dataset.song); return; }
    playQueue(S.vlist.map(x => 'v:' + x.id), +card.dataset.i);
  };
  grid.oncontextmenu = e => {
    const card = e.target.closest('.vcard');
    if (!card) return;
    e.preventDefault();
    const v = S.videos.find(x => x.id === card.dataset.v);
    showMenu(e.clientX, e.clientY, [
      { label: '再生', fn: () => openVideo(v.id) },
      { label: '次に再生', fn: () => addToQueue(['v:' + v.id], true) },
      { label: 'キューに追加', fn: () => addToQueue(['v:' + v.id], false) },
      ...(S.byId.get(v.track_id) ? [{ label: '曲として再生', fn: () => playQueue([v.track_id], 0) },
        ...((S.videosByTrack.get(v.track_id) || []).length > 1 ? [{ label: v.primary ? '✓ この曲のいちばんの MV' : 'この曲のいちばんの MV にする', disabled: v.primary,
          fn: async () => { try { await api('/api/videos/primary', { track_id: v.track_id, id: v.id }); toast('いちばんの MV にしました'); await loadVideos(true); } catch (er) { toast(er.message, true); } } }] : []),
        { label: '曲の一覧で表示', fn: () => revealInSongs(v.track_id) },
        { label: 'アルバムを開く', fn: () => navigate('album', albumKey(S.byId.get(v.track_id))) }] : []),
      { sep: true },
      ...(cand(v).filter(x => x.id !== v.track_id).length ? [{ label: v.track_id ? 'ほかの曲と結び付ける' : '曲と結び付ける', sub: cand(v).filter(x => x.id !== v.track_id).map(x =>
        ({ label: `${tTitle(x)} — ${tArtist(x)}`, fn: () => setLink(v, x.id, `「${tTitle(x)}」の MV にしました`) })) }] : []),
      ...(v.track_id ? [{ label: '曲との結び付けを外す', fn: () => setLink(v, 0, '結び付けを外しました') }] : []),
      ...(v.manual ? [{ label: '結び付けを自動に戻す', fn: () => setLink(v, null, '自動に戻しました') }] : []),
      { sep: true },
      ...(DEV.list.length ? [{ label: 'デバイスへ送る', sub: DEV.list.map(d => ({ label: devName(d), fn: () => devSend(d, ['v:' + v.id]) })) }, { sep: true }] : []),
      { label: v.taggable ? 'タグを編集…' : 'タグを編集（この形式は書けません）', fn: () => editVideoTags(v), disabled: !v.taggable },
      { label: 'エクスプローラーで表示', fn: () => api(`/api/reveal-video/${v.id}`, {}).catch(er => toast(er.message, true)) },
    ]);
  };
}
// MV を曲と同じ形に（キュー・再生バー・Windows のメディア表示で使う）
function videoItem(v) {
  const t = S.byId.get(v.track_id);
  return { id: 'v:' + v.id, isVideo: true, vid: v.id, title: vLabel(v), artist: vArtist(v), album: 'ミュージックビデオ',
    duration: S.byId.get('v:' + v.id)?.duration || v.duration || 0, file: v.name, track_id: v.track_id || null,
    art: v.tags?.has_cover ? `/video-cover/${v.id}?m=${v.mtime}` : (t ? trackArt(t) : null) };
}
// MV を今すぐ再生（キューの今の位置のうしろに差し込む）
function openVideo(id) {
  const key = 'v:' + id;
  if (!S.byId.has(key)) return;
  if (S.qi < 0 || !S.queue.length) { S.queue = [key]; S.qi = 0; }
  else if (S.queue[S.qi] !== key) { S.queue.splice(S.qi + 1, 0, key); S.qi++; }
  playCurrent(true);
}
// キューの今のものが MV のとき
function playVideoItem(t, autoplay = true, startAt = 0) {
  const v = S.videos.find(x => x.id === t.vid);
  if (!v) { toast('この MV が見つかりません（場所が変わったかもしれません）', true); return; }
  if (casting()) toast('キャスト中ですが、MV はこのパソコンで流します');
  audio.pause(); audio.removeAttribute('src'); audio.load();
  S.counted = false;
  S.playSeq = (S.playSeq || 0) + 1;
  const tr = S.byId.get(v.track_id);
  $('#videoTitle').textContent = v.tags?.title || (tr ? tTitle(tr) : v.name);
  $('#videoSub').textContent = ' ' + (v.tags?.artist || (tr ? tArtist(tr) : basename(v.folder)));
  $('#videoSong').hidden = !tr;
  $('#videoSong').onclick = () => { S.queue.splice(S.qi + 1, 0, tr.id); S.qi++; playCurrent(true); };
  const el = $('#videoEl');
  if (el.getAttribute('src') !== `/video/${v.id}`) el.src = `/video/${v.id}`;
  setVolume();
  if (PB.sinkId && el.setSinkId) el.setSinkId(PB.sinkId).catch(() => {});
  if (startAt) el.addEventListener('loadedmetadata', () => { el.currentTime = startAt; }, { once: true });
  $('#videoView').hidden = false;
  setVideoMini(localStorage.getItem('mp.videoMini') === '1');   // 前に小さくして見ていたら小さいまま
  $('#videoPip').hidden = !(document.pictureInPictureEnabled && el.requestPictureInPicture);
  if (autoplay) el.play().catch(() => {});
  updateNow();
  drawRows();
  if (S.panel === 'queue') renderPanel();
  if (S.view === 'nowplaying') render();
  saveState();
}
// 曲に移ったとき・閉じたとき：動画を止めてしまう
function hideVideo() {
  const el = $('#videoEl');
  if (!el.getAttribute('src') && $('#videoView').hidden) return;
  el.pause(); el.removeAttribute('src'); el.load();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  $('#videoView').hidden = true;
}
// ✕：画面を閉じる（キューの今の MV は止まったまま。▶ でまた開く）
function closeVideo() {
  $('#videoEl').pause();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  $('#videoView').hidden = true;
}
// 小さくする：右下の小窓にして、ほかの操作をできるようにする（つまんで動かせる・角で大きさを変えられる）
function setVideoMini(on) {
  const vv = $('#videoView');
  vv.classList.toggle('mini', on);
  if (!on) { vv.style.left = vv.style.top = vv.style.width = vv.style.height = ''; }
  $('#videoMini').textContent = on ? '⤢ 大きくする' : '▭ 小さくする';
  $('#videoMini').title = on ? '大きくする' : '小さくして、ほかの操作をしながら見る';
  localStorage.setItem('mp.videoMini', on ? '1' : '0');
}
$('#videoMini').onclick = () => setVideoMini(!$('#videoView').classList.contains('mini'));
// 再生中の画面では、MV をジャケットの場所（#npVideoSlot）に重ねて出す。右のキュー・歌詞・基本情報が見えるように
// （video を別の場所へ移すと止まることがあるので、動かさずに位置と大きさだけ合わせる）
function dockVideo() {
  const vv = $('#videoView'), slot = $('#npVideoSlot');
  const on = !!slot && S.view === 'nowplaying' && !vv.hidden && !document.fullscreenElement;
  vv.classList.toggle('docked', on);
  if (!on) return;
  const r = slot.getBoundingClientRect();
  vv.style.setProperty('--dl', r.left + 'px'); vv.style.setProperty('--dt', r.top + 'px');
  vv.style.setProperty('--dw', r.width + 'px'); vv.style.setProperty('--dh', r.height + 'px');
}
window.addEventListener('resize', dockVideo);
document.addEventListener('fullscreenchange', () => setTimeout(dockVideo, 50));
$('#content').addEventListener('scroll', dockVideo, { passive: true });
new ResizeObserver(dockVideo).observe($('#content'));   // 右のパネル・左のメニューを出し入れしたとき
$('#videoPip').onclick = () => {
  const el = $('#videoEl');
  (document.pictureInPictureElement ? document.exitPictureInPicture() : el.requestPictureInPicture()).catch(e => toast('ピクチャーインピクチャーにできませんでした: ' + e.message, true));
};
// 小窓をつまんで動かす（上の帯をドラッグ）
$('#videoView .video-bar').addEventListener('mousedown', e => {
  const vv = $('#videoView');
  if (!vv.classList.contains('mini') || vv.classList.contains('docked') || e.target.closest('button')) return;
  e.preventDefault();
  const r = vv.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
  const move = ev => {
    vv.style.left = Math.max(0, Math.min(innerWidth - r.width, ev.clientX - dx)) + 'px';
    vv.style.top = Math.max(0, Math.min(innerHeight - r.height, ev.clientY - dy)) + 'px';
  };
  const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); };
  addEventListener('mousemove', move); addEventListener('mouseup', up);
});
// 曲を再生したら、流れている動画は一時停止（音が重ならないように）
onAudio('play', () => { const v = $('#videoEl'); if (!$('#videoView').hidden && !v.paused) v.pause(); });
// 動画の進み具合を、再生バーへ（曲と同じ）
(() => {
  const ve = $('#videoEl');
  ve.addEventListener('timeupdate', () => { if (onVideo()) onProgress(ve.currentTime, ve.duration || 0); });
  ve.addEventListener('durationchange', () => { if (!onVideo()) return; renderTimeDisplay(ve.currentTime || 0, ve.duration || 0); const it = curItem(); if (it && ve.duration) it.duration = ve.duration; });
  ve.addEventListener('play', () => { if (onVideo()) { setPlayingUI(true); $('#videoView').hidden = false; dockVideo(); } });
  ve.addEventListener('pause', () => { if (onVideo()) { setPlayingUI(false); saveState(); } });
  ve.addEventListener('ended', () => { if (onVideo() && !sleepAfterTrack()) next(true); });
})();
$('#videoClose').onclick = closeVideo;

// ミュージックビデオのタグ（MP4・M4V・MOV）。表示はタグがあればタグ、なければファイル名
function vLabel(v) { return v.tags?.title || v.name; }
// 曲の右クリック：MV が 1本ならそのまま、いくつかあれば選ぶ
function mvMenu(id) {
  const l = S.videosByTrack?.get(id) || [];
  if (!l.length) return [];
  if (l.length === 1) return [{ label: 'ミュージックビデオを見る', fn: () => openVideo(l[0].id) }];
  return [{ label: `ミュージックビデオを見る（${l.length}本）`, sub: l.map(v => ({ label: (v.primary ? '★ ' : '') + vLabel(v), fn: () => openVideo(v.id) })) }];
}
let VT = null;
function editVideoTags(v) {
  const t = S.byId.get(v.track_id) || S.byId.get(v.candidates?.[0]?.track_id);
  VT = { v, cover: undefined };
  const dlg = $('#vtagDlg');
  $('#vtagFile').textContent = v.path;
  $$('#vtagDlg [data-f]').forEach(i => { i.value = v.tags?.[i.dataset.f] || ''; });
  const showCover = src => { $('#vtagCover').innerHTML = src ? `<img src="${src}" alt="">` : '<span class="muted">ジャケットなし</span>'; };
  showCover(v.tags?.has_cover ? `/video-cover/${v.id}?m=${v.mtime}` : '');
  VT.showCover = showCover;
  // 曲のタグを写す（結び付いている曲か、いちばん似ている候補）
  $('#vtagFromRow').innerHTML = t ? `<button class="ghost small" id="vtagFrom">「${esc(tTitle(t))} — ${esc(tArtist(t))}」のタグを写す</button>` : '';
  if (t) $('#vtagFrom').onclick = async () => {
    const set = (k, val) => { const el = $(`#vtagDlg [data-f="${k}"]`); if (el && val) el.value = val; };
    set('title', t.title); set('artist', t.artist); set('album', t.album); set('albumartist', t.albumartist);
    set('year', t.year ? String(t.year).slice(0, 4) : ''); set('genre', t.genre);
    // ジャケット：曲の画像（埋め込み・フォルダの画像）を読んでそのまま入れる
    try {
      const r = await fetch(`/cover/${t.id}`);
      if (r.ok && /image\/(jpeg|png)/.test(r.headers.get('content-type') || '')) { const b = await r.blob(); VT.cover = { data: await readAsBase64(b) }; showCover(URL.createObjectURL(b)); }
    } catch { /* 画像なし */ }
  };
  dlg.showModal();
}
$('#vtagPick').onclick = () => $('#vtagFileInput').click();
$('#vtagFileInput').onchange = async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  VT.cover = { data: await readAsBase64(f) };
  VT.showCover(URL.createObjectURL(f));
};
$('#vtagNoCover').onclick = () => { VT.cover = 'remove'; VT.showCover(''); };
$('#vtagCancel').onclick = () => $('#vtagDlg').close();
$('#vtagSave').onclick = async () => {
  const fields = {};
  $$('#vtagDlg [data-f]').forEach(i => { fields[i.dataset.f] = i.value.trim(); });
  const btn = $('#vtagSave');
  btn.disabled = true;
  try {
    if (!$('#videoView').hidden) closeVideo();   // 開いたままだと書き込めない
    const r = await api(`/api/videos/${VT.v.id}/tags`, { fields, ...(VT.cover !== undefined ? { cover: VT.cover } : {}) });
    $('#vtagDlg').close();
    toast(r.moved ? `タグを保存して、ファイル名も付け直しました
${r.moved}` : 'タグを保存しました');
    await loadVideos(true);
  } catch (e) { toast(e.message, true); } finally { btn.disabled = false; }
};
$('#videoFull').onclick = () => { const el = $('#videoEl'); document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen().catch(() => {}); };
// 画面の部品の全画面（動画など）は、Kanade のウィンドウの中いっぱいになるだけ。ウィンドウも一緒に全画面にする
// （Esc などで戻ったら、ウィンドウも戻す。大きく表示の全画面のときはそのまま）
document.addEventListener('fullscreenchange', () => {
  if (!window.pywebview) return;   // ブラウザで開いているとき：ブラウザの全画面だけでよい
  const on = !!document.fullscreenElement;
  if (!on && S.bigFull) return;
  api('/api/window/fullscreen', { on }).catch(() => {});
});
$('#videoEl').addEventListener('error', () => {
  if ($('#videoView').hidden) return;
  toast('この動画は再生できませんでした（MKV などは、中の形式によっては再生できません）', true);
});
// Esc で閉じるのは大きいときだけ（小窓のときは、ほかの画面の Esc を邪魔しない）
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#videoView').hidden && !$('#videoView').classList.contains('mini') && !$('#videoView').classList.contains('docked') && !document.fullscreenElement) closeVideo(); });
loadVideos();

// ---------- CD の取り込み ----------

const CD = { drives: [], drive: '', disc_id: null, meta: null, candidates: [], pick: 0, looked: null, dest: '', verify: false, sel: null, busy: false, lookErr: '', defaults: {}, exists: new Set() };
let cdTimer = 0;
async function pollCd(force = false) {
  clearTimeout(cdTimer);
  let r;
  try { r = await api('/api/cd'); } catch { cdTimer = setTimeout(pollCd, 15000); return; }
  CD.drives = r.drives;
  CD.defaults = { dest: r.dest || '', format: r.format || 'flac', verify: !!r.verify, on_insert: r.on_insert || 'notify', eject_after: !!r.eject_after, skip_owned: r.skip_owned !== false, gnudb: !!r.gnudb };
  if (CD.dest === '' && !CD.touched) Object.assign(CD, { dest: CD.defaults.dest, format: CD.defaults.format, verify: CD.defaults.verify });
  CD.formats = r.formats || [['flac', 'FLAC']];
  $('#navCd').hidden = !r.drives.length;
  const d = r.drives.find(x => x.drive === CD.drive) || r.drives.find(x => x.disc) || r.drives[0];
  const changed = (d?.drive !== CD.drive) || (d?.disc_id || null) !== CD.disc_id;
  if (d) CD.drive = d.drive;
  CD.cur = d || null;
  $('#cdBadge').textContent = d?.disc ? '●' : '';
  if (changed) {
    CD.disc_id = d?.disc_id || null;
    CD.meta = null; CD.candidates = []; CD.pick = 0; CD.looked = null; CD.sel = null; CD.lookErr = ''; CD.selTouched = false; CD.exists = new Set();
    // CD を入れ替えたら、保存先・形式・2 回読むは既定値に戻す
    Object.assign(CD, { dest: CD.defaults.dest, format: CD.defaults.format, verify: CD.defaults.verify, touched: false });
    if (d?.disc) CD.meta = blankCdMeta(d);
    // CD を入れたとき（アプリを開いたときに入っていたものは除く）
    if (d?.disc && CD.polled) onCdInserted();
  }
  CD.polled = true;
  if (S.view === 'cd' && (changed || force)) render();
  // CD の画面を開いているときはこまめに、ほかは時々
  cdTimer = setTimeout(pollCd, S.view === 'cd' ? 3000 : 15000);
}
function blankCdMeta(d) {
  const audio = d.toc.tracks.filter(t => t.audio);
  return { album: d.label && !/^audio ?cd$/i.test(d.label) ? d.label : '', albumartist: '', year: '', genre: '', disc: 1, disctotal: 1,
    release_id: '', tracks: audio.map(t => ({ num: t.num, title: '', artist: '' })) };
}
function applyCandidate(i) {
  const c = CD.candidates[i];
  if (!c) return;
  CD.pick = i;
  const audio = CD.cur.toc.tracks.filter(t => t.audio);
  const byNum = new Map(c.tracks.map(t => [t.num, t]));
  CD.meta = { album: c.album, albumartist: c.albumartist, year: c.year, genre: c.genre || CD.meta?.genre || '', disc: c.disc, disctotal: c.disctotal,
    release_id: c.release_id, label: c.label, catalog: c.catalog, barcode: c.barcode, cover_url: c.cover_front ? c.cover_url : '', thumb: c.cover_front ? c.thumb : '',
    tracks: audio.map(t => ({ num: t.num, title: byNum.get(t.num)?.title || '', artist: byNum.get(t.num)?.artist || c.albumartist,
      mb_track: byNum.get(t.num)?.mb_track || '', mb_recording: byNum.get(t.num)?.mb_recording || '' })) };
}
// 名前で探す：見つかったら候補を入れ替える（曲数が CD と同じもの、曲の長さが近い順）
async function searchCd() {
  const q = ($('#cdQ')?.value || '').trim();
  if (!q) { toast('アルバム名やアーティストを入れてください', true); return; }
  if (CD.busy) return;
  CD.busy = true; CD.searching = true; CD.q = q; render();
  try {
    const r = await api('/api/cd/search', { drive: CD.drive, q });
    if (r.candidates.length) { CD.candidates = r.candidates; applyCandidate(0); CD.looked = CD.disc_id; if (!CD.selTouched) CD.sel = defaultCdSel(); }
    else toast(`「${q}」で、曲数が同じアルバムは見つかりませんでした`, true);
    if (r.errors?.length) console.warn(r.errors);
  } catch (e) { toast(e.message, true); }
  CD.busy = false; CD.searching = false;
  if (S.view === 'cd') render();
}
async function lookupCd() {
  if (!CD.cur?.disc || CD.busy) return;
  CD.busy = true; CD.lookErr = '';
  render();
  try {
    const r = await api('/api/cd/lookup', { drive: CD.drive });
    CD.candidates = r.candidates;
    CD.looked = CD.disc_id;
    if (r.candidates.length) applyCandidate(0);
  } catch (e) { CD.lookErr = e.message; }
  CD.busy = false;
  if (CD.cur?.disc && !CD.selTouched) CD.sel = defaultCdSel();
  if (S.view === 'cd') render();
  // 「CD を入れたら自動で取り込む」：曲名が見つかったときだけ（見つからなければ画面で入れてもらう）
  if (CD.autoRip && CD.candidates.length && CD.sel?.size && !jobBusy()) { CD.autoRip = false; startCdRip(); }
  else if (CD.autoRip) { CD.autoRip = false; if (!CD.candidates.length) toast('曲名が見つからなかったので、自動では取り込みませんでした。曲名を入れて「取り込む」を押してください', true); }
}

const CD_SRC = { id: 'MusicBrainz', toc: 'MusicBrainz（目次が近いもの）', gnudb: 'GnuDB', itunes: 'iTunes', musicbrainz: 'MusicBrainz', discogs: 'Discogs' };
function showCd(c) {
  $('#viewTitle').textContent = 'CD の取り込み';
  clearTimeout(cdTimer); cdTimer = setTimeout(pollCd, 3000);   // 開いているあいだは、CD の出し入れをこまめに見る
  const d = CD.cur;
  if (!CD.drives.length) { c.innerHTML = '<div class="empty-msg">CD ドライブが見つかりません。</div>'; return; }
  const driveSel = CD.drives.length > 1
    ? `<select id="cdDrive">${CD.drives.map(x => `<option value="${x.drive}"${x.drive === CD.drive ? ' selected' : ''}>${x.drive}${x.disc ? '（CD あり）' : ''}</option>`).join('')}</select>` : `<b>${esc(CD.drive)}</b>`;
  if (!d?.disc) {
    c.innerHTML = `<div class="cd-view"><div class="row">ドライブ ${driveSel}<span class="sp" style="flex:1"></span><button id="cdEject" class="ghost">取り出す・入れる</button></div>
      <div class="empty-msg">音楽 CD を入れてください。<br><span class="muted">入れると自動で読み込みます。</span>${d?.error ? `<br><span class="muted">${esc(d.error)}</span>` : ''}</div></div>`;
    bindCd(c);
    return;
  }
  // 初めて開いたら MusicBrainz で調べる（ディスク ID を送る）
  if (CD.looked !== CD.disc_id && !CD.busy) setTimeout(lookupCd);
  const audio = d.toc.tracks.filter(t => t.audio);
  const m = CD.meta;
  if (!CD.sel) CD.sel = defaultCdSel();
  const owned = cdOwned();
  const job = S.cdJob;
  const total = sum(audio, t => t.seconds);
  const cand = CD.candidates.length >= 1
    ? `<select id="cdCand">${CD.candidates.map((x, i) => `<option value="${i}"${i === CD.pick ? ' selected' : ''}>[${CD_SRC[x.by] || x.by}] ${esc(x.album)} / ${esc(x.albumartist)}${x.year ? `（${x.year}${x.country ? '・' + x.country : ''}）` : ''}${x.catalog ? ' ' + esc(x.catalog) : ''}</option>`).join('')}</select>` : '';
  const src = CD.candidates[CD.pick] ? (CD_SRC[CD.candidates[CD.pick].by] || '') : '';
  const status = CD.busy ? `<span class="muted">${CD.searching ? '名前で探しています…' : 'CD の情報を調べています…'}</span>`
    : CD.lookErr ? `<span class="err-text">${esc(CD.lookErr)}</span>`
    : CD.looked === CD.disc_id ? (CD.candidates.length ? `<span class="muted">${CD.candidates.length}件 見つかりました（今は ${src}${['toc', 'itunes', 'musicbrainz', 'gnudb', 'discogs'].includes(CD.candidates[CD.pick]?.by) ? '。確かめてください' : ''}）</span>` : `<span class="muted">見つかりませんでした。下の「名前で探す」か、曲名を入れてください。${CD.defaults?.gnudb ? '' : '（設定で GnuDB をオンにすると、見つかることがあります）'}</span>`) : '';
  c.innerHTML = `<div class="cd-view">
    <div class="row">ドライブ ${driveSel}<span class="muted">${audio.length}曲 · ${fmt(total)}${d.toc.tracks.length > audio.length ? ' · データトラックあり' : ''}</span>
      <span class="sp" style="flex:1"></span><button id="cdEject" class="ghost" title="CD を取り出す">⏏ 取り出す</button></div>
    <div class="cd-lookup">
      <div class="cd-lk-head"><b>曲名を調べる</b>${status}</div>
      ${cand ? `<div class="row cd-lk-cand"><span class="muted">候補</span>${cand}</div>` : ''}
      <div class="cd-lk-ways">
        <div class="cd-lk-way">
          <button id="cdLookup"${CD.busy ? ' disabled' : ''}>CD の目次で調べ直す</button>
          <small class="muted">MusicBrainz${CD.defaults?.gnudb ? '・GnuDB' : ''}（入れた CD そのものを探す）</small>
        </div>
        <div class="cd-lk-or muted">または</div>
        <div class="cd-lk-way grow">
          <div class="cd-lk-q"><input id="cdQ" placeholder="アルバム名・アーティスト" value="${esc(CD.q ?? [CD.meta?.album, CD.meta?.albumartist].filter(Boolean).join(' '))}"><button id="cdSearch"${CD.busy ? ' disabled' : ''}>名前で探す</button></div>
          <small class="muted">iTunes・MusicBrainz から、曲数が同じアルバムを探す</small>
        </div>
      </div>
    </div>
    ${owned.album.length ? `<div class="cd-owned">このアルバムは<b>もうライブラリにあります</b>（${owned.album.length}曲${owned.formats ? '・' + esc(owned.formats) : ''}）。ある曲には「ライブラリにあり」と出します。<button class="ghost small" id="cdOpenAlbum">アルバムを開く</button></div>` : ''}
    <div class="cd-head">
      <div class="cd-art">${m.thumb ? `<img src="${esc(m.thumb)}" alt="" referrerpolicy="no-referrer">` : '♪'}</div>
      <div class="cd-fields">
        <label class="field">アルバム<input data-m="album" value="${esc(m.album)}"></label>
        <label class="field">アルバムアーティスト<input data-m="albumartist" value="${esc(m.albumartist)}"></label>
        <div class="row" style="margin:0">
          <label class="field" style="width:90px">年<input data-m="year" value="${esc(m.year)}"></label>
          <label class="field" style="flex:1">ジャンル<input data-m="genre" value="${esc(m.genre)}"></label>
          <label class="field" style="width:110px">ディスク<span class="row" style="margin:0;gap:4px"><input data-m="disc" type="number" min="1" value="${m.disc}" style="width:48px">/<input data-m="disctotal" type="number" min="1" value="${m.disctotal}" style="width:48px"></span></label>
        </div>
      </div>
    </div>
    <table class="cd-tracks"><thead><tr><th><input type="checkbox" id="cdAll"${CD.sel.size === audio.length ? ' checked' : ''}></th><th>#</th><th>曲名</th><th>アーティスト</th><th class="r">時間</th><th>状態</th></tr></thead><tbody>
      ${audio.map((t, i) => { const mt = m.tracks[i] || {}; return `<tr><td><input type="checkbox" data-sel="${t.num}"${CD.sel.has(t.num) ? ' checked' : ''}></td><td class="r">${t.num}</td>
        <td><input data-t="${i}" data-k="title" value="${esc(mt.title || '')}" placeholder="Track ${String(t.num).padStart(2, '0')}"></td>
        <td><input data-t="${i}" data-k="artist" value="${esc(mt.artist || '')}" placeholder="${esc(m.albumartist || '')}"></td>
        <td class="r muted">${fmt(t.seconds)}</td><td class="cd-st" data-st="${t.num}">${cdStateHtml(t.num, owned)}</td></tr>`; }).join('')}
    </tbody></table>
    <div class="cd-save">
      <label class="field">保存先のフォルダ<span class="row" style="margin:0"><input id="cdDest" value="${esc(CD.dest)}" style="flex:1"><button id="cdPick" class="ghost">選ぶ…</button></span></label>
      <label class="field">形式<select id="cdFormat">${(CD.formats || []).map(([k, l]) => `<option value="${k}"${k === CD.format ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
      <label class="check"><input type="checkbox" id="cdVerify"${CD.verify ? ' checked' : ''}> 2 回読んで確かめる（時間は倍。傷のある CD のときに）</label>
      <p class="muted" style="margin:4px 0">音質がいちばんいいのは FLAC（CD とまったく同じ音）です。MP3・Opus は小さくなる代わりに少し音が落ちます。名前の付け方は「整理 → ファイル名の整理」と同じです。<span id="cdPlan"></span></p>
      <div class="row end"><button id="cdRip" class="primary"${jobBusy() ? ' disabled' : ''}>選んだ ${CD.sel.size}曲を取り込む</button></div>
    </div></div>`;
  bindCd(c);
  planCd();
}
const jobBusy = () => !!S.jobWatching;
let planTimer = 0;
function planCd() {
  clearTimeout(planTimer);
  planTimer = setTimeout(async () => {
    const el = $('#cdPlan');
    if (!el || !CD.meta) return;
    try {
      const audio = CD.cur.toc.tracks.filter(t => t.audio).map(t => t.num);
      const r = await api('/api/cd/plan', { meta: CD.meta, tracks: audio, dest: CD.dest, format: CD.format });
      CD.exists = new Set(r.items.filter(i => i.exists).map(i => i.num));
      const it = r.items.find(i => CD.sel.has(i.num)) || r.items[0];
      const ex = r.items.filter(i => i.exists && CD.sel.has(i.num)).length;
      el.textContent = it ? `例：${it.path}${ex ? `（選んだうち ${ex}曲は同じ名前のファイルがあるので飛ばします）` : ''}` : '';
      const owned = cdOwned();
      document.querySelectorAll('.cd-st[data-st]').forEach(td => { td.innerHTML = cdStateHtml(+td.dataset.st, owned); });
    } catch (e) { el.textContent = e.message; }
  }, 300);
}
function bindCd(c) {
  $('#cdDrive', c)?.addEventListener('change', e => { CD.drive = e.target.value; CD.disc_id = '?'; pollCd(true); });
  $('#cdEject', c)?.addEventListener('click', async () => {
    try { await api('/api/cd/eject', { drive: CD.drive }); setTimeout(() => pollCd(true), 1500); } catch (e) { toast(e.message, true); }
  });
  $('#cdLookup', c)?.addEventListener('click', () => { CD.looked = null; lookupCd(); });
  $('#cdQ', c)?.addEventListener('input', e => { CD.q = e.target.value; });
  $('#cdQ', c)?.addEventListener('keydown', e => { if (e.key === 'Enter') searchCd(); });
  $('#cdSearch', c)?.addEventListener('click', searchCd);
  $('#cdCand', c)?.addEventListener('change', e => { applyCandidate(+e.target.value); render(); });
  c.querySelectorAll('[data-m]').forEach(el => el.addEventListener('input', () => {
    const k = el.dataset.m;
    CD.meta[k] = el.type === 'number' ? +el.value || 1 : el.value;
    if (k === 'albumartist') c.querySelectorAll('[data-k=artist]').forEach(x => { x.placeholder = el.value; });
    planCd();
  }));
  c.querySelectorAll('[data-t]').forEach(el => el.addEventListener('input', () => { CD.meta.tracks[+el.dataset.t][el.dataset.k] = el.value; planCd(); }));
  c.querySelectorAll('[data-sel]').forEach(el => el.addEventListener('change', () => {
    el.checked ? CD.sel.add(+el.dataset.sel) : CD.sel.delete(+el.dataset.sel);
    CD.selTouched = true;
    $('#cdRip').textContent = `選んだ ${CD.sel.size}曲を取り込む`;
    planCd();
  }));
  $('#cdAll', c)?.addEventListener('change', e => {
    const audio = CD.cur.toc.tracks.filter(t => t.audio);
    CD.sel = new Set(e.target.checked ? audio.map(t => t.num) : []);
    CD.selTouched = true;
    render();
  });
  $('#cdDest', c)?.addEventListener('input', e => { CD.dest = e.target.value.trim(); CD.touched = true; planCd(); });
  $('#cdOpenAlbum', c)?.addEventListener('click', () => { const t = cdOwned().album[0]; if (t) navigate('album', albumKey(t)); });
  $('#cdPick', c)?.addEventListener('click', async () => {
    const r = await api('/api/pick-folder', {}).catch(() => ({}));
    if (r.path) { CD.dest = r.path; CD.touched = true; $('#cdDest').value = r.path; planCd(); }
  });
  $('#cdVerify', c)?.addEventListener('change', e => { CD.verify = e.target.checked; CD.touched = true; });
  $('#cdFormat', c)?.addEventListener('change', e => { CD.format = e.target.value; CD.touched = true; planCd(); });
  $('#cdRip', c)?.addEventListener('click', startCdRip);
}
async function startCdRip() {
  if (!CD.sel.size) { toast('取り込むトラックを選んでください', true); return; }
  const m = CD.meta;
  // 曲名が空のトラックは「Track 01」に
  const meta = { ...m, tracks: m.tracks.map(t => ({ ...t, title: t.title || `Track ${String(t.num).padStart(2, '0')}`, artist: t.artist || m.albumartist })) };
  try {
    await api('/api/cd/rip', { drive: CD.drive, meta, tracks: [...CD.sel].sort((a, b) => a - b), dest: CD.dest, verify: CD.verify, format: CD.format, cover_url: m.cover_url || '' });
    toast('取り込みを始めました。左下に進み具合が出ます');
    S.jobWatching = true;
    pollJob();
    render();
  } catch (e) { toast(e.message, true); }
}

// ライブラリにもうある曲：同じアルバム名（とアルバムアーティスト）の曲、そのうち曲名が同じもの
function cdOwned() {
  const m = CD.meta;
  const out = { album: [], titles: new Map(), formats: '' };
  if (!m?.album) return out;
  const na = normStr(m.album), nar = normStr(m.albumartist || '');
  out.album = S.allTracks.filter(t => normStr(t.album || '') === na && (!nar || normStr(aArtist(t) || '') === nar || normStr(t.artist || '') === nar));
  for (const t of out.album) out.titles.set(normStr(t.title || ''), t);
  out.formats = [...new Set(out.album.map(t => (t.format || '').toUpperCase()).filter(Boolean))].join('・');
  return out;
}
function cdTrackOwned(num, owned) {
  const i = CD.meta?.tracks.findIndex(t => t.num === num);
  const title = CD.meta?.tracks[i]?.title;
  return !!(title && owned.titles.has(normStr(title)));
}
function cdStateHtml(num, owned) {
  const a = [];
  if (cdTrackOwned(num, owned)) a.push('<span class="cd-tag own" title="同じアルバム・同じ曲名の曲がライブラリにあります">ライブラリにあり</span>');
  if (CD.exists?.has(num)) a.push('<span class="cd-tag ex" title="保存先に同じ名前のファイルがあるので、取り込むときは飛ばします">同じファイルあり（飛ばす）</span>');
  return a.join('');
}
// はじめに選ぶ曲：既定で「ライブラリにある曲は外す」なら外す
function defaultCdSel() {
  const audio = CD.cur.toc.tracks.filter(t => t.audio).map(t => t.num);
  if (!CD.defaults?.skip_owned) return new Set(audio);
  const owned = cdOwned();
  return new Set(audio.filter(n => !cdTrackOwned(n, owned)));
}
// CD を入れたとき（設定の「CD を入れたら」）
function onCdInserted() {
  const how = CD.defaults?.on_insert || 'notify';
  if (how === 'none') return;
  if (how === 'notify') { toast('CD が入りました。左の「CD の取り込み」から取り込めます'); return; }
  if (how === 'auto') CD.autoRip = true;
  if (S.view !== 'cd') navigate('cd');
}

// 設定の「ライブラリ」→「CD の取り込み」（既定値）
async function renderCdDefaults() {
  const box = $('#cdDefaults');
  let r;
  try { r = await api('/api/cd'); } catch (e) { box.innerHTML = `<div class="err-text">${esc(e.message)}</div>`; return; }
  const ON = [['notify', 'お知らせだけ'], ['open', 'CD の取り込みの画面を開く'], ['auto', '曲名を調べて、自動で取り込む'], ['none', '何もしない']];
  box.innerHTML = `
    <label class="field">保存先のフォルダ<span class="row" style="margin:0"><input id="cdDefDest" value="${esc(r.dest || '')}" style="flex:1" placeholder="曲の管理フォルダ"><button id="cdDefPick" class="ghost">選ぶ…</button></span></label>
    <div class="row" style="gap:12px;margin:6px 0 0">
      <label class="field" style="flex:1">形式<select id="cdDefFormat">${(r.formats || []).map(([k, l]) => `<option value="${k}"${k === r.format ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
      <label class="field" style="flex:1">CD を入れたら<select id="cdDefInsert">${ON.map(([k, l]) => `<option value="${k}"${k === r.on_insert ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
    </div>
    <label class="check"><input type="checkbox" id="cdDefSkip"${r.skip_owned ? ' checked' : ''}> ライブラリにもうある曲は、はじめからチェックを外しておく</label>
    <label class="check"><input type="checkbox" id="cdDefVerify"${r.verify ? ' checked' : ''}> 2 回読んで確かめる（時間は倍。傷のある CD のときに）</label>
    <label class="check"><input type="checkbox" id="cdDefEject"${r.eject_after ? ' checked' : ''}> 取り込みが終わったら CD を取り出す</label>
    <div class="gnudb-box">
      <label class="check"><input type="checkbox" id="cdDefGnudb"${r.gnudb ? ' checked' : ''}${r.gnudb_email ? '' : ' disabled'}> <b>GnuDB</b>（無料の CD データベース。日本の CD も多い）でも調べて、MusicBrainz の結果と並べる</label>
      <label class="field">連絡先のメールアドレス（GnuDB の決まりで、問い合わせのたびに GnuDB へ送られます）<input id="cdDefEmail" type="email" value="${esc(r.gnudb_email || '')}" placeholder="you@example.com"></label>
      <p class="muted">GnuDB は、使うアプリに連絡がつくよう、問い合わせにメールアドレスを付けることを求めています。送るのは、この CD の目次とアドレスだけです。入れたくなければ、オフのままで「名前で探す」を使ってください。</p>
    </div>
    <p class="muted">「自動で取り込む」は、MusicBrainz で曲名が見つかったときだけ始めます（見つからなければ画面で入れてもらいます）。FLAC はロスレスなので、CD とまったく同じ音です。</p>`;
  const send = async body => {
    try { const d = await api('/api/cd/defaults', body); CD.defaults = { ...CD.defaults, ...d }; toast('既定値を保存しました'); }
    catch (e) { toast(e.message, true); renderCdDefaults(); }
  };
  $('#cdDefDest').onchange = e => send({ dest: e.target.value.trim() });
  $('#cdDefPick').onclick = async () => { const p = await api('/api/pick-folder', {}).catch(() => ({})); if (p.path) { $('#cdDefDest').value = p.path; send({ dest: p.path }); } };
  $('#cdDefFormat').onchange = e => send({ format: e.target.value });
  $('#cdDefInsert').onchange = e => send({ on_insert: e.target.value });
  $('#cdDefSkip').onchange = e => send({ skip_owned: e.target.checked });
  $('#cdDefVerify').onchange = e => send({ verify: e.target.checked });
  $('#cdDefEject').onchange = e => send({ eject_after: e.target.checked });
  $('#cdDefEmail').onchange = async e => { await send({ gnudb_email: e.target.value.trim() }); renderCdDefaults(); };
  $('#cdDefGnudb').onchange = e => send({ gnudb: e.target.checked });
}
pollCd();

// ---------- そのほかの操作 ----------

// 左のメニューの開け閉め（覚えておく）
// 左のメニューで出す項目（設定の「操作」で選ぶ）
const NAV_ITEMS = [['nowplaying', '再生中', '[data-nav="nowplaying"]'],
  ['songs', '曲', '#nav [data-tab="songs"]'], ['albums', 'アルバム', '#nav [data-tab="albums"]'],
  ['artists', 'アーティスト', '#nav [data-tab="artists"]'], ['genres', 'ジャンル', '#nav [data-tab="genres"]'],
  ['years', '年', '#nav [data-tab="years"]'], ['folders', 'フォルダ', '#nav [data-tab="folders"]'],
  ['videos', 'ミュージックビデオ', '#nav .mv-head, #mvSub'],
  ['recent', '最近追加', '[data-nav="recent"]'], ['top', 'よく聴く', '[data-nav="top"]'],
  ['cd', 'CD の取り込み（CD を入れたとき）', '#navCd'],
  ['pl', 'プレイリスト', '.fold-head[data-fold="pl"], #plNav'], ['labels', 'ラベル', '#labelHead, #labelNav'], ['rating', '評価', '#ratingHead, #ratingNav']];
const NAV_HIDE = new Set(JSON.parse(localStorage.getItem('mp.navHide') || '[]'));
const MUSIC_NAV_ITEMS = [['songs', '曲'], ['albums', 'アルバム'], ['artists', 'アーティスト'],
  ['genres', 'ジャンル'], ['years', '年'], ['folders', 'フォルダ']];
let musicNavGrouped = localStorage.getItem('mp.musicNavGrouped') === '1';
function applyNavHide() {
  for (const [k, , sel] of NAV_ITEMS) $$(sel).forEach(el => el.classList.toggle('user-hidden', NAV_HIDE.has(k)));
}
function renderMusicNav() {
  const cdHidden = $('#navCd')?.hidden ?? true;
  const cdBadge = $('#cdBadge')?.textContent || '';
  const tabs = MUSIC_NAV_ITEMS.map(([key, label, title]) => `<button data-tab="${key}"${title ? ` title="${title}"` : ''}>${label}</button>`).join('');
  const { n, ks } = kindList();
  // ポッドキャスト・ASMR などがあれば、種類ごとの見出しに。開くのは見ている種類だけ
  const grouped = ks.length > 1
    ? ks.map(k => k === S.kind
      ? `<button data-nav="library" class="kind-head"><span><i class="caret" data-subtoggle title="開く・たたむ">▸</i>${esc(kindName(k))}</span><span class="n">${(n[k] || 0).toLocaleString()}</span></button><div class="subnav" id="libSub">${tabs}</div>`
      : `<button data-kindhead="${k}" class="kind-head" title="${esc(kindName(k))}を開く（アルバム・アーティスト・検索などがこの中だけになります）"><span><i class="caret off">▸</i>${esc(kindName(k))}</span><span class="n">${(n[k] || 0).toLocaleString()}</span></button>`).join('')
    : musicNavGrouped
      ? `<button data-nav="library"><span><i class="caret" data-subtoggle title="開く・たたむ">▸</i>ミュージック</span></button><div class="subnav" id="libSub">${tabs}</div>`
      : tabs;
  // ミュージックビデオ：種類とは別の見出し（動画が 1 本もなければ出さない）
  const nv = (S.videos || []).length;
  const mvNav = nv ? `<button data-nav="videos" class="kind-head mv-head" title="ミュージックビデオ（読み込むフォルダの中の動画）"><span><i class="caret" data-mvtoggle title="開く・たたむ">▸</i>ミュージックビデオ</span><span class="n">${nv.toLocaleString()}</span></button>
    <div class="subnav" id="mvSub"><button data-tab="videos">ビデオ</button><button data-tab="vartists">アーティスト</button></div>` : '';
  $('#nav').innerHTML = `${grouped}${mvNav}<button data-nav="cd" id="navCd"${cdHidden ? ' hidden' : ''} title="CD を取り込む">CD の取り込み <span class="badge cd-badge" id="cdBadge">${esc(cdBadge)}</span></button>`;
  $('#nav').dataset.ready = '1';
  applyNavHide();
  updateChrome();
}
// ---------- 左のメニューの並び・便利機能の固定表示 ----------
// まとまりごとに並べ替える（CSS の order。要素は動かさない）
const SIDE_BLOCKS = [['nowplaying', '再生中', '#nowplayingNav'], ['library', 'ライブラリ（種類・ミュージックビデオ）', '#nav'],
  ['tools', '便利機能', '#toolsHead, #toolsNav'], ['devices', 'デバイス', '#devHead, #devNav'],
  ['pl', 'プレイリスト', '.fold-head[data-fold="pl"], #plNav'], ['labels', 'ラベル', '#labelHead, #labelNav'], ['rating', '評価', '#ratingHead, #ratingNav']];
const blockKeys = SIDE_BLOCKS.map(b => b[0]);
const loadNavOrder = () => { const v = JSON.parse(localStorage.getItem('mp.navOrder') || '[]').filter(k => blockKeys.includes(k)); return [...v, ...blockKeys.filter(k => !v.includes(k))]; };
let navOrder = loadNavOrder();
function applyNavOrder() {
  navOrder.forEach((k, i) => $$(SIDE_BLOCKS.find(b => b[0] === k)[2]).forEach(el => { el.style.order = i + 1; }));
  $('.side-foot').style.order = 100;
}
const TOOL_PINS = [['listen', '聴いた記録'], ['export', '一覧を書き出す'], ['ytm', 'YouTube Music 照合'], ['obs', '配信（OBS）'],
  ['lan', 'スマホ・ほかの PC から使う'], ['bt', 'スマホの音をこの PC で']];
const navPins = new Set(JSON.parse(localStorage.getItem('mp.navPins') || '[]'));
let toolsGrouped = localStorage.getItem('mp.toolsGrouped') === '1';
function renderToolsNav() {
  const list = TOOL_PINS.filter(([k]) => navPins.has(k));
  $('#toolsHead').hidden = !toolsGrouped;
  $('#toolsNav').hidden = !list.length;
  $('#toolsNav').innerHTML = list.map(([k, l]) => `<button data-pin="${k}">${l}</button>`).join('');
  updateChrome();
}
$('#toolsNav').onclick = e => {
  const k = e.target.closest('[data-pin]')?.dataset.pin;
  if (!k) return;
  if (k === 'listen') { navigate('listening'); return; }
  navigate('tool', k);   // 設定を開かずに、その機能のページだけ（左のメニューはそのまま）
};
$('#btnToolsAll').addEventListener('click', e => { if (!e.target.closest('.fold')) { openSection('tools'); navigate('tool', ''); } });
$('#toolsGrouped').onchange = e => {
  toolsGrouped = e.target.checked;
  localStorage.setItem('mp.toolsGrouped', toolsGrouped ? '1' : '0');
  renderToolsNav();
  applySide();
};
function renderNavOrderOpts() {
  $('#toolsGrouped').checked = toolsGrouped;
  $('#navPins').innerHTML = TOOL_PINS.map(([k, l]) => `<label class="check"><input type="checkbox" data-pinopt="${k}" ${navPins.has(k) ? 'checked' : ''}> ${l}</label>`).join('');
  $('#navOrder').innerHTML = navOrder.map((k, i) => `<li><span>${esc(SIDE_BLOCKS.find(b => b[0] === k)[1])}</span>
    <button class="ghost mini" data-ord="${i}" data-dir="-1" ${i ? '' : 'disabled'} title="上へ">↑</button><button class="ghost mini" data-ord="${i}" data-dir="1" ${i < navOrder.length - 1 ? '' : 'disabled'} title="下へ">↓</button></li>`).join('');
  // 出す種類（曲のある種類だけ。ミュージックは隠せない）
  const cnt = kindCounts();
  const all = Object.keys(S.kindNames).filter(k => k !== 'music' && cnt[k]);
  $('#kindShowBox').hidden = !all.length;
  $('#kindShow').innerHTML = all.map(k => `<label class="check"><input type="checkbox" data-kshow="${k}"${kindHidden(k) ? '' : ' checked'}> ${esc(kindName(k))}（${cnt[k].toLocaleString()}曲）</label>`).join('');
  // 種類が 1 つ（ミュージックだけ）なら出さない
  const { ks } = kindList();
  $('#kindStartBox').hidden = ks.length < 2;
  $('#kindStart').innerHTML = ks.map(k => `<span>${esc(kindName(k))}</span><select data-kstart="${k}">
    <option value="last">前に見ていた表示</option>${MUSIC_NAV_ITEMS.map(([t, l]) => `<option value="${t}"${KIND_START[k] === t ? ' selected' : ''}>${l}</option>`).join('')}</select>`).join('');
}
$('#kindShow').onchange = async e => {
  const k = e.target.dataset.kshow;
  if (!k) return;
  const kinds = $$('#kindShow [data-kshow]').filter(x => !x.checked).map(x => x.dataset.kshow);
  try {
    S.hiddenKinds = (await api('/api/settings/hidden-kinds', { kinds })).hidden_kinds;
    applyKind();
    renderNavOrderOpts();
    toast(e.target.checked ? `${kindName(k)}を出しました` : `${kindName(k)}を隠しました（曲はライブラリに残っています）`);
  } catch (err) { toast(err.message, true); e.target.checked = !e.target.checked; }
};
$('#kindStart').onchange = e => {
  const k = e.target.dataset.kstart;
  if (!k) return;
  if (e.target.value === 'last') delete KIND_START[k]; else KIND_START[k] = e.target.value;
  localStorage.setItem('mp.kindStart', JSON.stringify(KIND_START));
};
$('#navPins').onchange = e => {
  const k = e.target.dataset.pinopt;
  if (!k) return;
  if (e.target.checked) navPins.add(k); else navPins.delete(k);
  localStorage.setItem('mp.navPins', JSON.stringify([...navPins]));
  renderToolsNav();
};
$('#navOrder').onclick = e => {
  const b = e.target.closest('[data-ord]');
  if (!b) return;
  const i = +b.dataset.ord, j = i + +b.dataset.dir;
  [navOrder[i], navOrder[j]] = [navOrder[j], navOrder[i]];
  localStorage.setItem('mp.navOrder', JSON.stringify(navOrder));
  applyNavOrder();
  renderNavOrderOpts();
};
$('#navOrderReset').onclick = () => {
  localStorage.removeItem('mp.navOrder');
  navOrder = loadNavOrder();
  applyNavOrder();
  renderNavOrderOpts();
};
function renderNavOpts() {
  renderNavOrderOpts();
  $('#navOpts').innerHTML = NAV_ITEMS.map(([k, l]) => `<label class="check"><input type="checkbox" data-navk="${k}" ${NAV_HIDE.has(k) ? '' : 'checked'}> ${l}</label>`).join('');
  $('#musicNavGrouped').checked = musicNavGrouped;
  const hidden = S.pls.filter(p => PL_HIDE.has(p.id));
  $('#plHiddenBox').innerHTML = hidden.length ? `<p class="muted" style="margin:8px 0 4px">左のメニューで隠しているプレイリスト（一覧の「☰」からは開けます）</p>
    <ul class="folder-list">${hidden.map(p => `<li><span>${esc(p.name)}</span><button class="ghost" data-plshow="${p.id}">出す</button></li>`).join('')}</ul>` : '';
}
$('#navOpts').onchange = e => {
  const k = e.target.dataset.navk;
  if (!k) return;
  if (e.target.checked) NAV_HIDE.delete(k); else NAV_HIDE.add(k);
  localStorage.setItem('mp.navHide', JSON.stringify([...NAV_HIDE]));
  applyNavHide();
  if (k === 'recent' || k === 'top') renderPlNav();
};
$('#musicNavGrouped').onchange = e => {
  musicNavGrouped = e.target.checked;
  localStorage.setItem('mp.musicNavGrouped', musicNavGrouped ? '1' : '0');
  renderMusicNav();
  applySide();
};
$('#plHiddenBox').onclick = e => { const b = e.target.closest('[data-plshow]'); if (b) setPlHidden(+b.dataset.plshow, false); };
const SIDE = Object.assign({ music: true, pl: true, labels: true, rating: true, tools: true }, JSON.parse(localStorage.getItem('mp.side') || '{}'));
delete SIDE.lib;
// 左のメニューで開くのは 1 つだけ：種類（music）・便利機能・プレイリスト・ラベル・評価。開くとほかはたたむ（▸ でたたむのはそれだけ）
const FOLDS = ['tools', 'pl', 'labels', 'rating'];
function openSection(k) {
  SIDE.music = k === 'music';
  SIDE.mv = k === 'mv';
  for (const o of FOLDS) SIDE[o] = o === k;
  applySide();
  updateChrome();
}
function applySide() {
  $('.app').classList.toggle('no-side', !!SIDE.hidden);
  $('.side').classList.toggle('open-music', !!SIDE.music);
  $('.side').classList.toggle('open-mv', !!SIDE.mv);
  for (const k of FOLDS) {
    const closed = !SIDE[k] && (k !== 'tools' || toolsGrouped);   // 便利機能を見出しにまとめていないときは、たたまない
    $(`.fold-head[data-fold="${k}"]`).classList.toggle('closed', closed);
    $(`[data-fold-body="${k}"]`).classList.toggle('closed', closed);
  }
  localStorage.setItem('mp.side', JSON.stringify(SIDE));
}
$$('.fold-head').forEach(h => {
  h.addEventListener('click', e => {
    if (e.target.closest('button')) return;  // 「＋」は別
    if (h.querySelector('.fold-title') && !e.target.closest('.fold')) return;   // 名前は一覧へ（listHead）
    if (!SIDE[h.dataset.fold]) openSection(h.dataset.fold);
    else { SIDE[h.dataset.fold] = false; applySide(); }
  });
});
// 狭いウィンドウ（1100px 以下）：左のメニューは引き出し式（上に重ねて出す）。項目を押すか外を押すと閉じる
const narrowMQ = matchMedia('(max-width: 1100px)');
const setDrawer = open => $('.app').classList.toggle('side-open', !!open);
const toggleSide = () => {
  if (narrowMQ.matches) { setDrawer(!$('.app').classList.contains('side-open')); return; }
  SIDE.hidden = !SIDE.hidden; applySide();
};
narrowMQ.addEventListener('change', () => setDrawer(false));
document.addEventListener('mousedown', e => { if ($('.app').classList.contains('side-open') && !e.target.closest('.side, #btnSide, .menu')) setDrawer(false); });
$('.side').addEventListener('click', e => {
  if (narrowMQ.matches && e.target.closest('button[data-nav], button[data-tab], button[data-kindhead], #plNav button, #labelNav button, #ratingNav button, #devNav button, #nowplayingNav button, #toolsNav button')) setTimeout(() => setDrawer(false), 80);
});
$('#btnSide').onclick = toggleSide;
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') { e.preventDefault(); toggleSide(); }
});
// 前の版で 2 つ以上開いたままなら、1 つにする（種類 → プレイリスト → ほかの順に残す）
{ const keep = SIDE.music ? 'music' : SIDE.mv ? 'mv' : ['pl', ...FOLDS].find(k => SIDE[k]); if (keep) { SIDE.music = keep === 'music'; SIDE.mv = keep === 'mv'; for (const o of FOLDS) SIDE[o] = o === keep; } }
renderMusicNav();
applySide();
applyNavOrder();
renderToolsNav();

$('#nav').onclick = async e => {
  if (e.target.closest('[data-mvtoggle]')) { if (SIDE.mv) { SIDE.mv = false; applySide(); updateChrome(); } else openSection('mv'); return; }
  if (e.target.closest('[data-subtoggle]')) { if (SIDE.music) { SIDE.music = false; applySide(); updateChrome(); } else openSection('music'); return; }
  const kh = e.target.closest('[data-kindhead]');
  if (kh) { openSection('music'); setKind(kh.dataset.kindhead); return; }
  const tab = e.target.closest('button[data-tab]');
  if (tab) { navigate(tab.dataset.tab); return; }
  const b = e.target.closest('button[data-nav]');
  if (!b) return;
  if (b.dataset.nav === 'library') openSection('music');
  if (b.classList.contains('mv-head')) openSection('mv');
  navigate(b.dataset.nav === 'library' ? S.tab : b.dataset.nav);
};
$('#nowplayingNav').onclick = () => navigate('nowplaying');
// 真ん中の画面が狭いとき：タブを「今のタブ ▾」の 1 つにまとめる
$('#vtabMenu').onclick = e => {
  const r = e.currentTarget.getBoundingClientRect();
  showMenu(r.left, r.bottom + 4, [...$$('#vtabs button[data-tab]:not([hidden])')].map(b => ({ label: `${b.classList.contains('on') ? '●' : '　'} ${b.textContent}`, fn: () => navigate(b.dataset.tab) })));
};
$('#vtabs').onclick = e => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  navigate(b.dataset.tab);
};
$('#btnBack').onclick = goBack;
let searchTimer;
$('#search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  if (document.body.classList.contains('set-search')) {
    searchTimer = setTimeout(() => {
      S.setQuery = $('#search').value.trim();
      if (S.view !== 'settings') navigate('settings', S.setTab || 'top');   // 整理の画面から打ったとき
      else renderSetSearch();
    }, 120);
    return;
  }
  searchTimer = setTimeout(() => {
    S.search = S.shownSearch = $('#search').value.trim(); S.searchAuto = false;
    // 種類を指定した検索（kind:asmr など）なら、その種類へ切り替える
    const sk = searchKind(S.search);
    if (sk && sk !== S.kind) { setKind(sk, true); toast(`${kindName(sk)}に切り替えました`); }
    // 再生中の画面で検索したら曲の一覧へ
    if (!isLibraryView() && !['recent', 'top', 'listening', 'untagged', 'playlist', 'playlists', 'videos', 'vartists', 'tool', 'label-list', 'rating-list'].includes(S.view)) { S.view = 'songs'; S.tab = 'songs'; }
    render();
  }, 150);
});
$('#toolbar').onclick = e => {
  const b = e.target.closest('button[data-act]');
  const ids = selectedIds();
  if (!b || !ids.length) return;
  const act = b.dataset.act;
  if (act === 'play') playQueue(ids, 0);
  else if (act === 'next') addToQueue(ids, true);
  else if (act === 'queue') addToQueue(ids, false);
  else if (act === 'tags') openPanel('tags');
  else if (act === 'playlist') {
    const r = b.getBoundingClientRect();
    showMenu(r.left, r.bottom + 4, playlistSubmenu(ids));
  }
};

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('#menu').hidden) { hideMenu(); return; }
  if (e.target.closest?.('input, textarea, select, dialog')) return;
  if (e.key === ' ') {
    e.preventDefault();
    togglePlay();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
    if (S.mode === 'list' && S.visible.length) { e.preventDefault(); setSel(new Set(S.visible)); }
    else if (S.mode === 'grid') { e.preventDefault(); setSelAlb(new Set(S.gridAlbums.map(a => a.key))); }
  } else if (e.key === 'Enter') {
    const ids = selectedIds();
    if (ids.length) playQueue(ids, 0);
  } else if (e.key === 'Delete' && !e.shiftKey && S.view === 'playlist' && S.sel.size) {
    removeFromPlaylist();
  } else if (e.key === 'Delete' && S.view !== 'device') {   // ごみ箱へ（Shift で完全に消す）。転送の画面では使わない（機械から消すのと紛れるので）
    const ids = selectedIds();
    if (ids.length) trashFromMenu(ids, e.shiftKey);
  } else if (e.key === 'Escape') {
    if (S.sel.size) setSel(new Set());
    if (S.selAlb.size) setSelAlb(new Set());
  } else if (e.key === 'Backspace' && S.history.length) {
    $('#btnBack').click();
  }
});
// ショートカット（Ctrl・Alt つき）。日本語入力がオンでも効くように、押したキーの位置（e.code）で見る
const TAB_KEYS = ['songs', 'albums', 'artists', 'genres', 'years', 'folders', 'videos'];
document.addEventListener('keydown', e => {
  const ctrl = e.ctrlKey || e.metaKey;
  if (!ctrl && !e.altKey && e.key !== 'F1') return;
  if ($$('dialog[open]').length) return;   // ダイアログを開いているときは、その中の操作を優先
  const typing = !!e.target.closest?.('input:not([type=range]):not([type=checkbox]), textarea, select, [contenteditable]');
  const c = e.code, k = (fn) => { e.preventDefault(); fn(); };
  if (e.key === 'F1') return k(() => openSettings('ops').then(() => $('#keysTable')?.scrollIntoView({ block: 'center' })));
  if (ctrl && !e.altKey) {
    if (c === 'KeyF' && e.shiftKey) return k(openAdvSearch);
    if (c === 'KeyF') return k(() => { const b = $('#search'); b.focus(); b.select(); });
    if (e.shiftKey && c === 'Period') return k(() => stepRate(1));    // Ctrl+Shift+＞ 速く
    if (e.shiftKey && c === 'Comma') return k(() => stepRate(-1));    // Ctrl+Shift+＜ 遅く
    if (c === 'Comma') return k(() => openSettings());
    if (c === 'KeyM' && e.shiftKey) return k(() => $('#btnMute').click());
    if (c === 'KeyK' && !e.shiftKey && !typing) return k(() => setKaraoke());   // 消音・元に戻す（Ctrl+M はミニプレイヤー）
    if (typing || e.shiftKey) return;   // ここから下は、文字を打つ欄では効かせない（Ctrl+← などは欄の中の操作）
    if (c === 'ArrowRight') return k(() => next(false));
    if (c === 'ArrowLeft') return k(prev);
    if (c === 'ArrowUp') return k(() => setVol(+$('#volume').value + 5));
    if (c === 'ArrowDown') return k(() => setVol(+$('#volume').value - 5));
    if (c === 'KeyS') return k(() => $('#btnShuffle').click());
    if (c === 'KeyR') return k(() => $('#btnRepeat').click());
    if (c === 'KeyL') return k(() => $('#btnLyr').click());
    if (c === 'KeyQ') return k(() => $('#btnQueue').click());
    if (c === 'KeyE') return k(() => { if (selectedIds().length) openPanel('tags'); else toast('タグを編集する曲・アルバムを選んでください'); });
  }
  if (e.altKey && !ctrl && !e.shiftKey) {
    const m = /^Digit([1-7])$/.exec(c);
    if (m) return k(() => navigate(TAB_KEYS[+m[1] - 1]));
  }
});
// 検索欄で Esc：文字があれば消す、空ならぬける
$('#search').addEventListener('keydown', e => {
  if (document.body.classList.contains('set-search') && !e.isComposing && ['Enter', 'ArrowDown', 'ArrowUp'].includes(e.key)) {
    const hits = $$('#setResults .set-hit');
    if (!hits.length) return;
    e.preventDefault();
    let i = hits.findIndex(h => h.classList.contains('on'));
    if (e.key === 'Enter') { (hits[i] || hits[0]).click(); return; }
    i = Math.max(0, Math.min(hits.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
    hits.forEach((h, j) => h.classList.toggle('on', j === i));
    hits[i].scrollIntoView({ block: 'nearest' });
    return;
  }
  if (e.key !== 'Escape' || e.isComposing) return;
  e.preventDefault();
  const b = e.target;
  if (b.value) { b.value = ''; b.dispatchEvent(new Event('input')); } else b.blur();
});
window.addEventListener('resize', () => drawRows());
window.addEventListener('beforeunload', saveState);

// ---------- はじめ ----------

(async () => {
  // ポートを変えたあと初めて開いたとき：前のポートで控えた画面の設定を戻す（ブラウザの保存場所はポートごとに分かれるため）
  // （開いたときに画面が既定値を書くので「設定が空か」では見ない。控えた場所ごとに 1 回だけ戻す）
  try {
    const u = await api('/api/ui-state');
    if (u.data && Object.keys(u.data).length && u.from && u.from !== location.origin + '/' && localStorage.getItem('mp.uiFrom') !== u.from) {
      for (const [k, v] of Object.entries(u.data)) localStorage.setItem(k, v);
      localStorage.setItem('mp.uiFrom', u.from);
      location.reload();
      return;
    }
  } catch { /* 戻せなくても、ふつうに開く */ }
  try {
    await loadTracks();
    restoreState();
    takeOpenFiles();   // エクスプローラーから開かれて起動したとき
    renderEqBands();  // 「EQ」ボタンの色（使っているか）
    updateCastUI();   // 📺 ボタンに、選んでいる機器の名前
    const st = await api('/api/status');
    updateCleanup(st.problems);
    if (st.scanning) { S.wasScanning = true; pollStatus(); }
    pollJob();  // 画面を開き直したときに、裏のコピーが動いていれば進み具合を出す
    loadLabels();
    const set = await api('/api/settings');
    if (!set.folders.length) openSettings();
  } catch (e) {
    toast('サーバーにつながりません: ' + e.message, true);
  }
})();

// ===== タグのJSON一括入出力 =====
const TAG_JSON_KEYS = ['title', 'artist', 'album', 'albumartist', 'track', 'tracktotal', 'disc', 'disctotal',
  'year', 'genre', 'composer', 'lyricist', 'originalartist', 'grouping', 'publisher', 'bpm', 'copyright',
  'comment', 'titlesort', 'artistsort', 'albumsort', 'albumartistsort', 'composersort', 'lyrics'];

function tagJsonExport(ts) {
  return {
    tracks: ts.map(t => {
      const fields = {};
      for (const k of TAG_JSON_KEYS) fields[k] = String(t[k] ?? '');
      return { id: t.id, track: t.track ?? '', title: t.title ?? '', fields };
    }),
  };
}

function bindTagJson(ts) {
  const body = $('#panelBody');
  const sec = $('[data-tsec="json"]', body);
  if (!sec) return;
  const text = $('#tagJsonText', sec);
  const previewBox = $('#tagJsonPreview', sec);
  const applyBtn = $('#tagJsonApply', sec);
  let plan = null;

  $('#tagJsonExport', sec).onclick = () => {
    text.value = JSON.stringify(tagJsonExport(ts), null, 2);
    plan = null; applyBtn.disabled = true; previewBox.innerHTML = '';
  };

  $('#tagJsonCopyPrompt', sec).onclick = async () => {
    const data = JSON.stringify(tagJsonExport(ts), null, 2);
    const prompt = '次のJSONは音楽ライブラリのタグです。空欄や不足している項目（作曲者・作詞者・レーベル・年・ジャンルなど）を調べて補完し、同じ形式のJSONで返してください。id・track・titleは変えないでください。分からない項目は空欄のままにしてください。\n\n' + data;
    try { await navigator.clipboard.writeText(prompt); toast('AIへのお願い文つきでコピーしました'); }
    catch { text.value = prompt; text.select(); toast('コピーできなかったので欄に表示しました'); }
  };

  $('#tagJsonPreviewBtn', sec).onclick = () => {
    plan = null; applyBtn.disabled = true; previewBox.innerHTML = '';
    let data;
    try { data = JSON.parse(text.value); }
    catch (e) { previewBox.innerHTML = '<p class="muted">JSONとして読めませんでした</p>'; return; }
    const rows = Array.isArray(data) ? data : data.tracks;
    if (!Array.isArray(rows)) { previewBox.innerHTML = '<p class="muted">tracks の配列が見つかりません</p>'; return; }
    const byId = new Map(ts.map(t => [t.id, t]));
    const byTrack = new Map(ts.map(t => [String(t.track ?? ''), t]));
    const byTitle = new Map(ts.map(t => [String(t.title ?? ''), t]));
    const out = [], notes = [];
    for (const row of rows) {
      const target = (row.id != null && byId.get(+row.id)) || byTrack.get(String(row.track ?? '')) || byTitle.get(String(row.title ?? ''));
      if (!target) { notes.push('見つからない曲: ' + (row.title ?? row.track ?? row.id ?? '?')); continue; }
      const src = row.fields && typeof row.fields === 'object' ? row.fields : row;
      const fields = {}, changes = [];
      for (const k of TAG_JSON_KEYS) {
        if (!(k in src)) continue;
        const to = String(src[k] ?? '').trim();
        const from = String(target[k] ?? '');
        if (to !== from) { fields[k] = to; changes.push({ k, from, to }); }
      }
      if (changes.length) out.push({ id: target.id, title: target.title, fields, changes });
    }
    if (notes.length) previewBox.innerHTML = '<p class="muted">' + notes.map(esc).join('<br>') + '</p>';
    if (!out.length) { previewBox.innerHTML += '<p class="muted">変わるところはありません</p>'; return; }
    plan = out;
    previewBox.innerHTML += out.map(p => '<div><b>' + esc(p.title || '') + '</b><br>' +
      p.changes.map(c => esc(c.k) + ': 「' + esc(c.from) + '」→「' + esc(c.to) + '」').join('<br>') + '</div>').join('<hr>');
    applyBtn.disabled = false;
  };

  applyBtn.onclick = async () => {
    if (!plan || !plan.length) return;
    applyBtn.disabled = true; applyBtn.textContent = '保存しています…';
    const ids = plan.map(p => p.id);
    try {
      const changed = new Map(), errors = [];
      await withAudioReleased(ids, async () => {
        for (const p of plan) {
          const r = await api('/api/tags', { ids: [p.id], fields: p.fields });
          r.tracks.forEach(t => changed.set(t.id, t));
          errors.push(...r.errors);
        }
        replaceTracks([...changed.values()]);
      });
      if (errors.length) toast('保存できなかったものがあります:\n' + errors.join('\n'), true);
      else toast(changed.size + '曲を保存しました');
      plan = null;
      render();
      S.tagEdit = false;
      renderPanel();
    } catch (e) {
      toast('保存できませんでした: ' + e.message, true);
      applyBtn.disabled = false; applyBtn.textContent = 'JSONの内容を書き込む';
    }
  };
}

// ---------- 右端のレール：区切りの見出し（.gsep）へ飛ぶ ----------
(() => {
  const c = $('#content'), rail = $('#rail');
  let heads = [], timer = null;
  const short = s => {
    s = s.trim();
    if (/^[A-Z#]$/.test(s)) return s;
    if (/^.行$/.test(s)) return s[0];
    const y = /^(\d{4})年(?:代)?$/.exec(s); if (y) return y[1];
    const ym = /^(\d{4})年(\d{1,2})月$/.exec(s); if (ym) return `${ym[1].slice(2)}/${ym[2]}`;
    return [...s][0] || '?';
  };
  function build() {
    heads = [...c.querySelectorAll('.gsep')];
    const show = heads.length >= 3;
    rail.hidden = !show;
    c.classList.toggle('has-rail', show);
    if (!show) { rail.innerHTML = ''; return; }
    // 入りきらないときは間引いて、間に点を置く
    const fit = Math.max(3, Math.floor((rail.clientHeight || c.clientHeight) / 17));
    const step = Math.ceil(heads.length / fit);
    let html = '';
    heads.forEach((h, i) => {
      if (i % step === 0 || i === heads.length - 1) html += `<button data-i="${i}" title="${esc(h.textContent)}">${esc(short(h.textContent))}</button>`;
      else if (i % step === 1) html += '<span class="dot"></span>';
    });
    rail.innerHTML = html;
    mark();
  }
  function mark() {
    if (rail.hidden) return;
    const top = c.getBoundingClientRect().top + 12;
    let cur = 0;
    heads.forEach((h, i) => { if (h.getBoundingClientRect().top <= top) cur = i; });
    // 間引いているときは、手前でいちばん近いボタンを光らせる
    let on = null;
    rail.querySelectorAll('button').forEach(b => { if (+b.dataset.i <= cur) on = b; });
    rail.querySelectorAll('button.on').forEach(b => b.classList.remove('on'));
    on?.classList.add('on');
  }
  rail.onclick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    const h = heads[+b.dataset.i];
    if (h) c.scrollTop += h.getBoundingClientRect().top - c.getBoundingClientRect().top - 2;
  };
  // なぞって飛ぶ（ボタンの上でボタンを押したまま動かす）
  rail.onmousemove = e => { if (e.buttons === 1) rail.onclick(e); };
  new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(build, 60); }).observe(c, { childList: true, subtree: true });
  c.addEventListener('scroll', () => requestAnimationFrame(mark), { passive: true });
  window.addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(build, 100); });
})();

// ---------- 画面の色（ダーク／ライト／Windows に合わせる） ----------
function applyTheme() {
  const m = localStorage.getItem('mp.theme') || 'dark';
  const light = m === 'light' || (m === 'system' && matchMedia('(prefers-color-scheme: light)').matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
}
$('#themeSel').onchange = e => { localStorage.setItem('mp.theme', e.target.value); applyTheme(); };
matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyTheme);
// 検索欄：空のまま押したら、よく使う書き方の早見を出す（「-」で除外などがヘルプの奥にしかなかったため）
(() => {
  const inp = $('#search'), tip = $('#searchTip');
  const upd = () => { tip.hidden = !(document.activeElement === inp && !inp.value); };
  inp.addEventListener('focus', upd);
  inp.addEventListener('input', upd);
  inp.addEventListener('blur', () => setTimeout(upd, 100));
})();
// 設定の「操作」「起動」：戻るボタン・ブラウザで開く
// アーティストのタブに作曲者・作詞者を出すか
// アンインストール（設定の「このアプリについて」）
$('#btnUninstall').onclick = async () => {
  const d = $('#uninstDlg');
  $('#uninstPlan').textContent = '調べています…';
  $('#uninstFolder').checked = false;
  d.showModal();
  let p;
  try { p = await api('/api/uninstall'); } catch (e) { $('#uninstPlan').textContent = e.message; return; }
  const items = [
    ...p.shortcuts.map(s => `ショートカット：${s}`),
    ...(p.claude_desktop.length ? ['Claude Desktop への AI 連携の登録'] : []),
    ...(p.claude_code ? ['Claude Code への AI 連携の登録'] : []),
    ...(p.antigravity ? ['Antigravity CLI への AI 連携の登録'] : []),
  ];
  $('#uninstPlan').innerHTML = `<p>この Kanade（<code>${esc(p.root)}</code>）について、次を外します。</p>`
    + (items.length ? `<ul>${items.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '<p>外すショートカット・登録はありません。</p>')
    + '<p style="font-size:12px">ほかの場所の Kanade のショートカットや登録には触りません。タスクバーにピン留めしているときは、自分で外してください。</p>';
  $('#uninstFolder').disabled = !!p.folder_problem;
  $('#uninstFolderNote').textContent = p.folder_problem || (p.app ? '「消す」を押すと Kanade を閉じて、少ししてからフォルダを消します。' : 'ブラウザで開いているときは、サーバーを止めてからフォルダを消します。');
  $('#uninstCancel').onclick = () => d.close();
  $('#uninstOk').onclick = async () => {
    const folder = $('#uninstFolder').checked;
    if (folder && !(await ask('Kanade のフォルダごと消します。設定・ライブラリ・プレイリストは元に戻せません。よろしいですか？', '消す'))) return;
    try {
      const r = await api('/api/uninstall', { remove_folder: folder });
      d.close();
      const msg = [...r.done, ...r.errors.map(e => '⚠ ' + e)].join('\n') || '外すものはありませんでした';
      toast(r.removing_folder ? msg + '\nKanade を閉じて、フォルダを消します' : msg + '\nKanade のフォルダは残っています。要らなければ、閉じてから自分で消してください', !!r.errors.length);
    } catch (e) { toast(e.message, true); }
  };
};
// スマホ・ほかの PC から使う（家のネットの窓口・QR コード）
async function renderLan(r = null) {
  try { r = r || await api('/api/lan-remote'); } catch (e) { $('#lanErr').textContent = e.message; return; }
  $('#lanOn').checked = r.on;
  $('#lanBox').hidden = !r.on;
  $('#lanHost').innerHTML = r.addresses.length ? r.addresses.map(a => `<option value="${esc(a.host)}">${esc(a.label)}</option>`).join('')
    : '<option value="">家のネットが見つかりません（Wi-Fi・有線につないでください）</option>';
  $('#lanHost').value = r.host || r.addresses[0]?.host || '';
  $('#lanPort').value = r.port;
  $('#lanUrl').textContent = r.running ? r.url : '';
  $('#lanErr').textContent = r.error || (r.on && !r.running ? '窓口を開けていません' : '');
  const cv = $('#lanQr'), g = cv.getContext('2d');
  g.clearRect(0, 0, cv.width, cv.height);
  if (r.running && r.url && window.QrCore) {
    try { QrCore.draw(g, QrCore.encode(r.url, 'M'), { margin: 2, fg: '#000000', bg: '#ffffff' }, cv.width); } catch (e) { console.error(e); }
  }
  cv.style.visibility = r.running ? '' : 'hidden';
  // ゲスト用
  $('#lanGuestOn').checked = r.guest_on;
  $('#lanGuestBox').hidden = !r.guest_on;
  const gurl = r.running ? r.guest_url || '' : '';
  $('#lanGuestUrl').textContent = gurl;
  const gc = $('#lanGuestQr'), gg = gc.getContext('2d');
  gg.clearRect(0, 0, gc.width, gc.height);
  if (gurl && window.QrCore) {
    try { QrCore.draw(gg, QrCore.encode(gurl, 'M'), { margin: 2, fg: '#000000', bg: '#ffffff' }, gc.width); } catch (e) { console.error(e); }
  }
  gc.style.visibility = gurl ? '' : 'hidden';
  $$('#lanGuestPerms [data-gperm]').forEach(c => { c.checked = !!(r.guest_perms || {})[c.dataset.gperm]; });
  $('#lanGuestKinds').innerHTML = '<label class="check"><input type="checkbox" checked disabled> ミュージック</label>'
    + (r.kinds || []).map(([k, n]) => `<label class="check"><input type="checkbox" data-ghide="${esc(k)}"${(r.guest_hide || []).includes(k) ? '' : ' checked'}> ${esc(n)}</label>`).join('');
  // 音楽アプリから使う（Subsonic 互換）
  $('#ssOn').checked = r.subsonic;
  $('#ssBox').hidden = !r.subsonic;
  $('#ssUrl').textContent = r.ss_url || '（場所を選んでください）';
  $('#ssUser').textContent = r.ss_user;
  $('#ssPass').textContent = r.ss_pass;
  // テレビなどから使う（DLNA）
  $('#dlnaOn').checked = r.dlna;
  $('#dlnaBox').hidden = !r.dlna;
  $('#dlnaName').textContent = r.dlna_name;
  $('#dlnaErr').textContent = r.dlna_error || (r.dlna && r.running && !r.dlna_running ? '機器探しに返事できていません' : '');
}
const lanSet = async body => { try { renderLan(await api('/api/lan-remote', body)); } catch (e) { toast(e.message, true); renderLan(); } };
$('#lanOn').onchange = e => lanSet({ on: e.target.checked });
$('#ssOn').onchange = e => lanSet({ subsonic: e.target.checked });
$('#dlnaOn').onchange = async e => {
  if (e.target.checked && !await ask('DLNA には合言葉のしくみがないので、オンのあいだは同じ家のネット（Wi-Fi）につないだ機器なら、どれでも Kanade の曲を見て聴けます（変えることはできません）。オンにしますか？', 'オンにする')) {
    e.target.checked = false; return;
  }
  lanSet({ dlna: e.target.checked });
};
$('#ssNewPass').onclick = async () => { if (await ask('パスワードを作り直しますか？ アプリに入れたパスワードは使えなくなります。', '作り直す')) lanSet({ ss_new_pass: true }); };
$('#ssBox').addEventListener('click', e => {
  const b = e.target.closest('[data-ss-copy]');
  if (b) navigator.clipboard.writeText($('#' + b.dataset.ssCopy).textContent).then(() => toast('コピーしました'));
});
$('#lanApply').onclick = () => lanSet({ host: $('#lanHost').value, port: +$('#lanPort').value });
$('#lanNewKey').onclick = async () => { if (await ask('合言葉を作り直しますか？ 今までの QR コード・URL は使えなくなります。', '作り直す')) lanSet({ new_token: true }); };
$('#lanCopy').onclick = () => navigator.clipboard.writeText($('#lanUrl').textContent).then(() => toast('URL をコピーしました'));
$('#lanGuestOn').onchange = e => lanSet({ guest_on: e.target.checked });
$('#lanGuestNewKey').onclick = async () => { if (await ask('ゲスト用の QR コードを作り直しますか？ 前に渡したゲスト用の QR コード・URL は使えなくなります。', '作り直す')) lanSet({ guest_new_token: true }); };
$('#lanGuestCopy').onclick = () => navigator.clipboard.writeText($('#lanGuestUrl').textContent).then(() => toast('URL をコピーしました'));
$('#lanGuestKinds').addEventListener('change', () => lanSet({ guest_hide: $$('#lanGuestKinds [data-ghide]').filter(c => !c.checked).map(c => c.dataset.ghide) }));
$('#lanGuestPerms').addEventListener('change', e => {
  const c = e.target.closest('[data-gperm]');
  if (c) lanSet({ guest_perms: { [c.dataset.gperm]: c.checked } });
});
// 起動するポート
async function renderPort() {
  try {
    const r = await api('/api/port');
    $('#portInput').value = r.next;
    $('#portNote').textContent = r.next !== r.port ? `次に開いたときから ${r.next}（今は ${r.port}）` : r.port !== r.default ? `ふつうは ${r.default}` : '';
  } catch (e) { $('#portNote').textContent = e.message; }
}
$('#portSave').onclick = async () => {
  const p = +$('#portInput').value;
  try {
    // 画面の設定を控えておく（ブラウザの保存場所はポートごとに分かれるので、新しいポートで開いたときに戻す）
    const data = {};
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith('mp.')) data[k] = localStorage.getItem(k); }
    await api('/api/ui-state', { data });
    const r = await api('/api/port', { port: p });
    renderPort();
    toast(r.next !== r.port ? `次に Kanade を開いたときから、ポート ${r.next} で開きます` : 'ポートは今のままです');
  } catch (e) { toast(e.message, true); }
};
// 起動：Windows にサインインしたら開く・最小化で開く
async function renderAutoStart(r = null) {
  try { r = r || await api('/api/autostart'); } catch (e) { $('#autoStartNote').textContent = '確かめられませんでした：' + e.message; return; }
  api('/api/tray').then(t => { $('#trayClose').checked = t.close; }).catch(() => { });
  $('#autoStart').checked = r.on;
  $('#autoStartMin').checked = r.minimized;
  $('#autoStartMin').disabled = !r.on;
  $('#autoStartNote').textContent = r.stale
    ? 'ほかの場所の Kanade を開く設定になっています。いったん外して付け直すと、この Kanade になります。'
    : 'Windows の「設定 → アプリ → スタートアップ」にも「Kanade」と出ます。そちらで止めてもかまいません。';
}
$('#autoStart').onchange = async e => {
  try { const r = await api('/api/autostart', { on: e.target.checked }); renderAutoStart(r); toast(r.on ? '次から、サインインしたら Kanade を開きます' : '自動で開くのをやめました'); }
  catch (er) { toast(er.message, true); renderAutoStart(); }
};
$('#trayClose').onchange = async e => {
  try { e.target.checked = (await api('/api/tray', { close: e.target.checked })).close; toast(e.target.checked ? '✕ で閉じたらタスクトレイにしまいます' : '✕ で閉じたら終わります'); }
  catch (er) { toast(er.message, true); }
};
$('#autoStartMin').onchange = async e => {
  try { renderAutoStart(await api('/api/autostart', { minimized: e.target.checked })); } catch (er) { toast(er.message, true); }
};
// アーティストのタブの上の切り替えに出すもの（全部は外せない。1つは残す）
for (const [id, key] of [['showAlbumArtist', 'mp.showAlbumArtist'], ['showTrackArtist', 'mp.showTrackArtist'], ['showAlias', 'mp.showAlias'], ['showComposer', 'mp.showComposer'], ['showLyricist', 'mp.showLyricist']]) {
  $('#' + id).onchange = e => {
    const prev = localStorage.getItem(key);
    localStorage.setItem(key, e.target.checked ? '1' : '0');
    if (!Object.values(artistTabVis()).some(Boolean)) {
      if (prev === null) localStorage.removeItem(key); else localStorage.setItem(key, prev);
      e.target.checked = true; toast('どれか1つは出しておいてください');
      return;
    }
    if (S.view === 'artists') render();
  };
}
$('#showBack').onchange = e => { localStorage.setItem('mp.showBack', e.target.checked ? '1' : '0'); updateChrome(); };
$('#btnOpenBrowser').onclick = () => api('/api/open-browser', {}).catch(e => toast(e.message, true));
// 「ブラウザで開く」のリンク：アプリの中ではいつものブラウザで開く（ブラウザで見ているときは、そのまま新しいタブ）
document.addEventListener('click', e => {
  const a = e.target.closest('[data-open-browser]');
  if (!a || !S.app) return;
  e.preventDefault();
  api('/api/open-browser', {}).catch(er => toast(er.message, true));
});
$('#btnCopyUrl').onclick = () => navigator.clipboard.writeText(location.origin + '/').then(() => toast('URL をコピーしました'));
// 整理を開いているあいだの左のメニュー（設定と同じ）
$('#setSide').onclick = e => {
  const b = e.target.closest('[data-ss]');
  if (!b) return;
  const k = b.dataset.ss;
  if (k === 'close') { closeSettings(); return; }
  openSettings(k);
};
// 設定の「このアプリについて」：新しい版があるか（押したときだけ GitHub に聞く）
// ---------- 新しい版があるか（GitHub の Releases に聞く） ----------
const verNum = v => String(v || '').split('.').map(n => parseInt(n, 10) || 0);
const verNewer = (a, b) => { const x = verNum(a), y = verNum(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
async function fetchLatest() {
  const r = await fetch('https://api.github.com/repos/donnma777/kanade-player/releases/latest', { headers: { Accept: 'application/vnd.github+json' } });
  if (!r.ok) throw new Error(`GitHub：${r.status}`);
  const j = await r.json();
  // ZIP を直接落とすリンク（リリースのページには、Kanade.exe の入っていない「Source code」も並んでいてまぎらわしいので）
  const zip = (j.assets || []).find(a => /^Kanade-[\d.]+-win64\.zip$/.test(a.name)) || (j.assets || []).find(a => /win64\.zip$/.test(a.name));
  return { latest: String(j.tag_name || '').replace(/^v/, ''), page: j.html_url || '', zip: zip ? zip.browser_download_url : '', zipName: zip ? zip.name : '' };
}
$('#btnUpdateCheck').onclick = async () => {
  const out = $('#updateResult');
  out.textContent = '確認しています…';
  try {
    const u = await fetchLatest();
    localStorage.setItem('mp.updateInfo', JSON.stringify(u)); localStorage.setItem('mp.updateAt', String(Date.now()));
    out.innerHTML = u.latest && verNewer(u.latest, S.version || '0')
      ? `新しいバージョン <b>${esc(u.latest)}</b> があります。${u.zip ? `<a href="${esc(u.zip)}" target="_blank" rel="noopener">${esc(u.zipName)} をダウンロード ↓</a>（Kanade を閉じて、同じ場所に上書きで展開）・<a href="${esc(u.page)}" target="_blank" rel="noopener">更新内容 ↗</a>` : `<a href="${esc(u.page)}" target="_blank" rel="noopener">ダウンロード ↗</a>（同じ場所に上書きで展開）`}`
      : `最新のバージョンです（${esc(S.version || u.latest)}）`;
    showUpdateNote(u);
  } catch (e) { out.textContent = '確認できませんでした：' + e.message; }
};
// 起動したときに確かめる（1 日 1 回まで。そのあいだは前の答えを使う）。新しい版があれば左下に出す。✕ でその版は出さない
$('#updateAuto').checked = localStorage.getItem('mp.updateAuto') !== '0';
$('#updateAuto').onchange = e => { localStorage.setItem('mp.updateAuto', e.target.checked ? '1' : '0'); if (!e.target.checked) $('#updateNote').hidden = true; };
function showUpdateNote(u) {
  const el = $('#updateNote');
  if (!u || !u.latest || !S.version || !verNewer(u.latest, S.version) || localStorage.getItem('mp.updateSkip') === u.latest || localStorage.getItem('mp.updateAuto') === '0') { el.hidden = true; return; }
  el.innerHTML = `<b>アップデートがあります（${esc(u.latest)}）</b>
    <div class="row">${u.zip ? `<a class="btn" href="${esc(u.zip)}" target="_blank" rel="noopener" title="${esc(u.zipName)}。Kanade を閉じて、同じ場所に上書きで展開してください">ダウンロード ↓</a>` : ''}
      <a href="${esc(u.page)}" target="_blank" rel="noopener">更新内容</a><button class="ghost" data-skip title="このバージョンはもう知らせない">✕</button></div>`;
  el.hidden = false;
  el.querySelector('[data-skip]').onclick = () => { localStorage.setItem('mp.updateSkip', u.latest); el.hidden = true; };
}
async function autoUpdateCheck() {
  if (localStorage.getItem('mp.updateAuto') === '0') return;
  for (let n = 0; !S.version && n < 20; n++) await new Promise(r => setTimeout(r, 500));   // 版を読み終えるまで
  if (!S.version) return;
  let u = null;
  try { u = JSON.parse(localStorage.getItem('mp.updateInfo') || 'null'); } catch { /* 壊れていれば聞き直す */ }
  if (!u || Date.now() - (+localStorage.getItem('mp.updateAt') || 0) > 20 * 3600 * 1000) {
    try { u = await fetchLatest(); localStorage.setItem('mp.updateInfo', JSON.stringify(u)); localStorage.setItem('mp.updateAt', String(Date.now())); }
    catch { return; }   // つながらないときは黙っておく
  }
  showUpdateNote(u);
}
setTimeout(autoUpdateCheck, 5000);
