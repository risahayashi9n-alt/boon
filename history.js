// 腕振りの記録をFirebaseに保存し、グラフで表示する。
// 1st.html が発行する "swing" イベント（detail.added = 増えた回数）を受け取る。
import { firebaseConfig } from "./firebase-config.js";

const SDK = "https://www.gstatic.com/firebasejs/13.5.1";
const SAVE_INTERVAL_MS = 30000; // まとめて保存する間隔
const PAST_DAYS = 7;            // 「いつも」の比較に使う日数
const COLOR = "#eb6834";
const COLOR_AVG = "#6b7280";

const $ = (id) => document.getElementById(id);

// ---- 日付 ----
const pad = (n) => String(n).padStart(2, "0");
const toKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromKey = (key) => {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
};
const addDays = (key, n) => {
  const d = fromKey(key);
  d.setDate(d.getDate() + n);
  return toKey(d);
};
const today = () => toKey(new Date());
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
const shortDate = (key) => `${fromKey(key).getMonth() + 1}/${fromKey(key).getDate()}`;
const longDate = (key) => {
  const d = fromKey(key);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${WEEKDAYS[d.getDay()]}）`;
};
const fmt = (n) => Math.round(n).toLocaleString("ja-JP");

// ---- 状態 ----
let cloud = null;        // Firebaseの準備ができたら { signIn, signOut, add, watch, loadAll }
let user = null;
let mode = "week";       // day / week / month
let endKey = today();    // 表示する期間の最後の日
let shownToday = endKey;
let sample = false;
let recentDays = new Map(); // 直近8日分  日付 -> 24時間分の回数
let periodDays = new Map(); // 表示中の期間
let stopRecent = null;
let stopPeriod = null;
let loading = false;

function setNote(text, isError = false) {
  $("recNote").textContent = text;
  $("recNote").classList.toggle("errText", isError);
}

// ---- 未保存の回数（ページを閉じても消えないよう、ブラウザにも控える） ----
const pendingKey = () => `boon.pending.${user.uid}`;

function readPending() {
  if (!user) return {};
  try {
    return JSON.parse(localStorage.getItem(pendingKey())) || {};
  } catch {
    return {};
  }
}

function addPending(date, hour, n) {
  const pending = readPending();
  pending[date] ??= {};
  pending[date][hour] = (pending[date][hour] || 0) + n;
  localStorage.setItem(pendingKey(), JSON.stringify(pending));
}

function flush() {
  if (!user || !cloud) return;
  const uid = user.uid;
  const pending = readPending();
  if (Object.keys(pending).length === 0) return;
  // 先に控えを消す。オフライン中の保存待ちはFirebaseのSDKが引き継ぐ
  localStorage.removeItem(pendingKey());
  for (const [date, hours] of Object.entries(pending)) {
    cloud.add(uid, date, hours).then(
      () => { if (user?.uid === uid) setNote("保存しました"); },
      (error) => {
        console.error(error);
        if (user?.uid !== uid) return;
        for (const [hour, n] of Object.entries(hours)) addPending(date, hour, n);
        setNote(`保存できませんでした（${error.code || error.message}）。自動でもう一度試します`, true);
        render();
      }
    );
  }
}

// ---- 集計 ----
const emptyHours = () => new Array(24).fill(0);
const sum = (a) => a.reduce((p, c) => p + c, 0);

function toHours(data) {
  const hours = emptyHours();
  for (const [h, n] of Object.entries(data.hours || {})) {
    if (hours[h] !== undefined) hours[h] = n;
  }
  return hours;
}

// 保存済みの記録に未保存分を足して返す。記録のない日は null
function hoursOf(map, key) {
  const saved = map.get(key);
  const extra = sample ? undefined : readPending()[key];
  if (!saved && !extra) return null;
  const hours = saved ? [...saved] : emptyHours();
  for (const [h, n] of Object.entries(extra || {})) hours[h] += n;
  return hours;
}

function periodKeys() {
  if (mode === "day") return [endKey];
  if (mode === "week") return Array.from({ length: 7 }, (_, i) => addDays(endKey, i - 6));
  const d = fromKey(endKey);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  return Array.from({ length: last }, (_, i) => toKey(new Date(d.getFullYear(), d.getMonth(), i + 1)));
}

function movePeriod(direction) {
  if (mode === "day") endKey = addDays(endKey, direction);
  if (mode === "week") endKey = addDays(endKey, direction * 7);
  if (mode === "month") {
    const d = fromKey(endKey);
    endKey = toKey(new Date(d.getFullYear(), d.getMonth() + direction, 1));
  }
  if (endKey > today()) endKey = today();
  watchPeriod();
}

// ---- 見本データ ----
function sampleDays(from, to) {
  const map = new Map();
  for (let key = from; key <= to && key <= today(); key = addDays(key, 1)) {
    let seed = fromKey(key).getTime() / 86400000 | 0;
    const rnd = () => (seed = (seed * 48271 + 11) % 2147483647) / 2147483647;
    rnd();
    const size = 0.6 + rnd() * 0.9;
    const hours = emptyHours().map((_, h) => {
      const base = { 8: 160, 9: 90, 12: 120, 13: 60, 17: 140, 18: 220, 19: 80 }[h] || (h > 6 && h < 22 ? 15 : 0);
      if (key === today() && h > new Date().getHours()) return 0;
      return Math.round(base * size * (0.6 + rnd() * 0.8));
    });
    map.set(key, hours);
  }
  return map;
}

// ---- 読み込み ----
function watchRange(from, to, assign) {
  if (sample) {
    assign(sampleDays(from, to));
    return null;
  }
  if (!user || !cloud) {
    assign(new Map());
    return null;
  }
  return cloud.watch(user.uid, from, to, assign, (error) => {
    console.error(error);
    loading = false;
    setNote(`記録を読み込めませんでした（${error.code || error.message}）`, true);
    render();
  });
}

function watchRecent() {
  stopRecent?.();
  stopRecent = watchRange(addDays(today(), -PAST_DAYS), today(), (map) => {
    recentDays = map;
    render();
  });
}

function watchPeriod() {
  stopPeriod?.();
  const keys = periodKeys();
  loading = true;
  render();
  stopPeriod = watchRange(keys[0], keys[keys.length - 1], (map) => {
    periodDays = map;
    loading = false;
    render();
  });
}

function watchAll() {
  watchRecent();
  watchPeriod();
}

// ---- グラフ部品 ----
const SVG = "http://www.w3.org/2000/svg";
function el(name, attrs = {}, text) {
  const node = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

function niceMax(value) {
  if (value <= 4) return 4;
  const base = 10 ** Math.floor(Math.log10(value));
  // 目盛りが2等分で整数になる値だけを使う
  return [1, 2, 4, 6, 8, 10].map((m) => m * base).find((m) => m >= value && m % 2 === 0);
}

const tip = $("chartTip");
function showTip(x, y, value, label) {
  $("tipValue").textContent = value;
  $("tipLabel").textContent = label;
  tip.hidden = false;
  const half = tip.offsetWidth / 2;
  tip.style.left = `${Math.min(Math.max(x, half + 4), innerWidth - half - 4)}px`;
  tip.style.top = `${Math.max(y - tip.offsetHeight - 8, 4)}px`;
}
const hideTip = () => { tip.hidden = true; };

const RIGHT = 44; // 目盛りの数字の幅
const TOP = 18;
const BOTTOM = 22;

function frame(box, height, max, label) {
  const width = Math.max(box.clientWidth, 200);
  const svg = el("svg", { width, height, viewBox: `0 0 ${width} ${height}`, role: "group", "aria-label": label });
  const plotW = width - RIGHT;
  const plotH = height - TOP - BOTTOM;
  const y = (v) => TOP + plotH * (1 - v / max);
  for (const v of [0, max / 2, max]) {
    svg.append(
      el("line", { x1: 0, x2: plotW, y1: y(v), y2: y(v), stroke: v ? "#e5e7eb" : "#9ca3af" }),
      el("text", { x: plotW + 6, y: y(v) + 4, class: "tick" }, fmt(v))
    );
  }
  return { svg, plotW, y, bottom: TOP + plotH, height };
}

// items: [{ value, tick, name }]
function drawBars(box, items, { height, average, label }) {
  const max = niceMax(Math.max(average || 0, ...items.map((i) => i.value)));
  const f = frame(box, height, max, label);
  const slot = f.plotW / items.length;
  const w = Math.min(24, Math.max(slot - 2, 2));
  items.forEach((item, i) => {
    const x = slot * i + (slot - w) / 2;
    const h = f.bottom - f.y(item.value);
    const g = el("g", { class: "bar", tabindex: 0, role: "img", "aria-label": `${item.name} ${fmt(item.value)}回` });
    if (item.value > 0) {
      const r = Math.min(4, w / 2, h);
      const t = f.bottom - h;
      g.append(el("path", {
        d: `M${x},${f.bottom}V${t + r}Q${x},${t} ${x + r},${t}H${x + w - r}Q${x + w},${t} ${x + w},${t + r}V${f.bottom}Z`,
        fill: COLOR
      }));
    }
    g.append(el("rect", { x: slot * i, y: TOP, width: slot, height: f.bottom - TOP, fill: "transparent" }));
    const show = () => {
      const r = g.getBoundingClientRect();
      const top = f.svg.getBoundingClientRect().top + f.y(item.value);
      showTip(r.left + r.width / 2, top, `${fmt(item.value)}回`, item.name);
    };
    g.addEventListener("pointerenter", show);
    g.addEventListener("pointerdown", show);
    g.addEventListener("pointerleave", hideTip);
    g.addEventListener("focus", show);
    g.addEventListener("blur", hideTip);
    f.svg.append(g);
    if (item.tick) {
      f.svg.append(el("text", { x: slot * (i + 0.5), y: f.height - 6, class: "tick", "text-anchor": "middle" }, item.tick));
    }
  });
  if (average) {
    const y = f.y(average);
    f.svg.append(
      el("line", { x1: 0, x2: f.plotW, y1: y, y2: y, stroke: COLOR_AVG, "stroke-width": 1.5, "stroke-dasharray": "6 4", "pointer-events": "none" }),
      el("text", { x: 2, y: y - 5, class: "refLabel" }, `平均 ${fmt(average)}`)
    );
  }
  box.replaceChildren(f.svg);
}

// 今日の累計と、いつもの累計を重ねる。todayLine / usualLine: [{ t: 時刻, v: 累計 }]
function drawCompare(box, todayLine, usualLine, nowT) {
  const last = (a) => a[a.length - 1];
  const f = frame(box, 170, niceMax(Math.max(last(todayLine).v, last(usualLine).v)), "今日といつもの累計の比較");
  const x = (t) => 4 + (f.plotW - 8) * (t / 24);
  const path = (line) => line.map((p, i) => `${i ? "L" : "M"}${x(p.t)},${f.y(p.v)}`).join("");
  const stroke = { fill: "none", "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" };
  f.svg.append(el("path", { d: path(usualLine), stroke: "#9ca3af", ...stroke }));
  f.svg.append(el("path", { d: path(todayLine), stroke: COLOR, ...stroke }));
  f.svg.append(el("circle", { cx: x(nowT), cy: f.y(at(usualLine, nowT)), r: 4, fill: "#9ca3af", stroke: "#fff", "stroke-width": 2 }));
  f.svg.append(el("circle", { cx: x(nowT), cy: f.y(last(todayLine).v), r: 5, fill: COLOR, stroke: "#fff", "stroke-width": 2 }));
  for (const [t, name, anchor] of [[0, "0:00", "start"], [6, "6:00", "middle"], [12, "12:00", "middle"], [18, "18:00", "middle"], [24, "24:00", "end"]]) {
    f.svg.append(el("text", { x: x(t), y: f.height - 6, class: "tick", "text-anchor": anchor }, name));
  }
  const hair = el("line", { y1: TOP, y2: f.bottom, stroke: "#6b7280", visibility: "hidden" });
  const hit = el("rect", { x: 0, y: TOP, width: f.plotW, height: f.bottom - TOP, fill: "transparent" });
  const move = (e) => {
    const r = f.svg.getBoundingClientRect();
    const t = Math.min(24, Math.max(0, Math.round((e.clientX - r.left - 4) / (f.plotW - 8) * 24)));
    hair.setAttribute("x1", x(t));
    hair.setAttribute("x2", x(t));
    hair.setAttribute("visibility", "visible");
    const own = t <= nowT ? `今日 ${fmt(at(todayLine, t))}回` : "今日 -";
    showTip(r.left + x(t), r.top + TOP, own, `${t}:00まで ／ いつも ${fmt(at(usualLine, t))}回`);
  };
  hit.addEventListener("pointermove", move);
  hit.addEventListener("pointerdown", move);
  hit.addEventListener("pointerleave", () => { hair.setAttribute("visibility", "hidden"); hideTip(); });
  f.svg.append(hair, hit);
  box.replaceChildren(f.svg);
}

// 時刻 t の累計（1時間の中は均等に増えたとみなす）
function at(line, t) {
  const i = line.findIndex((p) => p.t >= t);
  if (i < 0) return line[line.length - 1].v;
  if (i === 0) return line[0].v;
  const [a, b] = [line[i - 1], line[i]];
  return a.v + (b.v - a.v) * (t - a.t) / (b.t - a.t);
}

function cumulative(hours) {
  let total = 0;
  return [{ t: 0, v: 0 }, ...hours.map((n, h) => ({ t: h + 1, v: (total += n) }))];
}

// ---- 表示 ----
function renderPeriod() {
  const keys = periodKeys();
  const todayKey = today();
  let items, average = null;
  if (mode === "day") {
    const hours = hoursOf(periodDays, endKey) || emptyHours();
    items = hours.map((value, h) => ({ value, tick: h % 6 === 0 ? `${h}時` : "", name: `${h}時台` }));
    $("periodStatLabel").textContent = "合計";
    $("periodStat").textContent = fmt(sum(hours));
    $("periodName").textContent = longDate(endKey);
  } else {
    const recorded = [];
    items = keys.map((key) => {
      const hours = hoursOf(periodDays, key);
      const value = hours ? sum(hours) : 0;
      if (value > 0) recorded.push(value);
      const day = fromKey(key).getDate();
      const tick = mode === "week" ? WEEKDAYS[fromKey(key).getDay()] : (day === 1 || day % 5 === 0 ? String(day) : "");
      return { value, tick, name: longDate(key) };
    });
    average = recorded.length ? sum(recorded) / recorded.length : 0;
    $("periodStatLabel").textContent = "1日平均（記録のある日）";
    $("periodStat").textContent = fmt(average);
    $("periodName").textContent = mode === "week"
      ? `${longDate(keys[0]).split("（")[0]}〜${shortDate(endKey)}`
      : `${fromKey(endKey).getFullYear()}年${fromKey(endKey).getMonth() + 1}月`;
  }
  $("nextBtn").disabled = keys[keys.length - 1] >= todayKey;
  $("periodChart").classList.toggle("loading", loading);
  drawBars($("periodChart"), items, { height: 220, label: "腕振り回数の棒グラフ" });

  $("tableHead").textContent = mode === "day" ? "時間" : "日付";
  $("tableBody").replaceChildren(...items.map((item) => {
    const row = document.createElement("tr");
    for (const text of [item.name, `${fmt(item.value)}回`]) {
      const cell = document.createElement("td");
      cell.textContent = text;
      row.append(cell);
    }
    return row;
  }));
  document.querySelectorAll("[data-mode]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.mode === mode));
}

function renderHighlights() {
  const todayKey = today();
  const now = new Date();
  const nowT = now.getHours() + now.getMinutes() / 60;
  const todayHours = hoursOf(recentDays, todayKey) || emptyHours();
  const pastKeys = Array.from({ length: PAST_DAYS }, (_, i) => addDays(todayKey, i - PAST_DAYS));
  const past = pastKeys.map((key) => hoursOf(recentDays, key));
  const recorded = past.filter((h) => h && sum(h) > 0);
  const hasPast = recorded.length > 0;

  $("compareBody").hidden = !hasPast;
  $("weekBody").hidden = !hasPast;
  if (!hasPast) {
    $("compareText").textContent = "昨日までの記録がたまると、今日といつもの比較が表示されます。";
    $("weekText").textContent = "昨日までの記録がたまると、過去7日間の平均が表示されます。";
    return;
  }

  const usual = cumulative(emptyHours().map((_, h) => sum(recorded.map((r) => r[h])) / recorded.length));
  const total = sum(todayHours);
  const todayLine = cumulative(todayHours).filter((p) => p.t < nowT);
  todayLine.push({ t: nowT, v: total });
  const usualNow = at(usual, nowT);
  const diff = total - usualNow;
  $("compareText").textContent = Math.abs(diff) <= Math.max(usualNow * 0.05, 1)
    ? "今のところ、腕振りの回数はいつもと同じくらいです。"
    : `今のところ、腕振りの回数がいつもより${diff > 0 ? "多く" : "少なく"}なっています。`;
  $("todayStat").textContent = fmt(total);
  $("usualStat").textContent = fmt(usualNow);
  drawCompare($("compareChart"), todayLine, usual, nowT);

  const totals = past.map((h) => (h ? sum(h) : 0));
  const average = sum(recorded.map(sum)) / recorded.length;
  $("weekText").textContent = `過去7日間の1日平均は${fmt(average)}回でした（記録のある${recorded.length}日の平均）。`;
  drawBars($("weekChart"), totals.map((value, i) => ({
    value, tick: WEEKDAYS[fromKey(pastKeys[i]).getDay()], name: longDate(pastKeys[i])
  })), { height: 150, average, label: "過去7日間の腕振り回数" });
}

function render() {
  const visible = sample || Boolean(user);
  $("recBody").hidden = !visible;
  $("sampleBanner").hidden = !sample;
  $("sampleBtn").textContent = sample ? "見本を閉じる" : "見本データを見る";
  $("loginBtn").hidden = !cloud;
  $("loginBtn").textContent = user ? "ログアウト" : "Googleでログイン";
  $("userName").textContent = user ? `${user.displayName || user.email || "ログイン中"} の記録` : "";
  $("csvBtn").hidden = sample || !user;
  hideTip();
  if (!visible) return;
  renderPeriod();
  renderHighlights();
}

// ---- CSV ----
async function downloadCsv() {
  $("csvBtn").disabled = true;
  try {
    const days = await cloud.loadAll(user.uid);
    const pending = readPending();
    for (const key of Object.keys(pending)) if (!days.has(key)) days.set(key, emptyHours());
    const lines = ["日付,時,回数"];
    for (const key of [...days.keys()].sort()) {
      hoursOf(days, key).forEach((n, h) => { if (n) lines.push(`${key},${h},${n}`); });
    }
    // 先頭のBOMは、Excelでの文字化けを防ぐため
    const url = URL.createObjectURL(new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `腕振り記録_${today()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    console.error(error);
    setNote(`書き出せませんでした（${error.code || error.message}）`, true);
  } finally {
    $("csvBtn").disabled = false;
  }
}

