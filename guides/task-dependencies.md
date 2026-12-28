# Task Dependencies

A task can depend on other tasks. A queued task with dependencies is held in the Queue until every task it depends on is finished. The queue then starts it like any other queued task.

## Adding and removing dependencies

You can change a task's dependencies in three places:

- **Task form.** When you create a task, use the "Depends on" picker to search for tasks and add them.
- **Edit dialog.** Open the task's edit dialog and change the "Depends on" list.
- **Detail view.** The task's detail view shows its dependencies. You can add or remove them there.

Each added dependency shows a remove button. Removing the last one leaves the task with "No dependencies".

### Rejected on save

A save is rejected, with an error message, in these cases:

- **Self dependency.** A task cannot depend on itself.
- **Circular dependency.** If A depends on B and B depends on A, directly or through a longer chain, the save fails and the message shows the cycle path.
- **Unknown task.** One of the selected tasks no longer exists.

## How the queue treats a held task

The queue does not stop at a held task. It skips it and starts the next eligible queued task, oldest first. A held task is not treated as a failed start. It is started later, once its dependencies are finished.

## The three states

| State | Meaning | What you see |
|-------|---------|--------------|
| **Ready** | No dependencies, or all of them are finished. | No badge. The queue can start the task. |
| **Waiting** | At least one dependency is not finished yet, and none of them is failed, missing or archived. | "Waiting for *title*", with " +N more" when there are several. |
| **Blocked** | A dependency has failed, no longer exists, or is archived. It will not become finished by itself. | "Held: *title* failed" or "Held: dependency missing". |

Each blocking dependency also shows a reason: "Not finished yet", "PR not merged yet", "Failed", "Task no longer exists" or "Archived".

A blocked task shows this hint: "This task stays held until you remove the dependency, retry the failed task, or move this task."

## When is a dependency finished?

**A dependency is finished only when its task is in Done.** Nothing else counts.

| Dependency's state | Finished? | Notes |
|--------------------|-----------|-------|
| Done | Yes | |
| PR Created | No | While the PR is open, the dependents stay held, with the reason "PR not merged yet". The code is not on the base branch yet. |
| Human Review (even "completed") | No | |
| AI Review | No | |
| Failed | No | The dependents are held and labelled "Held: *title* failed". |
| Deleted | No | The dependents are held, labelled "Held: dependency missing". |
| Archived | No | The dependents are held, with the reason "Archived". |

### Tasks that land through a pull request

A task that lands through a pull request stays in **PR Created** while the PR is open. Aperant checks a minute after it starts and then every 15 minutes, and moves the task to Done when either holds:

- its GitHub pull request is merged, or
- its branch reached the base branch another way, for example inside one batch pull request for many tasks. This also covers tasks in Human Review with the reason Completed that never had a pull request. A task with uncommitted changes in its worktree is left alone.

A branch that was squashed or fast-forwarded without its own pull request cannot be recognised. Move that task to Done yourself.

This works for GitHub. A task whose pull request is on GitLab, Bitbucket or Azure DevOps goes to Done as soon as the request is opened, so its dependents can start before the merge.

The code is in `apps/desktop/src/main/merged-task-sync.ts`.

### Failed dependencies

A failed dependency leaves its dependents held and labelled. They stay held until you do one of these:

- retry the dependency,
- remove the dependency from the dependent task, or
- move the dependent task.

## When the plan finds a dependency

The planner can find that a task needs another task's code, even though nobody set a dependency. It then lists that task in `blocked_by` in `implementation_plan.json`:

```json
"blocked_by": [{ "spec_id": "506-other-task", "reason": "adds the method this plan calls" }]
```

The build stops before coding while a listed task is not Done. The task shows as failed, with a message that names the task to merge. Merge it, mark it Done and start the stopped task again. If the task's branch has no commits yet, it is first moved up to the latest base branch, so it has the merged code.

This check runs on every start, also when you start the task by hand. To build anyway, remove the `blocked_by` entry from the plan in the task's worktree. An entry whose spec folder does not exist is ignored.

The code is in `apps/desktop/src/main/ai/orchestration/plan-blockers.ts`.

## Explicit moves are not blocked

