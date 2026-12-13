"""Records what real full-screen programs write to a terminal, and what the pyte emulator shows
after it, so the Kotlin emulator can be compared with both.

Run with an interpreter that has pyte installed:  python3 record_term.py <output dir>
The recordings are checked in (core/src/test/resources/term); this only needs running to add or
refresh one. Each case writes NAME.bin (the raw bytes) and NAME.txt (a header line "COLSxROWS CX CY"
then the screen pyte shows, one line per row, trailing blanks removed).
"""
import fcntl, os, pty, tempfile, select, struct, sys, termios, time
import pyte

def record(cmd, cols, rows, script, env=None):
    """Run cmd on a pty of the given size. script is a list of (seconds to wait, bytes to send)."""
    pid, fd = pty.fork()
    if pid == 0:
        e = dict(os.environ, TERM="xterm-256color", LANG="C.UTF-8", COLUMNS=str(cols), LINES=str(rows))
        e.update(env or {})
        os.execvpe(cmd[0], cmd, e)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    out = b""
    def drain(t):
        nonlocal out
        end = time.time() + t
        while time.time() < end:
            r, _, _ = select.select([fd], [], [], 0.05)
            if r:
                try:
                    d = os.read(fd, 65536)
                except OSError:
                    return False
                if not d:
                    return False
                out += d
                # a program that asks where the cursor is gets an answer, as a real terminal gives
                if b"\x1b[6n" in d:
                    os.write(fd, b"\x1b[1;1R")
        return True
    for wait, send in script:
        if not drain(wait):
            break
        if send:
            os.write(fd, send)
    drain(0.3)
    try:
        os.kill(pid, 9)
    except OSError:
        pass
    try:
        os.waitpid(pid, 0)
    except OSError:
        pass
    return out

class Screen(pyte.Screen):
    # pyte passes private=True to a few handlers that do not take it (vim's "CSI > 4 ; 2 m").
    def select_graphic_rendition(self, *attrs, **kw):
        if not kw.get("private"):
            super().select_graphic_rendition(*attrs)

def screen_of(data, cols, rows):
    scr = Screen(cols, rows)
    st = pyte.ByteStream(scr)
    st.feed(data)
    lines = [l.rstrip() for l in scr.display]
    while lines and not lines[-1]:
        lines.pop()
    return "%dx%d %d %d\n" % (cols, rows, scr.cursor.x, scr.cursor.y) + "\n".join(lines) + "\n"

def main():
    outdir = sys.argv[1]
    os.makedirs(outdir, exist_ok=True)
    # Only synthetic input goes in: the recordings are checked in, so nothing of the machine they were
    # made on (processes, users, host name) may show. htop runs in its own pid namespace to see only
    # itself; the files and the tmux status line are made here.
    work = tempfile.mkdtemp()
    text = os.path.join(work, "text.txt")
    with open(text, "w") as f:
        for i in range(1, 80):
            f.write("line %d\tcolumn two\tthree %s\n" % (i, "x" * (i % 30)))
    tmuxconf = os.path.join(work, "tmux.conf")
    with open(tmuxconf, "w") as f:
        f.write("set -g status-right ''\nset -g status-left '[#S] '\n")
    cases = {
        # tabs: the shell's own tab stops
        "tabs": (["/bin/sh", "-c", "stty tab0; printf 'a\\tb\\tc\\n12345678\\tx\\n\\t\\ty\\nabc\\tdef\\tghi\\tjkl\\n'"], 60, 8, [(0.3, b"")]),
        # htop: the alternate screen, colours, cursor addressing, a refresh, then quit
        "htop": (["unshare", "-Urpf", "--mount-proc", "htop", "-C"], 100, 28, [(1.6, b"\x1b[B\x1b[B"), (0.8, b"")]),
        # tmux: a session with a status bar and two windows, which is what 'tabs' looks like
        "tmux": (["tmux", "-L", "recterm", "-f", tmuxconf, "new-session", "sh", ";", "new-window", "sh", ";", "send-keys", "echo hello", "Enter"], 80, 24, [(1.0, b"")]),
        # vim: scroll regions, insert/delete line, 256 colours
        "vim": (["vim", "-u", "NONE", "-N", "-c", "set number", text], 80, 24, [(0.8, b"\x06"), (0.4, b"G"), (0.4, b"")]),
        # less: reverse video status line and scrolling
        "less": (["less", text], 80, 24, [(0.5, b" "), (0.3, b" "), (0.3, b"")]),
    }
    only = sys.argv[2:]
    for name, (cmd, c, r, script) in cases.items():
        if only and name not in only:
            continue
        data = record(cmd, c, r, script)
        if name == "tmux":
            os.system("tmux -L recterm kill-server 2>/dev/null")
        open(os.path.join(outdir, name + ".bin"), "wb").write(data)
        open(os.path.join(outdir, name + ".txt"), "w").write(screen_of(data, c, r))
        print(name, len(data), "bytes")

main()
