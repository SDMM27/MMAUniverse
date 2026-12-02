// components/ui/fights/simulate-fight-link.tsx
import Link from 'next/link';

/** "Simulate this fight" under a fight of an upcoming card; nothing when it can't be simulated. */
export default function SimulateFightLink({ href }: { href: string | null }) {
  if (!href) return null;
  return (
    <Link
      href={href}
      className="inline-flex min-h-11 items-center gap-2 self-end px-1 font-mono text-xs font-bold uppercase tracking-[0.08em] text-accent-strong hover:underline"
    >
      Simuler ce combat <span aria-hidden="true">→</span>
    </Link>
  );
}
