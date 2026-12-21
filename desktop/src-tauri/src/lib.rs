use serde::Deserialize;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, Url, WindowEvent};
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
#[cfg(unix)]
use std::os::unix::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Default)]
struct EngineState {
    child: Option<Child>,
    url: Option<String>,
    data_dir: Option<String>,
    splash_url: Option<String>,
    log_file: Option<String>,
    generation: u64,
}

struct EngineSupervisor {
    state: Arc<Mutex<EngineState>>,
    lifecycle: Arc<Mutex<()>>,
}

impl EngineSupervisor {
    fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(EngineState::default())),
            lifecycle: Arc::new(Mutex::new(())),
        }
    }
}

impl Clone for EngineSupervisor {
    fn clone(&self) -> Self {
        Self {
            state: self.state.clone(),
            lifecycle: self.lifecycle.clone(),
        }
    }
}

struct RuntimePaths {
    node_bin: PathBuf,
    boot_script: PathBuf,
    portable_data: Option<PathBuf>,
}

#[derive(Deserialize)]
struct ReadyPayload {
    url: String,
    #[serde(rename = "dataDir")]
    data_dir: Option<String>,
    #[serde(rename = "logFile")]
    log_file: Option<String>,
}

#[derive(Deserialize)]
struct ErrorPayload {
    message: String,
    #[serde(rename = "dataDir")]
    data_dir: Option<String>,
    #[serde(rename = "logFile")]
    log_file: Option<String>,
}

fn node_exe_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    }
}

fn locate_portable_beside_exe() -> Option<RuntimePaths> {
    let exe = std::env::current_exe().ok()?;
    let exe_dir = exe.parent()?;
    let rt = exe_dir.join("runtime");
    let boot = rt.join("boot.mjs");
    if !boot.exists() {
        return None;
    }
    let bundled_node = rt.join(node_exe_name());
    let node_bin = if bundled_node.exists() {
        bundled_node
    } else {
        PathBuf::from(node_exe_name())
    };
    let portable_data = if exe_dir.join("portable.flag").exists() || exe_dir.join("data").exists() {
        Some(exe_dir.join("data"))
    } else {
        None
    };
    Some(RuntimePaths {
        node_bin,
        boot_script: boot,
        portable_data,
    })
}

fn locate_runtime(app: Option<&AppHandle>) -> RuntimePaths {
    // 1. Portable green-package layout: `superagent-studio(.exe)` beside `runtime/` and `data/`.
    if let Some(portable) = locate_portable_beside_exe() {
        return portable;
    }

    // 2. Tauri bundled resources fallback.
    if let Some(handle) = app {
        if let Ok(res_dir) = handle.path().resource_dir() {
            let rt = res_dir.join("runtime");
            let boot = rt.join("boot.mjs");
            if boot.exists() {
                let bundled_node = rt.join(node_exe_name());
                let node_bin = if bundled_node.exists() {
                    bundled_node
                } else {
                    PathBuf::from(node_exe_name())
                };
                return RuntimePaths {
                    node_bin,
                    boot_script: boot,
                    portable_data: None,
                };
            }
        }
    }

    // 3. Development fallback: repo-relative `desktop/scripts/boot.mjs`.
    let dev_boot = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("scripts")
        .join("boot.mjs");
    RuntimePaths {
        node_bin: PathBuf::from(node_exe_name()),
        boot_script: dev_boot,
        portable_data: None,
    }
}

fn resolve_expected_data_dir(rt: &RuntimePaths) -> Option<String> {
    if let Ok(explicit) = std::env::var("DSH_SUPERAGENT_DATA_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Some(dir) = &rt.portable_data {
        return Some(dir.to_string_lossy().into_owned());
    }
    #[cfg(target_os = "windows")]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return Some(PathBuf::from(local).join("dsh-superagent").to_string_lossy().into_owned());
    }
    #[cfg(not(target_os = "windows"))]
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        if !xdg.trim().is_empty() {
            return Some(PathBuf::from(xdg).join("dsh-superagent").to_string_lossy().into_owned());
        }
    }
    None
}

fn build_engine_command(rt: &RuntimePaths) -> Command {
    let mut cmd = Command::new(&rt.node_bin);
    cmd.arg(&rt.boot_script);
    if let Some(data_dir) = &rt.portable_data {
        cmd.env("DSH_SUPERAGENT_PORTABLE", "1");
        // Never clobber an explicit caller-supplied `DSH_SUPERAGENT_DATA_DIR`.
        if std::env::var_os("DSH_SUPERAGENT_DATA_DIR").is_none() {
            cmd.env("DSH_SUPERAGENT_DATA_DIR", data_dir);
        }
    }
    cmd
}

