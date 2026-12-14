//! Public store lobby, compatible with src/social.ts. Joining opens a single
//! fixed relay. Only a deliberate Send publishes anything, using a fresh room
//! key so the device account and multiplayer identity stay out of chat.
use crate::settings::Preferences;
use anyhow::{Result, ensure};
use futures_util::{SinkExt, StreamExt};
use nostr::{Event, EventBuilder, Keys, Kind, PublicKey, Tag, Timestamp};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    time::Duration,
};
use tokio::{
    sync::mpsc::{self, Receiver, Sender},
    time::timeout,
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

const RELAY: &str = "wss://temp.iris.to";
const SUB: &str = "iris-worlds-v1";
const KIND: u16 = 21184;

#[derive(Clone, Serialize)]
pub struct Line {
    pub name: String,
    pub text: String,
}

pub struct Lobby {
    pub name: String,
    pub lines: VecDeque<Line>,
    pub connected: bool,
    pub error: Option<String>,
    pipe: Option<(Sender<String>, Receiver<Option<Line>>)>,
}

fn valid(text: &str, limit: usize) -> bool {
    let unsafe_char = |c: char| {
        c.is_control()
            || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}'
                | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    };
    !text.trim().is_empty()
        && text.encode_utf16().count() <= limit
        && !text.chars().any(unsafe_char)
}

impl Lobby {
    pub fn new(prefs: &Preferences) -> Self {
        let name = prefs
            .account()
            .map(|p| p.name.clone())
            .unwrap_or_else(|| crate::names::fallback(Keys::generate().public_key()));
        Self {
            name,
            lines: VecDeque::new(),
            connected: false,
            error: None,
            pipe: None,
        }
    }

    pub fn active(&self) -> bool {
        self.pipe.is_some()
    }

    pub fn join(&mut self) -> Result<()> {
        ensure!(!self.active(), "Already joining");
        let (send, commands) = mpsc::channel(4);
        let (updates, receive) = mpsc::channel(48);
        let name = self.name.clone();
        std::thread::Builder::new()
            .name("games-lobby".into())
            .spawn(move || {
                if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    let _ = rt.block_on(run(RELAY, name, commands, updates));
                }
            })?;
        self.error = None;
        self.pipe = Some((send, receive));
        Ok(())
    }

    pub fn send(&mut self, text: &str) -> Result<()> {
        ensure!(valid(text, 240), "Use 1 to 240 characters");
        // A key copied for Settings can easily be pasted in the wrong field.
        ensure!(
            !text.to_ascii_lowercase().contains("nsec1"),
            "Keep secret keys out of public chat"
        );
        ensure!(
            self.connected
                && self
                    .pipe
                    .as_ref()
                    .is_some_and(|(tx, _)| tx.try_send(text.trim().to_owned()).is_ok()),
            "Chat is not ready"
        );
        Ok(())
    }

    pub fn poll(&mut self) -> bool {
        let Some((_, rx)) = &mut self.pipe else {
            return false;
        };
        let mut changed = false;
        for _ in 0..48 {
            match rx.try_recv() {
                Ok(None) => self.connected = true,
                Ok(Some(line)) => {
                    if self.lines.len() == 40 {
                        self.lines.pop_front();
                    }
                    self.lines.push_back(line);
                }
                Err(mpsc::error::TryRecvError::Empty) => break,
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    self.connected = false;
                    self.pipe = None;
                    self.error = Some("Disconnected. Join again to chat.".into());
                    return true;
                }
            }
            changed = true;
        }
        changed
    }
}

fn receive(
    frame: &Value,
    room: &str,
    own: PublicKey,
    seen: &mut HashMap<PublicKey, (u64, u64)>,
) -> Option<Line> {
    if frame[0] != "EVENT" || frame[1] != SUB {
        return None;
    }
    let event: Event = serde_json::from_value(frame[2].clone()).ok()?;
    let now = Timestamp::now().as_secs();
    if event.pubkey == own
        || event.kind.as_u16() != KIND
        || event.created_at.as_secs().abs_diff(now) > 10
        || event.tags.first()?.as_slice() != ["x", room]
        || event.content.len() > 1400
    {
        return None;
    }
    let body: Value = serde_json::from_str(&event.content).ok()?;
    let name = body["pose"]["name"].as_str()?;
    let text = body["text"].as_str()?;
    let seq = body["seq"].as_u64()?;
    seen.retain(|_, (_, t)| now.saturating_sub(*t) <= 12);
    if !valid(text, 240)
        || !valid(name, 32)
        || seq == 0
        || seen
            .get(&event.pubkey)
            .map_or(seen.len() >= 32, |(last, _)| seq <= *last)
    {
        return None;
    }
    event.verify().ok()?;
    seen.insert(event.pubkey, (seq, now));
    Some(Line {
        name: name.into(),
        text: text.into(),
    })
}

