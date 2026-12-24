# mgu-store-guard

The Store needs its own updater: the updater gives its secret to the Store
named in its `updater.conf`, and updates the Store and its tools from the
built-in source. Another Store that installs an updater of its own
under the id `mgu-updater` takes both away: the Store's Wi-Fi, Remove,
Restart and other protected requests answer `forbidden`.

Two things keep the Store's updater and deploy tool in place:

- The deploy tool refuses another Store's `mgu-updater` or `mgu-deploy`
  while the Store is installed (`foreignStore` in `deploy/unit/mgu-deploy.js`).
- This tool looks at each start of the head unit, before the updater runs
  (`guard.sh`), in safe mode too. When another Store's updater or deploy tool is there, by a
  way other than the deploy tool, it installs the ones it carries. They
  update from the built-in source as usual afterwards.

The updater is the Store's when its `updater.conf` has `store_app =
robertn_store`, `builtin_repo = robertnisipeanu/mgu-store` and no
`builtin_url`; the deploy tool, when its `STORE_APP` is `robertn_store`.
A branch or fork that leaves these as they are counts as the Store's, so
its tools can be tested. Without the Store installed, neither does anything.

Another Store works beside this one with the same updater
(docs/PUBLISHING.md, "Another Store").

`test/run.sh` tests `guard.sh`.
