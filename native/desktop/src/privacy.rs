use crate::library::Library;
pub fn rows(lib: &Library) -> Vec<(&'static str, String, &'static str)> {
    let prefs = &lib.settings.prefs;
    let state = |enabled| if enabled { "On".into() } else { "Off".into() };
    vec![
        (
            "Public online presence",
            state(prefs.show_presence),
            "presence",
        ),
        (
            "Message requests",
            prefs.requests.label().into(),
            "requests",
        ),
        (
            "Direct message alerts",
            state(!prefs.disable_message_notices),
            "messages",
        ),
        (
            "Player join alerts",
            state(!prefs.disable_join_notices),
            "joins",
        ),
    ]
}