// ---- Firebase ----
const AUTH_ERRORS = {
  "auth/popup-blocked": "ログイン画面がブロックされました。ポップアップを許可してください",
  "auth/unauthorized-domain": "このサイトはFirebaseの「承認済みドメイン」に登録されていません",
  "auth/operation-not-allowed": "FirebaseでGoogleログインが有効になっていません",
  "auth/configuration-not-found": "FirebaseでAuthenticationが有効になっていません"
};

async function startCloud() {
  if (!firebaseConfig.apiKey || !firebaseConfig.projectId) {
    setNote("クラウド保存は未設定です。firebase-config.js にFirebaseの設定を入れると、記録できるようになります。");
    return;
  }
  const [appSdk, authSdk, db] = await Promise.all(
    ["app", "auth", "firestore"].map((name) => import(`${SDK}/firebase-${name}.js`))
  );
  const app = appSdk.initializeApp(firebaseConfig);
  const auth = authSdk.getAuth(app);
  auth.languageCode = "ja";
  // 通信が切れている間の保存は端末に控え、つながったら自動で送る
  const store = db.initializeFirestore(app, {
    localCache: db.persistentLocalCache({ tabManager: db.persistentMultipleTabManager() })
  });
  const days = (uid) => db.collection(store, "users", uid, "days");
  const toMap = (snap) => new Map(snap.docs.map((d) => [d.id, toHours(d.data())]));

  cloud = {
    signIn: () => authSdk.signInWithPopup(auth, new authSdk.GoogleAuthProvider()),
    signOut: () => authSdk.signOut(auth),
    add(uid, date, hours) {
      // increment を使うので、複数の端末から同時に保存しても回数が失われない
      const added = Object.fromEntries(Object.entries(hours).map(([h, n]) => [h, db.increment(n)]));
      return db.setDoc(db.doc(days(uid), date), {
        date, hours: added, total: db.increment(sum(Object.values(hours))), updatedAt: db.serverTimestamp()
      }, { merge: true });
    },
    watch: (uid, from, to, onDays, onError) => db.onSnapshot(
      db.query(days(uid), db.where("date", ">=", from), db.where("date", "<=", to)),
      (snap) => onDays(toMap(snap)), onError
    ),
    loadAll: async (uid) => toMap(await db.getDocs(days(uid)))
  };

  authSdk.onAuthStateChanged(auth, (next) => {
    user = next;
    setNote(user ? "計測した回数は自動で保存されます" : "ログインすると、計測した回数が保存されます");
    watchAll();
    flush();
  });
}

