import AVFoundation

@main
struct Checks {
    static func main() throws {
        var transcript = Transcript()
        let first = Caption(start: 0, end: 1, text: "こんにちは。")
        let second = Caption(start: 1.2, end: 2, text: "世界")
        transcript.receive([first], from: 0, final: true)
        transcript.receive([second], from: 1, final: false)
        transcript.receive([second], from: 1, final: false)
        precondition(transcript.lines == [first, second])
        transcript.receive([], from: 1, final: false)
        precondition(transcript.lines == [first])
        transcript.receive([second], from: 1, final: true)
        precondition(transcript.at(0.99) == first)
        precondition(transcript.at(1.2) == second)
        precondition(transcript.liveText(since: 1) == second.text)

        var conversation = Transcript()
        let exchange = Caption(start: 0, end: 3, text: "Hello. Hi!", words: [
            .init(start: 0, end: 1, text: "Hello."), .init(start: 2, end: 3, text: " Hi!")
        ])
        let turns = [SpeakerTurn(start: 0, end: 1.2, speaker: 1),
                     SpeakerTurn(start: 1.7, end: 3, speaker: 2)]
        conversation.receive([exchange], from: 0, final: false)
        conversation.assign(turns)
        precondition(conversation.lines.map(\.speaker) == [1, 2])
        precondition(conversation.liveText(since: 0) == "Hi!")
        conversation.receive([exchange], from: 0, final: true)
        precondition(conversation.lines.map(\.text) == ["Hello.", "Hi!"])
        conversation.assign([SpeakerTurn(start: 0, end: 3, speaker: 1)])
        precondition(conversation.lines.map(\.text) == ["Hello. Hi!"])

        for i in 2...1_020 {
            let line = Caption(start: Double(i), end: Double(i + 1), text: "Line \(i)")
            transcript.receive([line], from: line.start, final: true)
        }
        precondition(transcript.lines.count == 1_000 && transcript.lines.first?.start == 21)

        let ring = ReplayBuffer(sampleRate: 2)
        (0..<115).map(Float.init).withUnsafeBufferPointer { ring.append($0) }
        (115..<130).map(Float.init).withUnsafeBufferPointer { ring.append($0) }
        precondition(ring.duration == 65)
        precondition(ring.read(from: 4, to: 6) == nil)
        precondition(ring.read(from: 55, to: 67) == (110..<130).map(Float.init))

        // The tap and the recognizer use different rates. Converting each
        // packet independently must not accumulate padding or drop samples.
        for rate in [44_100.0, 48_000.0] {
            let source = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1)!
            let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000,
                                       channels: 1, interleaved: true)!
            let pipeline = try AudioPipeline(source: source, target: target)
            let packet = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: 512)!
            packet.frameLength = 512
            packet.floatChannelData![0].initialize(repeating: 0.2, count: 512)
            var frames = 0
            for _ in 0..<500 {
                frames += Int(try pipeline.convert(packet)?.frameLength ?? 0)
            }
            precondition(abs(Double(frames) - 16_000 * pipeline.replay.duration) < 100)
            precondition(pipeline.peak == 0.2)
        }
        print("Transcript, replay and resampling checks passed")
    }
}
