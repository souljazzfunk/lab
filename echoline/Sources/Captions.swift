import Foundation
import Speech

struct Caption: Identifiable, Equatable {
    var start: Double
    var end: Double
    var text: String
    var speaker: Int?
    var words: [Word] = []

    struct Word: Equatable {
        var start: Double
        var end: Double
        var text: String
    }

    func attributed(to turns: [SpeakerTurn]) -> [Caption] {
        guard !words.isEmpty, let first = turns.first, let last = turns.last,
              end >= first.start, start <= last.end + 0.5 else { return [self] }
        var parts: [Caption] = []
        for word in words {
            let middle = (word.start + word.end) / 2
            let voice = turns.first { $0.start <= middle && middle <= $0.end }?.speaker
                ?? parts.last?.speaker ?? (middle < first.start ? speaker : nil)
            if let index = parts.indices.last, voice == parts[index].speaker || parts[index].speaker == nil {
                parts[index].end = word.end
                parts[index].speaker = voice
                parts[index].words.append(word)
                parts[index].text += word.text
            } else {
                parts.append(Caption(start: word.start, end: word.end, text: word.text,
                                     speaker: voice, words: [word]))
            }
        }
        return parts.compactMap { part in
            var part = part
            part.text = part.text.trimmingCharacters(in: .whitespacesAndNewlines)
            return part.text.isEmpty ? nil : part
        }
    }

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
                line.words.append(Word(start: start, end: line.end, text: token))
            } else if !line.words.isEmpty {
                line.words[line.words.count - 1].text += token
            } else {
                line.words.append(Word(start: line.start, end: line.start, text: token))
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
    private var phrases: [Caption] = []
    private(set) var lines: [Caption] = []
    private var finalCount = 0
    private var turns: [SpeakerTurn] = []

    // Keep the original recognition phrases so revised speaker boundaries
    // can join as well as split lines without changing the recognition cursor.
    mutating func assign(_ updates: [SpeakerTurn]) {
        guard let start = updates.first?.start else { return }
        turns.removeAll { $0.start >= start || $0.end < start - 60 }
        if let last = turns.last, last.end > start { turns[turns.count - 1].end = start }
        turns.append(contentsOf: updates)
        refresh(from: start)
    }

    private mutating func refresh(from start: Double) {
        let recent = phrases.reversed().prefix { $0.end >= start }.reversed()
        let boundary = min(start, recent.first?.start ?? start)
        while let last = lines.last, last.start >= boundary { lines.removeLast() }
        lines.append(contentsOf: recent.flatMap { $0.attributed(to: turns) })
        if lines.count > 1_000 { lines.removeFirst(lines.count - 1_000) }
    }

    // A new hypothesis replaces the volatile suffix from its start time.
    // Empty results revoke earlier guesses for that phrase.
    mutating func receive(_ update: [Caption], from start: Double, final: Bool) {
        var changed = start
        while phrases.count > finalCount, let last = phrases.last, last.end > start + 0.0001 || last.start >= start {
            changed = min(changed, phrases.removeLast().start)
        }
        phrases.append(contentsOf: update)
        refresh(from: changed)
        if final { seal() }
    }

    mutating func seal() {
        if phrases.count > 1_000 { phrases.removeFirst(phrases.count - 1_000) }
        finalCount = phrases.count
    }

    func at(_ seconds: Double) -> Caption? {
        lines.last { $0.start <= seconds } ?? lines.first
    }

    func liveText(since origin: Double) -> String {
        guard let latest = lines.last else { return "" }
        var text = latest.text
        var start = latest.start
        for line in lines.dropLast().reversed() {
            if line.start < origin || text.count >= 100 || start - line.end > 3 || line.speaker != latest.speaker { break }
            text = line.text + " " + text
            start = line.start
        }
        return text
    }
}
