"""Private Windows default-endpoint S16LE audio. The DLL loads only on user activation."""
import base64
import ctypes as C
import threading
from collections import deque

PTR, U32 = C.c_void_p, C.c_uint32
_QUARANTINE = []  # Only when a failed driver still owns prepared memory.


class Format(C.Structure):
    _pack_ = 1
    _fields_ = [('tag', C.c_uint16), ('channels', C.c_uint16), ('rate', U32),
                ('bytesPerSecond', U32), ('align', C.c_uint16), ('bits', C.c_uint16), ('extra', C.c_uint16)]


class Header(C.Structure):
    _fields_ = [('data', PTR), ('capacity', U32), ('recorded', U32), ('user', C.c_size_t),
                ('flags', U32), ('loops', U32), ('next', PTR), ('reserved', C.c_size_t)]


def check(rc):
    if rc:
        raise OSError(int(rc), 'Windows audio operation failed')


def system_driver():
    dll = C.WinDLL('winmm', winmode=0x800)
    for side, submit in [('Out', 'Write'), ('In', 'AddBuffer')]:
        for suffix, args in [('Open', [C.POINTER(PTR), U32, C.POINTER(Format), C.c_size_t, C.c_size_t, U32]),
                             ('Reset', [PTR]), ('Close', [PTR]), ('PrepareHeader', [PTR, C.POINTER(Header), U32]),
                             ('UnprepareHeader', [PTR, C.POINTER(Header), U32]), (submit, [PTR, C.POINTER(Header), U32])]:
            fn = getattr(dll, 'wave' + side + suffix)
            fn.argtypes, fn.restype = args, U32
    dll.waveInStart.argtypes, dll.waveInStart.restype = [PTR], U32
    return dll


class Endpoint:
    def __init__(self, driver, side, rate):
        self.driver, self.side, self.handle = driver, side, PTR()
        self.queue = deque()
        self.stopped = self.ending = self.started = self.closing = self.done = self.error = False
        fmt = Format(1, 1, rate, 2 * rate, 2, 16, 0)
        check(getattr(driver, 'wave' + side + 'Open')(C.byref(self.handle), 0xffffffff, C.byref(fmt), 0, 0, 0))

    def call(self, op, *args):
        check(getattr(self.driver, 'wave' + self.side + op)(self.handle, *args))

    def enqueue(self, data, marker=False):
        buf = C.create_string_buffer(data, len(data)) if isinstance(data, bytes) else C.create_string_buffer(data)
        header = Header(data=C.addressof(buf), capacity=C.sizeof(buf))
        self.call('PrepareHeader', C.byref(header), C.sizeof(header))
        self.queue.append((buf, header, marker))
        self.call('Write' if self.side == 'Out' else 'AddBuffer', C.byref(header), C.sizeof(header))

    def release(self):
        try:
            self.call('Reset')
            while self.queue:
                header = self.queue[0][1]
                self.call('UnprepareHeader', C.byref(header), C.sizeof(header))
                self.queue.popleft()
            self.call('Close')
        except OSError:
            self.error = True
            _QUARANTINE.append(self)
        self.done = True


