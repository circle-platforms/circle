import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { copyBuiltinSkills } from './builtin-skills.mjs';
import { writeBuildInfo } from './build-info.mjs';
// What the compiled program reads beside itself, into dist/ or the folder given (a test's).
const out = process.argv[2] || 'dist';
mkdirSync(join(out, 'prompts'), { recursive: true });
cpSync('src/prompts', join(out, 'prompts'), {
  recursive: true,
  filter: (path) => !path.endsWith('.ts'),
});
cpSync('src/data', join(out, 'data'), { recursive: true });
cpSync('src/folder_walk_worker.mjs', join(out, 'folder_walk_worker.mjs'));
// The commit the build is made from, for the interface, the servers and `circle --print-build`.
writeBuildInfo(out);
// The skills that ship with Circle; skills.ts looks for them beside itself.
await copyBuiltinSkills(out);
// Extensions that ship with Circle are copied as written; Node loads extension.ts itself.
// The folder is replaced, so one that Circle no longer ships does not stay behind from an
// earlier build, where it would still be found and could be packaged.
rmSync(join(out, 'extensions'), { recursive: true, force: true });
if (existsSync('src/extensions'))
  cpSync('src/extensions', join(out, 'extensions'), { recursive: true });
