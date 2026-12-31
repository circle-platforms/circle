import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Ajv, type ValidateFunction } from 'ajv';
import type { ProcessConfinement } from './confinement.js';
import type { JobOwner, JobRegistry } from './jobs.js';
import { verifyInstalled } from './local_skills.js';
import { prefixedToolName } from './mcp_config.js';
import { isSafePackPath } from './pack_files.js';
import { identityEnvironment } from './sandbox.js';
import { runScript } from './script_runs.js';
import { expandVariables, secretsNamedIn } from './secrets.js';
import type { Tool, ToolContext } from './types.js';

export const PACK_TOOLS_FILE = 'tools.json';

export interface PackToolFlag {
  flag: string;
  param: string;
}

export interface PackToolDeclaration {
  name: string;
  description: string;
  script: string;
  input_schema: Record<string, unknown>;
  args: Array<string | PackToolFlag>;
  stdin?: 'json';
  env: Record<string, string>;
}

const NAME = '^[A-Za-z_][A-Za-z0-9_]*$';
const PARAM = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const RESERVED_ENV = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'NODE_OPTIONS',
  'CIRCLE_SESSION_ID',
  'CIRCLE_AGENT_ID',
  'CIRCLE_WORKFLOW_EXECUTION_ID',
  'CIRCLE_STEP_ID',
  'CIRCLE_SKILL_DIR',
  'CIRCLE_SKILL_DATA',
]);
const RUN_OPTIONS = {
  timeout: {
    type: 'integer',
    minimum: 0,
    maximum: 2_147_483,
    description:
      'Seconds the script may run before it is ended (up to the Node.js 32-bit timer ceiling, 2147483 seconds). Without it, a run still going after 120 seconds goes on as a background job.',
  },
  background: {
    type: 'boolean',
    description:
      'Run as a background job; a notice arrives when it ends. Do not poll or sleep.',
  },
} as const;

const SCALAR = { type: ['string', 'number', 'boolean'] };
const PROPERTY = {
  type: 'object',
  additionalProperties: false,
  properties: {
    type: { enum: ['string', 'number', 'integer', 'boolean', 'array'] },
    description: { type: 'string' },
    enum: { type: 'array', minItems: 1, items: SCALAR },
    default: SCALAR,
    minimum: { type: 'number' },
    maximum: { type: 'number' },
    minLength: { type: 'integer', minimum: 0 },
    maxLength: { type: 'integer', minimum: 0 },
    pattern: { type: 'string' },
    minItems: { type: 'integer', minimum: 0 },
    maxItems: { type: 'integer', minimum: 0 },
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['type'],
      properties: {
        type: { const: 'string' },
        enum: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
        },
        description: { type: 'string' },
      },
    },
  },
  anyOf: [{ required: ['type'] }, { required: ['enum'] }],
};
const DECLARATION = {
  type: 'object',
  additionalProperties: false,
  required: ['version', 'tools'],
  properties: {
    version: { const: 1 },
    tools: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'description', 'script', 'input_schema'],
        properties: {
          name: { type: 'string', pattern: '^[a-z][a-z0-9_-]*$' },
          description: { type: 'string', minLength: 1 },
          script: { type: 'string', minLength: 1 },
          input_schema: {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'properties'],
            properties: {
              type: { const: 'object' },
              properties: {
                type: 'object',
                propertyNames: { pattern: NAME },
                additionalProperties: PROPERTY,
              },
              required: {
                type: 'array',
                uniqueItems: true,
                items: { type: 'string' },
              },
              additionalProperties: { const: false },
            },
          },
          args: {
            type: 'array',
            items: {
              anyOf: [
                { type: 'string' },
                {
                  type: 'object',
                  additionalProperties: false,
                  required: ['flag', 'param'],
                  properties: {
                    flag: { type: 'string', pattern: '^-' },
                    param: { type: 'string', pattern: NAME },
                  },
                },
              ],
            },
          },
          stdin: { const: 'json' },
          env: {
            type: 'object',
            propertyNames: { pattern: NAME },
            additionalProperties: { type: 'string' },
          },
        },
      },
    },
  },
};
// Compiled on first use, not when Circle starts. Not strict, as for tool calls: strict mode prints its notes on
// union types to standard error, which a CLI run must keep clean.
let declarationCheck: ValidateFunction | undefined;
const validateDeclaration = (value: unknown): boolean =>
  (declarationCheck ??= new Ajv({ strict: false }).compile(DECLARATION))(value);

