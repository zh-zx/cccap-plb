# CCCAP-PLB 阶段 5（打印引擎）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development。步骤用 `- [ ]` 跟踪。

**Goal:** 完整打印引擎：可视化模板设计器（尺寸/形状/字段绑定/条码，admin+editor 可设计、全员可见共享）+ 打印中心（选记录→选模板→选打印机/传输→预览→批量打印）+ 多代理/多打印机路由 + HTML 与 ZPL 双输出 + bwip-js 丰富码制 + print-agent 联调。

**Architecture:** 模板与元素存 `label_template`；服务端 `label-render` 把模板+记录渲染成 HTML（条码用 bwip-js 生成 dataURL）或 ZPL（原生 ^B*）；print-agent 注册自身能力(打印机/传输)，服务器按目标路由作业：driver=HTML静默打印 / zpl=TCP 9100 直发 / bartender=调用 BarTender。预览用服务端渲染的 HTML。

**Tech Stack:** 后端新增 `bwip-js`；print-agent(Electron)。前端 React+设计系统，设计器为"元素列表+mm 坐标+实时预览"（拖拽为增强项）。

**约定：** 端口7801/前端5173（`cd client && npm run dev`）；`npm test`；提交 `-c user.name="cccap" -c user.email="cccap@local"`；中文 HTTP 用 Python urllib。

**数据字段来源（绑定）**：培养物= isolate(+当前 tube)：`isolate_no,isolation_year,medium,generation(传代次数=events数+1),last_activation_date,location(位置路径),code=isolate_no`；寄主接种：`isolate_no,接种日期,批次,host,variety,处理编号,code=isolate_no`。

---

## 文件结构
```
server/src/db/schema.js               # 改：label_template 扩展列 + 2 预设
server/src/routes/labels.js           # 新：模板 CRUD(admin+editor写/全员读) + /preview
server/src/services/label-render.js   # 新：renderHtml / renderZpl（含 bwip-js 条码）
server/src/routes/print.js            # 改：多代理注册Map + 按模板渲染 + 传输路由 + /printers
server/src/index.js                   # 改：注册 labels
server/test/labels.test.js            # 新
print-agent/src? 或 print-agent/main.js # 改：register{agentId,printers,transports}+driver/zpl/bartender 处理
client/src/pages/print/PrintCenter.tsx  # 新：打印中心
client/src/pages/print/Designer.tsx     # 新：模板设计器
client/src/App.tsx                      # 改：#/print live（打印中心+设计器标签）
```

---

## 后端

