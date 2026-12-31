import AppKit
import SwiftUI

private struct InviteResponse: Decodable {
  let token, error: String?
  let sameGame: Bool?
}

enum InviteResult {
  case token(String, sameGame: Bool)
  case failure(String)
}

func parseInvite(_ input: String, currentLink: String?) -> InviteResult {
  let raw = takeString(iris_parse_invite(input, currentLink))
  guard let decoded = try? JSONDecoder().decode(InviteResponse.self, from: Data(raw.utf8)) else {
    return .failure("Could not read that invite.")
  }
  if let token = decoded.token {
    return .token(token, sameGame: decoded.sameGame ?? true)
  }
  return .failure(decoded.error ?? "Invalid invite.")
}

func formatShareInvite(game: Game, invite: String) -> String {
  guard let url = game.webLink else { return invite }
  let base = url.absoluteString
  if base.contains("#/") {
    return base + (base.contains("?") ? "&" : "?") + invite.dropFirst()
  }
  return base + invite
}

private func accessLabel(_ access: String) -> String {
  switch access {
  case "open": return "Open"
  case "follows": return "Follows"
  case "fof": return "Friends of friends"
  default: return "Invite link"
  }
}

private func joinPeerKey(from mode: String) -> String? {
  guard mode.hasPrefix("#join=") else { return nil }
  let body = mode.dropFirst("#join=".count)
  guard body.count >= 66 else { return nil }
  return String(body.prefix(44))
}

private func activityMatchesGame(_ item: Activity, game: Game) -> Bool {
  if item.title.caseInsensitiveCompare(game.manifest.title) == .orderedSame { return true }
  if let base = game.canonicalLink, let url = item.url {
    if url.hasPrefix(base) { return true }
    let legacyBase = base.replacingOccurrences(
      of: "https://games.iris.to/", with: "https://games.iris.to/#/")
    if url.hasPrefix(legacyBase) { return true }
  }
  return false
}

private func maxPlayerPresets(_ maxPlayers: Int) -> [Int] {
  let base = maxPlayers >= 32 ? [4, 8, 16, 32, 64] : [2, 4, 8, 16]
  var out = base.filter { $0 <= maxPlayers }
  if !out.contains(maxPlayers) { out.append(maxPlayers) }
  return out
}

struct MultiplayerView: View {
  enum Tab: String, CaseIterable {
    case host = "Host"
    case world = "Shared world"
    case sessions = "Open sessions"
  }

  let game: Game
  @ObservedObject var settings: GameSettings
  @ObservedObject var session: GameSession
  let onHost: (String, Int) -> String?
  let onCreateWorld: () -> Void
  let onCopyInvite: () -> Void
  let onSetMaxPlayers: (Int) -> String?
  let onKickPeer: (Int) -> String?
  let onJoinToken: (String) -> Void
  let onJoinLink: (String) -> Void
  let onDisconnect: (Bool) -> String?

  @State private var tab: Tab = .host
  @State private var hostAccess = "link"
  @State private var hostMaxPlayers = 2
  @State private var liveMaxPlayers = 2
  @State private var invite = ""
  @State private var error: String?
  @State private var sessions: [Activity]?
  @State private var loadingSessions = false
  @State private var showSettings = false
  @Environment(\.controlSize) private var controlSize

  private var compact: Bool { controlSize == .small }

  private var gameMaxPlayers: Int { game.manifest.effectiveMaxPlayers }
  private var isMeshWorld: Bool { game.manifest.netMode == "mesh" }
  private var needsSignIn: Bool {
    (hostAccess == "follows" || hostAccess == "fof") && settings.prefs.account == nil
  }

  private func submit(_ raw: String) {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    switch parseInvite(trimmed, currentLink: game.canonicalLink ?? game.link) {
    case .token(let token, let sameGame):
      error = nil
      if sameGame {
        onJoinToken(token)
      } else {
        onJoinLink(trimmed)
      }
    case .failure(let message):
      error = message
    }
  }

