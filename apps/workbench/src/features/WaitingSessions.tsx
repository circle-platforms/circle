import { BASE } from 'circle-design/base';
import {
  listClass,
  ROW_PARTS,
  rowClass,
} from 'circle-design/components/list-row';
import { SECTION_PARTS, sectionClass } from 'circle-design/components/section';
import { ArrowRight, MessageCircleQuestion, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { useRuntime } from '../app/context';
import { Button } from '../components/common';
import { t, tn } from '../i18n';
import { waitingText } from '../model/overview';
import {
  disambiguatedSessionTitle,
  pendingBySession,
  projectTag,
  recentSessions,
} from '../model/session-management';

/** How many conversations show before “show more”. */
const SHOWN = 2;

export function requestCount(n: number) {
  return tn(n, '{n} request waiting for you', '{n} requests waiting for you');
}

/**
 * Under the new session's message box: the conversations with a request that waits, one row
 * each, a task's own among them. The request and its choices stay in the conversation, which
 * the row opens.
 */
export function WaitingSessions({
  onSession,
}: {
  onSession: (id: string) => void;
}) {
  const { snapshot } = useRuntime();
  const [expanded, setExpanded] = useState(false);
  const pending = pendingBySession(snapshot.interactions);
  const waiting = recentSessions(
    snapshot.sessions.filter((session) => pending.has(session.id)),
  );
  if (!waiting.length) return null;
  const amount = waiting.reduce(
    (sum, session) => sum + pending.get(session.id)!.length,
    0,
  );
  return (
    <section
      className={`${sectionClass()} waiting-sessions`}
      aria-labelledby="waiting-sessions-title"
    >
      <div className={SECTION_PARTS.head}>
        <h2 className={SECTION_PARTS.title} id="waiting-sessions-title">
          {requestCount(amount)}
        </h2>
        {waiting.length > SHOWN && (
          <Button
            className="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded
              ? t('show less')
              : t('show {n} more', { n: waiting.length - SHOWN })}
          </Button>
        )}
      </div>
      <ul className={listClass({ lined: true })}>
        {(expanded ? waiting : waiting.slice(0, SHOWN)).map((session) => {
          const requests = pending.get(session.id)!;
          const Icon = requests.every(
            (item) => item.kind === 'approval' || item.kind === 'hooks',
          )
            ? ShieldCheck
            : MessageCircleQuestion;
          return (
            <li className={rowClass()} key={session.id}>
              <span className={ROW_PARTS.lead}>
                <Icon size={17} className={BASE.icon} aria-hidden />
              </span>
              <div className={ROW_PARTS.body}>
                <button
                  type="button"
                  className={ROW_PARTS.title}
                  onClick={() => onSession(session.id)}
                >
                  {disambiguatedSessionTitle(session, snapshot.sessions)}
                </button>
                <div className={ROW_PARTS.meta}>
                  <span>
                    {[
                      projectTag(session, snapshot.workspaces),
                      requests.length > 1
                        ? requestCount(requests.length)
                        : waitingText(requests[0]),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
              </div>
              <span className={ROW_PARTS.side}>
                <ArrowRight size={15} className={BASE.icon} aria-hidden />
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
