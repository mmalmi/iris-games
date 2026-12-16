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
  private var session: GameSession?
  private var overlay: NSHostingView<GameOverlay>?
  private var overlayKeys: Any?
  private var navMonitor: Any?
  private var menuAccessory: NSTitlebarAccessoryViewController?
  private let notices = SessionNotices()
  private let friends = FriendsPanel()
  private var padMenuHeld = false
  private var padTimer: Timer?
  private var lastButtons: UInt64 = 0

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.regular)
    NSApp.appearance = NSAppearance(named: .darkAqua)
    settings.openFriends = { [weak self] key in
      guard let self else { return }
      self.friends.show(self.settings, key: key)
    }
    settings.onMessage = { [weak self] key in
      guard let self else { return }
      self.notices.message(in: self.window, playing: self.player?.playing == true) { [weak self] in
        self?.settings.openFriends?(key)
      }
    }
    notices.openPlayers = { [weak self] in
      guard let self, self.session?.status != nil else { return }
      NSApp.activate()
      if self.window.isMiniaturized { self.window.deminiaturize(nil) }
      self.window.makeKeyAndOrderFront(nil)
      self.openMultiplayer()
    }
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
    navMonitor = NSEvent.addLocalMonitorForEvents(matching: [.otherMouseDown, .swipe]) {
      [weak self] event in
      guard let self, event.window === self.window, self.player == nil,
        self.window.attachedSheet == nil, !self.settings.presented
      else { return event }
      switch event.type {
      case .otherMouseDown:
        if event.buttonNumber == 3 {
          self.model.goBack()
          return nil
        }
        if event.buttonNumber == 4 {
          self.model.goForward()
          return nil
        }
      case .swipe:
        if event.deltaX > 0 {
          self.model.goBack()
          return nil
        }
        if event.deltaX < 0 {
          self.model.goForward()
          return nil
        }
      default:
        break
      }
      return event
    }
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
  @objc private func navigateBack() {
    if player == nil && window.attachedSheet == nil && !settings.presented { model.goBack() }
  }
  @objc private func navigateForward() {
    if player == nil && window.attachedSheet == nil && !settings.presented { model.goForward() }
  }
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
    command("Friends & Messages", #selector(openFriends), "j")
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
    let backItem = view.addItem(withTitle: "Back", action: #selector(navigateBack), keyEquivalent: "[")
    backItem.target = self
    let fwdItem = view.addItem(
      withTitle: "Forward", action: #selector(navigateForward), keyEquivalent: "]")
    fwdItem.target = self
    view.addItem(.separator())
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
    guard window.isKeyWindow, window.attachedSheet == nil, !settings.presented,
      player == nil || overlay != nil, model.busy == nil, model.join == nil, let pad = Gamepad.pad
    else { return }
    let input = Gamepad()
    let buttons = input.keys & ~lastButtons
    lastButtons = input.keys
    defer { padMenuHeld = input.menu }
    if overlay != nil, let session {
      if (input.menu && !padMenuHeld) || buttons & (1 << 21) != 0 {
        resume()
      } else if buttons & (1 << 16) != 0 {
        session.move(-1)
      } else if buttons & (1 << 17) != 0 {
        session.move(1)
      } else if buttons & (1 << 4) != 0 {
        perform(session.selected ?? .resume)
      }
      return
    }
    let count = model.page == nil ? model.filtered.count : model.listings.count
    if buttons & (1 << 21) != 0 {
      if model.canGoBack { model.goBack() } else { model.home() }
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
  @objc private func openFriends() { settings.openFriends?(nil) }
  @objc private func back() {
    if friends.focused {
      friends.close()
      return
    }
    guard window.attachedSheet == nil else { return }
    if player != nil { finish() } else { window.performClose(nil) }
  }
  @objc private func openBrowser() {
    if let link = model.active?.webLink { NSWorkspace.shared.open(link) }
  }
  @objc private func copyInvite() {
    guard let status = player?.currentStatus(), let game = model.active, status.canInvite else {
      return
    }
    let link = formatShareInvite(game: game, invite: status.invite)
    NSPasteboard.general.clearContents()
    let copied = NSPasteboard.general.setString(link, forType: .string)
    let success = status.world ? "World link copied" : "Invite copied"
    notices.show(
      copied ? success : "Couldn’t copy invite",
      icon: copied ? "checkmark" : "exclamationmark.triangle.fill", in: window)
  }

  private func perform(_ action: GameSession.Action) {
    guard let session, overlay != nil, window.attachedSheet == nil else { return }
    session.selected = nil
    switch action {
    case .resume: resume()
    case .invite: copyInvite()
    case .multiplayer: session.page = session.page == .multiplayer ? .menu : .multiplayer
    case .controls: session.page = session.page == .controls ? .menu : .controls
    case .browser: openBrowser()
    case .library: finish()
    }
  }

  @objc private func gameMenu() {
    guard window.attachedSheet == nil else { return }
    if overlay != nil { resume() } else { showOverlay(.menu) }
  }
  @objc private func openMultiplayer() {
    guard model.active?.manifest.multiplayer == true else { return }
    showOverlay(.multiplayer)
  }

  private func showOverlay(_ page: GameSession.Page) {
    guard let session, let player, let container = window.contentView,
      window.attachedSheet == nil
    else { return }
    session.page = page
    session.selected = nil
    guard overlay == nil else { return }
    player.playing = false
    let pad = Gamepad()
    padMenuHeld = pad.menu
    lastButtons = pad.keys
    session.fullscreen = window.styleMask.contains(.fullScreen)
    session.sensitivity = player.mouseSensitivity
    let game = session.game
    let multiplayer = MultiplayerView(
      game: game, settings: settings, session: session,
      onHost: { [weak self, weak player] access, maxPlayers in
        guard let self, let player else { return "Game is not running." }
        if game.manifest.netMode == "host" {
          return player.hostLive(settings: self.settings, access: access, maxPlayers: maxPlayers)
        }
        self.switchMode(game, mode: "host")
        return nil
      },
      onCreateWorld: { [weak self] in self?.switchMode(game, mode: "world") },
      onSetMaxPlayers: { [weak player] limit in player?.setMaxPlayers(limit) },
      onJoinToken: { [weak self] in self?.switchMode(game, mode: $0) },
      onJoinLink: { [weak self] link in
        self?.finish()
        self?.model.load(link)
      },
      onDisconnect: { [weak self, weak player] in
        guard let self, let player else { return nil }
        if let status = player.currentStatus(), !status.world && status.role == 1 {
          if let failure = player.stopHosting() { return failure }
          self.session?.status = nil
          self.session?.pinned = false
          self.notices.endSession()
          self.window.title = game.manifest.title
          return nil
        }
        self.switchMode(game, mode: "")
        return nil
      }
    )
    let menu = GameOverlay(
      session: session, settings: settings,
      multiplayer: multiplayer,
      perform: { [weak self] action in self?.perform(action) },
      toggleFullscreen: { [weak self] in self?.window.toggleFullScreen(nil) },
      toggleSound: { [weak self] in
        guard let self else { return }
        self.settings.update("sound")
        self.player?.muted = self.settings.prefs.muted
      },
      toggleFps: { [weak self] in
        self?.settings.update("fps")
      }
    )
    let view = NSHostingView(rootView: menu)
    view.sizingOptions = []
    view.frame = container.bounds
    view.autoresizingMask = [.width, .height]
    container.addSubview(view)
    overlay = view
    window.makeFirstResponder(view)
    overlayKeys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      guard let self, self.overlay != nil, event.window === self.window,
        self.window.attachedSheet == nil
      else { return event }
      if event.keyCode == 53 || (event.keyCode == 48 && event.modifierFlags.contains(.shift)) {
        if !event.isARepeat { self.resume() }
        return nil
      }
      guard !(self.window.firstResponder is NSTextView),
        event.modifierFlags.intersection([.command, .control, .option]).isEmpty
      else { return event }
      guard session.page == .menu else { return event }
      switch event.keyCode {
      case 126, 125:
        session.move(event.keyCode == 126 ? -1 : 1)
      case 36, 76:
        if !event.isARepeat { self.perform(session.selected ?? .resume) }
      default: return event
      }
      return nil
    }
  }

  private func closeOverlay() {
    guard let overlay else { return }
    if let overlayKeys { NSEvent.removeMonitor(overlayKeys) }
    overlayKeys = nil
    overlay.removeFromSuperview()
    self.overlay = nil
    if let session, let player {
      if abs(session.sensitivity - player.mouseSensitivity) > 0.001 {
        settings.update(String(format: "sensitivity:%.2f", session.sensitivity))
      }
      player.mouseSensitivity = settings.prefs.mouse_sensitivity
      player.muted = settings.prefs.muted
    }
  }
  private func resume() {
    closeOverlay()
    player?.playing = true
    window.makeFirstResponder(player)
  }

  private func endSession() {
    closeOverlay()
    notices.endSession()
    session = nil
    if let menuAccessory,
      let i = window.titlebarAccessoryViewControllers.firstIndex(of: menuAccessory)
    {
      window.removeTitlebarAccessoryViewController(at: i)
    }
    menuAccessory = nil
  }

  private func switchMode(_ game: Game, mode: String) {
    endSession()
    let saveError = player?.stop()
    player = nil
    model.active = game
    launch(game, mode)
    if let saveError { model.error = saveError }
  }

  private func launch(_ game: Game, _ mode: String) {
    let container = NSView(frame: window.contentView?.bounds ?? library.bounds)
    let view = PlayerView(frame: container.bounds)
    view.autoresizingMask = [.width, .height]
    container.addSubview(view)
    let session = GameSession(game)
    self.session = session
    player = view
    activeMode = mode
    let fpsBadge = PassthroughHostingView(
      rootView: FpsBadgeView(session: session, settings: settings))
    fpsBadge.sizingOptions = []
    fpsBadge.frame = container.bounds
    fpsBadge.autoresizingMask = [.width, .height]
    container.addSubview(fpsBadge)
    view.onExit = { [weak self] error in self?.handleExit(error) }
    view.onMenu = { [weak self] in self?.gameMenu() }
    view.onMultiplayer = { [weak self] in self?.openMultiplayer() }
    view.onFps = { [weak session] fps in session?.fps = fps }
    view.showingPlayers = { [weak session] in session?.page == .multiplayer }
    view.onStatus = { [weak self] status in
      guard let self, status != session.status else { return }
      let previous = session.status
      session.status = status
      let rosterIds = { (list: [PlayerView.Peer]?) in
        list?.map { "\($0.peerId):\($0.pubkey ?? "")" }
      }
      if status.connected
        && (previous?.connected != true || rosterIds(previous?.roster) != rosterIds(status.roster))
      {
        self.settings.playedWith(status.roster)
      }
      if !session.actions.contains(session.selected ?? .resume) { session.selected = nil }
      self.window.title = game.manifest.title + "    ·    " + status.label
      self.notices.update(
        session, previous: previous, in: self.window, notify: self.settings.joinNotices)
    }
    window.toolbar = nil
    window.titleVisibility = .visible
    window.contentView = container
    window.title = game.manifest.title
    let menu = NSTitlebarAccessoryViewController()
    menu.layoutAttribute = .right
    let button = NSButton(title: "Game menu   ⇧ Tab", target: self, action: #selector(gameMenu))
    button.isBordered = false
    button.font = .systemFont(ofSize: 12, weight: .medium)
    button.frame = NSRect(x: 0, y: 0, width: 138, height: 27)
    menu.view = button
    window.addTitlebarAccessoryViewController(menu)
    menuAccessory = menu
    view.start(game, mode: mode, settings: settings)
    if view.online, let status = view.currentStatus() { view.onStatus?(status) }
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
    endSession()
    let saveError = player?.stop()
    player = nil
    activeMode = ""
    model.active = nil
    showLibrary()
    model.error = message ?? saveError
  }
  func windowDidResignKey(_ notification: Notification) {
    player?.updateFocus(false)
    if let session { notices.updatePin(session, in: window) }
  }
  func windowDidBecomeKey(_ notification: Notification) {
    player?.updateFocus(true)
    notices.hidePanel()
  }
  func windowDidEnterFullScreen(_ notification: Notification) { session?.fullscreen = true }
  func windowDidExitFullScreen(_ notification: Notification) { session?.fullscreen = false }
  func windowWillExitFullScreen(_ notification: Notification) { player?.unlock() }
  func windowWillClose(_ notification: Notification) {
    friends.close()
    endSession()
    player?.stop()
  }
  func applicationWillTerminate(_ notification: Notification) {
    endSession()
    player?.stop()
  }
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
