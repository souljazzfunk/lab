import AVFoundation

// One minute of mono Float32 samples. The writer runs on the audio processing
// queue and the UI reads snapshots, never the live storage.
final class ReplayBuffer: @unchecked Sendable {
    let sampleRate: Double
    private let lock = NSLock()
    private var samples: [Float]
    private var count = 0

    init(sampleRate: Double) {
        self.sampleRate = sampleRate
        samples = Array(repeating: 0, count: Int(sampleRate * 60))
    }

    var duration: Double { lock.withLock { Double(count) / sampleRate } }

    func append(_ input: UnsafeBufferPointer<Float>) {
        lock.withLock {
            var copied = 0
            while copied < input.count {
                let index = count % samples.count
                let chunk = min(samples.count - index, input.count - copied)
                samples.replaceSubrange(index..<(index + chunk), with: input[copied..<(copied + chunk)])
                count += chunk
                copied += chunk
            }
        }
    }

    func read(from start: Double, to end: Double) -> [Float]? {
        lock.withLock {
            let lower = max(0, Int(start * sampleRate))
            let upper = min(count, Int(end * sampleRate))
            guard lower >= count - samples.count, upper > lower else { return nil }
            let index = lower % samples.count
            let length = upper - lower
            let first = min(samples.count - index, length)
            return Array(samples[index..<(index + first)]) + samples.prefix(length - first)
        }
    }
}

@MainActor
final class ReplayPlayer {
    private let engine = AVAudioEngine()
    private let node = AVAudioPlayerNode()
    private var generation = 0

    init() {
        engine.attach(node)
        // Register our output with Core Audio before looking up the process
        // to exclude from the global tap.
        _ = engine.outputNode
    }

    func stop() {
        generation += 1
        node.stop()
        engine.stop()
    }

    func play(_ samples: [Float], sampleRate: Double, completion: @escaping @MainActor () -> Void) throws {
        stop()
        let length = AVAudioFrameCount(samples.count)
        guard let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: length),
              let output = buffer.floatChannelData?[0] else { throw AudioError.format }
        buffer.frameLength = length
        output.update(from: samples, count: samples.count)
        engine.connect(node, to: engine.mainMixerNode, format: format)
        try engine.start()
        let current = generation
        node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in
                guard let self, current == self.generation else { return }
                self.stop()
                completion()
            }
        }
        node.play()
    }
}
