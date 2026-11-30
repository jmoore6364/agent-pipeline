# agent-pipeline

Label GitHub stories `agent:ready` and a pipeline of coding agents takes them from issues to one pull request, building as many of them at the same time as it can. It runs on your own computer and works on any repo that has a small config file. You merge the pull requests, unless you turn on automatic merging for a repo.

## What happens to a batch

Everything that is queued when the runner looks is one batch (at most 10 stories), and one batch becomes one pull request.

1. **Batch plan:** a read-only agent splits the batch into shared work (code two or more stories need), stories that can be built at the same time, and stories that have to wait for another one. Stories that would edit the same file are never built at the same time.
2. **Shared work:** built first, alone, on the batch branch, and checked and reviewed like a story.
3. **Stories:** each one in its own git worktree, cut from the batch branch, up to 3 agents at once:
   - **Plan:** a read-only agent maps the story to files and a test plan. If it needs a product decision, the story is blocked with the question.
   - **Implement:** an agent builds it.
   - **Verify:** the repo's own checks run as real commands (lint, build, tests, anything else in the config).
   - **Review:** a second agent checks the diff against each acceptance criterion. It never sees the implementer's summary.
   - **Fix:** failures from verify or review go back to the implementer, at most twice.
4. **Combine:** a story that passes is merged into the batch branch. If other stories got there first, it is merged with them and the checks run again. If that fails, the story is rebuilt once on top of them.
5. **Pull request:** closes every story that passed, with a section for each one: its criteria with evidence and the checks that ran.

A batch of one story skips the batch plan.

The label shows where a story is: `agent:ready` → `agent:running` → `agent:review` (pull request open) or `agent:blocked` (with a comment saying why).

While a pull request from the pipeline is open, queued stories wait until you merge or close it. Stories started earlier could not see its unmerged work.

### Merging