  private func loadSessions() {
    guard !loadingSessions else { return }
    loadingSessions = true
    error = nil
    Library.worker.async {
      let result = try? Library.request("resolve", "#/activity")
      DispatchQueue.main.async {
        loadingSessions = false
        guard let result else {
          error = "Could not load open sessions."
          return
        }
        if let message = result.error {
          error = message
          return
        }
        let now = UInt64(Date().timeIntervalSince1970)
        let open = (result.activity ?? []).filter { item in
          item.kind == "session" && item.expires > now
            && (item.url?.hasPrefix("https://games.iris.to/") == true)
        }
        sessions = open.filter { matchesCurrentGame($0) }
      }
    }
  }

  private func matchesCurrentGame(_ item: Activity) -> Bool {
    activityMatchesGame(item, game: game)
  }

  private func pill(_ text: String, accent: Bool = false) -> some View {
    Text(text)
      .font(.caption.weight(.semibold))
      .padding(.horizontal, 9).padding(.vertical, 4)
      .foregroundStyle(accent ? overlayAccent : .white.opacity(0.9))
      .background(
        accent ? overlayAccent.opacity(0.14) : Color.white.opacity(0.1),
        in: Capsule()
      )
  }

  private func rosterRow(_ player: PlayerView.SessionPlayer, canKick: Bool) -> some View {
    let peerMuted =
      !player.isSelf
      && session.isPeerMuted(
        peerId: player.peerId,
        pubkey: player.pubkey,
        overmuted: player.overmuted == true,
        autoMuteOvermuted: settings.prefs.auto_mute_overmuted
      )
    return HStack(spacing: 10) {
      Group {
        if let encoded = player.avatar, let data = Data(base64Encoded: encoded),
          let image = NSImage(data: data)
        {
          Image(nsImage: image).resizable()
        } else {
          Image(systemName: "person.crop.circle.fill").resizable().foregroundStyle(.secondary)
        }
      }
      .frame(width: 26, height: 26)
      .overlay(alignment: .bottomTrailing) {
        if player.checked {
          Image(systemName: "checkmark.circle.fill").font(.system(size: 12, weight: .bold))
            .symbolRenderingMode(.palette).foregroundStyle(.white, Color.blue)
            .background(.blue, in: Circle()).offset(x: 2, y: 1)
            .accessibilityLabel("Your profile")
        }
      }
      .opacity(peerMuted ? 0.6 : 1)
      Text(player.name).font(.callout).lineLimit(1).opacity(peerMuted ? 0.6 : 1)
      if player.isSelf && player.name != "You" { pill("You", accent: true) }
      if !peerMuted {
        SpeakingBadge(
          voice: session.voice, isSelf: player.isSelf, peerSpeaking: player.speaking == true)
      }
      Spacer(minLength: 0)
      if player.rttMs != nil || player.direct != nil {
        LinkStatLabel(rttMs: player.rttMs, direct: player.direct, size: 11.5)
      }
      if player.isHost { pill("Host") }
      if !player.isSelf {
        rosterMuteButton(player: player, peerMuted: peerMuted)
        if canKick && player.peerId > 0 {
          rosterKickButton(player: player)
        }
      }
    }
  }

  private func rosterMuteButton(player: PlayerView.SessionPlayer, peerMuted: Bool) -> some View {
    Button {
      session.toggleMutePeer(
        peerId: player.peerId,
        pubkey: player.pubkey,
        overmuted: player.overmuted == true,
        autoMuteOvermuted: settings.prefs.auto_mute_overmuted
      )
    } label: {
      Image(systemName: peerMuted ? "speaker.slash.fill" : "speaker.wave.2.fill")
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(peerMuted ? Color(red: 0.99, green: 0.65, blue: 0.65) : .white.opacity(0.8))
        .frame(width: 28, height: 28)
        .background(
          peerMuted ? Color.red.opacity(0.2) : Color.white.opacity(0.08),
          in: Circle()
        )
        .overlay(
          Circle().stroke(
            peerMuted ? Color.red.opacity(0.45) : Color.white.opacity(0.14),
            lineWidth: 1)
        )
    }
    .buttonStyle(.plain)
    .accessibilityLabel(peerMuted ? "Unmute \(player.name)" : "Mute \(player.name)")
    .help(
      peerMuted
        ? "Muted in this game (voice & chat) — click to unmute"
        : "Mute player’s in-game voice and chat")
  }

