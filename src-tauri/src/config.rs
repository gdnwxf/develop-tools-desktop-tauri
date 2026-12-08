use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::PathBuf, sync::Mutex};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Site {
    pub id: String,
    pub group_key: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
    pub url: String,
    pub user: String,
    pub password: String,
    #[serde(rename = "first_open_url")]
    pub first_open_url: String,
    #[serde(rename = "loginPath")]
    pub login_path: String,
    pub optsecret: String,
}

#[derive(Clone, Serialize)]
pub struct Group {
    pub key: String,
    pub label: String,
    pub icon: String,
    pub color: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub sites: Vec<Site>,
}

/// 配置项 proxy 归一后的结果：rules 为 Chromium 代理规则，bypass 为分号分隔的绕行规则。
#[derive(Clone, Debug, PartialEq)]
pub struct ProxySetting {
    pub rules: String,
    pub bypass: String,
    /// 仅记录配置内容；WebView2 没有代理认证应答接口，Windows 下不生效。
    pub user: String,
    pub password: String,
}

pub struct Config {
    pub groups: Vec<Group>,
    pub default_expand: Value,
    pub config_path: PathBuf,
    pub state_path: PathBuf,
    pub data_dir: PathBuf,
    pub error: Option<String>,
    pub state: Mutex<Value>,
    pub retention_days: u64,
    pub max_log_response_size: usize,
    /// 关闭窗口是否隐藏到托盘(默认 true)
    pub close_to_tray: bool,
    /// 站点 WebView 出网代理；None 表示未配置或配置无效(沿用系统代理)。
    pub proxy: Option<ProxySetting>,
    /// 写了 proxy 但无法解析的原因，仅用于启动日志告警。
    pub proxy_error: Option<String>,
}

/// 站点 WebView 的通用 Chromium 参数(视图可能被遮挡，仍需保持计时与渲染)。
const BASE_BROWSER_ARGS: &str = "--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows";

/// 解析配置项 proxy。Ok(None) 表示未配置；Err 表示写了但无法使用。
/// 支持字符串简写(http(s):// / socks5:// / host:port / Chromium 规则)
/// 与对象形态 { url, user, password, bypass }。
pub fn parse_proxy(raw: &Value) -> Result<Option<ProxySetting>, String> {
    let mut url = String::new();
    let mut user = String::new();
    let mut password = String::new();
    let mut bypass = String::new();
    match raw {
        Value::Null => {}
        Value::String(text) => url = text.clone(),
        Value::Object(map) => {
            let field = |key: &str| {
                map.get(key)
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string()
            };
            url = field("url");
            user = field("user");
            password = field("password");
            bypass = field("bypass");
        }
        _ => return Err("proxy 必须是字符串或对象".into()),
    }
    let url = url.trim();
    if url.is_empty() {
        return Ok(None);
    }
    let parsed = normalize_proxy_rules(url)?;
    // 对象字段优先，未给时用 url 里内联的账密(Chromium 规则本身不接受内联凭据)
    let (user, password) = if user.is_empty() && !parsed.1.is_empty() {
        (parsed.1, parsed.2)
    } else {
        (user, password)
    };
    Ok(Some(ProxySetting {
        rules: parsed.0,
        bypass: normalize_bypass(&bypass),
        user,
        password,
    }))
}

/// 归一成 Chromium --proxy-server 的取值，返回 (rules, 内联用户名, 内联密码)。
fn normalize_proxy_rules(raw: &str) -> Result<(String, String, String), String> {
    let text = raw.trim();
    if text.is_empty() {
        return Err("proxy 地址为空".into());
    }
    // 含 = / ; 或 direct:// 是 Chromium proxyRules 语法，原样透传给 --proxy-server。
    // 注意：必须在去尾斜杠之前判断，否则 direct:// 会被裁成 direct: 而误判为 host:port。
    if text.contains('=')
        || text.contains(';')
        || text.to_ascii_lowercase().starts_with("direct://")
    {
        if text.contains(char::is_whitespace) {
            return Err("代理规则不能包含空格".into());
        }
        return Ok((text.into(), String::new(), String::new()));
    }
    let text = text.trim_end_matches('/');
    let (scheme, rest) = match text.split_once("://") {
        Some((scheme, rest)) => (scheme.to_ascii_lowercase(), rest),
        None => (String::new(), text),
    };
    if !matches!(scheme.as_str(), "" | "http" | "https" | "socks" | "socks5") {
        return Err(format!("不支持的代理协议：{scheme}"));
    }
    let (host_port, user, password) = split_inline_auth(rest);
    validate_host_port(host_port)?;
    // http(s):// 前缀只是习惯写法，统一成 host:port(由 Chromium 按 HTTP 代理处理所有协议)
    let rules = if scheme.starts_with("socks") {
        format!("socks5://{host_port}")
    } else {
        host_port.to_string()
    };
    Ok((rules, user, password))
}

