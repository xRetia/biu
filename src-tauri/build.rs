fn main() {
    // Windows N 可能未安装媒体功能包。直到启动字幕任务时才加载系统解码库。
    if std::env::var("TARGET").is_ok_and(|target| target.ends_with("windows-msvc")) {
        println!("cargo:rustc-link-lib=delayimp");
        for dll in ["mfplat.dll", "mfreadwrite.dll"] {
            println!("cargo:rustc-link-arg-bins=/DELAYLOAD:{dll}");
        }
    }
    // tauri-build 只监听配置、资源等路径，图标文件（icon.ico 等）变化时不会重跑构建脚本，
    // 导致新图标不会重新编译进 exe 的图标资源。这里显式监听 icons 目录。
    println!("cargo:rerun-if-changed=icons");
    println!("cargo:rerun-if-changed=resources/ffmpeg");
    println!("cargo:rerun-if-changed=resources/ffmpeg-libs");
    println!("cargo:rerun-if-changed=csrc/remux.c");
    println!("cargo:rerun-if-env-changed=BIU_FFMPEG_LIBS");
    println!("cargo:rustc-check-cfg=cfg(biu_ffmpeg_remux)");
    if configure_ffmpeg_remux() {
        println!("cargo:rustc-cfg=biu_ffmpeg_remux");
    }
    tauri_build::build()
}

/// 存在预编译的 FFmpeg 静态库时，编译进程内 remux 的 C 封装并链接静态库。
fn configure_ffmpeg_remux() -> bool {
    let target = std::env::var("TARGET").unwrap_or_default();
    let dir = match std::env::var("BIU_FFMPEG_LIBS") {
        Ok(path) if !path.trim().is_empty() => std::path::PathBuf::from(path),
        _ => std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("ffmpeg-libs")
            .join(&target),
    };
    let lib_dir = dir.join("lib");
    let include_dir = dir.join("include");
    let lib_name = if target.contains("windows") {
        "avformat.lib"
    } else {
        "libavformat.a"
    };
    if !lib_dir.join(lib_name).is_file() {
        return false;
    }

    let mut build = cc::Build::new();
    build.file("csrc/remux.c");
    build.include(&include_dir);
    build.flag_if_supported("/utf-8");
    build.compile("biremux");

    println!("cargo:rustc-link-search=native={}", lib_dir.display());
    for lib in ["avformat", "avcodec", "avutil", "swresample"] {
        println!("cargo:rustc-link-lib=static={lib}");
    }
    if target.contains("windows") {
        for lib in ["ole32", "user32", "bcrypt"] {
            println!("cargo:rustc-link-lib={lib}");
        }
    }
    true
}
