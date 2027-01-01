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
  // Only a Store address follows releases. Imports, built-ins and pins
  // keep their own Library rows even if their titles match a Store game.
  var storeLink: String? {
    guard builtin == nil, let link, !link.contains("?version="),
      let url = canonicalLink, url.hasPrefix("https://games.iris.to/npub1"),
      url.hasSuffix("/play")
    else { return nil }
    return url
  }
}
struct ListingUpdate: Equatable {
  let path: String
  let removed: Bool
  let title: String
  let objective: String
  let version: String
  let updatedAt: UInt64
}
struct Listing: Decodable, Identifiable {
  let title, objective, publisher, path, version: String
  let updatedAt: UInt64?
  let coverImage: NSImage?
  let images: [String]
  var id: String { path }
  enum CodingKeys: String, CodingKey { case title, objective, publisher, path, version, updatedAt, cover, images }
  init(
    title: String, objective: String, publisher: String, path: String, version: String,
    updatedAt: UInt64?, coverImage: NSImage?, images: [String] = []
  ) {
    self.title = title
    self.objective = objective
    self.publisher = publisher
    self.path = path
    self.version = version
    self.updatedAt = updatedAt
    self.coverImage = coverImage
    self.images = images
  }
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    title = try c.decode(String.self, forKey: .title)
    objective = try c.decode(String.self, forKey: .objective)
    publisher = try c.decode(String.self, forKey: .publisher)
    path = try c.decode(String.self, forKey: .path)
    version = try c.decode(String.self, forKey: .version)
    updatedAt = try c.decodeIfPresent(UInt64.self, forKey: .updatedAt)
    images = try c.decodeIfPresent([String].self, forKey: .images) ?? []
    coverImage = try c.decodeIfPresent(Data.self, forKey: .cover).flatMap(NSImage.init(data:))
  }

  func applying(_ update: ListingUpdate) -> Listing {
    Listing(
      title: update.title.isEmpty ? title : update.title,
      objective: update.objective,
      publisher: publisher,
      path: path,
      version: update.version.isEmpty ? version : update.version,
      updatedAt: update.updatedAt > 0 ? update.updatedAt : updatedAt,
      coverImage: coverImage, images: images
    )
  }

  var updatedLabel: String? {
    guard let updatedAt, updatedAt > 0 else { return nil }
    return Self.formatUpdated(updatedAt)
  }

  var updatedTooltip: String? {
    guard let updatedAt, updatedAt > 0 else { return nil }
    let date = Date(timeIntervalSince1970: TimeInterval(updatedAt))
    return "Last updated " + DateFormatter.localizedString(from: date, dateStyle: .medium, timeStyle: .short)
  }

  static func formatUpdated(_ unixSec: UInt64, now: Date = Date()) -> String {
    let nowSec = Int64(now.timeIntervalSince1970)
    let delta = nowSec - Int64(unixSec)
    if delta >= -300 && delta < 60 { return "Updated just now" }
    if delta >= 60 && delta < 3600 { return "Updated \(delta / 60)m ago" }
    if delta >= 3600 && delta < 86_400 { return "Updated \(delta / 3600)h ago" }
    if delta >= 86_400 && delta < 86_400 * 14 { return "Updated \(delta / 86_400)d ago" }
    let date = Date(timeIntervalSince1970: TimeInterval(unixSec))
    let sameYear =
      Calendar.current.component(.year, from: date)
      == Calendar.current.component(.year, from: now)
    let fmt = DateFormatter()
    fmt.setLocalizedDateFormatFromTemplate(sameYear ? "MMMd" : "yMMMd")
    return "Updated " + fmt.string(from: date)
  }
}
struct Activity: Decodable {
  let title, kind, detail: String
  let url: String?
  let expires: UInt64
  let host: String?
  let hostPubkey: String?
  let hostAvatar: String?
  let hostBadge: String?
  let access: String?
  let players: Int?
  let maxPlayers: Int?
}
struct Response: Decodable {
  let activity: [Activity]?
  let error, title, id, link, path, session: String?
  let games: [Listing]?
  let featured: [Int]?
  let manifest: Manifest?
  let peerBlocks: Int?