fn data_dir_for(handle: &AppHandle, state: &Arc<Mutex<EngineState>>) -> Option<PathBuf> {
    if let Ok(guard) = state.lock() {
        if let Some(dir) = guard.data_dir.as_ref() {
            if !dir.trim().is_empty() {
                return Some(PathBuf::from(dir));
            }
        }
    }
    let rt = locate_runtime(Some(handle));
    resolve_expected_data_dir(&rt).map(PathBuf::from)
}

fn read_close_action(handle: &AppHandle, state: &Arc<Mutex<EngineState>>) -> String {
    let Some(data_dir) = data_dir_for(handle, state) else {
        return "auto".into();
    };
    let prefs_path = data_dir.join("state").join("concierge-prefs.json");
    let Ok(text) = std::fs::read_to_string(&prefs_path) else {
        return "auto".into();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
        return "auto".into();
    };
    match value.get("closeAction").and_then(|v| v.as_str()) {
        Some("tray") => "tray".into(),
        Some("exit") => "exit".into(),
        _ => "auto".into(),
    }
}

fn has_enabled_background_tasks(data_dir: &std::path::Path) -> bool {
    let checks = [
        ("concierge-schedule.json", "schedules"),
        ("concierge-feeds.json", "feeds"),
    ];
    for (file, key) in checks {
        let path = data_dir.join("state").join(file);
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        if let Some(list) = value.get(key).and_then(|v| v.as_array()) {
            if list
                .iter()
                .any(|item| item.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false))
            {
                return true;
            }
        }
    }
    false
}

fn should_minimize_to_tray(action: &str, has_background_tasks: bool) -> bool {
    match action {
        "exit" => false,
        "tray" => true,
        _ => has_background_tasks,
    }
}

#[cfg(target_os = "windows")]
#[link(name = "user32")]
extern "system" {
    fn MessageBoxW(
        hwnd: *mut std::ffi::c_void,
        text: *const u16,
        caption: *const u16,
        utype: u32,
    ) -> i32;
}

#[cfg(target_os = "windows")]
fn show_close_notice(has_background_tasks: bool) {
    let msg = if has_background_tasks {
        "Superagent Studio 已最小化到系统托盘，后台的定时任务/订阅源会继续运行。\n\n如需彻底退出，请右键任务栏托盘图标并选择「彻底退出」，或在「设置 → 外观与通知」中把「关闭窗口时」改为「直接退出」。"
    } else {
        "Superagent Studio 已最小化到系统托盘，程序仍在后台运行。\n\n如需彻底退出，请右键任务栏托盘图标并选择「彻底退出」，或在「设置 → 外观与通知」中把「关闭窗口时」改为「直接退出」。"
    };
    let text_wide: Vec<u16> = msg.encode_utf16().chain(std::iter::once(0)).collect();
    let caption_wide: Vec<u16> = "Superagent Studio"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    std::thread::spawn(move || unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text_wide.as_ptr(),
            caption_wide.as_ptr(),
            0x0000_0040,
        );
    });
}

/// Runs the local engine in headless mode (e.g. Linux server or `--headless` without X11/Wayland),
/// automatically respawning when `boot.mjs` exits with code 75 (`SUPERAGENT_RESTART`).
pub fn run_headless() {
    let rt = locate_runtime(None);
    if !rt.boot_script.exists() {
        eprintln!("找不到引擎启动脚本：{}", rt.boot_script.display());
        std::process::exit(1);
    }
    loop {
        let mut cmd = build_engine_command(&rt);
        let status = cmd
            .stdin(Stdio::inherit())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .status();
        match status {
            Ok(s) if s.code() == Some(75) => {
                eprintln!("[superagent] 收到重启信号 (exit 75)，正在重新启动引擎…");
                std::thread::sleep(std::time::Duration::from_millis(300));
                continue;
            }
            Ok(s) => std::process::exit(s.code().unwrap_or(0)),
            Err(err) => {
                eprintln!("无法启动 Node 运行时 ({}): {}", rt.node_bin.display(), err);
                std::process::exit(1);
            }
        }
    }
}

