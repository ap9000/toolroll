import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

// Keep the route type consistent when a pin leads to a task and its changes.
enum CanvasRoute: Hashable {
    case project(CanvasProject)
    case route(Route)
}

/// Open a project from Work's Canvas to review screens and add pins.
struct CanvasHomeView: View {
    let appState: CompanionAppState
    @State private var store: CanvasStore
    @State private var path: [CanvasRoute]
    /// DEBUG launch route only: a screen to open in the project opened first (`<id>[@dark][@pin]`).
    private let openScreen: String?
    @Environment(\.dismiss) private var dismiss

    init(appState: CompanionAppState, openProject: CanvasProject? = nil, openScreen: String? = nil) {
        self.appState = appState
        self.openScreen = openScreen
        _store = State(initialValue: CanvasStore(appState: appState))
        _path = State(initialValue: openProject.map { [.project($0)] } ?? [])
    }

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) { content }
                    .padding(.horizontal, 20)
                    .padding(.top, 8)
                    .padding(.bottom, 28)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .navigationTitle("Canvas")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .refreshable { await store.loadProjects(quiet: true) }
            .navigationDestination(for: CanvasRoute.self) { route in
                switch route {
                case .project(let project):
                    CanvasProjectView(store: store, project: project, openScreen: openScreen) { task in path.append(.route(.task(task))) }
                case .route(let destination):
                    RouteScreen(appState: appState, route: destination)
                }
            }
            .task {
                if appState.canvasSupport == .unknown { await appState.reconnect(quiet: true) }
                if appState.canvasSupport == .yes { await store.loadProjects() }
            }
        }
        .environment(\.openRoute, { route in
            if case .route(.diff) = path.last { path.removeLast() }
            path.append(.route(route))
        })
        .environment(\.replaceTaskRoute, { id in
            if case .route(.task) = path.last { path.removeLast() }
            path.append(.route(.task(id)))
        })
        .discardingLinks()
        .onChange(of: appState.leadChat.tab) { _, tab in
            if tab == .lead || tab == .threads { dismiss() }
        }
        .onChange(of: appState.leadChat.threadPath) { _, path in
            if appState.leadChat.tab == .threads && !path.isEmpty { dismiss() }
        }
        // Removed, refused, paired again, demo in or out: the old store is retired for good (nothing it read stays on
        // screen), a new one stands in for the new session, and the Canvas closes.
        .onChange(of: appState.canvasSession) { _, _ in
            store.retire()
            store = CanvasStore(appState: appState)
            path = []
            dismiss()
        }
    }

    @ViewBuilder private var content: some View {
        switch appState.canvasSupport {
        case .macTooOld:
            PhoneUpdateLink(appState: appState, feature: "Canvas") {
                CanvasNotice(symbol: "arrow.down.circle", title: "Update Toolroll on your Mac",
                             message: "Canvas needs a newer version of Toolroll.")
            }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .unknown:
            CanvasNotice(symbol: "wifi.exclamationmark", title: "Can't reach your Mac",
                         message: "The Canvas is read from your Mac. Connect to it, then try again.") {
                Task {
                    await appState.reconnect(quiet: false)
                    if appState.canvasSupport == .yes { await store.loadProjects() }
                }
            }
        case .yes:
            projectList
        }
    }

    @ViewBuilder private var projectList: some View {
        let projects = store.projects
        if let list = projects.value {
            if let failure = projects.failure { CanvasInlineError(message: failure) { Task { await store.loadProjects() } } }
            if list.isEmpty {
                CanvasNotice(symbol: "square.grid.2x2", title: "No projects",
                             message: "Projects you can see on your Mac appear here.")
            } else {
                let withCanvas = list.filter(\.hasCanvas)
                let without = list.filter { !$0.hasCanvas }
                if !withCanvas.isEmpty { projectGroup(withCanvas, title: "Projects") }
                if !without.isEmpty { projectGroup(without, title: "No captures yet") }
            }
        } else if let failure = projects.failure {
            CanvasNotice(symbol: "exclamationmark.triangle", title: "Couldn't load projects", message: failure) {
                Task { await store.loadProjects() }
            }
        } else {
            CanvasLoading(label: "Loading projects…")
        }
    }

    private func projectGroup(_ projects: [CanvasProject], title: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(ToolrollTheme.muted)
                .accessibilityAddTraits(.isHeader)
            VStack(spacing: 0) {
                ForEach(Array(projects.enumerated()), id: \.element.id) { index, project in
                    if index > 0 { Divider().overlay(ToolrollTheme.hairline).padding(.leading, 52) }
                    NavigationLink(value: CanvasRoute.project(project)) {
                        HStack(spacing: 12) {
                            Image(systemName: project.hasCanvas ? "square.grid.2x2" : "square.dashed")
                                .font(.body)
                                .foregroundStyle(project.hasCanvas ? ToolrollTheme.ink : ToolrollTheme.subtle)
                                .frame(width: 24)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(project.name)
                                    .font(.body.weight(.medium))
                                    .foregroundStyle(ToolrollTheme.ink)
                                    .lineLimit(1)
                                Text(project.hasCanvas ? "Has captures" : (store.appState.canWriteCanvas ? "Tap to capture screens" : "Nothing captured on the Mac yet"))
                                    .font(.footnote)
                                    .foregroundStyle(ToolrollTheme.muted)
                            }
                            Spacer(minLength: 8)
                            Image(systemName: "chevron.right")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.subtle)
                                .accessibilityHidden(true)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 13)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityElement(children: .combine)
                    .accessibilityHint("Opens its screens")
                }
            }
            .card()
        }
        .padding(.top, 4)
    }
}

