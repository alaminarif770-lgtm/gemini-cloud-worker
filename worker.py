import getpass
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

import boto3
from botocore.config import Config

ROOT_DIR = os.path.abspath(os.path.dirname(__file__))
PROFILE_DIR = os.path.join(ROOT_DIR, "chrome-profile")
EXT_DIR = os.path.join(ROOT_DIR, "extension")
ARCHIVE_PATH = os.path.join(ROOT_DIR, "chrome_profile.tar.gz")
ENC_PATH = os.path.join(ROOT_DIR, "chrome_profile.tar.gz.enc")
LEGACY_PROFILE_KEY = "_system/chrome_profile.tar.gz.enc"


def slot_r2_key(slot_num):
    return f"_system/profiles/slot_{int(slot_num)}.tar.gz.enc"


def get_env_or_prompt(key, secret=False, default=""):
    val = os.environ.get(key, "").strip()
    if val:
        return val
    if "--save" in sys.argv:
        prompt_txt = f"{key}" + (f" [{default}]" if default else "") + ": "
        val = (getpass.getpass(prompt_txt) if secret else input(prompt_txt)).strip()
        return val or default
    return default


def get_r2():
    endpoint = get_env_or_prompt("R2_ENDPOINT")
    bucket = get_env_or_prompt("R2_BUCKET", default="story-assets")
    ak = get_env_or_prompt("R2_ACCESS_KEY_ID")
    sk = get_env_or_prompt("R2_SECRET_ACCESS_KEY", secret=True)
    if not all([endpoint, bucket, ak, sk]):
        raise RuntimeError("R2 credentials missing!")
    cli = boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=ak,
        aws_secret_access_key=sk,
        config=Config(signature_version="s3v4"),
        region_name="auto",
    )
    return cli, bucket


def render_api(method, path, payload=None, timeout=20):
    render_url = os.environ.get("RENDER_URL", "").strip().rstrip("/")
    ext_token = os.environ.get("EXT_TOKEN", "").strip()
    if not render_url or not ext_token:
        return None
    url = f"{render_url}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"X-Ext-Token": ext_token}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except Exception:
        return None


def send_heartbeat(worker_state, msg="", active_slot=0, test_ok=None):
    body = {
        "worker_state": worker_state,
        "msg": str(msg or "")[:150],
        "active_slot": int(active_slot or 0),
    }
    if test_ok is not None:
        body["test_ok"] = bool(test_ok)
    render_api("POST", "/api/ext/cloud-heartbeat", body, timeout=12)


def clean_profile_garbage():
    for lock_name in ("SingletonLock", "SingletonCookie", "SingletonSocket"):
        lp = os.path.join(PROFILE_DIR, lock_name)
        if os.path.lexists(lp):
            try:
                os.remove(lp)
            except Exception:
                pass
    cache_dirs = [
        os.path.join(PROFILE_DIR, "Default", "Cache"),
        os.path.join(PROFILE_DIR, "Default", "Code Cache"),
        os.path.join(PROFILE_DIR, "Default", "GPUCache"),
        os.path.join(PROFILE_DIR, "GrShaderCache"),
        os.path.join(PROFILE_DIR, "ShaderCache"),
        os.path.join(PROFILE_DIR, "Crashpad"),
    ]
    for d in cache_dirs:
        if os.path.isdir(d):
            shutil.rmtree(d, ignore_errors=True)


