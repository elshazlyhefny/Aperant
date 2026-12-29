# Per-Project Configuration

Besides the Settings screen, the app reads two files that belong to a single project:

- `.aperant.json` in the project root. It declares the base branch, which dependency folders task worktrees and terminal worktrees reuse, and the checks every task must pass.
- `.auto-claude/.env` inside the project. It holds integration keys, MCP server switches and memory settings.

## `.aperant.json`

The file is optional. A project without it behaves as before. Put it in the root of the main checkout.

```json
{
  "baseBranch": "zeenha",
  "linkDependencies": ["node_modules", "apps/desktop/node_modules"],
  "verifyCommands": [
    "cd apps/desktop && npm run typecheck",
    "cd apps/desktop && npm run test:changed",
    "cd apps/desktop && npm run lint:changed"
  ]
}
```

| Key | Type | Purpose |
|-----|------|---------|
| `disabledAreas` | array of objects | Parts of the project that are switched off. No idea or task is generated about them. See [Disabled areas](#disabled-areas). |
| `baseBranch` | string | Project default base branch for creating and merging task worktrees. |
| `linkDependencies` | array of strings | Folders, relative to the project root, that each task worktree and each terminal worktree gets as links to the main checkout's folders. |
| `verifyCommands` | array of strings | Shell commands that must pass before QA can approve a task. See [Verify commands](#verify-commands). |

A git worktree starts without gitignored folders such as `node_modules`. Linking the folders you list lets a task's agents run the project's tests without a full install per task. The same applies to terminal worktrees. Folders you do not list are left alone.

### Validation rules

- The file is read only from the main checkout, never from a task worktree. An agent's edit to its own copy therefore cannot change what gets linked. Do not "fix" this by reading the file from the worktree.
- `baseBranch` must match the safe-name pattern `^[\w][\w./-]*$`. A value that does not match is ignored.
- A `linkDependencies` entry is silently dropped if it is not a string, is empty, is an absolute path, contains a `..` segment, or resolves outside the project.
- A missing file, invalid JSON, or a value that is not a JSON object means defaults: no base branch and no links.
- A listed folder that does not exist in the main checkout is skipped.
- The link is a relative symlink, so it survives the project folder moving. On Windows it is a junction.
- If `.gitignore` does not already ignore the link, its path is added to the repository's `info/exclude` file, so an agent's `git add` does not commit it. The common `node_modules/` pattern matches directories only, not a link, which is why this is needed.
- Linking is safe to repeat on an existing worktree. A dangling link from an earlier run is replaced.

### Verify commands

Before each QA review, the app runs each `verifyCommands` entry from the repository root, in order. It runs them in a temporary checkout of the task's committed work merged with the latest base branch. The first failure counts as a rejection and sends the output to the QA fixer without a review. When they pass, the reviewer is told not to run them again.

After QA approves, the app fetches the base and merges it again. If the task commit, the merged files, the base commit and the commands are all the same as before the review, and the task worktree has no uncommitted changes, the earlier pass counts. Otherwise the commands run again, and a failure withdraws the approval. A project without `verifyCommands` skips this step, so an approval there rests on the QA review alone.

- **List fast checks of the changed files**: lint, type check and related tests. Leave full test suites to CI. The coder, the QA reviewer and the QA fixer are told to do the same. The exception is a project with no CI, where the QA reviewer runs each full suite once.
- **`APERANT_BASE_COMMIT`** is set for each command to the base commit the task was merged with. Use `git merge-base HEAD "$APERANT_BASE_COMMIT"` to find what the task changed. When an agent runs the same command itself the variable is not set, so fall back to the base branch.
- The base is merged without a commit. In that checkout `git diff HEAD` therefore shows the base's changes, not the task's.
- If any entry is not a non-empty string, the whole list is ignored.
- Each command has a 30 minute limit.

In this repository, `npm run lint:changed` and `npm run test:changed` (`apps/desktop/scripts/changed-checks.mjs`) are such commands. They check everything when a lockfile, `package.json` or a shared config changed, or when no base is found.

### Disabled areas

```json
"disabledAreas": [
  { "name": "Error reporting", "reason": "Our builds have no DSN.", "keywords": ["Sentry"], "paths": ["src/sentry.ts", "src/telemetry"] }
]
```

`name` is required, and so is at least one keyword or path. `paths` are files or folders relative to the project root. An invalid entry, keyword or path is ignored.

An item is about an area when its **title** contains a keyword as a whole word (upper or lower case), or when it lists files and **all** of them are inside the area's paths. A mention in the description, or one of the area's files among others, does not count.

- Ideation and roadmap agents are told about the areas. New ideas, new roadmap features and QA follow-ups that still match are dropped, and the log names the item and the area.
- Tasks you create yourself are never blocked, and neither are imported issues. Saved ideas and the roadmap features you planned are kept.

### Terminal worktrees

Terminal worktrees use the same linker as task worktrees. Only the folders listed in `linkDependencies` are linked, and the links are added to `info/exclude` when `.gitignore` does not cover them.

- There is no implicit `node_modules` link any more. A project that relied on it must add `node_modules`, and any nested folders such as `apps/desktop/node_modules`, to `linkDependencies` in `.aperant.json`.
- The old `dependency_locations` key in `project_index.json` is gone, and so are the venv recreate and copy strategies. Nothing ever wrote that key.
- The `.claude` folder is still linked into terminal worktrees automatically. It is not configured through `linkDependencies`.

### Precedence

A valid `baseBranch` replaces the project default, which is the main branch value in Settings. While `.aperant.json` declares one, changing the main branch in Settings has no effect on the project default. The declared value is applied again whenever the project is loaded or its settings are saved. Remove the key from `.aperant.json` to use the Settings value again.

An existing task keeps the base stored in its `task_metadata.json`. A PR target branch you choose takes priority over both the stored task base and the project default. See [Which base branch wins](#which-base-branch-wins).

### Which base branch wins

The desktop app uses one order for task operations and another for terminal worktrees, while headless runs use a third. The first match wins.

| Step | Desktop task operations | Terminal worktrees |
|------|-------------------------|--------------------|
| 1 | Target branch in the PR dialog, for PR creation and PR title suggestion only. An empty field sends no target. | Branch picked in the Create Worktree dialog. Its "project default" option sends no branch. |
| 2 | `baseBranch` in the task's `task_metadata.json`, usually in `<project>/.auto-claude/specs/<spec>/`. | Project default: the Settings main branch, replaced by a valid `.aperant.json` `baseBranch`. |
| 3 | Project default: the Settings main branch, replaced by a valid `.aperant.json` `baseBranch`. | `DEFAULT_BRANCH` in `.auto-claude/.env`. |
| 4 | Detected trunk: `main` if it exists, otherwise `master` if it exists. | Detected trunk: `main`, then `master`. |
| 5 | `main`. | Current branch (`git rev-parse --abbrev-ref HEAD`). |
| 6 | — | `main` if Git cannot determine the current branch. |

The PR handlers reject invalid target names. The task resolver trims the target, strips a leading `origin/`, and ignores invalid names. It never reads `DEFAULT_BRANCH`.

Task status, diff, merge, merge preview, and build start take no explicit target, so the stored task base wins when present. Terminal worktrees never read `task_metadata.json`; their base is resolved only at creation.

The task wizard's "project default" option records `DEFAULT_BRANCH` from the project's `.env` (normally `.auto-claude/.env`) in `task_metadata.json` when it is set. Otherwise it records the detected default: the `.aperant.json` `baseBranch` if that branch exists, then the first existing branch among `main`, `master`, `develop`, `dev`, and `trunk`, then the branch pointed to by `origin/HEAD` if available, then the first branch found. If no branch resolves, the wizard stores no base and the task follows the project default.

The wizard does not read the Settings main branch directly. The two defaults usually agree because picking a branch in project Settings writes both `settings.mainBranch` and `DEFAULT_BRANCH`.

Headless `cli.js` runs use their own order, documented under [Checking readiness before a run](CLI-USAGE.md#checking-readiness-before-a-run).

For example, if `.aperant.json` does not declare a `baseBranch`:

1. Set the project default to `release/1` in project Settings. Create task A with "project default" selected. The wizard writes `"baseBranch": "release/1"` to task A's `task_metadata.json`.
2. Change the default to `release/2` in project Settings. This updates both the Settings main branch and `DEFAULT_BRANCH`.
3. Task A's status, diff, merge, and merge preview still use `release/1` because the stored base comes before the project default. A PR from task A also targets `release/1` unless you enter another target branch in the PR dialog.
4. A new task created with "project default" records `release/2`. A new terminal worktree created with "project default" starts from `release/2`. A task with no stored `baseBranch`, such as an older or imported task, follows the project default and uses `release/2`.

> **Note:** If you change the project default to `release/2` only in `.aperant.json` and `.env` still has `DEFAULT_BRANCH=release/1`, new terminal worktrees use `release/2` with "project default" selected, but the task wizard still shows and records `release/1` for that option. Update or clear `DEFAULT_BRANCH` too, or check the branch name shown in the wizard's "project default" option.

### Troubleshooting

If a folder you expected is missing from a task or terminal worktree, the entry was most likely dropped or misspelled. Check that it is a relative path without `..`, that it matches the real folder name, and that the folder exists in the main checkout.

> **Warning:** Never run `npm install` or `npm ci` through a linked folder. The link points at the main checkout, so the command would change the shared dependencies of every task. If a task must change dependencies, remove the links in that worktree first, then run `npm ci` there.

## Known issues become tasks

QA can approve a task and still know about a smaller problem. The reviewer records each one in `qa_signoff.follow_ups` in the task's `implementation_plan.json`, and the desktop app adds them to the backlog, grouped as described in [What happens to QA follow-ups](human-review.md#what-happens-to-qa-follow-ups).

- The task is not started. It depends on the reviewed task, so it can start once that task is done.
- An issue that an existing task already describes is skipped, and reviewing the same task again does not add its issues twice.
- Filter the board by the "QA follow-up" source to see them.
- Headless `cli.js` runs record the follow-ups but do not create tasks from them.

## `.auto-claude/.env`

The file is at `<project>/<autoBuildPath>/.env`, normally `.auto-claude/.env`. The project must be initialized, because the Settings screen cannot read or write the file for a project that has no `autoBuildPath`.

You can edit the file by hand or from the project's Settings. Saving from the Settings UI regenerates the whole file from a fixed template. Values already in the file are kept, but a key that the template does not list is not carried over, so do not store unrelated variables here. Unset keys are written as commented lines such as `# DEFAULT_BRANCH=main`.

> **Note:** The app-wide task-outcome webhook is configured only in the app's own Settings. A project can suggest its own webhook URL in this file (see [Project webhook](#project-webhook)), but the suggestion is ignored until you approve it. Headless `cli.js run` uses its `--config` file or the `APERANT_WEBHOOK_URL` process environment variable instead, never a file in the repository. See [notifications-and-webhooks.md](notifications-and-webhooks.md).

The last column says whether the Settings UI also writes the key. Every key below is one the generator writes, so for each of them the answer is yes. No key is "file only".

### General

| Key | Purpose or example | Settings UI writes it |
|-----|--------------------|-----------------------|
| `AUTO_BUILD_MODEL` | Model override, for example `claude-opus-4-6` | Yes |
| `DEFAULT_BRANCH` | Fallback base branch for terminal worktrees, for example `main`, when the Settings main branch is unset. If this is unset too, terminal worktree creation looks for `main`, then `master`, then falls back to the current branch. The task wizard's "project default" option records this value as the new task's base when set. Status, diff, merge, and PR do not read it. Picking a branch in project Settings writes this key too. See [Which base branch wins](#which-base-branch-wins). | Yes |
| `ENABLE_FANCY_UI` | `true` or `false`. Only `false` turns the fancy UI off. | Yes |

### Linear

| Key | Purpose or example | Settings UI writes it |
|-----|--------------------|-----------------------|
| `LINEAR_API_KEY` | Linear API key. Setting it enables the integration. | Yes |
| `LINEAR_TEAM_ID` | Team to use | Yes |
| `LINEAR_PROJECT_ID` | Project to use | Yes |
| `LINEAR_REALTIME_SYNC` | `true` or `false` | Yes |

### GitHub

| Key | Purpose or example | Settings UI writes it |
|-----|--------------------|-----------------------|
| `GITHUB_TOKEN` | Access token. Setting it enables the integration. | Yes |
| `GITHUB_REPO` | `owner/repo` | Yes |
| `GITHUB_AUTO_SYNC` | `true` or `false` | Yes |

### GitLab

| Key | Purpose or example | Settings UI writes it |
|-----|--------------------|-----------------------|
| `GITLAB_ENABLED` | `true` or `false`. With a token present, the integration is on unless this is `false`. | Yes |
| `GITLAB_INSTANCE_URL` | `https://gitlab.com` or your own instance | Yes |
| `GITLAB_TOKEN` | Access token | Yes |
| `GITLAB_PROJECT` | `group/project` | Yes |
| `GITLAB_AUTO_SYNC` | `true` or `false` | Yes |

### Jira

| Key | Purpose or example | Settings UI writes it |
|-----|--------------------|-----------------------|
| `JIRA_ENABLED` | `true` or `false`. With `JIRA_API_TOKEN` present, the integration is on unless this is `false` (compared case-insensitively). When unset it is written as the commented line `# JIRA_ENABLED=true`. | Yes |
| `JIRA_SITE_URL` | `https://your-site.atlassian.net`. Only Atlassian Cloud hosts of the form `<name>.atlassian.net` are accepted. | Yes |
| `JIRA_EMAIL` | Atlassian account email, used with the token for Basic auth | Yes |
| `JIRA_API_TOKEN` | Atlassian API token. A secret, see [Secrets](#secrets). | Yes |
| `JIRA_PROJECT_KEY` | Default project key, for example `PROJ` | Yes |

These same keys are used for Jira write-back, which is off by default and controlled in the app settings. See [issue-writeback.md](issue-writeback.md).

### Bitbucket

| Key | Purpose or example | Settings UI writes it |
|-----|--------------------|-----------------------|
| `BITBUCKET_ENABLED` | `true` or `false`. With `BITBUCKET_TOKEN` present, the integration is on unless this is `false` (compared case-insensitively). When unset it is written as the commented line `# BITBUCKET_ENABLED=true`. | Yes |
| `BITBUCKET_USERNAME` | Bitbucket username, used with the token for Basic auth. `:` characters are removed. | Yes |
| `BITBUCKET_TOKEN` | Bitbucket access token. A secret, see [Secrets](#secrets). | Yes |
| `BITBUCKET_REPOSITORY` | `workspace/repo_slug`. Each side starts with a letter or digit and may contain letters, digits, `.`, `_` and `-`. At most 256 characters. | Yes |

Only Bitbucket Cloud (bitbucket.org, API `https://api.bitbucket.org/2.0`) is supported. Bitbucket Server and Data Center are not. The **Detect** button reads the `origin` remote and only matches bitbucket.org ssh and https remotes.

What works:

- The Bitbucket Pull Requests view lists pull requests, shows a pull request and its diff, and posts a comment.
- **Create PR** opens a pull request on Bitbucket Cloud. Bitbucket has no draft pull requests, so a draft only gets a `Draft:` title prefix. It is used only when `origin` is on bitbucket.org. See [Creating pull requests](creating-pull-requests.md).
- **PR feedback** sends failed Pipelines and unresolved comments to the task's agent. See [PR Follow-ups](pr-follow-ups.md).
- **AI review** of an open pull request, with the findings posted back to it. See [AI review](#ai-review).

#### AI review

1. In the Bitbucket Pull Requests view, select an open pull request and click **Start AI review**. Once a result exists the button reads **Re-run review**. The review is only available for open pull requests. Progress and logs show live.
2. Click **Cancel** to abort the run. The run ends with `Review cancelled`.
3. Starting a review on a pull request that is already being reviewed does not start a second one. The view reconnects to the one in progress (`Review is already in progress. Reconnecting to ongoing review...`). Runs are tracked per project and pull request.

The review is read-only. It reads the pull request's code through a detached git worktree of the pull request head, created under `.auto-claude/pr-review/` and removed when the review ends. The source branch or head commit is fetched, no branch is created and nothing in the worktree is pushable. It reuses the same review specialists and MCP session as the GitHub review, and like the GitHub and GitLab reviews it never changes the pull request or the repository. If the head cannot be fetched (for example a pull request from a fork, an unsafe branch name, or a failed fetch), the review reads the base branch files instead and the log shows a `WARNING` line. The review still judges changed code from the diff.

Where results and logs are stored:

- Result: `<project>/.auto-claude/bitbucket/pr/review_<id>.json`. It is snake_case JSON with the findings, summary, overall status, reviewed commit sha, `posted_finding_ids` and `posted_at`.
- Logs: `<project>/.auto-claude/bitbucket/pr/logs_<id>.json`.

`.auto-claude` is inside the repository folder and is local to the machine. It is gitignored in this repository. If your own `.gitignore` does not cover it, do not commit it. Re-running a review writes a fresh result file for that pull request.

What **Post selected findings to Bitbucket** sends:

1. A confirmation dialog opens. Nothing is posted until you confirm.
2. For each selected finding that has a file and a line number, and only if **Also post selected findings as inline comments** is ticked, one inline comment anchored to `file:line`. It holds the severity marker, the title, the description, an optional **Suggested fix**, and the footer `_Aperant PR Review_`.
3. Then exactly one summary comment titled `Aperant PR Review`, with the review summary and a `Findings (N)` list. Findings without a line number appear only in the summary.

If an inline comment fails, it is reported as `could not be placed` and its finding stays in the summary in full.

Findings are ordered by severity, unknown severities last:

| Severity | Marker |
|----------|--------|
| `critical` | 🔴 |
| `high` | 🟠 |
| `medium` | 🟡 |
| `low` | 🔵 |
| other | ⚪ |

Each comment is capped at 32768 characters (`MAX_COMMENT_LENGTH`). Inline comments are cut with a trailing `...`. The summary lists findings in severity order with full detail first. When it would exceed the cap, findings that no longer fit in full are listed as one compact line, and when even that does not fit they are dropped, lowest severity first, ending with the line `... N more findings omitted`. Findings posted inline appear as a compact line marked `posted as an inline comment`.

There is no double posting. After a successful post the finding ids are saved to `posted_finding_ids` in `review_<id>.json`. A later **Post** ignores those findings, and if every selected finding was already posted the post fails with `No unposted findings among the selection`. If the summary comment fails after inline comments were posted, those inline findings are still marked posted and the error names them.

Token permissions: posting needs a `BITBUCKET_TOKEN` that can create comments on pull requests, meaning pull request read and write access. A read-only token can run the review, which needs repository read for the fetch and pull request read for the diff, but **Post** fails with the Bitbucket error.

#### Troubleshooting

If **Post** fails with a permission error, the token lacks pull request write access. Create a token with pull request read and write access and update `BITBUCKET_TOKEN`.

If the Bitbucket Pull Requests view says Bitbucket is not configured, `getBitbucketConfig()` returned `null`. This happens when:

1. `BITBUCKET_ENABLED` is `false`.
2. `BITBUCKET_USERNAME`, `BITBUCKET_TOKEN` or `BITBUCKET_REPOSITORY` is missing, or empty after cleanup.
3. The repository does not match `workspace/repo_slug`.

The project also needs an `autoBuildPath` and an existing `.auto-claude/.env`. Requests time out after 30 seconds (`BITBUCKET_API_TIMEOUT_MS`).

### Azure DevOps

| Key | Purpose or example | Settings UI writes it |
|-----|--------------------|-----------------------|
| `AZURE_DEVOPS_ENABLED` | `true` or `false`. With `AZURE_DEVOPS_PAT` present, the integration is on unless this is `false` (compared case-insensitively). When unset it is written as the commented line `# AZURE_DEVOPS_ENABLED=true`. | Yes |
| `AZURE_DEVOPS_ORGANIZATION` | Organization name as it appears in the clone URL. Spaces are allowed, `/` is not. | Yes |
| `AZURE_DEVOPS_PROJECT` | Project name as it appears in the clone URL. Spaces are allowed, `/` is not. | Yes |
| `AZURE_DEVOPS_REPOSITORY` | Repository name as it appears in the clone URL. Spaces are allowed, `/` is not. | Yes |
| `AZURE_DEVOPS_PAT` | Personal access token. A secret, see [Secrets](#secrets). For pull requests, it needs the scopes Code (Read & write) and Build (Read). | Yes |

Azure Boards import and write-back use these same keys, with separate PAT scopes for work items.

Azure DevOps Services is supported, with `dev.azure.com` and legacy `{org}.visualstudio.com` remotes. Azure DevOps Server (on premises) is not. See the [integration capabilities table](README.md#integration-capabilities) for review, import and write-back support.

What works:

- **Detect** reads the `origin` remote and matches the five remote formats of Azure DevOps Services.
- **Create PR** opens a pull request on Azure DevOps. Drafts are real drafts. The description is capped at 4000 characters. Issue lines are worded without `#`, because Azure DevOps links `#123` to work items. See [Creating pull requests](creating-pull-requests.md).
- **PR feedback** sends failed build validations and active threads to the task's agent. See [PR Follow-ups](pr-follow-ups.md).
- **AI review** of an open pull request, with selected findings posted back to it. See [Azure DevOps AI review](#azure-devops-ai-review).
- [Import work items](#import-work-items-from-azure-boards) from Azure Boards as tasks.

#### Azure DevOps AI review

1. Open **Azure DevOps PRs** in the sidebar, select an open pull request and click **Start AI review**. Once a result exists, the button reads **Re-run review**. For other pull requests, the button is disabled (`AI review is only available for open pull requests`). Progress and logs update live.
2. Click **Cancel** to stop the review. The run ends with `Review cancelled`.
3. Starting a review on the same pull request while one is running reconnects to it: `Review is already in progress. Reconnecting to ongoing review...`

The review reads a detached Git worktree of the pull request head under `.auto-claude/pr-review/` and removes it when the run ends. The fetch uses the local repository's `origin` and configured Git credentials; Aperant does not pass `AZURE_DEVOPS_PAT` to Git. No branch is created, nothing is pushed, and running the review does not change the pull request. If the source branch name is unusable, the head SHA is invalid, the pull request is from a fork, or the fetch fails, the review reads the local base branch files and logs a `WARNING`. It still uses the pull request diff to review changed lines. Forks are not fetched, and no credentials are sent to their repositories.

Results and logs are stored locally:

- Result: `<project>/.auto-claude/azuredevops/pr/review_<id>.json`. The snake_case JSON includes `findings`, `summary`, `overall_status`, `reviewed_commit_sha`, `posted_finding_ids` and, after posting, `posted_at`.
- Logs: `<project>/.auto-claude/azuredevops/pr/logs_<id>.json`.

Do not commit `.auto-claude`. A successful re-run replaces the result for that pull request.

Running a review does not publish its results to Azure DevOps. To publish findings:

1. Tick the findings you want to share.
2. To add inline threads, tick **Also post selected findings as inline comments**.
3. Click **Post selected findings to Azure DevOps**, then click **Post** in the confirmation dialog.

Findings are posted to the pull request, not to an Azure Boards work item.

With the inline option on, Aperant first creates one active comment thread for each selected finding that has a file and a line number, anchored to that file and line. Each inline comment ends with `_Aperant PR Review_` unless truncated. Aperant then creates exactly one summary thread headed `Aperant PR Review`, with the review summary and a `Findings (N)` list. Findings without a line number appear only in the summary. Inline threads that fail are reported as `could not be placed`; their findings stay in full in the summary, subject to the length cap. Severity markers, ordering and the 32768-character cap work as described in the Bitbucket [AI review](#ai-review) section.

Posting skips findings already recorded in `posted_finding_ids`. If all selected findings were already posted, the error is `No unposted findings among the selection`.

If the summary thread fails after inline threads were posted, those threads stay on the pull request and their findings are marked posted. The error ends with `N inline comment(s) were already posted (findings: ...)`. Check the pull request before retrying and delete any stray threads in Azure DevOps if needed. A retry sends only findings not yet marked posted.

Listing pull requests, viewing the diff and running a review need a PAT with **Code (Read)** scope and an account with the repository **Read** permission. Posting creates pull request threads: use **Code (Read & write)** and make sure the account has the repository **Contribute to pull requests** permission. Without that scope or permission, **Post** fails with the Azure DevOps error, but the review can still run with read access. **Build (Read)** is for PR follow-ups, not AI review.

Sending reviewer feedback back to a task's agent is a separate workflow. See [PR Follow-ups](pr-follow-ups.md#azure-devops).

#### Import work items from Azure Boards

Import reads work items, so the PAT needs the Work Items (Read) scope. Write-back is off by default and needs Work Items (Read & write) instead. See [issue-writeback.md](issue-writeback.md). The connection check only reads the repository, so the PAT also needs Code (Read) for that check. A token that can read the repository but lacks the Work Items scope can still show **Connected to** the repository. The import window then shows an authorization error.

1. Open the project's **Settings > Azure DevOps**. Once connected, click **Import from Azure Boards**. The **Import Azure Boards work items** window opens.
2. Choose a query mode:
   - **Filter** (default): **Area path** matches the specified area and its child areas, for example `MyProject\Team`. The **States** and **Work item types** checkboxes are loaded from the project's work item types. Leaving all filters empty queries every work item in the project, most recently changed first.
   - **Saved query**: Select one of the project's saved queries. The list includes queries in folders up to two levels deep. The saved query's conditions and order apply, and the filter fields are ignored. Use a flat list query. Tree and direct-links queries return no items in this window.
3. Click **Run query**. Each row shows `#id`, title, state, type, assignee and tags. Items that match an existing task show an **Already imported** badge.
4. Select the work items and click **Import N work items** (**Import 1 work item** for a single selection). In the results list, arrow keys move, Space toggles selection, Ctrl+A selects all and Enter imports. The app fetches the current work item content from Azure DevOps at import time. Each imported work item becomes a task and spec creation starts right away.

A query lists at most 200 work items. The warning **Showing 200 of 200 work items. Narrow the query to see the rest.** uses a capped total, not the total number of matches. In **Filter** mode the warning appears whenever the query returns 200 items, even if exactly 200 match. In **Saved query** mode it appears when more than 200 match. The first 200 in the saved query's order are shown.

One import accepts at most 100 work items. Trying to import more fails with `Too many work items selected (max 100)`. On a full 200-row result, narrow the query or select a smaller batch instead of using **Select all**.

For example, in **Filter** mode set **Area path** to `Fabrikam\Payments`, select `New` and `Active` under **States** (or use `To Do`, depending on the process), and select `Bug` under **Work item types**. This limits the list to bugs in that area and its child areas in the selected states. If the list still has more than 100 items, use a more specific area path or fewer states to get a list you can import in one batch.

**Importing the same work item again**

A work item is **Already imported** if a task in the project's specs directory has a `task_metadata.json` with `sourceType` set to `azure_boards`, the same `azureBoardsWorkItemId`, and matching `azureBoardsOrganization` and `azureBoardsProject`. The organization and project are compared case-insensitively after trimming whitespace. Archived tasks count, but deleted tasks and tasks imported from a different organization or project do not.

If you click the import button with any **Already imported** items selected, the window shows **Some work items were already imported**:

- **Skip duplicates** imports only the other items. If every selected item is a duplicate, nothing is imported and the prompt closes.
- **Import anyway** creates a separate task for each selected work item, including a new task for each duplicate.

The import checks for duplicates again and skips them by default, even if no prompt appeared. The result shows **N work items imported** and, if the import itself found and skipped duplicates, **N duplicates skipped**. Items omitted at the prompt are not included in that count. Per-item errors appear as `Failed to import AB#<id>: ...`.

**Links to the original work item**

An imported task's description looks like this:

```markdown
# Fix duplicate payment entries

**Azure Boards Work Item:** [AB#123](https://dev.azure.com/fabrikam/Fabrikam/_workitems/edit/123)
**Type:** Bug
**State:** Active
**Area Path:** Fabrikam\Payments
**Tags:** payments, checkout

## Description

Retrying checkout can create a second payment entry.

## Acceptance Criteria

Retrying checkout leaves only one payment entry.
```

For a `Bug` without a description, the app uses the reproduction steps under `## Description` if they are available. `## Acceptance Criteria` is included when the work item has acceptance criteria.

The task's `task_metadata.json` records `sourceType` (`azure_boards`), `azureBoardsWorkItemId`, `azureBoardsUrl`, `azureBoardsOrganization` and `azureBoardsProject`. It sets `category` to `bug_fix` for `Bug` work items and `feature` otherwise. Click **AB#123** in the task detail to open the work item in Azure DevOps. Kanban search matches `AB#123`.

To post the task's outcome back to the work item, see [issue-writeback.md](issue-writeback.md).

#### Troubleshooting

- If the import window shows an authorization error while the connection says **Connected**, check that the PAT has the Work Items (Read) scope.
- If **Import from Azure Boards** is missing, make sure **Enable Azure DevOps Integration** is on and wait for the repository connection check to succeed.

If Azure DevOps is reported as not configured, `getAzureDevOpsConfig()` returned `null`. This happens when:

1. `AZURE_DEVOPS_ENABLED` is `false`.
2. `AZURE_DEVOPS_ORGANIZATION`, `AZURE_DEVOPS_PROJECT`, `AZURE_DEVOPS_REPOSITORY` or `AZURE_DEVOPS_PAT` is missing or invalid.

The project also needs an `autoBuildPath` and an existing env file. Requests time out after 30 seconds (`AZURE_DEVOPS_API_TIMEOUT_MS`). A pull request on a different repository than the configured one is refused.

### MCP servers

| Key | Purpose or example | Settings UI writes it |
|-----|--------------------|-----------------------|
| `CONTEXT7_ENABLED` | Documentation lookup. On unless set to `false`. | Yes |
| `ELECTRON_MCP_ENABLED` | Electron desktop automation for QA agents. Default off. It applies only to projects detected as Electron. | Yes |
| `CHROME_DEVTOOLS_MCP_ENABLED` | Chrome DevTools browser automation for QA agents. Default off. | Yes |
| `CHROME_DEVTOOLS_EXECUTABLE` | Absolute path of the Chrome to launch. Default is the installed Chrome. Needs approval, see [Approving project MCP servers](#approving-project-mcp-servers). | Yes |
| `CHROME_DEVTOOLS_SECURE_ORIGINS` | Comma-separated `http://` dev origins that the QA browser treats as secure contexts. Full Chrome only. | Yes |
| `CHROME_DEVTOOLS_WEBMCP` | Expose pages' WebMCP tools to QA agents. Needs Chrome 150 or later. Default off. | Yes |
| `CUSTOM_MCP_SERVERS` | JSON array of user-defined servers, for example `[{"id":"...","name":"...","type":"command|http",...}]`. Needs approval, see [Approving project MCP servers](#approving-project-mcp-servers). | Yes |

Per-agent overrides use the `AGENT_MCP_` prefix and are described in the next section.

### Approving project MCP servers

Some servers start a process or call a URL that the project's `.env` names. These need your approval before any agent can use them.

**What needs approval**

- Every entry in `CUSTOM_MCP_SERVERS`.
- A `CHROME_DEVTOOLS_EXECUTABLE` path. Relative paths are ignored.

Built-in switches such as `CONTEXT7_ENABLED` are not affected.

**Why**

The project `.env` can be committed. Without approval, a cloned repository could start any process on your machine. The MCP Overview page shows a warning when the `.env` is tracked by git.

**How to approve**

1. Open the **MCP Overview** page for the project.
2. Find the server marked **Not approved - will not run**.
3. Press **Approve**.
4. Check the command line or URL in the dialog.
5. Confirm.

Until you approve, the server is not started for any agent. Other states:

| What you see | Meaning |
|--------------|---------|
| **Cannot run: invalid definition** | The entry cannot be validated, so it cannot be approved. Fix it in `CUSTOM_MCP_SERVERS`. |
| Chrome warning with **Approve executable** | The `CHROME_DEVTOOLS_EXECUTABLE` path is not approved. |

> **Note:** Approval is checked again when you confirm. If the `.env` changed while the dialog was open, it is refused with a "changed since shown" message. Review the new definition and approve again.

**What cancels an approval**

An approval matches the `id`, `type`, `command`, `args` and `url` of the server, after `${VAR}` references are expanded. A change to any of them means you must approve again. This includes a changed value behind a `${VAR}` used in `args`.

These do not cancel it:

- `headers`. A rotated token needs no new approval, as long as `url` is unchanged.
- Display fields such as `name`.

Rules for `${VAR}`:

- It is expanded in `args` and `headers` only.
- The value comes from the same project `.env`, never from the process environment.
- A reference to a missing or empty variable drops the server. It is not listed at all.

Example: with `API_DIR=/srv/a` in the `.env`, the server below is approved. Changing it to `API_DIR=/srv/b` cancels the approval, because the expanded `args` differ. Changing a token used only in `headers` does not.

```json
{"id":"api","type":"command","command":"node","args":["${API_DIR}/server.js"]}
```

**Where approvals are stored**

In `<userData>/mcp-approvals.json`.

- It is outside the repo, because a hostile repo could pre-approve itself.
- It is outside `settings.json`, because renderer saves rewrite that file.
- It is keyed by the resolved project path. Moving the folder or cloning again means approving again.
- A missing or unreadable file means nothing is approved.

**Chrome**

Approval is for the exact path. If the path is not approved, the installed Chrome is used instead.

**Headless CLI**

Headless runs never approve anything and do not read the store. See [CLI-USAGE.md](CLI-USAGE.md).

### Project webhook

The generator writes these under the heading `# PROJECT TASK-OUTCOME WEBHOOK (OPTIONAL)`.

| Key | Purpose or example | Settings UI writes it |
|-----|--------------------|-----------------------|
| `WEBHOOK_ENABLED` | `true` or `false`. Only `false` turns the project webhook off. Written only when a URL is set. | Yes |
| `WEBHOOK_URL` | Address for this project's task-outcome messages, for example `https://hooks.example.com/...`. Needs approval, see [Approving a project webhook](#approving-a-project-webhook). | Yes |
| `WEBHOOK_FORMAT` | `auto`, `slack`, `teams` or `discord`. Body format for this project's messages. `auto` detects it from the URL. Safe to commit, and not part of the URL approval. | Yes |
| `WEBHOOK_EVENT_REVIEW_READY` | `true` or `false`. Send the review ready event. | Yes |
| `WEBHOOK_EVENT_FAILED` | `true` or `false`. Send the task failed event. | Yes |
| `WEBHOOK_EVENT_BLOCKED` | `true` or `false`. Send the task blocked event. | Yes |
| `WEBHOOK_EVENT_PR_OPENED` | `true` or `false`. Send the PR opened event. | Yes |

### Approving a project webhook

A `WEBHOOK_URL` in a committed `.env` could send your task data to an address the repository chose. So it is ignored until you approve it. An unapproved project URL falls back to the app-wide webhook.

**How to approve**

1. Open the project's **Settings > Webhook** page. It shows the full URL.
2. Check the URL.
3. Press **Approve**.

**Rules**

- Approval is for the destination only. It matches the exact URL. Any change to it needs a new approval.
- The optional [project signing secret](notifications-and-webhooks.md#project-webhook-secret) is a separate local credential tied to this project and its approved URL. The old secret does not apply to a changed URL. Generate a new one after approval if you want to sign for the new URL.
- A URL you type on that page is approved when you save. A URL that is already in the file is not approved until you press **Approve**.
- Project URLs must use `https`. Loopback addresses and `http` are refused for project URLs.
- Approvals are stored in `<userData>/webhook-approvals.json`, outside the repo, because a hostile repo could pre-approve itself.
- A missing or corrupt file means nothing is approved (fail closed).
- A URL saved in the file before this rule existed needs one approval.

Approval is checked again when you confirm. If the URL changed while you were looking at it, it is refused with a "changed since shown" message.

### Memory and embeddings

Embeddings are optional, and keyword search works without them.

| Key | Purpose or example | Settings UI writes it |
|-----|--------------------|-----------------------|
| `GRAPHITI_ENABLED` | Turns the memory system on | Yes |
| `GRAPHITI_EMBEDDER_PROVIDER` | `openai`, `voyage`, `azure_openai`, `ollama` or `google` | Yes |
| `GRAPHITI_DATABASE` | Database name, for example `auto_claude_memory` | Yes |
| `GRAPHITI_DB_PATH` | Database location, for example `~/.auto-claude/memories` | Yes |
| `OPENAI_API_KEY` | OpenAI embeddings key. If unset, the Settings screen falls back to the global OpenAI key. | Yes |
| `OPENAI_EMBEDDING_MODEL` | For example `text-embedding-3-small` | Yes |
| `AZURE_OPENAI_API_KEY` | Azure OpenAI key | Yes |
| `AZURE_OPENAI_BASE_URL` | Azure OpenAI endpoint | Yes |
| `AZURE_OPENAI_EMBEDDING_DEPLOYMENT` | Embedding deployment name | Yes |
| `VOYAGE_API_KEY` | Voyage AI key | Yes |
| `VOYAGE_EMBEDDING_MODEL` | For example `voyage-3` | Yes |
| `GOOGLE_API_KEY` | Google AI key | Yes |
| `GOOGLE_EMBEDDING_MODEL` | For example `text-embedding-004` | Yes |
| `OLLAMA_BASE_URL` | For example `http://localhost:11434` | Yes |
| `OLLAMA_EMBEDDING_MODEL` | For example `embeddinggemma` | Yes |
| `OLLAMA_EMBEDDING_DIM` | For example `768` | Yes |

## Per-agent MCP overrides

You can add MCP servers to a specific agent, or remove them from it, with two keys per agent:

```
AGENT_MCP_<agent>_ADD=server1,server2
AGENT_MCP_<agent>_REMOVE=server1,server2
```

`<agent>` is an agent type from the app's agent configuration, such as `planner`, `coder`, `qa_reviewer` or `qa_fixer`. For example, to give the coder the Chrome DevTools server and take Context7 away from the QA reviewer:

```
AGENT_MCP_coder_ADD=chrome-devtools
AGENT_MCP_qa_reviewer_REMOVE=context7
```

Rules:

- Values are comma-separated server names. Spaces around names are trimmed and empty items are ignored.
- Recognized names are `context7`, `memory` (also `graphiti` and `graphiti-memory`), `electron`, and `chrome-devtools` (also `chrome`). Matching is case-insensitive.
- The id of a server defined in `CUSTOM_MCP_SERVERS` is also accepted, as written.
- A name that is not recognized is ignored.
- `ADD` skips servers the agent already has.
- `REMOVE` runs after `ADD`, so a server named in both ends up removed.
- Saving from the Settings UI replaces every `AGENT_MCP_*` line with the overrides it holds.

## Secrets

`.auto-claude/.env` can hold API keys and tokens, such as `AZURE_DEVOPS_PAT`, `BITBUCKET_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN`, `JIRA_API_TOKEN`, `LINEAR_API_KEY` and the embedding provider keys. Do not commit it to version control.
