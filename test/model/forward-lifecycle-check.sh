#!/usr/bin/env bash
# Check every ForwardLifecycle config and compare with forward-lifecycle-expected.txt (pass = exit 0, fail = exit 12).
# Usage: test/model/forward-lifecycle-check.sh [name ...]
set -u
cd "$(dirname "$0")"
status=0
while read -r name want; do
  if [ "$#" -gt 0 ] && ! printf '%s\n' "$@" | grep -qx "$name"; then continue; fi
  out=$(npx -y everystate@0.4.2 -json -config "ForwardLifecycle-$name.cfg" ForwardLifecycle.tla 2>&1); code=$?
  got=other; [ "$code" = 0 ] && got=pass; [ "$code" = 12 ] && got=fail
  states=$(printf '%s\n' "$out" | tail -1 | sed -n 's/.*"distinct":\([0-9]*\).*/\1/p')
  mark=ok; [ "$got" = "$want" ] || { mark=UNEXPECTED; status=1; }
  printf '%-44s expected %-4s got %-5s (exit %s, %s distinct states) %s\n' "$name" "$want" "$got" "$code" "${states:-?}" "$mark"
done < forward-lifecycle-expected.txt
exit $status
