import AudioToolbox
import AppKit
import GameController
import QuartzCore

// Strictly output-only CoreAudio DefaultOutput unit: has no input bus, so game
// playback never touches CoreAudio input streams or triggers macOS microphone
// permissions (even on duplex/loopback default outputs such as BlackHole or AirPods).
private final class GameAudioOutput {
  private let source: UnsafeMutableRawPointer
  private let buffer = UnsafeMutablePointer<Float>.allocate(capacity: 16384)
  private var unit: AudioComponentInstance?
  private var retainedSelf: Unmanaged<GameAudioOutput>?

  init?(_ player: UnsafeMutableRawPointer, muted: Bool) {
    source = iris_audio(player)
    var desc = AudioComponentDescription(
      componentType: kAudioUnitType_Output,
      componentSubType: kAudioUnitSubType_DefaultOutput,
      componentManufacturer: kAudioUnitManufacturer_Apple,
      componentFlags: 0,
      componentFlagsMask: 0
    )
    guard let comp = AudioComponentFindNext(nil, &desc) else {
      cleanup()
      return nil
    }
    var instance: AudioComponentInstance?
    guard AudioComponentInstanceNew(comp, &instance) == noErr, let au = instance else {
      cleanup()
      return nil
    }
    unit = au

    var asbd = AudioStreamBasicDescription(
      mSampleRate: 48_000,
      mFormatID: kAudioFormatLinearPCM,
      mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved,
      mBytesPerPacket: 4,
      mFramesPerPacket: 1,
      mBytesPerFrame: 4,
      mChannelsPerFrame: 2,
      mBitsPerChannel: 32,
      mReserved: 0
    )
    guard
      AudioUnitSetProperty(
        au, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0,
        &asbd, UInt32(MemoryLayout<AudioStreamBasicDescription>.size)) == noErr
    else {
      cleanup()
      return nil
    }

    let ref = Unmanaged.passRetained(self)
    var cb = AURenderCallbackStruct(
      inputProc: { inRefCon, _, _, _, inNumberFrames, ioData in
        guard let ioData, inNumberFrames <= 8192 else { return -1 }
        let audio = Unmanaged<GameAudioOutput>.fromOpaque(inRefCon).takeUnretainedValue()
        let abl = UnsafeMutableAudioBufferListPointer(ioData)
        guard abl.count == 2,
          let left = abl[0].mData?.assumingMemoryBound(to: Float.self),
          let right = abl[1].mData?.assumingMemoryBound(to: Float.self),
          abl[0].mDataByteSize >= inNumberFrames * 4,
          abl[1].mDataByteSize >= inNumberFrames * 4
        else { return -1 }
        iris_mix(audio.source, audio.buffer, inNumberFrames)
        let n = Int(inNumberFrames)
        for i in 0..<n {
          left[i] = audio.buffer[i * 2]
          right[i] = audio.buffer[i * 2 + 1]
        }
        return noErr
      },
      inputProcRefCon: ref.toOpaque()
    )
    guard
      AudioUnitSetProperty(
        au, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0,
        &cb, UInt32(MemoryLayout<AURenderCallbackStruct>.size)) == noErr
    else {
      ref.release()
      cleanup()
      return nil
    }
    retainedSelf = ref

    AudioUnitSetParameter(
      au, kHALOutputParam_Volume, kAudioUnitScope_Global, 0, muted ? 0 : 0.4, 0)
    guard AudioUnitInitialize(au) == noErr, AudioOutputUnitStart(au) == noErr else {
      stop()
      return nil
    }
  }

  func setMuted(_ muted: Bool) {
    guard let au = unit else { return }
    AudioUnitSetParameter(
      au, kHALOutputParam_Volume, kAudioUnitScope_Global, 0, muted ? 0 : 0.4, 0)
  }

