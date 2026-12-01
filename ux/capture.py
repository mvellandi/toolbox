"""Write an asciicast v3 session to stdout. Only fixture keystrokes are recorded."""
import codecs
import errno
import fcntl
import json
import os
import pty
import select
import struct
import subprocess
import sys
import termios
import time

cols, scenario, *command = sys.argv[1:]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, int(cols), 0, 0))
print(json.dumps({"version": 3, "term": {"cols": int(cols), "rows": 24, "type": "xterm-256color"}}))
start = last = time.monotonic()
decoder = codecs.getincrementaldecoder("utf-8")("replace")


def event(kind, value):
    global last
    now = time.monotonic()
    print(json.dumps([round(now - last, 6), kind, value]))
    last = now


process = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
keys = []
pending_demo = scenario == "review"
try:
    while True:
        now = time.monotonic()
        if now - start > 20:
            raise TimeoutError("terminal command timed out")
        if keys and now >= keys[0][0]:
            _, key = keys.pop(0)
            os.write(master, key.encode())
            event("i", key)
        if not select.select([master], [], [], 0.05)[0]:
            continue
        try:
            chunk = os.read(master, 65536)
        except OSError as error:
            if error.errno == errno.EIO:
                break
            raise
        if not chunk:
            break
        data = decoder.decode(chunk)
        if data:
            event("o", data)
        if pending_demo and "Cancel" in data:
            keys = [(now + 0.8, "\x1b[B"), (now + 2.2, "q")]
            pending_demo = False
    tail = decoder.decode(b"", final=True)
    if tail:
        event("o", tail)
    status = process.wait(timeout=2)
    event("x", status)
finally:
    os.close(master)
    if process.poll() is None:
        process.kill()
        process.wait()
sys.exit(status)
