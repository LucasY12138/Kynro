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
| Master | The lead AI that talks to you. Once you have a team, it hands your requests to the members |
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
| **Claude Code** | Claude | [claude.com/pricing](https://claude.com/pricing) | Experimental; can join a team, but **not plan, and not edit files in solo mode** |

### Which one should I get?

- **Just trying it out:** start with either Codex or Antigravity.
- **Team mode (recommended):** get Codex **and** Antigravity, so one writes and the other reviews.
- **One plan is enough for a team:** you can run two Codex members (`codex#1`, `codex#2`), but they share one usage limit.
- **Don't buy a Claude plan only for Kynro**, because its support is experimental. If you already have one, Claude can implement and review in a team.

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

If the selected AI is unavailable, press `Enter` to pick another agent or view setup instructions. Sign in from another terminal, then choose **Check again**. Your draft stays in the input box until you press `Enter` to send it.

### 5.3 Useful keys

| Key | Action |
| --- | --- |
| `Enter` | Send |
| `Ctrl+J` | New line |
| `/` | Search by name or purpose. Use `↑` `↓` to choose, `Enter` to select and `Tab` to complete |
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

Send these one line at a time, waiting for each to finish. `/model` on its own opens a menu of agents and their available models; type to filter a long list. If a `/model` switch fails, your current Master stays in place.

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
/dev          pick your team from a list
  ↓
your words    say what you want, as in a chat
  ↓
questions     only when something important is unclear; you pick an answer
  ↓
the team      plans, writes, tests and reviews by itself
  ↓
report        what was built, how to run it, and what is still open
  ↓
git commit    you check and save
```

You type `/dev` once. After that you only talk. A change reaches your files **only after its tests have passed and somebody other than its author has reviewed it**.

### 7.2 Requirements

- The project is a Git repository. If it isn't one yet, Kynro offers **Set up Git here**. This makes an empty first commit and leaves your files uncommitted.
- The project's tests run on Node. Kynro uses the `test` script in your `package.json`, or `node --test` when there is none. **Code needs at least one test, and all must pass.** Design tasks with only `.md`, `.css`, `.svg` or `.html` files need none.
- Members work on text files only.

Unsaved work is no problem: the team starts from your files as they are now, including changes you have not committed. For Python and other languages, use solo mode.

> **Good to know:** tests that run with `node --test` are restricted; they cannot write files or start other programs. Other test tools, such as Vitest and Jest, run with your own permissions. They execute code that an AI wrote, so use team mode with them only in projects where you accept that.

### 7.3 Full example: build a calculator

Stay in `hello-kynro` and run `kynro`.

#### Step 1: form a team

```text
/dev
```

Kynro asks about one member at a time. First the model:

```text
Member 1: which agent and model?
❯ Recommended team      planner + implementer + reviewer
  Other templates       UI & frontend, Parallel development, Small changes
  codex · Default
  agy · Default
```

**In a hurry?** Press `Enter` on **Recommended team** and go to step 2.

To build your own team, choose a model, and then a role:

![Choosing a role for the second member](images/choose-role.png)

| Role | What it does |
| --- | --- |
| `planner` | Reads the project and writes a detailed plan. It never changes your files |
| `designer` | Decides layout, colors, type and wording first, as design files that the `implementer` follows |
| `implementer` | Receives the full plan and the specification of its task, and writes code and tests to match |
| `reviewer` | Checks the changes against the plan and writes no code |
| `frontend`, `backend`, `qa` | An `implementer` for one kind of work |
| `lead`, `general` | Write code and review the work of others |

- **Your own role:** type a name that is not in the list, such as `writer`, and choose **Create role**.
- **Plan mode:** press `Tab` in the role list. The member then only plans and never writes code, whatever its role.
- **Done?** From the second member on, the first line is **Start with 2 members** (or 3, or 4). Press `Enter` on it to start.
- `Esc` goes back one step.

You need at least one member that writes code. A planner and a reviewer are optional: without them, the Master (Kynro's lead AI) plans and reviews. One AI plan is enough for a whole team.

To change this later, type `/team`, pick a member, then **Model**, **Role** or **Mode**. `/model` changes the Master's model, not the members'.

#### Step 2: say what you want

Type it as you would tell a colleague, and press `Enter`:

```text
Build a small calculator that can add and multiply, with tests.
```

The Master works out what you need. If something important is unclear, it asks, with the best option first:

![The Master asks where the page gets its date from, with a recommended answer](images/questions.png)

Press `Enter` for the recommendation, a number for another option, or simply type your own answer. Smaller decisions the Master makes itself; you find them in the report.

#### Step 3: let the team work

You can watch, or do something else. The team:

1. writes a plan and splits it into tasks;
2. asks you before it installs npm packages (`y` allows, `n` denies);
3. works on the tasks, several at once where possible, and runs the tests;
4. has each result reviewed, and sends it back to the author if something is wrong, up to three attempts;
5. checks the finished work against your request.

`Esc` interrupts. `/run --all` continues later.

#### Step 4: read the report

![The report: a summary, the files, the tests and the reviewer](images/done.png)

The report shows what was built, how to run it, which files changed, who reviewed them, and what the Master decided without asking. **Want a change?** Just type it. There is no need to commit or restart first.

If the team gets stuck, a menu shows the reason and the choices: try again, explain what to fix, or give the task to somebody else. Closed the menu? `/tasks` reopens it.

#### Step 5: check it yourself

Leave Kynro (`/quit`), then:

```sh
node --test
git status
git add .
git commit -m "Add calculator"
```

Congratulations, you have finished your first AI team project!

#### Advanced: check every plan first

```text
/settings confirm-plan on
```

The team now stops after planning and shows a menu:

| Option | What it does |
| --- | --- |
| **Run the plan** | Carries out the whole plan, up to the report |
| **View the plan** | Shows the full plan: approach, interfaces and the specification of every task |
| **Change the plan** | You say what to change and the `planner` revises it |
| **Reassign a task** | Changes the owner |
| **Discard the plan** | Rejects the plan |
| **Not now** | Decide later |

This is useful for big or delicate changes. `/settings confirm-plan off` goes back to working straight through.

#### Advanced: commands instead of menus

```text
/dev codex:planner codex:implementer agy:reviewer
/plan --auto <goal>        skips the Master and goes straight to the planner
/plan --show
/run --all                 runs, reviews and applies the plan, then reports
```

The format is `/dev <AI>:<role>`, or `/dev <AI>/<model>:<role>` to name a model. Add `:plan` for Plan mode, as in `agy:backend:plan`. If you started with `--monitors`, add `--no-terminal` after `/dev` to skip the windows for this team. With `--no-alt-screen` there are no menus; Kynro prints questions with numbered options, and `Next:` with the next command.

#### Advanced: create your own roles

The quickest way is to type a new name in the role list of `/dev`. `/role` lets you also describe what the role does. Pick how it works:

| Mode | Good for |
| --- | --- |
| `implement` | Receiving tasks and writing files, such as documentation or animation |
| `review` | Checking results, such as security or accessibility |
| `plan` | Reading the project and writing the plan |
| `flexible` | Both implementing and reviewing |

Then type a name and what the role does:

```text
security: Look for injection, leaked secrets and unsafe input
```

The role then appears in `/dev` and `/team`. The member receives your description, and the Master and `planner` assign work by it. Roles are saved in the project for next time.

### 7.4 Talk to the team

| Purpose | Example |
| --- | --- |
| Tell one member | `/chat agy#1 Use AUTH_401 for every sign-in error` |
| Tell everyone | `/broadcast All dates are ISO 8601 UTC strings` |
| Ask for a discussion | `/discuss Should cart totals use integer cents or decimals?` |
| List members | `/agents` |
| Change a member's model, role or mode | `/team` |

- Messages are only communication and **do not edit files**. Members receive recent messages as context the next time they `/run`.
- Every message uses some of your limits. `/discuss` lasts up to two rounds, and every member speaks in each round.

### 7.5 Go step by step

You can also run and review each task yourself:

```text
/plan --auto <goal>     only plans
/tasks                  shows the tasks
/run --ready            runs every task that can start now
/run add                runs or retries one task
/review add agy#1       reviews it and, if approved, writes it to your project
```

Or create a single task and name the files it may change. Without `--auto`, the AI does not split the work; the whole text becomes one task with the ID `task-1`:

```text
/plan Add farewell(name) to greet.mjs, returning "Goodbye, <name>!", with tests
/run task-1 greet.mjs greet.test.mjs
/review task-1 master
```

> **A small trap:** don't let the first word be `login`. `/plan login` is a built-in demo that creates four sample sign-in tasks.

### 7.6 Team mode rules

- **Don't edit the same files while the team works.** Kynro never overwrites your edits. It has the task done again on top of them, which costs time and usage.
- **Commit when you are happy with a result.** It isn't required between requests, but it gives you a point to go back to.
- **After an interruption, use `/run --all`.** It continues where the team stopped.

---

<a id="prompts"></a>
## 8. How to write good instructions

Use this formula: **goal + files + behavior + limits + how to check it**

| Weak | Strong |
| --- | --- |
| Make a login | In `auth.mjs`, export `validateLogin(email, password)`. Return `EMAIL_INVALID` for a bad email, `PASSWORD_SHORT` for under 8 characters, and `OK` on success. Put tests in `auth.test.mjs` |
| Fix the bug | `total([])` should return `0` but throws a TypeError. Fix `cart.mjs`, add a test that reproduces it, and change no other files |
| Improve the code | Move the repeated formatting in `report.mjs` into one function. Output must not change and all existing tests must pass |

### In team mode

A plain request is enough to start; the Master asks when something important is missing. The more you say, the less it has to guess. These help the most:

- What the result is for, and who uses it.
- What must not change.
- The technology, if you have a preference: "use SQLite", "no packages".
- How you will check it.

An `implementer` does not see the whole project. It receives the plan, the specification of its task, its own files and recent messages. If a member misunderstands something, say so in the chat, or tell everyone with `/broadcast`.

Don't know the project well? Ask in solo mode first:

```text
Read this project and tell me which files and functions a discount code feature would touch. Don't change anything yet.
Then write a request I can give to a team, including files, function signatures, dependencies and tests.
```

### A template for exact control

If you know exactly what you want, say it exactly:

```text
Goal: <one sentence>. Use only Node built-ins. Task A: in <file>, implement <signature and behavior>, with tests in <test file>. Task B: in <file>, implement <signature and behavior>, with tests in <test file>. A and B are independent and go to different members. Task C: in <file>, combine A and B, with tests in <test file>; it depends on A and B. Each task specification must include the full file names, interface and behavior, and claimedPaths must include the source and test files.
```

---

<a id="examples"></a>
## 9. More team examples

In each example, form the team with `/dev`, then type the request.

### Example A: something new

A planner, a designer, an implementer and a reviewer:

```text
Make a to-do page for my family. We all use it on our phones, and the list must still be there after a restart.
```

This leaves open where the list is stored, so expect a question.

### Example B: add tests to existing code

An implementer and a reviewer are enough. Replace the file names with ones from your project:

```text
Add tests for src/cart.mjs and src/coupon.mjs without changing how they behave. Cover an empty cart, one item and several items, and valid, expired and missing coupons.
```

### Example C: discuss before building

```text
/discuss We need to store to-do items for one user, under 1000 records. Should we use a JSON file or SQLite? Give reasons.
```

Then say what you decided:

```text
Let's use a JSON file; each record is {id, title, done}. Build the module that reads and writes it, with tests.
```

### Example D: a one-off request

Run this in the normal terminal, without opening the Kynro screen:

```sh
kynro run "Explain what this project does in three sentences"
```

---

<a id="safety"></a>
## 10. Approvals and safety

The AI stops and asks before doing anything risky:

| Action | What happens |
| --- | --- |
| Read or edit project files, run common tests | Allowed |
| Install packages, `git commit`, `git push` | Asks you |
| Delete folders, `git reset --hard` and similar | Asks you |
| Read `.env`, SSH keys, credentials, or files outside the project | Denied |

When an approval card appears, read **Action** (what will run) and **Directory** (where):

- You understand and agree: press `y`.
- You don't understand or don't agree: press `n`, then ask the AI "Why do you need to run this command?"
- You want to decide later: press `Esc`, then use `/approvals` to inspect the request and decide.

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
| `/settings confirm-plan on` | Off by default. The team waits for your approval after planning |
| `/settings allow-experimental off` | On by default. Turns off Claude, and versions of Codex and Antigravity that Kynro has not verified |
| `/settings allow-provider <name>` | Allows a provider in this project. All three are allowed by default |

Settings are saved for the project. Claude can implement and review in a team, and answer as the Master (`/model claude`). It cannot read your project by itself, so it cannot be a `planner`, and it does not edit files or run commands in solo mode.

> `forbid-extra-cost` is not a billing guarantee. The reliable way is to turn off overage in your provider account.

**To save usage:** use solo mode for small jobs, keep teams to two or three members, use `/discuss` sparingly, and write clear requirements from the start.

**What if I run out?** Kynro tries to switch the Master to another available AI, and pauses if none is suitable. After a switch notice, check what has already changed before you resend the request.

---

<a id="sessions"></a>
## 12. Leave, resume and run in the background

Kynro shows a resume command when you exit. Later, in the **same project folder**, run:

```sh
kynro sessions
kynro --session sess_xxxxxxxx
```

Running `kynro` alone starts a new session. Type `/resume` in full screen to search previous sessions by request or agent. Press `Enter` to resume.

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
| Claude shows `[SKIP]` in a team | The reason is next to it. Usually it is not signed in, `allow-experimental` is off, or it was given a planning role |
| `... does not implement tasks` | A `planner` or `reviewer` takes no tasks. Choose an `implementer`, or change the role with `/team` |
| `The team needs Git...` | Choose **Set up Git here**, or run `/dev --init-git` |
| `The planner's answer cannot be used...` or `requested JSON format` | The AI replied in the wrong format. Run it again, or make the goal simpler and clearer |
| `stopped after 3 attempts` | Choose **Explain what to fix** in the menu, or give the task to somebody else |
| `This project uses pnpm` (or Yarn, Bun) | Add the packages it names yourself, then `/run --all` |
| Tests pass normally but fail in team mode | They may write files, start programs, or need files that Git ignores. See the [requirements](#team) |
| `No ready tasks` | `/run --all` continues with everything that is left |
| `Self-review forbidden` | Choose a reviewer who is not the author |
| `Workspace changed...` or `Stale candidate...` | The project or Master changed during the work. Run `/run --all` |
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
| `/model` | Choose the Master and model from a menu (or `/model provider/model`) |
| `/dev` | Pick a team member by member (or `/dev codex:planner codex:implementer agy:reviewer`) |
| `/agents` | List members |
| `/team` | Change a member's model, role or mode from a menu (or `/team model\|role\|mode <member> <value>`) |
| Plain text | With a team, the Master answers it or has the team do it; without one, the Master does it itself |
| `/solo <request>` | Have the Master do it itself even with a team |
| `/role` | Create, change or remove your own roles |
| `/plan --auto <goal>` | Write a plan without going through the Master |
| `/plan <task>` | Create a single task |
| `/plan --show` | Show the full plan |
| `/plan --discard` | Drop every task that is not verified |
| `/tasks` | Show tasks and open the next-step menu |
| `/assign <task> <member>` | Change the owner |
| `/run --all` | Run, review and apply everything that is planned, then report |
| `/run --ready` | Run all ready tasks, without reviews |
| `/run <task> [files...]` | Run or retry one task |
| `/review <task> <member>` | Review, and write to the project if approved |
| `/chat`, `/broadcast`, `/discuss` | Message one, message all, discuss |
| `/approvals` | Review pending actions |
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
