import {
  type ComponentProps,
  type ComponentType,
  lazy,
  type LazyExoticComponent,
} from "react";

const registeredPreloaders: Array<() => Promise<unknown>> = [];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface SplitComponent<T extends ComponentType<any>> {
  Component: ComponentType<ComponentProps<T>>;
  preload: () => Promise<T>;
}

/**
 * Wraps React.lazy so Vite/Rollup emits an independent async chunk while
 * allowing resolved chunks (or test-preloaded modules) to render without a
 * redundant Suspense cycle.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createSplitComponent<T extends ComponentType<any>>(
  loader: () => Promise<{ default: T }>,
  options: { register?: boolean } = {},
): SplitComponent<T> {
  let resolved: T | null = null;
  let promise: Promise<{ default: T }> | null = null;

  const load = () => {
    if (!promise) {
      promise = loader().then((mod) => {
        resolved = mod.default;
        return mod;
      });
    }
    return promise;
  };

  const Lazy: LazyExoticComponent<T> = lazy(load);

  function SplitWrapper(props: ComponentProps<T>) {
    if (resolved) {
      const Comp = resolved as ComponentType<ComponentProps<T>>;
      return <Comp {...props} />;
    }
    const LazyComp = Lazy as unknown as ComponentType<ComponentProps<T>>;
    return <LazyComp {...props} />;
  }

  const preload = () => load().then((mod) => mod.default);
  if (options.register !== false) {
    registeredPreloaders.push(preload);
  }

  return { Component: SplitWrapper, preload };
}

export async function preloadAllSplitComponents(): Promise<void> {
  await Promise.all(registeredPreloaders.map((fn) => fn()));
}
