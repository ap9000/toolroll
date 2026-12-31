import Testing
import ToolrollSharedUI

struct FileTypeIconTests {
    @Test func detectsLanguageAndAppBundleIcons() {
        #expect(FileTypeDescriptor.known(for: "mac/Sources/ToolrollApp/WorkHomeView.swift")?.symbol == "swift")
        #expect(FileTypeDescriptor.known(for: "src/server/settings.ts:42")?.symbol == "chevron.left.forwardslash.chevron.right")
        #expect(FileTypeDescriptor.known(for: "src/browser/App.tsx#L10-L20")?.symbol == "atom")
        #expect(FileTypeDescriptor.known(for: "tui/src/main.rs")?.symbol == "gearshape.2.fill")
        #expect(FileTypeDescriptor.known(for: "/Applications/Toolroll.app")?.isAppBundle == true)
        #expect(FileTypeDescriptor.known(for: "Toolroll.app")?.isAppBundle == true)
    }

    @Test func ignoresPlainWordsAndSentences() {
        #expect(FileTypeDescriptor.looksLikeFileReference("hello world") == false)
        #expect(FileTypeDescriptor.looksLikeFileReference("KitButtonStyle") == false)
        #expect(FileTypeDescriptor.looksLikeFileReference("SetupSignInURLTests.swift") == true)
        #expect(FileTypeDescriptor.looksLikeFileReference("/Applications/Toolroll.app") == true)
    }
}
