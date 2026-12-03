import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectPrinterBrand, familyAllowsProtocol, validateRawTransport, validateRawPayload, buildCalibrationZpl, buildCalibrationTspl,
} from '../src/services/printer-safety.js';

test('品牌识别：贝迪优先于一切；斑马/霍尼韦尔→ZPL；TSC 系→TSPL；办公/虚拟→office；未知→unknown', () => {
  const brady = detectPrinterBrand('Brady BMP51');
  assert.equal(brady.family, 'brady'); assert.equal(brady.brand, 'brady');
  assert.equal(detectPrinterBrand('贝迪 IP300').family, 'brady');
  // 贝迪即使名字里带 zpl 也不能被当成斑马
  assert.equal(detectPrinterBrand('BradyPrinter ZPL').family, 'brady');

  assert.equal(detectPrinterBrand('ZDesigner ZT230-203dpi ZPL').family, 'zpl');
  assert.equal(detectPrinterBrand('Zebra ZD421').brand, 'zebra');
  assert.equal(detectPrinterBrand('Honeywell PC42t').family, 'zpl');

  assert.equal(detectPrinterBrand('TSC TE200').family, 'tspl');
  assert.equal(detectPrinterBrand('佳博 GP-1324D').family, 'tspl');
  assert.equal(detectPrinterBrand('Xprinter XP-365B').family, 'tspl');
  assert.equal(detectPrinterBrand('Postek G2000').family, 'tspl');

  assert.equal(detectPrinterBrand('HP LaserJet Pro M404dn').family, 'office');
  assert.equal(detectPrinterBrand('Canon LBP2900').family, 'office');
  assert.equal(detectPrinterBrand('Microsoft Print to PDF').family, 'office');

  assert.equal(detectPrinterBrand('Generic ZPL Printer').brand, 'generic-zpl');
  assert.equal(detectPrinterBrand('Generic ZPL Printer').family, 'zpl');
  assert.equal(detectPrinterBrand('Mystery Label 9000').family, 'unknown');
  assert.equal(detectPrinterBrand('').family, 'unknown');
  assert.equal(detectPrinterBrand().family, 'unknown');
});

test('familyAllowsProtocol：driver 永远允许；zpl/tspl 只允许同族；贝迪一律拒绝', () => {
  assert.equal(familyAllowsProtocol('unknown', 'driver'), true);
  assert.equal(familyAllowsProtocol('brady', 'driver'), true);
  assert.equal(familyAllowsProtocol('zpl', 'zpl'), true);
  assert.equal(familyAllowsProtocol('zpl', 'tspl'), false);
  assert.equal(familyAllowsProtocol('tspl', 'tspl'), true);
  assert.equal(familyAllowsProtocol('tspl', 'zpl'), false);
  assert.equal(familyAllowsProtocol('brady', 'zpl'), false);
  assert.equal(familyAllowsProtocol('office', 'zpl'), false);
  assert.equal(familyAllowsProtocol('unknown', 'tspl'), false);
});

