export function parseStrictJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  let at = 0;
  const space = () => {
    while (at < text.length && /\s/.test(text[at] ?? '')) at++;
  };
  const string = (needKey: boolean): string => {
    const start = at++;
    for (;;) {
      const quote = text.indexOf('"', at);
      let slashes = 0;
      for (let i = quote - 1; i > start && text.charCodeAt(i) === 92; i--)
        slashes++;
      at = quote + 1;
      if (slashes % 2 === 0)
        return needKey ? (JSON.parse(text.slice(start, at)) as string) : '';
    }
  };
  type Frame = { kind: 'object'; seen: Set<string> } | { kind: 'array' };
  const stack: Frame[] = [];
  const enterValue = (): void => {
    for (;;) {
      space();
      const ch = text[at];
      if (ch === '"') {
        string(false);
        return;
      }
      if (ch === '{') {
        at++;
        space();
        if (text[at] === '}') {
          at++;
          return;
        }
        const seen = new Set<string>();
        const key = string(true);
        if (seen.has(key)) throw new SyntaxError('duplicate JSON member');
        seen.add(key);
        space();
        at++;
        stack.push({ kind: 'object', seen });
        continue;
      }
      if (ch === '[') {
        at++;
        space();
        if (text[at] === ']') {
          at++;
          return;
        }
        stack.push({ kind: 'array' });
        continue;
      }
      while (at < text.length && !/[\s,}\]]/.test(text[at]!)) at++;
      return;
    }
  };
  enterValue();
  while (stack.length) {
    const frame = stack.at(-1)!;
    space();
    if (frame.kind === 'object') {
      if (text[at++] === '}') {
        stack.pop();
        continue;
      }
      space();
      const key = string(true);
      if (frame.seen.has(key)) throw new SyntaxError('duplicate JSON member');
      frame.seen.add(key);
      space();
      at++;
      enterValue();
    } else {
      if (text[at++] === ']') {
        stack.pop();
        continue;
      }
      enterValue();
    }
  }
  return parsed;
}
