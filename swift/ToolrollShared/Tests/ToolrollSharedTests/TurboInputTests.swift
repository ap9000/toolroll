import Testing
import ToolrollShared

@Test("The command and remaining fields together show the complete input on both devices")
func turboInputReview() throws {
    func request(_ detail: String, hidden: Bool = false) -> TurboRequest {
        TurboRequest(id: 1, digest: "d", title: "Check totals", reason: "", detail: detail, hidden: hidden, askedAt: "")
    }
    let long = String(repeating: "echo ok\\n", count: 100) + "rm receipts.json"
    let cases: [(String, String, String?)] = [
        (#"{"tool":"Bash","input":{"description":"ok\u200b","command":"echo \u202eok","timeout":300}}"#,
         "echo ⟦U+202E⟧ok", "description: ok⟦U+200B⟧\ntimeout: 300"),
        (#"{"tool":"Bash","input":{"command":"\#(long)"}}"#, String(repeating: "echo ok\n", count: 100) + "rm receipts.json", nil),
        (#"{"tool":"Edit","input":{"file_path":"a.swift","new_string":"y","old_string":"x","replace_all":false}}"#,
         "Edit a.swift", "Before: x\nAfter: y\nReplace all: false"),
        (#"{"tool":"Read","input":{"file_path":"a\u000db"}}"#, "Read a⟦U+000D⟧b", nil),
        (#"{"tool":"Other","input":{"file_path":"a","command":"run"}}"#, "Other\ncommand: run\nfile_path: a", nil),
        (#"{"tool":"Other","input":"run"}"#, "Other\nrun", nil),
        (#"{"tool":"Other","input":false}"#, "Other\nfalse", nil),
        (#"{"tool":"Other","input":0}"#, "Other\n0", nil),
        (#"{"tool":"Other","input":null}"#, "Other\nnull", nil),
        (#"{"tool":"Other","input":[1,{"run":["a","b"]}]}"#, "Other\n1: 1\n2:\n  run:\n    1: a\n    2: b", nil),
        (#"{"tool":"Other","input":[]}"#, "Other\n[]", nil),
        (#"{"tool":"Other","input":{}}"#, "Other\n{}", nil),
    ]
    for (detail, step, more) in cases {
        let shown = try #require(TurboInput(request(detail)))
        #expect(shown.step == step)
        #expect(shown.more == more)
        #expect(shown.full == [step, more].compactMap { $0 }.joined(separator: "\n"))
    }
    #expect(TurboInput(request(cases[0].0, hidden: true)) == nil)
    for invalid in ["{", #"{"tool":"Bash"}"#, #"{"tool":" ","input":1}"#, #"{"tool":"Bash","input":{},"extra":1}"#] {
        #expect(TurboInput(request(invalid)) == nil)
    }
}
