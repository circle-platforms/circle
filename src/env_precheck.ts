import { redactSecrets } from './secrets.js';
import type { TerminalProfile } from './terminal/profiles.js';

export const ENV_PRECHECK_SCHEMA = 'env-precheck-contract@1' as const;
export const PRECHECK_CHECKLIST_VERSION = 'infotest-1127-v1' as const;

export const PRECHECK_SEVERITIES = [
  '正常',
  '提示',
  '警告',
  '严重问题',
] as const;
export type PrecheckSeverity = (typeof PRECHECK_SEVERITIES)[number];

export const PRECHECK_REMEDIATION_KINDS = [
  'auto_fix',
  'human_action',
  'notify_only',
] as const;
export type PrecheckRemediationKind =
  (typeof PRECHECK_REMEDIATION_KINDS)[number];

export const PRECHECK_LAYERS = [
  'pre_compile_19',
  'pre_dispatch_bed_6',
  'pre_dispatch_workbook_4',
] as const;
export type PrecheckLayer = (typeof PRECHECK_LAYERS)[number];

export const PRECHECK_OWNER_COMPONENTS = [
  'automation_platform',
  'knowledge_flow',
  'not_applicable',
] as const;
export type PrecheckOwnerComponent = (typeof PRECHECK_OWNER_COMPONENTS)[number];

/** What an item nobody read is called on screen, in place of a level: it is neither fine nor a failure, it is not known. */
export const UNKNOWN_LABEL = '未知' as const;

/** Single authoritative Chinese display title table (Rule #8: internal keys stay off screen). */
export const PRECHECK_ITEM_TITLES: Readonly<Record<string, string>> = {
  jumphost: '跳板机凭据与主机密钥',
  framework_mirror: '自动化框架源码镜像',
  framework_projection: '框架与运行器规则身份',
  excel_template: '自动化用例运行模板',
  excel_contract: '自动化用例函数契约',
  device_env: '设备管理地址与登录凭据',
  serial_reset_channel: '串口复位通道',
  web_terminal_env: '网页终端环境（改用本地终端，不适用）',
  result_channel: '上机结果回读通道',
  device_version: '设备软件版本核对',
  residual_config: '设备残留配置检查',
  workbook_case_preflight: '上机前逐用例配置与连通检查',
};

export interface AutoFixRegistration {
  action_id: string;
  target: string;
  summary_zh: string;
}

/** Registry binding every `auto_fix` item to a concrete executable remediation (Rule #5). */
export const AUTO_FIX_REGISTRY: Readonly<Record<string, AutoFixRegistration>> =
  {
    framework_mirror: {
      action_id: 'sync_framework_mirror',
      target: 'src/terminal/transfer.ts',
      summary_zh: '经 scp 或构建目录重新同步自动化运行器镜像',
    },
    framework_projection: {
      action_id: 'refresh_rules_projection',
      target: 'src/onboarding_checkpoint.ts',
      summary_zh: '按网关 rules_identity 重新生成派生执行规则投影',
    },
    excel_template: {
      action_id: 'redeploy_excel_template',
      target: 'automation-platform',
      summary_zh: '按当前规则身份重新签发并部署 Excel 运行模板',
    },
    excel_contract: {
      action_id: 'regenerate_excel_contract',
      target: 'automation-platform',
      summary_zh: '按运行器源码重新生成 Excel 函数契约',
    },
  };

export interface EnvPrecheckFinding {
  key: string;
  title_zh: string;
  owner_component: PrecheckOwnerComponent;
  device?: string;
  severity: PrecheckSeverity;
  remediation_kind: PrecheckRemediationKind;
  auto_fix_action?: string;
  unknown_from_checker_error?: boolean;
  /**
   * Nobody read this item: the call only said how it stands, or nothing was given to read. It is never listed as fine, and a
   * check that has one is not ready.
   */
  not_read?: boolean;
  /**
   * What Circle read through a console to judge this item: where, the line it typed and what was printed. The line and the
   * condition the printout was judged by come from the call, so the verdict rests on a model-given condition on a real reading;
   * it is never shown as confirmed (已确认).
   */
  readings?: PrecheckReading[];
  evidence: string;
  next_action: string;
}

/** One line Circle typed to a console of this conversation, and what the console printed for it. */
export interface PrecheckReading {
  /** The console it was read through: its id, its name and where it sits. */
  console: string;
  /** The line typed, as the call gave it. */
  line: string;
  /** What was printed, as far as it is told here (at most the first lines, each cut); `printed_lines` is how many there were. */
  printed: string[];
  printed_lines: number;
  /** The text the printout had to contain, as the call gave it. None where the call gave none. */
  expect?: string;
  /** Whether the printout met the condition the call set. */
  met: boolean;
  /** The condition is the call's, not Circle's: a verdict on it is not confirmed. */
  status: '未确认';
}

