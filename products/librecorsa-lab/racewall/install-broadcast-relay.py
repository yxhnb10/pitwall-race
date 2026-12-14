"""Install only the read-only race broadcast relay on the mainland collector."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time


BASE = Path("/opt/pitwall-race-relay")
UNIT = Path("/etc/systemd/system/pitwall-race-relay.service")
SERVICE = UNIT.name
EDGE = Path("/etc/caddy/Caddyfile")
HOST = "collector.pitwallf1.tech"
AUTHORITY = "https://race.pitwallf1.tech"
AUTHORITY_IP = "10.0.4.2"
PUBLIC_PATH = "/api/pitwall-race-relay"
PORT = 4092
BEGIN = "# PITWALL RACE READ-ONLY RELAY BEGIN"
END = "# PITWALL RACE READ-ONLY RELAY END"
ANCHOR = "https://collector.pitwallf1.tech {\n bind 10.0.0.16\n"
ARTIFACTS = ("node", "racewall/broadcast-relay.mjs", "race-runtime.cjs",
             "race-runtime.LICENSE", "web/control/race-timing.mjs")


def run(*args):
    result = subprocess.run([str(arg) for arg in args], capture_output=True, text=True, timeout=20)
    if result.returncode:
        error = subprocess.CalledProcessError(result.returncode, result.args, result.stdout, result.stderr)
        error.add_note(result.stderr.strip()[-1000:])
        raise error
    return result.stdout


def replace(path, content, mode, uid=0, gid=0):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix="race-relay-", delete=False) as file:
        scratch = Path(file.name)
        os.fchmod(file.fileno(), mode)
        os.fchown(file.fileno(), uid, gid)
        file.write(content)
    try:
        os.replace(scratch, path)
    finally:
        scratch.unlink(missing_ok=True)


def configure_edge(before, paths):
    if before.count(ANCHOR) != 1:
        raise RuntimeError("Collector TLS route changed")
    if (BEGIN in before) != (END in before):
        raise RuntimeError("Partial relay route")
    if BEGIN in before:
        first, grouped = before.split(f" {BEGIN}\n")
        _, last = grouped.split(f" {END}\n")
        if not first.endswith(ANCHOR):
            raise RuntimeError("Relay route moved")
        before = first + last
    if any(path in before for path in (PUBLIC_PATH, PUBLIC_PATH + "-qa-direct", PUBLIC_PATH + "-qa-outage")):
        raise RuntimeError("Conflicting relay route")
    if not paths:
        return before
    block = [f" {BEGIN}"]
    for route, dest, internal in paths:
        block += [f" handle {route} {{", f"  rewrite * {internal}"]
        if route == PUBLIC_PATH:
            block += [f"  reverse_proxy {dest} {{", "   header_up Host race.pitwallf1.tech", "  }"]
        else:
            block.append(f"  reverse_proxy {dest}")
        block.append(" }")
    block.append(f" {END}")
    return before.replace(ANCHOR, ANCHOR + "\n".join(block) + "\n", 1)


def unit(runtime, staging):
    upstream = "http://127.0.0.1:4093" if staging else AUTHORITY
    authority = f"https://{HOST}" if staging else AUTHORITY
    scope = "RuntimeMaxSec=1800\n" if staging else f"Environment=RACE_RELAY_UPSTREAM_IP={AUTHORITY_IP}\n"
    return f"""[Unit]
Description=PITWALL race read-only broadcast relay
After=network.target

[Service]
DynamicUser=yes
WorkingDirectory={runtime}
ExecStart={runtime}/node {runtime}/racewall/broadcast-relay.mjs
Environment=RACE_RELAY_UPSTREAM={upstream}
Environment=RACE_RELAY_UPSTREAM_ORIGIN={authority}
Environment=RACE_RELAY_PUBLIC={AUTHORITY}
Environment=RACE_RELAY_HOST=127.0.0.1
Environment=RACE_RELAY_PORT={PORT}
{scope}Restart=on-failure
RestartSec=2s
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
MemoryMax=192M
TasksMax=32
TimeoutStopSec=4s

