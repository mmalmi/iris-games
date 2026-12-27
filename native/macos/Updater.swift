import AppKit
import SwiftUI

struct UpdateView: Decodable, Equatable {
  var step: String = "idle"
  var currentVersion: String = ""
  var version: String = ""
  var status: String = ""
  var detail: String? = nil
  var progress: Double? = nil
  var busy: Bool = false
  var showBanner: Bool = false
  var canCheck: Bool = true
  var canDismiss: Bool = false
  var actionLabel: String? = nil
  var secondaryActionLabel: String? = nil
  var quitToFinish: Bool = false
  var lastCheckedSecs: UInt64? = nil
  var diagnostic: String? = nil
  var hapsManaged: Bool = false

  var lastCheckedLabel: String? {
    guard let secs = lastCheckedSecs, secs > 0 else { return nil }
    let now = UInt64(Date().timeIntervalSince1970)
    let delta = Int64(now) - Int64(secs)
    if delta >= -60 && delta < 60 { return "Checked just now" }
    if delta >= 60 && delta < 3600 { return "Checked \(delta / 60)m ago" }
    if delta >= 3600 && delta < 86_400 { return "Checked \(delta / 3600)h ago" }
    let date = Date(timeIntervalSince1970: TimeInterval(secs))
    return "Checked " + DateFormatter.localizedString(from: date, dateStyle: .medium, timeStyle: .short)
  }
}

final class AppUpdater: ObservableObject {
  @Published private(set) var view = UpdateView()
  var onQuitToFinish: (() -> Void)?

  private let settings: GameSettings
  private let handle: UnsafeMutableRawPointer?
  private var playing = false
  private var timer: Timer?
  private var fastPolling = false
  private var quitRequested = false

  init(settings: GameSettings) {
    self.settings = settings
    let appPath = Bundle.main.bundleURL.path
    self.handle = iris_updater_open(Library.store.path, appPath)
    if let initial = send("read") {
      apply(initial)
    }
    scheduleTimer(fast: view.busy)
    // Run an initial poll on the next runloop turn so startup auto-check fires once settings load.
    DispatchQueue.main.async { [weak self] in
      self?.poll()
    }
  }

  deinit {
    timer?.invalidate()
    if let handle { iris_updater_close(handle) }
  }

  func setPlaying(_ isPlaying: Bool) {
    let changed = playing != isPlaying
    playing = isPlaying
    if changed && !isPlaying {
      poll()
    }
  }

  func poll() {
    guard let next = send("poll") else { return }
    apply(next)
  }

  func checkNow() {
    if let next = send("check") {
      apply(next)
    }
  }

  func performAction() {
    if let next = send("action") {
      apply(next)
    }
  }

  func performSecondaryAction() {
    if let next = send("secondary") {
      apply(next)
    }
  }

  func dismiss() {
    if let next = send("dismiss") {
      apply(next)
    }
  }

  func seedForSelfTest(_ next: UpdateView) {
    apply(next)
  }

  private func send(_ command: String) -> UpdateView? {
    guard let handle,
      let raw = iris_updater_command(handle, command, settings.rawHandle, playing)
    else { return nil }
    let text = takeString(raw)
    return try? JSONDecoder().decode(UpdateView.self, from: Data(text.utf8))
  }

  private func apply(_ next: UpdateView) {
    if view != next {
      view = next
    }
    let wantFast = next.busy || next.step == "checking"
    if wantFast != fastPolling {
      scheduleTimer(fast: wantFast)
    }
    if next.quitToFinish {
      if !quitRequested {
        quitRequested = true
        onQuitToFinish?()
      }
    } else {
      quitRequested = false
    }
  }

  private func scheduleTimer(fast: Bool) {
    timer?.invalidate()
    fastPolling = fast
    let interval: TimeInterval = fast ? 0.25 : 2.5
    let nextTimer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
      self?.poll()
    }
    nextTimer.tolerance = fast ? 0.05 : 0.5
    timer = nextTimer
  }
}

struct UpdateBannerView: View {
  @ObservedObject var updater: AppUpdater
  @ObservedObject var settings: GameSettings

  private let lime = Color(red: 0.84, green: 1.0, blue: 0.47)
  private let night = Color(red: 0.045, green: 0.049, blue: 0.104)

  var body: some View {
    let view = updater.view
    if view.showBanner {
      HStack(spacing: 10) {
        Image(systemName: iconName(for: view.step))
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(iconColor(for: view.step))

        VStack(alignment: .leading, spacing: 1) {
          Text(view.status)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(.white)
            .lineLimit(1)
            .help(view.detail ?? view.diagnostic ?? "")
          if let detail = view.detail, !detail.isEmpty {
            Text(detail)
              .font(.caption)
              .foregroundStyle(.secondary)
              .lineLimit(1)
          }
        }

        Spacer(minLength: 10)

        if view.busy {
          if let progress = view.progress {
            ProgressView(value: progress)
              .progressViewStyle(.linear)
              .tint(lime)
              .frame(width: 140)
          } else {
            ProgressView()
              .controlSize(.small)
          }
        } else {
          if view.step == "available" {
            Toggle(
              "Install automatically",
              isOn: Binding(
                get: { settings.prefs.auto_install_updates },
                set: { _ in
                  settings.update("auto_install_updates")
                  updater.poll()
                })
            )
            .toggleStyle(.checkbox)
            .font(.caption)
            .foregroundStyle(.secondary)
          }
          if let secondary = view.secondaryActionLabel {
            Button(secondary) { updater.performSecondaryAction() }
              .font(.system(size: 12, weight: .semibold))
              .padding(.horizontal, 10)
              .padding(.vertical, 5)
              .background(.white.opacity(0.10), in: Capsule())
              .foregroundStyle(.white)
          }
          if let action = view.actionLabel {
            Button(action) { updater.performAction() }
              .font(.system(size: 12, weight: .bold))
              .padding(.horizontal, 12)
              .padding(.vertical, 5)
              .background(view.step == "failed" ? Color.white.opacity(0.16) : lime, in: Capsule())
              .foregroundStyle(view.step == "failed" ? Color.white : night)
          }
          if view.canDismiss {
            Button {
              updater.dismiss()
            } label: {
              Image(systemName: "xmark")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.secondary)
                .frame(width: 22, height: 22)
                .contentShape(Rectangle())
            }
            .accessibilityLabel("Dismiss update banner")
            .help("Dismiss")
          }
        }
      }
      .padding(.horizontal, 28)
      .padding(.vertical, 8)
      .background(bannerBackground(for: view.step))
      .overlay(alignment: .bottom) {
        Rectangle()
          .fill(Color.white.opacity(0.10))
          .frame(height: 1)
      }
    }
  }

  private func iconName(for step: String) -> String {
    switch step {
    case "updated": return "checkmark.circle.fill"
    case "failed": return "exclamationmark.triangle.fill"
    case "verifying": return "checkmark.shield.fill"
    case "installing", "restarting": return "arrow.triangle.2.circlepath.circle.fill"
    default: return "arrow.down.circle.fill"
    }
  }

  private func iconColor(for step: String) -> Color {
    switch step {
    case "updated": return .green
    case "failed": return .orange
    default: return lime
    }
  }

  private func bannerBackground(for step: String) -> Color {
    switch step {
    case "failed": return Color.orange.opacity(0.13)
    case "updated": return Color.green.opacity(0.13)
    default: return Color.white.opacity(0.08)
    }
  }
}
