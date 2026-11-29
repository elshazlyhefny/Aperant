# Delivery Metrics

The Delivery view shows two token measures for your project: **recorded tokens** reported by sessions, and **budget tokens** that count cache reads at 10%. It also shows how much session time your project recorded. The totals include work from any task with usable metrics in the selected period, but the per-completed-task averages count only completed tasks. Use a task's **Usage** tab to check what it contributed.

## Opening the view

Select a project, then choose **Delivery** in the sidebar (shortcut: `E`) to open **Delivery and token usage**. The **Period** selector offers **7 days**, **30 days** (the default), **90 days**, and **All time**. Click **Refresh** to reload the numbers for that period.

## Refreshing and switching periods

Every time you switch periods or click **Refresh**, Delivery checks each task's run metrics (`run_metrics.json`) and delivery timing (`delivery_timing.json`) files. It reuses the results from files that haven't changed since the last check without reading them again. It reads new files and rereads changed ones, including repaired or replaced files and files the background runner writes while the view is open. Each time, Delivery applies the selected period's cutoff and each task's current status, so the numbers are exactly the same as if it reread every file.

## What each card means

| Card | What it counts |
|------|----------------|
| **Tasks scanned** | Tasks selected by the period, including those with missing or unreadable records, except archived tasks and backlog or queued tasks with no metrics. |
| **Completed tasks** | Tasks selected by the period with status `done` or `pr_created` and a readable `run_metrics.json` with at least one usable session. |
| **Recorded tokens (input + output)** | Input plus output tokens from every recorded session of the included tasks, regardless of task status. |
| **Budget tokens (input + output, cache reads at 10%)** | The sum of the included tasks' budget tokens, calculated once per task. |
| **Total duration** | The sum of those session durations, not the elapsed time from the first session to the last. |
| **Avg recorded tokens per completed task** | Recorded tokens from completed tasks with usable metrics divided by the number of those tasks. |
| **Avg budget tokens per completed task** | Budget tokens from completed tasks with usable metrics divided by the number of those tasks. |
| **Avg duration per completed task** | Session duration from completed tasks with usable metrics divided by the number of those tasks. Shows `—` if there are none. |
| **Tasks in error status** | In-period tasks whose current status is `error`, with or without recorded sessions. |
| **Avg QA iterations** | The number of `qa_reviewer` sessions divided by the number of included tasks that had at least one, regardless of status. Shows `—` if none had one. |

If no task in the period has usable metrics, the token and duration cards show `—` rather than zero. The dashboard shows a **No recorded usage** message instead of the usage trend and breakdowns.

## How the period picks tasks

A period of N days uses a rolling cutoff of now minus N × 24 hours, not calendar days. A task's time is the start of its newest recorded session. If none of its sessions has a usable start time, Delivery uses the task's last update time. **All time** has no cutoff.

The cutoff applies to whole tasks, not to individual sessions. An included task brings all its recorded sessions, even those older than the cutoff. Switching from **7 days** to **30 days** can raise totals by adding tasks whose latest activity falls between the two cutoffs, along with all their sessions, including ones older than seven days. A task active within the last seven days already brings its older sessions into the **7 days** view.

Archived tasks are never counted. Backlog and queued tasks with no metrics are skipped, even if they were updated within the period.

## Which records count

For tasks in the period, Delivery handles missing and unreadable records this way:

| Record | How it counts |
|--------|---------------|
| Missing file or no valid sessions on a non-error task | **Tasks scanned** and the “without metrics” count, except for backlog and queued tasks. A `done` task with a missing file does not count as completed. |
| File cannot be read, is invalid JSON, or does not contain a JSON object with a `sessions` list | **Tasks scanned** and the “unreadable” count. If the task's status is `error`, it also counts under **Tasks in error status**. |
| Missing file or no valid sessions on an `error` task | **Tasks scanned** and **Tasks in error status**, but not the exclusion note. |

Missing or unreadable usage is excluded, not counted as zero. The note reports exclusions as “X tasks without metrics and Y with unreadable metrics were excluded.” An error task without a metrics file is an exception to the note: it still counts as an error task but contributes no usage. Delivery shows the empty state only when nothing is counted at all: no scanned tasks, error tasks, usable usage, or eligible delivery timing tasks.

## Recorded tokens and budget tokens

To get **recorded tokens**, add input and output. Cache reads are already part of input, so adding them would count them twice. Cache creation is not added separately either.

