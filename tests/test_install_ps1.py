"""install/install.ps1: installing and updating Fusebox on Windows.

The script is checked for syntax wherever a PowerShell exists. It is run for real only on
Windows, against a release served from this machine and always with -NoService -NoPath:
without them it stops every running `fusebox`, registers a scheduled task and edits the
user's PATH, and -Uninstall removes the real task. Those two paths are not run here.
"""

from pathlib import Path
import hashlib
import io
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

import shell_harness as sh

INSTALL = sh.ROOT / "install" / "install.ps1"
POWERSHELL = shutil.which("powershell") or shutil.which("pwsh")
TARGET = "x86_64-pc-windows-msvc"

PROGRAM = 'class P { static void Main(string[] a) { System.Console.WriteLine("fusebox VERSION (test build)"); } }'


def powershell(*args, env=None, timeout=180):
    return subprocess.run(
        [POWERSHELL, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", *args],
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )


@unittest.skipUnless(POWERSHELL, "needs PowerShell")
class InstallPs1Syntax(unittest.TestCase):
    def test_the_script_parses_without_errors(self):
        check = (
            "$t=$null;$e=$null;"
            f"[void][System.Management.Automation.Language.Parser]::ParseFile('{INSTALL}',[ref]$t,[ref]$e);"
            "if($e){$e|ForEach-Object{\"$($_.Extent.StartLineNumber): $($_.Message)\"};exit 1}"
        )
        r = powershell("-Command", check)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_the_launcher_it_writes_for_the_scheduled_task_parses_too(self):
        # The launcher is a here-string inside the script; a stray quote would only show at logon.
        check = (
            f"$src = Get-Content -Raw '{INSTALL}';"
            "$m = [regex]::Match($src, '(?s)@\"\\r?\\n(.*?)\\r?\\n\"@ \\| ForEach-Object');"
            "if (-not $m.Success) { 'launcher here-string not found'; exit 2 };"
            "$FuseboxHome = 'C:\\Users\\Some One\\.fusebox';"
            "$text = $ExecutionContext.InvokeCommand.ExpandString($m.Groups[1].Value);"
            "$e=$null; [void][System.Management.Automation.Language.Parser]::ParseInput($text,[ref]$null,[ref]$e);"
            "if($e){$e|ForEach-Object{$_.Message};exit 1};"
            "if ($text -notmatch [regex]::Escape(\"'C:\\Users\\Some One\\.fusebox'\")) { 'home path missing'; exit 3 }"
        )
        r = powershell("-Command", check)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


@unittest.skipUnless(sys.platform == "win32" and POWERSHELL, "runs the Windows installer")
class InstallPs1(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        """Builds stand-ins for fusebox.exe that print their version, with the system's own C# compiler."""
        cls.build = tempfile.TemporaryDirectory()
        cls.programs = {}
        for version in ("9.9.9", "9.9.10"):
            exe = Path(cls.build.name) / f"fusebox-{version}.exe"
            source = PROGRAM.replace("VERSION", version)
            r = powershell("-Command", f"Add-Type -TypeDefinition '{source}' -OutputAssembly '{exe}' -OutputType ConsoleApplication")
            if r.returncode != 0 or not exe.exists():
                raise unittest.SkipTest(f"could not build a stand-in fusebox.exe: {r.stderr[:300]}")
            cls.programs[version] = exe.read_bytes()

    @classmethod
    def tearDownClass(cls):
        cls.build.cleanup()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.bin = root / "bin dir"
        self.home = root / "home" / ".fusebox"
        self.codex = root / "home" / ".codex"
        self.releases = sh.LocalServer()
        self.addCleanup(self.releases.close)
        self.publish("9.9.9")

    def publish(self, version):
        tag = f"v{version}"
        name = f"fusebox-{tag}-{TARGET}"
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr(f"{name}/README.md", "readme\n")
            z.writestr(f"{name}/fusebox.exe", self.programs[version])
        self.releases.files[f"/{tag}/{name}.zip"] = data.getvalue()
        self.releases.files[f"/{tag}/SHA256SUMS"] = f"{hashlib.sha256(data.getvalue()).hexdigest()}  {name}.zip\n".encode()

    def install(self, *args, version="v9.9.9"):
        env = dict(os.environ)
        env.update(
            FUSEBOX_BIN_DIR=str(self.bin),
            FUSEBOX_HOME=str(self.home),
            CODEX_HOME=str(self.codex),
            FUSEBOX_VERSION=version,
            FUSEBOX_DOWNLOAD_URL=self.releases.url,
            FUSEBOX_PORT=str(self.releases.port),
        )
        env.pop("FUSEBOX_REPO", None)
        # Never without these two: see the module's note.
        return powershell("-File", str(INSTALL), "-NoService", "-NoPath", *args, env=env)

    def downloads(self):
        return [r for r in self.releases.requests if r.endswith(".zip")]

    def installed_version(self):
        return subprocess.run([str(self.bin / "fusebox.exe"), "--version"], capture_output=True, text=True).stdout.strip()

    def test_it_installs_the_release_after_checking_its_checksum(self):
        r = self.install()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("Verifying checksum", r.stdout)
        self.assertEqual(self.installed_version(), "fusebox 9.9.9 (test build)")
        self.assertEqual(self.downloads(), [f"/v9.9.9/fusebox-v9.9.9-{TARGET}.zip"])
        self.assertTrue(self.home.is_dir())

    def test_a_download_that_does_not_match_its_checksum_is_not_installed(self):
        name = f"fusebox-v9.9.9-{TARGET}.zip"
        self.releases.files["/v9.9.9/SHA256SUMS"] = f"{'0' * 64}  {name}\n".encode()
        r = self.install()
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn(f"checksum mismatch for {name}", r.stdout)
        self.assertFalse((self.bin / "fusebox.exe").exists())

    def test_an_archive_the_checksum_file_does_not_list_is_not_installed(self):
        self.releases.files["/v9.9.9/SHA256SUMS"] = f"{'0' * 64}  another-file.zip\n".encode()
        r = self.install()
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("is not listed in SHA256SUMS", r.stdout)
        self.assertFalse((self.bin / "fusebox.exe").exists())

    def test_a_release_that_is_not_there_fails_without_leaving_a_binary(self):
        r = self.install(version="v1.2.3")
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse((self.bin / "fusebox.exe").exists())

    def test_running_it_again_downloads_nothing_unless_forced(self):
        self.assertEqual(self.install().returncode, 0)
        self.releases.requests.clear()
        r = self.install()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("Fusebox v9.9.9 is already installed", r.stdout)
        self.assertEqual(self.downloads(), [])
        r = self.install("-Force")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(len(self.downloads()), 1)

    def test_a_newer_release_replaces_the_binary(self):
        self.assertEqual(self.install().returncode, 0)
        self.publish("9.9.10")
        r = self.install(version="v9.9.10")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.installed_version(), "fusebox 9.9.10 (test build)")

    def test_the_version_tag_may_be_given_without_its_v(self):
        r = self.install(version="9.9.9")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.downloads(), [f"/v9.9.9/fusebox-v9.9.9-{TARGET}.zip"])

    PROVIDER = '[model_providers.fusebox]\nname = "Fusebox"\nbase_url = "http://127.0.0.1:{port}/v1"\nwire_api = "responses"\n'

    def test_codex_is_pointed_at_fusebox_in_a_file_toml_parsers_accept(self):
        r = self.install("-Codex")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        raw = (self.codex / "config.toml").read_bytes()
        # Windows PowerShell's UTF8 writes a byte order mark, which TOML parsers reject.
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), "no byte order mark")
        self.assertNotIn(b"\r\n", raw)
        provider = self.PROVIDER.format(port=self.releases.port)
        self.assertEqual(raw.decode("utf-8"), f'model_provider = "fusebox"\nmodel = "gpt-6-astra"\n\n{provider}')
        self.assertFalse((self.codex / "config.toml.bak").exists(), "there was nothing to keep")

    def test_codex_settings_already_there_are_kept_and_backed_up(self):
        self.codex.mkdir(parents=True)
        before = 'model = "o3"\napproval_policy = "never"\n\n[mcp_servers.docs]\ncommand = "docs-mcp"\n'
        (self.codex / "config.toml").write_bytes(before.encode())
        r = self.install("-Codex")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        text = (self.codex / "config.toml").read_bytes().decode("utf-8")
        self.assertTrue(text.startswith('model_provider = "fusebox"\nmodel = "o3"\n'), text)
        self.assertEqual(text.count('model = "'), 1, "the user's model is not replaced")
        self.assertIn('[mcp_servers.docs]\ncommand = "docs-mcp"\n', text)
        self.assertTrue(text.endswith(self.PROVIDER.format(port=self.releases.port)))
        self.assertEqual((self.codex / "config.toml.bak").read_bytes().decode("utf-8"), before)

    def test_a_codex_config_that_already_names_fusebox_is_left_alone(self):
        self.codex.mkdir(parents=True)
        before = 'model_provider = "fusebox"\n\n[model_providers.fusebox]\nbase_url = "https://my-proxy.example/v1"\n'
        (self.codex / "config.toml").write_bytes(before.encode())
        r = self.install("-Codex")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual((self.codex / "config.toml").read_bytes().decode("utf-8"), before)
        self.assertFalse((self.codex / "config.toml.bak").exists())

    def test_codex_is_not_touched_unless_asked(self):
        r = self.install()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertFalse(self.codex.exists())
        self.assertIn("or rerun this script with -Codex", r.stdout)


if __name__ == "__main__":
    unittest.main()
