import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGenotypes, serializeGenotypes, normalizeSample, mapPseudoGenotype } from '../src/services/fta.js';

test('基因型多值：解析/序列化/伪基因型映射', () => {
  assert.deepEqual(parseGenotypes('EU_13_A2, US-11'), ['EU_13_A2', 'US-11']);
  assert.deepEqual(parseGenotypes('["A"]'), ['A']);
  assert.deepEqual(parseGenotypes(''), []);
  assert.equal(serializeGenotypes(['A', 'B']), '["A","B"]');
  assert.equal(mapPseudoGenotype('Failed').result_status, 'Failed');
  assert.equal(mapPseudoGenotype('存疑').result_status, '存疑');
  assert.equal(mapPseudoGenotype('chk').result_status, '对照');
  assert.equal(mapPseudoGenotype('EU_8_A1').result_status, '成功');
});

test('规整样本：数值清洗/多值基因型/伪值优先状态', () => {
  const r = normalizeSample({
    genotype: 'EU_13_A2, EU_33_A2',
    longitude: '116.41',
    latitude: '',
    well_no: 'A12',
  });
  assert.equal(r.genotype_json, '["EU_13_A2","EU_33_A2"]');
  assert.equal(r.result_status, '成功');
  assert.equal(r.longitude, 116.41);
  assert.equal(r.latitude, null);
  assert.equal(r.well_no, null);
});
