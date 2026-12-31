import SwiftUI
import ToolrollShared
import WebKit

public enum CanvasPageAppPolicy {
    public static let scheme = "toolroll-page-app"

    public static func documentURL(digest: String) -> URL? {
        guard digest.wholeMatch(of: /[a-f0-9]{64}/) != nil else { return nil }
        return URL(string: "\(scheme)://app/\(digest)/index.html")
    }

    public static func responseHeaders(for app: CanvasPageApp) -> [String: String] {
        var headers = app.responseHeaders
        headers["Content-Type"] = "text/html; charset=utf-8"
        headers["Cache-Control"] = "no-store"
        headers["Referrer-Policy"] = "no-referrer"
        return headers
    }

    public static func permitsNavigation(
        url: URL?,
        expected: URL,
        isMainFrame: Bool,
        isOtherNavigation: Bool
    ) -> Bool {
        isMainFrame && isOtherNavigation && url == expected
    }
}

public struct CanvasPageAppView: View {
    private let detail: CanvasPageDetail
    private let read: @MainActor () async throws -> CanvasPageApp
    @State private var loaded: CanvasPageApp?
    @State private var loading = true
    @State private var failed = false
    @State private var attempt = 0

    public init(
        detail: CanvasPageDetail,
        read: @escaping @MainActor () async throws -> CanvasPageApp
    ) {
        self.detail = detail
        self.read = read
    }

    public var body: some View {
        Group {
            if let app = loaded, let url = CanvasPageAppPolicy.documentURL(digest: detail.page.digest) {
                SandboxedPageAppWebView(app: app, documentURL: url)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if loading {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Loading interactive app…")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ContentUnavailableView {
                    Label("Couldn’t load interactive app", systemImage: "app.dashed")
                } description: {
                    Text(failed ? "Try again or reopen this page." : detail.page.body)
                } actions: {
                    Button("Try again") {
                        attempt += 1
                    }
                    .buttonStyle(.bordered)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: "\(detail.page.digest)-\(attempt)") {
            await load()
        }
    }

    @MainActor
    private func load() async {
        loading = true
        failed = false
        loaded = nil
        do {
            let app = try await read()
            guard !Task.isCancelled else { return }
            loaded = app
            loading = false
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            failed = true
            loading = false
        }
    }
}

@MainActor
private final class SandboxedPageAppCoordinator: NSObject, WKURLSchemeHandler, WKNavigationDelegate, WKUIDelegate {
    var app: CanvasPageApp
    var documentURL: URL
    var loadedDigest: String?

    init(app: CanvasPageApp, documentURL: URL) {
        self.app = app
        self.documentURL = documentURL
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        guard let requestURL = urlSchemeTask.request.url, requestURL == documentURL else {
            urlSchemeTask.didFailWithError(URLError(.unsupportedURL))
            return
        }
        let data = Data(app.html.utf8)
        let headers = CanvasPageAppPolicy.responseHeaders(for: app)
        guard let response = HTTPURLResponse(
            url: requestURL,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        ) else {
            urlSchemeTask.didFailWithError(URLError(.cannotLoadFromNetwork))
            return
        }
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {}

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
        let allowed = CanvasPageAppPolicy.permitsNavigation(
            url: navigationAction.request.url,
            expected: documentURL,
            isMainFrame: navigationAction.targetFrame?.isMainFrame == true,
            isOtherNavigation: navigationAction.navigationType == .other
        )
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        nil
    }
}

#if canImport(UIKit)
import UIKit

private struct SandboxedPageAppWebView: UIViewRepresentable {
    let app: CanvasPageApp
    let documentURL: URL

    func makeCoordinator() -> SandboxedPageAppCoordinator {
        SandboxedPageAppCoordinator(app: app, documentURL: documentURL)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.setURLSchemeHandler(context.coordinator, forURLScheme: CanvasPageAppPolicy.scheme)

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false
        context.coordinator.loadedDigest = documentURL.absoluteString
        webView.load(URLRequest(url: documentURL))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.app = app
        context.coordinator.documentURL = documentURL
        if context.coordinator.loadedDigest != documentURL.absoluteString {
            context.coordinator.loadedDigest = documentURL.absoluteString
            webView.load(URLRequest(url: documentURL))
        }
    }
}
#elseif canImport(AppKit)
import AppKit

private struct SandboxedPageAppWebView: NSViewRepresentable {
    let app: CanvasPageApp
    let documentURL: URL

    func makeCoordinator() -> SandboxedPageAppCoordinator {
        SandboxedPageAppCoordinator(app: app, documentURL: documentURL)
    }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.setURLSchemeHandler(context.coordinator, forURLScheme: CanvasPageAppPolicy.scheme)

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.setValue(false, forKey: "drawsBackground")
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false
        context.coordinator.loadedDigest = documentURL.absoluteString
        webView.load(URLRequest(url: documentURL))
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        context.coordinator.app = app
        context.coordinator.documentURL = documentURL
        if context.coordinator.loadedDigest != documentURL.absoluteString {
            context.coordinator.loadedDigest = documentURL.absoluteString
            webView.load(URLRequest(url: documentURL))
        }
    }
}
#endif