test('validateRawTransport：driver 直接放行；raw 各拒绝分支逐个命中', () => {
  assert.equal(validateRawTransport({ transport: 'driver', printerId: '', profile: null }).ok, true);

  const noPrinter = validateRawTransport({ transport: 'zpl', printerId: '', profile: null });
  assert.equal(noPrinter.ok, false); assert.match(noPrinter.error, /必须明确选择打印机/);

  const noProfile = validateRawTransport({ transport: 'zpl', printerId: 'Zebra ZT230', profile: null });
  assert.equal(noProfile.ok, false); assert.match(noProfile.error, /还没有协议档案/);

  const base = { protocol: 'zpl', family: 'zpl', brand: 'zebra', brand_label: '斑马 Zebra', raw_target: '192.168.1.50:9100', confirmed_at: '2026-01-01 00:00:00' };
  assert.equal(validateRawTransport({ transport: 'zpl', printerId: 'Zebra ZT230', profile: base }).ok, true);

  const unconfirmed = validateRawTransport({ transport: 'zpl', printerId: 'Zebra ZT230', profile: { ...base, confirmed_at: null } });
  assert.equal(unconfirmed.ok, false); assert.match(unconfirmed.error, /尚未确认协议/);

  const mismatch = validateRawTransport({ transport: 'zpl', printerId: 'Zebra ZT230', profile: { ...base, protocol: 'driver' } });
  assert.equal(mismatch.ok, false); assert.match(mismatch.error, /不一致/);

  const brady = validateRawTransport({ transport: 'zpl', printerId: 'Brady BMP51', profile: { ...base, family: 'brady', brand: 'brady', brand_label: '贝迪 Brady' } });
  assert.equal(brady.ok, false); assert.match(brady.error, /卡死/);

  const noTarget = validateRawTransport({ transport: 'zpl', printerId: 'Zebra ZT230', profile: { ...base, raw_target: '' } });
  assert.equal(noTarget.ok, false); assert.match(noTarget.error, /网络直发地址/);

  const tsplToZpl = validateRawTransport({ transport: 'tspl', printerId: 'TSC TE200', profile: { ...base, protocol: 'zpl' } });
  assert.equal(tsplToZpl.ok, false); assert.match(tsplToZpl.error, /不一致/);

  // 未支持的协议名不是 raw，视为不需要闸门（路由层只接受 driver/zpl）
  assert.equal(validateRawTransport({ transport: '', printerId: '', profile: null }).ok, true);
});

test('validateRawPayload ZPL：帧必须 ^XA 开头/^XZ 结尾且配对；NUL 与超限拒绝', () => {
  const good = '^XA\n^PW400\n^FO10,10^FDHELLO^FS\n^XZ\n';
  assert.equal(validateRawPayload('zpl', good).ok, true);

  assert.match(validateRawPayload('zpl', '^XA\n^FO1,1^FDX^FS\n').error, /\^XZ 结尾/);
  assert.match(validateRawPayload('zpl', '^FO1,1^FDX^FS\n^XZ').error, /必须以 \^XA 开头/);
  assert.match(validateRawPayload('zpl', '^XA^XA^XZ').error, /数量必须一致/);
  assert.match(validateRawPayload('zpl', '').error, /内容为空/);
  assert.match(validateRawPayload('zpl', '^XA\0^XZ').error, /NUL/);
  const huge = '^XA' + 'A'.repeat(2 * 1024 * 1024) + '^XZ';
  assert.match(validateRawPayload('zpl', huge).error, /2MB/);
  assert.equal(validateRawPayload('tspl', 'SIZE 50 mm,30 mm\nPRINT 1').ok, true);
  assert.match(validateRawPayload('gdi', 'x').error, /不支持的直发协议/);
});

test('validateRawPayload TSPL：必须有 SIZE，最后一行必须是 PRINT', () => {
  const good = 'SIZE 50 mm,30 mm\nGAP 2 mm,0\nCLS\nTEXT 10,10,"3",0,1,1,"HELLO"\nPRINT 1,1\n';
  assert.equal(validateRawPayload('tspl', good).ok, true);
  assert.equal(validateRawPayload('tspl', 'SIZE 50 mm,30 mm\nTEXT 1,1,"3",0,1,1,"X"\nPRINT').ok, true);
  assert.match(validateRawPayload('tspl', 'GAP 2 mm,0\nPRINT 1\n').error, /缺少 SIZE/);
  assert.match(validateRawPayload('tspl', 'SIZE 50 mm,30 mm\nTEXT 1,1,"3",0,1,1,"X"\n').error, /最后一行必须是 PRINT/);
  assert.match(validateRawPayload('tspl', 'SIZE 50 mm,30 mm\nPRINTBAD\n').error, /最后一行必须是 PRINT/);
});