  init(
    activity: [Activity]? = nil,
    error: String? = nil,
    title: String? = nil,
    id: String? = nil,
    link: String? = nil,
    path: String? = nil,
    session: String? = nil,
    games: [Listing]? = nil,
    featured: [Int]? = nil,
    manifest: Manifest? = nil,
    peerBlocks: Int? = nil
  ) {
    self.activity = activity
    self.error = error
    self.title = title
    self.id = id
    self.link = link
    self.path = path
    self.session = session
    self.games = games
    self.featured = featured
    self.manifest = manifest
    self.peerBlocks = peerBlocks
  }
}

struct NavEntry: Identifiable {
  let id: UUID
  var showingStore: Bool
  var section: String
  var page: Response?
  var query: String
  var selected: Int
  var scrollY: CGFloat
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
  @Published private(set) var currentEntryID = UUID()
  @Published private(set) var scrollToTopTick = 0
  @Published private(set) var canGoBack = false
  @Published private(set) var canGoForward = false
  @Published var games: [Game] = []
  @Published var page: Response?
  @Published private(set) var cachedStore: Response?
  @Published private(set) var refreshingStore = false
  @Published var busy: String?
  @Published var error: String?
  @Published var join: (Game, String)?
  @Published var active: Game? {
    didSet { syncListingWatch() }
  }
  @Published var hasDockedGame = false
  @Published var selected = 0
  @Published private(set) var selectionScrollTick = 0
  var onPlay: ((Game, String) -> Void)?
  var readScrollY: (() -> CGFloat)?
  private var requestID = UUID()
  private var openingFolder = false
  private var importing = false
  private var history: [NavEntry] = []
  private var historyIndex = -1
  private(set) var cachedActivity: Response?
  private var cachedPages: [String: Response] = [:]
  private var cachedListingSessions: [String: [Activity]] = [:]
  private var listingRefreshGeneration = 0
  private var storeRefreshGeneration = 0
  private var publisherRefreshGeneration = 0
  private static let listingRefresher = DispatchQueue(
    label: "to.iris.games.listing-refresh", qos: .utility)
  private static let storeRefresher = DispatchQueue(
    label: "to.iris.games.store-refresh", qos: .utility)
  private let maxHistory = 40

  private func syncListingWatch() {
    listingRefreshGeneration &+= 1
    guard active == nil, busy == nil, let page, page.activity == nil,
      let path = page.path, path.contains("/"),
      ProcessInfo.processInfo.environment["IRIS_GAMES_TEST_HOME"] == nil
    else {
      return
    }
    let gen = listingRefreshGeneration
    Self.listingRefresher.async { [weak self] in
      guard let fresh = try? Self.request("resolve", path), fresh.error == nil else { return }
      DispatchQueue.main.async { [weak self] in
        guard let self, self.listingRefreshGeneration == gen else { return }
        if let updated = fresh.games?.first(where: { $0.path == path }) {
          self.applyListing(updated)
        } else if fresh.games?.isEmpty == true {
          self.applyListingUpdate(
            ListingUpdate(
              path: path, removed: true, title: "", objective: "", version: "", updatedAt: 0))
        }
      }
    }
  }

  private static func updatingResponse(_ response: Response, with fresh: Listing) -> Response? {
    guard let games = response.games else { return nil }
    var changed = false
    var nextGames: [Listing] = []
    nextGames.reserveCapacity(games.count)
    for item in games {
      if item.path == fresh.path {
        let newer =
          (fresh.updatedAt ?? 0) > (item.updatedAt ?? 0)
          || ((fresh.updatedAt ?? 0) == (item.updatedAt ?? 0)
            && (fresh.version != item.version || fresh.title != item.title
              || fresh.objective != item.objective || fresh.images != item.images))
        if newer {
          changed = true
          nextGames.append(
            Listing(
              title: fresh.title,
              objective: fresh.objective,
              publisher: fresh.publisher.isEmpty ? item.publisher : fresh.publisher,
              path: fresh.path,
              version: fresh.version,
              updatedAt: fresh.updatedAt ?? item.updatedAt,
              coverImage: fresh.coverImage ?? (fresh.images.first == item.images.first ? item.coverImage : nil),
              images: fresh.images
            ))
        } else {
          nextGames.append(item)
        }
      } else {
        nextGames.append(item)
      }
    }
    guard changed else { return nil }
    let nextTitle = response.path == fresh.path ? fresh.title : response.title
    return Response(
      activity: response.activity,
      error: response.error,
      title: nextTitle,
      id: response.id,
      link: response.link,
      path: response.path,
      session: response.session,
      games: nextGames,
      featured: response.featured,
      manifest: response.manifest,
      peerBlocks: response.peerBlocks
    )
  }

