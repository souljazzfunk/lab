import SwiftUI

private let mint = Color(red: 0.46, green: 0.94, blue: 0.81)
private let speakerColors: [Color] = [
    mint,
    Color(red: 1.00, green: 0.73, blue: 0.41),
    Color(red: 0.51, green: 0.81, blue: 1.00),
    Color(red: 1.00, green: 0.62, blue: 0.78),
    Color(red: 1.00, green: 0.90, blue: 0.46),
    Color(red: 0.80, green: 0.70, blue: 1.00)
]

private func speakerColor(_ id: Int?) -> Color {
    guard let id, id > 0 else { return .white }
    return speakerColors[(id - 1) % speakerColors.count]
}

private struct DragArea: NSViewRepresentable {
    final class Handle: NSView {
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override func mouseDown(with event: NSEvent) { window?.performDrag(with: event) }
        override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
    }

    func makeNSView(context: Context) -> Handle { Handle() }
    func updateNSView(_ nsView: Handle, context: Context) {}
}

private struct SpeakerLabel: View {
    let id: Int

    var body: some View {
        let tint = speakerColor(id)
        Text(String(format: String(localized: "Speaker %d"), id))
            .font(.system(size: 12, weight: .bold, design: .rounded))
            .foregroundStyle(tint)
            .padding(.horizontal, 7).padding(.vertical, 3)
            .background(tint.opacity(0.15), in: Capsule())
            .fixedSize()
    }
}

private struct LatestLines: TextRenderer {
    let height: CGFloat

    func draw(layout: Text.Layout, in context: inout GraphicsContext) {
        guard let last = layout.last else { return }
        let bottom = last.origin.y + last.typographicBounds.descent
        var first = layout.index(before: layout.endIndex)
        for index in layout.indices.reversed() {
            let line = layout[index]
            let top = line.origin.y - line.typographicBounds.ascent
            if bottom - top > height { break }
            first = index
        }
        let top = layout[first].origin.y - layout[first].typographicBounds.ascent
        context.translateBy(x: 0, y: (height - bottom - top) / 2)
        for line in layout[first...] { context.draw(line) }
    }
}

private struct IconButton: View {
    let icon: String
    let label: String
    let action: () -> Void
    @State private var hover = false

    init(_ icon: String, _ label: String, action: @escaping () -> Void) {
        self.icon = icon
        self.label = label
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 15, weight: .medium))
                .frame(width: 30, height: 28)
                .background(.white.opacity(hover ? 0.14 : 0), in: RoundedRectangle(cornerRadius: 7))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(label)
        .accessibilityLabel(label)
    }
}

private struct History: View {
    @ObservedObject var session: Session

    var body: some View {
        VStack(spacing: 8) {
            HStack {
                Label(String(localized: "Caption history"), systemImage: "clock.arrow.circlepath")
                    .font(.headline)
                Spacer()
                Text(String(localized: "Replay the last 60 seconds")).foregroundStyle(.secondary)
                Button(String(localized: "Back to live"), action: session.showHistory)
                    .buttonStyle(.plain).foregroundStyle(mint)
            }
            .padding(.horizontal, 10)
            ScrollViewReader { scroll in
                ScrollView {
                    LazyVStack(spacing: 2) {
                        ForEach(session.transcript.lines) { line in
                            HStack(alignment: .top, spacing: 10) {
                                Text(line.timestamp)
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(line.id == session.focus ? mint : .white.opacity(0.6))
                                    .padding(.top, 6)
                                if let id = line.speaker { SpeakerLabel(id: id).padding(.top, 3) }
                                Text(line.text)
                                    .font(.system(size: max(16, session.size * 0.72)))
                                    .foregroundStyle(speakerColor(line.speaker))
                                    .shadow(color: .black, radius: 2, y: 1)
                                    .lineSpacing(3)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.top, 2)
                                IconButton("play.fill", String(localized: "Replay this line")) { session.replay(line) }
                                    .disabled(!session.available(line))
                                IconButton("doc.on.doc", String(localized: "Copy caption")) {
                                    NSPasteboard.general.clearContents()
                                    NSPasteboard.general.setString(line.text, forType: .string)
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(mint.opacity(line.id == session.focus ? 0.10 : 0),
                                        in: RoundedRectangle(cornerRadius: 9))
                            .id(line.id)
                        }
                    }
                }
                .onAppear {
                    if let id = session.focus { scroll.scrollTo(id, anchor: .center) }
                }
                .onChange(of: session.focus) {
                    if let id = session.focus { scroll.scrollTo(id, anchor: .center) }
                }
            }
            Divider()
        }
        .padding(.vertical, 8)
    }
}

struct Overlay: View {
    @ObservedObject var session: Session
    let hide: () -> Void
    @AppStorage("opacity") var opacity = 0.88

