# the native arm of the systemd transcript: the pinned release built natively with the census options
# (no cross file), then a slim image holding only its binaries and the fixture's files
# context: systemd.tgz (the release tarball) and rootfs/ (the fixture's units, scripts and machine-id)
# docker build -t gmux-systemd-native -f docker/systemd-native.Dockerfile <context>
FROM gmux-systemd AS build
RUN apt-get update \
	&& apt-get install -y --no-install-recommends libcap-dev libmount-dev libcrypt-dev linux-libc-dev \
	&& rm -rf /var/lib/apt/lists/*
COPY systemd.tgz /src/systemd.tgz
RUN mkdir /src/t && tar -xzf /src/systemd.tgz -C /src/t --strip-components=1 \
	&& cd /src/t \
	&& meson setup /src/b --prefix=/usr --buildtype=plain -Dmode=release -Dbuild-static=true -Dsystemd-multicall-binary=true --prefer-static \
		-Dman=disabled -Dhtml=disabled -Dtranslations=false -Dbootloader=disabled -Defi=false -Dukify=disabled \
		-Dbpf-framework=disabled -Dlibmount=enabled -Dblkid=disabled -Dpam=disabled -Dseccomp=disabled \
		-Dselinux=disabled -Dapparmor=disabled -Daudit=disabled > /src/configure.log 2>&1 \
	&& ninja -C /src/b systemd systemctl.standalone journalctl.standalone systemd-journald.standalone > /src/make.log 2>&1 \
	&& sha256sum /src/systemd.tgz > /src/built-from.txt \
	&& /src/b/systemd --version | head -n 1 >> /src/built-from.txt

FROM debian:bookworm-slim AS run
RUN apt-get update \
	&& apt-get install -y --no-install-recommends busybox-static libcap2 libmount1 libcrypt1 \
	&& rm -rf /var/lib/apt/lists/*
COPY --from=build /src/b/systemd /usr/lib/systemd/systemd
COPY --from=build /src/b/systemd-journald.standalone /usr/lib/systemd/systemd-journald
COPY --from=build /src/b/systemctl.standalone /usr/bin/systemctl
COPY --from=build /src/b/journalctl.standalone /usr/bin/journalctl
COPY --from=build /src/built-from.txt /built-from.txt
COPY rootfs/ /
STOPSIGNAL SIGRTMIN+3
CMD ["/usr/lib/systemd/systemd"]
