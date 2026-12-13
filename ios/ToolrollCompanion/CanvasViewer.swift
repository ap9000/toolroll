import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

/// One screen full size: pinch to zoom, double-tap to zoom in or out, drag to pan, swipe down to close. Light/Dark (or
/// Desktop/Mobile) when both were captured, the share sheet, and the pins left on it.
struct CanvasScreenViewer: View {
    let store: CanvasStore
    let project: CanvasProject
    let screen: CanvasScreen
    let openTask: (String) -> Void
    @State private var variant: CanvasScreenVariant
    @State private var image: UIImage?
    @State private var failure: String?
    @State private var loading = false
    @State private var scale: CGFloat = 1
    @State private var lastScale: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero
    @State private var dismissDrag: CGFloat = 0
    @State private var showPins = true
    @State private var selectedPinId: String?
    @State private var droppingPin = false
    @State private var draftPinPoint: DraftPinPoint?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollAppearance) private var appearance

    private struct DraftPinPoint: Identifiable, Equatable {
        let id = UUID()
        let capture: CanvasScreenVariant
        let x: Double
        let y: Double
    }

    /// DEBUG launch route only: the first pin's sheet opens with the screen.
    private let openFirstPin: Bool

    init(store: CanvasStore, project: CanvasProject, screen: CanvasScreen, startVariant: CanvasScreenVariant, openFirstPin: Bool = false,
         openTask: @escaping (String) -> Void) {
        self.openFirstPin = openFirstPin
        self.store = store
        self.project = project
        self.screen = screen
        self.openTask = openTask
        _variant = State(initialValue: startVariant)
    }

    private var pins: [CanvasPin] {
        store.pins(project: project.id, screen: screen.id).filter { $0.shows(on: variant.variant, key: variant.key) }
    }

    private var selectedPin: CanvasPin? {
        guard let selectedPinId else { return nil }
        return pins.first(where: { $0.id == selectedPinId })
    }

    private var canPin: Bool {
        variant.variant != .other && store.appState.canDropCanvasPin && (!store.appState.isOffline || store.appState.usesDemoData)
    }

    private var shown: UIImage? {
        guard store.isCurrent, !store.isRetired else { return nil }
        return image ?? store.cachedImage(key: variant.key, kind: .full) ?? store.cachedImage(key: variant.key, kind: .thumb)
    }

    var body: some View {
        ZStack {
            ToolrollTheme.content
                .opacity(1 - min(0.6, Double(dismissDrag / 400)))
                .ignoresSafeArea()
            GeometryReader { proxy in
                let fitted = fittedSize(in: proxy.size)
                ZStack {
                    if let shown {
                        Image(uiImage: shown)
                            .resizable()
                            .interpolation(.high)
                            .frame(width: fitted.width, height: fitted.height)
                            .accessibilityLabel("\(screen.title), \(variant.variant.label.lowercased()) screenshot")
                            .accessibilityAddTraits(.isImage)
                    } else {
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(ToolrollTheme.raised)
                            .frame(width: fitted.width, height: fitted.height)
                    }
                    if showPins, shown != nil {
                        ForEach(Array(pins.enumerated()), id: \.element.id) { index, pin in
                            CanvasPinMarker(number: index + 1, pin: pin)
                                .scaleEffect(1 / scale)
                                .position(x: fitted.width * pin.clampedX, y: fitted.height * pin.clampedY)
                                .onTapGesture { selectedPinId = pin.id }
                                .accessibilityElement(children: .ignore)
                                .accessibilityLabel("Pin \(index + 1), \(store.isDraft(pin, project: project.id) ? "Draft" : pin.status.label): \(pin.body)")
                                .accessibilityAddTraits(.isButton)
                                .accessibilityAction { selectedPinId = pin.id }
                        }
                    }
                    if let draft = draftPinPoint, shown != nil {
                        Image(systemName: "mappin")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(appearance.onSignal)
                            .frame(width: 28, height: 28)
                            .background(Circle().fill(appearance.signal))
                            .overlay(Circle().strokeBorder(ToolrollTheme.surface, lineWidth: 2))
                            .shadow(color: .black.opacity(0.24), radius: 4, y: 1)
                            .scaleEffect(1 / scale)
                            .position(x: fitted.width * draft.x, y: fitted.height * draft.y)
                            .accessibilityHidden(true)
                    }
                }
                .frame(width: fitted.width, height: fitted.height)
                .contentShape(Rectangle())
                .overlay(RoundedRectangle(cornerRadius: 2).strokeBorder(droppingPin ? appearance.signal : ToolrollTheme.border, lineWidth: shown == nil ? 0 : (droppingPin ? 2 : 1)))
                .highPriorityGesture(
                    SpatialTapGesture(coordinateSpace: .local).onEnded { value in
                        guard droppingPin, shown != nil, fitted.width > 1, fitted.height > 1 else { return }
                        let x = min(0.98, max(0.02, Double(value.location.x / fitted.width)))
                        let y = min(0.98, max(0.02, Double(value.location.y / fitted.height)))
                        draftPinPoint = DraftPinPoint(capture: variant, x: x, y: y)
                        droppingPin = false
                        showPins = true
                    },
                    including: droppingPin ? .all : .none
                )
                .scaleEffect(scale)
                .offset(x: offset.width, y: offset.height + dismissDrag)
                .position(x: proxy.size.width / 2, y: proxy.size.height / 2)
                .gesture(magnify.simultaneously(with: drag))
                .onTapGesture(count: 2) { if !droppingPin { toggleZoom() } }
            }
            .padding(.top, 64)
            .padding(.bottom, 76)
            if loading && image == nil {
                ProgressView()
                    .padding(14)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .accessibilityLabel("Loading the full screenshot")
            }
        }
        .overlay(alignment: .top) {
            VStack(spacing: 8) {
                topBar
                if droppingPin {
                    HStack(spacing: 10) {
                        Image(systemName: "mappin.and.ellipse")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(appearance.onSignal)
                        Text("Tap anywhere on the screen to drop a pin")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(appearance.onSignal)
                        Spacer(minLength: 4)
                        Button("Cancel") { droppingPin = false }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(appearance.onSignal)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(appearance.signal, in: Capsule())
                    .padding(.horizontal, 16)
                    .transition(.opacity.combined(with: .move(edge: .top)))
                }
            }
        }
        .overlay(alignment: .bottom) { bottomBar }
        .sensoryFeedback(.selection, trigger: droppingPin)
        .sensoryFeedback(.impact(flexibility: .soft), trigger: draftPinPoint)
        .task(id: variant.key) {
            await load()
            if openFirstPin, selectedPinId == nil { selectedPinId = pins.first?.id }
        }
        .sheet(isPresented: Binding(get: { selectedPin != nil }, set: { if !$0 { selectedPinId = nil } })) {
            if let pin = selectedPin {
                CanvasPinSheet(
                    store: store,
                    project: project,
                    pin: pin,
                    number: (pins.firstIndex(where: { $0.id == pin.id }) ?? 0) + 1,
                    openTask: { task in
                        selectedPinId = nil
                        openTask(task)
                    }
                )
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
        .sheet(item: $draftPinPoint) { point in
            NewCanvasPinSheet(
                store: store,
                project: project,
                screen: screen,
                capture: point.capture,
                idempotencyKey: point.id.uuidString,
                x: point.x,
                y: point.y,
                onCreated: { created in
                    draftPinPoint = nil
                    if let pin = created.pin { selectedPinId = pin.id }
                },
                onOpenTask: { taskId in
                    draftPinPoint = nil
                    openTask(taskId)
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .statusBarHidden(scale > 1)
        // The store was retired (the session is over): nothing of it stays here, the pin sheet included.
        .onChange(of: store.isRetired) { _, retired in
            guard retired else { return }
            image = nil
            selectedPinId = nil
            draftPinPoint = nil
            droppingPin = false
            dismiss()
        }
    }

    // MARK: Bars

    private var topBar: some View {
        HStack(spacing: 10) {
            Button { dismiss() } label: { Image(systemName: "xmark") }
                .buttonStyle(RoundIconButtonStyle())
                .accessibilityLabel("Close")
            VStack(alignment: .leading, spacing: 1) {
                Text(screen.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                    .lineLimit(1)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.muted)
                    .lineLimit(1)
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 4)
            if let shown {
                ShareLink(item: Image(uiImage: shown), preview: SharePreview(screen.title, image: Image(uiImage: shown))) {
                    Image(systemName: "square.and.arrow.up")
                }
                .buttonStyle(RoundIconButtonStyle())
                .accessibilityLabel("Share screenshot")
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
    }

    private var subtitle: String {
        var parts: [String] = []
        if let captured = CanvasWords.captured(variant.capturedAt) { parts.append(captured) }
        if let commit = CanvasWords.shortCommit(variant.commit) { parts.append(commit) }
        if screen.stale == true { parts.append("out of date") }
        return parts.joined(separator: " · ")
    }

    private var bottomBar: some View {
        VStack(spacing: 8) {
            if store.appState.canWriteCanvas && !store.appState.canDropCanvasPin {
                Text("Update Toolroll on your Mac to add pins.").font(.footnote).foregroundStyle(ToolrollTheme.muted)
            }
            if let failure {
                HStack(spacing: 8) {
                    Text(failure)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button("Retry") { Task { await load() } }
                        .font(.footnote.weight(.semibold))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .card(radius: 10)
            }
            HStack(spacing: 10) {
                if let other = screen.counterpart(of: variant.variant) {
                    Picker("Version", selection: Binding(get: { variant.key }, set: { key in
                        if let next = [variant, other].first(where: { $0.key == key }) { switchTo(next) }
                    })) {
                        ForEach([variant, other].sorted { $0.variant.rawValue > $1.variant.rawValue }, id: \.key) { one in
                            Text(one.variant.label).tag(one.key)
                        }
                    }
                    .pickerStyle(.segmented)
                    .frame(maxWidth: 200)
                }
                Spacer(minLength: 0)
                if canPin, shown != nil {
                    Button {
                        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) { droppingPin.toggle() }
                    } label: {
                        Label(droppingPin ? "Tap screen" : "Pin", systemImage: "mappin.and.ellipse")
                    }
                    .buttonStyle(PillButtonStyle(filled: droppingPin))
                    .accessibilityLabel(droppingPin ? "Cancel dropping pin" : "Drop a pin on this screen")
                }
                if !pins.isEmpty {
                    Button {
                        showPins.toggle()
                    } label: {
                        Label(showPins ? "Hide pins" : "Show pins", systemImage: showPins ? "mappin.slash" : "mappin")
                            .labelStyle(.iconOnly)
                    }
                    .buttonStyle(PillButtonStyle())
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 12)
    }

    // MARK: Loading

    private func load() async {
        guard store.cachedImage(key: variant.key, kind: .full) == nil else {
            image = store.cachedImage(key: variant.key, kind: .full)
            return
        }
        loading = true
        failure = nil
        defer { loading = false }
        do {
            let requested = variant
            let loaded = try await store.fullImage(project: project.id, screen: screen.id, variant: requested)
            guard requested.key == variant.key else { return }
            image = loaded
        } catch is CancellationError {
            return
        } catch let error as CanvasImageError {
            failure = error == .changed ? "This screen was recaptured. Close it and open it again." : "The screenshot didn't arrive whole. Try again."
        } catch {
            failure = loadFailureMessage(error)
        }
    }

    private func switchTo(_ next: CanvasScreenVariant) {
        image = nil
        variant = next
    }

    // MARK: Gestures

    private func fittedSize(in size: CGSize) -> CGSize {
        let aspect = shown.map { $0.size.width / max(1, $0.size.height) } ?? (variant.aspect.map { CGFloat($0) } ?? 0.46)
        let width = min(size.width - 24, (size.height) * aspect)
        return CGSize(width: max(1, width), height: max(1, width / max(0.01, aspect)))
    }

    private var magnify: some Gesture {
        MagnifyGesture()
            .onChanged { value in scale = min(6, max(1, lastScale * value.magnification)) }
            .onEnded { _ in
                lastScale = scale
                if scale <= 1.01 { resetZoom() }
            }
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: 8)
            .onChanged { value in
                if scale > 1 {
                    offset = CGSize(width: lastOffset.width + value.translation.width, height: lastOffset.height + value.translation.height)
                } else {
                    dismissDrag = max(0, value.translation.height)
                }
            }
            .onEnded { value in
                if scale > 1 {
                    lastOffset = offset
                } else if value.translation.height > 120 || value.predictedEndTranslation.height > 260 {
                    dismiss()
                } else {
                    withAnimation(reduceMotion ? nil : .spring(duration: 0.3)) { dismissDrag = 0 }
                }
            }
    }

    private func toggleZoom() {
        withAnimation(reduceMotion ? nil : .spring(duration: 0.3)) {
            if scale > 1 { resetZoom() } else { scale = 2.5; lastScale = 2.5 }
        }
    }

    private func resetZoom() {
        scale = 1
        lastScale = 1
        offset = .zero
        lastOffset = .zero
    }
}

/// A numbered pin on the screenshot, coloured by where it stands: open (Signal accent), task filed (blue), done (green).
struct CanvasPinMarker: View {
    let number: Int
    let pin: CanvasPin
    @Environment(\.toolrollAppearance) private var appearance

    var body: some View {
        let isOpen = pin.status == .open || pin.status == .other
        Text("\(number)")
            .font(.caption.weight(.bold))
            .monospacedDigit()
            .foregroundStyle(isOpen ? appearance.onSignal : Color.white)
            .frame(minWidth: 26, minHeight: 26)
            .background(Circle().fill(CanvasPinStyle.tone(pin.status, appearance: appearance)))
            .overlay(Circle().strokeBorder(ToolrollTheme.surface, lineWidth: 2))
            .shadow(color: .black.opacity(0.18), radius: 3, y: 1)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
    }
}

@MainActor enum CanvasPinStyle {
    static func tone(_ status: CanvasPinStatus, appearance: ToolrollAppearance? = nil) -> Color {
        switch status {
        case .open, .other: return appearance?.signal ?? ToolrollTheme.ink
        case .filed: return ToolrollTheme.info
        case .done: return ToolrollTheme.success
        }
    }
}

/// A pin's text (repo content, shown as plain text), its task, and live actions (create task, mark done / reopen).
struct CanvasPinSheet: View {
    let store: CanvasStore
    let project: CanvasProject
    let pin: CanvasPin
    let number: Int
    let openTask: (String) -> Void
    @Environment(\.toolrollAppearance) private var appearance
    @State private var busy = false
    @State private var problem: String?

    private var isDraft: Bool { store.isDraft(pin, project: project.id) }

    private var canWrite: Bool {
        store.appState.canWriteCanvas && (!store.appState.isOffline || store.appState.usesDemoData)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 8) {
                    Text("Pin \(number)")
                        .font(.headline)
                        .foregroundStyle(ToolrollTheme.ink)
                    let tone = CanvasPinStyle.tone(pin.status, appearance: appearance)
                    Text(isDraft ? "Draft" : pin.status.label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(tone)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .overlay(Capsule().strokeBorder(tone, lineWidth: 1))
                    Spacer(minLength: 0)
                    Text(pin.kind.label)
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.muted)
                }
                if pin.layoutUnknown {
                    Text("Layout unknown").font(.footnote).foregroundStyle(ToolrollTheme.muted)
                }
                Text(verbatim: pin.body)
                    .font(.body)
                    .foregroundStyle(ToolrollTheme.ink)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                VStack(alignment: .leading, spacing: 4) {
                    if let element = pin.element {
                        Text(verbatim: "On: \(element)").font(.footnote).foregroundStyle(ToolrollTheme.muted)
                    }
                    if !byline.isEmpty { Text(verbatim: byline).font(.footnote).foregroundStyle(ToolrollTheme.muted) }
                }
                if let problem {
                    Text(problem)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let task = pin.task {
                    Button { openTask(task.id) } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "checklist")
                                .foregroundStyle(appearance.signalText)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: task.title ?? task.id)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(ToolrollTheme.ink)
                                    .multilineTextAlignment(.leading)
                                Text(CanvasWords.taskStatus(task.status).map { "Task · \($0)" } ?? "Task")
                                    .font(.footnote)
                                    .foregroundStyle(ToolrollTheme.muted)
                            }
                            Spacer(minLength: 8)
                            Image(systemName: "chevron.right")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.subtle)
                                .accessibilityHidden(true)
                        }
                        .padding(14)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .card(radius: 12)
                    .accessibilityHint("Opens the task")
                } else if pin.status == .open && (pin.kind == .change || pin.kind == .comment) {
                    if canWrite {
                        Button {
                            Task { await createTask() }
                        } label: {
                            HStack(spacing: 8) {
                                if busy { ProgressView().tint(appearance.onSignal) }
                                Text(busy ? "Creating task…" : "Create task")
                            }
                        }
                        .buttonStyle(InkButtonStyle())
                        .disabled(busy)
                        Text("Files a planned task on your Mac. Nothing builds until you approve its plan.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    } else if !store.appState.canWriteCanvas {
                        Text("Update Toolroll on your Mac to create tasks from Canvas pins here.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    } else {
                        Text("Connect to your Mac to create a task from this pin.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                }
                if canWrite && !isDraft {
                    Button {
                        Task { await toggleStatus() }
                    } label: {
                        Text(pin.status == .done ? "Reopen pin" : "Mark pin done")
                    }
                    .buttonStyle(OutlineButtonStyle(compact: true))
                    .disabled(busy)
                }
            }
            .padding(20)
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .discardingLinks()
    }

    private func createTask() async {
        busy = true
        problem = nil
        defer { busy = false }
        do {
            _ = try await store.createTaskFromPin(project: project.id, pin: pin.id)
        } catch {
            problem = loadFailureMessage(error)
        }
    }

    private func toggleStatus() async {
        busy = true
        problem = nil
        defer { busy = false }
        do {
            let next = pin.status == .done ? "open" : "addressed"
            _ = try await store.setPinStatus(project: project.id, pin: pin.id, status: next)
        } catch {
            problem = loadFailureMessage(error)
        }
    }

    private var byline: String {
        let author = CanvasPinId.authorName(account: pin.author).map { "By \($0)" }
        let age = RelativeTime.date(pin.createdAt).map { RelativeTime.ago($0) }
        return [author, age].compactMap { $0 }.joined(separator: " · ")
    }
}

/// Drops a new pin on a Canvas screen (Change or Comment), optionally filing a planned task immediately.
struct NewCanvasPinSheet: View {
    let store: CanvasStore
    let project: CanvasProject
    let screen: CanvasScreen
    let capture: CanvasScreenVariant
    let idempotencyKey: String
    let x: Double
    let y: Double
    let onCreated: (CanvasPinActionResult) -> Void
    let onOpenTask: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.toolrollAppearance) private var appearance
    @State private var kind: CanvasPinKind = .change
    @State private var note = ""
    @State private var createTask = true
    @State private var saving = false
    @State private var problem: String?
    @FocusState private var noteFocused: Bool

    private var trimmedNote: String { note.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(screen.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.ink)
                        Text("\(project.name) · \(capture.variant.label)")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }

                    Picker("Pin type", selection: $kind) {
                        Text("Change").tag(CanvasPinKind.change)
                        Text("Comment").tag(CanvasPinKind.comment)
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: kind) { _, next in
                        createTask = (next == .change)
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text(kind == .change ? "What should change here?" : "Note")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(ToolrollTheme.muted)
                        TextField(
                            kind == .change ? "e.g. Give the Approve chip more breathing room" : "Leave a note on this screen…",
                            text: $note,
                            axis: .vertical
                        )
                        .lineLimit(3...8)
                        .focused($noteFocused)
                        .padding(12)
                        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ToolrollTheme.border, lineWidth: 1))
                    }

                    if let message = CanvasNote.notice(note) {
                        Text(message)
                            .font(.footnote)
                            .foregroundStyle(CanvasNote.tooLong(note) ? ToolrollTheme.danger : ToolrollTheme.muted)
                    }

                    Toggle(isOn: $createTask) {
                        Text("Create a task now")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(ToolrollTheme.ink)
                    }
                    .tint(appearance.toggleTint)
                    .padding(14)
                    .card(radius: 12)

                    if let problem {
                        Text(problem)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.danger)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    Button {
                        Task { await submit() }
                    } label: {
                        HStack(spacing: 8) {
                            if saving { ProgressView().tint(appearance.onSignal) }
                            Text(saving ? "Saving…" : (createTask ? "Create task" : "Save draft"))
                        }
                    }
                    .buttonStyle(InkButtonStyle())
                    .disabled(saving || trimmedNote.isEmpty || CanvasNote.tooLong(note))

                    Text(createTask ? "Nothing builds until you approve the plan." : "Drafts stay on your Mac until you file them.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                }
                .padding(20)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .navigationTitle("New pin")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .foregroundStyle(ToolrollTheme.ink)
                }
            }
            .onAppear { noteFocused = true }
        }
    }

    private func submit() async {
        guard !saving, !trimmedNote.isEmpty, !CanvasNote.tooLong(note) else { return }
        saving = true
        problem = nil
        defer { saving = false }
        do {
            let result = try await store.createPin(
                project: project.id,
                screen: screen.id,
                variant: capture.variant,
                key: capture.key,
                idempotencyKey: idempotencyKey,
                kind: kind,
                body: note,
                x: x,
                y: y,
                createTask: createTask
            )
            onCreated(result)
        } catch let error as CompanionRPCError where error.code == CompanionRPCError.notFound {
            problem = "This screenshot is no longer available. Copy your note and reopen the screen."
        } catch {
            problem = loadFailureMessage(error)
        }
    }
}
