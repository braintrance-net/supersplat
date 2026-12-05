#!/usr/bin/env bash
set -euo pipefail
sync_dir=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/codex/node_modules/.bin" "$tmp/work" "$tmp/out"
printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/bin/npm"
cp "$tmp/bin/npm" "$tmp/bin/sudo"
cat > "$tmp/codex/node_modules/.bin/codex" <<'STUB'
#!/usr/bin/env bash
if [ -f "$CODEX_HOME/auth.json" ]; then
  cp "$CODEX_HOME/auth.json" "$RUNNER_TEMP/agent-input.json"
fi
if [ -n "${TEST_REFRESH:-}" ]; then
  printf '%s' "$TEST_REFRESH" > "$CODEX_HOME/auth.json"
fi
printf '%s\n' "$TEST_LOG"
exit "$TEST_STATUS"
STUB
chmod +x "$tmp/bin/"* "$tmp/codex/node_modules/.bin/codex"
export PATH="$tmp/bin:$PATH" RUNNER_TEMP="$tmp"
export CODEX_AUTH_JSON='{"tokens":{"access_token":"test-access-token-at-least-32-characters"}}'
printf 'test prompt\n' > "$tmp/prompt"
for scenario in success stale failure; do
  case "$scenario" in
    success) export TEST_STATUS=0 TEST_LOG='ok' ;;
    stale) export TEST_STATUS=1 TEST_LOG='Your refresh token has already been used to generate a new access token.' ;;
    failure) export TEST_STATUS=17 TEST_LOG='network error' ;;
  esac
  status=0
  bash "$sync_dir/codex.sh" "$tmp/work" "$tmp/prompt" "$tmp/out/result" read-only > "$tmp/diagnostic" || status=$?
  test "$status" = "$TEST_STATUS"
  if [ "$scenario" = stale ]; then
    grep -q 'CODEX_AUTH_JSON must be renewed' "$tmp/diagnostic"
  elif [ "$scenario" = failure ]; then
    grep -q 'Codex failed (exit 17)' "$tmp/diagnostic"
  fi
  bash "$sync_dir/leak-check.sh" "$tmp/work" "$tmp/out" > "$tmp/checked-log"
  grep -q "$TEST_LOG" "$tmp/checked-log"
  test ! -e "$tmp/codex-home"
  test ! -e "$tmp/codex.log"
done
# A failed model request may still have rotated credentials. Preserve them and
# verify that the next job starts with them instead of the repository seed.
export TEST_STATUS=17 TEST_LOG='network error'
export TEST_REFRESH='{"tokens":{"access_token":"rotated-access-token-at-least-32-characters"}}'
bash "$sync_dir/codex.sh" "$tmp/work" "$tmp/prompt" "$tmp/out/result" read-only > "$tmp/diagnostic" && exit 1
bash "$sync_dir/leak-check.sh" "$tmp/work" "$tmp/out" > "$tmp/checked-log"
test -f "$tmp/codex-state/auth.enc"
unset TEST_REFRESH
export TEST_STATUS=0
bash "$sync_dir/codex.sh" "$tmp/work" "$tmp/prompt" "$tmp/out/result" read-only > "$tmp/diagnostic"
grep -q 'rotated-access-token' "$tmp/agent-input.json"
bash "$sync_dir/leak-check.sh" "$tmp/work" "$tmp/out" > "$tmp/checked-log"
# Leaked input credentials must block publication and remove the plaintext.
bash "$sync_dir/codex.sh" "$tmp/work" "$tmp/prompt" "$tmp/out/result" read-only > "$tmp/diagnostic"
cp "$tmp/agent-input.json" "$tmp/out/leak.json"
if bash "$sync_dir/leak-check.sh" "$tmp/work" "$tmp/out" > "$tmp/checked-log"; then
  echo 'leaked login was not rejected' >&2
  exit 1
fi
test ! -e "$tmp/codex-home"
printf 'Codex diagnostics, rotation, leak rejection and cleanup tests passed\n' 
