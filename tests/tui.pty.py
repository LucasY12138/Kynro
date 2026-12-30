"""Drives the full-screen CLI in a real pseudo-terminal. Usage: tui.pty.py <node> <scenario>"""
import atexit, fcntl, os, pathlib, pty, re, select, signal, struct, subprocess, sys, tempfile, termios, time

node, scenario = sys.argv[1:3]
fixture = pathlib.Path(__file__).with_name("tui-fixture.mjs")
ENTER, LEAVE = b"\x1b[?1049h", b"\x1b[?1049l"

class Session:
    def __init__(self, root, *args):
        self.out = b""
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
        self.slave, self.before = slave, termios.tcgetattr(slave)
        env = {**os.environ, "TERM": "xterm-256color"}
        for key in ("ZELLIJ", "KYNRO_ALT_SCREEN", "KYNRO_MOUSE", "NO_COLOR"): env.pop(key, None)
        if scenario == "palette": env["NO_COLOR"] = "1"
        env["PATH"] = f"{tools}:{env['PATH']}"
        self.proc = subprocess.Popen([node, fixture, root, *args], stdin=slave, stdout=slave, stderr=slave,
                                     env=env, start_new_session=True)
        atexit.register(self.proc.terminate)
    def pump(self, seconds):
        if select.select([self.master], [], [], seconds)[0]:
            self.out += os.read(self.master, 65536)
    def expect(self, needle, since=0, timeout=8):
        end = time.monotonic() + timeout
        while needle not in self.out[since:]:
            assert time.monotonic() < end, f"missing {needle!r} in ...{self.out[-1500:]!r}"
            self.pump(.05)
        return len(self.out)
    def choose(self, keys, needle):
        # Drain the PTY during the menu guard. Sleeping with a partially read frame can
        # block the CLI's next write and send a key before its menu has opened.
        deadline = time.monotonic() + .75
        while time.monotonic() < deadline:
            self.pump(.025)
        mark = self.send(keys)
        self.expect(needle, mark)
        return mark
    def send(self, data):
        mark = len(self.out)
        os.write(self.master, data)
        return mark
    def finish(self):
        end = time.monotonic() + 8
        while self.proc.poll() is None:
            assert time.monotonic() < end, "did not exit"
            self.pump(.05)
        for _ in range(5): self.pump(.05)
        return self.proc.returncode
    def assert_restored(self):
        assert self.out.count(ENTER) == self.out.count(LEAVE) == 1
        tail = self.out[self.out.rindex(b"\x1b[?2004h"):]
        for mode in (b"\x1b[?2004l", b"\x1b[?1000l", b"\x1b[?1006l", b"\x1b[?25h", b"\x1b[?7h"): assert mode in tail, mode
        assert termios.tcgetattr(self.slave)[3] == self.before[3], "terminal still in raw mode"

# Stands in for npm, so that installing needs no network.
FAKE_NPM = """#!/bin/sh
echo '{"dependencies":{"left-lib":"1.0.0"}}' > package.json
echo added left-lib
"""

