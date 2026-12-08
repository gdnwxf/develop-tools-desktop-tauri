use crate::{
    config::{http_url, Config},
    request_log, totp, views,
};
use serde_json::{json, Value};
use tauri::Manager;

// 命令参数永不作为日志载荷；远程站点不能借宿主能力读取配置或执行本机操作。
fn authorize(caller: &tauri::Webview) -> Result<(), String> {
    let url = caller.url().map_err(|e| e.to_string())?;
    if caller.label() != "shell" || !crate::config::is_host_page(caller.app_handle(), &url) {
        return Err("该命令只允许本地宿主页面调用".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn desktop(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    op: String,
    args: Value,
) -> Result<Value, String> {
    authorize(&webview)?;
    let result = dispatch(&app, &op, args).await;
    if let Err(e) = &result {
        eprintln!("[desktop] op={op} failed={e}");
    }
    result
}

async fn dispatch(app: &tauri::AppHandle, op: &str, args: Value) -> Result<Value, String> {
    match op {
        "bootstrap" => {
            let cfg = app.state::<Config>();
            Ok(
                json!({"groups":cfg.groups,"defaultExpand":cfg.default_expand,"state":*cfg.state.lock().map_err(|_|"状态锁不可用")?,"configPath":cfg.config_path.to_string_lossy(),"configError":cfg.error}),
            )
        }
        "state_patch" => Ok(json!(app.state::<Config>().patch(args["patch"].clone())?)),
        "create_view" => views::create(app.clone(), args).await,
        "eval_view" => {
            views::evaluate(
                app,
                args["label"].as_str().ok_or("缺少标签")?,
                args["script"].as_str().ok_or("缺少脚本")?,
            )
            .await
        }
        "inspect_view" => views::inspect(app, args["label"].as_str().ok_or("缺少标签")?).await,
        "context_menu" => crate::context_menu::show(app, &args),
        "view_action" => views::action(app, &args),
        "layout_views" => views::layout(app, args),
        "restart" => {
            app.restart();
        }
        "is_dev" => Ok(json!(cfg!(debug_assertions))),
        "otp" => {
            let time = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| e.to_string())?
                .as_secs();
            match totp::generate(args["secret"].as_str().ok_or("缺少 TOTP 密钥")?, time) {
                Ok(code) => Ok(json!({"ok":true,"code":code})),
                Err(e) => Ok(json!({"ok":false,"error":e})),
            }
        }
        "open_link" => {
            let url = args["url"].as_str().ok_or("缺少链接")?;
            let cfg = app.state::<Config>();
            if url == cfg.config_path.to_string_lossy() {
                open::that(&cfg.config_path).map_err(|e| e.to_string())?;
            } else {
                http_url(url)?;
                open::that(url).map_err(|e| e.to_string())?;
            }
            Ok(json!(true))
        }
        "api_tool_list" => {
            let label = args["label"].as_str().ok_or("缺少标签")?;
            let info = views::info(app, label)?;
            let dir = info.log_path.parent().ok_or("日志目录缺失")?;
            let list = request_log::list_requests(dir, args["keyword"].as_str().unwrap_or_default(), 300);
            Ok(json!({"ok": true, "items": list["items"], "total": list["total"], "dir": dir.to_string_lossy()}))
        }
        "api_tool_send" => {
            let label = args["label"].as_str().ok_or("缺少标签")?;
            let url = args["url"].as_str().ok_or("缺少请求地址")?;
            http_url(url)?;
            let info = views::info(app, label)?;
            if !crate::config::same_origin(&info.site.url, url) {
                return Ok(json!({"ok": false, "error": "跨源请求暂不支持：请在页面内发起同源请求"}));
            }
            let method = args["method"].as_str().unwrap_or("GET").to_ascii_uppercase();
            if !["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].contains(&method.as_str()) {
                return Ok(json!({"ok": false, "error": "不支持的请求方法"}));
            }
            let headers = args["headers"].clone();
            let body = args["body"].as_str().unwrap_or_default();
            let cfg = json!({"url": url, "method": method, "headers": headers, "body": body, "limit": 262144});
            let start = format!(
                "(() => {{ window.__devopsApiToolResult = null; const cfg = {cfg}; \
                 const init = {{ method: cfg.method, headers: cfg.headers }}; \
                 if (cfg.body && cfg.method !== 'GET' && cfg.method !== 'HEAD') init.body = cfg.body; \
                 fetch(cfg.url, init).then(async (res) => {{ \
                   const text = await res.text(); const out = {{}}; \
                   res.headers.forEach((value, key) => {{ out[key] = value; }}); \
                   window.__devopsApiToolResult = {{ status: res.status, statusText: res.statusText, headers: out, \
                     body: text.slice(0, cfg.limit), truncated: text.length > cfg.limit, via: 'page' }}; \
                 }}).catch((error) => {{ window.__devopsApiToolResult = {{ error: String(error) }}; }}); return true; }})()"
            );
            let started = std::time::Instant::now();
            let result = views::evaluate_async(app, label, &start, 15000).await;
            let duration = started.elapsed().as_millis() as u64;
            let cfg_app = app.state::<Config>();
            let log_path = request_log::tool_session_path(&cfg_app.data_dir, &info.site.group_key, &info.site.name);
            if let Ok(path) = &log_path {
                let record = match &result {
                    Ok(value) => json!({"event": "api-tool", "method": method, "url": url,
                        "statusCode": value["status"], "responseBody": value["body"], "durationMs": duration,
                        "error": value["error"]}),
                    Err(error) => json!({"event": "api-tool", "method": method, "url": url,
                        "error": error, "durationMs": duration}),
                };
                let _ = request_log::append(path, record);
            }
            match result {
                Ok(value) => {
                    let mut payload = value;
                    payload["ok"] = json!(payload.get("error").is_none());
                    payload["durationMs"] = json!(duration);
                    payload["logPath"] = json!(log_path.map(|p| p.to_string_lossy().to_string()).unwrap_or_default());
                    Ok(payload)
                }
                Err(error) => Ok(json!({"ok": false, "error": error, "durationMs": duration})),
            }
        }
        "recent_list" => Ok(json!({
            "ok": true,
            "items": crate::recent_store::read(&app.state::<Config>().data_dir),
        })),
        "recent_touch" => Ok(json!({
            "ok": true,
            "items": crate::recent_store::touch(
                &app.state::<Config>().data_dir,
                args["siteId"].as_str().unwrap_or_default(),
                args["name"].as_str().unwrap_or_default(),
                args["url"].as_str().unwrap_or_default(),
                args["groupKey"].as_str().unwrap_or_default(),
            ),
        })),
        "scheduler_list" => Ok(crate::scheduler::list(app)),
        "scheduler_save" => crate::scheduler::save(app, &args["task"]),
        "scheduler_remove" => crate::scheduler::remove(app, args["id"].as_str().ok_or("缺少任务 ID")?),
        "scheduler_toggle" => crate::scheduler::toggle(
            app,
            args["id"].as_str().ok_or("缺少任务 ID")?,
            args["enabled"].as_bool().unwrap_or(false),
        ),
        "scheduler_runs" => Ok(crate::scheduler::list_runs(app, args["keyword"].as_str().unwrap_or_default())),
        "scheduler_run" => {
            crate::scheduler::run(app.clone(), args["id"].as_str().ok_or("缺少任务 ID")?, true).await
        }
        "log_action" => log_action(app, &args),
        "renderer_log" => {
            // 原界面日志可能带完整 URL；这里只保留不含参数/凭据的诊断条目。
            if let Some(items) = args["args"].as_array() {
                let safe: Vec<String> = items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|s| {
                        if s.contains("http://") || s.contains("https://") {
                            "[url omitted]".into()
                        } else {
                            s.chars().take(240).collect()
                        }
                    })
                    .collect();
                eprintln!("[renderer] {}", safe.join(" "));
            }
            Ok(json!(true))
        }
        "perf_log" => {
            // 导航耗时落 app.log：渲染进程日志只到 stderr，发布版看不到；入口 URL 按请求日志同口径脱敏
            let site = args["site"].as_str().unwrap_or_default();
            let reason = args["reason"].as_str().unwrap_or_default();
            let ms = args["ms"].as_u64().unwrap_or_default();
            let url = args["url"].as_str().unwrap_or_default();
            crate::app_log!("info", "{}", perf_line(site, reason, ms, url));
            Ok(json!(true))
        }
        _ => Err(format!("不支持的宿主操作：{op}")),
    }
}

/// 用系统 PowerShell 的 Set-Clipboard -Path 把文件放进剪贴板(粘贴得到文件本体)。
/// 路径通过环境变量传递,避免拼进命令字符串带来转义/注入问题。
fn copy_file_to_clipboard(path: &std::path::Path) -> Result<(), String> {
    let mut command = std::process::Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-NonInteractive", "-Command",
               "Set-Clipboard -LiteralPath $env:DEVOPS_CLIP_FILE"])
        .env("DEVOPS_CLIP_FILE", path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let output = command.output().map_err(|e| format!("调用系统剪贴板失败: {e}"))?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        let first = detail.lines().next().unwrap_or("").trim();
        return Err(if first.is_empty() { "复制到系统剪贴板失败".to_string() } else { first.to_string() });
    }
    Ok(())
}

