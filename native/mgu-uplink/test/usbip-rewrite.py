#!/usr/bin/env python3
# USB/IP import proxy for vm-gadget.sh plug rndis-e0. Only the RNDIS
# control interface in GET_DESCRIPTOR(Configuration) replies changes.
import socket
import struct
import sys
import threading

FROM = bytes([9, 4, 0, 0, 1, 0x02, 0x02, 0xFF])
TO = bytes([9, 4, 0, 0, 1, 0xE0, 0x01, 0x03])
SUBMIT, UNLINK, RET_SUBMIT, RET_UNLINK = range(1, 5)


def rewrite(data):
    if len(data) < 9 or data[:2] != b"\x09\x02":
        return data
    end = min(len(data), int.from_bytes(data[2:4], "little"))
    pos = 9
    while pos + 2 <= end:
        size = data[pos]
        if size < 2 or pos + size > end:
            break
        if data.startswith(FROM, pos):
            return data[:pos] + TO + data[pos + len(FROM):]
        pos += size
    return data


def take(src, size):
    data = src.read(size)
    if len(data) != size:
        raise EOFError
    return data


def forward(src, dst, replies, pending):
    hello = take(src, 8)
    _, op, status = struct.unpack("!HHI", hello)
    dst.sendall(hello)
    if status or op != (0x0003 if replies else 0x8003):
        return
    # OP_REQ_IMPORT carries a bus ID, OP_REP_IMPORT the exported device.
    dst.sendall(take(src, 312 if replies else 32))
    while True:
        header = take(src, 48)
        cmd, seq, _, direction, ep, value, length = struct.unpack_from("!7I", header)
        # Replies omit the direction, even for an OUT transfer whose
        # actual_length is nonzero but has no payload on the return path.
        if not replies and cmd == SUBMIT:
            config = ep == 0 and header[40:44] == b"\x80\x06\x00\x02"
            pending[seq] = (direction, config)
            data = take(src, 0 if direction else length)
        elif replies and cmd == RET_SUBMIT:
            direction, config = pending.pop(seq)
            data = take(src, length if direction else 0)
            if config and value == 0:
                data = rewrite(data)
        elif not replies and cmd == UNLINK:
            pending[seq] = value
            data = b""
        elif replies and cmd == RET_UNLINK:
            target = pending.pop(seq)
            if value:  # Successful cancellation replaces the submit reply.
                pending.pop(target, None)
            data = b""
        else:
            raise ValueError(f"unexpected USB/IP command {cmd}")
        dst.sendall(header + data)


def pump(src, dst, replies, pending):
    try:
        with src.makefile("rb") as stream:
            forward(stream, dst, replies, pending)
    except (OSError, EOFError):
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def main():
    port = int(sys.argv[1])
    ls = socket.socket()
    ls.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    ls.bind(("127.0.0.1", port))
    ls.listen()
    while True:
        c, _ = ls.accept()
        s = socket.create_connection(("127.0.0.1", 3240))
        for sock in (c, s):
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        pending = {}
        threading.Thread(target=pump, args=(c, s, False, pending), daemon=True).start()
        threading.Thread(target=pump, args=(s, c, True, pending), daemon=True).start()


if __name__ == "__main__":
    main()
