#!/usr/bin/env bash
# Print a port that is free right now for both TCP and UDP on 0.0.0.0.
#
# It is picked at random from 20000-32767, below the kernel's ephemeral range
# (32768-60999 by default). A port the kernel hands out to an outgoing socket
# (Chromium's QUIC and TCP connections, a test's client) never lands there, so
# the only way to lose the port between this check and the real bind is
# another explicit pick of the same number, about 1 in 12768. Callers that
# start a server should still retry with a fresh port when the bind fails.
#
# Never prints 4096 (this machine's opencode server), 5173/5174 (Vite dev) or
# 8443 (make run / make dev), all of which are below the range anyway.
exec python3 - "$@" <<'EOF'
import random, socket
LO, HI = 20000, 32767
for _ in range(1000):
    port = random.randint(LO, HI)
    t = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        t.bind(("0.0.0.0", port))
        u.bind(("0.0.0.0", port))
    except OSError:
        continue
    finally:
        t.close(); u.close()
    print(port)
    break
else:
    raise SystemExit("no free port in %d-%d" % (LO, HI))
EOF
