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
    @Published var settings = false
    @Published var speakerError = false
    @Published var focus: Double?
    @Published var playing: Double?
    @Published var lastSound = 0.0

    private let capture = SystemAudio()
    private let player = ReplayPlayer()
    private var task: Task<Void, Never>?
    private var recording: ReplayBuffer?
    private var tracker: SpeakerTracker?
    private var origin = 0.0
    private var restart = false

    var canReplay: Bool { recording != nil && time > origin + 0.15 }
    var hasHistory: Bool { !transcript.lines.isEmpty }
    var monitoring: Bool { phase == .live }

    static let minimumWidth: Double = 520
    var settingsHeight: Double { settings ? 54 : 0 }
    var historyHeight: Double { history ? 260 : 0 }
    var extraHeight: Double { historyHeight + settingsHeight }
    var minimumHeight: Double { max(128, 64 + size * 1.5) + extraHeight }
    var defaultHeight: Double { 88 + size * 2.85 }

    var status: String {
        switch phase {
        case .preparing: String(localized: "Preparing speech recognition…")
        case .downloading: String(localized: "Downloading the speech model from Apple…")
        case .stopping: String(localized: "Finishing the last caption…")
        case .live:
            if time - lastSound > 8 {
                String(localized: "Waiting for audio. If you hear sound, check recording permissions.")
            } else {
                String(localized: "Listening for audio on your Mac…")
            }
        case .idle: String(localized: "Live captions for videos and calls on your Mac")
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
                let labels = Task { await self.followSpeakers(pipeline.replay) }
                defer { labels.cancel() }
                try await speech.run(audio: audio, pipeline: pipeline) { seconds, peak in
                    self.time = self.origin + seconds
                    self.level = peak
                    if peak > 0.001 { self.lastSound = self.time }
                } receive: { result in
                    let lines = Caption.lines(from: result, offset: self.origin)
                    self.transcript.receive(lines, from: self.origin + result.range.start.seconds,
                                            final: result.isFinal)
                }
                labels.cancel()
                await labels.value
                if let tracker, let turns = try? await tracker.analyze(pipeline.replay, origin: origin) {
                    transcript.assign(turns)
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

    private func followSpeakers(_ audio: ReplayBuffer) async {
        speakerError = false
        do {
            if tracker == nil {
                let loaded = try await SpeakerTracker.load()
                try Task.checkCancellation()
                tracker = loaded
            }
            guard let tracker else { return }
            while !Task.isCancelled {
                try await Task.sleep(for: .seconds(1))
                if time - lastSound > 10 { continue }
                let turns = try await tracker.analyze(audio, origin: origin)
                try Task.checkCancellation()
                transcript.assign(turns)
            }
        } catch {
            if !Task.isCancelled { speakerError = true }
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
        tracker = nil
        speakerError = false
        transcript = Transcript()
        origin = 0
        time = 0
        history = false
        focus = nil
        error = nil
    }
}
