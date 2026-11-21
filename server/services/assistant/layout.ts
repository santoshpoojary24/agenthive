import type { Graph } from '../automations/nodes.ts';

/** Place steps top to bottom by how far they are from the trigger, side by side when they branch. */
export function autoLayout(graph: Graph): Graph {
  const depth = new Map<string, number>();
  const out = new Map<string, string[]>();
  for (const e of graph.edges) out.set(e.source, [...(out.get(e.source) ?? []), e.target]);
  const triggers = graph.nodes.filter((n) => n.type.startsWith('trigger.'));
  const queue = triggers.map((t) => t.id);
  for (const t of queue) depth.set(t, 0);
  // longest-path depth; the graph is checked to be acyclic before this is called, the cap is only a safeguard
  for (let guard = 0; queue.length && guard < 5000; guard++) {
    const id = queue.shift()!;
    for (const next of out.get(id) ?? []) {
      const d = (depth.get(id) ?? 0) + 1;
      if (d > (depth.get(next) ?? -1)) {
        depth.set(next, d);
        queue.push(next);
      }
    }
  }
  const rows = new Map<number, number>();
  const nodes = graph.nodes.map((n) => {
    const d = depth.get(n.id) ?? 0;
    const col = rows.get(d) ?? 0;
    rows.set(d, col + 1);
    return { ...n, position: { x: 80 + col * 320, y: d * 150 } };
  });
  return { nodes, edges: graph.edges };
}
