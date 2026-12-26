import { METER_PARTS, meterClass } from 'circle-design/components/meter';
import { usageClass, USAGE_PARTS } from 'circle-design/components/plan-usage';
import type { CSSProperties } from 'react';
import type { PlanUsageView } from '../../../../src/plan_usage';
import { locale, t } from '../i18n';
import { limitState, nearestLimit, usedPercent } from '../model/plan-usage';
import { fullTime, shownTime } from '../model/time';

type PlanRead = Extract<PlanUsageView, { state: 'read' }>;
// Whole words for each: Chinese writes a period and what is said of it without a space between
const LIMITS: Record<
  PlanRead['limits'][number]['kind'],
  { name: () => string; usage: () => string; usedUp: () => string }
> = {
  rolling: {
    name: () => t('5 hours'),
    usage: () => t('5 hours usage'),
    usedUp: () => t('5 hours used up'),
  },
  weekly: {
    name: () => t('week'),
    usage: () => t('week usage'),
    usedUp: () => t('week used up'),
  },
  monthly: {
    name: () => t('month'),
    usage: () => t('month usage'),
    usedUp: () => t('month used up'),
  },
};
const width = (percent: number) => ({ '--v': `${percent}%` }) as CSSProperties;

/** The limits of the plan, a row for each: the body of the overview's usage card. */
export function PlanUsageRows({ usage }: { usage: PlanRead }) {
  return (
    <>
      <ul className={usageClass()}>
        {usage.limits.map((limit) => {
          const state = limitState(limit);
          const percent = usedPercent(limit);
          const words = LIMITS[limit.kind];
          const reset =
            limit.resetsAt &&
            t('resets {time}', { time: shownTime(limit.resetsAt) });
          return (
            <li key={limit.kind} className={USAGE_PARTS.row} data-state={state}>
              <span className={USAGE_PARTS.name}>{words.name()}</span>
              <span className={meterClass({ thin: true })} data-state={state}>
                <span
                  className={METER_PARTS.track}
                  role="meter"
                  aria-label={words.usage()}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                  aria-valuetext={[
                    limit.reached
                      ? t('used up')
                      : t('used {percent}%', { percent }),
                    reset,
                  ]
                    .filter(Boolean)
                    .join(locale() === 'zh-CN' ? '，' : ', ')}
                >
                  <span className={METER_PARTS.fill} style={width(percent)} />
                </span>
              </span>
              <span className={USAGE_PARTS.pct}>
                {limit.reached ? t('used up') : `${percent}%`}
              </span>
              <span
                className={USAGE_PARTS.reset}
                title={limit.resetsAt && fullTime(limit.resetsAt)}
              >
                {reset}
              </span>
            </li>
          );
        })}
      </ul>
      {usage.problem && (
        <p className={USAGE_PARTS.note}>
          {t('as of {time}; nothing newer could be read', {
            time: shownTime(usage.readAt),
          })}
        </p>
      )}
    </>
  );
}

/** The folded card's words: the limit nearest to its end, beside a short bar. */
export function PlanUsageSummary({ usage }: { usage: PlanRead }) {
  const nearest = nearestLimit(usage.limits);
  if (!nearest) return null;
  const percent = usedPercent(nearest);
  const words = LIMITS[nearest.kind];
  return (
    <>
      <span>
        {nearest.reached ? words.usedUp() : `${words.name()} ${percent}%`}
      </span>
      <span
        className={`${meterClass({ thin: true })} ${USAGE_PARTS.top}`}
        data-state={limitState(nearest)}
        aria-hidden
      >
        <span className={METER_PARTS.track}>
          <span className={METER_PARTS.fill} style={width(percent)} />
        </span>
      </span>
    </>
  );
}