    private func status(compact: Bool) -> some View {
        HStack(spacing: 7) {
            HStack(spacing: 3) {
                ForEach(0..<5) { i in
                    let weight = [0.35, 0.7, 1.0, 0.55, 0.28][i]
                    let amplitude = session.monitoring ? min(1, sqrt(Double(session.level) * 5)) : 0.82
                    Capsule().fill(mint).frame(width: 3, height: 4 + 18 * weight * amplitude)
                }
            }
            .animation(.easeOut(duration: 0.11), value: session.level)
            if !compact {
                Text(session.monitoring ? String(localized: "LIVE") : "EchoLine")
                    .font(.system(size: 13, weight: .bold, design: .rounded))
                    .tracking(0.5)
            }
            if session.monitoring && !compact {
                Text(String(format: "%02d:%02d", Int(session.time) / 60, Int(session.time) % 60))
                    .monospacedDigit().foregroundStyle(.secondary)
            }
        }
        .foregroundStyle(mint)
    }

    private func controls(compact: Bool) -> some View {
        HStack(spacing: 5) {
            HStack(spacing: 10) {
                Image(systemName: "arrow.up.and.down.and.arrow.left.and.right")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(.white.opacity(0.65))
                status(compact: compact)
                Spacer(minLength: 4)
                if session.speakerError {
                    Image(systemName: "person.crop.circle.badge.exclamationmark")
                        .foregroundStyle(.orange)
                } else if let id = session.transcript.lines.last?.speaker, !session.liveText.isEmpty {
                    SpeakerLabel(id: id)
                }
            }
            .frame(height: 32)
            .overlay(DragArea())
            .help(session.speakerError ? String(localized: "Speaker labels unavailable") : String(localized: "Drag to move"))
            if session.playing != nil {
                if compact {
                    IconButton("stop.fill", String(localized: "Stop replay"), action: session.stopReplay)
                        .foregroundStyle(mint)
                } else {
                    Button(action: session.stopReplay) {
                        Label(String(localized: "Stop replay"), systemImage: "stop.fill").foregroundStyle(mint)
                    }.buttonStyle(.plain)
                }
            } else {
                IconButton("gobackward.10", String(localized: "Replay the last 10 seconds"), action: session.rewind)
                    .disabled(!session.canReplay)
            }
            IconButton("clock.arrow.circlepath", String(localized: "Toggle caption history"), action: session.showHistory)
                .foregroundStyle(session.history ? mint : .white)
                .disabled(!session.hasHistory)
            Divider().frame(height: 16).padding(.horizontal, 5)
            Menu {
                ForEach(Session.languages.keys.sorted(), id: \.self) { code in
                    Button {
                        session.selectLanguage(code)
                    } label: {
                        if code == session.language {
                            Label(Session.languages[code]!, systemImage: "checkmark")
                        } else {
                            Text(Session.languages[code]!)
                        }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(Session.languages[session.language] ?? session.language)
                    Image(systemName: "chevron.down").font(.caption2)
                }
            }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .disabled(session.phase != .idle && !session.monitoring)
            .help(String(localized: "Spoken language"))
            IconButton("slider.horizontal.3", String(localized: "Appearance")) { session.settings.toggle() }
                .foregroundStyle(session.settings ? mint : .white)
            Menu {
                Button(String(localized: "Recording Permissions…")) {
                    if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
                        NSWorkspace.shared.open(url)
                    }
                }
                Button(String(localized: "Clear Captions and Audio"), action: session.clear)
                    .disabled(session.phase != .idle)
                Button(String(localized: "Quit EchoLine")) { NSApp.terminate(nil) }
            } label: {
                Image(systemName: "ellipsis").frame(width: 24)
            }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .help("More options")
            Button(action: session.toggle) {
                HStack(spacing: 5) {
                    Image(systemName: session.phase == .idle ? "play.fill" : "stop.fill")
                        .font(.system(size: 10))
                    Text(session.phase == .idle ? String(localized: "Start") : String(localized: "Stop")).fontWeight(.semibold)
                }
                .foregroundStyle(session.phase == .idle ? .black : .white)
                .padding(.horizontal, 13).frame(height: 28)
                .background(session.phase == .idle ? mint : .white.opacity(0.13), in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(session.phase == .stopping)
            IconButton("xmark", String(localized: "Hide (show again from the menu bar)"), action: hide)
        }
        .frame(height: 32)
    }

    private func appearance(compact: Bool) -> some View {
        HStack(spacing: 12) {
            if compact {
                Image(systemName: "circle.lefthalf.filled").help("Background opacity")
            } else {
                Text("Background opacity")
            }
            Slider(value: $opacity, in: 0...1, step: 0.01)
                .accessibilityLabel("Background opacity")
            Text(opacity.formatted(.percent.precision(.fractionLength(0))))
                .monospacedDigit().frame(width: 48)
            Divider().frame(height: 20)
            if compact {
                Image(systemName: "textformat.size").help("Text size")
            } else {
                Text("Text size")
            }
            Slider(value: $session.size, in: 17...120, step: 1)
                .accessibilityLabel("Text size")
            Text("\(Int(session.size))").monospacedDigit().frame(width: 30)
            Button("Reset") {
                opacity = 0.88
                session.size = 25
            }
        }
        .padding(.horizontal, 10)
        .frame(height: 42)
        .background(.black.opacity(0.68), in: RoundedRectangle(cornerRadius: 10))
        .padding(.vertical, 6)
        .frame(height: session.settingsHeight)
    }

    @ViewBuilder private var subtitles: some View {
        if let error = session.error {
            HStack {
                Image(systemName: "exclamationmark.circle").foregroundStyle(.orange)
                Text(error).font(.system(size: 14)).lineLimit(3)
                IconButton("xmark", String(localized: "Dismiss")) { session.error = nil }
            }
        } else if !session.liveText.isEmpty && (session.monitoring || session.phase == .idle) {
            GeometryReader { area in
                Text(session.liveText)
                    .font(.system(size: session.size, weight: .semibold))
                    .foregroundStyle(speakerColor(session.transcript.lines.last?.speaker))
                    .lineSpacing(3)
                    .multilineTextAlignment(.center)
                    .textRenderer(LatestLines(height: area.size.height))
                    .shadow(color: .black, radius: 2, y: 1)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity)
            }
            .clipped()
        } else {
            VStack(spacing: 5) {
                Text(session.status).font(.system(size: 17, weight: .medium))
                if session.phase == .idle {
                    Text(String(localized: "Choose the spoken language and click Start"))
                        .font(.system(size: 13)).foregroundStyle(.secondary)
                }
            }
            .multilineTextAlignment(.center)
        }
    }

    var body: some View {
        GeometryReader { area in
            let compact = area.size.width < 720
            VStack(spacing: 0) {
                controls(compact: compact)
                if session.settings { appearance(compact: compact) }
                if session.history {
                    let available = area.size.height - session.settingsHeight - session.defaultHeight
                    History(session: session).frame(height: max(session.historyHeight, available))
                }
                subtitles.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
        }
        .foregroundStyle(.white)
        .tint(mint)
        .background(Color(red: 0.035, green: 0.055, blue: 0.085).opacity(opacity),
                    in: RoundedRectangle(cornerRadius: 20))
        .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(.white.opacity(0.16)))
        .overlay(alignment: .bottomTrailing) {
            Path { path in
                path.move(to: CGPoint(x: 0, y: 10))
                path.addLine(to: CGPoint(x: 10, y: 0))
                path.move(to: CGPoint(x: 5, y: 10))
                path.addLine(to: CGPoint(x: 10, y: 5))
            }
            .stroke(.white.opacity(0.45), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
            .frame(width: 10, height: 10).padding(7)
            .allowsHitTesting(false)
        }
        .frame(minWidth: Session.minimumWidth, minHeight: session.minimumHeight)
        .preferredColorScheme(.dark)
    }
}
