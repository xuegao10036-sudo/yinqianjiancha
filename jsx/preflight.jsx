// ============================================================
// 印前检查宿主脚本
// 运行于 Illustrator ExtendScript 环境,由 CEP 面板调用
// 入口函数：runPreflight()  返回 JSON 字符串
//   · 缺失字体占位条目：AI 会把文档引用的缺失字体也放进 app.textFonts(只有名字可用,
//     family/style 为空), 建表时必须给这类条目打 ph 标记, 否则缺失字体会被"洗白"、
//     不报缺失(v5.13 真机确诊)。判定口径：不在表里 **或** 仅为占位条目, 都算缺失。
//   · 叠印：文字**没有** pageItem 级 fillOverprint/strokeOverprint(AI 28.0.0 真机实测),
//     只能读字符级 textRange.characterAttributes.overprintFill / overprintStroke。

// ExtendScript 无原生 JSON,且读取未声明的 JSON 标识符会直接报错,
// 因此使用独立命名的序列化函数,彻底绕开 JSON 标识符
function pfStringify(value) {
  // v12.93(性能): 原实现每个字符串跑 7 遍 .replace(\\ " \r \n \t C0 非ASCII 各一遍);
  //   合并成 1 遍正则 + 查表回调。转义口径与原 7 遍逐字等价:
  //   \\ " \r \n \t 走短转义, 其余 C0 控制字符与 \u0080~\uffff(中文/全角/代理码元) 一律 \uXXXX(4 位)。
  var ESC = { "\\": "\\\\", '"': '\\"', "\r": "\\r", "\n": "\\n", "\t": "\\t" };
  function esc(s) {
    return String(s).replace(/["\\\u0000-\u001f\u0080-\uffff]/g, function (c) {
      var m = ESC[c];
      if (m) return m;
      // ⚠ 必须补足 4 位十六进制：0x10~0x1F 直接拼 "\u000"+h 会得到 5 位(如 \u0001f), 仍非法。
      return "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4);
    });
  }
  function ser(v) {
    if (v === null || v === undefined) return "null";
    var t = typeof v;
    if (t === "number") {
      // NaN / Infinity 不是合法 JSON,转成 null 防止前端解析失败
      if (isNaN(v) || !isFinite(v)) return "null";
      return String(v);
    }
    if (t === "boolean") return String(v);
    if (t === "string") return '"' + esc(v) + '"';
    if (v instanceof Array) {
      var a = [];
      for (var i = 0; i < v.length; i++) a.push(ser(v[i]));
      return "[" + a.join(",") + "]";
    }
    var parts = [];
    for (var k in v) {
      // v8.6: 跳过内部去重键 _k(仅 jsx 侧"同值合并"用, 前端从不读它)。
      //   只跳这一个具名键 —— 别写成 k.charAt(0)==="_", n 是前端在用的计数字段。
      if (k === "_k") continue;
      if (v.hasOwnProperty(k)) parts.push('"' + esc(k) + '":' + ser(v[k]));
    }
    return "{" + parts.join(",") + "}";
  }
  return ser(value);
}

// JSX 构建号：随每次改动递增,并随每个返回值下发。
var PF_BUILD = "13.37";

// v10.46: 颜色收集的**轮内**复用缓存。
var __pfUsedCache = null;

// ============================================================
// v10.1: 阈值唯一真源 —— 全部阈值集中在这张表, 前端不再保存任何阈值数字
//   (面板只显示这里回传的生效值)。设置弹层的改动经 runPreflight 第 8 参传入,
//   由 pfThApply 覆盖下面的工作副本; 未传 / 坏值逐项回落本表。
var PF_TH_DEF = {
  bleed: 3,      // 实际出血不足此值(mm)判露白风险      <- 原 BLEED_MIN_MM
  tiny: 6,       // 字号低于此值(pt)判极小字号(红)       <- 原 TINY_PT
  // v10.2: 原 tinyBad(其中重度 <5pt)已按要求去掉 —— 字号只留这一条判定
  thin: 0.1,     // 描边宽低于此值(mm)判过细             <- 原 THIN_STROKE_MM
  light: 5,      // CMYK 某分量 0<值<此值 判色值极浅      <- 原 LIGHT_CH
  inkOk: 220,    // 油墨总量达此值算偏重(黄)             <- 原 INK_OK
  inkWarn: 300,  // 油墨总量超过此值算超标(红)           <- 原 INK_WARN
  // v12.14(选 C): 四色黑判断线提成可调项, 默认 330(原写死 320)。
  //   320 那条线只管「要不要报出来」, 330 这条管「能不能安全地一键转单黑」, 职责不同。
  //   ⚠ 与 inkOk 绑定一条不变量：rbSum 必须 > inkOk, 否则整张稿子都会被转单黑
  //     (见 pfThApply 末尾的回落)。
  rbSum: 330,    // C+M+Y+K 之和达此值判四色黑(可转单黑)
  reso: 300,     // 图片有效分辨率低于此值(ppi)判偏低    <- 原 RESO_MIN
  cap: 5,        // 面板默认显示的样本条数(名单采集上限见 PF_SAMPLE_MAX)
  scan: 5000,    // 每类对象最多扫描数量(防大卡死)       <- 原 MAX_SCAN
  // v10.39: 隐藏文字统计的帧数上限提成真源 —— 前端那句"仅统计前 N 个"改读
  //   hiddenText.cap(本值), 不再两侧各写一个 500。
  htCap: 500     // 隐藏文字统计帧数上限(诊断性质, 大文档不再往下数, 挂 truncated)
};

var PT2MM = 0.3527777778;     // 1 pt = 0.3528 mm
// v11.87: mm -> pt 的反向换算(卡⑨ 专色描边要把用户填的 mm 换成 strokeWidth 的 pt)。
//   与 PT2MM 互为倒数, 但**不要**写成 1/PT2MM —— 那样算出来是 2.834645669291339,
//   与这里的字面量差 1e-13, 单测里 near() 过得去、真机不会有差别, 但两处常量各写一份
//   迟早会有人把其中一处改掉。直接给字面量, 与 zhiban 移植源(PF_MM2PT)逐字一致。
var MMPT = 2.8346456693;      // 1 mm = 2.8346 pt
// v11.39: 父链 / 树递归的深度上限收成一处。
//   ⚠ 别往下调 —— 64 是 v11.33 为深层组刻意放的; 也别往上加, 再深就是损坏文档了。
//   ⚠ 三处 `depth > 8` 不并入：那是"符号内再套符号"的层级上限, 语义不同, 有意保持小值。
var PF_MAX_DEPTH = 64;

// ============================================================
// v11.90: 第⑩卡「对照」—— 处理前栅格对照层
//   2026-11-19 定稿的流程(与自动制版 zhidongzhiban 的 Step0 同源, 但有**三处**参数不同):
//     复制当前画板上的可见对象 → 栅格化 300ppi → 新建图层 → 图层置**最顶层**
//     → **透明底** → 位置不变 → 原稿不动 → 透明度可调(默认 50%, 改动**下次重建**才生效)
//   ⚠ 别照抄自动制版那版, 三处差异是刻意的:
//     ① zOrder: SENDTOBACK -> BRINGTOFRONT —— 要"能叠在上面直接比";
//     ② transparency: false(白底) -> **true(透明底)** —— 顶层半透明若带白底, 等于给整版
//        先蒙一层 50% 白雾, 纸白与图形全被冲淡, 对照时颜色判断失真;
//     ③ clipBounds: 全内容并集 -> **当前画板**(四周外扩 PF_SNAP_PAD_MM) —— 多画板文档
//        不再把别的画板一起栅进来。
//   ⚠ 图层名与自动制版**同名**: 两个面板因此认得同一层, 不会在同一个文件里各建一张满版栅格。
//   ⚠⚠ 这一层必须被**所有**检查与动作排除(pfIsAuxLayer): 它是一张满版栅格 —— 一旦被扫到,
//     卡④ 会多算一张"嵌入位图"、卡① 会读它的边界(空画板凭空有出血)、卡⑥/⑧ 会把它的
//     fillColor 收进"在用色"(未使用色板判定直接错)。
//   ⚠ 刻意不做「删除对照层」按钮：删一个"请勿编辑"的层在 AI 图层面板里两秒的事, 而面板上
//     多一颗删除键就多一条"手滑点错"的路径。
var PF_SNAP_NAME = "对照-处理前(请勿编辑)";
// v11.105: 对照差分的红框画在这个图层里 —— 独立一层, 可整体删除/重画, 不碰对照图本身。
//   名字带"(可删)"是给用户看的：这是标记层, 删了不影响任何东西。
var PF_DIFF_LAYER = "对照-差异(可删)";
// 当前画板四周外扩(mm): 覆盖标签 3mm / 礼盒 5mm 的常规出血 —— 只按画板矩形裁会把出血区
//   一起裁掉, 对照时就看不出血位对不对。取得比常见出血大一档, 宁可多带 2mm 空白。
var PF_SNAP_PAD_MM = 5;
var PF_SNAP_RESO = 300;
// v11.111: 对照图栅格化的**像素上限**。超过就等比降 ppi(见 pfSnapBuild)。
//   1000 万像素 ≈ A4 在 320ppi / 300×500mm 在 220ppi —— 再大就只是白白拖慢。
var PF_SNAP_MAX_PX = 10000000;
var PF_SNAP_OP_DEF = 50;
var PF_SNAP_OP_MIN = 5;      // 0 等于隐形但仍在文档里参与计算, 不给
var PF_SNAP_OP_MAX = 95;     // 100 会把稿子完全盖掉, 对照就失效了
var PF_SNAP_RT_NAME = "处理前栅格对照";
var PF_SNAP_TAG = "prepress:before-raster:v2";   // 与自动制版同 tag, 便于跨面板识别同一层
// v13.02: 重建时新层先用的临时名 —— 新层建好并核验通过后才删旧层、改名成 PF_SNAP_NAME
var PF_SNAP_TMP_NAME = "对照-处理前(临时)";

// 是否为"辅助层"(对照层 / 差异红框层 —— 面板自己产生、一律不参与检查与动作的图层),
//   全站唯一的排除判定入口。
//   v13.02: 除对照层(PF_SNAP_NAME)外, 把差异红框层(PF_DIFF_LAYER)也纳入 —— 那一层里是面板
//     画的品红 1.5pt 描边矩形, 不是生产图元。不排除的话：主扫描会把它收进油墨样本/在用色,
//     「建立/重建处理前对照」更会把它一起栅格进去(基准图被烙上旧红框 ⇒ 之后每次比对都在
//     旧红框位置报"变化")。
//   ⚠ 只找"对照层本身"的地方(如 pfSnapFind)请用 pfIsSnapLayer —— 别用本函数, 那会把红框层
//     当成对照层。
//   所有图层级遍历(walkLayer / 收色 / 清理 / 专色 / 解锁 / 删隐藏 / 快照收集)都必须先过这一关。
//   读取失败按 false(不是辅助层)处理：宁可多扫一遍, 也不要因为读不到名字就把用户真实图层
//   跳过 —— 漏扫等于凭空造数据, 比多扫危险得多。
function pfIsAuxLayer(ly) {
  if (!ly) return false;
  try { var nm = ly.name; return nm === PF_SNAP_NAME || nm === PF_DIFF_LAYER; } catch (e) { return false; }
}
// 是否就是「对照-处理前」层本身(v13.02 从 pfIsAuxLayer 拆出：pfSnapFind 只认这一种)
function pfIsSnapLayer(ly) {
  if (!ly) return false;
  try { return ly.name === PF_SNAP_NAME; } catch (e) { return false; }
}

// 工作副本 —— 每次 runPreflight 开头由 pfThApply 按传入值覆盖, 判定一律读这几个
//   ⚠ 别把它并回 cap: capHint 与前端多处截断都读 cap, 一起放大会把卡片撑长。
var PF_SAMPLE_MAX = 200;
var MAX_SCAN = PF_TH_DEF.scan;
var BLEED_MIN_MM = PF_TH_DEF.bleed;
var TINY_PT = PF_TH_DEF.tiny;
var THIN_STROKE_MM = PF_TH_DEF.thin;
var LIGHT_CH = PF_TH_DEF.light;
var SAMPLE_CAP = PF_SAMPLE_MAX;
var INK_OK = PF_TH_DEF.inkOk;
var INK_WARN = PF_TH_DEF.inkWarn;
var RESO_MIN = PF_TH_DEF.reso;
// v11.47: 分辨率判定加 **0.5% 容差**（300 → 298.5 即达标）—— 阈值比较一律走 pfResoLow()。
//   缘起：v11.46 查清"300 也被选中"是显示取整骗人(299.75 被 Math.round 成 300),
//   当时没加容差(v8.1 定过"299.x 必须照实报")。2026-10-27 明确拍板:
//   "299.x 也该算达标" ⇒ 加容差, 并同步改 v8.1 / v10.8 两条旧断言。
//   ⚠ 比较式只留一份：检查端(resoCheck)与定位端(卡⑤)都调 pfResoLow() ——
var RESO_TOL_PCT = 0.005;

// 阈值表浅拷贝(全是数字, 逐个列出而不是 for-in —— 免得把原型链上的东西带出去)
function pfThCopy(t) {
  return { bleed: t.bleed, tiny: t.tiny, thin: t.thin, light: t.light,
           inkOk: t.inkOk, inkWarn: t.inkWarn, rbSum: t.rbSum, reso: t.reso,
           cap: t.cap, scan: t.scan, htCap: t.htCap };
}
// 面板首次打开设置时向 jsx 要默认值 —— 只回默认值, 不碰文档、不扫描
function pfThDefaults() {
  var res = { ok: true, th: pfThCopy(PF_TH_DEF) };
  return pfReturn(res);
}
// v10.2: 面板传 "bleed|reso|thin|tiny|inkOk|inkWarn"(竖线分隔; v10.1 是 7 项、多一个 tinyBad)。
//   ⚠ **字段数对不上就整串不认**(新旧版本错配 / 面板从没存过设置) —— 宁可"设置没生效",
//     也不要按错位的线序去读：那会把 inkOk 当 tiny 用, 拿错数字判定而且毫无提示。
// v11.5: 末尾追加 "light"(色版极浅阈值) —— 原先它只能在 PF_TH_DEF 里改, 面板设置不到。
//   位置必须与 main.js 的 TH_KEYS 一致(light 在末位), 否则当场错位。
//   ⚠ **旧线序必须留着**: CEP 缓存里可能还是上一版 main.js, 它发的是 "v2|…" 七项;
//     若只认 v3, 用户存过的阈值会整列**静默**回落默认。PF_TH_KEYS_V2 就是那份七项线序。
var PF_TH_KEYS = ["bleed", "reso", "thin", "tiny", "inkOk", "inkWarn", "light", "rbSum"];
var PF_TH_KEYS_V2 = ["bleed", "reso", "thin", "tiny", "inkOk", "inkWarn", "light"];

function pfThApply(s) {
  var t = pfThCopy(PF_TH_DEF);
  // v10.33: 去掉 `var keys = PF_TH_KEYS;` 别名 —— 常量不会改, 直接用更直白。
  var parts = String(s === undefined || s === null ? "" : s).split("|");
  var i, v;
  // v11.5: 新线序带 "v2" 前缀(与 main.js thWire 同源) —— 加了字段后字段数不再能区分新旧
  //   (新 7 项 / v10.1 旧 7 项都是 7)。无前缀的旧面板(6 项)按旧口径读不进, 逐项回落默认。
  // v12.14: 三套线序并存 —— v3(8 项) / v2(7 项) / 无前缀(6 或 7 项, 按 v2 读)。
  var off = 0, ks = PF_TH_KEYS_V2, hit = false, n = 0;
  if (parts[0] === "v3") {
    off = 1; ks = PF_TH_KEYS; n = parts.length - off; hit = (n === PF_TH_KEYS.length);
  } else if (parts[0] === "v2") {
    off = 1; ks = PF_TH_KEYS_V2; n = parts.length - off; hit = (n === PF_TH_KEYS_V2.length);
  } else {
    ks = PF_TH_KEYS_V2; n = parts.length;
    hit = (n === PF_TH_KEYS_V2.length || n === PF_TH_KEYS_V2.length - 1);
  }
  // v10.9: 字段校验收进 if —— 工作副本赋值无条件执行, 字段数不符时 t 即全默认。
  // v11.5: 额外放行"无前缀 6 项"(旧面板线序) —— 万一 CEP 缓存里还是旧 main.js,
  //   阈值照旧生效(light 回落默认), 而不是整列静默回默认。多余项读到 undefined ⇒ NaN ⇒ 跳过。
  if (hit) {
    for (i = 0; i < ks.length; i++) {
      v = parseFloat(parts[i + off]);
      if (!isNaN(v) && isFinite(v) && v > 0) t[ks[i]] = v;
    }
    // v10.33: 不变量 inkOk < inkWarn
    if (t.inkWarn <= t.inkOk) t.inkWarn = Math.max(t.inkOk + 1, PF_TH_DEF.inkWarn);
    // v12.14: 四色黑判断线必须高于"偏重线", 否则整张稿子都会被判四色黑、一键转成单黑。
    //   坏值**回落默认**(与其它项"填 0 = 用默认"同一口径), 不静默蹭到 inkOk+1 ——
    //   蹭出来的数字用户没见过, 面板回填时会显得莫名其妙。
    if (!(t.rbSum > t.inkOk)) t.rbSum = PF_TH_DEF.rbSum;
  }
  BLEED_MIN_MM = t.bleed; RESO_MIN = t.reso; THIN_STROKE_MM = t.thin;
  TINY_PT = t.tiny;
  INK_OK = t.inkOk; INK_WARN = t.inkWarn; LIGHT_CH = t.light;
  PF_RB_SUM = t.rbSum;      // v12.14: 判断线随设置走(原先写死 320)
  return t;
}

function pfRound(v) { return Math.round(v * 10) / 10; }

// ---- 计算四色油墨总量 C+M+Y+K; 返回 {total, type, desc} ----
//     total<0 表示非 CMYK 类(无法按四色相加判断)
function pfInkSum(c) {
  if (!c) return null;
  var tn = "";
  try { tn = c.typename; } catch (e) { return null; }

  if (tn === "CMYKColor") {
    var cy = Math.round(c.cyan), mg = Math.round(c.magenta),
        yl = Math.round(c.yellow), bk = Math.round(c.black);
    // v8.0: 分档用**原值**求和 —— 逐分量取整再相加会在 220/300 阈值附近偏 ±2(最多四个 0.5),
    //       把临界对象分错级(如 219.6+0.0+0.0+0.0 取整成 220 被误判"偏重")。
    //       desc 仍用取整后的分量(显示口径不变),前端显示 "= 总量" 时再统一四舍五入。
    var total = c.cyan + c.magenta + c.yellow + c.black;
    return { total: total, type: "cmyk", desc: "C" + cy + " M" + mg + " Y" + yl + " K" + bk };
  }
  if (tn === "GrayColor") {
    var g = Math.round(c.gray);
    return { total: c.gray, type: "cmyk", desc: "K" + g };   // v8.0: 同上,用原值分档
  }
  if (tn === "RGBColor") {
    var r = Math.round(c.red), gg = Math.round(c.green), b = Math.round(c.blue);
    return { total: -1, type: "rgb", desc: "RGB(" + r + "," + gg + "," + b + ")" };
  }
  if (tn === "SpotColor") {
    var sn = "";
    try { sn = c.spot.name; } catch (e2) {}
    return { total: -1, type: "spot", desc: "专色 " + sn };
  }
  // v8.8: 渐变 / 图案没有单一油墨总量可判 ⇒ 归入"未判断"(前端单列)，
  //   旧实现直接 return null 被静默丢弃，汇总行的分类计数与对象总数对不上。
  //   NoColor(无填充 / 无描边)本就不产生油墨，仍返 null 不计数。
  if (tn === "GradientColor") return { total: -1, type: "other", desc: "渐变" };
  if (tn === "PatternColor") return { total: -1, type: "other", desc: "图案" };
  return null;
}

// v8.5: 一次读齐 CMYK 四分量,同时产出"油墨总量"与"极浅通道"判定。
//   ⚠ 读分量可能抛异常(混合色),由调用方 try/catch 兜住 —— 与 pfInkSum 行为一致。
function pfInkLightBoth(c) {
  if (!c) return null;
  var tn = "";
  try { tn = c.typename; } catch (e) { return null; }
  if (tn !== "CMYKColor") return pfInkSum(c);
  var vc = c.cyan, vm = c.magenta, vy = c.yellow, vk = c.black;   // 各读 1 次
  var cy = Math.round(vc), mg = Math.round(vm), yl = Math.round(vy), bk = Math.round(vk);
  var desc = "C" + cy + " M" + mg + " Y" + yl + " K" + bk;
  // v6.1 口径：四舍五入后 0<值<5 视为极浅(恰为 0 不算); Gray 不判
  var light = ((cy > 0 && cy < LIGHT_CH) || (mg > 0 && mg < LIGHT_CH) ||
               (yl > 0 && yl < LIGHT_CH) || (bk > 0 && bk < LIGHT_CH)) ? desc : null;
  return { total: vc + vm + vy + vk, type: "cmyk", desc: desc, light: light };  // v8.0: 分档用原值
}

function pfSnippet(tf) {
  try {
    var s = tf.contents;
    s = s.replace(/[\r\n\t]+/g, " ");
    if (s.length > 12) s = s.substring(0, 12) + "...";
    return '"' + s + '"';
  } catch (e) { return "(文本)"; }
}

// v12.29(选 B): 文本溢出检测重新加回, 判据换成"字符数对账" —— 去掉空白后比长度。
//   v11.60~v11.73 那三轮(overflows 属性 / 段数近似 / 去回车对账)失败在管道不在算不出:
//   当时的探针标定是有效的(装得下 16==16、溢出 216<286), 但面板零命中时整块不渲染 ⇒ 看不见。
//   ⚠ 只判区域文字：点文字框会跟着文字长, 不存在溢出。
//   ⚠ 返回值三态(对象/对象/null), null = 读不出, 绝不能静默折成"没溢出"。
// v12.31(真机探针): **不要再拿 nextFrame 排除"串接中间帧"** —— AI 28 实测单文本帧的文档里
//   nextFrame 也返回一个 TextFrame(而 doc.textFrames.length 只有 1), v11.71 就是据此把正常帧
//   全排除掉的。而且这个防护本来就没必要：中间帧的 contents 只含本帧的字、排得下 ⇒ 差额恒 0,
//   天然不误报; 真正放不下的字只会出现在串接末帧, 那一帧的差额就是溢出的字数。
//   ⚠ 别再加"末行基线越界"做兜底：真机 Line.baseline 读到的是 undefined, 这条路根本不通。
function pfStripWs(s) {
  return String(s).replace(/[\s\r\n\x03]/g, "");
}
function pfOversetInfo(tf) {
  try {
    if (tf.kind !== TextType.AREATEXT) return { over: false, diff: 0 };
    var all = pfStripWs(tf.contents);
    var nAll = all.length;
    // v12.63(性能): 空文本框直接收工 —— 省掉 tf.lines 与整个循环。包装稿里空框很常见。
    //   结果与改前逐字一致：原来 all 为空时, 无论有没有行, 差额都是 <= 0 ⇒ {over:false,diff:0}。
    if (nAll === 0) return { over: false, diff: 0 };
    var lns = tf.lines;
    var ln = lns.length;
    // 有字却零行：没有行对象可对账。按最严重情况算溢出 —— 报"干净"才是假阴性。
    if (ln === 0) return { over: true, diff: nAll };
    // v12.63(性能): 不再"先拼成长串、再对长串跑一遍正则"。
    //   pfStripWs 是**逐字符删除**(删的是字符集里的单个字符, 不可能跨行), 所以
    //   「拼完再删」≡「逐行删完再把长度加起来」—— 直接累加即可, 差额同一个数。
    //   原写法在 ES3 里 `vis += ...` 是 O(总长²) 的字符串拷贝(字符串不可变), 之后还要
    //   对拼好的整段再扫一遍正则; 包装稿的成分表/标签帧动辄几十行。
    var visLen = 0;
    for (var i = 0; i < ln; i++) visLen += pfStripWs(lns[i].contents).length;
    var d = nAll - visLen;
    return { over: d > 0, diff: d > 0 ? d : 0 };
  } catch (e) { return null; }
}
function pfObjName(it) {
  // v12.63(性能): name 只跨桥读一次 —— 原写法 `it.name && it.name !== ""` 加拼接里再现,
  //   同一个属性在一个表达式里读了 3 次; 5000 配额下每条路径的 3 读里有 2 读是白读。
  //   语义等价：空串/nil 都是 falsy, `if (n)` 与原 `n && n !== ""` 判的是同一件事。
  try { var n = it.name; if (n) return '"' + n + '"'; } catch (e) {}
  return "";
}

// v8.5: 原 pfLightChannel(单独跑一遍极浅判定)已并入上面的 pfInkLightBoth,
//   所有调用点统一改为"一次读出 ink+light",不再回读四分量。

// v8.3: 叠印读取——一律包 try/catch,读不到属性 / 属性不存在 / 抛异常 全部当 false。
//   不写成 obj[prop] 泛读是因为 Adobe 宿主对象对中括号取值偶有怪癖,显式写更稳。
//   图形侧(pageItem 级)与文字侧(字符级)各两个,共四个。
function pfOvpFill(obj) {
  try { return (obj.fillOverprint === true); } catch (e) { return false; }
}
function pfOvpStroke(obj) {
  try { return (obj.strokeOverprint === true); } catch (e) { return false; }
}
function pfCharOvpFill(ca) {
  try { return (ca.overprintFill === true); } catch (e) { return false; }
}
function pfCharOvpStroke(ca) {
  try { return (ca.overprintStroke === true); } catch (e) { return false; }
}
// v8.3: 叠印样本的色值说明——复用 pfInkSum 的 desc(CMYK 四色 / K 灰 / RGB / 专色),
//   拿不到就退化成 typename(如 PatternColor),再不行给 "(无)"。
function pfOvpInfo(c) {
  var o = null;
  try { o = pfInkSum(c); } catch (e) {}
  var desc = (o && o.desc) ? o.desc : "(无)";
  if (!o) { try { if (c && c.typename) desc = String(c.typename); } catch (e2) {} }
  var white = !!(o && ((o.type === "cmyk" && o.total === 0) ||
                       (o.type === "rgb" && o.desc === "RGB(255,255,255)")));
  // v10.43: 把 pfInkSum 的完整结果挂在 _o 上 —— pfOvpAdd 紧接着算四分类时
  //   可直接复用, 同一颜色不必再跑一遍 pfInkSum。⚠ _o 仅内部传递用：本函数的消费方
  //   (pfOvpAdd)只取 desc/white 标量, _o 不会随 res 回传前端。
  return { desc: desc, white: white, _o: o };
}
// v10.11: 删除 pfOvpDesc —— "兼容旧调用(只要色值说明)"的一行包装, 全工程零引用
// (pfOvpInfo 统一后旧调用点早已改完), 属遗留死代码; 已 grep 源码+测试确认为 0 引用。

// v10.14: 叠印四分类 —— 单黑 / 纯白 / 彩色 / 专色, 供卡⑦分级版展示与规则动作筛选。
//   · "white"  纯白：CMYK/Gray 四色**原值之和 < 1**(极小非零也按白处理), 或 RGB(255,255,255)
//   · "k100"   单黑：CMYK 且 C/M/Y 原值均 < 1、K 原值 >= 100(Gray K100 亦算)
//   · "spot"   专色：专色 / 渐变 / 图案等非 CMYK 可判类
//   · "color"  彩色：其余 CMYK(RGB 归此类)
//   ⚠ 判定顺序：white 优先于 k100 —— K0 的白不可能同时是 K100, 天然互斥, 顺序只为稳妥。
//   ⚠ 全部分类一律**读原值**, 不拿取整后的显示串反推(用 desc 判 K100, K99.6 显示成
//     K100 会误判为单黑, 方向反了)。
//   ⚠ white 两口径并存不变：info.white 是 ===0(pfOvpInfo 原口径, 白叠印计数用),
//     pfOvpClass 内的是 <1(四分类口径) —— 复用 pfInkSum 结果不影响任何一侧的判定。
function pfOvpClass(c) { return pfOvpClass2(c, null); }
function pfOvpClass2(c, info) {
  var o = null;
  try { o = (info && info._o) ? info._o : pfInkSum(c); } catch (e) {}
  // v12.29(2026-12-02): 全局印刷色(SpotColor 壳 + colorType===PROCESS)**先**按实际
  //   四通道归类, 不能落进下面的 spot 桶 —— 那颗全局 black(C0M0Y0K100) 是单黑, 不是专色。
  //   pfInkSum 只认 typename ⇒ 它一律报 type:"spot", 而下面的 spot 分支是提前 return,
  //   单黑判定(:if(pfIsK100Raw))永远走不到 —— 这就是"分级版显示成专色"的直接原因。
  //   ⚠ 只对 spot 生效：真专色 pfCMYKView 返 null(走原路径, 一个都不会被转掉),
  //     渐变/图案 pfEffCMYK 也返 null, RGB 不受影响。
  if (o && o.type === "spot") {
    var v = null;
    try { v = pfCMYKView(c); } catch (eCv) {}
    if (v) {
      var vs = 0;
      try { vs = v.cyan + v.magenta + v.yellow + v.black; } catch (eVs) { vs = 0; }
      var vd = pfCMYKDesc(v);
      if (vs < 1) return { cls: "white", desc: vd, white: true };
      if (pfIsK100Raw(c)) return { cls: "k100", desc: vd, white: false };
      return { cls: "color", desc: vd, white: false };
    }
  }
  if (!o) {
    // pfInkSum 返 null: 无填充/描边(NoColor)或读不出 —— 归专色类兜底(不误判为白/黑)
    return { cls: "spot", desc: pfOvpInfoDesc(c), white: false };
  }
  var desc = o.desc;
  if (o.type === "rgb") {
    if (o.desc === "RGB(255,255,255)") return { cls: "white", desc: desc, white: true };
    return { cls: "color", desc: desc, white: false };
  }
  if (o.type === "spot" || o.type === "other") return { cls: "spot", desc: desc, white: false };
  // cmyk(含 Gray 归一：total=K 原值)。四色原值之和 < 1 ⇒ 纯白(极小非零也算白)
  if (o.total < 1) return { cls: "white", desc: desc, white: true };
  // 单黑判定：读原值 —— C/M/Y 均 < 1 且 K >= 100
  if (pfIsK100Raw(c)) return { cls: "k100", desc: desc, white: false };
  return { cls: "color", desc: desc, white: false };
}
// v10.14: 单黑原值判定 —— 直接读颜色对象原值, 不解析显示串。
//   CMYK: C/M/Y 均 < 1 且 K >= 100; Gray: gray >= 100。
// v12.29(2026-12-02): 改走「实际四通道视图」pfCMYKView(见下方 pfEffCMYK 之后) ——
//   全局印刷色(色板勾了「全局色」的 black, DOM 里是 SpotColor 壳 + colorType===PROCESS)
//   也要算单黑。旧实现 `if (tn !== "CMYKColor") return false` 把它直接否掉, 于是:
//     ① 分级版把它归进「专色」桶(数字错位);
//     ② 「单黑加叠印」pfColorMatchMode(c,"k100") 一个都不命中;
//     ③ k100Todo 数不出来 —— 而四色黑那条路(pfEffCMYK)是认它的, 两套口径不一致。
//   ⚠ 判定条件一字未改(C/M/Y < 1 且 K >= 100), 只是"读哪四通道"换了来源 ⇒
//     纯黑但不是 K100(如 80% 黑)仍不算单黑, 半调黑不会被拉进来加叠印。
//   ⚠ 真专色(colorType===SPOT) pfEffCMYK 返 null ⇒ 仍然不是单黑, 一个都不会被误加。
function pfIsK100Raw(c) {
  try {
    var v = pfCMYKView(c);
    if (!v) return false;
    return (v.cyan < 1 && v.magenta < 1 && v.yellow < 1 && v.black >= 100);
  } catch (e) { return false; }
}
function pfOvpInfoDesc(c) {
  try { var o = pfInkSum(c); if (o && o.desc) return o.desc; } catch (e) {}
  try { if (c && c.typename) return String(c.typename); } catch (e2) {}
  return "(无)";
}

// ============================================================
// v11.91: 四色黑判定
//   规则来源：自动制版 CONFIG.richBlackThreshold(甲方 2026-08-21 定"四通道均 >=80%")。
//   现行口径(v12.12, 2026-11-25): **只看四通道之和 ≥ 320**, 逐通道的 80% 下限已取消。
//   ⚠ 三处必须与自动制版 Step4 同口径, 否则同一份稿两个面板给出不同结论:
//     ① **全局 Process 色**在 DOM 里是 SpotColor 壳(spot.colorType === ColorModel.PROCESS),
//        要按 tint 折算成实际 CMYK 才能判; 真专色(ColorModel.SPOT)一律不参与
//        —— 绝不把专色当"四色黑"转掉(那是印刷事故, 不是修正)。
//   ⚠ 历史：v11.95~v11.116 是严格大于(80/80/80/80 不转); v11.117 改回含等号并加了"每通道"闸;
//   🔴 本值现在是**可调的**: 真源在 PF_TH_DEF.rbSum, 由 pfThApply 覆盖(设置里那一行
//     「四色黑合计达」)。真正参与判定的始终是这个变量, 不要在多处另写 330。
var PF_RB_SUM = 330;

// 取"实际印刷 CMYK": CMYKColor 原样返回; 全局 Process 色按 底色 × tint 折算; 其余 null
function pfEffCMYK(c) {
  if (!c) return null;
  var tn = "";
  try { tn = c.typename; } catch (e) { return null; }
  if (tn === "CMYKColor") return c;
  if (tn !== "SpotColor") return null;
  try {
    if (!c.spot || c.spot.colorType !== ColorModel.PROCESS) return null;
    var base = c.spot.color;
    if (!base || base.typename !== "CMYKColor") return null;
    var f = (c.tint === undefined ? 100 : c.tint) / 100;
    return { cyan: base.cyan * f, magenta: base.magenta * f, yellow: base.yellow * f, black: base.black * f };
  } catch (e2) { return null; }
}

// ============================================================
// v12.29(2026-12-02): 「实际四通道」统一视图
//   同一个单黑在 DOM 里有两种载体, 起因是**全局色**:
//     · CMYK 0/0/0/100 ......................... CMYKColor
//     · 全局 black(色板选项里「印刷色」+ 勾了「全局色」)
//       → SpotColor 壳, spot.colorType === ColorModel.PROCESS, tint === 100
//     颜色面板上显示「T 浓淡滑块 + 色板名」的就是后者(色彩面板不显示 CMYK 四滑块)。
//   pfRichBlackChk 早就通过 pfEffCMYK 认这种壳, 但 pfIsK100Raw / pfFillKind 各写了一套
//   typename 分支, 只认 CMYKColor ⇒ 相互矛盾(四色黑处理得了、单黑认不出来)。
//   ⇒ 凡"要算四通道"的判定统一走这里, 别再各写一份分支。
//   返回 {cyan,magenta,yellow,black}(可能带小数; 全局色已按 tint 折算) 或 null。
//   ⚠ 返回的可能是**颜色对象本身**(CMYKColor 原样返回, 零拷贝、零行为变化)。
function pfCMYKView(c) {
  if (!c) return null;
  var tn = "";
  try { tn = c.typename; } catch (e0) { return null; }
  if (tn === "CMYKColor") return c;
  if (tn === "GrayColor") {
    var g = 0;
    try { g = c.gray; } catch (e1) { return null; }
    return { cyan: 0, magenta: 0, yellow: 0, black: g };
  }
  return pfEffCMYK(c);   // SpotColor: 全局印刷色按 tint 折算; 真专色 / 套版色 / 纸色 → null
}
// 显示串。⚠ 只在"全局色换归类"那一处用 —— CMYK/Gray 仍沿用 pfInkSum 的原 desc,
//   否则灰度对象的显示会从「K100」变成「C0 M0 Y0 K100」, 属无谓的界面漂移。
function pfCMYKDesc(v) {
  if (!v) return "(无)";
  return "C" + Math.round(v.cyan) + " M" + Math.round(v.magenta) +
         " Y" + Math.round(v.yellow) + " K" + Math.round(v.black);
}

// ============================================================
// v12.61(性能：同一个颜色只跨桥读一次)
//   主遍历里一个颜色对象会被反复分解：油墨总量(pfInkLightBoth)、四色黑(pfRichBlackChk)、
//   单黑(pfIsK100Raw)、叠印说明(pfOvpInfo)+四分类(pfOvpClass2) —— 每个都要跨桥读一遍
//   typename + 四个分量。一条"填充+描边都有"的路径因此要付 4~5 遍 × 2 个颜色。
//   做法：先把颜色**一次性读成普通 JS 对象**(属性名与 AI 颜色对象逐字一致), 之后所有
//   既有判定函数原样跑在它上面 —— 读普通对象不跨桥, 判定逻辑一行都不用改。
//   ⚠ 任何一处读不到(混合色 / 损坏文档 / 属性缺失)就**原样返回 live 对象** ⇒ 行为与今天
//     逐字一致(调用方照旧 try/catch 兜成 null / false)。快照只在"读得全"时才生效。
//   ⚠ 只用于**只读**扫描路径。写颜色的动作(转单黑 / 改描边色)一律继续拿 live 对象 ——
//     往快照上写只会写到普通对象上, 对文档无效。
//   ⚠ 渐变不收色标：主遍历用不到, 收它反而白读几十个 stop(需要色标的只有色板那趟,
//     它本来就走 live 对象)。
// ============================================================
function pfColorSnap(c) {
  if (!c) return c;
  var tn = "";
  try { tn = c.typename; } catch (e0) { return c; }
  var s = { typename: tn };
  try {
    if (tn === "CMYKColor") {
      s.cyan = c.cyan; s.magenta = c.magenta; s.yellow = c.yellow; s.black = c.black;
    } else if (tn === "GrayColor") {
      s.gray = c.gray;
    } else if (tn === "RGBColor") {
      s.red = c.red; s.green = c.green; s.blue = c.blue;
    } else if (tn === "SpotColor") {
      var sp = c.spot;
      if (sp) {
        var base = null, sBase = null;
        try { base = sp.color; } catch (e1b) { return c; }
        if (base) {
          var btn = "";
          try { btn = base.typename; } catch (e1c) { return c; }
          sBase = { typename: btn };
          if (btn === "CMYKColor") {
            sBase.cyan = base.cyan; sBase.magenta = base.magenta;
            sBase.yellow = base.yellow; sBase.black = base.black;
          } else if (btn === "GrayColor") { sBase.gray = base.gray; }
          else if (btn === "RGBColor") { sBase.red = base.red; sBase.green = base.green; sBase.blue = base.blue; }
        }
        // colorType 是枚举值, 原样搬(判定侧比的是 ColorModel.PROCESS)
        s.spot = { name: sp.name, colorType: sp.colorType, color: sBase };
      } else {
        s.spot = null;
      }
      s.tint = c.tint;
    } else if (tn === "PatternColor") {
      var pt = c.pattern;
      s.pattern = pt ? { name: pt.name } : null;
    } else if (tn === "GradientColor") {
      var gr = c.gradient;
      s.gradient = gr ? { name: gr.name } : null;
    }
    // 其它(NoColor / 未知类型): 只有 typename 就够 —— 判定函数都只按 typename 归类
  } catch (eAny) { return c; }
  return s;
}

// 判四色黑：命中 true, 否则 false。
//   ⚠ 副作用(已知并接受): K 很浅的组合(如 C100/M100/Y100/K20)也会被转成 C0M0Y0K100,
//     视觉上由"四色叠出的深灰黑"变成"纯黑" —— 这正是四色黑转单黑要解决的问题。
function pfRichBlackChk(c) {
  var cm = pfEffCMYK(c);
  if (!cm) return false;
  var cy, mg, yl, bk;
  try {
    cy = Math.round(cm.cyan * 100) / 100;
    mg = Math.round(cm.magenta * 100) / 100;
    yl = Math.round(cm.yellow * 100) / 100;
    bk = Math.round(cm.black * 100) / 100;
  } catch (e) { return false; }
  return (cy + mg + yl + bk) >= PF_RB_SUM;
}

// v10.32: 采样池内部去重键字段名 —— 提成模块级常量。
//   原先每个写入点都各写一遍 "_k" 字符串字面量(易拼错且 grep 时噪声大);
//   这里只作纯字面量替换, 行为零变化。
var PF_SAMPLE_KEY = "_k";

// v7.8: 采样池——同一个"值"只占 1 条,条数上限 cap;同值再出现时只累加它的 n。
function pfSampleAdd(list, rec, key, cap) {
  for (var i = 0; i < list.length; i++) {
    if (list[i][PF_SAMPLE_KEY] === key) { list[i].n++; return; }
  }
  if (list.length < cap) { rec[PF_SAMPLE_KEY] = key; rec.n = 1; list.push(rec); }
}

// v7.9: 采样池"只留最值前 cap 个"—— dir<0 留最大(油墨总量,从高到低),dir>0 留最小(图片 ppi,从低到高)。
//   ⚠ 每类各自取 top-5(文字/图形是两个独立的 stat),前端会把两者合并后再全局排一次。
function pfSampleAddTop(list, rec, key, cap, field, dir) {
  var i, j;
  for (i = 0; i < list.length; i++) {
    if (list[i][PF_SAMPLE_KEY] === key) { list[i].n++; return; }
  }
  if (list.length >= cap) {
    var last = list[list.length - 1];
    if (dir < 0 ? rec[field] <= last[field] : rec[field] >= last[field]) return;
    list.pop();
  }
  rec[PF_SAMPLE_KEY] = key; rec.n = 1;
  for (j = 0; j < list.length; j++) {
    if (dir < 0 ? rec[field] > list[j][field] : rec[field] < list[j][field]) break;
  }
  list.splice(j, 0, rec);
}

// 统一返回出口：纯 ASCII 的 JSON(v12.57)
//   pfStringify 已把非 ASCII 全部转成 \uXXXX ⇒ 返回值里不含任何非 ASCII 字节,
//   传输层(CEP evalScript)无从破坏 —— 与当年上 Base64 的目的相同, 但少了两次编解码。
//   ⚠ 前端 parseResult 本来就三路兼容(URL 编码 / Base64 / 裸 JSON), 这里落到第三路。
function pfReturn(res) {
  try { res.build = PF_BUILD; } catch (e) {}
  return pfStringify(res);
}

// ============================================================
// 字体可用性探测(全局,跨多次检查复用)
// 三重保险(正确性优先):
//   ① 自检：用 app.textFonts[0].name(必然存在)试 getByName;
//      命中才启用按需探测,否则自动回退全表快照(= 老行为)。
var __pfSysFonts = {};             // name -> {f,s,ph}: 按需探测命中 / 全表快照 都写这里
var __pfSysFontCount = -1;         // 全表快照对应的 textFonts.length
var __pfSysFontsReady = false;     // 全表快照是否可用(空表会把所有字体误报成缺失)
var __pfFontProbe = {};            // name -> meta(命中) / null(确认查不到)
var __pfFontCount = -1;            // 上次比对时的 textFonts.length(变化 ⇒ 缓存作废)
var __pfProbeOn = false;           // 是否启用按需探测(自检通过才 true)
var __pfProbeChecked = false;      // 自检只做一次(会话内)
var __pfProbeFallbackDone = false; // 全表兜底仲裁只做一次(会话内)

function pfEnsureFontTable() {
  var n = -1;
  try { n = app.textFonts.length; } catch (eFcnt) { return; }
  if (__pfSysFontCount === n) return; // 数量未变,复用缓存
  __pfSysFontCount = n;
  // 读取失败(length 拿不到)时标记不可用：空表会把所有字体误报成"缺失",
  // 宁可本次跳过缺失字体检测,也不给出错误结论(v3.3)
  __pfSysFontsReady = (n > 0);
  __pfSysFonts = {};
  try {
    for (var fi = 0; fi < n; fi++) {
      try {
        var sfn = app.textFonts[fi].name;
        if (sfn) {
          // v5.12: 同步记录 family/style(重建时才读,均摊成本;缺失字体占位条目
          // 这两项通常为空,是与真实安装字体区分的关键特征)
          var sfMeta = { f: "", s: "", ph: false };
          try { sfMeta.f = String(app.textFonts[fi].family || ""); } catch (ef1) {}
          try { sfMeta.s = String(app.textFonts[fi].style || ""); } catch (ef2) {}
          // v5.13: 占位条目标记——AI 为文档缺失字体临时挂的条目没有 style,
          // 且 family 为空或直接等于字体名;真实安装的字体 style 至少是 Regular
          sfMeta.ph = (sfMeta.s === "" && (sfMeta.f === "" || sfMeta.f === sfn));
          __pfSysFonts[sfn] = sfMeta;
        }
      } catch (efs) {}
    }
  } catch (efc) {
    // v11.21(外审 #14): 中途异常(被这里吞掉)会留下**半张表**, 而上面已经把
    //   __pfSysFontCount 记成 n ⇒ 下次会以为表是完整的、永远不重建, 半表会让
    //   表里没有的字体全被判成缺失。这里把计数置 -1, 下次强制重建。
    __pfSysFontCount = -1;
    __pfSysFonts = {};
    __pfSysFontsReady = false;
  }
  // 构建后校验：表仍为空(逐条读取全失败/中途异常)则视为不可用,避免半表全量误报(v3.4)
  if (__pfSysFontsReady) {
    __pfSysFontsReady = false;
    for (var fk in __pfSysFonts) { __pfSysFontsReady = true; break; }
  }
}

// v8.5: 自检 —— app.textFonts[0].name 必然存在,试 getByName 能否按 name 命中。
//   命中 ⇒ 按需探测可用;未命中 / 抛异常 / 无该方法 ⇒ 判定不可用,回退全表快照。
function pfProbeSelfCheck() {
  __pfProbeChecked = true;
  __pfProbeOn = false;
  try {
    if (typeof app.textFonts.getByName !== "function") return;
    var n0 = app.textFonts[0].name;
    if (!n0) return;
    __pfProbeOn = (app.textFonts.getByName(n0) != null);
  } catch (eSC) { __pfProbeOn = false; }
}

// v8.5: 按需探测单个字体名。命中 ⇒ 写入 __pfSysFonts 并返回 true;
//   查不到 ⇒ 先做一次全表快照仲裁(兜底,防"名字与 getByName 不匹配"误报缺失),
//   仲裁后仍无该名才返回 false(确属缺失)。
function pfProbeFont(n) {
  if (Object.prototype.hasOwnProperty.call(__pfSysFonts, n)) return true;
  if (!__pfProbeOn) return false;
  if (Object.prototype.hasOwnProperty.call(__pfFontProbe, n)) {
    var hit = __pfFontProbe[n];
    if (hit) { __pfSysFonts[n] = hit; return true; }
  } else {
    var meta = null;
    try {
      var tf = app.textFonts.getByName(n);
      if (tf) {
        var f = "", s = "";
        try { f = String(tf.family || ""); } catch (e1) {}
        try { s = String(tf.style || ""); } catch (e2) {}
        meta = { f: f, s: s, ph: (s === "" && (f === "" || f === n)) };
      }
    } catch (eG) { meta = null; }
    __pfFontProbe[n] = meta;
    if (meta) { __pfSysFonts[n] = meta; return true; }
  }
  // 兜底:探测查不到 ⇒ 建一次全表快照再仲裁(会话内只做一次)
  if (!__pfProbeFallbackDone) {
    __pfProbeFallbackDone = true;
    pfEnsureFontTable();
    if (Object.prototype.hasOwnProperty.call(__pfSysFonts, n)) return true;
  }
  return false;
}

// v8.5: 统一入口 —— textFonts.length 变化时清缓存并重新自检;
//   仅当按需探测不可用时才退回"全表快照"(老行为)。
function pfEnsureFonts() {
  var n = -1;
  try { n = app.textFonts.length; } catch (eC) { return; }
  if (__pfFontCount === n) return;   // 数量未变:缓存仍有效
  __pfFontCount = n;
  // 字体数变了(装/删字体) ⇒ 探测缓存 + 全表快照全部作废,重新自检
  __pfFontProbe = {};
  __pfProbeFallbackDone = false;
  __pfSysFonts = {};
  __pfSysFontCount = -1;
  __pfSysFontsReady = false;
  if (!__pfProbeChecked) pfProbeSelfCheck();
  if (!__pfProbeOn) pfEnsureFontTable();
}

pfEnsureFonts(); // 脚本加载时探测首表

// v5.13/v8.5: 缺失判定统一出口——不在表里/查不到,或表里只有占位条目
// (AI 为文档缺失字体临时挂的假条目,见 ph 标记),都算缺失。
// v8.5: 按需探测模式下先确保该名字已探测(探测内部含"查不到 ⇒ 全表兜底仲裁")。
function pfIsFontMissing(n) {
  if (!n) return false;
  var meta = __pfSysFonts[n];
  if (__pfProbeOn && !meta) { if (pfProbeFont(n)) meta = __pfSysFonts[n]; }
  if (!meta) return true;
  if (meta.ph) return true;
  // v8.4: 第二判据"切分痕迹"——AI 为文档缺失字体伪造的占位条目,其 family/style 恰好是
  // 字体名在首个连字符处硬切出来的：style=连字符后段, family=前段(连字符→空格)+空格+后段。
  var i = n.indexOf("-");
  if (i >= 0) {
    var tail = n.substring(i + 1);
    if (meta.s === tail && meta.f === (n.substring(0, i) + " " + tail)) return true;
  }
  return false;
}

// v5.6: 文档指纹(名称+路径),供前端在面板获得焦点时判断用户是否切换了文档,
// 切换则自动重新检查(轻量探测,只读 name/path 两个属性)
function pfDocKey() {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.key = "(无文档)"; res.ok = true; return pfReturn(res); }
    var doc = app.activeDocument;
    var p = "";
    // v8.7: 哨兵必须与 runPreflight 的 res.docPath 逐字一致 —— 前端指纹是 docName|path,
    //   两处哨兵不同(旧：这里 "(未保存)" vs 那边 "(文档尚未保存)")会让"新建未另存"的文档
    //   在面板每次获得焦点时都误判成"用户切换了文档", 从而全量重扫一遍。
    try { p = doc.path.fsName; } catch (e) { p = "(文档尚未保存)"; }
    res.key = doc.name + "|" + p;
    res.ok = true;
  } catch (err) { res.error = String(err); }
  return pfReturn(res);
}

// ============================================================
// 主检查入口(单遍扫描)
// ============================================================
// v10.0 新增：七卡开关 —— c1~c7 依次对应 ①画板出血 ②隐藏 ③字体 ④嵌入 ⑤分辨率
//   ⑥油墨描边 ⑦叠印(v9.4 起叠印已从⑥拆出独立成卡)。缺省(undefined)= 开,
//   兼容旧调用 runPreflight(); 0 / false / "0" = 关。
//   关掉的卡在遍历里**完全不读其依赖属性**(不是"读完再丢弃"): 卡①走路 bleedOf 入口,
//   卡⑤走 resoCheck 入口,卡⑥⑦在对象分派分支里门控,卡③④同理。判定阈值/样本口径/卡片文案一律不变。
// v11.87: 卡⑨「专色描边」走第 **11** 参(c11) —— 第 8 位是阈值串(c8), 第 9/10 位已被
//   色板/清理占用。⚠ 新卡一律**往后排**, 绝不插进 c8 之前(否则阈值串被顶位、全卡判定错线)。
function pfCkOn(v) { return !(v === 0 || v === false || v === "0"); }

// ============================================================
// v12.60: 清理候选清单「顺带采集」—— 把清理那趟全树遍历并进主遍历
// ------------------------------------------------------------
// 背景：单次检查原来要走多趟全树 —— 色板(pfUsedColorKeys) / 清理(pfJunkEach) /
//   专色(pfTrapCollect) / 对照(pfSnapScan) 各一遍, 再加 walkLayer 主遍历。
//   大稿实测里清理独占 18.7s —— 那一整段其实是"第二趟全树", 读的还是同一批
//   typename / filled / stroked / pathPoints。
// 做法：主遍历的 visitItem 每见到一个对象就**按 typename 记个引用**(零额外属性读),
//   攒成 paths / cps / texts 三张清单; 主遍历剪掉的隐藏子树(隐藏图层、隐藏组、隐藏对象)
//   在这里显式补记 ⇒ 清单 = pfJunkEach 那趟本来会枚举到的**全集**。
//   之后 pfCleanupScan 直接在这三张清单上跑原判定, 不再自己走树。
// ⚠ 口径三条铁律(破了就是「报 N 删 M」):
//   ① 符号定义源里的对象**不进清单** —— pfJunkEach 本就不下钻 SymbolItem(符号源里的
//      对象不是文档里实际渲染的那一份)。用 inv.sym 计数在符号下钻期间抑制。
//   ② 对照层整支不进 —— 与 pfJunkEach 里 pfIsAuxLayer 跳过一致。
//   ③ 清单只要有一处读不到 / 深度超限 ⇒ ok=false ⇒ pfCleanupScan 退回自己走树。
//   清单只服务**本轮**统计; 删除(pfCleanup)仍自己走一遍 —— 那是用户点击时的独立调用,
//   中间可能已经改过文档, 绝不能用上一轮的快照。
// ============================================================
var PF_TX_INV = null;
var PF_TX_CAP = 200000;   // 清单上限保护(正常包装稿 3000~20000 条)
function pfTxInvStart() {
  PF_TX_INV = { paths: [], cps: [], texts: [], ok: false, cut: false, sym: 0 };
}
function pfTxInvAdd(tn, it) {
  var inv = PF_TX_INV;
  if (!inv || inv.sym > 0) return;
  var arr = null;
  if (tn === "PathItem") arr = inv.paths;
  else if (tn === "CompoundPathItem") arr = inv.cps;
  else if (tn === "TextFrame") arr = inv.texts;
  if (!arr) return;
  if (arr.length >= PF_TX_CAP) { inv.cut = true; return; }
  arr.push(it);
}
// 隐藏子树补记：容器内**所有**对象(组要下钻; 不判可见性 —— 整支本来就藏着)
//   must=true : 调用方确定这是个**必须**枚举的容器(隐藏组/隐藏图层) ⇒ 读不出子项就置 cut
//   must=false: 只是顺带试一下(比如隐藏的栅格/网格对象根本没有 pageItems) ⇒ 读不到就跳过
function pfTxInvDeep(container, depth, must) {
  var inv = PF_TX_INV;
  if (!inv) return;
  if (depth > PF_MAX_DEPTH) { if (must) inv.cut = true; return; }
  var items = null, lim = 0;
  try { items = container.pageItems; } catch (e1) { if (must) inv.cut = true; return; }
  if (!items) return;                       // 不是容器(栅格/网格/文字) ⇒ 没有可下钻的对象
  try { lim = items.length; } catch (e1b) { if (must) inv.cut = true; return; }
  for (var i = 0; i < lim; i++) {
    var it = items[i], tn = "";
    try { tn = it.typename; } catch (e2) { if (must) inv.cut = true; continue; }
    if (tn === "GroupItem") { pfTxInvDeep(it, depth + 1, true); continue; }   // 组本身不是清理候选
    pfTxInvAdd(tn, it);
  }
}
// 隐藏图层整支补记(含其下所有子图层; 对照层跳过)
function pfTxInvLayer(ly, depth) {
  var inv = PF_TX_INV;
  if (!inv) return;
  if (depth > PF_MAX_DEPTH) { inv.cut = true; return; }
  try { if (pfIsAuxLayer(ly)) return; } catch (eA) {}
  pfTxInvDeep(ly, 0, true);
  try {
    var subs = ly.layers, lim = subs.length;
    for (var i = 0; i < lim; i++) pfTxInvLayer(subs[i], depth + 1);
  } catch (eL) { inv.cut = true; }
}


// ============================================================
// v12.66: 色板用色的**主遍历清单** —— 与 PF_TX_INV(清理)同一套思路:
//   主遍历每见一个对象就记个引用(零额外属性读, typename 本来就要读);
//   主遍历剪掉的隐藏子树在剪枝点显式补记(pfSwInvDeep / pfSwInvLayer)。
//   清单攒完交给 pfUsedColorKeys 消费：它不再自己走一遍树。
//   ⚠ 与清理清单三点**故意不同**, 别图省事合并成同一张表:
//     ① 符号**定义源**里的对象要收(色板必须保住定义源引用的颜色) —— 清理那边明确不收;
//     ② GroupItem 自身也要记(组本身可能带填充/描边), 清理那边组只是容器;
//     ③ 文本帧只记引用不在此采色 —— 字符区间仍由 doc.textFrames 那趟统一采(v12.64 结论)。
//   只要有一处读不到 / 深度超限 / 清单触顶 ⇒ cut=true ⇒ pfUsedColorKeys 退回自己走树。
// ============================================================
var PF_SW_INV = null;
var PF_SW_CAP = 200000;
function pfSwInvStart() { PF_SW_INV = { items: [], cut: false, ok: false }; }
function pfSwInvAdd(tn, it) {
  var inv = PF_SW_INV;
  if (!inv) return;
  var arr = inv.items;
  if (arr.length >= PF_SW_CAP) { inv.cut = true; return; }
  arr.push(it);
}
// 隐藏子树补记：容器内**所有**对象(组要下钻且自身留名; 不判可见性 —— 整支本来就藏着)
//   must=true : 调用方确定这是必须枚举的容器(隐藏组/隐藏图层) ⇒ 读不出子项就置 cut
//   must=false: 顺带试一下(隐藏的栅格/网格/文字没有 pageItems) ⇒ 读不到就跳过
function pfSwInvDeep(container, depth, must) {
  var inv = PF_SW_INV;
  if (!inv) return;
  if (depth > PF_MAX_DEPTH) { if (must) inv.cut = true; return; }
  var items = null, lim = 0;
  try { items = container.pageItems; } catch (e1) { if (must) inv.cut = true; return; }
  if (!items) return;
  try { lim = items.length; } catch (e1b) { if (must) inv.cut = true; return; }
  for (var i = 0; i < lim; i++) {
    var it = items[i], tn = "";
    try { tn = it.typename; } catch (e2) { if (must) inv.cut = true; continue; }
    pfSwInvAdd(tn, it);
    // 组要下钻(组内对象各自留名); 复合路径的组件不在这里收 —— 消费端统一补(pathItems)
    if (tn === "GroupItem") pfSwInvDeep(it, depth + 1, true);
  }
}
// 隐藏图层整支补记(含其下所有子图层; 对照层跳过 —— 与 walkLayer 口径一致)
function pfSwInvLayer(ly, depth) {
  var inv = PF_SW_INV;
  if (!inv) return;
  if (depth > PF_MAX_DEPTH) { inv.cut = true; return; }
  try { if (pfIsAuxLayer(ly)) return; } catch (eA) {}
  pfSwInvDeep(ly, 0, true);
  try {
    var subs = ly.layers, lim = subs.length;
    for (var i = 0; i < lim; i++) pfSwInvLayer(subs[i], depth + 1);
  } catch (eL) { inv.cut = true; }
}

function runPreflight(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11) {
  var res = { ok: false };
  // v11.100: 分段计时 —— 只有先量准, 才知道"卡好几分钟"卡在哪一段。
  //   ⚠ 用 new Date().getTime(): 本文件禁 ES5, 不能依赖 Date.now()。
  var PF_TIMING = true;
  var __t0 = (new Date()).getTime(), __ms = [];
  function mark(nm) { if (PF_TIMING) __ms.push([nm, (new Date()).getTime() - __t0]); }
  try {
    // v10.0: 各卡门控开关(缺省全开 —— 旧调用点不传参时行为与 v9.9 逐字一致)
    var CK = {
      ab: pfCkOn(c1), hd: pfCkOn(c2), ft: pfCkOn(c3), im: pfCkOn(c4),
      rs: pfCkOn(c5), ik: pfCkOn(c6), ov: pfCkOn(c7),
      // v10.13: 卡⑧色板(第 9 参 —— 第 8 位是阈值串, 见 ckArgs/swArg)。
      //   ⚠ 缺省(旧 7 参/无参调用)按**关**处理 —— 与 zhiban 的缺省开不同：印前承诺
      //   「旧调用点行为与旧版逐字一致」(v10.0), 缺省开会让老调用多跑一次全文档色板遍历;
      //   面板总是显式传 0/1, 不受影响。
      sw: pfCkOn(c9 === undefined ? 0 : c9),
      // v11.15: 卡⑨「空文本」(第 10 参)。同色板口径 —— 缺省关, 面板显式传 0/1。
      tx: pfCkOn(c10 === undefined ? 0 : c10),
      // v11.87: 卡⑨「专色描边」(第 11 参)。同前两项口径 —— 缺省关。
      //   面板显式传 1 时才会多付一趟全文档 bbox 收集 + 相邻判定。
      st: pfCkOn(c11 === undefined ? 0 : c11)
    };
    // v10.1: 先应用面板传来的阈值, 并立刻回传生效值 —— 前端只显示这个数,
    //   自己不留任何阈值数字。缺省(旧调用点 runPreflight())时 c8 为 undefined,
    //   pfThApply 会逐项回落 PF_TH_DEF ⇒ 与 v10.0 行为逐字一致。
    var TH = pfThApply(c8);
    res.th = TH;
    // v11.100(性能): 只在字体卡开时同步字体表。原先无条件调 —— 字体数变化时它要遍历
    //   app.textFonts 逐条读 name/family/style(常见 1800+ 个字体, 数千次属性读),
    //   而字体卡关着时这些数据一条都用不到。
    if (CK.ft) pfEnsureFonts();
    if (app.documents.length === 0) {
      res.error = "当前没有打开的文档，请先打开一个 AI 文件。";
      return pfReturn(res);
    }
    var doc = app.activeDocument;
    res.ok = true;
    // v11.81: 定位缓存重置 —— 必须在**任何扫描之前**。它同时充当"本轮各卡开关"的快照，
    //   定位端靠这份快照判断"这张卡这轮到底扫没扫过"（没扫过就回落旧路径重算）。
    pfLocCacheReset(doc, CK);
    // v12.57: 轮初清空**stat 记忆**(只清这层, 像素缓存本身仍跨轮保活) ——
    //   见 pfPxStatMem: 一轮里同一路径只 stat 一次, 但下一轮必须重新 stat,
    //   否则用户把链接图换成高清版后永远发现不了。
    pfPxStatReset();
    // v12.60: 清理候选清单复位(上一轮的清单绝不能漏到这里), 卡⑨开则本轮开始收集
    PF_TX_INV = null;
    if (CK.tx) pfTxInvStart();
    // v11.82 起本打算"按轮清空"光栅图缓存, 理由是一张链接图可能在外部被换成高清版(路径不变),
    //   不清就会一直读到旧像素 ⇒ 分辨率偏低一直误报。但那个做法把代价压在了每次检查上:
    //   每轮都要把每张链接图**重新 open + 读 4KB**, 图挂网络盘时几十张就能拖出十几秒。
    //   ⚠ 所以这里**不再清空** PF_PX_CACHE。
    // v11.81: 当前正在下钻的符号实例（null = 不在符号里）。入缓存时一律落在这个实例上 ——
    //   符号定义源里的对象不在画布上，塞进 selection 是原生层崩溃（见「扫描缓存」一节）。
    var curSym = null;
    // v11.39: 前置段兜底 —— 这三处是全函数唯一没有局部 try 的裸读
    //   (其余每一类扫描都有), 任一抛错就落到末尾的外层 catch ⇒ ok=false ⇒ 前端
    //   九张卡全部空白。损坏/非常规文档、切换文档的瞬时状态下真会遇到。
    try { res.docName = doc.name; } catch (eDN) { res.docName = "(文档名读取失败)"; }
    try { res.docPath = doc.path.fsName; } catch (e0) { res.docPath = "(文档尚未保存)"; }

    // ---------- 1. 画板尺寸 ----------
    var boards = [];
    var abRects = []; // 各画板 rect(v3.4: 供出血逐画板测量)
    var abBleed = []; // 各画板四向最大超出(pt) + 是否有内容
    var activeIdx = 0;
    try { activeIdx = doc.artboards.getActiveArtboardIndex(); } catch (e1) {}
    try {
      for (var i = 0; i < doc.artboards.length; i++) {
        var abObj = doc.artboards[i];
        var r = abObj.artboardRect; // [left, top, right, bottom] pt
        abRects.push(r);
        abBleed.push({ top: 0, bottom: 0, left: 0, right: 0, hasContent: false });
        var wMm = (r[2] - r[0]) * PT2MM;
        var hMm = (r[1] - r[3]) * PT2MM;
        boards.push({ name: abObj.name, w: pfRound(wMm), h: pfRound(hMm) });
      }
    } catch (eAB) {
      // 画板读不到：保底给一条"(画板读取失败)" —— 别让卡① 显示 0 个画板却不解释
      abRects = []; abBleed = [];
      boards = [{ name: "(画板读取失败)", w: 0, h: 0 }];
    }
    res.artboards = boards;
    res.activeArtboard = activeIdx + 1;

    // ---------- 1b. 实际出血(实测) ----------
    // 注：文档设置出血(documentBleedOffset)前端已不再展示,且 Adobe 脚本接口
    //     对已打开文档读取不可靠(官方确认的已知限制),v3.5 起不再读取,
    //     统一以"实际出血"(内容超出画板的实测值)为准。旧实现见 v3.3/v3.4 备份。
    var bleed = { supported: false, artboards: [] };

    // (B) 实际出血：测量内容超出各画板边缘的最大距离(每画板独立,v3.4)
    //     v3.7 起测量在"图层→组→对象"树遍历中进行,不再依赖文档级扁平集合
    function measureItem(gb) {
      if (!gb || gb.length < 4) return;
      for (var bi = 0; bi < abRects.length; bi++) {
        var arB = abRects[bi], stB = abBleed[bi];
        if (gb[2] < arB[0] || gb[0] > arB[2] || gb[1] < arB[3] || gb[3] > arB[1]) continue; // 不重叠
        stB.hasContent = true;
        var oTop    = gb[1] - arB[1];
        var oBottom = arB[3] - gb[3];
        var oLeft   = arB[0] - gb[0];
        var oRight  = gb[2] - arB[2];
        if (oTop > stB.top) stB.top = oTop;
        if (oBottom > stB.bottom) stB.bottom = oBottom;
        if (oLeft > stB.left) stB.left = oLeft;
        if (oRight > stB.right) stB.right = oRight;
      }
    }

    // v12.58(性能：给了大稿分段 清理18.7s/遍历57.0s): 主遍历内**再切一刀**。
    //   「遍历」这 57s 到底花在出血(逐对象 geometricBounds)、文字(characterAttributes +
    //   溢出判定)、图形油墨(scanPathInk 的色值/叠印)、图片(resoCheck/链接)、符号下钻,
    //   还是纯递归本身 —— 不量出来就只能猜。计时器只在 PF_TIMING 下累加, 开销是每处
    //   两次 new Date(), 相对一次跨桥属性读可忽略; 结果走 res.sub, 页脚展开区单独一行。
    var __sub = { bleed: 0, text: 0, ink: 0, img: 0, sym: 0 };
    function __pfNow() { return (new Date()).getTime(); }
    function __pfAdd(k, t) { if (PF_TIMING) __sub[k] += (new Date()).getTime() - t; }

    // 出血测量(v3.7): 可见性由树遍历上下文保证——隐藏图层/隐藏组的子树根本
    // 不会到达这里,对象自身 hidden 已在 visitItem 排除,无需再沿 parent 链
    // 向上检查;bounds 先行做重叠预测试(纯算术),任一重叠才读 guides。
    function bleedOfRaw(it, checkGuides) {
      if (!CK.ab) return; // v10.0: 卡①关 ⇒ 整段出血实测跳过(不再逐对象读 geometricBounds)
      var gb = null;
      try { gb = it.geometricBounds; } catch (ebg) { return; }
      if (!gb || gb.length < 4) return;
      var anyOverlap = false;
      for (var bq = 0; bq < abRects.length; bq++) {
        var aq = abRects[bq];
        if (!(gb[2] < aq[0] || gb[0] > aq[2] || gb[1] < aq[3] || gb[3] > aq[1])) { anyOverlap = true; break; }
      }
      if (!anyOverlap) return;
      if (checkGuides) { try { if (it.guides === true) return; } catch (eig) {} }
      measureItem(gb);
    }
    // v12.58: 计时外壳(名字保持不变, 调用点一处都不用改)
    function bleedOf(it, checkGuides) {
      if (!PF_TIMING || !CK.ab) { bleedOfRaw(it, checkGuides); return; }
      var __b = __pfNow();
      bleedOfRaw(it, checkGuides);
      __pfAdd("bleed", __b);
    }

    // ---------- 2. 色彩模式 ----------
    // v11.39: 裸读包 try —— 见上面前置段的说明
    try {
      res.colorMode = (doc.documentColorSpace === DocumentColorSpace.CMYK) ? "CMYK" : "RGB";
    } catch (eCS) { res.colorMode = "(未知)"; }

    mark("画板");

    // ---------- 2a. 色板(未使用色板统计) ----------
    //   ⚠ 这里只统计**不修改** —— 真正删除走 pfClearUnusedSwatches()(按钮触发)。
    // ---------- 2a. 色板(未使用色板统计) ----------
    //   v12.66: **整段搬走** —— 原来它在这里自己走一遍全树(walkLayers + doc.textFrames)。
    //     现在改由主遍历顺手收色(见 PF_SW_INV), 消费在 mark("遍历") 之后。
    //   ⚠ 显示口径不变：仍然是"这份文档里到底用了哪些色", 只是采集时机挪了。
    var swatchInfo = null;   // 真正赋值见「遍历」之后那段

    // ---------- 2a2. 清理(游离点 / 未上色 / 空文本) ----------
    //   ⚠ 扫描与删除共用 pfJunkEach 同一套判定, 避免"报 N 删 M"。
    //   v12.60: 扫描**挪到主遍历之后**(见 mark("遍历") 之后那段) —— 候选清单由
    //     visitItem 顺带收好, 这里那趟全树遍历整段省掉; mark("清理") 也随之移后,
    //     它现在量的是"在清单上跑判定"的时间, 不再是"第二趟全树"。

    // ---------- 2a3. 专色描边(手工陷印) ----------
    if (CK.st) {
      try { res.spotTrap = pfSpotScan(doc); } catch (eST) { res.spotTrap = null; }
    }
    mark("专色");

    // ---------- 2a4. 对照层状态 ----------
    //   ⚠ 刻意**不**新增第 12 个位置参数：判定只是"递归找一遍同名图层 + 读一张图元的
    //     opacity", 代价等同于零; 而 c1..c11 的位序是硬约束(阈值串夹在 c8), 能不占位就不占。
    //   ⚠ 它也不参与任何判定, 只是给卡片显示用, 所以不需要随卡片开关门控。
    try { res.snap = pfSnapScan(doc); } catch (eSN) { res.snap = null; }
    mark("对照");

    // ---------- 2b. 隐藏对象检查 ----------
    // v10.15: hiddenLayerItems = 隐藏图层内的对象数(含层内隐藏对象) —— 供前端判断
    //   「删除全部隐藏对象」按钮是否该显示(删除范围只含可见图层内的隐藏对象)。
    var hidden = { layerCount: 0, itemCount: 0, layerNames: [], truncated: false, hiddenLayerItems: 0 };
    // v8.1: 主遍历是否见过"隐藏节点"(隐藏图层/隐藏组/隐藏对象)。
    //   没见过 ⇒ 文档里不可能有隐藏文字 ⇒ 跳过下面那次文档级 textFrames 全量扫描。
    //   ⚠ 只在"确认没有隐藏内容"时为 false;任何读取异常都保守置 true(宁可多扫,不可漏报)。
    var sawHidden = false;

    // v10.32: 原先这里是独立的 checkLayerVisible() 递归(见旧注释), 把 doc.layers 整棵树
    //   又走了一遍 —— 而下面 walkLayer 本来就要走同一棵树。两次遍历读的是同一批
    //   layer.visible / layer.pageItems, 等于把"读图层可见性 + 读图层对象列表"这两笔
    //   跨桥开销**整份付了两遍**(大图层树文件的图层遍历成本直接翻倍)。
    //   ⚠ 口径必须与旧 checkLayerVisible 逐字一致 —— 旧实现在**任意深度**上, 只要某层
    //     visible===false 就计 1 层、并把该层 pageItems.length 加进 hiddenLayerItems, 且
    //     **不管祖先层是否已隐藏**(子层的子层仍会被访问到)。
    //     walkLayer 的隐藏分支是 `return`(整棵子树剪枝) —— 所以合并版必须**在 return 之前**
    //     显式再走一遍"隐藏层下的子层", 否则"隐藏层套隐藏子层"会少计; 这正是旧行为与此前
    //     语义的差别所在, 现按旧口径补回(见 walkLayer 的 hLayer 分支)。
    //   ⚠ CK.hd(卡②关) 时旧实现整段跳过、hidden 全为 0; walkLayer 侧统计也必须同样门控,
    //     否则关卡后 hidden 计数会冒出来(与 v10.0 的"关卡即不统计"口径相悖)。

    // 把"隐藏图层"的账记上(含该层直接对象数)。祖先层已隐藏时子层仍要计入 —— 由
    // walkLayer 的 hLayer 分支负责把这棵子树继续走完(walkLayer 走完不会重复记可见层的对象)。
    function tallyHiddenLayer(ly) {
      hidden.layerCount++;
      try {
        // v10.43: 硬编码 5 → SAMPLE_CAP(与其余样本列表同一真源, v10.39 B6 同款)
        if (hidden.layerNames.length < SAMPLE_CAP) hidden.layerNames.push(ly.name || "(未命名图层)");
      // v10.33: catch 里也要判 < 5 —— 原先无条件 push, 若多个图层的
      //   name 都读抛异常, layerNames 会超过 5 个, 前端渲染出多余行(与其他层的"仅列前 5"不一致)。
      } catch (eHLN) { if (hidden.layerNames.length < SAMPLE_CAP) hidden.layerNames.push("(未命名图层)"); } // v10.43(P3-1): 同走 SAMPLE_CAP
      // v10.15: 统计隐藏图层内的对象数(含层内隐藏对象) —— 删除动作只删可见图层内的
      //   隐藏对象, 隐藏图层内容一律保留; 若可见图层内没有可删目标(itemCount===0),
      //   按钮就不该出现, 此处给出判据。
      try { hidden.hiddenLayerItems += ly.pageItems.length; } catch (ehli) {}
    }

    // 隐藏"对象"统计：v3.7 起随树遍历顺带统计(每类独立配额 underQuota),
    // 不再用文档级扁平集合;隐藏图层/隐藏组的子树整棵跳过,不再逐个读取。
    res.hidden = hidden;

    // ============================================================
    // 3~5. 树遍历引擎(v3.7): 图层→组→对象 一次递归走完
    // 取代旧版 8 个文档级扁平集合分别扫描的模式:
    //   ① 隐藏图层/隐藏组的整棵子树直接跳过,内部对象一个属性都不读
    //     (含大量隐藏图层/备用方案/历史版本的客户文件提速明显);
    //   ② 可见性沿树向下传递,不再逐对象沿 parent 链向上爬;
    //   ③ 每类对象独立扫描配额(underQuota),大文档统计不再偏科。

    // ---------- 字体 + 油墨 数据结构 ----------
    var fonts = { totalText: 0, outlined: false, names: [], truncated: false, missingFonts: [], mixedFonts: 0, unreadableFonts: 0 };
    // v5.15: 极小字号(<6pt)统计,样本带文字内容
    // v10.2: 只剩一档 —— <TINY_PT 即计入(标红)
    var tiny = { count: 0, samples: [] };
    // v12.29: 文本溢出统计。failed = 读不出的帧数 —— 必须报出去, 否则"没报"与"没跑"同形。
    var overset = { count: 0, failed: 0, samples: [], truncated: false };
    var seen = {};

    // 油墨总量规则(v10.1, 阈值可调): total < INK_OK 无问题; INK_OK ~ INK_WARN 偏重(黄); > INK_WARN 超标(红)
    //   INK_OK / INK_WARN 已上提到模块级(阈值唯一真源), 由 pfThApply 按面板传入值覆盖
    var black = {
      // v8.8: 两边的键必须**对称** —— 前端按 bt.mixed + bp.mixed 求和，path 侧少一个键
      //   就会算出 NaN、而 if(NaN) 恒假 ⇒ 卡6「混合色」静默不显示(自上线起从未生效)。
      //   other = 渐变/图案(无法用单一油墨总量描述)，单列以使分类计数与对象总数一致。
      text: { ok: 0, warn: 0, bad: 0, rgb: 0, spot: 0, mixed: 0, other: 0, warnSamples: [], badSamples: [] },
      path: { ok: 0, warn: 0, bad: 0, rgb: 0, spot: 0, mixed: 0, other: 0, warnSamples: [], badSamples: [], truncated: false,
              thin: 0, thinSamples: [] },   // 描边过细(仅图形)
      light: { count: 0, samples: [] },     // 色值极浅(文字+图形)
      // v11.91: 四色黑(每通道 >=80 且 累计 >=320, 见 pfRichBlackChk) —— 可一键转单黑的那批, 只统计数量。
      //   ⚠ 文字侧**只统计填充** —— 与油墨总量文字侧同口径(那边也只读 ca.fillColor),
      //     否则"四色黑 ⊄ 油墨超标", 卡上两个块会互相矛盾。
      richBlack: { count: 0 },
      // v8.3: 叠印——文字(字符级) + 图形(pageItem 级) 共用一个池,count 为全量真值
      overprint: { count: 0, white: 0, whiteClass: 0, k100: 0, k100Todo: 0, spot: 0, color: 0, text: 0, path: 0, locked: 0, samples: [], truncated: false },
      // v12.29: 文档 XMP 的 HasVisibleOverprint 标记(true/false/null=读不出)。只用于交叉校验, 不参与判定。
      ovpXmp: null
    };

    // 按阈值归类,并记录样本(v5.6/B2: 文字/路径各自独立)
    function inkBucket(stat, cls, name, where) {
      if (cls.total >= 0) {
        // v12.68(性能): name 只有**超标 / 偏重**两个分支才用得到(样本名 + 去重键), 油墨正常
        //   的对象走 stat.ok++ 一个字都不需要 ⇒ 改成惰性：name 可以是函数, 真要时才调。
        //   调用点因此省掉"每个对象一次 it.name / it.contents 跨桥读"(v12.63 是 3 读→1 读,
        //   这次把剩下那 1 读也收成"命中才读")。
        //   ⚠ rec / scKey 只是**推迟**到同一分支内构造 —— 计数、样本内容、去重键逐字不变;
        //     bad / warn / ok 三条出口的判据与顺序一个字没动。
        if (cls.total > INK_WARN || cls.total >= INK_OK) {
          var nmV = (typeof name === "function") ? name() : (name || "");
          var rec = { name: nmV, where: where || "填充", desc: cls.desc, total: cls.total };
          var scKey = cls.desc + "|" + rec.where + "|" + rec.name;
          if (cls.total > INK_WARN) {
            stat.bad++;
            pfSampleAddTop(stat.badSamples, rec, scKey, SAMPLE_CAP, "total", -1);
          } else {
            stat.warn++;
            pfSampleAddTop(stat.warnSamples, rec, scKey, SAMPLE_CAP, "total", -1);
          }
        } else {
          stat.ok++;
        }
      } else if (cls.type === "rgb") {
        stat.rgb++;
      } else if (cls.type === "spot") {
        stat.spot++;
      } else if (cls.type === "mixed") {
        stat.mixed++;
      } else if (cls.type === "other") {
        stat.other++;   // v8.8: 渐变/图案 —— 不判油墨但也不丢，否则汇总行与对象数对不上
      }
    }

    // v8.3: 叠印采样——文字/图形共用一个池,按"来源+填充/描边+色值+名称"去重(同值 ×n)。
    // v9.5: 第 5 参 item —— 命中时沿 parent 链判是否被**锁定**(Ctrl+2 / 锁定组 / 锁定图层),
    //   计入 locked。⚠只判不跳过：锁定对象**照常统计**(与"隐藏不参与"的口径不同),
    //   前端据此提示"其中锁定 N 处,勾选解锁全部可一并清除"。
    //   ⚠这一判只在**命中叠印**时才跑(命中本就稀少),一次 parent 链走查对整体扫描无感。
    function pfOvpAdd(src, where, colorObj, name, item) {
      var info = pfOvpInfo(colorObj);
      // v10.14: 四分类(供分级版叠印卡展示与规则动作筛选)。
      //   ⚠ 与 zhiban 逐字同款：white 计数仍走 pfOvpInfo 的原口径(四色原值和===0 才算白),
      //   四分类走 pfOvpClass 的口径(和<1 也算白, 极小非零印出来照样花)——两口径并存,
      //   简洁版「白叠印 N 处」的数字与 v10.13 逐字一致, 零漂移。
      var cls = pfOvpClass2(colorObj, info);
      black.overprint.count++;
      if (info.white) black.overprint.white++;
      if (cls.cls === "white") black.overprint.whiteClass++;
      else if (cls.cls === "k100") black.overprint.k100++;
      else if (cls.cls === "spot") black.overprint.spot++;
      else if (cls.cls === "color") black.overprint.color++;
      if (src === "text") black.overprint.text++; else black.overprint.path++;
      if (item) {
        var blkO = null;
        try { blkO = pfBlockInfo(item); } catch (eBlkO) {}
        // v10.35: 改用 locked 布尔 —— 原判 `reason === "locked"` 会漏掉
        //   "同一节点既隐藏又锁定"的对象(那时 reason 报的是 hidden)。
        if (blkO && blkO.locked) black.overprint.locked++;
      }
      // v11.81: 卡⑦ 入缓存。⚠ 必须去重 —— 同一对象的填充与描边会各命中一次，
      //   不去重会让 doc.selection 里出现同一个对象两次（原生层报错）。
      if (PF_LOC_SCAN && item) pfLocPush(PF_LOC_SCAN.c7, curSym || item);
      pfSampleAdd(black.overprint.samples,
        { src: src, where: where, desc: info.desc, name: name, white: info.white, cls: cls.cls },
        src + "|" + where + "|" + info.desc + "|" + name, SAMPLE_CAP);
    }

    // v11.81: 第 2 参 owner = **要入缓存的对象本体**。
    //   复合路径调用点传的是 it.pathItems[0]（只用于判色），入池必须收复合路径本身 ——
    //   与 v11.49/v11.54 那条"判色下钻、收本体"同一个口径，别在缓存这里又破一次。
    function scanPathInk(pi, owner) {
      if (!CK.ik && !CK.ov) return; // v10.0: 卡⑥⑦都关 ⇒ 整个路径油墨扫描跳过(一个属性都不读)
      var bp = black.path;
      // v12.68(性能): 对象名惰性 —— 油墨正常(占绝大多数)的路径一次 it.name 都不读;
      //   只有超标 / 偏重 / 极浅 / 细描边 / 叠印命中的对象才付这一次跨桥读。
      //   取值与 pfObjName 逐字一致(首次求值后记忆, 同一对象读一次)。
      var nm = null;
      function nmOf() { if (nm === null) nm = pfObjName(pi); return nm; }
      // v11.82: 入缓存 / 判锁定的**本体**。复合路径调用点传进来的是 pathItems[0]（只用于判色），
      //   本体必须用它自己 ⇒ 下面 pfOvpAdd 的第 5 参一律传 ownRef，不能传 pi。
      //   ⚠ 不这么改的后果：卡⑦ 池子里进的是组件, 定位时塞进 doc.selection 会崩(v11.48 同类雷)。
      var ownRef = owner || pi;
      // v11.81: 卡⑥ 四块的命中标记。只做布尔累加，**不额外读任何属性** ——
      //   用的就是下面本来就要算的 rfc / rsc / swMm。
      var lcO = false, lcH = false, lcL = false, lcT = false;
      // v8.5: stroked / fillColor / strokeColor 各读一次后复用 —— 原实现 stroked 读 3 次
      //   (油墨/细描边/极浅各一次)、两个色句柄各读 2 次;同一个色对象一次读出 ink+light。
      var stk = false;
      try { stk = (pi.stroked === true); } catch (e0) {}
      // v10.32: filled 也读一次 —— pfUsedColorKeys(删色板)那边只登记 filled===true 的对象
      //   填充色, 若这边不判 filled 直接读 fillColor, 对"未填充但有残留 fillColor 句柄"的
      //   路径会多记一个油墨对象 ⇒ 两侧口径不一致(反馈类问题)。
      //   ⚠ 判法必须是**只在明确为 false 时跳过**: `filled` 读不到(抛异常)或为 undefined
      //     (老 mock / 个别对象类型没有该属性)时一律**保守放行**照读 fillColor ——
      //     若反过来用 `=== true` 当门, 会把"没这个属性"的路径全部静默漏掉(实测踩中:
      //     mock 里 PathItem 不设 filled, 油墨计数直接归 0)。
      var fld = true;
      try { fld = (pi.filled !== false); } catch (eFld) { fld = true; }
      // v10.11: fc/sc 按需读取 —— 原先在入口无条件预读, ⑥关⑦开时白读(⑦只在叠印
      //   命中时才需要色值);口径对齐文字侧 v10.0 的"命中才补读"(pfOvpAdd 读不到
      //   会兜成不报, 与原行为一致)。
      var fc = null, sc = null;
      var rfc = null, rsc = null;
      if (CK.ik) { // v10.0: 卡⑥关 ⇒ 不读油墨/极浅
        if (fld) { try { fc = pi.fillColor; } catch (e1) {} }
        // v12.61: 颜色一次性读成快照 —— 下面 pfInkLightBoth / pfRichBlackChk / pfIsK100Raw /
        //   pfOvpInfo / pfOvpClass2 全都跑在快照上, 不再各自跨桥读一遍 typename + 四分量。
        //   (读不全时 pfColorSnap 原样返回 live 对象, 行为与今天一致)
        fc = pfColorSnap(fc);
        try { rfc = pfInkLightBoth(fc); } catch (e3) { rfc = null; }
        try { if (stk) { sc = pfColorSnap(pi.strokeColor); rsc = pfInkLightBoth(sc); } } catch (e4) { rsc = null; }
        // v11.81: 两个色各判一次卡⑥ 的四块 —— 判据与 inkBucket / pfLocInkAny 同源
        //   （total > INK_WARN 记超标；INK_OK ≤ total ≤ INK_WARN 记偏重；light 非空记极浅）。
        //   一个对象的填充与描边都命中同一块时只记一次 ⇒ 入池时天然不重复。
        if (rfc) {
          inkBucket(bp, rfc, nmOf, "填充");
          if (rfc.total >= 0) { if (rfc.total > INK_WARN) lcO = true; else if (rfc.total >= INK_OK) lcH = true; }
          if (rfc.light) lcL = true;
        }
        if (rsc) {
          inkBucket(bp, rsc, nmOf, "描边");
          if (rsc.total >= 0) { if (rsc.total > INK_WARN) lcO = true; else if (rsc.total >= INK_OK) lcH = true; }
          if (rsc.light) lcL = true;
        }
        // v11.91: 四色黑(图形侧填充/描边都算 —— 与上面两个 inkBucket 同口径)。
        //   v11.92: 只计数, 不再收样本(见 black.richBlack 注释)。
        if (rfc && pfRichBlackChk(fc)) black.richBlack.count++;
        if (rsc && pfRichBlackChk(sc)) black.richBlack.count++;
      }
      // v8.3: 叠印检查(图形侧,pageItem 级)——真机 28.0.0 上 PathItem 的这两个属性名尚未验证,
      //   读不到 / 抛异常由 pfOvp* 兜成 false(宁可不报,绝不误报);色值只在命中时才读,摊薄成本。
      // v8.6: 复用上面已读出的 fc / sc, 不再回读 pi.fillColor / pi.strokeColor
      if (CK.ov) { // v10.0: 卡⑦关 ⇒ 不读叠印布尔
        // v12.17: **没加叠印的单黑(K100)也要能被数出来** —— 否则文档里一处叠印都没有时,
        //   分级版连「单黑加叠印」这个勾选项都不出现, 等于这条规则无处下手。
        try {
          if (pfOvpFill(pi)) {
            if (!fc) { try { fc = pi.fillColor; } catch (e1b) {} } // v10.11: ⑥关时命中才补读
            fc = pfColorSnap(fc);   // v12.61
            pfOvpAdd("path", "填充", fc, nmOf(), ownRef);
          } else if (fld) {
            if (!fc) { try { fc = pi.fillColor; } catch (e1c) {} }
            fc = pfColorSnap(fc);   // v12.61
            if (fc && pfIsK100Raw(fc)) black.overprint.k100Todo++;
          }
        } catch (e8) {}
        try {
          if (pfOvpStroke(pi)) {
            if (!sc) { try { sc = pi.strokeColor; } catch (e2b) {} } // v10.11: 原 scO 补读改为统一兜底
            sc = pfColorSnap(sc);   // v12.61
            pfOvpAdd("path", "描边", sc, nmOf(), ownRef);
          } else if (stk) {
            if (!sc) { try { sc = pi.strokeColor; } catch (e2c) {} }
            sc = pfColorSnap(sc);   // v12.61
            if (sc && pfIsK100Raw(sc)) black.overprint.k100Todo++;
          }
        } catch (e9) {}
      }
      // v6.2: 描边过细——已描边且实测宽 <0.1mm(0.005mm 容差,防恰好 0.1mm 误报)
      if (CK.ik) { try {
        if (stk) {
          var swMm = pi.strokeWidth * PT2MM;
          if (swMm >= 0 && swMm < THIN_STROKE_MM - 0.005) {
            bp.thin++;
            lcT = true;   // v11.81: 同上，只是布尔累加
            var swR = Math.round(swMm * 100) / 100;
            pfSampleAdd(bp.thinSamples, { mm: swR, name: nmOf() }, String(swR), SAMPLE_CAP);
          }
        }
      } catch (e6) {} }
      // v6.2: 色值极浅——填充/描边任一为 CMYK 且某分量四舍五入后 0<值<5
      if (CK.ik) { try {
        if (rfc && rfc.light) {
          black.light.count++;
          pfSampleAdd(black.light.samples,
            { src: "path", where: "填充", desc: rfc.light, name: nmOf() }, rfc.light + "|填充|" + nmOf() + "|path", SAMPLE_CAP);
        }
        if (rsc && rsc.light) {
          black.light.count++;
          pfSampleAdd(black.light.samples,
            { src: "path", where: "描边", desc: rsc.light, name: nmOf() }, rsc.light + "|描边|" + nmOf() + "|path", SAMPLE_CAP);
        }
      } catch (e7) {} }
      // v11.81: 卡⑥ 入缓存。这里用裸 push 而非 pfLocPush ——
      //   上面把填充/描边两个来源合并进同一组布尔，同一对象在同一个池子里最多进一次。
      //   ⚠ own 必须是**本体**（复合路径不是它的 pathItems[0]），且符号下钻期间换成实例。
      if (PF_LOC_SCAN && CK.ik && (lcO || lcH || lcL || lcT)) {
        var own = curSym || owner || pi;
        if (lcO) PF_LOC_SCAN.c6.over.push(own);
        if (lcH) PF_LOC_SCAN.c6.heavy.push(own);
        if (lcL) PF_LOC_SCAN.c6.light.push(own);
        if (lcT) PF_LOC_SCAN.c6.thin.push(own);
      }
    }

    // ---------- 图片嵌入 + 分辨率 数据结构 ----------
    var ris = [];
    if (CK.rs) { try { ris = doc.rasterItems; } catch (eRI) { ris = []; } }
    // v8.1: linkedAll/linkedHidden 移出本对象 —— 改由 pfLinkScope() 在点"嵌入"时按需统计,
    //   不再每轮检查都扫一遍文档级 placedItems(见文件末尾 pfLinkScope)
    var imgs = { linked: [], linkedCount: 0, embeddedCount: 0, missingCount: 0, truncated: false };

    // v4.8: Symbol 内部扫描统计(符号内可能含未转曲文字/低清图/油墨超标,
    // 旧版直接跳过导致漏检;下钻定义源后其内部对象进入统一树遍历)
    var symbols = { count: 0, scanned: 0, truncated: false };

    // 有效 PPI = 72 / 矩阵基向量模长(与旋转/斜切角度无关)
    // v10.1: RESO_MIN 上提到模块级(阈值唯一真源), 这里不再重复声明
    var reso = { total: 0, lowCount: 0, okCount: 0, unknownCount: 0, samples: [], truncated: false };

    // v11.41: 实现已提到全局 pfPpiOf(定位功能要复用同一份判据, 不能出现两套 ppi 算法)。
    function ppiOf(item) { return pfPpiReal(item); }

    function resoCheck(item, label) {
      if (!CK.rs) return; // v10.0: 卡⑤关 ⇒ 不读图片矩阵、不做 ppi 判定
      var ppi = ppiOf(item);
      // v11.56: 读不到分辨率不再静默丢弃 —— 计入 total/unknownCount, 让面板能报"未完成"。
      //   旧实现直接 return ⇒ 一张都测不出时 total=0, 面板会绿标"无位图/全部达标"。
      reso.total++;
      if (!(ppi >= 0) || !isFinite(ppi)) { reso.unknownCount++; return; }
      // v11.46: 阈值比较统一走 pfResoLow(带容差, 与定位端同一个函数)
      if (pfResoLow(ppi)) {
        reso.lowCount++;
        // v11.81: 卡⑤ 入缓存。判据与定位端同源（都用 pfResoLow，带 1% 容差）。
        if (PF_LOC_SCAN) pfLocPush(PF_LOC_SCAN.c5, curSym || item);
        // v5.19: 15→8; v6.5: →5(列表统一"仅列前 5")
        pfSampleAddTop(reso.samples, { name: label, ppi: ppi }, "r" + reso.total, SAMPLE_CAP, "ppi", 1);
      } else {
        reso.okCount++;
      }
    }

    // 通用：取图片名称(name → file.name → 兜底)
    function imgName(item, fallback) {
      // v12.63(性能): 同上 —— item.name 3 读 -> 1 读, f.name 3 读 -> 1 读
      try { var n = item.name; if (n) return n; } catch (e) {}
      try { var f = item.file; if (f) { var fn = f.name; if (fn) return fn; } } catch (e) {}
      return fallback;
    }

    // 从 XMP 元数据提取"嵌入"类型图片的文件名(嵌入位图 name/file 属性为空,只能从 XMP 取)
    // XMP manifest 中每个条目有 stMfs:linkForm(EmbedByReference=链接 / EmbedByValue=嵌入) 和 stRef:filePath
    // v12.61(性能): 文档 XMP 整段只读一次 —— 卡⑤的嵌入图名与卡⑦的 HasVisibleOverprint
    //   原先各读一遍 doc.XMPString(XMP 串可能很大, 每次跨桥都是整串取回)。
    var xsOnce = null, xsOnceRead = false;
    function docXmp() {
      if (!xsOnceRead) {
        xsOnceRead = true;
        try { xsOnce = doc.XMPString; } catch (eXs) { xsOnce = null; }
      }
      return xsOnce;
    }
    function xmpEmbeddedNames(xs) {
      var names = [];
      try {
        if (!xs) return names;
        var forms = [], paths = [], m;
        var reF = /<stMfs:linkForm>([^<]*)<\/stMfs:linkForm>/g;
        var reP = /<stRef:filePath>([^<]*)<\/stRef:filePath>/g;
        while ((m = reF.exec(xs)) !== null) forms.push(m[1]);
        while ((m = reP.exec(xs)) !== null) paths.push(m[1]);
        for (var i = 0; i < forms.length && i < paths.length; i++) {
          if (forms[i] === "EmbedByValue") {
            var p = paths[i];
            var nm = p;
            var ix = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
            if (ix >= 0) nm = p.substring(ix + 1);
            names.push(nm);
          }
        }
      } catch (ex) {}
      return names;
    }

    // 无位图时跳过 XMP 解析(XMP 文本可能很大,解析开销高)
    var xmpEmbNames = (CK.rs && ris.length > 0) ? xmpEmbeddedNames(docXmp()) : [];
    var xmpSeq = 0;      // 顺序兜底指针
    var rasterIdx = 0;   // 已处理的嵌入位图计数
    var placedIdx = 0;   // 已处理的链接图计数
    // v10.46: 可见嵌入位图 -> XMP 白名单条目的锚表。
    var embAnchor = [];
    if (xmpEmbNames.length > 0) {
      try {
        var embK = 0;
        for (var fi = 0; fi < ris.length; fi++) {
          var fIt = ris[fi], fVis = true;
          // v11.39: 原来用 `!pfBlockInfo(fIt)` 判"可见" —— 但 pfBlockInfo 在
          //   **仅锁定**时也返回非 null, 而主扫描的 visitItem 根本不看 locked ⇒ 锁定的嵌入
          //   位图照常 rasterIdx++, 锚表却不登记 ⇒ 之后所有位图名字统一错一位
          //   (正是 v10.46 P2-5 要修的那种错配; 锁底图是很常见的做法)。
          try { var fBi = pfBlockInfo(fIt); fVis = !(fBi && fBi.hidden); } catch (eFi) { fVis = true; }
          if (fVis) embAnchor.push(embK);
          embK++;
        }
      } catch (eAn) { embAnchor = []; }
    }
    function embName(item, idx, fallback) {
      var n = imgName(item, "");
      if (n !== "") return n;
      if (idx < embAnchor.length && embAnchor[idx] < xmpEmbNames.length) return xmpEmbNames[embAnchor[idx]];
      if (xmpSeq < xmpEmbNames.length) return xmpEmbNames[xmpSeq++];
      return fallback;
    }

    // ---------- 每类对象独立扫描配额(v3.6/v3.7) ----------
    // 防大文件卡死;每类各自最多 MAX_SCAN 个,统计不再因扫描顺序偏科。
    var scanTicks = {};
    function underQuota(cat) {
      var n = scanTicks[cat] || 0;
      if (n >= MAX_SCAN) return false;
      scanTicks[cat] = n + 1;
      return true;
    }

    // ---------- 树遍历 ----------
    //   检查端对隐藏内容一律跳过（隐藏内容不参与印刷统计，这是 v4.8 以来的口径），
    //   但定位端必须能找到它们，否则"问题对象都在隐藏图层里"时会回报"没找到可定位的对象"，
    //   而那恰恰是用户最需要看到的那句话。⇒ 这里只读 typename + 存引用，**不判任何色值/叠印/分辨率**。
    //   ⚠ 遇到符号实例直接置 hidCut：它自身没有色值/叠印/分辨率属性，必须下钻定义源才判得出，
    //     而定义源对象不能进 selection —— 这条路整个交回旧路径（pfLocGather 会下钻并收实例）。
    function pfLocHidGather(container, depth) {
      if (!PF_LOC_SCAN || depth > PF_MAX_DEPTH) return;
      var kids = null;
      try { kids = container.pageItems; } catch (eHG) { PF_LOC_SCAN.hidCut = true; return; }
      if (!kids) return;
      var lim = 0;
      try { lim = kids.length; } catch (eHL) { PF_LOC_SCAN.hidCut = true; return; }
      for (var i = 0; i < lim; i++) {
        var k = null;
        try { k = kids[i]; } catch (eHK) { continue; }
        if (!k) continue;
        var tn = "";
        try { tn = k.typename; } catch (eHT2) { continue; }
        if (tn === "GroupItem") { pfLocHidGather(k, depth + 1); continue; }
        if (tn === "SymbolItem") { PF_LOC_SCAN.hidCut = true; return; }
        if (tn === "PathItem" || tn === "CompoundPathItem" || tn === "TextFrame" ||
            tn === "RasterItem" || tn === "PlacedItem") {
          if (PF_LOC_HID_N >= PF_LOC_HID_MAX) { PF_LOC_SCAN.hidCut = true; return; }
          PF_LOC_HID_N++;
          PF_LOC_SCAN.hid.push(k);
        }
      }
    }

    // 单个对象：按 typename 分派(可见性已由 walkLayer 的图层过滤保证,
    // 无需再传 vis 标志 —— v4.8 清理死参数)
    function visitItem(it, depth, skipBleed) {
      // v12.66: 深度超限 ⇒ 色板清单不完整(旧 collectItem 在同处 markIncomplete) ⇒ 置 cut 走回退
      if (depth > PF_MAX_DEPTH) { if (PF_SW_INV) PF_SW_INV.cut = true; return; }
      var tn = "";
      // v10.46: typename 都读不到时**不敢断言无隐藏** —— 与其余读取失败点
      //   (walkLayer 的 eLv/eLs/eLi、组的 eGk)一并置 sawHidden=true 同口径。
      //   漏置的后果：CK.ft 开时整段隐藏文字补扫被跳过, 而隐藏文字扫描本不依赖树遍历成功。
      try { tn = it.typename; } catch (eT) { sawHidden = true; if (PF_SW_INV) PF_SW_INV.cut = true; return; }
      // v12.60: 清理候选清单 —— 零额外属性读(typename 本来就要读), 在一切 return 之前记上
      if (PF_TX_INV) pfTxInvAdd(tn, it);
      // v12.66: 色板清单 —— 同样在一切 return 之前记上(含隐藏对象、含后续被配额拦掉的对象)
      if (PF_SW_INV) pfSwInvAdd(tn, it);

      // 组：隐藏组整棵子树跳过;可见组继续下钻
      if (tn === "GroupItem") {
        var gHidden = false;
        try { gHidden = (it.hidden === true); } catch (eGv) {}
        if (gHidden) {
          sawHidden = true;   // v8.1: 见到隐藏组 ⇒ 内部可能有隐藏文字
          if (CK.hd) {        // v10.0: 卡②关 ⇒ 不计数(但 hidden 判定必须保留, 否则隐藏组会被当可见内容检查)
            if (underQuota("group")) hidden.itemCount++;
            else hidden.truncated = true; // v4.8: 隐藏组超配额只挂 hidden 自己的截断
          }
          // v11.81: 组内对象收进隐藏池（只存引用，判据留给定位端）—— 见「扫描缓存」第 ① 条
          if (PF_LOC_SCAN) pfLocHidGather(it, 0);
          // v12.60: 隐藏组整支也是清理候选的来源之一(主遍历在这里 return, 不会下钻)
          if (PF_TX_INV) { try { pfTxInvDeep(it, 0, true); } catch (eTx2) { PF_TX_INV.cut = true; } }
          if (PF_SW_INV) { try { pfSwInvDeep(it, 0, true); } catch (eSwG) { PF_SW_INV.cut = true; } }
          return;
        }
        // v8.6: 组级出血测量改为"只在子项读不出来时兜底" —— 原来无条件先测一次, 而组的
        //   geometricBounds 是纯几何量(**含隐藏子项**): 可见组里若有隐藏子项越界, 组级测量
        //   会把它的超出算进出血(measureItem 每边取 max) ⇒ 可能**漏报出血不足**, 与"隐藏
        //   内容不参与印刷统计"的口径相悖。可见子项本就各自测过(取 max, 天然幂等) ⇒ 正常
        //   路径上组级测量既冗余又有害; 只有读不到子项时它才是唯一测量, 那时才该兜。
        //   ⚠ 剪枝**只跳出血测量**, 组内字体/油墨/分辨率检查照常下钻。
        var childSkip = (skipBleed === true);
        try {
          var kids = it.pageItems;
          var kLim = kids.length; // v10.0: 长度外提(剪枝条件与循环条件原来各重读一轮)
          if (!childSkip && CK.ab && kLim > 0) {
            try {
              var ggb = it.geometricBounds;
              if (ggb && ggb.length === 4) {
                var inA = -1, canPrune = true;
                for (var gbi = 0; gbi < abRects.length; gbi++) {
                  var gr = abRects[gbi];
                  if (ggb[0] >= gr[0] && ggb[2] <= gr[2] && ggb[1] <= gr[1] && ggb[3] >= gr[3]) {
                    if (inA === -1) inA = gbi; // 完整落入该画板
                  } else if (!(ggb[2] < gr[0] || ggb[0] > gr[2] || ggb[1] < gr[3] || ggb[3] > gr[1])) {
                    canPrune = false; // 与某画板部分相交(可能跨界) ⇒ 子项必须逐个测
                    break;
                  }
                }
                if (canPrune && inA !== -1) {
                  childSkip = true;
                  for (var gh = 0; gh < abRects.length; gh++) {
                    var ghr = abRects[gh];
                    if (ggb[0] >= ghr[0] && ggb[2] <= ghr[2] && ggb[1] <= ghr[1] && ggb[3] >= ghr[3])
                      abBleed[gh].hasContent = true; // 复刻"子项落在画板内"必写的 hasContent
                  }
                }
              }
            } catch (eGg) {}
          }
          for (var k = 0; k < kLim; k++) visitItem(kids[k], depth + 1, childSkip);
        } catch (eGk) {
          sawHidden = true;   // v8.1: 组内读不到 ⇒ 不敢断言"无隐藏"
          if (PF_SW_INV) PF_SW_INV.cut = true;
          if (!childSkip) bleedOf(it, false); // v5.25 兜底;v10.0 已剪枝的组 bounds 必在画板内,无需兜底
        }
        return;
      }

      // 对象自身隐藏(Ctrl+3)
      var selfHidden = false;
      try { selfHidden = (it.hidden === true); } catch (eH) {}

      var cat = "";
      if (tn === "TextFrame") cat = "text";
      else if (tn === "PathItem") cat = "path";
      else if (tn === "CompoundPathItem") cat = "compound";
      else if (tn === "MeshItem") cat = "mesh";
      else if (tn === "SymbolItem") cat = "symbol";
      else if (tn === "RasterItem") cat = "raster";
      else if (tn === "PlacedItem") cat = "placed";
      if (cat === "") return;

      // 隐藏对象统计(每类独立配额);隐藏内容不输出 → 跳过一切印刷相关检查
      if (selfHidden) {
        sawHidden = true;   // v8.1: 见到隐藏对象(可能是隐藏文本框) ⇒ 需保留隐藏文字扫描
        // v12.60: 隐藏对象自己已由上面的 pfTxInvAdd 记过; 万一它是容器(符号/网格)再补一次
        //   内部扫描 —— 符号定义源不计(见铁律①)。
        if (PF_TX_INV && tn !== "SymbolItem") { try { pfTxInvDeep(it, 0, false); } catch (eTx3) {} }
        // v12.66: 符号实例的定义源由消费端下钻(那里才带 inSym), 这里只补容器内的对象
        if (PF_SW_INV && tn !== "SymbolItem") { try { pfSwInvDeep(it, 0, false); } catch (eSwO) {} }
        if (CK.hd) {        // v10.0: 卡②关 ⇒ 不计数(hidden 判定保留：隐藏内容不参与一切印刷检查)
          if (underQuota(cat)) hidden.itemCount++;
          else hidden.truncated = true; // v5.6/B1: 超配额也必须挂截断标记,否则隐藏数被低估且界面无提示
        }
        // v11.81: 收进隐藏池（只存引用，不判色/叠印/分辨率）。符号实例、网格对象都不收 ——
        //   前者要靠下钻定义源才判得出（见 pfLocHidGather 说明），后者与本功能无关。
        if (PF_LOC_SCAN) {
          if (tn === "SymbolItem") PF_LOC_SCAN.hidCut = true;
          else if (tn === "PathItem" || tn === "CompoundPathItem" || tn === "TextFrame" ||
                   tn === "RasterItem" || tn === "PlacedItem") {
            if (PF_LOC_HID_N >= PF_LOC_HID_MAX) PF_LOC_SCAN.hidCut = true;
            else { PF_LOC_HID_N++; PF_LOC_SCAN.hid.push(it); }
          }
        }
        return;
      }

      if (tn === "TextFrame") {
        if (!skipBleed) bleedOf(it, false); // v5.25 出血先于配额;v10.0 剪枝子树跳过出血
        // v4.8: 配额检查前置,totalText 只统计实际扫描数(原在配额前++,超限仍虚增)
        if (!underQuota("text")) { fonts.truncated = true; black.overprint.truncated = true; overset.truncated = true; return; } // v12.29: 溢出同步挂截断
        // v13.28: 空文本框(contents 长度为 0)不是未转曲文字，不参与缺字/混合字体/极小字号等字体统计；
        //   旧实现读取 characterAttributes 会抛 Illegal Argument，被误计为「混合字体」。
        var fiTx = null;
        if (CK.ft) {
          fiTx = pfTfFontInfo(it);
          if (fiTx.empty) return;
          fonts.totalText++; // v10.0: 卡③关 ⇒ 不计文本总数
        }
        // v8.5: characterAttributes 只解析一次 —— 原实现每步都重新解析
        //   textRange.characterAttributes(字体名 / 字号 / 填充色给油墨 / 填充色给极浅 / 叠印 共 5 遍),
        //   同一帧要付 5 次链解析的跨桥成本;现在一次取回 ca 全程复用。
        var ca = null;
        if (CK.ft || CK.ik || CK.ov) {
          var __ct = __pfNow();
          try { ca = it.textRange.characterAttributes; } catch (eCa) { ca = null; }
          __pfAdd("text", __ct);
        }
        // v8.6: 片段只取一次 —— pfSnippet 是一次跨桥读(contents)+正则
        var snip = null;
        function getSnip() {
          if (snip === null) snip = pfSnippet(it);
          return snip;
        }
        if (CK.ft) {
          // v13.35: 混合字体帧把用到的每个真实字体名都收进 fonts.names 参与缺字检测(不再塞假名「混合字体」)，
          //   并按每个真实字体名各建一次定位桶，缺字体定位也能找到中英混排帧。
          if (fiTx && fiTx.unreadable) fonts.unreadableFonts++;
          var fiNames = (fiTx && fiTx.names) ? fiTx.names : (fiTx && fiTx.name ? [fiTx.name] : []);
          for (var fni = 0; fni < fiNames.length; fni++) {
            var fn = fiNames[fni];
            if (!fn) continue;
            if (!seen[fn]) { seen[fn] = true; fonts.names.push(fn); }
            if (PF_LOC_SCAN) { try { pfLocC3Name(fn, it); } catch (eC3n) {} }
          }
          // v5.15: 极小字号检测(混合字号帧读 size 会抛异常,跳过不误报)
          try {
            var fsz = ca.size;
            if (typeof fsz === "number" && isFinite(fsz) && fsz > 0 && fsz < TINY_PT) {
              tiny.count++;
              if (tiny.samples.length < SAMPLE_CAP) tiny.samples.push({ t: getSnip(), pt: pfRound(fsz) }); // v10.43(P3-1): 硬编码 5 → SAMPLE_CAP
              if (PF_LOC_SCAN) pfC3Push(PF_LOC_SCAN.c3.tiny, it);   // v12.74: 小字号入定位池
            }
          } catch (eSz) {}
          // v12.29: 文本溢出(只对区域文字; 判据与三态说明见 pfOversetInfo)
          var __ot = __pfNow();
          var ovi = pfOversetInfo(it);
          __pfAdd("text", __ot);
          if (ovi === null) overset.failed++;
          else if (ovi.over) {
            overset.count++;
            if (PF_LOC_SCAN) pfC3Push(PF_LOC_SCAN.c3.ovs, it);    // v12.74: 溢出入定位池
            if (overset.samples.length < SAMPLE_CAP) overset.samples.push({ t: getSnip(), d: ovi.diff });
          }
        }
        var rtx = null, fcTx = null;
        // v12.64(性能): 文字描边色**一次读出、三处复用**。原实现三处各读一次 ca.strokeColor:
        //   卡⑥ 四色黑、卡⑦ 叠印描边命中、卡⑦ 未命中但描边宽>0 —— 后两处互斥, 但都与第一处
        //   重复;两张卡默认都开 ⇒ 每个带描边的文字帧白读一次。
        //   做成惰性记忆：谁先要才读, 只读一次(⑥⑦都关时仍然一个属性都不读, 与改前一致)。
        var scMemo = null, scDone = false;
        function getStrokeColor() {
          if (!scDone) {
            scDone = true;
            try { scMemo = pfColorSnap(ca.strokeColor); } catch (eSCm) { scMemo = null; }
          }
          return scMemo;
        }
        if (CK.ik) {
          // v8.5: 填充色一次读出"油墨总量 + 极浅";ca 解析失败或混合色仍按旧口径记 mixed。
          if (!ca) { rtx = { total: -1, type: "mixed", desc: "混合颜色" }; }
          else {
            try { fcTx = ca.fillColor; } catch (eFc) { fcTx = null; }
            fcTx = pfColorSnap(fcTx);   // v12.61
            try { rtx = pfInkLightBoth(fcTx); } catch (eTi) { rtx = { total: -1, type: "mixed", desc: "混合颜色" }; }
          }
          // v12.68(性能): 传函数引用而不是值 —— 油墨正常的帧一次 contents 都不读(见 inkBucket)。
          if (rtx) inkBucket(black.text, rtx, getSnip, "填充");
          // v11.91: 四色黑(文字侧填充)
          if (fcTx && pfRichBlackChk(fcTx)) black.richBlack.count++;
          // v12.12(原话："文字描边也判断可以么"): 文字描边同判。
          //   原来只判填充, 但文字一样可以带四色黑描边, 转单黑时那圈描边也该一起转,
          //   否则"报 N 转不到 N"。读法与 fillColor 完全一致(characterAttributes),
          //   混合属性读不到就当没有 —— 宁可不报, 不可误报。
          var scTx = getStrokeColor();   // v12.64
          if (scTx && pfRichBlackChk(scTx)) black.richBlack.count++;
          // v11.81: 卡⑥ 入缓存（文字侧只判填充色 —— 与定位端 match 的文字口径一致，
          //   描边与"描边<0.1mm"块文字永不参与）。阈值同源：total > INK_WARN / ≥ INK_OK。
          if (PF_LOC_SCAN && rtx) {
            var ownT = curSym || it;
            if (rtx.total >= 0) {
              if (rtx.total > INK_WARN) PF_LOC_SCAN.c6.over.push(ownT);
              else if (rtx.total >= INK_OK) PF_LOC_SCAN.c6.heavy.push(ownT);
            }
            if (rtx.light) PF_LOC_SCAN.c6.light.push(ownT);
          }
          // v6.2: 色值极浅(文字填充色);v7.8: 按不同色值收,n 累加全量次数
          if (rtx && rtx.light) {
            black.light.count++;
            var ltfName = getSnip();
            pfSampleAdd(black.light.samples,
              { src: "text", where: "填充", desc: rtx.light, name: ltfName },
              rtx.light + "|填充|" + ltfName + "|text", SAMPLE_CAP);
          }
        }
        if (CK.ov) {
          // v8.3: 叠印检查(文字侧)——**只能走字符级**,真机 28.0.0 上 TextFrame 没有
          //   pageItem 级 fillOverprint/strokeOverprint(探针 v1 实测为"缺失")。
          //   v10.0: 卡⑥关时上面的 fcTx 尚未读出, 这里补读一次(仅叠印命中才用到)。
          if (!CK.ik && ca) { try { fcTx = ca.fillColor; } catch (eFc2) { fcTx = null; } }
          fcTx = pfColorSnap(fcTx);   // v12.61
          try {
            var ovf = pfCharOvpFill(ca), ovs = pfCharOvpStroke(ca);
            // v12.17: 同图形侧 —— 没加叠印的单黑也要数出来(文字填充/描边各算一处)。
            //   ⚠ 填充与描边本来就是**各判各的**(一支叠印不影响另一支), 所以这里是两个独立的
            //     if/else, 不能合并成 `if (ovf || ovs) {...} else {...}`。
            if (ovf) {
              pfOvpAdd("text", "填充", fcTx, getSnip(), it);
            } else if (fcTx && pfIsK100Raw(fcTx)) {
              black.overprint.k100Todo++;
            }
            if (ovs) {
              // v8.6: 描边色只在真的命中叠印描边时才读(多数帧不描边, 这一读可省)
              scTx = getStrokeColor();   // v12.64
              pfOvpAdd("text", "描边", scTx, getSnip(), it);
            } else if (ca) {
              // 没开叠印描边 —— 先看这条描边是否真的存在(宽度>0), 再看它是不是单黑
              var swTx = 0; try { swTx = ca.strokeWeight; } catch (eSwT) { swTx = 0; }
              if (swTx > 0) {
                var scTx2 = getStrokeColor();   // v12.64
                if (scTx2 && pfIsK100Raw(scTx2)) black.overprint.k100Todo++;
              }
            }
          } catch (eOvp) {}
        }
        return;
      }
      if (tn === "PathItem") {
        if (!skipBleed) bleedOf(it, true);  // v5.25 出血先于配额;v10.0 剪枝子树跳过出血
        if (!underQuota("path")) { black.path.truncated = true; black.overprint.truncated = true; return; } // v10.35: 叠印同步挂截断
        var __ik = __pfNow();
        scanPathInk(it);
        __pfAdd("ink", __ik);
        return;
      }
      if (tn === "CompoundPathItem") {
        if (!skipBleed) bleedOf(it, true);  // v5.25 出血先于配额;v10.0 剪枝子树跳过出血
        if (!underQuota("compound")) { black.path.truncated = true; black.overprint.truncated = true; return; } // v10.35: 同上
        // ⚠ v11.82: 第 2 参**必须**传它自己 —— 见 scanPathInk 第 2 参说明。
        //   漏传 ⇒ 入池的成了 pathItems[0] 这个组件; 而组件不是可选中对象,
        //   塞进 doc.selection 与 v11.48 同类(原生层崩, try/catch 接不住)。
        var __ck = __pfNow();
        try { scanPathInk(it.pathItems[0], it); } catch (eC) {}
        __pfAdd("ink", __ck);
        // ⚠ v10.53(审查 A2, **待真机验证再动**): 复合路径的叠印口径目前**三处不一致** ——
        //   ① 这里(检查端)只读 pathItems[0] 这一个组件;
        //   ② 动作侧文档级循环(doc.compoundPathItems)把 CompoundPathItem 自身交给
        //      pfClrPath/pfRulePath —— 若该类型不暴露 fillOverprint/strokeOverprint,
        //      pfOvp* 的 try 兜底会让那一路**静默无效**(不报错, 也不清任何东西);
        //   ③ 符号下钻内(pfClrOvpIn / pfRuleInSym)又逐个组件处理。
        //   谁与 AI 真机的"叠印属性到底挂在复合路径还是各组件上"一致, 只能真机验证后统一;
        //   盲改会把"已清除 N 处"变成新的对不上账(数字与卡⑦ 不一致)。
        return;
      }
      if (tn === "MeshItem") {
        if (!skipBleed) bleedOf(it, false); // v5.25 出血先于配额;v10.0 剪枝子树跳过出血
        // v8.8: 网格对象只测出血、本来就没有自己的统计桶 ⇒ 这里没有可标记的 truncated，
        //   配额只起限速作用(与 SymbolItem 不同，那边是真把数字少算了)。
        underQuota("mesh");
        return;
      }
      if (tn === "SymbolItem") {
        if (!skipBleed) bleedOf(it, false); // v5.25 出血先于配额;v10.0 剪枝子树跳过出血
        // v8.8: 计数移到配额判断**之前** —— 原顺序在超配额后连"符号 N 个"这个数字本身
        //   也停止累加，面板数字被静默少算且无任何提示。配额只该截断"下钻扫描"。
        symbols.count++;
        // v11.39: 符号超配额也要同步挂上 text/path/overprint 的 truncated。
        if (!underQuota("symbol")) { symbols.truncated = true; fonts.truncated = true; black.path.truncated = true; black.overprint.truncated = true; return; }
        // v4.8: 下钻 Symbol 定义源,扫描内部对象(缺失字体/分辨率/油墨等)
        // 多个实例引用同一符号时会重复扫描(与"实际输出内容"口径一致);
        // 定义源不可访问时静默跳过,仅统计数量
        try {
          var symSrc = pfSymSource(it);   // v11.39: 与动作侧共用同一份下钻
          if (symSrc && symSrc.pageItems) {
            var symKids = symSrc.pageItems;
            var skLim = symKids.length; // v10.0: 长度外提
            // v11.81: 下钻期间记住**当前实例** —— 定义源里的对象不在画布上，
            //   入缓存必须换成实例（否则把定义源对象塞进 selection 是原生层崩溃）。
            //   ⚠ 出错也要复原 curSym，否则后续对象会被错记到这个实例上。
            var symPrev = curSym;
            curSym = it;
            var __st = __pfNow();
            // v12.60: 符号定义源里的对象**不算清理候选** —— pfJunkEach 从不下钻 SymbolItem,
            //   这里用 sym 计数抑制清单采集(否则同一符号的实例会被多记一遍)。
            if (PF_TX_INV) PF_TX_INV.sym++;
            try {
              for (var sk = 0; sk < skLim; sk++) visitItem(symKids[sk], depth + 1);
            } catch (eSK) {
              if (PF_TX_INV) PF_TX_INV.sym--;
              curSym = symPrev; throw eSK;
            }
            if (PF_TX_INV) PF_TX_INV.sym--;
            __pfAdd("sym", __st);
            curSym = symPrev;
            symbols.scanned++;
          }
        } catch (eSym) {}
        return;
      }
      if (tn === "RasterItem") {
        if (!skipBleed) bleedOf(it, false); // v5.25 出血先于配额;v10.0 剪枝子树跳过出血
        if (!underQuota("raster")) { reso.truncated = true; imgs.truncated = true; return; }
        imgs.embeddedCount++; // v5.7: 只统计可见的嵌入位图
        var embLb = embName(it, rasterIdx, "(嵌入位图" + (rasterIdx + 1) + ")");
        var __rt = __pfNow();
        resoCheck(it, embLb);
        __pfAdd("img", __rt);
        rasterIdx++;
        return;
      }
      // PlacedItem
      if (!skipBleed) bleedOf(it, false); // v5.25 出血先于配额;v10.0 剪枝子树跳过出血
      if (!underQuota("placed")) { reso.truncated = true; imgs.truncated = true; return; }
      var lkMissing = false;
      var fp = "";
      if (CK.im) { // v10.0: 卡④关 ⇒ 不读 file.exists、不进清单
        imgs.linkedCount++; // v5.7: 只统计可见的链接图(隐藏链接图不参与印刷,不计入)
        // v5.15: 源文件存在性——被移动/改名/未随包拷贝的链接 AI 输出时会用
        // 低清预览替代;仅 file.exists 明确为 false 才计缺失,读不到不算
        try { lkMissing = (it.file.exists === false); } catch (eEx2) {}
        if (lkMissing) imgs.missingCount++;
      }
      // 文件路径只读一次：前 5 个用于展示(v6.5: 50→5),同时取扩展名判断位图/矢量
      // v10.0: 卡④⑤都关 ⇒ 连路径都不读
      if (CK.im || CK.rs) { try { fp = String(it.file.fsName); } catch (e11) {} }
      if (CK.im && imgs.linked.length < SAMPLE_CAP) { // v10.43(P3-1): 硬编码 5 → SAMPLE_CAP
        // v10.10: it.name 包错 —— 这是全文件最后一处未包 try/catch 的属性读;
        //   单张链接图读名字失败不该拖垮整轮扫描(外层 catch 会把 res.ok 打成 false)。
        var nmB = "";
        try { nmB = String(it.name || ""); } catch (eNm) {}
        imgs.linked.push({ name: nmB || "(链接图)", file: fp || "(无法读取路径)", missing: lkMissing });
      }
      // 矢量链接(PDF/AI/EPS/SVG)没有有效分辨率：identity 矩阵会被算成
      // 72ppi 而误报"低于300ppi", 只跳过已知矢量(v3.6)。
      var extB = "";
      var dotB = fp.lastIndexOf(".");
      if (dotB >= 0) extB = fp.substring(dotB + 1).toLowerCase();
      var isVec = (extB === "ai" || extB === "ait" || extB === "pdf" || extB === "eps" ||
                   extB === "svg" || extB === "svgz");
      if (CK.rs && !isVec) { // v10.0: 卡⑤关 ⇒ 不去读 item.name/file 拼标签
        var __pt = __pfNow();
        resoCheck(it, imgName(it, "(链接图" + (placedIdx + 1) + ")"));
        __pfAdd("img", __pt);
      }
      placedIdx++;
    }

    // 图层：隐藏图层整层子树跳过(0 次对象读取);可见层先下钻子图层再遍历对象
    // v10.32: **同时承担隐藏图层统计**(合并自原 checkLayerVisible 的第二趟遍历)。
    function walkLayer(ly, depth) {
      if (depth > PF_MAX_DEPTH) return;
      // v11.90: 对照层整支跳过 —— 它是满版 300ppi 栅格, 扫进去会让卡④多一张"嵌入位图"、
      //   卡①读它的边界(空画板凭空有出血)、卡⑥/⑧ 把它的填充色收进"在用色"。
      //   放在**最前面**(连 hidden 分支都不进): 对照层不计入"隐藏图层"统计。
      if (pfIsAuxLayer(ly)) return;
      var hLayer = false;
      try { hLayer = (ly.visible === false); } catch (eLv) { sawHidden = true; if (PF_SW_INV) PF_SW_INV.cut = true; return; }
      if (hLayer) {
        sawHidden = true;
        // v12.60: 隐藏层的对象主遍历一个都不读, 但清理卡要算它们 ⇒ 只在本卡开时补记引用
        if (PF_TX_INV) { try { pfTxInvLayer(ly, 0); } catch (eTx1) { PF_TX_INV.cut = true; } }
        if (PF_SW_INV) { try { pfSwInvLayer(ly, 0); } catch (eSwL) { PF_SW_INV.cut = true; } }
        // v10.0: 卡②关 ⇒ 不计 hidden(与旧 checkLayerVisible 的 CK.hd 门控一致)
        if (CK.hd) tallyHiddenLayer(ly);
        // ⚠ 旧 checkLayerVisible 是"逐层独立判" —— 隐藏层**下面**的子层照样会被访问,
        //   若子层也隐藏, 那子层同样各计 1 层。这里必须把这棵子树继续走完(只统计、
        //   不遍历对象), 否则"隐藏层套隐藏子层"会相对旧口径少计 layerCount /
        //   hiddenLayerItems。⚠ 子树里的可见子层**不统计**(它本身不是隐藏层), 但其下
        //   若有隐藏层仍需计入 —— 故一律递归下探, 不做可见性剪枝。
        if (CK.hd) {
          try {
            var hSubs = ly.layers;
            var hLim = hSubs.length; // v10.0: 长度外提
            for (var hi = 0; hi < hLim; hi++) walkLayerHidden(hSubs[hi], depth + 1);
          } catch (eLsH) {}
        }
        return;
      }
      try {
        var subs = ly.layers;
        var sLim = subs.length; // v10.0: 长度外提
        for (var si = 0; si < sLim; si++) walkLayer(subs[si], depth + 1);
      } catch (eLs) { sawHidden = true; if (PF_SW_INV) PF_SW_INV.cut = true; }   // v8.1: 子图层读不到 ⇒ 不敢断言"无隐藏"
      try {
        var items = ly.pageItems;
        var iLim = items.length; // v10.0: 长度外提
        for (var ii = 0; ii < iLim; ii++) visitItem(items[ii], 0);
      } catch (eLi) { sawHidden = true; if (PF_SW_INV) PF_SW_INV.cut = true; }   // v8.1: 对象列表读不到 ⇒ 同上
    }

    // v10.32: 隐藏层子树专用下探 —— 只统计隐藏层、**不遍历对象、不做任何检查**
    //   (隐藏层内容本就不参与一切印刷检查)。与 walkLayer 的区别仅"不读 pageItems 内容"。
    function walkLayerHidden(ly, depth) {
      if (depth > PF_MAX_DEPTH) return;
      var hh = false;
      try { hh = (ly.visible === false); } catch (eLv2) { return; }
      // v10.33: 补 CK.hd 门控 —— 当前唯一调用点本就在 CK.hd 分支内,
      //   行为不变; 这里加上是防御：将来若在别处调它统计别的量, 不会绕过"卡②关即不统计"的口径。
      if (hh && CK.hd) tallyHiddenLayer(ly);
      try {
        var hs = ly.layers;
        var hsLim = hs.length; // v10.0: 长度外提
        for (var hsi = 0; hsi < hsLim; hsi++) walkLayerHidden(hs[hsi], depth + 1);
      } catch (eLs2) {}
    }
    // v12.66: 色板清单与本轮遍历同生共死 —— 只有卡⑧ 开着才采(关掉时零成本)
    if (CK.sw) pfSwInvStart();
    try {
      var topLayers = doc.layers;
      var tLim = topLayers.length; // v10.0: 长度外提
      for (var liW = 0; liW < tLim; liW++) walkLayer(topLayers[liW], 0);
    } catch (eW) { sawHidden = true; if (PF_SW_INV) PF_SW_INV.cut = true; }      // v8.1: 顶层图层读不到 ⇒ 同上(v12.66: 清单也不完整)

    mark("遍历");   // 主扫描(字体/油墨/图片/出血/清理候选清单都在这一趟里)
    // v12.60: 清单采集完成 —— 只要中途没发生读不到/深度超限, 就把它交给清理卡用
    if (PF_TX_INV) PF_TX_INV.ok = !PF_TX_INV.cut;
    // v12.66: 色板清单同样"中途没出事才算完整" —— cut 的判定与 pfUsedColorKeys 内部回退一致
    if (PF_SW_INV) PF_SW_INV.ok = !PF_SW_INV.cut;
    // ---------- 2a(迁移). 色板：用主遍历清单, 不再自己走树 ----------
    if (CK.sw) {
      // 同卡附带"未使用渐变/未使用图案"统计 —— v10.28: pfUsedColorKeys 只调一次,
      //   结果同时喂给 pfSwatchScan(usedPre)/渐变/图案/颜色组, 消除同轮双调(审计疑似2)。
      var usedOnce = null, usedFailed = false;
      try {
        // v12.66: 用主遍历清单(PF_SW_INV) —— 清单不完整时函数内部自己回退走树
        usedOnce = pfUsedColorKeys(doc, PF_SW_INV);
        if (!usedOnce || usedOnce.incomplete) usedFailed = true;
      } catch (eUO) { usedOnce = null; usedFailed = true; }
      swatchInfo = pfSwatchScan(doc, usedOnce);
      // v11.39: 采集失败要说出来。原来 usedOnce=null 时 pfSwatchScan / 渐变 / 图案
      //   各自**再跑一遍**全文档遍历, 再失败就各自 catch 成 {0,0,0} —— 卡⑧ 显示"0 个色板 /
      //   没有未使用渐变", 和"文档真的很干净"完全同形, 用户无从分辨。挂一个失败位给前端换文案。
      if (usedFailed && swatchInfo) swatchInfo.usedFailed = true;
      res.swatch = swatchInfo;
      // 采集失败时不再跑渐变/图案 —— 它们只会再失败两次、再各自兜成 0, 纯浪费一次全文档遍历
      if (!usedFailed) {
        res.gradient = pfGradientScan(doc, usedOnce);
        res.pattern = pfPatternScan(doc, usedOnce);
        // v11.56: 任一类统计局部失败都让卡⑧进入"统计失败", 不能只报另外两类的绿字。
        if ((res.gradient && res.gradient.usedFailed) ||
            (res.pattern && res.pattern.usedFailed)) {
          swatchInfo.usedFailed = true;
        }
      }
      // 颜色组统计(读不到 swatchGroups 时 supported=false, 前端自动隐藏该行)
      //   v11.1(审查 ⑦): 不再传 usedOnce —— 该入参在函数内从未使用。
      res.swatchGroup = pfSwatchGroupScan(doc);
    }
    mark("色板");
    PF_SW_INV = null;   // 用完即弃 —— 绝不让本轮清单漏到下一次删除/下一轮检查
    // ---------- 2a2(迁移). 清理：在清单上跑判定, 不再自己走树 ----------
    if (CK.tx) {
      res.cleanup = pfCleanupScan(doc, PF_LOC_SCAN ? PF_LOC_SCAN.c9 : null, PF_TX_INV);
    }
    mark("清理");
    PF_TX_INV = null;   // 用完即弃 —— 绝不让本轮快照漏到下一次删除/下一轮检查
    // v12.58: 遍历内部的五个桶 + 结构开销(遍历总时长 - 五个桶)
    if (PF_TIMING) {
      var __walkMs = 0;
      try { __walkMs = __ms[__ms.length - 1][1] - (__ms.length > 1 ? __ms[__ms.length - 2][1] : 0); } catch (eWM) {}
      var __sumSub = __sub.bleed + __sub.text + __sub.ink + __sub.img + __sub.sym;
      res.sub = [
        ["出血", __sub.bleed], ["文字", __sub.text], ["图形油墨", __sub.ink],
        ["图片", __sub.img], ["符号", __sub.sym],
        ["结构", __walkMs - __sumSub > 0 ? __walkMs - __sumSub : 0]
      ];
    }

    // ---------- v5.21: 隐藏文字统计 ----------
    // 树遍历跳过隐藏子树(提速优化),隐藏文字因此不进 totalText/缺失检测;
    // 这里用 doc.textFrames 文档级全集(含隐藏层/隐藏对象/锁定,符号内文字不在
    // 其中)单独补一遍：隐藏帧计数,字体名并入涉及字体与缺失检测。
    var hiddenText = { count: 0, missingCount: 0, mixed: 0, unreadable: 0, truncated: false, cap: PF_TH_DEF.htCap };
    // v13.24: 记录仅可见文字里出现的字体名，供一键转曲未勾「显示全部」时区分隐藏来源缺字。
    var __visFontMap = {};
    for (var vfN = 0; vfN < fonts.names.length; vfN++) __visFontMap[fonts.names[vfN]] = true;
    // v8.1: 前置门控 —— 主遍历只要遇到过一个隐藏节点(隐藏图层/隐藏组/隐藏对象),
    //   才可能存在"隐藏文字";一个都没遇到时隐藏文字必然为 0,于是这次"文档级 textFrames
    //   全量扫描(封顶 500 帧,每帧还都要沿 parent 链判可见性)"可以整段跳过。
    //   ⚠ 只要有任何读取异常都置 sawHidden=true,宁可多扫不多漏(见 walkLayer/visitItem)。
    if (sawHidden && CK.ft) { // v10.0: 卡③关 ⇒ 隐藏文字(字体)补扫整段跳过
      try {
        var dtfsAll = doc.textFrames;
        // v10.39: 封顶值改读 PF_TH_DEF.htCap —— 与前端"仅统计前 N 个"同一真源
        var capHT = dtfsAll.length > PF_TH_DEF.htCap ? PF_TH_DEF.htCap : dtfsAll.length;
        for (var ht = 0; ht < capHT; ht++) {
          var tfH = dtfsAll[ht];
          var visH = true;
          try {
            var blkH = pfBlockInfo(tfH);
            // v11.39: 用聚合位 hidden, 不再看 reason。
            if (blkH && blkH.hidden) visH = false;
          } catch (eBkH) {}
          if (visH) continue;
          var fiH = pfTfFontInfo(tfH);
          if (fiH.empty) continue;
          hiddenText.count++;
          if (fiH.unreadable) hiddenText.unreadable++;
          var hNames = fiH.names || (fiH.name ? [fiH.name] : []);
          for (var hni = 0; hni < hNames.length; hni++) {
            var fnH = hNames[hni];
            if (!fnH) continue;
            if (!seen[fnH]) { seen[fnH] = true; fonts.names.push(fnH); }
            // 门控与主检测一致：字体表整体不可用时 pfIsFontMissing 对任何名字都返回 true
            if ((__pfProbeOn || __pfSysFontsReady) && pfIsFontMissing(fnH)) hiddenText.missingCount++;
          }
        }
        if (dtfsAll.length > capHT) hiddenText.truncated = true;
      } catch (eHT) {}
    }

    // ---------- 扫描后处理：缺失字体 / 结果挂载 ----------
    // 检测缺失字体：与系统字体表对比(表已缓存于全局 __pfSysFonts,跨检查复用)
    try {
      var missMap = {};
      // v8.5: 门控改为"探测已启用 或 全表快照可用" —— 按需探测模式不建全表,
      //   旧门控(__pfSysFontsReady)会恒为 false ⇒ 缺失检测会整体失效。
      if (__pfProbeOn || (typeof __pfSysFontsReady !== "undefined" && __pfSysFontsReady)) {
        for (var mfi = 0; mfi < fonts.names.length; mfi++) {
          var n = fonts.names[mfi];
          if (n && pfIsFontMissing(n)) missMap[n] = true;
        }
      }
      for (var mk in missMap) fonts.missingFonts.push(mk);
      fonts.missingFonts.sort(); // v5.6/B4: 固定字母序,同一文档每次检查列表顺序一致
      // v13.24: 另给一份「仅可见文字来源」的缺字体清单，供转曲前确认区分隐藏文字缺字。
      var __visMissList = [];
      for (var vmfi = 0; vmfi < fonts.missingFonts.length; vmfi++) {
        var vmfn = fonts.missingFonts[vmfi];
        if (__visFontMap[vmfn]) __visMissList.push(vmfn);
      }
      fonts.visibleMissingFonts = __visMissList;
      // v12.74: 把"用了缺失字体"的帧倒进 ③ 的 miss 池 —— 名字来自同一张 missMap，与定位端同源。
      if (PF_LOC_SCAN) {
        var c3m = PF_LOC_SCAN.c3;
        for (var mn in missMap) {
          var mb = c3m.byName[mn];
          if (!mb) continue;
          for (var mbi = 0; mbi < mb.length; mbi++) pfC3Push(c3m.miss, mb[mbi]);
        }
        c3m.byName = null;                                        // 桶只是中转，用完释放
        if (fonts.truncated || overset.truncated) c3m.cut = true;  // 本轮没扫全 ⇒ 缓存作废
        try { c3m.n = doc.textFrames.length; } catch (eC3n2) { c3m.cut = true; }
      }
    } catch (eMiss) {}
    // v5.16: v5.10~v5.12 的诊断量(res.fontDiag/文档级扫描/命中明细)已随根因
    // 确诊(占位条目)整体移除,检查耗时回到 v5.9 水平;占位条目过滤(pfIsFontMissing)保留。
    fonts.outlined = (fonts.totalText === 0);
    // v12.29: XMP 交叉校验 —— Illustrator 自己把"有没有可见叠印"写进文档元数据
    //   <xmpTPg:HasVisibleOverprint>。拿它跟我们的扫描结果对账：标记说有、我们扫出 0 处,
    //   说明叠印这条链路可能整条失效(属性名不对/口径错) —— 这种"看着在查其实查不出"必须让用户看见。
    //   ⚠ **只校验不短路**: 卡⑦ 的 k100Todo(没加叠印的单黑)恰恰在全文档无叠印时才有意义,
    //     用 XMP 短路会把它归零(那正是 v12.17 要的功能)。提速收益远小于漏报风险, 故不短路。
    //   ⚠ 标签三态要分开：True / False / 没有该标签(未保存或老文档) —— 后者不表态, 不下发。
    if (CK.ov) {
      try {
        var xsOvp = docXmp();
        if (xsOvp) {
          if (xsOvp.indexOf("<xmpTPg:HasVisibleOverprint>True</xmpTPg:HasVisibleOverprint>") > -1) black.ovpXmp = true;
          else if (xsOvp.indexOf("<xmpTPg:HasVisibleOverprint>False</xmpTPg:HasVisibleOverprint>") > -1) black.ovpXmp = false;
        }
      } catch (eXOvp) {}
    }
    res.fonts = fonts;
    res.black = black;
    // v8.1: 链接图范围统计已移出主流程 —— 旧版这里每轮都跑一次 pfCountAllLinks(doc)
    //       (全文档 placedItems 遍历 + 逐项沿 parent 链判隐藏),但它只服务"一键嵌入"的
    //       确认框,用户极少点。现改为点"嵌入"时按需调用 pfLinkScope()(见文件末尾)。
    res.images = imgs;
    res.resolution = reso;
    res.symbols = symbols;
    res.tiny = tiny; // v5.15: 极小字号统计
    res.overset = overset; // v12.29: 文本溢出统计
    res.hiddenText = hiddenText; // v5.21: 隐藏文字统计

    // 实际出血汇总：每个画板独立判定;v4.2 起空画板也判定(按 0 出血计入"不足")
    bleed.supported = true;
    for (var bs = 0; bs < abBleed.length; bs++) {
      var stB = abBleed[bs];
      var shortEdges = [];
      // 收集不足边：实测出血 < 3mm(含 v4.1 的 0.05mm 容差,防 8.5pt=2.9986mm 误报)
      var pushShort = function (edge, pt) {
        if (pt * PT2MM < BLEED_MIN_MM - 0.05) shortEdges.push({ edge: edge, mm: pfRound(pt * PT2MM) });
      };
      if (stB.hasContent) {
        pushShort("上", stB.top);
        pushShort("下", stB.bottom);
        pushShort("左", stB.left);
        pushShort("右", stB.right);
      } else {
        // v4.2: 空画板四方向出血为 0,全部不足
        shortEdges = [{ edge: "上", mm: 0 }, { edge: "下", mm: 0 }, { edge: "左", mm: 0 }, { edge: "右", mm: 0 }];
      }
      var isInsufficient = shortEdges.length > 0;
      // 最差边(兜底展示用): 不足边中数值最小的一条
      var worstEdge = "";
      var worstMm = Infinity;
      for (var we = 0; we < shortEdges.length; we++) {
        if (shortEdges[we].mm < worstMm) { worstMm = shortEdges[we].mm; worstEdge = shortEdges[we].edge; }
      }
      var minPt = Math.min(stB.top, stB.bottom, stB.left, stB.right); // 四边最小(pt)
      bleed.artboards.push({
        name: boards[bs].name,
        top: pfRound(stB.top * PT2MM), bottom: pfRound(stB.bottom * PT2MM),
        left: pfRound(stB.left * PT2MM), right: pfRound(stB.right * PT2MM),
        minMm: pfRound(minPt * PT2MM),
        hasContent: stB.hasContent,
        worstEdge: worstEdge,
        shortEdges: shortEdges,   // v4.5: 该画板所有 <3mm 的边 [{edge, mm}]
        insufficient: isInsufficient
      });
    }
    res.bleed = bleed;

    // v11.81: 扫描完整走完才给定位缓存盖章。中途抛错落到下面的外层 catch 时,
    //   缓存是半成品(某些卡没扫完) —— 拿它定位会漏对象、回报的数字偏小,
    //   不如让定位端回落旧路径重算一遍。
    if (PF_LOC_SCAN) { try { PF_LOC_SCAN.ready = true; } catch (eLcR) {} }
    mark("后处理");
    if (PF_TIMING) res.ms = __ms;

    return pfReturn(res);
  } catch (err) {
    res.ok = false;
    res.error = "检查过程出错：" + String(err);
    try { res.ms = __ms; } catch (eMS) {}
    return pfReturn(res);
  }
}

// 系统保留色板名(永不删除)
// ⚠ v0.2 修复(真机 bug): 名字随 Illustrator 界面语言变化 —— 中文版返回的是
//   「[无]/[套版色]/[黑色]/[纸色]」, 英文版才是 [None]/[Registration]/[Black]/[White]。
//   现改为**中英双名 + 类型判定**三保险:
//     ① 名字白名单(中英各一套)
//     ② Registration 类型判定(套版色有 !swatchType 或 swatchType === "REGISTRATION")
//     ③ 保留规律：系统四项目录固定排在最前 4 个(index 0..3), 用下标兜底
//   ⚠ 下标兜底只在前面已按名字/类型判定过、且位置确实落在前 4 时才用 —— 不盲信下标。
var PF_SYS_NAMES = {
  "[None]": 1, "[无]": 1,
  "[Registration]": 1, "[套版色]": 1,
  "[Black]": 1, "[黑色]": 1, "[黑]": 1,
  "[White]": 1, "[纸色]": 1, "[白色]": 1
};

function pfIsSystemSwatch(sw, idx) {
  // ① 名字白名单(中英双名)
  try { if (PF_SYS_NAMES[sw.name]) return true; } catch (e0) {}
  // ② 类型判定：套版色在所有语言下都是 REGISTRATION
  try {
    var st = sw.swatchType;
    // SwatchType.REGISTRATION == 3 (但不同版本枚举值可能不同, 故同时认字符串)
    if (st !== undefined && st !== null) {
      if (String(st) === "3" || String(st).toUpperCase() === "REGISTRATION") return true;
    }
  } catch (e1) {}
  // ③ 下标兜底：系统四项恒为前 4 个 —— 名字读失败时仍能保住
  if (idx !== undefined && idx !== null && idx < 4) return true;
  return false;
}

// 颜色 -> 归一化键(色值匹配用; 专色走名字, 单列)
// ⚠ v0.2 修复(真机 bug): 原用 pfRound()(一位小数)**精确相等**做键 ——
//   色板里的 C15 M100 Y90 K10 与对象上的同色, 只要浮点尾数差 0.0001,
//   拼出的键就不同 ⇒ 在用色板被判成"未使用"。

// 把颜色拆成可比较的分量对象(供容差匹配用)
//   返回 { t:"cmyk"|"rgb"|"gray", v:[...] } 或 null
function pfColorParts(c) {
  if (!c) return null;
  var t = "";
  try { t = c.typename; } catch (e) { return null; }
  try {
    if (t === "CMYKColor") return { t: "cmyk", v: [c.cyan, c.magenta, c.yellow, c.black] };
    if (t === "RGBColor") return { t: "rgb", v: [c.red, c.green, c.blue] };
    if (t === "GrayColor") return { t: "gray", v: [c.gray] };
  } catch (e2) { return null; }
  return null;
}

// 两个颜色是否"相同"(容差 EPS: 各分量差 <= EPS)
//   v0.2: 真机上色板色与对象色可能有微小浮点差, 精确相等会漏判 ⇒ 改用容差。
var PF_COLOR_EPS = 0.5;   // 分量容差(0~100 制), 0.5 足以吸收浮点噪声又不误判相邻色
// v11.39: 颜色收集上限提到常量 —— 原先判定处写死两次(1831/1836)、
//   两句拒绝删除的文案里又各写死一次(2056/2223), 改一处必漏三处。
//   文案改成拼接本常量, 五处从此同一真源。
var PF_COLOR_CAP = 5000;

// 左侧已分解版的"颜色相同"判定 —— 供 pfSwatchUsed 的 usedColors 循环
//   复用同一份分解结果。色板色是固定的, 不这样做的话 N 次比对就要白解析 N 遍。
//   v11.73: 原 pfColorSame(a, b) 已随调用者一起删除(它每次对两侧现分解, 只剩这里这一种用法)。
function pfColorSameParts(pa, b) {
  if (!pa) return false;
  var pb = pfColorParts(b);
  if (!pb) return false;
  if (pa.t !== pb.t) return false;
  if (pa.v.length !== pb.v.length) return false;
  for (var i = 0; i < pa.v.length; i++) {
    if (Math.abs(pa.v[i] - pb.v[i]) > PF_COLOR_EPS) return false;
  }
  return true;
}
// v12.61(性能): 两侧**都已是分解结果**时的纯比较 —— 一次跨桥读都没有。
//   判据与 pfColorSameParts 逐条相同(类型 / 分量个数 / 逐分量容差), 只是不再现场分解 b。
function pfColorSamePartsPre(pa, pb) {
  if (!pa || !pb) return false;
  if (pa.t !== pb.t) return false;
  if (pa.v.length !== pb.v.length) return false;
  for (var i = 0; i < pa.v.length; i++) {
    if (Math.abs(pa.v[i] - pb.v[i]) > PF_COLOR_EPS) return false;
  }
  return true;
}

// 色板 -> 判断"是否在用"
function pfSwatchUsed(sw, usedNames, usedColors, usedParts) {
  try { if (pfIsSystemSwatch(sw)) return true; } catch (eS) {}
  var nm = "";
  try { nm = sw.name; } catch (e0) { return true; }   // 读不到名字：保守当在用(不误删)
  // v12.63(性能): 色板的颜色对象只跨桥读一次 —— 原实现 sw.color 在本函数里读了 4 次
  //   (typename / spot / pattern / 赋给 sc)。色板多、又每轮重扫, 白读都是几千次起。
  //   ⚠ 读不到时 swc 保持 null ⇒ 下面 swc.typename 照旧抛 ⇒ tn 为空 ⇒ 落进"名字兜底"
  //     那一支 return true。与改前逐字一致(原实现也是 sw.color 抛 ⇒ tn 空 ⇒ 保守留)。
  var swc = null;
  try { swc = sw.color; } catch (eSwc) { swc = null; }
  var tn = "";
  try { tn = swc.typename; } catch (e1) {}
  // ① 专色：名字匹配
  if (tn === "SpotColor") {
    if (usedNames["SPOTNAME:" + nm]) return true;
    try {
      var spW = swc.spot;
      var sn = spW ? spW.name : null;
      if (sn && usedNames["SPOTNAME:" + sn]) return true;
    } catch (e2) {}
    return false;
  }
  // 图案色：按名字(与 pfUsedColorKeys ④ 的登记一致)
  if (tn === "PatternColor") {
    try {
      var ptW = swc.pattern;
      var pn = ptW ? ptW.name : null;
      if (pn && usedNames["PATT:" + pn]) return true;
    } catch (e3) {}
    return false;
  }
  // 渐变/其它：名字兜底(无法安全按色值判)
  if (tn !== "CMYKColor" && tn !== "RGBColor" && tn !== "GrayColor") return true;
  // ② 印刷色：容差匹配颜色列表
  var sc = swc;
  // v10.43: 分解结果外提到循环外 —— sw.color 是固定的, 原实现每次循环
  //   都重新分解一遍, usedColors 有几百个时就白解析几百遍。
  var paSc = null;
  try { paSc = pfColorParts(sc); } catch (e5) { paSc = null; }
  // v11.56: 色值解析失败必须**保守当在用**。旧实现返回 false(未使用), 在损坏文档或
  //   宿主瞬时异常时会把仍在使用的色板直接送进 remove()。
  if (!paSc) return true;
  // v12.61(性能): 给了预分解结果(usedParts, 与 usedColors 等长)就走纯比较 ——
  //   老实现每次比对都要把 usedColors[i] 重新跨桥分解一遍(typename + 四个分量),
  //   色板数 × 已用色数 一乘就是几万次跨桥读。不传 parts 时行为与今天逐字一致。
  var usePre = !!(usedParts && usedParts.length === usedColors.length);
  for (var i = 0; i < usedColors.length; i++) {
    if (usePre ? pfColorSamePartsPre(paSc, usedParts[i]) : pfColorSameParts(paSc, usedColors[i])) return true;
  }
  return false;
}

// 收集整个文档"实际被使用"的东西 —— 含隐藏/锁定(见上方口径说明)
//   返回 { names: {key:1}, colors: [颜色对象...] }
//     ⚠ 旧 v0.2 把图案"整类按在用放行"是**保守兜底**(当时图案内部色无法可靠遍历);
//       本次改为**精确认定** —— 只有真正被对象引用的图案才算在用, 未被引用者可删。
// v12.66: 第 2 参 inv = 主遍历清单; 缺省/不完整时自己走树(与旧行为逐字相同)。
//   ⚠ 动作侧(pfClearUnusedSwatches / 渐变 / 图案)仍传单参 —— 那些是用户点击时的独立调用,
//     中途可能改过文档, 绝不能用上一轮检查的快照(与 pfCleanup 同一条铁律)。
function pfUsedColorKeys(doc, inv) {
  var names = {};      // 专色名(SPOTNAME:) / 图案引用(PATT:) / 渐变引用(GRAD:)
  var colors = [];     // 印刷色对象列表(容差匹配用)
  // v12.61: 与 colors **等长**的预分解结果(采集时顺手算好, 零额外跨桥读) ——
  //   采集失败的条目为 null(与 pfColorParts 读失败返 null 同一个含义：永不匹配)。
  var parts = [];
  var colorSeen = 0;   // 已登记的**不同色值**数(去重后), 防列表爆炸(大文档)
  // v11.1(审查 ④): 颜色去重键表 —— 原来 colorSeen 数的是"对象个数"且不去重:
  //   一张图里 5000 个对象都用同一个 K100, 旧写法会在第 4001 个对象上就把
  //   colorTruncated 置真 ⇒ 色板删除动作整体拒绝执行, 而实际上全文只用到 1 种颜色。
  //   现在按**完全相同的色值**去重(键用原始分量拼, 不做四舍五入):
  //     ⚠ 不能用量化键(Math.round 到整数): 两个色值四舍五入后同键但实际
  //       相差近 1.0, 而判定容差只有 0.5 —— 去重会误删"能匹配上色板"的那一个,
  //       反而制造误删。用原始分量拼键, 只有真·同色才合并, 匹配语义零变化。
  var colorKeys = {};
  // v11.56: 采集不完整标记。任一关键颜色读取/遍历失败都置真, 删除动作据此整体拒绝。
  //   旧实现只在整个文档"一个颜色都没收到"时拦, 局部失败仍继续删 ⇒ 可能误删。
  var incomplete = false;
  function markIncomplete() { incomplete = true; }
  // v0.5.2: 成功遍历到的**顶层对象数**(不含子层下钻的重复计数)。
  var objCount = 0;
  // v10.28: 颜色收集触顶标志(5000 上限) —— 触顶时删除动作拒绝执行,
  //   防止"没收集到的颜色对应色板被误判为未使用"而误删(审计疑似4)。
  //   v11.1: 上限的计量单位由"对象数"改为"不同色值数"(见上 colorKeys)。
  var colorTruncated = false;

  // v0.5: 按名字登记一个渐变/图案引用(供"未使用渐变/图案"判定)
  function markGradRef(g) {
    try { if (g && g.name) names["GRAD:" + g.name] = 1; else markIncomplete(); }
    catch (eGR) { markIncomplete(); }
  }
  function markPattRef(p) {
    try { if (p && p.name) names["PATT:" + p.name] = 1; else markIncomplete(); }
    catch (ePR) { markIncomplete(); }
  }

  function mark(c) {
    if (!c) return;
    var t = "";
    try { t = c.typename; } catch (e) { markIncomplete(); return; }
    if (t === "SpotColor") {
      // v12.63(性能): spot / spot.name 各只读一次(原各 2 次) —— 色板采集对每个对象都要走这一支
      try {
        var spm = c.spot;
        var spn = spm ? spm.name : null;
        if (spn) names["SPOTNAME:" + spn] = 1; else markIncomplete();
      }
      catch (eSP) { markIncomplete(); }
      return;
    }
    if (t === "PatternColor") {
      // v0.5: 图案色被对象引用 ⇒ 该图案在用(记 PATT:name)
      try { markPattRef(c.pattern); } catch (ePT) { markIncomplete(); }
      return;
    }
    if (t === "GradientColor") {
      // v0.5: 渐变被对象引用 ⇒ 该渐变在用(记 GRAD:name)
      try { markGradRef(c.gradient); } catch (eGD0) { markIncomplete(); }
      // 渐变：展开色标(色标里的专色/印刷色都要保住)
      try {
        var stops = c.gradient.gradientStops;
        for (var s = 0; s < stops.length; s++) { try { mark(stops[s].color); } catch (eGs) { markIncomplete(); } }
      } catch (eG) { markIncomplete(); }
      return;
    }
    if (t === "CMYKColor" || t === "RGBColor" || t === "GrayColor") {
      // v11.1(审查 ④): 先按原始分量拼键去重(键取不到时退回"逐对象登记", 宁多不少)
      var ck = "", pv = null;
      try {
        // v12.61: 四个分量各读一次, 同时拼去重键与预分解结果 —— 读取次数与旧实现相同
        if (t === "CMYKColor") {
          var v0 = c.cyan, v1 = c.magenta, v2 = c.yellow, v3 = c.black;
          ck = "C" + v0 + "," + v1 + "," + v2 + "," + v3;
          pv = { t: "cmyk", v: [v0, v1, v2, v3] };
        } else if (t === "RGBColor") {
          var r0 = c.red, r1 = c.green, r2 = c.blue;
          ck = "R" + r0 + "," + r1 + "," + r2;
          pv = { t: "rgb", v: [r0, r1, r2] };
        } else {
          var g0 = c.gray;
          ck = "G" + g0;
          pv = { t: "gray", v: [g0] };
        }
      } catch (eCK) { ck = ""; pv = null; }
      if (ck !== "") {
        if (colorKeys[ck]) return;                       // 完全同色：已在列表里, 不重复登记
        if (colorSeen >= PF_COLOR_CAP) { colorTruncated = true; return; }
        colorKeys[ck] = 1;
        colorSeen++;
        colors.push(c); parts.push(pv);
      } else {
        // v11.56: 分量读不出来时仍登记对象兜底, 同时标记采集不完整(禁止删除)。
        markIncomplete();
        if (colorSeen < PF_COLOR_CAP) { colors.push(c); parts.push(null); colorSeen++; } else { colorTruncated = true; }
      }
      return;
    }
    // NoColor / 其它：不需要登记
  }

  // v11.56: 文字颜色按**字符属性区间**采集, 避免混合文字/局部专色被整帧读取失败吞掉。
  //   读取失败一律 markIncomplete —— 宁可本轮不删色板, 也不能猜"未使用"。
  function collectTextColors(tf) {
    var tr = null;
    try { tr = tf.textRange; } catch (eTr) { markIncomplete(); return; }
    var ranges = null;
    try { ranges = tf.textRanges; } catch (eRanges) { ranges = null; }
    if (ranges && typeof ranges.length === "number" && ranges.length > 0) {
      var got = 0;
      for (var ri = 0; ri < ranges.length; ri++) {
        try {
          var rca = ranges[ri].characterAttributes;
          mark(rca.fillColor); mark(rca.strokeColor);
          got++;
        } catch (eRca) { markIncomplete(); }
      }
      if (got > 0) return;
    }
    // 兼容没有 textRanges 的旧宿主 / 空文本：退回整帧属性。
    try {
      var ca = tr.characterAttributes;
      mark(ca.fillColor); mark(ca.strokeColor);
    } catch (eCa) { markIncomplete(); }
  }

  // 逐对象收色：覆盖 PathItem / CompoundPathItem / GroupItem / RasterItem / PlacedItem
  // v12.64: 第 4 参 inSym = 本对象是否在**符号定义源**里(只有那里 ② 那趟看不到, 见下方注释)
  // v12.66: "只读对象自身"的取色 —— 递归趟(collectItem)与清单消费共用同一份,
  //   保证两条路的取色语义逐字相同(等价性测试能对上账的前提)。
  function colorOfItem(it, tn) {
    // v11.1: 这些类型理论上都带填充/描边; 只有它们读取失败才算"采集不完整",
    //   避免插件对象等本来就没有颜色属性的类型把删除动作永久锁死。
    var colorCapable = (tn === "PathItem" || tn === "CompoundPathItem" || tn === "GroupItem" ||
                        tn === "RasterItem" || tn === "PlacedItem" || tn === "TextFrame" ||
                        tn === "MeshItem");
    // 填充 / 描边(这些属性对 Path/CompoundPath/Group/Raster/Placed 大多可用)
    var cFill = null, cStrk = null;
    try { cFill = it.fillColor; } catch (eF0) { cFill = null; if (colorCapable) markIncomplete(); }
    try { cStrk = it.strokeColor; } catch (eS0) { cStrk = null; if (colorCapable) markIncomplete(); }
    try { if (it.filled !== false) mark(cFill); } catch (e1) { if (colorCapable) markIncomplete(); }
    try { if (it.stroked === true) mark(cStrk); } catch (e2) { if (colorCapable) markIncomplete(); }
    // v0.5: 图案填充的"图案"句柄有时只能从 fillColor.pattern 读 —— 已在 mark() 内处理;
    //   另补一层 .pattern 直读(个别对象 filled 标志不可靠时兜底)
    try { if (cFill && cFill.typename === "PatternColor") markPattRef(cFill.pattern); } catch (eP1) {}
    try { if (cStrk && cStrk.typename === "PatternColor") markPattRef(cStrk.pattern); } catch (eP2) {}
  }

  function collectItem(it, depth, countTop, inSym) {
    // v10.60: 深度上限 20 -> 64, 与主扫描(visitItem / walkLayer / walkLayerHidden)
    //   同档。旧值 20 会让"第 21 层以上组内的颜色"登记不到 ⇒ 仍在用的色板可能被判
    //   "未使用"而误删(主扫描那边却统计得到 ⇒ 两侧对不上账)。统一 64 后同深同查。
    if (depth > PF_MAX_DEPTH) { markIncomplete(); return; }
    var tn = "";
    try { tn = it.typename; } catch (eT) { markIncomplete(); return; }
    // v0.5.2: 只统计"顶层"对象(画板/图层直接持有的), 子层下钻不重复计数
    if (countTop) objCount++;

    colorOfItem(it, tn);   // 填充 / 描边 / 图案兜底(v12.66 抽成共用件)
    // v11.56: 符号定义源/组内的文字也要按字符区间采色。
    // v12.64(性能): 但**普通文本帧只走 ② 那一趟就够了** —— doc.textFrames 是文档级扁平表,
    //   ② 已经把每一个帧(含组内嵌套、含隐藏)都过一遍;这里再采一次等于同一帧的 textRanges
    //   逐段跑两遍。色板段 0.9s 里这是最贵的一笔(每段一次 characterAttributes 跨桥)。
    //   ⚠ 唯一不能省的是**符号定义源里的文本帧**: 定义源不在 doc.textFrames 里, ② 看不到它
    //     (v11.56 的原始动机), 漏了就会把"只被符号定义引用的专色/渐变色标"判成未使用 ⇒ 误删。
    //     故递归进 SymbolItem 时置 inSym, 组/复合路径往下原样传。
    //   ⚠ 帧自身的 fillColor/strokeColor 与 pattern 兜底仍在下面照常做(两边取并集, 结果不变)。
    if (tn === "TextFrame" && inSym === true) collectTextColors(it);

    // 下钻子对象
    try {
      if (tn === "GroupItem") {
        var gi = it.pageItems;
        for (var g = 0; g < gi.length; g++) collectItem(gi[g], depth + 1, false, inSym);
      } else if (tn === "CompoundPathItem") {
        var ci = it.pathItems;
        for (var c2 = 0; c2 < ci.length; c2++) collectItem(ci[c2], depth + 1, false, inSym);
      } else if (tn === "SymbolItem") {
        // v11.54: **已放置的符号实例**要下钻定义源。
        //   ⚠ 与下面 ⑤ 的"忽略符号"不矛盾：那条忽略的是 **doc.symbols 整个符号库**
        //     (新建文档自带的默认符号, 其 CMYK 默认色会把默认色板全判成"在用")。
        //   ⚠ 同一符号的多个实例会各自下钻一遍：颜色按色值去重(pfUsedColorKeys 的
        //     colorKeys), 重复登记无副作用; 符号内再套符号由 depth 上限兜住。
        var ssym = null;
        try { ssym = pfSymSource(it); } catch (eS2) { ssym = null; }
        if (ssym && ssym.pageItems) {
          var spi = ssym.pageItems;
          for (var sp = 0; sp < spi.length; sp++) collectItem(spi[sp], depth + 1, false, true);
        } else {
          markIncomplete();
        }
      }
    } catch (eD) { markIncomplete(); }
  }

  function walkLayers(lyrs, depth) {
    // v10.60: 同 collectItem —— 20 -> 64, 与主扫描统一。
    if (depth > PF_MAX_DEPTH) { markIncomplete(); return; }
    for (var i = 0; i < lyrs.length; i++) {
      var ly = lyrs[i];
      // v11.90: 对照层不收色 —— 否则它那张栅格的 fillColor 会变成"在用色",
      //   未使用色板的判定随之偏移(该删的删不掉)。
      if (pfIsAuxLayer(ly)) continue;
      try {
        var items = ly.pageItems;
        for (var j = 0; j < items.length; j++) collectItem(items[j], 0, true);
      } catch (eL) { markIncomplete(); }
      try { var subs = ly.layers; if (subs && subs.length) walkLayers(subs, depth + 1); }
      catch (eL2) { markIncomplete(); }
    }
  }
  // v12.66: 清单是**平表**(主遍历已下钻过), 所以这里只读"对象自身"的填充/描边, 不再递归
  //   —— 递归会造成同一对象读两遍。两处必须补下钻的例外:
  //     ① CompoundPathItem 的组件(pathItems): 主遍历不读, 而旧实现逐个组件采色 ⇒ 这里补;
  //     ② SymbolItem 的定义源：main 不下钻, 且唯一下钻点在这里带 inSym=true,
  //        定义源里的文本帧才会走"字符区间采色"(v11.56 的原始动机)。
  //   ⚠ 文本帧整类跳过 —— 字符区间仍由下面 ② doc.textFrames 那趟统一采(v12.64 的结论)。
  if (inv && inv.ok && inv.items) {
    var list = inv.items, ln = list.length;
    for (var li = 0; li < ln; li++) {
      var lo = list[li], ltn = "";
      try { ltn = lo.typename; } catch (eLT) { markIncomplete(); continue; }
      if (ltn === "TextFrame") continue;
      colorOfItem(lo, ltn);
      if (ltn === "CompoundPathItem") {
        try {
          var lc = lo.pathItems, lcl = lc.length;
          for (var lci = 0; lci < lcl; lci++) collectItem(lc[lci], 1, false, false);
        } catch (eLC) { markIncomplete(); }
      } else if (ltn === "SymbolItem") {
        var lsym = null;
        try { lsym = pfSymSource(lo); } catch (eLSy) { lsym = null; }
        if (lsym && lsym.pageItems) {
          var lpi = lsym.pageItems, lpl = lpi.length;
          for (var lpj = 0; lpj < lpl; lpj++) collectItem(lpi[lpj], 1, false, true);
        } else { markIncomplete(); }
      }
    }
    // objCount 只服务"整份文档一个对象都没有"这道安全闸(见 pfClearUnusedSwatches 的 objCnt0 判定),
    //   平表长度足以代表"有对象"; 不再区分顶层/嵌套。
    objCount += ln;
  } else {
    // 清单缺失 / 中途读不到 / 深度超限 / 触顶 ⇒ 退回自己走树(宁可慢一次, 不给错结果)
    walkLayers(doc.layers, 0);
  }

  // ② 文字：字符属性区间 + 整帧默认色(含隐藏/锁定 —— 保守不误删)
  //   v0.5.2: 文字帧也算"对象"计入 objCount(空画板若含文本框, 不该被判成"遍历出错")
  try {
    var tfs = doc.textFrames;
    for (var ti = 0; ti < tfs.length; ti++) {
      var tf = tfs[ti];
      objCount++;
      collectTextColors(tf);
      // 帧对象自身的填充/描边(文本框底纹/边框)
      // v10.33: 同 scanPathInk 口径统一为 `!== false`
      try { if (tf.filled !== false) mark(tf.fillColor); } catch (eTf1) { markIncomplete(); }
      try { if (tf.stroked === true) mark(tf.strokeColor); } catch (eTf2) { markIncomplete(); }
    }
  } catch (eTX) { markIncomplete(); }

  // ③ ⚠ v0.5 移除：原 v0.1 起把"文档里存在的**所有**渐变"整类按在用放行
  //   (遍历 doc.gradients 把每个渐变的色标色都 mark 一遍) —— 这会让"未使用渐变"
  //   永远无法被识别。现改为：只登记**被对象引用**的渐变(在上方 mark() 里做),
  //   未被任何对象引用的渐变即可被识别为"未使用"。
  //   ⚠ 但有个例外必须保留：渐变色标里的**专色/印刷色**仍需保留其对应色板 ——
  //   实际已被上方的 mark(GradientColor) 分支覆盖(它展开色标), 故此处无需重复。

  // ④ ⚠ v0.5 移除：原 v0.2 把 doc.patterns 整类按在用放行(保守兜底)。
  //   现改为：只登记**被对象引用**的图案(在上方 mark(PatternColor) 里做),
  //   未被任何对象引用的图案即可被识别为"未使用"。

  // ⑤ ⚠ v0.5.1 移除(真机 bug —— 空画板却显示 11 个色板全在用):
  //   原实现无条件遍历 doc.symbols(文档符号库), 把**符号定义内**的路径颜色也登记为"在用"。
  //   ⚠ 取舍(用户选定「忽略符号」): 只统计**画板上的实际对象**, 不再看符号定义。
  //     且符号库是**文档级默认携带**的, 把它当"在用"几乎必然误判 —— 故必须忽略。

  return { names: names, colors: colors, parts: parts, objCount: objCount,
           colorTruncated: colorTruncated, incomplete: incomplete };
}

// 统计未使用色板(只读, 不修改文档)
//   返回 { total, used, unused }
function pfSwatchScan(doc, usedPre) {
  var out = { total: 0, used: 0, unused: 0 };
  try {
    // v10.28: 加参 usedPre 复用调用方已收集的 pfUsedColorKeys 结果, 消除同一轮内双调(审计疑似2)
    var used = usedPre || pfUsedColorKeys(doc);
    // v11.56: 局部读取失败时统计不可信, 前端必须显示"统计失败"而不是绿色"无未使用"。
    if (used && used.incomplete) out.usedFailed = true;
    var sws = doc.swatches;
    out.total = sws.length;
    for (var i = 0; i < sws.length; i++) {
      var sw = sws[i], nm = "", isUsed = false;
      try { nm = sw.name; } catch (eN) { continue; }
      // v0.2: 传入 idx —— 系统四项位置兜底(名字读失败时仍能保住)
      try { if (pfIsSystemSwatch(sw, i)) isUsed = true; } catch (eSys) {}
      if (!isUsed) isUsed = pfSwatchUsed(sw, used.names, used.colors, used.parts);
      if (isUsed) out.used++;
      else out.unused++;
    }
  } catch (e) { out.usedFailed = true; }
  return out;
}

// ============================================================
// v0.5: 未使用渐变 / 未使用图案 — 统计与清除(应要求)
// ------------------------------------------------------------
// 判定：一个渐变/图案若**没有被任何对象引用**, 即为"未使用"。
//   引用来源(names 里的 GRAD:name / PATT:name)由 pfUsedColorKeys 统一收集:
//     对象填充/描边为 GradientColor ⇒ 记 GRAD
//     对象填充/描边为 PatternColor  ⇒ 记 PATT
//     (含组/复合路径/文字/符号内的对象)
//   ⚠ 与色板不同：渐变/图案**没有系统保留项**, 不做下标兜底。
//   ⚠ 安全：与色板同理设"收集闸" —— 若连一个颜色都没收集到(遍历异常),
//     拒绝删除, 防把整库渐变/图案清空。
//   ⚠ 命名："[无]"等非渐变项不会出现在 doc.gradients 里; 但个别文档存在
//     不可删的内建项, 删除失败一律计入 failed 如实回报, 不静默跳过。

// 统计未使用渐变(只读)
//   返回 { total, used, unused }  (v10.46 审查 P2-2: 清单字段已删; v11.1 审查 ⑦: truncated 亦删)
function pfGradientScan(doc, used) {
  var out = { total: 0, used: 0, unused: 0 };
  try {
    if (!used) used = pfUsedColorKeys(doc);
    var gs = doc.gradients;
    out.total = gs.length;
    for (var i = 0; i < gs.length; i++) {
      var nm = "", isUsed = false;
      try { nm = gs[i].name; } catch (eN) { continue; }
      try { if (used.names["GRAD:" + nm]) isUsed = true; } catch (eU) {}
      if (isUsed) out.used++;
      else out.unused++;
    }
  } catch (e) { out.usedFailed = true; }
  return out;
}

// 统计未使用图案(只读)
//   返回 { total, used, unused }  (v11.1 审查 ⑦: 同 pfGradientScan 删 truncated)
function pfPatternScan(doc, used) {
  var out = { total: 0, used: 0, unused: 0 };
  try {
    if (!used) used = pfUsedColorKeys(doc);
    var pts = doc.patterns;
    out.total = pts.length;
    for (var i = 0; i < pts.length; i++) {
      var nm = "", isUsed = false;
      try { nm = pts[i].name; } catch (eN) { continue; }
      try { if (used.names["PATT:" + nm]) isUsed = true; } catch (eU) {}
      if (isUsed) out.used++;
      else out.unused++;
    }
  } catch (e) { out.usedFailed = true; }
  return out;
}

// 删除未使用渐变 + 未使用图案(破坏性动作, 按钮触发)
//   返回 { ok, grad:{before,after,removed,removedNames,failed,failedNames},
//          patt:{...}, message }
//   ⚠ 与 pfClearUnusedSwatches 共用 pfUsedColorKeys 判定 —— "扫出几个就删几个"。
function pfClearUnusedGradPattern() {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var doc = app.activeDocument;
    // v10.46: 优先复用同轮串联里 pfClearUnusedSwatches 已收集的结果
    //   (两道安全闸在它那边已过; 删色板不改变在用颜色集合 ⇒ 判定等效)。
    //   单独调用(无缓存)时照旧自收集。
    var used = __pfUsedCache || pfUsedColorKeys(doc);
    // v10.60: 一次性消费 —— 读完立即清空, 免得"上一轮的缓存"跨轮串味。
    __pfUsedCache = null;

    // 安全闸(与色板一致): 名字与颜色都空 ⇒ 遍历异常, 拒绝删除
    //   v0.5.2: 用 objCount 区分"真·空文档/空画板"(objCount=0 ⇒ 放行) 与"遍历出错"(有对象却 0 色 ⇒ 拒绝)
    var nameCnt0 = 0;
    for (var nk0 in used.names) { if (used.names.hasOwnProperty(nk0)) nameCnt0++; }
    var objCnt0 = (typeof used.objCount === "number") ? used.objCount : -1;
    if (objCnt0 !== 0 && nameCnt0 === 0 && used.colors.length === 0) {
      res.ok = false;
      res.error = "安全闸触发(保护机制正常拦截)：未能在文档中收集到任何在用颜色(可能是不兼容的文档状态)。为保证安全，本次不执行删除。请把此情况反馈给开发者。";
      return pfReturn(res);
    }

    // v10.28: 颜色收集触顶(5000 上限) ⇒ 未收集到的颜色对应色板可能被误判"未使用", 拒绝删除
    if (used.colorTruncated) {
      res.ok = false;
      res.error = "文档颜色数量超过收集上限(" + PF_COLOR_CAP + ")，为避免误删，本次不执行删除。";
      return pfReturn(res);
    }
    if (used.incomplete) {
      res.ok = false;
      res.error = "颜色采集不完整(部分文字或对象颜色读取失败)，为避免误删，本次不执行删除。请重试或先在 Illustrator 中检查文档状态。";
      return pfReturn(res);
    }

    // ---- 渐变 ----
    var gRes = { before: 0, after: 0, removed: 0, removedNames: [], failed: 0, failedNames: [] };
    try {
      var gs0 = doc.gradients;
      gRes.before = gs0.length;
      var gsArr = [];
      for (var gi = 0; gi < gs0.length; gi++) gsArr.push(gs0[gi]);
      // 倒序删, 避免索引漂移
      for (var gj = gsArr.length - 1; gj >= 0; gj--) {
        var g = gsArr[gj], gnm = "";
        try { gnm = g.name; } catch (eGN) { gRes.failed++; gRes.failedNames.push("(未命名)"); continue; }
        if (used.names["GRAD:" + gnm]) continue;   // 在用, 保留
        try { g.remove(); gRes.removed++; gRes.removedNames.push(gnm); }
        catch (eGR) { gRes.failed++; gRes.failedNames.push(gnm); }
      }
      try { gRes.after = doc.gradients.length; } catch (eGA) {}
    } catch (eGX) { gRes.failed++; gRes.failedNames.push("(渐变读取失败)"); }

    // ---- 图案 ----
    var pRes = { before: 0, after: 0, removed: 0, removedNames: [], failed: 0, failedNames: [] };
    try {
      var pts0 = doc.patterns;
      pRes.before = pts0.length;
      var ptsArr = [];
      for (var pi = 0; pi < pts0.length; pi++) ptsArr.push(pts0[pi]);
      for (var pj = ptsArr.length - 1; pj >= 0; pj--) {
        var p = ptsArr[pj], pnm = "";
        try { pnm = p.name; } catch (ePN) { pRes.failed++; pRes.failedNames.push("(未命名)"); continue; }
        if (used.names["PATT:" + pnm]) continue;   // 在用, 保留
        try { p.remove(); pRes.removed++; pRes.removedNames.push(pnm); }
        catch (ePR) { pRes.failed++; pRes.failedNames.push(pnm); }
      }
      try { pRes.after = doc.patterns.length; } catch (ePA) {}
    } catch (ePX) { pRes.failed++; pRes.failedNames.push("(图案读取失败)"); }

    res.ok = true;
    res.grad = gRes;
    res.patt = pRes;
    var parts = [];
    function gpPartMsg(lb, gr) {
      var head = gr.removed > 0 ? "删除 " + gr.removed + " 个(剩余 " + gr.after + ")"
        : (gr.failed > 0 ? "未删除(当前 " + gr.after + " 个)" : "无可删除(当前 " + gr.after + " 个全部在用)");
      return lb + "：" + head + (gr.failed > 0 ? "，失败 " + gr.failed + " 个：" + gr.failedNames.join("、") : "");
    }
    parts.push(gpPartMsg("渐变", gRes));
    parts.push(gpPartMsg("图案", pRes));
    res.message = parts.join("；") + "。";
  } catch (err) {
    res.ok = false;
    res.error = "清除未使用渐变/图案失败：" + String(err);
  }
  return pfReturn(res);
}

// ============================================================
// v0.5.1: 颜色组(swatchGroups)统计与清理(应要求)
// ------------------------------------------------------------
// AI 的"颜色组"= 色板面板里那一排可展开的分组(swatchGroups)。
//   用户选定方案「拆组 + 删空组」:
//     ① 把组内"未使用"的色板**移出该组**(从组里移除, 不删色板对象本身
//        —— 色板对象的死活仍由 pfClearUnusedSwatches 按原逻辑判定, 不重复删)
//     ② 组被移空 ⇒ 删掉这个空组
//   ⚠ AI 的 DOM 对 swatchGroups 支持较浅且版本差异大, 全程 try/catch 包住:
//     - 读不到 doc.swatchGroups ⇒ 该项统计为 0, 不影响其它功能(优雅降级)。

// 读到文档的颜色组数组(读不到返回 null —— 调用方据此优雅降级)
function pfGetSwatchGroups(doc) {
  try {
    var g = doc.swatchGroups;
    if (g === undefined || g === null) return null;
    return g;
  } catch (e) { return null; }
}

// 统计颜色组：{ supported, total }
//   supported=false 表示该版本 AI 不支持 swatchGroups(前端隐藏相关 UI)
//   ⚠ v0.7.8: 真机诊断(AI 28.0.0) 证实 SwatchGroup **无法读取成员**(swatches 等全 undefined),
//     故**不再统计"组内未使用色板"**(根本读不到), 只报告颜色组数量。
function pfSwatchGroupScan(doc) {
  var out = { supported: false, total: 0 };
  var gs = pfGetSwatchGroups(doc);
  if (!gs) return out;   // 不支持 ⇒ 直接返回, 不影响其它统计
  out.supported = true;
  try {
    out.total = gs.length;
  } catch (e) {}
  return out;
}

// 颜色组清理 —— v0.7.8: **不再删除任何颜色组**
//   ⚠ 依据真机诊断(AI 28.0.0): `SwatchGroup` **不暴露任何可读的成员集合属性**
//     (swatches / swatchGroups / groupItems / members / children / … 全为 undefined,
//      可枚举属性只有 name / typename / parent; removeSwatch 亦为 undefined)。
//   v10.28: 当前前端未接线(预留) —— 面板没有任何按钮调用本函数, 仅保留作后续扩展。
function pfClearUnusedSwatchGroups() {
  var res = { ok: true, supported: false, removedGroups: 0, skipped: true };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; res.ok = false; return pfReturn(res); }
    var doc = app.activeDocument;
    var gs = pfGetSwatchGroups(doc);
    if (!gs) {
      res.supported = false;
      res.message = "颜色组：当前 Illustrator 版本不支持读取颜色组，已跳过。";
      return pfReturn(res);
    }
    res.supported = true;
    res.groupsBefore = gs.length;
    try { res.groupsAfter = doc.swatchGroups.length; } catch (eA) { res.groupsAfter = -1; }
    res.message = "颜色组：已跳过(当前 " + res.groupsBefore + " 个组，均保留)。" +
      "为避免误删组内色板，本版不再删除任何颜色组。";
  } catch (err) {
    res.ok = false;
    res.error = "读取颜色组失败：" + String(err);
  }
  return pfReturn(res);
}

// 删除未使用色板(破坏性动作, 由按钮触发)
//   ⚠ 文档里还有未转曲文字时**仍执行删除** —— 文字颜色已按字符级读到(见口径②),
//     不存在"文字专色收不到"的情况; 若读取失败则计入 failed 并如实回报, 不静默跳过。
function pfClearUnusedSwatches() {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var doc = app.activeDocument;
    // v10.60: 进本函数即作废上一轮的轮内缓存 —— 下面若在安全闸处提前 return,
    //   __pfUsedCache 会停在上一次的值; 而执行链的下一棒(pfClearUnusedGradPattern)仍会读它,
    //   拿旧快照删渐变/图案 ⇒ 可能误删。本函数恒是每轮执行的"第一个动作", 在此清空最稳妥。
    __pfUsedCache = null;
    var used = pfUsedColorKeys(doc);

    // v0.2 安全闸(真机 bug 后新增): 若**名字和颜色都一个没收集到**, 说明遍历/读取出了问题
    //   (语言不匹配、属性名变化、权限等), 此时删除会把全部色板误删 ⇒ 直接拒绝执行。
    //   宁可"今天删不了", 也不能"把文档色板清空"。
    //   ⚠ v0.5.2 修复(真机 bug —— 空画板按了不删色板):
    //     原判定把"空画板"(文档里本就没有任何对象 ⇒ 理应收不到任何在用色) 与
    //     "遍历出错"(有对象却读不到色) 混为一谈, 导致空画板时安全闸误触发、拒绝删除。
    var nameCnt0 = 0;
    for (var nk0 in used.names) { if (used.names.hasOwnProperty(nk0)) nameCnt0++; }
    var objCnt0 = (typeof used.objCount === "number") ? used.objCount : -1;
    if (objCnt0 !== 0 && nameCnt0 === 0 && used.colors.length === 0) {
      res.ok = false;
      res.error = "安全闸触发(保护机制正常拦截)：未能在文档中收集到任何在用颜色(可能是不兼容的文档状态)。为保证安全，本次不执行删除。请把此情况反馈给开发者。";
      return pfReturn(res);
    }

    // v10.28: 颜色收集触顶(5000 上限) ⇒ 未收集到的颜色对应色板可能被误判"未使用", 拒绝删除
    if (used.colorTruncated) {
      res.ok = false;
      res.error = "文档颜色数量超过收集上限(" + PF_COLOR_CAP + ")，为避免误删，本次不执行删除。";
      return pfReturn(res);
    }

    // v11.56: 局部遍历/文字颜色/色值读取失败 ⇒ 本轮"未使用"结论不可信, 一律不删。
    if (used.incomplete) {
      res.ok = false;
      res.error = "颜色采集不完整(部分文字或对象颜色读取失败)，为避免误删，本次不执行删除。请重试或先在 Illustrator 中检查文档状态。";
      return pfReturn(res);
    }

    // v10.46: 两道闸都过了 ⇒ 本次确实要删, 把收集结果存进轮内缓存,
    //   供同一轮串联的 pfClearUnusedGradPattern 复用(不再二次全文档遍历)
    __pfUsedCache = used;

    var before = 0;
    try { before = doc.swatches.length; } catch (eB) {}

    // 先快照色板引用(倒序删, 避免索引漂移)
    var sws = [];
    try {
      var cur = doc.swatches;
      for (var i = 0; i < cur.length; i++) sws.push(cur[i]);
    } catch (eS) {
      res.error = "读取色板失败：" + String(eS);
      return pfReturn(res);
    }

    var removed = [], failed = [], kept = 0;
    // v0.2: pfClearUnusedSwatches 与 pfSwatchScan 共用同一判定(名字集合 + 颜色容差列表)
    for (var j = sws.length - 1; j >= 0; j--) {
      var sw = sws[j], nm = "";
      try { nm = sw.name; } catch (eN) { failed.push("(未命名)"); continue; }
      // v0.2: idx 传原始下标 —— 系统四项位置兜底
      var isS = false;
      try { isS = pfIsSystemSwatch(sw, j); } catch (eSys) {}
      if (isS || pfSwatchUsed(sw, used.names, used.colors, used.parts)) { kept++; continue; }
      try { sw.remove(); removed.push(nm); }
      catch (eR) { failed.push(nm); }
    }

    var after = 0;
    try { after = doc.swatches.length; } catch (eA) {}

    res.ok = true;
    res.before = before;
    res.after = after;
    res.removed = removed.length;
    res.removedNames = removed;
    res.failed = failed.length;
    res.failedNames = failed;
    res.kept = kept;
    res.message = (removed.length > 0
      ? "已删除未使用色板 " + removed.length + " 个(剩余 " + after + " 个)"
    : (failed.length > 0 ? "未删除未使用色板(当前 " + after + " 个)" : "未发现可删除的未使用色板(当前 " + after + " 个全部在用)")) +
      (failed.length > 0 ? "，失败 " + failed.length + " 个：" + failed.join("、") + "。" : "。");
  } catch (err) {
    res.ok = false;
    res.error = "清除未使用色板失败：" + String(err);
  }
  return pfReturn(res);
}

// ============================================================
// 一键操作：按需解锁/显示图层(含子图层)
// unlockAll=true 时解锁; showAll=true 时显示; 可单独或同时
function pfUnlockLayer(layer, unlockAll, showAll, depth) {
  // v11.1(审查 ⑭): 补深度上限 64 —— 全站其余六处图层/对象递归(walkLayers / visitItem /
  //   collectItem / collectTop …)都是 64, 只有本函数与 snapHiddenLayers 没有闸。
  //   正常文档图层深度个位数, 64 只为兜住"异常 parent/layers 环"导致的栈溢出。
  if (depth > PF_MAX_DEPTH) return;
  // v11.90: 对照层不参与解锁/显形 —— 它是锁定态的半透明参考图, 一旦被「解锁全部」解开,
  //   之后任何拖动都会把整张对照图带偏, 而用户完全看不出自己动过它。
  if (pfIsAuxLayer(layer)) return;
  // v10.8: 未勾「显示」时, 隐藏图层整棵跳过 —— 隐藏内容不参与检查(卡内已明示),
  //   也不该被「解锁全部」改掉锁定状态(清除叠印/转曲共用本函数);
  //   勾了「显示」则照常(先显示后解锁, 隐藏层一并处理)。读取失败保守放行(维持旧行为)。
  if (!showAll) { try { if (layer.visible === false) return; } catch (eV) {} }
  if (unlockAll) { try { layer.locked = false; } catch (e) {} }
  if (showAll) { try { layer.visible = true; } catch (e) {} }
  try {
    var sub = layer.layers;
    for (var i = 0; i < sub.length; i++) pfUnlockLayer(sub[i], unlockAll, showAll, (depth || 0) + 1);
  } catch (e) {}
}

// 沿 parent 链解除**该对象自身**的锁定阻挡(含 Ctrl+2 与锁定组); 隐藏一律不动。
function pfUnlockItem(item) {
  var n = 0, g = 0, info = null;
  try { info = pfBlockInfo(item); } catch (e0) { return 0; }
  while (info && info.reason === "locked" && g++ < 10) {
    if (!pfClearBlock(info.node, "locked")) break;
    n++;
    try { info = pfBlockInfo(item); } catch (e1) { break; }
  }
  return n;
}

// ============================================================
// 阻挡检测：沿 parent 链向上(对象 → 组 → 图层 → 父图层)逐级检查
// 修 bug: 旧逻辑只看文字所在图层,漏掉两类真实阻挡——
//   1) 对象自身被 Ctrl+2 锁定(pageItem.locked,与图层锁定无关)
//   2) 文字在被锁定的组(groupItem)里,或对象被 Ctrl+3 隐藏
// 返回 {reason:"hidden"|"locked", node:阻挡节点, reasons:{...}, locked:bool, hidden:bool}
// ⚠ v10.36 复核修正(审查 v10.35 指出): 这是**抽象改善, 不是实锤修复** ——
//   在**主扫描路径**下 hidden 维度不可达：visitItem 的 `if (tn === "GroupItem")` 分支对
//   隐藏组整支 return、`// 对象自身隐藏(Ctrl+3)` 处对自身隐藏对象整支 return、
//   walkLayer 对隐藏图层整支跳过 ⇒ 能走到 pfBlockInfo 的对象必然自身可见 + 祖先可见 +
//   所在图层可见, 故 fHidden 恒假, 新增的 hidden 字段在主路径下**不改变任何结果**。
//   保留它的价值 = 为"将来放宽剪枝(改成不剪枝隐藏组、逐项判 pfBlockInfo)"留好口子;
//   届时这个字段会立刻生效。**但不要因此就去掉上面的剪枝** —— 剪枝是性能根基。
function pfBlockInfo(item) {
  var p = item, guard = 0;
  var fLocked = false, fHidden = false, firstNode = null, firstReason = null;
  // v11.56: 锁定节点与隐藏节点**分开记**。
  var lockedNode = null, hiddenNode = null;
  while (p && guard++ < PF_MAX_DEPTH) {
    var tn = "";
    try { tn = p.typename; } catch (et) { break; }
    if (tn === "Document") break;
    var isH = false, isL = false;
    try { isH = (p.visible === false || p.hidden === true); } catch (e) {}
    try { isL = (p.locked === true); } catch (e) {}
    if (isH || isL) {
      if (isH) { fHidden = true; if (!hiddenNode) hiddenNode = p; }
      if (isL) { fLocked = true; if (!lockedNode) lockedNode = p; }
      // 首个命中节点 = 离对象最近的那个, 保留原 reason/node 语义(pfClearBlock 由它解除)
      if (!firstNode) { firstNode = p; firstReason = isH ? "hidden" : "locked"; }
    }
    try { p = p.parent; } catch (ep) { break; }
  }
  if (!firstNode) return null;
  return { reason: firstReason, node: firstNode, lockedNode: lockedNode, hiddenNode: hiddenNode,
           locked: fLocked, hidden: fHidden,
           reasons: { locked: fLocked, hidden: fHidden } };
}

// 解除单个阻挡节点(Layer 用 visible,对象用 hidden);成功返回 true
function pfClearBlock(node, reason) {
  try {
    if (reason === "locked") { node.locked = false; return true; }
    if (reason === "hidden") {
      var tn = "";
      try { tn = node.typename; } catch (et) {}
      if (tn === "Layer") node.visible = true;
      else node.hidden = false;
      return true;
    }
  } catch (e) {}
  return false;
}

// ============================================================
// v11.39: 符号定义源的下钻统一到这一处。
//   原来同一段"symbol → .item → 兜底 symbol 自身"在三份代码里逐字抄了三遍
//   (清叠印 / 分级规则 / 转曲), 加上检查端的第四份, 共四份。策略一改必漏。
//   ⚠ 不要在这里加"缺失符号/不可访问"的判定 —— 各调用方对 null 的处理不同。
function pfSymSource(it) {
  var def = null;
  try { def = it.symbol; } catch (eSS1) {}
  if (!def) return null;
  var src = null;
  try { src = def.item; } catch (eSS2) {}
  if (!src) { try { src = def; } catch (eSS3) {} }
  return src;
}

// ============================================================
// v12.27(2026-12-01): 三个"全文档级批量修改"动作的公共遍历器。
//   pfClearOverprint / pfOverprintRule / pfRichBlackToK100 的外层骨架此前是三份
//   逐字复制的东西(每处 30~40 行): 图层预解锁 → 三组集合倒序遍历 → 顶层符号实例
//   解锁/阻挡判定 → 定义源递归(GroupItem / CompoundPathItem / TextFrame /
//   SymbolItem / 其余图形)。策略一改(深度限制、阻挡口径、新增辅助层)就要改三处,
//   必漏一处 —— v11.39 抽 pfSymSource、v12.7 又发现"只改了内层、四处顶层各留手抄"
//   都是这个病。
//
//   ⚠ 本函数是**等价改写, 不是行为变更**。逐条与抽取前对齐:
//     · 图层预解锁只在 unlock 为真时做, 且只解锁不显示(pfUnlockLayer(ly, true, false));
//     · 三组集合(doc.textFrames / pathItems / compoundPathItems)一律**倒序**遍历;
//     · 顶层符号实例：先解锁(unlock 为真时) → 再判阻挡 → 阻挡则 skipped++ 且**不下钻**;
//     · 定义源内**嵌套**的 SymbolItem 只判阻挡、**不解锁** —— 抽取前三份实现都只给
//       顶层实例累加 unlocked, 故这里刻意分成 hit(解锁+阻挡) 与 blocked(只阻挡)两个闸。
//       ⚠ 不要图省事合成一个, 那会凭空多出"解锁了定义源内实例"这层副作用;
//     · 定义源内 CompoundPathItem: 由 opt.symCompoundItems 决定拆组件还是整条传 ——
//       pfClearOverprint / pfOverprintRule 的历史实现是**逐组件**(源码标了"待统一"),
//       pfRichBlackToK100 是**整条**。用开关保住各自原行为, 不在本轮顺手统一口径;
//     · 符号嵌套深度上限 8(定义源内再套符号的防呆), 与抽取前同值。
//
//   ⚠ pfOutlineAll 有意**不并入**本函数：它只处理 TextFrame、不遍历图形, 且
//     showAll 要 snapHiddenLayers / restoreObjs / 成功与 catch 两条路径上的
//     pfRestoreVis() 复原, 解阻挡用的是 while + pfClearBlock(同时解 locked 与 hidden)
//     而不是单向 pfUnlockItem —— 硬塞进来要多出四五个钩子分支, 比现在更难排查。
function pfEachActionTarget(doc, unlock, handlers, opt) {
  var stat = { skipped: 0, unlocked: 0 };
  var symComp = !!(opt && opt.symCompoundItems);
  var hFrame = handlers.frame, hPath = handlers.path;

  // ① 图层预解锁(含子图层; 只解锁定, 不动显示)
  if (unlock) {
    try {
      var lys = doc.layers;
      for (var li = 0; li < lys.length; li++) pfUnlockLayer(lys[li], true, false);
    } catch (eUL) {}
  }

  // ② 两道闸：hit = 解锁 + 阻挡判定(顶层对象用); blocked = 只判阻挡(定义源内用)
  function blocked(t) {
    if (pfBlockInfo(t)) { stat.skipped++; return true; }
    return false;
  }
  function hit(t) {
    if (unlock) stat.unlocked += pfUnlockItem(t);
    return blocked(t);
  }
  function doFrame(tf) { if (hit(tf)) return; hFrame(tf); }
  function doPath(pi) { if (hit(pi)) return; hPath(pi); }

  // ③ 文档级三组集合(倒序：与抽取前一致)
  try {
    var tfs = doc.textFrames;
    for (var i = tfs.length - 1; i >= 0; i--) doFrame(tfs[i]);
  } catch (eTF) {}
  try { var ps = doc.pathItems; for (var j = ps.length - 1; j >= 0; j--) doPath(ps[j]); } catch (ePS) {}
  try { var cps = doc.compoundPathItems; for (var k = cps.length - 1; k >= 0; k--) doPath(cps[k]); } catch (eCPS) {}

  // ④ 符号定义源递归
  function walkIn(container, depth) {
    if (depth > 8) return;   // 定义源内再套符号的防呆上限
    var kids = null;
    try { kids = container.pageItems; } catch (eK) { return; }
    for (var ci = 0; ci < kids.length; ci++) {
      var kIt = kids[ci], kTn = "";
      try { kTn = kIt.typename; } catch (eKt) {}
      if (kTn === "GroupItem") { walkIn(kIt, depth + 1); continue; }
      if (kTn === "CompoundPathItem") {
        // ⚠ 历史三口径不同(见函数头): 这里按 opt 走, 不统一
        if (symComp) {
          try {
            var kps = kIt.pathItems;
            for (var kp = 0; kp < kps.length; kp++) doPath(kps[kp]);
          } catch (eKc) {}
        } else {
          doPath(kIt);
        }
        continue;
      }
      if (kTn === "TextFrame") { doFrame(kIt); continue; }
      if (kTn === "SymbolItem") {
        if (blocked(kIt)) continue;   // 嵌套实例：只判阻挡, 不解锁
        var kSrc = pfSymSource(kIt);
        if (kSrc && kSrc.pageItems) walkIn(kSrc, depth + 1);
        continue;
      }
      doPath(kIt);   // PathItem / MeshItem / PlacedItem 等：属性读写有 try 兜底
    }
  }
  try {
    var sis = doc.symbolItems;
    for (var si = 0; si < sis.length; si++) {
      var sIt = sis[si];
      if (hit(sIt)) continue;   // 顶层实例：解锁 + 阻挡
      var sSrc = pfSymSource(sIt);
      if (sSrc && sSrc.pageItems) walkIn(sSrc, 0);
    }
  } catch (eSym) {}

  return stat;
}

// ============================================================
// v9.4 一键清除叠印(明确要求新增的功能): 把文档里**全部**叠印关掉 —— 文字(字符级)
//   与图形(pageItem 级)、填充与描边都算,口径与检查端完全一致。
//   ⚠ 与转曲不同：**默认不解除任何锁定/隐藏** —— 阻挡的对象直接跳过并计数,如实回报。
//   ⚠ 真机未验证(见 v9.4 交付说明): 能自证的只有 mock 下的读写与计数。
function pfClearOverprint(unlockAll) {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var doc = app.activeDocument;
    var uAll = (unlockAll === true);
    var cleared = 0, failed = 0;

    // v12.27: 外层骨架(图层预解锁 / 三组集合倒序 / 顶层符号实例解锁与阻挡 / 定义源下钻)
    //   全部收进 pfEachActionTarget, 本函数只剩"怎么判、怎么改、怎么计"。
    //   symCompoundItems: true —— 符号定义源内的复合路径仍按**逐组件**处理
    //   (历史行为, 旧注释标了"待统一", 本轮不动口径)。
    var stat = pfEachActionTarget(doc, uAll, {
      frame: function (tf) {
        try {
          var ca = tf.textRange.characterAttributes;
          if (pfCharOvpFill(ca) || pfCharOvpStroke(ca)) {
            ca.overprintFill = false;
            ca.overprintStroke = false;
            cleared++;
          }
        } catch (eT) { failed++; }
      },
      path: function (pi) {
        try {
          if (pfOvpFill(pi) || pfOvpStroke(pi)) {
            pi.fillOverprint = false;
            pi.strokeOverprint = false;
            cleared++;
          }
        } catch (eP) { failed++; }
      }
    }, { symCompoundItems: true });

    // v12.7: 顶层实例的下钻同样走 pfSymSource —— v11.39 抽出来时只改了内层 kIt,
    //   这四处顶层循环各留了一份手抄, 等于"抽了一半"。v12.27 起两处都并进遍历器。
    var skipped = stat.skipped, unlocked = stat.unlocked;

    res.ok = true;
    res.cleared = cleared; res.skipped = skipped; res.failed = failed;
    res.unlocked = unlocked;
    res.message = (cleared > 0 ? "已清除叠印 " + cleared + " 处" : "未发现可清除的叠印") +
      (unlocked > 0 ? "，解除锁定 " + unlocked + " 处" : "") +
      (skipped > 0 ? "，跳过 " + skipped + " 处(锁定/隐藏，状态未改动)" : "") +
      (failed > 0 ? "，失败 " + failed + " 处" : "") + "。";
  } catch (err) {
    res.ok = false;
    res.error = "清除叠印失败：" + String(err);
  }
  return pfReturn(res);
}

// ============================================================
// 一键转曲：只转曲"可见且未锁定"的文字
// showAll/unlockAll 控制转曲前是否先解除隐藏/锁定;
function pfOutlineAll(showAll, unlockAll) {
  // v13.36: 第 3 个实参传 true 时直接返回结果对象（保存 PDF 内部复核用）。
  //   ExtendScript 引擎没有内置 JSON 对象，调用方没法把返回的序列化字符串再解析回对象。
  var asObj = (arguments.length > 2 && arguments[2] === true);
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return asObj ? res : pfReturn(res); }
    var doc = app.activeDocument;
    var sAll = (showAll === true);
    var uAll = (unlockAll === true);

    // v10.40: 「含显示隐藏」改为**临时显形** —— 转曲要处理隐藏文字, 但跑完必须把文档
    //   可见性复原。否则「全部清理」会**永久**显示隐藏图层(其转曲步默认勾了"含显示隐藏",
    //   而 pfUnlockLayer 是全文唯一改图层 visible 的地方), 与卡②「删除隐藏」"隐藏图层
    //   一律保留"的口径打架 —— 用户看到的是"跑完全部清理, 隐藏图层整支冒出来了, 于是
    //   再点删隐藏才删得掉, 单独点删隐藏却删不掉"。
    var hiddenLayers = [];
    // v11.1(审查 ⑭): 同 pfUnlockLayer, 补深度上限 64 兜底异常 layers 环
    function snapHiddenLayers(ls, d) {
      if (d > PF_MAX_DEPTH) return;
      for (var sl = 0; sl < ls.length; sl++) {
        var L = ls[sl], visL = true;
        try { visL = (L.visible !== false); } catch (eVL) {}
        if (!visL) hiddenLayers.push(L);
        try { snapHiddenLayers(L.layers, (d || 0) + 1); } catch (eSL) {}
      }
    }
    if (sAll) { try { snapHiddenLayers(doc.layers); } catch (eSHL) {} }

    // 1. 按需解锁/显示全部图层(含子图层)
    if (sAll || uAll) {
      var layers = doc.layers;
      for (var i = 0; i < layers.length; i++) pfUnlockLayer(layers[i], uAll, sAll);
    }

    // 2. 转曲文字(倒序,避免集合变化导致漏转)
    //   v10.46: 循环体抽成 pfOutlineOne —— 符号定义源内的文字帧复用同一套
    //   (阻挡逐层解除 / 临时显形登记 / createOutline 计数)
    var done = 0, skipped = 0, failed = 0, unlocked = 0, unhidden = 0;
    // v10.40: 被**临时显形**的对象/组(非图层) —— 跑完 hidden=true 还原(图层级由
    //   snapHiddenLayers 覆盖, 这里只管对象/组一级)
    var restoreObjs = [];
    function pfOutlineOne(tf) {
      var selfHiddenIdx = -1;   // v13.35: tf 自身被临时显形时在 restoreObjs 里的槽位(转曲后旧 tf 销毁，改挂新轮廓)
      var info = null;
      try { info = pfBlockInfo(tf); } catch (e1) {}
      // 按勾选状态逐层解除阻挡：对象→组→图层可能叠多层锁定/隐藏,
      // 旧版只解一层,遇到"锁定对象在锁定组内"会漏转(v3.3 修复),改为循环解除
      var guardB = 0;
      while (info && guardB++ < 10) {
        var clearable = (info.reason === "locked" && uAll) || (info.reason === "hidden" && sAll);
        if (!clearable || !pfClearBlock(info.node, info.reason)) break;
        if (info.reason === "locked") unlocked++;
        else {
          unhidden++;
          try { if (info.node && info.node.typename !== "Layer") {
            restoreObjs.push(info.node);
            if (info.node === tf) selfHiddenIdx = restoreObjs.length - 1;
          } } catch (eRO) {}
        }
        try { info = pfBlockInfo(tf); } catch (e2) {}
      }
      if (info) { skipped++; return; }
      try {
        var newOlItem = tf.createOutline();
        // 对象自身被临时显形时，旧 tf 已随转曲销毁；把恢复隐藏挂到新轮廓上(无返回对象时退回原引用兼容旧模拟器)
        if (selfHiddenIdx >= 0 && newOlItem) restoreObjs[selfHiddenIdx] = newOlItem;
        done++;
      } catch (e) { failed++; }
    }
    var tfs = doc.textFrames;
    for (var i = tfs.length - 1; i >= 0; i--) pfOutlineOne(tfs[i]);

    // 2b. v10.46: 符号定义源内的文字下钻转曲。
    function pfOutlineInSym(container, depth) {
      if (depth > 8) return;   // 符号内再套符号的防呆上限
      var kids = null;
      try { kids = container.pageItems; } catch (eK) { return; }
      for (var ci = 0; ci < kids.length; ci++) {
        var kIt = kids[ci], kTn = "";
        try { kTn = kIt.typename; } catch (eKt) {}
        if (kTn === "TextFrame") { pfOutlineOne(kIt); continue; }
        if (kTn === "GroupItem") { pfOutlineInSym(kIt, depth + 1); continue; }
        if (kTn === "SymbolItem") {
          if (pfBlockInfo(kIt)) { skipped++; continue; }
          var kSrc = pfSymSource(kIt);   // v11.39: 三份重复的下钻收成一处
          if (kSrc && kSrc.pageItems) pfOutlineInSym(kSrc, depth + 1);
          continue;
        }
        // 复合路径/位图等非文字对象：无文字可转
      }
    }
    try {
      var sisO = doc.symbolItems;
      for (var siO = 0; siO < sisO.length; siO++) {
        var sItO = sisO[siO];
        var infoS = null;
        try { infoS = pfBlockInfo(sItO); } catch (e1s) {}
        var guardS = 0;
        while (infoS && guardS++ < 10) {
          var clearableS = (infoS.reason === "locked" && uAll) || (infoS.reason === "hidden" && sAll);
          if (!clearableS || !pfClearBlock(infoS.node, infoS.reason)) break;
          if (infoS.reason === "locked") unlocked++;
          else {
            unhidden++;
            try { if (infoS.node && infoS.node.typename !== "Layer") restoreObjs.push(infoS.node); } catch (eROs) {}
          }
          try { infoS = pfBlockInfo(sItO); } catch (e2s) {}
        }
        if (infoS) { skipped++; continue; }
        var sSrcO = pfSymSource(sItO);   // v12.7: 同 pfClearOverprint, 统一到 pfSymSource
        if (sSrcO && sSrcO.pageItems) pfOutlineInSym(sSrcO, 0);
      }
    } catch (eSymO) {}

    // v10.40: 复原可见性(临时显形结束) —— 先对象后图层(互不为祖先/后代, 顺序无关)
    //   ⚠ 本仓库零处使用 finally, 按现有风格(成对调用)实现, 不新引入 finally。
    //   ⚠ 两个数组都是 var 提升的函数级变量, 异常发生在赋值之前也能安全读到 undefined。
    var visRestoreFail = 0;
    function pfRestoreVis() {
      var arr, i;
      arr = restoreObjs || [];
      for (i = 0; i < arr.length; i++) { try { arr[i].hidden = true; } catch (eRq) { visRestoreFail++; } }
      arr = hiddenLayers || [];
      for (i = 0; i < arr.length; i++) { try { arr[i].visible = false; } catch (eRl) { visRestoreFail++; } }
    }
    pfRestoreVis();

    res.ok = true;
    res.outlined = done;
    res.skipped = skipped;
    res.failed = failed;
    res.unlocked = unlocked;
    res.unhidden = unhidden;
    res.message = "已转曲 " + done + " 个文本框" +
      (unlocked > 0 ? "，解除锁定 " + unlocked + " 处" : "") +
      (unhidden > 0 ? "，临时显示 " + unhidden + " 处" + (visRestoreFail > 0 ? "(" + visRestoreFail + " 处复原可见性失败，请手动隐藏)" : "(已复原可见性)") : "") +
      (skipped > 0 ? "，跳过 " + skipped + " 个(隐藏/锁定，未勾选对应选项)" : "") +
      (failed > 0 ? "，失败 " + failed + " 个" : "") + "。";
  } catch (err) {
    // v11.39: 异常路径也必须复原可见性 —— 否则用户会遇到"转曲失败了,
    //   但我原本藏起来的图层全冒出来了", 而且没有任何提示。
    try { pfRestoreVis(); } catch (eRV) {}
    res.ok = false;
    res.error = "转曲失败：" + String(err);
  }
  return asObj ? res : pfReturn(res);
}

// v8.0: 统计"文档全部链接图 + 其中隐藏的" —— 供确认框如实说明嵌入范围。
function pfCountAllLinks(doc) {
  var all = 0, hid = 0;
  try {
    var pls = doc.placedItems;
    all = pls.length;
    for (var i = 0; i < pls.length; i++) {
      var it = pls[i], isH = false;
      try { if (it.hidden === true) isH = true; } catch (e1) {}
      if (!isH) {
        var p = null;
        try { p = it.parent; } catch (e2) {}
        var guard = 0;
        while (p && guard++ < 64) {
          var tn = "";
          try { tn = p.typename; } catch (e3) {}
          if (tn === "Layer") {
            try { if (p.visible === false) isH = true; } catch (e4) {}
            break;   // 到图层即止(图层之下不再有祖先)
          }
          try { if (p.hidden === true) isH = true; } catch (e5) {}
          try { p = p.parent; } catch (e6) { break; }
        }
      }
      if (isH) hid++;
    }
  } catch (e0) {}
  return { all: all, hidden: hid };
}

// v8.1: 按需入口 —— 供前端"一键嵌入"确认框取"全部链接图 / 其中隐藏数"。
//   旧版在 runPreflight 末尾**无条件**统计一次(每轮检查都全文档遍历 placedItems),
//   但确认框只有点"嵌入"才看得到 ⇒ 绝大多数检查白跑一次。现改为点嵌入时单独调用。
function pfLinkScope() {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var c = pfCountAllLinks(app.activeDocument);
    res.ok = true;
    res.all = c.all;
    res.hidden = c.hidden;
  } catch (e) { res.error = "统计链接图失败：" + String(e); }
  return pfReturn(res);
}

// ============================================================
// 一键嵌入所有链接图片
// v9.9: **整条栅格化路已删除** —— 矢量链接也走原生 embed()。
//   v9.8 的"先复制副本再栅格化"在部分稿上会同时留下 1 张 300ppi 位图 + 1 个原生嵌入对象,
//   明确不要那张位图; 且栅格化本身会丢画板外内容(v9.8 修过一次仍属隐患)。
function pfEmbedAll() {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var doc = app.activeDocument;

    var pls = doc.placedItems;
    var done = 0, failed = 0;
    var failedNames = []; // v4.6: 失败明细(文件名),便于用户定位问题图
    for (var i = pls.length - 1; i >= 0; i--) {
      var it = pls[i];
      var fp = "";
      try { fp = String(it.file.fsName); } catch (ef) {}
      var name = "";
      try { name = String(it.name); } catch (en2) {}
      if (!name || name === "") name = fp ? fp : "(链接图" + (i + 1) + ")";

      // v9.9: 全部走 AI 原生 embed() —— 矢量链接(PDF/AI/EPS)不再栅格化为 300ppi 位图。
      //   起因：v9.8 的"先复制副本再栅格化"在部分稿上会**同时**留下 1 张 300ppi 位图
      //   和 1 个原生嵌入对象(同一内容两份), 明确不要那张位图。
      try { it.embed(); done++; } catch (e2) { failed++; failedNames.push(name); }
    }
    res.ok = true;
    res.embedded = done;
    res.failed = failed;
    res.failedNames = failedNames;
    res.message = "已嵌入 " + done + " 张链接图。" +
      (failed > 0 ? " 失败 " + failed + " 张:" + failedNames.join("、") + "。" : "");
  } catch (err) {
    res.ok = false;
    res.error = "嵌入失败：" + String(err);
  }
  return pfReturn(res);
}

// ============================================================
// v10.14: 叠印规则动作(自 zhiban v10.15~16 同源移植, 供卡⑦分级版「执行勾选项」)。
//   mode: "white"  -> 清除需处理叠印(纯白 + 彩色; 填充+描边、文字+图形)
//         "k100"   -> 为单黑对象新增叠印(填充+描边、文字+图形)
//   lockFirst: true 时先解锁全部图层, 再沿 parent 链解除对象锁定; 隐藏对象一律不碰。
function pfOverprintRule(mode, lockFirst) {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var doc = app.activeDocument;
    var m = (mode === "k100") ? "k100" : "white";
    var lf = (lockFirst === true);
    var acted = 0, failed = 0;

    // v12.27: 骨架并进 pfEachActionTarget(见该函数头), 本函数只剩规则判定与计数。
    //   symCompoundItems: true —— 与 pfClearOverprint 同款：符号定义源内复合路径**逐组件**
    //   (历史行为, 旧注释标了"待统一", 本轮不动口径)。
    var stat = pfEachActionTarget(doc, lf, {
      frame: function (tf) {
        try {
          var ca = tf.textRange.characterAttributes;
          var fc = null, sc = null;
          try { fc = ca.fillColor; } catch (eFc) {}
          try { sc = ca.strokeColor; } catch (eSc) {}
          // 填充
          if (fc && pfColorMatchMode(fc, m)) {
            try {
              if (m === "white") { if (pfCharOvpFill(ca)) { ca.overprintFill = false; acted++; } }
              else { if (!pfCharOvpFill(ca)) { ca.overprintFill = true; acted++; } }
            } catch (eW1) { failed++; }
          }
          // 描边(仅当描边生效才处理)
          var strokeOn = false;
          try { strokeOn = (ca.strokeWeight > 0); } catch (eSw) {}
          if (strokeOn && sc && pfColorMatchMode(sc, m)) {
            try {
              if (m === "white") { if (pfCharOvpStroke(ca)) { ca.overprintStroke = false; acted++; } }
              else { if (!pfCharOvpStroke(ca)) { ca.overprintStroke = true; acted++; } }
            } catch (eW2) { failed++; }
          }
        } catch (eT) { failed++; }
      },
      path: function (pi) {
        var fOn = false, sOn = false;
        try { fOn = (pi.filled === true); } catch (eFo) {}
        try { sOn = (pi.stroked === true); } catch (eSo) {}
        if (fOn) {
          var fc2 = null; try { fc2 = pi.fillColor; } catch (e1) {}
          if (fc2 && pfColorMatchMode(fc2, m)) {
            try {
              // v10.39: 同文字侧 —— 只计真实改变
              if (m === "white") { if (pfOvpFill(pi)) { pi.fillOverprint = false; acted++; } }
              else { if (!pfOvpFill(pi)) { pi.fillOverprint = true; acted++; } }
            } catch (e2) { failed++; }
          }
        }
        if (sOn) {
          var sc2 = null; try { sc2 = pi.strokeColor; } catch (e3) {}
          if (sc2 && pfColorMatchMode(sc2, m)) {
            try {
              if (m === "white") { if (pfOvpStroke(pi)) { pi.strokeOverprint = false; acted++; } }
              else { if (!pfOvpStroke(pi)) { pi.strokeOverprint = true; acted++; } }
            } catch (e4) { failed++; }
          }
        }
      }
    }, { symCompoundItems: true });

    // v12.7: 顶层实例的下钻同样走 pfSymSource —— v11.39 抽出来时只改了内层 kIt,
    //   这四处顶层循环各留了一份手抄, 等于"抽了一半"。v12.27 起并进遍历器。
    var skipped = stat.skipped, unlocked = stat.unlocked;

    res.ok = true;
    res.acted = acted; res.skipped = skipped; res.failed = failed; res.unlocked = unlocked;
    var label = (m === "white") ? "已清除需处理叠印" : "已为单黑对象新增叠印";
    res.message = (acted > 0 ? label + " " + acted + " 处" : (m === "white" ? "未发现需处理的叠印" : "未发现可新增叠印的单黑对象")) +
      (lf && unlocked > 0 ? "，解除锁定 " + unlocked + " 处" : "") +
      (skipped > 0 ? "，跳过 " + skipped + " 处(锁定/隐藏，状态未改动)" : "") +
      (failed > 0 ? "，失败 " + failed + " 处" : "") + "。";
  } catch (err) {
    res.ok = false;
    res.error = "叠印规则处理失败：" + String(err);
  }
  return pfReturn(res);
}
// 颜色是否命中规则："white" 判**需处理叠印**(纯白 + 彩色); "k100" 判单黑。
//   即：white 模式命中 = 非 k100 且 非 spot(= 纯白 white 或 彩色 color),
//   与界面「需处理叠印」口径一致(否则"勾了清除需处理叠印, 彩色却还在")。
function pfColorMatchMode(c, m) {
  try {
    var cls = pfOvpClass(c).cls;
    if (m === "white") return (cls === "white" || cls === "color");   // 需处理 = 纯白 + 彩色
    if (m === "k100") return cls === "k100";
    return false;
  } catch (e) { return false; }
}
// 前端入口包装(两个独立函数, 便于按钮各自调用)
function pfClearWhiteOverprint(lockFirst) { return pfOverprintRule("white", lockFirst); }
function pfAddK100Overprint(lockFirst) { return pfOverprintRule("k100", lockFirst); }

// ============================================================
// v11.91: 四色黑 → 单黑(C0 M0 Y0 K100)
//   2026-11-19: "油墨卡加个按钮吧, 四色黑 → 单黑"。
//
//     v11.91/11.92 曾按自动制版 Step4 的做法把填充/描边叠印一并设为 true
//     (理由：单黑不叠印会露白边), 明确不要这个副作用 ⇒ 本函数从此**不写**
//     fillOverprint / strokeOverprint / overprintFill / overprintStroke 任何一个。
//     ⚠ 原本就带叠印的对象, 转完仍带叠印(不去动它); 要不要叠印交给叠印卡那张卡管。
//
//   口径(与检查端**逐条同源**, 避免"报 N 处、点下去只改 M 处"):
//     · 文字：只处理填充(检查端文字侧只读 ca.fillColor) —— 与油墨总量/四色黑统计同口径;
//     · 图形：填充 + 描边(pathItems 与 compoundPathItems 各一遍);
//     · 符号定义源下钻(与 pfOverprintRule 同一套), 否则符号里的四色黑点了没反应;
//     · 隐藏/锁定对象：不擅自改, 计入 skipped 如实回报(lockFirst 时才先解锁)。
//
//   ⚠ 与自动制版刻意不同的两处:
//     ① **不做**"裁切路径只处理描边"那条特殊分支 —— 这里按对象本身读写, 不碰 clipping 语义;
//     ② 复合路径按**自身**读写(与 pfOverprintRule 一致), 不逐组件改 —— 同一复合路径的
//        各组件共用一个填充, 逐组件写等于重复写同一笔, 还会让"改了 N 处"虚高。
//
//   写后核验：每个改过的通道都读回一次, 必须是 pfIsK100Raw(单黑) 才计 acted。
function pfRichBlackToK100(lockFirst) {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var doc = app.activeDocument;
    var lf = (lockFirst === true);
    var acted = 0, failed = 0;

    function k100() {
      var c = new CMYKColor();
      c.cyan = 0; c.magenta = 0; c.yellow = 0; c.black = 100;
      return c;
    }

    // v12.27: 外层骨架(图层预解锁 / 三组集合倒序 / 顶层符号实例解锁与阻挡 / 定义源下钻)
    //   并进 pfEachActionTarget(见该函数头), 本函数只剩判定、写入与核验计数。
    //   ⚠ symCompoundItems: false —— 符号定义源内的复合路径按**整条自身**读写;
    //     这与 pfClearOverprint / pfOverprintRule 的"逐组件"不同, 是历史口径, 本轮不动。
    var stat = pfEachActionTarget(doc, lf, {
      frame: function (tf) {
        try {
          var ca = tf.textRange.characterAttributes;
          // v12.12(原话："文字描边也判断可以么"): 填充与描边**各判各改**。
          //   原实现是 `if (!fc || !pfRichBlackChk(fc)) return;` —— 填充不是四色黑就整帧早退,
          //   描边永远没机会被处理, 于是"检查端报了描边、动作端转不到"。
          var fc = null;
          try { fc = ca.fillColor; } catch (eFc) {}
          if (fc && pfRichBlackChk(fc)) {
            try {
              // v11.93: 只写颜色 —— 叠印一个都不碰(见函数头)
              ca.fillColor = k100();
              // 核验：颜色确为单黑
              var nf = null;
              try { nf = ca.fillColor; } catch (eV1) {}
              if (pfIsK100Raw(nf)) acted++; else failed++;
            } catch (eW) { failed++; }
          }
          var scT = null;
          try { scT = ca.strokeColor; } catch (eScT) {}
          if (scT && pfRichBlackChk(scT)) {
            try {
              ca.strokeColor = k100();
              var nsT = null;
              try { nsT = ca.strokeColor; } catch (eV6) {}
              if (pfIsK100Raw(nsT)) acted++; else failed++;
            } catch (eWs) { failed++; }
          }
        } catch (eT) { failed++; }
      },
      path: function (pi) {
        var fOn = false, sOn = false;
        try { fOn = (pi.filled === true); } catch (eFo) {}
        try { sOn = (pi.stroked === true); } catch (eSo) {}
        if (fOn) {
          var fc2 = null; try { fc2 = pi.fillColor; } catch (e1) {}
          if (fc2 && pfRichBlackChk(fc2)) {
            try {
              pi.fillColor = k100();
              var nf2 = null;
              try { nf2 = pi.fillColor; } catch (eV3) {}
              if (pfIsK100Raw(nf2)) acted++; else failed++;
            } catch (e2) { failed++; }
          }
        }
        if (sOn) {
          var sc2 = null; try { sc2 = pi.strokeColor; } catch (e3) {}
          if (sc2 && pfRichBlackChk(sc2)) {
            try {
              pi.strokeColor = k100();
              var ns2 = null;
              try { ns2 = pi.strokeColor; } catch (eV5) {}
              if (pfIsK100Raw(ns2)) acted++; else failed++;
            } catch (e4) { failed++; }
          }
        }
      }
    }, { symCompoundItems: false });

    // v12.7: 顶层实例的下钻同样走 pfSymSource —— v11.39 抽出来时只改了内层 kIt,
    //   这四处顶层循环各留了一份手抄, 等于"抽了一半"。v12.27 起并进遍历器。
    var skipped = stat.skipped, unlocked = stat.unlocked;

    res.ok = true;
    res.acted = acted; res.skipped = skipped; res.failed = failed; res.unlocked = unlocked;
    res.message = (acted > 0 ? "四色黑已转单黑 " + acted + " 处(C0 M0 Y0 K100，叠印状态未改动)" : "未发现四色黑(四通道之和 ≥" + PF_RB_SUM + "%)") +
      (lf && unlocked > 0 ? "，解除锁定 " + unlocked + " 处" : "") +
      (skipped > 0 ? "，跳过 " + skipped + " 处(锁定/隐藏，状态未改动)" : "") +
      (failed > 0 ? "，失败 " + failed + " 处(写入后核验未通过，请人工检查)" : "") + "。";
  } catch (err) {
    res.ok = false;
    res.error = "四色黑转单黑失败：" + String(err);
  }
  return pfReturn(res);
}


// ============================================================
// v11.87: 卡⑨「专色描边」—— 按颜色关系决定给谁加同色叠印描边(手工陷印)
//   整套由 zhiban v0.9.2(jsx PF_BUILD 0.5.11) 移植; 规则已拍定, 2026-10-21 二次确认:
//     专色 ↔ 四色 ................ 两边都加(优先)
//     专色 ↔ 专色 ................ 两边都加(优先)
//     专色 ↔ 白色块(C0M0Y0K0) .... **不加**
//     专色 ↔ 纸白/空白 ........... **不加**
//     四色 ↔ 四色 ................ 不加
//     白色对象 ................... 不加, 也**不作为相邻源**
//     专色压在四色上(重叠) ....... 算相邻 ⇒ 要加
// v11.96(2026-11-23): **已经有其他颜色描边的图元一律不动。**
//   描边是原设计的一部分(白边、金边、客户指定描边), 拿陷印描边去覆盖它是改稿不是修稿。
// v11.96 同日：纸色[Paper] / 白色[White] 在 DOM 里是 SpotColor 壳, 必须按"无墨"归类
//   (见 pfIsNoInkSpot) —— 否则它们既进邻居池又不当遮挡物, "白块隔开两层墨"完全失效。
//   ⇒ **两侧都要过相邻判定**, 侧别不同、邻居口径不同:
//     · 专色 → 与「四色 或 另一个专色」相邻才加(bbox 接触/重叠)
//     · 四色 → 与「专色」相邻才加
//     · 白色 → 跳过, 且不进参照池(否则"专色贴白"会被白拉进来加描边)
//
// 相邻判定 = geometricBounds 矩形间隙近似:
//   横、纵间隙都 <= PF_TRAP_TOL(pt) 即判相邻(重叠时间隙为 0)。
//   ⚠ 误报场景：L 形/斜切/镂空 —— 盒子碰上了但图形没碰 ⇒ 给不挨专色的四色也加了描边,
//     它若压在别的四色上会混色。已确认接受此近似。
//
// ⚠ 描边只能整圈(无"只画某条边"的脚本接口) ⇒ 需要加的专色, 其贴白那侧也会外扩 W/2。
//   即"专色贴白不加"只能做到"不为白而加", 做不到"加了之后白侧没有描边"。
// ⚠ 叠印 = 两墨叠加 ⇒ 专色压在专色/四色上, 交界出现混色带(工艺代价, 已确认)。

// 相邻容差：0.05mm ≈ 0.14pt。共边图形 bbox 间隙通常是 0(或极小浮点差), 留一点余量。
var PF_TRAP_TOL = 0.2;   // pt

// v11.97: 选全 → 执行 之间的**交接名单**。
//   根因：执行端按 `doc.selection` 反推要处理谁。而 Illustrator 的选区是**有损的**:
//     ① 组内子对象赋值 `doc.selection = [...]` 会**上浮成父组**(隔离模式之外选不中孙子);
//     ② 只要有一个对象不可选, 整批赋值抛异常, 退回逐个 `selected = true` 时**静默失败**;
//     ③ 多图层/锁定态下选区的实际内容与赋进去的数组并不老是等价。
//   ⇒ 执行端不能再"照着选区猜", 必须拿**选全那一刻算出来的同一份名单**。
var PF_TRAP_PENDING = null;
var PF_TRAP_DOC = null;

// v11.96: 「实际无墨」的专色壳 —— 纸色 / 白色 / 0% 网点 / 全局 Process 且底色为 0
//   为什么必须单独认出来(2026-11-23 的条码案例):
//     纸色[Paper] 与 白色[White] 在 AI 的 DOM 里都是 **SpotColor 壳**, 只按 typename 分类
//     会把它们当成"专色" ⇒ 既进了陷印邻居池、又**不承担遮挡作用**。而白色在整套规则里
//     有两个职责：① 自己不加描边; ② 把上下两个墨层隔开(专色压白不陷印)。
//   ⚠ 只认"确实不上墨"的：名字是白色/纸色, 或 tint 为 0, 或 Process 壳折算后四通道全 0。
var PF_WHITE_SW = /^(?:\[?(?:纸色|白色|White|Paper)\]?)$/i;
function pfIsNoInkSpot(c) {
  try {
    // v12.63(性能): spot 只读一次(原 3 次)、spot.name 只读一次(原 2 次)、tint 只读一次(原 2 次)。
    //   陷印趟走的是 live 颜色(v12.61 的快照没接这里), 每个候选图元都要付这几读。
    var sp = c.spot;
    var spn = sp ? sp.name : null;
    var nm = spn ? String(spn) : "";
    if (PF_WHITE_SW.test(nm)) return true;
    var tv = c.tint;
    var t = (typeof tv === "number") ? tv : 100;
    if (t <= 0.01) return true;                    // 0% 网点 = 不上墨
    var m = t / 100;
    if (sp && sp.colorType === ColorModel.PROCESS) {
      var base = sp.color;
      if (base && base.typename === "CMYKColor") {
        return (Math.abs(base.cyan) * m < 0.5 && Math.abs(base.magenta) * m < 0.5 &&
                Math.abs(base.yellow) * m < 0.5 && Math.abs(base.black) * m < 0.5);
      }
    }
  } catch (e) {}
  return false;
}

// 填充色分类："spot" 专色 / "white" 白色(不上墨) / "cmyk" 四色 / "other" 渐变图案等
//   ⚠ v12.13(2026-11-25 "问题11.25.ai" 真机实测): **灰度 0% 与 RGB 纯白也是"白"**。
//     灰 0 与 RGB 255/255/255 在视觉与制版上都等同于纸白, 必须与 C0M0Y0K0 同待遇。
//     ⚠ 只认"真的不上墨"的：灰 1% 以上、RGB 不到纯白, 仍然归 "other" 不参与(不做过度扩张)。
function pfFillKind(c) {
  if (!c) return "other";
  var t = "";
  try { t = c.typename; } catch (e) { return "other"; }
  if (t === "SpotColor") {
    // v11.96: 纸色 / 白色 / 0% 网点 / 全局 Process 全 0 ⇒ 不上墨, 算白(且把上下墨层隔开)
    if (pfIsNoInkSpot(c)) return "white";
    // v12.29(2026-12-02): **全局印刷色按实际 CMYK 归四色, 不归专色**。
    //   否则这颗全局 black 会走专色那条路拿到陷印描边 —— 而 v12.18 明令「单黑一律不加
    //   陷印描边」, 那道保护只对 k === "cmyk" 生效, 于是条码 / 黑字被糊粗, 正是要避免的事。
    //   真专色 pfEffCMYK 返 null ⇒ 仍是 "spot", 陷印规则一个都没被放宽。
    try { if (pfEffCMYK(c)) return "cmyk"; } catch (e5) {}
    return "spot";
  }
  if (t === "CMYKColor") {
    try {
      if (Math.abs(c.cyan) < 0.01 && Math.abs(c.magenta) < 0.01 &&
          Math.abs(c.yellow) < 0.01 && Math.abs(c.black) < 0.01) return "white";
    } catch (e2) {}
    return "cmyk";
  }
  if (t === "GrayColor") {                     // v12.13: 灰 0% = 纸白
    try { if (Math.abs(c.gray) < 0.01) return "white"; } catch (e3) {}
    return "other";
  }
  if (t === "RGBColor") {                      // v12.13: RGB 纯白 = 纸白
    try { if (c.red >= 254 && c.green >= 254 && c.blue >= 254) return "white"; } catch (e4) {}
    return "other";
  }
  return "other";   // 渐变 / 图案 / 灰度(非 0) / RGB(非纯白) / 无填充
}

// v12.13(2026-11-25 真机实测): **复合路径读不到自身的 filled / fillColor**
//   (AI 28.0.0 上 CompoundPathItem 的 filled / strokeWidth / strokeColor 全读成 undefined)。
//   后果比想象中严重 —— 旧代码在 pfTrapCollect 里 `filled === true` 取假就 return, 于是
//   复合路径**从来没进过参照池**:
//     · 转曲后的文字(那份稿子的「精选大豆油」= 5 个复合路径)一个描边都加不上;
//     · 二维码的定位角标(2 子路径的环)也从来加不上;
//     · 它同样不能当遮挡物 / 邻居(这一条在复合路径上本来是空转, 因为多数复合路径没填色)。
function pfNodeFill(node) {
  if (!node) return { on: false, c: null };
  var on = false, c = null;
  try { if (node.filled === true) on = true; } catch (e0) {}
  try { var x = node.fillColor; if (x) c = x; } catch (e1) {}
  if (on && c) return { on: true, c: c };
  var subs = null;
  try { subs = node.pathItems; } catch (e2) { subs = null; }
  if (!subs) return { on: on, c: c };
  var n = 0; try { n = subs.length; } catch (e3) { n = 0; }
  for (var i = 0; i < n; i++) {
    var sOn = false, sC = null;
    try { if (subs[i].filled === true) sOn = true; } catch (e4) {}
    try { var y = subs[i].fillColor; if (y) sC = y; } catch (e5) {}
    if (sOn && sC) return { on: true, c: sC };
  }
  return { on: on, c: c };
}

// v11.96: 半强度地判"同一个颜色族" —— 只看**色板/四值**, 不要求 tint 完全相等。
//   用途：区分"这条描边是照我们的口径加的"(同族, 可以对齐 tint) 还是"原设计另画的一条"
//   (别的颜色, 一个像素都不能动)。tint 差异(60% 填充 + 100% 描边)属于前者 —— 那正是
//   v11.73 修过的老 bug(把 tint 100 的描边误判成"已处理"), 不能因为本轮改了跳过规则
//   又把它放回来。
function pfSameFamily(a, b) {
  if (!a || !b) return false;
  var ta = "", tb = "";
  try { ta = a.typename; } catch (e1) { return false; }
  try { tb = b.typename; } catch (e2) { return false; }
  if (ta !== tb) return false;
  if (ta === "SpotColor") {
    try {
      var na = a.spot && a.spot.name, nb = b.spot && b.spot.name;
      return String(na) === String(nb);
    } catch (e3) { return false; }
  }
  try { return pfColorSameParts(pfColorParts(a), b); } catch (e4) {}
  return false;
}

// v11.96: 图元的描边状态 —— 三态, 统计/选中/执行三处**必须同源**(否则又是"说 N 做 M")
//   0 = 没有描边(未描边, 或描边宽 <= 0 —— 宽度 0 的描边视觉上不存在, 按"没有"处理)
//   1 = 有描边且与填充**同族**(同色板/同四值)
//   2 = 有描边但**是别的颜色**(白边、金边、客户指定的描边)
//   ⚠ v11.95(2026-11-24): 1 和 2 **行为已经一致 —— 都一动不动**。
//   2026-11-23: "如果专色本身有其他颜色的描边，按按钮后不要把描边改成专色描边
//   并叠印，只改没有描边的专色进行描边。"
//   ⚠ 判"同族"而不是"完全相同"见 pfSameFamily 的说明：tint 不同仍是同一条陷印描边。
function pfStrokeStateOf(t, fc) {
  if (!t) return 0;
  var sOn = false; try { sOn = (t.stroked === true); } catch (e0) { sOn = false; }
  if (!sOn) return 0;
  var w = 0; try { w = t.strokeWidth; } catch (e1) { w = 0; }
  if (!(typeof w === "number" && w > 0)) return 0;
  var sc = null; try { sc = t.strokeColor; } catch (e2) { sc = null; }
  if (!sc) return 0;                     // 描边开着却读不到颜色 ⇒ 当没有处理(保守：不去动它)
  try { return pfSameFamily(sc, fc) ? 1 : 2; } catch (e3) {}
  return 2;
}
function pfStrokeState(pi, fc) {
  var st = pfStrokeStateOf(pi, fc);
  if (st > 0) return st;
  // v12.13: 复合路径自身读不到 stroked/strokeWidth/strokeColor(AI 28.0.0 实测)
  //   ⇒ 回退到子路径：**任一**子路径有描边就算"有"。
  //   不这么做的话, 转曲文字上原设计画好的描边会被当成"没描边", 再被面板盖一层。
  var subs = null; try { subs = pi.pathItems; } catch (e4) { subs = null; }
  if (!subs) return st;
  var n = 0; try { n = subs.length; } catch (e5) { n = 0; }
  for (var i = 0; i < n; i++) {
    var s2 = pfStrokeStateOf(subs[i], fc);
    if (s2 > 0) return s2;
  }
  return 0;
}

// 递归一个节点：组往下钻, 文字单独回调(kind="text"), 路径交出去(kind="path")
function pfSpotWalk(node, fn, depth) {
  if (depth === undefined) depth = 0;
  if (depth > PF_MAX_DEPTH) return;
  var tn = ""; try { tn = node.typename; } catch (e0) { return; }
  if (tn === "GroupItem") {
    var its = null; try { its = node.pageItems; } catch (e1) { its = null; }
    if (its) { var n = its.length; for (var i = 0; i < n; i++) pfSpotWalk(its[i], fn, depth + 1); }
    return;
  }
  if (tn === "TextFrame") { fn(null, "text"); return; }
  if (tn === "PathItem" || tn === "CompoundPathItem") { fn(node, "path"); return; }
}

// 递归一个图层(含子图层) —— 注意 layer.pageItems **不含**子图层内容, 必须分开递归
//   ⚠ 图层嵌套与对象组嵌套**分开计数**(各 64): 层内对象重新从 0 起算, 与原来一致。
function pfSpotWalkLayer(ly, fn, depth) {
  if (depth === undefined) depth = 0;
  if (depth > PF_MAX_DEPTH) return;
  // v11.90: 对照层不参与专色统计 —— 栅格即使带着专色信息, 也不该被算成"需要陷印的图元"。
  if (pfIsAuxLayer(ly)) return;
  var its = null; try { its = ly.pageItems; } catch (e0) { its = null; }
  if (its) { var n = its.length; for (var i = 0; i < n; i++) pfSpotWalk(its[i], fn, 0); }
  var subs = null; try { subs = ly.layers; } catch (e1) { subs = null; }
  if (subs) { var m = subs.length; for (var j = 0; j < m; j++) pfSpotWalkLayer(subs[j], fn, depth + 1); }
}

// 收集文档里所有"参与陷印"的填充图元(含 bbox) —— 统计与执行共用
//   ⚠ geometricBounds = [left, top, right, bottom]。AI 坐标系 y 轴向上为正,
//     所以 **top 的数值 > bottom**(和网页的 y 向下相反) ⇒ 判定前一律先归一化, 别直接比较。
//   ⚠ 渐变/图案/RGB/灰度/无填充一律不收(规则里没有它们的位置)
function pfTrapCollect(doc) {
  var out = { items: [], textSkipped: 0, capped: false };
  var CAP = 5000;   // 防超大文档卡死
  function onNode(node, kind) {
    if (kind === "text") { out.textSkipped++; return; }
    if (out.items.length >= CAP) { out.capped = true; return; }
    // v12.13: 用 pfNodeFill 而不是直接读 node.filled —— 复合路径的 filled/fillColor
    //   在 AI 28.0.0 上读不到, 直读会把**转曲文字**整体漏掉(见 pfNodeFill 的说明)。
    var fo = pfNodeFill(node);
    if (!fo.on) return;
    var fc = fo.c;
    var k = pfFillKind(fc);
    if (k === "other") return;
    var b = null; try { b = node.geometricBounds; } catch (e3) {}
    if (!b || b.length < 4) return;
    out.items.push({
      it: node, kind: k, l: b[0], t: b[1], r: b[2], b: b[3],
      // v11.99: 存一份填充色 —— 遮挡判定要判断"中间那层是不是同一种墨"(见 pfObstructed)
      fc: fc,
      // 归一化后的大小值(x0<x1 / y0<y1), 相邻判定直接读它 —— 见上方移植差异 ③
      nx0: (b[0] < b[2] ? b[0] : b[2]), nx1: (b[0] < b[2] ? b[2] : b[0]),
      ny0: (b[1] < b[3] ? b[1] : b[3]), ny1: (b[1] < b[3] ? b[3] : b[1]),
      // v11.95: 绘制序号(= 本数组下标)。pfSpotWalkLayer 的遍历顺序就是 AI 的绘制
      //   顺序(图层下→上, 容器内下→上, 子图层整体在父层对象之上), 所以下标越大越靠上。
      //   遮挡判定(pfObstructed)拿它比较谁夹在谁中间 —— 见下方"遮挡"一节。
      z: out.items.length
    });
  }
  try {
    var lys = doc.layers;
    var ln = lys.length;
    for (var i = 0; i < ln; i++) pfSpotWalkLayer(lys[i], onNode);
  } catch (e) {}
  return out;
}

// 取归一化盒(已有 nx0 的直接返回; 手搓的 {l,t,r,b} 现算一份)
//   ⚠ 不假设轴向 —— AI 的 y 轴向上为正, geometricBounds 是 [left, top, right, bottom]
//     且 **top 的数值大于 bottom**。旧的"直接拿 top 当上边、bottom 当下边相减"会把
//     纵向间隙算成两对象跨度之和 ⇒ **纵向相接永远判不出相邻**(zhiban v0.9.1 真机漏判)。
function pfBoxNorm(o) {
  if (o && o.nx0 !== undefined && o.nx1 !== undefined &&
      o.ny0 !== undefined && o.ny1 !== undefined) return o;
  var x1 = o.l, x2 = o.r, y1 = o.t, y2 = o.b;
  return {
    nx0: (x1 < x2 ? x1 : x2), nx1: (x1 < x2 ? x2 : x1),
    ny0: (y1 < y2 ? y1 : y2), ny1: (y1 < y2 ? y2 : y1)
  };
}
// 两个 bbox 是否接触/重叠(横纵间隙都 <= tol)
function pfBBoxNear(a, b, tol) {
  var A = pfBoxNorm(a), B = pfBoxNorm(b);
  var dx = Math.max(0, A.nx0 - B.nx1, B.nx0 - A.nx1);
  var dy = Math.max(0, A.ny0 - B.ny1, B.ny0 - A.ny1);
  return (dx <= tol && dy <= tol);
}

// ============================================================
// v11.95: 相邻判定补上"遮挡"这一维(2026-11-23 报的两个 bug)
// ------------------------------------------------------------
// 症状：底层四色 / 中层白色 / 顶层专色, 三者 bbox 层层叠合 ⇒ 底层四色与顶层专色
//   被判成"相邻" ⇒ ① 四色被误加描边(四色只该与**直接接触**的专色陷印);
//   ② 那个只贴白/被白隔开的专色也被拉进陷印名单。
// 根因：pfBBoxNear 只看矩形是否交叠, 既不认 z 序, 也不认中间夹的东西。白色对象
//   虽然被排除在邻居池外(专色压白不陷印 —— 这条规则本身是对的), 但"排除"被做成了
//   "完全无视", 于是白色既不是相邻源、也**不承担分隔作用**。
// 三条判据(必须全中):
//   ① O 的 z 严格夹在 A、B 之间(AI 里上层才不会遮挡下层, 垫在下面的白不构成分隔);
//   ② O 的 bbox **完全覆盖** A∩B 的交叠区(留 tol 余量);
//   ③ A∩B 必须是**真实二维重叠**(任一轴退化成线就不判 —— 共边对象交接面太小,
//      "有没有被盖住"判断不可靠, 保守起见仍按相邻处理)。

// A、B 的真实二维交叠区; 不重叠 / 任一轴退化 ⇒ null(不做遮挡判定)
function pfBoxOverlap(a, b, tol) {
  var A = pfBoxNorm(a), B = pfBoxNorm(b);
  var x0 = Math.max(A.nx0, B.nx0), x1 = Math.min(A.nx1, B.nx1);
  var y0 = Math.max(A.ny0, B.ny0), y1 = Math.min(A.ny1, B.ny1);
  if (x1 - x0 <= tol || y1 - y0 <= tol) return null;
  return { nx0: x0, nx1: x1, ny0: y0, ny1: y1 };
}

// O 的 bbox 是否完全覆盖 ov
function pfBoxCovers(o, ov, tol) {
  var O = pfBoxNorm(o);
  return (O.nx0 <= ov.nx0 + tol && O.nx1 >= ov.nx1 - tol &&
          O.ny0 <= ov.ny0 + tol && O.ny1 >= ov.ny1 - tol);
}

// 遮挡池条数上限 —— 超出就直接不判遮挡(退回旧行为), 防超大文档卡死。
//   occluders 就是 pfTrapCollect 的 items, z 即下标 ⇒ 夹在中间的那段是**连续切片**,
//   只需遍历 items[lo+1 .. hi-1], 不必全池扫。
var PF_OCC_MAX = 5000;        // 池子超过这个数 ⇒ 放弃遮挡判定
// ⚠ 必须 **≥ pfTrapCollect 里的 CAP**(两处都是 5000) —— 池子一旦比它大, 多出来的那段
//   会落进 pfObstructed 的 `if (n > PF_OCC_MAX) return false` 分支(放弃遮挡判定),
//   陷印会**静默多报**(把被遮挡的当成"相邻需要陷印")。改任一处必须同改另一处。
// v12.16(2026-11-26 的「条码.ai」实测): 400 -> **2000**。
//   ⚠ 代价：每一对近邻要扫的切片变长。实测 1805 条的稿从 142ms 涨到 181ms(Node),
//     真机 ExtendScript 约慢 5~10 倍但同样是毫秒级到秒级; 若将来遇到超大稿变卡,
//     先降 PF_OCC_MAX(整池上限), 别把这里改回 400 —— 那会让条码类对象重新被误判。
var PF_OCC_SPAN_MAX = 2000;

// A、B 之间是否夹着**另一种墨**把二者隔开
//   a、b、occluders 都必须是 pfTrapCollect 的 entry(带 z / nx0..ny1 / fc)
//   ⇒ 遮挡物必须与 A、B **都不是同一种墨**才算数。
var PF_OCC_SAME_SKIP = true;
// v12.13(2026-11-25): **同一种墨的两个图元之间不算"需要陷印的相邻"**。
//   ⚠ 只跳"同族"(同色板名 / 同四值, 见 pfSameFamily), 不同专色之间照旧要陷印。
var PF_NEAR_SAME_SKIP = true;
function pfSameInkEntry(x, y) {
  if (!x || !y) return false;
  if (!x.fc || !y.fc) return false;
  try { return pfSameFamily(x.fc, y.fc); } catch (e) { return false; }
}
function pfObstructed(a, b, occluders, tol) {
  if (!a || !b || !occluders) return false;
  var za = a.z, zb = b.z;
  if (typeof za !== "number" || typeof zb !== "number") return false;
  var ov = pfBoxOverlap(a, b, tol);
  if (!ov) return false;
  var n = occluders.length;
  if (n > PF_OCC_MAX) return false;
  var lo = (za < zb ? za : zb), hi = (za < zb ? zb : za);
  if (hi - lo < 2) return false;                 // 紧邻两层, 中间没东西可夹
  if (hi - lo > PF_OCC_SPAN_MAX) return false;
  for (var i = lo + 1; i < hi; i++) {
    var o = occluders[i];
    if (!o) continue;
    if (!pfBoxCovers(o, ov, tol)) continue;
    // v11.99: 同墨不算分隔(见上方说明)。判不出颜色时保守地**仍按分隔处理**(宁可漏判)。
    if (PF_OCC_SAME_SKIP && (pfSameInkEntry(o, a) || pfSameInkEntry(o, b))) continue;
    return true;
  }
  return false;
}

// 在 items 里按 pageItem 引用找回 entry(取 z 用)
//   ⚠ pfSpotTrap 的执行端是从 selection 遍历出来的裸 pageItem, 拿不到 z,
//     必须回池里认领同一条 entry; 认不到就返回 null(调用端退回不判遮挡)。
function pfEntryOf(items, it) {
  if (!items || !it) return null;
  var n = items.length;
  for (var i = 0; i < n; i++) if (items[i].it === it) return items[i];
  return null;
}

// v12.59(性能：邻接判定加空间网格): 候选集缩小, 判定规则一个字不改。
//   背景：v12.57/12.58 之前, 每个专色都要线性遍历整个 peers 池(专色+四色), 每个四色
//     又要线性遍历 spots ⇒ 包装稿几千条路径时是 O(N·M)。大稿里「专色」这一段
//     只占 1.1s, 但条码/角标类稿子条数一多就会明显; 且这段以后还会被反复调用。
//   做法：把 peers / spots 按 72pt 网格登记一次(box.left 落格), 查询时只取「查询盒 ± tol」
//     覆盖到的格子。**关键是这个剪枝是无损的**: 两个盒子只要 pfBBoxNear 成立(任一方向
//     间隙 ≤ tol), 它们的 x 区间与 y 区间就必然各自在「A ± tol」范围内相交 ⇒ 交叠点所在
//     的那个格子同时被两边覆盖 ⇒ 一定被查到。
//   兜底：单个对象覆盖格子数 > PF_NEAR_MAX_CELLS ⇒ 进 overflow, 每次都参与(不漏判);
//     查询范围过大或坐标异常(非有限数) ⇒ 直接返回整个池子, 退回完整扫描。
//   同族跳过 / 遮挡否决仍在候选集上逐条跑, 顺序无关(只问"有没有一个能成立”)。
var PF_NEAR_CELL = 72;        // pt, 约 1 英寸; 只影响性能, 不影响判定精度
var PF_NEAR_MAX_CELLS = 64;   // 单对象最多登记/查询的格子数
var PF_NEAR_MARK_SEQ = 0;     // 去重标记序号(候选集里同一 entry 可能被多个格子命中)
function pfNearCellRange(box, tol, cell) {
  var B;
  try { B = pfBoxNorm(box); } catch (e) { return null; }
  if (!B || !isFinite(B.nx0) || !isFinite(B.nx1) || !isFinite(B.ny0) || !isFinite(B.ny1)) return null;
  var x0 = Math.floor((B.nx0 - tol) / cell), x1 = Math.floor((B.nx1 + tol) / cell);
  var y0 = Math.floor((B.ny0 - tol) / cell), y1 = Math.floor((B.ny1 + tol) / cell);
  var count = (x1 - x0 + 1) * (y1 - y0 + 1);
  if (!(count > 0) || count > PF_NEAR_MAX_CELLS || !isFinite(count)) return null;
  return { x0: x0, x1: x1, y0: y0, y1: y1 };
}
function pfNearIndexBuild(items) {
  var idx = { items: items || [], buckets: {}, overflow: [], cell: PF_NEAR_CELL };
  for (var i = 0; i < idx.items.length; i++) {
    var e = idx.items[i], r = pfNearCellRange(e, 0, idx.cell);
    if (!r) { idx.overflow.push(e); continue; }   // 超大/异常 ⇒ 每次查询都带上
    for (var x = r.x0; x <= r.x1; x++) {
      for (var y = r.y0; y <= r.y1; y++) {
        var key = "g" + x + "_" + y;
        if (!idx.buckets[key]) idx.buckets[key] = [];
        idx.buckets[key].push(e);
      }
    }
  }
  return idx;
}
function pfNearIndexCandidates(box, idx, tol) {
  if (!idx || !idx.items) return null;
  var r = pfNearCellRange(box, tol, idx.cell);
  if (!r) return idx.items;                      // 查询盒太大/坐标异常 ⇒ 全量, 宁可慢不可漏
  var out = [], mark = ++PF_NEAR_MARK_SEQ;
  if (PF_NEAR_MARK_SEQ > 2000000000) { PF_NEAR_MARK_SEQ = 1; mark = 1; }
  for (var x = r.x0; x <= r.x1; x++) {
    for (var y = r.y0; y <= r.y1; y++) {
      var a = idx.buckets["g" + x + "_" + y];
      if (!a) continue;
      for (var i = 0; i < a.length; i++) {
        var e = a[i];
        if (!e || e._pfNearMark === mark) continue;
        e._pfNearMark = mark;
        out.push(e);
      }
    }
  }
  for (var j = 0; j < idx.overflow.length; j++) {
    var o = idx.overflow[j];
    if (!o || o._pfNearMark === mark) continue;
    o._pfNearMark = mark;
    out.push(o);
  }
  return out;
}

// 该图元是否与 peers 里**除自己以外**的任一项相邻
//   self : 自己的 pageItem 引用 —— 必须传! peers 池里含自己(专色的邻居包括别的专色),
//          不按引用排除会让每个专色都"与自己相邻" ⇒ 退化成"一律加"。
//          ⚠ 不能靠 item.it === ... 判断：手搓的 box 没有 .it 属性, 那个比较恒为 false。
//   ⚠ 注意 peers 池**本身**决定规则(专色看 专色+四色 / 四色只看专色), 遮挡判定只是
//     在"已判相邻"的基础上再做一次否决, 不改变谁能当邻居。
//   index(v12.59): 可选的 pfNearIndexBuild 结果; 不传就保持原来的完整扫描(老调用点/单测不受影响)。
function pfNearPeer(box, peers, tol, self, occ, index) {
  var pool = index ? pfNearIndexCandidates(box, index, tol) : null;
  if (!pool) pool = peers;
  var n = pool.length;
  for (var i = 0; i < n; i++) {
    if (self && pool[i].it === self) continue;
    if (!pfBBoxNear(box, pool[i], tol)) continue;
    // v12.13: 同一种墨 ⇒ 不算相邻(同色版上没有套印缝, 见 PF_NEAR_SAME_SKIP 的说明)。
    //   手搓 box 没有 fc ⇒ pfSameInkEntry 返回 false ⇒ 保持旧行为。
    if (PF_NEAR_SAME_SKIP && pfSameInkEntry(box, pool[i])) continue;
    if (occ && pfObstructed(box, pool[i], occ, tol)) continue;   // 被隔开 ⇒ 不算相邻
    return true;
  }
  return false;
}

// 只读统计(供卡片显示):
//   spotTotal   专色填充图元总数(含只贴白的)
//   spot        其中**需要陷印**的(与四色或另一个专色相邻)
//   spotDone    需陷印的专色里已带同色叠印描边的
//   cmykAdj     与专色相邻的四色图元数(会加)
//   cmykAdjDone 其中已带同色叠印描边的
//   white       白色对象数(跳过, 也不作为相邻源)
//   spotIdle    只与白/空白相邻、因此不处理的专色数
//   strokeKept  相邻但**自己已经有别的颜色的描边** ⇒ 一律不动(v11.96)
//   spotLocked  相邻但锁定/隐藏的专色 ⇒ 动手时跳过, 所以也不算"待加"
function pfSpotScan(doc) {
  var st = { spotTotal: 0, spot: 0, spotDone: 0, cmykAdj: 0, cmykAdjDone: 0, white: 0,
             textSkipped: 0, spotIdle: 0, strokeKept: 0, spotLocked: 0 };
  var col = pfTrapCollect(doc);
  st.textSkipped = col.textSkipped;
  var spots = [], cmyks = [], i, n = col.items.length, it, fc, ss, sb;
  for (i = 0; i < n; i++) {
    it = col.items[i];
    if (it.kind === "spot") spots.push(it);
    else if (it.kind === "cmyk") cmyks.push(it);
    else if (it.kind === "white") st.white++;
  }
  // 专色的相邻源 = 其它专色 + 四色(白色排除在外 —— 专色压白/贴白不做陷印)
  var peers = [], j;
  for (j = 0; j < spots.length; j++) peers.push(spots[j]);
  for (j = 0; j < cmyks.length; j++) peers.push(cmyks[j]);
  // v12.59: 两个索引各建一次(不是每对象建一次!) —— 一个给专色查 peers, 一个给四色查 spots
  var peerIndex = pfNearIndexBuild(peers), spotIndex = pfNearIndexBuild(spots);

  st.spotTotal = spots.length;
  for (i = 0; i < spots.length; i++) {
    if (!pfNearPeer(spots[i], peers, PF_TRAP_TOL, spots[i].it, col.items, peerIndex)) { st.spotIdle++; continue; }
    fc = spots[i].fc;      // v12.13: 用收集时存的那份 —— 复合路径的 it.fillColor 读出来是 null
    // v11.95: 已有**同族**描边(比如自己那圈 3mm 专色描边)算「已加」, 但仍留在
    //   「需加」里 —— 表格「需加 / 已加 / 待加」三列才平账。执行端 pfTrapStrokeApply
    //   对这类对象只返回 kept, 一个属性都不改(见那里的说明)。
    ss = fc ? pfStrokeState(spots[i].it, fc) : 0;
    if (ss === 2) { st.strokeKept++; continue; }
    // 专色数量少(通常 <50), 逐条查锁定链的代价可以忽略; 四色侧不查(可能成百上千, 会拖慢每次检查)
    sb = null; try { sb = pfBlockInfo(spots[i].it); } catch (e5) { sb = null; }
    if (sb) { st.spotLocked++; continue; }
    st.spot++;
    if (ss === 1) st.spotDone++;   // 已有同族描边 ⇒ 计入「已加」, 但不改粗细
  }
  for (i = 0; i < cmyks.length; i++) {
    fc = cmyks[i].fc;      // v12.13: 同上, 复合路径读不到自身 fillColor
    // v12.18: 单黑(K100)不算「相邻四色」—— 它既不需要同色描边, 也不需要描边叠印
    //   (黑版本来就该压印; 给条码条/黑字加一圈 0.2mm 同色描边只会把它们糊粗糊死)。
    //   ⚠ 只是**不统计 / 不选中 / 不执行**这三件事, 千万**别**把单黑从 cmyks/peers 池里
    //     摘掉, 也别在 pfFillKind 里把它改判成 white/other —— 贴着单黑的专色照旧要陷印,
    //     它仍然是一个真实的邻居(改判成白会让那个专色误走「只贴白不处理」)。
    if (fc && pfIsK100Raw(fc)) continue;
    if (!pfNearPeer(cmyks[i], spots, PF_TRAP_TOL, cmyks[i].it, col.items, spotIndex)) continue;   // 四色的相邻源只认专色
    ss = fc ? pfStrokeState(cmyks[i].it, fc) : 0;
    if (ss === 2) { st.strokeKept++; continue; }     // 同上：别的颜色的描边不动
    st.cmykAdj++;
    if (ss === 1) st.cmykAdjDone++;
  }
  return st;
}

// 选中所有"需要加描边"的图元 —— 卡⑨按钮的第一步。
//   口径(2026-10-21 再确认): 专色**也必须与四色或另一个专色相邻**才选;
//     只贴白/空白/压在白色块上的专色不选(白色不是陷印对象)。
function pfSpotSelectAll() {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var doc = app.activeDocument;
    var col = pfTrapCollect(doc);
    var spots = [], cmyks = [], i, n = col.items.length, it;
    for (i = 0; i < n; i++) {
      it = col.items[i];
      if (it.kind === "spot") spots.push(it);
      else if (it.kind === "cmyk") cmyks.push(it);
    }
    // 专色的相邻源 = 其它专色 + 四色(白色排除)
    var peers = [], j;
    for (j = 0; j < spots.length; j++) peers.push(spots[j]);
    for (j = 0; j < cmyks.length; j++) peers.push(cmyks[j]);
    var peerIndex = pfNearIndexBuild(peers), spotIndex = pfNearIndexBuild(spots);   // v12.59

    var list = [], skipped = 0, nSpot = 0, nCmyk = 0, nIdle = 0, nKept = 0, fcP, ssP;
    // 返回 true = 真的进了选区 —— 计数只认真正选中的, 锁定的不能算进 "已选中 N 个"
    function pick(entry) {
      var bi = null; try { bi = pfBlockInfo(entry.it); } catch (e) { bi = null; }
      if (bi) { skipped++; return false; }     // 锁定/隐藏的选不上, 计数告知
      list.push(entry.it);
      return true;
    }
    for (i = 0; i < spots.length; i++) {
      if (!pfNearPeer(spots[i], peers, PF_TRAP_TOL, spots[i].it, col.items, peerIndex)) { nIdle++; continue; }   // 只贴白/空白/被隔开
      // v11.96: 已有其他颜色描边的**不选** —— 执行端也不会动它, 选进选区只会让用户
      //   以为"这些也要改", 白担一次心跳。
      try { fcP = spots[i].fc; } catch (eFp) { fcP = null; }   // v12.13: 复合路径要用收集时那份
      ssP = fcP ? pfStrokeState(spots[i].it, fcP) : 0;
      if (ssP === 2) { nKept++; continue; }
      if (pick(spots[i])) nSpot++;
    }
    for (i = 0; i < cmyks.length; i++) {
      try { fcP = cmyks[i].fc; } catch (eFc2) { fcP = null; }   // v12.13: 同上
      // v12.18: 单黑(K100)不选 —— 口径同 pfSpotScan, 否则「选中 N 个」与「处理 N 个」对不上账
      if (fcP && pfIsK100Raw(fcP)) continue;
      if (!pfNearPeer(cmyks[i], spots, PF_TRAP_TOL, cmyks[i].it, col.items, spotIndex)) continue;
      ssP = fcP ? pfStrokeState(cmyks[i].it, fcP) : 0;
      if (ssP === 2) { nKept++; continue; }
      if (pick(cmyks[i])) nCmyk++;
    }

    // v11.97: 名单先交出去, 再谈选区高亮 —— 二者从此解耦。
    //   选区只是"给用户看一眼"的提示, 真正决定处理谁的是这份 list。
    PF_TRAP_PENDING = list.slice(0);
    PF_TRAP_DOC = doc;

    // 先清空再赋值 —— 不清会把上一次的选中累加进来
    var selErr = "";
    try { doc.selection = null; } catch (eN) {}
    if (list.length > 0) {
      try { doc.selection = list; }
      catch (eSel) {
        // v11.97: 不再 return —— 高亮失败不该连累处理(名单已经拿到手了)。
        //   原实现这里直接返回错误, execActionMulti 是 fail-fast ⇒ 第二步(真正加描边)根本不会跑。
        selErr = "(其中部分对象无法高亮，但处理仍按名单执行)";
      }
    }

    res.ok = true;
    res.count = list.length; res.spot = nSpot; res.cmyk = nCmyk;
    res.skipped = skipped; res.spotIdle = nIdle; res.strokeKept = nKept;
    res.pending = list.length;
    res.message = (list.length > 0
      ? "已选中 " + nSpot + " 个专色" + (nCmyk > 0 ? " + " + nCmyk + " 个与专色相邻的四色" : "") +
        "，共 " + list.length + " 个对象" + selErr
    : "未发现需要陷印的专色/相邻四色图元") +
      (nIdle > 0 ? "(另有 " + nIdle + " 个专色只与白色/空白相邻，按规则不处理)" : "") +
      (nKept > 0 ? "(另有 " + nKept + " 个已有其他颜色的描边，不改动)" : "") +
      (skipped > 0 ? "(另有 " + skipped + " 个锁定/隐藏对象未选中，需先解锁)" : "") + "。";
  } catch (err) {
    res.ok = false;
    res.error = "选中失败：" + String(err);
  }
  return pfReturn(res);
}

// v11.102: 「写一条描边」的共用实现 —— 手动按钮与全部按钮**必须同源**,
//   否则又会出现"这颗加了、那颗没加 / 颜色不一样"的老账。
function pfTrapSetStrokeColor(pi, fc, k) {
  if (k === "spot") {
    var sc = new SpotColor();
    sc.spot = fc.spot;
    sc.tint = (typeof fc.tint === "number") ? fc.tint : 100;
    pi.strokeColor = sc;
  } else {
    var cc = new CMYKColor();
    cc.cyan = fc.cyan; cc.magenta = fc.magenta; cc.yellow = fc.yellow; cc.black = fc.black;
    pi.strokeColor = cc;
  }
}

// ============================================================
// v12.49: 描边对齐 —— 真机事实是 ExtendScript **没有** strokeAlignment 属性,
//   StrokeAlignment 枚举也不存在(Adobe 官方脚本参考里没有这项, 社区多年结论一致)。
//   v12.48 那句"给 t.strokeAlignment 赋枚举值"的写法一直在抛异常被 catch 吞掉, 描边实际仍是居中 ——
//   所以"内描边"看上去没生效。唯一可走的路是 AI 原生 Action:
//     动态拼一份 .aia 文本 -> app.loadAction -> app.doScript -> app.unloadAction
//   内部命令 ai_plugin_setStroke, 最后一个枚举参数就是对齐(Inside / Center)。
//   ⚠ 这个 Action 会**顺带**写宽度 / 端点 / 斜接 / 虚线, 所以执行完必须把宽度与叠印重写回来;
//     颜色不在它的参数里, 不会被改。
//   v12.81(实测): 宽度参数的单位是 **pt** —— 原来固定写 1.0, 落地就是 1pt = 0.353mm,
//     和卡上填的「描边宽」对不上。现在把本次的 wPt 直接写进 Action, 事后仍回写 + 回读核验。
//   ⚠ 只对闭合路径有意义 —— 开放路径 AI 自己就不支持内/外对齐, 这类对象只报不白改。
// ============================================================
function pfAlignAiaText(which, wPt) {
  var isIn = (which === "inside");
  var vw = 1.0;                                   // v12.81: 缺省值只为兜底, 正常都走 wPt
  try { if (isFinite(wPt) && wPt > 0) vw = wPt; } catch (eW) { vw = 1.0; }
  var nmHex = isIn ? "496e73696465" : "43656e746572";   // "Inside" / "Center"(各 6 字节)
  var nmVal = isIn ? 1 : 0;
  var L = [
    "/version 3",
    "/name [ 4",
    "\t74657374",
    "]",
    "/isOpen 1",
    "/actionCount 1",
    "/action-1 {",
    "\t/name [ 9",
    "\t\t5365745374726f6b65",
    "\t]",
    "\t/keyIndex 0",
    "\t/colorIndex 0",
    "\t/isOpen 0",
    "\t/eventCount 1",
    "\t/event-1 {",
    "\t\t/useRulersIn1stQuadrant 0",
    "\t\t/internalName (ai_plugin_setStroke)",
    "\t\t/localizedName [ 10",
    "\t\t\t536574205374726f6b65",
    "\t\t]",
    "\t\t/isOpen 0",
    "\t\t/isOn 1",
    "\t\t/hasDialog 0",
    "\t\t/parameterCount 7",
    "\t\t/parameter-1 {",
    "\t\t\t/key 2003072104",
    "\t\t\t/showInPalette -1",
    "\t\t\t/type (unit real)",
    "\t\t\t/value " + vw,
    "\t\t\t/unit 592476268",
    "\t\t}",
    "\t\t/parameter-2 {",
    "\t\t\t/key 1667330094",
    "\t\t\t/showInPalette -1",
    "\t\t\t/type (enumerated)",
    "\t\t\t/name [ 8",
    "\t\t\t\t4275747420436170",
    "\t\t\t]",
    "\t\t\t/value 0",
    "\t\t}",
    "\t\t/parameter-3 {",
    "\t\t\t/key 1836344690",
    "\t\t\t/showInPalette -1",
    "\t\t\t/type (real)",
    "\t\t\t/value 4.0",
    "\t\t}",
    "\t\t/parameter-4 {",
    "\t\t\t/key 1785686382",
    "\t\t\t/showInPalette -1",
    "\t\t\t/type (enumerated)",
    "\t\t\t/name [ 10",
    "\t\t\t\t4d69746572204a6f696e",
    "\t\t\t]",
    "\t\t\t/value 0",
    "\t\t}",
    "\t\t/parameter-5 {",
    "\t\t\t/key 1684825454",
    "\t\t\t/showInPalette -1",
    "\t\t\t/type (integer)",
    "\t\t\t/value 0",
    "\t\t}",
    "\t\t/parameter-6 {",
    "\t\t\t/key 1684104298",
    "\t\t\t/showInPalette -1",
    "\t\t\t/type (boolean)",
    "\t\t\t/value 0",
    "\t\t}",
    "\t\t/parameter-7 {",
    "\t\t\t/key 1634494318",
    "\t\t\t/showInPalette -1",
    "\t\t\t/type (enumerated)",
    "\t\t\t/name [ 6",
    "\t\t\t\t" + nmHex,
    "\t\t\t]",
    "\t\t\t/value " + nmVal,
    "\t\t}",
    "\t}",
    "}"
  ];
  return L.join("\n");
}

// 描边外扩量(可见边界比几何边界多出多少) —— 判"内描边到底有没有真的写进去"
//   居中：外扩 ≈ 描边宽; 内描边：外扩 ≈ 0。读不到就返回 null(不硬判)
function pfStrokeGrown(it) {
  try {
    var g = it.geometricBounds, v = it.visibleBounds;
    if (!g || !v) return null;
    if (g.length < 4 || v.length < 4) return null;
    var d = Math.max(g[0] - v[0], g[1] - v[1], v[2] - g[2], v[3] - g[3]);
    return (isFinite(d) ? d : null);
  } catch (e) { return null; }
}

// 执行后把描边宽 / 叠印写回 —— 复合路径自身写不进(v12.13 的老坑), 要落到子路径。
// v12.81(内描边加出来的粗细是 0.353mm, 与卡上填的不一致) 的两处根因一起修:
//   ① 写不进去的属性在 ExtendScript 里**不抛异常**, 只在包装对象上留个影子属性 ——
//      v12.49 那版 `t.strokeWidth = wPt` 对复合路径"成功"返回 true, 子路径却还是 Action 写的 1pt,
//      于是内描边看着写成、粗细却是 0.353mm;
//   ② 现在改成：先解析可写目标(路径自身 / 复合路径的子路径), 逐个写, 逐个**回读**核验 ——
//      回读值不等于 wPt 的算没写成(调用方计 bad, 不再默默留一条 1pt 的线)。
function pfStrokeWritable(t) {
  var selfOk = false;
  try { selfOk = (typeof t.stroked !== "undefined"); } catch (e0) { selfOk = false; }
  if (selfOk) return [t];
  var subs = null; try { subs = t.pathItems; } catch (e1) { subs = null; }
  var n = 0; try { n = subs ? subs.length : 0; } catch (e2) { n = 0; }
  var list = [], i;
  for (i = 0; i < n; i++) list.push(subs[i]);
  return list;
}
function pfTrapRewriteStroke(t, wPt) {
  var tg = pfStrokeWritable(t), n = tg.length, i, ok = 0;
  for (i = 0; i < n; i++) {
    var u = tg[i], wrote = false;
    try { u.strokeWidth = wPt; wrote = true; } catch (e3) { wrote = false; }
    if (wrote) { try { u.strokeOverprint = true; } catch (e4) {} }
    var got = -1; try { got = u.strokeWidth; } catch (e5) { got = -1; }
    if (wrote && got > 0 && Math.abs(got - wPt) <= 0.01) ok++;
  }
  return ok > 0;
}

// 批量设对齐：一次 Action 处理整批(逐个选中 → doScript → 还原原选择 → 逐个核验)
//   list: 顶层图元数组(复合路径要给复合路径本身, 不能给子路径 —— 子路径选不中)
//   返回 { tried, ok, bad, unv, why }
function pfTrapAlignBatch(list, wPt, which) {
  var out = { tried: 0, ok: 0, bad: 0, unv: 0, why: "" };
  if (!list || list.length === 0) return out;
  var doc = null; try { doc = app.activeDocument; } catch (eD) { doc = null; }
  if (!doc) { out.bad = list.length; out.why = "no-doc"; return out; }
  var prev = null; try { prev = doc.selection; } catch (eP) { prev = null; }
  var picked = [], vb0 = [], i;
  try { doc.selection = null; } catch (eC) {}
  for (i = 0; i < list.length; i++) {
    var it = list[i], selOk = false;
    try { it.selected = true; selOk = true; } catch (eS) { selOk = false; }
    if (!selOk) continue;                       // 锁层/隐藏选不上 —— 自己会报上去
    picked.push(it);
    vb0.push(pfStrokeGrown(it));                // 基线：此刻还是居中态
  }
  out.tried = picked.length;
  out.bad += (list.length - picked.length);     // 选不上的(锁层/隐藏)也算没做成
  if (picked.length === 0) {
    out.bad = list.length; out.why = "noselect";
    try { doc.selection = prev; } catch (eB) {}
    return out;
  }
  var ran = false, f = null;
  try {
    f = new File(Folder.temp + "/pfTrapAlign.aia");
    f.encoding = "UTF-8";
    if (f.open("w")) { f.write(pfAlignAiaText(which, wPt)); f.close(); app.loadAction(f); ran = true; }
  } catch (eL) { ran = false; }
  if (ran) {
    try { app.doScript("SetStroke", "test", false); } catch (eR) { ran = false; }
  }
  try { app.unloadAction("test", ""); } catch (eU) {}
  try { if (f) f.remove(); } catch (eF) {}
  if (!ran) {
    out.bad = list.length; out.why = "action";
    try { doc.selection = prev; } catch (eB2) {}
    return out;
  }
  // Action 顺带改了宽度 / 叠印 —— 按本次的值重写回去(颜色它不碰)
  var tol = Math.max(0.06, wPt * 0.2);
  for (i = 0; i < picked.length; i++) {
    var t = picked[i], wrote = false;
    wrote = pfTrapRewriteStroke(t, wPt);          // 复合路径会落到子路径
    // 核验：当前外扩量 —— 内描边应 ≈ 0, 居中应 ≈ 宽
    var d = pfStrokeGrown(t);
    if (!wrote) { out.bad++; continue; }
    if (d === null) { out.unv++; continue; }        // 读不到边界 ⇒ 不硬判, 单独计数
    if (which === "inside") {
      if (d <= tol) out.ok++; else out.bad++;
    } else {
      if (Math.abs(d - wPt) <= wPt * 0.6) out.ok++; else out.bad++;
    }
  }
  try { doc.selection = prev; } catch (eB3) {}
  return out;
}
// v11.95: **只要有描边就一律不动** —— 不看颜色、不看宽度、不看叠印。
// v12.48: 多一个 align 参数("center" 缺省 / "inside") —— 只决定**新建**这条描边的
//   对齐方式：inside 时整条墨带压在本对象内侧, 外侧一点不外扩(顺带：那一处的陷印也就不存在了,
//   墨没越界)。**已加过描边的对象仍然一个属性都不碰** —— 换设置不会去改旧的(2026-12-03 定)。
function pfTrapStrokeApply(pi, wPt, fc, k, align) {
  var out = { r: "nofill", k: "" };
  if (!pi || !fc) return out;
  if (k !== "spot" && k !== "cmyk") {
    out.k = "";
    if (k === "white") { out.r = "white"; } else if (k === "other") { out.r = "other"; }
    return out;
  }
  // v12.18: 兜底 —— 单黑(K100)一条描边都不加。正常入口(pfSpotTrap)已提前拦截, 这里再挡一次,
  //   免得将来新增调用点时漏掉、又把条码/黑字糊粗。r="k100" 调用方不做任何计数即静默。
  if (k === "cmyk" && pfIsK100Raw(fc)) { out.r = "k100"; out.k = "cmyk"; return out; }
  out.k = k;
  // v12.49: 对齐**不能**在这里写 —— ExtendScript 没有 strokeAlignment 属性(v12.48 那句一直抛异常
  //   被吞, 看上去"切了内描边"其实还是居中)。这里只记意图, 真正落对齐由 pfSpotTrap 收尾时
  //   统一跑一次 Action(pfTrapAlignBatch); 写失败会如实计进 failed, 不再"写完就报成功"。
  out.align = (align === "inside") ? "inside" : "center";
  var stt = pfStrokeState(pi, fc);
  if (stt >= 1) { out.r = "kept"; return out; }   // 已有描边 ⇒ 原样保留, 一个属性都不碰
  // stt === 0: 本来没有描边 ⇒ 新建同色描边 + 叠印
  //   v12.13: 复合路径(转曲文字/角标环)的 stroked/strokeWidth/strokeColor 在 AI 28.0.0 上
  //     **写不进自身**(属性根本不存在), 必须落到子路径上。原来那版是"没抛异常就当成功",
  //     对复合路径会把一次彻底失败报成 acted。现在改成先定目标、逐个写、逐个核验:
  //     目标 = 自身(可写时) 或 全部子路径(自身不可写时)。
  var tg = [pi];
  var selfOk = false;
  try { selfOk = (typeof pi.stroked !== "undefined"); } catch (e0) { selfOk = false; }
  if (!selfOk) {
    var subs = null; try { subs = pi.pathItems; } catch (e1) { subs = null; }
    var sn = 0; try { sn = subs ? subs.length : 0; } catch (e2) { sn = 0; }
    if (sn > 0) { tg = []; for (var si = 0; si < sn; si++) tg.push(subs[si]); }
  }
  var anyOk = false, bad = 0, ti, tn = tg.length;
  for (ti = 0; ti < tn; ti++) {
    var t = tg[ti], threw = false;
    try {
      t.stroked = true;
      t.strokeWidth = wPt;
      pfTrapSetStrokeColor(t, fc, k);
      t.strokeOverprint = true;
    } catch (e5) { threw = true; }
    if (threw) { bad++; continue; }
    // 核验：1=写成同族描边 / -1=该类型读不回来(只能信写入) / 其余(0, 2)=没写进去
    var v = -1;
    try { v = pfStrokeStateOf(t, fc); } catch (e6) { v = -1; }
    if (v === 1 || v === -1) anyOk = true; else bad++;
  }
  out.r = (bad === 0 && anyOk) ? "acted" : "failed";
  return out;
}

// 执行：给专色填充图元加同色描边 + 描边叠印
//   strokeMM: **描边宽度**(mm), 缺省 0.2。面板上填 0.2 就是 0.2, 没有隐含的 2 倍换算。
//   align(v12.48): "center" 缺省(居中, 外扩宽的一半) / "inside"(内描边, 外侧不外扩)。
//     ⚠ 只对新建的描边生效; 已有描边的对象照旧一个属性都不碰。
//   半自动 —— 必须有选中对象才处理(只处理选中项及其组内子项)。
function pfSpotTrap(strokeMM, align) {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var doc = app.activeDocument;
    var swMM = parseFloat(strokeMM);
    if (!(swMM > 0)) swMM = 0.2;   // 缺省 0.2mm(≈0.1mm 扩边)
    if (swMM > 10) swMM = 10;      // 上限保护
    var wPt = swMM * MMPT;
    var al = (align === "inside") ? "inside" : "center";   // v12.48

    var actedSpot = 0, actedCmyk = 0, already = 0, locked = 0, failed = 0;
    // v12.49: 需要设内描边的顶层对象 —— 加完描边后统一跑一次 Action(见 pfTrapAlignBatch)
    var alignQ = [];
    var whiteSkip = 0, otherSkip = 0, cmykFar = 0, textSkipped = 0, spotIdle = 0, strokeKept = 0;

    // 参照池：**全文档**专色 + 四色 —— 判定相邻要看真实邻居, 不能只看选中范围。
    //   白色对象不在池里：专色压白/贴白按规则不陷印, 白色也不能把邻居"拉进"处理名单。
    var col = pfTrapCollect(doc);
    var spots = [], cmyks = [], ci, cn = col.items.length;
    for (ci = 0; ci < cn; ci++) {
      if (col.items[ci].kind === "spot") spots.push(col.items[ci]);
      else if (col.items[ci].kind === "cmyk") cmyks.push(col.items[ci]);
    }
    var peers = [], cj;
    for (cj = 0; cj < spots.length; cj++) peers.push(spots[cj]);
    for (cj = 0; cj < cmyks.length; cj++) peers.push(cmyks[cj]);
    var peerIndex = pfNearIndexBuild(peers), spotIndex = pfNearIndexBuild(spots);   // v12.59
    // 需要陷印的专色(与四色或另一个专色相邻) —— 用来判断"是否真的无事可做"
    var needSpot = 0, ck;
    for (ck = 0; ck < spots.length; ck++) if (pfNearPeer(spots[ck], peers, PF_TRAP_TOL, spots[ck].it, col.items, peerIndex)) needSpot++;

    // 半自动 —— 必须有选中。无选中且文档里有"需陷印的专色" ⇒ 报错而不是改全篇。
    var roots = [], useSel = false, fromPending = false, pendingEmpty = false;
    // v13.35: 一键模式交来空名单(相邻专色全有别色描边/全锁定时)也算一键流程，不退回用户旧选区、不报错
    if (PF_TRAP_PENDING !== null && typeof PF_TRAP_PENDING.length === "number" && PF_TRAP_DOC === doc) {
      if (PF_TRAP_PENDING.length > 0) { roots = PF_TRAP_PENDING; useSel = true; fromPending = true; }
      else pendingEmpty = true;
    }
    // 一次性：不管走哪个分支都立刻清掉 —— 绝不让这一份名单漏到下一轮(可能已换文档)
    PF_TRAP_PENDING = null; PF_TRAP_DOC = null;
    if (!fromPending && !pendingEmpty) {
      try {
        if (doc.selection && doc.selection.length > 0) { useSel = true; roots = doc.selection; }
      } catch (eSel) { useSel = false; }
    }
    if (!useSel && pendingEmpty) {
      res.ok = true;
      res.acted = 0; res.already = 0; res.locked = 0; res.failed = 0;
      res.width = pfRound(swMM); res.align = al;
      res.message = "本次没有可加描边叠印的对象(相关对象已有其他颜色描边，或被锁定/隐藏，已按规则跳过)。";
      return pfReturn(res);
    }
    if (!useSel) {
      if (needSpot === 0) {
        res.ok = true;
        res.acted = 0; res.already = 0; res.locked = 0; res.failed = 0;
        res.width = pfRound(swMM); res.align = al;   // v12.48
        res.message = (spots.length > 0)
          ? "未发现需要陷印的专色(" + spots.length + " 个专色都只与白色/空白相邻)。"
        : "未发现专色填充对象。";
        return pfReturn(res);
      }
      res.error = "请先选中要处理的对象 —— 或直接点「一键加描边叠印」按钮(先自动全选专色 + 相邻四色, 再处理)。";
      return pfReturn(res);
    }

    function applyPath(pi) {
      // v12.13: 同 pfTrapCollect —— 复合路径(转曲文字/角标环)要靠 pfNodeFill 才读得出填色
      var fo = pfNodeFill(pi);
      if (!fo.on) return;
      var fc = fo.c;
      var k = pfFillKind(fc);
      if (k === "white") { whiteSkip++; return; }          // C0M0Y0K0: 不加、也不当相邻源
      if (k === "other") { otherSkip++; return; }          // 渐变/图案/RGB/灰度
      // 两侧都要过相邻判定(含被覆盖/重叠的情形 —— bbox 相交 ⇒ 间隙 0 ⇒ 判相邻)
      var b = null; try { b = pi.geometricBounds; } catch (e6) { b = null; }
      if (!b || b.length < 4) { otherSkip++; return; }
      // v11.95: 遮挡判定需要 z 序, 而这里只有裸 pageItem ⇒ 回收集池认领同一条 entry;
      //   认不到就退回手搓 box(没 z, pfObstructed 自动跳过), 保持旧行为不会误伤。
      var box = pfEntryOf(col.items, pi) || { l: b[0], t: b[1], r: b[2], b: b[3] };
      if (k === "spot") {
        // 专色：与四色或另一个专色相邻才加; 只贴白/空白 ⇒ 跳过
        if (!pfNearPeer(box, peers, PF_TRAP_TOL, pi, col.items, peerIndex)) { spotIdle++; return; }
      } else {
        // v12.18: 单黑(K100)一律不加描边叠印 —— 口径同 pfSpotScan / pfSpotSelectAll。
        //   故意**不**计进 cmykFar: 它本来就不该处理, 报成「不贴专色的四色 N 个未处理」
        //   会让人以为漏了一批, 所以静默跳过。
        if (pfIsK100Raw(fc)) return;
        // 四色：只认专色做相邻源; 贴四色/白色 ⇒ 跳过
        if (!pfNearPeer(box, spots, PF_TRAP_TOL, pi, col.items, spotIndex)) { cmykFar++; return; }
      }
      // 锁定/隐藏一律不动(需用户先解锁, 与叠印卡同一原则)
      var bi = null; try { bi = pfBlockInfo(pi); } catch (e3) { bi = null; }
      if (bi) { locked++; return; }
      // v11.102: 具体"怎么写这条描边"交给共用实现 —— 与「选中加描边」那颗按钮同一套,
      //   免得两条入口的取色 / 幂等 / 保护规则各写一遍然后走散。
      var rr = pfTrapStrokeApply(pi, wPt, fc, k, al);
      if (rr.r === "kept") strokeKept++;
      else if (rr.r === "acted") {
        if (k === "spot") actedSpot++; else actedCmyk++;
        // v12.49: 内描边排进队列 —— 复合路径要给路径本身(子路径选不中)
        if (al === "inside") alignQ.push(pi);
      }
      else if (rr.r === "already") already++;
      else if (rr.r === "failed") failed++;
    }
    function onNode(node, kind) {
      if (kind === "text") { textSkipped++; return; }
      applyPath(node);
    }

    var rn = roots.length;
    for (var s = 0; s < rn; s++) pfSpotWalk(roots[s], onNode);

    // v12.49: 内描边收尾 —— 加完描边再跑一次 AI 原生 Action 把对齐改成 Inside, 然后核验。
    //   没成功的一律计进 failed, 不再"写完就报成功"(v12.48 就栽在这)。
    var ar = { tried: 0, ok: 0, bad: 0, unv: 0, why: "" };
    if (al === "inside" && alignQ.length > 0) {
      ar = pfTrapAlignBatch(alignQ, wPt, "inside");
      failed += ar.bad;
    }

    res.ok = true;
    res.acted = actedSpot + actedCmyk; res.spot = actedSpot; res.cmyk = actedCmyk;
    res.already = already; res.locked = locked; res.failed = failed;
    res.white = whiteSkip; res.cmykFar = cmykFar; res.other = otherSkip;
    res.spotIdle = spotIdle; res.strokeKept = strokeKept;
    res.textSkipped = textSkipped; res.useSel = useSel; res.width = pfRound(swMM); res.align = al;   // v12.48
    res.alignOk = ar.ok; res.alignBad = ar.bad; res.alignUnv = ar.unv;                              // v12.49
    res.pending = roots.length; res.fromPending = fromPending;
    var head = (res.acted > 0)
      ? "已加描边叠印：专色 " + actedSpot + " 个" +
        (actedCmyk > 0 ? "、相邻四色 " + actedCmyk + " 个" : "") +
        "(描边宽 " + pfRound(swMM) + "mm" + (al === "inside" ? "，内描边" : "") + ")"
    : "未新增描边";
    res.message = head +
      (ar.ok > 0 ? "，内描边已生效 " + ar.ok + " 个" : "") +
      (ar.bad > 0 ? "，内描边没写成 " + ar.bad + " 个(仍是居中描边)" : "") +
      (ar.unv > 0 ? "，内描边未能核验 " + ar.unv + " 个" : "") +
      (already > 0 ? "，已是目标状态 " + already + " 个" : "") +
      (strokeKept > 0 ? "，已有描边 " + strokeKept + " 个(粗细/颜色/叠印一律不改动)" : "") +
      (spotIdle > 0 ? "，只贴白/空白的专色 " + spotIdle + " 个未处理" : "") +
      (whiteSkip > 0 ? "，白色对象 " + whiteSkip + " 个未处理" : "") +
      (cmykFar > 0 ? "，不贴专色的四色 " + cmykFar + " 个未处理" : "") +
      (otherSkip > 0 ? "，渐变/图案/无填充等 " + otherSkip + " 个未处理" : "") +
      (locked > 0 ? "，" + locked + " 个锁定/隐藏未动" : "") +
      (textSkipped > 0 ? "，文字 " + textSkipped + " 处跳过" : "") +
      (failed > 0 && !(ar.bad > 0) ? "，失败 " + failed + " 个" : "") + "。";
  } catch (err) {
    res.ok = false;
    res.error = "专色描边处理失败：" + String(err);
  }
  return pfReturn(res);
}

// ============================================================
// v12.80(2026-12-09): 卡⑨ 的第二颗键 —— 只对**当前选中**的路径补描边叠印。
//   与 pfSpotTrap 的分工：那颗自己算名单、先全选再处理; 这颗不选、也不判相邻 ——
//   选中谁就是谁(专门用来补规则跳过的那批, 比如只贴白但他知道要陷印的专色)。
//   口径：已有描边 ⇒ **只开 strokeOverprint**, 颜色 / 宽度 / 对齐一个字不改;
//         没有描边 ⇒ 按填充同色新建一条(宽度与对齐同 pfSpotTrap) + 描边叠印;
//         无填充 / 白色 / 渐变图案 / RGB 灰度 / 单黑 / 文字 / 锁定隐藏 一律跳过。
function pfOvpTargets(node) {
  var arr = [];
  // 复合路径自身读不到 strokeOverprint ⇒ 落到子路径(同 pfTrapStrokeApply 的目标解析)
  var selfOk = false;
  try { selfOk = (typeof node.strokeOverprint !== "undefined"); } catch (e0) { selfOk = false; }
  if (selfOk) { arr.push(node); return arr; }
  var subs = null; try { subs = node.pathItems; } catch (e1) { subs = null; }
  var n = 0; try { n = subs ? subs.length : 0; } catch (e2) { n = 0; }
  for (var i = 0; i < n; i++) arr.push(subs[i]);
  return arr;
}

// 只打开描边叠印, 别的属性一律不碰。返回 "set" / "already" / "fail"
function pfOvpSet(node) {
  var tg = pfOvpTargets(node);
  var tn = tg.length;
  if (tn === 0) return "fail";
  var done = 0, had = 0, bad = 0;
  for (var i = 0; i < tn; i++) {
    var t = tg[i], v = null;
    try { v = t.strokeOverprint; } catch (e0) { v = null; }
    if (v === true) { had++; continue; }
    var threw = false;
    try { t.strokeOverprint = true; } catch (e1) { threw = true; }
    if (threw) { bad++; continue; }
    var v2 = null; try { v2 = t.strokeOverprint; } catch (e2) { v2 = null; }
    if (v2 === true || v2 === null || v2 === undefined) done++; else bad++;
  }
  if (bad > 0) return "fail";
  if (done > 0) return "set";
  return "already";
}

function pfSpotTrapSel(strokeMM, align) {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var doc = app.activeDocument;
    var sel = null;
    try { sel = doc.selection; } catch (eSel) { sel = null; }
    var sn = 0; try { sn = sel ? sel.length : 0; } catch (eS2) { sn = 0; }
    if (sn === 0) { res.error = "请先选中要加描边叠印的路径。"; return pfReturn(res); }
    var swMM = parseFloat(strokeMM);
    if (!(swMM > 0)) swMM = 0.2;
    if (swMM > 10) swMM = 10;
    var wPt = swMM * MMPT;
    var al = (align === "inside") ? "inside" : "center";

    var addSpot = 0, addCmyk = 0, ovpSet = 0, ovpHad = 0, failed = 0;
    var noFill = 0, whiteSkip = 0, otherSkip = 0, locked = 0, textSkipped = 0;
    var alignQ = [];

    function applyOne(pi) {
      var fo = pfNodeFill(pi);
      var fc = fo.c || null;
      // 有描边(同族或别色) ⇒ 只补叠印：这是"选中加描边叠印"与 pfSpotTrap 最大的不同,
      //   面板上那颗自动键对已有描边一律不动, 手动键则必须把叠印打上(用户点它就是要这个)
      var st = pfStrokeState(pi, fc);
      if (st > 0) {
        var r0 = pfOvpSet(pi);
        if (r0 === "set") ovpSet++;
        else if (r0 === "already") ovpHad++;
        else failed++;
        return;
      }
      if (!fo.on || !fc) { noFill++; return; }
      var k = pfFillKind(fc);
      if (k === "white") { whiteSkip++; return; }
      if (k === "other") { otherSkip++; return; }
      if (k === "cmyk" && pfIsK100Raw(fc)) { otherSkip++; return; }  // 口径同 pkSpotTrap: 单黑不加
      var rr = pfTrapStrokeApply(pi, wPt, fc, k, al);
      if (rr.r === "acted") {
        if (k === "spot") addSpot++; else addCmyk++;
        if (al === "inside") alignQ.push(pi);
      } else if (rr.r === "kept") { ovpHad++; }
      else if (rr.r === "white") { whiteSkip++; }
      else if (rr.r === "other") { otherSkip++; }
      else failed++;
    }
    function onNode(node, kind) {
      if (kind === "text") { textSkipped++; return; }
      var bi = null; try { bi = pfBlockInfo(node); } catch (eB) { bi = null; }
      if (bi) { locked++; return; }
      applyOne(node);
    }
    for (var si = 0; si < sn; si++) pfSpotWalk(sel[si], onNode);

    // 内描边收尾(同 pfSpotTrap): AI 没有 strokeAlignment 属性, 统一跑一次原生 Action 再核验
    var ar = { tried: 0, ok: 0, bad: 0, unv: 0, why: "" };
    if (al === "inside" && alignQ.length > 0) {
      ar = pfTrapAlignBatch(alignQ, wPt, "inside");
      failed += ar.bad;
    }

    res.ok = true;
    res.sel = sn;
    res.added = addSpot + addCmyk; res.spot = addSpot; res.cmyk = addCmyk;
    res.ovp = ovpSet; res.already = ovpHad; res.failed = failed;
    res.white = whiteSkip; res.other = otherSkip; res.noFill = noFill;
    res.locked = locked; res.textSkipped = textSkipped;
    res.width = pfRound(swMM); res.align = al; res.alignOk = ar.ok; res.alignBad = ar.bad;
    var parts = [];
    if (res.added > 0) parts.push("新加描边 " + res.added + " 个" +
      (addSpot > 0 ? "(专色 " + addSpot + (addCmyk > 0 ? "、四色 " + addCmyk : "") + ")"
                   : "(四色 " + addCmyk + ")"));
    if (ovpSet > 0) parts.push("补上叠印 " + ovpSet + " 个");
    if (ovpHad > 0) parts.push("本来就有叠印 " + ovpHad + " 个");
    if (noFill > 0) parts.push("无填充 " + noFill + " 个");
    if (whiteSkip > 0) parts.push("白色 " + whiteSkip + " 个");
    if (otherSkip > 0) parts.push("渐变/图案/灰/RGB/K100 " + otherSkip + " 个");
    if (locked > 0) parts.push("锁定隐藏 " + locked + " 个");
    if (textSkipped > 0) parts.push("文字 " + textSkipped + " 处");
    if (failed > 0) parts.push("失败 " + failed + " 个");
    res.message = "选中 " + sn + " 个：" + (parts.length ? parts.join("，") : "没有可处理的对象") +
      "。(描边宽 " + pfRound(swMM) + "mm" + (al === "inside" ? "，内描边" : "") + ")";
  } catch (err) {
    res.ok = false;
    res.error = "选中加描边叠印失败：" + String(err);
  }
  return pfReturn(res);
}

// ============================================================
// v10.15: 删除全部隐藏对象(zhiban v10.14~15 同源移植) —— 只删对象, 隐藏图层本身保留。
//   范围：**可见图层内**的隐藏组/Ctrl+3 隐藏对象; 隐藏图层(含子图层)整支跳过,
//   层内对象一律不删 —— "删干净"到可见图层为止, 隐藏图层交由人工处理(要求)。
// ============================================================
// v11.16: 卡⑨ 由「空文本」扩成「清理」—— 对照 Illustrator 自带
//   「对象 > 路径 > 清理」的三个勾选项：游离点 / 未上色对象 / 空文本路径。
//   口径(扫描 pfCleanupScan 与删除 pfCleanup 共用同一套 pfJunkEach, 避免"报 N 删 M"):
//     ① 游离点  = 只有一个锚点的 PathItem(pathPoints.length === 1)。guides 一律不算、不碰。
function pfIsBlankText(s) {
  if (s === null || s === undefined) return true;
  var t = "";
  try { t = String(s); } catch (e) { return false; }
  return t.replace(/[\s\u00A0\u3000\u200B\uFEFF]/g, "").length === 0;
}

// 遍历三类"可清理对象", 逐个回调 cb(kind, item)
//   kind ∈ "stray" | "unpainted" | "emptyText"
//   inv (v12.60, 可选): runPreflight 主遍历顺带采集的候选清单 { paths, cps, texts, ok }。
//     ok=true 时**不再自己走树**, 直接用这三张清单跑同一套判定; 不传 / ok=false 就走全树。
function pfJunkEach(doc, cb, inv) {
  var i, n;
  // ============================================================
  // v11.33(真机实测): 枚举从"文档级集合逐个索引"改成"一次树递归"。
  //   为什么改：doc.pathItems 按下标取值随下标线性变慢 —— 3374 条路径全量索引
  //   要 476ms, 而同一棵树走递归只要 7.9ms, 同机同稿差 47.5 倍。
  //   口径逐条核对过, 三类对象的判定结果与旧实现完全一致:
  //     · 含组内对象; 含隐藏图层 / 隐藏组内对象 —— 本函数**不判** visible/hidden
  //     · **不含**复合路径的组件：旧实现对每个组件读 3 个属性后 continue 丢弃,
  //       实测这类占 2819/3374, 正是那 476ms 的大头; 现在根本不进去
  //     · **不含**符号定义源内对象 —— 不下钻 SymbolItem, 与旧 doc.pathItems 口径一致
  //   ⚠ 两处深度上限 64 与项目其余递归同款, 防损坏文档无限嵌套。
  //   ⚠ 顺序仍是"路径 → 复合路径 → 文本", 与旧实现一致(pfCleanup 的倒序删除依赖它)。
  var paths = [], cps = [], texts = [];
  // v12.60: 外部给了清单就直接用(清单由主遍历按 typename 顺带收集, 含隐藏子树),
  //   这趟全树遍历整段省掉。清单不可信(ok=false)时一律退回自己走树。
  var useInv = !!(inv && inv.ok);
  if (useInv) { paths = inv.paths; cps = inv.cps; texts = inv.texts; }
  // v11.39: 含剪切路径子项的组名单 —— 遍历时一次性判定, 供 skipClip 线性查找。
  //   ⚠ 判定口径完全不变, 只是把"每次都算"换成"一次算好存起来"。
  var clipGroups = [];
  function junkWalkItems(items, depth) {
    if (depth > PF_MAX_DEPTH) return;
    // v11.39: length 外提 —— 与全文 20 余处约定一致(原先每轮跨桥重取一次)
    var lim = 0;
    try { lim = items.length; } catch (eLen) { return; }
    for (var k = 0; k < lim; k++) {
      var it = items[k], tn = "";
      try { tn = it.typename; } catch (eT) { continue; }
      if (tn === "PathItem") paths.push(it);
      else if (tn === "CompoundPathItem") cps.push(it);
      else if (tn === "TextFrame") texts.push(it);
      else if (tn === "GroupItem") {
        // 本组是否含剪切路径子项 —— 只在这里判一次(见 clipGroups 的说明)
        try {
          var gii = it.pageItems, gLim = gii ? gii.length : 0, gk;
          for (gk = 0; gk < gLim; gk++) {
            var gc = false;
            try { gc = (gii[gk].clipping === true); } catch (eGc) { gc = false; }
            if (gc) { clipGroups.push(it); break; }
          }
        } catch (eGi) {}
        try { junkWalkItems(it.pageItems, depth + 1); } catch (eG) {}
      }
    }
  }
  function junkWalkLayers(lyrs, depth) {
    if (depth > PF_MAX_DEPTH) return;
    var limL = 0;
    try { limL = lyrs.length; } catch (eLenL) { return; }
    for (var j = 0; j < limL; j++) {
      var ly = lyrs[j];
      // v11.90: 对照层不参与清理判定 —— 栅格图元本身既不是游离点也不是未上色对象,
      //   但仍然显式跳过：万一将来判定口径变化(比如把"无填充"扩展到栅格), 这里不会失控。
      if (pfIsAuxLayer(ly)) continue;
      try { junkWalkItems(ly.pageItems, 0); } catch (eL) {}
      try { var subs = ly.layers; if (subs && subs.length) junkWalkLayers(subs, depth + 1); } catch (eS) {}
    }
  }
  if (!useInv) { try { junkWalkLayers(doc.layers, 0); } catch (eL0) {} }

  // v11.17(安全): 路径文字(Type on a Path)的**基底路径**本身就是"无填充 + 无描边"的
  //   PathItem —— 按"未上色"口径会被判成垃圾, 可它一删, 上面的文字当场没。
  //   ⚠ 两条路一起收, 互为兜底(取不到 textPath 的版本靠 parent 判断):
  //     ① textFrame.textPath(仅 kind === PATHTEXT 有效)
  //     ② 父级是 TextFrame 的 PathItem
  var keepPath = [];
  // v11.19(审查): TextType 是引擎内建枚举, 正常都在; 但这里**不能裸用** ——
  //   一旦它不可用, 整个 pfJunkEach 会抛, 清理整卡直接失败。
  var PT19 = -1;
  try { PT19 = TextType.PATHTEXT; } catch (ekP) { PT19 = -1; }
  for (i = 0; i < texts.length; i++) {
    var tfK = texts[i], kk = -1;
    try { kk = tfK.kind; } catch (ek2) { kk = -1; }
    if (kk !== PT19) continue;
    var tp = null;
    try { tp = tfK.textPath; } catch (ek3) { tp = null; }
    if (tp) keepPath.push(tp);
  }
  function skipUnpaint(it) {
    var k = 0;
    for (k = 0; k < keepPath.length; k++) { if (keepPath[k] === it) return true; }
    var par = null;
    try { par = it.parent; } catch (ek4) { par = null; }
    var parTn = "";
    try { parTn = par ? par.typename : ""; } catch (ek5) { parTn = ""; }
    return parTn === "TextFrame";
  }
  // v11.20(真机反馈："我有些图片是在剪切蒙版里面, 你把我的剪切蒙版也清理了"):
  //   剪切蒙版的**蒙版路径**本身就是一条"无填充 + 无描边"的路径 —— 按未上色口径必删,
  //   一删蒙版就散了, 里面的图整个露出来。这里挡两道, 互为兜底:
  //     ① 对象自己就是剪切路径：pathItem / compoundPathItem 的 clipping === true;
  //     ② 对象在**剪切组**里：沿 parent 链往上找, 只要某一层组的成员中有 clippping 对象,
  //        整组都算蒙版内容 —— 里面的矢量图形一个都不能动(位图不在 pathItems 里, 本就不参与)。
  //   ⚠ 只影响"清理"这一张卡; 其他卡的统计口径不变(它们只是读, 不删)。
  function skipClip(it) {
    var clip = false;
    try { clip = (it.clipping === true); } catch (eC1) { clip = false; }
    if (clip) return true;
    // v11.39: 只查"预判过的剪切组"名单, 不再逐组扫子项(见 clipGroups 处说明)。
    //   名单通常只有个位数项, 线性查找的代价可忽略; 判定口径与旧实现逐条等价。
    var p = it, guard = 0;
    while (p && guard++ < PF_MAX_DEPTH) {
      var tn = "";
      try { tn = p.typename; } catch (eC2) { break; }
      if (tn === "Document" || tn === "Layer") break;
      if (tn === "GroupItem") {
        for (var k2 = 0; k2 < clipGroups.length; k2++) {
          if (clipGroups[k2] === p) return true;
        }
        // v12.60: 清单模式不跑那趟遍历 ⇒ clipGroups 是空的, 改用"就地判 + 记忆"。
        //   判据与 clipGroups 完全一致(组成员里有 clipping===true 的, 整组算蒙版内容);
        //   每个组只扫一次(命中/未命中都记), 候选对象再多也不会退化成逐组重扫。
        if (groupHasClip(p)) return true;
      }
      try { p = p.parent; } catch (eC5) { break; }
    }
    return false;
  }

  // v12.60: 剪切组就地判定 + 记忆(仅清单模式用得上; 与 clipGroups 判据逐条等价)
  var clipMemoYes = [], clipMemoNo = [];
  function groupHasClip(g) {
    var kk;
    for (kk = 0; kk < clipMemoYes.length; kk++) { if (clipMemoYes[kk] === g) return true; }
    for (kk = 0; kk < clipMemoNo.length; kk++) { if (clipMemoNo[kk] === g) return false; }
    var gi = null, lim = 0, hit = false;
    try { gi = g.pageItems; lim = gi.length; } catch (eGH) { clipMemoNo.push(g); return false; }
    for (var j = 0; j < lim; j++) {
      var c = false;
      try { c = (gi[j].clipping === true); } catch (eGC) { c = false; }
      if (c) { hit = true; break; }
    }
    if (hit) clipMemoYes.push(g); else clipMemoNo.push(g);
    return hit;
  }

  // ---- 路径类：游离点 + 未上色 ----
  if (paths.length) {
    n = paths.length;
    for (i = 0; i < n; i++) {
      // v12.6: 不再重读 typename —— paths 已由 junkWalkItems 按 tn==="PathItem" 筛好,
      //   这里那次读恒真, 纯粹是每条路径白付一次跨桥属性读(3374 条 = 3374 次)。
      var p = paths[i], np = -1, gd = false, fl = true, st = true;
      var parP = null;
      try { parP = p.parent; } catch (eP9) { parP = null; }
      var parPTn = "";
      try { parPTn = parP ? parP.typename : ""; } catch (eP9b) { parPTn = ""; }
      if (parPTn === "CompoundPathItem") continue;
      try { gd = (p.guides === true); } catch (e3) {}
      if (gd) continue;                       // 辅助线：不算游离点、也不碰
      try { np = p.pathPoints.length; } catch (e4) { np = -1; }
      if (np === 1) {
        if (!skipClip(p)) cb("stray", p);          // v11.20: 剪切组里的单点也不动
        continue;
      }
      try { fl = (p.filled !== false); st = (p.stroked !== false); } catch (e5) {}
      // v11.17: 路径文字基底跳过; v11.20: 剪切蒙版路径 / 蒙版内容跳过
      if (!fl && !st && !skipUnpaint(p) && !skipClip(p)) cb("unpainted", p);
    }
  }
  // ---- 复合路径：只判"未上色"(整体) ----
  if (cps.length) {
    n = cps.length;
    for (i = 0; i < n; i++) {
      var c2 = cps[i], gd2 = false, fl2 = true, st2 = true;
      try { gd2 = (c2.guides === true); } catch (e8) {}
      if (gd2) continue;
      try { fl2 = (c2.filled !== false); st2 = (c2.stroked !== false); } catch (e9) {}
      // v11.17: 同上; v11.20: 复合路径也可能是剪切路径(或位于剪切组内)
      if (!fl2 && !st2 && !skipUnpaint(c2) && !skipClip(c2)) cb("unpainted", c2);
    }
  }
  // ---- 空文本 ----
  if (texts.length) {
    n = texts.length;
    for (i = 0; i < n; i++) {
      var t = texts[i], blank = false;
      try { blank = pfIsBlankText(t.contents); } catch (eC) { continue; }
      if (blank) cb("emptyText", t);
    }
  }
}

// 只读统计：三类各多少个(其中隐藏/锁定各几个) + 空文本里"纯空格"的条数
//   inv (v12.60): 主遍历顺带采集的候选清单 —— 给了就省掉这趟全树(见 pfJunkEach 的说明)
function pfCleanupScan(doc, col, inv) {
  var out = {
    stray:     { count: 0, hidden: 0, locked: 0 },
    unpainted: { count: 0, hidden: 0, locked: 0 },
    emptyText: { count: 0, hidden: 0, locked: 0 },
    spaceOnly: 0
  };
  pfJunkEach(doc, function (kind, it) {
    if (col) { try { col.push(it); } catch (eCol) {} }
    var o = out[kind];
    if (!o) return;
    o.count++;
    var bi = null;
    try { bi = pfBlockInfo(it); } catch (e) {}
    if (bi && bi.hidden) o.hidden++;
    else if (bi && bi.locked) o.locked++;
    // "纯空格"单列：原本有字符但全是空白(对照组：完全空的点文本长度 0)
    if (kind === "emptyText") {
      var len = 0;
      try { len = String(it.contents || "").length; } catch (e2) {}
      if (len > 0) out.spaceOnly++;
    }
  }, inv);
  return out;
}

// 一键清理 —— 按前端三个勾选框传入的开关执行(1/0 或 true/false)
function pfCleanup(doStray, doUnpaint, doText) {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var doc = app.activeDocument;
    var want = {};
    if (pfCkOn(doStray)) want.stray = 1;
    if (pfCkOn(doUnpaint)) want.unpainted = 1;
    if (pfCkOn(doText)) want.emptyText = 1;
    if (!want.stray && !want.unpainted && !want.emptyText) {
      res.ok = true; res.deleted = 0; res.failed = 0; res.skipped = 0;
      res.message = "没有勾选任何清理项。";
      return pfReturn(res);
    }
    // v11.18: "清理整个文档的…包含隐藏和锁定的也删"。
    //   ② 锁定对象：remove() 会抛 ⇒ 先临时解锁(只解离它最近的那个锁定节点), 删成功就不管,
    //      删失败则**成对复原**锁定状态 —— 遵循"临时改用户状态必须同调用内复原"的铁律,
    //      不允许出现"没删掉还把人家解锁了"的残留副作用。
    var refs = [], locks = [], failed = 0, unlocked = 0;
    pfJunkEach(doc, function (kind, it) {
      if (!want[kind]) return;
      refs.push(it);
      var bi = null;
      try { bi = pfBlockInfo(it); } catch (e) {}
      // v11.56: 必须用 lockedNode, 不能再用混合阻挡节点 node。
      //   node 可能是最近的**隐藏**节点(如隐藏对象位于锁定图层内), 把它当锁节点解锁/回锁
      //   会锁上一个原本未锁的对象或组, 破坏用户状态。
      locks.push((bi && bi.lockedNode) ? bi.lockedNode : null);
    });
    // v11.19(审查 2 处修复):
    //   ① 锁节点 **不是对象本身** 时(= 祖先组/图层被临时解锁), 删成功后也必须把锁还回去。
    //      否则：删掉了组里一个游离点, 却把用户锁着的整个组解锁了 —— 同样的残留副作用,
    //      只不过方向反过来(旧版只处理"没删成"那一半)。
    //   ② remove() 抛异常不等于失败：若该对象已被**祖先**连带删除(引用失效, 读 typename 抛错),
    //      它其实已经达成目的 ⇒ 不该计进 failed, 否则回执会吓人地写"N 处删除失败"。
    function relock(node) { try { node.locked = true; } catch (eRL) {} }
    for (var r = refs.length - 1; r >= 0; r--) {
      var it = refs[r], lk = locks[r], didUnlock = false;
      if (lk) {
        try { if (pfClearBlock(lk, "locked")) didUnlock = true; } catch (eU) {}
        if (didUnlock) unlocked++;
      }
      try {
        it.remove();
        if (didUnlock && lk && lk !== it) relock(lk);   // ① 删成功也要把祖先的锁还回去
      } catch (eR) {
        var alive = true;
        try { var _tn19 = it.typename; } catch (eD) { alive = false; }
        if (!alive) {                                   // ② 已被祖先带走：不算失败
          if (didUnlock && lk && lk !== it) relock(lk);
          continue;
        }
        failed++;
        if (didUnlock && lk) relock(lk);                // 真失败：同样还原锁定
      }
    }
    res.ok = true;
    res.deleted = refs.length - failed;
    res.failed = failed;
    res.skipped = 0;
    res.unlocked = unlocked;
    res.message = (refs.length > 0 ? "已清理 " + (refs.length - failed) + " 个对象" : "未发现可清理的对象") +
      (unlocked > 0 ? "(其中 " + unlocked + " 个原为锁定，已临时解锁)" : "") +
      (failed > 0 ? "，" + failed + " 处删除失败(已还原其锁定状态)" : "") + "。";
  } catch (err) {
    res.ok = false;
    res.error = "清理失败：" + String(err);
  }
  return pfReturn(res);
}


function pfDeleteHidden() {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var doc = app.activeDocument;
    var refs = [];   // 待删除对象引用
    var failed = 0;

    // 收集范围：只收**可见图层内**的隐藏对象。
    // ⚠ v10.53(审查 A1): seenSym = 已下钻过的**符号定义源**容器(按对象去重)。
    //   根因：多个可见实例引用同一符号时 sdH.item 返回同一份定义源 —— 原实现每个实例
    //   各下钻一遍 ⇒ 定义源内的隐藏对象 O 被 refs.push(O) 多次。删除循环里第二次
    //   refs[r].remove() 抛异常 ⇒ failed++ ⇒ 报出"，N 处删除失败(可能被锁定，需先解锁再试)"。
    //   ⚠ 依赖 `===` 对"同一文档内同一符号定义源"的恒等性; 万一某版 AI 上不成立, 行为
    //     退化为去重之前的样子(不会更差) —— 已记入真机待验清单。
    //   ⚠ 副作用(有意为之): 卡②的隐藏计数是**按实例**累加的(检查端 visitItem 对多个实例
    //     重复扫描, 注释写明"与'实际输出内容'口径一致"), 而本动作删的是定义源对象本身 ——
    //     一次 remove 影响该符号的所有实例。故"卡②报 6 / 删完报 2"是两侧口径使然, 非漏删。
    var seenSym = [];
    function collectItems(items, depth) {
      // v10.53(审查 新-1): 补上限, 防异常/损坏文档里的符号自引用无限递归。
      //   ⚠ 取值必须是 64, **不能**照抄符号下钻那三处的 8 —— 本函数的 depth 同时计
      //     **普通组/复合路径的嵌套**, 而卡②的隐藏计数走 visitItem(上限 64, 且每个顶层
      //     对象都从 0 起算, 与这里 collectItems(ly.pageItems, 0) 完全对齐) ⇒ 取 8 会让
      //     "第 9 层组内的隐藏对象"被检查端计入、却收集不到, 反而造出新的对不上账。
      if (depth > PF_MAX_DEPTH) return;
      for (var i = 0; i < items.length; i++) {
        var it = items[i], tn = "";
        try { tn = it.typename; } catch (eT) { continue; }
        var hid = false;
        try { hid = (it.hidden === true); } catch (eH) {}
        if (hid) { refs.push(it); continue; }   // 隐藏组/隐藏对象：整体收,不下钻
        if (tn === "GroupItem") {
          try { collectItems(it.pageItems, depth + 1); } catch (eG) {}
        } else if (tn === "CompoundPathItem") {
          try { collectItems(it.pathItems, depth + 1); } catch (eC) {}   // 组件路径可能单个被隐藏
        } else if (tn === "SymbolItem") {
          // v10.46: 可见符号实例的定义源下钻 —— 检查端卡②的隐藏计数含
          //   "可见符号实例定义内的隐藏对象"(visitItem SymbolItem 分支), 删隐藏原先
          //   不收 ⇒ "卡②报 N 个 / 删完只报 M 个"且无提示。
          //   ⚠ 删的是**符号定义**内的对象, 影响该符号的所有实例 —— 确认框文案已说明
          //   (main.js onDelHidden); 实例自身隐藏时已在上面整体收掉(删实例不动定义)。
          try {
            var sdH = it.symbol;
            var srcH = null;
            if (sdH) { try { srcH = sdH.item; } catch (eSiH) {} if (!srcH) { try { srcH = sdH; } catch (eSdH2) {} } }
            if (srcH && srcH.pageItems) {
              var sDup = false;
              for (var ds = 0; ds < seenSym.length; ds++) { if (seenSym[ds] === srcH) { sDup = true; break; } }
              if (!sDup) { seenSym.push(srcH); collectItems(srcH.pageItems, depth + 1); }
            }
          } catch (eSymH) {}
        }
      }
    }

    // 隐藏图层一律跳过(不收集任何对象, 也不进其子图层) —— 交由人工处理。
    function walkLayers(lyrs, depth) {
      if (depth > PF_MAX_DEPTH) return;   // v10.39: 与主扫描 walkLayer 同款上限, 防异常层树
      for (var i = 0; i < lyrs.length; i++) {
        var ly = lyrs[i], vis = true;
        try { vis = (ly.visible !== false); } catch (eV) {}
        if (!vis) continue;   // 隐藏图层：整支跳过(层内对象不删)
        // v11.90: 对照层整支跳过 —— 与主扫描同口径。隐藏态本来就走上面那条 continue,
        //   这里兜的是"可见的对照层"这一支：栅格图元自身不 hidden, 本来也收不到, 但显式
        //   跳过可以保证将来判定口径变化时不会把对照图当成"隐藏对象"删掉。
        if (pfIsAuxLayer(ly)) continue;
        try { collectItems(ly.pageItems, 0); } catch (eCi) {}
        // v10.39: 原为 walkLayers(subs[j]) —— 传的是**单个 Layer**, 而 Layer.length
        //   是 undefined ⇒ `0 < undefined` 为假 ⇒ 循环体一次都不执行 ⇒ 子图层整支被跳过(笔误)。
        try { var subs = ly.layers; if (subs && subs.length) walkLayers(subs, depth + 1); } catch (eL2) {}
      }
    }
    walkLayers(doc.layers, 0);

    // 删除(倒序;引用互不为祖先/后代,顺序无影响)
    for (var r = refs.length - 1; r >= 0; r--) {
      try { refs[r].remove(); } catch (eR) { failed++; }
    }

    res.ok = true;
    res.deleted = refs.length - failed;
    res.failed = failed;
    res.message = (refs.length > 0 ? "已删除隐藏对象 " + (refs.length - failed) + " 个" : "未发现可删除的隐藏对象") +
      (failed > 0 ? "，" + failed + " 处删除失败(可能被锁定，需先解锁再试)" : "") +
      "。隐藏图层(含层内对象)已保留。";
  } catch (err) {
    res.ok = false;
    res.error = "删除隐藏对象失败：" + String(err);
  }
  return pfReturn(res);
}

// ============================================================
// v11.41: 定位 —— 选中某张卡的全部问题对象
// ------------------------------------------------------------
// 设计约束(改前先读这里):
//   ① **不用 PageItem.editable**: 它是 AI 24.0(CC2020) 才引入的属性, 而 manifest
//      声明的是 ILST [17.0,99.9]。旧版读不到 ⇒ 若拿 `editable !== true` 当门,
//      所有对象都会被判成不可选, 定位永远返回 0 个。这里自己聚合 hidden/locked/父链。
//   ② **不用 uuid / getPageItemFromUuid**(同为 24.0+), 改成点定位时现扫一遍:
//      零版本依赖, 且能选中该卡**全部**问题对象 —— 样本池只留 SAMPLE_CAP 条,
//      uuid 方案只能定位那几条, 卡上写"50 处"时另外 45 处没有入口。
//   ④ 判定**一律复用现有全局函数**(pfPpiOf / pfInkLightBoth / pfOvpFill / pfJunkEach),
//      不在这里另写阈值, 否则会出现"扫出 8 个、定位只找到 7 个"。

// 图片 ppi —— 原为 runPreflight 内的 ppiOf 局部函数, v11.41 提为全局供定位复用
//   (runPreflight 里保留一个同名 alias, 只有这一份实现)。
function pfPpiOf(item) {
  try {
    var m = item.matrix;
    var sx = Math.sqrt(m.mValueA * m.mValueA + m.mValueB * m.mValueB);
    var sy = Math.sqrt(m.mValueC * m.mValueC + m.mValueD * m.mValueD);
    if (sx < 0.0001 || sy < 0.0001) return -1;
    return Math.min(72 / sx, 72 / sy);
  } catch (e) { return -1; }
}

// 链接图文件的像素宽高 —— 读文件头, 支持 PSD/PSB/PNG/JPEG/TIFF（v11.50）
//   为什么需要：见 pfPpiReal 里的真机实测说明。PlacedItem 的 matrix 拿不到真实 ppi。
//   ⚠ 只读前 4KB, 不做全文件扫描; 结果按**路径**缓存(同一文件置入多份只读一次)。
//   v12.57(性能): 由数组线性扫描改成 **路径为键的哈希** — 拼版稿里同一张链接图出现几十次,
//     旧实现每次都要 O(n) 遍历(上限 800 条)。另加**轮内 stat 记忆**(PF_PX_ST): 同一路径
//     在一轮检查里只 stat 一次(新 File + length + modified 都是磁盘访问), 轮初重置。
var PF_PX_CACHE = {};
var PF_PX_N = 0;
var PF_PX_ST = {};
function pfU32be(s, i) {
  return s.charCodeAt(i) * 16777216 + s.charCodeAt(i + 1) * 65536 +
         s.charCodeAt(i + 2) * 256 + s.charCodeAt(i + 3);
}
function pfU16be(s, i) { return s.charCodeAt(i) * 256 + s.charCodeAt(i + 1); }
function pfU32le(s, i) {
  return s.charCodeAt(i + 3) * 16777216 + s.charCodeAt(i + 2) * 65536 +
         s.charCodeAt(i + 1) * 256 + s.charCodeAt(i);
}
function pfU16le(s, i) { return s.charCodeAt(i + 1) * 256 + s.charCodeAt(i); }

// v11.100(性能): 缓存改成**跨轮保活 + 文件指纹校验**, 不再每轮清空。
var PF_PX_CACHE_MAX = 800;
function pfPxStat(fp) {
  try {
    var f = new File(fp);
    if (f.exists !== true) return "miss";
    var l = 0, m = 0;
    try { l = f.length || 0; } catch (e1) {}
    try { m = f.modified ? f.modified.getTime() : 0; } catch (e2) {}
    return l + "|" + m;
  } catch (e0) { return ""; }
}
// v12.57: 轮内 stat 记忆 —— 只在本轮内复用, 轮初由 runPreflight 清空;
//   跨轮不记(外部把链接图换成高清版后, 下一轮要能重新发现), 与 v11.82 的口径一致。
function pfPxStatMem(fp) {
  var v = PF_PX_ST[fp];
  if (v !== undefined) return v;
  var st = pfPxStat(fp);
  PF_PX_ST[fp] = st;
  return st;
}
function pfPxStatReset() { PF_PX_ST = {}; }
function pfPxSize(path) {
  var fp = "";
  try { fp = String(path); } catch (e0) { return null; }
  if (fp === "") return null;
  var st = pfPxStatMem(fp), hit = PF_PX_CACHE[fp];
  if (hit && hit.st === st) return hit.sz;
  var sz = pfPxSizeRaw(fp);
  // 条目数到顶就整体清空 —— 缓存只是加速, 清掉不丢正确性(旧实现是 shift 掉最早一条)
  if (!hit && PF_PX_N + 1 > PF_PX_CACHE_MAX) { PF_PX_CACHE = {}; PF_PX_N = 0; }
  if (!hit) PF_PX_N++;
  PF_PX_CACHE[fp] = { st: st, sz: sz };
  return sz;
}

// v12.6: JPEG 的 SOF 补读 —— 4KB 内没扫到就按段头跳。
function pfJpegSizeSeek(fp) {
  var f = null;
  try { f = new File(fp); } catch (e0) { return null; }
  try { f.encoding = "BINARY"; } catch (e1) {}
  var opened = false;
  try { opened = f.open("r"); } catch (e2) { opened = false; }
  if (!opened) return null;
  var out = null, pos = 2, guard = 0;
  try {
    while (guard++ < 1024) {          // 段数上限：防损坏文件里的死循环(JPEG 通常 <100 段)
      try { f.seek(pos, 0); } catch (e3) { out = null; break; }
      var bh = null;
      try { bh = f.read(4); } catch (e4) { bh = null; }
      if (!bh || bh.length < 4) { out = null; break; }
      if (bh.charCodeAt(0) !== 0xFF) { pos++; continue; }   // 填充字节：逐字节找标记
      var mk = bh.charCodeAt(1);
      if (mk >= 0xC0 && mk <= 0xC3) {                       // SOF0/1/2
        try { f.seek(pos + 5, 0); } catch (e5) { out = null; break; }
        var so = null;
        try { so = f.read(4); } catch (e6) { so = null; }   // 高(2) + 宽(2)
        if (!so || so.length < 4) { out = null; break; }
        out = { w: pfU16be(so, 2), h: pfU16be(so, 0) };
        break;
      }
      // 无长度字段的标记：SOI(D8) / EOI(D9) / RSTn(D0~D7) / TEM(01) —— 只前进 2 字节
      if (mk === 0xD8 || mk === 0xD9 || mk === 0x01 || (mk >= 0xD0 && mk <= 0xD7)) { pos += 2; continue; }
      if (mk === 0xDA) { out = null; break; }               // SOS 之后是压缩数据, SOF 不会再来
      var segLen = pfU16be(bh, 2);
      if (segLen < 2) { out = null; break; }
      pos += 2 + segLen;
    }
  } catch (e7) { out = null; }
  try { f.close(); } catch (e8) {}
  return out;
}

function pfPxSizeRaw(fp) {
  var f = null, head = null;
  try { f = new File(fp); } catch (e1) { return null; }
  var ex = false;
  try { ex = (f.exists === true); } catch (e2) { return null; }
  if (!ex) return null;
  try { f.encoding = "BINARY"; } catch (e3) {}
  var opened = false;
  try { opened = f.open("r"); } catch (e4) { opened = false; }
  if (!opened) return null;
  try { head = f.read(4096); } catch (e5) { head = null; }
  try { f.close(); } catch (e6) {}
  if (!head || head.length < 26) return null;

  // PSD / PSB: "8BPS" —— 高在 offset 14, 宽在 18(各 4 字节大端)
  if (head.substr(0, 4) === "8BPS") {
    return { w: pfU32be(head, 18), h: pfU32be(head, 14) };
  }
  // PNG: 89 50 4E 47 —— 宽 16, 高 20
  if (head.charCodeAt(0) === 0x89 && head.substr(1, 3) === "PNG") {
    return { w: pfU32be(head, 16), h: pfU32be(head, 20) };
  }
  // JPEG: FF D8 开头, 扫 SOF0/1/2 —— SOF 段内：高@+5, 宽@+7
  if (head.charCodeAt(0) === 0xFF && head.charCodeAt(1) === 0xD8) {
    var ji = 2;
    while (ji + 9 < head.length) {
      if (head.charCodeAt(ji) !== 0xFF) { ji++; continue; }
      var mk = head.charCodeAt(ji + 1);
      if (mk >= 0xC0 && mk <= 0xC3) {
        return { w: pfU16be(head, ji + 7), h: pfU16be(head, ji + 5) };
      }
      // v12.11: 与 pfJpegSizeSeek 的标记处理对齐 —— 下面这几类标记**没有长度字段**:
      //   SOI(D8) / EOI(D9) / TEM(01) / RSTn(D0~D7)。原实现一律按"有长度"跳,
      //   撞上它们会把紧随其后的两个字节当段长 ⇒ 段边界跳错 ⇒ 错过 SOF ⇒ 白付一次 seek。
      //   ⚠ 只补这一条, 不采纳"遇 SOS(DA) 直接 return null": 那会把"因跳错而错过"
      //     误判成"文件里没有 SOF", 退回 matrix ⇒ 300dpi 图报 72ppi(假低清, v12.6 刚修过)。
      if (mk === 0xD8 || mk === 0xD9 || mk === 0x01 || (mk >= 0xD0 && mk <= 0xD7)) {
        ji += 2; continue;
      }
      var len = pfU16be(head, ji + 2);
      if (len < 2) break;
      ji += 2 + len;
    }
    // v12.6: 4KB 内没找到 SOF ⇒ 按段 seek 补读(见 pfJpegSizeSeek)。
    //   印前 JPEG 常带 APP2(CMYK ICC) / APP13(XMP), 单段几十 KB, SOF0 落在 4KB 之后。
    //   旧实现直接返回 null ⇒ pfPpiReal 退回 matrix ⇒ 300dpi 图报 72ppi ⇒ 假低清误报。
    return pfJpegSizeSeek(fp);
  }
  // TIFF: II*\0(小端) / MM\0*(大端), IFD 里 tag 256=宽, 257=高
  var isII = (head.charCodeAt(0) === 0x49 && head.charCodeAt(1) === 0x49);
  var isMM = (head.charCodeAt(0) === 0x4D && head.charCodeAt(1) === 0x4D);
  if (isII || isMM) {
    var ifd = isII ? pfU32le(head, 4) : pfU32be(head, 4);
    if (ifd <= 0 || ifd + 2 > head.length) return null;
    var n = isII ? pfU16le(head, ifd) : pfU16be(head, ifd);
    if (n > 200) return null;
    var ww = -1, hh = -1;
    for (var ti = 0; ti < n; ti++) {
      var eo = ifd + 2 + ti * 12;
      if (eo + 12 > head.length) break;
      var tag = isII ? pfU16le(head, eo) : pfU16be(head, eo);
      if (tag !== 256 && tag !== 257) continue;
      var typ = isII ? pfU16le(head, eo + 2) : pfU16be(head, eo + 2);
      var val = (typ === 3)
        ? (isII ? pfU16le(head, eo + 8) : pfU16be(head, eo + 8))
      : (isII ? pfU32le(head, eo + 8) : pfU32be(head, eo + 8));
      if (tag === 256) ww = val; else hh = val;
    }
    if (ww > 0 && hh > 0) return { w: ww, h: hh };
    return null;
  }
  return null;
}

// 图片有效 ppi —— 检查端(resoCheck)与定位端(卡⑤)都调这个（v11.50 起）
//   ⚠ 为什么链接图不能只靠 matrix(真机实测 2026-10-28):
//     同一张 3071px 的 PSD 放在 737pt 宽的位置, PlacedItem.matrix 是**单位阵**(1,0,0,-1)
//     ⇒ 72/1 = 72ppi; 而真实值 = 3071 × 72 / 737 = **300.00ppi**。同一张图缩到 379.9pt 时
//     matrix 给 139.67ppi, 真实值 581.97ppi —— 偏差恒定在"原生 dpi / 72"这一档。
//     原因：PlacedItem 的 matrix 表示"相对**原生放置尺寸**的缩放", 链接文件的 dpi 已被
//     AI 吃进原生尺寸里, matrix 里再没有它。
//   ⚠ 旋转：width/height 是包围盒, 转过角度的对象会让两条边算出的 ppi 明显不一致 ——
//     差值超 15% 就判定"疑似旋转/剪裁"，退回 matrix 算法, 宁可不改也不制造新误报。
function pfPpiReal(item) {
  var tn = "";
  try { tn = item.typename; } catch (e0) { return pfPpiOf(item); }
  if (tn !== "PlacedItem") return pfPpiOf(item);
  var sz = null;
  try { sz = pfPxSize(item.file.fsName); } catch (e1) { sz = null; }
  if (!sz || !(sz.w > 0) || !(sz.h > 0)) return pfPpiOf(item);
  var wp = -1, hp = -1;
  try { wp = item.width; } catch (e2) { wp = -1; }
  try { hp = item.height; } catch (e3) { hp = -1; }
  if (!(wp > 0.0001) || !(hp > 0.0001)) return pfPpiOf(item);
  var pw = sz.w * 72 / wp;
  var ph = sz.h * 72 / hp;
  var mx = (pw > ph) ? pw : ph;
  var mn = (pw > ph) ? ph : pw;
  if (mx > 0 && (mx - mn) / mx > 0.15) return pfPpiOf(item);   // 疑似旋转 / 剪裁
  return mn;
}

// 分辨率是否偏低 —— 检查端(resoCheck)与定位端(卡⑤)共用这一份判据（v11.46 起）
//   ⚠ 别在任一侧再写裸比较：v11.45 之前就是两边各写一份, 一改就不同源。
function pfResoLow(ppi) {
  if (!(ppi >= 0)) return false;              // NaN / -1(矩阵读不到) 一律不算偏低
  return (ppi < RESO_MIN * (1 - RESO_TOL_PCT));
}

// ============================================================
// 定位用「扫描缓存」(v11.81 / 选 A: 通用缓存)
//   问题：卡⑤⑥⑦⑨ 的「查找位置」每次都要把整棵树重走一遍 —— ⑥⑦ 走
//     pfLocGather(doc.layers)、⑨ 走 pfJunkEach，两条都是全树递归，
//     3000 对象 × 12~15 次属性读 ⇒ 真机 1~4 秒。
//   ⚠ 三个必须守住的点（改这段前先读完）:
//     ① **隐藏对象检查端不判**（隐藏内容不参与印刷统计）⇒ 缓存里不能只有可见的。
//        否则"问题对象全在隐藏图层里"时定位会回报"没找到可定位的对象" ——
//        而那句话恰恰是用户最需要看到的（他知道该去哪个图层找）。
//     ② **符号实例**: 符号定义源里的对象不在画布上，塞进 doc.selection 会崩
//        （v11.48 同类雷）。⇒ 下钻符号期间用 curSym 记住当前实例，
//        一切入池都落在这个实例上；绝不能把定义源对象存进池子。
//   ⚠ PF_LOC_USE_SCAN_CACHE = false 整条回落旧路径（一行切换，出问题先关它）。
//   ⚠ ③ 只把 ovs / tiny / miss **三批**进缓存（v12.74），「全部文本」与 ④ 仍实扫：
//     那三颗按钮每点一次要把整张文本表重判一遍（几千帧 × 深属性链），而结果在扫描轮早就算过了。
//     进缓存改用「池 + 点击时复验 + 帧数守卫」，代价是"扫描后新改成溢出/小字号的帧选不到"
//     （已有帧改过内容的由复验当场重判）；详见 pfLocFromScanText。
//     ④ 走 doc.placedItems，本来就快；进缓存要丢"隐藏对象"的口径，不划算。
var PF_LOC_USE_SCAN_CACHE = true;
var PF_LOC_SCAN = null;
// 隐藏池配额 —— 超大隐藏子树（整本画册的隐藏备份页）不该把检查拖慢。
//   溢出就置 hidCut ⇒ 该轮定位整体回落旧路径：宁可慢一次，不给错结果。
var PF_LOC_HID_MAX = 2000;
var PF_LOC_HID_N = 0;

function pfLocCacheReset(doc, ck) {
  PF_LOC_SCAN = {
    doc: doc,
    ck: ck,                 // 检查轮各卡开关快照 —— 该卡这轮没扫 ⇒ 定位回落旧路径
    ready: false,           // 扫描完整走完才盖章（中途抛错的是半成品，不能用）
    c5: [], c7: [], c9: [],
    c6: { over: [], heavy: [], light: [], thin: [] },
    // v12.74: 卡③ 文本的三批命中池（ovs 溢出 / tiny 小字号 / miss 缺字体）。
    //   byName 是"字体名 → 帧"的临时桶：缺失表要到扫描末尾才对比出来，先挂引用，末尾倒进 miss。
    c3: { ovs: [], tiny: [], miss: [], byName: {}, n: -1, cut: false },
    hid: [],
    hidCut: false,
    overflow: false        // v11.100: 任一池超上限 ⇒ 本轮定位回落旧路径
  };
  PF_LOC_HID_N = 0;
}

// 按**引用**去重后入池 —— 同一对象重复出现会让 doc.selection 报错（v11.48 同类雷）。
var PF_LOC_POOL_MAX = 400;
function pfLocPush(arr, it) {
  if (!arr || !it) return;
  var n = arr.length;
  if (n > 0 && arr[n - 1] === it) return;      // 最常见：填充、描边连着各命中一次
  if (n >= PF_LOC_POOL_MAX) {
    try { if (PF_LOC_SCAN) PF_LOC_SCAN.overflow = true; } catch (eOvf) {}
    return;
  }
  for (var i = 0; i < n; i++) { if (arr[i] === it) return; }
  arr.push(it);
}

// v12.74: 卡③ 入池 —— 上限与 ⑥⑦ 同为 400，但**超限只作废 ③ 自己的缓存**（c3.cut）；
//   绝不能置 PF_LOC_SCAN.overflow —— 那会把 ⑤⑥⑦ 的缓存一起废掉。
function pfC3Push(arr, it) {
  if (!arr || !it) return;
  if (arr.length >= PF_LOC_POOL_MAX) { try { if (PF_LOC_SCAN) PF_LOC_SCAN.c3.cut = true; } catch (eC3p) {} return; }
  var n = arr.length;
  for (var i = 0; i < n; i++) { if (arr[i] === it) return; }
  arr.push(it);
}

// v12.74: 字体名 → 帧 的桶。缺失字体是扫描末尾对比出来的，那时拿不到遍历现场，
//   只能先按名字把引用挂起来，末尾按缺失名单倒进 miss 池。纯内存操作，不跨桥。
function pfLocC3Name(fn, it) {
  var c3 = PF_LOC_SCAN.c3;
  if (!c3 || c3.cut) return;
  var b = c3.byName[fn];
  if (!b) { b = c3.byName[fn] = []; }
  if (b.length >= PF_LOC_POOL_MAX) { c3.cut = true; return; }
  b.push(it);
}

// 父容器(组 / 图层)可选中状态缓存 —— 同一容器下的对象不再逐个重爬父链（v11.47）
//   原话："选中速度还能再快点么？还是没 AI 自带的选择所有文本快"。
//   ⚠ 必须每轮 pfLocate 开头 `PF_LOC_CACHE.length = 0` —— 否则用户中途解锁/显示后
//     再点定位, 会拿到上一轮的旧结论。
//   ⚠ 深度上限沿用 PF_MAX_DEPTH, 超限按"可选中"处理(与旧实现 break 后 return true 一致)。
var PF_LOC_CACHE = [];
function pfLocParentOk(p, d) {
  var n = PF_LOC_CACHE.length;
  // v12.74: MRU 先查最后一条 —— 同一容器下的对象是连着来的，命中率接近 100%。
  //   线性扫全表在"几千个各自独立的小组"的稿上会退化成平方级。
  if (n > 0 && PF_LOC_CACHE[n - 1].p === p) return PF_LOC_CACHE[n - 1].ok;
  for (var i = 0; i < n; i++) { if (PF_LOC_CACHE[i].p === p) return PF_LOC_CACHE[i].ok; }
  var ok = true;
  if (d > PF_MAX_DEPTH) { PF_LOC_CACHE.push({ p: p, ok: true }); return true; }
  try { if (p.locked === true) ok = false; } catch (e0) {}
  if (ok) { try { if (p.hidden === true) ok = false; } catch (e1) {} }
  if (ok) { try { if (p.visible === false) ok = false; } catch (e2) {} }
  if (ok) {
    var up = null, tn = "";
    try { up = p.parent; } catch (e3) { up = null; }
    if (up) { try { tn = up.typename; } catch (e4) { tn = ""; } }
    if (up && tn !== "Document") ok = pfLocParentOk(up, d + 1);
  }
  PF_LOC_CACHE.push({ p: p, ok: ok });
  return ok;
}

// 可选中判定：自身 + 整条父链(组 / 图层)都未隐藏、未锁定、图层可见
function pfLocOk(it) {
  try { if (it.hidden === true) return false; } catch (e0) { return false; }
  try { if (it.locked === true) return false; } catch (e1) {}
  var p = null;
  try { p = it.parent; } catch (e2) { return true; }
  if (!p) return true;
  var tn = "";
  try { tn = p.typename; } catch (e3) { tn = ""; }
  if (tn === "Document") return true;
  return pfLocParentOk(p, 1);
}

// 不可选的原因："隐藏" 或 "锁定"(只用于回报文案)
function pfLocWhy(it) {
  var hd = false;
  try { hd = (it.hidden === true); } catch (e0) {}
  if (!hd) {
    var p = null, d = 0;
    try { p = it.parent; } catch (e1) {}
    while (p && d < PF_MAX_DEPTH) {
      d++;
      var tn = "";
      try { tn = p.typename; } catch (e2) { break; }
      if (tn === "Document") break;
      try { if (p.hidden === true || p.visible === false) { hd = true; break; } } catch (e3) {}
      try { p = p.parent; } catch (e4) { break; }
    }
  }
  return hd ? "隐藏" : "锁定";
}

// 矢量链接(PDF/AI/EPS/SVG)没有有效分辨率 —— 与检查端 isVec 同一份判据（v11.45）
//   为什么必须共用：检查端在 resoCheck 之前专门跳过这些扩展名, 理由写在那边 ——
//   "identity 矩阵会被算成 72ppi 而误报低于 300ppi"(v3.6 修的 bug)。
//   ⚠ 扩展名读不到(空串)时返回 false = 照查, 与检查端"宁多查不漏查"同方向。
function pfLocIsVec(it) {
  var fp = "";
  try { fp = String(it.file.fsName); } catch (e0) { return false; }
  var dot = fp.lastIndexOf(".");
  var ext = (dot >= 0) ? fp.substring(dot + 1).toLowerCase() : "";
  return (ext === "ai" || ext === "ait" || ext === "pdf" || ext === "eps" ||
          ext === "svg" || ext === "svgz");
}

// 从**文档级集合**直接取对象 —— 不遍历整棵树（v11.44）
//   为什么：卡③④⑤ 各自只要一种类型的对象, 走 pfLocGather 却要把文档里每个对象的
//   typename 读一遍(实测稿 3000+ 路径对象), 跨桥几千次只为挑出几十个。
//   ⚠ ⑥⑦ 不走这里：它们要 pathItems(3000+), 集合按下标索引会退化成 O(n²)
//     —— v11.33 实测 476ms vs 树递归 7.9ms。
//   ⚠ out 里按**引用**去重：卡⑤ 的 rasterItems 与 placedItems 可能命中同一个对象,
//     重复对象塞进 doc.selection 会报错。
function pfLocTake(doc, collName, out, keep) {
  var coll = null;
  try { coll = doc[collName]; } catch (e0) { return; }
  var lim = 0;
  try { lim = coll.length; } catch (e1) { return; }
  var start = out.length;                     // v12.74: 进函数时 out 里已有的那批
  for (var i = 0; i < lim; i++) {
    var it = null;
    try { it = coll[i]; } catch (e2) { continue; }
    if (!it) continue;
    if (keep) {
      var ok = false;
      try { ok = keep(it); } catch (e3) { ok = false; }
      if (!ok) continue;
    }
    // v12.74: 去重只跟「进入本次调用前 out 里已有的那批」比 —— 同一个文档级集合内部
    //   不可能有重复，原来的 for (d < out.length) 等于让集合自己跟自己比一遍
    //   （5000 帧 = 1250 万次引用比较，纯白烧）；多集合合并（卡⑤ raster + placed）时
    //   start > 0，该做的去重照做。
    if (start > 0) {
      var dup = false;
      for (var d = 0; d < start; d++) { if (out[d] === it) { dup = true; break; } }
      if (dup) continue;
    }
    out.push(it);
  }
}

// 对象所在图层名(回报"去哪个图层找"; 拿不到返回空串)
function pfLocLayerName(it) {
  try { return String(it.layer.name || ""); } catch (e0) {}
  try {
    var p = it.parent, d = 0;
    while (p && d < PF_MAX_DEPTH) {
      d++;
      var tn = "";
      try { tn = p.typename; } catch (e1) { break; }
      if (tn === "Layer") { try { return String(p.name || ""); } catch (e2) { return ""; } }
      if (tn === "Document") break;
      try { p = p.parent; } catch (e3) { break; }
    }
  } catch (e4) {}
  return "";
}

// 树递归收集命中 match(it, tn) 的对象 —— 含组内; 不下钻符号定义源
//   (与 pfJunkEach 的口径一致：符号定义源里的对象不是文档里实际渲染的那一份)
function pfLocGather(items, depth, out, match) {
  if (depth > PF_MAX_DEPTH) return;
  var lim = 0;
  try { lim = items.length; } catch (e0) { return; }
  for (var i = 0; i < lim; i++) {
    var it = items[i], tn = "";
    try { tn = it.typename; } catch (e1) { continue; }
    // v11.90: 对照层整支跳过 —— 必须在 match() **之前**: 否则"选中所选卡的问题对象"会把
    //   这一层本身也塞进 selection(各卡的 match 只认对象类型, 但它拿到的第一个东西就是
    //   Layer 本身); 层里的那张满版栅格更会被当成"低分辨率图片"选中(阈值调到 600 时)。
    if (tn === "Layer" && pfIsAuxLayer(it)) continue;
    try { if (match(it, tn)) out.push(it); } catch (e2) {}
    var kids = null;
    // v11.43: **Layer 分支** —— 这是 v11.41 定位功能"永远没找到对象"的根因。
    //   ⚠ 别再改成"入口传 doc.pageItems"来绕过：doc.pageItems 只给顶层项,
    //     组里和复合路径里的照样收不到, 而且拿不到锁定/隐藏图层里的对象(那些也要计数提示)。
    if (tn === "Layer") {
      try { kids = it.pageItems; } catch (eL) { kids = null; }
      // v11.56: 子图层也要递归。旧实现只走 pageItems ⇒ 二级及更深子图层里的问题对象
      //   检查端能报出来, 定位端却一个都收不到(卡⑥⑦"点了没反应")。
      try {
        var subLayers = it.layers;
        if (subLayers && subLayers.length) pfLocGather(subLayers, depth + 1, out, match);
      } catch (eLs) {}
    }
    else if (tn === "GroupItem") { try { kids = it.pageItems; } catch (e3) { kids = null; } }
    // ⚠ v11.54: **不再下钻 CompoundPathItem 的组件**。
    //   后果两条：① 提示"已选中 N 个"虚高; ② **组件不是可选中对象**, 塞进 selection
    //   与 v11.48 塞隐藏文本帧同类(原生层崩, try/catch 接不住)。
    //   v11.49 的"复合路径判色下钻"已由 match 里的 src = it.pathItems[0] 承担,
    //   不靠递归。⚠ 卡⑦ 的判据同批改成读 pathItems[0](否则这对它就成了漏选)。
    else if (tn === "SymbolItem") {
      // v11.51: **符号下钻定义源** —— 这是"油墨超标报了却选不中"的另一半原因。
      //   ⚠ 命中后收的是**符号实例(it)**, 不是定义源里的那些对象:
      //     定义源对象不在画布上, 塞进 doc.selection 是原生层不接受的状态
      //     (v11.48 卡③ 崩溃的同一类雷), 用户也看不到它被选中。
      //   ⚠ 同一符号的多个实例会各自下钻一遍(检查端也是重复扫描, 口径一致);
      //     符号数量通常很少, 不额外做缓存, 免得引入"改过符号没刷新"的假命中。
      var ss = null;
      try { ss = pfSymSource(it); } catch (eS1) { ss = null; }
      if (ss && ss.pageItems) {
        var tmp = [];
        pfLocGather(ss.pageItems, depth + 1, tmp, match);
        if (tmp.length > 0) out.push(it);
      }
      kids = null;   // 已自行处理, 不再走下面的通用递归
    }
    if (kids) pfLocGather(kids, depth + 1, out, match);
  }
}

// 卡⑥ 定位专用：该颜色是否属于卡里报告的任何一类油墨问题（v11.52 / v11.53 加 sub）
//   ⚠ 为什么不能只判"超标": 卡⑥ **报了四块** ——
//       ① 油墨总量 >300(红)    ② 油墨总量 220~300 偏重(黄)
//       ③ 色版 <5% 极浅(黄)    ④ 描边 <0.1mm(黄)
//     而定位端原来只覆盖 ① 和 ④ ⇒ 偏重和极浅色版"卡里报了、点定位一个都选不上"，
//     真实症状就是"只能选中描边过细的"（2026-10-28 报障）。
//   ⚠ 阈值一律读全局 INK_OK / INK_WARN（panelf 传入后覆盖），不要再写 220/300 字面量。
function pfLocInkAny(c, sub) {
  if (!c) return false;
  var r = null;
  try { r = pfInkLightBoth(c); } catch (e) { return false; }
  if (!r) return false;
  var t = r.total;
  var lt = (r.light !== null && r.light !== undefined && r.light !== "");
  if (sub === "over") return (t >= 0 && t > INK_WARN);        // 块① 超标
  if (sub === "heavy") return (t >= 0 && t >= INK_OK && t <= INK_WARN);  // 块② 偏重
  if (sub === "light") return lt;                             // 块③ 色版极浅
  if (t >= 0 && t >= INK_OK) return true;                     // 无 sub: 偏重 + 超标
  return lt;                                                  // 无 sub: 色版极浅
}

// 卡⑤⑥⑦ 的命中判据 —— **单一份真源**。
//   回落路径(pfLocGather)与缓存路径(隐藏池补判)共用它：缓存里那批"检查端判过的"
//   对象直接取用, 但"检查端没判过的隐藏对象"必须在这里按同一套标准补判 ——
//   各抄一份必然走偏(⑥⑦ 的定位判据与检查端不同源, 历史上已经出过三次事故)。
function pfLocMatchFor(n, sub) {
  if (n === 5) {
    // v11.46: 判定走全局 pfResoLow(带 1% 容差) —— 与检查端 resoCheck 同一个函数,
    //   避免"卡里说达标、定位却选上"这种不同源。
    // v11.45: placedItems 侧必须**排除矢量链接** —— 与检查端 resoCheck 前那道
    //   isVec 跳过同源。否则链接的 PDF/EPS 会被当成 72ppi 低清选中,
    //   而卡⑤ 正文里根本没报它(检查端早跳过了)。
    return function (it, tn) {
      if (tn === "RasterItem") return pfResoLow(pfPpiReal(it));
      if (tn === "PlacedItem") {
        if (pfLocIsVec(it)) return false;
        return pfResoLow(pfPpiReal(it));
      }
      return false;
    };
  }
  if (n === 6) {
    // v11.53: 块内按钮的子类型。"" = 四块并集(卡头旧入口/兼容)。
    var inkSub = sub || "";
    return function (it, tn) {
      if (tn === "TextFrame") {
        // 块④ 描边<0.1mm 检查端**只统计图形** ⇒ 文字侧永不参与该块
        if (inkSub === "thin") return false;
        // 文字侧：取整帧默认字符属性(与卡⑥正文侧口径一致)
        var ca = null;
        try { ca = it.textRange.characterAttributes; } catch (e) { return false; }
        // v11.45: 只判填充色 —— 检查端文本侧只 inkBucket(ca.fillColor), 从不判
        //   字符描边色的油墨。v11.44 这里把描边色也并进了判定 ⇒ "文字填充正常、
        //   但描边是高油墨"的帧会被选中, 而卡⑥ 正文里没报它(多选)。
        var t1 = null;
        try { t1 = ca.fillColor; } catch (e1) {}
        // v11.52: 改 pfLocInkAny —— 卡⑥ 报的"偏重(220~300)"与"色版<5%"也要能选中
        return pfLocInkAny(t1, inkSub);
      }
      if (tn !== "PathItem" && tn !== "CompoundPathItem") return false;
      // v11.49: 复合路径必须**下钻到第一个组件**再判颜色 —— 与检查端同源。
      //   ⚠ 下钻只用于**判定**, out 里收的还是用户要选的那个复合路径对象本身。
      var src = it;
      if (tn === "CompoundPathItem") {
        try { src = it.pathItems[0] || it; } catch (eCP) { src = it; }
      }
      // 描边过细(与主扫描同一条判据：实测宽 < THIN - 0.005mm)
      var stk = false;
      try { stk = (src.stroked === true); } catch (e3) {}
      // v11.53: 只有"并集"与"块④"才看描边; 块①②③ 是纯油墨判据
      if (inkSub === "" || inkSub === "thin") {
        if (stk) {
          try {
            var mm = src.strokeWidth * PT2MM;
            if (mm >= 0 && mm < THIN_STROKE_MM - 0.005) return true;
          } catch (e4) {}
        }
        if (inkSub === "thin") return false;   // 块④ 只看描边, 不再往下判油墨
      }
      // v11.52: 油墨判定改 pfLocInkAny —— 覆盖卡⑥ 全部四块(超标 / 偏重 / 极浅色版 / 描边细)
      var f1 = null, f2 = null;
      try { if (src.filled !== false) f1 = src.fillColor; } catch (e5) {}
      try { if (stk) f2 = src.strokeColor; } catch (e6) {}
      return pfLocInkAny(f1, inkSub) || pfLocInkAny(f2, inkSub);
    };
  }
  if (n === 7) {
    return function (it, tn) {
      // v11.45: 文字必须走**字符级** —— 真机 AI 28 上 TextFrame 没有对象级
      //   fillOverprint / strokeOverprint(检查端 v8.3 有探针实测记录), pfOvpFill
      //   读不到属性会 try/catch 成 false。v11.44 这里用对象级判 ⇒ 文字叠印
      //   **永远选不上**, 而卡⑦ 正文明明报了 N 处文字叠印(漏选, 方向最危险)。
      if (tn === "TextFrame") {
        var ca = null;
        try { ca = it.textRange.characterAttributes; } catch (e7t) { return false; }
        return pfCharOvpFill(ca) || pfCharOvpStroke(ca);
      }
      if (tn !== "PathItem" && tn !== "CompoundPathItem") return false;
      // v11.54: 复合路径的叠印要读 **pathItems[0]**, 与检查端
      //   `scanPathInk(it.pathItems[0])` 同源(jsx 1338 那段注释记的"三处不一致"
      //   里, 定位端是第四处)。
      //   ⚠ 这条与 pfLocGather 删掉复合路径递归是**成对的**: 删了递归之后,
      //     若这里还读自身(真机该类型不暴露 fillOverprint/strokeOverprint),
      //     复合路径的叠印就彻底选不上了。bt115 守这对改动。
      var src7 = it;
      if (tn === "CompoundPathItem") {
        try { src7 = it.pathItems[0] || it; } catch (e7c) { src7 = it; }
      }
      return pfOvpFill(src7) || pfOvpStroke(src7);
    };
  }
  return null;
}

// v11.81: 从检查轮的扫描缓存取命中对象。
//   ⚠ 五道闸门缺一不可, 每一道都对应一种"缓存里根本没有这张卡的数据"的现实:
//     ① 总开关关(PF_LOC_USE_SCAN_CACHE)
//     ② 没检查过 / 检查中途抛错(ready)
//     ③ 换了文档(doc 引用不同)
//     ④ 这张卡在检查轮是**关**的 —— 检查端一个属性都没读, 池子是空的。
function pfLocFromScan(doc, n, sub, out) {
  if (!PF_LOC_USE_SCAN_CACHE) return false;
  var s = PF_LOC_SCAN;
  if (!s || !s.ready) return false;
  try { if (s.doc !== doc) return false; } catch (eD) { return false; }
  var ck = s.ck;
  if (!ck) return false;
  // ③④ 不进缓存(见「扫描缓存」一节末); ⑨ 走 c9
  if (n !== 5 && n !== 6 && n !== 7 && n !== 9) return false;
  if (n === 5 && !ck.rs) return false;
  if (n === 6 && !ck.ik) return false;
  if (n === 7 && !ck.ov) return false;
  if (n === 9 && !ck.tx) return false;
  if (s.hidCut || s.overflow) return false;   // v11.100: 池子溢出 ⇒ 保证不了完整

  if (n === 9) {
    // 卡⑨: pfJunkEach 本就含隐藏/锁定对象 ⇒ c9 已是完整集合, 不必再补隐藏池
    var c9 = s.c9;
    for (var i9 = 0; i9 < c9.length; i9++) out.push(c9[i9]);
    return true;
  }

  if (n === 6) {
    var k = sub || "";
    if (k === "over" || k === "heavy" || k === "light" || k === "thin") {
      var a6 = s.c6[k];
      for (var i6 = 0; i6 < a6.length; i6++) out.push(a6[i6]);
    } else {
      // 并集(卡头旧入口): 四个池跨池去重 —— 同一对象可能既超标又色版极浅
      var keys = ["over", "heavy", "light", "thin"];
      for (var ki = 0; ki < keys.length; ki++) {
        var ak = s.c6[keys[ki]];
        for (var ai = 0; ai < ak.length; ai++) pfLocPush(out, ak[ai]);
      }
    }
  } else {
    var pool = (n === 5) ? s.c5 : s.c7;
    for (var p = 0; p < pool.length; p++) pfLocPush(out, pool[p]);
  }

  // 隐藏池补判 —— 检查端对隐藏内容一个属性都没读, 这批只能在这里按同一套判据过一遍。
  var hid = s.hid;
  if (hid && hid.length) {
    var mat = pfLocMatchFor(n, sub);
    if (!mat) return false;
    for (var h = 0; h < hid.length; h++) {
      var hi = hid[h], htn = "";
      try { htn = hi.typename; } catch (eH) { continue; }
      var okH = false;
      try { okH = mat(hi, htn); } catch (eH2) { okH = false; }
      if (okH) pfLocPush(out, hi);
    }
  }
  return true;
}

// v12.74: 卡③ 的 ovs / tiny / miss 三批改吃扫描池 —— 点一次不再把几千个文本框重判一遍。
//   三条硬守卫，缺一条就会给出过期结果：
//     ① 该轮 ③ 确实扫过（ck.ft），且池子没被截断（c3.cut / 文本配额 / 溢出配额）
//     ② 文档没换（doc 引用相同）
//     ③ **文本框总数没变** —— 变了说明用户增删过文本，池子不再覆盖全集，直接回落实扫
//   ⚠ 池里只存"扫描时命中"的帧 ⇒ 扫描后**新改成**溢出/小字号的帧选不到（已在卡③ 注释里说明）；
//     已有帧改过内容的，由这里的复验判据当场重判，所以不会"选上一个已经修好的"。
function pfLocFromScanText(doc, sub, out) {
  if (!PF_LOC_USE_SCAN_CACHE) return false;
  var s = PF_LOC_SCAN;
  if (!s || !s.ready) return false;
  try { if (s.doc !== doc) return false; } catch (eT0) { return false; }
  if (!s.ck || !s.ck.ft) return false;
  var c3 = s.c3;
  if (!c3 || c3.cut) return false;
  var nT = -1;
  try { nT = doc.textFrames.length; } catch (eT1) { return false; }
  if (nT !== c3.n) return false;
  var pool = (sub === "ovs") ? c3.ovs : (sub === "tiny") ? c3.tiny : c3.miss;
  if (!pool) return false;
  for (var i = 0; i < pool.length; i++) {
    var it = pool[i];
    if (!it) continue;
    var ok = false;
    try {
      if (sub === "ovs") {
        var oi2 = pfOversetInfo(it);
        ok = !!(oi2 && oi2.over);
      } else if (sub === "tiny") {
        var sz2 = -1;
        try { sz2 = it.textRange.characterAttributes.size; } catch (eT2) { sz2 = -1; }
        ok = (typeof sz2 === "number" && isFinite(sz2) && sz2 > 0 && sz2 < TINY_PT);
      } else {
        var fn2 = "";
        try { fn2 = it.textRange.characterAttributes.textFont.name; } catch (eT3) { fn2 = ""; }
        ok = !!(fn2 && pfIsFontMissing(fn2));
      }
    } catch (eT4) { ok = false; }
    if (ok) out.push(it);
  }
  return true;
}

// 按卡号收集该卡的问题对象
//   3 字体·转曲   4 图片嵌入   5 图片分辨率
//   6 油墨·描边   7 叠印       9 清理
function pfLocCollect(doc, n, out, sub) {
  // v11.81: 先试检查轮的扫描缓存(见文件末尾「扫描缓存」一节)。命中就到此为止 ——
  //   ⑥⑦⑨ 原本要全树递归 1~4 秒, 现在只是把数组拷出来。
  if (pfLocFromScan(doc, n, sub, out)) return;

  // 卡⑨ 直接复用清理遍历 —— 它已含"剪切组内单点/未上色对象不动"的保护判定
  if (n === 9) {
    pfJunkEach(doc, function (kind, it) { out.push(it); });
    return;
  }
  // v11.44: ③④⑤ 改成"直接取文档级专类集合", 不再遍历整棵树。
  //   ⚠ ⑥⑦ **保持树递归**: 它们要 pathItems(3000+) + compoundPathItems + textFrames,
  //     三个集合逐个按下标索引反而更慢 —— v11.33 实测集合索引 476ms vs 树递归 7.9ms。
  if (n === 3) {
    // v12.74: ovs / tiny / miss 先吃扫描池（三条守卫见 pfLocFromScanText）
    if (sub === "ovs" || sub === "tiny" || sub === "miss") {
      if (sub === "miss") {
        try { pfEnsureFonts(); } catch (eMissP) {}
        if (!__pfProbeOn && !__pfSysFontsReady) return;
      }
      if (pfLocFromScanText(doc, sub, out)) return;
    }
    // 未转曲的必然还是 TextFrame(转曲后已变 Path/Group)
    // v12.32: sub="ovs" —— 只选溢出的那批。判据必须与卡③ 同源(pfOversetInfo),
    //   否则面板写着「溢出文本框 1 个」、按钮却把 73 个框全选中, 与卡⑥⑦ 块内按钮的
    //   "只选这一块"口径对不上(卡⑦ 那种"卡说分两类、按钮选全部"就是反例)。
    //   ⚠ ③ 不进扫描缓存(见「扫描缓存」一节), 这里是实扫：每个框都要读 contents + lines,
    //     百帧量级约几十毫秒, 与点一下的体感相当; 别为提速把它挪进缓存 ——
    //     缓存是检查轮的快照, 用户改完文字再点定位会选到过期结果。
    if (sub === "ovs") {
      pfLocTake(doc, "textFrames", out, function (it) {
        var oi = pfOversetInfo(it);
        return !!(oi && oi.over);
      });
      return;
    }
    // v12.37: 「小于 N pt 的文本」行尾那颗按钮 —— 只选小字号文本框。
    //   ⚠ 判据必须与检查端 tiny 段同源：取 textRange.characterAttributes.size(<TINY_PT)。
    //     混合字号帧读 size 会抛异常 ⇒ 与检查端一样"跳过不误报", 不把整帧当小字号。
    //   ⚠ 与 ovs 同理实扫(百帧量级, 只读一个属性), 不进扫描缓存 —— 缓存是检查轮快照,
    //     用户改完字号再点会选到过期结果。
    if (sub === "tiny") {
      pfLocTake(doc, "textFrames", out, function (it) {
        var sz = -1;
        try { sz = it.textRange.characterAttributes.size; } catch (eSzL) { return false; }
        return (typeof sz === "number" && isFinite(sz) && sz > 0 && sz < TINY_PT);
      });
      return;
    }
    // v12.37: 「缺失字体 N 个」行尾那颗按钮 —— 只选用了缺失字体的文本框。
    //   ⚠ 判据 = pfIsFontMissing(与缺失检测同一个出口, 含"占位条目/切分痕迹"两条判据),
    //     所以不会出现"卡上 2 个、按钮选 40 个"。
    //   ⚠ 字体表先 ensure 一次：面板上还能看到这一行, 说明检查轮门控(__pfProbeOn /
    //     __pfSysFontsReady)是通的、表已建; ensure 只在 app.textFonts.length 变了才重建。
    //     表若真读不到, pfIsFontMissing 会对任何名字都返回 true ⇒ 这里再兜一道门控。
    if (sub === "miss") {
      try { pfEnsureFonts(); } catch (eMiss0) {}
      if (!__pfProbeOn && !__pfSysFontsReady) return;
      pfLocTake(doc, "textFrames", out, function (it) {
        var fnM = "";
        try { fnM = it.textRange.characterAttributes.textFont.name; } catch (eFnM) { return false; }
        return pfIsFontMissing(fnM);
      });
      return;
    }
    pfLocTake(doc, "textFrames", out, null);
    return;
  }
  if (n === 4) {
    // v11.85: 「非 CMYK 位图」段已移除, 卡④ 只剩卡头那枚按钮 —— 选未嵌入的链接图。
    pfLocTake(doc, "placedItems", out, function (it) {
      var em = false;
      try { em = (it.embedded === true); } catch (e4a) { return false; }
      return !em;
    });
    return;
  }
  if (n === 5) {
    // 两个集合并集：rasterItems(位图) 与 placedItems(放置图)。
    //   ⚠ 二者可能命中同一个对象, pfLocTake 内部按引用去重。
    pfLocTake(doc, "rasterItems", out, function (it) {
      return pfResoLow(pfPpiReal(it));
    });
    pfLocTake(doc, "placedItems", out, function (it) {
      if (pfLocIsVec(it)) return false;
      return pfResoLow(pfPpiReal(it));
    });
    return;
  }
  var match = pfLocMatchFor(n, sub);
  if (!match) return;
  pfLocGather(doc.layers, 0, out, match);
}

// 卡③ 极速路径(v11.47) —— **已回退**(v11.48): 真机一点就崩, AI 直接强制关闭。
//   原因：把 textFrames 集合**一次性塞给 selection** 的整批赋值, 把**隐藏/锁定**的
//   文本帧也塞了进去 —— AI 自带菜单"选择所有文本对象"内部会过滤不可选对象, 我们直接塞
//   集合没有这层保护; 这种崩溃发生在原生层, ExtendScript 的 try/catch 接不住,
//   对账 selection.length 也来不及。慢的问题由 PF_LOC_CACHE 父容器缓存继续扛
//   (每帧的父链状态只读一次, 收益主要在组内嵌套多的文档), 不再碰 selection。

// 定位入口 —— 卡号见 pfLocCollect
//   提示条最多回报几个图层名：多了会把 notice 撑成两行, 5 个够用户定位到方向。
//   ⚠ 必须是具名常量, 不能写成 length < 5 字面量 —— bt43 的 P3-1 用
//     /length < 5(?![0-9])/ 守"jsx 不再硬编码样本上限 5", 字面量会被它误伤。
var PF_LOC_LAYER_CAP = 5;
// v11.53: 第 2 参 sub = 卡⑥ 块内按钮的类型(over/heavy/light/thin)。
//   白名单在 panel 端 onLocate 已校验一次, 这里再兜一次：拼进 evalScript 的
//   参数只可能落在这四个值或空串上。
function pfLocSubOk(sub) {
  // v12.32: 加 "ovs" = 卡③「只看溢出的文本框」(与卡⑥ 的 over 区分开)
  // v12.37: 加 "tiny" = 卡③ 小字号那批 / "miss" = 卡③ 用了缺失字体那批
  return (sub === "over" || sub === "heavy" || sub === "light" || sub === "thin" ||
          sub === "ovs" || sub === "tiny" || sub === "miss") ? sub : "";
}
function pfLocate(n, sub) {
  var res = { ok: false };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    var doc = app.activeDocument;
    // v11.47: 每轮先清空父容器缓存(用户可能刚解锁/显示过对象)
    try { PF_LOC_CACHE.length = 0; } catch (eC0) {}
    // ⚠ v11.48: 不要在这里加"整批赋值"快路径 —— v11.47 试过, 真机把隐藏/锁定
    //   文本帧一起塞进 selection, AI 直接崩(见上方回退说明)。
    var hits = [];
    pfLocCollect(doc, n, hits, pfLocSubOk(sub));

    var sel = [], lockN = 0, hidN = 0;
    var layerMap = {}, layerList = [];
    var lim = hits.length;
    for (var i = 0; i < lim; i++) {
      var it = hits[i];
      if (pfLocOk(it)) { sel.push(it); continue; }
      if (pfLocWhy(it) === "隐藏") hidN++; else lockN++;
      var ln = pfLocLayerName(it);
      if (ln !== "" && !layerMap[ln]) {
        layerMap[ln] = 1;
        if (layerList.length < PF_LOC_LAYER_CAP) layerList.push(ln);   // 别撑成两行
      }
    }

    res.total = lim;
    res.sel = sel.length;
    res.locked = lockN;
    res.hidden = hidN;
    res.layers = layerList;

    // v13.35: 先清旧选中(即使本次没有可选对象也清，避免全锁定时残留旧选中误导用户)
    try { doc.selection = null; } catch (e1) {}
    if (sel.length > 0) {
      try {
        doc.selection = sel;
      } catch (e2) {
        // 整批赋值失败(个别对象仍不可选) ⇒ 退回逐个设置, 只统计真正选上的
        var ok2 = 0;
        for (var k = 0; k < sel.length; k++) {
          try { sel[k].selected = true; ok2++; } catch (e3) {}
        }
        res.sel = ok2;
      }
    }
    // CEP 面板拿到焦点时宿主不一定会重绘选中高亮, 强制刷一次
    try { app.redraw(); } catch (e4) {}
    res.ok = true;
  } catch (err) {
    res.ok = false;
    res.error = "定位失败：" + String(err);
  }
  return pfReturn(res);
}

// ============================================================
// v11.90: 「对照」卡 —— 处理前栅格对照层(实现)
//   流程(2026-11-19 定): 复制当前画板上的可见对象 → 栅格化 300ppi
//     → 新建图层 → 置最顶层 → 透明底 → 位置不变 → 原稿不动 → 透明度可调。
//   全部函数只被「建立/重建」与「开始检查」两处调用, 不参与其它卡的任何判定。

// 找对照层 —— 递归(深度 8), 用户手动把它拖进子图层也找得到。
//   只认 name: 图层名是用户在 AI 里肉眼唯一能看到的东西, 也是 zhidongzhiban 的判定口径,
//   两边必须一致, 否则会出现"它建了、我们不认"从而各建一张满版栅格。
// ============================================================
// v11.105: 对照差分 —— 把「当前版面」和「对照层那张图」各导出一份 PNG,
//   像素比对放在**面板侧**(Chromium 的 canvas)做, 不在这里做。
//   为什么不在这里做：ExtendScript 没有像素 API(RasterItem 读不到像素),
//   而 PNG 是 zlib 压缩的, ES3 里解压既慢又得手写 inflate。
//   面板那边 <img> + <canvas> 原生解码, 逐像素比对是毫秒级 —— 分工反而最省事。
function pfDiffExportOne(doc, path, scalePct) {
  var f = new File(path);
  try { if (f.exists) f.remove(); } catch (e0) {}
  var opt = new ExportOptionsPNG24();
  // v11.106: 抗锯齿必须跟对照图**当初栅格化时**的设置一致。
  //   对照图是 AntiAliasingMethod.ARTOPTIMIZED 出来的(软边), 这里若关掉抗锯齿(硬边),
  //   两条边的灰度过渡完全不同 ⇒ 每一个轮廓都会亮成"变化"。这是"没改也圈"的头号原因。
  opt.antiAliasing = true;
  opt.transparency = false;      // 都压白底 —— 一边透明一边白底会整版"变色"
  opt.artBoardClipping = true;   // 都按画板裁：取景天然一致, 不依赖内容包围盒
  opt.horizontalScale = scalePct;
  opt.verticalScale = scalePct;
  doc.exportFile(f, ExportType.PNG24, opt);
}

// v11.106: 导出分辨率自动对齐**对照图的原生 ppi**, 不再拍一个 250%。
var PF_DIFF_PPI = PF_SNAP_RESO;      // 跟随对照图(300)
// v11.111(性能): 单张像素上限 1200 万 -> 320 万。
//   ⚠ 想更准可把这里调回去, 代价就是慢。
var PF_DIFF_MAX_PX = 3200000;
function pfDiffAutoScale(ab) {
  var sc = PF_DIFF_PPI / 72 * 100;   // 416.67
  var wpt = ab[2] - ab[0], hpt = ab[1] - ab[3];
  if (!(wpt > 0) || !(hpt > 0)) return sc;
  var px = (wpt * sc / 100) * (hpt * sc / 100);
  if (px > PF_DIFF_MAX_PX) sc = sc * Math.sqrt(PF_DIFF_MAX_PX / px);
  if (sc < 60) sc = 60;
  if (sc > 600) sc = 600;
  return sc;
}

function pfDiffExport(scalePct) {
  var res = { ok: false };
  var doc = null, snapLy = null, ras = null;
  var vis = [], op0 = -1, restored = false;
  // ⚠ 对照层是**锁定**的, 而锁定图层里的对象改任何属性都会抛 —— 包括 opacity。
  //   所以导出前必须临时解锁, 导完(或出错时)把锁定状态一起还原。
  var lock0 = false;

  // 还原文档状态 —— 正常路径与异常路径都调它, 绝不给用户留下一份被改过可见性的稿子
  function restore() {
    if (restored) return;
    restored = true;
    for (var i = 0; i < vis.length; i++) {
      try { vis[i].ly.visible = vis[i].v; } catch (e0) {}
    }
    if (ras && op0 >= 0) { try { ras.opacity = op0; } catch (e1) {} }
    if (snapLy) { try { snapLy.locked = lock0; } catch (e2) {} }
  }

  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return pfReturn(res); }
    doc = app.activeDocument;
    snapLy = pfSnapFind(doc);
    if (!snapLy) { res.error = "还没有「对照-处理前(请勿编辑)」图层 —— 请先在「对照」卡点「建立处理前对照」。"; return pfReturn(res); }

    try {
      var its = snapLy.pageItems, n = its.length;
      for (var i = 0; i < n; i++) {
        var it = its[i], tn = "";
        try { tn = it.typename; } catch (e2) {}
        if (tn === "RasterItem") { ras = it; break; }
      }
    } catch (e3) {}
    if (!ras) { res.error = "对照图层里没有栅格图(可能被手动删掉了) —— 请点「对照」卡里的「重建处理前对照」。"; return pfReturn(res); }

    var abIdx = 0;
    try { abIdx = doc.artboards.getActiveArtboardIndex(); } catch (e4) { abIdx = 0; }
    var ab = null;
    try { ab = doc.artboards[abIdx].artboardRect; } catch (e5) { ab = null; }
    if (!ab || !(ab[2] > ab[0]) || !(ab[1] > ab[3])) { res.error = "当前画板范围异常(宽或高为 0)，无法比对。"; return pfReturn(res); }

    // 画板一致性校验(放在改任何图层可见性/透明度之前, 拦截时零副作用):
    //   对照层只栅格了建立时的那块画板, 切到别的画板比对会把 B 导成空白/错位区域, 整版误圈。
    var abMark = null;
    try { abMark = /ab=([-0-9.,]+)$/.exec(String(snapLy.note || "")); } catch (eN0) { abMark = null; }
    var saParts = (abMark && abMark[1]) ? abMark[1].split(",") : [];
    if (saParts.length !== 4) {
      res.error = "这张对照层没有画板标记(旧版所建)。请先点「重建处理前对照」，再点「比对变化」。";
      return pfReturn(res);
    }
    for (var ai = 0; ai < 4; ai++) {
      if (!(Math.abs(Number(saParts[ai]) - Number(ab[ai])) <= 0.5)) {
        res.error = "当前画板与建立对照时的画板不是同一块，直接比对会整张错位。请切回建对照时的画板再点「比对变化」，或在当前画板「重建处理前对照」。";
        return pfReturn(res);
      }
    }

    // v11.106: 传 0(或非正) ⇒ 自动对齐对照图 ppi; 传正数则按调用方的值(留个手动口子)
    var sc = Number(scalePct);
    if (!(sc > 0)) sc = pfDiffAutoScale(ab);
    if (sc < 60) sc = 60;
    if (sc > 600) sc = 600;

    // 记下所有顶层图层的可见性 + 对照图透明度(默认 50%, 半透明图没法跟实色版面比)
    var lys = doc.layers, ln = lys.length;
    for (var li = 0; li < ln; li++) {
      var ly = lys[li], v = true;
      try { v = (ly.visible !== false); } catch (e6) { v = true; }
      vis.push({ ly: ly, v: v });
    }
    try { lock0 = (snapLy.locked === true); } catch (e7a) { lock0 = false; }
    if (lock0) { try { snapLy.locked = false; } catch (e7b) {} }
    try { op0 = Number(ras.opacity); } catch (e7) { op0 = 100; }
    try { ras.opacity = 100; } catch (e8) {}

    var tmp = Folder.temp;
    var pA = tmp.fsName + "/pf_diff_cur.png";
    var pB = tmp.fsName + "/pf_diff_ref.png";

    // A: 当前版面 —— 藏掉对照层, **还要藏掉上一次画的红框层**。
    //   ⚠ 这个坑很隐蔽：差异层在上一次是可见的, 只藏对照层的话, A 图里会带着一堆红框、
    //     B 图里没有 ⇒ 每跑一次, 上一次的红框就被当成"变化"再圈一遍, 越滚越多。
    try { snapLy.visible = false; } catch (e9) {}
    try {
      var dly = pfDiffFindLayer(doc);
      if (dly) dly.visible = false;
    } catch (e9b) {}
    pfDiffExportOne(doc, pA, sc);

    // B: 对照图本身 —— 其它顶层图层全藏, 只留对照层
    for (var j = 0; j < vis.length; j++) { try { vis[j].ly.visible = false; } catch (e10) {} }
    try { snapLy.visible = true; } catch (e11) {}
    pfDiffExportOne(doc, pB, sc);

    restore();

    res.ok = true;
    res.a = pA;
    res.b = pB;
    res.rect = ab;          // [l, t, r, b] —— 面板用它把像素坐标换算回文档坐标
    res.scale = sc;
    res.artboard = abIdx + 1;
  } catch (err) {
    restore();
    res.ok = false;
    res.error = "导出对照图失败：" + String(err);
  }
  return pfReturn(res);
}

// 第 2 步：面板算完差异, 把红框交回来画。
//   listStr 形如 "left,top,width,height;left,top,width,height"(文档坐标 pt)。
//   每次重画都会**先删掉旧的差异层** —— 可反复点, 不留残影。
function pfDiffFindLayer(doc) {
  var lys = null, n = 0;
  try { lys = doc.layers; n = lys.length; } catch (e0) { return null; }
  for (var i = 0; i < n; i++) {
    var nm = "";
    try { nm = lys[i].name; } catch (e1) {}
    if (nm === PF_DIFF_LAYER) return lys[i];
  }
  return null;
}

function pfDiffDraw(listStr) {
  var res = { ok: false, count: 0 };
  try {
    if (app.documents.length === 0) { res.error = "当前没有打开的文档。"; return pfReturn(res); }
    var doc = app.activeDocument;

    var old = pfDiffFindLayer(doc);
    if (old) { try { old.locked = false; } catch (e2) {} try { old.remove(); } catch (e3) {} }

    var parts = String(listStr === undefined || listStr === null ? "" : listStr).split(";");
    var made = 0, ly = null;

    for (var p = 0; p < parts.length; p++) {
      var q = String(parts[p]).split(",");
      if (q.length < 4) continue;
      var L = Number(q[0]), T = Number(q[1]), W = Number(q[2]), H = Number(q[3]);
      if (!(W > 0) || !(H > 0)) continue;
      if (!ly) {
        ly = doc.layers.add();
        ly.name = PF_DIFF_LAYER;
        try { ly.zOrder(ZOrderMethod.BRINGTOFRONT); } catch (e4) {}
      }
      var r = ly.pathItems.rectangle(T, L, W, H);
      r.filled = false;
      r.stroked = true;
      r.strokeWidth = 1.5;
      try {
        var c = new CMYKColor();
        c.cyan = 0; c.magenta = 100; c.yellow = 100; c.black = 0;
        r.strokeColor = c;
      } catch (e5) {}
      made++;
    }
    if (ly) { try { ly.printable = false; } catch (e6) {} }

    res.ok = true;
    res.count = made;
    res.message = made > 0
      ? "已圈出 " + made + " 处变化(图层「" + PF_DIFF_LAYER + "」)。"
    : "没有发现变化。";
  } catch (err) {
    res.ok = false;
    res.error = "画红框失败：" + String(err);
  }
  return pfReturn(res);
}

function pfSnapFind(doc) {
  function find(lyrs, d) {
    if (d > 8) return null;
    var n = 0;
    try { n = lyrs.length; } catch (e0) { return null; }
    for (var i = 0; i < n; i++) {
      var ly = lyrs[i];
      if (pfIsSnapLayer(ly)) return ly;
      var hit = null;
      try { hit = find(ly.layers, d + 1); } catch (e1) { hit = null; }
      if (hit) return hit;
    }
    return null;
  }
  try { return find(doc.layers, 0); } catch (e2) { return null; }
}

// 只读扫描：卡片据此显示「未建 / 已建 + 透明度 + 尺寸」。
//   刻意只读**第一张**栅格图元的 opacity —— 正常情况下层里就一张; 多于一张说明用户手动
//   动过, 卡片只报第一张的数, 不猜。
function pfSnapScan(doc) {
  var out = { exists: 0, opacity: 0, rasters: 0, wmm: 0, hmm: 0 };
  var ly = pfSnapFind(doc);
  if (!ly) return out;
  out.exists = 1;
  try {
    var its = ly.pageItems, n = its.length;
    for (var i = 0; i < n; i++) {
      var it = its[i], tn = "";
      try { tn = it.typename; } catch (e1) { continue; }
      if (tn !== "RasterItem") continue;
      out.rasters++;
      if (out.rasters === 1) {
        try { out.opacity = Math.round(Number(it.opacity)); } catch (e2) {}
        try {
          var b = it.geometricBounds;
          out.wmm = pfRound((b[2] - b[0]) / MMPT);
          out.hmm = pfRound((b[1] - b[3]) / MMPT);
        } catch (e3) {}
      }
    }
  } catch (e4) { out.rasters = -1; }   // -1 = 层在但读不到内容
  return out;
}

// 收集当前画板范围内的可见生产对象。
//   v12.93(性能): 原实现先把 doc.pageItems 整份枚举一遍(含组内/复合路径内的全部嵌套对象、
//     隐藏层、辅助层)再筛掉 parent 不是 Layer 的绝大多数项 —— 几万路径的包装稿上, 光是
//     枚举这一整份集合就慢。改为自顶向下走图层树, 只读每层的 ly.pageItems(顶层项):
//       · 隐藏层(visible===false)整支剪掉 —— 该层及其子层里的一切对象在原 pfSnapVisible
//         的"沿 parent 链向上判层可见"口径下本来就全部不入镜;
//       · 辅助层(对照层)整支跳过 —— 原口径只判 it.layer 自身, 这里把它的子层也一并跳过,
//         方向是"更严格"的等价(对照层由本插件建, 层里只有一张栅格, 不存在子层);
//       · 子图层单独递归(ly.pageItems 不含子图层内容), 先子层后本层对象 —— 与 walkLayer
//         同序(子层在上), 叠序口径见 pfSnapBuild 的复制循环;
//       · 顶层对象自身 hidden 仍然要判(可见层里也能藏单个对象)。
//     层可见性读不到时按可见处理(与原 pfSnapVisible 里 try/catch 放行同口径)。
function pfSnapCollect(doc, area) {
  var out = [];
  function take(items) {
    var n = 0, i, it, b, hid;
    try { n = items.length; } catch (eN) { return; }
    for (i = 0; i < n; i++) {
      it = items[i];
      try {
        if (!it.parent || it.parent.typename !== "Layer") continue;
        hid = false;
        try { hid = (it.hidden === true); } catch (eH) { hid = false; }
        if (hid) continue;
        if (it.typename === "PathItem" && it.guides) continue;
        b = it.visibleBounds;
        if (!b || b.length < 4) continue;
        if (!isFinite(b[0]) || !isFinite(b[1]) || !isFinite(b[2]) || !isFinite(b[3])) continue;
        // area / b 都是 [left, top, right, bottom], AI 里 top > bottom
        if (b[2] < area[0] || b[0] > area[2]) continue;   // 完全在左 / 右
        if (b[1] < area[3] || b[3] > area[1]) continue;   // 完全在下 / 上
        out.push(it);
      } catch (e1) {}
    }
  }
  function walkLayer(ly) {
    if (!ly) return;
    if (pfIsAuxLayer(ly)) return;          // 对照层自己永不入镜
    var vis = true;
    try { vis = (ly.visible !== false); } catch (eLv) { vis = true; }
    if (!vis) return;                      // 隐藏层整支跳过
    try {
      var subs = ly.layers, sLim = subs.length;
      for (var si = 0; si < sLim; si++) walkLayer(subs[si]);
    } catch (eLs) {}
    try { take(ly.pageItems); } catch (eP) {}
  }
  try {
    var tops = doc.layers, tLim = tops.length;
    for (var ti = 0; ti < tLim; ti++) walkLayer(tops[ti]);
  } catch (eTop) {}
  return out;
}

// 复制单个对象进临时组 —— 复制前后**成对**恢复对象与其父链图层的锁定状态。
//   AI 里锁定对象/锁定图层上的对象 duplicate() 会抛; 不临时解锁就复制不出完整的一份,
//   而"复制完忘了锁回去"会把用户的生产稿解锁, 属于不可接受的副作用。
function pfSnapDup(item, targetGroup) {
  var itemLocked = false, layerStates = [], cur = null;
  try {
    cur = item.parent;
    while (cur && cur.typename === "Layer") {
      layerStates.push({ ly: cur, locked: cur.locked });
      if (cur.locked) cur.locked = false;
      cur = cur.parent;
    }
    try { itemLocked = item.locked; } catch (eL) { itemLocked = false; }
    if (itemLocked) item.locked = false;
    var dup = item.duplicate(targetGroup, ElementPlacement.PLACEATBEGINNING);
    if (!dup) throw new Error("对象复制失败");
    return dup;
  } finally {
    try { item.locked = itemLocked; } catch (e1) {}
    for (var i = layerStates.length - 1; i >= 0; i--) {
      try { layerStates[i].ly.locked = layerStates[i].locked; } catch (e2) {}
    }
  }
}

// 栅格结果是否仍覆盖画板范围(容差 pt) —— 防"宿主换了坐标基准"却静默产出错位对照。
function pfSnapBoundsMatch(img, area, tol) {
  try {
    var b = img.geometricBounds;
    return Math.abs(b[0] - area[0]) <= tol &&
      Math.abs(b[1] - area[1]) <= tol &&
      Math.abs(b[2] - area[2]) <= tol &&
      Math.abs(b[3] - area[3]) <= tol;
  } catch (e) {
    return false;
  }
}

// 建立/重建对照层。
//   opacityPct: 5~95, 越界夹紧, NaN 回落默认 50。
//   v13.02: 改成"先建新层 → 核验通过 → 再删旧层并改名" —— 原先是先删旧层再建, 后面任一步
//     失败旧基准图就已经没了(报错却写"原稿未改动")。现在中途失败旧层原样保留; 只有旧层删不掉
//     时才报错并清掉新层(旧层仍在, 绝不出现两张对照层)。
function pfSnapBuild(opacityPct) {
  var res = { ok: false };
  var doc = null, ly = null, temp = null, originalLayer = null, rebuilt = 0;
  try {
    if (app.documents.length === 0) {
      res.error = "当前没有打开的文档，请先打开一个 AI 文件。";
      return pfReturn(res);
    }
    doc = app.activeDocument;

    // 透明度：先判 NaN(Number("abc") 是 NaN, 而 NaN 的任何比较都是 false, 夹紧不会生效)
    var op = Number(opacityPct);
    if (isNaN(op)) op = PF_SNAP_OP_DEF;
    if (op < PF_SNAP_OP_MIN) op = PF_SNAP_OP_MIN;
    if (op > PF_SNAP_OP_MAX) op = PF_SNAP_OP_MAX;
    op = Math.round(op);

    // 当前画板 + 四周外扩
    var abIdx = 0;
    try { abIdx = doc.artboards.getActiveArtboardIndex(); } catch (eAB) { abIdx = 0; }
    var ab = doc.artboards[abIdx].artboardRect;   // [l, t, r, b]
    var pad = PF_SNAP_PAD_MM * MMPT;
    var area = [ab[0] - pad, ab[1] + pad, ab[2] + pad, ab[3] - pad];
    if (!(area[2] > area[0]) || !(area[1] > area[3])) {
      throw new Error("当前画板范围异常(宽或高为 0)，未建立对照层。");
    }

    var src = pfSnapCollect(doc, area);
    if (src.length === 0) {
      throw new Error("当前画板没有可见内容，未建立对照层。");
    }

    // 旧层先记着, 不急着删(见函数头 v13.02 说明): 新层建好、核验通过之后才动它。
    var old = pfSnapFind(doc);

    originalLayer = doc.activeLayer;
    ly = doc.layers.add();
    // 先用临时名：中途失败不会留下一个"叫对照层"的半成品; 最后一步才改名成 PF_SNAP_NAME。
    ly.name = PF_SNAP_TMP_NAME;
    ly.locked = false;
    ly.visible = true;
    ly.zOrder(ZOrderMethod.BRINGTOFRONT);

    temp = ly.groupItems.add();
    temp.name = "处理前栅格临时源";

    // 从后往前复制并 PLACEATBEGINNING: src 由 pfSnapCollect 按"上层图层的在前、同层靠前的在前"
    // 顺序收集, 倒着复制后先复制的在底 —— 前后关系与画面一致(不改视觉顺序是"原稿不动"的一部分)。
    for (var i = src.length - 1; i >= 0; i--) pfSnapDup(src[i], temp);
    if (temp.pageItems.length === 0) {
      throw new Error("对照层临时源复制为空，已停止(原稿与旧对照层均未改动)。");
    }

    var opt = new RasterizeOptions();
    // v11.111(性能): 栅格化分辨率加**像素上限**。
    //   ⚠ 对照图的用途是"肉眼套对错位", 200ppi 和 300ppi 在面板上看不出差别;
    //     真正影响判断的是那张图在不在、位置准不准, 不是 ppi 有多高。
    var reso = PF_SNAP_RESO;
    var wptS = area[2] - area[0], hptS = area[1] - area[3];
    if (wptS > 0 && hptS > 0) {
      var pxS = (wptS / 72 * reso) * (hptS / 72 * reso);
      if (pxS > PF_SNAP_MAX_PX) reso = reso * Math.sqrt(PF_SNAP_MAX_PX / pxS);
    }
    opt.resolution = Math.round(reso);
    opt.antiAliasingMethod = AntiAliasingMethod.ARTOPTIMIZED;
    // v11.90(拍定 A): 透明底。顶层半透明若用白底, 等于给整版蒙一层 50% 白雾,
    //   纸白与图形一起被冲淡 ⇒ 看到"颜色变浅"分不清是稿子改了还是白雾造成的。
    opt.transparency = true;
    opt.backgroundBlack = false;
    opt.convertSpotColors = false;   // 对照图只用于套对, 不改生产专色定义
    opt.convertTextToOutlines = false;
    opt.includeLayers = true;
    opt.clippingMask = false;
    opt.padding = 0;

    var img = doc.rasterize(temp, area, opt);
    temp = null;   // rasterize 成功后临时源已被消费, 不要再 remove
    if (!img || img.typename !== "RasterItem") {
      throw new Error("Illustrator 栅格化未返回有效 RasterItem。");
    }
    img.move(ly, ElementPlacement.PLACEATEND);
    img.name = PF_SNAP_RT_NAME;
    img.note = PF_SNAP_TAG;   // 保持 item.note 纯 tag 不动(「自动制版」跨面板靠它识别); 画板坐标改记到图层 note 上
    try { ly.note = "pf-snap-ab:" + ab[0] + "," + ab[1] + "," + ab[2] + "," + ab[3]; } catch (eLN) {}
    img.opacity = op;

    // 位置核验：clipBounds 本身就是画板坐标基准, 不该被二次缩放/位移。
    if (!pfSnapBoundsMatch(img, area, 0.5)) {
      throw new Error("栅格结果与当前画板范围不一致，未通过位置核验(原稿与旧对照层均未改动)。");
    }

    // v13.02: 新基准图已就绪并通过核验 —— 现在才删旧层(删不掉就抛, 由 catch 清掉新层, 旧层原样保留)。
    if (old) {
      var oldLock = false;
      try { oldLock = (old.locked === true); } catch (eOL0) {}
      try { if (oldLock) old.locked = false; } catch (eOL) {}
      try { old.remove(); rebuilt = 1; } catch (eOR) {
        try { if (oldLock) old.locked = true; } catch (eOL2) {}
        throw new Error("旧对照层删除失败(可能被其他对象锁定或正在使用)，请在图层面板里手动删除后重试。");
      }
    }

    // 定名 + 置顶 + 锁定 + 不打印。顺序在最后：锁定后再 move/add 会抛。
    //   三步都包 try: 旧层已删, 这里再抛出去 catch 会把新层也清掉 ⇒ 两头落空;
    //   新层和图都已在, 属性设置失败不该把整次重建判死。
    ly.name = PF_SNAP_NAME;
    try { ly.zOrder(ZOrderMethod.BRINGTOFRONT); } catch (eZ2) {}
    try { ly.printable = false; } catch (eP2) {}
    try { ly.locked = true; } catch (eL2) {}

    res.ok = true;
    res.opacity = op;
    res.count = src.length;
    res.rebuilt = rebuilt;
    res.wmm = pfRound((area[2] - area[0]) / MMPT);
    res.hmm = pfRound((area[1] - area[3]) / MMPT);
    res.artboard = abIdx + 1;
  } catch (err) {
    // 失败就把半成品清掉 —— 留一层空图层比失败更糟(下次会判"已存在")。
    if (temp) { try { temp.remove(); } catch (e1) {} }
    if (ly) { try { ly.locked = false; ly.remove(); } catch (e2) {} }
    res.ok = false;
    res.error = String(err && err.message ? err.message : err);
  } finally {
    if (doc && originalLayer) {
      try { doc.activeLayer = originalLayer; } catch (e3) {}
    }
  }
  return pfReturn(res);
}

// ============================================================
// v13.03: 保存 PDF 副本(顶栏保存键)
//   流程：把磁盘上的原 AI 复制为同目录临时副本 → 打开副本 → 按需嵌入链接图
//         → 按需转曲可见文字 → 套用 PDF 预设另存 → 关闭副本并删掉临时文件。
//   原 AI 文档全程不动；有未保存修改时先要求保存，避免 PDF 与当前画面对不上。
//   v13.34 起目标文件名始终按磁盘占用自动取最小可用序号(转曲1、转曲2…)，不存在同名覆盖确认。
//   v13.37: 保存全程静默(userInteractionLevel=DONTDISPLAYALERTS)，结束/异常都会恢复原交互级别。
var PF_PDF_PRESET_DEF = "PDF1.4 平均300  灰度单色无";

function pfPdfPresets() {
  var res = { ok: false };
  try {
    var list = [], i, s = "";
    try {
      var raw = app.PDFPresetsList;
      for (i = 0; i < raw.length; i++) {
        s = String(raw[i]);
        if (s) list.push(s);
      }
    } catch (eList) {}
    res.ok = true;
    res.list = list;
    res.def = PF_PDF_PRESET_DEF;
  } catch (e) {
    res.ok = false;
    res.error = "读取 PDF 预设列表失败：" + String(e);
  }
  return pfReturn(res);
}

// v13.24: 保存 PDF 的符号源文字检查 —— 与 pfOutlineAll 一样下钻符号定义源，同一符号只查一次
function pfWalkSymTextFrames(container, depth, seenSrcs, fnTf) {
  if (depth > 8) return;
  var kids = null;
  try { kids = container.pageItems; } catch (eW1) { return; }
  if (!kids) return;
  for (var i = 0; i < kids.length; i++) {
    var it = kids[i], tn = "";
    try { tn = it.typename; } catch (eW2) {}
    if (tn === "TextFrame") {
      fnTf(it);
    } else if (tn === "GroupItem") {
      pfWalkSymTextFrames(it, depth + 1, seenSrcs, fnTf);
    } else if (tn === "SymbolItem") {
      var src = null;
      try { src = pfSymSource(it); } catch (eW3) {}
      if (!src || !src.pageItems) continue;
      var dupSrc = false;
      for (var j = 0; j < seenSrcs.length; j++) {
        if (seenSrcs[j] === src) { dupSrc = true; break; }
      }
      if (dupSrc) continue;
      seenSrcs.push(src);
      pfWalkSymTextFrames(src, depth + 1, seenSrcs, fnTf);
    }
  }
}
// v13.35: 读取文本框字体信息 —— 收集该框用到的全部真实字体名(names 去重)与首字体名(name)。
//   跳过换行符 \r / \n(末尾段落标记常带默认字体，曾被误判成多字体混排)；
//   正常中英混排不再当作异常跳过：names 里每个字体名都会参与缺字检查，字体齐全就不提醒；
//   只有字体名真读不出来(unreadable)才标 unreadable，提示「缺字体未查全」由人工确认。
//   ⚠ 本函数须保持自包含(回归脚本按区间抽取单函数运行)。
function pfTfFontInfo(tf) {
  var info = { empty: false, name: "", names: [], mixed: false, unreadable: false };
  if (!tf) { info.empty = true; return info; }
  var rawStr = "", rawLen = -1;
  try {
    var c = tf.contents;
    if (typeof c === "string") { rawStr = c; rawLen = c.length; }
    else if (c && typeof c.length === "number") { rawLen = c.length; try { rawStr = String(c); } catch (eS) {} }
  } catch (eC) {}
  if (rawLen === 0) { info.empty = true; return info; }
  var chars = null, n = 0;
  try { chars = tf.characters; n = chars.length; } catch (eCh) {}
  if (rawLen < 0 && n === 0 && typeof rawStr === "undefined") { /* 走下方 textRange 兜底 */ }
  var hadErr = false, seenL = {};
  if (n > 0) {
    for (var i = 0; i < n; i++) {
      if (rawStr && i < rawStr.length) {
        var ch = rawStr.charAt(i);
        if (ch === "\r" || ch === "\n") continue;
      }
      var fn = "";
      try { fn = chars[i].characterAttributes.textFont.name; }
      catch (eFi) { hadErr = true; continue; }
      if (fn && !seenL[fn]) { seenL[fn] = true; info.names.push(fn); }
    }
  }
  // characters 缺失/为空(或全部被跳过)时的兜底：读 textRange 首字体名(兼容旧 mock 与纯回车框)
  if (!info.names.length) {
    var fnR = "";
    try { fnR = tf.textRange.characterAttributes.textFont.name; } catch (eTR) { fnR = ""; }
    if (fnR) { info.names.push(fnR); hadErr = false; }
  }
  if (!info.names.length) info.unreadable = true;
  else if (hadErr) info.unreadable = true;
  info.name = info.names.length ? info.names[0] : "";
  info.mixed = (info.names.length > 1);
  return info;
}
function pfEachSymbolTextFrame(doc, fnTf) {
  var sis = null, seenSrcs = [];
  try { sis = doc.symbolItems; } catch (eSY0) {}
  if (!sis) return;
  for (var i = 0; i < sis.length; i++) {
    var src = null;
    try { src = pfSymSource(sis[i]); } catch (eSY1) {}
    if (!src || !src.pageItems) continue;
    var dupSrc = false;
    for (var j = 0; j < seenSrcs.length; j++) {
      if (seenSrcs[j] === src) { dupSrc = true; break; }
    }
    if (dupSrc) continue;
    seenSrcs.push(src);
    pfWalkSymTextFrames(src, 0, seenSrcs, fnTf);
  }
}
function pfCountSymbolTextFrames(doc) {
  var n = 0;
  pfEachSymbolTextFrame(doc, function (tf) {
    var hasG = true;
    try {
      if (tf && typeof tf.contents === "string") hasG = (tf.contents.replace(/[ \t\r\n\f\u00a0\u3000]/g, "").length > 0);
    } catch (eSG) { hasG = true; }
    if (hasG) n++;
  });
  return n;
}

// v13.17: 保存 PDF 转曲前的风险检查 —— 与一键转曲同一套判据；
//   v13.19: 保存时隐藏文字也会一并转曲，所以全部文本框都查(不再跳过 hidden)。
//   v13.24: 一并下钻符号定义源里的文字；混合字体单独计数，供面板提示人工确认。
function pfSaveOutlineRisk(doc) {
  var r = { missing: 0, names: [], hiddenMissing: 0, overflow: 0, failed: 0, mixed: 0 };
  var canMiss = false;
  try {
    pfEnsureFonts();
    canMiss = (__pfProbeOn || (typeof __pfSysFontsReady !== "undefined" && __pfSysFontsReady));
  } catch (eSRO0) {}
  var seen = {};
  function riskTf(tf) {
    if (!tf) return;
    var fiS = pfTfFontInfo(tf);
    if (fiS.empty) return;
    if (canMiss) {
      if (fiS.unreadable) r.mixed++;
      var rNames = fiS.names || (fiS.name ? [fiS.name] : []);
      for (var rni = 0; rni < rNames.length; rni++) {
        var fn = rNames[rni];
        if (fn && pfIsFontMissing(fn) && !seen[fn]) {
          seen[fn] = true;
          r.missing++;
          if (r.names.length < 6) r.names.push(fn);
        }
      }
    }
    try {
      var ovi = pfOversetInfo(tf);
      if (ovi === null) r.failed++;
      else if (ovi && ovi.over) r.overflow++;
    } catch (eSRO4) { r.failed++; }
  }
  var tfs = null;
  try { tfs = doc.textFrames; } catch (eSRO1) {}
  if (tfs) {
    for (var i = 0; i < tfs.length; i++) riskTf(tfs[i]);
  }
  try { pfEachSymbolTextFrame(doc, riskTf); } catch (eSRO5) {}
  return r;
}

// v13.19: 保存 PDF 图片嵌入前的丢失链接检查 —— 全部链接图(含隐藏)，file.exists 明确为 false 才算丢失。
function pfSaveEmbedRisk(doc) {
  var r = { missing: 0, names: [] };
  var pls = null;
  try { pls = doc.placedItems; } catch (eSER0) {}
  if (!pls) return r;
  for (var i = 0; i < pls.length; i++) {
    var it = pls[i], isMiss = false;
    try { if (it.file && it.file.exists === false) isMiss = true; } catch (eSER1) {}
    if (!isMiss) continue;
    r.missing++;
    if (r.names.length < 6) {
      var nm = "";
      try { nm = String(it.name || ""); } catch (eSER2) {}
      if (!nm) { try { nm = String(it.file.fsName || ""); } catch (eSER3) {} }
      if (!nm) nm = "(链接图" + (i + 1) + ")";
      r.names.push(nm);
    }
  }
  return r;
}

// v13.34: 文件名统一在宿主侧按磁盘占用计算 —— 「原文件名 + 空格 + 转曲N.pdf」或「未转曲N.pdf」。
//   勾了文字转曲用「转曲N」，没勾用「未转曲N」；序号从 1 起找目标目录里尚未占用的最小号，
//   取消弹窗或预览不占号，保存真正落盘后才生成文件、下次自然递增到 2、3……
function pfSavePdfResolveTarget(doOutline, loc) {
  var r = { ok: false };
  if (app.documents.length === 0) { r.error = "当前没有打开的文档，请先打开一个 AI 文件。"; return r; }
  var doc = app.activeDocument, srcFile = null;
  try { srcFile = doc.fullName; } catch (eFn) {}
  if (!srcFile || !srcFile.fsName) { r.error = "当前文档还没保存为 AI 文件，请先保存后再试。"; return r; }
  var srcPath = String(srcFile.fsName);
  var slash = Math.max(srcPath.lastIndexOf("/"), srcPath.lastIndexOf("\\"));
  if (slash < 0) { r.error = "无法确定文件所在文件夹。"; return r; }
  var parentPath = srcPath.substring(0, slash + 1);
  var baseName = srcPath.substring(slash + 1);
  var dot = baseName.lastIndexOf(".");
  if (dot > 0) baseName = baseName.substring(0, dot);
  var destPath = parentPath, destLabel = "AI 同目录";
  if (String(loc || "same") === "desktop") {
    var desk = null;
    try { desk = Folder.desktop; } catch (eDesk) {}
    var deskPath = "";
    try { if (desk && desk.exists) deskPath = String(desk.fsName || ""); } catch (eDeskF) {}
    if (!deskPath) { r.error = "找不到桌面文件夹，请在保存 PDF 里改用「AI 同目录」。"; return r; }
    if (!/[\\\/]$/.test(deskPath)) deskPath += "/";
    destPath = deskPath;
    destLabel = "桌面";
  }
  var tag = (doOutline === true) ? "转曲" : "未转曲";
  var prefix = baseName + " " + tag;
  var n = 9999, outName = prefix + n + ".pdf";
  for (var k = 1; k <= 9999; k++) {
    var cand = prefix + k + ".pdf";
    var ex = false;
    try { ex = (new File(destPath + cand)).exists === true; } catch (eEx) { ex = false; }
    if (!ex) { n = k; outName = cand; break; }
  }
  r.ok = true;
  r.baseName = baseName;
  r.tag = tag;
  r.n = n;
  r.name = outName;
  r.outPath = destPath + outName;
  r.destPath = destPath;
  r.parentPath = parentPath;
  r.srcPath = srcPath;
  r.loc = (destLabel === "桌面") ? "desktop" : "same";
  r.locLabel = destLabel;
  return r;
}

function pfSavePdfPreviewName(doOutline, loc) {
  return pfReturn(pfSavePdfResolveTarget(doOutline, loc));
}

function pfSavePdfCopy(doOutline, doEmbed, preset, overwrite, openAfter, loc, allowOutlineRisk, allowEmbedRisk) {
  var res = { ok: false };
  var dup = null, orig = null, tmpFile = null;
  try {
    if (app.documents.length === 0) {
      res.error = "当前没有打开的文档，请先打开一个 AI 文件。";
      return pfReturn(res);
    }
    orig = app.activeDocument;
    if (orig.saved === false) {
      res.error = "当前 AI 文件有未保存的修改，请先按 Ctrl+S 保存后再点保存 PDF。";
      return pfReturn(res);
    }
    var tgt = pfSavePdfResolveTarget(doOutline, loc);
    if (!tgt.ok) {
      res.error = tgt.error || "无法确定 PDF 保存位置。";
      return pfReturn(res);
    }
    var srcPath = tgt.srcPath;
    var parentPath = tgt.parentPath;
    var destPath = tgt.destPath;
    var destLabel = tgt.locLabel;
    var outName = tgt.name;
    var outPath = tgt.outPath;
    var outFile = new File(outPath);

    // 预设先校验：找不到就不复制文档、不留下半成品。
    var wantPreset = String(preset || "");
    if (wantPreset) {
      var foundPreset = false;
      try {
        var plist = app.PDFPresetsList;
        for (var pi = 0; pi < plist.length; pi++) {
          if (String(plist[pi]) === wantPreset) { foundPreset = true; break; }
        }
      } catch (ePl) {}
      if (!foundPreset) {
        res.error = "找不到 PDF 预设「" + wantPreset + "」，请在保存弹窗里重新选择 PDF 预设。";
        return pfReturn(res);
      }
    }

    // v13.20: 转曲缺字体 / 文本溢出 + 图片丢失链接合并为一次检查，命中任意一项都返回 needSaveGuard，
    //   由面板弹一个合并的倒计时确认框，把所有待处理项一次列清；确认后带两个 allow 标志再次进入直接保存。
    var olRisk = { missing: 0, names: [], hiddenMissing: 0, overflow: 0, failed: 0, mixed: 0 };
    var embRisk = { missing: 0, names: [] };
    if (doOutline === true && allowOutlineRisk !== true) {
      olRisk = pfSaveOutlineRisk(orig);
    }
    if (doEmbed === true && allowEmbedRisk !== true) {
      embRisk = pfSaveEmbedRisk(orig);
    }
    if (olRisk.missing > 0 || olRisk.mixed > 0 || olRisk.overflow > 0 || olRisk.failed > 0 || embRisk.missing > 0) {
      res.needSaveGuard = true;
      res.risks = olRisk;
      res.embedRisks = embRisk;
      res.outPath = outPath;
      res.name = outName;
      res.locLabel = destLabel;
      res.message = "检测到缺字体、混合字体、文本溢出或图片链接丢失，未直接保存。";
      return pfReturn(res);
    }
    // v13.37: 目标文件名始终按磁盘占用取当前最小可用序号(转曲1、转曲2…)，不会撞上已有 PDF，
    //   「同名覆盖」确认及相关 needConfirm / targetExists 逻辑已删除；overwrite 参数仅为兼容旧调用保留，不再生效。

    // v13.37: 保存主流程全程静默 —— 复制副本、打开副本、嵌图、转曲、另存 PDF 期间不弹 Illustrator 自带对话框/警告
    var uiPrevMain = null, uiQuietMain = false;
    try { uiPrevMain = app.userInteractionLevel; } catch (eUiM0) {}
    try {
      app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;
      uiQuietMain = true;
    } catch (eUiM1) {}

    // Illustrator 的 Document 没有 duplicate 方法；优先在原文件夹里复制一份临时 AI，
    //   打开副本去嵌入/转曲/另存，原文档与磁盘上的原 AI 都不动。
    //   v13.24: 原文件夹只读时依次退到目标位置、系统临时目录，避免「选桌面保存」直接失败。
    var tmpCandidates = [parentPath];
    if (destPath && destPath !== parentPath) tmpCandidates.push(destPath);
    try {
      var sysTmp = Folder.temp;
      if (sysTmp && sysTmp.fsName) {
        var sysTmpPath = String(sysTmp.fsName);
        if (!/[\\\/]$/.test(sysTmpPath)) sysTmpPath += "/";
        if (tmpCandidates.join("\n").indexOf(sysTmpPath) < 0) tmpCandidates.push(sysTmpPath);
      }
    } catch (eTmpDir) {}
    var tmpName = "pf_save_tmp_" + (new Date().getTime()) + ".ai";
    var copied = false;
    for (var tc = 0; tc < tmpCandidates.length; tc++) {
      tmpFile = new File(tmpCandidates[tc] + tmpName);
      try { copied = (new File(srcPath)).copy(tmpFile.fsName); } catch (eCp) { copied = false; }
      if (copied && tmpFile.exists) break;
      copied = false;
      try { if (tmpFile && tmpFile.exists) tmpFile.remove(); } catch (eTmpRm) {}
      tmpFile = null;
    }
    if (!copied || !tmpFile) {
      throw new Error("无法在原文件夹、目标位置或系统临时目录创建临时副本，请检查文件夹写入权限。");
    }
    dup = app.open(tmpFile);
    if (!dup) throw new Error("打开临时副本失败。");
    try { app.activeDocument = dup; } catch (eAct) {}

    var beforeLinks = 0, beforeTexts = 0, beforeSymTexts = 0, embedSkipped = 0, embedErr = "";
    // v13.35: 只数含非空白字符的文本框(contents 读不到的兼容旧模拟器按有字计)——空文本框转不出轮廓也不产生印刷内容
    function countGlyphFrames(list) {
      if (!list) return 0;
      var n = 0;
      for (var gi = 0; gi < list.length; gi++) {
        var hasG = true;
        try {
          if (list[gi] && typeof list[gi].contents === "string") {
            hasG = (list[gi].contents.replace(/[ \t\r\n\f\u00a0\u3000]/g, "").length > 0);
          }
        } catch (eCG) { hasG = true; }
        if (hasG) n++;
      }
      return n;
    }
    try { beforeLinks = dup.placedItems.length; } catch (eBl) {}

    if (doEmbed === true) {
      try { pfEmbedAll(); } catch (eEmb) { embedErr = String(eEmb && eEmb.message ? eEmb.message : eEmb); }
      // v13.24: 区分「链接图丢失」与「图片存在但嵌入失败」—— 后者即便用户确认跳过丢失图也不能放行
      var leftLive = 0, leftMissing = 0;
      try {
        var lps = dup.placedItems;
        for (var li = 0; li < lps.length; li++) {
          var lit = lps[li], litMissing = false;
          try { if (lit.file && lit.file.exists === false) litMissing = true; } catch (eLp) {}
          if (litMissing) leftMissing++; else leftLive++;
        }
      } catch (eLl) {}
      if (leftLive > 0) {
        throw new Error("嵌入图片未完成：仍有 " + leftLive + " 张链接图存在但未能嵌入" +
          (embedErr ? "(" + embedErr + ")" : "") + "，已取消保存。");
      }
      if (leftMissing > 0) {
        if (allowEmbedRisk === true) embedSkipped = leftMissing;
        else throw new Error("嵌入图片未完成：仍有 " + leftMissing + " 张链接图未能嵌入，已取消保存。");
      }
    }

    if (doOutline === true) {
      try { beforeTexts = countGlyphFrames(dup.textFrames); } catch (eBt) {}
      try { beforeSymTexts = pfCountSymbolTextFrames(dup); } catch (eBs) {}
      // v13.19: 隐藏文字也要转曲 —— pfOutlineAll(true, true) 会临时显形/解锁，转完自动复原可见性
      var olOk = true, olFailed = 0, olErr = "";
      try {
        // v13.36: 第 3 参 true 直接拿结果对象 —— ExtendScript 无内置 JSON，原 JSON.parse 写法必抛异常被误报「转曲调用异常」
        var olObj = pfOutlineAll(true, true, true);
        if (olObj) {
          olOk = (olObj.ok !== false);
          olFailed = parseInt(olObj.failed, 10) || 0;
          olErr = olObj.error ? String(olObj.error) : "";
        }
      } catch (eOl) { olOk = false; olErr = "转曲调用异常"; }
      if (!olOk) {
        throw new Error("文字转曲中断(" + (olErr || "转曲过程异常") + ")，已取消保存。");
      }
      var leftText = 0, leftSymText = 0;
      try { leftText = countGlyphFrames(dup.textFrames); } catch (eTf) {}
      // 符号定义源内的非空文字也确认已转曲，空文本框不计入拦截
      try { leftSymText = pfCountSymbolTextFrames(dup); } catch (eTs) {}
      if (leftText + leftSymText > 0) {
        throw new Error("文字转曲未完成，仍有 " + (leftText + leftSymText) + " 个文本框未转曲" +
          (olFailed > 0 ? "(转曲失败 " + olFailed + " 个)" : "") + "，已取消保存。");
      }
    }

    var opt = new PDFSaveOptions();
    if (wantPreset) opt.pDFPreset = wantPreset;
    // 与「存储 Adobe PDF」当前默认一致：保留 Illustrator 编辑功能、嵌入页面缩略图、
    //   不优化快速 Web 查看；不通过 viewAfterSaving 打开(那是系统默认阅读器)，
    //   勾选「用AI打开」时在保存并清理完成后由下方 app.open 用 Illustrator 打开。
    try { opt.preserveEditability = true; } catch (ePe) {}
    try { opt.generateThumbnails = true; } catch (eGt) {}
    try { opt.optimization = false; } catch (eOp) {}
    try { opt.viewAfterSaving = false; } catch (eVs) {}
    dup.saveAs(outFile, opt);

    var checkFile = new File(outPath);
    if (!checkFile.exists) throw new Error("保存后没有找到目标文件，请检查文件夹权限。");

    var afterLinks = 0, afterTexts = 0, afterSymTexts = 0;
    try { afterLinks = dup.placedItems.length; } catch (eAl) {}
    try { afterTexts = countGlyphFrames(dup.textFrames); } catch (eAt) {}
    try { afterSymTexts = pfCountSymbolTextFrames(dup); } catch (eAs) {}
    var parts = [];
    if (doOutline === true) {
      var outlined = (beforeTexts + beforeSymTexts) - (afterTexts + afterSymTexts);
      if (outlined < 0) outlined = 0;
      parts.push(outlined > 0 ? "已转曲 " + outlined + " 个文本框" : "无文字需转曲");
    }
    if (doEmbed === true) {
      var embedded = beforeLinks - afterLinks;
      if (embedded < 0) embedded = 0;
      if (embedSkipped > 0) {
        parts.push("已嵌入 " + embedded + " 张，另有 " + embedSkipped + " 张链接图丢失未嵌入");
      } else {
        parts.push(embedded > 0 ? "已嵌入 " + embedded + " 张链接图" : "无链接图需嵌入");
      }
    }
    res.ok = true;
    res.outPath = outPath;
    res.name = outName;
    res.loc = (destLabel === "桌面") ? "desktop" : "same";
    res.outlined = (doOutline === true);
    res.embedded = (doEmbed === true);
    res.embedSkipped = embedSkipped;
    var destPhrase = (destLabel === "桌面") ? "桌面" : " AI 同目录";
    res.message = "已保存到" + destPhrase + "：" + outName +
      (parts.length > 0 ? "(" + parts.join("，") + ")" : "") + "。";
  } catch (err) {
    res.ok = false;
    res.error = "保存 PDF 失败：" + String(err && err.message ? err.message : err);
  }
  // 关副本、删临时文件、恢复原文档激活(正常与失败两条路都走这里，不引入 finally)
  if (dup) { try { dup.close(SaveOptions.DONOTSAVECHANGES); } catch (eCl) {} }
  if (tmpFile) { try { if (tmpFile.exists) tmpFile.remove(); } catch (eDel) {} }
  if (orig) { try { app.activeDocument = orig; } catch (eRe) {} }
  // v13.37: 恢复保存前 Illustrator 的交互级别(处理失败也会走到这里)
  if (uiQuietMain) {
    if (uiPrevMain !== null && uiPrevMain !== undefined) {
      try { app.userInteractionLevel = uiPrevMain; } catch (eUiM2) {}
    }
    uiQuietMain = false;
  }
  // v13.12: 「用AI打开」—— 保存成功后用 Illustrator 打开生成的 PDF(不是系统默认阅读器)
  if (res.ok && openAfter === true) {
    var uiPrev = null;
    try { uiPrev = app.userInteractionLevel; } catch (eUiGet) {}
    try { app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS; } catch (eUiSet) {}
    try {
      var openedPdf = app.open(new File(outPath));
      if (openedPdf) res.message = res.message.replace(/。$/, "") + "，已在 Illustrator 中打开生成的 PDF。";
      else res.message = res.message.replace(/。$/, "") + "，但用 Illustrator 打开失败，请到保存位置手动打开该 PDF。";
    } catch (eOpen) {
      res.message = res.message.replace(/。$/, "") + "，但用 Illustrator 打开失败，请到保存位置手动打开该 PDF。";
    }
    if (uiPrev !== null && uiPrev !== undefined) {
      try { app.userInteractionLevel = uiPrev; } catch (eUiBack) {}
    }
  }
  return pfReturn(res);
}