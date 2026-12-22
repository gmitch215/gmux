#!/usr/bin/env bash
# package census: ~50 packages for wasm32-linux-musl with scripts/cc-strict; libraries install into a
# per-run prefix so later packages link against them. no rm anywhere: each run builds in its own tree,
# in the container's /tmp by default, so `docker run --rm` discards it (1.6 GB a round) and only the
# outputs, logs and results reach /rig/census; CENSUS_BUILD=<dir> keeps a tree to look into
# ROUND tags the out, logs and build dirs (default 9); EXTRA_CFLAGS adds to every compile (-msimd128)
set -uo pipefail
W=/rig/linux-wasm/workspace
export REAL_LLVM=$W/install/llvm/bin
export LINUX_WASM=/rig/linux-wasm
CC=/rig/repo/scripts/cc-strict
SYSROOT=$W/install/musl-wasm32_nommu
HDRS=$W/install/busybox-kernel-headers-wasm32_nommu
D=/rig/census
ROUND=${ROUND:-9}
mkdir -p $D/src $D/out$ROUND $D/logs$ROUND
RUN=$(date +%s)
B=${CENSUS_BUILD:-/tmp/census}/b$ROUND-$RUN
P=$B/prefix
mkdir -p $B $P/include $P/lib
RESULTS=$D/results$ROUND-$RUN.tsv
: > $RESULTS
T="--target=wasm-linux-musl -march=wasm32"
CFLAGS="$T --sysroot=$SYSROOT -isystem $HDRS -D__linux__ -fPIC -O2 ${EXTRA_CFLAGS:-}"
CPPFLAGS="-I$P/include -I$P/include/ncursesw"
LDFLAGS="$T --sysroot=$SYSROOT -Wl,-shared -fPIC -L$P/lib"
AR=$LINUX_WASM/tools/fake-llvm/llvm-ar
RANLIB=$LINUX_WASM/tools/fake-llvm/llvm-ranlib
PKG_CONFIG_PATH=$P/lib/pkgconfig
PKG_CONFIG_LIBDIR=$P/lib/pkgconfig
CONFIG_SITE=/rig/repo/scripts/wasm/config.site
# for a configure that runs its test programs (docker/census.Dockerfile's image, a staged build in
# $D/build): GMUX_TARGET_RUN=$TARGET_RUN
TARGET_RUN="env GMUX_BUILD=$D/build node /rig/repo/scripts/wasm/target-run.ts"
export CC CFLAGS CPPFLAGS LDFLAGS AR RANLIB PKG_CONFIG_PATH PKG_CONFIG_LIBDIR CONFIG_SITE
HOST="--host=wasm32-unknown-linux-musl --build=x86_64-linux-gnu"
J=8

