#!/bin/bash
set -euo pipefail

# A versão no user-data força substituição da instância quando o segredo gira.
# O valor do segredo nunca é enviado como user-data.
TURN_SECRET_VERSION="__TURN_SECRET_VERSION__"
TURN_SECRET_ARN="__TURN_SECRET_ARN__"
TURN_PUBLIC_IP="__TURN_PUBLIC_IP__"

export DEBIAN_FRONTEND=noninteractive
apt-get update
printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d
chmod 755 /usr/sbin/policy-rc.d
apt-get install -y coturn python3-boto3 curl iproute2
rm -f /usr/sbin/policy-rc.d

metadata_token=$(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 21600' \
  http://169.254.169.254/latest/api/token)
private_ip=$(curl -fsS -H "X-aws-ec2-metadata-token: ${metadata_token}" \
  http://169.254.169.254/latest/meta-data/local-ipv4)

turn_secret=""
for attempt in $(seq 1 12); do
if turn_secret=$(python3 - "$TURN_SECRET_ARN" "$TURN_SECRET_VERSION" <<'PY'
import boto3
import sys

print(boto3.client("secretsmanager").get_secret_value(
    SecretId=sys.argv[1], VersionId=sys.argv[2],
)["SecretString"])
PY
  ); then
    break
  fi
  sleep 10
done
test -n "$turn_secret"

umask 077
config_tmp=$(mktemp /etc/turnserver.conf.XXXXXX)
cat > "$config_tmp" <<EOF
listening-port=3478
external-ip=${TURN_PUBLIC_IP}/${private_ip}
use-auth-secret
static-auth-secret=${turn_secret}
realm=flesh-to-chrome.negoci.online
fingerprint
stale-nonce=600
min-port=49160
max-port=49259
user-quota=8
total-quota=64
max-bps=250000
bps-capacity=8000000
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
no-multicast-peers
no-tls
no-dtls
no-cli
EOF
unset turn_secret
chown root:turnserver "$config_tmp"
chmod 640 "$config_tmp"
mv -f "$config_tmp" /etc/turnserver.conf
runuser -u turnserver -- test -r /etc/turnserver.conf
printf 'TURNSERVER_ENABLED=1\n' > /etc/default/coturn
mkdir -p /etc/systemd/system/coturn.service.d
cat > /etc/systemd/system/coturn.service.d/restart.conf <<'EOF'
[Service]
Restart=always
RestartSec=5s
EOF
cat > /usr/local/bin/turn-health.py <<'PY'
__TURN_HEALTH_SCRIPT__
PY
cat > /etc/systemd/system/turn-health.service <<'EOF'
[Unit]
Description=Publish coturn process and allocation health to CloudWatch
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /usr/local/bin/turn-health.py
EOF
cat > /etc/systemd/system/turn-health.timer <<'EOF'
[Unit]
Description=Check coturn process and allocation each minute
[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now coturn
systemctl is-active --quiet coturn
ss -H -lun '( sport = :3478 )' | grep -q ':3478'
ss -H -ltn '( sport = :3478 )' | grep -q ':3478'
systemctl enable --now turn-health.timer
python3 /usr/local/bin/turn-health.py --probe-only
