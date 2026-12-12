# Changelog

Notable changes to Radar, newest first. Source releases are tagged `vX.Y.Z`.

## 0.5.9 (2026-12-11)

### Changed

- **Settings page redesign.** Five grouped sections (**Sources**, **Reviews**, **AI & focus**, **Slack context**, **Refresh & advanced**) replace the flat 28-field Configuration card. Delta, Gitstream history, Auto Review and Slack context show their fields only while switched on. CLI paths, the Delta display name and the AI fallback sit under a collapsed **Advanced** disclosure. Intervals and the maximum age are dropdowns with a **Custom…** option, and the Auto Review model uses BB's model picker. Every control saves by itself and shows a refused value's reason beside it.
- Settings moved from `bb.settings` to plugin storage. The first start copies the saved values over once; nothing is lost. BB shows its old Configuration card until Radar is reloaded once.
- Delta and Slack context have their own switches (`deltaEnabled`, `slackEnabled`): off keeps the host, repo, endpoint and token command.

### Added

- `bb radar config [list | get <key> | set <key> <value> | unset <key>]` reads and changes every setting, with the same validation as the Settings page. It replaces `bb plugin config radar`, which has no keys any more.

## 0.5.8 (2026-12-10)

### Added

- **Auto Review** (setting `autoReview`, off by default). A GitHub or Delta PR that newly appears in a review-requested lane (`review-requested:`, `user-review-requested:` or `team-review-requested:`) starts the same review thread as the row's Review action. The row links to the thread; the panel does not navigate to it. The lane heading shows an **Auto review** chip, and `bb radar status` prints the lanes it covers.
- The backlog is never reviewed: PRs already listed when Auto Review is turned on, when a lane is added or edited, or on a first run with no stored state are only recorded. Drafts wait until they are ready. Hidden, Focus-filtered and already-reviewed PRs are skipped. At most 3 threads start per refresh, and a PR never gets a second thread, also after a plugin reload.
- An auto review always runs in BB's personal project with a personal workspace, never in the project matched to the repo. The agent reads the PR with `gh` / `dt` and has no checkout, so no worktree is prepared. Without a personal project the PR is skipped. The manual Review action still uses the project picked in the composer.
- `autoReviewSkills` sets the skills auto reviews use (comma-separated; empty = `reviewSkill`). `autoReviewModel` sets the model as `provider/model` with an optional reasoning level (empty = BB default); a malformed value is logged and ignored.
- A failed auto spawn does not fail the lane refresh. Radar tries it once more on the next refresh, on the BB default model, then drops it.
- **Review listed PRs**: a one-time action for the PRs already listed. While Auto Review is on, the heading tools of a review-requested lane show the button when a listed PR has no review thread. It asks "Start reviews for N listed PRs?" in the heading, then queues the lane's GitHub and Delta PRs that are not drafts, not hidden, not filtered out by Focus and have no thread. The first 3 start at once and the rest 3 per refresh, through the same path as any auto review. Turning Auto Review on still starts nothing by itself.
- The queue survives a refresh and a plugin reload, never starts a second thread for a PR, and drops a PR that leaves the lane, is hidden, becomes a draft or gets a manual review before its turn. Turning Auto Review off empties it. The lane chip reads **Auto review · N queued** and `bb radar status` prints the queued count. CLI: `bb radar auto-review --lane <id> --yes`.
- A row whose review thread was started by Auto Review shows a small **auto review** chip, and a queued row shows **review queued**.
- **Review listed PRs** never offers or queues a PR whose auto review already started, also after that thread is archived or deleted (which removes the row's link) and after a plugin reload. Radar records the start in its database next to the keys that stop new-arrival re-reviews, and the confirm count, the CLI preview and the CLI `--json` result read one list. With nothing to queue, the CLI says so and queues nothing. A PR whose spawn failed stays eligible, a second click while a batch starts queues nothing twice, and the row's Review button still starts a manual review.

### Fixed

- A plugin update, reload or source switch could leave Radar **degraded** (`service slack-context did not stop`), with the panel and `bb radar` gone until BB restarted. The `slack-context` and `poll` background services kept waiting after BB aborted them: the start delay and a running sweep or refresh did not watch the service signal, and the wait between runs missed an abort that came first. Both services now return at once on abort, and unload waits at most 3 seconds for a running refresh or sweep. The fault is also in 0.5.7 and earlier, so an update from those versions can still hit it once.

## 0.5.7 (2026-12-02)

### Changed

- Replaced the `badge.ts` content-script DOM observer and `/badge` poller with BB's native `navPanel` `experimental_useBadge` hook, backed by the new `radar_badge` RPC and realtime `radar-changed` updates (with reconnect reconciliation). Kept `GET /badge` for backwards compatibility.

## 0.5.6 (2026-11-24)

### Fixed

- The **Sources** settings section uses stable source IDs as row keys, so custom labels can match without collisions. When a source is off, the section shows its default name instead of a label from the last board refresh.
- The **Sources** setup instructions match BB’s settings layout and no longer point to fields below the section.

This version matches the Shopify Marketplace Radar 0.5.6 release.

## 0.5.5 (2026-11-19)

### Added

- AI overrides carry an optional reasoning level. Radar passes it to the BB completion call, and to the fallback endpoint as `reasoning_effort`.

### Changed

- Radar builds on Plugin SDK 0.6.132 and needs BB 0.49 or newer. The source repository continues to use `tsc` for typechecking.
- Mention scans fetch the item body and its comment collections in parallel. Radar scans up to four items at a time and applies the results in the original order.
- Slack thread summaries refresh with the same bounded concurrency as lane refreshes. Slack calls keep their spacing, so the rate limit does not change.

### Fixed

- The Focus token input and the "Describe what to track" box no longer submit when Enter confirms an IME composition.
- Zod schemas no longer use the deprecated `.finite()` and `.passthrough()`.
- A React hook dependency list no longer includes an unused callback.
