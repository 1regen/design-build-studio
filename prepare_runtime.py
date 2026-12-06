"""Stage the reviewed GitHub release for the hosted Node application."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile


def unpack(package, destination, release):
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
            data = archive.read(name)
            if hashlib.sha256(data).hexdigest() != expected:
                raise ValueError(f"Release file differs: {name}")
            if path.parts[0] == "runtime" or name in {"Start Design Studio.cmd", "READ FIRST.txt"}:
                continue
            target = destination.joinpath(*path.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("destination", type=Path)
    parser.add_argument("--package", type=Path)
    args = parser.parse_args()
    release = json.loads(Path(__file__).with_name("release.json").read_bytes())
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
