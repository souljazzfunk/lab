import AVFoundation
import CoreAudio

enum AudioError: LocalizedError {
    case capture, format, overload, unavailable

    var errorDescription: String? {
        switch self {
        case .capture: String(localized: "Allow EchoLine in System Settings → Screen & System Audio Recording, then restart captions.")
        case .format: String(localized: "Audio conversion failed. Check the output device.")
        case .overload: String(localized: "Audio processing fell behind. Start captions again.")
        case .unavailable: String(localized: "This Mac cannot transcribe the selected language.")
        }
    }
}

final class SystemAudio {
    private let system = AudioHardwareSystem.shared
    private var tap: AudioHardwareTap?
    private var device: AudioHardwareAggregateDevice?
    private var io: AudioDeviceIOProcID?
    private var input: AsyncThrowingStream<AVAudioPCMBuffer, Error>.Continuation?

    func prepare() throws -> AVAudioFormat {
        guard let ownProcess = try system.process(for: getpid()) else { throw AudioError.capture }
        let description = CATapDescription(monoGlobalTapButExcludeProcesses: [ownProcess.id])
        description.name = "EchoLine"
        description.isPrivate = true
        description.muteBehavior = .unmuted
        guard let tap = try system.makeProcessTap(description: description) else { throw AudioError.capture }
        self.tap = tap
        let settings: [String: Any] = [
            kAudioAggregateDeviceNameKey: "EchoLine",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceTapListKey: [[
                kAudioSubTapUIDKey: try tap.uid,
                kAudioSubTapDriftCompensationKey: true
            ]]
        ]
        guard let device = try system.makeAggregateDevice(description: settings) else { throw AudioError.capture }
        self.device = device
        var stream = try tap.format
        guard let format = AVAudioFormat(streamDescription: &stream),
              format.channelCount == 1, format.commonFormat == .pcmFormatFloat32,
              format.sampleRate > 0 else { throw AudioError.format }
        return format
    }

    func start(format: AVAudioFormat) throws -> AsyncThrowingStream<AVAudioPCMBuffer, Error> {
        guard let device else { throw AudioError.capture }
        let (stream, input) = AsyncThrowingStream<AVAudioPCMBuffer, Error>.makeStream(
            bufferingPolicy: .bufferingOldest(256)
        )
        self.input = input
        let status = AudioDeviceCreateIOProcIDWithBlock(&io, device.id, nil) { _, data, _, _, _ in
            // The tap owns its memory only until the callback returns.
            let audio = data.pointee.mBuffers
            guard let source = audio.mData, audio.mDataByteSize > 0 else { return }
            let frames = audio.mDataByteSize / UInt32(MemoryLayout<Float>.size)
            guard let copy = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames),
                  let target = copy.floatChannelData?[0] else { return }
            copy.frameLength = frames
            memcpy(target, source, Int(frames) * MemoryLayout<Float>.size)
            if case .dropped = input.yield(copy) { input.finish(throwing: AudioError.overload) }
        }
        guard status == noErr, let io else { throw AudioError.capture }
        try device.start(IOProcID: io)
        return stream
    }

    func stop() {
        input?.finish()
        input = nil
        if let device {
            if let io {
                try? device.stop(IOProcID: io)
                AudioDeviceDestroyIOProcID(device.id, io)
                self.io = nil
            }
            try? system.destroyAggregateDevice(device)
            self.device = nil
        }
        if let tap {
            try? system.destroyProcessTap(tap)
            self.tap = nil
        }
    }

    deinit { stop() }
}

final class AudioPipeline {
    let replay: ReplayBuffer
    private let converter: AVAudioConverter
    private(set) var peak: Float = 0

    init(source: AVAudioFormat, target: AVAudioFormat) throws {
        guard let converter = AVAudioConverter(from: source, to: target) else { throw AudioError.format }
        self.converter = converter
        replay = ReplayBuffer(sampleRate: source.sampleRate)
    }

    func convert(_ audio: AVAudioPCMBuffer) throws -> AVAudioPCMBuffer? {
        guard let data = audio.floatChannelData?[0] else { throw AudioError.format }
        let samples = UnsafeBufferPointer(start: data, count: Int(audio.frameLength))
        replay.append(samples)
        peak = max(peak * 0.88, samples.reduce(Float.zero) { max($0, abs($1)) })

        let format = converter.outputFormat
        let ratio = format.sampleRate / audio.format.sampleRate
        let frames = AVAudioFrameCount(ceil(Double(audio.frameLength) * ratio)) + 16
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else {
            throw AudioError.format
        }
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, state in
            if supplied {
                state.pointee = .noDataNow
                return nil
            }
            supplied = true
            state.pointee = .haveData
            return audio
        }
        if let error { throw error }
        guard status != .error else { throw AudioError.format }
        return output.frameLength == 0 ? nil : output
    }
}
