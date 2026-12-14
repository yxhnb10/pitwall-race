"""Build the optional sampled SLS AMG GT3 bank from a documented CC0 preview.

Needs NumPy, SciPy and FFmpeg with libvorbis. The source is an actual
trackside recording; processing is pitch stabilization, pitch remapping,
phase-matched loop trimming and EQ. There is no generated engine oscillator.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

import numpy as np
from scipy.ndimage import gaussian_filter1d
from scipy.signal import butter, hilbert, sosfiltfilt


SOUND_URL = "https://freesound.org/people/Walking.With.Microphones/sounds/556039/"
PREVIEW_URL = "https://cdn.freesound.org/previews/556/556039_4835746-hq.mp3"
PREVIEW_SHA256 = "48e347d37de126be15fefc188c2e62a281d186cafce6a15858abc3c1aa4fa49b"
CREATOR = "Walking.With.Microphones"
LICENSE_URL = "https://creativecommons.org/publicdomain/zero/1.0/"
RATE = 48_000
# Start / end times within the last pass, identified as SLS AMG GT3 by the
# recorder. These are offsets in the cited high-quality preview. All engine
# speed keys below are playback targets, not measured vehicle telemetry.
WINDOWS = {
    2300: ((54.21, 54.72), (54.30, 54.81)),
    3900: ((53.95, 54.43), (54.21, 54.72)),
    5650: ((53.63, 54.13), (53.95, 54.43)),
    7350: ((53.39, 53.86), (53.71, 54.20)),
}


def filtered(signal, bounds, kind, order=4):
    return sosfiltfilt(butter(order, bounds, btype=kind, output="sos", fs=RATE), signal)


def band_locked_loop(raw, span, target_rpm, layer, view, *, band=(214, 292), harmonic=5,
                     pattern_range=(44, 58), rpm_divider=120, cutoff=None):
    # The clearest spectral stripe through the V8 pass is the fifth harmonic
    # of the repeating exhaust pattern (about 240–270 Hz). Invert its smoothed
    # cumulative phase to remove the approach/recede pitch drift. Use actual
    # samples at those positions, retaining the other harmonics and texture.
    a, b = span
    n0, n1 = round(a * RATE), round(b * RATE)
    captured = raw[n0:n1]
    pad = round(.13 * RATE)
    carrier = filtered(raw[n0-pad:n1+pad], band, "bandpass", 5)
    phase = np.unwrap(np.angle(hilbert(carrier)))[pad:-pad] / (2 * np.pi * harmonic)
    phase = gaussian_filter1d(phase, RATE * .006, mode="nearest")
    phase -= phase[0]
    derivative = np.diff(phase) * RATE
    hz = float(np.median(derivative[240:-240]))
    if len(phase) != len(captured) or not pattern_range[0] < hz < pattern_range[1] or derivative.min() <= 0:
        raise ValueError(f"Could not follow a stable engine harmonic in {span} ({hz:.2f} Hz)")
    begin = 3.0
    n_cycles = int(phase[-1] - begin) - 2
    if n_cycles < 10:
        raise ValueError(f"Insufficient recorded engine cycles in {span}")
    speed = target_rpm / rpm_divider
    loop_cycles = n_cycles - 3
    # Keep exactly one common sample step on both pieces in the crossfade, so
    # the phase after wrapping equals the phase at the sample before wrapping.
    n_loop = round(loop_cycles * RATE / speed)
    step = loop_cycles / n_loop
    join_size = round(3 / step)
    positions = begin + np.arange(n_loop + join_size) * step
    slots = np.interp(positions, phase, np.arange(len(captured)))
    grain = np.interp(slots, np.arange(len(captured)), captured)
    on_edge = .5 - .5 * np.cos(np.linspace(0, np.pi, join_size, endpoint=False))
    loop = grain[:n_loop].copy()
    loop[:join_size] = grain[n_loop:] * (1 - on_edge) + grain[:join_size] * on_edge
    cutoff = cutoff if cutoff is not None else {("ext", "on"): 4100, ("ext", "off"): 2300,
                                                ("int", "on"): 2500, ("int", "off"): 1550}[view, layer]
    # Filter a circular extension; a filter's startup transient must never
    # introduce a pop at the repeated boundary.
    loop = filtered(np.tile(loop, 3), (37, cutoff), "bandpass")[n_loop:2*n_loop]
    loop -= np.mean(loop)
    target_rms = {("ext", "on"): .16, ("ext", "off"): .10, ("int", "on"): .135, ("int", "off"): .083}[view, layer]
    loop *= min(target_rms / np.sqrt(np.mean(loop**2)), .92 / np.max(np.abs(loop)))
    duration = 1.04
    loop = np.tile(loop, max(2, round(duration * RATE / n_loop)))
    # Some native Vorbis decoders trim a few samples from the final codec
    # window. A short smooth edge plus a 4 ms tail guard prevents a click
    # even when the decoded end sits slightly before the original end.
    fade, tail = round(.004 * RATE), round(.004 * RATE)
    ramp = .5 - .5 * np.cos(np.linspace(0, np.pi, fade))
    loop[:fade] *= ramp
    loop[-tail-fade:-tail] *= ramp[::-1]
    loop[-tail:] = 0
    return loop, hz, loop_cycles


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("source", type=Path, help=f"Exact public HQ preview from {PREVIEW_URL}")
    ap.add_argument("output", type=Path, help="Output sound-bank folder (stage outside production first)")
    ap.add_argument("--ffmpeg", default="ffmpeg")
    args = ap.parse_args()
    src_digest = hashlib.sha256(args.source.read_bytes()).hexdigest()
    if src_digest != PREVIEW_SHA256:
        ap.error("Source bytes do not match the CC0 preview recorded by this build recipe.")
    data = subprocess.check_output([args.ffmpeg, "-v", "error", "-i", str(args.source),
                                   "-ac", "1", "-ar", str(RATE), "-f", "f32le", "-"])
    raw = filtered(np.frombuffer(data, dtype="<f4"), 70, "highpass", 3)
    args.output.mkdir(parents=True, exist_ok=True)
    manifest = {
        "source": "Real Mercedes-Benz SLS AMG GT3 field recording at Moscow Raceway (final annotated pass), mixed by PITWALL",
        "sampleRate": RATE,
        "loopSeconds": 1.04,
        "engine": {"ext": [], "int": []},
        "throttleCurve": {"ext": [[0, 0], [.18, .10], [.52, .65], [1, 1]],
                          "int": [[0, 0], [.18, .09], [.55, .67], [1, 1]]},
        "turbo": [],
        "transmission": [],
        "oneshots": [],
        "silentEvents": ["limiter", "blowoff"],
    }
    files = []
    for view, entries in manifest["engine"].items():
        for layer_index, layer in enumerate(("on", "off")):
            for rpm, spans in WINDOWS.items():
                span = spans[layer_index]
                loop, native_hz, n_cycles = band_locked_loop(raw, span, rpm, layer, view)
                file = f"engine_{view}_{layer}_{rpm}.ogg"
                target = args.output / file
                subprocess.run([args.ffmpeg, "-v", "error", "-y", "-f", "f32le", "-ac", "1", "-ar", str(RATE),
                                "-i", "-", "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:a", "+bitexact",
                                "-c:a", "libvorbis", "-q:a", "6", str(target)],
                               input=loop.astype("<f4").tobytes(), check=True)
                payload = target.read_bytes()
                assert payload[:4] == b"OggS"
                entries.append({"file": file, "layer": layer, "rpm": rpm, "channels": 1,
                                "rms": round(float(np.sqrt(np.mean(loop**2))), 5)})
                files.append({"file": file, "sha256": hashlib.sha256(payload).hexdigest(), "bytes": len(payload),
                              "sourceWindowS": list(span), "sourcePatternHz": round(native_hz, 2),
                              "sourceLoopCycles": n_cycles, "seconds": round(len(loop)/RATE, 5),
                              "seamJump": round(float(abs(loop[-1] - loop[0])), 5)})
    (args.output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    provenance = {
        "recording": "Moscow Raceway GT Race sounds",
        "creator": CREATOR, "sourcePage": SOUND_URL, "sourcePreview": PREVIEW_URL, "sourceSha256": src_digest,
        "license": "CC0-1.0", "licenseUrl": LICENSE_URL,
        "vehicleInRecording": "Mercedes-Benz SLS AMG GT3, final pass as identified by the original recorder",
        "changes": "Pitch stabilized and remapped to RPM anchors, seamless loops cut, filtered and loudness-matched.",
        "limitations": ["An SLS AMG GT3 soundtrack used on the related AMG GT3 Evo model; no recording of the Evo is claimed.",
                        "No RPM or throttle telemetry. Cabin and lighter-load views are estimates made from the trackside samples.",
                        "No real limiter, shifter, idle-only, turbo or transmission recordings were added."],
        "files": files,
    }
    (args.output / "PROVENANCE.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    (args.output / "CREDITS.md").write_text(
        f"# SLS AMG GT3 field-recording engine bank\n\n"
        f"Source: [Moscow Raceway GT Race sounds]({SOUND_URL}), recorded by {CREATOR} and released under [CC0 1.0]({LICENSE_URL}).\n\n"
        "PITWALL adapted the final annotated pass into RPM-responsive loops. All engine loops are derived from real "
        "trackside samples. The AMG GT3 Evo simulator model plays the related SLS AMG GT3 recording. The engine anchors "
        "are estimated; the cabin, light load and idle responses are designed from those recordings. This is not an "
        "onboard or dyno recording.\n", encoding="utf-8")
    print(json.dumps({"output": str(args.output), "files": len(files), "bytes": sum(p["bytes"] for p in files),
                      "maxSeamJump": max(p["seamJump"] for p in files)}))


if __name__ == "__main__":
    main()
