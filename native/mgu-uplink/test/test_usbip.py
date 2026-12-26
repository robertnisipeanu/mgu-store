import importlib.util
import io
from pathlib import Path
import struct
import subprocess
import tempfile
import unittest
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location("proxy", Path(__file__).with_name("usbip-rewrite.py"))
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class SplitStream(io.BytesIO):
    def readinto(self, buf):
        return super().readinto(memoryview(buf)[:3])


class ProxyTest(unittest.TestCase):
    def transfer(self, replies, payload, expected):
        hello = struct.pack("!HHI", 0x111, 3 if replies else 0x8003, 0)
        hello += bytes(312 if replies else 32)
        src = io.BufferedReader(SplitStream(hello + payload))
        dst = bytearray()

        with self.assertRaises(EOFError):
            proxy.forward(src, Mock(sendall=dst.extend), replies, self.pending)
        self.assertEqual(bytes(dst), hello + expected)

    def test_fragmented_config_and_out_of_order_bulk(self):
        self.pending = {}
        original = bytes.fromhex("09 04 00 00 01 02 02 ff 00")
        android = bytes.fromhex("09 04 00 00 01 e0 01 03 00")
        # A class-specific descriptor embeds the same bytes as the interface.
        prefix = bytes.fromhex("09 02 1d 00 01 01 00 80 32 0b 24") + original
        config = prefix + original

        def submit(seq, direction, ep, setup=bytes(8)):
            return struct.pack("!10I8s", 1, seq, 1, direction, ep, 0, len(config), 0, 0, 0, setup)

        setup = bytes.fromhex("80 06 00 02 00 00 1d 00")
        requests = (submit(1, 1, 0, setup) + submit(2, 1, 1) + submit(3, 0, 2) + config
                    + submit(4, 1, 0, setup) + submit(5, 1, 0, setup))
        requests += struct.pack("!6I24x", 2, 6, 1, 0, 0, 5)
        self.transfer(False, requests, requests)

        def reply(seq, status=0):
            return struct.pack("!7I20x", 3, seq, 0, 0, 0, status, len(config))

        other = (reply(2) + config + reply(3) + struct.pack("!2I12xi24x", 4, 6, -104)
                 + reply(4, 1) + config + reply(1))
        self.transfer(True, other + config, other + prefix + android)
        self.assertFalse(self.pending)


class GadgetTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        script = Path(__file__).with_name("vm-gadget.sh").read_text()
        functions = script.split("case ${1:-} in")[0]
        self.script = (functions.replace("/sys/", "./sys/").replace("/run/", "./run/")
                       + "\nsleep() { :; }\nudc=1\n")

    def invoke(self, command):
        return subprocess.run(["sh", "-c", self.script + command], cwd=self.root, capture_output=True)

    def test_replug_keeps_usbip_bound(self):
        kind = self.root / "run/mgu-gadget/1/kind"
        kind.parent.mkdir(parents=True)
        kind.write_text("rndis-e0\n")
        udc = self.root / "sys/kernel/config/usb_gadget/g1/UDC"
        udc.parent.mkdir(parents=True)
        udc.write_text("usbip-vudc.1\n")
        result = self.invoke("replug 1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"rndis-e0", result.stderr)
        self.assertEqual(udc.read_text(), "usbip-vudc.1\n")

    def test_host_interface_class(self):
        dev = self.root / "sys/bus/usb/devices/1-2"
        dev.mkdir(parents=True)
        (dev / "serial").write_text("0001\n")
        (dev / "product").write_text("fake rndis-e0\n")
        iface = dev.with_name("1-2:1.0")
        iface.mkdir()
        (iface / "bInterfaceClass").write_text("e0\n")
        (iface / "bInterfaceSubClass").write_text("01\n")
        protocol = iface / "bInterfaceProtocol"
        protocol.write_text("ff\n")
        self.assertNotEqual(self.invoke("check_rndis").returncode, 0)
        protocol.write_text("03\n")
        self.assertEqual(self.invoke("check_rndis").returncode, 0)
