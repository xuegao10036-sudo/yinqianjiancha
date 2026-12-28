/* 印前检查-雪糕 面板前端逻辑 (CEP) */
(function () {
  "use strict";

  var JS_BUILD = "20261228-33";
  // 必须与 jsx/preflight.jsx 里的 PF_BUILD 保持一致。
  // JSX 每次返回都会带上它的构建号,前端据此判断 ExtendScript 引擎里
  // 加载的是不是当前版本 —— 不一致就强制 $.evalFile 重载(见 execJsx)。
  var JSX_BUILD = "13.35";
  // v10.2 收尾: 「耗时较长」提示阈值 —— 原先 20000 在 run() 与 execAction() 各写一遍,
  //   连提示语里的「20 秒」也是手写 ⇒ 改口径要动 3 处、漏一处就文案与行为不一致。收成一处。
  var BUSY_TIMEOUT_MS = 20000;
  // v11.75(选 A): 卡片展开态存档键。按卡名记(不用序号) —— 卡片顺序可拖动排序,
  //   序号会漂; 卡名在八卡里唯一且不受排序影响。
  // v12.47: localStorage 键集中化 —— 全文件只有这张表出现键名字面量, 别处一律 PF_KEYS.x。
  //   ⚠ 值必须与历史键名逐字一致: 老用户存档全靠它, 改值等于丢存档。
  //   ⚠ 旧键(pf_cards / pf_order)只读不写, 是 v11.63 迁移用的兼容口, 别顺手删。
  var PF_KEYS = {
    clean: "pf_clean",
    cards2: "pf_cards2", cards0: "pf_cards",       // cards0 只读(迁移兼容)
    order2: "pf_order2", order0: "pf_order",       // order0 只读(迁移兼容)
    th: "pf_th", thu: "pf_thu",
    trapW: "pf_trapW", trapAlign: "pf_trapAlign", snapOp: "pf_snapOp",
    chkShow: "pf_chkShow", chkUnlock: "pf_chkUnlock", chkOvpUnlock: "pf_chkOvpUnlock",
    chkRbUnlock: "pf_chkRbUnlock", chkClearWhite: "pf_chkClearWhite", chkAddK100: "pf_chkAddK100",
    diffEdge: "pf_diffEdge", diffSen: "pf_diffSen",
    expand: "pf_expandCards", ovpMode: "pf_ovpMode",
    saveOutline: "pf_saveOutline", saveEmbed: "pf_saveEmbed", saveOpen: "pf_saveOpen",
    saveConfirm: "pf_saveConfirm", savePreset: "pf_savePreset",
    saveLoc: "pf_saveLoc", saveOpenMig: "pf_saveOpenMig", aiGuard: "pf_aiGuard",
    guardFont: "pf_guardFont", guardOverset: "pf_guardOverset"
  };
  var PF_EXPAND_KEY = PF_KEYS.expand;

  // 全局错误捕获: 把任何未捕获异常显示到面板,便于定位"空白"问题
  window.onerror = function (msg, url, line, col) {
    try {
      var el = document.getElementById("error");
      if (el) {
        el.textContent = "面板脚本出错：" + msg + "(行 " + line + ")";
        el.classList.remove("hidden");
      }
    } catch (e) {}
    return false;
  };

  function $(id) { return document.getElementById(id); }

  // Base64 解码 + UTF-8 还原
  function b64ToStr(b64) {
    b64 = String(b64).replace(/[^A-Za-z0-9+/=]/g, "");
    var bytes = [];
    // v8.6: 优先用 CEP 宿主(Chromium)原生 atob —— 原逐字符 chars.indexOf 是每字符
    //   O(64) 扫描;atob 由原生实现、快一个量级,还省掉那张 64 字符表。
    //   宿主万一没有 atob 时退回原来的纯 JS 解码(行为一致),不冒"某台机器解不出来"的险。
    var bin = null;
    try { if (typeof atob === "function") bin = atob(b64); } catch (eAtob) { bin = null; }
    if (bin !== null) {
      for (var bi = 0; bi < bin.length; bi++) bytes.push(bin.charCodeAt(bi) & 0xFF);
    } else {
      var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      var buf = 0, bits = 0;
      for (var i = 0; i < b64.length; i++) {
        var c = b64.charAt(i);
        if (c === "=") break;
        var idx = chars.indexOf(c);
        if (idx < 0) continue;
        buf = (buf << 6) | idx;
        bits += 6;
        if (bits >= 8) { bits -= 8; bytes.push((buf >> bits) & 0xFF); }
      }
    }
    var out = "";
    var j = 0;
    while (j < bytes.length) {
      var b = bytes[j++];
      if (b < 0x80) out += String.fromCharCode(b);
      else if (b < 0xE0) out += String.fromCharCode(((b & 0x1F) << 6) | (bytes[j++] & 0x3F));
      else if (b < 0xF0) out += String.fromCharCode(((b & 0x0F) << 12) | ((bytes[j++] & 0x3F) << 6) | (bytes[j++] & 0x3F));
      else {
        var cp = ((b & 0x07) << 18) | ((bytes[j++] & 0x3F) << 12) | ((bytes[j++] & 0x3F) << 6) | (bytes[j++] & 0x3F);
        cp -= 0x10000;
        out += String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 0x3FF));
      }
    }
    return out;
  }

  function inCEP() { return !!window.__adobe_cep__; }

  function evalScript(script, cb) {
    // v11.39: 桥调用兜底 —— 宿主未就绪 / 引擎崩溃时原实现直接抛, 没人接
    //   ⇒ 回调永不触发 ⇒ scanBusy / actionBusy 永久为真, 面板只能重开。
    try { window.__adobe_cep__.evalScript(script, cb); }
    catch (e) { try { cb("EvalScript error."); } catch (e2) {} }
  }

  // ---------- JSX 调用统一入口 ----------
  // 统一解析返回值: Base64(新) 优先; 兼容 URL 编码与纯 JSON 的旧返回。
  // 解析不出结构化结果时返回 null(不抛异常),由调用方决定如何提示。
  function parseResult(result) {
    try {
      if (!result || result === "undefined" || result === "EvalScript error.") return null;
      if (result.charAt(0) === "%") return JSON.parse(decodeURIComponent(result));
      if (/^[A-Za-z0-9+/=]+$/.test(result) && result.charAt(0) !== "{") return JSON.parse(b64ToStr(result));
      return JSON.parse(result);
    } catch (e) { return null; }
  }

  // v8.7: 结果缓存 —— 扩展路径在会话内不变, 而原实现每次 execJsx 都要白跑一遍
  //   getSystemPath + decodeURI + replace; 快路径(jsxReady)上算完即丢。
  var jsxPathCache = "";
  function jsxFilePath() {
    if (jsxPathCache) return jsxPathCache;
    var extPath = "";
    try { extPath = decodeURI(window.__adobe_cep__.getSystemPath("extension")); } catch (e) {}
    var p = (extPath + "/jsx/preflight.jsx").replace(/\\/g, "/");
    if (extPath) jsxPathCache = p;
    return p;
  }

  // v3.1: 已确认引擎内 JSX 版本正确时,跳过 $.evalFile 直接调用函数,
  // 省掉每次检查都重新读取并解析 28KB 脚本的开销。
  var jsxReady = false;
  // v10.36(审查 v10.35 #5): execJsx 的"重发"分流 —— 只读函数可安全重发, 写动作不可。
  //   ⚠ 宁可让用户多试点一次, 也不能让宿主重复执行不可逆动作。
  var READONLY_FNS = ["runPreflight", "pfDocKey", "pfLinkScope", "pfThDefaults", "pfSavePdfPreviewName"];
  function execJsx(call, cb, isReadOnly) {
    if (isReadOnly === undefined) {
      isReadOnly = false;
      // v10.39: 判定前先去掉前导空白 —— 原实现要求恰好以 `fn(` 开头, 一旦有人写成
      //   ' ' + call 或换行拼接就会被判成写动作(只读探针少了 evalFile 重载的机会; 更该防的
      //   是反方向)。纯防御: 现有调用无一违反, 行为对当前代码完全等价。
      var callTrim = String(call).replace(/^\s+/, "");
      for (var ri = 0; ri < READONLY_FNS.length; ri++) {
        if (callTrim.indexOf(READONLY_FNS[ri] + "(") === 0) { isReadOnly = true; break; }
      }
    }
    // v12.93: 路径用 JSON.stringify 生成字符串字面量(比手拼双引号稳: 引号/反斜杠/控制字符全自动转义)。
    //   jsxFilePath() 已把 \ 归一成 /, 正常情况下两种写法结果逐字相同。
    var withLoad = "$.evalFile(" + JSON.stringify(jsxFilePath()) + "); " + call;
    var first = jsxReady ? call : withLoad;
    evalScript(first, function (result) {
      var data = parseResult(result);
      if (data && data.build === JSX_BUILD) { jsxReady = true; cb(data, result); return; }
      if (first === withLoad) { jsxReady = false; cb(data, result); return; } // 已重载仍异常
      // 走到这里 = 没带 evalFile 却拿到不符的 build ⇒ 引擎里的是旧版 jsx
      if (!isReadOnly) {
        jsxReady = false;   // 写动作不重发(上面那次可能已执行); 下次调用重新加载
        cb(data, result);
        return;
      }
      evalScript(withLoad, function (result2) {
        var data2 = parseResult(result2);
        jsxReady = !!(data2 && data2.build === JSX_BUILD);
        cb(data2, result2);
      });
    });
  }

  function esc(s) {
    return String(s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  // v5.0: 文件名显示处理
  // ① URL 编码还原: AI 的 item.name 可能是 %E5%B0%81... 编码形态,
  //    先尝试 decodeURIComponent 还原成中文;名字里恰好含非法 % 时保持原样
  function decodeImgName(s) {
    s = String(s || "");
    if (s.indexOf("%") < 0) return s;
    try {
      var d = decodeURIComponent(s);
      // 还原结果不应再含 %xx(防止二次编码/误解码)
      return (d.indexOf("%") < 0) ? d : s;
    } catch (e) { return s; }
  }

  // ② (v11.82 已删) truncName —— 按字符数硬截断的旧实现。
  //   ⚠ 别再把它加回来 —— 一条 `grep truncName js/main.js` 应当只命中这几行注释。

  // ---------- 状态徽标 ----------
  function chip(level, text) {
    var map = { ok: "通过", warn: "注意", bad: "风险" }; // v5.7: 移除从未使用的 info 级别
    return '<span class="chip ' + level + '">' + esc(text || map[level]) + "</span>";
  }

  // 缺失字体列表(带橙色三角感叹号)
  // v12.20: 第 2 参 locHtml —— 字体卡的定位按钮。全转曲但缺字体时, 卡上唯一
  //   还能定位的就是这批缺字体的文本框, 按钮落在「缺失字体 N 个」这一行末尾。
  function renderMissingFonts(arr, locHtml) {
    var items = arr.map(function (n) {
      // v9.0: 清单每行都是缺失项, 行首 ⚠ 属冗余, 按要求去掉(卡④ 缺失链接那处保留)
      return "<li>" + esc(n) + "</li>";
    }).join("");
    // v5.17: 按用户要求去掉括号说明与"检测方式"灰字,只留名单
    // v11.82: 标题行必须带 .pf-exp-head(= flex)，否则展开箭头的 margin-left:auto 失效,
    //   列表超过 cap 行时箭头会紧贴在「个」字后面而不是靠右。
    //   ⚠ 整句包一层 <span>: .pf-exp-head 带 gap:8px, 裸文本会被 flex 拆成匿名 flex item,
    //     "缺失字体" / 数字 / "个" 之间各插 8px 间隙, 字句被拉开。包成**一个** item 就没事。
    return '<div class="pf-exp-head"><span>缺失字体 <b class="bad-t">' + arr.length + "</b> 个</span>" +
      (locHtml || "") + "</div>" +
      '<ul class="list">' + items + "</ul>";
  }

  // v5.16: 字体诊断行(fontDiagText)随根因确诊移除

  // chipLevel: 徽标自身的配色级别(可省略,默认沿用卡片级别)
  // v4.3: 卡 1 的"CMYK/RGB"徽标配色必须只跟色彩模式状态走,不能继承卡片级别
  //       ——否则出血不足(黄)会把 CMYK 徽标染黄,看起来像"色彩模式有问题"
  function card(title, level, chipText, bodyHtml, chipLevel, extraChip, tip) {
    // v11.42: 定位按钮从徽标**右侧**挪到**左侧**(要求)。放在 chip 之前即可 ——
    //   .chips 是 inline-flex + gap:6px，顺序决定左右，几何仍受 21×21 约束、卡头恒 37px。
    //   ⚠ 第 7 参 loc 与 locateBtn() 一并删除 —— 别再往回加: 卡头放定位按钮时,
    //     一颗按钮管整张卡, 和卡内分块统计对不上(卡④ 就是因此先撤的)。
    //   ⚠ 挂在**外层 .card** 而不是 .card-head: 卡头标题 span 的形态被测试逐字钉住，
    //     且空态卡片很矮，悬停整张卡才符合直觉。内层元素自带 title 时浏览器优先用它。
    return '<div class="card"' + (tip ? ' title="' + esc(tip) + '"' : "") +
      '><div class="card-head"><span>' + esc(title) + '</span>' +
      "<span class='chips'>" +
      chip(chipLevel || level, chipText) + (extraChip ? extraChip : "") +
      '</span>' +
      '</div><div class="card-body">' + bodyHtml + "</div></div>";
  }

  // v7.0: 标题行 + 右侧样本截断提示(与标题同一行、右对齐、不带括号)
  // 不带"共 N"是因为总数已经在标题的计数里,避免同一行重复报数
  //   有按钮时给 .row-head 加 has-loc: .row-t 从 flex:1 收成 flex:0 1 auto,
  //   否则按钮会被标题的 flex:1 顶到最右边、贴着"仅列出前 N 处"。
  //   ⚠ .row-h 自带 margin-left:auto, 所以按钮紧跟文字、提示仍贴右 —— 与卡⑥ .ink-block 同款。
  function rowHead(leftHtml, hintText, locHtml) {
    return '<div class="row-head' + (locHtml ? " has-loc" : "") + '"><span class="row-t">' + leftHtml + "</span>" +
      (locHtml || "") +
      (hintText ? '<span class="row-h">' + esc(hintText) + "</span>" : "") + "</div>";
  }

  // ---------- v10.0: 卡片开关(设置弹层) ----------
  // 卡片顺序与 jsx 的 CK 一一对应: ①ab画板出血 ②hd隐藏 ③ft字体 ④im嵌入 ⑤rs分辨率 ⑥ik油墨描边 ⑦ov叠印 ⑧sw色板 ⑨tx空文本
  // v10.13: 新增第⑧卡「色板」(zhiban v0.7.8 移植)。⚠ 传给 jsx 时 c1..c7 仍是前七张卡,
  //   色板是第 **9** 个位置参数(第 8 位已被阈值串占用, 见 swArg)。泛化出 CARD_N, 别再散落硬编码 7。
  //   ⚠ 色板卡**默认不勾**(要求) —— 老用户 7 位存档不匹配正则 ⇒ 保持默认,
  //     恰好 = 前七张开 + 色板关, 无需迁移。
  //   ⚠ 显示位置排在叠印之后、色板之前 —— 由 CARD_ORDER 决定; v11.63 合并后它的卡号从 8 变 7。
  //   ⚠ 合并**只发生在渲染层**: jsx 仍然分别回 d.images / d.resolution 两份数据,
  //     而 ckArgs() 把 c4(im) 与 c5(rs) 传成同一个开关 —— 所以 preflight.jsx 一行都不用改,
  //     CK.im / CK.rs 内部各自的门控全部原样保留(只是同开同关)。
  //   ⚠ 卡号变了 ⇒ 两处 localStorage 存档都要迁移, 且**换新的键名**(pf_cards2 / pf_order2):
  //     新旧格式都是 8 位, 同键无法区分, 直接读会被旧档按错位解释。
  //   ⚠ 它的扫描开关走 runPreflight 第 **11** 个位置参数(c11, 见 stArg) —— 前七位是
  //     c1..c7、第 8 位是阈值串、第 9/10 位已被色板/清理占用。新卡一律往后排。
  var CARD_N = 10;
  var CK_NAMES = ["画板", "隐藏", "字体", "图片", "油墨 · 描边", "叠印", "色板", "清理", "专色描边", "对照"];
  // v10.1: 卡片显示顺序(位置 -> 卡号)。拖动只改显示; 传给 jsx 的开关仍按固定卡序(ckArgs)
  //   ⚠ 注意 CK_NAMES 里 index 6 = 色板、index 7 = 清理(两张卡的编号与数组下标相反),
  //     而 README / 面板语义上 ⑦ 是清理、⑧ 是色板 ⇒ 这里必须写成 7 在 6 之前,
  //     面板上看到的才是 ①②③④⑤⑥⑦清理⑧色板⑨专色⑩对照。
  //   ⚠ 只是"新装 / 重置默认"的值; 老用户已存的 pf_order2 不重排(规矩: 排好的顺序一位不动)。
  var CARD_ORDER_DEF = [0, 1, 2, 3, 4, 5, 7, 6, 8, 9];
  var CARD_ORDER = CARD_ORDER_DEF.slice();
  // v12.1: 默认关闭的是 ⑧色板 / ⑨专色描边 / ⑩对照 三张 —— 其余七张默认开。
  //   ⚠ 下标: 6 = 色板(⑧) / 8 = 专色描边(⑨) / 9 = 对照(⑩)。
  var CARD_CK = [true, true, true, true, true, true, false, true, false, false];
  // v11.94(审查): 叠印卡的卡号 —— 设置弹层里「叠印版本」滑块要挂在**这张卡那一行**的末尾。
  //   ⚠ 别再写裸数字: v11.63 把图片两卡合并后卡号整体前移(叠印 6 -> 5), drawRows 里那句
  //     `i === 6` 漏改 ⇒ 滑块从 v11.63 起一直挂在「色板」行上、真正的「叠印」行反而没有,
  //     用户找不到切换入口(2026-11-19 全量核查时发现)。抽成常量后只有这一处需要跟着卡号走。
  var CARD_OVP = 5;
  // v11.16: 卡⑨「清理」卡内的三个勾选项(游离点 / 未上色对象 / 空文本路径)。
  //   ⚠ 常量提到这里(v10.33 第 11 条同款理由): 若留在 onCleanup 上方, IIFE 早期(赋值前)
  //     就有调用方读它 —— 那时读到的是 undefined。
  var CLEAN_CK = { stray: true, unpainted: true, text: true };
  try {
    var ckClean = localStorage.getItem(PF_KEYS.clean);
    if (ckClean !== null && /^[01]{3}$/.test(ckClean)) {
      CLEAN_CK.stray = ckClean.charAt(0) === "1";
      CLEAN_CK.unpainted = ckClean.charAt(1) === "1";
      CLEAN_CK.text = ckClean.charAt(2) === "1";
    }
  } catch (eCL) {}
  function cleanSave() {
    try {
      localStorage.setItem(PF_KEYS.clean,
        (CLEAN_CK.stray ? "1" : "0") + (CLEAN_CK.unpainted ? "1" : "0") + (CLEAN_CK.text ? "1" : "0"));
    } catch (eCS) {}
  }
  // v10.33: 叠印版本存档键名上提到常量区 —— 原先声明在 readOvpMode 上方
  //   (IIFE 中部), 赋值在**执行到那一行时**才完成; 若将来有人在 IIFE 早期(赋值前)调
  //   readOvpMode(), 会读到 undefined。函数声明虽被 hoisting, 但常量不会 —— 挪到这里与 CARD_N 并列。
  var PF_OVP_MODE_KEY = PF_KEYS.ovpMode;   // v12.47: 键名收进 PF_KEYS
  // SCAN_CK = 本轮扫描实际用的开关快照 —— 渲染占位卡按它判,
  //   避免"扫描后又改勾选"拿旧数据/空数据当新结果显示。
  var SCAN_CK = null;
  try {
    // v11.63: 键名换成 pf_cards2 —— 卡片从 9 张合并成 8 张, 新旧存档**都是 8 位**,
    //   同一个键无法区分"合并后的 8 位"和"v10.13 时代的 8 位", 直接读会把位置错开。
    //   现在是: 先读新键; 读不到再把旧键按位次迁移一次(并写回新键), 之后再也不碰旧键。
    var ckSaved = localStorage.getItem(PF_KEYS.cards2);
    if (ckSaved === null) {
      var ckOld = localStorage.getItem(PF_KEYS.cards0);
      if (ckOld !== null && /^[01]{9}$/.test(ckOld)) {
        // v11.15~v11.62: [画板 隐藏 字体 嵌入 分辨率 油墨 叠印 色板 清理]
        //   ⇒ 嵌入与分辨率**任一开着**合并卡就开着(关掉一张不等于两张都不想看)
        ckSaved = ckOld.charAt(0) + ckOld.charAt(1) + ckOld.charAt(2) +
          ((ckOld.charAt(3) === "1" || ckOld.charAt(4) === "1") ? "1" : "0") +
          ckOld.charAt(5) + ckOld.charAt(6) + ckOld.charAt(7) + ckOld.charAt(8);
      } else if (ckOld !== null && /^[01]{8}$/.test(ckOld)) {
        // v10.13~v11.14: [... 嵌入 分辨率 油墨 叠印 色板], 无清理 ⇒ 清理补默认开
        ckSaved = ckOld.charAt(0) + ckOld.charAt(1) + ckOld.charAt(2) +
          ((ckOld.charAt(3) === "1" || ckOld.charAt(4) === "1") ? "1" : "0") +
          ckOld.charAt(5) + ckOld.charAt(6) + ckOld.charAt(7) + "1";
      } else if (ckOld !== null && /^[01]{7}$/.test(ckOld)) {
        // v10.0~v10.12: [... 嵌入 分辨率 油墨 叠印], 无色板/清理 ⇒ 色板关(默认)、清理开
        ckSaved = ckOld.charAt(0) + ckOld.charAt(1) + ckOld.charAt(2) +
          ((ckOld.charAt(3) === "1" || ckOld.charAt(4) === "1") ? "1" : "0") +
          ckOld.charAt(5) + ckOld.charAt(6) + "0" + "1";
      }
      if (ckSaved !== null) { try { localStorage.setItem(PF_KEYS.cards2, ckSaved); } catch (eCKw) {} }
    }
    if (ckSaved !== null && /^[01]*$/.test(ckSaved) && ckSaved.length > 0 && ckSaved.length < CARD_N) {
      // v11.87: 八卡时代的存档(8 位) → 九卡。新卡「专色描边」按**出厂默认(开)**补位,
      //   老用户的既有勾选一位不动。补完写回, 之后就是正常 9 位。
      //   ⚠ 这里必须继续"末位补一位"而不重排: 老存档的位次=卡号, 一重排全部错位。
      while (ckSaved.length < CARD_N) {
        ckSaved += (CARD_CK[ckSaved.length] ? "1" : "0");
      }
      try { localStorage.setItem(PF_KEYS.cards2, ckSaved); } catch (eCKu) {}
    }
    if (ckSaved !== null && ckSaved.length === CARD_N && /^[01]*$/.test(ckSaved)) {
      for (var ckI = 0; ckI < CARD_N; ckI++) CARD_CK[ckI] = ckSaved.charAt(ckI) === "1";
    }
  } catch (eCK) {}

  // ---------- v10.1: 阈值(唯一真源在 jsx 的 PF_TH_DEF) ----------
  //   前端**不保存任何阈值默认值**: 默认由 jsx 的 pfThDefaults() 下发;
  //   用户改动只存"改动项"于 localStorage[PF_KEYS.th](竖线分隔, 与 jsx pfThApply 的 keys 同序),
  //   扫描时作为 runPreflight 的第 8 参传回 jsx; 生效值再由 res.th 回传供渲染显示。
  var TH_KEYS = ["bleed", "reso", "thin", "tiny", "inkOk", "inkWarn", "light", "rbSum"];
  var TH_KEYS_V2 = ["bleed", "reso", "thin", "tiny", "inkOk", "inkWarn", "light"];
  // ⚠ 老用户 localStorage 里的 pf_th 是 v10.1 的 7 项格式(含 tinyBad)。
  //   线序靠"字段数"区分: 7 项按旧线序读、6 项按新线序读 —— 否则会把 inkOk 当 tinyBad 用,
  //   判定拿错数字而且毫无提示(油墨阈值变成 5/220 ⇒ 满屏标红)。
  var TH_KEYS_V101 = ["bleed", "reso", "thin", "tiny", "tinyBad", "inkOk", "inkWarn"];
  var TH_DEF = null;    // jsx 下发的默认值(含 cap/scan/light 等非用户项)
  var TH_PREF = null;   // 用户改过的项(只存改动)
  var PF_TH = null;     // 显示用生效值 = 默认 ⊕ 改动; 扫描后由 res.th 校准

  // ---------- v12.38: 「极小字号低于」的单位可切 pt / mm ----------
  //   ⚠ **内部真源永远是 pt**: pf_th 那条竖线、thArg()、jsx 的 pfThApply/TINY_PT 全都只认 pt,
  //     单位只影响这一项的显示与输入(换算 25.4/72)。jsx 侧一个字都不用改。
  //   ⚠ 单位单独存 pf_thu, **不进 pf_th** —— 那是逐项数值的定长线序, 加一列会让老数据整体错位
  //     (v12.14 加 rbSum 时就是靠前缀 v3 才没崩, 不值得为个单位再动一次线序)。
  var PT2MM_U = 25.4 / 72;   // 1pt = 0.35278mm
  var TINY_UNIT = "pt";
  try {
    var tuSaved = localStorage.getItem(PF_KEYS.thu);
    if (tuSaved === "mm" || tuSaved === "pt") TINY_UNIT = tuSaved;
  } catch (eTU) {}
  function tinyUnitSave() { try { localStorage.setItem(PF_KEYS.thu, TINY_UNIT); } catch (eTUS) {} }
  function tinyDisp(ptV) {   // pt -> 当前单位的数值
    var v = (TINY_UNIT === "mm") ? ptV * PT2MM_U : ptV;
    var p = (TINY_UNIT === "mm") ? 100 : 10;   // mm 留 2 位(4.2pt = 1.48mm), pt 留 1 位
    return Math.round(v * p) / p;
  }
  function tinyPt(v) {       // 当前单位的数值 -> pt
    return (TINY_UNIT === "mm") ? v / PT2MM_U : v;
  }
  // 字号写成一行字: 阈值/样本共用。v13.01: 全站统一「数字+单位」紧排, 不再分紧贴/带空格
  function sizeTxt(ptV) {
    if (typeof ptV !== "number" || !isFinite(ptV)) return String(ptV);
    return tinyDisp(ptV) + (TINY_UNIT === "mm" ? "mm" : "pt");
  }
  function tinyStep() { return (TINY_UNIT === "mm") ? "0.05" : "0.5"; }
  function tinyMin() { return (TINY_UNIT === "mm") ? "0.1" : "0.5"; }

  // 设置弹层里的阈值输入(顺序即界面顺序; step 只影响上下箭头粒度)
  //   ⚠ 这里只管**界面顺序**; 传给 jsx 的线序另由 TH_KEYS 决定(light 必须留在末位), 两者不必同序。
  //   ⚠ 填 0 仍会被 jsx 的 pfThApply 视为"回落默认"(填 0 = 静默用默认值), 想回默认请清空。
  // v12.40(原话: "设置里面也可以改成<这种符号的")
  //   label 只留**名词**, 方向全部交给 op 符号 —— 与卡面写法对齐(卡上是 "分辨率 <300ppi" /
  //   "色版<5%" / "描边<0.1mm" / "油墨总量>300"), 一行读出来就是 "分母 + 符号 + 数值 + 单位"。
  //   ⚠ 原来那套「低于 / 不足 / 细于 / 偏重 / 超标」是 4~5 个字, 而符号只占 8px;
  //   ⚠ 8 行都有 op, 否则那行会像 v12.39 的 tiny 行一样被顶歪。
  //   ⚠ cls 只给两条油墨: 琥珀 = 卡⑥ 黄块(220~300), 红 = 卡⑥ 红块(>300)。
  var TH_FIELDS = [
    { k: "bleed",   label: "出血",     op: "<", unit: "mm",  step: "0.5",  min: "0.1"  },
    { k: "tiny",    label: "极小字号", op: "<", unit: "pt",  step: "0.5",  min: "0.5"  },
    { k: "reso",    label: "图片分辨率", op: "<", unit: "ppi", step: "1",    min: "1"    },
    { k: "inkOk",   label: "油墨总量", op: "≥", cls: "warn", unit: "", step: "5", min: "1",
      hint: "高于这个值就算「油墨偏重」—— 卡⑥ 里那块黄色的「油墨总量 220 ~ 300」就是它；这块只是提醒，不算错误。" },
    // v11.114(选 A): inkWarn 加 hint —— 只挂到行 label 的 title 上, **不占行高**。
    { k: "inkWarn", label: "油墨总量", op: ">", cls: "bad", unit: "", step: "5", min: "1",
      hint: "高于这个值才算超标(卡⑥ 红块)。两条线各管各的，与下面的四色黑互不影响。" },
    { k: "rbSum",   label: "四色黑",   op: "≥", unit: "%",   step: "5",    min: "1",
      hint: "C+M+Y+K 之和 ≥ 此值即判「四色黑转单黑」，默认 330 能挡住 320 级三色富黑。" },
    // v12.41(原话: "色板小于5，这个色板总感觉不够直观，改成啥文案好呢")
    //   「色版」是印前术语(分色后的 C/M/Y/K 四块版), 光看这两个字看不出"什么低于 5%"。
    //   补上「网点」—— 低于 5% 说的是这一色版的**网点面积率**, 也就是这个颜色几乎印不出来。
    { k: "light",   label: "色版网点", op: "<", unit: "%",   step: "1",    min: "0.1",
      hint: "某色版网点低于此值就印不出来(颜色偏、渐变断层)。卡⑥ 黄块就是这一项，5% 是印厂常见下限。" },
    { k: "thin",    label: "描边",     op: "<", unit: "mm",  step: "0.05", min: "0.01" }
  ];

  function thParse(s) {   // "v2|3|300|..." -> {bleed:3, reso:300, ...}; 非数字/<=0 的项忽略
    if (!s) return null;
    var p = String(s).split("|"), o = {}, i, v, any = false, off = 0, ks;
    // v11.5: 线序第一次**加字段**(light) ⇒ 字段数已无法区分格式(新 7 项 / v10.1 旧 7 项撞车),
    //   故新格式带**非数字**前缀 "v2"(不能是 "2" —— 出血阈值可能正好是 2)。
    //   无前缀的旧数据照旧: 7 项 = v10.1(含 tinyBad, 该项在下面被跳过), 其余按现行线序。
    if (p[0] === "v3") { off = 1; ks = TH_KEYS; }
    else if (p[0] === "v2") { off = 1; ks = TH_KEYS_V2; }
    else if (p.length === TH_KEYS_V101.length) { ks = TH_KEYS_V101; }
    else { ks = TH_KEYS_V2; }   // v12.14: 无前缀的 6 项老数据按 v2 线序读(末位 rbSum 缺项)
    for (i = 0; i < ks.length; i++) {
      if (TH_KEYS.indexOf(ks[i]) < 0) continue;
      v = parseFloat(p[i + off]);
      if (!isNaN(v) && isFinite(v) && v > 0) { o[ks[i]] = v; any = true; }
    }
    return any ? o : null;
  }
  function thWire(o) {   // {..} -> "v3|3|300|..."; 缺项留空(jsx 侧回落默认)
    if (!o) return "";
    // v12.14: 前缀 v2 -> v3(线序加了第 8 项 rbSum)。与 thParse / jsx pfThApply 同一口径;
    //   三处必须一起改, 否则面板发 v3 而 jsx 只认 v2 ⇒ 用户设置整列静默失效。
    var a = ["v3"], i, v;
    for (i = 0; i < TH_KEYS.length; i++) {
      v = o[TH_KEYS[i]];
      a.push(v === undefined || v === null ? "" : v);
    }
    return a.join("|");
  }
  // jsx 第 8 参(字符串字面量)。空串 ⇒ jsx 的 pfThApply 逐项回落 PF_TH_DEF
  function thArg() { return '"' + thWire(TH_PREF) + '"'; }
  // v10.13: 色板卡开关(c9)。⚠ 不能并进 ckArgs —— c8 是阈值串, 并进去会两头一起坏(见 zhiban v10.16 教训)
  function swArg() { return CARD_CK[6] ? "1" : "0"; }   // v11.63: 色板随卡号前移 7 -> 6  // v11.15: 空文本卡开关(c10)。同样**不**并进 ckArgs —— 前七位之间的位序一个都不能动。
  function txArg() { return CARD_CK[7] ? "1" : "0"; }   // v11.63: 清理随卡号前移 8 -> 7
  // v11.87: 专色描边卡开关(c11)。同样**不**并进 ckArgs —— 它是第 11 个位置参数,
  //   前七位 + 阈值串(c8) + 色板(c9) + 清理(c10) 的位序一个都不能动。
  function stArg() { return CARD_CK[8] ? "1" : "0"; }
  // v11.87: 卡⑨ 的描边宽(mm) —— 面板直接填描边宽, 没有隐含的 2 倍换算
  //   (zhiban v0.8.1 就是按这个口径改的: "填 0.2 就是 0.2")。
  //   ⚠ 上限 10mm 与 jsx 的 pfSpotTrap 内部钳位一致, 两处都是保护, 不互相依赖。
  var TRAP_W = 0.2;
  try {
    var twSaved = parseFloat(localStorage.getItem(PF_KEYS.trapW));
    if (!isNaN(twSaved) && twSaved > 0 && twSaved <= 10) TRAP_W = twSaved;
  } catch (eTW) {}
  // v12.48: 卡⑨ 描边对齐 —— center(居中, 出厂默认) / inside(内描边)。
  //   ⚠ 只作用在**新建**的描边上: 执行端对"已有描边"一律 kept, 所以这里改设置既
  //     不改旧文档、也不重扫重绘(与「描边宽」同一套, 只落盘)。
  var TRAP_ALIGN = "center";
  try {
    var taSaved = localStorage.getItem(PF_KEYS.trapAlign);
    if (taSaved === "inside" || taSaved === "center") TRAP_ALIGN = taSaved;
  } catch (eTA) {}

  // v11.90: 卡⑩「对照」的透明度(%) —— **只在建立/重建时生效**(2026-11-19 选 B)。
  //   改数字本身不动文档: 它既不重扫、也不发 jsx, 只落 localStorage; 下次点「重建」才写进去。
  //   范围 5~95 与 jsx 的 PF_SNAP_OP_MIN/MAX 一致 —— 0 等于隐形但仍在文档里, 100 会把稿子盖死。
  var SNAP_OP = 50;
  try {
    var soSaved = parseInt(localStorage.getItem(PF_KEYS.snapOp), 10);
    if (!isNaN(soSaved) && soSaved >= 5 && soSaved <= 95) SNAP_OP = soSaved;
  } catch (eSO) {}
  function snapOp() { return SNAP_OP; }
  function trapWidth() { return TRAP_W; }
  function trapAlign() { return TRAP_ALIGN; }

  // ---------- v13.03: 保存 PDF 设置(v13.11 起整块放在点顶栏保存键弹出的「保存 PDF」弹窗里) ----------
  //   PDF 预设默认与「存储 Adobe PDF」当前那张自定义预设逐字一致(注意 300 后是两个空格)。
  var PDF_PRESET_DEF = "PDF1.4 平均300  灰度单色无";
  var SAVE_OUTLINE = true, SAVE_EMBED = true, SAVE_OPEN = true, SAVE_CONFIRM = true;
  var SAVE_PRESET = PDF_PRESET_DEF;
  var SAVE_LOC = "same";
  var SAVE_DRAFT = null;
  var SAVE_DLG_OPEN = false;
  // v13.13: 「用AI打开」默认改为勾选 —— 旧版默认关时落盘的 0 用一次性迁移标记作废
  // v13.15: 转曲保护三项默认全开；确认倒计时固定 3 秒，不再提供秒数设置
  var AI_GUARD = true, FONT_GUARD = true, OVERFLOW_GUARD = true, GUARD_SEC = 3;
  try {
    var svO = localStorage.getItem(PF_KEYS.saveOutline);
    if (svO !== null) SAVE_OUTLINE = (svO === "1");
    var svE = localStorage.getItem(PF_KEYS.saveEmbed);
    if (svE !== null) SAVE_EMBED = (svE === "1");
    if (localStorage.getItem(PF_KEYS.saveOpenMig) === null) {
      try {
        localStorage.setItem(PF_KEYS.saveOpenMig, "1");
        localStorage.setItem(PF_KEYS.saveOpen, "1");
      } catch (eOM1) {}
    } else {
      var svP = localStorage.getItem(PF_KEYS.saveOpen);
      if (svP !== null) SAVE_OPEN = (svP === "1");
    }
    var svC = localStorage.getItem(PF_KEYS.saveConfirm);
    if (svC !== null) SAVE_CONFIRM = (svC === "1");
    var svR = localStorage.getItem(PF_KEYS.savePreset);
    if (svR !== null) SAVE_PRESET = svR;
    var svL = localStorage.getItem(PF_KEYS.saveLoc);
    if (svL === "desktop" || svL === "same") SAVE_LOC = svL;
    var agS = localStorage.getItem(PF_KEYS.aiGuard);
    if (agS !== null) AI_GUARD = (agS === "1");
    var gfS = localStorage.getItem(PF_KEYS.guardFont);
    if (gfS !== null) FONT_GUARD = (gfS === "1");
    var goS = localStorage.getItem(PF_KEYS.guardOverset);
    if (goS !== null) OVERFLOW_GUARD = (goS === "1");
  } catch (eSVLoad) {}
  function guardSave() {
    try {
      localStorage.setItem(PF_KEYS.aiGuard, AI_GUARD ? "1" : "0");
      localStorage.setItem(PF_KEYS.guardFont, FONT_GUARD ? "1" : "0");
      localStorage.setItem(PF_KEYS.guardOverset, OVERFLOW_GUARD ? "1" : "0");
    } catch (eAGS) {}
  }
  var PDF_PRESETS = null;
  var PDF_PRESETS_TRIED = false;
  var PDF_PRESETS_REQ = false;
  var PDF_PRESETS_CBS = [];
  var SET_OPEN = false;

  function savePrefsSave() {
    try {
      localStorage.setItem(PF_KEYS.saveOutline, SAVE_OUTLINE ? "1" : "0");
      localStorage.setItem(PF_KEYS.saveEmbed, SAVE_EMBED ? "1" : "0");
      localStorage.setItem(PF_KEYS.saveOpen, SAVE_OPEN ? "1" : "0");
      localStorage.setItem(PF_KEYS.saveConfirm, SAVE_CONFIRM ? "1" : "0");
      localStorage.setItem(PF_KEYS.savePreset, SAVE_PRESET);
      localStorage.setItem(PF_KEYS.saveLoc, SAVE_LOC);
    } catch (eSVS) {}
  }
  function saveDraftOpen() {
    SAVE_DRAFT = { outline: SAVE_OUTLINE, embed: SAVE_EMBED, open: SAVE_OPEN,
                   confirm: SAVE_CONFIRM, preset: SAVE_PRESET, loc: SAVE_LOC };
  }
  var SAVE_BASE_NAME = "原文件名", savePrevSeq = 0;
  function saveBaseFromDocName(nm) {
    var s = String(nm || "");
    var dot = s.lastIndexOf(".");
    if (dot > 0) s = s.substring(0, dot);
    return s || "原文件名";
  }
  function saveTagText(outlineVal) { return (outlineVal === false) ? "未转曲" : "转曲"; }
  function savePreviewHtml(txt) {
    return "将保存为：<b>" + esc(String(txt || "原文件名 转曲1.pdf")) + "</b>";
  }
  // v13.34: 底部预览只展示当前目标目录下将要生成的自动编号文件名，不占号；
  //   真正编号在 JSX 保存那一刻按目标目录已有文件再算一遍，预览取消不影响下次编号。
  function refreshSavePreview() {
    var d = SAVE_DRAFT || { outline: SAVE_OUTLINE, loc: SAVE_LOC };
    var outOn = d.outline !== false;
    var locVal = (d.loc === "desktop") ? "desktop" : "same";
    var seq = ++savePrevSeq;
    var el = $("svPreview");
    if (el) el.innerHTML = savePreviewHtml(SAVE_BASE_NAME + " " + saveTagText(outOn) + "1.pdf");
    execJsx("pfSavePdfPreviewName(" + (outOn ? "true" : "false") + ", " + JSON.stringify(locVal) + ");", function (res) {
      if (seq !== savePrevSeq || !SAVE_DLG_OPEN) return;
      if (res && res.ok && res.name) {
        if (res.baseName) SAVE_BASE_NAME = String(res.baseName);
        var pv = $("svPreview");
        if (pv) pv.innerHTML = savePreviewHtml(String(res.name));
      }
    });
  }
  function saveDraftCommit() {
    if (SAVE_DRAFT) {
      SAVE_OUTLINE = !!SAVE_DRAFT.outline;
      SAVE_EMBED = !!SAVE_DRAFT.embed;
      SAVE_OPEN = !!SAVE_DRAFT.open;
      SAVE_CONFIRM = !!SAVE_DRAFT.confirm;
      SAVE_PRESET = String(SAVE_DRAFT.preset || "");
      SAVE_LOC = (SAVE_DRAFT.loc === "desktop") ? "desktop" : "same";
    }
    savePrefsSave();
  }
  function pdfPresetsEnsure(cb) {
    if (PDF_PRESETS) { if (cb) cb(true); return; }
    if (PDF_PRESETS_TRIED && !PDF_PRESETS_REQ) { if (cb) cb(false); return; }
    if (cb) PDF_PRESETS_CBS.push(cb);
    if (PDF_PRESETS_REQ) return;
    PDF_PRESETS_REQ = true;
    execJsx("pfPdfPresets();", function (data) {
      PDF_PRESETS_REQ = false;
      PDF_PRESETS_TRIED = true;
      var ok = false;
      if (data && data.ok && data.list && typeof data.list.length === "number") {
        var arr = [], i;
        for (i = 0; i < data.list.length; i++) {
          if (data.list[i] !== undefined && data.list[i] !== null && String(data.list[i]) !== "") {
            arr.push(String(data.list[i]));
          }
        }
        PDF_PRESETS = arr;
        ok = true;
      }
      var cbs = PDF_PRESETS_CBS.slice();
      PDF_PRESETS_CBS = [];
      for (var j = 0; j < cbs.length; j++) {
        try { cbs[j](ok); } catch (eCb) {}
      }
    });
  }
  function savePresetOptions(cur) {
    var out = [{ v: "", t: "Illustrator 默认设置" }], seen = {}, i, arr = PDF_PRESETS || [];
    seen[""] = true;
    for (i = 0; i < arr.length; i++) {
      if (seen[arr[i]]) continue;
      seen[arr[i]] = true;
      out.push({ v: arr[i], t: arr[i] });
    }
    if (!seen[cur]) out.splice(1, 0, { v: cur, t: cur });
    return out;
  }
  function drawSave() {
    var box = $("setSave");
    if (!box) return;
    var d = SAVE_DRAFT || { outline: SAVE_OUTLINE, embed: SAVE_EMBED, open: SAVE_OPEN,
                            confirm: SAVE_CONFIRM, preset: SAVE_PRESET, loc: SAVE_LOC };
    var rows = [
      ["sv_outline", "outline", "文字转曲", "勾选后先在副本中转曲全部文字(含隐藏文字，先解锁锁定对象)，原 AI 文件不受影响"],
      ["sv_embed", "embed", "图片嵌入", "勾选后先把全部链接图嵌入副本，再保存 PDF"],
      ["sv_open", "open", "用AI打开", "保存完成后用 Illustrator 打开生成的 PDF，不走系统默认阅读器"],
      ["sv_confirm", "confirm", "覆盖同名 PDF 前确认", "目标 PDF 已存在时先弹窗确认；不勾选则直接覆盖"]
    ];
    var h = '<div class="set-sv-list">', i;
    for (i = 0; i < rows.length; i++) {
      var r = rows[i];
      h += '<label class="set-sv-row" title="' + esc(r[3]) + '">' +
        '<input type="checkbox" id="' + r[0] + '"' + (d[r[1]] ? " checked" : "") + '>' +
        "<span>" + esc(r[2]) + "</span></label>";
    }
    h += "</div>";
    var curLoc = (d.loc === "desktop") ? "desktop" : "same";
    h += '<div class="set-sv-row set-sv-loc"><label class="set-sv-lb" for="sv_loc">保存位置</label>' +
      '<select class="sv-sel" id="sv_loc" title="PDF 保存到 AI 原稿所在文件夹，或保存到桌面">' +
      '<option value="same"' + (curLoc === "same" ? " selected" : "") + ">AI 同目录</option>" +
      '<option value="desktop"' + (curLoc === "desktop" ? " selected" : "") + ">桌面</option>" +
      "</select></div>";
    var cur = String(d.preset || "");
    var opts = savePresetOptions(cur);
    h += '<div class="set-sv-row set-sv-preset"><label class="set-sv-lb" for="sv_preset">PDF 预设</label>' +
      '<select class="sv-sel" id="sv_preset" title="另存 PDF 时套用的 Illustrator 预设；默认是「' +
      esc(PDF_PRESET_DEF) + '」">';
    for (i = 0; i < opts.length; i++) {
      h += '<option value="' + esc(opts[i].v) + '"' + (opts[i].v === cur ? " selected" : "") +
        ">" + esc(opts[i].t) + "</option>";
    }
    h += "</select></div>";
    h += '<div class="set-sv-preview" id="svPreview">' +
      savePreviewHtml(SAVE_BASE_NAME + " " + saveTagText(d.outline !== false) + "1.pdf") + "</div>";
    box.innerHTML = h;
    for (i = 0; i < rows.length; i++) {
      (function (id, key) {
        var el = $(id);
        if (!el) return;
        el.onchange = function () {
          if (!SAVE_DRAFT) saveDraftOpen();
          SAVE_DRAFT[key] = !!el.checked;
          if (key === "outline") refreshSavePreview();
        };
      })(rows[i][0], rows[i][1]);
    }
    var locEl = $("sv_loc");
    if (locEl) locEl.onchange = function () {
      if (!SAVE_DRAFT) saveDraftOpen();
      SAVE_DRAFT.loc = (locEl.value === "desktop") ? "desktop" : "same";
      refreshSavePreview();
    };
    var sel = $("sv_preset");
    if (sel) sel.onchange = function () {
      if (!SAVE_DRAFT) saveDraftOpen();
      SAVE_DRAFT.preset = sel.value;
    };
  }
  function refreshSavePresetOptions() {
    var sel = $("sv_preset");
    if (!sel || !PDF_PRESETS) return;
    var curVal = SAVE_DRAFT ? String(SAVE_DRAFT.preset || "") : String(SAVE_PRESET || "");
    var opts = savePresetOptions(curVal), h = "";
    for (var i = 0; i < opts.length; i++) {
      h += '<option value="' + esc(opts[i].v) + '"' + (opts[i].v === curVal ? " selected" : "") +
        ">" + esc(opts[i].t) + "</option>";
    }
    sel.innerHTML = h;
  }
  // v13.11: 点顶栏保存键一定先弹「保存 PDF」弹窗，选项即原设置弹层里的保存选项。
  //   确认 = 选项落盘并记住(下次打开仍按这次确认的值) + 走原来的保存流程；取消/点遮罩 = 丢弃本次改动不保存。
  function openSaveDlg() {
    if (SAVE_DLG_OPEN) return;
    saveDraftOpen();
    SAVE_DLG_OPEN = true;
    SAVE_BASE_NAME = saveBaseFromDocName(docNameNow());
    drawSave();
    var sm = $("saveMask");
    if (sm) sm.classList.remove("hidden");
    pdfPresetsEnsure(function (ok) {
      if (ok && SAVE_DLG_OPEN) refreshSavePresetOptions();
    });
    refreshSavePreview();
  }
  function closeSaveDlg(commit) {
    if (commit) saveDraftCommit();
    SAVE_DRAFT = null;
    SAVE_DLG_OPEN = false;
    var sm = $("saveMask");
    if (sm) sm.classList.add("hidden");
  }
  function trapEqText() {   // 对齐下拉右侧那句换算提示(随对齐方式变; 要短, 240px 卡宽下不能折行)
    return TRAP_ALIGN === "inside" ? "内缩 = 宽" : "外扩 = 宽÷2";
  }
  function thSave() {
    try {
      var w = thWire(TH_PREF);
      if (w) localStorage.setItem(PF_KEYS.th, w); else localStorage.removeItem(PF_KEYS.th);
    } catch (eT) {}
  }
  try { TH_PREF = thParse(localStorage.getItem(PF_KEYS.th)); } catch (eT0) {}

  function thEffV(k) {   // 某项的当前打算值(改动优先, 否则默认)
    if (TH_PREF && TH_PREF[k] !== undefined) return TH_PREF[k];
    if (TH_DEF && TH_DEF[k] !== undefined) return TH_DEF[k];
    return undefined;
  }
  function thRefresh() {  // 重算显示用生效值
    PF_TH = {};
    for (var i = 0; i < TH_KEYS.length; i++) {
      var v = thEffV(TH_KEYS[i]);
      if (v !== undefined) PF_TH[TH_KEYS[i]] = v;
    }
  }
  // 渲染取阈值: 优先本次回传的生效值, 其次上次值; 都没有给 "?"(宁可见问号也不猜数字)
  function thv(k) {
    if (PF_TH && PF_TH[k] !== undefined && PF_TH[k] !== null) return PF_TH[k];
    if (TH_DEF && TH_DEF[k] !== undefined && TH_DEF[k] !== null) return TH_DEF[k];
    return "?";
  }
  // v11.79: 标题行右侧「仅列出前 5 个」这类样本上限提示整体停用 ——
  //   展开箭头上线后名单能全部展开, 这行提示纯属重复。
  //   ⚠ 保留函数与 8 个调用点的形态(恒返回空串), 不动 rowHead / inkBlock 的渲染结构:
  //     那些结构仍被 ink-align / sample-caps 的几何断言钉着, 改结构的收益不抵风险。
  //   ⚠ 带括号的独立灰字行 (仅列出前 3000 个) 是扫描配额警告, 数据根本没生成、
  //     展开也补不出来; 删掉会把不完整结果伪装成完整结果, 必须保留。
  function capHint(unit) {
    return "";
  }

  // 取"当前生效阈值": 已有默认值则直接算; 否则问 jsx 要一次默认值(只回默认, 不扫描文档)
  var thBusy = false, thQ = [], thTimer = null;
  function thEnsure(cb, force) {
    if (TH_DEF && !force) { thRefresh(); cb(); return; }
    thQ.push(cb);
    if (thBusy) return;
    thBusy = true;
    function fin() {
      // v11.39: 撤兜底计时器 —— 正常回来时不必让它再开一枪
      if (thTimer) { clearTimeout(thTimer); thTimer = null; }
      thBusy = false;
      var q = thQ; thQ = [];
      for (var i = 0; i < q.length; i++) { try { q[i](); } catch (eQ) {} }
    }
    if (!inCEP()) { thRefresh(); fin(); return; }
    // v11.39: 兜底超时 —— 桥不回(文档已关 / 引擎挂掉 / evalScript 静默失败)时
    //   thBusy 永久为真, 之后每次 thEnsure 都只进队列不发出请求 ⇒ 设置弹层再也拿不到默认值。
    //   与 run() 的 graceTimer 同一套路: 到期强行解锁并清队列; 真回调迟到时仍会覆盖 TH_DEF。
    thTimer = setTimeout(function () { thTimer = null; fin(); }, BUSY_TIMEOUT_MS);
    execJsx("pfThDefaults();", function (data) {
      // v11.6: 覆盖写 —— 默认值只有 jsx 说得准, 拿到就顶掉旧的(不再 if 拦截)
      if (data && data.th) TH_DEF = data.th;
      thRefresh();
      fin();
    });
  }

  // ---------- v10.1: 阈值草稿 —— 输入框先写草稿, 按「确认」才落盘(pf_th) ----------
  //   为什么要草稿: 边打边存的话, 输入 300 的过程(3 → 30 → 300)会存三次; 而且"打开看看、
  //   没想改"也会留下痕迹。草稿制: 「确认」= 落盘并关闭; 「关闭」= 放弃本次编辑。
  var TH_DRAFT = null;   // null = 弹层没开; {..} = 正在编辑的那一份
  var TH_DIRTY = false;  // v11.6: 草稿是否被用户动过 —— 异步回来的默认值不许盖掉手输的值
  function thDraftV(k) {   // 草稿值优先, 其次用户已存改动, 再次默认
    if (TH_DRAFT && TH_DRAFT[k] !== undefined) {
      // v11.39: null 是"用户清空了这一项"的哨兵 —— 语义 = 回出厂默认。
      //   原实现用 delete 抹掉键, 于是回落到 thEffV ⇒ TH_PREF(上次保存的值),
      //   表现为「清空后旧值复活」: 之前存过 5, 清空确认后仍是 5, 而不是默认的 3。
      if (TH_DRAFT[k] === null) {
        return (TH_DEF && TH_DEF[k] !== undefined) ? TH_DEF[k] : undefined;
      }
      return TH_DRAFT[k];
    }
    return thEffV(k);
  }
  // v10.37: useDef —— 「重置默认」用它起稿(取 TH_DEF 而非生效值), 使阈值预览回到出厂默认;
  //   弹层常规打开时不传(用生效值)。起稿: 全量 TH_KEYS.length 项。
  function thDraftInit(useDef) {
    TH_DRAFT = {};
    TH_DIRTY = false;   // v11.6: 重新起稿 = 干净状态
    for (var i = 0; i < TH_KEYS.length; i++) {
      var k = TH_KEYS[i];
      var v = useDef ? (TH_DEF && TH_DEF[k] !== undefined ? TH_DEF[k] : undefined) : thEffV(k);
      // v11.6: 这里的 PF_TH 兜底只在 TH_DEF 没到位时生效(pfThDefaults 还没回 / jsx 调用失败),
      //   那种情况下「重置」等于没重置 —— 调用方(重置按钮)会另给一句提示, 不假装成功。
      if (v === undefined && PF_TH && PF_TH[k] !== undefined) v = PF_TH[k];
      if (v !== undefined) TH_DRAFT[k] = v;
    }
  }
  function thDraftDiscard() { TH_DRAFT = null; }
  // v11.39: 阈值框是否正在被编辑 —— 用来判断"能不能重绘 DOM"。
  function thFocusedKey() {
    var ae = document.activeElement;
    if (!ae || !ae.id || ae.id.indexOf("th_") !== 0) return null;
    return ae.id.substring(3);
  }
  // 只补空缺项, 不动 DOM —— 有人在打字时的安全替代方案(用户已填的键一概不碰)
  function thDraftFillGaps() {
    if (!TH_DRAFT) TH_DRAFT = {};
    for (var i = 0; i < TH_KEYS.length; i++) {
      var k = TH_KEYS[i];
      if (TH_DRAFT[k] !== undefined) continue;   // null 哨兵也算"用户已定"
      if (TH_DEF && TH_DEF[k] !== undefined) TH_DRAFT[k] = TH_DEF[k];
    }
  }
  function thDraftCommit() {   // 「确认」: 草稿 -> TH_PREF -> localStorage[PF_KEYS.th]
    var i, k, v, o = null;
    for (i = 0; i < TH_KEYS.length; i++) {
      k = TH_KEYS[i];
      v = (TH_DRAFT && TH_DRAFT[k] !== undefined) ? TH_DRAFT[k] : thEffV(k);
      // v11.39: null 哨兵 = 回出厂默认; 默认值也拿不到就当"没有偏好"跳过
      if (v === null) v = (TH_DEF && TH_DEF[k] !== undefined) ? TH_DEF[k] : undefined;
      if (v === undefined) continue;
      // 与默认值相同就不存 —— 让 pf_th 里只留真正改过的项
      //   (清空后落到的正是默认值 ⇒ 该键从 TH_PREF 消失 ⇒ 存盘也跟着清掉)
      if (TH_DEF && TH_DEF[k] !== undefined && String(TH_DEF[k]) === String(v)) continue;
      if (!o) o = {};
      o[k] = v;
    }
    TH_PREF = o;
    thSave();
    thRefresh();
  }
  // 「重置默认」: 卡片开关全开 + 顺序复原 + 阈值清空(三项一起, 与按钮文案一致)
  // v10.37: 改为**草稿式** —— 原实现点下即落盘(ckSave/orderSave/thSave), 与"关闭=取消"冲突。
  //   现只改内存 + 用默认值起阈值草稿; 由「确认」统一落盘, 「关闭」整体回滚。
  function thResetAll() {
    var i;
    // v11.15: 不能再用"CARD_N-1 = 色板"的写法 —— 加卡后最后一位不是色板了。
    //   v11.63: 图片两卡合并后卡序整体前移, 色板从 index 7 变 index 6 —— 这里必须跟着改,
    //   否则「恢复默认」会把清理关掉、把色板打开, 与 CARD_CK 初始值逐位不一致。
    for (i = 0; i < CARD_N; i++) CARD_CK[i] = true;
    // v12.1: 默认关的三张 —— ⑧色板(index 6) / ⑨专色描边(index 8) / ⑩对照(index 9)。
    //   ⚠ 必须与上面 CARD_CK 的初始值**逐位一致**, 否则「恢复默认」和"新装"结果不同。
    CARD_CK[6] = false;          // ⑧ 色板(v10.13 起关)
    CARD_CK[8] = false;          // ⑨ 专色描边(v12.1 起关)
    CARD_CK[9] = false;          // ⑩ 对照(v12.1 起关)
    // v11.15: 顺序回默认表(空文本插在叠印之后) —— 原先 [0..CARD_N-1] 会把它排到最末。
    CARD_ORDER = CARD_ORDER_DEF.slice();
    thDraftInit(true);   // 阈值起稿用默认值(不再动 TH_PREF / thSave)
  }
  function fillDraftInputs() {   // 输入框一律显示草稿值
    for (var i = 0; i < TH_FIELDS.length; i++) {
      var k = TH_FIELDS[i].k;
      var el = $("th_" + k);
      // v10.46: **跳过当前聚焦的输入框** —— onThChange 每次 change 都会
      //   全量重填, 对被聚焦框重赋值会把光标推到末尾( editing 中间位置时被打断),
      //   inkWarn 联动纠正甚至会把用户刚填的值顶掉(见 onThChange 注释)。
      if (el && el !== document.activeElement) {
        var v = thDraftV(k);
        // v12.38: tiny 按当前单位显示(草稿里存的始终是 pt)
        el.value = (v === undefined) ? "" : ((k === "tiny") ? tinyDisp(v) : v);
      }
    }
  }
  // 输入的联动纠正 —— 与 jsx pfThApply 的两条不变量同口径(只动草稿, 不落盘)
  function onThChange(k, inp) {
    var v = parseFloat(inp.value);
    // v12.38: tiny 这一行可能按 mm 填 —— 草稿/落盘/发给 jsx 一律换回 pt
    if (k === "tiny" && !isNaN(v) && isFinite(v) && v > 0) v = tinyPt(v);
    if (!TH_DRAFT) TH_DRAFT = {};
    var valid = (!isNaN(v) && isFinite(v) && v > 0);
    // v13.02: 值没变就不算编辑 —— 不置 TH_DIRTY、不重写草稿。
    //   原实现无条件 TH_DIRTY = true: 失焦(onblur 恒调本函数)/联动重入都会把"没改过"记成"改过",
    //   异步回来的默认值也不再补全。失焦时的 mm 四舍五入漂移另见 drawTh 的 onblur。
    var curV = thDraftV(k);
    if (valid && typeof curV === "number" && Math.abs(curV - v) < 1e-9) { fillDraftInputs(); return; }
    if (!valid && TH_DRAFT[k] === null) { fillDraftInputs(); return; }
    TH_DIRTY = true;   // v11.6: 用户动过草稿 —— 之后异步回来的默认值不再重绘草稿
    // v11.39: 非法/清空写 **null 哨兵**, 不再 delete。
    //   delete 会让 thDraftV 回落到 thEffV ⇒ TH_PREF(上次保存的值), 表现为"清空后旧值复活"。
    //   null 的语义明确: 这一项没值了 ⇒ 回出厂默认(见 thDraftV / thDraftCommit)。
    if (valid) TH_DRAFT[k] = v; else TH_DRAFT[k] = null;
    // v10.46: inkWarn 的纠正**不再写回用户正在编辑的那一项**。
    var ov = thDraftV("inkOk"), wv = thDraftV("inkWarn");
    // v10.60: 纠正下限与 jsx pfThApply 完全对齐 —— 下限取**默认 inkWarn**
    //   (TH_DEF.inkWarn, 其唯一真源就是 jsx 的 PF_TH_DEF.inkWarn), 而不是只取 ov+1。
    if (ov !== undefined && wv !== undefined && wv <= ov) {
      var dfltW = (TH_DEF && TH_DEF.inkWarn !== undefined) ? TH_DEF.inkWarn : (ov + 1);
      TH_DRAFT.inkWarn = Math.max(ov + 1, dfltW);
    }
    fillDraftInputs();
  }

  // ---------- v10.1: 卡片显示顺序(pf_order, 8 位数字 = 位置 -> 卡号; v10.19 起含色板) ----------
  function orderSave() {
    // v11.63: 写新键(见下方迁移说明); 旧键 pf_order 从此只读不写。
    try { localStorage.setItem(PF_KEYS.order2, CARD_ORDER.join("")); } catch (eO) {}
  }
  // 拖动排序用到的两个纯逻辑 + 两个拖拽期变量
  function orderMove(o, from, to) {   // 把 from 位置那张卡挪到 to 位置; 越界/原地返回副本
    var a = o.slice(0);
    if (from < 0 || from > CARD_N - 1 || to < 0 || to > CARD_N - 1 || from === to) return a;
    var v = a.splice(from, 1)[0];
    a.splice(to, 0, v);
    return a;
  }
  function posFromY(list, y) {   // 光标 y 落在第几个"插入位"(按各行中线判)
    var rs = list && list.children, n = rs ? rs.length : 0, i, r;
    if (!n || !rs[0] || typeof rs[0].getBoundingClientRect !== "function") return -1;
    for (i = 0; i < n; i++) {
      r = rs[i].getBoundingClientRect();
      if (y < r.top + r.height / 2) return i;
    }
    return n - 1;
  }
  var dragPos = -1, dragMove = null, dragUp = null;
  // ⚠ v10.33: v10.32 曾在此加 dragTarget/dragDir 想做"插入位指示线", 但那是**死代码** ——
  //   dragMove 里 dragTarget 与 dragPos 被同时写成 to, 于是 drawRows 的
  //   `pos !== dragPos` 恒为 false, 指示线永不显示(外部审查 v10.32 第 1 条实锤)。
  try {
    // v11.63: 键名换 pf_order2(理由同 pf_cards2 —— 新旧都是 8 位, 同键无法区分)。
    var oSaved = localStorage.getItem(PF_KEYS.order2);
    if (oSaved === null) {
      var oOld = localStorage.getItem(PF_KEYS.order0), oLen = 0, oArr0 = [], oI0, oV0, oMap0 = [];
      if (oOld && /^[0-8]{9}$/.test(oOld)) oLen = 9;
      else if (oOld && /^[0-7]{8}$/.test(oOld)) oLen = 8;
      else if (oOld && /^[0-6]{7}$/.test(oOld)) oLen = 7;
      if (oLen) {
        for (oI0 = 0; oI0 < oLen; oI0++) oArr0.push(parseInt(oOld.charAt(oI0), 10));
        for (oI0 = 0; oI0 < oLen; oI0++) {
          oV0 = oArr0[oI0];
          if (oV0 === 4) continue;                       // 分辨率那张卡没了, 从顺序里摘掉
          oMap0.push(oV0 > 4 ? oV0 - 1 : oV0);
        }
        // 补齐末位: 旧档里没有的卡(清理/色板)一律追加到最后
        for (oI0 = 0; oMap0.length < CARD_N; oI0++) {
          if (oMap0.indexOf(oI0) < 0) oMap0.push(oI0);
        }
        if (oMap0.length === CARD_N) {
          oSaved = oMap0.join("");
          try { localStorage.setItem(PF_KEYS.order2, oSaved); } catch (eOw) {}
        }
      }
    }
    if (oSaved && /^[0-9]+$/.test(oSaved) && oSaved.length > 0 && oSaved.length < CARD_N) {
      // v11.87: 八卡时代(8 个卡号) → 九卡。新卡号 = CARD_N-1, **追加到末位**
      //   —— 不插到中间: 老用户排好的顺序一位不动, 新卡出现在最下面最不突兀
      //   (想挪位置就去设置里拖)。
      while (oSaved.length < CARD_N) oSaved += String(oSaved.length);
      try { localStorage.setItem(PF_KEYS.order2, oSaved); } catch (eOwu) {}
    }
    if (oSaved && oSaved.length === CARD_N && /^[0-9]+$/.test(oSaved)) {
      var oArr = [], oOk = true, oK, oV;
      for (oK = 0; oK < CARD_N; oK++) {
        oV = parseInt(oSaved.charAt(oK), 10);
        if (oArr.indexOf(oV) >= 0) { oOk = false; break; }   // 必须是不重复的 0~N-1 全排列
        oArr.push(oV);
      }
      // 双保险: 全部字符都在 0~N-1 且无重复 ⇒ 必然是全排列; 再加 isNaN 校验防未来改动。
      if (oOk && oArr.length === CARD_N && !isNaN(oArr[oArr.length - 1])) CARD_ORDER = oArr;
    }
  } catch (eO2) {}

  function ckArgs() {
    // ⚠ v10.33: jsx 的 c1..c7 是**固定位置**参数(ab/hd/ft/im/rs/ik/ov), 与 CARD_N 无关 ——
    //   色板走 c9(swArg)、清理走 c10(txArg), **不要改成 CARD_N-1**: 一旦有位空出来,
    //   阈值串(c8)就会被顶到 c7 上, 全卡判定按错位线序读参数(zhiban v10.16 同因)。
    var a = [CARD_CK[0], CARD_CK[1], CARD_CK[2], CARD_CK[3], CARD_CK[3], CARD_CK[4], CARD_CK[5]], i;
    for (i = 0; i < a.length; i++) a[i] = a[i] ? 1 : 0;
    return a.join(",");
  }
  function ckSave() {
    try {
      var t = "", i;
      for (i = 0; i < CARD_N; i++) t += CARD_CK[i] ? "1" : "0";
      localStorage.setItem(PF_KEYS.cards2, t);   // v11.63: 新键, 旧 pf_cards 只读不写
    } catch (eP) {}
  }
  // 已关闭的卡: 不再渲染(v10.51 拍定)。
  // v11.39: 上一版把它降级成 `return "";` 的空函数保留调用形态, 但这层间接已经
  //   没有任何意义(既不能恢复占位态、也没参数被消费) —— 按要求整体删除, 9 处调用点
  //   直接写 `: "";`。配套删除: 回归用例里钉"函数存在"与调用点计数的那几条断言。
  //   ⚠ .card.card-off 与 .chip.off 两条 CSS 仍旧保留(纯样式, 无引用也无害)。
  //   ⚠ 副作用不变: 若九张卡全关, #results 会是空的(2026-10-22 明确不加空态引导)。

  // 设置弹层: 勾选行按真实卡序生成(卡片名只在 CK_NAMES 维护一份, 与 es 侧同序)
  function initSettings() {
    var list = $("setList"), mask = $("setMask");
    if (!list || !mask) return;
    // v13.04: 设置弹层改为左列分区简介/切换 + 右列当前分区设置。
    //   只切换显示，不改草稿：各分区里的控件仍共用同一份未确认状态，关闭统一回滚。
    var setTabBtns = document.querySelectorAll("[data-set-tab]");
    var setPanes = document.querySelectorAll("[data-set-pane]");
    function setSetTab(name) {
      var i;
      for (i = 0; i < setTabBtns.length; i++) {
        var on = setTabBtns[i].getAttribute("data-set-tab") === name;
        setTabBtns[i].classList.toggle("on", on);
        setTabBtns[i].setAttribute("aria-selected", on ? "true" : "false");
      }
      for (i = 0; i < setPanes.length; i++) {
        var pane = setPanes[i];
        var show = pane.getAttribute("data-set-pane") === name;
        pane.classList.toggle("hidden", !show);
        if (show) pane.scrollTop = 0;
      }
      // v13.32: 真正滚动的是外层 .set-panes(原写在内层 .set-pane 上不生效，切走再切回没回顶部)
      if (typeof document.querySelector === "function") {
        var panesBox = document.querySelector(".set-panes");
        if (panesBox) panesBox.scrollTop = 0;
      }
    }
    for (var sti = 0; sti < setTabBtns.length; sti++) {
      setTabBtns[sti].addEventListener("click", function () {
        setSetTab(this.getAttribute("data-set-tab") || "cards");
      });
    }
    // v10.1: 关闭 = 放弃未确认的草稿
    function closeSet(commit) {
      if (commit) {
        ckSave();                                   // 卡片开关 → pf_cards
        orderSave();                                // 卡片顺序 → pf_order
        // v10.43(P1-b): 落盘取草稿 SET_OVP(没改过则用进场快照), 快照本身永不被写
        if (SET_SNAP) writeOvpMode(SET_OVP !== null ? SET_OVP : SET_SNAP.ovp);   // 叠印版本 → pf_ovpMode
        thDraftCommit();                            // 阈值 → pf_th
        tinyUnitSave();                             // v13.24: 极小字号单位也在确认时才落盘
      } else {
        // 回滚: 开关 / 顺序 复位; 叠印 UI 复位(localStorage 本就未动); 阈值草稿丢弃
        if (SET_SNAP) {
          CARD_CK = SET_SNAP.ck.slice();
          CARD_ORDER = SET_SNAP.order.slice();
          applyOvpModeUI(SET_SNAP.ovp);
          TINY_UNIT = SET_SNAP.unit || "pt";
        }
        thDraftDiscard();
      }
      // v10.43(P1-b): 撤草稿同撤快照; 回滚用的 SET_SNAP.ovp 现在是干净的进场原值
      SET_SNAP = null;
      SET_OVP = null;
      SET_OPEN = false;
      setTipShow("", false);
      mask.classList.add("hidden");
    }

    // v10.1: 勾选行按 CARD_ORDER 渲染(卡号 i 仍对应 jsx 的 c1..c7)。
    //   「①②③」序号已去掉; 顺序由右侧抓手**拖动**调整(初版的 ↑↓ 已按要求撤掉)。
    function drawRows() {
      var h = "", pos, i;
      // v10.19: 7 → CARD_N。v10.13 加色板卡时这里漏改, 设置弹层永远只显示前七张卡,
      //   色板开关不出现在列表里 ⇒ 默认关且无法打开(截图定位)。
      for (pos = 0; pos < CARD_N; pos++) {
        i = CARD_ORDER[pos];
        h += '<div class="set-row' + (pos === dragPos ? " dragging" : "") + '">' +
          '<label class="set-ck"><input type="checkbox" id="ck' + (i + 1) + '">' +
          "<span>" + esc(CK_NAMES[i]) + "</span>" +
          // v10.31: 叠印滑块挂在卡名 span **之后**、label 之内(要求: 放到"叠印"文案后面)。
          (i === CARD_OVP ? ovpSeg() : "") + "</label>" +
          '<span class="grip" data-grip="' + pos + '" title="按住拖动，调整卡片上下顺序"></span></div>';
      }
      list.innerHTML = h;
      for (pos = 0; pos < CARD_N; pos++) {
        (function (idx) {
          var box = $("ck" + (idx + 1));
          if (!box) return;
          box.checked = CARD_CK[idx];
          // v10.37: 只改内存(不 ckSave) —— 落盘统一由「确认」做, 「关闭」回滚
          box.onchange = function () { CARD_CK[idx] = box.checked; };
        })(CARD_ORDER[pos]);
      }
    }
    // v10.1: 拖动排序 —— 抓手按下 → 光标移动时实时换位 → 松手落盘(pf_order)。
    //   ⚠ 不用 HTML5 的 draggable: CEP 里拖影会残留在面板上; 自己接线还能给插入位实时反馈,
    //     而且 orderMove/posFromY 是纯逻辑, 可以脱离浏览器直接测。
    function endDrag() {
      if (dragPos < 0) return;
      dragPos = -1;
      if (dragMove) { document.removeEventListener("mousemove", dragMove); dragMove = null; }
      if (dragUp) { document.removeEventListener("mouseup", dragUp); dragUp = null; }
      // v10.37: 不 orderSave —— 顺序落盘统一由「确认」做
      drawRows();
    }
    // v11.39: 拖拽收尾兜底。
    try { window.addEventListener("blur", function () { endDrag(); }); } catch (eBl) {}
    list.addEventListener("mousedown", function (e) {
      var t = e.target;
      if (!t || !t.getAttribute || t.getAttribute("data-grip") === null) return;
      var p = parseInt(t.getAttribute("data-grip"), 10);
      if (isNaN(p) || p < 0 || p > CARD_N - 1) return;
      dragPos = p;
      drawRows();          // 让被拖的那行带上 .dragging
      e.preventDefault();  // 别顺手选中文字
      dragMove = function (ev) {
        // v11.39: 按键已全部抬起却还在收 mousemove ⇒ 那次 mouseup 丢了, 就地收尾
        if (ev && typeof ev.buttons === "number" && ev.buttons === 0) { endDrag(); return; }
        if (dragPos < 0) return;
        var to = posFromY(list, ev.clientY);
        if (to < 0 || to > CARD_N - 1) return;
        // v11.21(外审 #1): 位置**没变就不重建** —— 原先 drawRows() 在 if 外面, 每次
        //   mousemove(哪怕只移了 1px)都要重建整个列表 innerHTML + 重绑 9 个 onchange,
        //   拖动时肉眼可见发涩。只有跨过一行边界才需要重建。
        if (to !== dragPos) {
          CARD_ORDER = orderMove(CARD_ORDER, dragPos, to);
          dragPos = to;
          drawRows();
        }
      };
      dragUp = function () { endDrag(); };
      document.addEventListener("mousemove", dragMove);
      document.addEventListener("mouseup", dragUp);
    });

    // v10.1: 阈值输入 —— 数值来自 jsx 下发的默认值/上次生效值
    //   原生 spinner 仍然 `-webkit-appearance: none` 藏着(见 style.css), 但 type=number 保留:
    //   ↑↓ 键、滚轮缩放、min/step 校验都还在, 只是不画那两个按钮。
    function drawTh() {
      var el = $("setTh");
      if (!el) return;
      var h = "", i, j, f;
      for (i = 0; i < TH_FIELDS.length; i++) {
        f = TH_FIELDS[i];
        // v12.38: tiny 一行的单位列换成下拉(pt / mm, 默认 pt)。
        //   ⚠ 别的行仍是纯文字 .th-unit —— 只有这一项有"同一件事的两种量法"。
        var unitHtml = (f.k === "tiny")
          ? '<select class="th-sel" id="thu_tiny" title="切换单位(内部一律按 pt 判定，换算 1pt = 0.35278mm)">' +
            '<option value="pt"' + (TINY_UNIT === "pt" ? " selected" : "") + ">pt</option>" +
            '<option value="mm"' + (TINY_UNIT === "mm" ? " selected" : "") + ">mm</option>" +
            "</select>"
          : '<span class="th-unit">' + (f.unit || "") + "</span>";
        var stepHtml = (f.k === "tiny") ? tinyStep() : f.step;
        var minHtml = (f.k === "tiny") ? tinyMin() : f.min;
        // v12.40: 符号紧跟数字, 不塞 label 外面 —— label 是 flex:1 且右对齐(见 .th-name),
        //   所以 "名称 [符号]" 的符号永远停在距输入框 8px 的同一列, 8 行读下来是一条竖列。
        //   ⚠ 裸 "<" 在 innerHTML 里会被当成标签开头, 必须走实体。
        var opHtml = (f.op === "<") ? "&lt;" : (f.op === ">") ? "&gt;" : (f.op || "");
        h += '<div class="th-row">' +
          // v11.114: label 上的 title 来自 TH_FIELDS 的 hint。
          //   ⚠ 前半段 '<label class="th-name" for="th_' 必须保持原样 —— bt68 拿它做形态断言。
          '<label class="th-name' + (f.cls ? " " + f.cls : "") + '" for="th_' + f.k + '"' +
          (f.hint ? ' title="' + esc(f.hint) + '"' : "") + ">" + esc(f.label) +
          '<span class="th-op">' + opHtml + "</span></label>" +
          '<input type="number" class="th-in" id="th_' + f.k + '"' +
          // v10.46(审查 P1-2 次要问题): min 0 -> 1 —— jsx 的 pfThApply 对 <=0 的值
          // 逐项回落默认(填 0 = 静默用默认值, 无任何提示); 想回默认直接清空
          // (缺项留空 = 回落默认, 语义一致且可见)。
          ' step="' + stepHtml + '" min="' + minHtml + '">' +
          // v10.1: 单位列**无条件**生成(空就空着) —— 否则没单位的两行少一个节点,
          //   在 flex space-between 下输入框会被推到更靠右, 7 行左边界就不齐了。
          unitHtml +
          "</div>";
      }
      el.innerHTML = h;
      for (j = 0; j < TH_FIELDS.length; j++) {
        (function (k) {
          var inp = $("th_" + k);
          if (!inp) return;
          inp.onchange = function () { onThChange(k, inp); };
          // v11.39: 失焦补一次重填 —— onThChange 里的 fillDraftInputs 会跳过
          //   当前聚焦的输入框(v10.46 P1-2, 为了不打断输入), 但 v10.46 的注释假设的
          //   "失焦时会重填"这条路径**根本不存在**(没人监听 blur) ⇒ 焦点框的值永远不刷新,
          //   联动纠正的结果看不清; 清空后也不会显示回落到的默认值。这里把这条路补上。
          // v13.02: 失焦先比"输入框现值"与"草稿值的显示串" —— 相同就不当编辑过。
          //   原实现无条件 onThChange: tiny 按 mm 显示时是四舍五入后的两位小数(6pt 显示为 "2.12"),
          //   聚焦又离开就会被写回 6.008pt(纯漂移), 还会把 TH_DIRTY 置真。
          inp.onblur = function () {
            var curV = thDraftV(k);
            var shown = (curV === undefined) ? "" : String((k === "tiny") ? tinyDisp(curV) : curV);
            if (String(inp.value) === shown) { fillDraftInputs(); return; }
            onThChange(k, inp);
            fillDraftInputs();
          };
        })(TH_FIELDS[j].k);
      }
      // v12.38: 单位切换 —— 只换"这把尺子", 不动数值本身:
      //   草稿里存的仍是 pt, 这里只把输入框按新单位重写一遍(4.2pt 切到 mm 就显示 1.48)。
      //   ⚠ 不重绘整行(重绘会丢焦点/丢光标), 只改 value / step / min 三个属性。
        var uSel = $("thu_tiny");
        if (uSel) uSel.onchange = function () {
          TINY_UNIT = (uSel.value === "mm") ? "mm" : "pt";
          var tIn = $("th_tiny");
          if (tIn) { tIn.step = tinyStep(); tIn.min = tinyMin(); }
          fillDraftInputs();
          TH_DIRTY = true;   // 单位也算一次编辑(确认时才落盘)
        };
    }

    // v13.21: 转曲保护设置移到确认框内的折叠面板，设置弹层只保留开关顺序与阈值设置
    drawRows();
    drawTh();
    fillDraftInputs();

    // v13.15: 设置页入口统一收成 openSetPage(tab)，顶栏齿轮打开设置弹层
    function openSetPage(tabName) {
      // v10.37: 进场快照 —— 三项即时项的"当时值", 供「关闭」整体回滚
      // v10.43(P1-b): 每次进场先把叠印草稿清空(上一次弹层可能改过没确认)
      SET_OVP = null;
      SET_SNAP = { ck: CARD_CK.slice(), order: CARD_ORDER.slice(), ovp: readOvpMode(), unit: TINY_UNIT };
      SET_OPEN = true;
      setTipShow("", false);
      setSetTab(tabName || "cards");
      mask.classList.remove("hidden");
      thDraftInit();                    // 以"当前生效值"起稿
      drawRows(); drawTh(); fillDraftInputs();
      applyOvpModeUI(SET_SNAP.ovp);     // v10.37: 确保卡体显隐 / seg 选中态与快照一致
      // v10.1: 默认值要到 jsx 才拿得全, 改成**第一次打开弹层**才问 ——
      //   面板一打开就自动扫描, 那次 res.th 已经把阈值带回来了, 所以正常路径下这里同步返回,
      //   不再多跑一次 jsx 解析(初版放在启动时, 会和自动扫描各 evalFile 一遍)。
      thEnsure(function () {
        if (!TH_DEF) return;
        // v11.6: 回调是异步的 —— 用户若已开始输入, 别把他的手输值盖回默认
        if (TH_DIRTY) return;
        // v11.39: 正在打字(change 还没触发 ⇒ TH_DIRTY 仍是 false)时不能重绘,
        //   否则 drawTh() 重建 innerHTML 会把手输值连同光标一起抹掉。改为只补空缺项。
        if (thFocusedKey()) { thDraftFillGaps(); return; }
        thDraftInit(); drawTh(); fillDraftInputs();
      }, true);
    }
    var gear = $("btnSet");
    if (gear) gear.addEventListener("click", function () { openSetPage("cards"); });
    // v10.1: 「确认」= 草稿落盘并关闭(阈值不会边打边存)
    var okSet = $("setOk");
    if (okSet) okSet.addEventListener("click", function () {
      closeSet(true);   // v10.37: 落盘(卡片开关 / 顺序 / 叠印版本 / 阈值)
      showNotice("设置已保存，点「开始检查」查看新结果。");
    });
    // v10.2: 「重置默认」点下**直接重置**(要求去掉确认弹窗) ——
    //   重置后仍停在设置弹层里, 开关/顺序/阈值一眼看得见全回到默认, 所以不需要再问一句。
    var rstSet = $("setReset");
    if (rstSet) rstSet.addEventListener("click", function () {
      thResetAll();
      drawRows(); drawTh(); fillDraftInputs();
      // v10.37: 重置只改草稿 ⇒ 提示改为"尚未保存"
      // v11.6: 默认值没拿到时 thDraftInit 会回落当前生效值(等于没重置) —— 明说, 不假装成功
      setTipShow(TH_DEF ? "已恢复默认，点「确认」保存" : "未读到默认值，请重开面板", !TH_DEF);
    });
    // 关闭 / 点遮罩一律**回滚**(closeSet(false)) —— 与「确认」明确区分(弹层只用鼠标点击关闭)
    var clo = $("setClose");
    if (clo) clo.addEventListener("click", function () { closeSet(false); });
    mask.addEventListener("click", function (e) { if (e.target === mask) closeSet(false); });
  }

  // ---------- 主流程 ----------
  // v8.0: keepNotice —— 操作后(转曲/嵌入)触发的刷新必须**保留**本次成功提示。
  var scanBusy = false;
  // v11.39: 扫描轮次号 —— 跨轮次竞态的唯一判据。
  var scanSeq = 0;

  // v10.42: 高度占位 —— 防"点完按钮页面跳回最上面"(反馈)。
  //   根因: run() 一进来就把 #results / #foot 清空, 文档高度瞬间塌到只剩顶栏,
  //     浏览器随即把 scrollTop 夹回 0(滚动位置就此丢失); 几十~几百毫秒后结果回填、
  //     高度恢复, 但位置已经回不去了 ⇒ 表现为"点一下按钮, 页面跳回顶部"。
  //   ⚠ 不用"记忆 scrollTop 再 scrollTo 回填": 那样在清空→回填之间会出现
  //     "先跳到顶、再跳回来"的可见闪动(扫描耗时越长越明显), 比现在更糟。
  function holdHeight(el) {
    if (!el) return;
    try { el.style.minHeight = el.offsetHeight + "px"; } catch (eH) {}
  }
  function releaseHeight(el) {
    if (!el) return;
    try { el.style.minHeight = ""; } catch (eR) {}
  }
  // v8.8: 加 keepError —— 一键操作失败时 execAction 先 showError 再刷新结果，
  //   而 run() 一进来就把 #error 加 hidden ⇒ 失败原因瞬间被抹掉、用户只看到新一轮结果。
  function run(keepNotice, keepError) {
    if (!inCEP()) {
      showError("未检测到 CEP 环境。此页面需在 Illustrator 的扩展面板中运行。");
      return;
    }
    if (scanBusy) { showNotice("正在检查中，请稍候再试。"); return; }
    scanBusy = true;
    var mySeq = ++scanSeq;   // v11.39: 本轮号 —— 两枚计时器与回调都要据此判归属
    $("btnRun").disabled = true;
    $("loading").classList.remove("hidden");
    // v10.35: 删掉此处的**无条件**隐藏 —— 它把下方 `if (!keepError)` 直接废掉,
    if (!keepNotice) $("notice").classList.add("hidden");
    if (!keepError) $("error").classList.add("hidden");
    // v10.42: 清空前先占住高度, 否则页面塌高 ⇒ 滚动位置被夹回顶部(见 holdHeight 注释)
    holdHeight($("results"));
    holdHeight($("foot"));
    $("results").innerHTML = "";
    $("foot").innerHTML = "";

    var timedOut = false;
    var graceTimer = null;
    var timer = setTimeout(function () {
      if (mySeq !== scanSeq) return;   // v11.39: 已经不是本轮了 —— 别去动新一轮的按钮/提示
      timedOut = true;
      $("loading").classList.add("hidden");
      // v5.2 修复: 超时后必须恢复按钮,否则"开始检查"永久禁用,只能重开面板
      $("btnRun").disabled = false;
      // v8.1: 措辞改为"仍在继续" —— ExtendScript 无多线程,JSX 一旦开跑就停不下来;
      //   旧版在此宣告超时、回调又 `if (timedOut) return` 把已算完的结果丢掉 ⇒ 白转一场。
      showError("检查时间较长(超过 " + (BUSY_TIMEOUT_MS / 1000) + " 秒)。文档对象可能较多，后台仍在继续，完成后会自动显示结果。");
      // v10.60: 兜底解锁 —— 这里**不立即** scanBusy=false: 那是 v8.6 的"防双扫"
      //   口径(jsx 停不下来, 期间放行会让两次扫描各自渲染一遍)。但若 jsx 真挂死
      //   (回调永不返回), scanBusy 会永久为真 ⇒ 按钮虽已恢复、点下去只弹"正在检查中",
      //   面板等于锁死。故再挂一枚宽限计时器: 宽限期内回调到达即被 clearTimeout(见回调开头);
      //   仍未回 ⇒ 强解锁, 面板恢复可用(代价是极端情况可能多渲染一次, 可接受)。
      // v11.39: 兜底解锁也判轮次 —— 否则上一轮的宽限计时器会在新一轮跑到一半时
      //   把 scanBusy 放掉(紧接着就可能被第三次点击插队)。
      graceTimer = setTimeout(function () { if (mySeq === scanSeq) scanBusy = false; }, BUSY_TIMEOUT_MS);
    }, BUSY_TIMEOUT_MS);

    SCAN_CK = CARD_CK.slice(0); // v10.0: 记录本轮扫描用的开关快照(渲染占位卡按它判)
    // v10.1: 第 8 参 = 阈值串(空串则由 jsx 用 PF_TH_DEF 默认值)
    execJsx("runPreflight(" + ckArgs() + "," + thArg() + "," + swArg() + "," + txArg() + "," + stArg() + ");", function (data, raw) {
      // v11.39: 过期轮次的迟到回调 —— 只收掉自己那两枚计时器, 其余一概不碰。
      //   碰了就会把新一轮的 scanBusy / 按钮 / loading / 结果打乱(见 scanSeq 处的说明)。
      if (mySeq !== scanSeq) {
        clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        return;
      }
      // v8.1: 不再因超时丢弃迟到的结果 —— 照常渲染,并补一条"耗时较长"提示
      scanBusy = false;   // v8.6: 必须先解锁再分支 —— 下面有提前 return,漏了就锁死面板
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);   // v10.60: 撤掉超时兜底计时器
      $("btnRun").disabled = false;
      $("loading").classList.add("hidden");
      // v10.43: 成败两条路都要撤占位 —— 包一层 try/finally。
      //   失败分支的 return 原先直接跳过释放, #results 会留着上一轮高度的
      //   min-height, 下轮清空后成为"空高块", 又把滚动位置钉在错误的位置。
      try {
        if (!data || !data.ok) {
          showError((data && data.error) ? data.error
          : "检查脚本没有正常返回。请点右上角的刷新按钮重试；若仍不行，请确认扩展目录中的 jsx/preflight.jsx 存在。");
          return;
        }
        try {
          render(data);
          if (timedOut) showNotice("检查耗时较长，结果已更新。");
        } catch (renderErr) {
          showError("渲染出错 [" + JS_BUILD + "]: " + renderErr.message);
        }
      } finally {
        releaseHeight($("results"));
        releaseHeight($("foot"));
      }
    });
  }

  // v5.2: 报错时顺带隐藏成功提示,避免红绿两个提示框同屏
  function showError(msg) {
    var el = $("error");
    el.textContent = msg;
    el.classList.remove("hidden");
    $("notice").classList.add("hidden");
    $("notice").classList.remove("warn");
  }

  // 成功提示(绿色,5 秒后自动消失)
  // v5.2 修复: 计时器存变量,新提示先清掉旧的 —— 否则连续操作时
  // 第一条的计时器会把第二条刚显示的提示提前隐藏
  var noticeTimer = null;
  function showNotice(msg) {
    var el = $("notice");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("warn");
    el.classList.remove("hidden");
    $("error").classList.add("hidden");
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(function () { el.classList.add("hidden"); }, 5000);
  }

  // 部分成功但有失败项的提示(黑底琥珀边,5 秒自动消失；与成功绿条/整败红条区分开)
  function showWarn(msg) {
    var el = $("notice");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("warn");
    el.classList.remove("hidden");
    $("error").classList.add("hidden");
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(function () { el.classList.add("hidden"); }, 5000);
  }

  // ---------- 油墨样本行渲染(⑫ 拆分后两张卡共用) ----------

  // v11.39: 删掉 NBSP / padInkDesc / markLightChannels 三个函数。
  //   ⚠ 功能没有丢: 标白仍在 inkSegs(第 2 参 markLight)、列对齐仍在 .ik-cv > i。
  //   ⚠ 配套删掉了 ink-align.js 里对这三个函数的抽取式断言(那套前提已不存在)。
  //   ⚠ 只用于"看个深浅"，不做颜色管理；纯黑 K100 在深底上看不见，故另给浅一档边框。
  function inkCssColor(desc) {
    var g = function (k) {
      var mm = new RegExp(k + "(\\d+(?:\\.\\d+)?)").exec(desc || "");
      return mm ? parseFloat(mm[1]) / 100 : 0;
    };
    var C = g("C"), M = g("M"), Y = g("Y"), K = g("K");
    var f = function (v) { return Math.round(255 * (1 - v) * (1 - K)); };
    return "rgb(" + f(C) + "," + f(M) + "," + f(Y) + ")";
  }
  function inkBorderOf(desc) {
    var mm = /rgb\((\d+),(\d+),(\d+)\)/.exec(inkCssColor(desc));
    if (!mm) return "#4a4a4a";
    var lum = 0.299 * (+mm[1]) + 0.587 * (+mm[2]) + 0.114 * (+mm[3]);
    return lum < 70 ? "#8a8a8a" : "#4a4a4a";   // 近黑的色块用浅一点的边框, 否则在 #1b1b1b 上看不见
  }
  // v11.27: 色值单元格 —— 有 CMYK 就拆 4 列定宽, 否则(线宽)整串一格
  function inkCvCell(desc, hasC, markLight) {
    var segs = hasC ? inkSegs(desc, markLight) : null;
    if (!segs) return '<span class="ik-cv ik-cv1">' + esc(desc) + "</span>";
    var out = '<span class="ik-cv">', i;
    for (i = 0; i < segs.length; i++) out += "<i>" + segs[i] + "</i>";
    return out + "</span>";
  }

  // v11.27: 把 "C40 M30 Y30 K100" 拆成 4 段，供表格**逐列定宽**对齐。
  //   旧表格版直接输出整串 ⇒ 因为不是等宽字体, "C0" 和 "C100" 后面的 M 起始位置对不齐。
  //   现在每个分量一个 <i>, CSS 给固定宽度, 四列严格对齐。(markLight 的标白仍然保留)
  function inkSegs(desc, markLight) {
    var mm = /^C(\d+) M(\d+) Y(\d+) K(\d+)$/.exec(String(desc == null ? "" : desc));
    if (!mm) return null;
    var lim = thv("light");
    var ok = (typeof lim === "number" && isFinite(lim) && lim > 0);
    var out = [], i, f, v;
    for (i = 1; i <= 4; i++) {
      f = "CMYK".charAt(i - 1) + mm[i];
      v = parseInt(mm[i], 10);
      out.push((markLight && ok && v > 0 && v < lim) ? '<b class="ink-w">' + f + "</b>" : esc(f));
    }
    return out;
  }

  // v11.24(B2): 一行 = [色块/线] 位置 色值 数值 ×数量。
  function inkLi(srcLabel, s, markLight, n) {
    if (typeof s === "string") s = { name: "", where: "", desc: s };
    var d = String(s.desc === undefined ? "" : s.desc);
    var hasC = /^C/i.test(d);
    var mk;
    if (hasC) {
      var col = inkCssColor(d);
      // v11.40: 描边色短线补上与圆点同款的 1px 边框 —— v11.24 只给圆点做了"近黑换浅边"
      //   (见 978 行注释), 短线漏了 ⇒ K100 这类近黑描边在 #1b1b1b 卡底上直接融进去,
      //   只能靠后面的 CMYK 数字猜。边色仍走 inkBorderOf(), 与圆点同一套判断。
      //   ⚠ 高度 2 -> 4 配 border-box: 内容仍是 2px 本色(粗细不变), 上下各 1px 让给边框;
      //     行盒是 18px(.ink-tbl li 的 line-height), 4px 撑不起来 ⇒ 零位移。
      //   ⚠ 写内联不新开类: ink-align.js 有 indexOf('class="ik-line"') 精确断言和
      //     /ik-dot|ik-line/g 计数断言, 加类名会让两条误报。
      //   ⚠ 内联顺序 background 在前: bt85 靠"内联以 height 起头"这个特征认出线宽块,
      //     彩色描边若也以 height 起头, 那条断言会认错对象。
      mk = (s.where === "\u63cf\u8fb9")
        ? '<i class="ik-line" style="background:' + col + ';height:4px;box-sizing:border-box;border:1px solid ' + inkBorderOf(d) + '"></i>'
      : '<i class="ik-dot" style="background:' + col + ';border-color:' + inkBorderOf(d) + '"></i>';
    } else {
      var mmp = parseFloat(d);
      if (isNaN(mmp)) mmp = 0;
      mk = '<i class="ik-line" style="height:' + (mmp >= 0.08 ? 2 : 1) + 'px;background:#b6b6b6"></i>';
    }
    // v8.0: jsx 的分档改用 CMYK 原值求和(带小数),这里显示时统一四舍五入回整数
    var tail = s.total !== undefined ? "= " + Math.round(s.total) : "";
    var cnt = (n && n > 1) ? "\u00d7" + n : "";
    var src = "[" + srcLabel + "] ";
    var nm = s.name ? s.name + " " : "";
    // v11.25: 文字用的是"字色", 不能显示成"填充" —— 只有图形才分填充/描边
    var whTxt = (srcLabel === "文字") ? (s.where === "描边" ? "描边" : "文字") : (s.where || "");
    var wh = whTxt ? whTxt + " " : "";
    var title = src + nm + wh + d + (tail ? " " + tail : "") + (cnt ? " " + cnt : "");
    return '<li title="' + esc(title) + '">' + mk +
      '<span class="ik-wh">' + esc(whTxt || "\u2014") + "</span>" +
      inkCvCell(d, hasC, markLight) +
      '<span class="ik-vl">' + esc(tail) + "</span>" +
      '<b class="ik-n">' + esc(cnt) + "</b></li>";
  }
  // 问题块标题: 名称 N 处
  //   原因: 窄面板(≤280px)下 22px 的按钮会把「油墨总量220~300」挤成两行(实测 40px);
  //   而要让标题"省略号降级"就必须给 .row-t 加 overflow:hidden —— 按钮在它内部
  //   会被一起裁掉。挪出来之后: .row-t 可缩可省略, 按钮恒 16px 不被裁,
  //   .row-h 仍靠 margin-left:auto 贴右。间距由 .ink-block 的 gap:8px 提供。
  //   所以下面四处的 capHint 也一并 处 -> 个, 否则标题说"3 个"、右边提示却说"仅列出前 20 处"。
  function inkBlock(name, n, lvl, hint, sub) {
    return '<div class="ink-block"><span class="row-t">' + esc(name) + ' <b class="' +
      (lvl === "bad" ? "bad-t" : "warn-t") + '">' + n + "</b> 个</span>" +
      (sub ? inkLocBtn(sub) : "") +
      (hint ? '<span class="row-h">' + esc(hint) + "</span>" : "") + "</div>";
  }
  // v11.53: 卡⑥ 每块自己的定位按钮 —— 只选中**这一块**的问题对象。
  //   原话: "油墨那块的选择不要放在徽标左侧，放到我框起来的地方，每个选择是选当前的内容，
  //          例如描边的只选描边的"。
  //   ⚠ sub 走 data-sub 传回 onLocate —— 白名单校验在 onLocate 里, 这里只管发。
  //   ⚠ 图标与卡头那颗同一 path/同一 viewBox, 只是显示 12×12(16px 盒)。
  //   ⚠ v11.55 同上: viewBox 按**墨迹形心**对称, 不是按包围盒。
  //   ⚠ v12.20 起卡头那颗已删, 这里是**全站唯一**的定位按钮生成器(locBtnAt)。
  // v11.63: 把卡⑥ 的块内定位按钮抽成通用版 —— 合并后的「图片」卡要在两段各放一颗
  //   (4 = 未嵌入的链接图, 5 = 分辨率偏低的图)。svg 与几何必须与卡⑥ 完全一致。
  function locBtnAt(n, sub, tip) {
    return '<button class="ink-loc" data-locate="' + n + '"' +
      (sub ? ' data-sub="' + sub + '"' : "") +
      ' title="' + esc(tip || "只选中这一块的问题对象(锁定/隐藏的只提示位置，不改状态)") + '">' +
      // v12.72(原话: "用我发的这个形状吧" —— 直接给了设计稿的 SVG path):
      //   v12.71 是拿她那张截图**反算拟合**的(三顶点 + 三圆角), 已经够像; 但有原始矢量就用原始的。
      //   原 path 在 "0 0 1118.91 1329.08" 的画布里, 12 段三次贝塞尔 —— 是一条**描出来的轮廓**
      //   (四条边都带微弧, 不是规则三角形), 墨迹 1118.91×1329.08 ⇒ 宽高比 0.8419,
      //   和截图实测的 32:38(0.842) 完全对得上。
      //   ⇒ 只做**等比归一化**: 缩放成高 8.8、墨迹包围盒中心落在 (5,5), 换到 "0 0 10 10"。
      //     其余一个字没改: fill="currentColor"(#9c9c9c, hover+active 转白)、无描边、12px / 16px 盒。
      //   和截图逐像素比 IoU **0.963**(v12.71 那版拟合是 0.919)。
      //   ❗ 一律用 C(原图就是 C) —— 别改成 A: bt117 按"数字两两成对"取样, A 的 7 个数会把取样错位。
      '<svg viewBox="0 0 10 10" width="12" height="12" aria-hidden="true">' +
      '<path fill="currentColor" d="M1.315 1.567 C1.326 0.771 2.252 0.309 2.88 0.805 C4.575 2.093 6.281 3.367 7.979 4.652 C8.111 4.752 8.246 4.851 8.373 4.959 C9.037 5.525 8.63 6.647 7.794 6.721 C7.207 6.779 6.619 6.836 6.032 6.894 C5.793 6.918 5.553 6.938 5.315 6.968 C5.123 6.993 4.953 7.077 4.809 7.204 C4.701 7.299 4.601 7.405 4.501 7.509 C3.992 8.035 3.49 8.57 2.979 9.094 C2.466 9.637 1.551 9.425 1.337 8.707 C1.304 8.605 1.296 8.5 1.296 8.394 C1.296 7.265 1.31 2.714 1.315 1.567 Z"/>' +
      '</svg></button>';
  }
  function inkLocBtn(sub) {
    return locBtnAt(6, sub, "");
  }
  // v7.7: 相同样本合并成一行(行尾 " ×n"),再截到前 cap 组。
  //   返回 {html, shown}: shown = 屏幕上实际体现了多少"原始样本条数"(供截断提示判断);
  //   合并后 5 行可涵盖 >5 条原始样本,故提示条件须与 shown 比,不能与"行数"比。
  function inkRows(rows, cap, tbl) {
    var order = [], map = {}, i, r, s, key, g;
    for (i = 0; i < rows.length; i++) {
      r = rows[i]; s = r.s;
      key = r.l + "\u0001" + (s.name || "") + "\u0001" + (s.where || "") +
            "\u0001" + s.desc + "\u0001" + (s.total === undefined ? "" : s.total);
      if (!map[key]) { map[key] = { l: r.l, s: s, ml: !!r.markLight, n: 0 }; order.push(key); }
      map[key].n += (s.n > 0 ? s.n : 1);   // 有 n 用 n(全量真值);无 n(旧 jsx)按 1 条累计
    }
    // v7.9: 油墨总量块按"从高到低"展示。jsx 里 文字/图形 是两个独立的池(各自 top-5),
    //   拼起来跨来源就不单调了 —— 这里合并后再全局排一次,保证数字真正递减;
    //   色版1~4% 块的样本没有 total,比较值为 -Infinity ⇒ 稳定排序保持原顺序,不受影响。
    order.sort(function (a, b) {
      var ta = map[a].s.total, tb = map[b].s.total;
      if (ta === undefined) ta = -Infinity;
      if (tb === undefined) tb = -Infinity;
      // v8.7: 两侧都无 total 时会算出 -Infinity - (-Infinity) = NaN, 而比较器返回 NaN
      //   属规范未定义行为(当前只是 V8 恰好把它当作 0 才保住稳定序) —— 显式返回 0。
      if (ta === tb) return 0;
      return tb - ta;
    });
    // v11.75(选 A): 输出全部组, 第 cap+1 组起由 pfExpandHtml 加 hidden 折叠;
    //   shown 仍只累计默认可见的前 cap 组 —— 截断提示的判断口径不能跟着变。
    var use = order;
    var out = '<ul class="' + (tbl ? "ink-tbl" : "list") + '">', shown = 0;   // v11.24: 油墨卡用表格, 叠印卡保持 list
    for (i = 0; i < use.length; i++) {
      g = map[use[i]];
      if (!cap || i < cap) shown += g.n;
      out += inkLi(g.l, g.s, g.ml, g.n);   // v11.39: 第 5 参 tbl 已删(那一支不可达)
    }
    out += "</ul>";
    return { html: out, shown: shown };
  }

  // ---------- 渲染 ----------
  // ---------- v11.75(选 A): 样本名单「默认 5 条 + 卡内展开全部」 ----------
  //   仍用 B 的「标题行注入 SVG」, 不退回方案页 C 的负外边距 + 伪元素硬提回上一行:
  //   ⚠ 不能靠 .row-t 撑开: .ink-block .row-t 是 flex:0 1 auto, 不吃剩余宽度;
  //     也不能靠 float: flex item 上 float 被忽略, 普通 div 里 float 箭头还会掉出行盒。
  // ⚠ 这是**字符串级**后处理: 预览沙箱没有真 DOM, 但它也要拿到增强后的 HTML。
  // ⚠ v11.79: capHint 已停用、row-h 不再渲染; inkRows 的截断计数口径仍一个字不改。
  var PF_EXPAND_ARROW =
    '<button type="button" class="pf-exp-arrow" data-pf-expand="1" ' +
    'title="展开全部" aria-label="展开全部">' +
    '<svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<polyline points="3,1 7,5 3,9"/></svg></button>';
  function pfDefaultShow() {
    var c = thv("cap");
    return (typeof c === "number" && isFinite(c) && c > 0) ? c : 5;
  }
  function pfExpandHtml(html) {
    var cap = pfDefaultShow();
    var src = String(html).replace(/<ul class="(?:list|ink-tbl)"[^>]*>[\s\S]*?<\/ul>/g, function (block) {
      var n = 0;
      var out = block.replace(/<li\b/g, function (tag) {
        n++;
        return n > cap ? '<li hidden data-pf-x' : tag;
      });
      if (n <= cap) return out;
      return out.replace(/^<ul class="([^"]*)"/, '<ul class="$1 pf-has-more"');
    });
    return src.replace(
      /(<div(?:\s[^>]*)?>(?:(?!<\/?div)[\s\S])*?<\/div>)\s*(<ul class="[^"]*pf-has-more[^"]*"[^>]*>)/g,
      function (m, head, ulOpen) {
        var out = head.replace(/<\/div>$/, PF_EXPAND_ARROW + "</div>") + ulOpen;
        // 有截断提示时 .row-h 自己带 margin-left:auto, 箭头不能再抢 auto(会平分空间
        //   把提示挤到行中间); 改成只跟 6px, 让「提示 + 箭头」一起被推到右侧。
        return /class="row-h"/.test(head)
          ? out.replace('class="pf-exp-arrow"', 'class="pf-exp-arrow pf-exp-after-h"')
        : out;
      });
  }
  function pfCardKey(card) {
    var h = card.querySelector ? card.querySelector(".card-head > span:first-child") : null;
    return h ? String(h.textContent || "") : "";
  }
  function pfSetCardOpen(card, open) {
    var rows = card.querySelectorAll ? card.querySelectorAll("[data-pf-x]") : [];
    var i;
    for (i = 0; i < rows.length; i++) {
      if (open) rows[i].removeAttribute("hidden"); else rows[i].setAttribute("hidden", "");
    }
    if (card.classList) {
      if (open) card.classList.add("pf-expanded"); else card.classList.remove("pf-expanded");
    }
    // v11.75: 一张卡可能有多段名单(如图片卡的链接图 / 低清图), 每段前各有一枚按钮,
    //   必须整卡一起改文案, 否则只有第一枚变「收起」, 其余仍写「展开全部」会误导。
    // v11.76(B): 控件里是 SVG, 写 textContent 会把图标冲掉 —— 只换悬停/无障碍文案。
    var btns = card.querySelectorAll ? card.querySelectorAll("[data-pf-expand]") : [], b;
    for (b = 0; b < btns.length; b++) {
      btns[b].setAttribute("title", open ? "收起" : "展开全部");
      btns[b].setAttribute("aria-label", open ? "收起" : "展开全部");
    }
    // v11.79: 样本上限提示整体停用 ⇒ 不再有 .row-h, 展开态也不再改「已显示全部」。
  }
  function pfSaveExpanded() {
    try {
      var cards = document.querySelectorAll ? document.querySelectorAll(".card.pf-expanded") : [], keys = [], i;
      for (i = 0; i < cards.length; i++) {
        var k = pfCardKey(cards[i]);
        if (k) keys.push(k);
      }
      localStorage.setItem(PF_EXPAND_KEY, keys.join("\u0001"));
    } catch (e) {}
  }
  function pfRestoreExpanded() {
    try {
      var saved = String(localStorage.getItem(PF_EXPAND_KEY) || "");
      if (!saved) return;
      var set = {}, parts = saved.split("\u0001"), i;
      for (i = 0; i < parts.length; i++) set[parts[i]] = 1;
      var cards = document.querySelectorAll ? document.querySelectorAll(".card") : [], j2;
      for (j2 = 0; j2 < cards.length; j2++) {
        if (set[pfCardKey(cards[j2])]) pfSetCardOpen(cards[j2], true);
      }
    } catch (e) {}   // 预览沙箱没有 querySelectorAll 时静默跳过, 不能让它带崩整次 render
  }
  function onExpandToggle(btn) {
    var card = btn.parentNode;
    while (card && !(card.classList && card.classList.contains("card"))) card = card.parentNode;
    if (!card) return;
    pfSetCardOpen(card, !card.classList.contains("pf-expanded"));
    pfSaveExpanded();
  }

  // ============================================================
  // v12.67: 卡片**装配表** —— 一张卡 = 一条 { 标题, 开关位, 生成函数 }。
  //   ⚠ 下标 = cards[] 位次 = ckArgs() 的位序(0..9), 与 CARD_ORDER / CK_NAMES 同源。
  //     加一张卡 = 表里加一行 + CK_NAMES 加一个名字 + ckArgs 加一位, 不再动 render()。
  //   ⚠ 生成函数仍是 function renderCardX(d, scanCk); **门控搬到 safeCard** ——
  //     各卡内部原来那句 scanCk[i] ? … : "" 全部去掉(11 处), 输出逐字节不变。
  // ============================================================
  var CARD_SPECS = [
    { t: "画板", i: 0, f: renderCardArtboard },
    { t: "隐藏", i: 1, f: renderCardHidden },
    { t: "字体", i: 2, f: renderCardFont },
    { t: "图片", i: 3, f: renderCardImages },
    { t: "油墨 · 描边", i: 4, f: renderCardInkStroke },
    { t: "叠印", i: 5, f: renderCardOverprint },
    { t: "色板", i: 6, f: renderCardSwatch },
    { t: "清理", i: 7, f: renderCardCleanup },
    { t: "专色描边", i: 8, f: renderCardSpotTrap },
    { t: "对照", i: 9, f: renderCardSnapshot }
  ];

  // ------------------------------------------------------------

  function render(d) {
    lastDocKey = docKey(d); // v5.6: 记录文档指纹,供焦点切换比对
    LAST_SCAN = d;          // v11.104: 供各确认框报数量
    // v10.1: 阈值随结果一起回传(jsx 的 PF_TH_DEF 是唯一真源) —— 面板只显示, 不保存默认值。
    // v11.6: ⚠ 只更新生效值, **不再**顺手写 TH_DEF。d.th 是"生效值"(用户改动已叠加在上),
    //   不是出厂默认 —— 原 `if (!TH_DEF) TH_DEF = d.th` 把它当默认值, 且 `!TH_DEF` 保证
    //   只写一次、永不更正 ⇒ 用户改过的阈值就此变成"默认值", 「重置默认」重置到自己的值。
    if (d && d.th) { PF_TH = d.th; }
    // v3.9: 文件名/路径/构建号统一放底部 footer(原顶部信息条已移除)
    var foot = $("foot");
    // v7.2: 去掉常显的"JS构建 <戳>"——平时只是调试信息(版本号顶栏 <span class="ver"> 已可见;
    //       出错时 showError 仍会带上构建号)。footer 只留文件名/路径/符号提示。
    //   ⚠ .foot-ms 与 .fms-detail 必须**互为兄弟**(toggleMsDetail 用 nextElementSibling 取)。
    //   ⚠ d.ms 缺失(旧 jsx 缓存 / 前置段失败)时回落到旧的两行(fname + fpath),
    //     否则页脚会变成空的 —— 文件名再怎么说也是必须看得见的那一项。
    var ftrSym = (d.symbols && d.symbols.count > 0)
      ? '<span class="fbuild">符号 ' + d.symbols.count + " 个" +
        (d.symbols.truncated ? "(仅列出前 " + thv("scan") + " 个)"
        : (d.symbols.scanned ? "(已检查内部内容)" : "(内部不可访问)")) + "</span>"
      : "";
    var ftrMain;
    if (!d.ms || !d.ms.length) {
      ftrMain = '<span class="fname">' + esc(d.docName) + "</span>" +
        (d.docPath ? '<span class="fpath">' + esc(d.docPath) + "</span>" : "");
    } else {
      // d.ms 是 [[段名, 累计毫秒], ...], 两两相减得各段; 0.0s 的段也留着
      //   —— "这段几乎不花时间"本身是有用信息(排除法用得上)。
      var arr = d.ms, i, prev = 0, parts = [], total = 0, seg;
      for (i = 0; i < arr.length; i++) {
        seg = arr[i][1] - prev;
        parts.push('<span class="fms-seg">' + esc(arr[i][0]) + " " + (seg / 1000).toFixed(1) + "s</span>");
        prev = arr[i][1];
        total = arr[i][1];
      }
      // v12.58: 「遍历」这 57s 的明细(jsx 的 res.sub) —— 只列 ≥0.5s 的桶, 免得页脚过长。
      //   顺序与 jsx 一致: 出血 / 文字 / 图形油墨 / 图片 / 符号 / 结构。
      if (d.sub && d.sub.length) {
        var subs = [];
        for (i = 0; i < d.sub.length; i++) {
          if (!d.sub[i] || d.sub[i][1] < 500) continue;
          subs.push(esc(d.sub[i][0]) + " " + (d.sub[i][1] / 1000).toFixed(1) + "s");
        }
        if (subs.length) parts.push('<span class="fms-seg">遍历明细 ' + subs.join(" · ") + "</span>");
      }
      // tabindex+role: 键盘也能 Tab 到、回车展开(与鼠标同一条 data-pf-ms 通路)。
      // 明细**不用 querySelector 去取** —— 老测试(bt136)的假 DOM 节点只实现了
      //   getAttribute/setAttribute; 用最近兄弟 + 属性判状态即可。
      ftrMain = '<span class="fbuild foot-ms" data-pf-ms="1" ' +
        'data-pf-open="0" title="点击展开路径与各段耗时">' +
        '<span class="fname">' + esc(d.docName) + "</span>" +
        // v12.23(原话: "这个箭头方向不对, 默认和展开都不对"): 图标换成与卡内展开箭头
        //   **完全同一枚**(viewBox 0 0 10 10 + 右折线 3,1 7,5 3,9): 收起朝右 ▸、展开转 90°
        //   朝下 ▾。旧版是 viewBox 0 0 10 6 的下折线, 不转时朝下、转了朝左 —— 两个状态
        //   都跟面板里其它箭头反着来。
        '<svg class="fms-arw" viewBox="0 0 10 10" fill="none" stroke="currentColor" ' +
        'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<polyline points="3,1 7,5 3,9"/></svg>' +
        "</span>" +
        // ⚠ 明细必须是外层 span 的**下一个兄弟** —— toggleMsDetail 用 nextElementSibling 取。
        // v12.35(原话: "最下面这块的耗时放到文件路径下面"): 总耗时从文件名那行挪进展开区,
        //   顺序 = 完整路径 → 总耗时 → 各段。收起态只剩文件名, 一眼干净; 要看数就点开。
        //   ⚠ 总耗时必须自己占一行(block) —— 跟各段同流会读成"又一个段", 它是前面那些段的和。
        '<span class="fms-detail" hidden>' +
        (d.docPath ? '<span class="fms-path">' + esc(d.docPath) + "</span>" : "") +
        '<span class="fms-total">耗时 ' + (total / 1000).toFixed(1) + "s</span>" +
        parts.join("") + "</span>";
    }
    foot.innerHTML = ftrMain + ftrSym;

    // v10.0: 按"本轮扫描用的开关快照"判定占位卡(扫描后又改勾选不会拿旧数据当新结果显示)
    var scanCk = SCAN_CK || CARD_CK;

    // v12.67: 卡装配表(CARD_SPECS, 见 render 之上) —— 表里一行一张卡, 这里一次循环全铺。
    //   门控也归口: 卡在设置里关掉就**连算都不算**(旧版是算完再判, 结果一样、更省)。
    // v11.39 的逐卡兜底保持不变: 任一卡抛异常不许拖垮整页(旧 jsx 少回字段就会命中)。
    function safeCard(sp, d, scanCk) {
      if (!scanCk[sp.i]) return "";
      try { return sp.f(d, scanCk); } catch (e) {
        var why = (e && e.message) ? e.message : String(e);
        return card(sp.t, "bad", "渲染异常",
          '<div class="dim">这一卡的数据不完整，渲染时出错 —— ' + esc(why) +
          "。其余卡片不受影响，可先看其它卡。</div>");
      }
    }
    var cards = [];
    for (var ci = 0; ci < CARD_SPECS.length; ci++) cards[ci] = safeCard(CARD_SPECS[ci], d, scanCk);

    // v10.1: 按 CARD_ORDER 拼接 —— 卡片上下顺序可在「设置」里拖动调整。
    //   ⚠ 只影响渲染顺序; 传给 jsx 的卡开关仍按固定卡序(ckArgs()+swArg()), 否则 c1..c9 会错位。
    var html = "", _oi;
    for (_oi = 0; _oi < CARD_ORDER.length; _oi++) html += (cards[CARD_ORDER[_oi]] || "");
    $("results").innerHTML = pfExpandHtml(html);
    pfRestoreExpanded();   // v11.75: 重绘后按存档恢复各卡展开态
    // v10.42: 新内容已就位 ⇒ 撤掉占位高度(此后高度由真实内容决定; 滚动位置全程未被夹动)
    releaseHeight($("results"));
    releaseHeight($("foot"));

    // 复选框状态回填 + 变更保存(面板重绘后保持用户选择)
    // v5.6: 变更同步写入 localStorage,跨面板重开也保持
    var cs = $("chkShowAll"), cu = $("chkUnlockAll");
    if (cs) {
      cs.checked = CHK_SHOW;
      cs.onchange = function () {
        CHK_SHOW = cs.checked;
        try { localStorage.setItem(PF_KEYS.chkShow, cs.checked ? "1" : "0"); } catch (e) {}
      };
    }
    if (cu) {
      cu.checked = CHK_UNLOCK;
      cu.onchange = function () {
        CHK_UNLOCK = cu.checked;
        try { localStorage.setItem(PF_KEYS.chkUnlock, cu.checked ? "1" : "0"); } catch (e) {}
      };
    }
    // v11.16: 卡⑨「清理」三个勾选项回填 + 持久化(与上面几个复选框同一套写法)
    var clS = $("clStray"), clU = $("clUnpaint"), clT = $("clText");
    if (clS) {
      clS.checked = CLEAN_CK.stray;
      clS.onchange = function () { CLEAN_CK.stray = clS.checked; cleanSave(); };
    }
    if (clU) {
      clU.checked = CLEAN_CK.unpainted;
      clU.onchange = function () { CLEAN_CK.unpainted = clU.checked; cleanSave(); };
    }
    if (clT) {
      clT.checked = CLEAN_CK.text;
      clT.onchange = function () { CLEAN_CK.text = clT.checked; cleanSave(); };
    }
    // v9.5: 叠印卡「解锁全部」回填 + 持久化(与转曲卡两个复选框同一套写法)
    var co = $("chkOvpUnlock");
    if (co) {
      co.checked = CHK_OVP_UNLOCK;
      co.onchange = function () {
        syncOvpUnlock(co.checked);
      };
    }
    // v11.91: 卡⑥ 四色黑块的「解锁全部」—— 同一套写法, 独立存档键
    var rbU = $("chkRbUnlock");
    if (rbU) {
      rbU.checked = CHK_RB_UNLOCK;
      rbU.onchange = function () {
        CHK_RB_UNLOCK = rbU.checked;
        try { localStorage.setItem(PF_KEYS.chkRbUnlock, rbU.checked ? "1" : "0"); } catch (e) {}
      };
    }
    // v10.14: 分级版规则勾选回填 + 持久化(与 chkOvpUnlock 同一套写法; id 加 t 前缀防两版冲突)
    var tcw = $("tChkClearWhite"), tak = $("tChkAddK100"), tou = $("tChkOvpUnlock");
    if (tcw) {
      tcw.checked = CHK_CLEAR_WHITE;
      tcw.onchange = function () {
        CHK_CLEAR_WHITE = tcw.checked;
        try { localStorage.setItem(PF_KEYS.chkClearWhite, tcw.checked ? "1" : "0"); } catch (e) {}
      };
    }
    if (tak) {
      tak.checked = CHK_ADD_K100;
      tak.onchange = function () {
        CHK_ADD_K100 = tak.checked;
        try { localStorage.setItem(PF_KEYS.chkAddK100, tak.checked ? "1" : "0"); } catch (e) {}
      };
    }
    if (tou) {
      tou.checked = CHK_OVP_UNLOCK;
      tou.onchange = function () {
        syncOvpUnlock(tou.checked);
      };
    }
    // v11.87: 卡⑨ 描边宽输入 —— 改完立即落盘(只写 localStorage, 不重扫、不重绘:
    //   一重扫整页刷新, 输入框会失焦, 边改边看数字的用户体验直接崩)。
    //   非法值(空 / 0 / 负数 / 非数字)不落盘, v13.02 起回填当前生效值 —— 不能把 0/abc 留在框里
    //   (否则框里显示 0、点按钮时确认框却是旧值, 两边对不上); 超上限(>10)夹到 10 并回显。
    var twIn = $("inpTrapW");
    if (twIn) {
      twIn.onchange = function () {
        var v = parseFloat(twIn.value);
        if (isNaN(v) || v <= 0) { twIn.value = String(TRAP_W); return; }   // v13.02: 非法值回填生效值
        if (v > 10) { v = 10; twIn.value = "10"; }   // 与 jsx 侧钳位一致, 顺手纠正显示
        TRAP_W = v;
        try { localStorage.setItem(PF_KEYS.trapW, String(v)); } catch (eTWw) {}
      };
    }
    // v12.48: 卡⑨ 描边对齐 —— 与描边宽同一套: 只落盘 + 就地改那行换算提示, 不重扫。
    //   ⚠ 已加过描边的对象不受影响(jsx 侧 kept), 所以卡片上不提示"需要重跑"。
    // v12.50/v12.51: 下拉换成两格分段 —— 点一下换 .on, 不再有系统菜单。
    var taSeg = $("segTrapAlign");
    if (taSeg) {
      taSeg.onclick = function (ev) {
        var cell = ev && ev.target ? ev.target : null;
        while (cell && cell !== taSeg && !cell.getAttribute("data-v")) cell = cell.parentNode;
        if (!cell || cell === taSeg) return;
        var v = cell.getAttribute("data-v") === "inside" ? "inside" : "center";
        TRAP_ALIGN = v;
        try { localStorage.setItem(PF_KEYS.trapAlign, v); } catch (eTAw) {}
        var cells = taSeg.querySelectorAll("i[data-v]"), ci;
        for (ci = 0; ci < cells.length; ci++) {
          cells[ci].className = (cells[ci].getAttribute("data-v") === v) ? "on" : "";
        }
        var eq = $("trapEq");
        if (eq) eq.textContent = trapEqText();
      };
    }
    // v11.90: 卡⑩ 对照透明度 —— 与上一段同一套: 只落盘, 不发 jsx、不重扫。
    //   2026-11-19 选的是「改动只在下次重建时生效」⇒ 这里绝不能顺手去改层里的 opacity,
    //   否则就变成"即时生效"了。5~95 夹紧, 与 jsx 的 PF_SNAP_OP_MIN/MAX 对齐。
    var opIn = $("inpTrapOp");
    if (opIn) {
      opIn.onchange = function () {
        var v = parseInt(opIn.value, 10);
        if (isNaN(v)) { opIn.value = String(SNAP_OP); return; }   // v13.02: 非法值回填生效值
        if (v < 5) { v = 5; opIn.value = "5"; }
        if (v > 95) { v = 95; opIn.value = "95"; }
        SNAP_OP = v;
        try { localStorage.setItem(PF_KEYS.snapOp, String(v)); } catch (eSow) {}
      };
    }
  }

  // v12.82: 出血四边文案压缩 —— 单位只在末尾出现一次; 四边同值时收成「四边 Xmm」。
  //   旧写法逐边各带单位("上 0mm、下 0mm、左 0mm、右 0mm"), 一条画板就多出 3 个 mm 的噪声。
  function pfEdgeText(es) {
    var n = 0, i, same = true, v0 = 0;
    try { n = es ? es.length : 0; } catch (e0) { n = 0; }
    if (n === 0) return "";
    var nf = function (v) { return (typeof v === "number" && isFinite(v)) ? v : 0; };
    v0 = nf(es[0].mm);
    for (i = 1; i < n; i++) { if (nf(es[i].mm) !== v0) { same = false; break; } }
    if (n === 4 && same) return "四边 " + v0 + "mm";
    var parts = [];
    for (i = 0; i < n; i++) parts.push(es[i].edge + nf(es[i].mm));
    return parts.join(" ") + "mm";
  }

  function renderCardArtboard(d, scanCk) {
    // ===== 1. 画板 · 出血 · 色彩(v4.0: 色彩模式并入,原第2项移除) =====
    var cmOk = d.colorMode === "CMYK";
    var abRows = "";
    for (var i = 0; i < d.artboards.length; i++) {
      var a = d.artboards[i];
      abRows += "<tr><td>" + esc(a.name) + (i + 1 === d.activeArtboard ? ' <span class="dim">(当前)</span>' : "") +
        '</td><td>' + bnum(a.w) + " × " + bnum(a.h) + "mm</td></tr>";
    }
    var bleedLevel = "ok";
    function bnum(v) { return (typeof v === "number" && isFinite(v)) ? v : 0; }
    // 出血不足 3mm 的画板名单(v3.4: 多画板文档逐板实测,只列有问题的)
    var bleedHtml = "";
    var bl = (d.bleed && d.bleed.artboards) ? d.bleed : null;
    var badAbs = [];   // v10.28
    if (bl && bl.supported) {
      for (var bi = 0; bi < bl.artboards.length; bi++) {
        var ba = bl.artboards[bi];
        if (ba.insufficient) {
          // v12.82: 逐边不再各带单位 —— 由 pfEdgeText 输出「四边 0mm」/「上0 下0 左2.9mm」
          var es = (ba.shortEdges && ba.shortEdges.length)
            ? pfEdgeText(ba.shortEdges)
            : ((ba.worstEdge ? ba.worstEdge + " " : "最小边 ") + bnum(ba.minMm) + "mm");
          badAbs.push("<li>" + esc(ba.name) + " <span class='dim'>(" + es + ")</span></li>");
        }
      }
      if (badAbs.length) {
        bleedLevel = "warn";
        bleedHtml = '<div class="pf-exp-head"><span>出血不足 ' + thv("bleed") + 'mm 的画板 <b class="warn-t">' + badAbs.length + "</b> 个</span></div>" +
          '<ul class="list">' + badAbs.join("") + "</ul>";
      } else {
        bleedHtml = '出血全部 ≥ ' + thv("bleed") + 'mm，达标。';
      }
    } else {
      bleedHtml = '<span class="dim">无法测量</span>';
    }
    // 合并级别: RGB(坏)优先于出血(黄) — bad > warn > ok
    var c1Level = cmOk ? bleedLevel : "bad";
    // v4.0 形态A: 色彩模式永远平铺一行
    // v11.62: "色彩模式: CMYK" -> "色彩模式 CMYK" —— 冒号统一去掉(见 renderMissingFonts 注释)
    // v12.84: 加 .cm-line —— 行尾内距归零后靠这 10px 与上方清单分开
    var cmHtml = cmOk
      ? '<div class="cm-line">色彩模式 <b class="good">CMYK</b></div>'
    : '<div class="cm-line">色彩模式 <b class="bad-t">RGB</b> · 请转 CMYK (文件 → 文档颜色模式)。</div>';
    // v4.3: 徽标配色由色彩模式自身决定(CMYK=绿 / RGB=红),
    // 左边条颜色才代表整卡状态(出血不足=黄 / RGB=红),两者解耦
    // v5.0: 出血不足时右上角追加"出血不足"徽标(黄底),与色彩徽标并列
    var bleedChip = (bleedLevel === "warn" && badAbs.length > 0)
      ? chip("warn", "出血不足") : "";
    return card("画板", c1Level, cmOk ? "CMYK" : "RGB",
      '<table class="kv">' + abRows + "</table>" + bleedHtml + cmHtml,
      cmOk ? "ok" : "bad", bleedChip);
  }

  function renderCardHidden(d, scanCk) {
    // ===== 2. 隐藏对象 =====
    var hd = d.hidden || { layerCount: 0, itemCount: 0, layerNames: [], truncated: false };
    var hdTotal = (hd.layerCount || 0) + (hd.itemCount || 0);
    // v11.66(选 B / P5): 卡片级与徽标级对齐 —— 原先是"卡黄条 + 红徽标", 看着像
    //   "卡片没那么严重、徽标却很严重"。隐藏对象确实要处理 ⇒ 统一升到 bad。
    var hdLevel = hdTotal > 0 ? "bad" : "ok";
    var hdHtml = "";
    if (hdTotal === 0) {
      // v7.1: 去掉冗余的"未发现"——卡片标题已表明检查项,正文直说状态
      hdHtml = '无隐藏图层、隐藏对象。';
    } else {
      var hdHint = (hd.layerNames && hd.layerCount > hd.layerNames.length) ? capHint("个") : "";
      // v7.1: 去掉冗余的"发现"
      hdHtml = rowHead('隐藏图层 <b class="warn-t">' + (hd.layerCount || 0) + "</b> 个 · 隐藏对象 <b class='warn-t'>" +
        (hd.itemCount || 0) + "</b> 个。", hdHint);
      if (hd.layerNames && hd.layerNames.length) {
        hdHtml += '<ul class="list">' + hd.layerNames.map(function (n) { return "<li>图层 " + esc(n) + "</li>"; }).join("") + "</ul>";
      }
      // v5.18: "隐藏内容不会出现在导出结果中…"提示灰字按用户要求移除
      // v7.1: 配额提示去掉"对象过多,"前缀(与"仅列出前 N"语义重复)
      if (hd.truncated) hdHtml += '<div class="dim">(仅列出前 ' + thv("scan") + ' 个)</div>';
      // v10.15: 「删除全部隐藏对象」按钮(zhiban 同源移植) —— 只删对象, 隐藏图层本身保留。
      //   仅在**可见图层内确有隐藏对象**(itemCount>0)时显示 —— 隐藏图层的对象不在删除范围,
      //   若隐藏内容全来自隐藏图层, 按钮点了也无目标 ⇒ 不显示, 避免误导。
      var hdDeletable = (hd.itemCount || 0) > 0;
      if (hdDeletable) {
        hdHtml += '<div class="action-row"><button class="btn-action" id="btnDelHidden">删除全部隐藏对象</button></div>';
      } else if ((hd.hiddenLayerItems || 0) > 0) {
        hdHtml += '<div class="dim">隐藏内容均位于隐藏图层内，不在删除范围</div>';
      }
    }
    // v5.20: 有隐藏内容时徽标转红(左边条维持黄色,仅徽标级别改 bad)
    // v11.66(P1/P2): "12 个" -> "隐藏 12 个"(原写法数字打头、没名词); ok 态 "无" -> "无隐藏"。
    return card("隐藏", hdLevel, hdTotal > 0 ? "隐藏 " + hdTotal : "无隐藏",
      hdHtml, hdTotal > 0 ? "bad" : "ok");
  }

  function renderCardFont(d, scanCk) {
    // ===== 3. 字体转曲 =====
    // v5.14: 转曲状态与缺失字体是两个独立状态,徽标并列显示(修 bug: 原三目
    // 二选一,"未转曲 8 个"与"缺字体 1"只能显示一个);同卡 1 的双徽标形态
    var fHtml = "", fLevel, fChip, fChipLevel;
    var missingFonts = (d.fonts && d.fonts.missingFonts) ? d.fonts.missingFonts : [];
    var hasMissing = missingFonts.length > 0;
    // v11.66(P1): 补量词 —— "缺字体 2" -> "缺字体 2 个"
    var missChip = hasMissing ? chip("bad", "缺字体 " + missingFonts.length) : "";
    var tinyChip = "";
    // v5.24: htx 提前计算——全转曲文案与徽标合并计数都要用
    var htx = (d.hiddenText && d.hiddenText.count > 0) ? d.hiddenText : null;
    // v12.20: 定位按钮从卡头下移到正文 —— 有未转曲文字时落在「未转曲文本框 N 个」
    //   这一行末尾, 全转曲但缺字体时落在「缺失字体 N 个」后; 两者都无则不给按钮
    //   (与旧 fLoc 同一口径: totalText>0 || htx || hasMissing)。
    //   ⚠ 图标用 .ink-loc(16px 盒 / 12px 图标), 与卡⑥ 块内那颗完全同款。
    var fLocBtn = (d.fonts.totalText > 0 || htx || hasMissing)
      ? locBtnAt(3, "", "选中全部文本框(锁定/隐藏的只提示位置，不改状态)") : "";
    // v12.37: 「缺失字体」块单独一颗 —— 只选**用了缺失字体**的文本框(jsx n=3/sub=miss)。
    //   旧口径是这块复用 fLocBtn(选全部文本框), 未转曲态干脆不给按钮 ⇒ 卡上写着「缺失字体 2 个」
    //   却没法只把这 2 个挑出来。判据与缺失检测同源(pfIsFontMissing), 不会"卡上 2 个、按钮选 40 个"。
    var fMissBtn = hasMissing
      ? locBtnAt(3, "miss", "选中使用了缺失字体的文本框(锁定/隐藏的只提示位置，不改状态)") : "";
    if (d.fonts.outlined) {
      fLevel = hasMissing ? "bad" : "ok";
      fChip = "已转曲";
      fChipLevel = "ok"; // 转曲状态本身是好的,徽标不跟随卡片红色;缺失风险由并列徽标承担
      // v5.24: 文案改单句"可见文字 已全部转曲，另有 N 个隐藏文字未转曲"
      //   ⚠ 有隐藏文字时不能笼统说"无未转曲文字"(隐藏的也是文字) ⇒ 限定成"可见未转曲文字",
      //     后半句照旧报隐藏处数, 语义不矛盾。
      fHtml = htx
        ? '无可见未转曲文字，另有 <b class="warn-t">' + htx.count + '</b> 个隐藏文字未转曲。'
      : '无未转曲文字。';
      // v5.18: "隐藏图层/对象中的文字未计入…"提示灰字按用户要求移除
      if (hasMissing) fHtml += renderMissingFonts(missingFonts, fMissBtn);
    } else {
      fLevel = "bad";
      fChip = "未转曲 " + d.fonts.totalText;
      fChipLevel = "bad";
      // v7.1: 去掉冗余的"发现"与"涉及"
      //   包成单个 item 后 gap 只剩"文字块 ↔ 箭头"一处, 而箭头靠 margin-left:auto 贴右, 不受影响。
      var parts = '<div class="pf-exp-head"><span>未转曲文本框 <b class="warn-t">' + d.fonts.totalText + "</b> 个</span>" + fLocBtn + "</div>";
      if (d.fonts.names.length) {
        // v5.0: 字体名可能超长(罕见),同样单行截断+title 悬停看全名
        parts += '<ul class="list">' + d.fonts.names.map(function (n) {
          var full = decodeImgName(n);
          // v11.82: 去掉 JS 侧硬截断 —— 原来 truncName(full, 34) 先把名字砍到 34 字,
          //   面板拉宽(无 max-width, 可以很宽)时明明放得下也只显示 34 字。
          //   单行省略已由 CSS `.trunc` 按**像素宽**做(text-overflow:ellipsis), 交给它才对。
          return '<li class="trunc" title="' + esc(full) + '">' + esc(full) + "</li>";
        }).join("") + "</ul>";
      }
      if (hasMissing) parts += renderMissingFonts(missingFonts, fMissBtn);
      fHtml = parts;
      if (d.fonts.truncated) fHtml += '<div class="dim">(仅列出前 ' + thv("scan") + ' 个)</div>';
    }
    // v13.35: 正常中英混排已逐字收齐真实字体名参与缺字检测，不再单列「混合字体未检测」；
    //   只有字体名真读不出的文本框才提示未参与缺字检查。
    var unF = (d.fonts && d.fonts.unreadableFonts) ? d.fonts.unreadableFonts : 0;
    if (unF > 0) fHtml += '<div class="dim">另有 <b class="warn-t">' + unF +
      '</b> 个文本框字体名读不出，未参与缺失字体检测。</div>';

    // v12.29(选 B): 文本溢出块重新加回 —— 判据换成"字符数对账", 见 jsx 的 pfOversetInfo。
    //   ⚠ v12.33 起卡头补一颗"溢出"徽标(三态, 见下方 ovsChip)。v12.29 当时不补的理由是
    //     "三颗徽标 + 卡头定位按钮已占 253.9px(可用宽 300px)"; v12.20 把定位按钮移进正文后
    //     卡头只剩三颗, 才有位置。实测 4 颗在默认 420px 宽下占 329.3px(标题仍留 28px 全额),
    //     260px 极窄时靠 v11.66 的收缩省略兜底, 不会整颗消失。
    //   ⚠ "读不出"必须单独说出来 —— 只报"无溢出"而把读不出的帧吞掉, 正是 v11.60~v11.73 的病根。
    //   ⚠ 旧 jsx 没有 d.overset ⇒ 整块不出现, 面板行为与本版前完全一致。
    var ovs = d.overset || null;
    var ovsN = (ovs && ovs.count) ? ovs.count : 0;
    var ovsFail = (ovs && ovs.failed) ? ovs.failed : 0;
    if (ovsN > 0) {
      // v7.1 口径沿用: 省略号交给 .nm 自己降级, li 用 kv2 而不是 trunc。
      // v12.32: 行尾补定位按钮, 只选溢出的这批(jsx 侧 n=3 / sub=ovs)。
      fHtml += rowHead("溢出文本框 <b class=\"bad-t\">" + ovsN + "</b> 个",
        ovsN > ovs.samples.length ? capHint("个") : "",
        locBtnAt(3, "ovs", "选中所有溢出的文本框(锁定/隐藏的只提示位置，不改状态)")) +
        '<ul class="list">' + ovs.samples.map(function (s) {
          return '<li class="kv2" title="' + esc(s.t) + "  溢出 " + s.d + " 字\">" +
            '<span class="nm">' + esc(s.t) + "</span>" +
            '<span class="vl">+' + s.d + " 字</span></li>";
        }).join("") + "</ul>";
      if (ovsFail > 0) {
        fHtml += '<div class="dim">另有 <b class="warn-t">' + ovsFail + "</b> 个文本框读不出是否溢出。</div>";
      }
      fLevel = "bad";
    } else if (ovsFail > 0) {
      // 有读不出的帧却零命中 —— 不能说"无溢出"(那会变成假阴性), 只能说"没查全"。
      // v12.32: 走 rowHead 而不是裸文本 —— 裸文本没有上边距, 会紧贴上面的字体列表;
      //   而命中态那一行是 row-head(8px 上边距), 两个状态的块间距就不一致了。
      fHtml += rowHead("文本溢出未查全：<b class=\"warn-t\">" + ovsFail + "</b> 个文本框读不出。", "");
      fLevel = "bad";
    }
    // v12.34: 零命中时正文那行「无文本溢出。」**删掉** —— 结论已经收到卡头的绿徽标里,
    //   正文再写一遍就是同一句话说两次(而且它是一整行, 白占 22px 高)。
    //   ⚠ 全转曲时不挂徽标(文档里没有文本框, 溢出无从谈起), 那时"没有溢出"由「已转曲」承担。

    // v12.33/34: 溢出状态上卡头 —— **三态一颗**, 位置固定在徽标最右。
    //   未转曲: 无溢出 = 绿「无溢出」/ 有溢出 = 红「溢出 N 个」/ 读不出 = 黄「未查全」。
    //   已转曲: 一颗都不挂 —— 没有文本框, 绿「无溢出」跟「已转曲」并列是纯冗余(要求去掉)。
    //   ⚠ 第三态为什么只写"未查全"三个字: 4 颗徽标在默认 420px 下, 5 字版「溢出未查全」
    //     实测 332.5px, 加上标题 27.5 + 卡头内距 30 = 正好 360 的可用宽 ⇒ 差 0.5px 就出省略号。
    //     收到 3 字(316px)后留 24px 余量; "未查全"指的就是这卡的溢出检查没做全,
    //     正文「文本溢出未查全：N 个文本框读不出。」把话说全。
    //   ⚠ 旧 jsx 没有 d.overset ⇒ 不挂, 面板行为与本版前完全一致。
    var ovsChip = "";
    if (ovs && (ovsN > 0 || ovsFail > 0)) {
      ovsChip = ovsN > 0 ? chip("bad", "溢出 " + ovsN) : chip("warn", "未查全");
    } else if (ovs && !d.fonts.outlined) {
      ovsChip = chip("ok", "无溢出");
    }

    // v5.15: 极小字号,并入字体卡底部
    // v10.2: 合并为一档 —— 只有"小于阈值"这一条判定, 且直接标红(原先 <6 黄 / <5 红两级)。
    //   ⇒ 掉 badCount 与"其中 N 处小于 5pt"那一行; 徽标也从"有 <5pt 才红"变成一律红。
    var tiny = (d.tiny && d.tiny.count > 0) ? d.tiny : null;
    if (tiny) {
      // v5.17: 去掉小标题与建议灰字,只留计数与样本
      // v7.0: 截断提示回到标题行右侧(同一行、右对齐、不带括号)
      var tinyHint = (tiny.count > tiny.samples.length) ? capHint("处") : "";
      // v7.1: 去掉冗余的"发现"与"的文字"
      //   ⚠ .trunc 不再挂在 li 上(它是 white-space:nowrap + overflow:hidden,
      //     和 flex 布局打架), 省略号交给 .nm 自己降级; li 换 class="kv2"。
      //   ⚠ 单位紧排不带空格("4.2pt"), 与分辨率行的 "170.8ppi" 同一写法(v13.01 统一)。
      // v11.61(选 B): "3 处字号小于 6pt:" -> "小于 6pt 的文本 3 处:"
      //   ⚠ 阈值 thv("tiny") 必须夹在名词里、计数用 处 —— 改文案别把阈值挪到数字旁边,
      //     否则会读成"3 处 6pt"(像是在说字号恰好 6pt)。
      //   ⚠ 长度是实测定过的: 260px 面板下这一行的 .row-t 预算只有 124px(右侧还挂着
      //     截断提示)。"字号小于 6pt 的文本 3 处:" 实测 140px ⇒ 折成两行(40px 高);
      //     "小于 6pt 的文本 3 处:" 116px ⇒ 单行。别再往前加"字号"二字。
      // v12.37: 行尾补定位按钮 —— 只选这批小字号文本框(jsx n=3/sub=tiny),
      //   判据与检查端同一处(characterAttributes.size < 阈值), 不会把整篇文本框都选上。
      //   ⚠ 260px 面板下这一行右侧原来挂的是截断提示(capHint), 现在"文字 + 按钮 + 提示"共处一行:
      //     按钮带 margin-left:auto, 提示仍贴右, 与卡⑥ 的 .ink-block 同款, 不需要额外收文案。
      // v12.38: 阈值改**符号写法** —— "小于 6pt" -> "< 6pt"。
      //   省下的正是 260px 窄面板最缺的宽度: "小于" 两个汉字 ≈ 24px, "<" ≈ 8px,
      //   而这一行现在还要容下行尾那颗定位按钮。印刷稿件里 <、> 本来就是同行话。
      //   ⚠ 阈值仍夹在短语里、计数仍用"处"(v11.61 的口径不变): "< 6pt 的文本 3 处"。
      //   ⚠ 单位跟着设置走(tiny 可切 pt/mm): 一律走 sizeTxt, 别在这里拼 "pt" 字面量。
      //   ⚠ 符号用实体 &lt; 写 —— innerHTML 里裸 "<" 只要后面紧跟字母就会被当成标签
      //     ("<6pt" 会被解析成未知元素), 这里虽然有空格也不能赌。
      fHtml += rowHead("&lt; " + sizeTxt(thv("tiny")) + ' 的文本 <b class="bad-t">' + tiny.count + "</b> 处", tinyHint,
        locBtnAt(3, "tiny", "选中字号 < " + sizeTxt(thv("tiny")) + " 的文本框(锁定/隐藏的只提示位置，不改状态)")) +
        '<ul class="list">' + tiny.samples.map(function (s) {
          return '<li class="kv2" title="' + esc(s.t) + "  " + sizeTxt(s.pt) + '">' +
            '<span class="nm">' + esc(s.t) + '</span>' +
            '<span class="vl">' + sizeTxt(s.pt) + "</span></li>";
        }).join("") + "</ul>";
      // v11.66(P1): 补量词 —— "小字号 3" -> "小字号 3 处"(与"叠印 2 处"同词)
      tinyChip = chip("bad", "小字号 " + tiny.count);
      fLevel = "bad";
    }
    // v5.21: 隐藏文字统计(树遍历只扫可见,隐藏的单独列出;字体名已并入缺失检测)
    // v5.22: 文案理顺——隐藏文字必然未转曲(转曲了就不是文本框),直接说明
    // v5.24: 不再单列"隐文 N"徽标(并入下方合并计数);未转曲分支保留"勾选显示全部"引导
    if (htx && !d.fonts.outlined) {
      // v12.32: 包进 rowHead —— 这是一整块"隐藏文字"的结论, 不是上一条样本的附注;
      //   裸文本没有上边距, 会紧贴上面「小于 N pt 的文本」的样本列表(圈的正是这类)。
      // v12.37(问"这块要不要也加选择按钮"): **故意不给**。定位只选可见对象
      //   (pfLocOk 排除 hidden/锁定整条父链), 隐藏帧本就选不上, 点了只会回"全部 N 个隐藏未选"
      //   —— 而 v11.47 试过把隐藏文本帧直接塞进 selection, 真机 AI 当场崩(原生层, 接不住)。
      //   这一批的入口是同一张卡下面的「一键转曲」+ 勾「显示全部」, 不给按钮是刻意的。
      fHtml += rowHead('另有 <b class="warn-t">' + htx.count + "</b> 个隐藏文字未转曲" +
        (htx.missingCount > 0 ? "(缺字体 <b class='bad-t'>" + htx.missingCount + "</b> 个)" : "") +
        "，勾选「显示全部」可一并转曲。", "");
      // v10.39: 500 不再写死 —— 改读 jsx 下发的 htx.cap(唯一真源 = PF_TH_DEF.htCap)
      if (htx.truncated) fHtml += '<div class="dim">(仅列出前 ' + htx.cap + " 个)</div>";
    }
    // v5.24: 徽标合并计数——可见未转曲 + 隐藏文字合并为一个"未转曲 N 个"
    var totalOutline = d.fonts.totalText + (htx ? htx.count : 0);
    if (totalOutline > 0) {
      fChip = "未转曲 " + totalOutline;
      fChipLevel = "bad";
      fLevel = "bad";
    }
    // 一键转曲区(有未转曲文本框时显示)
    // 默认勾选"显示""解锁",此时转曲前会先解除隐藏/锁定(含图层与对象);
    // 取消某一项则保持该类状态不变,对应文字跳过不转
    // v5.22: 可见文字全转曲但存在隐藏文字时,按钮照常显示(否则提示勾选转曲却没有按钮)
    if (d.fonts.totalText > 0 || htx) {
      fHtml += '<div class="action-row">' +
        '<div class="chk-row">' +
        '<label class="chk" title="转曲时临时显示隐藏图层和隐藏对象，转完自动恢复隐藏"><input type="checkbox" id="chkShowAll"> 显示全部</label>' +
        '<label class="chk" title="解锁图层、锁定组与锁定对象，解锁后保持解锁状态"><input type="checkbox" id="chkUnlockAll"> 解锁全部</label>' +
        '</div>' +
        '<button class="btn-action" id="btnOutline">一键转曲</button>' +
        '</div>';
    }
    // v11.41: 有未转曲文字或缺字体 → 正文给定位按钮 (pfLocate(3) 选中全部 TextFrame)
    // v12.20: 按钮已在上面插进正文(未转曲行 / 缺失字体行), 卡头不再挂 —— 这里不再算 fLoc。
    return card("字体", fLevel, fChip, fHtml, fChipLevel, missChip + tinyChip + ovsChip);
  }

  // v11.63(选 C): 「图片嵌入」+「图片分辨率」合并成一张「图片」卡(九卡 → 八卡)。
  //   合并后必须处理掉四处矛盾(都只有合并才会冒出来):
  //     ① 卡头原来有两颗定位箭头(4 = 未嵌入的链接图 / 5 = 低清图), 形状一样、没有文字,
  //        用户分不清谁管谁 ⇒ 改成两段各一颗块内按钮(沿用卡⑥ 的 .ink-loc + data-locate),
  //        卡头不再挂定位按钮, 顺带把宽度还给标题。
  //   ⚠ 卡级判定随之分开(合并前"有链接图"就直接判 bad, 与"文件真的丢了"同级):
  //        缺失链接 → bad; 仅有链接 / 分辨率偏低 / 结果不完整 → warn; 否则 ok。
  function renderCardImages(d, scanCk) {
    // ===== 4. 图片(嵌入 + 分辨率) =====
    var im = d.images || {};
    var missN = im.missingCount || 0;
    var linkedN = im.linkedCount || 0;
    var embN = im.embeddedCount || 0;
    var rs = d.resolution || { total: 0, lowCount: 0, okCount: 0, unknownCount: 0, samples: [], truncated: false };
    // v11.56: "无法测量"或"扫描截断"都算检查不完整 —— 徽标必须先报未完成,
    //   不能再落进绿色"全部达标"。旧 jsx 没有 unknownCount, 回落 0。
    var rsUnknown = rs.unknownCount || 0;
    var rsIncomplete = (rs.truncated === true) || rsUnknown > 0;
    var lowN = rs.lowCount || 0;
    // v11.61(选 B): 名词打头、数字后置; v11.62: 标签尾无冒号; v11.63: 去掉重复的"图片"二字
    var srcRow = "嵌入 <b>" + embN + "</b> 张 · 链接 <b class='" +
      (linkedN ? "warn-t" : "good") + "'>" + linkedN + "</b> 张" +
      (missN ? " · 缺失 <b class='bad-t'>" + missN + "</b> 张" : "");
    var iHtml = "";
    // 卡级判定: 缺失(源文件真的丢了) > 偏低 > 结果不完整 > 仅有链接(常态, 只提醒) > 全部嵌入
    var iLevel = "ok", iChip = "全部嵌入";
    if (embN === 0 && linkedN === 0 && rs.total === 0) {
      iChip = "无图片";
    } else if (missN > 0) {
      iLevel = "bad"; iChip = "缺失 " + missN;
    } else if (lowN > 0) {
      // v11.64: "有 2 张偏低" -> "偏低 2 张" —— 与"缺失 1 张"同形, 也符合 v11.61 定的
      //   "名词打头 + 数字 + 量词"口径(旧写法是数字打头)。
      iLevel = "warn"; iChip = "偏低 " + lowN;
    } else if (rsIncomplete) {
      iLevel = "warn"; iChip = "未完成";
    } else if (linkedN > 0) {
      iLevel = "warn"; iChip = "有链接图";
    }
    // v11.64(选 B): 卡头补一颗**次徽标** —— 主徽标仍只报"最严重一档", 但叠加时
    //   (比如既有缺失又有低清)光一颗看不出还有别的活儿要干。
    //   根因是 v11.63 合并两卡把「嵌入状态」与「分辨率状态」压进了同一条优先级链 ——
    //   "全部嵌入"只是 iChip 的初值, 前面任何一档成立它就永远不出现。于是
    //   「3 张全嵌入 + 3 张都低清」卡头只剩「偏低 3 张」, 而"图都在文件里"这个安全信号消失。
    //   ⚠ 候选从字符串改成 {t,lv} 对象: 次徽标不再是清一色 warn, "全部嵌入"必须是绿。
    //   ⚠ 条件里要带 missN === 0: 缺了源文件的那张根本量不出 ppi, 这时说"全部达标"
    //     与同屏的「缺失 N 张」自相矛盾。带上它之后, 有缺失时这颗绿徽标永不出现。
    var iCand = [];
    if (missN > 0) iCand.push({ t: "缺失 " + missN, lv: "bad" });
    if (lowN > 0) iCand.push({ t: "偏低 " + lowN, lv: "warn" });
    if (rsIncomplete) iCand.push({ t: "未完成", lv: "warn" });
    // v12.10(选 B): 「有链接图」不在 iCand 里(它是常态, 挂卡头是噪音) ⇒ 下面的
    //   "首位相等才挂次位"对它永远不成立。后果: 有链接图且分辨率全清时, 主徽标是黄的
    //   「有链接图」、iCand[0] 却是「全部达标」⇒ 两者不等 ⇒ 绿徽标被吞掉,
    //   "虽然是链接图但分辨率都够"这个正面信号用户看不到。
    //   ⚠ 不可无条件 push —— 那样"有链接 + 有低清"会多挂一颗黄「有链接图」,
    //     正是上面"不报有链接图"那条注释要避免的噪音(bt130 的 #有链接不补 守着)。
    if (missN === 0 && linkedN > 0 && lowN === 0 && !rsIncomplete && rs.total > 0) {
      iCand.push({ t: "有链接图", lv: "warn" });
    }
    if (missN === 0 && linkedN === 0 && embN > 0) iCand.push({ t: "全部嵌入", lv: "ok" });
    if (missN === 0 && rs.total > 0 && lowN === 0 && !rsIncomplete) iCand.push({ t: "全部达标", lv: "ok" });
    // ⚠ 比较点必须写 .t —— 候选改成对象之后, 写 iCand[0] === iChip 恒为假, 次徽标会整片消失。
    var iChip2 = (iCand.length > 1 && iCand[0].t === iChip) ? chip(iCand[1].lv, iCand[1].t) : "";
    // 一张图都没有: 与卡②「无隐藏图层、隐藏对象。」同一形态, 不摆空行 (v11.67 ok 态统一)
    if (embN === 0 && linkedN === 0 && rs.total === 0 && !rsIncomplete) {
      iHtml = '无图片。';
    } else {
      // 段 1 的标题行用 .ink-block(不是 .row-head)—— 两个理由:
      //   ① 它是卡体首元素, CSS 的 `.card-body > :first-child{margin-top:0}` 会吃掉
      //      .ink-block 的 8px 上边距, 卡头间距与其它卡一致, 不会白多 8px;
      //   ② 段 2 的标题行也是 .ink-block, 它前面是 <ul>, 于是自动拿到 8px 上边距,
      //      两段之间不需要新加 CSS 就能分开(用 .row-head 的话这里只剩 1px)。
      iHtml = '<div class="ink-block"><span class="row-t">' + srcRow + "</span>" +
        (linkedN > 0 ? locBtnAt(4, "", "只选中未嵌入的链接图片(锁定/隐藏的只提示位置，不改状态)") : "") +
        "</div>";
    }
    if (im.linked && im.linked.length) {
      // v11.63: 小标题行「未嵌入」整行删掉 —— 上方块标题已经写着"链接 6 张",
      //   紧接着的清单只可能是这 6 个文件, 再挂一个小标题就是同一件事说两遍。
      iHtml += '<ul class="list">' + im.linked.map(function (it) {
        var fn = decodeImgName(it.name);
        var ff = decodeImgName(it.file);
        return '<li class="trunc" title="' + esc(ff) + '">' + (it.missing ? '<span class="warn-tri">⚠</span> ' : "") +
          // v11.82: 同字体名单 —— 不再 JS 硬截断(原 truncName(fn, 40)), 交给 CSS `.trunc`。
          esc(fn) + (it.missing ? ' <span class="bad-t">源文件不存在</span>' : "") + "</li>";
      }).join("") + "</ul>";
      // v6.9: 样本截断提示按用户要求删除(truncated 仍代表扫描配额上限,提示保留)
      if (im.truncated) iHtml += '<div class="dim">(仅列出前 ' + thv("scan") + ' 张)</div>';
    }
    // ---------- 段 2: 分辨率(v11.63 由独立卡并入) ----------
    //   ⚠ 只在真有位图或结果不完整时出现 —— 没有位图时"嵌入 N 张"已经说明完了,
    //     再补一句"文档无位图"是第三种重复。
    if (rs.total > 0 || rsIncomplete) {
      var rsHint = (lowN > rs.samples.length) ? capHint("张") : "";
      // 阈值用 &lt; 而不是裸 "<": 裸尖括号靠浏览器的容错解析成文本, 一致性差。
      iHtml += '<div class="ink-block"><span class="row-t">分辨率 &lt; ' + thv("reso") + "ppi <b class='" +
        (lowN ? "warn-t" : "good") + "'>" + lowN + "</b> 张 · 达标 <b class='good'>" + (rs.okCount || 0) + "</b> 张" +
        (rsUnknown > 0 ? " · 无法判定 <b class='warn-t'>" + rsUnknown + "</b> 张" : "") +
        "</span>" +
        (lowN > 0 ? locBtnAt(5, "", "只选中分辨率偏低的图片(锁定/隐藏的只提示位置，不改状态)") : "") +
        (rsHint ? '<span class="row-h">' + esc(rsHint) + "</span>" : "") + "</div>";
      if (rs.samples.length) {
        // v5.0: 文件名先 URL 解码再截断显示;完整名放 title(悬停可查)
        iHtml += '<ul class="list">' + rs.samples.map(function (s) {
          var full = decodeImgName(s.name);
          // v11.82: 不再 JS 硬截断(原 truncName(full, 34)), 交给 CSS `.trunc` 按像素宽省略。
          var ppiShow = (typeof s.ppi === "number" && isFinite(s.ppi)) ? (Math.round(s.ppi * 10) / 10) : s.ppi;
          // v11.57: 两列 + 单位前留空格, 与字号块同一套。v13.01: 改紧排 "170.8ppi"。
          return '<li class="kv2" title="' + esc(full) + "  " + ppiShow + 'ppi">' +
            '<span class="nm">' + esc(full) + '</span>' +
            '<span class="vl">' + ppiShow + "ppi</span></li>";
        }).join("") + "</ul>";
      }
      // v6.9: 样本截断提示按用户要求删除
      // v11.56: 措辞统一回 "(仅列出前 N 张)" 形态 —— 与卡②③④⑤ 的配额灰字行一致,
      //   但必须补一句"结果不完整": 截断意味着没扫完, 不能让人读成"扫过的都达标"。
      if (rs.truncated) iHtml += '<div class="dim">(仅列出前 ' + thv("scan") + " 张，结果不完整)</div>";
      // v11.56: 无法判定的图片必须显式说明, 不能让人把"欠缺数据"读成"全部通过"。
      if (rsUnknown > 0) {
        iHtml += '<div class="dim">有 <b class="warn-t">' + rsUnknown +
          "</b> 张图片无法读取分辨率(文件缺失、格式异常或缩放矩阵不可用)，这一节结果不完整。</div>";
      }
      // v5.18: "低于 300ppi…建议更换高清图源"提示灰字按用户要求移除
    }
    // 一键嵌入按钮固定在**卡末** —— 合并前它在卡④ 尾部, 直接拼在分辨率段后面会夹在正文中间。
    if (linkedN > 0) {
      iHtml += '<div class="action-row"><button class="btn-action" id="btnEmbed">一键嵌入</button></div>';
    }
    // v11.63: 卡头不再挂定位按钮 —— 两段各有一颗块内按钮(4 = 链接图 / 5 = 低清图),
    //   卡头再挂一颗只会让人分不清它选的是哪一边。
    return card("图片", iLevel, iChip, iHtml, null, iChip2);
  }

  function renderCardInkStroke(d, scanCk) {
    // ===== 6. 油墨 · 描边粗细 (v6.2: 方案 B —— 按"问题类型"分块,标题统一) =====
    var bt = d.black.text, bp = d.black.path;
    var bHtml = "";
    var bLevel = "ok";
    // v11.66(P2): 初值同无异常分支 —— "通过" 这个说法只在这张卡出现过, 与「无叠印/无未使用」不搭
    var bChip = "无异常";
    var totalBad = bt.bad + bp.bad;
    var totalWarn = bt.warn + bp.warn;
    var light = d.black.light || { count: 0, samples: [] };
    var lightN = light.count || 0;
    var thinN = bp.thin || 0;
    // v11.91: 四色黑(v12.14 起只看四通道之和 >= 设置里的 rbSum, 默认 330)
    //   —— 本卡唯一带红色动作按钮的块。
    //   ⚠ 旧 jsx(缓存里没有 richBlack 键)一律兜成 0 —— 否则 rb.count 读 undefined 会让
    //     "四色黑 0 个"的块凭空出现(undefined > 0 恒假, 但 rbN 传给 inkBlock 会显示 undefined)。
    var rb = d.black.richBlack || { count: 0 };
    var rbN = rb.count || 0;

    // v6.7: 合并"文字样本 + 图形样本"为一张表(文字在前),分组合并与截断统一交给 inkRows。
    //   此前两类样本各自拼接、最多 10 行,但截断提示只写了"前 5",与实际不符;现按用户口径真截到前 5 组。
    function inkMerge(a, b, cap, tbl) {
      var rows = [], i;
      for (i = 0; i < (a || []).length; i++) rows.push({ l: "文字", s: a[i] });
      for (i = 0; i < (b || []).length; i++) rows.push({ l: "图形", s: b[i] });
      return inkRows(rows, cap, tbl);
    }

    var blocks = "";
    // 块 1: 油墨总量>300(红) —— 文字 + 图形样本合并成一张表,按来源标 [文字]/[图形]
    if (totalBad > 0) {
      var badRows = inkMerge(bt.badSamples, bp.badSamples, thv("cap"), 1); // v6.7/v10.1: 合并后统一截到前 cap 条
      blocks += inkBlock("油墨总量 > " + thv("inkWarn"), totalBad, "bad", totalBad > badRows.shown ? capHint("个") : "", "over");
      blocks += badRows.html;
    }
    // 块 2: 油墨总量 220~300(黄)
    if (totalWarn > 0) {
      var warnRows = inkMerge(bt.warnSamples, bp.warnSamples, thv("cap"), 1); // v6.7/v10.1: 合并后统一截到前 cap 条
      blocks += inkBlock("油墨总量 " + thv("inkOk") + " ~ " + thv("inkWarn"), totalWarn, "warn", totalWarn > warnRows.shown ? capHint("个") : "", "heavy");
      blocks += warnRows.html;
    }
    // 块 3: 色版<5%(黄,CMYK 某分量) —— 用户指定排在描边块之前
    if (lightN > 0) {
      var lightRows = (light.samples || []).map(function (s) {
        return { l: s.src === "text" ? "文字" : "图形", s: s, markLight: true };  // v7.6: 过浅分量标白
      });
      var lightOut = inkRows(lightRows, thv("cap"), 1);   // v7.7/v10.1: 相同色值合并为 " ×n"
      blocks += inkBlock("色版网点 < " + thv("light") + "%", lightN, "warn", lightN > lightOut.shown ? capHint("个") : "", "light");
      blocks += lightOut.html;
    }
    // v9.4: 原"块 4 叠印"已拆成独立卡片(见下方"7. 叠印"), 卡片顺序保持"油墨 -> 叠印"。
    // 块 4: 描边<0.1mm(黄,仅图形) —— 相同宽度合并为 "描边 0.09mm ×3"
    // v7.8: jsx 已按 mm 去重并带 n(全量次数);这里仍按 mm 分组(旧 jsx 兜底),计数优先取 s.n
    if (thinN > 0) {
      // v11.39: thinSamples 一处判空一处不判 —— 截断提示那行直接读 .length
      //   (jsx 少回这个字段就抛, 整张油墨卡变红), 下面的遍历却写了 `|| []`。统一到一处。
      var thinArr = bp.thinSamples || [];
      blocks += inkBlock("描边 < " + thv("thin") + "mm", thinN, "warn", thinN > thinArr.length ? capHint("个") : "", "thin");
      var tOrder = [], tMap = {};
      thinArr.forEach(function (s) {
        var k = String(s.mm);
        if (!tMap[k]) { tMap[k] = { mm: s.mm, n: 0, names: [] }; tOrder.push(k); }
        tMap[k].n += (s.n > 0 ? s.n : 1);   // 有 n 用 n(全量真值);无 n(旧 jsx)按 1 条累计
        if (s.name) tMap[k].names.push(s.name);
      });
      // v11.24(B2): 与上面三块统一成表格 —— 线高按 mm 取 1/2px，粗细一眼可比
      blocks += '<ul class="ink-tbl">' + tOrder.map(function (k) {
        var g = tMap[k];
        var hpx = (g.mm >= 0.08) ? 2 : 1;
        var cnt = (g.n > 1) ? "\u00d7" + g.n : "";
        var txt = "[图形] " + (g.names.length ? g.names.join(" ") + " " : "") +
                  "描边 " + g.mm + "mm" + (cnt ? " " + cnt : "");
        return '<li title="' + esc(txt) + '">' +
          '<i class="ik-line" style="height:' + hpx + 'px;background:#b6b6b6"></i>' +
          '<span class="ik-wh">\u63cf\u8fb9</span>' +
          '<span class="ik-cv">' + esc(g.mm + "mm") + "</span>" +
          '<span class="ik-vl"></span>' +
          '<b class="ik-n">' + esc(cnt) + "</b></li>";
      }).join("") + "</ul>";
    }

    // ===== v11.91: 四色黑 → 单黑 =====
    //   位置: 四个"只报告"的块之后、灰色汇总行之前 —— 这是本卡唯一带红色动作按钮的块,
    //   放最后才不会被夹在一堆名单中间误点。
    // v11.94(审查): 量词「个」改「处」—— rbN 是 jsx 侧按**填充/描边各一次**累加的
    //   (jsx 的 black.richBlack.count 在两个写入点各 ++), 一个对象填充与描边都是四色黑
    //   会算 2。按 v11.61 定的口径「个 = 对象 / 处 = 落点」, 这里必须是「处」,
    //   否则卡头写「四色黑 2 个」而文档里其实只有 1 个对象。按钮 title 同步。
    if (rbN > 0) {
      blocks += '<div class="action-row">' +
        '<div class="chk-row">' +
        '<label class="chk" title="转换前先解锁图层、对象级锁定与锁定组；隐藏对象一律不碰"><input type="checkbox" id="chkRbUnlock"> 解锁全部</label>' +
        '</div>' +
        // v11.114(选 A): title 里点明「四色黑」与上面「油墨总量>300」是**两条线** ——
        //   问过"为什么外面检测 >300、转单黑却按 >320"。答案是这两个数管的不是一件事:
        //   300 是「要不要报给你看」的检测线, 另一个是「能不能安全地一键转单黑」的判断线。
        //   ⚠ **不要再硬编码这个数**: 前端现在有它的镜像(TH_KEYS 末位), 写死必然与设置又走散。
        '<button class="btn-action" id="btnRbK100" title="与上面的「油墨总量 > ' + thv("inkWarn") +
        '」是两条线：四色黑只看 C+M+Y+K 之和是否 ≥' + thv("rbSum") +
        '%，不看单个通道的深浅(这个数在设置里可改)。本按钮处理 ' + rbN +
        ' 处填充/描边(含文字描边)，转为 C0 M0 Y0 K100；只改颜色，不改叠印">四色黑转单黑</button>' +
        '</div>';
    }

    // 汇总行(灰):正常计数 + RGB/专色/混合色
    // v8.8: 一律 ||0 —— 旧 jsx 缓存里 black.path 没有 mixed 键，直接相加得 NaN，
    //   而 if(NaN) 恒假 ⇒ 「混合色」这段从上线起就没显示过。other = 渐变/图案。
    var rgbN = (bt.rgb || 0) + (bp.rgb || 0), spotN = (bt.spot || 0) + (bp.spot || 0),
        mixedN = (bt.mixed || 0) + (bp.mixed || 0), otherN = (bt.other || 0) + (bp.other || 0);
    // v11.62: "正常: 文字 N · 图形 N" -> "正常 文字 N · 图形 N"(卡片正文去冒号)
    var rest = "正常 文字 <b class='ink-n'>" + bt.ok + "</b> · 图形 <b class='ink-n'>" + bp.ok + "</b>";
    if (rgbN) rest += " · RGB <b class='warn-t'>" + rgbN + "</b>";
    if (spotN) rest += " · 专色 <b>" + spotN + "</b>";
    if (mixedN) rest += " · 混合色 <b>" + mixedN + "</b>";
    if (otherN) rest += " · 渐变/图案 <b>" + otherN + "</b>";
    if (bp.truncated) rest += " · 仅列出前 " + thv("scan") + " 个";
    blocks += '<div class="ink-rest">' + rest + "</div>";
    bHtml = blocks;

    // 徽标: v11.66(选 B / P4) 换成"主 + 次"两段式, 与图片卡同一口径。
    //   旧口径是一条互斥链: 有超标就只报"超标 N 处", 否则把 偏重/描边细/色版浅 三类
    //   **加成一个数**报"注意 N 处" —— 既看不出是哪一类, 超标时偏重也会被整段盖掉。
    //   ⚠ 候选只 push 上面四种; RGB/专色/混合色 仍只出现在灰色汇总行 —— 它们不属于
    //     "油墨总量/描边/色版" 这三类可下手的问题(要不要计入得单独拍板)。
    var bCand = [];
    if (totalBad > 0) bCand.push(["bad", "超标 " + totalBad]);
    // v11.91: 四色黑排在超标之后、偏重之前 —— 它和超标常是同一批对象(总墨量 >= rbSum),
    //   但"可以直接点一下修掉"比"偏重"更该被看见。两者都命中时徽标读作
    //   "超标 N 处 · 四色黑 M 处", 正好是"超标里有 M 处是四色黑"。
    if (rbN > 0) bCand.push(["bad", "四色黑 " + rbN]);
    if (totalWarn > 0) bCand.push(["warn", "偏重 " + totalWarn]);
    if (thinN > 0) bCand.push(["warn", "描边细 " + thinN]);
    if (lightN > 0) bCand.push(["warn", "色版网点浅 " + lightN]);
    if (bCand.length === 0) {
      // v11.66(P2): "通过" 太笼统, 与「无叠印 / 无未使用」这一族不搭 ⇒ 改「无异常」
      bChip = "无异常";
      // v11.67(选 C): 干净时补一句 ok 结论, 与其余五张卡同形「无 X。」。
      //   ⚠ 只加这一句, 不动下面的灰色汇总行(.ink-rest) —— 那行在**有问题时也在**
      //     (内容是"正常 N · RGB N · 专色 N"), 调亮它会在有问题的卡里跟真结论抢注意力。
      bHtml = '无异常。' + bHtml;
    } else {
      bLevel = bCand[0][0];
      bChip = bCand[0][1];
    }
    var bChip2 = bCand.length > 1 ? chip(bCand[1][0], bCand[1][1]) : "";
    // v9.4: 叠印已独立成卡(下一张),这里不再挂 extraChip,标题也去掉"叠印"二字
    return card("油墨 · 描边", bLevel, bChip, bHtml, null, bChip2);
  }

  function renderCardOverprint(d, scanCk) {
    // ===== 7. 叠印 (v9.4: 依要求从油墨卡拆出, 独立成卡) =====
    var ovp = d.black.overprint || { count: 0, samples: [] };
    var ovpN = ovp.count || 0;
    //   ⚠ 旧 jsx(缓存里没有 white/text/path 键)一律 ||0 —— 让 undefined 参与算术会得 NaN、
    //     而 if(NaN) 恒假 ⇒ 整段静默不显示(v8.8 的 black.path.mixed 就是这么栽的)。
    var ovpW = ovp.white || 0, ovpTx = ovp.text || 0, ovpPth = ovp.path || 0;
    // v11.56: 分级版"需处理"必须用 whiteClass(<1 的近白/纯白), 不能用精确 ==0 的 white。
    //   旧 jsx 没这个字段时回落 ovpW, 保持兼容。
    var ovpWCls = (typeof ovp.whiteClass === "number") ? ovp.whiteClass : ovpW;
    // v9.6: 其中落在锁定对象/图层/锁定组里的处数(旧 jsx 无此键 ⇒ ||0, 否则 if(undefined>0) 恒假、静默不显示)
    var ovpLocked = ovp.locked || 0;
    // v10.14: 四分类计数(旧 jsx 无 k100/spot/color 键 ⇒ ||0, 否则 NaN 恒假导致静默不显示)
    var ovpK100 = ovp.k100 || 0, ovpSpot = ovp.spot || 0, ovpColor = ovp.color || 0;
    // v12.17: 还没加叠印的单黑(K100) —— 与「单黑叠印」(已经加了)是两回事。
    //   旧 jsx 没有这个字段 ⇒ 兜成 0, 面板行为与之前完全一致(不会凭空冒出按钮)。
    var ovpK100Todo = ovp.k100Todo || 0;
    // v10.35: 叠印扫描是否被配额截断 —— 截断且 count=0 时**不能**说"无叠印"
    //   (漏检报通过是印刷上最危险的假阳性)。旧 jsx 无此键 ⇒ undefined, 走 !=== true 判否。
    var ovpTrunc = (ovp.truncated === true);
    var oHtml = "", oLevel = "ok", oChip = "无叠印";
    // v12.20: 定位按钮从卡头下移到正文 —— 两版叠印卡各一颗, 都落在各自的统计行末尾
    //   (简洁版「共 N 处叠印 …」行尾 / 分级版「需处理叠印」行内)。无叠印则不给。
    var oLocBtn = ovpN > 0
      ? locBtnAt(7, "", "选中全部带叠印的对象(锁定/隐藏的只提示位置，不改状态)") : "";
    if (ovpN > 0) {
      oLevel = "bad";
      // v10.22: 徽标并单枚(要求, 参考分级版"需处理 N · 正常 N"形态) ——
      //   "叠印 N 处" + 副徽标"白叠印 N 处" 两枚太长 ⇒ "叠印 N · 白 N" 一枚。
      oChip = "叠印 " + ovpN + (ovpTrunc ? "+" : "") +
        (ovpW > 0 ? " · 白叠印 " + ovpW : "");
      var oRows = (ovp.samples || []).map(function (s) {
        return { l: s.src === "text" ? "文字" : "图形", s: s };
      });
      var oOut = inkRows(oRows, thv("cap"), 1);   // v11.26: 叠印卡也改表格(B 方案, 不分组)
      // v9.7: 叠印汇总 —— 锁定 / 白色一并进标题行(原先各占一行: 一行灰字 + 一行正文),
      //   两段解释改挂 title 悬停提示 ⇒ 卡片净省 2 行, 且数字集中在一处更好对账。
      oHtml += rowHead("共 <b class='bad-t'>" + ovpN + "</b> 处叠印" +
        ((ovpTx || ovpPth) ? " · 文字 <b>" + ovpTx + "</b> · 图形 <b>" + ovpPth + "</b>" : "") +
        (ovpLocked > 0 ? ' · <span title="清除叠印时锁定对象默认跳过；勾选「解锁全部」可一并清除">锁定 <b class="warn-t">' + ovpLocked + "</b></span>" : "") +
        (ovpW > 0 ? ' · <span title="白色叠印后不再遮挡下层，印出来会花">白色 <b class="bad-t">' + ovpW + "</b></span>" : ""),
        ovpN > oOut.shown ? capHint("处") : "", oLocBtn);
      oHtml += oOut.html;
      // v10.36: 截断说明 —— 放在样本之后、动作区之前(先让用户看清已找到的, 再提示还有没扫完的)
      if (ovpTrunc) {
        oHtml += '<div class="dim">已达检查上限，叠印数可能不止 <b class="warn-t">' + ovpN +
          "</b> 处，未扫完的部分需人工复核。</div>";
      }
      // v9.7: 「其中白色叠印 N 处(…印出来会花)。」整行删除 —— 白色已并入上方标题行,
      //   危害说明移入该段的 title, 不再占用卡片高度。
      oHtml += '<div class="action-row">' +
        '<div class="chk-row">' +
        '<label class="chk" title="清除前先解锁图层、对象级锁定与锁定组；隐藏对象一律不碰"><input type="checkbox" id="chkOvpUnlock"> 解锁全部</label>' +
        '</div>' +
        '<button class="btn-action" id="btnOvpClear">一键清除叠印</button>' +
        '</div>';
    } else if (ovpTrunc) {
      // v10.35: 扫描达配额上限且未命中叠印 —— 不能说"无", 只能报"未完成"(灰徽标)。
      oLevel = "warn"; oChip = "未完成";
      oHtml = '已检查范围内<b class="warn-t">无叠印</b>，但已达检查上限，结果不完整。' +
        '<br><span class="dim">文档对象数超过本次检查配额，可能有叠印未被检查到。</span>';
    } else {
      oHtml = '无叠印。';
    }
    // v12.29: XMP 交叉校验 —— Illustrator 自己把「有没有可见叠印」写进文档元数据,
    //   拿它跟扫描结果对账: 元数据说"有"、我们一处都没扫到 ⇒ 叠印这条链路可能整条失效。
    //   ⚠ 只在"确定扫完(未截断)且零命中"时才说, 截断时本来就已经报"未完成"了。
    //   ⚠ 旧 jsx 没有 ovpXmp 键 ⇒ undefined, `=== true` 恒假, 面板行为与本版前完全一致。
    //   ⚠ 这是一条**提示**不是结论: 文档改过叠印但没保存时元数据可能陈旧, 故不升卡片级别、不加徽标。
    var ovpXmpHint = (ovpN === 0 && !ovpTrunc && d.black.ovpXmp === true)
      ? '<div class="dim">文档元数据标记为「含可见叠印」，但本次未检出叠印对象。若文档确有叠印，请复核此项检测。</div>'
      : "";
    // v11.101: 原先这里有一行「隐藏对象与图层不参与叠印检查。」挂在按钮下面 ——
    //   **整行删掉**。点按钮弹的确认框里本来就写着同一句("隐藏对象与图层不参与叠印检查,
    //   本操作也不会改动它们"), 卡片上再留一遍属于重复, 还白占一行高度。
    //   ⚠ 口径本身没变, 仍写在确认框 + README「卡 ⑦ 叠印」里。分级版那侧同步删了。
    var oExtra = "";
    if (ovpXmpHint) oHtml += ovpXmpHint;   // v12.29: 简洁版零命中时的 XMP 冲突提示

    // ---------- v10.14: 分级版卡体(四分类 + 规则动作; zhiban v0.7.x 同款, 全角已转半角) ----------
    //   口径: 单黑(k100)/专色(spot)=正常; 纯白(white)/彩色(color)=需处理。
    var tClsRow = function (n, label, tip, cls, extra) {
      var c = n > 0 ? cls : "dim";
      return '<div' + (tip ? ' title="' + tip + '"' : "") + '><b class="' + c + '">' + n + '</b> 个' + label +
        (extra || "") + "</div>";
    };
    var tHtml = "", tLevel = "ok", tChip = "无叠印";
    // v12.17: 「还没加叠印的单黑」也算要处理 —— 否则文档里一处叠印都没有时, 分级版
    //   连「单黑加叠印」这个勾选项都不出现, 这条规则等于无处下手。
    var tHasClear = (ovpWCls > 0 || ovpColor > 0);
    var tHasAddK100 = (ovpK100Todo > 0);
    if (ovpN > 0) {
      var tNeedN = ovpWCls + ovpColor, tNormN = ovpK100 + ovpSpot;
      tLevel = tHasClear ? "bad" : (tHasAddK100 ? "warn" : "ok");
      // v10.36: 截断时两个计数都只是下限 ⇒ 各加 "+"(与简洁版同口径)
      tChip = "需处理 " + tNeedN + (ovpTrunc ? "+" : "") + " · 正常 " + tNormN + (ovpTrunc ? "+" : "");
      tHtml += '<div class="ovp-cls">' +
        tClsRow(ovpK100, "单黑叠印", "C0 M0 Y0 K100: 压印后不再镂空，避免套印露白(正常)。全局印刷色按实际 CMYK 参与判定 —— 色板里勾了「全局色」的 black(K100) 也计入单黑", "good") +
        tClsRow(ovpSpot, "专色叠印", "专色、渐变、图案上的叠印(正常)", "good") +
        tClsRow(tNeedN, "需处理叠印",
          "近白/纯白叠印 " + ovpWCls + " 个(白色叠印后不再遮挡下层，印出来会花)；" +
          "彩色叠印 " + ovpColor + " 个(其余 CMYK / RGB 叠印)", "bad-t", oLocBtn) +
        "</div>";
      if (ovpLocked > 0) {
        tHtml += '<div class="dim">其中 <b class="warn-t">' + ovpLocked +
          '</b> 处位于锁定对象/图层，勾选「解锁全部」可一并处理。</div>';
      }
      tHtml += oOut.html;   // 样本行与简洁版同源(同一批样本, 不重复扫描)
      // v10.36: 截断说明(与简洁版同口径)
      if (ovpTrunc) {
        tHtml += '<div class="dim">已达检查上限，叠印数可能不止 <b class="warn-t">' + ovpN +
          "</b> 处，未扫完的部分需人工复核。</div>";
      }
      if (ovpWCls > 0 || ovpColor > 0) {
        // v12.17: 动作区已挪到 if/else 之外(见下方 tHasClear/tHasAddK100 那段) ——
        //   因为「只有待加单黑、一处叠印都没有」时也要出按钮, 不能再挂在这个分支里。
      }
    } else if (ovpTrunc) {
      // v10.35: 与简洁版同口径 —— 截断且未命中时不报"无", 报"未完成"
      tLevel = "warn"; tChip = "未完成";
      tHtml = '已检查范围内<b class="warn-t">无叠印</b>，但已达检查上限，结果不完整。' +
        '<br><span class="dim">文档对象数超过本次检查配额，可能有叠印未被检查到。</span>';
    } else {
      tHtml = '无叠印。';
    }
    if (ovpXmpHint) tHtml += ovpXmpHint;   // v12.29: 分级版同口径提示
    // v12.17: 「待加单黑的账」与动作区统一放在 if/else 之外 ——
    //   只要有得做(该清的叠印 / 该加的单黑)就出按钮, 两样都清零后按钮自动消失。
    if (tHasAddK100) {
      // 一处叠印都没有、只有待加单黑时: 卡头也换成它, 否则"需处理 0 · 正常 0"读不出重点。
      if (ovpN === 0 && !ovpTrunc) { tLevel = "warn"; tChip = "待加单黑 " + ovpK100Todo; }
      tHtml += '<div class="dim">未加叠印的单黑 <b class="warn-t">' + ovpK100Todo +
        "</b> 处，勾选「单黑加叠印」可一并加上。</div>";
    }
    if (tHasClear || tHasAddK100) {
      // 动作区 id 加 t 前缀: 与简洁版的 chkOvpUnlock/btnOvpClear 区分(两版同时渲染进 DOM)
      // 没有对应的活就不渲染那一颗勾选 —— 免得摆一个勾了也没用的框。
      tHtml += '<div class="action-row"><div class="chk-row">' +
        (tHasClear
          ? '<label class="chk" title="清除需处理叠印(近白/纯白 + 彩色 CMYK/RGB)对象的填充与描边叠印"><input type="checkbox" id="tChkClearWhite"> 清除需处理叠印</label>'
          : "") +
        (tHasAddK100
          ? '<label class="chk" title="为单黑(C0 M0 Y0 K100)对象的填充与描边新增叠印；全局印刷色按实际 CMYK 参与判定"><input type="checkbox" id="tChkAddK100"> 单黑加叠印</label>'
          : "") +
        '<label class="chk" title="执行前先解锁全部图层、对象级锁定与锁定组；隐藏对象一律不碰"><input type="checkbox" id="tChkOvpUnlock"> 解锁全部</label>' +
        '</div><button class="btn-action" id="tBtnOvpApply">执行勾选项</button></div>';
    }
    // v11.101: 与简洁版同步 —— 这句「隐藏对象与图层不参与叠印检查。」删掉(确认框里已有)。


    // 两版同时渲染进 #ovpDual, data-m 决定显隐(CSS); 选择记 pf_ovpMode, 默认 legacy(简洁版)
    var ovpMode = readOvpMode();   // v10.32: 统一读取口
    // ⚠ card() 写死 class="card", 两份卡需各自带 ovp-legacy / ovp-tiered 类供 CSS 切显隐;
    //   卡体内部不含该字面量, replace 首个(也唯一)开标签安全。
    var legacyCard = card("叠印 · 全清理", oLevel, oChip, oHtml, null, oExtra)
      .replace('<div class="card">', '<div class="card ovp-legacy">');
    var tieredCard = card("叠印 · 分级版", tLevel, tChip, tHtml, null, "")
      .replace('<div class="card">', '<div class="card ovp-tiered">');
    // ⚠ 叠印两版共用一个外壳(.ovp-dual), 按 data-m 只显一张 —— 表里的门控只管"整卡在不在"
    return '<div class="ovp-dual" id="ovpDual" data-m="' + ovpMode + '">' + legacyCard + tieredCard + "</div>";
  }

  function renderCardSwatch(d, scanCk) {
    // ===== 8. 色板 (zhiban v10.16/v0.7.8 移植) =====
    //   展示: 色板 / 渐变 / 图案 / 颜色组 的总数 · 在用 · 未使用; 未使用超 0 挂清理按钮。
    //   ⚠ jsx 侧这些字段只在卡⑧开启时才存在 —— 关掉(或旧版 jsx)一律当 null,
    //     不参与任何算术(NaN 会让 if 恒假 ⇒ 静默空白)。
    var sw = d.swatch || null;
    var gd = d.gradient || null;
    var pt = d.pattern || null;
    var sg = d.swatchGroup || null;   // 颜色组(旧版 jsx / 不支持时=null)
    var sHtml = "", sLevel = "ok", sChip = "无未使用";
    var sUnusedSw = 0, sUnusedGd = 0, sUnusedPt = 0, sAnyData = false;
    if (sw) { sAnyData = true; sUnusedSw = sw.unused || 0; }
    if (gd) { sAnyData = true; sUnusedGd = gd.unused || 0; }
    if (pt) { sAnyData = true; sUnusedPt = pt.unused || 0; }
    // v11.39: 颜色采集失败 ⇒ 整卡改"统计失败"态。
    if (sw && sw.usedFailed) {
      return card("色板", "warn", "统计失败",
        '<span class="dim">颜色采集失败，本轮色板、渐变、图案统计不可信，已整体跳过。' +
        "可先点「开始检查」重试。</span>");
    }
    var sUnusedTotal = sUnusedSw + sUnusedGd + sUnusedPt;
    if (sAnyData) {
      if (sUnusedTotal > 0) { sLevel = "bad"; sChip = "未使用 " + sUnusedTotal; }
      // v11.27(选 C): 三行同款句式 -> 一张表。四类对象 × 三列指标, 本来就是表格。
      //   ① 颜色组也进表(它只有总数, 在用/未使用读不到 ⇒ 显示 "—" 并附注)。
      //   ② "在用"**不标绿** —— 一列全是绿反而看不出重点, 只把"未使用 > 0"标红。
      var rows = ['<ul class="sw-tbl">' +
        '<li class="sw-h"><span class="sw-nm"></span><b>总数</b><b>在用</b><b>未使用</b></li>'];
      function rowOf(label, o, noDel) {
        if (!o) return "";
        var t = o.total || 0, un = o.unused || 0;
        var u = (o.used === undefined || o.used === null) ? "—" : String(o.used);
        var x = noDel ? "—" : String(un);
        var xc = (!noDel && un > 0) ? ' class="bad-t"' : "";
        return '<li><span class="sw-nm">' + esc(label) + "</span>" +
          "<b>" + t + "</b><b>" + u + "</b><b" + xc + ">" + x + "</b></li>";
      }
      rows.push(rowOf("色板", sw));
      rows.push(rowOf("渐变", gd));
      rows.push(rowOf("图案", pt));
      // 颜色组: AI 28 读不到成员(v0.7.8), 本版一律不删 ⇒ 后两列给 "—"
      if (sg && sg.supported) {
        rows.push(rowOf("颜色组", { total: sg.total || 0 }, true));
      }
      rows.push("</ul>");
      sHtml = rows.join("");
      if (sUnusedTotal > 0) {
        sHtml += '<div class="action-row">' +
          '<button class="btn-action" id="btnClearSwatches"' +
          ' title="删除未被任何对象引用的色板、渐变、图案(不删除颜色组)">' +
          '删除未使用的色板</button>' +
          '</div>';
      }
      // v11.88: 删掉表下那两行"判定口径"说明(统计范围, 以及"颜色组一律不删")。
      //   ⚠ 口径本身没改, 只是不再印在面板上: 仍写在 README「卡 ⑧ 色板」的判定行里,
      //     以及 pfSwatchScan / pfSwatchUsed / pfClearUnusedSwatchGroups 的注释里。
    } else {
      // v10.46: 无数据态徽标同步改"未检查" —— 旧实现只改 sHtml,
      //   徽标仍是初始值"无未使用"(绿色), 与正文"未检查。"自相矛盾。
      sHtml = '<span class="dim">未检查。</span>';
      sChip = "未检查";
      sLevel = "warn";
    }
    return card("色板", sLevel, sChip, sHtml);
  }

  // v11.16(审查 ⑫ 同款拆分): 从 render 拆出的第 9 张卡 —— 清理。
  //   ⚠ jsx 侧 d.cleanup 只在卡⑨开启时才存在 —— 关掉(或旧版 jsx)一律当 null,
  //     不参与任何算术(NaN 会让 if 恒假 ⇒ 静默空白)。
  function renderCardCleanup(d, scanCk) {
    var cl = d.cleanup || null;
    // v11.31(审查 Bug2): 补 cChipLevel —— 原实现第五参恒为 `nAll > 0 ? "bad" : "ok"`,
    //   cl 为 null(卡⑨关闭 / 旧版 jsx 无 cleanup 字段)时 nAll 仍是 0 ⇒ 算出 "ok"
    //   ⇒ **绿色徽标配"未检查"三个字**, 与正文自相矛盾。这正是 v10.46 审查 P2-3 给卡⑧
    //   修过的同一个坑(卡⑧已改为回落 sLevel, 卡⑨ v11.16 才加, 漏跟)。
    var cHtml = "", cLevel = "ok", cChip = "无需清理", cChipLevel = "ok", nAll = 0;
    if (cl) {
      var nStray = (cl.stray && cl.stray.count) || 0;
      var nUnp = (cl.unpainted && cl.unpainted.count) || 0;
      var nTxt = (cl.emptyText && cl.emptyText.count) || 0;
      nAll = nStray + nUnp + nTxt;
      var cHid = ((cl.stray && cl.stray.hidden) || 0) + ((cl.unpainted && cl.unpainted.hidden) || 0) +
                 ((cl.emptyText && cl.emptyText.hidden) || 0);
      var cLck = ((cl.stray && cl.stray.locked) || 0) + ((cl.unpainted && cl.unpainted.locked) || 0) +
                 ((cl.emptyText && cl.emptyText.locked) || 0);
      if (nAll === 0) {
        cHtml = '无游离点、未上色对象、空文本。';
      } else {
        cLevel = "bad"; cChip = "可清理 " + nAll; cChipLevel = "bad";
        // v12.20: 定位按钮下移到这一行末尾(仍只在有命中时给)。
        //   ⚠ 用 .row-head / .row-t 而非裸 <div>: 按钮要跟着文字走, 不能被 flex:1 顶到行右。
        cHtml = '<div class="row-head has-loc"><span class="row-t">游离点 <b class="warn-t">' + nStray +
          '</b> 个 · 未上色对象 <b class="warn-t">' + nUnp + '</b> 个 · 空文本 <b class="warn-t">' + nTxt +
          "</b> 个。</span>" +
          locBtnAt(9, "", "选中游离点 / 未上色对象 / 空文本(锁定/隐藏的只提示位置，不改状态)") + "</div>";
        if ((cl.spaceOnly || 0) > 0) {
          cHtml += '<div class="sp-line">空文本中纯空格 <b class="warn-t">' + cl.spaceOnly + "</b> 个。</div>";
        }
        if (cHid + cLck > 0) {
          cHtml += '<div class="dim">其中隐藏 ' + cHid + " 个、锁定 " + cLck + " 个，一并清理</div>";
        }
        cHtml += '<div class="action-row"><div class="chk-row">' +
          '<label class="chk" title="只有一个锚点、没有长度的路径"><input type="checkbox" id="clStray"> 游离点</label>' +
          '<label class="chk" title="既无填充也无描边的路径对象"><input type="checkbox" id="clUnpaint"> 未上色对象</label>' +
          '<label class="chk" title="内容为空或纯空白的文本框(对应 Illustrator 的 对象 > 路径 > 清理 > 空文本路径)"><input type="checkbox" id="clText"> 空文本</label>' +
          '</div><button class="btn-action" id="btnCleanup"' +
          ' title="清理整个文档，含隐藏与锁定的对象">一键清理</button></div>';
      }
    } else {
      cHtml = '<span class="dim">未检查。</span>';
      cChip = "未检查"; cLevel = "warn"; cChipLevel = "warn";
    }
    // v11.41: 有命中 → 卡头定位按钮 (pfLocate(9) 选中游离点/未上色/空文本，口径同 pfJunkEach)
    // v12.20: 按钮已移进上面那行统计的末尾, 卡头不再挂。
    return card("清理", cLevel, cChip, cHtml, cChipLevel, "");
  }

  // ===== 9. 专色描边(手工陷印) =====
  //   ⚠ d.spotTrap 只在卡⑨开启时存在 —— 关掉(或旧版 jsx)一律当 null, 不参与任何算术
  //     (NaN 会让 if 恒假 ⇒ 静默空白, 与卡⑧/卡⑨ 同一个坑)。
  function renderCardSpotTrap(d, scanCk) {
    var stp = d.spotTrap || null;
    var tHtml = "", tLevel = "ok", tChip = "无专色", tTip = "";
    if (stp) {
      var tTotal = stp.spotTotal || 0;          // 专色填充图元总数(含只贴白的)
      var tNeed = stp.spot || 0;                // 其中需要加描边的(与四色或另一专色相邻)
      var tNeedDone = stp.spotDone || 0;        // 其中已带同色叠印描边的
      var tAdj = stp.cmykAdj || 0;              // 贴着专色的四色
      var tAdjDone = stp.cmykAdjDone || 0;
      var tWhite = stp.white || 0;              // 白色块(C0M0Y0K0 或 纸色/白色色板): 跳过, 也不当邻居
      var tIdle = stp.spotIdle || 0;            // 只贴白/空白的专色: 按规则不处理
      var tText = stp.textSkipped || 0;
      // v11.96: 两个新桶 —— 卡上必须把它们说出来, 否则"报的数和画面对不上"没法解释
      var tKept = stp.strokeKept || 0;          // 已有**别色**描边: 整条不算需加, 也不动手
      var tLock = stp.spotLocked || 0;          // 锁定/隐藏的专色: 动手时跳过, 所以不算"待加"
      // v11.95: 已有**同族**描边的(tNeedDone/tAdjDone)计入「已加」但执行端不改粗细。
      //   「待加」= 需加 - 已加 = 完全没有描边的那批 ⇒ 正好是执行端会动手的集合。
      var tLeft = (tNeed - tNeedDone) + (tAdj - tAdjDone);

      // 表行: 名称 + 需加 / 已加 / 待加; 待加 > 0 标红(与色板卡"未使用 > 0 标红"同一套)
      function tRow(nm, need, done) {
        var left = need - done;
        return '<li><span class="sw-nm">' + esc(nm) + "</span>" +
          "<b>" + need + "</b><b>" + done + "</b>" +
          '<b class="' + (left > 0 ? "bad-t" : "dim") + '">' + left + "</b></li>";
      }
      // 表下那句"账": 把没进"需加"的专色一律点名, 否则第一列的数字对不上"文档里到底几个专色"。
      //   ⚠ 长度必须省着写 —— 240px 内容宽约 20 个汉字/行, 全列出来最多两行还行, 三行就压卡片了。
      var tWhy = [], tSkip = [];
      if (tIdle > 0) tWhy.push(tIdle + " 个只贴白");
      if (tKept > 0) tWhy.push(tKept + " 个已有别色描边");
      if (tLock > 0) tWhy.push(tLock + " 个锁定");
      if (tWhite > 0) tSkip.push("白色块 " + tWhite);
      if (tText > 0) tSkip.push("文字 " + tText + " 处");
      var tWhyStr = tWhy.length ? "，另有 " + tWhy.join("、") + "(不加)" : "";
      var tSkipStr = tSkip.length ? "；" + tSkip.join("、") + "跳过" : "";
      if (tTotal > 0) {
        if (tNeed > 0) {
          tLevel = tLeft > 0 ? "bad" : "ok";
          // v12.9 曾按「名词 + 数字 + 量词」理解; 实际全站徽标统一是「名词 + 数字」、不带量词
          //   (隐藏 12 / 缺失 1 / 未使用 4 / 待加 3), 这里随大流。
          tChip = tLeft > 0 ? "待加 " + tLeft : "已加完";
          tHtml = '<ul class="sw-tbl">' +
            '<li class="sw-h"><span class="sw-nm"></span><b>需加</b><b>已加</b><b>待加</b></li>' +
            tRow("专色", tNeed, tNeedDone) +
            (tAdj > 0 ? tRow("相邻四色", tAdj, tAdjDone) : "") +
            "</ul>";
          tHtml += '<div class="dim">专色共 ' + tTotal + " 个" + tWhyStr + tSkipStr + "。</div>";
          // v11.103: 回到**一颗**全宽按钮(原话: "算了, 这个按钮去掉吧, 只保留一个")。
          //   v11.102 试过并排两颗(选中加描边 / 全部加描边), 用过之后决定不要手动那颗;
          //   手动入口在 jsx(pfSpotTrapSel)与 css(.btn-row)里一并删干净, 不留死代码。
          // ⚠ 卡片内容宽只有 ~240px: 宽度行只放「描边宽 + 输入 + mm」, 对齐下拉挪到第二行
          //   与换算提示同一行(v12.48 原本塞在第一行, 240px 下会被顶成两截, 下拉孤零零掉下来)
          tHtml += '<div class="trap-row">' +
            '<label class="trap-lb" for="inpTrapW">描边宽</label>' +
            '<input type="number" id="inpTrapW" class="th-in trap-in" min="0.01" max="10" step="0.05" value="' +
            trapWidth() + '">' +
            '<span class="th-unit">mm</span>' +
          '</div>';
          // v12.51: 分段用全站同一个 .ovp-seg(方框 + 块间分隔线), 不再另开一套分段类 ——
          //   弹层叠印/卡⑩ 灵敏度/卡⑨ 对齐现在是同一种控件、同一套配色。
          tHtml += '<div class="trap-eq">' +
            '<label class="trap-lb">对齐描边</label>' +
            '<span class="ovp-seg" id="segTrapAlign" role="group">' +
              '<i data-v="center" class="' + (trapAlign() === "center" ? "on" : "") +
                '" title="居中：墨带骑在路径上，两侧各外扩宽的一半">居中</i>' +
              '<i data-v="inside" class="' + (trapAlign() === "inside" ? "on" : "") +
                '" title="内描边：墨带整圈压在内侧，外侧不外扩(这一处的陷印不成立)">内描边</i>' +
            '</span>' +
            '<span id="trapEq" class="trap-eq-h">' + esc(trapEqText()) + '</span>' +
          '</div>';
          // v12.80: 一颗 → 两颗横排。左「选中加描边叠印」只吃当前选中 —— v11.103 删掉
          //   的那颗手动键回来了, 但口径全变了: 那次是"选中的无描边对象一律加", 这次有描边
          //   只开叠印、没描边才按同色新建, 颜色 / 宽度 / 对齐一个字不改。
          //   右「一键加描边叠印」口径不变: 自动算名单 → 全选 → 按名单执行。
          tHtml += pairBtns();
        } else {
          // 有专色, 但没有一个需要处理(只贴白 / 已有别色描边 / 锁定)。
          //   ⚠ 这里**不出表**: 一张 0/0/0 的表只是噪声, 一句话说得更清楚。
          //   v11.96: 不能再一口咬定"全部只与白色块/空白相邻" —— 也可能是"已有其他描边的",
          //     那句话会把责任推给白块, 用户照着去查白块什么也查不到。
          tLevel = "ok";
          tChip = tKept > 0 && tIdle === 0 ? "已有描边" : "无需陷印";
          // ⚠ 这句要短: 240px 内容宽约 20 汉字/行, 三个桶全列出来本来就两行,
          //   再拖一句"按规则无需加描边"就压成三行了(300px 面板实测)。
          tHtml = '<div class="dim">专色共 ' + tTotal + " 个" + tWhyStr +
            (tWhy.length ? "。" : "，全部只与白色块/空白相邻，按规则不加描边。") + "</div>";
          // v12.80: 自动那趟无事可做, 但手动键留着 —— 规则跳过的(只贴白等)常常正是要手工补的
          tHtml += soloBtn();
        }
      } else {
        // v12.8: 空态与其余七卡统一成"一句话" —— 原先这里拖着两行适用范围
        //   (本卡只处理「填充为专色」的图元…)，在 300px 面板里独占两行，是整页唯一
        //   一个空态不极简的卡。适用范围不是"每次扫完都要读"的信息 ⇒ 挪到整卡悬停提示。
        //   ⚠ 文案里的括注用半角(main.js 正文禁全角括号, bt v9.9 守着)。
        tHtml = '<span class="dim">没有专色填充对象。</span>';
        tTip = "只处理「填充为专色」的图元，以及贴着专色的四色图元；渐变 / 图案 / 文字不处理。";
      }

      // v11.89: 删掉卡片末尾那三行"规则 / 两条 ⚠"脚注。
      //   ⚠ 规则与两条限制本身一个字都没变, 只是换了存放位置:
      //     规则矩阵 → README「卡 ⑨ 专色描边」的相邻关系表;
      //     整圈描边 / 包围盒近似这两个限制 → README 同节的三条 ⚠ 引用块, 以及按钮 title。
    } else {
      tHtml = '<span class="dim">未检查。</span>';
      tChip = "未检查";
      tLevel = "warn";
    }
    // v12.80: 卡⑨ 的两颗键 —— 左灰底次要(只吃选中) / 右红底主操作(自动名单)。
    //   左 5 字 / 右 7 字: 均分后每键约 116px——右键 98 + 内边距 16 = 114px 刚好放得下,
    //   所以 css 只收内边距、**不动字号**(全站只有 12 / 14 两档, bt158/bt162 都守着)。
    //   ⚠ 两个键共用同一段 title, 别再各写一份 —— 改规则时漏改一边就是两份说法。
    var SEL_TIP = "只处理当前选中的路径：没有描边的按填充同色新建一条(宽与对齐沿用当前设置) + 描边叠印；已有描边的只开描边叠印，颜色、宽度、对齐一个字都不改；无填充、白色、渐变图案、文字、锁定隐藏一律跳过";
    function selBtn(cls) {
      return '<button class="btn-action ' + cls + '" id="btnSpotTrapSel"' +
        ' title="' + SEL_TIP + '">选中加叠印</button>';
    }
    function pairBtns() {
      return '<div class="action-row btn-duo">' + selBtn("btn-2nd") +
        '<button class="btn-action" id="btnSpotTrap"' +
        ' title="自动选中需加描边的专色 + 贴着专色的四色，并给它们加同色描边 + 描边叠印(整圈描边：居中时贴白那侧也会外扩一半；内描边则外侧不外扩，该处陷印不成立)；本来就有描边的对象不动">' +
        '一键加描边叠印</button></div>';
    }
    function soloBtn() {
      return '<div class="action-row">' + selBtn("btn-2nd") + '</div>';
    }
    return card("专色描边", tLevel, tChip, tHtml, null, null, tTip);
  }

  // ===== v11.90: 卡⑩「对照」=====
  //   既定的流程: 复制当前画板上的可见对象 → 栅格化 300ppi → 新建图层 → 置最顶层
  //   → 透明底 → 位置不变 → 原稿不动 → 透明度可调(默认 50%, **只在下次重建时生效**)。
  //   ⚠ 刻意**不做**显示/隐藏、也不做删除: 显隐在 AI 图层面板里一眼可见一眼可点;
  //     而"删除"多一颗按钮就多一条手滑路径 —— 这一层删掉等于把"处理前"永久丢了。
  //   ⚠ 透明度输入框改动**不重扫、不重绘**(与卡⑨ 描边宽同一套处理): 一重扫整页刷新,
  //     输入框会失焦, 边改边看数字的体验直接崩。
  var PF_SHOW_DIFF = true;
  function renderCardSnapshot(d, scanCk) {
    var sn = d.snap || null;
    var sHtml = "", sLevel = "warn", sChip = "未检查";

    // 透明度输入行(两种状态共用)
    function opRow() {
      return '<div class="trap-row">' +
        '<label class="trap-lb" for="inpTrapOp">透明度</label>' +
        '<input type="number" id="inpTrapOp" class="th-in trap-in" min="5" max="95" step="5" value="' + snapOp() + '">' +
        '<span class="th-unit">%</span></div>';
    }

    if (!sn) {
      sHtml = '<span class="dim">未检查。</span>';
    } else if (sn.exists) {
      var sAct = (typeof sn.opacity === "number" && sn.opacity > 0) ? sn.opacity : 0;
      sLevel = "ok";
      sChip = "已建";
      sHtml = '<div class="dim">已建立 · 300ppi · 最顶层 · 锁定 · 不打印' +
        (sn.wmm > 0 ? ' · ' + sn.wmm + '×' + sn.hmm + 'mm' : '') + '</div>';
      if (sn.rasters < 0) {
        // jsx 侧读 pageItems 抛了异常(层被占用/损坏) —— 与"空层"分开报, 别让用户以为图没了。
        sLevel = "warn";
        sChip = "读不到";
        sHtml += '<div class="dim">层在，但读不到里面的内容(可能正被其它程序占用)。点重建可恢复。</div>';
      } else if (!(sn.rasters > 0)) {
        // 层在、但没有栅格图: 用户手动清空过。仍然给"重建", 不然只能自己删层。
        sLevel = "warn";
        sChip = "空层";
        sHtml += '<div class="dim">这一层里没有栅格图(可能被手动删掉了)，点重建即可恢复。</div>';
      }
      sHtml += opRow();
      // 只有"输入框的值和层里实际值不一致"才提示 —— 一致时这句话纯属噪声。
      if (sAct > 0 && sAct !== snapOp()) {
        sHtml += '<div class="dim">层内实际 ' + sAct + '% —— 改动点「重建」后生效。</div>';
      }
      sHtml += '<div class="action-row"><button class="btn-action" id="btnSnap" data-old="1">重建处理前对照</button></div>';
      // v11.105: 只有对照图确实在时才给"比对变化" —— 空层比不了。
      //   v11.113: 外层再挂 PF_SHOW_DIFF, 整个差异比对块(灵敏度 + 忽略细边 + 按钮)暂时下线。
      if (PF_SHOW_DIFF && sn.rasters > 0) {
        // v11.108: 灵敏度三档 —— 复用弹层那套 .ovp-seg 胶囊, 与"叠印版本"同一视觉语言。
        //   title 里带上当前档的实际参数, 想深究的人悬停就能看到数字。
        var dp = diffParams();
        sHtml += '<div class="trap-row"><label class="trap-lb">灵敏度</label>' +
          '<span class="ovp-seg" id="diffSeg" title="当前：阈值 ' + dp.th +
          ' · 块命中 ' + dp.hit + ' · 最小块 ' + dp.minb +
          '(阈值/块命中/最小块越大 = 判定越钝、框越少)">' +
          '<i data-s="0"' + (DIFF_SEN === 0 ? ' class="on"' : '') + '>少圈</i>' +
          '<i data-s="1"' + (DIFF_SEN === 1 ? ' class="on"' : '') + '>标准</i>' +
          '<i data-s="2"' + (DIFF_SEN === 2 ? ' class="on"' : '') + '>多圈</i>' +
          '</span></div>';
        // v11.109: 「忽略细边」—— 勾上后腐蚀跑两遍, 不再圈 0.2mm 那种细描边
        sHtml += '<div class="chk-row"><label class="chk"' +
          ' title="勾上后，宽度 ≤ 0.2mm 的细边变化(比如本面板刚给专色加的那圈描边)不再圈出来。' +
          '代价：真正的细微改动也可能被一并忽略——要抓小改动就把勾去掉、并切到「多圈」">' +
          '<input type="checkbox" id="chkDiffEdge"' + (DIFF_EDGE ? ' checked' : '') + '>' +
          ' 忽略 0.2mm 以内的细边</label></div>';
        sHtml += '<div class="action-row">' +
          '<button class="btn-action" id="btnDiff"' +
          ' title="把当前版面和对照图逐像素比对，有变化的区域用红框圈在「对照-差异(可删)」图层里；不改动稿子内容，框可整体删掉">' +
          '比对变化</button></div>';
      }
    } else {
      sLevel = "warn";
      sChip = "未建";
      sHtml = '<div class="dim">复制当前画板的可见对象 → 栅格化 300ppi → 放进新图层，置顶透明。原稿不动，位置不变。</div>' +
        opRow() +
        '<div class="action-row"><button class="btn-action" id="btnSnap" data-old="0">建立处理前对照</button></div>';
    }
    return card("对照", sLevel, sChip, sHtml);
  }

  // ---------- 执行 JSX 操作并刷新 ----------
  // v5.6/F7: 执行期间禁用按钮+显示 loading,防连点排队重复执行
  var actionBusy = false;
  // v12.6: 动作轮次号 —— 与 run() 的 scanSeq 同一套路。
  var actionSeq = 0;

  // v11.1(审查 ⑥): 动作执行的三段公共流程提到这里 —— 原先 execAction 与
  //   execActionMulti 各自抄了一遍"上锁 + 禁按钮 + 挂超时兜底"和"解锁 + 复按钮 + 收尾提示",
  //   共约 30 行逐字重复。v10.43 那次就只改了 execAction 的超时分支(审查 P2-a),
  //   execActionMulti 是后来照着补的 —— 两份同构代码就是两只脚踩两条船, 迟早再走散。
  function actBegin() {
    actionBusy = true;
    $("btnRun").disabled = true;
    $("loading").classList.remove("hidden");
    var btns = document.querySelectorAll(".btn-action");
    for (var bi = 0; bi < btns.length; bi++) btns[bi].disabled = true;
    // v8.6: 大 PDF 栅格化等操作可能远超 20 秒,期间 loading 一直转却毫无反馈。
    //   复用 run() 的超时口径: 20 秒补一句"仍在继续";操作本身不中断
    //   (ExtendScript 无多线程,停不下来),回调到达时清掉计时器。
    return setTimeout(function () {
      // v10.43(审查 P2-a): 超时后放开动作锁 + 恢复各卡按钮 —— 大 PDF 操作可能数分钟,
      //   期间 actionBusy 锁死、.btn-action 全禁用, 用户只能干等。放开不等于重发: 已发出的
      //   jsx 照跑, 回调到达时再收尾; 期间新点的动作排进 ExtendScript 队列依次执行。
      actionBusy = false;
      $("btnRun").disabled = false;
      var btns2 = document.querySelectorAll(".btn-action");
      for (var bj = 0; bj < btns2.length; bj++) btns2[bj].disabled = false;
      showNotice("操作耗时较长，后台仍在继续。期间可进行其他操作，完成后会自动刷新结果。");
    }, BUSY_TIMEOUT_MS);
  }

  // 解锁 + 恢复按钮/loading(就地恢复, 不依赖 run() 收尾)
  function actEnd(timer) {
    clearTimeout(timer);
    actionBusy = false;
    // v10.43(审查 P1-a): 按钮/loading 的恢复**不再依赖 run() 收尾** —— run() 开头有
    //   scanBusy / !inCEP 两道提前 return, 一旦被挡(操作回调与手动扫描撞上, 或非 CEP
    //   环境), btnRun 会永久禁用、loading 常驻。就地恢复, 状态自愈。
    $("btnRun").disabled = false;
    if (!scanBusy) $("loading").classList.add("hidden");   // 扫描并发中还转着
  }

  // 刷新检查结果 + 结论补放
  //   v10.43(P1-a): 结论先存变量、不急着显示 —— run() 被 scanBusy 挡下时它开头那句
  //   "正在检查中"会覆盖提示, 操作成败就石沉大海; 挪到 run() 之后按需补放。
  var actWarnFlag = false;
  function actFinish(failed, msg) {
    var isWarn = actWarnFlag && !failed;
    actWarnFlag = false;
    // v8.8: 失败时传 keepError，避免刚弹的红条被本轮 run() 抹掉
    run(true, failed);
    if (scanBusy && msg) {
      if (failed) showError(msg); else if (isWarn) showWarn(msg); else showNotice(msg);
    }
  }

  // v13.35: 后端动作 ok:true 但存在部分失败项时的判定(不动 JSX ok 以免 execActionMulti fail-fast 误中断后续步骤)
  function actionHasPartialFail(data) {
    if (!data || !data.ok) return false;
    try {
      if ((parseInt(data.failed, 10) || 0) > 0) return true;
      if (data.failedNames && data.failedNames.length > 0) return true;
      if (data.grad && (parseInt(data.grad.failed, 10) || 0) > 0) return true;
      if (data.patt && (parseInt(data.patt.failed, 10) || 0) > 0) return true;
    } catch (eAP) {}
    return false;
  }

  // 失败文案(两个执行器同款)
  function actFailMsg(data, raw) {
    return (data && data.error)
      ? data.error
    : "操作没有正常完成。请点右上角的刷新按钮后重试；若反复出现，请重新打开面板。";
  }

  // v13.34: 顶栏保存 PDF —— 副本另存自动命名「原文件名 转曲N.pdf」(勾转曲) 或「未转曲N.pdf」(不勾)，原文件不动。
  //   先探一次文档指纹防切文档误存; 序号按目标目录磁盘已有文件自动顺延。
  var saveProbing = false, saveProbeTimer = null, saveProbeSeq = 0;
  function runSavePdf(overwrite, noOutline, allowOutlineRisk, allowEmbedRisk) {
    if (actionBusy) { showNotice("当前有操作正在执行，请稍候再试。"); return; }
    var svSeq = ++actionSeq;
    var ldEl = $("loading");
    if (ldEl) ldEl.textContent = "正在保存 PDF…";
    var svTimer = actBegin();
    function restoreLoadText() {
      if (ldEl) ldEl.textContent = "正在检查…";
    }
    // 保存不重跑扫描(文档没被改), 所以这里要把 actBegin 禁用的卡片动作键一并放回,
    //   否则保存一次之后各卡的红按钮会一直灰着。
    function restoreSaveUi() {
      restoreLoadText();
      var bts = document.querySelectorAll(".btn-action");
      for (var bi = 0; bi < bts.length; bi++) bts[bi].disabled = false;
    }
    var wantOutline = SAVE_OUTLINE && !noOutline;
    var call = "pfSavePdfCopy(" +
      (wantOutline ? "true" : "false") + ", " +
      (SAVE_EMBED ? "true" : "false") + ", " +
      JSON.stringify(String(SAVE_PRESET || "")) + ", " +
      (overwrite ? "true" : "false") + ", " +
      (SAVE_OPEN ? "true" : "false") + ", " +
      JSON.stringify(SAVE_LOC === "desktop" ? "desktop" : "same") + ", " +
      (allowOutlineRisk ? "true" : "false") + ", " +
      (allowEmbedRisk ? "true" : "false") + ");";
    execJsx(call, function (data, raw) {
      if (svSeq !== actionSeq) { clearTimeout(svTimer); return; }
      if (data && data.needSaveGuard) {
        actEnd(svTimer);
        restoreSaveUi();
        var gr = data.risks || {};
        var er = data.embedRisks || {};
        // v13.20: 缺字体 / 文本溢出 / 图片链接丢失合并为一个倒计时确认框，一次列清全部待处理项。
        //   缺字体与文本溢出仍受「转曲保护」两个开关控制；图片链接丢失始终提示。
        var gFont = FONT_GUARD && (gr.missing > 0 || gr.hiddenMissing > 0 || gr.mixed > 0);
        var gOver = OVERFLOW_GUARD && (gr.overflow > 0 || gr.failed > 0);
        var eMiss = er.missing > 0;
        if (!gFont && !gOver && !eMiss) {
          runSavePdf(overwrite, false, true, allowEmbedRisk);
          return;
        }
        var rParts = [];
        var gRisk = outlineRiskMsg(gr, gFont, gOver);
        if (gRisk) rParts.push(gRisk);
        if (eMiss) {
          var eRisk = embedRiskMsg(er);
          if (eRisk) rParts.push(eRisk);
        }
        // v13.32: 保存流程弹出的确认框统一「保存前确认 / 仍要保存 / 确定仍要保存？」；
        //   同名覆盖并入本弹窗说明并在确认后直接 overwrite=true，不再连弹「确认覆盖」；
        //   风险项组内单换行收紧，动作块与最后问句各自空一行成组。
        var sSteps = [];
        if (data.targetExists) {
          sSteps.push("同名 PDF 已存在(" + (data.name || "目标文件") + ")，覆盖原文件。");
        }
        if (eMiss) sSteps.push("丢失链接的图片跳过嵌入，照常保存。");
        if (gFont || gOver) sSteps.push("全部文字(含隐藏文字)直接转曲，不替换缺失字体。");
        var sTail = "继续保存时：\n" + numSteps(sSteps) + "\n不改动原 AI 文件。\n\n确定仍要保存？";
        var pMsg = rParts.join("\n") + (rParts.length ? "\n\n" : "") + sTail;
        // v13.23: 保存风险确认弹窗统一显示「转曲保护设置」折叠面板，仅图片链接丢失也保留入口
        customTimedConfirm(pMsg, function () {
          runSavePdf(true, false, true, true);
        }, "保存前确认", GUARD_SEC, "仍要保存", true);
        return;
      }
      if (data && data.needConfirm) {
        actEnd(svTimer);
        restoreSaveUi();
        if (SAVE_CONFIRM) {
          var fn = data.name || "同名 PDF";
          var locTxt = (SAVE_LOC === "desktop") ? "桌面" : "AI 同目录";
          customConfirm("同名 PDF 已存在: " + fn + "\n保存位置: " + locTxt +
            "\n\n覆盖后原 PDF 无法恢复，确定覆盖？",
            function () { runSavePdf(true, noOutline, allowOutlineRisk, allowEmbedRisk); }, "确认覆盖", "覆盖");
        } else {
          runSavePdf(true, noOutline, allowOutlineRisk, allowEmbedRisk);
        }
        return;
      }
      actEnd(svTimer);
      restoreSaveUi();
      if (data && data.ok) showNotice(data.message || "PDF 已保存。");
      else showError(actFailMsg(data, raw));
    });
  }
  function onSavePdf() {
    if (actionBusy) { showNotice("当前有操作正在执行，请稍候再试。"); return; }
    if (saveProbing) return;
    saveProbing = true;
    var mySeq = ++saveProbeSeq;
    if (saveProbeTimer) { clearTimeout(saveProbeTimer); saveProbeTimer = null; }
    saveProbeTimer = setTimeout(function () {
      saveProbing = false;
      saveProbeTimer = null;
      saveProbeSeq++;
    }, 10000);
    execJsx("pfDocKey();", function (d) {
      if (mySeq !== saveProbeSeq) return;
      saveProbing = false;
      if (saveProbeTimer) { clearTimeout(saveProbeTimer); saveProbeTimer = null; }
      if (!d || !d.ok || !d.key) { runSavePdf(!SAVE_CONFIRM); return; }
      if (lastDocKey && d.key !== lastDocKey) {
        showError("检测到文档已切换，为免误存，操作已取消。请重新点击。");
        return;
      }
      runSavePdf(!SAVE_CONFIRM);
    });
  }

  function execAction(jsxFns, successMsg) {
    // v11.39: 静默吞点击 → 给一句提示。按钮虽已被 actBegin 置 disabled, 但
    //   .btn-action 之外还有可点目标(设置齿轮、遮罩里的按钮), 撞上时原实现纯粹无声,
    //   用户只会觉得"点了没反应、面板卡了"。与 run() 的"正在检查中"同一口径。
    if (actionBusy) { showNotice("上一个操作还在执行，请稍候再试。"); return; }
    var mySeq = ++actionSeq;   // v12.6: 本轮号(与 scanSeq 同法)
    var actTimer = actBegin();
    execJsx(jsxFns, function (data, raw) {
      // v12.6: 超时放开锁后用户已点了新动作 ⇒ 本轮作废。只收自己的计时器,
      //   别去动新一轮的 actionBusy / 按钮 / 结果(与 run() 里的 mySeq 同一判法)。
      if (mySeq !== actionSeq) { clearTimeout(actTimer); return; }
      actEnd(actTimer);
      var ok = !!(data && data.ok);
      actWarnFlag = ok && actionHasPartialFail(data);
      // v8.8: 失败路径要保留错误提示(见 actFinish)
      var actMsg = ok ? (data.message || successMsg || "操作完成") : actFailMsg(data, raw);
      actFinish(!ok, actMsg);
    });
  }

  // ---------- v10.13: 串行执行多个 JSX 动作(zhiban v10.13 移植) ----------
  //   逐个执行, 任一失败**即停**并报错(fail-fast); 全部完成后统一刷新一次。
  //   ⚠ 与 execAction 共用 actionBusy 锁, 防连点。
  //   ⚠ 对 zhiban 原版的两处修正:
  //     ① 原版失败分支是「先 step() 后 idx=calls.length」—— step 同步执行时会
  //        把下一步也发出去, 与"任一失败即停"的注释矛盾; 先封口再收尾才是真 fail-fast。
  function execActionMulti(calls, successMsg) {
    if (actionBusy) { showNotice("上一个操作还在执行，请稍候再试。"); return; }   // v11.39
    if (!calls || !calls.length) return;
    var mySeq = ++actionSeq;   // v12.6: 整串共用一个轮次号
    var actTimer = actBegin();
    var msgs = [], idx = 0, failed = null, raw0 = "", hasPartFail = false;
    function step() {
      // v12.6: 已被新一轮接管 ⇒ 立刻停(不再发下一个 call, 也不 actEnd)。
      //   已发出的 jsx 照跑完, 但后续步骤不再执行 —— 否则两串操作会交错,
      //   而且旧串的 actEnd 会把新一轮的锁清掉。
      if (mySeq !== actionSeq) { clearTimeout(actTimer); return; }
      if (idx >= calls.length) {
        actEnd(actTimer);
        var multiFailed = !!failed;
        var multiMsg = multiFailed
          ? actFailMsg(failed.data, raw0)
        : (msgs.join(" ") || successMsg || "操作完成");
        actWarnFlag = !multiFailed && hasPartFail;
        actFinish(multiFailed, multiMsg);
        return;
      }
      var call = calls[idx++];
      execJsx(call, function (data, raw) {
        if (data && data.ok) {
          if (data.message) msgs.push(data.message);
          if (actionHasPartialFail(data)) hasPartFail = true;
          step();
        } else {
          failed = { data: data }; raw0 = raw;
          idx = calls.length;   // v10.13 修正: 先封口再收尾(原版顺序会多跑一步)
          step();
        }
      });
    }
    step();
  }

  // 转曲前的图层处理选项(默认勾选;面板重绘后状态保留)
  // v5.6: 状态持久化到 localStorage,重开面板保持上次选择(读取失败保持默认)
  var CHK_SHOW = true, CHK_UNLOCK = true;
  // v9.5: 叠印卡「解锁全部」—— 默认**不勾**(维持 v9.4 的"不动图层状态"默认), 状态同样持久化
  var CHK_OVP_UNLOCK = false;
  // v11.91: 卡⑥「四色黑转单黑」的解锁前置 —— 与叠印卡同一个默认(不勾)、同一套持久化。
  //   不勾时锁定/隐藏对象跳过并如实回报, 免得"点了没反应"却不解释。
  var CHK_RB_UNLOCK = false;
  // v10.28: 两版「解锁全部」统一写入口 —— 简洁版/分级版任一勾选即同步, 修复两版勾选不同步
  function syncOvpUnlock(v) {
    CHK_OVP_UNLOCK = v;
    try { localStorage.setItem(PF_KEYS.chkOvpUnlock, v ? "1" : "0"); } catch (e) {}
    // v11.39: 叠印两版(简洁/分级)的 DOM 常驻, 勾选态却各存一份 ——
    //   原实现只写内存+存档, 另一版要等下次 run() 整块重绘才跟上, 期间两版显示相反。
    //   这里直接把两处 DOM 一并同步(值相同 ⇒ 不会再触发 onchange, 无回环)。
    var ids = ["chkOvpUnlock", "tChkOvpUnlock"], i, el;
    for (i = 0; i < ids.length; i++) {
      el = $(ids[i]);
      if (el) el.checked = v;
    }
  }
  // v10.32: 叠印版本(pf_ovpMode)读写统一收口(审查 #12/#13) —— 原散落 5 读 1 写,
  //   键名拼错/口径不一都无从查; 现在全工程只经这两个函数(键名只此一处字面量)。
  // v10.33: PF_OVP_MODE_KEY 已上提到 IIFE 顶部常量区, 此处不再声明。
  function readOvpMode() {
    try { if (localStorage.getItem(PF_OVP_MODE_KEY) === "tiered") return "tiered"; } catch (eRm) {}
    return "legacy";
  }
  function writeOvpMode(m) {
    var mm = (m === "tiered") ? "tiered" : "legacy";
    try { localStorage.setItem(PF_OVP_MODE_KEY, mm); } catch (eWm) {}
    return mm;
  }
  // v10.37: 设置弹层草稿快照 —— 进场时记下开关/顺序/叠印模式的"当时值",
  //   点「关闭」/Esc/点遮罩时整体回滚; 点「确认」才落盘。null = 弹层未打开。
  //   ⚠ 这是"关闭 = 真正取消"的实现基础(反馈: 原先点关闭, 上面的改动照样生效)。
  var SET_SNAP = null;
  // v10.43(审查 P1-b): 叠印版本的**弹层草稿** —— 原先 setOvpMode 直接覆写 SET_SNAP.ovp,
  //   进场快照被改成"改动后的值", 「关闭」回滚时 applyOvpModeUI(SET_SNAP.ovp) 复位到的
  //   是改动值而非原值 ⇒ 关闭=不关闭。现在快照只读, 切换只写这里; null = 本次未改过。
  var SET_OVP = null;
  // 叠印模式取"当前该显示的值": 弹层开着读草稿, 否则读已存值。
  function ovpModeNow() {
    if (SET_SNAP) return (SET_OVP !== null ? SET_OVP : SET_SNAP.ovp);
    return readOvpMode();
  }
  // v10.14: 分级版规则勾选(清除需处理叠印默认勾 / 单黑加叠印默认不勾 —— zhiban 同款)
  var CHK_CLEAR_WHITE = true, CHK_ADD_K100 = false;
  try {
    if (localStorage.getItem(PF_KEYS.chkShow) !== null) CHK_SHOW = localStorage.getItem(PF_KEYS.chkShow) === "1";
    if (localStorage.getItem(PF_KEYS.chkUnlock) !== null) CHK_UNLOCK = localStorage.getItem(PF_KEYS.chkUnlock) === "1";
    if (localStorage.getItem(PF_KEYS.chkOvpUnlock) !== null) CHK_OVP_UNLOCK = localStorage.getItem(PF_KEYS.chkOvpUnlock) === "1";
    if (localStorage.getItem(PF_KEYS.chkRbUnlock) !== null) CHK_RB_UNLOCK = localStorage.getItem(PF_KEYS.chkRbUnlock) === "1";   // v11.91
    if (localStorage.getItem(PF_KEYS.chkClearWhite) !== null) CHK_CLEAR_WHITE = localStorage.getItem(PF_KEYS.chkClearWhite) === "1";
    if (localStorage.getItem(PF_KEYS.chkAddK100) !== null) CHK_ADD_K100 = localStorage.getItem(PF_KEYS.chkAddK100) === "1";
  } catch (eLS) {}

  // v5.6/体验①: 上次结果的文档指纹; 供动作入口的 docGuard 比对(切换过文档就拦下)
  //   v11.33: 自动重扫已移除, 这个指纹只剩"防误改"这一个用途。
  var lastDocKey = null;
  // v11.104: 最近一轮扫描结果 —— 只给"确认框报数量"用(删隐藏 / 清理 / 删色板 / 加描边)。
  //   这些数字本来就在 res 里, 之前只是没接出来; 用户点不可逆按钮之前最想知道的正是"会有多少"。
  //   ⚠ 只在 render 成功时覆盖, 失败时保留上一轮 —— 与 lastDocKey 同一套生命周期。
  var LAST_SCAN = null;
  function docKey(d) { return d.docName + "|" + d.docPath; }

  // 自定义确认框(替代原生 confirm: 原生无法改配色/按钮文字/字号)
  // 黑色主题 + 中文大按钮；不支持键盘快捷键，统一由鼠标点「确定/取消」
  // v9.9: 第三参 title —— 标题按场景给(确认转曲 / 确认嵌入 / 确认清除叠印), 缺省仍为"提示"
  // v12.45: 确认框正文里的关键信息标黄 —— 数量(带单位)、"会直接修改文档" 走琥珀,
  //   "不可撤销 / 无法恢复" 走红。规则驱动而不是逐句加标记: 文案改了照样生效。
  //   ⚠ 必须先转义再包 span(文案里有 % 与 < 这类字符), 否则会被当成标签解析。
  // v13.01: 删掉快捷键(Ctrl+数字)文案与对应高亮规则 —— 全站不再提快捷键
  // v13.32: 统一序号工具 —— 2 条及以上才挂 ①②… 序号(单条孤零零的 ① 不挂)，超过 ⑩ 用 11、 保持同一格式
  function numSteps(lines) {
    if (!lines || !lines.length) return "";
    if (lines.length === 1) return String(lines[0]);
    var marks = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩"];
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var m = marks[i] ? marks[i] + "、" : (i + 1) + "、";
      out.push(m + lines[i]);
    }
    return out.join("\n");
  }
  // v13.29: 弹窗正文按行渲染成块；带序号(①、/ 11.)或警示符号(⚠)的行拆成
  //   「标记 + 正文」两列，正文软换行后悬挂缩进到第一行正文起点，不再回到最左。
  function dlgMark(msg) {
    function hl(t) {
      var x = String(t == null ? "" : t)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      // v13.15: 缺字体 / 文本溢出标签用亮黄加粗突出；v13.16: 非 PDF 原稿提示同样标黄；v13.19: 图片链接丢失
      // v13.26: 同名文件 / 覆盖 / 不动原稿等关键限定同样用亮黄加粗
      x = x.replace(/不是 PDF 文件|混合字体|缺字体未查全|文本溢出未查全|缺字体|文本溢出|图片链接丢失|同名 PDF 已存在|覆盖原文件|不改动原 AI 文件|原稿不动|隐藏图层及其中的对象一律保留/g,
                    '<span class="hl-key">$&</span>');
      x = x.replace(/(\d+(?:\.\d+)?(?:\s*[~-]\s*\d+(?:\.\d+)?)?)(\s*)(个|处|张|项|%|mm|pt|ppi)/g,
                    '<span class="hl">$1$2$3</span>');
      x = x.replace(/会直接修改文档|会直接修改原稿|无法嵌入/g, '<span class="hl">$&</span>');
      x = x.replace(/此操作不可撤销|不可撤销|无法恢复|无法撤销|会被删掉|会被直接替换|会被替换/g, '<span class="hl-bad">$&</span>');
      x = x.replace(/⚠/g, '<span class="hl-bad">$&</span>');
      return x;
    }
    var raw = String(msg == null ? "" : msg);
    var lines = raw.split("\n");
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (!ln) { out.push('<div class="dlg-gap"></div>'); continue; }
      var mm = ln.match(/^((?:[①-⑳](?:、|\s+)?|\d{1,2}[.、](?:、|\s+)|[⚠·•]\s*))([\s\S]*)$/);
      if (mm) {
        out.push('<div class="dlg-li"><span class="dlg-num">' + hl(mm[1]) +
                 '</span><span class="dlg-txt">' + hl(mm[2]) + '</span></div>');
      } else {
        out.push('<div class="dlg-p">' + hl(ln) + '</div>');
      }
    }
    var s = out.join("\n");
    return s;
  }
  // 设置弹层标题栏内提示(弹层 z-index:1000 会盖住底部 .notice, 故弹层内提示直接放在标题行右侧)
  function setTipShow(msg, isErr) {
    var el = $("setTip");
    if (!el) return;
    el.textContent = msg || "";
    el.className = "set-tip" + (isErr ? " err" : "");
  }
  // v13.13: 确认框倒计时定时器: 普通确认框打开时也要停掉，避免旧倒计时串台
  var modalCdTimer = null;
  function stopModalCd() {
    if (modalCdTimer) {
      if (typeof clearInterval === "function") {
        try { clearInterval(modalCdTimer); } catch (eCIC) {}
      }
      modalCdTimer = null;
    }
  }
  // v13.21: 确认框内的「转曲保护设置」折叠面板控制
  function modalGuardClose() {
    var box = $("modalGuard"), tg = $("modalGuardToggle"), bd = $("modalGuardBody"), tp = $("modalGuardTip");
    var ai = $("modalGuardAi"), gf = $("modalGuardFont"), go = $("modalGuardOver");
    var aiSub = $("modalGuardAiSub"), aiRow = $("modalGuardAiRow");
    if (box) box.classList.add("hidden");
    if (bd) bd.classList.add("hidden");
    if (tg) { tg.onclick = null; tg.setAttribute("aria-expanded", "false"); }
    if (tp) tp.textContent = "展开设置";
    if (aiSub) aiSub.classList.add("hidden");
    if (aiRow) aiRow.title = "打开的不是 PDF 原稿时，先弹出提醒并倒计时";
    if (ai) ai.onchange = null;
    if (gf) gf.onchange = null;
    if (go) go.onchange = null;
  }
  function modalGuardOpen(forSave) {
    var box = $("modalGuard"), tg = $("modalGuardToggle"), bd = $("modalGuardBody"), tp = $("modalGuardTip");
    var ai = $("modalGuardAi"), gf = $("modalGuardFont"), go = $("modalGuardOver");
    var aiSub = $("modalGuardAiSub"), aiRow = $("modalGuardAiRow");
    if (!box) return;
    box.classList.remove("hidden");
    if (bd) bd.classList.add("hidden");
    if (tp) tp.textContent = "展开设置";
    // v13.32: 保存 PDF 场景下第 1 项对保存本身不起作用，保留位置但标注「仅一键转曲生效」避免误解
    if (aiSub) aiSub.classList.toggle("hidden", !forSave);
    if (aiRow) aiRow.title = forSave
      ? "打开的不是 PDF 原稿时的提醒，只对一键转曲生效；保存 PDF 只查缺字体、文本溢出和图片链接丢失"
      : "打开的不是 PDF 原稿时，先弹出提醒并倒计时";
    if (tg) {
      tg.setAttribute("aria-expanded", "false");
      tg.onclick = function () {
        var opening = !!(bd && bd.classList.contains("hidden"));
        if (bd) bd.classList.toggle("hidden", !opening);
        tg.setAttribute("aria-expanded", opening ? "true" : "false");
        if (tp) tp.textContent = opening ? "收起" : "展开设置";
      };
    }
    if (ai) {
      ai.checked = AI_GUARD;
      ai.onchange = function () { AI_GUARD = !!ai.checked; guardSave(); };
    }
    if (gf) {
      gf.checked = FONT_GUARD;
      gf.onchange = function () { FONT_GUARD = !!gf.checked; guardSave(); };
    }
    if (go) {
      go.checked = OVERFLOW_GUARD;
      go.onchange = function () { OVERFLOW_GUARD = !!go.checked; guardSave(); };
    }
  }
  function customConfirm(msg, onOk, title, okText) {
    var mask = $("modalMask"), msgEl = $("modalMsg");
    var titleEl = $("modalTitle");
    var okBtn = $("modalOk"), cancelBtn = $("modalCancel");
    // v10.43(审查 P2-b): 原先 DOM 缺失时 `if (onOk) onOk()` —— 直接执行破坏性操作!
    //   确认框的意义就是"问一句", 问不了时必须**取消**并如实报错, 而不是替用户点确定。
    if (!mask || !msgEl || !okBtn || !cancelBtn) { showError("确认框初始化失败，操作已取消。"); return; }
    stopModalCd();
    modalGuardClose();
    okBtn.disabled = false;
    okBtn.classList.remove("cd-btn");
    okBtn.textContent = okText || "确定";
    if (titleEl) titleEl.textContent = title || "提示";
    msgEl.innerHTML = dlgMark(msg);
    // 快捷键全删: 不再监听 Enter/Esc, 也不自动聚焦按钮(焦点留在原按钮上, 鼠标点「确定/取消」才动作)。
    //   同时根除"Tab 绕出弹窗后按 Enter 误确认"的漏洞; closed 仍防双击「确定」重复执行 onOk。
    var closed = false;
    mask.classList.remove("hidden");
    function done(ok) {
      if (closed) return;
      closed = true;
      stopModalCd();
      mask.classList.add("hidden");
      modalGuardClose();
      okBtn.onclick = null; cancelBtn.onclick = null;
      if (ok && onOk) onOk();
    }
    okBtn.onclick = function () { done(true); };
    cancelBtn.onclick = function () { done(false); };
  }
  // v13.13/v13.15: 带倒计时的转曲保护确认框 —— 倒计时期间确认按钮禁用，取消始终可用；
  //   v13.21: 框内提供可展开的「转曲保护设置」，展开即见三项提醒开关，勾选立即生效并落盘。
  function customTimedConfirm(msg, onOk, title, seconds, okText, forSave) {
    var mask = $("modalMask"), msgEl = $("modalMsg");
    var titleEl = $("modalTitle");
    var okBtn = $("modalOk"), cancelBtn = $("modalCancel");
    if (!mask || !msgEl || !okBtn || !cancelBtn) { showError("确认框初始化失败，操作已取消。"); return; }
    stopModalCd();
    modalGuardOpen(forSave === true);
    var left = parseInt(seconds, 10);
    if (isNaN(left) || left < 0) left = 0;
    if (left > 10) left = 10;
    var baseText = okText || "确定";
    var closed = false;
    if (titleEl) titleEl.textContent = title || "提示";
    msgEl.innerHTML = dlgMark(msg);
    mask.classList.remove("hidden");
    function paint() {
      if (left > 0) {
        okBtn.disabled = true;
        okBtn.classList.add("cd-btn");
        okBtn.textContent = baseText + "(" + left + " 秒)";
      } else {
        okBtn.disabled = false;
        okBtn.classList.remove("cd-btn");
        okBtn.textContent = baseText;
      }
    }
    function done(ok) {
      if (closed) return;
      closed = true;
      stopModalCd();
      okBtn.disabled = false;
      okBtn.classList.remove("cd-btn");
      okBtn.textContent = baseText;
      mask.classList.add("hidden");
      okBtn.onclick = null; cancelBtn.onclick = null;
      modalGuardClose();
      if (ok && onOk) onOk();
    }
    okBtn.onclick = function () { if (left > 0) return; done(true); };
    cancelBtn.onclick = function () { done(false); };
    paint();
    if (left > 0 && typeof setInterval === "function") {
      modalCdTimer = setInterval(function () {
        if (closed) { stopModalCd(); return; }
        left--;
        if (left <= 0) { left = 0; stopModalCd(); }
        paint();
      }, 1000);
    }
  }

  // v10.35: 动作执行前的文档指纹校验 —— 六个破坏性入口(转曲/嵌入/清叠印/
  //   叠印规则/删隐藏/清未用色板)在确认框**开着**时, 用户完全可能在 Illustrator 里切到
  //   另一份文档(切文档不关面板 DOM)。确认框一旦点"确定", jsx 侧一律改 app.activeDocument
  //   ⇒ 改的是**切过去的那份**, 与用户看着确认框时脑中的文档不是同一份。
  //   ⚠ 首轮尚未渲染(lastDocKey 为 null, 例如面板刚开、还没扫过)时**放行** —— 此时探到的
  //   key 反过来作为基准, 不能因为"没有基准"就把用户的操作挡掉。
  //   ⚠ 误拦场景(v11.33 起**不再存在**): 原先"切到 B 自动重扫 → 又切回 A → 防抖未结束就点
  //   按钮"会探到 A 与 lastDocKey=B 不符而取消。v11.33 移除焦点自动重扫后, lastDocKey 只在
  //   run() 里刷新, 故只有"切了文档又没重新检查就动按钮"这一种情况会被拦 —— 正是要拦的。
  function docGuard(runAction) {
    execJsx("pfDocKey();", function (d) {
      if (!d || !d.ok || !d.key) { if (runAction) runAction(); return; }  // 探针失败: 不阻断业务
      if (lastDocKey && d.key !== lastDocKey) {
        showError("检测到文档已切换，为免误改，操作已取消。请重新点击并确认。");
        return;
      }
      if (runAction) runAction();
    });
  }

  function docNameNow() {
    var nm = "";
    try { nm = (LAST_SCAN && LAST_SCAN.docName) ? String(LAST_SCAN.docName) : ""; } catch (eDN0) {}
    if (!nm && lastDocKey) nm = String(lastDocKey).split("|")[0] || "";
    return nm;
  }
  function docIsPdfNow() {
    var nm = docNameNow();
    // 还没扫到文档名时不下判断，走原确认流程; docGuard 会在确认后拦住切文档
    if (!nm) return true;
    return /\.pdf$/i.test(nm);
  }
  // v13.14: 一键转曲前的字体风险统计 —— 缺字体 / 文本溢出时直接转曲会把错误固化成轮廓
  //   v13.24: 传 showAll=false 时只把可见文字来源的缺字体算作确定风险；隐藏文字缺字单独计数，
  //           混合字体文本框单列提示人工确认，避免未勾「显示全部」时被隐藏文字的缺字误拦。
  function outlineRiskInfo(showAll) {
    var r = { missing: 0, names: [], hiddenMissing: 0, overflow: 0, failed: 0, mixed: 0 };
    try {
      var d = LAST_SCAN || {};
      var mfAll = (d.fonts && d.fonts.missingFonts) ? d.fonts.missingFonts : [];
      var mfVis = (d.fonts && d.fonts.visibleMissingFonts) ? d.fonts.visibleMissingFonts : mfAll;
      var mf = showAll ? mfAll : mfVis;
      r.missing = mf.length || 0;
      for (var i = 0; i < mf.length && i < 6; i++) r.names.push(String(mf[i]));
      var ht = d.hiddenText || null;
      r.hiddenMissing = (showAll && ht && ht.missingCount) ? ht.missingCount : 0;
      r.mixed = (d.fonts && d.fonts.unreadableFonts) ? d.fonts.unreadableFonts : 0;
      if (showAll && ht && ht.unreadable) r.mixed += ht.unreadable;
      var ovs = d.overset || null;
      r.overflow = (ovs && ovs.count) ? ovs.count : 0;
      r.failed = (ovs && ovs.failed) ? ovs.failed : 0;
    } catch (eORI) {}
    return r;
  }
  // v13.15: 按转曲保护开关筛风险，文案精简；guardFont / guardOverset 为 false 时不提示该项
  // v13.16: 返回纯风险行(无前导空行), 由 onOutline 统一和「不是 PDF 文件」拼成第一条
  function outlineRiskMsg(r, guardFont, guardOverset) {
    var lines = [];
    if (guardFont) {
      if (r.missing > 0) {
        var mn = "缺字体: " + r.missing + " 个";
        var md = "缺失字体";
        if (r.names.length) {
          md += "(" + r.names.join("、") + (r.missing > r.names.length ? " 等" : "") + ")";
        }
        md += "，转曲可能错字、丢字且无法恢复。";
        // v13.29: 风险项改回单行自然换行，不再强制「标签: 数量」和说明拆成两行
        lines.push(mn + md);
      } else if (r.hiddenMissing > 0) {
        lines.push("缺字体: 隐藏文字中 " + r.hiddenMissing + " 个文本框用了缺失字体，转曲可能错字、丢字且无法恢复。");
      }
      if (r.mixed > 0) {
        lines.push("缺字体未查全: " + r.mixed + " 个文本框字体名读不出，未参与缺字检查。");
      }
    }
    if (guardOverset) {
      if (r.overflow > 0) {
        lines.push("文本溢出: " + r.overflow + " 个文本框溢出，转曲后超出部分会被裁切或丢失且无法恢复。");
      }
      if (r.failed > 0) {
        lines.push("文本溢出未查全: " + r.failed + " 个文本框无法确认是否溢出。");
      }
    }
    // v13.32: 同一组风险项之间单换行收紧，组与组(风险组/动作组/确认问句)之间才空一行
    return lines.join("\n");
  }
  // v13.19: 保存 PDF 图片嵌入前的丢失链接提示
  function embedRiskMsg(r) {
    if (!r || !(r.missing > 0)) return "";
    var s = "图片链接丢失: " + r.missing + " 张";
    var names = r.names || [];
    // v13.32: 本函数只用于保存 PDF 风险框，直接说清保存后果(PDF 会缺图且无法恢复)
    if (names.length) {
      s += "链接图(" + names.join("、") + (r.missing > names.length ? " 等" : "") + ")找不到源文件，PDF 会缺图且无法恢复。";
    } else {
      s += "链接图找不到源文件，PDF 会缺图且无法恢复。";
    }
    return s;
  }
  function onOutline() {
    var showAll = $("chkShowAll") ? $("chkShowAll").checked : CHK_SHOW;
    var unlockAll = $("chkUnlockAll") ? $("chkUnlockAll").checked : CHK_UNLOCK;
    // v13.32: 按勾选组合把真实执行范围写准 —— 隐藏内容是临时显形、转完恢复隐藏；
    //   解锁是保留解锁不恢复；符号内文字随文字一并处理；补充说明不混进 ①② 步骤序号。
    var actionSteps = [], actionNotes = [];
    if (unlockAll && showAll) {
      actionSteps.push("解锁全部图层与锁定对象。");
      actionSteps.push("转曲全部文字(含隐藏文字与符号内文字)。");
      actionNotes.push("隐藏内容仅临时显示用于转曲，转完自动恢复隐藏；已解除的锁定保持解锁。");
    } else if (showAll) {
      actionSteps.push("临时显示全部隐藏图层与对象。");
      actionSteps.push("转曲全部未锁定文字(含临时显示的文字与符号内文字)。");
      actionNotes.push("锁定文字保持锁定并跳过；隐藏内容仅临时显示用于转曲，转完自动恢复隐藏。");
    } else if (unlockAll) {
      actionSteps.push("解锁全部图层与锁定对象。");
      actionSteps.push("转曲全部可见文字(含符号内文字)。");
      actionNotes.push("隐藏文字因未勾选「显示全部」而跳过；已解除的锁定保持解锁。");
    } else {
      actionSteps.push("转曲可见且未锁定的文字(含符号内文字)。");
      actionNotes.push("隐藏文字与锁定文字跳过，图层与对象状态均不改动。");
    }
    var action = numSteps(actionSteps) + "\n" + actionNotes.join("\n");
    var rInfo = outlineRiskInfo(showAll);
    var doFontRisk = FONT_GUARD && (rInfo.missing > 0 || rInfo.hiddenMissing > 0 || rInfo.mixed > 0);
    var doOverRisk = OVERFLOW_GUARD && (rInfo.overflow > 0 || rInfo.failed > 0);
    var riskMsg = outlineRiskMsg(rInfo, doFontRisk, doOverRisk);
    var hasRisk = riskMsg !== "";
    var aiWarn = !docIsPdfNow() && AI_GUARD;
    function runOutlineAction() {
      // v10.35: 执行前校验文档指纹, 防"确认框开着时切文档 → 改错文档"
      docGuard(function () {
        execAction("pfOutlineAll(" + showAll + ", " + unlockAll + ");", "转曲完成。");
      });
    }
    // v13.15: 命中的保护项全部关闭 → 保持原来的普通确认，无倒计时
    if (!aiWarn && !hasRisk) {
      customConfirm(action + "\n\n⚠ 此操作不可撤销，确定继续？", function () {
        runOutlineAction();
      }, "确认转曲");
      // v13.25: 普通「确认转曲」也保留底部「转曲保护设置」入口，只是不带倒计时
      modalGuardOpen();
      return;
    }
    // v13.16: 非 PDF 原稿和字体风险统一成「转曲前确认」中的黄色条目，
    //   「不是 PDF 文件」排在最上面(缺字体之前); 风险文案与动作说明整体收紧。
    var parts = [];
    if (aiWarn) {
      var nmNow = docNameNow() || "当前文档";
      // v13.33: 去掉备份原稿的建议句, 只保留原稿风险事实
      parts.push("不是 PDF 文件: 当前打开的是 " + nmNow + "，转曲会直接修改原稿且不可撤销。");
    }
    if (hasRisk) parts.push(riskMsg);
    var tail = aiWarn
      ? "⚠ 确定仍要转曲？"
      : "⚠ 此操作不可撤销，确定仍要转曲？";
    var msg = parts.join("\n\n") + "\n\n" + action + "\n\n" + tail;
    // v13.15: AI 原稿 / 缺字体 / 文本溢出任一保护命中 → 合并弹窗，统一 3 秒倒计时
    customTimedConfirm(msg, runOutlineAction, "转曲前确认", GUARD_SEC, "仍要转曲");
  }

  // v12.75/v12.76: 卡「扩展」入口 —— 两键各传 scope, 探针报数量 → 确认框 → 文档指纹 → 执行
  //   ⚠ 先探范围再问: 用户点不可逆按钮之前最想知道的正是"这一下会动多少个"(与 onEmbed 同法)。
  // v8.1: 嵌入范围改为"点嵌入时按需统计" —— 旧版读本轮检查结果里的 linkedAll/linkedHidden,
  //   而那两个数是每轮检查都做一遍的全文档 placedItems 遍历,只为这个确认框服务(用户极少点)。
  //   现改为点按钮时现调 pfLinkScope();取数失败退回泛化文案,绝不阻断嵌入。
  var embedProbing = false; // 防连点:取数期间再点直接忽略
  // v10.28: 取数 10s 超时兜底 —— JSX 若因宿主卡死无回调, embedProbing 永远 true 会让嵌入按钮永久失灵
  var embedProbeTimer = null;
  // v10.39: 探针序号 —— 旧回调可能姗姗来迟, 把**新一轮**的 embedProbing/兜底 timer 清掉。
  //   setTimeout 回调里带的序号与当前 embedSeq 不符即视为过期, 直接丢弃(不碰任何状态)。
  var embedSeq = 0;
  function onEmbed() {
    if (embedProbing) return;
    embedProbing = true;
    var mySeq = ++embedSeq;
    embedProbeTimer = setTimeout(function () {
      embedProbing = false;
      embedProbeTimer = null;
    }, 10000);
    execJsx("pfLinkScope();", function (data) {
      if (mySeq !== embedSeq) return;   // 过期回调: 已被新一轮取代, 丢弃
      embedProbing = false;
      if (embedProbeTimer) { clearTimeout(embedProbeTimer); embedProbeTimer = null; }
      // v10.39: pfLinkScope 在"无文档"时回 ok:false —— 原实现把 ok 归并成 0, 于是弹出
      //   "文档中没有链接图"(与实际状态不符)。先判 ok, 不成立直接如实报错返回, 不弹确认框。
      if (!data || !data.ok) { showError((data && data.error) || "读取链接图信息失败。"); return; }
      var nAll = data.all || 0;
      var nHid = data.hidden || 0;
      // v13.32: 文档里一张链接图都没有时不再弹确认框让人空点一次「确定」，直接底部轻提示
      if (nAll === 0) { showNotice("文档中没有链接图，无需嵌入。"); return; }
      // v8.0: 如实说明范围 —— 嵌入走文档级"全部链接图"(**含隐藏对象**),与检查卡的可见口径不同。
      //   嵌入口径跟随 Illustrator 上次用的导入选项，不逐类型承诺可编辑性 / 体积。
      //   这里写 Illustrator 而非"AI": 同一句里 AI 还代表 .ai 格式, 会歧义。
      var scope = "将嵌入文档中全部 " + nAll + " 张链接图" +
        (nHid > 0 ? "(其中 " + nHid + " 张为隐藏对象)。" : "。");
      var embedMsg = numSteps([
        scope,
        "PSD / TIF / PDF / .ai 均跟随你在 Illustrator 里上次「嵌入」的导入选项。",
        "嵌入后会直接修改文档，此操作不可撤销。"
      ]) + "\n\n确定继续？";
      customConfirm(embedMsg, function () {
        // v10.35: 同上 —— 嵌入列表是按"点嵌入时的文档"取的, 确认期间切了文档必须拦。
        docGuard(function () {
          execAction("pfEmbedAll();", "嵌入完成。");
        });
      }, "确认嵌入");
    });
  }

  // v9.4: 一键清除叠印 —— 只关叠印属性,不动图层/对象状态;锁定与隐藏的跳过并如实报数。
  //   ⚠ 文案没说"不可撤销": 转曲/嵌入是真的不可逆,而这个只是翻属性,撤销粒度我没验证过,
  //     不写死。要统一成"不可撤销"随时说。
  function onOvpClear() {
    var uAll = CHK_OVP_UNLOCK;
    var steps = [
      "将关闭文档中全部叠印(文字与图形、填充与描边)。",
      uAll ? "已勾选「解锁全部」：会先解锁全部图层与锁定对象(含锁定组)，其叠印一并清除。"
           : "未勾选「解锁全部」：锁定或隐藏的对象会跳过，其状态一律不改动。"
    ];
    customConfirm(numSteps(steps) + "\n\n此操作会直接修改文档，确定继续？", function () {
      // v10.35: 同上
      docGuard(function () {
        execAction("pfClearOverprint(" + uAll + ");", "清除叠印完成。");
      });
    }, "确认清除叠印");
  }

  // ---------- v10.14: 分级版叠印卡 —— seg 切换 + 规则动作执行 ----------
  // 切换只改 #ovpDual 的 data-m 属性(CSS 控制两版显隐), 选择记 pf_ovpMode, 默认简洁版。
  function setOvpMode(m) {
    // v10.37: 弹层内切换只改草稿 + UI, 不落盘 —— 由「确认」统一写(见 SET_SNAP 注释)。
    // v10.43(P1-b): 草稿写 SET_OVP(不再覆写 SET_SNAP.ovp 快照), 否则「关闭」回滚失效。
    var mm = (m === "tiered") ? "tiered" : "legacy";
    if (SET_SNAP) SET_OVP = mm;
    else writeOvpMode(mm);      // 弹层外的调用(当前无)仍即时落盘
    applyOvpModeUI(mm);         // v10.32: 选中态同步收口
  }
  // v10.32: 把"按模式同步 DOM 选中态"从 setOvpMode 里抽出来 ——
  //   drawRows 重绘 seg 后可复用它, 不必走 setOvpMode(避免重复写 localStorage)。
  //   范围钉死在设置弹层列表内, 不做全文档扫描。
  function applyOvpModeUI(mm) {
    var w = $("ovpDual");
    if (w) w.setAttribute("data-m", mm);
    var list = $("setList");
    var segs = list ? list.querySelectorAll(".ovp-seg i[data-m]") : [];
    for (var si = 0; si < segs.length; si++) {
      if (segs[si].getAttribute("data-m") === mm) segs[si].classList.add("on");
      else segs[si].classList.remove("on");
    }
  }
  // 执行勾选项: zhiban 同款 —— 第二个动作的 lockFirst = doW ? false : unlock(避免连跑两遍全文档解锁)。
  // 走 v10.13 execActionMulti 串行器(任一步失败即停并如实报错)。
  function onOvpApply() {
    var doW = $("tChkClearWhite") ? $("tChkClearWhite").checked : CHK_CLEAR_WHITE;
    var doK = $("tChkAddK100") ? $("tChkAddK100").checked : CHK_ADD_K100;
    var uT = CHK_OVP_UNLOCK;
    var calls = [];
    if (doW) calls.push("pfClearWhiteOverprint(" + uT + ");");
    if (doK) calls.push("pfAddK100Overprint(" + (doW ? false : uT) + ");");
    if (!calls.length) { showNotice("请先勾选要执行的规则(清除需处理叠印、单黑加叠印)。"); return; }
    var ruleSteps = [];
    if (doW) ruleSteps.push("清除需处理叠印(纯白 + 彩色)。");
    if (doK) ruleSteps.push("为单黑(C0 M0 Y0 K100)对象新增叠印。");
    if (uT) ruleSteps.push("执行前先解锁全部图层与锁定对象。");
    customConfirm("将按勾选依次执行：\n" + numSteps(ruleSteps) +
      "\n\n此操作会直接修改文档，确定继续？", function () {
      // v10.35: 同上
      docGuard(function () {
        execActionMulti(calls, "叠印规则执行完成。");
      });
    }, "确认执行叠印规则");
  }

  // ---------- v11.91: 卡⑥ 四色黑 → 单黑 ----------
  //   与 onOvpApply 同一套: customConfirm 说清范围 → docGuard 防切文档误改 → execAction 执行。
  //   ⚠ 面板侧不做二次判定, 一律由 jsx 的 pfRichBlackToK100() 用同一套口径
  //     (pfRichBlackChk)算"改了 N 处", 避免"报 5 改 3"。
  function onRbToK100() {
    var uT = $("chkRbUnlock") ? $("chkRbUnlock").checked : CHK_RB_UNLOCK;
    var rbSteps = [
      "将把四色黑(C+M+Y+K 之和 ≥ " + thv("rbSum") + "%)转为单黑。",
      "填充 / 描边改为 C0 M0 Y0 K100。",
      "只改颜色，叠印状态不动。",
      "文字填充与文字描边都算；专色、RGB、渐变、图案不动。",
      uT ? "执行前先解锁全部图层与锁定对象。"
         : "隐藏 / 锁定对象跳过；勾选「解锁全部」可一并处理。"
    ];
    customConfirm(numSteps(rbSteps) + "\n\n此操作会直接修改文档，确定继续？", function () {
      docGuard(function () {
        execAction("pfRichBlackToK100(" + (uT ? "true" : "false") + ");", "四色黑转单黑完成。");
      });
    }, "确认转单黑");
  }

  // ---------- v10.15: 一键删除全部隐藏对象(zhiban 同源移植) ----------
  //   只删对象, 隐藏图层(含子图层)本身保留; 范围=可见图层内的隐藏组/单独隐藏的对象。
  //   锁定的隐藏对象删不动, jsx 如实报数, 由用户解锁后重试 —— 不擅自改锁定状态。
  function onDelHidden() {
    // v11.94(审查): 补一句符号定义的说明 —— pfDeleteHidden 会下钻**可见符号实例的定义源**
    //   删掉里面的隐藏对象(卡② 的隐藏计数本来就含这部分, 不删就会"报 N 删 M")。
    var nHidDel = 0;
    try { nHidDel = (LAST_SCAN && LAST_SCAN.hidden && LAST_SCAN.hidden.itemCount) || 0; } catch (eHN) {}
    var delSteps = [
      "将删除可见图层内的" + (nHidDel > 0 ? nHidDel + " 个" : "") + "隐藏对象(隐藏组、单独隐藏的对象)。",
      "隐藏图层及其中的对象一律保留，不会被删除。",
      "若隐藏对象位于符号定义内，删除会同时影响该符号的所有实例。"
    ];
    customConfirm(numSteps(delSteps) + "\n\n⚠ 此操作不可撤销，确定继续？", function () {
      // v10.35: 同上 —— 删除是最不可逆的一步
      docGuard(function () {
        execAction("pfDeleteHidden();", "删除完成。");
      });
    }, "确认删除隐藏对象");
  }

  // ---------- v11.16: 卡⑨ 一键清理(游离点 / 未上色对象 / 空文本路径) ----------
  //   与 onDelHidden 同一套: 先 customConfirm 说明范围, 再 docGuard 包一层才发写动作。
  //   ⚠ 面板侧**不**做二次判定, 一律由 jsx 的 pfCleanup() 用同一套口径(隐藏/锁定不删)算
  //     —— 避免两侧判定漂移。三个勾选框只决定"清哪几类"。
  function onCleanup() {
    var s1 = CLEAN_CK.stray, s2 = CLEAN_CK.unpainted, s3 = CLEAN_CK.text;
    if (!s1 && !s2 && !s3) { showNotice("没有勾选任何清理项。"); return; }
    // v11.104: 每类带上数量(有就带, 0 就不带数字) —— 三个勾选项与卡片上的计数同源。
    var clS = (LAST_SCAN && LAST_SCAN.cleanup) || null;
    function clN(k) { try { return (clS && clS[k] && clS[k].count) || 0; } catch (eCN) { return 0; } }
    var who = [];
    if (s1) who.push("游离点" + (clN("stray") > 0 ? " " + clN("stray") + " 个" : ""));
    if (s2) who.push("未上色对象" + (clN("unpainted") > 0 ? " " + clN("unpainted") + " 个" : ""));
    if (s3) who.push("空文本" + (clN("emptyText") > 0 ? " " + clN("emptyText") + " 个" : ""));
    var cleanSteps = [];
    for (var ci = 0; ci < who.length; ci++) cleanSteps.push(who[ci] + "。");
    customConfirm("将清理以下内容：\n" + numSteps(cleanSteps) +
      "\n\n含隐藏与锁定的对象，全部一并清理。\n⚠ 此操作不可撤销，确定继续？", function () {
      docGuard(function () {
        execAction("pfCleanup(" + (s1 ? 1 : 0) + "," + (s2 ? 1 : 0) + "," + (s3 ? 1 : 0) + ");",
          "清理完成。");
      });
    }, "确认清理");
  }

  // ---------- v11.41: 卡头定位 ----------
  //   只改 selection, 不改任何锁定/隐藏状态 —— 所以**不包 docGuard、不进 actionBusy**:
  //   定位是"看"不是"改", 不该在它跑的时候锁住面板其他按钮。
  //   ⚠ 不传 execJsx 的 isReadOnly: 它毕竟改了选中态, 按写动作处理(不自动重发)。
  //   ⚠ 锁定/隐藏对象一律**只回报不处理**(既定的口径) —— 别在这里顺手加解锁。
  var locateBusy = false;
  var locateTimer = null;
  // v11.42: 定位自己的超时 —— 不借 BUSY_TIMEOUT_MS(20 秒)。定位只是改 selection,
  //   正常几十毫秒; 拿 20 秒兜底等于"卡住之后用户点 20 秒都没反应"。
  var LOCATE_TIMEOUT_MS = 5000;
  function onLocate(n, sub) {
    if (!n || locateBusy) return;
    // v11.53: 卡⑥ 子类型(块内按钮) —— 白名单校验, 别的卡不传。
    //   ⚠ 拼进 evalScript 的字符串必须只可能出现这几个值, 不做"透传"。
    // v12.32: 加 "ovs" —— 卡③「只看溢出的文本框」。故意不叫 over: 那个值已被
    //   卡⑥ 的"油墨总量超标"占用, 同名不同义, 读代码时会混。
    // v12.37: 再加 "tiny"(卡③ 小字号那批) 与 "miss"(用了缺失字体那批)。
    sub = (sub && /^(over|heavy|light|thin|ovs|tiny|miss)$/.test(sub)) ? sub : "";
    locateBusy = true;
    // v11.42: 兜底释放 —— 原来 locateBusy 只有回调里那一句置回; 桥万一不回调
    //   (引擎忙 / 面板切后台被挂起), 它会永久为真 ⇒ 之后每次点定位都静默 return,
    //   表现就是"按下去没反应"。这是 v11.39 审查 #15 的同类问题, 当时只治了阈值队列。
    if (locateTimer) clearTimeout(locateTimer);
    locateTimer = setTimeout(function () { locateBusy = false; locateTimer = null; }, LOCATE_TIMEOUT_MS);
    execJsx("pfLocate(" + n + (sub ? ',"' + sub + '"' : "") + ");", function (data) {
      if (locateTimer) { clearTimeout(locateTimer); locateTimer = null; }
      locateBusy = false;
      if (!data || !data.ok) {
        showNotice((data && data.error) || "定位失败。");
        return;
      }
      var sel = data.sel || 0, lk = data.locked || 0, hd = data.hidden || 0;
      var skip = lk + hd;
      var msg;
      if (sel > 0) {
        msg = "已选中 " + sel + " 个对象";
        if (skip > 0) msg += "，" + lk + " 个锁定 / " + hd + " 个隐藏未选";
      } else if (skip > 0) {
        msg = "全部 " + skip + " 个对象锁定或隐藏，未选中";
      } else {
        // 面板显示有命中、现场却找不到 ⇒ 文档在上次检查后被改过
        msg = "没找到可定位的对象，请重新检查。";
      }
      // 图层名只在"有对象没选上"时才有意义 —— 告诉用户去哪个图层手动找
      var lys = data.layers || [];
      if (skip > 0 && lys.length > 0) {
        msg += "(图层「" + lys.join("」「") + "」)";
      }
      showNotice(msg);
    });
  }

  // ---------- v10.14: 叠印卡 seg 页签(原挂两版卡头; v10.29 起只挂设置弹层「叠印」行尾) ----------
  //   ⚠ seg <i> 不加 id(拖动重绘会重复出现) —— 委托按 data-m + 父类名识别。
  //   v10.29: 不再接收 active 参 —— 选中态直接读 pf_ovpMode(卡头双份时代每版自带 on, 现全局一份)。
  function ovpSeg() {
    // 样式仿参考 chips —— 胶囊容器+选中胶囊块(定稿 v10.17/v10.23 扁平化)
    var m = ovpModeNow();   // v10.37: 弹层内读草稿(切了没确认也显示草稿选中态), 否则读已存值
    return '<span class="ovp-seg" title="切换叠印卡的展示方式：简洁版只报总数 + 一键清除，分级版按四类规则分别给动作。">' +
      '<i data-m="legacy"' + (m === "legacy" ? ' class="on"' : '') + '>全清理</i>' +
      '<i data-m="tiered"' + (m === "tiered" ? ' class="on"' : '') + '>分级版</i></span>';
  }

  // ---------- v10.13: 卡⑧ 删除未使用色板(zhiban v0.7.8 原文移植) ----------
  //   范围: 未使用色板 + 未使用渐变 + 未使用图案; **颜色组一律不删**
  //   (AI 28 的 SwatchGroup 读不到成员, 删组会级联删掉组内色板 —— zhiban 两次事故的结论)。
  function onClearSwatches() {
    // v11.104: 三类各带数量 —— 这是不可逆删除, 点之前最该知道删几个; 0 个也照报, 让人心里有数。
    var nSw = 0, nGd = 0, nPt = 0;
    try {
      nSw = (LAST_SCAN && LAST_SCAN.swatch && LAST_SCAN.swatch.unused) || 0;
      nGd = (LAST_SCAN && LAST_SCAN.gradient && LAST_SCAN.gradient.unused) || 0;
      nPt = (LAST_SCAN && LAST_SCAN.pattern && LAST_SCAN.pattern.unused) || 0;
    } catch (eUC) {}
    // v13.32: 清理项统一用 · 子项并保留悬挂缩进，后面的保留说明与判定范围作为说明行不挂序号
    customConfirm("将删除文档中没有任何对象在使用的资产：\n" +
      "· 色板 " + nSw + " 个：保留系统四项(无、套版色、黑、白)与在用颜色。\n" +
      "· 渐变 " + nGd + " 个：删除未被引用的渐变。\n" +
      "· 图案 " + nPt + " 个：删除未被引用的图案。\n\n" +
      "颜色组不会被删除(避免误删组内色板)。\n" +
      "判定范围含隐藏与锁定对象、组与复合路径、文字字符色。\n\n" +
      "⚠ 此操作不可撤销，确定继续？", function () {
      // v10.39: 补 docGuard —— 原先漏了这一处(v10.35 #1 的六入口名单没算上它)。
      //   确认框开着时切文档 → 点确定 → pfClearUnusedSwatches() 改的是切过去那份, 与 #1 同类事故。
      docGuard(function () {
        execActionMulti([
          "pfClearUnusedSwatches();",
          "pfClearUnusedGradPattern();"
        ], "清理完成。");
      });
    }, "确认清理未使用资产");
  }

  // ---------- v11.87: 卡⑨ 「选中所有专色并加描边叠印」----------
  //   zhiban v0.8.3 的单按钮口径原样移植: 点一下 = ① pfSpotSelectAll() 全选
  //   (需加描边的专色 + 贴着专色的四色) ② pfSpotTrap(描边宽) 给选中项加同色描边 + 叠印。
  //   ⚠ pfSpotTrap 内部"必须有选中"的闸门**保留** —— 那是安全边界: 全选失败时它明确报错,
  //     而不是静默去改全篇。无选中且文档里没有需陷印的专色 ⇒ ok=true 静默放行,
  //     所以串行器不会因为"无事可做"卡住。
  //   ⚠ 加二次确认: 本面板每个改文档的按钮都先确认(叠印/清理/删隐藏/删色板),
  //     这一颗也不例外 —— 它会一次给几百个图元加描边, 值不得"手滑即执行"。
  //   ⚠ 可反复点: jsx 侧幂等(同色 + 已叠印 + 宽度达标 ⇒ skip), 改了描边宽再点会按新宽度重做。
  function onSpotTrap() {
    var w = trapWidth();
    var al = trapAlign();                         // v12.48
    var half = Math.round(w * 50) / 100;   // 外扩量 = 宽/2, 保留两位(别让 0.30000000000000004 露出来)
    // v11.104: 报数量 + 补上 v11.96 的「已有其他颜色描边的对象不动」。
    //   那条规则之前只写在卡片脚注里, 弹窗没提 —— 用户点完发现某几个没加, 只会以为漏了。
    var leftN = 0;
    try {
      var st0 = LAST_SCAN && LAST_SCAN.spotTrap;
      if (st0) leftN = ((st0.spot || 0) - (st0.spotDone || 0)) +
                        ((st0.cmykAdj || 0) - (st0.cmykAdjDone || 0));
    } catch (eST0) { leftN = 0; }
    var trapHead = leftN > 0
      ? "将在 " + leftN + " 个对象上加同色描边 + 描边叠印：\n"
      : "将自动选中「需加描边的专色 + 贴着专色的四色」，并给它们加同色描边 + 描边叠印：\n";
    var trapSteps = [
      "描边宽 " + w + "mm(" +
        (al === "inside" ? "内描边：整圈压在内侧，外侧不外扩(因此这一处的陷印不成立)"
                         : "居中：外扩 " + half + "mm、内缩 " + half + "mm") + ")。",
      "只贴白 / 空白的专色、白色块、纯四色、渐变图案、文字一律不动。",
      "已有描边的对象不动(换了对齐方式也只对新建的生效)。",
      "锁定 / 隐藏的对象跳过。"
    ];
    customConfirm(trapHead + numSteps(trapSteps) +
      "\n\n此操作会直接修改文档，确定继续？", function () {
      // 与其它动作入口同款 —— 确认框开着时切了文档, 确定后不许改到另一份
      docGuard(function () {
        execActionMulti([
          "pfSpotSelectAll();",
          "pfSpotTrap(" + w + ", '" + al + "');"
        ], "专色描边完成。");
      });
    }, "确认加描边叠印");
  }

  // ---------- v12.80: 卡⑨ 「选中加描边叠印」—— 只吃当前选中 ----------
  //   与 v11.102 删掉的那颗手动键不是一回事: 那次是"选中的每一颗无描边对象都加"(不看专色、
  //   不判相邻), 结果盖掉了一批本来不该陷印的东西。这次口径收窄, 也是两颗键并存的分工:
  //     有描边 ⇒ 只开描边叠印(颜色 / 宽度 / 对齐一个字节都不动)
  //     没描边 ⇒ 按填充同色新建一条(宽与对齐取卡上那行), 再开叠印
  //     无填充 / 白色 / 渐变图案 / 单黑 / 文字 / 锁定隐藏 ⇒ 跳过并如实计数
  //   ⚠ 与自动键同款: 二次确认 → docGuard → execAction。
  function onSpotTrapSel() {
    var w = trapWidth();
    var al = trapAlign();
    var half = Math.round(w * 50) / 100;
    var trapSelSteps = [
      "已有描边的对象：只开启描边叠印，颜色 / 宽度 / 对齐都不改。",
      "没有描边的对象：按填充同色新建一条描边，宽 " + w + "mm(" +
        (al === "inside" ? "内描边：整圈压在内侧，外侧不外扩" : "居中：外扩 " + half + "mm") +
        ")，并开启描边叠印。",
      "以下对象跳过：无填充、白色、渐变图案、单黑、文字、锁定隐藏。"
    ];
    customConfirm("将对当前选中的路径加描边叠印：\n" +
      numSteps(trapSelSteps) + "\n\n此操作会直接修改文档，确定继续？", function () {
      docGuard(function () {
        execAction("pfSpotTrapSel(" + w + ", '" + al + "');", "描边叠印完成。");
      });
    }, "确认加描边叠印");
  }

  // ---------- v11.90: 卡⑩ 「建立 / 重建处理前对照」----------
  //   一条链路: 二次确认 → docGuard(确认框开着时切了文档就不许动手) → pfSnapBuild(透明度)。
  //   ⚠ 透明度取的是**输入框落盘的当前值**, 不是"上次建立时用的值" —— 选的就是
  //     "改了数字, 下次重建才生效", 所以这里必须读 snapOp()。
  //   ⚠ 重建会**先删旧层再建**: 这一步不可逆, 确认框里必须写明白(旧的那张处理前图会没)。
  //   面板本身就是 Chromium: <img>+<canvas> 原生解码, 逐像素是毫秒级。
  // v11.106: 传 0 ⇒ 由 jsx 自动对齐「对照图的原生 ppi」(300), 不再拍 250%。
  var DIFF_SCALE = 0;
  // v11.108: 判定参数改成**三档预设**, 卡片上直接切, 不用改代码。
  var DIFF_PRESETS = [
    { th: 40, hit: 3, minb: 6 },   // 0 少圈(严格判定)
    { th: 26, hit: 1, minb: 2 },   // 1 标准 ← 出厂默认(v12.5 放宽, 见下)
    { th: 14, hit: 1, minb: 1 }    // 2 多圈(灵敏)
  ];
  var DIFF_ERODE = true;     // 1 像素腐蚀, 抹掉单像素毛刺
  // v11.109: 「忽略细边」—— 腐蚀跑**两遍**。
  //   代价(必须说清): 真正的细微改动(同样 ≤3~4 像素宽)也会被一并忽略。
  var DIFF_EDGE = false;
  try { if (localStorage.getItem(PF_KEYS.diffEdge) === "1") DIFF_EDGE = true; } catch (eEdge) {}
  // v11.110: 碎框合并距离(mm)。
  //   ⚠ 别再改回 6: 合并用的是 union box(外接矩形), 天然覆盖中间空白, 与"指出哪儿变了"
  //     这个目的直接冲突。
  var DIFF_MERGE_MM = 0;
  var DIFF_BLOCK = 4;        // 聚合成 4×4 的块
  var DIFF_PAD_PX = 3;       // 红框外扩(像素)
  // 档位落盘(0/1/2) —— 与其它偏好同一套: 本地存档, 重开面板还在
  var DIFF_SEN = 1;
  try {
    var senSaved = localStorage.getItem(PF_KEYS.diffSen);
    if (senSaved === "0" || senSaved === "1" || senSaved === "2") DIFF_SEN = Number(senSaved);
  } catch (eSen) {}
  function diffParams() { return DIFF_PRESETS[DIFF_SEN] || DIFF_PRESETS[1]; }
  var diffBusy = false;
  var diffTimer = null;   // v13.02: 超时兜底计时器
  var diffSeq = 0;        // v13.02: 比对轮次号(超时后旧轮次的迟到回调作废)
  var DIFF_TIMEOUT_MS = 60000;

  function diffReadB64(path) {
    try {
      if (!window.cep || !window.cep.fs) return null;
      var r = window.cep.fs.readFile(path, window.cep.encoding.Base64);
      if (!r || r.err !== 0 || !r.data) return null;
      return r.data;
    } catch (e) { return null; }
  }
  function diffLoadImg(b64, cb) {
    var img = new Image();
    img.onload = function () { cb(img); };
    img.onerror = function () { cb(null); };
    img.src = "data:image/png;base64," + b64;
  }
  function diffRd(v) { return Math.round(v * 100) / 100; }

  // 两张同尺寸图 → 差异矩形列表(文档坐标字符串 "l,t,w,h;...")
  //
  function pxDiff(d, i, e, j, T) {
    return Math.abs(d[i] - e[j]) > T ||
           Math.abs(d[i + 1] - e[j + 1]) > T ||
           Math.abs(d[i + 2] - e[j + 2]) > T;
  }
  // A 在 p 处的颜色, 能否在 B 的 p±1 邻域里找到; 反向亦然
  function nearMatch(dA, dB, w, rh, x, sy, T) {
    var dx, dy, xx, yy, j;
    var i = (sy * w + x) * 4;
    for (dy = -1; dy <= 1; dy++) {
      yy = sy + dy; if (yy < 0 || yy >= rh) continue;
      for (dx = -1; dx <= 1; dx++) {
        xx = x + dx; if (xx < 0 || xx >= w) continue;
        j = (yy * w + xx) * 4;
        if (!pxDiff(dA, i, dB, j, T)) return true;
      }
    }
    var ip = i;
    for (dy = -1; dy <= 1; dy++) {
      yy = sy + dy; if (yy < 0 || yy >= rh) continue;
      for (dx = -1; dx <= 1; dx++) {
        xx = x + dx; if (xx < 0 || xx >= w) continue;
        j = (yy * w + xx) * 4;
        if (!pxDiff(dB, ip, dA, j, T)) return true;
      }
    }
    return false;
  }

  // v11.110: 把"同一行/同一列上挨得近"的矩形并起来, 直到不再变化。
  //   判据(两条满足其一):
  //     · 纵向重叠 > 较矮那个的一半 且 水平间隙 <= gap  ⇒ 同一行相邻
  //     · 横向重叠 > 较窄那个的一半 且 垂直间隙 <= gap  ⇒ 同一列相邻
  //   ⚠ 不做"斜对角也并": 那会把两行之间的零碎一路串成一大片, 反而看不出改了哪儿。
  function diffShouldMerge(a, b, gap) {
    var al = a[0], at = a[1], ar = a[0] + a[2], ab = a[1] - a[3];
    var bl = b[0], bt = b[1], br = b[0] + b[2], bb = b[1] - b[3];
    var vOv = Math.min(at, bt) - Math.max(ab, bb);     // 纵向重叠长度
    var hOv = Math.min(ar, br) - Math.max(al, bl);     // 横向重叠长度
    var dx = Math.max(0, Math.max(al, bl) - Math.min(ar, br));
    var dy = Math.max(0, Math.max(ab, bb) - Math.min(at, bt));
    if (vOv > Math.min(a[3], b[3]) * 0.5 && dx <= gap) return true;
    if (hOv > Math.min(a[2], b[2]) * 0.5 && dy <= gap) return true;
    return false;
  }
  function diffUnionBox(a, b) {
    var l = Math.min(a[0], b[0]);
    var t = Math.max(a[1], b[1]);
    var r = Math.max(a[0] + a[2], b[0] + b[2]);
    var bo = Math.min(a[1] - a[3], b[1] - b[3]);
    return [l, t, r - l, t - bo];
  }
  function diffMergeRects(list, gap) {
    var changed = true, i, j;
    while (changed) {
      changed = false;
      for (i = 0; i < list.length; i++) {
        for (j = i + 1; j < list.length; j++) {
          if (!diffShouldMerge(list[i], list[j], gap)) continue;
          list[i] = diffUnionBox(list[i], list[j]);
          list.splice(j, 1);
          j--;
          changed = true;
        }
      }
    }
    return list;
  }

  function diffBoxes(imgA, imgB, rect, scale) {
    var w = Math.min(imgA.naturalWidth, imgB.naturalWidth);
    var h = Math.min(imgA.naturalHeight, imgB.naturalHeight);
    if (!(w > 0) || !(h > 0)) return null;

    var BAND = 256, HALO = 1, CH = BAND + HALO * 2;
    function mkCv() {
      var c = document.createElement("canvas");
      c.width = w; c.height = CH;
      return c;
    }
    var cvA = mkCv(), cvB = mkCv();
    var ca = cvA.getContext("2d"), cb = cvB.getContext("2d");
    var P = diffParams(), T = P.th;
    var chg = new Uint8Array(w * h), nchg = 0;
    var y0, hh, ry0, ry1, rh, pa, pb, off, ty, sy, x, i, rowS, rowG, y;

    for (y0 = 0; y0 < h; y0 += BAND) {
      hh = Math.min(BAND, h - y0);
      ry0 = Math.max(0, y0 - HALO);
      ry1 = Math.min(h, y0 + hh + HALO);
      rh = ry1 - ry0;
      ca.clearRect(0, 0, w, CH); cb.clearRect(0, 0, w, CH);
      ca.drawImage(imgA, 0, ry0, w, rh, 0, 0, w, rh);
      cb.drawImage(imgB, 0, ry0, w, rh, 0, 0, w, rh);
      pa = ca.getImageData(0, 0, w, rh).data;
      pb = cb.getImageData(0, 0, w, rh).data;
      off = y0 - ry0;                       // 目标带在切片里的起始行
      for (ty = 0; ty < hh; ty++) {
        sy = off + ty;
        rowS = sy * w * 4;
        rowG = (y0 + ty) * w;
        for (x = 0; x < w; x++) {
          i = rowS + x * 4;
          if (!pxDiff(pa, i, pb, i, T)) continue;
          // 有差异 —— 但若邻域里能找到同色, 说明是亚像素错位, 不算变化
          if (nearMatch(pa, pb, w, rh, x, sy, T)) continue;
          chg[rowG + x] = 1; nchg++;
        }
      }
    }
    if (!nchg) return { list: "", n: 0 };

    // 1 像素腐蚀(4 邻域), 可跑多遍: 每跑一遍, 变化区域四边各缩 1 像素。
    //   1 遍 ⇒ 吃掉 1~2 像素宽的带(单像素毛刺、亚像素错位残留);
    //   2 遍 ⇒ 吃掉 3~4 像素宽的带(本面板加的 0.2mm 专色描边就是这一档)。
    if (DIFF_ERODE) {
      var passes = DIFF_EDGE ? 2 : 1, ps;
      for (ps = 0; ps < passes; ps++) {
        var er = new Uint8Array(w * h);
        for (y = 1; y < h - 1; y++) {
          rowS = y * w;
          for (x = 1; x < w - 1; x++) {
            i = rowS + x;
            if (!chg[i]) continue;
            if (chg[i - 1] && chg[i + 1] && chg[i - w] && chg[i + w]) er[i] = 1;
          }
        }
        chg = er;
      }
    }

    // 按 4×4 块聚合
    var B = DIFF_BLOCK;
    var bw = Math.ceil(w / B), bh = Math.ceil(h / B);
    var mask = new Uint8Array(bw * bh);
    var bx, by, cnt, y2, x2;
    for (by = 0; by < bh; by++) {
      for (bx = 0; bx < bw; bx++) {
        cnt = 0;
        y2 = Math.min((by + 1) * B, h); x2 = Math.min((bx + 1) * B, w);
        for (y = by * B; y < y2; y++) {
          rowS = y * w;
          for (x = bx * B; x < x2; x++) {
            if (chg[rowS + x]) cnt++;
          }
        }
        if (cnt >= P.hit) mask[by * bw + bx] = 1;
      }
    }

    // 连通域(BFS, 8 邻域)
    var seen = new Uint8Array(bw * bh);
    var stackX = [], stackY = [], boxes = [];
    for (by = 0; by < bh; by++) {
      for (bx = 0; bx < bw; bx++) {
        var id = by * bw + bx;
        if (!mask[id] || seen[id]) continue;
        var minx = bx, maxx = bx, miny = by, maxy = by, np = 0;
        stackX.length = 0; stackY.length = 0;
        stackX.push(bx); stackY.push(by); seen[id] = 1;
        while (stackX.length) {
          var cxx = stackX.pop(), cyy = stackY.pop();
          np++;
          if (cxx < minx) minx = cxx; if (cxx > maxx) maxx = cxx;
          if (cyy < miny) miny = cyy; if (cyy > maxy) maxy = cyy;
          for (var dy = -1; dy <= 1; dy++) {
            for (var dx = -1; dx <= 1; dx++) {
              if (!dx && !dy) continue;
              var nx = cxx + dx, ny = cyy + dy;
              if (nx < 0 || ny < 0 || nx >= bw || ny >= bh) continue;
              var nid = ny * bw + nx;
              if (!mask[nid] || seen[nid]) continue;
              seen[nid] = 1; stackX.push(nx); stackY.push(ny);
            }
          }
        }
        if (np >= P.minb) boxes.push([minx, miny, maxx, maxy]);
      }
    }
    if (!boxes.length) return { list: "", n: 0 };

    // 像素 → 文档坐标(pt)。rect 是 [l, t, r, b], y 轴向上(t > b)
    var k = (Number(scale) > 0 ? Number(scale) : 100) / 100;
    var L0 = rect[0], T0 = rect[1], rects = [];
    for (var q = 0; q < boxes.length; q++) {
      var b0 = boxes[q];
      var px0 = Math.max(0, b0[0] * B - DIFF_PAD_PX);
      var py0 = Math.max(0, b0[1] * B - DIFF_PAD_PX);
      var px1 = Math.min(w, (b0[2] + 1) * B + DIFF_PAD_PX);
      var py1 = Math.min(h, (b0[3] + 1) * B + DIFF_PAD_PX);
      rects.push([L0 + px0 / k, T0 - py0 / k, (px1 - px0) / k, (py1 - py0) / k]);
    }

    // v11.110: 碎框合并 —— 同一行/同一列上挨得近的并成一个大框
    var nBefore = rects.length;
    // ⚠ MMPT 是 jsx 里的常量, 面板侧没有 —— 这里直接写 1mm = 2.8346456693pt
    if (DIFF_MERGE_MM > 0) rects = diffMergeRects(rects, DIFF_MERGE_MM * 2.8346456693);

    var out = [];
    for (var m = 0; m < rects.length; m++) {
      out.push(diffRd(rects[m][0]) + "," + diffRd(rects[m][1]) + "," +
               diffRd(rects[m][2]) + "," + diffRd(rects[m][3]));
    }
    return { list: out.join(";"), n: out.length, raw: nBefore };
  }

  // v11.109: 勾/取消「忽略细边」—— 只改腐蚀遍数, 不自动重跑
  function onDiffEdge(on) {
    DIFF_EDGE = !!on;
    try { localStorage.setItem(PF_KEYS.diffEdge, DIFF_EDGE ? "1" : "0"); } catch (eEg) {}
    showNotice(DIFF_EDGE
      ? "已忽略 0.2mm 以内的细边，点「比对变化」看结果。"
    : "已恢复细边检测，点「比对变化」看结果。");
  }

  // v11.108: 切灵敏度档位 —— 只改本地偏好 + 段控件高亮, 不自动重跑
  //   (每次比对要导两张 300ppi 的图, 切一下就跑太吵; 改完自己点「比对变化」)。
  function onDiffSen(el) {
    var sNum = parseInt(el.getAttribute("data-s"), 10);
    if (!(sNum >= 0 && sNum <= 2)) return;
    DIFF_SEN = sNum;
    try { localStorage.setItem(PF_KEYS.diffSen, String(sNum)); } catch (eS) {}
    var seg = $("diffSeg");
    if (seg) {
      var its = seg.getElementsByTagName("i");
      for (var i = 0; i < its.length; i++) {
        its[i].className = (its[i] === el) ? "on" : "";
      }
      var dp = diffParams();
      seg.title = "当前：阈值 " + dp.th + " · 块命中 " + dp.hit + " · 最小块 " + dp.minb +
        "(阈值/块命中/最小块越大 = 判定越钝、框越少)";
    }
    showNotice("灵敏度已切到" + (sNum === 0 ? "「少圈」" : sNum === 1 ? "「标准」" : "「多圈」") +
      "，点「比对变化」看新结果。");
  }

  // 主入口: 「比对变化」按钮
  function onDiffCompare() {
    if (actionBusy) { showNotice("上一个操作还在执行，请稍候再试。"); return; }
    if (diffBusy) { showNotice("正在比对，请稍候。"); return; }
    if (!window.cep || !window.cep.fs) {
      showError("当前环境读不到本地文件(cep.fs 不可用)，无法比对。");
      return;
    }
    diffBusy = true;
    var mySeq = ++diffSeq;
    // v13.02: 超时兜底 + 轮次号 —— 原实现 diffBusy 只在回调里置回: pfDiffExport/pfDiffDraw 任一
    //   回调不回来(桥断/引擎卡住), 「比对变化」就永久提示"正在比对"(只能刷新面板脱困)。
    //   照 onLocate 的写法给 60 秒兜底; 超时后用户可重试, 旧轮次的迟到回调直接作废。
    if (diffTimer) clearTimeout(diffTimer);
    diffTimer = setTimeout(function () {
      diffTimer = null;
      if (mySeq !== diffSeq) return;
      diffBusy = false;
      showError("比对耗时较长(超过 60 秒)，已恢复按钮。请确认 Illustrator 状态后重试。");
    }, DIFF_TIMEOUT_MS);
    function diffFin() {
      if (diffTimer) { clearTimeout(diffTimer); diffTimer = null; }
      diffBusy = false;
    }
    showNotice("正在导出对照图…");
    execJsx("pfDiffExport(" + DIFF_SCALE + ");", function (data) {
      if (mySeq !== diffSeq) return;
      if (!data || !data.ok) {
        diffFin();
        showError((data && data.error) || "导出对照图失败。");
        return;
      }
      var a = diffReadB64(data.a), b = diffReadB64(data.b);
      if (!a || !b) {
        diffFin();
        showError("读取导出的 PNG 失败。路径：" + data.a);
        return;
      }
      diffLoadImg(a, function (ia) {
        if (mySeq !== diffSeq) return;
        if (!ia) { diffFin(); showError("当前版面图解码失败。"); return; }
        diffLoadImg(b, function (ib) {
          if (mySeq !== diffSeq) return;
          if (!ib) { diffFin(); showError("对照图解码失败。"); return; }
          var out = null;
          try { out = diffBoxes(ia, ib, data.rect, data.scale); }
          catch (e1) { diffFin(); showError("比对出错：" + e1.message); return; }
          if (!out) { diffFin(); showError("比对结果为空。"); return; }
          // ⚠ 即使一处都没变也要调 pfDiffDraw("") —— 它的职责是"先删旧层再画",
          //   不调的话上一次的红框会留在画布上, 看起来像"这次又变了"。
          execJsx('pfDiffDraw("' + (out.list || "") + '");', function (r2) {
            if (mySeq !== diffSeq) return;
            diffFin();
            if (!r2 || !r2.ok) { showError((r2 && r2.error) || "画红框失败。"); return; }
            showNotice(r2.message || "完成。");
          });
        });
      });
    });
  }

  function onSnapBuild(hasOld) {
    var op = snapOp();
    var snapSteps = [
      "复制当前画板上的可见对象 → 栅格化 300ppi(透明底)。",
      "图层置最顶层、锁定、不打印；透明度 " + op + "%。",
      "原稿不动、位置不变；这一层不参与任何检查统计。"
    ];
    var msg = (hasOld
      ? "将删除现有的「对照-处理前(请勿编辑)」图层，再按当前画板重新生成：\n"
    : "将在文档里新建「对照-处理前(请勿编辑)」图层：\n") +
      numSteps(snapSteps) +
      (hasOld ? "\n\n⚠ 旧的那张处理前图会被删掉，无法恢复。\n确定继续？" : "\n\n确定继续？");
    customConfirm(msg, function () {
      docGuard(function () {
        execAction("pfSnapBuild(" + op + ");", hasOld ? "对照层已重建。" : "对照层已建立。");
      });
    }, hasOld ? "确认重建" : "确认建立");
  }

  // 事件委托: 处理动态生成的按钮
  //   ⚠ 状态存 data-pf-open("0"/"1")，不靠 classList —— 假 DOM 节点未必有 classList。
  //   ⚠ 明细节点用 nextElementSibling 取，不用 querySelector(理由见调用处注释)。
  function toggleMsDetail(box) {
    var open = box.getAttribute("data-pf-open") === "1";
    var det = box.nextElementSibling;
    open = !open;
    box.setAttribute("data-pf-open", open ? "1" : "0");
    box.setAttribute("title", open ? "点击收起" : "点击展开路径与各段耗时");
    if (det) {
      if (open) det.removeAttribute("hidden");
      else det.setAttribute("hidden", "hidden");
      // 收起态由 .foot-ms[data-pf-open="1"] .fms-detail 控制显隐, hidden 属性兜底
      if (det.classList && det.classList.toggle) det.classList.toggle("on", open);
    }
  }

  document.addEventListener("click", function (e) {
    var t = e.target;
    // v11.78(真机: "最右边的按钮按下去没反应"): 展开箭头是纯 SVG 按钮,
    //   点中 <svg>/<polyline> 时 e.target 不是 button; 且 data-pf-expand 曾是
    //   **无值属性**, getAttribute 返回 "", 拿它当布尔恒假 ⇒ 从不触发。
    var expBtn = (t && t.closest) ? t.closest("[data-pf-expand]") : null;
    if (!expBtn && t && t.getAttribute && t.getAttribute("data-pf-expand") !== null) expBtn = t;
    // v12.4: 页脚「耗时 → 各段明细」点击展开/收起。
    //   ⚠ 这段注释里**不能写出上方的展开箭头属性名** —— bt136 是按"回调源码里是否含
    //     该属性名"来认那个 click 回调的; 这里多写一次就会让它认成两个回调、跑两遍而误判。
    //   ⚠ 用 getAttribute 逐层向上找而**不是 closest("[data-pf-ms]")** —— bt136 的假节点
    //     closest() 对任何选择器都返回它自己, 用 closest 会把展开箭头误认成耗时行、提前
    //     return, 导致 onExpandToggle 不再执行。所以这里自己走 parentNode 链。
    var msHit = null, msNode = t;
    for (var msI = 0; msNode && msI < 6; msI++) {   // 6 层足够: 明细段 -> 明细 -> 行 -> 页脚
      if (msNode.getAttribute && msNode.getAttribute("data-pf-ms") !== null) { msHit = msNode; break; }
      msNode = msNode.parentNode;
    }
    if (msHit) { toggleMsDetail(msHit); return; }
    if (t && t.id === "btnOutline") onOutline();
    else if (t && t.id === "btnEmbed") onEmbed();
    else if (t && t.id === "btnOvpClear") onOvpClear();
    else if (t && t.id === "btnClearSwatches") onClearSwatches(); // v10.13: 卡⑧
    else if (t && t.id === "tBtnOvpApply") onOvpApply(); // v10.14: 分级版规则执行
    else if (t && t.id === "btnDelHidden") onDelHidden(); // v10.15: 卡② 删除隐藏对象
    else if (t && t.id === "btnCleanup") onCleanup(); // v11.16: 卡⑨ 一键清理
    else if (t && t.id === "btnSpotTrap") onSpotTrap(); // v11.87: 卡⑨ 专色描边
    else if (t && t.id === "btnSpotTrapSel") onSpotTrapSel(); // v12.80: 卡⑨ 选中加描边叠印
    else if (t && t.id === "btnRbK100") onRbToK100(); // v11.91: 卡⑥ 四色黑转单黑
    else if (t && t.id === "btnSnap") onSnapBuild(t.getAttribute("data-old") === "1"); // v11.90: 卡⑩ 对照
    else if (t && t.id === "btnDiff") onDiffCompare(); // v11.105: 卡⑩ 比对变化
    else if (t && t.parentNode && t.parentNode.id === "diffSeg") onDiffSen(t); // v11.108: 灵敏度
    else if (t && t.id === "chkDiffEdge") onDiffEdge(t.checked); // v11.109: 忽略细边
    else if (expBtn) onExpandToggle(expBtn); // v11.78: SVG target + 无值属性都能命中
    // v11.41: 卡头定位按钮(五卡: 字体/嵌入/分辨率/叠印/清理) + v11.53 卡⑥ 块内按钮。
    //   ⚠ 按钮内是 <svg>, 点击时 e.target 可能是它或 <path> ——
    //   靠 CSS 的 pointer-events:none 让 target 恒落在 button 上; 这里仍按
    //   data-locate **属性**取卡号, 不依赖 t.id, 少一层脆弱假设。
    else if (t && t.getAttribute && t.getAttribute("data-locate"))
      onLocate(parseInt(t.getAttribute("data-locate"), 10),
               t.getAttribute("data-sub") || "");
    // v10.14: seg 页签 —— <i data-m> 在 .ovp-seg 里, 按 data-m 切两版显隐
    // v10.33: 父节点判定由 `className === "ovp-seg"` 改为 classList.contains
    //   —— 严格相等一旦给 .ovp-seg 再加一个 class(如 .active)就会当场失效, 静默不响应点击。
    else if (t && t.getAttribute && t.getAttribute("data-m") &&
             t.parentNode && t.parentNode.classList &&
             t.parentNode.classList.contains("ovp-seg")) {
      // v10.34: 叠印滑块在 <label class="set-ck"> 之内(v10.31 要求"挂到叠印文案后面")。
      e.preventDefault();
      setOvpMode(t.getAttribute("data-m"));
    }
  });

  // ---------- 启动 ----------
  function bootPanel() {
    // v8.0: 必须包一层 —— 若直接把 run 当监听器,浏览器会把 click 事件对象传进第 1 参(keepNotice),
    //       事件对象恒为真 ⇒ 手动点"开始检查"也会保留旧提示(不再是"清残留"语义)
    initSettings(); // v10.0: 设置弹层(卡片开关, v10.13 起八卡)按真实卡序生成
    $("btnRun").addEventListener("click", function () { run(); });
    // 顶栏版本号: 点击打开 GitHub 仓库(CEP 里走系统默认浏览器, 普通浏览器退回新标签页)。
    //   ⚠ HTML 里的 <span class="ver">vX.YY</span> 保持原样(回归按它认版本号), 行为在这里挂。
    var verEl = document.querySelector ? document.querySelector(".ver") : null;
    if (verEl) {
      verEl.title = "下载 / 更新：\n1、点击绿色按钮「Code」\n2、点「Download ZIP」\n3、先退出 Illustrator，解压后双击「windows一键安装.bat」\n4、重启 Illustrator 生效\n(macOS 解压后运行 mac-install.command)";
      verEl.addEventListener("click", function () {
        var repoUrl = "https://github.com/xuegao10036-sudo/yinqianjiancha";
        try {
          if (window.cep && window.cep.util && typeof window.cep.util.openURLInDefaultBrowser === "function") {
            window.cep.util.openURLInDefaultBrowser(repoUrl);
            return;
          }
        } catch (eOpen) {}
        try { window.open(repoUrl, "_blank"); } catch (eOpen2) {}
      });
    }
    // v13.06: 刷新面板从顶栏移入设置左列底部 —— 口径不变: 带时间戳重载 index.html,
    //   读取磁盘上最新的脚本与样式。忙碌中不让点(重载会把正在跑的扫描/动作回调一起丢掉)。
    //   提示改走弹层标题右侧的 setTipShow(弹层遮罩会盖住底部 .notice)。
    //   ⚠ 加 _r 参数之前先把上一次的 _r 清掉, 免得多刷几次 URL 越拖越长。
    var rfBtn = $("setRefresh");
    if (rfBtn) rfBtn.addEventListener("click", function () {
      if (scanBusy) { setTipShow("正在检查中，请稍候再试。", false); return; }
      if (actionBusy) { setTipShow("上一个操作还在执行，请稍候再试。", false); return; }
      // v12.93: 旧正则在 URL 带别的查询串时会留下 "?&"(如 ?_r=1&a=2 → ?&a=2)。
      //   改用 URL/URLSearchParams 删旧 _r 再写新的(纯参数操作), 老引擎没有 URL 时退回正则。
      var rfUrl = "";
      try {
        var lu = new URL(location.href);
        lu.hash = "";
        lu.searchParams["delete"]("_r");
        lu.searchParams.set("_r", String(Date.now()));
        rfUrl = lu.href;
      } catch (eRU) {
        rfUrl = location.href.replace(/#.*$/, "").replace(/([?&])_r=\d+&?/g, "$1").replace(/[?&]$/, "");
        rfUrl += (rfUrl.indexOf("?") >= 0 ? "&" : "?") + "_r=" + Date.now();
      }
      location.replace(rfUrl);
    });
    var svBtn = $("btnSave");
    if (svBtn) svBtn.addEventListener("click", function () { openSaveDlg(); });
    // v13.11: 保存弹窗底部的确认 / 取消(点遮罩等同取消)
    var saveMask = $("saveMask");
    if (saveMask) saveMask.addEventListener("click", function (e) {
      if (e.target === saveMask) closeSaveDlg(false);
    });
    var saveCancel = $("saveCancel");
    if (saveCancel) saveCancel.addEventListener("click", function () { closeSaveDlg(false); });
    var saveOk = $("saveOk");
    if (saveOk) saveOk.addEventListener("click", function () {
      closeSaveDlg(true);
      onSavePdf();
    });
    // v11.33: **只有按按钮才扫描**。去掉两处自动扫描:
    //   ① 打开面板时的自动首扫 `if (inCEP()) run();` —— 面板一开就白付一次全量扫描;
    //   ② 获得焦点时的"切了文档就自动重扫"(v5.6 体验①) —— 连同 v10.28 防抖、v11.31 三处
    //      actionBusy 避让一起删掉(那三项的存在意义就是服务于这条自动扫描)。
    //   ⚠ 别再加回来: 几千条路径的稿上一次扫描 500ms+, 什么时候扫由用户按按钮决定。
  }
  var booted = false;
  function bootOnce() {
    if (booted) return;
    booted = true;
    bootPanel();
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootOnce);
  } else {
    bootOnce();   // 注入时 DOM 已就绪 —— 直接启动(上面那两行补的就是这种情况)
  }
})();
