import AppKit
import Combine
import SwiftUI

/// Exact vector geometry of `public/games.svg` so macOS shows the same logo as web.
struct IrisGamesMark: View {
  var size: CGFloat = 24
  var fill: Color = Color(red: 0.835, green: 1.0, blue: 0.471)  // #d5ff78
  var detail: Color = Color(red: 0.063, green: 0.067, blue: 0.145)  // #101125

  var body: some View {
    Canvas { ctx, sz in
      let s = min(sz.width, sz.height) / 48.0
      let ox = (sz.width - 48.0 * s) * 0.5
      let oy = (sz.height - 48.0 * s) * 0.5
      let pt = { (x: CGFloat, y: CGFloat) in CGPoint(x: ox + x * s, y: oy + y * s) }

      var pad = Path()
      pad.move(to: pt(4.6, 17.5))
      pad.addCurve(to: pt(19.0, 9.2), control1: pt(6.0, 10.0), control2: pt(12.5, 7.5))
      pad.addCurve(to: pt(29.0, 9.2), control1: pt(22.6, 10.1), control2: pt(25.4, 10.1))
      pad.addCurve(to: pt(43.4, 17.5), control1: pt(35.5, 7.5), control2: pt(42.0, 10.0))
      pad.addLine(to: pt(47.4, 34.3))
      pad.addCurve(to: pt(36.7, 39.5), control1: pt(49.0, 41.8), control2: pt(41.2, 44.4))
      pad.addLine(to: pt(31.2, 33.3))
      pad.addLine(to: pt(16.8, 33.3))
      pad.addLine(to: pt(11.3, 39.5))
      pad.addCurve(to: pt(0.6, 34.3), control1: pt(6.8, 44.4), control2: pt(-1.0, 41.8))
      pad.closeSubpath()
      ctx.fill(pad, with: .color(fill))

      var dpad = Path()
      dpad.move(to: pt(14.4, 15.6))
      dpad.addLine(to: pt(14.4, 26.4))
      dpad.move(to: pt(9.0, 21.0))
      dpad.addLine(to: pt(19.8, 21.0))
      ctx.stroke(
        dpad,
        with: .color(detail),
        style: StrokeStyle(lineWidth: 3.6 * s, lineCap: .round)
      )

      var star = Path()
      star.move(to: pt(33.0, 12.7))
      star.addCurve(to: pt(41.3, 21.0), control1: pt(34.3, 18.6), control2: pt(35.4, 19.7))
      star.addCurve(to: pt(33.0, 29.3), control1: pt(35.4, 22.3), control2: pt(34.3, 23.4))
      star.addCurve(to: pt(24.7, 21.0), control1: pt(31.7, 23.4), control2: pt(30.6, 22.3))
      star.addCurve(to: pt(33.0, 12.7), control1: pt(30.6, 19.7), control2: pt(31.7, 18.6))
      star.closeSubpath()
      ctx.fill(star, with: .color(detail))
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

private struct HistoryControls: View {
  @ObservedObject var model: Library

  var body: some View {
    HStack(spacing: 2) {
      navButton("chevron.left", label: "Back", hint: "Back (⌘[)", enabled: model.canGoBack) {
        model.goBack()
      }
      navButton("chevron.right", label: "Forward", hint: "Forward (⌘])", enabled: model.canGoForward)
      {
        model.goForward()
      }
    }
    .buttonStyle(.plain)
    .fixedSize()
  }

  private func navButton(
    _ symbol: String, label: String, hint: String, enabled: Bool, action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      Image(systemName: symbol)
        .font(.system(size: 13, weight: .semibold))
        .frame(width: 28, height: 28)
        .foregroundStyle(.white.opacity(enabled ? 0.9 : 0.28))
        .contentShape(Rectangle())
    }
    .disabled(!enabled)
    .accessibilityLabel(label)
    .help(hint)
  }
}

private struct Destinations: View {
  @ObservedObject var model: Library
  private let accent = Color(red: 0.84, green: 1, blue: 0.47)
  var body: some View {
    let inStore = (model.page != nil && model.page?.activity == nil) || (model.page == nil && model.showingStore)
    HStack(spacing: 3) {
      destination("Store", "bag.fill", inStore) { model.openStore() }
      destination("Library", "square.stack.fill", !inStore && model.page?.activity == nil) {
        model.home()
      }
      destination(
        "Open sessions", "person.2.fill", model.page?.activity != nil && model.section == "session"
      ) { model.showActivity("session") }
      destination(
        "Live", "dot.radiowaves.left.and.right",
        model.page?.activity != nil && model.section == "live"
      ) { model.showActivity("live") }
    }
    .font(.system(size: 13, weight: .semibold, design: .rounded))
    .buttonStyle(.plain)
    .fixedSize()
  }

  private func destination(
    _ name: String, _ symbol: String, _ selected: Bool, action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 5) {
        Image(systemName: symbol).foregroundStyle(
          name == "Live" ? Color.pink : selected ? accent : .secondary)
        Text(name)
      }.padding(.horizontal, 11).frame(height: 31)
        .foregroundStyle(selected ? accent : .white.opacity(0.82))
        .background(selected ? accent.opacity(0.11) : .clear, in: Capsule())
        .contentShape(Capsule())
    }.accessibilityAddTraits(selected ? .isSelected : [])
  }
}

