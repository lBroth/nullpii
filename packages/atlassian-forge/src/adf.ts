// SPDX-License-Identifier: Apache-2.0
//
// Plain text of an Atlassian Document Format (ADF) value, as a reader sees it:
// the text of every node, mentions and links included, one line per block;
// and the same value with spans of that text replaced, formatting kept.

/** An ADF node, as Jira returns it. */
export interface AdfNode {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly marks?: ReadonlyArray<{ readonly type: string; readonly attrs?: unknown }>;
  readonly content?: readonly AdfNode[];
}

/** Inline nodes whose words are in their attributes, not in a text node. */
const ATTR_TEXT: Readonly<Record<string, readonly string[]>> = {
  mention: ['text'],
  emoji: ['text', 'shortName'],
  status: ['text'],
  inlineCard: ['url'],
  blockCard: ['url'],
  embedCard: ['url'],
  date: ['timestamp'],
};

/** Nodes that end a line. */
const BLOCKS = new Set([
  'paragraph',
  'heading',
  'codeBlock',
  'blockquote',
  'listItem',
  'taskItem',
  'decisionItem',
  'tableCell',
  'tableHeader',
  'panel',
  'expand',
  'nestedExpand',
  'rule',
  'blockCard',
  'embedCard',
]);

function attrText(node: AdfNode): string {
  for (const key of ATTR_TEXT[node.type] ?? []) {
    const value = node.attrs?.[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

/** Called for each text node with its offset in the flat text; returns the
 * node to keep in its place, or `null` to drop it. */
type TextVisitor = (node: AdfNode & { readonly text: string }, start: number) => AdfNode | null;

/** The walk both {@link adfToText} and {@link redactAdf} make, so the offsets
 * one gives are the offsets the other edits. */
class Flattener {
  readonly out: string[] = [];
  /** Where each piece of text read from an attribute (a mention, a card) is. */
  readonly attrSpans: Array<readonly [number, number]> = [];
  private at = 0;
  private last = '';

  constructor(private readonly visit?: TextVisitor) {}

  private push(piece: string): void {
    this.out.push(piece);
    this.at += piece.length;
    this.last = piece;
  }

  /** `node` as it stands after the visitor's edits: the same object when
   * nothing in it changed. */
  walk(node: AdfNode): AdfNode | null {
    if (node.type === 'hardBreak') {
      this.push('\n');
      return node;
    }
    let kept: AdfNode | null = node;
    if (typeof node.text === 'string') {
      const start = this.at;
      this.push(node.text);
      if (this.visit !== undefined) kept = this.visit({ ...node, text: node.text }, start);
      if (kept !== null && kept.text === node.text && kept.marks === node.marks) kept = node;
    } else {
      const words = attrText(node);
      if (words !== '') this.attrSpans.push([this.at, this.at + words.length]);
      this.push(words);
    }
    if (node.content !== undefined) {
      let changed = false;
      const content: AdfNode[] = [];
      for (const child of node.content) {
        const next = this.walk(child);
        if (next !== child) changed = true;
        if (next !== null) content.push(next);
      }
      if (changed && kept !== null) kept = { ...kept, content };
    }
    if (BLOCKS.has(node.type) && !this.last.endsWith('\n')) this.push('\n');
    return kept;
  }
}

/** The plain text of `doc`; `''` for an empty or missing field. */
export function adfToText(doc: AdfNode | null | undefined): string {
  if (doc === null || doc === undefined) return '';
  const flat = new Flattener();
  flat.walk(doc);
  return flat.out.join('').replace(/\n+$/, '');
}

/** A span of the flat text to replace, with what to put in its place. */
export interface Replacement {
  readonly start: number;
  readonly end: number;
  readonly with: string;
}

/** The result of {@link redactAdf}. */
export interface AdfRedaction {
  /** The document with the spans replaced; `doc` itself when none was. */
  readonly doc: AdfNode;
  /** The replacements that were made, in order. */
  readonly applied: readonly Replacement[];
  /** Some span is, in part or whole, outside text nodes (in a mention, a
   * card, an emoji): that part is still in the document. */
  readonly incomplete: boolean;
}

/** `doc` with each span of its flat text ({@link adfToText}) replaced, inside
 * the text nodes, so marks and structure survive. `replacements` must be
 * sorted and must not overlap.
 *
 * A span over several text nodes puts its replacement in the first and takes
 * the rest of the span out of the others; a text node left empty is dropped
 * (ADF has no empty text node). Other nodes (mentions, cards, emoji, media)
 * and the line ends between blocks are left as they are. A node that loses
 * text also loses its `link` mark: the link's address may hold what was
 * replaced. */
export function redactAdf(doc: AdfNode, replacements: readonly Replacement[]): AdfRedaction {
  const placed = new Set<Replacement>();
  /** The first span that may still reach the next text node: text nodes
   * come in order of offset, and so do the spans. */
  let first = 0;
  const flat = new Flattener((node, start) => {
    const end = start + node.text.length;
    while (first < replacements.length && (replacements[first] as Replacement).end <= start) {
      first += 1;
    }
    let text = '';
    let at = start;
    for (let i = first; i < replacements.length; i++) {
      const r = replacements[i] as Replacement;
      if (r.start >= end) break;
      const from = Math.max(r.start, start);
      text += node.text.slice(at - start, from - start);
      if (!placed.has(r)) {
        text += r.with;
        placed.add(r);
      }
      at = Math.min(r.end, end);
    }
    if (at === start && text === '') return node;
    text += node.text.slice(at - start);
    if (text === '') return null;
    const marks = node.marks?.filter((m) => m.type !== 'link');
    const { marks: _, ...rest } = node;
    return marks === undefined || marks.length === 0 ? { ...rest, text } : { ...rest, text, marks };
  });
  const out = flat.walk(doc) ?? { ...doc, content: [] };
  const incomplete = replacements.some(
    (r) => !placed.has(r) || flat.attrSpans.some(([s, e]) => r.start < e && r.end > s),
  );
  return { doc: out, applied: replacements.filter((r) => placed.has(r)), incomplete };
}
