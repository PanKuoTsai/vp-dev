#!/usr/bin/env bash
# Build the container image for the QBox commit pinned in qbox.pin.json: the
# VP Studio branch of QBox.
# usage: tools/container/build-image.sh [--jobs N] [--qbox DIR]   (docker, or podman)
#   --qbox DIR   a checkout of the VP Studio branch to build from; needed while
#                qbox.pin.json names no repository (the branch is not
#                published yet), otherwise the image clones it
# The image is tagged NAME:qbox-<first 12 characters of the commit>.
set -euo pipefail
studio="$(cd "$(dirname "$0")/../.." && pwd)"
engine="${VP_CONTAINER_ENGINE:-$(command -v docker || command -v podman || true)}"
[ -n "$engine" ] || { echo "neither docker nor podman found (set VP_CONTAINER_ENGINE)" >&2; exit 1; }
jobs=""
qbox=""
while [ $# -gt 0 ]; do
  case "$1" in
    --jobs) jobs="$2"; shift 2 ;;
    --qbox) qbox="$2"; shift 2 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done
read -r name commit base repo < <(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["image"]["name"], d["qbox"]["commit"], d["image"]["base"], d["qbox"].get("repository") or "-")' "$studio/qbox.pin.json")
tag="$name:qbox-${commit:0:12}"
# The named build context "qbox": the given checkout, or an empty folder that
# build-qbox.sh clones the pinned QBox into.
if [ -z "$qbox" ]; then
  [ "$repo" != "-" ] || { echo "qbox.pin.json names no repository for the VP Studio branch of QBox (not published yet): give a checkout of it with --qbox DIR" >&2; exit 2; }
  qbox="$(mktemp -d)"
  trap 'rmdir "$qbox"' EXIT
fi
"$engine" build -t "$tag" --build-arg BASE="$base" --build-arg JOBS="$jobs" --build-context qbox="$qbox" -f "$studio/tools/container/Dockerfile" "$studio"
echo "built $tag"
