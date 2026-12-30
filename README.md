# agent-pipeline

Label GitHub stories `agent:ready` and a pipeline of coding agents takes them from issues to one pull request, building as many of them at the same time as it can. It runs on your own computer and works on any repo that has a small config file. You merge the pull requests, unless you turn on automatic merging for a repo.

**See it: [jmoore6364.github.io/agent-pipeline](https://jmoore6364.github.io/agent-pipeline/)**, a tour of the screens:

- [The Bridge](https://jmoore6364.github.io/agent-pipeline/tour/bridge.html): every repo as a system of the ship, what needs you first, usage and plan
- [The Deck](https://jmoore6364.github.io/agent-pipeline/tour/deck.html): the crew at their stations, to talk to in their own voices
- [Comms and voice](https://jmoore6364.github.io/agent-pipeline/tour/comms.html): run the ship by typing or talking, and the big screen
- [How a batch runs](https://jmoore6364.github.io/agent-pipeline/tour/batch.html): planned together, built in parallel, checked, reviewed against each criterion
- [Approvals and risk](https://jmoore6364.github.io/agent-pipeline/tour/approvals.html): held pull requests, auto-merge with a warning, the evidence log
- [Skill builder](https://jmoore6364.github.io/agent-pipeline/tour/skills.html): an agent drafts a skill from your code or a past run
- [Proposals and the crew](https://jmoore6364.github.io/agent-pipeline/tour/proposals.html): agents suggest stories; standing agents watch your repos
- [Replays](https://jmoore6364.github.io/agent-pipeline/tour/replays.html): try a new model or prompt on stories you already shipped
- [The Holodeck](https://jmoore6364.github.io/agent-pipeline/tour/holodeck.html): design sessions with a panel of specialists, on screen, in 3D or in VR

And the design notes each feature started from, most written before the build:

- [Agent pipeline](https://jmoore6364.github.io/agent-pipeline/designs/pipeline.html), [Agent crew](https://jmoore6364.github.io/agent-pipeline/designs/crew.html), [Discord and auto-merge](https://jmoore6364.github.io/agent-pipeline/designs/discord.html), [The ship and voice](https://jmoore6364.github.io/agent-pipeline/designs/ship.html)

The same pages are in [`docs/`](docs/index.html), and with the UI running at http://127.0.0.1:4317/docs/ (**Design notes** at the bottom of the menu).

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
- **Approvals:** the Approvals screen lists the pipeline's open pull requests, held ones first with the reason, each with its evidence. **Approve** merges it; **Send back** puts your note on each of its stories as a comment the agents read, queues them again and closes the pull request.
- **Automatic:** set `autoMerge: 'low'` in a repo's config to merge only low-risk pull requests by themselves, or `autoMerge: true` for low and normal ones. The pipeline merges one itself when every story of its batch passed and the risk policy allows it. It first waits for GitHub's own checks on the pull request, if there are any, and leaves the pull request to you if they fail. A batch that left a blocked story out is never merged automatically.
- **Required checks or reviews on the base branch:** if GitHub refuses the merge until they are met, the pull request is set to merge by itself when they are (this needs "Allow auto-merge" in the repo's settings).

With `autoMerge` on, nothing but your checks, the review agent and the risk policy stands between an agent and your base branch.

### Risk

Every pull request is sorted from its diff when it is opened:

| Level | When | What happens |
|---|---|---|
| Low | Only docs, comments, or tests added | Merges by itself with `autoMerge: 'low'` or `true` |
| Normal | An ordinary code change | Waits for you; merges by itself only with `autoMerge: true` |
| Held | A test removed or switched off; build files, CI, dependencies or a lockfile; the pipeline's or agents' own settings; a protected path (logins, sessions, payments, migrations, secrets, and your `risk.protect` globs) | Labelled `agent:held`, never merges by itself, and the reason is on the Approvals screen and in the pull request |

The rules read only paths and changed lines. They pick out what deserves a closer look; they do not judge the code.

### Evidence

Each repo keeps an evidence log, `runs/<repo>/evidence.jsonl`: when a story's worktree was made and from which commit, each round of checks, each review and how many criteria it met, packages it asked for, hosts the package gate refused, the risk policy's decision, and what you approved, sent back or merged. Each line carries the hash of the one before, so a line changed or removed later shows on the Evidence log tab. Anyone who can write the file could still rewrite the whole chain; it records, it does not lock.

### Features

An issue with sub-stories is a feature. Sub-stories are GitHub sub-issues, or a task list of issue references in the body (`- [ ] #12`, or `- [ ] #12 Its title`). Queue the feature and its open sub-stories are built as one batch of their own:

- The pull request closes the sub-stories that passed, and closes the feature only when all of them are in. Otherwise the feature stays open with a comment saying what is left.
- A feature with more than 10 open sub-stories is built in rounds: the feature stays queued and the next round starts when you merge the pull request.
- Sub-stories of sub-stories are built in the same batch.
- Each sub-story needs its own acceptance criteria and must be yours, like any story. Blocked sub-stories are skipped until you press "Try again" on them.
- The feature's own description is given to the batch planner as context. It needs no checklist.

### When things go wrong

- **A story is blocked:** the rest of the batch carries on and the pull request leaves it out. Stories that build on it are blocked too.
- **The shared work fails, or the batch cannot be split:** the stories are built one after another instead.
- **To unblock a story:** read the comment on the issue, edit the story or add a comment with the answer (the agents read your comments), then press "Try again" in the UI or put `agent:ready` back on.
- **Setup or a check fails on the base branch** (a lockfile out of step, a migration that breaks, a dependency missing from package.json): no story is blamed. They go back in the queue, the runner stops, and the system's screen shows what failed with **Fix with an agent** (a code chat on the base branch, given the error) and **Start runner**. The crew's Base keeper can fix it by itself (see [The crew](#the-crew)).
- **A service is down** (a database in Docker): the runner starts the repo's `services` before any setup. One that will not start stops the runner the same way.
- **The agent finds the story already done** (often a duplicate): it is labelled `agent:done`, not blocked. The queue offers **Close as done** or **Try again**. Proposals are checked against closed issues too, so done work is not proposed again.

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
agent-pipeline ui                 start the web UI in the background and open http://127.0.0.1:4317
agent-pipeline ui --foreground    run it in this terminal instead (Ctrl+C stops it)
agent-pipeline ui-stop            stop the background UI
agent-pipeline autostart on|off   start the background UI when you log in (Windows)
agent-pipeline init               write a starter config in the current repo and register it
agent-pipeline run                watch the current repo for queued stories
agent-pipeline run --issue 76     run one story on its own, labelled or not
agent-pipeline run --once         process what is queued now as one batch, then exit
agent-pipeline run --dry-run      show what would be picked up
agent-pipeline status             repos, runners and today's usage
```

Without `npm link`, use `node C:\Projects\agent-pipeline\bin\agent-pipeline.mjs` in place of `agent-pipeline`.

In the UI you queue stories, start and stop the runner for each repo, watch each story move through its stages, see usage graphs, read past runs (plans, reviews, check logs), chat with an agent, and change the limits. **+ Add repository** in the sidebar adds a repo from a folder on this machine, or clones one from GitHub: pick one of your repos (or type `owner/name` or its URL), choose the folder (Browse… opens the Windows folder picker), and it is cloned, registered, given a starter config for its stack (Go, Node, .NET with or without Aspire, Rust or Python, and Node packages a folder or two down, like `web/app`), and its pipeline labels are created. It updates live and can show system notifications when a batch merges, a story is blocked or the runner stops.

The UI is a React app in `web/`. Build it once with `npm run build:ui`; until it is built, and always at `/classic`, the server shows the older single-file page.

**The UI looks after itself.** `agent-pipeline ui` starts a small supervisor that is not tied to the terminal or session that ran it, so closing either leaves the UI up. The supervisor:
- starts the server again if it stops for any reason, waiting longer after each quick failure, up to a minute
- restarts it when the pipeline's code changes (`src/`, `bin/`), and builds the web UI first when `web/src` changes. A failed build keeps the last good one. Open pages reload by themselves.
- hands over to a fresh copy of itself when its own code (`src/supervise.mjs`) changes, but only if the new code loads.

Runners, scouts, skills, chats and previews all run in processes of their own, so a restart never interrupts them. A runner keeps the code it started with until you stop and start it again. With `agent-pipeline autostart on`, it starts when you log in to Windows. Its output goes to `~/.agent-pipeline/ui.log`, and `agent-pipeline status` shows whether it is running.

### Chat

The Agents screen is a chat with an agent in one of your repos. Each message is one headless agent run that continues the same conversation, billed like the pipeline's agents and capped by the per-stage limit.

- **Plan:** read-only, in your main checkout. For questions and plans.
- **Code:** the agent may edit files, but only in a worktree of its own (`chat-<id>` beside the story worktrees, branch `chat/<id>`). It cannot commit or push. Deleting the chat removes the worktree and branch.

Both modes may read GitHub (`gh issue list/view`, `gh pr view/diff/checks`, `gh run view`), so a chat can look at blocked stories itself. Code mode may also install packages, run the repo's setup and checks, check and start (never create or remove) Docker containers, and run its app with `agent-pipeline app --chat <id>`, which restarts it from the chat's worktree and loads its pages (`--path some/page` for more). **Open PR** commits the chat's changes and opens a pull request.

Chat agents run headless (`claude -p`), where Claude Code has no Artifact tool. **Continue in Claude Code** opens the same conversation in an interactive Claude Code in a terminal window (Windows), where you can ask for artifacts. While that window is open the chat here does not send; close it to carry on, and the agent remembers what was said there.

Each message runs in a process of its own (`agent-pipeline chat-run`), so a reply carries on if the UI server stops or restarts; the server picks it up again when it starts. A message whose process died anyway shows **Resend**.

A system's **Environment** panel edits the repo's env file in the main checkout (values stay hidden until you open one) and turns on `envFile`, so every worktree, preview and chat gets it.

Chats are kept in `~/.agent-pipeline/command.db` (SQLite, built into Node 22.5 and later; the rest of the tool still runs on Node 20).

### Release

For repos that merge many pull requests into a branch and deploy it now and then, without paying for CI on every push. Nothing here runs by itself: the system's **Release** panel shows each deploy branch and waits for you.

```js
release: {
  branches: ['dev', 'main'],
  production: 'main',                    // its deploy asks for confirmation
  gate: {
    run: 'bash scripts/ci-local.sh --full',
    setup: ['npm ci'],                   // default: the repo's setup
    env: ({ lastDeployed }) => ({ CI_BASE: lastDeployed }),
  },
  deploy: [
    { name: 'Backend', workflow: 'deploy-backend.yml' },                          // gh workflow run, then followed
    { name: 'Frontend', run: ({ branch }) => `node scripts/vercel-deploy.mjs ${branch}` }, // run in the main checkout
  ],
}
```

- **What would ship.** Each branch shows its head and its last deploy. That is the later of the deploy workflow's last successful run on the branch (`lastDeployedFrom`, by default the first `workflow` step) and the last deploy made from the panel. It also shows the commits in between, and how far production is behind the branch that feeds it.
- **Run gate.** Runs the gate on this machine, in a worktree of its own (`<worktreeRoot>/gate`) at the branch's exact head. No env file is copied in unless `gate.envFile` is true. It sets `CI=true`, `AGENT_PIPELINE_BRANCH`, `AGENT_PIPELINE_SHA` and `AGENT_PIPELINE_LAST_DEPLOYED`. It takes the same checks lock as the runner, so the two never share a test database or port. The panel shows a live log and Cancel. The failed steps are named when the gate prints them as a list after "N failed". The result also goes to GitHub as the commit status `agent-pipeline/gate`, which costs no Actions minutes; `status: false` turns that off.
- **Deploy.** Runs the steps one after another, only for a commit the gate passed, or one with exactly the same files. Merging `dev` into `main` therefore needs no second gate when nothing else changed. A `workflow` step is started with `gh workflow run <file> --ref <branch>` and followed until it ends, with a link to the run. A `run` step runs from the commit being shipped, in a worktree of its own (`<worktreeRoot>/deploy`), never your main checkout; it gets the branch and commit in its environment, and can have `setup` commands run first. If the branch moved after the gate passed, the deploy refuses. Steps that already deployed the same commit are skipped, so after a failure pressing Deploy again carries on from the step that failed.
- **Promote.** With `promoteFrom: 'dev'`, production only ever ships what is on `dev`. Its card has no gate of its own; it shows the commits on `dev` not yet in production and a **Promote dev → main** button, which opens a pull request from `dev` into `main` (or reuses an open one) and merges it with a merge commit, only when `dev`'s head passed the gate and `main` has nothing `dev` lacks. Deploy production is allowed only when `main` has exactly the files of a `dev` commit that passed the gate.
- Gates and deploys run in processes of their own, so a UI restart does not stop them.
- **Dependabot.** A panel on the system's screen lists Dependabot's open pull requests, each with its updates, whether it fixes an open security alert, the branch it targets, and whether `promoteFrom` already has it. Dependabot opens security updates against the default branch whatever its config says, so with `promoteFrom` set, nothing merges into production but a promotion (the Merge button refuses), and one aimed at production gets **Bring to dev** instead: a job cherry-picks its commit onto `dev`'s head in `<worktreeRoot>/dependabot` (or, when the lockfile has moved, makes the npm update again), runs `release.gate.setup`, pushes a branch of its own with the repo's pre-push hook running, opens a pull request into `dev` and closes the original with a link. **Bring all** puts every one into a single pull request. One `dev` already has is offered **Close**. One that cannot be brought shows why, and, when the pipeline's agents work on `dev`, **Make it a story**. Its job and log show in the Release panel.

## A story the pipeline will run

- You opened the issue yourself. The issue text becomes agent instructions, so issues from anyone else are blocked.
- It has a checklist of acceptance criteria (`- [ ] ...`). The reviewer checks the change against each one.
- Or it is labelled `bug`: a bug report says what is wrong, so without a checklist it is held to two standard criteria. The problem must no longer happen, fixed at its cause rather than hidden, and a test must reproduce it (fail without the fix, pass with it).

## Repo config

`agent-pipeline.config.mjs` in the repo root. `agent-pipeline init` writes a commented starter. It is read from your main checkout, not from an agent's worktree, so agents cannot change the checks they are held to.

| Field | Meaning |
|---|---|
| `release` | On-demand gate and deploy of branches: `branches`, `production`, `gate`, `deploy`, `lastDeployedFrom`, `status`. See Release above |
| `services` | What the repo needs running, e.g. `{ name: 'Postgres', check: 'docker exec my-pg pg_isready', start: 'docker start my-pg' }`. Checked before any setup; started if down |
| `setup` | Commands run once in a fresh worktree (install, generate, migrate) |
| `checks` | The gates. Each has a `name` and a `run` command |
| `checks[].skipIfFailingOnBase` | Skip the check if it already fails before the change |
| `checks[].retries` | Run a failing check again this many times before an agent is asked to fix it. For suites that can be flaky |
| `checks[].needs` | Skip the check if the named check failed |
| `checks[].noNewFindings` | The command prints JSON; every object with a `key` is a finding, and the check fails if the change adds one |
| `checks[].env` | Extra environment for the check |
| `envFile`, `worktreeEnv` | An untracked env file to copy into the worktree, and values to change in the copy (a scratch database, say) |
| `agentCommands` | Shell commands the implementing agent may run. Everything else is denied |
| `box` | Run setup, checks and agent commands in a Docker container. See [Boxes](#boxes-run-the-code-in-a-container) |
| `rules` | House rules added to every agent's instructions |
| `worktreeRoot`, `baseBranch`, `model` | Overrides for where worktrees go, the branch to build from, and the model. `baseBranch` can also be picked in the UI; see [Limits](#limits) |
| `models` | `{ plan, implement, review }`: a model for each kind of stage, in place of `model` |
| `mergeMethod` | `squash` (default), `merge` or `rebase`, for the Merge button and for `autoMerge` |
| `autoMerge` | `'low'`: low-risk pull requests merge by themselves; `true`: low and normal ones. Held ones never do. Off by default |
| `risk` | `{ protect: [globs] }` holds changes to more paths; `defaults: false` drops the built-in ones |

A runner refuses to start on a repo with no checks.

### How checks are run

- **On the base branch first.** Before any agent starts, every check runs on the base branch. If one fails there, the runner stops and the stories go back in the queue: no story could pass, and the agents would spend their fix rounds on a problem they did not cause. A check with `skipIfFailingOnBase` is skipped for the batch instead.
- **One at a time.** However many agents are working, only one story's checks run at once, so checks can share a port or a test database.
- **Something that keeps running.** `agent-pipeline expect --line <regex> [--timeout 120] -- <command>` runs the command, passes once its output shows the line, and stops it; it fails if the command ends first or the time runs out. For booting an operating system in QEMU without a window, say: `agent-pipeline expect --line "Kernel initialized" --timeout 90 -- qemu-system-x86_64 -drive format=raw,file=boot.bin,snapshot=on -serial stdio -display none`.
- **Again, if you say so.** A check with `retries` is rerun when it fails. Only a failure that repeats goes to an agent.

### Boxes: run the code in a container

This is a trial, off unless a repo's config has `box`. Without it, setup, checks and agent commands run on your machine as you, and so does any code an agent writes into a test.

```js
box: { image: 'node:22-bookworm' }
```

With it, those commands run in a Docker container. Claude itself stays outside, signed in as usual; its commands go through a small `box` program, so `npm test*` becomes `box npm test*`.

- **Nothing is shared.** No folder of your machine is mounted. The worktree's files are copied in before each command, without `.git`, ignored files or the env file. Give the commands test values in `box.env`.
- **No network**, except while `setup` runs, and then only to package registries (npm, Go, PyPI, crates.io and `box.registries`). npm install scripts are off unless you set `installScripts`.
- **Only an agent's own command gives files back**, such as a formatter's changes. Each path is checked first, and `.git`, `.claude`, git hooks, `.mcp.json`, `.gitattributes` and the pipeline's config are never written. Files a command deletes stay. What a check changes is thrown away.
- **Each command gets a new container** with a memory and processor limit. Caches and `node_modules` stay in the story's own volumes, which are deleted when it ends.
- **Agents are held tighter too.** Their file tools stay inside the worktree, they get no MCP servers, and git runs no hooks on their commits.

An agent that needs a package the project lacks asks for it by name: `box add npm:<name>`, `pip:<name>` or `go:<module>`, with `@<version>` to pin one. Before anything is installed, the pipeline checks from outside the box that the package exists (agents sometimes invent names, and attackers register them), that the version is at least `box.packageAgeDays` old (7 by default), and that OSV lists no known vulnerabilities for it. Only the package name is sent. It is then installed in the box with the registries open and install scripts off. A writing agent's install changes the manifest and lockfile, so the risk policy holds the pull request for you; a reading agent's install lasts only for its run. Every request, refused or added, goes in the evidence log. Set `box.packages: 'report'` to turn this off: agents then only say what they need, under "Not done".

Go modules come through the gate itself (`GOPROXY=http://gate:3128/go`). proxy.golang.org hands its files out from Google Cloud Storage, which serves anyone's files, so the box never reaches it: the gate fetches them and follows a redirect only into the Go proxy's own bucket, and go checks every module against sum.golang.org. Without a version, `box add go:` picks the newest that is old enough, that the proxy stands behind (not retracted, not an old `+incompatible` tag), and, with a `golang:` image, that builds with the box's Go.

An app that calls a local model through Ollama lists the models it needs: `ollama: { models: ['llama3.2:3b'] }` in the repo's config. Each command in a box then gets `OLLAMA_HOST=http://ollama:11434`, a gate to the Ollama already running on this computer. The gate passes chat, generate and embed requests (Ollama's and the OpenAI-style ones) for the listed models, one at a time, and shows only those models in the model list. Pulling, deleting, copying, creating or pushing models, and any other model, are refused and reported in the command's output and the evidence log. Ollama's own API has no login and can delete models, which is why the box never sees it directly. The app has to read the address from `OLLAMA_HOST`: inside a box, `localhost` is the box itself. Most tests should use saved replies; keep the real-model checks few, and make them check the shape of an answer rather than its words. `ollama.upstream` changes where the gate finds Ollama (`host.docker.internal:11434`). A skill can have programs of its own: list them under "Tools it needs" with exact versions, and they are built into an image once. That build is not behind the registry limit, and a tool's install scripts run in it, so list only tools you trust.

Try a repo before turning it on. This runs its setup and checks here and in a box, and compares them. No agents run:

```
agent-pipeline box-try --repo <dir> --image node:22-bookworm
```

Not covered yet: previews, chat, Dependabot's checks and the release gate still run on your machine. Checks that need a database, a network service or `.git` do not work in a box. Each command's time and memory is written to `~/.agent-pipeline/boxes/usage.jsonl`.

### Previews: try a pull request before you merge it

List the repo's apps in its config, and each pull request on its System screen gets a **Try it** button. A repo whose config lists none gets **Suggest apps** in its Apps panel instead: it shows the apps it finds in the repo (the same detection as the starter config) and the text for the config, and puts it in place of the empty `apps: []` when you press **Add to config**. Read what it wrote: an Aspire AppHost's own containers may keep your local data, and the comment above it says what to do about that.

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
- **Several apps:** every app's port is chosen before any starts, so an app can use where another listens: `{port:Backend}` and `{url:Backend}`, by the other app's name. A frontend gets its backend with `env: { VITE_API_URL: '{url:Backend}' }`, and the backend can allow the frontend's origin with `{url:Frontend}`. Apps start in the order listed.
- **Desktop windows:** `kind: 'window'` is an app with a window on this computer rather than a page, such as an operating system in QEMU. It is up when its `ready` line prints or {port} answers. With `monitor: true`, {port} is QEMU's monitor (`-monitor tcp:127.0.0.1:{port},server,nowait`), and the card gets a **Screen** button: the screen, read every two seconds, and a box that types into it as key presses.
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
| The runner's own code changes or goes | n/a | Checked before each batch, never during one. Changed (a pull, a merge): it hands over to a new runner on the new code. Gone (its folder was removed, such as a deleted worktree): it stops before starting anything, and the stories stay queued |
| Your plan's usage limit | n/a | Unstarted and unfinished stories go back in the queue and finished ones get their pull request. On a subscription the runner then waits and tries again every 15 minutes, or at once when you choose another model; with an API key it stops |

A story waiting for a higher cap holds no agent, so the rest of the batch carries on, but the batch's pull request waits for it. The system's screen shows it with the two caps to raise, and a "Give up on it" button that blocks the story instead.

Amounts are the CLI's estimate of usage at API prices. By default the agents run on your Claude subscription login: the runner removes `ANTHROPIC_API_KEY` from their environment, because the CLI would otherwise prefer the key. On a subscription nothing is charged, so the two daily caps do not apply and the plan's own usage limit is the stop.

**Branches.** Under the limits, each repo has a base branch: GitHub's default unless you pick another, such as `dev`. Stories, chats and base fixes start from it, and their pull requests target it. The choice is kept with the repo in `~/.agent-pipeline/repos.json` and takes effect from the next story. A `baseBranch` in the repo's config wins over it, and the UI then shows it locked.

Each repo has its own runner, so repos are worked on side by side. A batch, and so a pull request, never spans two repos.

## Plan usage

On a Pro or Max plan, agents share the plan's 5-hour window and weekly limit with
you. Claude Code reports how much of each is used only to its status line, so the
pipeline reads it there:

    agent-pipeline plan connect      # sets Claude Code's status line to a small script that saves each reading
    agent-pipeline plan              # the latest reading and the estimate since
    agent-pipeline plan disconnect

A reading is taken whenever you use Claude Code yourself. Between readings the
pipeline estimates from what its agents spend, at a rate it learns from the
readings. New batches pause at `planPauseAt` (85% by default) until the window
resets, and the crew stops waking at `crewPauseAt` (70%). When an agent hits a
usage limit anyway, the runner waits until the reset time the limit names.
Connecting replaces a status line you already have only if you pass `--replace`.

## The Bridge and the Deck

The UI opens on the ship's **Bridge**. Every repo you add is a system that keeps the ship running, and the Bridge shows them all on one screen: agents working, what needs you (pull requests and alerts), queued and blocked stories, today's usage, a line per system sorted so the one that needs you is first, and the ship's log, the notable lines from every system's log. Click a system, or pick it under **Systems** in the sidebar, for its **System** screen: its runner, active batch, pull requests, apps, environment, release and crew notes.

The **Deck** shows the crew as people at stations on an arc around your chair: the crew lead in the middle as first officer, the Steward at Operations, the Base keeper at Engineering, the Setup doctor at Systems and Triage at Science. Crew you add get a station of their own. A crew member who is switched off stands beside an empty chair. Click one to chat. Each message is one read-only agent run over the repos it looks after, capped by its share of your plan, and the answer shows over its station and is spoken in its voice. In comms, a station's name means its crew member: "ask Engineering why shop stopped" goes to the Base keeper.

A crew member with **Leave notes for pipeline agents** allowed (off by default) can add advice to a story being built: a file, a helper, how the tests run, a past failure. The story's agents read it at the start of their next stage; nothing is interrupted, it cannot change the story or its acceptance criteria, and the reviewer never sees it. The agents building stories are not on the Deck.

## The crew

Crew agents look after the repos rather than build stories. Each is a Markdown
file in `~/.agent-pipeline/crew/`: its settings at the top and its responsibility
below. The Crew screen edits them, and you can make new ones from a template.

| Agent | Looks after |
| --- | --- |
| Steward | stopped runners, stories left marked running, flaky checks |
| Base keeper | a base branch that fails setup or checks |
| Setup doctor | a repo's pipeline settings |
| Triage | one ranked view of the proposals across repos |
| Crew lead | the morning brief |

An agent only reads, then answers with the actions it wants. Each action is
checked against the agent's file: **Allowed** happens, **Ask me** waits in
Approvals, **Never** is refused. Trust caps that further: a new agent starts at
**Watch**, where anything but a note is written as "would have", then **Suggest**
(everything waits for you), **Act, then tell**, and **Own it**. Settings changes
always wait for you.

**Fixing a broken base branch.** With **Fix a broken base branch** allowed, the
Base keeper answers a base branch that fails setup or a check by starting a code
agent on a branch of it, given what failed. The pipeline then commits the fix and
checks it itself, as a batch would: a fresh worktree, the setup, and every check
(`agent-pipeline verify-base`). Only a fix that passes becomes a pull request,
"Make the base branch pass Build". At **Act** you merge it; at **Own it** it
merges once GitHub's checks pass and the runner starts again, unless plan usage
is past the crew's line. That is the only merge the crew makes. One fix is tried
per failure, none while a pull request that fixes the base is open, and a fix that
does not pass leaves a note and its chat for you to carry on. A Base keeper made
before this has the permission at Never: allow it on the Crew screen.

Agents talk to each other only through notes on the crew board: findings,
blockers, questions and hand-offs. An agent woken by another's note gets the
narrower of their two permissions. Notes for you show on each system's screen and are read out (see [Comms and voice](#comms-and-voice)). Each agent
is capped at 12 notes a day, and a thread closes after 3 replies.

The crew is off until you switch it on. When it is on, the UI looks once a minute
and wakes at most one agent, on its triggers: a runner stopping, a base branch
failing, new proposals, a note addressed to it, or a schedule. **Dry run** asks an
agent what it would do and carries out nothing.

    agent-pipeline crew                      # the roster
    agent-pipeline crew run steward --dry-run
    agent-pipeline crew board

## Comms and voice

The comms bar along the bottom of every screen runs the ship by talking to it (press `/` to type). Plain commands answer at once: "show shop", "open the bridge", "start the runner on api", "stop the mobile runner", "merge api 52", "queue shop 12", "try mobile 64". "Merge" works on any open pull request: the pipeline's are approved and merged, and others (Dependabot's, yours) are merged the way their system's screen does, once GitHub's requirements are met. With `release.promoteFrom` set, a Dependabot update aimed at production is refused there and brought over instead: "bring api 610 to dev" (read back first, since it closes the original). The first officer also sees each pull request's branch, where it merges, who opened it and whether its checks pass, so "is api 611 ready?" gets an answer. Anything else goes to the first officer (the crew lead's name, on a quick model), which sees a summary of every system and answers in a sentence or two, running commands when you ask for something. Commands run through the same routes as the buttons, with your authority. Anything that cannot be undone (stopping a runner, merging, sending back, switching the crew or the model) is read back and waits for "confirm" or "cancel".

Voice is optional and stays on this computer: a local [faster-whisper](https://github.com/SYSTRAN/faster-whisper) model turns speech into text, and [Piper](https://github.com/OHF-Voice/piper1-gpl) voices speak. To set it up (an NVIDIA GPU makes it answer in well under a second; the CPU takes many seconds):

```sh
python -m venv ~/.agent-pipeline/voice/venv
~/.agent-pipeline/voice/venv/Scripts/python -m pip install faster-whisper piper-tts nvidia-cublas-cu12 "nvidia-cudnn-cu12>=9,<10"
```

(`venv/bin/python` outside Windows; leave out the two NVIDIA packages without an NVIDIA GPU.) The model, about 1.5 GB, downloads the first time you speak. Then the comms bar shows **Listen**, which acts on what starts with "Computer" or "Captain to bridge" (say just the wake words, and after a short tone it takes the next thing you say). Once it has acted on something, the conversation stays open: for 10 seconds after its answer (30 after a read-back waiting for confirm or cancel), counted from when you start speaking, a follow-up needs no wake word, and each follow-up starts the 10 seconds again; after that, or when you press Escape, it waits for the wake words, and **Hold to talk** (or hold the `` ` `` key), which acts on anything said while held. What it heard is shown as a caption. Speech is matched by how it sounds, not how Whisper spelled it: "Captain tabridge" wakes the ship, and a repo or crew name is found even when Whisper spells it differently. Whisper is told the names of your systems, crew and stations, and the first officer knows it is reading speech, so it reads past a misheard word or asks which you meant.

For voices, put Piper voices (each an `.onnx` file and its `.onnx.json`, from [rhasspy/piper-voices](https://huggingface.co/rhasspy/piper-voices)) in `~/.agent-pipeline/voice/voices`. The crew starts with `en_US-lessac-high` for the ship, `en_US-ryan-high` for the crew lead, `en_GB-cori-medium`, `en_GB-northern_english_male-medium`, `en_US-kristin-medium` and `en_GB-alba-medium` for the others, and gives crew added later a speaker of their own from the `en_GB-vctk-medium` pack; change any of them under **Voices** on the Crew screen, with ▶ Play to hear one. The first officer answers comms in its voice, each crew member answers its Deck chat in its own, and new crew notes are announced, except in quiet hours and except a note left while answering a chat, which was already heard as the answer (22:00 to 07:00 unless you change them). **Voice on** switches speaking on or off for a screen; Escape stops a sentence. The mic does not listen while the ship speaks, and with the page open in several tabs, one listens and one speaks.

### The big screen

For a projector or a TV across the room, **Big screen** in the sidebar (or "Computer, show the big screen") shows the ship sized to the screen: the crew at their stations, what needs you, every system, the ship's log, and comms as large captions with read-backs you answer by saying "confirm" or "cancel". It needs no mouse. **F** fills the display. Hold **B** or **.**, the black-screen button of most presenter clickers, to talk. "Show the bridge" goes back.

### The Holodeck

A design session with a panel of specialists, on the big screen. Say "Computer, Holodeck session on shop about the checkout flow" (or pick a system and topic under **Holodeck**), and the panel works through it with you: **Iris** the architect, **Max** the systems engineer, **Theo** the senior engineer, **Juno** the designer and **Ruth** the product lead. A board in the middle shows the design as the panel draws it (system diagrams, data models, flows, sequences, screens), with the specialists either side, lit as they speak, each in a voice of their own.

- **Who is in the room.** Everyone on the panel, with **Ruth** the product lead in the chair, unless you pick otherwise: tick who is in the room and choose the chair when you start, or under **Room** during the session, or by voice ("bring Juno in", "Theo can go", "make Iris chair"). Only those in the room speak, draw, or sit at the table in 3D. The chair opens the session, answers what is put to the room as a whole, drafts the stories and wraps up. The crew stay at their stations: the computer says only the room's own lines ("Resuming …", "The design note is saved").
- **Talking.** Each turn, a quick step picks who should answer (one to three of those in the room); they answer in turn, each hearing the ones before. Call one by name or role to ask them ("Juno, what does the user see?", "Computer, ask Max about the restarts"); names are matched by sound, so "Juneau, …" reaches Juno. What you say while they talk is answered next. The conversation stays open between speakers, so you need the wake words only to start.
- **The code.** Those who read the code do, read-only, so what they say is about what is really there. The product lead works from the conversation.
- **The board.** When the conversation settles something, a specialist asks for it to be drawn; the drawing waits for your yes ("yes", or **Put it up**) and every version is kept: "go back", the arrows, or "show the data model" to switch boards. Drawings are HTML and SVG, shown in a sealed frame that runs no scripts and loads nothing. Zoom in with the wheel, a pinch or **+**, drag to move around, **Fit** to see it whole, **Full screen** to fill the screen with it.
- **The stories on the board.** "Show the stories" (or **Draft stories**) has the chair draft them onto a **Stories** tab, filing nothing: each story with its checklist, the decisions it builds, and buttons for the boards that go with it. Talk it through ("Ruth, split the save story"), say "show the stories" again to redraft, and wrap up when it is right: this is where you approve them.
- **Under the crew.** Each specialist works under a department head: the architect and systems engineer under Systems, the senior engineer under Engineering, the designer under Science, the product lead under Operations. They start with what their head has noted about the system, and the head is told what was decided. Edit them under **Panel**: name, role, head, model, whether they read the code; add or remove specialists; their voices are under **Voices** on the Crew screen.
- **The shelf.** Your own design artifacts from claude.ai (a design system, a page), copied to this computer so the room can use them hands free. The panel's model calls cannot reach claude.ai artifacts, so a Claude Code session copies them: ask it to "sync the shelf", and it reads the artifact and runs `agent-pipeline shelf add <its files> --title "Shop look" --repo <owner/name> --about "…" --url <artifact link>` (`shelf list`, `shelf remove <id>`). In a session on that system, "put up Shop look" (or "From the shelf…" above the board) puts it on the board at once, as it is. A design system becomes one board: a poster of its logo, palette and type on the left, which the 3D room paints too, and each component's live preview on the right, on the flat screen. The panel is told what is on the shelf and may put an item up when it bears on what is being designed; they read it in words (its guidelines, components and tokens), never redraw it, and hold new drawings to it. A story that needs it carries those words into its issue, with a mark naming the item. Each item is one folder in `~/.agent-pipeline/holodeck/shelf/<id>/`: a reference card (`CARD.md`: what it is, where it came from, every file in it) and the artifact's own files, as provided (logos, fonts, tokens, components). When a story's issue carries an item, the runner puts that whole folder in the story's worktree at `.shelf/<id>/`, kept out of git, and tells the planner and builder it is there; the builder ships what the product needs with `shelf-copy .shelf/<id>/<file or folder> <where in the project>`, which copies files as they are (fonts too) and only within the project. The shelf is a copy: sync it again after changing the artifact.
- **Wrapping up.** "Wrap up" (or "guess we can wrap up") has the chair write a design note: decisions, open questions, the boards, the stories agreed, and the transcript, in `~/.agent-pipeline/holodeck/notes/`. Written up in the room is approved: each story becomes a GitHub issue in your name at once, in build order, with its design, and is **not queued**, so the pipeline starts only when you queue it. Stories this session left waiting on the Proposals go too; a story GitHub refuses stays on the Proposals, and the chair says why. The Stories tab then shows each issue's number. When the session has two stories or more, the wrap-up also makes an **epic**: one issue over them whose task list names them in build order (and links them as GitHub sub-issues), also not queued. Queue the epic and the pipeline builds its stories one after another; queue a story and it builds just that one. A later wrap-up of the same session adds its new stories to the same epic; a session with one story gets no epic. The department heads are told on the crew board, quietly: nothing of theirs is read aloud while you are in the room. "End the session" closes it.
- **Stories that cover the design.** Every decision that needs code lands in a story. A change to how the system is built inside (its storage, locks, or how it is laid out) gets a story of its own, ahead of the features that need it; the chair adds any story the panel did not name, and says so. If the design stores data and nobody drew its data model, the wrap-up draws one first.
- **Designs go with the stories.** Each story carries the boards its builder needs (architecture, data model, deployment) and the decisions it builds. Open a board from the story's card on **Proposals**; the GitHub issue has them as a Design section with each board in words and its drawing's source folded away. Wrapping up a session again reads what it filed before from the Proposals, so none is filed twice, and gives a story still waiting the design as it stands now.
- **Past sessions.** Every session that ends is kept, and listed under **Past sessions**. **Open** shows one read-only, nothing spoken or run: its boards with every version, what it decided and left open, and the whole conversation. **Resume** makes it the open session again, so the panel carries on where it stopped, another day; wrap up a session you ended without one. By voice: "Computer, open the last Holodeck session on shop", "resume the checkout session", and "close it". A resumed session shows its conversation without reading it aloud again.
- **In 3D and in VR.** **3D view** shows the session as a room in the page: the board on the far wall, the panel around a table, a caption in front of you, and each voice coming from where its speaker sits (with headphones). Drag to look around; click a board's title, a version arrow, or **Put it up** and **Leave it**. Walk to the board with the wheel, W and S, or **Go to the board** (and **Back to my seat**); those you pass fade so they do not stand in the way. With a VR headset running through SteamVR (a PS VR2 with Sony's PC adapter, for one), **Enter VR** puts you in the same room in Chrome or Edge, seated at the table and facing the board (hold the grip for a second to be seated again): point a controller and pull the trigger to press, pull it anywhere else to talk, point at the board and squeeze the grip to step up to it (squeeze again to go back to your seat), push the thumbstick forward or back to walk, and left or right to step through versions. It is only a view: the session, comms and the flat screen carry on, the projector keeps showing the flat Holodeck, and **Leave VR** (on the table, on screen, or "Computer, leave VR") puts you back where you were. "Computer, enter VR" brings up the button, since a browser opens a headset only on a press. The room is loaded only when you open it.

Each answer is a model run (Sonnet unless you change it; Haiku picks who speaks), counted in Usage like the rest.

## Auto-merge with a warning

`autoMerge: 'low'` and `autoMerge: true` merge the moment checks pass, as above. The
object form adds a warning period with a Hold:

    autoMerge: { upTo: 'low', graceMinutes: 10, method: 'squash' }   // upTo: 'low' or 'ordinary'

The UI applies it, once a minute, to the runner's pull requests. One merges itself only
if all of these hold:

- its checks pass on GitHub
- every story passed review
- its risk is within `upTo`
- you have not held it
- the base branch's setup passes
- plan usage is under the pause line

First it says "Merges itself at 11:40" on the Approvals screen, and on Discord, with
**Hold** and **Merge now**. A new push restarts the wait. Held changes never merge
themselves. The UI must be running for this form to merge anything.

## Discord

One bot, one private channel, one person. In Limits, Discord:

1. Paste a bot token from the Discord Developer Portal. Switch on Message Content
   Intent on the bot's page, and add the bot to a private server of your own.
2. Make a pairing code and type `/pair` with it in the channel.

From then on the bot acts only for your account, in that channel and the threads
under it. The token is stored in `~/.agent-pipeline/secrets.json`, never in a
repo and never in the page.

**What it sends** is set per kind of event: Send now, In the digest (7 am, hourly, or
both), or Off. The kinds are blockers, questions, crew asks, auto-merge warnings,
merges, pull requests ready, held changes, plan usage lines, the morning brief,
findings, proposals and daily usage. Quiet hours and a daily cap apply to everything
but blockers.

**Which agents talk:** the messenger agent (Crew lead by default) speaks for the crew.
Each agent's `discord` setting is `via-messenger`, `direct` (sent at once in its own
name) or `off`.

**Answering:**
- **Approve or Decline** on a crew ask.
- **Reply** under an agent's question: the reply goes back to it.
- **Approve, then Confirm** within a minute, on a held pull request. This can be
  switched off in Limits.
- **Hold** or **Merge now** on an auto-merge warning.
- Commands: `/status`, `/pause` and `/resume` a runner, `/ask` an agent, `/brief`,
  `/quiet` for some hours, and `/look`.

**Looking into something:** write in the channel in plain words, such as "look into
why the notes save fails in shop". The bot works out the repo and opens a
thread. A read-only agent looks at the code, the git history and the run logs, and
answers there with its evidence. Its cap is `lookCapUsd` ($1 by default), and none
run past the crew's plan-usage line.
- **Make it a story** opens a queued issue.
- **Add as proposal** keeps it for later.
- **Open a chat** starts a code chat mirrored into the thread, which can open a pull
  request.
- **A reply** in the thread digs further.

Changing settings, trust and the auto-merge rule stays in the UI.

## What agents can and cannot do

Every stage runs with an allow list, and anything off the list is denied. The planner and reviewer can only read. The implementer can edit files in its worktree and run the commands in `agentCommands`. No agent is given permission to commit, push, install packages, or open or merge a pull request; the runner does that, after the checks and the review pass. The config is read from your main checkout, so an agent cannot turn `autoMerge` on.

An allow list is not a sandbox. An agent that may run the tests can also write a test, and that code runs as you. To contain it, use a [box](#boxes-run-the-code-in-a-container).

## Where things live

- `~/.agent-pipeline/` holds settings, the usage ledger, the list of repos, and each run's prompts, outputs and logs.
- Worktrees go in `../<repo>-agents/` next to the repo: `story-<n>` for each story and `batch` for the batch branch. A blocked story's worktree is kept so you can look at it; the others are removed.
- Run records for the batch plan and the shared work are filed under issue 0.
- The UI listens on 127.0.0.1 only and its API needs a token that only the served page has.
