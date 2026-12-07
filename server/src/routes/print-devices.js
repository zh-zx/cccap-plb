import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import {
  detectPrinterBrand, buildCalibrationZpl, buildCalibrationTspl, validateRawPayload, familyAllowsProtocol, FAMILY_LABEL,
} from '../services/printer-safety.js';
import { pushPrinterProfiles, dispatchJobToAgent } from './print.js';

const isOpen = (s) => s && s.readyState === 1;
const nowSql = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const clamp = (v, def, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
};

function rawRejectMessage(row, protocol = 'zpl') {
  const label = protocol === 'tspl' ? 'TSPL' : 'ZPL';
  if (row.family === 'brady') {
    return '贝迪（Brady）打印机使用自有指令集，发送 ZPL/TSPL 会让打印机等待未知指令而卡死，已禁止直发；请改用系统驱动或 BarTender';
  }
  if (row.family === 'office') {
    return '这台是办公/虚拟打印机，不支持标签指令直发（会把乱码灌进系统打印队列）；请改用系统驱动';
  }
  return `这台打印机的品牌「${row.brand_label || row.brand || '未识别'}」不在 ${label} 直发白名单内；为避免指令不匹配卡死打印机，请改用系统驱动`;
}

export default async function printDeviceRoutes(fastify) {
  if (!fastify.printAgents) fastify.printAgents = new Map();

  // 设备清单：在线代理上报的打印机 ∪ 数据库档案（离线代理的打印机也可见，便于预先确认协议）。
  fastify.get('/api/print/devices', { preHandler: [authMiddleware] }, async () => {
    const devices = new Map();
    for (const a of fastify.printAgents.values()) {
      for (const p of (a.printers || [])) {
        const id = String(p?.id ?? p?.name ?? '').trim();
        if (!id) continue;
        devices.set(a.agentId + '\u0000' + id, {
          agentId: a.agentId,
          agentName: a.name || a.agentId,
          online: isOpen(a.socket),
          printerName: id,
          displayName: p?.name || p?.displayName || id,
          description: p?.description || '',
          transports: a.transports || ['driver'],
          profile: null,
        });
      }
    }
    for (const r of all('SELECT * FROM print_printer ORDER BY agent_id, printer_name')) {
      const key = r.agent_id + '\u0000' + r.printer_name;
      const cur = devices.get(key);
      if (cur) cur.profile = r;
      else devices.set(key, {
        agentId: r.agent_id,
        agentName: r.agent_id,
        online: false,
        printerName: r.printer_name,
        displayName: r.display_name || r.printer_name,
        description: r.description || '',
        transports: ['driver'],
        profile: r,
      });
    }

    return {
      devices: [...devices.values()].map(d => {
        const p = d.profile;
        const det = p
          ? { brand: p.brand || 'unknown', brandLabel: p.brand_label || FAMILY_LABEL[p.family] || '未识别品牌', family: p.family || 'unknown' }
          : detectPrinterBrand(d.printerName, d.displayName, d.description);
        const family = det.family || 'unknown';
        const hasRawTarget = !!p?.raw_target;
        const canRaw = (family === 'zpl' || family === 'tspl') && hasRawTarget;
        let rawReason = '';
        if (family === 'brady') rawReason = '贝迪打印机使用自有指令集，直发 ZPL/TSPL 会导致卡死；只能走系统驱动或 BarTender';
        else if (family === 'office') rawReason = '办公/虚拟打印机不支持标签指令直发；只能走系统驱动';
        else if (family === 'unknown') rawReason = '未识别品牌，为避免指令不匹配卡死打印机，仅允许系统驱动；安装官方驱动或让打印机名包含品牌型号后可重新识别';
        else if (!hasRawTarget) rawReason = '未在代理端配置网络直发地址（agent.json 的 zplPrinters），只能走系统驱动';
        return {
          agentId: d.agentId,
          agentName: d.agentName,
          online: d.online,
          printerName: d.printerName,
          displayName: d.displayName,
          description: d.description,
          brand: det.brand || 'unknown',
          brandLabel: det.brandLabel || '未识别品牌',
          family,
          protocol: p?.protocol || 'driver',
          confirmed: !!p?.confirmed_at,
          confirmedAt: p?.confirmed_at || '',
          confirmedBy: p?.confirmed_by || '',
          verified: !!p?.verified_at,
          verifiedAt: p?.verified_at || '',
          rawTarget: p?.raw_target || '',
          sensor: p?.sensor || 'gap',
          dpi: p?.dpi || 203,
          darkness: p?.darkness ?? 10,
          offsetX: p?.offset_x_mm || 0,
          offsetY: p?.offset_y_mm || 0,
          rotation: p?.rotation || 0,
          canRaw,
          rawReason,
        };
      }),
    };
  });

  // 确认协议 + 校准参数。直发（zpl）必须显式确认；driver 不需要确认。
  fastify.post('/api/print/devices', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const b = req.body || {};
    const agentId = String(b.agentId || '').trim();
    const printerName = String(b.printerName || '').trim();
    const protocol = String(b.protocol || '').trim();
    if (!agentId || !printerName) return reply.status(400).send({ error: '需指定打印代理与打印机' });
    if (printerName.length > 200) return reply.status(400).send({ error: '打印机名称过长' });
    const row = get('SELECT * FROM print_printer WHERE agent_id=? AND printer_name=?', [agentId, printerName]);
    if (!row) return reply.status(404).send({ error: '未找到该打印机的档案：请先让打印代理上线一次，让系统识别设备后再确认协议' });
    if (!['driver', 'zpl', 'tspl'].includes(protocol)) return reply.status(400).send({ error: '协议只能是「系统驱动」「ZPL 直发」或「TSPL 直发」' });
    if (protocol !== 'driver') {
      if (!familyAllowsProtocol(row.family, protocol)) return reply.status(400).send({ error: rawRejectMessage(row, protocol) });
      if (!row.raw_target) return reply.status(400).send({ error: '该打印机未在代理端配置网络直发地址（agent.json 的 zplPrinters），无法直发；请改用系统驱动' });
    }

    const sensor = ['gap', 'blackmark', 'continuous'].includes(String(b.sensor)) ? String(b.sensor) : (row.sensor || 'gap');
    const dpi = Math.round(clamp(b.dpi, row.dpi || 203, 72, 600));
    const darkness = Math.round(clamp(b.darkness, row.darkness ?? 10, 0, 30));
    const offsetX = Number(clamp(b.offsetX, row.offset_x_mm || 0, -10, 10).toFixed(2));
    const offsetY = Number(clamp(b.offsetY, row.offset_y_mm || 0, -10, 10).toFixed(2));
    const rotation = [0, 90, 180, 270].includes(Number(b.rotation)) ? Number(b.rotation) : (row.rotation || 0);
    const confirmedAt = protocol !== 'driver' ? nowSql() : null;
    const confirmedBy = protocol !== 'driver' ? (req.user?.username || req.user?.display_name || '') : null;

    run(`UPDATE print_printer SET protocol=?, sensor=?, dpi=?, darkness=?, offset_x_mm=?, offset_y_mm=?, rotation=?,
         confirmed_at=?, confirmed_by=?, verified_at=NULL, updated_at=datetime('now') WHERE agent_id=? AND printer_name=?`,
      [protocol, sensor, dpi, darkness, offsetX, offsetY, rotation, confirmedAt, confirmedBy, agentId, printerName]);
    pushPrinterProfiles(fastify, agentId);
    writeAudit({
      table: 'print_printer', recordId: `${agentId}/${printerName}`, action: 'PRINT_DEVICE_CONFIRM', req,
      before: { protocol: row.protocol, confirmed_at: row.confirmed_at, sensor: row.sensor, dpi: row.dpi, darkness: row.darkness },
      after: { protocol, sensor, dpi, darkness, offsetX, offsetY, rotation },
    });
    return { success: true };
  });

  // 校准测试签：按确认的协议（ZPL/TSPL）打一张安全 ASCII 实物，成功后服务端自动把档案标记「已验证」。
  fastify.post('/api/print/devices/test', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const b = req.body || {};
    const agentId = String(b.agentId || '').trim();
    const printerName = String(b.printerName || '').trim();
    if (!agentId || !printerName) return reply.status(400).send({ error: '需指定打印代理与打印机' });
    const row = get('SELECT * FROM print_printer WHERE agent_id=? AND printer_name=?', [agentId, printerName]);
    if (!row) return reply.status(404).send({ error: '未找到该打印机的档案：请先让打印代理上线' });
    const proto = ['zpl', 'tspl'].includes(String(row.protocol)) ? String(row.protocol) : '';
    if (!proto || !row.confirmed_at) return reply.status(400).send({ error: '请先在上方把协议确认为「ZPL 直发」或「TSPL 直发」并保存，再打印校准测试签' });
    if (!familyAllowsProtocol(row.family, proto)) return reply.status(400).send({ error: rawRejectMessage(row, proto) });
    if (!row.raw_target) return reply.status(400).send({ error: '该打印机未在代理端配置网络直发地址（agent.json 的 zplPrinters）' });
    const meta = fastify.printAgents.get(agentId);
    if (!meta || !isOpen(meta.socket)) return reply.status(400).send({ error: '打印代理当前离线，无法出测试签；请先让代理上线' });
    if (Array.isArray(meta.transports) && !meta.transports.includes(proto)) {
      return reply.status(400).send({ error: `该代理未配置 ${proto.toUpperCase()} 直发能力（agent.json 的 zplPrinters）` });
    }

    const params = {
      printerName: row.display_name || printerName,
      dpi: row.dpi, sensor: row.sensor, darkness: row.darkness,
      offsetX: row.offset_x_mm, offsetY: row.offset_y_mm, rotation: row.rotation,
      width: 50, height: 30,
    };
    const payload = proto === 'tspl' ? buildCalibrationTspl(params) : buildCalibrationZpl(params);
    const check = validateRawPayload(proto, payload);
    if (!check.ok) return reply.status(500).send({ error: '校准测试签未通过内部安全校验（不应发生）：' + check.error });

    const jobId = crypto.randomUUID();
    run(`INSERT INTO print_job (id,status,template_id,items_json,printer_name,html,agent_id,transport,render_kind,dispatched,kind,data_json,bt_name,copies,created_at,dispatched_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),NULL)`,
      [jobId, 'pending', null, '[]', printerName, payload, agentId, proto, proto, 0, 'calibration', '[]', null, 1]);
    const job = get('SELECT * FROM print_job WHERE id=?', [jobId]);
    const dispatched = dispatchJobToAgent(job, meta);
    const delivered = dispatched.ok;
    writeAudit({ table: 'print_job', recordId: jobId, action: 'PRINT_CALIBRATION', req, after: { agentId, printerName, delivered, ...(delivered ? {} : { dispatchError: dispatched.error || '' }) } });
    return { success: true, jobId, delivered, ...(delivered ? {} : { dispatchError: dispatched.error || '派发失败' }) };
  });
}
