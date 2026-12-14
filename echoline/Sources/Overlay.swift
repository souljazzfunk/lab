import SwiftUI

private let mint = Color(red: 0.46, green: 0.94, blue: 0.81)

private struct LatestLines: TextRenderer {
    func draw(layout: Text.Layout, in context: inout GraphicsContext) {
        for line in layout.suffix(2) { context.draw(line) }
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
                Label("字幕履歴", systemImage: "clock.arrow.circlepath")
                    .font(.headline)
                Spacer()
                Text("直近60秒を再生できます").foregroundStyle(.secondary)
                Button("最新に戻る", action: session.showHistory)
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
                                Text(line.text)
                                    .font(.system(size: max(16, session.size * 0.72)))
                                    .lineSpacing(3)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.top, 2)
                                IconButton("play.fill", "ここを聞き直す") { session.replay(line) }
                                    .disabled(!session.available(line))
                                IconButton("doc.on.doc", "字幕をコピー") {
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
        .frame(height: 244)
        .padding(.vertical, 8)
    }
}

struct Overlay: View {
    @ObservedObject var session: Session
    let hide: () -> Void
    @AppStorage("opacity") var opacity = 0.88

    private var status: some View {
        HStack(spacing: 7) {
            HStack(spacing: 3) {
                ForEach(0..<5) { i in
                    let weight = [0.35, 0.7, 1.0, 0.55, 0.28][i]
                    let amplitude = session.monitoring ? min(1, sqrt(Double(session.level) * 5)) : 0.82
                    Capsule().fill(mint).frame(width: 3, height: 4 + 18 * weight * amplitude)
                }
            }
            .animation(.easeOut(duration: 0.11), value: session.level)
            Text(session.monitoring ? "LIVE" : "EchoLine")
                .font(.system(size: 13, weight: .bold, design: .rounded))
                .tracking(0.5)
            if session.monitoring {
                Text(String(format: "%02d:%02d", Int(session.time) / 60, Int(session.time) % 60))
                    .monospacedDigit().foregroundStyle(.secondary)
            }
        }
        .foregroundStyle(mint)
        .gesture(WindowDragGesture())
        .help("ドラッグで移動")
    }

    private var controls: some View {
        HStack(spacing: 5) {
            status
            Spacer(minLength: 4)
            if session.playing != nil {
                Button(action: session.stopReplay) {
                    Label("再生停止", systemImage: "stop.fill").foregroundStyle(mint)
                }.buttonStyle(.plain)
            } else {
                IconButton("gobackward.10", "直前の10秒を聞き直す", action: session.rewind)
                    .disabled(!session.canReplay)
            }
            IconButton("clock.arrow.circlepath", "字幕履歴を切り替える", action: session.showHistory)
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
            .help("音声の言語")
            Menu {
                Button("文字を大きく") { session.size += 2 }.disabled(session.size >= 39)
                Button("文字を小さく") { session.size -= 2 }.disabled(session.size <= 17)
                Picker("背景の濃さ", selection: $opacity) {
                    Text("薄い").tag(0.65)
                    Text("標準").tag(0.88)
                    Text("濃い").tag(0.98)
                }
                Divider()
                Button("録音の許可を確認…") {
                    if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
                        NSWorkspace.shared.open(url)
                    }
                }
                Button("履歴と音声を消去", action: session.clear)
                    .disabled(session.phase != .idle)
                Button("EchoLineを終了") { NSApp.terminate(nil) }
            } label: {
                Image(systemName: "slider.horizontal.3").frame(width: 24)
            }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .help("字幕の設定")
            Button(action: session.toggle) {
                HStack(spacing: 5) {
                    Image(systemName: session.phase == .idle ? "play.fill" : "stop.fill")
                        .font(.system(size: 10))
                    Text(session.phase == .idle ? "開始" : "停止").fontWeight(.semibold)
                }
                .foregroundStyle(session.phase == .idle ? .black : .white)
                .padding(.horizontal, 13).frame(height: 28)
                .background(session.phase == .idle ? mint : .white.opacity(0.13), in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(session.phase == .stopping)
            IconButton("xmark", "隠す（メニューバーから再表示）", action: hide)
        }
        .frame(height: 32)
    }

    @ViewBuilder private var subtitles: some View {
        if let error = session.error {
            HStack {
                Image(systemName: "exclamationmark.circle").foregroundStyle(.orange)
                Text(error).font(.system(size: 14)).lineLimit(3)
                IconButton("xmark", "閉じる") { session.error = nil }
            }
        } else if !session.liveText.isEmpty && (session.monitoring || session.phase == .idle) {
            Text(session.liveText)
                .font(.system(size: session.size, weight: .semibold))
                .lineSpacing(3)
                .multilineTextAlignment(.center)
                .textRenderer(LatestLines())
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxHeight: session.size * 2.85, alignment: .bottom)
                .clipped()
        } else {
            VStack(spacing: 5) {
                Text(session.status).font(.system(size: 17, weight: .medium))
                if session.phase == .idle {
                    Text("音声の言語を選んで「開始」をクリック")
                        .font(.system(size: 13)).foregroundStyle(.secondary)
                }
            }
            .multilineTextAlignment(.center)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            controls
            if session.history { History(session: session) }
            subtitles.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        .foregroundStyle(.white)
        .tint(mint)
        .background(Color(red: 0.035, green: 0.055, blue: 0.085).opacity(opacity),
                    in: RoundedRectangle(cornerRadius: 20))
        .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(.white.opacity(0.16)))
        .preferredColorScheme(.dark)
    }
}
