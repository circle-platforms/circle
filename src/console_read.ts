// Reading a console of a conversation the way a person would: type one line, wait for the device to rest, and tell only what the
// console printed for that line, and only where the read is whole. What the scan, the clearing of leftovers and the environment
// check read through a console they read here, so that "it printed this" means the same in each.
import type { DeviceCheckConfig } from './env_precheck.js';
import {
  findProfile,
  parseTarget,
  profileTarget,
  type TerminalProfile,
} from './terminal/profiles.js';
import type { TerminalResult } from './terminal/protocol.js';
import type { TerminalPort } from './terminal/tools.js';

/** The headings a terminal result puts over what the device printed, and over the prompt it waits at. */
export const OUTPUT_HEADING = '\n### Output\n';
export const PROMPT_HEADING = '\n### Prompt\n';
const NEXT_HEADING = /\n### /;
// The lines two reads of a screen that slid must share before they are taken for the same screen
const MIN_OVERLAP = 20;
// How long a read waits for a device to rest, how long at most, and how many times it looks again before it says it could
// not tell: a device that stays silent for CONSOLE_LOOKS * CONSOLE_QUIET_MS is not at its prompt yet, and one that never
// rests ends the read after CONSOLE_PATIENCE_MS
const CONSOLE_QUIET_MS = 1000;
const CONSOLE_PATIENCE_MS = 15000;
const CONSOLE_LOOKS = 10;

interface Screen {
  lines: string[];
  prompt: string;
}

/** The lines and the prompt of a terminal_read answer; undefined for an answer that shows no screen (the person holds the console). */
function screenOf(result: TerminalResult): Screen | undefined {
  const text = '\n' + result.text;
  const at = text.indexOf(OUTPUT_HEADING);
  const promptAt = text.indexOf(PROMPT_HEADING, at);
  if (at < 0 || promptAt < 0) return undefined;
  const body = text.slice(at + OUTPUT_HEADING.length, promptAt);
  const rest = text.slice(promptAt + PROMPT_HEADING.length);
  const end = rest.search(NEXT_HEADING);
  const prompt = (end < 0 ? rest : rest.slice(0, end)).trimEnd();
  return {
    lines: body === '(nothing on the screen yet)' ? [] : body.split('\n'),
    prompt: prompt === '(no text at the cursor)' ? '' : prompt,
  };
}

export const collapse = (text: string): string =>
  text.replace(/\s+/g, ' ').trim();

/**
 * The lines a screen gained: its last lines of `before` (the prompt line on top, which the command then filled in) and all
 * that came after. A screen that holds only so many lines drops its oldest as new ones come, so `after` starts `shift` lines
 * later; it is found by laying `after` over `before` until every line they share is the same, and is told only when one
 * does. Undefined when none does (the screen was cleared, or more came than it holds).
 */
function linesSince(
  before: readonly string[],
  after: readonly string[],
): string[] | undefined {
  for (let shift = 0; shift < before.length; shift++) {
    const prompt = before.length - 1 - shift;
    // A screen that slid has to match over many lines, or the match proves nothing
    if (shift > 0 && prompt < MIN_OVERLAP) return undefined;
    if (after.length <= prompt) continue;
    let same = true;
    for (let at = 0; at < prompt && same; at++)
      same = after[at] === before[at + shift];
    if (same) return after.slice(prompt);
  }
  return undefined;
}

/**
 * Types a line to a console and returns what the console printed for it, or says why that cannot be told. A send shows only
 * the last twenty lines of the screen, and a long listing runs past them, so the answer is told from the whole screen read
 * before and after: the lines the device added behind its prompt. It is told only where it is whole: the device is back at
 * the prompt it stood at, and the screen still holds everything since. Anything else is not known, never an empty answer.
 */