Dependencies only gate the automatic start from the queue. If you drag a held task straight to In Progress, that is an explicit action by you, and it is not blocked by its dependencies. (A running task that changes the same files does send it to the Queue, see [Running tasks that change the same files](#running-tasks-that-change-the-same-files).)

## Planned file overlap warnings

A warning appears when tasks in the same project plan to change the same files. Two such tasks that run at the same time are likely to cause merge conflicts later. The warning itself is advisory, but the queue does not start a task next to a *running* task that changes the same files, see [Running tasks that change the same files](#running-tasks-that-change-the-same-files).

### Which tasks are compared

Only tasks in the same project are compared with each other.

| Task state | Compared? |
|------------|-----------|
| Backlog | Yes |
| Queue | Yes |
| In Progress | Yes |
| AI Review | Yes |
| Human Review | Yes |
| Done | No |
| PR Created | No |
| Failed | No |
| Archived (any state) | No |

### Where planned files come from

Planned files come from the task's implementation plan. For each subtask, the list is the union of its `files_to_modify` and `files_to_create`. Blank entries and entries that are not text are ignored. The task's list is the deduplicated union over all its subtasks.

A task created from an idea also has the idea's affected files (`metadata.affectedFiles`), and those are added to the list. They are known before the task is planned. A trailing note such as ` (new)` or a line suffix such as `:12-30` is removed. Entries that do not name one file, such as folders and `*` patterns, are ignored.

Paths are normalized before they are compared: surrounding spaces are trimmed, `\` becomes `/`, and a leading `./` is removed. After that, two files match only when the paths are exactly equal:

- No case folding.
- No folder or wildcard matching.
- `../` and absolute paths are not resolved.

The list is only as good as the plan. Plans are written by an AI, so they can miss files or list extra ones. Plan files are created when the planner runs, so a task that has not been planned yet has only the files its idea named, or none.

A task created from QA follow-ups has the files its follow-ups name in `metadata.affectedFiles`.

### Unknown planned files

A task whose plan and idea name no file has unknown planned files. The detail view says "Planned files are unknown because neither the plan nor the idea names a file."

An unknown task never overlaps with anything, in either direction, so the warning only fires on real evidence, and unknown files never keep a task in the queue. **No warning is not a guarantee that there will be no conflict.**

### What you see

- **On the card.** A warning badge shows "Overlaps with *title*", or "Overlaps with *title* +N" when several tasks overlap. Hovering shows "*title*: N shared file(s)" for each task. The badge is hidden for Done and archived tasks.
- **In the detail view.** The box "Planned files overlap with another task" lists each other task with its shared files (sorted alphabetically, in a scrollable list) and a "Wait for *title*" button.
- **Without overlap.** The detail view says "No planned file overlap with other active tasks was found."

### Running tasks that change the same files

A task does not start while a running task in the same project changes one of its files. Running means In Progress, or AI Review with an agent at work.

- The queue skips the task and starts the next eligible one. It checks again each time a slot frees. Two tasks that share a file are never started in the same pass.
- If you start the task by hand or drag it to In Progress, it goes to Queue instead, with the same message as a held task.
- The card shows "Waiting for a running task", and the detail view names the task it waits for.
- Restarting a stuck In Progress task is always allowed.

To start the task anyway, open it and press "Stop waiting". The choice is saved on the task (`metadata.allowFileOverlap`) until you press "Wait for *title*" on it.

The check runs only when a task starts. If a running task is planned later and its plan adds a file that another running task also changes, both keep running.

### Finished tasks that are not merged yet

A queued task also waits while a finished task that changed one of its files is not merged. It would start from a base without that work, and the two would conflict at the merge. Finished means Human Review with the reason completed or QA rejected, or PR Created. The wait ends when that task is Done or archived.

- Guides (`.md`, `.mdx`, `.rst`, `.txt`), translation files and lockfiles do not count here. Many tasks change them, and they are easy to merge.
- The queue starts the next eligible task instead, so only the overlapping task waits.
- The card shows "Waiting for a merge", and the detail view names the task it waits for.
- Starting the task by hand or dragging it to In Progress is not blocked. "Stop waiting" lets the queue start it.
- The headless daemon follows the same rule.

### Waiting for the other task

"Wait for *title*" does **not** add an entry to the task's "Depends on" list or to `metadata.taskDependencies`. It sets a separate hold, `metadata.holdUntilTaskId`, on the task. A task has one such blocker at a time. The hold shows as the "Waiting for *title*" badge on the card and in the detail view, which also has a "Stop waiting" button. The "Wait for" button is shown only while no hold is active.

While the hold is active:

- The queue skips the task, like a held dependency, and starts the next eligible one.
- If you start the task by hand or drag it to In Progress, it goes to Queue instead, with the message "Task "*title*" is held in the queue until the overlapping task finishes."
- The task starts once the hold ends.

"Stop waiting" ends the hold and also lets the task start next to a running task that changes the same files.

### When the hold ends

The hold ends when the other task:

- reaches Human Review, Done or PR Created, or
- is deleted or archived.

> **This differs from task dependencies.** A dependency is finished only in Done. A hold ends earlier, at Human Review, because the question here is whether the other task has finished writing code, not whether it has landed on the base branch.

If the other task fails, the hold stays active, because Failed is not one of the finishing states. Click "Stop waiting", or move the other task on.

### The merge step is the final check

Two overlapping tasks can still run at the same time, for example when a file was unknown at the start or you pressed "Stop waiting". The merge step still detects and resolves conflicts (`apps/desktop/src/main/ai/merge/conflict-detector.ts`), and that is the final check. The warning and the queue only help you avoid conflicts early.

## Tasks that continue on their own

The desktop app resumes these tasks before it starts queued ones, within the same parallel limit:

- Tasks that were In Progress or in AI Review when the app closed. They continue at the next start of the app.
- Tasks that paused or failed because no account had capacity. They continue when an account is usable again. A task that keeps pausing is tried again after 2, 4, 8 and up to 60 minutes, 12 times at most (3 for a failed one), and then waits for you.

A task you stopped, or one that waits for your review, your decision or a higher token budget, is never resumed. The code is in `apps/desktop/src/main/task-queue-manager.ts` (`nextResumable`). The headless daemon has its own recovery.

## `taskDependencies` and `dependencies`

Task metadata has two separate fields:

- `metadata.taskDependencies` holds the task ids described in this guide. It is the only field that holds a task back.
- `metadata.dependencies` is free text that roadmap features carry over, such as a description of what a feature needs. It is shown for information and has no effect on the queue.

## Keeping the code and this guide in sync

The rules are implemented once, in `apps/desktop/src/shared/utils/task-dependencies.ts`. The main process (queue and save validation) and the renderer (picker and badges) both use it. If you change what counts as finished, update this guide too.

The overlap rules live in `apps/desktop/src/shared/utils/file-overlap.ts`. Update this guide if the compared statuses, the file sources or `FINISHED_TASK_STATUSES` change.
