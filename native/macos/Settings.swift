import AppKit
import SwiftUI

struct GameProfile: Decodable, Equatable {
  let name, npub: String
  let picture: String?
}

struct ProfileEditState: Decodable, Equatable {
  var saving = false
  var status: String?
  var error: String?
  var revision: UInt64 = 0
}

struct Preferences: Decodable {
  var profiles: [GameProfile] = []
  var selected: String?
  var account: GameProfile? { profiles.first { $0.npub == selected } }
  var show_presence = true
  var show_on_lan = true
  var disable_message_notices = false
  var requests = "recent"
  var muted = false
  var show_fps = false
  var disable_peers = false
  var mouse_sensitivity: Float = 1
  var hud_chat = true
  var show_overlay_hint = true
  var show_players = true
  var voice_listen = true
  var auto_mute_overmuted = true
  var voice_speak = false
  var voice_compressor = true
  var mic_mode = "ptt"
  var mic_device_id = ""
  var auto_check_updates = true
  var auto_install_updates = false
  var launch_on_startup = false
  var start_minimized = true
}

final class GameSettings: ObservableObject {
  private struct State: Decodable {
    let prefs: Preferences?
    let warning, error: String?
    let profile_edit: ProfileEditState?
  }
  private struct SocialState: Decodable {
    let threads: [Conversation]?
    let lan_peers: [LanPeer]?
    let connected, lan_enabled, lan_visible, signed_in: Bool?
    let incoming, error: String?
  }
  @Published private(set) var conversations: [Conversation] = []
  @Published private(set) var lanPeers: [LanPeer] = []
  @Published private(set) var connected = false
  @Published private(set) var lanEnabled = true
  @Published private(set) var lanVisible = true
  @Published private(set) var signedIn = false
  @Published private(set) var profileEdit = ProfileEditState()
  @Published var socialError: String?
  var openFriends: ((String?) -> Void)?
  var onMessage: ((String) -> Void)?
  var onProfileSaved: (() -> Void)?
  weak var updater: AppUpdater?
  private var polling: Timer?
  private var friendsPanelOpen = false
  private var profilePoll: Timer?
  private var profilePollTicks = 0
  private var profileSavePoll: Timer?

