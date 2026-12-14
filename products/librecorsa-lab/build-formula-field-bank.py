"""Build a sampled trackside Formula 1 voice (FFmpeg libvorbis, NumPy, SciPy).

Use the public HQ previews named below. The licensor allows redistribution
and adaptations under CC BY-NC 4.0. Exact F1 season and engine are unknown.
"""
import argparse
import hashlib
import json
from pathlib import Path
import runpy
import subprocess

import numpy as np


COMMON = runpy.run_path(str(Path(__file__).with_name("build-gt3-field-bank.py")))
RATE = COMMON["RATE"]
LICENSE = "https://creativecommons.org/licenses/by-nc/4.0/"
CREATOR = "Geoff Bremner Audio"
SOURCES = {
    "752264": {"title": "live formula 1 racing", "path": "geoff-bremner-752264-hq-preview.mp3",
               "sha256": "b437fe1a621ff629e4b71a86476985a5ccd200d4cea1b55ba06627cfbc095eb6"},
    "752118": {"title": "live formula 1 racing 4", "path": "geoff-bremner-752118-hq-preview.mp3",
               "sha256": "2f1c41d7c13eca9231f3d041d291df7ad781ad758d821cc788396581fcbc44b8"},
}
# Each pair is an exterior passing sound and a less prominent passing/receding
# sound. These are approximations of high/low load, not a telemetry reference.
# Follow the cleanest harmonic instead of following a generic synthetic RPM
# curve, and repitch the resulting real loop to its playback RPM anchor.
WINDOWS = {
    4000: (("752264", (2.10, 2.48), (455, 530), 2), ("752264", (2.47, 2.85), (690, 780), 3)),
    6000: (("752118", (3.94, 4.35), (225, 286), 1), ("752264", (6.08, 6.50), (735, 800), 3)),
    8000: (("752118", (.88, 1.27), (453, 520), 2), ("752118", (4.31, 4.69), (680, 758), 3)),
    10000: (("752118", (2.95, 3.30), (710, 820), 3), ("752264", (3.56, 3.88), (700, 800), 3)),
    12500: (("752118", (2.75, 3.16), (465, 585), 2), ("752264", (2.17, 2.60), (450, 540), 2)),
}


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("sources", type=Path, help="Directory containing the two exact public preview files")
    ap.add_argument("output", type=Path)
    ap.add_argument("--ffmpeg", default="ffmpeg")
    args = ap.parse_args()
    raw = {}
    for key, source in SOURCES.items():
        path = args.sources / source["path"]
        if hashlib.sha256(path.read_bytes()).hexdigest() != source["sha256"]:
            ap.error(f"Mismatched source bytes for {source['title']}")
        data = subprocess.check_output([args.ffmpeg, "-v", "error", "-i", str(path),
                                       "-ac", "1", "-ar", str(RATE), "-f", "f32le", "-"])
        raw[key] = COMMON["filtered"](np.frombuffer(data, dtype="<f4"), 76, "highpass", 3)
        source["page"] = f"https://freesound.org/people/Geoff-Bremner-Audio/sounds/{key}/"
        source["download"] = f"https://cdn.freesound.org/previews/{key[:3]}/{key}_10643461-hq.mp3"
    args.output.mkdir(parents=True, exist_ok=True)
    manifest = {
        "source": "Formula 1 trackside recordings by Geoff Bremner Audio. Car and recording season unspecified; PITWALL RPM loop adaptation.",
        "sampleRate": RATE, "loopSeconds": 1.04,
        "engine": {"ext": [], "int": []}, "turbo": [], "transmission": [], "oneshots": [],
        "silentEvents": ["limiter", "blowoff"],
        "throttleCurve": {"ext": [[0, 0], [.19, .12], [.55, .68], [1, 1]],
                          "int": [[0, 0], [.19, .10], [.55, .65], [1, 1]]},
    }
    files = []
    cutoffs = {("ext", "on"): 6300, ("ext", "off"): 3400, ("int", "on"): 3650, ("int", "off"): 2050}
    for view, entries in manifest["engine"].items():
        for i, layer in enumerate(("on", "off")):
            for rpm, pair in WINDOWS.items():
                key, span, band, harmonic = pair[i]
                loop, frequency, cycles = COMMON["band_locked_loop"](
                    raw[key], span, rpm, layer, view, band=band, harmonic=harmonic,
                    pattern_range=(218, 291), rpm_divider=40, cutoff=cutoffs[view, layer],
                )
                file = f"engine_{view}_{layer}_{rpm}.ogg"
                target = args.output / file
                subprocess.run([args.ffmpeg, "-v", "error", "-y", "-f", "f32le", "-ac", "1", "-ar", str(RATE),
                                "-i", "-", "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:a", "+bitexact",
                                "-c:a", "libvorbis", "-q:a", "6", str(target)],
                               input=loop.astype("<f4").tobytes(), check=True)
                payload = target.read_bytes()
                if payload[:4] != b"OggS":
                    raise ValueError(file)
                entries.append({"file": file, "layer": layer, "rpm": rpm, "channels": 1,
                                "rms": round(float(np.sqrt(np.mean(loop**2))), 5)})
                files.append({"file": file, "sha256": hashlib.sha256(payload).hexdigest(), "bytes": len(payload),
                              "sourceId": key, "sourceWindowS": list(span), "sourcePatternHz": round(frequency, 2),
                              "sourceLoopCycles": cycles, "seconds": round(len(loop)/RATE, 5),
                              "seamJump": round(float(abs(loop[-1] - loop[0])), 5)})
    (args.output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    (args.output / "PROVENANCE.json").write_text(json.dumps({
        "creator": CREATOR, "sources": SOURCES, "license": "CC BY-NC 4.0", "licenseUrl": LICENSE,
        "restrictions": "Noncommercial use with attribution. No association or endorsement implied.",
        "changes": "Trackside passes trimmed, pitch stabilized and remapped to game RPM, phase-matched loops and cabin/light-load EQ.",
        "limitations": "Actual Formula 1 race audio, recording season and cars undisclosed. Cabin, rev and throttle curves are modeled; no claim of an LC25 or LC26 recording.",
        "files": files,
    }, indent=2) + "\n", encoding="utf-8")
    credit = "\n".join(f"- [{s['title']}]({s['page']})" for s in SOURCES.values())
    (args.output / "CREDITS.md").write_text(
        f"# Sampled Formula 1 trackside engine bank\n\nRecordings by **{CREATOR}** under [CC BY-NC 4.0]({LICENSE}):\n\n{credit}\n\n"
        "PITWALL trimmed and remapped the pitch, made seamless loops, and filtered cabin and throttle variants. "
        "The recordings are real trackside race sounds. The recording season and individual cars are undisclosed. "
        "The bank is an audible approximation for the Formula prototypes, not a factory or cockpit recording. "
        "Use is noncommercial with attribution. No endorsement is implied.\n", encoding="utf-8",
    )
    print(json.dumps({"output": str(args.output), "files": len(files), "bytes": sum(p["bytes"] for p in files),
                      "maxSeamJump": max(p["seamJump"] for p in files)}))


if __name__ == "__main__":
    main()
