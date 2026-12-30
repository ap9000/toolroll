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
    private let online: Bool
    private let outline: String
    #if os(iOS)
    @State private var caret = NSRange(location: 0, length: 0)
    @State private var bodyFocused = false
    #endif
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
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollButtonAccent) private var accent
    @FocusState private var focus: Field?
    private enum Field { case title, body }

    public init(project: String, owner: String, original: CanvasPageDetail?, storage: CanvasPageDraftStore? = nil,
                genre: String? = nil, outline: String = "", online: Bool = true,
                save: @escaping @MainActor (CanvasPageEdit) async throws -> CanvasPageDetail,
                latest: @escaping @MainActor (String) async throws -> CanvasPageDetail,
                cancel: @escaping () -> Void, saved: @escaping (CanvasPageDetail) -> Void,
                @ViewBuilder preview: @escaping (String) -> Preview,
                @ViewBuilder changes: @escaping (CanvasPageDetail) -> Changes) {
        if storage != nil { _ = removeLegacy }
        self.online = online
        self.outline = outline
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
            var edit = CanvasPageEdit(project: project, owner: owner,
                slug: original?.page.slug ?? "page-" + UUID().uuidString.lowercased(),
                title: original?.page.frontmatter.title ?? "", body: original?.page.body ?? outline,
                expectedDigest: original?.page.digest)
            if original == nil {
                edit.genre = genre
                #if os(iOS)
                // Next from the title starts writing under the first heading.
                if let gap = outline.range(of: "\n\n") {
                    _caret = State(initialValue: NSRange(location: outline[..<gap.upperBound].utf16.count, length: 0))
                }
                #endif
            }
            _draft = State(initialValue: CanvasPageDraft(edit: edit))
        }
    }

    private var conflict: Bool { base?.page.digest != draft.edit.expectedDigest }
    private var dirty: Bool {
        conflict || draft.earlier != nil || draft.edit.title != (base?.page.frontmatter.title ?? "") ||
            draft.edit.body != (base?.page.body ?? outline)
    }
    private var title: String { draft.edit.title.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canSave: Bool {
        online && !busy && !conflict && !title.isEmpty && (title != base?.page.frontmatter.title || draft.edit.body != base?.page.body)
    }

    private func clear() {
        storage?.removeIfMatching(draft)
    }

    private func persist() {
        do { try storage?.save(draft); storageFailed = false }
        catch { storageFailed = true }
    }

    private func field(_ path: WritableKeyPath<CanvasPageEdit, String>) -> Binding<String> {
        Binding(get: { draft.edit[keyPath: path] }, set: { text in
            guard path == \.title ? text.utf16.count <= 200 : text.utf8.count <= 256 * 1024 else {
                message = path == \.title ? "Use up to 200 characters for the title." : "Keep the page under 256 KB."
                return
            }
            let current = draft.edit[keyPath: path]
            if !storageFailed, current.utf8.count == text.utf8.count, current.utf8.elementsEqual(text.utf8) { return }
            let previous = draft
            draft.edit[keyPath: path] = text
            draft.edit.idempotencyKey = UUID().uuidString
            message = nil
            if dirty {
                persist()
            } else {
                storage?.removeIfMatching(previous)
                storageFailed = false
            }
        })
    }

    private func leave() {
        guard !busy else { return }
        if dirty { confirming = true } else { cancel() }
    }

    private var cancelButton: some View {
        Button("Cancel", action: leave).keyboardShortcut(.cancelAction).disabled(busy)
    }

    @ViewBuilder private var secondaryButton: some View {
        if conflict {
            Button("Copy mine") { copy(mine) }
        } else {
            Button(showingPreview ? "Write" : "Preview") { showingPreview.toggle() }.disabled(busy)
        }
    }

    @ViewBuilder private var primaryButton: some View {
        if conflict {
            Button("Edit latest", action: rebase).buttonStyle(.borderedProminent)
        } else {
            Button(busy ? "Saving…" : "Save") {
                guard canSave else { return }
                busy = true
                Task { await submit() }
            }
            .buttonStyle(.borderedProminent)
            .keyboardShortcut("s", modifiers: .command)
            .disabled(!canSave)
        }
    }

    private var titleField: Binding<String> {
        Binding(get: { draft.edit.title }, set: { value in
            if value.hasSuffix("\n") { focusBody() }
            field(\.title).wrappedValue = value.components(separatedBy: .newlines).joined()
        })
    }

    private func focusBody() {
        #if os(iOS)
        focus = nil
        bodyFocused = true
        #else
        focus = .body
        #endif
    }

    #if os(macOS)
    private var editor: some View {
        Text(verbatim: draft.edit.body + "\u{200B}")
            .fixedSize(horizontal: false, vertical: true)
            .hidden()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay {
                TextEditor(text: field(\.body))
                    .textEditorStyle(.plain)
                    .scrollContentBackground(.hidden)
                    .scrollDisabled(true)
                    .focusEffectDisabled()
                    .accessibilityLabel("Markdown")
                    .focused($focus, equals: .body)
                    .padding(.horizontal, -5)
            }
            .font(.system(size: 15))
            .lineSpacing(4)
    }
    #endif

    @ViewBuilder private var earlierDraft: some View {
        if let earlier = draft.earlier, !conflict {
            Button("Copy earlier draft") { copy(earlier) }.buttonStyle(.borderless)
                #if os(iOS)
                .frame(minHeight: 44)
                #endif
        }
    }

    private var titleEditor: some View {
        TextField("Title", text: titleField, axis: .vertical)
            .accessibilityLabel("Title").font(DesignTokens.typeTitle2)
            .textFieldStyle(.plain).focusEffectDisabled()
            .focused($focus, equals: .title).submitLabel(.next).onSubmit { focusBody() }
    }

    @ViewBuilder private var paper: some View {
        #if os(iOS)
        if !conflict && !showingPreview {
            VStack(alignment: .leading, spacing: 12) {
                earlierDraft
                titleEditor.lineLimit(1...3).fontWeight(.bold)
                PageTextEditor(text: field(\.body), selection: $caret, focusRequested: $bodyFocused)
            }
            .frame(maxWidth: 680, maxHeight: .infinity, alignment: .topLeading)
        } else {
            reading
        }
        #else
        reading
        #endif
    }

    private var reading: some View {
        GeometryReader { bounds in
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    earlierDraft
                    if let base, conflict {
                        Text(verbatim: attribution(base.page.frontmatter)).font(.footnote).foregroundStyle(.secondary)
                        Text("Changes from their version to yours").font(.body)
                        changes(comparison(base))
                    } else if showingPreview {
                        Text(verbatim: draft.edit.title).font(DesignTokens.typeTitle2)
                        preview(draft.edit.body)
                    } else {
                        #if os(macOS)
                        titleEditor
                        editor
                        #endif
                    }
                }
                .frame(maxWidth: 680, minHeight: bounds.size.height, alignment: .topLeading)
                .frame(maxWidth: .infinity)
            }
            .id(conflict)
        }
    }

    public var body: some View {
        #if os(macOS)
        let inset: CGFloat = 20
        #else
        let inset: CGFloat = 16
        #endif
        return VStack(spacing: 0) {
            #if os(macOS)
            HStack(spacing: 12) {
                cancelButton
                Spacer()
                secondaryButton
                primaryButton
            }
            .buttonStyle(.borderless).frame(minHeight: 24).padding(12)
            #endif
            VStack(alignment: .leading, spacing: 8) {
                if !online { Text("Offline") }
                if storageFailed && dirty { Text("Draft not saved here. Copy before leaving.") }
                if let message {
                    Text(verbatim: message)
                    #if os(macOS)
                    if dirty && !conflict { Button("Copy mine") { copy(mine) }.buttonStyle(.link) }
                    #endif
                }
            }
            .font(.footnote).foregroundStyle(.secondary)
            .frame(maxWidth: 680, alignment: .leading)
            .padding(.horizontal, inset)
            paper.padding(inset).tint(accent)
        }
        .disabled(busy)
        .background(colors.surfaceContent)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden()
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { cancelButton }
            ToolbarItem(placement: .topBarTrailing) { secondaryButton }
            ToolbarItem(placement: .confirmationAction) { primaryButton }
        }
        #endif
        .interactiveDismissDisabled(busy || dirty)
        #if os(macOS)
        .onExitCommand(perform: leave)
        #endif
        .onAppear { if base == nil { focus = .title } else { focusBody() } }
        .confirmationDialog("Keep your draft?", isPresented: $confirming, titleVisibility: .visible) {
            if let storage, !storageFailed {
                Button("Keep draft") {
                    let edit = draft.edit
                    let slug = edit.expectedDigest == nil ? nil : edit.slug
                    guard storage.load(owner: edit.owner, project: edit.project, slug: slug) == draft else {
                        storageFailed = true
                        return
                    }
                    cancel()
                }
            }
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
        let sentence = "\(who) saved a new version."
        guard let date = RelativeTime.date(meta.updatedAt) else { return sentence }
        return sentence + " · " + RelativeTime.ago(date)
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
        #if os(iOS)
        caret = NSRange(location: 0, length: 0)
        #endif
        focusBody()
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
            guard matches(value), edit.genre == nil || edit.genre == value.page.frontmatter.genre,
                  value.page.frontmatter.title == title, value.page.body == edit.body else { throw CancellationError() }
            value.base = CanvasPageBase(state: "edit", body: base?.fullText ?? "")
            clear()
            saved(value)
        } catch let problem as CanvasPageSaveFailure {
            message = problem.errorDescription
        } catch {
            message = "Couldn’t confirm the save. Check your connection."
        }
    }
}
