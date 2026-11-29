#!/usr/bin/env bash
# Build the QBox pinned in qbox.pin.json: the VP Studio branch of QBox
# (upstream QBox plus VP Studio's fixes and components: the sim agent, the
# probes, debug_dap, the perf models, and the libqemu patch QBox applies at configure time).
# QBox's own build makes the simulator and the sim agent; this script can
# also build the component catalog against it.
#
# usage: tools/qbox-pin/build-qbox.sh [options] DEST
#   DEST              QBox checkout to reuse (or to clone into, when the pin
#                     names a repository: qbox.repository)
#   --jobs N          parallel build jobs (default: number of CPUs)
#   --targets LIST    libqemu targets, ";"-separated (default: from the pin)
#   --no-catalog      do not regenerate the component catalog
#   --preset NAME     CMake configure preset (default: from the pin)
#   --no-checkout     build DEST as it is when it is not at the pinned commit
#                     (default: check out the pinned commit, if DEST has no
#                     local changes to tracked files and has that commit)
#   --cpm-cache DIR   CPM source cache for QBox's dependencies, given to the
#                     first configure as -DCPM_SOURCE_CACHE (default: QBox's
#                     own choice: DEST/Packages when it exists, else build/_deps)
#   --no-deps-check   do not check the host's tools and libraries first
#                     (check-deps.sh) before cloning and configuring
#   --force           build DEST even when it is not the VP Studio branch
#                     (no systemc-components/sim_agent: no sim agent then)
#   --no-agent, --no-patches
#                     accepted for older callers and ignored: the VP Studio
#                     branch has no patches to apply and builds the agent itself
#
# Results:
#   DEST/build/platforms-vp          the simulator and its module libraries
#   DEST/build/sim_agent.so          the sim agent (and sim_agent.json), built by QBox
#   DEST/build/vp-studio/qbox-catalog.json component catalog of this build (not with --no-catalog)
#   DEST/build/vp-studio-build-info.json  what was built, from which commit
# With --no-catalog nothing is written outside DEST/build, so the QBox source
# tree gets no untracked folder.
#
# QBox's own CMake fetches SystemC, CCI, SCP and libqemu at versions fixed by
# its package-lock.cmake (and patches libqemu), so the QBox commit pins all of
# them. The build needs network access and the packages check-deps.sh lists.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
studio="$(cd "$here/../.." && pwd)"
pin="$studio/qbox.pin.json"
jobs="$(nproc)"
targets=""
catalog=1
cpm=""
preset_opt=""
checkout=1
depscheck=1
force=0
dest=""
while [ $# -gt 0 ]; do
  case "$1" in
    --jobs) jobs="$2"; shift 2 ;;
    --targets) targets="$2"; shift 2 ;;
    --no-catalog) catalog=0; shift ;;
    --cpm-cache) cpm="$2"; shift 2 ;;
    --preset) preset_opt="$2"; shift 2 ;;
    --no-checkout) checkout=0; shift ;;
    --no-deps-check) depscheck=0; shift ;;
    --force) force=1; shift ;;
    --no-agent|--no-patches) echo "note: $1 is ignored (the VP Studio branch of QBox builds the sim agent and needs no patches)" >&2; shift ;;
    -h|--help) sed -n '2,39p' "$0"; exit 0 ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) dest="$1"; shift ;;
  esac
done
[ -n "$dest" ] || { echo "usage: build-qbox.sh [--jobs N] [--targets LIST] [--preset NAME] [--cpm-cache DIR] [--no-checkout] [--no-catalog] [--no-deps-check] [--force] DEST" >&2; exit 2; }

if [ "$depscheck" = 1 ] && ! command -v python3 >/dev/null 2>&1; then
  bash "$here/check-deps.sh" --preset "${preset_opt:-gcc}"; exit 1
