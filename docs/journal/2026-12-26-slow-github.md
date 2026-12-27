---
status: open
opened: 2026-12-26
updated: 2026-12-26
---

# Keep slow GitHub replies from holding up every delivery

Callboard task `callboard.206`. Single-PR lifecycle: the branch
`slow-github` merges it. Fixes idea I356. The plan below is reviewed before
any code.

## Goal

A pass never waits more than a few seconds in all for GitHub, and attention
never says a watcher that is only slow has stopped, or is to be killed.

## Decision Criteria

Written before the implementation, after the reproduction.

- With every `gh` call slower than the budget, a pass spends at most 3 s
  waiting for GitHub, however many PRs are due. Refuted by a pass whose
  waits add up to more.
- A PR is created once for one approval, whether the watcher dies before,
  during, or after `gh pr create`. Refuted by a second `pr create` that
  GitHub accepts.
- No poll's data carries a time later than the poll's first call. Refuted by
  a `polled_at` after it.

## Scope

Every call to GitHub a pass makes. From the code, at `255f9c7`:

| Call | Where | Limit today | Kind |
| --- | --- | --- | --- |
| PR poll: `gh pr view`, authors' types, base tip, CI run, jobs and notices, linear-history rules, login | `src/prwatch.ts` | 20 s each | read |
| Visibility: `gh repo view` | `visibilityOf` in `src/privacy.ts`, from submissions, convergence, publishing, briefing posts | 20 s | read |
| `git push` of a converged commit, and again before the PR opens | `src/publish.ts` | 120 s | write |
| Branch head on GitHub before the PR opens | `src/publish.ts` | 20 s | read |
| `gh pr create`, `gh pr edit` | `src/publish.ts` | 20 s each | write |
| Comment list, `gh pr comment` | `src/briefingpost.ts` | 20 s each | read, write |
| `gh pr merge` of a scheduled run | `src/schedule.ts` | 20 s | write |
| `git fetch` of the base before a new branch | `branchStart` in `src/launch.ts` | 60 s | read |
| `git ls-remote` for a scheduled run's branch name | `branchUse` in `src/tasks.ts` | none | read |

`park`, `close`, `resume`, and their kin take the tick lock to bring
sessions up to date (`freshenSessions` in `src/cli.ts`). That takes in the
spool, so it can ask for a repository's visibility, or start a derived task,
whose launch fetches. The budget therefore belongs to whoever holds the tick
lock, not only to a pass.

What a command calls without the lock (`pr restore`, `private-check`,
`start`, `task add`) still waits for its own answer: it holds up nobody
else.

tmux calls that never return are I160, not this task.

## Evidence

Reproduced on `main` at `255f9c7` with `test/cli-slow-github.test.ts`, three
PRs due and a fake `gh` that takes seconds a call. All three tests fail:

- A handoff waits for every poll: `the pass took 22056 ms with three PRs due
  and gh taking 3 s a call` (seven calls in a row).
- `[watcher]`, 70 s into a pass whose process was alive and calling `gh`:
  `The watcher is not running: the last pass was never, while 1 Callboard
  session runs`, with the command to start another.
- `[lock]`, in a pass that made another `gh` call meanwhile: `The tick lock
  has been held for 2m 34s ... so it may be stuck`, with `kill <pid>`.

The tests are not in the plan's commit, since they fail; they come with the
implementation.

The cause is as the report says. `pass` calls `watchPrs` before any task,
and each `gh` call is an `execFileSync`, so the calls add up. The two items
judge by elapsed time alone: `watcherHealth` by the age of the last finished
pass, `stuck` by how long the lock has been held. Neither looks at whether
the holder moves.

## Design and Implementation

### Calls that outlive the pass

A call to GitHub made in a pass runs as a child of its own, and a pass waits
for it only while its budget lasts (3 s for the whole pass). An answer that
comes later is read by the next pass. A command that takes in the spool
under the tick lock has the same budget; below, "pass" covers it too.

- **The call.** A new `src/github.ts` starts it detached, through a small
  `sh` wrapper that writes the output, the error, and last the exit status
  (by rename) into `<home>/github/<id>/`. It needs no new dependency.
- **The record.** A table `github_calls` holds one row per call: a unique
  key, the task, read or write, what it is in words, when it started, and
  for a write what it was for (commit, question, repository). The row is
  committed before the child starts.
- **The budget.** A pass waits only for calls it started itself, so a call
  already waited for in one pass costs the next nothing. When the budget is
  spent, a call still starts, and the step stops there until a later pass.
  At most 8 reads are in flight; polls beyond that stay due, oldest due
  first.
- **The step.** A step of several calls (a poll) runs again from its top in
  the next pass, and takes the answers already in from the record, so its
  code stays in order. An unanswered call throws `GithubPending`. The
  places that turn a failed `gh` into a default (`viewerLogin`, `ciOf`,
  `endedRun`, `linearHistory`, `visibilityOf`) pass it on, so "not answered
  yet" is never read as "no". The step's rows go in the transaction that
  stores its result.
- **Limits.** A read may take 60 s and a write 120 s. A pass that finds one
  older ends its process group, once `/proc` shows the pid is that call's,
  and treats it as failed (a read) or unknown (a write).

With a fast GitHub everything still finishes in one pass, so what the
developer sees does not change.

Considered and rejected:

- *Stop polling once the budget is spent, keeping `execFileSync`.* The limit
  on one call would have to fall to the budget, and calls that took 4 to
  18 s on the day of the report would then never succeed. For a write, the
  limit kills a `pr create` whose outcome nobody then knows.
- *A worker thread in the watcher.* It dies with the watcher, and a
  `callboard tick` ends before its answers come. A restart during a
  `pr create` would lose the answer.
