# 在线底图接入规格（v1.29.0）

日期：2026-12-04　｜　状态：已实现　｜　范围：地图页（`/analytics/map`）+ 设置页「地图底图」

## 1. 背景与目标

v1.28.x 之前，设置页「地图底图」只把 `provider / api_url / api_key / extra` 存进 `app_setting.map.*`，
**没有任何消费方**——地图页始终使用仓库内置的 `client/public/world.json`（ECharts geo 矢量离线图），
所以在设置里填天地图 key「没有反应」。

v1.29.0 把这条链路接通：**地图页按设置选择在线瓦片底图；9 家服务商全部可用；加载失败自动回退离线世界图。**

## 2. 关键事实（决定了架构）

| 事实 | 结论 |
|---|---|
| ECharts 的 `<canvas>` 无法直接渲染外部瓦片，`<img>` 又无法附带 `Authorization` 头 | 瓦片层用 **DOM `<img>` 垫在图表 canvas 之下**，客户端直连服务商；服务端不代理（天地图 tk / HERE key 均为前端可见凭据，天地图支持域名白名单与额度限流，敏感度可接受） |
| 矢量层（国界、点位）必须与瓦片像素级对齐 | 全部图层走同一坐标系管线：**WGS-84 → 服务商基准（GCJ-02 / BD-09）→ Web Mercator 米制平面**；ECharts 以米制平面作图，DOM 瓦片层复用 ECharts `convertToPixel` 得到的两点线性仿射（米 → 屏幕像素） |
| 世界矢量与点位数据都是 WGS-84 | 用 `world.json` 与点位统一预投影，按坐标系注册成不同地图（`world` / `world:gcj02` / `world:bd09`），互不污染 |
| 天地图 WMTS 级别编号（GetCapabilities 实证） | `TILEMATRIX = 标准 z`（level 1 = 标准 z1 = 2×2 瓦片，无 level 0，请求时 z 夹到 ≥1）；此前笔记里的「z+1」是错的 |
| 百度瓦片为自有格网（BD-09 + 独立分辨率） | 单独实现：`res(z)=2^(18-z)` 米/像素、原点西/北边缘 ±20037726.37、比例 20037726.37/20037508.34；标注为**实验性** |
| 离线可用是硬需求 | 瓦片批加载结算（loads/errors），首批 **errors>0 且 loads==0** 判定失败 → 隐藏瓦片层、恢复实色离线图、横幅提示 + 重试按钮 |
| Gate 12 禁硬编码颜色 | 瓦片层深色适配用 CSS `filter`（非颜色）；所有新样式进 `theme.css` |

## 3. 服务商矩阵

| id | 名称 | 坐标系 | key | 级别 | 瓦片 URL（`{z}/{x}/{y}/{s}/{key}` 占位） | 备注 |
|---|---|---|---|---|---|---|
| `offline` | 离线世界图 | — | — | — | 无（内置 world.json） | 默认；在线失败自动回退到它 |
| `osm` | OpenStreetMap | WGS-84 | 否 | 0–19 | `https://tile.openstreetmap.org/{z}/{x}/{y}.png` | 需署名 |
| `carto` | CARTO | WGS-84 | 否 | 0–20 | `https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png`，s=a–d | 开发机实测超时（网络不可达），非实现问题 |
| `tianditu` | 天地图 | GCJ-02 | 是（tk） | 1–18 | `https://t{s}.tianditu.gov.cn/vec_w/wmts?...&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk={key}`，另叠 `cva_w` 注记层；s=t0–t7 | 浏览器端 key 需在控制台配置域名白名单 |
| `gaode` | 高德 | GCJ-02 | 否 | 3–18 | `https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}`，s=1–4 | 本机实测 200 正常 |
| `baidu` | 百度 | BD-09 | 否 | 3–19 | `https://maponline{s}.bdimg.com/tile/?qt=vtile&x={x}&y={y}&z={z}&styles=pl&scaler=1&udt=20260101`，s=0–3 | 自有格网，实验性 |
| `google` | Google | WGS-84 | 否 | 0–20 | `https://mt{s}.google.com/vt/lyrs={lyrs}&x={x}&y={y}&z={z}`，s=0–3；`lyrs` 取 extra（m/s/y） | 大陆网络通常不可达 |
| `here` | HERE | WGS-84 | 是 | 0–20 | `https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/png8?apiKey={key}&size=256&style=explore.day` | here.com 申请 key |
| `other` | 其他 / 自建 | extra 可配 | 可选 | extra 可配 | `api_url` 模板；`extra` JSON 支持 `subdomains / maxZoom / coordSys / attribution` | 兼容 MapTiler、本地瓦片服务器等 |