fi
# A value of the pin; null and missing values are empty.
pinval() { python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
for k in sys.argv[2].split("."):
    d = d.get(k) if isinstance(d, dict) else None
print("" if d is None else ";".join(d) if isinstance(d, list) else d)' "$pin" "$1"; }
repo="$(pinval qbox.repository)"
commit="$(pinval qbox.commit)"
branch="$(pinval qbox.branch)"
tag="$(pinval qbox.tag)"
preset="${preset_opt:-$(pinval build.preset)}"
[ -n "$targets" ] || targets="$(pinval build.libqemuTargets)"
what="the VP Studio branch of QBox (branch ${branch:-vp-studio}${tag:+, tag $tag}, commit ${commit:0:12})"

# Missing host packages would stop CMake or libqemu's configure halfway (after
# cloning and downloading the dependencies); say all of them now.
if [ "$depscheck" = 1 ]; then
  echo "== checking the host's tools and libraries (check-deps.sh; --no-deps-check skips this)"
  bash "$here/check-deps.sh" --preset "$preset" || exit 1
fi

if [ ! -d "$dest/.git" ]; then
  if [ -z "$repo" ]; then
    cat >&2 <<EOF
$dest is not a QBox checkout, and qbox.pin.json names no repository to clone
$what from: it is not published yet.
Clone or copy it from a local copy you have, then run this again:
  git clone -b ${branch:-vp-studio} <your copy> $dest
A public fork will replace this step.
EOF
    exit 1
  fi
  echo "== cloning $what from $repo"
  mkdir -p "$dest"
  git -C "$dest" init -q
  git -C "$dest" remote add origin "$repo"
fi
dest="$(cd "$dest" && pwd)"
echo "== QBox $commit${tag:+ ($tag)}"
if ! git -C "$dest" cat-file -e "$commit^{commit}" 2>/dev/null && [ -n "$repo" ]; then
  if git -C "$dest" remote get-url origin >/dev/null 2>&1 && [ "$(git -C "$dest" remote get-url origin)" = "$repo" ]; then
    git -C "$dest" fetch -q --depth 1 origin "$commit"
  else
    git -C "$dest" fetch -q --depth 1 "$repo" "$commit"
  fi
fi
head="$(git -C "$dest" rev-parse -q --verify HEAD 2>/dev/null || true)"
if [ "$head" = "$commit" ]; then
  echo "== already at $commit"
elif [ "$checkout" = 0 ] && [ -n "$head" ]; then
  echo "== $dest is at $head, not the pinned $commit: building it as it is (--no-checkout)"
elif ! git -C "$dest" cat-file -e "$commit^{commit}" 2>/dev/null; then
  if [ -n "$head" ]; then
    echo "== $dest does not have the pinned commit $commit; building it as it is (at $head)" >&2
  else
    echo "$dest does not have the pinned commit $commit" >&2
    exit 1
  fi
else
  if [ -n "$(git -C "$dest" status --porcelain --untracked-files=no 2>/dev/null)" ]; then
    echo "$dest has local changes to tracked files; refusing to check out over them" >&2
    exit 1
  fi
  git -C "$dest" -c advice.detachedHead=false checkout -q "$commit"
fi

# Only the VP Studio branch has the sim agent and VP Studio's components.
vp_branch=0
if [ -f "$dest/systemc-components/sim_agent/CMakeLists.txt" ] && [ -d "$dest/systemc-components/probes" ]; then vp_branch=1; fi
if [ "$vp_branch" = 0 ]; then
  if [ "$force" = 0 ]; then
    cat >&2 <<EOF
QBox at $dest is not the VP Studio branch (no systemc-components/sim_agent).
Use $what:
EOF
    if [ -n "$repo" ]; then echo "  check it out from $repo, or run this again on an empty folder to clone it" >&2
    else echo "  it is not published yet: clone or check it out from a local copy you have (git clone -b ${branch:-vp-studio} <your copy> <folder>)" >&2; fi
    echo "--force builds this QBox anyway, without the sim agent." >&2
    exit 1
  fi
  echo "== warning: $dest is not the VP Studio branch; building it anyway (--force), without the sim agent" >&2
fi

cpm_args=()
if [ -n "$cpm" ]; then
  mkdir -p "$cpm"
  cpm_args=(-DCPM_SOURCE_CACHE="$(cd "$cpm" && pwd)")
fi
echo "== configure (preset $preset, libqemu targets $targets${cpm:+, CPM cache $cpm})"
(cd "$dest" && cmake --preset "$preset" -DLIBQEMU_TARGETS="$targets" ${cpm_args[@]+"${cpm_args[@]}"})
echo "== build ($jobs jobs)"
cmake --build "$dest/build" -j "$jobs"
[ -x "$dest/build/platforms-vp" ] || { echo "build finished without build/platforms-vp" >&2; exit 1; }
if [ "$vp_branch" = 1 ] && [ ! -f "$dest/build/sim_agent.so" ]; then
  echo "build finished without build/sim_agent.so, which the VP Studio branch builds" >&2
  exit 1
fi
[ -f "$dest/build/sim_agent.so" ] && echo "== sim agent: $dest/build/sim_agent.so"

if [ "$catalog" = 1 ]; then
  out="$dest/build/vp-studio"
  mkdir -p "$out"
  echo "== component catalog"
  bash "$studio/tools/qbox-catalog/build.sh" "$dest/build" "$out/qbox-catalog-tool"
  "$out/qbox-catalog-tool" --qbox-src "$dest" --libdir "$dest/build" --jobs "$jobs" \
      --hints "$studio/tools/qbox-catalog/hints.json" --out "$out/qbox-catalog.json"
  # Compare with the catalog bundled with the extension: they should list the
  # same module types when the bundled one was made from the pinned commit.
  python3 - "$studio/catalog/qbox-catalog.json" "$out/qbox-catalog.json" <<'EOF'
import json, sys
a, b = (json.load(open(f)) for f in sys.argv[1:3])
ta, tb = set(a["modules"]), set(b["modules"])
print(f"bundled catalog: {len(ta)} types from {a['qbox']['commit'][:12]}; this build: {len(tb)} types")
if ta - tb: print("  only in the bundled catalog:", ", ".join(sorted(ta - tb)))
if tb - ta: print("  only in this build:", ", ".join(sorted(tb - ta)))
EOF
fi

built="$(git -C "$dest" rev-parse -q --verify HEAD 2>/dev/null || true)"
python3 - "$dest/build/vp-studio-build-info.json" "${built:-$commit}" "$commit" "$branch" "$tag" "$repo" "$targets" "$vp_branch" <<'EOF'
import json, sys, datetime
out, built, pinned, branch, tag, repo, targets, vp = sys.argv[1:]
json.dump({"qbox": {"commit": built, "pinned": pinned, "branch": branch or None, "tag": tag or None,
                    "repository": repo or None, "vpBranch": vp == "1"},
           "libqemuTargets": targets.split(";"),
           "built": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")},
          open(out, "w"), indent=2)
EOF
echo "== done: $dest/build/platforms-vp"