  private func syncPolling() {
    let shouldPoll = friendsPanelOpen || prefs.selected != nil
    if shouldPoll {
      if polling == nil {
        polling = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self] _ in
          self?.social("poll")
        }
        polling?.tolerance = 0.1
      }
    } else {
      polling?.invalidate()
      polling = nil
    }
  }

  func setFriendsOpen(_ open: Bool) {
    friendsPanelOpen = open
    social(open ? "browse:on" : "browse:off")
    syncPolling()
  }

  @discardableResult func social(_ command: String) -> Bool {
    guard let handle, let value = iris_friends_update(handle, command) else { return false }
    let raw = takeString(value)
    guard let snapshot = try? JSONDecoder().decode(SocialState.self, from: Data(raw.utf8)) else {
      return false
    }
    socialError = snapshot.error
    guard let threads = snapshot.threads else { return false }
    connected = snapshot.connected == true
    conversations = threads
    if let peers = snapshot.lan_peers { lanPeers = peers }
    if let enabled = snapshot.lan_enabled { lanEnabled = enabled }
    if let visible = snapshot.lan_visible { lanVisible = visible }
    if let signed = snapshot.signed_in { signedIn = signed }
    if let sender = snapshot.incoming { onMessage?(sender) }
    return true
  }
  func playedWith(_ roster: [PlayerView.Peer]) {
    guard prefs.account != nil, prefs.requests != "friends", !roster.isEmpty,
      let data = try? JSONEncoder().encode(roster.compactMap(\.pubkey)),
      let keys = String(data: data, encoding: .utf8)
    else { return }
    social("played:" + keys)
  }

  private let handle: UnsafeMutableRawPointer?
  @Published private(set) var prefs = Preferences()
  @Published var error: String?
  @Published var presented = false
  @Published var joinNotices = true {
    didSet {
      if ProcessInfo.processInfo.environment["IRIS_GAMES_TEST_HOME"] == nil {
        UserDefaults.standard.set(!joinNotices, forKey: "hidePlayerJoins")
      }
    }
  }

  init() {
    if ProcessInfo.processInfo.environment["IRIS_GAMES_TEST_HOME"] == nil {
      joinNotices = !UserDefaults.standard.bool(forKey: "hidePlayerJoins")
    }
    var failure: UnsafeMutablePointer<CChar>?
    handle = iris_settings_open(Library.store.path, &failure)
    if let failure { error = takeString(failure) } else {
      update("")
      scheduleProfileNameRefresh()
    }
  }
  deinit {
    polling?.invalidate()
    profilePoll?.invalidate()
    profileSavePoll?.invalidate()
    if let handle { iris_settings_close(handle) }
  }

  private func scheduleProfileNameRefresh() {
    guard handle != nil, !prefs.profiles.isEmpty else { return }
    profilePoll?.invalidate()
    profilePollTicks = 0
    profilePoll = Timer.scheduledTimer(withTimeInterval: 0.6, repeats: true) { [weak self] timer in
      guard let self else {
        timer.invalidate()
        return
      }
      self.profilePollTicks += 1
      let before = self.prefs.profiles.map(\.name)
      self.update("")
      let after = self.prefs.profiles.map(\.name)
      if after != before || self.profilePollTicks >= 12 {
        timer.invalidate()
        self.profilePoll = nil
      }
    }
    profilePoll?.tolerance = 0.2
  }

  var rawHandle: UnsafeMutableRawPointer? { handle }

  func lobby() -> UnsafeMutableRawPointer? { iris_lobby_open(handle) }

  private func syncProfileSavePolling() {
    if profileEdit.saving {
      if profileSavePoll == nil {
        profileSavePoll = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) {
          [weak self] _ in
          self?.update("")
        }
        profileSavePoll?.tolerance = 0.08
      }
    } else {
      profileSavePoll?.invalidate()
      profileSavePoll = nil
    }
  }

  func saveProfile(name: String, picture: String, imagePath: String?) {
    var payload: [String: String] = ["name": name, "picture": picture]
    if let imagePath, !imagePath.isEmpty {
      payload["image_path"] = imagePath
    }
    guard let data = try? JSONEncoder().encode(payload),
      let json = String(data: data, encoding: .utf8)
    else {
      error = "Could not encode profile update."
      return
    }
    update("edit_profile:" + json)
  }

  func update(_ action: String) {
    guard let handle else { return }
    let raw = takeString(iris_settings_update(handle, action))
    let decoded = try? JSONDecoder().decode(State.self, from: Data(raw.utf8))
    guard let state = decoded, let prefs = state.prefs else {
      error = decoded?.error ?? "Could not read settings."
      return
    }
    error = state.warning
    let prevEdit = self.profileEdit
    if let edit = state.profile_edit {
      self.profileEdit = edit
      syncProfileSavePolling()
      if edit.revision != prevEdit.revision && !edit.saving && edit.error == nil {
        onProfileSaved?()
      }
    }
    let changed =
      self.prefs.selected != prefs.selected || self.prefs.show_presence != prefs.show_presence
      || self.prefs.show_on_lan != prefs.show_on_lan
      || self.prefs.disable_peers != prefs.disable_peers
      || self.prefs.requests != prefs.requests
    self.prefs = prefs
    if changed {
      if action.hasPrefix("import:") || action.hasPrefix("select:") {
        scheduleProfileNameRefresh()
      }
      social("read")
      syncPolling()
    }
  }
}

