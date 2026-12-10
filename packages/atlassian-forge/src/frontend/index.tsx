// SPDX-License-Identifier: Apache-2.0
// The issue panel: redaction counts, the current text and the originals, for whom settings allow.

import { invoke, router } from '@forge/bridge';
import ForgeReconciler, {
  Button,
  Code,
  Heading,
  Inline,
  Lozenge,
  SectionMessage,
  SectionMessageAction,
  Spinner,
  Stack,
  Text,
} from '@forge/react';
import React, { useCallback, useEffect, useState } from 'react';
import type { PanelField, PanelState, RevealResult, ScanState } from '../index.js';
import type { OriginalsAccess } from '../settings.js';
// Forge's UI bundler does not map a '.js' import to a '.ts' file: no extension here.
import { bodyOf, message } from './body';

const FIELD_NAMES: Record<PanelField['field'], string> = {
  summary: 'Summary',
  description: 'Description',
};

const POLL_MS = 5000;
/** The `jira:adminPage` key in manifest.yml. */
const SETTINGS_MODULE = 'settings-page';

const SEEN_BY: Record<OriginalsAccess, string> = {
  'project-admins': 'Only project admins can see the originals.',
  'jira-admins': 'Only Jira admins can see the originals.',
};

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
        <Text>{SEEN_BY[result.seenBy]}</Text>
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

function Off({
  canConfigure,
  onError,
}: { canConfigure: boolean; onError: (error: string) => void }) {
  const open = (
    <SectionMessageAction
      key="settings"
      onClick={() => {
        router
          .navigate({ target: 'module', moduleKey: SETTINGS_MODULE })
          .catch((e: unknown) => onError(message(e)));
      }}
    >
      Open settings
    </SectionMessageAction>
  );
  return (
    <SectionMessage
      appearance="information"
      title="nullpii is off for this project"
      actions={canConfigure ? [open] : []}
    >
      <Text>
        {canConfigure
          ? 'Issues here are not scanned. You can turn it on in the app settings.'
          : 'Issues here are not scanned. A Jira admin can turn it on.'}
      </Text>
    </SectionMessage>
  );
}

function Scan({ state }: { state: ScanState }) {
  const found = state.fields.reduce((n, f) => n + sum(f.counts), 0);
  const redacted = state.fields.reduce((n, f) => n + sum(f.redacted), 0);
  const title = [
    redacted > 0 ? `${redacted} redacted` : null,
    found > 0 ? `${found} found, not redacted` : null,
  ]
    .filter((t) => t !== null)
    .join(', ');
  return (
    <>
      {state.status === 'failed' ? (
        <SectionMessage appearance="error" title="The scan failed">
          <Text>{`The app stopped trying (${state.failure ?? 'error'}). Scan again to retry.`}</Text>
        </SectionMessage>
      ) : state.status === 'scanning' ? (
        <SectionMessage appearance="information" title="Scanning">
          <Text>Scanning this issue. This updates when the scan ends.</Text>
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
    </>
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
      .catch((e: unknown) => setError(message(e)));
  }, []);

  useEffect(load, []);
  useEffect(() => {
    if (state?.status !== 'scanning') return;
    const t = setTimeout(load, POLL_MS);
    return () => clearTimeout(t);
  }, [state, load]);

  if (error !== null) {
    return (
      <SectionMessage appearance="error" title="Something went wrong">
        <Text>{error}</Text>
      </SectionMessage>
    );
  }
  if (state === null) return <Spinner label="Loading" />;
  return (
    <Stack space="space.200">
      {state.status === 'off' ? (
        <Off canConfigure={state.canConfigure} onError={setError} />
      ) : (
        <Scan state={state} />
      )}
      <Inline space="space.100">
        {state.status !== 'off' && (
          <Button
            onClick={() => {
              invoke('rescan')
                .then(load)
                .catch((e: unknown) => setError(message(e)));
            }}
          >
            Scan again
          </Button>
        )}
        {state.hasOriginals &&
          (originals === null ? (
            <Button
              onClick={() => {
                invoke<RevealResult>('reveal')
                  .then((r) => setOriginals(bodyOf(r)))
                  .catch((e: unknown) => setError(message(e)));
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
