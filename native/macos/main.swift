import AppKit
import GameController
import SwiftUI

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate {
  private let model = Library()
  private let settings = GameSettings()
  private var window: NSWindow!
  private var library: NSView!
  private lazy var toolbar = LibraryToolbar(model) { [weak self] in self?.addFolder() }
  private var player: PlayerView?
  private var activeMode = ""
  private var pendingURL: String?
  private var status: PlayerView.Multiplayer?
  private var padTimer: Timer?
  private var lastButtons: UInt64 = 0
  private weak var sensitivityLabel: NSTextField?
  private var sensitivityDraft: Float?

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.regular)
    NSApp.appearance = NSAppearance(named: .darkAqua)
    buildMenu()
    window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1060, height: 670),
      styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false
    )
    window.title = "Iris Games"
    window.minSize = NSSize(width: 750, height: 460)
    window.isReleasedWhenClosed = false
    window.collectionBehavior = .fullScreenPrimary
    window.acceptsMouseMovedEvents = true
    window.delegate = self
    library = NSHostingView(rootView: LibraryView(model: model, settings: settings))
    window.toolbarStyle = .unified
    window.backgroundColor = NSColor(srgbRed: 0.045, green: 0.049, blue: 0.104, alpha: 1)
    showLibrary()
    window.center()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate()
    model.onPlay = { [weak self] item, mode in self?.launch(item, mode) }
    for name in [Notification.Name.GCControllerDidConnect, .GCControllerDidDisconnect] {
      NotificationCenter.default.addObserver(
        self, selector: #selector(refreshController), name: name, object: nil)
    }
    refreshController()
    if let pendingURL { openAddress(pendingURL) }
    if let value = argument("--open") {
      openAddress(value)
    } else if let file = argument("--folder") {
      model.load(file, action: "import")
    } else if let name = argument("--play"),
      let game = model.games.first(where: { $0.builtin == name })
    {
      model.play(game)
    } else if pendingURL == nil {
      model.openStore()
    }
  }

  private func showLibrary() {
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.toolbar = toolbar.bar
    window.contentView = library
    window.title = "Iris Games"
  }
  @objc private func showSettings() {
    guard window.attachedSheet == nil, player == nil, model.busy == nil, model.join == nil else {
      return
    }
    settings.presented = true
  }
  @objc private func find() { if player == nil { toolbar.focus() } }
  private func argument(_ key: String) -> String? {
    let args = CommandLine.arguments
    guard let i = args.firstIndex(of: key), i + 1 < args.count else { return nil }
    return args[i + 1]
  }
  private func buildMenu() {
    let menu = NSMenu()
    func section(_ title: String) -> NSMenu {
      let item = NSMenuItem()
      let submenu = NSMenu(title: title)
      item.submenu = submenu
      menu.addItem(item)
      return submenu
    }
    let app = section("Iris Games")
    app.addItem(
      withTitle: "About Iris Games",
      action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
    app.addItem(withTitle: "Settings…", action: #selector(showSettings), keyEquivalent: ",")
      .target = self
    app.addItem(.separator())
    app.addItem(
      withTitle: "Hide Iris Games", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    app.addItem(
      withTitle: "Quit Iris Games", action: #selector(NSApplication.terminate(_:)),
      keyEquivalent: "q")
    let play = section("Game")
    func command(_ title: String, _ action: Selector, _ key: String) {
      play.addItem(withTitle: title, action: action, keyEquivalent: key).target = self
    }
    command("Search Games", #selector(find), "f")
    command("Add Game Folder…", #selector(addFolder), "o")
    command("Game Menu", #selector(gameMenu), "i")
    command("Multiplayer…", #selector(openMultiplayer), "")
    command("Copy Invite", #selector(copyInvite), "k")
    command("Open in Browser", #selector(openBrowser), "b")
    command("Return to Library", #selector(back), "w")
    let edit = section("Edit")
    for (name, key, action) in [
      ("Cut", "x", "cut:"), ("Copy", "c", "copy:"), ("Paste", "v", "paste:"),
      ("Select All", "a", "selectAll:"),
    ] {
      edit.addItem(withTitle: name, action: NSSelectorFromString(action), keyEquivalent: key)
    }
    let view = section("View")
    let full = view.addItem(
      withTitle: "Toggle Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)),
      keyEquivalent: "f")
    full.keyEquivalentModifierMask = [.control, .command]
    NSApp.mainMenu = menu
  }
  @objc private func refreshController() {
    padTimer?.invalidate()
    guard Gamepad.connected else {
      lastButtons = 0
      return
    }
    padTimer = Timer.scheduledTimer(withTimeInterval: 0.06, repeats: true) { [weak self] _ in
      self?.libraryController()
    }
  }
  private func libraryController() {
    guard window.isKeyWindow, !settings.presented, player == nil, model.busy == nil,
      model.join == nil,
      let pad = Gamepad.pad
    else { return }
    let count = model.page == nil ? model.filtered.count : model.listings.count
    let now = Gamepad().keys
    let buttons = now & ~lastButtons
    lastButtons = now
    if buttons & (1 << 21) != 0 {
      model.home()
      return
    }
    guard count > 0 else { return }
    if buttons & (1 << 16) != 0 { model.selected = max(0, model.selected - 1) }
    if buttons & (1 << 17) != 0 { model.selected = min(count - 1, model.selected + 1) }
    if buttons & (1 << 4) != 0 && pad.buttonA.isPressed {
      let i = min(count - 1, model.selected)
      if model.page != nil {
        model.load(model.listings[i].path + "/play")
      } else {
        model.play(model.filtered[i])
      }
    }
  }
  @objc private func addFolder() {
    guard player == nil, window.attachedSheet == nil, !settings.presented, model.join == nil,
      model.error == nil
    else { return }
    model.openFolder(in: window)
  }
  @objc private func back() { if player != nil { finish() } else { window.performClose(nil) } }
  @objc private func openBrowser() {
    if let link = model.active?.webLink { NSWorkspace.shared.open(link) }
  }
  @objc private func copyInvite() {
    _ = copyCurrentInvite()
  }
  @discardableResult private func copyCurrentInvite() -> Bool {
    guard let status = status ?? player?.currentStatus(), let game = model.active, status.canInvite
    else { return false }
    let link = formatShareInvite(game: game, invite: status.invite)
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(link, forType: .string)
    window.title = "Invite copied"
    return true
  }
  @objc private func sensitivityChanged(_ sender: NSSlider) {
    let stepped = (Float(sender.doubleValue) * 20).rounded() / 20
    let clamped = min(3.0, max(0.1, stepped))
    player?.mouseSensitivity = clamped
    sensitivityDraft = clamped
    sensitivityLabel?.stringValue = String(format: "%.2f×", clamped)
  }
  @objc private func gameMenu() {
    guard let player, player.playing, let game = model.active else { return }
    player.playing = false
    let alert = NSAlert()
    alert.messageText = game.manifest.title
    var info = [game.manifest.objective]
    if let status { info.append("\(status.detail) · Peers connected \(status.peers)") }
    info.append(
      game.manifest.controls.prefix(12).map {
        $0.key.replacingOccurrences(of: "Key", with: "") + "   " + $0.action
      }.joined(separator: "\n"))
    info.append(
      "Shift+Tab   Game menu\n⌃⌘F   Full screen"
        + (game.manifest.pointerLock ? "\nEsc   Release mouse" : ""))
    alert.informativeText = info.filter { !$0.isEmpty }.joined(separator: "\n\n")
    sensitivityDraft = nil
    sensitivityLabel = nil
    if game.manifest.pointerLock {
      let box = NSView(frame: NSRect(x: 0, y: 0, width: 280, height: 42))
      let heading = NSTextField(labelWithString: "Mouse sensitivity")
      heading.font = .systemFont(ofSize: NSFont.smallSystemFontSize, weight: .medium)
      heading.frame = NSRect(x: 0, y: 24, width: 200, height: 16)
      let readout = NSTextField(labelWithString: String(format: "%.2f×", player.mouseSensitivity))
      readout.font = .monospacedDigitSystemFont(ofSize: NSFont.smallSystemFontSize, weight: .semibold)
      readout.alignment = .right
      readout.frame = NSRect(x: 200, y: 24, width: 80, height: 16)
      let slider = NSSlider(
        value: Double(player.mouseSensitivity), minValue: 0.1, maxValue: 3.0,
        target: self, action: #selector(sensitivityChanged(_:)))
      slider.frame = NSRect(x: 0, y: 0, width: 280, height: 20)
      box.addSubview(heading)
      box.addSubview(readout)
      box.addSubview(slider)
      alert.accessoryView = box
      sensitivityLabel = readout
    }
    var commands: [() -> Void] = []
    func button(_ title: String, action: @escaping () -> Void) {
      alert.addButton(withTitle: title)
      commands.append(action)
    }
    button("Resume") {}
    if game.manifest.multiplayer {
      if status?.canInvite == true { button("Copy invite") { self.copyInvite() } }
      button("Multiplayer…") { DispatchQueue.main.async { self.multiplayerMenu() } }
    }
    if game.webLink != nil { button("Open in browser") { self.openBrowser() } }
    button(player.muted ? "Sound on" : "Mute") {
      self.settings.update("sound")
      player.muted = self.settings.prefs.muted
    }
    button("Return to library") { self.finish() }
    alert.beginSheetModal(for: window) { answer in
      if let next = self.sensitivityDraft {
        self.settings.update(String(format: "sensitivity:%.2f", next))
      }
      self.sensitivityDraft = nil
      self.sensitivityLabel = nil
      let i = answer.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
      if commands.indices.contains(i) { commands[i]() }
      if self.player === player && self.window.attachedSheet == nil {
        player.playing = true
        self.window.makeFirstResponder(player)
      }
    }
  }
  private func switchMode(_ game: Game, mode: String) {
    let saveError = player?.stop()
    player = nil
    status = nil
    model.active = game
    launch(game, mode)
    if let saveError { model.error = saveError }
  }
  @objc private func openMultiplayer() { multiplayerMenu() }
  private func multiplayerMenu() {
    guard let player, let game = model.active, game.manifest.multiplayer,
      window.attachedSheet == nil
    else { return }
    player.playing = false
    let sheet = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 470, height: 340),
      styleMask: [.titled], backing: .buffered, defer: false)
    sheet.appearance = NSAppearance(named: .darkAqua)
    sheet.isReleasedWhenClosed = false
    var afterClose: (() -> Void)?
    let closeSheet = { [weak self, weak sheet] in
      guard let self, let sheet else { return }
      self.window.endSheet(sheet)
    }
    let root = MultiplayerView(
      game: game,
      settings: settings,
      online: player.online,
      statusProvider: { [weak player] in player?.currentStatus() },
      onHost: { [weak self, weak player] access, maxPlayers in
        guard let self, let player else { return "Game is not running." }
        if game.manifest.netMode == "host" {
          return player.hostLive(settings: self.settings, access: access, maxPlayers: maxPlayers)
        }
        afterClose = { self.switchMode(game, mode: "host") }
        closeSheet()
        return nil
      },
      onCreateWorld: { [weak self] in
        afterClose = { self?.switchMode(game, mode: "world") }
        closeSheet()
      },
      onSetMaxPlayers: { [weak player] limit in
        player?.setMaxPlayers(limit)
      },
      onJoinToken: { [weak self] token in
        afterClose = { self?.switchMode(game, mode: token) }
        closeSheet()
      },
      onJoinLink: { [weak self] link in
        afterClose = {
          self?.finish()
          self?.model.load(link)
        }
        closeSheet()
      },
      onCopyInvite: { [weak self] in self?.copyCurrentInvite() ?? false },
      onDisconnect: { [weak self, weak player] in
        guard let self, let player else { return nil }
        let current = self.status ?? player.currentStatus()
        if current?.world == false && current?.role == 1 {
          if let failure = player.stopHosting() { return failure }
          self.status = nil
          self.window.title = game.manifest.title + "    ·    Shift+Tab for menu"
          return nil
        }
        afterClose = { self.switchMode(game, mode: "") }
        closeSheet()
        return nil
      },
      onClose: closeSheet
    )
    let controller = NSHostingController(rootView: root)
    controller.sizingOptions = [.preferredContentSize]
    sheet.contentViewController = controller
    sheet.setContentSize(controller.view.fittingSize)
    window.beginSheet(sheet) { _ in
      if let next = afterClose {
        next()
      } else if self.player === player {
        player.playing = true
        self.window.makeFirstResponder(player)
      }
    }
  }
  private func launch(_ game: Game, _ mode: String) {
    let view = PlayerView(frame: library.bounds)
    player = view
    activeMode = mode
    view.onExit = { [weak self] error in self?.handleExit(error) }
    view.onMenu = { [weak self] in self?.gameMenu() }
    view.onMultiplayer = { [weak self] in self?.multiplayerMenu() }
    view.onStatus = { [weak self] status in
      self?.status = status
      self?.window.title =
        game.manifest.title + "    ·    " + status.detail
        + (status.canInvite ? "    ·    ⌘K Copy invite" : "")
    }
    window.toolbar = nil
    window.titleVisibility = .visible
    window.contentView = view
    window.title = game.manifest.title + "    ·    Shift+Tab for menu"
    view.start(game, mode: mode, settings: settings)
  }
  private func handleExit(_ error: String?) {
    guard let error,
      let game = model.active,
      game.manifest.multiplayer,
      activeMode.hasPrefix("#join=") || activeMode.hasPrefix("#world=")
    else {
      finish(error)
      return
    }
    let failedMode = activeMode
    finish(nil)
    presentSessionIssue(game: game, reason: error, failedMode: failedMode)
  }
  private func presentSessionIssue(game: Game, reason: String, failedMode: String) {
    guard window.attachedSheet == nil else {
      model.error = reason
      return
    }
    let sheet = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 470, height: 320),
      styleMask: [.titled], backing: .buffered, defer: false)
    sheet.appearance = NSAppearance(named: .darkAqua)
    sheet.isReleasedWhenClosed = false
    var afterClose: (() -> Void)?
    let closeSheet = { [weak self, weak sheet] in
      guard let self, let sheet else { return }
      self.window.endSheet(sheet)
    }
    let root = SessionIssueView(
      game: game,
      reason: reason,
      failedMode: failedMode,
      onJoinToken: { [weak self] token in
        afterClose = { self?.model.play(game, mode: token) }
        closeSheet()
      },
      onJoinLink: { [weak self] link in
        afterClose = { self?.model.load(link) }
        closeSheet()
      },
      onHostOpen: { [weak self] in
        afterClose = {
          guard let self else { return }
          if game.manifest.netMode == "host" {
            self.model.play(game, mode: "")
            if let failure = self.player?.hostLive(
              settings: self.settings, access: "open",
              maxPlayers: game.manifest.effectiveMaxPlayers)
            {
              self.model.error = failure
            }
          } else {
            self.model.play(game, mode: "world")
          }
        }
        closeSheet()
      },
      onRetry: { [weak self] in
        afterClose = { self?.model.play(game, mode: failedMode) }
        closeSheet()
      },
      onPlaySolo: { [weak self] in
        afterClose = { self?.model.play(game, mode: "") }
        closeSheet()
      },
      onClose: closeSheet
    )
    let controller = NSHostingController(rootView: root)
    controller.sizingOptions = [.preferredContentSize]
    sheet.contentViewController = controller
    sheet.setContentSize(controller.view.fittingSize)
    window.beginSheet(sheet) { _ in
      afterClose?()
    }
  }
  private func finish(_ message: String? = nil) {
    let saveError = player?.stop()
    player = nil
    activeMode = ""
    status = nil
    model.active = nil
    showLibrary()
    model.error = message ?? saveError
  }
  func windowDidResignKey(_ notification: Notification) { player?.updateFocus(false) }
  func windowDidBecomeKey(_ notification: Notification) { player?.updateFocus(true) }
  func windowWillExitFullScreen(_ notification: Notification) { player?.unlock() }
  func windowWillClose(_ notification: Notification) { player?.stop() }
  func applicationWillTerminate(_ notification: Notification) { player?.stop() }
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
  private func openAddress(_ link: String) {
    guard link.hasPrefix("iris-games://open/") || link.hasPrefix("https://games.iris.to/") else {
      return
    }
    guard window != nil else {
      pendingURL = link
      return
    }
    guard player == nil, model.busy == nil, window.attachedSheet == nil, link.utf8.count <= 1024
    else { return }
    let prompt = NSAlert()
    prompt.messageText = "Open this link in Iris Games?"
    prompt.informativeText =
      "Opening a link can contact public relays and peers and download a game. Only continue if you trust the sender."
    prompt.addButton(withTitle: "Open")
    prompt.addButton(withTitle: "Cancel")
    prompt.beginSheetModal(for: window) { answer in
      if answer == .alertFirstButtonReturn { self.model.load(link) }
    }
  }
  func application(_ application: NSApplication, open urls: [URL]) {
    if let url = urls.first { openAddress(url.absoluteString) }
  }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.run()
