import AppKit
import SwiftUI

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

final class GameSession: ObservableObject {
  enum Page { case menu, controls, multiplayer }
  enum Action: CaseIterable {
    case resume, invite, multiplayer, controls, browser, library, quit
  }
  @Published var page = Page.menu
  @Published var selected: Action?
  @Published var status: PlayerView.Multiplayer?
  @Published var pinned = false
  @Published var fullscreen = false
  @Published var sensitivity: Float = 1
  @Published var fps = 0

  let game: Game
  init(_ game: Game) { self.game = game }

  var actions: [Action] {
    Action.allCases.filter {
      switch $0 {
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
      .padding(.horizontal, 7).frame(minWidth: 25, minHeight: 23)
      .background(.white.opacity(0.09), in: RoundedRectangle(cornerRadius: 6))
      .overlay(RoundedRectangle(cornerRadius: 6).stroke(.white.opacity(0.13)))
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
          Control(action: "Game menu", key: "⇧ Tab"),
          Control(action: "Full screen", key: "⌃⌘F"),
        ] + (manifest.pointerLock ? [Control(action: "Release mouse", key: "Esc")] : []))
    }
    .padding(20)
  }
}

struct OverlayButton: ButtonStyle {
  @Environment(\.isEnabled) private var enabled
  var emphasized = false
  var selected = false
  var round = false
  @State private var hovered = false

  func makeBody(configuration: Configuration) -> some View {
    let shape = RoundedRectangle(cornerRadius: round ? 24 : 12, style: .continuous)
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

struct GameOverlay: View {
  @ObservedObject var session: GameSession
  @ObservedObject var settings: GameSettings
  let multiplayer: MultiplayerView
  let perform: (GameSession.Action) -> Void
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
      case .invite:
        return (session.status?.world == true ? "Copy world link" : "Copy invite", "link", "⌘K")
      case .multiplayer: return (session.status == nil ? "Multiplayer" : "Players & session", "person.2.fill", "")
      case .controls: return ("Controls", "keyboard.fill", "")
      case .browser: return ("Open in browser", "safari.fill", "⌘B")
      case .library: return ("Back to library", "square.stack.fill", "⌘W")
      case .quit: return ("Quit game", "rectangle.portrait.and.arrow.right", "")
      }
    }()
    let primary = action == .resume
    let open =
      (action == .controls && session.page == .controls)
      || (action == .multiplayer && session.page == .multiplayer)
    return Button {
      perform(action)
    } label: {
      HStack(spacing: 13) {
        Image(systemName: item.symbol).frame(width: 21)
        Text(item.title).fontWeight(.semibold)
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
            Image(systemName: "gamecontroller.fill").font(.system(size: 22)).foregroundStyle(
              overlayAccent)
            Text("Iris Games").font(.system(size: 17, weight: .bold, design: .rounded))
            Spacer()
            tool("Friends & messages", "bubble.left.and.bubble.right.fill") {
              settings.openFriends?(nil)
            }
            .overlay(alignment: .topTrailing) {
              if settings.conversations.contains(where: { $0.unread > 0 }) {
                Circle().fill(overlayAccent).frame(width: 8, height: 8)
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
          if let status = session.status, status.connected {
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

struct FpsBadgeView: View {
  @ObservedObject var session: GameSession
  @ObservedObject var settings: GameSettings

  var body: some View {
    ZStack(alignment: .topLeading) {
      Color.clear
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
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(ink.opacity(0.8), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .padding(8)
      }
    }
    .allowsHitTesting(false)
  }
}
