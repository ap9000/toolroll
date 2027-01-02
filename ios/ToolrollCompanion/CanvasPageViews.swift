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
    @State private var showingLibrary = false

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
                    Button("\(list.total - 3) more in Library") {
                        showingLibrary = true
                    }
                    .frame(minHeight: DesignTokens.targetTouch)
                }
            }
        }
        .sheet(isPresented: $showingLibrary) {
            CanvasProjectPages(app: app, place: place, readOnly: readOnly, onApplied: { refresh += 1 })
                .id(app.canvasSession)
        }
        .onChange(of: app.canvasSession) { showingLibrary = false; list = nil }
        .onChange(of: place) { showingLibrary = false; list = nil }
        .onChange(of: running) { wasRunning, active in
            if wasRunning && !active { refresh += 1 }
        }
        .task(id: "\(app.canvasSession)-\(place)-\(phase)-\(supported)-\(app.canRunActions)-\(refresh)") {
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
    let chosen: String?
    @Binding var key: String

    var body: some View {
        CanvasOptionButtons(options: options, selectedKey: key, chosenKey: chosen) {
            key = $0
        }
    }
}

private let pageChanged = "This page changed. Check it and apply again."
private let pageApplied = "Send the message when you’re ready."

@MainActor private func openPageThread(_ id: String, in chat: LeadChatModel) {
    if chat.usesTabs { chat.openThread(.direct(id), from: chat.tab) }
    else { chat.tab = .lead; chat.direct.id = id }
}

