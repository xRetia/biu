fn main() {
    // tauri-build 只监听配置、资源等路径，图标文件（icon.ico 等）变化时不会重跑构建脚本，
    // 导致新图标不会重新编译进 exe 的图标资源。这里显式监听 icons 目录。
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
