(() => {
  const fallbackCover = "/assets/default-thumb.png";
  let engagementRefreshPending = false;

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
    article.append(link, makeEngagementControls(comic));
    return article;
  }

  function makeEngagementControls(comic) {
    const controls = document.createElement("div");
    controls.className = "comic-engagement";
    controls.dataset.comicEngagement = comic.id;
    controls.setAttribute("role", "group");
    controls.setAttribute("aria-label", `Actions for ${comic.title || "comic"}`);

    [
      ["like", "Like · 0"],
      ["library", "Add to list"],
      ["favorite", "Add favorite"]
    ].forEach(([action, label]) => {
      const button = document.createElement("button");
      button.className = "comic-engagement__button";
      button.type = "button";
      button.dataset.engagementAction = action;
      button.dataset.comicId = comic.id;
      button.dataset.comicTitle = comic.title || "comic";
      button.textContent = label;
      if (action === "like") button.dataset.likeCount = "0";
      button.setAttribute("aria-pressed", "false");
      controls.append(button);
    });

    const message = document.createElement("span");
    message.className = "comic-engagement__message";
    message.setAttribute("role", "status");
    message.setAttribute("aria-live", "polite");
    controls.append(message);
    scheduleEngagementRefresh();
    return controls;
  }

  function setEngagementState(controls, state) {
    controls.dataset.authenticated = String(state.authenticated);
    controls.querySelectorAll("[data-engagement-action]").forEach(button => {
      const action = button.dataset.engagementAction;
      if (action === "like") {
        const count = Number(state.likeCount) || 0;
        button.dataset.likeCount = String(count);
        button.setAttribute("aria-pressed", String(Boolean(state.liked)));
        button.textContent = `${state.liked ? "Liked" : "Like"} · ${count}`;
      } else if (action === "library") {
        button.setAttribute("aria-pressed", String(Boolean(state.inReadingList)));
        button.textContent = state.inReadingList ? "In my library" : "Add to list";
      } else if (action === "favorite") {
        button.setAttribute("aria-pressed", String(Boolean(state.isFavorite)));
        button.textContent = state.isFavorite ? "Favorited" : "Add favorite";
      }
    });
  }

  async function refreshEngagement(container = document) {
    const controls = [...container.querySelectorAll("[data-comic-engagement]")];
    if (!controls.length) return;
    const ids = [...new Set(controls.map(item => item.dataset.comicEngagement).filter(Boolean))];
    const results = new Map();

    try {
      for (let index = 0; index < ids.length; index += 50) {
        const chunk = ids.slice(index, index + 50);
        const response = await fetch(`/api/engagement/comics?ids=${encodeURIComponent(chunk.join(","))}`, {
          credentials: "same-origin",
          cache: "no-store"
        });
        if (!response.ok) throw new Error(`Engagement request failed (${response.status})`);
        const data = await response.json();
        for (const [id, state] of Object.entries(data.items || {})) {
          results.set(id, { ...state, authenticated: data.authenticated });
        }
      }

      controls.forEach(item => {
        const state = results.get(item.dataset.comicEngagement);
        if (state) setEngagementState(item, state);
      });
    } catch (error) {
      console.error("Could not load comic engagement:", error);
      controls.forEach(item => {
        const message = item.querySelector(".comic-engagement__message");
        if (message) message.textContent = "Comic actions are temporarily unavailable.";
      });
    }
  }

  function scheduleEngagementRefresh() {
    if (engagementRefreshPending) return;
    engagementRefreshPending = true;
    requestAnimationFrame(() => {
      engagementRefreshPending = false;
      refreshEngagement();
    });
  }

  function updateActionButtons(comicId, action, update) {
    document.querySelectorAll(`[data-comic-engagement="${CSS.escape(comicId)}"]`).forEach(controls => {
      const button = controls.querySelector(`[data-engagement-action="${action}"]`);
      if (button) update(button, controls);
    });
  }

  async function handleEngagementAction(button) {
    const comicId = button.dataset.comicId;
    const action = button.dataset.engagementAction;
    const controls = button.closest("[data-comic-engagement]");
    if (!comicId || !controls) return;

    if (action !== "like" && controls.dataset.authenticated !== "true") {
      const next = `${location.pathname}${location.search}`;
      location.assign(`/login?next=${encodeURIComponent(next)}`);
      return;
    }

    const wasPressed = button.getAttribute("aria-pressed") === "true";
    const desired = !wasPressed;
    const oldCount = Number(button.dataset.likeCount) || 0;
    const optimisticCount = action === "like"
      ? Math.max(0, oldCount + (desired ? 1 : -1))
      : oldCount;

    updateActionButtons(comicId, action, (target, group) => {
      target.disabled = true;
      target.setAttribute("aria-pressed", String(desired));
      if (action === "like") {
        target.dataset.likeCount = String(optimisticCount);
        target.textContent = `${desired ? "Liked" : "Like"} · ${optimisticCount}`;
      } else if (action === "library") {
        target.textContent = desired ? "In my library" : "Add to list";
      } else {
        target.textContent = desired ? "Favorited" : "Add favorite";
      }
      const message = group.querySelector(".comic-engagement__message");
      if (message) message.textContent = "";
    });

    try {
      const isLike = action === "like";
      const endpoint = isLike
        ? `/api/comics/${encodeURIComponent(comicId)}/like`
        : `/api/account/${action === "library" ? "library" : "favorites"}/${encodeURIComponent(comicId)}`;
      const response = await fetch(endpoint, {
        method: isLike ? "PUT" : desired ? "POST" : "DELETE",
        credentials: "same-origin",
        headers: isLike ? { "Content-Type": "application/json" } : undefined,
        body: isLike ? JSON.stringify({ liked: desired }) : undefined
      });
      const result = await response.json().catch(() => ({}));
      if (response.status === 401 && action !== "like") {
        const next = `${location.pathname}${location.search}`;
        location.assign(`/login?next=${encodeURIComponent(next)}`);
        return;
      }
      if (!response.ok) throw new Error(result.error || "Could not update this comic.");

      updateActionButtons(comicId, action, (target, group) => {
        target.disabled = false;
        target.setAttribute("aria-pressed", String(desired));
        if (action === "like") {
          const count = Number(result.likeCount) || 0;
          target.dataset.likeCount = String(count);
          target.textContent = `${desired ? "Liked" : "Like"} · ${count}`;
        }
        const message = group.querySelector(".comic-engagement__message");
        if (message) {
          message.textContent = action === "like"
            ? ""
            : desired
              ? action === "library" ? "Added to your library." : "Added to favorites."
              : action === "library" ? "Removed from your library." : "Removed from favorites.";
        }
      });
      if (action !== "like") {
        updateActionButtons(comicId, action === "library" ? "favorite" : "library", target => {
          target.disabled = false;
        });
      }
    } catch (error) {
      updateActionButtons(comicId, action, (target, group) => {
        target.disabled = false;
        target.setAttribute("aria-pressed", String(wasPressed));
        if (action === "like") {
          target.dataset.likeCount = String(oldCount);
          target.textContent = `${wasPressed ? "Liked" : "Like"} · ${oldCount}`;
        } else {
          target.textContent = action === "library"
            ? wasPressed ? "In my library" : "Add to list"
            : wasPressed ? "Favorited" : "Add favorite";
        }
        const message = group.querySelector(".comic-engagement__message");
        if (message) message.textContent = error.message || "Could not update this comic.";
      });
    } finally {
      document.querySelectorAll(`[data-comic-engagement="${CSS.escape(comicId)}"] [data-engagement-action="${action}"]`)
        .forEach(target => { target.disabled = false; });
    }

    if (action !== "like") scheduleEngagementRefresh();
  }

  document.addEventListener("click", event => {
    const button = event.target.closest("[data-engagement-action]");
    if (button) handleEngagementAction(button);
  });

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

  window.FantomixxUI = {
    getCover,
    makeComicCard,
    makeResumeCard,
    makeEngagementControls,
    refreshEngagement,
    showState
  };
})();
