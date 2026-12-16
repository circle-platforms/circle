import { FolderX } from 'lucide-react';
import { BANNER_PARTS, bannerClass } from 'circle-design/components/banner';
import {
  folderConsequenceText,
  folderProblemText,
} from '../model/folder-problem';
import type { WorkspaceFolderState } from '../model/types';

/** The conversation's folder cannot be worked in. The message box stays: the conversation goes on. */
export function FolderBanner({
  state,
  path,
}: {
  state: WorkspaceFolderState;
  path: string;
}) {
  return (
    <div
      className={`${bannerClass({ tone: 'fail', page: true })} archive-banner folder-banner`}
      role="status"
      data-testid="folder-banner"
    >
      <div className={BANNER_PARTS.in}>
        <FolderX className={BANNER_PARTS.icon} size={16} aria-hidden="true" />
        <p className={BANNER_PARTS.body}>
          <span className={BANNER_PARTS.text}>
            {folderProblemText(state, path)} · {folderConsequenceText(state)}
          </span>
        </p>
      </div>
    </div>
  );
}