export interface ResidualCleanupState {
  detected: boolean;
  known_ledger_items: string[];
  foreign_items_to_clear: string[];
  user_confirmed: boolean;
}

export interface PerCaseSkipEntry {
  autoid: string;
  reason: 'config_already_present' | 'no_verify_command';
  detail: string;
}

export interface EnvironmentPrecheckReport {
  schema: typeof ENV_PRECHECK_SCHEMA;
  bed_id: string;
  layer: PrecheckLayer;
  checklist_version: typeof PRECHECK_CHECKLIST_VERSION;
  ready: boolean;
  auto_remediation_attempted: boolean;
  findings: EnvPrecheckFinding[];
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
  key:
    | 'framework_mirror'
    | 'framework_projection'
    | 'excel_template'
    | 'excel_contract';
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
  key: Exclude<UnreadItemKey, 'serial_reset_channel'>;
  /** The device a leftovers reading is of. */
  device?: string;
  outcome: 'met' | 'not_met' | 'unread';
  /** For `unread`: what stopped it, in words that end with what to do. */
  why?: string;
  readings: readonly PrecheckReading[];
  /** For `not_met` leftovers: the lines the device printed, each one an item that is left. */
  leftovers?: readonly string[];
}

/** The items a call can ask about that Circle's own check does not read, or reads only where a device was read. */
export type UnreadItemKey =
  | AutoFixCandidateInput['key']
  | 'result_channel'
  | 'serial_reset_channel'
  | 'residual_config';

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
  jumpHost?: JumpHostCheckConfig;
  devices?: readonly DeviceCheckConfig[];
  profiles?: readonly TerminalProfile[];
  /** A reading of the serial reset channel by the caller. A call's claim that it is configured goes in `unread`, not here. */
  serialResetConfigured?: boolean;
  /** A probe of the result channel the caller runs. A call's claim about the channel goes in `unread`, not here. */
  checkResultChannel?: () => Promise<ResultChannelProbe>;
  /** Checks the caller runs. A call's claim that an item is in order goes in `unread`, not here. */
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

/**
 * The items of the check each layer lists, whether or not the call asked about them: an item on it that nobody read is not
 * known, never fine. `serial_reset_channel` is not among them: Circle has none, and that it is not configured is a fact it
 * knows, which InfoTest rates a warning that does not stop a compile.
 */
const LAYER_ITEMS: Record<PrecheckLayer, readonly UnreadItemKey[]> = {
  pre_compile_19: [
    'framework_mirror',
    'framework_projection',
    'excel_template',
    'excel_contract',
    'result_channel',
    'residual_config',
  ],
  pre_dispatch_bed_6: ['residual_config'],
  pre_dispatch_workbook_4: [],
};

function titleFor(key: string): string {
  return PRECHECK_ITEM_TITLES[key] ?? '未知环境检查项';
}

function safeEvidence(text: string, secrets: Record<string, string>): string {
  return redactSecrets(text, secrets)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000);
}

/**
 * How a call reads an item on the jump host: the step that brings it. Circle reads it only through a console of this
 * conversation, with a line its own rules class as read-only, and the line and the text the printout must contain are the
 * call's; the Hub's side of the check (`bed/precheck`) is the other way to get it read.
 */
const readOnJumpHost = (item: string, hint: string): string =>
  `经跳板机的终端读它：先用 terminal_connect 连上跳板机，再把 { item: "${item}", terminal_session: <跳板机终端的编号>, command: <一条只读的查看命令，${hint}>, expect: <读出的内容里应当有的文字，可不写> } 写进 reads，重跑环境预检查；也可以由 Hub 一侧自动化环境管理组件的预检查（bed/precheck）来查，查过以后再开始编译`;

/**
 * What each unread item is, and what to do about it. Circle reads these only through a console of this conversation that the
 * call names (`reads`); a call that says how they stand is not a reading of them.
 */
const UNREAD_COPY: Record<
  Exclude<UnreadItemKey, 'residual_config'>,
  { what: string; next: string }
