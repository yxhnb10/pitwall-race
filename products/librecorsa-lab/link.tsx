import React from "react";

type LocalLinkProps = React.ComponentProps<"a"> & {
  prefetch?: boolean | null;
  replace?: boolean;
  scroll?: boolean;
};

// The game sits on one static page. Its credits and documentation use plain links.
export default function LocalLink({ prefetch: _prefetch, replace: _replace, scroll: _scroll, href, ...props }: LocalLinkProps) {
  const target = href?.startsWith("/") && !href.startsWith("//")
    ? new URL("." + href, document.baseURI).href
    : href;
  return <a {...props} href={target} />;
}
