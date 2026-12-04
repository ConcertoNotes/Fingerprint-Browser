#!/usr/bin/env python3
"""Probe an installed Chrome using the production native launcher, without CDP/login.

Only a temporary profile and loopback servers are used. The browser may briefly
show a local test window; no real account, personal profile, or remote page is read.
Usage: python scripts/smoke_native_chrome.py --chrome /path/to/chrome
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import contextlib
import json
import re
import tempfile
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from camoufox_pm.core.isolation import BUILTIN_POLICY
from camoufox_pm.core.kernels import KernelInfo, launch_external_kernel, resolve_executable_path


async def probe(executable: Path) -> None:
    loop = asyncio.get_running_loop()
    report = loop.create_future()
    direct_requests: list[str] = []
    proxy_requests: list[dict[str, str]] = []
    tasks: set[asyncio.Task] = set()
    expected_auth = "Basic " + base64.b64encode(b"smoke:local-only").decode()

    async def respond(writer, status: str, body: bytes, content_type="text/html"):
        writer.write(
            f"HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\n"
            f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode()
            + body
        )
        await writer.drain()

    async def serve(reader, writer, *, is_proxy):
        task = asyncio.current_task()
        tasks.add(task)
        try:
            raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 10)
            lines = raw.decode("latin-1").split("\r\n")
            method, target, _ = lines[0].split(" ", 2)
            headers = {
                k.lower(): v.strip()
                for line in lines[1:]
                if ":" in line
                for k, v in [line.split(":", 1)]
            }
            if not is_proxy:
                direct_requests.append(target)
                await respond(writer, "500 Direct Route Forbidden", b"Unexpected direct request")
                return
            if headers.get("proxy-authorization") != expected_auth:
                raise AssertionError("Production auth relay did not supply proxy credentials")
            parsed = urlsplit(target)
            # Never forward Chrome background traffic to the internet.
            if parsed.hostname != "127.0.0.1" or parsed.port != origin_port:
                await respond(writer, "502 Test Proxy Is Local Only", b"")
                return
            proxy_requests.append(headers)
            if method == "POST" and parsed.path == "/report":
                body = await reader.readexactly(int(headers.get("content-length", "0")))
                data = json.loads(body)
                if not report.done():
                    report.set_result(data)
                await respond(writer, "200 OK", b"ok", "text/plain")
                return
            html = b"""<!doctype html><title>Prism native compatibility test</title>
<p>Local browser compatibility test. No account login is performed.</p>
<script>
(async () => {
  const hints = navigator.userAgentData
    ? await navigator.userAgentData.getHighEntropyValues(['uaFullVersion']) : null;
  await fetch('/report', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ua: navigator.userAgent, hints, webdriver: navigator.webdriver,
      hardwareConcurrency: navigator.hardwareConcurrency, language: navigator.language,
      hasPrismDesktop: typeof window.prismDesktop !== 'undefined'})});
})().catch(error => fetch('/report', {method: 'POST', body: JSON.stringify({error: String(error)})}));
</script>"""
            await respond(writer, "200 OK", html)
        except (OSError, asyncio.IncompleteReadError, asyncio.TimeoutError):
            pass
        except Exception as exc:
            if not report.done():
                report.set_exception(exc)
        finally:
            writer.close()
            with contextlib.suppress(OSError):
                await writer.wait_closed()
            tasks.discard(task)

    origin = await asyncio.start_server(lambda r, w: serve(r, w, is_proxy=False), "127.0.0.1", 0)
    origin_port = origin.sockets[0].getsockname()[1]
    proxy = await asyncio.start_server(lambda r, w: serve(r, w, is_proxy=True), "127.0.0.1", 0)
    proxy_port = proxy.sockets[0].getsockname()[1]
    process = None
    exit_task = None
    native_spawn = asyncio.create_subprocess_exec

    async def spawn_with_diagnostics(*args, **kwargs):
        # Keep production flags/env intact, but expose child startup errors in this test.
        kwargs["stderr"] = None
        return await native_spawn(*args, **kwargs)

    try:
        with tempfile.TemporaryDirectory(prefix="prism-native-chrome-smoke-") as temp:
            profile = Path(temp).resolve()
            # Verify the exact generated target before TemporaryDirectory removes it.
            assert profile.parent == Path(tempfile.gettempdir()).resolve()
            assert profile.name.startswith("prism-native-chrome-smoke-")
            print(f"Temporary test profile (removed after browser exits): {profile}", flush=True)
            kernel = KernelInfo(
                id="smoke:native-chrome",
                name="Native Chrome smoke",
                family="chromium",
                brand="chrome",
                version="unknown",
                launch_mode="external",
                source="custom",
                executable_path=str(executable),
            )
            payload = {
                "proxy": {
                    "host": "127.0.0.1",
                    "port": proxy_port,
                    "username": "smoke",
                    "password": "local-only",
                },
                "startup_urls": [f"http://127.0.0.1:{origin_port}/probe"],
                "isolation": {
                    "timezone": "Etc/GMT+12",
                    "languages": ["zz-XX"],
                    "pinned_fingerprint": {
                        "user_agent": "Chrome/999.0.0.0",
                        "hardware_concurrency": 9999,
                    },
                },
            }
            try:
                with patch("asyncio.create_subprocess_exec", spawn_with_diagnostics):
                    process = await launch_external_kernel(
                        profile_id="native-smoke",
                        profile_dir=profile,
                        kernel=kernel,
                        payload=payload,
                        policy=BUILTIN_POLICY,
                    )
                exit_task = asyncio.create_task(process.wait())
                done, _ = await asyncio.wait(
                    [report, exit_task], timeout=40, return_when=asyncio.FIRST_COMPLETED
                )
                if report not in done:
                    raise RuntimeError(
                        f"Chrome did not report: exit={process.process.returncode}; "
                        f"proxied_requests={len(proxy_requests)}; direct_requests={direct_requests}"
                    )
                observed = report.result()
                assert not observed.get("error"), observed
                assert "Chrome/" in observed["ua"] and "Chrome/999." not in observed["ua"], observed
                assert observed["webdriver"] is False, observed
                assert observed["hardwareConcurrency"] != 9999, observed
                assert observed["language"] != "zz-XX", observed
                assert observed["hasPrismDesktop"] is False, observed
                hints = observed.get("hints")
                assert hints and hints.get("uaFullVersion"), observed
                major = re.search(r"Chrome/(\d+)\.", observed["ua"]).group(1)
                assert hints["uaFullVersion"].split(".")[0] == major, observed
                assert proxy_requests and not direct_requests, direct_requests
                assert all(h.get("user-agent") == observed["ua"] for h in proxy_requests)
                print("NATIVE_CHROME_SMOKE_PASS " + json.dumps(observed, ensure_ascii=False))
            finally:
                if process is not None:
                    await process.close()
                if exit_task is not None:
                    exit_task.cancel()
                    await asyncio.gather(exit_task, return_exceptions=True)
                if not report.done():
                    report.cancel()
    finally:
        origin.close()
        proxy.close()
        await origin.wait_closed()
        await proxy.wait_closed()
        for task in list(tasks):
            task.cancel()
        if tasks:
            await asyncio.gather(*list(tasks), return_exceptions=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chrome", required=True, help="Installed Chrome executable or .app path")
    args = parser.parse_args()
    executable = resolve_executable_path(args.chrome, family_hint="chromium")
    if not executable.is_file():
        parser.error("Chrome executable does not exist")
    asyncio.run(probe(executable))


if __name__ == "__main__":
    main()
