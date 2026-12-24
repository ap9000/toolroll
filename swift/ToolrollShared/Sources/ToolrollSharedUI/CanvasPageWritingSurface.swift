import SwiftUI
import ToolrollShared
#if os(macOS)
import AppKit
#else
import UIKit
#endif

@MainActor private let removeLegacy: Void = {
    let defaults = UserDefaults.standard
    for key in defaults.dictionaryRepresentation().keys where key.hasPrefix("toolroll.page.") {
        defaults.removeObject(forKey: key)
    }
}()

public struct CanvasPageWritingSurface<Preview: View, Changes: View>: View {
    private let storage: CanvasPageDraftStore?
    private let save: @MainActor (CanvasPageEdit) async throws -> CanvasPageDetail
    private let latest: @MainActor (String) async throws -> CanvasPageDetail
    private let cancel: () -> Void
    private let saved: (CanvasPageDetail) -> Void
    private let preview: (String) -> Preview
    private let changes: (CanvasPageDetail) -> Changes
    @State private var base: CanvasPageDetail?
    @State private var draft: CanvasPageDraft
    @State private var showingPreview = false
    @State private var busy = false
    @State private var confirming = false
    @State private var storageFailed = false
    @State private var message: String?
    @FocusState private var focus: Field?
    private enum Field { case title, body }

    public init(project: String, owner: String, original: CanvasPageDetail?, storage: CanvasPageDraftStore? = nil,
                save: @escaping @MainActor (CanvasPageEdit) async throws -> CanvasPageDetail,
                latest: @escaping @MainActor (String) async throws -> CanvasPageDetail,
                cancel: @escaping () -> Void, saved: @escaping (CanvasPageDetail) -> Void,
                @ViewBuilder preview: @escaping (String) -> Preview,
                @ViewBuilder changes: @escaping (CanvasPageDetail) -> Changes) {
        if storage != nil { _ = removeLegacy }
        self.storage = storage
        _base = State(initialValue: original)
        self.save = save
        self.latest = latest
        self.cancel = cancel
        self.saved = saved
        self.preview = preview
        self.changes = changes
        if let old = storage?.load(owner: owner, project: project, slug: original?.page.slug) {
            _draft = State(initialValue: old)
        } else {
            let edit = CanvasPageEdit(project: project, owner: owner,
                slug: original?.page.slug ?? "page-" + UUID().uuidString.lowercased(),
                title: original?.page.frontmatter.title ?? "", body: original?.page.body ?? "",
                expectedDigest: original?.page.digest)
            _draft = State(initialValue: CanvasPageDraft(edit: edit))
        }
    }

