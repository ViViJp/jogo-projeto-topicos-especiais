import ast
from pathlib import Path

from cors_origins import cors_origins

root = Path(__file__).resolve().parent
source = (root / "__main__.py").read_text()
ast.parse(source)

temporary = cors_origins("game.example", "https://d111.cloudfront.net")
official = cors_origins("game.example", None)
assert temporary == [
    "https://d111.cloudfront.net",
    "http://localhost:1234",
    "http://127.0.0.1:1234",
], temporary
assert official == ["https://game.example", "https://www.game.example"], official
assert all("cloudfront" not in origin for origin in official)
assert "allow_origins=[\"*\"]" not in source
assert "OPTIONS" in source
assert "authorization" in source
assert 'table("communications", with_ttl=True)' in source
frontend_call = source.rfind("frontend_bucket, frontend = frontend_cdn()")
api_call = source.rfind("api = open_api(")
config_call = source.rfind("frontend-cloud-config")
assert 0 < frontend_call < api_call < config_call

print("cors origins ok")
