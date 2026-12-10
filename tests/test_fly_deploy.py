"""deploy/fly/deploy.sh: creating and updating the hosted Fusebox on Fly.io.

flyctl and curl are stand-ins that remember what exists and log every call, so the tests
check what the script would ask Fly.io to do without an account or a network.
"""

from pathlib import Path
import re
import shutil
import tempfile
import unittest

import shell_harness as sh

DEPLOY = sh.ROOT / "deploy" / "fly"

# What a Fly.io account answers: nothing exists until it is created.
FLY = r"""
D="$FLY_STUB_STATE"; mkdir -p "$D"
line=""; for a in "$@"; do case "$a" in FUSEBOX_*=*) line="$line ${a%%=*}=<secret>";; *) line="$line $a";; esac; done
echo "fly$line" >> "$D/calls.log"
case "$1 ${2:-}" in
  "auth whoami") [ -f "$D/signed-out" ] && exit 1; echo "me@example.invalid" ;;
  "status -a") [ -f "$D/app" ] ;;
  "apps list") [ -f "$D/app" ] && echo "$(cat "$D/app")  personal  deployed"; true ;;
  "apps create") [ -f "$D/name-taken" ] && exit 1; echo "$3" > "$D/app" ;;
  "volumes list") [ -f "$D/volume" ] && echo "vol_1 created fusebox_data 2GB"; true ;;
  "volumes create") echo "$*" > "$D/volume" ;;
  "secrets list") [ -f "$D/secrets" ] && echo "FUSEBOX_MANAGEMENT_KEY  digest"; true ;;
  "secrets set") printf '%s\n' "$@" | grep '^FUSEBOX_' > "$D/secrets" ;;
  "ips list")
    if [ -f "$D/v4" ] || [ -f "$D/v6" ]; then
      case " $* " in
        *" --json "*)
          printf '['
          [ -f "$D/v6" ] && printf '{"Address": "2a09:8280:1::aa:bb", "Type": "v6"}'
          [ -f "$D/v6" ] && [ -f "$D/v4" ] && printf ','
          [ -f "$D/v4" ] && printf '{"Address": "66.241.125.65", "Type": "shared_v4"}'
          printf ']\n' ;;
        *) [ -f "$D/v6" ] && echo "v6 2a09:8280:1::aa:bb public"; [ -f "$D/v4" ] && echo "v4 66.241.125.65 public (shared)"; true ;;
      esac
    fi ;;
  "ips allocate-v4") touch "$D/v4" ;;
  "ips allocate-v6") touch "$D/v6" ;;
  "deploy "*) echo "deployed" ;;
  *) echo "fly stand-in: unexpected call: $*" >&2; exit 9 ;;
esac
"""

# The health check of the deployed app: answers unless the test says the app is down.
CURL = r"""
echo "curl $*" >> "$FLY_STUB_STATE/calls.log"
[ -f "$FLY_STUB_STATE/app-down" ] && exit 22
exit 0
"""


