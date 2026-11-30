import { parseTarget } from './profiles.js';
import { redactSecrets } from '../secrets.js';

const CONTROL_OR_SHELL_META = /[\x00-\x1f\x7f;$`&|<>(){}*?!]/;
const USER_NAME = /^[a-zA-Z0-9._-]+$/;

export const OFFLINE_SCP_GUIDE = [
  '当跳板机无法连接外网时，按以下步骤从成员本机传包并在跳板机安装：',
  '1. 在成员本机通过 execute（或本机终端）运行 scp，不在远端 SSH 会话内执行 scp。',
  '2. 认证仅使用密钥文件（-i key_path）或本机 SSH Agent，并固定 StrictHostKeyChecking=yes 与可信 known_hosts；严禁把明文密码、口令或 %SECRET% 值直接拼进命令行或使用 sshpass。',
  '3. 上传完成后，再经 terminal_connect / terminal_send 解压安装执行包并核对网关 rules_identity。',
  '4. 边界不变：终端与 scp 仅用于环境接入、传包与跳板机排障；正式测试用例上机执行仍必须通过 Hub 核对与派发。',
].join('\n');

export interface OfflineScpInput {
  localPath: string;
  remotePath: string;
  host: string;
  port?: number;
  user?: string;
  keyPath?: string;
  knownHostsFile?: string;
  recursive?: boolean;
}

export interface OfflineScpPlan {
  argv: string[];
  command: string;
  target: string;
  summary: string;
}

export interface OfflineScpSecurityOptions {
  secrets?: Record<string, string>;
  requireHostKeyPinning?: boolean;
}

function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9_./:@=+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function assertSafeValue(
  label: string,
  value: string,
  secrets: Record<string, string>,
): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`offline scp ${label} must not be empty`);
  if (CONTROL_OR_SHELL_META.test(trimmed))
    throw new Error(
      `offline scp ${label} contains disallowed control or shell characters`,
    );
  assertNoSecretLiteral(label, trimmed, secrets);
  return trimmed;
}

function assertNoSecretLiteral(
  label: string,
  text: string,
  secrets: Record<string, string>,
): void {
  if (redactSecrets(text, secrets) !== text)
    throw new Error(
      `offline scp ${label} must not contain plaintext secret values`,
    );
}

/**
 * Builds a validated, secret-free local `scp` command for transferring gateway or
 * framework packages from the member's machine to an offline jump host.
 */
export function buildOfflineScpPlan(
  input: OfflineScpInput,
  security: OfflineScpSecurityOptions = {},
): OfflineScpPlan {
  const secrets = security.secrets ?? {};
  const localPath = assertSafeValue('localPath', input.localPath, secrets);
  const remotePath = assertSafeValue('remotePath', input.remotePath, secrets);
  assertNoSecretLiteral('host', input.host, secrets);
  const parsed = parseTarget('ssh', input.host, input.port);
  if (!parsed)
    throw new Error('offline scp host must be a plain host or host:port');

  const user = input.user
    ? assertSafeValue('user', input.user, secrets)
    : undefined;
  if (user && !USER_NAME.test(user))
    throw new Error('offline scp user contains invalid characters');

  const keyPath = input.keyPath
    ? assertSafeValue('keyPath', input.keyPath, secrets)
    : undefined;
  const knownHostsFile = input.knownHostsFile
    ? assertSafeValue('knownHostsFile', input.knownHostsFile, secrets)
    : undefined;
  if (security.requireHostKeyPinning && !knownHostsFile)
    throw new Error(
      'offline scp requires a pinned knownHostsFile before transfer',
    );

  const argv: string[] = [
    'scp',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
  ];
  if (knownHostsFile) argv.push('-o', `UserKnownHostsFile=${knownHostsFile}`);
  if (parsed.port !== 22 || input.port !== undefined)
    argv.push('-P', String(parsed.port));
  if (keyPath) argv.push('-i', keyPath);
  if (input.recursive) argv.push('-r');

  const destination = `${user ? `${user}@` : ''}${parsed.host}:${remotePath}`;
  argv.push('--', localPath, destination);

  const command = argv.map(shellQuote).join(' ');
  assertNoSecretLiteral('command', command, secrets);

  return {
    argv,
    command,
    target: parsed.target,
    summary: `scp -> ${parsed.target}:${remotePath} (BatchMode=yes, StrictHostKeyChecking=yes)`,
  };
}

export interface OfflineScpValidation {
  ok: boolean;
  reason?: string;
}

/**
 * Verifies that a proposed `scp` command uses non-interactive host-key-checked
 * transfer without shell chaining, `sshpass`, or exposed secret literals.
 */
export function validateOfflineScpCommand(
  command: string,
  secrets: Record<string, string> = {},
): OfflineScpValidation {
  const trimmed = command.trim();
  if (!trimmed) return { ok: false, reason: 'command is empty' };
  if (CONTROL_OR_SHELL_META.test(trimmed))
    return { ok: false, reason: 'command contains disallowed shell operators' };
  if (redactSecrets(trimmed, secrets) !== trimmed)
    return { ok: false, reason: 'command contains a plaintext secret value' };
  if (/\bsshpass\b/i.test(trimmed))
    return {
      ok: false,
      reason: 'sshpass and inline passwords are not permitted',
    };
  if (!/^scp(?:\s|$)/.test(trimmed))
    return { ok: false, reason: 'command must invoke scp directly' };
  if (/StrictHostKeyChecking\s*=\s*(?:no|off)/i.test(trimmed))
    return { ok: false, reason: 'StrictHostKeyChecking=no is not permitted' };
  if (/UserKnownHostsFile\s*=\s*\/dev\/null/i.test(trimmed))
    return {
      ok: false,
      reason: 'UserKnownHostsFile=/dev/null is not permitted',
    };
  if (/(?:^|\s)[^\s:@]+:[^\s@]+@/.test(trimmed))
    return { ok: false, reason: 'inline user:password@host is not permitted' };
  return { ok: true };
}
