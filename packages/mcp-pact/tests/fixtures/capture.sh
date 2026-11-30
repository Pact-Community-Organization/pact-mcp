#!/usr/bin/env bash
# Record what the REAL pact binary prints for every fixture.
#
# The unit and integration suites run without a pact binary: mock-pact.sh
# replays these recordings. Recording them — instead of writing by hand what
# pact "should" print — is what keeps the parsers honest. Re-run after
# changing a fixture, or to re-record against another pact version:
#
#   PACT=/path/to/pact tests/fixtures/capture.sh
#
# The real-binary suite (tests/real-binary.test.ts) runs the same fixtures
# through a live pact and fails if a recording has drifted.
set -euo pipefail
cd "$(dirname "$0")"
PACT="${PACT:-pact}"
mkdir -p captured
rm -f captured/*.stdout captured/*.stderr captured/*.exit captured/*.shadow
"$PACT" --version > captured/PACT_VERSION

for f in *.repl; do
  set +e
  "$PACT" --trace "$f" > "captured/$f.stdout" 2> "captured/$f.stderr"
  echo "$?" > "captured/$f.exit"
  set -e
done

for f in *.pact; do
  "$PACT" --check-shadowing "$f" > "captured/$f.shadow" 2>&1 || true
done

echo "recorded $(ls captured | wc -l) files with $(cat captured/PACT_VERSION)"
