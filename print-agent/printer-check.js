// v1.30.3（B4/P1-09A）本机打印机自检：消息里明确指定了打印机时，必须在最近一次上报的
// 系统队列名/显示名里找得到；找不到就拒绝打印，避免驱动/BarTender 回退到默认打印机打错纸。
// 独立成模块便于 node --test 直接单测（main.js 是 Electron 入口，测试不能加载它）。
// 空清单同样拒绝（fail-closed，拍板⑥）：此前空清单直接放行，Electron/BarTender 会把任务落到
// 默认打印机打错纸。典型空清单场景：代理刚启动还没枚举完成、getPrintersAsync 失败、
// 或本机确实一台系统队列都没有。「没指定打印机（走系统默认）」的任务不受影响。

let lastPrinterIds = [];
let lastPrinterNames = [];

// register 上报后由 main.js 写入（payload.printers = getPrintersAsync 的系统队列清单）。
function setEnumeratedPrinters(printers) {
  const arr = Array.isArray(printers) ? printers : [];
  lastPrinterIds = arr.map(p => String(p && p.id).trim()).filter(Boolean);
  lastPrinterNames = arr.map(p => String(p && p.name).trim()).filter(Boolean);
}

function checkLocalPrinter(printerId) {
  const want = String(printerId || '').trim();
  if (!want) return { ok: true };
  const pool = [...lastPrinterIds, ...lastPrinterNames].filter(Boolean);
  if (!pool.length) {
    return {
      ok: false,
      error: `本机尚未枚举到任何系统打印机，无法确认「${want}」是否就绪，已拒绝打印（不会落到默认打印机）；请确认本机已安装该打印机后重启打印代理再试`,
    };
  }
  const needle = want.toLowerCase();
  const idHit = lastPrinterIds.find(n => String(n).trim().toLowerCase() === needle);
  const anyHit = idHit || lastPrinterNames.find(n => String(n).trim().toLowerCase() === needle);
  if (anyHit) return { ok: true, id: idHit || want };
  const avail = lastPrinterIds.join(' / ') || '（无）';
  return { ok: false, error: `本机没有打印机「${want}」（系统队列：${avail}），已拒绝打印，避免落到默认打印机` };
}

module.exports = { setEnumeratedPrinters, checkLocalPrinter };
