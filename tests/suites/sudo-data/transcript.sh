#!/bin/sh
# the permission transcript for one user: sh transcript.sh <user>
# WHO is the id reporter, KINDARGS (machine only) makes it name the memory a process has,
# SUID the setuid-root copy of it, PWFILE bob's throwaway password
who=${WHO:-/usr/local/bin/sudo-who}
suid=${SUID:-/usr/local/bin/sudo-who-suid}
pw=$(cat "${PWFILE:-/sudo-data/bob-password}")
u=$1
cd /tmp
run() { # $1 label, rest: the command
	label=$1
	shift
	echo "== $u: $label"
	"$@" 2>&1 < /dev/null
	echo "rc=$?"
}
runpw() { # $1 label, $2 password, rest: the command
	label=$1 p=$2
	shift 2
	echo "== $u: $label"
	echo "$p" | "$@" 2>&1
	echo "rc=$?"
}
run "read a root-only file" cat /etc/rootonly
run "read the shadow file" cat /etc/shadow
run "sudo -u nobody id, no password allowed" sudo -n -u nobody id
run "sudo -u nobody id, the command's own report" sudo -n -u nobody $who $KINDARGS
run "sudo to root" sudo -n id
runpw "sudo -S with the right password" "$pw" sudo -S -u nobody id
runpw "sudo -S with a wrong password" "not-the-password" sudo -S -u nobody id
run "sudo -l" sudo -n -l
run "the setuid helper's report" $suid $KINDARGS
