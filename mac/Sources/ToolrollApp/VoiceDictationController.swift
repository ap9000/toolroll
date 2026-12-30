import AppKit
import AVFoundation
import Observation
import Speech
import SwiftUI
import ToolrollCore

@MainActor
@Observable
public final class VoiceDictationController {
    public static let shared = VoiceDictationController()

    public enum ListeningMode: Equatable, Sendable {
        case idle
        case holdToTalk
        case handsFree
    }

    private static let rightOptionEnabledKey = "toolroll.voice.rightOptionEnabled.v1"
    private static let rightOptionKeyCode: UInt16 = 61
    private static let escapeKeyCode: UInt16 = 53
    private static let holdThresholdNs: UInt64 = 280_000_000

    public private(set) var isListening: Bool = false
    public private(set) var mode: ListeningMode = .idle
    public private(set) var audioLevel: Float = 0
    public private(set) var liveTranscript: String = ""
    private(set) var errorOwner: UUID?
    public private(set) var errorMessage: String? = nil
    public private(set) var isUsingOnDevice: Bool = false

    public var rightOptionEnabled: Bool {
        didSet {
            UserDefaults.standard.set(rightOptionEnabled, forKey: Self.rightOptionEnabledKey)
            if !rightOptionEnabled {
                cancelPendingRightOption()
                if mode != .idle {
                    stopListening()
                }
            }
        }
    }

    private weak var store: WorkbenchStore?
    private typealias Field = (id: UUID, text: Binding<String>)
    private var mainField: Field?
    private var panelField: Field?
    private var box: Field?
    private let speech: @MainActor () async -> Bool
    private let microphone: @MainActor () async -> Bool
    private let capture: (@MainActor () -> Void)?
    private var localFlagsMonitor: Any?
    private var globalFlagsMonitor: Any?
    private var localKeyDownMonitor: Any?

    private var rightOptionPressed: Bool = false
    private var rightOptionDownAt: Date? = nil
    private var rightOptionInterfered: Bool = false
    private var holdActivationTask: Task<Void, Never>? = nil

    @ObservationIgnored private lazy var speechRecognizer = SFSpeechRecognizer(locale: Locale.current)
        ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var audioEngine: AVAudioEngine?
    private var draftPrefix: String = ""
    private var prefixHeldKey = false
    private var chats: AccountChats?
    private var activeSessionToken: UUID = UUID()

    init(speech: @escaping @MainActor () async -> Bool = VoiceDictationController.allowSpeech,
         microphone: @escaping @MainActor () async -> Bool = VoiceDictationController.allowMicrophone,
         capture: (@MainActor () -> Void)? = nil) {
        self.speech = speech
        self.microphone = microphone
        self.capture = capture
        if UserDefaults.standard.object(forKey: Self.rightOptionEnabledKey) == nil {
            self.rightOptionEnabled = true
        } else {
            self.rightOptionEnabled = UserDefaults.standard.bool(forKey: Self.rightOptionEnabledKey)
        }
    }

    public var supportsOnDeviceRecognition: Bool {
        speechRecognizer?.supportsOnDeviceRecognition ?? false
    }

    public func bind(store: WorkbenchStore) {
        self.store = store
        installMonitorsIfNeeded()
    }

    func write(into text: Binding<String>, as id: UUID) {
        if panelField == nil || (mode != .idle && box?.id != panelField?.id) { stopListening() }
        mainField = (id, text)
    }

    func showPanel(_ id: UUID, text: Binding<String>) {
        if mode == .idle { cancelPendingRightOption() }
        panelField = (id, text)
    }

    func ownsStart(_ id: UUID) -> Bool {
        mode != .idle && box?.id == id
    }

    func cancelPanelDictation(_ id: UUID) {
        guard ownsStart(id), isListening, panelField?.id == id else { return }
        box?.text.wrappedValue = draftPrefix
        stopListening()
    }

    func leave(_ id: UUID) {
        if box?.id == id || (panelField?.id == id && mode == .idle) { stopListening() }
        if errorOwner == id { errorMessage = nil; errorOwner = nil }
        if mainField?.id == id { mainField = nil }
        if panelField?.id == id { panelField = nil }
    }

    public func teardown() {
        stopListening()
        mainField = nil
        panelField = nil
        removeMonitors()
    }

