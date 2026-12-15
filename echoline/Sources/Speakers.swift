import AVFoundation
import CoreML

struct SpeakerTurn {
    var start: Double
    var end: Double
    var speaker: Int
}

// Community-1 assigns up to three local slots per 10 s window. Align them
// across overlapping windows using shared speech time and voice embeddings.
actor SpeakerTracker {
    private let segmentation: MLModel
    private let bank: MLModel
    private let embedding: MLModel
    private var profiles: [Int: [Float]] = [:]
    private var previous: [SpeakerTurn] = []
    private let frameSeconds = 0.016875

    static func load() async throws -> SpeakerTracker {
        guard let directory = Bundle.main.resourceURL else { throw AudioError.format }
        return try SpeakerTracker(directory: directory)
    }

    init(directory: URL) throws {
        let config = MLModelConfiguration()
        config.computeUnits = .cpuAndNeuralEngine
        func model(_ name: String) throws -> MLModel {
            try MLModel(contentsOf: directory.appendingPathComponent(name + ".mlmodelc"), configuration: config)
        }
        segmentation = try model("Segmentation")
        bank = try model("FBank")
        embedding = try model("Embedding")
    }

    private func predict(_ model: MLModel, _ input: [String: MLMultiArray], _ output: String) throws -> MLMultiArray {
        let values = try MLDictionaryFeatureProvider(dictionary: input)
        guard let result = try model.prediction(from: values).featureValue(for: output)?.multiArrayValue
        else { throw AudioError.format }
        return result
    }

    private func waveform(_ samples: [Float], rate: Double) throws -> MLMultiArray {
        guard let source = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1),
              let target = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1),
              let converter = AVAudioConverter(from: source, to: target),
              let input = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: AVAudioFrameCount(samples.count)),
              let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: 160_000)
        else { throw AudioError.format }
        input.frameLength = input.frameCapacity
        input.floatChannelData![0].update(from: samples, count: samples.count)
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, state in
            if supplied {
                state.pointee = .endOfStream
                return nil
            }
            supplied = true
            state.pointee = .haveData
            return input
        }
        guard status != .error else { throw AudioError.format }
        let audio = try MLMultiArray(shape: [1, 1, 160000], dataType: .float32)
        let data = audio.dataPointer.assumingMemoryBound(to: Float.self)
        data.update(repeating: 0, count: audio.count)
        data.update(from: output.floatChannelData![0], count: Int(output.frameLength))
        return audio
    }

    private func normalized(_ vector: [Float]) -> [Float] {
        let length = sqrt(vector.reduce(Float.zero) { $0 + $1 * $1 })
        return vector.map { $0 / max(length, 0.000001) }
    }

    private func speaker(for vector: [Float], turns: [SpeakerTurn], excluding used: Set<Int>) -> Int {
        let duration = turns.reduce(0.0) { $0 + $1.end - $1.start }
        var votes: [Int: Double] = [:]
        for turn in turns {
            for old in previous {
                let overlap = min(turn.end, old.end) - max(turn.start, old.start)
                if overlap > 0 { votes[old.speaker, default: 0] += overlap }
            }
        }
        var best: Int?
        var score: Float = 0.48
        for (id, profile) in profiles where !used.contains(id) {
            let similarity = zip(vector, profile).reduce(Float.zero) { $0 + $1.0 * $1.1 }
            // A shared half second anchors even a short, uncertain utterance.
            let overlap = Float(min(1, (votes[id] ?? 0) / 0.5))
            let rank = similarity + overlap * 0.65
            if rank > score {
                score = rank
                best = id
            }
        }
        if let best, let profile = profiles[best] {
            if duration >= 1.5 {
                profiles[best] = normalized(zip(profile, vector).map { $0 * 0.8 + $1 * 0.2 })
            }
            return best
        }
        let next = profiles.count + 1
        profiles[next] = vector
        return next
    }

    func analyze(_ recording: ReplayBuffer, origin: Double) throws -> [SpeakerTurn] {
        let end = recording.duration
        let start = max(0, end - 10)
        guard end >= 0.6, let samples = recording.read(from: start, to: end) else { return [] }
        let audio = try waveform(samples, rate: recording.sampleRate)
        let scores = try predict(segmentation, ["audio": audio], "log_probs")
        guard scores.count == 589 * 7 else { throw AudioError.format }

        // Powerset classes 0 and 4...6 are silence and overlapping voices.
        // Use only single-speaker frames to learn the voice of each person.
        var slots: [Int: [Int]] = [:]
        for i in 0..<589 where Double(i) * frameSeconds + 0.03 < end - start {
            let best = (0..<7).max { scores[i * 7 + $0].floatValue < scores[i * 7 + $1].floatValue }!
            if (1...3).contains(best) { slots[best, default: []].append(i) }
        }
        let active = slots.values.filter { $0.count >= 25 }.sorted { $0[0] < $1[0] }
        guard !active.isEmpty else { return [] }
        let features = try predict(bank, ["audio": audio], "fbank_features")
        var results: [SpeakerTurn] = []
        var assigned = Set<Int>()
        for indices in active {
            let weights = try MLMultiArray(shape: [1, 589], dataType: .float32)
            weights.dataPointer.assumingMemoryBound(to: Float.self).update(repeating: 0, count: weights.count)
            var turns: [SpeakerTurn] = []
            for i in indices {
                weights[i] = 1
                let time = origin + start + Double(i) * frameSeconds + 0.03
                if let last = turns.last, time - last.end < 0.09 {
                    turns[turns.count - 1].end = time + frameSeconds
                } else {
                    turns.append(SpeakerTurn(start: time, end: time + frameSeconds, speaker: 0))
                }
            }
            let vector = try predict(embedding, ["fbank_features": features, "weights": weights], "embedding")
            let voice = normalized((0..<vector.count).map { vector[$0].floatValue })
            let id = speaker(for: voice, turns: turns, excluding: assigned)
            assigned.insert(id)
            for var turn in turns where turn.end - turn.start > 0.12 {
                turn.speaker = id
                results.append(turn)
            }
        }
        previous = results.sorted { $0.start < $1.start }
        return previous
    }
}
