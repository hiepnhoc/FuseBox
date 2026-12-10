"""deploy/fly/entrypoint.sh: the first config a hosted Fusebox boots with.

It runs before Fusebox on a machine that is reachable from the internet, so the cases
that matter are the refusals: no key, a malformed key list, or a value that would break
out of the YAML it is written into must never leave a config behind.
"""

from pathlib import Path
import sys
import tempfile
import unittest

import shell_harness as sh

ENTRYPOINT = sh.ROOT / "deploy" / "fly" / "entrypoint.sh"
GOOD = {"FUSEBOX_MANAGEMENT_KEY": "mgmt_abc123", "FUSEBOX_CLIENT_KEYS": "desktop=fbx_one,laptop=fbx_two"}


@unittest.skipUnless(sh.BASH, "needs bash")
class FlyEntrypoint(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data = Path(self.tmp.name) / "data"
        self.config = self.data / "config.yaml"
        self.addCleanup(self.tmp.cleanup)

    def boot(self, env=None, args=()):
        """Runs the entrypoint with `echo` standing in for Fusebox, so stdout is its command line."""
        base = {"FUSEBOX_DATA": sh.posix(self.data), "FUSEBOX_CONFIG": sh.posix(self.config), "FUSEBOX_BIN": "echo"}
        return sh.run(ENTRYPOINT, args, {**base, **(env or {})}, shell_name="sh")

    def test_a_first_boot_writes_the_keys_and_starts_fusebox_with_that_config(self):
        r = self.boot(GOOD, ["serve-arg"])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(f"--config {sh.posix(self.config)} serve-arg", r.stdout)
        text = self.config.read_text(encoding="utf-8")
        self.assertIn('host: "0.0.0.0"\n', text)
        self.assertIn("port: 8317\n", text)
        self.assertIn(f'auth-dir: "{sh.posix(self.data)}/auths"\n', text)
        self.assertIn('management-key: "mgmt_abc123"\n', text)
        self.assertIn('named-clients:\n  - id: desktop\n    label: desktop\n    key: "fbx_one"\n', text)
        self.assertIn('  - id: laptop\n    label: laptop\n    key: "fbx_two"\n', text)
        self.assertTrue((self.data / "auths").is_dir())
        self.assertFalse(self.config.with_suffix(".yaml.tmp").exists(), "the half-written file is renamed away")

    def test_flys_private_networks_are_trusted_unless_the_deploy_names_the_proxies(self):
        self.assertEqual(self.boot(GOOD).returncode, 0)
        text = self.config.read_text(encoding="utf-8")
        self.assertIn('trusted-proxies:\n  - "172.16.0.0/12"\n  - "fdaa::/16"\nnamed-clients:', text)

        self.config.unlink()
        named = {**GOOD, "FUSEBOX_TRUSTED_PROXIES": "172.16.0.0/12,fdaa::/16,66.241.125.65,2a09:8280:1::222:4a02:0"}
        self.assertEqual(self.boot(named).returncode, 0)
        text = self.config.read_text(encoding="utf-8")
        self.assertIn('  - "66.241.125.65"\n  - "2a09:8280:1::222:4a02:0"\nnamed-clients:', text)

    def test_a_first_boot_without_both_secrets_refuses_and_writes_nothing(self):
        for env in ({}, {"FUSEBOX_MANAGEMENT_KEY": "mgmt_abc123"}, {"FUSEBOX_CLIENT_KEYS": "desktop=fbx_one"}):
            with self.subTest(env=sorted(env)):
                r = self.boot(env)
                self.assertEqual(r.returncode, 1)
                self.assertIn("first boot needs FUSEBOX_MANAGEMENT_KEY and FUSEBOX_CLIENT_KEYS", r.stderr)
                self.assertEqual(r.stdout, "", "Fusebox is not started")
                self.assertFalse(self.config.exists())

    def test_a_client_list_that_is_not_name_equals_key_refuses_rather_than_start_open(self):
        bad = [
            "desktop",  # no key
            "desktop=fbx_one,lap top=fbx_two",  # one bad entry among good ones
            "desktop=",  # empty key
            "=fbx_one",  # empty name
            'desktop=fbx"one',  # would close the YAML string
            "desktop=fbx_one\n  - id: intruder",  # would add a client
        ]
        for clients in bad:
            with self.subTest(clients=clients):
                r = self.boot({**GOOD, "FUSEBOX_CLIENT_KEYS": clients})
                self.assertEqual(r.returncode, 1, r.stdout)
                self.assertIn("refusing to start open to the internet", r.stderr)
                self.assertFalse(self.config.exists())

    def test_a_management_key_that_would_break_the_yaml_is_refused(self):
        for key in ('a"b', "a: b", "a b", "a#b", "a\nhost: 127.0.0.1"):
            with self.subTest(key=key):
                r = self.boot({**GOOD, "FUSEBOX_MANAGEMENT_KEY": key})
                self.assertEqual(r.returncode, 1)
                self.assertIn("FUSEBOX_MANAGEMENT_KEY may only contain", r.stderr)
                self.assertFalse(self.config.exists())

    def test_a_later_boot_keeps_the_config_whatever_the_secrets_say(self):
        self.assertEqual(self.boot(GOOD).returncode, 0)
        first = self.config.read_bytes()
        # Changed secrets, and then none at all: the file on the volume is the source of truth.
        for env in ({"FUSEBOX_MANAGEMENT_KEY": "other", "FUSEBOX_CLIENT_KEYS": "x=y"}, {}):
            with self.subTest(env=sorted(env)):
                r = self.boot(env)
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertNotIn("wrote first config", r.stdout)
                self.assertEqual(self.config.read_bytes(), first)

    @unittest.skipIf(sys.platform == "win32", "Windows files take their folder's permissions")
    def test_the_config_holds_keys_so_only_its_owner_reads_it(self):
        self.assertEqual(self.boot(GOOD).returncode, 0)
        self.assertEqual(self.config.stat().st_mode & 0o077, 0)
        self.assertEqual((self.data / "auths").stat().st_mode & 0o077, 0)


if __name__ == "__main__":
    unittest.main()
