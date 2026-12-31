import Foundation
import Testing
@testable import ToolrollCore

struct SetupSignInURLTests {
    @Test func extractsCompleteGoogleOAuthURLFromAgyLoginOutput() {
        let output = """
        Opening your browser to sign in with Google...
        If the browser doesn't open automatically, visit:

          https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=123&redirect_uri=http%3A%2F%2Flocalhost%3A58921%2Fauth%2Fcallback&state=abc123

        Waiting for sign-in to complete...
        """
        let url = LiveTerminalSession.extractSignInURL(from: output)
        #expect(url?.host == "accounts.google.com")
        #expect(url?.absoluteString.contains("state=abc123") == true)
    }

    @Test func waitsUntilURLChunkIsTerminated() {
        let partial = "  https://accounts.google.com/o/oauth2/auth?access_type=off"
        #expect(LiveTerminalSession.extractSignInURL(from: partial) == nil)
    }

    @Test func rejectsUntrustedHostsAndNonHTTPS() {
        let http = "Visit http://accounts.google.com/o/oauth2/auth?foo=1234567890\n"
        #expect(LiveTerminalSession.extractSignInURL(from: http) == nil)

        let evil = "Visit https://evil.example.com/oauth/authorize?client_id=1234567890\n"
        #expect(LiveTerminalSession.extractSignInURL(from: evil) == nil)
    }

    @Test func extractsOSC8HyperlinkWithANSICodes() {
        let osc = "\u{001B}[36mClick \u{001B}]8;;https://claude.ai/oauth/authorize?code_challenge=abcdef1234567890\u{0007}here\u{001B}]8;;\u{0007}\u{001B}[0m\n"
        let url = LiveTerminalSession.extractSignInURL(from: osc)
        #expect(url?.host == "claude.ai")
    }

    @Test func joinsWrappedClaudeURLAndDetectsCodePrompt() {
        let wrapped = """
        Opening browser to sign in...
        If the browser didn't open, visit:
        https://claude.ai/oauth/authorize?state=abc1234567890
        _TAIL
        Paste code here if prompted >
        """
        let url = LiveTerminalSession.extractSignInURL(from: wrapped)
        #expect(url?.absoluteString == "https://claude.ai/oauth/authorize?state=abc1234567890_TAIL")
        #expect(LiveTerminalSession.detectsCodePrompt(in: wrapped) == true)
    }

    @Test func extractsCodexDeviceCode() {
        let codex = """
        Open this URL in your browser:
        https://auth.openai.com/codex/device

        ABCD-1234

        Waiting for sign-in...
        """
        #expect(LiveTerminalSession.extractDeviceCode(from: codex) == "ABCD-1234")
    }
}
