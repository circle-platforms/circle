export function inheritedHeapOptions(
  sourceEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): { name: string; value: string } | undefined {
  const name = Object.keys(sourceEnv).find((key) =>
    platform === 'win32'
      ? key.toUpperCase() === 'NODE_OPTIONS'
      : key === 'NODE_OPTIONS',
  );
  const tokens =
    (name ? sourceEnv[name] : undefined)?.trim().split(/\s+/) ?? [];
  const kept: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (/^--max-old-space-size=\d+$/.test(token)) kept.push(token);
    else if (
      token === '--max-old-space-size' &&
      /^\d+$/.test(tokens[index + 1] ?? '')
    ) {
      kept.push(`--max-old-space-size=${tokens[index + 1]!}`);
      index++;
    }
  }
  return name && kept.length ? { name, value: kept.join(' ') } : undefined;
}