export function parsePackTools(
  text: string,
  files: readonly string[],
): PackToolDeclaration[] {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`${PACK_TOOLS_FILE} is not JSON`);
  }
  if (!validateDeclaration(value)) {
    const error = declarationCheck?.errors?.[0];
    throw new Error(
      `${PACK_TOOLS_FILE}${error?.instancePath ? ` ${error.instancePath}` : ''} ${error?.message ?? 'is not valid'}`,
    );
  }
  const declared = (value as { tools: PackToolDeclaration[] }).tools;
  const names = new Set<string>();
  const listed = new Set(files);
  return declared.map((tool) => {
    const where = `${PACK_TOOLS_FILE} tool ${tool.name}`;
    if (names.has(tool.name)) throw new Error(`${where} is declared twice`);
    names.add(tool.name);
    if (
      !isSafePackPath(tool.script) ||
      !tool.script.startsWith('tools/') ||
      !/\.(?:ts|mts|js|mjs)$/.test(tool.script) ||
      !listed.has(tool.script)
    )
      throw new Error(
        `${where}: the script must be a .js or .ts file under tools/ that the pack lists`,
      );
    const properties = tool.input_schema.properties as Record<string, unknown>;
    const required = new Set(
      (tool.input_schema.required as string[] | undefined) ?? [],
    );
    for (const name of required)
      if (!Object.hasOwn(properties, name))
        throw new Error(`${where}: required ${name} is not a property`);
    for (const name of Object.keys(RUN_OPTIONS))
      if (Object.hasOwn(properties, name))
        throw new Error(
          `${where}: ${name} is how long or where the script runs, not an input it can declare`,
        );
    for (const item of tool.args ?? []) {
      const param =
        typeof item === 'string' ? PARAM.exec(item)?.[1] : item.param;
      if (param === undefined) continue;
      if (!Object.hasOwn(properties, param))
        throw new Error(
          `${where}: args name ${param}, which is not a property`,
        );
      if (typeof item === 'string' && !required.has(param))
        throw new Error(
          `${where}: optional ${param} needs the form { "flag": …, "param": "${param}" }`,
        );
    }
    for (const name of Object.keys(tool.env ?? {}))
      if (RESERVED_ENV.has(name))
        throw new Error(`${where}: env cannot set ${name}`);
    return {
      name: tool.name,
      description: tool.description,
      script: tool.script,
      input_schema: {
        type: 'object',
        properties,
        ...(required.size ? { required: [...required] } : {}),
        additionalProperties: false,
      },
      args: tool.args ?? [],
      ...(tool.stdin ? { stdin: tool.stdin } : {}),
      env: tool.env ?? {},
    };
  });
}

export async function readPackTools(
  root: string,
  pack: string,
): Promise<PackToolDeclaration[]> {
  const directory = join(root, pack);
  if (!existsSync(join(directory, 'pack.json'))) return [];
  await verifyInstalled(directory);
  const listed = (
    JSON.parse(await readFile(join(directory, 'pack.json'), 'utf8')) as {
      files: { path: string }[];
    }
  ).files.map((file) => file.path);
  if (!listed.includes(PACK_TOOLS_FILE)) return [];
  return parsePackTools(
    await readFile(join(directory, PACK_TOOLS_FILE), 'utf8'),
    listed,
  );
}

