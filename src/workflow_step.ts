/**
 * A workflow step's name as a list shows it. A script names a step by what it does while it runs, which in Chinese begins with
 * `正在`: a step that waits for its turn, or that has ended, is not doing it, so the word goes and the rest stays as the script
 * wrote it (the owner, 2026-12-24).
 */
export const stepName = (label: string, running: boolean): string =>
  running ? label : label.replace(/^\s*正在\s*(?=\S)/u, '');