// MARK: - One project's screens

struct CanvasProjectView: View {
    let store: CanvasStore
    let project: CanvasProject
    var openScreen: String?
    let openTask: (String) -> Void
    @Environment(\.scenePhase) private var phase
    @State private var showingPages = false
    @State private var viewing: CanvasViewing?
    @State private var refreshed = 0
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.toolrollAppearance) private var appearance

    private var captureAccess: Bool {
        store.appState.canWriteCanvas && (!store.appState.isOffline || store.appState.usesDemoData)
    }

    private var canCapture: Bool {
        captureAccess && capture?.capabilities.canStart == true
    }

    /// What the Mac last said, also while it can't be reached.
    private var needsSetup: Bool {
        store.appState.canWriteCanvas && capture?.capabilities.canStart == false
    }

    private var capture: CanvasCaptureStatus? {
        store.captureStatus(project.id)
    }

    private var followCapture: Bool {
        phase == .active && captureAccess && !showingPages && viewing == nil && isCapturing
    }

    private var isCapturing: Bool {
        capture?.state == .running
    }

    var body: some View {
        let listing = store.listing(project.id)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 22) {
                if let capture {
                    if capture.state == .running {
                        captureRunningBanner(capture)
                    } else if needsSetup {
                        CanvasNotice(symbol: "camera.viewfinder", title: "Set up capture on your Mac",
                                     message: capture.error ?? "In Canvas, choose Set up capture and approve a server or HTML files.")
                    } else if canCapture, capture.state == .failed, let message = capture.error ?? store.captureError(project.id) {
                        CanvasInlineError(message: message) {
                            Task { await store.startCapture(project: project.id) }
                        }
                    }
                }
                if let value = listing.value {
                    if let failure = listing.failure { CanvasInlineError(message: failure) { Task { await store.loadProject(project.id) } } }
                    if value.sections.allSatisfy({ $0.capturedCount == 0 }), !isCapturing, capture?.state != .failed {
                        if canCapture {
                            CanvasNotice(symbol: "camera.viewfinder", title: "No captures yet",
                                         message: "Use the target approved on your Mac.", actionLabel: "Capture screens") {
                                Task { await store.startCapture(project: project.id) }
                            }
                        } else if store.appState.canWriteCanvas, capture?.capabilities.canStart == true {
                            CanvasNotice(symbol: "camera.viewfinder", title: "No captures yet",
                                         message: "You can capture screens from here once your Mac is connected.")
                        } else if !needsSetup {
                            CanvasNotice(symbol: "camera.viewfinder", title: "No captures yet",
                                         message: "Open Canvas on your Mac to capture screens.")
                        }
                    }
                    ForEach(value.sections) { section in
                        sectionView(section)
                    }
                    if store.pinList(project.id).value?.more == true {
                        Text("Some pins aren't shown here. Open the Canvas on your Mac to see them all.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                } else if let failure = listing.failure {
                    CanvasNotice(symbol: "exclamationmark.triangle", title: "Couldn't load the Canvas", message: failure) {
                        Task { await store.loadProject(project.id) }
                    }
                } else {
                    CanvasLoading(label: "Loading screens…")
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .padding(.bottom, 28)
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .navigationTitle(project.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if store.appState.usesDemoData || CanvasFeature.supportsPages(store.appState.macFeatures) {
                ToolbarItem(placement: .topBarTrailing) { Button("Pages") { showingPages = true } }
            }
            if canCapture, listing.value?.sections.contains(where: { $0.capturedCount > 0 }) == true {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await store.startCapture(project: project.id) }
                    } label: {
                        if isCapturing {
                            ProgressView()
                        } else {
                            Label("Capture", systemImage: "camera.viewfinder")
                        }
                    }
                    .disabled(isCapturing)
                    .tint(appearance.tintText)
                    .accessibilityLabel(isCapturing ? "Capturing screens on your Mac" : "Capture or refresh screens on your Mac")
                }
            }
        }
        .refreshable {
            await store.loadProject(project.id, quiet: true)
            await store.loadCaptureStatus(project.id)
            if store.listing(project.id).phase == .loaded { refreshed += 1 }
        }
        .sensoryFeedback(.success, trigger: refreshed)
        .task {
            let hasCached = store.listing(project.id).value != nil
            await store.loadProject(project.id, quiet: hasCached)
            await store.loadCaptureStatus(project.id)
            #if DEBUG
            openDebugScreen()
            #endif
        }
        .task(id: followCapture) {
            if followCapture {
                await store.followCapture(project.id)
            }
        }
        .sheet(isPresented: $showingPages) { CanvasProjectPages(app: store.appState, canvas: project.id) }
        .fullScreenCover(item: $viewing) { item in
            CanvasScreenViewer(store: store, project: project, screen: item.screen, startVariant: item.variant, openFirstPin: item.openPin) { task in
                viewing = nil
                openTask(task)
            }
        }
    }

    private func captureRunningBanner(_ status: CanvasCaptureStatus) -> some View {
        HStack(spacing: 12) {
            ProgressView()
                .tint(appearance.tintText)
            VStack(alignment: .leading, spacing: 2) {
                Text("Capturing on your Mac")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                Text(status.progress ?? "Preparing screens…")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .lineLimit(2)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .card(radius: 12)
    }

    private func sectionView(_ section: CanvasSection) -> some View {
        let supported = canCapture && capture?.capabilities.permits(section.kind, id: section.id) == true
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(section.title)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                    .accessibilityAddTraits(.isHeader)
                if section.stale == true { CanvasStaleBadge() }
                Spacer(minLength: 0)
                if supported, capture?.capabilities.app.isEmpty == false {
                    Button {
                        let target = section.kind == .web ? "web" : "app"
                        let surface = section.kind == .app ? section.id : nil
                        Task { await store.startCapture(project: project.id, target: target, surface: surface) }
                    } label: {
                        Text(section.capturedCount == 0 ? "Capture" : "Recapture")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(PillButtonStyle(filled: section.stale == true || section.capturedCount == 0))
                    .disabled(isCapturing)
                }
            }
            if let meta = meta(section) {
                Text(meta)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
            }
            if canCapture && !supported && section.kind == .app {
                Text("Start Simulator captures in Canvas on your Mac.")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
            } else if section.stale == true {
                Text(supported
                    ? "The code changed since these screens were captured."
                    : "The code changed since these were captured. Recapture on your Mac to update them.")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            LazyVGrid(columns: columns(section.kind), alignment: .leading, spacing: 16) {
                ForEach(section.screens) { screen in
                    CanvasTile(store: store, project: project, screen: screen, wide: section.kind == .web) { variant in
                        viewing = CanvasViewing(screen: screen, variant: variant)
                    }
                }
            }
        }
    }

    #if DEBUG
    private func openDebugScreen() {
        guard let openScreen, viewing == nil else { return }
        let parts = openScreen.split(separator: "@").map(String.init)
        guard let id = parts.first, let screen = store.listing(project.id).value?.screen(id) else { return }
        let variant = parts.contains("dark") ? screen.variant(.dark) : screen.preferred(dark: colorScheme == .dark)
        if let variant { viewing = CanvasViewing(screen: screen, variant: variant, openPin: parts.contains("pin")) }
    }
    #endif

    private func columns(_ kind: CanvasSectionKind) -> [GridItem] {
        kind == .web
            ? [GridItem(.adaptive(minimum: 150, maximum: 320), spacing: 12, alignment: .top)]
            : [GridItem(.adaptive(minimum: 96, maximum: 180), spacing: 12, alignment: .top)]
    }

    private func meta(_ section: CanvasSection) -> String? {
        let parts = [section.device, CanvasWords.captured(section.capturedAt), CanvasWords.shortCommit(section.commit)].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// The screen and variant the viewer opens on.
struct CanvasViewing: Identifiable {
    let screen: CanvasScreen
    let variant: CanvasScreenVariant
    var openPin = false
    var id: String { "\(screen.id)#\(variant.key)" }
}

/// One screen in the grid: its thumbnail (the variant matching this phone's appearance), title, pin count and staleness.
struct CanvasTile: View {
    let store: CanvasStore
    let project: CanvasProject
    let screen: CanvasScreen
    let wide: Bool
    let open: (CanvasScreenVariant) -> Void
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let variant = screen.preferred(dark: colorScheme == .dark)
        VStack(alignment: .leading, spacing: 6) {
            if let variant {
                Button { open(variant) } label: {
                    CanvasThumb(store: store, project: project.id, screen: screen.id, variant: variant, fallbackAspect: wide ? 1.6 : 0.46)
                        .overlay(alignment: .topTrailing) {
                            if screen.pins > 0 { CanvasPinCount(count: screen.pins).padding(6) }
                        }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(accessibilityText)
                .accessibilityHint("Opens it full size")
            } else {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(ToolrollTheme.raised)
                    .aspectRatio(wide ? 1.6 : 0.46, contentMode: .fit)
                    .overlay {
                        Text("Not captured yet")
                            .font(.caption)
                            .foregroundStyle(ToolrollTheme.subtle)
                            .multilineTextAlignment(.center)
                            .padding(6)
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(screen.title), not captured yet")
            }
            Text(screen.title)
                .font(.footnote.weight(.medium))
                .foregroundStyle(ToolrollTheme.ink)
                .lineLimit(2)
                .accessibilityHidden(true)
            if screen.stale == true, variant != nil {
                CanvasStaleBadge()
                    .accessibilityHidden(true)
            }
        }
    }

    private var accessibilityText: String {
        var parts = [screen.title]
        if screen.pins > 0 { parts.append(screen.pins == 1 ? "1 pin" : "\(screen.pins) pins") }
        if screen.stale == true { parts.append("out of date") }
        return parts.joined(separator: ", ")
    }
}

/// A capture's thumbnail, loaded once (memory, disk, then the Mac).
struct CanvasThumb: View {
    let store: CanvasStore
    let project: String
    let screen: String
    let variant: CanvasScreenVariant
    let fallbackAspect: Double
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        let shown = store.isCurrent ? image ?? store.cachedImage(key: variant.key, kind: .thumb) : nil
        ZStack {
            ToolrollTheme.raised
            if let shown {
                Image(uiImage: shown)
                    .resizable()
                    .scaledToFit()
                    .accessibilityHidden(true)
            } else if failed {
                Image(systemName: "photo")
                    .foregroundStyle(ToolrollTheme.subtle)
                    .accessibilityHidden(true)
            } else {
                ProgressView().controlSize(.small)
            }
        }
        .aspectRatio(variant.aspect ?? fallbackAspect, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .task(id: variant.key) {
            guard image == nil, store.cachedImage(key: variant.key, kind: .thumb) == nil else { return }
            do {
                image = try await store.thumbnail(project: project, screen: screen, variant: variant)
                failed = false
            } catch {
                failed = !(error is CancellationError)
            }
        }
    }
}

// MARK: - Small parts

struct CanvasStaleBadge: View {
    var body: some View {
        Text("Out of date")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(ToolrollTheme.muted)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(ToolrollTheme.raised, in: Capsule())
            .accessibilityLabel("Out of date: the code changed since this capture")
    }
}

struct CanvasPinCount: View {
    let count: Int

    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: "mappin")
                .font(.caption2.weight(.bold))
            Text("\(count)")
                .font(.caption2.weight(.bold))
                .monospacedDigit()
        }
        .foregroundStyle(ToolrollTheme.onInk)
        .padding(.horizontal, 6)
        .padding(.vertical, 3)
        .background(ToolrollTheme.ink, in: Capsule())
        .accessibilityHidden(true)
    }
}

struct CanvasLoading: View {
    let label: String

    var body: some View {
        HStack(spacing: 10) {
            ProgressView()
            Text(label)
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
        .accessibilityElement(children: .combine)
    }
}

struct CanvasNotice: View {
    let symbol: String
    let title: String
    let message: String
    let actionLabel: String
    var retry: (() -> Void)?

    init(symbol: String, title: String, message: String, actionLabel: String = "Try again", retry: (() -> Void)? = nil) {
        self.symbol = symbol
        self.title = title
        self.message = message
        self.actionLabel = actionLabel
        self.retry = retry
    }

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.title2)
                .foregroundStyle(ToolrollTheme.muted)
                .accessibilityHidden(true)
            Text(title)
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
                .multilineTextAlignment(.center)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            if let retry {
                Button(actionLabel, action: retry)
                    .buttonStyle(OutlineButtonStyle())
                    .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
        .padding(.horizontal, 20)
        .card()
    }
}

struct CanvasInlineError: View {
    let message: String
    let retry: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.danger)
                .accessibilityHidden(true)
            Text(message)
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button("Retry", action: retry)
                .font(.footnote.weight(.semibold))
                .frame(minHeight: DesignTokens.targetTouch)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .card(radius: 10)
    }
}
