#!/usr/bin/env python3
"""
Read input text from stdin and print one embedding JSON array to stdout.

Default mode is a thin client that talks to a local daemon over a Unix socket.
The daemon keeps the model warm so repeated embedding calls stay fast enough for
Codorq startup and reindexing.

Install:
  pip install fastembed

Example:
  echo "retry with jitter" | python3 scripts/semantic/embed_fastembed.py
"""

import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Optional


DEFAULT_MODEL = "BAAI/bge-small-en-v1.5"
DEFAULT_TIMEOUT_MS = 20000
DEFAULT_START_TIMEOUT_MS = 30000
DEFAULT_IDLE_TTL_S = 900


def main() -> int:
  if "--daemon" in sys.argv[1:]:
    return run_daemon()

  text = sys.stdin.read().strip()
  if not text:
    print("[]")
    return 0

  timeout_ms = int_env("FASTEMBED_REQUEST_TIMEOUT_MS", DEFAULT_TIMEOUT_MS)
  start_timeout_ms = int_env("FASTEMBED_DAEMON_START_TIMEOUT_MS", DEFAULT_START_TIMEOUT_MS)
  socket_path = resolve_socket_path()

  try:
    vector = request_embedding(socket_path, text, timeout_ms)
    print(json.dumps(vector))
    return 0
  except OSError:
    pass

  if not ensure_daemon(socket_path, start_timeout_ms):
    print(
      json.dumps(
        {
          "error": "fastembed daemon failed to start",
          "socket_path": socket_path,
        }
      ),
      file=sys.stderr,
    )
    return 2

  try:
    vector = request_embedding(socket_path, text, timeout_ms)
    print(json.dumps(vector))
    return 0
  except Exception as exc:
    print(
      json.dumps(
        {
          "error": "fastembed daemon request failed",
          "details": str(exc),
          "socket_path": socket_path,
        }
      ),
      file=sys.stderr,
    )
    return 2


def run_daemon() -> int:
  socket_path = resolve_socket_path()
  idle_ttl_s = int_env("FASTEMBED_DAEMON_IDLE_TTL_S", DEFAULT_IDLE_TTL_S)
  cache_dir = os.environ.get("FASTEMBED_CACHE_DIR")
  model_name = os.environ.get("FASTEMBED_MODEL_NAME", DEFAULT_MODEL)

  ensure_parent_dir(socket_path)
  cleanup_stale_socket(socket_path)

  try:
    embedder = load_embedder(model_name, cache_dir)
  except Exception as exc:
    print(
      json.dumps(
        {
          "error": "fastembed daemon failed to initialize model",
          "details": str(exc),
        }
      ),
      file=sys.stderr,
    )
    return 2

  server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
  server.bind(socket_path)
  server.listen(16)
  server.settimeout(1.0)

  last_activity = time.time()
  try:
    while True:
      if time.time() - last_activity > idle_ttl_s:
        break
      try:
        conn, _ = server.accept()
      except socket.timeout:
        continue
      except OSError:
        break

      with conn:
        last_activity = time.time()
        try:
          request = read_json(conn)
          text = str(request.get("text", "")).strip()
          if not text:
            continue

          vector = embed_text(embedder, text)
          write_json(conn, {"embedding": vector})
        except Exception as exc:
          safe_write_json(conn, {"error": str(exc)})
    return 0
  finally:
    try:
      server.close()
    except Exception:
      pass
    try:
      if os.path.exists(socket_path):
        os.unlink(socket_path)
    except Exception:
      pass


def request_embedding(socket_path: str, text: str, timeout_ms: int):
  client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
  client.settimeout(max(timeout_ms / 1000.0, 0.1))
  try:
    client.connect(socket_path)
    write_json(client, {"text": text})
    response = read_json(client)
  finally:
    client.close()

  if not isinstance(response, dict):
    raise RuntimeError("daemon returned invalid response")
  if response.get("error"):
    raise RuntimeError(str(response["error"]))

  embedding = response.get("embedding")
  if not isinstance(embedding, list):
    raise RuntimeError("daemon did not return embedding array")
  return as_numeric_vector(embedding)


def ensure_daemon(socket_path: str, start_timeout_ms: int) -> bool:
  python = sys.executable or "python3"
  args = [python, os.path.abspath(__file__), "--daemon"]
  subprocess.Popen(
    args,
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    start_new_session=True,
    close_fds=True,
  )

  deadline = time.time() + max(start_timeout_ms / 1000.0, 0.1)
  while time.time() < deadline:
    if os.path.exists(socket_path):
      try:
        probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        probe.settimeout(0.2)
        probe.connect(socket_path)
        probe.close()
        return True
      except OSError:
        pass
    time.sleep(0.1)
  return False


def load_embedder(model_name: str, cache_dir: Optional[str]):
  try:
    from fastembed import TextEmbedding
    return TextEmbedding(model_name=model_name, cache_dir=cache_dir) if cache_dir else TextEmbedding(model_name=model_name)
  except Exception:
    from fastembed.embedding import FlagEmbedding
    kwargs = {"model_name": model_name}
    if cache_dir:
      kwargs["cache_dir"] = cache_dir
    return FlagEmbedding(**kwargs)


def embed_text(embedder, text: str):
  vector = next(embedder.embed([text]))
  if hasattr(vector, "tolist"):
    return as_numeric_vector(vector.tolist())
  return as_numeric_vector(list(vector))


def as_numeric_vector(values):
  out = []
  for value in values:
    number = float(value)
    if not (number == number) or number in (float("inf"), float("-inf")):
      raise RuntimeError("embedding contains non-finite value")
    out.append(number)
  return out


def read_json(conn: socket.socket):
  chunks = []
  while True:
    data = conn.recv(65536)
    if not data:
      break
    chunks.append(data)
  raw = b"".join(chunks).decode("utf-8").strip()
  if not raw:
    return {}
  return json.loads(raw)


def write_json(conn: socket.socket, payload):
  data = json.dumps(payload).encode("utf-8")
  conn.sendall(data)
  try:
    conn.shutdown(socket.SHUT_WR)
  except OSError:
    pass


def safe_write_json(conn: socket.socket, payload):
  try:
    write_json(conn, payload)
  except OSError:
    pass


def resolve_socket_path() -> str:
  explicit = os.environ.get("FASTEMBED_SOCKET_PATH")
  if explicit:
    return explicit

  cache_root = os.environ.get("FASTEMBED_CACHE_DIR")
  if cache_root:
    return str(Path(cache_root).expanduser() / "fastembed.sock")

  return str(Path.home() / ".cache" / "codorq-fastembed.sock")


def ensure_parent_dir(path: str):
  Path(path).expanduser().resolve().parent.mkdir(parents=True, exist_ok=True)


def cleanup_stale_socket(path: str):
  if not os.path.exists(path):
    return
  try:
    probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    probe.settimeout(0.2)
    probe.connect(path)
    probe.close()
    return
  except OSError:
    pass
  try:
    os.unlink(path)
  except OSError:
    pass


def int_env(name: str, default: int) -> int:
  raw = os.environ.get(name)
  if raw is None:
    return default
  try:
    value = int(raw)
  except ValueError:
    return default
  return value if value > 0 else default


if __name__ == "__main__":
  raise SystemExit(main())
