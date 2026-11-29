// SPDX-License-Identifier: GPL-3.0-only
// Lossless concatenation of downloaded episodes (media_concat).
//
// Episodes of one series may mix packets copied from the source (H.265, or
// ByteVC2 re-muxed as VVC) with ones the core re-encoded. Their parameter
// sets differ, and an MP4 track has a single sample description, so a plain
// packet copy would decode every later episode with the first one's
// SPS/PPS. When the configurations differ, every keyframe therefore carries
// its own episode's parameter sets in-band and the track is tagged
// hev1/vvi1/avc3 (in-band parameter sets allowed). Identical configurations
// keep the previous plain copy and the source's tag (e.g. hvc1).
//
// Each input is opened in turn with the mov demuxer (no concat demuxer):
// the list is the ffconcat file the page writes ("file 'name'" lines,
// relative names only).
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/intreadwrite.h>
#include <libavutil/mem.h>
#include "concat.h"

#define MAX_INPUTS 2000
#define MAX_NAME 256

typedef struct Segment {
    char path[MAX_NAME + 2];
    uint8_t *ps;      // Annex B parameter sets from the sample description
    int ps_size, length_size;
} Segment;

static int is_annexb(const uint8_t *p, int size) {
    return size >= 4 && (AV_RB24(p) == 1 || AV_RB32(p) == 1);
}

static int append_nal(uint8_t **out, int *out_size, const uint8_t *nal, int size) {
    if (size <= 0) return 0;
    uint8_t *grown = av_realloc(*out, *out_size + 4 + size);
    if (!grown) return AVERROR(ENOMEM);
    AV_WB32(grown + *out_size, 1);
    memcpy(grown + *out_size + 4, nal, size);
    *out = grown; *out_size += 4 + size;
    return 0;
}

// avcC / hvcC / vvcC (FullBox header already stripped by the demuxer) or
// Annex B extradata -> Annex B parameter sets plus the NAL length size.
int media_config_to_annexb(enum AVCodecID id, const uint8_t *p, int size,
    uint8_t **out, int *out_size, int *length_size) {
    *out = NULL; *out_size = 0; *length_size = 4;
    if (!p || size <= 0) return 0;
    if (is_annexb(p, size)) {
        if (!(*out = av_memdup(p, size))) return AVERROR(ENOMEM);
        *out_size = size;
        return 0;
    }
    int pos = 0, ret = 0;
#define NEED(n) do { if (pos + (n) > size) goto invalid; } while (0)
    if (id == AV_CODEC_ID_H264) {
        NEED(6);
        if (p[0] != 1) goto invalid;
        *length_size = (p[4] & 3) + 1;
        for (int kind = 0, count = p[5] & 0x1f, at = 6; kind < 2; kind++) {
            pos = at;
            for (int i = 0; i < count; i++) {
                NEED(2);
                int length = AV_RB16(p + pos); pos += 2;
                NEED(length);
                if ((ret = append_nal(out, out_size, p + pos, length)) < 0) goto error;
                pos += length;
            }
            if (kind == 0) { NEED(1); count = p[pos]; at = pos + 1; }
        }
        return 0;
    }
    int arrays;
    if (id == AV_CODEC_ID_HEVC) {
        NEED(23);
        if (p[0] != 1) goto invalid;
        *length_size = (p[21] & 3) + 1;
        arrays = p[22]; pos = 23;
    } else if (id == AV_CODEC_ID_VVC) {
        // Same walk as Librempeg's CBS reader (cbs_h266_split_fragment).
        NEED(1);
        if ((p[0] & 0xf8) != 0xf8) goto invalid;
        *length_size = ((p[0] >> 1) & 3) + 1;
        int ptl = p[0] & 1;
        pos = 1;
        if (ptl) {
            NEED(4);
            int sublayers = (AV_RB16(p + pos) >> 4) & 7;
            pos += 3;
            int constraint = p[pos] & 0x3f;
            pos += 1 + 2 + constraint;
            if (sublayers > 1) {
                NEED(1);
                int flags = p[pos++], present = 0;
                for (int i = sublayers - 2; i >= 0; i--)
                    if ((flags >> (7 - (sublayers - 2 - i))) & 1) present++;
                pos += present;
            }
            NEED(1);
            pos += 1 + 4 * p[pos];
            pos += 6;
        }
        NEED(1);
        arrays = p[pos++];
    } else return 0;
    for (int a = 0; a < arrays; a++) {
        NEED(1);
        int type = p[pos++] & (id == AV_CODEC_ID_VVC ? 0x1f : 0x3f), count = 1;
        // VVC DCI (13) and OPI (12) arrays carry exactly one NAL unit.
        if (id != AV_CODEC_ID_VVC || (type != 13 && type != 12)) {
            NEED(2); count = AV_RB16(p + pos); pos += 2;
        }
        for (int i = 0; i < count; i++) {
            NEED(2);
            int length = AV_RB16(p + pos); pos += 2;
            NEED(length);
            if ((ret = append_nal(out, out_size, p + pos, length)) < 0) goto error;
            pos += length;
        }
    }
    return 0;
#undef NEED
invalid:
    ret = AVERROR_INVALIDDATA;
error:
    av_freep(out); *out_size = 0;
    return ret;
}

