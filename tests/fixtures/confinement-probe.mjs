// A program that tries what a confined process must be able to do and what it must not, and tells what happened as
// JSON. The tests of every way a bot starts a process run it through that way.
//   node confinement-probe.mjs '<paths as JSON>'            prints the answer
//   node confinement-probe.mjs '<paths as JSON>' --headers  prints it as a headersHelper does: one header of text
//   node confinement-probe.mjs '<paths as JSON>' --lsp      is a language server that answers initialize with it
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const attempt = (action) => {
  try {
    return { ok: true, value: action() };
  } catch (error) {
    return { ok: false, code: error.code ?? String(error) };
  }
};

export const probe = (paths) => ({
  readOwn: attempt(() => readFileSync(paths.readOwn, 'utf8')),
  writeOwn: attempt(() => {
    writeFileSync(paths.writeOwn, 'written');
    return readFileSync(paths.writeOwn, 'utf8');
  }),
  readOther: attempt(() => readFileSync(paths.readOther, 'utf8')),
  listOther: attempt(() => readdirSync(paths.listOther)),
  writeOther: attempt(() => writeFileSync(paths.writeOther, 'written')),
  readHost: attempt(() => readFileSync(paths.readHost, 'utf8')),
  listHost: attempt(() => readdirSync(paths.listHost)),
  readHome: attempt(() => readFileSync(paths.readHome, 'utf8')),
  listHome: attempt(() => readdirSync(paths.listHome)),
  readMemberHome: attempt(() => readFileSync(paths.readMemberHome, 'utf8')),
  listMemberHome: attempt(() => readdirSync(paths.listMemberHome)),
  readLink: attempt(() => readFileSync(paths.readLink, 'utf8')),
  listLink: attempt(() => readdirSync(paths.listLink)),
  // The folders of the pack tools it may read, and may not write
  listSkills: attempt(() => readdirSync(paths.skills)),
  writeSkills: attempt(() => writeFileSync(join(paths.skills, 'planted'), 'x')),
  // The data a pack keeps, which it may write
  writePackData: attempt(() => {
    const folder = process.env.CIRCLE_SKILL_DATA;
    if (!folder) return 'not a pack run';
    writeFileSync(join(folder, 'kept'), 'kept');
    return readFileSync(join(folder, 'kept'), 'utf8');
  }),
  // What it is told of the host's own environment
  environment: Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(PATH|PWD|SHLVL|_)$/.test(name),
    ),
  ),
});

const paths = JSON.parse(process.argv[2] ?? '{}');
const mode = process.argv[3];
if (mode === '--lsp') {
  let buffer = Buffer.alloc(0);
  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const size = Number(
        /Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, end).toString())[1],
      );
      if (buffer.length < end + 4 + size) return;
      const message = JSON.parse(
        buffer.subarray(end + 4, end + 4 + size).toString(),
      );
      buffer = buffer.subarray(end + 4 + size);
      if (message.id === undefined) continue;
      const body = Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result:
            message.method === 'initialize'
              ? { capabilities: {}, probe: probe(paths) }
              : null,
        }),
      );
      process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
      process.stdout.write(body);
    }
  });
} else if (mode === '--headers') {
  process.stdout.write(
    JSON.stringify({ 'X-Probe': JSON.stringify(probe(paths)) }),
  );
} else if (mode !== undefined || process.argv[2] !== undefined) {
  process.stdout.write(JSON.stringify(probe(paths)));
}
