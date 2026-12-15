"""
WindyDash - Network Diagnostics & Benchmarks
Implements live streaming NDJSON diagnostics:
- Streaming Traceroute
- CIDR Subnet Ping Sweep
- DNS Record Resolver (A, AAAA, CNAME, PTR)
- Port Reachability Checker (TCP handshake)
- Cloudflare Bandwidth & Latency Benchmark
- Host Network Snapshot
"""
import asyncio
import ipaddress
import itertools
import json
import os
import platform
import re
import shutil
import socket
import time
import ipaddress
import itertools
import json
from typing import AsyncGenerator
from icmplib import async_multiping, SocketPermissionError
import urllib.request
from typing import AsyncGenerator, Dict, Any, List, Optional, Tuple

try:
    import httpx
except ImportError:
    httpx = None

# Pre-allocated 64KB static payload buffer to eliminate CPU entropy burn during speedtests
STATIC_CHUNK_64K = b"0" * 65536

def get_default_gateway_and_iface() -> Tuple[str, str]:
    """Extract default IPv4 gateway and interface from /proc/net/route."""
    try:
        with open("/proc/net/route") as f:
            for line in f.readlines()[1:]:
                fields = line.strip().split()
                if len(fields) >= 3 and fields[1] == "00000000":
                    iface = fields[0]
                    gw_hex = fields[2]
                    gw_ip = socket.inet_ntoa(bytes.fromhex(gw_hex)[::-1])
                    return gw_ip, iface
    except Exception:
        pass
    return "Unknown", "Unknown"

def get_dns_resolvers() -> str:
    """Read primary DNS nameservers from /etc/resolv.conf."""
    resolvers = []
    try:
        with open("/etc/resolv.conf") as f:
            for line in f:
                line = line.strip()
                if line.startswith("nameserver"):
                    parts = line.split()
                    if len(parts) > 1:
                        resolvers.append(parts[1])
    except Exception:
        pass
    return ", ".join(resolvers[:2]) if resolvers else "Unknown"