  func stop() {
    if let au = unit {
      unit = nil
      AudioOutputUnitStop(au)
      AudioUnitUninitialize(au)
      AudioComponentInstanceDispose(au)
    }
    if let ref = retainedSelf {
      retainedSelf = nil
      ref.release()
    }
  }

  private func cleanup() {
    if let au = unit {
      unit = nil
      AudioComponentInstanceDispose(au)
    }
  }

  deinit {
    stop()
    iris_audio_free(source)
    buffer.deallocate()
  }
}

private func startAudio(_ player: UnsafeMutableRawPointer, muted: Bool) -> GameAudioOutput? {
  GameAudioOutput(player, muted: muted)
}

// The bit positions are the public wasm-v1 input contract, independent of keyboard layout.
let physicalKeys: [UInt16: Int] = [
  13: 0, 0: 1, 1: 2, 2: 3, 49: 4, 56: 5, 60: 5, 59: 6, 62: 6, 14: 7, 12: 8, 3: 9,
  15: 10, 8: 11, 5: 12, 11: 13, 34: 14, 48: 15, 126: 16, 125: 17, 123: 18, 124: 19,
  36: 20, 76: 20, 53: 21, 18: 22, 19: 23, 20: 24, 21: 25, 23: 26, 22: 27, 26: 28,
  28: 29, 25: 30, 29: 31, 7: 32, 6: 33, 9: 34, 4: 35, 46: 36, 45: 37, 40: 38,
  37: 39, 31: 40, 32: 41, 16: 42, 33: 43, 30: 44, 27: 45, 24: 46, 51: 47, 38: 48,
  35: 49, 17: 50, 44: 51, 47: 52, 43: 53, 50: 54,
]
struct Gamepad {
  static var pad: GCExtendedGamepad? {
    (GCController.current ?? GCController.controllers().first)?.extendedGamepad
  }
  static var connected: Bool { pad != nil }
  var x: Float = 0, y: Float = 0, dx: Float = 0, dy: Float = 0
  var keys: UInt64 = 0
  var buttons: UInt32 = 0
  var menu = false
  init(fps: Bool = false) {
    guard let g = Self.pad else { return }
    func axis(_ a: Float) -> Float {
      let c = max(-1, min(1, a))
      let mag = abs(c)
      guard mag > 0.18 else { return 0 }
      let s = (mag - 0.18) / 0.82
      return c < 0 ? -s : s
    }
    var lx = axis(g.leftThumbstick.xAxis.value)
    // GCExtendedGamepad yAxis is +1 up / -1 down, matching wasm-v1 touch_move_y directly.
    var ly = axis(g.leftThumbstick.yAxis.value)
    let sq = lx * lx + ly * ly
    if sq > 1 {
      let inv = 1 / sqrt(sq)
      lx *= inv
      ly *= inv
    }
    x = lx
    y = ly
    dx = axis(g.rightThumbstick.xAxis.value)
    dy = -axis(g.rightThumbstick.yAxis.value)
    func key(_ active: Bool, _ bit: Int) { if active { keys |= 1 << bit } }
    let base = fps ? 0 : 16
    key(y > 0.3, base)
    key(x < -0.3, fps ? 1 : 18)
    key(y < -0.3, fps ? 2 : 17)
    key(x > 0.3, fps ? 3 : 19)
    key(g.dpad.up.isPressed, 16)
    key(g.dpad.down.isPressed, 17)
    key(g.dpad.left.isPressed, 18)
    key(g.dpad.right.isPressed, 19)
    key(g.buttonA.isPressed, 4)
    key(g.buttonB.isPressed, 21)
    key(g.buttonX.isPressed, 7)
    key(g.buttonY.isPressed, 9)
    key(g.leftShoulder.isPressed, 5)
    key(g.rightShoulder.isPressed, 20)
    key(g.buttonOptions?.isPressed == true, 15)
    key(g.leftThumbstickButton?.isPressed == true, 6)
    key(g.rightThumbstickButton?.isPressed == true, 10)
    if g.rightTrigger.isPressed || g.rightTrigger.value > 0.25 { buttons |= 1 }
    if g.leftTrigger.isPressed || g.leftTrigger.value > 0.25 { buttons |= 2 }
    menu = g.buttonMenu.isPressed
  }
}

