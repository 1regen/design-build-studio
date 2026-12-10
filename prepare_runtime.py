"""Stage the reviewed GitHub release for the hosted Node application."""
import argparse
import hashlib
import re
import json
from pathlib import Path, PurePosixPath
import shutil
import tempfile
from urllib.parse import urlparse
from urllib.request import urlopen
from zipfile import ZipFile


def validate_release(release):
    edition = release.get("edition", "")
    url = urlparse(release.get("download", ""))
    path = f"/1regen/design-build-studio/releases/download/{edition}/Design-and-Build-Studio-{edition}-Windows-x64.zip"
    if (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,78}", edition) or url.scheme != "https"
        or url.netloc != "github.com" or url.path != path or url.params or url.query or url.fragment
        or not re.fullmatch(r"[a-f0-9]{64}", release.get("sha256", ""))
        or type(release.get("bytes")) is not int or release["bytes"] <= 0):
        raise ValueError("The release record must name the exact reviewed Windows edition.")


def unpack(package, destination, release):
    validate_release(release)
    if package.stat().st_size != release["bytes"]:
        raise ValueError("The Windows package size differs from the reviewed release.")
    with package.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != release["sha256"]:
            raise ValueError("The Windows package differs from the reviewed release.")
    with ZipFile(package) as archive:
        entries = archive.namelist()
        files = json.loads(archive.read("runtime/manifest.json"))["files"]
        if len(entries) != len(set(entries)) or set(entries) != set(files) | {"runtime/manifest.json"}:
            raise ValueError("Unexpected release inventory.")
        for name, expected in files.items():
            path = PurePosixPath(name)
            if path.is_absolute() or ".." in path.parts or "\\" in name or ":" in name:
                raise ValueError("Invalid release path.")
            output = path.parts[0] != "runtime" and name not in {"Start Design Studio.cmd", "READ FIRST.txt"}
            target = destination.joinpath(*path.parts)
            if output:
                target.parent.mkdir(parents=True, exist_ok=True)
            digest = hashlib.sha256()
            with archive.open(name) as member:
                if output:
                    with target.open("xb") as written:
                        while block := member.read(1024 * 1024):
                            digest.update(block)
                            written.write(block)
                else:
                    while block := member.read(1024 * 1024):
                        digest.update(block)
            if digest.hexdigest() != expected:
                raise ValueError(f"Release file differs: {name}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("destination", type=Path)
    parser.add_argument("--package", type=Path)
    args = parser.parse_args()
    release = json.loads(Path(__file__).with_name("release.json").read_bytes())
    validate_release(release)
    if args.destination.exists():
        parser.error("Choose a new runtime directory.")
    args.destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.destination.parent) as scratch:
        stage = Path(scratch) / "runtime"
        package = args.package
        if package is None:
            package = Path(scratch) / "windows.zip"
            with urlopen(release["download"], timeout=120) as response, package.open("wb") as stream:
                shutil.copyfileobj(response, stream)
        unpack(package, stage, release)
        stage.rename(args.destination)
