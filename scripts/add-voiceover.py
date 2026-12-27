#!/usr/bin/env python3
"""Adds an English narration to the demo video, timed by its subtitle file.

Usage: python3 scripts/add-voiceover.py [--engine auto|edge|kokoro|say|espeak] [--voice NAME]

Needs Python 3.9 or newer and ffmpeg. The picture is copied without re-encoding, and the
original video is not changed.

Engines, in the order that "auto" tries them:
  edge    Microsoft neural voices (online). Installed on first use.
  kokoro  Kokoro, an open neural voice that runs offline. Downloads about 300 MB on first use.
  say     The macOS system voice.
  espeak  espeak-ng. Robotic, but small.

Python packages and models go to ~/.cache/veriflow-voice, never into the system or the repository.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import venv
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE = Path.home() / ".cache" / "veriflow-voice"
KOKORO_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-en-v0_19.tar.bz2"
KOKORO_SHA256 = "912804855a04745fa77a30be545b3f9a5d15c4d66db00b88cbcd4921df605ac7"
KOKORO_VOICES = ["af", "af_bella", "af_nicole", "af_sarah", "af_sky", "am_adam", "am_michael", "bf_emma", "bf_isabella", "bm_george", "bm_lewis"]

GAP = 0.12  # seconds of silence kept before the next cue
MAX_TEMPO = 1.35  # speech gets hard to follow above this
LOUDNESS = "loudnorm=I=-16:TP=-1.5:LRA=11"

# How a person would read the text aloud. The captions on screen keep the original spelling.
SPOKEN = [
    # The title cards show more than a voice can say in their time.
    (r"(for autonomous agents\.) Every action is .*", r"\1"),
    (r"\s*github\.com/\S+", ""),
    (r"VeriFlow", "Verry Flow"),
    (r"SHA-256", "shah two fifty six"),
    (r"\$1,450", "fourteen hundred fifty"),
    (r"\$1,305", "Thirteen hundred and five dollars"),
    (r"\$(\d+) limit", r"\1 dollar limit"),
    (r"\$(\d+)", r"\1 dollars"),
    (r"\bMIT\b", "M I T"),
]


def run(command, **options):
    result = subprocess.run([str(part) for part in command], capture_output=True, text=True, **options)
    if result.returncode != 0:
        raise RuntimeError(f"{Path(str(command[0])).name} failed: {result.stderr.strip()[-600:]}")
    return result


def duration(path):
    return float(run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]).stdout)


def seconds(stamp):
    hours, minutes, rest = stamp.replace(",", ".").split(":")
    return int(hours) * 3600 + int(minutes) * 60 + float(rest)


def read_cues(path):
    cues = []
    for block in re.split(r"\n\s*\n", path.read_text(encoding="utf-8-sig").replace("\r\n", "\n").strip()):
        lines = block.split("\n")
        match = re.match(r"(\S+) --> (\S+)", lines[1]) if len(lines) > 2 else None
        if not match:
            raise SystemExit(f"This subtitle block is not valid:\n{block}")
        cues.append({"start": seconds(match[1]), "text": " ".join(lines[2:])})
    if any(later["start"] <= earlier["start"] for earlier, later in zip(cues, cues[1:])):
        raise SystemExit("The subtitles are not in time order")
    return cues


def spoken(text):
    for pattern, replacement in SPOKEN:
        text = re.sub(pattern, replacement, text)
    return text.strip()


def packages(*names):
    """Installs packages in a private environment and returns its Python."""
    home = CACHE / "venv"
    python = home / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not python.exists():
        venv.create(home, with_pip=True)
    run([python, "-m", "pip", "install", "--quiet", "--disable-pip-version-check", *names])
    return python


def edge(texts, folder, voice):
    python = packages("edge-tts")
    clips = []
    for index, text in enumerate(texts):
        clip = folder / f"raw{index}.mp3"
        run([python, "-m", "edge_tts", "--voice", voice or "en-US-AndrewNeural", "--text", text, "--write-media", clip], timeout=60)
        clips.append(clip)
    return clips


KOKORO_PROGRAM = """
import json, sys, wave
import numpy, sherpa_onnx
job = json.load(sys.stdin)
model = job["model"]
kokoro = sherpa_onnx.OfflineTtsKokoroModelConfig(model=model + "/model.onnx", voices=model + "/voices.bin", tokens=model + "/tokens.txt", data_dir=model + "/espeak-ng-data")
tts = sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(model=sherpa_onnx.OfflineTtsModelConfig(kokoro=kokoro, num_threads=job["threads"])))
for text, path in job["clips"]:
    audio = tts.generate(text, sid=job["speaker"], speed=1.0)
    samples = (numpy.clip(audio.samples, -1, 1) * 32767).astype("<i2")
    with wave.open(path, "wb") as out:
        out.setnchannels(1); out.setsampwidth(2); out.setframerate(audio.sample_rate)
        out.writeframes(samples.tobytes())
