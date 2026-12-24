import SwiftUI
import UIKit
import ToolrollCompanionCore
import ToolrollSharedUI
import UniformTypeIdentifiers

struct CanvasPageCards: View {
    let app: CompanionAppState
    let place: CanvasPagePlace
    let running: Bool
    var readOnly = false
    var composerFocused = false
    var focusComposer: () -> Void = {}
    @Environment(\.scenePhase) private var phase
    @State private var list: CanvasPageList?
    @State private var refresh = 0

    private var supported: Bool { app.usesDemoData || CanvasFeature.supportsPages(app.macFeatures) }

    private func card(_ page: CanvasPageSummary, in list: CanvasPageList) -> some View {
        CanvasPageCard(app: app, place: place, summary: page, project: list.project,
                       editable: list.canEdit && !readOnly, composerFocused: composerFocused,
                       focusComposer: focusComposer, refresh: { refresh += 1 })
            .id(list.project.id + page.slug)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let list, supported || app.isOffline {
                ForEach(list.pages.prefix(3)) { page in
                    card(page, in: list)
                }
                if list.total > 3 {
                    let label = "\(list.total - 3) more in Library"
                    if let url = app.listURL("/library?kind=page&project=" + list.project.id) {
                        Link(label, destination: url).frame(minHeight: 44)
                            .environment(\.openURL, OpenURLAction { _ in .systemAction })
                    } else {
                        NavigationLink(label) {
                            ScrollView {
                                LazyVStack(spacing: 12) {
                                    ForEach(list.pages.dropFirst(3)) { page in
                                        card(page, in: list)
                                    }
                                }.padding()
                            }.navigationTitle("Library")
                        }
                    }
                }
            }
        }
        .onChange(of: running) { wasRunning, active in
            if wasRunning && !active { refresh += 1 }
        }
        .task(id: "\(phase)-\(supported)-\(app.canRunActions)-\(refresh)") {
            guard phase == .active, supported, app.canRunActions else { return }
            let session = app.canvasSession
            do {
                let current = try await app.canvasFetch { [place] in try await $0.pages(at: place) }
                guard session == app.canvasSession, !Task.isCancelled else { return }
                list = current
            } catch let failure as CompanionRPCError where failure.invalidatesCanvasPage {
                if session == app.canvasSession && !Task.isCancelled { list = nil }
            } catch {}
        }
    }
}

private struct PageOptions: View {
    let options: [CanvasPageOption]
    @Binding var key: String
    @Environment(\.dynamicTypeSize) private var size

    @ViewBuilder var body: some View {
        if options.count > 1 {
            if options.count > 5 || size.isAccessibilitySize {
                Picker("Option", selection: $key) {
                    ForEach(options) { option in
                        Text(verbatim: option.key + "  " + option.title).tag(option.key)
                    }
                }.pickerStyle(.menu).frame(minHeight: 44)
            } else {
                Picker("Option", selection: $key) {
                    ForEach(options) { option in Text(verbatim: option.key).tag(option.key) }
                }.pickerStyle(.segmented)
            }
        }
    }
}

private let pageChanged = "This page changed. Check it and apply again."
private let pageApplied = "Applied. Send the message when you’re ready."

