# vsomeip 2 public headers

`interface/vsomeip/` is the public API of COVESA vsomeip
(https://github.com/COVESA/vsomeip), tag 2.14.16 (commit
ee44d19e0a3773adcda3bace073c66e334a3e6a7). MPL-2.0: see `LICENSE`.
Unmodified.

The oldest iDrive 7 software has vsomeip 2 as libvsomeip.so.2 (2.10.17,
2.14.11). Units with vsomeip 3 carry libvsomeip.so.2.99.99, a layer over
libvsomeip3 built from vsomeip 3's `compat/` headers; the unit's someip.node
is built against it. The classes the gate calls (`runtime`, `application`,
`message`, `message_base`, `payload`) are the same in 2.14.16 and in
3.1.37.1's `compat/`. From 2.8.0 to 2.14.16 `application` only gains virtual
methods at its end and the others do not change, so every method the gate
calls keeps its arguments and vtable slot. `gate/foreground_gate.cpp` loads
the unit's library at run time, and `gate/vsomeip2.cpp` calls it only through
these classes' virtual methods and `vsomeip::runtime::get()`. `make
check-vsomeip` runs the gate on 2.10.17, 2.14.16 and 3.1.37.1's layer built
from source.
