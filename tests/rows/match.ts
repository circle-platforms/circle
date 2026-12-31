// How the output of a row is compared with what came out. Exact unless it says otherwise:
// {"has": part} must be contained, {"lacks": part} must not.
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const matcher = (value: unknown): value is { has?: unknown; lacks?: unknown } =>
  object(value) &&
  Object.keys(value).length > 0 &&
  Object.keys(value).every((key) => key === 'has' || key === 'lacks');
/** A text that is compared with an object or a list is read as JSON: the standard output of a tool, a file. */
const read = (want: unknown, got: unknown): unknown => {
  if (
    typeof got !== 'string' ||
    !((object(want) && !matcher(want)) || Array.isArray(want))
  )
    return got;
  try {
    return JSON.parse(got);
  } catch {
    return got;
  }
};

/** A value as JSON can say it: a Set is a list, a Map an object, bytes are their text. */
export function plain(value: unknown): unknown {
  if (value === undefined) return null;
  return JSON.parse(
    JSON.stringify(value, (_key, one) =>
      one instanceof Set
        ? [...one]
        : one instanceof Map
          ? Object.fromEntries(one)
          : one?.type === 'Buffer' && Array.isArray(one.data)
            ? Buffer.from(one.data).toString('utf8')
            : one instanceof Uint8Array
              ? Buffer.from(one).toString('utf8')
              : one,
    ) ?? 'null',
  );
}

/** Contained: a text in a text, the named keys of an object, the elements of a list in their order among others; one element that is not a list in any element of one. */
function contains(want: unknown, found: unknown): boolean {
  const got = read(want, found);
  if (typeof want === 'string' && typeof got === 'string')
    return got.includes(want);
  if (Array.isArray(got)) {
    if (!Array.isArray(want)) return got.some((one) => contains(want, one));
    let from = 0;
    return want.every((one) => {
      while (from < got.length) if (contains(one, got[from++])) return true;
      return false;
    });
  }
  if (object(want))
    return (
      object(got) &&
      Object.entries(want).every(([key, one]) => contains(one, got[key]))
    );
  return want === got;
}

export function differences(
  want: unknown,
  found: unknown,
  at: string,
): string[] {
  const got = read(want, found);
  const differs = (word: string, part: unknown) => [
    `${at || '/'}: ${word} ${JSON.stringify(part)}, got ${JSON.stringify(got) ?? 'nothing'}`,
  ];
  if (matcher(want))
    return [
      ...('has' in want && !contains(want.has, got)
        ? differs('wanted to contain', want.has)
        : []),
      ...('lacks' in want
        ? [want.lacks]
            .flat()
            .filter((part) => contains(part, got))
            .flatMap((part) => differs('wanted not to contain', part))
        : []),
    ];
  if (Array.isArray(want) && Array.isArray(got) && want.length === got.length)
    return want.flatMap((one, k) => differences(one, got[k], `${at}/${k}`));
  if (object(want) && object(got))
    return [...new Set([...Object.keys(want), ...Object.keys(got)])].flatMap(
      (key) => differences(want[key], got[key], `${at}/${key}`),
    );
  return want === got ? [] : differs('wanted', want);
}
