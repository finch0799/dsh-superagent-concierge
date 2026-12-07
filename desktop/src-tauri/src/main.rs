// Prevents additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "linux")]
    {
        // Mitigate NVIDIA/Wayland WebKitGTK DMA-BUF blank-screen regressions unless the user explicitly configured it.
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
        let wants_headless = std::env::args().any(|arg| arg == "--headless")
            || (std::env::var_os("DISPLAY").is_none() && std::env::var_os("WAYLAND_DISPLAY").is_none());
        if wants_headless {
            superagent_studio_lib::run_headless();
            return;
        }
    }

    superagent_studio_lib::run()
}