> = {
  framework_mirror: {
    what: '跳板机上自动化运行器的源码镜像',
    next: readOnJumpHost('framework_mirror', '例如 ls 加运行器源码所在的目录'),
  },
  framework_projection: {
    what: '运行器规则的身份（派生的执行规则和运行器是不是同一个版本）',
    next: readOnJumpHost(
      'framework_projection',
      '例如 cat 记着规则身份的文件，expect 写 Hub 一侧登记的那个摘要',
    ),
  },
  excel_template: {
    what: '自动化用例的运行模板',
    next: readOnJumpHost(
      'excel_template',
      '例如 ls 加运行模板所在的文件，expect 写模板的名字或摘要',
    ),
  },
  excel_contract: {
    what: '自动化用例的函数契约',
    next: readOnJumpHost(
      'excel_contract',
      '例如 cat 函数契约文件，expect 写运行器源码的摘要',
    ),
  },
  result_channel: {
    what: '上机结果的回读通道',
    next: readOnJumpHost(
      'result_channel',
      '例如 cat 网关记着作业状态的文件，读到内容才算通',
    ),
  },
  serial_reset_channel: {
    what: '串口复位通道',
    next: 'Circle 里没有串口复位通道可读：调用里不要写这一项，不写就按「未配置」列为警告，不拦编译',
  },
};

/** How a leftovers reading of one device is asked for: the view line is the call's, and an empty printout of it means nothing is left. */
const readOnDevice = (device?: string): string =>
  `先用 terminal_connect 连上${device ? `设备 ${device}` : '各台设备'}，再把 { item: "residual_config", device: ${device ? `"${device}"` : '<设备名>'}, terminal_session: <它的终端编号>, command: <一条查看命令，以 show 或 display 开头，打出来的内容就是留下的配置，什么都不打就是没有> } 写进 reads，重跑环境预检查`;

/** The finding for an item the check was asked about and nobody read: not known, never fine, and it keeps the check from being ready. */
function unreadFinding(
  entry: UnreadItemInput,
  secrets: Record<string, string>,
): EnvPrecheckFinding {
  const said = entry.said ? safeEvidence(entry.said, secrets) : '';
  const called = said
    ? `；调用里写的是「${said}」，那只是调用的说法，不算检查`
    : '';
  if (entry.key === 'residual_config') {
    const where = entry.device
      ? `设备 ${safeEvidence(entry.device, secrets)} 上`
      : '设备上';
    return {
      key: 'residual_config',
      title_zh: titleFor('residual_config'),
      owner_component: 'automation_platform',
      ...(entry.device ? { device: safeEvidence(entry.device, secrets) } : {}),
      severity: '严重问题',
      remediation_kind: 'human_action',
      not_read: true,
      evidence: entry.device
        ? `没有人读过${where}有没有以前留下的配置：这次调用没有经它的终端读过它，没有对应的查看命令可核对，不当成干净${called}`
        : `没有人读过${where}有没有以前留下的配置：这次调用没有读任何设备，环境里也没有登记设备${called}`,
      next_action: entry.device
        ? readOnDevice(safeEvidence(entry.device, secrets))
        : `环境里还没有登记设备的，先登记；${readOnDevice()}`,
    };
  }
  const copy = UNREAD_COPY[entry.key];
  const serial = entry.key === 'serial_reset_channel';
  return {
    key: entry.key,
    title_zh: titleFor(entry.key),
    owner_component: 'automation_platform',
    ...(entry.key === 'result_channel' ? { device: 'jump-host' } : {}),
    severity: serial ? '警告' : '严重问题',
    remediation_kind: serial ? 'notify_only' : 'human_action',
    not_read: true,
    evidence: serial
      ? `没有人读过${copy.what}：Circle 里没有它可读${called}`
      : `没有人读过${copy.what}：这次调用没有经终端读它${called}`,
    next_action: copy.next,
  };
}

/** The first lines a console printed, as far as the answer tells them. */
const TOLD_LINES = 5;

/** What a reading Circle made is, in words: where it read, the line it typed, what was printed, and the condition it was judged by. */
function describeReading(reading: PrecheckReading, leftovers: boolean): string {
  const told = reading.printed.slice(0, TOLD_LINES).join('｜');
  const printed = reading.printed_lines
    ? `打出 ${reading.printed_lines} 行：${told}${reading.printed_lines > TOLD_LINES ? '…' : ''}`
    : '没有打出任何内容';
  const condition = leftovers
    ? reading.printed_lines
      ? '打出来的每一行都算留下的配置'
      : '没有留下的配置'
    : reading.expect
      ? `调用里要求读出的内容含「${reading.expect}」：${reading.met ? '符合' : '不符合'}`
      : `调用里的条件是读到内容：${reading.met ? '读到了' : '什么都没有读到'}`;
  return `读了终端 ${reading.console} 上的「${reading.line}」，${printed}；${condition}`;
}

/** A reading with its words cleaned of secrets, as the answer carries it. */
function cleanReading(
  reading: PrecheckReading,
  secrets: Record<string, string>,
): PrecheckReading {
  return {
    console: safeEvidence(reading.console, secrets),
    line: safeEvidence(reading.line, secrets),
    printed: reading.printed.map((line) => safeEvidence(line, secrets)),
    printed_lines: reading.printed_lines,
    ...(reading.expect
      ? { expect: safeEvidence(reading.expect, secrets) }
      : {}),
    met: reading.met,
    status: '未确认',
  };
}

