#!/usr/bin/env bash
# Run all Agent Huddle Linux test suites (Node + Python GTK4 + CLI/shell smoke checks).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$HERE"

echo "=== [1/4] Bash syntax checks ==="
bash -n install-linux.sh uninstall-linux.sh test/run-all.sh vscode-ext/build-vsix.sh
echo "OK: shell scripts syntax-clean"

echo ""
echo "=== [2/4] Node test suites (test/*.test.mjs) ==="
node --test test/*.test.mjs

echo ""
echo "=== [3/4] Python GTK4 UI test suite (test/test_gtk_app.py) ==="
python3 -m unittest test/test_gtk_app.py -v

echo ""
echo "=== [4/4] CLI smoke check (./bin/huddle --help) ==="
./bin/huddle --help >/dev/null
echo "OK: ./bin/huddle --help exited 0"

echo ""
echo "ALL AGENT HUDDLE TESTS PASSED."
