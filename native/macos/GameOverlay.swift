import AppKit
import SwiftUI
import UniformTypeIdentifiers

let overlayAccent = Color(red: 0.84, green: 1, blue: 0.47)
let latencyGood = Color(red: 0.66, green: 0.96, blue: 0.64)
let latencyWarn = Color(red: 0.98, green: 0.75, blue: 0.14)
let latencyBad = Color(red: 0.97, green: 0.44, blue: 0.44)
private let ink = Color(red: 0.045, green: 0.049, blue: 0.104)
private let panelColor = Color(red: 0.085, green: 0.09, blue: 0.16)

func latencyColor(_ rttMs: Int) -> Color {
  if rttMs < 50 { return latencyGood }
  if rttMs <= 120 { return latencyWarn }
  return latencyBad
}

func linkColor(_ direct: Bool) -> Color {
  direct ? latencyGood : latencyWarn
}

struct LinkStatLabel: View {
  let rttMs: Int?
  let direct: Bool?
  var size: CGFloat = 12

  var body: some View {
    HStack(spacing: 4) {
      if let rttMs {
        Text("\(rttMs) ms").foregroundStyle(latencyColor(rttMs))
      }
      if rttMs != nil && direct != nil {
        Text("·").foregroundStyle(.white.opacity(0.45))
      }
      if let direct {
        Text(direct ? "Direct" : "Relay").foregroundStyle(linkColor(direct))
      }
    }
    .font(.system(size: size, weight: .semibold, design: .monospaced))
  }
}

extension PlayerView.Multiplayer {
  var players: Int { max(roster.count, peers) + 1 }

  var label: String {
    guard connected else { return "Connecting…" }
    let kind = world ? "Shared world" : "Online"
    if role == 1 && !world { return "Hosting  ·  \(players) / \(maxPlayers) players" }
    return "\(kind)  ·  \(players) \(players == 1 ? "player" : "players")"
  }
}

struct SpeakingBadge: View {
  @ObservedObject var voice: VoiceEngine
  let isSelf: Bool
  let peerSpeaking: Bool

  var body: some View {
    if peerSpeaking || (isSelf && voice.localTalking) {
      Image(systemName: "mic.fill")
        .font(.system(size: 11, weight: .bold))
        .foregroundStyle(overlayAccent)
        .help("Speaking")
    }
  }
}

final class GameSession: ObservableObject {
  enum Page { case menu, controls, multiplayer, chat, profile }
  enum Action: CaseIterable {
    case resume, chat, invite, multiplayer, controls, browser, library, quit
  }
  @Published var page = Page.menu
  @Published var selected: Action?
  @Published var status: PlayerView.Multiplayer?
  @Published var availableUpdate: PlayerView.GameUpdate?
  @Published var dismissedUpdateKey = ""
  @Published var updatingGame = false
  @Published var updateError: String?

  var showFloatingUpdate: Bool {
    guard let update = availableUpdate else { return false }
    return updatingGame || update.releaseKey != dismissedUpdateKey
  }
  @Published var pinned = false
  @Published var fullscreen = false
  @Published var sensitivity: Float = 1
  @Published var fps = 0
  @Published var chatMessages: [PlayerView.ChatMessage] = []
  var allChatMessages: [PlayerView.ChatMessage] = []
  @Published var chatUnread = 0
  @Published var chatSeq: UInt64 = 0
  @Published var mutedPeers: Set<Int> = []
  @Published var mutedPubkeys: Set<String> = []
  @Published var unmutedPeers: Set<Int> = []
  @Published var unmutedPubkeys: Set<String> = []
  @Published var wantsPointerLock = false
  @Published var pointerCaptured = false
  @Published var windowFocused = true
  @Published var overlayOpen = false
  @Published var slowGame = false
  @Published var slowSnoozed = false
  @Published var pttHeld = false
  @Published var micActivated = false
  private var slowSnoozeTimer: Timer?
  let voice = VoiceEngine()

  let game: Game
  init(_ game: Game) { self.game = game }

  func setSlowGame(_ slow: Bool) {
    slowGame = slow
    if !slow {
      slowSnoozed = false
      slowSnoozeTimer?.invalidate()
      slowSnoozeTimer = nil
    }
  }

  func waitOnSlowGame() {
    slowSnoozed = true
    slowSnoozeTimer?.invalidate()
    slowSnoozeTimer = Timer.scheduledTimer(withTimeInterval: 15, repeats: false) { [weak self] _ in
      guard let self else { return }
      self.slowSnoozeTimer = nil
      if self.slowGame { self.slowSnoozed = false }
    }
  }

  func peerPubkey(_ peerId: Int, fallback: String? = nil) -> String? {
    fallback ?? status?.roster.first(where: { $0.peerId == peerId })?.pubkey
  }

  func peerOvermuted(_ peerId: Int, pubkey: String?) -> Bool {
    if let rows = status?.playerRows {
      if let match = rows.first(where: { !$0.isSelf && $0.peerId == peerId }) {
        return match.overmuted == true
      }
    }
    return false
  }

  func isPeerMuted(peerId: Int, pubkey: String?, overmuted: Bool? = nil, autoMuteOvermuted: Bool) -> Bool {
    let resolvedPubkey = peerPubkey(peerId, fallback: pubkey)
    if mutedPeers.contains(peerId) { return true }
    if let resolvedPubkey, mutedPubkeys.contains(resolvedPubkey) { return true }
    let isOvermuted = overmuted ?? peerOvermuted(peerId, pubkey: resolvedPubkey)
    if autoMuteOvermuted && isOvermuted {
      if unmutedPeers.contains(peerId) { return false }
      if let resolvedPubkey, unmutedPubkeys.contains(resolvedPubkey) { return false }
      return true
    }
    return false
  }

  func toggleMutePeer(peerId: Int, pubkey: String?, overmuted: Bool, autoMuteOvermuted: Bool) {
    let resolvedPubkey = peerPubkey(peerId, fallback: pubkey)
    let currentlyMuted = isPeerMuted(
      peerId: peerId, pubkey: resolvedPubkey, overmuted: overmuted, autoMuteOvermuted: autoMuteOvermuted)
    if currentlyMuted {
      mutedPeers.remove(peerId)
      if let resolvedPubkey { mutedPubkeys.remove(resolvedPubkey) }
      if autoMuteOvermuted && overmuted {
        unmutedPeers.insert(peerId)
        if let resolvedPubkey { unmutedPubkeys.insert(resolvedPubkey) }
      }
    } else {
      unmutedPeers.remove(peerId)
      if let resolvedPubkey { unmutedPubkeys.remove(resolvedPubkey) }
      mutedPeers.insert(peerId)
      if let resolvedPubkey { mutedPubkeys.insert(resolvedPubkey) }
      voice.dropPeer(UInt16(clamping: peerId))
    }
    refreshVisibleChat(autoMuteOvermuted: autoMuteOvermuted)
  }

  func refreshVisibleChat(autoMuteOvermuted: Bool) {
    chatMessages = allChatMessages.filter { msg in
      msg.mine
        || !isPeerMuted(
          peerId: msg.peerId, pubkey: msg.pubkey, autoMuteOvermuted: autoMuteOvermuted)
    }
  }

  func clearPeerMutes() {
    mutedPeers.removeAll()
    mutedPubkeys.removeAll()
    unmutedPeers.removeAll()
    unmutedPubkeys.removeAll()
  }

  var needsClickToPlay: Bool { (wantsPointerLock && !pointerCaptured) || !windowFocused }

