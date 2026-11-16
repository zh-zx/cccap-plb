import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeTestApp } from './helpers.js';

// v1.15.3 每日自动备份：修复「内存计时 + 24h 门槛在每天关机场景下一次都不触发」的断档 bug。
// 规则：今天（本地 0 点起）还没备份过就备份；启动即检查；过期按 retention 清理。
async function boot() { return makeTestApp(); }

test('每日备份：首次备份、同日不重复、跨天立即补上、过期文件被清理', async () => {
  await boot(); // backupDb 依赖库连接
  const { ensureDailyBackup } = await import('../src/services/backup.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-backup-test-'));
  try {
    const r1 = ensureDailyBackup(dir);
    assert.ok(r1?.file, '首次应产生备份');
    assert.ok(fs.existsSync(path.join(dir, r1.file)));
    assert.equal(ensureDailyBackup(dir), null, '同日第二次不应重复备份');

    // 伪造：唯一备份的 mtime 改到昨天 → 跨天应立即补一份（模拟每天关机的真实节奏）
    const f1 = path.join(dir, r1.file);
    const yest = new Date(Date.now() - 86400000);
    fs.utimesSync(f1, yest, yest);
    const r3 = ensureDailyBackup(dir);
    assert.ok(r3?.file, '跨天后应立即补备份');
    assert.notEqual(r3.file, r1.file, '新备份应是新文件');

    // 过期清理：旧备份改到 35 天前，retention=30 → 删；新备份保留
    const old = new Date(Date.now() - 35 * 86400000);
    fs.utimesSync(f1, old, old);
    ensureDailyBackup(dir, { retentionDays: 30 });
    assert.ok(!fs.existsSync(f1), '超过保留期的旧备份应被清理');
    assert.ok(fs.existsSync(path.join(dir, r3.file)), '未过期的备份应保留');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
