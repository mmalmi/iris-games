import AppKit
import SwiftUI

private let lime = Color(red: 0.84, green: 1.0, blue: 0.47)
private let night = Color(red: 0.045, green: 0.049, blue: 0.104)

struct SessionHost: View {
  let item: Activity

  var body: some View {
    let name = item.host ?? item.title
    HStack(spacing: 7) {
      Group {
        if let encoded = item.hostAvatar, let data = Data(base64Encoded: encoded),
          let image = NSImage(data: data)
        {
          Image(nsImage: image).resizable()
        } else {
          Text(String(name.prefix(1)).uppercased())
            .font(.caption.bold()).foregroundStyle(lime)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(lime.opacity(0.16), in: Circle())
        }
      }
      .frame(width: 22, height: 22)
      .accessibilityHidden(true)
      .overlay(alignment: .topTrailing) {
        if let badge = item.hostBadge {
          Image(systemName: "checkmark.circle.fill")
            .font(.system(size: 11, weight: .bold))
            .symbolRenderingMode(.palette).foregroundStyle(.white, Color.blue)
            .offset(x: 3, y: -2)
            .accessibilityLabel(badge).help(badge)
        }
      }
      Text(name).font(.callout.weight(.semibold)).lineLimit(1)
    }
  }
}

private struct StoreScrollResetBridge: NSViewRepresentable {
  let resetTick: Int

  final class Coordinator {
    var lastTick: Int
    weak var scrollView: NSScrollView?
    init(tick: Int) { self.lastTick = tick }

    func locateScrollView(from view: NSView) -> NSScrollView? {
      if let sv = view.enclosingScrollView { return sv }
      var cur: NSView? = view
      while let parent = cur?.superview {
        if let sv = parent as? NSScrollView { return sv }
        cur = parent
      }
      return nil
    }

    func scrollToTop(from view: NSView) {
      if scrollView == nil { scrollView = locateScrollView(from: view) }
      guard let sv = scrollView else { return }
      sv.contentView.scroll(to: .zero)
      sv.reflectScrolledClipView(sv.contentView)
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator(tick: resetTick) }
  func makeNSView(context: Context) -> NSView { NSView(frame: .zero) }
  func updateNSView(_ nsView: NSView, context: Context) {
    if context.coordinator.lastTick != resetTick {
      context.coordinator.lastTick = resetTick
      DispatchQueue.main.async {
        context.coordinator.scrollToTop(from: nsView)
      }
    }
  }
}

private struct ScrollPositionBridge: NSViewRepresentable {
  let entryID: UUID
  let targetY: () -> CGFloat
  let bindReader: ((() -> CGFloat)?) -> Void

  final class ProbeView: NSView {
    var onAttach: ((NSView) -> Void)?
    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      if window != nil { onAttach?(self) }
    }
  }

  final class Coordinator: NSObject {
    var entryID: UUID
    weak var scrollView: NSScrollView?
    weak var observedDoc: NSView?
    private var pendingTarget: CGFloat?

    init(entryID: UUID) {
      self.entryID = entryID
    }

    private func locateScrollView(from view: NSView) -> NSScrollView? {
      if let sv = view.enclosingScrollView { return sv }
      var cur: NSView? = view
      while let parent = cur?.superview {
        if let sv = parent as? NSScrollView { return sv }
        cur = parent
      }
      return nil
    }

    func currentY() -> CGFloat {
      guard let sv = scrollView else { return 0 }
      return max(0, sv.contentView.bounds.origin.y)
    }

    private func observeDocument(of sv: NSScrollView) {
      guard let doc = sv.documentView, doc !== observedDoc else { return }
      if let prev = observedDoc {
        NotificationCenter.default.removeObserver(
          self, name: NSView.frameDidChangeNotification, object: prev)
      }
      observedDoc = doc
      doc.postsFrameChangedNotifications = true
      NotificationCenter.default.addObserver(
        self, selector: #selector(documentFrameDidChange),
        name: NSView.frameDidChangeNotification, object: doc)
    }

