'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validateRuntimeConfig, MAX_ARGS } = require('../config-validate');

// Build a temp dir with a fake BarTender exe and .btw file. The temp dir is
// injected as an allowed exe dir so the Program Files whitelist does not apply.
// All created dirs are removed on process exit so repeated runs leave no litter.
const createdDirs = [];
process.on('exit', () => {
  for (const dir of createdDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
  }
});
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}
function fixture() {
  const dir = mkTmp('plb-agent-cfg-');
  const exe = path.join(dir, 'BarTender.exe');
  fs.writeFileSync(exe, '');
  const btw = path.join(dir, 'label.btw');
  fs.writeFileSync(btw, '');
  return { dir, exe, btw };
}

const optsFor = (fx) => ({ allowedExeDirs: [fx.dir] });
const fieldsOf = (r) => r.errors.map((e) => e.field);

test('valid config: zpl targets + BarTender template normalize cleanly', () => {
  const fx = fixture();
  const r = validateRuntimeConfig({
    zplPrinters: { 'zebra-1': '192.168.1.50:9100' },
    bartender: { enabled: true, exe: fx.exe, templates: [{ name: 'Tube 3.6x0.95', btw: fx.btw, printer: '' }], dataDir: '' },
  }, optsFor(fx));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.normalized.zplPrinters, { 'zebra-1': '192.168.1.50:9100' });
  assert.equal(r.normalized.bartender.enabled, true);
  assert.equal(r.normalized.bartender.templates[0].name, 'Tube 3.6x0.95');
  assert.equal(r.normalized.bartender.args, null);
});

test('empty config is valid (defaults: everything off)', () => {
  const r = validateRuntimeConfig({});
  assert.equal(r.ok, true);
  assert.deepEqual(r.normalized.zplPrinters, {});
  assert.equal(r.normalized.bartender.enabled, false);
});

test('non-object config is rejected without throwing', () => {
  for (const bad of [null, [], 'x', 42]) {
    const r = validateRuntimeConfig(bad);
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].field, 'config');
  }
});

test('exe outside allowed dirs is rejected with a clear hint', () => {
  const fx = fixture();
  const elsewhere = mkTmp('plb-agent-outside-');
  const r = validateRuntimeConfig({ bartender: { enabled: true, exe: fx.exe, templates: [] } }, { allowedExeDirs: [elsewhere] });
  assert.equal(r.ok, false);
  assert.ok(fieldsOf(r).includes('bartender.exe'));
  assert.match(r.errors.find((e) => e.field === 'bartender.exe').message, /允许目录/);
});

test('enabled BarTender requires an existing .exe and existing .btw files', () => {
  const fx = fixture();
  const missing = path.join(fx.dir, 'nope.exe');
  let r = validateRuntimeConfig({ bartender: { enabled: true, exe: missing, templates: [] } }, optsFor(fx));
  assert.equal(r.ok, false);
  assert.match(r.errors.find((e) => e.field === 'bartender.exe').message, /不存在/);

  const wrongExt = path.join(fx.dir, 'tool.cmd');
  fs.writeFileSync(wrongExt, '');
  r = validateRuntimeConfig({ bartender: { enabled: true, exe: wrongExt, templates: [] } }, optsFor(fx));
  if (process.platform === 'win32') {
    assert.equal(r.ok, false);
    assert.match(r.errors.find((e) => e.field === 'bartender.exe').message, /\.exe/);
  }

  const missingBtw = path.join(fx.dir, 'nope.btw');
  r = validateRuntimeConfig({ bartender: { enabled: true, exe: fx.exe, templates: [{ name: 'T', btw: missingBtw }] } }, optsFor(fx));
  assert.equal(r.ok, false);
  assert.match(r.errors.find((e) => e.field === 'bartender.templates[0].btw').message, /不存在/);

  r = validateRuntimeConfig({ bartender: { enabled: true, exe: fx.exe, templates: [{ name: 'T', btw: fx.exe }] } }, optsFor(fx));
  assert.equal(r.ok, false);
  assert.match(r.errors.find((e) => e.field === 'bartender.templates[0].btw').message, /\.btw/);
});

test('duplicate template names are rejected (name is the job routing key)', () => {
  const fx = fixture();
  const r = validateRuntimeConfig({
    bartender: { enabled: true, exe: fx.exe, templates: [{ name: 'A', btw: fx.btw }, { name: 'A', btw: fx.btw }] },
  }, optsFor(fx));
  assert.equal(r.ok, false);
  assert.match(r.errors.find((e) => e.field === 'bartender.templates[1].name').message, /重复/);
});

