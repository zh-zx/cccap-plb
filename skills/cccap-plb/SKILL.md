---
name: cccap-plb
description: 连接 CCCAP 晚疫病菌管理平台 — 通过 MCP 工具查询样品/菌株、统计与地图，并按令牌角色录入/打印/批量迁移。当用户要求查询 CCCAP 晚疫病菌数据、录入样品、打印标签、回填检测结果或咨询 AI 接入配置时使用。
---

# CCCAP 晚疫病菌管理平台 — AI 接入指南

CCCAP 平台内置 **REST AI 网关**（`/api/ai/tools` + `/api/ai/invoke`）与 **MCP Server**（仓库 `mcp-server/`），
并提供同一网关的 **CLI**（仓库 `cli/`，命令 `plb`）供有 shell 能力的 agent 使用，
让 AI 助手在**令牌角色作用域**内安全地查询与操作数据。服务端是最终裁决者：越权调用一律被拒绝。

## 1. 能做什么

**查询类（只读 viewer 即可）**
- `search_samples` — 按国别/结果/年份/关键词检索样品（FTA 卡）
- `stats_summary` — 总体统计：KPI、国别、基因型、结果、年份、寄主
- `map_points` — 地图点位（`bucket` 网格聚合，0/省略=原始点位）
- `search_isolates` — 菌株检索
- `due_list` — 到期/传代提醒

**录入类（编辑者 editor 起）**
- `create_sample` — 新增样品（`sample_no` 必填）
- `print_labels` — 提交标签打印任务（`items:[{id,code}]`）

**迁移类（管理员 admin）**
- `import_results` — 按样品号批量回填基因型/结果（`rows` + `mapping:{key,genotype,date}`）

## 2. 角色权限矩阵

平台角色顺序：**只读 viewer < 编辑者 editor < 管理员 admin**（中文名与系统设置一致）。

| 工具 | 只读 viewer | 编辑者 editor | 管理员 admin |
|---|---|---|---|
| search_samples / stats_summary / map_points | ✅ | ✅ | ✅ |
| search_isolates / due_list | ✅ | ✅ | ✅ |
| create_sample / print_labels | — | ✅ | ✅ |
| import_results（批量迁移/导入） | — | — | ✅ |
| 令牌管理 / 用户管理 | — | — | —（不开放给 AI，仅网页端管理员操作） |

> - 令牌还可能带 `no-migrate` 附加限制：即使角色是管理员，迁移/导入也会被服务端拒绝。
> - MCP Server 启动时会请求 `GET /api/ai/tools`，**只注册当前令牌作用域内的工具**；作用域外的工具对 AI 不可见。

## 3. 硬性规则（务必遵守）

1. **任何写 / 打印 / 迁移前，必须向用户完整复述将要提交的内容（工具、参数、影响条数）并征得明确确认**，确认前不得调用 `create_sample` / `print_labels` / `import_results`。
2. **不得越权**：只使用当前令牌可见的工具；若返回“权限不足”或 403，向用户说明该操作需更高角色，请管理员在「系统设置 → AI 接入」签发对应角色的令牌，不得尝试绕过。
3. **数据以中文展示**：国别、寄主、结果状态等用中文；样品与菌株一律用**编号**（如 FTA-2026-0001、ISL-025）指代，不臆造名称或 ID。
4. **基因型是多值**：`genotype` 为逗号分隔/数组多值（如 `US-23,US-8`，一个样品可携带多个基因型）；伪值 **`Failed`** 表示检测失败（非真实基因型），**`存疑`** 表示结果存疑，展示与统计时应区别说明。
5. **批量迁移/导入仅管理员**：`import_results` 会批量改写样品结果，除角色要求外，还需逐条核对 `mapping` 列映射与行数，经用户明确确认后方可执行。

## 4. 连接方式（四种，按环境选一种）

> Token 由管理员在 **系统设置 → AI 接入** 创建（仅显示一次明文）。不同角色 Token 可见的工具不同。

### 方式一：MCP（网络 / HTTP）