private struct CanvasPageCard: View {
    let app: CompanionAppState
    let place: CanvasPagePlace
    let summary: CanvasPageSummary
    let project: CanvasPageProject
    let editable: Bool
    let composerFocused: Bool
    let focusComposer: () -> Void
    let refresh: () -> Void
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollThemeColors) private var colors
    @Namespace private var transition
    @AccessibilityFocusState private var openFocused: Bool
    @State private var presented = false
    @State private var restoreComposer = false
    @State private var selected: String?
    @State private var detail: CanvasPageDetail?
    @State private var message: String?
    @State private var saving = false
    @State private var retry: (digest: String, option: String, key: String)?
    @State private var reload = 0

    private var chosen: String? {
        if let detail { return detail.page.frontmatter.chosenOption }
        return summary.chosenOption
    }
    private var options: [CanvasPageOption] { detail?.options ?? summary.options }
    private var option: CanvasPageOption? {
        let key = selected ?? chosen
        return options.first { $0.key == key } ?? options.first
    }
    private var selection: Binding<String> {
        Binding(get: { option?.key ?? "" }, set: {
            selected = $0
            if message != pageChanged { message = nil }
        })
    }
    private var canEdit: Bool { editable && detail?.canEdit != false }
    private var inspector: Bool { width == .regular && UIDevice.current.userInterfaceIdiom == .pad }
    private var applyLabel: String {
        "Apply" + (option.map { " " + $0.key } ?? "") + " to " + place.kind
    }

    var body: some View {
        Group {
            if inspector {
                card.inspector(isPresented: $presented) {
                    reader.inspectorColumnWidth(min: 360, ideal: 460, max: 680)
                }
            } else if #available(iOS 18.0, *), !reduceMotion {
                card.matchedTransitionSource(id: summary.slug, in: transition)
                    .sheet(isPresented: $presented, onDismiss: restoreFocus) {
                        reader.navigationTransition(.zoom(sourceID: summary.slug, in: transition))
                    }
            } else {
                card.sheet(isPresented: $presented, onDismiss: restoreFocus) { reader }
            }
        }
        .onChange(of: presented) { _, open in
            if !open && inspector { restoreFocus() }
        }
        .onChange(of: summary) { _, _ in
            if !presented && !saving {
                detail = nil
                if summary.chosenOption != selected { message = nil }
            }
        }
    }

    private func restoreFocus() {
        if restoreComposer { focusComposer() }
        else { openFocused = true }
        restoreComposer = false
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: detail?.page.frontmatter.title ?? summary.title)
                    .font(DesignTokens.typeBody.weight(.semibold)).lineLimit(2)
                HStack {
                    Text(summary.genre == "ab-decision" ? "Decision" : "Page")
                    if let date = RelativeTime.date(summary.updatedAt) { Text(RelativeTime.ago(date)) }
                    if summary.status == "archived" { Text("Archived") }
                }.font(.footnote).foregroundStyle(.secondary)
            }
            PageOptions(options: options, key: selection).disabled(saving)
            VStack(alignment: .leading, spacing: 4) {
                if let option, !option.title.isEmpty { Text(verbatim: option.title).font(.headline).lineLimit(2) }
                let preview = option == nil ? summary.preview : summary.options.first { $0.key == option?.key }?.preview ?? ""
                if !preview.isEmpty && preview != summary.title { Text(verbatim: preview).lineLimit(3) }
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) { actions }.fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading, spacing: 0) { actions }
            }
            if app.isOffline && canEdit { Text("Offline").font(.footnote).foregroundStyle(.secondary) }
            else if let message { Text(message).font(.footnote) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard))
    }

    @ViewBuilder private var actions: some View {
        Button {
            restoreComposer = composerFocused
            if message != pageChanged { message = nil }
            presented = true
        } label: {
            Text("Open in Canvas").font(.callout.weight(.semibold)).frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityFocused($openFocused)
        if let option {
            if chosen == option.key {
                Label("Applied \(option.key)", systemImage: "checkmark").font(.callout)
            } else if canEdit {
                Button { apply() } label: {
                    Text(applyLabel).font(.callout).frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(saving || !app.canRunActions)
            }
        }
    }

    private var reader: some View {
        NavigationStack {
            PageDocument(app: app, project: project, slug: summary.slug, title: summary.title,
                         selection: selection, detail: $detail, message: $message, reload: reload,
                         close: { presented = false }, sendImage: sendImage, editable: editable, refresh: refresh) {
                if canEdit, detail != nil {
                    VStack(spacing: 8) {
                        if app.isOffline { Text("Offline").font(.footnote) }
                        if let option, chosen == option.key {
                            Label("Applied \(option.key)", systemImage: "checkmark")
                        } else {
                            Button { apply() } label: {
                                Text(applyLabel).frame(maxWidth: .infinity, minHeight: 44)
                            }
                            .buttonStyle(.borderedProminent).buttonBorderShape(.roundedRectangle)
                            .disabled(saving || !app.canRunActions)
                        }
                    }.padding(.horizontal).padding(.bottom, 8).background(.background)
                }
            }
            .disabled(saving)
        }
        .interactiveDismissDisabled(saving)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }

    private var sendImage: ((PreparedAttachment) -> Void)? {
        guard case .task(let id) = place, canEdit, app.leadChat.canAttach else { return nil }
        return { attachment in
            presented = false
            let chat = app.leadChat
            chat.open(.task(id), title: app.row(id)?.title)
            chat.addCanvasImage(attachment)
        }
    }

    private func apply() {
        guard !saving, canEdit, app.canRunActions else { return }
        let session = app.canvasSession, target = place, picked = option, opened = detail, fromReader = presented
        let directAccess = app.leadChat.directAccessGeneration
        let chat = app.leadChat, ticket = app.leadChat.ticket()
        func stillHere() -> Bool {
            guard session == app.canvasSession, chat.admits(ticket) else { return false }
            if case .thread = target, chat.directAccessGeneration != directAccess { return false }
            return true
        }
        guard stillHere() else { return }
        saving = true
        message = nil
        Task {
            defer { saving = false }
            do {
                let current: CanvasPageDetail
                if let opened { current = opened }
                else {
                    current = try await app.canvasFetch { [project, summary] in
                        try await $0.page(project: project.id, slug: summary.slug, head: false)
                    }
                }
                guard stillHere(), app.canRunActions, current.canEdit == true,
                      current.project.id == project.id, current.page.slug == summary.slug,
                      current.returns.contains(where: { $0.visible && $0.kind == target.kind && $0.id == target.id }) else {
                    message = "Reopen this page to check access."
                    return
                }
                // Only the exact version on screen is applied: the reader's own, or the one this card shows.
                guard (fromReader && opened != nil) || current.page.digest == summary.digest else {
                    detail = current
                    message = pageChanged
                    presented = true
                    refresh()
                    return
                }
                if let picked {
                    let digest = current.page.digest
                    let key: String
                    if let retry, retry.digest == digest && retry.option == picked.key { key = retry.key }
                    else { key = UUID().uuidString }
                    retry = (digest, picked.key, key)
                    let saved = try await app.canvasFetch { [project, summary] in
                        try await $0.choose(project: project.id, slug: summary.slug, option: picked.key,
                                            expectedDigest: digest, idempotencyKey: key)
                    }
                    guard stillHere(), saved.project.id == project.id, saved.page.slug == summary.slug,
                          saved.page.frontmatter.chosenOption == picked.key else { return }
                    detail = saved
                    retry = nil
                }
                let line = CanvasPageApply.line(slug: summary.slug, title: current.page.frontmatter.title, option: picked)
                func appending(to draft: String) -> String {
                    draft + (draft.isEmpty || draft.hasSuffix("\n") ? "" : "\n") + line
                }
                selected = picked?.key
                message = pageApplied
                switch target {
                case .thread(let id):
                    let draft = chat.book.drafts["direct:" + id] ?? ""
                    chat.setDirectDraft(appending(to: draft), thread: id)
                    if presented { restoreComposer = true } else { focusComposer() }
                case .task(let id):
                    chat.open(.task(id), title: app.row(id)?.title)
                    chat.draft = appending(to: chat.draft)
                    chat.canvasDraftReady()
                }
                presented = false
                refresh()
            } catch let error as CompanionRPCError where error.code == "stale" {
                guard session == app.canvasSession else { return }
                message = pageChanged
                retry = nil
                detail = nil
                reload += 1
                presented = true
                refresh()
            } catch {
                if session == app.canvasSession { message = app.isOffline ? "Offline" : "Couldn’t apply this page. Try again." }
            }
        }
    }
}

private struct PageDocument<Footer: View>: View {
    let app: CompanionAppState
    let project: CanvasPageProject
    let slug: String
    let title: String
    @Binding var selection: String
    @Binding var detail: CanvasPageDetail?
    @Binding var message: String?
    let reload: Int
    let close: () -> Void
    let sendImage: ((PreparedAttachment) -> Void)?
    var editable = true
    var refresh: () -> Void = {}
    @Environment(\.toolrollThemeColors) private var colors
    private struct Citation: Hashable {
        let index: Int
        let session, digest: String
    }
    @State private var citation: Citation?
    @State private var history = false
    @State private var writing = false
    @ViewBuilder let footer: () -> Footer
    @State private var changes = false
    @State private var loading = true
    @State private var failure: String?
    @State private var retry = 0
    @State private var link: String?
    @State private var linkedTask: String?
    @Environment(\.openRoute) private var openRoute

    private var pageTitle: String { detail?.page.frontmatter.title ?? title }
    private var option: String? { selection.isEmpty ? nil : selection }
    private var url: URL? {
        guard let origin = app.listURL("/"),
              var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false),
              slug.range(of: #"^[a-z0-9][a-z0-9-]{0,79}$"#, options: .regularExpression) != nil,
              project.id.range(of: #"^[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil else { return nil }
        parts.path = "/canvas/" + slug
        parts.queryItems = [URLQueryItem(name: "project", value: project.id)]
        if let option { parts.queryItems?.append(URLQueryItem(name: "option", value: option)) }
        return parts.url
    }

    var body: some View {
        if writing, let current = detail, let owner = current.draftScope, current.canEdit == true, editable {
            PhonePageWriting(app: app, project: project.id, owner: owner, original: current, cancel: { writing = false }) { value in
                detail = value
                message = nil
                changes = false
                writing = false
                refresh()
            }
        } else {
            reader
        }
    }

    private var reader: some View {
        VStack(spacing: 12) {
            if let message, !app.isOffline { Text(message).font(.callout).frame(maxWidth: .infinity, alignment: .leading) }
            if let failure {
                ContentUnavailableView {
                    Text(failure)
                } actions: {
                    Button("Try again") { retry += 1 }.disabled(!app.canRunActions)
                }
            } else if loading {
                VStack(alignment: .leading, spacing: 12) {
                    Text(pageTitle).font(.title2)
                    Text("Loading the latest version of this page in Canvas.\n\nLoading the selected option.")
                }
                .redacted(reason: .placeholder)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .accessibilityElement(children: .ignore).accessibilityLabel("Loading page")
            } else if let detail {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if detail.page.frontmatter.status == "archived" {
                            Text("Archived").font(.footnote).foregroundStyle(.secondary)
                        }
                        if changes {
                            PageChanges(detail: detail, option: option)
                        } else {
                            Text(verbatim: pageTitle).font(DesignTokens.typeTitle2)
                            document(detail, session: app.canvasSession)
                                .environment(\.openURL, OpenURLAction { url in
                                    if let index = PageCitations.index(url) {
                                        citation = Citation(index: index, session: app.canvasSession, digest: detail.page.digest)
                                        return .handled
                                    }
                                    if url.scheme == "canvas-page", let target = url.host {
                                        link = target
                                        return .handled
                                    }
                                    return ["http", "https"].contains(url.scheme?.lowercased() ?? "") ? .systemAction : .discarded
                                })
                        }
                    }
                    .frame(maxWidth: 680, alignment: .leading)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 16)
                }
                .id("\(selection)-\(changes)")
            }
        }
        .frame(maxWidth: 680)
        .padding(.horizontal)
        .safeAreaInset(edge: .bottom) {
            if !loading && failure == nil {
                VStack(spacing: 8) {
                    if let detail {
                        PageOptions(options: detail.options, key: $selection)
                    }
                    Picker("View", selection: $changes) {
                        Text("Preview").tag(false)
                        Text("Changes").tag(true)
                    }.pickerStyle(.segmented)
                    footer()
                }
                .padding(.horizontal)
                .padding(.bottom, 8)
            }
        }
        .background(colors.surfaceContent)
        .navigationTitle(changes ? pageTitle : "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("Done", action: close).keyboardShortcut(.cancelAction)
            }
            if let detail, failure == nil, !loading {
                if editable, detail.canEdit == true, detail.draftScope != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Edit") { changes = false; writing = true }
                    }
                }
                ToolbarItem(placement: .primaryAction) {
                    Menu("More", systemImage: "ellipsis") {
                        if app.usesDemoData || app.macFeatures?.contains("canvas.v5") == true {
                            Button("History", systemImage: "clock") { history = true }
                        }
                        if let url {
                            Button { UIPasteboard.general.url = url } label: {
                                Label("Copy link", systemImage: "link")
                                Text("Only people who can sign in")
                            }
                        }
                        let export = PageImage(title: pageTitle, markdown: shown(detail.page.body))
                        ShareLink(item: export, preview: SharePreview(pageTitle, image: Image(systemName: "doc"))) {
                            Label("Save image", systemImage: "square.and.arrow.up")
                        }
                        if let sendImage {
                            Button("Send image to chat", systemImage: "bubble.left") {
                                do {
                                    let png = try export.render()
                                    guard png.count <= ChatAttachmentLimits.imageBytes else {
                                        message = "This image is too large for chat. Save it instead."
                                        return
                                    }
                                    sendImage(PreparedAttachment(kind: "image", mime: "image/png", filename: "Canvas.png", data: png))
                                } catch { message = "Couldn’t create an image. Try again." }
                            }.disabled(!app.canRunActions)
                        }
                    }
                }
            }
        }
        .navigationDestination(isPresented: $history) {
            if let current = detail {
                let session = app.canvasSession
                CanvasPageHistoryView(detail: current, read: { reference in
                    try await guardedRead(current, session: session, visible: { history }) {
                        try await $0.pageHistory(current, reference: reference)
                    }
                }, changes: { PageChanges(detail: $0, option: nil) })
                .id(current.project.id + current.page.slug + current.page.digest)
            }
        }
        .navigationDestination(item: $citation) { target in
            if let current = detail, current.page.digest == target.digest, target.session == app.canvasSession {
                PageEvidenceView(index: target.index, openTask: { task in
                    guard citation == target, current == detail, target.session == app.canvasSession else { return }
                    close()
                    openRoute(.task(task))
                }) { reference in
                    try await guardedRead(current, session: target.session, visible: { citation == target }) {
                        try await $0.pageEvidence(current, reference: reference)
                    }
                }
            } else { Text("This item is unavailable.") }
        }
        .onChange(of: app.canvasSession) { history = false; citation = nil; linkedTask = nil }
        .onChange(of: slug) { history = false; citation = nil; linkedTask = nil }
        .navigationDestination(item: $linkedTask) { id in
            TaskDetailView(appState: app, taskId: id)
        }
        .navigationDestination(item: $link) { target in
            if target.range(of: #"^rm-[1-9][0-9]{0,9}$"#, options: .regularExpression) != nil {
                RoadmapDetailView(appState: app, itemId: target, onOpenTask: { id in
                    close()
                    openRoute(.task(id))
                })
            } else {
                LinkedPage(app: app, project: project, slug: target, close: close, editable: editable)
            }
        }
        .task(id: "\(reload)-\(retry)-\(changes)") { await load() }
    }

    @ViewBuilder private func document(_ current: CanvasPageDetail, session: String) -> some View {
        if current.page.body.contains("[[live:") || current.page.body.contains("roadmap:") {
            PageBlocksView(detail: current, option: option, active: !history && citation == nil && link == nil && linkedTask == nil,
                read: { reference in
                    try await guardedRead(current, session: session, visible: { !changes && !writing }) {
                        try await $0.pageBlocks(current, reference: reference)
                    }
                }, openTask: { id in
                    guard session == app.canvasSession, current == detail else { return }
                    linkedTask = id
                }, markdown: { PagePreview(markdown: $0, citations: $1) })
                .id(current.project.id + current.page.slug + current.page.digest).id(session)
        } else {
            let citations = PageCitations(current.page.body)
            PagePreview(markdown: shown(citations.markdown), citations: citations)
        }
    }

    private func shown(_ body: String) -> String {
        CanvasPageParts.split(body).body(for: option)
    }

    private func guardedRead<T: Sendable>(_ current: CanvasPageDetail, session: String, visible: () -> Bool,
        read: @escaping @Sendable (any CanvasDataSource) async throws -> T) async throws -> T {
        @MainActor func valid() -> Bool { !Task.isCancelled && visible() && app.canvasSession == session && detail == current }
        guard valid() else { throw CancellationError() }
        do {
            let result = try await app.canvasFetch(read)
            guard valid() else { throw CancellationError() }
            return result
        } catch let error as CompanionRPCError where error.invalidatesCanvasPage {
            if valid() {
                history = false
                citation = nil
                detail = nil
                failure = "This page changed or is no longer available."
            }
            throw error
        }
    }

    private func load() async {
        if detail != nil && (detail?.base?.state == "edit" || app.isOffline || (!loading && (!changes || detail?.base != nil))) && failure == nil {
            loading = false
            return
        }
        let session = app.canvasSession, head = changes
        loading = true
        failure = nil
        do {
            let value = try await app.canvasFetch { [project, slug] in
                try await $0.page(project: project.id, slug: slug, head: head)
            }
            guard !Task.isCancelled, session == app.canvasSession, value.project.id == project.id, value.page.slug == slug else { return }
            if let previous = detail, previous.page.digest != value.page.digest { message = pageChanged }
            detail = value
            if !value.options.contains(where: { $0.key == selection }) {
                selection = value.page.frontmatter.chosenOption ?? value.options.first?.key ?? ""
            }
        } catch {
            guard !Task.isCancelled, session == app.canvasSession else { return }
            let code = (error as? CompanionRPCError)?.code
            if (error as? CompanionRPCError)?.invalidatesCanvasPage == true { detail = nil }
            failure = code == "not_found" ? "This page was moved or deleted." : (app.isOffline ? "Offline" : "Couldn’t read this page.")
        }
        loading = false
    }
}