  var actions: [Action] {
    Action.allCases.filter {
      switch $0 {
      case .chat: return status != nil
      case .invite: return status?.canInvite == true
      case .multiplayer: return game.manifest.multiplayer
      case .browser: return game.webLink != nil
      default: return true
      }
    }
  }

  func move(_ step: Int) {
    let rows = actions
    let i = selected.flatMap { rows.firstIndex(of: $0) } ?? 0
    selected = rows[(i + step + rows.count) % rows.count]
  }
}

private struct Keycap: View {
  let key: String
  init(_ key: String) { self.key = key }

  var body: some View {
    Text(key)
      .font(.system(size: 12, weight: .semibold, design: .rounded))
      .foregroundStyle(.white.opacity(0.9))
      .lineLimit(1)
      .padding(.horizontal, 9).frame(minWidth: 26, minHeight: 23)
      .background(.white.opacity(0.09), in: Capsule())
      .overlay(Capsule().stroke(.white.opacity(0.13)))
  }
}

func gameKeyLabel(_ code: String) -> String {
  switch code {
  case "ShiftLeft", "ShiftRight": return "Shift"
  case "ControlLeft", "ControlRight": return "Ctrl"
  case "ArrowUp": return "↑"
  case "ArrowDown": return "↓"
  case "ArrowLeft": return "←"
  case "ArrowRight": return "→"
  case "Escape": return "Esc"
  case "BracketLeft": return "["
  case "BracketRight": return "]"
  case "Minus": return "−"
  case "Equal": return "="
  case "Slash": return "/"
  case "Period": return "."
  case "Comma": return ","
  case "Backquote": return "`"
  default:
    if code.hasPrefix("Key") && code.count == 4 { return String(code.suffix(1)) }
    if code.hasPrefix("Digit") && code.count == 6 { return String(code.suffix(1)) }
    return code
  }
}

private struct ControlsView: View {
  let manifest: Manifest
  @Binding var sensitivity: Float
  let wide: Bool

  @ViewBuilder private func bindings(_ entries: [Control]) -> some View {
    let columns = wide && entries.count > 1 ? 2 : 1
    let rows = (entries.count + columns - 1) / columns
    Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
      ForEach(0..<rows, id: \.self) { row in
        GridRow {
          ForEach(0..<columns, id: \.self) { column in
            let i = row + column * rows
            if i < entries.count {
              Keycap(gameKeyLabel(entries[i].key))
              Text(entries[i].action)
                .font(.system(size: 13, weight: .medium))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
        }
      }
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("Controls").font(.system(size: 22, weight: .bold, design: .rounded))
      if manifest.pointerLock {
        VStack(spacing: 5) {
          HStack {
            Text("Mouse sensitivity").font(.headline)
            Spacer()
            Button("Reset") { sensitivity = 1 }.buttonStyle(.plain)
              .foregroundStyle(overlayAccent).disabled(sensitivity == 1)
            Text(String(format: "%.2f×", sensitivity)).monospacedDigit().frame(width: 50)
          }
          Slider(
            value: Binding(get: { sensitivity }, set: { sensitivity = ($0 * 20).rounded() / 20 }),
            in: 0.1...3
          )
          .accessibilityLabel("Mouse sensitivity").tint(overlayAccent)
        }
        Divider()
      }
      if !manifest.controls.isEmpty {
        bindings(manifest.controls)
        Divider()
      }
      Text("Iris Games").font(.headline).foregroundStyle(.secondary)
      bindings(
        [
          Control(action: "Controls", key: "F1"),
          Control(action: "Game menu", key: "⇧ Tab"),
          Control(action: "Full screen", key: "⌃⌘F"),
        ]
          + (manifest.multiplayer
            ? [
              Control(action: "Session chat", key: "T"),
              Control(action: "Push to talk", key: "V"),
            ] : [])
          + (manifest.pointerLock ? [Control(action: "Release mouse", key: "Esc")] : []))
    }
    .padding(20)
  }
}

enum ChatTime {
  private static let clockFormatter: DateFormatter = {
    let f = DateFormatter()
    f.dateStyle = .none
    f.timeStyle = .short
    return f
  }()

  private static let fullFormatter: DateFormatter = {
    let f = DateFormatter()
    f.dateStyle = .medium
    f.timeStyle = .medium
    return f
  }()

  static func clock(_ ms: UInt64?) -> String {
    guard let ms, ms > 0 else { return "" }
    return clockFormatter.string(from: Date(timeIntervalSince1970: Double(ms) / 1000.0))
  }

  static func tooltip(_ ms: UInt64?) -> String {
    guard let ms, ms > 0 else { return "" }
    return fullFormatter.string(from: Date(timeIntervalSince1970: Double(ms) / 1000.0))
  }

  static func dayDivider(_ ms: UInt64?, previous prevMs: UInt64?, now: Date = Date()) -> String? {
    guard let ms, ms > 0 else { return nil }
    let date = Date(timeIntervalSince1970: Double(ms) / 1000.0)
    let cal = Calendar.current
    if let prevMs, prevMs > 0 {
      let prev = Date(timeIntervalSince1970: Double(prevMs) / 1000.0)
      if cal.isDate(date, inSameDayAs: prev) { return nil }
    } else if cal.isDate(date, inSameDayAs: now) {
      return nil
    }
    if cal.isDate(date, inSameDayAs: now) { return "Today" }
    if let yesterday = cal.date(byAdding: .day, value: -1, to: now),
       cal.isDate(date, inSameDayAs: yesterday) {
      return "Yesterday"
    }
    let sameYear = cal.component(.year, from: date) == cal.component(.year, from: now)
    let fmt = DateFormatter()
    fmt.setLocalizedDateFormatFromTemplate(sameYear ? "MMMd" : "yMMMd")
    return fmt.string(from: date)
  }
}

struct SessionChatView: View {
  @ObservedObject var session: GameSession
  @ObservedObject var settings: GameSettings
  @ObservedObject var voice: VoiceEngine
  let onSend: (String) -> String?
  let onToggleMic: () -> Void
  @StateObject private var micMonitor = MicDeviceMonitor()
  @State private var draft = ""
  @State private var sendError: String?
  @FocusState private var inputFocused: Bool

  private func submit() {
    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    if let err = onSend(text) {
      sendError = err
    } else {
      draft = ""
      sendError = nil
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        Text("Session chat").font(.system(size: 20, weight: .bold, design: .rounded))
        Spacer()
        Toggle(
          "Show in HUD",
          isOn: Binding(
            get: { settings.prefs.hud_chat },
            set: { _ in settings.update("hud_chat") })
        )
        .toggleStyle(.switch)
        .controlSize(.small)
      }

      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 8) {
          let micLabel: String = {
            if voice.permissionNeeded { return "Allow mic" }
            if !settings.prefs.voice_speak { return "Mic off" }
            return settings.prefs.mic_mode == "ptt" ? "Mic (hold V)" : "Mic on"
          }()
          let micActive = settings.prefs.voice_speak && !voice.permissionNeeded
          Button(action: onToggleMic) {
            Label(
              micLabel,
              systemImage: micActive ? "mic.fill" : "mic.slash.fill"
            )
            .font(.system(size: 12, weight: .semibold))
            .padding(.horizontal, 10).padding(.vertical, 6)
          }
          .buttonStyle(OverlayButton(emphasized: micActive, round: true))

          Button {
            settings.update("voice_listen")
          } label: {
            Label(
              settings.prefs.voice_listen ? "Listening" : "Voice muted",
              systemImage: settings.prefs.voice_listen ? "speaker.wave.2.fill" : "speaker.slash.fill"
            )
            .font(.system(size: 12, weight: .semibold))
            .padding(.horizontal, 10).padding(.vertical, 6)
          }
          .buttonStyle(OverlayButton(selected: settings.prefs.voice_listen, round: true))

          Button {
            settings.update("mic_mode")
          } label: {
            Text(settings.prefs.mic_mode == "ptt" ? "Push to talk" : "Voice auto")
              .font(.system(size: 12, weight: .semibold))
              .padding(.horizontal, 10).padding(.vertical, 6)
          }
          .buttonStyle(OverlayButton(selected: settings.prefs.mic_mode == "open", round: true))
          .help("Switch between push-to-talk (hold V) and continuous voice activity")
        }

