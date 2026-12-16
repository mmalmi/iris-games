import AVFoundation
import AudioToolbox
import CoreAudio
import Foundation
import QuartzCore

struct AudioInputDevice: Identifiable, Equatable {
  let uid: String
  let name: String
  let deviceID: AudioDeviceID
  var id: String { uid }
}

func normalizeMicRms(_ rms: Float) -> Float {
  guard rms.isFinite, rms > 0 else { return 0 }
  return min(1, sqrt(rms / 0.12))
}

func listAudioInputDevices() -> [AudioInputDevice] {
  var addr = AudioObjectPropertyAddress(
    mSelector: kAudioHardwarePropertyDevices,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain
  )
  var dataSize: UInt32 = 0
  guard
    AudioObjectGetPropertyDataSize(
      AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &dataSize) == noErr,
    dataSize > 0
  else { return [] }
  let count = Int(dataSize) / MemoryLayout<AudioDeviceID>.size
  var ids = [AudioDeviceID](repeating: 0, count: count)
  guard
    AudioObjectGetPropertyData(
      AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &dataSize, &ids) == noErr
  else { return [] }

  var result: [AudioInputDevice] = []
  for id in ids {
    var streamAddr = AudioObjectPropertyAddress(
      mSelector: kAudioDevicePropertyStreams,
      mScope: kAudioDevicePropertyScopeInput,
      mElement: kAudioObjectPropertyElementMain
    )
    var streamSize: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(id, &streamAddr, 0, nil, &streamSize) == noErr,
      streamSize > 0
    else { continue }

    var uidAddr = AudioObjectPropertyAddress(
      mSelector: kAudioDevicePropertyDeviceUID,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var uidRef: Unmanaged<CFString>?
    var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(id, &uidAddr, 0, nil, &uidSize, &uidRef) == noErr,
      let uid = uidRef?.takeRetainedValue() as String?, !uid.isEmpty
    else { continue }

    var nameAddr = AudioObjectPropertyAddress(
      mSelector: kAudioObjectPropertyName,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var nameRef: Unmanaged<CFString>?
    var nameSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let name: String
    if AudioObjectGetPropertyData(id, &nameAddr, 0, nil, &nameSize, &nameRef) == noErr,
      let rawName = nameRef?.takeRetainedValue() as String?, !rawName.isEmpty
    {
      name = rawName
    } else {
      name = "Microphone \(result.count + 1)"
    }
    result.append(AudioInputDevice(uid: uid, name: name, deviceID: id))
  }
  return result
}

private func applyInputDevice(uid: String, to engine: AVAudioEngine) {
  guard !uid.isEmpty else { return }
  guard let match = listAudioInputDevices().first(where: { $0.uid == uid }) else { return }
  var devID = match.deviceID
  guard let au = engine.inputNode.audioUnit else { return }
  AudioUnitSetProperty(
    au,
    kAudioOutputUnitProperty_CurrentDevice,
    kAudioUnitScope_Global,
    0,
    &devID,
    UInt32(MemoryLayout<AudioDeviceID>.size)
  )
}

private func requestMicrophoneAccess(_ completion: @escaping (Bool) -> Void) {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized:
    completion(true)
  case .notDetermined:
    AVCaptureDevice.requestAccess(for: .audio) { granted in
      DispatchQueue.main.async { completion(granted) }
    }
  default:
    completion(false)
  }
}

final class MicDeviceMonitor: ObservableObject {
  @Published private(set) var devices: [AudioInputDevice] = []
  private var listenerBlock: AudioObjectPropertyListenerBlock?
  private let queue = DispatchQueue(label: "to.iris.games.mic-devices")

  init() {
    devices = listAudioInputDevices()
    var addr = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyDevices,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
      let next = listAudioInputDevices()
      DispatchQueue.main.async { self?.devices = next }
    }
    listenerBlock = block
    AudioObjectAddPropertyListenerBlock(
      AudioObjectID(kAudioObjectSystemObject), &addr, queue, block)
  }

  func refresh() {
    devices = listAudioInputDevices()
  }

  deinit {
    if let block = listenerBlock {
      var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
      )
      AudioObjectRemovePropertyListenerBlock(
        AudioObjectID(kAudioObjectSystemObject), &addr, queue, block)
    }
  }
}

