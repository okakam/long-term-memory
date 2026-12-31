/** 順位だけで一覧を合わせる。`weights`は一覧ごとの重みで、省略時はすべて1。 */
export function rrfMerge<T>(lists: T[][], keyOf: (item: T) => string, k = 60, weights: number[] = []): T[] {
  const scores = new Map<string, number>();
  const kept = new Map<string, T>();
  for (const [listIndex, list] of lists.entries()) {
    const weight = weights[listIndex] ?? 1;
    list.forEach((item, index) => {
      const key = keyOf(item);
      scores.set(key, (scores.get(key) ?? 0) + weight / (k + index + 1));
      if (!kept.has(key)) kept.set(key, item);
    });
  }
  return [...kept.keys()]
    .sort((left, right) => scores.get(right)! - scores.get(left)!)
    .map((key) => kept.get(key)!);
}
