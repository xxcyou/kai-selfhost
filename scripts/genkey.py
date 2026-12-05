#!/usr/bin/env python3
"""生成 Ed25519 签名密钥对（同步响应签名用）。

依赖：pip install cryptography

用法：
    python3 scripts/genkey.py

输出：
    SYNC_PRIV_KEY_B64  私钥（PKCS8 DER, base64）→ npx wrangler secret put SYNC_PRIV_KEY_B64
    SYNC_PUBKEY_B64    公钥（raw, base64）      → 构建客户端时 -PkaiSyncPubKey=<公钥>
"""
import base64
import sys

try:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives import serialization
except ImportError:
    sys.exit("需要 cryptography：pip install cryptography")

key = Ed25519PrivateKey.generate()

der = key.private_bytes(
    encoding=serialization.Encoding.DER,
    format=serialization.PrivateFormat.PKCS8,
    encryption_algorithm=serialization.NoEncryption(),
)
pub = key.public_key().public_bytes(
    encoding=serialization.Encoding.Raw,
    format=serialization.PublicFormat.Raw,
)

print("SYNC_PRIV_KEY_B64 =", base64.b64encode(der).decode())
print("SYNC_PUBKEY_B64   =", base64.b64encode(pub).decode())
print()
print("下一步：")
print("  printf '%s' '<私钥>' | npx wrangler secret put SYNC_PRIV_KEY_B64")
print("  构建客户端：-PkaiSyncPubKey=<公钥>")
print()
print("⚠️  私钥不要提交到仓库，不要贴到任何公开渠道。")
