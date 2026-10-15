# scripts

- `migrate-base.mjs`：把飞书多维表格导出的 `.base`（base64+gzip 快照）迁移进本系统，走 REST API 幂等导入。
  用法：`node scripts/migrate-base.mjs <文件.base> <fta|isolate> [--dry]`（先起后端；`PLB_API`/`PLB_USER`/`PLB_PASS` 可覆盖默认 `http://localhost:7801` 与 `admin/admin123`）。
- `install-git-hooks.sh`：安装 post-commit 钩子，自动向 `CHANGELOG.log.md` 追加一行提交记录。