test('enabled with zero templates is allowed but warns', () => {
  const fx = fixture();
  const r = validateRuntimeConfig({ bartender: { enabled: true, exe: fx.exe, templates: [] } }, optsFor(fx));
  assert.equal(r.ok, true);
  assert.equal(r.warnings.length, 1);
  assert.equal(r.warnings[0].field, 'bartender.templates');
});

test('zplPrinters: strict host:port, port range, public-address warning', () => {
  const bad = validateRuntimeConfig({
    zplPrinters: { a: '192.168.1.5', b: 'http://192.168.1.5:9100', c: '192.168.1.5:70000', d: '192.168.1.5:0' },
  });
  assert.equal(bad.ok, false);
  const f = fieldsOf(bad);
  assert.ok(f.includes('zplPrinters.a'));
  assert.ok(f.includes('zplPrinters.b'));
  assert.ok(f.includes('zplPrinters.c'));
  assert.ok(f.includes('zplPrinters.d'));

  const pub = validateRuntimeConfig({ zplPrinters: { a: '8.8.8.8:9100' } });
  assert.equal(pub.ok, true);
  assert.equal(pub.warnings.length, 1);

  const host = validateRuntimeConfig({ zplPrinters: { a: 'label-printer-1:9100' } });
  assert.equal(host.ok, true);
  assert.equal(host.warnings.length, 0);
});

test('args: only whitelisted placeholders, no newlines, bounded count', () => {
  const fx = fixture();
  const base = { enabled: true, exe: fx.exe, templates: [] };
  let r = validateRuntimeConfig({ bartender: { ...base, args: ['/F={template}', '/D={csv}', '/P', '/PRN={printer}'] } }, optsFor(fx));
  assert.equal(r.ok, true);
  assert.deepEqual(r.normalized.bartender.args, ['/F={template}', '/D={csv}', '/P', '/PRN={printer}']);

  r = validateRuntimeConfig({ bartender: { ...base, args: ['/F={template}', '{evil}'] } }, optsFor(fx));
  assert.equal(r.ok, false);
  assert.ok(fieldsOf(r).includes('bartender.args[1]'));

  r = validateRuntimeConfig({ bartender: { ...base, args: ['/X=a\nb'] } }, optsFor(fx));
  assert.equal(r.ok, false);

  r = validateRuntimeConfig({ bartender: { ...base, args: new Array(MAX_ARGS + 1).fill('/P') } }, optsFor(fx));
  assert.equal(r.ok, false);
});

test('dataDir must be an absolute writable directory', () => {
  const fx = fixture();
  const base = { enabled: true, exe: fx.exe, templates: [] };
  let r = validateRuntimeConfig({ bartender: { ...base, dataDir: 'relative/dir' } }, optsFor(fx));
  assert.equal(r.ok, false);
  assert.ok(fieldsOf(r).includes('bartender.dataDir'));

  const asFile = path.join(fx.dir, 'label.btw'); // exists as a file → mkdir fails
  r = validateRuntimeConfig({ bartender: { ...base, dataDir: asFile } }, optsFor(fx));
  assert.equal(r.ok, false);

  const okDir = path.join(fx.dir, 'csv-out');
  r = validateRuntimeConfig({ bartender: { ...base, dataDir: okDir } }, optsFor(fx));
  assert.equal(r.ok, true);
  assert.equal(r.normalized.bartender.dataDir, okDir);
});

test('disabled bartender skips filesystem checks (can be saved before install)', () => {
  const r = validateRuntimeConfig({
    bartender: { enabled: false, exe: 'C:/not/installed/BarTender.exe', templates: [{ name: 'X', btw: 'C:/no.btw' }] },
  });
  assert.equal(r.ok, true);
  assert.equal(r.normalized.bartender.enabled, false);
});

test('disabled bartender keeps templates/args for round-trip (no fs checks)', () => {
  const r = validateRuntimeConfig({
    bartender: {
      enabled: false,
      exe: 'C:/not/installed/BarTender.exe',
      templates: [{ name: 'X', btw: 'C:/no.btw', printer: 'P1' }],
      args: ['/F={template}', '/P'],
    },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.normalized.bartender.templates, [{ name: 'X', btw: 'C:/no.btw', printer: 'P1' }]);
  assert.deepEqual(r.normalized.bartender.args, ['/F={template}', '/P']);
});

test('type errors are reported instead of throwing', () => {
  let r = validateRuntimeConfig({ zplPrinters: [] });
  assert.equal(r.ok, false);
  assert.ok(fieldsOf(r).includes('zplPrinters'));

  r = validateRuntimeConfig({ bartender: 'yes' });
  assert.equal(r.ok, false);
  assert.ok(fieldsOf(r).includes('bartender'));

  r = validateRuntimeConfig({ bartender: { enabled: 'false' } });
  assert.equal(r.ok, false);
  assert.ok(fieldsOf(r).includes('bartender.enabled'));
});
