import AVFoundation
import Observation
import Speech
import SwiftUI
import UIKit

/// On-device voice dictation for iOS Lead & reply composers using Apple's native Speech + AVAudioEngine.
/// Requests `requiresOnDeviceRecognition = true` whenever the device supports local recognition.
@MainActor
@Observable
final class VoiceInputController {
    private(set) var isListening = false
    private(set) var audioLevel: Float = 0
    private(set) var errorMessage: String? = nil
    private(set) var isUsingOnDevice = false

    private var speechRecognizer: SFSpeechRecognizer?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var audioEngine: AVAudioEngine?
    private var activeToken = UUID()
    private var prefixText = ""
    private var onUpdateText: ((String) -> Void)?

    init() {
        let recognizer = SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
        self.speechRecognizer = recognizer
        self.isUsingOnDevice = recognizer?.supportsOnDeviceRecognition ?? false
    }

    func toggle(currentText: String, onUpdate: @escaping @MainActor (String) -> Void) {
        if isListening {
            stop()
        } else {
            start(currentText: currentText, onUpdate: onUpdate)
        }
    }

    func start(currentText: String, onUpdate: @escaping @MainActor (String) -> Void) {
        guard !isListening else { return }
        errorMessage = nil
        prefixText = currentText
        onUpdateText = onUpdate
        let token = UUID()
        activeToken = token

        Task { @MainActor [weak self] in
            guard let self, self.activeToken == token else { return }
            let authorized = await self.requestPermissionsIfNeeded()
            guard self.activeToken == token else { return }
            guard authorized else { return }
            self.beginSession(token: token)
        }
    }

    func stop() {
        activeToken = UUID()
        if let engine = audioEngine {
            engine.inputNode.removeTap(onBus: 0)
            if engine.isRunning {
                engine.stop()
            }
        }
        audioEngine = nil
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        isListening = false
        audioLevel = 0
        onUpdateText = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func requestPermissionsIfNeeded() async -> Bool {
        let speechGranted: Bool
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized:
            speechGranted = true
        case .notDetermined:
            speechGranted = await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization(Self.authorizationHandler(continuation))
            }
        default:
            speechGranted = false
        }
        guard speechGranted else {
            errorMessage = "Allow Speech Recognition in Settings to dictate."
            return false
        }

        let micGranted: Bool
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            micGranted = true
        case .undetermined:
            micGranted = await AVAudioApplication.requestRecordPermission()
        default:
            micGranted = false
        }
        guard micGranted else {
            errorMessage = "Allow Microphone access in Settings to dictate."
            return false
        }
        return true
    }

    private func beginSession(token: UUID) {
        let recognizer = speechRecognizer ?? SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
        self.speechRecognizer = recognizer
        guard let recognizer, recognizer.isAvailable else {
            errorMessage = "Voice dictation is unavailable right now."
            return
        }

        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.record, mode: .measurement, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)
        } catch {
            errorMessage = "Could not activate the microphone."
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        if recognizer.supportsOnDeviceRecognition {
            request.requiresOnDeviceRecognition = true
            isUsingOnDevice = true
        } else {
            isUsingOnDevice = false
        }
        request.addsPunctuation = true

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else {
            errorMessage = "No microphone input is available."
            return
        }

        recognitionRequest = request
        audioEngine = engine
        isListening = true
        UIImpactFeedbackGenerator(style: .light).impactOccurred()

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.tapHandler(request: request, owner: self, token: token))

        do {
            engine.prepare()
            try engine.start()
        } catch {
            stop()
            errorMessage = "Could not start the microphone."
            return
        }

        recognitionTask = recognizer.recognitionTask(with: request, resultHandler: Self.resultHandler(owner: self, token: token))
    }

    private func mergedText(transcript: String) -> String {
        let trimmedPrefix = prefixText.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedPrefix.isEmpty {
            return transcript
        }
        let needsSpace = !prefixText.hasSuffix(" ") && !prefixText.hasSuffix("\n")
        return prefixText + (needsSpace ? " " : "") + transcript
    }

    private nonisolated static func authorizationHandler(_ continuation: CheckedContinuation<Bool, Never>) -> @Sendable (SFSpeechRecognizerAuthorizationStatus) -> Void {
        { status in continuation.resume(returning: status == .authorized) }
    }

    private nonisolated static func tapHandler(request: SFSpeechAudioBufferRecognitionRequest, owner: VoiceInputController, token: UUID) -> AVAudioNodeTapBlock {
        { [weak request, weak owner] buffer, _ in
            request?.append(buffer)
            let level = computeAudioLevel(from: buffer)
            Task { @MainActor [weak owner] in
                guard let owner, owner.activeToken == token, owner.isListening else { return }
                owner.audioLevel = owner.audioLevel * 0.55 + level * 0.45
            }
        }
    }

    private nonisolated static func resultHandler(owner: VoiceInputController, token: UUID) -> @Sendable (SFSpeechRecognitionResult?, (any Error)?) -> Void {
        { [weak owner] result, error in
            let transcript = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let hasError = error != nil
            Task { @MainActor [weak owner] in
                guard let self = owner, self.activeToken == token else { return }
                if let transcript, !transcript.isEmpty {
                    let combined = self.mergedText(transcript: transcript)
                    self.onUpdateText?(combined)
                }
                if isFinal || hasError {
                    if self.isListening {
                        self.stop()
                    }
                }
            }
        }
    }

    private nonisolated static func computeAudioLevel(from buffer: AVAudioPCMBuffer) -> Float {
        guard let channelData = buffer.floatChannelData else { return 0 }
        let frames = Int(buffer.frameLength)
        guard frames > 0 else { return 0 }
        let samples = channelData[0]
        var sumSquares: Float = 0
        let step = max(1, frames / 256)
        var count = 0
        var i = 0
        while i < frames {
            let sample = samples[i]
            sumSquares += sample * sample
            count += 1
            i += step
        }
        guard count > 0 else { return 0 }
        let rms = sqrt(sumSquares / Float(count))
        return min(1.0, max(0.0, rms * 14.0))
    }
}

