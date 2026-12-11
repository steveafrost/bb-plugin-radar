Radar is a live panel of the pull requests and issues that need you. It reads **GitHub**, a **Delta** repo, and optional read-only **Gitstream history**, and stores nothing remotely: it queries your own `gh` and `dt` CLIs every 90 seconds, and `gs` for history.

## Lanes

A lane is a saved query across one or more hosts. The defaults are review requests, mentions, assigned items (minus parents of your sub-issues) and your open PRs. Results merge by last update. The rail icon counts unseen items.

- **Describe what to track** in plain words, such as "PRs from my team that touch billing, not drafts", and bb's AI drafts a lane.
- **Edit a lane** in a form with per-host sections, a live summary, chip inputs and Gitstream filters.
- **Views** in the title bar: **All**, **Issues**, **Pull requests** and **Reviews**. Each lane's category decides its view; Radar infers it from the query, or you pick it.

## Focus

Focus hides repos across every lane. Type it in words, such as "no billing". Point `areaRepo` at a monorepo, and its `//path` labels become areas.

## Hide one item

The eye-off action on a row hides that PR or issue from every lane, view and count, with a brief Undo. The toolbar's eye-off count lists hidden items. A hide lasts until you undo it, or the item is in no lane for 30 days.

## Review and triage threads

Every row can start a bb thread in the new-thread composer. Radar picks the project from the repo. Threads land in a **Reviews** section, and the row links to its thread.

Your own open PRs also get **Rebase** onto the base, after a confirm.

- GitHub rebases server-side.
- Delta cannot. Point Radar at a local checkout, and it runs a clean-only `git replay` in private refs against `origin` and pushes with a lease.
- Radar first re-checks on the host that you wrote the PR. Gitstream history is read-only.

- `radar-review` and `radar-triage` tell the agent how to read the item on each host and report. They never post, approve or edit until you say so.
- Radar can also invoke one installed skill (such as code review) in the opening message; pick it per kind in settings.
- **Auto Review** (off by default) starts that review thread when a PR newly appears in a review-requested lane on GitHub or Delta. It skips PRs already listed: **Review listed PRs** in the lane heading (or `bb radar auto-review --lane <id> --yes`) queues them once, after a confirm. Drafts wait until ready, and at most 3 threads start per refresh. Auto reviews run in BB's personal project with no checkout (the agent reads the PR with `gh` / `dt`), with their own skills and model in settings.

## Context from Slack

Point Radar at a Slack MCP endpoint. Radar then follows the public Slack threads that link your open GitHub issues and PRs and your open Delta PRs in Focus, and counts only messages from people. When a thread changes, bb's AI refreshes a short summary of decisions, owners, questions and next steps.

The Slack icon on a row lists each thread with its channel, author, replies and summary. A check badge means threads link the item; a cross means none were found.

Radar never updates issues by itself: hover a thread and click "Post to issue/PR" twice to add one comment with its context and link. It never searches private channels or DMs.

## CLI and agent skill

`bb radar` lists lanes and items, adds or edits lanes, sets focus, hides single items and queues auto reviews. The `radar` skill lets agents answer "what needs my review?".

## Requirements

- Sign in to GitHub with `gh`.
- For Delta, sign in with `dt` and set the host and repo in settings; Rebase also needs a checkout path.
- For Gitstream history, install `gs` and turn on its toggle.
- Lane and focus drafting needs bb's configured AI, or an OpenAI-compatible fallback (base URL, key env var name and model in settings). Without AI, Focus matches repo and area names.