    @objc private func documentFrameDidChange() {
      guard let target = pendingTarget, let sv = scrollView else { return }
      let maxY = max(0, (sv.documentView?.bounds.height ?? 0) - sv.contentView.bounds.height)
      if maxY + 2 >= target {
        pendingTarget = nil
        apply(target, to: sv)
      }
    }

    func attach(to view: NSView) {
      guard let sv = locateScrollView(from: view) else { return }
      if sv !== scrollView {
        scrollView = sv
      }
      observeDocument(of: sv)
      if let pending = pendingTarget {
        restore(pending)
      }
    }

    private func apply(_ target: CGFloat, to sv: NSScrollView) {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      let maxY = max(0, (sv.documentView?.bounds.height ?? 0) - sv.contentView.bounds.height)
      let clamped = min(max(0, target), maxY)
      sv.contentView.scroll(to: NSPoint(x: 0, y: clamped))
      sv.reflectScrolledClipView(sv.contentView)
      CATransaction.commit()
    }

    func restore(_ y: CGFloat) {
      let target = max(0, y)
      guard let sv = scrollView else {
        pendingTarget = target
        return
      }
      observeDocument(of: sv)
      pendingTarget = target
      DispatchQueue.main.async { [weak self, weak sv] in
        guard let self, let sv else { return }
        sv.documentView?.layoutSubtreeIfNeeded()
        let maxY = max(0, (sv.documentView?.bounds.height ?? 0) - sv.contentView.bounds.height)
        self.apply(target, to: sv)
        if target == 0 || maxY + 2 >= target {
          self.pendingTarget = nil
        }
      }
    }

    deinit {
      NotificationCenter.default.removeObserver(self)
    }
  }

  func makeCoordinator() -> Coordinator {
    Coordinator(entryID: entryID)
  }

  func makeNSView(context: Context) -> NSView {
    let v = ProbeView(frame: .zero)
    let coord = context.coordinator
    bindReader { [weak coord] in coord?.currentY() ?? 0 }
    v.onAttach = { [weak coord] view in
      coord?.attach(to: view)
    }
    DispatchQueue.main.async { [weak coord, weak v] in
      guard let coord, let v else { return }
      coord.attach(to: v)
      coord.restore(targetY())
    }
    return v
  }

  func updateNSView(_ nsView: NSView, context: Context) {
    let coord = context.coordinator
    bindReader { [weak coord] in coord?.currentY() ?? 0 }
    coord.attach(to: nsView)
    if coord.entryID != entryID {
      coord.entryID = entryID
      coord.restore(targetY())
    }
  }
}

private struct InteractiveCard: ViewModifier {
  let enabled: Bool
  let radius: CGFloat
  let action: () -> Void
  @State private var hovered = false

  func body(content: Content) -> some View {
    if enabled {
      content
        .background(
          .white.opacity(hovered ? 0.105 : 0.065),
          in: RoundedRectangle(cornerRadius: radius, style: .continuous)
        )
        .contentShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
        .onHover { over in
          hovered = over
          if over { NSCursor.pointingHand.push() } else { NSCursor.pop() }
        }
        .onDisappear {
          if hovered {
            hovered = false
            NSCursor.pop()
          }
        }
        .onTapGesture(perform: action)
    } else {
      content
        .background(
          .white.opacity(0.065),
          in: RoundedRectangle(cornerRadius: radius, style: .continuous)
        )
    }
  }
}

struct LibraryView: View {
  @ObservedObject var model: Library
  @ObservedObject var settings: GameSettings
  @ObservedObject var updater: AppUpdater
  @State private var listingSessions: [Activity] = []
  @State private var featuredIndex = 0

