import AppKit
import Combine
import SwiftUI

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
          HStack(spacing: 7) {
            Image(systemName: "gamecontroller.fill").foregroundStyle(
              Color(red: 0.84, green: 1, blue: 0.47))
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
