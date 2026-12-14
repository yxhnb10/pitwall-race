"""Prepare Formula engine loops and a listening build from user-supplied recordings."""
from pathlib import Path
import argparse
import hashlib
import json
import subprocess

import numpy as np
from scipy import ndimage, signal
from scipy.io import wavfile

RATE = 48000
RPM_DIVISOR = 120
SHIFT_CUT_S = .028
# Timecodes and tracking bands come from the recording's spectrum. The
# resulting RPM anchors and on/off timbres are authored for the game's mixer.
WINDOWS = {
    4600: ((12.44, 12.83, (143, 175)), (43.92, 44.32, (139, 174))),
    6400: ((44.65, 45.17, (148, 182)), (11.86, 12.27, (142, 175))),
    8200: ((7.12, 7.59, (156, 198)), (12.39, 12.80, (145, 178))),
    10200: ((53.10, 54.25, (157, 198)), (42.36, 42.75, (151, 192))),
    11800: ((8.63, 9.70, (171, 213)), (41.48, 41.88, (169, 208))),
}


def filt(x, edge, kind, order=3):
    return signal.sosfiltfilt(signal.butter(order, edge, fs=RATE, btype=kind, output="sos"), x)


def periodic_loop(raw, start, end, band, rpm, harmonic=2):
    lo, hi = round(start * RATE), round(end * RATE)
    pad = round(.145 * RATE)
    padded = raw[lo-pad:hi+pad]
    carrier = filt(padded, band, "bandpass", 5)
    raw_phase = np.unwrap(np.angle(signal.hilbert(carrier))) / (2 * np.pi * harmonic)
    phase = ndimage.gaussian_filter1d(raw_phase, RATE * .012, mode="nearest")[pad:-pad]
    derivative = RATE * np.diff(phase)
    root_hz = float(np.median(derivative))
    if not (band[0] / harmonic < root_hz < band[1] / harmonic and derivative.min() > 0):
        raise ValueError(f"Unstable tracked phase at {start}s, {root_hz:.2f}Hz")
    section = raw[lo:hi]
    first = np.ceil(phase[0]) + 3
    fade_cycles = 4
    cycles = int(phase[-1] - first - fade_cycles) - 1
    if cycles < 12:
        raise ValueError(f"Not enough cycles at {start}s: {cycles}")
    length = round(cycles * RATE / (rpm / RPM_DIVISOR))
    step = cycles / length
    overlap = round(fade_cycles / step)
    target = first + np.arange(length + overlap) * step
    stretched = np.interp(target, phase, section)
    a = .5 - .5 * np.cos(np.linspace(0, np.pi, overlap, endpoint=False))
    loop = stretched[:length].copy()
    loop[:overlap] = (1 - a) * stretched[length:] + a * loop[:overlap]
    return loop, cycles, root_hz


def bell(center, q, gain_db):
    """Peaking EQ coefficients. The caller halves gain for zero-phase two-pass use."""
    amplitude = 10 ** (gain_db / 40)
    angle = 2 * np.pi * center / RATE
    alpha = np.sin(angle) / (2 * q)
    cosine = np.cos(angle)
    return np.array([1 + alpha * amplitude, -2 * cosine, 1 - alpha * amplitude]), np.array(
        [1 + alpha / amplitude, -2 * cosine, 1 - alpha / amplitude]
    )


def tone(x, view, layer, car):
    cut = {("ext", "on"): 7600, ("ext", "off"): 5400,
           ("int", "on"): 5900, ("int", "off"): 4200}[view, layer]
    level = ({("ext", "on"): .128, ("ext", "off"): .074,
              ("int", "on"): .136, ("int", "off"): .082} if car == "LC26" else
             {("ext", "on"): .160, ("ext", "off"): .100,
              ("int", "on"): .135, ("int", "off"): .083})[view, layer]
    n = len(x)
    y = filt(np.tile(x, 3), (43, cut), "bandpass")
    if car == "LC26":
        # Add weight above the sub-bass while keeping the high rev edge present.
        center, gain = (220, 3.2) if view == "int" else (245, 2.8)
        for freq, q, db in ((center, .82, gain), (2800, .62, 1.4)):
            b, a = bell(freq, q, db * .5)
            y = signal.filtfilt(b, a, y)
    y = y[n:2*n]
    y -= y.mean()
    y *= min(level / np.sqrt(np.mean(y*y)), .85 / np.max(np.abs(y)))
    return y


