import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
import { summary, mapPoints, byCountry, preservationRisk } from './stats.js';
import { normalizeSample } from './fta.js';
import { computeIsolateDue } from './isolate.js';
import { applyResultRow } from './fta-import.js';
import { clampLimit } from '../lib/pagination.js';

// 阶段4 AI 访问：角色作用域工具注册表。REST 网关(/api/ai/*)按 ai_token 的角色过滤/鉴权，
// 与 JWT 角色体系（viewer<editor<admin）共用同一顺序。
const ORDER = ['viewer', 'editor', 'admin'];
const can = (min, role) => ORDER.indexOf(role) >= ORDER.indexOf(min);
const T = [];
const tool = (name, role, desc, params, fn) => T.push({ name, role, desc, params, fn });

// —— 只读（viewer+）——
tool('search_samples', 'viewer', '按地区/结果/年份/关键词检索样品',
  { country: 'string?', result_status: 'string?', collect_year: 'string?', q: 'string?', limit: 'number?' },
  (a) => {
    const c = [], p = [];
    if (a.country) { c.push('country=?'); p.push(a.country); }
    if (a.result_status) { c.push('result_status=?'); p.push(a.result_status); }
    if (a.collect_year) { c.push('collect_year=?'); p.push(a.collect_year); }
    if (a.q) { c.push('(sample_no LIKE ? OR variety LIKE ? OR sampler LIKE ?)'); p.push('%' + a.q + '%', '%' + a.q + '%', '%' + a.q + '%'); }
    const where = c.length ? 'WHERE ' + c.join(' AND ') : '';
    return { total: get(`SELECT COUNT(*) c FROM fta_sample ${where}`, p).c,
      rows: all(`SELECT sample_no,country,host,variety,sampler,collect_year,result_status,genotype_json,latitude,longitude FROM fta_sample ${where} LIMIT ?`, [...p, clampLimit(a.limit, 50, 200)]) };
  });
tool('stats_summary', 'viewer', '总体统计 KPI/地区/基因型/结果/年份/寄主', {}, () => summary());
tool('map_points', 'viewer', '地图点位(可网格聚合)', { bucket: 'number?' }, (a) => ({ ...mapPoints({ bucket: +a.bucket || 0 }), by_country: byCountry() }));
tool('search_isolates', 'viewer', '菌株检索', { q: 'string?', country: 'string?', status: 'string?', limit: 'number?' }, (a) => {
  const c = [], p = [];
  if (a.country) { c.push('country=?'); p.push(a.country); }
  if (a.status) { c.push("COALESCE(status,'在保')=?"); p.push(a.status); }
  if (a.q) { c.push('(isolate_no LIKE ? OR region LIKE ? OR source_org LIKE ?)'); p.push('%' + a.q + '%', '%' + a.q + '%', '%' + a.q + '%'); }
  const where = c.length ? 'WHERE ' + c.join(' AND ') : '';
  return all(`SELECT isolate_no,status,isolation_year,country,host,source_org,last_activation_date FROM isolate ${where} LIMIT ?`, [...p, clampLimit(a.limit, 50, 200)]);
});
tool('due_list', 'viewer', '到期/传代提醒（仅在保菌株）', {}, () => all("SELECT id,isolate_no,last_activation_date FROM isolate WHERE status IS NULL OR status='在保'").map(r => {
  const cur = get("SELECT medium FROM tube WHERE isolate_id=? AND status='在存' ORDER BY filled_date DESC LIMIT 1", [r.id]);
  const d = computeIsolateDue(r.last_activation_date, cur?.medium);
  return { isolate_no: r.isolate_no, due_date: d.due_date, overdue: d.overdue, due_soon: d.due_soon, days_left: d.days_left };
}).filter(x => x.due_date && (x.overdue || x.due_soon)));
tool('preservation_risk', 'viewer', '菌株保藏风险统计（无在存管/单管孤本/单设备集中）', {}, () => preservationRisk());
tool('search_primers', 'viewer', '引物检索（可选 low=true 查低量引物）', { q: 'string?', low: 'boolean?', limit: 'number?' }, (a) => {
  const c = [], p = [];
  if (a.q) { c.push('(name LIKE ? OR sequence LIKE ? OR location LIKE ?)'); p.push('%' + a.q + '%', '%' + a.q + '%', '%' + a.q + '%'); }
  if (a.low) c.push('remaining IS NOT NULL AND low_threshold IS NOT NULL AND remaining < low_threshold');
  const where = c.length ? 'WHERE ' + c.join(' AND ') : '';
  return all(`SELECT name,sequence,mod_5p,mod_3p,tm,mw,remaining,remaining_unit,low_threshold,location FROM primer ${where} ORDER BY name LIMIT ?`, [...p, clampLimit(a.limit, 50, 200)]);
});

