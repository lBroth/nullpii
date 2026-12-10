---
title: nullpii for Jira
description: Finds personal data and secrets in Jira issues and replaces them with placeholders, inside Atlassian.
---

:::: v-pre

# nullpii for Jira

Finds personal data and secrets in Jira issues and replaces them with placeholders like `[PERSON]`, `[EMAIL]` or `[SECRET]`. It runs inside Atlassian, so your issue text never leaves it. Free; its source code is under Apache-2.0.

- **Runs** inside Atlassian Forge, model included. It calls nothing outside Atlassian.
- **Scans** the summary and description of issues in the projects you pick. The Rovo action also masks any issue someone asks it about.
- **Keeps the originals** encrypted in Forge storage, in your site's region. By default, project admins can see them.

## Get started

1. A site admin installs the app from its installation link or, once it is listed, from the Atlassian Marketplace.
2. Nothing changes yet. Open **Settings** › **Apps** › **nullpii for Jira** and turn scanning on, for all projects or a few.
3. Pick which kinds of data to replace.

From now on, new and edited issues are scanned, and so is any issue whose panel someone opens. The **Personal data and secrets** panel on each issue shows what was replaced.

::: details Permissions
| Permission | Why |
|---|---|
| `read:jira-work` | Read issues, projects and permissions, get issue events. |
| `write:jira-work` | Put placeholders in the issue. |
| `storage:app` | Keep scan records and the encrypted originals. |
:::

## How it works

1. An issue is created or edited.
2. The model reads the text inside the app.
3. The app saves the text, encrypted, then puts placeholders in the issue. Formatting stays.
4. It keeps counts and positions, never the values.

The app also adds a Rovo action. It reads any issue the user can open, with personal data masked, and changes nothing. It works even when scanning is off. What is stored and for how long: [privacy policy](/jira/privacy).

## Good to know

- **Jira's History tab keeps the old text.** Apps can't change it. Only Atlassian Guard Premium [redaction](https://support.atlassian.com/security-and-access-policies/docs/redact-sensitive-data-from-jira/) can.
- **The first seconds.** Until the scan ends, readers and notification emails see the original.
- **Summary and description only.** Comments, custom fields and attachments are not scanned.
- **Not perfect.** It misses some values and masks some harmless text. See the [benchmark](/method).

::: details More limits
- Mentions, smart links, emoji, dates and link addresses are left as they are. Editing linked text removes the link.
- Issues the app can't see (security levels) are not scanned. Fields missing from the edit screen can't be changed.
- Jira allows 255 characters in a summary. A longer result is cut; the cut text is in the originals.
- Up to 120 KiB of originals per issue. When full, the oldest go first.
- If someone edits the issue at the exact moment the app saves, one edit can be lost.
:::

## Uninstall

- Issues keep their placeholders. Copy any original you need first (**Show originals**).
- The app's storage is locked at once and Atlassian [deletes it](https://developer.atlassian.com/platform/forge/storage-reference/hosted-storage-data-lifecycle/#app-uninstallation) later.
- Jira's History tab and the `nullpii-findings` issue property stay.

## More

[Privacy policy](/jira/privacy) · [Terms](/jira/terms) · [Support](/jira/support) · [Source code](https://github.com/lBroth/nullpii/tree/main/packages/atlassian-forge)

::::
