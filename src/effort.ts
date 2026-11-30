/**
 * The thinking depths a model request can ask for. A module of its own so that the desktop's interface code, which
 * reads subagent and extension types, never compiles the model client to get them.
 */
export const EFFORT_LEVELS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function isEffortLevel(value: unknown): value is EffortLevel {
  return EFFORT_LEVELS.some((level) => level === value);
}

/** Keep a saved or delegated preference usable when the next model offers fewer levels. */
export function supportedEffort(
  requested: string,
  levels?: readonly EffortLevel[],
  provider?: string,
): string {
  if (!requested || !levels) return requested;
  if (
    provider === 'deepseek' &&
    requested === 'xhigh' &&
    !levels.includes('xhigh') &&
    levels.includes('high')
  )
    return 'high';
  const rank = EFFORT_LEVELS.findIndex((level) => level === requested);
  return (
    levels.find((level) => EFFORT_LEVELS.indexOf(level) >= rank) ??
    levels.at(-1) ??
    ''
  );
}