        HStack(spacing: 8) {
          Text("Mic")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
          Picker(
            "Microphone",
            selection: Binding(
              get: { settings.prefs.mic_device_id },
              set: { settings.update("mic_device:" + $0) })
          ) {
            Text("System default").tag("")
            ForEach(micMonitor.devices) { dev in
              Text(dev.name).tag(dev.uid)
            }
          }
          .labelsHidden()
          .controlSize(.small)
        }

        if voice.speaking {
          MicLevelBar(
            level: voice.micLevel,
            noSignal: voice.micNoSignal,
            active: true,
            compact: true
          )
        }

        if let err = voice.error {
          Text(err).font(.caption).foregroundStyle(.red)
        }
      }
      .padding(10)
      .background(.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))

      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 7) {
            if session.chatMessages.isEmpty {
              Text("No messages yet. Say hello to players in this session.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .padding(.vertical, 16)
                .frame(maxWidth: .infinity, alignment: .center)
            } else {
              ForEach(session.chatMessages) { msg in
                let clock = ChatTime.clock(msg.createdAt)
                let full = ChatTime.tooltip(msg.createdAt)
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                  Text(msg.name)
                    .font(.system(size: 12.5, weight: .bold))
                    .foregroundStyle(msg.mine ? overlayAccent : .white.opacity(0.92))
                  if msg.isHost {
                    Text("Host")
                      .font(.system(size: 10, weight: .semibold))
                      .padding(.horizontal, 5).padding(.vertical, 1)
                      .background(.white.opacity(0.12), in: Capsule())
                      .foregroundStyle(.white.opacity(0.75))
                  }
                  Text(msg.text)
                    .font(.system(size: 13))
                    .foregroundStyle(.white.opacity(0.92))
                    .fixedSize(horizontal: false, vertical: true)
                  Spacer(minLength: 6)
                  if !clock.isEmpty {
                    Text(clock)
                      .font(.system(size: 11).monospacedDigit())
                      .foregroundStyle(.secondary)
                      .fixedSize()
                  }
                }
                .help(full)
                .id(msg.id)
              }
            }
          }
          .padding(10)
        }
        .frame(height: 190)
        .background(.black.opacity(0.24), in: RoundedRectangle(cornerRadius: 12))
        .onChange(of: session.chatMessages.count) { _, _ in
          if let last = session.chatMessages.last {
            proxy.scrollTo(last.id, anchor: .bottom)
          }
        }
      }

      HStack(spacing: 8) {
        TextField("Message players in this room…", text: $draft)
          .textFieldStyle(.roundedBorder)
          .focused($inputFocused)
          .onSubmit(submit)
        Button("Send", action: submit)
          .buttonStyle(.borderedProminent)
          .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }

      if let sendError {
        Text(sendError).font(.caption).foregroundStyle(.red)
      }

      Text("Private to current players in this game. Clears when the session ends.")
        .font(.caption)
        .foregroundStyle(.secondary)
    }
    .padding(18)
    .onAppear {
      micMonitor.refresh()
      session.chatUnread = 0
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
        inputFocused = true
      }
    }
  }
}

struct OverlayButton: ButtonStyle {
  @Environment(\.isEnabled) private var enabled
  var emphasized = false
  var selected = false
  var round = false
  @State private var hovered = false

  func makeBody(configuration: Configuration) -> some View {
    let shape = Capsule()
    let active = hovered || selected
    configuration.label
      .foregroundStyle(emphasized ? ink : Color.white.opacity(active ? 1 : 0.89))
      .background(
        emphasized ? overlayAccent : .white.opacity(active ? 0.14 : round ? 0.09 : 0), in: shape
      )
      .overlay(shape.strokeBorder(.white.opacity(selected ? 0.4 : 0)))
      .contentShape(shape)
      .opacity(!enabled ? 0.45 : configuration.isPressed ? 0.68 : 1)
      .onHover { hovered = $0 }
  }
}

private struct ProfileOverlayView: View {
  @ObservedObject var session: GameSession
  @ObservedObject var settings: GameSettings
  @State private var nameDraft = ""
  @State private var pictureDraft = ""
  @State private var pickedPath: String?
  @State private var pickedPreview: NSImage?
  @State private var loadedAccountKey = ""
  @State private var signingInWithKey = false
  @State private var secretKey = ""

  private var selfSessionAvatar: NSImage? {
    guard let encoded = session.status?.playerRows?.first(where: { $0.isSelf })?.avatar,
      let data = Data(base64Encoded: encoded)
    else { return nil }
    return NSImage(data: data)
  }

  private func syncDraft(force: Bool = false) {
    guard let account = settings.prefs.account else {
      loadedAccountKey = ""
      nameDraft = ""
      pictureDraft = ""
      pickedPath = nil
      pickedPreview = nil
      return
    }
    if force || loadedAccountKey != account.npub {
      loadedAccountKey = account.npub
      nameDraft = account.name
      pictureDraft = account.picture ?? ""
      pickedPath = nil
      pickedPreview = nil
    }
  }

  private var hasChanges: Bool {
    guard let account = settings.prefs.account else { return false }
    if pickedPath != nil { return true }
    if nameDraft.trimmingCharacters(in: .whitespacesAndNewlines) != account.name { return true }
    return pictureDraft.trimmingCharacters(in: .whitespacesAndNewlines) != (account.picture ?? "")
  }

  private func chooseImage() {
    let panel = NSOpenPanel()
    panel.allowedContentTypes = [.png, .jpeg, .webP, .gif]
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = false
    panel.message = "Choose a profile picture (up to 10 MB)"
    guard panel.runModal() == .OK, let url = panel.url else { return }
    pickedPath = url.path
    pickedPreview = NSImage(contentsOf: url)
    settings.error = nil
  }

  private func submitProfile() {
    guard !settings.profileEdit.saving, hasChanges else { return }
    settings.saveProfile(name: nameDraft, picture: pictureDraft, imagePath: pickedPath)
  }