struct MicLevelBar: View {
  let level: Float
  let noSignal: Bool
  var active: Bool = true
  var compact: Bool = false

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      GeometryReader { geo in
        let clamped = max(0, min(1, CGFloat(level)))
        ZStack(alignment: .leading) {
          Capsule()
            .fill(Color.white.opacity(0.12))
          Capsule()
            .fill(
              noSignal
                ? Color.orange
                : (clamped > 0.75 ? Color.yellow : Color(red: 0.48, green: 0.94, blue: 0.56))
            )
            .frame(width: active ? max(0, geo.size.width * clamped) : 0)
            .animation(.linear(duration: 0.06), value: clamped)
        }
      }
      .frame(height: compact ? 5 : 6)
      if noSignal {
        Label(
          "No mic signal — check input device or macOS microphone permission",
          systemImage: "exclamationmark.triangle.fill"
        )
        .font(.caption)
        .foregroundStyle(Color.orange)
      }
    }
  }
}

struct UpdatesSettingsSection: View {
  @ObservedObject var settings: GameSettings
  @ObservedObject var updater: AppUpdater

  var body: some View {
    let view = updater.view
    Section {
      HStack(alignment: .center, spacing: 10) {
        VStack(alignment: .leading, spacing: 2) {
          Text(view.currentVersion.isEmpty ? "Iris Games" : "Iris Games v\(view.currentVersion)")
            .font(.headline)
          Text(statusSubtitle(for: view))
            .font(.caption)
            .foregroundStyle(statusColor(for: view.step))
            .lineLimit(2)
            .help(view.diagnostic ?? "")
        }
        Spacer()
        if view.busy {
          ProgressView().controlSize(.small)
        } else {
          if let action = view.actionLabel {
            Button(action) { updater.performAction() }
              .controlSize(.small)
          }
          Button("Check now") { updater.checkNow() }
            .controlSize(.small)
            .disabled(!view.canCheck)
        }
      }
      if view.busy && view.step != "checking" {
        if let progress = view.progress {
          ProgressView(value: progress)
            .progressViewStyle(.linear)
        }
        if let detail = view.detail, !detail.isEmpty {
          Text(detail).font(.caption).foregroundStyle(.secondary)
        }
      }
      if view.step == "failed", let secondary = view.secondaryActionLabel {
        HStack {
          if let detail = view.detail, !detail.isEmpty {
            Text(detail).font(.caption).foregroundStyle(.secondary)
          }
          Spacer()
          Button(secondary) { updater.performSecondaryAction() }
            .controlSize(.small)
        }
      }
      Toggle(
        "Check for updates automatically",
        isOn: Binding(
          get: { settings.prefs.auto_check_updates },
          set: { _ in
            settings.update("auto_check_updates")
            updater.poll()
          })
      )
      Toggle(
        "Install updates automatically",
        isOn: Binding(
          get: { settings.prefs.auto_install_updates },
          set: { _ in
            settings.update("auto_install_updates")
            updater.poll()
          })
      )
    } header: {
      Text("Updates")
    } footer: {
      Text(
        "Checks for verified app updates automatically. Automatic installation waits until you return to the library."
      )
    }
  }

  private func statusSubtitle(for view: UpdateView) -> String {
    if !view.status.isEmpty {
      if view.step == "up_to_date", let checked = view.lastCheckedLabel {
        return "\(view.status) · \(checked)"
      }
      return view.status
    }
    if let checked = view.lastCheckedLabel {
      return checked
    }
    return settings.prefs.auto_check_updates
      ? "Automatic update checks enabled"
      : "Automatic update checks off"
  }

  private func statusColor(for step: String) -> Color {
    switch step {
    case "available", "updated": return .green
    case "failed": return .orange
    default: return .secondary
    }
  }
}

struct SettingsView: View {
  @ObservedObject var settings: GameSettings
  var onDone: (() -> Void)?
  @State private var key = ""
  @State private var adding = false
  @StateObject private var micMonitor = MicDeviceMonitor()
  @StateObject private var micTester = MicTester()

