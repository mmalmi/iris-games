import AppKit
import SwiftUI

private struct Notice: View {
  let text: String
  let icon: String
  var detail: String?
  var activate: (() -> Void)?
  var unpin: (() -> Void)?

  private var content: some View {
    HStack(spacing: 12) {
      Image(systemName: icon).font(.system(size: 17, weight: .semibold))
        .foregroundStyle(overlayAccent)
      VStack(alignment: .leading, spacing: 3) {
        Text(text).font(.system(size: 14, weight: .bold, design: .rounded))
        if let detail { Text(detail).font(.system(size: 12)).foregroundStyle(.secondary) }
      }
      .lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(.leading, 16)
    .padding(.trailing, unpin == nil ? 16 : 0)
    .frame(maxHeight: .infinity)
    .contentShape(Rectangle())
  }

  var body: some View {
    HStack(spacing: 0) {
      if let activate {
        Button(action: activate) { content }
          .help(unpin == nil ? "Open in Iris Games" : "Return to game")
      } else {
        content
      }
      if let unpin {
        Button(action: unpin) {
          Image(systemName: "xmark").frame(width: 46).frame(maxHeight: .infinity)
            .contentShape(Rectangle())
        }
        .help("Unpin this card and keep playing").accessibilityLabel("Unpin game card")
      }
    }
    .buttonStyle(.plain)
    .foregroundStyle(.white)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Color(red: 0.092, green: 0.098, blue: 0.17), in: RoundedRectangle(cornerRadius: 15))
    .overlay(RoundedRectangle(cornerRadius: 15).strokeBorder(.white.opacity(0.13)))
  }
}

private final class NoticeView: NSHostingView<Notice> {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { rootView.activate != nil }
  override func hitTest(_ point: NSPoint) -> NSView? {
    rootView.activate == nil ? nil : super.hitTest(point)
  }
}

// Foreground gameplay toasts pass clicks through. Desktop banners never reveal
// a player name, message, or invite, and only activate the app on a deliberate click.
final class SessionNotices {
  private var toast: NoticeView?
  private var panel: NSPanel?
  private var banner: NSPanel?
  private var lastMessage = -Double.infinity
  var openPlayers: (() -> Void)?
  private var dismissal: DispatchWorkItem?
  private var lastJoin = -Double.infinity

  func update(
    _ session: GameSession, previous: PlayerView.Multiplayer?, in window: NSWindow,
    notify: Bool
  ) {
    guard let status = session.status else { return }
    let now = ProcessInfo.processInfo.systemUptime
    if notify, status.connected, let previous, previous.connected,
      status.players > previous.players, now - lastJoin >= 6
    {
      lastJoin = now
      let count = status.players - previous.players
      show(
        count == 1 ? "A player joined" : "\(count) players joined",
        icon: "person.2.fill", in: window, detail: "Iris Games  ·  \(status.players) players",
        activate: openPlayers)
    }
    if session.pinned { updatePin(session, in: window) }
  }

  func message(in window: NSWindow, playing: Bool, open: @escaping () -> Void) {
    let now = ProcessInfo.processInfo.systemUptime
    guard now - lastMessage >= 5 else { return }
    lastMessage = now
    show(
      "New message", icon: "bubble.left.fill", in: window,
      detail: playing && window.isKeyWindow ? "Friends  ·  ⇧ Tab" : "Iris Games  ·  Open chat",
      activate: open, interactive: !playing)
  }

  func sessionChat(in window: NSWindow, playing: Bool, open: @escaping () -> Void) {
    let now = ProcessInfo.processInfo.systemUptime
    guard now - lastMessage >= 5 else { return }
    lastMessage = now
    show(
      "New chat message", icon: "bubble.left.fill", in: window,
      detail: playing && window.isKeyWindow ? "Session chat  ·  Press T" : "Iris Games  ·  Open chat",
      activate: open, interactive: !playing)
  }

  func show(
    _ text: String, icon: String, in window: NSWindow, detail: String? = nil,
    activate: (() -> Void)? = nil, interactive: Bool = false
  ) {
    clearToast()
    var content = Notice(text: text, icon: icon, detail: detail)
    if let activate, interactive || !window.isKeyWindow {
      content.activate = { [weak self] in
        self?.clearToast()
        activate()
      }
    }
    if window.isKeyWindow, let container = window.contentView {
      let view = NoticeView(rootView: content)
      view.sizingOptions = []
      view.frame = NSRect(
        x: container.bounds.width - 262, y: 22, width: 240, height: detail == nil ? 46 : 62)
      view.autoresizingMask = [.minXMargin, .maxYMargin]
      container.addSubview(view)
      toast = view
    } else {

      float(content, screen: NSScreen.main, pinned: false)
    }
    let work = DispatchWorkItem { [weak self] in self?.clearToast() }
    dismissal = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 3, execute: work)
  }

  func updatePin(_ session: GameSession, in window: NSWindow) {
    guard session.pinned, !window.isKeyWindow, window.attachedSheet == nil,
      let status = session.status
    else { return }
    let notice = Notice(
      text: session.game.manifest.title, icon: "gamecontroller.fill", detail: status.label,
      activate: { [weak window] in
        if window?.isMiniaturized == true { window?.deminiaturize(nil) }
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate()
      },
      unpin: { [weak self, weak session] in
        session?.pinned = false
        self?.hidePanel()
      })
    float(notice, screen: window.screen ?? NSScreen.main, pinned: true)
  }

  private func float(_ notice: Notice, screen: NSScreen?, pinned: Bool) {
    if pinned, let view = panel?.contentView as? NSHostingView<Notice> {
      view.rootView = notice
      return
    }
    guard let screen else { return }
    let area = screen.visibleFrame
    let width: CGFloat = pinned ? 320 : 260
    let frame = NSRect(
      x: area.maxX - width - 18, y: area.minY + 18 + (!pinned && panel != nil ? 74 : 0),
      width: width, height: 66)
    let panel = NSPanel(
      contentRect: frame, styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered, defer: false)
    panel.isReleasedWhenClosed = false
    panel.isFloatingPanel = true
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .transient]
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hidesOnDeactivate = false
    panel.ignoresMouseEvents = notice.activate == nil
    let view = NoticeView(rootView: notice)
    view.sizingOptions = []
    panel.contentView = view
    panel.orderFrontRegardless()
    if pinned { self.panel = panel } else { banner = panel }
  }

  func hidePanel() {
    clearToast()
    panel?.orderOut(nil)
    panel = nil
  }
  private func clearToast() {
    dismissal?.cancel()
    dismissal = nil
    toast?.removeFromSuperview()
    toast = nil
    banner?.orderOut(nil)
    banner = nil
  }
  func endSession() {
    clearToast()
    hidePanel()
    lastJoin = -Double.infinity
  }
}