  private func submitImport() {
    let key = secretKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !key.isEmpty else { return }
    settings.update("import:" + key)
    if settings.error == nil {
      secretKey = ""
      signingInWithKey = false
      syncDraft(force: true)
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text(settings.prefs.account == nil ? "Profile" : "Edit profile")
          .font(.system(size: 20, weight: .bold, design: .rounded))
        Spacer()
        if settings.profileEdit.saving {
          ProgressView().controlSize(.small)
        }
      }

      if let account = settings.prefs.account {
        HStack(spacing: 14) {
          Group {
            if let img = pickedPreview ?? selfSessionAvatar {
              Image(nsImage: img)
                .resizable()
                .scaledToFill()
                .clipShape(Circle())
            } else if let url = URL(string: pictureDraft.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme == "https"
            {
              AsyncImage(url: url) { phase in
                if let image = phase.image {
                  image.resizable().scaledToFill().clipShape(Circle())
                } else {
                  Image(systemName: "person.crop.circle.fill")
                    .resizable()
                    .foregroundStyle(.white.opacity(0.6))
                }
              }
            } else {
              Image(systemName: "person.crop.circle.fill")
                .resizable()
                .foregroundStyle(.white.opacity(0.6))
            }
          }
          .frame(width: 56, height: 56)
          .overlay(Circle().stroke(.white.opacity(0.18), lineWidth: 1))

          VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 8) {
              Button {
                chooseImage()
              } label: {
                Label(
                  pickedPath == nil ? "Choose image…" : "Change image…",
                  systemImage: "photo.fill"
                )
                .font(.system(size: 12.5, weight: .semibold))
                .padding(.horizontal, 11).padding(.vertical, 6)
              }
              .buttonStyle(OverlayButton(round: true))
              .disabled(settings.profileEdit.saving)

              if pickedPath != nil || !pictureDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button("Remove") {
                  pickedPath = nil
                  pickedPreview = nil
                  pictureDraft = ""
                }
                .buttonStyle(.plain)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(.secondary)
                .disabled(settings.profileEdit.saving)
              }
            }
            if let pickedPath {
              Text(URL(fileURLWithPath: pickedPath).lastPathComponent)
                .font(.caption)
                .foregroundStyle(overlayAccent)
                .lineLimit(1)
            } else {
              Text("PNG, JPEG, WebP, or GIF")
                .font(.caption)
                .foregroundStyle(.secondary)
            }
          }
        }

        VStack(alignment: .leading, spacing: 5) {
          Text("Display name")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
          TextField("Display name", text: $nameDraft)
            .textFieldStyle(.roundedBorder)
            .disabled(settings.profileEdit.saving)
            .onSubmit(submitProfile)
        }

        VStack(alignment: .leading, spacing: 5) {
          Text("Picture URL")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
          TextField("https://…", text: $pictureDraft)
            .textFieldStyle(.roundedBorder)
            .disabled(settings.profileEdit.saving)
            .onChange(of: pictureDraft) { _, newValue in
              if !newValue.isEmpty && pickedPath != nil {
                pickedPath = nil
                pickedPreview = nil
              }
            }
            .onSubmit(submitProfile)
        }

        HStack(spacing: 10) {
          Button(action: submitProfile) {
            Text(settings.profileEdit.saving ? "Saving…" : "Save profile")
              .font(.system(size: 13.5, weight: .bold, design: .rounded))
              .padding(.horizontal, 16)
              .padding(.vertical, 8)
          }
          .buttonStyle(OverlayButton(emphasized: true, round: true))
          .disabled(settings.profileEdit.saving || !hasChanges)

          if let err = settings.profileEdit.error ?? settings.error {
            Text(err)
              .font(.caption)
              .foregroundStyle(latencyBad)
              .fixedSize(horizontal: false, vertical: true)
          } else if let status = settings.profileEdit.status {
            Text(status)
              .font(.caption)
              .foregroundStyle(overlayAccent)
          }
        }

        Divider().padding(.top, 2)

        HStack(spacing: 10) {
          if settings.prefs.profiles.count > 1 {
            Menu("Switch profile") {
              ForEach(settings.prefs.profiles, id: \.npub) { item in
                Button {
                  settings.update("select:" + item.npub)
                } label: {
                  if item.npub == account.npub {
                    Label(item.name, systemImage: "checkmark")
                  } else {
                    Text(item.name)
                  }
                }
              }
            }
            .controlSize(.small)
          }
          Spacer()
          Button("Sign out") {
            settings.update("signout")
          }
          .buttonStyle(.plain)
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(.secondary)
          .disabled(settings.profileEdit.saving)
        }
      } else {
        Text("Create a profile or sign in to set your display name and picture across games.")
          .font(.callout)
          .foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)

        if signingInWithKey {
          SecureField("Secret key (nsec1…)", text: $secretKey)
            .textFieldStyle(.roundedBorder)
            .onSubmit(submitImport)
          HStack(spacing: 8) {
            Button(action: submitImport) {
              Text("Sign in")
                .font(.system(size: 13, weight: .bold, design: .rounded))
                .padding(.horizontal, 14).padding(.vertical, 7)
            }
            .buttonStyle(OverlayButton(emphasized: true, round: true))
            .disabled(secretKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

            Button("Cancel") {
              secretKey = ""
              signingInWithKey = false
              settings.error = nil
            }
            .buttonStyle(.plain)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(.secondary)
          }
        } else {
          HStack(spacing: 8) {
            Button {
              settings.update("create")
              syncDraft(force: true)
            } label: {
              Text("Create profile")
                .font(.system(size: 13.5, weight: .bold, design: .rounded))
                .padding(.horizontal, 15).padding(.vertical, 8)
            }
            .buttonStyle(OverlayButton(emphasized: true, round: true))

            Button {
              signingInWithKey = true
            } label: {
              Text("Sign in with a key")
                .font(.system(size: 13, weight: .semibold, design: .rounded))
                .padding(.horizontal, 13).padding(.vertical, 8)
            }
            .buttonStyle(OverlayButton(round: true))
          }
        }

        if let err = settings.error {
          Text(err).font(.caption).foregroundStyle(latencyBad)
        }
      }
    }
    .padding(20)
    .onAppear { syncDraft() }
    .onChange(of: settings.prefs.selected) { _, _ in syncDraft(force: true) }
    .onChange(of: settings.profileEdit.revision) { _, _ in
      if !settings.profileEdit.saving && settings.profileEdit.error == nil {
        pickedPath = nil
        syncDraft(force: true)
      }
    }
  }
}

struct GameOverlay: View {
  @ObservedObject var session: GameSession
  @ObservedObject var settings: GameSettings
  let multiplayer: MultiplayerView
  let perform: (GameSession.Action) -> Void
  let applyUpdate: () -> Void
  let sendChat: (String) -> String?
  let toggleMic: () -> Void
  let toggleFullscreen: () -> Void
  let toggleSound: () -> Void
  let toggleFps: () -> Void
  @State private var contentHeight: CGFloat = 600

  private func tool(_ label: String, _ symbol: String, _ action: @escaping () -> Void) -> some View
  {
    Button(action: action) {
      Image(systemName: symbol).font(.system(size: 15, weight: .semibold))
        .frame(width: 36, height: 36)
    }
    .buttonStyle(OverlayButton(round: true))
    .accessibilityLabel(label).help(label)
  }

  private func row(_ action: GameSession.Action, height: CGFloat) -> some View {
    let item: (title: String, symbol: String, hint: String) = {
      switch action {
      case .resume: return ("Resume", "play.fill", "Esc")
      case .chat: return ("Session chat", "bubble.left.and.text.bubble.right.fill", "T")
      case .invite:
        return (session.status?.world == true ? "Copy world link" : "Copy invite", "link", "⌘K")
      case .multiplayer: return (session.status == nil ? "Multiplayer" : "Players & session", "person.2.fill", "")
      case .controls: return ("Controls", "keyboard.fill", "C")
      case .browser: return ("Open in browser", "safari.fill", "⌘B")
      case .library: return ("Back to library", "square.stack.fill", "⌘W")
      case .quit: return ("Quit game", "rectangle.portrait.and.arrow.right", "")
      }
    }()
    let primary = action == .resume
    let open =
      (action == .controls && session.page == .controls)
      || (action == .multiplayer && session.page == .multiplayer)
      || (action == .chat && session.page == .chat)
    return Button {
      perform(action)
    } label: {
      HStack(spacing: 13) {
        Image(systemName: item.symbol).frame(width: 21)
        Text(item.title).fontWeight(.semibold)
        if action == .chat && session.chatUnread > 0 {
          Circle().fill(overlayAccent).frame(width: 7, height: 7)
        }
        Spacer()
        if item.hint.isEmpty {
          Image(systemName: "chevron.right").font(.system(size: 12, weight: .bold))
            .opacity(0.6)
        } else {
          Text(item.hint).font(.system(size: 12, weight: .medium)).opacity(0.72)
        }
      }
      .font(.system(size: 15, design: .rounded))
      .padding(.horizontal, 15).frame(height: height + (primary ? 5 : 0))
    }
    .buttonStyle(OverlayButton(emphasized: primary, selected: open || session.selected == action))
    .accessibilityLabel(item.title)
  }