private let voiceSampleRate: Double = 48_000
private let voiceFrameSamples = 960
private let voiceBitrate = 24_000
private let vadThreshold: Float = 0.0045
private let vadHangoverSec: CFTimeInterval = 0.34
private let pttHangoverSec: CFTimeInterval = 0.16
private let signalDetectRms: Float = 0.001
private let pttSilenceWarnSec: CFTimeInterval = 1.2
private let openSilenceWarnSec: CFTimeInterval = 3.0
private let levelEmitIntervalSec: CFTimeInterval = 0.065
private let maxQueuedBuffersPerPeer = 10

private func makePcm48kMonoFormat() -> AVAudioFormat {
  AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: voiceSampleRate,
    channels: 1,
    interleaved: false
  )!
}

private func makeOpusFormat() -> AVAudioFormat? {
  var asbd = AudioStreamBasicDescription(
    mSampleRate: voiceSampleRate,
    mFormatID: kAudioFormatOpus,
    mFormatFlags: 0,
    mBytesPerPacket: 0,
    mFramesPerPacket: UInt32(voiceFrameSamples),
    mBytesPerFrame: 0,
    mChannelsPerFrame: 1,
    mBitsPerChannel: 0,
    mReserved: 0
  )
  return AVAudioFormat(streamDescription: &asbd)
}

final class MicTester: ObservableObject {
  @Published private(set) var active = false
  @Published private(set) var level: Float = 0
  @Published private(set) var noSignal = false
  @Published var error: String?

  private var engine: AVAudioEngine?
  private var deviceUID = ""
  private var startedAt: CFTimeInterval = 0
  private var everHeardSignal = false
  private var smoothLevel: Float = 0
  private var lastEmit: CFTimeInterval = 0
  private var generation = 0

  func toggle(deviceUID: String) {
    if active {
      stop()
    } else {
      start(deviceUID: deviceUID)
    }
  }

  func setDevice(_ uid: String) {
    deviceUID = uid
    if active {
      start(deviceUID: uid)
    }
  }

  func start(deviceUID: String) {
    stop()
    self.deviceUID = deviceUID
    error = nil
    generation += 1
    let gen = generation
    requestMicrophoneAccess { [weak self] granted in
      guard let self, self.generation == gen else { return }
      guard granted else {
        self.error = "Microphone access denied. Enable it in System Settings → Privacy & Security."
        return
      }
      self.beginCapture(deviceUID: deviceUID)
    }
  }

  private func beginCapture(deviceUID: String) {
    let eng = AVAudioEngine()
    applyInputDevice(uid: deviceUID, to: eng)
    let input = eng.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      error = "No working microphone input found."
      return
    }
    startedAt = CACurrentMediaTime()
    everHeardSignal = false
    smoothLevel = 0
    lastEmit = 0
    noSignal = false
    level = 0
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
      guard let self, let channel = buffer.floatChannelData?[0] else { return }
      let count = Int(buffer.frameLength)
      guard count > 0 else { return }
      var sum: Float = 0
      for i in 0..<count {
        let s = channel[i]
        sum += s * s
      }
      let rms = sqrt(sum / Float(count))
      let now = CACurrentMediaTime()
      let raw = normalizeMicRms(rms)
      self.smoothLevel = raw >= self.smoothLevel ? raw : self.smoothLevel * 0.72 + raw * 0.28
      if rms >= signalDetectRms {
        self.everHeardSignal = true
      }
      let warn = !self.everHeardSignal && now - self.startedAt >= openSilenceWarnSec
      if now - self.lastEmit >= levelEmitIntervalSec {
        self.lastEmit = now
        let emitted = self.smoothLevel < 0.01 ? 0 : self.smoothLevel
        DispatchQueue.main.async { [weak self] in
          guard let self, self.active else { return }
          self.level = emitted
          self.noSignal = warn
        }
      }
    }
    do {
      try eng.start()
      engine = eng
      active = true
    } catch {
      input.removeTap(onBus: 0)
      self.error = "Could not start microphone."
    }
  }

  func stop() {
    generation += 1
    if let eng = engine {
      eng.inputNode.removeTap(onBus: 0)
      eng.stop()
      engine = nil
    }
    active = false
    level = 0
    noSignal = false
  }

  deinit {
    if let eng = engine {
      eng.inputNode.removeTap(onBus: 0)
      eng.stop()
    }
  }
}

