# nullpii for Jira (Atlassian Forge)

Finds personal data and secrets in the summary and the description of Jira issues, inside Atlassian, and replaces each one in the issue itself with a placeholder such as `[PERSON]`, `[EMAIL]` or `[SECRET]`. The app keeps the replaced text in Forge's encrypted secret storage and shows it, from there, only to project admins (or, if a Jira admin chooses, only to Jira admins). Jira's own copies are another matter: see [Known limits](#known-limits).

## Setup

Nothing is edited after install: issues are scanned and rewritten only once a Jira admin turns scanning on. The app still gets Jira's issue events for every project, but scans only the chosen ones. Until then only the Rovo action scans issues, when someone calls it, and it edits nothing.

1. Open **Jira settings > Apps > nullpii for Jira**.
2. Read the notice at the top: new and edited issues, and any issue whose *Personal data and secrets* panel someone opens, are changed in place; the originals are kept encrypted in the app's storage; Jira's History tab still holds the old text; nothing leaves Atlassian.
3. Choose the projects (all, or a list), the kinds of data to replace, and who can see the originals (project admins of the issue's project, the default, or Jira admins only). Switch on **Scan and redact issues** and save.

The page and its calls are for Jira admins only, checked on the server as the calling user (`ADMINISTER`). In a project the app does not scan, the issue panel says "nullpii is off for this project" and offers Jira admins a way to the settings. Once scanning is on, existing issues are left alone until someone edits them or opens their *Personal data and secrets* panel. Turning scanning off stops new scans and edits; originals already kept stay, and can still be shown.

## How it works

1. In a project the app scans, an issue is created, its summary or description changes, or someone opens its *Personal data and secrets* panel while it has no current scan: the app queues a scan. Scans of one issue run one at a time. Each scan reads the settings again, so a scan queued before scanning was turned off edits nothing.
2. The scan runs the nullpii model on the text, inside the app's Forge function, and keeps the findings of the kinds the admin chose. Nothing leaves Atlassian. The settings are read again before the issue is edited, and a scan made with other kinds than the current ones counts as out of date.
3. If it finds anything, the app saves the current summary and description in secret storage (`kvs.setSecret`, one key per issue), reads the issue again, and rewrites it with the placeholders only if nobody changed it meanwhile. The description keeps its formatting: only text is replaced (text, expand titles, image alt texts). If Jira refuses the edit, or the edit fails while the issue is still as the scan read it, the saved originals are put back as they were; if Jira deleted the issue meanwhile, they are deleted.
4. The app's key-value store records what was replaced: counts per field and label, when, and the engine version. Never the values. The issue property `nullpii-findings` is a copy of that record for other tools; the app never reads it back, since anyone who can edit the issue can change it.
5. The issue panel shows the counts and the current text. "Show originals" returns the saved text only to a user with the *Administer projects* permission on the issue's project (or, if the settings say so, the *Administer Jira* global permission), checked on the server as that user (`GET /rest/api/3/mypermissions`).
6. The Rovo action "Read issue with personal data masked" masks anything of the chosen kinds added since the last redaction, in every project, since it edits nothing. It answers only for an issue the calling user can browse.
7. When Jira deletes an issue, the app deletes its saved originals and its record, and remembers the deletion for 7 days so that a scan still running cannot save them again. Only Jira's own deletion events count: an issue the app merely cannot find (Jira answers "not found") keeps its originals, since an issue security level hides a live issue the same way.
8. Jira sends no issue events when a whole project is deleted, so the app notes, for each issue it scans, the project it is in, and moves that note when the issue moves. When a project is permanently deleted, queued jobs go through the noted issues 50 at a time and check each one, at most 5 at once: an issue Jira no longer has is forgotten, and one that moved is noted under its new project. Jira may purge a deleted project's issues some time after the event, so one it still serves is checked again every 15 minutes, up to 8 times, then every 6 hours (a scheduled trigger, hourly) for the 7 days the app remembers the deletion. A check Jira answers with a rate limit (429) or a server error waits as long as Jira asks (`Retry-After`, at most 15 minutes) and tries again, up to 10 times; after that, or when it fails otherwise, it is left to the next 6-hourly pass. A project with nothing left to check gets no pass. A project moved to the trash keeps its issues, and the app keeps their originals until it is deleted for good.
9. Each scan of an issue's text is counted before it starts, so a scan the platform stops (timeout, memory) counts too. After three scans of the same text that did not finish, or a refusal no retry changes (400, 403), the app gives up on that text: the panel says so, with a short reason code (`stopped` for scans that never finished), and "Scan again" starts over. Any edit that changes the text (not only its formatting) is scanned anew. A scan given up before it could read the issue shows as failed until a later scan of the issue works, or "Scan again". A failure to copy the counts to the issue property does not fail the scan.

## Build

The app ships a smaller copy of the nullpii 0.5 model, so that it fits Forge's 100 MB limit: a smaller vocabulary and quantised weights, as [`nano-model.json`](nano-model.json)'s `build` sets them. It is published on Hugging Face as [`lBroth/nullpii-nano`](https://huggingface.co/lBroth/nullpii-nano), with its card ([`MODEL_CARD_NANO.md`](../../MODEL_CARD_NANO.md)); the release builds and uploads it (`release.yml`, jobs `nano-build` and `nano-publish`). To build it yourself, with Python 3.12:

```sh
pip install -r requirements-shrink.txt
python scripts/fetch_shrink_inputs.py <inputs dir>   # prints the three inputs' paths
python scripts/shrink_model.py <nullpii model dir> <Nemotron-PII train parquet> <wiki.train.raw> <out dir>
npm install
node scripts/package.mjs <out dir> out
```

`fetch_shrink_inputs.py` downloads, from Hugging Face: `lBroth/nullpii`'s `model.onnx`, `tokenizer.json`, `tokenizer_config.json` and `gliner_config.json`; `nvidia/Nemotron-PII`'s `data/train-00000-of-00001.parquet`; and `ggml-org/ci`'s `wikitext-2-raw-v1.zip` (WikiText-2 raw, CC-BY-SA-3.0, used only to choose vocabulary pieces), from which it takes `wiki.train.raw`.

[`nano-model.json`](nano-model.json) pins every input and every file built, by SHA-256. `shrink_model.py` checks the inputs, and fails when it builds other files than the pinned ones; `package.mjs` refuses a model directory whose files are not the pinned ones. With the locked versions the script always builds the same files on the same platform (`model.onnx` SHA-256 `e81a0614…`). `out/` is what Forge uploads (`app.package.path` in `manifest.yml`).

### Deploy

Production deploys go through the release workflow, never from a laptop. On a release tag (not a pre-release), `release.yml`'s `forge-deploy` job takes the model `nano-build` built and checked, builds the core from the tagged commit, runs `node scripts/package.mjs <model> out`, installs the Forge CLI from `deploy/package-lock.json` (every package locked by integrity hash, no install scripts), turns its usage analytics off and runs `forge deploy --non-interactive --environment production`. Its credentials, `FORGE_EMAIL` and `FORGE_API_TOKEN` (the Atlassian account that owns the app and an API token of that account, which the Forge CLI reads from the environment), are secrets of the GitHub environment `forge-production`, whose required reviewer is the owner: nothing deploys until he approves the job. A manual run of `release.yml` (Actions, Run workflow) runs `nano-build` alone, a dry run that checks a hosted runner builds the pinned files; it publishes and deploys nothing.

## Scopes

- `read:jira-work`, `write:jira-work`: read the issue, rewrite it, store the property, check the caller's permissions, list the projects for the settings page, receive the issue events.
- `storage:app`: the key-value store (the settings included) and secret storage.

## Known limits

Read these before relying on the app.

- **Picking only some kinds can make scans slower.** When `secret` is kept and another kind (other than IP or MAC addresses) is not, the engine reads the text a second time, for secrets, whenever the first pass found anything: about twice the model time in a local test.
- **Jira's History tab keeps the original text, for everyone who can see the issue.** The app's own edit is an ordinary edit: Jira records the old and the new value in the issue's history. An app cannot remove or change history entries: the Jira REST API only reads them ([REST v3](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-changelog-get); the request to add it, [JRACLOUD-78612](https://jira.atlassian.com/browse/JRACLOUD-78612), is open). An organization admin with Atlassian Guard Premium can redact data from fields and history with Atlassian's own tool ([Redact sensitive data from Jira](https://support.atlassian.com/security-and-access-policies/docs/redact-sensitive-data-from-jira/)); Atlassian notes some history entries cannot be redacted, and then advises cloning the issue and deleting the original.
- **Notification emails keep the original text.** Jira emails the watchers when an issue is created, before the scan runs, and no app can recall an email. The app asks Jira not to email the watchers about its own edit (`notifyUsers=false`), but Jira grants that only to a caller that administers the project or Jira; otherwise the edit goes out with the usual email.
- **The first seconds.** Between the moment text is saved and the end of the scan (seconds; longer on a cold start), anyone reading the issue, Rovo included, sees the original.
- **What is not edited.** Mentions, smart links and cards, emoji, status lozenges, dates, the address of a link and every other field (comments, custom fields, attachments). A finding inside a mention stays, and the Rovo action masks it. When the app edits linked text, it removes that link (every link with the same address in the description), since the address may hold what was replaced.
- **Issues of a deleted project that Jira keeps serving.** An issue Jira still serves 7 days after its project was deleted keeps its originals for good; the app stops checking it.
- **Moves the app does not hear of.** The app learns of a move from Jira's issue event. If that event never reaches it, its note keeps the old project, and the issue's originals are not cleared when the new project is deleted.
- **Issues hidden from the app.** An issue security level that leaves out the app hides the issue from it: Jira answers "not found", so the app can neither scan nor redact the issue, and keeps whatever originals it saved before.
- **Fields hidden from the edit screen.** Jira refuses an edit of a field that is not on the issue's edit screen, and only an app acting for a Jira admin may override that. Such an issue is not redacted; the panel then lists the findings as not redacted.
- **Long summaries.** Jira keeps a summary to 255 characters. When placeholders would make it longer, the summary is cut before the first placeholder that does not fit; the text cut off is in the saved originals.
- **Originals storage.** A secret holds at most 128 KiB ([Secret storage](https://developer.atlassian.com/platform/forge/runtime-reference/storage-api-secret/)); the app keeps up to 120 KiB per issue. When a new redaction does not fit, the oldest records are dropped, for good. A description whose originals cannot fit even as plain text (in practice, one full of control characters) is left as it is, findings listed as not redacted, while the summary is still redacted; if even the summary cannot be saved, nothing is.
- **Edits while a scan runs.** Before it writes, the app reads the issue again and does not write if anything in the summary or the description changed, formatting included; that edit queues its own scan. Jira has no conditional edit, so an edit in the moment between that read and the write can still be overwritten.
