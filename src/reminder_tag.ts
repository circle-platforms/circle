/**
 * Words that are not Circle's own (a hook's, a process's output, a subagent's report) go to the
 * model inside a reminder: a tag of that name in them is written so it cannot close one.
 */
export function escapeReminder(text: string): string {
  return text.replace(/<(\/?system-reminder)/gi, '&lt;$1');
}