final class VoiceEngine: ObservableObject {
  @Published private(set) var speaking = false
  @Published private(set) var localTalking = false
  @Published private(set) var micLevel: Float = 0
  @Published private(set) var micNoSignal = false
  @Published var error: String?

  var onSend: ((Data, UInt32, UInt32) -> Void)?

  private var listenEnabled = true
  private var speakRequested = false
  private var micMode = "ptt"
  private var deviceUID = ""
  private var pttHeld = false
  private var generation = 0

  private let audioQueue = DispatchQueue(label: "to.iris.games.voice-audio")
  private let stateLock = NSLock()

  // Capture state (written on main / read on capture tap)
  private var captureEngine: AVAudioEngine?
  private var resampler: AVAudioConverter?
  private var opusEncoder: AVAudioConverter?
  private var pcmBuffer: [Float] = []
  private var outSeq: UInt32 = 0
  private var streamStartAt: CFTimeInterval = 0
  private var micStartedAt: CFTimeInterval = 0
  private var everHeardSignal = false
  private var pttPressedAt: CFTimeInterval = 0
  private var pttReleasedAt: CFTimeInterval = 0
  private var pttPeakRms: Float = 0
  private var lastVoiceAt: CFTimeInterval = 0
  private var smoothLevel: Float = 0
  private var lastLevelEmitAt: CFTimeInterval = 0
  private var noSignalWarn = false
  private var lastLocalTalking = false

  // Playback state (confined to audioQueue)
  private final class PeerStream {
    let decoder: AVAudioConverter
    let player: AVAudioPlayerNode
    var lastSeq: UInt32?
    var lastPacketAt: CFTimeInterval = 0
    var queued = 0
    init(decoder: AVAudioConverter, player: AVAudioPlayerNode) {
      self.decoder = decoder
      self.player = player
    }
  }
  private var playbackEngine: AVAudioEngine?
  private var peers: [UInt16: PeerStream] = [:]
  private var pruneTimer: Timer?

  func configure(listen: Bool, speak: Bool, micMode: String, deviceUID: String) {
    let prevDevice = self.deviceUID
    let prevMode = self.micMode
    let prevSpeak = self.speakRequested
    self.listenEnabled = listen
    self.speakRequested = speak
    self.micMode = micMode == "open" ? "open" : "ptt"
    self.deviceUID = deviceUID

    audioQueue.async { [weak self] in
      guard let self else { return }
      self.playbackEngine?.mainMixerNode.outputVolume = listen ? 1 : 0
      if !listen {
        self.clearPeersLocked()
      }
    }
    if listen || speak {
      ensurePruneTimer()
    }

    if prevMode != self.micMode {
      stateLock.lock()
      resetSignalMonitorLocked()
      stateLock.unlock()
      DispatchQueue.main.async {
        self.micNoSignal = false
      }
    }

    if !speak {
      stopCapture()
    } else if !prevSpeak || !speaking || prevDevice != deviceUID {
      startCapture(deviceUID: deviceUID)
    }
  }

  func setPttHeld(_ held: Bool) {
    stateLock.lock()
    let wasHeld = pttHeld
    pttHeld = held
    let now = CACurrentMediaTime()
    if held && !wasHeld {
      pttPressedAt = now
      pttPeakRms = 0
    } else if !held && wasHeld {
      pttReleasedAt = now
    }
    stateLock.unlock()
  }

  private func resetSignalMonitorLocked() {
    let now = CACurrentMediaTime()
    micStartedAt = now
    everHeardSignal = false
    pttPressedAt = pttHeld ? now : 0
    pttPeakRms = 0
    noSignalWarn = false
    smoothLevel = 0
  }