  func applyListing(_ fresh: Listing) {
    if let store = cachedStore, let updated = Self.updatingResponse(store, with: fresh) {
      cachedStore = updated
    }
    if let cached = cachedPages[fresh.path] {
      if let updated = Self.updatingResponse(cached, with: fresh) {
        cachedPages[fresh.path] = updated
      }
    } else {
      cachedPages[fresh.path] = Response(title: fresh.title, path: fresh.path, games: [fresh])
    }
    for (key, cached) in cachedPages where key != fresh.path {
      if let updated = Self.updatingResponse(cached, with: fresh) {
        cachedPages[key] = updated
      }
    }
    for idx in history.indices {
      if let entryPage = history[idx].page,
        let updated = Self.updatingResponse(entryPage, with: fresh)
      {
        history[idx].page = updated
      }
    }
    if let currentPage = page, let updated = Self.updatingResponse(currentPage, with: fresh) {
      page = updated
    }
  }

  private static func updatingResponse(_ response: Response, with update: ListingUpdate) -> Response? {
    guard let games = response.games else { return nil }
    var changed = false
    var nextGames: [Listing] = []
    nextGames.reserveCapacity(games.count)
    for item in games {
      if item.path == update.path {
        changed = true
        if !update.removed {
          nextGames.append(item.applying(update))
        }
      } else {
        nextGames.append(item)
      }
    }
    guard changed else { return nil }
    let nextTitle: String? =
      if response.path == update.path, !update.removed, !update.title.isEmpty {
        update.title
      } else {
        response.title
      }
    let nextFeatured: [Int]? = update.removed ? nil : response.featured
    return Response(
      activity: response.activity,
      error: response.error,
      title: nextTitle,
      id: response.id,
      link: response.link,
      path: response.path,
      session: response.session,
      games: nextGames,
      featured: nextFeatured,
      manifest: response.manifest,
      peerBlocks: response.peerBlocks
    )
  }

  func applyListingUpdate(_ update: ListingUpdate) {
    if let store = cachedStore, let updated = Self.updatingResponse(store, with: update) {
      cachedStore = updated
    }
    if update.removed {
      cachedPages.removeValue(forKey: update.path)
    } else if let cached = cachedPages[update.path],
      let updated = Self.updatingResponse(cached, with: update)
    {
      cachedPages[update.path] = updated
    }
    for (key, cached) in cachedPages where key != update.path {
      if let updated = Self.updatingResponse(cached, with: update) {
        cachedPages[key] = updated
      }
    }
    for idx in history.indices {
      if let entryPage = history[idx].page,
        let updated = Self.updatingResponse(entryPage, with: update)
      {
        history[idx].page = updated
      }
    }
    if let currentPage = page, let updated = Self.updatingResponse(currentPage, with: update) {
      page = updated
    }
  }

  func installResolvedGame(id: String, manifest: Manifest, link: String?) -> Game? {
    let game = Game(id: id, manifest: manifest, link: link, builtin: nil)
    if !games.contains(where: { $0.id == id && $0.builtin != nil }) {
      games.removeAll { $0.id == id }
      games.insert(game, at: 0)
      do {
        try JSONEncoder().encode(games.filter { $0.builtin == nil })
          .write(to: Self.index, options: .atomic)
      } catch {
        self.error = "Could not save your library."
        return nil
      }
    }
    return game
  }

  func moveSelection(_ delta: Int, count: Int) {
    guard count > 0 else { return }
    selected = min(max(0, selected + delta), count - 1)
    selectionScrollTick &+= 1
  }

