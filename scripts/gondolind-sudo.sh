#!/bin/sh
# (named gondolind-* so the SDK runs it as the daemon itself)
# Runs the gondolind binary named by GONDOLIN_DAEMON_BIN as root, for test
# runs whose SDK runs as an ordinary user (GONDOLIN_NATIVE_BIN=<this script>):
# the firecracker backend creates network namespaces and taps and starts VMMs
# under Firecracker's jailer, which needs root. Requires passwordless sudo.
set -eu
: "${GONDOLIN_DAEMON_BIN:?set GONDOLIN_DAEMON_BIN to the gondolind binary}"
# no setsid: the SDK starts its daemon in a session of its own already (so
# sudo relays the SDK's signals, which come from another process group), and
# setsid in a process group leader forks and exits at once, which the SDK
# took for the daemon exiting
exec sudo -n env \
  PATH="$PATH" \
  HOME=/root \
  XDG_CACHE_HOME=/root/.cache \
  ${GONDOLIN_JAILER:+GONDOLIN_JAILER="$GONDOLIN_JAILER"} \
  ${GONDOLIN_DEBUG:+GONDOLIN_DEBUG="$GONDOLIN_DEBUG"} \
  ${RUST_LOG:+RUST_LOG="$RUST_LOG"} \
  "$GONDOLIN_DAEMON_BIN" "$@"