  private func startCapture(deviceUID: String) {
    stopCapture()
    error = nil
    generation += 1
    let gen = generation
    requestMicrophoneAccess { [weak self] granted in
      guard let self, self.generation == gen, self.speakRequested else { return }
      guard granted else {
        self.error = "Microphone access denied. Enable it in System Settings → Privacy & Security."
        self.speaking = false
        return
      }
      self.beginCapture(deviceUID: deviceUID)
    }
  }

  private func beginCapture(deviceUID: String) {
    guard let opusFormat = makeOpusFormat() else {
      error = "Opus audio is unavailable on this Mac."
      return
    }
    let pcm48k = makePcm48kMonoFormat()
    guard let encoder = AVAudioConverter(from: pcm48k, to: opusFormat) else {
      error = "Could not start Opus encoder."
      return
    }
    encoder.bitRate = voiceBitrate

    let eng = AVAudioEngine()
    applyInputDevice(uid: deviceUID, to: eng)
    let input = eng.inputNode
    let hwFormat = input.outputFormat(forBus: 0)
    guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0,
      let conv = AVAudioConverter(from: hwFormat, to: pcm48k)
    else {
      error = "No working microphone input found."
      return
    }

    stateLock.lock()
    pcmBuffer.removeAll(keepingCapacity: true)
    outSeq = 0
    streamStartAt = CACurrentMediaTime()
    resetSignalMonitorLocked()
    lastLocalTalking = false
    stateLock.unlock()

    resampler = conv
    opusEncoder = encoder

    input.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { [weak self] buffer, _ in
      self?.handleTapBuffer(buffer, pcm48k: pcm48k, opusFormat: opusFormat)
    }
    do {
      try eng.start()
      captureEngine = eng
      speaking = true
      ensurePruneTimer()
    } catch {
      input.removeTap(onBus: 0)
      resampler = nil
      opusEncoder = nil
      self.error = "Could not start microphone."
      speaking = false
    }
  }

  private func handleTapBuffer(
    _ buffer: AVAudioPCMBuffer, pcm48k: AVAudioFormat, opusFormat: AVAudioFormat
  ) {
    guard let conv = resampler, let encoder = opusEncoder else { return }
    let ratio = voiceSampleRate / max(1, buffer.format.sampleRate)
    let outCap = max(256, AVAudioFrameCount(Double(buffer.frameLength) * ratio + 64))
    guard let converted = AVAudioPCMBuffer(pcmFormat: pcm48k, frameCapacity: outCap) else { return }
    var consumed = false
    var convError: NSError?
    let status = conv.convert(to: converted, error: &convError) { _, outStatus in
      if consumed {
        outStatus.pointee = .noDataNow
        return nil
      }
      consumed = true
      outStatus.pointee = .haveData
      return buffer
    }
    guard status != .error, converted.frameLength > 0,
      let samples = converted.floatChannelData?[0]
    else { return }
    let count = Int(converted.frameLength)

    stateLock.lock()
    for i in 0..<count {
      pcmBuffer.append(samples[i])
    }
    while pcmBuffer.count >= voiceFrameSamples {
      let frame = Array(pcmBuffer.prefix(voiceFrameSamples))
      pcmBuffer.removeFirst(voiceFrameSamples)
      processFrameLocked(frame, pcm48k: pcm48k, opusFormat: opusFormat, encoder: encoder)
    }
    stateLock.unlock()
  }

