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
  evidence: string;
  next_action: string;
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
  hostKeyTrusted?: boolean;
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

export interface RunEnvPrecheckInput {
  bed_id: string;
  layer?: PrecheckLayer;
  jumpHost?: JumpHostCheckConfig;
  devices?: readonly DeviceCheckConfig[];
  profiles?: readonly TerminalProfile[];
  serialResetConfigured?: boolean;
  checkResultChannel?: () => Promise<ResultChannelProbe>;
  autoFixChecks?: readonly AutoFixCheckSpec[];
  checkResiduals?: () => Promise<readonly ResidualDeviceObservation[]>;
  residualUserConfirmed?: boolean;
  perCaseSkips?: readonly PerCaseSkipEntry[];
  secrets?: Record<string, string>;
}

function titleFor(key: string): string {
  return PRECHECK_ITEM_TITLES[key] ?? '未知环境检查项';
}

function safeEvidence(text: string, secrets: Record<string, string>): string {
  return redactSecrets(text, secrets)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000);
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
        if (!jh?.hostKeyTrusted) missing.push('主机密钥指纹确认');

        if (missing.length > 0) {
          return {
            key: 'jumphost',
            title_zh: titleFor('jumphost'),
            owner_component: 'automation_platform',
            device: 'jump-host',
            severity: '严重问题',
            remediation_kind: 'human_action',
            evidence: `跳板机本地检查缺少：${missing.join('、')}`,
            next_action:
              '在 Circle 使用 terminal_profile_save 与 /secrets 补齐跳板机地址、凭据名并完成主机指纹确认',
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
  }

  // Layer 2 residual scan (non-fail-fast across ALL devices, strictly read-only)
  const knownLedger: string[] = [];
  const foreignItems: string[] = [];
  if (input.checkResiduals) {
    try {
      const observations = await input.checkResiduals();
      for (const obs of observations) {
        for (const item of obs.knownLedgerItems ?? []) {
          const safe = residualItemLine(obs.device, item, secrets);
          if (safe) knownLedger.push(safe);
        }
        for (const item of obs.foreignItems ?? []) {
          const safe = residualItemLine(obs.device, item, secrets);
          if (safe) foreignItems.push(safe);
        }
      }
      if (knownLedger.length > 0 || foreignItems.length > 0) {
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
          evidence: '全部受检设备均无残留配置发现',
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

  assertAutoFixBindings(findings);

  const residualDetected = knownLedger.length > 0 || foreignItems.length > 0;
  const residualConfirmed = Boolean(input.residualUserConfirmed);
  const hasBlockingFinding = findings.some(
    (f) => f.severity === '严重问题' || f.unknown_from_checker_error === true,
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
  const lines = [
    `环境预检查（${report.bed_id}）：${report.ready ? '可继续' : '尚有阻断项'}`,
  ];
  for (const finding of report.findings) {
    if (finding.severity === '正常' && !finding.unknown_from_checker_error) {
      continue;
    }
    const target = finding.device ? ` | ${finding.device}` : '';
    lines.push(
      `- [${finding.severity}${target}] ${finding.title_zh}：${finding.evidence}。下一步：${finding.next_action}`,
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
  return lines.join('\n');
}