  var body: some View {
    GeometryReader { box in
      let compact = box.size.height < 545
      let margin: CGFloat = box.size.width < 940 || compact ? 22 : 42
      let side: CGFloat = min(320, max(236, box.size.width * 0.29))
      let width = min(580, box.size.width - side - 3 * margin)
      let height = max(160, box.size.height - (compact ? 82 : 138))
      let muted = settings.prefs.muted
      ZStack(alignment: .leading) {
        LinearGradient(
          colors: [ink.opacity(0.99), ink.opacity(0.78), ink.opacity(0.36)],
          startPoint: .leading, endPoint: .trailing
        )
        .contentShape(Rectangle()).onTapGesture { perform(.resume) }

        VStack(spacing: 0) {
          HStack(spacing: 10) {
            IrisGamesMark(size: 24)
            Text("Iris Games").font(.system(size: 17, weight: .bold, design: .rounded))
            Spacer()
            Button {
              session.page = session.page == .profile ? .menu : .profile
            } label: {
              HStack(spacing: 6) {
                if let encoded = session.status?.playerRows?.first(where: { $0.isSelf })?.avatar,
                  let data = Data(base64Encoded: encoded), let img = NSImage(data: data)
                {
                  Image(nsImage: img)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 20, height: 20)
                    .clipShape(Circle())
                } else {
                  Image(systemName: "person.crop.circle.fill")
                    .font(.system(size: 16, weight: .semibold))
                }
                Text(settings.prefs.account?.name ?? "Profile")
                  .font(.system(size: 12.5, weight: .semibold, design: .rounded))
                  .lineLimit(1)
                  .frame(maxWidth: 110)
                if settings.prefs.account != nil {
                  Image(systemName: "pencil")
                    .font(.system(size: 11, weight: .semibold))
                    .opacity(0.75)
                }
              }
              .padding(.horizontal, 10)
              .frame(height: 36)
            }
            .buttonStyle(OverlayButton(selected: session.page == .profile, round: true))
            .accessibilityLabel(settings.prefs.account == nil ? "Sign in or create profile" : "Edit profile")
            .help(settings.prefs.account == nil ? "Sign in or create profile" : "Edit profile")
            tool("Friends & messages", "bubble.left.and.bubble.right.fill") {
              settings.openFriends?(nil)
            }
            .overlay(alignment: .topTrailing) {
              if settings.conversations.contains(where: { $0.unread > 0 }) {
                Circle().fill(overlayAccent).frame(width: 8, height: 8)
              }
            }
            if session.status != nil {
              let micActive = settings.prefs.voice_speak && !session.voice.permissionNeeded
              Button(action: toggleMic) {
                Image(systemName: micActive ? "mic.fill" : "mic.slash.fill")
                  .font(.system(size: 15, weight: .semibold))
                  .frame(width: 36, height: 36)
              }
              .buttonStyle(OverlayButton(emphasized: micActive, round: true))
              .accessibilityLabel(micActive ? "Turn microphone off" : "Turn microphone on")
              .help(micActive ? "Turn microphone off" : "Enable microphone")
              Button {
                settings.update("mic_mode")
              } label: {
                Text(settings.prefs.mic_mode == "open" ? "Voice auto" : "Push to talk")
                  .font(.system(size: 12, weight: .bold, design: .rounded))
                  .padding(.horizontal, 10)
                  .frame(height: 36)
              }
              .buttonStyle(OverlayButton(selected: settings.prefs.mic_mode == "open", round: true))
              .accessibilityLabel("Switch microphone mode")
              .help(
                settings.prefs.mic_mode == "open"
                  ? "Continuous voice activity — click for Push to talk (hold V)"
                  : "Push to talk (hold V) — click for continuous voice activity")
              tool(
                settings.prefs.voice_listen ? "Mute incoming voice chat" : "Listen to voice chat",
                settings.prefs.voice_listen ? "headphones" : "speaker.slash.circle.fill"
              ) {
                settings.update("voice_listen")
              }
            }
            tool(
              muted ? "Turn sound on" : "Mute",
              muted ? "speaker.slash.fill" : "speaker.wave.2.fill", toggleSound)
            Button(action: toggleFps) {
              Text("FPS")
                .font(.system(size: 12, weight: .bold, design: .monospaced))
                .padding(.horizontal, 10)
                .frame(height: 36)
            }
            .buttonStyle(OverlayButton(emphasized: settings.prefs.show_fps, round: true))
            .accessibilityLabel("Show FPS").help("Show FPS and latency")
            tool(
              session.fullscreen ? "Exit full screen" : "Full screen",
              session.fullscreen
                ? "arrow.down.forward.and.arrow.up.backward" : "arrow.up.left.and.arrow.down.right",
              toggleFullscreen)
            tool("Close overlay", "xmark") { perform(.resume) }
          }
          if let update = session.availableUpdate {
            HStack(spacing: 12) {
              Image(systemName: "arrow.triangle.2.circlepath")
                .font(.system(size: 14, weight: .bold))
                .foregroundStyle(overlayAccent)
              VStack(alignment: .leading, spacing: 2) {
                Text(session.updatingGame ? "Updating game…" : "New version available")
                  .font(.system(size: 13.5, weight: .semibold, design: .rounded))
                  .foregroundStyle(.white)
                if let err = session.updateError, !err.isEmpty {
                  Text(err)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(latencyBad)
                }
              }
              Spacer(minLength: 10)
              if session.updatingGame {
                ProgressView().controlSize(.small)
              }
              Button(action: applyUpdate) {
                Text(session.updatingGame ? "Updating…" : update.label)
                  .font(.system(size: 12.5, weight: .bold, design: .rounded))
                  .padding(.horizontal, 14)
                  .padding(.vertical, 6)
              }
              .buttonStyle(OverlayButton(emphasized: true, round: true))
              .disabled(session.updatingGame)
              .accessibilityLabel(session.updatingGame ? "Updating game" : update.label)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .background(panelColor.opacity(0.92), in: RoundedRectangle(cornerRadius: 14))
            .overlay(
              RoundedRectangle(cornerRadius: 14)
                .stroke(overlayAccent.opacity(0.32), lineWidth: 1)
            )
            .padding(.top, 12)
          }
          Spacer(minLength: 0)

          HStack(spacing: margin) {
            VStack(alignment: .leading, spacing: compact ? 7 : 16) {
              VStack(alignment: .leading, spacing: 5) {
                Text(session.game.manifest.title)
                  .font(.system(size: compact ? 26 : 34, weight: .bold, design: .rounded))
                  .minimumScaleFactor(0.75).lineLimit(1)
                HStack(spacing: 7) {
                  if session.status?.connected == true {
                    Circle().fill(overlayAccent).frame(width: 8, height: 8)
                  } else {
                    Image(systemName: session.status == nil ? "pause.fill" : "network")
                      .font(.system(size: 11))
                  }
                  Text(session.status?.label ?? "Paused")
                  if let status = session.status, status.connected,
                    status.rttMs != nil || status.direct != nil
                  {
                    Text("·").foregroundStyle(.white.opacity(0.45))
                    LinkStatLabel(rttMs: status.rttMs, direct: status.direct, size: 12)
                  }
                }
                .font(.system(size: 13, weight: .medium)).foregroundStyle(.white.opacity(0.78))
              }.padding(.horizontal, 5)
              VStack(spacing: compact ? 2 : 5) {
                ForEach(session.actions, id: \.self) { action in
                  if action == .library { Divider().padding(.vertical, compact ? 3 : 7) }
                  row(action, height: compact ? 37 : 45)
                }
              }
            }
            .frame(width: side)

            if session.page != .menu {
              ScrollView {
                VStack(spacing: 0) {
                  if session.page == .controls {
                    ControlsView(
                      manifest: session.game.manifest, sensitivity: $session.sensitivity,
                      wide: width >= 480)
                  } else if session.page == .chat {
                    SessionChatView(
                      session: session,
                      settings: settings,
                      voice: session.voice,
                      onSend: sendChat,
                      onToggleMic: toggleMic)
                  } else if session.page == .profile {
                    ProfileOverlayView(session: session, settings: settings)
                  } else {
                    multiplayer.controlSize(height < 420 ? .small : .regular)
                  }
                }
                .onGeometryChange(for: CGFloat.self) {
                  $0.size.height
                } action: {
                  contentHeight = $0
                }
              }
              .scrollBounceBehavior(.basedOnSize)
              .frame(width: width, height: min(contentHeight, height))
              .background(panelColor.opacity(0.98), in: RoundedRectangle(cornerRadius: 20))
              .clipShape(RoundedRectangle(cornerRadius: 20))
              .overlay(RoundedRectangle(cornerRadius: 20).stroke(.white.opacity(0.11)))
              .shadow(color: .black.opacity(0.25), radius: 24, y: 8)
              .frame(maxWidth: .infinity, alignment: .trailing)
              .id(session.page)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          Spacer(minLength: 0)
          if !compact {
            HStack(spacing: 6) {
              Keycap("⇧ Shift")
              Keycap("Tab")
              Text("Toggle overlay").foregroundStyle(.white.opacity(0.7)).padding(.leading, 3)
              Spacer()
              Toggle(
                "Show hint in game",
                isOn: Binding(
                  get: { settings.prefs.show_overlay_hint },
                  set: { _ in settings.update("overlay_hint") })
              )
              .toggleStyle(.checkbox)
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(.white.opacity(0.72))
            }
          }
        }
        .padding(.horizontal, margin).padding(.vertical, compact ? 12 : 26)
      }
    }
  }
}

final class PassthroughHostingView<Content: View>: NSHostingView<Content> {
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

struct MiniPlayerChrome: View {
  @ObservedObject var session: GameSession
  @ObservedObject var settings: GameSettings
  let onExpand: () -> Void
  let onToggleMute: () -> Void
  let onClose: () -> Void
  @State private var hovered = false

  private func miniButton(_ label: String, _ symbol: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Image(systemName: symbol)
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(.white)
        .frame(width: 28, height: 28)
        .background(.black.opacity(0.62), in: Circle())
        .overlay(Circle().strokeBorder(.white.opacity(0.18)))
    }
    .buttonStyle(.plain)
    .accessibilityLabel(label)
    .help(label)
  }

  var body: some View {
    ZStack {
      Color.clear
        .contentShape(Rectangle())
        .onTapGesture(perform: onExpand)
      VStack(spacing: 0) {
        HStack(spacing: 6) {
          Spacer()
          miniButton(
            settings.prefs.muted ? "Unmute \(session.game.manifest.title)" : "Mute \(session.game.manifest.title)",
            settings.prefs.muted ? "speaker.slash.fill" : "speaker.wave.2.fill",
            action: onToggleMute
          )
          miniButton(
            "Expand \(session.game.manifest.title)",
            "arrow.up.left.and.arrow.down.right",
            action: onExpand
          )
          miniButton(
            "Close \(session.game.manifest.title)",
            "xmark",
            action: onClose
          )
        }
        .padding(8)
        Spacer()
        HStack(spacing: 6) {
          Circle()
            .fill(session.status?.connected == true ? overlayAccent : Color.white.opacity(0.55))
            .frame(width: 7, height: 7)
          Text(session.game.manifest.title)
            .font(.system(size: 12, weight: .bold, design: .rounded))
            .foregroundStyle(.white)
            .lineLimit(1)
          Spacer(minLength: 4)
          if session.availableUpdate != nil {
            Text(session.updatingGame ? "Updating…" : "Update")
              .font(.system(size: 10.5, weight: .bold, design: .rounded))
              .foregroundStyle(ink)
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
              .background(overlayAccent, in: Capsule())
          } else if let status = session.status, status.connected {
            if let rtt = status.rttMs {
              Text("\(rtt) ms")
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(latencyColor(rtt))
            } else {
              Text("\(status.players)p")
                .font(.system(size: 11, weight: .semibold, design: .rounded))
                .foregroundStyle(.white.opacity(0.75))
            }
          }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
          LinearGradient(
            colors: [.clear, ink.opacity(0.9)],
            startPoint: .top, endPoint: .bottom
          )
        )
        .allowsHitTesting(false)
      }
    }
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .strokeBorder(hovered ? overlayAccent.opacity(0.65) : .white.opacity(0.18), lineWidth: hovered ? 1.5 : 1)
    )
    .onHover { over in
      hovered = over
      if over { NSCursor.pointingHand.push() } else { NSCursor.pop() }
    }
    .onDisappear {
      if hovered {
        hovered = false
        NSCursor.pop()
      }
    }
  }
}

final class InteractiveHudHostingView<Content: View>: NSHostingView<Content> {
  var isInteractive: () -> Bool = { false }
  override func hitTest(_ point: NSPoint) -> NSView? {
    isInteractive() ? super.hitTest(point) : nil
  }
}

struct HudSlowBannerView: View {
  @ObservedObject var session: GameSession
  let onWait: () -> Void
  let onStop: () -> Void

