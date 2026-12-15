import Speech
import AVFoundation

struct Recognition {
    let transcriber: SpeechTranscriber
    let analyzer: SpeechAnalyzer
    let format: AVAudioFormat

    static func prepare(language: String, downloading: @MainActor () -> Void) async throws -> Recognition {
        guard SpeechTranscriber.isAvailable,
              let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: language))
        else { throw AudioError.unavailable }
        let transcriber = SpeechTranscriber(locale: locale, preset: .timeIndexedProgressiveTranscription)
        let reserved = await AssetInventory.reservedLocales
        if reserved.count >= AssetInventory.maximumReservedLocales, !reserved.contains(locale),
           await AssetInventory.status(forModules: [transcriber]) != .installed,
           let unused = reserved.first {
            await AssetInventory.release(reservedLocale: unused)
        }
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            await downloading()
            try await request.downloadAndInstall()
        }
        try Task.checkCancellation()
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber])
        else { throw AudioError.format }
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        try await analyzer.prepareToAnalyze(in: format)
        return Recognition(transcriber: transcriber, analyzer: analyzer, format: format)
    }

    func run(audio: AsyncThrowingStream<AVAudioPCMBuffer, Error>, pipeline: AudioPipeline,
             progress: @escaping @MainActor (Double, Float) -> Void,
             receive: @escaping @MainActor (SpeechTranscriber.Result) -> Void) async throws {
        let (stream, input) = AsyncStream<AnalyzerInput>.makeStream(bufferingPolicy: .bufferingOldest(512))
        try await analyzer.start(inputSequence: stream)
        do {
            try await withThrowingTaskGroup(of: Void.self) { group in
                group.addTask {
                    for try await result in transcriber.results { await receive(result) }
                }
                group.addTask {
                    var nextTick = 0.0
                    for try await buffer in audio {
                        if let converted = try pipeline.convert(buffer),
                           case .dropped = input.yield(AnalyzerInput(buffer: converted)) {
                            throw AudioError.overload
                        }
                        let time = pipeline.replay.duration
                        if time >= nextTick {
                            await progress(time, pipeline.peak)
                            nextTick = time + 0.1
                        }
                    }
                    input.finish()
                    try await analyzer.finalizeAndFinishThroughEndOfInput()
                }
                do {
                    while try await group.next() != nil {}
                } catch {
                    group.cancelAll()
                    input.finish()
                    await analyzer.cancelAndFinishNow()
                    throw error
                }
            }
        } catch {
            input.finish()
            await analyzer.cancelAndFinishNow()
            throw error
        }
    }
}