  func cachedSessions(for path: String, title: String) -> (items: [Activity], fetched: Bool) {
    if let exact = cachedListingSessions[path] {
      return (exact, true)
    }
    if let activity = cachedActivity?.activity {
      let now = UInt64(Date().timeIntervalSince1970)
      let open = activity.filter { item in
        item.kind == "session" && item.expires > now
          && (item.url?.hasPrefix("https://games.iris.to/") == true)
          && (item.title.caseInsensitiveCompare(title) == .orderedSame
            || item.url?.contains(path) == true)
      }
      return (open, false)
    }
    return ([], false)
  }

  func cacheSessions(_ items: [Activity], for path: String) {
    if cachedListingSessions.count >= 40, cachedListingSessions[path] == nil,
      let first = cachedListingSessions.keys.first
    {
      cachedListingSessions.removeValue(forKey: first)
    }
    cachedListingSessions[path] = items
  }

  private static func mergingCachedCovers(from existing: Response?, into fresh: Response) -> Response {
    guard let prevGames = existing?.games, let freshGames = fresh.games, !prevGames.isEmpty else {
      return fresh
    }
    var byPath: [String: Listing] = [:]
    for item in prevGames { byPath[item.path] = item }
    let merged = freshGames.map { item -> Listing in
      if item.coverImage != nil { return item }
      guard let prev = byPath[item.path], let prevCover = prev.coverImage,
        prev.images.first == item.images.first
      else { return item }
      return Listing(
        title: item.title, objective: item.objective, publisher: item.publisher,
        path: item.path, version: item.version, updatedAt: item.updatedAt,
        coverImage: prevCover, images: item.images)
    }
    return Response(
      activity: fresh.activity, error: fresh.error, title: fresh.title, id: fresh.id,
      link: fresh.link, path: fresh.path, session: fresh.session, games: merged,
      featured: fresh.featured, manifest: fresh.manifest, peerBlocks: fresh.peerBlocks)
  }

  private func applyRefreshedStore(_ fresh: Response) {
    guard let freshGames = fresh.games, !freshGames.isEmpty else { return }
    let merged = Self.mergingCachedCovers(from: cachedStore, into: fresh)
    cachedStore = merged
    for idx in history.indices {
      if history[idx].showingStore && history[idx].page?.activity == nil
        && (history[idx].page?.path ?? "").isEmpty
      {
        history[idx].page = merged
      }
    }
    if showingStore && page?.activity == nil && (page?.path ?? "").isEmpty {
      page = merged
      syncListingWatch()
    }
    for item in freshGames {
      if cachedPages[item.path] != nil || page?.path == item.path {
        applyListing(item)
      }
    }
  }

  private func refreshStoreInBackground() {
    guard ProcessInfo.processInfo.environment["IRIS_GAMES_TEST_HOME"] == nil else { return }
    storeRefreshGeneration &+= 1
    let gen = storeRefreshGeneration
    refreshingStore = true
    Self.storeRefresher.async { [weak self] in
      let fresh = try? Self.request("resolve", "")
      DispatchQueue.main.async { [weak self] in
        guard let self, self.storeRefreshGeneration == gen else { return }
        self.refreshingStore = false
        if let fresh, fresh.error == nil {
          self.applyRefreshedStore(fresh)
        }
      }
    }
  }

  private func refreshPublisherInBackground(_ npub: String) {
    guard ProcessInfo.processInfo.environment["IRIS_GAMES_TEST_HOME"] == nil else { return }
    publisherRefreshGeneration &+= 1
    let gen = publisherRefreshGeneration
    Self.storeRefresher.async { [weak self] in
      guard let fresh = try? Self.request("resolve", npub), fresh.error == nil,
        let freshGames = fresh.games, !freshGames.isEmpty
      else { return }
      DispatchQueue.main.async { [weak self] in
        guard let self, self.publisherRefreshGeneration == gen else { return }
        let merged = Self.mergingCachedCovers(from: self.cachedPages[npub], into: fresh)
        self.cachedPages[npub] = merged
        for idx in self.history.indices where self.history[idx].page?.path == npub {
          self.history[idx].page = merged
        }
        if self.page?.path == npub {
          self.page = merged
        }
        for item in freshGames {
          if self.cachedPages[item.path] != nil || self.page?.path == item.path {
            self.applyListing(item)
          }
        }
      }
    }
  }

