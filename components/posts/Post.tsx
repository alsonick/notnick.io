import {
  DOMAIN,
  FULL_NAME,
  LONG_POST_LINE_COUNT,
  OG_IMAGE,
} from "../../lib/constants";
import { LongPostThemeNoticePrompt } from "./LongPostThemeNoticePrompt";
import { LongPostThemeNotice } from "./LongPostThemeNotice";
import { TableOfContents } from "./TableOfContents";
import { useMemo, useEffect, useRef, useState } from "react";
import { ProgressNotice } from "./ProgressNotice";
import { FiExternalLink } from "react-icons/fi";
import { social } from "../../lib/data/social-links";
import { FaXTwitter } from "react-icons/fa6";
import { FiLinkedin } from "react-icons/fi";
import { FiArrowLeft } from "react-icons/fi";
import { DownloadSection } from "./DownloadSection";
import { ListenToArticle } from "./ListenToArticle";
import { ReadingProgress } from "./ReadingProgress";
import { DownloadLab } from "./DownloadLab";
import { GitHubEmbed } from "./GitHubEmbed";
import { LinkEmbed } from "./LinkEmbed";
import { CommunityCard } from "../home/Community";
import {
  LongPostNoticePreference,
  readLongPostNoticePreference,
  saveLongPostNoticePreference,
} from "../../lib/long-post-notice";
import { buildPostEmbed } from "../../lib/discord-embed";
import { scrollToElement } from "../../lib/utils/scroll-to-element";
import { decodeEntities } from "../../lib/utils/decode-entities";
import { readTime } from "../../lib/utils/read-time";
import { VideoEmbed } from "./VideoEmbed";
import { NewsLetter } from "../home/Newsletter";
import { Post as P } from "../../types/post";
import { getQuiz } from "../../lib/data/quizzes";
import { ScrollUp } from "./ScrollUp";
import { LinkTag } from "../ui/LinkTag";
import { page } from "../../lib/page";
import { Layout } from "../layout/Layout";
import { ImagePreview } from "../ui/ImagePreview";
import { Avatar } from "../ui/Avatar";
import { Label } from "../ui/Label";
import { Tweet } from "./Tweet";
import { Date } from "../ui/Date";
import { Text } from "../ui/Text";
import { Quiz } from "./Quiz";
import { Seo } from "../layout/Seo";
import { Tag } from "../ui/Tag";

// Next.js
import Link from "next/link";

interface Props {
  type: "note" | "blog";
  post: P;
}

