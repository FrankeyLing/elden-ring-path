import {check, label} from './contract.js';
import type {Passage} from './passage.js';
import {createPlanner, type Search} from './solve.js';

export type WaypointBook = Readonly<{
  nodes: Record<string, string>;
  edges: [string, string][];
}>;

// A reference can join verified walks but never replace a walk or enter its distance index.
// 地点参考可以串接已核实的步行段，不能替代已有路段，也不计入步行里程。
export function itineraryHints(book: WaypointBook | undefined, graces: Set<string>,
                               outgoing: Map<string, Set<string>>) {
  if (book === undefined) return;
  check(book && book.nodes && typeof book.nodes === 'object' && !Array.isArray(book.nodes)
    && Array.isArray(book.edges), 'waypoint registry');
  const names = new Map(Object.entries(book.nodes));
  for (const [id, name] of names)
    check(label(id) && label(name) && !graces.has(id), 'waypoint name');
  const known = (id: string) => graces.has(id) || names.has(id);
  const edges = book.edges.map(pair => {
    check(Array.isArray(pair) && pair.length === 2, 'waypoint pair');
    const [from, to] = pair;
    check(known(from) && known(to) && !outgoing.get(from)?.has(to), 'waypoint direction');
    return {id: 'waypoint:' + JSON.stringify(pair), from, to, risk: 0, cost: 1};
  });
  if (!edges.length) return;

  // Minimize uncovered sections first. The existing planner breaks ties by number of legs.
  // 先让缺少轨迹的段数最少，同分时由现有规划器选择段数更少的行程。
  return (walks: Passage[]) => {
    const planner = createPlanner([...edges, ...walks.map(edge => ({...edge, cost: 0}))], null);
    return (query: Search) => {
      const {walk} = planner.solve(query);
      if (walk.state !== 'available' || !walk.score) return;
      return [query.from, ...walk.route.map(edge => edge.to)].map(id =>
        names.has(id) ? {id, name: names.get(id)!} : {id});
    };
  };
}