  private func processFrameLocked(
    _ frame: [Float], pcm48k: AVAudioFormat, opusFormat: AVAudioFormat, encoder: AVAudioConverter
  ) {
    var sum: Float = 0
    for s in frame { sum += s * s }
    let rms = sqrt(sum / Float(frame.count))
    let now = CACurrentMediaTime()

    let rawLevel = normalizeMicRms(rms)
    smoothLevel = rawLevel >= smoothLevel ? rawLevel : smoothLevel * 0.72 + rawLevel * 0.28
    if rms >= signalDetectRms {
      everHeardSignal = true
      noSignalWarn = false
    }
    if micMode == "ptt" {
      if pttHeld {
        if rms > pttPeakRms { pttPeakRms = rms }
        if pttPressedAt > 0 && now - pttPressedAt >= pttSilenceWarnSec
          && pttPeakRms < signalDetectRms
        {
          noSignalWarn = true
        }
      }
    } else if !everHeardSignal && micStartedAt > 0 && now - micStartedAt >= openSilenceWarnSec {
      noSignalWarn = true
    }

    if now - lastLevelEmitAt >= levelEmitIntervalSec || (rawLevel > 0.05 && smoothLevel < 0.05) {
      lastLevelEmitAt = now
      let levelVal = smoothLevel < 0.01 ? 0 : smoothLevel
      let warnVal = noSignalWarn
      DispatchQueue.main.async { [weak self] in
        guard let self, self.speaking else { return }
        self.micLevel = levelVal
        self.micNoSignal = warnVal
      }
    }

    let shouldSend: Bool
    if micMode == "ptt" {
      shouldSend = pttHeld || (pttReleasedAt > 0 && now - pttReleasedAt <= pttHangoverSec)
    } else {
      if rms >= vadThreshold { lastVoiceAt = now }
      shouldSend = lastVoiceAt > 0 && now - lastVoiceAt <= vadHangoverSec
    }

    if shouldSend != lastLocalTalking {
      lastLocalTalking = shouldSend
      DispatchQueue.main.async { [weak self] in
        guard let self, self.speaking else { return }
        self.localTalking = shouldSend
      }
    }
    guard shouldSend else { return }

    guard
      let pcm = AVAudioPCMBuffer(
        pcmFormat: pcm48k, frameCapacity: AVAudioFrameCount(voiceFrameSamples)),
      let dst = pcm.floatChannelData?[0]
    else { return }
    pcm.frameLength = AVAudioFrameCount(voiceFrameSamples)
    frame.withUnsafeBufferPointer { src in
      if let base = src.baseAddress { dst.update(from: base, count: voiceFrameSamples) }
    }
    let outBuf = AVAudioCompressedBuffer(
      format: opusFormat, packetCapacity: 1, maximumPacketSize: 600)
    var fed = false
    var encErr: NSError?
    let st = encoder.convert(to: outBuf, error: &encErr) { _, outStatus in
      if fed {
        outStatus.pointee = .noDataNow
        return nil
      }
      fed = true
      outStatus.pointee = .haveData
      return pcm
    }
    guard st != .error, outBuf.byteLength > 0, outBuf.byteLength <= 600 else { return }
    let data = Data(bytes: outBuf.data, count: Int(outBuf.byteLength))
    let seq = outSeq
    outSeq &+= 1
    let tsMs = UInt32(max(0, Int((now - streamStartAt) * 1000)))
    let callback = onSend
    DispatchQueue.main.async {
      callback?(data, seq, tsMs)
    }
  }

  func receivePacket(peerId: UInt16, seq: UInt32, data: Data) {
    guard listenEnabled, !data.isEmpty, data.count <= 600 else { return }
    audioQueue.async { [weak self] in
      self?.decodeAndPlayLocked(peerId: peerId, seq: seq, data: data)
    }
  }

  private func ensurePlaybackEngineLocked() -> AVAudioEngine? {
    if let eng = playbackEngine {
      if !eng.isRunning { try? eng.start() }
      return eng
    }
    let eng = AVAudioEngine()
    guard eng.outputNode.outputFormat(forBus: 0).channelCount > 0 else { return nil }
    eng.mainMixerNode.outputVolume = listenEnabled ? 1 : 0
    playbackEngine = eng
    return eng
  }

