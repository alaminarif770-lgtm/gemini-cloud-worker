import getpass
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import boto3
from botocore.config import Config

ROOT_DIR = os.path.abspath(os.path.dirname(__file__))
PROFILE_DIR = os.path.join(ROOT_DIR, "chrome-profile")
EXT_DIR = os.path.join(ROOT_DIR, "extension")
ARCHIVE_PATH = os.path.join(ROOT_DIR, "chrome_profile.tar.gz")
ENC_PATH = os.path.join(ROOT_DIR, "chrome_profile.tar.gz.enc")
R2_PROFILE_KEY = "_system/chrome_profile.tar.gz.enc"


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


def save_profile_to_r2():
    profile_pass = get_env_or_prompt("PROFILE_PASS", secret=True)
    if not profile_pass:
        raise RuntimeError("PROFILE_PASS missing!")
    if not os.path.isdir(PROFILE_DIR):
        raise RuntimeError("chrome-profile folder not found!")

    clean_profile_garbage()
    for p in (ARCHIVE_PATH, ENC_PATH):
        if os.path.exists(p):
            os.remove(p)

    print("📦 Chrome প্রোফাইল প্যাক করা হচ্ছে...")
    subprocess.run(
        ["tar", "-czf", ARCHIVE_PATH, "-C", ROOT_DIR, "chrome-profile"],
        check=True,
    )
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
    print(f"☁️ R2-তে আপলোড হচ্ছে ({size_mb:.1f} MB)...")
    s3.upload_file(ENC_PATH, bucket, R2_PROFILE_KEY)
    print("✅ প্রোফাইল নিরাপদে R2-তে সেভ হয়েছে!")

    for p in (ARCHIVE_PATH, ENC_PATH):
        if os.path.exists(p):
            os.remove(p)


def restore_profile_from_r2():
    profile_pass = os.environ.get("PROFILE_PASS", "").strip()
    if not profile_pass:
        raise RuntimeError("PROFILE_PASS secret missing!")
    s3, bucket = get_r2()

    if os.path.exists(PROFILE_DIR):
        shutil.rmtree(PROFILE_DIR, ignore_errors=True)
    for p in (ARCHIVE_PATH, ENC_PATH):
        if os.path.exists(p):
            os.remove(p)

    print("☁️ R2 থেকে লগইন করা Chrome প্রোফাইল ডাউনলোড হচ্ছে...")
    try:
        s3.download_file(bucket, R2_PROFILE_KEY, ENC_PATH)
    except Exception as e:
        raise RuntimeError(f"R2-তে এখনো প্রোফাইল সেভ করা হয়নি! ({e})")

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
    print("✅ Chrome প্রোফাইল রিস্টোর সম্পন্ন!")


def write_runtime_config():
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
                "autoStart": True,
                "imgTimeoutSec": 25,
            },
            indent=2,
        )
        + ";\n"
    )
    with open(os.path.join(EXT_DIR, "config.js"), "w", encoding="utf-8") as f:
        f.write(cfg_js)
    print("⚙️ extension/config.js অটো-কনফিগার করা হয়েছে।")


