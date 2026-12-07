// SPDX-License-Identifier: Apache-2.0

// In one Claude Code session 44 of the 50 person placeholders were the assistant's own name, so
// the agent read its instructions with holes and commands naming `~/.claude/` were refused.
// Narrow on purpose: "Claude Dupont" stays masked; a colleague named just "Claude" does not.

const ASSISTANT_NAME =
  /^\W*claude(?:[ -](?:code|desktop|api|agent(?: sdk)?|opus|sonnet|haiku|fable)(?:[ -]\d+(?:\.\d+)*)?)?\W*$/i;

const PERSON_LABEL = 'private_person';

/** Drop model `private_person` spans that are "Claude" alone or one of its product names. */
export function dropAssistantNameSpans<T extends { label: string; start: number; end: number }>(
  spans: T[],
  text: string,
): T[] {
  return spans.filter(
    (s) => s.label !== PERSON_LABEL || !ASSISTANT_NAME.test(text.slice(s.start, s.end)),
  );
}