- *A second long-lived process that polls.* It needs its own lock, health
  item, and restart story, and publishing would still need the record above.

### How each step waits

- **Polls.** A poll records its start (`prs.poll_started_at`) and the local
  `origin/<branch>` it saw. When its result is stored, `polled_at` is the
  poll's start, never the time the result was applied. Anything that makes
  the PR's state newer than a poll in flight (Callboard's push, body edit,
  or merge, a sibling PR's merge, a PR recorded again) drops that poll and
  makes the PR due, through one function that replaces the bare
  `due_at = NULL` updates.
- **Merge readiness.** The `Check` line already gives `polled_at`; it will
  also say when a newer poll has not been answered yet. A scheduled run's
  merge waits while a due poll is unanswered, so it never merges on data
  older than it does today.
- **Private names.** While the visibility is unanswered, nothing is
  recorded and nothing is published. A submission is still taken in at once;
  its check is noted as owed and made by the next pass that has the answer.
- **Follow-ups.** When the convergence step waits for visibility, the task's
  existing follow-up handoffs are left as they are, neither cancelled nor
  sent, and its other handoffs go out.
- **Launches.** A launch in a pass whose fetch is unanswered waits in
  `launch_waits`, with the fetch as its reason, and is not listed as
  `[waiting: memory]`. A scheduled run whose branch name is unchecked is
  queued by the pass that has the answer.

### Pushing and opening a PR once

- A task has at most one write in flight. Until its outcome is known, that
  task publishes nothing else.
- Each pass first settles finished writes, by what the row says they were
  for, not by what the task wants now. So a PR opened for Q5 is recorded
  with Q5's body even when Q6 was approved meanwhile, and a task closed
  meanwhile still gets its PR recorded.
- A write whose process is gone, or was ended at its limit, with no exit
  status on file, has an unknown outcome. It is never simply repeated:
  - *push*: pushed again. It is never forced, so it is a no-op when the
    first one arrived.
  - *open*: Callboard asks GitHub for an open PR from this branch into this
    base. If there is one on the converged commit, it records that PR and
    then sets the approved title and body on it. If there is none, it
    creates the PR. Should the list lag behind, GitHub itself refuses a
    second open PR for the same branch and base, and `[publish]` shows that.
  - *body*: set again, to the same text.
  - *comment*: found by its marker, as today.
  - *merge*: the PR is polled first, and merged only if it is still open, on
    the same head (`--match-head-commit`).

This also closes a gap on `main`: a watcher that dies between
`gh pr create` and its record tries to create the PR again.

The branch's head is read just before `pr create`. With slow replies that
answer can be as old as the reply took plus one pass interval. If someone
moves the branch in that window, the PR opens on their commit, as it can
today in a shorter one, and the next poll shows a head that is not the
converged commit.

### Telling slow from stuck

A pass writes what it is doing to a small file beside the lock,
`tick.progress`: its pid, the time, and the step in words ("polling PR
#12", "callboard.48", "usage"). It is written as each task and each step
starts, and each time a wait for GitHub starts.

- **Moving**: the holder's step changed within the last 2 minutes
  (`STUCK_AFTER_MS`, unchanged). **Stuck**: it did not. A holder that
  reports no steps (`callboard say`, an older Callboard) is judged by how
  long it has held the lock, as today.
- `[watcher]`, no pass finished for 30 s and three intervals, now has three
  readings:
  - The tick lock's holder is moving: "The watcher is running, but its pass
    has taken 1m 10s so far. It is polling PR #12, for 4s. Deliveries,
    questions, and hook events wait until the pass ends." The action is to
    wait; it suggests neither a second watcher nor a kill.
  - A live process holds the watcher lock but no pass runs: it names the
    process and says it has started no pass since the last one. It does not
    suggest starting another watcher.
  - Nobody holds either lock: as today, "The watcher is not running", with
    the command to start one.
- `[lock]` is raised only for a stuck holder. It adds the last step and how
  long ago that began, and keeps `kill <pid>`.
- The same reading serves `status`, `resources`, the console's status bar
  and health view, and what a waiting command prints, since each of them
  repeats the wrong advice today.

### Tests

Failing first, in `test/cli-slow-github.test.ts` unless named:

1. A review handoff is made while three PRs are due and `gh` is slow
   (written; fails on `main`).
2. `[watcher]` for a slow pass (written; fails on `main`), for a watcher with no pass
   running, and for no watcher.
3. No `[lock]` and no kill for a pass that moves (written; fails on `main`); `[lock]`
   with a kill for one whose step has not changed for 2 minutes.
4. A poll answered passes later stores its start as `polled_at`; one
   overtaken by a push or a body edit is dropped and read again.
5. A slow `pr create` spans passes, and a watcher killed before, during, and
   after it: one PR, one `done` row. The same for a push.
6. Q6 approved while Q5's create is in flight; the task closed meanwhile.
7. An unanswered visibility publishes nothing, records nothing, and leaves
   the follow-ups as they were.
8. A launch waits for its fetch, then starts from the fetched base.

The other tests keep a long budget (`CALLBOARD_GITHUB_WAIT_MS`, read only
inside a test home), so a busy machine does not push a fake `gh` into the
next pass. The simulator does the same and stays deterministic. The change
touches the engine and the schema, so it needs the full check.

## Outcome

Open: the plan awaits review.

## Deferred or Reopen Items

- I160: tmux calls that never return. The step a stuck pass names will show
  such a hang, but does not end it.

## Appendix: Skills Invoked

- `superpowers:systematic-debugging`: the cause, traced from the code and
  reproduced before the design.
- `superpowers:test-driven-development`: the failing tests.
- `engineering-journal`: this entry.
