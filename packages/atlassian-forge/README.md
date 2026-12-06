# nullpii for Jira (Atlassian Forge)

Finds personal data and secrets in the summary and the description of Jira issues, inside Atlassian, and replaces each one in the issue itself with a placeholder such as `[PERSON]`, `[EMAIL]` or `[SECRET]`. The originals are kept in Forge's encrypted secret storage, and only project admins can see them.

## How it works

1. An issue is created, or its summary or description changes: the app queues a scan.
2. The scan runs the nullpii model on the text, inside the app's Forge function. Nothing leaves Atlassian.
3. If it finds anything, the app saves the current summary and description in secret storage (`kvs.setSecret`, one key per issue), then rewrites the issue with the placeholders. The description keeps its formatting: only the text is replaced.
4. The issue property `nullpii-findings` records what was replaced: counts per field and label, when, and the engine version. Never the values.
5. The issue panel shows the counts and the current text. "Show originals" returns the saved text only to a user with the *Administer projects* permission on the issue's project, checked on the server as that user (`GET /rest/api/3/mypermissions`).
6. The Rovo action "Read issue with personal data masked" still masks anything added since the last redaction.

## Build

```sh
npm install
node scripts/package.mjs <model dir> out
```

`out/` is what Forge uploads (`app.package.path` in `manifest.yml`).

## Scopes

- `read:jira-work`, `write:jira-work`: read the issue, rewrite it, store the property, check the caller's permission.
- `storage:app`: secret storage for the originals.

## Known limits

Read these before relying on the app.

- **Jira's History tab keeps the original text.** The app's own edit is an ordinary edit: Jira records the old and the new value in the issue's history. An app cannot remove or change history entries: the Jira REST API only reads them ([REST v3](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-changelog-get); the request to add it, [JRACLOUD-78612](https://jira.atlassian.com/browse/JRACLOUD-78612), is open). An organization admin with Atlassian Guard Premium can redact data from fields and history with Atlassian's own tool ([Redact sensitive data from Jira](https://support.atlassian.com/security-and-access-policies/docs/redact-sensitive-data-from-jira/)); Atlassian notes some history entries cannot be redacted, and then advises cloning the issue and deleting the original.
- **Notification emails keep the original text.** Jira emails the watchers when an issue is created, before the scan runs, and no app can recall an email. The app asks Jira not to email the watchers about its own edit (`notifyUsers=false`), but Jira grants that only to a caller that administers the project or Jira; otherwise the edit goes out with the usual email.
- **The first seconds.** Between the moment text is saved and the end of the scan (seconds; longer on a cold start), anyone reading the issue, Rovo included, sees the original.
- **What is not edited.** Only the text of the summary and the description. Mentions, smart links, emoji, the address of a link and every other field (comments, custom fields, attachments) are left as they are; a finding inside a mention stays, and the Rovo action masks it.
- **Originals storage.** A secret holds at most 128 KiB ([Secret storage](https://developer.atlassian.com/platform/forge/runtime-reference/storage-api-secret/)); the app keeps up to 120 KiB per issue. When a new redaction does not fit, the oldest records are dropped, for good. A description whose originals cannot fit even as plain text is not redacted (the panel then shows the findings).
- **Edits while a scan runs.** Before it writes, the app reads the issue again and does not write if the text changed; that edit queues its own scan. Jira has no conditional edit, so an edit in the moment between that read and the write can still be overwritten.
