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
/dev        form a team
  ↓
your words  the Master has the planner write a plan and split it into tasks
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
- Tests run with `node --test`. **There must be at least one test, and all must pass.** Design tasks with only `.md`, `.css`, `.svg` or `.html` files need none.
- Tests run in a restricted environment. They cannot rely on `node_modules`, write files or start other programs, and may have no network access.
- Members work on text files only.

Team mode therefore suits plain JavaScript or TypeScript logic best today. For Python, or projects whose tests need installed packages, use solo mode.

### 7.3 Full example: build a calculator

Stay in `hello-kynro`. Check that `git status` shows no unsaved changes, then run `kynro`.

You type `/dev` once. After that, Kynro shows a menu for every step. Choose with `↑` `↓` and `Enter`, or press a number.

#### Step 1: form a team

```text
/dev
```

Choose a team:

```text
What are you working on?
❯ 1. General development   Recommended · 3 agents
  2. UI & frontend         4 agents including a designer
  3. Parallel development  4 agents · higher usage
  4. Small changes         2 agents review each other
  5. Custom team           Choose each role yourself
```

Beginners should pick option 1. Each role works in its own mode:

| Role | Mode | What it does |
| --- | --- | --- |
| `planner` | Plan | Reads the project and writes a detailed plan. It never changes your files |
| `designer` | Implement | Decides layout, colors, type and wording first, as design files that the `implementer` follows |
| `implementer` | Implement | Receives the full plan and the specification of its task, and writes code and tests to match |
| `reviewer` | Review | Checks the changes against the plan and writes no code |

One plan is enough: separate members of the same AI take the roles.

Next, choose the models:

- **Start team** uses whatever each AI is set to use. Beginners can just press `Enter`.
- **Choose for each member** asks for the AI and model behind each role. For example, give the `planner` the strongest model, the `implementer` a faster one that uses less of your limits, and the `reviewer` a model from another provider.

After customizing the models, check the assignments in **Review your team** and select **Start team**.

To change this later, type `/team`, pick a member, then **Model** or **Role**. `/model` changes the Master's model, not the members'.

Progress appears in the main terminal. On macOS or in tmux, start with `kynro --monitors` to open a separate monitor for each member.

#### Step 2: tell the Master what you need

With a team, you simply talk to the **Master**; no command is needed. The Master writes no code. It:

- answers when you ask a question;
- passes work to the `planner`, whose tasks then go to the members by role;
- asks you one question first when the request is too vague.

No task runs until you approve the plan. To skip the team and have the Master do something itself, use `/solo <request>`.

Paste this as **one piece of text** and press `Enter`:

```text
Build a calculator with JavaScript ES modules, using only Node built-ins. Split it into three tasks: (1) add.mjs exports add(a,b), with tests in add.test.mjs; (2) multiply.mjs exports multiply(a,b), with tests in multiply.test.mjs; (3) calculator.mjs exports calculate(op,a,b), where op is "add" or "multiply", imports the functions from ./add.mjs and ./multiply.mjs, and throws an Error for any other op, with tests in calculator.test.mjs. Tasks 1 and 2 are independent and go to different members; task 3 depends on 1 and 2. The claimedPaths of each task must include its own source and test files. Each task specification must state the file names, function signature and behavior.
```

#### Step 3: check and run the plan

After the Master replies, the `planner` first reads your project (committed files and work the team has applied) and then writes the plan, which can take a few minutes. You can then choose:

| Option | What it does |
| --- | --- |
| **Run the plan** | Runs every task that can start now |
| **View the plan** | Shows the full plan: approach, interfaces and the specification of every task |
| **Change the plan** | You say what to change and the `planner` revises it |
| **Reassign a task** | Changes the owner |
| **Discard the plan** | Rejects the plan |
| **Not now** | Decide later |

Read **View the plan** carefully first, scrolling with the mouse wheel or `PgUp`. If it looks right, choose **Run the plan**. The `implementer` follows the plan, so a better plan gives a better result.

#### Step 4: review and apply

When the tests pass, the review menu appears:

| Option | What it does |
| --- | --- |
| **Review and apply all** | Picks other members to review; approved work is written to your project |
| **View changes** | Shows what changed first |
| **Choose the reviewer** | Lets you pick the reviewer |
| **Ask for changes** | Sends your comments to the author, who tries again |

If a reviewer asks for changes, choose **Let the author fix it**. Kynro sends the comments to the author and runs the task again. Each task gets at most two reviews. If it still isn't approved, plan it again.

#### Step 5: continue until done

Once `add` and `multiply` are approved, the menu offers to continue with `calculator`. Keep running and reviewing until you see `All 3 tasks verified and applied`.

> **Closed the menu?** Type `/tasks` to reopen it. The `next:` hint on the bottom line also shows what comes next. To ask for something else, just start typing and the menu closes.

