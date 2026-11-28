// What the bot host asks a member to approve, said in the member's own language on the messaging platform. The host writes each
// question in English, with fixed words around what is not its own: the tool's name, the command or the call as the model wrote
// it, a secret's name, a device's address, a server's name. Only the fixed words change here; the rest stays exactly as it came.
// This reads the sentences of `src/remote_bot_approval.ts` (which writes them) and is kept in step with it: the adapter stays a
// package of its own that imports nothing of Circle's source, and its tests check each sentence the host writes against this.
// Words it does not know, those of an older host, are shown as they came.

interface Secrets {
  names: string[];
  more: number;
}

const NAME = '[A-Z][A-Z0-9_]*';
const NAMES = `${NAME}(?:, ${NAME})*`;
const MCP_ENTRY_TAIL =
  'not connected until you agree, and your yes is kept for exactly this definition';
const SECRETS_TAIL = new RegExp(
  `; puts your saved (?:secret|secrets) (${NAMES})(?: and (\\d+) more)? in, and asks every time$`,
);
const SECRET_HOST = new RegExp(
  `^use the saved (?:password|passwords) (${NAMES}) on (\\S+); your yes is kept for (?:this password|each of them) on this host$`,
);
const HOST_KEY = /^trust the (?:(\S*) )?host key (\S+) of (\S+)$/;
const MCP_ENTRY = new RegExp(
  `^connect the MCP server ("(?:[^"\\\\]|\\\\.)*") from \\.mcp\\.json: it would (run|reach|use) ([\\s\\S]*); ${MCP_ENTRY_TAIL}$`,
);

/** The secrets a card says a call puts in, said in Chinese; the names stay as they are. */
function secretsClause(secrets: Secrets): string {
  const list = secrets.names.join(', ');
  const shown = secrets.more > 0 ? `${list} 及另外 ${secrets.more} 个` : list;
  return `会带入已保存的密钥 ${shown}，每次都会询问`;
}

export function approvalSummaryInChinese(
  toolName: string,
  summary: string,
): string {
  if (toolName === 'mcp_connect') {
    const found = MCP_ENTRY.exec(summary);
    if (found) {
      try {
        const name: unknown = JSON.parse(found[1]!);
        if (typeof name === 'string') {
          const verb = { run: '运行', reach: '连接', use: '使用' }[
            found[2] as 'run' | 'reach' | 'use'
          ];
          return `连接 MCP 服务器 ${JSON.stringify(name)}（来自 .mcp.json）：将${verb} ${found[3]}；同意前不会连接；同意会保留，只对这一份完全相同的定义有效`;
        }
      } catch {
        /* Not the host's own words: shown as they came. */
      }
    }
    return summary;
  }
  if (toolName === 'terminal_send') {
    const found = SECRET_HOST.exec(summary);
    if (found) {
      const names = found[1]!;
      const many = names.includes(', ');
      return `在 ${found[2]} 上使用已保存的密码 ${names}；同意会保留，只对${many ? '其中每个密码' : '这个密码'}和这台设备有效`;
    }
  }
  if (toolName === 'terminal_connect') {
    const found = HOST_KEY.exec(summary);
    if (found)
      return found[1]
        ? `信任 ${found[3]} 的 ${found[1]} 主机密钥 ${found[2]}`
        : `信任 ${found[3]} 的主机密钥 ${found[2]}`;
  }
  const tail = SECRETS_TAIL.exec(summary);
  const secrets: Secrets | undefined = tail
    ? { names: tail[1]!.split(', '), more: Number(tail[2] ?? 0) }
    : undefined;
  const text = tail ? summary.slice(0, tail.index) : summary;
  const body =
    toolName === 'execute' && text.startsWith('run ')
      ? `运行命令 ${text.slice(4)}`
      : text;
  if (!secrets && body === text) return summary;
  return secrets ? `${body}；${secretsClause(secrets)}` : body;
}