// Length-prefixed sample -> Annex B, optionally led by parameter sets.
static int packet_with_parameter_sets(AVPacket *pkt, const Segment *seg, int key) {
    int size = (key ? seg->ps_size : 0), n = seg->length_size;
    for (int p = 0; p < pkt->size;) {
        if (pkt->size - p < n) return AVERROR_INVALIDDATA;
        uint32_t length = 0;
        for (int i = 0; i < n; i++) length = length << 8 | pkt->data[p + i];
        if (length > (uint32_t)(pkt->size - p - n)) return AVERROR_INVALIDDATA;
        size += 4 + length; p += n + length;
    }
    AVPacket *out = av_packet_alloc();
    if (!out) return AVERROR(ENOMEM);
    int ret = av_new_packet(out, size);
    if (ret < 0 || (ret = av_packet_copy_props(out, pkt)) < 0) { av_packet_free(&out); return ret; }
    uint8_t *w = out->data;
    if (key && seg->ps_size) { memcpy(w, seg->ps, seg->ps_size); w += seg->ps_size; }
    for (int p = 0; p < pkt->size;) {
        uint32_t length = 0;
        for (int i = 0; i < n; i++) length = length << 8 | pkt->data[p + i];
        AV_WB32(w, 1); memcpy(w + 4, pkt->data + p + n, length);
        w += 4 + length; p += n + length;
    }
    av_packet_unref(pkt);
    av_packet_move_ref(pkt, out);
    av_packet_free(&out);
    return 0;
}

static int read_list(const char *list, Segment **segments, int *count) {
    FILE *file = fopen(list, "rb");
    if (!file) return media_core_fail(AVERROR(ENOENT), "open concat list");
    char line[MAX_NAME + 32];
    const char *slash = strrchr(list, '/');
    int dir = slash ? (int)(slash - list) + 1 : 0, ret = 0;
    *segments = NULL; *count = 0;
    while (fgets(line, sizeof(line), file)) {
        if (strncmp(line, "file '", 6)) continue;
        char *name = line + 6, *end = strchr(name, '\'');
        // Relative, plain names only (the page names files itself).
        if (!end || end == name || end - name > MAX_NAME - dir || (strchr(name, '/') && strchr(name, '/') < end)) {
            ret = media_core_fail(AVERROR(EINVAL), "invalid concat entry"); break;
        }
        if (*count >= MAX_INPUTS) { ret = media_core_fail(AVERROR(EINVAL), "too many concat inputs"); break; }
        Segment *grown = av_realloc_array(*segments, *count + 1, sizeof(Segment));
        if (!grown) { ret = media_core_fail(AVERROR(ENOMEM), "concat list"); break; }
        *segments = grown;
        Segment *seg = &grown[(*count)++];
        memset(seg, 0, sizeof(*seg));
        snprintf(seg->path, sizeof(seg->path), "%.*s%.*s", dir, list, (int)(end - name), name);
    }
    fclose(file);
    if (!ret && *count < 1) ret = media_core_fail(AVERROR(EINVAL), "empty concat list");
    return ret;
}

static int open_segment(const char *path, AVFormatContext **ctx, int *video, int *audio) {
    *ctx = NULL;
    int ret = avformat_open_input(ctx, path, av_find_input_format("mov"), NULL);
    if (ret < 0) return media_core_fail(ret, "open concat input");
    *video = av_find_best_stream(*ctx, AVMEDIA_TYPE_VIDEO, -1, -1, NULL, 0);
    if (*video < 0) { avformat_close_input(ctx); return media_core_fail(*video, "find concat video"); }
    *audio = av_find_best_stream(*ctx, AVMEDIA_TYPE_AUDIO, -1, -1, NULL, 0);
    return 0;
}

static int same_bytes(const AVCodecParameters *a, const AVCodecParameters *b) {
    return a->extradata_size == b->extradata_size &&
        (!a->extradata_size || !memcmp(a->extradata, b->extradata, a->extradata_size));
}

static uint32_t kept_tag(const AVCodecParameters *par) {
    static const uint32_t tags[] = { MKTAG('h','v','c','1'), MKTAG('h','e','v','1'),
        MKTAG('a','v','c','1'), MKTAG('a','v','c','3'), MKTAG('v','v','c','1'),
        MKTAG('v','v','i','1'), MKTAG('a','v','0','1'), MKTAG('m','p','4','a') };
    for (unsigned i = 0; i < sizeof(tags) / sizeof(tags[0]); i++)
        if (par->codec_tag == tags[i]) return tags[i];
    return 0;
}

