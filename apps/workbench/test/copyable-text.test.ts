import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Tooltip } from 'radix-ui';
import { CopyableText } from '../src/components/ui.tsx';

const shown = (props: Parameters<typeof CopyableText>[0]) =>
  renderToStaticMarkup(
    createElement(Tooltip.Provider, null, createElement(CopyableText, props)),
  );

test('an address copied as one is the design library’s wrapped code block that selects as a whole', () => {
  const html = shown({
    text: 'https://auth.example/oauth/authorize?client_id=app&state=1',
    className: 'sign-in-address',
    label: 'copy link',
    selectAll: true,
  });
  assert.match(
    html,
    /^<figure class="ch-code ch-code--plain ch-code--wrap ch-code--select-all">/,
  );
  // The place's own name stays on the library's body, where a check finds the address.
  assert.match(
    html,
    /<pre class="ch-code-body sign-in-address"><code><span class="ch-code-line">https:\/\/auth\.example\/oauth\/authorize\?client_id=app&amp;state=1<\/span><\/code><\/pre>/,
  );
  assert.match(html, /aria-label="copy link"/);
});

test('copyable text selects as a whole only when asked', () => {
  assert.match(
    shown({ text: 'npm test' }),
    /^<figure class="ch-code ch-code--plain ch-code--wrap">/,
  );
  assert.match(
    shown({ text: 'npm test', wrap: false }),
    /^<figure class="ch-code ch-code--plain">/,
  );
});