test('buildCalibrationZpl：包含宽高/介质/浓度/二维码，且自身通过安全校验', () => {
  const zpl = buildCalibrationZpl({ printerName: 'Zebra ZT230', dpi: 300, width: 50, height: 30, sensor: 'blackmark', darkness: 12 });
  assert.ok(zpl.startsWith('^XA'));
  assert.ok(zpl.trimEnd().endsWith('^XZ'));
  assert.ok(zpl.includes('^PW591')); // 50mm × 300dpi / 25.4
  assert.ok(zpl.includes('^LL354'));
  assert.ok(zpl.includes('^CI28'));
  assert.ok(zpl.includes('~SD12'));
  assert.ok(zpl.includes('^MNM'));
  assert.ok(zpl.includes('CCCAP-PLB TEST'));
  assert.ok(zpl.includes('PRN: Zebra ZT230'));
  assert.ok(zpl.includes('^BQN,2,4'));
  assert.equal(validateRawPayload('zpl', zpl).ok, true);

  // 非法参数回落到安全默认值；非 ASCII 名称被清洗，不破坏字节流
  const safe = buildCalibrationZpl({ printerName: '标签机 Zebra\n^XZ注入', dpi: 999, sensor: 'weird', darkness: 999 });
  assert.equal(validateRawPayload('zpl', safe).ok, true);
  assert.ok(safe.includes('^PW400')); // 203dpi
  assert.ok(safe.includes('^MNY'));
  assert.ok(safe.includes('~SD30'));
  assert.ok(!safe.includes('标签机'));
});

test('buildCalibrationZpl：旋转/偏移按校准档案生效（测试签即配置的实物证明）', () => {
  const zpl = buildCalibrationZpl({ printerName: 'Zebra ZT230', dpi: 203, width: 50, height: 30, rotation: 90, offsetX: 1, offsetY: 0.5 });
  assert.ok(zpl.includes('^PW240')); // 90°：物理画布宽高互换
  assert.ok(zpl.includes('^LL400'));
  assert.ok(zpl.includes('^A0R,'));
  assert.ok(zpl.includes('ROT: 90'));
  assert.ok(zpl.includes('OFF: 8,4 dot'));
  assert.equal(validateRawPayload('zpl', zpl).ok, true);

  const flip = buildCalibrationZpl({ dpi: 203, rotation: 180 });
  assert.ok(flip.includes('^POI'));
  assert.ok(flip.includes('^A0N,'));
});

test('buildCalibrationTspl：SIZE/介质/浓度/旋转/偏移齐全，且自身通过 TSPL 安全校验', () => {
  const tspl = buildCalibrationTspl({ printerName: 'TSC TE200', dpi: 203, width: 50, height: 30, sensor: 'gap', darkness: 10, offsetX: 1, offsetY: 0.5, rotation: 90 });
  assert.ok(tspl.startsWith('SIZE 30.0 mm, 50.0 mm'));
  assert.ok(tspl.includes('GAP 2 mm, 0 mm'));
  assert.ok(tspl.includes('DIRECTION 1'));
  assert.ok(tspl.includes('DENSITY 5'));
  assert.ok(tspl.includes('"3",270,'));
  assert.ok(tspl.includes('CCCAP-PLB TEST'));
  assert.ok(tspl.includes('ROT: 90'));
  assert.ok(tspl.includes('OFF: 8,4 dot'));
  assert.ok(tspl.trimEnd().endsWith('PRINT 1,1'));
  assert.equal(validateRawPayload('tspl', tspl).ok, true);

  // 非法参数回落；名称中的引号/非 ASCII 不会破坏 TSPL 帧
  const safe = buildCalibrationTspl({ printerName: '标签机 "TSC"\nPRINT 99', dpi: 999, sensor: 'weird', darkness: 999 });
  assert.ok(safe.startsWith('SIZE 50.0 mm, 30.0 mm'));
  assert.ok(safe.includes('GAP 2 mm, 0 mm'));
  assert.ok(safe.includes('DENSITY 15'));
  assert.ok(safe.trimEnd().endsWith('PRINT 1,1'));
  assert.equal(validateRawPayload('tspl', safe).ok, true);
});
