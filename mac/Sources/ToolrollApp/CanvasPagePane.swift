import AppKit
import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI
import UniformTypeIdentifiers

struct CanvasPagePane: View {
    let store: WorkbenchStore
    @Bindable var pages: CanvasPageSession
    let hasComposer: Bool
    var canFocus = true
    @Environment(\.toolrollThemeColors) private var colors
    @FocusState private var closeFocused: Bool
    @State private var history: UUID?
    private struct Citation: Identifiable {
        let id = UUID()
        let session: UUID
        let detail: CanvasPageDetail
        let index: Int
    }
    @State private var citation: Citation?
    @State private var position = PageScrollPosition()

    private var targets: [CanvasPageReturn] {
        pages.detail?.returns.filter { $0.place != nil } ?? []
    }

    private var title: String {
        pages.detail?.page.frontmatter.title ?? pages.list?.pages.first { $0.slug == pages.name }?.title ?? "Canvas"
    }

    var body: some View {
        if pages.writing, let list = pages.list, let owner = list.draftScope, list.canEdit,
           let client = pages.source?.client, client === store.client, !store.activeProfile.isDemo, let drafts = store.pageDrafts {
            CanvasPageWritingSurface(project: list.project.id, owner: owner, original: pages.detail, storage: drafts,
                save: { edit in
                    guard client === store.client, store.pageDrafts === drafts, pages.writing else { throw CancellationError() }
                    let cookie = store.localSessionCookie?.value
                    let result: CanvasPageDetail
                    do { result = try await client.saveCanvasPage(edit) }
                    catch ToolrollClientError.unauthenticated {
                        guard store.pageDrafts === drafts, store.localSessionCookie?.value == cookie else { throw CancellationError() }
                        store.resetPageDrafts()
                        pages.close()
                        throw CancellationError()
                    }
                    guard client === store.client, store.pageDrafts === drafts, pages.writing else { throw CancellationError() }
                    return result
                }, latest: { slug in
                    try await client.canvasPage(slug, in: .project(list.project.id))
                }, cancel: {
                    if pages.detail == nil { pages.close() } else { pages.writing = false }
                }, saved: pages.didSave, preview: { text in
                    NativeMarkdownView(markdown: text, bodyFontSize: 15, canvasPage: true, renderingImage: false)
                }, changes: { CanvasPageChanges(detail: $0, key: nil) })
                .id(owner + list.project.id + (pages.name ?? ""))
                .id(ObjectIdentifier(drafts))
        } else {
            reader
        }
    }

