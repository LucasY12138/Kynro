"""Real terminal hangup, local IPC reconnection and process group teardown."""
import json, os, pathlib, pty, shutil, socket, subprocess, tempfile, time
worker = pathlib.Path(__file__).with_name('worker.ts').resolve()
node = shutil.which('node')
def wait_for(check, timeout=35):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if check():
            return
        time.sleep(.05)
    raise TimeoutError('phase0 condition')
def gone(group):
    try:
        os.killpg(group, 0)
        return False
    except ProcessLookupError:
        return True
def trial(mode):
    with tempfile.TemporaryDirectory(dir='/tmp') as path:
        root = pathlib.Path(path)
        child, fd = pty.fork()
        if child == 0:
            p = subprocess.Popen([node, worker, path, mode], start_new_session=True,
                                 stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL)
            time.sleep(100)
            os._exit(1)
        def ipc(cmd):
            with socket.socket(socket.AF_UNIX) as s:
                s.settimeout(35)
                s.connect(str(root/'ipc'))
                s.sendall(cmd)
                return s.recv(64)
        try:
            wait_for((root/'ready').exists)
            groups = json.loads((root/'ready').read_text())
        finally:
            os.close(fd)
            os.waitpid(child, 0)
        if mode == 'background':
            try:
                assert ipc(b'probe') == b'alive'
            finally:
                ipc(b'stop')
        wait_for((root/'done').exists)
        wait_for(lambda: all(gone(group) for group in groups), 5)
        return 'passed'
print(json.dumps({mode: trial(mode) for mode in ['foreground','background']}))
