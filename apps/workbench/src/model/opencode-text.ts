import { t } from '../i18n/index.ts';

// What the core says of OpenCode (src/opencode.ts, src/connection_models.ts), as it writes it: the
// window shows each in its own language. A part in braces stays as it was sent. The first sentence
// that fits is taken: one that says more, or names the thing itself, stands before the one it also fits.
const SENTENCES = [
  'OpenCode did not accept this key: make one at {page}, under API keys.',
  'OpenCode refused this: {reason}',
  'OpenCode wants a balance for this: see {page}.',
  'This key has a character that no key has: copy it whole from {page}, under API keys.',
  'OpenCode Go does not take this key: {reason} · subscribe at {page}, or connect with OpenCode pay as you go.',
  'This key has no OpenCode Go plan: subscribe at {page}, or connect with OpenCode pay as you go.',
  'OpenCode does not let this key use the service: see {page}.',
  'OpenCode does not let this key use the service: {reason}',
  'OpenCode does not let this key use the service.',
  'OpenCode does not let this key use {model}: {reason}',
  'OpenCode does not let this key use {model}.',
  'OpenCode did not answer within {n} seconds.',
  'OpenCode could not be asked.',
  'OpenCode did not say what this key may use. Check the address, or try again later.',
  'OpenCode did not say what is used (http {status}).',
  'OpenCode did not list its models (http {status}).',
  'OpenCode listed no model to talk to.',
  "This address did not answer with OpenCode's model list. Check the address, and whether your network asks you to sign in.",
  "Only OpenCode's own client may use {model} · /models lists the others",
  "{model} is no longer in {plan}'s model list · /models lists what it offers",
  "{model} is not in {plan}'s model list · /models lists what it offers",
  'Usage limit reached · the 5-hour limit of your {plan} plan · resets {time}',
  'Usage limit reached · the weekly limit of your {plan} plan · resets {time}',
  'Usage limit reached · the monthly limit of your {plan} plan · resets {time}',
  'Usage limit reached · the 5-hour limit of your {plan} plan',
  'Usage limit reached · the weekly limit of your {plan} plan',
  'Usage limit reached · the monthly limit of your {plan} plan',
  '{model} is not used: the model or the connection was changed while OpenCode was asked for it',
  'OpenCode now serves {model} over {api} ({was} before) · reasoning of earlier answers is not sent back',
  // The list kept from before, and why there is no newer one
  'the list of {time} · {reason}',
  // Said of any connection, OpenCode's too
  'saved connection changed in another Circle runtime; reconnect before continuing',
].map((sentence) => ({
  sentence,
  pattern: new RegExp(
    '^' +
      sentence
        .replace(/[.*+?^$()|[\]\\]/g, '\\$&')
        .replace(/\{(\w+)\}/g, '(?<$1>.+?)') +
      '$',
  ),
}));

/** A sentence of the core about OpenCode in the interface language; any other text as it is. */
export function openCodeText(text: string): string {
  if (!/opencode|^the list of |^saved connection /i.test(text)) return text;
  for (const { sentence, pattern } of SENTENCES) {
    const parts = pattern.exec(text)?.groups;
    if (!parts && !pattern.test(text)) continue;
    return t(sentence, {
      ...parts,
      ...(parts?.reason ? { reason: openCodeText(parts.reason) } : {}),
    });
  }
  return text;
}

const NOTES: Record<string, () => string> = {
  'trains on what it is sent': () => t('trains on what it is sent'),
  'not in every region': () => t('not in every region'),
  beta: () => t('beta'),
};
/** What to know of a model before choosing it (`openCodeNote`), in the interface language. */
export function modelNote(note: string | undefined): string {
  return (note ?? '')
    .split(' · ')
    .map((part) => NOTES[part]?.() ?? part)
    .join(' · ');
}
