import { api, qs } from './api';

// Shared box lookup helpers (v1.30.7 batch ②): all three scan entry points
// (BatchRecord / Locations / StorageOverview) resolve box codes through the
// server instead of matching against a locally truncated 500-box list.
// Exact matching is done server-side (code= / exact=1); fuzzy search is only
// ever shown as a human-picked candidate list, never auto-selected.

export type BoxTrailNode = { id: string; name: string };

export type BoxLookupRow = {
  id: string;
  name?: string;
  code?: string;
  domain?: string;
  device?: string;
  level?: string | null;
  path?: string;
  rows?: number;
  cols?: number;
  totalSlots?: number;
  occupied?: number;
  isolates?: number;
  abnormal?: number;
  trail?: BoxTrailNode[];
};

export function boxDisplayName(b: Pick<BoxLookupRow, 'id' | 'name' | 'code'>): string {
  return b.name || b.code || b.id;
}

export function boxTrail(b: BoxLookupRow): BoxTrailNode[] {
  if (Array.isArray(b.trail) && b.trail.length) return b.trail;
  return [{ id: b.id, name: boxDisplayName(b) }];
}

// One-line human summary used in candidate pickers: location path · code · free slots.
export function boxSummary(b: BoxLookupRow): string {
  const parts: string[] = [];
  if (b.path) parts.push(b.path);
  if (b.code) parts.push(`编码 ${b.code}`);
  if (b.totalSlots && b.totalSlots > 0) {
    const free = Math.max(0, b.totalSlots - (b.occupied || 0));
    parts.push(`余 ${free} 孔（共 ${b.totalSlots} 孔）`);
  } else {
    parts.push('未设孔位容量');
  }
  return parts.join(' · ');
}

export async function lookupBoxes(opts: {
  domain?: string;
  exactTerm?: string;
  q?: string;
  limit?: number;
  offset?: number;
  ids?: string;
}): Promise<{ rows: BoxLookupRow[]; total: number }> {
  const params: Record<string, any> = { domain: opts.domain, limit: opts.limit, offset: opts.offset, ids: opts.ids };
  const exact = (opts.exactTerm || '').trim();
  if (exact) {
    // Server-side exact match on box code OR box name (case-insensitive, trimmed).
    params.code = exact;
  } else {
    const term = (opts.q || '').trim();
    if (!term) return { rows: [], total: 0 };
    params.q = term;
  }
  const r = await api<{ rows?: BoxLookupRow[]; total?: number }>('/api/storage/boxes' + qs(params));
  const rows = r.rows || [];
  return { rows, total: typeof r.total === 'number' ? r.total : rows.length };
}
