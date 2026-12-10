"""install/install.sh: installing and updating Fusebox on macOS and Linux.

The script runs for real against a release served from this machine, with stand-ins for
uname, systemctl, launchctl and loginctl. So one test run covers both systems wherever
bash exists, and nothing is downloaded from GitHub or registered on the machine.
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import hashlib
import io
import tarfile
import tempfile
import threading
import unittest

import shell_harness as sh

INSTALL = sh.ROOT / "install" / "install.sh"

UNAME = r"""
case "${1:-}" in
  -m) echo "${FAKE_ARCH:-x86_64}" ;;
  *) echo "${FAKE_OS:-Linux}" ;;
esac
"""

# The service managers: they log, and starting or stopping the service is what makes the
# installed Fusebox answer its health check or not.
SYSTEMCTL = r"""
echo "systemctl $*" >> "$STUB_LOG"
case " $* " in
  *" enable "*|*" restart "*) touch "$STUB_UP" ;;
  *" stop "*|*" disable "*) rm -f "$STUB_UP" ;;
esac
exit 0
"""
LAUNCHCTL = r"""
echo "launchctl $*" >> "$STUB_LOG"
case "$1" in
  bootstrap|kickstart) touch "$STUB_UP" ;;
  bootout) rm -f "$STUB_UP" ;;
