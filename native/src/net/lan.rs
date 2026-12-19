//! FIPS pubsub providers announce a service. Browsers choose a small set
//! of providers, while opening an invite looks up only its named endpoint.
use super::announce::Publisher;
use anyhow::Result;
use fips_core::{Config, FipsEndpoint, Identity, PeerIdentity};
use nostr_pubsub_fips::lan::{Advertisement, discover};
use std::{sync::Arc, time::Duration};

fn scope() -> String {
    #[cfg(test)]
    if let Ok(scope) = std::env::var("IRIS_GAMES_TEST_LAN") {
        return scope;
    }
    "iris-games-v1".into()
}

pub(crate) async fn browse(endpoint: &FipsEndpoint, target: Option<PeerIdentity>) -> bool {
    let budget = if target.is_some() {
        Duration::from_secs(3)
    } else {
        Duration::from_millis(1400)
    };
    let Ok(peers) = discover(&scope(), target, 8, budget).await else {
        return false;
    };
    !peers.is_empty() && endpoint.update_peers(peers).await.is_ok()
}

pub(super) struct Services {
    _advert: Option<Advertisement>,
    _blobs: Option<hashtree_fips_transport::TcpBlobTransport>,
}

pub(super) async fn bind_session(
    identity: Identity,
    mut config: Config,
    host: Option<PeerIdentity>,
    world: bool,
    publisher: Option<&mut Publisher>,
) -> Result<(Arc<FipsEndpoint>, Option<Services>)> {
    if !config.node.discovery.lan.enabled || world {
        return Ok((Arc::new(super::bind(identity, config).await?), None));
    }
    config.node.discovery.lan.enabled = false;
    let endpoint = Arc::new(super::bind(identity, config).await?);
    if let Some(target) = host {
        let guest = endpoint.clone();
        tokio::spawn(async move { browse(&guest, Some(target)).await });
        return Ok((endpoint, None));
    }
    let mut blobs = None;
    let mut serving = false;
    if let Some(publisher) = publisher {
        match crate::store::public_feed(endpoint.clone(), 1, super::MAX_PEERS + 1).await {
            Ok(feed) => {
                if let Some((root, id)) = publisher.installed.take() {
                    blobs = crate::store::release::serve(
                        &root,
                        &id,
                        &publisher.game_key,
                        endpoint.clone(),
                        &feed,
                    )
                    .await
                    .inspect_err(|_| eprintln!("iris-games: public game sharing unavailable"))
                    .unwrap_or_default();
                }
                publisher.peers = Some(Arc::new(feed));
                serving = true;
            }
            Err(_) => eprintln!("iris-games: session pubsub unavailable"),
        }
    }
    let advert = if serving {
        Advertisement::start(&endpoint, &scope()).await
    } else {
        Advertisement::address_only(&endpoint, &scope()).await
    }
    .inspect_err(|_| eprintln!("iris-games: LAN advertising unavailable"))
    .ok();
    Ok((
        endpoint,
        Some(Services {
            _advert: advert,
            _blobs: blobs,
        }),
    ))
}
