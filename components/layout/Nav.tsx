import { NavDropdown } from "./NavDropdown";
import { NavLinkTag } from "./NavLinkTag";
import { PostSearch } from "../posts/PostSearch";
import { ITEMS } from "../../lib/data/nav-items";
import { Toggle } from "./Toggle";
import { useAdaptiveText } from "../ui/useAdaptiveText";
import { useRef } from "react";

// Next.js
import { useRouter } from "next/router";

// The nav's usual clearance from the top of the viewport, in pixels (`top-8`).
const NAV_GAP = 32;

interface Props {
  searchableContentHtml?: string;
  isDisplaySpotify?: boolean;
  longLayoutFormat?: boolean;
  /**
   * Height of a notice bar pinned above the nav, which the nav drops below.
   * Zero (or absent) when there is no bar, leaving the nav where it usually is.
   */
  topNoticeHeight?: number;
}

export const Nav = (props: Props) => {
  const router = useRouter();
  const navRef = useRef<HTMLElement>(null);
  useAdaptiveText(navRef);

  // "/" stays highlighted on every page, but only the page actually open is
  // announced as current.
  const isCurrent = (to: string) =>
    to === "/" ? router.pathname === "/" : router.pathname.includes(to);

  return (
    <nav
      ref={navRef}
      aria-label="Main"
      className={`liquid-glass flex px-6 ${
        props.isDisplaySpotify ? "md:top-18 top-8" : "top-8"
      } fixed z-50 mb-12 duration-300 sm:w-[40rem] w-[95%] rounded-lg justify-between h-14 items-center`}
      style={
        props.topNoticeHeight
          ? { top: props.topNoticeHeight + NAV_GAP }
          : undefined
      }
    >
      <div className="flex lg:hidden">
        <NavDropdown items={ITEMS} />
      </div>
      <div className="hidden lg:flex">
        {ITEMS.map((nav) => {
          const isHighlighted =
            nav.to === "/" || router.pathname.includes(nav.to);
          return (
            <NavLinkTag
              key={nav.id}
              className={
                isHighlighted
                  ? "dark:bg-gray-800 bg-gray-100 border-gray-300 dark:border-gray-700"
                  : "border-transparent"
              }
              // Highlighted links sit on their own solid background already.
              adaptive={!isHighlighted}
              label={nav.dropdown ?? nav.text}
              current={isCurrent(nav.to)}
              to={nav.to}
            >
              {nav.to === "/" ? (
                <span className="inline-block duration-150 md:hover:scale-110">
                  {nav.text}
                </span>
              ) : (
                nav.text
              )}
            </NavLinkTag>
          );
        })}
      </div>
      <div className="flex items-center gap-2 ml-auto">
        {props.searchableContentHtml ? (
          <PostSearch contentHtml={props.searchableContentHtml} />
        ) : null}
        <Toggle />
      </div>
    </nav>
  );
};
