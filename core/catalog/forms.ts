import {nameKey} from './names.js';
import type {Item, Source} from './schema.js';

type Form = Readonly<{name: string; en: string; todoId: string}>;

// Only a reward in a retained source defines a form. An alias alone cannot authorize a location.
// 只有保留的来源能证明实际奖励。搜索别名单独出现时不能据此推荐地点。
export function indexForms(items: ReadonlyMap<string, Item>, sources: ReadonlyMap<string, Source[]>) {
  const variants = new Map<string, readonly Form[]>();
  const targets = new Map<string, {itemId: string; form: string}>();
  for (const [id, grants] of sources) {
    const item = items.get(id)!;
    const names = new Map<string, Form>();
    for (const source of grants) {
      for (const reward of source.details?.rewards ?? []) {
        if (reward.itemId !== id) continue;
        const {name} = reward;
        const en = reward.en || (name === item.name ? item.en : '');
        const previous = names.get(name);
        if (previous?.en && en && previous.en !== en) throw new Error('Ambiguous reward: ' + id);
        if (!previous?.en) names.set(name, {name, en, todoId: 'form:' + JSON.stringify([id, name])});
      }
    }
    if (!names.size || (names.size === 1 && names.has(item.name))) continue;
    variants.set(id, [...names.values()]);
    for (const {name, todoId} of names.values()) {
      if (items.has(todoId)) throw new Error('Ambiguous task identity');
      targets.set(todoId, {itemId: id, form: name});
    }
  }

  function forms(id: string) {
    return variants.get(id) ?? [];
  }

  function match(id: string, text: string) {
    if (!variants.has(id)) return;
    const key = nameKey(text);
    return forms(id).find(f => nameKey(f.name) === key || (f.en && nameKey(f.en) === key));
  }

  function permits(source: Source, id: string, form?: string) {
    return form === undefined || !!source.details?.rewards.some(r => r.itemId === id && r.name === form);
  }

  // Reverse the exchange at the same rank. Its ingredients can start at a lower rank.
  // 反向转换要匹配同一强化等级，合成材料的初始等级可以更低。
  function reverseReward(source: Source) {
    const swap = source.details?.conversion;
    if (!swap) return;
    const {inputItemId, outputItemId, rank} = swap;
    const other = sources.get(inputItemId)?.find(row => {
      const back = row.details?.conversion;
      return back?.inputItemId === outputItemId && back.outputItemId === inputItemId && back.rank === rank;
    });
    return other?.details?.rewards.find(reward => reward.itemId === inputItemId);
  }

  function todoTarget(id: string): {itemId: string; form?: string} | undefined {
    return targets.get(id) ?? (sources.has(id) ? {itemId: id} : undefined);
  }
  return {forms, match, permits, reverseReward, todoTarget};
}
