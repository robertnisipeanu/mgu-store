# vsomeip public headers

`interface/vsomeip/` is the public API of COVESA vsomeip
(https://github.com/COVESA/vsomeip), tag 3.1.37.1 (commit
0403c36f9aeb1fb0c332b6482e87b445621eeaf9), without `compat/`. MPL-2.0: see
`LICENSE`. Unmodified.

The head units' libvsomeip3.so.3 is 3.1.34 (iDrive 7) or 3.1.37 (iDrive 8).
The public headers are the same from 3.1.20.3 to 3.1.37.1, and the iDrive 7
library's `application_impl` and `payload_impl` vtables match them slot for
slot. `gate/foreground_gate.cpp` loads the unit's library at run time, and
`gate/vsomeip3.cpp` calls it only through these classes' virtual methods and
`vsomeip_v3::runtime::get()`.
