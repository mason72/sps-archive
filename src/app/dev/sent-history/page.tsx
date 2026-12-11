"use client";

import { useState } from "react";
import { notFound } from "next/navigation";
import { AlreadySentNote, SentHistory, type SentEmail } from "@/components/email/SentHistory";

/**
 * /dev/sent-history — visual fixture for the sharing history (2026-12-11).
 *
 * Fixed data covering every delivery state, because most of them are rare and
 * the real list needs a signed-in owner. Invented addresses only.
 * Dev-gated like every /dev page: NODE_ENV, never VERCEL_ENV.
 */
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

const SENDS: SentEmail[] = [
  {
    id: "s4",
    subject: "Your photos from the Summit 2026",
    sentAt: ago(3),
    status: "sent",
    deliveries: [
      { email: "avery.stone@summit.test", status: "delivered", statusAt: ago(3), detail: null },
      { email: "jordan.pike@agency.test", status: "sent", statusAt: ago(3), detail: null },
      { email: "morgan.reyes@sumit.test", status: "bounced", statusAt: ago(2), detail: "Recipient address rejected: Domain not found" },
    ],
  },
  {
    id: "s3",
    subject: "Your photos from the Summit 2026",
    sentAt: ago(60 * 26),
    status: "sent",
    deliveries: [
      { email: "sam.okafor@summit.test", status: "delayed", statusAt: ago(60 * 25), detail: null },
      { email: "riley.chen@summit.test", status: "complained", statusAt: ago(60 * 24), detail: null },
      { email: "casey.lin@summit.test", status: "sending", statusAt: ago(60 * 26), detail: null },
      { email: "old.bounce@summit.test", status: "suppressed", statusAt: ago(60 * 26), detail: null },
    ],
  },
  {
    id: "s2",
    subject: "Sneak peek",
    sentAt: ago(60 * 24 * 40),
    status: "sent",
    deliveries: [{ email: "avery.stone@summit.test", status: "legacy", statusAt: ago(60 * 24 * 40), detail: null }],
  },
  {
    id: "s1",
    subject: "First look",
    sentAt: ago(60 * 24 * 300),
    status: "sent",
    deliveries: [{ email: "taylor.brooks@summit.test", status: "legacy", statusAt: null, detail: null }],
  },
];

export default function SentHistoryFixture() {
  if (process.env.NODE_ENV !== "development") notFound();
  return <Fixture />;
}

function Fixture() {
  const [typed, setTyped] = useState("avery.stone@summit.test, morgan.reyes@sumit.test, new.person@summit.test");
  return (
    <main className="max-w-5xl space-y-12 px-8 pb-24 pt-12 md:px-16">
      <SentHistory eventId="fixture" sends={SENDS} />
      <section className="max-w-md">
        <label className="label-caps mb-2 block">Recipients</label>
        <textarea
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          rows={2}
          className="w-full resize-none border border-stone-200 bg-transparent p-3 text-[13px] text-stone-900 outline-none focus:border-stone-900"
        />
        <AlreadySentNote recipients={typed} sends={SENDS} />
      </section>
      <section>
        <p className="label-caps mb-4">Empty history renders nothing:</p>
        <SentHistory eventId="fixture" sends={[]} />
        <p className="text-[12px] text-stone-400">(nothing above this line)</p>
      </section>
    </main>
  );
}
