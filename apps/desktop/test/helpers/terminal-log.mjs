import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Where the desktop keeps the terminals of a workspace, given by its real path. */
export function terminalsFolder(data, workspace) {
  const folder = createHash('sha256').update(workspace).digest('hex');
  return join(data, 'workspace-services', 'workspaces', folder, 'terminals');
}

/** What a terminal printed, as its log has it. A last line may still be on its way there. */
export async function loggedOutput(terminals, id) {
  const log = await readFile(join(terminals, id, 'events.jsonl'), 'utf8');
  return log
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line))
    .map((event) => (event.kind === 'data' ? event.data : ''))
    .join('');
}