[Install]
WantedBy=multi-user.target
""".encode()


def validate_edge(after):
    with tempfile.NamedTemporaryFile(prefix="race-relay-", suffix=".Caddyfile") as file:
        file.write(after)
        file.flush()
        run("/usr/bin/caddy", "validate", "--adapter", "caddyfile", "--config", file.name)


def health():
    for _ in range(15):
        try:
            reply = json.loads(run("curl", "-fsS", "--max-time", "2", f"http://127.0.0.1:{PORT}/healthz"))
            if reply.get("ok"):
                return reply
        except (subprocess.SubprocessError, ValueError):
            pass
        time.sleep(.3)
    raise RuntimeError("Relay did not become healthy")


def install(args):
    before = EDGE.read_bytes()
    mode = EDGE.stat().st_mode & 0o777
    owner = EDGE.stat()
    existing = UNIT.read_bytes() if UNIT.is_file() else None
    staging = args.mode == "stage"
    dest = f"127.0.0.1:{PORT}"
    paths = [(PUBLIC_PATH, dest, "/api/race-broadcast")]
    if staging:
        if existing is not None and b"RuntimeMaxSec=1800" not in existing:
            raise RuntimeError("Staging must not replace the live relay")
        fixture = "127.0.0.1:4093"
        paths += [(PUBLIC_PATH + "-qa-direct", fixture, "/api/race-broadcast"),
                  (PUBLIC_PATH + "-qa-outage", fixture, "/__qa/interrupt")]
    if args.mode == "remove-stage":
        if existing is None or b"RuntimeMaxSec=1800" not in existing:
            raise RuntimeError("No staging relay to remove")
        paths = []
    after = configure_edge(before.decode(), paths).encode()
    validate_edge(after)
    if args.mode == "remove-stage":
        replace(EDGE, after, mode, owner.st_uid, owner.st_gid)
        try:
            run("systemctl", "reload", "caddy.service")
        except subprocess.SubprocessError:
            replace(EDGE, before, mode, owner.st_uid, owner.st_gid)
            raise
        run("systemctl", "stop", SERVICE)
        UNIT.unlink()
        run("systemctl", "daemon-reload")
        return
    source = args.bundle.resolve(strict=True)
    bundle_digest = hashlib.sha256()
    for member in ARTIFACTS:
        with (source / member).open("rb") as file:
            bundle_digest.update(hashlib.file_digest(file, "sha256").digest())
    runtime = BASE / bundle_digest.hexdigest()[:16]
    runtime.mkdir(parents=True, exist_ok=True)
    for member in ARTIFACTS:
        target = runtime / member
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.exists():
            shutil.copyfile(source / member, target)
            target.chmod(0o755 if member == "node" else 0o644)
        with (source / member).open("rb") as original, target.open("rb") as installed:
            if hashlib.file_digest(original, "sha256").digest() != hashlib.file_digest(installed, "sha256").digest():
                raise RuntimeError("Immutable relay runtime differs from source")
    run(runtime / "node", "--version")
    try:
        replace(UNIT, unit(runtime, staging), 0o644)
        run("systemctl", "daemon-reload")
        run("systemctl", "restart", SERVICE)
        result = health()
        if before != after:
            if EDGE.read_bytes() != before:
                raise RuntimeError("Collector configuration changed during setup")
            replace(EDGE, after, mode, owner.st_uid, owner.st_gid)
            run("systemctl", "reload", "caddy.service")
        if not staging:
            run("systemctl", "enable", SERVICE)
    except Exception:
        try:
            if EDGE.read_bytes() == after and after != before:
                replace(EDGE, before, mode, owner.st_uid, owner.st_gid)
                run("systemctl", "reload", "caddy.service")
        finally:
            if existing is None:
                run("systemctl", "stop", SERVICE)
                UNIT.unlink(missing_ok=True)
                run("systemctl", "daemon-reload")
            else:
                replace(UNIT, existing, 0o644)
                run("systemctl", "daemon-reload")
                run("systemctl", "restart", SERVICE)
        raise
    print(json.dumps({**result, "mode": args.mode, "version": runtime.name,
                      "endpoint": f"wss://{HOST}{PUBLIC_PATH}"}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("stage", "live", "remove-stage"))
    parser.add_argument("bundle", type=Path, nargs="?")
    args = parser.parse_args()
    if args.mode != "remove-stage" and args.bundle is None:
        parser.error("bundle is required")
    install(args)
