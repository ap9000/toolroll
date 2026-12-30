#if os(iOS)
import SwiftUI
import UIKit

/// Watches touches on the screen it sits behind and never takes one. A SwiftUI gesture around a list keeps the
/// list from picking the row under a tap.
public struct TouchWatcher: UIViewRepresentable {
    let began: () -> Void
    let ended: () -> Void
    let finished: () -> Void

    /// `began` and `finished` pair up for touches that start over this view. `ended` follows any finger lifted on the screen.
    public init(began: @escaping () -> Void = {}, ended: @escaping () -> Void = {}, finished: @escaping () -> Void = {}) {
        self.began = began
        self.ended = ended
        self.finished = finished
    }

    final class Recognizer: UIGestureRecognizer {
        weak var anchor: UIView?
        var began: () -> Void = {}
        var ended: () -> Void = {}
        var finished: () -> Void = {}
        private var inside = false

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            guard !inside, let anchor, touches.contains(where: { anchor.bounds.contains($0.location(in: anchor)) }) else { return }
            inside = true
            began()
        }

        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
            ended()
            state = .failed
        }

        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { state = .failed }

        override func reset() {
            super.reset()
            guard inside else { return }
            inside = false
            finished()
        }

        override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }
        override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }
    }

    public final class Anchor: UIView {
        let recognizer = Recognizer()

        override public func didMoveToWindow() {
            super.didMoveToWindow()
            recognizer.view?.removeGestureRecognizer(recognizer)
            guard window != nil else { return }
            // The whole screen this view is on, without the sheets over it.
            var root: UIView = self
            while let next = root.superview, !(next is UIWindow) { root = next }
            recognizer.anchor = self
            recognizer.cancelsTouchesInView = false
            recognizer.delaysTouchesEnded = false
            root.addGestureRecognizer(recognizer)
        }
    }

    public func makeUIView(context: Context) -> Anchor {
        let view = Anchor()
        view.isUserInteractionEnabled = false
        return view
    }

    public func updateUIView(_ view: Anchor, context: Context) {
        view.recognizer.began = began
        view.recognizer.ended = ended
        view.recognizer.finished = finished
    }

    public static func dismantleUIView(_ view: Anchor, coordinator: ()) {
        view.recognizer.view?.removeGestureRecognizer(view.recognizer)
    }
}
#endif
