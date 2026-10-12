import { all } from '../db/connection.js';

const rows = (sql, p = []) => all(sql, p).map(r => ({ k: r.k, c: r.c }));

export function summary() {
  return {
    samples_total: all('SELECT COUNT(*) c FROM fta_sample')[0].c,
    isolates_total: all('SELECT COUNT(*) c FROM isolate')[0].c,
    by_result: rows('SELECT result_status k, COUNT(*) c FROM fta_sample GROUP BY result_status'),
    by_country: rows("SELECT country k, COUNT(*) c FROM fta_sample WHERE country IS NOT NULL AND country<>'' GROUP BY country ORDER BY c DESC"),
    by_host: rows("SELECT COALESCE(NULLIF(host,''),'未注明') k, COUNT(*) c FROM fta_sample GROUP BY k ORDER BY c DESC"),
    by_year: rows("SELECT COALESCE(NULLIF(collect_year,''),'未填') k, COUNT(*) c FROM fta_sample GROUP BY k ORDER BY k"),
    by_genotype: rows("SELECT j.value k, COUNT(*) c FROM fta_sample s, json_each(s.genotype_json) j WHERE s.genotype_json <> '[]' GROUP BY k ORDER BY c DESC LIMIT 25"),
  };
}

export function mapPoints({ bucket } = {}) {
  if (bucket && bucket > 0) {
    return { mode: 'grid', points: all('SELECT ROUND(longitude/?)*? lng, ROUND(latitude/?)*? lat, COUNT(*) c FROM fta_sample WHERE longitude IS NOT NULL AND latitude IS NOT NULL GROUP BY lng, lat', [bucket, bucket, bucket, bucket]).map(r => ({ lng: r.lng, lat: r.lat, count: r.c })) };
  }
  const points = all("SELECT longitude lng, latitude lat, country, host, result_status result, genotype_json g FROM fta_sample WHERE longitude IS NOT NULL AND latitude IS NOT NULL LIMIT 20000").map(r => ({ lng: r.lng, lat: r.lat, country: r.country, host: r.host, result: r.result, genotypes: JSON.parse(r.g || '[]') }));
  return { mode: 'raw', points };
}

export function byCountry() { return rows("SELECT country k, COUNT(*) c FROM fta_sample WHERE country IS NOT NULL AND country<>'' AND longitude IS NOT NULL GROUP BY country ORDER BY c DESC"); }
