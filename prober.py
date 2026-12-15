"""
WindyDash - Active Network Probe Engine
Performs concurrent asynchronous ping, TCP, and HTTP availability and latency checks.
Caches targets in memory from SQLite for zero disk I/O during monitoring loops.
Includes standard library fallbacks if httpx is not installed.
"""
import asyncio
import os
import platform
import re
import ssl
import time
import urllib.request
from typing import Dict, Any, List, Optional, Tuple
import database

try:
    import httpx
except ImportError:
    httpx = None

try:
    from icmplib import async_ping, SocketPermissionError
except ImportError:
    async_ping = None
    SocketPermissionError = PermissionError

class NetworkMonitor:
    def __init__(self):
        self.verify_ssl = os.getenv("SYSMON_VERIFY_SSL", "true").lower() in ("1", "true", "yes")
        # Persistent async HTTP client with connection pooling
        self.http_client = httpx.AsyncClient(verify=self.verify_ssl, timeout=4.0, follow_redirects=True) if httpx else None
        self._cached_targets: List[Dict[str, Any]] = database.get_targets()

    async def close(self):
        """Cleanly close client connections on daemon shutdown."""
        if self.http_client:
            await self.http_client.aclose()

    def load_targets(self) -> List[Dict[str, Any]]:
        """
        Return targets from in-memory cache, loaded from SQLite database.
        Zero disk I/O overhead during routine probe intervals.
        """
        if not self._cached_targets:
            self._cached_targets = database.get_targets()
        return self._cached_targets

    def refresh_targets(self) -> List[Dict[str, Any]]:
        """Force refresh of in-memory target cache from SQLite database."""
        self._cached_targets = database.get_targets()
        return self._cached_targets

    async def check_ping(self, host: str) -> Tuple[bool, Optional[float], str]:
        """Async non-blocking ICMP ping probe (in-process via icmplib, subprocess fallback)."""
        if async_ping is not None:
            try:
                is_privileged = hasattr(os, "geteuid") and os.geteuid() == 0
                res = await async_ping(host, count=1, timeout=2.0, privileged=is_privileged)
                if res.is_alive:
                    return (True, float(res.avg_rtt), "OK")
                return (False, None, "Unreachable")
            except (PermissionError, SocketPermissionError):
                pass
            except Exception as e:
                return (False, None, str(e))

        start = time.monotonic()
        is_windows = platform.system() == "Windows"
        cmd = ["ping", "-n" if is_windows else "-c", "1", "-W", "2", host]
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL
            )
            await proc.wait()
            latency = (time.monotonic() - start) * 1000.0
            return (proc.returncode == 0, latency, "OK" if proc.returncode == 0 else "Unreachable")
        except Exception as e:
            return (False, None, str(e))

    async def check_tcp(self, host: str, port: int) -> Tuple[bool, Optional[float], str]:
        """Async TCP handshake probe."""
        start = time.monotonic()
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout=3.0)
            writer.close()
            await writer.wait_closed()
            latency = (time.monotonic() - start) * 1000.0
            return (True, latency, f"Port {port} Open")
        except Exception as e:
            return (False, None, str(e))

    def _sync_http_probe(self, url: str) -> Tuple[bool, float, str]:
        """Synchronous HTTP probe using urllib as fallback."""
        start = time.monotonic()
        req = urllib.request.Request(url, headers={"User-Agent": "WindyDash"})
        ctx = None if self.verify_ssl else ssl._create_unverified_context()
        with urllib.request.urlopen(req, timeout=4.0, context=ctx) as resp:
            status = resp.getcode()
            latency = (time.monotonic() - start) * 1000.0
            return (status < 400, latency, f"HTTP {status}")

    async def check_http(self, host: str) -> Tuple[bool, Optional[float], str]:
        """Async HTTP(S) request probe with urllib fallback."""
        start = time.monotonic()
        url = host if host.startswith(("http://", "https://")) else f"https://{host}"
        
        if self.http_client:
            try:
                resp = await self.http_client.get(url)
                latency = (time.monotonic() - start) * 1000.0
                return (resp.status_code < 400, latency, f"HTTP {resp.status_code}")
            except Exception as e:
                if not host.startswith(("http://", "https://")):
                    try:
                        resp = await self.http_client.get(f"http://{host}")
                        latency = (time.monotonic() - start) * 1000.0
                        return (resp.status_code < 400, latency, f"HTTP {resp.status_code}")
                    except Exception:
                        pass
                return (False, None, str(e))
        else:
            try:
                return await asyncio.to_thread(self._sync_http_probe, url)
            except Exception as e:
                return (False, None, str(e))

    async def probe_target(self, target: Dict[str, Any]) -> Dict[str, Any]:
        """Probe an individual target according to its configured method."""
        host = target.get("host", "").strip()
        method = (target.get("method") or "ping").lower()
        clean_host = re.sub(r"^https?://", "", host).split("/")[0].split(":")[0]

        success, latency, msg = False, None, "Unknown"
        if method == "ping":
            success, latency, msg = await self.check_ping(clean_host)
        elif method == "tcp":
            port = int(target.get("port") or 80)
            success, latency, msg = await self.check_tcp(clean_host, port)
        elif method == "http":
            success, latency, msg = await self.check_http(host)

        return {
            "id": str(target.get("id")),
            "name": target.get("name") or host,
            "method": method.upper(),
            "success": success,
            "latency_ms": round(latency, 1) if latency is not None else None,
            "message": msg
        }

    async def run_checks(self) -> Dict[str, Any]:
        """Run all target probes concurrently."""
        targets = self.load_targets()
        if not targets:
            return {"type": "network_targets", "results": []}

        results = await asyncio.gather(*(self.probe_target(t) for t in targets), return_exceptions=False)
        return {"type": "network_targets", "results": list(results)}
