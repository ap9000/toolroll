import type { ComponentProps } from "react";

export function ReplyLabel(props: ComponentProps<"button">) {
  return <button type="button" className="lc-page" data-latest="true" style={{ minHeight: 72 }} {...props} />;
}
