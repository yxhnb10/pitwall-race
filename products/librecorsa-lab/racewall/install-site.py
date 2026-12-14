"""Install only race.pitwallf1.tech on the existing Shanghai edge."""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import shutil
import stat
import subprocess
import tempfile
import time
import zipfile


HOST = "race.pitwallf1.tech"
IP = "43.142.109.208"
BASE = Path("/opt/pitwall-race")
NODE = Path("/opt/pitwall/runtime/node-v24.19.0-linux-x64/bin/node")
CADDY = Path("/opt/pitwall/caddy-private/usr/bin/caddy")
EDGE = Path("/etc/pitwall/Caddyfile-public")
EDGE_SERVICE = "pitwall-public-https.service"
RACE_SERVICE = "pitwall-race.service"
PORT = 4090
MARKER = "# PITWALL RACE ISOLATED VHOST"
ORIGIN_TLS_CA = Path("/etc/pitwall/origin-tls/ca.pem")
ORIGIN_TLS_DROP_IN = Path("/etc/systemd/system/pitwall-https-preview.service.d/65-origin-tls.conf")


SITE = """# PITWALL RACE ISOLATED VHOST
https://race.pitwallf1.tech:443 {
    bind 0.0.0.0
    tls {
        issuer acme {
            dir https://acme-v02.api.letsencrypt.org/directory
        }
    }
    header {
        Strict-Transport-Security "max-age=86400"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "no-referrer"
    }
    encode gzip
    reverse_proxy 127.0.0.1:4090 {
        header_up X-Real-IP {remote_host}
    }
}
http://race.pitwallf1.tech:80 {
    bind 0.0.0.0
    redir https://race.pitwallf1.tech{uri} permanent
}
"""


def run(*args, timeout=12):
    result = subprocess.run([str(x) for x in args], capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f"{args[0]} failed\n{result.stderr[-1600:]}")
    return result.stdout


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def replace(target, data, mode, uid=0, gid=0):
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix=target.name + "-", delete=False) as fd:
        tmp = Path(fd.name)
        os.fchmod(fd.fileno(), mode)
        os.fchown(fd.fileno(), uid, gid)
        fd.write(data)
    try:
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)


def curl(url, *options):
    return run("curl", "--noproxy", "*", "-fsS", "--max-time", 5, *options, url, timeout=8)


def proxy_probe(host):
    return run("curl", "--noproxy", "*", "-sS", "--max-time", 5, "--resolve", f"{host}:443:127.0.0.1",
               "-o", "/dev/null", "-w", "%{http_code}", f"https://{host}/healthz", timeout=8)


def origin_snapshot():
    return {
        "main": json.loads(curl("http://127.0.0.1:4180/healthz"))["release"],
        "mainHttps": proxy_probe("pitwallf1.tech"),
        "telemetryHttps": proxy_probe("gametel.pitwallf1.tech"),
        "toyPid": run("systemctl", "show", "-p", "MainPID", "--value", "pitwall-toy.service").strip(),
        "gamePid": run("systemctl", "show", "-p", "MainPID", "--value", "pitwall-game.service").strip(),
    }


def unit(version):
    origin_tls = f"Environment=PITWALL_PASS_ORIGIN_TLS_CA={ORIGIN_TLS_CA}\n" if ORIGIN_TLS_DROP_IN.is_file() else ""
    return f"""[Unit]
Description=PITWALL Race and Engineer Wall
After=network.target

[Service]
Type=simple
DynamicUser=yes
WorkingDirectory={BASE}/current
ExecStart={NODE} {BASE}/current/preview.mjs {PORT}
Environment=RACE_PUBLIC_ORIGIN=https://{HOST}
Environment=RACE_RELEASE={version}
{origin_tls}Environment=RACE_STATE_FILE=/var/lib/pitwall-race/race-control.json
StateDirectory=pitwall-race
StateDirectoryMode=0700
Restart=on-failure
RestartSec=2s
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
MemoryMax=224M
TasksMax=40
TimeoutStopSec=5s

[Install]
WantedBy=multi-user.target
"""