  var body: some View {
    if session.slowGame && !session.slowSnoozed && !session.overlayOpen {
      HStack(spacing: 10) {
        Text("Game is taking a while…")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(.white)
        Button("Wait", action: onWait)
          .buttonStyle(.plain)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(.white)
          .padding(.horizontal, 11)
          .padding(.vertical, 5)
          .background(.white.opacity(0.14), in: Capsule())
        Button("Stop", action: onStop)
          .buttonStyle(.plain)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(Color(red: 1.0, green: 0.78, blue: 0.78))
          .padding(.horizontal, 11)
          .padding(.vertical, 5)
          .background(Color(red: 0.97, green: 0.44, blue: 0.44).opacity(0.24), in: Capsule())
      }
      .padding(.leading, 14)
      .padding(.trailing, 8)
      .padding(.vertical, 7)
      .background(ink.opacity(0.92), in: Capsule())
      .overlay(Capsule().strokeBorder(.white.opacity(0.18)))
      .padding(.top, 12)
    }
  }
}

struct HudTopLeftView: View {
  @ObservedObject var session: GameSession
  @ObservedObject var settings: GameSettings
  let onOpenOverlay: () -> Void
  let onOpenControls: () -> Void
  let onClickToPlay: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if settings.prefs.show_fps && session.fps > 0 {
        HStack(spacing: 5) {
          Text("\(session.fps) FPS")
            .foregroundStyle(.white)
          if let status = session.status, status.connected,
            status.rttMs != nil || status.direct != nil
          {
            Text("·").foregroundStyle(.white.opacity(0.45))
            LinkStatLabel(rttMs: status.rttMs, direct: status.direct, size: 12)
          }
        }
        .font(.system(size: 12, weight: .semibold, design: .monospaced))
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(ink.opacity(0.82), in: Capsule())
      }

