// Golden byte tests for the raw label encoders (ZPL II / TSPL2).
// Output must be deterministic: the same template + items + profile always
// produces exactly these bytes, so any accidental format change is caught here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderZpl, renderTspl, parseElements, fieldOf } from '../src/services/label-raw.js';

const tpl = (elements, extra = {}) => ({ width: 50, height: 30, elements_json: JSON.stringify(elements), ...extra });
const TEXT = { type: 'text', bind: 'isolate_no', x: 3, y: 2, fontSize: 9 };
const item = { isolate_no: 'PLB-001' };

test('renderZpl：倍速布局精确字节（203dpi，无档案）', () => {
  const { zpl } = renderZpl(tpl([TEXT]), [item]);
  assert.equal(zpl, [
    '^XA',
    '^PW400',
    '^LL240',
    '^LH0,0',
    '^CI28',
    '^PON',
    '^FO24,16^A0N,25,25^FDPLB-001^FS',
    '^PQ1',
    '^XZ',
  ].join('\n'));
});

test('renderZpl：校准档案（dpi/浓度/介质/偏移/份数）全部进入字节', () => {
  const { zpl } = renderZpl(tpl([TEXT]), [item], {
    profile: { dpi: 203, sensor: 'blackmark', darkness: 12, offsetX: 1, offsetY: 0.5, rotation: 0 },
    copies: 2,
  });
  assert.equal(zpl, [
    '^XA',
    '^PW400',
    '^LL240',
    '^LH0,0',
    '^CI28',
    '^PON',
    '~SD12',
    '^MNM',
    '^FO32,20^A0N,25,25^FDPLB-001^FS',
    '^PQ2',
    '^XZ',
  ].join('\n'));
});

test('renderZpl：整张旋转 90/180/270 的布局（宽高互换、字段方向、^PO 翻转）', () => {
  const p = (rotation) => renderZpl(tpl([TEXT]), [item], { profile: { dpi: 203, rotation } }).zpl;
  // 90：顺时针 90 = 字段 R 方向 + 画布宽高互换；^FO 锚点按旋转后包围盒换算
  assert.equal(p(90), [
    '^XA', '^PW240', '^LL400', '^LH0,0', '^CI28', '^PON',
    '~SD10', '^MNY', '^FO199,24^A0R,25,25^FDPLB-001^FS', '^PQ1', '^XZ',
  ].join('\n'));
  // 180：仅固件整张翻转（^POI），坐标不变（镜像偏移由渲染端预补偿）
  assert.equal(p(180), [
    '^XA', '^PW400', '^LL240', '^LH0,0', '^CI28', '^POI',
    '~SD10', '^MNY', '^FO24,16^A0N,25,25^FDPLB-001^FS', '^PQ1', '^XZ',
  ].join('\n'));
  // 270：90 布局 + ^POI
  assert.equal(p(270), [
    '^XA', '^PW240', '^LL400', '^LH0,0', '^CI28', '^POI',
    '~SD10', '^MNY', '^FO199,24^A0R,25,25^FDPLB-001^FS', '^PQ1', '^XZ',
  ].join('\n'));
});

test('renderZpl：偏移在 180/270 下预镜像，翻转后物理位移仍为 +offset', () => {
  const p = (rotation) => renderZpl(tpl([TEXT]), [item], { profile: { dpi: 203, rotation, offsetX: 1, offsetY: 0.5 } }).zpl;
  assert.match(p(0), /\^FO32,20\^/);   // 24+8, 16+4
  assert.match(p(90), /\^FO207,28\^/); // 199+8, 24+4
  assert.match(p(180), /\^FO16,12\^/); // 24-8, 16-4（固件再翻回来 → 物理 +8,+4）
  assert.match(p(270), /\^FO191,20\^/);
});

test('renderZpl：文本与字段值清洗（^ ~ 换行 NUL 不得进入字节流）', () => {
  const els = [
    { type: 'text', value: 'A^B~C', x: 3, y: 2, fontSize: 9 },
    { type: 'barcode', symbology: 'code128', bind: 'isolate_no', x: 3, y: 8, h: 10 },
  ];
  const { zpl } = renderZpl(tpl(els), [{ isolate_no: 'X^Y\nZ\0' }]);
  assert.ok(zpl.includes('^FDA B C^FS'));
  assert.ok(zpl.includes('^FDX Y Z ^FS'));
  assert.ok(!zpl.includes('\0'));
  // 帧完整性：^XA / ^XZ 各一次且以 ^XZ 结尾
  assert.equal((zpl.match(/\^XA/g) || []).length, 1);
  assert.equal((zpl.match(/\^XZ/g) || []).length, 1);
  assert.ok(zpl.endsWith('^XZ'));
});

