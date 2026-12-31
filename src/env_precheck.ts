import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TerminalProfile } from './terminal/profiles.js';

export const ENV_PRECHECK_SCHEMA = 'env-precheck-contract@2' as const;

export const DEFAULT_PRECHECK_LAYER = 'pre_run' as const;

export const PRECHECK_SEVERITIES = [
  'ok',
  'note',
  'warning',
  'problem',
  'not_read',
] as const;
export type PrecheckSeverity = (typeof PRECHECK_SEVERITIES)[number];

export const PRECHECK_REMEDIATION_KINDS = [
  'auto_fix',
  'human_action',
  'notify_only',
] as const;
export type PrecheckRemediationKind =
  (typeof PRECHECK_REMEDIATION_KINDS)[number];

export type PrecheckLayer = string;

export const PRECHECK_OWNER_COMPONENTS = [
  'automation_platform',
  'knowledge_flow',
  'not_applicable',
] as const;
export type PrecheckOwnerComponent = (typeof PRECHECK_OWNER_COMPONENTS)[number];

export interface AutoFixRegistration {
  action_id: string;
  target: string;
  summary: string;
}

export interface PrecheckChecklistItem {
  key: string;
  name: string;
  owner_component?: PrecheckOwnerComponent;
  read_scope?: 'jump_host' | 'device';
  remediation_kind?: PrecheckRemediationKind;
  auto_fix?: AutoFixRegistration;
  what?: string;
  read_hint?: string;
}

export interface PrecheckChecklist {
  schema?: typeof ENV_PRECHECK_SCHEMA;
  version: string;
  default_layer?: string;
  layers: Readonly<Record<string, readonly string[]>>;
  items: Readonly<Record<string, PrecheckChecklistItem>>;
}

/** Circle's universal local-environment checks. Pack checklists declare all domain-specific layers and items. */
export const BUILTIN_PRECHECK_ITEMS: Readonly<
  Record<'jumphost' | 'device_env' | 'residual_config', PrecheckChecklistItem>
