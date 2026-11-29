# Component catalog

`qbox-catalog.json` is generated. Do not edit it: the next run overwrites it.

It lists the module types of the pinned QBox (`qbox.pin.json`) with their
ports, parameters and constructor arguments. VP Studio checks platforms
against it and fills the Add Module and parameter forms from it.

Regenerate it when the pinned QBox commit (a commit of the VP Studio branch of
QBox) changes:

```sh
tools/qbox-catalog/build.sh <qbox>/build
tools/qbox-catalog/qbox-catalog --qbox-src <qbox> --libdir <qbox>/build \
    --out catalog/qbox-catalog.json
```

`tools/qbox-pin/build-qbox.sh` does the same as part of building the pinned
QBox. The details are in `tools/qbox-catalog/README.md`.

The file records where it came from, in `qbox`: the commit, whether the QBox
tree had changes (`dirty`; catalogs made before the VP Studio branch, from a
QBox with VP Studio's patches applied, say true)
and the build folder it read. `VP Studio: Check QBox Version` and the tests
compare that commit with the pin.

It names no folder of the machine it was made on: the tool writes `<qbox>` for
the QBox sources, `<libdir>` for a build folder outside them, `<qbox-catalog>`
for its own folder and `~` for the home folder. So `qbox.libdir` reads
`<qbox>/build`, and a log line reads `In file: <qbox>/systemc-components/...`.
A test checks the bundled catalog for home folders.

Descriptions written by hand are elsewhere: the register descriptions in
`registers/`, the tool's hints in `tools/qbox-catalog/hints.json`.
