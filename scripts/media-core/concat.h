// SPDX-License-Identifier: GPL-3.0-only
// Lossless episode concatenation (concat.c) and the two hooks it uses from
// transcoder.c: the shared last-error buffer and the progress callback.
#ifndef MEDIA_CORE_CONCAT_H
#define MEDIA_CORE_CONCAT_H
#include <stdint.h>
#include <libavcodec/codec_id.h>

int media_core_fail(int code, const char *where);
void media_core_progress(double value);
int media_config_to_annexb(enum AVCodecID id, const uint8_t *p, int size,
    uint8_t **out, int *out_size, int *length_size);
int media_concat_files(const char *list, const char *output);
#endif
