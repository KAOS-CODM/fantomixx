(() => {
  const fallbackCover = "/assets/default-thumb.png";

  function getCover(comic) {
    if (comic.cover_url) {
      try {
        const url = new URL(comic.cover_url);
        if ((url.hostname === '127.0.0.1' || url.hostname === 'localhost') && comic.cover) {
          return `/api/files/${encodeURIComponent(comic.collectionId || comic.collectionName)}/${encodeURIComponent(comic.id)}/${encodeURIComponent(comic.cover)}`;
        }
      } catch {}
      return comic.cover_url;
    }
    if (comic.cover) {
      return `/api/files/${encodeURIComponent(comic.collectionId || comic.collectionName)}/${encodeURIComponent(comic.id)}/${encodeURIComponent(comic.cover)}`;
    }
    return fallbackCover;
  }

  function makeComicCard(comic) {
    const article = document.createElement("article");
    article.className = "comic-card";

    const link = document.createElement("a");
    link.className = "comic-card__link";
    link.href = `/chapter?id=${encodeURIComponent(comic.id)}`;
    link.setAttribute("aria-label", `View ${comic.title || "comic"} details`);

    const cover = document.createElement("div");
    cover.className = "comic-card__cover";

    const image = document.createElement("img");
    image.src = getCover(comic);
    image.alt = comic.title ? `${comic.title} cover` : "Comic cover";
    image.loading = "lazy";
    image.decoding = "async";
    image.addEventListener("error", () => {
      if (image.src.endsWith(fallbackCover)) return;
      image.src = fallbackCover;
    }, { once: true });

    const details = document.createElement("div");
    details.className = "comic-card__details";

    const title = document.createElement("h3");
    title.className = "comic-card__title";
    title.textContent = comic.title || "Untitled comic";

    const meta = document.createElement("p");
    meta.className = "comic-card__meta";
    const values = [comic.status, comic.genre]
      .filter(Boolean)
      .map(value => String(value).trim())
      .filter(Boolean);
    meta.textContent = values.join(" · ") || "Explore this series";

    cover.append(image);
    details.append(title, meta);
    link.append(cover, details);
    article.append(link);
    return article;
  }

  function makeResumeCard(comic, progress) {
    const article = makeComicCard(comic);
    article.classList.add("comic-card--resume");
    const link = article.querySelector(".comic-card__link");
    const chapter = document.createElement("span");
    chapter.className = "comic-card__resume";
    chapter.textContent = `Continue · page ${Number(progress.pageIndex || 0) + 1}`;
    link.href = `/read?comic=${encodeURIComponent(comic.id)}&chapter=${encodeURIComponent(progress.chapterId)}`;
    link.setAttribute("aria-label", `Continue reading ${comic.title || "comic"}, page ${Number(progress.pageIndex || 0) + 1}`);
    link.append(chapter);
    return article;
  }

  function showState(container, message, kind = "empty") {
    container.replaceChildren();
    if (kind === "loading") {
      const state = document.createElement("div");
      state.className = "loading-state";
      state.setAttribute("role", "status");
      const spinner = document.createElement("span");
      spinner.className = "spinner";
      spinner.setAttribute("aria-hidden", "true");
      state.append(spinner, document.createTextNode(message));
      container.append(state);
      return;
    }

    const state = document.createElement("p");
    state.className = `status-message status-message--${kind}`;
    state.setAttribute("role", kind === "error" ? "alert" : "status");
    state.textContent = message;
    container.append(state);
  }

  window.FantomixxUI = { getCover, makeComicCard, makeResumeCard, showState };
})();
