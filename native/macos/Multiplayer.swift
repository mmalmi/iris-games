import AppKit
import SwiftUI

private let mpAccent = Color(red: 0.84, green: 1.0, blue: 0.47)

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
  guard let dot = body.firstIndex(of: ".") else { return nil }
  let peer = String(body[..<dot])
  return peer.isEmpty ? nil : peer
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
  let initialOnline: Bool
  let statusProvider: () -> PlayerView.Multiplayer?
  let onHost: (String, Int) -> String?
  let onCreateWorld: () -> Void
  let onSetMaxPlayers: (Int) -> String?
  let onJoinToken: (String) -> Void
  let onJoinLink: (String) -> Void
  let onCopyInvite: () -> Bool
  let onDisconnect: () -> String?
  let onClose: () -> Void

  @State private var tab: Tab
  @State private var isOnline: Bool
  @State private var hostAccess = "link"
  @State private var hostMaxPlayers: Int
  @State private var liveMaxPlayers: Int
  @State private var invite = ""
  @State private var error: String?
  @State private var copied = false
  @State private var status: PlayerView.Multiplayer?
  @State private var sessions: [Activity]?
  @State private var loadingSessions = false
  @State private var showSettings = false

  init(
    game: Game,
    settings: GameSettings,
    online: Bool,
    statusProvider: @escaping () -> PlayerView.Multiplayer?,
    onHost: @escaping (String, Int) -> String?,
    onCreateWorld: @escaping () -> Void,
    onSetMaxPlayers: @escaping (Int) -> String?,
    onJoinToken: @escaping (String) -> Void,
    onJoinLink: @escaping (String) -> Void,
    onCopyInvite: @escaping () -> Bool,
    onDisconnect: @escaping () -> String?,
    onClose: @escaping () -> Void
  ) {
    self.game = game
    self.settings = settings
    self.initialOnline = online
    self.statusProvider = statusProvider
    self.onHost = onHost
    self.onCreateWorld = onCreateWorld
    self.onSetMaxPlayers = onSetMaxPlayers
    self.onJoinToken = onJoinToken
    self.onJoinLink = onJoinLink
    self.onCopyInvite = onCopyInvite
    self.onDisconnect = onDisconnect
    self.onClose = onClose
    let cap = game.manifest.effectiveMaxPlayers
    _tab = State(initialValue: game.manifest.netMode == "host" ? .host : .world)
    _isOnline = State(initialValue: online)
    _hostMaxPlayers = State(initialValue: cap)
    _liveMaxPlayers = State(initialValue: cap)
  }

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
      .foregroundStyle(accent ? mpAccent : .white.opacity(0.9))
      .background(
        accent ? mpAccent.opacity(0.14) : Color.white.opacity(0.1),
        in: Capsule()
      )
  }

  private func rosterView(_ title: String, peers: [PlayerView.Peer]) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(title).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
      VStack(alignment: .leading, spacing: 4) {
        ForEach(peers) { peer in
          HStack(spacing: 6) {
            Image(systemName: peer.isHost ? "crown.fill" : "person.fill")
              .font(.caption).foregroundStyle(peer.isHost ? mpAccent : .secondary)
            Text(peer.name).font(.callout).lineLimit(1)
            if peer.isHost {
              Text("Host").font(.caption2).foregroundStyle(.secondary)
            }
          }
        }
      }
      .padding(8)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Label("Multiplayer", systemImage: "person.2.fill").font(.title2.bold())
        Spacer()
        Button("Close", action: onClose).keyboardShortcut(.cancelAction)
      }

      if isOnline {
        let current = status ?? statusProvider()
        if current?.world == true {
          worldActiveView(current)
        } else if current?.role == 1 {
          hostActiveView(current)
        } else {
          clientActiveView(current)
        }
      } else {
        Picker("", selection: $tab) {
          ForEach(Tab.allCases, id: \.self) { t in
            Text(t.rawValue).tag(t)
          }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .onChange(of: tab) { _, next in
          error = nil
          if next == .sessions && sessions == nil { loadSessions() }
        }

        switch tab {
        case .host: hostSetupTab
        case .world: worldSetupTab
        case .sessions: openSessionsTab
        }

        Text("Direct connections can reveal your IP address to other players.")
          .font(.caption).foregroundStyle(.secondary)
      }

      if let error {
        Text(error).foregroundStyle(.red).font(.callout).fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(22)
    .frame(width: 470)
    .sheet(isPresented: $showSettings) { SettingsView(settings: settings) }
    .onAppear {
      if isOnline {
        let current = statusProvider()
        status = current
        if let cap = current?.maxPlayers, cap >= 2 { liveMaxPlayers = cap }
      }
    }
    .task(id: isOnline) {
      while isOnline && !Task.isCancelled {
        status = statusProvider()
        do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
      }
    }
  }

  @ViewBuilder
  private func hostActiveView(_ current: PlayerView.Multiplayer?) -> some View {
    let total = (current?.peers ?? 0) + 1
    let limit = current?.maxPlayers ?? liveMaxPlayers
    let shareText = current.map { formatShareInvite(game: game, invite: $0.invite) } ?? ""
    HStack(spacing: 6) {
      pill(accessLabel(current?.access ?? hostAccess), accent: true)
      pill("\(total) / \(limit) players")
      if current?.listed == true { pill("Listed in Open sessions") }
    }
    Text(
      current?.connected == true
        ? "Hosting on this Mac (\(total) / \(limit) players). Background stepping stays active while open."
        : (current?.detail ?? "Connecting…")
    )
    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)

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
          error = onSetMaxPlayers(next)
        }
      }
      .padding(10)
      .background(.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
    }

    if !shareText.isEmpty {
      VStack(alignment: .leading, spacing: 5) {
        Text("Invite link").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
        TextField("", text: .constant(shareText))
          .textFieldStyle(.roundedBorder)
          .font(.system(.caption, design: .monospaced))
      }
    }

    if let roster = current?.roster, !roster.isEmpty {
      rosterView("Connected players", peers: roster)
    }

    HStack(spacing: 10) {
      Button {
        copied = onCopyInvite()
      } label: {
        Label(copied ? "Invite copied" : "Copy invite", systemImage: "doc.on.doc.fill")
      }
      .buttonStyle(.borderedProminent)
      .disabled(current?.canInvite != true)
      Button("Stop hosting") {
        if let failure = onDisconnect() {
          error = failure
        } else {
          copied = false
          status = nil
          isOnline = false
        }
      }
      Spacer()
      Button("Resume", action: onClose)
    }
  }

  @ViewBuilder
  private func worldActiveView(_ current: PlayerView.Multiplayer?) -> some View {
    let total = (current?.peers ?? 0) + 1
    let shareText = current.map { formatShareInvite(game: game, invite: $0.invite) } ?? ""
    HStack(spacing: 6) {
      pill(
        current?.worldMode == "mesh"
          ? "Shared world"
          : (current?.role == 1 ? "Shared world · Hosting" : "Shared world"),
        accent: true
      )
      pill("\(total) \(total == 1 ? "player" : "players")")
    }
    Text(
      current?.worldMode == "mesh"
        ? "Anyone with this link can drop in anytime and edits stay in sync automatically."
        : (current?.role == 1
          ? "Your Mac is hosting this shared world. If you leave, another online player automatically takes over."
          : "Connected to this shared world. If the host leaves, another online player automatically takes over.")
    )
    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)

    if !shareText.isEmpty {
      VStack(alignment: .leading, spacing: 5) {
        Text("Shared world link").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
        TextField("", text: .constant(shareText))
          .textFieldStyle(.roundedBorder)
          .font(.system(.caption, design: .monospaced))
      }
    }

    if let roster = current?.roster, !roster.isEmpty {
      rosterView("Connected players", peers: roster)
    }

    HStack(spacing: 10) {
      Button {
        copied = onCopyInvite()
      } label: {
        Label(copied ? "World link copied" : "Copy world link", systemImage: "doc.on.doc.fill")
      }
      .buttonStyle(.borderedProminent)
      .disabled(current?.canInvite != true)
      Button("Leave world") {
        if let failure = onDisconnect() { error = failure }
      }
      Spacer()
      Button("Resume", action: onClose)
    }
  }

  @ViewBuilder
  private func clientActiveView(_ current: PlayerView.Multiplayer?) -> some View {
    Text(
      current?.connected == true
        ? "Connected to host running \(game.manifest.title)."
        : (current?.detail ?? "Connecting…")
    )
    .font(.callout).foregroundStyle(.secondary)

    if let roster = current?.roster, !roster.isEmpty {
      rosterView("Players in session", peers: roster)
    }

    HStack(spacing: 10) {
      Button("Disconnect") {
        if let failure = onDisconnect() { error = failure }
      }
      Spacer()
      Button("Resume", action: onClose).buttonStyle(.borderedProminent)
    }
  }

  private var hostSetupTab: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("Host directly from your Mac—no separate game server needed.")
        .font(.callout).foregroundStyle(.secondary)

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
            Stepper("\(hostMaxPlayers) / \(gameMaxPlayers)", value: $hostMaxPlayers, in: 2...gameMaxPlayers)
          }
          HStack(spacing: 6) {
            ForEach(maxPlayerPresets(gameMaxPlayers), id: \.self) { preset in
              Button("\(preset)") { hostMaxPlayers = preset }
                .buttonStyle(.plain)
                .font(.caption.weight(.semibold))
                .padding(.horizontal, 10).padding(.vertical, 4)
                .foregroundStyle(hostMaxPlayers == preset ? mpAccent : .white.opacity(0.8))
                .background(
                  hostMaxPlayers == preset ? mpAccent.opacity(0.16) : Color.white.opacity(0.08),
                  in: Capsule()
                )
            }
          }
        }
        .padding(10)
        .background(.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 10))
      }

      HStack {
        Button {
          error = nil
          if let failure = onHost(hostAccess, hostMaxPlayers) {
            error = failure
          } else {
            copied = false
            liveMaxPlayers = hostMaxPlayers
            isOnline = true
            status = statusProvider()
          }
        } label: {
          Label("Host online", systemImage: "person.2.fill").frame(maxWidth: .infinity)
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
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
      .padding(10)
      .background(
        selected ? mpAccent.opacity(0.14) : Color.white.opacity(0.06),
        in: RoundedRectangle(cornerRadius: 10)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 10)
          .stroke(selected ? mpAccent.opacity(0.75) : Color.white.opacity(0.1), lineWidth: 1)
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
        Label("Create shared world", systemImage: "globe").frame(maxWidth: .infinity)
      }
      .buttonStyle(.borderedProminent)
      .controlSize(.large)

      Divider()
      VStack(alignment: .leading, spacing: 6) {
        Text("Join shared world").font(.callout.weight(.medium))
        HStack {
          SecureField("World link or #world=…", text: $invite).onSubmit { submit(invite) }
          Button("Join") { submit(invite) }
            .disabled(invite.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
    }
  }

  private var openSessionsTab: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("Open \(game.manifest.title) worlds").font(.callout.weight(.semibold))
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
                    Text(item.host ?? item.title).font(.callout.weight(.semibold)).lineLimit(1)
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
          SecureField("Invite link or #join=…", text: $invite).onSubmit { submit(invite) }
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
            url.contains("#join=\(excludedPeer).") || url.contains("join=\(excludedPeer).")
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
      .foregroundStyle(accent ? mpAccent : .white.opacity(0.9))
      .background(
        accent ? mpAccent.opacity(0.14) : Color.white.opacity(0.1),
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
                      Text(item.host ?? item.title).font(.callout.weight(.semibold)).lineLimit(1)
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
        Text(error).foregroundStyle(.red).font(.callout).fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(22)
    .frame(width: 470)
    .onAppear { loadSessions() }
  }
}
