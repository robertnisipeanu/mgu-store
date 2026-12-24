# mgu-python

Python 3.12 for the head unit. Repositories whose apps build with Python
(`mgu-repo.json` `"build": {"python": ...}`, docs/PUBLISHING.md) require
it. The updater requires it, so it is installed with the updater
(`first-install`, or before an updater update) and cannot be removed.

| On the unit | |
|---|---|
| `/var/opt/mgu-python/current/bin/python3` | the interpreter, libpython and its libraries built in (it needs the system's glibc 2.17 or newer; the unit has 2.27), its loader set to the unit's `/lib/ld-linux-x86-64.so.2` (the unit has no `/lib64`) |
| `lib/python312.zip` | the standard library's `.py` files and their `.pyc` (beside each `.py`, unchecked hash), imported from the zip without compiling |
| `lib/python3.12/lib-dynload/` | empty: every extension module is built in |
| `ssl/cacert.pem` | CA bundle for builds that download (`SSL_CERT_FILE`) |
| `LICENSES.txt` | the licences of CPython, the libraries built into it, and certifi |

About 36 MB installed, an 18 MB artifact.

`node build.js` (the component's `build`, run by `deploy/hu artifact` and
`release/release.js`; Node 10 or newer and `tar`)
downloads one pinned
[python-build-standalone](https://github.com/astral-sh/python-build-standalone)
release (`cpython-3.12.15+20261003-x86_64-unknown-linux-gnu`,
`install_only_stripped`), verifies its sha256, combines its bundled
`certifi` license with the release's vendored `licenses/`, and writes
`build/python/`.
The zip leaves out the GUI, IDE, test, packaging and 2to3 parts of the
standard library. The download is kept in `MGU_PYTHON_CACHE` (default
`build/download/`) and reused while its sha256 matches. The downloaded Python
compiles the `.pyc`; on a machine other than x86-64 Linux, where it cannot
run, a Python 3.12 does (`$PY312`, else `uv python find 3.12`, else
`python3.12` on `PATH`).

Licences: CPython is under the PSF licence; the interpreter has OpenSSL
(Apache 2.0), libffi, zlib, bzip2, xz, SQLite, mpdecimal, expat and others
built in; the CA bundle is certifi's (MPL 2.0). `LICENSES.txt` holds all
their texts and is installed with it.