fn log_action(app: &tauri::AppHandle, args: &Value) -> Result<Value, String> {
    let action = args["action"].as_str().ok_or("缺少日志动作")?;
    let cfg = app.state::<Config>();
    if action == "clear_all" {
        let removed = request_log::clear_all(&cfg.data_dir)?;
        eprintln!("[request-log] clear_all files={removed} ok");
        return Ok(json!({"ok":true,"removed":removed}));
    }
    let label = args["label"].as_str().ok_or("缺少标签")?;
    let info = views::info(app, label)?;
    match action {
        "register" => {
            // 文件由写入线程异步创建，不能再用 exists() 判断首次注册；渲染层已保证每视图只注册一次。
            request_log::append(&info.log_path, json!({"kind":"session","label":label}))?;
        }
        "open" => {
            open::that(&info.log_path).map_err(|e| e.to_string())?;
        }
        "folder" => {
            open::that(info.log_path.parent().ok_or("日志目录不存在")?)
                .map_err(|e| e.to_string())?;
        }
        "clear" => {
            request_log::clear_path(&info.log_path)?;
        }
        // 复制日志文件:交给系统剪贴板(等价资源管理器 Ctrl+C 复制文件),不读取内容
        "copy" => {
            let meta = match std::fs::metadata(&info.log_path) {
                Ok(meta) => meta,
                Err(_) => return Ok(json!({"ok":false,"error":"当前页面还没有日志文件"})),
            };
            if meta.len() == 0 {
                return Ok(json!({"ok":false,"error":"日志文件还是空的"}));
            }
            copy_file_to_clipboard(&info.log_path)?;
            return Ok(json!({"ok":true,"path":info.log_path.to_string_lossy()}));
        }
        _ => return Err("不支持的日志动作".into()),
    }
    Ok(json!({"ok":true,"path":info.log_path.to_string_lossy()}))
}