function argumentValues(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

// Plain variables only in argv: arguments are visible in process listings.
export function packToolArgv(
  template: PackToolDeclaration['args'],
  input: Record<string, unknown>,
  variables: Record<string, string>,
): string[] {
  const argv: string[] = [];
  for (const item of template) {
    if (typeof item === 'string') {
      const param = PARAM.exec(item)?.[1];
      if (param === undefined) argv.push(expandVariables(item, variables));
      else argv.push(...argumentValues(input[param]));
      continue;
    }
    const value = input[item.param];
    if (value === undefined || value === null || value === false) continue;
    if (value === true) {
      argv.push(item.flag);
      continue;
    }
    for (const one of argumentValues(value)) argv.push(item.flag, one);
  }
  return argv;
}

export function packTool(options: {
  root: string;
  pack: string;
  declaration: PackToolDeclaration;
  variables: () => Record<string, string>;
  secrets: () => Record<string, string>;
  workspace: string;
  dataRoot?: string;
  nodeExecutable?: string;
  jobs?: JobRegistry;
  jobOwner?: (context: ToolContext) => JobOwner;
  /** Where the bot of a member runs: the script is started through it, or not at all. */
  confinement?: ProcessConfinement;
}): Tool {
  const { root, pack, declaration } = options;
  const schema = declaration.input_schema;
  return {
    name: prefixedToolName(pack, declaration.name),
    description: `${declaration.description}\n\nRuns ${declaration.script} of the installed pack ${pack} in the workspace, as execute runs a command: a run still going after 120 seconds goes on as a background job, and its output and exit code come back.`,
    parameters: {
      ...schema,
      properties: {
        ...(schema.properties as Record<string, unknown>),
        ...RUN_OPTIONS,
      },
    },
    effect: 'execute',
    rawHostOutput: true,
    // Keep %NAME% literals unexpanded in the harness so secrets expand only in declared env slots.
    variables: false,
    // The secrets its call takes are those its declared environment names: the harness is told, for the host that asks about them
    secretsUsed: (_args, known) =>
      secretsNamedIn(Object.values(declaration.env), known),
    run: async (args, context) => {
      const { timeout, background, ...input } = args;
      const variables = options.variables();
      const secrets = options.secrets();
      const env = {
        ...Object.fromEntries(
          Object.entries(declaration.env).map(([name, value]) => [
            name,
            expandVariables(value, { ...variables, ...secrets }),
          ]),
        ),
        ...identityEnvironment(context.identity),
      };
      const owner = options.jobOwner?.(context) ?? {
        sessionId: context.sessionId,
        startedBy: 'model' as const,
      };
      const argv = packToolArgv(declaration.args, input, variables);
      const displayArgv = context.rawArgs
        ? packToolArgv(declaration.args, context.rawArgs, variables)
        : argv;
      return runScript(
        {
          root,
          pack,
          script: declaration.script,
          args: argv,
          stdin: declaration.stdin === 'json' ? JSON.stringify(input) : '',
          variables,
          secrets,
          env,
          expand: false,
          ...(options.dataRoot ? { dataRoot: options.dataRoot } : {}),
          ...(options.nodeExecutable
            ? { nodeExecutable: options.nodeExecutable }
            : {}),
        },
        {
          jobs: options.jobs,
          owner: {
            ...owner,
            origin: {
              ...owner.origin,
              executionSessionId: context.sessionId,
              toolCallId: context.callId,
              ...(context.identity ? { identity: context.identity } : {}),
              ...(context.secretNames
                ? { secretNames: [...context.secretNames] }
                : {}),
              displayCommand: [pack, declaration.script, ...displayArgv].join(
                ' ',
              ),
              description: `${pack} ${declaration.name}`,
            },
          },
          signal: context.signal,
          cwd: options.workspace,
          ...(options.confinement ? { confinement: options.confinement } : {}),
          ...(typeof timeout === 'number' ? { timeout } : {}),
          ...(background === true ? { background: true } : {}),
        },
      );
    },
  };
}