private struct PhonePageWriting: View {
    let app: CompanionAppState
    let project: String
    let owner: String
    let original: CanvasPageDetail?
    let cancel: () -> Void
    let saved: (CanvasPageDetail) -> Void

    var body: some View {
        let session = app.canvasSession
        let drafts = app.canvasCacheScope.map { CompanionChatBookStore.standard().pageDrafts(scope: $0) }
        CanvasPageWritingSurface(project: project, owner: owner, original: original, storage: drafts, save: { edit in
            guard session == app.canvasSession, app.canRunActions else { throw CancellationError() }
            let result = try await app.canvasFetch { try await $0.savePage(edit) }
            guard session == app.canvasSession else { throw CancellationError() }
            return result
        }, latest: { slug in
            try await app.canvasFetch { [project] in try await $0.page(project: project, slug: slug, head: false) }
        }, cancel: cancel, saved: saved, preview: { PagePreview(markdown: $0) },
           changes: { PageChanges(detail: $0, option: nil) })
        .id(session + owner + project + (original?.page.slug ?? ""))
    }
}

struct CanvasProjectPages: View {
    let app: CompanionAppState
    let canvas: String
    @Environment(\.dismiss) private var dismiss
    @State private var list: CanvasPageList?
    @State private var failed = false
    @State private var creating = false
    @State private var selected: String?
    @State private var detail: CanvasPageDetail?
    @State private var selection = ""
    @State private var message: String?
    @State private var revision = 0

