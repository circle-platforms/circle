import type { Message } from './types.js';
import { isRecord } from './settings.js';
import { createHash } from 'node:crypto';
import {
  graphMessages,
  validateSessionGraph,
  validateMessages,
  type SessionGraph,
} from './session_graph.js';
import type { CheckpointStore } from './checkpoint_store.js';
import { validateAttachments } from './media.js';
export interface SessionMeta {
  thread_id: string;
  title: string;
  workspace: string;
  model: string;
}
export function toJsonl(messages: Message[], meta: SessionMeta): string {
  const header = {
    format: 'circle-session',
    version: 2,
    id: meta.thread_id,
    title: meta.title,
    workspace: meta.workspace,
    model: meta.model,
    exported: new Date().toISOString(),
  };
  return (
    [
      header,
      ...messages.map((message) => ({
        type: 'message',
        data: exportedMessage(message),
      })),
    ]
      .map((value) => JSON.stringify(value))
      .join('\n') + '\n'
  );
}
/**
 * A message as it leaves this machine. The instruction files a conversation was given while it
 * worked are not part of it: they are the folder's and the person's own, a file that stays on
 * this machine among them. Nor is what a summary gave back: the files as they were on this
 * machine's disk at the time. What is left is an empty note where they were, which no request
 * carries; the conversation is given the files again where it is opened, when it works on them.
 */