export async function readThroughConsole(
  terminal: TerminalPort,
  conversation: string,
  name: string,
  command: string,
  signal: AbortSignal,
  options: {
    /**
     * A line that printed nothing is told as a whole read of nothing, where the console showed the line it was given behind its
     * prompt and came back to it. Otherwise nothing printed is not known: it might be a line that never ran.
     */
    allowEmpty?: boolean;
  } = {},
): Promise<{ printed: string[]; echoed: boolean } | { unknown: string }> {
  const ask = (
    action: 'read' | 'send' | 'wait',
    args: Record<string, unknown>,
  ) =>
    terminal.request(conversation, action, { session: name, ...args }, signal);
  const before = screenOf(
    await ask('read', { lines: Number.MAX_SAFE_INTEGER }),
  );
  if (!before?.prompt || before.lines.at(-1)?.trimEnd() !== before.prompt)
    return {
      unknown:
        'cannot tell which prompt the device was resting at before reading',
    };
  await ask('send', { text: command, enter: true });
  // The device may print for a while: wait until it rests, and look again until it is back at its prompt
  let after: Screen | undefined;
  for (let look = 0; look < CONSOLE_LOOKS; look++) {
    const waited = await ask('wait', {
      idle_ms: CONSOLE_QUIET_MS,
      timeout_ms: CONSOLE_PATIENCE_MS,
    });
    after = screenOf(await ask('read', { lines: Number.MAX_SAFE_INTEGER }));
    if (!after || after.prompt === before.prompt) break;
    // A device that does not rest within the patience given is not going to: no point in waiting that long again
    if (/still going after/.test(waited.text)) break;
  }
  if (!after) return { unknown: 'could not read the device screen' };
  if (after.prompt !== before.prompt)
    return {
      unknown:
        'the device did not return to its original prompt after sending the command (output incomplete, stopped at a pager, or changing prompt)',
    };
  const fresh = linesSince(before.lines, after.lines);
  const echoed = fresh?.[0]?.trimEnd() ?? '';
  if (
    !fresh ||
    fresh.length < 2 ||
    !echoed.startsWith(before.prompt) ||
    fresh.at(-1)?.trimEnd() !== after.prompt
  )
    return {
      unknown:
        'full output for this command was not visible on screen (the screen was cleared, or earlier lines were no longer in the screen buffer; reconnect a fresh terminal to this device and read again)',
    };
  // The device echoes what was typed behind its prompt; one that does not echo prints the first line of its answer there
  const first = collapse(echoed.slice(before.prompt.length));
  const shown = first === collapse(command);
  const printed = [...(first && !shown ? [first] : []), ...fresh.slice(1, -1)];
  if (!printed.length) {
    if (options.allowEmpty && shown) return { printed, echoed: true };
    return {
      unknown:
        options.allowEmpty && !shown
          ? 'the device did not echo this command, so it is unknown whether it ran'
          : 'this command printed nothing',
    };
  }
  return { printed, echoed: shown };
}

/** The `host:port` an endpoint written as an address names, for ssh and for telnet; none for anything else, such as a URL. */
export function endpointTargets(endpoint: string): string[] {
  return (['ssh', 'telnet'] as const).flatMap((transport) => {
    const parsed = parseTarget(transport, endpoint);
    return parsed ? [parsed.target] : [];
  });
}

/**
 * Whether a console that sits on `host:port` is the one of this device, by the saved profile of the device (the one its
 * configuration names, or the one called as the device is) and the address the environment lists for it. `known` are the
 * addresses the device is known by; with none, `same` is undefined, which is not a yes.
 */
export function consoleOfDevice(
  device: string,
  host: string,
  devices: readonly DeviceCheckConfig[] | undefined,
  profiles: TerminalProfile[],
): { known: string[]; same: boolean | undefined } {
  const config = devices?.find(
    (one) => one.name.toLowerCase() === device.toLowerCase(),
  );
  const profile =
    (config?.profileName
      ? findProfile(profiles, config.profileName)
      : undefined) ?? findProfile(profiles, device);
  const known = [
    ...(profile ? [profileTarget(profile)] : []),
    ...(config?.managementIp ? [config.managementIp.toLowerCase()] : []),
  ];
  const bare = host.replace(/:\d+$/, '');
  return {
    known,
    same: known.length
      ? known.some((one) => one === host || one === bare)
      : undefined,
  };
}
