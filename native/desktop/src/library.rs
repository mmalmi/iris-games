use anyhow::{Context, Result, bail, ensure};
use iris_games::{address::Address, app, covers, package::Package};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        Arc,
        mpsc::{self, Receiver, TryRecvError},
    },
    time::Instant,
};

#[derive(Clone)]
pub struct CoverImage {
    pub key: String,
    pub width: u32,
    pub height: u32,
    pub rgba: Arc<Vec<u8>>,
}

#[derive(Clone)]
pub struct Item {
    pub title: String,
    pub objective: String,
    pub detail: String,
    pub publisher: String,
    pub version: String,
    pub updated_at: u64,
    pub updated_label: Option<String>,
    pub path: String,
    pub web_link: Option<String>,
    pub builtin: bool,
    pub can_host: bool,
    pub remote: bool,
    pub cover: Option<CoverImage>,
    pub images: Vec<String>,
}

#[derive(Clone)]
pub struct ActivityItem {
    pub kind: String,
    pub title: String,
    pub detail: String,
    pub url: Option<String>,
    pub expires: u64,
    pub host: Option<String>,
    pub host_pubkey: Option<String>,
    pub host_avatar: Option<Arc<iris_games::net::roster::Avatar>>,
    pub host_badge: Option<String>,
    pub access: Option<String>,
    pub players: Option<u64>,
    pub max_players: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ViewKind {
    Library,
    Store,
    Listing(String),
    Publisher(String),
    Activity(String),
}

#[derive(Clone, Debug)]
pub struct LoadingView {
    pub title: String,
    pub stage: String,
    pub detail: String,
    pub fraction: Option<f32>,
    pub elapsed_secs: f32,
}

#[derive(Clone, Debug)]
pub struct LocalInvitePrompt {
    pub game_index: usize,
    pub game_path: String,
    pub title: String,
    pub web_link: Option<String>,
    pub draft: String,
    pub error: Option<String>,
}

#[derive(Clone)]
struct NavEntry {
    view: ViewKind,
    title: String,
    games: Vec<Item>,
    activity: Vec<ActivityItem>,
    featured: Vec<usize>,
    featured_index: usize,
    query: String,
    selected: usize,
    scroll_y: f32,
}

pub struct Launch {
    pub package: Package,
    pub mode: String,
    pub link: String,
}

pub struct OpenSession {
    pub host: String,
    pub host_pubkey: Option<String>,
    pub host_badge: Option<String>,
    pub host_avatar: Option<Arc<iris_games::net::roster::Avatar>>,
    pub detail: String,
    pub token: String,
}

pub struct SessionIssue {
    pub id: String,
    pub title: String,
    pub link: String,
    pub mode: String,
    pub error: String,
    pub sessions: Vec<OpenSession>,
    pub loading: bool,
    fetch: Option<Receiver<Result<Value>>>,
}

struct ResolveReply {
    data: Value,
    covers: Vec<Option<CoverImage>>,
}

enum FileSource {
    Import(PathBuf),
    Installed(String),
    LibraryGame { id: String, link: String },
}

struct PendingFiles {
    request: Receiver<Result<Package>>,
    control: app::LoadControl,
    started: Instant,
    mode: String,
    resolved_link: Option<String>,
    importing: bool,
}

struct Pending {
    request: Receiver<Result<ResolveReply>>,
    control: app::LoadControl,
    label: String,
    started: Instant,
    address: String,
    search: String,
    host: bool,
    activity_section: Option<String>,
    target_view: Option<ViewKind>,
    replace_current: bool,
}

pub struct Library {
    pub settings: iris_games::settings::Settings,
    pub updater: iris_games::updater::AppUpdater,
    pub update_view: iris_games::updater::UpdateView,
    pub options: bool,
    pub settings_tab: crate::menu::SettingsTab,
    pub profile_page: usize,
    pub lobby: Option<iris_games::lobby::Lobby>,
    pub draft: String,
    root: PathBuf,
    isolated: bool,
    listing_watch: Option<iris_games::game_watch::ListingWatcher>,
    pub view: ViewKind,
    pub title: String,
    pub query: String,
    pub notice: String,
    pub games: Vec<Item>,
    pub activity: Vec<ActivityItem>,
    pub featured: Vec<usize>,
    pub featured_index: usize,
    pub selected: usize,
    pub scroll_y: f32,
    pub listing_sessions: Vec<ActivityItem>,
    pub listing_sessions_loading: bool,
    listing_sessions_path: Option<String>,
    listing_sessions_rx: Option<Receiver<(String, Vec<ActivityItem>)>>,
    pub invite_prompt: Option<LocalInvitePrompt>,
    pending: Option<Pending>,
    files: Option<PendingFiles>,
    invitation: Option<Launch>,
    pub issue: Option<SessionIssue>,
    history: Vec<NavEntry>,
    history_index: usize,
    cached_explore: Option<(String, Vec<Item>, Vec<usize>)>,
    cached_pages: HashMap<String, (ViewKind, String, Vec<Item>)>,
    cached_activity: Option<Vec<ActivityItem>>,
    cached_listing_sessions: HashMap<String, Vec<ActivityItem>>,
    store_refresh_rx: Option<Receiver<Result<ResolveReply>>>,
    page_refresh_rx: Option<(String, Receiver<Result<ResolveReply>>)>,
    cover_gen: u64,
    pub screenshots: Vec<CoverImage>,
    pub preview: Option<usize>,
    gallery_rx: Option<Receiver<Vec<CoverImage>>>,
}

fn builtin() -> Result<Package> {
    Package::from_files(
        [
            (
                "game.json".into(),
                include_bytes!("../../../examples/star-catch/game.json").to_vec(),
            ),
            (
                "game.wasm".into(),
                include_bytes!(concat!(env!("OUT_DIR"), "/game.wasm")).to_vec(),
            ),
        ]
        .into(),
    )
}

fn local_preview(folder: &Path, link: String) -> Result<Item> {
    let spec = Package::installed_manifest(folder)?;
    let web_link = (!link.is_empty()).then_some(link);
    Ok(Item {
        title: spec.title,
        objective: spec.objective.clone(),
        detail: spec.objective,
        publisher: String::new(),
        version: String::new(),
        updated_at: 0,
        updated_label: None,
        can_host: spec.multiplayer,
        web_link,
        builtin: false,
        path: folder.file_name().unwrap().to_string_lossy().into(),
        remote: false,
        cover: None,
        images: Vec::new(),
    })
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (y + i64::from(m <= 2), m as u32, d as u32)
}

fn format_updated_date(unix_sec: u64, now_sec: u64) -> Option<String> {
    if unix_sec == 0 {
        return None;
    }
    let delta = now_sec as i128 - unix_sec as i128;
    if (-300..60).contains(&delta) {
        return Some("Updated just now".into());
    }
    if (60..3600).contains(&delta) {
        return Some(format!("Updated {}m ago", delta / 60));
    }
    if (3600..86_400).contains(&delta) {
        return Some(format!("Updated {}h ago", delta / 3600));
    }
    if (86_400..86_400 * 14).contains(&delta) {
        return Some(format!("Updated {}d ago", delta / 86_400));
    }
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let (year, month, day) = civil_from_days((unix_sec / 86_400) as i64);
    let (now_year, _, _) = civil_from_days((now_sec / 86_400) as i64);
    let mon = MONTHS.get(month.saturating_sub(1) as usize)?;
    if year == now_year {
        Some(format!("Updated {mon} {day}"))
    } else {
        Some(format!("Updated {mon} {day}, {year}"))
    }
}

pub fn now_unix_sec() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn is_address(text: &str) -> bool {
    text.is_empty()
        || text.starts_with("npub1")
        || text.starts_with("nhash1")
        || text.contains('/')
        || text.starts_with(['#', '?'])
}

pub fn is_watch_url(input: &str) -> Option<String> {
    let trimmed = input.trim();
    let rest = trimmed
        .strip_prefix("https://games.iris.to/#watch=")
        .or_else(|| trimmed.strip_prefix("games.iris.to/#watch="))?;
    if !rest.is_empty()
        && rest.len() <= 240
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    {
        Some(format!("https://games.iris.to/#watch={rest}"))
    } else {
        None
    }
}

pub fn web_url_for_path(path: &str) -> String {
    if path.starts_with("nhash1") {
        format!("https://games.iris.to/#/{path}")
    } else {
        format!("https://games.iris.to/{path}")
    }
}

fn parse_activity_items(data: &Value) -> Vec<ActivityItem> {
    let Some(items) = data["activity"].as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|row| {
            let kind = row["kind"].as_str()?.to_owned();
            let title = row["title"].as_str().unwrap_or_default().to_owned();
            let detail = row["detail"].as_str().unwrap_or_default().to_owned();
            let url = row["url"]
                .as_str()
                .filter(|u| u.starts_with("https://games.iris.to/"))
                .map(str::to_owned);
            let expires = row["expires"].as_u64().unwrap_or(0);
            let host = row["host"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let host_pubkey = row["hostPubkey"]
                .as_str()
                .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                .map(|s| s.to_ascii_lowercase());
            let host_avatar = row["hostAvatar"]
                .as_str()
                .and_then(iris_games::net::roster::Avatar::from_png_base64)
                .map(Arc::new);
            let host_badge = row["hostBadge"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let access = row["access"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let players = row["players"].as_u64();
            let max_players = row["maxPlayers"].as_u64();
            Some(ActivityItem {
                kind,
                title,
                detail,
                url,
                expires,
                host,
                host_pubkey,
                host_avatar,
                host_badge,
                access,
                players,
                max_players,
            })
        })
        .collect()
}

fn filter_sessions_for_listing(
    items: &[ActivityItem],
    path: &str,
    title: &str,
    now_sec: u64,
) -> Vec<ActivityItem> {
    items
        .iter()
        .filter(|item| {
            item.kind == "session"
                && item.expires > now_sec
                && item.url.as_deref().is_some_and(|url| {
                    url.starts_with("https://games.iris.to/")
                        && (item.title.eq_ignore_ascii_case(title) || url.contains(path))
                })
        })
        .cloned()
        .collect()
}

fn decode_covers_off_thread(
    data: &Value,
    control: Option<&app::LoadControl>,
) -> Vec<Option<CoverImage>> {
    let Some(rows) = data["games"].as_array() else {
        return Vec::new();
    };
    let total = rows.iter().filter(|row| row["cover"].is_string()).count();
    let mut done = 0usize;
    rows.iter()
        .map(|row| {
            let b64 = row["cover"].as_str()?;
            let path = row["path"].as_str().unwrap_or_default();
            let decoded = covers::decode_cover_rgba(b64, 0);
            done += 1;
            if let Some(c) = control
                && total > 0
            {
                let frac = 0.90 + 0.10 * (done.min(total) as f32 / total as f32);
                c.set_fraction(
                    "Preparing artwork…",
                    format!("{}/{total} covers", done.min(total)),
                    frac,
                );
            }
            let (width, height, rgba) = decoded?;
            Some(CoverImage {
                key: path.to_owned(),
                width,
                height,
                rgba: Arc::new(rgba),
            })
        })
        .collect()
}

// Save only the canonical game address from the verified release, never
// the supplied query, room secret, or invitation. Guest bytes have no say
// in this mapping. Accept only the same game origin when reading it back.
fn shareable(link: &str) -> bool {
    iris_games::address::is_canonical_play_link(link)
}

impl Library {
    fn remember(&self, id: &str, link: &str) -> Result<()> {
        use std::io::Write;
        ensure!(shareable(link), "Expected a canonical game link");
        let parent = self.root.with_file_name("links");
        std::fs::create_dir_all(&parent)?;
        let mut file = tempfile::NamedTempFile::new_in(&parent)?;
        file.write_all(link.as_bytes())?;
        file.persist(parent.join(id))?;
        Ok(())
    }

    fn link(&self, id: &str) -> String {
        let path = self.root.with_file_name("links").join(id);
        let mut text = String::new();
        if path.symlink_metadata().is_ok_and(|m| m.is_file())
            && std::fs::File::open(path)
                .and_then(|f| f.take(1025).read_to_string(&mut text))
                .is_ok()
        {
            iris_games::address::normalize_stored_link(&text).unwrap_or_default()
        } else {
            String::new()
        }
    }

    pub fn new(root: PathBuf, isolated: bool) -> Result<Self> {
        let parent = root.parent().context("Missing data folder")?.to_path_buf();
        let updater = iris_games::updater::AppUpdater::new(parent.clone(), None, isolated);
        let update_view = updater.view();
        let mut this = Self {
            settings: iris_games::settings::Settings::open(&parent, isolated)?,
            updater,
            update_view,
            options: false,
            settings_tab: crate::menu::SettingsTab::Profiles,
            profile_page: 0,
            lobby: None,
            draft: String::new(),
            root,
            isolated,
            listing_watch: None,
            view: ViewKind::Library,
            title: String::new(),
            query: String::new(),
            notice: String::new(),
            games: vec![],
            activity: vec![],
            featured: vec![],
            featured_index: 0,
            selected: 0,
            scroll_y: 0.0,
            listing_sessions: Vec::new(),
            listing_sessions_loading: false,
            listing_sessions_path: None,
            listing_sessions_rx: None,
            invite_prompt: None,
            pending: None,
            files: None,
            invitation: None,
            issue: None,
            history: Vec::new(),
            history_index: 0,
            cached_explore: None,
            cached_pages: HashMap::new(),
            cached_activity: None,
            cached_listing_sessions: HashMap::new(),
            store_refresh_rx: None,
            page_refresh_rx: None,
            cover_gen: 0,
            screenshots: Vec::new(),
            preview: None,
            gallery_rx: None,
        };
        this.home()?;
        Ok(this)
    }

    pub fn library_root(&self) -> &Path {
        &self.root
    }

    pub fn open_resolved_update(&self, data: Value, mode: String) -> Result<Launch> {
        let id = data["id"].as_str().context("Missing updated game id")?;
        let link = data["link"].as_str().unwrap_or_default().to_owned();
        ensure!(shareable(&link), "Expected a canonical game link");
        self.remember(id, &link)?;
        let package = open_installed(&self.root, id)?;
        Ok(Launch {
            package,
            mode,
            link,
        })
    }

    pub fn has_listing_watch(&self) -> bool {
        self.listing_watch.is_some()
    }

    pub fn pause_listing_watch(&mut self) {
        self.listing_watch = None;
    }

    pub fn resume_listing_watch(&mut self) {
        self.sync_listing_watch();
    }

    fn sync_listing_watch(&mut self) {
        let ViewKind::Listing(path) = &self.view else {
            self.listing_watch = None;
            return;
        };
        if self
            .listing_watch
            .as_ref()
            .is_some_and(|w| w.path() == path.as_str())
        {
            return;
        }
        let current = self.games.iter().find(|g| g.path == *path);
        let initial_updated_at = current.map_or(0, |g| g.updated_at);
        let initial_version = current.map_or("", |g| g.version.as_str());
        self.listing_watch = iris_games::game_watch::ListingWatcher::start(
            path,
            initial_updated_at,
            initial_version,
            self.isolated,
        );
    }

    fn format_item_detail(
        publisher: &str,
        version: &str,
        updated_label: Option<&str>,
        objective: &str,
        single_listing: bool,
    ) -> String {
        let mut parts: Vec<String> = vec![publisher.to_string()];
        if single_listing {
            if !version.is_empty() {
                parts.push(format!("v{version}"));
            }
            if let Some(updated) = updated_label {
                parts.push(updated.to_string());
            }
        }
        if !objective.is_empty() {
            parts.push(objective.to_string());
        }
        parts.join("  ·  ")
    }

    fn apply_update_to_items(
        items: &mut Vec<Item>,
        update: &iris_games::game_watch::ListingUpdate,
        single_listing: bool,
        now_sec: u64,
    ) -> bool {
        if update.removed {
            let before = items.len();
            items.retain(|item| item.path != update.path);
            return items.len() != before;
        }
        let mut changed = false;
        let updated_label = format_updated_date(update.updated_at, now_sec);
        for item in items.iter_mut() {
            if item.path != update.path {
                continue;
            }
            if let Some(images) = &update.images
                && item.images != *images
            {
                if item.images.first() != images.first() {
                    item.cover = None;
                }
                item.images.clone_from(images);
                changed = true;
            }
            let next_title = if update.title.is_empty() {
                item.title.clone()
            } else {
                update.title.clone()
            };
            let next_version = if update.version.is_empty() {
                item.version.clone()
            } else {
                update.version.clone()
            };
            let next_updated_at = if update.updated_at > 0 {
                update.updated_at
            } else {
                item.updated_at
            };
            let next_updated_label = if update.updated_at > 0 {
                updated_label.clone()
            } else {
                item.updated_label.clone()
            };
            let next_detail = Self::format_item_detail(
                &item.publisher,
                &next_version,
                next_updated_label.as_deref(),
                &update.objective,
                single_listing,
            );
            if item.title != next_title
                || item.objective != update.objective
                || item.version != next_version
                || item.updated_at != next_updated_at
                || item.updated_label != next_updated_label
                || item.detail != next_detail
            {
                item.title = next_title;
                item.objective = update.objective.clone();
                item.version = next_version;
                item.updated_at = next_updated_at;
                item.updated_label = next_updated_label;
                item.detail = next_detail;
                changed = true;
            }
        }
        changed
    }

    pub fn apply_listing_update(&mut self, update: &iris_games::game_watch::ListingUpdate) -> bool {
        let now_sec = now_unix_sec();
        let mut changed = false;
        if let Some((_, games, featured)) = self.cached_explore.as_mut() {
            let explore_changed = Self::apply_update_to_items(games, update, false, now_sec);
            if explore_changed && update.removed {
                featured.clear();
            }
            changed |= explore_changed;
        }
        if update.removed {
            changed |= self.cached_pages.remove(&update.path).is_some();
        }
        for (view, title, games) in self.cached_pages.values_mut() {
            let single = matches!(view, ViewKind::Listing(_));
            if Self::apply_update_to_items(games, update, single, now_sec) {
                if matches!(view, ViewKind::Listing(p) if p == &update.path)
                    && !update.removed
                    && !update.title.is_empty()
                {
                    *title = update.title.clone();
                }
                changed = true;
            }
        }
        for entry in self.history.iter_mut() {
            let single = matches!(entry.view, ViewKind::Listing(_));
            if Self::apply_update_to_items(&mut entry.games, update, single, now_sec) {
                if matches!(&entry.view, ViewKind::Listing(p) if p == &update.path)
                    && !update.removed
                    && !update.title.is_empty()
                {
                    entry.title = update.title.clone();
                }
                if update.removed {
                    entry.featured.clear();
                }
                changed = true;
            }
        }
        let single_current = matches!(self.view, ViewKind::Listing(_));
        let refresh_art = single_current
            && self.games.first().is_some_and(|game| {
                game.path == update.path
                    && update
                        .images
                        .as_ref()
                        .is_some_and(|urls| *urls != game.images)
            });
        if Self::apply_update_to_items(&mut self.games, update, single_current, now_sec) {
            if matches!(&self.view, ViewKind::Listing(p) if p == &update.path)
                && !update.removed
                && !update.title.is_empty()
            {
                self.title = update.title.clone();
            }
            if refresh_art || update.removed {
                self.load_gallery();
            }
            if update.removed {
                self.featured.clear();
            }
            changed = true;
        }
        changed
    }

    pub fn poll_listing_watch(&mut self) -> bool {
        let Some(update) = self
            .listing_watch
            .as_ref()
            .and_then(iris_games::game_watch::ListingWatcher::poll)
        else {
            return false;
        };
        self.apply_listing_update(&update)
    }

    fn load_gallery(&mut self) {
        self.cover_gen = self.cover_gen.wrapping_add(1);
        self.gallery_rx = None;
        self.preview = None;
        self.screenshots.clear();
        if !matches!(self.view, ViewKind::Listing(_)) {
            return;
        }
        let Some(game) = self.games.first() else {
            return;
        };
        self.screenshots.extend(game.cover.clone());
        if game.images.is_empty() {
            return;
        }
        let urls = game.images.clone();
        let fallback = game.cover.clone();
        let root = self.root.clone();
        let (tx, rx) = mpsc::channel();
        if std::thread::Builder::new()
            .name("game-gallery".into())
            .spawn(move || {
                let Ok(results) = covers::gallery(&root, &urls) else {
                    return;
                };
                let shots = results
                    .into_iter()
                    .enumerate()
                    .filter_map(|(i, data)| {
                        let Some((width, height, rgba)) =
                            data.and_then(|s| covers::decode_cover_rgba(&s, 0))
                        else {
                            return if i == 0 { fallback.clone() } else { None };
                        };
                        Some(CoverImage {
                            key: urls[i].clone(),
                            width,
                            height,
                            rgba: Arc::new(rgba),
                        })
                    })
                    .collect();
                let _ = tx.send(shots);
            })
            .is_ok()
        {
            self.gallery_rx = Some(rx);
        }
    }

    pub fn gallery_loading(&self) -> bool {
        self.gallery_rx.is_some()
    }

    pub fn poll_gallery(&mut self) -> bool {
        let Some(rx) = &self.gallery_rx else {
            return false;
        };
        match rx.try_recv() {
            Err(TryRecvError::Empty) => return false,
            Ok(shots) if !shots.is_empty() => {
                if let Some(game) = self.games.first_mut()
                    && game.cover.is_none()
                    && game.images.first() == Some(&shots[0].key)
                {
                    game.cover = Some(shots[0].clone());
                }
                self.screenshots = shots;
                self.cover_gen = self.cover_gen.wrapping_add(1);
            }
            _ => {}
        }
        self.gallery_rx = None;
        true
    }

    pub fn cover_generation(&self) -> u64 {
        self.cover_gen
    }

    pub fn active_view(&self) -> &ViewKind {
        self.pending
            .as_ref()
            .and_then(|p| p.target_view.as_ref())
            .unwrap_or(&self.view)
    }

    pub fn is_store_section(&self) -> bool {
        matches!(
            self.active_view(),
            ViewKind::Store | ViewKind::Listing(_) | ViewKind::Publisher(_)
        )
    }

    pub fn heading(&self) -> &str {
        match self.active_view() {
            ViewKind::Library => "My games",
            ViewKind::Store => {
                if self.view == ViewKind::Store && !self.title.is_empty() {
                    &self.title
                } else {
                    "Store"
                }
            }
            ViewKind::Activity(sec) => match sec.as_str() {
                "session" => "Open sessions",
                "live" => "Live streams",
                _ => "Activity",
            },
            ViewKind::Listing(_) | ViewKind::Publisher(_) => &self.title,
        }
    }

    pub fn page_web_url(&self) -> Option<String> {
        match &self.view {
            ViewKind::Listing(path) | ViewKind::Publisher(path) if !path.is_empty() => {
                Some(web_url_for_path(path))
            }
            _ => None,
        }
    }

    pub fn can_refresh(&self) -> bool {
        matches!(self.view, ViewKind::Store | ViewKind::Activity(_))
    }

    pub fn scroll_by(&mut self, delta: f32, max_scroll: f32) {
        self.scroll_y = (self.scroll_y + delta).clamp(0.0, max_scroll.max(0.0));
    }

    pub fn visible_game_indices(&self) -> Vec<usize> {
        let q = self.query.trim();
        if q.is_empty() || is_address(q) || matches!(self.view, ViewKind::Listing(_)) {
            return (0..self.games.len()).collect();
        }
        let needle = q.to_lowercase();
        self.games
            .iter()
            .enumerate()
            .filter(|(_, item)| {
                item.title.to_lowercase().contains(&needle)
                    || item.publisher.to_lowercase().contains(&needle)
                    || item.objective.to_lowercase().contains(&needle)
            })
            .map(|(i, _)| i)
            .collect()
    }

    pub fn visible_activity_indices(&self, now_sec: u64) -> Vec<usize> {
        let section = match &self.view {
            ViewKind::Activity(s) => s.as_str(),
            _ => return Vec::new(),
        };
        let q = self.query.trim().to_lowercase();
        self.activity
            .iter()
            .enumerate()
            .filter(|(_, item)| {
                if item.expires > 0 && item.expires <= now_sec {
                    return false;
                }
                let kind_ok = match section {
                    "" => true,
                    "session" => item.kind == "session",
                    "live" => item.kind == "live" || item.kind == "stream",
                    other => item.kind == other,
                };
                if !kind_ok {
                    return false;
                }
                if q.is_empty() || is_address(&q) {
                    return true;
                }
                item.title.to_lowercase().contains(&q)
                    || item.detail.to_lowercase().contains(&q)
                    || item
                        .host
                        .as_deref()
                        .is_some_and(|h| h.to_lowercase().contains(&q))
            })
            .map(|(i, _)| i)
            .collect()
    }

    pub fn poll_updates(&mut self, playing_game: bool) -> bool {
        let prefs = &self.settings.prefs;
        let (changed, view) = self.updater.poll(
            prefs.auto_check_updates,
            prefs.auto_install_updates,
            !prefs.disable_peers,
            playing_game,
        );
        self.update_view = view;
        changed
    }

    pub fn check_updates_now(&mut self, playing_game: bool) {
        let prefs = &self.settings.prefs;
        self.update_view = self.updater.check_now(
            prefs.auto_install_updates,
            !prefs.disable_peers,
            playing_game,
        );
    }

    pub fn update_primary_action(&mut self, playing_game: bool) {
        let prefs = &self.settings.prefs;
        self.update_view = self.updater.perform_action(
            prefs.auto_install_updates,
            !prefs.disable_peers,
            playing_game,
        );
    }

    pub fn update_secondary_action(&mut self) {
        self.update_view = self.updater.perform_secondary_action();
    }

    pub fn dismiss_update_banner(&mut self) {
        self.update_view = self.updater.dismiss_banner();
    }

    pub fn can_go_back(&self) -> bool {
        self.history_index > 0
    }

    pub fn can_go_forward(&self) -> bool {
        !self.history.is_empty() && self.history_index + 1 < self.history.len()
    }

    fn save_current_entry(&mut self) {
        if let Some(entry) = self.history.get_mut(self.history_index) {
            entry.view = self.view.clone();
            entry.title.clone_from(&self.title);
            entry.games.clone_from(&self.games);
            entry.activity.clone_from(&self.activity);
            entry.featured.clone_from(&self.featured);
            entry.featured_index = self.featured_index;
            entry.query.clone_from(&self.query);
            entry.selected = self.selected;
            entry.scroll_y = self.scroll_y;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn push_entry(
        &mut self,
        view: ViewKind,
        title: String,
        games: Vec<Item>,
        activity: Vec<ActivityItem>,
        featured: Vec<usize>,
        query: String,
        scroll_to_top: bool,
        replace_current: bool,
    ) {
        self.save_current_entry();
        if let Some(current) = self.history.get_mut(self.history_index)
            && (replace_current || (current.view == view && current.title == title))
        {
            self.view = view;
            self.title = title;
            self.games = games;
            self.activity = activity;
            self.featured = featured;
            self.featured_index = self
                .featured_index
                .min(self.featured.len().saturating_sub(1));
            self.query = query;
            self.selected = self.selected.min(self.games.len().saturating_sub(1));
            if scroll_to_top {
                self.scroll_y = 0.0;
            }
            self.load_gallery();
            self.save_current_entry();
            self.sync_listing_watch();
            return;
        }
        if !self.history.is_empty() && self.history_index + 1 < self.history.len() {
            self.history.truncate(self.history_index + 1);
        }
        let entry = NavEntry {
            view: view.clone(),
            title: title.clone(),
            games: games.clone(),
            activity: activity.clone(),
            featured: featured.clone(),
            featured_index: 0,
            query: query.clone(),
            selected: 0,
            scroll_y: 0.0,
        };
        self.history.push(entry);
        if self.history.len() > 40 {
            let overflow = self.history.len() - 40;
            self.history.drain(..overflow);
        }
        self.history_index = self.history.len() - 1;
        self.view = view;
        self.title = title;
        self.games = games;
        self.activity = activity;
        self.featured = featured;
        self.featured_index = 0;
        self.query = query;
        self.selected = 0;
        self.scroll_y = 0.0;
        self.load_gallery();
        self.sync_listing_watch();
    }

    fn apply_history_index(&mut self, next: usize) -> bool {
        let Some(entry) = self.history.get(next).cloned() else {
            return false;
        };
        self.save_current_entry();
        self.cancel_load();
        self.invitation = None;
        self.issue = None;
        self.invite_prompt = None;
        self.notice.clear();
        self.history_index = next;
        self.view = entry.view;
        self.title = entry.title;
        self.games = entry.games;
        self.activity = entry.activity;
        self.featured = entry.featured;
        self.featured_index = entry
            .featured_index
            .min(self.featured.len().saturating_sub(1));
        self.query = entry.query;
        self.selected = entry.selected.min(self.games.len().saturating_sub(1));
        self.scroll_y = entry.scroll_y;
        self.load_gallery();
        if let ViewKind::Listing(path) = self.view.clone() {
            if let Some(game) = self.games.first() {
                let title = game.title.clone();
                self.start_listing_sessions(&path, &title);
            }
        } else {
            self.clear_listing_sessions();
        }
        self.sync_listing_watch();
        true
    }

    pub fn current_featured(&self) -> Option<(usize, &Item)> {
        if !matches!(self.view, ViewKind::Store)
            || !self.query.trim().is_empty()
            || self.featured.is_empty()
        {
            return None;
        }
        let pos = self.featured_index % self.featured.len();
        let game_idx = *self.featured.get(pos)?;
        Some((game_idx, self.games.get(game_idx)?))
    }

    pub fn step_featured(&mut self, delta: isize) {
        let count = self.featured.len();
        if count > 1 {
            self.featured_index =
                (self.featured_index as isize + delta).rem_euclid(count as isize) as usize;
        }
    }

    pub fn set_featured(&mut self, index: usize) {
        if !self.featured.is_empty() {
            self.featured_index = index % self.featured.len();
        }
    }

    pub fn go_back(&mut self) -> bool {
        self.can_go_back() && self.apply_history_index(self.history_index - 1)
    }

    pub fn go_forward(&mut self) -> bool {
        self.can_go_forward() && self.apply_history_index(self.history_index + 1)
    }

    fn build_browse_page(
        data: &Value,
        covers: &mut [Option<CoverImage>],
        search: &str,
    ) -> Result<(ViewKind, String, Vec<Item>, Vec<usize>)> {
        let title = data["title"].as_str().unwrap_or("Store").to_owned();
        let page_path = data["path"].as_str().unwrap_or_default().to_owned();
        let single_listing = page_path.contains('/');
        let now_sec = now_unix_sec();
        let mut games = Vec::new();
        for (idx, row) in data["games"]
            .as_array()
            .context("Missing game list")?
            .iter()
            .enumerate()
        {
            let cover = covers.get_mut(idx).and_then(Option::take);
            let item_title = row["title"].as_str().unwrap_or_default();
            if !search.is_empty() && !item_title.to_lowercase().contains(search) {
                continue;
            }
            let path = row["path"].as_str().context("Invalid game address")?;
            let author = row["publisher"].as_str().unwrap_or("Publisher");
            let objective = row["objective"].as_str().unwrap_or_default();
            let version = row["version"].as_str().unwrap_or_default().to_owned();
            let updated_at = row["updatedAt"].as_u64().unwrap_or(0);
            let updated_label = (updated_at > 0)
                .then(|| format_updated_date(updated_at, now_sec))
                .flatten();
            let detail = Self::format_item_detail(
                author,
                &version,
                updated_label.as_deref(),
                objective,
                single_listing,
            );
            games.push(Item {
                title: item_title.into(),
                objective: objective.to_owned(),
                detail,
                publisher: author.to_owned(),
                version,
                updated_at,
                updated_label,
                path: path.to_owned(),
                web_link: Some(web_url_for_path(path)),
                builtin: false,
                remote: true,
                can_host: false,
                cover,
                images: row["images"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect(),
            });
        }
        let featured: Vec<usize> = if search.is_empty() && page_path.is_empty() {
            data["featured"]
                .as_array()
                .map(|arr| {
                    let mut out = Vec::new();
                    for v in arr {
                        if let Some(idx) = v.as_u64().and_then(|n| usize::try_from(n).ok())
                            && idx < games.len()
                            && !out.contains(&idx)
                        {
                            out.push(idx);
                        }
                    }
                    out
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let next_view = if page_path.is_empty() {
            ViewKind::Store
        } else if single_listing {
            ViewKind::Listing(page_path)
        } else {
            ViewKind::Publisher(page_path)
        };
        Ok((next_view, title, games, featured))
    }

    fn merge_cached_covers(prev: &[Item], fresh: &mut [Item]) {
        if prev.is_empty() {
            return;
        }
        let by_path: HashMap<&str, &Item> = prev.iter().map(|g| (g.path.as_str(), g)).collect();
        for item in fresh.iter_mut() {
            if item.cover.is_none()
                && let Some(old) = by_path.get(item.path.as_str())
                && old.images.first() == item.images.first()
                && old.cover.is_some()
            {
                item.cover = old.cover.clone();
            }
        }
    }

    fn start_store_refresh(&mut self) {
        if self.isolated || self.store_refresh_rx.is_some() {
            return;
        }
        let root = self.root.clone();
        let (tx, rx) = mpsc::channel();
        if std::thread::Builder::new()
            .name("games-store-refresh".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let res = app::resolve("", &root).map(|data| {
                    let covers = decode_covers_off_thread(&data, None);
                    ResolveReply { data, covers }
                });
                let _ = tx.send(res);
            })
            .is_ok()
        {
            self.store_refresh_rx = Some(rx);
        }
    }

    fn start_page_refresh(&mut self, address: &str) {
        if self.isolated {
            return;
        }
        let root = self.root.clone();
        let req_address = address.to_owned();
        let (tx, rx) = mpsc::channel();
        if std::thread::Builder::new()
            .name("games-page-refresh".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let res = app::resolve(&req_address, &root).map(|data| {
                    let covers = decode_covers_off_thread(&data, None);
                    ResolveReply { data, covers }
                });
                let _ = tx.send(res);
            })
            .is_ok()
        {
            self.page_refresh_rx = Some((address.to_owned(), rx));
        }
    }

    pub fn background_refreshing(&self) -> bool {
        self.store_refresh_rx.is_some() || self.page_refresh_rx.is_some()
    }

    pub fn poll_background_refresh(&mut self) -> bool {
        let mut changed = false;
        if let Some(rx) = self.store_refresh_rx.as_ref() {
            match rx.try_recv() {
                Err(TryRecvError::Empty) => {}
                Err(TryRecvError::Disconnected) => {
                    self.store_refresh_rx = None;
                }
                Ok(res) => {
                    self.store_refresh_rx = None;
                    if let Ok(ResolveReply { data, mut covers }) = res
                        && let Ok((ViewKind::Store, title, mut games, featured)) =
                            Self::build_browse_page(&data, &mut covers, "")
                        && !games.is_empty()
                    {
                        if let Some((_, prev, _)) = self.cached_explore.as_ref() {
                            Self::merge_cached_covers(prev, &mut games);
                        }
                        self.cached_explore =
                            Some((title.clone(), games.clone(), featured.clone()));
                        for entry in &mut self.history {
                            if entry.view == ViewKind::Store && entry.query.is_empty() {
                                entry.title = title.clone();
                                entry.games = games.clone();
                                entry.featured = featured.clone();
                                entry.featured_index = entry
                                    .featured_index
                                    .min(entry.featured.len().saturating_sub(1));
                                entry.selected =
                                    entry.selected.min(entry.games.len().saturating_sub(1));
                            }
                        }
                        if self.view == ViewKind::Store && self.query.is_empty() {
                            self.title = title;
                            self.games = games;
                            self.featured = featured;
                            self.featured_index = self
                                .featured_index
                                .min(self.featured.len().saturating_sub(1));
                            self.selected = self.selected.min(self.games.len().saturating_sub(1));
                            self.cover_gen = self.cover_gen.wrapping_add(1);
                            changed = true;
                        }
                    }
                }
            }
        }
        if let Some((_, rx)) = self.page_refresh_rx.as_ref() {
            match rx.try_recv() {
                Err(TryRecvError::Empty) => {}
                Err(TryRecvError::Disconnected) => {
                    self.page_refresh_rx = None;
                }
                Ok(res) => {
                    let (address, _) = self.page_refresh_rx.take().unwrap();
                    if let Ok(ResolveReply { data, mut covers }) = res
                        && let Ok((next_view, title, mut games, _)) =
                            Self::build_browse_page(&data, &mut covers, "")
                        && !games.is_empty()
                    {
                        if let Some((_, _, prev)) = self.cached_pages.get(&address) {
                            Self::merge_cached_covers(prev, &mut games);
                        }
                        self.cached_pages.insert(
                            address.clone(),
                            (next_view.clone(), title.clone(), games.clone()),
                        );
                        for entry in &mut self.history {
                            if entry.view == next_view {
                                entry.title = title.clone();
                                entry.games = games.clone();
                                entry.selected =
                                    entry.selected.min(entry.games.len().saturating_sub(1));
                            }
                        }
                        if self.view == next_view {
                            self.title = title;
                            self.games = games;
                            self.selected = self.selected.min(self.games.len().saturating_sub(1));
                            self.cover_gen = self.cover_gen.wrapping_add(1);
                            changed = true;
                        }
                    }
                }
            }
        }
        changed
    }

    pub fn open_store(&mut self, refresh: bool, scroll_to_top: bool) -> Result<()> {
        self.options = false;
        self.lobby = None;
        self.invitation = None;
        self.issue = None;
        self.invite_prompt = None;
        self.clear_listing_sessions();
        if !refresh && let Some((title, games, featured)) = self.cached_explore.clone() {
            self.cancel_load();
            self.notice.clear();
            self.push_entry(
                ViewKind::Store,
                title,
                games,
                Vec::new(),
                featured,
                String::new(),
                scroll_to_top,
                false,
            );
            return Ok(());
        }
        if !refresh
            && self.cached_explore.is_none()
            && let Ok(Some(data)) = app::resolve_cached("", &self.root)
        {
            let mut covers = decode_covers_off_thread(&data, None);
            if let Ok((ViewKind::Store, title, games, featured)) =
                Self::build_browse_page(&data, &mut covers, "")
                && !games.is_empty()
            {
                self.cancel_load();
                self.notice.clear();
                self.cached_explore = Some((title.clone(), games.clone(), featured.clone()));
                self.push_entry(
                    ViewKind::Store,
                    title,
                    games,
                    Vec::new(),
                    featured,
                    String::new(),
                    scroll_to_top,
                    false,
                );
                self.cover_gen = self.cover_gen.wrapping_add(1);
                self.start_store_refresh();
                return Ok(());
            }
        }
        if refresh && let Some((title, games, featured)) = self.cached_explore.clone() {
            self.cancel_load();
            self.notice.clear();
            if self.view != ViewKind::Store {
                self.push_entry(
                    ViewKind::Store,
                    title,
                    games,
                    Vec::new(),
                    featured,
                    String::new(),
                    scroll_to_top,
                    false,
                );
            }
            self.start_store_refresh();
            return Ok(());
        }
        let replace = refresh && matches!(self.view, ViewKind::Store);
        self.resolve_labeled(
            String::new(),
            false,
            "Loading Store…".into(),
            None,
            Some(ViewKind::Store),
            replace,
        )
    }

    pub fn open_listing(&mut self, index: usize) {
        let Some(mut game) = self.games.get(index).cloned() else {
            return;
        };
        if !game.remote || game.path.is_empty() {
            return;
        }
        let path = game.path.clone();
        if let Some((_, _, cached_games)) = self.cached_pages.get(&path)
            && let Some(fresh) = cached_games.iter().find(|g| g.path == path)
            && fresh.updated_at >= game.updated_at
        {
            game = fresh.clone();
        }
        game.detail = Self::format_item_detail(
            &game.publisher,
            &game.version,
            game.updated_label.as_deref(),
            &game.objective,
            true,
        );
        self.cancel_load();
        self.invitation = None;
        self.issue = None;
        self.invite_prompt = None;
        self.notice.clear();
        let title = game.title.clone();
        self.push_entry(
            ViewKind::Listing(path.clone()),
            title.clone(),
            vec![game],
            Vec::new(),
            Vec::new(),
            String::new(),
            true,
            false,
        );
        self.start_listing_sessions(&path, &title);
    }

    pub fn open_publisher(&mut self, path: &str, name: &str) -> Result<()> {
        let npub = path.split('/').next().unwrap_or(path);
        ensure!(
            npub.starts_with("npub1") && npub.len() == 63,
            "Invalid publisher"
        );
        self.cancel_load();
        self.invitation = None;
        self.issue = None;
        self.invite_prompt = None;
        self.clear_listing_sessions();
        if let Some((view, title, games)) = self.cached_pages.get(npub).cloned() {
            self.notice.clear();
            self.push_entry(
                view,
                title,
                games,
                Vec::new(),
                Vec::new(),
                String::new(),
                true,
                false,
            );
            return Ok(());
        }
        if let Ok(Some(data)) = app::resolve_cached(npub, &self.root) {
            let mut covers = decode_covers_off_thread(&data, None);
            if let Ok((view, title, games, _)) = Self::build_browse_page(&data, &mut covers, "")
                && !games.is_empty()
            {
                self.notice.clear();
                if self.cached_pages.len() >= 40 {
                    self.cached_pages.clear();
                }
                self.cached_pages
                    .insert(npub.to_owned(), (view.clone(), title.clone(), games.clone()));
                self.push_entry(
                    view,
                    title,
                    games,
                    Vec::new(),
                    Vec::new(),
                    String::new(),
                    true,
                    false,
                );
                self.cover_gen = self.cover_gen.wrapping_add(1);
                self.start_page_refresh(npub);
                return Ok(());
            }
        }
        self.resolve_labeled(
            npub.to_owned(),
            false,
            format!("Loading {name}…"),
            None,
            Some(ViewKind::Publisher(npub.to_owned())),
            false,
        )
    }

    pub fn is_session_host(&self, key: &str, now: u64) -> bool {
        self.cached_activity
            .iter()
            .flatten()
            .chain(self.cached_listing_sessions.values().flatten())
            .any(|item| {
                item.kind == "session"
                    && item.expires > now
                    && item.host_pubkey.as_deref() == Some(key)
            })
    }

    pub fn open_activity(&mut self, section: &str, refresh: bool) -> Result<()> {
        self.options = false;
        self.lobby = None;
        self.invitation = None;
        self.issue = None;
        self.invite_prompt = None;
        self.clear_listing_sessions();
        if refresh {
            self.cached_listing_sessions.clear();
        }
        let sec = section.to_owned();
        if !refresh && let Some(items) = self.cached_activity.clone() {
            self.cancel_load();
            self.notice.clear();
            let title = match section {
                "session" => "Open sessions",
                "live" => "Live streams",
                _ => "Activity",
            }
            .to_owned();
            self.push_entry(
                ViewKind::Activity(sec),
                title,
                Vec::new(),
                items,
                Vec::new(),
                String::new(),
                true,
                false,
            );
            return Ok(());
        }
        let label = match section {
            "session" => "Loading Open sessions…",
            "live" => "Loading Live streams…",
            _ => "Loading Activity…",
        }
        .to_owned();
        let replace = refresh && matches!(self.view, ViewKind::Activity(_));
        self.resolve_labeled(
            "#/activity".into(),
            false,
            label,
            Some(sec.clone()),
            Some(ViewKind::Activity(sec)),
            replace,
        )
    }

    pub fn refresh_current(&mut self) -> Result<()> {
        match self.view.clone() {
            ViewKind::Store => self.open_store(true, false),
            ViewKind::Activity(sec) => self.open_activity(&sec, true),
            ViewKind::Listing(path) => {
                self.cached_listing_sessions.remove(&path);
                self.listing_watch = None;
                self.sync_listing_watch();
                if let Some(title) = self.games.first().map(|g| g.title.clone()) {
                    self.start_listing_sessions(&path, &title);
                }
                Ok(())
            }
            ViewKind::Publisher(npub) => {
                self.cached_pages.remove(&npub);
                let name = self.title.clone();
                self.open_publisher(&npub, &name)
            }
            ViewKind::Library => self.home(),
        }
    }

    fn clear_listing_sessions(&mut self) {
        self.listing_sessions.clear();
        self.listing_sessions_loading = false;
        self.listing_sessions_path = None;
        self.listing_sessions_rx = None;
    }

    fn start_listing_sessions(&mut self, path: &str, title: &str) {
        let now = now_unix_sec();
        if let Some(cached) = self.cached_listing_sessions.get(path) {
            self.listing_sessions = cached
                .iter()
                .filter(|s| s.expires == 0 || s.expires > now)
                .cloned()
                .collect();
            self.listing_sessions_loading = false;
            self.listing_sessions_path = Some(path.to_owned());
            self.listing_sessions_rx = None;
            return;
        }
        self.listing_sessions = self
            .cached_activity
            .as_deref()
            .map(|items| filter_sessions_for_listing(items, path, title, now))
            .unwrap_or_default();
        self.listing_sessions_path = Some(path.to_owned());
        let root = self.root.clone();
        let path_owned = path.to_owned();
        let title_owned = title.to_owned();
        let (tx, rx) = mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("games-listing-sessions".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let items = app::resolve("#/activity", &root)
                    .map(|v| parse_activity_items(&v))
                    .unwrap_or_default();
                let open =
                    filter_sessions_for_listing(&items, &path_owned, &title_owned, now_unix_sec());
                let _ = tx.send((path_owned, open));
            })
            .ok();
        if spawned.is_some() {
            self.listing_sessions_loading = true;
            self.listing_sessions_rx = Some(rx);
        } else {
            self.listing_sessions_loading = false;
            self.listing_sessions_rx = None;
        }
    }

    pub fn poll_listing_sessions(&mut self) -> bool {
        let Some(rx) = self.listing_sessions_rx.as_ref() else {
            return false;
        };
        let (path, open) = match rx.try_recv() {
            Err(TryRecvError::Empty) => return false,
            Err(TryRecvError::Disconnected) => {
                self.listing_sessions_rx = None;
                self.listing_sessions_loading = false;
                return true;
            }
            Ok(pair) => pair,
        };
        self.listing_sessions_rx = None;
        self.listing_sessions_loading = false;
        if self.cached_listing_sessions.len() >= 40 {
            self.cached_listing_sessions.clear();
        }
        self.cached_listing_sessions
            .insert(path.clone(), open.clone());
        if self.listing_sessions_path.as_deref() == Some(path.as_str()) {
            self.listing_sessions = open;
            return true;
        }
        false
    }

    pub fn open_session_link(&mut self, url: &str) -> Result<Option<Launch>> {
        // Prefer an already-installed matching game for #join= session links so
        // joining an open session works instantly without re-querying the store.
        if let Some((base, frag)) = url.split_once('#')
            && frag.starts_with("join=")
            && self.root.is_dir()
            && let Ok(entries) = std::fs::read_dir(&self.root)
        {
            let norm_base = iris_games::address::library_game_link(base);
            let mut best: Option<(Package, String, String)> = None;
            for entry in entries.flatten().take(512) {
                let name = entry.file_name();
                let id = name.to_string_lossy();
                if id.len() == 64
                    && id.bytes().all(|b| b.is_ascii_hexdigit())
                    && entry.file_type().is_ok_and(|t| t.is_dir())
                {
                    let stored = self.link(&id);
                    let link_matches = stored == base
                        || norm_base.is_some()
                            && iris_games::address::library_game_link(&stored) == norm_base;
                    if link_matches
                        && let Ok(parsed) = iris_games::address::parse_invite(url, Some(&stored))
                        && parsed.same_game
                        && let Ok(package) = Package::open_installed(&entry.path())
                        && package.id == id
                        && package.manifest.multiplayer
                    {
                        let replace = match &best {
                            None => true,
                            Some((cur, _, _)) => iris_games::game_watch::prefer_install(
                                &self.root,
                                norm_base.as_deref().unwrap_or(&stored),
                                &package.id,
                                &cur.id,
                            ),
                        };
                        if replace {
                            best = Some((package, parsed.token, stored));
                        }
                    }
                }
            }
            if let Some((package, token, stored)) = best {
                return self.prepare(Launch {
                    package,
                    mode: token,
                    link: stored,
                });
            }
        }
        self.resolve_labeled(
            url.to_owned(),
            false,
            "Joining session…".into(),
            None,
            None,
            false,
        )?;
        Ok(None)
    }

    pub fn open_local_invite(&mut self, index: usize) {
        let Some(item) = self.games.get(index) else {
            return;
        };
        if item.remote || !item.can_host {
            return;
        }
        self.notice.clear();
        self.invite_prompt = Some(LocalInvitePrompt {
            game_index: index,
            game_path: item.path.clone(),
            title: item.title.clone(),
            web_link: item.web_link.clone(),
            draft: String::new(),
            error: None,
        });
    }

    pub fn submit_local_invite(&mut self) -> Result<Option<Launch>> {
        let Some(prompt) = self.invite_prompt.as_mut() else {
            return Ok(None);
        };
        let raw = prompt.draft.trim().to_owned();
        let parsed = match iris_games::address::parse_invite(&raw, prompt.web_link.as_deref()) {
            Ok(p) => p,
            Err(err) => {
                prompt.error = Some(err.to_string());
                return Ok(None);
            }
        };
        let game_index = prompt.game_index;
        let game_path = prompt.game_path.clone();
        self.invite_prompt = None;
        if parsed.same_game {
            if self
                .games
                .get(game_index)
                .is_some_and(|g| !g.remote && g.path == game_path)
            {
                return self.play(game_index, &parsed.token);
            }
            if !game_path.is_empty() {
                return self.open_files(FileSource::Installed(game_path), parsed.token, None);
            }
            let package = builtin()?;
            let link = self.link(&package.id);
            return self.prepare(Launch {
                package,
                mode: parsed.token,
                link,
            });
        }
        self.resolve_labeled(raw, false, "Joining game…".into(), None, None, false)?;
        Ok(None)
    }

    pub fn invitation(&self) -> Option<&str> {
        self.invitation
            .as_ref()
            .map(|l| l.package.manifest.title.as_str())
    }

    pub fn join(&mut self) -> Option<Launch> {
        self.invitation.take()
    }

    pub fn report_session_issue(
        &mut self,
        id: String,
        title: String,
        link: String,
        mode: String,
        error: String,
    ) {
        self.invitation = None;
        self.invite_prompt = None;
        self.notice.clear();
        let root = self.root.clone();
        let (tx, rx) = mpsc::channel();
        let fetch = std::thread::Builder::new()
            .name("games-sessions".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let _ = tx.send(app::resolve("#/activity", &root));
            })
            .ok()
            .map(|_| rx);
        let loading = fetch.is_some();
        self.issue = Some(SessionIssue {
            id,
            title,
            link,
            mode,
            error,
            sessions: Vec::new(),
            loading,
            fetch,
        });
    }

    pub fn poll_issue(&mut self) -> bool {
        let Some(issue) = self.issue.as_mut() else {
            return false;
        };
        let Some(rx) = issue.fetch.as_ref() else {
            return false;
        };
        let reply = match rx.try_recv() {
            Err(TryRecvError::Empty) => return false,
            Err(TryRecvError::Disconnected) => Err(anyhow::anyhow!("Session lookup interrupted")),
            Ok(data) => data,
        };
        issue.fetch = None;
        issue.loading = false;
        let Ok(data) = reply else {
            return true;
        };
        let now = now_unix_sec();
        let excluded_peer = issue
            .mode
            .strip_prefix("#join=")
            .and_then(|s| iris_games::address::decode_join_token(s).ok())
            .map(|(peer, _)| peer);
        let link_base = issue
            .link
            .split(['?', '#'])
            .next()
            .filter(|s| !s.is_empty());
        if let Some(items) = data["activity"].as_array() {
            for item in items {
                if issue.sessions.len() >= 3 {
                    break;
                }
                if item["kind"].as_str() != Some("session") {
                    continue;
                }
                if item["expires"].as_u64().unwrap_or(0) <= now {
                    continue;
                }
                let Some(url) = item["url"].as_str() else {
                    continue;
                };
                if !url.starts_with("https://games.iris.to/") {
                    continue;
                }
                let title_match = item["title"]
                    .as_str()
                    .is_some_and(|t| t.eq_ignore_ascii_case(&issue.title));
                let link_match = link_base.is_some_and(|base| url.starts_with(base));
                if !title_match && !link_match {
                    continue;
                }
                let Ok(parsed) = iris_games::address::parse_invite(
                    url,
                    (!issue.link.is_empty()).then_some(issue.link.as_str()),
                ) else {
                    continue;
                };
                if !parsed.same_game {
                    continue;
                }
                if let Some(peer) = excluded_peer.as_deref()
                    && parsed
                        .token
                        .strip_prefix("#join=")
                        .and_then(|s| iris_games::address::decode_join_token(s).ok())
                        .is_some_and(|(candidate, _)| candidate == peer)
                {
                    continue;
                }
                let host = item["host"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Guest")
                    .to_owned();
                let host_pubkey = item["hostPubkey"]
                    .as_str()
                    .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                    .map(|s| s.to_ascii_lowercase());
                let host_badge = item["hostBadge"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let host_avatar = item["hostAvatar"]
                    .as_str()
                    .and_then(iris_games::net::roster::Avatar::from_png_base64)
                    .map(Arc::new);
                let detail = item["detail"].as_str().unwrap_or("Open").to_owned();
                issue.sessions.push(OpenSession {
                    host,
                    host_pubkey,
                    host_badge,
                    host_avatar,
                    detail,
                    token: parsed.token,
                });
            }
        }
        true
    }

    // Reload only the installed content that was already running. A different
    // package (even one with the same title) must go through the library.
    pub fn relaunch(&self, id: &str, mode: String) -> Result<Launch> {
        let package = open_installed(&self.root, id)?;
        Ok(Launch {
            package,
            mode,
            link: self.link(id),
        })
    }

    pub fn has_installed(&self, id: &str) -> bool {
        self.root.join(id).join("game.json").is_file() || builtin().is_ok_and(|pkg| pkg.id == id)
    }

    pub fn relaunch_installed(&self, id: &str, mode: String) -> Result<Launch> {
        if let Ok(pkg) = builtin()
            && pkg.id == id
        {
            return Ok(Launch {
                package: pkg,
                mode,
                link: String::new(),
            });
        }
        self.relaunch(id, mode)
    }

    pub fn issue_launch(&mut self, mode: String) -> Result<Option<Launch>> {
        let Some(issue) = self.issue.take() else {
            return Ok(None);
        };
        let package = if issue.id.is_empty() {
            builtin()?
        } else {
            let pkg = Package::open_installed(&self.root.join(&issue.id))?;
            ensure!(pkg.id == issue.id, "Installed game content has changed");
            pkg
        };
        Ok(Some(Launch {
            package,
            mode,
            link: issue.link,
        }))
    }

    fn prepare(&mut self, launch: Launch) -> Result<Option<Launch>> {
        if launch.mode.starts_with('#') {
            ensure!(
                launch.mode.starts_with("#join=") || launch.mode.starts_with("#world="),
                "This link is not a multiplayer invitation"
            );
            ensure!(
                launch.package.manifest.multiplayer,
                "This game is single player"
            );
            self.notice.clear();
            self.query.clear();
            self.invitation = Some(launch);
            return Ok(None);
        }
        Ok(Some(launch))
    }

    pub fn home(&mut self) -> Result<()> {
        self.cancel_load();
        self.options = false;
        self.lobby = None;
        self.invitation = None;
        self.issue = None;
        self.invite_prompt = None;
        self.clear_listing_sessions();
        self.notice.clear();
        let mut games = Vec::new();
        let demo = builtin()?;
        games.push(Item {
            title: demo.manifest.title,
            objective: demo.manifest.objective.clone(),
            detail: demo.manifest.objective,
            publisher: String::new(),
            version: String::new(),
            updated_at: 0,
            updated_label: None,
            path: String::new(),
            web_link: None,
            builtin: true,
            remote: false,
            can_host: false,
            cover: None,
            images: Vec::new(),
        });
        let mut shortcuts = HashMap::<String, usize>::new();
        if self.root.is_dir() {
            for entry in std::fs::read_dir(&self.root)?.flatten().take(512) {
                let name = entry.file_name();
                let id = name.to_string_lossy();
                if id != demo.id
                    && id.len() == 64
                    && id.bytes().all(|b| b.is_ascii_hexdigit())
                    && entry.file_type().is_ok_and(|t| t.is_dir())
                {
                    let link = self.link(&id);
                    if let Ok(item) = local_preview(&entry.path(), link) {
                        if let Some(key) = item
                            .web_link
                            .as_deref()
                            .and_then(iris_games::address::library_game_link)
                        {
                            if let Some(&i) = shortcuts.get(&key) {
                                if iris_games::game_watch::prefer_install(
                                    &self.root,
                                    &key,
                                    &item.path,
                                    &games[i].path,
                                ) {
                                    games[i] = item;
                                }
                                continue;
                            }
                            shortcuts.insert(key, games.len());
                        }
                        games.push(item);
                    }
                }
            }
        }
        games[1..].sort_by(|a, b| a.title.cmp(&b.title));
        self.push_entry(
            ViewKind::Library,
            "Library".into(),
            games,
            Vec::new(),
            Vec::new(),
            String::new(),
            true,
            false,
        );
        Ok(())
    }

    pub fn busy(&self) -> bool {
        self.pending.is_some() || self.files.is_some()
    }

    // Reading a folder may involve fetching assets, verifying a large module
    // and installing it. Only deliver results to the current request.
    fn open_files(
        &mut self,
        source: FileSource,
        mode: String,
        resolved_link: Option<String>,
    ) -> Result<Option<Launch>> {
        self.cancel_load();
        let root = self.root.clone();
        let importing = matches!(source, FileSource::Import(_));
        let control = app::LoadControl::new("Checking game files…", "Esc or Cancel to stop");
        control.set_fraction("Checking game files…", "Esc or Cancel to stop", 0.04);
        let worker = control.clone();
        let (tx, request) = mpsc::channel();
        std::thread::Builder::new()
            .name("games-files".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let result = match source {
                    FileSource::Import(path) => {
                        Package::open_for_library_with_progress(&path, &root, Some(&worker))
                            .and_then(|package| {
                                ensure!(!worker.is_cancelled(), "Cancelled");
                                package.install_with_progress(&root, Some(&worker))?;
                                Ok(package)
                            })
                    }
                    FileSource::Installed(id) => {
                        open_installed_with_progress(&root, &id, Some(&worker))
                    }
                    FileSource::LibraryGame { id, link } => {
                        app::library_update(&root, &id, &link, Some(worker.clone())).and_then(
                            |update| {
                                let selected = update
                                    .as_ref()
                                    .and_then(|data| data["id"].as_str())
                                    .unwrap_or(&id);
                                open_installed_with_progress(&root, selected, Some(&worker))
                            },
                        )
                    }
                };
                let _ = tx.send(result);
            })?;
        self.files = Some(PendingFiles {
            request,
            control,
            started: Instant::now(),
            mode,
            resolved_link,
            importing,
        });
        self.notice.clear();
        Ok(None)
    }

    pub fn loading_status(&self) -> Option<LoadingView> {
        if let Some(files) = &self.files {
            let progress = files.control.snapshot();
            return Some(LoadingView {
                title: if files.importing {
                    "Importing game…"
                } else {
                    "Opening game…"
                }
                .into(),
                stage: progress.stage.clone(),
                detail: progress.summary(),
                fraction: progress.fraction(),
                elapsed_secs: files.started.elapsed().as_secs_f32(),
            });
        }
        let pending = self.pending.as_ref()?;
        let snap = pending.control.snapshot();
        let stage = if snap.stage.is_empty() {
            "Connecting…".to_owned()
        } else {
            snap.stage.clone()
        };
        let title = if (pending.label == "Opening link…" || pending.label == "Joining session…")
            && (stage.starts_with("Loading ") || stage.starts_with("Installing "))
        {
            stage.clone()
        } else {
            pending.label.clone()
        };
        Some(LoadingView {
            title,
            stage,
            detail: snap.summary(),
            fraction: snap.fraction(),
            elapsed_secs: pending.started.elapsed().as_secs_f32(),
        })
    }

    pub fn cancel_load(&mut self) -> bool {
        if let Some(files) = self.files.take() {
            files.control.cancel();
            self.notice.clear();
            return true;
        }
        if let Some(pending) = self.pending.take() {
            pending.control.cancel();
            self.notice.clear();
            true
        } else {
            false
        }
    }

    pub fn select(&mut self, delta: isize) {
        let visible = self.visible_game_indices();
        if visible.is_empty() {
            return;
        }
        let pos = visible
            .iter()
            .position(|&i| i == self.selected)
            .unwrap_or(0);
        let next = (pos as isize + delta).rem_euclid(visible.len() as isize) as usize;
        self.selected = visible[next];
    }

    pub fn resolve(&mut self, text: String, host: bool) -> Result<()> {
        let trimmed = text.trim();
        let (label, target_view) = if trimmed.is_empty() {
            ("Loading Store…".into(), Some(ViewKind::Store))
        } else if trimmed == "#/activity" {
            (
                "Loading Activity…".into(),
                Some(ViewKind::Activity(String::new())),
            )
        } else if let Ok(parsed) = Address::parse(trimmed)
            && let Some(name) = parsed.name
        {
            let pretty: String = name
                .split('-')
                .filter(|s| !s.is_empty())
                .map(|w| {
                    let mut chars = w.chars();
                    match chars.next() {
                        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                        None => String::new(),
                    }
                })
                .collect::<Vec<_>>()
                .join(" ");
            (format!("Loading {pretty}…"), None)
        } else {
            ("Opening link…".into(), None)
        };
        self.resolve_labeled(text, host, label, None, target_view, false)
    }

    fn resolve_labeled(
        &mut self,
        text: String,
        host: bool,
        label: String,
        activity_section: Option<String>,
        target_view: Option<ViewKind>,
        replace_current: bool,
    ) -> Result<()> {
        let text = text.trim();
        ensure!(text.len() <= 1024, "Search is too long");
        let is_activity = text == "#/activity";
        // Literal title searches use the public games filter, never the entered text.
        let (address, search) = if is_activity {
            ("#/activity".to_owned(), String::new())
        } else if is_address(text) {
            Address::parse(text)?;
            (text.to_owned(), String::new())
        } else {
            (String::new(), text.to_lowercase())
        };
        if !host
            && !is_activity
            && !address.is_empty()
            && !address.ends_with("/play")
            && !address.contains('#')
            && let Some((view, title, games)) = self.cached_pages.get(&address).cloned()
        {
            self.cancel_load();
            self.notice.clear();
            self.query.clear();
            self.push_entry(
                view,
                title,
                games,
                Vec::new(),
                Vec::new(),
                String::new(),
                true,
                replace_current,
            );
            return Ok(());
        }
        self.cancel_load();
        let control = app::LoadControl::new(&label, "Connecting to relays & peers");
        control.set_fraction(&label, "Connecting to relays & peers", 0.04);
        let worker_control = control.clone();
        let root = self.root.clone();
        let req_address = address.clone();
        let (tx, request) = mpsc::channel();
        std::thread::Builder::new()
            .name("games-catalog".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let res =
                    app::resolve_with_progress(&req_address, &root, Some(worker_control.clone()))
                        .map(|data| {
                            let covers = if worker_control.is_cancelled() {
                                Vec::new()
                            } else {
                                decode_covers_off_thread(&data, Some(&worker_control))
                            };
                            ResolveReply { data, covers }
                        });
                let _ = tx.send(res);
            })?;
        self.pending = Some(Pending {
            request,
            control,
            label,
            started: Instant::now(),
            address,
            search,
            host,
            activity_section,
            target_view,
            replace_current,
        });
        self.notice.clear();
        if !is_activity {
            self.query.clear();
        }
        Ok(())
    }

    pub fn poll(&mut self) -> Result<Option<Launch>> {
        if let Some(files) = &self.files {
            let result = match files.request.try_recv() {
                Err(TryRecvError::Empty) => return Ok(None),
                Err(TryRecvError::Disconnected) => Err(anyhow::anyhow!("Game loading interrupted")),
                Ok(result) => result,
            };
            let files = self.files.take().unwrap();
            let package = result?;
            let link = if files.importing {
                self.home()?;
                String::new()
            } else if let Some(link) = files.resolved_link {
                if self.link(&package.id) != link {
                    self.remember(&package.id, &link)?;
                }
                // Keep the shortcut usable immediately, even if the next
                // launch is offline and the Library hasn't been rebuilt.
                let norm_link = iris_games::address::library_game_link(&link);
                if let Some(row) = self.games.iter_mut().find(|row| {
                    !row.remote
                        && row.path != package.id
                        && (row.web_link.as_ref() == Some(&link)
                            || norm_link.is_some()
                                && row
                                    .web_link
                                    .as_deref()
                                    .and_then(iris_games::address::library_game_link)
                                    == norm_link)
                }) {
                    row.path.clone_from(&package.id);
                    row.web_link = Some(link.clone());
                    row.title.clone_from(&package.manifest.title);
                    row.objective.clone_from(&package.manifest.objective);
                    row.detail.clone_from(&package.manifest.objective);
                    row.can_host = package.manifest.multiplayer;
                }
                link
            } else {
                self.link(&package.id)
            };
            return self.prepare(Launch {
                package,
                mode: files.mode,
                link,
            });
        }
        let Some(pending) = self.pending.as_ref() else {
            return Ok(None);
        };
        let reply = match pending.request.try_recv() {
            Err(TryRecvError::Empty) => return Ok(None),
            Err(TryRecvError::Disconnected) => Err(anyhow::anyhow!("Game request interrupted")),
            Ok(data) => data,
        };
        let pending = self.pending.take().unwrap();
        let ResolveReply { data, mut covers } = reply?;
        if let Some(id) = data["id"].as_str() {
            ensure!(
                id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()),
                "Invalid game id"
            );
            let mode = match data["session"].as_str() {
                Some(s) if s.starts_with("#join=") || s.starts_with("#world=") => s,
                Some(_) => bail!("Unsupported game invitation"),
                None if pending.host => "host",
                None => "",
            }
            .to_owned();
            let link = data["link"].as_str().unwrap_or_default().to_owned();
            ensure!(shareable(&link), "Expected a canonical game link");
            return self.open_files(FileSource::Installed(id.into()), mode, Some(link));
        }
        if data["activity"].is_array() {
            let items = parse_activity_items(&data);
            self.cached_activity = Some(items.clone());
            let section = pending.activity_section.unwrap_or_default();
            let title = match section.as_str() {
                "session" => "Open sessions",
                "live" => "Live streams",
                _ => "Activity",
            }
            .to_owned();
            self.push_entry(
                ViewKind::Activity(section),
                title,
                Vec::new(),
                items,
                Vec::new(),
                String::new(),
                true,
                pending.replace_current,
            );
            return Ok(None);
        }
        let page_path = data["path"].as_str().unwrap_or_default().to_owned();
        let single_listing = page_path.contains('/');
        let (next_view, title, games, featured) =
            Self::build_browse_page(&data, &mut covers, &pending.search)?;
        if pending.search.is_empty() && page_path.is_empty() {
            self.cached_explore = Some((title.clone(), games.clone(), featured.clone()));
        } else if !pending.address.is_empty()
            && !pending.address.ends_with("/play")
            && !pending.address.contains('#')
        {
            if self.cached_pages.len() >= 40 {
                self.cached_pages.clear();
            }
            self.cached_pages.insert(
                pending.address,
                (next_view.clone(), title.clone(), games.clone()),
            );
        }
        let listing_meta = if single_listing {
            games.first().map(|g| (g.path.clone(), g.title.clone()))
        } else {
            None
        };
        self.push_entry(
            next_view,
            title,
            games,
            Vec::new(),
            featured,
            pending.search,
            !pending.replace_current,
            pending.replace_current,
        );
        if let Some((path, title)) = listing_meta {
            self.start_listing_sessions(&path, &title);
        } else {
            self.clear_listing_sessions();
        }
        Ok(None)
    }

    pub fn play(&mut self, index: usize, mode: &str) -> Result<Option<Launch>> {
        let Some(item) = self.games.get(index).cloned() else {
            bail!("Choose a game")
        };
        self.selected = index;
        if item.remote {
            ensure!(
                mode.is_empty() || mode == "host",
                "Choose the installed game first"
            );
            self.resolve_labeled(
                format!("{}/play", item.path),
                mode == "host",
                format!("Loading {}…", item.title),
                None,
                None,
                false,
            )?;
            return Ok(None);
        }
        if item.path.is_empty() {
            self.cancel_load();
            let package = builtin()?;
            let link = self.link(&package.id);
            return self.prepare(Launch {
                package,
                mode: mode.into(),
                link,
            });
        }
        // A direct invitation may require the exact installed build.
        if matches!(mode, "" | "solo" | "host")
            && let Some(link) = item
                .web_link
                .as_deref()
                .and_then(iris_games::address::library_game_link)
        {
            return self.open_files(
                FileSource::LibraryGame {
                    id: item.path,
                    link: link.clone(),
                },
                mode.into(),
                Some(link),
            );
        }
        self.open_files(FileSource::Installed(item.path), mode.into(), None)
    }

    pub fn import(&mut self, path: &Path) -> Result<Option<Launch>> {
        self.open_files(FileSource::Import(path.into()), String::new(), None)
    }
}

fn open_installed(root: &Path, id: &str) -> Result<Package> {
    open_installed_with_progress(root, id, None)
}

fn open_installed_with_progress(
    root: &Path,
    id: &str,
    control: Option<&app::LoadControl>,
) -> Result<Package> {
    ensure!(
        id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()),
        "Invalid game id"
    );
    let package = Package::open_installed_with_progress(&root.join(id), control)?;
    ensure!(package.id == id, "Installed game content has changed");
    Ok(package)
}

#[cfg(test)]
fn make_pending(
    request: Receiver<Result<ResolveReply>>,
    address: String,
    search: String,
    host: bool,
) -> Pending {
    Pending {
        request,
        control: app::LoadControl::new("Loading…", ""),
        label: "Loading…".into(),
        started: Instant::now(),
        address,
        search,
        host,
        activity_section: None,
        target_view: None,
        replace_current: false,
    }
}

#[test]
fn resolved_invite_requires_join_and_never_saves_the_secret() -> Result<()> {
    use serde_json::json;
    let temp = tempfile::tempdir()?;
    let mut lib = Library::new(temp.path().join("library"), true)?;
    let package = Package::from_files(
        [
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"Test","objective":"Join","multiplayer":true}"#
                    .to_vec(),
            ),
            ("game.wasm".into(), b"\0asm\x01\0\0\0".to_vec()),
        ]
        .into(),
    )?;
    package.install(&lib.root)?;
    let link = "https://games.iris.to/#/nhash1qqs2n2qtfmv9rm9qr389pnthsn4xmwajw6y56hd8zmg5sf3zll4vt3g9yyqngfg9t0ytv5z6ttz9tznq8grp4v487tvhn3l3lkc45ehu7y398pgtaekvn";
    let clean_link = "https://games.iris.to/npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/quake/play";
    let session = format!(
        "#join={}",
        iris_games::address::encode_join_token(&format!("02{}", "ab".repeat(32)), &"cd".repeat(24))
            .unwrap()
    );
    assert!(shareable(clean_link));
    assert!(!shareable(&format!("{clean_link}{session}")));
    let (tx, request) = mpsc::channel();
    tx.send(Ok(ResolveReply {
        data: json!({"id":package.id,"link":link,"session":session}),
        covers: Vec::new(),
    }))?;
    lib.pending = Some(make_pending(request, String::new(), String::new(), false));
    assert!(lib.poll()?.is_none());
    assert!(lib.busy());
    assert!(wait_for_files(&mut lib)?.is_none());
    assert_eq!(lib.invitation(), Some("Test"));
    assert_eq!(lib.link(&package.id), link);
    assert!(!shareable(&format!("{link}?{}", &session[1..])));
    // Legacy saved links normalize cleanly on read.
    std::fs::write(
        lib.root.with_file_name("links").join(&package.id),
        "https://games.iris.to/#/npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/quake/play?nhash=nhash1qqs2n2qtfmv9rm9qr389pnthsn4xmwajw6y56hd8zmg5sf3zll4vt3g9yyqngfg9t0ytv5z6ttz9tznq8grp4v487tvhn3l3lkc45ehu7y398pgtaekvn",
    )?;
    assert_eq!(lib.link(&package.id), clean_link);
    std::fs::write(lib.root.with_file_name("links").join(&package.id), link)?;
    assert_eq!(lib.join().unwrap().mode, session);
    assert!(lib.join().is_none());
    assert!(lib.play(1, &session).is_err());
    lib.home()?;
    assert!(lib.play(1, &session)?.is_none());
    lib.home()?;
    assert!(lib.join().is_none());
    for mode in ["host", "#save=bad", ""] {
        let (tx, request) = mpsc::channel();
        tx.send(Ok(ResolveReply {
            data: json!({"id":package.id,"link":link,"session":mode}),
            covers: Vec::new(),
        }))?;
        lib.pending = Some(make_pending(request, String::new(), String::new(), false));
        assert!(lib.poll().is_err());
        assert!(lib.join().is_none());
    }
    Ok(())
}

#[test]
fn history_back_and_forward_preserve_views_and_selection() -> Result<()> {
    use serde_json::json;
    let temp = tempfile::tempdir()?;
    let mut lib = Library::new(temp.path().join("library"), true)?;
    assert!(!lib.can_go_back());
    assert!(!lib.can_go_forward());

    let (tx, request) = mpsc::channel();
    tx.send(Ok(ResolveReply {
        data: json!({
            "title": "Store",
            "path": "",
            "featured": [0, 2],
            "games": [
                {"title": "Alpha", "publisher": "Pub", "objective": "A", "path": "npub1a/alpha", "version": "1.0.0"},
                {"title": "Beta", "publisher": "Pub", "objective": "B", "path": "npub1a/beta", "version": "1.0.0"},
                {"title": "Gamma", "publisher": "Pub", "objective": "C", "path": "npub1a/gamma", "version": "1.0.0"}
            ]
        }),
        covers: Vec::new(),
    }))?;
    lib.pending = Some(make_pending(request, String::new(), String::new(), false));
    assert!(lib.poll()?.is_none());
    assert_eq!(lib.view, ViewKind::Store);
    assert_eq!(lib.title, "Store");
    assert_eq!(lib.games.len(), 3);
    assert_eq!(lib.featured, vec![0, 2]);
    assert_eq!(
        lib.current_featured()
            .map(|(i, item)| (i, item.title.as_str())),
        Some((0, "Alpha"))
    );
    lib.step_featured(1);
    assert_eq!(
        lib.current_featured()
            .map(|(i, item)| (i, item.title.as_str())),
        Some((2, "Gamma"))
    );
    lib.step_featured(-1);
    assert_eq!(
        lib.current_featured()
            .map(|(i, item)| (i, item.title.as_str())),
        Some((0, "Alpha"))
    );
    lib.selected = 2;
    lib.scroll_y = 140.0;
    assert!(lib.can_go_back());
    assert!(!lib.can_go_forward());

    // Navigating to a publisher page pushes a new entry while remembering Store selection = 2 & scroll = 140.
    let (tx2, request2) = mpsc::channel();
    tx2.send(Ok(ResolveReply {
        data: json!({
            "title": "Pub",
            "path": "npub1a",
            "games": [
                {"title": "Alpha", "publisher": "Pub", "objective": "A", "path": "npub1a/alpha", "version": "1.0.0"}
            ]
        }),
        covers: Vec::new(),
    }))?;
    lib.pending = Some(make_pending(
        request2,
        "npub1a".into(),
        String::new(),
        false,
    ));
    assert!(lib.poll()?.is_none());
    assert_eq!(lib.view, ViewKind::Publisher("npub1a".into()));
    assert_eq!(lib.title, "Pub");
    assert_eq!(lib.selected, 0);

    // Back restores Store with all 3 items, selection = 2, and scroll = 140.
    assert!(lib.go_back());
    assert_eq!(lib.view, ViewKind::Store);
    assert_eq!(lib.title, "Store");
    assert_eq!(lib.games.len(), 3);
    assert_eq!(lib.selected, 2);
    assert_eq!(lib.scroll_y, 140.0);
    assert!(lib.can_go_forward());

    // Back again restores Library; Forward returns to Store at selection = 2.
    assert!(lib.go_back());
    assert_eq!(lib.view, ViewKind::Library);
    assert_eq!(lib.title, "Library");
    assert!(!lib.can_go_back());
    assert!(lib.go_forward());
    assert_eq!(lib.title, "Store");
    assert_eq!(lib.selected, 2);
    assert!(lib.go_forward());
    assert_eq!(lib.title, "Pub");
    assert!(!lib.can_go_forward());

    // Live listing updates refresh visited item pages, cached store, and history.
    assert!(lib.go_back());
    assert_eq!(lib.view, ViewKind::Store);
    lib.open_listing(0);
    assert_eq!(lib.view, ViewKind::Listing("npub1a/alpha".into()));
    assert_eq!(lib.games[0].version, "1.0.0");
    let fresh = iris_games::game_watch::ListingUpdate {
        images: None,
        path: "npub1a/alpha".into(),
        removed: false,
        title: "Alpha Fresh".into(),
        objective: "Updated A".into(),
        version: "1.2.0".into(),
        updated_at: now_unix_sec(),
        head_id: "aa".repeat(32),
        release_id: "bb".repeat(32),
        payload: "htree://nhash1fresh".into(),
    };
    assert!(lib.apply_listing_update(&fresh));
    assert_eq!(lib.title, "Alpha Fresh");
    assert_eq!(lib.games[0].version, "1.2.0");
    assert!(lib.games[0].detail.contains("v1.2.0"));
    assert!(lib.go_back());
    assert_eq!(lib.games[0].version, "1.2.0");
    assert_eq!(lib.games[0].title, "Alpha Fresh");
    lib.open_listing(0);
    assert_eq!(lib.games[0].version, "1.2.0");
    Ok(())
}

#[test]
fn listing_detail_activity_filtering_and_cancel_load_work() -> Result<()> {
    use serde_json::json;
    let temp = tempfile::tempdir()?;
    let mut lib = Library::new(temp.path().join("library"), true)?;
    let now = now_unix_sec();

    // Seed an activity reply and verify Open sessions / Live / Activity filtering.
    let (tx, request) = mpsc::channel();
    tx.send(Ok(ResolveReply {
        data: json!({
            "activity": [
                {
                    "kind": "session",
                    "title": "Liero",
                    "detail": "2 / 8 players · Open",
                    "url": "https://games.iris.to/npub1pub/liero/play#join=abc",
                    "expires": now + 600,
                    "host": "Alice",
                    "hostPubkey": "ab".repeat(32),
                    "hostBadge": "Verified",
                    "access": "Open",
                    "players": 2,
                    "maxPlayers": 8
                },
                {
                    "kind": "stream",
                    "title": "Red Alert",
                    "detail": "Live match",
                    "url": "https://games.iris.to/#watch=abc",
                    "expires": now + 600
                },
                {
                    "kind": "session",
                    "title": "Expired",
                    "detail": "Old",
                    "url": "https://games.iris.to/npub1pub/old/play#join=xyz",
                    "expires": now.saturating_sub(10)
                }
            ]
        }),
        covers: Vec::new(),
    }))?;
    let mut pending = make_pending(request, "#/activity".into(), String::new(), false);
    pending.activity_section = Some("session".into());
    lib.pending = Some(pending);
    assert!(lib.loading_status().is_some());
    assert!(lib.poll()?.is_none());
    assert_eq!(lib.view, ViewKind::Activity("session".into()));
    assert_eq!(lib.heading(), "Open sessions");
    assert_eq!(lib.visible_activity_indices(now), vec![0]);

    assert!(lib.is_session_host(&"ab".repeat(32), now));
    assert!(!lib.is_session_host(&"ab".repeat(32), now + 600));
    assert!(!lib.is_session_host(&"cd".repeat(32), now));

    // Switching to Live uses cached activity immediately.
    lib.open_activity("live", false)?;
    assert_eq!(lib.view, ViewKind::Activity("live".into()));
    assert_eq!(lib.heading(), "Live streams");
    assert_eq!(lib.visible_activity_indices(now), vec![1]);

    // Cancel clears an active load and marks its LoadControl cancelled.
    let (_tx_hold, rx_hold) = mpsc::channel();
    let p = make_pending(rx_hold, String::new(), String::new(), false);
    let ctrl = p.control.clone();
    lib.pending = Some(p);
    assert!(lib.busy());
    assert!(lib.cancel_load());
    assert!(!lib.busy());
    assert!(ctrl.is_cancelled());
    Ok(())
}

#[test]
fn formats_listing_updated_dates_cleanly() {
    let now = 1_797_508_800; // 2026-12-17T12:00:00Z
    assert_eq!(format_updated_date(0, now), None);
    assert_eq!(
        format_updated_date(now, now).as_deref(),
        Some("Updated just now")
    );
    assert_eq!(
        format_updated_date(now + 120, now).as_deref(),
        Some("Updated just now")
    );
    assert_eq!(
        format_updated_date(now - 300, now).as_deref(),
        Some("Updated 5m ago")
    );
    assert_eq!(
        format_updated_date(now - 7_200, now).as_deref(),
        Some("Updated 2h ago")
    );
    assert_eq!(
        format_updated_date(now - 86_400 * 3, now).as_deref(),
        Some("Updated 3d ago")
    );
    assert_eq!(
        format_updated_date(now - 86_400 * 14, now).as_deref(),
        Some("Updated Dec 3")
    );
    assert_eq!(
        format_updated_date(1_760_529_600, now).as_deref(),
        Some("Updated Oct 15, 2025")
    );
}

#[cfg(test)]
fn wait_for_files(lib: &mut Library) -> Result<Option<Launch>> {
    let now = Instant::now();
    while lib.busy() {
        if let Some(launch) = lib.poll()? {
            return Ok(Some(launch));
        }
        ensure!(now.elapsed().as_secs() < 10, "Game loading timed out");
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    Ok(None)
}

#[test]
fn library_groups_store_releases_by_game_but_keeps_local_copies() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut lib = Library::new(dir.path().join("library"), true)?;
    let link = "https://games.iris.to/npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/iris-worlds/play";
    let other = link.replace("iris-worlds", "another");
    let mut ids = Vec::new();
    for (i, address) in [Some(link), Some(link), Some(&other), None, None]
        .into_iter()
        .enumerate()
    {
        let package = Package::from_files(
            [
                (
                    "game.json".into(),
                    format!(
                        r#"{{"engine":"wasm-v1","title":"Same title","objective":"Build {i}"}}"#
                    )
                    .into_bytes(),
                ),
                ("game.wasm".into(), b"\0asm\x01\0\0\0".to_vec()),
            ]
            .into(),
        )?;
        package.install(&lib.root)?;
        if let Some(address) = address {
            lib.remember(&package.id, address)?;
        }
        ids.push(package.id);
    }
    lib.home()?;
    assert_eq!(
        lib.games.len(),
        5,
        "one built-in, two games, two local imports"
    );
    assert_eq!(
        lib.games
            .iter()
            .filter(|g| g.web_link.as_deref() == Some(link))
            .count(),
        1
    );
    assert!(ids.iter().all(|id| lib.root.join(id).is_dir()));
    Ok(())
}

#[test]
fn import_large_manifest_and_cancel_reopen() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let folder = dir.path().join("game");
    std::fs::create_dir(&folder)?;
    let mut json = br#"{"engine":"wasm-v1","title":"Test","objective":"Play"}"#.to_vec();
    json.resize(8192, b' ');
    std::fs::write(folder.join("game.json"), json)?;
    std::fs::write(folder.join("game.wasm"), b"\0asm\x01\0\0\0")?;
    let mut lib = Library::new(dir.path().join("library"), true)?;
    assert!(lib.import(&folder)?.is_none());
    let status = lib.loading_status().context("missing loading status")?;
    assert!(
        status.fraction.is_some(),
        "file open/import should expose determinate progress, got {status:?}"
    );
    let imported = wait_for_files(&mut lib)?.context("missing import")?;
    assert_eq!(lib.games[1].path, imported.package.id);
    assert!(lib.play(1, "")?.is_none());
    assert!(lib.cancel_load());
    assert!(!lib.busy());
    assert!(lib.poll()?.is_none());
    assert!(lib.play(1, "solo")?.is_none());
    let reopened = wait_for_files(&mut lib)?.context("missing launch")?;
    assert_eq!(reopened.package.id, imported.package.id);
    assert_eq!(reopened.mode, "solo");
    Ok(())
}

