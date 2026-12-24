"""
TLS for a Python build on a head unit whose clock may be days off (the
updater's build, go/build.go, puts this folder on PYTHONPATH). Every SSL context verifies as OpenSSL
does, except for the validity dates (X509_V_FLAG_NO_CHECK_TIME): the chain
to a trusted root, every signature in it, CA constraints, key usages and
the host name are still checked. A context's verify_flags keep the flag
whatever they are set to.

gzip compresses at level 1 unless the build names a level: the unit keeps a
build's package only until the deploy tool has packed it again, and the
default level 9 is most of a build's time on the unit.
"""
import gzip
import ssl
import tarfile

NO_CHECK_TIME = 0x200000  # OpenSSL's X509_V_FLAG_NO_CHECK_TIME (1.1.0 and newer)


def _install():
    flags = ssl._SSLContext.verify_flags  # the C getter and setter
    new = ssl.SSLContext.__new__

    def __new__(cls, *args, **kwargs):
        ctx = new(cls, *args, **kwargs)
        flags.__set__(ctx, flags.__get__(ctx) | NO_CHECK_TIME)
        return ctx

    def set_flags(ctx, value):
        flags.__set__(ctx, int(value) | NO_CHECK_TIME)

    ssl.SSLContext.__new__ = staticmethod(__new__)
    ssl.SSLContext.verify_flags = property(ssl.SSLContext.verify_flags.fget, set_flags)


def _light_gzip():
    for f in (gzip.GzipFile.__init__, gzip.open, gzip.compress, tarfile.TarFile.gzopen.__func__):
        f.__defaults__ = tuple(1 if d == 9 else d for d in f.__defaults__)


_install()
_light_gzip()
