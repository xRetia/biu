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

## Linux arm64 嵌入二进制（resources/ffmpeg/ffmpeg-linux-arm64）

在 Windows 上用 zig（0.17.1）+ FFmpeg n8.1 交叉编译，配置项与上面一致，另加 `--enable-cross-compile --target-os=linux --arch=aarch64`：

- 用 `zig cc -target aarch64-linux-gnu` 的包装脚本作为 `--cc/--cxx`，`zig ar/ranlib` 作 `--ar/--ranlib`，`zig cc`（原生目标）作 `--host-cc`；`--nm` 可用 w64devkit 的 `nm.exe`（zig 0.17 已移除 nm/strip 子命令）
- **不要加 `--disable-asm`**：FFmpeg configure 在禁用汇编时会把 `ARCH` 重置为通用 `c` 并关掉全部架构标志（产物变成非 aarch64 通用构建）
- zig 自带 glibc 头缺少 `sys/sysctl.h`，而 `check_func sysctl` 只试符号会误判为有；configure 成功后把 `config.h` 的 `HAVE_SYSCTL` 改为 0 再 `make -j ffmpeg`
- 产物可用性与校验：ELF aarch64（e_machine=0xb7），config 内嵌串含 `--arch=aarch64`、无 `--enable-gpl`（LGPL 2.1+）；SHA-256 `cbc7962d92e7ac4dd32b47309479cc319def87af723e9d3b070bf6e0afac66da`（未 strip，3.3MB）
产物为 `lib/*.lib`（macOS）或 `lib/*.a`（Linux），头文件同上，按对应 `TARGET`（如
`x86_64-unknown-linux-gnu`、`aarch64-apple-darwin`）放入对应目录。

## 许可

FFmpeg 本体为 LGPL 2.1+（未启用 x264 等 GPL 组件），随包保留 `COPYING.LGPLv2.1`。
