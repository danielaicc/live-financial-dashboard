"""Reads the tour's sentences aloud with Kokoro, a small free voice model that
runs on this computer: no account, no key, nothing sent anywhere.

Used by tour.mjs: a JSON list of {"words", "file"} on standard input, one sound
file each. Needs `pip install kokoro-onnx==0.7.0 soundfile==0.14.0`. The voice
itself (115 MB) is downloaded once and kept in ~/.cache/tour-voice.
"""
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

import soundfile
from kokoro_onnx import Kokoro

VOICE = "af_heart"
SOURCE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
FILES = {
    "kokoro-v1.0.int8.onnx": "6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb",
    "voices-v1.0.bin": "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
}


def fetch(name, sha256):
    file = Path.home() / ".cache" / "tour-voice" / name
    if not file.exists():
        file.parent.mkdir(parents=True, exist_ok=True)
        with urllib.request.urlopen(SOURCE + name, timeout=60) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != sha256:
            sys.exit(f"{name} is not the file we expected, so it was not used.")
        part = file.with_suffix(".part")
        part.write_bytes(data)
        part.replace(file)
    return str(file)


model, voices = (fetch(name, sha256) for name, sha256 in FILES.items())
kokoro = Kokoro(model, voices)
for line in json.load(sys.stdin):
    sound, rate = kokoro.create(line["words"], voice=VOICE, lang="en-us")
    soundfile.write(line["file"], sound, rate)
