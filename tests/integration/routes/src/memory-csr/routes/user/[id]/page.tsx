import { useLoaderData, useLocation } from '@modern-js/runtime/router';

export default function MemoryUserDetail() {
  const data = useLoaderData() as { id: string; tab: string };
  const state: unknown = useLocation().state;
  const from =
    state !== null && typeof state === 'object' && 'from' in state
      ? String(state.from)
      : '';

  return (
    <section data-testid="memory-user">
      <p data-testid="memory-user-data">
        user:{data.id}:{data.tab}
      </p>
      <p data-testid="memory-user-state">{from}</p>
    </section>
  );
}
