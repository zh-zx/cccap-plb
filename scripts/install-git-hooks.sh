#!/bin/sh
# 安装/更新 git 钩子：把仓库内 githooks/ 下的钩子复制到 .git/hooks/ 并加可执行权限。
# 用法： sh scripts/install-git-hooks.sh
set -e
root="$(git rev-parse --show-toplevel)"
cp "$root/githooks/"* "$root/.git/hooks/"
chmod +x "$root/.git/hooks/"* 2>/dev/null || true
echo "已安装 git 钩子到 $root/.git/hooks/（含 post-commit 自动追加 CHANGELOG.log.md）"