    private func back() {
        selected = nil
        detail = nil
        selection = ""
        message = nil
        revision += 1
    }

    var body: some View {
        NavigationStack {
            if let list, creating, list.canEdit, let owner = list.draftScope {
                PhonePageWriting(app: app, project: list.project.id, owner: owner, original: nil,
                                 cancel: { creating = false }) { saved in
                    detail = saved
                    selected = saved.page.slug
                    creating = false
                }
            } else if let list, let selected {
                PageDocument(app: app, project: list.project, slug: selected, title: "Canvas", selection: $selection,
                             detail: $detail, message: $message, reload: 0, close: back, sendImage: nil,
                             editable: list.canEdit) { EmptyView() }
            } else {
                directory.navigationTitle("Pages").navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
                        if list?.canEdit == true && list?.draftScope != nil {
                            ToolbarItem(placement: .primaryAction) { Button("New page") { creating = true } }
                        }
                    }
            }
        }
        .presentationDetents([.large])
        .task(id: revision) {
            let session = app.canvasSession
            failed = false
            do {
                let value = try await app.canvasFetch { [canvas] in try await $0.pages(canvas: canvas) }
                guard !Task.isCancelled, session == app.canvasSession else { return }
                list = value
            } catch {
                if !Task.isCancelled { list = nil; failed = true }
            }
        }
    }

    @ViewBuilder private var directory: some View {
        if let list {
            if list.pages.isEmpty {
                ContentUnavailableView(list.draftScope == nil ? "No pages yet." : "Create your first page in Canvas.", systemImage: "doc")
            } else {
                List(list.pages) { page in
                    Button { selected = page.slug } label: {
                        Text(verbatim: page.title).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    }
                }
            }
        } else if failed {
            Text("Couldn’t load pages.")
            Button("Try again") { revision += 1 }
        } else { ProgressView("Loading pages") }
    }
}

