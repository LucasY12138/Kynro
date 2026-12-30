"""Drives the full-screen CLI in a real pseudo-terminal. Usage: tui.pty.py <node> <scenario>"""
import fcntl, os, pathlib, pty, re, select, signal, struct, subprocess, sys, tempfile, termios, time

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
        self.proc = subprocess.Popen([node, fixture, root, *args], stdin=slave, stdout=slave, stderr=slave,
                                     env=env, start_new_session=True)
    def pump(self, seconds):
        if select.select([self.master], [], [], seconds)[0]:
            self.out += os.read(self.master, 65536)
    def expect(self, needle, since=0, timeout=8):
        end = time.monotonic() + timeout
        while needle not in self.out[since:]:
            assert time.monotonic() < end, f"missing {needle!r} in ...{self.out[-1500:]!r}"
            self.pump(.05)
        return len(self.out)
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

with tempfile.TemporaryDirectory(dir="/tmp") as root:
    if scenario == "inline":
        s = Session(root, "--no-alt-screen")
        s.expect(b"KYNRO")
        mark = s.send(b"slow task\r"); s.expect(b"Considering", mark)
        mark = s.send(b"\x03"); s.expect(b"CANCELLED", mark)
        s.send(b"/quit\r"); assert s.finish() == 0
        assert ENTER not in s.out
    else:
        s = Session(root)
        s.expect(b"Describe a task")
        assert s.out.index(ENTER) < s.out.index(b"KYNRO")
        s.expect(b"64% left")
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
            mark = len(s.out); os.kill(s.proc.pid, signal.SIGWINCH); end = s.expect(b"\x1b[?2026l", mark)
            assert b"\x1b[2J" in s.out[mark:end] and not re.search(rb"\x1b\[(1[7-9]|2\d);1H", s.out[mark:end])
            s.send(b"/quit\r"); assert s.finish() == 0
            assert b"Resume this session: kynro --session sess_" in s.out[s.out.index(LEAVE):]
        elif scenario == "approval":
            mark = s.send(b"please approve\r"); s.expect(b"Approval required", mark)
            s.send(b"y"); time.sleep(.2); s.pump(.1)
            assert b"Approved" not in s.out, "a key typed before the card could be read must not approve"
            time.sleep(.7)
            mark = s.send(b"n"); s.expect(b"Denied", mark)
            s.send(b"\x03"); s.expect(b"again to exit"); s.send(b"\x03"); assert s.finish() == 0
        elif scenario == "resume":
            mark = s.send(b"remember me\r"); s.expect(b"DONE", mark)
            s.send(b"/quit\r"); assert s.finish() == 0
            session = re.search(rb"--session (sess_\w+)", s.out)[1]
            s.assert_restored()
            s = Session(root)
            s.expect(b"64% left")
            assert b"remember me" not in s.out, "a new session starts empty"
            mark = s.send(b"/resume " + session + b"\r")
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
            git = lambda *a: subprocess.run(["git", "-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", *a], check=True, capture_output=True)
            git("init", "-q"); git("commit", "-q", "--allow-empty", "-m", "x")
            s.send(b"/quit\r"); s.finish(); s = Session(root); s.expect(b"64% left")  # reopen as a Git project
            exists = lambda name: pathlib.Path(root, name).exists()
            def choose(keys, needle, since=0):
                time.sleep(.7)  # menus ignore keys pressed before they could be read
                mark = s.send(keys); s.expect(needle, mark)
                return mark
            mark = s.send(b"/dev\r"); s.expect(b"Who should be on the team?", mark)
            choose(b"\r", b"Which models should the team use?")
            choose(b"2", b"Agent and model for the planner (1 of 3)")
            choose(b"small", b"clear filter"); choose(b"\r", b"for the implementer (2 of 3)")
            # Esc goes back one member without losing the team.
            choose(b"\x1b", b"planner (1 of 3)")
            choose(b"small", b"clear filter"); choose(b"\r", b"implementer (2 of 3)")
            # A role can also move to another provider.
            choose(b"flash", b"clear filter"); choose(b"\r", b"reviewer (3 of 3)")
            choose(b"codex", b"clear filter")
            mark = choose(b"\r", b"What should the Master have the team do?")
            assert b"/dev codex/small-1:planner agy/flash-1:implementer codex:reviewer" in s.out[mark:]
            mark = s.send(b"/team\r"); s.expect(b"Which member do you want to change?", mark)
            choose(b"1", b"Change codex#1")
            choose(b"2", b"Plan mode"); choose(b"\x1b", b"Change "); choose(b"\x1b", b"Which member"); choose(b"\x1b", b"Describe a task")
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
            choose(b"1", b"2 tasks passed tests. Review now?")
            assert not exists("a.mjs"), "running must not touch the project"
            choose(b"2", b"+export default 1;")
            choose(b"1", b"The reviewer asked for changes to b")
            assert exists("a.mjs") and not exists("b.mjs")
            choose(b"1", b"1 task passed tests. Review now?")
            choose(b"1", b"All 2 tasks verified and applied")
            assert exists("b.mjs")
            # Typing a request leaves the menu and keeps the text.
            choose(b"hello there", b"hello there")
            mark = s.send(b"\r"); s.expect(b"Hello from the Master", mark)
            mark = s.send(b"/solo hello\r"); s.expect(b"DONE", mark)
            s.send(b"/quit\r"); assert s.finish() == 0
        elif scenario == "roles":
            def choose(keys, needle, since=0):
                time.sleep(.7)  # menus ignore keys pressed before they could be read
                mark = s.send(keys); s.expect(needle, mark)
                return mark
            # A role made here can be given to a member of a team built role by role.
            mark = s.send(b"/role\r"); s.expect(b"Your roles", mark)
            choose(b"\r", b"How should the new role work?"); choose(b"\r", b"Name the role")
            choose(b"writer: Write clear documentation\r", b"Saved role writer (implement)")
            mark = s.send(b"/dev\r"); s.expect(b"Who should be on the team?", mark)
            choose(b"5", b"Which role should the first member have?")
            choose(b"2", b"Add another member?"); choose(b"\x1b[A", b"Write clear documentation")
            choose(b"\r", b"So far: designer + writer"); choose(b"\r", b"Which models should the team use?")
            mark = choose(b"\r", b"What should the Master have the team do?")
            assert b"/dev codex:designer codex:writer" in s.out[mark:]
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
