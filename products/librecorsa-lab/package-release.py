"""Build the local preview ZIP and its corresponding source from a tested build."""
import gzip
import json
import runpy
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.request import ProxyHandler, Request, build_opener
from zipfile import ZipFile, ZIP_DEFLATED


product = Path(__file__).resolve().parent
upstream, output = [Path(p).resolve(strict=True) for p in sys.argv[1:3]]
game = output / "web"
assert (game / "assets/app.js").is_file()
preview = output / "PITWALL-Race-local-preview.zip"
source = output / "PITWALL-Race-source.zip"


def add_tree(archive, folder, prefix, excluded=frozenset()):
    for file in sorted(folder.rglob("*")):
        relative = file.relative_to(folder)
        if relative.as_posix() not in excluded and file.is_file() and file.resolve().is_relative_to(folder) and not any(
            p.startswith(".") or p == "node_modules" or p == "__pycache__" for p in relative.parts
        ):
            archive.write(file, f"{prefix}/{relative.as_posix()}")


def compressed_zip(file):
    return ZipFile(file, "w", ZIP_DEFLATED, compresslevel=6)


def package_extension(destination, product, license_file):
    # The extension uses the driver seat, while same-origin race timing is web-only.
    ui = product / "racewall/ui"
    timing_import = 'import { mountLiveTiming, openTimingFeed } from "./live-timing.mjs";'
    timing_style = '  <link rel="stylesheet" href="./race-timing.css">\n'
    unavailable_timing = ('const webTiming = () => { throw Error("Official timing requires the web engineer desk."); };\n'
                          'const mountLiveTiming = webTiming, openTimingFeed = webTiming;')
    desk = (ui / "desk.mjs").read_text(encoding="utf-8")
    index = (ui / "index.html").read_text(encoding="utf-8")
    if (desk.count(timing_import) != 1 or index.count(timing_style) != 1 or
            'const extension = location.protocol === "chrome-extension:";' not in desk or
            'const timingCode = !extension && ' not in desk):
        raise ValueError("Recheck web-only timing before packaging the Chrome extension.")
    with compressed_zip(destination) as archive:
        for file in sorted(ui.iterdir()):
            if not file.is_file() or file.name in {"race-timing.css", "live-timing.mjs"}:
                continue
            if file.name == "desk.mjs":
                archive.writestr(file.name, desk.replace(timing_import, unavailable_timing))
            elif file.name == "index.html":
                archive.writestr(file.name, index.replace(timing_style, ""))
            else:
                archive.write(file, file.name)
        for file in sorted((product / "racewall/extension").iterdir()):
            if file.is_file():
                archive.write(file, file.name)
        archive.write(license_file, "LICENSE")
        archive.write(product / "racewall/README.md", "README.md")


with compressed_zip(source) as archive:
    # Match the module scope of the monorepo when rebuilding in a standalone directory.
    archive.writestr("package.json", '{"private":true,"type":"module"}\n')
    add_tree(archive, product, "products/librecorsa-lab")
    archive.write(product / "README.md", "README.md")
    archive.writestr("BUILD.md", """# PITWALL RACE
Run from the extracted root on Node.js 22.18+ and Python 3.13.

    npm ci --prefix upstream
    node products/librecorsa-lab/build.mjs upstream librecorsa-lab-rebuilt --workspace-output
    python products/librecorsa-lab/package-release.py upstream work/librecorsa-releases/librecorsa-lab-rebuilt

Extract PITWALL-Race-local-preview.zip into a new folder and run node preview.mjs 4282.
Use http://127.0.0.1:4282/ to start. See upstream/LICENSE, upstream/CREDITS.md,
products/librecorsa-lab/stock-assets/CAR-MODEL-CREDITS.md and circuit NOTICE files.
""")
    add_tree(archive, upstream / "src", "upstream/src", {
        "app/opengraph-image.jpg","app/twitter-image.jpg","components/ui/logo/geometry.ts",
        "components/ui/LibreCorsaLogo.tsx","lib/home/circuit-outlines.json"})
    archive.write(product / "racewall/brand.tsx","upstream/src/components/ui/LibreCorsaLogo.tsx")
    archive.writestr("upstream/src/lib/home/circuit-outlines.json","{}")
    add_tree(archive, upstream / "scripts", "upstream/scripts")
    for directory in ("ai","basis","sky"):
        add_tree(archive, upstream / "public" / directory, "upstream/public/"+directory)
    archive.write(game/"tracks/index.json","upstream/public/tracks/index.json")
    model = "cars/f12026/model/f12026.glb"
    archive.write(upstream / "public" / model,"upstream/public/"+model)
    for file in ("README.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "CREDITS.md", "package.json",
                 "package-lock.json", "next.config.ts", "postcss.config.mjs", "tsconfig.json"):
        archive.write(upstream / file, f"upstream/{file}")

with compressed_zip(preview) as archive:
    add_tree(archive, game, "web")
    for file in ("README.md", "preview.mjs", "Play.cmd", "racewall/server.mjs", "racewall/control.mjs",
                 "racewall/pass.mjs", "racewall/driver-numbers.mjs", "racewall/multiplayer.mjs", "racewall/race-safety.mjs", "racewall/broadcast-feed.mjs", "racewall/neutral-laps.mjs",
                 "racewall/live-timing.mjs", "racewall/safety-car.mjs", "racewall/safety-car-contact.mjs", "racewall/safety-car-pose.mjs",
                 "racewall/contact-sync.mjs", "racewall/mandatory-pit.mjs", "racewall/recovery.mjs", "racewall/championship.mjs",
                 "racewall/race-line-ledger.mjs", "racewall/steward-penalties.mjs", "racewall/tyre-use.mjs",
                 "racewall/practice-panel-sites.json",
                 "racewall/qualifying-grid.mjs", "racewall/practice-finish.mjs",
                 "racewall/practice-launch.mjs", "racewall/white-line-judge.mjs", "racewall/white-line-layouts.json",
                 "racewall/track-discipline.mjs", "racewall/track-limit-pace.mjs", "racewall/blue-flag.mjs",
                 "racewall/delta-ai60-reference.json"):
        archive.write(product / file, file)
    for file in ("race-runtime.cjs", "race-runtime.LICENSE"):
        archive.write(output / file, file)
    archive.write(source, source.name)

