# Testing HiBox

HiBox is this fork of Fusebox. `docs/testing-procedure.md` describes how upstream tests on
its own machines; this page is what the fork adds, and how to run everything on a Windows
or macOS machine of your own.

GitHub's CI workflow runs on every push to `kiro` (Linux, macOS and Windows, about 15
minutes). The fork has no `fast-test` machines, so that run is the check that counts; the
repository variable `BEAST_RUNNERS` is `off` there, which keeps the Linux job on GitHub's own
runners. Look at it with `gh run list -R hiepnhoc/FuseBox --workflow ci.yml`.

## Run the tests

| What | Command | About |
|---|---|---|
| Rust: the whole suite | `cargo test --locked` | 7 minutes the first time, a few after a change |
| Rust: one area | `cargo test --locked kiro::` | seconds once built |
| Rust: lints as CI runs them | `cargo clippy --locked --all-targets -- -D warnings` | |
| Rust: formatting | `cargo fmt --check` | |
| Dashboard | `node --test tests/*.test.cjs` | 20 seconds |
| Install and deploy scripts, benchmarks | `python -m unittest discover -s tests -p "test_*.py"` | 1 to 2 minutes |

**On Windows, run cargo through `scripts\cargo-win.cmd`**, with the same arguments:

```
scripts\cargo-win.cmd test --locked
```

From Git Bash, `link.exe` is coreutils' `link`, and a plain `cargo` fails every build with
"link: extra operand". The script loads Visual Studio's environment first. It needs the
"Desktop development with C++" workload of Build Tools for Visual Studio, and Rust from
rustup; `rust-toolchain.toml` picks the version.

A test build takes about 3.5 GB. Set `CARGO_TARGET_DIR` to a folder on a drive with room,
and to a folder of its own if another checkout is building at the same time.

Some tests pass on Linux, where CI runs the dashboard and Python tests, and fail on
Windows for reasons of the system, not of the code: two dashboard tests about local time
zones (Node's time zone data differs), and upstream's Python tests of its benchmark and
maintenance scripts (`test_context_benchmark`, `test_keeper_retirement` and others), which
use POSIX-only calls. The fork's own script tests below pass on Windows, Linux and macOS.

The dashboard has two kinds of tests. Most load one script and call its functions. The
`tests/ui-*.test.cjs` files built on `tests/support/dashboard.cjs` open the whole page: the
real `index.html` and scripts, on a small DOM of our own (`tests/support/dom.cjs`), against
a made-up server. A test opens a page, clicks and types, and reads what is shown and sent:

```js
const page = await open('#/accounts', { server: { 'POST /accounts/claude%3Aone/toggle': () => { throw fail(500, 'the disk is full'); } } });
await page.click('#acct-list [data-act="toggle"][data-id="claude:one"]');
assert.match(page.toast(), /the disk is full/);
```

Timers stand still until `page.advance(ms)`. It draws nothing, so look at a change of
layout in a browser. On Windows, git may check files out with CRLF line ends, and many of
the dashboard tests then fail; run them on a copy with LF ends
(`git -c core.autocrlf=false checkout-index -a --prefix=<folder>/`).

Clippy is part of CI on Linux only. On Windows it also reports two of upstream's functions
in `src/usage/collector.rs` as never used (`read_quota`, `record_quota`): they are called
only on Unix. That is upstream's to fix; a Clippy run on Windows is clean apart from them.

## What the fork's script tests cover

The install and deploy scripts run on other people's machines and, for Fly.io, on a
server the internet can reach. They are run for real in the tests, against stand-ins.

| File | Runs | Stand-ins |
|---|---|---|
| `tests/test_fly_entrypoint.py` | `deploy/fly/entrypoint.sh` | Fusebox itself |
| `tests/test_fly_deploy.py` | `deploy/fly/deploy.sh` | `flyctl`, `curl` |
| `tests/test_install_sh.py` | `install/install.sh`, as Linux and as macOS | `uname`, `systemctl`, `launchctl`, `loginctl`, a local release server |
| `tests/test_install_ps1.py` | `install/install.ps1` | a local release server, a `fusebox.exe` built on the spot |

`tests/shell_harness.py` gives a script a closed `PATH`: the stand-ins and the shell's own
tools, nothing else. A script under test cannot reach a real `flyctl`, a real service
manager, or a Fusebox installed on the machine.

Two settings exist for these tests and are otherwise left unset: `FUSEBOX_DOWNLOAD_URL`
(where the installers fetch release files) and `FUSEBOX_PORT`.

### What is not run

- `install.ps1` without `-NoService`, and with `-Uninstall`. They stop every running
  `fusebox`, register or remove the `Fusebox` scheduled task and edit the user's `PATH`.
  On a developer's machine that would act on the real installation. Its syntax and the
  launcher it writes are checked; registering the task is not.
- `install.ps1` is run only on Windows. On Linux and macOS only its syntax is checked.
- `deploy/fly/Dockerfile`. Building it needs Docker and downloads a release.
- Anything against Fly.io itself. After a real deploy, check by hand that the app answers,
  that a request without a key gets 401, and that Activity → Requests shows your own address.

## Adding a test

- A Rust function: a `#[test]` in the file's own `tests` module. Fork code lives in its
  own files (`src/kiro.rs`, `src/muse/`, `src/procs/`, `src/usage/sync.rs`), which keeps
  merges from upstream small; put new fork code and its tests there too.
- A script: a case in its `tests/test_*.py`. Give the script a stand-in for anything that
  reaches outside the test's temporary folder.
- Do not skip or weaken a test to make it pass. A test that cannot run somewhere says why
  in its `skip` message.