struct PhoneReplyPage: View {
    let app: CompanionAppState
    let page: LeadPage
    let editable: Bool
    let refresh: () -> Void
    var workflow: PhoneWorkflowSheet? = nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var transition
    @AccessibilityFocusState private var focused: Bool
    @State private var presented = false

    var body: some View {
        let card = Button { presented = true } label: { LeadPageLabel(page) }
            .buttonStyle(.plain)
            .accessibilityFocused($focused)
            .accessibilityIdentifier(workflow == nil ? "lead.page.\(page.id)" : "lead.workflow.\(page.id)")
        if #available(iOS 18.0, *), !reduceMotion {
            card.matchedTransitionSource(id: page.id, in: transition)
                .sheet(isPresented: $presented, onDismiss: restore) {
                    reader.navigationTransition(.zoom(sourceID: page.id, in: transition))
                }
        } else {
            card.sheet(isPresented: $presented, onDismiss: restore) { reader.transition(.opacity) }
        }
    }

    @ViewBuilder private var reader: some View {
        if let workflow { workflow } else { pageReader }
    }

    private var pageReader: some View {
        NavigationStack {
            if let project = page.project, let slug = page.slug {
                LinkedPage(app: app, project: .init(id: project, name: ""), slug: slug,
                           close: { presented = false }, editable: editable && !app.isOffline)
            }
        }
    }

    private func restore() {
        focused = true
        refresh()
    }
}

