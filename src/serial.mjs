// Keep the port open across configuration, optional transmit and capture.
// Pass payloads on stdin, never in process arguments.
export const posixSerial = String.raw`
import errno
def error(kind, value, tb):
    code = getattr(value,'errno',None)
    if code in (errno.EAGAIN,errno.EWOULDBLOCK): code=errno.EBUSY
    print('RDK_ERROR='+errno.errorcode.get(code,'OTHER'), file=sys.stderr)

import fcntl, os, select, stat, struct, sys, termios as t, time
sys.excepthook=error
port, rate, duration = sys.argv[1:]
baud = int(rate)
payload = sys.stdin.buffer.read()
fd = os.open(port, os.O_NOCTTY | os.O_NONBLOCK | os.O_RDWR | os.O_NOFOLLOW)
try:
    if not stat.S_ISCHR(os.fstat(fd).st_mode):
        raise ValueError('device')
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    attrs = t.tcgetattr(fd)
    custom = sys.platform == 'darwin' and baud > 115200 and baud != 921600
    speed = (t.B9600 if custom else baud) if sys.platform == 'darwin' else getattr(t, 'B'+rate)
    attrs[:6] = [0, 0, t.CS8 | t.CREAD | t.CLOCAL, 0, speed, speed]
    attrs[6][t.VMIN], attrs[6][t.VTIME] = 1, 0
    t.tcsetattr(fd, t.TCSANOW, attrs)
    if custom:
        # Darwin speed_t is unsigned long. The request encodes its ABI size.
        if struct.calcsize('P') == 8:
            fcntl.ioctl(fd, 0x80085402, struct.pack('=Q', baud))
        else:
            fcntl.ioctl(fd, 0x80045402, struct.pack('=I', baud))
    if payload:
        # Allow USB line settings and queued adapter traffic to settle.
        time.sleep(0.25)
        if sys.platform == 'darwin' and t.tcgetattr(fd)[5] != baud:
            raise IOError('baud mismatch')
        t.tcflush(fd, t.TCIFLUSH)
        deadline = time.monotonic()+1
        while payload:
            if not select.select([], [fd], [], max(0, deadline-time.monotonic()))[1]:
                raise TimeoutError()
            n = os.write(fd, payload)
            if not n:
                raise IOError()
            payload = payload[n:]
    end = time.monotonic()+int(duration)/1000
    buf = bytearray()
    while time.monotonic()<end and select.select([fd], [], [], max(0,end-time.monotonic()))[0]:
        block = os.read(fd, 16384)
        if not block:
            break
        buf.extend(block)
        del buf[:-1048576]
    sys.stdout.buffer.write(buf)
finally:
    os.close(fd)
`