async def compute_device_status(http_client: Any) -> Dict[str, Any]:
    """Compute local IP, gateway, DNS, and external public IP."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        local_ip = s.getsockname()[0]
    except Exception:
        local_ip = "Unknown"
    finally:
        s.close()

    gateway, active_iface = get_default_gateway_and_iface()
    dns_servers = get_dns_resolvers()

    public_ip = "Unknown"
    try:
        if http_client:
            resp = await http_client.get("https://api.ipify.org", timeout=2.5)
            if resp.status_code == 200:
                public_ip = resp.text.strip()
        else:
            def fetch_ip():
                req = urllib.request.Request("https://api.ipify.org", headers={"User-Agent": "WindyDash"})
                with urllib.request.urlopen(req, timeout=2.5) as r:
                    return r.read().decode("utf-8").strip()
            public_ip = await asyncio.to_thread(fetch_ip)
    except Exception:
        pass

    return {
        "hostname": socket.gethostname(),
        "local_ip": local_ip,
        "public_ip": public_ip,
        "gateway": gateway,
        "interface": active_iface,
        "dns": dns_servers
    }

async def stream_traceroute(clean_host: str) -> AsyncGenerator[str, None]:
    """Execute traceroute and stream output line by line."""
    if not clean_host:
        yield json.dumps({"type": "error", "text": "Host or IP address is required."}) + "\n"
        return

    if platform.system() == "Windows":
        cmd = ["tracert", "-d", "-h", "15", clean_host]
    elif shutil.which("traceroute"):
        cmd = ["traceroute", "-n", "-m", "15", clean_host]
    elif shutil.which("tracepath"):
        cmd = ["tracepath", "-n", "-m", "15", clean_host]
    else:
        yield json.dumps({"type": "error", "text": "Neither 'traceroute' nor 'tracepath' is installed. Run: sudo apt install traceroute"}) + "\n"
        return

    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT
        )
        while True:
            line = await proc.stdout.readline()
            if not line:
                break
            text = line.decode("utf-8", errors="ignore").strip()
            if text:
                yield json.dumps({"type": "line", "text": text}) + "\n"
        yield json.dumps({"type": "done"}) + "\n"
    except asyncio.CancelledError:
        if proc:
            try:
                proc.kill()
            except Exception:
                pass
        raise
    except Exception as e:
        yield json.dumps({"type": "error", "text": str(e)}) + "\n"

# Ports commonly reachable or actively rejecting (RST) on Windows/Linux hosts
PROBE_PORTS = (445, 135, 3389, 80, 22)

async def _tcp_probe_host(ip: str, sem: asyncio.Semaphore, timeout: float = 0.2) -> str | None:
    """Return IP if any probed port connects or actively refuses (TCP RST)."""
    async with sem:
        for port in PROBE_PORTS:
            try:
                conn = asyncio.open_connection(ip, port)
                _, writer = await asyncio.wait_for(conn, timeout=timeout)
                writer.close()
                await writer.wait_closed()
                return ip
            except ConnectionRefusedError:
                # Host OS responded with TCP RST -> definitely alive
                return ip
            except (asyncio.TimeoutError, OSError):
                # Filtered/dropped or unreachable -> try next port
                continue
    return None

async def stream_discovery(subnet: str) -> AsyncGenerator[str, None]:
    """Scan a subnet (up to /16) using async ICMP with a TCP probe fallback."""
    try:
        net = ipaddress.ip_network(subnet, strict=False)
        if net.num_addresses > 65536:
            yield json.dumps({"type": "error", "text": "Subnet too large (max /16)."}) + "\n"
            return
    except Exception as e:
        yield json.dumps({"type": "error", "text": f"Invalid CIDR subnet: {e}"}) + "\n"
        return

    yield json.dumps({"type": "line", "text": f"Sweeping {subnet} ({net.num_addresses} hosts)..."}) + "\n"

    batch_size = 256
    host_iter = (str(ip) for ip in net.hosts())
    # Cap concurrent sockets well below OS ulimit (typically 1024)
    tcp_sem = asyncio.Semaphore(256)
    scanned = 0
    total_hosts = max(net.num_addresses - 2, 1) if net.num_addresses > 2 else net.num_addresses
    tcp_tasks: list[asyncio.Task] = []

    is_privileged = hasattr(os, "geteuid") and os.geteuid() == 0
    icmp_available = True

    try:
        while batch := list(itertools.islice(host_iter, batch_size)):
            # Stage 1: Fast ICMP sweep (skip to TCP fallback if unprivileged ICMP is blocked)
            dead_or_filtered = []
            if icmp_available:
                try:
                    icmp_results = await async_multiping(
                        batch,
                        count=1,
                        timeout=0.3,
                        concurrent_tasks=256,
                        privileged=is_privileged,
                    )
                    for host in icmp_results:
                        if host.is_alive:
                            yield json.dumps({"type": "host", "ip": host.address, "method": "icmp"}) + "\n"
                        else:
                            dead_or_filtered.append(host.address)
                except (PermissionError, SocketPermissionError):
                    icmp_available = False
                    dead_or_filtered = batch
                    yield json.dumps({"type": "line", "text": "ICMP unavailable without ping_group_range; falling back to TCP probe..."}) + "\n"
            else:
                dead_or_filtered = batch

            # Stage 2: TCP probe fallback only for hosts that didn't reply to ICMP
            if dead_or_filtered:
                tcp_tasks = [
                    asyncio.create_task(_tcp_probe_host(ip, tcp_sem))
                    for ip in dead_or_filtered
                ]
                for future in asyncio.as_completed(tcp_tasks):
                    alive_ip = await future
                    if alive_ip:
                        yield json.dumps({"type": "host", "ip": alive_ip, "method": "tcp"}) + "\n"

            scanned += len(batch)
            if total_hosts > batch_size and (scanned % (batch_size * 4) == 0 or scanned >= total_hosts):
                yield json.dumps({"type": "line", "text": f"Progress: {min(scanned, total_hosts)}/{total_hosts} hosts checked..."}) + "\n"

        yield json.dumps({"type": "done"}) + "\n"

    except PermissionError:
        yield json.dumps({"type": "error", "text": "ICMP socket permission denied. Check net.ipv4.ping_group_range."}) + "\n"
    except asyncio.CancelledError:
        for t in tcp_tasks:
            if not t.done():
                t.cancel()
        if tcp_tasks:
            await asyncio.gather(*tcp_tasks, return_exceptions=True)
        raise
    except Exception as e:
        yield json.dumps({"type": "error", "text": str(e)}) + "\n"

async def stream_dns_lookup(domain: str) -> AsyncGenerator[str, None]:
    """Live DNS record resolver without external dependencies."""
    clean_domain = domain.strip().lower()
    clean_domain = re.sub(r"^https?://", "", clean_domain).split("/")[0].split(":")[0]

    if not clean_domain:
        yield json.dumps({"type": "error", "text": "Domain name or hostname is required."}) + "\n"
        return

    yield json.dumps({"type": "line", "text": f"Querying DNS records for '{clean_domain}'..."}) + "\n"

    def resolve():
        records = []
        try:
            addr_info = socket.getaddrinfo(clean_domain, None)
            for r in addr_info:
                fam, _, _, _, sockaddr = r
                ip = sockaddr[0]
                rtype = "AAAA (IPv6)" if fam == socket.AF_INET6 else "A (IPv4)"
                records.append((rtype, ip))
        except Exception:
            pass

        try:
            fqdn = socket.getfqdn(clean_domain)
            if fqdn and fqdn != clean_domain:
                records.append(("FQDN / Alias", fqdn))
        except Exception:
            pass

        try:
            rev = socket.gethostbyaddr(clean_domain)
            if rev and rev[0]:
                records.append(("PTR (Reverse)", rev[0]))
        except Exception:
            pass

        return list(dict.fromkeys(records))

    try:
        results = await asyncio.to_thread(resolve)
        if not results:
            yield json.dumps({"type": "error", "text": f"Could not resolve any DNS records for '{clean_domain}'."}) + "\n"
        else:
            for rtype, val in results:
                yield json.dumps({"type": "dns_record", "rtype": rtype, "value": val, "text": f"[{rtype}] {val}"}) + "\n"
        yield json.dumps({"type": "done"}) + "\n"
    except Exception as e:
        yield json.dumps({"type": "error", "text": str(e)}) + "\n"

COMMON_TCP_PORTS: Dict[int, str] = {
    21: "FTP", 22: "SSH", 23: "Telnet", 25: "SMTP", 53: "DNS", 80: "HTTP",
    110: "POP3", 111: "RPCBind", 135: "MSRPC", 139: "NetBIOS", 143: "IMAP",
    443: "HTTPS", 445: "SMB", 465: "SMTPS", 587: "SMTP-Sub", 631: "IPP",
    993: "IMAPS", 995: "POP3S", 1433: "MSSQL", 1521: "Oracle", 1883: "MQTT",
    2049: "NFS", 2375: "Docker", 2376: "Docker-TLS", 3000: "Dev/Grafana",
    3306: "MySQL", 3389: "RDP", 4242: "WindyDash", 5000: "HTTP-Alt",
    5432: "PostgreSQL", 5672: "AMQP", 5900: "VNC", 6379: "Redis",
    6443: "K8s-API", 8000: "HTTP-Alt", 8080: "HTTP-Proxy", 8443: "HTTPS-Alt",
    8888: "HTTP-Alt", 9000: "Portainer/PHP", 9090: "Prometheus",
    9200: "Elasticsearch", 11211: "Memcached", 27017: "MongoDB",
}

def _get_service_name(port: int) -> str:
    if port in COMMON_TCP_PORTS:
        return COMMON_TCP_PORTS[port]
    try:
        return socket.getservbyport(port, "tcp").upper()
    except OSError:
        return "unknown"

def _parse_port_spec(port_spec: str) -> List[int]:
    spec = (port_spec or "").strip().lower()
    if spec == "common":
        return list(COMMON_TCP_PORTS.keys())
    if spec in ("well-known", "1-1024"):
        return list(range(1, 1025))
    if spec in ("all", "1-65535"):
        return list(range(1, 65536))

    ports: List[int] = []
    seen = set()
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            bounds = part.split("-", 1)
            start_p, end_p = int(bounds[0].strip()), int(bounds[1].strip())
            if start_p < 1 or end_p > 65535 or start_p > end_p:
                raise ValueError(f"Invalid port range: {part}")
            for p in range(start_p, end_p + 1):
                if p not in seen:
                    seen.add(p)
                    ports.append(p)
        else:
            p = int(part)
            if p < 1 or p > 65535:
                raise ValueError(f"Port out of range (1-65535): {p}")
            if p not in seen:
                seen.add(p)
                ports.append(p)
    return ports

async def _probe_single_tcp_port(ip: str, port: int, sem: asyncio.Semaphore, timeout: float) -> Optional[Tuple[int, float]]:
    async with sem:
        start = time.monotonic()
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection(ip, port), timeout=timeout)
            latency = (time.monotonic() - start) * 1000.0
            writer.close()
            await writer.wait_closed()
            return (port, latency)
        except Exception:
            return None

async def stream_port_check(host: str, port_spec: Any) -> AsyncGenerator[str, None]:
    """Non-blocking TCP port checker and multi-port discovery scanner."""
    clean_host = (host or "").strip()
    clean_host = re.sub(r"^https?://", "", clean_host).split("/")[0].split(":")[0]

    if not clean_host:
        yield json.dumps({"type": "error", "text": "Valid Host or IP is required."}) + "\n"
        return

    try:
        ports = _parse_port_spec(str(port_spec))
        if not ports:
            raise ValueError("No valid ports specified.")
    except Exception as e:
        yield json.dumps({"type": "error", "text": f"Invalid port specification: {e}"}) + "\n"
        return

    # Single-port mode (preserves detailed open/timeout/closed output)
    if len(ports) == 1:
        port = ports[0]
        svc = _get_service_name(port)
        yield json.dumps({"type": "line", "text": f"Checking TCP port {port} ({svc}) on {clean_host}..."}) + "\n"
        start = time.monotonic()
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection(clean_host, port), timeout=3.5)
            latency = (time.monotonic() - start) * 1000.0
            writer.close()
            await writer.wait_closed()
            yield json.dumps({
                "type": "port_result",
                "open": True,
                "port": port,
                "host": clean_host,
                "latency_ms": round(latency, 1),
                "text": f"Port {port} ({svc}) is OPEN (Handshake: {latency:.1f} ms)"
            }) + "\n"
        except asyncio.TimeoutError:
            yield json.dumps({
                "type": "port_result",
                "open": False,
                "port": port,
                "host": clean_host,
                "text": f"Port {port} ({svc}) TIMED OUT after 3.5s (filtered or firewall blocked)"
            }) + "\n"
        except Exception as e:
            yield json.dumps({
                "type": "port_result",
                "open": False,
                "port": port,
                "host": clean_host,
                "text": f"Port {port} ({svc}) is CLOSED or UNREACHABLE: {e}"
            }) + "\n"
        yield json.dumps({"type": "done"}) + "\n"
        return

    # Multi-port discovery mode
    try:
        addr_info = await asyncio.to_thread(socket.getaddrinfo, clean_host, None, type=socket.SOCK_STREAM)
        target_ip = addr_info[0][4][0]
    except Exception as e:
        yield json.dumps({"type": "error", "text": f"Could not resolve '{clean_host}': {e}"}) + "\n"
        return

    total = len(ports)
    timeout = 0.25 if total > 1024 else 0.4
    yield json.dumps({"type": "line", "text": f"Scanning {total} TCP ports on {clean_host} ({target_ip})..."}) + "\n"

    sem = asyncio.Semaphore(256)
    batch_size = 512
    open_count = 0
    scanned = 0
    tasks: List[asyncio.Task] = []

    try:
        for i in range(0, total, batch_size):
            batch = ports[i:i + batch_size]
            tasks = [
                asyncio.create_task(_probe_single_tcp_port(target_ip, p, sem, timeout))
                for p in batch
            ]
            for fut in asyncio.as_completed(tasks):
                res = await fut
                if res is not None:
                    port, latency = res
                    open_count += 1
                    svc = _get_service_name(port)
                    yield json.dumps({
                        "type": "port_result",
                        "open": True,
                        "port": port,
                        "service": svc,
                        "host": clean_host,
                        "latency_ms": round(latency, 1),
                        "text": f"Port {port}/tcp ({svc}) OPEN ({latency:.1f} ms)"
                    }) + "\n"
            scanned += len(batch)
            if total > 1024 and (scanned % 2048 == 0 or scanned >= total):
                yield json.dumps({"type": "line", "text": f"Progress: {scanned}/{total} ports scanned ({open_count} open)..."}) + "\n"

        yield json.dumps({"type": "line", "text": f"Discovery complete: {open_count} open port(s) found out of {total} scanned."}) + "\n"
        yield json.dumps({"type": "done"}) + "\n"
    except asyncio.CancelledError:
        for t in tasks:
            if not t.done():
                t.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        raise
    except Exception as e:
        yield json.dumps({"type": "error", "text": str(e)}) + "\n"

async def stream_speedtest(http_client: Any) -> AsyncGenerator[str, None]:
    """Benchmark network latency, download, and upload speeds against Cloudflare."""
    host = "speed.cloudflare.com"
    yield json.dumps({"type": "line", "text": f"Connecting to {host}..."}) + "\n"

    try:
        # 1. Latency Measurement (TCP handshake)
        yield json.dumps({"type": "line", "text": "Measuring latency..."}) + "\n"
        pings = []
        for _ in range(4):
            start = time.monotonic()
            try:
                _, w = await asyncio.wait_for(asyncio.open_connection(host, 443), timeout=2.0)
                pings.append((time.monotonic() - start) * 1000.0)
                w.close()
                await w.wait_closed()
            except Exception:
                pass

        ping_ms = sum(pings) / len(pings) if pings else 0.0
        yield json.dumps({"type": "ping", "ping_ms": ping_ms, "text": f"Ping: {ping_ms:.1f} ms"}) + "\n"

        # 2. Download Throughput (50MB payload)
        yield json.dumps({"type": "line", "text": "Testing download throughput..."}) + "\n"
        dl_bytes = 50_000_000
        start = time.monotonic()
        received = 0

        if http_client:
            async with http_client.stream("GET", f"https://{host}/__down?bytes={dl_bytes}") as resp:
                async for chunk in resp.aiter_bytes(65536):
                    received += len(chunk)
                    elapsed = time.monotonic() - start
                    if elapsed > 0.15:
                        mbps = (received * 8.0) / elapsed / 1_000_000.0
                        yield json.dumps({"type": "progress", "dir": "down", "mbps": mbps}) + "\n"
        else:
            def fetch_stream():
                nonlocal received
                req = urllib.request.Request(f"https://{host}/__down?bytes={dl_bytes}")
                with urllib.request.urlopen(req, timeout=10.0) as resp:
                    while True:
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        received += len(chunk)

            await asyncio.to_thread(fetch_stream)

        dl_time = time.monotonic() - start
        dl_mbps = (received * 8.0) / dl_time / 1_000_000.0 if dl_time > 0 else 0.0
        yield json.dumps({"type": "result", "dir": "down", "mbps": dl_mbps, "text": f"Download: {dl_mbps:.1f} Mbps"}) + "\n"

        # 3. Upload Throughput (20MB payload using zero-CPU static chunks)
        yield json.dumps({"type": "line", "text": "Testing upload throughput..."}) + "\n"
        ul_bytes = 20_000_000
        start = time.monotonic()
        sent = 0

        async def ul_gen():
            nonlocal sent
            chunk_len = len(STATIC_CHUNK_64K)
            while sent < ul_bytes:
                yield STATIC_CHUNK_64K
                sent += chunk_len

        if http_client:
            await http_client.post(f"https://{host}/__up", content=ul_gen())
        else:
            def upload_post():
                req = urllib.request.Request(
                    f"https://{host}/__up",
                    data=STATIC_CHUNK_64K * (ul_bytes // len(STATIC_CHUNK_64K)),
                    method="POST"
                )
                with urllib.request.urlopen(req, timeout=10.0) as resp:
                    pass
            await asyncio.to_thread(upload_post)

        ul_time = time.monotonic() - start
        ul_mbps = (ul_bytes * 8.0) / ul_time / 1_000_000.0 if ul_time > 0 else 0.0
        yield json.dumps({"type": "result", "dir": "up", "mbps": ul_mbps, "text": f"Upload: {ul_mbps:.1f} Mbps"}) + "\n"

        yield json.dumps({"type": "done", "text": "Speedtest complete."}) + "\n"

    except Exception as e:
        yield json.dumps({"type": "error", "text": str(e)}) + "\n"
