import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs'; import os from 'os'; import path from 'path';

test('initDb 建库 WAL；tx 提交/回滚正确', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-conn-'));
  process.env.PLB_DB_PATH = path.join(dir, 't.db');
  const { initDb, get, tx, exec, closeDb } = await import('../src/db/connection.js');
  initDb();
  exec('CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER)');
  tx(({ run }) => { run('INSERT INTO t VALUES (?,?)', ['a', 1]); run('INSERT INTO t VALUES (?,?)', ['b', 2]); });
  assert.equal(get('SELECT COUNT(*) c FROM t').c, 2);
  assert.throws(() => tx(({ run }) => { run('INSERT INTO t VALUES (?,?)', ['c', 3]); throw new Error('boom'); }));
  assert.equal(get('SELECT COUNT(*) c FROM t').c, 2);
  closeDb();
});
