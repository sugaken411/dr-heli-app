const GAS_VERSION = "v3.9"; // 🌟 v3.9(2026-12-06): 点検の日別表示(fetch_checklist_day)と、点検記録の修正(update_checklist_record・同じ行を上書き、修正者と日時を記録)を追加。 🌟 v3.8(2026-10-17): 事案の削除(delete_record)を管理者のみにし、管理者本人のログインパスワード再入力で照合。管理者以外は削除依頼(request_delete)で管理者にメール（固定パスワード廃止後、削除ボタンのコードが入力不能になっていた問題の修正）。 🌟 v3.7(2026-10-17): 要請番号を常に文字として保存（枝番付き「18652-1」と枝番なし「18653」が数値・文字に分かれてシートの並べ替えが崩れる問題の修正）。 🌟 v3.6(2026-10-17): DB_日報を見出しの名前で読み書き（列の並べ替え可・足りない列は右端に追加）、機長/整備士/CS・デブリーフィング欄の参照用列を追加、業務種別をマスタ_基本設定で管理（fetch_init/fetch_all_reportsでworkTypesを返す、add_masterにworktype追加）、メール宛先の追加をメールアドレスの見出しで書く、fetch_daily_reportにstaff_only追加。 🌟 v3.5(2026-10-11): 日誌保存をロックで1件ずつ処理（行の重複防止）、タイムライン未送信時に既存を消さない、DB_日報に見出しと参照用の列（F〜M）を追加。 🌟 v3.4(2026-10-07): 通信タイムアウト後の送り直しによる二重登録の防止（submit/submit_checklist/submit_question）、メール送信失敗で保存がエラー扱いになる問題の修正、編集画面用に1件だけ返すfetch_caseを追加。
// v3.3:// 🌟 セキュリティ強化: 全アクション共通の固定パスワード(PIN_ADMIN="9999"、コード上に平文で公開されていた)を廃止。
// 緊急管理者アクセス(emergency_admin_login)も廃止。復旧が必要な場合はスプレッドシートを直接編集する運用に統一。
const GAS_API_URL = "https://script.google.com/macros/s/AKfycbzdmgxL3GL-x7sANo05V4nujuZ9CzKTZIuQ-KMNJlawOAJdcMTMZH37c4S0xdSXRFnr/exec";
const LIBRARY_DB_ID = "17ejBS_Uq6cWxkagnFQknfycbMGnoaV2q7234U5Pwqnc";

// 🌟 認証まわりのヘルパー群
// トークン署名用の秘密鍵はコードに書かず、スクリプトプロパティ(非公開領域)に自動生成して保存する
function getAuthSecret() {
  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty('AUTH_SECRET');
  if (secret) return secret;
  // 🌟 初回生成時に複数リクエストが同時に走ると、それぞれ別のシークレットを生成して
  // 上書きし合い、片方で署名されたトークンが以後ずっと検証不能になる（2026-08-15、実際に発生）。
  // ロックで生成〜保存をアトミックにする。
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    secret = props.getProperty('AUTH_SECRET');
    if (!secret) {
      secret = Utilities.getUuid() + Utilities.getUuid();
      props.setProperty('AUTH_SECRET', secret);
    }
    return secret;
  } finally {
    lock.releaseLock();
  }
}

function bytesToHex(bytes) {
  return bytes.map(b => (b < 0 ? b + 256 : b).toString(16).padStart(2, '0')).join('');
}

function hashPassword(password, salt) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(salt) + String(password));
  return bytesToHex(bytes);
}

function base64UrlEncodeStr(str) {
  return Utilities.base64EncodeWebSafe(str, Utilities.Charset.UTF_8).replace(/=+$/, '');
}

function base64UrlDecodeStr(str) {
  return Utilities.newBlob(Utilities.base64DecodeWebSafe(str)).getDataAsString();
}

function signToken(payloadObj) {
  const payloadB64 = base64UrlEncodeStr(JSON.stringify(payloadObj));
  const sigBytes = Utilities.computeHmacSha256Signature(payloadB64, getAuthSecret());
  const sigB64 = Utilities.base64EncodeWebSafe(sigBytes).replace(/=+$/, '');
  return payloadB64 + '.' + sigB64;
}