#### Step 6: check it yourself

Leave Kynro (`/quit`), then:

```sh
node --test
git status
git add .
git commit -m "Add calculator"
```

Congratulations, you have finished your first AI team project!

#### Advanced: commands instead of menus

The menus run these commands, and you can type them yourself:

```text
/dev codex:planner codex:implementer agy:reviewer
/plan --auto <goal>        skips the Master and goes straight to the planner
/plan --show
/tasks
/run --ready
/review add agy#1
```

The format is `/dev <AI>:<role>`, or `/dev <AI>/<model>:<role>` to name a model. The main roles are `planner`, `designer`, `implementer` and `reviewer`. `frontend`, `backend` and `qa` are specialized implementers; `lead` and `general` can implement and review. Without a `planner` the Master plans. A reviewer cannot be the author. If you started with `--monitors`, add `--no-terminal` after `/dev` to skip the windows for this team. With `--no-alt-screen` there are no menus; Kynro prints `Next:` and the next command instead.

#### Advanced: create your own roles

Type `/role`, choose **Create a role**, and pick how it works:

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

Use it through **Custom team** in `/dev`, which adds one role at a time, or give it to an existing member with `/team`. The member receives your description, and the Master and `planner` assign work by it. Roles are saved in the project for next time.

### 7.4 Talk to the team

| Purpose | Example |
| --- | --- |
| Tell one member | `/chat agy#1 Use AUTH_401 for every sign-in error` |
| Tell everyone | `/broadcast All dates are ISO 8601 UTC strings` |
| Ask for a discussion | `/discuss Should cart totals use integer cents or decimals?` |
| List members | `/agents` |
| Change a member's model or role | `/team` |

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

The `planner` reads the committed files of your project, but an `implementer` **cannot see the whole project**. It receives only the plan, the specification of its task, its own files and recent messages. A clearer goal gives a more accurate plan, so include:

- Exact file paths.
- Function names, parameters and return values.
- Which tasks can run together and which must wait.
- A separate test file for each task.

Don't know the project well? Ask in solo mode first:

```text
Read this project and tell me which files and functions a discount code feature would touch. Don't change anything yet.
Then write a goal I can use with /plan --auto, including files, function signatures, dependencies and tests.
```

### A template to copy

```text
/plan --auto Goal: <one sentence>. Use only Node built-ins. Task A: in <file>, implement <signature and behavior>, with tests in <test file>. Task B: in <file>, implement <signature and behavior>, with tests in <test file>. A and B are independent and go to different members. Task C: in <file>, combine A and B, with tests in <test file>; it depends on A and B. Each task specification must include the full file names, interface and behavior, and claimedPaths must include the source and test files.
```

---

<a id="examples"></a>
## 9. More team examples

In each example, form the team and plan first, then follow `/tasks` → `/run --ready` → `/review`.

### Example A: sign-in validation (split work)

```text
/dev codex:lead agy:frontend
/plan --auto Build sign-in validation logic using only Node built-ins. Task one: validate.mjs exports validateLogin({email,password}), returning an array of error codes, EMAIL_INVALID and PASSWORD_SHORT (under 8 characters), with tests in validate.test.mjs. Task two: messages.mjs exports toMessage(code), turning those two codes into friendly English messages and returning "Unknown error" for any other code, with tests in messages.test.mjs. The tasks are independent and go to different members.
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
| Claude shows `[SKIP]` in a team | Expected. It cannot join teams yet; use `codex` and `agy` |
| `... does not implement tasks` | A `planner` or `reviewer` takes no tasks. Choose an `implementer`, or change the role with `/team` |
| `Git repository has no commits yet` | Run `git add .` and `git commit -m "Initial commit"`, then `/dev` again |
| `The planner's answer cannot be used...` or `requested JSON format` | The AI replied in the wrong format. Run it again, or make the goal simpler and clearer |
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
| `/model` | Choose the Master and model from a menu (or `/model provider/model`) |
| `/dev` | Choose a team from a menu (or `/dev codex:planner codex:implementer agy:reviewer`) |
| `/agents` | List members |
| `/team` | Change a member's model or role from a menu (or `/team model <member> <model>`, `/team role <member> <role>`) |
| Plain text | With a team, the Master answers or assigns it; without one, the Master does it itself |
| `/solo <request>` | Have the Master do it itself even with a team |
| `/role` | Create, change or remove your own roles |
| `/plan --auto <goal>` | Write a plan without going through the Master |
| `/plan <task>` | Create a single task |
| `/plan --show` | Show the full plan |
| `/plan --discard` | Drop every task that is not verified |
| `/tasks` | Show tasks and open the next-step menu |
| `/assign <task> <member>` | Change the owner |
| `/run --ready` | Run all ready tasks |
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