// Use the system toolbar so window controls, dragging, the overflow menu and
// full screen follow macOS. The player gets the entire content area back.
final class LibraryToolbar: NSObject, NSToolbarDelegate, NSSearchFieldDelegate {
  private let model: Library
  private let onAdd: () -> Void
  private let search = NSSearchField()
  private var query: AnyCancellable?
  let bar = NSToolbar(identifier: "IrisGamesLibrary")
  private let brand = NSToolbarItem.Identifier("brand")
  private let historyNav = NSToolbarItem.Identifier("historyNav")
  private let destinations = NSToolbarItem.Identifier("games")
  private let find = NSToolbarItem.Identifier("search")
  private let activity = NSToolbarItem.Identifier("activity")
  private let add = NSToolbarItem.Identifier("add")

  init(_ library: Library, onAdd: @escaping () -> Void) {
    model = library
    self.onAdd = onAdd
    super.init()
    search.placeholderString = "Search games"
    search.setAccessibilityLabel("Search games")
    search.delegate = self
    search.sendsWholeSearchString = true
    search.target = self
    search.action = #selector(submit)
    search.widthAnchor.constraint(equalToConstant: 206).isActive = true
    query = library.$query.sink { [weak search] text in
      if search?.stringValue != text { search?.stringValue = text }
    }
    bar.displayMode = .iconOnly
    bar.delegate = self
    bar.showsBaselineSeparator = false
  }
  func controlTextDidChange(_ obj: Notification) {
    model.query = search.stringValue
    model.selected = 0
  }
  func focus() {
    search.window?.makeFirstResponder(search)
    search.selectText(nil)
  }
  @objc private func submit() {
    let term = search.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !term.isEmpty else {
      model.query = ""
      return
    }
    model.query = term
    model.search()
  }
  @objc private func addGame() { onAdd() }
  @objc private func showActivity() { model.showActivity("") }
  func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
    toolbarDefaultItemIdentifiers(toolbar)
  }
  func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
    [brand, historyNav, .flexibleSpace, destinations, .flexibleSpace, find, activity, add]
  }
  func toolbar(
    _ toolbar: NSToolbar, itemForItemIdentifier id: NSToolbarItem.Identifier,
    willBeInsertedIntoToolbar flag: Bool
  ) -> NSToolbarItem? {
    let item = NSToolbarItem(itemIdentifier: id)
    item.target = self
    switch id {
    case brand:
      item.label = "Iris Games — Home"
      let logo = NSHostingView(
        rootView: Button(action: { [weak model] in model?.openStore(scrollToTop: true) }) {
          HStack(spacing: 8) {
            IrisGamesMark(size: 24)
            Text("Iris Games").foregroundStyle(.white)
          }.font(.system(size: 18, weight: .heavy, design: .rounded)).padding(.horizontal, 12)
            .contentShape(Rectangle())
            .fixedSize()
        }.buttonStyle(.plain)
          .accessibilityLabel("Iris Games — Home"))
      logo.sizingOptions = [.intrinsicContentSize]
      item.view = logo
      item.visibilityPriority = .low
    case historyNav:
      item.label = "Back / Forward"
      let nav = NSHostingView(rootView: HistoryControls(model: model))
      nav.sizingOptions = [.intrinsicContentSize]
      item.view = nav
      item.visibilityPriority = .high
    case destinations:
      item.label = "Games"
      item.view = NSHostingView(rootView: Destinations(model: model))
      item.visibilityPriority = .user
    case find:
      item.label = "Search games"
      item.view = search
      item.visibilityPriority = .high
    case activity:
      item.label = "Recent activity"
      item.image = NSImage(
        systemSymbolName: "waveform.path.ecg", accessibilityDescription: item.label)
      item.action = #selector(showActivity)
    case add:
      item.label = "Add game"
      item.image = NSImage(systemSymbolName: "plus", accessibilityDescription: item.label)
      item.action = #selector(addGame)
    default: return nil
    }
    item.toolTip = item.label
    return item
  }
}
