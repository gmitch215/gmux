if [ "$LISTEN_PID" = "$$" ]; then own=yes; else own=no; fi
echo "socket-activated LISTEN_FDS=$LISTEN_FDS pid-match=$own"
exec /bin/sleep 3600
