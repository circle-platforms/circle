// The words of what the bot host asks a member to approve, in one place: the host writes each question in English with these
// functions, and the clients that show it in the member's own language (the desktop's page and the messaging adapter) read it
// back with `parseApprovalSummary` (the same module, which is why it imports nothing). The tool's name, the command, a secret's name
// and a device's address are the member's own words or the model's and stay as written in every language; only the words around them
// are the host's.

/** The most secrets a card names; one that takes more says how many are left out. */
export const SECRETS_NAMED_ON_CARD = 8;

/**
 * What a card says of a call that puts saved secrets in: which, by name, and that it asks every time. The call it is made from has
 * the names where the values would go: a value is never in it.
 */
export function secretsSentence(names: readonly string[] | undefined): string {
  if (!names?.length) return '';
  const shown = names.slice(0, SECRETS_NAMED_ON_CARD).join(', ');
  const more =
    names.length > SECRETS_NAMED_ON_CARD
      ? ` and ${names.length - SECRETS_NAMED_ON_CARD} more`
      : '';
  return `; puts your saved ${names.length > 1 ? 'secrets' : 'secret'} ${shown}${more} in, and asks every time`;
}

/** The question whether the bot may trust the host key of a device it has not met before it logs in. */
export function hostKeySummary(
  keyType: string,
  fingerprint: string,
  host: string,
): string {
  return `trust the ${keyType} host key ${fingerprint} of ${host}`;
}

/**
 * The question whether a saved password may be typed into a console that has no host key to confirm (Telnet). His yes is kept for
 * each of the passwords on that device, and the card says so.
 */
export function secretHostSummary(
  names: readonly string[],
  host: string,
): string {
  const many = names.length > 1;
  return `use the saved ${many ? 'passwords' : 'password'} ${names.join(', ')} on ${host}; your yes is kept for ${many ? 'each of them' : 'this password'} on this host`;
}