适合 AI 客户端有「MCP / 连接器」设置、且能直连服务器地址的场景：

```json
{
  "mcpServers": {
    "cccap-plb": {
      "url": "http://<服务器IP>:7801/mcp",
      "headers": { "Authorization": "Bearer <你的令牌>" }
    }
  }
}
```

> ✅ **服务端已就绪**：服务端已提供 `/mcp` 的 HTTP 端点（Streamable / JSON-RPC），按上方 `url` + `Authorization: Bearer <令牌>` 即可直连。
> 令牌作用域沿用 AI 钥匙的角色（viewer<editor<admin），每次工具调用均计入审计。

### 方式二：MCP（本机命令 / stdio）

适合能运行本机命令的 AI 客户端（已发布/本地安装 `cccap-plb-mcp`）：

```json
{
  "mcpServers": {
    "cccap-plb": {
      "command": "npx",
      "args": ["-y", "cccap-plb-mcp"],
      "env": {
        "PLB_URL": "http://<服务器IP>:7801",
        "PLB_TOKEN": "<你的令牌>"
      }
    }
  }
}
```

未发布到 npm 时，用本仓库源码：`command: node`，`args: ["<仓库路径>/mcp-server/src/index.js"]`。

### 方式三：REST（直接调用网关）

适合只能调网页接口的场景：

```bash
# 查看当前令牌可见的工具
curl -H "Authorization: Bearer <令牌>" http://<服务器IP>:7801/api/ai/tools

# 调用工具
curl -X POST http://<服务器IP>:7801/api/ai/invoke \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <令牌>" \
  -d '{"tool":"search_samples","args":{"country":"秘鲁","limit":20}}'
```

返回 `{"ok":true,"data":...}` 或 `{"ok":false,"error":"..."}`。

### 方式四：CLI（命令行 / 有 shell 的 AI）

**有 shell 能力的 agent（Claude Code / Cursor / 本地 agent）或人工**可直接用 `plb` 命令——它是同一网关（`/api/ai/invoke`）的瘦客户端：**同一把令牌、同一套角色、同一份审计**，服务端仍是最终裁决者；`plb tools` 先发现当前令牌作用域内的命令（与 AI 工具 1:1）。

```bash
# 配置（Windows 用 set，macOS/Linux 用 export）
set PLB_URL=http://<服务器IP>:7801
set PLB_TOKEN=<你的令牌>

plb tools                        # 列出当前令牌可见的命令（= GET /api/ai/tools）
plb stats
plb search-samples --country CN --limit 10
plb create-sample --sample-no FTA-2026-0100 --country CN --genotype "US-1"
plb print --ids "id1=CODE-1,id2=CODE-2"
plb import-results --file rows.json --key 样品编号 --genotype 基因型 --date 测序日期
```

未安装时用 `npx -y cccap-plb-cli <命令>` 直接运行；仓库源码在 `cli/`（依赖仅 Node ≥ 18 内置能力）。

> CLI 的写命令（`create-sample` / `print` / `import-results`）与 MCP 同样受第 3 节硬性规则约束：**执行前必须先向用户完整复述并取得确认**；作用域外命令会被服务端拒绝（`权限不足：xxx 需 editor/admin`）。

## 5. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `401 无效令牌` | 令牌错误、已过期或被吊销 | 到「系统设置 → AI 接入」重新创建令牌，更新 PLB_TOKEN |
| `权限不足：xxx 需 editor/admin` | 当前令牌角色不够 | 向管理员申请更高角色令牌；令牌/用户管理不开放给 AI |
| 该令牌被禁用迁移 | 令牌带 `no-migrate` 限制 | 请求管理员更换不带该限制的管理员令牌 |
| `无法连接 CCCAP 服务器` / 超时 | 服务器未启动或 PLB_URL 不可达 | 确认服务已启动；局域网用服务器 IP，不用 localhost |
| MCP 客户端里工具缺失 | 该令牌作用域不含这些工具 | 正常现象（按角色注册）；换用所需角色的令牌 |
