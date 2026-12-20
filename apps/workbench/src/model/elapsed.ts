import { t } from '../i18n/index.ts';

/**
 * A duration as the window writes it. The runtime and the clocks give it in the terminal's
 * form (`12.4s`, `3m 5s`, `1h 2m`), which English keeps; Chinese reads `12.4 秒`,
 * `3 分 5 秒`, `1 小时 2 分`. Anything else is shown as it came.
 */
export function elapsedText(value: string): string {
  const [, hours, minutes, seconds] =
    /^(?:(\d+)h )?(?:(\d+)m(?: |$))?(?:(\d+(?:\.\d+)?)s)?$/.exec(value) ?? [];
  if (hours !== undefined && minutes !== undefined && seconds === undefined)
    return t('{hours}h {minutes}m', { hours, minutes });
  if (hours === undefined && minutes !== undefined && seconds !== undefined)
    return t('{minutes}m {seconds}s', { minutes, seconds });
  if (hours === undefined && minutes === undefined && seconds !== undefined)
    return t('{seconds}s', { seconds });
  return value;
}