  private func rosterKickButton(player: PlayerView.SessionPlayer) -> some View {
    Button {
      if player.peerId > 0, player.peerId <= Int(UInt16.max) {
        session.voice.dropPeer(UInt16(player.peerId))
      }
      if let err = onKickPeer(player.peerId) {
        error = err
      }
    } label: {
      Image(systemName: "person.fill.xmark")
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(Color(red: 0.99, green: 0.65, blue: 0.65))
        .frame(width: 28, height: 28)
        .background(Color.red.opacity(0.14), in: Circle())
        .overlay(
          Circle().stroke(Color.red.opacity(0.35), lineWidth: 1)
        )
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Kick \(player.name)")
    .help("Disconnect \(player.name) from session")
  }

  private func rosterView(_ players: [PlayerView.SessionPlayer]) -> some View {
    let canKick = session.status?.role == 1 && session.status?.world != true
    return VStack(alignment: .leading, spacing: 6) {
      HStack {
        Text("Players").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
        Spacer()
        Toggle(
          "Show players in game",
          isOn: Binding(
            get: { settings.prefs.show_players },
            set: { _ in settings.update("show_players") })
        )
        .toggleStyle(.checkbox)
        .font(.caption)
        .foregroundStyle(.secondary)
      }
      LazyVStack(alignment: .leading, spacing: 9) {
        ForEach(players.indices, id: \.self) { i in
          rosterRow(players[i], canKick: canKick)
        }
      }
      .padding(10)
      .background(.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 10))
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: compact ? 8 : 14) {
      HStack {
        Text("Multiplayer").font(.system(size: 22, weight: .bold, design: .rounded))
        Spacer()
        if session.status != nil {
          Button {
            session.pinned.toggle()
          } label: {
            Label(
              session.pinned ? "Pinned" : "Pin session",
              systemImage: session.pinned ? "pin.fill" : "pin"
            )
            .foregroundStyle(session.pinned ? overlayAccent : .white)
          }
          .help("Keep a small session panel visible when switching apps")
          .accessibilityValue(session.pinned ? "Pinned" : "Unpinned")
        }
      }

      if let current = session.status {
        if current.role == 1 && !current.world {
          hostActiveView(current)
        } else {
          players(current)
          if current.world {
            Text(
              current.worldMode == "mesh"
                ? "Anyone with the link can join. Edits sync automatically."
                : "Anyone with the link can join. If the host leaves, another player takes over."
            )
            .font(.callout).foregroundStyle(.secondary)
          }
          HStack(spacing: 10) {
            if current.canInvite {
              Button {
                onCopyInvite()
              } label: {
                Label(
                  current.world ? "Copy world link" : "Copy invite",
                  systemImage: "link"
                )
                .font(.callout.weight(.semibold))
                .padding(.horizontal, 14).padding(.vertical, 7)
              }
              .buttonStyle(OverlayButton(emphasized: true, round: true))
            }
            Spacer()
            leaveButton("Play solo", restartSolo: true)
          }
        }
      } else {
        HStack(spacing: 4) {
          ForEach(Tab.allCases, id: \.self) { item in
            Button {
              tab = item
            } label: {
              Text(item.rawValue)
                .font(.system(size: 13, weight: .semibold, design: .rounded))
                .lineLimit(1).minimumScaleFactor(0.85)
                .foregroundStyle(tab == item ? overlayAccent : .white.opacity(0.75))
                .frame(maxWidth: .infinity, minHeight: compact ? 28 : 32)
                .background(
                  tab == item ? overlayAccent.opacity(0.12) : .clear,
                  in: RoundedRectangle(cornerRadius: 9)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(tab == item ? .isSelected : [])
          }
        }
        .padding(4)
        .background(.black.opacity(0.23), in: RoundedRectangle(cornerRadius: 12))
        .onChange(of: tab) { _, next in
          error = nil
          if next == .sessions && sessions == nil { loadSessions() }
        }

        switch tab {
        case .host: hostSetupTab
        case .world: worldSetupTab
        case .sessions: openSessionsTab
        }
      }

      if let error {
        Text(error).foregroundStyle(.red).font(.callout).fixedSize(
          horizontal: false, vertical: true)
      }
    }
    .padding(compact ? 14 : 22)
    .frame(maxWidth: .infinity, alignment: .leading)
    .sheet(isPresented: $showSettings) {
      SettingsView(settings: settings, onDone: { showSettings = false })
    }
    .onAppear {
      tab = .host
      hostMaxPlayers = gameMaxPlayers
      liveMaxPlayers = session.status?.maxPlayers ?? gameMaxPlayers
    }
  }

  private func players(_ current: PlayerView.Multiplayer) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 7) {
        if current.connected {
          pill(
            current.world
              ? "Shared world" : current.role == 1 ? accessLabel(current.access) : "Connected",
            accent: true)
        }
        if current.listed { pill("Listed") }
        if current.connected && (current.rttMs != nil || current.direct != nil) {
          LinkStatLabel(rttMs: current.rttMs, direct: current.direct, size: 11.5)
            .padding(.horizontal, 9).padding(.vertical, 4)
            .background(Color.white.opacity(0.1), in: Capsule())
        }
      }
      if !current.connected {
        Text("Connecting…").foregroundStyle(.secondary)
      } else {
        Text("The game continues while the overlay is open.")
          .font(.callout).foregroundStyle(.secondary)
        if let rows = current.playerRows, !rows.isEmpty {
          rosterView(rows)
        }
      }
    }
  }

  @ViewBuilder
  private func hostActiveView(_ current: PlayerView.Multiplayer) -> some View {
    players(current)
    if gameMaxPlayers > 2 {
      HStack {
        Text("Max players").font(.callout.weight(.medium))
        Spacer()
        Stepper(
          "\(liveMaxPlayers) / \(gameMaxPlayers)",
          value: $liveMaxPlayers,
          in: 2...gameMaxPlayers
        )
        .onChange(of: liveMaxPlayers) { _, next in
          if next != current.maxPlayers { error = onSetMaxPlayers(next) }
        }
      }
      .padding(10)
      .background(.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
    }
    if current.canInvite {
      Button {
        onCopyInvite()
      } label: {
        Label("Copy invite", systemImage: "link")
          .font(.callout.weight(.semibold))
          .frame(maxWidth: .infinity, minHeight: 36)
      }
      .buttonStyle(OverlayButton(emphasized: true))
    }
    HStack {
      leaveButton("Stop hosting", restartSolo: false)
      Spacer()
      leaveButton("Play solo", restartSolo: true)
    }
    Text("Play solo ends hosting and reopens your solo game.")
      .font(.caption).foregroundStyle(.secondary)
  }

  private func leaveButton(_ label: String, restartSolo: Bool) -> some View {
    Button(label) {
      error = onDisconnect(restartSolo)
    }
    .foregroundStyle(.red)
  }

  private var hostSetupTab: some View {
    VStack(alignment: .leading, spacing: compact ? 8 : 12) {
      LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 8) {
        accessCard("link", "Invite link", "Private · anyone with link")
        accessCard("open", "Open", "Listed · anyone can join")
        accessCard("follows", "Follows", "People you follow")
        accessCard("fof", "Friends of friends", "Friends & their friends")
      }

      if needsSignIn {
        HStack {
          Text("Sign in to limit access to your follows or friends of friends.")
            .font(.caption).foregroundStyle(.secondary)
          Spacer()
          Button("Sign in…") { showSettings = true }.controlSize(.small)
        }
        .padding(9)
        .background(.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
      }

      if gameMaxPlayers > 2 {
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Text("Max players").font(.callout.weight(.medium))
            Spacer()
            Stepper(
              "\(hostMaxPlayers) / \(gameMaxPlayers)", value: $hostMaxPlayers,
              in: 2...gameMaxPlayers)
          }
          HStack(spacing: 6) {
            ForEach(maxPlayerPresets(gameMaxPlayers), id: \.self) { preset in
              Button("\(preset)") { hostMaxPlayers = preset }
                .buttonStyle(.plain)
                .font(.caption.weight(.semibold))
                .padding(.horizontal, 10).padding(.vertical, 4)
                .foregroundStyle(hostMaxPlayers == preset ? overlayAccent : .white.opacity(0.8))
                .background(
                  hostMaxPlayers == preset
                    ? overlayAccent.opacity(0.16) : Color.white.opacity(0.08),
                  in: Capsule()
                )
            }
          }
        }
        .padding(.horizontal, 10).padding(.vertical, compact ? 6 : 10)
        .background(.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 10))
      }

      HStack {
        Button {
          error = nil
          if let failure = onHost(hostAccess, hostMaxPlayers) {
            error = failure
          } else {
            liveMaxPlayers = hostMaxPlayers
          }
        } label: {
          Label("Host online", systemImage: "person.2.fill").font(.headline).frame(
            maxWidth: .infinity, minHeight: 40)
        }
        .buttonStyle(OverlayButton(emphasized: true))
        .disabled(needsSignIn)
      }
    }
  }

  private func accessCard(_ id: String, _ title: String, _ subtitle: String) -> some View {
    let selected = hostAccess == id
    return Button {
      hostAccess = id
      error = nil
    } label: {
      VStack(alignment: .leading, spacing: 3) {
        Text(title).font(.callout.weight(.semibold))
        Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 10).padding(.vertical, compact ? 6 : 10)
      .background(
        selected ? overlayAccent.opacity(0.14) : Color.white.opacity(0.06),
        in: RoundedRectangle(cornerRadius: 10)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 10)
          .stroke(selected ? overlayAccent.opacity(0.75) : Color.white.opacity(0.1), lineWidth: 1)
      )
    }
    .buttonStyle(.plain)
  }

  private var worldSetupTab: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(
        isMeshWorld
          ? "Create a shared world. Anyone with the link can drop in anytime and edits sync automatically."
          : "Create a shared world. An online player hosts automatically and hands over if they leave."
      )
      .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)

      Button {
        onCreateWorld()
      } label: {
        Label("Create shared world", systemImage: "globe").font(.headline).frame(
          maxWidth: .infinity, minHeight: 40)
      }
      .buttonStyle(OverlayButton(emphasized: true))

      Divider()
      VStack(alignment: .leading, spacing: 6) {
        Text("Join shared world").font(.callout.weight(.medium))
        HStack {
          SecureField("Paste a world link", text: $invite).onSubmit { submit(invite) }
          Button("Join") { submit(invite) }
            .disabled(invite.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
    }
  }

  private var openSessionsTab: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("Open sessions").font(.callout.weight(.semibold))
        Spacer()
        Button(loadingSessions ? "Checking…" : "Refresh") { loadSessions() }
          .disabled(loadingSessions)
          .controlSize(.small)
      }

      if loadingSessions && (sessions == nil || sessions?.isEmpty == true) {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("Looking for open sessions…").font(.callout).foregroundStyle(.secondary)
        }
        .padding(.vertical, 6)
      } else if let sessions, !sessions.isEmpty {
        ScrollView {
          VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(sessions.enumerated()), id: \.offset) { _, item in
              HStack {
                VStack(alignment: .leading, spacing: 3) {
                  HStack(spacing: 6) {
                    SessionHost(item: item)
                    if let acc = item.access { pill(acc, accent: acc != "Open") }
                  }
                  if let p = item.players, let cap = item.maxPlayers {
                    Text("\(p) / \(cap) players").font(.caption).foregroundStyle(.secondary)
                  } else {
                    Text(item.detail).font(.caption).foregroundStyle(.secondary)
                  }
                }
                Spacer()
                if let url = item.url {
                  Button("Join") { submit(url) }.buttonStyle(.borderedProminent).controlSize(.small)
                }
              }
              .padding(10)
              .background(.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
            }
          }
        }
        .frame(maxHeight: 150)
      } else {
        Text("No open sessions for this game yet.")
          .font(.callout).foregroundStyle(.secondary).padding(.vertical, 6)
      }

      Divider()
      VStack(alignment: .leading, spacing: 6) {
        Text("Join with invite link or room code").font(.callout.weight(.medium))
        HStack {
          SecureField("Paste an invite link or room code", text: $invite).onSubmit {
            submit(invite)
          }
          Button("Join") { submit(invite) }
            .disabled(invite.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
    }
  }
}

