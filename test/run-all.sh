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
run "hosted accounts: hourly billing and USD₮0 top-ups" node test/accounts-money.mjs

export SPOOL_DEMO_KEY="SPOOLDEMOTESTKEY0000:demo-secret-for-tests"
SPOOL_TRIAL_MIB=2 node src/cli.js dev --port $PORT --data "$DATA" --quiet > "$DATA/server.log" 2>&1 &
SERVER=$!
# Hosted accounts get their own gateway, so their sign-up limit doesn't share a counter with the test-key checks.
DATA2=$(mktemp -d); PORT2=9410
SPOOL_DEVNODE_PORT=4346 SPOOL_HOSTED_FREE_GB=0.002 SPOOL_HOSTED_PER_IP=4 node src/cli.js dev --port $PORT2 --data "$DATA2" --quiet > "$DATA2/server.log" 2>&1 &
SERVER2=$!
trap 'kill $SERVER $SERVER2 2>/dev/null; wait $SERVER $SERVER2 2>/dev/null; rm -rf "$DATA" "$DATA2"' EXIT
for i in $(seq 1 60); do curl -sf "http://localhost:$PORT/_spool/health" >/dev/null && break; sleep 0.5; done
for i in $(seq 1 60); do curl -sf "http://localhost:$PORT2/_spool/health" >/dev/null && break; sleep 0.5; done
read -r AK SK _ < <(node src/cli.js keys --data "$DATA" | grep -v '(demo)' | head -1)
read -r AK2 SK2 _ < <(node src/cli.js keys --data "$DATA2" | grep -v '(demo)' | head -1)

run "S3 compatibility with boto3" python3 test/compat_boto3.py "http://localhost:$PORT" "$AK" "$SK"
run "signatures through proxies (rclone, aws s3 rm)" node test/sigv4-proxy.mjs
run "spool backup: encrypted, incremental, restore" node test/backup.mjs "http://localhost:$PORT" "$AK" "$SK" "$DATA"
run "free test keys, quotas and demo-key privacy" python3 test/trials.py "http://localhost:$PORT" "$AK" "$SK"
run "hosted accounts: own buckets, limits, keys, privacy, reports" python3 test/accounts.py "http://localhost:$PORT2" "$AK2" "$SK2"

echo
if [ $fail -eq 0 ]; then echo "All suites passed."; else echo "Some suites failed."; tail -n 20 "$DATA/server.log" "$DATA2/server.log"; fi
exit $fail
