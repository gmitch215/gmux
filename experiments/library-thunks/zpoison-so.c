#include <string.h>
#include <zlib.h>

/* the object zbench's dlpoison mode opens while a stream is owned: it imports
 * deflateSetHeader */
int poison_run(void) {
    z_stream z;
    gz_header h;
    memset(&z, 0, sizeof z);
    memset(&h, 0, sizeof h);
    int rc = deflateInit2(&z, 1, Z_DEFLATED, 31, 8, Z_DEFAULT_STRATEGY);
    if (rc == Z_OK) rc = deflateSetHeader(&z, &h);
    if (rc == Z_OK) deflateEnd(&z);
    return rc;
}
