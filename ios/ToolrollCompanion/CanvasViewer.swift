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

    // DEBUG launch route only: the first pin opens with the screen.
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

    @State private var openedInitialPin = false

    var body: some View {
        NavigationStack { viewer }
    }

    private var viewer: some View {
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
                            .accessibilityActions {
                                if canPin {
                                    Button("Pin center of screenshot") { dropPin(x: 0.5, y: 0.5) }
                                }
                                Button(scale > 1 ? "Zoom out" : "Zoom in") { toggleZoom() }
                            }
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
                            .foregroundStyle(appearance.onTint)
                            .frame(width: 28, height: 28)
                            .background(Circle().fill(appearance.tint))
                            .shadow(color: .black.opacity(0.24), radius: 4, y: 1)
                            .scaleEffect(1 / scale)
                            .position(x: fitted.width * draft.x, y: fitted.height * draft.y)
                            .accessibilityHidden(true)
                    }
                }
                .frame(width: fitted.width, height: fitted.height)
                .contentShape(Rectangle())
                .overlay {
                    if droppingPin, shown != nil {
                        RoundedRectangle(cornerRadius: 2).strokeBorder(appearance.tint, lineWidth: 2)
                    }
                }
                .highPriorityGesture(
                    SpatialTapGesture(coordinateSpace: .local).onEnded { value in
                        guard droppingPin, shown != nil, fitted.width > 1, fitted.height > 1 else { return }
                        let x = min(0.98, max(0.02, Double(value.location.x / fitted.width)))
                        let y = min(0.98, max(0.02, Double(value.location.y / fitted.height)))
                        dropPin(x: x, y: y)
                    },
                    including: droppingPin ? .all : .none
                )
                .scaleEffect(scale)
                .offset(x: offset.width, y: offset.height + dismissDrag)
                .position(x: proxy.size.width / 2, y: proxy.size.height / 2)
                .onChange(of: proxy.size) { resetZoom() }
                .gesture(magnify(fitted: fitted, in: proxy.size).simultaneously(with: drag(fitted: fitted, in: proxy.size)))
                .onTapGesture(count: 2) { if !droppingPin { toggleZoom() } }
            }
            .padding(.top, 64)
            .padding(.bottom, draftPinPoint == nil ? 76 : 0)
            .allowsHitTesting(draftPinPoint == nil)
            if loading && image == nil {
                ProgressView()
                    .padding(14)
                    .modifier(FloatingChromeShape(shape: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)))
                    .accessibilityLabel("Loading the full screenshot")
            }
        }
        .overlay(alignment: .top) {
            VStack(spacing: 8) {
                topBar.disabled(draftPinPoint != nil)
                if droppingPin {
                    HStack(spacing: 10) {
                        Image(systemName: "mappin.and.ellipse")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(appearance.onTint)
                        Text("Tap anywhere on the screen to drop a pin")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(appearance.onTint)
                        Spacer(minLength: 4)
                        Button("Cancel") { droppingPin = false }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(appearance.onTint)
                            .frame(minHeight: DesignTokens.targetTouch)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 4)
                    .background(appearance.tint, in: RoundedRectangle(cornerRadius: 12))
                    .padding(.horizontal, 16)
                    .transition(reduceMotion ? .opacity : .opacity.combined(with: .move(edge: .top)))
                }
            }
        }
        .overlay(alignment: .bottom) { if draftPinPoint == nil { bottomBar } }
        .toolbar(.hidden, for: .navigationBar)
        .task(id: variant.key) {
            await load()
            if openFirstPin, !openedInitialPin, let pin = pins.first {
                openedInitialPin = true
                selectedPinId = pin.id
            }
        }
        .navigationDestination(isPresented: Binding(get: { selectedPin != nil }, set: { if !$0 { selectedPinId = nil } })) {
            if let pin = selectedPin {
                CanvasPinView(
                    store: store,
                    project: project,
                    pin: pin,
                    number: (pins.firstIndex(where: { $0.id == pin.id }) ?? 0) + 1,
                    openTask: { task in
                        selectedPinId = nil
                        openTask(task)
                    }
                )
            }
        }
        .composerBar {
            if let point = draftPinPoint {
                CanvasPinComposer(
                    store: store,
                    project: project,
                    screen: screen,
                    capture: point.capture,
                    idempotencyKey: point.id.uuidString,
                    x: point.x,
                    y: point.y,
                    cancel: { draftPinPoint = nil },
                    onCreated: { created in
                        draftPinPoint = nil
                        if let pin = created.pin { selectedPinId = pin.id }
                    }
                )
                .id(point.id)
            }
        }
        .statusBarHidden(scale > 1)
        // The store was retired (the session is over): nothing of it stays here, including the pin.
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
                PhoneUpdateLink(appState: store.appState, feature: "Adding pins") {
                    Text("Update Toolroll on your Mac to add pins.").font(.footnote).foregroundStyle(ToolrollTheme.muted)
                }
            }
            if let failure {
                HStack(spacing: 8) {
                    Text(failure)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button("Retry") { Task { await load() } }
                        .font(.footnote.weight(.semibold))
                        .frame(minHeight: DesignTokens.targetTouch)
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
                        withAnimation(reduceMotion ? nil : .spring(duration: DesignTokens.motionQuick, bounce: 0)) { droppingPin.toggle() }
                    } label: {
                        Label("Pin", systemImage: droppingPin ? "mappin.circle.fill" : "mappin.and.ellipse").labelStyle(.iconOnly)
                            .frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
                    }
                    .buttonStyle(.borderless)
                    .frame(minHeight: 44)
                    .accessibilityLabel(droppingPin ? "Cancel dropping pin" : "Drop a pin on this screen")
                }
                if !pins.isEmpty {
                    Button {
                        showPins.toggle()
                    } label: {
                        Label(showPins ? "Hide pins" : "Show pins", systemImage: showPins ? "mappin.slash" : "mappin")
                            .labelStyle(.iconOnly)
                    }
                    .buttonStyle(.borderless)
                    .frame(width: 44, height: 44)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 12)
    }

    // MARK: Loading

    private func load() async {
        let requested = variant
        failure = nil
        guard store.cachedImage(key: variant.key, kind: .full) == nil else {
            loading = false
            image = store.cachedImage(key: variant.key, kind: .full)
            return
        }
        loading = true
        defer { if requested == variant { loading = false } }
        do {
            let loaded = try await store.fullImage(project: project.id, screen: screen.id, variant: requested)
            guard requested == variant, store.isCurrent, !Task.isCancelled else { return }
            image = loaded
        } catch is CancellationError {
            return
        } catch let error as CanvasImageError {
            guard requested == variant, !Task.isCancelled else { return }
            failure = error == .changed ? "This screen was recaptured. Close it and open it again." : "The screenshot didn't arrive whole. Try again."
        } catch {
            guard requested == variant, !Task.isCancelled else { return }
            failure = loadFailureMessage(error)
        }
    }

    private func dropPin(x: Double, y: Double) {
        guard canPin, draftPinPoint == nil else { return }
        draftPinPoint = DraftPinPoint(capture: variant, x: x, y: y)
        droppingPin = false
        showPins = true
    }

    private func switchTo(_ next: CanvasScreenVariant) {
        image = nil
        resetZoom()
        variant = next
    }

    // MARK: Gestures

    private func fittedSize(in size: CGSize) -> CGSize {
        let aspect = shown.map { $0.size.width / max(1, $0.size.height) } ?? (variant.aspect.map { CGFloat($0) } ?? 0.46)
        let width = min(size.width - 24, (size.height) * aspect)
        return CGSize(width: max(1, width), height: max(1, width / max(0.01, aspect)))
    }

    private func magnify(fitted: CGSize, in container: CGSize) -> some Gesture {
        MagnifyGesture()
            .onChanged { value in
                let nextScale = min(6, max(1, lastScale * value.magnification))
                scale = nextScale
                offset = boundedImageOffset(offset, scale: nextScale, fitted: fitted, in: container)
            }
            .onEnded { _ in
                lastScale = scale
                if scale <= 1.01 {
                    resetZoom()
                } else {
                    offset = boundedImageOffset(offset, scale: scale, fitted: fitted, in: container)
                    lastOffset = offset
                }
            }
    }

    private func drag(fitted: CGSize, in container: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 8)
            .onChanged { value in
                if scale > 1 {
                    let proposed = CGSize(width: lastOffset.width + value.translation.width, height: lastOffset.height + value.translation.height)
                    offset = boundedImageOffset(proposed, scale: scale, fitted: fitted, in: container)
                } else {
                    dismissDrag = max(0, value.translation.height)
                }
            }
            .onEnded { value in
                if scale > 1 {
                    offset = boundedImageOffset(offset, scale: scale, fitted: fitted, in: container)
                    lastOffset = offset
                } else if value.translation.height > 120 || value.predictedEndTranslation.height > 260 {
                    dismiss()
                } else {
                    withAnimation(reduceMotion ? nil : .spring(duration: DesignTokens.motionQuick, bounce: 0)) { dismissDrag = 0 }
                }
            }
    }

    private func toggleZoom() {
        withAnimation(reduceMotion ? nil : .spring(duration: DesignTokens.motionQuick, bounce: 0)) {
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

/// A numbered pin on the screenshot, coloured by where it stands: open (accent), task filed (blue), done (green).
struct CanvasPinMarker: View {
    let number: Int
    let pin: CanvasPin
    @Environment(\.toolrollAppearance) private var appearance

    var body: some View {
        let isOpen = pin.status == .open || pin.status == .other
        Text("\(number)")
            .font(.caption.weight(.bold))
            .monospacedDigit()
            .foregroundStyle(isOpen ? appearance.onTint : Color.white)
            .frame(minWidth: 26, minHeight: 26)
            .background(Circle().fill(CanvasPinStyle.tone(pin.status, appearance: appearance)))
            .shadow(color: .black.opacity(0.18), radius: 3, y: 1)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
    }
}

@MainActor enum CanvasPinStyle {
    static func tone(_ status: CanvasPinStatus, appearance: ToolrollAppearance? = nil) -> Color {
        switch status {
        case .open, .other: return appearance?.tint ?? ToolrollTheme.ink
        case .filed: return ToolrollTheme.info
        case .done: return ToolrollTheme.success
        }
    }
}

/// A pin's text (repo content, shown as plain text), its task, and live actions (create task, mark done / reopen).
struct CanvasPinView: View {
    let store: CanvasStore
    let project: CanvasProject
    let pin: CanvasPin
    let number: Int
    let openTask: (String) -> Void
    @Environment(\.toolrollAppearance) private var appearance
    @State private var busy = false
    @State private var confirmingDelete = false
    @State private var problem: String?

    private var isDraft: Bool { store.isDraft(pin, project: project.id) }

    private var canWrite: Bool {
        store.appState.canWriteCanvas && (!store.appState.isOffline || store.appState.usesDemoData)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 8) {
                    let tone = CanvasPinStyle.tone(pin.status, appearance: appearance)
                    Text(isDraft ? "Draft" : pin.status.label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(tone)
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
                                .foregroundStyle(appearance.tintText)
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
                            Text("Create task")
                        }
                        .buttonStyle(InkButtonStyle(busy: busy))
                        .disabled(busy)
                        Text("Nothing builds until you approve the plan.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    } else if !store.appState.canWriteCanvas {
                        PhoneUpdateLink(appState: store.appState, feature: "Creating tasks from pins") {
                            Text("Update Toolroll on your Mac to create tasks from Canvas pins here.")
                                .font(DesignTokens.typeFootnote).foregroundStyle(ToolrollTheme.muted)
                        }
                    } else {
                        Text("Reconnect to create a task from this pin.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                } else if pin.status == .open && pin.kind == .options {
                    Text("Request options from Canvas on your Mac.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                }
                if canWrite && isDraft {
                    Button("Delete draft", role: .destructive) {
                        confirmingDelete = true
                    }
                    .frame(minHeight: DesignTokens.targetTouch)
                    .disabled(busy)
                    .confirmationDialog("Delete this draft from your Mac?", isPresented: $confirmingDelete, titleVisibility: .visible) {
                        Button("Delete draft", role: .destructive) {
                            guard !busy, isDraft else { return }
                            busy = true
                            Task {
                                defer { busy = false }
                                do { try await store.deleteDraft(pin, project: project.id) }
                                catch let error as CompanionRPCError where error.code == "invalid_params" {
                                    problem = "Update Toolroll on your Mac to delete drafts."
                                } catch let error as CompanionRPCError where ["not_found", "unavailable"].contains(error.code) {
                                    problem = "Couldn’t confirm deletion. Check this pin on your Mac."
                                } catch { problem = loadFailureMessage(error) }
                            }
                        }
                    }
                } else if canWrite {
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
        .navigationTitle("Pin \(number)")
        .navigationBarTitleDisplayMode(.inline)
        .discardingLinks()
    }

    private func createTask() async {
        guard !busy, canWrite else { return }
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
        guard !busy, canWrite else { return }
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

struct CanvasPinComposer: View {
    let store: CanvasStore
    let project: CanvasProject
    let screen: CanvasScreen
    let capture: CanvasScreenVariant
    let idempotencyKey: String
    let x: Double
    let y: Double
    let cancel: () -> Void
    let onCreated: (CanvasPinActionResult) -> Void

    @Environment(\.toolrollAppearance) private var appearance
    @State private var kind: CanvasPinKind = .change
    @State private var note = ""
    @State private var createTask = true
    @State private var saving = false
    @State private var problem: String?

    private var trimmedNote: String { note.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ViewThatFits(in: .horizontal) {
                HStack { pinSettings }.fixedSize()
                VStack(alignment: .leading) { pinSettings }
            }
            .disabled(saving)
            if let problem {
                Text(problem).font(.footnote).foregroundStyle(ToolrollTheme.danger)
            }
            if let message = CanvasNote.notice(note) {
                Text(message).font(.footnote)
                    .foregroundStyle(CanvasNote.tooLong(note) ? ToolrollTheme.danger : ToolrollTheme.muted)
            }
            Text(kind == .options ? "Request options from this draft on your Mac." :
                 createTask ? "Nothing builds until you approve the plan." : "Drafts stay on your Mac.")
                .font(.footnote).foregroundStyle(.secondary)
            InlineComposer(text: $note, prompt: kind == .change ? "What should change?" : kind == .options ? "What should we compare?" : "Add a comment",
                           action: createTask ? "Create task" : "Save draft", busy: saving,
                           enabled: !trimmedNote.isEmpty && !CanvasNote.tooLong(note), cancel: cancel) {
                Task { await submit() }
            }
        }
        .composerDock()
    }

    @ViewBuilder private var pinSettings: some View {
        Picker("Pin type", selection: $kind) {
            Text("Change").tag(CanvasPinKind.change)
            Text("Comment").tag(CanvasPinKind.comment)
            Text("Options").tag(CanvasPinKind.options)
        }
        .pickerStyle(.menu)
        .onChange(of: kind) { _, next in createTask = next == .change }
        if kind != .options {
            Toggle("Create task", isOn: $createTask).tint(appearance.toggleTint)
        }
    }

    private func submit() async {
        guard !saving, store.isCurrent, !(kind == .options && createTask), !trimmedNote.isEmpty, !CanvasNote.tooLong(note) else { return }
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
        } catch let error as CompanionRPCError where kind == .options && error.code == "invalid_params" {
            problem = "Update Toolroll on your Mac to save options."
        } catch let error as CompanionRPCError where error.code == CompanionRPCError.notFound {
            problem = "This screenshot is no longer available. Copy your note and reopen the screen."
        } catch {
            problem = loadFailureMessage(error)
        }
    }
}