with tempfile.TemporaryDirectory(dir="/tmp") as root, tempfile.TemporaryDirectory(dir="/tmp") as tools:
    pathlib.Path(tools, "npm").write_text(FAKE_NPM); os.chmod(pathlib.Path(tools, "npm"), 0o755)
    if scenario == "inline":
        s = Session(root, "--no-alt-screen")
        s.expect(b"KYNRO")
        mark = s.send(b"slow task\r"); s.expect(b"Considering", mark)
        mark = s.send(b"\x03"); s.expect(b"CANCELLED", mark)
        s.send(b"/quit\r"); assert s.finish() == 0
        assert ENTER not in s.out
    elif scenario == "setup":
        s = Session(root, "--missing-master")
        s.expect(b"Press Enter to connect")
        s.expect(b"not installed")
        mark = s.send(b"keep my draft\r"); s.expect(b"Connect an AI agent", mark)
        mark = s.send(b"2"); s.expect(b"Install the official codex", mark)
        mark = s.send(b"\x1b"); s.expect(b"Connect an AI agent", mark)
        mark = s.send(b"\r"); s.expect(b"Which agy model?", mark)
        mark = s.send(b"\r"); s.expect(b"Switched Master to agy", mark)
        s.expect(b"keep my draft", mark)
        assert b"Understood" not in s.out
        mark = s.send(b"\r"); s.expect(b"Understood", mark)
        s.send(b"/quit\r"); assert s.finish() == 0
        s.assert_restored()
    else:
        s = Session(root)
        s.expect(b"Describe a task")
        assert s.out.index(ENTER) < s.out.index(b"KYNRO")
        s.expect(b"64% left")
        if scenario in ("team", "plan", "questions", "deliver"):
            git = lambda *a: subprocess.run(["git", "-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", *a], check=True, capture_output=True)
            git("init", "-q"); git("commit", "-q", "--allow-empty", "-m", "x")
            s.send(b"/quit\r"); s.finish(); s = Session(root); s.expect(b"64% left")  # reopen as a Git project
            exists = lambda name: pathlib.Path(root, name).exists()
        choose = s.choose
        if scenario == "quit":
            # Three pasted lines form one prompt and wait for Enter.
            s.send(b"\x1b[200~one\ntwo\nthree\x1b[201~"); time.sleep(.3); s.pump(.1)
            assert b"Handled" not in s.out
            mark = s.send(b"\r"); s.expect(b"DONE", mark)
            assert b'one\\ntwo\\nthree' in s.out
            assert b"PWNED" not in s.out
            mark = s.send(b"slow task\r"); s.expect(b"esc to interrupt", mark)
            mark = s.send(b"\x1b"); s.expect(b"CANCELLED", mark)
            # Resizing repaints the whole screen at the new size.
            fcntl.ioctl(s.slave, termios.TIOCSWINSZ, struct.pack("HHHH", 16, 50, 0, 0))
            mark = len(s.out); os.kill(s.proc.pid, signal.SIGWINCH)
            # A read can end halfway through the preceding frame. Wait for the resize clear.
            s.expect(b"\x1b[2J", mark)
            mark = s.out.index(b"\x1b[2J", mark)
            end = s.expect(b"\x1b[?2026l", mark)
            assert b"\x1b[2J" in s.out[mark:end] and not re.search(rb"\x1b\[(1[7-9]|2\d);1H", s.out[mark:end])
            s.send(b"/quit\r"); assert s.finish() == 0
            assert b"Resume this session: kynro --session sess_" in s.out[s.out.index(LEAVE):]
        elif scenario == "palette":
            s.expect(b"Explain how this project works")
            for width, height in [(120, 40), (80, 24), (50, 16)]:
                mark = len(s.out)
                fcntl.ioctl(s.slave, termios.TIOCSWINSZ, struct.pack("HHHH", height, width, 0, 0))
                os.kill(s.proc.pid, signal.SIGWINCH)
                s.expect(b"\x1b[2J", mark)
                s.expect(b"Describe a task", mark)
            mark = s.send(b"/"); s.expect(b"Start a development team", mark)
            s.expect(b"tab fill", mark)
            mark = s.send(b"history"); s.expect(b"Continue previous work", mark)
            mark = s.send(b"\x09"); s.expect(b"/resume [sessionId]", mark)
            mark = s.send(b"\r"); s.expect(b"No previous sessions", mark)
            mark = s.send(b"/modle\r"); s.expect(b"Did you mean /model?", mark)
            mark = s.send(b"/de\r"); s.expect(b"Member 1: which agent and model?", mark)
            s.expect(b"Recommended team", mark)
            assert b"enter send" not in s.out[mark:]
            mark = s.send(b"\x1b"); s.expect(b"Describe a task", mark)
            assert not re.search(rb"\x1b\[(38|48);[0-9;]+m", s.out)
            s.send(b"/quit\r"); assert s.finish() == 0
        elif scenario == "approval":
            fcntl.ioctl(s.slave, termios.TIOCSWINSZ, struct.pack("HHHH", 16, 50, 0, 0))
            os.kill(s.proc.pid, signal.SIGWINCH)
            mark = s.send(b"please approve\r"); s.expect(b"Approval required", mark)
            s.expect(b"y allow once", mark)
            s.send(b"y"); time.sleep(.2); s.pump(.1)
            assert b"Approved" not in s.out, "a key typed before the card could be read must not approve"
            mark = s.send(b"\x1b"); s.expect(b"Postponed", mark)
            mark = s.send(b"/approvals\r"); s.expect(b"Pending approvals", mark)
            mark = s.send(b"\r"); s.expect(b"Approval required", mark)
            s.send(b"y"); time.sleep(.2); s.pump(.1)
            assert b"Approved" not in s.out, "reopening must reset the guard"
            time.sleep(.7)
            mark = s.send(b"n"); s.expect(b"Denied", mark)
            mark = s.send(b"/approvals\r"); s.expect(b"No pending approvals", mark)
            s.send(b"\x03"); s.expect(b"again to exit"); s.send(b"\x03"); assert s.finish() == 0
        elif scenario == "resume":
            mark = s.send(b"remember me\r"); s.expect(b"DONE", mark)
            s.send(b"/quit\r"); assert s.finish() == 0
            session = re.search(rb"--session (sess_\w+)", s.out)[1]
            s.assert_restored()
            s = Session(root)
            s.expect(b"64% left")
            assert b"remember me" not in s.out, "a new session starts empty"
            mark = s.send(b"/history\r"); s.expect(b"Continue previous work", mark)
            s.expect(b"remember me", mark)
            mark = s.send(b"remember me"); s.expect(b"clear filter", mark)
            mark = s.send(b"\r")
            s.expect(b"Resumed " + session, mark)
            s.expect(b"remember me", mark); s.expect(b"excerpts", mark)
            s.send(b"\x04"); assert s.finish() == 0
        elif scenario == "model":
            mark = s.send(b"/model\r"); s.expect(b"Which agent should be the Master?", mark); s.expect(b"not installed", mark)
            mark = s.send(b"\r"); s.expect(b"Which codex model?", mark); s.expect(b"Small One", mark)
            # Esc returns to the agents; typing narrows the models.
            mark = s.send(b"\x1b"); s.expect(b"Which agent", mark)
            mark = s.send(b"\r"); s.expect(b"Which codex model?", mark)
            mark = s.send(b"small"); s.expect(b"clear filter", mark)
            mark = s.send(b"\r"); s.expect(b"Switched Master to codex/small-1", mark)
            s.send(b"/quit\r"); assert s.finish() == 0
        elif scenario == "team":
            mark = s.send(b"/dev\r"); s.expect(b"Member 1: which agent and model?", mark)
            choose(b"small", b"clear filter"); choose(b"\r", b"Member 1: which role?")
            # Esc goes back one step.
            choose(b"\x1b", b"Member 1: which agent and model?")
            choose(b"small", b"clear filter"); choose(b"\r", b"Member 1: which role?")
            mark = choose(b"\r", b"Member 2: which agent and model?")
            s.expect(b"nobody writes code yet", mark)
            choose(b"flash", b"clear filter"); choose(b"\r", b"Member 2: which role?")
            choose(b"implementer", b"clear filter"); mark = choose(b"\r", b"Member 3: which agent and model?")
            s.expect(b"Start with 2 members", mark)
            choose(b"codex", b"clear filter"); choose(b"\r", b"Member 3: which role?")
            choose(b"reviewer", b"clear filter"); mark = choose(b"\r", b"Member 4: which agent and model?")
            s.expect(b"agy/flash-1", mark)
            mark = choose(b"\r", b"What should the Master have the team do?")
            assert b"/dev codex/small-1:planner agy/flash-1:implementer codex:reviewer" in s.out[mark:]
            mark = s.send(b"/team\r"); s.expect(b"Which member do you want to change?", mark)
            choose(b"1", b"Change codex#1")
            choose(b"2", b"Which role should codex#1 have?"); choose(b"\x1b", b"Change "); choose(b"\x1b", b"Which member"); choose(b"\x1b", b"Describe a task")
            s.send(b"/quit\r"); assert s.finish() == 0
        elif scenario == "plan":
            mark = s.send(b"/dev codex:planner agy:implementer codex:reviewer\r"); s.expect(b"What should the Master have the team do?", mark)
            choose(b"\x1b", b"Describe a task")
            mark = s.send(b"/settings confirm-plan on\r"); s.expect(b"confirmPlan = true", mark)
            mark = s.send(b"/plan\r"); s.expect(b"What should the Master have the team do?", mark)
            mark = choose(b"make two files\r", b"The plan has 2 tasks. Run it?")
            assert b"The planner starts now" in s.out[mark:], "the Master hands the request to the planner"
            choose(b"2", b"Export the number one from b.mjs")
            # A change request replaces the plan instead of adding to it.
            choose(b"3", b"What should change in the plan?")
            choose(b"merge them\r", b"The plan has 1 task. Run it?")
            choose(b"3", b"What should change in the plan?")
            choose(b"\x1b", b"next: run 1 task")
            mark = s.send(b"/plan --auto two files\r"); s.expect(b"The plan has 2 tasks. Run it?", mark)
            # Every step can still be taken by hand.
            choose(b"\x1b", b"next: run 2 tasks")
            mark = s.send(b"/run --ready\r"); s.expect(b"2 tasks passed tests. Review now?", mark)
            assert not exists("a.mjs"), "running must not touch the project"
            choose(b"2", b"+export default 1;")
            choose(b"1", b"The reviewer asked for changes to b")
            assert exists("a.mjs") and not exists("b.mjs")
            # From here the team finishes by itself.
            mark = choose(b"1", "✓ Done".encode())
            assert "✓ b · reviewed by codex#2 and applied".encode() in s.out[mark:]
            s.expect(b"The changes are in your files, not committed", mark)
            assert exists("b.mjs")
            mark = s.send(b"/tasks\r"); s.expect(b"All 2 tasks verified and applied", mark)
            # Typing a request leaves the menu and keeps the text.
            choose(b"hello there", b"hello there")
            mark = s.send(b"\r"); s.expect(b"Hello from the Master", mark)
            mark = s.send(b"/solo hello\r"); s.expect(b"DONE", mark)
            s.send(b"/quit\r"); assert s.finish() == 0
        elif scenario == "questions":
            mark = s.send(b"/dev codex:planner agy:implementer codex:reviewer\r"); s.expect(b"What should the Master have the team do?", mark)
            mark = choose(b"build a chat app\r", b"Which database should it use?")
            s.expect("Recommended · No server to run".encode(), mark); s.expect(b"Question 1 of 2", mark)
            # Questions wait: Esc closes them and /tasks brings them back.
            choose(b"\x1b", b"next: answer 2 questions"); choose(b"/tasks\r", b"Which database should it use?")
            choose(b"2", b"Who can sign in?"); choose(b"\x1b", b"Which database should it use?")
            # Typing starts an answer in the user's own words.
            choose(b"MySQL", b"MySQL"); choose(b"\r", b"Who can sign in?")
            mark = choose(b"1", "✓ Done".encode())
            s.expect("Which database should it use? → MySQL".encode(), mark); s.expect("Who can sign in? → Anyone".encode(), mark)
            s.send(b"/quit\r"); assert s.finish() == 0
        elif scenario == "deliver":
            mark = s.send(b"/dev codex:planner agy:implementer codex:reviewer\r"); s.expect(b"What should the Master have the team do?", mark)
            # One request leads to a question about the installation, and then to the report.
            mark = choose(b"two files with a package\r", b"npm install --prefix . left-lib"); s.expect(b"Waiting for your approval", mark)
            assert not exists("a.mjs")
            mark = choose(b"n", b"The team cannot start without these packages")
            s.expect(b"The plan has 2 tasks. Run it?", mark)
            choose(b"1", b"npm install --prefix . left-lib"); mark = choose(b"y", b"added left-lib")
            s.expect("↻ b · codex#2 asked for changes: Rename it · attempt 2 of 3".encode(), mark)
            s.expect("✓ Done".encode(), mark); s.expect(b"Both files export the number", mark)
            s.expect(b"How to run it", mark); s.expect(b"The changes are in your files, not committed", mark)
            assert exists("a.mjs") and exists("b.mjs")
            # No menu is in the way of the next request.
            mark = s.send(b"hello\r"); s.expect(b"Hello from the Master", mark)
            s.send(b"/quit\r"); assert s.finish() == 0
        elif scenario == "roles":
            # A role made here can be given to a member of a team built role by role.
            mark = s.send(b"/role\r"); s.expect(b"Your roles", mark)
            choose(b"\r", b"How should the new role work?"); choose(b"\r", b"Name the role")
            choose(b"writer: Write clear documentation\r", b"Saved role writer (implement)")
            mark = s.send(b"/dev\r"); s.expect(b"Member 1: which agent and model?", mark)
            choose(b"codex", b"clear filter"); choose(b"\r", b"Member 1: which role?")
            choose(b"writer", b"Write clear documentation"); choose(b"\r", b"Member 2: which agent and model?")
            # Tab puts a member in Plan mode, whatever its role.
            choose(b"agy", b"clear filter"); choose(b"\r", b"Member 2: which role?")
            choose(b"\t", b"Plan mode: only plans"); choose(b"backend", b"clear filter")
            mark = choose(b"\r", b"Member 3: which agent and model?"); s.expect(b"backend, Plan mode", mark)
            # A name that is not in the list becomes a new role.
            choose(b"codex", b"clear filter"); choose(b"\r", b"Member 3: which role?")
            choose(b"db admin", b'Create role "db-admin"'); choose(b"\r", b"How should the db-admin work?")
            mark = choose(b"2", b"Member 4: which agent and model?"); assert b"Saved role db-admin (review)" in s.out[mark:]
            mark = choose(b"\r", b"The team needs Git to work on this project")
            assert b"/dev codex:writer agy:backend:plan codex:db-admin" in s.out[mark:]
            # The request is not lost: once Git is set up, the team carries it out.
            choose(b"\x1b", b"Describe a task"); choose(b"two files\r", b"The team needs Git to work on this project")
            assert not pathlib.Path(root, ".git").exists()
            mark = choose(b"1", "✓ Done".encode()); assert b"Run it?" not in s.out[mark:]
            assert pathlib.Path(root, "a.mjs").exists() and pathlib.Path(root, "b.mjs").exists()
            mark = s.send(b"/team\r"); s.expect(b"Which member do you want to change?", mark)
            choose(b"2", b"Change agy#1"); choose(b"3", b"agy#1 works normally as backend")
            s.send(b"/quit\r"); assert s.finish() == 0
        elif scenario == "sigterm":
            s.proc.send_signal(signal.SIGTERM); s.finish()
        elif scenario == "crash":
            s.send(b"crash now\r"); assert s.finish() != 0
            assert b"fixture crash" in s.out[s.out.index(LEAVE):], "the error must be visible after leaving"
        else:
            raise SystemExit("unknown scenario")
        s.assert_restored()
print("ok")
