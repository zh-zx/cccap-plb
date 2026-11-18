# CCCAP 晚疫病菌管理平台 — MCP Server 接入说明

`cccap-plb-mcp` 让 AI 助手（Claude Desktop、Cursor 等）经 **stdio** 连接 CCCAP，
查询样品/菌株/统计/地图，并按令牌角色录入样品、打印标签、批量迁移。

```
AI 助手 ──stdio──▶ cccap-plb-mcp ──HTTP(Bearer 令牌)──▶ CCCAP REST AI 网关 (/api/ai/invoke) ──▶ 数据库
```

- Server 不直接读数据库，全部转发到 HTTP 网关，保证读到实时数据。
- 启动时请求 `GET /api/ai/tools`，**只注册当前令牌作用域内的工具**——工具可见性跟随令牌角色（只读 viewer=只读；编辑者 editor=+录入/打印；管理员 admin=+批量迁移/导入）。

## 1. 安装

在部署 CCCAP 的机器（或任意可访问服务器的机器）：

```bash
cd mcp-server
npm install
```

## 2. 获取令牌

浏览器打开 CCCAP → **系统设置 → AI 接入** → 创建令牌（绑定角色，明文仅显示一次，请立即保存）。

## 3. 配置 AI 客户端

在 Claude Desktop / Cursor 的 MCP 配置（`mcpServers`）中新增：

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

未发布到 npm 时用本仓库源码：

```json
{
  "mcpServers": {
    "cccap-plb": {
      "command": "node",
      "args": ["C:\\Users\\Lenovo\\cccap-plb\\mcp-server\\src\\index.js"],
      "env": {
        "PLB_URL": "http://localhost:7801",
        "PLB_TOKEN": "<你的令牌>"
      }
    }
  }
}
```

> Windows 路径中的 `\` 需写成 `\\`。`PLB_URL` 默认 `http://localhost:7801`。

## 4. 可用工具

| 工具 | 说明 | 最低角色 |
|---|---|---|
| `search_samples` | 按国别/结果/年份/关键词检索样品 | 只读 |
| `stats_summary` | 总体统计（KPI/国别/基因型/结果/年份/寄主） | 只读 |
| `map_points` | 地图点位（可网格聚合） | 只读 |
| `search_isolates` | 菌株检索 | 只读 |
| `due_list` | 到期/传代提醒 | 只读 |
| `create_sample` | 新增样品（`sample_no` 必填） | 编辑者 |
| `print_labels` | 提交标签打印（`items:[{id,code}]`） | 编辑者 |
| `import_results` | 批量回填基因型/结果（`rows`+`mapping`） | 管理员 |

## 5. 常见问题

- **`未配置 PLB_TOKEN`**：到「系统设置 → AI 接入」创建令牌填入 env。
- **`令牌无效或已被吊销（401）`**：重新创建令牌并更新 `PLB_TOKEN`。
- **`无法连接 CCCAP 服务器`**：确认服务器已启动、`PLB_URL` 本机可达（局域网用服务器 IP）。
- **工具没出现**：正常——该令牌角色不含这些工具；换用对应角色的令牌。
