#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "libavcodec/avcodec.h"
#include "libavformat/avformat.h"
#include "libavformat/avio.h"
#include "libavutil/avutil.h"
#include "libavutil/dict.h"
#include "libavutil/error.h"
#include "libavutil/mathematics.h"
#include "libavutil/rational.h"

typedef int (*biu_progress_cb)(void *user, double position_secs, double duration_secs);

typedef struct BiuInput {
    AVFormatContext *ctx;
    int stream_index;
    AVPacket *packet;
    int has_packet;
} BiuInput;

static void biu_set_error(char *buffer, int size, const char *message) {
    if (buffer == NULL || size <= 0) {
        return;
    }
    snprintf(buffer, (size_t)size, "%s", message != NULL ? message : "unknown error");
}

static void biu_set_av_error(char *buffer, int size, const char *prefix, int code) {
    char detail[AV_ERROR_MAX_STRING_SIZE];
    detail[0] = '\0';
    av_strerror(code, detail, sizeof(detail));
    if (buffer != NULL && size > 0) {
        snprintf(buffer, (size_t)size, "%s: %s", prefix, detail);
    }
}

static int biu_open_input(BiuInput *input, const char *path, enum AVMediaType type,
                          char *error_buffer, int error_buffer_size) {
    int ret = avformat_open_input(&input->ctx, path, NULL, NULL);
    if (ret < 0) {
        biu_set_av_error(error_buffer, error_buffer_size, "打开输入失败", ret);
        return ret;
    }
    ret = avformat_find_stream_info(input->ctx, NULL);
    if (ret < 0) {
        biu_set_av_error(error_buffer, error_buffer_size, "读取媒体信息失败", ret);
        avformat_close_input(&input->ctx);
        return ret;
    }
    int index = av_find_best_stream(input->ctx, type, -1, -1, NULL, 0);
    if (index < 0) {
        biu_set_error(error_buffer, error_buffer_size,
                      type == AVMEDIA_TYPE_VIDEO ? "未找到视频流" : "未找到音频流");
        avformat_close_input(&input->ctx);
        return index;
    }
    input->stream_index = index;
    input->packet = av_packet_alloc();
    if (input->packet == NULL) {
        biu_set_error(error_buffer, error_buffer_size, "分配 packet 失败");
        avformat_close_input(&input->ctx);
        return AVERROR(ENOMEM);
    }
    input->has_packet = 0;
    return 0;
}

static void biu_close_input(BiuInput *input) {
    if (input->packet != NULL) {
        av_packet_free(&input->packet);
    }
    if (input->ctx != NULL) {
        avformat_close_input(&input->ctx);
    }
}

/* 读取选中流的下一帧：1=成功，0=EOF，<0=错误 */
static int biu_read_next(BiuInput *input) {
    if (input->has_packet) {
        return 1;
    }
    while (1) {
        int ret = av_read_frame(input->ctx, input->packet);
        if (ret == AVERROR_EOF) {
            return 0;
        }
        if (ret < 0) {
            return ret;
        }
        if (input->packet->stream_index != input->stream_index) {
            av_packet_unref(input->packet);
            continue;
        }
        input->has_packet = 1;
        return 1;
    }
}

static int64_t biu_packet_ts(const AVPacket *packet) {
    if (packet->dts != AV_NOPTS_VALUE) {
        return packet->dts;
    }
    return packet->pts;
}

/* 把 video_path（可为空）与 audio_path（可为空）无损封装为 output_path。
 * 返回 0 成功；1 取消；2 暂停；负值为 FFmpeg 错误码。 */
