import { Component, type ReactNode } from "react";
import { releaseHydration } from "./render-env.js";
import { KButton, KEmpty, KLinkButton } from "./ui/kit/index.js";

// React's default reporters print the thrown value and component stack.
export const rootErrors = {
  onCaughtError: () => console.error("Toolroll couldn’t display a view."),
  onUncaughtError: () => { console.error("Toolroll couldn’t display the page."); releaseHydration(); },
  onRecoverableError: () => console.error("Toolroll recovered from a rendering error."),
};

/** Keep diagnostics independent of the thrown value. Errors can include private
 * project text, request bodies or a URL. Reload makes a GET, never a form replay. */
export function ViewProblem({ retry, loading = false, name = "This view" }: { name?: string; retry?: () => void; loading?: boolean }) {
  const offline = globalThis.navigator?.onLine === false;
  const title = offline ? "You’re offline" : loading ? "This page didn’t load" : name + " stopped working";
  return <div role="alert"><KEmpty title={title}
    {...(offline ? { text: "Check your connection." } : {})}
    action={retry ? <KButton variant="primary" data-act="retry" label="Try again" onClick={retry} />
      : <KLinkButton variant="primary" data-act="retry" data-full-load="" href={globalThis.location?.href.split("#")[0] ?? ""} label="Reload" />} /></div>;
}

/** The page boundary is keyed by navigation, not live updates. Keep the shell
 * and its draft controller mounted while retrying a broken view once in place. */
export class ViewBoundary extends Component<{ name?: string; children: ReactNode }> {
  state = { failed: false, retried: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { releaseHydration(); }
  render() {
    if (!this.state.failed) return this.props.children;
    return <ViewProblem name={this.props.name ?? "This view"}
      {...(this.state.retried ? {} : { retry: () => this.setState({ failed: false, retried: true }) })} />;
  }
}
