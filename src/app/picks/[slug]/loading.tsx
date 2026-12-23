/** Plain, so a client never sees the owner app's loading skeleton (src/app/loading.tsx). */
export default function PicksLoading() {
  return <div className="min-h-screen bg-white" aria-busy="true" />;
}
