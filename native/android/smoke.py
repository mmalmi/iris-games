"""Offline smoke against a signed install on an isolated Android 16 AVD."""
from pathlib import Path
import re
import statistics
import struct
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

serial = sys.argv[1]
if not re.fullmatch("emulator-[0-9]+", serial):
    raise SystemExit("Specify the dedicated IrisGamesSmoke emulator")
out = Path(__file__).resolve().parents[2] / ".work" / "and-smoke"
out.mkdir(exist_ok=True, parents=True)


def adb(*args):
    return subprocess.check_output(["adb", "-s", serial, *args], timeout=30)


def shell(command):
    return adb("shell", command).decode().strip()


def wait_for(label):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        data = adb("exec-out", "uiautomator", "dump", "/dev/tty")
        if b"</hierarchy>" not in data:
            continue
        if b"nhash1invalid123456789" in data or b"wss://example.org" in data:
            raise RuntimeError("Handoff exposed raw data")
        tree = ET.fromstring(data.split(b"</hierarchy>")[0] + b"</hierarchy>")
        for node in tree.iter("node"):
            attrs = node.attrib
            name = attrs.get("content-desc") or attrs.get("text")
            if name == "Got it" and attrs["package"] == "com.android.systemui":
                tap(attrs)
                break
            if attrs["package"] == "to.iris.games" and name == label:
                return attrs
    raise RuntimeError(f"Timed out waiting for {label}")


def tap(attrs):
    x, y, x2, y2 = map(int, re.findall(r"\d+", attrs["bounds"]))
    shell(f"input tap {(x+x2)//2} {(y+y2)//2}")


def record(name):
    (out / (name + ".png")).write_bytes(adb("exec-out", "screencap", "-p"))
    data = shell("dumpsys meminfo to.iris.games")
    (out / (name + "-memory.txt")).write_text(data)
    print(name, re.search("TOTAL PSS:.*", data)[0])


def timing():
    layers = shell("dumpsys SurfaceFlinger --list")
    layer = re.search(r"[\da-f]+ SurfaceView\[to\.iris\.games/to\.iris\.games\.Game\]\(BLAST\)#\d+", layers)
    if not layer:
        return
    times = shell(f'dumpsys SurfaceFlinger --latency "{layer[0]}"')
    (out / "frames.txt").write_text(times)
    presented = [int(x.split()[1]) for x in times.splitlines()[1:] if len(x.split()) == 3 and
                 0 < int(x.split()[1]) < 2**62]
    if len(presented) > 10:
        intervals = [(b-a)/1e6 for a,b in zip(presented,presented[1:])]
        print(f"{len(presented)} frames, {1000/statistics.mean(intervals):.1f} fps, "
              f"median interval {statistics.median(intervals):.2f} ms")


def touch():
    # The first touch produces either mint "Caught!" or coral "Miss!" text
    # below the gate. The default prompt in that region is white.
    for _ in range(4):
        raw = adb("exec-out", "input swipe 350 640 350 640 135; sleep .09; screencap")
        w, h = struct.unpack_from("<II", raw)
        if (w, h) != (720, 1280):
            raise RuntimeError("Use the 720 x 1280 portrait AVD described in README.md")
        pixels = raw[-w*h*4:]
        band = pixels[w*720*4:w*830*4]
        if any(band.count(bytes(rgb)) > 8 for rgb in [(121,255,181),(255,148,171)]):
            print("Touch feedback rendered")
            return
        time.sleep(.65)
    raise RuntimeError("Missing Star Catch touch feedback")


if adb("emu", "avd", "name").splitlines()[0] != b"IrisGamesSmoke":
    raise SystemExit("Refusing to operate on an unrelated emulator")
print(shell("am start -W -S -n to.iris.games/.Library"))
play = wait_for("Play Star Catch")
record("library")
tap(play)
wait_for("Playing Star Catch")
record("game")
timing()
touch()
tap(wait_for("Game menu"))
wait_for("Paused")
record("overlay")
tap(wait_for("Controls"))
wait_for("Catch")
wait_for("Shift + Tab")
record("controls")
tap(wait_for("Back"))
tap(wait_for("Friends"))
wait_for("Offline")
wait_for("Share online presence")
record("friends")
for mode in ["Recent players", "Everyone", "Friends only"]:
    tap(wait_for("Message requests   ·   " + mode))
wait_for("Message requests   ·   Recent players")
tap(wait_for("Message alerts   ·   On"))
tap(wait_for("Message alerts   ·   Off"))
wait_for("Offline")
tap(wait_for("Done"))
tap(wait_for("Mute sound"))
tap(wait_for("Turn sound on"))
tap(wait_for("Resume"))
wait_for("Playing Star Catch")
shell("input keyevent KEYCODE_BUTTON_START")
wait_for("Paused")
shell("input keyevent KEYCODE_ESCAPE")
wait_for("Playing Star Catch")
tap(wait_for("Game menu"))
tap(wait_for("Return to library"))
wait_for("Play Star Catch")
# Saved games can put the library actions below the fold on upgrade.
shell("input swipe 350 940 350 240 180")
tap(wait_for("Settings"))
alerts = wait_for("Show player join notifications")
tap(alerts)
if wait_for("Show player join notifications")["checked"] == alerts["checked"]:
    raise RuntimeError("Player join notification toggle did not change")
tap(alerts)
tap(wait_for("DONE"))
wait_for("Settings")
shell("input swipe 350 240 350 940 180")
record("returned")
tap(wait_for("Search games"))
shell("input text zebra; input keyevent KEYCODE_ENTER")
wait_for("No matching games")
tap(wait_for("zebra"))
shell("input keyevent 67 67 67 67 67; input text STAR; input keyevent KEYCODE_ENTER")
wait_for("Play Star Catch")
print("Local title search passed")
shell('am start -W -a android.intent.action.VIEW -d "iris-games://open/#/nhash1invalid123456789?relay=wss://example.org" -p to.iris.games')
wait_for("Open in Iris Games?")
tap(wait_for("OPEN"))
tap(wait_for("Back to library"))
wait_for("Play Star Catch")
print("Malformed handoff rejected without displaying the address")
print("Android smoke passed")