private struct LinkedPage: View {
    let app: CompanionAppState
    let project: CanvasPageProject
    let slug: String
    let close: () -> Void
    var editable = true
    @State private var selection = ""
    @State private var detail: CanvasPageDetail?
    @State private var message: String?

    var body: some View {
        PageDocument(app: app, project: project, slug: slug, title: "Canvas", selection: $selection,
                     detail: $detail, message: $message, reload: 0, close: close, sendImage: nil, editable: editable) { EmptyView() }
    }
}

private struct PageChanges: View {
    let detail: CanvasPageDetail
    let option: String?
    @State private var lines: [CanvasPageDiff.Line]?

    var body: some View {
        if let base = detail.base, base.state == "none" || (["ok", "edit"].contains(base.state) && base.body != nil) {
            if base.state == "none" {
                Text("Nothing saved in git yet, so everything here is new.").foregroundStyle(.secondary)
            }
            LazyVStack(alignment: .leading, spacing: 0) {
                if let lines {
                    if lines.isEmpty && base.state == "edit" { Text("The title and text are the same.") }
                    if lines.isEmpty && base.state == "ok" { Text("No changes since the last commit.") }
                    ForEach(lines.indices, id: \.self) { index in
                        switch lines[index] {
                        case .added(let text): row(text, added: true)
                        case .removed(let text): row(text, added: false)
                        case .unchanged(let text): Text(verbatim: "  " + text).font(.callout.monospaced())
                        case .folded(let count):
                            Text("\(count) unchanged lines").font(.footnote).foregroundStyle(.secondary).padding(.vertical, 8)
                        }
                    }
                } else { ProgressView() }
            }
            .task(id: detail.page.digest) {
                let result = await Task.detached(priority: .userInitiated) { [option, detail] in
                    if base.state == "edit" { return CanvasPageDiff.lines(old: base.body ?? "", new: detail.fullText) }
                    let body = detail.page.body
                    let old = CanvasPageParts.split(base.body ?? "").body(for: option, earlier: true)
                    return CanvasPageDiff.lines(old: old, new: CanvasPageParts.split(body).body(for: option))
                }.value
                if !Task.isCancelled { lines = result }
            }
        } else { Text("Couldn’t read the last saved version.") }
    }

    private func row(_ text: String, added: Bool) -> some View {
        Text(verbatim: (added ? "+ " : "− ") + text)
            .font(.callout.monospaced())
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(added ? DesignTokens.diffAddedFill : DesignTokens.diffRemovedFill)
            .accessibilityLabel(Text(verbatim: (added ? "Added " : "Removed ") + text))
    }
}

private struct PagePreview: View {
    let markdown: String
    var citations: PageCitations?
    @Environment(\.openURL) private var openURL

