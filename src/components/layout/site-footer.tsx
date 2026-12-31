import { ArrowUp } from "lucide-react";
import Image from "next/image";
import Link from "next/link";

const linkGroups = [
  {
    title: "Product",
    links: [
      { label: "Features", href: "/#features" },
      { label: "AI Platform", href: "/#platform" },
      { label: "Analytics", href: "/#analytics" },
      { label: "Integrations", href: "/#integrations" },
    ],
  },
  {
    title: "Legal & Policies",
    links: [
      { label: "Terms of Service", href: "/terms" },
      { label: "Privacy Policy", href: "/privacy" },
      { label: "Refund Policy", href: "/refund" },
      { label: "Compliance", href: "/compliance" },
    ],
  },
];

export function SiteFooter({ siteUrl }: { siteUrl?: string }) {
  const siteOrigin = siteUrl ? new URL(siteUrl).origin : "";

  return (
    <footer className="border-t border-border bg-surface">
      <div className="mx-auto max-w-6xl px-6">
        <div className="grid grid-cols-[1fr_auto] items-center gap-y-8 py-8 lg:grid-cols-[auto_1fr_auto] lg:items-start lg:py-10">
          <Link href={`${siteOrigin}/`} className="w-fit">
            <Image
              src="/Nextzen%20Orbit.png"
              alt="NEXTZEN ORBIT"
              width={168}
              height={38}
              className="h-8 w-auto dark:hidden lg:h-9"
            />
            <Image
              src="/Nextzen%20Orbit%20dark.png"
              alt="NEXTZEN ORBIT"
              width={168}
              height={38}
              className="hidden h-8 w-auto dark:block lg:h-9"
            />
          </Link>

          <nav
            aria-label="Footer"
            className="col-span-full row-start-2 grid grid-cols-2 gap-4 sm:gap-10 lg:col-span-1 lg:col-start-2 lg:row-start-1 lg:mx-auto xl:gap-20"
          >
            {linkGroups.map(({ title, links }) => (
              <div key={title}>
                <h2 className="text-xs font-semibold uppercase tracking-[0.14em] text-foreground">
                  {title}
                </h2>
                <ul className="mt-3 grid gap-x-6 gap-y-1 text-sm text-text-secondary sm:grid-cols-[auto_auto] lg:gap-x-8">
                  {links.map(({ label, href }) => (
                    <li key={href}>
                      <Link
                        href={`${siteOrigin}${href}`}
                        className="inline-block py-1.5 transition-colors hover:text-primary-hover dark:hover:text-primary-light"
                      >
                        {label}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>

          <a
            href="#top"
            aria-label="Back to top"
            title="Back to top"
            className="inline-flex size-11 items-center justify-center rounded-full border border-border text-foreground transition-colors hover:border-primary/40 hover:bg-primary-muted hover:text-primary"
          >
            <ArrowUp className="size-5" aria-hidden="true" />
          </a>
        </div>

        <div className="flex flex-col gap-1 border-t border-border py-5 text-xs leading-5 text-text-secondary sm:flex-row sm:justify-between">
          <p>© {new Date().getFullYear()} NEXTZEN Orbit. All rights reserved.</p>
          <p>Powered by <span className="font-medium text-foreground">Next Zen AI Strategix</span></p>
        </div>
      </div>
    </footer>
  );
}
