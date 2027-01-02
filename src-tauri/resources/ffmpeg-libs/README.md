# FFmpeg 静态库（用于进程内无损 remux）

下载完成后的封装改用 FFmpeg 静态库直接在 Biu 进程内完成（`csrc/remux.c` + `src/services/remux.rs`），
不启动外部 `ffmpeg.exe`、不写临时可执行文件。构建时按 Rust `TARGET` 读取 `resources/ffmpeg-libs/<target>/lib`
与 `resources/ffmpeg-libs/<target>/include`，`build.rs` 编译 `csrc/remux.c` 并链接这些静态库；
目录不存在时回退到嵌入 ffmpeg 二进制的外部进程方案。

目录结构：

```
ffmpeg-libs/<TARGET>/
├── lib/          # avformat.lib / avcodec.lib / avutil.lib / swresample.lib（或 .a）
├── include/      # libavformat、libavcodec、libavutil 的头文件
└── COPYING.LGPLv2.1
```

## Windows（x86_64-pc-windows-msvc）

```powershell
# 版本固定：随包分发的预编译二进制为 git-2025-12-23-26a7fc2，LGPL 义务要求
# 分发的库能对应到精确源码，克隆后必须 checkout 到该提交再编译。
git clone https://github.com/FFmpeg/FFmpeg.git
cd FFmpeg
git checkout 26a7fc2
.\configure --toolchain=msvc --disable-x86asm --disable-debug --disable-doc --disable-ffplay --disable-ffprobe --disable-avdevice --disable-swscale --disable-network --disable-everything --enable-protocol=file --enable-demuxer="mov,matroska,flac,mp3,aac,mpegts" --enable-muxer="mp4,ipod,matroska,flac,mp3" --enable-parser="aac,h264,hevc,mp3,flac,vorbis,opus" --enable-bsf="aac_adtstoasc,h264_metadata,hevc_metadata" --enable-small --disable-shared --enable-static
mingw32-make -j
# 产物：libavformat/avformat.lib、libavcodec/avcodec.lib、libavutil/avutil.lib、libswresample/swresample.lib
# 头文件：libavformat/、libavcodec/、libavutil/ 下的 .h
```

## Linux / macOS

配置项与 Windows 相同，去掉 `--toolchain=msvc --disable-x86asm`，用系统 `make -j`。
产物为 `lib/*.lib`（macOS）或 `lib/*.a`（Linux），头文件同上，按对应 `TARGET`（如
`x86_64-unknown-linux-gnu`、`aarch64-apple-darwin`）放入对应目录。

## 许可

FFmpeg 本体为 LGPL 2.1+（未启用 x264 等 GPL 组件），随包保留 `COPYING.LGPLv2.1`。
