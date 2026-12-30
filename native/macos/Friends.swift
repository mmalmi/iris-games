import AppKit
import SwiftUI

struct Conversation: Decodable, Identifiable {
  struct Message: Decodable {
    let mine, delivered, failed: Bool
    let text, id: String
    let created_at: UInt64?
  }
  let key, name: String
  let online, request: Bool
  let status: String?
  let lan: Bool?
  let unread: Int
  let messages: [Message]
  var id: String { key }
}

struct LanPeer: Decodable, Identifiable {
  let key, name, relation: String
  var id: String { key }
}

// The detached window owns no networking. Its lifetime and focus are independent of play.
final class FriendsPanel: NSObject, NSWindowDelegate, ObservableObject {
  @Published var selected: String?
  @Published var pinned = false
  @Published var focused = false
  private var panel: NSPanel?
  private weak var settings: GameSettings?

  func show(_ prefs: GameSettings, key: String? = nil) {
    settings = prefs
    if panel == nil {
      let window = NSPanel(
        contentRect: NSRect(x: 0, y: 0, width: 610, height: 472),
        styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered,
        defer: false)
      window.title = "Friends & messages"
      window.hidesOnDeactivate = false
      window.isReleasedWhenClosed = false
      window.minSize = NSSize(width: 540, height: 390)
      window.collectionBehavior = [.fullScreenAuxiliary]
      window.delegate = self
      let view = NSHostingView(rootView: FriendsView(settings: prefs, panel: self))
      view.sizingOptions = []
      window.contentView = view
      window.center()
      panel = window
    }
    if let key { selected = key }
    if panel?.isMiniaturized == true { panel?.deminiaturize(nil) }
    prefs.setFriendsOpen(true)
    NSApp.activate()
    panel?.makeKeyAndOrderFront(nil)
    updateFocus()
  }
  func togglePin() {
    pinned.toggle()
    panel?.level = pinned ? .floating : .normal
    panel?.collectionBehavior =
      pinned ? [.canJoinAllSpaces, .fullScreenAuxiliary] : [.fullScreenAuxiliary]
  }
  func updateFocus() { settings?.social("focus:" + (focused ? selected ?? "" : "")) }
  func close() { panel?.close() }
  func windowDidBecomeKey(_ notification: Notification) {
    focused = true
    updateFocus()
  }
  func windowDidResignKey(_ notification: Notification) {
    focused = false
    updateFocus()
  }
  func windowWillClose(_ notification: Notification) {
    selected = nil
    focused = false
    pinned = false
    updateFocus()
    settings?.setFriendsOpen(false)
    panel?.contentView = nil
    panel = nil
  }
}

private struct FriendsView: View {
  @ObservedObject var settings: GameSettings
  @ObservedObject var panel: FriendsPanel
  @State private var draft = ""
  @State private var showSettings = false
  @State private var lobby = false

  private var nearbyPeers: [LanPeer] {
    settings.lanPeers.filter { $0.relation != "friend" && $0.relation != "incoming" }
  }

  private func statusSummary(_ row: Conversation) -> String {
    if row.request {
      return row.lan == true ? "Friend request · Local network" : "Friend request"
    }
    if row.online {
      let base = (row.status?.isEmpty == false ? row.status! : "Online")
      return row.lan == true ? "\(base) · Local network" : base
    }
    return "Offline"
  }

  private func send(_ row: Conversation) {
    guard !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      let data = try? JSONEncoder().encode(draft), let text = String(data: data, encoding: .utf8)
    else { return }
    if settings.social("send:" + row.key + ":" + text) { draft = "" }
  }

  @ViewBuilder private func list(_ requests: Bool) -> some View {
    let rows = settings.conversations.filter { $0.request == requests }
    if !rows.isEmpty {
      Text(requests ? "Requests" : "Players").font(.headline).foregroundStyle(.secondary)
      ForEach(rows) { item in
        Button {
          panel.selected = item.key
        } label: {
          HStack(spacing: 7) {
            Circle().fill(item.online ? overlayAccent : Color.gray).frame(width: 7, height: 7)
            Text(item.name).lineLimit(1)
            Spacer(minLength: 4)
            if item.lan == true {
              Text("LAN")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(overlayAccent)
                .padding(.horizontal, 5).padding(.vertical, 1)
                .background(overlayAccent.opacity(0.14), in: Capsule())
            }
            if item.unread > 0 { Text(String(item.unread)).foregroundStyle(overlayAccent) }
          }.padding(9)
        }.buttonStyle(OverlayButton(selected: item.key == panel.selected))
      }
    }
  }