"""


def kokoro_model():
    model = CACHE / "kokoro-en-v0_19"
    if model.exists():
        return model
    CACHE.mkdir(parents=True, exist_ok=True)
    print("Downloading the Kokoro voice model, about 300 MB")
    with tempfile.TemporaryDirectory(dir=CACHE) as work:
        archive = Path(work) / "model.tar.bz2"
        digest = hashlib.sha256()
        with urllib.request.urlopen(KOKORO_URL, timeout=60) as response, archive.open("wb") as out:
            while chunk := response.read(1 << 20):
                digest.update(chunk)
                out.write(chunk)
        if digest.hexdigest() != KOKORO_SHA256:
            raise RuntimeError("The voice model does not match its checksum")
        with tarfile.open(archive) as tar:
            tar.extractall(work)
        (Path(work) / model.name).rename(model)
    return model


def kokoro(texts, folder, voice):
    voice = voice or "am_michael"
    if voice not in KOKORO_VOICES:
        raise RuntimeError(f"unknown voice. Choose one of {', '.join(KOKORO_VOICES)}")
    # Version 2 no longer turns text into phonemes for this model.
    python = packages("sherpa-onnx==1.13.8", "numpy")
    clips = [folder / f"raw{index}.wav" for index in range(len(texts))]
    job = {"model": str(kokoro_model()), "speaker": KOKORO_VOICES.index(voice), "threads": os.cpu_count() or 2, "clips": [[text, str(clip)] for text, clip in zip(texts, clips)]}
    run([python, "-c", KOKORO_PROGRAM], input=json.dumps(job))
    return clips


def say(texts, folder, voice):
    if not shutil.which("say"):
        raise RuntimeError("the say command exists only on macOS")
    clips = []
    for index, text in enumerate(texts):
        clip = folder / f"raw{index}.aiff"
        run(["say", "-v", voice or "Samantha", "-o", clip, text])
        clips.append(clip)
    return clips


def espeak(texts, folder, voice):
    program = shutil.which("espeak-ng") or shutil.which("espeak")
    if not program:
        raise RuntimeError("espeak-ng is not installed")
    clips = []
    for index, text in enumerate(texts):
        clip = folder / f"raw{index}.wav"
        run([program, "-v", voice or "en-us", "-s", "160", "-w", clip, text])
        clips.append(clip)
    return clips


ENGINES = {"edge": edge, "kokoro": kokoro, "say": say, "espeak": espeak}


def speak(texts, folder, engine, voice):
    """One engine reads every cue, so the voice never changes in the middle."""
    if engine != "auto":
        return engine, ENGINES[engine](texts, folder, voice)
    for name, synthesize in ENGINES.items():
        try:
            return name, synthesize(texts, folder, None)
        except (RuntimeError, OSError, subprocess.SubprocessError) as error:
            print(f"Skipping {name}: {str(error).splitlines()[-1]}")
    raise SystemExit("No speech engine works here. Connect to the internet or install espeak-ng.")


def fit(clip, target, room):
    """Trims silence, evens out the level, and speeds the clip up only if it would reach the next cue."""
    trim = "silenceremove=start_periods=1:start_threshold=-45dB"
    trimmed = target.with_suffix(".trim.wav")
    run(["ffmpeg", "-v", "error", "-y", "-i", clip, "-af", f"{trim},areverse,{trim},areverse,aresample=48000", "-ac", "1", trimmed])
    length = duration(trimmed)
    if not length:
        raise SystemExit(f"The speech engine returned silence for {clip.name}")
    tempo = max(1.0, length / room)
    if tempo > MAX_TEMPO:
        raise SystemExit(f"The narration needs {length:.1f} s but has {room:.1f} s. Shorten the caption.")
    # A little extra speed absorbs rounding inside atempo.
    speed = f"atempo={tempo * 1.005:.4f}," if tempo > 1 else ""
    run(["ffmpeg", "-v", "error", "-y", "-i", trimmed, "-af", f"{speed}atrim=end={room:.3f}", target])
    return tempo, duration(target)


def mix(cues, clips, target, length):
    """Places every clip at its start time on one track that is as long as the video."""
    inputs, filters = [], []
    for index, (cue, clip) in enumerate(zip(cues, clips)):
        inputs += ["-i", clip]
        filters.append(f"[{index}]adelay={round(cue['start'] * 1000)}[a{index}]")
    labels = "".join(f"[a{index}]" for index in range(len(clips)))
    filters.append(f"{labels}amix=inputs={len(clips)}:normalize=0,apad,atrim=end={length:.3f}[out]")
    run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", ";".join(filters), "-map", "[out]", target])


def normalize_and_mux(video, track, output, length):
    # The first pass measures, so that the second applies one constant gain and the pauses stay quiet.
    report = run(["ffmpeg", "-hide_banner", "-i", track, "-af", f"{LOUDNESS}:print_format=json", "-f", "null", "-"]).stderr
    found = json.loads(report[report.rindex("{"):report.rindex("}") + 1])
    measured = f"measured_I={found['input_i']}:measured_TP={found['input_tp']}:measured_LRA={found['input_lra']}:measured_thresh={found['input_thresh']}:offset={found['target_offset']}:linear=true"
    run([
        "ffmpeg", "-v", "error", "-y", "-i", video, "-i", track, "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "copy", "-af", f"{LOUDNESS}:{measured}", "-ar", "48000", "-ac", "2", "-c:a", "aac", "-b:a", "192k",
        "-metadata:s:a:0", "language=eng", "-t", f"{length:.3f}", "-movflags", "+faststart", output,
    ])


def main():
    parser = argparse.ArgumentParser(description="Adds an English narration to the demo video.")
    parser.add_argument("--video", type=Path, default=ROOT / "artifacts" / "veriflow-demo.mp4")
    parser.add_argument("--srt", type=Path, default=ROOT / "artifacts" / "veriflow-demo.srt")
    parser.add_argument("--output", type=Path, default=ROOT / "artifacts" / "veriflow-demo-voiced.mp4")
    parser.add_argument("--engine", choices=["auto", *ENGINES], default="auto")
    parser.add_argument("--voice", help="a voice name of the chosen engine")
    options = parser.parse_args()
    if options.voice and options.engine == "auto":
        parser.error("--voice needs --engine, because each engine has its own voices")
    for program in ("ffmpeg", "ffprobe"):
        if not shutil.which(program):
            parser.error(f"{program} is not installed. Get it from https://ffmpeg.org/download.html")
    for source in (options.video, options.srt):
        if not source.is_file():
            parser.error(f'{source} does not exist. Run "npm run demo:video" first')
    if options.output.resolve() == options.video.resolve():
        parser.error("--output must not replace the original video")

    cues = read_cues(options.srt)
    length = duration(options.video)
    with tempfile.TemporaryDirectory(prefix="veriflow-voice-") as work:
        folder = Path(work)
        engine, raw = speak([spoken(cue["text"]) for cue in cues], folder, options.engine, options.voice)
        print(f"Voice engine: {engine}")
        clips = []
        ends = [cue["start"] for cue in cues[1:]] + [length]
        for index, (cue, end) in enumerate(zip(cues, ends)):
            clip = folder / f"clip{index}.wav"
            tempo, spoken_for = fit(raw[index], clip, end - cue["start"] - GAP)
            clips.append(clip)
            print(f"{index + 1:3}  {cue['start']:7.2f} s to {cue['start'] + spoken_for:7.2f} s  speed {tempo:.2f}  next cue {end:7.2f} s")
        track = folder / "narration.wav"
        mix(cues, clips, track, length)
        options.output.parent.mkdir(parents=True, exist_ok=True)
        normalize_and_mux(options.video, track, options.output, length)
    print(f"Saved {options.output} ({duration(options.output):.2f} s, original {length:.2f} s)")


if __name__ == "__main__":
    main()