/**
 * The finding for an item Circle read through a console: fine where the printout met the condition the call set, a problem
 * where it did not, and not known where the line was not typed or the read was not whole. The line and the condition are the
 * call's, so the answer says so and never calls the item confirmed (已确认).
 */
function readingFinding(
  input: ItemReadingInput,
  secrets: Record<string, string>,
  residualUserConfirmed = false,
): EnvPrecheckFinding {
  const device = input.device ? safeEvidence(input.device, secrets) : undefined;
  const readings = input.readings.map((one) => cleanReading(one, secrets));
  const leftovers = input.key === 'residual_config';
  if (input.outcome === 'unread') {
    const base = unreadFinding(
      { key: input.key, ...(device ? { device } : {}) },
      secrets,
    );
    const tried = leftovers
      ? `设备 ${device ?? ''} 上有没有以前留下的配置`
      : (UNREAD_COPY[input.key as Exclude<UnreadItemKey, 'residual_config'>]
          ?.what ?? '这一项');
    return {
      ...base,
      ...(readings.length ? { readings } : {}),
      evidence: safeEvidence(
        `试着读过${tried}，没有读成：${input.why ?? '原因没有说明'}${
          leftovers ? '；没有对应的查看命令可核对，不当成干净' : ''
        }`,
        secrets,
      ),
    };
  }
  const met = input.outcome === 'met';
  const evidence = safeEvidence(
    readings.map((one) => describeReading(one, leftovers)).join('；') +
      '。这个判定条件是调用里给的，状态未确认',
    secrets,
  );
  if (leftovers)
    return {
      key: 'residual_config',
      title_zh: titleFor('residual_config'),
      owner_component: 'automation_platform',
      ...(device ? { device } : {}),
      severity: met ? '正常' : residualUserConfirmed ? '提示' : '严重问题',
      remediation_kind: 'human_action',
      readings,
      evidence,
      next_action: met
        ? '无需处理'
        : residualUserConfirmed
          ? '已在确认后进入登记清理流程'
          : '先向使用者一次列出全部设备的待清理残留清单并取得明确同意后再执行清理',
    };
  if (Object.hasOwn(AUTO_FIX_REGISTRY, input.key)) {
    const reg = AUTO_FIX_REGISTRY[input.key]!;
    return {
      key: input.key,
      title_zh: titleFor(input.key),
      owner_component: 'automation_platform',
      severity: met ? '正常' : '严重问题',
      remediation_kind: 'auto_fix',
      auto_fix_action: reg.action_id,
      readings,
      evidence,
      next_action: met
        ? '无需处理'
        : `执行入口自动修复 ${reg.action_id}：${reg.summary_zh}`,
    };
  }
  return {
    key: input.key,
    title_zh: titleFor(input.key),
    owner_component: 'automation_platform',
    device: 'jump-host',
    severity: met ? '正常' : '严重问题',
    remediation_kind: 'human_action',
    readings,
    evidence,
    next_action: met
      ? '无需处理'
      : '检查跳板机到网关结果导出端口与网关运行状态后重跑预检查',
  };
}

/** Whether an item is one nobody read, or one whose probe crashed: either way what it is, is not known. */
function isUnknown(finding: EnvPrecheckFinding): boolean {
  return (
    finding.not_read === true || finding.unknown_from_checker_error === true
  );
}

/** One residual item as the precheck lists it and as a cleanup's answer names it: the device, then the item. */
export function residualItemLine(
  device: string,
  item: string,
  secrets: Record<string, string> = {},
): string {
  return safeEvidence(`${device}: ${item}`, secrets);
}