function exportedMessage(message: Message): Message {
  if (
    message.role !== 'user' ||
    (message.internal !== 'instructions' && message.internal !== 'restored')
  )
    return message;
  const { instructions: _instructions, ...rest } = message;
  return { ...rest, content: '' };
}
export function toSessionBundle(store: CheckpointStore, id: string): string {
  const stored = store.exportGraph(id);
  const graph: SessionGraph = {
    ...stored,
    sessions: stored.sessions.map((node) => ({
      ...node,
      checkpoints: node.checkpoints.map((checkpoint) => ({
        ...checkpoint,
        message: checkpoint.message && exportedMessage(checkpoint.message),
      })),
    })),
  };
  const root = graph.sessions.find(
    (node) => node.session.id === graph.root,
  )!.session;
  const lines = [
    JSON.stringify({
      format: 'circle-session',
      version: 3,
      id: root.id,
      title: root.title,
      workspace: root.workspace,
      model: root.model,
      exported: new Date().toISOString(),
    }),
    JSON.stringify({ type: 'session_graph', data: graph }),
  ];
  const body = lines.join('\n') + '\n';
  return (
    body +
    JSON.stringify({
      type: 'seal',
      algorithm: 'sha256',
      digest: createHash('sha256').update(body).digest('hex'),
    }) +
    '\n'
  );
}
export function fromJsonl(text: string): {
  header: Record<string, unknown>;
  messages: Message[];
  graph?: SessionGraph;
} {
  let header: Record<string, unknown> = {};
  const messages: Message[] = [];
  const lines = text.split('\n');
  const first = lines.find((line) => line.trim());
  if (first) {
    let initial: unknown;
    try {
      initial = JSON.parse(first);
    } catch {
      throw new Error('line 1 is not JSON');
    }
    if (
      isRecord(initial) &&
      initial.format === 'circle-session' &&
      initial.version === 3
    ) {
      if (lines.length !== 4 || lines[3] !== '')
        throw new Error('invalid session bundle framing');
      const payload: unknown = JSON.parse(lines[1]!);
      const seal: unknown = JSON.parse(lines[2]!);
      const body = lines.slice(0, 2).join('\n') + '\n';
      if (
        !isRecord(seal) ||
        seal.type !== 'seal' ||
        seal.algorithm !== 'sha256' ||
        seal.digest !== createHash('sha256').update(body).digest('hex')
      )
        throw new Error('session bundle integrity check failed');
      if (!isRecord(payload) || payload.type !== 'session_graph')
        throw new Error('invalid session graph record');
      const graph = payload.data;
      validateSessionGraph(graph);
      if (graph.root !== initial.id)
        throw new Error('session bundle root does not match header');
      // Some messages came without their text (exportedMessage), so what a summary replaced is not
      // the file of the session that was exported, which can be in this data folder
      const own = (path: string): string =>
        `/conversation_history/${createHash('sha256').update(`${seal.digest}\0${path}`).digest('hex').slice(0, 24)}.jsonl`;
      for (const { contexts, compactions } of graph.sessions) {
        for (const { state } of contexts)
          if (state.summary?.historyPath)
            state.summary.historyPath = own(state.summary.historyPath);
        for (const { snapshot } of compactions?.operations ?? [])
          if (snapshot.historyPath)
            snapshot.historyPath = own(snapshot.historyPath);
      }
      const root = graph.sessions.find(
        (node) => node.session.id === graph.root,
      )!;
      return {
        header: initial,
        messages: graphMessages(root),
        graph,
      };
    }
  }
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new Error(`line ${index + 1} is not JSON`);
    }
    if (!isRecord(raw)) throw new Error(`line ${index + 1} is not an object`);
    if (raw.format === 'circle-session') {
      if (raw.version !== 2)
        throw new Error('unsupported session export version');
      header = raw;
      continue;
    }
    if (!isRecord(raw.data) || raw.type !== 'message')
      throw new Error(`line ${index + 1} is not a message`);
    const data = raw.data;
    if (
      !['user', 'assistant', 'tool', 'system'].includes(String(data.role)) ||
      typeof data.id !== 'string' ||
      typeof data.content !== 'string'
    )
      throw new Error(`line ${index + 1} has an invalid message`);
    messages.push(data as unknown as Message);
  }
  if (!messages.length) throw new Error('no messages in it');
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.tool_calls?.length && pending.size)
      throw new Error('new tool calls before pending results');
    const seen = new Set<string>();
    for (const call of message.tool_calls ?? []) {
      if (
        !call ||
        typeof call.id !== 'string' ||
        !call.id ||
        typeof call.name !== 'string' ||
        !isRecord(call.args) ||
        seen.has(call.id)
      )
        throw new Error('invalid or duplicate tool call');
      pending.add(call.id);
      seen.add(call.id);
    }
    if (message.role === 'tool') {
      if (!message.tool_call_id || !pending.delete(message.tool_call_id))
        throw new Error('tool result has no matching call');
    }
  }
  if (pending.size) throw new Error('export has pending tool calls');
  validateMessages(messages);
  return { header, messages };
}
export function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ]!,
  );
}
export function toMarkdown(messages: Message[], meta: SessionMeta): string {
  return (
    `# ${meta.title || meta.thread_id}\n\n` +
    messages
      .filter((message) => !message.internal)
      .map(
        (message) =>
          `## ${message.role === 'tool' ? message.name || 'tool' : message.role}\n\n${message.display ?? message.content}${message.thinking ? '\n\nThinking:\n' + message.thinking : ''}\n`,
      )
      .join('\n')
  );
}
export function toHtml(messages: Message[], meta: SessionMeta): string {
  const mediaHtml = (message: Message): string => {
    if (!message.attachments?.length) return '';
    validateAttachments(message.attachments);
    return message.attachments
      .map((item) => {
        const uri = `data:${item.mime_type};base64,${item.data}`;
        return item.kind === 'image'
          ? `<figure><img style="max-width:100%" src="${uri}" alt="${escapeHtml(item.filename)}"><figcaption>${escapeHtml(item.filename)}</figcaption></figure>`
          : `<p><a href="${uri}" download="${escapeHtml(item.filename)}">${escapeHtml(item.filename)}</a></p>`;
      })
      .join('');
  };
  const body = messages
    .filter((message) => !message.internal)
    .map((message) => {
      if (message.role === 'user')
        return `<div class="you">${escapeHtml(message.display ?? message.content)}</div>${mediaHtml(message)}`;
      if (message.role === 'tool')
        return `<details><summary>${message.status === 'error' ? '✖' : '●'} ${escapeHtml(message.name || 'tool')}</summary><pre>${escapeHtml(message.content)}</pre>${mediaHtml(message)}</details>`;
      return `${message.thinking ? `<details><summary>thinking</summary><pre>${escapeHtml(message.thinking)}</pre></details>` : ''}<div class="answer">${escapeHtml(message.content)}</div>`;
    })
    .join('\n');
  return `<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(meta.title || meta.thread_id)}</title><style>:root{color-scheme:light dark}body{font:15px/1.55 system-ui;max-width:52rem;margin:2rem auto;padding:0 1rem;background:Canvas;color:CanvasText}header{border-bottom:1px solid GrayText}.you,.answer,details{margin:1rem 0;white-space:pre-wrap}.you{border-left:3px solid LinkText;padding:.2rem .8rem}pre{overflow-x:auto;white-space:pre-wrap}summary{cursor:pointer;color:GrayText}</style></head><body><header><h1>${escapeHtml(meta.title || meta.thread_id)}</h1><p>${escapeHtml([meta.thread_id, meta.model, meta.workspace].join(' · '))}</p></header>${body}</body></html>\n`;
}
export function exportKind(path: string): 'html' | 'jsonl' | 'md' {
  const name = path.toLowerCase();
  return name === 'html' || /\.html?$/.test(name)
    ? 'html'
    : name === 'jsonl' || name.endsWith('.jsonl')
      ? 'jsonl'
      : 'md';
}
