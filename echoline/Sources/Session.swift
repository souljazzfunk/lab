import AppKit
import Speech
import SwiftUI

@MainActor
final class Session: ObservableObject {
    enum Phase { case idle, preparing, downloading, live, stopping }
    static let languages = ["ja-JP": "日本語", "en-US": "English", "ko-KR": "한국어",
                            "zh-CN": "中文", "fr-FR": "Français", "es-ES": "Español", "de-DE": "Deutsch"]

    @Published var language = UserDefaults.standard.string(forKey: "language") ?? "ja-JP" {
        didSet { UserDefaults.standard.set(language, forKey: "language") }
    }
    @Published var size = UserDefaults.standard.object(forKey: "size") as? Double ?? 25 {
        didSet { UserDefaults.standard.set(size, forKey: "size") }
    }
    @Published var phase = Phase.idle
    @Published var transcript = Transcript()
    @Published var time = 0.0
    @Published var level: Float = 0
    @Published var error: String?
    @Published var history = false
    @Published var focus: Double?
    @Published var playing: Double?
    @Published var lastSound = 0.0

    private let capture = SystemAudio()
    private let player = ReplayPlayer()
    private var task: Task<Void, Never>?
    private var recording: ReplayBuffer?
    private var origin = 0.0
    private var restart = false

    var canReplay: Bool { recording != nil && time > origin + 0.15 }
    var hasHistory: Bool { !transcript.lines.isEmpty }
    var monitoring: Bool { phase == .live }
    var height: Double { 88 + size * 2.85 + (history ? 260 : 0) }

    var status: String {
        switch phase {
        case .preparing: "音声認識を準備中…"
        case .downloading: "Appleの音声認識モデルをダウンロード中…"
        case .stopping: "最後の字幕を確定中…"
        case .live:
            if time - lastSound > 8 {
                "音声を待っています。音が出ている場合は録音の許可を確認してください。"
            } else {
                "Macで再生中の音声を待っています…"
            }
        case .idle: "Macで再生する動画や通話に字幕をつけます"
        }
    }

    var liveText: String {
        guard let latest = transcript.lines.last, latest.start >= origin else { return "" }
        if monitoring && time - latest.end > 8 { return "" }
        return transcript.liveText(since: origin)
    }

    func selectLanguage(_ code: String) {
        guard code != language else { return }
        language = code
        if monitoring {
            restart = true
            stop()
        }
    }

    func toggle() {
        if phase == .idle { start() } else { stop() }
    }

    private func start() {
        stopReplay()
        phase = .preparing
        error = nil
        task = Task {
            do {
                let speech = try await Recognition.prepare(language: language) {
                    if !Task.isCancelled { self.phase = .downloading }
                }
                try Task.checkCancellation()
                let format = try capture.prepare()
                let pipeline = try AudioPipeline(source: format, target: speech.format)
                let audio = try capture.start(format: format)
                origin = max(time, transcript.lines.last?.end ?? 0)
                time = origin
                lastSound = origin
                recording = pipeline.replay
                phase = .live
                try await speech.run(audio: audio, pipeline: pipeline) { seconds, peak in
                    self.time = self.origin + seconds
                    self.level = peak
                    if peak > 0.001 { self.lastSound = self.time }
                } receive: { result in
                    let lines = Caption.lines(from: result, offset: self.origin)
                    self.transcript.receive(lines, from: self.origin + result.range.start.seconds,
                                            final: result.isFinal)
                }
            } catch {
                if !Task.isCancelled { self.error = error.localizedDescription }
            }
            capture.stop()
            if let recording { time = origin + recording.duration }
            transcript.seal()
            phase = .idle
            task = nil
            level = 0
            if restart {
                restart = false
                start()
            }
        }
    }

    func stop() {
        stopReplay()
        if phase == .live {
            phase = .stopping
            capture.stop()
        } else if phase == .downloading || phase == .preparing {
            task?.cancel()
            phase = .stopping
        }
    }

    func showHistory() {
        if history {
            stopReplay()
            history = false
        } else {
            focus = transcript.lines.last?.id
            history = true
        }
    }

    func rewind() {
        let start = max(origin, time - 10)
        focus = transcript.at(start)?.id
        if hasHistory { history = true }
        play(from: start, to: time)
    }

    func available(_ line: Caption) -> Bool {
        line.start >= origin && line.start > time - 59.7 && line.start < time
    }

    func replay(_ line: Caption) {
        focus = line.id
        play(from: max(origin, line.start - 0.15), to: line.end + 0.3)
    }

    private func play(from start: Double, to end: Double) {
        stopReplay()
        guard let recording, let samples = recording.read(from: start - origin, to: end - origin) else { return }
        do {
            try player.play(samples, sampleRate: recording.sampleRate) { self.playing = nil }
            playing = start
        } catch {
            self.error = error.localizedDescription
        }
    }

    func stopReplay() {
        player.stop()
        playing = nil
    }

    func clear() {
        guard phase == .idle else { return }
        stopReplay()
        recording = nil
        transcript = Transcript()
        origin = 0
        time = 0
        history = false
        focus = nil
        error = nil
    }
}
