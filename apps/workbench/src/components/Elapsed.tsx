import { useEffect, useReducer } from 'react';
import { duration } from '../../../../src/session_automation_text';
import { t } from '../i18n';
import { elapsedText } from '../model/elapsed';

/** Draws again as each full second of a time that goes on has passed; undefined for one that does not. */
export function useSeconds(ms: number | undefined): void {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (ms === undefined) return;
    const timer = setTimeout(tick, 1010 - (ms % 1000));
    return () => clearTimeout(timer);
  });
}
interface Timed {
  since?: number;
  elapsed?: string;
}
/**
 * How long a job or an agent has taken. While it runs the time is counted here: a snapshot
 * comes when something happens, and one long step reports nothing for minutes.
 */
export function useElapsed({ since, elapsed = '' }: Timed): string {
  const ms = since === undefined ? undefined : Math.max(0, Date.now() - since);
  useSeconds(ms);
  return ms === undefined ? elapsedText(elapsed) : duration(ms, t);
}
export function Elapsed({ of }: { of: Timed }) {
  return <>{useElapsed(of)}</>;
}