    public func toggleHandsFree() {
        if mode != .idle && box?.id == mainField?.id {
            stopListening()
        } else {
            startListening(mode: .handsFree, fromMainWindow: true)
        }
    }

    @discardableResult
    public func startListening(mode targetMode: ListeningMode, fromMainWindow: Bool = false) -> Task<Void, Never>? {
        let target = fromMainWindow ? mainField : panelField ?? mainField
        if mode != .idle {
            guard box?.id != target?.id else { return nil }
            stopListening()
        }
        box = target
        errorOwner = target?.id
        errorMessage = nil
        let token = UUID()
        activeSessionToken = token
        mode = targetMode

        return Task { @MainActor [weak self] in
            guard let self, self.activeSessionToken == token else { return }
            let speechGranted = await self.speech()
            guard self.activeSessionToken == token else { return }
            guard speechGranted else {
                self.errorMessage = "Allow Speech Recognition in System Settings to dictate."
                self.mode = .idle
                return
            }
            let micGranted = await self.microphone()
            guard self.activeSessionToken == token else { return }
            guard micGranted else {
                self.errorMessage = "Allow Microphone access in System Settings to dictate."
                self.mode = .idle
                return
            }
            if let capture = self.capture {
                self.beginDraft()
                capture()
                self.isListening = true
            } else {
                self.beginRecognitionSession(token: token)
            }
        }
    }

    public func stopListening() {
        cancelPendingRightOption()
        activeSessionToken = UUID()
        box = nil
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
        mode = .idle
        audioLevel = 0
        liveTranscript = ""
    }

    private func installMonitorsIfNeeded() {
        guard localFlagsMonitor == nil else { return }

        localFlagsMonitor = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            MainActor.assumeIsolated {
                self?.handleFlagsChanged(event)
            }
            return event
        }

