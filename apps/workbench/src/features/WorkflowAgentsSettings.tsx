import { SECTION_PARTS, SETTING_PARTS } from 'circle-design/components/section';
import { BASE } from 'circle-design/base';
import { useEffect, useId, useState } from 'react';
import { useRuntime } from '../app/context';
import { Button, FIELD, SECTION, SETTING } from '../components/common';
import { t } from '../i18n';
import './task-panel.css';

/** How many subagents of one workflow run may work at once; a run keeps the number that it started with. */
export function WorkflowAgentsSettings() {
  const id = useId();
  const { snapshot, runtime, perform } = useRuntime();
  const { workflowAgents: current, workflowAgentsFixed: fixed } =
    snapshot.settings;
  const [typed, setTyped] = useState(String(current));
  const [asked, setAsked] = useState<number>();
  useEffect(() => setTyped(String(current)), [current]);
  const value = Number(typed);
  const valid = Number.isInteger(value) && value >= 1 && value <= 256;
  // Once the runtime has it: a save that failed leaves the number as it was
  const saved = asked === current && value === current;
  return (
    <section
      className={`${SECTION} settings-block task-limits-settings`}
      aria-label={t('workflows')}
    >
      <h2 className={SECTION_PARTS.title}>{t('workflows')}</h2>
      <div className={SETTING}>
        <span className={SETTING_PARTS.text}>
          <label htmlFor={id}>{t('subagents at once')}</label>
          <small className={SETTING_PARTS.hint}>
            {fixed
              ? t(
                  'the environment variable CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS decides it: {n} now',
                  { n: current },
                )
              : t(
                  'how many subagents of one workflow run can work at the same time, 1 to 256; the others wait. it holds for runs that start after you save',
                )}
          </small>
        </span>
        {/* Beside the button: under the last row of the page nobody sees it */}
        <span role="status" className={BASE.meta}>
          {saved && t('saved')}
        </span>
        <input
          id={id}
          className={`${FIELD} task-limits-input`}
          type="number"
          min={1}
          max={256}
          value={typed}
          disabled={fixed}
          onChange={(event) => {
            setTyped(event.target.value);
            setAsked(undefined);
          }}
        />
        <Button
          disabled={fixed || !valid || value === current}
          onClick={() => {
            setAsked(value);
            perform(() =>
              runtime.change((state) => {
                state.settings.workflowAgents = value;
              }),
            );
          }}
        >
          {t('save')}
        </Button>
      </div>
    </section>
  );
}
