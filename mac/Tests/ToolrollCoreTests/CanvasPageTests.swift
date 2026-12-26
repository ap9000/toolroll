import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCore

@Suite("Canvas pages")
struct CanvasPageTests {
    @Test func evidenceOpensTheSelectedResultAndKeepsTheDocument() async throws {
        let scope = String(repeating: "c", count: 64)
        let titles = ["Round discounts at checkout", "Checks passed", "cart/Checkout.swift", "example/shop #17"]
        let fields = [
            #""kind":"run","task":"cart","status":"Build finished","finishedAt":1798113600000,"durationSeconds":720"#,
            #""kind":"check","command":"swift test""#,
            #""kind":"file","lines":[{"kind":"fold","text":"@@ -1 +1 @@"},{"kind":"added","text":"round(total)"}]"#,
            #""kind":"pr","status":"Merged","url":"https://github.com/example/shop/pull/17""#
        ]
        let server = StubServer { _, index in
            if index.isMultiple(of: 2) { return .json(200, #"{"scope":"\#(scope)"}"#) }
            return .json(200, #"{"items":[{"title":"\#(titles[index / 2])","commit":"12abc34",\#(fields[index / 2])}]}"#)
        }
        let port = StubRegistry.register(server)
        defer { StubRegistry.bind(port: port, to: nil) }
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        let digest = String(repeating: "a", count: 64)
        let body = "The [[run:482|Build]] passed [[check:482|Check]]. See [[file:482/3|File]] and [[pr:482|Pull request]]."
        let detail = CanvasPageDetail(project: .init(id: "p1", name: "Work"),
            page: .init(slug: "layout", path: "docs/pages/layout.md",
                        frontmatter: .init(title: "Layout", genre: "note", status: "active"), digest: digest, body: body),
            canEdit: false, options: [], returns: [])
        let citations = PageCitations(body)
        let document = CanvasPageMarkdown.inline(citations.markdown, citations: citations)
        let links = document.runs.compactMap { $0.link }.compactMap(PageCitations.index)
        #expect(links == [0, 1, 2, 3])
        for index in links {
            let capability = try await client.canvasPageEvidence(detail, reference: "capabilities")
            let ref = try #require(capability.scope) + ".\(index):0"
            let reply = try await client.canvasPageEvidence(detail, reference: ref)
            let item = try #require(reply.items?[0])
            #expect(item.title == titles[index])
            #expect(item.commit == "12abc34")
            switch index {
            case 0: #expect(item.task == "cart" && item.durationSeconds == 720)
            case 1: #expect(item.command == "swift test" && item.exitCode == nil)
            case 2: #expect(item.lines?.last?.text == "round(total)")
            default: #expect(item.pullRequest?.absoluteString == "https://github.com/example/shop/pull/17")
            }
            #expect(server.requests.last?.query == "project=p1&digest=\(digest)&evidence=\(ref)")
            #expect(CanvasPageMarkdown.inline(citations.markdown, citations: citations) == document)
        }
    }

    @Test func blocksMatchTheSavedLinesAndVisibleSelection() async throws {
        let digest = String(repeating: "a", count: 64)
        let detail = CanvasPageDetail(project: .init(id: "shop", name: "Shop"),
            page: .init(slug: "notes", path: "docs/pages/notes.md",
                        frontmatter: .init(title: "Notes", genre: "note", status: "active"), digest: digest,
                        body: "[[live:tasks limit=8]]\n\n[[roadmap:view=list]]"),
            canEdit: false, options: [], returns: [])
        let server = StubServer { _, index in
            if index == 0 { return .json(200, #"{"state":"supported","sources":["tasks","roadmap"]}"#) }
            if index == 2 { return .json(400, "{}") }
            return .json(200, """
                {"project":"shop","slug":"notes","digest":"\(digest)","requested":"0,1","readAt":"2026-12-24T05:29:00.000Z",
                 "blocks":[{"index":0,"line":0,"source":"tasks","state":"ok","truncated":false,
                 "rows":[{"id":"cart","title":"Check discounts","status":"Ready"}]},
                 {"index":1,"line":2,"source":"roadmap","state":"ok","truncated":false,"rows":[]}]}
                """)
        }
        let port = StubRegistry.register(server)
        defer { StubRegistry.bind(port: port, to: nil) }
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        let probe = try await client.canvasPageBlocks(detail, reference: "capabilities")
        #expect(probe.supported)
        let reply = try await client.canvasPageBlocks(detail, reference: "0,1")
        let parsed = PageBlock.parse(detail.page.body)
        let (_, blocks) = try reply.checked(detail, indexes: [0, 1], parsed: parsed)
        #expect(blocks[0].rows.first?.status == "Ready")
        #expect(blocks[1].rows.isEmpty)
        #expect(server.requests.last?.query == "project=shop&digest=\(digest)&blocks=0,1")
        #expect(throws: PageBlocksReply.Failure.self) { try reply.checked(detail, indexes: [1], parsed: parsed) }
        #expect(throws: PageBlocksReply.Failure.self) {
            try reply.checked(detail, indexes: [0, 1], parsed: PageBlock.parse("\n" + detail.page.body))
        }
        let older = try await client.canvasPageBlocks(detail, reference: "capabilities")
        #expect(!older.supported)
    }

    @Test func pagesRemainReadableWithoutBlockAccess() async throws {
        let digest = String(repeating: "a", count: 64)
        let server = StubServer { request, _ in
            if request.query == "project=shop" {
                return .json(200, """
                    {"project":{"id":"shop","name":"Shop"},"page":{"slug":"notes","path":"docs/pages/notes.md",
                     "frontmatter":{"title":"Notes","genre":"note","status":"active"},"digest":"\(digest)",
                     "body":"[[live:tasks limit=2]]"},"options":[],"returns":[]}
                    """)
            }
            return .json(404, "{}")
        }
        let port = StubRegistry.register(server)
        defer { StubRegistry.bind(port: port, to: nil) }
        let profile = ConnectionProfile(name: "remote", origin: "http://127.0.0.1:\(port)", account: "reader", token: "test")
        let remote = ToolrollClient(profile: profile, session: StubURLProtocol.session())
        let detail = try await remote.canvasPage("notes", in: .project("shop"))
        #expect(PageBlock.parse(detail.page.body).count == 1)
        let local = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        for client in [remote, local] {
            for ref in ["capabilities", "0"] {
                do {
                    let reply = try await client.canvasPageBlocks(detail, reference: ref)
                    #expect(!reply.supported)
                } catch { Issue.record("Block read \(ref) failed the Page with \(error)") }
            }
            #expect(server.requests.count == (client === remote ? 1 : 3))
        }
    }

    @Test func historyUsesTheOpenPage() async throws {
        let server = StubServer { _, index in
            if index == 0 { return .json(200, #"{"state":"supported"}"#) }
            return .json(200, #"{"state":"list","entries":[],"limited":false}"#)
        }
        let port = StubRegistry.register(server)
        defer { StubRegistry.bind(port: port, to: nil) }
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        let digest = String(repeating: "a", count: 64)
        let detail = CanvasPageDetail(project: .init(id: "p1", name: "Work"),
            page: .init(slug: "layout", path: "docs/pages/layout.md",
                        frontmatter: .init(title: "Layout", genre: "note", status: "active"), digest: digest, body: ""),
            canEdit: false, options: [], returns: [])
        let result = try await client.canvasPageHistory(detail, reference: "list")
        #expect(result.entries?.isEmpty == true)
        #expect(server.requests.last?.path == "/engine/canvas/pages/layout")
        #expect(server.requests.last?.query == "project=p1&digest=\(digest)&history=list")
        await #expect(throws: CanvasPageHistory.Failure.self) {
            try await client.canvasPageHistory(detail, reference: "HEAD")
        }
    }

    @Test func clientContract() async throws {
        let server = StubServer { request, index in
            if request.path == "/engine/library/items" {
                return .json(200, index == 4 ? #"{"items":[],"indexState":"starting"}"# : #"{"items":[]}"#)
            }
            if request.path == "/engine/canvas/pages" {
                return .json(200, """
                {"ok":true,"repo":"/private/work","project":{"id":"p1","name":"Work"},"canEdit":true,
                 "pages":[{"slug":"layout","title":"Layout","genre":"ab-decision","status":"open","updatedAt":"today","digest":"abc",
                 "path":"docs/pages/layout.md","threadIds":[],"taskIds":["t+1"],"chosenOption":null,
                 "options":[{"key":"B","title":"Split","preview":"Keep both views."}],"preview":"Pick a layout."}],
                 "total":1,"invalid":[]}
                """)
            }
            if request.method == "POST" {
                if index == 2 { return .json(409, #"{"error":"stale","message":"Read again."}"#) }
                return .json(200, """
                {"ok":true,"project":{"id":"p1","name":"Work"},
                 "page":{"slug":"layout","path":"docs/pages/layout.md","frontmatter":{"title":"Layout",
                 "genre":"ab-decision","status":"decided","chosen_option":"B"},
                 "digest":"version2","body":"## B: Split"},"options":[{"key":"B","title":"Split"}],"returns":[]}
                """)
            }
            return .json(200, """
            {"ok":true,"canEdit":true,"project":{"id":"p1","name":"Work"},
             "page":{"slug":"layout","path":"docs/pages/layout.md","frontmatter":{"title":"Layout",
             "genre":"ab-decision","status":"decided","chosen_option":"A","task_ids":["t+1"]},
             "digest":"version1","body":"## B: Split"},
             "options":[{"key":"B","title":"Split"}],"links":[],"backlinks":[],
             "returns":[{"kind":"task","id":"t+1","href":"/tasks/t%2B1","title":null,"visible":false}],
             "base":{"state":"ok","body":"Original","commit":"abc","committedAt":"today"}}
            """)
        }
        let port = StubRegistry.register(server)
        defer { StubRegistry.bind(port: port, to: nil) }
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        let list = try await client.canvasPages(.task("t+1"))
        #expect(list.canEdit && list.pages.first?.options.first?.preview == "Keep both views.")
        let detail = try await client.canvasPage("layout", in: .project(list.project.id), head: true)
        #expect(detail.page.frontmatter.chosenOption == "A")
        #expect(detail.returns.first?.visible == false)
        #expect(detail.base?.body == "Original")
        await #expect(throws: ToolrollClientError.httpStatus(409, "Read again.")) {
            try await client.chooseCanvasPage(detail, option: "B")
        }
        #expect(server.requests.count == 3)
        var viewer = detail
        viewer.canEdit = false
        let readOnly = viewer
        await #expect(throws: ToolrollClientError.self) {
            try await client.chooseCanvasPage(readOnly, option: "B")
        }
        #expect(server.requests.count == 3)
        let saved = try await client.chooseCanvasPage(detail, option: "B")
        #expect(saved.page.frontmatter.chosenOption == "B" && saved.page.digest == "version2")
        let requests = server.requests
        #expect(requests.first?.query == "task=t%2B1")
        #expect(requests.dropFirst().first?.query == "project=p1&base=head")
        let post = try #require(requests.last)
        #expect(post.path == "/engine/canvas/pages/layout" && post.header("x-toolroll-key") == "key-1")
        let fields = try JSONDecoder().decode([String: String].self, from: Data(post.body.utf8))
        #expect(fields["project"] == "p1" && fields["expectedDigest"] == "version1")
        #expect(fields["chosenOption"] == "B" && fields["status"] == "decided" && fields["csrf"] == "csrf-1")
        #expect(fields["repo"] == nil && fields["rationale"]?.isEmpty == false)
        let project = String(repeating: "a", count: 64)
        await #expect(throws: ToolrollClientError.self) { try await client.pageCaptures(project: project) }
        let captures = try await client.pageCaptures(project: project)
        #expect(captures.isEmpty)
    }

    @Test func undoIsOfferedOnlyForTheExactReplyEdit() async throws {
        let token = UUID().uuidString
        let server = StubServer { _, index in
            switch index {
            case 0: return .json(200, #"{"canEdit":true,"cards":[{"id":1},{"id":2,"slug":"plan","project":"p1","undo":"\#(token)"},{"id":3,"undone":true}]}"#)
            case 1: return .json(200, #"{"ok":true,"undone":true}"#)
            default: return .json(409, #"{"error":"stale"}"#)
            }
        }
        let port = StubRegistry.register(server)
        defer { StubRegistry.bind(port: port, to: nil) }
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        let cards = try await client.replyPages([1, 2, 3]).cards
        #expect(cards[0].undoFields == nil && cards[2].undone == true && cards[2].undoFields == nil)
        try await client.undoReplyPage(cards[1])
        let post = try #require(server.requests.last)
        #expect(post.path == "/engine/canvas/pages/plan" && post.header("x-toolroll-key") == "key-1")
        let fields = try JSONDecoder().decode([String: String].self, from: Data(post.body.utf8))
        #expect(fields == ["project": "p1", "reply": "2", "undo": token, "csrf": "csrf-1"])
        await #expect(throws: CanvasPageConflict.self) { try await client.undoReplyPage(cards[1]) }
    }

    @Test func editingUsesTheDisplayedVersion() async throws {
        let server = StubServer { _, _ in .json(409, #"{"error":"stale"}"#) }
        let port = StubRegistry.register(server)
        defer { StubRegistry.bind(port: port, to: nil) }
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        let edit = CanvasPageEdit(project: "p1", owner: "reader", slug: "receipt", title: "Receipt",
                                  body: "Show the total.", expectedDigest: "seen")
        await #expect(throws: CanvasPageConflict.self) { try await client.saveCanvasPage(edit) }
        let post = try #require(server.requests.first)
        #expect(post.path == "/engine/canvas/pages/receipt" && post.header("x-toolroll-key") == "key-1")
        let fields = try JSONDecoder().decode([String: String].self, from: Data(post.body.utf8))
        #expect(fields["expectedDigest"] == "seen" && fields["project"] == "p1" && fields["csrf"] == "csrf-1")
        #expect(fields["body"] == edit.body && fields["draftScope"] == edit.owner)
        #expect(fields["idempotencyKey"] == edit.idempotencyKey)
    }

    @Test func pageSaveRefusals() async throws {
        let server = StubServer { _, index in
            switch index {
            case 0: return .refused(409, "Toolroll restarted — reconnect to make changes.")
            case 1: return .json(409, #"{"error":"pages-folder","message":"stale"}"#)
            case 2: return .json(409, "<h1>Toolroll restarted</h1>")
            case 3: return .json(413, #"{"error":"too-large"}"#)
            default: return .json(409, #"{"error":"exists","message":"Already here."}"#)
            }
        }
        let port = StubRegistry.register(server)
        defer { StubRegistry.bind(port: port, to: nil) }
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        let edit = CanvasPageEdit(project: "p1", owner: "reader", slug: "receipt", title: "Receipt",
                                  body: "Show the total.", expectedDigest: nil)
        for hint in ["reconnect", "try again", "reconnect", "256 KB"] {
            do {
                _ = try await client.saveCanvasPage(edit)
                Issue.record("Unexpected save")
            } catch {
                #expect(!(error is CanvasPageConflict))
                #expect(error.localizedDescription.localizedCaseInsensitiveContains(hint))
            }
        }
        await #expect(throws: CanvasPageConflict.self) { try await client.saveCanvasPage(edit) }
        for request in server.requests {
            let fields = try JSONDecoder().decode([String: String].self, from: Data(request.body.utf8))
            #expect(fields["idempotencyKey"] == edit.idempotencyKey)
        }
    }

    @Test func decisionBoundaries() {
        let context = "# Welcome\n~~~\n## C: Example\n~~~\n"
        let b = "## B: Split\n### Why\nKeep both\n"
        let end = "## Decision\nPending\n"
        let parts = CanvasPageParts.split(context + "## Option A: Full\nHide the thread\n" + b + end)
        #expect(parts.body(for: "B") == context + b + end)
        #expect(parts.sections.keys.sorted() == ["A", "B"])
        #expect(CanvasPageParts.split(context).body(for: nil) == context)
        let same = (1...16).map(String.init).joined(separator: "\n")
        let lines = CanvasPageDiff.lines(old: same + "\nOld", new: same + "\nNew")
        #expect(lines == [.unchanged("1"), .unchanged("2"), .folded(12), .unchanged("15"), .unchanged("16"),
                          .removed("Old"), .added("New")])
        #expect(CanvasPageDiff.lines(old: "", new: "First") == [.added("First")])
        #expect(CanvasPageDiff.lines(old: same, new: same).isEmpty)
    }

    @Test func appliedChoiceNeedsAnExplicitSend() {
        let option = CanvasPageOption(key: "B", title: "Split")
        let line = CanvasPageApply.line(slug: "layout", title: "Layout", option: option)
        var draft = ComposerDraft(text: "Keep the heading.")
        _ = draft.begin(running: true, turn: "pending")
        draft.appendCanvasLine(line)
        #expect(draft.text == "Keep the heading.\nGo with option B: Split (docs/pages/layout.md).")
        #expect(draft.turnEnded(running: false, turn: "pending", status: "completed") == nil)
        #expect(!draft.isQueued && !draft.isSending)
        #expect(CanvasPageApply.line(slug: "layout", title: "Layout", option: nil) == "Use docs/pages/layout.md: Layout.")
    }

    @Test func escapeDismissesOneLevel() {
        var state = CanvasPagePresentation.focus
        for (menu, handled, next) in [(true, false, CanvasPagePresentation.focus),
                                      (false, true, .split), (true, false, .split),
                                      (false, true, .closed), (false, false, .closed)] {
            let consumed = state.escape(menuOpen: menu)
            #expect(consumed == handled)
            #expect(state == next)
        }
    }

    @Test func copyLinkUsesOnlyOriginAndPublicIdentifiers() throws {
        let origin = "https://user:pass@console.example:8888/private?token=secret#extra"
        let url = try ToolrollClient.canvasPageLink(origin: origin, slug: "layout", project: "p1", option: "B")
        #expect(url.absoluteString == "https://console.example:8888/canvas/layout?project=p1&option=B")
        for (page, project) in [("../path", "p1"), ("layout", "/private/work")] {
            #expect(throws: ToolrollClientError.self) {
                try ToolrollClient.canvasPageLink(origin: origin, slug: page, project: project, option: nil)
            }
        }
    }

    @Test func markdownUsesOnlyWebAndGeneratedWikiLinks() {
        let text = CanvasPageMarkdown.inline("""
        ![diagram](https://images.example/test.png) [local](file:///private/file) [web](https://example.com)
        [fake](canvas-wiki://page/forged) [[layout|Layout]] [[rm-8]] \u{60}[[literal]]\u{60}
        """)
        #expect(String(text.characters).contains("diagram"))
        #expect(text.runs.allSatisfy { $0.imageURL == nil })
        #expect(text.runs.compactMap { $0.link?.absoluteString } ==
                ["https://example.com", "canvas-wiki://page/layout", "canvas-wiki://page/rm-8"])
    }
}