## 4. 坐标系管线（`client/src/map/proj.ts`）

```
WGS-84 经度/纬度
  ├─ offline / osm / carto / google / here：原样
  ├─ gaode / tianditu：wgs84ToGcj02（eviltransform 公开算法；境外不动）
  └─ baidu：wgs84ToGcj02 → gcj02ToBd09
→ 墨卡托米制：x = R·λ，y = R·ln(tan(π/4+φ/2))，R = 6378137
```

- `projectGeoJson()` 把 `world.json` 整体投影（结构不变），`ensureWorldMap(sys)` 按坐标系 **memoize** 注册。
- 点位 / 国家形心：渲染时 `toMerc(lng, lat, sys)` 逐点转换；tooltip 仍显示原始 WGS-84 经纬度。
- `aspectScale: 1`（ECharts 默认 0.75 会压扁），与墨卡托 1:1 对应；**这是相对旧版的可见变化**。
- 世界矢量在国界附近会因「境外不偏移」出现轻微错位——这是 GCJ 加密的固有现象，如实告知，不做补偿。

## 5. 瓦片层（`client/src/map/tilelayer.ts`）

- 结构：`<div class="map-tiles">` 垫在 canvas 之下，`pointer-events:none`，手势仍归 ECharts。
- 每张瓦片一个 `<img width/height=256>`，定位用 `transform: translate3d(px,py,0) scale(sx,sy)`（不触发布局）。
- 级别：让单瓦片显示在 256–512px 的整数级 `z = floor(log2(WORLD_SPAN·k/256))`（k=屏幕像素/米），按服务商夹取；
  百度 `z = floor(18 + log2(k·ratio))`。
- 视口回收：把视口四角反算到墨卡托 → 瓦片索引矩形（外扩 1 圈），集合外节点移除；防御上限 900 张。
- 同步：`convertToPixel` 取 `[-1e6,0] / [1e6,0] / [0,±1e6]` 四点得仿射 `(ox, sx, oy, sy)`；
  `georoam`、`finished`、窗口 resize、主题切换后都经 `requestAnimationFrame` 合并重同步。
- 失败结算与重试：`onload/onerror` 计数；`ok==0 && fail>0` → 失败；`retry()` 清空重建。
- 深色主题：`.map-tiles.is-dark img { filter: ... }`；多层服务商（天地图=底图+注记）按序 `zIndex` 叠加。

## 6. 设置页（`Basic.tsx · MapConfigBlock`）

- 每个服务商一张白话说明卡（干什么、要不要 key、去哪申请、失败怎么办）。
- **key 回显**：GET 回传 `api_key` 明文（仅登录用户可见），输入框可直接看到/修改；`clear_api_key` 清空。
- `api_url` 仅 «其他» 展示（内置服务商模板由系统提供）；`extra` 兼作备注与高级参数（JSON）。
- **测试连接**：用与地图同一套瓦片数学取中国境内 z≈4 的一张瓦片探活（8s 超时）：
  - 图片加载成功 → 成功；
  - 图片失败但 `no-cors` fetch 有响应 → 「服务器有响应但不是图片：key 无效 / 白名单 / 403」；
  - 都失败 → 「网络不通或超时」。
- 保存语义不变：`api_key` 空串=保持、非空=更新、`clear_api_key:true`=清空；写审计。

## 7. 服务端改动

- `GET /api/settings/map` 增加回传 `api_key` 明文（原「绝不回传」是有意降级，已向用户披露）；
- `PUT` 行为不变；测试 `mapcfg.test.js` 断言同步改为「回传 key」。

## 8. 风险与「可能忽略的地方」

1. GCJ/BD 偏移使国界在境外侧轻微错位（固有）。
2. 百度格网公式为公开推算，若实测错位，UI 已标注「实验性」并建议换高德。
3. Carto / Google 在大陆网络不可达属网络问题，不是实现缺陷；测试连接可诊断。
4. 天地图 key 未配域名白名单时会 403——测试连接给出明确指引。
5. 瓦片版权：右下角 attribution 按服务商展示（OSM/天地图/高德/百度/Google/HERE）。
6. 截图导出：当前 MapView 无导出功能，DOM 瓦片层不进 canvas 的隐患当前不存在；未来做导出需另绘底图。
7. 生产 HTTPS 页面请求 http 瓦片会被混合内容拦截；本表所有模板均为 https。

## 9. 验收

- `npm run verify` 全绿（Gate 1/9–12 + server 测试 + tsc + build）。
- E2E：admin/editor/viewer/operator × 1440/820/390 × 亮/暗；OSM 真实出图、离线回退横幅、测试连接三态。
- 天地图/高德/百度在有 key / 可达网络下出图；不可达服务商如实报告「网络不可达」。