// ---- 操作 ----
window.addEventListener("swing", (event) => {
  if (!user) return;
  const now = new Date();
  addPending(toKey(now), now.getHours(), event.detail.added);
  if (!sample) render();
});

$("loginBtn").addEventListener("click", async () => {
  try {
    if (user) {
      flush();
      await cloud.signOut();
    } else {
      await cloud.signIn();
    }
  } catch (error) {
    if (["auth/popup-closed-by-user", "auth/cancelled-popup-request"].includes(error.code)) return;
    console.error(error);
    setNote(AUTH_ERRORS[error.code] || `ログインできませんでした（${error.code || error.message}）`, true);
  }
});
$("sampleBtn").addEventListener("click", () => {
  sample = !sample;
  watchAll();
});
$("csvBtn").addEventListener("click", downloadCsv);
$("prevBtn").addEventListener("click", () => movePeriod(-1));
$("nextBtn").addEventListener("click", () => movePeriod(1));
document.querySelectorAll("[data-mode]").forEach((button) => {
  button.addEventListener("click", () => {
    mode = button.dataset.mode;
    endKey = today();
    watchPeriod();
  });
});

setInterval(flush, SAVE_INTERVAL_MS);
document.addEventListener("visibilitychange", () => { if (document.hidden) flush(); });
window.addEventListener("scroll", hideTip, { passive: true });
let lastWidth = 0;
new ResizeObserver(([entry]) => {
  if (Math.abs(entry.contentRect.width - lastWidth) < 1) return;
  lastWidth = entry.contentRect.width;
  render();
}).observe($("records"));

// 日付が変わったら今日の表示に切り替え、比較グラフの現在時刻も進める
setInterval(() => {
  if (today() !== shownToday) {
    if (endKey === shownToday) endKey = today();
    shownToday = today();
    watchAll();
  } else if (tip.hidden) {
    render();
  }
}, 60000);

render();
startCloud().then(render, (error) => {
  console.error(error);
  setNote("記録の保存機能を読み込めませんでした。通信を確認して、ページを再読み込みしてください", true);
});
