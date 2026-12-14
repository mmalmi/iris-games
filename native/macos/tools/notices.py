"""Bundle distribution notices using only the locked Cargo input tree."""
import json
from pathlib import Path
import subprocess
import sys

target = sys.argv[2] if len(sys.argv) > 2 else "aarch64-apple-darwin"
package = sys.argv[3] if len(sys.argv) > 3 else "iris-games"
metadata = json.loads(subprocess.check_output([
    "cargo", "metadata", "--locked", "--format-version", "1",
    "--filter-platform", target,
]))
nodes = {n["id"]: n for n in metadata["resolve"]["nodes"]}
pending = [p["id"] for p in metadata["packages"]
           if p["id"] in metadata["workspace_members"] and p["name"] == package]
if len(pending) != 1:
    raise SystemExit("Unknown application package")
active = set()
while pending:
    current = pending.pop()
    if current not in active:
        active.add(current)
        pending.extend(d["pkg"] for d in nodes[current]["deps"]
                       if any(k["kind"] != "dev" for k in d["dep_kinds"]))

notices = {}
with open(sys.argv[1], "w", encoding="utf-8", newline="\n") as out:
    print("Iris Games • Rust dependencies\n", file=out)
    print(Path("macos/tools/iris-kit.txt").read_text(encoding="utf-8"), file=out)
    for pkg in sorted(metadata["packages"], key=lambda p: (p["name"], p["version"])):
        if pkg["id"] not in active or not pkg["source"]:
            continue
        name = f'{pkg["name"]} {pkg["version"]}'
        print(name, pkg["license"], file=out)
        print("  " + ", ".join(pkg["authors"]), file=out)
        print(f'  https://crates.io/crates/{pkg["name"]}/{pkg["version"]}', file=out)
        root = Path(pkg["manifest_path"]).parent
        for file in sorted(root.iterdir()):
            if file.is_file() and file.name.lower().startswith(("license", "licence", "notice", "copying", "copyright")):
                body = file.read_text(encoding="utf-8", errors="replace").strip()
                notices.setdefault(body, set()).add(name)
    for body, packages in notices.items():
        print("\n" + ", ".join(sorted(packages)), body, sep="\n\n", file=out)