fn stop_engine(state: &Arc<Mutex<EngineState>>) {
    if let Ok(mut guard) = state.lock() {
        // Advance generation first so any dying stdout/stderr reader from the stopped engine never hijacks the UI.
        guard.generation = guard.generation.wrapping_add(1);
        if let Some(mut child) = guard.child.take() {
            let pid = child.id();
            // Closing stdin first signals `boot.mjs` to gracefully stop `dsh` and release `state.lock`.
            drop(child.stdin.take());
            // Wait up to 3.5s so `boot.mjs` (2.8s escalation) can finish graceful shutdown cleanly.
            for _ in 0..70 {
                if let Ok(Some(_)) = child.try_wait() {
                    guard.url = None;
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            // Fallback: kill the entire process tree so no orphan `node` ever holds `state.lock`.
            #[cfg(target_os = "windows")]
            {
                let mut kill_cmd = Command::new("taskkill");
                kill_cmd
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                let _ = kill_cmd.status();
            }
            #[cfg(unix)]
            {
                let pgid = format!("-{pid}");
                let _ = Command::new("kill").args(["-TERM", &pgid]).status();
                std::thread::sleep(std::time::Duration::from_millis(300));
                let _ = Command::new("kill").args(["-KILL", &pgid]).status();
                let _ = child.kill();
            }
            let _ = child.wait();
        }
        guard.url = None;
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn default_splash_url() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "http://tauri.localhost/index.html"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "tauri://localhost/index.html"
    }
}

fn is_valid_splash_url(url: &str) -> bool {
    url.starts_with("http://tauri.localhost")
        || url.starts_with("https://tauri.localhost")
        || url.starts_with("tauri://localhost")
}

fn build_splash_url(state: &Arc<Mutex<EngineState>>, key: &str, value: &str) -> Option<Url> {
    let base = state
        .lock()
        .ok()
        .and_then(|g| g.splash_url.clone())
        .filter(|u| is_valid_splash_url(u))
        .unwrap_or_else(|| default_splash_url().to_string());
    let mut parsed = Url::parse(&base).ok()?;
    parsed.set_query(None);
    parsed.set_fragment(None);
    // Keep URL query bounded so WebView2 navigation never fails on huge stack traces.
    let clipped: String = value.chars().take(1500).collect();
    parsed.query_pairs_mut().append_pair(key, &clipped);
    Some(parsed)
}

fn report_boot_error(app: &AppHandle, state: &Arc<Mutex<EngineState>>, message: &str) {
    show_main_window(app);
    if let Some(win) = app.get_webview_window("main") {
        // Always navigate to bundled splash with `?err=...` so an error NEVER lands on `about:blank` or a closed local server.
        if let Some(parsed) = build_splash_url(state, "err", message) {
            let _ = win.navigate(parsed);
        }
        let js_msg = serde_json::to_string(message).unwrap_or_else(|_| "\"启动失败\"".into());
        let _ = win.eval(&format!(
            "window.__setBootError && window.__setBootError({js_msg});"
        ));
    }
}

fn reset_to_splash(app: &AppHandle, state: &Arc<Mutex<EngineState>>, status: &str) {
    if let Some(win) = app.get_webview_window("main") {
        if let Some(parsed) = build_splash_url(state, "status", status) {
            let _ = win.navigate(parsed);
        }
        let js_msg = serde_json::to_string(status).unwrap_or_else(|_| "\"正在重启引擎…\"".into());
        let _ = win.eval(&format!(
            "window.__setBootStatus && window.__setBootStatus({js_msg});"
        ));
    }
}

fn is_current_generation(state: &Arc<Mutex<EngineState>>, gen: u64) -> bool {
    state.lock().map(|g| g.generation == gen).unwrap_or(false)
}

fn spawn_engine(app: AppHandle, sup: EngineSupervisor) {
    let _life_guard = sup.lifecycle.lock().unwrap_or_else(|e| e.into_inner());
    let state = sup.state.clone();
    stop_engine(&state);
    let rt = locate_runtime(Some(&app));
    // Pre-populate `data_dir` BEFORE spawning so tray "打开本地数据目录" works even on boot failure!
    let expected_data_dir = resolve_expected_data_dir(&rt);
    let my_gen = if let Ok(mut guard) = state.lock() {
        if expected_data_dir.is_some() {
            guard.data_dir = expected_data_dir;
        }
        guard.generation = guard.generation.wrapping_add(1);
        guard.generation
    } else {
        0
    };

    if !rt.boot_script.exists() {
        report_boot_error(
            &app,
            &state,
            &format!("找不到引擎启动脚本：{}", rt.boot_script.display()),
        );
        return;
    }

    let mut cmd = build_engine_command(&rt);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            report_boot_error(
                &app,
                &state,
                &format!("无法启动 Node 运行时 ({}): {}", rt.node_bin.display(), err),
            );
            return;
        }
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    if let Ok(mut guard) = state.lock() {
        guard.child = Some(child);
    }

    let err_reported = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let err_reported_stderr = err_reported.clone();

    // Monitor stderr for structured `SUPERAGENT_ERROR` messages.
    if let Some(err_stream) = stderr {
        let app_err = app.clone();
        let state_err = state.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(err_stream);
            for line in reader.lines().map_while(Result::ok) {
                if !is_current_generation(&state_err, my_gen) {
                    break;
                }
                if let Some(json_str) = line.strip_prefix("SUPERAGENT_ERROR ") {
                    if let Ok(payload) = serde_json::from_str::<ErrorPayload>(json_str) {
                        if let Some(dir) = payload.data_dir {
                            if let Ok(mut guard) = state_err.lock() {
                                guard.data_dir = Some(dir);
                            }
                        }
                        if let Some(log_file) = payload.log_file {
                            if let Ok(mut guard) = state_err.lock() {
                                guard.log_file = Some(log_file);
                            }
                        }
                        err_reported_stderr.store(true, std::sync::atomic::Ordering::SeqCst);
                        report_boot_error(&app_err, &state_err, &payload.message);
                    }
                }
            }
        });
    }

    // Monitor stdout for `SUPERAGENT_STATUS`, `SUPERAGENT_READY`, and `SUPERAGENT_RESTART`.
    if let Some(out_stream) = stdout {
        let app_ok = app.clone();
        let sup_ok = sup.clone();
        let state_ok = state.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(out_stream);
            let mut got_ready = false;
            let mut got_restart = false;
            for line in reader.lines().map_while(Result::ok) {
                if !is_current_generation(&state_ok, my_gen) {
                    break;
                }
                if let Some(status_msg) = line.strip_prefix("SUPERAGENT_STATUS ") {
                    if let Some(win) = app_ok.get_webview_window("main") {
                        let js_msg = serde_json::to_string(status_msg).unwrap_or_else(|_| "\"正在启动…\"".into());
                        let _ = win.eval(&format!("window.__setBootStatus && window.__setBootStatus({js_msg});"));
                    }
                    continue;
                }
                if line.trim() == "SUPERAGENT_RESTART" {
                    got_restart = true;
                    show_main_window(&app_ok);
                    reset_to_splash(&app_ok, &state_ok, "正在应用新配置并重启智能体引擎…");
                    let app_re = app_ok.clone();
                    let sup_re = sup_ok.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(450));
                        // Only respawn if another restart hasn't already superseded this generation.
                        if is_current_generation(&sup_re.state, my_gen) {
                            spawn_engine(app_re, sup_re);
                        }
                    });
                    break;
                }
                if let Some(json_str) = line.strip_prefix("SUPERAGENT_READY ") {
                    if let Ok(payload) = serde_json::from_str::<ReadyPayload>(json_str) {
                        got_ready = true;
                        if let Ok(mut guard) = state_ok.lock() {
                            guard.url = Some(payload.url.clone());
                            if payload.data_dir.is_some() {
                                guard.data_dir = payload.data_dir.clone();
                            }
                            if payload.log_file.is_some() {
                                guard.log_file = payload.log_file.clone();
                            }
                        }
                        if let (Some(win), Ok(parsed)) = (
                            app_ok.get_webview_window("main"),
                            Url::parse(&payload.url),
                        ) {
                            let _ = win.navigate(parsed);
                        }
                    }
                }
            }
            // Only report unexpected exit if this generation is still active (never hijack a newer restart!).
            if !got_ready
                && !got_restart
                && !err_reported.load(std::sync::atomic::Ordering::SeqCst)
                && is_current_generation(&state_ok, my_gen)
            {
                report_boot_error(
                    &app_ok,
                    &state_ok,
                    "引擎进程意外退出，未能完成启动。请通过托盘「打开本地数据目录 → logs/engine.log」查看详细日志，或点击托盘「重启后台引擎」。",
                );
            }
        });
    }
}