def save_profile_to_r2(r2_key=None):
    target_key = r2_key or slot_r2_key(1)
    profile_pass = get_env_or_prompt("PROFILE_PASS", secret=True)
    if not profile_pass:
        raise RuntimeError("PROFILE_PASS missing!")
    if not os.path.isdir(PROFILE_DIR):
        raise RuntimeError("chrome-profile folder not found!")

    clean_profile_garbage()
    for p in (ARCHIVE_PATH, ENC_PATH):
        if os.path.exists(p):
            os.remove(p)

    print(f"📦 Chrome প্রোফাইল প্যাক করা হচ্ছে ({target_key})...", flush=True)
    subprocess.run(["tar", "-czf", ARCHIVE_PATH, "-C", ROOT_DIR, "chrome-profile"], check=True)
    env = os.environ.copy()
    env["PROFILE_PASS"] = profile_pass
    subprocess.run(
        [
            "openssl", "enc", "-aes-256-cbc", "-pbkdf2", "-salt",
            "-in", ARCHIVE_PATH, "-out", ENC_PATH, "-pass", "env:PROFILE_PASS",
        ],
        env=env,
        check=True,
    )

    s3, bucket = get_r2()
    size_mb = os.path.getsize(ENC_PATH) / (1024 * 1024)
    print(f"☁️ R2-তে আপলোড হচ্ছে ({size_mb:.1f} MB)...", flush=True)
    s3.upload_file(ENC_PATH, bucket, target_key)
    print(f"✅ প্রোফাইল নিরাপদে R2-তে সেভ হয়েছে -> {target_key}", flush=True)

    for p in (ARCHIVE_PATH, ENC_PATH):
        if os.path.exists(p):
            os.remove(p)


def restore_profile_from_r2(r2_key, allow_missing=False):
    profile_pass = os.environ.get("PROFILE_PASS", "").strip()
    if not profile_pass:
        raise RuntimeError("PROFILE_PASS secret missing!")
    s3, bucket = get_r2()

    if os.path.exists(PROFILE_DIR):
        shutil.rmtree(PROFILE_DIR, ignore_errors=True)
    for p in (ARCHIVE_PATH, ENC_PATH):
        if os.path.exists(p):
            os.remove(p)

    downloaded = False
    for cand_key in ([r2_key, LEGACY_PROFILE_KEY] if r2_key == slot_r2_key(1) else [r2_key]):
        try:
            s3.head_object(Bucket=bucket, Key=cand_key)
            print(f"☁️ R2 থেকে প্রোফাইল ডাউনলোড হচ্ছে ({cand_key})...", flush=True)
            s3.download_file(bucket, cand_key, ENC_PATH)
            downloaded = True
            break
        except Exception:
            continue

    if not downloaded:
        if allow_missing:
            os.makedirs(PROFILE_DIR, exist_ok=True)
            print("🆕 খালি স্লট — নতুন Chrome প্রোফাইল তৈরি হচ্ছে।", flush=True)
            return False
        raise RuntimeError(f"R2-তে {r2_key} পাওয়া যায়নি!")

    env = os.environ.copy()
    env["PROFILE_PASS"] = profile_pass
    subprocess.run(
        [
            "openssl", "enc", "-d", "-aes-256-cbc", "-pbkdf2",
            "-in", ENC_PATH, "-out", ARCHIVE_PATH, "-pass", "env:PROFILE_PASS",
        ],
        env=env,
        check=True,
    )
    subprocess.run(["tar", "-xzf", ARCHIVE_PATH, "-C", ROOT_DIR], check=True)
    clean_profile_garbage()
    for p in (ARCHIVE_PATH, ENC_PATH):
        if os.path.exists(p):
            os.remove(p)
    print("✅ Chrome প্রোফাইল রিস্টোর সম্পন্ন!", flush=True)
    return True


def write_runtime_config(auto_start=True, test_mode=False, slot_num=1, slot_name="Gmail #1", has_other_slots=False):
    render_url = os.environ.get("RENDER_URL", "").strip().rstrip("/")
    ext_token = os.environ.get("EXT_TOKEN", "").strip()
    if not render_url or not ext_token:
        raise RuntimeError("RENDER_URL বা EXT_TOKEN secret সেট করা নেই!")

    cfg_js = (
        "window.RW_CONFIG = "
        + json.dumps(
            {
                "renderUrl": render_url,
                "extToken": ext_token,
                "autoStart": bool(auto_start),
                "testMode": bool(test_mode),
                "slotNum": int(slot_num),
                "slotName": str(slot_name),
                "hasOtherSlots": bool(has_other_slots),
                "imgTimeoutSec": 25,
            },
            indent=2,
        )
        + ";\n"
    )
    with open(os.path.join(EXT_DIR, "config.js"), "w", encoding="utf-8") as f:
        f.write(cfg_js)


status_lock = threading.Lock()
worker_status = {
    "state": "starting",
    "msg": "",
    "done": 0,
    "last_ping": time.time(),
    "idle_since": None,
    "had_work": False,
    "task_done_seq": 0,
}


class StatusHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/status":
            self.send_response(404)
            self.end_headers()
            return
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            data = {}

        st = str(data.get("state") or "")
        msg = str(data.get("msg") or "")
        done = int(data.get("done") or 0)
        now = time.time()

        with status_lock:
            prev_st = worker_status["state"]
            worker_status["state"] = st
            worker_status["msg"] = msg
            worker_status["done"] = done
            worker_status["last_ping"] = now
            if st == "working":
                worker_status["had_work"] = True
                worker_status["idle_since"] = None
            elif st == "task_done":
                worker_status["had_work"] = True
                worker_status["task_done_seq"] += 1
                worker_status["idle_since"] = None
            elif st == "idle":
                if worker_status["idle_since"] is None:
                    worker_status["idle_since"] = now
            else:
                worker_status["idle_since"] = None

            if st != prev_st:
                print(f"📡 Extension Status: {st} | {msg} (Done: {done})", flush=True)

        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, format, *args):
        return


def stop_procs(*procs):
    for p in procs:
        if p and p.poll() is None:
            try:
                p.send_signal(signal.SIGTERM)
            except Exception:
                pass
    time.sleep(3)
    for p in procs:
        if p and p.poll() is None:
            try:
                p.kill()
            except Exception:
                pass


def launch_chrome(display=":99", url="https://gemini.google.com/app", win_size="1280,900"):
    env = os.environ.copy()
    env["DISPLAY"] = display
    chrome_bin = os.environ.get("CHROME_BIN", "").strip() or "google-chrome"
    chrome_log = open("/tmp/chrome_err.log", "wb")
    proc = subprocess.Popen(
        [
            chrome_bin,
            "--no-sandbox",
            f"--user-data-dir={PROFILE_DIR}",
            f"--load-extension={EXT_DIR}",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-dev-shm-usage",
            "--disable-gpu",
            "--window-position=0,0",
            f"--window-size={win_size}",
            url,
        ],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=chrome_log,
    )
    return proc, chrome_log


def run_save_mode():
    print("🛑 চালু থাকা Chrome বন্ধ করা হচ্ছে...", flush=True)
    subprocess.run(["pkill", "-TERM", "-f", "chrome-profile"], check=False)
    time.sleep(3)
    subprocess.run(["pkill", "-KILL", "-f", "chrome-profile"], check=False)
    time.sleep(1)
    save_profile_to_r2(slot_r2_key(1))


