/*
 * 電子發票證明聯 QR code 讀取與解析（EInvoiceQR）
 * ---------------------------------------------------------------
 * 財政部規格：證明聯上有兩個 QR code。
 *   左邊（前 77 碼固定）：發票字軌號碼 10、開立日期 7（民國 yyyMMdd）、隨機碼 4、銷售額 8（十六進位）、
 *     總計額 8（十六進位）、買方統編 8、賣方統編 8、加密驗證資訊 24；之後是「:」分隔的營業人自行使用區、
 *     本碼品目筆數、發票總品目筆數、中文編碼（0 Big5／1 UTF-8／2 Base64）、再接「品名:數量:單價」。
 *   右邊：以「**」開頭，接續其餘品項「品名:數量:單價」。
 * 這支程式負責：從圖片或 PDF 找出 QR code（先用 zxing，沒讀到發票再用 jsQR，看得到 QR 卻解不出來才用強化讀取；兩個解碼器都從 CDN 載入）→ 解析 → 對帳（品項合計是否等於發票總計）。
 * QR 沒有賣方名稱，網頁會再用賣方統編去查廠商名稱。
 */
(function (root, factory) {
  var api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.EInvoiceQR = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';
  var JSQR_URL = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js';
  // zxing（zxing-cpp 的 WebAssembly 版，約 1MB，載入一次之後瀏覽器會快取）：2026-12-03 起改成第一道解碼器。實測手機拍的發票照片，
  // 左邊那個密度較高的 QR code jsQR 常常讀不到（或讀到卻掉品項），zxing 讀得到，而且 3000×4000 的照片整圈只要 0.1～0.2 秒
  var ZXING_BASE = 'https://cdn.jsdelivr.net/npm/zxing-wasm@3.0.3/dist/';
  var JSQR_BUDGET_MS = 6000; // jsQR 最多花這麼久（至少會跑完第一輪），超過就不跑剩下的輪次（zxing 已經先掃過了）
  var JSQR_BUDGET_NOTHING_MS = 1200; // zxing 一個能解的 QR code 都沒讀到時，jsQR 只給這麼久（第一輪一定跑）

  // 讓出主執行緒（2026-12-04 使用者：「在辨識中，也在簽呈的其他頁面操作，進行其他工作」）：
  // QR 掃描是在主執行緒跑的（zxing 與 jsQR 的運算、畫布取像素都是同步的），zxing 每一輪的 await 其實是「馬上就好」的 promise，不會讓畫面有機會處理點擊與重畫，
  // 所以大張照片（尤其是沒有 QR code 的收據，要掃完四塊、橫帶、九個小塊）一次會連續卡住 1～4 秒，這時換頁、打字都要等。
  // 每一輪之間 await yieldToMain()：用 MessageChannel 排一個新的工作，輪到的時候瀏覽器先處理等著的點擊／打字／畫面更新。
  // 不用 setTimeout(0)：分頁在背景時瀏覽器會把計時器拉到每秒最多一次，一張收據 10 幾輪就多等 10 幾秒；MessageChannel 不受這個限制。
  // 只在真的瀏覽器裡用（有 document 與 requestAnimationFrame）；測試環境或沒有 MessageChannel 就退回 setTimeout(0)
  var yieldCh = null, yieldQ = [];
  function yieldToMain() {
    return new Promise(function (resolve) {
      if (typeof MessageChannel === 'undefined' || !root.document || typeof root.requestAnimationFrame !== 'function') { setTimeout(resolve, 0); return; }
      if (!yieldCh) { yieldCh = new MessageChannel(); yieldCh.port1.onmessage = function () { var f = yieldQ.shift(); if (f) f(); }; }
      yieldQ.push(resolve); yieldCh.port2.postMessage(0);
    });
  }

  // ---------- 解析 ----------
  function asBytes(x) {
    if (x instanceof Uint8Array) return x;
    if (Array.isArray(x)) return Uint8Array.from(x);
    if (typeof x === 'string') return new TextEncoder().encode(x);
    return new Uint8Array(0);
  }
  function ascii(b, from, to) { var s = ''; for (var i = from; i < to && i < b.length; i++) s += String.fromCharCode(b[i]); return s; }
  // 以 0x3A（:）切開。Big5 的第二個位元組不會落在 0x3A，UTF-8 多位元組也不會，所以直接在位元組層切是安全的
  function splitColon(b, from) {
    var out = [], start = from || 0;
    for (var i = start; i <= b.length; i++) {
      if (i === b.length || b[i] === 0x3A) { out.push(b.subarray(start, i)); start = i + 1; }
    }
    return out;
  }
  // 品名的實際編碼：規格有「編碼規範」欄位（0 Big5／1 UTF-8／2 Base64），但不少收銀機（POS）寫的和實際送出的不一致。
  // 實測（使用者的 7 張真實發票）：路易莎宣告 UTF-8、實際是 Shift_JIS（讀成「RI�����E��-���u」，正確是「RI國寶青檸茶-中冰」）；茶湯會宣告 Big5、實際是 UTF-8（讀成「閫�單��」）；蓮因宣告 Big5、實際也是 Big5。
  // 所以不完全相信宣告，改成看位元組本身：①合法的 UTF-8 就是 UTF-8（Big5／Shift_JIS 的中文幾乎不可能剛好是合法的 UTF-8；純 ASCII 也在這裡）；
  // ②合法的 Big5，而且雙位元組字的第一個位元組多半落在 Big5 常用字區（0xA1～0xC6）→ Big5；③合法的 Shift_JIS，而且第一個位元組多半落在 0x81～0x9F／0xE0～0xEA → Shift_JIS；
  // ④合法的 GBK（第一個位元組多半在 0xA1～0xA9／0xB0～0xF7）、⑤其餘合法的 Big5；都不是，才照宣告的編碼讀（會有亂碼字元，至少不出錯）
  function strictDecode(label, bytes) { try { return new TextDecoder(label, { fatal: true }).decode(bytes); } catch (e) { return null; } }
  function dbcsLeads(bytes) { var leads = [], i = 0; while (i < bytes.length) { if (bytes[i] < 0x80) i++; else { leads.push(bytes[i]); i += 2; } } return leads; }
  function leadShare(leads, ranges) {
    if (!leads.length) return 0;
    var n = 0; leads.forEach(function (c) { if (ranges.some(function (r) { return c >= r[0] && c <= r[1]; })) n++; });
    return n / leads.length;
  }
  function decodeName(bytes, enc) {
    if (enc === 2) { // Base64：先還原成位元組（不是合法的 Base64 就當一般文字）
      try {
        var bin = atob(new TextDecoder().decode(bytes).replace(/\s/g, ''));
        var arr = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        bytes = arr;
      } catch (e) { /* 照原本的位元組 */ }
    }
    var u = strictDecode('utf-8', bytes); if (u !== null) return u;
    var leads = dbcsLeads(bytes), b5 = strictDecode('big5', bytes);
    if (b5 !== null && leadShare(leads, [[0xA1, 0xC6]]) >= 0.7) return b5;
    var sj = strictDecode('shift_jis', bytes);
    if (sj !== null && leadShare(leads, [[0x81, 0x9F], [0xE0, 0xEA]]) >= 0.7) return sj;
    var gb = strictDecode('gbk', bytes);
    if (gb !== null && leadShare(leads, [[0xA1, 0xA9], [0xB0, 0xF7]]) >= 0.7) return gb;
    if (b5 !== null) return b5;
    try { if (enc === 0) return new TextDecoder('big5').decode(bytes); } catch (e) { /* 退回下面的 UTF-8 */ }
    return new TextDecoder('utf-8').decode(bytes);
  }
  function num(bytes) { var t = ascii(bytes, 0, bytes.length).trim(); var v = t === '' ? NaN : Number(t); return isFinite(v) ? v : NaN; }
  function pad(n) { return String(n).padStart(2, '0'); }
  function validDate(y, m, d) {
    if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
    var dt = new Date(y, m - 1, d); return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }
  function parseItems(segs, from, enc) {
    var items = [];
    for (var i = from; i + 2 < segs.length; i += 3) {
      var name = decodeName(segs[i], enc).trim(), qty = num(segs[i + 1]), price = num(segs[i + 2]);
      if (!name && isNaN(qty) && isNaN(price)) continue;
      var amount = isNaN(qty) || isNaN(price) ? NaN : Math.round(qty * price * 100) / 100;
      items.push({ name: name.slice(0, 80), qty: qty, price: price, amount: amount });
    }
    return items;
  }
  var HEAD = /^([A-Z]{2}\d{8})(\d{3})(\d{2})(\d{2})([0-9A-Za-z]{4})([0-9A-Fa-f]{8})([0-9A-Fa-f]{8})(\d{8})(\d{8})/;
  function isLeft(b) { return b.length >= 77 && HEAD.test(ascii(b, 0, 77)); }
  function isRight(b) { return b.length >= 2 && b[0] === 0x2A && b[1] === 0x2A; }

  function parseLeft(b) {
    var m = HEAD.exec(ascii(b, 0, 77)); if (!m) return null;
    var y = Number(m[2]) + 1911, mo = Number(m[3]), d = Number(m[4]);
    if (!validDate(y, mo, d)) return null;
    var r = {
      invoiceNo: m[1], invoiceDate: y + '-' + pad(mo) + '-' + pad(d), randomCode: m[5],
      sales: parseInt(m[6], 16), total: parseInt(m[7], 16), buyerId: m[8], sellerId: m[9],
      enc: 1, declaredHere: 0, declaredTotal: 0, items: []
    };
    if (b.length > 77 && b[77] === 0x3A) {
      var segs = splitColon(b, 78); // [自行使用區, 本碼筆數, 總筆數, 編碼, 品名, 數量, 單價, …]
      r.declaredHere = num(segs[1] || new Uint8Array(0)) || 0;
      r.declaredTotal = num(segs[2] || new Uint8Array(0)) || 0;
      var enc = num(segs[3] || new Uint8Array(0)); r.enc = enc === 0 || enc === 2 ? enc : 1;
      r.items = parseItems(segs, 4, r.enc);
    }
    return r;
  }
  function parseRight(b, enc) { return parseItems(splitColon(b, 2), 0, enc); }

  // codes：每個 QR code 的內容（位元組陣列、Uint8Array 或字串）。回傳 null 代表沒有任何電子發票 QR
  function parse(codes) {
    var list = (codes || []).map(asBytes), left = null, rights = [];
    list.forEach(function (b) { if (!left && isLeft(b)) left = parseLeft(b); else if (isRight(b)) rights.push(b); });
    if (!left) return rights.length ? { ok: false, reason: 'only-right' } : null;
    // 一張發票只有一個右邊 QR。同一個 QR 被讀到兩次（內容一樣）只算一次；若讀到內容不同的多個（兩個解碼器對同一個 QR
    // 輸出略有差異），只取品項最多的那個，避免重複計入。同一個 QR 內的相同品項（例如兩罐同款飲料各一行）要保留
    var rightItems = [], seenRight = {};
    rights.forEach(function (b) {
      var key = Array.prototype.join.call(b, ',');
      if (seenRight[key]) return; seenRight[key] = 1;
      var its = parseRight(b, left.enc); if (its.length > rightItems.length) rightItems = its;
    });
    left.items = left.items.concat(rightItems);
    left.ok = true;
    left.hasRight = rights.length > 0;
    left.complete = left.declaredTotal > 0 ? left.items.length >= left.declaredTotal : true;
    return left;
  }

  // ---------- 對帳：把 QR 的品項變成請款項目 ----------
  function sumOf(items) { return items.reduce(function (s, i) { return s + (isNaN(i.amount) ? 0 : i.amount); }, 0); }
  // 規則：品項一律逐項變成請款項目（不放進備註）。品項合計和發票總計對不上時：
  //   品項是未稅金額 → 補一行「營業稅」；合計比總計少 → 補一行差額（品項沒讀完會寫明）；合計比總計多（可能有折扣）→ 不補，
  //   畫面上原本就有「請款合計與發票總計不同」的提醒。請款金額不接受負數，所以多的部分只能請使用者自行調整
  function claimLines(r) {
    var items = (r.items || []).filter(function (i) { return !isNaN(i.amount) && i.name; });
    var total = r.total, sales = r.sales, sum = Math.round(sumOf(items) * 100) / 100;
    var itemsText = (r.items || []).map(function (i) { return i.name + ' ×' + i.qty + ' @' + i.price; }).join('；');
    if (!items.length) return { mode: 'total', lines: [{ description: '發票費用', amount: total }], itemsText: itemsText, note: 'QR code 沒有品項資料，已用發票總計一筆帶入' };
    var lines = items.map(function (i) { return { description: i.name, amount: Math.round(i.amount) }; });
    var lineSum = lines.reduce(function (n, l) { return n + l.amount; }, 0), diff = total - lineSum;
    if (diff === 0) return { mode: 'items', lines: lines, itemsText: itemsText, note: '品項明細取自 QR code，合計與發票總計一致' };
    if (r.complete && total > sales && Math.abs(sum - sales) <= 1 && diff > 0) {
      lines.push({ description: '營業稅', amount: diff });
      return { mode: 'items+tax', lines: lines, itemsText: itemsText, note: '品項為未稅金額，已另加營業稅，合計與發票總計一致' };
    }
    if (diff > 0) {
      var incomplete = !r.complete, label = incomplete ? '其他品項（QR code 未讀完，請核對）' : diff <= 2 ? '尾差' : '差額（品項合計與發票總計不符，請核對）';
      lines.push({ description: label, amount: diff });
      var why = incomplete ? '品項不完整（發票共 ' + r.declaredTotal + ' 項，只讀到 ' + r.items.length + ' 項；右邊的 QR code 可能沒拍到），品項已逐項帶入，差額 ' + diff + ' 元另補一行'
        : diff <= 2 ? '品項合計 ' + lineSum + ' 與發票總計 ' + total + ' 相差 ' + diff + ' 元（四捨五入尾差），已補一行「尾差」'
        : '品項合計 ' + lineSum + ' 與發票總計 ' + total + ' 不一致，品項已逐項帶入，差額 ' + diff + ' 元另補一行';
      return { mode: 'items+gap', lines: lines, itemsText: itemsText, note: why };
    }
    return { mode: 'items+over', lines: lines, itemsText: itemsText, note: '品項合計 ' + lineSum + ' 比發票總計 ' + total + ' 多 ' + (-diff) + ' 元（可能有折扣），品項已逐項帶入，請自行調整金額' };
  }

  // ---------- 用文字辨識（OCR）補「附餐明細」與印出的明細金額 ----------
  // QR code 只存品名、數量、單價；證明聯下方「交易明細」才印得出：套餐底下的 (附)… 與 去冰／無糖 等加料行。
  // 這裡以 QR 的品名當「定位點」，在 OCR 文字裡找到各品項的位置，把該品項到下一品項之間的附屬行整理起來。
  // OCR 會有錯字，所以找不到、對不上就整個放棄（回傳 ok:false），不會亂塞資料
  function keyOf(x) { return String(x || '').normalize('NFKC').replace(/[^\u3400-\u9fffA-Za-z0-9]/g, ''); }
  function lev(a, b) {
    var p = [], i, j;
    for (j = 0; j <= b.length; j++) p[j] = j;
    for (i = 1; i <= a.length; i++) { var prev = p[0]; p[0] = i; for (j = 1; j <= b.length; j++) { var t = p[j]; p[j] = Math.min(p[j] + 1, p[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; } }
    return p[b.length];
  }
  function simAt(a, b) { return 1 - lev(a, b) / Math.max(a.length, b.length, 1); }
  // frag 是 K 開頭的一段（容許 OCR 錯字）
  function prefixLike(frag, K) { if (frag.length < 2) return false; var head = K.slice(0, frag.length); return frag === head || (frag.length >= 4 && simAt(frag, head) >= 0.6); }
  // frag 出現在 K 裡的某處（品名換行後的後半段）
  function fuzzyIn(frag, K) {
    if (!frag) return false; if (K.indexOf(frag) >= 0) return true; if (frag.length < 3) return false;
    for (var i = 0; i + frag.length <= K.length; i++) if (simAt(frag, K.slice(i, i + frag.length)) >= 0.6) return true;
    return false;
  }
  // 一行的「名稱部分」：去掉第一個獨立數字（數量／單價欄）以後的內容
  function namePart(line) { return line.replace(/\s+\d[\d.,]*(\s.*)?$/, '').replace(/\s*[$＄]\s*\d.*$/, '').trim(); }
  function hasNum(line) { return /\s\d[\d.,]*(\s|$)|[$＄]\s*\d/.test(line); }
  var ATTACH = /^[(（]?\s*附\s*[)）]?/;
  function enrichFromOcrText(qr, text) {
    var fail = { ok: false, details: [], amounts: [] };
    if (!qr || !qr.items || !qr.items.length || !text) return fail;
    var lines = String(text).normalize('NFKC').split(/\r?\n/).map(function (l) { return l.replace(/(?<=[\u3400-\u9fff.\-\/()])[ \t]+(?=[\u3400-\u9fff.\-\/()])/g, '').replace(/\s+$/, '').replace(/^\s+/, ''); }).filter(Boolean);
    var keys = qr.items.map(function (it) { return keyOf(it.name); }), anchors = [], prev = -1, i, L;
    for (i = 0; i < keys.length; i++) {
      var found = -1;
      for (L = prev + 1; L < lines.length && found < 0; L++) if (prefixLike(keyOf(namePart(lines[L])), keys[i])) found = L;
      if (found < 0) return fail;
      anchors.push(found); prev = found;
    }
    var last = anchors[anchors.length - 1], end = Math.min(lines.length, last + 16);
    for (L = last + 1; L < lines.length; L++) if (/^[-=_*~─－—.·\s]{6,}$/.test(lines[L]) || /^(合\s*計|小\s*計|總\s*計|發票金額|銷售額|應稅|稅額)/.test(lines[L])) { end = L; break; }
    var details = [], amounts = [];
    for (i = 0; i < anchors.length; i++) {
      var m = /[$＄]\s*(\d[\d,]*)/.exec(lines[anchors[i]]); amounts.push(m ? Number(m[1].replace(/,/g, '')) : null);
      var spanEnd = i + 1 < anchors.length ? anchors[i + 1] : end, j = anchors[i] + 1, ent = [], cur = null;
      // 先跳過「品名換行」的行：沒有數字欄、不是 (附)，而且文字落在這個品名裡
      while (j < spanEnd) {
        var ln = lines[j];
        if (ATTACH.test(ln) || hasNum(ln)) break;
        var fk = keyOf(ln); if (!fk) { j++; continue; }
        if (fuzzyIn(fk, keys[i])) j++; else break;
      }
      for (; j < spanEnd; j++) {
        var line = lines[j], start = ATTACH.test(line) || hasNum(line), txt = namePart(line);
        if (start || !cur) { cur = { attach: ATTACH.test(line), text: txt }; ent.push(cur); } else cur.text += txt;
      }
      details.push(ent.map(function (e) { return e.text.replace(ATTACH, '').replace(/[\/\s]+$/, '').trim(); }).filter(function (t) { return keyOf(t).length >= 2; }));
    }
    return { ok: true, details: details, amounts: amounts };
  }
  // 把整理好的附餐明細併進品名、必要時改用印出的明細金額，回傳新的 QR 結果（不改原物件）
  function withDetails(qr, e) {
    if (!e || !e.ok) return { qr: qr, changed: false, details: 0, amountsFixed: false };
    var items = qr.items.map(function (it, i) {
      var o = {}; for (var k in it) o[k] = it[k];
      var d = e.details[i]; if (d && d.length) o.name = (it.name + '（附：' + d.join('、') + '）').slice(0, 200);
      return o;
    });
    var detailCount = e.details.reduce(function (n, d) { return n + (d ? d.length : 0); }, 0);
    var fixed = false;
    // QR 的單價有時比印出的小計差 1 元（例如 QR 85、發票印 $86）。只有「印出的各項小計加總剛好等於發票總計、而 QR 的不等於」才採用
    if (e.amounts.length === items.length && e.amounts.every(function (a) { return a !== null; })) {
      var printed = e.amounts.reduce(function (n, a) { return n + a; }, 0), fromQr = items.reduce(function (n, it) { return n + Math.round(it.amount); }, 0);
      if (printed === qr.total && fromQr !== qr.total) { items.forEach(function (it, i) { it.amount = e.amounts[i]; }); fixed = true; }
    }
    var out = {}; for (var key in qr) out[key] = qr[key];
    out.items = items; out.complete = qr.complete || (qr.declaredTotal > 0 ? items.length >= qr.declaredTotal : true);
    return { qr: out, changed: detailCount > 0 || fixed, details: detailCount, amountsFixed: fixed };
  }

  // ---------- 讀取圖片／PDF 中的 QR code ----------
  var jsqrPromise = null;
  function ensureJsQR() {
    if (root.jsQR) return Promise.resolve(root.jsQR);
    if (!jsqrPromise) jsqrPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script'); s.src = JSQR_URL; s.async = true;
      s.onload = function () { root.jsQR ? resolve(root.jsQR) : reject(new Error('QR 解碼模組載入失敗')); };
      s.onerror = function () { jsqrPromise = null; s.remove(); reject(new Error('無法載入 QR 解碼模組，請確認網路連線')); };
      document.head.appendChild(s);
    });
    return jsqrPromise;
  }
  var zxingPromise = null;
  function ensureZXing() {
    if (root.ZXingWASM) return Promise.resolve(root.ZXingWASM);
    if (!zxingPromise) zxingPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script'); s.src = ZXING_BASE + 'iife/reader/index.js'; s.async = true;
      s.onload = function () {
        if (!root.ZXingWASM) return reject(new Error('QR 解碼模組載入失敗'));
        root.ZXingWASM.setZXingModuleOverrides({ locateFile: function (path, prefix) { return path.slice(-5) === '.wasm' ? ZXING_BASE + 'reader/' + path : prefix + path; } });
        resolve(root.ZXingWASM);
      };
      s.onerror = function () { zxingPromise = null; s.remove(); reject(new Error('無法載入 QR 解碼模組，請確認網路連線')); };
      document.head.appendChild(s);
    });
    return zxingPromise;
  }
  function newCanvas(w, h) { var c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
  // 找到一個之後，把它在畫面上塗白，再找下一個（發票上有兩個 QR code）
  function mask(d, w, h, loc) {
    var pts = [loc.topLeftCorner, loc.topRightCorner, loc.bottomLeftCorner, loc.bottomRightCorner];
    var xs = pts.map(function (p) { return p.x; }), ys = pts.map(function (p) { return p.y; });
    var minx = Math.min.apply(null, xs), maxx = Math.max.apply(null, xs), miny = Math.min.apply(null, ys), maxy = Math.max.apply(null, ys);
    var px = (maxx - minx) * 0.12, py = (maxy - miny) * 0.12;
    var x0 = Math.max(0, Math.floor(minx - px)), x1 = Math.min(w - 1, Math.ceil(maxx + px)), y0 = Math.max(0, Math.floor(miny - py)), y1 = Math.min(h - 1, Math.ceil(maxy + py));
    for (var y = y0; y <= y1; y++) for (var x = x0; x <= x1; x++) { var k = (y * w + x) * 4; d[k] = d[k + 1] = d[k + 2] = 255; d[k + 3] = 255; }
  }
  // 讀一塊區域。scale 盡量用 1（原始像素）或整數倍：jsQR 對「非整數倍的縮放」很敏感（實測 1.33 倍會讀不到）
  async function scanRegion(jsQR, src, sx, sy, sw, sh, scale, inversion, found) {
    var c = newCanvas(sw * scale, sh * scale), ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = scale < 1; // 放大時不平滑，保持方塊邊緣銳利；縮小時才平滑
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
    var img = ctx.getImageData(0, 0, c.width, c.height);
    for (var k = 0; k < 4; k++) {
      await yieldToMain();   // 畫圖＋取像素之後、每次 jsQR（0.1～0.5 秒）之間都讓一次
      var r = jsQR(img.data, c.width, c.height, { inversionAttempts: inversion });
      if (!r) break;
      found.push(Uint8Array.from(r.binaryData && r.binaryData.length ? r.binaryData : new TextEncoder().encode(r.data)));
      var L = r.location; if (L && L.topLeftCorner && L.topRightCorner) (found.angles = found.angles || []).push(Math.atan2(L.topRightCorner.y - L.topLeftCorner.y, L.topRightCorner.x - L.topLeftCorner.x) * 180 / Math.PI);   // QR code 的「上邊」在照片裡指向哪個角度（0＝正、90＝照片順時針轉了 90 度…）
      mask(img.data, c.width, c.height, r.location);
    }
    c.width = c.height = 0;
  }
  // 第一道：zxing。由粗到細，放大一律用整數倍；找齊（左＋右）或 done() 說夠了就停
  async function scanWithZXing(canvas, found, done) {
    var Z = await ensureZXing(), W = canvas.width, H = canvas.height, S = Math.max(W, H);
    // 原始像素（長邊超過 4000 才縮）→ 小圖放大 2 倍 → 大圖切四塊 → 中間橫帶。每一輪先用預設的區域二值化，
    // 沒找齊再用全域直方圖二值化（實測有些照片只有其中一種讀得到）
    var base = S > 4000 ? 4000 / S : 1, passes = [[0, 0, W, H, base, 'full']];
    if (S <= 2000) passes.push([0, 0, W, H, 2, 'x2']);
    else [[0, 0], [0.4, 0], [0, 0.4], [0.4, 0.4]].forEach(function (o) { passes.push([W * o[0], H * o[1], W * 0.6, H * 0.6, Math.min(1, 3000 / (0.6 * S)), 'tile']); });
    passes.push([W * 0.05, H * 0.2, W * 0.9, H * 0.6, S * 0.9 <= 2000 ? 2 : 1, 'band']);
    if (S > 2000) [0, 0.25, 0.5].forEach(function (oy) { [0, 0.25, 0.5].forEach(function (ox) { passes.push([W * ox, H * oy, W * 0.5, H * 0.5, 2, 'q']); }); });
    for (var i = 0; i < passes.length && !done(); i++) {
      var p = passes[i], c = newCanvas(p[2] * p[4], p[3] * p[4]), ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = p[4] < 1; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(canvas, p[0], p[1], p[2], p[3], 0, 0, c.width, c.height);
      var img = ctx.getImageData(0, 0, c.width, c.height);
      await yieldToMain();   // 畫圖＋取像素（大圖 0.1～0.3 秒）之後、解碼之前各讓一次，畫面不會連續卡住
      for (var j = 0; j < 2 && !done(); j++) {
        try {
          var probe = i === 0;
          var res = await Z.readBarcodes(img, { formats: ['QRCode'], binarizer: j ? 'GlobalHistogram' : 'LocalAverage', tryHarder: true, tryRotate: true, tryInvert: true, tryDownscale: true, maxNumberOfSymbols: probe ? 6 : 4, returnErrors: probe });
          res.forEach(function (r) {
            if (r.isValid && r.bytes && r.bytes.length) { addUnique(found, Uint8Array.from(r.bytes)); noteAngle(found, r.position); }
            else if (probe && r.position && Math.abs(r.position.bottomRight.x - r.position.topLeft.x) > 20) found._sawQR = true; // 看得到 QR、解不出來
          });
        } catch (e) { /* 這一輪失敗就換下一輪 */ }
        await yieldToMain();
      }
      c.width = c.height = 0;
      // 大張照片、原始像素掃完（兩種二值化）一個能解的 QR code 都沒有 → 照片上多半沒有 QR code（收據）。後面切塊、放大的十幾輪（每輪都要重畫、取像素，大圖每輪 0.2～0.4 秒）縮減：
      //  連「像 QR code 的東西」都沒看到 → 只留中間橫帶；看到了（可能是模糊的 QR，也可能是收據上的字塊誤判）→ 留四塊＋橫帶，不跑最後九個放大 2 倍的小塊。實測 3000×4000 的收據，一張省 2～6 秒
      if (i === 0 && S > 2000 && !parse(found)) passes = passes.filter(function (q) { return q[5] !== 'q' && (found._sawQR || q[5] !== 'tile'); });
    }
  }
  // ---------- 低解析度／模糊／微彎曲的照片：橫帶裁切 + 整數倍放大 + 對比拉伸（再不行加銳利化）----------
  // 實測（使用者傳來的 7 張真實發票照片，1108×1477）：左邊那個較密的 QR 每個點只有 2 像素左右，
  // zxing 偵測得到它的位置卻解不出來（校驗錯誤），原本各種讀法只讀到 1 張；
  // 把照片切成上下重疊的橫帶、放大 3～4 倍、拉伸對比（有的還要銳利化）之後，7 張全部讀得到。
  // 只在前面每一輪都沒讀齊時才跑，所以不影響原本就讀得到的照片
  function enhGray(d, n) { var g = new Float32Array(n); for (var i = 0; i < n; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]; return g; }
  async function boxBlurOnce(src, w, h, r) {   // 上千萬像素的陣列：橫向、直向各要 0.2～0.3 秒，中間讓一次（只有 scanEnhanced 在用）
    var tmp = new Float32Array(src.length), out = new Float32Array(src.length), x, y, s, row, k = 2 * r + 1;
    for (y = 0; y < h; y++) {
      row = y * w; s = 0; for (x = -r; x <= r; x++) s += src[row + Math.min(w - 1, Math.max(0, x))];
      for (x = 0; x < w; x++) { tmp[row + x] = s / k; s += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)]; }
    }
    await yieldToMain();
    for (x = 0; x < w; x++) {
      s = 0; for (y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (y = 0; y < h; y++) { out[y * w + x] = s / k; s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x]; }
    }
    return out;
  }
  async function enhUnsharp(g, w, h, r, amount) { var b1 = await boxBlurOnce(g, w, h, r), bl = await boxBlurOnce(b1, w, h, r), o = new Float32Array(g.length); await yieldToMain(); for (var i = 0; i < g.length; i++) o[i] = g[i] + amount * (g[i] - bl[i]); return o; }
  // 對比拉伸：把第 2% 到第 98% 的亮度拉到 0～255，回傳 RGBA
  function enhStretch(g) {
    var hist = new Uint32Array(256), i, n = g.length;
    for (i = 0; i < n; i++) hist[Math.max(0, Math.min(255, Math.round(g[i])))]++;
    var lo = 0, hi = 255, acc = 0; for (i = 0; i < 256; i++) { acc += hist[i]; if (acc >= n * 0.02) { lo = i; break; } }
    acc = 0; for (i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= n * 0.02) { hi = i; break; } }
    var k = 255 / Math.max(1, hi - lo), a = new Uint8ClampedArray(n * 4);
    for (i = 0; i < n; i++) { var v = (g[i] - lo) * k; a[i * 4] = a[i * 4 + 1] = a[i * 4 + 2] = v; a[i * 4 + 3] = 255; }
    return a;
  }
  async function scanEnhanced(Z, canvas, found, done) {
    var W = canvas.width, H = canvas.height, t0 = Date.now(), sh = Math.max(1, Math.round(H * 0.5));
    var up = Math.max(1, Math.min(5, Math.round(3500 / W)));
    while (up > 1 && W * up * sh * up > 12e6) up--;   // 太大就少放大一點（省記憶體）
    if (up === 1 && !parse(found)) return;   // 沒放大、又沒讀到任何一半的電子發票 QR：這一道的本事在「放大」，不放大只剩對比拉伸，幫助有限，而大圖跑一趟要 4～6 秒
    var offs = [0, 0.25, 0.5];
    for (var o = 0; o < offs.length && !done(); o++) {
      if (o > 0 && Date.now() - t0 > 25000) break;
      var sy = Math.max(0, Math.min(H - sh, Math.round(H * offs[o]))), cw = W * up, ch = sh * up, c = newCanvas(cw, ch), ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cw, ch);
      ctx.drawImage(canvas, 0, sy, W, sh, 0, 0, cw, ch);
      await yieldToMain();
      var g = enhGray(ctx.getImageData(0, 0, cw, ch).data, cw * ch);
      c.width = c.height = 0;
      await yieldToMain();
      for (var v = 0; v < 2 && !done(); v++) {
        var arr = enhStretch(v ? await enhUnsharp(g, cw, ch, up * 2, 1.5) : g);   // 先只拉伸對比；不行再加銳利化（上千萬像素的陣列，這兩步各要 0.3～0.9 秒，銳利化內部每個階段之間都讓）
        await yieldToMain();
        var img = typeof ImageData !== 'undefined' ? new ImageData(arr, cw, ch) : { data: arr, width: cw, height: ch, colorSpace: 'srgb' };
        for (var j = 0; j < 2 && !done(); j++) {
          try {
            var res = await Z.readBarcodes(img, { formats: ['QRCode'], binarizer: j ? 'GlobalHistogram' : 'LocalAverage', tryHarder: true, tryRotate: true, tryInvert: true, tryDownscale: true, maxNumberOfSymbols: 4 });
            res.forEach(function (r) { if (r.isValid && r.bytes && r.bytes.length) { addUnique(found, Uint8Array.from(r.bytes)); noteAngle(found, r.position); } });
          } catch (e) { /* 這一輪失敗就換下一輪 */ }
          await yieldToMain();
        }
      }
    }
  }
  // 記下 QR code 的朝向（position 的 topLeft→topRight 在照片裡指向的角度；0＝正）。放大、切塊都是等比例、不旋轉，角度不受影響
  function noteAngle(found, pos) { if (pos && pos.topLeft && pos.topRight) (found.angles = found.angles || []).push(Math.atan2(pos.topRight.y - pos.topLeft.y, pos.topRight.x - pos.topLeft.x) * 180 / Math.PI); }
  function addUnique(list, bytes) { var k = Array.prototype.join.call(bytes, ','); if (!list._seen) list._seen = {}; if (!list._seen[k]) { list._seen[k] = 1; list.push(bytes); } }

  // 什麼時候可以不用再掃了（2026-12-03 使用者：「辨識很慢」）：
  //  ① 左邊 QR 讀到、而且品項讀齊（沒有右邊 QR 要找，或右邊也讀到了）→ 立刻停。
  //  ② 左邊 QR 讀到、但發票聲明的品項還沒讀齊（右邊 QR 沒拍到／太模糊）→ 再多找 EXTRA_AFTER_OK_MS，還找不到就停。
  //     以前會把所有輪次（含 zxing 的十幾輪、強化讀取）全部跑完，一張要 19～20 秒；而發票號碼、日期、金額、統編都已經在左邊 QR 裡，
  //     右邊只是多幾個品項（品項只當參考，不會自動帶進請款項目），不值得讓使用者等這麼久。
  //  回傳的函式可以重複呼叫（每一輪之間、zxing 每個二值化之間都會問一次）；計時從第一次發現「左邊 QR 讀到了」開始
  var EXTRA_AFTER_OK_MS = 2500;
  function makeDone(found, now) {
    var okAt = 0; now = now || Date.now;
    return function done() {
      var r = parse(found);
      if (!(r && r.ok)) return false;
      if (r.complete) return true;
      if (!okAt) okAt = now();
      return now() - okAt >= EXTRA_AFTER_OK_MS;
    };
  }
  // 三道，由快到慢，每一道、每一輪之間都問 done()（讀齊或夠了就停）：
  //  ① zxing（scanWithZXing）：實測比 jsQR 快 5～10 倍（3000×4000 的照片整圈 0.1～0.2 秒），而且常常 jsQR 讀不到的它讀得到、讀到的品項也比較完整
  //  ② jsQR：zxing 沒讀到發票才跑。zxing 連「像 QR code 的東西」都沒看到時（多半是收據）只給 JSQR_BUDGET_NOTHING_MS
  //  ③ 強化讀取（scanEnhanced）：前兩道看到了 QR code、卻解不出來（低解析度／模糊）才跑
  // jsQR 每一輪：1 原始像素（太大的圖縮到 2600 以內）→ 2 大圖切成四個重疊區塊、各自用原始像素 → 3 縮小一半（QR 很大時）
  //  → 4 小圖放大 2 倍 → 5 中間橫帶 → 6 縮到 0.75 → 7 容許反白 QR
  async function scanCanvas(canvas) {
    var found = [], W = canvas.width, H = canvas.height, S = Math.max(W, H), zxOk = false;
    var base = S > 2600 ? 2600 / S : 1, tileScale = Math.min(1, 2600 / (0.6 * S));
    var done = makeDone(found);
    try { await scanWithZXing(canvas, found, done); zxOk = true; } catch (e) { console.warn('zxing 解碼失敗', e); }
    var jsQR = null;
    if (!done()) { try { jsQR = await ensureJsQR(); } catch (e) { if (!zxOk) throw e; /* zxing 已經掃過了，jsQR 載不進來就少一道 */ } }
    var jsBudget = zxOk && !parse(found) ? JSQR_BUDGET_NOTHING_MS : JSQR_BUDGET_MS;   // zxing 一個電子發票 QR 都沒讀到：jsQR 只給一點時間（實測 jsQR 讀得到而 zxing 讀不到的幾乎沒有）；zxing 讀到一部分、要補齊品項才給足時間
    var passes = [[0, 0, W, H, base, 'dontInvert']];
    if (S > 2000) [[0, 0], [0.4, 0], [0, 0.4], [0.4, 0.4]].forEach(function (o) { passes.push([W * o[0], H * o[1], W * 0.6, H * 0.6, tileScale, 'dontInvert']); });
    passes.push([0, 0, W, H, 0.5 * base, 'dontInvert']);
    if (S < 1400) passes.push([0, 0, W, H, 2, 'dontInvert']);
    passes.push([W * 0.05, H * 0.2, W * 0.9, H * 0.6, Math.min(1, 2600 / (0.9 * S)), 'dontInvert']);
    passes.push([0, 0, W, H, 0.75 * base, 'dontInvert']);
    passes.push([0, 0, W, H, base, 'attemptBoth']);
    var t0 = Date.now();
    for (var i = 0; jsQR && i < passes.length && !done(); i++) {
      if (i > 0 && Date.now() - t0 > jsBudget) break; // 超過時間預算：剩下的輪次不跑了
      var p = passes[i], tmp = [];
      try { await scanRegion(jsQR, canvas, p[0], p[1], p[2], p[3], p[4], p[5], tmp); } catch (e) { /* 這一輪失敗就換下一輪 */ }
      tmp.forEach(function (b) { addUnique(found, b); });
      (tmp.angles || []).forEach(function (a) { (found.angles = found.angles || []).push(a); });
      await yieldToMain(); // 讓畫面有機會更新
    }
    // 第三道：強化讀取（看得到 QR code、解不出來才跑）
    if (zxOk && !done() && (found._sawQR || parse(found))) { try { await scanEnhanced(await ensureZXing(), canvas, found, done); } catch (e) { console.warn('強化讀取失敗', e); } }
    // 備援：瀏覽器內建的 BarcodeDetector（Android Chrome 等）。它只給文字，中文品名若是 Big5 可能亂碼
    if (!parse(found) && root.BarcodeDetector) {
      try {
        var codes = await new root.BarcodeDetector({ formats: ['qr_code'] }).detect(canvas);
        codes.forEach(function (c) { if (c.rawValue) addUnique(found, new TextEncoder().encode(c.rawValue)); });
      } catch (e) { /* 不支援就算了 */ }
    }
    var res = parse(found);
    if (res && res.ok && found.angles && found.angles.length) res.orient = orientOf(found.angles);   // 照片的方向（不用文字辨識就知道要不要轉正）
    return res;
  }
  // QR code 的朝向 → {turn：要順時針轉幾個 90 度才會正（0～3）, tilt：剩下的歪斜角度, n：幾個 QR code 都這樣說}；彼此不一致、或歪在 45 度附近（不確定）就回 null（呼叫端改用文字辨識判斷）
  function orientOf(angles) {
    var qs = angles.map(function (a) { a = ((a % 360) + 360) % 360; var q = Math.round(a / 90); return { q: q % 4, resid: a - q * 90 }; });
    var q0 = qs[0].q, i, sum = 0;
    for (i = 0; i < qs.length; i++) { if (qs[i].q !== q0) return null; if (Math.abs(qs[i].resid) > 30) return null; sum += qs[i].resid; }
    return { turn: (4 - q0) % 4, tilt: sum / qs.length, n: qs.length };
  }
  async function fileToCanvases(file) {
    if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '')) {
      if (!root.pdfjsLib && root.LazyLibs) { try { await root.LazyLibs.ensure('pdf'); } catch (e) { /* 下面統一回報 */ } } // PDF 套件改成用到才載入（js/lazy-libs.js）
      if (!root.pdfjsLib) throw new Error('PDF 模組載入失敗，請確認網路連線');
      root.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
      var pdfBytes = new Uint8Array(await file.arrayBuffer());   // 帶中文字元對照檔（js/pdf-text.js）：沒內嵌中文字型的電子發票 PDF 才畫得出字
      var doc = await root.pdfjsLib.getDocument(root.PdfText ? root.PdfText.docOptions(pdfBytes) : { data: pdfBytes }).promise, out = [];
      for (var n = 1; n <= Math.min(2, doc.numPages); n++) {
        var page = await doc.getPage(n), vp = page.getViewport({ scale: 2.5 }), c = newCanvas(vp.width, vp.height);
        await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise; out.push(c);
      }
      return out;
    }
    var bmp = await createImageBitmap(file), c2 = newCanvas(bmp.width, bmp.height);
    c2.getContext('2d').drawImage(bmp, 0, 0); if (bmp.close) bmp.close();
    return [c2];
  }
  // 讀一個檔案。找到電子發票 QR 回傳解析結果；沒有就回傳 null（呼叫端再改用文字辨識）
  async function scanFile(file) {
    var canvases = await fileToCanvases(file), result = null;
    for (var i = 0; i < canvases.length && !(result && result.ok); i++) {
      result = await scanCanvas(canvases[i]);
      canvases[i].width = canvases[i].height = 0;
    }
    return result && result.ok ? result : null;
  }

  return { parse: parse, claimLines: claimLines, scanFile: scanFile, scanCanvas: scanCanvas, enrichFromOcrText: enrichFromOcrText, withDetails: withDetails, _internal: { makeDone: makeDone, orientOf: orientOf, parseLeft: parseLeft, splitColon: splitColon, isLeft: isLeft, isRight: isRight } };
});