  func openPublisher(_ npub: String, name: String) {
    guard active == nil else { return }
    if let cached = cachedPages[npub] {
      requestID = UUID()
      busy = nil
      error = nil
      pushEntry(showingStore: true, section: "", page: cached)
      return
    }
    if let disk = try? Self.request("resolve-cached", npub), disk.error == nil,
      let items = disk.games, !items.isEmpty
    {
      requestID = UUID()
      busy = nil
      error = nil
      cachedPages[npub] = disk
      pushEntry(showingStore: true, section: "", page: disk)
      refreshPublisherInBackground(npub)
      return
    }
    load(npub, label: "Loading \(name)…")
  }

  var currentScrollY: CGFloat {
    guard historyIndex >= 0 && historyIndex < history.count else { return 0 }
    return history[historyIndex].scrollY
  }

  func updateScrollY(_ y: CGFloat) {
    guard historyIndex >= 0 && historyIndex < history.count else { return }
    history[historyIndex].scrollY = max(0, y)
  }

  private func syncHistoryFlags() {
    canGoBack = historyIndex > 0
    canGoForward = historyIndex >= 0 && historyIndex + 1 < history.count
  }

  private func saveCurrentEntry() {
    guard historyIndex >= 0 && historyIndex < history.count else { return }
    history[historyIndex].showingStore = showingStore
    history[historyIndex].section = section
    history[historyIndex].page = page
    history[historyIndex].query = query
    history[historyIndex].selected = selected
    if let liveY = readScrollY?() {
      history[historyIndex].scrollY = max(0, liveY)
    }
  }

  private func isSameDestination(
    _ entry: NavEntry, showingStore: Bool, section: String, page: Response?
  ) -> Bool {
    if entry.showingStore != showingStore || entry.section != section { return false }
    if (entry.page?.activity != nil) != (page?.activity != nil) { return false }
    return (entry.page?.path ?? "") == (page?.path ?? "")
      && (entry.page?.title ?? "") == (page?.title ?? "")
  }

  var isStoreRoot: Bool {
    showingStore && busy == nil && page != nil && page?.activity == nil
      && (page?.path ?? "").isEmpty
  }

  var storeFeaturedListings: [Listing] {
    guard isStoreRoot, query.isEmpty,
      let all = cachedStore?.games,
      let indices = cachedStore?.featured
    else { return [] }
    var seen = Set<Int>()
    var out: [Listing] = []
    for idx in indices where idx >= 0 && idx < all.count && seen.insert(idx).inserted {
      out.append(all[idx])
    }
    return out
  }

  var storeListings: [Listing] {
    let all = cachedStore?.games ?? []
    let term = isStoreRoot ? query : (history.last(where: {
      $0.showingStore && $0.page?.activity == nil && ($0.page?.path ?? "").isEmpty
    })?.query ?? "")
    return term.isEmpty
      ? all
      : all.filter {
        $0.title.localizedCaseInsensitiveContains(term)
          || $0.publisher.localizedCaseInsensitiveContains(term)
      }
  }

  private func pushEntry(
    showingStore: Bool, section: String, page: Response?, query: String = "", selected: Int = 0,
    scrollToTop: Bool = false
  ) {
    saveCurrentEntry()
    if historyIndex >= 0 && historyIndex < history.count,
      isSameDestination(
        history[historyIndex], showingStore: showingStore, section: section, page: page)
    {
      self.showingStore = showingStore
      self.section = section
      self.page = page
      self.query = query
      self.selected = selected
      history[historyIndex].page = page
      history[historyIndex].query = query
      history[historyIndex].selected = selected
      if scrollToTop {
        history[historyIndex].scrollY = 0
        self.currentEntryID = UUID()
        self.scrollToTopTick &+= 1
      }
      syncHistoryFlags()
      syncListingWatch()
      return
    }
    if historyIndex >= 0 && historyIndex + 1 < history.count {
      history.removeSubrange((historyIndex + 1)...)
    }
    let entry = NavEntry(
      id: UUID(), showingStore: showingStore, section: section, page: page, query: query,
      selected: selected, scrollY: 0)
    history.append(entry)
    if history.count > maxHistory {
      history.removeFirst(history.count - maxHistory)
    }
    historyIndex = history.count - 1
    self.showingStore = showingStore
    self.section = section
    self.page = page
    self.query = query
    self.selected = selected
    self.currentEntryID = entry.id
    syncHistoryFlags()
    syncListingWatch()
  }

