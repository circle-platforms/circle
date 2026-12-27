import { PROSE, PROSE_PARTS } from 'circle-design/components/response';
import { CHECK_MARKS, CHECK_PARTS } from 'circle-design/components/checkbox';
import {
  TABLE_PARTS,
  tableClass,
  tableWrapClass,
} from 'circle-design/components/data-table';
import { Fragment, memo, useId, useMemo } from 'react';
import { Code } from 'lucide-react';
import { splitAutolink } from '../../../../src/autolink.ts';
import { takeFormulas } from '../../../../src/markdown_text';
import { t, useLocale } from '../i18n';
import './markdown.css';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useSources, sourceLocation } from './SourceNavigation';
import { remarkSourceLinks } from '../model/markdown-source-links';
import { remarkReading } from '../model/markdown-reading';
import { Formula } from './Formula';
import { highlight, type HighlightToken } from './highlight';
import {
  CODE_PARTS,
  CODE_TOKENS,
  codeClass,
} from 'circle-design/components/code-block';
import { CopyButton } from './ui';

const LANGUAGE_NAMES: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TSX',
  js: 'JavaScript',
  jsx: 'JSX',
  py: 'Python',
  python: 'Python',
  rb: 'Ruby',
  go: 'Go',
  rs: 'Rust',
  sh: 'Shell',
  bash: 'Shell',
  zsh: 'Shell',
  md: 'Markdown',
  json: 'JSON',
  yml: 'YAML',
  yaml: 'YAML',
  html: 'HTML',
  css: 'CSS',
  sql: 'SQL',
};

function languageName(language?: string): string {
  if (!language) return t('text');
  return (
    LANGUAGE_NAMES[language.toLowerCase()] ??
    language.slice(0, 1).toUpperCase() + language.slice(1)
  );
}

// The highlighter's kinds, as the design library's token classes.
const TOKEN_CLASS: Record<HighlightToken['kind'], string | undefined> = {
  plain: undefined,
  comment: CODE_TOKENS.comment,
  string: CODE_TOKENS.string,
  number: CODE_TOKENS.number,
  keyword: CODE_TOKENS.keyword,
  call: CODE_TOKENS.call,
};

/** The tokens cut into lines: the design library's code block draws one span a line. */
function tokenLines(tokens: HighlightToken[]): HighlightToken[][] {
  const lines: HighlightToken[][] = [[]];
  for (const token of tokens) {
    const parts = token.text.split('\n');
    parts.forEach((text, index) => {
      if (index) lines.push([]);
      if (text) lines[lines.length - 1]!.push({ ...token, text });
    });
  }
  if (lines.length > 1 && !lines[lines.length - 1]!.length) lines.pop();
  return lines;
}

/** A reply's code, as the design library's code block: the language and the copy
 * button in its head, one numbered line a line. */
function CodeBlock({ language, code }: { language?: string; code: string }) {
  const lines = tokenLines(highlight(code, language));
  return (
    <figure className={codeClass()}>
      <figcaption className={CODE_PARTS.head}>
        <Code size={14} className={CODE_PARTS.icon} aria-hidden="true" />
        <span className={CODE_PARTS.lang}>{languageName(language)}</span>
        <span className={CODE_PARTS.tools}>
          <CopyButton text={code} label={t('copy code')} code />
        </span>
      </figcaption>
      <pre className={CODE_PARTS.body}>
        <code>
          {lines.map((line, index) => (
            // A newline between the lines keeps them in copied text; the lines are blocks, so it takes no room.
            <Fragment key={index}>
              {index ? '\n' : null}
              <span className={CODE_PARTS.line}>
                {line.map((token, at) => (
                  <span key={at} className={TOKEN_CLASS[token.kind]}>
                    {token.text}
                  </span>
                ))}
              </span>
            </Fragment>
          ))}
        </code>
      </pre>
    </figure>
  );
}