    private var reader: some View {
        let session = store.pageSessionID
        return VStack(spacing: 0) {
            toolbar.frame(minHeight: 24).padding(12).background(.bar)
            if let message = pages.paneMessage { Text(message).font(.callout) }
            if let detail = pages.detail, detail.page.frontmatter.genre == "app", !pages.changes,
               let client = pages.source?.client, client === store.client {
                CanvasPageAppView(detail: detail) {
                    try await guardedRead(detail, client: client, session: session, visible: { !pages.changes && !pages.writing }) {
                        try await client.canvasPageApp(detail)
                    }
                }
                .id(detail.project.id + detail.page.slug + detail.page.digest)
                .id(session)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if let failure = pages.failure, pages.changes || pages.detail == nil {
                            Text(failure)
                            Button("Try again") { Task { await pages.load() } }
                        } else if let detail = pages.detail {
                            documentTitle
                            if pages.changes {
                                CanvasPageChanges(detail: detail, key: pages.selected?.key)
                            } else {
                                if detail.page.frontmatter.genre == "deck" {
                                    CanvasPresenter(page: detail.page) { NativeMarkdownView(markdown: $0, bodyFontSize: 22, canvasPage: true, renderingImage: false) }
                                        .id(detail.page.digest)
                                }
                                document(detail, session: session)
                                    .environment(\.openURL, OpenURLAction(handler: openLink))
                                if let client = pages.source?.client, client === store.client {
                                    PageScreens(detail: detail) { task in
                                        guard session == store.pageSessionID else { throw CancellationError() }
                                        func picture(_ caption: String, _ path: String) -> PagePicture {
                                            PagePicture(caption, source: path) { _ in
                                                guard session == store.pageSessionID, client === store.client else { throw CancellationError() }
                                                return try await client.fetchAuthenticatedBytes(path: path)
                                            }
                                        }
                                        if let task {
                                            let result = try await client.fetchTaskResult(taskId: task)
                                            guard let run = result.run else { return [] }
                                            var shots = result.screenshots.map { ($0.caption, $0.url) }
                                            for shot in result.report?.shots ?? [] {
                                                if let path = shot.artifactUrl, shot.problem == nil { shots.append((shot.caption, path)) }
                                            }
                                            return shots.compactMap { caption, path in
                                                guard path.hasPrefix("/r/\(run)/evidence/"),
                                                      path.wholeMatch(of: #/\/r\/[0-9]+\/evidence\/[0-9]+/#) != nil else { return nil }
                                                return picture(caption, path)
                                            }
                                        }
                                        let captures = try await client.pageCaptures(project: detail.project.id)
                                        return captures.map { picture($0.caption, $0.path) }
                                    }.id(detail.page.digest).id(session)
                                }
                            }
                        } else {
                            VStack(alignment: .leading, spacing: 12) {
                                Text(title).font(.title2)
                                ForEach(0..<4) { _ in Text("Loading the contents of this page in Canvas") }
                            }
                            .redacted(reason: .placeholder)
                            .accessibilityElement(children: .ignore).accessibilityLabel("Loading page")
                        }
                    }
                    .frame(maxWidth: 680, alignment: .leading)
                    .padding(20)
                    .frame(maxWidth: .infinity)
                }
                .id(pages.name)
            }
            if let detail = pages.detail {
                if pages.library && !targets.isEmpty { returnLinks }
                controls(detail)
            }
        }
        .background(colors.surfaceContent)
        .sheet(isPresented: Binding(get: { history == session }, set: { if !$0 { history = nil } })) {
            if history == session, session == store.pageSessionID,
               let detail = pages.detail, let client = pages.source?.client, client === store.client {
                let writable = detail.canEdit == true && pages.list?.canEdit == true && detail.draftScope != nil &&
                    detail.draftScope == pages.list?.draftScope && !store.activeProfile.isDemo && store.pageDrafts != nil && !pages.applying
                CanvasPageHistoryView(detail: detail, read: { reference in
                    try await guardedRead(detail, client: client, session: session, visible: { history == session }) {
                        try await client.canvasPageHistory(detail, reference: reference)
                    }
                }, restore: writable ? { version, ref in
                    guard history == session, session == store.pageSessionID, client === store.client, pages.detail == detail,
                          !pages.applying, pages.list?.canEdit == true, pages.list?.draftScope == detail.draftScope,
                          let drafts = store.pageDrafts else { throw CancellationError() }
                    try drafts.stageVersion(version, ref: ref, for: detail)
                    history = nil
                    pages.changes = false
                    pages.writing = true
                } : nil, changes: { CanvasPageChanges(detail: $0, key: nil) })
                .id(detail.project.id + detail.page.slug + detail.page.digest)
            }
        }
        .sheet(item: $citation) { target in
            if let client = pages.source?.client, client === store.client,
               target.session == store.pageSessionID, pages.detail == target.detail {
                PageEvidenceView(index: target.index, openTask: { task in
                    guard citation?.id == target.id, target.session == store.pageSessionID,
                          client === store.client, pages.detail == target.detail else { return }
                    citation = nil
                    Task { await pages.navigate(.task(task), store: store) }
                }) { reference in
                    try await guardedRead(target.detail, client: client, session: target.session, visible: { citation?.id == target.id }) {
                        try await client.canvasPageEvidence(target.detail, reference: reference)
                    }
                }
            } else {
                VStack(alignment: .leading) {
                    Button("Back to page") { citation = nil }.keyboardShortcut(.cancelAction).frame(minHeight: 44)
                    Text("This item is unavailable.")
                }.padding()
            }
        }
        .onChange(of: store.pageSessionID) { citation = nil }
        .onChange(of: pages.name) { history = nil; citation = nil }
        .task(id: pages.name) { closeFocused = true; await pages.load() }
        .onChange(of: pages.changes) { _, changes in
            if changes { Task { await pages.load() } }
        }
        .onChange(of: store.passwordSet) { Task { await pages.refresh(); await pages.load(again: true) } }
    }

    @ViewBuilder private func document(_ detail: CanvasPageDetail, session: UUID) -> some View {
        if let client = pages.source?.client, client === store.client,
           detail.page.body.contains("[[live:") || detail.page.body.contains("roadmap:") {
            let key = detail.project.id + detail.page.digest + detail.page.slug + (pages.selected?.key ?? "")
            PageBlocksView(detail: detail, option: pages.selected?.key, active: history == nil && citation == nil,
                read: { reference in
                    try await guardedRead(detail, client: client, session: session, visible: { !pages.changes && !pages.writing }) {
                        try await client.canvasPageBlocks(detail, reference: reference)
                    }
                }, openTask: { id in
                    guard session == store.pageSessionID, client === store.client, detail == pages.detail else { return }
                    let offset = position.offset
                    Task {
                        if await pages.navigate(.task(id), store: store), session == store.pageSessionID {
                            store.pageReturnPosition = (key, offset)
                        }
                    }
                }, markdown: { text, citations in
                    NativeMarkdownView(markdown: text, bodyFontSize: 15, canvasPage: true, renderingImage: false, citations: citations)
                })
                .font(.system(size: 15))
                .background(PageScrollAnchor(position: position, store: store, key: key))
                .id(key).id(session)
        } else {
            CanvasPageDocument(detail: detail, option: pages.selected)
        }
    }

    private func guardedRead<T: Sendable>(_ detail: CanvasPageDetail, client: ToolrollClient, session: UUID,
        visible: () -> Bool, read: () async throws -> T) async throws -> T {
        @MainActor func current() -> Bool {
            !Task.isCancelled && visible() && session == store.pageSessionID && client === store.client && pages.detail == detail
        }
        guard current() else { throw CancellationError() }
        let cookie = store.localSessionCookie?.value
        do {
            let result = try await read()
            guard current() else { throw CancellationError() }
            return result
        } catch let error as ToolrollClientError {
            guard current() else { throw CancellationError() }
            try Self.handlePageRefusal(error, cookie: cookie, store: store)
            history = nil
            citation = nil
            pages.pageUnavailable()
            throw CancellationError()
        }
    }

    static func handlePageRefusal(_ error: ToolrollClientError, cookie: String?, store: WorkbenchStore) throws {
        switch error {
        case .unauthenticated:
            guard cookie == store.localSessionCookie?.value else { throw CancellationError() }
            store.resetPageDrafts()
        case .httpStatus(404, _), .httpStatus(403, _): break
        default: throw error
        }
    }

    private var toolbar: some View {
        HStack(spacing: 12) {
            Button { pages.close() } label: {
                if pages.library {
                    Label("Back to Library", systemImage: "chevron.left")
                } else {
                    Label("Close", systemImage: "xmark").labelStyle(.iconOnly)
                }
            }
            .focused($closeFocused)
            .help(pages.library ? "Back to Library" : "Close")
            if pages.detail?.page.frontmatter.genre != "app" {
                Picker("View", selection: $pages.changes) {
                    Text("Preview").tag(false)
                    Text("Changes").tag(true)
                }.pickerStyle(.segmented).labelsHidden().fixedSize().disabled(pages.applying || pages.detail == nil)
            } else {
                Text(verbatim: title)
                    .font(DesignTokens.typeCallout.weight(.semibold))
                    .lineLimit(1)
            }
            if pages.detail?.page.frontmatter.status == "archived" {
                Text("Archived").foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            if let detail = pages.detail, detail.canEdit == true, pages.list?.canEdit == true,
               let owner = detail.draftScope, owner == pages.list?.draftScope, !store.activeProfile.isDemo, store.pageDrafts != nil {
                Button("Edit") { pages.changes = false; pages.writing = true }
                    .disabled(pages.applying || (pages.changes && detail.base == nil))
            }
            if !pages.library && (canFocus || pages.presentation == .focus) {
                let focus = pages.presentation == .focus
                Button { pages.presentation = focus ? .split : .focus } label: {
                    Label(focus ? "Exit focus" : "Focus",
                          systemImage: focus ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                        .labelStyle(.iconOnly)
                }
                .help(focus ? "Exit focus" : "Focus")
            }
            Menu {
                if let detail = pages.detail {
                    Button("History") { history = store.pageSessionID }.disabled(pages.applying)
                    Button { Task { await copyLink(detail) } } label: {
                        Text("Copy link")
                        Text("Only people who can sign in")
                    }
                    .help("Only people who can sign in")
                    Button("Save HTML") { saveCopy(detail.page, type: .html) }
                    Button("Save PDF") { saveCopy(detail.page, type: .pdf) }
                    Button("Save image") { image(detail, attach: false) }
                    if hasComposer {
                        Button("Send image to chat") { image(detail, attach: true) }
                    }
                }
            } label: {
                Label("More", systemImage: "ellipsis").labelStyle(.iconOnly)
            }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .disabled(pages.detail == nil)
        }
        .buttonStyle(.borderless)
    }

    private var documentTitle: some View {
        Text(verbatim: title).font(DesignTokens.typeTitle2)
            .onDrag {
                guard let detail = pages.detail,
                      let data = try? CanvasPageDocument(detail: detail, option: pages.selected).png()
                else { return NSItemProvider() }
                let provider = NSItemProvider(item: data as NSData, typeIdentifier: UTType.png.identifier)
                provider.suggestedName = detail.page.slug + ".png"
                return provider
            }
    }

    private func controls(_ detail: CanvasPageDetail) -> some View {
        let options = CanvasPageOptions(pages: pages, name: detail.page.slug,
                                        options: detail.options, chosen: detail.page.frontmatter.chosenOption)
        return ViewThatFits(in: .horizontal) {
            HStack { options; Spacer(minLength: 0); action(detail) }
            VStack(alignment: .leading, spacing: 8) { options; action(detail) }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 12)
        .padding(.bottom, 12)
    }

    @ViewBuilder private func action(_ detail: CanvasPageDetail) -> some View {
        let option = pages.selected
        let applied = detail.page.frontmatter.chosenOption
        if let applied, option?.key == applied {
            if pages.paneMessage == nil { Label("Chose \(applied)", systemImage: "checkmark") }
        } else if detail.canEdit == true && pages.list?.canEdit == true && !store.activeProfile.isDemo {
            if pages.library && targets.count > 1 {
                Menu("Apply") {
                    ForEach(targets, id: \.self) { item in
                        Button(destinationTitle(item)) {
                            Task { await pages.apply(store: store, to: item.place) }
                        }
                    }
                }.menuStyle(.button).buttonStyle(.borderedProminent).disabled(pages.applying)
            } else if let destination = pages.library ? targets.first?.place : pages.scope,
                      let word = destination.destination,
                      (hasComposer || pages.library), targets.contains(where: { $0.place == destination }) {
                applyButton("Apply to \(word)", destination)
            } else if pages.library, let option {
                applyButton("Choose \(option.key)", nil)
            }
        } else if store.isLocalSession, store.passwordSet == false {
            Button("Set a password to apply") { store.openSetPassword() }.fixedSize()
        }
    }

    private func applyButton(_ label: String, _ target: CanvasPageScope?) -> some View {
        Button(label) { Task { await pages.apply(store: store, to: target) } }
            .buttonStyle(.borderedProminent).fixedSize().disabled(pages.applying)
    }

    private func destinationTitle(_ item: CanvasPageReturn) -> String {
        let word = item.kind == "task" ? "Apply to task" : "Apply to thread"
        return item.title.map { word + " · " + $0 } ?? word + " " + item.id
    }

    private var returnLinks: some View {
        HStack {
            ForEach(["thread", "task"], id: \.self) { kind in
                let items = targets.filter { $0.kind == kind }
                let label = kind == "task" ? "Open task" : "Open thread"
                if items.count > 1 {
                    Menu(label) {
                        ForEach(items, id: \.self) { item in
                            if let place = item.place {
                                Button(item.title ?? item.id) { Task { await pages.navigate(place, store: store) } }
                            }
                        }
                    }.fixedSize()
                } else if let place = items.first?.place {
                    Button(label) { Task { await pages.navigate(place, store: store) } }.buttonStyle(.link)
                }
            }
        }
        .disabled(pages.applying)
    }

    private func openLink(_ url: URL) -> OpenURLAction.Result {
        if let index = PageCitations.index(url), let detail = pages.detail, !pages.applying {
            citation = Citation(session: store.pageSessionID, detail: detail, index: index)
            return .handled
        }
        if CanvasPageMarkdown.isWebLink(url) { return .systemAction }
        guard url.scheme == "canvas-wiki", url.host == "page", !pages.applying,
              ToolrollClient.validPageName(url.lastPathComponent) else { return .discarded }
        let name = url.lastPathComponent
        if name.wholeMatch(of: /rm-[1-9][0-9]{0,9}/) != nil {
            pages.leftLibrary = true
            store.openRoadmap(itemId: name)
        } else {
            pages.show(name)
        }
        return .handled
    }

    private func copyLink(_ detail: CanvasPageDetail) async {
        guard let client = store.client else { return }
        let option = pages.selected?.key
        let origin = await client.transport.origin
        guard store.client === client, pages.name == detail.page.slug else { return }
        do {
            let url = try ToolrollClient.canvasPageLink(origin: origin, slug: detail.page.slug,
                                                       project: detail.project.id, option: option)
            NSPasteboard.general.clearContents()
            let copied = NSPasteboard.general.setString(url.absoluteString, forType: .string)
            pages.note(copied ? "Link copied." : "Couldn’t copy this link.")
        } catch { pages.note("Couldn’t copy this link.") }
    }

    private func saveCopy(_ page: CanvasPageDetail.Page, type: UTType) {
        let panel = NSSavePanel()
        panel.allowedContentTypes = [type]
        panel.nameFieldStringValue = page.slug + (type == .pdf ? ".pdf" : ".html")
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let copy = CanvasPageExport(page)
        Task {
            do {
                try await Task.detached {
                    let data = type == .pdf ? try copy.pdf() : copy.html()
                    try data.write(to: url, options: .atomic)
                }.value
                pages.note("Page saved.")
            } catch { pages.note("Couldn’t save the file. Try another location.") }
        }
    }

    private func image(_ detail: CanvasPageDetail, attach: Bool) {
        do {
            let file = detail.page.slug + ".png"
            if attach {
                let data = try CanvasPageDocument(detail: detail, option: pages.selected).png()
                let image = try ComposerAttachmentStore.saveImageData(data, suggestedName: file)
                switch pages.scope {
                case .thread(let id):
                    store.chatReplyDrafts[id, default: ComposerDraft()].cancelQueue()
                    appendUniqueAttachments([image], to: &store.chatReplyDrafts[id, default: ComposerDraft()].attachments)
                case .task(let id):
                    appendUniqueAttachments([image], to: &store.chats.taskSteerDrafts[id, default: ComposerDraft()].attachments)
                default: return
                }
                pages.presentation = .split
                pages.focusComposer += 1
                pages.note("Image attached. Send the message when you’re ready.")
            } else {
                let panel = NSSavePanel()
                panel.allowedContentTypes = [.png]
                panel.nameFieldStringValue = file
                guard panel.runModal() == .OK, let url = panel.url else { return }
                try CanvasPageDocument(detail: detail, option: pages.selected).png().write(to: url, options: .atomic)
                pages.note("Image saved.")
            }
        } catch {
            pages.note(attach ? "Couldn’t attach the image." : "Couldn’t save the image.")
        }
    }
}

@MainActor final class PageScrollPosition {
    weak var anchor: NSView?
    var offset: CGFloat { anchor?.enclosingScrollView?.documentVisibleRect.minY ?? 0 }
}

struct PageScrollAnchor: NSViewRepresentable {
    let position: PageScrollPosition
    let store: WorkbenchStore
    let key: String

    final class Anchor: NSView {
        var target: CGFloat?
        override func layout() {
            super.layout()
            guard let target, let scroll = enclosingScrollView, let doc = scroll.documentView else { return }
            let bottom = max(0, doc.bounds.height - scroll.documentVisibleRect.height)
            self.target = nil
            doc.scroll(NSPoint(x: 0, y: min(target, bottom)))
        }
    }

    func makeNSView(context: Context) -> Anchor {
        let anchor = Anchor()
        position.anchor = anchor
        if let place = store.pageReturnPosition, place.key == key {
            anchor.target = place.offset
            store.pageReturnPosition = nil
        }
        return anchor
    }

    func updateNSView(_ nsView: Anchor, context: Context) {}
}