  @ViewBuilder private var localNetworkSection: some View {
    HStack {
      Text("Local network").font(.headline).foregroundStyle(.secondary)
      Spacer()
      if settings.lanEnabled {
        Button {
          settings.social("lan:refresh")
        } label: {
          Image(systemName: "arrow.clockwise")
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        .buttonStyle(.plain)
        .help("Scan local network")
      }
    }
    .padding(.top, settings.conversations.isEmpty ? 0 : 8)

    if !settings.lanEnabled {
      Text("Peer discovery is off in Settings.")
        .font(.caption)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    } else if nearbyPeers.isEmpty {
      let hasLanFriend = settings.conversations.contains { $0.lan == true }
      Text(hasLanFriend ? "Everyone nearby is in your list." : "No one else nearby yet.")
        .font(.caption)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    } else {
      ForEach(nearbyPeers) { peer in
        Button {
          panel.selected = peer.key
        } label: {
          HStack(spacing: 7) {
            Circle().fill(overlayAccent).frame(width: 7, height: 7)
            Text(peer.name).lineLimit(1)
            Spacer(minLength: 4)
            if peer.relation == "outgoing" {
              Text("Sent")
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
          }.padding(9)
        }.buttonStyle(OverlayButton(selected: peer.key == panel.selected))
      }
    }
  }

  var body: some View {
    HStack(spacing: 0) {
      VStack(alignment: .leading, spacing: 14) {
        HStack {
          if settings.prefs.account != nil {
            Button {
              settings.update("presence")
            } label: {
              HStack(spacing: 6) {
                Circle()
                  .fill(settings.prefs.show_presence ? Color.green : Color.secondary)
                  .frame(width: 8, height: 8)
                Text(
                  settings.prefs.show_presence
                    ? (settings.connected ? "Online" : "Connecting…") : "Invisible"
                ).font(.headline)
              }
            }.help(settings.prefs.show_presence ? "Switch to Invisible" : "Switch to Online")
          } else {
            Button {
              showSettings = true
            } label: {
              HStack(spacing: 6) {
                Circle().fill(Color.secondary).frame(width: 8, height: 8)
                Text("Guest").font(.headline)
              }
            }.help("Sign in to add friends and chat")
          }
          Spacer()
          Button {
            panel.togglePin()
          } label: {
            Image(systemName: panel.pinned ? "pin.fill" : "pin")
          }.help(panel.pinned ? "Unpin" : "Keep on top")
          Button {
            showSettings = true
          } label: {
            Image(systemName: "gearshape.fill")
          }.help("Privacy settings")
        }.buttonStyle(.plain)
        ScrollView {
          VStack(alignment: .leading, spacing: 6) {
            list(false)
            list(true)
            localNetworkSection
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
        Button {
          lobby = true
        } label: {
          Label("Public lobby", systemImage: "bubble.left.and.bubble.right.fill")
        }
        .buttonStyle(.plain)
      }.padding(16).frame(width: 224)
      Divider()
      VStack(alignment: .leading, spacing: 12) {
        if let row = settings.conversations.first(where: { $0.key == panel.selected }) {
          HStack {
            Text(row.name).font(.title2.bold())
            Spacer()
            Text(statusSummary(row)).foregroundStyle(.secondary)
          }
          ScrollViewReader { reader in
            ScrollView {
              LazyVStack(spacing: 9) {
                ForEach(Array(row.messages.enumerated()), id: \.offset) { idx, message in
                  let prevMs = idx > 0 ? row.messages[idx - 1].created_at : nil
                  let clock = ChatTime.clock(message.created_at)
                  let full = ChatTime.tooltip(message.created_at)
                  if let day = ChatTime.dayDivider(message.created_at, previous: prevMs) {
                    Text(day)
                      .font(.caption2.weight(.medium))
                      .foregroundStyle(.secondary)
                      .padding(.horizontal, 9).padding(.vertical, 2)
                      .background(Color.white.opacity(0.08), in: Capsule())
                  }
                  VStack(alignment: message.mine ? .trailing : .leading, spacing: 3) {
                    Text(verbatim: message.text)
                      .padding(10).background(
                        message.mine ? overlayAccent.opacity(0.13) : Color.white.opacity(0.09),
                        in: RoundedRectangle(cornerRadius: 12)
                      )
                    if !clock.isEmpty || message.failed {
                      HStack(spacing: 5) {
                        if !clock.isEmpty {
                          Text(clock).monospacedDigit()
                        }
                        if message.failed {
                          if !clock.isEmpty { Text("·") }
                          Text("Delivery unconfirmed")
                        }
                      }
                      .font(.caption2)
                      .foregroundStyle(.secondary)
                    }
                  }
                  .help(full)
                  .frame(maxWidth: .infinity, alignment: message.mine ? .trailing : .leading)
                  .id(idx)
                }
              }
            }.onChange(of: row.messages.last?.id, initial: true) { _, _ in
              reader.scrollTo(row.messages.count - 1, anchor: .bottom)
            }
          }
          if row.request {
            Text("Friend request").font(.headline)
            HStack {
              Button("Decline") {
                settings.social("decline:" + row.key)
                panel.selected = nil
              }
              Button("Accept") { settings.social("accept:" + row.key) }.buttonStyle(
                .borderedProminent)
            }
          } else {
            HStack {
              TextField("Message", text: $draft).onSubmit { send(row) }
              Button("Send") { send(row) }.disabled(draft.isEmpty)
            }.disabled(!row.online)
          }
        } else if let peer = nearbyPeers.first(where: { $0.key == panel.selected }) {
          Spacer()
          Image(systemName: "person.crop.circle.fill").font(.system(size: 38))
            .foregroundStyle(overlayAccent)
          Text(peer.name).font(.title2.bold())
          Label("On your local network", systemImage: "wifi")
            .font(.callout)
            .foregroundStyle(.secondary)
          if !settings.signedIn {
            Text("Sign in to add friends and message directly on your local network.")
              .foregroundStyle(.secondary)
              .fixedSize(horizontal: false, vertical: true)
            HStack {
              Button("Create profile") { settings.update("create") }
                .buttonStyle(.borderedProminent)
              Button("Settings") { showSettings = true }
            }
          } else if peer.relation == "outgoing" {
            Text("Friend request sent. Waiting for them to accept.")
              .foregroundStyle(.secondary)
              .fixedSize(horizontal: false, vertical: true)
            Button("Cancel request") { settings.social("friend:cancel:" + peer.key) }
          } else {
            Text("Add this player as a friend to see when they’re online and chat directly.")
              .foregroundStyle(.secondary)
              .fixedSize(horizontal: false, vertical: true)
            Button("Add friend") { settings.social("friend:add:" + peer.key) }
              .buttonStyle(.borderedProminent)
          }
          Spacer()
        } else {
          Spacer()
          Image(systemName: "bubble.left.and.bubble.right.fill").font(.system(size: 34))
            .foregroundStyle(overlayAccent)
          Text(
            settings.prefs.account == nil
              ? "Friends" : (settings.prefs.show_presence ? "Friends" : "You’re invisible")
          ).font(.title2.bold())
          Text(
            settings.prefs.account == nil
              ? "People on your local network appear on the left. Sign in to add friends and chat."
              : settings.prefs.show_presence
                ? "Choose an online friend or someone on your local network."
                : "You can still see online friends and nearby players. Switch to Online to share your status and chat."
          ).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
          HStack {
            if settings.prefs.account == nil {
              Button("Create profile") { settings.update("create") }
                .buttonStyle(.borderedProminent)
            }
            Button("Privacy settings") { showSettings = true }
          }
          Spacer()
        }
        if let error = settings.socialError { Text(error).foregroundStyle(.secondary) }
      }.padding(20).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .background(.black.opacity(0.23))
    }
    .onChange(of: panel.selected) { _, _ in
      draft = ""
      panel.updateFocus()
    }
    .onChange(of: settings.prefs.selected) { _, _ in
      panel.selected = nil
      draft = ""
    }
    .sheet(isPresented: $showSettings) {
      SettingsView(settings: settings, onDone: { showSettings = false })
    }
    .sheet(isPresented: $lobby) { LobbyView(settings: settings) }
    .background(Color(red: 0.065, green: 0.067, blue: 0.12))
  }
}
