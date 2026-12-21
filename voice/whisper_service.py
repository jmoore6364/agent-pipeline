"""The ship's ears: a local speech-to-text service, so your voice never leaves this computer.

Started by agent-pipeline's UI server, which talks to it on 127.0.0.1 only. It keeps a
Whisper model warm on the GPU (or the CPU, slowly) and turns each utterance into text.

    python whisper_service.py PORT [MODEL] [DEVICE]

POST /hear   body: 16 kHz mono 16-bit little-endian PCM   ->  {"text": "...", "ms": 312}
GET  /ready  -> {"model": ..., "device": ...}
Prints "READY <port>" once the model is loaded.
"""
import glob
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock

# NVIDIA's libraries installed with pip live inside this environment, off Windows' search path.
for d in glob.glob(os.path.join(sys.prefix, 'Lib', 'site-packages', 'nvidia', '*', 'bin')):
    os.add_dll_directory(d)
    os.environ['PATH'] = d + os.pathsep + os.environ['PATH']

import numpy as np  # noqa: E402
from faster_whisper import WhisperModel  # noqa: E402

PORT = int(sys.argv[1])
MODEL = sys.argv[2] if len(sys.argv) > 2 else 'large-v3-turbo'
DEVICE = sys.argv[3] if len(sys.argv) > 3 else 'cuda'
MAX_BYTES = 16000 * 2 * 30  # thirty seconds

# Words the ship should know, so Whisper spells them its way.
PROMPT = 'Computer. Captain to bridge. Runner, pull request, merge, queue, confirm, cancel, crew lead, steward.'

model = WhisperModel(MODEL, device=DEVICE, compute_type='float16' if DEVICE == 'cuda' else 'int8')
lock = Lock()  # one utterance at a time on the GPU


def transcribe(pcm: bytes) -> str:
    audio = np.frombuffer(pcm, np.int16).astype(np.float32) / 32768
    with lock:
        segments, _ = model.transcribe(
            audio, language='en', beam_size=1, vad_filter=True, initial_prompt=PROMPT, condition_on_previous_text=False
        )
        return ' '.join(s.text.strip() for s in segments).strip()


class Handler(BaseHTTPRequestHandler):
    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == '/ready':
            return self.reply(200, {'model': MODEL, 'device': DEVICE})
        self.reply(404, {'error': 'not found'})

    def do_POST(self):
        if self.path != '/hear':
            return self.reply(404, {'error': 'not found'})
        size = int(self.headers.get('Content-Length') or 0)
        if size <= 0 or size > MAX_BYTES or size % 2:
            return self.reply(400, {'error': 'send up to thirty seconds of 16 kHz 16-bit PCM'})
        pcm = self.rfile.read(size)
        start = time.time()
        try:
            text = transcribe(pcm)
        except Exception as error:  # a bad clip should not take the ears down
            return self.reply(500, {'error': str(error)})
        self.reply(200, {'text': text, 'ms': round((time.time() - start) * 1000)})

    def log_message(self, *args):
        pass


# Warm up, so the first real command is as quick as the rest.
transcribe(np.zeros(16000, np.int16).tobytes())
server = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
print(f'READY {server.server_address[1]}', flush=True)
server.serve_forever()
