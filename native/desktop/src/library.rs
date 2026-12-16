use anyhow::{Context, Result, bail, ensure};
use iris_games::{address::Address, app, package::Package};
use serde_json::Value;
use std::{
    io::Read,
    path::{Path, PathBuf},
    sync::mpsc::{self, Receiver, TryRecvError},
};

pub struct Item {
    pub title: String,
    pub detail: String,
    pub path: String,
    pub can_host: bool,
    pub remote: bool,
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
    search: String,
    host: bool,
}

pub struct Library {
    pub settings: iris_games::settings::Settings,
    pub options: bool,
    pub privacy: bool,
    pub lobby: Option<iris_games::lobby::Lobby>,
    pub draft: String,
    root: PathBuf,
    pub title: String,
    pub query: String,
    pub notice: String,
    pub games: Vec<Item>,
    pub selected: usize,
    pending: Option<Pending>,
    invitation: Option<Launch>,
    pub issue: Option<SessionIssue>,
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
        let mut this = Self {
            settings: iris_games::settings::Settings::open(
                root.parent().context("Missing data folder")?,
                isolated,
            )?,
            options: false,
            privacy: false,
            lobby: None,
            draft: String::new(),
            root,
            title: String::new(),
            query: String::new(),
            notice: String::new(),
            games: vec![],
            selected: 0,
            pending: None,
            invitation: None,
            issue: None,
        };
        this.home()?;
        Ok(this)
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
                let host = item["host"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Browser host")
                    .to_owned();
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
        let package = Package::open(&self.root.join(id))?;
        ensure!(package.id == id, "Installed game content has changed");
        Ok(Launch {
            package,
            mode,
            link: self.link(id),
        })
    }

    pub fn issue_launch(&mut self, mode: String) -> Result<Option<Launch>> {
        let Some(issue) = self.issue.take() else {
            return Ok(None);
        };
        let package = if issue.id.is_empty() {
            builtin()?
        } else {
            let pkg = Package::open(&self.root.join(&issue.id))?;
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
        self.title = "Library".into();
        self.query.clear();
        self.notice.clear();
        self.selected = 0;
        self.games.clear();
        let demo = builtin()?;
        self.games.push(Item {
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
                    self.games.push(item);
                }
            }
        }
        self.games[1..].sort_by(|a, b| a.title.cmp(&b.title));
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
        let root = self.root.clone();
        let (tx, request) = mpsc::channel();
        std::thread::Builder::new()
            .name("games-catalog".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let _ = tx.send(app::resolve(&address, &root));
            })?;
        self.pending = Some(Pending {
            request,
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
            let package = Package::open(&self.root.join(id))?;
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
        self.title = data["title"].as_str().unwrap_or("Explore").to_owned();
        self.selected = 0;
        self.games.clear();
        for row in data["games"].as_array().context("Missing game list")? {
            let title = row["title"].as_str().unwrap_or_default();
            if !title.to_lowercase().contains(&pending.search) {
                continue;
            }
            let path = row["path"].as_str().context("Invalid game address")?;
            let author = row["publisher"].as_str().unwrap_or("Publisher");
            let objective = row["objective"].as_str().unwrap_or_default();
            self.games.push(Item {
                title: title.into(),
                detail: if objective.is_empty() {
                    author.to_string()
                } else {
                    format!("{author}  ·  {objective}")
                },
                path: path.to_owned(),
                remote: true,
                can_host: false,
            });
        }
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
            let pkg = Package::open(&self.root.join(&item.path))?;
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
        let package = Package::open(path)?;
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
            search: String::new(),
            host: false,
        });
        assert!(lib.poll().is_err());
        assert!(lib.join().is_none());
    }
    Ok(())
}
