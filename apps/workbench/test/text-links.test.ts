import test from 'node:test';
import assert from 'node:assert/strict';
import { textParts } from '../src/model/text-links.ts';

const links = (text: string) =>
  textParts(text).flatMap((part) => (part.href ? [part.href] : []));

test('the addresses of an error text are found and every character of it is kept', () => {
  for (const [text, found] of [
    ['404 status code (no body)', []],
    [
      'Manage usage: https://chatgpt.com/settings/usage',
      ['https://chatgpt.com/settings/usage'],
    ],
    // The sentence's own punctuation and brackets are not the address's
    [
      'See https://example.com/a, (https://example.com/b) or https://example.com/c.',
      [
        'https://example.com/a',
        'https://example.com/b',
        'https://example.com/c',
      ],
    ],
    [
      'https://en.wikipedia.org/wiki/Quota_(disambiguation).',
      ['https://en.wikipedia.org/wiki/Quota_(disambiguation)'],
    ],
    [
      '请前往 https://example.com/plan，续订后即可恢复',
      ['https://example.com/plan'],
    ],
    // Typographic quotes, as a Chinese or a French message writes them
    [
      '前往“https://example.com/a”、‘https://example.com/b’ ou «https://example.com/c»',
      [
        'https://example.com/a',
        'https://example.com/b',
        'https://example.com/c',
      ],
    ],
    // Cut off by whoever wrote it: where it led is not known
    ['Manage usage: https://example.com/settings/us…', []],
    // An error body as JSON: the quote and the escape end it
    [
      '429 {"message":"see https://example.com/billing.","doc":"https://example.com/x\\nnext"}',
      ['https://example.com/billing', 'https://example.com/x'],
    ],
  ] as const) {
    assert.deepEqual(links(text), found, text);
    assert.equal(
      textParts(text)
        .map((part) => part.text)
        .join(''),
      text,
    );
  }
});

test('a long run of punctuation and brackets after an address is left to the text', () => {
  const address = `https://example.com/${'.'.repeat(900)}x`;
  const after = '.)]'.repeat(300);
  assert.deepEqual(textParts(address + after), [
    { text: address, href: address },
    { text: after },
  ]);
  // Brackets it opened are its own, however many it closes after them
  assert.deepEqual(links('https://example.com/a(b)[c])].'), [
    'https://example.com/a(b)[c]',
  ]);
});

test('only an https address is a link', () => {
  for (const text of [
    'http://127.0.0.1:9999/v1 refused',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'circle://open',
    'https://',
    'xhttps://example.com',
    `https://example.com/${'a'.repeat(4096)}`,
    '',
  ])
    assert.deepEqual(links(text), [], text.slice(0, 40));
});