// 有効なトークンならペイロード(email/name/isAdmin等)を返す。無効・期限切れならnull
function verifyToken(token) {
  if (!token || token.indexOf('.') === -1) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const payloadB64 = parts[0], sigB64 = parts[1];
  const expectedSigBytes = Utilities.computeHmacSha256Signature(payloadB64, getAuthSecret());
  const expectedSigB64 = Utilities.base64EncodeWebSafe(expectedSigBytes).replace(/=+$/, '');
  if (expectedSigB64 !== sigB64) return null;
  try {
    const payload = JSON.parse(base64UrlDecodeStr(payloadB64));
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch (e) {
    return null;
  }
}


const TYPE_TO_SHEET_MAP = {
 "始業点検": "日常",
 "終業点検": "日常",
 "ME機器": "ME",
 "ナースバック": "ナースバック",
 "ヘリ内": "ヘリ内",
 "ヘリバック": "ヘリバック",
 "待機物品": "待機物品",
 "定期点検": "定期",
 "バックボード貸出": "バックボード" // 🌟 紙の貸出簿をDX化（2026-08-23）。点検マスタ_バックボード/DB_点検_バックボードは既存の空きシート。
 // 「点検マスタ_期限切れ」（薬剤等の使用期限管理）はまだどの運用にも紐付けていない。今後方針が決まればここに追加する。
};


function getSheetFlexible(ss, names) {
 for (let n of names) {
   const s = ss.getSheetByName(n);
   if (s) return s;
 }
 return null;
}


function getDbSheet() {
 return getSheetFlexible(SpreadsheetApp.getActiveSpreadsheet(), ["DB_事案", "事案データベース"]);
}


// 🌟 修正: 「メールアドレス」列ではなく「固定送信先」列から全員宛のリストを取得する
function getMailToList() {
 const ss = SpreadsheetApp.getActiveSpreadsheet();
 const msSheet = getSheetFlexible(ss, ["マスタ_基本設定", "マスタデータ"]);
 if (!msSheet) return "";
 const data = msSheet.getDataRange().getDisplayValues();
 const head = data[0].map(h => String(h).trim());
 const cMail = head.indexOf("固定送信先") !== -1 ? head.indexOf("固定送信先") : 3;
 const emails = [];
 for (let i = 1; i < data.length; i++) {
   const email = String(data[i][cMail]).trim();
   if (email && email.includes("@")) emails.push(email);
 }
 return emails.join(", ");
}


// 🌟 修正: 存在しない「管理者メール」列ではなく「システム管理者」列から取得する
function getAdminMailList() {
 const ss = SpreadsheetApp.getActiveSpreadsheet();
 const msSheet = getSheetFlexible(ss, ["マスタ_基本設定", "マスタデータ"]);
 if (!msSheet) return "";
 const data = msSheet.getDataRange().getDisplayValues();
 const head = data[0].map(h => String(h).trim());
 const cAdmin = head.indexOf("システム管理者") !== -1 ? head.indexOf("システム管理者") : 6;
 const emails = [];
 for (let i = 1; i < data.length; i++) {
   const email = String(data[i][cAdmin]).trim();
   if (email && email.includes("@")) emails.push(email);
 }
 return emails.join(", ");
}


function resolveSheetName(type, isMaster) {
 const base = TYPE_TO_SHEET_MAP[type];
 if (!base) throw new Error(`システムエラー：未定義の点検タイプ「${type}」が要求されました。`);
 return isMaster ? `点検マスタ_${base}` : `DB_点検_${base}`;
}

// 🌟 バックボード貸出簿（2026-09-01新設）: DB_点検_バックボードの各レコード（詳細データJSONに
// "カテゴリ_項目名": 値 の形で保存されている）から、セット番号ごとに最新の状態（貸出中／在庫）を算出する。
// キーを完全一致でなく部分一致（"番号"/"ステータス"/"先"）で拾うのは、点検マスタ側で項目名の文言を
// 多少変えても（例:「バックボードNo.」→「セット番号」）動き続けるようにするため。
function getBackboardLoanStatus_(ss) {
 const sheet = getSheetFlexible(ss, ["DB_点検_バックボード"]);
 if (!sheet) return { outCount: 0, items: [] };
 const d = sheet.getDataRange().getDisplayValues();
 if (d.length < 2) return { outCount: 0, items: [] };
 const head = d[0].map(h => String(h).trim());
 const cDate = head.indexOf("点検日");
 const cTime = head.indexOf("実施時間");
 const cJson = head.indexOf("詳細データJSON");
 if (cJson === -1) return { outCount: 0, items: [] };

 const latestBySet = {};
 for (let i = 1; i < d.length; i++) {
   if (!d[i][cJson]) continue;
   let raw;
   try { raw = JSON.parse(d[i][cJson]); } catch (e) { continue; }
   let setNo = "", status = "", dest = "";
   for (const key in raw) {
     if (key.endsWith("_詳細") || key === "全体特記事項") continue;
     if (key.includes("番号") || key.includes("No")) setNo = String(raw[key]).trim();
     else if (key.includes("ステータス")) status = String(raw[key]).trim();
     else if (key.includes("先") || key.includes("機関名")) dest = String(raw[key]).trim();
   }
   if (!setNo) continue;
   const dateStr = cDate !== -1 ? d[i][cDate] : "";
   const timeStr = cTime !== -1 ? d[i][cTime] : "";
   const sortKey = `${dateStr} ${timeStr}`;
   if (!latestBySet[setNo] || sortKey >= latestBySet[setNo].sortKey) {
     latestBySet[setNo] = { setNo, status, dest, since: dateStr, sortKey };
   }
 }
 const outItems = Object.values(latestBySet)
   .filter(x => x.status.includes("貸出"))
   .map(x => ({ setNo: x.setNo, dest: x.dest, since: x.since }))
   .sort((a, b) => String(a.setNo).localeCompare(String(b.setNo), undefined, { numeric: true }));
 return { outCount: outItems.length, items: outItems };
}


function gasNormalizeDate(dateStr) {
 if (!dateStr) return "";
 var clean = dateStr.split(" ")[0];
 var parts = clean.split(/[\/\-]/);
 if (parts.length === 3) {
   var y = parts[0];
   var m = parts[1].length === 1 ? "0" + parts[1] : parts[1];
   var d = parts[2].length === 1 ? "0" + parts[2] : parts[2];
   return y + "-" + m + "-" + d;
 }
 return clean.replace(/\//g, "-");
}


// 🌟 DB_日報の見出し。アプリが読み書きするのはA〜E列のみ。F列以降は保存のたびに作り直す「参照用」の列で、
// シート上で直接見て・並べ替えて・絞り込めるようにするためのもの（ここを手で直してもアプリには反映されない）
const DAILY_REPORT_HEADERS = ["日付", "ナース(記録者)", "ドクター", "日誌詳細(アプリ用)", "タイムライン(アプリ用)",
  "待機場所(参照用)", "待機理由(参照用)", "要請件数(参照用)", "対応件数(参照用)", "勤務終了(参照用)", "時間外(分)(参照用)", "特記事項(参照用)", "最終更新(参照用)",
  "機長(参照用)", "整備士(参照用)", "CS(参照用)", "デブリーフィング別紙(参照用)", "デブリーフィング記載(参照用)"];
// 参照用の列（日誌詳細とタイムラインから自動で作る列）
const DAILY_REPORT_MIRROR_HEADERS = DAILY_REPORT_HEADERS.slice(5);

// 🌟 DB_日報の列を1行目の見出しの名前で探す（列を並べ替えても正しく読み書きできる）。
// ensure=true の時だけ、足りない見出しを右端に足す（既存の列は動かさない）。
// 見出しに「日付」が無い古いシートは、従来どおり左から決まった並びとみなす。
function dailyReportColMap_(sheet, ensure) {
  const lastCol = Math.max(sheet.getLastColumn(), 1);
  let head = sheet.getRange(1, 1, 1, lastCol).getDisplayValues()[0].map(h => String(h).trim());
  if (head.indexOf(DAILY_REPORT_HEADERS[0]) === -1) {
    if (ensure) sheet.getRange(1, 1, 1, DAILY_REPORT_HEADERS.length).setValues([DAILY_REPORT_HEADERS]);
    head = DAILY_REPORT_HEADERS.slice();
  }
  const missing = DAILY_REPORT_HEADERS.filter(h => head.indexOf(h) === -1);
  if (missing.length && ensure) {
    sheet.getRange(1, head.length + 1, 1, missing.length).setValues([missing]);
    head = head.concat(missing);
  }
  const map = {};
  DAILY_REPORT_HEADERS.forEach(h => { map[h] = head.indexOf(h); });
  return map;
}
// 1行分の配列から、見出し名で値を取り出す（列が無ければ空文字）
function dailyReportCell_(row, map, name) {
  const c = map[name];
  return (c >= 0 && row[c] !== undefined) ? row[c] : "";
}

// 日誌詳細JSON（{"v":2,...}）とタイムラインから参照用の列を作る（見出し名→値）。壊れたデータでも例外にせず空欄にする
function buildDailyReportMirror_(reasonStr, eventsStr) {
  let o = null;
  try { const p = JSON.parse(String(reasonStr || "")); if (p && p.v === 2) o = p; } catch (e) {}
  let ev = [];
  try { const p = JSON.parse(String(eventsStr || "[]")); if (Array.isArray(p)) ev = p; } catch (e) {}
  const missions = ev.filter(x => x && x.cat === "mission").length;
  const cancels = ev.filter(x => x && x.cat === "cancel").length;
  const place = o ? (o.place === "その他" && o.placeOther ? "その他：" + o.placeOther : (o.place || "")) : "";
  const reasons = o ? (o.reasons || []).concat(o.reasonOther ? [o.reasonOther] : []).join("・") : "";
  const req = o && String(o.reqCount || "") !== "" ? o.reqCount : (missions + cancels);
  const resp = o && String(o.respCount || "") !== "" ? o.respCount : missions;
  const endTime = o && /^\d{1,2}:\d{2}$/.test(String(o.endTime || "")) ? o.endTime : "";
  let overtime = "";
  if (endTime) { const t = endTime.split(":"); overtime = Math.max(0, parseInt(t[0], 10) * 60 + parseInt(t[1], 10) - (16 * 60 + 30)); }
  const handover = o ? String(o.handover || "") : (reasonStr && String(reasonStr).charAt(0) !== "{" ? String(reasonStr) : "");
  const updated = Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy/MM/dd HH:mm");
  const vals = {
    "待機場所(参照用)": place, "待機理由(参照用)": reasons, "要請件数(参照用)": req, "対応件数(参照用)": resp,
    "勤務終了(参照用)": endTime ? "'" + endTime : "", "時間外(分)(参照用)": overtime, "特記事項(参照用)": handover, "最終更新(参照用)": updated,
    "機長(参照用)": o ? String(o.pilot || "") : "", "整備士(参照用)": o ? String(o.mechanic || "") : "", "CS(参照用)": o ? String(o.cs || "") : "",
    "デブリーフィング別紙(参照用)": o && o.debriefRef ? "別紙参照" : "", "デブリーフィング記載(参照用)": o ? String(o.debriefNote || "") : ""
  };
  Object.keys(vals).forEach(k => { const v = vals[k]; if (typeof v === "string" && v.charAt(0) !== "'") vals[k] = sanitizeInput(v); });
  return vals;
}

// 参照用の列が空（最終更新が空）の行だけ埋める。列の位置は見出しの名前で探す
function fillDailyReportMirrors_(sheet, d) {
  if (!d.length) return;
  const head = d[0].map(h => String(h).trim());
  const headerOk = DAILY_REPORT_HEADERS.every(h => head.indexOf(h) !== -1);
  const pre = headerOk ? dailyReportColMapFromHead_(head) : null;
  const needs = [];
  if (pre) { for (let i = 1; i < d.length; i++) if (dailyReportCell_(d[i], pre, "日付") && !String(dailyReportCell_(d[i], pre, "最終更新(参照用)") || "").trim()) needs.push(i); }
  if (headerOk && !needs.length) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const map = dailyReportColMap_(sheet, true);
    if (!pre) { for (let i = 1; i < d.length; i++) if (dailyReportCell_(d[i], map, "日付") && !String(dailyReportCell_(d[i], map, "最終更新(参照用)") || "").trim()) needs.push(i); }
    if (!needs.length) return;
    // 1行ずつ書くと遅いため、列ごとに最初〜最後の対象行をまとめて書く（対象外の行は今の値をそのまま書き戻す）
    const first = needs[0], last = needs[needs.length - 1];
    const built = {};
    needs.forEach(i => { built[i] = buildDailyReportMirror_(dailyReportCell_(d[i], map, "日誌詳細(アプリ用)"), dailyReportCell_(d[i], map, "タイムライン(アプリ用)")); });
    DAILY_REPORT_MIRROR_HEADERS.forEach(h => {
      const col = [];
      for (let i = first; i <= last; i++) {
        if (built[i]) { col.push([built[i][h]]); continue; }
        const v = dailyReportCell_(d[i], map, h);
        col.push([/^\d{1,2}:\d{2}$/.test(String(v)) ? "'" + v : sanitizeInput(v)]);
      }
      sheet.getRange(first + 1, map[h] + 1, col.length, 1).setValues(col);
    });
  } finally { lock.releaseLock(); }
}
// 読み込んだ1行目（見出し）から列の位置を作る（シートに書き込まない読み取り専用版）
function dailyReportColMapFromHead_(head) {
  const h = head.map(x => String(x).trim());
  const map = {};
  if (h.indexOf(DAILY_REPORT_HEADERS[0]) === -1) { DAILY_REPORT_HEADERS.forEach((name, i) => { map[name] = i; }); return map; }
  DAILY_REPORT_HEADERS.forEach(name => { map[name] = h.indexOf(name); });
  return map;
}

// 🌟 日報の業務種別に使える色（グラフで見分けやすい10色）。画面側（report/management/admin）も同じ名前で色を決める
const WORK_TYPE_COLOR_NAMES = ["青", "灰", "橙", "濃橙", "ピンク", "紺灰", "青緑", "紫", "緑", "赤"];
// 今までコードに組み込んでいた業務種別（ID・名称・色・マーク）。マスタに初めて追加する時にこの8件を書く
const DEFAULT_WORK_TYPES = [["mission", "ヘリ活動", "青", "🚁"], ["cancel", "キャンセル", "灰", "⚠️"], ["inspection", "始業点検", "橙", "⚙️"], ["inspection_end", "終業点検", "濃橙", "🛠️"],
  ["assistant", "補助者", "ピンク", "🏃"], ["management", "管理業務", "紺灰", "📁"], ["group", "グループ", "青緑", "👥"], ["other", "その他", "紫", "💼"]];

// 🌟 日報の業務種別（マスタ_基本設定の「業務種別」列）。行の順番＝表示順。
// 「業務種別ID」は過去の日報との対応に使う（mission/cancel などは集計に使うため画面側で必ず残す）。空なら名称をIDとして使う。
// 列が無い・空の時は空配列を返し、画面側の既定値を使う
function getWorkTypes_(ss) {
  const sh = getSheetFlexible(ss, ["マスタ_基本設定", "マスタデータ"]);
  if (!sh) return [];
  const d = sh.getDataRange().getDisplayValues();
  const hd = (d[0] || []).map(h => String(h).trim());
  const cName = hd.indexOf("業務種別");
  if (cName === -1) return [];
  const cId = hd.indexOf("業務種別ID"), cColor = hd.indexOf("業務種別色"), cMark = hd.indexOf("業務種別マーク");
  const get = (row, c) => c === -1 ? "" : String(row[c] || "").trim();
  const list = [];
  for (let i = 1; i < d.length; i++) {
    const name = get(d[i], cName);
    if (!name) continue;
    list.push({ id: get(d[i], cId) || name, name: name, color: get(d[i], cColor), mark: get(d[i], cMark) });
  }
  return list;
}

// 🌟 要請番号は常に文字として書く。数字だけの番号はシートが数値に変換し、枝番付き（例 18652-1）は文字のままになるため、
// 並べ替えると数値と文字が別々に固まってしまう。全件を文字にそろえると 18651 → 18652 → 18652-1 → 18653 の順に並ぶ。
function yoseiIdAsText_(val) {
 const str = String(val === undefined || val === null ? "" : val).trim();
 if (!str) return "";
 return "'" + str.replace(/^'+/, "");
}

function sanitizeInput(val) {
 if (typeof val !== "string") return val;
 let str = val.trim();
 if (str.startsWith("=") || str.startsWith("+") || str.startsWith("-") || str.startsWith("@")) {
   return "'" + str;
 }
 return str;
}

// 🌟 index.html の buildPreview() と同じ集計ロジックをメール本文用に移植したもの。
// 処置内容がメールに一切表示されず、代行入力者がメールだけでは完結できないという報告への対応（2026-08-17）。
function buildProcedureSummaryText_(appData) {
 const costItems = [];
 if (appData["往診料"]) costItems.push(appData["往診料"]);
 if (appData["搬送料"]) costItems.push(appData["搬送料"]);
 if (appData["長時間加算"]) costItems.push("長時間加算");
 if (appData["モニター算定時間"]) costItems.push(`モニター(${appData["モニター算定時間"]})`);
 if (appData["経皮的酸素飽和度"]) costItems.push("SpO2");
 if (appData["EtCO2算定"]) costItems.push("EtCO2");
 if (appData["管理料_人工呼吸器"]) costItems.push("人工呼吸器");
 if (appData["管理料_除細動装置"]) costItems.push("除細動装置");
 if (appData["管理料_閉鎖式保育器"]) costItems.push("閉鎖式保育器");
 if (appData["管理料_補助循環装置"]) costItems.push("PCPS等(補助循環)");
 if (appData["管理料_人工心肺装置"]) costItems.push("人工心肺");

 const procs = [];
 ["末梢静脈路_20G", "末梢静脈路_22G", "末梢静脈路_24G", "末梢静脈路_18G", "骨髄路_EZ-IO", "骨髄路_BIG"].forEach(k => {
   if (appData[k]) procs.push(`${k.split('_')[1]}(${String(appData[k]).replace('◯ ', '')})`);
 });
 if (appData["ベニューラ"]) procs.push(`ベニューラ${appData["ベニューラタイプ"] ? "(" + appData["ベニューラタイプ"] + ")" : ""}(${String(appData["ベニューラ"]).replace('◯ ', '')})`);
 if (appData["血液ガス分析"]) procs.push(`血ガス(${appData["血液ガスタイプ"]})`);
 if (appData["気管挿管サイズ"]) procs.push(`気管挿管(ID${appData["気管挿管サイズ"]}mm, ${appData["気管挿管位置"]}cm${appData["カフ上吸引"] ? "カフ吸引あり" : ""})`);
 if (appData["NPPVマスクサイズ"]) procs.push(`NPPV(${appData["NPPVマスクサイズ"]}サイズ)`);
 if (appData["除細動回数"]) procs.push(`除細動(${appData["除細動回数"]}回${appData["除細動パッド"] ? " パッド使用" : ""})`);
 if (appData["経皮ペーシング"]) procs.push(`経皮ペーシング${appData["経皮ペーシングパッド"] ? "(パッド使用)" : ""}`);
 if (appData["胸腔ドレナージ_20Fr"]) procs.push(`胸腔ドレナージ(20Fr:${appData["胸腔ドレナージ_20Fr"]}本)`);
 if (appData["胸腔ドレナージ_28Fr"]) procs.push(`胸腔ドレナージ(28Fr:${appData["胸腔ドレナージ_28Fr"]}本)`);
 if (appData["心嚢穿刺タイプ"]) procs.push(`心嚢穿刺(${appData["心嚢穿刺タイプ"]})`);
 if (appData["胃管挿入サイズ"]) procs.push(`胃管挿入(${appData["胃管挿入サイズ"]}Fr)`);

 const echos = [];
 ["FAST", "心エコー", "大血管エコー", "消化器系エコー", "婦人女性生殖器系エコー", "泌尿器系エコー", "下肢静脈エコー"].forEach(k => {
   if (appData[k]) echos.push(k.replace('エコー', ''));
 });
 if (appData["頸動脈エコー"]) echos.push(`頸動脈(${appData["頸動脈エコー"]})`);
 if (appData["その他エコー"]) echos.push(`その他(${appData["その他エコー"]})`);

 const others = [];
 ["12誘導心電図", "喀痰吸引", "血糖測定", "輪状甲状靭帯", "心膜開窓術", "開胸心マッサージ", "胸腔開放", "止血帯", "サムスリング", "シーネ固定", "バックボード", "頸椎カラー", "保温"].forEach(k => {
   if (appData[k]) others.push(k + (String(appData[k]).startsWith("◯ ") ? String(appData[k]).replace("◯ ", "(") + ")" : ""));
 });
 if (appData["その他外科処置"]) others.push(String(appData["その他外科処置"]).replace(/^◯\s*/, ''));

 let out = `■ 処置・医療機器\n ・ 確保ライン: ${procs.length > 0 ? procs.join(", ") : "なし"}\n ・ エコー: ${echos.length > 0 ? echos.join(", ") : "なし"}\n ・ その他処置: ${others.length > 0 ? others.join(", ") : "なし"}\n ・ 算定・コスト情報: ${costItems.length > 0 ? costItems.join(" / ") : "なし"}\n`;

 const drugList = String(appData["使用薬剤リスト"] || "").split(",").map(s => s.trim()).filter(Boolean);
 if (drugList.length > 0) out += `\n■ 使用薬剤\n ・ ${drugList.join(", ")}\n`;

 // 🌟 酸素・呼吸器・胸骨圧迫の持続時間情報（index.htmlのgetCollectData()内dynText組み立てと同内容）。
 // 以前はこの情報自体がDOM要素IDの取り違えで送信データに一切含まれておらず、メールにも反映されていなかった
 // （2026-08-17報告の不具合）。
 const dynLines = [];
 for (let i = 1; i <= 5; i++) {
   const s = appData[`酸素${i}開始`], e = appData[`酸素${i}終了`];
   if (s || e) dynLines.push(`[酸素] ${appData[`酸素${i}流量`] || "-"}L/min ${appData[`酸素${i}FiO2`] || "-"}% (${s || "--:--"}~${e || "--:--"})`);
 }
 for (let i = 1; i <= 5; i++) {
   const s = appData[`呼吸器${i}開始`], e = appData[`呼吸器${i}終了`];
   if (s || e) dynLines.push(`[呼吸器] FiO2:${appData[`呼吸器${i}流量`] || "-"} PEEP:${appData[`呼吸器${i}FiO2`] || "-"} (${s || "--:--"}~${e || "--:--"})`);
 }
 let cprTotalMin = 0;
 for (let i = 1; i <= 5; i++) {
   const s = appData[`圧迫${i}開始`], e = appData[`圧迫${i}終了`];
   if (s && e) {
     const d1 = new Date(`1970-01-01T${s}`); let d2 = new Date(`1970-01-01T${e}`);
     if (d2 < d1) d2.setDate(d2.getDate() + 1);
     cprTotalMin += Math.floor((d2 - d1) / 60000);
     dynLines.push(`[CPR] (${s}~${e})`);
   }
 }
 if (cprTotalMin > 0) dynLines.push(`(胸骨圧迫トータル: ${cprTotalMin}分)`);
 if (dynLines.length > 0) out += `\n■ 持続・積算情報\n ・ ${dynLines.join("\n ・ ")}\n`;

 return out;
}

// 🌟 submit(新規登録)・send_email(再送)・update_record(上書き保存時の任意送信)で共通のメール本文を組み立てて送信する。
// 3箇所に同じテンプレート文字列を重複させないための共通化（2026-08-17）。
function sendCaseNotificationEmail_(appData, yoseiId, headerLine, subjectSuffix) {
 const bikoSection = appData["備考"] ? `\n■ 備考\n${appData["備考"]}\n` : "";
 // 🌟 セキュリティ強化: 全アクション共通の固定パスワードではなく、「この事案のupdate_statusだけ」に権限を絞った
 // 使い捨てトークンをリンクに埋め込む。漏れてもこの1件のステータス更新以外は一切できない。
 const karteToken = signToken({ purpose: "karte_complete", yoseiId: String(yoseiId), exp: Date.now() + 180 * 24 * 60 * 60 * 1000 });
 const emailBody = `${headerLine}\n-----------------------------------------\n\n■ 基本情報\n ・ 要請番号 : No.${yoseiId}\n ・ 日付 : ${appData["日付"] || ""}\n ・ 出場先 : ${appData["出場先"] || ""}\n ・ 要請区分 : ${appData["要請区分"] || "未選択"}\n ・ Ｄｒ : ${appData["フライトドクター"] || ""} / Ｎｓ : ${appData["フライトナース"] || ""}\n ・ スキーム : ${appData["スキーム選択"] || "未選択"}\n ・ キーワード : ${appData["キーワード"] || "なし"}\n${bikoSection}\n■ 事案概要\n${appData["事案概要"] || "記述なし"}\n\n■ タイムライン\n ・ 要請/依頼: ${appData["要請時刻・施設間搬送依頼時刻"]||"--:--"}  離陸: ${appData["初期離陸時間"]||"--:--"}  着陸: ${appData["最終着陸時間"]||"--:--"}\n ・ 接触: ${appData["接触"]||"--:--"}  病着: ${appData["病着"]||"--:--"}  終了: ${appData["終了"]||"--:--"}\n\n${buildProcedureSummaryText_(appData)}\n■ カルテ完了報告 (本人 or 代行入力の完了報告はこちら)\n${GAS_API_URL}?id=${encodeURIComponent(yoseiId)}&t=${encodeURIComponent(karteToken)}\n\n`;

 let mailTo = getMailToList(); let allEmails = [];
 if (mailTo) allEmails = mailTo.split(",").map(e => e.trim());
 if (appData["追加送信先"]) allEmails = allEmails.concat(String(appData["追加送信先"]).split(","));
 const uniqueEmails = [...new Set(allEmails)].filter(e => e).join(",");
 if (!uniqueEmails) return { sent: false, message: "送信先メールアドレスが設定されていません" };

 try {
   MailApp.sendEmail({ to: uniqueEmails, subject: `【要請 No.${yoseiId}】AW109 ${subjectSuffix}`, body: emailBody });
   return { sent: true };
 } catch (mailErr) {
   return { sent: false, message: "メール送信に失敗しました: " + mailErr.message };
 }
}


// 🌟 送り直し（二重送信）の判定用。画面側が送信ごとに作る識別番号(clientSubmitId)を6時間覚えておき、
// 同じ番号がもう一度届いたら「処理済み」として追加・メール送信をしない。
// 通信タイムアウトは「サーバーは保存済みで、返事だけ届かなかった」場合があり、送り直すと同じ記録が2件できていたため。
// 識別番号のない古い画面からの送信は従来どおり毎回処理する。
function getDuplicateSubmit_(action, clientSubmitId) {
 if (!clientSubmitId) return null;
 return CacheService.getScriptCache().get("submit_" + action + "_" + String(clientSubmitId).slice(0, 80));
}
function rememberSubmit_(action, clientSubmitId, value) {
 if (!clientSubmitId) return;
 CacheService.getScriptCache().put("submit_" + action + "_" + String(clientSubmitId).slice(0, 80), String(value || "1"), 21600);
}

// 🌟 システムデータ内のsysIdだけで行を探す（要請番号では探さない）。新規登録の二重送信判定に使う
function findRowIndexByExactSysId_(data, headers, targetId) {
 const sysIdx = headers.indexOf("システムデータ");
 if (sysIdx === -1 || !targetId) return -1;
 for (let i = 1; i < data.length; i++) {
   if (!data[i][sysIdx]) continue;
   try { if (JSON.parse(data[i][sysIdx]).sysId === targetId) return i + 1; } catch(e) {}
 }
 return -1;
}

function findRowIndexBySysId(data, headers, targetId) {
 const idIdx = headers.indexOf("要請番号");
 const sysIdx = headers.indexOf("システムデータ");
  for (let i = 1; i < data.length; i++) {
   if (sysIdx !== -1 && data[i][sysIdx]) {
     try {
       const sysObj = JSON.parse(data[i][sysIdx]);
       if (sysObj.sysId === targetId) return i + 1;
     } catch(e) {}
   }
   if (idIdx !== -1 && String(data[i][idIdx]).trim() === String(targetId).trim()) {
     return i + 1;
   }
 }
 return -1;
}


function doGet(e) {
 const id = e.parameter.id;
 const authToken = e.parameter.t || "";
 const resetToken = e.parameter.resetToken;
 if (resetToken) return renderResetPasswordPage_(resetToken);
 if (!id) return ContentService.createTextOutput(JSON.stringify({ status: "success", message: "Redirect OK" })).setMimeType(ContentService.MimeType.JSON);
 // 🌟 HTML/JS文字列へ埋め込む値は必ずエスケープする（不正なidやtでコードが注入されないように）
 const escJs = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/'/g, "\\'").replace(/</g, "\\x3c");
 const escHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
 const idSafeHtml = escHtml(id);
 const idSafeJs = escJs(id);
 const tokenSafeJs = escJs(authToken);
  let html = `<!DOCTYPE html>
 <html lang="ja">
 <head>
   <meta charset="utf-8">
   <meta name="viewport" content="width=device-width,initial-scale=1">
   <title>完了報告</title>
   <style>
     body{font-family:sans-serif;background:#f2f2f7;color:#1c1c1e;padding:20px;}
     .card{background:#fff;border-radius:12px;padding:20px;max-width:400px;margin:0 auto;}
     button{width:100%;padding:14px;background:#007aff;color:#fff;border:none;border-radius:8px;font-weight:bold;font-size:16px;margin-top:20px;cursor:pointer;}
     input[type="text"]{width:100%;padding:10px;border:1px solid #ccc;border-radius:6px;margin-top:8px;}
     label{display:block;margin-top:12px;font-weight:bold;}
   </style>
 </head>
 <body>
   <div class="card">
     <h2 style="margin-top:0;">No.${idSafeHtml}<br>カルテ完了報告</h2>
     <label><input type="radio" name="who" value="本人" checked onchange="toggle()"> 本人入力</label>
     <label><input type="radio" name="who" value="代行" onchange="toggle()"> 代行入力</label>
     <div id="kana-box" style="display:none;">
       <input type="text" id="kana" placeholder="代行入力者名">
     </div>
     <button type="button" id="btn" onclick="send()">ステータス更新</button>
     <div id="msg" style="margin-top:16px; font-weight:bold; text-align:center; color:#065f46;"></div>
   </div>
   <script>
     function toggle() {
       document.getElementById("kana-box").style.display = document.querySelector('input[name="who"]:checked').value === "代行" ? "block" : "none";
     }
     function send() {
       const val = document.querySelector('input[name="who"]:checked').value;
       let who = val;
       if(val==="代行"){
         const kana=document.getElementById("kana").value.trim();
         if(!kana) return alert("名前を入力してください");
         who="代行: "+kana;
       }
       document.getElementById("btn").disabled = true;
       document.getElementById("btn").innerText = "送信中...";
       fetch("${GAS_API_URL}", {
         method:"POST",
         headers:{"Content-Type":"text/plain;charset=utf-8"},
         body:JSON.stringify({action:"update_status", password:"${tokenSafeJs}", id:"${idSafeJs}", who:who}),
         redirect:"follow"
       }).then(r=>r.json()).then((j)=>{
         if (j && j.status === "success") {
           document.getElementById("btn").style.display="none";
           document.getElementById("msg").innerText="更新完了。閉じてください。";
         } else {
           document.getElementById("msg").style.color = "#b91c1c";
           document.getElementById("msg").innerText = (j && j.message) ? j.message : "更新に失敗しました。リンクが古い可能性があります。事案検索コンソールから手動で更新してください。";
           document.getElementById("btn").disabled = false;
           document.getElementById("btn").innerText = "ステータス更新";
         }
       }).catch(e=>alert("通信エラー"));
     }
   </script>
 </body>
 </html>`;
 return HtmlService.createHtmlOutput(html);
}

// 🌟 パスワード再設定リンク（メール内URL）から開かれるフォーム。トークンの有効性判定はauth_reset_password側（doPost）で行うため、
// ここではトークンをそのままJSに埋め込んで渡すだけ。confirm()を使わないため、どのブラウザでも動作する。
function renderResetPasswordPage_(resetToken) {
  const html = `<!DOCTYPE html>
 <html lang="ja">
 <head>
   <meta charset="utf-8">
   <meta name="viewport" content="width=device-width,initial-scale=1">
   <title>パスワード再設定</title>
   <style>
     body{font-family:sans-serif;background:#f2f2f7;color:#1c1c1e;padding:20px;}
     .card{background:#fff;border-radius:12px;padding:20px;max-width:400px;margin:0 auto;}
     button{width:100%;padding:14px;background:#007aff;color:#fff;border:none;border-radius:8px;font-weight:bold;font-size:16px;margin-top:20px;cursor:pointer;}
     button:disabled{opacity:0.5;}
     input[type="password"]{width:100%;padding:10px;border:1px solid #ccc;border-radius:6px;margin-top:8px;box-sizing:border-box;}
     label{display:block;margin-top:12px;font-weight:bold;}
   </style>
 </head>
 <body>
   <div class="card">
     <h2 style="margin-top:0;">🔑 パスワード再設定</h2>
     <label>新しいパスワード (4文字以上)<input type="password" id="pw1"></label>
     <label>新しいパスワード (確認)<input type="password" id="pw2"></label>
     <button type="button" id="btn" onclick="send()">パスワードを変更する</button>
     <div id="msg" style="margin-top:16px; font-weight:bold; text-align:center;"></div>
   </div>
   <script>
     function send() {
       const pw1 = document.getElementById("pw1").value;
       const pw2 = document.getElementById("pw2").value;
       const msgEl = document.getElementById("msg");
       msgEl.style.color = "#d32f2f";
       if (pw1.length < 4) { msgEl.innerText = "4文字以上のパスワードを入力してください"; return; }
       if (pw1 !== pw2) { msgEl.innerText = "パスワードが一致しません"; return; }
       document.getElementById("btn").disabled = true;
       document.getElementById("btn").innerText = "送信中...";
       msgEl.innerText = "";
       fetch("${GAS_API_URL}", {
         method: "POST",
         headers: {"Content-Type": "text/plain;charset=utf-8"},
         body: JSON.stringify({ action: "auth_reset_password", token: ${JSON.stringify(resetToken)}, newPassword: pw1 }),
         redirect: "follow"
       }).then(r => r.json()).then(json => {
         if (json.status === "success") {
           document.getElementById("btn").style.display = "none";
           msgEl.style.color = "#2e7d32";
           msgEl.innerText = "パスワードを変更しました。このページを閉じて、新しいパスワードでログインしてください。";
         } else {
           document.getElementById("btn").disabled = false;
           document.getElementById("btn").innerText = "パスワードを変更する";
           msgEl.innerText = json.message || "変更に失敗しました。";
         }
       }).catch(e => {
         document.getElementById("btn").disabled = false;
         document.getElementById("btn").innerText = "パスワードを変更する";
         msgEl.innerText = "通信エラーが発生しました。";
       });
     }
   </script>
 </body>
 </html>`;
  return HtmlService.createHtmlOutput(html);
}

function doPost(e) {
 try {
   const requestData = JSON.parse(e.postData.contents);
   const pass = String(requestData.password);
   const action = requestData.action;
  
   const allowed = [
     "submit", "error_log", "fetch_init", "fetch_daily_report", "save_daily_report",
     "fetch_all_reports", "fetch_library", "fetch_all",
     "fetch_recent_cases", "fetch_debriefings", "submit_debriefing", "update_review_status", "update_status",
     "update_record", "delete_record", "send_email", "add_master", "submit_question",
     "answer_question", "fetch_checklist", "submit_checklist", "fetch_checklist_history",
     "fetch_checklist_status", "delete_checklist_record", "manage_news", "manage_manual", "manage_qa_full",
     "update_library_record", "auth_register", "auth_login", "set_admin_flag",
     "auth_request_reset", "auth_reset_password", "fetch_backboard_status", "fetch_case", "request_delete",
     "fetch_checklist_day", "update_checklist_record"
   ];

   if (!allowed.includes(action)) {
     return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "不明なアクション" })).setMimeType(ContentService.MimeType.JSON);
   }

   if (action === "error_log") {
     const cache = CacheService.getScriptCache();
     const dedupKey = "errlog_" + Utilities.base64Encode(Utilities.newBlob(String(requestData.errorMsg||"") + String(requestData.source||"")).getBytes()).substring(0, 40);
     if (cache.get(dedupKey)) {
       return ContentService.createTextOutput(JSON.stringify({ status: "success", skipped: true })).setMimeType(ContentService.MimeType.JSON);
     }
     cache.put(dedupKey, "1", 180);


     const emails = getAdminMailList();
     if (emails) {
       const nowStr = Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy/MM/dd HH:mm:ss");
       const whoStr = requestData.authName || "不明(PIN利用/未ログイン)";
       MailApp.sendEmail({
         to: emails,
         subject: `【AW109 EMS】システムエラー自動報告`,
         body: `現場の端末でシステムエラーが発生しました。\n\n・発生日時: ${nowStr}\n・画面: ${requestData.source || "不明"}\n・操作者: ${whoStr}\n・内容: ${requestData.errorMsg || "不明なエラー"}\n・ユーザー環境: ${requestData.userAgent || "不明"}\n\nシステムの確認をお願いします。`
       });
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }

   if (action === "auth_register") {
     const email = String(requestData.email || "").trim().toLowerCase();
     const newPassword = String(requestData.newPassword || "");
     if (!email || newPassword.length < 4) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "メールアドレスと4文字以上のパスワードを入力してください" })).setMimeType(ContentService.MimeType.JSON);
     }
     const msSheet = getSheetFlexible(SpreadsheetApp.getActiveSpreadsheet(), ["マスタ_基本設定", "マスタデータ"]);
     if (!msSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "マスタシートが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
     const data = msSheet.getDataRange().getDisplayValues();
     const headers = data[0].map(h => String(h).trim());
     const cMail = headers.indexOf("メールアドレス");
     const cHash = headers.indexOf("パスワードハッシュ");
     const cSalt = headers.indexOf("パスワードソルト");
     if (cMail === -1 || cHash === -1 || cSalt === -1) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "マスタ_基本設定に必要な列（メールアドレス/パスワードハッシュ/パスワードソルト）がありません" })).setMimeType(ContentService.MimeType.JSON);
     }
     let rowIndex = -1;
     for (let i = 1; i < data.length; i++) {
       if (String(data[i][cMail]).trim().toLowerCase() === email) { rowIndex = i + 1; break; }
     }
     if (rowIndex === -1) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "登録されていないメールアドレスです。管理者にマスタ登録を依頼してください" })).setMimeType(ContentService.MimeType.JSON);
     }
     if (data[rowIndex - 1][cHash]) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "このメールアドレスは既に登録済みです。ログインしてください" })).setMimeType(ContentService.MimeType.JSON);
     }
     const salt = Utilities.getUuid();
     const hash = hashPassword(newPassword, salt);
     msSheet.getRange(rowIndex, cSalt + 1).setValue(salt);
     msSheet.getRange(rowIndex, cHash + 1).setValue(hash);
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }

   if (action === "auth_login") {
     const email = String(requestData.email || "").trim().toLowerCase();
     const password = String(requestData.loginPassword || "");
     const msSheet = getSheetFlexible(SpreadsheetApp.getActiveSpreadsheet(), ["マスタ_基本設定", "マスタデータ"]);
     if (!msSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "マスタシートが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
     const data = msSheet.getDataRange().getDisplayValues();
     const headers = data[0].map(h => String(h).trim());
     const cMail = headers.indexOf("メールアドレス");
     const cHash = headers.indexOf("パスワードハッシュ");
     const cSalt = headers.indexOf("パスワードソルト");
     const cName = headers.indexOf("宛先名");
     const cAdmin = headers.indexOf("システム管理者");
     if (cMail === -1 || cHash === -1 || cSalt === -1) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "マスタ_基本設定に必要な列がありません" })).setMimeType(ContentService.MimeType.JSON);
     }
     let found = null;
     for (let i = 1; i < data.length; i++) {
       if (String(data[i][cMail]).trim().toLowerCase() === email) { found = data[i]; break; }
     }
     if (!found || !found[cHash]) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "メールアドレスまたはパスワードが違います" })).setMimeType(ContentService.MimeType.JSON);
     }
     if (hashPassword(password, found[cSalt]) !== found[cHash]) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "メールアドレスまたはパスワードが違います" })).setMimeType(ContentService.MimeType.JSON);
     }
     // 🌟「システム管理者」欄はメールアドレスと同じ行とは限らず、シート内のどこか1行にまとめて入力されていることがあるため、全行から探す
     let isAdmin = false;
     if (cAdmin !== -1) {
       for (let i = 1; i < data.length; i++) {
         if (String(data[i][cAdmin]).split(",").map(s => s.trim().toLowerCase()).includes(email)) { isAdmin = true; break; }
       }
     }
     const name = cName !== -1 && found[cName] ? found[cName] : email;
     const token = signToken({ email: email, name: name, isAdmin: isAdmin, iat: Date.now(), exp: Date.now() + 90 * 24 * 60 * 60 * 1000 });
     return ContentService.createTextOutput(JSON.stringify({ status: "success", token: token, name: name, isAdmin: isAdmin })).setMimeType(ContentService.MimeType.JSON);
   }

   if (action === "auth_request_reset") {
     const email = String(requestData.email || "").trim().toLowerCase();
     if (!email) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "メールアドレスを入力してください" })).setMimeType(ContentService.MimeType.JSON);
     const msSheet = getSheetFlexible(SpreadsheetApp.getActiveSpreadsheet(), ["マスタ_基本設定", "マスタデータ"]);
     if (!msSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "マスタシートが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
     const data = msSheet.getDataRange().getDisplayValues();
     const headers = data[0].map(h => String(h).trim());
     const cMail = headers.indexOf("メールアドレス");
     const cHash = headers.indexOf("パスワードハッシュ");
     const cName = headers.indexOf("宛先名");
     if (cMail === -1 || cHash === -1) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "マスタ_基本設定に必要な列がありません" })).setMimeType(ContentService.MimeType.JSON);
     }
     let found = null;
     for (let i = 1; i < data.length; i++) {
       if (String(data[i][cMail]).trim().toLowerCase() === email) { found = data[i]; break; }
     }
     if (!found) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "登録されていないメールアドレスです。管理者にマスタ登録を依頼してください" })).setMimeType(ContentService.MimeType.JSON);
     }
     if (!found[cHash]) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "このメールアドレスはまだパスワード未設定です。「初めての方」から設定してください" })).setMimeType(ContentService.MimeType.JSON);
     }
     const name = cName !== -1 && found[cName] ? found[cName] : email;
     // 🌟 再設定リンクは30分のみ有効。signToken/verifyTokenの既存インフラを再利用し、専用の秘密情報を新設しない
     const resetToken = signToken({ email: email, purpose: "pwreset", exp: Date.now() + 30 * 60 * 1000 });
     const resetUrl = `${GAS_API_URL}?resetToken=${encodeURIComponent(resetToken)}`;
     MailApp.sendEmail({
       to: email,
       subject: "【AW109 EMS】パスワード再設定のご案内",
       body: `${name} 様\n\nパスワード再設定のリクエストを受け付けました。\n以下のリンクから30分以内に新しいパスワードを設定してください。\n\n${resetUrl}\n\n※このメールに心当たりがない場合は、無視してください。パスワードは変更されません。`
     });
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }

   if (action === "auth_reset_password") {
     const token = String(requestData.token || "");
     const newPassword = String(requestData.newPassword || "");
     const payload = verifyToken(token);
     if (!payload || payload.purpose !== "pwreset") {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "リンクが無効か有効期限が切れています。もう一度パスワード再設定をリクエストしてください。" })).setMimeType(ContentService.MimeType.JSON);
     }
     if (newPassword.length < 4) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "4文字以上のパスワードを入力してください" })).setMimeType(ContentService.MimeType.JSON);
     }
     const email = payload.email;
     const msSheet = getSheetFlexible(SpreadsheetApp.getActiveSpreadsheet(), ["マスタ_基本設定", "マスタデータ"]);
     if (!msSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "マスタシートが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
     const data = msSheet.getDataRange().getDisplayValues();
     const headers = data[0].map(h => String(h).trim());
     const cMail = headers.indexOf("メールアドレス");
     const cHash = headers.indexOf("パスワードハッシュ");
     const cSalt = headers.indexOf("パスワードソルト");
     let rowIndex = -1;
     for (let i = 1; i < data.length; i++) {
       if (String(data[i][cMail]).trim().toLowerCase() === email) { rowIndex = i + 1; break; }
     }
     if (rowIndex === -1) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "対象のアカウントが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
     }
     const salt = Utilities.getUuid();
     const hash = hashPassword(newPassword, salt);
     msSheet.getRange(rowIndex, cSalt + 1).setValue(salt);
     msSheet.getRange(rowIndex, cHash + 1).setValue(hash);
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }

   // 🌟 認証: 全アクション共通の固定パスワードは廃止。署名付きトークンのみ受け付ける。
   // カルテ完了報告リンク用のトークンは「その事案1件のupdate_statusだけ」に権限を絞る。
   let isAdminUser = false;
   let authName = "";
   let karteCompleteCaseId = null;
   const tokenPayload = verifyToken(pass);
   if (!tokenPayload) {
     return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "認証エラー" })).setMimeType(ContentService.MimeType.JSON);
   }
   if (tokenPayload.purpose === "karte_complete") {
     karteCompleteCaseId = String(tokenPayload.yoseiId || "");
   } else {
     isAdminUser = !!tokenPayload.isAdmin;
     authName = tokenPayload.name || tokenPayload.email || "";
   }
   if (karteCompleteCaseId !== null) {
     if (action !== "update_status" || String(requestData.id || "").trim() !== karteCompleteCaseId) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "このリンクではこの操作はできません" })).setMimeType(ContentService.MimeType.JSON);
     }
   }
   if (authName) requestData.authName = authName;

   const ss = SpreadsheetApp.getActiveSpreadsheet();


   if (action === "fetch_daily_report") {
     const targetDate = gasNormalizeDate(requestData.date);
     const forceSync = requestData.force_sync;
    
     let reportData = { recorder: "", doctor: "", hamamachiReason: "", events: [] };
    
     const hSheet = getSheetFlexible(ss, ["DB_日報", "浜町日誌"]);
     if (hSheet) {
       const d = hSheet.getDataRange().getDisplayValues();
       const map = dailyReportColMapFromHead_(d[0] || []);
       for (let i = 1; i < d.length; i++) {
         if (gasNormalizeDate(dailyReportCell_(d[i], map, "日付")) === targetDate) {
           reportData.recorder = dailyReportCell_(d[i], map, "ナース(記録者)");
           reportData.doctor = dailyReportCell_(d[i], map, "ドクター");
           reportData.hamamachiReason = dailyReportCell_(d[i], map, "日誌詳細(アプリ用)");
           try { reportData.events = JSON.parse(dailyReportCell_(d[i], map, "タイムライン(アプリ用)")); } catch(e) { reportData.events = []; }
           if (!Array.isArray(reportData.events)) reportData.events = [];
           break;
         }
       }
     }
     // 🌟 症例登録・デブリーフィングが「その日の日誌の担当者」だけを知りたい時は、事案DBを読まずにすぐ返す（通信を軽くする）
     if (requestData.staff_only) {
       return ContentService.createTextOutput(JSON.stringify({ status: "success", data: reportData })).setMimeType(ContentService.MimeType.JSON);
     }
    
     if (forceSync || reportData.events.length === 0) {
       const dbSheet = getDbSheet();
       if (dbSheet) {
         const d = dbSheet.getDataRange().getDisplayValues();
         const head = d[0].map(h => h.trim());
         const idIdx = head.indexOf("要請番号");
         const dateIdx = head.indexOf("日付");
         const destIdx = head.indexOf("出場先");
         const drIdx = head.indexOf("フライトドクター");
         const nsIdx = head.indexOf("フライトナース");
         const reqTimeIdx = head.indexOf("要請時刻・施設間搬送依頼時刻");
         const takeoffIdx = head.indexOf("初期離陸時間");
         const landIdx = head.indexOf("最終着陸時間");
         const schemeIdx = head.indexOf("スキーム選択");
         const reqTypeIdx = head.indexOf("要請区分");
         const diagIdx = head.indexOf("現場診断");
        
         let autoEvents = [];
         for (let i = 1; i < d.length; i++) {
           if (gasNormalizeDate(d[i][dateIdx]) === targetDate) {
             const caseId = d[i][idIdx] || "未定義";
             const scheme = d[i][schemeIdx] || "";
             const isCancel = scheme.includes("キャンセル");
             const startTime = d[i][takeoffIdx] || d[i][reqTimeIdx] || "08:30";
             const endTime = d[i][landIdx] || "09:30";
             const reqTypeStr = reqTypeIdx !== -1 ? d[i][reqTypeIdx] : "";
             const diagStr = diagIdx !== -1 ? d[i][diagIdx] : "";
            
             const descStr = `【${isCancel ? 'キャンセル' : '実施'}】[${reqTypeStr}] ${d[i][destIdx] || ''} 診断:${diagStr} (Dr:${d[i][drIdx] || '-'}/Ns:${d[i][nsIdx] || '-'})`;
            
             autoEvents.push({
               id: "auto-" + caseId,
               cat: isCancel ? "cancel" : "mission",
               no: caseId,
               start: startTime,
               end: endTime,
               desc: descStr,
               cont: false
             });
            
             if (!reportData.doctor && d[i][drIdx]) reportData.doctor = d[i][drIdx];
             if (!reportData.recorder && d[i][nsIdx]) reportData.recorder = d[i][nsIdx];
           }
         }
        
         if (forceSync) {
           const manualEvents = reportData.events.filter(e => !String(e.id).startsWith("auto-"));
           reportData.events = [...manualEvents, ...autoEvents];
         } else if (reportData.events.length === 0) {
           reportData.events = autoEvents;
         }
       }
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success", data: reportData })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "save_daily_report") {
     const hSheet = getSheetFlexible(ss, ["DB_日報", "浜町日誌"]);
     if (!hSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "日報データベースのシートが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
    
     const targetDate = gasNormalizeDate(requestData.date);
     if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "日付が正しくありません" })).setMimeType(ContentService.MimeType.JSON);
     // 🌟 同じ日を2人が同時に保存しても行が重複しないよう、検索〜書き込みを1件ずつ処理する
     const dailyLock = LockService.getScriptLock();
     dailyLock.waitLock(20000);
     try {
       const map = dailyReportColMap_(hSheet, true);
       const d = hSheet.getDataRange().getDisplayValues();
       let rowIndex = -1;
       for (let i = 1; i < d.length; i++) {
         if (gasNormalizeDate(dailyReportCell_(d[i], map, "日付")) === targetDate) {
           rowIndex = i + 1;
           break;
         }
       }
       // 🌟 タイムラインが送られてこなかった場合は、既存のタイムラインを消さずに残す
       let eventsStr;
       if (Array.isArray(requestData.events)) eventsStr = JSON.stringify(requestData.events);
       else eventsStr = rowIndex !== -1 ? String(dailyReportCell_(d[rowIndex - 1], map, "タイムライン(アプリ用)") || "[]") : "[]";
      
       // 🌟 見出しの名前で列を探して書く。日報の列以外（手で足した列）は今の値をそのまま残す
       const vals = {
         "日付": requestData.date,
         "ナース(記録者)": requestData.recorder,
         "ドクター": requestData.doctor,
         "日誌詳細(アプリ用)": requestData.hamamachiReason,
         "タイムライン(アプリ用)": eventsStr
       };
       Object.keys(vals).forEach(k => { vals[k] = sanitizeInput(vals[k]); });
       Object.assign(vals, buildDailyReportMirror_(requestData.hamamachiReason, eventsStr));
       const width = Math.max(hSheet.getLastColumn(), ...DAILY_REPORT_HEADERS.map(h => map[h] + 1));
       const writeRow = rowIndex !== -1 ? hSheet.getRange(rowIndex, 1, 1, width).getValues()[0] : new Array(width).fill("");
       DAILY_REPORT_HEADERS.forEach(h => { writeRow[map[h]] = vals[h]; });
      
       if (rowIndex !== -1) {
         hSheet.getRange(rowIndex, 1, 1, width).setValues([writeRow]);
       } else {
         hSheet.appendRow(writeRow);
       }
     } finally {
       dailyLock.releaseLock();
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }
// 🌟 統括・業務管理コンソール用：日報データベースの全件取得
   if (action === "fetch_all_reports") {
     const hSheet = getSheetFlexible(ss, ["DB_日報", "浜町日誌"]);
     if (!hSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "日報データベースのシートが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
    
     const d = hSheet.getDataRange().getDisplayValues();
     const map = dailyReportColMapFromHead_(d[0] || []);
     const result = [];
     for (let i = 1; i < d.length; i++) {
       const date = dailyReportCell_(d[i], map, "日付");
       if (!date) continue;
       let events = [];
       try { events = JSON.parse(dailyReportCell_(d[i], map, "タイムライン(アプリ用)")); } catch(e) { events = []; }
       if (!Array.isArray(events)) events = [];
       result.push({
         date: date,
         recorder: dailyReportCell_(d[i], map, "ナース(記録者)"),
         doctor: dailyReportCell_(d[i], map, "ドクター"),
         reason: dailyReportCell_(d[i], map, "日誌詳細(アプリ用)"),
         events: events
       });
     }
     // 🌟 参照用の列（F〜M）が空の行だけ埋める（導入時の一括作成と、シートを手で直した行の補完）。失敗しても一覧の取得は止めない
     try { fillDailyReportMirrors_(hSheet, d); } catch (mirrorErr) {}
     return ContentService.createTextOutput(JSON.stringify({ status: "success", data: result, workTypes: getWorkTypes_(ss) })).setMimeType(ContentService.MimeType.JSON);
   }
   if (action === "fetch_init") {
     let mastersData = { dest: [], dr: [], ns: [], mailOptions: [], phrases: [], diagnosis: [], keyword: [], extAffil: [], extStaff: [], pilot: [], mechanic: [], cs: [], drugs: [] };

     const drugSheet = getSheetFlexible(ss, ["マスタ_処置項目"]);
     if (drugSheet) {
       const dd = drugSheet.getDataRange().getDisplayValues();
       for (let i = 1; i < dd.length; i++) {
         const name = String(dd[i][0]).trim();
         if (name) mastersData.drugs.push(name);
       }
     }

     const msSheet = getSheetFlexible(ss, ["マスタ_基本設定", "マスタデータ"]);
     if (msSheet) {
       const d = msSheet.getDataRange().getDisplayValues();
       const hd = d[0].map(h => String(h).trim());
      
       const col = (name, fallback) => hd.indexOf(name) !== -1 ? hd.indexOf(name) : fallback;
      
       // 🌟 ご提示いただいたマスタの項目並びに完全一致するフォールバック
       const cDest = col("出場先", 0);
       const cDr = col("フライトドクター", 1);
       const cNs = col("フライトナース", 2);
       const cMailName = col("宛先名", 4);
       const cMail = col("メールアドレス", 5);
       const cPhrase = col("キャンセル理由", 8);
       const cExtAffil = col("外部所属", 9);
       const cExtStaff = col("外部スタッフ", 10);
       const cPilot = col("機長", 11);
       const cMech = col("整備士", 12);
       const cCs = col("CS", 13);
       const cDiag = col("現場診断", 14);
       const cKey = col("キーワード", 15);


       for(let i=1; i<d.length; i++) {
         if (d[i][cDest]) mastersData.dest.push(String(d[i][cDest]).trim());
         if (d[i][cDr]) mastersData.dr.push(String(d[i][cDr]).trim());
         if (d[i][cNs]) mastersData.ns.push(String(d[i][cNs]).trim());
         if (d[i][cMailName] && d[i][cMail]) mastersData.mailOptions.push({ name: String(d[i][cMailName]).trim(), email: String(d[i][cMail]).trim() });
         if (d[i][cPhrase]) mastersData.phrases.push(String(d[i][cPhrase]).trim());
         if (d[i][cExtAffil]) mastersData.extAffil.push(String(d[i][cExtAffil]).trim());
         if (d[i][cExtStaff]) mastersData.extStaff.push(String(d[i][cExtStaff]).trim());
         if (d[i][cPilot]) mastersData.pilot.push(String(d[i][cPilot]).trim());
         if (d[i][cMech]) mastersData.mechanic.push(String(d[i][cMech]).trim());
         if (d[i][cCs]) mastersData.cs.push(String(d[i][cCs]).trim());
         if (d[i][cDiag]) mastersData.diagnosis.push(String(d[i][cDiag]).trim());
         if (d[i][cKey]) mastersData.keyword.push(String(d[i][cKey]).trim());
       }
      
       mastersData.extAffil = [...new Set(mastersData.extAffil)];
       mastersData.extStaff = [...new Set(mastersData.extStaff)];
       mastersData.pilot = [...new Set(mastersData.pilot)];
       mastersData.mechanic = [...new Set(mastersData.mechanic)];
       mastersData.cs = [...new Set(mastersData.cs)];
       mastersData.diagnosis = [...new Set(mastersData.diagnosis)];
       mastersData.keyword = [...new Set(mastersData.keyword)];
     }
     mastersData.workTypes = getWorkTypes_(ss);
    
     let qaData = [], manuals = [], alerts = [], newsData = [];
     const appName = requestData.app_name || "不明";


     const newsSheet = getSheetFlexible(ss, ["DB_お知らせ", "お知らせデータベース"]);
     if (newsSheet) {
       const nd = newsSheet.getDataRange().getDisplayValues();
       for (let i = 1; i < nd.length; i++) {
         if (nd[i][0]) {
           if (appName === "管理" || String(nd[i][4]).trim() !== "非公開") {
             newsData.push({
               rowIdx: i + 1,
               date: String(nd[i][0]).trim(), category: String(nd[i][1]).trim(),
               title: String(nd[i][2]).trim(), content: String(nd[i][3]).trim(),
               status: String(nd[i][4]).trim()
             });
           }
         }
       }
       if (appName !== "管理") newsData.reverse();
     }


     const qaSheet = getSheetFlexible(ss, ["DB_QA", "Q&Aデータベース"]);
     if (qaSheet) {
       const d = qaSheet.getDataRange().getDisplayValues();
       for(let i=1; i<d.length; i++) {
         if (d[i][3] === "◯" || appName === "管理") {
           qaData.push({ rowIdx: i + 1, date: String(d[i][0]).trim(), q: String(d[i][1]).trim(), a: String(d[i][2]).trim(), status: String(d[i][3]).trim(), source: String(d[i][4]||"不明").trim(), target: String(d[i][5]||"").trim() });
         }
       }
     }
    
     const mSheet = getSheetFlexible(ss, ["システム_取扱説明書", "マスタ_取扱説明書", "取扱説明書_現場", "取扱説明書_検索"]);
     if (mSheet) {
       const d = mSheet.getDataRange().getDisplayValues();
       for(let i=1; i<d.length; i++) {
         if (String(d[i][1]).trim() !== "") {
           const target = String(d[i][4] || "全て").trim();
           if (target === "" || target.includes("全て") || target.includes(appName) || appName === "管理") {
             manuals.push({ rowIdx: i + 1, title: String(d[i][1]).trim(), text: String(d[i][2]).trim(), target: target });
           }
         }
       }
     }
    
     let backboardStatus = { outCount: 0, items: [] };
     if (appName === "ポータル") {
       backboardStatus = getBackboardLoanStatus_(ss);
       const dbSheet = getDbSheet();
       if (dbSheet) {
         const d = dbSheet.getDataRange().getDisplayValues();
         const statusIdx = d[0].indexOf("ステータス");
         let uncompletedCount = 0;
         for(let i=1; i<d.length; i++) { if(d[i][statusIdx] && d[i][statusIdx].includes("未完了")) uncompletedCount++; }
         if (uncompletedCount > 0) alerts.push({ type: "warning", text: `⚠️ カルテ未完了の事案が ${uncompletedCount} 件あります。[ココをクリックして処理]`, count: uncompletedCount });
       }
      
       const now = new Date(); const date = now.getDate(); const dayOfWeek = now.getDay();
       if (dayOfWeek === 2 && date <= 7) alerts.push({ type: "warning", text: `🗓️ 【本日は第1火曜です】モナール点検・シリンジポンプ交換を実施してください。` });
       if (dayOfWeek === 3 && date >= 8 && date <= 14) alerts.push({ type: "warning", text: `🗓️ 【本日は第2水曜です】除細動器(フィリップス小型)の点検を実施してください。` });


       const limit30 = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
       const allSheets = ss.getSheets();
       allSheets.forEach(sheet => {
         const sName = sheet.getName();
         if(sName.startsWith("点検マスタ_") || sName.includes("点検マスタ")) {
           const d = sheet.getDataRange().getDisplayValues();
           if(d.length > 0) {
             const expIdx = d[0].indexOf("有効期限");
             if(expIdx !== -1) {
               for(let i=1; i<d.length; i++) {
                 let expStr = String(d[i][expIdx]).trim();
                 if(expStr) {
                   let expDate = new Date(expStr.replace(/[\/\.-]/g, '/'));
                   if(!isNaN(expDate.getTime())) {
                     if (expDate < now) alerts.push({ type: "error", text: `🚨 【期限切れ】${sName.replace('点検マスタ_','')}の「${d[i][1]}」の有効期限が切れています！(${expStr})` });
                     else if (expDate <= limit30) alerts.push({ type: "warning", text: `⚠️ 【期限間近】${sName.replace('点検マスタ_','')}の「${d[i][1]}」の期限が近づいています(${expStr}まで)` });
                   }
                 }
               }
             }
           }
         }
       });
     }
    
     return ContentService.createTextOutput(JSON.stringify({ status: "success", masters: mastersData, qa: qaData, manuals: manuals, alerts: alerts, news: newsData, backboard: backboardStatus, gasVersion: GAS_VERSION })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "manage_news") {
     if (!isAdminUser) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "管理者権限が必要です" })).setMimeType(ContentService.MimeType.JSON);
     const sheet = getSheetFlexible(ss, ["DB_お知らせ", "お知らせデータベース"]);
     if (!sheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "シートが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
    
     const { sub_action, rowIdx, data } = requestData;
     if (sub_action === "add") {
       sheet.appendRow([data.date, data.category, data.title, data.content, data.status].map(sanitizeInput));
     } else if (sub_action === "update") {
       sheet.getRange(rowIdx, 1, 1, 5).setValues([[data.date, data.category, data.title, data.content, data.status].map(sanitizeInput)]);
     } else if (sub_action === "delete") {
       sheet.deleteRow(rowIdx);
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "manage_manual") {
     if (!isAdminUser) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "管理者権限が必要です" })).setMimeType(ContentService.MimeType.JSON);
     const sheet = getSheetFlexible(ss, ["システム_取扱説明書", "マスタ_取扱説明書", "取扱説明書_現場", "取扱説明書_検索"]);
     if (!sheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "シートが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
    
     const { sub_action, rowIdx, data } = requestData;
     if (sub_action === "add") {
       sheet.appendRow(["", data.title, data.text, "", data.target].map(sanitizeInput));
     } else if (sub_action === "update") {
       const currentVals = sheet.getRange(rowIdx, 1, 1, sheet.getLastColumn()).getValues()[0];
       currentVals[1] = sanitizeInput(data.title);
       currentVals[2] = sanitizeInput(data.text);
       currentVals[4] = sanitizeInput(data.target);
       sheet.getRange(rowIdx, 1, 1, currentVals.length).setValues([currentVals]);
     } else if (sub_action === "delete") {
       sheet.deleteRow(rowIdx);
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "manage_qa_full") {
     if (!isAdminUser) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "管理者権限が必要です" })).setMimeType(ContentService.MimeType.JSON);
     const sheet = getSheetFlexible(ss, ["DB_QA", "Q&Aデータベース"]);
     if (!sheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "シートが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
    
     const { sub_action, rowIdx, data } = requestData;
     if (sub_action === "update") {
       sheet.getRange(rowIdx, 1, 1, 6).setValues([[data.date, data.q, data.a, data.status, data.source, data.target].map(sanitizeInput)]);
     } else if (sub_action === "delete") {
       sheet.deleteRow(rowIdx);
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "add_master") {
     const msSheet = getSheetFlexible(ss, ["マスタ_基本設定", "マスタデータ"]);
     if(!msSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "マスタシートが存在しません" })).setMimeType(ContentService.MimeType.JSON);
    
     const type = requestData.type; const val1 = requestData.val1; const val2 = requestData.val2 || "";
    
     const head = msSheet.getRange(1, 1, 1, msSheet.getLastColumn()).getValues()[0].map(h => String(h).trim());
     const col = (name, fallback) => head.indexOf(name) !== -1 ? head.indexOf(name) + 1 : fallback;


     // 🌟 ご提示いただいたマスタの項目並びに完全一致するフォールバック
     let colIdx = 1; let writeVals = [val1];
     if (type === 'dest') colIdx = col("出場先", 1);
     else if (type === 'dr') colIdx = col("フライトドクター", 2);
     else if (type === 'ns') colIdx = col("フライトナース", 3);
     else if (type === 'mail') colIdx = col("宛先名", 5);
     else if (type === 'ext_affil') colIdx = col("外部所属", 10);
     else if (type === 'ext_staff') colIdx = col("外部スタッフ", 11);
     else if (type === 'pilot') colIdx = col("機長", 12);
     else if (type === 'mechanic') colIdx = col("整備士", 13);
     else if (type === 'cs') colIdx = col("CS", 14);
     else if (type === 'diagnosis') colIdx = col("現場診断", 15);
     else if (type === 'keyword') colIdx = col("キーワード", 16);
     else if (type === 'worktype') {
       // 🌟 日報の業務種別：名称・色・マークを、それぞれの見出しの列に書く（見出しが無ければ右端に足す）
       const color = String(requestData.color || "").trim();
       if (color && WORK_TYPE_COLOR_NAMES.indexOf(color) === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "業務種別の色が正しくありません" })).setMimeType(ContentService.MimeType.JSON);
       const mark = String(requestData.mark || "").trim().slice(0, 4);
       const need = ["業務種別ID", "業務種別", "業務種別色", "業務種別マーク"].filter(h => head.indexOf(h) === -1);
       if (need.length) { msSheet.getRange(1, head.length + 1, 1, need.length).setValues([need]); need.forEach(h => head.push(h)); }
       const cName = head.indexOf("業務種別") + 1;
       const nameData = msSheet.getRange(1, cName, msSheet.getLastRow() || 1).getDisplayValues();
       let row = 2;
       for (let i = nameData.length - 1; i >= 0; i--) { if (nameData[i][0] !== "") { row = i + 2; break; } }
       // 業務種別がまだ1つも無い時は、今までの8種別を先に書いてから追加する（追加した1件だけにならないように）
       if (row <= 2) {
         DEFAULT_WORK_TYPES.forEach((w, i) => {
           msSheet.getRange(2 + i, head.indexOf("業務種別ID") + 1).setValue(w[0]);
           msSheet.getRange(2 + i, cName).setValue(w[1]);
           msSheet.getRange(2 + i, head.indexOf("業務種別色") + 1).setValue(w[2]);
           msSheet.getRange(2 + i, head.indexOf("業務種別マーク") + 1).setValue(w[3]);
         });
         row = 2 + DEFAULT_WORK_TYPES.length;
       }
       msSheet.getRange(row, cName).setValue(sanitizeInput(String(val1)));
       msSheet.getRange(row, head.indexOf("業務種別色") + 1).setValue(color);
       msSheet.getRange(row, head.indexOf("業務種別マーク") + 1).setValue(sanitizeInput(mark));
       return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
     }
    
     const colData = msSheet.getRange(1, colIdx, msSheet.getLastRow() || 1).getDisplayValues();
     let insertRow = 2;
     for(let i=colData.length-1; i>=0; i--) {
       if(colData[i][0] !== "") { insertRow = i+2; break; }
     }
     msSheet.getRange(insertRow, colIdx, 1, writeVals.length).setValues([writeVals.map(sanitizeInput)]);
     // 🌟 メールアドレスは「宛先名」の隣と決め打ちせず、見出しの列に同じ行で書く（マスタの列を並べ替えても崩れない）
     if (type === 'mail') msSheet.getRange(insertRow, col("メールアドレス", colIdx + 1)).setValue(sanitizeInput(String(val2)));
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "set_admin_flag") {
     // 🌟 管理者権限の付与・剥奪。誤操作の影響が大きいため管理者本人のみ実行可能にする
     if (!isAdminUser) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "管理者権限が必要です" })).setMimeType(ContentService.MimeType.JSON);
     const msSheet = getSheetFlexible(ss, ["マスタ_基本設定", "マスタデータ"]);
     if (!msSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "マスタシートが見つかりません" })).setMimeType(ContentService.MimeType.JSON);

     const email = String(requestData.email || "").trim().toLowerCase();
     const makeAdmin = !!requestData.isAdmin;
     if (!email) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "メールアドレスを指定してください" })).setMimeType(ContentService.MimeType.JSON);

     const d = msSheet.getDataRange().getDisplayValues();
     const head = d[0].map(h => String(h).trim());
     const cMail = head.indexOf("メールアドレス");
     const cAdmin = head.indexOf("システム管理者");
     if (cMail === -1 || cAdmin === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "マスタ_基本設定に必要な列（メールアドレス/システム管理者）がありません" })).setMimeType(ContentService.MimeType.JSON);

     let rowIndex = -1;
     for (let i = 1; i < d.length; i++) {
       if (String(d[i][cMail]).trim().toLowerCase() === email) { rowIndex = i + 1; break; }
     }
     if (rowIndex === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "登録されていないメールアドレスです。先に「メール送信先」マスタへの追加が必要です" })).setMimeType(ContentService.MimeType.JSON);

     // 🌟 このメールアドレス自身の行の「システム管理者」列に自分のメールを書く/消すだけにする。
     // auth_login側は全行のシステム管理者列をカンマ区切りで走査するため、この行の値だけ変えれば十分。
     msSheet.getRange(rowIndex, cAdmin + 1).setValue(makeAdmin ? email : "");
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "fetch_checklist_status") {
     const types = Object.keys(TYPE_TO_SHEET_MAP);
     let targetDateStr = requestData.date;
     if (!targetDateStr) { targetDateStr = Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy-MM-dd"); }
     const targetDash = targetDateStr.replace(/\//g, "-");
     const targetSlash = targetDateStr.replace(/-/g, "/");
    
     let statusMap = {};
     types.forEach(t => {
       statusMap[t] = false;
       let sheetName = resolveSheetName(t, false);
       let dbSheet = ss.getSheetByName(sheetName);
       if(dbSheet) {
         const d = dbSheet.getDataRange().getDisplayValues();
         const head = d[0].map(h => String(h).trim());
         const dateIdx = head.indexOf("点検日");
         const jsonIdx = head.indexOf("詳細データJSON");


         if(dateIdx !== -1 && jsonIdx !== -1) {
           for(let i = d.length - 1; i > 0; i--) {
             if(d[i][dateIdx] === targetDash || d[i][dateIdx] === targetSlash) {
               if (t === "始業点検" || t === "終業点検") {
                 if (String(d[i][jsonIdx]).includes(t)) { statusMap[t] = true; break; }
               } else {
                 statusMap[t] = true; break;
               }
             }
           }
         }
       }
     });
     return ContentService.createTextOutput(JSON.stringify({ status: "success", data: statusMap })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "delete_checklist_record") {
     const typeName = requestData.type || "ME機器";
     let sheetName = resolveSheetName(typeName, false);
     let dbSheet = ss.getSheetByName(sheetName);
     if (!dbSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: `データ保存シート(${sheetName})が見つかりません。` })).setMimeType(ContentService.MimeType.JSON);
    
     const targetId = requestData.id;
     const data = dbSheet.getDataRange().getDisplayValues();
     const head = data[0].map(h => String(h).trim());
     const idIdx = head.indexOf("点検ID");
    
     if(idIdx === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "シートに「点検ID」列が存在しません。" })).setMimeType(ContentService.MimeType.JSON);


     let rowIndex = -1;
     for (let i = 1; i < data.length; i++) {
       if (String(data[i][idIdx]).trim() === String(targetId).trim()) { rowIndex = i + 1; break; }
     }
     if (rowIndex === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "対象レコードが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
    
     dbSheet.deleteRow(rowIndex);
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "fetch_backboard_status") {
     const status = getBackboardLoanStatus_(ss);
     return ContentService.createTextOutput(JSON.stringify({ status: "success", outCount: status.outCount, items: status.items })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "fetch_checklist") {
     const typeName = requestData.type || "ME機器";
     let sheetName = resolveSheetName(typeName, true);
     let clSheet = ss.getSheetByName(sheetName);
     if (!clSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: `マスタシート(${sheetName})が見つかりません。` })).setMimeType(ContentService.MimeType.JSON);
    
     const d = clSheet.getDataRange().getDisplayValues();
     let items = [];
     if(d.length > 1) {
       const head = d[0].map(h => String(h).trim());
       const catIdx = head.indexOf("大分類");
       const subIdx = head.indexOf("小分類"); // 🌟 実際のマスタシートの列名は「小分類」。以前は「中分類」を探しており、
       // 小分類列が存在するシート（点検マスタ_ME等）でも常にヒットせず、小分類グルーピングが機能していなかった（2026-08-23修正）。
       const nameIdx = head.indexOf("点検項目");
       const constIdx = head.indexOf("定数");
       const typeIdx = head.indexOf("入力タイプ");
       const paramIdx = head.indexOf("選択肢・桁数"); // 🌟 種類とパラメータを分離（2026-09-01）。旧「入力タイプ」列に
       // "数値:3"のように全部詰め込む方式は、コードを読まないと分からず誤字によるフォールバック事故も起きやすかった。
       // マスタ上は「入力タイプ」＝種類（◯/✕・数値・自由記載・選択式、プルダウン制限）、「選択肢・桁数」＝パラメータの
       // 2列に分け、ここで従来のchecklist.html向け文字列表現に組み立て直して互換性を保つ（クライアント側は無改修）。
       const reqIdx = head.indexOf("必須");
       const orderIdx = head.indexOf("表示順");


       if(catIdx === -1 || nameIdx === -1) {
         return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "マスタに必須列（大分類、点検項目）が存在しません。" })).setMimeType(ContentService.MimeType.JSON);
       }


       for(let i=1; i<d.length; i++) {
         if(d[i][nameIdx]) {
           const rawType = typeIdx !== -1 ? String(d[i][typeIdx] || "◯/✕").trim() : "◯/✕";
           const rawParam = paramIdx !== -1 ? String(d[i][paramIdx] || "").trim() : "";
           let inputType = rawType;
           if (rawType === "数値") inputType = rawParam ? `数値:${rawParam}` : "数値";
           else if (rawType === "選択式") inputType = rawParam ? `選択式:${rawParam}` : "◯/✕"; // 選択肢未設定の選択式は事故防止で◯/✕にフォールバック
           else if (rawType === "自由記載" || rawType === "自由記述") inputType = "自由記述";
           items.push({
             category: d[i][catIdx] || "",
             subCategory: subIdx !== -1 ? d[i][subIdx] : "",
             name: d[i][nameIdx] || "",
             constant: constIdx !== -1 ? d[i][constIdx] : "",
             inputType: inputType,
             required: reqIdx !== -1 ? String(d[i][reqIdx]).toUpperCase() === "TRUE" : false,
             order: orderIdx !== -1 ? (Number(d[i][orderIdx]) || 99) : 99
           });
         }
       }
     }
     items.sort((a, b) => a.order - b.order);
    
     let nsList = [];
     const msSheet = getSheetFlexible(ss, ["マスタ_基本設定", "マスタデータ"]);
     if (msSheet) {
       const md = msSheet.getDataRange().getDisplayValues();
       const mHead = md[0].map(h => String(h).trim());
       const cNs = mHead.indexOf("フライトナース") !== -1 ? mHead.indexOf("フライトナース") : 2;
       for(let i=1; i<md.length; i++) { if(md[i][cNs]) nsList.push(md[i][cNs]); }
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success", items: items, nsList: nsList })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "submit_checklist") {
     const typeName = requestData.type || "ME機器";
     let sheetName = resolveSheetName(typeName, false);
     let dbSheet = ss.getSheetByName(sheetName);
     if (!dbSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: `データ保存シート(${sheetName})が見つかりません。` })).setMimeType(ContentService.MimeType.JSON);
    
     const p = requestData.data;
     // 🌟 送り直し（二重送信）なら追加もメールもせず、前回の結果を返す
     if (getDuplicateSubmit_("checklist", requestData.clientSubmitId)) return ContentService.createTextOutput(JSON.stringify({ status: "success", duplicate: true })).setMimeType(ContentService.MimeType.JSON);
     const newId = Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyyMMdd-HHmm");
    
     const head = dbSheet.getRange(1, 1, 1, dbSheet.getLastColumn()).getValues()[0].map(h => String(h).trim());
     let newRow = new Array(head.length).fill("");
    
     const setVal = (colName, val) => { const idx = head.indexOf(colName); if(idx !== -1) newRow[idx] = sanitizeInput(val); };
    
     setVal("点検ID", newId);
     setVal("点検日", p.date);
     setVal("実施時間", p.time);
     setVal("点検者", p.staff);
     setVal("総合判定", p.judgment);
     setVal("異常項目リスト", p.errorItems);
     setVal("詳細データJSON", JSON.stringify(p.rawJson));


     dbSheet.appendRow(newRow);
     rememberSubmit_("checklist", requestData.clientSubmitId, newId);
    
     // 🌟 メール送信の失敗（1日の送信上限超えなど）で、保存できているのに画面がエラーになり、送り直して二重登録になっていた。
     // 保存は成功として返し、メールの結果だけを別に返す
     let emailSent;
     if(p.judgment === "異常あり" || p.errorItems !== "なし") {
       const emails = getAdminMailList();
       if (emails) {
         try {
           MailApp.sendEmail({
             to: emails,
             subject: `【AW109 EMS】⚠️ ${typeName}点検で異常が報告されました`,
             body: `【点検報告アラート】\n\n・日付: ${p.date} ${p.time}\n・点検者: ${p.staff}\n・異常項目: ${p.errorItems}\n\nシステムで詳細を確認し、対応をお願いします。`
           });
           emailSent = true;
         } catch (mailErr) { emailSent = false; }
       }
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success", emailSent: emailSent })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "fetch_checklist_history") {
     const typeName = requestData.type || "ME機器";
     let sheetName = resolveSheetName(typeName, false);
     let dbSheet = ss.getSheetByName(sheetName);
     if (!dbSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: `データシートが見つかりません` })).setMimeType(ContentService.MimeType.JSON);
    
     const d = dbSheet.getDataRange().getDisplayValues();
     const head = d[0].map(h => String(h).trim());
    
     const cId = head.indexOf("点検ID");
     const cDate = head.indexOf("点検日");
     const cTime = head.indexOf("実施時間");
     const cStaff = head.indexOf("点検者");
     const cJudg = head.indexOf("総合判定");
     const cErr = head.indexOf("異常項目リスト");
     const cJson = head.indexOf("詳細データJSON");


     if(cId === -1 || cDate === -1 || cJson === -1) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "データシートに必須列が存在しません" })).setMimeType(ContentService.MimeType.JSON);
     }


     let history = [];
     for(let i = d.length - 1; i > 0; i--) {
       if(d[i][cId]) {
         let rawData = {};
         try { rawData = JSON.parse(d[i][cJson]); } catch(e){}
         history.push({
           id: d[i][cId],
           date: d[i][cDate],
           time: cTime !== -1 ? d[i][cTime] : "",
           staff: cStaff !== -1 ? d[i][cStaff] : "",
           judgment: cJudg !== -1 ? d[i][cJudg] : "",
           errorItems: cErr !== -1 ? d[i][cErr] : "",
           rawJson: rawData
         });
       }
       if(history.length >= 60) break;
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success", history: history })).setMimeType(ContentService.MimeType.JSON);
   }

   // 🌟 v3.9(2026-12-06): 日別の点検結果。指定日の全点検タイプの記録をまとめて返す（履歴の「📅 日別」表示用）。
   // 列は見出し名で探す（固定列番号は使わない）。始業点検・終業点検は同じDB_点検_日常に入っているため、
   // 詳細データJSONの項目名に「始業」「終業」が含まれるかで振り分ける（fetch_checklist_statusと同じ判定）。
   if (action === "fetch_checklist_day") {
     let targetDateStr = String(requestData.date || "");
     if (!/^\d{4}[-\/]\d{2}[-\/]\d{2}$/.test(targetDateStr)) targetDateStr = Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy-MM-dd");
     const targetDash = targetDateStr.replace(/\//g, "-");
     const targetSlash = targetDateStr.replace(/-/g, "/");
     const types = Object.keys(TYPE_TO_SHEET_MAP);
     const records = {};
     const sheetCache = {}; // 同じシート（日常）を2回読まないためのキャッシュ
     types.forEach(t => {
       records[t] = [];
       const sheetName = resolveSheetName(t, false);
       if (!sheetCache.hasOwnProperty(sheetName)) {
         const sh = ss.getSheetByName(sheetName);
         sheetCache[sheetName] = sh ? sh.getDataRange().getDisplayValues() : null;
       }
       const d = sheetCache[sheetName];
       if (!d || d.length < 2) return;
       const head = d[0].map(h => String(h).trim());
       const cId = head.indexOf("点検ID"), cDate = head.indexOf("点検日"), cTime = head.indexOf("実施時間");
       const cStaff = head.indexOf("点検者"), cJudg = head.indexOf("総合判定"), cErr = head.indexOf("異常項目リスト"), cJson = head.indexOf("詳細データJSON");
       if (cId === -1 || cDate === -1 || cJson === -1) return;
       for (let i = 1; i < d.length; i++) {
         if (!d[i][cId]) continue;
         if (d[i][cDate] !== targetDash && d[i][cDate] !== targetSlash) continue;
         if ((t === "始業点検" || t === "終業点検") && !String(d[i][cJson]).includes(t.substring(0, 2))) continue;
         let rawData = {};
         try { rawData = JSON.parse(d[i][cJson]); } catch (err) {}
         records[t].push({
           id: d[i][cId], date: d[i][cDate],
           time: cTime !== -1 ? d[i][cTime] : "",
           staff: cStaff !== -1 ? d[i][cStaff] : "",
           judgment: cJudg !== -1 ? d[i][cJudg] : "",
           errorItems: cErr !== -1 ? d[i][cErr] : "",
           rawJson: rawData
         });
       }
     });
     return ContentService.createTextOutput(JSON.stringify({ status: "success", date: targetDash, types: types, records: records })).setMimeType(ContentService.MimeType.JSON);
   }


   // 🌟 v3.9(2026-12-06): 点検記録の修正。点検IDで行を探し、同じ行を上書きする（行は増やさない・点検IDは変えない）。
   // 誰がいつ直したかは「最終修正」列があればそこへ、なければ詳細データJSONの「最終修正」に残す（列の追加はしない）。
   // 同時に2人が直した時に行がずれないようロックで1件ずつ処理する。
   if (action === "update_checklist_record") {
     const typeName = requestData.type || "";
     const sheetName = resolveSheetName(typeName, false);
     const dbSheet = ss.getSheetByName(sheetName);
     if (!dbSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: `データ保存シート(${sheetName})が見つかりません。` })).setMimeType(ContentService.MimeType.JSON);
     const p = requestData.data || {};
     if (!p.rawJson || typeof p.rawJson !== "object") return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "修正データが不正です。" })).setMimeType(ContentService.MimeType.JSON);
     const targetId = String(requestData.id || "").trim();
     if (!targetId) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "点検IDが指定されていません。" })).setMimeType(ContentService.MimeType.JSON);

     const clLock = LockService.getScriptLock();
     try { clLock.waitLock(20000); } catch (lockErr) {
       return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "他の保存処理と重なりました。少し待ってからもう一度保存してください。" })).setMimeType(ContentService.MimeType.JSON);
     }
     let oldJudg = "", oldErr = "";
     try {
       const data = dbSheet.getDataRange().getDisplayValues();
       const head = data[0].map(h => String(h).trim());
       const idIdx = head.indexOf("点検ID");
       if (idIdx === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "シートに「点検ID」列が存在しません。" })).setMimeType(ContentService.MimeType.JSON);
       let rowIndex = -1;
       for (let i = 1; i < data.length; i++) { if (String(data[i][idIdx]).trim() === targetId) { rowIndex = i + 1; break; } }
       if (rowIndex === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "対象の点検記録が見つかりません（削除された可能性があります）。" })).setMimeType(ContentService.MimeType.JSON);

       const rowVals = dbSheet.getRange(rowIndex, 1, 1, head.length).getValues()[0];
       const col = name => head.indexOf(name);
       if (col("総合判定") !== -1) oldJudg = String(data[rowIndex - 1][col("総合判定")]);
       if (col("異常項目リスト") !== -1) oldErr = String(data[rowIndex - 1][col("異常項目リスト")]);
       const editedAt = Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy/MM/dd HH:mm");
       const editNote = `${editedAt} ${requestData.authName || ""}`.trim();
       const rawJson = p.rawJson;
       if (col("最終修正") === -1) rawJson["最終修正"] = editNote;
       const setVal = (colName, val) => { const idx = col(colName); if (idx !== -1 && val !== undefined) rowVals[idx] = sanitizeInput(val); };
       setVal("点検日", p.date);
       setVal("実施時間", p.time);
       setVal("点検者", p.staff);
       setVal("総合判定", p.judgment);
       setVal("異常項目リスト", p.errorItems);
       setVal("詳細データJSON", JSON.stringify(rawJson));
       setVal("最終修正", editNote);
       dbSheet.getRange(rowIndex, 1, 1, head.length).setValues([rowVals]);
       SpreadsheetApp.flush();
     } finally {
       clLock.releaseLock();
     }

     // 修正で新しく異常が増えた・変わった時だけ管理者へメール（同じ異常のままの修正では送らない）
     let emailSent;
     if ((p.judgment === "異常あり" || (p.errorItems && p.errorItems !== "なし")) && String(p.errorItems) !== oldErr) {
       const emails = getAdminMailList();
       if (emails) {
         try {
           MailApp.sendEmail({
             to: emails,
             subject: `【AW109 EMS】⚠️ ${typeName}点検で異常が報告されました（記録の修正）`,
             body: `【点検報告アラート（修正）】\n\n・日付: ${p.date} ${p.time}\n・点検者: ${p.staff}\n・修正者: ${requestData.authName || "不明"}\n・異常項目: ${p.errorItems}\n・修正前の判定: ${oldJudg || "不明"}\n\nシステムで詳細を確認し、対応をお願いします。`
           });
           emailSent = true;
         } catch (mailErr) { emailSent = false; }
       }
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success", emailSent: emailSent })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "submit_question") {
     if (getDuplicateSubmit_("question", requestData.clientSubmitId)) return ContentService.createTextOutput(JSON.stringify({ status: "success", duplicate: true })).setMimeType(ContentService.MimeType.JSON);
     const qSheet = getSheetFlexible(ss, ["DB_QA", "Q&Aデータベース"]);
     if(qSheet) qSheet.appendRow([Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy/MM/dd HH:mm"), requestData.question, "", "未", requestData.source, ""].map(sanitizeInput));
     rememberSubmit_("question", requestData.clientSubmitId);
     const emails = getAdminMailList();
     if (emails) {
       // 🌟 メール送信の失敗で、受付済みの要望がエラー表示になり送り直されないよう、失敗しても受付は成功として返す
       try {
         MailApp.sendEmail({
           to: emails,
           subject: `【AW109 EMS】新しいQ&A・要望が届きました`,
           body: `現場から新しい要望・質問が送信されました。\n\n・送信元画面: ${requestData.source || "不明"}\n・内容:\n${requestData.question}\n\nシステム管理コンソール(admin.html)から回答を行ってください。`
         });
       } catch (mailErr) {}
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }
  
   // 🌟 編集画面用：指定した1件だけを返す。以前は編集画面を開くたびに全事案を読み込んで送っており、件数が増えるほど遅くなっていた
   if (action === "fetch_case") {
     const sheet = getDbSheet();
     const data = sheet.getDataRange().getDisplayValues();
     const headers = data[0].map(h => String(h).trim());
     const rowIndex = findRowIndexBySysId(data, headers, String(requestData.id || ""));
     if (rowIndex === -1) return ContentService.createTextOutput(JSON.stringify({ status: "success", data: null })).setMimeType(ContentService.MimeType.JSON);
     let obj = {};
     headers.forEach((h, idx) => { obj[h] = String(data[rowIndex - 1][idx]); });
     let sysId = obj["要請番号"];
     try { const sData = JSON.parse(obj["システムデータ"] || "{}"); if (sData.sysId) sysId = sData.sysId; } catch(e) {}
     return ContentService.createTextOutput(JSON.stringify({ status: "success", data: { id: sysId, displayId: obj["要請番号"], date: obj["日付"], dest: obj["出場先"], scheme: obj["スキーム選択"], rawData: obj } })).setMimeType(ContentService.MimeType.JSON);
   }

   // 🌟 物理ヘッダーに完全対応した事案データフェッチ
   if (action === "fetch_recent_cases" || action === "fetch_all") {
     const sheet = getDbSheet();
     const data = sheet.getDataRange().getDisplayValues();
     const headers = data[0].map(h => String(h).trim());
     const result = [];
     for(let i = 1; i < data.length; i++) {
       let obj = {};
       headers.forEach((h, idx) => { obj[h] = String(data[i][idx]); });
      
       let sysId = obj["要請番号"];
       if(obj["システムデータ"]) {
         try {
           const sData = JSON.parse(obj["システムデータ"]);
           if(sData.sysId) sysId = sData.sysId;
         } catch(e) {}
       }
      
       result.push({
         id: sysId,
         displayId: obj["要請番号"],
         date: obj["日付"],
         dest: obj["出場先"],
         scheme: obj["スキーム選択"],
         rawData: obj
       });
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success", data: result })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "fetch_debriefings") {
     const dSheet = getSheetFlexible(ss, ["DB_デブリーフィング", "デブリーフィングデータベース"]);
     if (!dSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "シートが存在しません" })).setMimeType(ContentService.MimeType.JSON);
     const d = dSheet.getDataRange().getDisplayValues();
     const headers = d[0].map(h => String(h).trim());
     const res = [];
     for(let i=1; i<d.length; i++) {
       let obj = {};
       headers.forEach((h, idx) => { obj[h] = String(d[i][idx]); });
       res.push(obj);
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success", data: res })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "request_delete") {
     // 🌟 v3.8: 管理者以外の削除依頼。対象事案と理由を「システム管理者」欄の全員にメールする（データは消さない）
     const reason = String(requestData.reason || "").trim().substring(0, 500);
     if (!reason) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "削除したい理由を入力してください" })).setMimeType(ContentService.MimeType.JSON);
     const sheet = getDbSheet();
     const data = sheet.getDataRange().getDisplayValues();
     const headers = data[0].map(h => h.trim());
     const rowIndex = findRowIndexBySysId(data, headers, requestData.id);
     if (rowIndex === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "対象レコードが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
     const row = data[rowIndex - 1];
     const cell = (name) => { const c = headers.indexOf(name); return c === -1 ? "" : String(row[c] || ""); };
     const ms = getSheetFlexible(SpreadsheetApp.getActiveSpreadsheet(), ["マスタ_基本設定", "マスタデータ"]);
     const msData = ms ? ms.getDataRange().getDisplayValues() : [[]];
     const cAdm = msData[0].map(h => String(h).trim()).indexOf("システム管理者");
     const admins = [];
     if (cAdm !== -1) {
       for (let i = 1; i < msData.length; i++) {
         String(msData[i][cAdm]).split(",").map(x => x.trim()).filter(x => x.includes("@")).forEach(x => { if (!admins.includes(x)) admins.push(x); });
       }
     }
     if (admins.length === 0) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "管理者のメールアドレスが登録されていません" })).setMimeType(ContentService.MimeType.JSON);
     const editUrl = "https://sugaken411.github.io/dr-heli-app/index.html?editId=" + encodeURIComponent(String(requestData.id || ""));
     MailApp.sendEmail({
       to: admins.join(","),
       subject: `【AW109 EMS】事案の削除依頼（要請 No.${cell("要請番号")}）`,
       body: `事案データの削除依頼が届きました。\n\n ・ 依頼者 : ${authName}\n ・ 要請番号 : No.${cell("要請番号")}\n ・ 日付 : ${cell("日付")}\n ・ 出場先 : ${cell("出場先")}\n ・ Ｎｓ : ${cell("フライトナース")}\n\n■ 理由\n${reason}\n\n内容を確認し、削除する場合は次のリンクの編集画面で「🗑️ 削除」を押し、管理者のパスワードを入力してください。\n${editUrl}\n`
     });
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }

   if (action === "delete_record") {
     // 🌟 v3.8: 削除は管理者のみ。誤操作防止のため、ログイン中の管理者本人のパスワードを再入力してもらい照合する
     if (!isAdminUser) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "削除できるのは管理者だけです" })).setMimeType(ContentService.MimeType.JSON);
     const delEmail = String(tokenPayload.email || "").trim().toLowerCase();
     const delPass = String(requestData.adminPassword || "");
     const delMs = getSheetFlexible(SpreadsheetApp.getActiveSpreadsheet(), ["マスタ_基本設定", "マスタデータ"]);
     const delMsData = delMs ? delMs.getDataRange().getDisplayValues() : [[]];
     const delMsHeaders = delMsData[0].map(h => String(h).trim());
     const dMail = delMsHeaders.indexOf("メールアドレス");
     const dHash = delMsHeaders.indexOf("パスワードハッシュ");
     const dSalt = delMsHeaders.indexOf("パスワードソルト");
     let delOk = false;
     if (delEmail && delPass && dMail !== -1 && dHash !== -1 && dSalt !== -1) {
       for (let i = 1; i < delMsData.length; i++) {
         if (String(delMsData[i][dMail]).trim().toLowerCase() === delEmail) {
           delOk = !!delMsData[i][dHash] && hashPassword(delPass, delMsData[i][dSalt]) === delMsData[i][dHash];
           break;
         }
       }
     }
     if (!delOk) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "パスワードが違います。削除は中止されました。" })).setMimeType(ContentService.MimeType.JSON);

     const sheet = getDbSheet();
     const data = sheet.getDataRange().getDisplayValues();
     const headers = data[0].map(h => h.trim());
     const rowIndex = findRowIndexBySysId(data, headers, requestData.id);
    
     if (rowIndex === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "対象レコードが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
     sheet.deleteRow(rowIndex);
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "update_record") {
     const sheet = getDbSheet();
     const appData = requestData.data;
     const oldId = requestData.old_id;
     const editor = requestData.editor;
    
     const data = sheet.getDataRange().getDisplayValues();
     const headers = data[0].map(h => h.trim());
     const rowIndex = findRowIndexBySysId(data, headers, oldId);
    
     if (rowIndex === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "対象レコードが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
    
     let newRow = [...data[rowIndex - 1]];
     headers.forEach((header, idx) => {
       if (header === "更新履歴") {
         newRow[idx] = `${Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy/MM/dd HH:mm")} : 修正保存 (${editor})\n` + String(data[rowIndex-1][idx] || "");
       } else if (header === "システムデータ") {
         let sysDataObj = {};
         try { sysDataObj = JSON.parse(newRow[idx] || "{}"); } catch(e) {}
         if(appData["システムデータ"]) {
           try {
             const reqSys = JSON.parse(appData["システムデータ"]);
             sysDataObj = { ...sysDataObj, ...reqSys };
           } catch(e) {}
         }
         if(!sysDataObj.sysId) sysDataObj.sysId = oldId;
         newRow[idx] = JSON.stringify(sysDataObj);
       } else if (header === "日付" && appData["日付"] !== undefined) {
         newRow[idx] = "'" + String(appData["日付"]).replace(/-/g, '/');
       } else if (header === "要請番号") {
         newRow[idx] = yoseiIdAsText_(appData["要請番号"] !== undefined ? appData["要請番号"] : newRow[idx]);
       } else if (appData[header] !== undefined) {
         newRow[idx] = sanitizeInput(appData[header]);
       }
     });
     sheet.getRange(rowIndex, 1, 1, newRow.length).setValues([newRow]);

     // 🌟 上書き保存後の確認メール送信を同一リクエストにまとめる（2026-08-17）。
     // 従来はクライアント側でupdate_record→confirm→send_emailと2回GAS呼び出しを直列に行っており、
     // 通信タイムアウトが頻発する一因になっていた。newRowは既にメモリ上にあるため再読込不要で送信できる。
     let emailResult = null;
     if (requestData.sendEmail) {
       let updatedAppData = {};
       // 🌟 日付列やsanitizeInput()（数式インジェクション対策）はスプレッドシートのテキスト強制用に
       // 値の先頭へ「'」を付与することがある。send_email等はgetDisplayValues()経由で読むため
       // この「'」は表示上自動的に剥がれるが、ここではnewRowを直接使うため明示的に剥がす。
       headers.forEach((h, idx) => {
         const v = newRow[idx];
         updatedAppData[h] = (typeof v === "string" && v.startsWith("'")) ? v.slice(1) : v;
       });
       const yoseiId = updatedAppData["要請番号"];
       emailResult = sendCaseNotificationEmail_(updatedAppData, yoseiId, "【AW109 EMS 事案記録 (修正後再送)】", "事案記録 (修正後再送)");
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success", emailSent: emailResult ? emailResult.sent : undefined, emailMessage: emailResult ? emailResult.message : undefined })).setMimeType(ContentService.MimeType.JSON);
   }

   if (action === "submit") {
     const sheet = getDbSheet();
     const appData = requestData.data;
     // 🌟 二重登録の防止：画面側が送信ごとに作る識別番号(clientSubmitId、UUID形式)をそのまま事案のsysIdとして使う。
     // 通信タイムアウト後に送り直されても、同じsysIdの行が既にあれば追加もメール送信もしない。
     // 同時に届いた送り直しが両方とも「まだ無い」と判定しないよう、確認から追加までをロックで1件ずつ処理する。
     const clientSubmitId = /^[0-9a-fA-F-]{36}$/.test(String(requestData.clientSubmitId || "")) ? String(requestData.clientSubmitId) : "";
     const submitLock = LockService.getScriptLock();
     submitLock.waitLock(20000);
     try {
     if (clientSubmitId) {
       const existing = sheet.getDataRange().getDisplayValues();
       if (findRowIndexByExactSysId_(existing, existing[0].map(h => String(h).trim()), clientSubmitId) !== -1) {
         return ContentService.createTextOutput(JSON.stringify({ status: "success", duplicate: true })).setMimeType(ContentService.MimeType.JSON);
       }
     }
     const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(h => h.trim());
     const newRow = [];
    
     const generatedSysId = clientSubmitId || Utilities.getUuid();
    
     headers.forEach(header => {
       if (header === "ステータス") {
         newRow.push(appData["ステータス"] || "⚠️ 未完了(現場入力)");
       } else if (header === "更新履歴") {
         newRow.push(`${Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy/MM/dd HH:mm")} : 新規登録\n`);
       } else if (header === "日付" && appData["日付"] !== undefined) {
         newRow.push("'" + String(appData["日付"]).replace(/-/g, '/'));
       } else if (header === "要請番号") {
         newRow.push(yoseiIdAsText_(appData["要請番号"]));
       } else if (header === "システムデータ") {
         let sysDataObj = {};
         if (appData["システムデータ"]) {
           try { sysDataObj = JSON.parse(appData["システムデータ"]); } catch(e) {}
         }
         sysDataObj.sysId = generatedSysId;
         newRow.push(JSON.stringify(sysDataObj));
       } else if (appData[header] !== undefined) {
         newRow.push(sanitizeInput(appData[header]));
       } else {
         newRow.push("");
       }
     });
     sheet.appendRow(newRow);
     SpreadsheetApp.flush(); // ロックを外す前に書き込みを確定させ、直後の送り直しの確認で必ず見つかるようにする
     } finally { submitLock.releaseLock(); }
    
     const yoseiId = appData["要請番号"];
     // 🌟 メール送信の結果を画面に返す（以前は失敗しても画面には何も出なかった）
     const mailResult = sendCaseNotificationEmail_(appData, yoseiId, "【AW109 EMS 新規事案登録】\n現場アプリから事案が登録されました。", "新規事案記録");
     return ContentService.createTextOutput(JSON.stringify({ status: "success", emailSent: mailResult.sent, emailMessage: mailResult.message })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "update_status") {
     const sheet = getDbSheet();
     const data = sheet.getDataRange().getDisplayValues();
     const headers = data[0].map(h => h.trim());

     // 🌟 以前は「要請番号」列との完全一致でしか検索しておらず、症例登録画面（事案検索コンソール経由の編集）から
     // カルテ完了操作をするとsysId(UUID)がidとして送られるため常に「IDが見つかりません」になっていた
     // （メールリンク経由は要請番号がidなのでこの不具合に気づかれていなかった）。update_record/delete_recordと
     // 同じfindRowIndexBySysId（sysId優先、要請番号にもフォールバック）に統一する。
     const rowIndex = findRowIndexBySysId(data, headers, requestData.id);
     const statusIdx = headers.indexOf("ステータス");
     const histIdx = headers.indexOf("更新履歴");

     if (rowIndex === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "IDが見つかりません" })).setMimeType(ContentService.MimeType.JSON);
     sheet.getRange(rowIndex, statusIdx + 1).setValue(`◯ カルテ完了 (${requestData.who})`);
     if (histIdx !== -1) sheet.getRange(rowIndex, histIdx + 1).setValue(`${Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy/MM/dd HH:mm")} : カルテ完了処理 (${requestData.who})\n` + String(data[rowIndex - 1][histIdx] || ""));
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }
  
   // 🌟 メール再送アクション
   if (action === "send_email") {
     const sheet = getDbSheet();
     const data = sheet.getDataRange().getDisplayValues();
     const headers = data[0].map(h => h.trim());
     const rowIndex = findRowIndexBySysId(data, headers, requestData.id);
     if (rowIndex === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "対象レコードが見つかりません" })).setMimeType(ContentService.MimeType.JSON);


     let appData = {};
     headers.forEach((h, idx) => { appData[h] = data[rowIndex - 1][idx]; });


     const yoseiId = appData["要請番号"];
     const result = sendCaseNotificationEmail_(appData, yoseiId, "【AW109 EMS 事案記録 再送】", "事案記録 (再送)");
     if (!result.sent) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: result.message })).setMimeType(ContentService.MimeType.JSON);
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }
  
   if (action === "update_review_status") {
     const dSheet = getSheetFlexible(ss, ["DB_デブリーフィング", "デブリーフィングデータベース"]);
     if (!dSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "シートが存在しません" })).setMimeType(ContentService.MimeType.JSON);
     const d = dSheet.getDataRange().getDisplayValues();
     const head = d[0].map(h => h.trim());
     const idIdx = head.indexOf("要請番号");
     const statusIdx = head.indexOf("レビューステータス");
     if (statusIdx === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "レビューステータス列が見つかりません" })).setMimeType(ContentService.MimeType.JSON);

     let rowIndex = -1;
     for (let i = 1; i < d.length; i++) {
       if (idIdx !== -1 && String(d[i][idIdx]).trim() === String(requestData.caseId).trim()) { rowIndex = i + 1; break; }
     }
     if (rowIndex === -1) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "対象のデブリーフィングが見つかりません" })).setMimeType(ContentService.MimeType.JSON);

     dSheet.getRange(rowIndex, statusIdx + 1).setValue(sanitizeInput(requestData.reviewStatus || "未確認"));
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "submit_debriefing") {
     const dSheet = getSheetFlexible(ss, ["DB_デブリーフィング", "デブリーフィングデータベース"]);
     if (!dSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "シートが存在しません" })).setMimeType(ContentService.MimeType.JSON);
     const p = requestData.data;
     const d = dSheet.getDataRange().getDisplayValues();
     const head = d[0].map(h => h.trim());
     const idIdx = head.indexOf("要請番号");
    
     let rowIndex = -1;
     for (let i = 1; i < d.length; i++) {
       if (idIdx !== -1 && String(d[i][idIdx]).trim() === String(p.caseId).trim()) { rowIndex = i + 1; break; }
     }


     let newRow = rowIndex !== -1 ? [...d[rowIndex - 1]] : new Array(head.length).fill("");
     while (newRow.length < head.length) newRow.push("");


     const setVal = (colName, val) => { const idx = head.indexOf(colName); if (idx !== -1) newRow[idx] = sanitizeInput(val); };


     const caseIdIdx = head.indexOf("要請番号");
     if (caseIdIdx !== -1) newRow[caseIdIdx] = yoseiIdAsText_(p.caseId);
     setVal("登録日時", Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy/MM/dd HH:mm"));
     setVal("実施日", p.dDate || "");
     setVal("開始時間", p.dTime || "");
     setVal("終了時間", p.dDuration || "");
     setVal("実施場所", p.dPlace || "");
     setVal("実施方法", p.method || "");
     setVal("記録者", p.recorder || "");
     setVal("固定参加者", p.participants || "");
     setVal("外部参加者", p.extPt || "");
     setVal("OJT参加者", p.ojtPt || "");
     setVal("事前準備ギャップ", p.gap || "");
     setVal("チーム連携評価", p.team || "");
     setVal("マスタ・システム改善要望", p.masterGap || "");
     setVal("総括・次回アクション", p.action || "");
     setVal("タイムライン評価JSON", JSON.stringify(p.evals || []));
     setVal("多職種フィードバックJSON", JSON.stringify(p.feedbacks || []));
     setVal("レビューステータス", rowIndex !== -1 ? (d[rowIndex-1][head.indexOf("レビューステータス")] || "未確認") : "未確認");
     setVal("参加者一覧", p.allParticipants || "");
     setVal("システムデータ", JSON.stringify(p.systemData || {}));


     if (rowIndex !== -1) dSheet.getRange(rowIndex, 1, 1, newRow.length).setValues([newRow]);
     else dSheet.appendRow(newRow);
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "fetch_library") {
     const libSs = SpreadsheetApp.openById(LIBRARY_DB_ID);
     const libSheet = getSheetFlexible(libSs, ["資料データベース"]);
     if (!libSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "資料データベースシートが見つかりません" })).setMimeType(ContentService.MimeType.JSON);

     const data = libSheet.getDataRange().getDisplayValues();
     const head = data[0].map(h => h.trim());
     const cTitle = head.indexOf("資料名");
     const cUrl = head.indexOf("ドライブURL");
     const cLarge = head.indexOf("【種類】（大分類）");
     const cMedium = head.indexOf("【対象領域】（中分類）");
     const cTags = head.indexOf("検索用キーワード（タグ）");
     const cDesc = head.indexOf("概要・特記事項");
     const cDate = head.indexOf("更新日");
     const cStatus = head.indexOf("公開ステータス");

     const docs = [];
     for (let i = 1; i < data.length; i++) {
       if (data[i].every(v => v === "")) continue;
       docs.push({
         rowIdx: i + 1,
         title: cTitle !== -1 ? data[i][cTitle] : "",
         url: cUrl !== -1 ? data[i][cUrl] : "",
         category: cLarge !== -1 ? data[i][cLarge] : "",
         domain: cMedium !== -1 ? data[i][cMedium] : "",
         tags: cTags !== -1 ? data[i][cTags] : "",
         desc: cDesc !== -1 ? data[i][cDesc] : "",
         date: cDate !== -1 ? data[i][cDate] : "",
         status: cStatus !== -1 ? data[i][cStatus] : ""
       });
     }
     return ContentService.createTextOutput(JSON.stringify({ status: "success", data: docs })).setMimeType(ContentService.MimeType.JSON);
   }


   if (action === "update_library_record") {
     if (!isAdminUser) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "管理者権限が必要です" })).setMimeType(ContentService.MimeType.JSON);
     const libSs = SpreadsheetApp.openById(LIBRARY_DB_ID);
     const libSheet = getSheetFlexible(libSs, ["資料データベース"]);
     if (!libSheet) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "資料データベースシートが見つかりません" })).setMimeType(ContentService.MimeType.JSON);

     const rowIdx = Number(requestData.rowIdx);
     const d = requestData.editData || {};
     if (!rowIdx || rowIdx < 2) return ContentService.createTextOutput(JSON.stringify({ status: "error", message: "対象の行が不正です" })).setMimeType(ContentService.MimeType.JSON);

     const head = libSheet.getRange(1, 1, 1, libSheet.getLastColumn()).getDisplayValues()[0].map(h => h.trim());
     const currentVals = libSheet.getRange(rowIdx, 1, 1, head.length).getValues()[0];
     const setCol = (colName, val) => { const idx = head.indexOf(colName); if (idx !== -1) currentVals[idx] = sanitizeInput(val); };

     setCol("資料名", d.title || "");
     setCol("更新日", Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy/MM/dd"));
     setCol("概要・特記事項", d.desc || "");
     setCol("【種類】（大分類）", d.categoryRaw || "");
     setCol("【対象領域】（中分類）", d.domain || "");
     setCol("検索用キーワード（タグ）", d.tags || "");
     setCol("ドライブURL", d.url || "");
     setCol("公開ステータス", d.status || "");

     libSheet.getRange(rowIdx, 1, 1, currentVals.length).setValues([currentVals]);
     return ContentService.createTextOutput(JSON.stringify({ status: "success" })).setMimeType(ContentService.MimeType.JSON);
   }


 } catch (err) {
   return ContentService.createTextOutput(JSON.stringify({ status: "error", message: err.message })).setMimeType(ContentService.MimeType.JSON);
 }
}