- **Merge button:** the UI lists the pipeline's open pull requests with a Merge button. It merges with the repo's `mergeMethod` (squash by default) and deletes the branch.
- **Automatic:** set `autoMerge: true` in a repo's config and the pipeline merges a pull request itself when every story of its batch passed. It first waits for GitHub's own checks on the pull request, if there are any, and leaves the pull request to you if they fail. A batch that left a blocked story out is never merged automatically.
- **Required checks or reviews on the base branch:** if GitHub refuses the merge until they are met, the pull request is set to merge by itself when they are (this needs "Allow auto-merge" in the repo's settings).

With `autoMerge` on, nothing but your checks and the review agent stands between an agent and your base branch.

### Features

An issue with sub-stories is a feature. Sub-stories are GitHub sub-issues, or a task list of issue references in the body (`- [ ] #12`). Queue the feature and its open sub-stories are built as one batch of their own:

- The pull request closes the sub-stories that passed, and closes the feature only when all of them are in. Otherwise the feature stays open with a comment saying what is left.
- A feature with more than 10 open sub-stories is built in rounds: the feature stays queued and the next round starts when you merge the pull request.
- Sub-stories of sub-stories are built in the same batch.
- Each sub-story needs its own acceptance criteria and must be yours, like any story. Blocked sub-stories are skipped until you press "Try again" on them.
- The feature's own description is given to the batch planner as context. It needs no checklist.

### When things go wrong

- **A story is blocked:** the rest of the batch carries on and the pull request leaves it out. Stories that build on it are blocked too.
- **The shared work fails, or the batch cannot be split:** the stories are built one after another instead.
- **To unblock a story:** read the comment on the issue, edit the story or add a comment with the answer (the agents read your comments), then press "Try again" in the UI or put `agent:ready` back on.

### Running stories at the same time

Several worktrees run your setup steps and checks at once. If the checks use a database or a port, give each worktree its own: `worktreeEnv`, `checks[].env` and `checks[].run` can be functions that receive the `worktree` path.

## Requirements

- Node 20 or later
- [Claude Code](https://claude.com/claude-code) CLI, logged in (`claude`, then `/login`)
- GitHub CLI (`gh`), logged in, and a repo with a GitHub remote

## Use

```
agent-pipeline ui                 open the web UI at http://127.0.0.1:4317
agent-pipeline init               write a starter config in the current repo and register it
agent-pipeline run                watch the current repo for queued stories
agent-pipeline run --issue 76     run one story on its own, labelled or not
agent-pipeline run --once         process what is queued now as one batch, then exit
agent-pipeline run --dry-run      show what would be picked up
agent-pipeline status             repos, runners and today's usage
```

Without `npm link`, use `node C:\Projects\agent-pipeline\bin\agent-pipeline.mjs` in place of `agent-pipeline`.

In the UI you queue stories, start and stop the runner for each repo, watch the current story's stages, read past runs (plans, reviews, check logs), and change the limits.

## A story the pipeline will run

- You opened the issue yourself. The issue text becomes agent instructions, so issues from anyone else are blocked.
- It has a checklist of acceptance criteria (`- [ ] ...`). The reviewer checks the change against each one.

## Repo config

`agent-pipeline.config.mjs` in the repo root. `agent-pipeline init` writes a commented starter. It is read from your main checkout, not from an agent's worktree, so agents cannot change the checks they are held to.

| Field | Meaning |
|---|---|
| `setup` | Commands run once in a fresh worktree (install, generate, migrate) |
| `checks` | The gates. Each has a `name` and a `run` command |
| `checks[].skipIfFailingOnBase` | Skip the check if it already fails before the change |
| `checks[].retries` | Run a failing check again this many times before an agent is asked to fix it. For suites that can be flaky |
| `checks[].needs` | Skip the check if the named check failed |
| `checks[].noNewFindings` | The command prints JSON; every object with a `key` is a finding, and the check fails if the change adds one |
| `checks[].env` | Extra environment for the check |
| `envFile`, `worktreeEnv` | An untracked env file to copy into the worktree, and values to change in the copy (a scratch database, say) |
| `agentCommands` | Shell commands the implementing agent may run. Everything else is denied |
| `rules` | House rules added to every agent's instructions |
| `worktreeRoot`, `baseBranch`, `model` | Overrides for where worktrees go, the branch to build from, and the model |
| `models` | `{ plan, implement, review }`: a model for each kind of stage, in place of `model` |
| `mergeMethod` | `squash` (default), `merge` or `rebase`, for the Merge button and for `autoMerge` |
| `autoMerge` | `true`: the pipeline merges a pull request itself when every story of its batch passed. Off by default |

A runner refuses to start on a repo with no checks.

### How checks are run

- **On the base branch first.** Before any agent starts, every check runs on the base branch. If one fails there, the runner stops and the stories go back in the queue: no story could pass, and the agents would spend their fix rounds on a problem they did not cause. A check with `skipIfFailingOnBase` is skipped for the batch instead.
- **One at a time.** However many agents are working, only one story's checks run at once, so checks can share a port or a test database.
- **Again, if you say so.** A check with `retries` is rerun when it fails. Only a failure that repeats goes to an agent.

## Stopped stories continue where they left off

A story that is stopped part-way (a cap, the fix rounds running out, the usage limit) keeps its unfinished changes on a local branch `agent-wip/story-<n>`, with its plan. The next try puts them into a fresh worktree and an agent continues from them, so the plan and the first implementation are not paid for twice. If the code has moved on and the changes no longer apply, the story starts over.

## Limits

Set in the UI, shared by all repos, and kept in `~/.agent-pipeline/settings.json`.

| Limit | Default | When it is reached |
|---|---|---|
| Agents running at once | 3 | Further agents wait for a free place. Counted across all repos |
| Per agent stage | $15 | That agent is cut off and the story is blocked |
| Per story | $50 | The story is blocked. The batch plan and shared work count as one story |
| Per day, API key only | $50 | The runner stops; queued stories stay queued |
| Stories started per day, API key only | 3 | The runner stops |
| Blocked stories in a row | 2 | The runner stops |
| Your plan's usage limit | n/a | Unstarted and unfinished stories go back in the queue and finished ones get their pull request. On a subscription the runner then waits and tries again every 15 minutes; with an API key it stops |

Amounts are the CLI's estimate of usage at API prices. By default the agents run on your Claude subscription login: the runner removes `ANTHROPIC_API_KEY` from their environment, because the CLI would otherwise prefer the key. On a subscription nothing is charged, so the two daily caps do not apply and the plan's own usage limit is the stop.

Each repo has its own runner, so repos are worked on side by side. A batch, and so a pull request, never spans two repos.

## What agents can and cannot do

Every stage runs with an allow list, and anything off the list is denied. The planner and reviewer can only read. The implementer can edit files in its worktree and run the commands in `agentCommands`. No agent can commit, push, install packages, or open or merge a pull request; only the runner does that, after the checks and the review pass. The config is read from your main checkout, so an agent cannot turn `autoMerge` on.

## Where things live

- `~/.agent-pipeline/` holds settings, the usage ledger, the list of repos, and each run's prompts, outputs and logs.
- Worktrees go in `../<repo>-agents/` next to the repo: `story-<n>` for each story and `batch` for the batch branch. A blocked story's worktree is kept so you can look at it; the others are removed.
- Run records for the batch plan and the shared work are filed under issue 0.
- The UI listens on 127.0.0.1 only and its API needs a token that only the served page has.
