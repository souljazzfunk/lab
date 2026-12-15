import SwiftUI
import Combine

private final class CaptionPanel: NSPanel {
    var openHistory: (() -> Void)?

    override func sendEvent(_ event: NSEvent) {
        if event.type == .scrollWheel && event.scrollingDeltaY > 0, let openHistory {
            openHistory()
            return
        }
        super.sendEvent(event)
    }
}

@MainActor
private final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate {
    private let session = Session()
    private let panel = CaptionPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel, .resizable],
                                     backing: .buffered, defer: false)
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private var subscriptions = Set<AnyCancellable>()
    private var initialSize = NSSize.zero

    func applicationDidFinishLaunching(_ notification: Notification) {
        item.button?.image = NSImage(systemSymbolName: "captions.bubble.fill", accessibilityDescription: "EchoLine")
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        panel.title = "EchoLine"
        panel.delegate = self
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.hidesOnDeactivate = false
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        let view = NSHostingView(rootView: Overlay(session: session) { [weak self] in self?.hide() })
        view.sizingOptions = [.minSize]
        panel.contentView = view
        position(reset: true)
        session.$history.combineLatest(session.$size, session.$settings).receive(on: RunLoop.main)
            .sink { [weak self] expanded, _, _ in
                guard let self else { return }
                self.position(reset: false)
                if expanded {
                    self.panel.openHistory = nil
                } else {
                    self.panel.openHistory = { [weak self] in
                        if self?.session.hasHistory == true { self?.session.showHistory() }
                    }
                }
            }.store(in: &subscriptions)
        session.$phase.sink { [weak self] phase in
            self?.item.button?.contentTintColor = phase == .live ? .systemMint : nil
        }.store(in: &subscriptions)
        panel.orderFrontRegardless()
    }

    func windowWillStartLiveResize(_ notification: Notification) {
        initialSize = panel.frame.size
    }

    func windowDidEndLiveResize(_ notification: Notification) {
        let size = panel.frame.size
        if initialSize.width != size.width {
            UserDefaults.standard.set(size.width, forKey: "panelWidth")
        }
        if initialSize.height != size.height {
            // Keep the user's live panel height independent of the temporary drawers.
            UserDefaults.standard.set(size.height - session.extraHeight, forKey: "panelHeight")
        }
    }

    private func position(reset: Bool) {
        guard let screen = reset ? NSScreen.main : panel.screen ?? NSScreen.main else { return }
        let area = screen.visibleFrame
        let defaults = UserDefaults.standard
        let savedWidth = defaults.object(forKey: "panelWidth") as? Double ?? 780
        let savedHeight = defaults.object(forKey: "panelHeight") as? Double
        let width = min(area.width, max(Session.minimumWidth, savedWidth))
        let desiredHeight = (savedHeight ?? session.defaultHeight) + session.extraHeight
        let height = min(area.height, max(session.minimumHeight, desiredHeight))
        let x = reset ? area.midX - width / 2 : panel.frame.minX
        let y = reset ? area.minY + 54 : panel.frame.minY
        let origin = CGPoint(x: max(area.minX, min(x, area.maxX - width)),
                             y: max(area.minY, min(y, area.maxY - height)))
        panel.setFrame(NSRect(origin: origin, size: CGSize(width: width, height: height)), display: true)
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        func add(_ label: String, _ action: Selector) -> NSMenuItem {
            let entry = menu.addItem(withTitle: label, action: action, keyEquivalent: "")
            entry.target = self
            return entry
        }
        menu.autoenablesItems = false
        _ = add(panel.isVisible ? String(localized: "Hide Captions") : String(localized: "Show Captions"), #selector(togglePanel))
        _ = add(String(localized: "Move to Bottom of Screen"), #selector(resetPanel))
        let pass = add(String(localized: "Pass Clicks Through to Other Apps"), #selector(toggleClicks))
        pass.state = panel.ignoresMouseEvents ? .on : .off
        menu.addItem(.separator())
        add(session.phase == .idle ? String(localized: "Start Captions") : String(localized: "Stop Captions"), #selector(toggleCapture))
            .isEnabled = session.phase != .stopping
        add(String(localized: "Replay Last 10 Seconds"), #selector(rewind)).isEnabled = session.canReplay
        menu.addItem(.separator())
        _ = add(String(localized: "Quit EchoLine"), #selector(quit))
    }

    @objc private func togglePanel() {
        if panel.isVisible { hide() } else { panel.orderFrontRegardless() }
    }
    @objc private func resetPanel() {
        position(reset: true)
        panel.ignoresMouseEvents = false
        panel.orderFrontRegardless()
    }
    @objc private func toggleClicks() { panel.ignoresMouseEvents.toggle() }
    @objc private func toggleCapture() {
        session.toggle()
        panel.orderFrontRegardless()
    }
    @objc private func rewind() {
        session.rewind()
        panel.orderFrontRegardless()
    }
    @objc private func quit() { NSApp.terminate(nil) }
    private func hide() { panel.orderOut(nil) }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        panel.orderFrontRegardless()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) { session.stop() }
}

@main
struct EchoLine {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        withExtendedLifetime(delegate) { app.run() }
    }
}
