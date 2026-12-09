#!/bin/sh
# The hook listener on 8082 tells Lambda when the daemon on 8081 can serve.
node /opt/byos/hooks.mjs &
exec /usr/local/bin/sandbox-daemon --listen-addr :8081
