#!/usr/bin/env bash
# Validate and test the subagent-panes mod. Exits 1 on a failure.
cd "$(dirname "$0")/.." || exit 1
dir=subagent-panes
bad=""
vout=$(claude plugin validate "$dir" 2>&1); vcode=$?
tout=$(claude plugin test "$dir" 2>&1); tcode=$?
pout=$(perl scripts/pane-unit.pl </dev/null 2>&1 && bash scripts/pane-test.sh 2>&1 && bash scripts/sweep-test.sh 2>&1); pcode=$?
if command -v node >/dev/null; then
  mout=$(node scripts/tmux-test.mjs 2>&1); mcode=$?
else
  mout="tmux: skipped (needs node)"; mcode=0
  if [ "$REQUIRE_TMUX" = 1 ]; then mcode=1; fi
fi
if [ $vcode -ne 0 ] || printf '%s\n' "$vout" | grep -Eq 'error TS'; then bad="validate"; fi
if [ $tcode -ne 0 ] || printf '%s\n' "$tout" | grep -Eq '^\(fail\)|^ *[1-9][0-9]* fail'; then bad="${bad:+$bad, }test"; fi
if [ $pcode -ne 0 ]; then bad="${bad:+$bad, }pane"; fi
if [ $mcode -ne 0 ]; then bad="${bad:+$bad, }tmux"; fi
if [ -n "$bad" ]; then
  [[ "$bad" == *validate* ]] && printf '%s\n' "$vout"
  [[ "$bad" == *test* ]] && printf '%s\n' "$tout"
  [[ "$bad" == *pane* ]] && printf '%s\n' "$pout"
  [[ "$bad" == *tmux* ]] && printf '%s\n' "$mout"
  echo "subagent-panes: FAILED"
  exit 1
fi
# A skipped test must not look like a passed one.
printf '%s\n' "$mout" | grep '^tmux: skipped'
echo "subagent-panes: ok"
