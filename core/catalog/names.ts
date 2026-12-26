const categories = {
  accessory: {kind: 'accessory', label: '护符'},
  spirit_ash: {kind: 'item', label: '骨灰'},
  sorcery: {kind: 'spell', label: '魔法'},
  incantation: {kind: 'spell', label: '祷告'},
} as const;

export type Named = Readonly<{
  id: string;
  name: string;
  en: string;
  aliases: readonly string[];
  kind: string;
  category?: keyof typeof categories;
}>;

export function validCategory(row: Named) {
  const key = row.category;
  return key === undefined || (typeof key === 'string' && Object.hasOwn(categories, key)
    && categories[key].kind === row.kind);
}

type Label = { value: string; key: string; field: 'name' | 'en' | 'alias' | 'category' };
export type Hit = Readonly<{
  id: string;
  label: string;
  field: Label['field'];
  rank: 'exact' | 'prefix' | 'contains' | 'category';
}>;

// Preserve the length of a grade. Smithing Stone [1] must not match Smithing Stone [10].
// 等级保留完整边界。搜锻造石【1】时不能命中锻造石【10】。
export function nameKey(raw: string): string {
  return raw.normalize('NFKC').toLowerCase().trim()
    .replace(/(?:\(\s*(\d+)\s*\)|\[\s*(\d+)\s*\]|【\s*(\d+)\s*】)\s*$/u,
      (_, round, square, wide) => '[' + (round ?? square ?? wide) + ']')
    .replace(/[\s·'’‐‑-]+/gu, '');
}

function labels(record: Named): Label[] {
  const seen = new Set<string>();
  const result: Label[] = [];
  function put(value: string, field: Label['field']) {
    const key = nameKey(value);
    if (key && !seen.has(key)) {
      seen.add(key);
      result.push({ value, field, key });
    }
  }
  put(record.name, 'name');
  put(record.en, 'en');
  for (const alias of record.aliases) put(alias, 'alias');
  // The older map used a different family name. Keep the region suffix for exact searches.
  // 旧地图沿用“地图残片”一名。保留地区后缀，便于精确查找。
  if (record.kind === 'item' && record.name.startsWith('地图碎片：'))
    put(record.name.replace('地图碎片', '地图残片'), 'alias');
  if (record.category) put(categories[record.category].label, 'category');
  return result;
}

const rank = { exact: 0, prefix: 1, contains: 2, category: 3 };

export function indexNames(rows: Iterable<Named>) {
  const entries = Array.from(rows, record => ({ id: record.id, labels: labels(record) }));
  return (raw: string): Hit[] => {
    const key = nameKey(raw);
    if (!key) return [];
    const hits: Hit[] = [];
    for (const row of entries) {
      let best: Hit | undefined;
      for (const label of row.labels) {
        // Whole category words broaden a query only after actual names and aliases.
        // 只有完整类别词才会补充结果，物品名和别名始终排在前面。
        if (label.field === 'category') {
          if (!best && label.key === key) best = {id: row.id, label: label.value, field: 'category', rank: 'category'};
          continue;
        }
        const pos = label.key.indexOf(key);
        if (pos < 0) continue;
        const match = label.key === key ? 'exact' : pos === 0 ? 'prefix' : 'contains';
        if (!best || rank[match] < rank[best.rank]) {
          best = { id: row.id, field: label.field, label: label.value, rank: match };
        }
        if (match === 'exact') break;
      }
      if (best) hits.push(best);
    }
    return hits.sort((a, b) => rank[a.rank] - rank[b.rank] || a.label.length - b.label.length
      || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1));
  };
}
