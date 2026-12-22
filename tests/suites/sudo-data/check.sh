#!/bin/sh
# sudo's `make check` recipes, one status line per test: PASS, FAIL or SKIP <group>/<test>
# usage: sh check.sh <tree> [group...]   (groups: util, sudoers, src; default all)
# the tree holds the built check programs and regress data in sudo's own layout; the same bytes run
# natively and in gmux. A program the tree does not hold is SKIP (not built on that arm)
top=${1:?usage: check.sh <tree> [group...]}
shift
[ $# -eq 0 ] && set -- util sudoers src
umask 022
LC_ALL=C
export LC_ALL
AWK=awk
export AWK
logs=${CHECK_LOGS:-/tmp/sudo-check-logs}
mkdir -p "$logs"

# unit <group> <name> <program> [args...]: runs in the current directory
unit() {
	g=$1 n=$2 p=$3
	shift 3
	if [ ! -f "$p" ]; then
		echo "SKIP $g/$n"
		return
	fi
	"./$p" "$@" > "$logs/$g-$n.log" 2>&1
	if [ $? -eq 0 ]; then echo "PASS $g/$n"; else
		echo "FAIL $g/$n"
		head -n 3 "$logs/$g-$n.log" | sed "s|^|LOG $g/$n: |"
	fi
}

# harness <group> <name>: sudo's own harness script, one status per case it reports with -v
harness() {
	g=$1 n=$2
	sed -e "s|@abs_srcdir@|$PWD/regress|" -e "s|@abs_builddir@|$PWD/regress|" \
		-e 's|@SHELL@|/bin/sh|' -e 's|@JQ@|:|' regress/harness.in > regress/harness
	sh regress/harness -v "$n" > "$logs/$g-harness-$n.log" 2>&1
	rc=$?
	sed -n -e 's|^\(.*\): OK$|PASS '"$g"'/\1|p' -e 's|^\(.*\): FAIL$|FAIL '"$g"'/\1|p' \
		"$logs/$g-harness-$n.log"
	echo "HARNESS $g/$n rc=$rc $(tail -n 1 "$logs/$g-harness-$n.log")"
}

for g in "$@"; do
	case $g in
		util)
			cd "$top/lib/util" || exit 1
			unit util closefrom_test closefrom_test
			unit util digest_test digest_test
			unit util fnm_test fnm_test regress/fnmatch/fnm_test.in
			unit util getdelim_test getdelim_test
			unit util mktemp_test mktemp_test
			unit util strsig_test strsig_test
			for t in getgrouplist_test hexchar_test hltq_test json_test multiarch_test \
				open_parent_dir_test parse_gids_test progname_test; do
				unit util $t $t
			done
			rm -f progname_test2
			ln -s ./progname_test progname_test2
			unit util progname_test2 progname_test2
			rm -f progname_test2
			for t in regex_test strsplit_test strtobool_test strtoid_test strtomode_test \
				strtonum_test uuid_test; do
				unit util $t $t
			done
			harness util sudo_conf
			harness util sudo_parseln
			;;
		sudoers)
			cd "$top/plugins/sudoers" || exit 1
			mkdir -p regress/parser regress/iolog_plugin
			unit sudoers check_addr check_addr regress/parser/check_addr.in
			unit sudoers check_base64 check_base64
			if [ -f check_digest ]; then
				./check_digest > regress/parser/check_digest.out 2> "$logs/sudoers-check_digest.err"
				if diff regress/parser/check_digest.out regress/parser/check_digest.out.ok > /dev/null; then
					echo "PASS sudoers/check_digest"
				else echo "FAIL sudoers/check_digest"; fi
			else echo "SKIP sudoers/check_digest"; fi
			unit sudoers check_editor check_editor
			unit sudoers check_env_pattern check_env_pattern regress/env_match/data
			for t in check_exptilde check_fill check_gentime; do unit sudoers $t $t; done
			unit sudoers check_iolog_plugin check_iolog_plugin regress/iolog_plugin/iolog
			for t in check_serialize_list check_starttime check_unesc; do unit sudoers $t $t; done
			for h in sudoers testsudoers visudo cvtsudoers; do harness sudoers $h; done
			;;
		src)
			cd "$top/src" || exit 1
			unit src check_net_ifs check_net_ifs
			if [ -f .libs/sudo_noexec.so ]; then unit src check_noexec check_noexec .libs/sudo_noexec.so; else echo "SKIP src/check_noexec"; fi
			unit src check_ttyname check_ttyname
			;;
	esac
done
echo "CHECK-DONE"
