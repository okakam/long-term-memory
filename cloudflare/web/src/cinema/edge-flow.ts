/** これより線が多いgraphで全部を動かすと、描画が追いつかない。 */
export const MAX_FLOWING_EDGES = 140;

/** 光を流す線か。何かを選んでいるときは、それにつながる線だけを流す。 */
export function isEdgeFlowing(edge: { source: string; target: string }, total: number, focused: string | null): boolean {
  if (focused) return edge.source === focused || edge.target === focused;
  return total <= MAX_FLOWING_EDGES;
}
