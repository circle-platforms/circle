import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../src/components/Markdown.tsx';
import { skillInstructions } from '../src/model/front-matter.ts';

const drawn = (text: string, document = false) =>
  renderToStaticMarkup(createElement(Markdown, { text, document }));

test('a reply keeps its paragraph above a line of dashes, its line breaks and its formulas, and its footnotes stay in its own window', () => {
  const reply = drawn(
    '一段话\n---\n甲<br>乙 $a_1 + b_1$，从 $5 到 $10[^1]\n\n- [x] 完成\n\n[^1]: 内容',
  );
  assert.match(reply, /<p>一段话<\/p>\s*<hr\/>/);
  assert.match(reply, /甲<br\/>\s*乙/);
  // Until the reader of TeX is loaded the formula stands as it was written, and never as emphasis.
  assert.match(reply, /class="ch-math[^"]*">\$a_1 \+ b_1\$</);
  assert.match(reply, /从 \$5 到 \$10/);
  assert.match(reply, /<li class="ch-prose-task"><span class="ch-check-box">/);
  assert.match(reply, /<section class="ch-prose-notes">/);
  const [, address] = /<sup><a id="[^"]+"[^>]* href="#([^"]+)"/.exec(reply)!;
  assert.ok(reply.includes(`<li id="${address}"`), 'the number has its note');
  // A document's author may underline a heading.
  assert.match(drawn('标题\n---\n正文', true), /<h2>标题<\/h2>/);
});

test("a skill's page shows what its author wrote, and no heading made of its front matter", () => {
  const page = drawn(
    skillInstructions(
      '<skill_content name="review">\n---\nname: review\ndescription: Review a diff\n---\n\n# Review\n\nLook at the diff.\n\nBase directory for this skill: /skills/review\nRelative paths in this skill are relative to this base directory.\n</skill_content>',
    ),
    true,
  );
  assert.match(
    page,
    /^<div class="ch-prose markdown"><h1>Review<\/h1>\s*<p>Look at the diff\.<\/p><\/div>$/,
  );
});
