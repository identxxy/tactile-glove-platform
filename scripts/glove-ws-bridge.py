#!/usr/bin/env python3
"""Serial <-> WebSocket bridge for browsers without Web Serial (e.g. Firefox).

Opens the glove serial port on each WebSocket connection and forwards raw
bytes both ways. The web UI connects to ws://127.0.0.1:8765 and parses the
same A5 5A frame stream it would read from Web Serial.

Usage:
    python3 glove-ws-bridge.py [--port /dev/ttyACM0] [--baud 115200] [--ws-port 8765]
"""
import argparse
import asyncio
import json

import serial
from websockets.asyncio.server import serve


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", default="/dev/ttyACM0")
    parser.add_argument("--baud", type=int, default=115200)
    parser.add_argument("--ws-port", type=int, default=8765)
    return parser.parse_args()


ARGS = parse_args()


async def handler(ws):
    peer = ws.remote_address
    try:
        ser = serial.Serial(ARGS.port, ARGS.baud, timeout=0.02, exclusive=True)
        try:
            ser.dtr = True
            ser.rts = True
        except OSError:
            pass  # ptys and some CDC stacks reject modem-control ioctls
    except Exception as error:  # permission denied, busy, unplugged...
        print(f"[bridge] {peer} serial open failed: {error}", flush=True)
        await ws.send(json.dumps({"error": f"无法打开 {ARGS.port}: {error}"}))
        await ws.close()
        return

    print(f"[bridge] {peer} connected, streaming {ARGS.port} @ {ARGS.baud}", flush=True)
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()

    async def serial_to_ws():
        try:
            while not stop.is_set():
                data = await loop.run_in_executor(None, ser.read, 4096)
                if data:
                    await ws.send(data)
        except Exception:
            pass

    reader_task = asyncio.create_task(serial_to_ws())
    try:
        async for message in ws:
            if isinstance(message, (bytes, bytearray)):
                ser.write(message)
    except Exception:
        pass
    finally:
        stop.set()
        reader_task.cancel()
        try:
            ser.close()
        except Exception:
            pass
        print(f"[bridge] {peer} disconnected", flush=True)


async def main():
    async with serve(handler, "127.0.0.1", ARGS.ws_port, max_size=None):
        print(f"[bridge] ready on ws://127.0.0.1:{ARGS.ws_port} -> {ARGS.port} @ {ARGS.baud}", flush=True)
        await asyncio.Future()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
