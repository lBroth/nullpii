// SPDX-License-Identifier: Apache-2.0
// Atlassian Document Format (ADF) to plain text, and span replacement that keeps formatting.

interface AdfMark {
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

/** Nodes read from their attributes but never edited: they stand for a user, emoji or link. */
const ATTR_TEXT: Readonly<Record<string, readonly string[]>> = {
  mention: ['text'],
  emoji: ['text', 'shortName'],
  status: ['text'],
  inlineCard: ['url'],
  blockCard: ['url'],
  embedCard: ['url'],
};

/** Nodes whose plain-text attribute the app edits in place. */
const EDITABLE_ATTR: Readonly<Record<string, string>> = {
  expand: 'title',
  nestedExpand: 'title',
  media: 'alt',
  mediaInline: 'alt',
};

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

/** The day, not the stored epoch ms: the model would flag a 13-digit number no edit can remove. */
function dateText(node: AdfNode): string {
  const day = new Date(Number(node.attrs?.timestamp));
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

/** Gets each editable piece of text with its flat-text offset; returns its new text. */
type TextVisitor = (text: string, start: number) => string;

function linkHref(mark: AdfMark): string | undefined {
  const href = mark.attrs?.href;
  return mark.type === 'link' && typeof href === 'string' ? href : undefined;
}

/** Shared by {@link adfToText} and {@link redactAdf}, so their offsets always agree. */
class Flattener {
  readonly out: string[] = [];
  /** Text the app does not edit (a mention, a card). */
  readonly fixedSpans: Array<readonly [number, number]> = [];
  readonly editedLinks = new Set<string>();
  private at = 0;
  private last = '';

  constructor(private readonly visit?: TextVisitor) {}

  private push(piece: string): void {
    this.out.push(piece);
    this.at += piece.length;
    this.last = piece;
  }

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
    this.push('\n');
    return text === words ? node : { ...node, attrs: { ...node.attrs, [key]: text } };
  }

  /** `node` after the visitor's edits; the same object when nothing changed. */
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

/** A span of the flat text to replace, and its replacement. */
export interface Replacement {
  readonly start: number;
  readonly end: number;
  readonly with: string;
}

interface AdfRedaction {
  /** `doc` itself when nothing was replaced. */
  readonly doc: AdfNode;
  readonly applied: readonly Replacement[];
  /** Part of some span is in text the app does not edit, and stays in the document. */
  readonly incomplete: boolean;
}

/** Replaces sorted, non-overlapping flat-text spans in place, keeping marks and structure. */
export function redactAdf(doc: AdfNode, replacements: readonly Replacement[]): AdfRedaction {
  const placed = new Set<Replacement>();
  // Pieces and spans both come in offset order.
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
  // A link's address may hold what was replaced: drop it everywhere it appears.
  if (flat.editedLinks.size > 0) out = dropLinks(out, flat.editedLinks);
  const incomplete = replacements.some(
    (r) => !placed.has(r) || flat.fixedSpans.some(([s, e]) => r.start < e && r.end > s),
  );
  return { doc: out, applied: replacements.filter((r) => placed.has(r)), incomplete };
}
