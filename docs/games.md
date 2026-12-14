# Create and publish a game on Iris Games

## 1. Build the Star Catch starter

Start in an empty folder. Install [Rust with rustup](https://rustup.rs/), then run these commands with `curl` available. Edit [game.rs](https://games.iris.to/examples/star-catch/game.rs) for the rules and [stage/game.json](https://games.iris.to/examples/star-catch/game.json) for the title, objective and controls. See the [wasm-v1 reference](wasm-v1.md) for input, graphics and multiplayer.

```sh
mkdir stage
base=https://games.iris.to/examples/star-catch
curl -fsSLo game.rs "$base/game.rs"
curl -fsSLo stage/game.json "$base/game.json"
rustup target add wasm32-unknown-unknown
rustc game.rs --crate-type cdylib --target wasm32-unknown-unknown \
  -O -C strip=symbols -C link-arg=--max-memory=67108864 -o stage/game.wasm
chmod 644 stage/game.wasm
```

## 2. Play locally

On [Add game](https://games.iris.to/create), choose **Open game folder** and select `stage`. Include `game.json`, `game.wasm` and any declared assets. It runs locally without an account.

Tap, click or press Space when the star crosses the gate. Test desktop and touch controls. After editing Rust, rerun `rustc` and `chmod`, then reopen `stage`.

For a local preview, run `pnpm games dev /path/to/stage` from an Iris Games checkout with dependencies installed. The printed URL works on that device while the server runs. Create a ZIP only on request.

### Check performance before release

Play the same short scene on desktop and a touch device, then leave it idle and in the background. Record time to first playable frame, input delay, frame times, CPU and peak memory. Check that movement and audio stay in sync at lower frame rates. For multiplayer, measure bytes sent and received per player during play and idle.

Count the download, installed files, cache growth and save writes. Reuse buffers, compress large assets, send changes instead of full worlds and avoid saving unchanged state. Compare each release with the previous build on the same device. Fix the largest avoidable costs first.

Make a short performance test part of the release gate. Choose a representative scene and set pass limits from a known good build on your target device. For example, time a fixed sequence of warm frames, check that the audio covers the same elapsed time and cap the packaged bytes. Run the test on the staged build before every publish. If it fails, stop and investigate. Fix the regression or review and document the reason for changing a limit before releasing.

## 3. Publish with Haps

To publish, follow [Publish a browser game with Haps](https://appstore.iris.to/publish/#browser-games) with your tested `stage` folder. Publish only with the creator’s approval.

Use the publisher, package name and manifest hash from Haps. Test the **pinned play URL** in a fresh browser session and give the player that link first.

- **Tested release** `https://games.iris.to/#/<npub>/<name>/play?nhash=<nhash>`
- **Latest release** `https://games.iris.to/#/<npub>/<name>/play`
- **Store page** `https://games.iris.to/#/<npub>/<name>`

### Share source on Iris Git (optional)

After setting up Haps, replace `my-game` with your repository name. For a new public [Iris Git](https://git.iris.to/agents.html) repository, review your Git author details and add any extra source files and assets before committing.

```sh
git add haps.toml game.rs stage/game.json
git commit -m "Initial game"
git remote add hashtree htree://self/my-game
git push hashtree HEAD
owner=$(htree user | awk 'NR==1 {print $1}')
git ls-remote --exit-code "htree://$owner/my-game" "refs/heads/$(git branch --show-current)"
echo "https://git.iris.to/#/$owner/my-game"
```
