import { kbdClass } from 'circle-design/components/kbd';
import {
  restoreFormulas,
  splitFormulas,
  type Formula,
} from '../../../../src/markdown_text';

type Node = {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  alt?: string | null;
  depth?: number;
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { hName: string; hProperties?: Record<string, unknown> };
};

const LINE_BREAK = /^\s*<br\s*\/?>\s*$/i;
const element = (
  hName: string,
  children: Node[],
  hProperties?: Record<string, unknown>,
): Node => ({
  type: 'reading',
  data: { hName, ...(hProperties ? { hProperties } : {}) },
  children,
});

/** The few HTML tags replies use: a line break, a key, raised and lowered text. Any other stays the text it is. */
function readTags(nodes: Node[]): Node[] {
  const read: Node[] = [];
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index]!;
    if (node.type !== 'html' || !node.value) {
      read.push(node);
      continue;
    }
    if (LINE_BREAK.test(node.value)) {
      read.push({ type: 'break' });
      continue;
    }
    const tag = /^<(kbd|sub|sup)>$/i.exec(node.value)?.[1]?.toLowerCase();
    const end = tag
      ? nodes.findIndex(
          (other, at) =>
            at > index &&
            other.type === 'html' &&
            other.value?.toLowerCase() === `</${tag}>`,
        )
      : -1;
    if (!tag || end < 0) {
      read.push(node);
      continue;
    }
    read.push(
      element(
        tag,
        readTags(nodes.slice(index + 1, end)),
        tag === 'kbd' ? { className: [kbdClass()] } : undefined,
      ),
    );
    index = end;
  }
  return read;
}

/**
 * What a reply means where Markdown alone reads something else. The formulas that takeFormulas() took out come back as
 * elements with their number, or as they were written in code and addresses; a few HTML tags are read. In a conversation a
 * line of dashes under a paragraph is the rule it is meant as and makes no heading of the paragraph; a document
 * (setextHeadings) keeps those headings, which its author may have written.
 */
export function remarkReading({
  formulas,
  setextHeadings = false,
}: {
  formulas: Formula[];
  setextHeadings?: boolean;
}) {
  return (tree: Node, file: { toString(): string }) => {
    const source = String(file);
    const back = (text: string) => restoreFormulas(text, formulas);
    const walk = (node: Node) => {
      if (!node.children) return;
      node.children = readTags(node.children).flatMap((child): Node[] => {
        if (child.type === 'text' && child.value) {
          if (!formulas.length) return [child];
          return splitFormulas(child.value, formulas).map((part) =>
            typeof part === 'string'
              ? { type: 'text', value: part }
              : element('span', [], { dataFormula: formulas.indexOf(part) }),
          );
        }
        for (const key of ['value', 'url', 'title', 'alt'] as const)
          if (child[key]) child[key] = back(child[key]);
        walk(child);
        if (child.type !== 'heading' || setextHeadings) return [child];
        const text = source.slice(
          child.position?.start.offset,
          child.position?.end.offset,
        );
        const dashes = /^ {0,3}#/.test(text)
          ? undefined
          : /\n[ \t>]*(-+)[ \t]*$/.exec(text)?.[1];
        if (!dashes) return [child];
        const words = child.children ?? [];
        // One or two dashes are, while a reply is being written, the first sign of a list.
        return dashes.length < 3
          ? [
              {
                type: 'paragraph',
                children: [...words, { type: 'text', value: `\n${dashes}` }],
              },
            ]
          : [{ type: 'paragraph', children: words }, { type: 'thematicBreak' }];
      });
    };
    walk(tree);
  };
}