  private func applyHistoryEntry(at index: Int) {
    guard index >= 0 && index < history.count else { return }
    requestID = UUID()
    busy = nil
    error = nil
    saveCurrentEntry()
    historyIndex = index
    let entry = history[index]
    showingStore = entry.showingStore
    section = entry.section
    page = entry.page
    query = entry.query
    selected = entry.selected
    currentEntryID = entry.id
    syncHistoryFlags()
    syncListingWatch()
  }

  func goBack() {
    guard active == nil, canGoBack else { return }
    applyHistoryEntry(at: historyIndex - 1)
  }

  func goForward() {
    guard active == nil, canGoForward else { return }
    applyHistoryEntry(at: historyIndex + 1)
  }

  func openListing(_ game: Listing) {
    guard active == nil else { return }
    requestID = UUID()
    busy = nil
    error = nil
    let candidates = [
      game,
      cachedStore?.games?.first(where: { $0.path == game.path }),
      cachedPages[game.path]?.games?.first(where: { $0.path == game.path }),
    ].compactMap { $0 }
    let freshest = candidates.max(by: { ($0.updatedAt ?? 0) < ($1.updatedAt ?? 0) }) ?? game
    let detail = Response(title: freshest.title, path: freshest.path, games: [freshest])
    pushEntry(showingStore: true, section: "", page: detail)
  }

  func showActivity(_ filter: String, refresh: Bool = false) {
    guard active == nil else { return }
    if refresh { cachedListingSessions.removeAll() }
    if !refresh, let cached = cachedActivity {
      pushEntry(showingStore: false, section: filter, page: cached)
      return
    }
    saveCurrentEntry()
    showingStore = false
    section = filter
    load("#/activity", replaceCurrent: refresh && page?.activity != nil)
  }

  func seedStoreForSelfTest(_ store: Response) {
    cachedStore = store
    pushEntry(showingStore: true, section: "", page: store)
  }