test('renderZpl：码制映射（线性码/QR/DataMatrix/PDF417）', () => {
  const bc = (symbology) => renderZpl(tpl([{ type: 'barcode', symbology, bind: 'isolate_no', x: 3, y: 2, h: 10 }]), [item]).zpl;
  assert.match(bc('code39'), /\^B3N,N,80,N,N\^FDPLB-001\^FS/);
  assert.match(bc('ean13'), /\^BEN,80,N,N\^FDPLB-001\^FS/);
  assert.match(bc('ean8'), /\^B8N,80,N,N\^FDPLB-001\^FS/);
  assert.match(bc('upc'), /\^BUN,80,N,N\^FDPLB-001\^FS/);
  assert.match(bc('itf'), /\^BIN,80,N,N\^FDPLB-001\^FS/);
  assert.match(bc('pdf417'), /\^B7N,80,2,0,0\^FDPLB-001\^FS/);
  assert.match(bc('code128'), /\^BY2\^BCN,80,N,N,N\^FDPLB-001\^FS/);
  assert.match(bc('qr'), /\^BQN,2,5\^FDLA,PLB-001\^FS/);
  assert.match(bc('datamatrix'), /\^BXN,5,200\^FDPLB-001\^FS/);
  // 旋转后 DataMatrix 的方位参数随字段方向走
  const dmRot = renderZpl(tpl([{ type: 'barcode', symbology: 'datamatrix', bind: 'isolate_no', x: 3, y: 2, h: 10 }]), [item], { profile: { dpi: 203, rotation: 90 } }).zpl;
  assert.match(dmRot, /\^BXR,5,200\^/);
});

test('renderZpl：份数夹取到 1..500', () => {
  assert.match(renderZpl(tpl([TEXT]), [item], { copies: 0 }).zpl, /\^PQ1\n/);
  assert.match(renderZpl(tpl([TEXT]), [item], { copies: 999 }).zpl, /\^PQ500\n/);
});

test('renderTspl：倍速布局精确字节', () => {
  const { tspl } = renderTspl(tpl([TEXT]), [item]);
  assert.equal(tspl, [
    'SIZE 50.0 mm, 30.0 mm',
    'GAP 2 mm, 0 mm',
    'DIRECTION 1',
    'CLS',
    'TEXT 24,16,"3",0,1,1,"PLB-001"',
    'PRINT 1,1',
    '',
  ].join('\n'));
});

test('renderTspl：档案参数（介质/浓度/偏移/份数）与 90° 宽高互换', () => {
  const prof = { dpi: 203, sensor: 'blackmark', darkness: 12, offsetX: 1, offsetY: 0.5, rotation: 90 };
  const { tspl } = renderTspl(tpl([TEXT]), [item], { profile: prof, copies: 3 });
  assert.equal(tspl, [
    'SIZE 30.0 mm, 50.0 mm',
    'BLINE 2 mm, 0 mm',
    'DIRECTION 1',
    'DENSITY 6',
    'CLS',
    'TEXT 207,28,"3",270,1,1,"PLB-001"',
    'PRINT 3,1',
    '',
  ].join('\n'));
  // 180：靠固件 DIRECTION 0 整张翻转
  const flip = renderTspl(tpl([TEXT]), [item], { profile: { dpi: 203, rotation: 180 } }).tspl;
  assert.match(flip, /^SIZE 50\.0 mm, 30\.0 mm\nGAP 2 mm, 0 mm\nDIRECTION 0\n/m);
});

test('renderTspl：字符串安全（双引号转单引号、换行压平、中文走 TST24.BF2）', () => {
  const els = [
    { type: 'text', value: 'A"B', x: 3, y: 2, fontSize: 9 },
    { type: 'text', value: '菌株编号', x: 3, y: 12, fontSize: 9 },
    { type: 'barcode', symbology: 'code128', bind: 'isolate_no', x: 3, y: 20, h: 10 },
  ];
  const { tspl } = renderTspl(tpl(els), [{ isolate_no: 'X"Y\nZ' }]);
  assert.ok(tspl.includes('"A\'B"'));
  assert.ok(tspl.includes('"TST24.BF2"'));
  assert.ok(tspl.includes('"X\'Y Z"'));
  assert.ok(!tspl.includes('\nZ')); // 换行没有把一条 TEXT 拆成两行
});

test('parseElements / fieldOf：非法 JSON 与超量元素的安全兜底', () => {
  assert.deepEqual(parseElements('not json'), []);
  assert.deepEqual(parseElements('{"a":1}'), []);
  const many = JSON.stringify(Array.from({ length: 500 }, () => ({ type: 'text' })));
  assert.equal(parseElements(many).length, 200);
  assert.equal(fieldOf({ isolate_no: 'A', sample_no: 'B' }, 'code'), 'A');
  assert.equal(fieldOf({ sample_no: 'B' }, 'code'), 'B');
  assert.equal(fieldOf({ batch: '' }, 'batch'), '');
  assert.equal(fieldOf({}, 'missing'), '');
});