// —— 写（editor+）——
tool('create_sample', 'editor', '新增样品(genotype 逗号多值；日期为业务日期)',
  { sample_no: 'string', country: 'string?', host: 'string?', variety: 'string?', sampler: 'string?', collect_year: 'string?', genotype: 'string?', result_status: 'string?', latitude: 'number?', longitude: 'number?' },
  (a) => { const s = normalizeSample(a); const id = crypto.randomUUID();
    run('INSERT INTO fta_sample (id,sample_no,country,host,variety,sampler,collect_year,result_status,genotype_json,latitude,longitude) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [id, s.sample_no, s.country || null, s.host || null, s.variety || null, s.sampler || null, s.collect_year || null, s.result_status, s.genotype_json, s.latitude, s.longitude]);
    return { id, sample_no: s.sample_no, result_status: s.result_status, genotype_json: s.genotype_json }; });
tool('print_labels', 'editor', '提交标签打印任务(items:[{id,code}], 可选 templateId / kind)',
  { items: 'array', templateId: 'string?', kind: 'string?', copies: 'number?' },
  (a) => {
    const items = Array.isArray(a.items) ? a.items : [];
    if (!items.length) throw new Error('items 不能为空');
    const kind = a.kind === 'fta_sample' ? 'fta_sample' : 'culture';
    const tpl = a.templateId
      ? get('SELECT * FROM label_template WHERE id=?', [a.templateId])
      : (get('SELECT * FROM label_template WHERE type=? ORDER BY is_preset DESC, created_at ASC LIMIT 1', [kind === 'fta_sample' ? 'fta_sample' : 'culture'])
        || get('SELECT * FROM label_template ORDER BY is_preset DESC, created_at ASC LIMIT 1'));
    const id = crypto.randomUUID();
    const copies = Math.max(1, Math.min(99, parseInt(a.copies, 10) || 1));
    run("INSERT INTO print_job (id,status,template_id,items_json,data_json,kind,copies,printer_name,created_at) VALUES (?,'pending',?,?,?,?,?,'',datetime('now'))",
      [id, tpl?.id || null, JSON.stringify(items), JSON.stringify(items), kind, copies]);
    return { jobId: id, templateId: tpl?.id || null, copies };
  });

// —— admin（批量迁移/导入）——
tool('import_results', 'admin', '按样品号批量回填基因型/结果(rows + mapping:{key,genotype,date})', { rows: 'array', mapping: 'object' }, (a) => {
  let updated = 0, skipped = 0; for (const r of (a.rows || [])) { if (applyResultRow(r, a.mapping || {}) === 'inserted') updated++; else skipped++; } return { updated, skipped }; });

export const toolsFor = (role) => T.filter(t => can(t.role, role)).map(({ name, desc, params }) => ({ name, desc, params }));
export function invoke(name, args, ctx) {
  const t = T.find(x => x.name === name); if (!t) return { ok: false, error: '未知工具 ' + name };
  if (!can(t.role, ctx.role)) return { ok: false, error: '权限不足：' + name + ' 需 ' + t.role };
  if (t.role === 'admin' && Array.isArray(ctx.scopes) && ctx.scopes.includes('no-migrate')) return { ok: false, error: '该令牌被禁用迁移' };
  try { return { ok: true, data: t.fn(args || {}, ctx) }; } catch (e) { return { ok: false, error: e.message }; }
}
