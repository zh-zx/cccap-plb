// Shared exact-match scan resolver for isolate / storage-box scan entry points
// (v1.30.9 batch ② S2). Exact isolate number and exact box code/name are always
// checked together; a collision is returned as `ambiguous` for candidate review,
// and lookup failures are surfaced as `error` — never silently turned into
// "not found" or an automatic add.

export type IsoRow = {
  id: string;
  isolate_no: string;
  country?: string | null;
  region?: string | null;
  last_activation_date?: string | null;
};

export type BoxRow = {
  id: string;
  code?: string | null;
  name?: string | null;
  [key: string]: unknown;
};

export type ScanLookup = {
  exactIsolates(code: string): Promise<IsoRow[]>;
  exactBoxes(code: string): Promise<BoxRow[]>;
  fuzzyIsolates(code: string): Promise<IsoRow[]>;
  fuzzyBoxes(code: string): Promise<BoxRow[]>;
};

export type ScanResolution =
  | { kind: 'add-isolate'; isolate: IsoRow }
  | { kind: 'pick-box'; box: BoxRow }
  | { kind: 'box-not-selectable'; box: BoxRow }
  | { kind: 'ambiguous'; reason: 'both' | 'multi-isolate' | 'multi-box'; isolates: IsoRow[]; boxes: BoxRow[] }
  | { kind: 'fuzzy'; isolates: IsoRow[]; boxes: BoxRow[] }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string };

function norm(v: unknown): string {
  return String(v ?? '').trim().toLowerCase();
}

function dedupeById<T extends { id: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of rows || []) {
    if (!r || r.id == null) continue;
    const id = String(r.id);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(r);
  }
  return out;
}

function errMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  const m = String((err as any)?.message ?? err ?? '').trim();
  return m || '查询失败';
}

export async function resolveScanCode(
  rawCode: string,
  lookup: ScanLookup,
  opts?: { canPickBox?: boolean },
): Promise<ScanResolution> {
  const code = String(rawCode ?? '').trim();
  if (!code) return { kind: 'not-found' };
  const key = code.toLowerCase();
  const canPickBox = opts?.canPickBox !== false;

  // Phase 1: exact match against both isolate numbers and box code/name.
  let exactIsoRaw: IsoRow[];
  let exactBoxRaw: BoxRow[];
  try {
    [exactIsoRaw, exactBoxRaw] = await Promise.all([
      lookup.exactIsolates(code),
      lookup.exactBoxes(code),
    ]);
  } catch (err) {
    return { kind: 'error', message: errMessage(err) };
  }
  const exactIsolates = dedupeById((exactIsoRaw || []).filter((r) => norm(r.isolate_no) === key));
  const exactBoxes = dedupeById(
    (exactBoxRaw || []).filter((r) => norm(r.code) === key || norm(r.name) === key),
  );

  if (exactIsolates.length || exactBoxes.length) {
    if (exactIsolates.length === 1 && exactBoxes.length === 0) {
      return { kind: 'add-isolate', isolate: exactIsolates[0] };
    }
    if (exactIsolates.length === 0 && exactBoxes.length === 1) {
      return canPickBox
        ? { kind: 'pick-box', box: exactBoxes[0] }
        : { kind: 'box-not-selectable', box: exactBoxes[0] };
    }
    const reason: 'both' | 'multi-isolate' | 'multi-box' =
      exactIsolates.length > 0 && exactBoxes.length > 0
        ? 'both'
        : exactIsolates.length > 1
          ? 'multi-isolate'
          : 'multi-box';
    return { kind: 'ambiguous', reason, isolates: exactIsolates, boxes: exactBoxes };
  }

  // Phase 2: fuzzy suggestions (never auto-added).
  let fuzzyIsolates: IsoRow[];
  let fuzzyBoxes: BoxRow[];
  try {
    [fuzzyIsolates, fuzzyBoxes] = await Promise.all([
      lookup.fuzzyIsolates(code),
      canPickBox ? lookup.fuzzyBoxes(code) : Promise.resolve([] as BoxRow[]),
    ]);
  } catch (err) {
    return { kind: 'error', message: errMessage(err) };
  }
  const fi = dedupeById(fuzzyIsolates || []);
  const fb = dedupeById(fuzzyBoxes || []);
  if (!fi.length && !fb.length) return { kind: 'not-found' };
  return { kind: 'fuzzy', isolates: fi, boxes: fb };
}