def extract(archive, dest):
    with zipfile.ZipFile(archive) as package:
        seen = set()
        total = 0
        for item in package.infolist():
            p = PurePosixPath(item.filename)
            if p.is_absolute() or ".." in p.parts or "\\" in item.filename or p in seen or item.is_dir() or stat.S_ISLNK(item.external_attr >> 16):
                raise RuntimeError("Unexpected archive path")
            if p.parts[0] not in {"web", "README.md", "Play.cmd", "preview.mjs", "racewall", "race-runtime.cjs",
                                  "race-runtime.LICENSE", "PITWALL-Race-source.zip"}:
                raise RuntimeError("Unexpected archive entry")
            seen.add(p)
            total += item.file_size
            if total > 192 * 1024 * 1024:
                raise RuntimeError("Unexpected archive size")
            output = dest.joinpath(*p.parts)
            output.parent.mkdir(parents=True, exist_ok=True)
            with package.open(item) as src, output.open("xb") as dst:
                shutil.copyfileobj(src, dst)
        for name in ["preview.mjs", "racewall/server.mjs", "racewall/control.mjs", "racewall/pass.mjs", "racewall/multiplayer.mjs",
                     "racewall/race-safety.mjs", "racewall/broadcast-feed.mjs", "racewall/live-timing.mjs", "racewall/safety-car.mjs",
                     "racewall/safety-car-contact.mjs", "racewall/safety-car-pose.mjs", "racewall/contact-sync.mjs", "racewall/neutral-laps.mjs",
                     "racewall/race-line-ledger.mjs", "racewall/steward-penalties.mjs", "racewall/tyre-use.mjs", "racewall/qualifying-grid.mjs", "racewall/practice-finish.mjs",
                     "racewall/practice-launch.mjs", "racewall/white-line-judge.mjs", "racewall/white-line-layouts.json",
                     "racewall/track-discipline.mjs", "racewall/track-limit-pace.mjs", "racewall/blue-flag.mjs", "racewall/driver-numbers.mjs",
                     "racewall/mandatory-pit.mjs", "racewall/recovery.mjs", "racewall/championship.mjs", "racewall/delta-ai60-reference.json", "race-runtime.cjs", "web/index.html", "web/engineer/index.html", "web/control/index.html",
                     "web/assets/app.js", "web/about/index.html", "PITWALL-Race-source.zip"]:
            if not (dest / name).is_file():
                raise RuntimeError("Incomplete release: " + name)


def prepare_models(web):
    """Compress once in staging. Never spend a race tick compressing a car or track."""
    for model in web.rglob("*.glb"):
        if model.stat().st_size < 256 * 1024:
            continue
        original = model.read_bytes()
        encoded = gzip.compress(original, compresslevel=5, mtime=0)
        if len(encoded) < len(original) * .92:
            with model.with_suffix(".glb.gz").open("xb") as output:
                output.write(encoded)


def install(archive, version, resume=False):
    # Refuse activation if the live PITWALL issuer has not enabled the internal permission check.
    unknown_grant = json.dumps({"grant": secrets.token_urlsafe(32)})
    origin, ca = ("https://127.0.0.1:4442", ("--cacert", str(ORIGIN_TLS_CA))) if ORIGIN_TLS_DROP_IN.is_file() else ("http://127.0.0.1:4182", ())
    check = curl(origin + "/api/auth/pass/race-control-access", *ca, "-H",
                 "Content-Type: application/json", "--data-binary", unknown_grant)
    if json.loads(check) != {"active": False}:
        raise RuntimeError("Unexpected response from the PITWALL permission service")
    if BASE.is_symlink():
        raise RuntimeError("Invalid release base")
    releases = BASE / "releases"
    releases.mkdir(mode=0o755, parents=True, exist_ok=True)
    if releases.is_symlink():
        raise RuntimeError("Invalid release directory")
    dest = releases / version
    if not dest.exists():
        dest.mkdir(mode=0o755)
        extract(archive, dest)
        prepare_models(dest / "web")
        (dest / ".race-release").write_text(version)
    elif dest.is_symlink() or (dest / ".race-release").read_text() != version:
        raise RuntimeError("Partial release, refusing to activate")
    service_path = Path("/etc/systemd/system") / RACE_SERVICE
    current = BASE / "current"
    saved = service_path.read_bytes() if service_path.exists() else None
    old = current.readlink() if current.is_symlink() else None
    if current.exists() and not old:
        raise RuntimeError("Unexpected active release path")
    maintenance = service_path.parent / (RACE_SERVICE + ".d") / "99-maintenance-dec13.conf"
    disabled = maintenance.with_name(maintenance.name + ".disabled-" + version)
    if resume:
        if (maintenance.is_symlink() or not maintenance.is_file() or disabled.exists() or disabled.is_symlink()
                or digest(maintenance) != "deaf475618b02124d0cc340b201307c658ac86134a728ee3135f86339f58b54b"):
            raise RuntimeError("Unexpected maintenance override")
        if EDGE.is_symlink() or not EDGE.read_text().rstrip().endswith(SITE.strip()):
            raise RuntimeError("Verify the race vhost before resuming")
    elif maintenance.exists():
        raise RuntimeError("Explicit maintenance release required")
    next_path = BASE / ("next-" + version)
    next_path.symlink_to(dest, target_is_directory=True)
    restored = False
    try:
        os.replace(next_path, current)
        replace(service_path, unit(version).encode(), 0o644)
        if resume:
            os.replace(maintenance, disabled)
            restored = True
        run("systemctl", "daemon-reload")
        run("systemctl", "restart", RACE_SERVICE)
        for attempt in range(8):
            try:
                health = json.loads(curl(f"http://127.0.0.1:{PORT}/healthz"))
                if health == {"ok": True, "service": "pitwall-race", "release": version}:
                    control = run("curl", "--noproxy", "*", "-sS", "--max-time", 3, "-H", f"Host: {HOST}", "-o",
                                  "/dev/null", "-w", "%{http_code}", f"http://127.0.0.1:{PORT}/api/racecontrol")
                    if control != "401":
                        raise RuntimeError("Race Control must reject a request without PITWALL Pass")
                    if b"./assets/app.js" not in curl(f"http://127.0.0.1:{PORT}/watch/").encode():
                        raise RuntimeError("Spectator route did not serve the game frame")
                    run("systemctl", "enable", RACE_SERVICE)
                    return health
            except RuntimeError:
                if attempt == 7:
                    raise
            time.sleep(.3)
        raise RuntimeError("Race service did not become healthy")
    except Exception:
        if restored:
            os.replace(disabled, maintenance)
        if old and saved is not None:
            next_path.symlink_to(old, target_is_directory=True)
            os.replace(next_path, current)
            replace(service_path, saved, 0o644)
            run("systemctl", "daemon-reload")
            run("systemctl", "restart", RACE_SERVICE)
        else:
            run("systemctl", "stop", RACE_SERVICE)
            service_path.unlink(missing_ok=True)
            current.unlink(missing_ok=True)
            run("systemctl", "daemon-reload")
        raise