esac
exit 0
"""
LOGINCTL = r"""
echo "loginctl $*" >> "$STUB_LOG"
[ "${FAKE_LINGER:-no}" = yes ] && echo "Linger=yes" || echo "Linger=no"
"""
XATTR = r"""
echo "xattr $*" >> "$STUB_LOG"
"""


def archive(tag, target):
    """A release archive as the Release workflow packs it: one folder holding `fusebox`."""
    name = f"fusebox-{tag}-{target}"
    program = f'#!/bin/sh\necho "fusebox {tag[1:]} (test build)"\n'.encode()
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w:gz") as tar:
        for member, body, mode in [(f"{name}/README.md", b"readme\n", 0o644), (f"{name}/fusebox", program, 0o755)]:
            info = tarfile.TarInfo(member)
            info.size = len(body)
            info.mode = mode
            tar.addfile(info, io.BytesIO(body))
    return f"{name}.tar.gz", data.getvalue()


class Releases:
    """Serves release files and the installed Fusebox's health check on one local port."""

    def __init__(self, up_flag):
        self.files = {}
        self.requests = []
        releases = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                releases.requests.append(self.path)
                if self.path == "/healthz":
                    body, status = (b"ok", 200) if up_flag.exists() else (b"down", 503)
                elif self.path in releases.files:
                    body, status = releases.files[self.path], 200
                else:
                    body, status = b"not found", 404
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def publish(self, tag, targets=("x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu", "aarch64-apple-darwin", "x86_64-apple-darwin")):
        sums = []
        for target in targets:
            name, data = archive(tag, target)
            self.files[f"/{tag}/{name}"] = data
            sums.append(f"{hashlib.sha256(data).hexdigest()}  {name}")
        self.files[f"/{tag}/SHA256SUMS"] = ("\n".join(sums) + "\n").encode()

    def downloads(self):
        return [r for r in self.requests if r.endswith(".tar.gz")]

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@unittest.skipUnless(sh.BASH, "needs bash")
class InstallSh(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.home = root / "home"
        self.bin = root / "bin dir"  # a space, as in "Program Files" or a user's name
        self.fusebox_home = self.home / ".fusebox"
        self.codex = self.home / ".codex"
        self.stubs = root / "stubs"
        for d in (self.home, self.stubs):
            d.mkdir()
        self.log = root / "calls.log"
        self.up = root / "service-up"
        for name, body in [("uname", UNAME), ("systemctl", SYSTEMCTL), ("launchctl", LAUNCHCTL), ("loginctl", LOGINCTL), ("xattr", XATTR)]:
            sh.write_stub(self.stubs, name, body)
        self.releases = Releases(self.up)
        self.addCleanup(self.releases.close)
        self.releases.publish("v9.9.9")

    def install(self, *args, version="v9.9.9", **env):
        base = {
            "HOME": sh.posix(self.home),
            "USER": "tester",
            "FUSEBOX_BIN_DIR": sh.posix(self.bin),
            "FUSEBOX_HOME": sh.posix(self.fusebox_home),
            "CODEX_HOME": sh.posix(self.codex),
            "FUSEBOX_VERSION": version,
            "FUSEBOX_DOWNLOAD_URL": f"http://127.0.0.1:{self.releases.port}",
            "FUSEBOX_PORT": self.releases.port,
            "STUB_LOG": sh.posix(self.log),
            "STUB_UP": sh.posix(self.up),
        }
        return sh.run(INSTALL, args, {**base, **env}, stubs=self.stubs, with_curl=True)

    def calls(self, command=""):
        lines = self.log.read_text(encoding="utf-8").splitlines() if self.log.exists() else []
        return [line for line in lines if line.startswith(command)]

    def installed_version(self):
        r = sh.run(self.bin / "fusebox", ["--version"])
        return r.stdout.strip()

    # ------------------------------------------------------------ the binary

    def test_it_installs_the_release_for_this_system_after_checking_its_checksum(self):
        r = self.install("--no-service")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("Verifying checksum", r.stdout)
        self.assertEqual(self.installed_version(), "fusebox 9.9.9 (test build)")
        self.assertEqual(self.releases.downloads(), ["/v9.9.9/fusebox-v9.9.9-x86_64-unknown-linux-gnu.tar.gz"])
        self.assertIn("/v9.9.9/SHA256SUMS", self.releases.requests)
        self.assertTrue(self.fusebox_home.is_dir())

    def test_each_system_and_processor_gets_its_own_archive(self):
        for os_name, arch, target in [
            ("Linux", "aarch64", "aarch64-unknown-linux-gnu"),
            ("Linux", "amd64", "x86_64-unknown-linux-gnu"),
            ("Darwin", "arm64", "aarch64-apple-darwin"),
            ("Darwin", "x86_64", "x86_64-apple-darwin"),
        ]:
            with self.subTest(os=os_name, arch=arch):
                self.releases.requests.clear()
                r = self.install("--no-service", "--force", FAKE_OS=os_name, FAKE_ARCH=arch)
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertEqual(self.releases.downloads(), [f"/v9.9.9/fusebox-v9.9.9-{target}.tar.gz"])

    def test_a_system_with_no_release_is_refused_before_anything_is_fetched(self):
        for env, message in [({"FAKE_OS": "FreeBSD"}, "unsupported OS: FreeBSD"), ({"FAKE_ARCH": "riscv64"}, "unsupported architecture: riscv64")]:
            with self.subTest(env=env):
                r = self.install("--no-service", **env)
                self.assertNotEqual(r.returncode, 0)
                self.assertIn(message, r.stderr)
        r = self.install("--bogus")
        self.assertEqual(r.returncode, 2)
        self.assertIn("unknown option: --bogus", r.stderr)
        self.assertEqual(self.releases.requests, [])
        self.assertFalse((self.bin / "fusebox").exists())

    def test_a_download_that_does_not_match_its_checksum_is_not_installed(self):
        name = "fusebox-v9.9.9-x86_64-unknown-linux-gnu.tar.gz"
        self.releases.files["/v9.9.9/SHA256SUMS"] = f"{'0' * 64}  {name}\n".encode()
        r = self.install("--no-service")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn(f"checksum mismatch for {name}", r.stderr)
        self.assertFalse((self.bin / "fusebox").exists())

    def test_an_archive_the_checksum_file_does_not_list_is_not_installed(self):
        self.releases.files["/v9.9.9/SHA256SUMS"] = f"{'0' * 64}  another-file.tar.gz\n".encode()
        r = self.install("--no-service")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("is not listed in SHA256SUMS", r.stderr)
        self.assertFalse((self.bin / "fusebox").exists())

    def test_a_release_that_is_not_there_fails_without_leaving_a_binary(self):
        r = self.install("--no-service", version="v1.2.3")
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse((self.bin / "fusebox").exists())

    # ------------------------------------------------------- running it again

    def test_running_it_again_downloads_nothing_when_the_version_is_installed(self):
        self.assertEqual(self.install("--no-service").returncode, 0)
        self.releases.requests.clear()
        r = self.install("--no-service")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("Fusebox v9.9.9 is already installed", r.stdout)
        self.assertEqual(self.releases.downloads(), [])

        r = self.install("--no-service", "--force")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(len(self.releases.downloads()), 1, "--force installs it again")

    def test_a_newer_release_replaces_the_binary_with_the_service_stopped_first(self):
        self.assertEqual(self.install().returncode, 0)
        self.releases.publish("v9.9.10")
        self.log.unlink()
        r = self.install(version="v9.9.10")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.installed_version(), "fusebox 9.9.10 (test build)")
        calls = self.calls("systemctl")
        stop = next(i for i, c in enumerate(calls) if " stop " in c + " ")
        start = next(i for i, c in enumerate(calls) if " enable " in c)
        self.assertLess(stop, start, f"stopped before the file is replaced, started after: {calls}")

    def test_the_version_tag_may_be_given_without_its_v(self):
        r = self.install("--no-service", version="9.9.9")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.releases.downloads(), ["/v9.9.9/fusebox-v9.9.9-x86_64-unknown-linux-gnu.tar.gz"])

    # ------------------------------------------------------------ the service

    def test_on_linux_it_runs_as_a_systemd_user_service_started_at_once(self):
        r = self.install()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        unit = (self.home / ".config/systemd/user/fusebox.service").read_text(encoding="utf-8")
        config = f"{sh.posix(self.fusebox_home)}/config.yaml"
        self.assertIn(f"ExecStart={sh.posix(self.bin)}/fusebox --config {config}\n", unit)
        self.assertIn(f"Environment=FUSEBOX_CONFIG={config}\n", unit)
        self.assertIn("Restart=always\n", unit)
        calls = self.calls("systemctl")
        self.assertIn("systemctl --user daemon-reload", calls)
        self.assertIn("systemctl --user enable --now fusebox.service", calls)
        self.assertIn(f"Fusebox is up at http://127.0.0.1:{self.releases.port}", r.stdout)
        self.assertEqual(self.calls("launchctl"), [])

    def test_on_linux_it_says_how_to_keep_running_after_logout_unless_that_is_on(self):
        r = self.install()
        self.assertIn("loginctl enable-linger tester", r.stderr)
        r = self.install("--force", FAKE_LINGER="yes")
        self.assertNotIn("enable-linger", r.stderr)

    def test_on_macos_it_runs_as_a_launch_agent_that_starts_at_login(self):
        r = self.install(FAKE_OS="Darwin", FAKE_ARCH="arm64")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        plist = (self.home / "Library/LaunchAgents/com.fusebox.proxy.plist").read_text(encoding="utf-8")
        self.assertIn(f"<string>{sh.posix(self.bin)}/fusebox</string>", plist)
        self.assertIn(f"<string>{sh.posix(self.fusebox_home)}/config.yaml</string>", plist)
        self.assertIn("<key>RunAtLoad</key><true/>", plist)
        self.assertIn("<key>KeepAlive</key><true/>", plist)
        calls = self.calls("launchctl")
        self.assertTrue(any(c.startswith("launchctl bootout ") for c in calls), "the old agent is unloaded before the file is replaced")
        self.assertTrue(any(c.startswith("launchctl bootstrap ") for c in calls))
        self.assertTrue(any(c.startswith("launchctl kickstart -k ") for c in calls))
        self.assertTrue(any(c.startswith("xattr -d com.apple.quarantine") for c in self.calls("xattr")))
        self.assertEqual(self.calls("systemctl"), [])

    def test_no_service_installs_only_the_binary(self):
        r = self.install("--no-service")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.calls(), [], "no service manager was called")
        self.assertFalse((self.home / ".config/systemd/user/fusebox.service").exists())

    def test_an_installed_version_whose_service_is_down_gets_its_service_back(self):
        self.assertEqual(self.install().returncode, 0)
        self.up.unlink()  # the service died
        self.log.unlink()
        self.releases.requests.clear()
        r = self.install()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("It is not running; (re)installing the service", r.stdout)
        self.assertIn("systemctl --user enable --now fusebox.service", self.calls("systemctl"))
        self.assertEqual(self.releases.downloads(), [], "the binary is not downloaded again")

    def test_uninstall_removes_the_service_and_binary_and_keeps_the_sign_ins(self):
        self.assertEqual(self.install().returncode, 0)
        (self.fusebox_home / "account.json").write_text("{}", encoding="utf-8")
        r = self.install("--uninstall")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse((self.bin / "fusebox").exists())
        self.assertFalse((self.home / ".config/systemd/user/fusebox.service").exists())
        self.assertIn("systemctl --user disable fusebox.service", self.calls("systemctl"))
        self.assertTrue((self.fusebox_home / "account.json").exists(), "sign-ins are the user's to delete")
        self.assertIn(sh.posix(self.fusebox_home), r.stdout)

    # ----------------------------------------------------------------- codex

    FUSEBOX_PROVIDER = '[model_providers.fusebox]\nname = "Fusebox"\nbase_url = "http://127.0.0.1:{port}/v1"\nwire_api = "responses"\n'

    def test_codex_is_pointed_at_fusebox_when_asked(self):
        r = self.install("--no-service", "--codex")
        self.assertEqual(r.returncode, 0, r.stderr)
        text = (self.codex / "config.toml").read_text(encoding="utf-8")
        provider = self.FUSEBOX_PROVIDER.format(port=self.releases.port)
        self.assertEqual(text, f'model_provider = "fusebox"\nmodel = "gpt-6-astra"\n\n{provider}')
        self.assertFalse((self.codex / "config.toml.bak").exists(), "there was nothing to keep")

    def test_codex_settings_already_there_are_kept_and_backed_up(self):
        self.codex.mkdir()
        before = 'model = "o3"\napproval_policy = "never"\n\n[mcp_servers.docs]\ncommand = "docs-mcp"\n'
        (self.codex / "config.toml").write_text(before, encoding="utf-8", newline="\n")
        r = self.install("--no-service", "--codex")
        self.assertEqual(r.returncode, 0, r.stderr)
        text = (self.codex / "config.toml").read_text(encoding="utf-8")
        # Top-level keys come before any [table], or TOML reads them into the table above.
        self.assertTrue(text.startswith('model_provider = "fusebox"\nmodel = "o3"\n'), text)
        self.assertEqual(text.count('model = "'), 1, "the user's model is not replaced")
        self.assertIn('[mcp_servers.docs]\ncommand = "docs-mcp"\n', text)
        self.assertTrue(text.endswith(self.FUSEBOX_PROVIDER.format(port=self.releases.port)))
        self.assertEqual((self.codex / "config.toml.bak").read_text(encoding="utf-8"), before)

    def test_a_codex_config_that_already_names_fusebox_is_left_alone(self):
        self.codex.mkdir()
        before = 'model_provider = "fusebox"\n\n[model_providers.fusebox]\nbase_url = "https://my-proxy.example/v1"\n'
        (self.codex / "config.toml").write_text(before, encoding="utf-8", newline="\n")
        r = self.install("--no-service", "--codex")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.codex / "config.toml").read_text(encoding="utf-8"), before)
        self.assertFalse((self.codex / "config.toml.bak").exists())

    def test_codex_is_not_touched_unless_asked(self):
        r = self.install("--no-service")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(self.codex.exists())
        self.assertIn("or rerun this script with --codex", r.stdout)


if __name__ == "__main__":
    unittest.main()
