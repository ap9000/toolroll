import ToolrollCore
import WebKit

@MainActor
enum CanvasWebViews {
    static func configuration() -> WKWebViewConfiguration {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        return config
    }

    private static let blocker = Task { @MainActor in
        try await WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: "ToolrollCanvasOffline1",
            encodedContentRuleList: CanvasStaticCapture.contentRules
        )
    }

    static func load(_ view: WKWebView, target: CanvasStaticCapture, page: CanvasStaticCapture.Page, failed: @escaping () -> Void) {
        Task { @MainActor [weak view] in
            guard let view else { return }
            guard let rules = try? await blocker.value,
                  CanvasStaticCapture.load(project: target.project)?.digest == target.digest else {
                failed()
                return
            }
            let head = """
            <!doctype html><meta charset="utf-8">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:">
            """
            view.configuration.userContentController.add(rules)
            view.loadHTMLString(head + page.html, baseURL: nil)
        }
    }

    static func decide(_ action: WKNavigationAction) -> WKNavigationActionPolicy {
        CanvasStaticCapture.permitsNavigation(action.request.url, mainFrame: action.targetFrame?.isMainFrame == true)
            && action.navigationType == .other ? .allow : .cancel
    }
}
