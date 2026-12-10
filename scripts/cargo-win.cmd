@echo off
rem Runs cargo on Windows with Visual Studio's build environment loaded.
rem
rem   scripts\cargo-win.cmd test --locked
rem   scripts\cargo-win.cmd test --locked kiro::
rem   scripts\cargo-win.cmd clippy --locked --all-targets -- -D warnings
rem   scripts\cargo-win.cmd fmt --check
rem
rem Why: from Git Bash, `link.exe` on PATH is the GNU `link` of coreutils, and rustc
rem takes it for Microsoft's linker when it cannot find Visual Studio by itself. Every
rem build then fails with "link: extra operand". Loading vcvars64 first puts the real
rem linker, the libraries and the Windows SDK in front.
rem
rem The build goes to CARGO_TARGET_DIR when that is set, else to target\ here. A full
rem test build takes about 3.5 GB; point it at a drive with room, and at a folder of
rem its own when another checkout is building, as two builds in one folder wait on
rem each other's lock.
setlocal

set "VS="
for %%E in (BuildTools Community Professional Enterprise) do (
  for %%Y in (2022 2019) do (
    for %%P in ("%ProgramFiles(x86)%" "%ProgramFiles%") do (
      if not defined VS if exist "%%~P\Microsoft Visual Studio\%%Y\%%E\VC\Auxiliary\Build\vcvars64.bat" (
        set "VS=%%~P\Microsoft Visual Studio\%%Y\%%E"
      )
    )
  )
)
if not defined VS (
  echo cargo-win: no Visual Studio C++ build tools found. Install "Build Tools for Visual Studio" with the 1>&2
  echo cargo-win: "Desktop development with C++" workload, then run this again. 1>&2
  exit /b 1
)
call "%VS%\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 (
  echo cargo-win: could not load "%VS%\VC\Auxiliary\Build\vcvars64.bat" 1>&2
  exit /b 1
)

where cargo >nul 2>&1
if errorlevel 1 (
  echo cargo-win: cargo is not on PATH. Install Rust from https://rustup.rs 1>&2
  exit /b 1
)

cargo %*
exit /b %errorlevel%
