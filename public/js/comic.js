document.addEventListener("DOMContentLoaded", async () => {
  const comicList = document.getElementById("comic-list");
  const genreFilter = document.getElementById("genre-filter");
  const statusFilter = document.getElementById("status-filter");
  const sortFilter = document.getElementById("sort-filter");
  const count = document.getElementById("catalog-count");
  const pagination = document.getElementById("catalog-pagination");
  const pageInfo = document.getElementById("catalog-page-info");
  const previous = document.getElementById("catalog-previous");
  const next = document.getElementById("catalog-next");
  const latestMode = document.body.dataset.catalogMode === "latest";
  const pageSize = 20;
  let comics = [];
  let query = new URLSearchParams(window.location.search).get("q") || "";
  let page = 1;

  const fillFilter = (select, values, label) => {
    if (!select) return;
    values.forEach(value => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = value;
      select.append(option);
    });
    select.setAttribute("aria-label", label);
  };

  const getVisibleComics = () => {
    const genre = genreFilter?.value.toLowerCase() || "";
    const status = statusFilter?.value.toLowerCase() || "";
    const normalizedQuery = query.toLowerCase();

    const filtered = comics.filter(comic => {
      const title = String(comic.title || "").toLowerCase();
      const genres = String(comic.genre || "").toLowerCase();
      const comicStatus = String(comic.status || "").toLowerCase();
      return (!normalizedQuery || title.includes(normalizedQuery) || genres.includes(normalizedQuery))
        && (!genre || genres.split(",").map(value => value.trim()).includes(genre))
        && (!status || comicStatus === status);
    });

    const sort = sortFilter?.value || "newest";
    filtered.sort((a, b) => {
      if (sort === "title") return String(a.title || "").localeCompare(String(b.title || ""));
      if (sort === "oldest") return new Date(a.created || 0) - new Date(b.created || 0);
      return new Date(b.created || 0) - new Date(a.created || 0);
    });
    return filtered;
  };

  const render = () => {
    const visible = getVisibleComics();
    const pageCount = Math.max(1, Math.ceil(visible.length / pageSize));
    page = Math.min(page, pageCount);
    const start = (page - 1) * pageSize;
    const currentPage = visible.slice(start, start + pageSize);

    if (!visible.length) {
      window.FantomixxUI.showState(comicList, "No comics match those filters. Try a different search.");
    } else {
      comicList.replaceChildren(...currentPage.map(comic => window.FantomixxUI.makeComicCard(comic)));
    }

    if (count) {
      count.textContent = visible.length
        ? `Showing ${start + 1}–${Math.min(start + pageSize, visible.length)} of ${visible.length}`
        : "0 comics";
    }
    if (pagination) pagination.hidden = visible.length <= pageSize;
    if (pageInfo) pageInfo.textContent = `Page ${page} of ${pageCount}`;
    if (previous) previous.disabled = page <= 1;
    if (next) next.disabled = page >= pageCount;
  };

  if (!latestMode) {
    genreFilter?.addEventListener("change", () => { page = 1; render(); });
    statusFilter?.addEventListener("change", () => { page = 1; render(); });
    sortFilter?.addEventListener("change", () => { page = 1; render(); });
  }
  previous?.addEventListener("click", () => { page -= 1; render(); });
  next?.addEventListener("click", () => { page += 1; render(); });
  document.addEventListener("fantomixx:search", event => {
    query = event.detail.query;
    page = 1;
    render();
  });

  try {
    window.FantomixxUI.showState(comicList, "Loading comics…", "loading");
    const response = await fetch(`${API_BASE_URL}/comics`);
    if (!response.ok) throw new Error(`Comic request failed (${response.status})`);
    comics = await response.json();
    if (!Array.isArray(comics)) throw new Error("The comic response was not a list.");

    const genres = [...new Set(comics.flatMap(comic =>
      String(comic.genre || "").split(",").map(value => value.trim()).filter(Boolean)
    ))].sort((a, b) => a.localeCompare(b));
    const statuses = [...new Set(comics.map(comic => String(comic.status || "").trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b));

    fillFilter(genreFilter, genres, "Filter by genre");
    fillFilter(statusFilter, statuses, "Filter by publication status");
    if (sortFilter) sortFilter.value = "newest";
    render();
  } catch (error) {
    console.error("Failed to load comics:", error);
    window.FantomixxUI.showState(comicList, "Comics could not be loaded. Please try again later.", "error");
    if (count) count.textContent = "";
    if (pagination) pagination.hidden = true;
  }
});
