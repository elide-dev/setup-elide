// Decode one verified gzip member directly into libarchive.
#include <archive.h>
#include <archive_entry.h>
#include <limits.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>

struct reader {
    FILE *file;
    bool finished;
    z_stream z;
    unsigned char in[256 * 1024], out[1024 * 1024];
};

static la_ssize_t next_block(struct archive *a, void *opaque, const void **block) {
    (void)a;
    struct reader *r = opaque;
    *block = r->out;
    while (!r->finished) {
        if (!r->z.avail_in) {
            size_t n = fread(r->in, 1, sizeof r->in, r->file);
            if (!n) return -1;
            r->z.next_in = r->in;
            r->z.avail_in = n;
        }
        r->z.next_out = r->out;
        r->z.avail_out = sizeof r->out;
        int status = inflate(&r->z, Z_NO_FLUSH);
        if (status != Z_OK && status != Z_STREAM_END) return -1;
        r->finished = status == Z_STREAM_END;
        size_t produced = sizeof r->out - r->z.avail_out;
        if (produced) return (la_ssize_t)produced;
    }
    return 0;
}

// Release entries use ./bin/..., ./lib/... and relative symlinks (including
// ../clibraries). Reject links that would walk above the staging root.
static bool inside(const char *path, int depth) {
    if (!path || !*path || *path == '/') return false;
    while (*path) {
        size_t n = strcspn(path, "/");
        if (n == 2 && !memcmp(path, "..", 2)) {
            if (--depth < 0) return false;
        } else if (n && !(n == 1 && *path == '.')) {
            ++depth;
        }
        path += n;
        if (*path) ++path;
    }
    return true;
}

static bool safe_entry(struct archive_entry *e) {
    const char *path = archive_entry_pathname(e);
    if (!path || strncmp(path, "./", 2) || archive_entry_hardlink(e)) return false;
    int depth = 0;
    for (const char *p = path; *p;) {
        size_t n = strcspn(p, "/");
        if (n == 2 && !memcmp(p, "..", 2)) return false;
        if (!p[n]) break;
        if (n && !(n == 1 && *p == '.')) ++depth;
        p += n + 1;
    }
    switch (archive_entry_filetype(e)) {
    case AE_IFLNK: return inside(archive_entry_symlink(e), depth);
    case AE_IFDIR:
    case AE_IFREG: return true;
    default: return false;
    }
}

static int extract(struct reader *r) {
    int result = -1;
    struct archive *a = archive_read_new();
    if (!a) return -1;
    if (archive_read_support_format_tar(a) != ARCHIVE_OK ||
        archive_read_open(a, r, NULL, next_block, NULL) != ARCHIVE_OK)
        goto done;
    struct archive_entry *entry;
    int status;
    while ((status = archive_read_next_header(a, &entry)) == ARCHIVE_OK) {
        if (!safe_entry(entry)) goto done;
        archive_entry_set_perm(entry, archive_entry_perm(entry) & 0777);
        if (archive_read_extract(a, entry, ARCHIVE_EXTRACT_SECURE_SYMLINKS |
            ARCHIVE_EXTRACT_SECURE_NODOTDOT | ARCHIVE_EXTRACT_SECURE_NOABSOLUTEPATHS |
            ARCHIVE_EXTRACT_NO_OVERWRITE) != ARCHIVE_OK) goto done;
    }
    if (status != ARCHIVE_EOF) goto done;
    // tar can finish before gzip. Require the decoder to check CRC and length.
    const void *block;
    while (!r->finished)
        if (next_block(a, r, &block) < 0) goto done;
    if (!r->z.avail_in &&
        fgetc(r->file) == EOF && !ferror(r->file)) result = 0;
done:
    if (archive_read_free(a) != ARCHIVE_OK) return -1;
    return result;
}

int unpack_archive(const char *file, size_t n) {
    if (!n || n >= PATH_MAX || memchr(file, 0, n)) return -1;
    char src[PATH_MAX];
    memcpy(src, file, n);
    src[n] = 0;
    struct reader *r = calloc(1, sizeof *r);
    if (!r) return -1;
    int result = -1;
    r->file = fopen(src, "rb");
    if (r->file && inflateInit2(&r->z, 16 + MAX_WBITS) == Z_OK) {
        result = extract(r);
        if (inflateEnd(&r->z) != Z_OK) result = -1;
    }
    if (r->file) fclose(r->file);
    free(r);
    return result;
}
