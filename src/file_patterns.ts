// How Circle matches a name against a pattern, and the names it always protects.
// No Node.js import: the desktop settings page checks a pattern the same way the
// runtime applies it (src/approvals.ts, src/sandbox.ts).

/**
 * `*` stands for any run of characters, `?` for one character, and the whole
 * value has to match. File names on Windows are not case sensitive, so callers
 * there pass `insensitive`.
 */
export function matchPattern(
  pattern: string,
  value: string,
  insensitive = false,
): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, insensitive ? 'i' : '').test(value);
}

/**
 * What Circle says when one of those names keeps a path out: for `.git`, also where the
 * answer is instead, since the model reaches for `.git/HEAD` to learn the branch.
 */
export function protectedNameMessage(name: string): string {
  const refused = `file is not available in this workspace: ${name}`;
  return name.toLowerCase() === '.git'
    ? `${refused}; Circle's file tools do not open the repository's internals, so use git commands such as git status, git log, git show or git rev-parse`
    : refused;
}

/**
 * Whether one name in a path inside the workspace keeps that path from the desktop
 * application's file access: `.git`, `.circle` or a credential file name. On macOS and
 * Windows, whose file systems usually ignore case, case is ignored here too, so `.ENV` is
 * the credential file `.env` and `.Git` is `.git`. read_file's text reads there and an MCP
 * tool's file parameter both go by it.
 */
export function protectedWorkspaceName(
  name: string,
  credentialFiles: readonly string[],
  platform: string,
): boolean {
  const fold = platform === 'darwin' || platform === 'win32';
  const folded = fold ? name.toLowerCase() : name;
  return (
    folded === '.git' ||
    folded === '.circle' ||
    credentialFiles.some((pattern) =>
      matchPattern(fold ? pattern.toLowerCase() : pattern, folded),
    )
  );
}

/**
 * Whether a path, given as its names from the top of a checkout down, is in a `.claude` folder:
 * the instruction files, rules, skills and subagent definitions a session reads from there. A
 * change to one of them changes what later sessions are told or run, so it asks each time, as a
 * change under `.circle` does. The checkouts kept under `.claude/worktrees` are working trees and
 * not such files; a `.claude` folder inside one of them is.
 */
export function sessionFolderName(
  names: readonly string[],
  platform: string,
): boolean {
  const fold = platform === 'darwin' || platform === 'win32';
  const named = (name: string | undefined, wanted: string) =>
    name !== undefined && (fold ? name.toLowerCase() : name) === wanted;
  return names.some(
    (name, index) =>
      named(name, '.claude') && !named(names[index + 1], 'worktrees'),
  );
}

/**
 * The file names Circle protects whatever `credential_files` says: a command or
 * a file tool may not read, copy or change one of these. `credential_files` adds
 * to this list and can never narrow it. Matched against the file's name, not its
 * folder, so a pattern is `*.key`, never `secrets/*.key`.
 */
export const DEFAULT_CREDENTIAL_FILES = [
  '.env',
  '.env.*',
  '*.env',
  '.netrc',
  '.pgpass',
  '.git-credentials',
  'credentials.json',
  'secrets.json',
  '*.secrets.json',
  'token.json',
  'mcp-auth.json',
  'chatgpt-accounts.json',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '*.pem',
  '*.p12',
  '*.pfx',
];