def add_site(version):
    if EDGE.is_symlink():
        raise RuntimeError("Unexpected edge configuration path")
    original = EDGE.read_bytes()
    contents = original.decode()
    if MARKER in contents:
        if not contents.rstrip().endswith(SITE.strip()):
            raise RuntimeError("Existing race route differs")
        return False
    if HOST in contents or contents.count("    auto_https off\n") != 1:
        raise RuntimeError("Unexpected edge baseline")
    # Existing hosts have manually configured certificates and keep their explicit HTTP routes.
    # Only the new vhost asks Caddy to acquire and renew a certificate.
    if set(re.findall(r"^https://([^:]+):443 \{", contents, re.M)) != {"pitwallf1.tech", "gametel.pitwallf1.tech"}:
        raise RuntimeError("Existing TLS sites changed")
    if len(re.findall(r"^    tls /[^ ]+ /[^ ]+\s*$", contents, re.M)) != 2:
        raise RuntimeError("Existing site no longer uses explicit TLS files")
    candidate = contents.replace("    auto_https off\n", "    auto_https disable_redirects\n", 1).rstrip() + "\n\n" + SITE
    mode = EDGE.stat()
    staging = EDGE.with_name(EDGE.name + ".race-" + version)
    replace(staging, candidate.encode(), 0o640, mode.st_uid, mode.st_gid)
    try:
        run("sudo", "-n", "-u", "pitwall-proxy", CADDY, "validate", "--config", staging, "--adapter", "caddyfile")
        previous = origin_snapshot()
        if not all(previous[k].isdigit() and previous[k] != "000" for k in ["mainHttps", "telemetryHttps"]):
            raise RuntimeError("Could not establish baseline for current sites")
        backup = EDGE.with_name(EDGE.name + ".before-race-" + version)
        if not backup.exists():
            replace(backup, original, 0o640, mode.st_uid, mode.st_gid)
        if EDGE.read_bytes() != original:
            raise RuntimeError("Edge configuration changed during validation")
        os.replace(staging, EDGE)
        try:
            run("systemctl", "restart", EDGE_SERVICE, timeout=16)
            if origin_snapshot() != previous:
                raise RuntimeError("Existing site health changed after adding race vhost")
            redirect = run("curl", "--noproxy", "*", "-sS", "--max-time", 5, "--resolve", f"{HOST}:80:127.0.0.1",
                           "-o", "/dev/null", "-w", "%{redirect_url}", f"http://{HOST}/engineer/")
            if redirect != f"https://{HOST}/engineer/":
                raise RuntimeError("Race-only HTTPS redirect did not load")
        except Exception:
            replace(EDGE, original, 0o640, mode.st_uid, mode.st_gid)
            run("systemctl", "restart", EDGE_SERVICE, timeout=16)
            raise
        return True
    finally:
        staging.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("sha256")
    parser.add_argument("--resume-maintenance", action="store_true")
    args = parser.parse_args()
    if os.geteuid() != 0 or not re.fullmatch(r"[a-f0-9]{64}", args.sha256) or digest(args.archive) != args.sha256:
        raise RuntimeError("Verified release archive required")
    if {line.split()[0] for line in run("getent", "ahostsv4", HOST).splitlines() if line} != {IP}:
        raise RuntimeError("Race subdomain no longer points to this server")
    version = args.sha256[:16]
    health = install(args.archive, version, args.resume_maintenance)
    changed = add_site(version)
    print(json.dumps({"ok": True, "origin": "https://" + HOST, "race": health,
                      "addedVhost": changed, "otherSites": origin_snapshot()}))


if __name__ == "__main__":
    main()
