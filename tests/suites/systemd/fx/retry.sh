# the first start leaves a marker and fails, the next one stays up
if [ -e /run/fx-retry.seen ]; then
	echo retry-ok
	exec /bin/sleep 3600
fi
/bin/touch /run/fx-retry.seen
echo retry-fail
exit 1
