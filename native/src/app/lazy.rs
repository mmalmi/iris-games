// The game can request only an installed slot. Reader owns all network
// policy and cache access. No network, disk read, or image decode runs on the frame thread.
use crate::{frame::Texture, haps::Catalog, package::LazyAssets, settings::Preferences, store::Reader};
use anyhow::{Context, Result};
use nostr::PublicKey;
use std::{ops::Range, path::PathBuf, sync::mpsc as std_mpsc, time::Duration};
use tokio::{sync::mpsc, time::timeout};

const LIMIT: usize = 4;

pub(super) struct Request {
    pub id: u32,
    pub op: u16,
    pub slot: u32,
    pub is_image: bool,
    pub cid: String,
    pub size: usize,
    pub external: bool,
    pub range: Range<usize>,
}

pub(super) enum ReplyData {
    Raw(Vec<u8>),
    Image { raw_len: usize, texture: Texture },
}

type Reply = (Request, Option<ReplyData>);

struct Worker {
    tx: mpsc::Sender<Request>,
    rx: mpsc::Receiver<Reply>,
    pending: usize,
}

#[derive(Default)]
pub(super) struct Loader(Option<Worker>);

impl Loader {
    pub fn request(&mut self, sources: &LazyAssets, request: Request) -> bool {
        if self.0.is_none() {
            let Some(root) = sources.root.clone() else {
                return false;
            };
            let (tx, mut requests) = mpsc::channel(LIMIT);
            // Reserve room before starting each read. At most one full pack
            // can be waiting for guest delivery, even in a paused player.
            let (replies, rx) = mpsc::channel(1);
            let payload = sources.payload.clone();
            let author = sources.author;
            let spawn = std::thread::Builder::new()
                .name("iris-assets".into())
                .spawn(move || {
                    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                    else {
                        requests.close();
                        while let Some(req) = requests.blocking_recv() {
                            if replies.blocking_send((req, None)).is_err() {
                                break;
                            }
                        }
                        return;
                    };
                    rt.block_on(run(root, payload, author, requests, replies));
                });
            if spawn.is_err() {
                return false;
            }
            self.0 = Some(Worker { tx, rx, pending: 0 });
        }
        let worker = self.0.as_mut().unwrap();
        if worker.pending >= LIMIT || worker.tx.try_send(request).is_err() {
            return false;
        }
        worker.pending += 1;
        true
    }

    pub fn busy(&self) -> bool {
        self.0.as_ref().is_some_and(|worker| worker.pending != 0)
    }

    pub fn poll(&mut self) -> Option<Reply> {
        let worker = self.0.as_mut()?;
        let reply = worker.rx.try_recv().ok()?;
        worker.pending -= 1;
        Some(reply)
    }
}

pub(super) struct DecodedLocal {
    pub id: u32,
    pub op: u16,
    pub raw_len: usize,
    pub texture: Result<Texture>,
}

struct LocalDecodeJob {
    id: u32,
    op: u16,
    slot: u32,
    bytes: Vec<u8>,
}

struct DecodeWorker {
    tx: std_mpsc::SyncSender<LocalDecodeJob>,
    rx: std_mpsc::Receiver<DecodedLocal>,
    pending: usize,
}

/// Off-thread image decoder + mipmap builder for local package lazy image slots so
/// large WebP/PNG decodes never stall the frame thread or starve real-time audio.
#[derive(Default)]
pub(super) struct ImageDecoder(Option<DecodeWorker>);

impl ImageDecoder {
    pub fn request(&mut self, id: u32, op: u16, slot: u32, bytes: Vec<u8>) -> bool {
        if self.0.is_none() {
            let (tx, rx_jobs) = std_mpsc::sync_channel::<LocalDecodeJob>(8);
            let (tx_done, rx) = std_mpsc::channel::<DecodedLocal>();
            let spawn = std::thread::Builder::new()
                .name("iris-img-decode".into())
                .spawn(move || {
                    while let Ok(job) = rx_jobs.recv() {
                        let raw_len = job.bytes.len();
                        let texture = crate::package::decode_image(job.slot, &job.bytes);
                        if tx_done
                            .send(DecodedLocal {
                                id: job.id,
                                op: job.op,
                                raw_len,
                                texture,
                            })
                            .is_err()
                        {
                            break;
                        }
                    }
                });
            if spawn.is_err() {
                return false;
            }
            self.0 = Some(DecodeWorker {
                tx,
                rx,
                pending: 0,
            });
        }
        let worker = self.0.as_mut().unwrap();
        if worker
            .tx
            .try_send(LocalDecodeJob {
                id,
                op,
                slot,
                bytes,
            })
            .is_err()
        {
            return false;
        }
        worker.pending += 1;
        true
    }

    pub fn busy(&self) -> bool {
        self.0.as_ref().is_some_and(|worker| worker.pending != 0)
    }

    pub fn poll(&mut self) -> Option<DecodedLocal> {
        let worker = self.0.as_mut()?;
        let reply = worker.rx.try_recv().ok()?;
        worker.pending -= 1;
        Some(reply)
    }
}

pub(super) async fn open(root: PathBuf, author: Option<PublicKey>) -> Result<Reader> {
    let prefs = Preferences::load(&root)?;
    let reader = Reader::open(&root.join("Discovery"), !prefs.disable_peers).await?;
    if let Some(key) = author {
        reader.load_author_blossom_servers(key).await;
    }
    Ok(reader)
}

async fn run(
    root: PathBuf,
    payload: Option<String>,
    author: Option<PublicKey>,
    mut requests: mpsc::Receiver<Request>,
    replies: mpsc::Sender<Reply>,
) {
    let reader = open(root, author).await.ok();
    let catalog = reader
        .as_ref()
        .and_then(|r| Catalog::new(|hash, limit| r.get(hash, limit), payload.as_deref()).ok());
    let serve = async {
        while let Some(req) = requests.recv().await {
            let Ok(ticket) = replies.reserve().await else {
                break;
            };
            let result = timeout(Duration::from_secs(30), async {
                let catalog = catalog.as_ref().context("Game reader unavailable")?;
                if req.external {
                    catalog.direct_file(&req.cid, req.size, req.range.clone()).await
                } else {
                    catalog.file(&req.cid, req.size, req.range.clone()).await
                }
            })
            .await;
            let data = match result.ok().and_then(Result::ok) {
                Some(bytes) if req.is_image && req.op == 1 => {
                    let raw_len = bytes.len();
                    crate::package::decode_image(req.slot, &bytes)
                        .ok()
                        .map(|texture| ReplyData::Image { raw_len, texture })
                }
                Some(bytes) => Some(ReplyData::Raw(bytes)),
                None => None,
            };
            ticket.send((req, data));
        }
    };
    tokio::select! {
        _ = serve => (),
        _ = replies.closed() => (),
    }
    drop(catalog);
    if let Some(reader) = reader {
        let _ = timeout(Duration::from_secs(2), reader.close()).await;
    }
}