int media_concat_files(const char *list, const char *output) {
    Segment *segs = NULL;
    int count = 0, ret = read_list(list, &segs, &count);
    AVFormatContext *in = NULL, *out = NULL;
    AVPacket *pkt = NULL;
    AVCodecParameters *first_video = NULL, *first_audio = NULL;
    int inject = 0, has_audio = 0, uniform_tb = 1;
    AVRational video_tb = { 0, 1 };
    if (ret < 0) goto end;
    if (!(first_video = avcodec_parameters_alloc()) || !(first_audio = avcodec_parameters_alloc())) {
        ret = media_core_fail(AVERROR(ENOMEM), "concat parameters"); goto end;
    }
    // Pass 1: compatibility and whether parameter sets must go in-band.
    for (int i = 0; i < count; i++) {
        int v, a;
        if ((ret = open_segment(segs[i].path, &in, &v, &a)) < 0) goto end;
        AVCodecParameters *video = in->streams[v]->codecpar;
        AVCodecParameters *audio = a >= 0 ? in->streams[a]->codecpar : NULL;
        if (!i) {
            avcodec_parameters_copy(first_video, video);
            if (audio) { avcodec_parameters_copy(first_audio, audio); has_audio = 1; }
            video_tb = in->streams[v]->time_base;
        } else {
            if (video->codec_id != first_video->codec_id) {
                ret = media_core_fail(AVERROR(EINVAL), "concat inputs use different video codecs"); goto end;
            }
            if (video->width != first_video->width || video->height != first_video->height) {
                ret = media_core_fail(AVERROR(EINVAL), "concat inputs differ in resolution"); goto end;
            }
            if (has_audio && audio && (audio->codec_id != first_audio->codec_id ||
                    audio->sample_rate != first_audio->sample_rate ||
                    audio->ch_layout.nb_channels != first_audio->ch_layout.nb_channels)) {
                ret = media_core_fail(AVERROR(EINVAL), "concat inputs differ in audio format"); goto end;
            }
            if (!same_bytes(video, first_video)) inject = 1;
            if (av_cmp_q(in->streams[v]->time_base, video_tb)) uniform_tb = 0;
        }
        enum AVCodecID id = video->codec_id;
        if ((ret = media_config_to_annexb(id, video->extradata, video->extradata_size,
                &segs[i].ps, &segs[i].ps_size, &segs[i].length_size)) < 0) {
            ret = media_core_fail(ret, "read concat parameter sets"); goto end;
        }
        avformat_close_input(&in);
    }
    enum AVCodecID vid = first_video->codec_id;
    if (inject && vid != AV_CODEC_ID_HEVC && vid != AV_CODEC_ID_VVC && vid != AV_CODEC_ID_H264)
        inject = 0; // AV1 and others: plain copy as before.

    if ((ret = avformat_alloc_output_context2(&out, NULL, "mp4", output)) < 0 || !out) {
        ret = media_core_fail(ret < 0 ? ret : AVERROR(ENOMEM), "create MP4 muxer"); goto end;
    }
    AVStream *video_out = avformat_new_stream(out, NULL);
    AVStream *audio_out = has_audio ? avformat_new_stream(out, NULL) : NULL;
    if (!video_out || (has_audio && !audio_out)) { ret = media_core_fail(AVERROR(ENOMEM), "create streams"); goto end; }
    if ((ret = avcodec_parameters_copy(video_out->codecpar, first_video)) < 0) {
        ret = media_core_fail(ret, "copy video parameters"); goto end;
    }
    video_out->codecpar->codec_tag = kept_tag(first_video);
    if (inject) {
        // Annex B extradata tells movenc the packets are Annex B too; it
        // builds the configuration record from it and length-prefixes each
        // sample, keeping the in-band parameter sets.
        const Segment *ref = &segs[0];
        for (int i = 0; i < count && !ref->ps_size; i++) ref = &segs[i];
        av_freep(&video_out->codecpar->extradata);
        video_out->codecpar->extradata_size = 0;
        if (ref->ps_size) {
            video_out->codecpar->extradata = av_mallocz(ref->ps_size + AV_INPUT_BUFFER_PADDING_SIZE);
            if (!video_out->codecpar->extradata) { ret = media_core_fail(AVERROR(ENOMEM), "extradata"); goto end; }
            memcpy(video_out->codecpar->extradata, ref->ps, ref->ps_size);
            video_out->codecpar->extradata_size = ref->ps_size;
        }
        video_out->codecpar->codec_tag = vid == AV_CODEC_ID_HEVC ? MKTAG('h','e','v','1')
            : vid == AV_CODEC_ID_VVC ? MKTAG('v','v','i','1') : MKTAG('a','v','c','3');
    }
    video_out->time_base = uniform_tb ? video_tb : (AVRational){ 1, 90000 };
    if (audio_out) {
        if ((ret = avcodec_parameters_copy(audio_out->codecpar, first_audio)) < 0) {
            ret = media_core_fail(ret, "copy audio parameters"); goto end;
        }
        audio_out->codecpar->codec_tag = kept_tag(first_audio);
        audio_out->time_base = (AVRational){ 1, first_audio->sample_rate > 0 ? first_audio->sample_rate : 48000 };
    }
    if (!(out->oformat->flags & AVFMT_NOFILE) &&
        (ret = avio_open(&out->pb, output, AVIO_FLAG_WRITE)) < 0) {
        ret = media_core_fail(ret, "open output MP4"); goto end;
    }
    AVDictionary *options = NULL;
    av_dict_set(&options, "movflags", "+faststart", 0);
    ret = avformat_write_header(out, &options);
    av_dict_free(&options);
    if (ret < 0) { ret = media_core_fail(ret, "write MP4 header"); goto end; }
    if (!(pkt = av_packet_alloc())) { ret = media_core_fail(AVERROR(ENOMEM), "packet"); goto end; }

    // Pass 2: copy packets, each input shifted to where the previous ended.
    int64_t offset = 0, last_dts[2] = { AV_NOPTS_VALUE, AV_NOPTS_VALUE };
    for (int i = 0; i < count; i++) {
        int v, a;
        if ((ret = open_segment(segs[i].path, &in, &v, &a)) < 0) goto end;
        int64_t start = in->start_time != AV_NOPTS_VALUE ? in->start_time : 0, end_time = offset;
        int64_t duration = in->duration > 0 ? in->duration : 0;
        while ((ret = av_read_frame(in, pkt)) >= 0) {
            int slot = pkt->stream_index == v ? 0 : (audio_out && pkt->stream_index == a) ? 1 : -1;
            if (slot < 0) { av_packet_unref(pkt); continue; }
            AVStream *src = in->streams[pkt->stream_index], *dst = slot ? audio_out : video_out;
            if (!slot && inject && (ret = packet_with_parameter_sets(pkt, &segs[i],
                    pkt->flags & AV_PKT_FLAG_KEY)) < 0) {
                av_packet_unref(pkt);
                ret = media_core_fail(ret, "convert concat packet"); goto end;
            }
            int64_t shift = av_rescale_q(offset - start, AV_TIME_BASE_Q, dst->time_base);
            av_packet_rescale_ts(pkt, src->time_base, dst->time_base);
            if (pkt->pts != AV_NOPTS_VALUE) {
                pkt->pts += shift;
                int64_t stop = av_rescale_q(pkt->pts + FFMAX(pkt->duration, 0), dst->time_base, AV_TIME_BASE_Q);
                if (stop > end_time) end_time = stop;
            }
            if (pkt->dts != AV_NOPTS_VALUE) {
                pkt->dts += shift;
                // AAC priming and rounding overlap at each boundary: nudge
                // DTS forward like the FFmpeg CLI instead of failing.
                if (last_dts[slot] != AV_NOPTS_VALUE && pkt->dts <= last_dts[slot]) {
                    int64_t dts = last_dts[slot] + 1;
                    if (pkt->pts != AV_NOPTS_VALUE && pkt->pts >= pkt->dts) pkt->pts += dts - pkt->dts;
                    pkt->dts = dts;
                }
                last_dts[slot] = pkt->dts;
            }
            pkt->stream_index = dst->index;
            pkt->pos = -1;
            ret = av_interleaved_write_frame(out, pkt);
            av_packet_unref(pkt);
            if (ret < 0) { ret = media_core_fail(ret, "write concat packet"); goto end; }
        }
        if (ret != AVERROR_EOF) { ret = media_core_fail(ret, "read concat input"); goto end; }
        ret = 0;
        avformat_close_input(&in);
        // The next input starts where this one's last packet ended; the
        // container duration only covers an input without timestamps.
        offset = end_time > offset ? end_time : offset + duration;
        media_core_progress((double)(i + 1) / count * 0.99);
    }
    if ((ret = av_write_trailer(out)) < 0) { ret = media_core_fail(ret, "finalize MP4"); goto end; }
    media_core_progress(1);
end:
    av_packet_free(&pkt);
    avformat_close_input(&in);
    if (out) {
        if (out->pb && !(out->oformat->flags & AVFMT_NOFILE)) avio_closep(&out->pb);
        avformat_free_context(out);
    }
    avcodec_parameters_free(&first_video);
    avcodec_parameters_free(&first_audio);
    for (int i = 0; i < count; i++) av_freep(&segs[i].ps);
    av_free(segs);
    return ret;
}