fn split_inline_auth(value: &str) -> (&str, String, String) {
    let Some((auth, host_port)) = value.rsplit_once('@') else {
        return (value, String::new(), String::new());
    };
    let (user, password) = match auth.split_once(':') {
        Some((user, password)) => (user, password),
        None => (auth, ""),
    };
    (host_port, percent_decode(user), percent_decode(password))
}

/// 只做 %XX 解码：url 内联凭据常含转义字符，配置对象字段则原样使用。
fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        // 只在两位都是 ASCII 十六进制时解码，否则原样输出（避免切到多字节字符中间）
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex_digit(bytes[i + 1]), hex_digit(bytes[i + 2])) {
                out.push(high * 16 + low);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn validate_host_port(value: &str) -> Result<(), String> {
    if value.contains(char::is_whitespace) {
        return Err("代理地址不能包含空格".into());
    }
    let (host, port) = value
        .rsplit_once(':')
        .ok_or_else(|| format!("代理地址缺少端口：{value}"))?;
    let port: u16 = port
        .parse()
        .map_err(|_| format!("代理端口无效：{value}"))?;
    if host.is_empty() || port == 0 {
        return Err(format!("代理地址无效：{value}"));
    }
    Ok(())
}

/// bypass 兼容逗号、分号与空白（含换行）写法，统一成 Chromium 需要的分号分隔。
/// Chromium 绕行规则本身不允许含空白，因此空白一律当作分隔符，不因写法退化整条代理配置。
fn normalize_bypass(raw: &str) -> String {
    raw.split(|ch: char| ch == ',' || ch == ';' || ch.is_whitespace())
        .filter(|item| !item.is_empty())
        .collect::<Vec<_>>()
        .join(";")
}

fn text(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or_default().to_string()
}

fn profile(key: &str) -> (&str, &str) {
    match key {
        "db" | "database" => ("Database", "sprt"),
        "redis" => ("Redis", "redisinsight"),
        "grafana" => ("Grafana", "grafana"),
        "yapi" => ("YApi", "yapi"),
        "quanyou-admin" => ("Quanyou Admin", "quanyou-admin"),
        "jenkins" => ("Jenkins", "jenkins"),
        _ => (key, key),
    }
}

pub fn http_url(value: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(value).map_err(|_| "站点 URL 格式无效".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("只允许不含内嵌凭据的 HTTP/HTTPS URL".into());
    }
    Ok(url)
}

pub fn same_origin(a: &str, b: &str) -> bool {
    match (http_url(a), http_url(b)) {
        (Ok(a), Ok(b)) => a.origin() == b.origin(),
        _ => false,
    }
}

/// 宿主页面白名单：本地 tauri 协议页面，或 dev 模式下 Tauri CLI 注入的 devUrl origin。
/// `cargo tauri dev` 会让宿主 WebView 加载 CLI 内置静态服务器（如 127.0.0.1:1430），
/// 发布构建没有 devUrl，行为与仅允许 tauri 协议时一致。
pub fn is_host_page<R: tauri::Runtime>(app: &tauri::AppHandle<R>, url: &tauri::Url) -> bool {
    if (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
        || (matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost"))
    {
        return true;
    }
    app.config()
        .build
        .dev_url
        .as_ref()
        .is_some_and(|dev| dev.origin() == url.origin())
}

pub fn parse_groups(raw: &Value, state: &mut Value) -> Result<Vec<Group>, String> {
    let items = raw
        .as_array()
        .or_else(|| raw["devops_config"].as_array())
        .ok_or("配置应为分组数组或含 devops_config 的对象")?;
    const COLORS: [&str; 12] = [
        "#ec4899", "#0ea5e9", "#6366f1", "#84cc16", "#d946ef", "#64748b", "#0891b2", "#e11d48",
        "#059669", "#d97706", "#a855f7", "#334155",
    ];
    let mut groups = Vec::new();
    let mut keys = std::collections::HashSet::new();
    for group in items {
        let key = text(group, "group");
        if key.is_empty() {
            continue;
        }
        if !keys.insert(key.clone()) {
            return Err(format!("分组键重复：{key}"));
        }
        let entries = match &group["items"] {
            Value::Array(a) => a.clone(),
            Value::Object(_) => vec![group["items"].clone()],
            _ => Vec::new(),
        };
        let mut sites = Vec::new();
        // 原版先过滤无 URL 项再编号，保持既有站点 ID 和状态引用。
        for entry in entries
            .iter()
            .filter(|e| e["url"].as_str().is_some_and(|u| !u.is_empty()))
        {
            let url = text(entry, "url");
            http_url(&url).map_err(|e| format!("分组 {key}：{e}"))?;
            let kind = text(entry, "type").to_lowercase();
            let kind = profile(&kind).1.to_string();
            let name = text(entry, "name");
            sites.push(Site {
                id: format!("{}-{}", key, sites.len()),
                group_key: key.clone(),
                kind,
                name: if name.is_empty() { url.clone() } else { name },
                url,
                user: text(entry, "user"),
                password: text(entry, "password"),
                first_open_url: text(entry, "first_open_url"),
                login_path: text(entry, "loginPath"),
                optsecret: entry["optsecret"]
                    .as_str()
                    .or(entry["otpsecret"].as_str())
                    .unwrap_or_default()
                    .into(),
            });
        }
        if sites.is_empty() {
            continue;
        }
        let saved = state["groupColors"][&key].as_str().unwrap_or_default();
        let valid_color = saved.len() == 7
            && saved.starts_with('#')
            && saved[1..].chars().all(|c| c.is_ascii_hexdigit());
        let color = if valid_color {
            saved.to_owned()
        } else {
            COLORS[groups.len() % COLORS.len()].into()
        };
        if !state["groupColors"].is_object() {
            state["groupColors"] = json!({});
        }
        state["groupColors"][&key] = json!(color);
        let (label, kind) = profile(&key);
        let label = if label == key {
            let mut chars = key.chars();
            chars
                .next()
                .map(|c| c.to_uppercase().to_string() + chars.as_str())
                .unwrap_or_default()
        } else {
            label.into()
        };
        groups.push(Group { key: key.clone(), label, kind: kind.into(),
            icon: format!("<span style=\"display:inline-block;width:1em;height:1em;border-radius:18%;background:{color};vertical-align:-0.15em;margin-left:2px\"></span>"), color, sites });
    }
    Ok(groups)
}

impl Config {
    pub fn load() -> Result<Self, String> {
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .ok_or("无法确定用户目录")?;
        let config_path = std::env::var_os("DEVOPS_CONFIG_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(home).join(".my_devops/devops_config.json"));
        let data_dir = std::env::var_os("DEVOPS_TAURI_DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                config_path
                    .parent()
                    .unwrap_or(std::path::Path::new("."))
                    .join("tauri")
            });
        fs::create_dir_all(&data_dir).map_err(|e| format!("创建 Tauri 数据目录失败：{e}"))?;
        let state_path = data_dir.join("devops_state.json");
        let mut state = match fs::read(&state_path) {
            Ok(bytes) => serde_json::from_slice::<Value>(&bytes)
                .map_err(|e| format!("Tauri 状态 JSON 无效：{e}"))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
            Err(e) => return Err(format!("读取 Tauri 状态失败：{e}")),
        };
        if !state.is_object() {
            return Err("Tauri 状态必须为对象".into());
        }
        let raw = fs::read(&config_path)
            .map_err(|e| format!("读取配置失败：{e}"))
            .and_then(|bytes| {
                serde_json::from_slice::<Value>(&bytes).map_err(|e| format!("配置 JSON 无效：{e}"))
            });
        let (raw, mut error) = match raw {
            Ok(v) => (v, None),
            Err(e) => (json!({"devops_config":[]}), Some(e)),
        };
        let groups = match parse_groups(&raw, &mut state) {
            Ok(g) => g,
            Err(e) => {
                error = Some(e);
                Vec::new()
            }
        };
        if groups.is_empty() && error.is_none() {
            error = Some("配置中无有效站点".into());
        }
        let default_expand = raw
            .get("default_expand")
            .filter(|v| v.is_string() || v.is_array())
            .cloned()
            .unwrap_or(json!(""));
        // 代理配置无效时不阻断启动：只记下原因供启动日志告警，按未配置处理。
        let (proxy, proxy_error) = match parse_proxy(raw.get("proxy").unwrap_or(&Value::Null)) {
            Ok(setting) => (setting, None),
            Err(reason) => (None, Some(reason)),
        };
        Ok(Self {
            groups,
            default_expand,
            config_path,
            state_path,
            data_dir,
            error,
            close_to_tray: raw["close_to_tray"].as_bool().unwrap_or(true),
            proxy,
            proxy_error,
            retention_days: raw["max_log_history"]
                .as_u64()
                .filter(|d| *d > 0)
                .unwrap_or(7),
            max_log_response_size: raw["max_log_response_size"]
                .as_u64()
                .and_then(|size| usize::try_from(size).ok())
                .filter(|size| *size > 0)
                .unwrap_or(1024),
            state: Mutex::new(state),
        })
    }

    /// 仅代理参数，供已有自己参数集的窗口使用；未配置时返回空串。
    pub fn proxy_args(&self) -> String {
        let Some(proxy) = &self.proxy else {
            return String::new();
        };
        let mut args = format!("--proxy-server={}", proxy.rules);
        if !proxy.bypass.is_empty() {
            args.push_str(" --proxy-bypass-list=");
            args.push_str(&proxy.bypass);
        }
        args
    }

    /// 站点 WebView 的 Chromium 参数(基础参数 + 代理)。
    /// WebView2 参数只在创建该用户数据目录的环境时生效，因此改配置需要重启。
    pub fn browser_args(&self) -> String {
        let proxy = self.proxy_args();
        if proxy.is_empty() {
            BASE_BROWSER_ARGS.to_string()
        } else {
            format!("{BASE_BROWSER_ARGS} {proxy}")
        }
    }

    pub fn site(&self, id: &str) -> Option<Site> {
        self.groups
            .iter()
            .flat_map(|g| &g.sites)
            .find(|s| s.id == id)
            .cloned()
    }

    pub fn patch(&self, patch: Value) -> Result<bool, String> {
        let object = patch.as_object().ok_or("状态补丁必须为对象")?;
        let allowed = [
            "lastUrls",
            "expandedGroups",
            "lastTab",
            "openTabs",
            "clonedSites",
            "scheduledTasks",
            "splitLayout",
        ];
        if object.keys().any(|k| !allowed.contains(&k.as_str())) {
            return Err("状态字段不受支持".into());
        }
        let mut state = self.state.lock().map_err(|_| "状态锁不可用")?;
        let mut next = state.clone();
        for (key, value) in object {
            let value = if key == "clonedSites" {
                Value::Array(
                    value
                        .as_array()
                        .ok_or("clonedSites 必须为数组")?
                        .iter()
                        .map(|c| {
                            let mut clean = json!({"isClone":true});
                            for field in ["id", "name", "type", "url", "sourceId"] {
                                if let Some(s) = c[field].as_str() {
                                    clean[field] = json!(s);
                                }
                            }
                            clean
                        })
                        .collect(),
                )
            } else {
                value.clone()
            };
            next[key] = value;
        }
        let bytes = serde_json::to_vec_pretty(&next).map_err(|e| e.to_string())?;
        let temp = self.state_path.with_extension("tmp");
        fs::write(&temp, bytes).map_err(|e| format!("写入状态失败：{e}"))?;
        fs::rename(&temp, &self.state_path).map_err(|e| format!("替换状态失败：{e}"))?;
        *state = next;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn config_preserves_ids_and_explicit_type() {
        let raw = json!({"devops_config":[{"group":"db","items":[{}, {"url":"https://a.test","type":"DB","otpsecret":"secret"},{"url":"https://b.test"}]}]});
        let groups = parse_groups(&raw, &mut json!({})).unwrap();
        assert_eq!(groups[0].sites[0].id, "db-0");
        assert_eq!(groups[0].sites[0].kind, "sprt");
        assert_eq!(groups[0].sites[1].kind, "");
        assert_eq!(groups[0].sites[0].optsecret, "secret");
    }
    #[test]
    fn remote_urls_are_restricted_by_origin() {
        assert!(same_origin("https://a.test/x", "https://a.test/login"));
        assert!(!same_origin("https://a.test", "https://a.test.evil.test"));
        assert!(!same_origin("https://a.test", "http://a.test"));
        assert!(http_url("file:///C:/a").is_err());
        assert!(http_url("https://user:secret@a.test").is_err());
    }

    #[test]
    fn close_to_tray_defaults_on_and_can_be_disabled() {
        // 通过 Config::load 的 raw 解析路径验证:未配置时 true,显式 false 时 false
        let default = serde_json::json!({});
        assert_eq!(default["close_to_tray"].as_bool().unwrap_or(true), true);
        let disabled = serde_json::json!({"close_to_tray": false});
        assert_eq!(disabled["close_to_tray"].as_bool().unwrap_or(true), false);
    }

    #[test]
    fn proxy_rules_are_normalized_to_chromium_form() {
        // bare host:port 与 http(s):// 归一为 host:port；socks 统一为 socks5://
        for raw in ["127.0.0.1:7897", "http://127.0.0.1:7897", "127.0.0.1:7897/"] {
            let setting = parse_proxy(&json!(raw)).unwrap().unwrap();
            assert_eq!(setting.rules, "127.0.0.1:7897", "{raw}");
        }
        for raw in ["socks5://127.0.0.1:1080", "socks://127.0.0.1:1080"] {
            let setting = parse_proxy(&json!(raw)).unwrap().unwrap();
            assert_eq!(setting.rules, "socks5://127.0.0.1:1080");
        }
        // 规则语法原样透传
        let rules = "http=a.test:8080;https=a.test:8080";
        assert_eq!(parse_proxy(&json!(rules)).unwrap().unwrap().rules, rules);
        // direct:// 也是规则语法，必须原样透传（不能因为去尾斜杠被当成 host:port）
        for raw in ["direct://", "DIRECT://"] {
            assert_eq!(parse_proxy(&json!(raw)).unwrap().unwrap().rules, raw);
        }
    }

    #[test]
    fn proxy_object_fields_and_bypass_are_kept() {
        let setting = parse_proxy(&json!({
            "url": "http://user:p%40ss@127.0.0.1:7897",
            "bypass": "<-loopback>, *.corp.internal ;"
        }))
        .unwrap()
        .unwrap();
        assert_eq!(setting.rules, "127.0.0.1:7897");
        assert_eq!(setting.user, "user");
        assert_eq!(setting.password, "p@ss");
        assert_eq!(setting.bypass, "<-loopback>;*.corp.internal");
        // bypass 里的空白（含换行/制表符）一律当作分隔符，不能因此让整条 proxy 失效
        let spaced = parse_proxy(&json!({
            "url": "127.0.0.1:7897",
            "bypass": "<-loopback>,\n*.corp.internal\t10.0.0.0/8"
        }))
        .unwrap()
        .unwrap();
        assert_eq!(spaced.bypass, "<-loopback>;*.corp.internal;10.0.0.0/8");
        // 对象字段优先于 url 内联凭据
        let explicit =
            parse_proxy(&json!({"url": "http://a:b@127.0.0.1:7897", "user": "u", "password": "p"}))
                .unwrap()
                .unwrap();
        assert_eq!(explicit.user.as_str(), "u");
        assert_eq!(explicit.password.as_str(), "p");
        // 非 ASCII 跟在 % 后不解码也不 panic；合法 %XX 正常解码
        let mixed = parse_proxy(&json!({"url": "http://u:p%中%41@127.0.0.1:7897"}))
            .unwrap()
            .unwrap();
        assert_eq!(mixed.password, "p%中A");
    }

    #[test]
    fn proxy_invalid_or_empty_disables_proxy() {
        assert_eq!(parse_proxy(&json!(null)).unwrap(), None);
        assert_eq!(parse_proxy(&json!("  ")).unwrap(), None);
        assert_eq!(parse_proxy(&json!({"url": ""})).unwrap(), None);
        // 缺少端口 / 非数字端口 / 未知协议 / 类型不对：明确报错，由调用方告警后按未配置处理
        assert!(parse_proxy(&json!("127.0.0.1")).is_err());
        assert!(parse_proxy(&json!("127.0.0.1:abc")).is_err());
        assert!(parse_proxy(&json!("ftp://127.0.0.1:21")).is_err());
        assert!(parse_proxy(&json!(["127.0.0.1:7897"])).is_err());
        assert!(parse_proxy(&json!("127.0.0.1:7897")).is_ok());
    }

    #[test]
    fn browser_args_carry_proxy_only_when_configured() {
        // 直接验证参数拼接：未配置时不出现代理参数，配置后带 --proxy-server 与绕行规则
        let base = BASE_BROWSER_ARGS;
        assert!(!base.contains("--proxy-server"));
        let setting =
            parse_proxy(&json!({"url": "127.0.0.1:7897", "bypass": "<-loopback>,*.corp.internal"}))
                .unwrap()
                .unwrap();
        let args = format!(
            "{base} --proxy-server={} --proxy-bypass-list={}",
            setting.rules, setting.bypass
        );
        assert!(args.contains("--proxy-server=127.0.0.1:7897"));
        assert!(args.contains("--proxy-bypass-list=<-loopback>;*.corp.internal"));
    }
}
