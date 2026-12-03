'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MAX_RAW_BYTES, validateRawPayload, checkRawSendAllowed } = require('../safety');

test('validateRawPayload: ZPL frame must be complete and balanced', () => {
  assert.equal(validateRawPayload('zpl', '^XA\n^FO1,1^FDX^FS\n^XZ\n').ok, true);
  assert.match(validateRawPayload('zpl', '^XA\n^FO1,1^FDX^FS\n').error, /\^XZ/);
  assert.match(validateRawPayload('zpl', '^FO1,1^FDX^FS\n^XZ').error, /\^XA/);
  assert.match(validateRawPayload('zpl', '^XA^XA^XZ').error, /数量必须一致/);
  assert.match(validateRawPayload('zpl', '').error, /为空/);
  assert.match(validateRawPayload('zpl', '^XA\0^XZ').error, /NUL/);
  assert.match(validateRawPayload('zpl', '^XA' + 'A'.repeat(MAX_RAW_BYTES) + '^XZ').error, /2MB/);
});

test('validateRawPayload: TSPL needs SIZE and a final PRINT line', () => {
  assert.equal(validateRawPayload('tspl', 'SIZE 50 mm,30 mm\nTEXT 1,1,"3",0,1,1,"X"\nPRINT 1,1\n').ok, true);
  assert.match(validateRawPayload('tspl', 'TEXT 1,1,"3",0,1,1,"X"\nPRINT 1\n').error, /SIZE/);
  assert.match(validateRawPayload('tspl', 'SIZE 50 mm,30 mm\nTEXT 1,1,"3",0,1,1,"X"\n').error, /PRINT/);
  assert.match(validateRawPayload('zpl2', 'x').error, /不支持的直发协议/);
});

test('checkRawSendAllowed: fail-closed on missing/unconfirmed/mismatched profile', () => {
  const okProfile = { protocol: 'zpl', family: 'zpl', confirmed: true };
  assert.equal(checkRawSendAllowed({ printerId: 'Zebra ZT230', protocol: 'zpl', profile: okProfile }).ok, true);

  assert.match(checkRawSendAllowed({ printerId: '', protocol: 'zpl', profile: okProfile }).error, /指定打印机/);
  assert.match(checkRawSendAllowed({ printerId: 'Zebra ZT230', protocol: 'zpl', profile: null }).error, /尚未下发/);
  assert.match(checkRawSendAllowed({ printerId: 'Zebra ZT230', protocol: 'zpl', profile: { ...okProfile, confirmed: false } }).error, /尚未.*确认/);
  assert.match(checkRawSendAllowed({ printerId: 'Zebra ZT230', protocol: 'zpl', profile: { ...okProfile, protocol: 'driver' } }).error, /不一致/);
  assert.match(checkRawSendAllowed({ printerId: 'Brady BMP51', protocol: 'zpl', profile: { protocol: 'zpl', family: 'brady', confirmed: true } }).error, /卡死/);
  assert.match(checkRawSendAllowed({ printerId: 'TSC TE200', protocol: 'zpl', profile: { protocol: 'zpl', family: 'tspl', confirmed: true } }).error, /卡死/);
  assert.match(checkRawSendAllowed({ printerId: 'Zebra ZT230', protocol: 'tspl', profile: { protocol: 'tspl', family: 'zpl', confirmed: true } }).error, /卡死/);
});
