import SwiftUI
import ToolrollCompanionCore
import UIKit
import UniformTypeIdentifiers

/// Share extension for adding a link or text snippet to the Toolroll Roadmap as a pre-filled draft.
/// Holds zero keys, opens zero connections, and never silent-submits: hands off via App Group to `toolroll://roadmap/draft`
/// where the main app asks which Mac (if several) and opens the Quick-Add composer.
@objc(ShareViewController)
final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let host = UIHostingController(rootView: ShareDraftSheet(
            loadInput: { [weak self] in
                await self?.extractSharedContent() ?? ("", "", nil)
            },
            onOpenInToolroll: { [weak self] draft in
                self?.handoffToApp(draft)
            },
            onCancel: { [weak self] in
                self?.extensionContext?.cancelRequest(withError: NSError(domain: "dev.toolroll.share", code: 0))
            }
        ))
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        host.didMove(toParent: self)
    }

    private func extractSharedContent() async -> (title: String, body: String, url: String?) {
        guard let items = extensionContext?.inputItems as? [NSExtensionItem] else { return ("", "", nil) }
        var foundTitle = ""
        var foundBody = ""
        var foundURL: String? = nil

        for item in items {
            if foundTitle.isEmpty, let attrTitle = item.attributedTitle?.string.trimmingCharacters(in: .whitespacesAndNewlines), !attrTitle.isEmpty {
                foundTitle = attrTitle
            }
            if foundBody.isEmpty, let attrBody = item.attributedContentText?.string.trimmingCharacters(in: .whitespacesAndNewlines), !attrBody.isEmpty {
                foundBody = attrBody
            }
            for provider in item.attachments ?? [] {
                if foundURL == nil, provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                    if let url = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL {
                        foundURL = url.absoluteString
                    }
                }
                if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                    if let text = try? await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String {
                        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                        if foundTitle.isEmpty {
                            let lines = trimmed.components(separatedBy: .newlines)
                            foundTitle = String((lines.first ?? trimmed).prefix(CompanionRoadmapDraft.maxTitleCharacters))
                            if lines.count > 1 && foundBody.isEmpty {
                                foundBody = lines.dropFirst().joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                            }
                        } else if foundBody.isEmpty && trimmed != foundTitle {
                            foundBody = trimmed
                        }
                    }
                }
            }
        }

        if foundTitle.isEmpty, let url = foundURL, let host = URLComponents(string: url)?.host {
            foundTitle = host
        }
        return (foundTitle, foundBody, foundURL)
    }

    private func handoffToApp(_ draft: CompanionRoadmapDraft) {
        let groupId = Bundle.main.object(forInfoDictionaryKey: "ToolrollAppGroup") as? String
        if let store = CompanionShareDraftStore.appGroup(groupId) {
            try? store.save(draft)
        }
        let targetURL = CompanionSystemRoute.roadmapPendingDraft.url
        openHostURL(targetURL)
        extensionContext?.completeRequest(returningItems: nil)
    }

    private func openHostURL(_ url: URL) {
        var responder: UIResponder? = self
        let selector = sel_registerName("openURL:")
        while let current = responder {
            if current.responds(to: selector) {
                _ = current.perform(selector, with: url)
                return
            }
            responder = current.next
        }
    }
}

private struct ShareDraftSheet: View {
    let loadInput: () async -> (title: String, body: String, url: String?)
    let onOpenInToolroll: (CompanionRoadmapDraft) -> Void
    let onCancel: () -> Void

    @State private var title = ""
    @State private var notes = ""
    @State private var urlText = ""
    @State private var loading = true
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            Form {
                if loading {
                    ProgressView("Preparing draft…")
                } else {
                    Section {
                        TextField("Title", text: $title)
                        TextField("Notes (optional)", text: $notes, axis: .vertical)
                            .lineLimit(3...6)
                        if !urlText.isEmpty {
                            TextField("Link", text: $urlText)
                                .keyboardType(.URL)
                                .autocorrectionDisabled()
                                .textInputAutocapitalization(.never)
                        }
                    } footer: {
                        Text("Opens Toolroll with this draft pre-filled. Nothing is added until you tap Add.")
                    }

                    if let errorMessage {
                        Section {
                            Text(errorMessage)
                                .font(.footnote)
                                .foregroundStyle(.red)
                        }
                    }
                }
            }
            .navigationTitle("Add to Roadmap")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Open in Toolroll") {
                        errorMessage = nil
                        switch CompanionRoadmapDraft.validate(
                            title: title,
                            body: notes,
                            url: urlText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : urlText
                        ) {
                        case .failure(let problem):
                            errorMessage = problem.message
                        case .success(let valid):
                            onOpenInToolroll(valid)
                        }
                    }
                    .fontWeight(.semibold)
                    .disabled(loading || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .task {
                let extracted = await loadInput()
                title = extracted.title
                notes = extracted.body
                urlText = extracted.url ?? ""
                loading = false
            }
        }
    }
}
