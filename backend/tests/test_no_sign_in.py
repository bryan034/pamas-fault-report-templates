"""The API needs no sign-in; only the desktop launch token guards it."""

import pytest
from fastapi.testclient import TestClient

from app import desktop, template_main

TOKEN = "t" * 40


@pytest.mark.parametrize("path", [
    "/api/access/me", "/api/access/users", "/api/auth/config", "/api/auth/google", "/api/auth/google/callback",
])
def test_sign_in_and_access_endpoints_are_gone(api, path):
    assert api.get(path).status_code == 404


def test_health_is_the_readiness_check_behind_the_launch_token(api):
    client = TestClient(desktop.RequireLaunchToken(template_main.app, TOKEN))
    assert client.get("/api/health").status_code == 403
    response = client.get("/api/health", headers={"X-Desktop-Token": TOKEN})
    assert response.status_code == 200
    assert response.json()["status"] == "ok"
