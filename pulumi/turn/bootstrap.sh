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
apt-get install -y coturn python3-boto3 curl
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
cat > /etc/turnserver.conf <<EOF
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
no-tls
no-dtls
no-cli
EOF
unset turn_secret
printf 'TURNSERVER_ENABLED=1\n' > /etc/default/coturn
mkdir -p /etc/systemd/system/coturn.service.d
cat > /etc/systemd/system/coturn.service.d/restart.conf <<'EOF'
[Service]
Restart=always
RestartSec=5s
EOF
cat > /usr/local/bin/turn-health.py <<'PY'
import boto3
import subprocess
import urllib.request

token_request = urllib.request.Request(
    "http://169.254.169.254/latest/api/token",
    method="PUT",
    headers={"X-aws-ec2-metadata-token-ttl-seconds": "60"},
)
token = urllib.request.urlopen(token_request, timeout=3).read().decode()
instance_request = urllib.request.Request(
    "http://169.254.169.254/latest/meta-data/instance-id",
    headers={"X-aws-ec2-metadata-token": token},
)
instance_id = urllib.request.urlopen(instance_request, timeout=3).read().decode()
active = subprocess.run(["systemctl", "is-active", "--quiet", "coturn"], check=False).returncode == 0
boto3.client("cloudwatch").put_metric_data(
    Namespace="FleshToChrome/TURN",
    MetricData=[{
        "MetricName": "CoturnActive",
        "Dimensions": [{"Name": "InstanceId", "Value": instance_id}],
        "Value": 1 if active else 0,
        "Unit": "Count",
    }],
)
PY
cat > /etc/systemd/system/turn-health.service <<'EOF'
[Unit]
Description=Publish coturn process health to CloudWatch
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /usr/local/bin/turn-health.py
EOF
cat > /etc/systemd/system/turn-health.timer <<'EOF'
[Unit]
Description=Check coturn process each minute
[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now coturn
systemctl is-active --quiet coturn
systemctl enable --now turn-health.timer
