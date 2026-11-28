#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#define CHECK(name, ok) printf("%s %s\n", (ok) ? "PASS" : "FAIL", name)

/* a connect to an address outside the machine, answered by the host's fake
 * peers (tests/c/run.ts): bytes both ways, the platform's refusals, a failed or
 * a slow connect, a reset, an end of stream and a connect given up */

static int dial(const char* addr, int port, int flags, int* err) {
    int s = socket(AF_INET, SOCK_STREAM | flags, 0);
    struct sockaddr_in in = {.sin_family = AF_INET, .sin_port = htons(port)};
    inet_pton(AF_INET, addr, &in.sin_addr);
    int r = connect(s, (struct sockaddr*) &in, sizeof in);
    *err = r < 0 ? errno : 0;
    if (r < 0 && !(flags & SOCK_NONBLOCK)) {
        close(s);
        return -1;
    }
    return s;
}

static int send_all(int s, const char* p, size_t n) {
    while (n) {
        ssize_t w = send(s, p, n, MSG_NOSIGNAL);
        if (w <= 0) return -1;
        p += w;
        n -= w;
    }
    return 0;
}

/* reads to the end of stream or an error; the errno is 0 at a clean end */
static ssize_t read_all(int s, char* buf, size_t cap, int* err) {
    size_t n = 0;
    *err = 0;
    while (n < cap) {
        ssize_t r = read(s, buf + n, cap - n);
        if (r < 0) {
            *err = errno;
            break;
        }
        if (!r) break;
        n += r;
    }
    return n;
}

static char big[20000], echo[20100];

int main(void) {
    int err, e;
    char buf[64];

    int s = dial("192.0.2.1", 7000, 0, &err);
    CHECK("connect to an allowed address", s >= 0);
    const char* hello = "hello outbound";
    send_all(s, hello, strlen(hello));
    /* the guest's end reaches the peer, which still replies */
    shutdown(s, SHUT_WR);
    ssize_t n = read_all(s, buf, sizeof buf, &e);
    CHECK(
        "the reply is what the peer built from the bytes it got",
        n == 20 && !memcmp(buf, "reply:hello outbound", 20)
    );
    CHECK("the peer's end is end of file", !e && read(s, buf, 1) == 0);
    close(s);

    for (size_t i = 0; i < sizeof big; i++) big[i] = 'a' + i % 26;
    s = dial("192.0.2.1", 7001, 0, &err);
    int sent = s >= 0 && !send_all(s, big, sizeof big);
    shutdown(s, SHUT_WR);
    n = read_all(s, echo, sizeof echo, &e);
    CHECK(
        "20,000 bytes round trip", sent && n == 6 + (ssize_t) sizeof big &&
                                       !e && !memcmp(echo, "reply:", 6) &&
                                       !memcmp(echo + 6, big, sizeof big)
    );
    close(s);

    dial("10.0.0.1", 80, 0, &err);
    CHECK("a private address is refused", err == ECONNREFUSED);
    dial("192.0.2.1", 25, 0, &err);
    CHECK("port 25 is refused", err == ECONNREFUSED);
    dial("104.16.132.229", 443, 0, &err);
    CHECK("a Cloudflare address is refused", err == ECONNREFUSED);

    /* the far side's answer is the error connect returns */
    dial("192.0.2.66", 80, 0, &err);
    CHECK(
        "a peer that refuses fails connect with ECONNREFUSED",
        err == ECONNREFUSED
    );
    dial("192.0.2.67", 80, 0, &err);
    CHECK(
        "a peer that never answers fails connect with ETIMEDOUT",
        err == ETIMEDOUT
    );

    s = dial("192.0.2.68", 80, 0, &err);
    n = read_all(s, buf, sizeof buf, &e);
    CHECK("the bytes before a reset arrive", n == 1 && buf[0] == 'x');
    CHECK("a reset by the peer is ECONNRESET", e == ECONNRESET);
    close(s);

    s = dial("192.0.2.69", 80, 0, &err);
    n = read_all(s, buf, sizeof buf, &e);
    CHECK(
        "a server's banner and its end arrive",
        n == 7 && !memcmp(buf, "banner\n", 7) && !e
    );
    /* the peer ended its side only: this end can still send */
    CHECK(
        "the guest may send after the peer's end",
        send(s, "abc", 3, MSG_NOSIGNAL) == 3
    );
    close(s);

    /* a connect closed before it completed goes nowhere, and the host is told
     */
    s = dial("192.0.2.67", 80, SOCK_NONBLOCK, &err);
    CHECK("a nonblocking connect is in progress", err == EINPROGRESS);
    CHECK("it can be closed", !close(s));
    usleep(300000);
    s = dial("192.0.2.1", 7000, 0, &err);
    CHECK("a connect after the cancel goes through", s >= 0);
    close(s);
    usleep(300000);
    return 0;
}
