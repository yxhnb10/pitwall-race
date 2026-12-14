import React, { Suspense } from "react";

export default function dynamic<P extends object>(load: () => Promise<React.ComponentType<P>>) {
  const Component = React.lazy(async () => ({ default: await load() }));
  return function LazySection(props: P) {
    return <Suspense fallback={null}><Component {...props} /></Suspense>;
  };
}
