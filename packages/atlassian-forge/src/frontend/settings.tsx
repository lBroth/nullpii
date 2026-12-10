// SPDX-License-Identifier: Apache-2.0
// The admin page: turn scanning on, choose projects and kinds, and who sees the originals.

import { invoke } from '@forge/bridge';
import ForgeReconciler, {
  CheckboxGroup,
  Heading,
  Label,
  List,
  ListItem,
  LoadingButton,
  RadioGroup,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Text,
  Toggle,
} from '@forge/react';
import React, { useEffect, useState } from 'react';
import type { SaveResult, SettingsOption, SettingsPageData } from '../index.js';
import type { Kind, OriginalsAccess, Settings } from '../settings.js';
// Forge's UI bundler does not map a '.js' import to a '.ts' file: no extension here.
import { bodyOf, message } from './body';

const PROJECT_SCOPES = [
  { value: 'all', label: 'All projects' },
  { value: 'selected', label: 'Only the projects I choose' },
];

const ACCESS_OPTIONS = [
  { value: 'project-admins', label: "Project admins of the issue's project" },
  { value: 'jira-admins', label: 'Jira admins only' },
] satisfies { value: OriginalsAccess; label: string }[];

function Intro() {
  return (
    <SectionMessage appearance="information" title="What happens when scanning is on">
      <List type="unordered">
        <ListItem>
          In the projects you choose, new and edited issues, and any issue whose Personal data and
          secrets panel someone opens, are changed in place: personal data in the summary and
          description becomes a placeholder such as [PERSON].
        </ListItem>
        <ListItem>
          The original text is kept encrypted in the app's storage, for the people you choose below.
        </ListItem>
        <ListItem>Jira's History tab still holds the old text.</ListItem>
        <ListItem>Scans run inside Atlassian. Nothing leaves it.</ListItem>
      </List>
    </SectionMessage>
  );
}

function SettingsForm({ data }: { data: SettingsPageData }) {
  // A deleted project would otherwise be saved again unseen.
  const [draft, setDraft] = useState<Settings>(() => ({
    ...data.settings,
    projectIds: data.settings.projectIds.filter((id) => data.projects.some((p) => p.value === id)),
  }));
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<SaveResult | null>(null);
  const change = (patch: Partial<Settings>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setResult(null);
  };
  const save = () => {
    setSaving(true);
    invoke<SaveResult>('saveSettings', { ...draft })
      .then((r) => {
        const body = bodyOf(r);
        setResult(body);
        if ('settings' in body) setReplaced(true);
      })
      .catch((e: unknown) => setResult({ error: message(e) }))
      .finally(() => setSaving(false));
  };
  // A save replaces an unreadable record: the warning goes with it, for good.
  const [replaced, setReplaced] = useState(false);
  const unreadable = data.invalid && !replaced;
  return (
    <Stack space="space.300">
      {unreadable && (
        <SectionMessage appearance="warning" title="The saved settings could not be read">
          <Text>
            Scanning is stopped and only Jira admins can see originals. Check the settings below and
            save them to start again.
          </Text>
        </SectionMessage>
      )}
      <Stack space="space.050">
        <Label labelFor="enabled">Scan and redact issues</Label>
        <Toggle
          id="enabled"
          isChecked={draft.enabled}
          onChange={() => change({ enabled: !draft.enabled })}
        />
      </Stack>
      <Stack space="space.100">
        <Heading size="xsmall">Projects</Heading>
        <RadioGroup
          name="projects"
          options={PROJECT_SCOPES}
          value={draft.allProjects ? 'all' : 'selected'}
          onChange={(e) => change({ allProjects: e.target.value === 'all' })}
        />
        {!draft.allProjects && (
          <Select
            isMulti
            options={data.projects}
            value={data.projects.filter((p) => draft.projectIds.includes(p.value))}
            onChange={(chosen: readonly SettingsOption[] | null) =>
              change({ projectIds: (chosen ?? []).map((p) => p.value) })
            }
            placeholder="Choose projects"
          />
        )}
      </Stack>
      <Stack space="space.100">
        <Heading size="xsmall">What to replace</Heading>
        <CheckboxGroup
          name="kinds"
          options={[...data.kinds]}
          value={[...draft.kinds]}
          onChange={(values) => change({ kinds: values as Kind[] })}
        />
      </Stack>
      <Stack space="space.100">
        <Heading size="xsmall">Who can see the originals</Heading>
        <RadioGroup
          name="originals"
          options={ACCESS_OPTIONS}
          value={draft.originals}
          onChange={(e) => change({ originals: e.target.value as OriginalsAccess })}
        />
      </Stack>
      {result !== null &&
        ('error' in result ? (
          <SectionMessage appearance="error" title="Not saved">
            <Text>{result.error}</Text>
          </SectionMessage>
        ) : (
          <SectionMessage appearance="success" title="Saved">
            <Text>{result.settings.enabled ? 'Scanning is on.' : 'Scanning is off.'}</Text>
          </SectionMessage>
        ))}
      <LoadingButton appearance="primary" isLoading={saving} onClick={save}>
        Save
      </LoadingButton>
    </Stack>
  );
}

function App() {
  const [data, setData] = useState<SettingsPageData | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    invoke<SettingsPageData>('getSettings')
      .then((d) => setData(bodyOf(d)))
      .catch((e: unknown) => setError(message(e)));
  }, []);
  if (error !== null) {
    return (
      <SectionMessage appearance="error" title="Could not load the settings">
        <Text>{error}</Text>
      </SectionMessage>
    );
  }
  if (data === null) return <Spinner label="Loading" />;
  return (
    <Stack space="space.300">
      <Intro />
      <SettingsForm data={data} />
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