#[tauri::command]
fn open_log_folder(app: AppHandle, sup: tauri::State<'_, EngineSupervisor>) {
    let data_dir = data_dir_for(&app, &sup.state);
    let log_file = sup
        .state
        .lock()
        .ok()
        .and_then(|guard| guard.log_file.clone());
    let log_dir = log_file
        .as_deref()
        .and_then(|file| std::path::Path::new(file).parent().map(|p| p.to_path_buf()))
        .or_else(|| data_dir.map(|dir| dir.join("logs")));
    if let Some(dir) = log_dir {
        let _ = std::fs::create_dir_all(&dir);
        let _ = app.opener().open_path(dir.to_string_lossy().into_owned(), None::<&str>);
    }
}

#[tauri::command]
fn restart_engine_from_splash(app: AppHandle, sup: tauri::State<'_, EngineSupervisor>) {
    show_main_window(&app);
    reset_to_splash(&app, &sup.state, "正在重新启动智能体引擎…");
    let sup_owned = sup.inner().clone();
    let app_bg = app.clone();
    std::thread::spawn(move || {
        spawn_engine(app_bg, sup_owned);
    });
}

pub fn run() {
    // Keep Windows WebView2 cache inside `<portable>/data/webview` when running portable so %LOCALAPPDATA% stays clean.
    #[cfg(target_os = "windows")]
    if std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_none() {
        if let Some(rt) = locate_portable_beside_exe() {
            if let Some(data_dir) = rt.portable_data {
                let webview_dir = data_dir.join("webview");
                let _ = std::fs::create_dir_all(&webview_dir);
                std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", webview_dir);
            }
        }
    }

    let supervisor = EngineSupervisor::new();
    let sup_for_setup = supervisor.clone();
    let sup_for_exit = supervisor.clone();
    let sup_for_close = supervisor.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .manage(supervisor.clone())
        .invoke_handler(tauri::generate_handler![
            open_log_folder,
            restart_engine_from_splash
        ])
        .on_window_event(move |window, event| {
            // Windows: default to a smart close — exit directly when nothing runs in the background,
            // otherwise minimize to the tray with a clear notice so background schedules keep working.
            // On Linux, GNOME often hides tray icons by default — let close exit cleanly instead of stranding the window.
            #[cfg(target_os = "windows")]
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app_handle = window.app_handle();
                let state = sup_for_close.state.clone();
                let action = read_close_action(app_handle, &state);
                let has_background = data_dir_for(app_handle, &state)
                    .map(|dir| has_enabled_background_tasks(&dir))
                    .unwrap_or(false);
                if should_minimize_to_tray(&action, has_background) {
                    api.prevent_close();
                    let _ = window.hide();
                    show_close_notice(has_background);
                } else {
                    api.prevent_close();
                    // Hide immediately so closing feels instant while `stop_engine` finishes graceful shutdown.
                    let _ = window.hide();
                    stop_engine(&state);
                    app_handle.exit(0);
                }
            }
            #[cfg(not(target_os = "windows"))]
            let _ = (window, event, &sup_for_close);
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let open_item = MenuItem::with_id(app, "open", "打开 Superagent 工作台", true, None::<&str>)?;
            let browser_item = MenuItem::with_id(app, "browser", "在默认浏览器中打开", true, None::<&str>)?;
            let data_item = MenuItem::with_id(app, "data", "打开本地数据目录", true, None::<&str>)?;
            let restart_item = MenuItem::with_id(app, "restart", "重启后台引擎", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "彻底退出", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&open_item, &browser_item, &data_item, &restart_item, &quit_item],
            )?;

            let tray_sup = sup_for_setup.clone();
            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Superagent Studio · 运行中");
            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            // Tray icon creation is best-effort on Linux desktops without AppIndicator support.
            let _ = tray_builder
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => show_main_window(app),
                    "browser" => {
                        let url = tray_sup
                            .state
                            .lock()
                            .ok()
                            .and_then(|g| g.url.clone())
                            .unwrap_or_else(|| "http://127.0.0.1:3082/concierge".into());
                        let _ = app.opener().open_url(url, None::<&str>);
                    }
                    "data" => {
                        if let Some(dir) = tray_sup.state.lock().ok().and_then(|g| g.data_dir.clone()) {
                            let _ = app.opener().open_path(dir, None::<&str>);
                        }
                    }
                    "restart" => {
                        show_main_window(app);
                        reset_to_splash(app, &tray_sup.state, "正在重启后台智能体引擎…");
                        let app_bg = app.clone();
                        let sup_bg = tray_sup.clone();
                        std::thread::spawn(move || {
                            spawn_engine(app_bg, sup_bg);
                        });
                    }
                    "quit" => {
                        stop_engine(&tray_sup.state);
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app);

            if let Ok(mut guard) = sup_for_setup.state.lock() {
                let initial = app
                    .get_webview_window("main")
                    .and_then(|win| win.url().ok())
                    .map(|u| u.to_string())
                    .filter(|u| is_valid_splash_url(u))
                    .unwrap_or_else(|| default_splash_url().to_string());
                guard.splash_url = Some(initial);
            }
            let sup_boot = sup_for_setup.clone();
            std::thread::spawn(move || {
                spawn_engine(handle, sup_boot);
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Superagent Studio desktop app");

    app.run(move |_app, event| {
        if let RunEvent::Exit = event {
            stop_engine(&sup_for_exit.state);
        }
    });
}
