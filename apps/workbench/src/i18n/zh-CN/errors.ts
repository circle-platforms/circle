/**
 * Chinese single-sentence summaries for structured desktop error numbers (`DesktopError`).
 * Keyed strictly by numeric code assigned at the throw site — never by English text matching.
 */
export const DESKTOP_ERROR_ZH: Record<number, string> = {
  1001: '运行时命令超时，请先确认实际执行状态',
  1002: '运行时已断开连接',
  1003: '运行时已停止',
  1004: '会话正在关闭，暂不能执行操作',
  1005: '未找到对应会话',
  2001: '文件在读取期间已变化，请重新选择或刷新',
  2002: '文件内容摘要不一致，请重试',
  2003: '无法读取目标文件或路径不在允许范围内',
  3001: '应用已重启，终端进程状态尚未确认',
  4001: '安装包摘要不一致，已取消更新',
  5001: '工作区服务未连接',
};

export const DESKTOP_LEVEL_ZH = {
  error: '错误',
  warn: '警告',
  info: '提示',
} as const;
