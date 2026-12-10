document.addEventListener("DOMContentLoaded", async () => {
  const details = document.getElementById("comic-details");
  const comicId = new URLSearchParams(window.location.search).get("id");

  if (!comicId) {
    window.FantomixxUI.showState(details, "Choose a comic from the library to see its details.");
    return;
  }

  window.FantomixxUI.showState(details, "Loading comic details…", "loading");

  try {
    const response = await fetch(`${API_BASE_URL}/comics/${encodeURIComponent(comicId)}`);
    if (response.status === 404) {
      window.FantomixxUI.showState(details, "That comic could not be found.");
      return;
    }
    if (!response.ok) throw new Error(`Comic request failed (${response.status})`);
    const comic = await response.json();

    const chapters = Array.isArray(comic.chapters) ? comic.chapters : [];
    let progress = null;
    try {
      progress = JSON.parse(localStorage.getItem(`progress_${comic.id}`) || "null");
    } catch {
      progress = null;
    }
    const resumeChapter = chapters.find(chapter => chapter.id === progress?.chapterId);
    const firstChapter = chapters[0];

    details.replaceChildren();

    const hero = document.createElement("section");
    hero.className = "detail-hero";
    const cover = document.createElement("div");
    cover.className = "detail-cover";
    const image = document.createElement("img");
    image.src = window.FantomixxUI.getCover(comic);
    image.alt = comic.title ? `${comic.title} cover` : "Comic cover";
    image.fetchPriority = "high";
    image.addEventListener("error", () => {
      image.src = "/assets/default-thumb.png";
    }, { once: true });
    cover.append(image);

    const copy = document.createElement("div");
    copy.className = "detail-copy";
    const back = document.createElement("a");
    back.className = "back-link";
    back.href = "/comic";
    back.textContent = "← Back to the library";
    const eyebrow = document.createElement("p");
    eyebrow.className = "eyebrow";
    eyebrow.textContent = "Comic details";
    const title = document.createElement("h1");
    title.textContent = comic.title || "Untitled comic";
    const synopsis = document.createElement("p");
    synopsis.className = "detail-synopsis";
    synopsis.textContent = comic.description || comic.shortdescription || "No synopsis is available for this comic yet.";

    const metadata = document.createElement("dl");
    metadata.className = "detail-metadata";
    [
      ["Author", comic.author],
      ["Artist", comic.penciller],
      ["Genres", comic.genre],
      ["Status", comic.status],
      ["Source", comic.source]
    ].filter(([, value]) => value).forEach(([label, value]) => {
      const item = document.createElement("div");
      const term = document.createElement("dt");
      const description = document.createElement("dd");
      term.textContent = label;
      description.textContent = value;
      item.append(term, description);
      metadata.append(item);
    });

    const actions = document.createElement("div");
    actions.className = "detail-actions";
    const readLink = document.createElement("a");
    readLink.className = "button";
    if (resumeChapter || firstChapter) {
      const selectedChapter = resumeChapter || firstChapter;
      readLink.href = `/read?comic=${encodeURIComponent(comic.id)}&chapter=${encodeURIComponent(selectedChapter.id)}`;
      readLink.textContent = resumeChapter ? "Continue reading" : "Start reading";
    } else {
      readLink.className = "button button--quiet";
      readLink.href = "#chapter-list";
      readLink.textContent = "No chapters available";
    }
    const browseLink = document.createElement("a");
    browseLink.className = "button button--quiet";
    browseLink.href = "/comic";
    browseLink.textContent = "Explore more comics";
    actions.append(readLink, browseLink, window.FantomixxUI.makeEngagementControls(comic));
    copy.append(back, eyebrow, title, synopsis, metadata, actions);
    hero.append(cover, copy);
    details.append(hero);

    const chapterSection = document.createElement("section");
    chapterSection.className = "chapter-section";
    const heading = document.createElement("div");
    heading.className = "chapter-section__heading";
    const headingTitle = document.createElement("h2");
    headingTitle.id = "chapter-list-heading";
    headingTitle.textContent = "Chapters";
    const count = document.createElement("p");
    count.textContent = `${chapters.length} ${chapters.length === 1 ? "chapter" : "chapters"}`;
    heading.append(headingTitle, count);

    const list = document.createElement("ol");
    list.id = "chapter-list";
    list.className = "chapter-list";
    list.setAttribute("aria-labelledby", "chapter-list-heading");

    chapters.forEach((chapter, index) => {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.className = "chapter-row";
      link.href = `/read?comic=${encodeURIComponent(comic.id)}&chapter=${encodeURIComponent(chapter.id)}`;
      const main = document.createElement("span");
      main.className = "chapter-row__main";
      const chapterTitle = document.createElement("span");
      chapterTitle.className = "chapter-row__title";
      chapterTitle.textContent = chapter.title || `Chapter ${chapter.order ?? index + 1}`;
      const chapterNumber = document.createElement("span");
      chapterNumber.className = "chapter-row__number";
      chapterNumber.textContent = `Chapter ${chapter.order ?? index + 1}`;
      main.append(chapterTitle, chapterNumber);

      const action = document.createElement("span");
      action.className = "chapter-row__action";
      action.textContent = "Read chapter";
      link.append(main);
      if (progress?.chapterId === chapter.id) {
        const progressLabel = document.createElement("span");
        progressLabel.className = "chapter-row__progress";
        progressLabel.textContent = `Last read · page ${Number(progress.pageIndex || 0) + 1}`;
        link.append(progressLabel);
      }
      link.append(action);
      item.append(link);
      list.append(item);
    });

    if (!chapters.length) {
      const item = document.createElement("li");
      item.className = "chapter-empty";
      const message = document.createElement("p");
      message.className = "status-message";
      message.textContent = "No chapters have been added to this comic yet.";
      item.append(message);
      list.append(item);
    }
    chapterSection.append(heading, list);
    details.append(chapterSection);
    document.dispatchEvent(new CustomEvent("fantomixx:comic-ready", { detail: { comic } }));
  } catch (error) {
    console.error("Could not load comic details:", error);
    window.FantomixxUI.showState(details, "Comic details could not be loaded. Please try again later.", "error");
  }
});