    var body: some View {
        if markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Text("Nothing written yet.").foregroundStyle(.secondary)
        } else {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(ChatMarkdown.blocks(markdown, page: true).enumerated()), id: \.offset) { _, block in
                    switch block {
                    case .prose(let text):
                        if let citations, !citations.labels.isEmpty {
                            ForEach(Array(text.components(separatedBy: "\n\n").enumerated()), id: \.offset) { _, paragraph in
                                let value = citations.links(in: Self.prose(paragraph))
                                if let url = value.link, PageCitations.index(url) != nil {
                                    Button { openURL(url) } label: {
                                        Text(verbatim: String(value.characters))
                                            .multilineTextAlignment(.leading)
                                            .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                                            .contentShape(Rectangle())
                                    }.buttonStyle(.plain).foregroundStyle(.tint)
                                } else if value.runs.contains(where: { $0.link.flatMap(PageCitations.index) != nil }) {
                                    CitedParagraph(value: value)
                                } else {
                                    Text(value).font(.body).lineSpacing(4)
                                }
                            }
                        } else { Text(Self.prose(text)).font(.body).lineSpacing(4) }
                    case .code(_, let text):
                        Text(verbatim: text).font(.callout.monospaced()).padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(DesignTokens.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard))
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
        }
    }

    private static let pageLink = try! NSRegularExpression(
        pattern: #"\[\[\s*([a-z0-9][a-z0-9-]{0,79})\s*(?:\|([^\]\n]{1,200}))?\]\]"#)

    private static func prose(_ text: String) -> AttributedString {
        let safe = CompanionText.inlineMarkdown(text)
        var result = safe
        if text.contains("]("), let parsed = try? AttributedString(markdown: text, options: .init(
            allowsExtendedAttributes: false, interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible)), parsed.characters.elementsEqual(safe.characters) {
            for run in parsed.runs {
                guard let url = run.link, let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
                      url.host != nil, url.user == nil, url.password == nil,
                      let range = Range(NSRange(run.range, in: parsed), in: result) else { continue }
                result[range].link = url
            }
        }
        let plain = String(result.characters)
        for match in pageLink.matches(in: plain, range: NSRange(plain.startIndex..., in: plain)).reversed() {
            guard let target = Range(match.range(at: 1), in: plain),
                  let range = Range(match.range, in: result),
                  result[range].inlinePresentationIntent?.contains(.code) != true else { continue }
            let name = String(plain[target])
            let label = Range(match.range(at: 2), in: plain).map { String(plain[$0]) } ?? name
            var link = AttributedString(label)
            link.link = URL(string: "canvas-page://" + name)
            result.replaceSubrange(range, with: link)
        }
        return result
    }
}

/// Keep the sentence in one text container, spaced like the text around it. A tap beside a link opens
/// the nearest one, so links are easy to hit without stretching the paragraph.
private struct CitedParagraph: UIViewRepresentable {
    let value: AttributedString
    @Environment(\.openURL) private var openURL

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator: NSObject, UITextViewDelegate, UIGestureRecognizerDelegate {
        var open: OpenURLAction?

        /// Only a tap beside a link: one on its words is the text view's own.
        func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
            guard let view = gesture.view as? CitedTextView else { return false }
            let point = gesture.location(in: view)
            return view.link(near: point) != nil && !view.isOnLink(point)
        }

        @objc func tapNear(_ gesture: UITapGestureRecognizer) {
            guard let view = gesture.view as? CitedTextView, let url = view.link(near: gesture.location(in: view)) else { return }
            open?(url)
        }

        func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
            guard case .link(let url) = textItem.content else { return nil }
            return UIAction { [weak self] _ in self?.open?(url) }
        }
    }

    func makeUIView(context: Context) -> UITextView {
        let view = CitedTextView()
        let near = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapNear))
        near.delegate = context.coordinator
        view.addGestureRecognizer(near)
        view.delegate = context.coordinator
        view.isEditable = false
        view.adjustsFontForContentSizeCategory = true
        view.isScrollEnabled = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.open = openURL
        let body = UIFont.preferredFont(forTextStyle: .body, compatibleWith: view.traitCollection)
        let style = NSMutableParagraphStyle()
        style.lineSpacing = 4
        let text = NSMutableAttributedString(attributedString: NSAttributedString(value))
        text.addAttributes([.foregroundColor: UIColor.label, .font: body, .paragraphStyle: style],
                           range: NSRange(location: 0, length: text.length))
        for run in value.runs {
            guard let intent = run.inlinePresentationIntent else { continue }
            var traits: UIFontDescriptor.SymbolicTraits = []
            if intent.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
            if intent.contains(.emphasized) { traits.insert(.traitItalic) }
            if intent.contains(.code) { traits.insert(.traitMonoSpace) }
            if let descriptor = body.fontDescriptor.withSymbolicTraits(traits) {
                text.addAttribute(.font, value: UIFont(descriptor: descriptor, size: 0), range: NSRange(run.range, in: value))
            }
        }
        view.attributedText = text
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width else { return nil }
        return uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
    }
}