export const Post = (props: Props) => {
  const articleRef = useRef<HTMLDivElement>(null);
  const [isNoticeDismissed, setIsNoticeDismissed] = useState(false);
  const [isPromptOpen, setIsPromptOpen] = useState(false);
  const [preview, setPreview] = useState<{
    src: string;
    alt: string;
    trigger: HTMLElement;
  } | null>(null);

  // The notice wraps to a second line on a narrow window and is hidden outright
  // on a phone, so the nav follows its measured height rather than a set one.
  const [noticeHeight, setNoticeHeight] = useState(0);

  // The saved answer lives in localStorage, which can't be read until after
  // hydration, so `null` here means "we don't know yet" and holds the notice
  // back — a reader who retired it should never see it flash on the way out.
  const [preference, setPreference] = useState<LongPostNoticePreference | null>(
    null,
  );

  useEffect(() => {
    setPreference(readLongPostNoticePreference());
  }, []);

  // Long posts are tedious to navigate by scrolling, so they get the ⌘F/Ctrl+F
  // heading search in the nav, plus a notice about the sluggish theme toggle.
  const isLongPost =
    Boolean(props.post.contentHtml) &&
    (props.post.lineCount ?? 0) >= LONG_POST_LINE_COUNT;

  // Dismissing the notice drops it and slides the nav back to its usual spot.
  const isNoticeVisible =
    isLongPost &&
    !isNoticeDismissed &&
    preference !== null &&
    preference !== "hide";

  const handleNoticeDismiss = () => {
    setIsNoticeDismissed(true);

    // Only ask readers we haven't asked before — anyone who already chose to
    // keep the notice shouldn't be re-prompted every time they close it.
    if (preference === "unasked") setIsPromptOpen(true);
  };

  const handlePromptChoice = (keepShowing: boolean) => {
    const answer = keepShowing ? "show" : "hide";
    saveLongPostNoticePreference(answer);
    setPreference(answer);
    setIsPromptOpen(false);
  };

  const contentWithEmbeds = useMemo(() => {
    if (!props.post.contentHtml) return null;

    const embedRegex =
      /<div data-embed="(tweet|github|community|scrollup|quiz|video|lab|download|link)"[^>]*><\/div>/g;
    const matches = [...props.post.contentHtml.matchAll(embedRegex)];

    if (matches.length === 0) {
      return (
        <div
          data-post-html
          dangerouslySetInnerHTML={{ __html: props.post.contentHtml }}
        />
      );
    }

    const getAttr = (str: string, name: string) => {
      const m = str.match(new RegExp(`${name}="([^"]+)"`));
      // The value is still HTML-escaped here (an "&" reads "&#x26;"), since it
      // was lifted straight out of the serialized markup.
      return m ? decodeEntities(m[1]) : null;
    };

    const parts: JSX.Element[] = [];
    let lastIndex = 0;

    matches.forEach((match, index) => {
      const matchIndex = match.index!;
      const matchStr = match[0];
      const type = match[1];

      if (matchIndex > lastIndex) {
        const htmlBefore = props.post.contentHtml.substring(
          lastIndex,
          matchIndex,
        );
        parts.push(
          <div
            key={`html-${index}`}
            data-post-html
            dangerouslySetInnerHTML={{ __html: htmlBefore }}
          />,
        );
      }

      if (type === "tweet") {
        const tweetUrl = getAttr(matchStr, "data-tweet-url");
        const tweetId = getAttr(matchStr, "data-tweet-id");
        if (tweetUrl && tweetId) {
          parts.push(
            <Tweet
              key={`tweet-${tweetId}-${index}`}
              url={tweetUrl}
              id={tweetId}
            />,
          );
        }
      } else if (type === "github") {
        const ghUrl = getAttr(matchStr, "data-github-url");
        if (ghUrl) {
          parts.push(<GitHubEmbed key={`github-${index}`} url={ghUrl} />);
        }
      } else if (type === "link") {
        const linkUrl = getAttr(matchStr, "data-link-url");
        if (linkUrl) {
          parts.push(<LinkEmbed key={`link-${index}`} url={linkUrl} />);
        }
      } else if (type === "video") {
        const videoId = getAttr(matchStr, "data-video-id");
        const list = getAttr(matchStr, "data-video-list");
        const start = getAttr(matchStr, "data-video-start");
        if (videoId || list) {
          parts.push(
            <VideoEmbed
              key={`video-${videoId ?? list}-${index}`}
              id={videoId ?? undefined}
              list={list ?? undefined}
              start={start ?? undefined}
            />,
          );
        }
      } else if (type === "lab") {
        const labHref = getAttr(matchStr, "data-lab-href");
        const labFile = getAttr(matchStr, "data-lab-file");
        if (labHref && labFile) {
          parts.push(
            <DownloadLab key={`lab-${index}`} href={labHref} file={labFile} />,
          );
        }
      } else if (type === "download") {
        // Without a section the button is for the whole post, which the post's
        // own title names.
        const sectionId = getAttr(matchStr, "data-download-section");
        const topic =
          getAttr(matchStr, "data-download-name") ?? props.post.title;
        const params = new URLSearchParams({
          type: props.type,
          slug: props.post.slug,
        });
        if (sectionId) params.set("section", sectionId);
        parts.push(
          <DownloadSection
            key={`download-${sectionId ?? "post"}-${index}`}
            href={`/api/post-section?${params.toString()}`}
            isSection={Boolean(sectionId)}
            topic={topic}
          />,
        );
      } else if (type === "community") {
        parts.push(<CommunityCard key={`community-${index}`} />);
      } else if (type === "scrollup") {
        parts.push(<ScrollUp key={`scrollup-${index}`} />);
      } else if (type === "quiz") {
        const quizId = getAttr(matchStr, "data-quiz-id");
        const quiz = quizId ? getQuiz(props.post.slug, quizId) : undefined;
        if (quiz && quizId) {
          parts.push(
            <Quiz
              key={`quiz-${quizId}-${index}`}
              storageId={`${props.type}/${props.post.slug}/${quizId}`}
              quiz={quiz}
            />,
          );
        }
      }

      lastIndex = matchIndex + matchStr.length;
    });

    if (lastIndex < props.post.contentHtml.length) {
      const htmlAfter = props.post.contentHtml.substring(lastIndex);
      parts.push(
        <div
          key="html-end"
          data-post-html
          dangerouslySetInnerHTML={{ __html: htmlAfter }}
        />,
      );
    }

    return <>{parts}</>;
  }, [props.post.contentHtml, props.post.title, props.post.slug, props.type]);

  // Add line numbers and copy button to code blocks
  useEffect(() => {
    if (articleRef.current) {
      const codeBlocks = articleRef.current.querySelectorAll("pre code.hljs");
      codeBlocks.forEach((code) => {
        const pre = code.parentElement;
        if (!pre || pre.querySelector(".line-numbers")) return;

        pre.style.position = "relative";

        const text = code.textContent || "";
        const lines = text.split("\n");
        if (lines[lines.length - 1] === "") lines.pop();

        const gutter = document.createElement("code");
        gutter.className = "line-numbers";
        gutter.setAttribute("aria-hidden", "true");
        gutter.textContent = lines.map((_, i) => i + 1).join("\n");
        pre.insertBefore(gutter, code);

        const copyBtn = document.createElement("button");
        copyBtn.className = "copy-button";
        copyBtn.setAttribute("aria-label", "Copy code");
        copyBtn.innerHTML =
          '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
        copyBtn.addEventListener("click", () => {
          navigator.clipboard.writeText(text.replace(/\n$/, ""));
          copyBtn.innerHTML =
            '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
          copyBtn.classList.add("copied");
          copyBtn.setAttribute("aria-label", "Copied");
          setTimeout(() => {
            copyBtn.innerHTML =
              '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
            copyBtn.classList.remove("copied");
            copyBtn.setAttribute("aria-label", "Copy code");
          }, 2000);
        });
        pre.appendChild(copyBtn);
      });
    }
  }, [contentWithEmbeds]);

  // Code blocks that scroll sideways need to be focusable so keyboard users
  // can scroll them with the arrow keys. Only those, so short blocks don't
  // add pointless tab stops. Re-checked on resize as the column narrows.
  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;

    const updateScrollableCode = () => {
      // Includes plain ``` blocks with no language, which highlight.js skips.
      article
        .querySelectorAll<HTMLElement>("pre code:not(.line-numbers)")
        .forEach((code) => {
          if (code.scrollWidth > code.clientWidth) {
            code.tabIndex = 0;
          } else {
            code.removeAttribute("tabindex");
          }
        });
    };

    updateScrollableCode();
    window.addEventListener("resize", updateScrollableCode);
    return () => window.removeEventListener("resize", updateScrollableCode);
  }, [contentWithEmbeds]);

  // Images in the post's own content open full size on click. Each is wrapped
  // in a button so it can be reached and opened from the keyboard too. Images
  // already in a link or button (including ones wrapped here before) are left.
  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;

    article
      .querySelectorAll<HTMLImageElement>("[data-post-html] img")
      .forEach((img) => {
        if (img.closest("a, button")) return;

        const button = document.createElement("button");
        button.type = "button";
        button.className = "image-preview-trigger";
        button.setAttribute("aria-haspopup", "dialog");
        button.setAttribute(
          "aria-label",
          img.alt ? `View image full size: ${img.alt}` : "View image full size",
        );
        button.addEventListener("click", () =>
          setPreview({
            src: img.currentSrc || img.src,
            alt: img.alt,
            trigger: button,
          }),
        );

        img.replaceWith(button);
        button.appendChild(img);
      });
  }, [contentWithEmbeds]);

  // Add click handlers to h2, h3 and h4 headings
  useEffect(() => {
    if (articleRef.current) {
      const headingElements =
        articleRef.current.querySelectorAll<HTMLHeadingElement>(
          "h2[id], h3[id], h4[id]",
        );
      headingElements.forEach((heading) => {
        const headingId = heading.id;
        heading.style.cursor = "pointer";
        heading.style.scrollMarginTop = "100px";
        heading.classList.add("group");

        heading.addEventListener("mouseenter", () => {
          heading.style.textDecoration = "underline";
        });
        heading.addEventListener("mouseleave", () => {
          heading.style.textDecoration = "none";
        });

        heading.addEventListener("click", () => {
          window.history.pushState(null, "", `#${headingId}`);
          scrollToElement(heading);
        });
      });
    }
  }, [contentWithEmbeds]);

  const ogCover = props.post.cover || OG_IMAGE;

  // The Discord link preview leans on the same card the Open Graph image uses,
  // so a post shared in a chat reads the way it does on a timeline.
  const componentEmbed = useMemo(
    () =>
      buildPostEmbed({
        url: `${page[props.type].link}/${props.post.slug}`,
        description: props.post.description,
        title: props.post.title,
        date: props.post.date,
        mins: props.post.mins,
        tag: props.post.tag,
        type: props.type,
        cover: ogCover,
      }),
    [
      props.post.description,
      props.post.title,
      props.post.slug,
      props.post.date,
      props.post.mins,
      props.post.tag,
      props.type,
      ogCover,
    ],
  );

  return (
    <>
      <Seo
        title={`${props.post.title} - ${FULL_NAME}`}
        description={props.post.description}
        embed={componentEmbed}
        cover={ogCover}
      />
      {isNoticeVisible ? (
        <LongPostThemeNotice
          onDismiss={handleNoticeDismiss}
          onHeight={setNoticeHeight}
        />
      ) : null}
      {/* Just under the long-post notice while it's up, since both are
          brand green. */}
      <ReadingProgress
        target={articleRef}
        top={isNoticeVisible ? noticeHeight : 0}
      />
      {isPromptOpen ? (
        <LongPostThemeNoticePrompt
          onClose={() => setIsPromptOpen(false)}
          onChoose={handlePromptChoice}
        />
      ) : null}
      <Layout
        searchableContentHtml={isLongPost ? props.post.contentHtml : undefined}
        topNoticeHeight={isNoticeVisible ? noticeHeight : 0}
      >
        {/* data-follow-root: where the read-aloud highlighting looks for
            the words being read (see useFollowAlong). */}
        <h1
          data-follow-root
          className="font-bold sm:text-4xl text-3xl mt-6 dark:text-white"
        >
          {props.post.title}
        </h1>
        <div className="flex md:flex-row md:items-center items-start flex-col mt-4 mb-6 justify-between text-base">
          <div className="flex items-center">
            <Avatar border={false} width={24} height={24} />
            <p className="text-gray-600 dark:text-gray-300 ml-2">
              {FULL_NAME} /&nbsp;
            </p>
            <Date date={props.post.date} />
          </div>
          <div className="flex items-center justify-center sm:mt-2 mt-0">
            <div className="border-r-2 pr-2 border-teal-100 dark:border-teal-900">
              <Text>{readTime(props.post.mins)}</Text>
            </div>
            {props.post.finished ? (
              <div className="ml-2 outline-none flex">
                <Link
                  className={`focus:ring-4 hover:scale-110 ring-primary focus:ring-offset-2 dark:ring-offset-black rounded outline-none duration-300`}
                  href={`https://twitter.com/intent/tweet?text=${props.post.title} by @${social.x.username}: https://${DOMAIN}/${props.type}/${props.post.slug}`}
                  title={`Share "${props.post.title}" on  X (Twitter).`}
                  aria-label={`Share "${props.post.title}" on X (Twitter)`}
                  target="_blank"
                >
                  <FaXTwitter
                    className="text-gray-600 dark:text-gray-300 cursor-pointer
                    text-xl hover:text-black hover:dark:text-white duration-300"
                  />
                </Link>
                <Link
                  className={`ml-2 focus:ring-4 hover:scale-110 ring-primary focus:ring-offset-2 dark:ring-offset-black rounded outline-none duration-300`}
                  href={`https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(
                    `https://${DOMAIN}/${props.type}/${props.post.slug}`,
                  )}`}
                  title={`Share "${props.post.title}" on LinkedIn.`}
                  aria-label={`Share "${props.post.title}" on LinkedIn`}
                  target="_blank"
                >
                  <FiLinkedin
                    className="text-gray-600 dark:text-gray-300 cursor-pointer
                    text-xl hover:text-black hover:dark:text-white duration-300"
                  />
                </Link>
              </div>
            ) : null}
          </div>
        </div>
        <Tag title={props.post.tag} type="success" />
        <div className="my-4 border-b border-teal-100 dark:border-teal-900">
          <Label text="Description" />
          <div className="duration-300 mb-4 mt-1">
            <Text>
              {props.post.description
                ? props.post.description
                : "No description."}
            </Text>
          </div>
          {props.post.audio ? (
            <ListenToArticle
              // A fresh player per post, so moving to another post doesn't
              // carry over the last one's progress or mini player.
              key={props.post.slug}
              audio={props.post.audio}
              title={props.post.title}
            />
          ) : null}
          {process.env.NODE_ENV === "development" ? (
            <div className="flex items-center mb-4">
              <Tag
                title={props.post.finished ? "Completed" : "Not Completed"}
                type={props.post.finished ? "success" : "error"}
              />
            </div>
          ) : null}
        </div>
        {Boolean(props.post.contentHtml) || props.post.finished ? (
          <>
            <article
              ref={articleRef}
              data-follow-root
              className={`
            prose max-w-none mt-2 text-base dark:prose-invert prose-a:text-primary
            prose-a:no-underline hover:prose-a:underline
            dark:prose-code:text-white prose-img:drop-shadow prose-a:font-bold
            focus:prose-a:ring-4 focus:prose-a:ring-primary prose-a:outline-none
            prose-a:duration-300 prose-a:rounded focus:prose-a:ring-offset-2
            focus:prose-a:dark:ring-offset-black`}
            >
              {contentWithEmbeds}
            </article>
            {props.post.contentHtml && (
              <TableOfContents contentHtml={props.post.contentHtml} />
            )}
          </>
        ) : (
          <ProgressNotice />
        )}
        {preview && (
          <ImagePreview
            src={preview.src}
            alt={preview.alt}
            onClose={() => {
              // Put keyboard focus back on the image that opened the preview,
              // without scrolling to it: the page hasn't moved, so the reader
              // should be left where they were (focusing it would otherwise
              // bring the whole image into view).
              preview.trigger.focus({ preventScroll: true });
              setPreview(null);
            }}
          />
        )}
        <div className="mt-8 pt-4 border-t border-teal-100 dark:border-teal-900">
          <NewsLetter formHeading="Enjoyed the post?" showStats />
        </div>
        <div className="pt-8 mt-8 flex sm:flex-row flex-col sm:items-center items-start justify-between border-t border-teal-100 dark:border-teal-900">
          <Link
            className={`text-base focus:ring-4 rounded focus:ring-offset-2 dark:ring-offset-black ring-primary
            outline-none flex w-fit duration-300 items-center text-gray-600 dark:text-gray-300 hover:text-black
            hover:underline dark:hover:text-white`}
            href={`${social.github.link}/${DOMAIN}/blob/main/posts/${props.type}/${props.post.slug}.md`}
            title="Edit this page on GitHub."
            target="_blank"
          >
            Edit this page on {social.github.name}{" "}
            <FiExternalLink className="ml-2" />
          </Link>
          <div className="text-sm">
            <span className="flex">
              <Text>Last Updated:&nbsp;</Text>
              <Date date={props.post.last_updated_date} />
            </span>
          </div>
        </div>
        <LinkTag href={`/${props.type}`} style={{ marginTop: "2rem" }}>
          <FiArrowLeft className="text-lg mr-1 md:group-hover:-translate-x-1 duration-300" />{" "}
          Go back to{" "}
          {props.type === page.blog.name ? page.blog.name : page.note.name}
        </LinkTag>
      </Layout>
    </>
  );
};
