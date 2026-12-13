"""Build the Windows evaluation archive from the release binary and explicit assets."""
import hashlib
import json
import os
import subprocess
from pathlib import Path
import tomllib
import zipfile

root = Path(__file__).resolve().parent.parent
version = tomllib.loads((root / "Cargo.toml").read_text("utf-8"))["package"]["version"]
dest = root / "dist" / f"Caeiro-{version}-windows-x64.zip"
dest.parent.mkdir(exist_ok=True)
entries: dict[str, Path] = {}


def include(path: Path, name: str | None = None):
    if not path.is_file() or path.is_symlink():
        raise ValueError(f"Missing or linked input: {path}")
    name = name or path.relative_to(root).as_posix()
    if name.startswith("/") or ".." in Path(name).parts or name in entries:
        raise ValueError(f"Unsafe or duplicate output: {name}")
    entries[name] = path


for item in [
    "README.md", "PLAN.md", ".env.example", ".gitignore", ".gitattributes", "start-demo.cmd",
    "Cargo.toml", "Cargo.lock", "scripts/package.py", "scripts/smoke.mjs",
    "gateway/clade/bindings.example.json", "tab/package/sample/Caeiro.zip", "tab/.gitignore",
    *[f"{base}/{leaf}" for base in ("gateway", "tab")
      for leaf in ("package.json", "package-lock.json", "tsconfig.json")],
    *[f"tab/dist/{leaf}" for leaf in ("app.js", "app.css", "privacy.html", "terms.html", "index.html")],
]:
    include(root / item)
for pattern in [
    "docs/*.md", "gateway/*.ts", "gateway/graph/*.ts", "gateway/clade/*.ts",
    "src/**/*.rs", "src/engine/schema.sql", "replay/*.sql", "dashboard/*.js",
    "dashboard/*.html", "dashboard/*.css", "tab/src/*.ts", "tab/src/*.tsx",
    "tab/src/*.css", "tab/scripts/*.mjs", "tab/public/*.html", "tab/tests/*.mjs",
]:
    for path in root.glob(pattern):
        include(path)
# A plain release build can retain absolute source paths in panic locations.
# Rebuild with process-local mappings, then verify the artifact before sharing.
cargo = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo")).resolve()
env = os.environ.copy()
flags = env.get("CARGO_ENCODED_RUSTFLAGS", "\x1f".join(env.get("RUSTFLAGS", "").split()))
paths = [(Path.home(), "/user"), (root, "/caeiro"), (cargo, "/cargo")]
for directory, public in paths:
    for prefix in dict.fromkeys([str(directory), directory.as_posix()]):
        flags += "\x1f--remap-path-prefix=" + prefix + "=" + public
env["CARGO_ENCODED_RUSTFLAGS"] = flags.lstrip("\x1f")
subprocess.run(["cargo", "build", "--locked", "--release"], cwd=root, env=env, check=True)
binary = root / "target" / "release" / "caeiro.exe"
include(binary, "bin/caeiro.exe")
image = binary.read_bytes()
header = int.from_bytes(image[60:64], "little")
if image[:2] != b"MZ" or image[header:header+6] != b"PE\0\0\x64\x86":
    raise ValueError("Expected a Windows x64 executable")
normalized = image.replace(b"\0", b"").replace(b"\\", b"/").lower()
if any(path.as_posix().encode().lower() in normalized for path, _ in paths):
    raise ValueError("Local build directory detected in the executable")


def licenses(folder, package):
    notices = [item for item in folder.iterdir() if item.is_file() and
               item.name.upper().startswith(("LICENSE", "COPYING", "NOTICE"))]
    if not notices:
        raise ValueError(f"Missing license for {package}")
    for notice in notices:
        include(notice, f"licenses/{package}/{notice.name}")


registry = cargo / "registry" / "src"
if not registry.exists():
    registry = root / "target" / "cargo-home" / "registry" / "src"
# The lock includes unused features and dependencies of other platforms.
# Ship notices for the locked build graph of this target.
tree = subprocess.check_output(
    ["cargo", "tree", "--offline", "--locked", "--prefix", "none", "-e", "normal,build"],
    cwd=root, text=True, encoding="utf-8",
)
used = {tuple(line.split()[:2]) for line in tree.splitlines()}
for dep in tomllib.loads((root / "Cargo.lock").read_text("utf-8"))["package"]:
    if "source" not in dep or (dep["name"], "v" + dep["version"]) not in used:
        continue
    name = dep["name"] + "-" + dep["version"]
    folder = next(registry.glob("*/" + name), None)
    if not folder:
        raise FileNotFoundError("Missing crate notice: " + name)
    licenses(folder, "rust/" + name)
modules = json.loads((root / "tab/package-lock.json").read_text("utf-8"))["packages"]
for path, dep in modules.items():
    if path and not dep.get("dev"):
        licenses(root / "tab" / path, "web/" + path.removeprefix("node_modules/") + "-" + dep["version"])

with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
    for name, path in sorted(entries.items()):
        info = zipfile.ZipInfo("Caeiro/" + name, (2026, 12, 13, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o100644 << 16
        archive.writestr(info, path.read_bytes())
with zipfile.ZipFile(dest) as archive:
    assert archive.testzip() is None
digest = hashlib.sha256(dest.read_bytes()).hexdigest()
dest.with_suffix(".zip.sha256").write_text(f"{digest}  {dest.name}\n", encoding="ascii")
print(dest.name, len(entries), "files", dest.stat().st_size, "bytes", digest)
