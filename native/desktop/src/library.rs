use anyhow::{Context, Result, bail, ensure};
use iris_games::{address::Address, app, package::Package};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    sync::mpsc::{self, Receiver, TryRecvError},
};

#[derive(Clone)]
pub struct Item {
    pub title: String,
    pub detail: String,
    pub path: String,
    pub can_host: bool,
    pub remote: bool,
}

#[derive(Clone)]
struct NavEntry {
    title: String,
    games: Vec<Item>,
    featured: Vec<usize>,
    featured_index: usize,
    query: String,
    selected: usize,
}

pub struct Launch {
    pub package: Package,
    pub mode: String,
    pub link: String,
}

pub struct OpenSession {
    pub host: String,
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

struct Pending {
    request: Receiver<Result<Value>>,
    address: String,
    search: String,
    host: bool,
}

pub struct Library {
    pub settings: iris_games::settings::Settings,
    pub updater: iris_games::updater::AppUpdater,
    pub update_view: iris_games::updater::UpdateView,
    pub options: bool,
    pub privacy: bool,
    pub lobby: Option<iris_games::lobby::Lobby>,
    pub draft: String,
    root: PathBuf,
    pub title: String,
    pub query: String,
    pub notice: String,
    pub games: Vec<Item>,
    pub featured: Vec<usize>,
    pub featured_index: usize,
    pub selected: usize,
    pending: Option<Pending>,
    invitation: Option<Launch>,
    pub issue: Option<SessionIssue>,
    history: Vec<NavEntry>,
    history_index: usize,
    cached_explore: Option<(String, Vec<Item>, Vec<usize>)>,
    cached_pages: HashMap<String, (String, Vec<Item>)>,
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

fn local_preview(folder: &Path) -> Result<Item> {
    let path = folder.join("game.json");
    ensure!(
        path.symlink_metadata()?.is_file(),
        "Expected a regular file"
    );
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(4097)
        .read_to_end(&mut bytes)?;
    let spec = iris_games::package::manifest(&bytes)?;
    Ok(Item {
        title: spec.title,
        detail: spec.objective,
        can_host: spec.multiplayer,
        path: folder.file_name().unwrap().to_string_lossy().into(),
        remote: false,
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

pub fn is_address(text: &str) -> bool {
    text.is_empty()
        || text.starts_with("npub1")
        || text.starts_with("nhash1")
        || text.contains('/')
        || text.starts_with(['#', '?'])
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
            privacy: false,
            lobby: None,
            draft: String::new(),
            root,
            title: String::new(),
            query: String::new(),
            notice: String::new(),
            games: vec![],
            featured: vec![],
            featured_index: 0,
            selected: 0,
            pending: None,
            invitation: None,
            issue: None,
            history: Vec::new(),
            history_index: 0,
            cached_explore: None,
            cached_pages: HashMap::new(),
        };
        this.home()?;
        Ok(this)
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
            entry.title.clone_from(&self.title);
            entry.games.clone_from(&self.games);
            entry.featured.clone_from(&self.featured);
            entry.featured_index = self.featured_index;
            entry.query.clone_from(&self.query);
            entry.selected = self.selected;
        }
    }

    fn push_entry(&mut self, title: String, games: Vec<Item>, featured: Vec<usize>, query: String) {
        self.save_current_entry();
        if let Some(current) = self.history.get_mut(self.history_index)
            && current.title == title
            && current.query == query
            && current.games.len() == games.len()
            && current
                .games
                .iter()
                .zip(&games)
                .all(|(a, b)| a.path == b.path && a.remote == b.remote)
        {
            self.title = title;
            self.games = games;
            self.featured = featured;
            self.featured_index = self
                .featured_index
                .min(self.featured.len().saturating_sub(1));
            self.query = query;
            self.selected = self.selected.min(self.games.len().saturating_sub(1));
            self.save_current_entry();
            return;
        }
        if !self.history.is_empty() && self.history_index + 1 < self.history.len() {
            self.history.truncate(self.history_index + 1);
        }
        let entry = NavEntry {
            title: title.clone(),
            games: games.clone(),
            featured: featured.clone(),
            featured_index: 0,
            query: query.clone(),
            selected: 0,
        };
        self.history.push(entry);
        if self.history.len() > 40 {
            let overflow = self.history.len() - 40;
            self.history.drain(..overflow);
        }
        self.history_index = self.history.len() - 1;
        self.title = title;
        self.games = games;
        self.featured = featured;
        self.featured_index = 0;
        self.query = query;
        self.selected = 0;
    }

    fn apply_history_index(&mut self, next: usize) -> bool {
        let Some(entry) = self.history.get(next).cloned() else {
            return false;
        };
        self.save_current_entry();
        self.pending = None;
        self.invitation = None;
        self.issue = None;
        self.notice.clear();
        self.history_index = next;
        self.title = entry.title;
        self.games = entry.games;
        self.featured = entry.featured;
        self.featured_index = entry
            .featured_index
            .min(self.featured.len().saturating_sub(1));
        self.query = entry.query;
        self.selected = entry.selected.min(self.games.len().saturating_sub(1));
        true
    }

    pub fn current_featured(&self) -> Option<(usize, &Item)> {
        if self.busy() || !self.query.is_empty() || self.featured.is_empty() {
            return None;
        }
        let pos = self.featured_index % self.featured.len();
        let game_idx = *self.featured.get(pos)?;
        Some((game_idx, self.games.get(game_idx)?))
    }

    pub fn step_featured(&mut self, delta: isize) {
        let count = self.featured.len();
        if count > 1 {
            self.featured_index = (self.featured_index as isize + delta).rem_euclid(count as isize) as usize;
        }
    }

    pub fn go_back(&mut self) -> bool {
        self.can_go_back() && self.apply_history_index(self.history_index - 1)
    }

    pub fn go_forward(&mut self) -> bool {
        self.can_go_forward() && self.apply_history_index(self.history_index + 1)
    }

    pub fn open_explore(&mut self, refresh: bool) -> Result<()> {
        if !refresh && let Some((title, games, featured)) = self.cached_explore.clone() {
            self.invitation = None;
            self.issue = None;
            self.notice.clear();
            self.push_entry(title, games, featured, String::new());
            return Ok(());
        }
        self.resolve(String::new(), false)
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
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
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
                let mut host = item["host"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Guest")
                    .to_owned();
                if item["hostBadge"].is_string() {
                    host.push_str(" ✓");
                }
                let detail = item["detail"].as_str().unwrap_or("Open").to_owned();
                issue.sessions.push(OpenSession {
                    host,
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
        let package = Package::open_installed(&self.root.join(id))?;
        ensure!(package.id == id, "Installed game content has changed");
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
        self.invitation = None;
        self.issue = None;
        self.notice.clear();
        let mut games = Vec::new();
        let demo = builtin()?;
        games.push(Item {
            title: demo.manifest.title,
            detail: demo.manifest.objective,
            path: String::new(),
            remote: false,
            can_host: false,
        });
        if self.root.is_dir() {
            for entry in std::fs::read_dir(&self.root)?.flatten().take(512) {
                let name = entry.file_name();
                let id = name.to_string_lossy();
                if id != demo.id
                    && id.len() == 64
                    && id.bytes().all(|b| b.is_ascii_hexdigit())
                    && entry.file_type().is_ok_and(|t| t.is_dir())
                    && let Ok(item) = local_preview(&entry.path())
                {
                    games.push(item);
                }
            }
        }
        games[1..].sort_by(|a, b| a.title.cmp(&b.title));
        self.push_entry("Library".into(), games, Vec::new(), String::new());
        Ok(())
    }

    pub fn busy(&self) -> bool {
        self.pending.is_some()
    }

    pub fn select(&mut self, delta: isize) {
        let n = self.games.len();
        if n > 0 {
            self.selected = (self.selected as isize + delta).rem_euclid(n as isize) as usize;
        }
    }

    pub fn resolve(&mut self, text: String, host: bool) -> Result<()> {
        ensure!(!self.busy(), "Already loading");
        let text = text.trim();
        ensure!(text.len() <= 1024, "Search is too long");
        // Literal title searches use the public games filter, never the entered text.
        let (address, search) = if is_address(text) {
            Address::parse(text)?;
            (text.to_owned(), String::new())
        } else {
            (String::new(), text.to_lowercase())
        };
        if !host
            && !address.is_empty()
            && !address.ends_with("/play")
            && !address.contains('#')
            && let Some((title, games)) = self.cached_pages.get(&address).cloned()
        {
            self.notice.clear();
            self.query.clear();
            self.push_entry(title, games, Vec::new(), String::new());
            return Ok(());
        }
        let root = self.root.clone();
        let req_address = address.clone();
        let (tx, request) = mpsc::channel();
        std::thread::Builder::new()
            .name("games-catalog".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let _ = tx.send(app::resolve(&req_address, &root));
            })?;
        self.pending = Some(Pending {
            request,
            address,
            search,
            host,
        });
        self.notice.clear();
        self.query.clear();
        Ok(())
    }

    pub fn poll(&mut self) -> Result<Option<Launch>> {
        let Some(pending) = self.pending.as_ref() else {
            return Ok(None);
        };
        let reply = match pending.request.try_recv() {
            Err(TryRecvError::Empty) => return Ok(None),
            Err(TryRecvError::Disconnected) => Err(anyhow::anyhow!("Game request interrupted")),
            Ok(data) => data,
        };
        let pending = self.pending.take().unwrap();
        let data = reply?;
        if let Some(id) = data["id"].as_str() {
            ensure!(
                id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()),
                "Invalid game id"
            );
            let package = Package::open_installed(&self.root.join(id))?;
            ensure!(package.id == id, "Game has changed");
            let mode = match data["session"].as_str() {
                Some(s) if s.starts_with("#join=") || s.starts_with("#world=") => s,
                Some(_) => bail!("Unsupported game invitation"),
                None if pending.host => "host",
                None => "",
            }
            .to_owned();
            let link = data["link"].as_str().unwrap_or_default().to_owned();
            self.remember(id, &link)?;
            return self.prepare(Launch {
                package,
                mode,
                link,
            });
        }
        let title = data["title"].as_str().unwrap_or("Explore").to_owned();
        let single_listing = data["path"].as_str().is_some_and(|p| p.contains('/'));
        let now_sec = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let mut games = Vec::new();
        for row in data["games"].as_array().context("Missing game list")? {
            let item_title = row["title"].as_str().unwrap_or_default();
            if !item_title.to_lowercase().contains(&pending.search) {
                continue;
            }
            let path = row["path"].as_str().context("Invalid game address")?;
            let author = row["publisher"].as_str().unwrap_or("Publisher");
            let objective = row["objective"].as_str().unwrap_or_default();
            let mut parts: Vec<String> = vec![author.to_string()];
            if single_listing {
                if let Some(version) = row["version"].as_str().filter(|v| !v.is_empty()) {
                    parts.push(format!("v{version}"));
                }
                if let Some(updated) = row["updatedAt"]
                    .as_u64()
                    .and_then(|ts| format_updated_date(ts, now_sec))
                {
                    parts.push(updated);
                }
            }
            if !objective.is_empty() {
                parts.push(objective.to_string());
            }
            games.push(Item {
                title: item_title.into(),
                detail: parts.join("  ·  "),
                path: path.to_owned(),
                remote: true,
                can_host: false,
            });
        }
        let featured: Vec<usize> = if pending.search.is_empty()
            && data["path"].as_str().unwrap_or_default().is_empty()
        {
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
        if pending.search.is_empty() && data["path"].as_str().unwrap_or_default().is_empty() {
            self.cached_explore = Some((title.clone(), games.clone(), featured.clone()));
        } else if !pending.address.is_empty()
            && !pending.address.ends_with("/play")
            && !pending.address.contains('#')
        {
            if self.cached_pages.len() >= 40 {
                self.cached_pages.clear();
            }
            self.cached_pages
                .insert(pending.address, (title.clone(), games.clone()));
        }
        self.push_entry(title, games, featured, pending.search);
        Ok(None)
    }

    pub fn play(&mut self, index: usize, mode: &str) -> Result<Option<Launch>> {
        if self.busy() {
            return Ok(None);
        }
        let Some(item) = self.games.get(index) else {
            bail!("Choose a game")
        };
        self.selected = index;
        if item.remote {
            ensure!(
                mode.is_empty() || mode == "host",
                "Choose the installed game first"
            );
            self.resolve(format!("{}/play", item.path), mode == "host")?;
            return Ok(None);
        }
        let package = if item.path.is_empty() {
            builtin()?
        } else {
            let pkg = Package::open_installed(&self.root.join(&item.path))?;
            ensure!(pkg.id == item.path, "Installed game content has changed");
            pkg
        };
        let link = self.link(&package.id);
        self.prepare(Launch {
            package,
            mode: mode.into(),
            link,
        })
    }

    pub fn import(&mut self, path: &Path) -> Result<Launch> {
        ensure!(!self.busy(), "Already loading");
        let package = Package::open_for_library(path, &self.root)?;
        package.install(&self.root)?;
        self.home()?;
        Ok(Launch {
            package,
            mode: String::new(),
            link: String::new(),
        })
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
    tx.send(Ok(json!({"id":package.id,"link":link,"session":session})))?;
    lib.pending = Some(Pending {
        request,
        address: String::new(),
        search: String::new(),
        host: false,
    });
    assert!(lib.poll()?.is_none());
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
        tx.send(Ok(json!({"id":package.id,"link":link,"session":mode})))?;
        lib.pending = Some(Pending {
            request,
            address: String::new(),
            search: String::new(),
            host: false,
        });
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
    tx.send(Ok(json!({
        "title": "Store",
        "path": "",
        "featured": [0, 2],
        "games": [
            {"title": "Alpha", "publisher": "Pub", "objective": "A", "path": "npub1a/alpha"},
            {"title": "Beta", "publisher": "Pub", "objective": "B", "path": "npub1a/beta"},
            {"title": "Gamma", "publisher": "Pub", "objective": "C", "path": "npub1a/gamma"}
        ]
    })))?;
    lib.pending = Some(Pending {
        request,
        address: String::new(),
        search: String::new(),
        host: false,
    });
    assert!(lib.poll()?.is_none());
    assert_eq!(lib.title, "Store");
    assert_eq!(lib.games.len(), 3);
    assert_eq!(lib.featured, vec![0, 2]);
    assert_eq!(lib.current_featured().map(|(i, item)| (i, item.title.as_str())), Some((0, "Alpha")));
    lib.step_featured(1);
    assert_eq!(lib.current_featured().map(|(i, item)| (i, item.title.as_str())), Some((2, "Gamma")));
    lib.step_featured(-1);
    assert_eq!(lib.current_featured().map(|(i, item)| (i, item.title.as_str())), Some((0, "Alpha")));
    lib.selected = 2;
    assert!(lib.can_go_back());
    assert!(!lib.can_go_forward());

    // Navigating to a publisher page pushes a new entry while remembering Store selection = 2.
    let (tx2, request2) = mpsc::channel();
    tx2.send(Ok(json!({
        "title": "Pub",
        "path": "npub1a",
        "games": [
            {"title": "Alpha", "publisher": "Pub", "objective": "A", "path": "npub1a/alpha"}
        ]
    })))?;
    lib.pending = Some(Pending {
        request: request2,
        address: "npub1a".into(),
        search: String::new(),
        host: false,
    });
    assert!(lib.poll()?.is_none());
    assert_eq!(lib.title, "Pub");
    assert_eq!(lib.selected, 0);

    // Back restores Store with all 3 items and selection = 2.
    assert!(lib.go_back());
    assert_eq!(lib.title, "Store");
    assert_eq!(lib.games.len(), 3);
    assert_eq!(lib.selected, 2);
    assert!(lib.can_go_forward());

    // Back again restores Library; Forward returns to Store at selection = 2.
    assert!(lib.go_back());
    assert_eq!(lib.title, "Library");
    assert!(!lib.can_go_back());
    assert!(lib.go_forward());
    assert_eq!(lib.title, "Store");
    assert_eq!(lib.selected, 2);
    assert!(lib.go_forward());
    assert_eq!(lib.title, "Pub");
    assert!(!lib.can_go_forward());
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
