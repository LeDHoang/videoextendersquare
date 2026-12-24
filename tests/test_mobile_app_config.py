"""What GET /api/config tells the phone app: installed builds cannot be recalled, so the name and format are fixed."""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server.routers import config
from server.social.database import Base, get_db


@pytest.fixture
def client(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'config.db'}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    application = FastAPI()
    application.include_router(config.router)

    def database():
        with sessionmaker(bind=engine)() as db:
            yield db

    application.dependency_overrides[get_db] = database
    yield TestClient(application)
    engine.dispose()


def test_every_version_works_until_a_minimum_is_set(client, monkeypatch):
    monkeypatch.delenv("SX_MOBILE_MIN_VERSION", raising=False)
    assert client.get("/api/config").json()["mobile_min_version"] == ""
    monkeypatch.setenv("SX_MOBILE_MIN_VERSION", " 1.2.0 ")
    assert client.get("/api/config").json()["mobile_min_version"] == "1.2.0"


@pytest.mark.parametrize("value", ["latest", "v2", "1.2.0-beta", "1.2.3.4", "1,2"])
def test_an_unreadable_minimum_locks_nobody_out(client, monkeypatch, value):
    monkeypatch.setenv("SX_MOBILE_MIN_VERSION", value)
    assert client.get("/api/config").json()["mobile_min_version"] == ""