  var body: some View {
    VStack(spacing: 0) {
      UpdateBannerView(updater: updater, settings: settings)
      HStack {
        Text(
          model.page?.activity != nil
            ? (model.section == "session"
              ? "Open sessions" : model.section == "live" ? "Live streams" : "Activity")
            : model.page?.title ?? (model.showingStore ? "Store" : "My games")
        )
        .font(.system(size: 19, weight: .bold, design: .rounded)).lineLimit(1)
        if let path = model.page?.path, !path.isEmpty {
          Button {
            let target =
              path.hasPrefix("nhash1")
              ? "https://games.iris.to/#/" + path
              : "https://games.iris.to/" + path
            if let url = URL(string: target) {
              NSWorkspace.shared.open(url)
            }
          } label: {
            Image(systemName: "safari.fill").foregroundStyle(.secondary)
          }.help("Open in browser")
        }
        Spacer()
        Button {
          settings.openFriends?(nil)
        } label: {
          Label("Friends", systemImage: "person.2.fill")
          if settings.conversations.contains(where: { $0.unread > 0 }) {
            Circle().fill(lime).frame(width: 7, height: 7)
          }
        }.help("Friends, messages and public lobby").disabled(model.busy != nil)
        Button {
          settings.presented = true
        } label: {
          Label(settings.prefs.account?.name ?? "Sign in", systemImage: "person.crop.circle.fill")
            .font(.system(size: 13, weight: .medium)).lineLimit(1).frame(
              maxWidth: 140, alignment: .trailing)
        }.help("Account and settings").disabled(model.busy != nil)
        Button {
          settings.presented = true
        } label: {
          Image(systemName: "gearshape.fill").frame(width: 28, height: 28)
        }.accessibilityLabel("Settings").help("Settings (⌘,)").disabled(model.busy != nil)
        if model.page?.activity != nil {
          Button {
            model.showActivity(model.section, refresh: true)
          } label: {
            Image(systemName: "arrow.clockwise")
          }.help("Refresh")
        } else if model.showingStore && (model.page?.path ?? "").isEmpty {
          Button {
            model.openStore(refresh: true)
          } label: {
            Image(systemName: "arrow.clockwise")
          }.help("Refresh store").disabled(model.refreshingStore)
        }
      }
      .padding(.horizontal, 28).padding(.top, 14)
      ZStack {
        if model.cachedStore != nil {
          ScrollViewReader { reader in
            ScrollView {
              VStack(alignment: .leading, spacing: 16) {
                if !model.storeFeaturedListings.isEmpty {
                  featuredHero(model.storeFeaturedListings)
                }
                if model.storeListings.isEmpty {
                  Text("No games found. Check the address or try again.")
                    .foregroundStyle(.secondary)
                }
                ForEach(Array(model.storeListings.enumerated()), id: \.element.id) { index, game in
                  storeCard(game, number: index, expanded: false).id(index)
                }
              }
              .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 28)
              .padding(.top, 18).padding(.bottom, model.hasDockedGame ? 196 : 18)
              .background(StoreScrollResetBridge(resetTick: model.scrollToTopTick))
            }
            .onChange(of: model.selectionScrollTick) { _, _ in
              if model.isStoreRoot { reader.scrollTo(model.selected) }
            }
          }
          .opacity(model.isStoreRoot ? 1 : 0)
          .allowsHitTesting(model.isStoreRoot)
          .accessibilityHidden(!model.isStoreRoot)
        }
        if !model.isStoreRoot {
          ScrollViewReader { reader in
            ScrollView {
              VStack(alignment: .leading, spacing: 16) {
                if let loading = model.busy {
                  HStack {
                    ProgressView().controlSize(.small)
                    Text(loading)
                    Spacer()
                    Button("Cancel") { model.home() }
                  }
                } else if let page = model.page {
                  if let items = page.activity {
                    activity(items)
                  } else if model.listings.isEmpty {
                    Text("No games found. Check the address or try again.")
                      .foregroundStyle(.secondary)
                  }
                  ForEach(Array(model.listings.enumerated()), id: \.element.id) { index, game in
                    storeCard(game, number: index, expanded: page.path == game.path).id(index)
                    if page.path == game.path {
                      ScreenshotGallery(game: game).id(game.images)
                    }
                    if page.path == game.path && !listingSessions.isEmpty {
                      listingOpenSessions(listingSessions)
                    }
                  }
                } else {
                  if !model.query.isEmpty && model.filtered.isEmpty {
                    Text(
                      model.query.contains("npub1") || model.query.contains("nhash1")
                        ? "Press Return to open this address." : "No matching games in your library."
                    )
                    .foregroundStyle(.secondary)
                  }
                  ForEach(Array(model.filtered.enumerated()), id: \.element.id) { index, game in
                    if game.builtin == "star-catch" && model.query.isEmpty {
                      banner(game, index: index).id(index)
                    } else {
                      row(
                        game.manifest.title, game.manifest.objective, number: index,
                        symbol: "gamecontroller.fill",
                        action: { model.playFromLibrary(game) }
                      ) {
                        if game.manifest.multiplayer {
                          Button("Join") { model.localInvite(game) }
                          Button("Host") {
                            model.playFromLibrary(game, mode: "host")
                          }
                        }
                        if let url = game.webLink {
                          Link(destination: url) {
                            Image(systemName: "safari.fill")
                          }.help("Open in browser")
                        }
                      }.id(index)
                    }
                  }
                }
              }
              .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 28)
              .padding(.top, 18).padding(.bottom, model.hasDockedGame ? 196 : 18)
              .background(
                ScrollPositionBridge(
                  entryID: model.currentEntryID,
                  targetY: { model.currentScrollY },
                  bindReader: { model.readScrollY = $0 }
                )
              )
            }.onChange(of: model.selectionScrollTick) { _, _ in reader.scrollTo(model.selected) }
          }
        }
      }
    }
    .background(night.ignoresSafeArea()).foregroundStyle(.white).preferredColorScheme(.dark)
    .buttonStyle(.plain)
    .sheet(isPresented: $settings.presented) { SettingsView(settings: settings) }
    .task(id: model.page?.path) {
      guard let page = model.page,
        let path = page.path,
        let game = model.listings.first(where: { $0.path == path })
      else {
        listingSessions = []
        return
      }
      let title = game.title
      let cached = model.cachedSessions(for: path, title: title)
      listingSessions = cached.items
      if cached.fetched { return }
      let found: [Activity] = await withCheckedContinuation { cont in
        Library.worker.async {
          let result = try? Library.request("resolve", "#/activity")
          let now = UInt64(Date().timeIntervalSince1970)
          let open = (result?.activity ?? []).filter { item in
            item.kind == "session" && item.expires > now
              && (item.url?.hasPrefix("https://games.iris.to/") == true)
              && (item.title.caseInsensitiveCompare(title) == .orderedSame
                || item.url?.contains(path) == true)
          }
          cont.resume(returning: open)
        }
      }
      if !Task.isCancelled && model.page?.path == path {
        model.cacheSessions(found, for: path)
        listingSessions = found
      }
    }
    .alert(
      "Iris Games",
      isPresented: Binding(get: { model.error != nil }, set: { if !$0 { model.error = nil } })
    ) {
      Button("OK") { model.error = nil }
    } message: {
      Text(model.error ?? "")
    }
    .alert(
      "Join " + (model.join?.0.manifest.title ?? "") + "?",
      isPresented: Binding(
        get: { model.join != nil }, set: { _ in })
    ) {
      Button("Join") {
        if let (game, token) = model.join {
          model.join = nil
          model.play(game, mode: token)
        }
      }
      Button("Cancel", role: .cancel) { model.join = nil }
    }
  }

  private func activity(_ items: [Activity]) -> some View {
    TimelineView(.periodic(from: .now, by: 5)) { context in
      let rows = items.filter { item in
        item.expires > UInt64(context.date.timeIntervalSince1970)
          && (model.section.isEmpty || item.kind == model.section
            || (model.section == "live" && item.kind == "stream"))
          && (model.query.isEmpty || item.title.localizedCaseInsensitiveContains(model.query)
            || item.detail.localizedCaseInsensitiveContains(model.query))
      }
      if rows.isEmpty {
        Text(
          model.section == "session"
            ? "No open sessions right now."
            : model.section == "live" ? "No live streams right now." : "No recent public activity."
        ).foregroundStyle(.secondary)
      }
      ForEach(Array(rows.enumerated()), id: \.offset) { _, item in
        let link = item.url?.hasPrefix("https://games.iris.to/") == true ? item.url : nil
        let openItem = {
          guard let link else { return }
          if link.contains("#watch="), let url = URL(string: link) {
            NSWorkspace.shared.open(url)
          } else if item.kind == "session" {
            model.openSession(link)
          } else {
            model.load(link)
          }
        }
        HStack {
          VStack(alignment: .leading, spacing: 5) {
            Text(item.kind == "presence" ? "Playing now" : item.kind.capitalized).foregroundStyle(
              lime
            ).font(.caption.bold())
            Text(item.title).bold()
            if item.kind == "session" { SessionHost(item: item) }
            Text(item.detail).foregroundStyle(.secondary).lineLimit(4)
          }
          Spacer()
          if let link, let url = URL(string: link) {
            if link.contains("#watch=") {
              Link("Watch in browser", destination: url)
                .font(.callout.weight(.semibold))
                .padding(.horizontal, 14).padding(.vertical, 7)
                .background(.white.opacity(0.1), in: Capsule())
            } else if item.kind == "session" {
              Button(action: openItem) {
                Label("Join", systemImage: "chevron.right")
                  .font(.callout.weight(.semibold))
                  .padding(.horizontal, 14).padding(.vertical, 7)
                  .background(lime, in: Capsule())
                  .foregroundStyle(night)
              }
            } else {
              Button(action: openItem) {
                Text("Open")
                  .font(.callout.weight(.semibold))
                  .padding(.horizontal, 14).padding(.vertical, 7)
                  .background(.white.opacity(0.1), in: Capsule())
              }
            }
          }
        }
        .padding(16)
        .modifier(InteractiveCard(enabled: link != nil, radius: 14, action: openItem))
      }
    }
  }

  private func listingOpenSessions(_ items: [Activity]) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        Label("Open sessions", systemImage: "person.2.fill").font(.headline)
        Text("\(items.count)")
          .font(.caption.bold())
          .padding(.horizontal, 8).padding(.vertical, 2)
          .foregroundStyle(lime)
          .background(lime.opacity(0.16), in: Capsule())
      }
      ForEach(Array(items.enumerated()), id: \.offset) { _, item in
        HStack {
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
              SessionHost(item: item)
              if let acc = item.access {
                Text(acc)
                  .font(.caption.weight(.semibold))
                  .padding(.horizontal, 8).padding(.vertical, 2)
                  .foregroundStyle(acc == "Open" ? lime : .cyan)
                  .background((acc == "Open" ? lime : .cyan).opacity(0.16), in: Capsule())
              }
            }
            if let p = item.players, let cap = item.maxPlayers {
              Text("\(p) / \(cap) players").font(.caption).foregroundStyle(.secondary)
            } else {
              Text(item.detail).font(.caption).foregroundStyle(.secondary)
            }
          }
          Spacer()
          if let link = item.url {
            Button {
              model.openSession(link)
            } label: {
              Label("Join", systemImage: "chevron.right")
                .font(.callout.weight(.semibold))
                .padding(.horizontal, 14).padding(.vertical, 7)
                .background(lime, in: Capsule())
                .foregroundStyle(night)
            }
          }
        }
        .padding(12)
        .modifier(
          InteractiveCard(
            enabled: item.url != nil, radius: 12,
            action: { if let link = item.url { model.openSession(link) } }))
      }
    }
    .padding(18)
    .background(.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 18))
  }

  private func featuredHero(_ featured: [Listing]) -> some View {
    let count = featured.count
    let idx = ((featuredIndex % count) + count) % count
    let game = featured[idx]
    return ZStack(alignment: .bottomLeading) {
      LinearGradient(
        colors: [
          Color(red: 0.24, green: 0.19, blue: 0.54),
          Color(red: 0.11, green: 0.11, blue: 0.28),
          night,
        ],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
      )
      if let image = game.coverImage {
        GeometryReader { geo in
          Image(nsImage: image)
            .resizable()
            .scaledToFill()
            .frame(width: geo.size.width, height: geo.size.height)
            .clipped()
        }
      }
      LinearGradient(
        colors: [night.opacity(0.92), night.opacity(0.62), night.opacity(0.18)],
        startPoint: .leading,
        endPoint: .trailing
      )
      LinearGradient(
        colors: [night.opacity(0.88), .clear],
        startPoint: .bottom,
        endPoint: .center
      )
      VStack(alignment: .leading, spacing: 10) {
        HStack {
          Label("FEATURED GAME", systemImage: "star.fill")
            .font(.caption.bold())
            .tracking(1.2)
            .foregroundStyle(lime)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(night.opacity(0.72), in: Capsule())
          Spacer()
          if count > 1 {
            HStack(spacing: 6) {
              Button {
                featuredIndex = (idx - 1 + count) % count
              } label: {
                Image(systemName: "chevron.left")
                  .font(.system(size: 13, weight: .bold))
                  .frame(width: 30, height: 30)
                  .background(night.opacity(0.72), in: Circle())
              }
              .accessibilityLabel("Previous featured game")
              Button {
                featuredIndex = (idx + 1) % count
              } label: {
                Image(systemName: "chevron.right")
                  .font(.system(size: 13, weight: .bold))
                  .frame(width: 30, height: 30)
                  .background(night.opacity(0.72), in: Circle())
              }
              .accessibilityLabel("Next featured game")
            }
          }
        }
        Spacer()
        Text(game.title)
          .font(.system(size: 34, weight: .heavy, design: .rounded))
          .lineLimit(2)
        if !game.objective.isEmpty {
          Text(game.objective)
            .font(.body)
            .foregroundStyle(.white.opacity(0.86))
            .lineLimit(2)
            .frame(maxWidth: 460, alignment: .leading)
        }
        HStack(spacing: 12) {
          Button {
            model.load(game.path + "/play", label: "Loading \(game.title)…")
          } label: {
            Label("Play now", systemImage: "play.fill")
              .font(.system(size: 15, weight: .bold))
              .padding(.horizontal, 21)
              .padding(.vertical, 10)
              .background(lime, in: Capsule())
              .foregroundStyle(night)
          }
          Button {
            model.openListing(game)
          } label: {
            Text("Details")
              .font(.system(size: 14, weight: .semibold))
              .padding(.horizontal, 16)
              .padding(.vertical, 10)
              .background(.white.opacity(0.14), in: Capsule())
              .foregroundStyle(.white)
          }
          Spacer()
          if count > 1 {
            HStack(spacing: 6) {
              ForEach(0..<count, id: \.self) { dot in
                Button {
                  featuredIndex = dot
                } label: {
                  Capsule()
                    .fill(dot == idx ? lime : .white.opacity(0.35))
                    .frame(width: dot == idx ? 18 : 7, height: 7)
                }
                .accessibilityLabel("Featured game \(dot + 1) of \(count)")
              }
            }
          }
        }
        .padding(.top, 4)
      }
      .padding(24)
    }
    .frame(height: 296)
    .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 20, style: .continuous)
        .stroke(.white.opacity(0.14), lineWidth: 1)
    )
    .contentShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
    .onTapGesture { model.openListing(game) }
  }

  private func storeCard(_ game: Listing, number: Int, expanded: Bool) -> some View {
    HStack(alignment: .center, spacing: expanded ? 28 : 18) {
      ZStack {
        LinearGradient(
          colors: [.indigo, .purple.opacity(0.25)], startPoint: .topLeading,
          endPoint: .bottomTrailing)
        if let image = game.coverImage {
          Image(nsImage: image).resizable().scaledToFill()
        } else {
          IrisGamesMark(size: expanded ? 76 : 42)
        }
      }
      .frame(width: expanded ? 288 : 108, height: expanded ? 260 : 96)
      .clipShape(RoundedRectangle(cornerRadius: 16))
      VStack(alignment: .leading, spacing: expanded ? 13 : 6) {
        Text(game.title).font(.system(size: expanded ? 34 : 20, weight: .heavy, design: .rounded))
          .lineLimit(2)
        HStack {
          Button {
            model.openPublisher(String(game.path.prefix(63)), name: game.publisher)
          } label: {
            Label(game.publisher, systemImage: "person.crop.circle.fill").lineLimit(1)
          }.help("View publisher")
          if expanded {
            Text("·  v" + game.version).font(.callout).lineLimit(1)
            if let updated = game.updatedLabel {
              Text("·  " + updated).font(.callout).lineLimit(1)
                .help(game.updatedTooltip ?? updated)
            }
          }
        }.foregroundStyle(.secondary)
        if !game.objective.isEmpty {
          Text(game.objective).font(expanded ? .title3 : .body).lineLimit(expanded ? 7 : 2)
            .foregroundStyle(.white.opacity(0.8))
        }
        if expanded {
          HStack(spacing: 16) {
            playButton { model.load(game.path + "/play", label: "Loading \(game.title)…") }
            if let url = URL(string: "https://games.iris.to/" + game.path) {
              ShareLink(item: url) { Label("Share", systemImage: "square.and.arrow.up.fill") }
            }
          }.padding(.top, 6)
        }
      }
      Spacer()
      if !expanded {
        playButton { model.load(game.path + "/play", label: "Loading \(game.title)…") }
      }
    }.padding(expanded ? 24 : 14)
      .modifier(InteractiveCard(enabled: !expanded, radius: 22, action: { model.openListing(game) }))
      .overlay(selection(number))
  }

  private func row<Actions: View>(
    _ title: String, _ objective: String, number: Int, symbol: String,
    action: @escaping () -> Void, @ViewBuilder actions: () -> Actions
  ) -> some View {
    HStack(spacing: 18) {
      IrisGamesMark(size: 42)
        .frame(width: 74, height: 74)
        .background(
          LinearGradient(
            colors: [.indigo, .purple.opacity(0.28)], startPoint: .topLeading,
            endPoint: .bottomTrailing),
          in: RoundedRectangle(cornerRadius: 16))
      VStack(alignment: .leading, spacing: 6) {
        Text(title).font(.system(size: 20, weight: .bold, design: .rounded))
        Text(objective).lineLimit(3).foregroundStyle(.secondary)
      }
      Spacer()
      actions()
      playButton(action)
    }
    .padding(16)
    .modifier(InteractiveCard(enabled: true, radius: 20, action: action))
    .overlay(selection(number))
  }
  private func selection(_ index: Int) -> some View {
    RoundedRectangle(cornerRadius: 20)
      .stroke(model.selected == index && Gamepad.connected ? lime : .clear, lineWidth: 2)
  }
  private func playButton(_ action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Label("Play", systemImage: "play.fill").font(.system(size: 15, weight: .bold))
        .padding(.horizontal, 21).padding(.vertical, 11).background(lime, in: Capsule())
        .foregroundStyle(night)
    }
  }
  private func banner(_ game: Game, index: Int) -> some View {
    ZStack(alignment: .bottomLeading) {
      RadialGradient(
        colors: [
          Color(red: 0.36, green: 0.26, blue: 0.8), Color(red: 0.16, green: 0.14, blue: 0.41),
          night,
        ],
        center: UnitPoint(x: 0.75, y: 0.47), startRadius: 0, endRadius: 580)
      Canvas { ctx, size in
        for i in 1...105 {
          let x = size.width * CGFloat((i * 971) % 317) / 317
          let y = size.height * CGFloat((i * i * 827) % 281) / 281
          let r = CGFloat(i % 3 + 1)
          ctx.fill(
            Path(ellipseIn: CGRect(x: x, y: y, width: r, height: r)),
            with: .color(.white.opacity(x < 360 ? 0.12 : 0.5)))
        }
        let center = CGPoint(x: size.width * 0.73, y: size.height * 0.48)
        ctx.translateBy(x: center.x, y: center.y)
        ctx.rotate(by: .degrees(-17))
        for i in 0...2 {
          let r = CGFloat(176 + 45 * i)
          ctx.stroke(
            Path(ellipseIn: CGRect(x: -r, y: -r * 0.38, width: 2 * r, height: r * 0.76)),
            with: .color(.white.opacity(0.27 - 0.07 * Double(i))), lineWidth: 1.6)
        }
        ctx.draw(
          Text(Image(systemName: "star.fill")).font(.system(size: 142)).foregroundColor(.orange),
          at: CGPoint(x: 0, y: 10))
        ctx.draw(
          Text(Image(systemName: "star.fill")).font(.system(size: 142)).foregroundColor(.yellow),
          at: .zero)
        for (x, y) in [(-116, -65), (128, 34), (92, 105)] {
          ctx.draw(
            Text(Image(systemName: "sparkle")).font(.system(size: 38)).foregroundColor(.white),
            at: CGPoint(x: x, y: y))
        }
      }
      VStack(alignment: .leading, spacing: 15) {
        Label("OFFLINE GAME", systemImage: "star.fill").font(.caption.bold()).tracking(1.35)
          .foregroundStyle(lime)
        Text(game.manifest.title).font(.system(size: 44, weight: .heavy, design: .rounded))
        Text(game.manifest.objective).font(.title3).frame(width: 290, alignment: .leading)
          .fixedSize(horizontal: false, vertical: true)
        HStack(spacing: 18) {
          playButton { model.play(game) }
          Button("Browse store") { model.openStore() }.font(.system(size: 14, weight: .semibold))
        }.padding(.top, 6)
      }.padding(32)
    }
    .frame(height: 360).clipShape(RoundedRectangle(cornerRadius: 20)).overlay(selection(index))
  }
}