@MainActor private func appendPage(_ page: CanvasPageDetail, choice: CanvasPageOption?, to target: CanvasPagePlace,
                                   app: CompanionAppState) {
    let chat = app.leadChat
    let line = CanvasPageApply.line(slug: page.page.slug, title: page.page.frontmatter.title, option: choice)
    func appending(to draft: String) -> String {
        draft + (draft.isEmpty || draft.hasSuffix("\n") ? "" : "\n") + line
    }
    switch target {
    case .thread(let id):
        chat.setDirectDraft(appending(to: chat.book.drafts["direct:" + id] ?? ""), thread: id)
    case .task(let id):
        chat.open(.task(id), title: app.row(id)?.title)
        chat.draft = appending(to: chat.draft)
        chat.canvasDraftReady()
    }
}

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
            PageOptions(options: options, chosen: chosen, key: selection).disabled(saving)
            VStack(alignment: .leading, spacing: 4) {
                if let option, !option.displayTitle.isEmpty { Text(verbatim: option.displayTitle).font(.headline).lineLimit(2) }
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
        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.09), lineWidth: 1)
        )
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
                Label("Chose \(option.key)", systemImage: "checkmark").font(.callout)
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
                            Label("Chose \(option.key)", systemImage: "checkmark")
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
        app.leadChat.prepareHomeDraft()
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
            guard stillHere(), app.canRunActions else { return }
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
                          saved.page.frontmatter.chosenOption == picked.key,
                          saved.returns.contains(where: { $0.visible && $0.kind == target.kind && $0.id == target.id }) else {
                        message = "Reopen this page to check access."
                        return
                    }
                    detail = saved
                    retry = nil
                }
                selected = picked?.key
                message = pageApplied
                appendPage(current, choice: picked, to: target, app: app)
                if case .thread = target {
                    if presented { restoreComposer = true } else { focusComposer() }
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
    var leaveDirectory: (() -> Void)?
    @State private var choiceRetry: (digest: String, key: String, id: String)?
    @Environment(\.toolrollThemeColors) private var colors
    private struct Citation: Hashable {
        let index: Int
        let session, digest: String
    }
    @State private var citation: Citation?
    @State private var history = false
    @State private var presentingDeck = false
    @State private var activity = PageActivity.reading
    private var ticking: Bool { activity == .ticking }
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
        if activity == .writing, let current = detail, let owner = current.draftScope, current.canEdit == true, editable {
            PhonePageWriting(app: app, project: project.id, owner: owner, original: current, cancel: { activity = .reading }) { value in
                detail = value
                message = nil
                changes = false
                activity = .reading
                refresh()
            }
        } else {
            reader.disabled(ticking).interactiveDismissDisabled(ticking)
        }
    }

    private var isInteractiveApp: Bool {
        detail?.page.frontmatter.genre == "app"
    }

    private var reader: some View {
        Group {
            if let failure {
                ContentUnavailableView {
                    Text(failure)
                } actions: {
                    Button("Try again") { retry += 1 }.disabled(!app.canRunActions)
                }
                .padding(.horizontal)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if loading {
                VStack(alignment: .leading, spacing: 12) {
                    Text(pageTitle).font(.title2)
                    Text("Loading the latest version of this page in Canvas.\n\nLoading the selected option.")
                }
                .redacted(reason: .placeholder)
                .padding()
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .accessibilityElement(children: .ignore).accessibilityLabel("Loading page")
            } else if let detail, detail.page.frontmatter.genre == "app" {
                VStack(spacing: 0) {
                    if let message, !app.isOffline {
                        Text(message)
                            .font(.callout)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal)
                            .padding(.vertical, 8)
                    }
                    CanvasPageAppView(detail: detail) {
                        try await guardedRead(detail, session: app.canvasSession, visible: { !history && activity == .reading }) {
                            try await $0.pageApp(detail)
                        }
                    }
                    .id(detail.project.id + detail.page.slug + detail.page.digest + app.canvasSession)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let detail {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if let message, !app.isOffline {
                            Text(message).font(.callout).frame(maxWidth: .infinity, alignment: .leading)
                        }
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
                            screens(detail, session: app.canvasSession, scope: app.chatScope)
                        }
                    }
                    .frame(maxWidth: 680, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.top, 12)
                    .padding(.bottom, 24)
                    .frame(maxWidth: .infinity)
                }
                .id("\(selection)-\(changes)")
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !loading && failure == nil && !isInteractiveApp {
                VStack(spacing: 8) {
                    if let detail {
                        PageOptions(options: detail.options, chosen: detail.page.frontmatter.chosenOption, key: $selection)
                    }
                    Picker("View", selection: $changes) {
                        Text("Preview").tag(false)
                        Text("Changes").tag(true)
                    }.pickerStyle(.segmented)
                    if let detail, let leaveDirectory {
                        directoryActions(detail, leave: leaveDirectory)
                    }
                    footer()
                }
                .padding(.horizontal, 16)
                .padding(.top, 10)
                .padding(.bottom, 10)
                .frame(maxWidth: .infinity)
                .background(.bar)
                .overlay(alignment: .top) { Divider() }
            }
        }
        .background(colors.surfaceContent)
        .navigationTitle(changes || isInteractiveApp ? pageTitle : "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("Done") { if activity == .reading { close() } }
                    .keyboardShortcut(.cancelAction).disabled(ticking)
            }
            if let detail, failure == nil, !loading {
                if detail.page.frontmatter.genre == "deck" && !changes {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Present", systemImage: "play") {
                            presentingDeck = true
                        }
                        .disabled(ticking)
                    }
                }
                if editable, detail.canEdit == true, detail.draftScope != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Edit") {
                            guard detail == self.detail, activity.begin(.writing) else { return }
                            changes = false
                        }.disabled(ticking)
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
                        let copy = CanvasPageExport(detail.page)
                        ShareLink(item: PageHTML(copy: copy), preview: SharePreview(pageTitle)) {
                            Label("Save HTML", systemImage: "doc")
                        }
                        ShareLink(item: PagePDF(copy: copy), preview: SharePreview(pageTitle)) {
                            Label("Save PDF", systemImage: "doc.richtext")
                        }
                        let export = PageImage(title: pageTitle, markdown: shown(detail.page.body))
                        ShareLink(item: export, preview: SharePreview(pageTitle, image: Image(systemName: "doc"))) {
                            Label("Save image", systemImage: "square.and.arrow.up")
                        }
                        if let sendImage {
                            Button("Send image to chat", systemImage: "bubble.left") {
                                let session = app.canvasSession
                                Task {
                                    do {
                                        let png = try await export.render()
                                        guard session == app.canvasSession, self.detail == detail, app.canRunActions else { return }
                                        guard png.count <= ChatAttachmentLimits.imageBytes else {
                                            message = "This image is too large for chat. Save it instead."
                                            return
                                        }
                                        sendImage(PreparedAttachment(kind: "image", mime: "image/png", filename: "Canvas.png", data: png))
                                    } catch { message = "Couldn’t create an image. Try again." }
                                }
                            }.disabled(!app.canRunActions)
                        }
                    }
                }
            }
        }
        .navigationDestination(isPresented: $history) {
            if let current = detail {
                let session = app.canvasSession
                let writable = editable && current.canEdit == true && current.draftScope != nil && app.canRunActions &&
                    app.canvasCacheScope != nil && !app.usesDemoData && activity == .reading
                CanvasPageHistoryView(detail: current, read: { reference in
                    try await guardedRead(current, session: session, visible: { history }) {
                        try await $0.pageHistory(current, reference: reference)
                    }
                }, restore: writable ? { version, ref in
                    guard history, session == app.canvasSession, detail == current, editable, app.canRunActions,
                          activity == .reading, let scope = app.canvasCacheScope else { throw CancellationError() }
                    try CompanionChatBookStore.standard().pageDrafts(scope: scope).stageVersion(version, ref: ref, for: current)
                    history = false
                    changes = false
                    activity = .writing
                } : nil, changes: { PageChanges(detail: $0, option: nil) })
                .id(current.project.id + current.page.slug + current.page.digest)
            }
        }
        .navigationDestination(item: $citation) { target in
            if let current = detail, current.page.digest == target.digest, target.session == app.canvasSession {
                PageEvidenceView(index: target.index, openTask: { task in
                    guard citation == target, current == detail, target.session == app.canvasSession else { return }
                    if leaveDirectory != nil { linkedTask = task }
                    else { close(); openRoute(.task(task)) }
                }) { reference in
                    try await guardedRead(current, session: target.session, visible: { citation == target }) {
                        try await $0.pageEvidence(current, reference: reference)
                    }
                }
            } else { Text("This item is unavailable.") }
        }
        .onChange(of: app.canvasSession) { history = false; presentingDeck = false; citation = nil; linkedTask = nil }
        .onChange(of: slug) { history = false; presentingDeck = false; citation = nil; linkedTask = nil }
        .fullScreenCover(isPresented: $presentingDeck) {
            if let current = detail {
                CanvasDeckPresentation(page: current.page, dismiss: { presentingDeck = false }) {
                    PagePreview(markdown: $0)
                }
                .id(current.page.digest)
            }
        }
        .navigationDestination(item: $linkedTask) { id in
            TaskDetailView(appState: app, taskId: id)
        }
        .navigationDestination(item: $link) { target in
            if target.range(of: #"^rm-[1-9][0-9]{0,9}$"#, options: .regularExpression) != nil {
                RoadmapDetailView(appState: app, itemId: target, onOpenTask: { id in
                    if leaveDirectory != nil { linkedTask = id }
                    else { close(); openRoute(.task(id)) }
                })
            } else {
                LinkedPage(app: app, project: project, slug: target, close: close, editable: editable)
            }
        }
        .task(id: "\(reload)-\(retry)-\(changes)") { await load() }
    }

    @ViewBuilder private func directoryActions(_ current: CanvasPageDetail, leave: @escaping () -> Void) -> some View {
        let links = current.returns.filter { $0.visible && ["task", "thread"].contains($0.kind) }
        let choice = current.options.first { $0.key == selection }
        ViewThatFits(in: .horizontal) {
            HStack { pageActions(current, links: links, choice: choice, leave: leave) }.fixedSize()
            VStack { pageActions(current, links: links, choice: choice, leave: leave) }
        }
    }

    @ViewBuilder private func pageActions(_ current: CanvasPageDetail, links: [CanvasPageReturn],
                                         choice: CanvasPageOption?, leave: @escaping () -> Void) -> some View {
        if !links.isEmpty {
            Menu("Open linked item", systemImage: "link") {
                ForEach(links, id: \.self) { item in
                    Button(item.kind.capitalized + " · " + (item.title ?? item.id)) {
                        guard detail == current, activity == .reading else { return }
                        let chat = app.leadChat
                        if item.kind == "task" { linkedTask = item.id }
                        else { leave(); openPageThread(item.id, in: chat) }
                    }
                }
            }.frame(minHeight: DesignTokens.targetTouch)
        }
        if editable, current.canEdit == true, current.page.frontmatter.genre == "ab-decision", let choice {
            if choice.key == current.page.frontmatter.chosenOption {
                Label("Chose \(choice.key)", systemImage: "checkmark")
            } else {
                Group {
                    if links.isEmpty {
                        Button("Apply \(choice.key)") { choose(choice, in: current, target: nil, leave: leave) }
                    } else {
                        Menu("Apply \(choice.key)") {
                            ForEach(links, id: \.self) { item in
                                Button("Add to \(item.kind) draft · \(item.title ?? item.id)") {
                                    let target: CanvasPagePlace = item.kind == "task" ? .task(item.id) : .thread(item.id)
                                    choose(choice, in: current, target: target, leave: leave)
                                }
                            }
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(!app.canRunActions)
            }
        }
    }

    private func choose(_ choice: CanvasPageOption, in current: CanvasPageDetail, target: CanvasPagePlace?, leave: @escaping () -> Void) {
        app.leadChat.prepareHomeDraft()
        let chat = app.leadChat, ticket = chat.ticket(), access = chat.directAccessGeneration
        func valid(_ page: CanvasPageDetail) -> Bool {
            guard let target else { return true }
            if case .thread = target, chat.directAccessGeneration != access { return false }
            return chat.admits(ticket) && page.returns.contains { $0.visible && $0.kind == target.kind && $0.id == target.id }
        }
        guard detail == current, current.project.id == project.id, current.page.slug == slug,
              current.canEdit == true, editable, app.canRunActions, selection == choice.key,
              current.options.contains(choice), activity.begin(.ticking) else { return }
        let session = app.canvasSession, digest = current.page.digest
        let key: String
        if let choiceRetry, choiceRetry.digest == digest, choiceRetry.key == choice.key { key = choiceRetry.id }
        else { key = UUID().uuidString }
        choiceRetry = (digest, choice.key, key)
        message = nil
        Task {
            defer { activity = .reading }
            guard valid(current), app.canRunActions else { message = "Reopen this page to check access."; return }
            do {
                let saved = try await guardedRead(current, session: session, visible: { ticking }) { [project, slug] in
                    try await $0.choose(project: project.id, slug: slug, option: choice.key,
                                        expectedDigest: digest, idempotencyKey: key)
                }
                guard saved.project.id == project.id, saved.page.slug == slug,
                      saved.page.frontmatter.chosenOption == choice.key else { throw CancellationError() }
                detail = saved
                choiceRetry = nil
                refresh()
                if let target {
                    guard valid(saved) else { message = "Choice saved. The linked draft is unavailable."; return }
                    appendPage(saved, choice: choice, to: target, app: app)
                    leave()
                    if case .thread(let id) = target { openPageThread(id, in: chat) }
                }
            } catch {
                guard session == app.canvasSession, detail == current else { return }
                if (error as? CompanionRPCError)?.code == "stale" {
                    message = pageChanged
                    choiceRetry = nil
                    detail = nil
                    retry += 1
                } else {
                    message = "Couldn’t apply the choice. Try again."
                }
            }
        }
    }

    private func screens(_ current: CanvasPageDetail, session: String, scope: String?) -> some View {
        PageScreens(detail: current) { task in
            guard session == app.canvasSession else { throw CancellationError() }
            if let task {
                guard app.supportsResultEvidence else { throw CanvasImageError.malformed }
                let result = try await app.resultEvidence(task: task, run: nil, scope: scope)
                guard let run = result.run else { return [] }
                return result.screenshots.map { shot in
                    PagePicture(shot.title, source: "/r/\(run)/evidence/\(shot.artifact)") { _ in
                        try await app.resultImage(task: task, run: run, artifact: shot.artifact, scope: scope)
                    }
                }
            }
            guard let project = current.canvasProject else { return [] }
            let listing = try await app.canvasFetch { try await $0.listing(project: project) }
            let gate = CanvasImageGate()
            return listing.sections.flatMap(\.screens).flatMap { screen in
                screen.variants.map { entry in
                    PagePicture(screen.title + " · " + entry.variant.label) { full in
                        await gate.enter()
                        defer { Task { await gate.leave() } }
                        try Task.checkCancellation()
                        guard session == app.canvasSession else { throw CancellationError() }
                        let image = try await app.canvasFetch { source in
                            if full { return try await source.image(project: project, screen: screen.id, variant: entry.variant, key: entry.key) }
                            return try await source.thumbnail(project: project, screen: screen.id, variant: entry.variant, key: entry.key)
                        }
                        return image.data
                    }
                }
            }
        }.id(current.page.digest).id(session)
    }

    @ViewBuilder private func document(_ current: CanvasPageDetail, session: String) -> some View {
        let checks = PageChecklist(current.page.body)
        if current.page.body.contains("[[live:") || current.page.body.contains("roadmap:") {
            PageBlocksView(detail: current, option: option, active: !presentingDeck && !history && citation == nil && link == nil && linkedTask == nil,
                read: { reference in
                    try await guardedRead(current, session: session, visible: { !presentingDeck && !changes && activity == .reading }) {
                        try await $0.pageBlocks(current, reference: reference)
                    }
                }, openTask: { id in
                    guard session == app.canvasSession, current == detail else { return }
                    linkedTask = id
                }, decorate: checks.marked, markdown: { reading($0, citations: $1, checks: checks, current: current) })
                .id(current.project.id + current.page.slug + current.page.digest).id(session)
        } else {
            let citations = PageCitations(current.page.body)
            reading(shown(checks.marked(citations.markdown)), citations: citations, checks: checks, current: current)
        }
    }

    private func reading(_ markdown: String, citations: PageCitations, checks: PageChecklist, current: CanvasPageDetail) -> some View {
        ForEach(Array(checks.parts(markdown).enumerated()), id: \.offset) { _, part in
            if let item = part.item {
                Button {
                    tick(current, body: checks.toggling(item))
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: item.checked ? "checkmark.circle.fill" : "circle").foregroundStyle(.tint).accessibilityHidden(true)
                        Text(citations.links(in: CompanionText.inlineMarkdown(part.text))).multilineTextAlignment(.leading)
                    }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(citations.links(in: CompanionText.inlineMarkdown(part.text))))
                .accessibilityValue(item.checked ? "Checked" : "Unchecked")
                .disabled(!app.canRunActions || !editable || current.canEdit != true || current.draftScope == nil)
            } else if !part.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                PagePreview(markdown: part.text, citations: citations, digest: current.page.digest)
            }
        }
    }

    private func tick(_ current: CanvasPageDetail, body: String) {
        guard editable, current.canEdit == true, let owner = current.draftScope, current == detail,
              app.canRunActions, activity.begin(.ticking) else { return }
        let session = app.canvasSession
        let edit = CanvasPageEdit(project: project.id, owner: owner, slug: slug, title: current.page.frontmatter.title,
                                  body: body, expectedDigest: current.page.digest)
        message = nil
        Task {
            defer { if ticking { activity = .reading } }
            do {
                let value = try await guardedRead(current, session: session, visible: { ticking }) {
                    try await $0.savePage(edit)
                }
                guard ticking, value.project.id == project.id, value.page.slug == slug, value.page.body == body,
                      value.draftScope == owner, value.canEdit == true else { throw CancellationError() }
                detail = value
                refresh()
            } catch is CanvasPageConflict {
                guard ticking, session == app.canvasSession, current == detail else { return }
                message = "This page changed. Check the latest version and tap again."
                detail = nil
                retry += 1
            } catch {
                if ticking && session == app.canvasSession && current == detail { message = "Couldn’t save the checkmark. Tap to retry." }
            }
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
    var genre: String?
    var outline = ""
    let cancel: () -> Void
    let saved: (CanvasPageDetail) -> Void

    var body: some View {
        let session = app.canvasSession
        let drafts = app.canvasCacheScope.map { CompanionChatBookStore.standard().pageDrafts(scope: $0) }
        CanvasPageWritingSurface(project: project, owner: owner, original: original, storage: drafts,
                                 genre: genre, outline: outline, online: app.canRunActions, save: { edit in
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

extension CompanionAppState {
    var canOpenPages: Bool {
        RecentPages.available(terminal: isTerminal, offline: isOffline, features: usesDemoData ? nil : macFeatures)
    }

    var canOpenWorkflows: Bool {
        editsWorkflows || macFeatures?.contains("workflows.v1") == true
    }
}

struct PagesButton: View {
    let app: CompanionAppState
    /// Set where the page around it shows the sheet: a button in a menu can't.
    var showing: Binding<Bool>? = nil
    @State private var own = false

    var body: some View {
        if app.canOpenPages {
            let button = Button("Pages", systemImage: "doc.on.doc") {
                dismissKeyboard()
                if let showing { showing.wrappedValue = true } else { own = true }
            }
            if showing == nil { button.modifier(PagesSheet(app: app, showing: $own)) } else { button }
        }
    }
}

struct PagesSheet: ViewModifier {
    let app: CompanionAppState
    @Binding var showing: Bool

    func body(content: Content) -> some View {
        content
            .sheet(isPresented: $showing) { CanvasProjectPages(app: app).id(app.canvasSession) }
            .onChange(of: app.canvasSession) { showing = false }
    }
}

private struct PageStart: Identifiable {
    let id, title, hint, outline: String

    static let choices = [
        Self(id: "note", title: "Note", hint: "Capture an idea and a next step.", outline: "## Idea\n\n\n## Next steps\n\n- [ ] Follow up"),
        Self(id: "spec", title: "Spec", hint: "Define what to build and how to check it.", outline: "## Goal\n\n\n## Requirements\n\n- \n\n## Acceptance checks\n\n- [ ] Verify the main flow"),
        Self(id: "roadmap", title: "Roadmap", hint: "Plan what comes next.", outline: "## Now\n\n- \n\n## Next\n\n- \n\n## Later\n\n- "),
        Self(id: "design", title: "Design", hint: "Review a layout with saved screens.", outline: "## Goal\n\n## Layout\n"),
        Self(id: "user-journey", title: "User journey", hint: "Walk through a task from start to finish.", outline: "## Who and why\n\n\n## Steps\n\n1. \n2. \n\n## Done when\n\n"),
        Self(id: "ab-decision", title: "A/B decision", hint: "Compare two options and pick one.", outline: "## Option A\n\nBenefits and tradeoffs\n\n## Option B\n\nBenefits and tradeoffs\n\n## Why\n\n"),
        Self(id: "deck", title: "Deck", hint: "Turn an argument into slides.", outline: "## The problem\n\n\n---\n\n## The proposal\n\n\n---\n\n## Next steps\n\n")
    ]
}

struct CanvasProjectPages: View {
    let app: CompanionAppState
    var canvas: String?
    var place: CanvasPagePlace? = nil
    var readOnly = false
    var onApplied: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var list: RecentPages?
    @State private var legacy: [CanvasProject]?
    @State private var legacyID: String?
    @State private var request = 0
    @State private var projectID: String?
    @State private var filterProjectID: String?
    @State private var filterStatus: String?
    @State private var genres = true
    @State private var failed = false
    @State private var query = ""
    @State private var creating = false
    @State private var start: PageStart?
    @State private var routes: [Route] = []
    @State private var selected: RecentPages.Row?
    @State private var detail: CanvasPageDetail?
    @State private var selection = ""
    @State private var message: String?
    @State private var revision = 0

    private var writable: [RecentPages.Project] {
        guard !readOnly else { return [] }
        return list?.projects.filter { $0.draftScope != nil } ?? []
    }

    private func back() {
        selected = nil
        detail = nil
        selection = ""
        message = nil
        revision += 1
    }

    var body: some View {
        NavigationStack(path: $routes) {
            libraryContent
                .navigationDestination(for: Route.self) { RouteScreen(appState: app, route: $0) }
        }
        .environment(\.openRoute, { route in
            if case .diff = routes.last { routes.removeLast() }
            routes.append(route)
        })
        .environment(\.replaceTaskRoute, { id in
            if case .task = routes.last { routes.removeLast() }
            routes.append(.task(id))
        })
        .presentationDetents([.large])
        .onChange(of: app.canvasSession) { dismiss() }
    }

    @ViewBuilder private var libraryContent: some View {
        if creating, let project = writable.first(where: { $0.id == projectID }), let owner = project.draftScope {
            if let start {
                PhonePageWriting(app: app, project: project.id, owner: owner, original: nil,
                                 genre: genres ? start.id : nil, outline: start.outline,
                                 cancel: { creating = false }) { value in
                    detail = value
                    selected = .init(project: project.id, slug: value.page.slug, title: value.page.frontmatter.title,
                                     status: value.page.frontmatter.status)
                    creating = false
                    query = ""
                }
            } else {
                newPage(project, owner: owner)
            }
        } else if let selected, let project = list?.projects.first(where: { $0.id == selected.project }) {
            let canEditPage = !readOnly && project.draftScope != nil
            PageDocument(app: app, project: .init(id: project.id, name: project.name), slug: selected.slug, title: selected.title,
                         selection: $selection, detail: $detail, message: $message, reload: 0, close: back, sendImage: nil,
                         editable: canEditPage, refresh: { revision += 1; onApplied?() },
                         leaveDirectory: { dismiss() }) { EmptyView() }
                .id(selected.id)
        } else {
            directory.navigationTitle(place == nil ? "Pages" : "Library").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        if legacyID != nil {
                            Button("Projects") { legacyID = nil; list = nil; query = ""; filterProjectID = nil; filterStatus = nil; revision += 1 }
                        } else { Button("Done") { dismiss() } }
                    }
                    if place == nil && !writable.isEmpty {
                        ToolbarItem(placement: .primaryAction) {
                            Button("New page") {
                                let preferred: String?
                                if app.leadChat.tab == .lead, case .project(let id) = app.leadChat.thread { preferred = id }
                                else { preferred = app.workProject?.id }
                                projectID = filterProjectID.flatMap { id in writable.first { $0.id == id }?.id }
                                    ?? preferred.flatMap { id in writable.first { $0.chat == id }?.id }
                                    ?? writable.first?.id
                                start = nil
                                creating = true
                            }.disabled(!app.canRunActions || failed)
                        }
                    }
                }
                .task(id: "\(phase)-\(app.canRunActions)-\(revision)") {
                    if phase == .active { await load() }
                }
        }
    }

    private func newPage(_ project: RecentPages.Project, owner: String) -> some View {
        let drafts = app.canvasCacheScope.map { CompanionChatBookStore.standard().pageDrafts(scope: $0) }
        return List {
            if writable.count > 1 {
                Picker("Project", selection: $projectID) {
                    ForEach(writable) { item in Text(verbatim: item.name).tag(Optional(item.id)) }
                }
            }
            if let chatID = project.chat {
                Button {
                    let chat = app.leadChat
                    chat.open(.project(chatID), title: project.name)
                    let prompt = "Draft a page about "
                    if !chat.draft.hasSuffix(prompt) {
                        let previous = chat.draft
                        chat.draft = previous + (previous.isEmpty ? "" : "\n") + prompt
                    }
                    chat.canvasFocusTarget = chat.thread
                    dismiss()
                } label: {
                    Label("Ask the Lead to draft it", systemImage: "bubble.left").frame(minHeight: 44)
                }
            }
            if let old = drafts?.load(owner: owner, project: project.id, slug: nil) {
                Button("Continue draft") {
                    start = PageStart(id: old.edit.genre ?? "note", title: old.edit.title, hint: "", outline: "")
                }
            } else {
                ForEach(PageStart.choices.filter { genres || $0.id == "note" }) { choice in
                    Button { start = choice } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(choice.title).font(.headline)
                            Text(choice.hint).font(.subheadline).foregroundStyle(.secondary)
                        }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityLabel(choice.title).accessibilityHint(choice.hint)
                }
            }
        }
        .disabled(!app.canRunActions)
        .navigationTitle("New page").navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { creating = false } } }
    }

    private var directory: some View {
        List {
            if !app.isOffline, canvas == nil, legacyID == nil, place == nil, let url = app.phoneURL("/library") {
                Link("Personal pages in Safari", destination: url)
            }
            if app.isOffline {
                Label("Offline", systemImage: "wifi.slash")
            } else if failed {
                Text("Couldn’t load pages.")
                Button("Try again") { revision += 1 }
                    .frame(minHeight: DesignTokens.targetTouch)
            }
            if let list {
                let names = list.projects.reduce(into: [String: String]()) { $0[$1.id] = $1.name }
                let statuses = list.availableStatuses
                if list.projects.count > 1 || statuses.count > 1 {
                    Section {
                        if list.projects.count > 1 {
                            Picker("Project", selection: $filterProjectID) {
                                Text("All projects").tag(String?.none)
                                ForEach(list.projects) { Text(verbatim: $0.name).tag(Optional($0.id)) }
                            }
                        }
                        if statuses.count > 1 {
                            Picker("Status", selection: $filterStatus) {
                                Text("All statuses").tag(String?.none)
                                ForEach(statuses, id: \.self) { Text($0.capitalized).tag(Optional($0)) }
                            }
                        }
                    }
                }
                let rows = list.filtered(query: query, project: filterProjectID, status: filterStatus)
                if list.truncated { Text("Some pages couldn’t be listed.").foregroundStyle(.secondary) }
                if rows.isEmpty && !failed && !list.truncated {
                    if !query.isEmpty {
                        ContentUnavailableView.search(text: query)
                    } else if filterProjectID != nil || filterStatus != nil {
                        ContentUnavailableView {
                            Label("No matching pages", systemImage: "doc")
                        } actions: {
                            Button("Clear filters") {
                                filterProjectID = nil
                                filterStatus = nil
                            }
                            .frame(minHeight: DesignTokens.targetTouch)
                        }
                    } else {
                        ContentUnavailableView("No pages yet", systemImage: "doc")
                    }
                }
                ForEach(rows) { page in
                    Button { selected = page } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: page.title).font(.headline)
                            let meta = [names[page.project], page.status?.capitalized].compactMap { $0 }.joined(separator: " · ")
                            if !meta.isEmpty {
                                Text(verbatim: meta).font(.subheadline).foregroundStyle(.secondary)
                            }
                        }.frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain).disabled(!app.canRunActions)
                }
            } else if let legacy, legacyID == nil {
                if legacy.isEmpty { ContentUnavailableView("No projects available", systemImage: "folder") }
                Section("Choose a project") {
                    ForEach(legacy.filter { query.isEmpty || $0.name.localizedStandardContains(query) }) { item in
                        Button(item.name) { legacyID = item.id; query = ""; revision += 1 }.disabled(!app.canRunActions)
                    }
                }
            } else if !failed && !app.isOffline { ProgressView("Loading pages") }
        }
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Title or project")
        .refreshable { await load() }
    }

    private func load() async {
        request += 1
        let ticket = request, session = app.canvasSession
        let canvas = self.canvas ?? legacyID
        let attachedPlace = self.place
        func current() -> Bool {
            !Task.isCancelled && ticket == request && session == app.canvasSession && selected == nil && !creating
        }
        if app.isOffline {
            if canvas == nil, attachedPlace == nil, app.lastPages?.session == session { list = app.lastPages?.list }
            return
        }
        do {
            let value: RecentPages
            if attachedPlace != nil || canvas != nil {
                let one = try await app.canvasFetch { source in
                    if let attachedPlace { return try await source.pages(at: attachedPlace) }
                    guard let canvas else { throw CancellationError() }
                    return try await source.pages(canvas: canvas)
                }
                guard current() else { return }
                genres = one.genres == true
                let project = RecentPages.Project(id: one.project.id, name: one.project.name, chat: canvas,
                                                  draftScope: one.canEdit && !readOnly ? one.draftScope : nil)
                value = RecentPages(projects: [project], pages: one.pages.map {
                    .init(project: project.id, slug: $0.slug, title: $0.title, status: $0.status)
                }, truncated: one.truncated == true || !one.invalid.isEmpty || one.total > one.pages.count)
            } else {
                do { value = try await app.canvasFetch { try await $0.recentPages() } }
                catch let error as CompanionRPCError where ["invalid_params", "unsupported"].contains(error.code) {
                    // Older Macs list one selected project at a time. Never fan out.
                    let projects = try await app.canvasFetch { try await $0.projects() }
                    guard current() else { return }
                    list = nil
                    legacy = projects.projects
                    failed = false
                    return
                }
            }
            guard current() else { return }
            if canvas == nil && attachedPlace == nil { app.lastPages = (session, value) }
            if let currentProject = filterProjectID, value.projects.count < 2 || !value.projects.contains(where: { $0.id == currentProject }) {
                filterProjectID = nil
            }
            if let currentStatus = filterStatus, value.availableStatuses.count < 2 || !value.availableStatuses.contains(currentStatus) {
                filterStatus = nil
            }
            list = value
            failed = false
        } catch {
            guard current() else { return }
            if RecentPages.lostAccess(error) {
                list = nil
                legacy = nil
                app.lastPages = nil
            } else if canvas == nil, attachedPlace == nil, legacy == nil, app.lastPages?.session == session {
                list = app.lastPages?.list
            }
            failed = true
        }
    }
}

