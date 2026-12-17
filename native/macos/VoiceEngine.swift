import AVFoundation
import AudioToolbox
import CoreAudio
import Foundation
import QuartzCore
import os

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
private let vadThreshold: Float = 0.002
private let vadHangoverSec: CFTimeInterval = 0.34
private let pttHangoverSec: CFTimeInterval = 0.16
private let signalDetectRms: Float = 0.001
private let pttSilenceWarnSec: CFTimeInterval = 1.2
private let openSilenceWarnSec: CFTimeInterval = 3.0
private let levelEmitIntervalSec: CFTimeInterval = 0.065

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

// Strictly output-only 48 kHz mono mixer backed by CoreAudio DefaultOutput.
// Has no input bus so listening to voice chat never triggers macOS mic permissions
// (even on duplex/loopback default outputs such as BlackHole or AirPods).
private final class VoicePlaybackOutput {
  private static let maxSlots = 8
  private static let ringCapacity = 19_200  // 400 ms @ 48 kHz
  private static let maxBuffered = 9_600  // cap latency at 200 ms per peer

  private struct Slot {
    var peerId: UInt16?
    var readIdx = 0
    var writeIdx = 0
    var count = 0
    var buffer = [Float](repeating: 0, count: ringCapacity)
  }

  private var lock = os_unfair_lock()
  private var slots = [Slot](repeating: Slot(), count: maxSlots)
  private var volume: Float = 1.0
  private var unit: AudioComponentInstance?
  private var retainedSelf: Unmanaged<VoicePlaybackOutput>?

  init?(muted: Bool) {
    volume = muted ? 0 : 1
    var desc = AudioComponentDescription(
      componentType: kAudioUnitType_Output,
      componentSubType: kAudioUnitSubType_DefaultOutput,
      componentManufacturer: kAudioUnitManufacturer_Apple,
      componentFlags: 0,
      componentFlagsMask: 0
    )
    guard let comp = AudioComponentFindNext(nil, &desc) else { return nil }
    var instance: AudioComponentInstance?
    guard AudioComponentInstanceNew(comp, &instance) == noErr, let au = instance else { return nil }
    unit = au

    var asbd = AudioStreamBasicDescription(
      mSampleRate: voiceSampleRate,
      mFormatID: kAudioFormatLinearPCM,
      mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved,
      mBytesPerPacket: 4,
      mFramesPerPacket: 1,
      mBytesPerFrame: 4,
      mChannelsPerFrame: 1,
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
        guard let ioData else { return -1 }
        let mixer = Unmanaged<VoicePlaybackOutput>.fromOpaque(inRefCon).takeUnretainedValue()
        let abl = UnsafeMutableAudioBufferListPointer(ioData)
        guard abl.count >= 1,
          let out = abl[0].mData?.assumingMemoryBound(to: Float.self),
          abl[0].mDataByteSize >= inNumberFrames * 4
        else { return -1 }
        mixer.render(into: out, frames: Int(inNumberFrames))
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

    guard AudioUnitInitialize(au) == noErr, AudioOutputUnitStart(au) == noErr else {
      stop()
      return nil
    }
  }

  func setMuted(_ muted: Bool) {
    os_unfair_lock_lock(&lock)
    volume = muted ? 0 : 1
    os_unfair_lock_unlock(&lock)
  }

  func push(peerId: UInt16, samples: UnsafePointer<Float>, count: Int) {
    guard count > 0 else { return }
    os_unfair_lock_lock(&lock)
    defer { os_unfair_lock_unlock(&lock) }
    var slotIdx: Int?
    for i in 0..<Self.maxSlots {
      if slots[i].peerId == peerId {
        slotIdx = i
        break
      }
    }
    if slotIdx == nil {
      for i in 0..<Self.maxSlots where slots[i].peerId == nil {
        slots[i].peerId = peerId
        slots[i].readIdx = 0
        slots[i].writeIdx = 0
        slots[i].count = 0
        slotIdx = i
        break
      }
    }
    guard let idx = slotIdx else { return }
    let cap = Self.ringCapacity
    // Drop oldest samples if buffer exceeds max latency cap.
    if slots[idx].count + count > Self.maxBuffered {
      let drop = min(slots[idx].count, slots[idx].count + count - Self.maxBuffered)
      slots[idx].readIdx = (slots[idx].readIdx + drop) % cap
      slots[idx].count -= drop
    }
    let toWrite = min(count, cap - slots[idx].count)
    var w = slots[idx].writeIdx
    for i in 0..<toWrite {
      slots[idx].buffer[w] = samples[i]
      w += 1
      if w == cap { w = 0 }
    }
    slots[idx].writeIdx = w
    slots[idx].count += toWrite
  }

  func removePeer(_ peerId: UInt16) {
    os_unfair_lock_lock(&lock)
    for i in 0..<Self.maxSlots where slots[i].peerId == peerId {
      slots[i].peerId = nil
      slots[i].readIdx = 0
      slots[i].writeIdx = 0
      slots[i].count = 0
    }
    os_unfair_lock_unlock(&lock)
  }

  func clear() {
    os_unfair_lock_lock(&lock)
    for i in 0..<Self.maxSlots {
      slots[i].peerId = nil
      slots[i].readIdx = 0
      slots[i].writeIdx = 0
      slots[i].count = 0
    }
    os_unfair_lock_unlock(&lock)
  }

  private func render(into out: UnsafeMutablePointer<Float>, frames: Int) {
    for i in 0..<frames { out[i] = 0 }
    os_unfair_lock_lock(&lock)
    let gain = volume
    if gain > 0 {
      let cap = Self.ringCapacity
      for s in 0..<Self.maxSlots where slots[s].peerId != nil && slots[s].count > 0 {
        let take = min(frames, slots[s].count)
        var r = slots[s].readIdx
        for i in 0..<take {
          out[i] += slots[s].buffer[r]
          r += 1
          if r == cap { r = 0 }
        }
        slots[s].readIdx = r
        slots[s].count -= take
      }
    }
    os_unfair_lock_unlock(&lock)
    if gain > 0 {
      for i in 0..<frames {
        let v = out[i] * gain
        out[i] = max(-1.0, min(1.0, v))
      }
    }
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
  }
}

final class VoiceEngine: ObservableObject {
  @Published private(set) var speaking = false
  @Published private(set) var permissionNeeded = false
  @Published private(set) var localTalking = false
  @Published private(set) var micLevel: Float = 0
  @Published private(set) var micNoSignal = false
  @Published var error: String?

