// The runner of the rows in tests/rows/*.json (see tests/rows/README.md).
// One row is one problem that happened: a module, its input, what comes out.
// CIRCLE_REPLAY_ROWS (or CIRCLE_HUB_REPLAY_ROWS) names a folder of more rows of the same shape,
// taken out of real compile sessions and kept outside the repository.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { differences, plain } from './rows/match.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRATCH_HOME = mkdtempSync(join(tmpdir(), 'circle-rows-home-'));
process.env.CIRCLE_HOME = SCRATCH_HOME;
after(() => rmSync(SCRATCH_HOME, { recursive: true, force: true }));

export type Row = {
  module: string;
  export: string;
  adapter?: string;
  input: unknown;
  output: unknown;
  cell: string;
  why: string;
};

/** {"$file": name} stands for a file beside the rows: a .json file as its value, any other as its text; with `bytes`, as the file is. */
function load(value: unknown, folder: string, bytes = false): unknown {
  if (Array.isArray(value)) return value.map((one) => load(one, folder, bytes));
  if (value === null || typeof value !== 'object') return value;
  const name = (value as { $file?: unknown }).$file;
  if (typeof name !== 'string')
    return Object.fromEntries(
      Object.entries(value).map(([key, one]) => [
        key,
        load(one, folder, bytes),
      ]),
    );
  const read = readFileSync(join(folder, name));
  return bytes
    ? read
    : name.endsWith('.json')
      ? JSON.parse(read.toString('utf8'))
      : read.toString('utf8');
}

/** Of a CLI tool, the files before the call and recorded answers are bytes. */
function inputOf(row: Row, folder: string): unknown {
  if (row.export !== 'cli') return load(row.input, folder);
  const {
    files = {},
    hub = [],
    ...rest
  } = row.input as {
    files?: Record<string, unknown>;
    hub?: Array<{ body?: unknown }>;
  };
  return {
    ...(load(rest, folder) as object),
    files: Object.fromEntries(
      Object.entries(files).map(([path, content]) => [
        path,
        load(content, folder, true),
      ]),
    ),
    hub: hub.map(({ body, ...one }) => ({
      ...(load(one, folder) as object),
      ...(body === undefined ? {} : { body: load(body, folder, true) }),
    })),
  };
}

async function call(row: Row, input: unknown): Promise<unknown> {
  const adapter = row.export === 'cli' ? 'cli' : row.adapter;
  if (adapter) {
    const mod = (await import(
      pathToFileURL(join(REPO, 'tests/rows/adapters', adapter + '.ts')).href
    )) as { run: (input: unknown, row: Row & { repo: string }) => unknown };
    return mod.run(input, { ...row, repo: REPO });
  }
  let owner: unknown;
  let found: unknown = await import(pathToFileURL(join(REPO, row.module)).href);
  for (const name of row.export.split('.')) {
    owner = found;
    found = (found as Record<string, unknown>)[name];
  }
  return (found as (...args: unknown[]) => unknown).apply(
    owner,
    input as unknown[],
  );
}

async function play(
  row: Row,
  folder: string,
): Promise<string[] | { skipped: string }> {
  const output = load(row.output, folder) as Record<string, unknown>;
  const throws =
    output !== null && typeof output === 'object' && 'throws' in output;
  let got: unknown;
  try {
    got = plain(await call(row, inputOf(row, folder)));
  } catch (error) {
    if (!throws)
      return ['it threw: ' + ((error as Error).stack ?? String(error))];
    const said = {
      ...(error as object),
      name: (error as Error).name,
      message: (error as Error).message,
    };
    return differences(
      { has: output.throws },
      typeof output.throws === 'string' ? JSON.stringify(said) : plain(said),
      '/throws',
    );
  }
  if (
    !throws &&
    got !== null &&
    typeof got === 'object' &&
    !Array.isArray(got) &&
    Object.keys(got).length === 1 &&
    typeof (got as { skipped?: unknown }).skipped === 'string' &&
    !(output !== null && typeof output === 'object' && 'skipped' in output)
  )
    return { skipped: (got as { skipped: string }).skipped };
  if (throws)
    return [
      '/throws: wanted a refusal ' +
        JSON.stringify(output.throws) +
        ', got ' +
        JSON.stringify(got),
    ];
  if (row.export !== 'cli') return differences(output, got, '');
  // Of a tool only what the row names is compared; a file that is to be absent is null.
  const tool = got as {
    files: Record<string, unknown>;
    unanswered?: string[];
  };
  const found = Object.entries(output).flatMap(([key, want]) =>
    key !== 'files'
      ? differences(want, (tool as Record<string, unknown>)[key], '/' + key)
      : Object.entries(want as Record<string, unknown>).flatMap(
          ([path, content]) =>
            differences(content, tool.files[path] ?? null, '/files/' + path),
        ),
  );
  return found.length
    ? [
        ...found,
        'the run: ' +
          JSON.stringify({ ...tool, files: Object.keys(tool.files) }),
      ]
    : [];
}

const onlyRowsFile = process.env.CIRCLE_ONLY_ROWS_FILE;
const extraFolders = [
  process.env.CIRCLE_REPLAY_ROWS,
  process.env.CIRCLE_HUB_REPLAY_ROWS,
]
  .filter((value): value is string => Boolean(value))
  .map((value) => resolve(value));

let matchedFiles = 0;
let registeredRows = 0;
for (const folder of [join(REPO, 'tests/rows'), ...new Set(extraFolders)]) {
  const files = readdirSync(folder)
    .filter(
      (name) =>
        name.endsWith('.json') && (!onlyRowsFile || name === onlyRowsFile),
    )
    .sort();
  matchedFiles += files.length;
  for (const file of files) {
    let rows: Row[] = [];
    // A file that cannot be read is one red test of its own; the rows of the other files are played.
    try {
      rows = JSON.parse(readFileSync(join(folder, file), 'utf8')) as Row[];
    } catch (error) {
      test(file, () => {
        throw error;
      });
    }
    registeredRows += rows.length;
    rows.forEach((row, index) =>
      test(`${file}[${index}] ${row.module} | ${row.cell}`, async (t) => {
        const missing = [
          'module',
          'export',
          'input',
          'output',
          'cell',
          'why',
        ].filter((key) => (row as Record<string, unknown>)[key] === undefined);
        const found = missing.length
          ? ['the row has no ' + missing.join(', ')]
          : await play(row, folder);
        if (!Array.isArray(found)) {
          t.skip(found.skipped);
          return;
        }
        if (found.length)
          throw new Error(
            [
              `module: ${row.module} (${row.export})`,
              `cell: ${row.cell}`,
              `why: ${row.why}`,
              'difference:',
              ...found,
            ].join('\n  '),
          );
      }),
    );
  }
}
if (onlyRowsFile && (matchedFiles === 0 || registeredRows === 0)) {
  throw new Error(
    `CIRCLE_ONLY_ROWS_FILE=${onlyRowsFile} matched ${matchedFiles} file(s) and registered ${registeredRows} row(s)`,
  );
}
