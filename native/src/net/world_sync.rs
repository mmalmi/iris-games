//! Wire parity for FIPS peer Merkle block sync (`TYPE_BLOCK_REQ = 22`,
//! `TYPE_BLOCK_RES = 23`, `TYPE_SYNC_HEAD = 24`) and sharded `IHT1` save
//! containers matching `src/sandbox/world-sync.ts` and `src/sandbox/world-tree.ts`.

pub const TYPE_BLOCK_REQ: u8 = 22;
pub const TYPE_BLOCK_RES: u8 = 23;
pub const TYPE_SYNC_HEAD: u8 = 24;

pub const TREE_SAVE_MAGIC: [u8; 4] = *b"IHT1";
pub const MAX_SAVE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_TREE_ENTRIES: usize = 4096;
pub const MAX_TREE_PATH_BYTES: usize = 256;
pub const MAX_PEER_BLOCK_BYTES: usize = 64 * 1024;
const MAX_FRAG: usize = 900;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncHead {
    pub rev: u32,
    pub nhash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeEntry {
    pub path: String,
    pub data: Vec<u8>,
}

pub fn encode_sync_head(tag: &[u8; 16], head: &SyncHead) -> Option<Vec<u8>> {
    let nb = head.nhash.as_bytes();
    if nb.is_empty() || nb.len() > 180 {
        return None;
    }
    let mut out = Vec::with_capacity(17 + 5 + nb.len());
    out.extend_from_slice(tag);
    out.push(TYPE_SYNC_HEAD);
    out.extend_from_slice(&head.rev.to_le_bytes());
    out.push(nb.len() as u8);
    out.extend_from_slice(nb);
    Some(out)
}

pub fn decode_sync_head(body: &[u8]) -> Option<SyncHead> {
    if body.len() < 6 {
        return None;
    }
    let rev = u32::from_le_bytes(body[0..4].try_into().ok()?);
    let len = body[4] as usize;
    if len == 0 || len > 180 || body.len() != 5 + len {
        return None;
    }
    let nhash = std::str::from_utf8(&body[5..5 + len]).ok()?;
    let rest = nhash.strip_prefix("nhash1")?;
    if rest.is_empty()
        || rest.len() > 174
        || !rest
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return None;
    }
    Some(SyncHead {
        rev,
        nhash: nhash.to_owned(),
    })
}

pub fn encode_block_req(tag: &[u8; 16], req_id: u32, hash: &[u8; 32]) -> [u8; 53] {
    let mut out = [0u8; 53];
    out[..16].copy_from_slice(tag);
    out[16] = TYPE_BLOCK_REQ;
    out[17..21].copy_from_slice(&req_id.to_le_bytes());
    out[21..53].copy_from_slice(hash);
    out
}

pub fn decode_block_req(body: &[u8]) -> Option<(u32, [u8; 32])> {
    if body.len() != 36 {
        return None;
    }
    let req_id = u32::from_le_bytes(body[0..4].try_into().ok()?);
    let hash: [u8; 32] = body[4..36].try_into().ok()?;
    Some((req_id, hash))
}

pub fn encode_block_miss(tag: &[u8; 16], req_id: u32) -> [u8; 26] {
    let mut out = [0u8; 26];
    out[..16].copy_from_slice(tag);
    out[16] = TYPE_BLOCK_RES;
    out[17..21].copy_from_slice(&req_id.to_le_bytes());
    out[21] = 1;
    out
}

pub fn encode_block_chunks(tag: &[u8; 16], req_id: u32, bytes: &[u8]) -> Vec<Vec<u8>> {
    let total = bytes.len().div_ceil(MAX_FRAG).max(1) as u16;
    (0..total)
        .map(|idx| {
            let start = idx as usize * MAX_FRAG;
            let slice = &bytes[start..(start + MAX_FRAG).min(bytes.len())];
            let mut out = Vec::with_capacity(17 + 9 + slice.len());
            out.extend_from_slice(tag);
            out.push(TYPE_BLOCK_RES);
            out.extend_from_slice(&req_id.to_le_bytes());
            out.push(0);
            out.extend_from_slice(&idx.to_le_bytes());
            out.extend_from_slice(&total.to_le_bytes());
            out.extend_from_slice(slice);
            out
        })
        .collect()
}

pub fn is_valid_tree_path(path: &str) -> bool {
    if path.is_empty()
        || path.len() > MAX_TREE_PATH_BYTES
        || path.starts_with('/')
        || path.ends_with('/')
        || path.contains("//")
    {
        return false;
    }
    if path.bytes().any(|b| b < 0x20 || b == 0x7f || b == b'\\') {
        return false;
    }
    path.split('/')
        .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

pub fn encode_tree_container(entries: &[TreeEntry]) -> Option<Vec<u8>> {
    if entries.is_empty() || entries.len() > MAX_TREE_ENTRIES {
        return None;
    }
    let mut sorted: Vec<&TreeEntry> = entries.iter().collect();
    sorted.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
    let mut total = 8usize;
    for (i, item) in sorted.iter().enumerate() {
        if !is_valid_tree_path(&item.path) {
            return None;
        }
        if i > 0 && sorted[i - 1].path == item.path {
            return None;
        }
        total = total
            .checked_add(2)?
            .checked_add(item.path.len())?
            .checked_add(4)?
            .checked_add(item.data.len())?;
        if total > MAX_SAVE_BYTES {
            return None;
        }
    }
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&TREE_SAVE_MAGIC);
    out.extend_from_slice(&(sorted.len() as u32).to_le_bytes());
    for item in sorted {
        out.extend_from_slice(&(item.path.len() as u16).to_le_bytes());
        out.extend_from_slice(item.path.as_bytes());
        out.extend_from_slice(&(item.data.len() as u32).to_le_bytes());
        out.extend_from_slice(&item.data);
    }
    Some(out)
}