# ================= ১) ড্যাশবোর্ড লাইভ লগইন মোড (noVNC + Cloudflared) =================
def run_login_mode():
    slot_num = max(1, min(5, int(os.environ.get("LOGIN_SLOT", "1") or 1)))
    vnc_pin = os.environ.get("VNC_PIN", "").strip() or "157300"
    r2_key = slot_r2_key(slot_num)

    render_api("POST", "/api/ext/cloud-login-update", {
        "slot": slot_num,
        "status": "starting",
        "message": f"Slot #{slot_num} প্রোফাইল ও লাইভ স্ক্রিন লোড হচ্ছে...",
    })

    has_existing = restore_profile_from_r2(r2_key, allow_missing=True)
    write_runtime_config(auto_start=False, test_mode=False, slot_num=slot_num, slot_name=f"Gmail #{slot_num}")

    xvfb = subprocess.Popen(
        ["Xvfb", ":99", "-screen", "0", "560x820x24", "-nolisten", "tcp"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(1.5)

    env = os.environ.copy()
    env["DISPLAY"] = ":99"
    flux = subprocess.Popen(["fluxbox"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1)

    vnc = subprocess.Popen(
        ["x11vnc", "-display", ":99", "-passwd", vnc_pin, "-listen", "127.0.0.1", "-rfbport", "5900", "-forever", "-shared"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    ws = subprocess.Popen(
        ["websockify", "--web=/usr/share/novnc", "127.0.0.1:6080", "127.0.0.1:5900"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(1.5)

    start_url = "https://gemini.google.com/app" if has_existing else "https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app"
    chrome, chrome_log = launch_chrome(display=":99", url=start_url, win_size="560,800")

    cf_log_path = "/tmp/cloudflared.log"
    cf_log = open(cf_log_path, "w+b")
    cf = subprocess.Popen(
        ["cloudflared", "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:6080"],
        stdout=cf_log,
        stderr=subprocess.STDOUT,
    )

    tunnel_url = ""
    for _ in range(30):
        time.sleep(1)
        try:
            with open(cf_log_path, "r", encoding="utf-8", errors="ignore") as f:
                txt = f.read()
            m = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", txt)
            if m:
                tunnel_url = m.group(0)
                break
        except Exception:
            pass

    if not tunnel_url:
        render_api("POST", "/api/ext/cloud-login-update", {
            "slot": slot_num,
            "status": "error",
            "message": "Cloudflare Live Screen লিংক তৈরি হয়নি, আবার চেষ্টা করুন।",
        })
        stop_procs(cf, chrome, ws, vnc, flux, xvfb)
        return

    live_url = f"{tunnel_url}/vnc.html?autoconnect=1&resize=scale"
    print(f"🖥️ Live Login Screen Ready -> {live_url}", flush=True)
    render_api("POST", "/api/ext/cloud-login-update", {
        "slot": slot_num,
        "status": "ready",
        "url": live_url,
        "message": f"Slot #{slot_num} স্ক্রিন রেডি! Open Live Screen চেপে Gmail লগইন করে তারপর Save & Close চাপুন।",
    })

    action = "cancel"
    start_ts = time.time()
    try:
        while time.time() - start_ts < 1200:
            time.sleep(2.5)
            cmd_doc = render_api("GET", "/api/ext/cloud-login-cmd") or {}
            cmd = str(cmd_doc.get("command") or "wait").lower()
            if cmd in ("save", "cancel"):
                action = cmd
                break
            if chrome.poll() is not None:
                break
    finally:
        stop_procs(chrome)
        try:
            chrome_log.close()
        except Exception:
            pass
        stop_procs(cf, ws, vnc, flux, xvfb)
        try:
            cf_log.close()
        except Exception:
            pass

    if action == "save":
        try:
            save_profile_to_r2(r2_key)
            render_api("POST", "/api/ext/cloud-login-update", {
                "slot": slot_num,
                "status": "saved",
                "message": f"Slot #{slot_num} প্রোফাইল R2-তে সেভ হয়েছে!",
            })
        except Exception as e:
            render_api("POST", "/api/ext/cloud-login-update", {
                "slot": slot_num,
                "status": "error",
                "message": f"সেভ ব্যর্থ: {str(e)[:120]}",
            })
    else:
        render_api("POST", "/api/ext/cloud-login-update", {
            "slot": slot_num,
            "status": "cancelled",
            "message": "লাইভ স্ক্রিন বাতিল করা হয়েছে।",
        })


# ================= ২) টেস্ট মোড (কাজের আগে হেলথ ও লগইন যাচাই) =================
def run_test_mode():
    plan = render_api("GET", "/api/ext/cloud-plan") or {}
    usable = plan.get("slots") or []
    if not usable:
        send_heartbeat("sleeping", "কোনো অ্যাক্টিভ Gmail স্লট পাওয়া যায়নি!", active_slot=0, test_ok=False)
        return

    first = usable[0]
    slot_num = int(first["slot"])
    slot_name = first.get("name") or f"Gmail #{slot_num}"
    send_heartbeat("testing", f"Slot #{slot_num} ({slot_name}) পরীক্ষা হচ্ছে...", active_slot=slot_num)

    restore_profile_from_r2(first["r2_key"])
    write_runtime_config(auto_start=False, test_mode=True, slot_num=slot_num, slot_name=slot_name, has_other_slots=False)

    server = HTTPServer(("127.0.0.1", 18765), StatusHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    xvfb = subprocess.Popen(["Xvfb", ":99", "-screen", "0", "1280,900x24".replace(",", "x"), "-nolisten", "tcp"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(2)
    chrome, chrome_log = launch_chrome(display=":99", url="https://gemini.google.com/app", win_size="1280,900")

    ok = False
    msg = "Gemini লোড হতে সময় বেশি নিচ্ছে"
    start_ts = time.time()
    try:
        while time.time() - start_ts < 45:
            time.sleep(1.5)
            with status_lock:
                st = worker_status["state"]
                wmsg = worker_status["msg"]
            if st == "test_ok":
                ok = True
                msg = f"Slot #{slot_num} ({slot_name}) Online & Ready! (মোট সক্রিয়: {len(usable)})"
                break
            if st == "logged_out":
                ok = False
                msg = f"Slot #{slot_num} ({slot_name}) লগআউট হয়ে আছে!"
                render_api("POST", "/api/ext/cloud-slot-event", {"slot": slot_num, "event": "logged_out", "error": wmsg})
                break
            if chrome.poll() is not None:
                break
    finally:
        stop_procs(chrome, xvfb)
        try:
            chrome_log.close()
        except Exception:
            pass
        server.shutdown()

    send_heartbeat("sleeping", msg, active_slot=0, test_ok=ok)
    print(f"🧪 Test Result: {ok} | {msg}", flush=True)


# ================= ৩) আসল কাজ মোড (১-৫ স্লট ব্যাচ রোটেশন + অটো-ফেইলওভার + অটো-স্লিপ) =================
def run_worker_mode():
    idle_exit_sec = max(30, int(os.environ.get("IDLE_EXIT_SECONDS", "75") or 75))
    plan = render_api("GET", "/api/ext/cloud-plan") or {}
    usable = list(plan.get("slots") or [])
    batch_size = max(5, min(50, int(plan.get("batch_size") or 18)))

    if not usable:
        print("❌ কোনো অ্যাক্টিভ Cloud Gmail স্লট নেই!", flush=True)
        send_heartbeat("sleeping", "কোনো অ্যাক্টিভ Gmail স্লট নেই", active_slot=0)
        return

    server = HTTPServer(("127.0.0.1", 18765), StatusHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    xvfb = subprocess.Popen(["Xvfb", ":99", "-screen", "0", "1280x900x24", "-nolisten", "tcp"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(2)

    start_time = time.time()
    max_runtime = 20700  # ৫ ঘণ্টা ৪৫ মিনিট
    slot_idx = 0

    try:
        while usable and (time.time() - start_time < max_runtime):
            slot_idx = slot_idx % len(usable)
            curr = usable[slot_idx]
            slot_num = int(curr["slot"])
            slot_name = curr.get("name") or f"Gmail #{slot_num}"
            has_others = len(usable) > 1

            print(f"\n🔄 চালু হচ্ছে Slot #{slot_num} ({slot_name}) | ব্যাচ: {batch_size} সিন", flush=True)
            send_heartbeat("working", f"Slot #{slot_num} ({slot_name}) লোড হচ্ছে...", active_slot=slot_num)

            try:
                restore_profile_from_r2(curr["r2_key"])
            except Exception as re_err:
                print(f"⚠️ Slot #{slot_num} রিস্টোর ব্যর্থ: {re_err}", flush=True)
                usable.pop(slot_idx)
                continue

            write_runtime_config(
                auto_start=True,
                test_mode=False,
                slot_num=slot_num,
                slot_name=slot_name,
                has_other_slots=has_others,
            )

            with status_lock:
                worker_status.update({
                    "state": "starting",
                    "msg": "",
                    "last_ping": time.time(),
                    "idle_since": None,
                    "had_work": False,
                })
                done_in_slot = 0
                last_seq = worker_status["task_done_seq"]

            chrome, chrome_log = launch_chrome(display=":99", url="https://gemini.google.com/app", win_size="1280,900")
            should_save = False
            switch_reason = None
            last_hb = 0.0
            last_log = 0.0

            try:
                while True:
                    time.sleep(2)
                    now = time.time()

                    if chrome.poll() is not None:
                        print(f"⚠️ Slot #{slot_num} Chrome বন্ধ হয়েছে।", flush=True)
                        break

                    if now - start_time >= max_runtime:
                        print("⏰ ৫ ঘণ্টা ৪৫ মিনিট পূর্ণ — প্রোফাইল সেভ করে থামছে।", flush=True)
                        should_save = True
                        switch_reason = "max_time"
                        break

                    with status_lock:
                        st = worker_status["state"]
                        msg = worker_status["msg"]
                        last_ping = worker_status["last_ping"]
                        idle_since = worker_status["idle_since"]
                        had_work = worker_status["had_work"]
                        curr_seq = worker_status["task_done_seq"]

                    if curr_seq > last_seq:
                        delta = curr_seq - last_seq
                        last_seq = curr_seq
                        done_in_slot += delta
                        render_api("POST", "/api/ext/cloud-slot-event", {
                            "slot": slot_num,
                            "event": "ok",
                            "count": delta,
                            "done_total_in_slot": done_in_slot,
                        })

                        if has_others and done_in_slot >= batch_size:
                            print(f"🔀 Slot #{slot_num} ব্যাচ ({done_in_slot}/{batch_size}) সম্পন্ন — পরের Gmail-এ সুইচ হচ্ছে...", flush=True)
                            should_save = True
                            switch_reason = "rotate"
                            break

                    if st == "logged_out":
                        print(f"🚫 Slot #{slot_num} লগআউট হয়েছে ({msg})!", flush=True)
                        render_api("POST", "/api/ext/cloud-slot-event", {"slot": slot_num, "event": "logged_out", "error": msg})
                        should_save = False
                        usable.pop(slot_idx)
                        switch_reason = "failover"
                        break

                    if st == "auth_401":
                        print("❌ EXT_TOKEN মেলেনি (401)!", flush=True)
                        should_save = False
                        switch_reason = "fatal"
                        break

                    if st == "paused_limit":
                        print(f"⛔ Slot #{slot_num} লিমিটে পড়েছে ({msg})", flush=True)
                        render_api("POST", "/api/ext/cloud-slot-event", {"slot": slot_num, "event": "limit", "error": msg})
                        should_save = had_work
                        usable.pop(slot_idx)
                        switch_reason = "failover"
                        break

                    if st == "idle" and idle_since is not None:
                        wait_limit = idle_exit_sec if had_work else max(idle_exit_sec, 120)
                        if (now - idle_since) >= wait_limit:
                            print(f"😴 টানা {int(now - idle_since)}s কোনো কাজ নেই — ওয়ার্কার ঘুমিয়ে যাচ্ছে!", flush=True)
                            should_save = had_work
                            switch_reason = "done_sleep"
                            break

                    if now - last_ping > 180:
                        print("⚠️ ৩ মিনিট ধরে সিগন্যাল আসেনি — বন্ধ হচ্ছে।", flush=True)
                        switch_reason = "timeout"
                        break

                    if now - last_hb >= 12:
                        last_hb = now
                        hb_st = "idle" if st == "idle" else "working"
                        send_heartbeat(hb_st, f"Slot #{slot_num} ({slot_name}) • ব্যাচ {done_in_slot}/{batch_size}", active_slot=slot_num)

                    if now - last_log >= 30:
                        last_log = now
                        print(f"💓 Alive | Slot #{slot_num} | State: {st} | Batch: {done_in_slot}/{batch_size}", flush=True)
            finally:
                stop_procs(chrome)
                try:
                    chrome_log.close()
                except Exception:
                    pass

            if should_save:
                try:
                    save_profile_to_r2(curr["r2_key"])
                except Exception as se:
                    print(f"⚠️ প্রোফাইল সেভে সতর্কতা: {se}", flush=True)

            if switch_reason == "rotate":
                slot_idx += 1
                continue
            elif switch_reason == "failover":
                if usable:
                    print(f"➡️ পরের সচল Gmail স্লটে কাজ চালানো হচ্ছে (বাকি: {len(usable)} টি)...", flush=True)
                    continue
                print("🚫 সবগুলো Cloud Gmail স্লট শেষ/অকার্যকর!", flush=True)
                break
            else:
                break
    finally:
        stop_procs(xvfb)
        server.shutdown()
        send_heartbeat("sleeping", "কাজ শেষে ঘুমিয়েছে", active_slot=0)


if __name__ == "__main__":
    if "--save" in sys.argv:
        run_save_mode()
    else:
        mode = os.environ.get("WORKER_MODE", "work").strip().lower()
        if mode == "login":
            run_login_mode()
        elif mode == "test":
            run_test_mode()
        else:
            run_worker_mode()