  var onSend: ((Data, UInt32, UInt32) -> Void)?
  var onPermissionDenied: (() -> Void)?

  private var listenEnabled = true
  private var speakRequested = false
  private var compressorEnabled = true
  private var micMode = "ptt"
  private var deviceUID = ""
  private var pttHeld = false
  private var generation = 0
  private var voiceDsp: UnsafeMutableRawPointer? = iris_voice_dsp_new(UInt32(voiceSampleRate))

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
    var lastSeq: UInt32?
    var lastPacketAt: CFTimeInterval = 0
    init(decoder: AVAudioConverter) {
      self.decoder = decoder
    }
  }
  private var playbackOutput: VoicePlaybackOutput?
  private var peers: [UInt16: PeerStream] = [:]
  private var pruneTimer: Timer?

  func configure(
    listen: Bool, speak: Bool, micMode: String, deviceUID: String, compressor: Bool = true,
    allowPrompt: Bool = false
  ) {
    let prevDevice = self.deviceUID
    let prevMode = self.micMode
    let prevSpeak = self.speakRequested
    self.listenEnabled = listen
    self.speakRequested = speak
    self.micMode = micMode == "open" ? "open" : "ptt"
    self.deviceUID = deviceUID
    stateLock.lock()
    self.compressorEnabled = compressor
    stateLock.unlock()

    audioQueue.async { [weak self] in
      guard let self else { return }
      self.playbackOutput?.setMuted(!listen)
      if !listen {
        self.clearPeersLocked()
      }
    }

    if prevMode != self.micMode {
      stateLock.lock()
      if let dsp = voiceDsp { iris_voice_dsp_reset(dsp) }
      resetSignalMonitorLocked()
      stateLock.unlock()
      DispatchQueue.main.async {
        self.micNoSignal = false
      }
    }

    if !speak {
      permissionNeeded = false
      stopCapture()
    } else if !prevSpeak || !speaking || prevDevice != deviceUID || (allowPrompt && permissionNeeded)
    {
      startCapture(deviceUID: deviceUID, allowPrompt: allowPrompt)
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

  private func startCapture(deviceUID: String, allowPrompt: Bool) {
    stopCapture()
    error = nil
    let auth = AVCaptureDevice.authorizationStatus(for: .audio)
    switch auth {
    case .authorized:
      permissionNeeded = false
      beginCapture(deviceUID: deviceUID)
    case .notDetermined:
      guard allowPrompt else {
        // Never prompt on session join/open; wait for an explicit Mic click or PTT press.
        permissionNeeded = true
        speaking = false
        return
      }
      permissionNeeded = false
      generation += 1
      let gen = generation
      requestMicrophoneAccess { [weak self] granted in
        guard let self, self.generation == gen, self.speakRequested else { return }
        guard granted else {
          self.error = "Microphone access denied. Enable it in System Settings → Privacy & Security."
          self.speaking = false
          self.onPermissionDenied?()
          return
        }
        self.beginCapture(deviceUID: deviceUID)
      }
    default:
      permissionNeeded = false
      speaking = false
      if allowPrompt {
        error = "Microphone access denied. Enable it in System Settings → Privacy & Security."
        onPermissionDenied?()
      }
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
    if let dsp = voiceDsp { iris_voice_dsp_reset(dsp) }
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
    var processed = frame
    var rawRms: Float = 0
    var outRms: Float = 0
    var vadActive = false
    if let dsp = voiceDsp {
      processed.withUnsafeMutableBufferPointer { buf in
        if let base = buf.baseAddress {
          iris_voice_dsp_process(
            dsp, base, UInt32(buf.count), compressorEnabled, &rawRms, &outRms, &vadActive)
        }
      }
    } else {
      var sum: Float = 0
      for s in processed { sum += s * s }
      rawRms = sqrt(sum / Float(processed.count))
      outRms = rawRms
      vadActive = rawRms >= vadThreshold
    }
    let now = CACurrentMediaTime()

    let meterRms = (compressorEnabled && vadActive) ? outRms : rawRms
    let rawLevel = normalizeMicRms(meterRms)
    smoothLevel = rawLevel >= smoothLevel ? rawLevel : smoothLevel * 0.72 + rawLevel * 0.28
    if rawRms >= signalDetectRms {
      everHeardSignal = true
      noSignalWarn = false
    }
    if micMode == "ptt" {
      if pttHeld {
        if rawRms > pttPeakRms { pttPeakRms = rawRms }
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
      if vadActive { lastVoiceAt = now }
      shouldSend = vadActive || (lastVoiceAt > 0 && now - lastVoiceAt <= vadHangoverSec)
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
    processed.withUnsafeBufferPointer { src in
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

  func dropPeer(_ peerId: UInt16) {
    audioQueue.async { [weak self] in
      guard let self else { return }
      self.peers.removeValue(forKey: peerId)
      self.playbackOutput?.removePeer(peerId)
    }
  }

  private func ensurePlaybackOutputLocked() -> VoicePlaybackOutput? {
    if let out = playbackOutput {
      out.setMuted(!listenEnabled)
      return out
    }
    guard let out = VoicePlaybackOutput(muted: !listenEnabled) else { return nil }
    playbackOutput = out
    DispatchQueue.main.async { [weak self] in self?.ensurePruneTimer() }
    return out
  }

  private func decodeAndPlayLocked(peerId: UInt16, seq: UInt32, data: Data) {
    guard let out = ensurePlaybackOutputLocked(), let opusFormat = makeOpusFormat() else { return }
    let pcm48k = makePcm48kMonoFormat()
    let now = CACurrentMediaTime()

    let stream: PeerStream
    if let existing = peers[peerId] {
      stream = existing
    } else {
      if peers.count >= 8, let oldest = peers.min(by: { $0.value.lastPacketAt < $1.value.lastPacketAt })?.key {
        peers.removeValue(forKey: oldest)
        out.removePeer(oldest)
      }
      guard let dec = AVAudioConverter(from: opusFormat, to: pcm48k) else { return }
      let created = PeerStream(decoder: dec)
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
    guard st != .error, outPcm.frameLength > 0, let channel = outPcm.floatChannelData?[0] else {
      return
    }
    out.push(peerId: peerId, samples: channel, count: Int(outPcm.frameLength))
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
      peers.removeValue(forKey: id)
      playbackOutput?.removePeer(id)
    }
  }

  private func clearPeersLocked() {
    peers.removeAll()
    playbackOutput?.clear()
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
    permissionNeeded = false
    stopCapture()
    pruneTimer?.invalidate()
    pruneTimer = nil
    audioQueue.async { [weak self] in
      guard let self else { return }
      self.clearPeersLocked()
      self.playbackOutput?.stop()
      self.playbackOutput = nil
    }
  }

  deinit {
    pruneTimer?.invalidate()
    if let eng = captureEngine {
      eng.inputNode.removeTap(onBus: 0)
      eng.stop()
    }
    if let dsp = voiceDsp {
      iris_voice_dsp_free(dsp)
      voiceDsp = nil
    }
    let pb = playbackOutput
    audioQueue.async {
      pb?.stop()
    }
  }
}
