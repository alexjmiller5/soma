import importlib.util
from pathlib import Path

import pytest


def module():
    path = Path(__file__).parents[1] / "scripts" / "cf-login.py"
    spec = importlib.util.spec_from_file_location("cf_login", path)
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


class Response:
    def __init__(self, result, *, result_info=None):
        self.result = result
        self.result_info = result_info or {}

    def raise_for_status(self):
        return None

    def json(self):
        return {"success": True, "result": self.result, "result_info": self.result_info}


class Client:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.calls = []

    def get(self, url, *, params=None):
        self.calls.append(("GET", url, params))
        return next(self.responses)

    def post(self, url, *, json=None):
        self.calls.append(("POST", url, json))
        return Response({"aud": "new-aud"})

    def put(self, url, *, json=None):
        self.calls.append(("PUT", url, json))
        return Response({"aud": "existing-aud"})


def test_desired_access_app_targets_only_login_with_both_providers():
    script = module()
    result = script.desired_app(
        "soma-login", "https://soma.example", ["alex@example.test"], ["cf-id", "otp-id"]
    )
    assert result == {
        "name": "soma-login",
        "type": "self_hosted",
        "destinations": [{"type": "public", "uri": "https://soma.example/login"}],
        "session_duration": "730h",
        "allowed_idps": ["cf-id", "otp-id"],
        "auto_redirect_to_identity": False,
        "app_launcher_visible": False,
        "policies": [
            {
                "name": "soma-login allowed email",
                "decision": "allow",
                "include": [{"email": {"email": "alex@example.test"}}],
            }
        ],
    }


@pytest.mark.parametrize(
    "drift",
    [
        {"app_launcher_visible": True},
        {"session_duration": "24h"},
        {"auto_redirect_to_identity": True},
        {"allowed_idps": ["otp-id"]},
    ],
)
def test_converge_preserves_existing_audience_on_update(drift):
    script = module()
    want = script.desired_app(
        "soma-login", "https://soma.example", ["alex@example.test"], ["cf-id", "otp-id"]
    )
    existing = {**want, "id": "app-id", "aud": "existing-aud", **drift}
    client = Client([Response([existing]), Response([existing])])
    assert script.converge(client, "account", want, dry_run=True) == {
        "action": "update",
        "aud": "existing-aud",
    }
    assert script.converge(client, "account", want, dry_run=False) == {
        "action": "updated",
        "aud": "existing-aud",
    }
    assert client.calls[-1] == (
        "PUT",
        f"{script.API}/accounts/account/access/apps/app-id",
        {**want, "aud": "existing-aud"},
    )


def test_login_cli_resolves_providers_and_ignores_order(monkeypatch, capsys):
    script = module()
    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", "test")
    monkeypatch.setenv("CLOUDFLARE_ACCOUNT_ID", "account")
    app = script.desired_app(
        "soma-login", "https://soma.example", ["user@example.test"], ["otp", "cf"]
    )
    client = Client(
        [
            Response(
                [{"type": "onetimepin", "id": "otp"}, {"type": "other", "id": "other"}],
                result_info={"has_more": True},
            ),
            Response([{"type": "cloudflare", "id": "cf"}]),
            Response([{**app, "aud": "existing-aud"}]),
        ]
    )
    monkeypatch.setattr(script.Client, "get", client.get)
    assert (
        script.main(
            ["--domain", "https://soma.example", "--email", "user@example.test", "--dry-run"]
        )
        == 0
    )
    assert "unchanged: soma-login" in capsys.readouterr().out
    assert len(client.calls) == 3


@pytest.mark.parametrize("kind", ["cloudflare", "onetimepin"])
@pytest.mark.parametrize("count", [0, 2])
def test_provider_must_be_unique(monkeypatch, kind, count):
    script = module()
    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", "test")
    monkeypatch.setenv("CLOUDFLARE_ACCOUNT_ID", "account")
    providers = [
        {"type": t, "id": str(i)}
        for t in ("cloudflare", "onetimepin")
        for i in range(count if t == kind else 1)
    ]
    client = Client([Response(providers)])
    monkeypatch.setattr(script.Client, "get", client.get)
    with pytest.raises(SystemExit, match=kind):
        script.main(["--domain", "https://soma.example", "--email", "user@example.test"])
    assert len(client.calls) == 1
