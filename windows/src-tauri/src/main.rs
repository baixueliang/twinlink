// TwinLink 双生（Windows 版）入口。业务逻辑在 lib.rs，前端在 ../src。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    twinlink_lib::run()
}
