# QBox version pinning

Each VP Studio release is tested with one QBox commit: a commit of the
**VP Studio branch of QBox**. The branch is upstream QBox (a release tag) plus
VP Studio's commits:
- the MTTCG fix that registers a woken CPU's quantum keeper (multi-CPU
  platforms start reliably without `keep_alive`);
- VP Studio's components in `systemc-components/`: `probes` (`tracer`,
  `signal_tracer`), `debug_dap` (the OpenOCD debug port), `perf` (the
  performance models) and `sim_agent` (the sim agent);
- the libqemu patch that registers the device state for checkpoints, applied
  after QBox fetches libqemu at configure time (`PATCH_COMMAND` in
  `package-lock.cmake`; a reconfigure leaves an applied patch alone).

So QBox's own build makes everything VP Studio needs, including
`build/sim_agent.so`; VP Studio carries no patches and builds no simulator code
itself. The pin is recorded in [`qbox.pin.json`](../../qbox.pin.json) at the
root of the extension (`pinVersion` 2):

| Field | Meaning |
|---|---|
| `qbox.upstream`, `qbox.base` | The upstream QBox and the release tag the branch is based on. |
| `qbox.branch`, `qbox.tag`, `qbox.commit` | The VP Studio branch, the tag of the tested commit and the commit itself (full 40-character hash). |
| `qbox.repository` | Where the branch is cloned from. `null` while it is not published (`qbox.note` says so); Build QBox then works only on a checkout you already have. |
| `libqemu.tag` | The libqemu version QBox's CMake fetches (and patches). |
| `build.preset`, `build.libqemuTargets` | How it is built: the QBox CMake preset and the libqemu targets. |
| `image` | Name and base of the container image (see [`tools/container`](../container/README.md)). |
| `tested` | Platforms verified with this commit. |

QBox's `package-lock.cmake` fixes the versions of SystemC, CCI, SCP and libqemu,
so the QBox commit pins all of them.

A QBox source tree is the VP Studio branch when it has
`systemc-components/sim_agent/CMakeLists.txt` (and `systemc-components/probes`).

## Check the host's packages

```sh
tools/qbox-pin/check-deps.sh [--preset NAME] [--tsv]
```

Checks what QBox's build needs from the host: cmake 3.21 or newer, make, git,
pkg-config, ninja, the preset's
compiler (gcc/g++, clang/clang++, lld for clang-lto), python3 with venv and its
headers; the libraries QBox's CMakeLists.txt asks for (libelf, libzip,
glib-2.0, libfdt, asio) and those QBox's libqemu configure enables (pixman,
slirp, SDL2, epoxy, libjpeg, virglrenderer). Libraries are looked up with
pkg-config, which honours `PKG_CONFIG_PATH`. Exit code 1 when something is
missing, with the Ubuntu package names and, on Debian or Ubuntu, the
`sudo apt install` line. `--tsv` prints one line per check for VP Studio's
Build QBox view. When QBox's dependencies change (CMakeLists.txt, libqemu's
configure options in its CMake), update this list.

## Build the pinned QBox

```sh
tools/qbox-pin/build-qbox.sh [--jobs N] [--targets "aarch64"] [--no-catalog] DIR
```

The script:
0. Checks the host's tools and development libraries with `check-deps.sh`
   (above) and stops, listing what is missing and the `apt install` command,
   before cloning or downloading anything. `--no-deps-check` skips this.
1. Reuses the QBox checkout `DIR`, or clones the branch into it when
   `qbox.repository` is set. While the branch is not published, `DIR` must
   already be a checkout of it (clone it from a copy you have:
   `git clone -b vp-studio <your copy> DIR`); the script says so and stops.
2. Checks out the pinned commit, if `DIR` has it. It refuses to check out over
   local changes to tracked files; `--no-checkout` builds `DIR` as it is.
3. Refuses to go on when `DIR` is not the VP Studio branch (no
   `systemc-components/sim_agent`), saying what to do. `--force` builds it
   anyway, without the sim agent.
4. Configures with the preset (CPM fetches libqemu and applies its patch) and
   builds. The VP Studio branch's build must produce `build/sim_agent.so`.
5. Regenerates the component catalog, unless `--no-catalog` is given. It
   compares the module types with the catalog bundled with the extension.

| Output | Contents |
|---|---|
| `DIR/build/platforms-vp` | The simulator and its module libraries (`probes.so`, `debug_dap.so`, `perf.so`, …). |
| `DIR/build/sim_agent.so` | The sim agent, plus its `sim_agent.json` (version and QBox commit), built by QBox. |
| `DIR/build/vp-studio/qbox-catalog.json` | The component catalog of this build (not with `--no-catalog`). |
| `DIR/build/vp-studio-build-info.json` | The commit, branch, tag, targets and build time. |

With `--no-catalog` (the way VP Studio's Build QBox runs it) nothing is
written outside `DIR/build`: the QBox source tree gets no untracked
`vp-studio/` folder.

`--no-agent` and `--no-patches`, options of older versions, are accepted and
ignored. A QBox patched by an older VP Studio (patches 0001–0003 and the
libqemu patch applied by hand or by this script) is not the VP Studio branch:
switch to the branch and build again.

The build needs network access (CMake fetches the dependencies) and the
packages `check-deps.sh` lists.

`--targets` builds fewer libqemu targets, which is quicker. Module types for
the missing architectures still appear in the catalog.

## Version check in VS Code

When VP Studio starts a simulation, it compares:
- the pinned commit;
- the commit of the simulator's QBox, read from the `CMakeCache.txt` of the
  build and then the git checkout of its source, and whether that source is
  the VP Studio branch;
- the commit the component catalog was made from;
- the commit the sim agent was built against, read from `sim_agent.json`
  next to the library (QBox's build writes it).

Any mismatch shows a warning. Starting is not blocked. "Don't Show Again"
silences that exact set of mismatches. **VP Studio: Check QBox Version** writes
the full comparison to the VP Studio output; it ends with "Everything matches"
when there is nothing to report.

The commits matter for different reasons:
- **Sim agent.** A mismatch can stop the simulator from loading it, or crash
  it, because the module ABI changes between QBox versions. Since the agent is
  built with QBox, rebuilding QBox rebuilds it.
- **Catalog.** A mismatch makes the module, port and parameter checks
  unreliable.

VP Studio looks for the sim agent in this order: the setting
`vpStudio.simAgent.library`; `sim_agent.so` next to the simulator; then where
older VP Studio versions built it themselves (the extension's user data folder
`build/sim-agent/`, or `tools/sim-agent/` in the extension folder), for a QBox
built before the VP Studio branch. On a remote host: `sim_agent.so` next to
`vpStudio.remote.executable`, then `~/.vp-studio/build/sim-agent/`.

## Changing the pinned commit

1. Commit to the VP Studio branch of QBox (or rebase it on a new upstream
   tag) and tag the commit (`v<upstream>-vp<n>`).
2. Update `qbox.commit`, `qbox.tag`, `qbox.date` (and `qbox.base`,
   `libqemu.tag` when the upstream base changed) in `qbox.pin.json`.
3. Build it with `build-qbox.sh`.
4. Copy `DIR/build/vp-studio/qbox-catalog.json` to `catalog/qbox-catalog.json`.
5. Run the tests: `npm test`. One test checks that the bundled catalog comes
   from the pinned commit.
6. Boot the platforms listed in `tested` and update the list.