struct SessionIssueView: View {
  let game: Game
  let reason: String
  let failedMode: String
  let onJoinToken: (String) -> Void
  let onJoinLink: (String) -> Void
  let onHostOpen: () -> Void
  let onRetry: () -> Void
  let onPlaySolo: () -> Void
  let onClose: () -> Void

  @State private var sessions: [Activity]?
  @State private var loadingSessions = false
  @State private var error: String?

  private func loadSessions() {
    guard !loadingSessions else { return }
    loadingSessions = true
    error = nil
    let excludedPeer = joinPeerKey(from: failedMode)
    Library.worker.async {
      let result = try? Library.request("resolve", "#/activity")
      DispatchQueue.main.async {
        loadingSessions = false
        guard let result else {
          sessions = []
          return
        }
        let now = UInt64(Date().timeIntervalSince1970)
        let open = (result.activity ?? []).filter { item in
          guard item.kind == "session", item.expires > now,
            let url = item.url, url.hasPrefix("https://games.iris.to/"),
            activityMatchesGame(item, game: game)
          else { return false }
          if let excludedPeer,
            url.contains("#join=\(excludedPeer)") || url.contains("join=\(excludedPeer)")
          {
            return false
          }
          return true
        }
        sessions = open
      }
    }
  }

  private func joinSession(_ url: String) {
    switch parseInvite(url, currentLink: game.canonicalLink ?? game.link) {
    case .token(let token, let sameGame):
      if sameGame {
        onJoinToken(token)
      } else {
        onJoinLink(url)
      }
    case .failure(let message):
      error = message
    }
  }

