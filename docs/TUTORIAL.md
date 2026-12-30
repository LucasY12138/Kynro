# Kynro: A Complete Beginner's Tutorial

**English** | [繁體中文](TUTORIAL.zh-TW.md)

This tutorial assumes you have never used an AI coding tool. It starts with getting an AI plan and ends with you directing a team of AIs that write code in parallel. It covers version `0.1.0-beta.0`.

**In a hurry?** If you already have an account and a CLI, go to [chapter 4](#install). If you only want team mode, go to [chapter 7](#team).

## Contents

1. [What is Kynro?](#what)
2. [Get an AI plan](#plan)
3. [Prepare your computer: Node.js, Git and an AI CLI](#prepare)
4. [Install Kynro](#install)
5. [First launch](#first-run)
6. [Solo mode: work with one AI](#solo)
7. [Team mode: direct several AIs](#team)
8. [How to write good instructions](#prompts)
9. [More team examples](#examples)
10. [Approvals and safety](#safety)
11. [Limits, settings and cost](#usage)
12. [Leave, resume and run in the background](#sessions)
13. [Common problems](#faq)
14. [Command cheat sheet](#cheatsheet)
15. [Update and uninstall](#uninstall)

---

<a id="what"></a>
## 1. What is Kynro?

Kynro is a control desk for AI coders that runs in your terminal. It is **not an AI itself and includes no AI usage**. It directs the official AI tools you have signed in to on your computer.

```text
You ──► Kynro ──► Codex (your ChatGPT account)
              ├─► Antigravity (your Google account)
              └─► Claude Code (your Claude account, experimental)
```

A few words to know first:

| Term | Meaning |
| --- | --- |
| Terminal | A window where you type commands. On macOS press `⌘ + Space` and search for `Terminal` |
| CLI | A program you use in the terminal |
| Provider | The AI supplier: `codex`, `agy` (Antigravity) or `claude` |
| Master | The lead AI that currently talks to you and makes plans |
| Member ID | The name of each AI on the team, such as `codex#1` or `agy#1` |
| Session | A saved record of your work that you can resume later |
| Commit | A save point in Git |
| Worktree | A separate copy of the project, so AIs can work at once without overwriting each other |

---

<a id="plan"></a>
## 2. Get an AI plan

Kynro uses your own AI accounts, so you **sign up or subscribe on each provider's official site**. Kynro does not sell plans and does not need an API key.

| Provider | Account | Official plans page | Use in Kynro |
| --- | --- | --- | --- |
| **Codex** | ChatGPT | [chatgpt.com/pricing](https://chatgpt.com/pricing) | Solo and team mode |
| **Antigravity** | Google | [antigravity.google/docs/plans](https://www.antigravity.google/docs/plans) | Solo and team mode |
| **Claude Code** | Claude | [claude.com/pricing](https://claude.com/pricing) | Experimental; **cannot join a team or edit files yet** |

### Which one should I get?

- **Just trying it out:** start with either Codex or Antigravity.
- **Team mode (recommended):** get Codex **and** Antigravity, so one writes and the other reviews.
- **One plan is enough for a team:** you can run two Codex members (`codex#1`, `codex#2`), but they share one usage limit.
- **Don't buy a Claude plan only for Kynro**, because its support is limited today.

### Before you pay

1. Prices, free allowances and regional availability change often. **Trust the official page**, and check that the plan includes Codex or Antigravity.
2. Start with the lowest tier, billed monthly. Upgrade only if you run out.
3. Usage usually has a 5-hour limit and a weekly limit. Team mode uses several AIs at once, so it consumes them faster.
4. Check your account's overage or automatic credit purchase setting. Turn it off if you don't want extra charges.
5. A ChatGPT subscription and the OpenAI API are billed separately. Kynro does not need API credit.

---

<a id="prepare"></a>
## 3. Prepare your computer

macOS and Linux are supported. On Windows you need WSL2 (experimental); native Windows is not supported yet.

> Copy the text in each code box into the terminal one line at a time and press `Enter`.

### 3.1 Install Node.js and Git

- Node.js: install version **24.12 or later** from [nodejs.org](https://nodejs.org/).
- Git: install version **2.25 or later** from [git-scm.com](https://git-scm.com/downloads).

Reopen the terminal and check:

```sh
node -v
git --version
```

A version number such as `v24.12.0` means it worked.

If you are new to Git, also set the name and email shown on your save points:

```sh
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
```

### 3.2 Install and sign in to an AI CLI

Install only those you have an account for.

**Codex** ([official guide](https://developers.openai.com/codex/cli/))

```sh
npm install -g @openai/codex
codex login
```

When the browser opens, sign in with your **ChatGPT account**, not an API key.

**Antigravity** ([official guide](https://www.antigravity.google/docs/cli/install))

```sh
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy login
agy login --status
```

**Claude Code** (optional, experimental, [official guide](https://code.claude.com/docs/en/setup))

```sh
curl -fsSL https://claude.ai/install.sh | bash
claude auth login
```

If you see `command not found`, reopen the terminal and try again.

---

<a id="install"></a>
## 4. Install Kynro

Installing from source is recommended for now:

```sh
git clone https://github.com/LucasY12138/Kynro.git
cd Kynro
npm ci --ignore-scripts
npm run build
npm link
```

Check it:

```sh
kynro help
```

A list of commands means Kynro is installed.

Next, check that your AIs are ready. This sends no prompts to them:

```sh
kynro doctor
```

| Shown | Meaning | What to do |
| --- | --- | --- |
| `[OK]` | Ready | Continue |
| `[AUTH_REQUIRED]` | Installed but not signed in | Run `kynro connect codex` (or `agy`) for sign-in steps |
| `[MISSING]` | CLI not found | Return to [section 3.2](#prepare), or ignore it if you won't use that AI |
| `[EXPERIMENTAL]` | Experimental and limited | Normal for Claude |

**You can start once `codex` or `agy` shows `[OK]`.**

---

<a id="first-run"></a>
## 5. First launch

### 5.1 Create a practice project

Practice here before using Kynro on important work.

```sh
mkdir ~/hello-kynro
cd ~/hello-kynro
git init
printf 'node_modules/\n.kynro/\n' > .gitignore
echo "# Hello Kynro" > README.md
git add .
git commit -m "Initial commit"
```

**Don't skip the commit:** team mode needs at least one. The `.kynro/` line in `.gitignore` keeps local records out of Git.

### 5.2 Launch

```sh
kynro
```

The default Master is Codex. If you only have Antigravity, use:

```sh
kynro --provider agy
```

You type in the box at the bottom. Below it are your connected AIs and their remaining limits; `*` marks the current Master.

### 5.3 Useful keys

| Key | Action |
| --- | --- |
| `Enter` | Send |
| `Ctrl+J` | New line |
| `/` | Open the command menu; `↑` `↓` choose, `Tab` completes |
| `Esc` | Interrupt running work |
| `y` / `n` | Allow / deny a request from the AI |
| Mouse wheel, `PgUp` / `PgDn` | Scroll |
| `Ctrl+C` twice, or `Ctrl+D` | Exit |

> **Two kinds of command:** type `kynro doctor` in the normal terminal, and `/doctor` inside Kynro. Everything below that starts with `/` goes inside Kynro.

---

<a id="solo"></a>
## 6. Solo mode: work with one AI

Describe what you want in plain language, without a `/`.

**Step 1: ask for something small**

```text
Create greet.mjs exporting greet(name), which returns "Hello, <name>!".
Then create greet.test.mjs with node:test and run node --test.
```

When it finishes, you see the changed files (`Applied`) and the test result (`PASS` / `FAIL`).

**Step 2: follow up**

```text
If name is an empty string, return "Hello, friend!" instead. Add a test for it.
```

**Step 3: ask another AI to check**

```text
/model agy
Check greet.mjs for missed edge cases. Only report; do not change anything.
/model codex
```

Send these one line at a time, waiting for each to finish. If a `/model` switch fails, your current Master stays in place.

**Step 4: exit Kynro, check the work and save it**

```sh
git status
git diff
git add .
git commit -m "Add greet function"
```

`git diff` does not show the contents of brand-new files, so open those in your editor.

**When should I use solo mode?** For small changes, questions, and work you want to steer as you go. Solo mode edits your files directly, so commit first to have something to compare against.

---

<a id="team"></a>
## 7. Team mode: direct several AIs

### 7.1 The workflow

```text
/dev        form a team
  ↓
/plan       the lead AI splits the work into tasks
  ↓
/tasks      you check the plan
  ↓
/run        members work in separate copies, and tests run automatically
  ↓
/review     another AI reviews; approved work is written to your project
  ↓
git commit  you check and save
```

The key point: **after `/run`, your project has not changed. Files are written only when `/review` approves them.**

### 7.2 Requirements

- The project is a Git repository with at least one commit.
- The target files have no uncommitted changes.
- Tests run with `node --test`. **There must be at least one test, and all must pass.**
- Tests run in a restricted environment. They cannot rely on `node_modules`, write files or start other programs, and may have no network access.
- Members work on text files only.

Team mode therefore suits plain JavaScript or TypeScript logic best today. For Python, or projects whose tests need installed packages, use solo mode.

### 7.3 Full example: build a calculator

Stay in `hello-kynro`. Check that `git status` shows no unsaved changes, then run `kynro`.

#### Step 1: form a team

```text
/dev codex:lead agy:backend
```

The format is `/dev <AI>:<role>`, separated by spaces. The roles are `lead`, `planner`, `frontend`, `backend`, `reviewer`, `qa` and `general`.

If you only have Codex:

```text
/dev codex:lead codex:backend
```

The members are then `codex#1` and `codex#2`, so replace `agy#1` with `codex#2` below. Antigravity alone works the same way: `/dev agy:lead agy:backend`.

- **The team must include the current Master**, or automatic planning won't work.
- On macOS or in tmux, Kynro opens a monitor window for each member. You can allow this if the system asks. To skip it, add `--no-terminal` after `/dev`.
- A role is a hint to the AI, not a permission limit.

#### Step 2: give the goal

This is **one single instruction**. Paste it and press `Enter`:

```text
/plan --auto Build a calculator with JavaScript ES modules, using only Node built-ins. Split it into three tasks: (1) add.mjs exports add(a,b), with tests in add.test.mjs; (2) multiply.mjs exports multiply(a,b), with tests in multiply.test.mjs; (3) calculator.mjs exports calculate(op,a,b), where op is "add" or "multiply", imports the functions from ./add.mjs and ./multiply.mjs, and throws an Error for any other op, with tests in calculator.test.mjs. Tasks 1 and 2 are independent and go to different members; task 3 depends on 1 and 2. The claimedPaths of each task must include its own source and test files. Each task title must state the file names, function signature and behavior.
```

On success you see something like:

```text
[OK] Plan validated (mode=parallel, waves=[add,multiply] -> [calculator])
```

This means `add` and `multiply` run together, and `calculator` starts once both are approved. The AI may choose different task IDs, so **use the IDs on your screen in the commands below**.

#### Step 3: check the plan

```text
/tasks
```

Check three things:

1. Every task has an owner.
2. The dependencies (deps) are in the right order.
3. The task titles are clear, because members rely mainly on the title to know what to do.

If it isn't right, adjust your request and run `/plan --auto` again. To change an owner:

```text
/assign multiply agy#1
```

#### Step 4: run the first batch

```text
/run --ready
```

`--ready` means "run every task that can start now". On success:

```text
Tests passed for multiply. Run /review multiply <reviewerId>.
Tests passed for add. Run /review add <reviewerId>.
```

#### Step 5: cross-review

**The reviewer cannot be the author.** If `codex#1` wrote `add` and `agy#1` wrote `multiply`:

```text
/review add agy#1
/review multiply codex#1
```

Only `verified=true` means approved. The files are now in your project.

`verified=false` means the reviewer wants changes and nothing was written. Pass the comments to the author and try again:

```text
/chat codex#1 Please revise add based on this review: <paste the comments>
/run add
/review add agy#1
```

Each task gets at most two reviews. If it still isn't approved, make a new plan.

#### Step 6: run the next batch

```text
/run --ready
/review calculator agy#1
/tasks
```

You are done when every task shows `VERIFIED`. If `agy#1` wrote `calculator`, use `codex#1` as the reviewer instead.

#### Step 7: check it yourself

Leave Kynro (`/quit`), then:

```sh
node --test
git status
git add .
git commit -m "Add calculator"
```

Congratulations, you have finished your first AI team project!

### 7.4 Talk to the team

| Purpose | Example |
| --- | --- |
| Tell one member | `/chat agy#1 Use AUTH_401 for every sign-in error` |
| Tell everyone | `/broadcast All dates are ISO 8601 UTC strings` |
| Ask for a discussion | `/discuss Should cart totals use integer cents or decimals?` |
| List members | `/agents` |
| Change a role | `/team role agy#1 reviewer` |

- Messages are only communication and **do not edit files**. Members receive recent messages as context the next time they `/run`.
- Every message uses some of your limits. `/discuss` lasts up to two rounds, and every member speaks in each round.

### 7.5 Other ways to run tasks

Create a single task yourself and name the files it may change:

```text
/plan Add farewell(name) to greet.mjs, returning "Goodbye, <name>!", with tests
/run task-1 greet.mjs greet.test.mjs
/review task-1 agy#1
```

Without `--auto`, the AI does not split the work. The whole text becomes one task, always with the ID `task-1`.

> **A small trap:** don't let the first word be `login`. `/plan login` is a built-in demo that creates four sample sign-in tasks.

### 7.6 Team mode rules

- **Between run and review, don't commit, edit the target files or switch `/model`.** The result may become invalid and need a rerun.
- **Commit after the whole batch is `VERIFIED`.** You must commit before a later task changes the same files.
- **Retry a failed task by its ID**, such as `/run add`. `/run --ready` does not rerun failed tasks.
- **For a new goal, exit and run `kynro` again.** A clean session keeps old and new tasks apart.

---

<a id="prompts"></a>
## 8. How to write good instructions

Use this formula: **goal + files + behavior + limits + how to check it**

| Weak | Strong |
| --- | --- |
| Make a login | In `auth.mjs`, export `validateLogin(email, password)`. Return `EMAIL_INVALID` for a bad email, `PASSWORD_SHORT` for under 8 characters, and `OK` on success. Put tests in `auth.test.mjs` |
| Fix the bug | `total([])` should return `0` but throws a TypeError. Fix `cart.mjs`, add a test that reproduces it, and change no other files |
| Improve the code | Move the repeated formatting in `report.mjs` into one function. Output must not change and all existing tests must pass |

### Team mode needs more detail

Team members **cannot see your whole project**. The planner receives only your goal and the member list. Each worker receives only its task title, its own files and recent messages. So include in your goal:

- Exact file paths.
- Function names, parameters and return values.
- Which tasks can run together and which must wait.
- A separate test file for each task.
- A request that the planner put these details in the task titles.

Don't know the project well? Ask in solo mode first:

```text
Read this project and tell me which files and functions a discount code feature would touch. Don't change anything yet.
Then write a goal I can use with /plan --auto, including files, function signatures, dependencies and tests.
```

### A template to copy

```text
/plan --auto Goal: <one sentence>. Use only Node built-ins. Task A: in <file>, implement <signature and behavior>, with tests in <test file>. Task B: in <file>, implement <signature and behavior>, with tests in <test file>. A and B are independent and go to different members. Task C: in <file>, combine A and B, with tests in <test file>; it depends on A and B. Each task title must include the full file names, interface and behavior, and claimedPaths must include the source and test files.
```

---

<a id="examples"></a>
## 9. More team examples

In each example, form the team and plan first, then follow `/tasks` → `/run --ready` → `/review`.

### Example A: sign-in validation (split work)

```text
/dev codex:lead agy:frontend
/plan --auto Build sign-in validation logic using only Node built-ins. Task one: validate.mjs exports validateLogin({email,password}), returning an array of error codes, EMAIL_INVALID and PASSWORD_SHORT (under 8 characters), with tests in validate.test.mjs. Task two: messages.mjs exports toMessage(code), turning those two codes into friendly English messages and returning "Unknown error" for any other code, with tests in messages.test.mjs. The tasks are independent and go to different members. Titles must contain the full specification.
```

### Example B: add tests to existing code

Replace the file names with ones from your project:

```text
/dev codex:lead agy:qa
/plan --auto Add tests to existing code without changing behavior. Task one touches only src/cart.mjs and src/cart.test.mjs and tests an empty cart, one item and several items. Task two touches only src/coupon.mjs and src/coupon.test.mjs and tests valid, expired and missing coupons. claimedPaths must include both the source and test files so members can see the code. The tasks go to different members.
```

### Example C: discuss before building

```text
/dev codex:lead agy:reviewer
/discuss We need to store to-do items for one user, under 1000 records. Should we use a JSON file or SQLite? Give reasons.
/broadcast Decision: use a JSON file; each record is {id, title, done}
/plan --auto <a specific goal based on the decision>
```

The planner does not automatically receive the earlier discussion, so repeat the decision in `/plan --auto`.

### Example D: a one-off request

Run this in the normal terminal, without opening the Kynro screen:

```sh
kynro run "Explain what this project does in three sentences"
```

---

<a id="safety"></a>
## 10. Approvals and safety

In solo mode, the AI stops and asks before doing anything risky:

| Action | What happens |
| --- | --- |
| Read or edit project files, run common tests | Allowed |
| Install packages, `git commit`, `git push` | Asks you |
| Delete folders, `git reset --hard` and similar | Asks you |
| Read `.env`, SSH keys, credentials, or files outside the project | Denied |

When an approval card appears, read **Action** (what will run) and **Directory** (where):

- You understand and agree: press `y`.
- You don't understand or don't agree: press `n`, then ask the AI "Why do you need to run this command?"
- You want to decide later: press `Esc`, then use `/approve <ID>` or `/deny <ID> <reason>`.

Each approval works once and expires after 15 minutes.

**Safe habits**

1. Commit before you start.
2. Never paste passwords or API keys into the conversation.
3. Your prompts and related code are sent to the AI provider you choose. Check your company's policy before using it on company code.
4. An approved AI review doesn't mean there are no bugs. Read important code yourself.

---

<a id="usage"></a>
## 11. Limits, settings and cost

```text
/usage
/settings
```

`—` or `Unknown` means the provider has not reported a figure. It does not mean you have run out or that usage is free. Claude shows its limits only after your first message.

| Setting | Effect |
| --- | --- |
| `/settings forbid-extra-cost on` | On by default. Avoids providers **known** to risk overage charges. Keep it on |
| `/settings allow-provider claude` | Allows Claude in this project |
| `/settings allow-experimental on` | Allows experimental providers. Set it again after restarting a session |

After the last two settings, you can talk to Claude with `/model claude`. It cannot edit files, run commands or join a `/dev` team.

> `forbid-extra-cost` is not a billing guarantee. The reliable way is to turn off overage in your provider account.

**To save usage:** use solo mode for small jobs, keep teams to two members, use `/discuss` sparingly, and write clear requirements from the start.

**What if I run out?** Kynro tries to switch the Master to another available AI, and pauses if none is suitable. After a switch notice, check what has already changed before you resend the request.

---

<a id="sessions"></a>
## 12. Leave, resume and run in the background

Kynro shows a resume command when you exit. Later, in the **same project folder**, run:

```sh
kynro sessions
kynro --session sess_xxxxxxxx
```

Running `kynro` alone starts a new session.

By default, leaving pauses the work. To keep it running after you close the window, first enter:

```text
/background 30 --confirm
```

`30` is minutes, up to 480. This still uses your limits, and anything needing approval waits for you. Your computer must stay on and awake.

| Command | Difference |
| --- | --- |
| `/quit` | Leaves the screen; work continues if background mode is on |
| `/stop` | Stops all work and exits |

---

<a id="faq"></a>
## 13. Common problems

| Problem | Fix |
| --- | --- |
| `kynro: command not found` | In the Kynro folder run `npm run build` and `npm link`, then reopen the terminal |
| `npm link` reports `EACCES` | Don't use `sudo`. From the Kynro folder, use `npm run kynro -- --cwd ~/hello-kynro` instead |
| `[AUTH_REQUIRED]` | Run `codex login` or `agy login`, then `kynro doctor` |
| Signed in, but it can't edit files | Run `kynro doctor`. `highRiskDisabled=true` means your CLI version is unverified; check the supported range it shows |
| Claude shows `[SKIP]` in a team | Expected. It cannot join teams yet; use `codex` and `agy` |
| `Include the current Master in /dev...` | The team lacks the current Master. If that is Codex, run `/dev codex:lead agy:backend` |
| `Git repository has no commits yet` | Run `git add .` and `git commit -m "Initial commit"`, then `/dev` again |
| `Invalid Master task proposal` or a JSON error | The AI replied in the wrong format. Run it again, or make the goal simpler and clearer |
| `Existing user change: ...` | A target file has unsaved changes. Commit first |
| `Tests failed` | Read the error, tell the author with `/chat`, then `/run <taskId>` |
| Tests pass normally but fail in team mode | They may use `node_modules`, the network, file writes or child processes. See the [requirements](#team) |
| `No ready tasks` | Check `/tasks`. A task may be waiting for `/review`, or failed and need a retry by ID |
| `Self-review forbidden` | Choose a reviewer who is not the author |
| `Workspace changed...` or `Stale candidate...` | The project or Master changed during the work. Run `/run <taskId>` again, then review |
| Can't select text with the mouse | Hold `Option` (iTerm2), `Fn` (macOS Terminal) or `Shift` (Linux) while dragging |
| Don't want full screen | Run `kynro --no-alt-screen` |

See [Troubleshooting](troubleshooting.md) for more.

---

<a id="cheatsheet"></a>
## 14. Command cheat sheet

### In the normal terminal

| Command | Purpose |
| --- | --- |
| `kynro` | Start a new session in the current folder |
| `kynro doctor` | Check installation, sign-in and limits |
| `kynro connect codex` | Show sign-in steps |
| `kynro usage` | Show limits |
| `kynro sessions` | List past sessions |
| `kynro --session <ID>` | Resume a session |
| `kynro --provider agy` | Choose the starting Master |
| `kynro --cwd <folder>` | Choose the project folder |
| `kynro run "<request>"` | Run one request and exit |

### Inside Kynro

| Command | Purpose |
| --- | --- |
| `/help`, `/status`, `/doctor`, `/usage` | Help, status, diagnostics, limits |
| `/connect [provider]` | Sign-in steps |
| `/model [provider[/model]]` | Show or switch the Master |
| `/dev codex:lead agy:backend` | Form a team |
| `/agents`, `/team role <member> <role>` | List members, change a role |
| `/plan --auto <goal>` | Let the AI split the work |
| `/plan <task>` | Create a single task |
| `/tasks` | Show tasks |
| `/assign <task> <member>` | Change the owner |
| `/run --ready` | Run all ready tasks |
| `/run <task> [files...]` | Run or retry one task |
| `/review <task> <member>` | Review, and write to the project if approved |
| `/chat`, `/broadcast`, `/discuss` | Message one, message all, discuss |
| `/approve <ID>`, `/deny <ID> [reason]` | Allow, deny |
| `/settings` | Show or change settings |
| `/background <minutes> --confirm` | Run in the background |
| `/resume [ID]` | List or resume sessions |
| `/quit`, `/stop` | Leave, or stop and leave |

---

<a id="uninstall"></a>
## 15. Update and uninstall

To update, run this in the Kynro source folder:

```sh
git pull
npm ci --ignore-scripts
npm run build
```

To uninstall:

```sh
npm unlink -g kynro
```

Each project's Kynro records are in its `.kynro/` folder. Deleting that folder **permanently removes the project's session history**, but not your code.

Uninstalling Kynro does not cancel your AI subscriptions. Cancel them on each provider's site.