/** Rule #5 guard: every `auto_fix` finding must resolve to a registered action in `AUTO_FIX_REGISTRY`. */
export function assertAutoFixBindings(
  findings: readonly EnvPrecheckFinding[],
): void {
  for (const finding of findings) {
    if (finding.remediation_kind !== 'auto_fix') continue;
    const registered = AUTO_FIX_REGISTRY[finding.key];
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
  fn: () => Promise<EnvPrecheckFinding>,
): Promise<EnvPrecheckFinding> {
  try {
    return await fn();
  } catch (error) {
    // Rules #7 & #9: never echo raw Error.message or stack; treat checker crash as unknown & blocking.
    const errorType =
      error instanceof Error && error.name ? error.name : 'CheckerError';
    return {
      key,
      title_zh: titleFor(key),
      owner_component: ownerComponent,
      ...(device ? { device } : {}),
      severity: '严重问题',
      remediation_kind: 'human_action',
      unknown_from_checker_error: true,
      evidence: `预检探针状态未知（checker_exception:${errorType}）`,
      next_action: `核查「${titleFor(key)}」探针可达性与输出格式后重跑环境预检查`,
    };
  }
}

/**
 * Runs Circle's read-only two-layer environment precheck following the 9 InfoTest
 * rules (`briefs/precheck-items-1127.md`) and `env-precheck-contract@1`.
 */
export async function runEnvPrecheck(
  input: RunEnvPrecheckInput,
): Promise<EnvironmentPrecheckReport> {
  const secrets = input.secrets ?? {};
  const layer = input.layer ?? 'pre_compile_19';
  const findings: EnvPrecheckFinding[] = [];
  const profileByName = new Map(
    (input.profiles ?? []).map((p) => [p.name.toLowerCase(), p]),
  );

  // #1 jumphost (local check, no network; serious + human_action)
  findings.push(
    await runCheckerSafely(
      'jumphost',
      'jump-host',
      'automation_platform',
      async () => {
        const jh = input.jumpHost;
        const missing: string[] = [];
        if (!jh?.host?.trim()) missing.push('跳板机地址');
        if (!jh?.user?.trim()) missing.push('登录用户名');
        if (!jh?.credentialRef?.trim() && !jh?.keyPath?.trim())
          missing.push('密钥库凭据名或私钥路径');
        const keyMissing = '主机密钥指纹确认';
        if (!jh?.hostKeyTrusted) missing.push(keyMissing);

        if (missing.length > 0) {
          // What the call says about the key is no reading: only Circle's own record of keys the person trusted counts
          const claimed =
            jh?.hostKeyClaimed && !jh.hostKeyTrusted
              ? '；调用里写了「主机密钥已确认」，不算：只认 Circle 自己的信任记录里有没有这台跳板机的密钥，那是他连上去时亲自选了永久信任才会记下的'
              : '';
          return {
            key: 'jumphost',
            title_zh: titleFor('jumphost'),
            owner_component: 'automation_platform',
            device: 'jump-host',
            severity: '严重问题',
            remediation_kind: 'human_action',
            evidence: `跳板机本地检查缺少：${missing.join('、')}${claimed}`,
            next_action:
              missing.length === 1 && missing[0] === keyMissing
                ? '用 terminal_connect 连一次这台跳板机，让他在主机密钥的卡片上选永久信任（trust for good）：只有本网络内的设备记得住；选 connect once，或者在 auto 模式下连，都不会记下'
                : '在 Circle 使用 terminal_profile_save 与 /secrets 补齐跳板机地址、凭据名并完成主机指纹确认',
          };
        }
        return {
          key: 'jumphost',
          title_zh: titleFor('jumphost'),
          owner_component: 'automation_platform',
          device: 'jump-host',
          severity: '正常',
          remediation_kind: 'human_action',
          evidence: safeEvidence(
            `跳板机 ${jh!.host} 登录配置齐全且主机密钥已确认`,
            secrets,
          ),
          next_action: '无需处理',
        };
      },
    ),
  );

  // Optional auto-fix items (#2..#5) guarded by AUTO_FIX_REGISTRY
  for (const spec of input.autoFixChecks ?? []) {
    const declaredKey =
      typeof spec === 'function' ? 'framework_mirror' : spec.key;
    const checkFn = typeof spec === 'function' ? spec : spec.check;
    const candidate = await runCheckerSafely(
      declaredKey,
      undefined,
      'automation_platform',
      async () => {
        const raw = await checkFn();
        const key = raw.key ?? declaredKey;
        const reg = AUTO_FIX_REGISTRY[key];
        if (!reg) {
          throw new Error('UNREGISTERED_AUTO_FIX');
        }
        return {
          key,
          title_zh: titleFor(key),
          owner_component: 'automation_platform',
          severity: raw.ok ? '正常' : '严重问题',
          remediation_kind: 'auto_fix',
          auto_fix_action: reg.action_id,
          evidence: safeEvidence(raw.evidence, secrets),
          next_action: raw.ok
            ? '无需处理'
            : `执行入口自动修复 ${reg.action_id}：${reg.summary_zh}`,
        };
      },
    );
    findings.push(candidate);
  }
  // The items no check of the caller covered: read through a console, or not known. An item of this layer that nobody read is
  // never fine, whether or not the call asked about it, and the check is not ready with it.
  const listed = new Set<UnreadItemKey>(LAYER_ITEMS[layer]);
  const unreadEntry = (key: UnreadItemKey): UnreadItemInput | undefined =>
    (input.unread ?? []).find(
      (entry) => entry.key === key && entry.device === undefined,
    );
  for (const key of Object.keys(
    AUTO_FIX_REGISTRY,
  ) as AutoFixCandidateInput['key'][]) {
    if (findings.some((f) => f.key === key)) continue;
    const reading = (input.readings ?? []).find((one) => one.key === key);
    if (reading) findings.push(readingFinding(reading, secrets));
    else if (listed.has(key) || unreadEntry(key))
      findings.push(unreadFinding(unreadEntry(key) ?? { key }, secrets));
  }

  // #16 device_env (evaluate all devices non-fail-fast; warning + notify_only)
  const devices = input.devices ?? [];
  if (devices.length === 0) {
    findings.push({
      key: 'device_env',
      title_zh: titleFor('device_env'),
      owner_component: 'automation_platform',
      severity: '警告',
      remediation_kind: 'notify_only',
      evidence: '环境清单内尚未登记任何目标设备',
      next_action:
        '补充目标设备管理地址与 terminal_profile_save 登录条目后再编译',
    });
  } else {
    for (const dev of devices) {
      findings.push(
        await runCheckerSafely(
          'device_env',
          dev.name,
          'automation_platform',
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
            if (!hasIp) gaps.push('管理地址');
            if (!hasCred) gaps.push('登录凭据引用');
            if (gaps.length > 0) {
              return {
                key: 'device_env',
                title_zh: titleFor('device_env'),
                owner_component: 'automation_platform',
                device: dev.name,
                severity: '警告',
                remediation_kind: 'notify_only',
                evidence: `设备 ${dev.name} 缺少 ${gaps.join('与')}，编写阶段可能查不到设备命令帮助`,
                next_action: `使用 terminal_profile_save 与 /secrets 为设备 ${dev.name} 补充管理地址和凭据名`,
              };
            }
            return {
              key: 'device_env',
              title_zh: titleFor('device_env'),
              owner_component: 'automation_platform',
              device: dev.name,
              severity: '正常',
              remediation_kind: 'notify_only',
              evidence: safeEvidence(
                `设备 ${dev.name} 地址与登录凭据引用齐全`,
                secrets,
              ),
              next_action: '无需处理',
            };
          },
        ),
      );
    }
  }

  // #17 serial_reset_channel (warning + notify_only; non-blocking, surfaced for evaluation)
  const serialClaim = (input.unread ?? []).find(
    (entry) => entry.key === 'serial_reset_channel',
  );
  if (serialClaim && !input.serialResetConfigured)
    findings.push(unreadFinding(serialClaim, secrets));
  else
    findings.push({
      key: 'serial_reset_channel',
      title_zh: titleFor('serial_reset_channel'),
      owner_component: 'automation_platform',
      severity: input.serialResetConfigured ? '正常' : '警告',
      remediation_kind: 'notify_only',
      evidence: input.serialResetConfigured
        ? '已配置串口复位基线恢复通道'
        : '未配置串口复位恢复通道；正常编译与上机不受阻断，仅在设备基线损坏时无法自动串口复位',
      next_action: input.serialResetConfigured
        ? '无需处理'
        : '如后续需支持版本升级失败后的串口硬复位恢复，再在自动化平台扩展对应串口适配器',
    });

  // #18 web_terminal_env (explicitly N/A in Circle; uses local device terminal)
  findings.push({
    key: 'web_terminal_env',
    title_zh: titleFor('web_terminal_env'),
    owner_component: 'not_applicable',
    severity: '提示',
    remediation_kind: 'notify_only',
    evidence:
      'Circle 使用内置本地设备终端（SSH/Telnet）接入设备，不采用独立网页终端界面，本项不适用',
    next_action: '无需配置',
  });

  // #19 result_channel (serious + human_action; read-only two-path check)
  if (input.checkResultChannel) {
    findings.push(
      await runCheckerSafely(
        'result_channel',
        'jump-host',
        'automation_platform',
        async () => {
          const probe = await input.checkResultChannel!();
          if (!probe.exportPathReachable && !probe.statusQueryReachable) {
            return {
              key: 'result_channel',
              title_zh: titleFor('result_channel'),
              owner_component: 'automation_platform',
              device: 'jump-host',
              severity: '严重问题',
              remediation_kind: 'human_action',
              evidence: '经跳板机的只读结果导出与网关状态查询双路探活均不可达',
              next_action:
                '检查跳板机到网关结果导出端口与网关运行状态后重跑预检查',
            };
          }
          return {
            key: 'result_channel',
            title_zh: titleFor('result_channel'),
            owner_component: 'automation_platform',
            device: 'jump-host',
            severity: '正常',
            remediation_kind: 'human_action',
            evidence: '结果回读通道只读探活通过',
            next_action: '无需处理',
          };
        },
      ),
    );
  } else {
    const reading = (input.readings ?? []).find(
      (one) => one.key === 'result_channel',
    );
    const claim = unreadEntry('result_channel');
    if (reading) findings.push(readingFinding(reading, secrets));
    else if (listed.has('result_channel') || claim)
      findings.push(unreadFinding(claim ?? { key: 'result_channel' }, secrets));
  }

  // Layer 2 residual scan (non-fail-fast across ALL devices, strictly read-only)
  const knownLedger: string[] = [];
  const foreignItems: string[] = [];
  // The devices a check the caller ran read, which are not listed as not known
  const readByCaller = new Set<string>();
  if (input.checkResiduals) {
    try {
      const observations = await input.checkResiduals();
      for (const obs of observations) {
        readByCaller.add(obs.device.toLowerCase());
        for (const item of obs.knownLedgerItems ?? []) {
          const safe = residualItemLine(obs.device, item, secrets);
          if (safe) knownLedger.push(safe);
        }
        for (const item of obs.foreignItems ?? []) {
          const safe = residualItemLine(obs.device, item, secrets);
          if (safe) foreignItems.push(safe);
        }
      }
      if (observations.length === 0) {
        // A check that was asked for and read no device found nothing out: that is not "nothing found"
        findings.push(unreadFinding({ key: 'residual_config' }, secrets));
      } else if (knownLedger.length > 0 || foreignItems.length > 0) {
        findings.push({
          key: 'residual_config',
          title_zh: titleFor('residual_config'),
          owner_component: 'automation_platform',
          severity: input.residualUserConfirmed ? '提示' : '严重问题',
          remediation_kind: 'human_action',
          evidence: `发现 ${knownLedger.length} 项台账登记遗留与 ${foreignItems.length} 项外来配置残留`,
          next_action: input.residualUserConfirmed
            ? '已在确认后进入登记清理流程'
            : '先向使用者一次列出全部设备的待清理残留清单并取得明确同意后再执行清理',
        });
      } else {
        findings.push({
          key: 'residual_config',
          title_zh: titleFor('residual_config'),
          owner_component: 'automation_platform',
          severity: '正常',
          remediation_kind: 'human_action',
          evidence: `按调用里给出的读数（${[
            ...new Set(observations.map((obs) => obs.device)),
          ]
            .map((device) => safeEvidence(device, secrets))
            .join('、')}），没有残留配置发现`,
          next_action: '无需处理',
        });
      }
    } catch (error) {
      const errorType =
        error instanceof Error && error.name ? error.name : 'CheckerError';
      findings.push({
        key: 'residual_config',
        title_zh: titleFor('residual_config'),
        owner_component: 'automation_platform',
        severity: '严重问题',
        remediation_kind: 'human_action',
        unknown_from_checker_error: true,
        evidence: `残留探测状态未知（checker_exception:${errorType}）`,
        next_action: '修复全部设备的只读查询连通性后重跑残留检查',
      });
    }
  }
  // The devices that were asked about and not read
  for (const entry of input.unread ?? []) {
    if (entry.key !== 'residual_config') continue;
    if (
      findings.some(
        (f) =>
          f.key === 'residual_config' &&
          f.not_read &&
          f.device === entry.device,
      )
    )
      continue;
    findings.push(unreadFinding(entry, secrets));
  }

  // What the call says the devices hold: the items it names are listed to be cleared as they were told, and saying so has
  // read no device
  let claimedItems = 0;
  for (const obs of input.claimedResiduals ?? []) {
    for (const [items, into] of [
      [obs.knownLedgerItems ?? [], knownLedger],
      [obs.foreignItems ?? [], foreignItems],
    ] as const) {
      for (const item of items) {
        const line = residualItemLine(obs.device, item, secrets);
        if (!line || knownLedger.includes(line) || foreignItems.includes(line))
          continue;
        into.push(line);
        claimedItems++;
      }
    }
  }
  if (claimedItems > 0)
    findings.push({
      key: 'residual_config',
      title_zh: titleFor('residual_config'),
      owner_component: 'automation_platform',
      severity: input.residualUserConfirmed ? '提示' : '严重问题',
      remediation_kind: 'human_action',
      evidence: `调用里报了 ${claimedItems} 项设备上留下的配置：那只是调用的说法，Circle 没有经终端读过`,
      next_action: input.residualUserConfirmed
        ? '已在确认后进入登记清理流程'
        : '先向使用者一次列出全部设备的待清理残留清单并取得明确同意后再执行清理',
    });
  // Each device of this check: the one Circle read through its console has the finding its reading gives, and one that
  // nobody read is not known, never clean
  const named = new Map<string, string>();
  const nameDevice = (device: string | undefined): void => {
    if (device && !named.has(device.toLowerCase()))
      named.set(device.toLowerCase(), device);
  };
  for (const dev of devices) nameDevice(dev.name);
  for (const one of input.readings ?? [])
    if (one.key === 'residual_config') nameDevice(one.device);
  for (const obs of input.claimedResiduals ?? []) nameDevice(obs.device);
  for (const [lower, device] of named) {
    const reading = (input.readings ?? []).find(
      (one) =>
        one.key === 'residual_config' && one.device?.toLowerCase() === lower,
    );
    if (reading) {
      findings.push(
        readingFinding(reading, secrets, Boolean(input.residualUserConfirmed)),
      );
      if (reading.outcome === 'not_met')
        for (const left of reading.leftovers ?? []) {
          const line = residualItemLine(device, left, secrets);
          if (line && !foreignItems.includes(line)) foreignItems.push(line);
        }
    } else if (
      listed.has('residual_config') &&
      !readByCaller.has(lower) &&
      !findings.some(
        (f) =>
          f.key === 'residual_config' &&
          f.not_read &&
          f.device?.toLowerCase() === lower,
      )
    )
      findings.push(unreadFinding({ key: 'residual_config', device }, secrets));
  }
  if (
    !named.size &&
    listed.has('residual_config') &&
    !findings.some((f) => f.key === 'residual_config')
  )
    findings.push(unreadFinding({ key: 'residual_config' }, secrets));

  assertAutoFixBindings(findings);

  const residualDetected = knownLedger.length > 0 || foreignItems.length > 0;
  const residualConfirmed = Boolean(input.residualUserConfirmed);
  const hasBlockingFinding = findings.some(
    (f) => f.severity === '严重问题' || isUnknown(f),
  );
  const ready = !hasBlockingFinding && (!residualDetected || residualConfirmed);

  return {
    schema: ENV_PRECHECK_SCHEMA,
    bed_id: safeEvidence(input.bed_id, secrets) || 'unnamed-bed',
    layer,
    checklist_version: PRECHECK_CHECKLIST_VERSION,
    ready,
    auto_remediation_attempted: false,
    findings,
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
 * `clearFn` says which of the listed items it cleared, and only those are
 * reported as cleared: a clearing that sent nothing, or whose effect nobody read
 * back, reports nothing, and the rest stays unknown rather than done.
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
      'ENV_PRECHECK_CLEANUP_UNCONFIRMED: 清理设备残留配置前必须先完整披露清单并取得使用者确认',
    );
  }
  const cleared = await clearFn(itemsToClear);
  return {
    itemsToClear,
    cleared: itemsToClear.filter((item) => cleared.includes(item)),
  };
}