pub fn decode_tree_container(bytes: &[u8]) -> Option<Vec<TreeEntry>> {
    if bytes.len() < 8 || bytes.len() > MAX_SAVE_BYTES || bytes[..4] != TREE_SAVE_MAGIC {
        return None;
    }
    let count = u32::from_le_bytes(bytes[4..8].try_into().ok()?) as usize;
    if count == 0 || count > MAX_TREE_ENTRIES {
        return None;
    }
    let mut out = Vec::with_capacity(count);
    let mut off = 8usize;
    let mut prev: Option<&str> = None;
    for _ in 0..count {
        let plen = u16::from_le_bytes(bytes.get(off..off + 2)?.try_into().ok()?) as usize;
        off += 2;
        if plen == 0 || plen > MAX_TREE_PATH_BYTES {
            return None;
        }
        let path = std::str::from_utf8(bytes.get(off..off + plen)?).ok()?;
        off += plen;
        if !is_valid_tree_path(path) {
            return None;
        }
        if let Some(p) = prev
            && p.as_bytes() >= path.as_bytes()
        {
            return None;
        }
        prev = Some(path);
        let dlen = u32::from_le_bytes(bytes.get(off..off + 4)?.try_into().ok()?) as usize;
        off += 4;
        let data = bytes.get(off..off + dlen)?.to_vec();
        off += dlen;
        out.push(TreeEntry {
            path: path.to_owned(),
            data,
        });
    }
    (off == bytes.len()).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn world_sync_wire_and_iht1_container_roundtrip() {
        let tag = [0xab; 16];
        let head = SyncHead {
            rev: 42,
            nhash: "nhash1qqs0000000000000000000000000000000000000000000000000000000".into(),
        };
        let pkt = encode_sync_head(&tag, &head).unwrap();
        assert_eq!(pkt[16], TYPE_SYNC_HEAD);
        assert_eq!(decode_sync_head(&pkt[17..]), Some(head));

        let hash = [0x33; 32];
        let req = encode_block_req(&tag, 7, &hash);
        assert_eq!(req[16], TYPE_BLOCK_REQ);
        assert_eq!(decode_block_req(&req[17..]), Some((7, hash)));

        let miss = encode_block_miss(&tag, 7);
        assert_eq!(miss[16], TYPE_BLOCK_RES);
        assert_eq!(miss[21], 1);

        let chunks = encode_block_chunks(&tag, 7, &[0x5a; 2000]);
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0][21], 0);

        let container = encode_tree_container(&[
            TreeEntry {
                path: "planets/0/cells/1".into(),
                data: b"cell".to_vec(),
            },
            TreeEntry {
                path: "models/abc".into(),
                data: b"mesh".to_vec(),
            },
        ])
        .unwrap();
        let decoded = decode_tree_container(&container).unwrap();
        assert_eq!(decoded[0].path, "models/abc");
        assert_eq!(decoded[1].path, "planets/0/cells/1");
        assert!(decode_tree_container(&container[..container.len() - 1]).is_none());
    }

    #[test]
    fn world_sync_matches_shared_web_native_parity_vectors() {
        let vectors: serde_json::Value =
            serde_json::from_str(include_str!("../../../tests/parity-vectors.json")).unwrap();
        let ws = &vectors["worldSync"];
        assert_eq!(u64::from(TYPE_BLOCK_REQ), ws["blockReqType"].as_u64().unwrap());
        assert_eq!(u64::from(TYPE_BLOCK_RES), ws["blockResType"].as_u64().unwrap());
        assert_eq!(u64::from(TYPE_SYNC_HEAD), ws["syncHeadType"].as_u64().unwrap());

        let tag: [u8; 16] = hex::decode(ws["tagHex"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let req_id = ws["reqId"].as_u64().unwrap() as u32;
        let hash: [u8; 32] = hex::decode(ws["hashHex"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let req = encode_block_req(&tag, req_id, &hash);
        assert_eq!(hex::encode(req), ws["expectedBlockReqHex"].as_str().unwrap());
        assert_eq!(decode_block_req(&req[17..]), Some((req_id, hash)));

        let miss = encode_block_miss(&tag, req_id);
        assert_eq!(hex::encode(miss), ws["expectedBlockMissHex"].as_str().unwrap());

        let head = SyncHead {
            rev: ws["rev"].as_u64().unwrap() as u32,
            nhash: ws["nhash"].as_str().unwrap().to_owned(),
        };
        let hpkt = encode_sync_head(&tag, &head).unwrap();
        assert_eq!(hex::encode(&hpkt), ws["expectedSyncHeadHex"].as_str().unwrap());
        assert_eq!(decode_sync_head(&hpkt[17..]), Some(head));

        let tree = encode_tree_container(&[
            TreeEntry {
                path: "dir/b".into(),
                data: b"xyz".to_vec(),
            },
            TreeEntry {
                path: "a".into(),
                data: b"hi".to_vec(),
            },
        ])
        .unwrap();
        assert_eq!(hex::encode(&tree), ws["expectedTreeHex"].as_str().unwrap());
        assert_eq!(decode_tree_container(&tree).unwrap().len(), 2);
    }
}