/// 导航耗时日志行：空入口地址不输出“入口”段，非空时按请求日志同口径脱敏(去凭据/查询/fragment)。
/// 站点名来自配置文件、原因来自渲染层，统一去掉控制字符并限长，避免一条日志被拆成多行。
fn perf_line(site: &str, reason: &str, ms: u64, url: &str) -> String {
    let site = log_text(site, 80);
    let reason = log_text(reason, 40);
    if url.is_empty() {
        format!("[perf] {site} {reason} {ms}ms")
    } else {
        format!(
            "[perf] {site} {reason} {ms}ms (入口 {})",
            log_text(&request_log::sanitized_url(url), 240)
        )
    }
}

/// 日志单值安全化：控制字符转空格，超长截断（与 renderer_log 的 240 字符同口径）。
fn log_text(value: &str, limit: usize) -> String {
    value
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .take(limit)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn perf_line_redacts_entry_url_and_skips_empty_entry() {
        assert_eq!(
            perf_line("站点", "首屏加载完成", 123, ""),
            "[perf] 站点 首屏加载完成 123ms"
        );
        assert_eq!(
            perf_line(
                "站点",
                "登录态确认",
                5,
                "https://user:pass@a.test/login?token=x#f"
            ),
            "[perf] 站点 登录态确认 5ms (入口 https://a.test/login)"
        );
    }

    #[test]
    fn perf_line_flattens_control_chars_and_truncates() {
        // 站点名/原因含换行或制表符时不能把一行日志拆成多行
        let line = perf_line("换行\n站点", "首屏\t加载", 7, "");
        assert_eq!(line, "[perf] 换行 站点 首屏 加载 7ms");
        assert!(!line.contains('\n') && !line.contains('\t'));
        // 超长站点名按 80 字符截断，整体仍是一行
        let long = "站点".repeat(200);
        let line = perf_line(&long, "就绪", 1, &format!("https://a.test/{}", "p".repeat(400)));
        assert_eq!(line.lines().count(), 1);
        assert!(line.len() < 80 * 4 + 240 + 40);
    }
}