def listen(loops, output, car, windows):
    # Illustrative driving input, not an analysis or replay of the capture.
    keys = np.array([
        [0, 5200, .12], [.8, 6200, .48], [3.00, 11600, 1], [3.028, 8400, 1],
        [4.55, 11900, 1], [4.578, 9320, 1], [6.25, 11800, 1], [6.278, 10100, 1],
        [7.70, 11600, 1], [8.44, 11730, .93], [8.59, 10950, .08], [9.44, 8400, 0],
        [9.87, 7900, .04], [10.04, 9850, .25], [10.35, 8750, .05], [11.30, 7150, .11],
        [11.9, 7680, .48], [12.7, 8800, .66], [13.7, 9600, .71], [14, 9600, .4],
    ])

    def render(view, rpm, throttle):
        phase = np.cumsum(rpm / (RPM_DIVISOR * RATE))
        result = np.zeros_like(rpm)
        rpms = np.array(list(windows))
        curve = np.asarray([0, .13, .51, .83, 1])
        blend = np.interp(throttle, [0, .24, .55, .82, 1], curve)
        for layer, gain in (("on", blend), ("off", 1 - blend)):
            for i, anchor in enumerate(rpms):
                lo = rpms[i - 1] if i else anchor
                hi = rpms[i + 1] if i < len(rpms)-1 else anchor
                mix = np.where(rpm < anchor, (rpm - lo) / max(1, anchor - lo),
                               (hi - rpm) / max(1, hi - anchor))
                if i == 0:
                    mix[rpm <= anchor] = 1
                if i == len(rpms)-1:
                    mix[rpm >= anchor] = 1
                mix = np.clip(mix, 0, 1)
                y, cycles = loops[view, layer, anchor]
                pos = np.remainder(phase, cycles) * (len(y) / cycles)
                wave = np.interp(pos, np.arange(len(y) + 1), np.r_[y, y[:1]])
                result += wave * gain * mix
        return result

    def fade(x, head, tail):
        n, m = round(head * RATE), round(tail * RATE)
        x[:n] *= np.linspace(0, 1, n)
        x[-m:] *= np.linspace(1, 0, m)
        return x

    def short_shift_gain(t, times):
        gain = np.ones_like(t)
        for at in times:
            cut, floor = (SHIFT_CUT_S, .76) if car == "LC26" else (.06, .55)
            gain *= np.interp(t - at, [0, .005, cut], [1, floor, 1])
        return gain

    t = np.arange(round(keys[-1, 0] * RATE))/RATE
    cabin = render("int", np.interp(t, keys[:, 0], keys[:, 1]), np.interp(t, keys[:, 0], keys[:, 2]))
    cabin_shifts = (3.00, 4.55, 6.25)
    cabin *= short_shift_gain(t, cabin_shifts)
    cabin = fade(cabin, .18, .30)

    t = np.arange(round(7.2 * RATE))/RATE
    xy = (t - 3.6) * 60
    distance = np.hypot(xy, 10.5)
    doppler = 343 / (343 + 60 * xy / distance)
    rpm = np.interp(t, [0, 1.28, 1.308, 3, 3.67, 5.8, 7.2],
                    [9300, 11800, 9700, 11600, 11800, 9800, 7600])
    level = np.interp(t, [0, 3.65, 4.05, 7.2], [.96, 1, .24, .09])
    fly = render("ext", rpm * doppler, level) * (10.5 / distance) ** .85
    fly *= short_shift_gain(t, (1.28,))
    fly = fade(fly, .24, .4)
    pan = np.clip(xy / 34, -.65, .65)
    stereo = np.vstack((np.stack((cabin, cabin), axis=-1), np.zeros((RATE, 2)),
                        np.stack((fly * np.sqrt(1-pan), fly * np.sqrt(1+pan)), axis=-1)))
    stereo *= min(1.6, .91 / np.max(np.abs(stereo)))
    wavfile.write(output / f"{car}-engine-demo.wav", RATE, np.round(stereo * 32767).astype(np.int16))
    return {"cabinSec": 14, "gapSec": 1, "tracksideSec": 7.2, "peak": round(float(np.max(np.abs(stereo))), 5),
            "cabinShiftsSec": cabin_shifts, "shiftCutMs": round((SHIFT_CUT_S if car == "LC26" else .06) * 1000)}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("source", type=Path)
    p.add_argument("--ffmpeg", type=Path, required=True)
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--car", choices=("LC26", "LC25"), default="LC26")
    p.add_argument("--windows", type=Path, help="Verified sample windows for a different recording")
    args = p.parse_args()
    if args.car == "LC25" and not args.windows:
        p.error("LC25 requires its own verified sample windows")
    windows = WINDOWS if args.windows is None else {int(rpm): windows for rpm, windows in json.loads(
        args.windows.read_text(encoding="utf-8")).items()}
    assert sorted(windows) == list(windows) and len(windows) == 5 and all(len(w) == 2 for w in windows.values())
    out = args.output / "sound-bank"
    out.mkdir(exist_ok=True, parents=True)
    raw = subprocess.check_output([str(args.ffmpeg), "-nostdin", "-v", "error", "-i", str(args.source),
                                   "-map", "0:a:0", "-ac", "1", "-ar", str(RATE), "-f", "f32le", "-"])
    source = np.frombuffer(raw, dtype="<f4").astype(np.float64)
    assert len(source) / RATE > max(end for pairs in windows.values() for _, end, _ in pairs) + .2
    raw = filt(source, 39, "highpass")
    loops, audit = {}, []
    bank = {"source": f"Engine recording provided by PITWALL, adapted for {args.car}",
            "sampleRate": RATE, "loopSeconds": 1.2, "engine": {"ext": [], "int": []},
            "turbo": [], "transmission": [], "oneshots": [], "silentEvents": ["limiter", "blowoff"],
            "throttleCurve": {"ext": [[0,0], [.22,.13], [.56,.54], [.83,.83], [1,1]],
                              "int": [[0,0], [.22,.15], [.56,.58], [.83,.87], [1,1]]}}
    if args.car == "LC26":
        bank["shift"] = {"style": "sequential", "cutS": SHIFT_CUT_S,
                         "sequentialEnvelope": {"onFloor": .76, "offFloor": .88}}
    else:
        bank["throttleCurve"] = {"ext": [[0,0], [.19,.12], [.55,.68], [1,1]],
                                 "int": [[0,0], [.19,.10], [.55,.65], [1,1]]}

    def write_asset(file, data):
        subprocess.run([str(args.ffmpeg), "-nostdin", "-v", "error", "-y", "-f", "f32le",
                        "-ac", "1", "-ar", str(RATE), "-i", "-", "-map_metadata", "-1", "-c:a", "libvorbis",
                        "-q:a", "6", str(out / file)], input=data.astype("<f4").tobytes(), check=True)
        payload = (out / file).read_bytes()
        assert payload.startswith(b"OggS")
        return hashlib.sha256(payload).hexdigest()

    for rpm, variants in windows.items():
        for layer, (start, end, band) in zip(("on", "off"), variants):
            harmonic = 2 if args.car == "LC26" else 4
            loop, cycles, root_hz = periodic_loop(raw, start, end, band, rpm, harmonic)
            for view in ("ext", "int"):
                grain = tone(loop, view, layer, args.car)
                loops[(view, layer, rpm)] = (grain, cycles)
                reps = max(2, round(1.20 * RATE / len(grain)))
                file = f"engine_{view}_{layer}_{rpm}.ogg"
                for count in range(reps, reps + 4):
                    full = np.tile(grain, count)
                    sha = write_asset(file, full)
                    # Exact-cycle encodes can hit a Vorbis frame boundary that trims
                    # the last 128 samples. Try a longer whole-cycle loop in that case.
                    pcm = subprocess.check_output([str(args.ffmpeg), "-nostdin", "-v", "error", "-i", str(out / file),
                                                   "-ac", "1", "-ar", str(RATE), "-f", "f32le", "-"])
                    decoded = np.frombuffer(pcm, dtype="<f4")
                    if len(decoded) == len(full):
                        break
                jump = float(abs(decoded[0] - decoded[-1]))
                assert len(decoded) == len(full) and np.max(np.abs(decoded)) < 1 and jump < .24, (
                    file, len(full), len(decoded), float(np.max(np.abs(decoded))), jump
                )
                bank["engine"][view].append({"file": file, "layer": layer, "rpm": rpm, "channels": 1,
                    "rms": round(float(np.sqrt(np.mean(full*full))), 6)})
                audit.append({"file": file, "sha256": sha, "sourceWindowSec": [start, end],
                              "trackedCycleHz": round(root_hz, 3), "pitchRatio": round(rpm / RPM_DIVISOR / root_hz, 4),
                              "seconds": round(len(decoded)/RATE, 5), "decodedSeamJump": round(jump, 6)})

    (out / "manifest.json").write_text(json.dumps(bank, indent=2) + "\n", encoding="utf-8")
    report = {"localOnly": True, "sourceSha256": hashlib.sha256(args.source.read_bytes()).hexdigest(),
              "durationSec": round(len(source)/RATE, 4), "sourcePeak": float(np.max(np.abs(source))),
              "notes": ["Game RPM anchors are playback targets, not measured telemetry.",
                        "Low RPM and throttle-release timbre are approximations from the provided track.",
                        "The mono capture contains no separate cockpit and exterior tracks."],
              "demo": listen(loops, args.output, args.car, windows), "files": audit}
    (args.output / "bank-report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"sourceSec": report["durationSec"], "loops": len(loops),
                       "maxSeamJump": max(f.get("decodedSeamJump", 0) for f in audit), "demo": report["demo"]}))


if __name__ == "__main__":
    main()
