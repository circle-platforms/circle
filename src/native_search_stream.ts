type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : {};
const text = (value: unknown): string =>
  typeof value === 'string' ? value : '';
const MAX_EVENT_BYTES = 2 * 1024 * 1024;

/** Puts the events of an answer together to the body that comes when it is not streamed. */
export interface StreamedAnswer {
  add(event: Json): void;
  body(): Json;
}

/** The first of the queries that a call names: what the row of the search shows while it runs. */
function queryOf(input: Json): string {
  return text(Array.isArray(input.queries) ? input.queries[0] : input.query);
}
const brokeOff = () => new Error('the answer broke off');

export function streamedResponse(
  searching: (query: string) => void,
): StreamedAnswer {
  const output: Json[] = [];
  let last: Json | undefined;
  let shown = '';
  return {
    add(event) {
      switch (event.type) {
        // Some name the query as the search starts, others once it is done
        case 'response.output_item.added':
        case 'response.output_item.done': {
          const item = record(event.item);
          if (event.type === 'response.output_item.done') output.push(item);
          const query = queryOf(record(item.action));
          if (item.type === 'web_search_call' && query && query !== shown)
            searching((shown = query));
          break;
        }
        case 'response.completed':
        case 'response.incomplete':
        case 'response.failed':
          last = record(event.response);
          break;
        case 'error':
          last = { error: event.error ?? event };
      }
    },
    body() {
      if (!last) throw brokeOff();
      const whole = Array.isArray(last.output) && last.output.length > 0;
      return whole ? last : { ...last, output };
    },
  };
}

export function streamedMessage(
  searching: (query: string) => void,
): StreamedAnswer {
  const content: Json[] = [];
  const inputs = new Map<number, string>();
  let message: Json = {};
  let ended = false;
  return {
    add(event) {
      const index = Number(event.index);
      switch (event.type) {
        case 'message_start':
          message = { ...record(event.message) };
          break;
        case 'content_block_start':
          content[index] = { ...record(event.content_block) };
          break;
        case 'content_block_delta': {
          const block = (content[index] ??= {});
          const delta = record(event.delta);
          if (delta.type === 'text_delta')
            block.text = text(block.text) + text(delta.text);
          if (delta.type === 'input_json_delta')
            inputs.set(
              index,
              (inputs.get(index) ?? '') + text(delta.partial_json),
            );
          if (delta.type === 'citations_delta')
            block.citations = [
              ...(Array.isArray(block.citations) ? block.citations : []),
              delta.citation,
            ];
          break;
        }
        case 'content_block_stop': {
          const block = content[index];
          if (block?.type !== 'server_tool_use') break;
          try {
            const input = JSON.parse(inputs.get(index) ?? '');
            const query = queryOf(record(input));
            if (query) searching(query);
          } catch {
            /* Only the row of the search goes without these words. */
          }
          break;
        }
        case 'message_delta':
          message.usage = { ...record(message.usage), ...record(event.usage) };
          break;
        case 'message_stop':
          ended = true;
          break;
        case 'error':
          message.error = event.error ?? event;
          ended = true;
      }
    },
    body() {
      if (!ended) throw brokeOff();
      return { ...message, content: content.filter(Boolean) };
    },
  };
}

/**
 * The events of a `text/event-stream`, each a JSON object with its type. They end at one that is
 * no JSON: the answer broke off in it, or a refusal has none.
 */
export async function* serverEvents(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<Json> {
  const decoder = new TextDecoder();
  let rest = '';
  const read = function* (events: string[]): Generator<Json, boolean> {
    for (const event of events) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (!data || data === '[DONE]') continue;
      let value: unknown;
      try {
        value = JSON.parse(data);
      } catch {
        return false;
      }
      // Bailian names an error beside its data alone
      yield { type: /^event:\s*(\S+)/m.exec(event)?.[1], ...record(value) };
    }
    return true;
  };
  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true });
    if (rest.length > MAX_EVENT_BYTES)
      throw new Error('an event of the native search response exceeds 2 MiB');
    const events = rest.split(/\r?\n\r?\n/);
    rest = events.pop()!;
    if (!(yield* read(events))) return;
  }
  // The last event may come without the empty line that ends one
  yield* read([rest]);
}
