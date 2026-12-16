import AppKit
import Darwin
import SwiftUI

struct Control: Codable {
  let action: String
  let key: String
}
struct Manifest: Codable {
  let title: String
  let objective: String
  let pointerLock: Bool
  let multiplayer: Bool
  let netMode: String
  let maxPlayers: Int?
  let controls: [Control]

  var effectiveMaxPlayers: Int {
    let ceiling = netMode == "mesh" ? 9 : 64
    return min(ceiling, maxPlayers ?? ceiling)
  }
}
struct Game: Identifiable, Codable {
  let id: String
  let manifest: Manifest
  let link: String?
  let builtin: String?

  var path: String {
    if let builtin { return Bundle.main.resourceURL!.appendingPathComponent(builtin).path }
    return Library.folder.appendingPathComponent(id).path
  }
  var canonicalLink: String? {
    guard let raw = link?.trimmingCharacters(in: .whitespacesAndNewlines),
      raw.hasPrefix("https://games.iris.to/")
    else { return nil }
    let rest = String(raw.dropFirst("https://games.iris.to/".count))
    if rest.hasPrefix("#/nhash1") {
      let base = String(rest.split(separator: "?", maxSplits: 1)[0])
      return "https://games.iris.to/" + base
    }
    let stripped = rest.hasPrefix("#/") ? String(rest.dropFirst(2)) : rest
    guard stripped.hasPrefix("npub1") else { return nil }
    let pathOnly = String(
      stripped.split(whereSeparator: { $0 == "?" || $0 == "#" }).first ?? "")
    guard !pathOnly.isEmpty else { return nil }
    return "https://games.iris.to/" + pathOnly
  }
  var webLink: URL? {
    canonicalLink.flatMap(URL.init(string:))
  }
}
struct Listing: Decodable, Identifiable {
  let title, objective, publisher, path, version: String
  let coverImage: NSImage?
  var id: String { path }
  enum CodingKeys: String, CodingKey { case title, objective, publisher, path, version, cover }
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    title = try c.decode(String.self, forKey: .title)
    objective = try c.decode(String.self, forKey: .objective)
    publisher = try c.decode(String.self, forKey: .publisher)
    path = try c.decode(String.self, forKey: .path)
    version = try c.decode(String.self, forKey: .version)
    coverImage = try c.decodeIfPresent(Data.self, forKey: .cover).flatMap(NSImage.init(data:))
  }
}
struct Activity: Decodable {
  let title, kind, detail: String
  let url: String?
  let expires: UInt64
  let host: String?
  let access: String?
  let players: Int?
  let maxPlayers: Int?
}
struct Response: Decodable {
  let activity: [Activity]?
  let error, title, id, link, path, session: String?
  let games: [Listing]?
  let manifest: Manifest?
  let peerBlocks: Int?
}

func takeString(_ p: UnsafeMutablePointer<CChar>) -> String {
  defer { iris_string_free(p) }
  return String(cString: p)
}

final class Library: ObservableObject {
  static let store: URL = {
    if let test = ProcessInfo.processInfo.environment["IRIS_GAMES_TEST_HOME"] {
      return URL(fileURLWithPath: test)
    }
    return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("Iris Games")
  }()
  static let folder = store.appendingPathComponent("Library")
  static let index = store.appendingPathComponent("library.json")
  static let worker = DispatchQueue(label: "to.iris.games.library", qos: .userInitiated)
  static let importer = DispatchQueue(label: "to.iris.games.import", qos: .userInitiated)
  @Published var query = ""
  @Published var section = ""
  @Published var showingStore = false
  func showActivity(_ filter: String) {
    showingStore = false
    section = filter
    if page?.activity == nil { load("#/activity") }
  }
  func openStore() {
    if showingStore && busy != nil { return }
    section = ""
    showingStore = true
    load("")
  }
  @Published var games: [Game] = []
  @Published var page: Response?
  @Published var busy: String?
  @Published var error: String?
  @Published var join: (Game, String)?
  @Published var active: Game?
  @Published var selected = 0
  var onPlay: ((Game, String) -> Void)?
  private var requestID = UUID()
  private var openingFolder = false
  private var importing = false

  init() {
    for name in ["star-catch"] {
      let folder = Bundle.main.resourceURL!.appendingPathComponent(name).path
      if let result = try? Self.request("inspect", folder), let id = result.id,
        let info = result.manifest
      {
        games.append(Game(id: id, manifest: info, link: result.link, builtin: name))
      }
    }
    if let data = try? Data(contentsOf: Self.index),
      let saved = try? JSONDecoder().decode([Game].self, from: data)
    {
      for game in saved
      where game.builtin == nil && game.id.count == 64 && game.id.allSatisfy(\.isHexDigit) {
        if !games.contains(where: { $0.id == game.id }) { games.append(game) }
      }
    }
  }