  func openStore(refresh: Bool = false, scrollToTop: Bool = false) {
    guard active == nil else { return }
    if showingStore && busy != nil && !refresh { return }
    if !refresh, let cached = cachedStore {
      pushEntry(showingStore: true, section: "", page: cached, scrollToTop: scrollToTop)
      return
    }
    if !refresh, let disk = try? Self.request("resolve-cached", ""), disk.error == nil,
      let items = disk.games, !items.isEmpty
    {
      requestID = UUID()
      busy = nil
      error = nil
      cachedStore = disk
      pushEntry(showingStore: true, section: "", page: disk, scrollToTop: scrollToTop)
      refreshStoreInBackground()
      return
    }
    if refresh, let cached = cachedStore {
      if !isStoreRoot {
        pushEntry(showingStore: true, section: "", page: cached, scrollToTop: scrollToTop)
      }
      refreshStoreInBackground()
      return
    }
    saveCurrentEntry()
    section = ""
    showingStore = true
    load("", replaceCurrent: refresh && showingStore && (page?.path ?? "").isEmpty && page?.activity == nil)
  }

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
    // Installations are newest first. Keep the older records for saved
    // sessions, but show one shortcut per publisher and game.
    var seen = Set<String>()
    return games.filter { game in
      if let link = game.storeLink, !seen.insert(link).inserted { return false }
      return s.isEmpty || game.manifest.title.localizedCaseInsensitiveContains(s)
    }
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
    busy = nil
    error = nil
    pushEntry(showingStore: false, section: "", page: nil)
  }
  func play(_ game: Game, mode: String = "") {
    guard active == nil else { return }
    active = game
    onPlay?(game, mode)
  }
  func playFromLibrary(_ game: Game, mode: String = "") {
    guard game.storeLink != nil else { return play(game, mode: mode) }
    load(game.id, action: "library-play", label: "Opening \(game.manifest.title)…",
      installed: game, mode: mode)
  }
  func search() {
    let input = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if input.range(
      of:
        #"^(?:https://)?games\.iris\.to/#watch=[0-9a-f]{64}\.(?:0[23][0-9a-f]{64}(?:\.[0-9a-f]{64})?|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$"#,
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
      playFromLibrary(game)
    }
  }
  func openSession(_ link: String) {
    guard active == nil else { return }
    // Activity links identify a store game by publisher and name. Prefer
    // the most recently installed matching copy, even with no store access.
    if let fragment = link.firstIndex(of: "#"), link[fragment...].hasPrefix("#join="),
      let game = games.first(where: {
        $0.manifest.multiplayer
          && $0.canonicalLink == String(link[..<fragment])
      }),
      case .token(let token, sameGame: true) = parseInvite(link, currentLink: game.canonicalLink)
    {
      join = (game, token)
    } else {
      load(link)
    }
  }

  func localInvite(_ game: Game) {
    let prompt = NSAlert()
    prompt.messageText = "Join " + game.manifest.title
    prompt.informativeText = "Paste an invite link or room code from another player."
    let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
    field.placeholderString = "Invite link, world link, or room code"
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
  func load(
    _ input: String, action: String = "resolve", label: String? = nil,
    replaceCurrent: Bool = false, installed: Game? = nil, mode: String = ""
  ) {
    guard active == nil, action != "import" || !importing,
      input.utf8.count <= (action == "import" ? 4096 : 1024),
      !input.utf8.contains(0)
    else {
      error = "Invalid or busy. Please try again."
      return
    }
    let prevShowingStore = showingStore
    let prevSection = section
    let prevPage = page
    saveCurrentEntry()
    if action == "resolve" && input != "#/activity" {
      showingStore = input.isEmpty || (page?.activity == nil && showingStore)
    } else if input == "#/activity" {
      showingStore = false
    }
    if action == "import" { importing = true }
    let targetSection = input == "#/activity" ? section : ""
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
          self.showingStore = prevShowingStore
          self.section = prevSection
          self.page = prevPage
          self.error = "Unable to open the game."
          return
        }
        if let message = result.error {
          self.showingStore = prevShowingStore
          self.section = prevSection
          self.page = prevPage
          self.error = message
          return
        }
        if let installed, result.id == nil {
          self.play(installed, mode: mode)
          return
        }
        guard let id = result.id, let info = result.manifest else {
          if result.activity != nil {
            self.cachedActivity = result
          } else if input.isEmpty && (result.path ?? "").isEmpty {
            self.cachedStore = result
          } else if !input.isEmpty && !input.hasSuffix("/play") {
            if self.cachedPages.count >= 40, self.cachedPages[input] == nil,
              let first = self.cachedPages.keys.first
            {
              self.cachedPages.removeValue(forKey: first)
            }
            self.cachedPages[input] = result
          }
          let nextStore = result.activity == nil
          if replaceCurrent && self.historyIndex >= 0 && self.historyIndex < self.history.count {
            self.showingStore = nextStore
            self.section = targetSection
            self.page = result
            self.saveCurrentEntry()
            self.syncHistoryFlags()
            self.syncListingWatch()
          } else {
            self.pushEntry(showingStore: nextStore, section: targetSection, page: result)
          }
          return
        }
        guard let game = self.installResolvedGame(id: id, manifest: info, link: result.link)
        else { return }
        if action == "import" {
          self.pushEntry(showingStore: false, section: "", page: nil)
        } else {
          self.showingStore = prevShowingStore
          self.section = prevSection
          self.page = prevPage
        }
        if let invite = result.session {
          if invite.hasPrefix("#save=") {
            self.error = "Open shared saves in the browser."
            return
          }
          self.join = (game, invite)
        } else {
          self.play(game, mode: mode)
        }
      }
    }
  }
}