      if settings.prefs.show_overlay_hint && !session.overlayOpen {
        let prompt = session.needsClickToPlay
        HStack(spacing: 6) {
          if prompt {
            Button(action: onClickToPlay) {
              Text("Click to play")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(overlayAccent)
            }
            .buttonStyle(.plain)
            Text("·").foregroundStyle(.white.opacity(0.45))
          }
          Button(action: onOpenOverlay) {
            HStack(spacing: 4) {
              Text("⇧ Tab")
                .font(.system(size: 11, weight: .bold, design: .monospaced))
                .padding(.horizontal, 6).padding(.vertical, 1)
                .background(.white.opacity(0.14), in: Capsule())
              Text("Overlay")
                .font(.system(size: 11.5, weight: .medium))
            }
            .foregroundStyle(.white.opacity(prompt ? 0.94 : 0.72))
          }
          .buttonStyle(.plain)
          Button(action: onOpenControls) {
            HStack(spacing: 4) {
              Text("F1")
                .font(.system(size: 11, weight: .bold, design: .monospaced))
                .padding(.horizontal, 6).padding(.vertical, 1)
                .background(.white.opacity(0.14), in: Capsule())
              Text("Controls")
                .font(.system(size: 11.5, weight: .medium))
            }
            .foregroundStyle(.white.opacity(prompt ? 0.94 : 0.72))
          }
          .buttonStyle(.plain)
          .padding(.leading, 6)
        }
        .lineLimit(1)
        .fixedSize()
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(ink.opacity(prompt ? 0.88 : 0.62), in: Capsule())
        .overlay(Capsule().stroke(.white.opacity(prompt ? 0.24 : 0.1), lineWidth: 1))
      }
    }
    .padding(10)
    .fixedSize()
  }
}

struct HudChatFeedView: View {
  @ObservedObject var session: GameSession
  @ObservedObject var settings: GameSettings
  let onOpenChat: () -> Void

  var body: some View {
    if session.status != nil && settings.prefs.hud_chat && !session.overlayOpen {
      let recent = Array(session.chatMessages.suffix(3))
      Button(action: onOpenChat) {
        VStack(alignment: .leading, spacing: 4) {
          ForEach(recent) { msg in
            HStack(alignment: .firstTextBaseline, spacing: 5) {
              Text(msg.name)
                .font(.system(size: 11.5, weight: .bold))
                .foregroundStyle(msg.mine ? overlayAccent : .white.opacity(0.92))
                .lineLimit(1)
              Text(msg.text)
                .font(.system(size: 11.5))
                .foregroundStyle(.white.opacity(0.88))
                .lineLimit(2)
            }
          }
          HStack(spacing: 5) {
            Text("T")
              .font(.system(size: 10.5, weight: .bold, design: .monospaced))
              .padding(.horizontal, 6).padding(.vertical, 1)
              .background(.white.opacity(0.14), in: Capsule())
            Text(recent.isEmpty ? "Chat" : "Reply")
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(.white.opacity(0.78))
            if session.chatUnread > 0 {
              Circle().fill(overlayAccent).frame(width: 6, height: 6)
            }
          }
        }
        .padding(.horizontal, recent.isEmpty ? 12 : 12)
        .padding(.vertical, recent.isEmpty ? 6 : 8)
        .frame(maxWidth: 320, alignment: .leading)
        .background(
          ink.opacity(0.74),
          in: RoundedRectangle(cornerRadius: recent.isEmpty ? 999 : 18)
        )
        .overlay(
          RoundedRectangle(cornerRadius: recent.isEmpty ? 999 : 18)
            .stroke(.white.opacity(0.12), lineWidth: 1)
        )
      }
      .buttonStyle(.plain)
      .padding(10)
      .fixedSize()
    }
  }
}

struct HudTopRightView: View {
  @ObservedObject var session: GameSession
  @ObservedObject var settings: GameSettings
  @ObservedObject var voice: VoiceEngine
  let onOpenPlayers: () -> Void
  let onOpenChat: () -> Void
  let onAllowMic: () -> Void
  let onApplyUpdate: () -> Void
  let onDismissUpdate: () -> Void

  private func avatarView(_ encoded: String?, checked: Bool) -> some View {
    Group {
      if let encoded, let data = Data(base64Encoded: encoded), let image = NSImage(data: data) {
        Image(nsImage: image)
          .resizable()
          .scaledToFill()
          .clipShape(Circle())
      } else {
        Image(systemName: "person.crop.circle.fill")
          .resizable()
          .foregroundStyle(.white.opacity(0.62))
      }
    }
    .frame(width: 19, height: 19)
    .overlay(alignment: .bottomTrailing) {
      if checked {
        Image(systemName: "checkmark.circle.fill")
          .font(.system(size: 9, weight: .bold))
          .symbolRenderingMode(.palette)
          .foregroundStyle(.white, Color.blue)
          .background(.blue, in: Circle())
          .offset(x: 2, y: 1)
      }
    }
  }