class WindowsAudio:
    def __init__(self, emit, driver=None):
        self.emit, self.driver = emit, driver
        self.cv = threading.Condition()
        self.output = self.mic = None
        self.closed = False

    def open(self, side, rate):
        if self.closed:
            raise RuntimeError('Audio lease closed')
        if self.driver is None:
            self.driver = system_driver()
        return Endpoint(self.driver, side, rate)

    def begin(self, utterance, rate):
        with self.cv:
            if self.output or not isinstance(utterance, str) or not 0 < len(utterance) <= 256 or type(rate) is not int or not 8000 <= rate <= 192000:
                raise ValueError('Invalid playback')
            state = self.output = self.open('Out', rate)
            state.id = utterance
            state.first = True
            threading.Thread(target=self.play, args=(state,), daemon=True).start()
        self.emit('lifecycle', dict(type='audioRoute', output='speaker', userMic='unavailable'))

    def chunk(self, utterance, pcm):
        if not 0 < len(pcm) <= 65536 or len(pcm) % 2:
            raise ValueError('Invalid PCM')
        with self.cv:
            s = self.output
            if not s or s.id != utterance:
                raise RuntimeError('Playback unavailable')
            self.cv.wait_for(lambda: s.stopped or s.ending or s.closing or s.done or len(s.queue) < 3)
            if s.stopped or s.ending or s.closing or s.done:
                raise RuntimeError('Playback stopped')
            try:
                if s.first:
                    s.enqueue(pcm[:2], True)
                    pcm, s.first = pcm[2:], False
                if pcm:
                    s.enqueue(pcm)
            except Exception:
                s.stopped = s.error = True
                raise
            finally:
                self.cv.notify_all()

    def end(self, utterance):
        with self.cv:
            s = self.output
            if not s or s.id != utterance or s.ending:
                raise RuntimeError('Playback unavailable')
            s.ending = True
            self.cv.notify_all()
            self.cv.wait_for(lambda: s.done)
            if s.stopped or s.error:
                raise RuntimeError('Playback interrupted')

    def stop(self, field='output'):
        with self.cv:
            s = getattr(self, field)
            if s:
                s.stopped = True
                self.cv.notify_all()
                self.cv.wait_for(lambda: getattr(self, field) is not s)

    def play(self, s):
        def report(phase):
            self.emit('playback', dict(utteranceId=s.id, phase=phase, route='speaker'))
        try:
            while True:
                emit_start = False
                with self.cv:
                    if s.stopped:
                        break
                    while s.queue and s.queue[0][1].flags & 1:
                        _, header, marker = s.queue[0]
                        s.call('UnprepareHeader', C.byref(header), C.sizeof(header))
                        s.queue.popleft()
                        if marker:
                            s.started = True
                            emit_start = True
                        self.cv.notify_all()
                    if not emit_start:
                        if s.ending and not s.queue:
                            break
                        self.cv.wait(0.004 if s.queue else None)
                if emit_start:
                    report('start')
        except Exception:
            with self.cv:
                s.error = True
        finally:
            with self.cv:
                s.closing = True
                self.cv.notify_all()
            s.release()
            with self.cv:
                if self.output is s:
                    self.output = None
                self.cv.notify_all()
                started = s.started
            if started:
                report('end')

    def open_mic(self):
        with self.cv:
            if self.mic:
                raise RuntimeError('Microphone busy')
            s = self.open('In', 16000)
            try:
                for _ in range(6):
                    s.enqueue(640)
                s.call('Start')
            except Exception:
                s.release()
                raise
            self.mic = s
            threading.Thread(target=self.capture, args=(s,), daemon=True).start()

    def capture(self, s):
        try:
            while True:
                gap = False
                frames = []
                with self.cv:
                    if s.stopped:
                        break
                    if all(h.flags & 1 for _, h, _ in s.queue):
                        gap = True
                    for _ in range(len(s.queue)):
                        buf, h, _ = s.queue[0]
                        if not h.flags & 1:
                            break
                        n = h.recorded
                        if n > h.capacity or n % 2:
                            raise ValueError('Invalid input PCM')
                        if n:
                            frames.append(base64.b64encode(buf.raw[:n]).decode('ascii'))
                        h.recorded = 0
                        s.call('AddBuffer', C.byref(h), C.sizeof(h))
                        s.queue.rotate(-1)
                    if not gap and not frames:
                        self.cv.wait(0.004)
                if gap:
                    self.emit('lifecycle', dict(type='mediaGap', stream='user_mic', dropped=1))
                for pcm_b64 in frames:
                    self.emit('mic', dict(sampleRateHz=16000, channels=1, pcm=pcm_b64))
        except Exception:
            with self.cv:
                s.error = True
        finally:
            with self.cv:
                s.closing = True
                self.cv.notify_all()
            s.release()
            try:
                # Emit outside the lock, before another capture can acquire the
                # endpoint. A gap alone leaves the host holding a dead handle.
                if s.error and not s.stopped:
                    self.emit('lifecycle', dict(type='mediaGap', stream='user_mic', dropped=1))
                    self.emit('lifecycle', dict(type='micInvalidated'))
            finally:
                with self.cv:
                    if self.mic is s:
                        self.mic = None
                    self.cv.notify_all()

    def close(self):
        with self.cv:
            self.closed = True
            for s in (self.output, self.mic):
                if s:
                    s.stopped = True
            self.cv.notify_all()
            self.cv.wait_for(lambda: not self.output and not self.mic)

