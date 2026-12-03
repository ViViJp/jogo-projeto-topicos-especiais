"""Teste do diálogo de alocação autenticada, sem sockets nem stack AWS."""

import base64
import hashlib
import hmac
import importlib.util
import ipaddress
from pathlib import Path
import struct
import tempfile
from unittest.mock import patch


module_spec = importlib.util.spec_from_file_location("turn_health", Path(__file__).with_name("health.py"))
health = importlib.util.module_from_spec(module_spec)
module_spec.loader.exec_module(health)

SECRET = "segredo-de-teste"
PUBLIC_IP = "198.51.100.42"


class FakeTurn:
    def __init__(self, allocated_ip: str):
        self.allocated_ip = allocated_ip
        self.reply = b""
        self.requests = 0

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def settimeout(self, _):
        pass

    def connect(self, address):
        assert address == ("127.0.0.1", 3478)

    def send(self, packet: bytes):
        self.requests += 1
        transaction = packet[8:20]
        kind, fields = health.parse_response(packet, transaction)
        assert kind == health.ALLOCATE_REQUEST
        assert fields[0x0019] == b"\x11\x00\x00\x00"
        assert struct.unpack("!I", fields[0x000D])[0] == 60
        if self.requests == 1:
            challenge = b"".join((
                health.attribute(0x0009, b"\x00\x00\x04\x01"),
                health.attribute(0x0014, b"flesh-to-chrome.negoci.online"),
                health.attribute(0x0015, b"nonce-de-teste"),
            ))
            self.reply = health.message(health.ALLOCATE_ERROR, transaction, challenge)
            return

        assert self.requests == 2
        username = fields[0x0006].decode()
        password = base64.b64encode(hmac.new(SECRET.encode(), username.encode(), hashlib.sha1).digest()).decode()
        key = hashlib.md5(f"{username}:flesh-to-chrome.negoci.online:{password}".encode()).digest()
        integrity_offset = packet.index(b"\x00\x08\x00\x14")
        assert hmac.compare_digest(fields[0x0008], hmac.new(key, packet[:integrity_offset], hashlib.sha1).digest())
        assert fields[0x0014] == b"flesh-to-chrome.negoci.online"
        assert fields[0x0015] == b"nonce-de-teste"
        xor_address = int(ipaddress.IPv4Address(self.allocated_ip)) ^ health.COOKIE
        relay = health.attribute(0x0016, b"\x00\x01" + struct.pack("!H", 50000 ^ (health.COOKIE >> 16))
                                 + xor_address.to_bytes(4, "big"))
        self.reply = health.message(health.ALLOCATE_SUCCESS, transaction, relay)

    def recv(self, _):
        return self.reply


with tempfile.TemporaryDirectory() as temporary:
    config = Path(temporary) / "turnserver.conf"
    config.write_text(f"static-auth-secret={SECRET}\nexternal-ip={PUBLIC_IP}/10.78.1.5\n")
    for allocated_ip, should_pass in ((PUBLIC_IP, True), ("198.51.100.99", False)):
        server = FakeTurn(allocated_ip)
        with patch.object(health.socket, "socket", return_value=server):
            try:
                health.probe_turn(config_path=str(config))
                assert should_pass, "IP de relay diferente do Elastic IP precisa falhar"
            except RuntimeError as error:
                assert not should_pass and "Elastic IP" in str(error)
        assert server.requests == 2

print("TURN health: Allocate autenticado e validação do Elastic IP OK")
