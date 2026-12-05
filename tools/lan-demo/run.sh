#!/usr/bin/env bash
# Serves the employee QR page over HTTPS on the LAN: https://tmc-demo.local:8443
# Needs nginx (sudo apt install nginx), avahi (Ubuntu default) and `npm run dev` in another terminal.
#
# The phone reaches the laptop by name, not by IP: avahi-publish announces tmc-demo.local over mDNS,
# pointing at whatever IP the laptop has on the current network. The certificate is issued for that
# name, so it stays valid when the network (and the IP) changes. The IP is only a fallback.
#   ./run.sh                 # name tmc-demo.local
#   DEMO_HOST=gate ./run.sh  # name gate.local
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p run

NAME="${DEMO_HOST:-tmc-demo}.local"
PORT=8443
# The interface that carries the default route (Wi-Fi / Ethernet), not docker bridges.
IP="$(ip -4 route get 1.1.1.1 | grep -oP 'src \K[\d.]+')"

# Self-signed certificate for the name (+ the current IP as a fallback). The phone warns once; accept it.
# Re-issued only when the name changes, so the phone does not have to accept a new one on every network.
if [[ ! -f run/cert.pem || "$(cat run/cert.name 2>/dev/null)" != "$NAME" ]]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 90 \
    -keyout run/key.pem -out run/cert.pem \
    -subj "/CN=$NAME" -addext "subjectAltName=DNS:$NAME,DNS:localhost,IP:$IP" 2>/dev/null
  echo "$NAME" > run/cert.name
fi

nginx -t -q -p "$PWD" -c nginx.conf

# Announce NAME -> IP on the LAN for as long as nginx runs.
avahi-publish -a -R "$NAME" "$IP" >/dev/null 2>&1 &
MDNS_PID=$!
trap 'kill $MDNS_PID 2>/dev/null' EXIT

echo "Phone:    https://$NAME:$PORT"
echo "Fallback: https://$IP:$PORT  (certificate warning names a different host; accept it)"
echo "Ctrl+C to stop"
nginx -p "$PWD" -c nginx.conf -g 'daemon off;'
