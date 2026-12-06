// SPDX-License-Identifier: Apache-2.0
//
// The issue panel: what nullpii found in the summary and the description, and
// the text with it masked, as an agent would read it through the Rovo action.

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
import type { PanelField, PanelState } from '../index.js';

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

function Field({ field }: { field: PanelField }) {
  const counts = Object.entries(field.counts);
  return (
    <Stack space="space.100">
      <Heading size="small">{FIELD_NAMES[field.field]}</Heading>
      {counts.length === 0 ? (
        <Text>Nothing found.</Text>
      ) : (
        <Inline space="space.050" shouldWrap>
          {counts.map(([name, n]) => (
            <Lozenge key={name} appearance="moved">
              {`${name} ×${n}`}
            </Lozenge>
          ))}
        </Inline>
      )}
      {field.truncated && <Text>More findings than the panel lists.</Text>}
      {counts.length > 0 && field.masked !== null && <Code>{field.masked}</Code>}
    </Stack>
  );
}

function App() {
  const [state, setState] = useState<PanelState | null>(null);
  const [error, setError] = useState<string | null>(null);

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
  const total = state.fields.reduce(
    (n, f) => n + Object.values(f.counts).reduce((a, b) => a + b, 0),
    0,
  );
  return (
    <Stack space="space.200">
      {state.status === 'scanning' ? (
        <SectionMessage appearance="information" title="Scanning">
          <Text>The text changed since the last scan. This updates when the scan ends.</Text>
        </SectionMessage>
      ) : (
        <SectionMessage
          appearance={total === 0 ? 'success' : 'warning'}
          title={total === 0 ? 'No personal data or secrets found' : `${total} found`}
        >
          <Text>Scanned inside Atlassian: the text never leaves it.</Text>
        </SectionMessage>
      )}
      {state.status === 'scanned' && state.fields.map((f) => <Field key={f.field} field={f} />)}
      <Inline>
        <Button
          onClick={() => {
            void invoke('rescan').then(load);
          }}
        >
          Scan again
        </Button>
      </Inline>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
