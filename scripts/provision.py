#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = ["httpx"]
# ///
"""Mint this project's machine-creatable credentials (op-project-bootstrap
provision contract: --list prints mintable field names; --field NAME prints
ONLY the secret to stdout, progress on stderr).

Nothing here should ever be typed by hand. Runs under whatever `op` auth the
caller has; needs read access to the AI Agent vault (the admin CF token).
Preserve existing credentials until cutover.
"""

import argparse
import os
import subprocess
import sys

import httpx

NAME = "soma"
# AI Agent vault items, by ID (names are mutable, IDs aren't)
OP_CF_TOKEN = "op://4eeyrkqibibn7k4j6rz2fbzvxm/mxxpo6neiz3grdyrjj7rv7nume/credential"


def log(msg: str) -> None:
    print(msg, file=sys.stderr)


def op_read(ref: str) -> str:
    return subprocess.run(
        ["op", "read", ref], capture_output=True, text=True, check=True
    ).stdout.strip()


def client() -> httpx.Client:
    return httpx.Client(
        base_url="https://api.cloudflare.com/client/v4",
        headers={
            "Authorization": "Bearer "
            + (os.environ.get("CF_PROVISION_TOKEN") or op_read(OP_CF_TOKEN))
        },
        timeout=30,
    )


def account_id(c: httpx.Client) -> str:
    if value := os.environ.get("CLOUDFLARE_ACCOUNT_ID"):
        return value
    accounts = c.get("/accounts").raise_for_status().json()["result"]
    if len(accounts) != 1:
        raise RuntimeError("Set CLOUDFLARE_ACCOUNT_ID to select the deployment account")
    return accounts[0]["id"]


def mint_deploy_token() -> str:
    with client() as c:
        account = account_id(c)
        base = f"/accounts/{account}"
        scripts = c.get(base + "/workers/scripts").raise_for_status().json()["result"]
        if not any(w["id"] == NAME for w in scripts):
            raise RuntimeError(
                "Create the project Worker with operator credentials before minting CI access"
            )
        groups = c.get(base + "/tokens/permission_groups").raise_for_status().json()["result"]
        ids = {g["name"]: g["id"] for g in groups}
        resource = f"com.cloudflare.api.account.{account}"
        policies = [
            {
                "effect": "allow",
                "resources": {resource: "*"},
                "permission_groups": [
                    {"id": ids[name]}
                    for name in ("D1 Write", "Pipelines Write", "Workers Scripts Write")
                ],
            }
        ]
        result = (
            c.post(
                base + "/tokens",
                json={
                    "name": f"{NAME}-deploy",
                    "policies": policies,
                },
            )
            .raise_for_status()
            .json()
        )
        if not result.get("success"):
            raise RuntimeError("Cloudflare refused the deployment credential")
        log(
            f"Minted deployment token {result['result']['id']}; previous tokens remain active until verification"
        )
        return result["result"]["value"]


def deployment_account() -> str:
    with client() as c:
        return account_id(c)


def mint_backup_token() -> str:
    with client() as c:
        account = account_id(c)
        base = f"/accounts/{account}/tokens"
        groups = c.get(base + "/permission_groups").raise_for_status().json()["result"]
        d1 = next(g["id"] for g in groups if g["name"] == "D1 Write")
        policy = {
            "effect": "allow",
            "resources": {f"com.cloudflare.api.account.{account}": "*"},
            "permission_groups": [{"id": d1}],
        }
        return (
            c.post(base, json={"name": f"{NAME}-backup", "policies": [policy]})
            .raise_for_status()
            .json()["result"]["value"]
        )


MINTERS = {
    "api-token": mint_deploy_token,
    "BACKUP_API_TOKEN": mint_backup_token,
    "account-id": deployment_account,
}


BUCKETS = ["soma-backups", "soma-archive"]


def ensure() -> None:
    """Non-secret side effects (safe for agents to run): the service's R2
    buckets exist. wrangler bindings reference them but cannot create them."""
    admin = op_read(OP_CF_TOKEN)
    c = httpx.Client(
        base_url=f"https://api.cloudflare.com/client/v4/accounts/{deployment_account()}/r2",
        headers={"Authorization": f"Bearer {admin}"},
        timeout=30,
    )
    have = {b["name"] for b in c.get("/buckets").raise_for_status().json()["result"]["buckets"]}
    for name in BUCKETS:
        if name in have:
            log(f"bucket {name}: exists")
        else:
            c.post("/buckets", json={"name": name}).raise_for_status()
            log(f"✓ bucket {name} created")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--field")
    ap.add_argument("--ensure", action="store_true")
    args = ap.parse_args()
    if args.ensure:
        ensure()
        return 0
    if args.list:
        print("\n".join(MINTERS))
        return 0
    if args.field:
        if args.field not in MINTERS:
            log(f"no minter for {args.field}")
            return 1
        print(MINTERS[args.field]())
        return 0
    ap.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
