#!/usr/bin/env bash
# Runs every test suite against a fresh local gateway (three local TapeRelay-style nodes, no tokens, no network).
# Used by CI on every push. Run locally with: npm test
set -u
cd "$(dirname "$0")/.."
DATA=$(mktemp -d)
PORT=9310
fail=0
run() { echo; echo "== $1"; shift; "$@" || { echo "!! failed: $*"; fail=1; }; }

run "upload rule circuit (256 answers, wrong circuit refused)" node test/policy.mjs
run "share links open in TapeRelay's player format" node test/share-roundtrip.mjs
run "TapeRelay dedup delete reproduction" node test/footgun-dedup-delete.mjs
run "x402 collection signing and the decision log" node test/settle-decisions.mjs

SPOOL_TRIAL_MIB=2 node src/cli.js dev --port $PORT --data "$DATA" --quiet > "$DATA/server.log" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null; rm -rf "$DATA"' EXIT
for i in $(seq 1 60); do curl -sf "http://localhost:$PORT/_spool/health" >/dev/null && break; sleep 0.5; done
read -r AK SK _ < <(node src/cli.js keys --data "$DATA" | grep -v '(read-only' | head -1)

run "S3 compatibility with boto3" python3 test/compat_boto3.py "http://localhost:$PORT" "$AK" "$SK"
run "signatures through proxies (rclone, aws s3 rm)" node test/sigv4-proxy.mjs
run "spool backup: encrypted, incremental, restore" node test/backup.mjs "http://localhost:$PORT" "$AK" "$SK" "$DATA"
run "free test keys, quotas and demo-key privacy" python3 test/trials.py "http://localhost:$PORT" "$AK" "$SK"

echo
if [ $fail -eq 0 ]; then echo "All suites passed."; else echo "Some suites failed."; tail -20 "$DATA/server.log"; fi
exit $fail