> = {
  jumphost: {
    key: 'jumphost',
    name: 'Jump host credentials and host key',
    owner_component: 'automation_platform',
  },
  device_env: {
    key: 'device_env',
    name: 'Device management address and login credentials',
    owner_component: 'automation_platform',
  },
  residual_config: {
    key: 'residual_config',
    name: 'Device residual configuration check',
    owner_component: 'automation_platform',
    read_scope: 'device',
    remediation_kind: 'human_action',
    what: 'residual configuration on the device',
  },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Validates a pack-declared precheck checklist JSON object without inventing defaults or ignoring malformed fields. */
export function parsePrecheckChecklist(raw: unknown): {
  checklist?: PrecheckChecklist;
  error?: string;
} {
  if (!isPlainObject(raw)) {
    return { error: 'precheck checklist must be a JSON object' };
  }
  if (raw.schema !== undefined && raw.schema !== ENV_PRECHECK_SCHEMA) {
    return {
      error: `unsupported precheck checklist schema "${String(raw.schema)}" (expected "${ENV_PRECHECK_SCHEMA}")`,
    };
  }
  const version = nonEmptyString(raw.version);
  if (!version) {
    return { error: 'precheck checklist requires a non-empty string version' };
  }
  let defaultLayer: string | undefined;
  if (raw.default_layer !== undefined) {
    defaultLayer = nonEmptyString(raw.default_layer);
    if (!defaultLayer) {
      return {
        error: 'precheck checklist default_layer must be a non-empty string',
      };
    }
  }
  if (!isPlainObject(raw.layers)) {
    return { error: 'precheck checklist requires a layers object' };
  }
  if (!isPlainObject(raw.items)) {
    return { error: 'precheck checklist requires an items object' };
  }

  const items: Record<string, PrecheckChecklistItem> = {};
  for (const [mapKey, entry] of Object.entries(raw.items)) {
    const key = mapKey.trim();
    if (!key) {
      return { error: 'precheck checklist items cannot have an empty key' };
    }
    if (!isPlainObject(entry)) {
      return {
        error: `precheck checklist item "${key}" must be an object`,
      };
    }
    if (entry.key !== undefined) {
      const declaredKey = nonEmptyString(entry.key);
      if (declaredKey !== key) {
        return {
          error: `precheck checklist item "${key}" has mismatched key field`,
        };
      }
    }
    if (Object.hasOwn(entry, 'title_zh') || Object.hasOwn(entry, 'title')) {
      return {
        error: `precheck checklist item "${key}" uses unsupported field (use "name" instead of "title" or "title_zh")`,
      };
    }
    const name = nonEmptyString(entry.name);
    if (!name) {
      return {
        error: `precheck checklist item "${key}" requires a non-empty name`,
      };
    }
    let ownerComponent: PrecheckOwnerComponent | undefined;
    if (entry.owner_component !== undefined) {
      if (
        !PRECHECK_OWNER_COMPONENTS.includes(
          entry.owner_component as PrecheckOwnerComponent,
        )
      ) {
        return {
          error: `precheck checklist item "${key}" has invalid owner_component`,
        };
      }
      ownerComponent = entry.owner_component as PrecheckOwnerComponent;
    }
    let readScope: 'jump_host' | 'device' | undefined;
    if (entry.read_scope !== undefined) {
      if (entry.read_scope !== 'jump_host' && entry.read_scope !== 'device') {
        return {
          error: `precheck checklist item "${key}" has invalid read_scope (expected "jump_host" or "device")`,
        };
      }
      readScope = entry.read_scope;
    }
    let remediationKind: PrecheckRemediationKind | undefined;
    if (entry.remediation_kind !== undefined) {
      if (
        !PRECHECK_REMEDIATION_KINDS.includes(
          entry.remediation_kind as PrecheckRemediationKind,
        )
      ) {
        return {
          error: `precheck checklist item "${key}" has invalid remediation_kind`,
        };
      }
      remediationKind = entry.remediation_kind as PrecheckRemediationKind;
    }
    let autoFix: AutoFixRegistration | undefined;
    if (entry.auto_fix !== undefined) {
      if (!isPlainObject(entry.auto_fix)) {
        return {
          error: `precheck checklist item "${key}" auto_fix must be an object`,
        };
      }
      if (Object.hasOwn(entry.auto_fix, 'summary_zh')) {
        return {
          error: `precheck checklist item "${key}" auto_fix uses unsupported field "summary_zh" (use "summary")`,
        };
      }
      const actionId = nonEmptyString(entry.auto_fix.action_id);
      const target = nonEmptyString(entry.auto_fix.target);
      const summary = nonEmptyString(entry.auto_fix.summary);
      if (!actionId || !target || !summary) {
        return {
          error: `precheck checklist item "${key}" auto_fix requires non-empty action_id, target, and summary`,
        };
      }
      autoFix = { action_id: actionId, target, summary };
    }
    if (entry.what !== undefined && typeof entry.what !== 'string') {
      return {
        error: `precheck checklist item "${key}" what must be a string`,
      };
    }
    if (entry.read_hint !== undefined && typeof entry.read_hint !== 'string') {
      return {
        error: `precheck checklist item "${key}" read_hint must be a string`,
      };
    }
    items[key] = {
      key,
      name,
      ...(ownerComponent ? { owner_component: ownerComponent } : {}),
      ...(readScope ? { read_scope: readScope } : {}),
      ...(remediationKind ? { remediation_kind: remediationKind } : {}),
      ...(autoFix ? { auto_fix: autoFix } : {}),
      ...(typeof entry.what === 'string' && entry.what.trim()
        ? { what: entry.what.trim() }
        : {}),
      ...(typeof entry.read_hint === 'string' && entry.read_hint.trim()
        ? { read_hint: entry.read_hint.trim() }
        : {}),
    };
  }

  const layers: Record<string, string[]> = {};
  for (const [layerKey, rawList] of Object.entries(raw.layers)) {
    const name = layerKey.trim();
    if (!name) {
      return { error: 'precheck checklist layers cannot have an empty name' };
    }
    if (!Array.isArray(rawList)) {
      return {
        error: `precheck checklist layer "${name}" must be an array of item keys`,
      };
    }
    const keys: string[] = [];
    for (const rawItem of rawList) {
      const itemKey = nonEmptyString(rawItem);
      if (!itemKey) {
        return {
          error: `precheck checklist layer "${name}" contains a non-string or empty item key`,
        };
      }
      if (
        !Object.hasOwn(items, itemKey) &&
        !Object.hasOwn(BUILTIN_PRECHECK_ITEMS, itemKey)
      ) {
        return {
          error: `precheck checklist layer "${name}" references undeclared item "${itemKey}"`,
        };
      }
      keys.push(itemKey);
    }
    layers[name] = keys;
  }

  if (defaultLayer && !Object.hasOwn(layers, defaultLayer)) {
    return {
      error: `precheck checklist default_layer "${defaultLayer}" is not declared in layers`,
    };
  }

  return {
    checklist: {
      ...(raw.schema === ENV_PRECHECK_SCHEMA
        ? { schema: ENV_PRECHECK_SCHEMA }
        : {}),
      version,
      ...(defaultLayer ? { default_layer: defaultLayer } : {}),
      layers,
      items,
    },
  };
}

function readChecklistFile(filePath: string): {
  checklist?: PrecheckChecklist;
  source: string;
  error?: string;
} {
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      source: filePath,
      error: `Failed to read precheck checklist at ${filePath}: ${reason}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      source: filePath,
      error: `Failed to parse precheck checklist JSON at ${filePath}: ${reason}`,
    };
  }
  const checked = parsePrecheckChecklist(parsed);
  if (checked.error || !checked.checklist) {
    return {
      source: filePath,
      error: `Invalid precheck checklist at ${filePath}: ${checked.error ?? 'validation failed'}`,
    };
  }
  return { checklist: checked.checklist, source: filePath };
}

/**
 * Loads the active pack-declared precheck checklist from `checklistPath` or the first
 * matching file under `<home|workspace>/.agents/skills/<pack>/[references/]precheck-checklist.json`.
 * Returns `{}` when no pack checklist exists; returns `{ error }` when a file exists or was
 * explicitly supplied and cannot be read or validated.
 */
export function loadPrecheckChecklist(options?: {
  home?: string;
  workspace?: string;
  checklistPath?: string;
}): { checklist?: PrecheckChecklist; source?: string; error?: string } {
  const explicit = options?.checklistPath?.trim();
  if (explicit) {
    return readChecklistFile(explicit);
  }
  const roots = [options?.home, options?.workspace].filter(
    (value): value is string =>
      typeof value === 'string' && value.trim().length > 0,
  );
  for (const root of roots) {
    const skillsDir = join(root, '.agents', 'skills');
    if (!existsSync(skillsDir)) continue;
    let packs: string[];
    try {
      packs = readdirSync(skillsDir).sort();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      const reason = error instanceof Error ? error.message : String(error);
      return {
        source: skillsDir,
        error: `Failed to scan skill packs in ${skillsDir}: ${reason}`,
      };
    }
    for (const pack of packs) {
      const candidates = [
        join(skillsDir, pack, 'precheck-checklist.json'),
        join(skillsDir, pack, 'references', 'precheck-checklist.json'),
      ];
      for (const candidate of candidates) {
        if (!existsSync(candidate)) continue;
        return readChecklistFile(candidate);
      }
    }
  }
  return {};
}

export interface EnvPrecheckFinding {
  key: string;
  name: string;
  owner_component: PrecheckOwnerComponent;
  device?: string;
  severity: PrecheckSeverity;
  remediation_kind: PrecheckRemediationKind;
  auto_fix_action?: string;
  unknown_from_checker_error?: boolean;
  evidence: string;
  next_action: string;
}

/** One line Circle typed to a console of this conversation, and what the console printed for it. */
export interface PrecheckReading {
  /** The console it was read through: its id, its name and where it sits. */
  console: string;
  /** The line typed, as the call gave it. */
  line: string;
  /** What was printed; `printed_lines` is how many lines there were. */
  printed: string[];
  printed_lines: number;
  /** The text the printout had to contain, as the call gave it. None where the call gave none. */
  expect?: string;
  /** Whether the printout met the condition the call set. */
  met: boolean;
  /** The condition is the call's, not Circle's: a verdict on it is not confirmed. */
  status: 'unconfirmed';
}

export interface PrecheckReadingRecord extends PrecheckReading {
  key: string;
  device?: string;
}

export interface ResidualCleanupState {
  detected: boolean;
  known_ledger_items: string[];
  foreign_items_to_clear: string[];
  user_confirmed: boolean;
}

export interface PerCaseSkipEntry {
  item_id: string;
  reason: 'config_already_present' | 'no_verify_command';
  detail: string;
}

export interface EnvironmentPrecheckReport {
  schema: typeof ENV_PRECHECK_SCHEMA;
  bed_id: string;
  layer: PrecheckLayer;
  checklist_version: string;
  checklist_source?: string;
  ready: boolean;
  auto_remediation_attempted: boolean;
  findings: EnvPrecheckFinding[];
  readings?: PrecheckReadingRecord[];
  residual_cleanup: ResidualCleanupState;
  per_case_skips: PerCaseSkipEntry[];
}

export interface JumpHostCheckConfig {
  host?: string;
  user?: string;
  credentialRef?: string;
  keyPath?: string;
  /** Whether Circle's own record of trusted host keys holds a key for this host: the only thing that counts as confirmed. */
  hostKeyTrusted?: boolean;
  /** The call said the key is trusted. That is no reading: it changes nothing, and the evidence says it was not counted. */
  hostKeyClaimed?: boolean;
}

export interface DeviceCheckConfig {
  name: string;
  managementIp?: string;
  credentialRef?: string;
  profileName?: string;
  expectedBuild?: string;
}

export interface ResultChannelProbe {
  exportPathReachable: boolean;
  statusQueryReachable: boolean;
}

export interface ResidualDeviceObservation {
  device: string;
  knownLedgerItems?: readonly string[];
  foreignItems?: readonly string[];
}

export interface AutoFixCandidateInput {
  key: string;
  ok: boolean;
  evidence: string;
}

export type AutoFixCheckSpec =
  | (() => Promise<AutoFixCandidateInput>)
  | {
      key: AutoFixCandidateInput['key'];
      check: () => Promise<
        Omit<AutoFixCandidateInput, 'key'> & {
          key?: AutoFixCandidateInput['key'];
        }
      >;
    };

/**
 * An item Circle read through a console it holds, judged against the condition the call gave: the printout is Circle's own
 * reading, and the verdict rests on that condition. `unread` is for a line that was not typed or a read that was not whole.
 */
export interface ItemReadingInput {
  key: string;
  /** The device a device-scoped reading is of. */
  device?: string;
  outcome: 'met' | 'not_met' | 'unread';
  /** For `unread`: what stopped it, in words that end with what to do. */
  why?: string;
  readings: readonly PrecheckReading[];
  /** For `not_met` residual_config readings: the lines the device printed, each one an item that is left. */
  leftovers?: readonly string[];
}

/** An item key declared by a checklist or built-in local checks. */
export type UnreadItemKey = string;

/**
 * An item the check was asked about and nobody read: what the call says about it is no reading, so it is listed as not known,
 * never as fine, and the check is not ready.
 */
export interface UnreadItemInput {
  key: UnreadItemKey;
  /** The device the item is about, where it is about one. */
  device?: string;
  /** What the call said about the item, if it said anything: shown as the call's own words. */
  said?: string;
}

export interface RunEnvPrecheckInput {
  bed_id: string;
  layer?: PrecheckLayer;
  checklist?: PrecheckChecklist;
  checklistSource?: string;
  checklistError?: string;
  jumpHost?: JumpHostCheckConfig;
  devices?: readonly DeviceCheckConfig[];
  profiles?: readonly TerminalProfile[];
  /** A reading of the serial reset channel by the caller. A call's claim that it is configured goes in `unread`, not here. */
  serialResetConfigured?: boolean;
  /** A probe of the result channel the caller runs. A call's claim about the channel goes in `unread`, not here. */
  checkResultChannel?: () => Promise<ResultChannelProbe>;
  /** Checks the caller runs against items whose `auto_fix` is declared by the active checklist. */
  autoFixChecks?: readonly AutoFixCheckSpec[];
  /** What was read off the devices: one entry for each device that was read, with no items for one that holds nothing. */
  checkResiduals?: () => Promise<readonly ResidualDeviceObservation[]>;
  residualUserConfirmed?: boolean;
  /** What the caller read through consoles it holds, one entry for each item (and device): readings, not claims. */
  readings?: readonly ItemReadingInput[];
  /**
   * What the call says the devices hold. Items it names are listed to be cleared, as what is left; an empty list is not a
   * reading, and a device that is only named here has not been read.
   */
  claimedResiduals?: readonly ResidualDeviceObservation[];
  /** Items asked about that nobody read. */
  unread?: readonly UnreadItemInput[];
  perCaseSkips?: readonly PerCaseSkipEntry[];
  secrets?: Record<string, string>;
}

function itemDefFor(
  key: string,
  checklist?: PrecheckChecklist,
): PrecheckChecklistItem | undefined {
  if (checklist && Object.hasOwn(checklist.items, key)) {
    return checklist.items[key];
  }
  if (Object.hasOwn(BUILTIN_PRECHECK_ITEMS, key)) {
    return BUILTIN_PRECHECK_ITEMS[key as keyof typeof BUILTIN_PRECHECK_ITEMS];
  }
  return undefined;
}

function nameFor(key: string, checklist?: PrecheckChecklist): string {
  return (
    itemDefFor(key, checklist)?.name ??
    `Unknown environment check item (${key})`
  );
}

function ownerFor(
  key: string,
  checklist?: PrecheckChecklist,
): PrecheckOwnerComponent {
  return itemDefFor(key, checklist)?.owner_component ?? 'automation_platform';
}

const readOnJumpHost = (item: string, hint?: string): string =>
  `Read it through the jump host terminal: connect with terminal_connect, add { item: "${item}", terminal_session: <jump host terminal id>, command: <read-only command${hint ? `, ${hint}` : ''}>, expect: <optional expected text in output> } to reads, and rerun env_precheck.`;

const readOnDevice = (item: string, device?: string, hint?: string): string =>
  `Connect to ${device ? `device ${device}` : 'each device'} with terminal_connect, add { item: "${item}", device: ${device ? `"${device}"` : '<device name>'}, terminal_session: <its terminal id>, command: <view command starting with show or display${hint ? `, ${hint}` : item === 'residual_config' ? '; output lists residual items, empty output means none' : ''}> } to reads, and rerun env_precheck.`;

/** The finding for an item the check was asked about and nobody read: not known, never fine, and it keeps the check from being ready. */
function unreadFinding(
  entry: UnreadItemInput,
  checklist?: PrecheckChecklist,
): EnvPrecheckFinding {
  const said = entry.said ?? '';
  const called = said
    ? `; the call claimed "${said}", which is not a check`
    : '';
  const def = itemDefFor(entry.key, checklist);
  const name = nameFor(entry.key, checklist);
  const owner = ownerFor(entry.key, checklist);
  if (entry.key === 'residual_config') {
    const where = entry.device ? `device ${entry.device}` : 'devices';
    return {
      key: 'residual_config',
      name,
      owner_component: owner,
      ...(entry.device ? { device: entry.device } : {}),
      severity: 'not_read',
      remediation_kind: 'human_action',
      unknown_from_checker_error: true,
      evidence: entry.device
        ? `Nobody read whether ${where} has residual configuration: this call did not read it through its terminal, so there is no view command to check and it is not treated as clean${called}`
        : `Nobody read whether ${where} have residual configuration: this call read no device and no device is registered in the environment${called}`,
      next_action: entry.device
        ? readOnDevice('residual_config', entry.device, def?.read_hint)
        : `Register devices in the environment first; ${readOnDevice('residual_config', undefined, def?.read_hint)}`,
    };
  }
  const serial = entry.key === 'serial_reset_channel';
  const what = def?.what ?? name;
  const device =
    entry.device ??
    (def?.read_scope === 'jump_host' && !def.auto_fix
      ? 'jump-host'
      : undefined);
  const next = serial
    ? 'Circle has no serial reset channel to read: provide a verified serial reset reading or remove serial_reset_channel from the checklist.'
    : def?.read_scope === 'device'
      ? readOnDevice(entry.key, device, def.read_hint)
      : readOnJumpHost(entry.key, def?.read_hint);
  return {
    key: entry.key,
    name,
    owner_component: owner,
    ...(device ? { device } : {}),
    severity: 'not_read',
    remediation_kind: serial ? 'notify_only' : 'human_action',
    unknown_from_checker_error: true,
    evidence: serial
      ? `Nobody read ${what}: Circle has none to read${called}`
      : `Nobody read ${what}: this call did not read it through a terminal${called}`,
    next_action: next,
  };
}

/** What a reading Circle made is, in words: where it read, the line it typed, what was printed, and the condition it was judged by. */
function describeReading(reading: PrecheckReading, leftovers: boolean): string {
  const told = reading.printed.join(' | ');
  const printed = reading.printed_lines
    ? `printed ${reading.printed_lines} line(s): ${told}`
    : 'printed nothing';
  const condition = leftovers
    ? reading.printed_lines
      ? 'each printed line counts as residual configuration'
      : 'no residual configuration'
    : reading.expect
      ? `call required output to contain "${reading.expect}": ${reading.met ? 'met' : 'not met'}`
      : `call required non-empty output: ${reading.met ? 'received' : 'empty'}`;
  return `read "${reading.line}" on terminal ${reading.console}, ${printed}; ${condition}`;
}

/** A reading kept verbatim as the answer carries it. */
function cleanReading(reading: PrecheckReading): PrecheckReading {
  return {
    console: reading.console,
    line: reading.line,
    printed: [...reading.printed],
    printed_lines: reading.printed_lines,
    ...(reading.expect ? { expect: reading.expect } : {}),
    met: reading.met,
    status: 'unconfirmed',
  };
}

/**
 * The finding for an item Circle read through a console: fine where the printout met the condition the call set, a problem
 * where it did not, and not known where the line was not typed or the read was not whole. The line and the condition are the
 * call's, so the answer says so and never calls the item confirmed.
 */
function readingFinding(
  input: ItemReadingInput,
  checklist?: PrecheckChecklist,
  residualUserConfirmed = false,
): { finding: EnvPrecheckFinding; readings: PrecheckReadingRecord[] } {
  const device = input.device;
  const readings = input.readings.map((one) => cleanReading(one));
  const leftovers = input.key === 'residual_config';
  const def = itemDefFor(input.key, checklist);
  const name = nameFor(input.key, checklist);
  const owner = ownerFor(input.key, checklist);
  const findingDevice =
    leftovers || def?.auto_fix
      ? device
      : (device ?? (def?.read_scope === 'jump_host' ? 'jump-host' : undefined));
  const records: PrecheckReadingRecord[] = readings.map((one) => ({
    key: input.key,
    ...(findingDevice ? { device: findingDevice } : {}),
    ...one,
  }));
  if (input.outcome === 'unread') {
    const base = unreadFinding(
      { key: input.key, ...(device ? { device } : {}) },
      checklist,
    );
    const tried = leftovers
      ? `whether device ${device ?? ''} has residual configuration`
      : (def?.what ?? name);
    return {
      finding: {
        ...base,
        evidence: `Tried to read ${tried}, but could not: ${input.why ?? 'reason not given'}${
          leftovers
            ? '; no view command to check, so it is not treated as clean'
            : ''
        }`,
      },
      readings: records,
    };
  }
  const met = input.outcome === 'met';
  const evidence =
    readings.map((one) => describeReading(one, leftovers)).join('; ') +
    '. This condition was supplied by the call; status is unconfirmed';
  if (leftovers) {
    return {
      finding: {
        key: 'residual_config',
        name,
        owner_component: owner,
        ...(device ? { device } : {}),
        severity: met ? 'ok' : residualUserConfirmed ? 'note' : 'problem',
        remediation_kind: 'human_action',
        evidence,
        next_action: met
          ? 'No action needed'
          : residualUserConfirmed
            ? 'Confirmed; proceed to recorded cleanup flow'
            : 'List all residual items across all devices at once and get explicit user confirmation before clearing',
      },
      readings: records,
    };
  }
  if (def?.auto_fix) {
    return {
      finding: {
        key: input.key,
        name,
        owner_component: owner,
        ...(device ? { device } : {}),
        severity: met ? 'ok' : 'problem',
        remediation_kind: 'auto_fix',
        auto_fix_action: def.auto_fix.action_id,
        evidence,
        next_action: met
          ? 'No action needed'
          : `Run registered auto-fix ${def.auto_fix.action_id}: ${def.auto_fix.summary}`,
      },
      readings: records,
    };
  }
  return {
    finding: {
      key: input.key,
      name,
      owner_component: owner,
      ...(findingDevice ? { device: findingDevice } : {}),
      severity: met ? 'ok' : 'problem',
      remediation_kind: def?.remediation_kind ?? 'human_action',
      evidence,
      next_action: met
        ? 'No action needed'
        : `Resolve "${name}" and rerun env_precheck`,
    },
    readings: records,
  };
}

/** Whether an item was not read or its checker errored: either way what it is, is not known. */
function isUnknown(finding: EnvPrecheckFinding): boolean {
  return (
    finding.severity === 'not_read' ||
    finding.unknown_from_checker_error === true
  );
}

/** One residual item as the precheck lists it and as a cleanup's answer names it: the device, then the item. */
export function residualItemLine(
  device: string,
  item: string,
  _secrets: Record<string, string> = {},
): string {
  return `${device}: ${item}`;
}

/** Guard ensuring every `auto_fix` finding resolves to an `auto_fix` declared by the active pack checklist. */
export function assertAutoFixBindings(
  findings: readonly EnvPrecheckFinding[],
  checklist?: PrecheckChecklist,
): void {
  for (const finding of findings) {
    if (finding.remediation_kind !== 'auto_fix') continue;
    const registered =
      checklist && Object.hasOwn(checklist.items, finding.key)
        ? checklist.items[finding.key]?.auto_fix
        : undefined;
    if (
      !registered ||
      !finding.auto_fix_action ||
      finding.auto_fix_action !== registered.action_id
    ) {
      throw new Error(
        `ENV_PRECHECK_UNREGISTERED_AUTO_FIX: ${finding.key} (${finding.auto_fix_action ?? 'none'})`,
      );
    }
  }
}

async function runCheckerSafely(
  key: string,
  device: string | undefined,
  ownerComponent: PrecheckOwnerComponent,
  checklist: PrecheckChecklist | undefined,
  fn: () => Promise<EnvPrecheckFinding>,
): Promise<EnvPrecheckFinding> {
  try {
    return await fn();
  } catch (error) {
    const errorType =
      error instanceof Error && error.name ? error.name : 'CheckerError';
    const name = nameFor(key, checklist);
    return {
      key,
      name,
      owner_component: ownerComponent,
      ...(device ? { device } : {}),
      severity: 'not_read',
      remediation_kind: 'human_action',
      unknown_from_checker_error: true,
      evidence: `Precheck probe status unknown (checker_exception:${errorType})`,
      next_action: `Check reachability and output format for "${name}" probe, then rerun env_precheck`,
    };
  }
}

/**
 * Runs Circle's read-only environment precheck using universal built-in local checks
 * (`jumphost`, `device_env`, `residual_config`) plus any pack-declared checklist layers and items.
 */
export async function runEnvPrecheck(
  input: RunEnvPrecheckInput,
): Promise<EnvironmentPrecheckReport> {
  const checklist = input.checklist;
  const checklistSource = checklist
    ? (input.checklistSource ?? 'inline')
    : undefined;
  const checklistVersion = checklist?.version ?? 'none';
  const declaredLayers = checklist ? Object.keys(checklist.layers) : [];
  const requestedLayer = input.layer?.trim() || undefined;
  const layer: PrecheckLayer = requestedLayer
    ? requestedLayer
    : (checklist?.default_layer ?? declaredLayers[0] ?? DEFAULT_PRECHECK_LAYER);

  const findings: EnvPrecheckFinding[] = [];
  const consoleReadings: PrecheckReadingRecord[] = [];
  if (input.checklistError) {
    findings.push({
      key: 'precheck_checklist',
      name: 'Pack precheck checklist',
      owner_component: 'automation_platform',
      severity: 'not_read',
      remediation_kind: 'human_action',
      unknown_from_checker_error: true,
      evidence: `Failed to load pack precheck checklist: ${input.checklistError}`,
      next_action:
        'Fix or remove the invalid precheck-checklist.json file, or pass a valid checklist object, then rerun env_precheck',
    });
  }

  const devices = input.devices ?? [];
  const hasDevices = devices.length > 0;
  let listed: Set<string>;
  if (requestedLayer && requestedLayer !== DEFAULT_PRECHECK_LAYER) {
    if (!checklist || !Object.hasOwn(checklist.layers, requestedLayer)) {
      findings.push({
        key: 'precheck_layer',
        name: 'Precheck layer declaration',
        owner_component: 'automation_platform',
        severity: 'not_read',
        remediation_kind: 'human_action',
        unknown_from_checker_error: true,
        evidence: checklist
          ? `Requested precheck layer "${requestedLayer}" is not declared by checklist "${checklist.version}" (declared layers: ${declaredLayers.join(', ') || 'none'})`
          : `Requested precheck layer "${requestedLayer}" is not declared because no pack precheck checklist was loaded`,
        next_action:
          'Pass a layer declared by the installed pack precheck checklist, omit layer to use pre_run, or install the pack providing precheck-checklist.json',
      });
      listed = new Set<string>();
    } else {
      listed = new Set<string>(checklist.layers[requestedLayer]!);
    }
  } else if (checklist && Object.hasOwn(checklist.layers, layer)) {
    listed = new Set<string>(checklist.layers[layer]!);
  } else {
    listed = new Set<string>(hasDevices ? ['residual_config'] : []);
  }

  const profileByName = new Map(
    (input.profiles ?? []).map((p) => [p.name.toLowerCase(), p]),
  );

  // Built-in local check: jumphost (no network; problem + human_action)
  findings.push(
    await runCheckerSafely(
      'jumphost',
      'jump-host',
      ownerFor('jumphost', checklist),
      checklist,
      async () => {
        const jh = input.jumpHost;
        const missing: string[] = [];
        if (!jh?.host?.trim()) missing.push('jump host address');
        if (!jh?.user?.trim()) missing.push('login user name');
        if (!jh?.credentialRef?.trim() && !jh?.keyPath?.trim())
          missing.push('secret credential name or private key path');
        const keyMissing = 'host key fingerprint confirmation';
        if (!jh?.hostKeyTrusted) missing.push(keyMissing);

        if (missing.length > 0) {
          const claimed =
            jh?.hostKeyClaimed && !jh.hostKeyTrusted
              ? "; the call claimed the host key is confirmed, which does not count: only Circle's own trusted host key record counts, written when the user chooses trust for good while connecting"
              : '';
          return {
            key: 'jumphost',
            name: nameFor('jumphost', checklist),
            owner_component: ownerFor('jumphost', checklist),
            device: 'jump-host',
            severity: 'problem',
            remediation_kind: 'human_action',
            evidence: `Jump host local check is missing: ${missing.join(', ')}${claimed}`,
            next_action:
              missing.length === 1 && missing[0] === keyMissing
                ? 'Connect once with terminal_connect and choose "trust for good" on the host key card (only local-network hosts are saved; "connect once" and auto mode do not save it)'
                : 'Fill in the jump host address, credential name, and host key confirmation with terminal_profile_save and /secrets',
          };
        }
        return {
          key: 'jumphost',
          name: nameFor('jumphost', checklist),
          owner_component: ownerFor('jumphost', checklist),
          device: 'jump-host',
          severity: 'ok',
          remediation_kind: 'human_action',
          evidence: `Jump host ${jh!.host} login configuration is complete and its host key is confirmed`,
          next_action: 'No action needed',
        };
      },
    ),
  );

  // Caller-supplied auto_fix probes, validated strictly against the active checklist
  for (const spec of input.autoFixChecks ?? []) {
    const declaredKey = typeof spec === 'function' ? 'auto_fix' : spec.key;
    const checkFn = typeof spec === 'function' ? spec : spec.check;
    const candidate = await runCheckerSafely(
      declaredKey,
      undefined,
      ownerFor(declaredKey, checklist),
      checklist,
      async () => {
        const raw = await checkFn();
        const key = raw.key ?? (typeof spec === 'function' ? '' : spec.key);
        const reg =
          key && checklist && Object.hasOwn(checklist.items, key)
            ? checklist.items[key]?.auto_fix
            : undefined;
        if (!key || !reg) {
          throw new Error('UNREGISTERED_AUTO_FIX');
        }
        return {
          key,
          name: nameFor(key, checklist),
          owner_component: ownerFor(key, checklist),
          severity: raw.ok ? 'ok' : 'problem',
          remediation_kind: 'auto_fix',
          auto_fix_action: reg.action_id,
          evidence: raw.evidence,
          next_action: raw.ok
            ? 'No action needed'
            : `Run registered auto-fix ${reg.action_id}: ${reg.summary}`,
        };
      },
    );
    findings.push(candidate);
  }

  // Built-in local check: device_env (evaluate all devices non-fail-fast; warning + notify_only)
  if (devices.length === 0) {
    findings.push({
      key: 'device_env',
      name: nameFor('device_env', checklist),
      owner_component: ownerFor('device_env', checklist),
      severity: 'warning',
      remediation_kind: 'notify_only',
      evidence: 'No target devices are registered in the environment list',
      next_action:
        'Add target device management addresses and login profiles via terminal_profile_save before proceeding',
    });
  } else {
    for (const dev of devices) {
      findings.push(
        await runCheckerSafely(
          'device_env',
          dev.name,
          ownerFor('device_env', checklist),
          checklist,
          async () => {
            const profile = dev.profileName
              ? profileByName.get(dev.profileName.toLowerCase())
              : profileByName.get(dev.name.toLowerCase());
            const hasIp = Boolean(dev.managementIp?.trim() || profile?.host);
            const hasCred = Boolean(
              dev.credentialRef?.trim() ||
              profile?.passwordSecret ||
              profile?.keyPath,
            );
            const gaps: string[] = [];
            if (!hasIp) gaps.push('management address');
            if (!hasCred) gaps.push('login credential reference');
            if (gaps.length > 0) {
              return {
                key: 'device_env',
                name: nameFor('device_env', checklist),
                owner_component: ownerFor('device_env', checklist),
                device: dev.name,
                severity: 'warning',
                remediation_kind: 'notify_only',
                evidence: `Device ${dev.name} is missing ${gaps.join(' and ')}; command lookup may not be able to reach the device`,
                next_action: `Use terminal_profile_save and /secrets to add the management address and credential name for device ${dev.name}`,
              };
            }
            return {
              key: 'device_env',
              name: nameFor('device_env', checklist),
              owner_component: ownerFor('device_env', checklist),
              device: dev.name,
              severity: 'ok',
              remediation_kind: 'notify_only',
              evidence: `Device ${dev.name} address and login credential reference are complete`,
              next_action: 'No action needed',
            };
          },
        ),
      );
    }
  }

  const unreadEntry = (key: UnreadItemKey): UnreadItemInput | undefined =>
    (input.unread ?? []).find(
      (entry) => entry.key === key && entry.device === undefined,
    );

  // Optional serial_reset_channel: evaluated only when declared by the checklist or passed explicitly
  const serialClaim = (input.unread ?? []).find(
    (entry) => entry.key === 'serial_reset_channel',
  );
  if (
    listed.has('serial_reset_channel') ||
    input.serialResetConfigured !== undefined ||
    serialClaim
  ) {
    if (serialClaim && !input.serialResetConfigured) {
      findings.push(unreadFinding(serialClaim, checklist));
    } else if (input.serialResetConfigured === undefined) {
      findings.push(unreadFinding({ key: 'serial_reset_channel' }, checklist));
    } else {
      findings.push({
        key: 'serial_reset_channel',
        name: nameFor('serial_reset_channel', checklist),
        owner_component: ownerFor('serial_reset_channel', checklist),
        severity: input.serialResetConfigured ? 'ok' : 'warning',
        remediation_kind: 'notify_only',
        evidence: input.serialResetConfigured
          ? 'Serial reset baseline recovery channel is configured'
          : 'Serial reset recovery channel is not configured; execution is not blocked, but automatic serial reset is unavailable if the device baseline is corrupted',
        next_action: input.serialResetConfigured
          ? 'No action needed'
          : 'If hard serial reset recovery is needed later, configure a serial adapter in the automation platform',
      });
    }
  }

  // Optional web_terminal_env: evaluated only when declared by the loaded checklist layer
  if (listed.has('web_terminal_env')) {
    findings.push({
      key: 'web_terminal_env',
      name: nameFor('web_terminal_env', checklist),
      owner_component: 'not_applicable',
      severity: 'note',
      remediation_kind: 'notify_only',
      evidence:
        'Circle uses its built-in local device terminal (SSH/Telnet) instead of a standalone web terminal UI; not applicable',
      next_action: 'No configuration needed',
    });
  }

  // Caller-supplied result_channel probe (read-only two-path check)
  if (input.checkResultChannel) {
    findings.push(
      await runCheckerSafely(
        'result_channel',
        'jump-host',
        ownerFor('result_channel', checklist),
        checklist,
        async () => {
          const probe = await input.checkResultChannel!();
          if (!probe.exportPathReachable && !probe.statusQueryReachable) {
            return {
              key: 'result_channel',
              name: nameFor('result_channel', checklist),
              owner_component: ownerFor('result_channel', checklist),
              device: 'jump-host',
              severity: 'problem',
              remediation_kind: 'human_action',
              evidence:
                'Both read-only result export and gateway status query probes from the jump host are unreachable',
              next_action:
                'Check connectivity from the jump host to the gateway result export port and gateway status, then rerun precheck',
            };
          }
          return {
            key: 'result_channel',
            name: nameFor('result_channel', checklist),
            owner_component: ownerFor('result_channel', checklist),
            device: 'jump-host',
            severity: 'ok',
            remediation_kind: 'human_action',
            evidence: 'Result readback channel read-only probe passed',
            next_action: 'No action needed',
          };
        },
      ),
    );
  }

  // Remaining pack-declared, read, or unread items (excluding built-in and special-cased keys)
  const handledSeparately = new Set([
    'jumphost',
    'device_env',
    'residual_config',
    'serial_reset_channel',
    'web_terminal_env',
    'precheck_checklist',
    'precheck_layer',
  ]);
  const extraKeys = new Set<string>();
  for (const key of listed) {
    if (!handledSeparately.has(key)) extraKeys.add(key);
  }
  for (const reading of input.readings ?? []) {
    if (!handledSeparately.has(reading.key)) extraKeys.add(reading.key);
  }
  for (const entry of input.unread ?? []) {
    if (!handledSeparately.has(entry.key)) extraKeys.add(entry.key);
  }
  for (const key of extraKeys) {
    if (findings.some((f) => f.key === key)) continue;
    const reading = (input.readings ?? []).find((one) => one.key === key);
    if (reading) {
      const built = readingFinding(reading, checklist);
      findings.push(built.finding);
      consoleReadings.push(...built.readings);
    } else {
      findings.push(unreadFinding(unreadEntry(key) ?? { key }, checklist));
    }
  }

  // Residual scan (non-fail-fast across ALL devices, strictly read-only)
  const knownLedger: string[] = [];
  const foreignItems: string[] = [];
  const readByCaller = new Set<string>();
  if (input.checkResiduals) {
    try {
      const observations = await input.checkResiduals();
      for (const obs of observations) {
        readByCaller.add(obs.device.toLowerCase());
        for (const item of obs.knownLedgerItems ?? []) {
          const safe = residualItemLine(obs.device, item);
          if (safe) knownLedger.push(safe);
        }
        for (const item of obs.foreignItems ?? []) {
          const safe = residualItemLine(obs.device, item);
          if (safe) foreignItems.push(safe);
        }
      }
      if (observations.length === 0) {
        findings.push(unreadFinding({ key: 'residual_config' }, checklist));
      } else if (knownLedger.length > 0 || foreignItems.length > 0) {
        findings.push({
          key: 'residual_config',
          name: nameFor('residual_config', checklist),
          owner_component: ownerFor('residual_config', checklist),
          severity: input.residualUserConfirmed ? 'note' : 'problem',
          remediation_kind: 'human_action',
          evidence: `Found ${knownLedger.length} recorded leftover item(s) and ${foreignItems.length} foreign residual item(s)`,
          next_action: input.residualUserConfirmed
            ? 'Confirmed; proceed to recorded cleanup flow'
            : 'List all residual items across all devices at once and get explicit user confirmation before clearing',
        });
      } else {
        findings.push({
          key: 'residual_config',
          name: nameFor('residual_config', checklist),
          owner_component: ownerFor('residual_config', checklist),
          severity: 'ok',
          remediation_kind: 'human_action',
          evidence: `Based on readings supplied by the caller (${[
            ...new Set(observations.map((obs) => obs.device)),
          ].join(', ')}), no residual configuration was found`,
          next_action: 'No action needed',
        });
      }
    } catch (error) {
      const errorType =
        error instanceof Error && error.name ? error.name : 'CheckerError';
      findings.push({
        key: 'residual_config',
        name: nameFor('residual_config', checklist),
        owner_component: ownerFor('residual_config', checklist),
        severity: 'not_read',
        remediation_kind: 'human_action',
        unknown_from_checker_error: true,
        evidence: `Residual probe status unknown (checker_exception:${errorType})`,
        next_action:
          'Restore read-only query connectivity to all devices and rerun the residual check',
      });
    }
  }
  for (const entry of input.unread ?? []) {
    if (entry.key !== 'residual_config') continue;
    if (
      findings.some(
        (f) =>
          f.key === 'residual_config' &&
          isUnknown(f) &&
          f.device === entry.device,
      )
    )
      continue;
    findings.push(unreadFinding(entry, checklist));
  }

  let claimedItems = 0;
  for (const obs of input.claimedResiduals ?? []) {
    for (const [items, into] of [
      [obs.knownLedgerItems ?? [], knownLedger],
      [obs.foreignItems ?? [], foreignItems],
    ] as const) {
      for (const item of items) {
        const line = residualItemLine(obs.device, item);
        if (!line || knownLedger.includes(line) || foreignItems.includes(line))
          continue;
        into.push(line);
        claimedItems++;
      }
    }
  }
  if (claimedItems > 0) {
    findings.push({
      key: 'residual_config',
      name: nameFor('residual_config', checklist),
      owner_component: ownerFor('residual_config', checklist),
      severity: input.residualUserConfirmed ? 'note' : 'problem',
      remediation_kind: 'human_action',
      evidence: `The call reported ${claimedItems} residual item(s) on devices; that is only a claim and Circle did not read them through a terminal`,
      next_action: input.residualUserConfirmed
        ? 'Confirmed; proceed to recorded cleanup flow'
        : 'List all residual items across all devices at once and get explicit user confirmation before clearing',
    });
  }

  const named = new Map<string, string>();
  const nameDevice = (device: string | undefined): void => {
    if (device && !named.has(device.toLowerCase()))
      named.set(device.toLowerCase(), device);
  };
  for (const dev of devices) nameDevice(dev.name);
  for (const one of input.readings ?? []) {
    if (one.key === 'residual_config') nameDevice(one.device);
  }
  for (const obs of input.claimedResiduals ?? []) nameDevice(obs.device);
  for (const [lower, device] of named) {
    const reading = (input.readings ?? []).find(
      (one) =>
        one.key === 'residual_config' && one.device?.toLowerCase() === lower,
    );
    if (reading) {
      const built = readingFinding(
        reading,
        checklist,
        Boolean(input.residualUserConfirmed),
      );
      findings.push(built.finding);
      consoleReadings.push(...built.readings);
      if (reading.outcome === 'not_met') {
        for (const left of reading.leftovers ?? []) {
          const line = residualItemLine(device, left);
          if (line && !foreignItems.includes(line)) foreignItems.push(line);
        }
      }
    } else if (
      listed.has('residual_config') &&
      !readByCaller.has(lower) &&
      !findings.some(
        (f) =>
          f.key === 'residual_config' &&
          isUnknown(f) &&
          f.device?.toLowerCase() === lower,
      )
    ) {
      findings.push(
        unreadFinding({ key: 'residual_config', device }, checklist),
      );
    }
  }
  if (
    !named.size &&
    listed.has('residual_config') &&
    !findings.some((f) => f.key === 'residual_config')
  ) {
    findings.push(unreadFinding({ key: 'residual_config' }, checklist));
  }

  assertAutoFixBindings(findings, checklist);

  const residualDetected = knownLedger.length > 0 || foreignItems.length > 0;
  const residualConfirmed = Boolean(input.residualUserConfirmed);
  const hasBlockingFinding = findings.some(
    (f) => f.severity === 'problem' || isUnknown(f),
  );
  const ready = !hasBlockingFinding && (!residualDetected || residualConfirmed);

  return {
    schema: ENV_PRECHECK_SCHEMA,
    bed_id: input.bed_id || 'unnamed-bed',
    layer,
    checklist_version: checklistVersion,
    ...(checklistSource ? { checklist_source: checklistSource } : {}),
    ready,
    auto_remediation_attempted: false,
    findings,
    ...(consoleReadings.length ? { readings: consoleReadings } : {}),
    residual_cleanup: {
      detected: residualDetected,
      known_ledger_items: knownLedger,
      foreign_items_to_clear: foreignItems,
      user_confirmed: residualConfirmed,
    },
    per_case_skips: [...(input.perCaseSkips ?? [])],
  };
}

export interface ResidualCleanupPlan {
  itemsToClear: string[];
  cleared: string[];
}

/**
 * Executes explicit residual cleanup ONLY after the precheck report has listed
 * all residual items across devices and the user explicitly confirmed cleanup.
 */
export async function executeResidualCleanup(
  report: EnvironmentPrecheckReport,
  clearFn: (items: readonly string[]) => Promise<readonly string[]>,
): Promise<ResidualCleanupPlan> {
  const {
    detected,
    known_ledger_items,
    foreign_items_to_clear,
    user_confirmed,
  } = report.residual_cleanup;
  const itemsToClear = [...known_ledger_items, ...foreign_items_to_clear];
  if (!detected || itemsToClear.length === 0) {
    return { itemsToClear: [], cleared: [] };
  }
  if (!user_confirmed) {
    throw new Error(
      'ENV_PRECHECK_CLEANUP_UNCONFIRMED: disclose the full residual configuration list and obtain user confirmation before clearing',
    );
  }
  const cleared = await clearFn(itemsToClear);
  return {
    itemsToClear,
    cleared: itemsToClear.filter((item) => cleared.includes(item)),
  };
}

/** Formats precheck findings for display. */
export function formatEnvPrecheckReport(
  report: EnvironmentPrecheckReport,
): string {
  const readKeys = new Set(
    (report.readings ?? []).map(
      (one) => `${one.key}|${(one.device ?? '').toLowerCase()}`,
    ),
  );
  const byCallsCondition = report.findings.filter(
    (finding) =>
      finding.severity === 'ok' &&
      !isUnknown(finding) &&
      readKeys.has(`${finding.key}|${(finding.device ?? '').toLowerCase()}`),
  );
  const lines = [
    `Environment precheck (${report.bed_id}): ${report.ready ? 'ready' : 'blocked'}${
      byCallsCondition.length
        ? ` (${byCallsCondition.length} item(s) evaluated against call-supplied conditions; status unconfirmed, listed below)`
        : ''
    }`,
  ];
  for (const finding of report.findings) {
    if (finding.severity === 'ok' && !isUnknown(finding)) {
      continue;
    }
    const target = finding.device ? ` | ${finding.device}` : '';
    const label = isUnknown(finding) ? 'not_read' : finding.severity;
    lines.push(
      `- [${label}${target}] ${finding.name}: ${finding.evidence}. Next: ${finding.next_action}`,
    );
  }
  if (report.residual_cleanup.detected) {
    const all = [
      ...report.residual_cleanup.known_ledger_items,
      ...report.residual_cleanup.foreign_items_to_clear,
    ];
    lines.push(`Pending cleanup list (${all.length} item(s)):`);
    for (const item of all) lines.push(`  - ${item}`);
  }
  if (byCallsCondition.length) {
    lines.push(
      'Items read through a console whose condition was supplied by the call (unconfirmed):',
    );
    for (const finding of byCallsCondition) {
      lines.push(
        `  · ${finding.name}${finding.device ? ` | ${finding.device}` : ''}: ${finding.evidence}`,
      );
    }
  }
  return lines.join('\n');
}