fetch() { # $1 url $2 file
	[ -s "$D/src/$2" ] && return 0
	wget -q -T 120 --limit-rate=3m -O "$D/src/$2.part" "$1" && mv "$D/src/$2.part" "$D/src/$2"
}
record() {
	printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> $RESULTS
	echo "== $1: $2 ($3)"
}
firsterr() { grep -h -m1 -E 'cc-strict: [a-z]|error:|Error [0-9]|No such file|not found|cannot' "$@" 2> /dev/null | cut -c1-200; }
iswasm() { [ -f "$1" ] && head -c 4 "$1" | od -An -c | grep -q 'a   s   m'; }
checkwasm() { # $1 name $2 artifact
	if iswasm "$2"; then
		cp "$2" "$D/out$ROUND/$1.wasm"
		record "$1" built "$(stat -c %s "$2") B"
	elif [ -f "$2.unresolved" ]; then
		record "$1" unresolved "$(firsterr $D/logs$ROUND/$1.make.log)"
	else record "$1" no-artifact "$(firsterr $D/logs$ROUND/$1.make.log)"; fi
}
unpack() { # $1 name $2 url $3 file -> cd into the single top directory
	fetch "$2" "$3" || {
		record "$1" download-failed "$2"
		return 1
	}
	mkdir -p "$B/$1" && tar -xf "$D/src/$3" -C "$B/$1" || {
		record "$1" untar-failed -
		return 1
	}
	cd "$B/$1"/*/ || return 1
}
conf() { # $1 name, rest: configure args
	local n=$1
	shift
	./configure $HOST "$@" > $D/logs$ROUND/$n.configure.log 2>&1 || {
		record $n configure-failed "$(tail -1 $D/logs$ROUND/$n.configure.log | cut -c1-160)"
		return 1
	}
}
mk() { # $1 name, rest: make args
	local n=$1
	shift
	make -j$J "$@" > $D/logs$ROUND/$n.make.log 2>&1 || {
		record $n make-failed "$(firsterr $D/logs$ROUND/$n.make.log)"
		return 1
	}
}
# name url file artifact configure-args...
prog() {
	local n=$1 url=$2 file=$3 art=$4
	shift 4
	(unpack $n $url $file && conf $n ${STATIC_ARGS---disable-shared --enable-static} "$@" && mk $n && checkwasm $n "$art")
}
# name url file lib-to-check configure-args...
lib() {
	local n=$1 url=$2 file=$3 want=$4
	shift 4
	(unpack $n $url $file && conf $n --prefix=$P --disable-shared --enable-static "$@" && mk $n \
		&& make install >> $D/logs$ROUND/$n.make.log 2>&1 \
		&& { [ -f "$P/lib/$want" ] && record $n lib-built "$want" || record $n no-artifact "$want missing"; })
}
GNU=https://ftp.gnu.org/gnu
T0=$(date +%s)

# #region libraries
(unpack zlib https://zlib.net/fossils/zlib-1.3.1.tar.gz zlib.tgz && CHOST=wasm32 ./configure --static --prefix=$P > $D/logs$ROUND/zlib.configure.log 2>&1 \
	&& mk zlib minigzip libz.a && make install >> $D/logs$ROUND/zlib.make.log 2>&1 && checkwasm zlib minigzip)
lib ncurses $GNU/ncurses/ncurses-6.5.tar.gz ncurses.tgz libncursesw.a --without-cxx --without-cxx-binding --without-ada \
	--without-tests --without-progs --without-manpages --disable-db-install --with-build-cc=gcc --enable-widec --with-termlib \
	--enable-overwrite --enable-pc-files --with-pkg-config-libdir=$P/lib/pkgconfig
# programs probe the unsuffixed names
ln -sf libncursesw.a $P/lib/libcurses.a
ln -sf libtinfow.a $P/lib/libtinfo.a
ln -sf libncursesw.a $P/lib/libncurses.a
lib readline $GNU/readline/readline-8.2.tar.gz readline.tgz libreadline.a --with-curses bash_cv_termcap_lib=libtinfow
lib libevent https://github.com/libevent/libevent/releases/download/release-2.1.12-stable/libevent-2.1.12-stable.tar.gz libevent.tgz \
	libevent.a --disable-openssl --disable-thread-support --disable-samples --disable-libevent-regress
lib pcre2 https://github.com/PCRE2Project/pcre2/releases/download/pcre2-10.44/pcre2-10.44.tar.gz pcre2.tgz libpcre2-8.a --disable-jit
lib expat https://github.com/libexpat/libexpat/releases/download/R_2_6_3/expat-2.6.3.tar.gz expat.tgz libexpat.a --without-docbook --without-examples --without-tests
lib libffi https://github.com/libffi/libffi/releases/download/v3.4.6/libffi-3.4.6.tar.gz libffi.tgz libffi.a
lib libxml2 https://download.gnome.org/sources/libxml2/2.13/libxml2-2.13.4.tar.xz libxml2.txz libxml2.a --without-python --without-lzma --with-zlib=$P
lib jansson https://github.com/akheron/jansson/releases/download/v2.14/jansson-2.14.tar.gz jansson.tgz libjansson.a
lib nghttp2 https://github.com/nghttp2/nghttp2/releases/download/v1.64.0/nghttp2-1.64.0.tar.xz nghttp2.txz libnghttp2.a --enable-lib-only --disable-examples --disable-python-bindings --without-libxml2 --without-jemalloc
lib utillinux https://mirrors.edge.kernel.org/pub/linux/utils/util-linux/v2.42/util-linux-2.42.4.tar.xz utillinux.txz libmount.a \
	--disable-all-programs --enable-libmount --enable-libblkid --disable-nls --disable-bash-completion --without-python \
	--without-systemd --without-udev --without-ncurses --without-readline --without-libz --disable-asciidoc --disable-poman
(unpack openssl https://github.com/openssl/openssl/releases/download/openssl-3.3.2/openssl-3.3.2.tar.gz openssl.tgz \
	&& { ./Configure linux-generic32 no-asm no-threads no-shared no-tests no-afalgeng no-async no-dso no-secure-memory --prefix=$P --libdir=lib \
		CC=$CC CFLAGS="$CFLAGS" LDFLAGS="$LDFLAGS" AR=$AR RANLIB=$RANLIB > $D/logs$ROUND/openssl.configure.log 2>&1 \
		|| {
			record openssl configure-failed "$(tail -1 $D/logs$ROUND/openssl.configure.log | cut -c1-160)"
			exit
		}; } \
	&& mk openssl && make install_dev >> $D/logs$ROUND/openssl.make.log 2>&1 && checkwasm openssl apps/openssl)
(unpack mbedtls https://github.com/Mbed-TLS/mbedtls/releases/download/mbedtls-3.6.2/mbedtls-3.6.2.tar.bz2 mbedtls.tbz \
	&& mk mbedtls lib programs CC=$CC CFLAGS="$CFLAGS" LDFLAGS="$LDFLAGS" AR=$AR && make install DESTDIR=$P >> $D/logs$ROUND/mbedtls.make.log 2>&1 && checkwasm mbedtls programs/ssl/ssl_client2)
(unpack zstd https://github.com/facebook/zstd/releases/download/v1.5.6/zstd-1.5.6.tar.gz zstd.tgz \
	&& mk zstd -C programs zstd HAVE_THREAD=0 HAVE_ZLIB=0 HAVE_LZMA=0 HAVE_LZ4=0 && checkwasm zstd programs/zstd)
(unpack lz4 https://github.com/lz4/lz4/releases/download/v1.10.0/lz4-1.10.0.tar.gz lz4.tgz && mk lz4 -C programs lz4 && checkwasm lz4 programs/lz4)
# #endregion

# #region programs carried from earlier rounds
(unpack bzip2 https://sourceware.org/pub/bzip2/bzip2-1.0.8.tar.gz bzip2.tgz \
	&& mk bzip2 bzip2 CC=$CC CFLAGS="$CFLAGS" LDFLAGS="$LDFLAGS" AR=$AR RANLIB=$RANLIB && checkwasm bzip2 bzip2)
(unpack lua https://www.lua.org/ftp/lua-5.4.7.tar.gz lua.tgz && cd src \
	&& mk lua lua CC=$CC MYCFLAGS="$CFLAGS -DLUA_USE_POSIX" MYLDFLAGS="$LDFLAGS" AR="$AR rcu" RANLIB=$RANLIB && checkwasm lua lua)
(mkdir -p $B/sqlite && cd $B/sqlite && fetch https://www.sqlite.org/2024/sqlite-amalgamation-3470200.zip sqlite.zip \
	&& unzip -q "$D/src/sqlite.zip" && cd sqlite-amalgamation-3470200 \
	&& {
		$CC $CFLAGS -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION shell.c sqlite3.c $LDFLAGS -o sqlite3 > $D/logs$ROUND/sqlite.make.log 2>&1
		checkwasm sqlite sqlite3
	})
prog jq https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-1.7.1.tar.gz jq.tgz jq --without-oniguruma --disable-docs --disable-valgrind
prog make $GNU/make/make-4.4.1.tar.gz make.tgz make --disable-nls --without-guile --disable-load
STATIC_ARGS="" prog dash http://gondor.apana.org.au/~herbert/dash/files/dash-0.5.12.tar.gz dash.tgz src/dash
prog xz https://github.com/tukaani-project/xz/releases/download/v5.6.3/xz-5.6.3.tar.gz xz.tgz src/xz/xz --disable-nls --disable-threads --disable-doc --disable-sandbox
prog curl https://curl.se/download/curl-8.10.1.tar.gz curl.tgz src/curl --with-openssl=$P --without-libpsl --disable-threaded-resolver \
	--with-zlib=$P --without-brotli --without-zstd --with-nghttp2=$P --without-libidn2 --disable-ldap --disable-shared ac_cv_func_socket=yes
(cd $B/curl/*/tests/server && mk curl-server sws sockfilt disabled socksd && checkwasm curl-sws sws && checkwasm curl-sockfilt sockfilt \
	&& checkwasm curl-disabled disabled && checkwasm curl-socksd socksd)