async fn run(
    url: &str,
    name: String,
    mut commands: Receiver<String>,
    updates: Sender<Option<Line>>,
) -> Result<()> {
    let keys = Keys::generate();
    let room = hex::encode(Sha256::digest(b"iris-games/chat/v1/store"));
    let cfg = WebSocketConfig::default()
        .max_message_size(Some(4096))
        .max_frame_size(Some(4096));
    let connect = timeout(
        Duration::from_secs(8),
        connect_async_with_config(url, Some(cfg), false),
    );
    let (mut socket, _) = tokio::select! {
        _ = updates.closed() => return Ok(()),
        result = connect => result??,
    };
    let req = json!(["REQ", SUB, {"kinds": [KIND], "#x": [room], "limit": 0}]);
    socket.send(Message::Text(req.to_string().into())).await?;
    updates.try_send(None)?;
    let mut seq = 0_u64;
    let mut seen = HashMap::new();
    let mut budget = 32;
    let mut start = std::time::Instant::now();
    loop {
        tokio::select! {
            _ = updates.closed() => break,
            input = commands.recv() => {
                let Some(text) = input else { break };
                seq += 1;
                let content = json!({
                    "seq": seq, "text": text,
                    "pose": {"name": name, "color": "#d5ff78", "position": [0,0,0]}
                });
                let event = EventBuilder::new(Kind::from(KIND), content.to_string())
                    .tag(Tag::parse(["x",room.as_str()])?).sign_with_keys(&keys)?;
                let payload = json!(["EVENT", event]).to_string();
                timeout(Duration::from_secs(5), socket.send(Message::Text(payload.into()))).await??;
                let _ = updates.try_send(Some(Line { name: name.clone(), text }));
            }
            data = socket.next() => {
                let Some(message) = data else { break };
                let Message::Text(raw) = message? else { continue };
                // Bound signature work under relay load without an idle timer.
                if start.elapsed() >= Duration::from_millis(160) {
                    start = std::time::Instant::now();
                    budget = 32;
                }
                if raw.len() > 2048 || budget == 0 { continue }
                budget -= 1;
                let Ok(frame) = serde_json::from_str::<Value>(&raw) else { continue };
                if (frame[0] == "CLOSED" && frame[1] == SUB)
                    || (frame[0] == "OK" && frame[2] == false) { break }
                if let Some(line) = receive(&frame, &room, keys.public_key(), &mut seen) {
                    let _ = updates.try_send(Some(line));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_secret_keys_before_queueing_chat() {
        let mut lobby = Lobby::new(&Preferences::default());
        let err = lobby.send("oops NSEC1…").unwrap_err();
        assert!(err.to_string().contains("secret keys"));
    }

    #[tokio::test]
    #[ignore = "Requires frozen web dependencies"]
    async fn web_lobby_interop() -> Result<()> {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let mut web = tokio::process::Command::new("node")
            .args(["--experimental-strip-types", "src/lobby-test.mjs"])
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        timeout(Duration::from_secs(10), async {
            let mut reader = BufReader::new(web.stdout.take().unwrap()).lines();
            let url = reader.next_line().await?.expect("web relay listening");
            assert!(url.starts_with("ws://127.0.0.1:"));
            let (send, cmds) = mpsc::channel(4);
            let (updates, mut recv) = mpsc::channel(4);
            let worker =
                tokio::spawn(async move { run(&url, "Sunny Finch".into(), cmds, updates).await });
            assert!(recv.recv().await.unwrap().is_none());
            send.send("Hello from native".into()).await?;
            let echo = recv.recv().await.unwrap().unwrap();
            assert_eq!(echo.name, "Sunny Finch");
            let reply = recv.recv().await.unwrap().unwrap();
            assert_eq!(reply.name, "Player 1234");
            assert_eq!(reply.text, "Hello from web");
            drop(send);
            worker.await??;
            web.kill().await?;
            Ok::<_, anyhow::Error>(())
        })
        .await?
    }

    #[tokio::test]
    async fn local_lobby_requires_send_and_rejects_replays_and_other_rooms() -> Result<()> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("ws://{}", listener.local_addr()?);
        let (send, cmds) = mpsc::channel(4);
        let (updates, mut recv) = mpsc::channel(4);
        let worker =
            tokio::spawn(async move { run(&url, "Sunny Finch".into(), cmds, updates).await });
        let mut ws = tokio_tungstenite::accept_async(listener.accept().await?.0).await?;
        let req: Value = serde_json::from_str(ws.next().await.unwrap()?.to_text()?)?;
        assert_eq!(req[0], "REQ");
        let room = req[2]["#x"][0].as_str().unwrap();
        assert_eq!(
            room,
            hex::encode(Sha256::digest(b"iris-games/chat/v1/store"))
        );
        assert!(recv.recv().await.unwrap().is_none());
        assert!(timeout(Duration::from_millis(50), ws.next()).await.is_err());
        send.send("Hello!".into()).await?;
        let packet: Value = serde_json::from_str(ws.next().await.unwrap()?.to_text()?)?;
        assert_eq!(packet[0], "EVENT");
        let frame = json!(["EVENT", SUB, packet[1]]);
        let mut forged = frame.clone();
        forged[2]["content"] = json!(
            frame[2]["content"]
                .as_str()
                .unwrap()
                .replace("Hello!", "Spoof!")
        );
        let mut rejected = HashMap::new();
        assert!(receive(&forged, room, Keys::generate().public_key(), &mut rejected).is_none());
        assert!(rejected.is_empty());
        let mut seen = HashMap::new();
        let other = Keys::generate().public_key();
        assert!(receive(&frame, "different", other, &mut seen).is_none());
        let line = receive(&frame, room, other, &mut seen).unwrap();
        assert_eq!(
            (line.name.as_str(), line.text.as_str()),
            ("Sunny Finch", "Hello!")
        );
        assert!(receive(&frame, room, other, &mut seen).is_none());
        drop(send);
        timeout(Duration::from_secs(2), worker).await???;
        Ok(())
    }
}