  static func request(_ action: String, _ input: String) throws -> Response {
    let json = takeString(iris_request(action, input, folder.path))
    return try JSONDecoder().decode(Response.self, from: Data(json.utf8))
  }
  var filtered: [Game] {
    let s = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return s.isEmpty
      ? games : games.filter { $0.manifest.title.localizedCaseInsensitiveContains(s) }
  }
  var listings: [Listing] {
    let all = page?.games ?? []
    return query.isEmpty
      ? all
      : all.filter {
        $0.title.localizedCaseInsensitiveContains(query)
          || $0.publisher.localizedCaseInsensitiveContains(query)
      }
  }
  func home() {
    requestID = UUID()
    showingStore = false
    page = nil
    busy = nil
    error = nil
    query = ""
    selected = 0
  }
  func play(_ game: Game, mode: String = "") {
    guard active == nil else { return }
    active = game
    onPlay?(game, mode)
  }
  func search() {
    let input = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if input.range(
      of:
        #"^(?:https://)?games\.iris\.to/#watch=[0-9a-f]{64}\.0[23][0-9a-f]{64}(?:\.[0-9a-f]{64})?$"#,
      options: .regularExpression) != nil,
      let url = URL(string: input.hasPrefix("https://") ? input : "https://" + input)
    {
      NSWorkspace.shared.open(url)
    } else if [
      "npub1", "nhash1", "#/", "games.iris.to/", "https://games.iris.to/", "iris-games://open/",
    ].contains(where: input.hasPrefix) {
      load(input)
    } else if page != nil {
      if let row = listings.first { load(row.path + "/play", label: "Loading \(row.title)…") }
    } else if let game = filtered.first {
      play(game)
    }
  }
  func localInvite(_ game: Game) {
    let prompt = NSAlert()
    prompt.messageText = "Join " + game.manifest.title
    prompt.informativeText = "Paste an invite link or room code from another player."
    let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
    field.placeholderString = game.manifest.netMode == "host" ? "Invite link or #join=…" : "World link or #world=…"
    prompt.accessoryView = field
    prompt.window.initialFirstResponder = field
    prompt.addButton(withTitle: "Continue")
    prompt.addButton(withTitle: "Cancel")
    guard prompt.runModal() == .alertFirstButtonReturn else { return }
    let raw = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    switch parseInvite(raw, currentLink: game.canonicalLink ?? game.link) {
    case .token(let token, let sameGame):
      if sameGame {
        join = (game, token)
      } else {
        load(raw)
      }
    case .failure(let message):
      error = message
    }
  }
  private static func executableAvailable() -> Bool {
    var path = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
    let length = proc_pidpath(getpid(), &path, UInt32(path.count))
    return length > 0 && FileManager.default.fileExists(atPath: String(cString: path))
  }
  func openFolder(in window: NSWindow) {
    guard active == nil, !openingFolder, !importing, window.attachedSheet == nil else { return }
    // ViewBridge's openAndSavePanelService validates the running executable via
    // proc_pidpath/SecCode. If the app bundle was replaced or removed while running,
    // NSOpenPanel silently fails and subsequent clicks stall for 10s each under launchd
    // XPC throttling.
    guard Self.executableAvailable() else {
      error =
        "Iris Games was updated or moved while running. Quit and reopen Iris Games to add a folder."
      return
    }
    if window.isMiniaturized { window.deminiaturize(nil) }
    openingFolder = true
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.prompt = "Add Game"
    panel.message = "Choose a game folder containing game.json."
    panel.beginSheetModal(for: window) { [weak self] response in
      guard let self else { return }
      self.openingFolder = false
      if response == .OK, let url = panel.url { self.load(url.path, action: "import") }
    }
    if window.attachedSheet == nil {
      openingFolder = false
      error = "Could not open the folder picker. Quit and reopen Iris Games and try again."
    }
  }
  func load(_ input: String, action: String = "resolve", label: String? = nil) {
    guard active == nil, action != "import" || !importing,
      input.utf8.count <= (action == "import" ? 4096 : 1024),
      !input.utf8.contains(0)
    else {
      error = "Invalid or busy. Please try again."
      return
    }
    if action == "resolve" && input != "#/activity" {
      showingStore = input.isEmpty || (page?.activity == nil && showingStore)
    } else if input == "#/activity" {
      showingStore = false
    }
    if action == "import" { importing = true }
    query = ""
    selected = 0
    error = nil
    let request = UUID()
    requestID = request
    busy =
      label
      ?? (action == "import"
        ? "Checking game…" : (input.isEmpty ? "Finding games…" : "Opening link…"))
    let queue = action == "import" ? Self.importer : Self.worker
    queue.async { [weak self] in
      guard
        DispatchQueue.main.sync(execute: {
          guard let self else { return false }
          if self.requestID == request { return true }
          if action == "import" { self.importing = false }
          return false
        })
      else { return }
      let result = try? Self.request(action, input)
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        if action == "import" { self.importing = false }
        guard self.requestID == request else { return }
        self.busy = nil
        guard let result else {
          if action == "import", self.page == nil { self.showingStore = false }
          self.error = "Unable to open the game."
          return
        }
        if let message = result.error {
          if action == "import", self.page == nil { self.showingStore = false }
          self.error = message
          return
        }
        guard let id = result.id, let info = result.manifest else {
          self.page = result
          self.showingStore = result.activity == nil
          return
        }
        let game = Game(id: id, manifest: info, link: result.link, builtin: nil)
        if !self.games.contains(where: { $0.id == id && $0.builtin != nil }) {
          self.games.removeAll { $0.id == id }
          self.games.insert(game, at: 0)
          do {
            try JSONEncoder().encode(self.games.filter { $0.builtin == nil })
              .write(to: Self.index, options: .atomic)
          } catch {
            self.error = "Could not save your library."
            return
          }
        }
        self.showingStore = false
        self.page = nil
        if let invite = result.session {
          if invite.hasPrefix("#save=") {
            self.error = "Open shared saves in the browser."
            return
          }
          self.join = (game, invite)
        } else {
          self.play(game)
        }
      }
    }
  }
}
