#!/usr/bin/env python3
"""Smoke test de jogabilidade num browser real.

Arranca um servidor estático local e um Chrome headless via CDP. Verifica que o
JOGAR põe o lobby em procura e a ronda começa sozinha, que WASD move o jogador e
que disparar consome munição. Não substitui testes P2P com dois clientes.
"""

import json
import math
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path

import requests
import websocket

ROOT = Path(__file__).resolve().parents[1]
def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


PORT = free_port()


def fail(msg):
    raise RuntimeError(msg)


def wait_for(fn, timeout=10, step=0.1, what="condição"):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        last = fn()
        if last:
            return last
        time.sleep(step)
    fail(f"timeout à espera de {what}; último valor: {last!r}")


class Cdp:
    def __init__(self, url):
        self.ws = websocket.create_connection(url, suppress_origin=True, timeout=10)
        self.mid = 0

    def cmd(self, method, params=None):
        self.mid += 1
        self.ws.send(json.dumps({"id": self.mid, "method": method, "params": params or {}}))
        while True:
            msg = json.loads(self.ws.recv())
            if msg.get("id") == self.mid:
                if "error" in msg:
                    fail(f"CDP {method}: {msg['error']}")
                return msg.get("result", {})

    def ev(self, expr):
        res = self.cmd("Runtime.evaluate", {"expression": expr, "returnByValue": True})
        if "exceptionDetails" in res:
            fail(f"exceção JS: {res['exceptionDetails']}")
        return res.get("result", {}).get("value")

    def close(self):
        self.ws.close()


def chrome_path():
    for name in (os.environ.get("CHROME_BIN"), "google-chrome", "chromium", "chromium-browser"):
        if name and shutil.which(name):
            return shutil.which(name)
    fail("Chrome/Chromium não encontrado; define CHROME_BIN se necessário")


