#!/usr/bin/env python3
"""Build VS Code extension: install deps, compile TS, package VSIX."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent


def run(cmd: list[str], *, env: dict[str, str] | None = None) -> None:
    subprocess.run(cmd, cwd=ROOT, env=env, check=True)


def fail(message: str) -> "None":
    print(f"Error: {message}", file=sys.stderr)
    raise SystemExit(1)


def ensure_tool(name: str, hint: str) -> str:
    path = shutil.which(name)
    if not path:
        fail(hint)
    return path


def resolve_node() -> str:
    from_path = shutil.which("node")
    if from_path:
        return from_path

    candidates = [
        "/Applications/Cursor.app/Contents/Resources/app/resources/helpers/node",
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
    ]
    for candidate in candidates:
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate

    fail("Node.js is not available in PATH.")


def main() -> int:
    node_path = resolve_node()
    npm_path = shutil.which("npm")
    code_path = ensure_tool("code", "VS Code CLI ('code') is not available in PATH.")

    print(f"Using node: {node_path}")
    if npm_path:
        print(f"Using npm: {npm_path}")
        if (ROOT / "package-lock.json").exists():
            run([npm_path, "ci", "--loglevel=error", "--no-fund", "--no-audit"])
        else:
            run([npm_path, "install", "--loglevel=error", "--no-fund", "--no-audit"])
    elif not (ROOT / "node_modules").is_dir():
        fail("npm is not available and node_modules is missing.")
    else:
        print("npm not found; using existing node_modules.")

    out_dir = ROOT / "out"
    if out_dir.exists():
        shutil.rmtree(out_dir)

    tsc_bin = ROOT / "node_modules" / ".bin" / "tsc"
    vsce_bin = ROOT / "node_modules" / ".bin" / "vsce"
    if not tsc_bin.exists():
        fail("node_modules/.bin/tsc not found. Run npm install first.")
    if not vsce_bin.exists():
        fail("node_modules/.bin/vsce not found. Run npm install first.")

    env_with_node = os.environ.copy()
    node_dir = str(Path(node_path).parent)
    env_with_node["PATH"] = f"{node_dir}:{env_with_node.get('PATH', '')}"

    run([str(tsc_bin), "-p", "./"], env=env_with_node)

    if npm_path:
        run(
            [
                str(vsce_bin),
                "package",
                "--allow-missing-repository",
                "--allow-package-all-secrets",
                "--allow-package-env-file",
            ],
            env=env_with_node,
        )
    else:
        with tempfile.TemporaryDirectory(prefix="openide-npm-shim-") as tmp_dir:
            shim = Path(tmp_dir) / "npm"
            shim.write_text(
                "#!/usr/bin/env bash\n"
                "set -euo pipefail\n"
                f"ROOT_DIR={str(ROOT)!r}\n"
                "if [[ \"${1:-}\" == \"run\" && \"${2:-}\" == \"vscode:prepublish\" ]]; then\n"
                "  \"$ROOT_DIR/node_modules/.bin/tsc\" -p ./\n"
                "  exit 0\n"
                "fi\n"
                "echo \"npm shim: unsupported command: $*\" >&2\n"
                "exit 1\n",
                encoding="utf-8",
            )
            shim.chmod(0o755)
            env = env_with_node.copy()
            env["PATH"] = f"{tmp_dir}:{env.get('PATH', '')}"
            run(
                [
                    str(vsce_bin),
                    "package",
                    "--no-dependencies",
                    "--allow-missing-repository",
                    "--allow-package-all-secrets",
                    "--allow-package-env-file",
                ],
                env=env,
            )

    artifacts = sorted(
        ROOT.glob("openide-ollama-*.vsix"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    if not artifacts:
        fail("No VSIX artifact found after packaging.")

    run([code_path, "--install-extension", str(artifacts[0])], env=env_with_node)
    print(f"Done. Installed extension from: {artifacts[0].name}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except subprocess.CalledProcessError as exc:
        print(f"Command failed with exit code {exc.returncode}", file=sys.stderr)
        raise SystemExit(exc.returncode)