  private func signIn() {
    settings.update("import:" + key)
    key = ""
    if settings.error == nil { adding = false }
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text("Settings").font(.title2.bold())
        Spacer()
        Button("Done") { if let onDone { onDone() } else { settings.presented = false } }
          .keyboardShortcut(.cancelAction)
      }.padding(.horizontal, 22).padding(.top, 20)
      Form {
        Section {
          if settings.prefs.account == nil {
            Label("Playing as guest", systemImage: "person.crop.circle")
          }
          ForEach(settings.prefs.profiles, id: \.npub) { profile in
            let current = settings.prefs.selected == profile.npub
            HStack {
              Button {
                settings.update("select:" + profile.npub)
              } label: {
                HStack {
                  Image(systemName: current ? "checkmark.circle.fill" : "person.crop.circle.fill")
                    .font(.title2).foregroundStyle(current ? Color.green : Color.secondary)
                  Text(profile.name).font(.headline).lineLimit(1)
                }.contentShape(Rectangle())
              }.buttonStyle(.plain).help(current ? "Current profile" : "Switch profile")
              Spacer()
              if current {
                Button("Sign out") { settings.update("signout") }
              }
            }
          }
          if adding {
            SecureField("Secret key (nsec1…)", text: $key).onSubmit(signIn)
            HStack {
              Button("Sign in", action: signIn).disabled(key.isEmpty)
              Button("Cancel") {
                key = ""
                adding = false
                settings.error = nil
              }
            }
          } else {
            HStack {
              Button("Create profile") { settings.update("create") }
              Button("Sign in with a key") { adding = true }
            }
          }
          if let message = settings.error {
            Text(message).foregroundStyle(.red)
          }
        } header: {
          Text("Accounts")
        } footer: {
          Text(
            "Keys stay in Keychain. Names are generated locally. Each profile has separate saves on this Mac."
          )
        }
        Section {
          Toggle(
            "Online status (friends only)",
            isOn: Binding(
              get: { settings.prefs.show_presence }, set: { _ in settings.update("presence") })
          )
          .disabled(settings.prefs.account == nil)
          Toggle(
            "Visible on local network",
            isOn: Binding(
              get: { settings.prefs.show_on_lan && !settings.prefs.disable_peers },
              set: { _ in settings.update("lan_presence") })
          )
          .disabled(
            settings.prefs.account == nil || !settings.prefs.show_presence
              || settings.prefs.disable_peers
          )
          Picker(
            "Friend requests",
            selection: Binding(
              get: { settings.prefs.requests }, set: { settings.update("requests:" + $0) })
          ) {
            Text("Everyone").tag("everyone")
            Text("Recent players").tag("recent")
            Text("Off").tag("off")
          }
          Toggle(
            "Direct message alerts",
            isOn: Binding(
              get: { !settings.prefs.disable_message_notices },
              set: { _ in settings.update("messages") }))
        } header: {
          Text("Privacy")
        } footer: {
          Text(
            "Only accepted friends see when you’re online. Turn off to appear invisible while still seeing online friends and nearby players. Visible on local network lets people on the same network find and message you directly."
          )
        }
        Section {
          Toggle(
            "Game sound",
            isOn: Binding(get: { !settings.prefs.muted }, set: { _ in settings.update("sound") }))
          VStack(alignment: .leading, spacing: 6) {
            HStack {
              Text("Mouse sensitivity")
              Spacer()
              Text(String(format: "%.2f×", settings.prefs.mouse_sensitivity))
                .monospacedDigit()
                .foregroundStyle(.secondary)
              if abs(settings.prefs.mouse_sensitivity - 1) > 0.001 {
                Button("Reset") { settings.update("sensitivity:1.00") }
                  .buttonStyle(.borderless)
              }
            }
            Slider(
              value: Binding(
                get: { Double(settings.prefs.mouse_sensitivity) },
                set: { next in
                  if abs(Float(next) - settings.prefs.mouse_sensitivity) >= 0.005 {
                    settings.update(String(format: "sensitivity:%.2f", next))
                  }
                }),
              in: 0.1...3.0,
              step: 0.05)
          }
          Toggle("Show player join notifications", isOn: $settings.joinNotices)
          Toggle(
            "Show in-game chat HUD",
            isOn: Binding(
              get: { settings.prefs.hud_chat }, set: { _ in settings.update("hud_chat") }))
          Toggle(
            "Show players in game",
            isOn: Binding(
              get: { settings.prefs.show_players }, set: { _ in settings.update("show_players") }))
          Toggle(
            "Show Shift+Tab overlay hint",
            isOn: Binding(
              get: { settings.prefs.show_overlay_hint },
              set: { _ in settings.update("overlay_hint") }))
          Toggle(
            "Use peers for store downloads",
            isOn: Binding(
              get: { !settings.prefs.disable_peers }, set: { _ in settings.update("peers") }))
        } header: {
          Text("Games")
        } footer: {
          Text(
            "Turn off peer connections to use only relays and mirrors for the store. Multiplayer uses a temporary identity."
          )
        }
        Section {
          Toggle(
            "Listen to in-game voice",
            isOn: Binding(
              get: { settings.prefs.voice_listen }, set: { _ in settings.update("voice_listen") }))
          Toggle(
            "Auto-mute overmuted players",
            isOn: Binding(
              get: { settings.prefs.auto_mute_overmuted },
              set: { _ in settings.update("auto_mute_overmuted") }))
          Toggle(
            "Enable microphone in multiplayer",
            isOn: Binding(
              get: { settings.prefs.voice_speak }, set: { _ in settings.update("voice_speak") }))
          Picker(
            "Microphone mode",
            selection: Binding(
              get: { settings.prefs.mic_mode }, set: { settings.update("mic_mode:" + $0) })
          ) {
            Text("Push to talk (hold V)").tag("ptt")
            Text("Voice activity (auto)").tag("open")
          }
          Toggle(
            "Voice cleanup",
            isOn: Binding(
              get: { settings.prefs.voice_compressor },
              set: { _ in settings.update("voice_compressor") }))
          Picker(
            "Microphone",
            selection: Binding(
              get: { settings.prefs.mic_device_id },
              set: { next in
                settings.update("mic_device:" + next)
                micTester.setDevice(next)
              })
          ) {
            Text("System default").tag("")
            ForEach(micMonitor.devices) { dev in
              Text(dev.name).tag(dev.uid)
            }
          }
          VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
              Button(micTester.active ? "Stop test" : "Test mic") {
                micTester.toggle(deviceUID: settings.prefs.mic_device_id)
              }
              .controlSize(.small)
              MicLevelBar(
                level: micTester.level,
                noSignal: micTester.noSignal,
                active: micTester.active
              )
            }
            if let micErr = micTester.error {
              Text(micErr).font(.caption).foregroundStyle(.red)
            }
          }
        } header: {
          Text("Voice & mic")
        } footer: {
          Text(
            "Private to current players in your game. Voice activity transmits continuously when speech is detected. Voice cleanup reduces background noise, boosts quiet speech, and softens loud peaks."
          )
        }
        Section {
          Toggle(
            "Start Iris Games on startup",
            isOn: Binding(
              get: { settings.prefs.launch_on_startup },
              set: { _ in settings.update("launch_on_startup") }))
          Toggle(
            "Start minimized",
            isOn: Binding(
              get: { settings.prefs.start_minimized },
              set: { _ in settings.update("start_minimized") }))
        } header: {
          Text("Startup")
        } footer: {
          Text(
            "Opens Iris Games automatically when you sign in. With Start minimized on, startup launch opens minimized to the Dock."
          )
        }
        if let updater = settings.updater {
          UpdatesSettingsSection(settings: settings, updater: updater)
        }
      }.formStyle(.grouped).toggleStyle(.switch)
    }
    .frame(width: 470, height: 610)
    .onAppear { micMonitor.refresh() }
    .onDisappear {
      key = ""
      micTester.stop()
    }
  }
}
