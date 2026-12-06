// SPDX-License-Identifier: Apache-2.0
//
// Plain text of an Atlassian Document Format (ADF) value, as a reader sees it:
// the text of every node, mentions and links included, one line per block.

/** An ADF node, as Jira returns it. */
export interface AdfNode {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: Readonly<Record<string, unknown>>;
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

function walk(node: AdfNode, out: string[]): void {
  if (node.type === 'hardBreak') {
    out.push('\n');
    return;
  }
  if (typeof node.text === 'string') out.push(node.text);
  else out.push(attrText(node));
  for (const child of node.content ?? []) walk(child, out);
  if (BLOCKS.has(node.type) && !out.at(-1)?.endsWith('\n')) out.push('\n');
}

/** The plain text of `doc`; `''` for an empty or missing field. */
export function adfToText(doc: AdfNode | null | undefined): string {
  if (doc === null || doc === undefined) return '';
  const out: string[] = [];
  walk(doc, out);
  return out.join('').replace(/\n+$/, '');
}
