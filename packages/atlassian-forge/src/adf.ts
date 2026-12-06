// SPDX-License-Identifier: Apache-2.0
//
// Plain text of an Atlassian Document Format (ADF) value, as a reader sees it:
// the text of every node, mentions and links included, one line per block;
// and the same value with spans of that text replaced, formatting kept.

/** A mark on an ADF text node (`strong`, `link`, ...). */
export interface AdfMark {
  readonly type: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
}

/** An ADF node, as Jira returns it. */
export interface AdfNode {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
  readonly marks?: readonly AdfMark[];
  readonly content?: readonly AdfNode[];
}

/** Nodes whose words are in their attributes and that the app does not
 * edit: what they show is the user, emoji, link or date they stand for. */
const ATTR_TEXT: Readonly<Record<string, readonly string[]>> = {
  mention: ['text'],
  emoji: ['text', 'shortName'],
  status: ['text'],
  inlineCard: ['url'],
  blockCard: ['url'],
  embedCard: ['url'],
};

/** Nodes whose words are in one plain text attribute the app can edit in
 * place: an expand's title, the alternative text of an image or a file. */
const EDITABLE_ATTR: Readonly<Record<string, string>> = {
  expand: 'title',
  nestedExpand: 'title',
  media: 'alt',
  mediaInline: 'alt',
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

/** A date node's day, as the reader sees it (`2026-12-06`), not the epoch
 * milliseconds it stores: a bare 13-digit number reads to the model as an
 * id or an account number, a finding no edit could ever remove. */
function dateText(node: AdfNode): string {
  const day = new Date(Number(node.attrs?.timestamp));
  // Out of the range a Date holds (or not a number): nothing to read.
  return Number.isNaN(day.getTime()) ? '' : day.toISOString().slice(0, 10);
}

function attrText(node: AdfNode): string {
  if (node.type === 'date') return dateText(node);
  for (const key of ATTR_TEXT[node.type] ?? []) {
    const value = node.attrs?.[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

function editableText(node: AdfNode): string {
  const key = EDITABLE_ATTR[node.type];
  const value = key === undefined ? undefined : node.attrs?.[key];
  return typeof value === 'string' ? value : '';
}

/** Called for each piece of text the app may edit (a text node, an expand's
 * title, an image's alt text) with its offset in the flat text; returns the
 * piece's new text, the same string when it is unchanged. */
type TextVisitor = (text: string, start: number) => string;

/** The `href` of a link mark, if `mark` is one. */
function linkHref(mark: AdfMark): string | undefined {
  const href = mark.attrs?.href;
  return mark.type === 'link' && typeof href === 'string' ? href : undefined;
}

/** The walk both {@link adfToText} and {@link redactAdf} make, so the offsets
 * one gives are the offsets the other edits. */
class Flattener {
  readonly out: string[] = [];
  /** Where each piece of text the app does not edit (a mention, a card) is. */
  readonly fixedSpans: Array<readonly [number, number]> = [];
  /** The addresses of the links on text nodes the visitor changed. */
  readonly editedLinks = new Set<string>();
  private at = 0;
  private last = '';

  constructor(private readonly visit?: TextVisitor) {}

  private push(piece: string): void {
    this.out.push(piece);
    this.at += piece.length;
    this.last = piece;
  }

  /** `text` as the visitor leaves it, read at the current offset. */
  private edit(text: string): string {
    const start = this.at;
    this.push(text);
    return this.visit === undefined ? text : this.visit(text, start);
  }

  private text(node: AdfNode & { readonly text: string }): AdfNode | null {
    const text = this.edit(node.text);
    if (text === node.text) return node;
    for (const mark of node.marks ?? []) {
      const href = linkHref(mark);
      if (href !== undefined) this.editedLinks.add(href);
    }
    // ADF has no empty text node.
    return text === '' ? null : { ...node, text };
  }

  private attr(node: AdfNode): AdfNode {
    const key = EDITABLE_ATTR[node.type];
    const words = editableText(node);
    if (key === undefined || words === '') {
      const fixed = attrText(node);
      if (fixed !== '') this.fixedSpans.push([this.at, this.at + fixed.length]);
      this.push(fixed);
      return node;
    }
    const text = this.edit(words);
    // A title or an alt text is a line of its own.
    this.push('\n');
    return text === words ? node : { ...node, attrs: { ...node.attrs, [key]: text } };
  }

  /** `node` as it stands after the visitor's edits: the same object when
   * nothing in it changed. */
  walk(node: AdfNode): AdfNode | null {
    if (node.type === 'hardBreak') {
      this.push('\n');
      return node;
    }
    let kept: AdfNode | null =
      typeof node.text === 'string' ? this.text({ ...node, text: node.text }) : this.attr(node);
    if (kept !== null && kept.text === node.text && kept.attrs === node.attrs) kept = node;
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

/** `node` without the link marks whose address is in `hrefs`. */
function dropLinks(node: AdfNode, hrefs: ReadonlySet<string>): AdfNode {
  let out = node;
  const marks = node.marks?.filter((m) => !hrefs.has(linkHref(m) ?? ''));
  if (marks !== undefined && marks.length !== node.marks?.length) {
    const { marks: _, ...rest } = node;
    out = marks.length === 0 ? rest : { ...rest, marks };
  }
  if (node.content !== undefined) {
    const content = node.content.map((child) => dropLinks(child, hrefs));
    if (content.some((child, i) => child !== node.content?.[i])) out = { ...out, content };
  }
  return out;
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
  /** Some span is, in part or whole, in text the app does not edit (a
   * mention, a card, an emoji): that part is still in the document. */
  readonly incomplete: boolean;
}

/** `doc` with each span of its flat text ({@link adfToText}) replaced in
 * place, so marks and structure survive. `replacements` must be sorted and
 * must not overlap.
 *
 * The app edits text nodes, expand titles and image alt texts. A span over
 * several of them puts its replacement in the first and takes the rest of the
 * span out of the others; a text node left empty is dropped (ADF has no empty
 * text node). Other nodes (mentions, cards, emoji, dates) and the line ends
 * between blocks are left as they are. When a text node with a link loses
 * text, that link goes from every node of the document that carries the same
 * address: the address may hold what was replaced. */
export function redactAdf(doc: AdfNode, replacements: readonly Replacement[]): AdfRedaction {
  const placed = new Set<Replacement>();
  /** The first span that may still reach the next piece: pieces come in
   * order of offset, and so do the spans. */
  let first = 0;
  const flat = new Flattener((piece, start) => {
    const end = start + piece.length;
    while (first < replacements.length && (replacements[first] as Replacement).end <= start) {
      first += 1;
    }
    let text = '';
    let at = start;
    for (let i = first; i < replacements.length; i++) {
      const r = replacements[i] as Replacement;
      if (r.start >= end) break;
      text += piece.slice(at - start, Math.max(r.start, start) - start);
      if (!placed.has(r)) {
        text += r.with;
        placed.add(r);
      }
      at = Math.min(r.end, end);
    }
    return at === start && text === '' ? piece : text + piece.slice(at - start);
  });
  let out = flat.walk(doc) ?? { ...doc, content: [] };
  if (flat.editedLinks.size > 0) out = dropLinks(out, flat.editedLinks);
  const incomplete = replacements.some(
    (r) => !placed.has(r) || flat.fixedSpans.some(([s, e]) => r.start < e && r.end > s),
  );
  return { doc: out, applied: replacements.filter((r) => placed.has(r)), incomplete };
}