int biu_remux(const char *video_path, const char *audio_path, const char *output_path,
              const char *format_name, int faststart, double duration_secs,
              biu_progress_cb callback, void *user,
              char *error_buffer, int error_buffer_size) {
    BiuInput inputs[2];
    memset(inputs, 0, sizeof(inputs));
    int input_count = 0;
    AVFormatContext *out_ctx = NULL;
    int out_stream_indices[2] = {-1, -1};
    AVDictionary *options = NULL;
    int result = 0;

    av_log_set_level(AV_LOG_QUIET);

    if (video_path != NULL && video_path[0] != '\0') {
        result = biu_open_input(&inputs[input_count], video_path, AVMEDIA_TYPE_VIDEO,
                                error_buffer, error_buffer_size);
        if (result < 0) {
            goto cleanup;
        }
        input_count++;
    }
    if (audio_path != NULL && audio_path[0] != '\0') {
        result = biu_open_input(&inputs[input_count], audio_path, AVMEDIA_TYPE_AUDIO,
                                error_buffer, error_buffer_size);
        if (result < 0) {
            goto cleanup;
        }
        input_count++;
    }
    if (input_count == 0) {
        biu_set_error(error_buffer, error_buffer_size, "没有输入文件");
        result = AVERROR(EINVAL);
        goto cleanup;
    }

    result = avformat_alloc_output_context2(&out_ctx, NULL, format_name, output_path);
    if (result < 0 || out_ctx == NULL) {
        biu_set_error(error_buffer, error_buffer_size, "无法创建输出格式");
        result = result < 0 ? result : AVERROR(EINVAL);
        goto cleanup;
    }

    for (int i = 0; i < input_count; i++) {
        AVStream *in_stream = inputs[i].ctx->streams[inputs[i].stream_index];
        AVStream *out_stream = avformat_new_stream(out_ctx, NULL);
        if (out_stream == NULL) {
            biu_set_error(error_buffer, error_buffer_size, "创建输出流失败");
            result = AVERROR(ENOMEM);
            goto cleanup;
        }
        result = avcodec_parameters_copy(out_stream->codecpar, in_stream->codecpar);
        if (result < 0) {
            biu_set_av_error(error_buffer, error_buffer_size, "复制流参数失败", result);
            goto cleanup;
        }
        out_stream->codecpar->codec_tag = 0;
        out_stream_indices[i] = out_stream->index;
    }

    if (!(out_ctx->oformat->flags & AVFMT_NOFILE)) {
        result = avio_open(&out_ctx->pb, output_path, AVIO_FLAG_WRITE);
        if (result < 0) {
            biu_set_av_error(error_buffer, error_buffer_size, "打开输出文件失败", result);
            goto cleanup;
        }
    }

    if (faststart) {
        av_dict_set(&options, "movflags", "+faststart", 0);
    }
    result = avformat_write_header(out_ctx, &options);
    av_dict_free(&options);
    options = NULL;
    if (result < 0) {
        biu_set_av_error(error_buffer, error_buffer_size, "写入文件头失败", result);
        goto cleanup;
    }

    while (1) {
        for (int i = 0; i < input_count; i++) {
            int read = biu_read_next(&inputs[i]);
            if (read < 0) {
                biu_set_av_error(error_buffer, error_buffer_size, "读取媒体数据失败", read);
                result = read;
                goto cleanup;
            }
            if (read == 0) {
                /* 任一输入结束即停止，对应 ffmpeg -shortest。 */
                goto write_trailer;
            }
        }

        int chosen = 0;
        if (input_count == 2) {
            AVStream *stream0 = inputs[0].ctx->streams[inputs[0].stream_index];
            AVStream *stream1 = inputs[1].ctx->streams[inputs[1].stream_index];
            int64_t ts0 = biu_packet_ts(inputs[0].packet);
            int64_t ts1 = biu_packet_ts(inputs[1].packet);
            if (av_compare_ts(ts0, stream0->time_base, ts1, stream1->time_base) > 0) {
                chosen = 1;
            }
        }

        AVStream *in_stream = inputs[chosen].ctx->streams[inputs[chosen].stream_index];
        AVStream *out_stream = out_ctx->streams[out_stream_indices[chosen]];
        AVPacket *packet = inputs[chosen].packet;
        int64_t ts = biu_packet_ts(packet);
        double position = ts == AV_NOPTS_VALUE ? 0.0 : (double)ts * av_q2d(in_stream->time_base);

        av_packet_rescale_ts(packet, in_stream->time_base, out_stream->time_base);
        packet->stream_index = out_stream->index;
        result = av_interleaved_write_frame(out_ctx, packet);
        av_packet_unref(packet);
        inputs[chosen].has_packet = 0;
        if (result < 0) {
            biu_set_av_error(error_buffer, error_buffer_size, "写入媒体数据失败", result);
            goto cleanup;
        }

        if (callback != NULL) {
            int decision = callback(user, position, duration_secs);
            if (decision != 0) {
                result = decision;
                goto cleanup;
            }
        }
    }

write_trailer:
    result = av_write_trailer(out_ctx);
    if (result < 0) {
        biu_set_av_error(error_buffer, error_buffer_size, "写入文件尾失败", result);
        goto cleanup;
    }

cleanup:
    if (options != NULL) {
        av_dict_free(&options);
    }
    if (out_ctx != NULL) {
        if (!(out_ctx->oformat->flags & AVFMT_NOFILE) && out_ctx->pb != NULL) {
            avio_closep(&out_ctx->pb);
        }
        avformat_free_context(out_ctx);
    }
    for (int i = 0; i < input_count; i++) {
        biu_close_input(&inputs[i]);
    }
    return result;
}