To get **budget tokens**, Delivery uses the shared [token budget formula](token-budgets.md#what-counts). It sums each task's session tokens, calculates and rounds its budget tokens once, then adds those per-task results. This makes each task's contribution equal the **Budget tokens** value on its **Usage** tab. Older records without cache-read data count their input at full weight, as on the **Usage** tab and in budget enforcement.

## Which tasks count toward the averages

Both token averages and the duration average divide by the number of completed tasks in the period. A task counts as completed if its status is `done` or `pr_created` and it has a readable `run_metrics.json` with at least one usable session. Error and in-progress tasks add neither their usage nor their task count to those averages. If no task meets the criteria, the averages show `—`.

## Tasks in error status

The count reflects each in-period task's current `error` status, not whether it ran any work. Its sessions, including any cache reads from failed sessions, contribute to both token totals and appear in the phase and model tables as recorded usage. They do not contribute to the per-completed-task averages or the trend. Its QA sessions, if any, still count toward **Avg QA iterations**.

The **Tasks currently in error status** list shows at most 50 tasks and displays “Showing X of Y tasks.” if it is truncated. Click a task to open it on the Kanban board.

## Worked example

Suppose four tasks fall within **30 days**: A (Add login page, `done`), B (Fix date picker, `pr_created`), C (Migrate settings, `error` after its planning session failed), and D (Rename env vars, `error` before any session, with no `run_metrics.json`).

| Task | Session | Input tokens | Output tokens | Duration | Budget tokens |
|------|---------|-------------:|--------------:|----------|--------------:|
| A | Planning | 40,000 (30,000 cache read) | 5,000 | 2m 0s | 18,000 |
| A | Coding | 120,000 (100,000 cache read) | 20,000 | 10m 0s | 50,000 |
| A | QA (`qa_reviewer`) | 30,000 | 3,000 | 3m 0s | 33,000 |
| B | Planning (older record, no cache data) | 20,000 | 2,000 | 1m 0s | 22,000 |
| B | Coding | 60,000 | 10,000 | 6m 0s | 70,000 |
| B | QA (`qa_reviewer`) | 10,000 | 1,000 | 1m 0s | 11,000 |
| C | Planning (failed) | 15,000 (12,000 cache read) | 1,000 | 1m 0s | 5,200 |

The session budget figures show the weighting. They add up to the per-task figures in this example, but Delivery rounds only once per task.

- **A:** 218,000 recorded tokens and 101,000 budget tokens in 15m 0s.
- **B:** 103,000 recorded tokens and 103,000 budget tokens in 8m 0s. The older planning record counts at full weight.
- **C:** 16,000 recorded tokens and 5,200 budget tokens in 1m 0s. The budget counts 3,000 uncached input, 1,000 output and 1,200 from cache reads.
- **D:** No recorded usage. That does not mean zero tokens.

The **30 days** cards show:

| Card | Result |
|------|--------|
| **Tasks scanned** | 4: A, B, C, and D |
| **Completed tasks** | 2: A and B |
| **Recorded tokens (input + output)** | 337,000 = 218,000 + 103,000 + 16,000 |
| **Budget tokens (input + output, cache reads at 10%)** | 209,200 = 101,000 + 103,000 + 5,200 |
| **Total duration** | 24m 0s = 15 min + 8 min + 1 min |
| **Avg recorded tokens per completed task** | 160,500 = (218,000 + 103,000) ÷ 2 |
| **Avg budget tokens per completed task** | 102,000 = (101,000 + 103,000) ÷ 2 |
| **Avg duration per completed task** | 11m 30s = (15 min + 8 min) ÷ 2 |
| **Tasks in error status** | 2: C (ran a session) and D (no sessions) |
| **Avg QA iterations** | 1 = 2 QA sessions ÷ 2 tasks with QA |

No exclusion note appears: a missing metrics file on an error task is expected. If C's only session started 10 days ago, A and B ran yesterday, and D was updated 3 days ago, **7 days** shows 3 tasks scanned, 321,000 recorded tokens, 204,000 budget tokens, and 1 task in error status (D). If only D were in the period, Delivery would show 1 task scanned, 1 task in error status with D listed, `—` for the token and duration cards, and the **No recorded usage** message.

## Reconciling with a task's Usage tab

Click a task under **Tasks currently in error status**. Delivery switches to the Kanban board and opens the task. If the task is not listed, open it directly from the Kanban board. Select the **Usage** tab to see **Run usage**.

The tab has no period filter. When Delivery counts a task's sessions, its share of **Recorded tokens** equals **Input tokens** plus **Output tokens** on the **Usage** tab. Its share of **Budget tokens** equals **Budget tokens (input + output, cache reads at 10%)** there. **Sessions** and **Wall time** match its contribution to Delivery's session counts and **Total duration**.

For example, C contributes 16,000 recorded tokens, 5,200 budget tokens, one session, and 1m 0s in **30 days**. Its **Usage** tab still shows the same values when Delivery is set to **7 days**, even though C no longer contributes to the project totals. A missing or unreadable file shows **No usage recorded yet**.

The **Usage** tab has **By agent type** and **Tool time**, which Delivery does not show. Delivery has **Usage by model**, which the task tab does not show.

## Trend and breakdowns

**Trend by day** groups completed tasks with usable metrics into one row per UTC date, using each task's newest session start (or last update if no start time is usable). It shows the number of completed tasks and their average recorded tokens per completed task for that date. The UTC date can differ from your local date near midnight. Error and in-progress tasks are not shown in the trend.

**Usage by phase** and **Usage by model** group sessions from included tasks of any status and sort by **Recorded (in + out)**, highest first. A missing phase shows as **Unknown**; a missing model shows as **unknown**. Neither these breakdowns nor the trend shows budget tokens.

## What these numbers are not

Both views read recorded tokens and durations from `run_metrics.json` in the main project's `.auto-claude/specs/<task>/` folder by default, not from the worktree. Neither token measure is a bill or an invoice estimate. They do not match provider invoices or the [usage monitor](usage-and-account-switching.md), which tracks account usage rather than task sessions. Time lost recovering from rate limits is not recorded separately.

The token budget is not a real-time hard cap. The guard checks before each model request and after each finished step, so a run can end slightly above its limit. Enforcement adds budget tokens rounded per session, so its running total can differ by a few tokens from the budget figure rounded once per task in Delivery and the **Usage** tab.