### Task B1：模板表扩展 + CRUD + 预设
- [ ] schema.js：`label_template` 增列（幂等 ALTER 或重建，node:sqlite 用 try ALTER ADD COLUMN）：`shape TEXT DEFAULT 'rect'`, `dpi INTEGER DEFAULT 203`, `output_kind TEXT DEFAULT 'html'`, `is_preset INTEGER DEFAULT 0`, `created_by TEXT`, `updated_by TEXT`, `version INTEGER DEFAULT 1`。种子 2 个预设（培养物/寄主），`elements_json` 含文本+barcode(code=isolate_no, type code128) 基本布局，`width/height=50/30`, `shape=rounded`。
- [ ] `routes/labels.js`：
```js
import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';
import { renderHtml, previewItems } from '../services/label-render.js';
export default async function labelRoutes(fastify) {
  fastify.get('/api/labels/templates', { preHandler: [authMiddleware] }, async () =>
    ({ templates: all('SELECT * FROM label_template ORDER BY is_preset DESC, updated_at DESC NULLS LAST, name') })); // 全员可见
  fastify.post('/api/labels/templates', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; const id = crypto.randomUUID();
    run('INSERT INTO label_template (id,name,type,width,height,shape,dpi,output_kind,elements_json,is_preset,created_by,updated_by) VALUES (?,?,?,?,?,?,?,?,?,0,?,?)',
      [id, d.name, d.type||'culture', +d.width||50, +d.height||30, d.shape||'rect', +d.dpi||203, d.output_kind||'html', JSON.stringify(d.elements||[]), req.user.id, req.user.id]);
    writeAudit({ table:'label_template', recordId:id, action:'CREATE', req, after:{ name:d.name } });
    return { id };
  });
  fastify.put('/api/labels/templates/:id', { preHandler: [authMiddleware, canEdit] }, async (req) => {
    const d = req.body; run(`UPDATE label_template SET name=?,type=?,width=?,height=?,shape=?,dpi=?,output_kind=?,elements_json=?,updated_by=?,version=version+1,updated_at=datetime('now') WHERE id=?`,
      [d.name,d.type||'culture',+d.width||50,+d.height||30,d.shape||'rect',+d.dpi||203,d.output_kind||'html',JSON.stringify(d.elements||[]),req.user.id,req.params.id]);
    return { success:true }; });
  fastify.delete('/api/labels/templates/:id', { preHandler: [authMiddleware, canEdit] }, async (req,reply) => {
    const t=get('SELECT is_preset FROM label_template WHERE id=?',[req.params.id]); if(t?.is_preset) return reply.status(400).send({error:'预设模板不可删'});
    run('DELETE FROM label_template WHERE id=?',[req.params.id]); return {success:true}; });
  // 预览：给定模板+示例/真实记录 → labelsHtml
  fastify.get('/api/labels/preview', { preHandler: [authMiddleware] }, async (req,reply) => {
    const t=get('SELECT * FROM label_template WHERE id=?',[req.query.template]); if(!t) return reply.status(404).send({error:'无模板'});
    const items = await previewItems(req.query.kind||'culture', req.query.ids);
    return { labelsHtml: renderHtml(t, items).labelsHtml };
  });
}
```
- [ ] 测试 `labels.test.js`：admin/ editor 建模板→列表可见；viewer 读得到、写 403；预设不可删；preview 返回含 isolate_no 的 html。
- [ ] 注册 index.js。Commit `feat(phase5): 标签模板表扩展+CRUD(共享/预设)+预览接口`

### Task B2：渲染服务（HTML + ZPL + bwip-js 条码）
- [ ] 加依赖：`cd server && npm install bwip-js`。
- [ ] `services/label-render.js`：`renderHtml(template, items)`：按 `elements_json` 生成每张 `@page w×h mm` 的 `<div>`；文本元素按绑定字段插值；条码元素按 `barcode_type` 用 bwip-js `toBuffer({bcid,text})` → base64 `<img>`；形状(rect/rounded/circle)用 border-radius。`renderZpl(template, items)`：生成 `^XA ^LH0 ... ^FO..^FD..^FS` + `^BY`(一维)/`^BQ`(QR)/`^BX`(DataMatrix)。**`previewItems(kind, idsCsv)`**：从 isolate/sample 查真实数据（ids 为空则取前 3 条示例）。元素结构：`{type:'text'|'barcode', bind|value, x,y,w,h(mm), fontSize, barcodeType, symbology(code128/ean13/qr/datamatrix/...)}`。
```js
import { get, all } from '../db/connection.js';
import bwip from 'bwip-js';
function barcodeDataUrl(symbology, value){
  const map={qr:'qrcode',datamatrix:'datamatrix',code128:'code128',ean13:'ean13',code39:'code39',upc:'upc'};
  const buf = bwip.toBuffer({ bcid: map[symbology]||'code128', text: String(value||''), scale:2, height:10, padding:1, background:'#ffffff' });
  return 'data:image/png;base64,'+buf.toString('base64');
}
// field 解析：支持 isolate_no,isolation_year,medium,generation,last_activation_date,location,code,variety,host,batch,date,处理编号…
function fieldOf(item,key){ return item[key] ?? item.extra?.[key] ?? ''; }
export function renderHtml(t, items){ /* 生成 labelsHtml：每张按 @page w/h，绝对定位元素(mm)，文本+条码img，形状圆角 */ }
export function renderZpl(t, items){ /* ^XA..^XZ 一维/QR/DM */ }
export async function previewItems(kind, idsCsv){ /* 查真实行 + extra(medium/location/generation) */ }
```
（完整实现由实现子代理补，含 `generation`=该 isolate 的 subculture_event 数、`location` 用 storage_node 路径。）
- [ ] 测试：renderHtml 含 isolate_no 且含 `data:image/png;base64`；renderZpl 以 `^XA` 开头含 `^FS`；previewItems('culture', 某id) 返回带 medium/location 的对象。Commit `feat(phase5): 标签HTML/ZPL渲染+bwip-js多码制+真实数据预览`

