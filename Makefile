SHELL := /bin/bash
PY := .venv/bin/python
PIP := .venv/bin/pip
UVICORN := .venv/bin/uvicorn

UV := uvx uv@0.14.0

.PHONY: dev build start install install-dev lock migrate test streamlit clean

## dev: concurrently runs FastAPI (8000) + Vite dev (5173)
dev:
	@trap 'kill 0' INT TERM EXIT; \
	$(UVICORN) server.app:app --reload --reload-dir server --reload-dir pipeline --reload-dir core --timeout-graceful-shutdown 2 --port 8000 & \
	cd web && npm run dev & \
	wait

## build: builds React -> web/dist/ and stages it into server/static/
build:
	cd web && npm run build
	rm -rf server/static
	mkdir -p server/static
	cp -R web/dist/. server/static/

## start: uvicorn production mode serving API + static (needs `make build` first)
start:
	$(UVICORN) server.app:app --host 0.0.0.0 --port 8000

## install: backend deps + frontend deps
install:
	$(PIP) install -r requirements.txt
	cd web && npm install

## install-dev: install runtime, frontend, and test dependencies
install-dev: install
	$(PIP) install -r requirements-dev.txt

## lock: rebuild the hashed locks after editing requirements*.txt (needs uv).
## Keeps every pin that still fits. To upgrade: make lock LOCK_ARGS="--upgrade"
## or LOCK_ARGS="--upgrade-package pillow". See docs/deploy-runbook.md section 3.
LOCK := $(UV) pip compile --quiet --python-version 3.12 --python-platform x86_64-manylinux_2_28 --generate-hashes --custom-compile-command "make lock"
lock:
	$(LOCK) $(LOCK_ARGS) requirements-captions.txt -o requirements-lock.txt
	$(LOCK) $(LOCK_ARGS) requirements-dev.txt requirements-captions.txt -c requirements-lock.txt -o requirements-dev-lock.txt

## migrate: apply database schema migrations
migrate:
	$(PY) -m alembic upgrade head

## test: run backend integration and frontend regression tests (one pytest worker per CPU)
test:
	$(PY) -m pytest -q -n auto tests
	cd web && npm test

## streamlit: legacy fallback on 8501 (app.py is untouched). Needs
## `pip install -r requirements-streamlit.txt`, which pins Pillow below 13.
streamlit:
	.venv/bin/streamlit run app.py

## clean: remove build artifacts
clean:
	rm -rf web/dist server/static