    private var conflict: Bool { base?.page.digest != draft.edit.expectedDigest }
    private var dirty: Bool {
        conflict || draft.earlier != nil || draft.edit.title != (base?.page.frontmatter.title ?? "") ||
            draft.edit.body != (base?.page.body ?? "")
    }
    private var title: String { draft.edit.title.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canSave: Bool {
        !busy && !conflict && !title.isEmpty && (title != base?.page.frontmatter.title || draft.edit.body != base?.page.body)
    }

    private func clear() {
        // A different window may already have continued the draft.
        let edit = draft.edit
        let slug = edit.expectedDigest == nil ? nil : edit.slug
        guard storage?.load(owner: edit.owner, project: edit.project, slug: slug) == draft else { return }
        storage?.remove(owner: edit.owner, project: edit.project, slug: slug)
    }

    private func persist() {
        let edit = draft.edit
        if !dirty {
            storage?.remove(owner: edit.owner, project: edit.project, slug: edit.expectedDigest == nil ? nil : edit.slug)
        } else {
            do { try storage?.save(draft); storageFailed = false }
            catch { storageFailed = true }
        }
    }

    private func field(_ path: WritableKeyPath<CanvasPageEdit, String>) -> Binding<String> {
        Binding(get: { draft.edit[keyPath: path] }, set: { text in
            guard path == \.title ? text.utf16.count <= 200 : text.utf8.count <= 256 * 1024 else {
                message = path == \.title ? "Use up to 200 characters for the title." : "Keep the page under 256 KB."
                return
            }
            draft.edit[keyPath: path] = text
            draft.edit.idempotencyKey = UUID().uuidString
            message = nil
            persist()
        })
    }

    private func leave() {
        guard !busy else { return }
        if dirty { confirming = true } else { cancel() }
    }

    public var body: some View {
        VStack(spacing: 12) {
            HStack(spacing: 12) {
                Button(action: leave) { Text("Cancel").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle()) }
                    .keyboardShortcut(.cancelAction)
                Spacer()
                if conflict {
                    Button { copy(mine) } label: { Text("Copy mine").frame(minHeight: 44).contentShape(Rectangle()) }
                    Button(action: rebase) { Text("Edit latest").frame(minHeight: 44).contentShape(Rectangle()) }
                } else {
                    Button { showingPreview.toggle() } label: {
                        Text(showingPreview ? "Write" : "Preview").frame(minHeight: 44).contentShape(Rectangle())
                    }
                    Button {
                        guard canSave else { return }
                        busy = true
                        Task { await submit() }
                    } label: {
                        #if os(macOS)
                        Text(busy ? "Saving…" : "Save").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                        #else
                        Text(busy ? "Saving…" : "Done").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                        #endif
                    }
                    .keyboardShortcut("s", modifiers: .command)
                    .fontWeight(.semibold)
                    .disabled(!canSave)
                }
            }
            .buttonStyle(.borderless).lineLimit(1).frame(minHeight: 44)
            if storageFailed && dirty { Text("Can’t keep a draft on this device. Copy your text before leaving.").font(.callout) }
            if let message { Text(message).font(.callout) }
            if let earlier = draft.earlier, !conflict {
                Button("Copy earlier draft") { copy(earlier) }.frame(minHeight: 44)
            }
            if let base, conflict {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(verbatim: attribution(base.page.frontmatter))
                        Text("Changes from their version to yours").font(.headline)
                        changes(comparison(base))
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }
            } else if showingPreview {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(verbatim: draft.edit.title).font(.title2.bold())
                        preview(draft.edit.body)
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }
            } else {
                TextField("Title", text: field(\.title))
                    .accessibilityLabel("Title").font(.title2.bold()).textFieldStyle(.plain)
                    .padding(.horizontal, 8).frame(minHeight: 44).background(DesignTokens.surfaceField)
                    .focused($focus, equals: .title).onSubmit { focus = .body }
                TextEditor(text: field(\.body))
                    #if os(macOS)
                    .font(.system(size: 15))
                    #else
                    .font(.body).lineSpacing(4)
                    #endif
                    .accessibilityLabel("Markdown").focused($focus, equals: .body)
                    .scrollContentBackground(.hidden).padding(4).background(DesignTokens.surfaceField)
                    .frame(maxHeight: .infinity)
            }
        }
        .disabled(busy)
        .frame(maxWidth: 680, maxHeight: .infinity, alignment: .top)
        #if os(macOS)
        .padding(.horizontal, 20)
        #else
        .padding(.horizontal)
        #endif
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity).background(DesignTokens.surfaceContent)
        .interactiveDismissDisabled(busy || dirty)
        #if os(macOS)
        .onExitCommand(perform: leave)
        #endif
        .onAppear { focus = base == nil ? .title : .body }
        .confirmationDialog("Keep your draft?", isPresented: $confirming, titleVisibility: .visible) {
            if storage != nil && !storageFailed { Button("Keep draft", action: cancel) }
            Button("Discard", role: .destructive) {
                clear()
                cancel()
            }
            Button("Keep editing", role: .cancel) {}
        }
    }

    private var mine: String { draft.edit.title + "\n" + draft.edit.body }

    private func copy(_ text: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        message = NSPasteboard.general.setString(text, forType: .string) ? "Copied." : "Couldn’t copy the draft."
        #else
        UIPasteboard.general.string = text
        message = "Copied."
        #endif
    }

    private func attribution(_ meta: CanvasPageDetail.Frontmatter) -> String {
        let who = meta.updatedBy ?? "Someone"
        guard let stamp = meta.updatedAt else { return "\(who) saved a new version." }
        let date = try? Date(stamp, strategy: .iso8601.time(includingFractionalSeconds: true))
        return "\(who) saved a new version on \(date?.formatted() ?? stamp)."
    }

    private func comparison(_ latest: CanvasPageDetail) -> CanvasPageDetail {
        var result = latest
        result.base = CanvasPageBase(state: "edit", body: latest.fullText)
        result.page.frontmatter.title = draft.edit.title
        result.page.body = draft.edit.body
        return result
    }

    private func rebase() {
        guard let base else { return }
        draft = CanvasPageDraft(edit: CanvasPageEdit(project: base.project.id, owner: draft.edit.owner, slug: base.page.slug,
            title: base.page.frontmatter.title, body: base.page.body, expectedDigest: base.page.digest), earlier: mine)
        message = nil
        persist()
        focus = .body
    }

    private func submit() async {
        defer { busy = false }
        var edit = draft.edit
        edit.title = title
        func matches(_ value: CanvasPageDetail) -> Bool {
            value.project.id == edit.project && value.page.slug == edit.slug && value.draftScope == edit.owner && value.canEdit == true
        }
        do {
            var value: CanvasPageDetail
            do { value = try await save(edit) }
            catch is CanvasPageConflict {
                let current = try await latest(edit.slug)
                guard matches(current) else { throw CancellationError() }
                base = current
                message = nil
                showingPreview = false
                return
            }
            guard matches(value), value.page.frontmatter.title == title, value.page.body == edit.body else { throw CancellationError() }
            value.base = CanvasPageBase(state: "edit", body: base?.fullText ?? "")
            clear()
            saved(value)
        } catch {
            message = "Couldn’t confirm the save. Check your connection and try again."
        }
    }
}