### Task B3：多代理注册 + 传输路由
- [ ] 改 `print.js`：`registerPrintAgentWs`：解析 `?token&agentId`；agent 连上后 `register` 报文带 `{agentId,name,printers:[{id,name,sizes}],transports:['driver','zpl','bartender']}`；服务器 `fastify.printAgents = new Map()`（保留单代理兼容）。新增 `GET /api/print/printers`→各代理+打印机+传输。`POST /api/print` 改收 `{templateId,kind,ids:[],agentId,printerId,transport}`：服务器用 label-render 渲染 html/zpl → 建 print_job(含 target/transport) → 发给对应 agent socket `{jobId,transport,html|zpl,printer,size,shape,copies}` → 回执 `/api/print/update` 不变。测试：假 agent 经 WS 注册→printers 列出；无真实 agent 时任务仍入队 pending。Commit `feat(phase5): 多代理注册+打印机列表+按模板渲染与传输路由`
- [ ] `print-agent/main.js` 改：注册带 agentId(存本地)+打印机+transports；收到 job：driver→webContents.print(html)；zpl→`net.connect(port,ip)` 写 zpl；bartender→child_process 调 BarTender。`node --check`。Commit `feat(phase5): print-agent 支持 driver/zpl/bartender 传输+能力注册`

---

## 前端

### Task F1：打印中心 + 导航
- [ ] `pages/print/PrintCenter.tsx`：左选类型(培养物/寄主接种)+勾选记录(列表来自 /api/isolates 或 /api/fta/samples)、选模板(/api/labels/templates)、选代理/打印机/传输(/api/print/printers)、按钮"预览"(GET /api/labels/preview→渲染 iframe/innerHTML)、"打印"(POST /api/print)、显示队列状态。
- [ ] `pages/print/Designer.tsx`（同页标签或 #/print 内子标签）：w/h/shape/dpi/output_kind；元素列表增删(类型/绑定字段/坐标/条码类型)；右实时预览(调 /api/labels/preview 或本地近似)；保存 POST/PUT 模板；admin+editor 可存，全员可看列表。
- [ ] `App.tsx`：`#/print` live → PrintHub(标签：打印中心 / 模板设计)；nav 图标 Printer。build+tsc。Commit `feat(phase5): 打印中心+模板设计器UI+导航`

---

## 阶段 5 验收
- [ ] `npm test` 全绿（模板CRUD/渲染HTML+ZPL/多代理注册/路由）
- [ ] 后端 live：建模板→`/api/labels/preview` 返回含真实 isolate_no+条码dataURL 的 HTML；`/api/labels/preview?kind=culture` 含 medium/location/代数。
- [ ] ZPL：对某模板 renderZpl 输出可核对的 `^XA...^BC/^BQ...^XZ`（存文件供你拿到斑马机测）。
- [ ] 前端：打印中心选菌株→选模板/打印机→预览→提交队列；设计器改尺寸/形状/字段→保存→全员可见。
- [ ] 真机联调（你侧）：装 bwip 生成图，driver/zpl 各打一张；BarTender 视环境。

## 说明
- 设计器一期做"元素+mm坐标+实时预览"（可精确摆版），拖拽/吸附为增强；先保证能设计出各种尺寸/形状/条码并打印。
- BarTender 通道需目标机装 BarTender 且配好自动化；不可用时回退系统驱动打印。
- 在线地图瓦片(§20) 仍在更后。