struct PhoneReplyPage: View {
    let app: CompanionAppState
    let page: LeadPage
    let editable: Bool
    let refresh: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var transition
    @AccessibilityFocusState private var focused: Bool
    @State private var presented = false

    var body: some View {
        let card = Button { presented = true } label: { LeadPageLabel(page) }
            .buttonStyle(.plain)
            .accessibilityFocused($focused)
            .accessibilityIdentifier("lead.page.\(page.id)")
        if #available(iOS 18.0, *), !reduceMotion {
            card.matchedTransitionSource(id: page.id, in: transition)
                .sheet(isPresented: $presented, onDismiss: restore) {
                    reader.navigationTransition(.zoom(sourceID: page.id, in: transition))
                }
        } else {
            card.sheet(isPresented: $presented, onDismiss: restore) { reader.transition(.opacity) }
        }
    }

    private var reader: some View {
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

private actor PageParser {
    struct Version: Hashable, Sendable {
        let digest: String?
        let markdown: String
        let cited: Bool
        let image: Bool
    }
    enum Block: Sendable {
        case prose([AttributedString])
        case table(CanvasPageTable, [String: AttributedString])
        case code(String)
    }

    private var cache: [Version: [Block]] = [:]
    private var budget = ByteBudget<Version>(limit: 4 * 1024 * 1024)

    func read(_ version: Version) throws -> [Block] {
        try Task.checkCancellation()
        if let found = cache[version] {
            budget.touch(version)
            return found
        }
        var blocks: [Block] = []
        for block in ChatMarkdown.blocks(version.markdown, page: true) {
            try Task.checkCancellation()
            switch block {
            case .code(_, let text): blocks.append(.code(text))
            case .prose(let text):
                let parts = version.image ? [CanvasPageTable.Part.prose(text)] : CanvasPageTable.parts(text)
                for part in parts {
                    switch part {
                    case .table(let table):
                        var cells: [String: AttributedString] = [:]
                        for row in [table.headers] + table.rows {
                            try Task.checkCancellation()
                            for raw in row where cells[raw] == nil { cells[raw] = Self.prose(raw) }
                        }
                        blocks.append(.table(table, cells))
                    case .prose(let paragraph):
                        let lines = version.cited ? paragraph.components(separatedBy: "\n\n") : [paragraph]
                        blocks.append(.prose(lines.map(Self.prose)))
                    }
                }
            }
        }
        cache[version] = blocks
        budget.record(version, cost: 256 + version.markdown.utf8.count * 8)
        for key in budget.trim() { cache[key] = nil }
        return blocks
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

private struct PagePreview: View {
    let markdown: String
    var citations: PageCitations?
    var digest: String?
    var imageBlocks: [PageParser.Block]?
    @Environment(\.openURL) private var openURL
    @State private var parser = PageParser()
    @State private var rendered: (PageParser.Version, [PageParser.Block])?

    private var version: PageParser.Version {
        .init(digest: digest, markdown: markdown, cited: citations?.labels.isEmpty == false, image: false)
    }

    var body: some View {
        Group {
            if markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text("Nothing written yet.").foregroundStyle(.secondary)
            } else if let blocks = imageBlocks ?? (rendered?.0 == version ? rendered?.1 : nil) {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                        switch block {
                        case .table(let table, let cells):
                            CanvasPageTableView(table) { raw in
                                let value = cells[raw] ?? AttributedString(raw)
                                return citations?.links(in: value) ?? value
                            }.id(table)
                        case .prose(let lines):
                            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                                paragraph(line)
                            }
                        case .code(let text):
                            Text(verbatim: text).font(.callout.monospaced()).padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(DesignTokens.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard))
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
            } else {
                ProgressView()
            }
        }
        .task(id: version) {
            guard imageBlocks == nil, rendered?.0 != version,
                  let blocks = try? await parser.read(version), !Task.isCancelled else { return }
            rendered = (version, blocks)
        }
    }

    @ViewBuilder private func paragraph(_ line: AttributedString) -> some View {
        let value = citations?.links(in: line) ?? line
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

private struct PageHTML: Transferable {
    let copy: CanvasPageExport
    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .html) { item in item.copy.html() }
            .suggestedFileName("Canvas.html")
    }
}

private struct PagePDF: Transferable {
    let copy: CanvasPageExport
    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .pdf) { item in try item.copy.pdf() }
            .suggestedFileName("Canvas.pdf")
    }
}