        globalFlagsMonitor = NSEvent.addGlobalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            let keyCode = event.keyCode
            let flags = event.modifierFlags
            MainActor.assumeIsolated {
                self?.handleFlagsChangedValues(keyCode: keyCode, modifierFlags: flags)
            }
        }

        localKeyDownMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let consumed = MainActor.assumeIsolated { () -> Bool in
                guard let self else { return false }
                if self.rightOptionPressed && event.keyCode != Self.rightOptionKeyCode {
                    self.rightOptionInterfered = true
                    self.holdActivationTask?.cancel()
                    self.holdActivationTask = nil
                }
                if self.panelField == nil && self.mode == .handsFree && event.keyCode == Self.escapeKeyCode {
                    self.stopListening()
                    return true
                }
                return false
            }
            return consumed ? nil : event
        }
    }

    private func removeMonitors() {
        cancelPendingRightOption()
        if let localFlagsMonitor {
            NSEvent.removeMonitor(localFlagsMonitor)
            self.localFlagsMonitor = nil
        }
        if let globalFlagsMonitor {
            NSEvent.removeMonitor(globalFlagsMonitor)
            self.globalFlagsMonitor = nil
        }
        if let localKeyDownMonitor {
            NSEvent.removeMonitor(localKeyDownMonitor)
            self.localKeyDownMonitor = nil
        }
    }

    private func cancelPendingRightOption() {
        holdActivationTask?.cancel()
        holdActivationTask = nil
        rightOptionPressed = false
        rightOptionDownAt = nil
        rightOptionInterfered = false
    }

    private func handleFlagsChanged(_ event: NSEvent) {
        handleFlagsChangedValues(keyCode: event.keyCode, modifierFlags: event.modifierFlags)
    }

    private func handleFlagsChangedValues(keyCode: UInt16, modifierFlags: NSEvent.ModifierFlags) {
        guard rightOptionEnabled else { return }
        guard keyCode == Self.rightOptionKeyCode else { return }

        let otherMods = modifierFlags.intersection([.command, .control, .shift])
        let optionDown = modifierFlags.contains(.option)

        if optionDown && !rightOptionPressed {
            guard otherMods.isEmpty else { return }
            rightOptionPressed = true
            rightOptionDownAt = Date()
            rightOptionInterfered = false

            if mode == .handsFree {
                stopListening()
                rightOptionInterfered = true
                return
            }

            holdActivationTask?.cancel()
            holdActivationTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: Self.holdThresholdNs)
                guard !Task.isCancelled, let self else { return }
                guard self.rightOptionPressed, !self.rightOptionInterfered, !self.isListening else { return }
                self.startListening(mode: .holdToTalk)
            }
        } else if !optionDown && rightOptionPressed {
            let pressedAt = rightOptionDownAt
            let interfered = rightOptionInterfered
            holdActivationTask?.cancel()
            holdActivationTask = nil
            rightOptionPressed = false
            rightOptionDownAt = nil
            rightOptionInterfered = false

            if mode == .holdToTalk {
                stopListening()
                return
            }

            if !interfered, !isListening, let pressedAt {
                let elapsed = Date().timeIntervalSince(pressedAt)
                if elapsed < 0.28 {
                    startListening(mode: .handsFree)
                }
            }
        }
    }

    private static func allowSpeech() async -> Bool {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: return true
        case .notDetermined:
            return await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization(authorizationHandler(continuation))
            }
        default: return false
        }
    }

    private static func allowMicrophone() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return true
        case .notDetermined: return await AVCaptureDevice.requestAccess(for: .audio)
        default: return false
        }
    }

    private func beginRecognitionSession(token: UUID) {
        let recognizer = speechRecognizer ?? SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
        self.speechRecognizer = recognizer
        guard let recognizer, recognizer.isAvailable else {
            errorMessage = "Speech recognition is temporarily unavailable."
            mode = .idle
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
        if #available(macOS 14.0, *) {
            request.addsPunctuation = true
        }

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let recordingFormat = inputNode.outputFormat(forBus: 0)
        guard recordingFormat.channelCount > 0, recordingFormat.sampleRate > 0 else {
            errorMessage = "No microphone input device is available."
            mode = .idle
            return
        }

        beginDraft()
        liveTranscript = ""
        recognitionRequest = request
        audioEngine = engine
        isListening = true
        if box == nil { store?.composerFocusTick += 1 }

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat, block: Self.tapHandler(request: request, owner: self, token: token))

        do {
            engine.prepare()
            try engine.start()
        } catch {
            stopListening()
            errorMessage = "Could not start the microphone."
            return
        }

        recognitionTask = recognizer.recognitionTask(with: request, resultHandler: Self.resultHandler(owner: self, token: token))
    }

    func beginDraft() {
        if mode == .idle { box = panelField ?? mainField }
        chats = store?.chats
        draftPrefix = box?.text.wrappedValue ?? chats?.home.text ?? ""
        prefixHeldKey = box == nil && chats?.home.heldKey == true
    }

    func accountChanged(in store: WorkbenchStore) {
        guard self.store === store else { return }
        stopListening()
        chats = nil
    }

    func applyTranscriptToDraft(_ transcript: String) {
        let trimmedPrefix = draftPrefix.trimmingCharacters(in: .whitespacesAndNewlines)
        let needsSpace = !draftPrefix.hasSuffix(" ") && !draftPrefix.hasSuffix("\n")
        let text = trimmedPrefix.isEmpty ? transcript : draftPrefix + (needsSpace ? " " : "") + transcript
        if let box { box.text.wrappedValue = text } else { chats?.home.write(text, held: prefixHeldKey) }
    }

    private nonisolated static func authorizationHandler(_ continuation: CheckedContinuation<Bool, Never>) -> @Sendable (SFSpeechRecognizerAuthorizationStatus) -> Void {
        { status in continuation.resume(returning: status == .authorized) }
    }

    private nonisolated static func tapHandler(request: SFSpeechAudioBufferRecognitionRequest, owner: VoiceDictationController, token: UUID) -> AVAudioNodeTapBlock {
        { [weak request, weak owner] buffer, _ in
            request?.append(buffer)
            let level = computeAudioLevel(from: buffer)
            Task { @MainActor [weak owner] in
                guard let owner, owner.activeSessionToken == token, owner.isListening else { return }
                owner.audioLevel = owner.audioLevel * 0.55 + level * 0.45
            }
        }
    }

    private nonisolated static func resultHandler(owner: VoiceDictationController, token: UUID) -> @Sendable (SFSpeechRecognitionResult?, (any Error)?) -> Void {
        { [weak owner] result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let hasError = error != nil
            Task { @MainActor [weak owner] in
                guard let self = owner, self.activeSessionToken == token else { return }
                if let text, !text.isEmpty {
                    self.liveTranscript = text
                    self.applyTranscriptToDraft(text)
                }
                if isFinal || hasError {
                    if self.isListening {
                        self.stopListening()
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
            let s = samples[i]
            sumSquares += s * s
            count += 1
            i += step
        }
        guard count > 0 else { return 0 }
        let rms = sqrt(sumSquares / Float(count))
        let normalized = min(1.0, max(0.0, rms * 14.0))
        return normalized
    }
}

public struct VoiceMicButton: View {
    @Bindable var controller: VoiceDictationController
    var compact: Bool = true

    public init(controller: VoiceDictationController = .shared, compact: Bool = true) {
        self.controller = controller
        self.compact = compact
    }

    public var body: some View {
        Button {
            controller.toggleHandsFree()
        } label: {
            Image(systemName: controller.isListening ? "mic.fill" : "mic")
                .font(.system(size: compact ? 11.5 : 12.5, weight: .semibold))
                .foregroundStyle(controller.isListening ? ToolrollPalette.tint : ToolrollPalette.muted)
                .frame(width: compact ? 24 : 26, height: compact ? 24 : 26)
                .background(
                    controller.isListening ? ToolrollPalette.tintSoft : Color.white.opacity(0.07),
                    in: Circle()
                )
                .overlay(
                    Circle().strokeBorder(
                        controller.isListening ? ToolrollPalette.tint.opacity(0.65) : Color.white.opacity(0.10),
                        lineWidth: 1
                    )
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .help(controller.isListening ? "Stop voice dictation (Esc)" : "Dictate on-device (hold or tap Right ⌥)")
        .accessibilityLabel(controller.isListening ? "Stop voice dictation" : "Start voice dictation")
    }
}

struct VoiceBoxButton: View {
    @Binding var text: String
    @State private var id = UUID()

    var body: some View {
        VoiceMicButton(compact: false)
            .onAppear { VoiceDictationController.shared.write(into: $text, as: id) }
            .onDisappear { VoiceDictationController.shared.leave(id) }
    }
}

public struct VoiceListeningPill: View {
    @Bindable var controller: VoiceDictationController

    public init(controller: VoiceDictationController = .shared) {
        self.controller = controller
    }

    public var body: some View {
        if controller.isListening {
            HStack(spacing: 8) {
                waveformBars
                Text(controller.mode == .holdToTalk ? "Listening (release ⌥ to stop)" : "Listening on-device…")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Button("Stop") {
                    controller.stopListening()
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(ToolrollPalette.tintSoft, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(ToolrollPalette.tint.opacity(0.45), lineWidth: 1)
            )
        } else if let err = controller.errorMessage, !err.isEmpty {
            HStack(spacing: 6) {
                Image(systemName: "mic.slash")
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.danger)
                Text(err)
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.danger)
                    .lineLimit(2)
                Spacer(minLength: 4)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
    }

    private var waveformBars: some View {
        let level = CGFloat(max(0.15, min(1.0, controller.audioLevel)))
        let heights: [CGFloat] = [
            max(4, 14 * level * 0.65),
            max(6, 16 * level),
            max(5, 14 * level * 0.8),
            max(4, 12 * level * 0.55),
        ]
        return HStack(spacing: 2.5) {
            ForEach(Array(heights.enumerated()), id: \.offset) { _, h in
                Capsule()
                    .fill(ToolrollPalette.tint)
                    .frame(width: 2.5, height: h)
            }
        }
        .frame(height: 16)
        .animation(.linear(duration: 0.08), value: controller.audioLevel)
    }
}

public struct VoiceDictationSettingsSection: View {
    @Bindable var controller: VoiceDictationController

    public init(controller: VoiceDictationController = .shared) {
        self.controller = controller
    }

    public var body: some View {
        Toggle(isOn: $controller.rightOptionEnabled) {
            Text("Voice dictation")
            Text("Hold Right ⌥ to dictate, or tap it for hands-free dictation. Press Esc to stop. Uses on-device speech recognition when available.")
        }
    }
}