def main():
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
        cwd=ROOT,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    profile = tempfile.mkdtemp(prefix="bp-chrome-")
    debug_port = free_port()
    args = [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        f"--remote-debugging-port={debug_port}",
        "--window-size=640,360",
        f"--user-data-dir={profile}",
        "about:blank",
    ]
    cmd = [chrome_path()] + args
    cmd.insert(1, "--headless=new")
    errlog = tempfile.TemporaryFile()
    chrome = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=errlog)
    cdp = None
    try:
        base = f"http://127.0.0.1:{debug_port}"
        def cdp_up():
            try:
                urllib.request.urlopen(base + "/json/version", timeout=0.5).read(20)
                return True
            except Exception:
                return False
        # num runner a frio o primeiro arranque do Chrome pode passar dos 10 s:
        # espera mais e, se mesmo assim falhar, tenta uma segunda vez antes de desistir
        for attempt in (1, 2):
            try:
                wait_for(cdp_up, 30, what="porta CDP do Chrome")
                break
            except Exception:
                errlog.seek(0)
                err = errlog.read()[-1200:]
                if attempt == 2:
                    raise RuntimeError("Chrome não arrancou. " + err.decode("utf-8", "replace"))
                print("aviso: Chrome não respondeu à 1.ª, a tentar de novo. " + err.decode("utf-8", "replace")[-300:], flush=True)
                chrome.kill()
                try:
                    chrome.wait(timeout=5)
                except Exception:
                    pass
                errlog.seek(0); errlog.truncate()
                shutil.rmtree(profile, ignore_errors=True)
                profile = tempfile.mkdtemp(prefix="bp-chrome-")  # perfil novo: o anterior pode ter ficado trancado
                cmd = [c if not c.startswith("--user-data-dir=") else f"--user-data-dir={profile}" for c in cmd]
                chrome = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=errlog)
        wait_for(lambda: server.poll() is None, 2, what="servidor estático")
        def static_up():
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{PORT}/index.html", timeout=1).read(100)
                return True
            except Exception:
                return False
        wait_for(static_up, 15, what="servidor estático a responder")  # o http.server pode demorar a abrir a porta

        url = urllib.parse.quote(f"http://127.0.0.1:{PORT}/?bpTest=1", safe="")
        target = requests.put(f"{base}/json/new?{url}", timeout=5).json()
        try:
            requests.get(f"{base}/json/activate/{target['id']}", timeout=2)
        except Exception:
            pass
        cdp = Cdp(target["webSocketDebuggerUrl"])
        cdp.cmd("Runtime.enable")
        cdp.cmd("Page.enable")
        cdp.cmd("Page.bringToFront")
        # sem estes dois o separador conta como inactivo e o Chrome suspende o
        # requestAnimationFrame: o relógio do lobby pára e a ronda nunca começa
        cdp.cmd("Page.setWebLifecycleState", {"state": "active"})
        cdp.cmd("Emulation.setFocusEmulationEnabled", {"enabled": True})

        wait_for(lambda: cdp.ev("!!window.__bpTest"), 12, what="gancho __bpTest")
        cdp.ev('var b=document.getElementById("onbGo");if(b)b.click();true')
        cdp.ev("window.__bpFrames=0;(function f(){window.__bpFrames++;requestAnimationFrame(f)})();true")

        def state():
            return cdp.ev("window.__bpTest.state()")

        cdp.ev('document.getElementById("lbGo").click();true')

        # 1) o JOGAR tem de meter o lobby em procura (é esta a espera que
        #    interessa validar: procura ~3s, "encontrada" ~1s, depois entra)
        try:
            searching = wait_for(
                lambda: (lambda s: s if s and s.get("phase") == "lobby" and s.get("lobby") in ("search", "found") else None)(state()),
                8,
                what="lobby entrar em procura",
            )
        except Exception:
            raise RuntimeError(
                "o JOGAR não pôs o lobby em procura; diagnóstico: " + json.dumps(state())
                + " frames=" + str(cdp.ev("window.__bpFrames||0"))
            )

        # 2) e a ronda tem de começar sozinha, sem atalhos do teste
        try:
            st0 = wait_for(
                lambda: (lambda s: s if s and s.get("phase") == "play" and s.get("player") and s["player"].get("alive") else None)(state()),
                30,
                what="ronda a começar pelo lobby",
            )
        except Exception:
            raise RuntimeError(
                "ronda não começou; diagnóstico: " + json.dumps(state())
                + " lobby=" + json.dumps(searching.get("lobby"))
                + " frames=" + str(cdp.ev("window.__bpFrames||0"))
            )
        if st0["player"]["ammo"] != 30:
            fail(f"munição inicial inesperada: {st0['player']['ammo']}")
        if st0["player"]["hp"] <= 0:
            fail(f"HP inicial inválido: {st0['player']['hp']}")

        x0, y0 = st0["player"]["x"], st0["player"]["y"]
        cdp.ev('window.__bpTest.press("w",true);true')
        def moved():
            st = cdp.ev("window.__bpTest.state()")
            if not st or not st.get("player"):
                return None
            d = math.hypot(st["player"]["x"] - x0, st["player"]["y"] - y0)
            return (st, d) if d >= 5 else None
        st1, dist = wait_for(moved, 12, what="movimento WASD")
        cdp.ev('window.__bpTest.press("w",false);true')

        cdp.ev("window.__bpTest.fire(true);true")
        firing = wait_for(
            lambda: (lambda s: s if s and s.get("player") and s["player"].get("ammo", 30) < 30 else None)(cdp.ev("window.__bpTest.state()")),
            4,
            what="disparo consumir munição",
        )
        cdp.ev("window.__bpTest.fire(false);true")
        if firing["player"]["ammo"] >= 30:
            fail("o disparo não consumiu munição")

        errors = cdp.ev("window.__bpErrors||[]") or []
        print(json.dumps({
            "ok": True,
            "lobby": searching.get("lobby"),
            "frames": cdp.ev("window.__bpFrames||0"),
            "phase": firing["phase"],
            "move_distance": round(dist, 1),
            "ammo_after_fire": firing["player"]["ammo"],
            "alive_units": firing["units"],
            "js_errors": errors,
        }))
        return 0
    finally:
        if cdp:
            cdp.close()
        chrome.terminate()
        server.terminate()
        try:
            chrome.wait(timeout=3)
        except subprocess.TimeoutExpired:
            chrome.kill()
        try:
            server.wait(timeout=3)
        except subprocess.TimeoutExpired:
            server.kill()
        shutil.rmtree(profile, ignore_errors=True)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as e:
        print(f"SMOKE FAIL: {e}", file=sys.stderr)
        raise SystemExit(1)
