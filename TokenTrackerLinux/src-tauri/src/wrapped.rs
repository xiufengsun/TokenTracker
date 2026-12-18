// Wrapped is the one local page that should open in the system browser.
// The host supplies the origin and path. The WebView supplies only these options.
fn valid_query(query: &str) -> bool {
    let mut keys = std::collections::HashSet::new();
    query.len() <= 128
        && query.split('&').all(|part| {
            let Some((key, value)) = part.split_once('=') else {
                return false;
            };
            keys.insert(key)
                && match key {
                    "from" => matches!(value, "dashboard" | "achievements"),
                    "scope" => matches!(value, "local" | "account"),
                    "lang" => matches!(value, "en" | "zh-CN" | "zh-TW" | "ja" | "ko" | "de" | "fr"),
                    "year" => value.len() == 4 && matches!(value.parse::<u16>(), Ok(2000..=2100)),
                    "scene" => value == "6",
                    _ => false,
                }
        })
        && keys.contains("scope")
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub fn open_wrapped(
    webview: tauri::Webview,
    state: tauri::State<'_, tokentracker_linux::oauth::DashboardBaseUrl>,
    query: String,
) -> Result<(), String> {
    let origin = webview
        .url()
        .map_err(|e| e.to_string())?
        .origin()
        .ascii_serialization();
    let managed = state.get().unwrap_or_default();
    if webview.window().label() != "main"
        || !tokentracker_linux::cloud_export::permits_source(
            webview.label(),
            &origin,
            &origin,
            &managed,
        )
        || !valid_query(&query)
    {
        return Err("Invalid Wrapped request".into());
    }
    std::process::Command::new("xdg-open")
        .arg(format!("{origin}/wrapped?{query}"))
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::valid_query;

    #[test]
    fn accepts_report_and_achievement_options() {
        for lang in ["en", "zh-CN", "zh-TW", "ja", "ko", "de", "fr"] {
            assert!(valid_query(&format!(
                "from=dashboard&lang={lang}&scope=local"
            )));
            assert!(valid_query(&format!(
                "year=2026&from=achievements&scene=6&lang={lang}&scope=account"
            )));
        }
    }

    #[test]
    fn only_known_options_for_one_scope_are_allowed() {
        for query in [
            "",
            "year=2026&lang=fr",
            "scope=local&scope=account",
            "scope=local#fragment",
            "scope=account&scene=99",
            "scope=account&year=1999",
            "scope=account&year=2026&year=2025",
            "scope=local&lang=fr%26source%3Dother",
            "scope=local&from=//example.com",
            "scope=local&user_id=123",
            "scope=account&token=x",
        ] {
            assert!(!valid_query(query));
        }
    }
}
