#!/usr/bin/env node
// 生成「GPS 补录清单」Excel：把缺经纬度的样品编号预填进 fta_sample 导入模板（经度/纬度列留空待填）。
// 用法：cd server && node scripts/gen-gps-backfill.mjs [输出路径]   （默认输出到桌面）
// 只读数据库；数据量会随录入变化，重新跑一次即得最新清单。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { DatabaseSync } from 'node:sqlite';
import * as XLSX from 'xlsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.dirname(__dirname);
const DB_PATH = process.env.PLB_DB_PATH || path.join(SERVER_DIR, 'data', 'resourcetrack.db');
const HEADERS = ['样品编号', '卡片编号', '孔位', '寄主', '品种', '采样人', '采集年', '采集月', '采集日', '邻近城镇', '经度', '纬度', '国别', '省份', '旧卡片编号', '备注', '基因型', '结果状态'];

const outArg = process.argv[2] ||
  [os.homedir() + '/Desktop', os.homedir() + '/OneDrive/Desktop'].find(p => fs.existsSync(p)) || SERVER_DIR;

const db = new DatabaseSync(DB_PATH, { readOnly: true });
const rows = db.prepare(
  `SELECT sample_no, country FROM fta_sample
   WHERE (latitude IS NULL OR longitude IS NULL) AND COALESCE(TRIM(sample_no),'') <> ''
   ORDER BY country, sample_no`
).all();
db.close();
if (!rows.length) { console.log('没有缺 GPS 的样品，无需生成。'); process.exit(0); }

const data = rows.map(r => {
  const line = Array(18).fill('');
  line[0] = String(r.sample_no);
  if (r.country) line[12] = String(r.country);
  return line;
});

const GUIDE = [
  ['GPS 补录清单 · 填写说明'],
  [''],
  ['这份文件是干什么的？'],
  [`系统里有 ${rows.length} 个样品缺经纬度坐标，这份表已经把它们的「样品编号」列好了。你只需要在「经度」「纬度」两列填上坐标，其他列都留空不要动。`],
  [''],
  ['坐标从哪里拿？'],
  ['推荐 Google Earth 或 Google Maps（网页版右键地图任意位置即可显示经纬度）。'],
  ['⚠ 注意：不要用百度地图取坐标——坐标系不同，填进去地图会整体偏移几百米。'],
  [''],
  ['坐标格式：'],
  ['十进制小数，例如 纬度 27.7162、经度 85.3155（和系统里已有数据同格式）。'],
  ['Google 显示的顺序是「纬度, 经度」，照抄即可，别填反：纬度大约在 -90~90 之间，经度在 -180~180 之间。'],
  [''],
  ['填好之后怎么导入？'],
  ['1. 保存这个 Excel 文件；'],
  ['2. 打开系统 → FTA 卡 → 样品管理，点工具栏「批量导入」；'],
  ['3. 选择这份文件 → 点「开始导入」，结果里「新增/更新」等于总行数就成功了。'],
  [''],
  ['小技巧：'],
  ['如果顺手知道某些样品的寄主、采样人，也可以一起填进对应列，一次导入全部补齐（留空的列不会被改动）。'],
];
const wsData = XLSX.utils.aoa_to_sheet([HEADERS, ...data]);
const wsGuide = XLSX.utils.aoa_to_sheet(GUIDE);
wsGuide['!cols'] = [{ wch: 100 }];
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, wsData, '补录GPS');
XLSX.utils.book_append_sheet(wb, wsGuide, '填写说明');

const byCountry = {};
for (const r of rows) byCountry[r.country || '(空)'] = (byCountry[r.country || '(空)'] || 0) + 1;
const out = path.join(outArg, `GPS补录清单-${rows.length}个样品.xlsx`);
XLSX.writeFile(wb, out);
console.log(`已生成：${out}`);
console.log(`样品 ${rows.length} 个，按国别：`, Object.entries(byCountry).map(([k, v]) => `${k}=${v}`).join(' '));