  private func pill(_ text: String, accent: Bool = false) -> some View {
    Text(text)
      .font(.caption.weight(.semibold))
      .padding(.horizontal, 9).padding(.vertical, 4)
      .foregroundStyle(accent ? overlayAccent : .white.opacity(0.9))
      .background(
        accent ? overlayAccent.opacity(0.14) : Color.white.opacity(0.1),
        in: Capsule()
      )
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text(game.manifest.title).font(.title2.bold())
        Spacer()
        Button("Library", action: onClose).keyboardShortcut(.cancelAction)
      }

      Text(reason)
        .font(.callout)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)

      VStack(alignment: .leading, spacing: 10) {
        HStack {
          Text("Open sessions").font(.callout.weight(.semibold))
          if let count = sessions?.count, count > 0 {
            pill("\(count)", accent: true)
          }
          Spacer()
          Button(loadingSessions ? "Checking…" : "Refresh") { loadSessions() }
            .disabled(loadingSessions)
            .controlSize(.small)
        }

        if loadingSessions && (sessions == nil || sessions?.isEmpty == true) {
          HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text("Looking for open sessions…").font(.callout).foregroundStyle(.secondary)
          }
          .padding(.vertical, 4)
        } else if let sessions, !sessions.isEmpty {
          ScrollView {
            VStack(alignment: .leading, spacing: 8) {
              ForEach(Array(sessions.enumerated()), id: \.offset) { _, item in
                HStack {
                  VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                      SessionHost(item: item)
                      if let acc = item.access { pill(acc, accent: acc != "Open") }
                    }
                    if let p = item.players, let cap = item.maxPlayers {
                      Text("\(p) / \(cap) players").font(.caption).foregroundStyle(.secondary)
                    } else {
                      Text(item.detail).font(.caption).foregroundStyle(.secondary)
                    }
                  }
                  Spacer()
                  if let url = item.url {
                    Button("Join") { joinSession(url) }
                      .buttonStyle(.borderedProminent)
                      .controlSize(.small)
                  }
                }
                .padding(10)
                .background(.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
              }
            }
          }
          .frame(maxHeight: 165)
        } else {
          Text("No other open sessions right now.")
            .font(.callout)
            .foregroundStyle(.secondary)
            .padding(.vertical, 4)
        }
      }
      .padding(12)
      .background(.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))

      HStack(spacing: 10) {
        Button("Host open game", action: onHostOpen)
          .buttonStyle(.borderedProminent)
        Button("Try again", action: onRetry)
        Button("Play solo", action: onPlaySolo)
      }

      if let error {
        Text(error).foregroundStyle(.red).font(.callout).fixedSize(
          horizontal: false, vertical: true)
      }
    }
    .padding(22)
    .frame(width: 470)
    .onAppear { loadSessions() }
  }
}
