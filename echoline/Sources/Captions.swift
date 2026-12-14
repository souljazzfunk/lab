import Foundation
import Speech

struct Caption: Identifiable, Equatable {
    var start: Double
    var end: Double
    var text: String

    var id: Double { start }
    var timestamp: String {
        let seconds = Int(start)
        return String(format: "%02d:%02d", seconds / 60, seconds % 60)
    }

    // Keep long, continuously revised utterances readable and individually replayable.
    static func lines(from result: SpeechTranscriber.Result, offset: Double) -> [Caption] {
        var lines: [Caption] = []
        var line = Caption(start: offset + result.range.start.seconds,
                           end: offset + result.range.end.seconds, text: "")
        for run in result.text.runs {
            let token = String(result.text[run.range].characters)
            if let range = run.audioTimeRange {
                let start = offset + range.start.seconds
                let sentenceEnd = line.text.last.map { "。！？!?".contains($0) } ?? false
                if start > line.start && (sentenceEnd || start - line.start >= 6 || line.text.count >= 70) {
                    lines.append(line)
                    line = Caption(start: start, end: start, text: "")
                }
                line.end = offset + range.end.seconds
            }
            line.text += token
        }
        lines.append(line)
        return lines.compactMap { line in
            var line = line
            line.text = line.text.trimmingCharacters(in: .whitespacesAndNewlines)
            return line.text.isEmpty ? nil : line
        }
    }
}

struct Transcript {
    private(set) var lines: [Caption] = []
    private var finalCount = 0

    // A new hypothesis replaces the volatile suffix from its start time.
    // Empty results revoke earlier guesses for that phrase.
    mutating func receive(_ update: [Caption], from start: Double, final: Bool) {
        while lines.count > finalCount, let last = lines.last, last.end > start + 0.0001 || last.start >= start {
            lines.removeLast()
        }
        lines.append(contentsOf: update)
        if final { seal() }
    }

    mutating func seal() {
        if lines.count > 1_000 { lines.removeFirst(lines.count - 1_000) }
        finalCount = lines.count
    }

    func at(_ seconds: Double) -> Caption? {
        lines.last { $0.start <= seconds } ?? lines.first
    }

    func liveText(since origin: Double) -> String {
        guard let latest = lines.last else { return "" }
        var text = latest.text
        var start = latest.start
        for line in lines.dropLast().reversed() {
            if line.start < origin || text.count >= 100 || start - line.end > 3 { break }
            text = line.text + " " + text
            start = line.start
        }
        return text
    }
}