status_lock = threading.Lock()
worker_status = {
    "state": "starting",
    "msg": "",
    "done": 0,
    "last_ping": time.time(),
    "idle_since": None,
    "had_work": False,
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


def run_save_mode():
    print("🛑 চালু থাকা Chrome বন্ধ করা হচ্ছে যাতে প্রোফাইল নিরাপদে সেভ হয়...")
    subprocess.run(["pkill", "-TERM", "-f", "chrome-profile"], check=False)
    time.sleep(3)
    subprocess.run(["pkill", "-KILL", "-f", "chrome-profile"], check=False)
    time.sleep(1)
    save_profile_to_r2()


def run_worker_mode():
    idle_exit_sec = max(30, int(os.environ.get("IDLE_EXIT_SECONDS", "75") or 75))
    restore_profile_from_r2()
    write_runtime_config()

    server = HTTPServer(("127.0.0.1", 18765), StatusHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    print("🖥️ ভার্চুয়াল ডিসপ্লে (Xvfb) ও Chrome চালু হচ্ছে...", flush=True)
    xvfb = subprocess.Popen(
        ["Xvfb", ":99", "-screen", "0", "1280x900x24", "-nolisten", "tcp"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(2)

    env = os.environ.copy()
    env["DISPLAY"] = ":99"
    chrome_bin = os.environ.get("CHROME_BIN", "").strip() or "google-chrome"
    chrome_log = open("/tmp/chrome_err.log", "wb")
    chrome = subprocess.Popen(
        [
            chrome_bin,
            "--no-sandbox",
            f"--user-data-dir={PROFILE_DIR}",
            f"--load-extension={EXT_DIR}",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-dev-shm-usage",
            "--disable-gpu",
            "--window-size=1280,900",
            "https://gemini.google.com/app",
        ],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=chrome_log,
    )

    start_time = time.time()
    max_runtime = 20700  # 5 ঘণ্টা 45 মিনিট
    should_save = False
    last_log = 0.0

    try:
        while True:
            time.sleep(2)
            now = time.time()

            if chrome.poll() is not None:
                print("⚠️ Chrome প্রসেস বন্ধ হয়ে গেছে।", flush=True)
                break

            if now - start_time >= max_runtime:
                print("⏰ সর্বোচ্চ ৫ ঘণ্টা ৪৫ মিনিট পূর্ণ হয়েছে — প্রোফাইল সেভ করে থামছে।", flush=True)
                should_save = True
                break

            with status_lock:
                st = worker_status["state"]
                msg = worker_status["msg"]
                done = worker_status["done"]
                last_ping = worker_status["last_ping"]
                idle_since = worker_status["idle_since"]
                had_work = worker_status["had_work"]

            if st == "logged_out":
                print(f"❌ Gmail লগআউট হয়ে গেছে ({msg})! Codespaces দিয়ে আবার লগইন করে সেভ করুন।", flush=True)
                should_save = False
                break

            if st == "auth_401":
                print("❌ EXT_TOKEN মেলেনি (401)! GitHub Secrets-এ EXT_TOKEN চেক করুন।", flush=True)
                should_save = False
                break

            if st == "paused_limit":
                print(f"⛔ Gemini লিমিট/এরর এসেছে ({msg}) — ওয়ার্কার থামছে।", flush=True)
                should_save = had_work
                break

            if st == "idle" and idle_since is not None:
                wait_limit = idle_exit_sec if had_work else max(idle_exit_sec, 120)
                idle_elapsed = now - idle_since
                if idle_elapsed >= wait_limit:
                    print(f"😴 টানা {int(idle_elapsed)} সেকেন্ড কোনো কাজ নেই (Done: {done}) — ওয়ার্কার ঘুমাতে যাচ্ছে!", flush=True)
                    should_save = had_work
                    break

            if now - last_ping > 180:
                print("⚠️ ৩ মিনিট ধরে Extension থেকে কোনো সিগন্যাল আসেনি — বন্ধ হচ্ছে।", flush=True)
                break

            if now - last_log >= 30:
                last_log = now
                print(f"💓 Alive | State: {st} | Done: {done} | {msg}", flush=True)
    finally:
        print("🛑 Chrome ও Xvfb বন্ধ করা হচ্ছে...", flush=True)
        for proc in (chrome, xvfb):
            try:
                proc.send_signal(signal.SIGTERM)
            except Exception:
                pass
        time.sleep(3)
        for proc in (chrome, xvfb):
            if proc.poll() is None:
                try:
                    proc.kill()
                except Exception:
                    pass
        try:
            chrome_log.close()
        except Exception:
            pass
        if not worker_status["had_work"] and worker_status["state"] == "starting":
            try:
                with open("/tmp/chrome_err.log", "r", encoding="utf-8", errors="ignore") as f:
                    lines = f.read().splitlines()[-20:]
                if lines:
                    print("--- Chrome Log ---\n" + "\n".join(lines), flush=True)
            except Exception:
                pass
        server.shutdown()

    if should_save:
        save_profile_to_r2()
    else:
        print("ℹ️ প্রোফাইল পরিবর্তন না হওয়ায়/সতর্কতার কারণে R2 ওভাররাইট করা হয়নি।", flush=True)


if __name__ == "__main__":
    if "--save" in sys.argv:
        run_save_mode()
    else:
        run_worker_mode()