/** Formats precheck findings using only the single Chinese display table (`Rule #8`). */
export function formatEnvPrecheckReport(
  report: EnvironmentPrecheckReport,
): string {
  // What Circle read through a console and found fine by a condition the call gave: told in a list of its own, as not confirmed
  const byCallsCondition = report.findings.filter(
    (finding) =>
      finding.severity === '正常' && !isUnknown(finding) && finding.readings,
  );
  const lines = [
    `环境预检查（${report.bed_id}）：${report.ready ? '可继续' : '尚有阻断项'}${
      byCallsCondition.length
        ? `（其中 ${byCallsCondition.length} 项的判定条件是调用里给的，状态未确认，见下）`
        : ''
    }`,
  ];
  for (const finding of report.findings) {
    if (finding.severity === '正常' && !isUnknown(finding)) {
      continue;
    }
    const target = finding.device ? ` | ${finding.device}` : '';
    // An item nobody read is shown as not known, not as a failure and never as fine
    const label = finding.not_read ? UNKNOWN_LABEL : finding.severity;
    lines.push(
      `- [${label}${target}] ${finding.title_zh}：${finding.evidence}。下一步：${finding.next_action}`,
    );
  }
  if (report.residual_cleanup.detected) {
    const all = [
      ...report.residual_cleanup.known_ledger_items,
      ...report.residual_cleanup.foreign_items_to_clear,
    ];
    lines.push(`待确认清理清单（共 ${all.length} 项）：`);
    for (const item of all) lines.push(`  - ${item}`);
  }
  if (byCallsCondition.length) {
    lines.push('读到了、但判定条件是调用里给的（状态未确认）的项目：');
    for (const finding of byCallsCondition)
      lines.push(
        `  · ${finding.title_zh}${finding.device ? ` | ${finding.device}` : ''}：${finding.evidence}`,
      );
  }
  return lines.join('\n');
}
