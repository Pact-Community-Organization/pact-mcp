#!/usr/bin/env bash
# Stand-in for the pact binary, for suites that must run without one.
#
# It replays what the REAL binary printed for each fixture, recorded by
# capture.sh into captured/. It invents nothing: a fixture with no
# recording fails loudly.
set -e

here="$(cd "$(dirname "$0")" && pwd)/captured"
mode=run
[ "${1:-}" = "--trace" ] && shift
if [ "${1:-}" = "--check-shadowing" ]; then
  mode=shadow
  shift
fi
f="${1:-}"
name="${f#./}"

if [ "$mode" = shadow ]; then
  if [ -f "$here/$name.shadow" ]; then
    cat "$here/$name.shadow"
    exit 0
  fi
  echo "mock-pact: no recording for --check-shadowing $name" >&2
  exit 1
fi

if [ ! -f "$here/$name.exit" ]; then
  echo "mock-pact: no recording for $name (run tests/fixtures/capture.sh)" >&2
  echo "Load failed" >&2
  exit 1
fi
cat "$here/$name.stdout"
cat "$here/$name.stderr" >&2
exit "$(cat "$here/$name.exit")"