private final class CitedTextView: UITextView {
    static let reach: CGFloat = 22
    /// Half the gap to the next paragraph: what lies above or below keeps its own taps.
    static let outside: CGFloat = 6

    private func links() -> [(url: URL, boxes: [CGRect])] {
        var found: [(URL, [CGRect])] = []
        textStorage.enumerateAttribute(.link, in: NSRange(location: 0, length: textStorage.length)) { value, range, _ in
            guard let url = value as? URL,
                  let start = position(from: beginningOfDocument, offset: range.location),
                  let end = position(from: start, offset: range.length),
                  let span = textRange(from: start, to: end) else { return }
            found.append((url, selectionRects(for: span).map(\.rect).filter { $0.width > 0 }))
        }
        return found
    }

    func isOnLink(_ point: CGPoint) -> Bool {
        links().contains { $0.boxes.contains { $0.contains(point) } }
    }

    /// Measured from the edge of the words, so a long link is as near as a short one.
    func link(near point: CGPoint) -> URL? {
        var best: (url: URL, distance: CGFloat)?
        for (url, boxes) in links() {
            for box in boxes {
                let target = box.insetBy(dx: min(0, (box.width - Self.reach * 2) / 2), dy: min(0, (box.height - Self.reach * 2) / 2))
                guard target.contains(point) else { continue }
                let distance = hypot(max(box.minX - point.x, 0, point.x - box.maxX), max(box.minY - point.y, 0, point.y - box.maxY))
                if best == nil || distance < best!.distance { best = (url, distance) }
            }
        }
        return best?.url
    }

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        super.point(inside: point, with: event) ||
            (bounds.insetBy(dx: 0, dy: -Self.outside).contains(point) && link(near: point) != nil)
    }
}

private struct PageImage: Transferable {
    let title: String
    let markdown: String

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .png) { item in try await item.render() }
            .suggestedFileName("Canvas.png")
    }

    @MainActor func render() throws -> Data {
        let heading = "# " + title
        let (content, cut) = CanvasPageParts.forImage(markdown.hasPrefix(heading + "\n") ? String(markdown.dropFirst(heading.count + 1)) : markdown)
        let preview = VStack(alignment: .leading, spacing: 16) {
            Text(verbatim: title).font(.title.bold())
            if !content.isEmpty { PagePreview(markdown: content) }
        }
        .padding(24)
        .frame(width: 720)
        .fixedSize(horizontal: false, vertical: true)
        .environment(\.colorScheme, .light)
        let measure = ImageRenderer(content: preview)
        var tall = false
        measure.render { size, _ in tall = size.height > 4000 }
        let shortened = tall || cut
        let image = preview
            .frame(height: tall ? 4000 : nil, alignment: .top)
            .clipped()
            .overlay(alignment: .bottom) {
                if shortened {
                    Text("Shortened").padding(12).frame(maxWidth: .infinity).background(.background)
                }
            }
            .background(.background)
            .environment(\.colorScheme, .light)
        let renderer = ImageRenderer(content: image)
        renderer.scale = 2
        guard let data = renderer.uiImage?.pngData() else { throw ChatPrepError.unreadable }
        return data
    }
}

struct PhoneWorkflowButton: View {
    let app: CompanionAppState
    @State private var presented = false
    @State private var handoff = false

    var body: some View {
        if app.usesDemoData || app.macFeatures?.contains("workflows.v1") == true {
            Button { presented = true } label: {
                Text(Vocabulary.Verbs.workflow).font(.subheadline.weight(.medium))
                    .padding(.horizontal).frame(minHeight: 44).contentShape(Rectangle())
            }
            .accessibilityIdentifier("workflow.open")
            .sheet(isPresented: $presented) { PhoneWorkflowSheet(app: app, onMac: { handoff = true }) }
            .confirmationDialog("Open on your Mac", isPresented: $handoff, titleVisibility: .visible) {
                if let base = CompanionHandoff.chatURL(consoleUrl: app.consoleUrl, thread: .lead),
                   let link = URL(string: "/flows", relativeTo: base)?.absoluteURL {
                    Button("Copy link") { UIPasteboard.general.url = link }
                }
                Button("OK", role: .cancel) {}
            } message: { Text("Open Toolroll → Workflows.") }
        }
    }
}

struct PhoneWorkflowSheet: View {
    let app: CompanionAppState
    var proposal: Int? = nil
    let onMac: () -> Void
    var dismissDraft: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        WorkflowSheet(project: app.workProject?.id, proposal: proposal, offline: app.isOffline,
                      load: { try await app.workflowList($0, $1) },
                      preview: { try await app.workflowPreview($0) },
                      confirm: { try await app.workflowConfirm($0, $1) }, onMac: onMac, dismissDraft: dismissDraft)
            .onChange(of: app.canvasSession) { _, _ in dismiss() }
    }
}
