/** Turned off, mistyped, or every photo is gone. The visitor needs one answer for all three. */
export default function PicksNotFound() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center px-6 text-center">
      <h1 className="font-editorial text-[32px] leading-tight text-stone-900">This link isn&rsquo;t available</h1>
      <p className="mt-3 max-w-sm text-[15px] leading-relaxed text-stone-600">
        It may have been turned off. Ask the person who sent it for a new one.
      </p>
    </main>
  );
}