// GFM autolinks run on through fullwidth punctuation. Stop at it, and leave
// the following characters as text.
type MarkdownNode = {
  type?: string;
  url?: string;
  value?: string;
  children?: MarkdownNode[];
};
function remarkFullwidthAutolinks() {
  const walk = (node: MarkdownNode) => {
    const children = node.children;
    if (!children) return;
    for (let index = 0; index < children.length; index++) {
      const child = children[index]!;
      if (
        child.type === 'link' &&
        child.children?.length === 1 &&
        child.children[0]?.type === 'text'
      ) {
        const shown = String(child.children[0].value ?? '');
        const href = String(child.url ?? '');
        if (
          shown &&
          (shown === href ||
            href === `http://${shown}` ||
            href === `https://${shown}`)
        ) {
          const { url, rest } = splitAutolink(shown);
          if (rest) {
            child.children[0].value = url;
            child.url = shown.startsWith('www.') ? `http://${url}` : url;
            const next = children[index + 1];
            if (next?.type === 'text')
              next.value = rest + String(next.value ?? '');
            else children.splice(index + 1, 0, { type: 'text', value: rest });
          }
        }
      }
      walk(child);
    }
  };
  return (tree: MarkdownNode) => walk(tree);
}
// Parsed again only when its text or the language changes, not with every publication.
export const Markdown = memo(function Markdown({
  text,
  document: isDocument = false,
}: {
  text: string;
  /** A file or an entry someone wrote, not a message: a heading may be underlined with dashes. */
  document?: boolean;
}) {
  useLocale();
  const sources = useSources();
  // Every message numbers its footnotes from 1: their addresses are told apart by the message.
  const prefix = `note${useId().replace(/\W/g, '')}-`;
  const { text: source, formulas } = useMemo(() => takeFormulas(text), [text]);
  return (
    <div className={`${PROSE} markdown`}>
      <ReactMarkdown
        remarkPlugins={[
          remarkGfm,
          [remarkReading, { formulas, setextHeadings: isDocument }],
          remarkFullwidthAutolinks,
          ...(sources ? [remarkSourceLinks] : []),
        ]}
        remarkRehypeOptions={{
          clobberPrefix: prefix,
          footnoteLabel: t('footnotes'),
          footnoteLabelProperties: { className: [PROSE_PARTS.notesTitle] },
          footnoteBackLabel: t('back to the text'),
        }}
        urlTransform={(url) =>
          sourceLocation(url) ? url : defaultUrlTransform(url)
        }
        components={{
          table: ({ children }) => (
            <div className={tableWrapClass()}>
              <div
                className={`${TABLE_PARTS.scroll} markdown-table-scroll`}
                role="region"
                aria-label={t('response table')}
                tabIndex={0}
              >
                <table className={tableClass()}>{children}</table>
              </div>
            </div>
          ),
          span: ({ node, children, ...rest }) => {
            const formula = formulas[Number(node?.properties.dataFormula)];
            return formula ? (
              <Formula {...formula} />
            ) : (
              <span {...rest}>{children}</span>
            );
          },
          // The list's own class is the parser's; a task has the library's box where the bullet would be.
          ul: ({ children }) => <ul>{children}</ul>,
          li: ({ children, className, id }) => (
            <li
              id={id}
              className={
                className?.includes('task-list-item')
                  ? PROSE_PARTS.task
                  : undefined
              }
            >
              {children}
            </li>
          ),
          input: ({ checked }) => (
            <span className={CHECK_PARTS.box}>
              <input
                type="checkbox"
                checked={Boolean(checked)}
                disabled
                readOnly
                aria-label={checked ? t('done') : t('not done')}
              />
              <svg viewBox={CHECK_MARKS.viewBox} aria-hidden="true">
                <path className={CHECK_PARTS.tick} d={CHECK_MARKS.tick} />
              </svg>
            </span>
          ),
          section: ({ children }) => (
            <section className={PROSE_PARTS.notes}>{children}</section>
          ),
          a: ({ children, href, id, 'aria-label': label }) => (
            <a
              id={id}
              aria-label={label}
              href={href}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => {
                // A place in this text, such as a footnote: the window's own address is its page.
                if (href?.startsWith('#')) {
                  event.preventDefault();
                  document
                    .getElementById(decodeURIComponent(href.slice(1)))
                    ?.scrollIntoView({ block: 'nearest' });
                  return;
                }
                const target = href && sourceLocation(href);
                if (target && sources) {
                  event.preventDefault();
                  sources.openFile(target.path, target.line, target.column);
                }
              }}
            >
              {children}
            </a>
          ),
          pre: ({ children }) => <>{children}</>,
          code: ({ className, children }) => {
            const code = String(children).replace(/\n$/, '');
            const language = /language-([\w+-]+)/.exec(className ?? '')?.[1];
            if (language || code.includes('\n'))
              return <CodeBlock language={language} code={code} />;
            return <code>{code}</code>;
          },
        }}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
});
