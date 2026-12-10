---
title: Privacy policy, nullpii for Jira
description: What nullpii for Jira does with your data. Nothing leaves Atlassian.
---

::: v-pre

# Privacy policy: nullpii for Jira

Effective date: 10 December 2026

This policy covers the Jira app **nullpii for Jira**, provided by Simone Bellano, Milan, Italy ("we"). Contact: [brothlittle@gmail.com](mailto:brothlittle@gmail.com).

## In short

- The app runs inside your Atlassian site. **Your data never leaves Atlassian.**
- **We never get** your issue text, the originals, or data about your users.
- No analytics, no tracking, no ads, no third parties.

## What the app uses

| Data | Why | Where it is kept |
|---|---|---|
| Summary and description of issues in the projects you turn on, and of issues the Rovo action reads. Jira's events for other projects carry the issue's summary and, for an edit, the changed text; the app ignores them and keeps only issue and project ids, to follow issues that move between projects. | To find and replace personal data and secrets | Only in memory, during the scan |
| The text before each replacement ("originals") | So the admins you choose can see it | Encrypted Forge storage, hosted by Atlassian in your site's region |
| Scan records: counts, positions, a hash of the text, time | To show findings and skip text already scanned | Forge storage, and the `nullpii-findings` issue property |
| Issue and project ids | To delete originals when Jira deletes the issue | Forge storage |
| Settings: on or off, the chosen project ids, the kinds of data, who can see originals | To scan what your Jira admin chose | Forge storage |
| The user's Jira permissions | To decide who can see originals, and who can open and change the settings | Checked with Jira, not kept |

The app does not read comments or attachments. It does not keep user names, emails or account ids.

## Who sees what

- **Project admins** see the originals of their project's issues. A Jira admin can limit this to Jira admins.
- **Anyone who can see an issue** sees the placeholders and Jira's History tab, which still has the old text ([limits](/jira/#good-to-know)).
- **We** see none of this. We only see the app's logs (below).

## Logs

Atlassian keeps logs of the app: issue keys and ids, counts, times and error codes. **Never issue text.** Atlassian shares them with us so we can fix problems. An admin can turn this off in Atlassian Administration › **Connected apps** › nullpii for Jira ([how](https://developer.atlassian.com/platform/forge/access-production-logs/)).

## Where data is stored

All of it is in Atlassian Forge, in the same region as your Jira site ([data residency](https://developer.atlassian.com/platform/forge/storage-reference/hosted-storage-data-lifecycle/#data-residency)). We use no other service.

## How long

- Originals and scan records: as long as the issue exists, up to 120 KiB of originals per issue (the oldest go first).
- When Jira deletes an issue or a project, the app deletes its data.
- Locks: up to 16 minutes. Deletion marks: 7 days.
- Retry counts and failure reasons: until the next good scan, or until the issue is deleted.
- **Uninstall:** the app's storage is locked at once, and Atlassian deletes it later ([how](https://developer.atlassian.com/platform/forge/storage-reference/hosted-storage-data-lifecycle/#app-uninstallation)). Placeholders stay in your issues.

## Your rights

Your organization owns the data and it stays in Atlassian. To delete it, delete the issue or uninstall the app. For personal data in your Jira, ask your Jira admin. For this policy, write to [brothlittle@gmail.com](mailto:brothlittle@gmail.com).

If you write to us on GitHub, GitHub's own privacy terms apply. Never post real personal data there.

## Changes

We post changes here and update the date above.

:::
