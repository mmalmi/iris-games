import AppKit
import Combine
import GameController
import SwiftUI

final class App: NSObject, NSApplicationDelegate, NSWindowDelegate {
  private let model = Library()
  private let settings = GameSettings()
  private lazy var updater = AppUpdater(settings: settings)
  private var window: NSWindow!
  private var libraryRoot: NSView!
  private var library: NSView!
  private var miniHost: NSView?
  private lazy var toolbar = LibraryToolbar(model) { [weak self] in self?.addFolder() }
  private var player: PlayerView?
  private var docked = false
  private var isFullscreenPlaying: Bool { player != nil && !docked }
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
  private var prefsSub: AnyCancellable?
  private var gameUpdateTimer: Timer?
  private var gameUpdateGeneration = 0

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.regular)
    NSApp.appearance = NSAppearance(named: .darkAqua)
    settings.updater = updater
    updater.onQuitToFinish = {
      DispatchQueue.main.async { NSApp.terminate(nil) }
    }
    settings.openFriends = { [weak self] key in
      guard let self else { return }
      self.friends.show(self.settings, key: key)
    }
    settings.onProfileSaved = { [weak self] in
      guard let self else { return }
      self.player?.applyProfile(self.settings)
    }
    prefsSub = settings.$prefs.sink { [weak self] prefs in
      DispatchQueue.main.async {
        self?.syncVoice()
        self?.session?.refreshVisibleChat(autoMuteOvermuted: prefs.auto_mute_overmuted)
        self?.updater.poll()
      }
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
      if self.docked { self.expandDocked() }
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
    libraryRoot = NSView(frame: NSRect(x: 0, y: 0, width: 1060, height: 670))
    library = NSHostingView(
      rootView: LibraryView(model: model, settings: settings, updater: updater))
    library.frame = libraryRoot.bounds
    library.autoresizingMask = [.width, .height]
    libraryRoot.addSubview(library)
    window.toolbarStyle = .unified
    window.backgroundColor = NSColor(srgbRed: 0.045, green: 0.049, blue: 0.104, alpha: 1)
    showLibrary()
    window.center()
    if CommandLine.arguments.contains("--self-test") {
      model.onPlay = { [weak self] item, mode in self?.launch(item, mode) }
      window.orderBack(nil)
      DispatchQueue.main.async { [weak self] in
        self?.runSelfTest()
      }
      return
    }
    let startMinimized =
      (CommandLine.arguments.contains("--minimized")
        || CommandLine.arguments.contains("--hidden")
        || CommandLine.arguments.contains("--background"))
      && pendingURL == nil
      && argument("--open") == nil
      && argument("--folder") == nil
      && argument("--play") == nil
    if startMinimized {
      window.orderBack(nil)
      window.miniaturize(nil)
    } else {
      window.makeKeyAndOrderFront(nil)
      NSApp.activate()
    }
    model.onPlay = { [weak self] item, mode in self?.launch(item, mode) }
    for name in [Notification.Name.GCControllerDidConnect, .GCControllerDidDisconnect] {
      NotificationCenter.default.addObserver(
        self, selector: #selector(refreshController), name: name, object: nil)
    }
    refreshController()
    navMonitor = NSEvent.addLocalMonitorForEvents(matching: [.otherMouseDown, .swipe]) {
      [weak self] event in
      guard let self else { return event }
      let targetWindow = event.window ?? NSApp.keyWindow
      switch event.type {
      case .otherMouseDown:
        if event.buttonNumber == 3 {
          return self.handleNavBack(in: targetWindow) ? nil : event
        }
        if event.buttonNumber == 4 {
          return self.handleNavForward(in: targetWindow) ? nil : event
        }
      case .swipe:
        if event.deltaX > 0 {
          return self.handleNavBack(in: targetWindow) ? nil : event
        }
        if event.deltaX < 0 {
          return self.handleNavForward(in: targetWindow) ? nil : event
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
      if let game = autostartHostGame() {
        model.play(game)
      } else {
        model.openStore()
      }
    }
  }

  private func autostartHostGame() -> Game? {
    var saves = Library.store.appendingPathComponent("Saves")
    if let account = settings.prefs.account { saves.appendPathComponent(account.npub) }
    let known = model.games.map(\.id).joined(separator: "\n")
    guard let raw = iris_autostart_host(saves.path, known, settings.rawHandle) else { return nil }
    let id = takeString(raw)
    return model.games.first(where: { $0.id == id })
  }

  private func showLibrary() {
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.toolbar = toolbar.bar
    window.contentView = libraryRoot
    window.title = "Iris Games"
  }
  @objc private func showSettings() {
    guard window.attachedSheet == nil, !isFullscreenPlaying, model.busy == nil, model.join == nil
    else {
      return
    }
    settings.presented = true
  }
  @objc private func checkForUpdates() {
    updater.checkNow()
    if !isFullscreenPlaying && window.attachedSheet == nil && model.busy == nil && model.join == nil {
      settings.presented = true
    }
  }
  @objc private func find() { if !isFullscreenPlaying { toolbar.focus() } }
  @discardableResult
  private func handleNavBack(in eventWindow: NSWindow?) -> Bool {
    if let fp = friends.panelWindow,
      eventWindow === fp || eventWindow?.sheetParent === fp
    {
      if let sheet = fp.attachedSheet {
        fp.endSheet(sheet)
      } else {
        friends.close()
      }
      return true
    }
    guard eventWindow === window || eventWindow?.sheetParent === window,
      !isFullscreenPlaying
    else { return false }
    if settings.presented {
      settings.presented = false
      return true
    }
    if model.join != nil {
      model.join = nil
      return true
    }
    if model.error != nil {
      model.error = nil
      return true
    }
    if let sheet = window.attachedSheet {
      window.endSheet(sheet)
      return true
    }
    model.goBack()
    return true
  }

  @discardableResult
  private func handleNavForward(in eventWindow: NSWindow?) -> Bool {
    guard eventWindow === window, !isFullscreenPlaying,
      window.attachedSheet == nil, !settings.presented
    else { return false }
    model.goForward()
    return true
  }

  @objc private func navigateBack() {
    handleNavBack(in: NSApp.keyWindow ?? window)
  }
  @objc private func navigateForward() {
    handleNavForward(in: NSApp.keyWindow ?? window)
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
    app.addItem(withTitle: "Check for Updates…", action: #selector(checkForUpdates), keyEquivalent: "")
      .target = self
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
      !isFullscreenPlaying || overlay != nil, model.busy == nil, model.join == nil,
      let pad = Gamepad.pad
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
    if buttons & (1 << 16) != 0 { model.moveSelection(-1, count: count) }
    if buttons & (1 << 17) != 0 { model.moveSelection(1, count: count) }
    if buttons & (1 << 4) != 0 && pad.buttonA.isPressed {
      let i = min(count - 1, model.selected)
      if model.page != nil {
        model.load(model.listings[i].path + "/play")
      } else {
        model.playFromLibrary(model.filtered[i])
      }
    }
  }
  @objc private func addFolder() {
    guard !isFullscreenPlaying, window.attachedSheet == nil, !settings.presented, model.join == nil,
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
    if isFullscreenPlaying { dockPlayer() } else { window.performClose(nil) }
  }
  @objc private func openBrowser() {
    if let link = (model.active ?? session?.game)?.webLink { NSWorkspace.shared.open(link) }
  }
  @objc private func copyInvite() {
    guard let status = player?.currentStatus(), let game = model.active ?? session?.game,
      status.canInvite
    else {
      return
    }
    NSPasteboard.general.clearContents()
    let link = formatShareInvite(game: game, invite: status.invite)
    let copied = NSPasteboard.general.setString(link, forType: .string)
    let success = status.world ? "World link copied" : "Invite copied"
    notices.show(
      copied ? success : "Couldn’t copy invite",
      icon: copied ? "checkmark" : "exclamationmark.triangle.fill", in: window)
  }

  private func toggleSound() {
    settings.update("sound")
    player?.muted = settings.prefs.muted
  }

  private func perform(_ action: GameSession.Action) {
    guard let session, overlay != nil, window.attachedSheet == nil else { return }
    session.selected = nil
    switch action {
    case .resume: resume()
    case .chat:
      session.page = session.page == .chat ? .menu : .chat
      if session.page == .chat { session.chatUnread = 0 }
    case .invite: copyInvite()
    case .multiplayer: session.page = session.page == .multiplayer ? .menu : .multiplayer
    case .controls: session.page = session.page == .controls ? .menu : .controls
    case .browser: openBrowser()
    case .library: dockPlayer()
    case .quit: finish()
    }
  }

  @objc private func gameMenu() {
    guard window.attachedSheet == nil, isFullscreenPlaying else { return }
    if overlay != nil { resume() } else { showOverlay(.menu) }
  }
  @objc private func openMultiplayer() {
    guard isFullscreenPlaying, model.active?.manifest.multiplayer == true else { return }
    showOverlay(.multiplayer)
  }
  /// F1 opens Controls from play or any overlay page, and returns to the game from Controls.
  private func toggleControls() {
    guard isFullscreenPlaying, session != nil, window.attachedSheet == nil else { return }
    if overlay != nil && session?.page == .controls {
      resume()
    } else {
      showOverlay(.controls)
    }
  }
  private func openChat() {
    guard isFullscreenPlaying, session?.status != nil, window.attachedSheet == nil else { return }
    if overlay != nil && session?.page == .chat {
      resume()
    } else {
      showOverlay(.chat)
    }
  }
  private func syncVoice(allowPrompt: Bool = false) {
    guard let session else { return }
    let active = session.status != nil
    let prefs = settings.prefs
    if !active || !prefs.voice_speak {
      session.micActivated = false
    }
    // Keep mic hardware closed on session join/host in PTT mode until the user
    // explicitly turns mic on in this session or presses V to talk.
    let speakHardware =
      active && prefs.voice_speak && (prefs.mic_mode == "open" || session.micActivated)
    session.voice.configure(
      listen: active && prefs.voice_listen,
      speak: speakHardware,
      micMode: prefs.mic_mode,
      deviceUID: prefs.mic_device_id,
      compressor: prefs.voice_compressor,
      allowPrompt: allowPrompt
    )
    player?.setVoiceState(
      listen: active && prefs.voice_listen,
      speakArmed: active && prefs.voice_speak
        && (session.voice.speaking || prefs.mic_mode == "ptt")
    )
  }

  private func toggleMicFromUser() {
    guard let session else { return }
    if session.voice.permissionNeeded {
      session.micActivated = true
      syncVoice(allowPrompt: true)
      return
    }
    if settings.prefs.voice_speak {
      session.micActivated = false
      settings.update("voice_speak")
    } else {
      session.micActivated = true
      settings.update("voice_speak")
      syncVoice(allowPrompt: true)
    }
  }

  private func activatePtt(_ held: Bool) {
    guard let session else { return }
    if held && !session.voice.speaking && settings.prefs.voice_speak
      && settings.prefs.mic_mode == "ptt"
    {
      session.micActivated = true
      syncVoice(allowPrompt: true)
    }
    session.pttHeld = held
    session.voice.setPttHeld(held)
  }
  private func syncChat(status: PlayerView.Multiplayer) {
    guard let session, let player else { return }
    let nextSeq = status.chatSeq ?? 0
    guard nextSeq != session.chatSeq || (session.allChatMessages.isEmpty && nextSeq > 0) else {
      return
    }
    let oldIds = Set(session.allChatMessages.map(\.id))
    let (seq, messages) = player.chatMessages()
    session.chatSeq = seq
    session.allChatMessages = messages
    let autoMute = settings.prefs.auto_mute_overmuted
    session.refreshVisibleChat(autoMuteOvermuted: autoMute)
    let remoteNew = messages.filter { msg in
      !msg.mine && !oldIds.contains(msg.id)
        && !session.isPeerMuted(
          peerId: msg.peerId, pubkey: msg.pubkey, autoMuteOvermuted: autoMute)
    }
    if !remoteNew.isEmpty && !(overlay != nil && session.page == .chat) {
      session.chatUnread += remoteNew.count
      if !settings.prefs.hud_chat {
        notices.sessionChat(in: window, playing: player.playing) { [weak self] in
          self?.openChat()
        }
      }
    }
  }

  private func showOverlay(_ page: GameSession.Page) {
    guard let session, let player, let container = window.contentView,
      window.attachedSheet == nil
    else { return }
    session.page = page
    session.selected = nil
    session.overlayOpen = true
    if page == .chat { session.chatUnread = 0 }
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
        return player.hostLive(settings: self.settings, access: access, maxPlayers: maxPlayers)
      },
      onCreateWorld: { [weak self] in self?.switchMode(game, mode: "world") },
      onCopyInvite: { [weak self] in self?.copyInvite() },
      onSetMaxPlayers: { [weak player] limit in player?.setMaxPlayers(limit) },
      onKickPeer: { [weak player] peerId in player?.kickPeer(peerId) },
      onJoinToken: { [weak self] in self?.switchMode(game, mode: $0) },
      onJoinLink: { [weak self] link in
        self?.finish()
        self?.model.load(link)
      },
      onDisconnect: { [weak self, weak player] restartSolo in
        guard let self, let player else { return nil }
        if let status = player.currentStatus(), !status.world && status.role == 1 {
          if let failure = player.stopHosting(restartSolo: restartSolo) { return failure }
          if restartSolo {
            self.switchMode(game, mode: "solo")
            return nil
          }
          self.session?.status = nil
          self.session?.pinned = false
          self.session?.micActivated = false
          self.session?.voice.stop()
          self.session?.allChatMessages = []
          self.session?.chatMessages = []
          self.session?.chatUnread = 0
          self.session?.chatSeq = 0
          self.session?.clearPeerMutes()
          self.notices.endSession()
          self.window.title = game.manifest.title
          return nil
        }
        self.switchMode(game, mode: "solo")
        return nil
      }
    )
    let menu = GameOverlay(
      session: session, settings: settings,
      multiplayer: multiplayer,
      perform: { [weak self] action in self?.perform(action) },
      applyUpdate: { [weak self] in self?.applyGameUpdate() },
      sendChat: { [weak self] text in
        guard let self, let player = self.player, let session = self.session else {
          return "Session unavailable."
        }
        let (msg, err) = player.sendChat(text, name: self.settings.prefs.account?.name)
        if let msg {
          let (seq, all) = player.chatMessages()
          session.chatSeq = seq
          session.allChatMessages = all.isEmpty ? session.allChatMessages + [msg] : all
          session.refreshVisibleChat(autoMuteOvermuted: self.settings.prefs.auto_mute_overmuted)
        }
        return err
      },
      toggleMic: { [weak self] in self?.toggleMicFromUser() },
      toggleFullscreen: { [weak self] in self?.window.toggleFullScreen(nil) },
      toggleSound: { [weak self] in
        self?.toggleSound()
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
    overlayKeys = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { [weak self] event in
      guard let self, self.overlay != nil, event.window === self.window,
        self.window.attachedSheet == nil
      else { return event }
      if event.type == .keyUp {
        if event.keyCode == 9 {
          session.pttHeld = false
          session.voice.setPttHeld(false)
        }
        return event
      }
      if event.keyCode == 53 || (event.keyCode == 48 && event.modifierFlags.contains(.shift)) {
        if !event.isARepeat { self.resume() }
        return nil
      }
      if event.keyCode == 122 {
        if !event.isARepeat { self.toggleControls() }
        return nil
      }
      guard !(self.window.firstResponder is NSTextView),
        event.modifierFlags.intersection([.command, .control, .option]).isEmpty
      else { return event }
      if event.keyCode == 9 && session.status != nil
        && (session.voice.speaking || self.settings.prefs.voice_speak)
        && self.settings.prefs.mic_mode == "ptt"
      {
        if !event.isARepeat {
          self.activatePtt(true)
        }
        return nil
      }
      if event.keyCode == 8 && (session.page == .menu || session.page == .controls) {
        if !event.isARepeat { self.perform(.controls) }
        return nil
      }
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
    session?.pttHeld = false
    session?.voice.setPttHeld(false)
    overlay.removeFromSuperview()
    self.overlay = nil
    session?.overlayOpen = false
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

  private func startGameUpdateWatch() {
    stopGameUpdateWatch()
    let timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
      self?.pollGameUpdate()
    }
    timer.tolerance = 0.15
    gameUpdateTimer = timer
  }

  private func stopGameUpdateWatch() {
    gameUpdateGeneration &+= 1
    gameUpdateTimer?.invalidate()
    gameUpdateTimer = nil
  }

  private func pollGameUpdate() {
    guard let session, let player else { return }
    let next = player.currentGameUpdate()
    if session.availableUpdate != next {
      let prevKey = session.availableUpdate?.releaseKey
      session.availableUpdate = next
      session.updateError = nil
      if let next {
        if !session.dismissedUpdateKey.isEmpty && session.dismissedUpdateKey != next.releaseKey {
          session.dismissedUpdateKey = ""
        }
        if prevKey != next.releaseKey {
          model.applyListingUpdate(
            ListingUpdate(
              path: next.path,
              removed: false,
              title: next.title,
              objective: next.objective,
              version: next.version,
              updatedAt: next.updatedAt
            ))
        }
      } else {
        session.dismissedUpdateKey = ""
      }
    }
  }

  private func applyGameUpdate() {
    guard let session, let update = session.availableUpdate, !session.updatingGame else { return }
    session.updatingGame = true
    session.updateError = nil
    gameUpdateGeneration &+= 1
    let gen = gameUpdateGeneration
    let link = update.link
    Library.worker.async { [weak self] in
      let result = try? Library.request("resolve", link)
      DispatchQueue.main.async { [weak self] in
        guard let self, self.gameUpdateGeneration == gen, let session = self.session else { return }
        session.updatingGame = false
        guard let result, result.error == nil, let id = result.id, let manifest = result.manifest
        else {
          let message = "Couldn’t load update. Try again."
          session.updateError = message
          self.notices.show(message, icon: "exclamationmark.triangle.fill", in: self.window)
          return
        }
        self.reloadWithUpdatedGame(id: id, manifest: manifest, link: result.link ?? link)
      }
    }
  }

  private func dismissGameUpdate() {
    guard let session, let update = session.availableUpdate, !session.updatingGame else { return }
    session.dismissedUpdateKey = update.releaseKey
  }

  private func reloadWithUpdatedGame(id: String, manifest: Manifest, link: String?) {
    guard let nextGame = model.installResolvedGame(id: id, manifest: manifest, link: link) else {
      return
    }
    let nextMode: String =
      if activeMode.hasPrefix("#join=") || activeMode.hasPrefix("#world=") || activeMode == "solo" {
        activeMode
      } else {
        ""
      }
    miniHost?.removeFromSuperview()
    miniHost = nil
    docked = false
    model.hasDockedGame = false
    endSession()
    let saveError = player?.stop(clearAutostart: true)
    player = nil
    model.active = nextGame
    launch(nextGame, nextMode)
    if let saveError { model.error = saveError }
  }

  private func endSession() {
    stopGameUpdateWatch()
    closeOverlay()
    notices.endSession()
    session?.voice.stop()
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
    let saveError = player?.stop(clearAutostart: true)
    player = nil
    model.active = game
    launch(game, mode)
    if let saveError { model.error = saveError }
  }

  private func attachFullscreenPlayer(_ view: PlayerView, session: GameSession) {
    let container = NSView(frame: window.contentView?.bounds ?? libraryRoot.bounds)
    view.removeFromSuperview()
    view.frame = container.bounds
    view.autoresizingMask = [.width, .height]
    container.addSubview(view)
    let hudInteractive: () -> Bool = { [weak session] in
      guard let session else { return false }
      return !session.pointerCaptured && !session.overlayOpen
    }
    let topLeftHud = InteractiveHudHostingView(
      rootView: HudTopLeftView(
        session: session, settings: settings,
        onOpenOverlay: { [weak self] in self?.gameMenu() },
        onOpenControls: { [weak self] in self?.toggleControls() },
        onClickToPlay: { [weak view] in view?.focusAndLock() }))
    topLeftHud.isInteractive = hudInteractive
    topLeftHud.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(topLeftHud)
    NSLayoutConstraint.activate([
      topLeftHud.topAnchor.constraint(equalTo: container.topAnchor),
      topLeftHud.leadingAnchor.constraint(equalTo: container.leadingAnchor),
    ])

    let bottomLeftHud = InteractiveHudHostingView(
      rootView: HudChatFeedView(
        session: session, settings: settings,
        onOpenChat: { [weak self] in self?.openChat() }))
    bottomLeftHud.isInteractive = hudInteractive
    bottomLeftHud.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(bottomLeftHud)
    NSLayoutConstraint.activate([
      bottomLeftHud.bottomAnchor.constraint(equalTo: container.bottomAnchor),
      bottomLeftHud.leadingAnchor.constraint(equalTo: container.leadingAnchor),
    ])

    let topRightHud = InteractiveHudHostingView(
      rootView: HudTopRightView(
        session: session, settings: settings, voice: session.voice,
        onOpenPlayers: { [weak self] in self?.openMultiplayer() },
        onOpenChat: { [weak self] in self?.openChat() },
        onAllowMic: { [weak self] in self?.toggleMicFromUser() },
        onApplyUpdate: { [weak self] in self?.applyGameUpdate() },
        onDismissUpdate: { [weak self] in self?.dismissGameUpdate() }))
    topRightHud.isInteractive = hudInteractive
    topRightHud.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(topRightHud)
    NSLayoutConstraint.activate([
      topRightHud.topAnchor.constraint(equalTo: container.topAnchor),
      topRightHud.trailingAnchor.constraint(equalTo: container.trailingAnchor),
    ])

    let slowHud = InteractiveHudHostingView(
      rootView: HudSlowBannerView(
        session: session,
        onWait: { [weak session] in session?.waitOnSlowGame() },
        onStop: { [weak self] in self?.finish(nil) }))
    slowHud.isInteractive = { [weak session] in
      guard let session else { return false }
      return session.slowGame && !session.slowSnoozed && !session.overlayOpen
    }
    slowHud.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(slowHud)
    NSLayoutConstraint.activate([
      slowHud.topAnchor.constraint(equalTo: container.topAnchor),
      slowHud.centerXAnchor.constraint(equalTo: container.centerXAnchor),
    ])
    window.toolbar = nil
    window.titleVisibility = .visible
    window.contentView = container
    if let status = session.status {
      window.title = session.game.manifest.title + "    ·    " + status.label
    } else {
      window.title = session.game.manifest.title
    }
    if menuAccessory == nil {
      let menu = NSTitlebarAccessoryViewController()
      menu.layoutAttribute = .right
      let button = NSButton(title: "Game menu   ⇧ Tab", target: self, action: #selector(gameMenu))
      button.isBordered = false
      button.font = .systemFont(ofSize: 12, weight: .medium)
      button.frame = NSRect(x: 0, y: 0, width: 138, height: 27)
      menu.view = button
      window.addTitlebarAccessoryViewController(menu)
      menuAccessory = menu
    }
  }

  private func dockPlayer() {
    guard let player, let session, !docked else { return }
    closeOverlay()
    if let menuAccessory,
      let i = window.titlebarAccessoryViewControllers.firstIndex(of: menuAccessory)
    {
      window.removeTitlebarAccessoryViewController(at: i)
    }
    menuAccessory = nil
    docked = true
    player.docked = true
    player.playing = false
    model.active = nil
    model.hasDockedGame = true
    showLibrary()
    miniHost?.removeFromSuperview()
    let width: CGFloat = 280
    let height: CGFloat = 158
    let margin: CGFloat = 18
    let rootBounds = libraryRoot.bounds
    let host = NSView(
      frame: NSRect(
        x: max(margin, rootBounds.width - width - margin),
        y: margin, width: width, height: height))
    host.autoresizingMask = [.minXMargin, .maxYMargin]
    host.wantsLayer = true
    host.shadow = NSShadow()
    host.layer?.shadowColor = NSColor.black.cgColor
    host.layer?.shadowOpacity = 0.55
    host.layer?.shadowRadius = 18
    host.layer?.shadowOffset = CGSize(width: 0, height: -6)
    let clip = NSView(frame: host.bounds)
    clip.autoresizingMask = [.width, .height]
    clip.wantsLayer = true
    clip.layer?.cornerRadius = 14
    clip.layer?.masksToBounds = true
    clip.layer?.backgroundColor = NSColor(srgbRed: 0.045, green: 0.049, blue: 0.104, alpha: 1).cgColor
    player.removeFromSuperview()
    player.frame = clip.bounds
    player.autoresizingMask = [.width, .height]
    clip.addSubview(player)
    let chrome = NSHostingView(
      rootView: MiniPlayerChrome(
        session: session, settings: settings,
        onExpand: { [weak self] in self?.expandDocked() },
        onToggleMute: { [weak self] in self?.toggleSound() },
        onClose: { [weak self] in self?.finish() }))
    chrome.sizingOptions = []
    chrome.frame = clip.bounds
    chrome.autoresizingMask = [.width, .height]
    chrome.wantsLayer = true
    chrome.layer?.backgroundColor = NSColor.clear.cgColor
    clip.addSubview(chrome)
    host.addSubview(clip)
    libraryRoot.addSubview(host)
    miniHost = host
    DispatchQueue.main.async { [weak player] in
      player?.redrawCurrentFrame()
    }
  }

  private func expandDocked() {
    guard let player, let session, docked else { return }
    miniHost?.removeFromSuperview()
    miniHost = nil
    docked = false
    model.hasDockedGame = false
    model.active = session.game
    updater.setPlaying(true)
    attachFullscreenPlayer(player, session: session)
    player.docked = false
    player.playing = true
    window.makeFirstResponder(player)
  }

  private func launch(_ game: Game, _ mode: String) {
    if docked, let existing = player {
      if existing.game.id == game.id && mode.isEmpty {
        expandDocked()
        return
      }
      miniHost?.removeFromSuperview()
      miniHost = nil
      docked = false
      model.hasDockedGame = false
      endSession()
      _ = existing.stop(clearAutostart: true)
      player = nil
    }
    let view = PlayerView(frame: window.contentView?.bounds ?? libraryRoot.bounds)
    let session = GameSession(game)
    self.session = session
    player = view
    activeMode = mode
    session.voice.onSend = { [weak view] data, seq, tsMs in
      view?.sendVoice(data, seq: seq, tsMs: tsMs)
    }
    session.voice.onPermissionDenied = { [weak self] in
      guard let self else { return }
      self.session?.micActivated = false
      if self.settings.prefs.voice_speak {
        self.settings.update("voice_speak")
      }
    }
    view.onExit = { [weak self] error in self?.handleExit(error) }
    view.onMenu = { [weak self] in self?.gameMenu() }
    view.onChat = { [weak self] in self?.openChat() }
    view.onControls = { [weak self] in self?.toggleControls() }
    view.onMultiplayer = { [weak self] in self?.openMultiplayer() }
    view.voicePttActive = { [weak self, weak session] in
      guard let self, let session else { return false }
      return (session.voice.speaking || self.settings.prefs.voice_speak)
        && self.settings.prefs.mic_mode == "ptt"
    }
    view.onPtt = { [weak self] held in
      self?.activatePtt(held)
    }
    view.onVoicePacket = { [weak self, weak session] peerId, seq, data in
      guard let self, let session else { return }
      let peerKey = session.status?.roster.first(where: { $0.peerId == Int(peerId) })?.pubkey
      if session.isPeerMuted(
        peerId: Int(peerId),
        pubkey: peerKey,
        autoMuteOvermuted: self.settings.prefs.auto_mute_overmuted
      ) {
        return
      }
      session.voice.receivePacket(peerId: peerId, seq: seq, data: data)
    }
    view.onPointerState = { [weak session] wants, captured, focused in
      session?.wantsPointerLock = wants
      session?.pointerCaptured = captured
      session?.windowFocused = focused
    }
    view.onFps = { [weak session] fps in session?.fps = fps }
    view.onSlow = { [weak session] slow in session?.setSlowGame(slow) }
    view.playerRowsMode = { [weak self, weak session] in
      guard let self, let session else { return 0 }
      if session.overlayOpen {
        return session.page == .multiplayer ? 2 : 0
      }
      return self.settings.prefs.show_players ? 1 : 0
    }
    view.onStatus = { [weak self] status in
      guard let self else { return }
      let previous = session.status
      let changed = status != previous
      if changed {
        session.status = status
      }
      if previous == nil {
        self.syncVoice()
      }
      self.syncChat(status: status)
      guard changed else { return }
      let rosterIds = { (list: [PlayerView.Peer]?) in
        list?.map { "\($0.peerId):\($0.pubkey ?? "")" }
      }
      if status.connected
        && (previous?.connected != true || rosterIds(previous?.roster) != rosterIds(status.roster))
      {
        self.settings.playedWith(status.roster)
      }
      if !session.actions.contains(session.selected ?? .resume) { session.selected = nil }
      if !self.docked {
        self.window.title = game.manifest.title + "    ·    " + status.label
      }
      self.notices.update(
        session, previous: previous, in: self.window, notify: self.settings.joinNotices)
    }
    attachFullscreenPlayer(view, session: session)
    updater.setPlaying(true)
    view.start(game, mode: mode, settings: settings)
    startGameUpdateWatch()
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
    if activeMode.hasPrefix("#join=") && error == "Host restarted. Reconnecting…" {
      switchMode(game, mode: activeMode)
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
          self?.model.play(game, mode: "host-open")
        }
        closeSheet()
      },
      onRetry: { [weak self] in
        afterClose = { self?.model.play(game, mode: failedMode) }
        closeSheet()
      },
      onPlaySolo: { [weak self] in
        afterClose = { self?.model.play(game, mode: "solo") }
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
    miniHost?.removeFromSuperview()
    miniHost = nil
    docked = false
    model.hasDockedGame = false
    endSession()
    let saveError = player?.stop(clearAutostart: true)
    player = nil
    activeMode = ""
    model.active = nil
    updater.setPlaying(false)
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
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool
  {
    if window.isMiniaturized { window.deminiaturize(nil) }
    window.makeKeyAndOrderFront(nil)
    NSApp.activate()
    return true
  }
  private func openAddress(_ link: String) {
    guard link.hasPrefix("iris-games://open/") || link.hasPrefix("https://games.iris.to/") else {
      return
    }
    guard window != nil else {
      pendingURL = link
      return
    }
    guard !isFullscreenPlaying, model.busy == nil, window.attachedSheet == nil,
      link.utf8.count <= 1024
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

  private func findScrollViews(in view: NSView) -> [NSScrollView] {
    var out: [NSScrollView] = []
    if let sv = view as? NSScrollView { out.append(sv) }
    for child in view.subviews {
      out.append(contentsOf: findScrollViews(in: child))
    }
    return out
  }

  private func pumpRunLoop(_ seconds: TimeInterval) {
    let deadline = Date().addingTimeInterval(seconds)
    while Date() < deadline {
      RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.01))
    }
  }

  private func runSelfTest() {
    func fail(_ message: String) -> Never {
      fputs("FAIL macOS self-test: \(message)\n", stderr)
      exit(1)
    }
    // 1. Seed 25 synthetic store listings to verify scroll retention & zero layout shift on Back/Forward.
    let itemsJson = (1...25).map { i in
      """
      {"title":"Scroll Test \(i)","objective":"Synthetic catalog item \(i) for scroll and layout shift verification.","publisher":"Test Pub","path":"npub1testpub/game-\(i)","version":"1.0.0"}
      """
    }.joined(separator: ",")
    let payload = Data("{\"title\":\"Store\",\"path\":\"\",\"featured\":[0,1,2],\"games\":[\(itemsJson)]}".utf8)
    guard let store = try? JSONDecoder().decode(Response.self, from: payload),
      let listings = store.games, listings.count == 25
    else { fail("could not decode synthetic store listings") }
    model.seedStoreForSelfTest(store)
    guard model.storeFeaturedListings.count == 3,
      model.storeFeaturedListings[0].path == listings[0].path
    else { fail("expected 3 featured store listings") }
    // Refreshing an already-populated Store must not blank the view with a loading spinner.
    model.openStore(refresh: true)
    guard model.busy == nil, model.isStoreRoot, (model.page?.games?.count ?? 0) == 25 else {
      fail("openStore(refresh: true) blanked cached store")
    }
    pumpRunLoop(0.25)
    guard let storeSV = findScrollViews(in: library).first else {
      fail("Store NSScrollView not found in LibraryView")
    }
    storeSV.documentView?.layoutSubtreeIfNeeded()
    let storeHeight = storeSV.documentView?.bounds.height ?? 0
    let maxScroll = max(0, storeHeight - storeSV.contentView.bounds.height)
    guard maxScroll > 250 else {
      fail("expected scrollable store height > viewport+250, got maxScroll=\(maxScroll)")
    }
    let targetY: CGFloat = min(340, maxScroll - 20)
    storeSV.contentView.scroll(to: NSPoint(x: 0, y: targetY))
    storeSV.reflectScrolledClipView(storeSV.contentView)
    pumpRunLoop(0.1)
    let beforeY = storeSV.contentView.bounds.origin.y
    guard abs(beforeY - targetY) <= 2 else {
      fail("failed to scroll store to \(targetY), got \(beforeY)")
    }

    // Open a listing -> detail view mounts at scroll 0 while Store ScrollView stays alive underneath.
    model.openListing(listings[12])
    pumpRunLoop(0.15)
    guard model.busy == nil, !model.isStoreRoot, model.page?.path == listings[12].path else {
      fail("openListing did not open synchronously from memory")
    }
    let scrollViewsOnDetail = findScrollViews(in: library)
    guard let detailSV = scrollViewsOnDetail.first(where: { $0 !== storeSV }) else {
      fail("detail NSScrollView not found while listing is open")
    }
    guard detailSV.contentView.bounds.origin.y <= 2 else {
      fail("listing did not start at scroll 0, got \(detailSV.contentView.bounds.origin.y)")
    }

    // Back -> Store is immediately at exact beforeY with zero reload and 0.0 pt layout shift across 150ms.
    model.goBack()
    pumpRunLoop(0.05)
    guard model.busy == nil, model.isStoreRoot, (model.page?.games?.count ?? 0) == 25 else {
      fail("goBack reloaded or lost store games")
    }
    let restoredY = storeSV.contentView.bounds.origin.y
    let restoredHeight = storeSV.documentView?.bounds.height ?? 0
    guard abs(restoredY - beforeY) <= 1 else {
      fail("Back scroll mismatch: expected \(beforeY), got \(restoredY)")
    }
    guard abs(restoredHeight - storeHeight) <= 1 else {
      fail("Back store height shifted: expected \(storeHeight), got \(restoredHeight)")
    }
    pumpRunLoop(0.15)
    let settledY = storeSV.contentView.bounds.origin.y
    let settledHeight = storeSV.documentView?.bounds.height ?? 0
    guard abs(settledY - restoredY) <= 0.5 && abs(settledHeight - restoredHeight) <= 0.5 else {
      fail("post-Back layout shift detected: y \(restoredY)->\(settledY), h \(restoredHeight)->\(settledHeight)")
    }

    // Forward -> listing restored immediately without reload.
    model.goForward()
    pumpRunLoop(0.1)
    guard model.busy == nil, model.page?.path == listings[12].path else {
      fail("goForward did not restore listing immediately")
    }
    // Live listing update refreshes visited item page AND cached Store so revisiting is never stale.
    model.applyListingUpdate(
      ListingUpdate(
        path: listings[12].path,
        removed: false,
        title: "Scroll Test 13 Fresh",
        objective: "Fresh live objective",
        version: "1.0.5",
        updatedAt: 1_800_000_000
      ))
    pumpRunLoop(0.05)
    guard model.page?.games?.first?.version == "1.0.5",
      model.page?.games?.first?.title == "Scroll Test 13 Fresh",
      model.cachedStore?.games?[12].version == "1.0.5"
    else {
      fail("live listing update did not refresh visited item page and cached store")
    }
    model.goBack()
    model.openListing(listings[12])
    pumpRunLoop(0.05)
    guard model.page?.games?.first?.version == "1.0.5" else {
      fail("reopening listing regressed to stale version")
    }

    // 2. Corner mini-player dock -> browse Library -> expand -> quit.
    guard let starter = model.games.first(where: { $0.builtin == "star-catch" }) else {
      fail("missing builtin star-catch")
    }
    // Same title, different releases, another publisher, and a local import.
    let before = model.games
    let latest = Game(id: "new", manifest: starter.manifest,
      link: "https://games.iris.to/npub1first/game/play", builtin: nil)
    let older = Game(id: "old", manifest: starter.manifest,
      link: "https://games.iris.to/#/npub1first/game/play", builtin: nil)
    let other = Game(id: "other", manifest: starter.manifest,
      link: "https://games.iris.to/npub1second/game/play", builtin: nil)
    let imported = Game(id: "local", manifest: starter.manifest, link: nil, builtin: nil)
    model.games = [latest, older, other, imported]
    guard model.filtered.map(\.id) == ["new", "other", "local"] else {
      fail("Library should show one row per Store game and keep local imports")
    }
    model.games = before
    model.play(starter)
    pumpRunLoop(0.3)
    guard isFullscreenPlaying, player != nil, player?.docked == false else {
      fail("star-catch did not start fullscreen")
    }
    // Running game update pill (with dismiss) & Shift+Tab overlay bar state publish cleanly.
    stopGameUpdateWatch()
    let fakeUpdate = PlayerView.GameUpdate(
      version: "2.0.0", label: "Update v2.0.0", releaseKey: "2.0.0:rel:pay",
      link: "https://games.iris.to/npub1testpub/game-1/play", path: "npub1testpub/game-1",
      title: "Game 1", objective: "Play", updatedAt: 1_800_000_000)
    session?.availableUpdate = fakeUpdate
    pumpRunLoop(0.1)
    guard session?.showFloatingUpdate == true, session?.availableUpdate?.label == "Update v2.0.0"
    else {
      fail("running game update state did not publish")
    }
    if let shotDir = ProcessInfo.processInfo.environment["IRIS_GAMES_SELFTEST_SCREENSHOT_DIR"],
      let contentView = window.contentView
    {
      let dir = URL(fileURLWithPath: shotDir)
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      contentView.layoutSubtreeIfNeeded()
      if let rep = contentView.bitmapImageRepForCachingDisplay(in: contentView.bounds) {
        contentView.cacheDisplay(in: contentView.bounds, to: rep)
        if let png = rep.representation(using: .png, properties: [:]) {
          try? png.write(to: dir.appendingPathComponent("macos-hud-update-pill.png"))
        }
      }
    }
    dismissGameUpdate()
    guard session?.showFloatingUpdate == false, session?.availableUpdate != nil else {
      fail("dismissing floating pill should hide pill while keeping Shift+Tab overlay update available")
    }
    if let shotDir = ProcessInfo.processInfo.environment["IRIS_GAMES_SELFTEST_SCREENSHOT_DIR"] {
      showOverlay(.menu)
      pumpRunLoop(0.15)
      if let contentView = window.contentView {
        let dir = URL(fileURLWithPath: shotDir)
        contentView.layoutSubtreeIfNeeded()
        if let rep = contentView.bitmapImageRepForCachingDisplay(in: contentView.bounds) {
          contentView.cacheDisplay(in: contentView.bounds, to: rep)
          if let png = rep.representation(using: .png, properties: [:]) {
            try? png.write(to: dir.appendingPathComponent("macos-overlay-update-bar.png"))
          }
        }
      }
      closeOverlay()
      pumpRunLoop(0.05)
    }
    session?.availableUpdate = nil
    session?.dismissedUpdateKey = ""
    // F1 toggles Controls from play and from the overlay. C toggles it inside the overlay only.
    func press(_ keyCode: UInt16, _ characters: String) {
      guard
        let event = NSEvent.keyEvent(
          with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
          windowNumber: window.windowNumber, context: nil, characters: characters,
          charactersIgnoringModifiers: characters, isARepeat: false, keyCode: keyCode)
      else { fail("could not create key event") }
      // AppKit drops keys for a window that is not key, but still calls the overlay's monitor.
      if overlay == nil { player?.keyDown(with: event) } else { NSApp.sendEvent(event) }
      pumpRunLoop(0.05)
    }
    resume()
    press(8, "c")
    guard overlay == nil else { fail("C opened the overlay during play") }
    press(122, "\u{F704}")
    guard overlay != nil, session?.page == .controls, player?.playing == false else {
      fail("F1 did not open Controls during play")
    }
    if let shotDir = ProcessInfo.processInfo.environment["IRIS_GAMES_SELFTEST_SCREENSHOT_DIR"],
      let contentView = window.contentView
    {
      pumpRunLoop(0.15)
      contentView.layoutSubtreeIfNeeded()
      if let rep = contentView.bitmapImageRepForCachingDisplay(in: contentView.bounds) {
        contentView.cacheDisplay(in: contentView.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(
          to: URL(fileURLWithPath: shotDir).appendingPathComponent("macos-controls.png"))
      }
    }
    press(122, "\u{F704}")
    guard overlay == nil, player?.playing == true, window.firstResponder === player else {
      fail("F1 did not return from Controls to the game")
    }
    showOverlay(.menu)
    pumpRunLoop(0.05)
    press(8, "c")
    guard session?.page == .controls else { fail("C did not open Controls in the overlay") }
    press(8, "c")
    guard session?.page == .menu else { fail("C did not close Controls in the overlay") }
    press(122, "\u{F704}")
    guard session?.page == .controls else { fail("F1 did not open Controls in the overlay") }
    press(122, "\u{F704}")
    guard overlay == nil else { fail("F1 did not close Controls opened from the overlay") }
    dockPlayer()
    pumpRunLoop(0.15)
    guard docked, !isFullscreenPlaying, model.hasDockedGame,
      player?.docked == true, player?.playing == false,
      miniHost?.superview === libraryRoot
    else {
      fail("dockPlayer did not dock live game into Library corner")
    }
    // Navigating Library Back while docked works and preserves Store scroll!
    model.goBack()
    pumpRunLoop(0.1)
    guard model.isStoreRoot, abs(storeSV.contentView.bounds.origin.y - beforeY) <= 1 else {
      fail("Back while docked lost Store scroll position: got \(storeSV.contentView.bounds.origin.y)")
    }
    // Back navigation dismisses Settings without popping Store history.
    settings.presented = true
    pumpRunLoop(0.1)
    guard handleNavBack(in: window.attachedSheet ?? window), !settings.presented, model.isStoreRoot
    else {
      fail("Back navigation did not dismiss Settings cleanly")
    }
    // Re-clicking Play on the same docked game expands instead of restarting.
    let samePlayer = player
    model.play(starter)
    pumpRunLoop(0.1)
    guard !docked, isFullscreenPlaying, player === samePlayer,
      player?.docked == false, player?.playing == true, miniHost == nil, !model.hasDockedGame
    else {
      fail("Play on docked game did not expand existing player")
    }
    finish()
    pumpRunLoop(0.1)
    guard player == nil, !docked, !model.hasDockedGame, miniHost == nil else {
      fail("finish did not cleanly unload player")
    }
    // 3. An Open sessions row must reach the join prompt without a store
    // lookup. An imported game with the same title is not a match.
    let link = "https://games.iris.to/npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/quake/play"
    let token = "#join=AhERERERERERERERERERERERERERERERERERERERERERIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIi"
    let manifest = Manifest(
      title: "LAN Arena", objective: "Play", pointerLock: false, multiplayer: true,
      netMode: "host", maxPlayers: 4, controls: [])
    model.games = [
      Game(id: "import", manifest: manifest, link: nil, builtin: nil),
      Game(id: "store", manifest: manifest, link: link, builtin: nil),
    ]
    model.openSession(link + token)
    guard model.join?.0.id == "store", model.join?.1 == token, model.busy == nil,
      model.active == nil else {
      fail("Open sessions did not offer to join the installed game offline")
    }
    model.join = nil
    let electedManifest = Manifest(
      title: "Planet B", objective: "Explore", pointerLock: true, multiplayer: true,
      netMode: "elected", maxPlayers: 64, controls: [])
    model.games = [
      Game(id: "planet-b", manifest: electedManifest, link: link, builtin: nil)
    ]
    model.openSession(link + token)
    guard model.join?.0.id == "planet-b", model.join?.1 == token, model.busy == nil,
      model.active == nil else {
      fail("Open sessions did not offer to join an elected-mode installed game offline")
    }
    model.join = nil
    // 4. Verify update & startup preferences toggle/persist and update banner renders cleanly.
    guard settings.prefs.auto_check_updates == true, settings.prefs.auto_install_updates == false,
      settings.prefs.launch_on_startup == false, settings.prefs.start_minimized == true
    else {
      fail("unexpected default update or startup preferences")
    }
    settings.update("auto_check_updates")
    settings.update("auto_install_updates")
    settings.update("launch_on_startup")
    settings.update("start_minimized")
    guard settings.prefs.auto_check_updates == false, settings.prefs.auto_install_updates == true,
      settings.prefs.launch_on_startup == true, settings.prefs.start_minimized == false
    else {
      fail("update or startup preferences did not toggle")
    }
    updater.seedForSelfTest(
      UpdateView(
        step: "available",
        currentVersion: "0.1.8",
        version: "v0.1.9",
        status: "Update v0.1.9 available",
        showBanner: true,
        canCheck: true,
        canDismiss: true,
        actionLabel: "Install"
      ))
    pumpRunLoop(0.2)
    guard updater.view.showBanner, updater.view.step == "available", updater.view.version == "v0.1.9" else {
      fail("update banner state did not publish")
    }
    if let shotDir = ProcessInfo.processInfo.environment["IRIS_GAMES_SELFTEST_SCREENSHOT_DIR"] {
      let dir = URL(fileURLWithPath: shotDir)
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      func saveView(_ view: NSView, name: String) {
        view.layoutSubtreeIfNeeded()
        guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
        view.cacheDisplay(in: view.bounds, to: rep)
        if let png = rep.representation(using: .png, properties: [:]) {
          try? png.write(to: dir.appendingPathComponent(name))
        }
      }
      saveView(libraryRoot, name: "macos-library-update-banner.png")
      // Render SettingsView standalone scrolled/sized to show the Updates section clearly.
      let settingsHost = NSHostingView(rootView: SettingsView(settings: settings))
      settingsHost.appearance = NSAppearance(named: .darkAqua)
      settingsHost.frame = NSRect(x: 0, y: 0, width: 470, height: 960)
      let settingsWin = NSWindow(
        contentRect: settingsHost.frame, styleMask: [.titled], backing: .buffered, defer: false)
      settingsWin.appearance = NSAppearance(named: .darkAqua)
      settingsWin.contentView = settingsHost
      settingsWin.orderBack(nil)
      pumpRunLoop(0.25)
      if let sv = findScrollViews(in: settingsHost).first,
        let doc = sv.documentView
      {
        let maxY = max(0, doc.bounds.height - sv.contentView.bounds.height)
        sv.contentView.scroll(to: NSPoint(x: 0, y: maxY))
        sv.reflectScrolledClipView(sv.contentView)
        pumpRunLoop(0.15)
      }
      saveView(settingsHost, name: "macos-settings-updates.png")
      settingsWin.close()
    }
    print("PASS macOS self-test (scroll retention, 0 layout shift, corner mini-player, offline join, updater)")
    exit(0)
  }
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.run()