(cd $B/curl/*/tests/libtest && mk curl-libtest lib2402 lib2404 lib2405 && checkwasm curl-lib2402 lib2402 \
	&& checkwasm curl-lib2404 lib2404 && checkwasm curl-lib2405 lib2405)
# curl with debug support, which six of the HTTP/2 cases need
(unpack curl-debug https://curl.se/download/curl-8.10.1.tar.gz curl.tgz \
	&& conf curl-debug --disable-shared --enable-static --with-openssl=$P --without-libpsl --disable-threaded-resolver --with-zlib=$P \
		--without-brotli --without-zstd --with-nghttp2=$P --without-libidn2 --disable-ldap --enable-debug ac_cv_func_socket=yes \
	&& mk curl-debug && checkwasm curl-debug src/curl)
(unpack stunnel https://www.stunnel.org/downloads/archive/5.x/stunnel-5.75.tar.gz stunnel.tgz \
	&& echo "0c1ef0ed85240974dccb94fe74fb92d6383474c7c0d10e8796d1f781a3ba5683  $D/src/stunnel.tgz" | sha256sum -c - > /dev/null \
	&& conf stunnel --disable-shared --enable-static --with-ssl=$P --with-threads=fork --disable-systemd --disable-libwrap --disable-fips && mk stunnel && checkwasm stunnel src/stunnel)
(unpack lighttpd https://download.lighttpd.net/lighttpd/releases-1.4.x/lighttpd-1.4.76.tar.gz lighttpd.tgz \
	&& cmake -S . -B build -DCMAKE_TOOLCHAIN_FILE=/rig/repo/scripts/wasm/toolchain.cmake -DCMAKE_C_FLAGS="$CFLAGS" \
		-DCMAKE_EXE_LINKER_FLAGS="$LDFLAGS" -DBUILD_STATIC=ON -DWITH_PCRE2=OFF -DWITH_ZLIB=OFF -DWITH_BZIP=OFF > $D/logs$ROUND/lighttpd.configure.log 2>&1 \
	&& printf 'PLUGIN_INIT(mod_dirlisting)\nPLUGIN_INIT(mod_staticfile)\n' > src/plugin-static.h \
	&& mk lighttpd -C build lighttpd && checkwasm lighttpd build/build/lighttpd)
# #endregion

# #region c++
# libc++ and wasm exceptions through scripts/c++-strict; the check program runs in the machine and must print what the native build prints
CXXS=/rig/repo/scripts/c++-strict
(mkdir -p $B/libcxx && /rig/repo/scripts/wasm/build-libcxx.sh $P $B/libcxx > $D/logs$ROUND/libcxx.make.log 2>&1 \
	&& { [ -f $P/lib/libc++.a ] && record libcxx lib-built libc++.a || record libcxx no-artifact "libc++.a missing"; } \
	|| record libcxx make-failed "$(firsterr $D/logs$ROUND/libcxx.make.log)")
(mkdir -p $B/cxx && cd $B/cxx && export CXX_PREFIX=$P \
	&& $CXXS $CFLAGS -std=c++20 /rig/repo/tests/c/cxx/hello.cc $LDFLAGS -o hello > $D/logs$ROUND/cxx-hello.make.log 2>&1 \
	&& checkwasm cxx-hello hello \
	&& { command -v clang++-18 > /dev/null && clang++-18 -std=c++20 -O2 /rig/repo/tests/c/cxx/hello.cc -o hello-native && ./hello-native > native.out 2> native.err; } \
	&& $TARGET_RUN $B/cxx/hello > machine.out 2> machine.err \
	&& { cmp -s native.out machine.out && cmp -s native.err machine.err && record cxx-hello-run exact "stdout and stderr match the native build" \
		|| record cxx-hello-run mismatch "$(diff native.out machine.out | head -3 | tr '\n' ' ' | cut -c1-160)"; } \
	|| record cxx-hello-run not-run "a build or a run failed")
# a call to a function nothing defines must not link
(cd $B/cxx && export CXX_PREFIX=$P && printf 'void missing();\nint main() { missing(); }\n' > refuse.cc \
	&& if $CXXS $CFLAGS -std=c++20 refuse.cc $LDFLAGS -o refuse > $D/logs$ROUND/cxx-refuse.make.log 2>&1; then
		record cxx-refuse linked "an undefined symbol linked"
	else grep -q 'cc-strict: unresolved: .*missing' $D/logs$ROUND/cxx-refuse.make.log && record cxx-refuse refused "cc-strict: unresolved" || record cxx-refuse other "$(firsterr $D/logs$ROUND/cxx-refuse.make.log)"; fi)
# every way a C++ program ends other than returning from main ends the process, with the native build's status and stdout
(cd $B/cxx && export CXX_PREFIX=$P && ok=1 \
	&& for p in term static-throw static-syscalls static-alloc; do
		$CXXS $CFLAGS -std=c++20 /rig/repo/tests/c/cxx/$p.cc $LDFLAGS -o $p > $D/logs$ROUND/cxx-$p.make.log 2>&1 && checkwasm cxx-$p $p \
			&& clang++-18 -std=c++20 -O2 /rig/repo/tests/c/cxx/$p.cc -o $p-native 2> /dev/null || ok=0
	done \
	&& [ $ok = 1 ] \
	&& for c in term:uncaught:cxx-uncaught term:abort:cxx-term-abort term:terminate:cxx-term-terminate term:handler:cxx-term-handler \
		term:catch-terminate:cxx-term-catch-terminate term:noexcept:cxx-term-noexcept term:exit-in-try:cxx-term-exit-in-try static-throw:-:cxx-static-throw \
		static-syscalls:-:cxx-static-syscalls static-alloc:-:cxx-static-alloc; do
		IFS=: read -r p m name <<< "$c"
		./$p-native $m > $name.nout 2> /dev/null
		nrc=$?
		timeout 90 $TARGET_RUN $B/cxx/$p $m > $name.out 2> $name.err
		rc=$?
		pat=
		case $m in uncaught | catch-terminate) pat='terminating.*boom' ;; esac
		if [ $rc = $nrc ] && cmp -s $name.nout $name.out && { [ -z "$pat" ] || grep -q "$pat" $name.err; }; then
			record $name exact "rc $rc like native"
		else record $name mismatch "rc $rc, native $nrc $(head -c 100 $name.err | tr '\n' ' ')"; fi
	done \
	|| record cxx-term not-run "a build failed")
# C constructors run once each, in the native order, with malloc and a syscall working in them
(cd $B/cxx && $CC $CFLAGS /rig/repo/tests/c/cxx/ctors.c $LDFLAGS -o ctors > $D/logs$ROUND/c-ctors.make.log 2>&1 && checkwasm c-ctors ctors \
	&& clang-18 -O2 /rig/repo/tests/c/cxx/ctors.c -o ctors-native \
	&& {
		./ctors-native > ctors.nout
		nrc=$?
		timeout 90 $TARGET_RUN $B/cxx/ctors > ctors.out 2> ctors.err
		rc=$?
		if [ $rc = $nrc ] && cmp -s ctors.nout ctors.out; then
			record c-ctors-run exact "rc $rc like native"
		else record c-ctors-run mismatch "rc $rc, native $nrc $(head -c 100 ctors.out ctors.err | tr '\n' ' ')"; fi
	} \
	|| record c-ctors-run not-run "a build failed")
lib libev http://deb.debian.org/debian/pool/main/libe/libev/libev_4.33.orig.tar.gz libev.tgz libev.a
lib c-ares https://github.com/c-ares/c-ares/releases/download/v1.34.5/c-ares-1.34.5.tar.gz cares.tgz libcares.a --disable-tests "LDFLAGS=$LDFLAGS -Wl,-Bsymbolic"
# nghttpx, the HTTP/2 server curl's tests start; apps off threads (no worker threads: its NOTHREADS build)
(
	export CXX_PREFIX=$P
	unpack nghttpx https://github.com/nghttp2/nghttp2/releases/download/v1.64.0/nghttp2-1.64.0.tar.xz nghttp2.txz \
		&& CXX=$CXXS CXXFLAGS="$CFLAGS" conf nghttpx --prefix=$P --disable-shared --enable-static --enable-app --disable-threads --disable-examples \
			--disable-python-bindings --without-libxml2 --without-jemalloc --without-systemd --without-neverbleed --without-cunit \
			"LDFLAGS=$LDFLAGS -Wl,-Bsymbolic" LIBEV_CFLAGS="-I$P/include" LIBEV_LIBS="-L$P/lib -lev" \
		&& mk llhttp -C third-party CFLAGS="$CFLAGS -U__wasm__" && mk nghttpx && checkwasm nghttpx src/nghttpx
)
# #endregion

# #region programs
prog grep $GNU/grep/grep-3.11.tar.xz grep.txz src/grep --disable-nls
prog sed $GNU/sed/sed-4.9.tar.xz sed.txz sed/sed --disable-nls
prog gawk $GNU/gawk/gawk-5.3.1.tar.xz gawk.txz gawk --disable-nls --disable-extensions
prog diffutils $GNU/diffutils/diffutils-3.10.tar.xz diffutils.txz src/diff --disable-nls
prog findutils $GNU/findutils/findutils-4.10.0.tar.xz findutils.txz find/find --disable-nls
prog coreutils $GNU/coreutils/coreutils-9.5.tar.xz coreutils.txz src/ls --disable-nls --without-openssl --enable-no-install-program=stdbuf
prog tar $GNU/tar/tar-1.35.tar.xz tar.txz src/tar --disable-nls
prog gzip $GNU/gzip/gzip-1.13.tar.xz gzip.txz gzip
prog patch $GNU/patch/patch-2.7.6.tar.xz patch.txz src/patch
prog m4 $GNU/m4/m4-1.4.19.tar.xz m4.txz src/m4 --disable-nls
prog bison $GNU/bison/bison-3.8.2.tar.xz bison.txz src/bison --disable-nls
(unpack bash $GNU/bash/bash-5.2.37.tar.gz bash.tgz \
	&& for p in /rig/repo/src/bash/patches/*.patch; do patch -p1 -s < $p || {
		record bash patch-failed $p
		exit 1
	}; done \
	&& conf bash --disable-shared --enable-static --without-bash-malloc --disable-nls --with-curses \
		bash_cv_termcap_lib=libncurses --disable-readline && mk bash && checkwasm bash bash)
prog less https://www.greenwoodsoftware.com/less/less-661.tar.gz less.tgz less --with-regex=posix
prog nano https://www.nano-editor.org/dist/v8/nano-8.2.tar.xz nano.txz src/nano --disable-nls --enable-utf8
prog file https://astron.com/pub/file/file-5.45.tar.gz file.tgz src/file --disable-shared
prog tmux https://github.com/tmux/tmux/releases/download/3.5a/tmux-3.5a.tar.gz tmux.tgz tmux --disable-utf8proc
prog htop https://github.com/htop-dev/htop/releases/download/3.3.0/htop-3.3.0.tar.xz htop.txz htop --disable-unicode
(unpack vim https://github.com/vim/vim/archive/refs/tags/v9.1.0800.tar.gz vim.tgz && conf vim --with-features=normal --disable-gui \
	--without-x --with-tlib=tinfow --disable-nls "LDFLAGS=$LDFLAGS -Wl,-Bsymbolic" && mk vim && checkwasm vim src/vim)
prog git https://www.kernel.org/pub/software/scm/git/git-2.47.0.tar.xz git.txz git --without-tcltk --without-python --without-openssl \
	--without-curl --without-expat --without-iconv --with-zlib=$P
(unpack redis https://download.redis.io/releases/redis-7.4.1.tar.gz redis.tgz \
	&& mk redis MALLOC=libc USE_SYSTEMD=no BUILD_TLS=no uname_S=Linux CC=$CC LDFLAGS="$LDFLAGS" AR=$AR OPTIMIZATION=-O2 \
		CFLAGS="$CFLAGS -DREDISMODULE_ATTR_COMMON=__attribute__\\(\\(weak\\)\\)" \
	&& checkwasm redis src/redis-server)
(unpack nginx https://nginx.org/download/nginx-1.26.2.tar.gz nginx.tgz \
	&& { GMUX_TARGET_RUN=$TARGET_RUN ./configure --crossbuild=Linux::wasm32 --with-cc=$CC --with-cc-opt="$CFLAGS $CPPFLAGS" --with-ld-opt="$LDFLAGS" \
		--without-http_rewrite_module --without-http_gzip_module > $D/logs$ROUND/nginx.configure.log 2>&1 \
		|| {
			record nginx configure-failed "$(tail -2 $D/logs$ROUND/nginx.configure.log | tr '\n' ' ' | cut -c1-160)"
			exit
		}; } \
	&& mk nginx && checkwasm nginx objs/nginx)
prog dropbear https://matt.ucc.asn.au/dropbear/releases/dropbear-2024.86.tar.bz2 dropbear.tbz dropbear --disable-zlib --disable-syslog \
	--disable-lastlog --disable-utmp --disable-utmpx --disable-wtmp --disable-wtmpx --disable-pututline --disable-pututxline
prog openssh https://cdn.openbsd.org/pub/OpenBSD/OpenSSH/portable/openssh-9.9p1.tar.gz openssh.tgz ssh --with-ssl-dir=$P \
	--with-zlib=$P --disable-strip --without-pam --disable-etc-default-login
prog sudo https://www.sudo.ws/dist/sudo-1.9.17p2.tar.gz sudo.tgz src/sudo --without-pam --enable-static-sudoers --disable-nls \
	--disable-shared-libutil --disable-log-server --disable-log-client --disable-hardening --disable-ssp --without-sendmail "LDFLAGS=$LDFLAGS -Wl,-Bsymbolic"
(unpack perl https://www.cpan.org/src/5.0/perl-5.40.0.tar.gz perl.tgz \
	&& mkdir -p $B/perl-target \
	&& { PATH=/rig/repo/scripts/wasm/target:$PATH GMUX_TARGET_RUN=$TARGET_RUN ./Configure -des -Dusecrosscompile \
		-Dtargethost=localhost -Dtargetdir=$B/perl-target -Dtargetarch=wasm32-linux -Dcc=$CC \
		-Dnm=$REAL_LLVM/llvm-nm -Dar=$AR -Dranlib=$RANLIB -Dccflags="$CFLAGS -D_GNU_SOURCE" -Dldflags="$LDFLAGS $(sed 's/^/-Wl,-u,/' /rig/repo/scripts/wasm/perl-libc.txt | tr '\n' ' ')" -Dprefix=/usr \
		-Dld=$LINUX_WASM/tools/fake-llvm/ld.lld -Dlddlflags="-shared -Bsymbolic -L$SYSROOT/lib" \
		> $D/logs$ROUND/perl.configure.log 2>&1 || {
		record perl configure-failed "$(tail -2 $D/logs$ROUND/perl.configure.log | tr '\n' ' ' | cut -c1-160)"
		exit
	}; } \
	&& mk perl && checkwasm perl perl)
(unpack python https://www.python.org/ftp/python/3.8.20/Python-3.8.20.tar.xz python.txz \
	&& READELF=$LINUX_WASM/tools/fake-llvm/llvm-readelf conf python --with-build-python=python3 --disable-ipv6 --without-ensurepip --disable-shared \
	&& mk python python && checkwasm python python)
# #endregion

# #region systemd
# PID 1 as a static program: needs the gmux-systemd image (docker/systemd.Dockerfile) for meson
(
	command -v meson > /dev/null || {
		record systemd no-meson "run in the gmux-systemd image"
		exit
	}
	SD=/rig/repo/scripts/wasm/systemd
	MUSL126=$B/musl-1.2.6
	SYSTEMD_CC=$CC
	export HDRS MUSL126 SYSTEMD_CC
	# the pinned musl is 1.2.5 and systemd needs the 1.2.6 statx and renameat2 declarations
	mkdir -p $MUSL126/sys \
		&& fetch "https://git.musl-libc.org/cgit/musl/plain/include/sys/stat.h?h=v1.2.6" musl126-stat.h && cp $D/src/musl126-stat.h $MUSL126/sys/stat.h \
		&& fetch "https://git.musl-libc.org/cgit/musl/plain/include/stdio.h?h=v1.2.6" musl126-stdio.h && cp $D/src/musl126-stdio.h $MUSL126/stdio.h \
		&& unpack systemd https://github.com/systemd/systemd/archive/refs/tags/v262.tar.gz systemd.tgz \
		&& patch -p1 -s < $SD/wasm32.patch \
		&& patch -p1 -s < $SD/fiber-threads.patch \
		&& patch -p1 -s < $SD/libmount.patch \
		&& patch -p1 -s < $SD/journal.patch \
		&& mkdir -p $P/lib/pkgconfig \
		&& $CC $CFLAGS -c $SD/compat.c -o $B/compat.o && $AR rcs $P/lib/libucontext.a $B/compat.o \
		&& printf 'Name: libucontext\nDescription: stubs\nVersion: 1.3\nLibs: -L%s -lucontext\n' $P/lib > $P/lib/pkgconfig/libucontext.pc \
		&& cat > $B/systemd.cross << EOF
[binaries]
c = '$SD/cc.sh'
c_ld = '$LINUX_WASM/tools/fake-llvm/ld.lld'
ar = '$AR'
ranlib = '$RANLIB'
strip = '$LINUX_WASM/tools/fake-llvm/llvm-strip'
pkg-config = 'pkg-config'
[host_machine]
system = 'linux'
cpu_family = 'wasm32'
cpu = 'wasm32'
endian = 'little'
[properties]
needs_exe_wrapper = true
[built-in options]
c_args = [$(for a in $CFLAGS $CPPFLAGS; do printf "'%s'," "$a"; done)]
c_link_args = [$(for a in $LDFLAGS; do printf "'%s'," "$a"; done)]
EOF
	[ -f $B/systemd.cross ] || exit
	meson setup $B/systemd-build --cross-file $B/systemd.cross --prefix=/usr --buildtype=plain --default-library=static \
		-Dlibc=musl -Dmode=release -Dbuild-static=true -Dsystemd-multicall-binary=true --prefer-static -Dtests=true \
		-Dman=disabled -Dhtml=disabled -Dtranslations=false -Dbootloader=disabled -Defi=false -Dukify=disabled \
		-Dbpf-framework=disabled -Dlibmount=enabled -Dblkid=disabled -Dpam=disabled -Dseccomp=disabled -Dselinux=disabled \
		-Dapparmor=disabled -Daudit=disabled > $D/logs$ROUND/systemd.configure.log 2>&1 || {
		record systemd configure-failed "$(grep -m1 -E 'ERROR|error' $D/logs$ROUND/systemd.configure.log | cut -c1-160)"
		exit
	}
	ninja -C $B/systemd-build -k 0 systemd systemctl.standalone journalctl.standalone systemd-journald.standalone > $D/logs$ROUND/systemd.make.log 2>&1
	$CC $CFLAGS -c $SD/static-destruct.c -o $B/static-destruct.o
	# journald registers no static destructors, so only its link wants the empty list the tests below get
	(cd $B/systemd-build && eval "$(ninja -t commands systemd-journald.standalone | tail -n 1) $B/static-destruct.o") >> $D/logs$ROUND/systemd.make.log 2>&1
	checkwasm systemd $B/systemd-build/systemd
	# the multicall binary holds only systemd and its executor; the helpers are their own programs
	for h in systemctl journalctl systemd-journald; do checkwasm $h $B/systemd-build/$h.standalone; done
	# the fiber tests, linked against the static archives: the shared library their targets name does not link here
	for t in test-fiber test-fiber-ops test-fiber-io; do
		ninja -C $B/systemd-build $t.p/src_libsystemd_sd-future_$t.c.o >> $D/logs$ROUND/systemd.make.log 2>&1 \
			&& (cd $B/systemd-build && $SD/cc.sh -o $t $t.p/src_libsystemd_sd-future_$t.c.o $B/static-destruct.o -L$P/lib \
				-fuse-ld=$LINUX_WASM/tools/fake-llvm/ld.lld --target=wasm-linux-musl -march=wasm32 --sysroot=$SYSROOT \
				-Wl,-shared -fPIC -Wl,--start-group src/shared/libsystemd-shared-262.a src/libsystemd/libsystemd_static.a \
				src/libc/libc-wrapper.a src/basic/libbasic.a -static -lm $P/lib/libucontext.a -Wl,--end-group) \
				>> $D/logs$ROUND/systemd.make.log 2>&1
		checkwasm $t $B/systemd-build/$t
	done
)
# #endregion
echo "CENSUS6-DONE $(($(date +%s) - T0))s results=$RESULTS"
