#!/bin/sh
# runs inside the native arm's container as root (no --privileged): builds sudo from the same tarball
# with the same configure options as the gmux arm (without the cross-build's --host and --build), runs
# its make check and the check recipes, and prints the permission transcript. Everything goes to stdout.
# mounts: /in (the tarball as sudo.tgz, sudo-who.c), /sudo-data (tests/suites/sudo-data)
# usage: sudo-native.sh all|transcript|check
set -u
mode=${1:-all}
mkdir -p /sc && cd /sc && tar -xzf /in/sudo.tgz || exit 1
cd /sc/sudo-1.9.17p2 || exit 1
./configure --disable-shared --enable-static --without-pam --enable-static-sudoers --disable-nls \
	--disable-shared-libutil --disable-log-server --disable-log-client --disable-hardening \
	--disable-ssp --without-sendmail > /tmp/configure.log 2>&1
echo "configure rc $?"
make -j4 > /tmp/make.log 2>&1
echo "make rc $?"
tail -n 3 /tmp/make.log | sed 's/^/make: /'

if [ "$mode" = all ] || [ "$mode" = check ]; then
	echo "== make check"
	make -k check > /tmp/make-check.log 2>&1
	echo "make check rc $?"
	grep -E "tests run|errors|FAIL" /tmp/make-check.log | sed 's/^/make check: /' | head -n 60
	echo "== check.sh"
	sh /sudo-data/check.sh /sc/sudo-1.9.17p2
fi

if [ "$mode" = all ] || [ "$mode" = transcript ]; then
	cp /sudo-data/passwd /sudo-data/group /sudo-data/shadow /sudo-data/sudoers /etc/
	chmod 600 /etc/shadow
	chmod 440 /etc/sudoers
	echo "root secret" > /etc/rootonly
	chmod 600 /etc/rootonly
	cp src/sudo /usr/bin/sudo
	chmod 4755 /usr/bin/sudo
	gcc -O2 -o /usr/local/bin/sudo-who /in/sudo-who.c
	cp /usr/local/bin/sudo-who /usr/local/bin/sudo-who-suid
	chmod 4755 /usr/local/bin/sudo-who-suid
	mkdir -p /run/sudo /var/db/sudo
	chmod 711 /run/sudo
	chmod 1777 /tmp
	echo "== setup done"
	echo "== root: sudo -V"
	sudo -V 2>&1
	for u in alice bob carol; do
		echo
		su -s /bin/sh "$u" -c "sh /sudo-data/transcript.sh $u" 2>&1
	done
	echo "== end"
fi