#[test]
fn open_session_matches_installed_elected_game_offline() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let folder = dir.path().join("planet-b");
    std::fs::create_dir(&folder)?;
    std::fs::write(
        folder.join("game.json"),
        br#"{"engine":"wasm-v1","title":"Planet B","objective":"Explore","multiplayer":true,"netMode":"elected","maxPlayers":64}"#,
    )?;
    std::fs::write(folder.join("game.wasm"), b"\0asm\x01\0\0\0")?;
    let mut lib = Library::new(dir.path().join("library"), true)?;
    assert!(lib.import(&folder)?.is_none());
    let imported = wait_for_files(&mut lib)?.context("missing import")?;
    let link = "https://games.iris.to/npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/planet-b/play";
    lib.remember(&imported.package.id, link)?;
    let token =
        "#join=AhERERERERERERERERERERERERERERERERERERERERERIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIi";
    assert!(lib.open_session_link(&format!("{link}{token}"))?.is_none());
    let invite = lib
        .join()
        .context("expected offline join invitation for elected game")?;
    assert_eq!(invite.package.id, imported.package.id);
    assert_eq!(invite.mode, token);
    Ok(())
}

#[test]
fn open_store_and_background_refresh_keep_view_visible_without_loading_screen() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut lib = Library::new(dir.path().join("library"), true)?;
    let cover = CoverImage {
        key: "cached-cover".into(),
        width: 2,
        height: 2,
        rgba: Arc::new(vec![255; 16]),
    };
    let initial = Item {
        title: "Planet B".into(),
        objective: "Explore".into(),
        detail: "Iris Games  ·  Explore".into(),
        publisher: "Iris Games".into(),
        version: "1.0.0".into(),
        updated_at: 100,
        updated_label: None,
        path: "npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/planet-b".into(),
        web_link: Some(
            "https://games.iris.to/npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/planet-b"
                .into(),
        ),
        builtin: false,
        remote: true,
        can_host: false,
        cover: Some(cover),
        images: vec!["https://cdn.iris.to/aa.png".into()],
    };
    lib.cached_explore = Some(("Store".into(), vec![initial.clone()], vec![0]));
    lib.open_store(false, false)?;
    assert!(!lib.busy());
    assert_eq!(lib.view, ViewKind::Store);
    assert_eq!(lib.games.len(), 1);
    lib.scroll_y = 240.0;

    // Manual refresh keeps Store visible without entering busy/loading state.
    lib.open_store(true, false)?;
    assert!(!lib.busy());
    assert_eq!(lib.view, ViewKind::Store);

    // Background refresh updates listing metadata while preserving scroll position & cached cover.
    let (tx, rx) = mpsc::channel();
    lib.store_refresh_rx = Some(rx);
    assert!(lib.background_refreshing());
    tx.send(Ok(ResolveReply {
        data: serde_json::json!({
            "title": "Store",
            "path": "",
            "featured": [0],
            "games": [{
                "title": "Planet B",
                "objective": "Explore further",
                "publisher": "Iris Games",
                "path": initial.path,
                "version": "1.1.0",
                "updatedAt": 200,
                "images": ["https://cdn.iris.to/aa.png"]
            }]
        }),
        covers: vec![None],
    }))?;
    assert!(lib.poll_background_refresh());
    assert!(!lib.background_refreshing());
    assert!(!lib.busy());
    assert_eq!(lib.games[0].version, "1.1.0");
    assert!(lib.games[0].cover.is_some(), "cached cover must be preserved when refresh omits it");
    assert_eq!(lib.scroll_y, 240.0, "background refresh must not jump scroll position");
    Ok(())
}
