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

### Proposals and memory

- **Proposals:** stories the agents think are worth doing. A reviewer notes things beyond the story it checks (a bug next door, a dead control, missing tests), and a read-only scout looks over the repo when the queue is empty: every `scoutEveryHours` (24 by default, 0 for only when you ask), within `scoutBudgetUsd` ($5). "Look for proposals now" starts it at once, in its own process, even while a batch runs or the runner is stopped (`agent-pipeline scout` does the same). Each proposal has a why, acceptance criteria and files. **Approve** makes it a GitHub issue in your name that the pipeline can run; **Approve and queue** also labels it `agent:ready`; **Dismiss** means it is never proposed again. Nothing reaches GitHub without your approval.
- **Memory:** when a story needs a fix round, the implementer writes down what it wishes it had known (how the tests start the server, a field named differently in the API). Those lessons, and any you add on the Memory page, go into the instructions of later agents whose story they bear on; yours go to every agent. The Memory page also searches every past run's plans and reviews.
- Both are kept per repo in `~/.agent-pipeline/runs/<repo>/proposals.json` and `memory.json`.

### Skills

Skills are instructions agents follow, in Claude Code's `SKILL.md` format, so they also work when you run `claude` yourself.

- **Where they live:** shared skills in `~/.agent-pipeline/skills/<name>/`, for every repo (or the repos you tick). A repo's own skills are in `.claude/skills/<name>/`, read from your main checkout. Saving one opens a pull request; it is used once that is merged and your checkout is up to date.
- **Builder:** describe what you want, or pick a past run to learn from, and a read-only agent drafts the skill from the repo's code (within $5). Edit it, **Try it** on the repo, an issue or a pull request, then save it. "Improve with an agent" redrafts an existing one.
- **Running:** press Run on any skill, or `agent-pipeline skill --id shared:<name>`. Each run is its own process with its own cap. A read-only skill reports a summary, findings and a verdict; a skill that changes code works in its own worktree, and its change goes through your checks and the review agent before it becomes a pull request.
- **Triggers**, set per skill under "Triggers & results":
  - every N hours, and the `skill:<name>` label on one of your issues or pull requests (both while the runner runs)
  - pipeline events: a pull request opened or merged, a story blocked, and after a story's checks pass
  - stage add-ons: its instructions go into the plan, implement or review agent
  - only for stories that touch certain paths (globs)
- **Gates:** a skill run after a story's checks can be *advisory* (it says what it would have blocked) or *block* (a fail sends the story back to its implementer, as a fix round). Off by default.
- **Results** go under Runs with a notification, and, if you ask, become proposals, memory, or a comment on the issue or pull request.
- **Limits:** skills started by a trigger share `skillDailyUsd` a day ($20). Runs you start are only held by their own cap. Skills only run on your own issues and pull requests, and settings are kept in `~/.agent-pipeline/skill-settings.json`, where agents cannot change them.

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

In the UI you queue stories, start and stop the runner for each repo, watch each story move through its stages, see usage graphs, read past runs (plans, reviews, check logs), chat with an agent, and change the limits. It updates live and can show system notifications when a batch merges, a story is blocked or the runner stops.

The UI is a React app in `web/`. Build it once with `npm run build:ui`; until it is built, and always at `/classic`, the server shows the older single-file page.

### Chat

The Agents screen is a chat with an agent in one of your repos. Each message is one headless agent run that continues the same conversation, billed like the pipeline's agents and capped by the per-stage limit.

- **Plan:** read-only, in your main checkout. For questions and plans.
- **Code:** the agent may edit files, but only in a worktree of its own (`chat-<id>` beside the story worktrees, branch `chat/<id>`). It cannot commit or push. Deleting the chat removes the worktree and branch.

Chats are kept in `~/.agent-pipeline/command.db` (SQLite, built into Node 22.5 and later; the rest of the tool still runs on Node 20).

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

### Previews: try a pull request before you merge it

List the repo's apps in its config, and each pull request on the Bridge gets a **Try it** button:

```js
apps: [{
  name: 'Web',
  run: 'npx next dev -p {port} -H {host}',  // {port}, {host}, {url} are filled in; PORT and HOST are set too
  ready: 'Ready in',                         // log text meaning "up"; without it, when the port answers
  prepare: ['npm run seed'],                 // once per fresh preview, after setup
  env: { NEXTAUTH_URL: '{url}' },            // point the app at itself, not at your dev server
  phone: true                                // also listen on your Wi-Fi; the UI shows a QR code
}]
```