private struct ScreenshotGallery: View {
  let game: Listing
  @State private var loaded: [NSImage] = []
  @State private var preview = false
  @State private var index = 0

  private var shots: [NSImage] {
    loaded.isEmpty ? [game.coverImage].compactMap { $0 } : loaded
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if !shots.isEmpty {
        Text("Screenshots").font(.title2.bold())
        ScrollView(.horizontal) {
          HStack(spacing: 12) {
            ForEach(shots.indices, id: \.self) { i in
              Button {
                index = i
                preview = true
              } label: {
                Image(nsImage: shots[i]).resizable().scaledToFit().frame(height: 154)
                  .clipShape(RoundedRectangle(cornerRadius: 12))
              }.buttonStyle(.plain).accessibilityLabel("Screenshot \(i + 1) of \(shots.count)")
            }
          }.padding(.bottom, 8)
        }
      }
    }
    .task {
      let urls = game.images
      guard !urls.isEmpty else { return }
      let data = await Task.detached(priority: .utility) { () -> [Data?] in
        struct Gallery: Decodable { let screenshots: [Data?] }
        guard let input = try? JSONEncoder().encode(urls) else { return [] }
        let json = takeString(iris_request("gallery", String(decoding: input, as: UTF8.self), Library.folder.path))
        return (try? JSONDecoder().decode(Gallery.self, from: Data(json.utf8)))?.screenshots ?? []
      }.value
      guard !Task.isCancelled, !data.isEmpty else { return }
      loaded = data.enumerated().compactMap { i, bytes in
        bytes.flatMap(NSImage.init(data:)) ?? (i == 0 ? game.coverImage : nil)
      }
    }
    .sheet(isPresented: $preview) {
      VStack(spacing: 12) {
        Image(nsImage: shots[index]).resizable().scaledToFit()
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        HStack {
          if shots.count > 1 {
            Button { index = (index + shots.count - 1) % shots.count } label: {
              Label("Previous", systemImage: "chevron.left")
            }.keyboardShortcut(.leftArrow, modifiers: [])
            Text("\(index + 1) / \(shots.count)").monospacedDigit()
            Button { index = (index + 1) % shots.count } label: {
              Label("Next", systemImage: "chevron.right")
            }.keyboardShortcut(.rightArrow, modifiers: [])
          }
          Spacer()
          Button("Done") { preview = false }.keyboardShortcut(.cancelAction)
        }
      }.padding(16).frame(width: 840, height: 540)
    }
  }
}