  private func rosterRow(
    _ player: PlayerView.SessionPlayer,
    speaking: Bool,
    muted: Bool,
    trailingCount: Int?,
    showFriendsIcon: Bool
  ) -> some View {
    HStack(spacing: 6) {
      HStack(spacing: 6) {
        avatarView(player.avatar, checked: player.checked)
        Text(player.name)
          .font(.system(size: 12, weight: player.isSelf ? .semibold : .medium))
          .foregroundStyle(player.isSelf ? Color(red: 0.9, green: 0.92, blue: 0.98) : .white)
          .lineLimit(1)
          .truncationMode(.tail)
        Spacer(minLength: 0)
        if muted {
          Image(systemName: "speaker.slash.fill")
            .font(.system(size: 10, weight: .bold))
            .foregroundStyle(Color(red: 0.99, green: 0.65, blue: 0.65))
        } else if speaking {
          Image(systemName: "mic.fill")
            .font(.system(size: 10.5, weight: .bold))
            .foregroundStyle(overlayAccent)
        }
      }
      .opacity(muted ? 0.65 : 1)
      .padding(.horizontal, 3)
      .frame(height: 26)
      .background(
        (!muted && speaking) ? overlayAccent.opacity(0.14) : Color.clear,
        in: RoundedRectangle(cornerRadius: 7)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 7)
          .stroke((!muted && speaking) ? overlayAccent.opacity(0.45) : Color.clear, lineWidth: 1)
      )

      if let count = trailingCount, count > 0 {
        Text("+\(count)")
          .font(.system(size: 11, weight: .semibold, design: .rounded))
          .monospacedDigit()
          .foregroundStyle(.white.opacity(0.84))
          .frame(minWidth: 22)
      } else if showFriendsIcon {
        Image(systemName: "person.2.fill")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(.white.opacity(0.75))
          .frame(width: 22)
      }
    }
  }

  var body: some View {
    if !session.overlayOpen {
      let status = session.status
      let showRoster =
        status.map { $0.connected && settings.prefs.show_players && $0.players > 1 } ?? false
      let rows = status?.playerRows ?? []
      let selfRow = rows.first(where: \.isSelf)
      let peerRows = Array(rows.filter { !$0.isSelf }.prefix(3))
      let totalPeers = status.map { max($0.roster.count, $0.peers) } ?? 0
      let hiddenPeers = max(0, totalPeers - peerRows.count)

      let showLiveMic = status != nil && voice.speaking
      let showAllowMic =
        status != nil && !showLiveMic && voice.permissionNeeded && settings.prefs.voice_speak
      let showStandbyPtt =
        status != nil && !showLiveMic && !showAllowMic && settings.prefs.voice_speak
        && settings.prefs.mic_mode == "ptt"
      let update = session.availableUpdate
      let showUpdatePill = session.showFloatingUpdate

      if showRoster || showUpdatePill || showLiveMic || showAllowMic || showStandbyPtt {
        VStack(alignment: .trailing, spacing: 6) {
          if showRoster, let status {
            Button(action: onOpenPlayers) {
              VStack(alignment: .leading, spacing: 2) {
                if let me = selfRow {
                  rosterRow(
                    me,
                    speaking: voice.localTalking,
                    muted: false,
                    trailingCount: nil,
                    showFriendsIcon: false
                  )
                }
                if !peerRows.isEmpty {
                  ForEach(Array(peerRows.enumerated()), id: \.offset) { idx, peer in
                    let peerMuted = session.isPeerMuted(
                      peerId: peer.peerId,
                      pubkey: peer.pubkey,
                      overmuted: peer.overmuted == true,
                      autoMuteOvermuted: settings.prefs.auto_mute_overmuted
                    )
                    rosterRow(
                      peer,
                      speaking: !peerMuted && peer.speaking == true,
                      muted: peerMuted,
                      trailingCount: idx == 0 ? hiddenPeers : nil,
                      showFriendsIcon: idx == 0 && hiddenPeers == 0
                    )
                  }
                } else {
                  HStack(spacing: 6) {
                    Image(systemName: "person.2.fill")
                      .font(.system(size: 11.5, weight: .semibold))
                      .foregroundStyle(.white.opacity(0.8))
                    Text("\(status.players) players")
                      .font(.system(size: 12, weight: .semibold))
                      .foregroundStyle(.white.opacity(0.9))
                  }
                  .padding(.horizontal, 4)
                  .frame(height: 26)
                }
              }
              .padding(.horizontal, 6)
              .padding(.vertical, 4)
              .frame(width: 158, alignment: .leading)
              .background(ink.opacity(0.74), in: RoundedRectangle(cornerRadius: 12))
              .overlay(
                RoundedRectangle(cornerRadius: 12)
                  .stroke(.white.opacity(0.12), lineWidth: 1)
              )
            }
            .buttonStyle(.plain)
            .help("Show all players")
          }

          if showUpdatePill, let update {
            let pillText = session.updatingGame ? "Updating…" : update.label
            HStack(spacing: 0) {
              Button(action: onApplyUpdate) {
                HStack(spacing: 6) {
                  Image(systemName: "arrow.triangle.2.circlepath")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(overlayAccent)
                  Text(pillText)
                    .font(.system(size: 11.5, weight: .bold, design: .rounded))
                    .foregroundStyle(.white.opacity(0.95))
                  if session.pointerCaptured && !session.updatingGame {
                    Text("⇧ Tab")
                      .font(.system(size: 10, weight: .bold, design: .monospaced))
                      .padding(.horizontal, 5)
                      .padding(.vertical, 1)
                      .background(.white.opacity(0.14), in: Capsule())
                      .foregroundStyle(.white.opacity(0.82))
                  }
                }
                .padding(.leading, 10)
                .padding(.trailing, session.updatingGame ? 10 : 7)
                .padding(.vertical, 5)
              }
              .buttonStyle(.plain)
              .disabled(session.updatingGame)
              .help(session.updatingGame ? "Downloading update…" : "Install new version and reload game")

              if !session.updatingGame {
                Button(action: onDismissUpdate) {
                  Image(systemName: "xmark")
                    .font(.system(size: 9.5, weight: .bold))
                    .foregroundStyle(.white.opacity(0.68))
                    .frame(width: 22, height: 24)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss update")
                .help("Dismiss (still available in Shift+Tab menu)")
              }
            }
            .background(ink.opacity(0.86), in: Capsule())
            .overlay(Capsule().stroke(overlayAccent.opacity(0.45), lineWidth: 1))
          }

          if showLiveMic {
            let warn = voice.micNoSignal
            let active = voice.localTalking
            let label: String =
              warn
              ? "No mic signal"
              : (active ? "TALKING" : (settings.prefs.mic_mode == "ptt" ? "Mic ready (V)" : "Mic on"))
            Button(action: onOpenChat) {
              HStack(spacing: 6) {
                Image(systemName: warn ? "exclamationmark.triangle.fill" : "mic.fill")
                  .font(.system(size: 11, weight: .bold))
                Text(label)
                  .font(.system(size: 11.5, weight: .bold))
                if !warn {
                  HStack(alignment: .bottom, spacing: 2) {
                    ForEach([1.15, 1.45, 0.95], id: \.self) { scale in
                      let h = max(3, min(11, CGFloat(3 + min(1, Double(voice.micLevel) * scale) * 8)))
                      Capsule()
                        .fill(active ? ink : overlayAccent.opacity(voice.micLevel > 0.02 ? 0.95 : 0.45))
                        .frame(width: 2.5, height: h)
                    }
                  }
                  .frame(height: 11, alignment: .bottom)
                }
              }
              .foregroundStyle(warn ? Color.orange : (active ? ink : .white.opacity(0.92)))
              .padding(.horizontal, 10)
              .padding(.vertical, 5)
              .background(
                warn ? Color.orange.opacity(0.22) : (active ? overlayAccent : ink.opacity(0.8)),
                in: Capsule()
              )
              .overlay(
                Capsule()
                  .stroke(
                    warn ? Color.orange.opacity(0.65) : .white.opacity(active ? 0 : 0.16),
                    lineWidth: 1)
              )
            }
            .buttonStyle(.plain)
          } else if showAllowMic {
            Button(action: onAllowMic) {
              HStack(spacing: 6) {
                Image(systemName: "mic.slash.fill")
                  .font(.system(size: 11, weight: .bold))
                Text("Allow mic")
                  .font(.system(size: 11.5, weight: .bold))
              }
              .foregroundStyle(.white.opacity(0.9))
              .padding(.horizontal, 10)
              .padding(.vertical, 5)
              .background(ink.opacity(0.8), in: Capsule())
              .overlay(Capsule().stroke(.white.opacity(0.18), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .help("Request microphone permission for voice chat")
          } else if showStandbyPtt {
            Button(action: onOpenChat) {
              HStack(spacing: 6) {
                Image(systemName: "mic")
                  .font(.system(size: 11, weight: .semibold))
                Text("Hold V to talk")
                  .font(.system(size: 11.5, weight: .semibold))
              }
              .foregroundStyle(.white.opacity(0.82))
              .padding(.horizontal, 10)
              .padding(.vertical, 5)
              .background(ink.opacity(0.72), in: Capsule())
              .overlay(Capsule().stroke(.white.opacity(0.14), lineWidth: 1))
            }
            .buttonStyle(.plain)
          }
        }
        .padding(10)
        .fixedSize()
      }
    }
  }
}
