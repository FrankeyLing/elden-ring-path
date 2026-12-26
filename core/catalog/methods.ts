import type {Document, InitialSlot, Need, Site, Source} from './schema.js';

type Grant = Pick<Source, 'items' | 'details' | 'taskClaimId'>;

// Route identity stays fixed even if the same actor drops several independent items.
// 同一个敌人可以分别掉落不同物品，路线的编号始终保持不变。
export function recordId(source: Grant, itemId: string, site?: Site): string | null {
  if (!(site?.eligibleItems ?? source.items).includes(itemId)) throw new Error('Reward unavailable at this site');
  const claim = site?.claimId ?? source.taskClaimId;
  if (!claim) throw new Error('Missing claim site');
  const details = source.details;
  if (!details) return claim;
  if (details.mode === 'renewable') return null;
  if (details.mode === 'mausoleum') {
    if (!site?.mausoleumId) throw new Error('Missing mausoleum identity');
    return site.mausoleumId;
  }
  const shared = details.rewards.find(r => r.itemId === itemId)?.sharedId;
  if (shared) return shared;
  return details.mode === 'item' ? claim + '/' + itemId : claim;
}

export type Material = Need & Readonly<{owned: number; missing: number}>;

export function craftPlan(source: Pick<Source, 'method' | 'details'>, amount: number,
                          owned: Readonly<Record<string, number>> = {}) {
  const details = source.details;
  if (source.method !== '制作' || !details || details.rewards.length !== 1)
    throw new Error('Missing recipe');
  if (!Number.isSafeInteger(amount) || amount < 1) throw new RangeError('Invalid requested quantity');
  const output = details.rewards[0]!.quantity;
  const batches = Math.ceil(amount / output);
  const produced = batches * output;
  if (!Number.isSafeInteger(produced)) throw new RangeError('Craft output exceeds the supported range');
  const totals = new Map<string, Need>();
  for (const need of details.needs) {
    if (need.role !== 'material' && need.role !== 'container') continue;
    const quantity = (totals.get(need.itemId)?.quantity ?? 0) + batches * need.quantity;
    if (!Number.isSafeInteger(quantity)) throw new RangeError('Ingredient count exceeds the supported range');
    totals.set(need.itemId, {...need, quantity});
  }
  const materials: Material[] = [...totals.values()].map(need => {
    const count = owned[need.itemId] ?? 0;
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('Invalid ingredient quantity');
    return {...need, owned: count, missing: Math.max(0, need.quantity - count)};
  });
  return {batches, produced, materials};
}

type Entry = Omit<InitialSlot, 'className'> & {sourceId: string};

export function startingKit(data: Document) {
  const groups = new Map(data.startingClasses?.map(name => [name, [] as Entry[]]));
  const keepsakes: Entry[] = [], gestures: Entry[] = [];
  for (const source of data.sources) {
    if (source.method !== '初始装备' || !source.details) continue;
    const {initialSlots, rewards} = source.details;
    if (!initialSlots) {
      for (const {itemId, name, quantity} of rewards)
        gestures.push({slot: '肢体动作', itemId, name, quantity, sourceId: source.sourceId});
      continue;
    }
    for (const {className, ...entry} of initialSlots) {
      const rows = className === null ? keepsakes : groups.get(className)!;
      rows.push({...entry, sourceId: source.sourceId});
    }
  }
  const order = ['右手', '右手备用', '左手', '左手备用', '箭袋', '备用箭袋',
    '记忆一', '记忆二', '头部', '身体', '手臂', '腿部', '道具'];
  const classes = [...groups].map(([name, rows]) => {
    const menu = rows[0]?.menu;
    if (rows.some(row => row.menu !== menu) || new Set(rows.map(row => row.slot)).size !== rows.length)
      throw new Error('Inconsistent starting slots: ' + name);
    return {name, menu, rows: rows.sort((a, b) => order.indexOf(a.slot) - order.indexOf(b.slot))};
  });
  const menus = [...classes, ...keepsakes].map(row => row.menu).filter(id => id !== undefined);
  if (new Set(menus).size !== menus.length) throw new Error('Duplicate starting menu');
  return {classes, keepsakes, gestures};
}

// Numeric links use the original menu keys. The display order changes with the catalog.
// 数字链接按原始菜单编号还原，目录中的显示顺序可能改变。
export function selectStartingKit(kit: ReturnType<typeof startingKit>,
                                  selection: {start?: string; compare?: string; gift?: string}) {
  const {start, compare, gift} = selection;
  if (!start && (compare || gift)) return null;
  const matches = (key: string) => (row: {name: string; menu?: number | undefined; itemId?: string}) =>
    row.name === key || row.itemId === key || (row.menu !== undefined && String(row.menu) === key);
  const left = start ? kit.classes.find(matches(start)) : kit.classes[0];
  if (!left) return null;
  const others = kit.classes.filter(c => c !== left);
  const right = compare ? others.find(matches(compare)) : others.find(c => c.name === '武士') ?? others[0];
  const keepsake = gift ? kit.keepsakes.find(matches(gift)) : undefined;
  if ((compare && !right) || (gift && !keepsake)) return null;
  return {left, right, others, keepsake};
}
