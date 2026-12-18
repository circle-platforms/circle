import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EmbeddedPages, Page } from '../src/components/common.tsx';

// A page in the main area is the design library's (ch-wb-page): it scrolls, with room round
// it. Shown in the settings dialog it is embedded, and the dialog gives it both (#694).
test('a page is the library page, embedded where the settings dialog shows it', () => {
  const page = (embedded: boolean) =>
    renderToStaticMarkup(
      createElement(
        EmbeddedPages.Provider,
        { value: embedded },
        createElement(Page, {
          title: 'skills',
          className: 'plugin-detail-page',
          children: 'body',
        }),
      ),
    );
  assert.match(page(false), /^<section class="ch-wb-page plugin-detail-page">/);
  assert.match(
    page(true),
    /^<section class="ch-wb-page ch-wb-page--embedded plugin-detail-page">/,
  );
  assert.doesNotMatch(page(true), /class="page[ "]/);
});
