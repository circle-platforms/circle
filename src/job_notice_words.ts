export type JobHold = { why: 'stopped' };

export function waitingSentence(line: string, _hold: JobHold): string {
  return `${line} · waits for your message`;
}
