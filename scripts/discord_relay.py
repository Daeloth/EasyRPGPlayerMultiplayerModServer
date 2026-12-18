#!/usr/bin/env python3
"""Standalone relay that forwards global chat messages from the game server
to a Discord webhook.

Discord may be blocked where the game server runs, so the backend sends every
global chat message over plain TCP to this script instead of calling Discord
directly. Run this script on a server that CAN reach Discord
(for example with an outbound proxy) and point the backend's
`server.chatRelayHost` / `server.chatRelayPort` at it.

Wire protocol (same as backend/server/chat-relay.js):
    each message is one frame:
        [4 bytes: uint32 big-endian content length][content: UTF-8 bytes]

Every received frame is posted to the Discord webhook as a regular text
message: {"content": <content>}. HTTP 429 rate limits are retried using the
delay Discord reports. Standard library only - no dependencies.

Usage:
    python3 discord_relay.py --webhook-url https://discord.com/api/webhooks/...
    DISCORD_WEBHOOK_URL=... python3 discord_relay.py --host 0.0.0.0 --port 25000

Security note: the relay accepts any TCP connection that can reach it and
posts arbitrary content to your webhook. Bind it to a private interface,
restrict it with a firewall (or run it behind a VPN/tunnel) so that only the
game server can connect.
"""

import argparse
import asyncio
import json
import logging
import os
import sys
import urllib.error
import urllib.request

log = logging.getLogger("discord-relay")

LENGTH_PREFIX_BYTES = 4
MAX_FRAME_BYTES = 65536
MAX_DELIVERY_RETRIES = 3
CONNECT_TIMEOUT_SECONDS = 10
REQUEST_TIMEOUT_SECONDS = 15
# Discord sits behind Cloudflare, which answers 403 to requests that use the
# default "Python-urllib" User-Agent, so identify ourselves explicitly.
USER_AGENT = "discord-chat-relay/1.0"


async def post_to_webhook(webhook_url: str, content: str) -> None:
    """Posts one message to the Discord webhook, retrying on HTTP 429."""
    payload = json.dumps({"content": content}).encode("utf-8")
    retries = 0
    while True:
        request = urllib.request.Request(
            webhook_url,
            data=payload,
            headers={"Content-Type": "application/json", "User-Agent": USER_AGENT},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
                response.read()
                log.info("Posted message to Discord (%d chars)", len(content))
                return
        except urllib.error.HTTPError as error:
            body = _read_error_body(error)
            if error.code == 429 and retries < MAX_DELIVERY_RETRIES:
                retries += 1
                delay = _retry_after_seconds(body, error.headers)
                log.warning("Discord rate limited us, retrying in %.1fs", delay)
                await asyncio.sleep(delay)
                continue
            # Log Discord's error message - it says things like
            # "Invalid Webhook Token" or a Cloudflare block reason.
            log.error(
                "Discord webhook responded with status %d: %s",
                error.code,
                _summarize(body) or error.reason,
            )
            return
        except (urllib.error.URLError, OSError) as error:
            log.error("Discord webhook request failed: %s", error)
            return


def _read_error_body(error: urllib.error.HTTPError) -> str:
    try:
        return error.read().decode("utf-8", errors="replace")
    except OSError:
        return ""


def _summarize(body: str, limit: int = 500) -> str:
    body = body.strip()
    if len(body) > limit:
        return body[:limit] + "..."
    return body


def _retry_after_seconds(body: str, headers) -> float:
    try:
        parsed = json.loads(body)
        retry_after = parsed.get("retry_after")
        if isinstance(retry_after, (int, float)) and retry_after > 0:
            return min(retry_after, REQUEST_TIMEOUT_SECONDS)
    except (ValueError, AttributeError):
        pass
    header = headers.get("Retry-After") if headers is not None else None
    try:
        if header is not None:
            seconds = float(header)
            if seconds > 0:
                return min(seconds, REQUEST_TIMEOUT_SECONDS)
    except ValueError:
        pass
    return 1.0


async def read_frames(reader: asyncio.StreamReader, peer: str, webhook_url: str) -> None:
    """Reads length-prefixed frames from one client and forwards them to Discord."""
    log.info("Game server connected from %s", peer)
    try:
        while True:
            header = await reader.readexactly(LENGTH_PREFIX_BYTES)
            length = int.from_bytes(header, "big")
            if length == 0 or length > MAX_FRAME_BYTES:
                log.warning("Client sent an invalid frame length (%d), dropping connection", length)
                return
            body = await reader.readexactly(length)
            content = body.decode("utf-8", errors="replace")
            if not content.strip():
                continue
            # Discord webhooks accept a few requests per two seconds; the game
            # server is rate limited anyway, but serialize + delay for safety.
            await post_to_webhook(webhook_url, content)
    except asyncio.IncompleteReadError:
        log.info("Game server %s disconnected", peer)
    except asyncio.CancelledError:
        raise
    except Exception:  # noqa: BLE001 - keep serving other clients
        log.exception("Unexpected error while serving %s", peer)
    finally:
        log.info("Game server %s connection closed", peer)


async def handle_client(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    webhook_url: str,
) -> None:
    peer = str(writer.get_extra_info("peername"))
    try:
        await read_frames(reader, peer, webhook_url)
    finally:
        writer.close()
        try:
            await writer.wait_closed()
        except OSError:
            pass


async def run(host: str, port: int, webhook_url: str) -> None:
    async def client_handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        await handle_client(reader, writer, webhook_url)

    server = await asyncio.start_server(
        client_handler,
        host,
        port,
        limit=MAX_FRAME_BYTES + LENGTH_PREFIX_BYTES,
    )
    addresses = ", ".join(str(sock.getsockname()) for sock in server.sockets)
    log.info("Listening on %s, forwarding to Discord webhook", addresses)
    async with server:
        await server.serve_forever()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--webhook-url",
        default=os.environ.get("DISCORD_WEBHOOK_URL", ""),
        help="Discord webhook URL (default: DISCORD_WEBHOOK_URL environment variable)",
    )
    parser.add_argument("--host", default="0.0.0.0", help="address to listen on (default: 0.0.0.0)")
    parser.add_argument("--port", type=int, default=25000, help="port to listen on (default: 25000)")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    args = parse_args(argv)
    if not args.webhook_url:
        log.error("No webhook URL: pass --webhook-url or set DISCORD_WEBHOOK_URL")
        return 2
    if not 0 < args.port <= 65535:
        log.error("Invalid port: %d", args.port)
        return 2

    try:
        asyncio.run(run(args.host, args.port, args.webhook_url))
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())