private struct PageImage: Transferable {
    let title: String
    let markdown: String

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .png) { item in try await item.render() }
            .suggestedFileName("Canvas.png")
    }

    @MainActor func render() async throws -> Data {
        let heading = "# " + title
        let (content, cut) = CanvasPageParts.forImage(markdown.hasPrefix(heading + "\n") ? String(markdown.dropFirst(heading.count + 1)) : markdown)
        let blocks = try await PageParser().read(.init(digest: nil, markdown: content, cited: false, image: true))
        let preview = VStack(alignment: .leading, spacing: 16) {
            Text(verbatim: title).font(.title.bold())
            if !content.isEmpty { PagePreview(markdown: content, imageBlocks: blocks) }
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

/// Apple-native toolbar button for Workflows, matching `PagesButton` in visual hierarchy and accessibility. The page holds
/// the sheet: iOS makes a toolbar's buttons anew under an open one, and a sheet held by a button forgets what was open in it.
struct PhoneWorkflowToolbarButton: View {
    let app: CompanionAppState
    @Binding var presented: Bool

    var body: some View {
        if app.canOpenWorkflows {
            Button("Workflows", systemImage: "arrow.triangle.branch") {
                dismissKeyboard()
                presented = true
            }
            .accessibilityIdentifier("workflow.open")
        }
    }
}

struct PhoneWorkflowSheet: View {
    let app: CompanionAppState
    var project: String? = nil
    var proposal: Int? = nil
    var workflowID: String? = nil
    @Environment(\.openURL) private var openURL
    var dismissDraft: (() -> Void)? = nil
    var onOpenRun: ((String) -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openRoute) private var openRoute
    @State private var say: WorkflowSay
    @State private var adjust: WorkflowAdjusting

    init(app: CompanionAppState, project: String? = nil, proposal: Int? = nil, workflowID: String? = nil,
         dismissDraft: (() -> Void)? = nil, onOpenRun: ((String) -> Void)? = nil) {
        self.app = app
        self.project = project
        self.proposal = proposal
        self.workflowID = workflowID
        self.dismissDraft = dismissDraft
        self.onOpenRun = onOpenRun
        let voice = VoiceInputController()
        _say = State(initialValue: WorkflowSay(ask: { try await app.workflowSay($0) }, read: { try await app.workflowSay($0) },
                                              microphone: { AnyView(VoiceInputButton(controller: voice, text: $0)) },
                                              listening: { AnyView(VoiceListeningBanner(controller: voice)) }, quiet: { voice.stop() }))
        let other = VoiceInputController()
        _adjust = State(initialValue: WorkflowAdjusting(ask: { try await app.workflowAdjust($0) }, read: { try await app.workflowAdjust($0) },
                                                        microphone: { AnyView(VoiceInputButton(controller: other, text: $0)) },
                                                        listening: { AnyView(VoiceListeningBanner(controller: other)) }, quiet: { other.stop() }))
    }

    var body: some View {
        WorkflowSheet(project: project ?? app.workProject?.id, proposal: proposal, offline: app.isOffline,
                      load: { try await app.workflowList($0, $1) },
                      preview: { try await app.workflowPreview($0) },
                      confirm: { try await app.workflowConfirm($0, $1) },
                      fullEditor: app.listURL("/flows").map { base in
                          { (id: String?, project: String?) in
                              let url: URL
                              if let id, id.hasPrefix("t-"), let project {
                                  url = base.appendingPathComponent("new").appending(queryItems: [
                                      .init(name: "edit", value: id), .init(name: "project", value: project)
                                  ])
                              } else {
                                  let flow = id?.split(separator: "-").first.flatMap { Int($0) }
                                  url = flow.map { base.appendingPathComponent(String($0)) } ?? base
                              }
                              if app.phoneURL("/flows") != nil { openURL(url) }
                              else { UIPasteboard.general.url = url }
                          }
                      },
                      openEdit: app.editsWorkflows ? { try await app.workflowOpen($0, $1) } : nil,
                      tap: app.changesWorkflows ? { try await app.workflowChange($0, $1) } : nil, session: { app.canvasSession }, say: app.saysWorkflows ? say : nil,
                      adjust: app.adjustsWorkflows ? adjust : nil,
                      workflowID: workflowID, dismissDraft: dismissDraft,
                      onOpenRun: onOpenRun ?? { href in
                          if href.hasPrefix("/t/") {
                              let taskId = String(href.dropFirst(3)).split(separator: "?").first.map(String.init) ?? ""
                              if !taskId.isEmpty { openRoute(.task(taskId)); return }
                          }
                          Task {
                              if let error = await app.openFlowDecision(href: href) {
                                  app.notice = error
                              }
                          }
                      })
            .environment(\.workflowEditorLabel, app.phoneURL("/flows") == nil ? "Copy workflow link" : "Open full editor")
            .onChange(of: app.canvasSession) { _, _ in
                // The next account or Mac never hears what was being said to this one.
                adjust.reset()
                dismiss()
            }
    }
}