@unittest.skipUnless(sh.BASH, "needs bash")
class FlyDeploy(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        # The script writes its keys file beside itself: run a copy, never the checkout's.
        self.here = root / "fly"
        shutil.copytree(DEPLOY, self.here, ignore=shutil.ignore_patterns(".keys-*"))
        self.stubs = root / "bin"
        self.stubs.mkdir()
        self.state = root / "state"
        self.state.mkdir()
        sh.write_stub(self.stubs, "fly", FLY)
        sh.write_stub(self.stubs, "curl", CURL)

    def deploy(self, *args, env=None, stubs=True):
        base = {"FLY_STUB_STATE": sh.posix(self.state), "FUSEBOX_WAIT_TRIES": "1"}
        return sh.run(self.here / "deploy.sh", args, {**base, **(env or {})}, stubs=self.stubs if stubs else None)

    def calls(self, prefix="fly"):
        log = self.state / "calls.log"
        lines = log.read_text(encoding="utf-8").splitlines() if log.exists() else []
        return [line for line in lines if line.startswith(prefix)]

    def keys(self, app="hibox-test"):
        return (self.here / f".keys-{app}.txt").read_text(encoding="utf-8")

    def test_a_first_deploy_creates_the_app_volume_addresses_and_keys_then_deploys(self):
        r = self.deploy("hibox-test")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        calls = self.calls()
        order = [c.split(" -a ")[0] if " -a " in c else c for c in calls]
        for step in ["fly apps create hibox-test", "fly volumes create fusebox_data", "fly secrets set", "fly deploy"]:
            self.assertTrue(any(o.startswith(step) for o in order), f"{step!r} missing from {calls}")
        position = lambda start: next(i for i, c in enumerate(calls) if c.startswith(start))
        self.assertLess(position("fly apps create"), position("fly volumes create"))
        self.assertLess(position("fly ips allocate-v4"), position("fly secrets set"), "addresses exist before the first config names them")
        self.assertLess(position("fly secrets set"), position("fly deploy"))
        self.assertIn("Fusebox is up at https://hibox-test.fly.dev", r.stdout)

    def test_the_volume_is_two_gigabytes_in_the_chosen_region(self):
        self.assertEqual(self.deploy("hibox-test").returncode, 0)
        volume = next(c for c in self.calls() if c.startswith("fly volumes create"))
        # Under 1GiB free the dashboard reports the disk almost full, which a 1GB volume always is.
        self.assertIn("-s 2", volume)
        self.assertIn("-r sin", volume)

        self.setUp()
        self.assertEqual(self.deploy("hibox-test", "nrt").returncode, 0)
        self.assertIn("-r nrt", next(c for c in self.calls() if c.startswith("fly volumes create")))
        self.assertIn("--primary-region nrt", next(c for c in self.calls() if c.startswith("fly deploy")))

    def test_only_a_shared_ipv4_is_asked_for_because_the_free_plan_has_no_dedicated_one(self):
        self.assertEqual(self.deploy("hibox-test").returncode, 0)
        v4 = [c for c in self.calls() if c.startswith("fly ips allocate-v4")]
        self.assertEqual(len(v4), 1)
        self.assertIn("--shared", v4[0])

    def test_one_machine_is_deployed_from_the_named_release_without_a_stale_cache(self):
        r = self.deploy("hibox-test", env={"FUSEBOX_VERSION": "v0.18.0-hibox.2"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("release: v0.18.0-hibox.2", r.stdout)
        deploy = next(c for c in self.calls() if c.startswith("fly deploy"))
        self.assertIn("--ha=false", deploy, "the volume, and so the sign-ins, belong to one machine")
        self.assertIn("--no-cache", deploy, "a cached layer would keep the previous release")
        # The stand-in hides every FUSEBOX_*=value it is given, the release tag among them.
        self.assertIn("--build-arg FUSEBOX_VERSION=<secret>", deploy)
        self.assertIn("-a hibox-test", deploy)

    def test_the_secrets_seed_a_management_key_one_key_per_client_and_the_apps_own_addresses(self):
        self.assertEqual(self.deploy("hibox-test").returncode, 0)
        secrets = dict(line.split("=", 1) for line in (self.state / "secrets").read_text(encoding="utf-8").splitlines())
        self.assertRegex(secrets["FUSEBOX_MANAGEMENT_KEY"], r"^mgmt_[a-f0-9]{48}$")
        pairs = dict(p.split("=") for p in secrets["FUSEBOX_CLIENT_KEYS"].split(","))
        self.assertEqual(sorted(pairs), ["desktop", "laptop"])
        for key in pairs.values():
            self.assertRegex(key, r"^fbx_[a-f0-9]{48}$")
        self.assertEqual(len(set(pairs.values()) | {secrets["FUSEBOX_MANAGEMENT_KEY"]}), 3, "every key is its own")
        # Fly's proxy appends the app's public address to X-Forwarded-For; it must be looked past.
        self.assertEqual(
            secrets["FUSEBOX_TRUSTED_PROXIES"].split(","),
            ["172.16.0.0/12", "fdaa::/16", "2a09:8280:1::aa:bb", "66.241.125.65"],
        )

    def test_the_keys_are_saved_beside_the_script_and_never_printed(self):
        r = self.deploy("hibox-test")
        self.assertEqual(r.returncode, 0)
        saved = self.keys()
        secrets = (self.state / "secrets").read_text(encoding="utf-8")
        for key in re.findall(r"(?:mgmt|fbx)_[a-f0-9]{48}", secrets):
            self.assertIn(key, saved)
            self.assertNotIn(key, r.stdout + r.stderr)
        self.assertIn("client desktop", saved)
        self.assertIn("client laptop", saved)
        self.assertEqual((DEPLOY.parent.parent / ".gitignore").read_text(encoding="utf-8").count("/deploy/fly/.keys-*.txt"), 1)

    def test_a_client_is_made_for_each_name_asked_for(self):
        r = self.deploy("hibox-test", env={"FUSEBOX_CLIENTS": "desktop laptop phone"})
        self.assertEqual(r.returncode, 0, r.stderr)
        secrets = (self.state / "secrets").read_text(encoding="utf-8")
        self.assertEqual(len(re.findall(r"\b(?:desktop|laptop|phone)=fbx_", secrets)), 3)

        self.setUp()
        r = self.deploy("hibox-test", env={"FUSEBOX_CLIENTS": "desk,top"})
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("client name 'desk,top'", r.stderr)
        self.assertFalse((self.state / "secrets").exists())

    def test_a_second_run_creates_nothing_again_and_keeps_the_keys(self):
        self.assertEqual(self.deploy("hibox-test").returncode, 0)
        saved = self.keys()
        (self.state / "calls.log").unlink()
        r = self.deploy("hibox-test")
        self.assertEqual(r.returncode, 0, r.stderr)
        calls = self.calls()
        for never in ["fly apps create", "fly volumes create", "fly secrets set", "fly ips allocate"]:
            self.assertFalse(any(c.startswith(never) for c in calls), f"{never!r} ran again: {calls}")
        self.assertEqual(len([c for c in calls if c.startswith("fly deploy")]), 1, "an update is a deploy")
        self.assertEqual(self.keys(), saved)

    def test_it_stops_before_touching_fly_when_the_request_cannot_work(self):
        r = self.deploy()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("usage: bash deploy/fly/deploy.sh <app-name>", r.stderr)

        for name in ["Bad_Name", "-leading", "a", "has space"]:
            with self.subTest(name=name):
                r = self.deploy(name)
                self.assertNotEqual(r.returncode, 0)
                self.assertIn("app name:", r.stderr)
        self.assertEqual(self.calls(), [], "nothing was asked of Fly.io")

        (self.state / "signed-out").touch()
        r = self.deploy("hibox-test")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("not signed in to Fly.io", r.stderr)
        self.assertEqual(self.calls(), ["fly auth whoami"])

    def test_it_says_how_to_install_flyctl_when_there_is_none(self):
        (self.stubs / "fly").unlink()
        r = self.deploy("hibox-test")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("flyctl is not installed", r.stderr)

    def test_flyctl_under_its_long_name_is_used_too(self):
        (self.stubs / "fly").rename(self.stubs / "flyctl")
        r = self.deploy("hibox-test")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(any(c.startswith("fly deploy") for c in self.calls()))

    def test_a_taken_app_name_ends_the_deploy_with_nothing_half_made(self):
        (self.state / "name-taken").touch()
        r = self.deploy("hibox-test")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("could not create hibox-test", r.stderr)
        self.assertFalse(any(c.startswith(("fly volumes create", "fly secrets set", "fly deploy")) for c in self.calls()))

    def test_an_app_that_does_not_answer_is_a_warning_with_where_to_look(self):
        (self.state / "app-down").touch()
        r = self.deploy("hibox-test")
        self.assertEqual(r.returncode, 0, "the deploy itself succeeded")
        self.assertIn("is not answering yet", r.stderr)
        self.assertIn("logs -a hibox-test", r.stderr)
        self.assertNotIn("Fusebox is up at", r.stdout)


if __name__ == "__main__":
    unittest.main()
