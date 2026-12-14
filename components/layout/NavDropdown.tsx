import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FiMenu, FiX } from "react-icons/fi";
import { Avatar } from "../ui/Avatar";
import { EMAIL_ADDRESS } from "../../lib/constants";
import { LINKS } from "../../lib/data/links";

// Next.js
import { useRouter } from "next/router";
import Link from "next/link";

interface Item {
  dropdown?: string | undefined;
  text: string;
  id: number;
  to: string;
}

interface Props {
  items: Item[];
}

// How long the closing animation runs before the menu is taken off the page.
// Keep in sync with `.mobile-menu-leave` in globals.css.
const CLOSE_MS = 420;

// The nav swaps this menu for inline links from Tailwind's `lg` up.
const DESKTOP_QUERY = "(min-width: 1024px)";

export const NavDropdown = (props: Props) => {
  const router = useRouter();
  const menuId = useId();
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const closeTimeout = useRef<ReturnType<typeof setTimeout>>();

  const isCurrent = (to: string) =>
    to === "/" ? router.pathname === "/" : router.pathname.includes(to);

  useEffect(() => {
    setMounted(true);
    return () => clearTimeout(closeTimeout.current);
  }, []);

  const close = useCallback((restoreFocus = true) => {
    setClosing(true);
    clearTimeout(closeTimeout.current);
    closeTimeout.current = setTimeout(() => {
      setOpen(false);
      setClosing(false);
      if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
    }, CLOSE_MS);
  }, []);

  // While open: no scrolling the page behind, Escape closes, Tab stays inside
  // the menu, and the menu gets out of the way if the window grows wide enough
  // for the desktop links.
  useEffect(() => {
    if (!open) return;

    closeRef.current?.focus({ preventScroll: true });

    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        close();
        return;
      }
      if (e.key !== "Tab" || !menuRef.current) return;
      const focusable = menuRef.current.querySelectorAll<HTMLElement>(
        "a[href], button:not([disabled])",
      );
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    const desktop = window.matchMedia(DESKTOP_QUERY);
    const onResize = () => {
      if (desktop.matches) close(false);
    };

    document.addEventListener("keydown", onKey);
    desktop.addEventListener("change", onResize);

    return () => {
      document.body.style.overflow = overflow;
      document.removeEventListener("keydown", onKey);
      desktop.removeEventListener("change", onResize);
    };
  }, [open, close]);

  // Picking a page closes the menu as the new page loads.
  useEffect(() => {
    if (!open) return;
    const onRouteChange = () => close(false);
    router.events.on("routeChangeStart", onRouteChange);
    return () => router.events.off("routeChangeStart", onRouteChange);
  }, [open, close, router.events]);

  const menu = (
    <div
      ref={menuRef}
      id={menuId}
      role="dialog"
      aria-modal="true"
      aria-label="Navigation menu"
      className={`mobile-menu fixed inset-0 z-[70] flex flex-col bg-white text-black dark:bg-black dark:text-white lg:hidden ${
        closing ? "mobile-menu-leave" : "mobile-menu-enter"
      }`}
    >
      <div className="mx-auto mt-8 flex h-14 w-[95%] shrink-0 items-center justify-between px-6 sm:w-[40rem]">
        <span className="mobile-menu-fade" aria-hidden="true">
          <Avatar height={36} width={36} />
        </span>
        <button
          ref={closeRef}
          type="button"
          onClick={() => close()}
          aria-label="Close navigation menu"
          className="mobile-menu-fade -mr-2 flex flex-col items-center rounded-lg p-2 text-gray-600 outline-none ring-primary duration-300 hover:text-black focus-visible:ring-4 dark:text-gray-300 dark:hover:text-white"
        >
          <FiX className="mobile-menu-close-icon text-2xl" />
          <span className="mt-0.5 text-[0.6rem] font-semibold uppercase tracking-widest">
            Close
          </span>
        </button>
      </div>

      <nav aria-label="Pages" className="flex flex-1 flex-col pt-10">
        <ul className="flex flex-col">
          {props.items.map((item, i) => {
            const current = isCurrent(item.to);
            return (
              <li
                key={item.id}
                className="mobile-menu-item"
                style={{ "--i": i } as React.CSSProperties}
              >
                <Link
                  href={item.to}
                  aria-current={current ? "page" : undefined}
                  onClick={() => {
                    // Already here: there's no page change to close it for us.
                    if (current) close(false);
                  }}
                  className={`mobile-menu-link relative block py-3 text-center text-4xl font-bold tracking-tight outline-none ${
                    current
                      ? "text-white dark:text-black"
                      : "text-black dark:text-white"
                  }`}
                >
                  {current ? (
                    <span
                      aria-hidden="true"
                      className="mobile-menu-band absolute inset-0 bg-primary"
                    />
                  ) : null}
                  <span className="relative">{item.dropdown ?? item.text}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      <footer className="mobile-menu-footer flex shrink-0 flex-col items-center gap-4 px-6 pt-6">
        <ul className="flex items-center gap-2">
          {LINKS.map((link) => (
            <li key={link.id}>
              <a
                href={link.href}
                target="_blank"
                rel="noreferrer"
                aria-label={link.title}
                title={link.title}
                className="flex h-11 w-11 items-center justify-center rounded-full border border-gray-200 text-lg text-gray-600 outline-none ring-primary duration-300 hover:border-gray-300 hover:text-black focus-visible:ring-4 dark:border-gray-800 dark:text-gray-300 dark:hover:border-gray-700 dark:hover:text-white"
              >
                {link.icon}
              </a>
            </li>
          ))}
        </ul>
        <a
          href={`mailto:${EMAIL_ADDRESS}`}
          className="rounded text-sm text-gray-500 outline-none ring-primary duration-300 hover:text-black focus-visible:ring-4 dark:text-gray-400 dark:hover:text-white"
        >
          {EMAIL_ADDRESS}
        </a>
      </footer>
    </div>
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          clearTimeout(closeTimeout.current);
          setClosing(false);
          setOpen(true);
        }}
        aria-label="Open navigation menu"
        aria-haspopup="dialog"
        aria-expanded={open && !closing}
        aria-controls={open ? menuId : undefined}
        className="rounded-lg outline-none ring-primary duration-300 focus:ring-4 focus:ring-offset-2 dark:ring-offset-black"
      >
        <FiMenu
          data-adaptive-text=""
          className="cursor-pointer text-xl text-gray-600 duration-300 hover:text-black dark:text-gray-300 dark:hover:text-white"
        />
      </button>
      {mounted && open ? createPortal(menu, document.body) : null}
    </>
  );
};
