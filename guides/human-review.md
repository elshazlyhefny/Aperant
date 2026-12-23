# The Human Review column

Human Review holds two kinds of tasks, in two sections. Each section shows its own count, and a section with no tasks is hidden.

| Section | Tasks in it |
|---------|-------------|
| **Stopped, needs attention** (on top) | Has Errors, QA Issues, Stopped, Token Budget Reached, Account needed |
| **Ready for review** | Completed, Approve Plan, and tasks with no recorded reason |

Both sections belong to the same column and the same status. The section follows from the reason the task is there, so a card cannot be dragged from one section to the other. You can still reorder cards inside a section and drag them to other columns.

On a card in the stopped section, **Plan**, **Code** and **QA** show how far the task got: finished steps have a tick, and the step where it stopped is highlighted. The step is worked out from the subtasks: none yet means planning, some unfinished means coding, all finished means QA.

A task that failed before doing any work is not here. It is in the Failed column.

## Account needed

The task paused because its account could not be used, for example because the login expired or the account reached its limit. Nothing is wrong with the task. Check the account in Settings > Accounts, then press **Resume** on the card to continue. The pause message is shown in the task's detail view and when you hover over the note on the card.

## Creating pull requests in bulk

"Select all" selects both sections. **Create PRs** leaves out the tasks from the stopped section, and the selection bar says how many. To open a pull request for a stopped task anyway, do it from that task's detail view. **Delete** applies to every selected task.

## Keeping the code and this guide in sync

The sections are decided in `apps/desktop/src/shared/utils/review-group.ts`.