final class PlayerView: NSView {
  override var acceptsFirstResponder: Bool { !docked }
  override var isFlipped: Bool { true }
  override func makeBackingLayer() -> CALayer { CAMetalLayer() }
  override func hitTest(_ point: NSPoint) -> NSView? {
    docked ? nil : super.hitTest(point)
  }
  override func setFrameSize(_ newSize: NSSize) {
    super.setFrameSize(newSize)
    if docked && !online {
      redrawCurrentFrame()
    }
  }
  private var player: UnsafeMutableRawPointer?
  private var display: CADisplayLink?
  private var backgroundTimer: Timer?
  private var backgroundActivity: NSObjectProtocol?
  private var lastStepWall: CFTimeInterval = 0
  private var lastDisplayLinkWall: CFTimeInterval = 0
  private var audio: GameAudioOutput?
  private var audioAttempted = false
  private var nextAudioRetry: CFTimeInterval = 0
  private var last: CFTimeInterval?
  private var elapsed = 0.0
  private var held: UInt64 = 0, pressed: UInt64 = 0, previousPad: UInt64 = 0
  private var buttons: UInt32 = 0, clicked: UInt32 = 0, previousTriggers: UInt32 = 0
  private var dx: Float = 0, dy: Float = 0, wheel: Float = 0
  private var point = NSPoint.zero
  private var captured = false
  private var wantsPointerLock = false
  private var menuDown = false
  private var ignoredPadKeys: UInt64 = 0
  private var ignoredTriggers: UInt32 = 0
  private var nextStatus = 0.0
  private var fpsStart: CFTimeInterval = 0
  private var sampledFrames = 0
  private var lastFps = 0
  private var inputWords = [UInt32](repeating: 0, count: 32)
  private var voiceScratch = [UInt8](repeating: 0, count: 600)
  private var lastPointerReport: (Bool, Bool, Bool)?
  private var reportedSlow = false
  var game: Game!
  var onExit: ((String?) -> Void)?
  var onMenu: (() -> Void)?
  var onChat: (() -> Void)?
  var onControls: (() -> Void)?
  var onMultiplayer: (() -> Void)?
  var onPtt: ((Bool) -> Void)?
  var voicePttActive: (() -> Bool)?
  var onVoicePacket: ((UInt16, UInt32, Data) -> Void)?
  var onPointerState: ((Bool, Bool, Bool) -> Void)?
  var playerRowsMode: (() -> UInt8)?
  var onStatus: ((Multiplayer) -> Void)?
  var onFps: ((Int) -> Void)?
  var onSlow: ((Bool) -> Void)?
  var playing = true {
    didSet {
      if !playing {
        clearInput()
      } else {
        let pad = Gamepad(fps: game?.manifest.pointerLock == true)
        menuDown = pad.menu
        // A button used to dismiss the overlay belongs to it until released.
        ignoredPadKeys = pad.keys
        ignoredTriggers = pad.buttons
        previousPad = 0
        previousTriggers = 0
      }
      updateFocus(window?.isKeyWindow == true)
    }
  }
  var docked = false {
    didSet {
      if docked {
        clearInput()
        if !online { redrawCurrentFrame() }
      }
      updateFocus(window?.isKeyWindow == true)
    }
  }
  var online = false
  var muted = false { didSet { audio?.setMuted(muted) } }
  var mouseSensitivity: Float = 1
  struct Peer: Decodable, Identifiable, Equatable {
    let peerId: Int
    let name: String
    let pubkey: String?
    let isHost: Bool
    let rttMs: Int?
    let direct: Bool?
    var id: Int { peerId }
  }
  struct SessionPlayer: Decodable, Equatable {
    let peerId: Int
    let pubkey: String?
    let name: String
    let isSelf, isHost, checked: Bool
    let rttMs: Int?
    let direct: Bool?
    let avatar: String?
    let speaking: Bool?
    let overmuted: Bool?
  }
  struct ChatMessage: Decodable, Identifiable, Equatable {
    let id: String
    let peerId: Int
    let pubkey: String?
    let isHost: Bool
    let name: String
    let text: String
    let mine: Bool
    let createdAt: UInt64
  }
  private struct ChatSnapshot: Decodable {
    let seq: UInt64
    let messages: [ChatMessage]
  }
  private struct SendChatReply: Decodable {
    let message: ChatMessage?
    let error: String?
  }
  struct GameUpdate: Decodable, Equatable {
    let version, label, releaseKey, link, path, title, objective: String
    let updatedAt: UInt64
  }
  private struct StatusEnvelope: Decodable {
    let gameUpdate: GameUpdate?
  }
  struct Multiplayer: Decodable, Equatable {
    let detail, invite, access, worldMode: String
    let connected, listed, world: Bool
    let peers, maxPlayers, role: Int
    let rttMs: Int?
    let direct: Bool?
    let roster: [Peer]
    let speakingPeers: [Int]?
    let chatSeq: UInt64?
    let playerRows: [SessionPlayer]?
    var canInvite: Bool { connected && !invite.isEmpty }
  }
  func start(_ item: Game, mode: String, settings: GameSettings) {
    let prefs = settings.prefs
    muted = prefs.muted
    mouseSensitivity = prefs.mouse_sensitivity
    var saves = Library.store.appendingPathComponent("Saves")
    if let account = prefs.account { saves.appendPathComponent(account.npub) }
    game = item
    wantsPointerLock = false
    online = !mode.isEmpty && mode != "solo"
    wantsLayer = true
    var error: UnsafeMutablePointer<CChar>?
    let font = "/System/Library/Fonts/Supplemental/Arial Bold.ttf"
    guard
      let p = iris_open(
        Unmanaged.passUnretained(self).toOpaque(), item.path,
        saves.path, mode, font, item.id, settings.rawHandle, &error)
    else {
      onExit?(error.map(takeString) ?? "Could not open game")
      return
    }
    player = p
    online = online || currentStatus() != nil
    let clock = displayLink(target: self, selector: #selector(tick(_:)))
    display = clock
    clock.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 60, preferred: 60)
    clock.add(to: .main, forMode: .common)
    if online { enableBackgroundStepping() }
    fpsStart = 0
    sampledFrames = 0
    lastFps = 0
    audioAttempted = false
    nextAudioRetry = 0
    window?.makeFirstResponder(self)
  }
  private func enableBackgroundStepping() {
    if backgroundActivity == nil {
      // Prevent macOS App Nap, timer coalescing, and idle system sleep while hosting/connected,
      // and keep stepping if CADisplayLink stops while minimized or hidden.
      backgroundActivity = ProcessInfo.processInfo.beginActivity(
        options: [.userInitiated, .latencyCritical],
        reason: "Keeping Iris Games multiplayer session active"
      )
    }
    if backgroundTimer == nil {
      let wall = CACurrentMediaTime()
      lastStepWall = wall
      lastDisplayLinkWall = wall
      let fallback = Timer(timeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
        guard let self, self.online, self.player != nil else { return }
        let now = CACurrentMediaTime()
        // Only step from the fallback timer once CADisplayLink has actually paused
        // (e.g. minimized or occluded window) so visible sessions never double-step.
        if now - self.lastDisplayLinkWall >= 0.035 && now - self.lastStepWall >= 0.015 {
          self.step(at: now)
        }
      }
      fallback.tolerance = 0.002
      RunLoop.main.add(fallback, forMode: .common)
      backgroundTimer = fallback
    }
  }
  private func disableBackgroundStepping() {
    backgroundTimer?.invalidate()
    backgroundTimer = nil
    if let activity = backgroundActivity {
      ProcessInfo.processInfo.endActivity(activity)
      backgroundActivity = nil
    }
  }
  func currentStatus() -> Multiplayer? {
    guard let player else { return nil }
    let mode = playerRowsMode?() ?? 0
    let data = Data(takeString(iris_status(player, mode)).utf8)
    return try? JSONDecoder().decode(Multiplayer.self, from: data)
  }
  func currentGameUpdate() -> GameUpdate? {
    guard let player else { return nil }
    let data = Data(takeString(iris_status(player, 0)).utf8)
    return (try? JSONDecoder().decode(StatusEnvelope.self, from: data))?.gameUpdate
  }
  func chatMessages() -> (UInt64, [ChatMessage]) {
    guard let player else { return (0, []) }
    let data = Data(takeString(iris_chat_messages(player)).utf8)
    guard let snap = try? JSONDecoder().decode(ChatSnapshot.self, from: data) else {
      return (0, [])
    }
    return (snap.seq, snap.messages)
  }
  func sendChat(_ text: String, name: String?) -> (ChatMessage?, String?) {
    guard let player else { return (nil, "Game is not running.") }
    let raw = takeString(iris_send_chat(player, text, name ?? ""))
    guard let reply = try? JSONDecoder().decode(SendChatReply.self, from: Data(raw.utf8)) else {
      return (nil, "Could not send message.")
    }
    return (reply.message, reply.error)
  }
  func applyProfile(_ settings: GameSettings) {
    guard let player, let handle = settings.rawHandle else { return }
    if iris_player_apply_profile(player, handle) {
      nextStatus = 0
      if let status = currentStatus() { onStatus?(status) }
    }
  }
  func setVoiceState(listen: Bool, speakArmed: Bool) {
    guard let player, online else { return }
    iris_set_voice_state(player, listen, speakArmed)
  }
  func sendVoice(_ data: Data, seq: UInt32, tsMs: UInt32) {
    guard let player, online, !data.isEmpty, data.count <= 600 else { return }
    data.withUnsafeBytes { raw in
      guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return }
      iris_send_voice(player, base, UInt32(data.count), seq, tsMs)
    }
  }
  private func reportPointerState() {
    let state = (wantsPointerLock, captured, window?.isKeyWindow == true)
    if let prev = lastPointerReport, prev == state { return }
    lastPointerReport = state
    onPointerState?(state.0, state.1, state.2)
  }
  func focusAndLock() {
    window?.makeFirstResponder(self)
    if wantsPointerLock && !captured && window?.isKeyWindow == true {
      if CGAssociateMouseAndMouseCursorPosition(0) == .success {
        NSCursor.hide()
        captured = true
      }
    }
    reportPointerState()
  }
  func hostLive(settings: GameSettings, access: String, maxPlayers: Int) -> String? {
    guard let player, let game else { return "Game is not running." }
    let limit = UInt16(max(2, min(64, maxPlayers)))
    if let failure = iris_host(
      player, settings.rawHandle, access, limit, game.manifest.title,
      game.canonicalLink ?? game.link)
    {
      return takeString(failure)
    }
    online = true
    enableBackgroundStepping()
    nextStatus = 0
    display?.isPaused = false
    if let status = currentStatus() { onStatus?(status) }
    return nil
  }
  func setMaxPlayers(_ maxPlayers: Int) -> String? {
    guard let player else { return nil }
    let limit = UInt16(max(2, min(64, maxPlayers)))
    return iris_set_max_players(player, limit).map(takeString)
  }
  func kickPeer(_ peerId: Int) -> String? {
    guard let player, peerId > 0, peerId <= Int(UInt16.max) else { return nil }
    if let failure = iris_kick_peer(player, UInt16(peerId)) { return takeString(failure) }
    if let status = currentStatus() { onStatus?(status) }
    return nil
  }
  func stopHosting(restartSolo: Bool) -> String? {
    guard let player else { return nil }
    if let failure = iris_disconnect(player, restartSolo) { return takeString(failure) }
    online = false
    disableBackgroundStepping()
    updateFocus(window?.isKeyWindow == true)
    return nil
  }
  func redrawCurrentFrame() {
    guard let player, let window, bounds.width > 1, bounds.height > 1 else { return }
    let scale = min(2, window.backingScaleFactor)
    let w = UInt32(bounds.width * scale)
    let h = UInt32(bounds.height * scale)
    guard w > 0, h > 0 else { return }
    if let failure = iris_redraw(player, w, h, Float(scale)) {
      _ = takeString(failure)
    }
  }
  func updateFocus(_ focused: Bool) {
    last = nil
    if !focused || docked { clearInput() }
    // A connected player must keep stepping for other participants.
    let shouldPause = !online && (!focused || !playing || docked)
    display?.isPaused = shouldPause
    if let player { iris_set_paused(player, shouldPause) }
    reportPointerState()
  }
  deinit { disableBackgroundStepping() }
  @discardableResult func stop(clearAutostart: Bool = false) -> String? {
    display?.invalidate()
    display = nil
    disableBackgroundStepping()
    clearInput()
    audio?.stop()
    audio = nil
    let wasSlow = reportedSlow
    reportedSlow = false
    onSlow?(false)
    guard let p = player else { return nil }
    player = nil
    if wasSlow { iris_cancel(p) }
    if clearAutostart { iris_deactivate_host_autostart(p) }
    return iris_close(p).map(takeString)
  }
  func clearInput() {
    unlock()
    onPtt?(false)
    held = 0
    pressed = 0
    buttons = 0
    clicked = 0
    dx = 0
    dy = 0
    wheel = 0
  }
  func unlock() {
    if captured {
      CGAssociateMouseAndMouseCursorPosition(1)
      NSCursor.unhide()
      captured = false
      reportPointerState()
    }
  }
  private func syncModifiers(_ flags: NSEvent.ModifierFlags) {
    for (flag, bit) in [(NSEvent.ModifierFlags.shift, 5), (.control, 6)] {
      let mask = UInt64(1) << bit
      if flags.contains(flag) {
        pressed |= mask & ~held
        held |= mask
      } else {
        held &= ~mask
      }
    }
  }
  override func keyDown(with e: NSEvent) {
    guard playing, !e.isARepeat else { return }
    if e.keyCode == 103 {
      window?.toggleFullScreen(nil)
      return
    }
    if e.keyCode == 48 && e.modifierFlags.contains(.shift) {
      onMenu?()
      return
    }
    if e.keyCode == 122 {
      onControls?()
      return
    }
    if e.keyCode == 53 && captured {
      unlock()
      return
    }
    let mods = e.modifierFlags.intersection([.command, .control, .option])
    if mods.isEmpty && e.keyCode == 9 && online && voicePttActive?() == true {
      onPtt?(true)
      return
    }
    if mods.isEmpty && !e.modifierFlags.contains(.shift) && e.keyCode == 17 && online
      && (!game.manifest.pointerLock || wantsPointerLock)
    {
      onChat?()
      return
    }
    syncModifiers(e.modifierFlags)
    if let n = physicalKeys[e.keyCode] {
      pressed |= 1 << n
      held |= 1 << n
    }
  }
  override func keyUp(with e: NSEvent) {
    if e.keyCode == 9 { onPtt?(false) }
    if let n = physicalKeys[e.keyCode] { held &= ~(1 << n) }
    if playing { syncModifiers(e.modifierFlags) }
  }
  override func flagsChanged(with e: NSEvent) {
    guard playing else { return }
    // AppKit sends both Caps Lock toggles as modifier changes.
    if e.keyCode == 57 { pressed |= 1 << 55 }
    syncModifiers(e.modifierFlags)
  }
  override func mouseDown(with e: NSEvent) {
    guard playing, game != nil else { return }
    syncModifiers(e.modifierFlags)
    window?.makeFirstResponder(self)
    if wantsPointerLock && !captured && window?.isKeyWindow == true {
      if CGAssociateMouseAndMouseCursorPosition(0) == .success {
        NSCursor.hide()
        captured = true
        reportPointerState()
      }
      return
    }
    move(e)
    buttons |= 1
    clicked |= 1
  }
  override func mouseUp(with e: NSEvent) { buttons &= ~1 }
  override func rightMouseDown(with e: NSEvent) {
    guard playing else { return }
    move(e)
    buttons |= 2
    clicked |= 2
  }
  override func rightMouseUp(with e: NSEvent) { buttons &= ~2 }
  override func otherMouseDown(with e: NSEvent) {
    guard playing, e.buttonNumber == 2 else { return }
    move(e)
    buttons |= 4
    clicked |= 4
  }
  override func otherMouseUp(with e: NSEvent) {
    if e.buttonNumber == 2 { buttons &= ~4 }
  }
  override func scrollWheel(with e: NSEvent) { if playing { wheel -= Float(e.scrollingDeltaY) } }
  override func mouseMoved(with e: NSEvent) { move(e) }
  override func mouseDragged(with e: NSEvent) { move(e) }
  override func rightMouseDragged(with e: NSEvent) { move(e) }
  private func move(_ e: NSEvent) {
    guard playing else { return }
    syncModifiers(e.modifierFlags)
    point = convert(e.locationInWindow, from: nil)
    if captured || buttons != 0 {
      dx += Float(e.deltaX)
      dy += Float(e.deltaY)
    }
  }

  @objc private func tick(_ link: CADisplayLink) {
    let now = CACurrentMediaTime()
    lastDisplayLinkWall = now
    step(at: now)
  }

  private func step(at now: CFTimeInterval) {
    guard let player, let window, bounds.width > 1, bounds.height > 1 else { return }
    let visible = window.occlusionState.contains(.visible) && !window.isMiniaturized
    let active = playing && !docked && window.isKeyWindow && visible
    if !active && !online {
      iris_set_paused(player, true)
      last = nil
      return
    }
    iris_set_paused(player, false)
    lastStepWall = CACurrentMediaTime()
    let dt = min(160, max(1, (now - (last ?? now - 1 / 60)) * 1000))
    last = now
    elapsed += dt
    if online && elapsed >= nextStatus {
      nextStatus = elapsed + 250
      let mode = playerRowsMode?() ?? 0
      let data = Data(takeString(iris_status(player, mode)).utf8)
      if let status = try? JSONDecoder().decode(Multiplayer.self, from: data) { onStatus?(status) }
    }
    if online, let onVoicePacket {
      var peerId: UInt16 = 0
      var seq: UInt32 = 0
      var tsMs: UInt32 = 0
      var drained = 0
      while drained < 16 {
        let n = voiceScratch.withUnsafeMutableBufferPointer { buf in
          iris_pop_voice(player, &peerId, &seq, &tsMs, buf.baseAddress, UInt32(buf.count))
        }
        if n <= 0 { break }
        onVoicePacket(peerId, seq, Data(voiceScratch.prefix(Int(n))))
        drained += 1
      }
    }
    var pad = Gamepad(fps: game.manifest.pointerLock)
    ignoredPadKeys &= pad.keys
    ignoredTriggers &= pad.buttons
    pad.keys &= ~ignoredPadKeys
    pad.buttons &= ~ignoredTriggers
    if active && pad.menu && !menuDown {
      menuDown = true
      onMenu?()
      return
    }
    menuDown = pad.menu
    let scale = min(2, window.backingScaleFactor)
    for i in 0..<inputWords.count { inputWords[i] = 0 }
    inputWords[0] = UInt32(bounds.width)
    inputWords[1] = UInt32(bounds.height)
    inputWords[2] = Float(scale).bitPattern
    let mpFlag: UInt32 = game.manifest.multiplayer ? 16 : 0
    let skipRenderFlag: UInt32 = visible ? 0 : 256
    if active {
      syncModifiers(NSEvent.modifierFlags)
      inputWords[3] = 4 | (captured ? 1 : 0) | mpFlag | 32
      let keys = held | pad.keys
      let edges = pressed | (pad.keys & ~previousPad)
      inputWords[4] = UInt32(truncatingIfNeeded: keys)
      inputWords[5] = UInt32(keys >> 32)
      inputWords[6] = UInt32(truncatingIfNeeded: edges)
      inputWords[7] = UInt32(edges >> 32)
      let lookScale: Float = game.manifest.pointerLock ? mouseSensitivity : 1
      inputWords[8] = (dx * lookScale + pad.dx * Float(dt) * 0.8).bitPattern
      inputWords[9] = (dy * lookScale + pad.dy * Float(dt) * 0.8).bitPattern
      inputWords[10] = Float(point.x).bitPattern
      inputWords[11] = Float(point.y).bitPattern
      inputWords[12] = wheel.bitPattern
      inputWords[13] = buttons | pad.buttons | ((clicked | (pad.buttons & ~previousTriggers)) << 8)
      inputWords[14] = pad.x.bitPattern
      inputWords[15] = pad.y.bitPattern
    } else {
      inputWords[3] = mpFlag | skipRenderFlag
    }
    previousPad = pad.keys
    previousTriggers = pad.buttons
    inputWords[20] = UInt32(truncatingIfNeeded: elapsed.bitPattern)
    inputWords[21] = UInt32(elapsed.bitPattern >> 32)
    pressed = 0
    clicked = 0
    dx = 0
    dy = 0
    wheel = 0
    let renderWidth = visible ? UInt32(bounds.width * scale) : 0
    let renderHeight = visible ? UInt32(bounds.height * scale) : 0
    var hasAudio = false
    var stepFlags: UInt32 = 0
    let failure = inputWords.withUnsafeBytes { bytes in
      iris_frame(
        player, bytes.bindMemory(to: UInt8.self).baseAddress, Float(dt),
        renderWidth, renderHeight, Float(scale), &hasAudio, &stepFlags)
    }
    if let failure { onExit?(takeString(failure)); return }
    let slow = iris_busy_ms(player) >= 4000
    if slow != reportedSlow {
      reportedSlow = slow
      if slow { unlock() }
      onSlow?(slow)
    }
    if visible && (stepFlags & 1) != 0 {
      sampleFps(at: now)
    }
    wantsPointerLock = game.manifest.pointerLock && (stepFlags & 2) != 0 && !slow
    if !wantsPointerLock { unlock() }
    reportPointerState()
    if active && (stepFlags & 16) != 0 { onExit?(nil); return }
    if active && (stepFlags & 8) != 0 && game.manifest.multiplayer { onMultiplayer?() }
    if hasAudio && visible && !muted && audio == nil && !audioAttempted && now >= nextAudioRetry {
      if defaultOutputRequiresMicPrompt() {
        // Defer opening a duplex/loopback default output while mic TCC is undecided
        // so launching/playing a game never pops an unwanted microphone dialog.
        nextAudioRetry = now + 1.0
      } else {
        audioAttempted = true
        audio = startAudio(player, muted: muted)
      }
    }
  }
  private func sampleFps(at now: CFTimeInterval) {
    if fpsStart == 0 || now - fpsStart > 2.5 {
      fpsStart = now
      sampledFrames = 0
      return
    }
    sampledFrames += 1
    let span = now - fpsStart
    if span >= 1.0 {
      let measured = Int((Double(sampledFrames) / span).rounded())
      fpsStart = now
      sampledFrames = 0
      if measured != lastFps {
        lastFps = measured
        onFps?(measured)
      }
    }
  }
}
