"""Private media and audio worker for the JS Windows bridge. Never starts I/O at import."""
import base64
from collections import deque
import json
import math
import os
from pathlib import Path
import queue
import stat
import sys
import threading


class WorkerOutput:
    """A single pipe. Keep control synchronous and retain only the latest pending JPEG."""
    def __init__(self, stream):
        self.stream = stream
        self.serial = threading.Lock()
        self.cv = threading.Condition()
        self.urgent = 0
        self.camera = deque()
        self.frame = None
        self.stopped = False
        self.failed = False
        self.writer = threading.Thread(target=self._drain, daemon=True)
        self.writer.start()

    def _write(self, msg):
        line = memoryview(json.dumps(msg, separators=(',', ':')).encode('ascii') + b'\n')
        while line:
            size = self.stream.write(line)
            if not size:
                raise BrokenPipeError
            line = line[size:]
        self.stream.flush()

    def send(self, msg):
        # A blocked preview write must not build up a queue of old pictures or
        # retimestamp them. PCM stays ordered, with bounded backpressure. All
        # RPCs, datagrams, microphone and lifecycle events remain synchronous.
        with self.cv:
            if msg.get('event') in ('frame', 'camera'):
                if msg['event'] == 'camera':
                    self.cv.wait_for(lambda: self.stopped or len(self.camera) < 8)
                if self.failed:
                    raise BrokenPipeError
                if self.stopped:
                    return
                if msg['event'] == 'camera':
                    self.camera.append(msg)
                else:
                    self.frame = msg
                self.cv.notify_all()
                return
            self.urgent += 1
        try:
            with self.serial:
                self._write(msg)
        finally:
            with self.cv:
                self.urgent -= 1
                self.cv.notify_all()

    def _drain(self):
        try:
            while True:
                with self.cv:
                    self.cv.wait_for(lambda: self.stopped or
                                     (not self.urgent and (self.camera or self.frame)))
                    if self.stopped:
                        return
                with self.serial:
                    with self.cv:
                        if self.stopped:
                            return
                        if self.urgent:
                            continue
                        if self.camera:
                            msg = self.camera.popleft()
                        else:
                            msg, self.frame = self.frame, None
                        self.cv.notify_all()
                    self._write(msg)
        except OSError:
            with self.cv:
                self.failed = True
                self.stop_media()

    def stop_media(self):
        # The lease is single use. Revoke even the last queued frame on close.
        with self.cv:
            self.stopped = True
            self.camera.clear()
            self.frame = None
            self.cv.notify_all()


def serve(media, audio, stdin, send, clock):
    # The Node parent verifies DUML, the epoch and deadlines before dispatching.
    # One serial lane per resource. stop/close take priority over audio drain.
    tasks = {name: queue.Queue(24) for name in ('media','audio','mic')}
    latest = 0
    done = threading.Event()
    def work(q):
        while not done.is_set():
            item = q.get()
            if item is None:
                return
            id_, fn = item
            try:
                fn()
                ok = True
            except Exception:
                ok = False
            if not done.is_set():
                send(dict(id=id_,ok=ok))
    for lane in tasks.values():
        threading.Thread(target=work, args=(lane,), daemon=True).start()
    try:
        while line := stdin.readline(131073):
            if len(line)>131072 or not line.endswith(b'\n'):
                break
            msg=json.loads(line)
            id_, op = msg['id'], msg['op']
            if type(id_) is not int or id_<=latest:
                break
            latest=id_
            args=msg.get('args',{})
            if op=='clock':
                send(dict(id=id_,ok=True,value=clock()))
                continue
            if op=='rtmp.peer' and args == {}:
                # Private pipe only. Never derive a target from RTMP metadata.
                try:
                    peer = media.published_peer()
                except (OSError, ValueError):
                    send(dict(id=id_,ok=False))
                else:
                    send(dict(id=id_,ok=True,value=peer))
                continue
            if op=='audio.stop':
                # Mark queued playback commands from before this fence as stale.
                while True:
                    try:
                        old,_ = tasks['audio'].get_nowait()
                    except queue.Empty:
                        break
                    send(dict(id=old,ok=False))
                audio.stop()
                send(dict(id=id_,ok=True))
                continue
            if op=='mic.close':
                # mic.open and mic.close are serialized on their own lane.
                lane, fn = 'mic', lambda: audio.stop('mic')
            elif op=='mic.open':
                lane, fn = 'mic', audio.open_mic
            elif op=='audio.begin':
                try:
                    audio.begin(args['id'],args['rate'])
                    send(dict(id=id_,ok=True))
                except (RuntimeError, ValueError, OSError):
                    send(dict(id=id_,ok=False))
                continue
            elif op=='audio.chunk':
                lane, fn = 'audio', lambda a=args: audio.chunk(a['id'],base64.b64decode(a['bytes'],validate=True))
            elif op=='audio.end':
                lane, fn = 'audio', lambda a=args: audio.end(a['id'])
            elif op=='rtmp.listen':
                if args != dict(localAddress=media.local,port=1935,app='live',streamKey='pocket'):
                    break
                lane, fn = 'media', media.listen
            elif op=='rtmp.stop':
                lane, fn = 'media', media.close
            elif op=='sta.open':
                if args != {} and (not isinstance(args,dict) or set(args) != {'peer'} or not isinstance(args['peer'],str)):
                    break
                lane, fn = 'media', lambda a=args: media.open_sta(a.get('peer'))
            elif op=='sta.close':
                lane, fn = 'media', media.close_sta
            elif op=='sta.send':
                lane, fn = 'media', lambda a=args: media.send(base64.b64decode(a['bytes'],validate=True))
            else:
                break
            try:
                tasks[lane].put_nowait((id_,fn))
            except queue.Full:
                send(dict(id=id_,ok=False))
    finally:
        done.set()
        media.close()
        audio.close()
        for q in tasks.values():
            try:
                q.put_nowait(None)
            except queue.Full:
                pass


def main():
    if (sys.platform!='win32' or len(sys.argv)!=6 or sys.argv[1] not in ('--private-media','--private-media-v2') or
            not all(stat.S_ISFIFO(os.fstat(fd).st_mode) for fd in (0,1))):
        return 2
    here = Path(__file__).resolve().parent
    sys.path.extend([str(here),str(here.parent.parent/'tools')])
    from win_audio import WindowsAudio
    from win_media import WindowsMedia, clock_ms
    local, peer, executable, bound = sys.argv[2:]
    if not Path(executable).is_absolute() or not Path(executable).is_file():
        return 2
    delay = None if bound=='-' else float(bound)
    if delay is not None and not (math.isfinite(delay) and 0<delay<=60000):
        return 2
    output = WorkerOutput(sys.stdout.buffer)
    def emit(event, data):
        # Several samples can share one TCP read. Keep both the original
        # sourceAtMs privacy boundary and each decoded event's delivery time.
        output.send(dict(event=event,atMs=clock_ms(),**data))
    serve(WindowsMedia(local,peer,executable,delay,emit,output.stop_media), WindowsAudio(emit),
          sys.stdin.buffer, output.send, clock_ms)
    return 0


if __name__=='__main__':
    try:
        raise SystemExit(main())
    except (OSError, ValueError, KeyError, queue.Full):
        raise SystemExit(2)

