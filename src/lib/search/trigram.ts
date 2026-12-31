const MAX_QUERY_CHARS = 1000;

/**
 * 質問を3文字ずつに分けた、FTS5のOR検索の式。候補がなければnull。
 * 空白のない日本語の文は、そのままでは全体が1つの語になって一致しない。
 * 英数字の語は分けると関係のない語に当たるので、そのまま使う。ひらがなだけの3文字は、どの文にも出るので除く。
 */
export function trigramMatch(query: string): string | null {
  const head = [...query].slice(0, MAX_QUERY_CHARS).join('').toLowerCase();
  const terms = new Set<string>();
  for (const word of head.split(/[^\p{L}\p{N}]+/u)) {
    const chars = [...word];
    if (chars.length < 3) continue;
    if (/^[a-z0-9]+$/.test(word)) {
      terms.add(word);
      continue;
    }
    for (let i = 0; i + 3 <= chars.length; i += 1) {
      const term = chars.slice(i, i + 3).join('');
      if (!/^[ぁ-ん]+$/.test(term)) terms.add(term);
    }
  }
  return terms.size === 0 ? null : [...terms].map((term) => `"${term}"`).join(' OR ');
}
