//! Pollable public metadata for the active graph. Never block a game frame
//! on a relay. Dropping the grant closes the request channel and the reader.
use super::lazy;
use nostr::{Filter, Kind, PublicKey};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::{Duration, Instant},
};
use tokio::sync::mpsc;

type Names = HashMap<PublicKey, [String; 2]>;

struct Worker {
    tx: mpsc::Sender<Vec<PublicKey>>,
    rx: mpsc::Receiver<Names>,
}

impl Worker {
    fn start(root: &Path) -> Option<Self> {
        let root = root.to_owned();
        let (tx, mut requests) = mpsc::channel::<Vec<PublicKey>>(1);
        let (replies, rx) = mpsc::channel(1);
        std::thread::Builder::new().name("iris-profiles".into()).spawn(move || {
            let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return };
            rt.block_on(async move {
                let Ok(reader) = lazy::open(root, None).await else { return };
                while let Some(keys) = requests.recv().await {
                    let filter = Filter::new().kind(Kind::Metadata).authors(keys.iter().copied()).limit(keys.len());
                    let events = tokio::select! {
                        _ = replies.closed() => break,
                        result = tokio::time::timeout(Duration::from_secs(8), reader.query(filter)) => result.unwrap_or_default(),
                    };
                    let mut names = Names::new();
                    for event in events {
                        if !keys.contains(&event.pubkey) || event.kind != Kind::Metadata { continue }
                        if let Ok(data) = serde_json::from_str::<serde_json::Value>(&event.content) {
                            names.entry(event.pubkey).or_insert_with(|| ["display_name","name"].map(|field| {
                                data[field].as_str().unwrap_or_default().trim().chars()
                                    .filter(|c| !c.is_control() && !matches!(*c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')).take(48).collect()
                            }));
                        }
                    }
                    if replies.send(names).await.is_err() { break }
                }
                let _ = tokio::time::timeout(Duration::from_secs(2), reader.close()).await;
            });
        }).ok()?;
        Some(Self { tx, rx })
    }
}

#[derive(Default)]
pub(super) struct Profiles {
    worker: Option<Worker>,
    seen: HashSet<PublicKey>,
    pending: HashSet<PublicKey>,
    names: Names,
    last: Option<Instant>,
}

impl Profiles {
    pub fn read(&mut self, root: Option<&Path>, keys: &[PublicKey]) -> Vec<u8> {
        if let Some(worker) = &mut self.worker {
            match worker.rx.try_recv() {
                Ok(found) => {
                    self.names.extend(found);
                    self.pending.clear();
                }
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    self.worker = None;
                    self.pending.clear();
                }
                Err(_) => {}
            }
        }
        let mut missing = Vec::new();
        for key in keys {
            if self.seen.len() + missing.len() < 512
                && !self.seen.contains(key)
                && !missing.contains(key)
            {
                missing.push(*key);
            }
        }
        if !missing.is_empty()
            && self.pending.is_empty()
            && self
                .last
                .is_none_or(|t| t.elapsed() >= Duration::from_millis(500))
        {
            self.last = Some(Instant::now());
            if root.is_none() {
                self.seen.extend(&missing);
            } else {
                if self.worker.is_none() {
                    self.worker = root.and_then(Worker::start);
                }
                let send_res = self
                    .worker
                    .as_ref()
                    .map(|w| w.tx.try_send(missing.clone()));
                match send_res {
                    Some(Ok(())) => {
                        self.seen.extend(&missing);
                        self.pending.extend(missing);
                    }
                    Some(Err(mpsc::error::TrySendError::Closed(_))) => {
                        self.worker = root.and_then(Worker::start);
                        if self
                            .worker
                            .as_ref()
                            .is_some_and(|w| w.tx.try_send(missing.clone()).is_ok())
                        {
                            self.seen.extend(&missing);
                            self.pending.extend(missing);
                        }
                    }
                    _ => {}
                }
            }
        }
        let mut out = vec![1, keys.len() as u8];
        for key in keys {
            if self.pending.contains(key) || (!self.seen.contains(key) && self.seen.len() < 512) {
                out.push(255);
            } else if let Some(fields) = self.names.get(key) {
                for field in fields {
                    let bytes = field[..field.floor_char_boundary(48)].as_bytes();
                    out.push(bytes.len() as u8);
                    out.extend(bytes);
                }
            } else {
                out.extend([0, 0]);
            }
        }
        out
    }
}

#[test]
fn emits_bounded_metadata_in_request_order() {
    let a = PublicKey::from_byte_array([1; 32]);
    let b = PublicKey::from_byte_array([2; 32]);
    let mut profiles = Profiles::default();
    profiles.names.insert(a, ["🎲".repeat(15), "Alice".into()]);
    let result = profiles.read(None, &[b, a]);
    assert_eq!(&result[..5], &[1, 2, 0, 0, 48]);
    assert_eq!(&result[53..], b"\x05Alice");
}
