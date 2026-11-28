#!/bin/sh
# runs BusyBox's own testsuite (testsuite/runtest) one applet at a time against /bb/busybox with the
# build's /bb/.config, and prints "STATUS applet name" per test, STATUS being PASS, FAIL, SKIPPED or
# UNTESTED as runtest prints it, and "DONE applet" after each applet. The same script runs on the
# native host and inside a machine.
# BB_LOG=1 runs runtest -v and keeps its other lines, prefixed "| " (a failing test's diff).
# usage: busybox-test.sh [applet...]  (default: every applet with a test file or directory)
cd /bb/testsuite || exit 1
if [ $# -eq 0 ]; then
	# not "${d%/}" inside $( ): hush 1.36.1 leaves the slash on there
	list=
	for f in *.tests; do list="$list ${f%.tests}"; done
	for d in */; do list="$list ${d%/}"; done
	set -- $(echo $list | tr ' ' '\n' | sort -u)
fi
for a in "$@"; do
	{
		sh ./runtest ${BB_LOG:+-v} "$a" 2>&1
		echo "runtest-rc $?"
	} > /tmp/bb-out 2>&1
	while IFS= read -r l; do
		case $l in
			PASS:\ * | FAIL:\ * | SKIPPED:\ * | UNTESTED:\ *) echo "${l%%:*} $a ${l#*: }" ;;
			*) [ -z "${BB_LOG:-}" ] || echo "| $l" ;;
		esac
	done < /tmp/bb-out
	echo "DONE $a"
done
