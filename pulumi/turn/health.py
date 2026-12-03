"""Sonda TURN: alocação UDP autenticada com credencial REST de cinco minutos."""

import base64
import hashlib
import hmac
import ipaddress
import os
import socket
import struct
import subprocess
import sys
import time
import urllib.request


COOKIE = 0x2112A442
ALLOCATE_REQUEST = 0x0003
ALLOCATE_SUCCESS = 0x0103
ALLOCATE_ERROR = 0x0113


def attribute(kind: int, value: bytes) -> bytes:
    return struct.pack("!HH", kind, len(value)) + value + bytes(-len(value) % 4)


def message(kind: int, transaction: bytes, fields: bytes, key: bytes | None = None) -> bytes:
    # RFC 5389: o comprimento inclui MESSAGE-INTEGRITY; o HMAC termina no campo anterior.
    length = len(fields) + (24 if key is not None else 0)
    header = struct.pack("!HHI12s", kind, length, COOKIE, transaction)
    if key is None:
        return header + fields
    digest = hmac.new(key, header + fields, hashlib.sha1).digest()
    return header + fields + attribute(0x0008, digest)


def parse_response(packet: bytes, transaction: bytes) -> tuple[int, dict[int, bytes]]:
    if len(packet) < 20:
        raise ValueError("resposta STUN curta")
    kind, length, cookie, response_transaction = struct.unpack("!HHI12s", packet[:20])
    if cookie != COOKIE or response_transaction != transaction or length + 20 > len(packet):
        raise ValueError("resposta STUN inválida")
    fields = {}
    position = 20
    while position < length + 20:
        if position + 4 > length + 20:
            raise ValueError("atributo STUN incompleto")
        field_type, field_length = struct.unpack("!HH", packet[position:position + 4])
        field_end = position + 4 + field_length
        if field_end > length + 20:
            raise ValueError("atributo STUN truncado")
        fields[field_type] = packet[position + 4:field_end]
        position = field_end + (-field_length % 4)
    return kind, fields


def request(sock: socket.socket, fields: bytes, key: bytes | None = None) -> tuple[int, dict[int, bytes]]:
    transaction = os.urandom(12)
    sock.send(message(ALLOCATE_REQUEST, transaction, fields, key))
    return parse_response(sock.recv(2048), transaction)


def settings(path: str = "/etc/turnserver.conf") -> tuple[str, str]:
    values = {}
    with open(path, encoding="utf-8") as configuration:
        for line in configuration:
            if line.startswith(("static-auth-secret=", "external-ip=")):
                key, value = line.rstrip("\n").split("=", 1)
                values[key] = value
    return values["static-auth-secret"], values["external-ip"].split("/", 1)[0]


def probe_turn(host: str = "127.0.0.1", port: int = 3478, config_path: str = "/etc/turnserver.conf") -> None:
    secret, public_ip = settings(config_path)
    username = f"{int(time.time()) + 300}:health"
    password = base64.b64encode(hmac.new(secret.encode(), username.encode(), hashlib.sha1).digest()).decode()
    transport = attribute(0x0019, b"\x11\x00\x00\x00")  # UDP
    lifetime = attribute(0x000D, struct.pack("!I", 60))
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.settimeout(3)
        sock.connect((host, port))
        kind, challenge = request(sock, transport + lifetime)
        code = challenge.get(0x0009, b"")
        if kind != ALLOCATE_ERROR or len(code) < 4 or code[2] * 100 + code[3] != 401:
            raise RuntimeError("desafio TURN 401 ausente")
        realm, nonce = challenge[0x0014], challenge[0x0015]
        key = hashlib.md5(username.encode() + b":" + realm + b":" + password.encode()).digest()
        authenticated = b"".join((
            transport,
            lifetime,
            attribute(0x0006, username.encode()),
            attribute(0x0014, realm),
            attribute(0x0015, nonce),
        ))
        kind, response = request(sock, authenticated, key)
        if kind != ALLOCATE_SUCCESS:
            code = response.get(0x0009, b"")
            error = code[2] * 100 + code[3] if len(code) >= 4 else "desconhecido"
            raise RuntimeError(f"alocação TURN recusada: {error}")
        relayed = response.get(0x0016, b"")
        if len(relayed) != 8 or relayed[1] != 1:
            raise RuntimeError("alocação sem endereço relay IPv4")
        relay_ip = int.from_bytes(relayed[4:8], "big") ^ COOKIE
        if ipaddress.IPv4Address(relay_ip) != ipaddress.IPv4Address(public_ip):
            raise RuntimeError("alocação retornou IP diferente do Elastic IP")


def instance_id() -> str:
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
    return urllib.request.urlopen(instance_request, timeout=3).read().decode()


def main() -> int:
    active = subprocess.run(["systemctl", "is-active", "--quiet", "coturn"], check=False).returncode == 0
    allocated = False
    if active:
        try:
            probe_turn()
            allocated = True
        except Exception as error:
            print(f"TURN allocation probe failed: {type(error).__name__}: {error}", file=sys.stderr)
    if "--probe-only" not in sys.argv:
        import boto3

        identity = instance_id()
        boto3.client("cloudwatch").put_metric_data(
            Namespace="FleshToChrome/TURN",
            MetricData=[{
                "MetricName": name,
                "Dimensions": [{"Name": "InstanceId", "Value": identity}],
                "Value": int(value),
                "Unit": "Count",
            } for name, value in (("CoturnActive", active), ("CoturnAllocate", allocated))],
        )
    return 0 if allocated else 1


if __name__ == "__main__":
    raise SystemExit(main())
