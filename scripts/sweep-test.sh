#!/usr/bin/env bash
# Runs the sweep of old session folders (SWEEP, read from register.tsx) on a tree of its own,
# with files dated by touch. Exits 1 on a failure.
cd "$(dirname "$0")/.." || exit 1
# The line after its name, without the quotes around it and the backslashes before the ones inside.
text=$(sed -n "/^export const SWEEP =\$/{n;s/^ *'\(.*\)'\$/\1/;s/\\\\'/'/g;p;}" subagent-panes/hooks/register.tsx)
[ -n "$text" ] || { echo "sweep: FAILED (no SWEEP in register.tsx)"; exit 1; }
tmp=$(mktemp -d "${TMPDIR:-.}/sweep-test.XXXXXX") || exit 1
trap 'rm -rf "$tmp"' EXIT
tmp=$(cd "$tmp" && pwd) || exit 1
# A touch -t date so many minutes back, as BSD date or GNU date says it.
ago() { date -v-"$1"M +%Y%m%d%H%M 2>/dev/null || date -d "$1 minutes ago" +%Y%m%d%H%M; }
day=1440
cache="$tmp/the cache"
mkdir -p "$cache/recent" "$cache/old" "$cache/mixed" "$cache/emptied-long-ago" "$cache/just-made" "$cache/deep/er" "$tmp/outside"
for file in recent/why.txt old/why.txt mixed/why.txt mixed/a.log deep/er/why.txt; do : > "$cache/$file"; done
: > "$cache/a file"
: > "$tmp/outside/why.txt"
ln -s "$tmp/outside" "$cache/link"
touch -t "$(ago $((13 * day)))" "$cache/recent/why.txt"
touch -t "$(ago $((16 * day)))" "$cache/old/why.txt" "$cache/mixed/why.txt" "$cache/deep/er/why.txt" "$cache/a file" "$tmp/outside/why.txt"
# A name with a newline, whose second line names an empty folder where the sweep is run from.
split=$(printf 'why\nbait')
mkdir -p "$cache/newline" "$tmp/cwd/bait" "$tmp/cwd/session"
: > "$cache/newline/$split"
: > "$tmp/cwd/session/why.txt"
touch -t "$(ago $((16 * day)))" "$cache/newline/$split" "$tmp/cwd/session/why.txt"
touch -t "$(ago 120)" "$cache/emptied-long-ago"

cd "$tmp/cwd" || exit 1
sh -c "$text" sh "$cache" || { echo "sweep: FAILED (exit $?)"; exit 1; }

bad=""
for kept in recent/why.txt mixed/a.log deep/er/why.txt just-made "a file" link; do
  [ -e "$cache/$kept" ] || bad="$bad; $kept is gone"
done
[ -e "$tmp/outside/why.txt" ] || bad="$bad; a file was removed through a link"
[ -d "$tmp/cwd/bait" ] || bad="$bad; a folder outside the cache was removed"
for gone in old mixed/why.txt emptied-long-ago newline; do
  [ ! -e "$cache/$gone" ] || bad="$bad; $gone is still there"
done
sh -c "$text" sh "$tmp/no such folder" || bad="$bad; a missing cache folder is an error"
sh -c "$text" sh "" || bad="$bad; an empty argument is an error"
[ -e "$tmp/cwd/session/why.txt" ] && [ -d "$tmp/cwd/bait" ] || bad="$bad; an empty argument swept where it was run"
[ -z "$bad" ] || { echo "sweep: FAILED (${bad#; })"; exit 1; }
echo "sweep: ok"
