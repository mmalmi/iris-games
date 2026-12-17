import SwiftUI

struct LobbyView: View {
  private struct Row: Decodable {
    let name, text: String
    let created_at: UInt64?
  }
  private struct Snapshot: Decodable {
    let name, error: String?
    let connected, active: Bool?
    let lines: [Row]?
  }
  let settings: GameSettings
  @Environment(\.dismiss) private var dismiss
  @State private var handle: UnsafeMutableRawPointer?
  @State private var room: Snapshot?
  @State private var error: String?
  @State private var text = ""
  @State private var revision = 0
  @FocusState private var typing: Bool

  @discardableResult private func update(_ action: String) -> Bool {
    guard let handle, let p = iris_lobby_update(handle, action) else { return false }
    let raw = takeString(p)
    guard let result = try? JSONDecoder().decode(Snapshot.self, from: Data(raw.utf8)) else {
      error = "Could not read the lobby."
      return false
    }
    error = result.error
    guard result.lines != nil else { return false }
    if result.connected == true && room?.connected != true { typing = true }
    room = result
    revision += 1
    return true
  }
  private func send() {
    if !text.isEmpty && update("send:" + text) { text = "" }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text("Store lobby").font(.title2.bold())
        Spacer()
        Button(room?.active == true ? "Leave" : "Done") { dismiss() }.keyboardShortcut(
          .cancelAction)
      }
      Text("Public chat · " + (room?.name ?? "Guest")).foregroundStyle(.secondary)
      if room?.connected == true {
        ScrollViewReader { reader in
          ScrollView {
            VStack(alignment: .leading, spacing: 10) {
              if room?.lines?.isEmpty == true {
                Text("No messages yet.").foregroundStyle(.secondary)
              }
              ForEach(Array((room?.lines ?? []).enumerated()), id: \.offset) { i, row in
                let clock = ChatTime.clock(row.created_at)
                let full = ChatTime.tooltip(row.created_at)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                  (Text(row.name + "  ").bold().foregroundColor(.green) + Text(verbatim: row.text))
                  Spacer(minLength: 6)
                  if !clock.isEmpty {
                    Text(clock)
                      .font(.system(size: 11).monospacedDigit())
                      .foregroundStyle(.secondary)
                      .fixedSize()
                  }
                }
                .help(full)
                .id(i)
              }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(10)
          }.background(.black.opacity(0.18), in: RoundedRectangle(cornerRadius: 10))
            .onChange(of: revision) { _, _ in
              if let count = room?.lines?.count, count > 0 {
                reader.scrollTo(count - 1, anchor: .bottom)
              }
            }
        }
        HStack {
          TextField("Message", text: $text).focused($typing).onSubmit(send)
          Button("Send", action: send).disabled(
            text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      } else {
        Spacer()
        Text(
          "Anyone in the lobby can read your messages and see your display name. Chat uses a temporary key."
        ).fixedSize(horizontal: false, vertical: true)
        Button(room?.active == true ? "Connecting…" : "Join online") { update("join") }
          .buttonStyle(.borderedProminent).disabled(room?.active == true || handle == nil)
        Spacer()
      }
      if let error { Text(error).foregroundStyle(.red) }
    }
    .padding(22).frame(width: 450, height: 380)
    .onAppear {
      handle = settings.lobby()
      update("read")
    }
    .task(id: room?.active) {
      while room?.active == true && !Task.isCancelled {
        do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
        update("poll")
      }
    }
    .onDisappear {
      if let handle {
        iris_lobby_close(handle)
        self.handle = nil
      }
    }
  }
}
