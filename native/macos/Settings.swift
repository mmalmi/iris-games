import AppKit
import SwiftUI

struct GameProfile: Decodable {
  let name, npub: String
}

struct Preferences: Decodable {
  var profiles: [GameProfile] = []
  var selected: String?
  var account: GameProfile? { profiles.first { $0.npub == selected } }
  var muted = false
  var disable_peers = false
}

final class GameSettings: ObservableObject {
  private struct State: Decodable {
    let prefs: Preferences?
    let warning, error: String?
  }
  private let handle: UnsafeMutableRawPointer?
  @Published private(set) var prefs = Preferences()
  @Published var error: String?
  @Published var presented = false

  init() {
    var failure: UnsafeMutablePointer<CChar>?
    handle = iris_settings_open(Library.store.path, &failure)
    if let failure { error = takeString(failure) } else { update("") }
  }
  deinit { if let handle { iris_settings_close(handle) } }

  func lobby() -> UnsafeMutableRawPointer? { iris_lobby_open(handle) }

  func update(_ action: String) {
    guard let handle else { return }
    let raw = takeString(iris_settings_update(handle, action))
    let decoded = try? JSONDecoder().decode(State.self, from: Data(raw.utf8))
    guard let state = decoded, let prefs = state.prefs else {
      error = decoded?.error ?? "Could not read settings."
      return
    }
    error = state.warning
    self.prefs = prefs
  }
}

struct SettingsView: View {
  @ObservedObject var settings: GameSettings
  @State private var key = ""
  @State private var adding = false
  @State private var copied: String?

  private func signIn() {
    settings.update("import:" + key)
    key = ""
    if settings.error == nil { adding = false }
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text("Settings").font(.title2.bold())
        Spacer()
        Button("Done") { settings.presented = false }.keyboardShortcut(.cancelAction)
      }.padding(.horizontal, 22).padding(.top, 20)
      Form {
        Section {
          if settings.prefs.account == nil {
            Label("Playing as guest", systemImage: "person.crop.circle")
          }
          ForEach(settings.prefs.profiles, id: \.npub) { profile in
            let current = settings.prefs.selected == profile.npub
            HStack {
              Button {
                settings.update("select:" + profile.npub)
              } label: {
                HStack {
                  Image(systemName: current ? "checkmark.circle.fill" : "person.crop.circle.fill")
                    .font(.title2).foregroundStyle(current ? Color.green : Color.secondary)
                  VStack(alignment: .leading) {
                    Text(profile.name).font(.headline).lineLimit(1)
                    Text(String(profile.npub.prefix(14)) + "…" + profile.npub.suffix(6))
                      .font(.caption.monospaced()).foregroundStyle(.secondary)
                  }
                }.contentShape(Rectangle())
              }.buttonStyle(.plain).help(current ? "Current profile" : "Switch profile")
              Spacer()
              if current {
                Button(copied == profile.npub ? "Copied" : "Copy npub") {
                  NSPasteboard.general.clearContents()
                  if NSPasteboard.general.setString(profile.npub, forType: .string) {
                    copied = profile.npub
                  }
                }
                Button("Sign out") { settings.update("signout") }
              }
            }
          }
          if adding {
            SecureField("Secret key (nsec1…)", text: $key).onSubmit(signIn)
            HStack {
              Button("Sign in", action: signIn).disabled(key.isEmpty)
              Button("Cancel") {
                key = ""
                adding = false
                settings.error = nil
              }
            }
          } else {
            HStack {
              Button("Create profile") { settings.update("create") }
              Button("Sign in with a key") { adding = true }
            }
          }
          if let message = settings.error {
            Text(message).foregroundStyle(.red)
          }
        } header: {
          Text("Accounts")
        } footer: {
          Text(
            "Keys stay in Keychain. Names are generated locally. Each profile has separate saves on this Mac."
          )
        }
        Section {
          Toggle(
            "Game sound",
            isOn: Binding(get: { !settings.prefs.muted }, set: { _ in settings.update("sound") }))
          Toggle(
            "Use peers for store downloads",
            isOn: Binding(
              get: { !settings.prefs.disable_peers }, set: { _ in settings.update("peers") }))
        } header: {
          Text("Games")
        } footer: {
          Text(
            "Turn off peer connections to use only relays and mirrors for the store. Multiplayer uses a temporary identity."
          )
        }
      }.formStyle(.grouped).toggleStyle(.switch)
    }
    .frame(width: 460, height: 465)
    .onDisappear { key = "" }
  }
}