extension = output / "PITWALL-Race-Wall-Chrome.zip"
package_extension(extension, product, game / "LICENSE")

with TemporaryDirectory(prefix="pitwall-race-") as temp:
    with ZipFile(preview) as archive:
        assert archive.testzip() is None
        archive.extractall(temp)
    runpy.run_path(str(product / "racewall/install-site.py"))["prepare_models"](Path(temp) / "web")
    creation = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    with subprocess.Popen([shutil.which("node"), "preview.mjs", "0"], cwd=temp, text=True,
                          stdout=subprocess.PIPE, creationflags=creation) as process:
        try:
            url = process.stdout.readline().strip()
            assert url.startswith("http://127.0.0.1:") and url.endswith("index.html")
            http = build_opener(ProxyHandler({}))
            origin = url.split("/toy/", 1)[0]
            model = "tracks/sepang_practice/sepang_practice.glb"
            asset = origin + "/drive/" + model
            with http.open(Request(asset, headers={"Accept-Encoding": "gzip"}), timeout=8) as response:
                assert response.headers["Content-Encoding"] == "gzip" and response.headers["Vary"] == "Accept-Encoding"
                compressed_tag = response.headers["ETag"]
                raw = (game / model).read_bytes()
                assert gzip.decompress(response.read()) == raw
            with http.open(Request(asset, headers={"Accept-Encoding": "*, gzip;q=0"}, method="HEAD"), timeout=5) as response:
                assert not response.headers["Content-Encoding"] and int(response.headers["Content-Length"]) == len(raw)
                assert response.headers["ETag"] != compressed_tag
            for address, marker in ((url, b"assets/app.js"), (origin + "/engineer/", b"desk.mjs"),
                                    (origin + "/watch/", b"assets/app.js"), (origin + "/results/", b"results.mjs")):
                with http.open(address, timeout=5) as response:
                    assert response.status == 200 and marker in response.read()
            with http.open(origin + "/source/" + source.name, timeout=5) as response:
                assert response.read(4) == b"PK\x03\x04"
            layouts = []
            root_url = url.removesuffix("index.html")
            practice = json.loads((product / "practice-circuits/manifest.json").read_text(encoding="utf-8"))
            with http.open(root_url + "tracks/index.json", timeout=5) as response:
                track_index = {row["id"]: row for row in json.load(response)}
            assert set(track_index)=={row["index"]["id"] for row in practice}
            for item in practice:
                listing = item["index"]
                track = listing["id"]
                assert track_index.get(track) == listing
                prefix = root_url + f"tracks/{track}/"
                with http.open(prefix + "track_data.json", timeout=5) as response:
                    meta = json.load(response)["metadata"]
                assert abs(meta["lengthMeters"] - listing["lengthM"]) < 3
                assert meta["mesh"]["url"] == f"/tracks/{track}/{track}.glb"
                with http.open(prefix + f"{track}.glb", timeout=5) as response:
                    assert response.read(4) == b"glTF"
                with http.open(prefix + "NOTICE.txt", timeout=5) as response:
                    assert len(response.read()) > 100
                layouts.append({"id": track, "lengthMeters": meta["lengthMeters"], "practice": True})
        finally:
            process.terminate()

with ZipFile(source) as archive:
    assert archive.testzip() is None
    assert not any("node_modules" in name.split("/") for name in archive.namelist())
    for file in ("upstream/LICENSE", "upstream/package-lock.json", "products/librecorsa-lab/build.mjs",
                 "products/librecorsa-lab/practice-circuits/sepang_practice/sepang_practice.glb",
                 "products/librecorsa-lab/practice-circuits/spa_francorchamps_practice/spa_francorchamps_practice.glb",
                 "products/librecorsa-lab/racewall/control.mjs", "upstream/public/tracks/index.json"):
        archive.getinfo(file)
    assert not any(x in name for name in archive.namelist() for x in
                ("upstream/public/audio/", "upstream/public/branding/", "upstream/public/cars/shared/",
                 "upstream/public/cars/f12026/audio/","/tracks/rwanda_official","/f1_real_","/pirelli-2025"))
for file in game.rglob("*"):
    if not file.is_file(): continue
    rel=file.relative_to(game).as_posix()
    assert not rel.startswith(("tracks/rwanda","audio/","cars/f12026/audio/","lc26/audio/")),rel
    if rel.startswith("cars/shared/tyres/"): assert file.name.startswith("pitwall-"), rel
    if file.suffix == ".js":
        text=file.read_text(encoding="utf8")
        for bad in ("RISE Motordrome","rwanda_official","/audio/f1_real_", "pirelli-2025"):
            assert bad not in text,(rel,bad)
assert "Powered by LibreCorsa" in (game/"about/index.html").read_text(encoding="utf8")

print(json.dumps({"previewBytes": preview.stat().st_size, "sourceBytes": source.stat().st_size,
                  "extensionBytes": extension.stat().st_size, "packagedLayouts": layouts, "extractedHTTP": "ok"}))
