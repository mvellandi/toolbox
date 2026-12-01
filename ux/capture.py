"""Write an asciicast v3 session to stdout. Only the scripted operator's input is recorded.

Arguments: columns, the operator's steps as JSON ([{"waitFor", "delay", "data"}], see capture.ts), the command.
A step waits until the output since the previous step contains waitFor, then delay seconds, then sends data.
UX_STARTUP_DELAY (seconds) holds the command back before it starts, as a slow start would.
"""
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

cols, steps, *command = sys.argv[1:]
steps = json.loads(steps)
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


time.sleep(float(os.environ.get("UX_STARTUP_DELAY") or 0))
process = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
seen = ""
due = None
try:
    while True:
        now = time.monotonic()
        if now - start > 20:
            raise TimeoutError("terminal command timed out")
        if steps and due is None and steps[0]["waitFor"] in seen:
            due = now + steps[0]["delay"]
        if due is not None and now >= due:
            data = steps.pop(0)["data"]
            os.write(master, data.encode())
            event("i", data)
            seen, due = "", None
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
            seen += data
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
