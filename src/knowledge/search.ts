// knowledgeTokens follows Circle Hub hub/records/space-index.ts; normalization is for search only.
import { wellFormedText } from './unicode.js';
export const MAX_INDEX_BYTES = 1024 * 1024;
/** Adjacent Unicode letters/numbers in each word; an isolated character retains its own token. */
export function knowledgeTokens(
  text: string,
  byteLimit = MAX_INDEX_BYTES,
): string[] {
  const out = new Set<string>();
  let bytes = 64;
  const add = (token: string) => {
    if (out.has(token)) return;
    bytes += Buffer.byteLength(token) + 4;
    if (bytes > byteLimit) throw new RangeError('knowledge search index limit');
    out.add(token);
  };
  for (const word of text
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{L}\p{N}_]+/gu) ?? []) {
    let previous: string | undefined,
      paired = false;
    for (const char of word) {
      if (previous !== undefined) {
        add(previous + char);
        paired = true;
      }
      previous = char;
    }
    if (!paired) add(word);
  }
  return [...out].sort();
}
// FTS never receives user syntax or punctuation: every token is an ASCII hex term.
export const indexTerms = (tokens: string[]): string =>
  tokens.map((token) => 't' + Buffer.from(token).toString('hex')).join(' ');
export function searchExpression(query: string): string | null {
  if (!wellFormedText(query) || Buffer.byteLength(query) > 4096)
    throw new RangeError('knowledge query limit');
  const tokens = knowledgeTokens(query, 16_384);
  return tokens.length ? indexTerms(tokens).split(' ').join(' AND ') : null;
}

/** Extracts search-normalized token frequencies using the unified Unicode bigram/term rules. */
export function lexicalTermFrequencies(
  text: string,
  byteLimit = MAX_INDEX_BYTES,
): { counts: Map<string, number>; length: number } {
  const counts = new Map<string, number>();
  let bytes = 64;
  let length = 0;
  const add = (token: string) => {
    if (!counts.has(token)) {
      bytes += Buffer.byteLength(token) + 4;
      if (bytes > byteLimit)
        throw new RangeError('knowledge search index limit');
    }
    counts.set(token, (counts.get(token) ?? 0) + 1);
    length++;
  };
  for (const word of text
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{L}\p{N}_]+/gu) ?? []) {
    let previous: string | undefined;
    let paired = false;
    for (const char of word) {
      if (previous !== undefined) {
        add(previous + char);
        paired = true;
      }
      previous = char;
    }
    if (!paired) add(word);
  }
  return { counts, length };
}

/** Deterministic BM25 lexical relevance score over normalized corpus frequencies. */
export function bm25LexicalScore(
  queryTokens: readonly string[],
  docCounts: ReadonlyMap<string, number>,
  docLength: number,
  docFreqs: ReadonlyMap<string, number>,
  totalDocs: number,
  avgDocLength: number,
  k1 = 1.5,
  b = 0.75,
): number {
  if (!queryTokens.length || docLength <= 0 || totalDocs <= 0) return 0;
  const avgLen = Math.max(avgDocLength, 1);
  let score = 0;
  for (const term of queryTokens) {
    const tf = docCounts.get(term) ?? 0;
    if (tf <= 0) continue;
    const df = docFreqs.get(term) ?? 0;
    const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
    const norm = tf + k1 * (1 - b + b * (docLength / avgLen));
    score += idf * ((tf * (k1 + 1)) / norm);
  }
  return score;
}

/** Saturates an unbounded BM25 score into [0, 1) for hybrid fusion. */
export function normalizeBm25Score(rawScore: number): number {
  if (!Number.isFinite(rawScore) || rawScore <= 0) return 0;
  return rawScore / (rawScore + 1);
}
