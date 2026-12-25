import os, pty, select, signal, sys, time

# argv: <wait-for text> <input bytes as hex, or "close" to close the terminal> <timeout s> <command...>
wait_for, send_hex, timeout, *cmd = sys.argv[1:]
env = {k: v for k, v in os.environ.items() if not k.startswith("TAILOR") and k not in ("CI", "GITHUB_ACTIONS")}
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(cmd[0], cmd, env)
signal.signal(signal.SIGALRM, lambda *_: os.kill(pid, signal.SIGKILL))
signal.alarm(int(timeout))
out = b""
sent = False
while True:
    ready, _, _ = select.select([fd], [], [], 0.2)
    if ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
    if not sent and wait_for.encode() in out:
        if send_hex == "close":
            os.close(fd)
            # Many shells pass on the SIGHUP that the kernel also sends to the command.
            time.sleep(0.2)
            os.kill(pid, signal.SIGHUP)
            break
        os.write(fd, bytes.fromhex(send_hex))
        sent = True
_, status = os.waitpid(pid, 0)
sys.stdout.write(f"{os.waitstatus_to_exitcode(status)}\n")
sys.stdout.write(out.decode(errors="replace"))