  private func decodeAndPlayLocked(peerId: UInt16, seq: UInt32, data: Data) {
    guard let eng = ensurePlaybackEngineLocked(), let opusFormat = makeOpusFormat() else { return }
    let pcm48k = makePcm48kMonoFormat()
    let now = CACurrentMediaTime()

    let stream: PeerStream
    if let existing = peers[peerId] {
      stream = existing
    } else {
      guard let dec = AVAudioConverter(from: opusFormat, to: pcm48k) else { return }
      let node = AVAudioPlayerNode()
      eng.attach(node)
      eng.connect(node, to: eng.mainMixerNode, format: pcm48k)
      if !eng.isRunning { try? eng.start() }
      node.play()
      let created = PeerStream(decoder: dec, player: node)
      peers[peerId] = created
      stream = created
    }

    if let lastSeq = stream.lastSeq {
      if seq <= lastSeq {
        let gap = lastSeq &- seq
        if gap > 8 || now - stream.lastPacketAt > 1.5 {
          stream.decoder.reset()
        } else {
          return
        }
      }
    }
    stream.lastSeq = seq
    stream.lastPacketAt = now
    if stream.queued >= maxQueuedBuffersPerPeer { return }

    let inBuf = AVAudioCompressedBuffer(
      format: opusFormat, packetCapacity: 1, maximumPacketSize: max(600, data.count))
    inBuf.packetCount = 1
    inBuf.byteLength = UInt32(data.count)
    data.withUnsafeBytes { raw in
      if let base = raw.baseAddress { memcpy(inBuf.data, base, data.count) }
    }
    inBuf.packetDescriptions?[0] = AudioStreamPacketDescription(
      mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: UInt32(data.count))

    guard let outPcm = AVAudioPCMBuffer(pcmFormat: pcm48k, frameCapacity: 2880) else { return }
    var fed = false
    var decErr: NSError?
    let st = stream.decoder.convert(to: outPcm, error: &decErr) { _, outStatus in
      if fed {
        outStatus.pointee = .noDataNow
        return nil
      }
      fed = true
      outStatus.pointee = .haveData
      return inBuf
    }
    guard st != .error, outPcm.frameLength > 0 else { return }
    if !eng.isRunning { try? eng.start() }
    if !stream.player.isPlaying { stream.player.play() }
    stream.queued += 1
    stream.player.scheduleBuffer(outPcm) { [weak self] in
      self?.audioQueue.async {
        if let peer = self?.peers[peerId], peer.queued > 0 {
          peer.queued -= 1
        }
      }
    }
  }

  private func ensurePruneTimer() {
    guard pruneTimer == nil else { return }
    let timer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
      self?.audioQueue.async {
        self?.pruneIdlePeersLocked()
      }
    }
    timer.tolerance = 0.5
    pruneTimer = timer
  }

  private func pruneIdlePeersLocked() {
    let now = CACurrentMediaTime()
    let stale = peers.filter { now - $0.value.lastPacketAt > 5.0 }.map(\.key)
    for id in stale {
      if let stream = peers.removeValue(forKey: id) {
        stream.player.stop()
        playbackEngine?.detach(stream.player)
      }
    }
  }

  private func clearPeersLocked() {
    for (_, stream) in peers {
      stream.player.stop()
      playbackEngine?.detach(stream.player)
    }
    peers.removeAll()
  }

  func stopCapture() {
    generation += 1
    if let eng = captureEngine {
      eng.inputNode.removeTap(onBus: 0)
      eng.stop()
      captureEngine = nil
    }
    resampler = nil
    opusEncoder = nil
    stateLock.lock()
    pcmBuffer.removeAll()
    pttHeld = false
    lastLocalTalking = false
    noSignalWarn = false
    smoothLevel = 0
    stateLock.unlock()
    speaking = false
    localTalking = false
    micLevel = 0
    micNoSignal = false
  }

  func stop() {
    speakRequested = false
    stopCapture()
    pruneTimer?.invalidate()
    pruneTimer = nil
    audioQueue.async { [weak self] in
      guard let self else { return }
      self.clearPeersLocked()
      self.playbackEngine?.stop()
      self.playbackEngine = nil
    }
  }

  deinit {
    pruneTimer?.invalidate()
    if let eng = captureEngine {
      eng.inputNode.removeTap(onBus: 0)
      eng.stop()
    }
    let pb = playbackEngine
    audioQueue.async {
      pb?.stop()
    }
  }
}