- **Where it runs:** in a worktree of its own (`preview-pr-<n>`), with the env file, `worktreeEnv` and `setup` agents get, so a scratch database is fresh for each commit. **Run main** does the same for the base branch as it is on GitHub, to compare beside a pull request. Your checkout, your dev server and your data are never used.
- **Ports:** from 4400 up. At most 3 previews run at once.
- **Phones:** `phone: true` shows a QR code for `http://<this computer>:<port>`; anyone on that Wi-Fi can reach it while it runs, and Windows Firewall may ask once. `kind: 'expo'` runs `npx expo start` and shows the `exp://` code for Expo Go.
- **When they end:** a preview stops after 2 hours unused (it keeps its worktree, so starting it again is quick). When its pull request is merged or closed it is deleted with its worktree and database. Only your own pull requests can be previewed.
- **Clean up** (Apps panel) lists what it would remove (previews, leftover preview worktrees, and scratch databases no worktree uses any more), and removes them when you confirm. Dropping databases needs `scratchDatabases: { of(env), list(ctx), drop(ctx, name) }` in the config. For Postgres with Prisma, for example:

  ```js
  scratchDatabases: {
    // Which scratch database an env file points at (null for anything else, such as your dev database).
    of: (env) => /^myapp_agent_\w+$/.test(new URL(env.DATABASE_URL).pathname.slice(1)) ? new URL(env.DATABASE_URL).pathname.slice(1) : null,
    // All scratch databases on the server, e.g. SELECT datname FROM pg_database WHERE datname LIKE 'myapp\_agent\_%'.
    list: ({ env, repoDir }) => listDatabases(env, repoDir),
    // DROP DATABASE IF EXISTS "<name>" WITH (FORCE). Check the name before dropping it.
    drop: ({ env, repoDir }, name) => dropDatabase(env, repoDir, name)
  }
  ```

  `listDatabases` and `dropDatabase` are yours to write in the config, for instance by running a short `node -e` script that uses the repo's own Prisma client. Clean up never drops a database that any worktree's env file still points at.
- Previews run as `agent-pipeline preview --repo <dir> [--pr <n>]`, records in `~/.agent-pipeline/previews/`.

## Stopped stories continue where they left off

A story that is stopped part-way (a cap, the fix rounds running out, the usage limit) keeps its unfinished changes on a local branch `agent-wip/story-<n>`, with its plan. The next try puts them into a fresh worktree and an agent continues from them, so the plan and the first implementation are not paid for twice. If the code has moved on and the changes no longer apply, the story starts over.

## Limits

Set in the UI, shared by all repos, and kept in `~/.agent-pipeline/settings.json`.

| Limit | Default | When it is reached |
|---|---|---|
| Agents running at once | 3 | Further agents wait for a free place. Counted across all repos |
| Per agent stage | $15 | That agent is cut off and the story waits, keeping its work. Raise the cap and it carries on where it stopped |
| Per story | $50 | The same: the story waits for a higher cap. The batch plan and shared work count as one story |
| Per day, API key only | $50 | The runner stops; queued stories stay queued |
| Stories started per day, API key only | 3 | The runner stops |
| Blocked stories in a row | 2 | The runner stops |
| Your plan's usage limit | n/a | Unstarted and unfinished stories go back in the queue and finished ones get their pull request. On a subscription the runner then waits and tries again every 15 minutes, or at once when you choose another model; with an API key it stops |

A story waiting for a higher cap holds no agent, so the rest of the batch carries on, but the batch's pull request waits for it. The Bridge shows it with the two caps to raise, and a "Give up on it" button that blocks the story instead.

Amounts are the CLI's estimate of usage at API prices. By default the agents run on your Claude subscription login: the runner removes `ANTHROPIC_API_KEY` from their environment, because the CLI would otherwise prefer the key. On a subscription nothing is charged, so the two daily caps do not apply and the plan's own usage limit is the stop.

Each repo has its own runner, so repos are worked on side by side. A batch, and so a pull request, never spans two repos.

## What agents can and cannot do

Every stage runs with an allow list, and anything off the list is denied. The planner and reviewer can only read. The implementer can edit files in its worktree and run the commands in `agentCommands`. No agent can commit, push, install packages, or open or merge a pull request; only the runner does that, after the checks and the review pass. The config is read from your main checkout, so an agent cannot turn `autoMerge` on.

## Where things live

- `~/.agent-pipeline/` holds settings, the usage ledger, the list of repos, and each run's prompts, outputs and logs.
- Worktrees go in `../<repo>-agents/` next to the repo: `story-<n>` for each story and `batch` for the batch branch. A blocked story's worktree is kept so you can look at it; the others are removed.
- Run records for the batch plan and the shared work are filed under issue 0.
- The UI listens on 127.0.0.1 only and its API needs a token that only the served page has.