/// Compact Signal-accent mic button for the iOS Lead and reply composer.
struct VoiceInputButton: View {
    @Bindable var controller: VoiceInputController
    @Binding var text: String
    @Environment(\.toolrollAppearance) private var appearance

    var body: some View {
        Button {
            controller.toggle(currentText: text) { updated in
                text = updated
            }
        } label: {
            Image(systemName: controller.isListening ? "mic.fill" : "mic")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(controller.isListening ? appearance.signal : ToolrollTheme.muted)
                .frame(width: 32, height: 32)
                .background(
                    Circle().fill(controller.isListening ? appearance.signalSoft : Color.clear)
                )
                .overlay {
                    if controller.isListening {
                        Circle().strokeBorder(appearance.signal.opacity(0.55), lineWidth: 1)
                    }
                }
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(controller.isListening ? "Stop voice dictation" : "Dictate message")
        .accessibilityHint("Uses on-device speech recognition")
    }
}

/// Subtle Signal-accent listening indicator shown above the composer while dictating on-device.
struct VoiceListeningBanner: View {
    @Bindable var controller: VoiceInputController
    @Environment(\.toolrollAppearance) private var appearance

    var body: some View {
        if controller.isListening {
            HStack(spacing: 8) {
                waveformBars
                Text(controller.isUsingOnDevice ? "Listening on-device…" : "Listening…")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(ToolrollTheme.ink)
                Spacer(minLength: 4)
                Button("Stop") {
                    controller.stop()
                }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(appearance.signal)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(appearance.signalSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(appearance.signal.opacity(0.4), lineWidth: 1)
            )
        } else if let error = controller.errorMessage, !error.isEmpty {
            Text(error)
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.danger)
                .padding(.horizontal, 6)
        }
    }

    private var waveformBars: some View {
        let level = CGFloat(max(0.18, min(1.0, controller.audioLevel)))
        let heights: [CGFloat] = [
            max(4, 14 * level * 0.65),
            max(6, 16 * level),
            max(5, 14 * level * 0.8),
            max(4, 12 * level * 0.55),
        ]
        return HStack(spacing: 2.5) {
            ForEach(Array(heights.enumerated()), id: \.offset) { _, h in
                Capsule()
                    .fill(appearance.signal)
                    .frame(width: 2.5, height: h)
            }
        }
        .frame(height: 16)
        .animation(.linear(duration: 0.08), value: controller.audioLevel)
    }
}
