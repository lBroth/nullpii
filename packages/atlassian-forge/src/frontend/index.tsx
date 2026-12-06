// SPDX-License-Identifier: Apache-2.0
//
// The issue panel: what nullpii replaced in the summary and the description,
// the text as it now stands, and, for a project admin, the originals.

import { invoke } from '@forge/bridge';
import ForgeReconciler, {
  Button,
  Code,
  Heading,
  Inline,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
} from '@forge/react';
import React, { useCallback, useEffect, useState } from 'react';
import type { PanelField, PanelState, RevealResult } from '../index.js';

/** The resolver's value: `invoke` wraps it in `{ body }` only when the call
 * asked for metadata, which this panel never does. */
function bodyOf<T extends object>(response: T | { body: T }): T {
  return 'body' in response ? response.body : response;
}

const FIELD_NAMES: Record<PanelField['field'], string> = {
  summary: 'Summary',
  description: 'Description',
};

/** How long to wait before asking again while a scan runs. */
const POLL_MS = 5000;

function Counts({
  counts,
  appearance,
  suffix,
}: {
  counts: Readonly<Record<string, number>>;
  appearance: 'success' | 'moved';
  suffix: string;
}) {
  const entries = Object.entries(counts);
  if (entries.length === 0) return null;
  return (
    <Inline space="space.050" shouldWrap alignBlock="center">
      {entries.map(([name, n]) => (
        <Lozenge key={name} appearance={appearance}>
          {`${name} ×${n}`}
        </Lozenge>
      ))}
      <Text>{suffix}</Text>
    </Inline>
  );
}

function Field({ field }: { field: PanelField }) {
  const found = Object.keys(field.counts).length > 0;
  const redacted = Object.keys(field.redacted).length > 0;
  return (
    <Stack space="space.100">
      <Heading size="small">{FIELD_NAMES[field.field]}</Heading>
      {!found && !redacted && <Text>Nothing found.</Text>}
      <Counts counts={field.redacted} appearance="success" suffix="redacted" />
      <Counts counts={field.counts} appearance="moved" suffix="found, not redacted" />
      {field.truncated && <Text>More findings than the panel lists.</Text>}
      {(found || redacted) && field.masked !== null && <Code>{field.masked}</Code>}
    </Stack>
  );
}

const sum = (counts: Readonly<Record<string, number>>) =>
  Object.values(counts).reduce((a, b) => a + b, 0);

function Originals({ result }: { result: RevealResult }) {
  if (!result.allowed) {
    return (
      <SectionMessage appearance="warning" title="Originals not shown">
        <Text>Only project admins can see the originals.</Text>
      </SectionMessage>
    );
  }
  if (result.records.length === 0) return <Text>No originals are kept for this issue.</Text>;
  return (
    <Stack space="space.200">
      {result.records.map((record, i) => (
        // Newest first; two redactions may share a timestamp.
        <Stack key={`${i}-${record.at}`} space="space.100">
          <Heading size="xsmall">{`Before the redaction of ${record.at}`}</Heading>
          {Object.entries(record.fields).map(([field, text]) => (
            <Stack key={field} space="space.050">
              <Text>{FIELD_NAMES[field as PanelField['field']]}</Text>
              <Code>{text}</Code>
            </Stack>
          ))}
        </Stack>
      ))}
    </Stack>
  );
}

function App() {
  const [state, setState] = useState<PanelState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [originals, setOriginals] = useState<RevealResult | null>(null);

  const load = useCallback(() => {
    invoke<PanelState>('getState')
      .then((s) => {
        setState(bodyOf(s));
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  useEffect(load, []);
  useEffect(() => {
    if (state?.status !== 'scanning') return;
    const t = setTimeout(load, POLL_MS);
    return () => clearTimeout(t);
  }, [state, load]);

  if (error !== null) {
    return (
      <SectionMessage appearance="error" title="Could not read the findings">
        <Text>{error}</Text>
      </SectionMessage>
    );
  }
  if (state === null) return <Spinner label="Loading" />;
  const found = state.fields.reduce((n, f) => n + sum(f.counts), 0);
  const redacted = state.fields.reduce((n, f) => n + sum(f.redacted), 0);
  const title = [
    redacted > 0 ? `${redacted} redacted` : null,
    found > 0 ? `${found} found, not redacted` : null,
  ]
    .filter((t) => t !== null)
    .join(', ');
  return (
    <Stack space="space.200">
      {state.status === 'failed' ? (
        <SectionMessage appearance="error" title="The scan failed">
          <Text>{`The app stopped trying (${state.failure ?? 'error'}). Scan again to retry.`}</Text>
        </SectionMessage>
      ) : state.status === 'scanning' ? (
        <SectionMessage appearance="information" title="Scanning">
          <Text>The text changed since the last scan. This updates when the scan ends.</Text>
        </SectionMessage>
      ) : (
        <SectionMessage
          appearance={found > 0 ? 'warning' : redacted > 0 ? 'information' : 'success'}
          title={title === '' ? 'No personal data or secrets found' : title}
        >
          <Text>
            {redacted > 0
              ? 'Replaced in the issue with placeholders; the originals are kept encrypted.'
              : 'Scanned inside Atlassian: the text never leaves it.'}
          </Text>
        </SectionMessage>
      )}
      {state.status === 'scanned' && state.fields.map((f) => <Field key={f.field} field={f} />)}
      <Inline space="space.100">
        <Button
          onClick={() => {
            invoke('rescan')
              .then(load)
              .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
          }}
        >
          Scan again
        </Button>
        {state.hasOriginals &&
          (originals === null ? (
            <Button
              onClick={() => {
                invoke<RevealResult>('reveal')
                  .then((r) => setOriginals(bodyOf(r)))
                  .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
              }}
            >
              Show originals
            </Button>
          ) : (
            <Button onClick={() => setOriginals(null)}>Hide originals</Button>
          ))}
      </Inline>
      {originals !== null && <Originals result={originals} />}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
