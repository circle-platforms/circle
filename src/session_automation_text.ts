export type GoalStatus =
  'active' | 'paused' | 'complete' | 'impossible' | 'budget';

export type AutomationNotice =
  | {
      kind: 'goal';
      goal?: {
        reasonFromRuntime?: boolean;
        status: GoalStatus;
        objective: string;
        turns: number;
        tokens: number;
        budget?: number;
        reason: string;
      };
    }
  | {
      kind: 'loops';
      loops: { id: string; prompt: string; interval?: string; due: number }[];
    }
  | { kind: 'started'; id: string; prompt: string }
  | {
      kind: 'stopped' | 'finished';
      id: string;
      reason?: string;
      reasonFromRuntime?: boolean;
    };

type Words = (key: string, values?: Record<string, string | number>) => string;
const english: Words = (key, values) =>
  key.replace(/\{(\w+)\}/g, (token, k) => String(values?.[k] ?? token));

/** Localize the controls and counts; preserve objectives, evidence and model output. */
export function automationText(
  notice: AutomationNotice,
  t: Words = english,
): string {
  switch (notice.kind) {
    case 'goal': {
      const g = notice.goal;
      if (!g) return t('no goal');
      const usage = t('{turns} turns · {tokens} tokens', {
        turns: g.turns,
        tokens: g.budget === undefined ? g.tokens : `${g.tokens}/${g.budget}`,
      });
      const state = t('goal ' + g.status) + ' · ' + g.objective;
      return [
        state,
        usage,
        g.status === 'budget'
          ? t('token budget reached')
          : g.reasonFromRuntime
            ? t(g.reason)
            : g.reason,
      ]
        .filter(Boolean)
        .join('\n');
    }
    case 'loops':
      return (
        notice.loops
          .map((l) =>
            [
              l.id,
              l.interval ?? t('adaptive'),
              new Date(l.due).toISOString(),
              l.prompt,
            ].join(' · '),
          )
          .join('\n') || t('no session loops')
      );
    case 'started':
      return t('started loop {id} · {prompt}', {
        id: notice.id,
        prompt: notice.prompt,
      });
    case 'stopped':
      return [
        t('stopped loop {id}', { id: notice.id }),
        notice.reason && notice.reasonFromRuntime
          ? t(notice.reason)
          : notice.reason,
      ]
        .filter(Boolean)
        .join(' · ');
    case 'finished':
      return t('loop {id} finished', { id: notice.id });
  }
}
