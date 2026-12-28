#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

# AppKit can exit successfully before Swift Testing reports the run's failures.
swift test "$@" 2>&1 | awk '
  { print; gsub(/\033\[[0-9;]*m/, "") }
  /^(◇ )?Test run started\./ { passed = 0 }
  /^(✔ )?Test run with [1-9][0-9]* tests?( in [0-9]+ suites?)? passed after / { passed = 1 }
  END {
    if (!passed) {
      print "Missing a passing Swift Testing summary." > "/dev/stderr"
      exit 1
    }
  }
'
