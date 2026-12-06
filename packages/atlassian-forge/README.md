# nullpii for Jira (Atlassian Forge)

Finds personal data and secrets in the summary and the description of Jira issues, inside Atlassian, and replaces each one in the issue itself with a placeholder such as `[PERSON]`, `[EMAIL]` or `[SECRET]`. The app keeps the replaced text in Forge's encrypted secret storage and shows it, from there, only to project admins. Jira's own copies are another matter: see [Known limits](#known-limits).

## How it works

1. An issue is created, or its summary or description changes: the app queues a scan. Scans of one issue run one at a time.
2. The scan runs the nullpii model on the text, inside the app's Forge function. Nothing leaves Atlassian.
3. If it finds anything, the app saves the current summary and description in secret storage (`kvs.setSecret`, one key per issue), reads the issue again, and rewrites it with the placeholders only if nobody changed it meanwhile. The description keeps its formatting: only text is replaced (text, expand titles, image alt texts). If Jira refuses the edit, or the edit fails while the issue is still as the scan read it, the saved originals are put back as they were; if the issue is gone by then, they are deleted.
4. The app's key-value store records what was replaced: counts per field and label, when, and the engine version. Never the values. The issue property `nullpii-findings` is a copy of that record for other tools; the app never reads it back, since anyone who can edit the issue can change it.
5. The issue panel shows the counts and the current text. "Show originals" returns the saved text only to a user with the *Administer projects* permission on the issue's project, checked on the server as that user (`GET /rest/api/3/mypermissions`).
6. The Rovo action "Read issue with personal data masked" masks anything added since the last redaction. It answers only for an issue the calling user can browse.
7. When an issue is deleted, the app deletes its saved originals and its record. Jira sends no issue events when a whole project is deleted, so the app notes, for each issue it scans, the project it is in; when a project is permanently deleted, the app checks each issue it noted there and deletes what it kept about the ones that are gone. A project moved to the trash keeps its issues, and the app keeps their originals until it is deleted for good.
8. A scan that fails three times, or that Jira refuses outright (400, 401, 403), is given up: the panel says so, with a short reason code, and "Scan again" tries again.

## Build

```sh
npm install
node scripts/package.mjs <model dir> out
```

`out/` is what Forge uploads (`app.package.path` in `manifest.yml`).

## Scopes

- `read:jira-work`, `write:jira-work`: read the issue, rewrite it, store the property, check the caller's permissions, receive the issue events.
- `storage:app`: the key-value store and secret storage.

## Known limits

Read these before relying on the app.

- **Jira's History tab keeps the original text, for everyone who can see the issue.** The app's own edit is an ordinary edit: Jira records the old and the new value in the issue's history. An app cannot remove or change history entries: the Jira REST API only reads them ([REST v3](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-changelog-get); the request to add it, [JRACLOUD-78612](https://jira.atlassian.com/browse/JRACLOUD-78612), is open). An organization admin with Atlassian Guard Premium can redact data from fields and history with Atlassian's own tool ([Redact sensitive data from Jira](https://support.atlassian.com/security-and-access-policies/docs/redact-sensitive-data-from-jira/)); Atlassian notes some history entries cannot be redacted, and then advises cloning the issue and deleting the original.
- **Notification emails keep the original text.** Jira emails the watchers when an issue is created, before the scan runs, and no app can recall an email. The app asks Jira not to email the watchers about its own edit (`notifyUsers=false`), but Jira grants that only to a caller that administers the project or Jira; otherwise the edit goes out with the usual email.
- **The first seconds.** Between the moment text is saved and the end of the scan (seconds; longer on a cold start), anyone reading the issue, Rovo included, sees the original.
- **What is not edited.** Mentions, smart links and cards, emoji, status lozenges, dates, the address of a link and every other field (comments, custom fields, attachments). A finding inside a mention stays, and the Rovo action masks it. When the app edits linked text, it removes that link (every link with the same address in the description), since the address may hold what was replaced.
- **Fields hidden from the edit screen.** Jira refuses an edit of a field that is not on the issue's edit screen, and only an app acting for a Jira admin may override that. Such an issue is not redacted; the panel then lists the findings as not redacted.
- **Long summaries.** Jira keeps a summary to 255 characters. When placeholders would make it longer, the summary is cut before the first placeholder that does not fit; the text cut off is in the saved originals.
- **Originals storage.** A secret holds at most 128 KiB ([Secret storage](https://developer.atlassian.com/platform/forge/runtime-reference/storage-api-secret/)); the app keeps up to 120 KiB per issue. When a new redaction does not fit, the oldest records are dropped, for good. A description whose originals cannot fit even as plain text (in practice, one full of control characters) is left as it is, findings listed as not redacted, while the summary is still redacted; if even the summary cannot be saved, nothing is.
- **Edits while a scan runs.** Before it writes, the app reads the issue again and does not write if anything in the summary or the description changed, formatting included; that edit queues its own scan. Jira has no conditional edit, so an edit in the moment between that read and the write can still be overwritten.
