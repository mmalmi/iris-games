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
  let lan, friend, outgoing: Bool?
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
  var panelWindow: NSWindow? { panel }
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

  private var friendRows: [Conversation] {
    settings.conversations.filter { $0.friend == true && !$0.request }
  }

  private var requestRows: [Conversation] {
    settings.conversations.filter { $0.request }
  }

  private var nearbyRows: [Conversation] {
    settings.conversations.filter { $0.friend != true && !$0.request }
  }

  private func statusSummary(_ row: Conversation) -> String {
    if row.request {
      return "Friend request"
    }
    if row.online {
      if row.friend != true && row.lan == true {
        return "Local network"
      }
      return (row.status?.isEmpty == false ? row.status! : "Online")
    }
    return "Offline"
  }

  private var lanBadge: some View {
    Text("LAN")
      .font(.caption2.weight(.semibold))
      .foregroundStyle(overlayAccent)
      .padding(.horizontal, 5).padding(.vertical, 1)
      .background(overlayAccent.opacity(0.14), in: Capsule())
  }

  private func send(_ row: Conversation) {
    guard !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      let data = try? JSONEncoder().encode(draft), let text = String(data: data, encoding: .utf8)
    else { return }
    if settings.social("send:" + row.key + ":" + text) { draft = "" }
  }

  @ViewBuilder private func rowButton(_ item: Conversation, showLanBadge: Bool) -> some View {
    Button {
      panel.selected = item.key
    } label: {
      HStack(spacing: 7) {
        Circle().fill(item.online ? overlayAccent : Color.gray).frame(width: 7, height: 7)
        Text(item.name).lineLimit(1)
        Spacer(minLength: 4)
        if showLanBadge && item.lan == true {
          lanBadge
        } else if item.friend != true && item.outgoing == true {
          Text("Sent")
            .font(.caption2)
            .foregroundStyle(.secondary)
        }
        if item.unread > 0 { Text(String(item.unread)).foregroundStyle(overlayAccent) }
      }.padding(9)
    }.buttonStyle(OverlayButton(selected: item.key == panel.selected))
  }

  @ViewBuilder private func list(_ title: String, rows: [Conversation]) -> some View {
    if !rows.isEmpty {
      Text(title).font(.headline).foregroundStyle(.secondary)
      ForEach(rows) { item in
        rowButton(item, showLanBadge: true)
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
    .padding(.top, friendRows.isEmpty && requestRows.isEmpty ? 0 : 8)

    if !settings.lanEnabled {
      Text("Peer discovery is off in Settings.")
        .font(.caption)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    } else if nearbyRows.isEmpty {
      let hasLanFriend = settings.conversations.contains { $0.lan == true }
      Text(hasLanFriend ? "Everyone nearby is in your list." : "No one else nearby yet.")
        .font(.caption)
        .foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    } else {
      ForEach(nearbyRows) { item in
        rowButton(item, showLanBadge: false)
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
            }.help("Sign in to chat and add friends")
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
            list("Players", rows: friendRows)
            list("Requests", rows: requestRows)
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
          HStack(spacing: 8) {
            Text(row.name).font(.title2.bold()).lineLimit(1)
            if row.lan == true {
              lanBadge
            }
            Spacer()
            Text(statusSummary(row)).font(.callout).foregroundStyle(.secondary)
            if row.friend != true && !row.request && settings.signedIn {
              if row.outgoing == true {
                Button("Cancel request") { settings.social("friend:cancel:" + row.key) }
                  .controlSize(.small)
              } else {
                Button("Add friend") { settings.social("friend:add:" + row.key) }
                  .controlSize(.small)
              }
            }
          }
          ScrollViewReader { reader in
            ScrollView {
              LazyVStack(spacing: 9) {
                if row.messages.isEmpty && row.friend != true && !row.request {
                  Text(
                    settings.signedIn
                      ? "Message directly on your local network, or add as a friend to stay connected anywhere."
                      : "Sign in to chat directly with people on your local network."
                  )
                  .font(.callout)
                  .foregroundStyle(.secondary)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .padding(.top, 4)
                }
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
              if !row.messages.isEmpty {
                reader.scrollTo(row.messages.count - 1, anchor: .bottom)
              }
            }
          }
          if !settings.signedIn {
            HStack {
              Button("Create profile") { settings.update("create") }
                .buttonStyle(.borderedProminent)
              Button("Settings") { showSettings = true }
            }
          } else if row.request {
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
            let needsLanVisible = row.friend != true && !settings.lanVisible
            let canSend = row.online && settings.prefs.show_presence && !needsLanVisible
            HStack {
              TextField(
                !settings.prefs.show_presence
                  ? "Switch to Online to send"
                  : needsLanVisible
                    ? "Turn on Visible on local network to message"
                    : "Message",
                text: $draft
              ).onSubmit { send(row) }
              Button("Send") { send(row) }.disabled(draft.isEmpty)
            }.disabled(!canSend)
          }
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
              ? "People on your local network appear on the left. Sign in to chat and add friends."
              : settings.prefs.show_presence
                ? "Choose an online friend or someone on your local network to start chatting."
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
