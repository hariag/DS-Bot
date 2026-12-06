# Board and lifecycle checks

The Plane board is exercised through the live production components with isolated requests and through a local Plane HTTP fixture.
From `ds-bot/`, run:

```sh
node --import ./test/harness-resolve.mjs --test test/plane-client.test.js test/plane-board-sync.test.js
```

The client tests cover group selection, binding and error states, refresh, and the five work item layouts.
The HTTP fixture checks work item, cycle, and release persistence against the same Plane project.

## Lifecycle sample

`npm run test:lifecycle:e2e -- --fresh` runs the student-grades sample on ports 3098/8798.
It seeds the release role Bots, creates the project group and `Student Grades 1.0.0`
release, lets the PM import an 11-task TDD lifecycle through `board_task plan`, starts the
release, verifies board edits reach the release group, waits for the periodic release
monitor to publish after all four gates pass, and checks the generated Markdown/HTML
summary report. Set `MOCK_BOARD_AUTORUN=1` for this run; the script sets it itself.

## Group-goal lifecycle

`npm run test:group-goal:e2e -- --fresh` starts an isolated DSH bench and runs two group goals
concurrently through the real DSH group Sessions and the `group_goal` tool. The opt-in mock assigns
each current-stage task by `@Name`, returns member evidence, has each administrator inspect
the ledger, pass each stage, and complete the goal. The script checks automatic task
transitions (`working` → `reported` → `done`) in both groups, stage and completion history,
owner dispatches, and that neither unfinished goal enters `idle` during sampled runtime states.

Set `GROUP_GOAL_E2E_HOME`, `GROUP_GOAL_E2E_WEB_PORT`, and `GROUP_GOAL_E2E_MOCK_PORT` to use a
throwaway home under `/tmp` and free ports. The script stops the bench on exit.
