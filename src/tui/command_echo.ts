// What the conversation and the input history keep of a slash command as it was typed. Two kinds of command are not
// kept whole, because the command itself keeps part of them off the screen: `/secrets` with anything but a name after
// it, since a value is typed on a masked card and the command refuses one given beside the name, and a proposal to
// memory or knowledge, whose body may be refused for the credentials in it or for its size.
import { VARIABLE_NAME } from '../settings.js';

/** A proposal with its body after it: `/memory write`, `/memory edit`, `/knowledge edit`. */
const PROPOSAL = /^\/\s*(?:memory\s+(?:write|edit)|knowledge\s+edit)\b/i;
/** `/secrets` and what was typed after it. */
const SECRETS = /^(\/\s*secrets)(\s[\s\S]*)?$/i;

/**
 * What of `/secrets …` is kept, and what stands for the rest. `/secrets NAME` opens the masked card and `/secrets NAME=`
 * takes a secret away: both are kept as typed. Whatever else follows may be a value: one after the sign, one after a
 * space, or a word that is no name at all.
 */
function secrets(
  text: string,
): { kept: string; rest: '=…' | ' …' } | undefined {
  const found = SECRETS.exec(text);
  const args = found?.[2]?.trim();
  if (!found || !args) return undefined;
  const named = /^([^=\s]+)(\s*=)?/.exec(args);
  if (!named || !VARIABLE_NAME.test(named[1]!.toUpperCase()))
    return { kept: found[1]!, rest: ' …' };
  if (!/[^\s=]/.test(args.slice(named[1]!.length))) return undefined;
  return { kept: `${found[1]} ${named[1]}`, rest: named[2] ? '=…' : ' …' };
}

/** The command as the conversation shows it above the first line it left. */
export function commandEcho(text: string): string {
  const secret = secrets(text);
  if (secret) return secret.kept + secret.rest;
  const proposal = PROPOSAL.exec(text);
  return proposal && text.slice(proposal[0].length).trim()
    ? proposal[0] + ' …'
    : text;
}

/** The command as the input history keeps it; nothing for one it does not keep. */
export function commandHistory(text: string): string | undefined {
  if (PROPOSAL.test(text)) return undefined;
  // What works in its place: the name alone, whose value is typed on a masked card
  return secrets(text)?.kept ?? text;
}
