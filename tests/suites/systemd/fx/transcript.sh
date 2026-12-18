out=/run/transcript.out
exec > $out 2>&1
ctl='systemctl --no-pager'
jnl='journalctl --no-pager -o cat'

# poll a unit property for a value, at most 30 seconds
wait_for() {
	n=0
	while [ "$($ctl show "$1" -p "$2" --value)" != "$3" ] && [ $n -lt 30 ]; do
		n=$((n + 1))
		/bin/sleep 1
	done
}
# the state systemd itself holds for a unit, then what the journal has for it
state() {
	echo "# state $1"
	$ctl show "$1" -p ActiveState -p SubState -p Result -p NRestarts -p NAccepted
}
journal() {
	/bin/sleep 2
	echo "# journal -u $1"
	$jnl -u "$1"
	echo "# journal own $1"
	$jnl _SYSTEMD_UNIT="$1"
}
step() { echo "## $1"; }

step facts
echo "pid1=$(/bin/cat /proc/1/comm)"
echo "systemctl: $(systemctl --version | head -n 1)"
echo "journalctl: $(journalctl --version | head -n 1)"

step start
$ctl start fx-simple.service
echo "rc=$?"
wait_for fx-simple.service ActiveState active
state fx-simple.service
journal fx-simple.service

step status
$ctl -n 0 status fx-simple.service
echo "rc=$?"

step stop
$ctl stop fx-simple.service
echo "rc=$?"
state fx-simple.service
journal fx-simple.service

step oneshot
$ctl start fx-once.service
echo "rc=$?"
state fx-once.service
journal fx-once.service

step enable
$ctl enable fx-enable.service
echo "rc=$?"
$ctl is-enabled fx-enable.service
echo "rc=$?"
$ctl disable fx-enable.service
echo "rc=$?"
$ctl is-enabled fx-enable.service
echo "rc=$?"

step restart
$ctl start fx-retry.service
echo "rc=$?"
wait_for fx-retry.service NRestarts 1
wait_for fx-retry.service ActiveState active
state fx-retry.service
journal fx-retry.service

step kill
$ctl kill -s KILL fx-retry.service
echo "rc=$?"
wait_for fx-retry.service NRestarts 2
wait_for fx-retry.service ActiveState active
state fx-retry.service
journal fx-retry.service

step socket
$ctl start fx-sock.socket
echo "rc=$?"
state fx-sock.socket
state fx-sock.service
/bin/busybox nc 127.0.0.1 7777 < /dev/null > /dev/null 2>&1 &
client=$!
wait_for fx-sock.service ActiveState active
kill $client
echo client-done
state fx-sock.socket
state fx-sock.service
journal fx-sock.service

step missing
$ctl start fx-missing.service
echo "rc=$?"
state fx-missing.service
$ctl show fx-missing.service -p ExecMainStatus
journal fx-missing.service

exec > /dev/null 2>&1
/bin/cat $out > /dev/console
echo TRANSCRIPT-END > /dev/console
/bin/touch /run/transcript.done
