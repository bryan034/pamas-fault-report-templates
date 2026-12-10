// Browser-only stand-in for next/dynamic, the one Next.js API the shared components import.
import { lazy, Suspense, type ComponentType, type ReactNode } from "react";

export default function dynamic<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>,
  options: { loading?: () => ReactNode } = {},
) {
  const Component = lazy(load) as unknown as ComponentType<Props>;
  return function DynamicComponent(props: Props) {
    return <Suspense fallback={options.loading?.() ?? null}><Component {...props} /></Suspense>;
  };
}
